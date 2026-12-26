/**
 * Phase 2C：bot store 單一可寫入口（proposal §4.3 / §12.2 / §12.6）。
 *
 * cutover 後 bot store 是唯一模型權威。所有寫入面（Team role model、composer／assistant model、
 * 舊 `update_role_model_binding`／`update_assistant_model` proposal、`PUT /api/bots/*`、model-slots）
 * 都委託本模組；不雙寫舊 role YAML／全域 assistant_model。
 *
 * 寫入守門（P1-3 / P1-4）：
 * - state 損壞 → 409 BOT_CUTOVER_STATE_INVALID（fail closed）
 * - preparing／reversing → 409 CUTOVER_FROZEN（全域停寫）
 * - enabled-model 政策（寫入時 providerSnapshot 必須包含所有 selected model → 409 MODEL_DISABLED）
 * - 跨 process 原子樂觀鎖：lockfile（O_CREAT|O_EXCL）+ 取得鎖後重讀 SHA 比對；失敗還原原檔
 * - 嚴格 loader 驗證（unknown 欄位／singleton 可覆寫欄位／值域）＋寫後讀回驗證
 * - 批次寫入（多 tenant）全成或全敗：先全部驗證 → 全部加鎖 → 全部寫 → 全部驗；任何失敗還原全部
 * 本模組不處理憑證；備份不含金鑰。
 */
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { ModelBinding, ProviderCenterSnapshot } from "../../shared/types";
import type { BotPurpose, LoadedBot } from "../../shared/bot-types";
import {
  validateBotModelBinding,
  validateBotPurposeOverrides,
} from "../../shared/bot-model-binding";
import { botIdSafeDir, parseBotId } from "./bot-id";
import { loadBotEntry, validateTenantBotOverrideForWrite } from "./bot-registry";
import { recordLoadedBotRevision } from "../db/bot-db";
import { CatalogDb } from "../db/catalog-db";
import { sha256Text } from "./yaml-guard";
import {
  assertBotAuthorityStateUsable,
  isBotCutoverWriteFrozen,
  tenantsRootForTenantDir,
} from "./bot-cutover-state";
import { acquireProcessLock, ProcessLockBusyError } from "./process-lock";
import { withDeploymentLock } from "./bot-cutover-lock";

export class BotStoreWriteError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly detail?: Record<string, unknown>;
  constructor(code: string, message: string, statusCode = 409, detail?: Record<string, unknown>) {
    super(message);
    this.name = "BotStoreWriteError";
    this.code = code;
    this.statusCode = statusCode;
    if (detail) this.detail = detail;
  }
}

export interface BotStoreModelPatch {
  model_binding?: ModelBinding;
  /** lifecycle（Team disabled）：只由 Team 寫入面使用；`PUT /api/bots/:botId` 不接受。 */
  status?: "active" | "disabled";
  purpose_overrides?: Partial<Record<BotPurpose, ModelBinding | null>>;
}

export interface BotStoreWritePolicy {
  /** 寫入時可用性檢查（§4.4）：所有選中的 provider/model 必須在已啟用清單。 */
  providerSnapshot?: ProviderCenterSnapshot | null;
}

export interface BotStoreWriteResult {
  bot: LoadedBot;
  override_path: string;
  override_sha256: string;
}

export function tenantBotOverridePath(tenantDir: string, botId: string): string {
  return path.join(path.resolve(tenantDir), "overrides", "bots", botIdSafeDir(botId), "bot.override.yaml");
}

/** 樂觀鎖基準：目前 override 檔內容 sha256（檔案不存在 = 空字串 sha256）。 */
export function readBotStoreOverrideSha(tenantDir: string, botId: string): string {
  const file = tenantBotOverridePath(tenantDir, botId);
  return sha256Text(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 全域寫入守門（state invalid／preparing／reversing）。 */
function assertBotStoreWritable(tenantsRoot: string): void {
  try {
    assertBotAuthorityStateUsable(tenantsRoot);
  } catch (error) {
    throw new BotStoreWriteError(
      "BOT_CUTOVER_STATE_INVALID",
      error instanceof Error ? error.message : "bot authority cutover state 損壞",
      409,
    );
  }
  if (isBotCutoverWriteFrozen(tenantsRoot)) {
    throw new BotStoreWriteError(
      "CUTOVER_FROZEN",
      "bot authority cutover 進行中（preparing／reversing）：全域停寫 bot store。",
      409,
    );
  }
}

function assertInsideRoot(rootDir: string, absFile: string, label: string): void {
  const root = path.resolve(rootDir);
  const abs = path.resolve(absFile);
  if (abs !== root && !abs.startsWith(`${root}${path.sep}`)) {
    throw new BotStoreWriteError("INVALID_BOT_PATH", `${label} 路徑逃出 root`, 400);
  }
  let existing = path.dirname(abs);
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  const rootAnchor = fs.existsSync(root) ? fs.realpathSync(root) : null;
  const existingReal = fs.existsSync(existing) ? fs.realpathSync(existing) : existing;
  if (rootAnchor) {
    if (existingReal !== rootAnchor && !existingReal.startsWith(`${rootAnchor}${path.sep}`)) {
      throw new BotStoreWriteError("INVALID_BOT_PATH", `${label} parent realpath 逃出 root`, 400);
    }
    if (fs.existsSync(abs)) {
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) {
        throw new BotStoreWriteError("INVALID_BOT_PATH", `${label} 不可為 symlink`, 400);
      }
      const targetReal = fs.realpathSync(abs);
      if (targetReal !== rootAnchor && !targetReal.startsWith(`${rootAnchor}${path.sep}`)) {
        throw new BotStoreWriteError("INVALID_BOT_PATH", `${label} realpath 逃出 root`, 400);
      }
    }
  }
}

function writeTextAtomic(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
}

function recordRevisionIfPossible(tenantDir: string, bot: LoadedBot): void {
  try {
    const db = CatalogDb.open(tenantDir);
    try {
      recordLoadedBotRevision(db.db, bot);
    } finally {
      db.close();
    }
  } catch {
    // revision 是觀測投影；DB 不可用時不阻擋寫入
  }
}

function sameBinding(a: ModelBinding | null | undefined, b: ModelBinding | null | undefined): boolean {
  const norm = (value: ModelBinding | null | undefined): Record<string, unknown> | null => {
    if (!value) return null;
    return {
      provider: value.provider,
      model: value.model,
      ...(value.thinking !== undefined ? { thinking: value.thinking } : {}),
      ...(value.max_tokens !== undefined ? { max_tokens: value.max_tokens } : {}),
    };
  };
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

// ── 跨 process 樂觀鎖（lockfile）────────────────────────────────────────────

function lockPathFor(file: string): string {
  return `${file}.lock`;
}

/** P1-3 v2：共用 process-lock（owner／pid 存活判定／lease；不用固定 30s stale）。 */
function acquireFileLock(lockPath: string): () => void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  try {
    const handle = acquireProcessLock(lockPath, { owner: "bot-store", waitMs: 10_000, pollMs: 5 });
    return () => handle.release();
  } catch (error) {
    if (error instanceof ProcessLockBusyError) {
      throw new BotStoreWriteError("CUTOVER_LOCK_BUSY", error.message, 409);
    }
    throw new BotStoreWriteError(
      "BOT_STORE_LOCK_FAILED",
      `無法取得 bot store 寫入鎖：${error instanceof Error ? error.message : String(error)}`,
      500,
    );
  }
}


// ── 驗證與合併 ───────────────────────────────────────────────────────────────

function assertPatchBindingsEnabled(patch: BotStoreModelPatch, policy?: BotStoreWritePolicy): void {
  const snapshot = policy?.providerSnapshot ?? null;
  if (!snapshot) return;
  const bindings: Array<{ label: string; binding: ModelBinding }> = [];
  if (patch.model_binding) bindings.push({ label: "model_binding", binding: patch.model_binding });
  for (const [purpose, binding] of Object.entries(patch.purpose_overrides ?? {})) {
    if (binding) bindings.push({ label: `purpose_overrides.${purpose}`, binding });
  }
  for (const item of bindings) {
    const enabled = snapshot.enabled_llm_models.some(
      (m) => m.provider === item.binding.provider && m.model === item.binding.model,
    );
    if (!enabled) {
      throw new BotStoreWriteError(
        "MODEL_DISABLED",
        `${item.label} 的模型 ${item.binding.provider}/${item.binding.model} 不在已啟用清單中（請先於供應商中心加入並勾選模型）。`,
        409,
      );
    }
  }
}

function buildNextOverride(params: {
  existingRaw: string | null;
  patch: BotStoreModelPatch;
  label: string;
}): Record<string, unknown> {
  const existing: Record<string, unknown> = (() => {
    if (params.existingRaw === null) return {};
    const parsed = parseYaml(params.existingRaw);
    if (parsed === null || parsed === undefined) return {};
    if (!isRecord(parsed)) {
      throw new BotStoreWriteError("INVALID_BOT_OVERRIDE", `${params.label} 既有 bot.override.yaml 不是物件`, 409);
    }
    return { ...parsed };
  })();
  const next: Record<string, unknown> = { ...existing };
  let touched = false;
  if (params.patch.model_binding !== undefined) {
    const validated = validateBotModelBinding(params.patch.model_binding, { label: "model_binding" });
    if (!validated.ok) throw new BotStoreWriteError("INVALID_MODEL_BINDING", validated.message, 400);
    next.model_binding = validated.binding;
    touched = true;
  }
  if (params.patch.purpose_overrides !== undefined) {
    const validated = validateBotPurposeOverrides(params.patch.purpose_overrides, {
      label: "purpose_overrides",
      allowNull: true,
    });
    if (!validated.ok) throw new BotStoreWriteError("INVALID_MODEL_BINDING", validated.message, 400);
    const cleaned: Record<string, ModelBinding> = {};
    for (const [purpose, binding] of Object.entries(validated.overrides)) {
      if (binding) cleaned[purpose] = binding;
    }
    if (Object.keys(cleaned).length === 0) delete next.purpose_overrides;
    else next.purpose_overrides = cleaned;
    touched = true;
  }
  if (params.patch.status !== undefined) {
    if (params.patch.status !== "active" && params.patch.status !== "disabled") {
      throw new BotStoreWriteError("INVALID_BOT_STATUS", "status 只能是 active 或 disabled", 400);
    }
    next.status = params.patch.status;
    touched = true;
  }
  if (!touched) {
    throw new BotStoreWriteError("INVALID_BODY", "需要 model_binding、purpose_overrides 或 status", 400);
  }
  return next;
}

interface PlannedTenantWrite {
  tenantDir: string;
  botId: string;
  file: string;
  existingRaw: string | null;
  currentSha: string;
  next: Record<string, unknown>;
  content: string;
  expectedSha256?: string;
}

function planTenantWrite(params: {
  registryDir: string;
  tenantDir: string;
  botId: string;
  patch: BotStoreModelPatch;
  expectedSha256?: string;
  policy?: BotStoreWritePolicy;
}): PlannedTenantWrite {
  const botId = parseBotId(params.botId);
  const file = tenantBotOverridePath(params.tenantDir, botId);
  assertInsideRoot(path.join(params.tenantDir, "overrides", "bots"), file, "bot override");
  const existingRaw = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  const currentSha = sha256Text(existingRaw ?? "");
  if (params.expectedSha256 !== undefined && params.expectedSha256 !== currentSha) {
    throw new BotStoreWriteError(
      "BOT_OPTIMISTIC_LOCK_CONFLICT",
      `bot「${botId}」override 已被其他操作修改（sha256 不符）；請重新讀取後再寫入。`,
      409,
      { bot_id: botId, tenant: path.basename(path.resolve(params.tenantDir)) },
    );
  }
  assertPatchBindingsEnabled(params.patch, params.policy);
  const next = buildNextOverride({ existingRaw, patch: params.patch, label: botId });
  try {
    validateTenantBotOverrideForWrite({
      registryDir: params.registryDir,
      tenantDir: params.tenantDir,
      botId,
      override: next,
    });
  } catch (error) {
    throw new BotStoreWriteError(
      "INVALID_BOT_OVERRIDE",
      error instanceof Error ? error.message : String(error),
      400,
    );
  }
  const content = `# bot store tenant override — cutover 後唯一模型權威（producer: bot-store-writes）\n${stringifyYaml(next)}`;
  return {
    tenantDir: path.resolve(params.tenantDir),
    botId,
    file,
    existingRaw,
    currentSha,
    next,
    content,
    ...(params.expectedSha256 !== undefined ? { expectedSha256: params.expectedSha256 } : {}),
  };
}

function verifyPlannedTenantWrite(params: {
  registryDir: string;
  plan: PlannedTenantWrite;
  patch: BotStoreModelPatch;
}): LoadedBot {
  const { plan, patch } = params;
  const entry = loadBotEntry({
    registryDir: params.registryDir,
    tenantDir: plan.tenantDir,
    botId: plan.botId,
    ignorePending: true,
  });
  if (!entry || !entry.available) {
    throw new BotStoreWriteError(
      "BOT_STORE_WRITE_FAILED",
      `寫入後 bot 無法載入（${entry && !entry.available ? entry.reason_code : "BOT_NOT_FOUND"}）：${
        entry && !entry.available ? entry.message : ""
      }`,
      500,
    );
  }
  const bot = entry.bot;
  if (patch.model_binding !== undefined && !sameBinding(bot.config.model_binding, patch.model_binding)) {
    throw new BotStoreWriteError("BOT_STORE_WRITE_FAILED", "寫入後驗證失敗：model_binding 未生效", 500);
  }
  if (patch.purpose_overrides !== undefined) {
    for (const [purpose, binding] of Object.entries(patch.purpose_overrides)) {
      if (binding !== null && binding !== undefined) {
        if (!sameBinding(bot.config.purpose_overrides[purpose as BotPurpose], binding)) {
          throw new BotStoreWriteError(
            "BOT_STORE_WRITE_FAILED",
            `寫入後驗證失敗：purpose_overrides.${purpose} 未生效`,
            500,
          );
        }
      } else if (bot.config.purpose_overrides[purpose as BotPurpose]) {
        throw new BotStoreWriteError(
          "BOT_STORE_WRITE_FAILED",
          `寫入後驗證失敗：purpose_overrides.${purpose} 未清除`,
          500,
        );
      }
    }
  }
  if (patch.status !== undefined && bot.config.status !== patch.status) {
    throw new BotStoreWriteError(
      "BOT_STORE_WRITE_FAILED",
      `寫入後驗證失敗：status=${bot.config.status} 與要求的 ${patch.status} 不符`,
      500,
    );
  }
  return bot;
}

/** P1-3 v2：rollback 必須驗證（不得吞失敗）；回傳是否真的回到 beforeRaw。 */
function restoreRawStrict(file: string, beforeRaw: string | null): { ok: boolean; error?: string } {
  try {
    if (beforeRaw === null) {
      if (fs.existsSync(file)) fs.rmSync(file, { force: true });
      if (fs.existsSync(file)) return { ok: false, error: "還原後檔案仍存在（刪除失敗）" };
      return { ok: true };
    }
    writeTextAtomic(file, beforeRaw);
    const after = fs.readFileSync(file, "utf8");
    if (after !== beforeRaw) return { ok: false, error: "還原後內容與 before 不符" };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function rollbackPlansStrict(plans: PlannedTenantWrite[]): string[] {
  const failures: string[] = [];
  for (const plan of [...plans].reverse()) {
    const result = restoreRawStrict(plan.file, plan.existingRaw);
    if (!result.ok) failures.push(`${plan.file}: ${result.error ?? "unknown"}`);
  }
  return failures;
}

/**
 * 單一可寫入口：寫 tenant bot override（樂觀鎖＋跨 process lockfile）。
 * - cutover 後使用（cutover 前仍由舊權威寫入再投影）。
 * - state 損壞 → BOT_CUTOVER_STATE_INVALID；preparing／reversing → CUTOVER_FROZEN。
 */
function writeTenantBotStoreModelInner(
  params: {
    registryDir: string;
    tenantDir: string;
    botId: string;
    patch: BotStoreModelPatch;
    expectedSha256?: string;
    now?: string;
  } & BotStoreWritePolicy,
): BotStoreWriteResult {
  const tenantsRoot = tenantsRootForTenantDir(params.tenantDir);
  assertBotStoreWritable(tenantsRoot);
  const policy: BotStoreWritePolicy = { providerSnapshot: params.providerSnapshot ?? null };
  let plan: PlannedTenantWrite;
  try {
    plan = planTenantWrite({ ...params, policy });
  } catch (error) {
    if (error instanceof BotStoreWriteError) throw error;
    throw new BotStoreWriteError("INVALID_BOT_ID", error instanceof Error ? error.message : "bot_id 不合法", 400);
  }
  const lockPath = lockPathFor(plan.file);
  const release = acquireFileLock(lockPath);
  let verified: LoadedBot | null = null;
  try {
    // 取得鎖後「重讀」：以磁碟現值重算 SHA 並重新合併（跨 process 原子樂觀鎖）。
    const locked = planTenantWrite({ ...params, policy });
    plan = locked;
    try {
      writeTextAtomic(plan.file, plan.content);
      verified = verifyPlannedTenantWrite({ registryDir: params.registryDir, plan, patch: params.patch });
    } catch (error) {
      const restored = restoreRawStrict(plan.file, plan.existingRaw);
      if (!restored.ok) {
        throw new BotStoreWriteError(
          "BOT_STORE_ROLLBACK_FAILED",
          `bot store rollback 失敗（fail closed）：${restored.error ?? "unknown"}；原始錯誤：${error instanceof Error ? error.message : String(error)}`,
          500,
          { rollback_failed: true },
        );
      }
      if (error instanceof BotStoreWriteError) throw error;
      throw new BotStoreWriteError(
        "BOT_STORE_WRITE_FAILED",
        `bot store 寫入後驗證失敗，已還原：${error instanceof Error ? error.message : String(error)}`,
        500,
      );
    }
  } finally {
    release();
  }
  recordRevisionIfPossible(plan.tenantDir, verified!);
  return {
    bot: verified!,
    override_path: plan.file,
    override_sha256: sha256Text(fs.readFileSync(plan.file, "utf8")),
  };
}

/**
 * 多 tenant 批次寫入（P1-4）：全成或全敗。
 * 先全數驗證 → 依 lock 路徑排序全部加鎖 → 加鎖後全部重讀重驗（含 expected SHA）→ 全部寫 →
 * 全部讀回驗；任何一步失敗還原全部原檔。
 */
function writeTenantBotStoreModelBatchInner(
  params: {
    registryDir: string;
    tenantsRoot: string;
    writes: Array<{
      tenantDir: string;
      botId: string;
      patch: BotStoreModelPatch;
      expectedSha256?: string;
    }>;
    /** 測試故障注入：第一個已寫、第二個寫完後 throw。 */
    fault?: (stage: "after_write", index: number) => void;
  } & BotStoreWritePolicy,
): BotStoreWriteResult[] {
  assertBotStoreWritable(params.tenantsRoot);
  if (params.writes.length === 0) return [];
  const plans = params.writes.map((write) => {
    try {
      return { params: write, plan: planTenantWrite({ registryDir: params.registryDir, ...write, policy: params }) };
    } catch (error) {
      if (error instanceof BotStoreWriteError) throw error;
      throw new BotStoreWriteError("INVALID_BOT_ID", error instanceof Error ? error.message : "bot_id 不合法", 400);
    }
  });
  const releases: Array<() => void> = [];
  const applied: PlannedTenantWrite[] = [];
  try {
    for (const item of [...plans].sort((a, b) => a.plan.file.localeCompare(b.plan.file))) {
      releases.push(acquireFileLock(lockPathFor(item.plan.file)));
    }
    const verified: Array<{ plan: PlannedTenantWrite; bot: LoadedBot }> = [];
    // 加鎖後重讀重驗（expected SHA 在此時才是權威判定）
    const lockedPlans = plans.map((item) => ({
      ...item,
      plan: planTenantWrite({ registryDir: params.registryDir, ...item.params, policy: params }),
    }));
    try {
      for (const [index, item] of lockedPlans.entries()) {
        writeTextAtomic(item.plan.file, item.plan.content);
        applied.push(item.plan);
        params.fault?.("after_write", index);
      }
      for (const item of lockedPlans) {
        const bot = verifyPlannedTenantWrite({
          registryDir: params.registryDir,
          plan: item.plan,
          patch: item.params.patch,
        });
        verified.push({ plan: item.plan, bot });
      }
    } catch (error) {
      const failures = rollbackPlansStrict(applied);
      if (failures.length > 0) {
        throw new BotStoreWriteError(
          "BOT_STORE_ROLLBACK_FAILED",
          `批次 bot store rollback 不完整（fail closed）：${failures.join("；")}；原始錯誤：${error instanceof Error ? error.message : String(error)}`,
          500,
          { rollback_failed: true, failed: failures },
        );
      }
      if (error instanceof BotStoreWriteError) throw error;
      throw new BotStoreWriteError(
        "BOT_STORE_WRITE_FAILED",
        `批次 bot store 寫入失敗，已全部還原：${error instanceof Error ? error.message : String(error)}`,
        500,
      );
    }
    for (const item of verified) recordRevisionIfPossible(item.plan.tenantDir, item.bot);
    return verified.map((item) => ({
      bot: item.bot,
      override_path: item.plan.file,
      override_sha256: sha256Text(fs.readFileSync(item.plan.file, "utf8")),
    }));
  } finally {
    for (const release of releases.reverse()) release();
  }
}

/**
 * 單一可寫入口（engine scope）：寫 registry base bot.yaml。
 * 僅 cutover 有效（且非 preparing／reversing）時允許；baseOnly loader 必須帶 cutoverActive=true，
 * 不再以舊 role YAML 作為 drift 基準。
 */
function writeBaseBotStoreModelInner(
  params: {
    registryDir: string;
    tenantsRoot: string;
    botId: string;
    patch: BotStoreModelPatch;
    expectedSha256?: string;
  } & BotStoreWritePolicy,
): BotStoreWriteResult {
  const registryDir = path.resolve(params.registryDir);
  const tenantsRoot = path.resolve(params.tenantsRoot);
  let mode: string;
  try {
    mode = assertBotAuthorityStateUsable(tenantsRoot);
  } catch (error) {
    throw new BotStoreWriteError(
      "BOT_CUTOVER_STATE_INVALID",
      error instanceof Error ? error.message : "bot authority cutover state 損壞",
      409,
    );
  }
  if (mode !== "cutover_valid") {
    throw new BotStoreWriteError(
      "BOT_CUTOVER_REQUIRED",
      "base bot 模型寫入只在 cutover 後經 bot store；pre-cutover 請走舊 role profile（engine PATCH）",
      409,
    );
  }
  if (isBotCutoverWriteFrozen(tenantsRoot)) {
    throw new BotStoreWriteError("CUTOVER_FROZEN", "bot authority cutover 進行中：全域停寫 base bot store。", 409);
  }
  const botId = parseBotId(params.botId);
  const file = path.join(registryDir, "bots", botIdSafeDir(botId), "bot.yaml");
  assertInsideRoot(path.join(registryDir, "bots"), file, "base bot.yaml");
  if (!fs.existsSync(file)) {
    throw new BotStoreWriteError("BOT_NOT_FOUND", `找不到 base bot：${botId}`, 404);
  }
  assertPatchBindingsEnabled(params.patch, params);
  const release = acquireFileLock(lockPathFor(file));
  let beforeRaw: string | null = null;
  try {
    beforeRaw = fs.readFileSync(file, "utf8");
    const currentSha = sha256Text(beforeRaw);
    if (params.expectedSha256 !== undefined && params.expectedSha256 !== currentSha) {
      throw new BotStoreWriteError(
        "BOT_OPTIMISTIC_LOCK_CONFLICT",
        `base bot「${botId}」已被其他操作修改（sha256 不符）。`,
        409,
      );
    }
    const parsed = parseYaml(beforeRaw);
    if (!isRecord(parsed)) {
      throw new BotStoreWriteError("INVALID_BOT_REGISTRY", "base bot.yaml 不是物件", 409);
    }
    const next: Record<string, unknown> = { ...parsed };
    if (params.patch.model_binding !== undefined) {
      const validated = validateBotModelBinding(params.patch.model_binding, { label: "model_binding" });
      if (!validated.ok) throw new BotStoreWriteError("INVALID_MODEL_BINDING", validated.message, 400);
      next.model_binding = validated.binding;
    }
    if (params.patch.purpose_overrides !== undefined) {
      const validated = validateBotPurposeOverrides(params.patch.purpose_overrides, {
        label: "purpose_overrides",
        allowNull: true,
      });
      if (!validated.ok) throw new BotStoreWriteError("INVALID_MODEL_BINDING", validated.message, 400);
      const cleaned: Record<string, ModelBinding> = {};
      for (const [purpose, binding] of Object.entries(validated.overrides)) {
        if (binding) cleaned[purpose] = binding;
      }
      if (Object.keys(cleaned).length === 0) delete next.purpose_overrides;
      else next.purpose_overrides = cleaned;
    }
    if (params.patch.status !== undefined) {
      if (params.patch.status !== "active" && params.patch.status !== "disabled") {
        throw new BotStoreWriteError("INVALID_BOT_STATUS", "status 只能是 active 或 disabled", 400);
      }
      next.status = params.patch.status;
    }
    if (typeof next.bot_revision === "number" && Number.isInteger(next.bot_revision)) {
      next.bot_revision = next.bot_revision + 1;
    }
    try {
      writeTextAtomic(file, stringifyYaml(next));
      const entry = loadBotEntry({
        registryDir,
        botId,
        baseOnly: true,
        ignorePending: true,
        cutoverActive: true,
      });
      if (!entry || !entry.available) {
        throw new BotStoreWriteError(
          "BOT_STORE_WRITE_FAILED",
          `寫入後 base bot 無法載入：${entry && !entry.available ? entry.message : "BOT_NOT_FOUND"}`,
          500,
        );
      }
      if (params.patch.model_binding !== undefined && !sameBinding(entry.bot.config.model_binding, params.patch.model_binding)) {
        throw new BotStoreWriteError("BOT_STORE_WRITE_FAILED", "寫入後驗證失敗：base model_binding 未生效", 500);
      }
      return { bot: entry.bot, override_path: file, override_sha256: sha256Text(fs.readFileSync(file, "utf8")) };
    } catch (error) {
      const restored = restoreRawStrict(file, beforeRaw);
      if (!restored.ok) {
        throw new BotStoreWriteError(
          "BOT_STORE_ROLLBACK_FAILED",
          `base bot store rollback 失敗（fail closed）：${restored.error ?? "unknown"}；原始錯誤：${error instanceof Error ? error.message : String(error)}`,
          500,
          { rollback_failed: true },
        );
      }
      if (error instanceof BotStoreWriteError) throw error;
      throw new BotStoreWriteError(
        "BOT_STORE_WRITE_FAILED",
        `base bot store 寫入後驗證失敗，已還原：${error instanceof Error ? error.message : String(error)}`,
        500,
      );
    }
  } finally {
    release();
  }
}


// ── deployment lock wrappers（P0-1 v2）──────────────────────────────────────

function lockBusyToStoreError(error: unknown): never {
  if (error instanceof ProcessLockBusyError) {
    throw new BotStoreWriteError("CUTOVER_LOCK_BUSY", error.message, 409);
  }
  throw error;
}

export function writeTenantBotStoreModel(
  params: {
    registryDir: string;
    tenantDir: string;
    botId: string;
    patch: BotStoreModelPatch;
    expectedSha256?: string;
    now?: string;
  } & BotStoreWritePolicy,
): BotStoreWriteResult {
  const tenantsRoot = tenantsRootForTenantDir(params.tenantDir);
  try {
    return withDeploymentLock(tenantsRoot, () => writeTenantBotStoreModelInner(params), { waitMs: 15_000 });
  } catch (error) {
    lockBusyToStoreError(error);
  }
}

export function writeTenantBotStoreModelBatch(
  params: {
    registryDir: string;
    tenantsRoot: string;
    writes: Array<{
      tenantDir: string;
      botId: string;
      patch: BotStoreModelPatch;
      expectedSha256?: string;
    }>;
    fault?: (stage: "after_write", index: number) => void;
  } & BotStoreWritePolicy,
): BotStoreWriteResult[] {
  try {
    return withDeploymentLock(params.tenantsRoot, () => writeTenantBotStoreModelBatchInner(params), {
      waitMs: 15_000,
    });
  } catch (error) {
    lockBusyToStoreError(error);
  }
}

export function writeBaseBotStoreModel(
  params: {
    registryDir: string;
    tenantsRoot: string;
    botId: string;
    patch: BotStoreModelPatch;
    expectedSha256?: string;
  } & BotStoreWritePolicy,
): BotStoreWriteResult {
  try {
    return withDeploymentLock(params.tenantsRoot, () => writeBaseBotStoreModelInner(params), { waitMs: 15_000 });
  } catch (error) {
    lockBusyToStoreError(error);
  }
}
