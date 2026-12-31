/**
 * Derived read-only bot projection（Phase 1 pre-cutover；proposal §4.3 / §12.5 / §12.9）。
 *
 * 單一寫入權威仍是舊 role YAML（含 tenant role override）與全域 assistant_model。
 * 每次舊寫入成功後同步重建對應 bot projection 並讀回驗證一致；projection 只是衍生視圖。
 *
 * 多檔兩階段（§12.5 v5）：
 *   ① 備份舊權威檔（內容 + sha256）
 *   ② 舊權威檔 temp-file + atomic rename 寫入
 *   ③ 重算投影並 temp-file + atomic rename 寫入
 *   ④ 讀回驗證一致 → 清 pending marker + backup
 *   ③/④ 失敗 → 還原舊權威與投影，回 500 PROJECTION_WRITE_FAILED
 *   還原失敗或程序中斷 → 該 tenant/bot 保留 projection_state='pending_rebuild'（loader quarantine）
 * 備份只含 role/bot 設定（本設計不含任何金鑰／憑證）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { ModelBinding } from "../../shared/types";
import type { LoadedBot } from "../../shared/bot-types";
import { validateBotModelBinding } from "../../shared/bot-model-binding";
import {
  botIdFromSafeDir,
  botIdSafeDir,
  ORCHESTRATOR_BOT_ID,
  WORKSPACE_ASSISTANT_BOT_ID,
} from "./bot-id";
import { findBotEntry, loadBotEntry, loadBotRegistry } from "./bot-registry";
import { selectBotModelForPurpose } from "./bot-model";
import { resolveCatalogConfigPath } from "./model-catalog";
import { normalizeBindingForDigest } from "./bot-digest";
import { loadEffectiveRoleProfile } from "../engine/override-resolver";
import { sha256Text } from "./yaml-guard";
import { HARNESS_ASSET_PROPOSAL_KINDS, HARNESS_PROPOSAL_KINDS, HARNESS_TOOL_IDS } from "../../shared/harness-scope";
import { normalizeModelBinding } from "../../shared/model-binding";
import { CatalogDb } from "../db/catalog-db";
import { recordLoadedBotRevision } from "../db/bot-db";
import { withDeploymentLock } from "./bot-cutover-lock";
import {
  assertBotStoreWriteAllowed,
  isBotCutoverActive,
  isBotCutoverActiveForTenantDir,
  isBotCutoverWriteFrozen,
  tenantsRootForTenantDir,
} from "./bot-cutover-state";
import {
  botTombstonePath,
  buildTombstoneBot,
  loadLatestRevisionBot,
  recordBotTombstone,
  tombstoneMarkerContent,
} from "./bot-tombstone";

export type ProjectionFaultStage =
  | "backup"
  | "write_authority"
  | "write_projection"
  | "verify"
  | "restore";
export type ProjectionFaultHook = (stage: ProjectionFaultStage) => void;

/**
 * Phase 2C：cutover 後 bot store 是唯一模型／寫入權威；所有「以舊 role YAML／assistant_model
 * 為權威」的投影／seed／restore 寫入一律拒絕（不得覆寫或雙寫）。
 */
function assertLegacyProjectionWritesAllowed(tenantsRoot: string, tenantDir?: string): void {
  if (
    isBotCutoverWriteFrozen(tenantsRoot) ||
    (tenantDir && isBotCutoverWriteFrozen(tenantsRootForTenantDir(tenantDir)))
  ) {
    throw new ProjectionWriteError(
      "bot authority cutover 進行中（preparing／reversing）：全域停寫（舊投影交易亦停寫）。",
    );
  }
  if (isBotCutoverActive(tenantsRoot) || (tenantDir && isBotCutoverActiveForTenantDir(tenantDir))) {
    throw new ProjectionWriteError(
      "bot authority cutover 後 bot store 是唯一模型權威；拒絕以舊 role YAML／assistant_model 舊權威重建或覆寫投影（需顯式反向遷移）。",
    );
  }
}

export class ProjectionWriteError extends Error {
  readonly statusCode = 500;
  readonly code = "PROJECTION_WRITE_FAILED" as const;
  readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "ProjectionWriteError";
    this.cause = cause;
  }
}

interface AtomicOptions {
  fault?: ProjectionFaultHook;
}

function writeTextAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

/**
 * 嚴格的檔案刪除：存在就必須真的刪掉；失敗 throw（不得吞錯，尤其用於 restore 路徑）。
 */
function removeFileStrict(filePath: string): void {
  if (!fs.existsSync(filePath) && !isDanglingSymlink(filePath)) return;
  fs.unlinkSync(filePath);
  if (fs.existsSync(filePath) || isDanglingSymlink(filePath)) {
    throw new ProjectionWriteError(`無法刪除檔案：${filePath}`);
  }
}

function isDanglingSymlink(filePath: string): boolean {
  try {
    const stat = fs.lstatSync(filePath);
    return stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function removeFileIfExists(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // 僅用於 property 衍生前的殘留清理；交易/restore 路徑一律用 removeFileStrict。
  }
}

/**
 * 寫入前的 realpath containment（§2.5 / J8）：
 * - 目標路徑必須在 root 內（lexical）
 * - 既有 parent / target 的 realpath 必須仍在 root 內（symlink 不得逃出）
 * - 新檔只驗既有 parent realpath（不要求 target 已存在）
 */
function assertContainedTarget(rootDir: string, targetPath: string, label = "target"): void {
  const rootAbs = path.resolve(rootDir);
  const targetAbs = path.resolve(targetPath);
  if (targetAbs !== rootAbs && !targetAbs.startsWith(rootAbs + path.sep)) {
    throw new ProjectionWriteError(`${label} 路徑逃出 root：${targetPath}`);
  }
  let existing = path.dirname(targetAbs);
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  const rootExists = fs.existsSync(rootAbs);
  let rootAnchor = rootAbs;
  while (!fs.existsSync(rootAnchor)) {
    const parent = path.dirname(rootAnchor);
    if (parent === rootAnchor) break;
    rootAnchor = parent;
  }
  const rootReal = fs.existsSync(rootAnchor) ? fs.realpathSync(rootAnchor) : rootAnchor;
  const existingReal = fs.existsSync(existing) ? fs.realpathSync(existing) : existing;
  const inside = rootExists
    ? existingReal === rootReal || existingReal.startsWith(rootReal + path.sep)
    : // root 尚未建立：existing 只能是 rootAnchor（或前提是 target parent 走既有路徑到 rootAnchor）
      existingReal === rootReal || rootReal.startsWith(existingReal + path.sep);
  if (!inside) {
    throw new ProjectionWriteError(`${label} 既有 parent realpath 逃出 root：${existing}`);
  }
  if (fs.existsSync(targetAbs) || isDanglingSymlink(targetAbs)) {
    if (isDanglingSymlink(targetAbs) && !fs.existsSync(targetAbs)) {
      throw new ProjectionWriteError(`${label} 是 dangling symlink，拒絕寫入：${targetPath}`);
    }
    const targetReal = fs.realpathSync(targetAbs);
    if (targetReal !== rootReal && !targetReal.startsWith(rootReal + path.sep)) {
      throw new ProjectionWriteError(`${label} target realpath 逃出 root：${targetPath}`);
    }
  }
}

function writeProjectionAtomic(rootDir: string, filePath: string, content: string): void {
  assertContainedTarget(rootDir, filePath, "projection");
  writeTextAtomic(filePath, content);
}

function markerPath(botDir: string): string {
  return path.join(botDir, "projection_state.json");
}

function writePendingMarker(botDir: string, botId: string, now: string): void {
  assertContainedTarget(path.dirname(botDir), botDir, "pending marker dir");
  assertContainedTarget(path.dirname(botDir), markerPath(botDir), "pending marker");
  writeTextAtomic(
    markerPath(botDir),
    `${JSON.stringify({ state: "pending_rebuild", bot_id: botId, at: now }, null, 2)}\n`,
  );
}

function clearPendingMarker(botDir: string): void {
  // strict：marker 若存在卻刪不掉，必須讓呼叫端知道（不得誤以為已清）。
  const marker = markerPath(botDir);
  if (fs.existsSync(marker) || isDanglingSymlink(marker)) {
    assertContainedTarget(path.dirname(botDir), marker, "pending marker");
    removeFileStrict(marker);
  }
}

interface PendingMarkerSnapshot {
  target: PendingTarget;
  existed: boolean;
  content: string | null;
}

function snapshotPendingMarkers(targets: PendingTarget[]): PendingMarkerSnapshot[] {
  const snapshots: PendingMarkerSnapshot[] = [];
  for (const target of targets) {
    const marker = markerPath(target.dir);
    let existed = false;
    let content: string | null = null;
    if (fs.existsSync(marker) || isDanglingSymlink(marker)) {
      assertContainedTarget(path.dirname(target.dir), marker, "pending marker snapshot");
      existed = true;
      content = fs.readFileSync(marker, "utf8");
    }
    snapshots.push({ target, existed, content });
  }
  return snapshots;
}

/** 還原操作前的 marker 狀態：原本存在的恢復原內容；原本不存在且已完整 restore 才清除。 */
function restorePendingMarkerSnapshots(
  snapshots: PendingMarkerSnapshot[],
  targets: PendingTarget[],
  restoreFailed: boolean,
  now: string,
): void {
  if (snapshots.length === 0) {
    if (restoreFailed) {
      for (const target of targets) {
        try {
          writePendingMarker(target.dir, target.botId, now);
        } catch {
          // ignore
        }
      }
    }
    return;
  }
  for (const snapshot of snapshots) {
    try {
      if (snapshot.existed && snapshot.content !== null) {
        assertContainedTarget(path.dirname(snapshot.target.dir), markerPath(snapshot.target.dir), "marker restore");
        writeTextAtomic(markerPath(snapshot.target.dir), snapshot.content);
      } else if (restoreFailed) {
        writePendingMarker(snapshot.target.dir, snapshot.target.botId, now);
      } else {
        clearPendingMarker(snapshot.target.dir);
      }
    } catch {
      if (!restoreFailed) throw new ProjectionWriteError("無法還原 pending_rebuild marker");
      // restoreFailed 時盡力保留/重建 marker
      try {
        writePendingMarker(snapshot.target.dir, snapshot.target.botId, now);
      } catch {
        // ignore
      }
    }
  }
}

function tenantBotDir(tenantDir: string, botId: string): string {
  return path.join(tenantDir, "overrides", "bots", botIdSafeDir(botId));
}

function baseBotDir(registryDir: string, botId: string): string {
  return path.join(registryDir, "bots", botIdSafeDir(botId));
}

function listTenantDirs(tenantsRoot: string): string[] {
  if (!fs.existsSync(tenantsRoot)) return [];
  return fs
    .readdirSync(tenantsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(tenantsRoot, entry.name, "tenant.yaml")))
    .map((entry) => entry.name)
    .sort();
}

export function listGlobalRoleRefs(registryDir: string): string[] {
  const out: string[] = [];
  const root = path.join(registryDir, "roles");
  const walk = (dir: string, prefix: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (fs.existsSync(path.join(abs, "profile.yaml"))) out.push(rel);
      walk(abs, rel);
    }
  };
  walk(root, "");
  return out.sort();
}

export function listTenantOverrideRoleRefs(registryDir: string, tenantDir: string): string[] {
  const out: string[] = [];
  const root = path.join(tenantDir, "overrides", "roles");
  const walk = (dir: string, prefix: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      const profileFile = path.join(abs, "profile.yaml");
      const overrideFile = path.join(abs, "profile.override.yaml");
      const baseProfile = path.join(registryDir, "roles", rel, "profile.yaml");
      if (fs.existsSync(profileFile)) {
        if (!fs.existsSync(baseProfile)) out.push(rel);
      } else if (fs.existsSync(overrideFile)) {
        out.push(rel);
      }
      walk(abs, rel);
    }
  };
  walk(root, "");
  return out.sort();
}

function tenantHasCustomRole(registryDir: string, tenantDir: string, roleRef: string): boolean {
  const baseProfile = path.join(registryDir, "roles", roleRef, "profile.yaml");
  if (fs.existsSync(baseProfile)) return false;
  return fs.existsSync(path.join(tenantDir, "overrides", "roles", roleRef, "profile.yaml"));
}

function tenantHasRoleOverrideFile(tenantDir: string, roleRef: string): boolean {
  const dir = path.join(tenantDir, "overrides", "roles", roleRef);
  return (
    fs.existsSync(path.join(dir, "profile.override.yaml")) ||
    fs.existsSync(path.join(dir, "profile.yaml")) ||
    fs.existsSync(path.join(dir, "overlay.append.md"))
  );
}

function classifyRole(roleRef: string, profile: Record<string, unknown>): "visual-qa" | "visual" | "content" {
  if (roleRef === "reviewers/vlm-visual-qa") return "visual-qa";
  if (roleRef === "art-director" || roleRef === "video-director") return "visual";
  const stage = typeof profile.stage === "string" ? profile.stage : "";
  if (/^CHECKER_VISUAL/i.test(stage)) return "visual-qa";
  return "content";
}

function roleModelBindingOrNull(profile: Record<string, unknown>, label: string): ModelBinding | null {
  const raw = profile.model_binding;
  if (raw === undefined || raw === null) return null;
  const validated = validateBotModelBinding(raw, { label: `${label}.model_binding` });
  if (!validated.ok) {
    throw new ProjectionWriteError(`角色 ${label} 的 model_binding 無效：${validated.message}`);
  }
  return validated.binding;
}

function bindingForYaml(binding: ModelBinding | null): Record<string, unknown> | null {
  if (!binding) return null;
  return {
    provider: binding.provider,
    model: binding.model,
    ...(binding.thinking ? { thinking: binding.thinking } : {}),
    ...(binding.max_tokens !== undefined ? { max_tokens: binding.max_tokens } : {}),
  };
}

interface BaseBotDerivation {
  botId: string;
  safeDir: string;
  path: string;
  content: string;
  config: Record<string, unknown>;
  changed: boolean;
  revision: number;
}

/** 由 registry 角色 profile 衍生 base bot.yaml（13 內建 role）。 */
export function deriveBaseRoleBot(registryDir: string, roleRef: string): BaseBotDerivation {
  const loaded = loadEffectiveRoleProfile(registryDir, roleRef);
  const profile = loaded.profile as unknown as Record<string, unknown>;
  const botId = `role:${roleRef}`;
  const safeDir = botIdSafeDir(botId);
  const file = path.join(registryDir, "bots", safeDir, "bot.yaml");
  const binding = roleModelBindingOrNull(profile, roleRef);
  const kindClass = classifyRole(roleRef, profile);
  const profiles =
    kindClass === "visual"
      ? ["visual-asset-workspace", "general-advisory"]
      : kindClass === "visual-qa"
        ? ["visual-qa", "general-advisory"]
        : ["content-collab", "general-advisory"];
  const promptModules =
    kindClass === "visual"
      ? ["base-assistant", "scope-boundary", "asset-workspace-system", "brand-visual-rules"]
      : kindClass === "visual-qa"
        ? ["base-assistant", "scope-boundary", "asset-qa-system", "brand-visual-rules"]
        : ["base-assistant", "scope-boundary"];
  const tools = kindClass === "content" ? ["read_campaign_context"] : [...HARNESS_TOOL_IDS];
  const proposalKinds =
    kindClass === "visual"
      ? [...HARNESS_ASSET_PROPOSAL_KINDS]
      : kindClass === "visual-qa"
        ? []
        : kindClass === "content"
          ? [...HARNESS_PROPOSAL_KINDS].filter((kind) => !HARNESS_ASSET_PROPOSAL_KINDS.includes(kind))
          : [];
  const displayName =
    (typeof profile.display_name === "string" && profile.display_name) ||
    (typeof profile.name === "string" && profile.name) ||
    roleRef;
  const description = typeof profile.description === "string" ? profile.description : "";
  const disabled = profile.disabled === true;
  const maxTurns =
    typeof profile.default_max_turns === "number" && Number.isInteger(profile.default_max_turns) && profile.default_max_turns > 0
      ? profile.default_max_turns
      : 14;

  const existingRaw = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  let existingParsed: Record<string, unknown> | null = null;
  if (existingRaw) {
    try {
      const parsed = parseYaml(existingRaw);
      existingParsed = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      existingParsed = null;
    }
  }

  const buildObject = (revision: number): Record<string, unknown> => ({
    schema_version: 1,
    bot_revision: revision,
    id: botId,
    kind: "role",
    display_name: displayName,
    description,
    role_ref: roleRef,
    status: disabled ? "disabled" : "active",
    ...(binding ? { model_binding: bindingForYaml(binding) } : {}),
    profiles,
    prompt_modules: promptModules,
    skills: [],
    capabilities: { tools, proposal_kinds: proposalKinds },
    a2a: {
      inbox: { allow: [ORCHESTRATOR_BOT_ID], max_hops: 2 },
      outbox: { allow: [ORCHESTRATOR_BOT_ID] },
      auto_reply: false,
    },
    budget: { max_cost_usd_per_day: 5, max_turns: maxTurns },
  });

  const comparable = (obj: Record<string, unknown>): string => {
    const copy = { ...obj };
    delete copy.bot_revision;
    return JSON.stringify(copy);
  };
  const first = buildObject(1);
  if (existingParsed) {
    const existingRevision =
      typeof existingParsed.bot_revision === "number" && existingParsed.bot_revision >= 1
        ? existingParsed.bot_revision
        : 1;
    if (comparable(existingParsed) === comparable(first)) {
      return {
        botId,
        safeDir,
        path: file,
        content: existingRaw!,
        config: { ...existingParsed },
        changed: false,
        revision: existingRevision,
      };
    }
    const nextRevision = existingRevision + 1;
    const next = buildObject(nextRevision);
    const content = `# derived read-only bot projection — 由舊 role profile 衍生（Phase 1 pre-cutover）；請勿手動編輯。\n${stringifyYaml(next)}`;
    return { botId, safeDir, path: file, content, config: next, changed: true, revision: nextRevision };
  }
  const content = `# derived read-only bot projection — 由舊 role profile 衍生（Phase 1 pre-cutover）；請勿手動編輯。\n${stringifyYaml(first)}`;
  return { botId, safeDir, path: file, content, config: first, changed: true, revision: 1 };
}

function allRoleBotIds(registryDir: string): string[] {
  return listGlobalRoleRefs(registryDir).map((ref) => `role:${ref}`);
}

/** 內建 singleton base bot（orchestrator / workspace-assistant）；無 model_binding（初始 unconfigured）。 */
export function deriveSingletonBase(kind: "orchestrator" | "workspace-assistant", registryDir: string): BaseBotDerivation {
  const botId = kind === "orchestrator" ? ORCHESTRATOR_BOT_ID : WORKSPACE_ASSISTANT_BOT_ID;
  const safeDir = botIdSafeDir(botId);
  const file = path.join(registryDir, "bots", safeDir, "bot.yaml");
  const roleIds = allRoleBotIds(registryDir);
  const existingRaw = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  let existingParsed: Record<string, unknown> | null = null;
  if (existingRaw) {
    try {
      const parsed = parseYaml(existingRaw);
      existingParsed = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      existingParsed = null;
    }
  }
  const buildObject = (revision: number): Record<string, unknown> => ({
    schema_version: 1,
    bot_revision: revision,
    id: botId,
    kind,
    display_name: kind === "orchestrator" ? "總控 Orchestrator" : "AI 工作區助理",
    description:
      kind === "orchestrator"
        ? "只負責拆解、分派與彙整；無 mutation 權限，不冒充 recipient，不取得全域 artifact 讀權。"
        : "承接既有全域 assistant_model 的 legacy workspace adapter（D1）；與角色執行模型分離。",
    status: "active",
    profiles: ["general-advisory"],
    prompt_modules: ["base-assistant", "scope-boundary"],
    skills: [],
    capabilities: {
      tools: [],
      proposal_kinds: kind === "orchestrator" ? ["dispatch_a2a_task"] : [],
    },
    a2a: {
      inbox: { allow: kind === "orchestrator" ? roleIds : [ORCHESTRATOR_BOT_ID], max_hops: 2 },
      outbox: { allow: kind === "orchestrator" ? roleIds : [ORCHESTRATOR_BOT_ID] },
      auto_reply: false,
    },
    budget: {},
  });
  const comparable = (obj: Record<string, unknown>): string => {
    const copy = { ...obj };
    delete copy.bot_revision;
    return JSON.stringify(copy);
  };
  const first = buildObject(1);
  if (existingParsed) {
    const existingRevision =
      typeof existingParsed.bot_revision === "number" && existingParsed.bot_revision >= 1
        ? existingParsed.bot_revision
        : 1;
    if (comparable(existingParsed) === comparable(first)) {
      return {
        botId,
        safeDir,
        path: file,
        content: existingRaw!,
        config: { ...existingParsed },
        changed: false,
        revision: existingRevision,
      };
    }
    const nextRevision = existingRevision + 1;
    const next = buildObject(nextRevision);
    const content = `# server 內建 singleton bot（Phase 1 pre-cutover；無 model_binding = unconfigured）。\n${stringifyYaml(next)}`;
    return { botId, safeDir, path: file, content, config: next, changed: true, revision: nextRevision };
  }
  const content = `# server 內建 singleton bot（Phase 1 pre-cutover；無 model_binding = unconfigured）。\n${stringifyYaml(first)}`;
  return { botId, safeDir, path: file, content, config: first, changed: true, revision: 1 };
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** 舊 Team PATCH 後：tenant role override / custom role → derived tenant bot override。 */
export function deriveTenantRoleOverride(
  registryDir: string,
  tenantDir: string,
  roleRef: string,
): { botId: string; path: string; content: string | null; requiresProjection: boolean } {
  const botId = `role:${roleRef}`;
  const safeDir = botIdSafeDir(botId);
  const target = path.join(tenantBotDir(tenantDir, botId), "bot.override.yaml");
  const custom = tenantHasCustomRole(registryDir, tenantDir, roleRef);
  const effective = loadEffectiveRoleProfile(registryDir, roleRef, tenantDir);
  const profile = effective.profile as unknown as Record<string, unknown>;
  const binding = roleModelBindingOrNull(profile, roleRef);
  const disabled = profile.disabled === true;
  if (custom) {
    if (!binding) {
      throw new ProjectionWriteError(
        `自訂角色 ${roleRef} 缺少有效 model_binding，無法完成 bot projection`,
      );
    }
  } else {
    // builtin 角色：若 tenant 沒有 override 且未 disabled，derived projection 走 base（不需 override 檔）
    if (!tenantHasRoleOverrideFile(tenantDir, roleRef) && !disabled) {
      // 若先前殘留 tenant bot override（例如 removed override），投影應清除
      if (fs.existsSync(target)) {
        return { botId, path: target, content: null, requiresProjection: true };
      }
      return { botId, path: target, content: null, requiresProjection: false };
    }
  }
  const baseProfile = custom
    ? null
    : (() => {
        try {
          return loadEffectiveRoleProfile(registryDir, roleRef).profile as unknown as Record<string, unknown>;
        } catch {
          return null;
        }
      })();
  const baseBinding = baseProfile ? roleModelBindingOrNull(baseProfile, roleRef) : null;
  if (!custom && baseBinding && !binding) {
    throw new ProjectionWriteError(
      `角色 ${roleRef} 的 effective model_binding 為空，但 base 有 binding；投影無法用 override 清除（Phase 1 不允許）。`,
    );
  }
  const payload: Record<string, unknown> = {};
  if (binding) payload.model_binding = bindingForYaml(binding);
  if (disabled) payload.status = "disabled";
  payload.description = typeof profile.description === "string" ? profile.description : "";
  // 保留既有 override 的 tenant 可設定欄位（skills/profiles/capabilities/budget/a2a/purpose_overrides）？
  // Phase 1 projection 是 derived，只寫權威換算得到的欄位；若既有 override 有其他 tenant 設定，
  // 由 Phase 2 Team/bot store 接手；此處不得默默覆蓋 tenant 已刻意設定的 bot override 欄位。
  const existing = readYamlRecord(target);
  if (existing) {
    for (const key of [
      "purpose_overrides",
      "profiles",
      "prompt_modules",
      "skills",
      "capabilities",
      "a2a",
      "budget",
    ]) {
      if (hasOwn(existing, key) && !hasOwn(payload, key)) payload[key] = existing[key];
    }
  }
  const content = `# derived read-only bot projection — 由舊 role profile 衍生（Phase 1 pre-cutover）；請勿手動編輯。\n${stringifyYaml(payload)}`;
  return { botId, path: target, content, requiresProjection: true };
}

function readYamlRecord(file: string): Record<string, unknown> | null {
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = parseYaml(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readConfigAssistantModel(configPath?: string): ModelBinding | null {
  const resolvedPath = resolveConfigPath(configPath);
  if (!fs.existsSync(resolvedPath)) return null;
  try {
    const parsed = parseYaml(fs.readFileSync(resolvedPath, "utf8")) as Record<string, unknown> | null;
    if (!parsed) return null;
    return normalizeModelBinding(parsed.assistant_model) ?? null;
  } catch {
    return null;
  }
}

function resolveConfigPath(configPath?: string): string {
  return resolveCatalogConfigPath(configPath);
}

export function deriveWorkspaceAssistantOverride(
  registryDir: string,
  tenantDir: string,
  configPath?: string,
): { botId: string; path: string; content: string | null; binding: ModelBinding | null } {
  const botId = WORKSPACE_ASSISTANT_BOT_ID;
  const target = path.join(tenantBotDir(tenantDir, botId), "bot.override.yaml");
  const binding = readConfigAssistantModel(configPath);
  if (!binding) {
    return { botId, path: target, content: null, binding: null };
  }
  const payload: Record<string, unknown> = { model_binding: bindingForYaml(binding) };
  const existing = readYamlRecord(target);
  if (existing) {
    for (const key of ["purpose_overrides"]) {
      if (hasOwn(existing, key)) payload[key] = existing[key];
    }
  }
  const content = `# derived read-only bot projection — 由全域 assistant_model 衍生（Phase 1 pre-cutover）；請勿手動編輯。\n${stringifyYaml(payload)}`;
  return { botId, path: target, content, binding };
}

/** 載入並驗證投影與舊權威一致（不一致就 throw）。 */
export function verifyRoleBotProjection(params: {
  registryDir: string;
  tenantDir?: string;
  roleRef: string;
  ignorePending?: boolean;
}): LoadedBot {
  const botId = `role:${params.roleRef}`;
  const entry = loadBotEntry({
    registryDir: params.registryDir,
    tenantDir: params.tenantDir,
    botId,
    ...(params.ignorePending ? { ignorePending: true } : {}),
  });
  if (!entry) throw new ProjectionWriteError(`投影驗證失敗：找不到 ${botId}`);
  if (!entry.available) {
    throw new ProjectionWriteError(`投影驗證失敗：${botId} 被隔離（${entry.reason_code}）：${entry.message}`);
  }
  // tombstone（status=deleted）豁免 role profile 存在檢查：由 bot_revisions sanitized snapshot 載入，
  // 永不執行；呼叫端（resolveBotModel／router context）必須看到 deleted 並回 BOT_UNAVAILABLE。
  if (entry.bot.status === "deleted") {
    return entry.bot;
  }
  // Phase 2C cutover 後：bot store 是唯一權威，舊 role YAML 僅備份，不再做投影等值比對。
  if (params.tenantDir && isBotCutoverActiveForTenantDir(params.tenantDir)) {
    return entry.bot;
  }
  const effective = loadEffectiveRoleProfile(params.registryDir, params.roleRef, params.tenantDir);
  const profile = effective.profile as unknown as Record<string, unknown>;
  const expected = roleModelBindingOrNull(profile, params.roleRef);
  if (
    JSON.stringify(normalizeBindingForDigest(entry.bot.config.model_binding)) !==
    JSON.stringify(normalizeBindingForDigest(expected))
  ) {
    throw new ProjectionWriteError(
      `投影驗證失敗：${botId} 的 model_binding 與舊 role profile 不一致`,
    );
  }
  const expectedStatus = profile.disabled === true ? "disabled" : "active";
  if (entry.bot.config.status !== expectedStatus) {
    throw new ProjectionWriteError(
      `投影驗證失敗：${botId} 的 status=${entry.bot.config.status} 與舊 role profile（${expectedStatus}）不一致`,
    );
  }
  const expectedDescription = typeof profile.description === "string" ? profile.description : "";
  if (entry.bot.description !== expectedDescription) {
    throw new ProjectionWriteError(
      `投影驗證失敗：${botId} 的 description 與舊 role profile 不一致`,
    );
  }
  return entry.bot;
}

export function verifyWorkspaceAssistantProjection(params: {
  registryDir: string;
  tenantDir: string;
  configPath?: string;
  ignorePending?: boolean;
}): LoadedBot {
  const entry = loadBotEntry({
    registryDir: params.registryDir,
    tenantDir: params.tenantDir,
    botId: WORKSPACE_ASSISTANT_BOT_ID,
    ...(params.ignorePending ? { ignorePending: true } : {}),
  });
  if (!entry) throw new ProjectionWriteError("投影驗證失敗：找不到 workspace-assistant");
  if (!entry.available) {
    throw new ProjectionWriteError(
      `投影驗證失敗：workspace-assistant 被隔離（${entry.reason_code}）：${entry.message}`,
    );
  }
  // Phase 2C cutover 後：workspace-assistant 的 bot store binding 是權威，不再比對全域 assistant_model。
  if (isBotCutoverActiveForTenantDir(params.tenantDir)) {
    return entry.bot;
  }
  const expected = readConfigAssistantModel(params.configPath);
  if (
    JSON.stringify(normalizeBindingForDigest(entry.bot.config.model_binding)) !==
    JSON.stringify(normalizeBindingForDigest(expected))
  ) {
    throw new ProjectionWriteError(
      "投影驗證失敗：workspace-assistant 的 model_binding 與全域 assistant_model 不一致",
    );
  }
  return entry.bot;
}

export function verifyOrchestratorProjection(params: {
  registryDir: string;
  tenantDir: string;
  ignorePending?: boolean;
}): LoadedBot {
  const entry = loadBotEntry({
    registryDir: params.registryDir,
    tenantDir: params.tenantDir,
    botId: ORCHESTRATOR_BOT_ID,
    ...(params.ignorePending ? { ignorePending: true } : {}),
  });
  if (!entry || !entry.available) {
    throw new ProjectionWriteError(
      `投影驗證失敗：orchestrator ${entry && !entry.available ? entry.message : "不存在"}`,
    );
  }
  return entry.bot;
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
    // revision 是觀測投影；DB 不可用時不阻擋 projection 寫入（下次 seed 會補）
  }
}

export interface ProjectionFileOp {
  path: string;
  content: string | null;
  /** 寫入 containment root；省略時以 path.dirname 為 root。 */
  rootDir?: string;
}

export interface PendingTarget {
  dir: string;
  botId: string;
}

function projectionRootFor(op: ProjectionFileOp): string {
  return op.rootDir ?? path.dirname(op.path);
}

export interface LegacyProjectionWriteParams {
  /** Phase 2C v2：deployment-level lock（與 cutover apply／bot store 寫入序列化）。 */
  tenantsRoot?: string;
  authorityFiles: Array<{ path: string; before: string | null }>;
  pendingTargets: PendingTarget[];
  writeAuthority: () => void;
  computeProjections: () => ProjectionFileOp[];
  verify: (files: ProjectionFileOp[]) => void;
  fault?: ProjectionFaultHook;
  onSuccess?: () => void;
  now?: string;
}

/**
 * 兩階段備份／atomic rename／驗證／失敗還原。
 * - marker 在 verify 成功前不得清除（verify 期間由 loader `ignorePending` 忽略；crash 仍可被隔離）。
 * - restore 的每個 write/remove 必須真的成功；失敗一律保留/重建 pending_rebuild marker。
 * - 失敗一律 throw ProjectionWriteError（statusCode 500 code PROJECTION_WRITE_FAILED），除非是舊權威
 *   writeAuthority 自己的 HTTP 錯誤（409/422）且已完整還原。
 */
function applyLegacyWriteWithProjectionInner(params: LegacyProjectionWriteParams): void {
  const now = params.now ?? new Date().toISOString();
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "mango-bot-projection-"));
  const backupFile = path.join(backupDir, "backup.json");
  const backup: {
    authorities: Array<{ path: string; before: string | null; sha256: string | null }>;
    projections: Array<{ path: string; rootDir: string; existed: boolean; content: string | null }>;
  } = { authorities: [], projections: [] };
  const pendingMarked: PendingTarget[] = [];
  let markerSnapshots: PendingMarkerSnapshot[] = [];
  try {
    params.fault?.("backup");
    markerSnapshots = snapshotPendingMarkers(params.pendingTargets);
    for (const auth of params.authorityFiles) {
      backup.authorities.push({
        path: auth.path,
        before: auth.before,
        sha256: auth.before !== null ? sha256Text(auth.before) : null,
      });
    }
    fs.writeFileSync(backupFile, JSON.stringify(backup), "utf8");
    for (const target of params.pendingTargets) {
      writePendingMarker(target.dir, target.botId, now);
      pendingMarked.push(target);
    }
    params.writeAuthority();
    params.fault?.("write_authority");
    const files = params.computeProjections();
    // 備份既有投影目標
    for (const op of files) {
      const existed = fs.existsSync(op.path);
      backup.projections.push({
        path: op.path,
        rootDir: projectionRootFor(op),
        existed,
        content: existed ? fs.readFileSync(op.path, "utf8") : null,
      });
    }
    fs.writeFileSync(backupFile, JSON.stringify(backup), "utf8");
    for (const op of files) {
      params.fault?.("write_projection");
      if (op.content === null) {
        assertContainedTarget(projectionRootFor(op), op.path, "projection");
        removeFileStrict(op.path);
      } else {
        writeProjectionAtomic(projectionRootFor(op), op.path, op.content);
      }
    }
    params.fault?.("verify");
    params.verify(files);
    // verify 成功後才清除 pending marker（strict：清不掉視為失敗，交由 catch 還原/保留 marker）。
    for (const target of pendingMarked) clearPendingMarker(target.dir);
    fs.rmSync(backupDir, { recursive: true, force: true });
    params.onSuccess?.();
  } catch (error) {
    let restoreFailed = false;
    try {
      params.fault?.("restore");
      // 還原舊權威檔（strict remove；write 必須驗證結果）
      for (const auth of backup.authorities) {
        if (auth.before === null) removeFileStrict(auth.path);
        else writeTextAtomic(auth.path, auth.before);
      }
      // 還原投影檔（strict remove / atomic write）
      for (const proj of backup.projections) {
        if (proj.existed && proj.content !== null) {
          writeProjectionAtomic(proj.rootDir, proj.path, proj.content);
        } else {
          assertContainedTarget(proj.rootDir, proj.path, "projection restore");
          removeFileStrict(proj.path);
        }
      }
      restorePendingMarkerSnapshots(markerSnapshots, params.pendingTargets, false, now);
    } catch {
      restoreFailed = true;
      restorePendingMarkerSnapshots(markerSnapshots, params.pendingTargets, true, now);
    }
    try {
      fs.rmSync(backupDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    const maybeHttp = error as { statusCode?: number; code?: string };
    if (
      !(error instanceof ProjectionWriteError) &&
      !restoreFailed &&
      typeof maybeHttp?.statusCode === "number" &&
      maybeHttp.statusCode !== 500
    ) {
      // 舊權威 writeAuthority 本身失敗（例：樂觀鎖 409／ValidationError 422）：已還原，
      // 保留原錯誤語意（不是 projection 失敗）。
      throw error;
    }
    const causeMessage = error instanceof Error ? error.message : String(error);
    throw new ProjectionWriteError(
      `bot projection 寫入失敗，已嘗試還原舊權威${restoreFailed ? "（還原失敗：已標記 pending_rebuild）" : ""}：${causeMessage}`,
      error,
    );
  }
}

export interface ProjectionFilesTransactionParams {
  /** Phase 2C v2：deployment-level lock。 */
  tenantsRoot?: string;
  files: ProjectionFileOp[];
  pendingTargets: PendingTarget[];
  verify: (files: ProjectionFileOp[]) => void;
  fault?: ProjectionFaultHook;
  now?: string;
}

/**
 * 純投影檔多檔交易（seed / restore-defaults follow-up / custom delete）：
 * 完整 before snapshot → pending marker → atomic write/remove → read-back verify → 清 marker/backup；
 * 任一失敗全部還原；還原失敗保留 pending_rebuild marker；零半寫、零混合狀態。
 */
function applyProjectionFilesTransactionInner(params: ProjectionFilesTransactionParams): void {
  const now = params.now ?? new Date().toISOString();
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "mango-bot-projection-"));
  const backup: Array<{ path: string; rootDir: string; existed: boolean; content: string | null }> = [];
  const pendingMarked: PendingTarget[] = [];
  let markerSnapshots: PendingMarkerSnapshot[] = [];
  try {
    params.fault?.("backup");
    markerSnapshots = snapshotPendingMarkers(params.pendingTargets);
    for (const op of params.files) {
      const existed = fs.existsSync(op.path);
      backup.push({
        path: op.path,
        rootDir: projectionRootFor(op),
        existed,
        content: existed ? fs.readFileSync(op.path, "utf8") : null,
      });
    }
    for (const target of params.pendingTargets) {
      writePendingMarker(target.dir, target.botId, now);
      pendingMarked.push(target);
    }
    for (const op of params.files) {
      params.fault?.("write_projection");
      if (op.content === null) {
        assertContainedTarget(projectionRootFor(op), op.path, "projection");
        removeFileStrict(op.path);
      } else {
        writeProjectionAtomic(projectionRootFor(op), op.path, op.content);
      }
    }
    params.fault?.("verify");
    params.verify(params.files);
    for (const target of pendingMarked) clearPendingMarker(target.dir);
    fs.rmSync(backupDir, { recursive: true, force: true });
  } catch (error) {
    let restoreFailed = false;
    try {
      params.fault?.("restore");
      for (const proj of backup) {
        if (proj.existed && proj.content !== null) {
          writeProjectionAtomic(proj.rootDir, proj.path, proj.content);
        } else {
          assertContainedTarget(proj.rootDir, proj.path, "projection restore");
          removeFileStrict(proj.path);
        }
      }
      restorePendingMarkerSnapshots(markerSnapshots, params.pendingTargets, false, now);
    } catch {
      restoreFailed = true;
      restorePendingMarkerSnapshots(markerSnapshots, params.pendingTargets, true, now);
    }
    try {
      fs.rmSync(backupDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    throw new ProjectionWriteError(
      `bot projection 交易失敗，已嘗試還原${restoreFailed ? "（還原失敗：已標記 pending_rebuild）" : ""}：${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
}

/** Phase 2C v2：舊權威投影交易與 deployment lock（cutoff／apply／reverse／bot store 寫入）共用同一把鎖。 */
export function applyLegacyWriteWithProjection(params: LegacyProjectionWriteParams): void {
  if (!params.tenantsRoot) {
    applyLegacyWriteWithProjectionInner(params);
    return;
  }
  withDeploymentLock(params.tenantsRoot, () => applyLegacyWriteWithProjectionInner(params), { waitMs: 15_000 });
}

export function applyProjectionFilesTransaction(params: ProjectionFilesTransactionParams): void {
  if (!params.tenantsRoot) {
    applyProjectionFilesTransactionInner(params);
    return;
  }
  withDeploymentLock(params.tenantsRoot, () => applyProjectionFilesTransactionInner(params), { waitMs: 15_000 });
}

// ── 給 Team / composer 路由用的整合 hook ────────────────────────────────────

export interface RoleProjectionContext {
  registryDir: string;
  tenantsRoot: string;
  tenant?: string;
  roleRef: string;
  fault?: ProjectionFaultHook;
  configPath?: string;
}

/** tenant scope：只投影該 tenant 的 role bot。 */
export function roleProjectionFilesForTenant(ctx: {
  registryDir: string;
  tenantDir: string;
  roleRef: string;
}): { files: ProjectionFileOp[]; targets: PendingTarget[]; botId: string } {
  const derived = deriveTenantRoleOverride(ctx.registryDir, ctx.tenantDir, ctx.roleRef);
  if (!derived.requiresProjection) return { files: [], targets: [], botId: derived.botId };
  return {
    files: [
      {
        path: derived.path,
        content: derived.content,
        rootDir: path.join(ctx.tenantDir, "overrides", "bots"),
      },
    ],
    targets: [{ dir: path.dirname(derived.path), botId: derived.botId }],
    botId: derived.botId,
  };
}

/** 執行 tenant role 寫入 + projection（呼叫端提供 writeAuthority；before 由本函式讀取）。 */
export function writeTenantRoleWithProjection(params: {
  registryDir: string;
  tenantsRoot: string;
  tenant: string;
  roleRef: string;
  authorityPath: string;
  writeAuthority: () => void;
  fault?: ProjectionFaultHook;
  configPath?: string;
  onSuccess?: (bot: LoadedBot | null) => void;
}): void {
  assertLegacyProjectionWritesAllowed(params.tenantsRoot, path.join(params.tenantsRoot, params.tenant));
  const tenantDir = path.join(params.tenantsRoot, params.tenant);
  const before = fs.existsSync(params.authorityPath)
    ? fs.readFileSync(params.authorityPath, "utf8")
    : null;
  let targetPlan: { files: ProjectionFileOp[]; targets: PendingTarget[]; botId: string } = {
    files: [],
    targets: [],
    botId: `role:${params.roleRef}`,
  };
  // pending target 需在 authority 寫入前就決定：用 bot 目錄（即使最後 no-op，marker 也會被清掉）
  const botId = `role:${params.roleRef}`;
  const dir = tenantBotDir(tenantDir, botId);
  let verifiedBot: LoadedBot | null = null;
  applyLegacyWriteWithProjection({
    tenantsRoot: params.tenantsRoot,
    authorityFiles: [{ path: params.authorityPath, before }],
    pendingTargets: [{ dir, botId }],
    writeAuthority: params.writeAuthority,
    computeProjections: () => {
      targetPlan = roleProjectionFilesForTenant({
        registryDir: params.registryDir,
        tenantDir,
        roleRef: params.roleRef,
      });
      return targetPlan.files;
    },
    verify: () => {
      verifiedBot = verifyRoleBotProjection({
        registryDir: params.registryDir,
        tenantDir,
        roleRef: params.roleRef,
        ignorePending: true,
      });
    },
    fault: params.fault,
    onSuccess: () => params.onSuccess?.(verifiedBot),
  });
  if (verifiedBot) recordRevisionIfPossible(tenantDir, verifiedBot);
}

/** engine scope：base role profile 改動 → rebuild base bot + 所有 tenant 投影（有 override 或殘留檔者）。 */
export function writeEngineRoleWithProjection(params: {
  registryDir: string;
  tenantsRoot: string;
  roleRef: string;
  authorityPath: string;
  writeAuthority: () => void;
  fault?: ProjectionFaultHook;
  configPath?: string;
}): void {
  assertLegacyProjectionWritesAllowed(params.tenantsRoot);
  const before = fs.existsSync(params.authorityPath)
    ? fs.readFileSync(params.authorityPath, "utf8")
    : null;
  const tenants = listTenantDirs(params.tenantsRoot);
  const baseDir = baseBotDir(params.registryDir, `role:${params.roleRef}`);
  const targets: PendingTarget[] = [{ dir: baseDir, botId: `role:${params.roleRef}` }];
  for (const tenant of tenants) {
    targets.push({
      dir: tenantBotDir(path.join(params.tenantsRoot, tenant), `role:${params.roleRef}`),
      botId: `role:${params.roleRef}`,
    });
  }
  let verifiedBots: Array<{ tenantDir: string; bot: LoadedBot }> = [];
  applyLegacyWriteWithProjection({
    tenantsRoot: params.tenantsRoot,
    authorityFiles: [{ path: params.authorityPath, before }],
    pendingTargets: targets,
    writeAuthority: params.writeAuthority,
    computeProjections: () => {
      const files: ProjectionFileOp[] = [];
      const base = deriveBaseRoleBot(params.registryDir, params.roleRef);
      files.push({
        path: base.path,
        content: base.content,
        rootDir: path.join(params.registryDir, "bots"),
      });
      for (const tenant of tenants) {
        const tenantDir = path.join(params.tenantsRoot, tenant);
        if (hasCustomRoleProfile(params.registryDir, tenantDir, params.roleRef)) continue;
        const derived = deriveTenantRoleOverride(params.registryDir, tenantDir, params.roleRef);
        if (derived.requiresProjection || fs.existsSync(derived.path)) {
          files.push({
            path: derived.path,
            content: derived.content,
            rootDir: path.join(tenantDir, "overrides", "bots"),
          });
        }
      }
      return files;
    },
    verify: () => {
      // base-only 驗證（tenant 逐一驗證）
      const baseEntry = loadBotEntry({
        registryDir: params.registryDir,
        botId: `role:${params.roleRef}`,
        baseOnly: true,
        ignorePending: true,
      });
      if (!baseEntry || !baseEntry.available) {
        throw new ProjectionWriteError(
          `base bot 投影驗證失敗：${baseEntry && !baseEntry.available ? baseEntry.message : "不存在"}`,
        );
      }
      verifiedBots = [];
      for (const tenant of tenants) {
        const tenantDir = path.join(params.tenantsRoot, tenant);
        const bot = verifyRoleBotProjection({
          registryDir: params.registryDir,
          tenantDir,
          roleRef: params.roleRef,
          ignorePending: true,
        });
        verifiedBots.push({ tenantDir, bot });
      }
    },
    fault: params.fault,
  });
  for (const { tenantDir, bot } of verifiedBots) recordRevisionIfPossible(tenantDir, bot);
}

function hasCustomRoleProfile(registryDir: string, tenantDir: string, roleRef: string): boolean {
  return tenantHasCustomRole(registryDir, tenantDir, roleRef);
}

/** POST /api/roles（custom role）成功後：寫 role profile/overlay + 投影（冪等可重跑）。 */
export function writeCustomRoleWithProjection(params: {
  registryDir: string;
  tenantsRoot: string;
  tenant: string;
  roleRef: string;
  profilePath: string;
  profileContent: string;
  overlayPath: string;
  overlayContent: string;
  fault?: ProjectionFaultHook;
}): LoadedBot {
  assertLegacyProjectionWritesAllowed(params.tenantsRoot, path.join(params.tenantsRoot, params.tenant));
  const tenantDir = path.join(params.tenantsRoot, params.tenant);
  const profileBefore = fs.existsSync(params.profilePath) ? fs.readFileSync(params.profilePath, "utf8") : null;
  const overlayBefore = fs.existsSync(params.overlayPath) ? fs.readFileSync(params.overlayPath, "utf8") : null;
  const botId = `role:${params.roleRef}`;
  const markerDir = tenantBotDir(tenantDir, botId);
  let verified: LoadedBot | null = null;
  applyLegacyWriteWithProjection({
    tenantsRoot: params.tenantsRoot,
    authorityFiles: [
      { path: params.profilePath, before: profileBefore },
      { path: params.overlayPath, before: overlayBefore },
    ],
    pendingTargets: [{ dir: markerDir, botId }],
    writeAuthority: () => {
      writeTextAtomic(params.profilePath, params.profileContent);
      writeTextAtomic(params.overlayPath, params.overlayContent);
    },
    computeProjections: () => {
      const derived = deriveTenantRoleOverride(params.registryDir, tenantDir, params.roleRef);
      const overridesRoot = path.join(tenantDir, "overrides", "bots");
      const ops: ProjectionFileOp[] = [
        {
          path: derived.path,
          content: derived.content,
          rootDir: overridesRoot,
        },
      ];
      // 同一 slug 重新建立角色：清除舊 tombstone marker（不得讓 deleted 狀態殘留）。
      const tombPath = botTombstonePath(tenantDir, botId);
      if (fs.existsSync(tombPath)) {
        ops.push({ path: tombPath, content: null, rootDir: overridesRoot });
      }
      return ops;
    },
    verify: () => {
      verified = verifyRoleBotProjection({
        registryDir: params.registryDir,
        tenantDir,
        roleRef: params.roleRef,
        ignorePending: true,
      });
    },
    fault: params.fault,
  });
  if (verified) recordRevisionIfPossible(tenantDir, verified);
  return verified!;
}

/**
 * composer / updateModelSlots（assistant_model）成功後：寫舊全域設定 + 全部 tenant 的
 * workspace-assistant 投影。payload 由呼叫端傳給 writeAuthority（通常是 updateModelSlots）。
 */
export function writeAssistantModelWithProjection<T>(params: {
  registryDir: string;
  tenantsRoot: string;
  configPath?: string;
  writeAuthority: () => T;
  fault?: ProjectionFaultHook;
}): T {
  assertLegacyProjectionWritesAllowed(params.tenantsRoot);
  const configFile = resolveConfigPath(params.configPath);
  const before = fs.existsSync(configFile) ? fs.readFileSync(configFile, "utf8") : null;
  const tenants = listTenantDirs(params.tenantsRoot);
  const targets: PendingTarget[] = tenants.map((tenant) => ({
    dir: tenantBotDir(path.join(params.tenantsRoot, tenant), WORKSPACE_ASSISTANT_BOT_ID),
    botId: WORKSPACE_ASSISTANT_BOT_ID,
  }));
  let result: T | undefined;
  const verifiedWorkspaceBots: Array<{ tenantDir: string; bot: LoadedBot }> = [];
  applyLegacyWriteWithProjection({
    tenantsRoot: params.tenantsRoot,
    authorityFiles: [{ path: configFile, before }],
    pendingTargets: targets,
    writeAuthority: () => {
      result = params.writeAuthority();
    },
    computeProjections: () => {
      const files: ProjectionFileOp[] = [];
      for (const tenant of tenants) {
        const tenantDir = path.join(params.tenantsRoot, tenant);
        const derived = deriveWorkspaceAssistantOverride(params.registryDir, tenantDir, params.configPath);
        if (derived.content !== null || fs.existsSync(derived.path)) {
          files.push({
            path: derived.path,
            content: derived.content,
            rootDir: path.join(tenantDir, "overrides", "bots"),
          });
        }
      }
      return files;
    },
    verify: () => {
      for (const tenant of tenants) {
        const tenantDir = path.join(params.tenantsRoot, tenant);
        const bot = verifyWorkspaceAssistantProjection({
          registryDir: params.registryDir,
          tenantDir,
          configPath: params.configPath,
          ignorePending: true,
        });
        verifiedWorkspaceBots.push({ tenantDir, bot });
      }
    },
    fault: params.fault,
  });
  for (const { tenantDir, bot } of verifiedWorkspaceBots) recordRevisionIfPossible(tenantDir, bot);
  return result as T;
}

/** 寫 orchestrator model-only（tenant override 白名單只有 model_binding / purpose_overrides）。 */
export function writeOrchestratorModelOverride(params: {
  registryDir: string;
  tenantDir: string;
  patch: { model_binding?: unknown; purpose_overrides?: unknown };
  validateBinding: (value: unknown, label: string) => ModelBinding;
  validatePurposeOverrides: (value: unknown) => Partial<Record<string, ModelBinding | null>>;
  fault?: ProjectionFaultHook;
}): LoadedBot {
  // Phase 2C P1-1/P1-4：state 損壞 fail closed；preparing／reversing 全域停寫（orchestrator 也不例外）。
  assertBotStoreWriteAllowed(tenantsRootForTenantDir(params.tenantDir));
  const botId = ORCHESTRATOR_BOT_ID;
  const file = path.join(tenantBotDir(params.tenantDir, botId), "bot.override.yaml");
  const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  const existing = readYamlRecord(file) ?? {};
  const payload: Record<string, unknown> = {};
  if (hasOwn(existing, "model_binding")) payload.model_binding = existing.model_binding;
  if (hasOwn(existing, "purpose_overrides")) payload.purpose_overrides = existing.purpose_overrides;
  if (params.patch.model_binding !== undefined) {
    payload.model_binding = params.validateBinding(params.patch.model_binding, "model_binding");
  }
  if (params.patch.purpose_overrides !== undefined) {
    const incoming = params.validatePurposeOverrides(params.patch.purpose_overrides);
    const merged: Record<string, unknown> = {
      ...(payload.purpose_overrides && typeof payload.purpose_overrides === "object"
        ? (payload.purpose_overrides as Record<string, unknown>)
        : {}),
    };
    for (const [key, value] of Object.entries(incoming)) {
      if (value === null) delete merged[key];
      else merged[key] = value;
    }
    if (Object.keys(merged).length > 0) payload.purpose_overrides = merged;
    else delete payload.purpose_overrides;
  }
  const content = `# orchestration model-only override（Phase 1 例外：orchestrator 無舊執行權威）；僅允許 model_binding / purpose_overrides\n${stringifyYaml(payload)}`;
  const markerDir = tenantBotDir(params.tenantDir, botId);
  let verified: LoadedBot | null = null;
  applyLegacyWriteWithProjection({
    tenantsRoot: tenantsRootForTenantDir(params.tenantDir),
    authorityFiles: [{ path: file, before }],
    pendingTargets: [{ dir: markerDir, botId }],
    writeAuthority: () =>
      writeProjectionAtomic(path.join(params.tenantDir, "overrides", "bots"), file, content),
    // override 檔同時是 authority 與投影（orchestrator 無舊執行權威）；不得重複備份/還原同一路徑。
    computeProjections: () => [],
    verify: () => {
      verified = verifyOrchestratorProjection({
        registryDir: params.registryDir,
        tenantDir: params.tenantDir,
        ignorePending: true,
      });
    },
    fault: params.fault,
  });
  if (verified) recordRevisionIfPossible(params.tenantDir, verified);
  return verified!;
}

/** 刪除自訂角色後移除其 bot 投影（Phase 1 無 tombstone；歷史 conversation 仍保留）。 */
export function removeTenantRoleBotProjection(tenantDir: string, roleRef: string): void {
  assertLegacyProjectionWritesAllowed(tenantsRootForTenantDir(tenantDir), tenantDir);
  const botId = `role:${roleRef}`;
  const dir = tenantBotDir(tenantDir, botId);
  if (!fs.existsSync(dir)) return;
  fs.rmSync(dir, { recursive: true, force: true });
  if (fs.existsSync(dir)) {
    throw new ProjectionWriteError(`無法移除 bot projection 目錄：${dir}`);
  }
}

/**
 * 舊寫入（例：Team DELETE 寫 disabled、restore-defaults 移除 override）之後的投影同步：
 * 由目前舊權威重新推導投影、驗證；失敗標 pending_rebuild 並 throw ProjectionWriteError。
 */
export function rebuildTenantRoleProjectionNow(params: {
  registryDir: string;
  tenantsRoot: string;
  tenant: string;
  roleRef: string;
  fault?: ProjectionFaultHook;
  configPath?: string;
}): LoadedBot {
  assertLegacyProjectionWritesAllowed(params.tenantsRoot, path.join(params.tenantsRoot, params.tenant));
  const tenantDir = path.join(params.tenantsRoot, params.tenant);
  const botId = `role:${params.roleRef}`;
  const dir = tenantBotDir(tenantDir, botId);
  const now = new Date().toISOString();
  try {
    const derived = deriveTenantRoleOverride(params.registryDir, tenantDir, params.roleRef);
    const rootDir = path.join(tenantDir, "overrides", "bots");
    if (derived.content === null) {
      assertContainedTarget(rootDir, derived.path, "projection");
      removeFileStrict(derived.path);
    } else {
      params.fault?.("write_projection");
      writeProjectionAtomic(rootDir, derived.path, derived.content);
    }
    params.fault?.("verify");
    // verify 期間 marker 尚未清除時以 ignorePending 忽略；成功後才清除（strict）。
    const bot = verifyRoleBotProjection({
      registryDir: params.registryDir,
      tenantDir,
      roleRef: params.roleRef,
      ignorePending: true,
    });
    clearPendingMarker(dir);
    recordRevisionIfPossible(tenantDir, bot);
    return bot;
  } catch (error) {
    try {
      writePendingMarker(dir, botId, now);
    } catch {
      // ignore
    }
    if (error instanceof ProjectionWriteError) throw error;
    throw new ProjectionWriteError(
      `bot projection 重建失敗：${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
}

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile() || entry.isSymbolicLink()) out.push(abs);
    }
  };
  walk(dir);
  return out;
}

/** 自訂角色刪除：authority（role profile/overlay）與 bot 投影同一交易，失敗完整還原。 */
interface PreparedCustomTombstone {
  botId: string;
  bot: LoadedBot;
  markerPath: string;
  markerContent: string;
  overridePath: string;
  rollback: () => void;
}

/**
 * 刪除自訂角色前的 tombstone 準備：先寫最後一份 deleted sanitized snapshot + audit，
 * 再進入檔案交易（失敗時 rollback 該 snapshot/audit，不留下假 tombstone）。
 */
function prepareCustomRoleTombstone(params: {
  registryDir: string;
  tenantDir: string;
  roleRef: string;
}): PreparedCustomTombstone {
  const botId = `role:${params.roleRef}`;
  const entry = loadBotEntry({
    registryDir: params.registryDir,
    tenantDir: params.tenantDir,
    botId,
    ignorePending: true,
  });
  const previous =
    entry && entry.available ? entry.bot : loadLatestRevisionBot(params.tenantDir, botId);
  const deletedAt = new Date().toISOString();
  const bot = buildTombstoneBot({ botId, roleRef: params.roleRef, previous });
  const recorded = recordBotTombstone({ tenantDir: params.tenantDir, bot, deletedAt });
  return {
    botId,
    bot,
    markerPath: botTombstonePath(params.tenantDir, botId),
    markerContent: tombstoneMarkerContent({ botId, roleRef: params.roleRef, deletedAt }),
    overridePath: path.join(tenantBotDir(params.tenantDir, botId), "bot.override.yaml"),
    rollback: recorded.rollback,
  };
}

/**
 * 自訂角色刪除：authority（role profile/overlay）、bot override 移除、tombstone marker 與
 * deleted snapshot 同一交易，失敗完整還原。
 * `allowCutover=true`：Phase 2C cutover 後（bot store 為權威）的刪除走同一生命週期交易，
 * 但仍受 preparing／reversing 全域停寫限制。
 */
export function deleteCustomRoleWithProjection(params: {
  registryDir: string;
  tenantsRoot: string;
  tenant: string;
  roleRef: string;
  customDir: string;
  fault?: ProjectionFaultHook;
  allowCutover?: boolean;
}): void {
  const tenantDir = path.join(params.tenantsRoot, params.tenant);
  if (params.allowCutover) {
    if (
      isBotCutoverWriteFrozen(params.tenantsRoot) ||
      isBotCutoverWriteFrozen(tenantsRootForTenantDir(tenantDir))
    ) {
      throw new ProjectionWriteError(
        "bot authority cutover 進行中（preparing／reversing）：全域停寫（tombstone 交易亦停寫）。",
      );
    }
  } else {
    assertLegacyProjectionWritesAllowed(params.tenantsRoot, tenantDir);
  }
  const botId = `role:${params.roleRef}`;
  const botDir = tenantBotDir(tenantDir, botId);
  const overridesRoot = path.join(tenantDir, "overrides", "bots");
  const authorityFiles = listFilesRecursive(params.customDir).map((file) => ({
    path: file,
    before: fs.readFileSync(file, "utf8"),
  }));
  const tombstone = prepareCustomRoleTombstone({
    registryDir: params.registryDir,
    tenantDir,
    roleRef: params.roleRef,
  });
  try {
    applyLegacyWriteWithProjection({
      tenantsRoot: params.tenantsRoot,
      authorityFiles,
      pendingTargets: [{ dir: botDir, botId }],
      writeAuthority: () => {
        fs.rmSync(params.customDir, { recursive: true, force: true });
        if (fs.existsSync(params.customDir)) {
          throw new ProjectionWriteError("無法移除自訂角色目錄");
        }
      },
      computeProjections: () => [
        // 移除可寫 override；改以 tombstone marker + bot_revisions snapshot 表示 deleted 狀態。
        { path: tombstone.overridePath, content: null, rootDir: overridesRoot },
        { path: tombstone.markerPath, content: tombstone.markerContent, rootDir: overridesRoot },
      ],
      verify: () => {
        if (fs.existsSync(params.customDir)) {
          throw new ProjectionWriteError("自訂角色目錄仍存在（刪除未完成）");
        }
        if (fs.existsSync(tombstone.overridePath)) {
          throw new ProjectionWriteError("自訂角色 bot override 仍存在（刪除未完成）");
        }
        if (!fs.existsSync(tombstone.markerPath)) {
          throw new ProjectionWriteError("自訂角色 tombstone marker 未寫入（刪除未完成）");
        }
        const entry = loadBotEntry({
          registryDir: params.registryDir,
          tenantDir,
          botId,
          ignorePending: true,
        });
        if (!entry || !entry.available) {
          throw new ProjectionWriteError(
            `tombstone bot 無法載入：${entry && !entry.available ? `${entry.reason_code} ${entry.message}` : "BOT_NOT_FOUND"}`,
          );
        }
        if (entry.bot.status !== "deleted") {
          throw new ProjectionWriteError(`tombstone bot status=${entry.bot.status}（預期 deleted）`);
        }
      },
      fault: params.fault,
    });
  } catch (error) {
    tombstone.rollback();
    throw error;
  }
}

/**
 * restore-defaults：先完整備份 overrides/roles 全部檔案，再刪除 override/custom，
 * 接著重建所有受影響角色的 bot 投影；verify 成功才清 marker；任何失敗還原全部檔案與投影。
 */
export function restoreTenantRoleDefaultsWithProjection(params: {
  registryDir: string;
  tenantsRoot: string;
  tenant: string;
  clearCustom: boolean;
  fault?: ProjectionFaultHook;
}): { restored: number; customRemoved: number } {
  assertLegacyProjectionWritesAllowed(params.tenantsRoot, path.join(params.tenantsRoot, params.tenant));
  const tenantDir = path.join(params.tenantsRoot, params.tenant);
  const overridesRoot = path.join(tenantDir, "overrides", "roles");
  const affectedRefs = new Set<string>();
  const scan = (dir: string, prefix: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      affectedRefs.add(rel);
      scan(path.join(dir, entry.name), rel);
    }
  };
  scan(overridesRoot, "");
  const authorityFiles = listFilesRecursive(overridesRoot).map((file) => ({
    path: file,
    before: fs.readFileSync(file, "utf8"),
  }));
  const botOverridesRoot = path.join(tenantDir, "overrides", "bots");
  const pendingTargets: PendingTarget[] = [...affectedRefs].map((ref) => ({
    dir: tenantBotDir(tenantDir, `role:${ref}`),
    botId: `role:${ref}`,
  }));
  let restored = 0;
  let customRemoved = 0;
  const roleStillExists = (ref: string): boolean =>
    fs.existsSync(path.join(params.registryDir, "roles", ref, "profile.yaml")) ||
    fs.existsSync(path.join(tenantDir, "overrides", "roles", ref, "profile.yaml"));
  const customRefsToRemove = new Set<string>();
  if (params.clearCustom) {
    for (const ref of affectedRefs) {
      const hasBaseProfile = fs.existsSync(path.join(params.registryDir, "roles", ref, "profile.yaml"));
      const hasCustomProfile = fs.existsSync(path.join(overridesRoot, ref, "profile.yaml"));
      if (!hasBaseProfile && hasCustomProfile) customRefsToRemove.add(ref);
    }
  }
  const tombstones = new Map<string, PreparedCustomTombstone>();
  try {
    for (const ref of customRefsToRemove) {
      tombstones.set(
        ref,
        prepareCustomRoleTombstone({
          registryDir: params.registryDir,
          tenantDir,
          roleRef: ref,
        }),
      );
    }
    applyLegacyWriteWithProjection({
    tenantsRoot: params.tenantsRoot,
    authorityFiles,
    pendingTargets,
    writeAuthority: () => {
      const walk = (dir: string, prefix: string): void => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
          const abs = path.join(dir, entry.name);
          const basePath = path.join(params.registryDir, "roles", rel, "profile.yaml");
          if (fs.existsSync(basePath)) {
            let changed = false;
            for (const filename of ["profile.override.yaml", "overlay.append.md"]) {
              const file = path.join(abs, filename);
              if (fs.existsSync(file)) {
                fs.unlinkSync(file);
                if (fs.existsSync(file)) {
                  throw new ProjectionWriteError(`無法移除 override 檔：${file}`);
                }
                changed = true;
              }
            }
            if (changed) restored += 1;
          } else if (params.clearCustom) {
            fs.rmSync(abs, { recursive: true, force: true });
            if (fs.existsSync(abs)) {
              throw new ProjectionWriteError(`無法移除自訂角色目錄：${abs}`);
            }
            customRemoved += 1;
            continue;
          }
          walk(abs, rel);
        }
      };
      walk(overridesRoot, "");
    },
    computeProjections: () => {
      const ops: ProjectionFileOp[] = [];
      for (const ref of affectedRefs) {
        const botId = `role:${ref}`;
        const botFile = path.join(tenantBotDir(tenantDir, botId), "bot.override.yaml");
        const tombstone = tombstones.get(ref);
        if (tombstone) {
          if (fs.existsSync(botFile)) {
            ops.push({ path: botFile, content: null, rootDir: botOverridesRoot });
          }
          ops.push({
            path: tombstone.markerPath,
            content: tombstone.markerContent,
            rootDir: botOverridesRoot,
          });
        } else if (roleStillExists(ref)) {
          const derived = deriveTenantRoleOverride(params.registryDir, tenantDir, ref);
          if (derived.content !== null) {
            ops.push({ path: derived.path, content: derived.content, rootDir: botOverridesRoot });
          } else if (fs.existsSync(derived.path)) {
            ops.push({ path: derived.path, content: null, rootDir: botOverridesRoot });
          }
        } else if (fs.existsSync(botFile)) {
          ops.push({ path: botFile, content: null, rootDir: botOverridesRoot });
        }
      }
      return ops;
    },
    verify: () => {
      for (const ref of affectedRefs) {
        const tombstone = tombstones.get(ref);
        if (tombstone) {
          const botFile = path.join(tenantBotDir(tenantDir, `role:${ref}`), "bot.override.yaml");
          if (fs.existsSync(botFile)) {
            throw new ProjectionWriteError(`已刪除自訂角色的 bot override 仍存在：${ref}`);
          }
          if (!fs.existsSync(tombstone.markerPath)) {
            throw new ProjectionWriteError(`已刪除自訂角色的 tombstone marker 未寫入：${ref}`);
          }
          const entry = loadBotEntry({
            registryDir: params.registryDir,
            tenantDir,
            botId: `role:${ref}`,
            ignorePending: true,
          });
          if (!entry || !entry.available || entry.bot.status !== "deleted") {
            throw new ProjectionWriteError(`已刪除自訂角色的 tombstone bot 無法載入：${ref}`);
          }
          continue;
        }
        if (!roleStillExists(ref)) {
          const botFile = path.join(tenantBotDir(tenantDir, `role:${ref}`), "bot.override.yaml");
          if (fs.existsSync(botFile)) {
            throw new ProjectionWriteError(`已刪除自訂角色的 bot 投影仍存在：${ref}`);
          }
          continue;
        }
        verifyRoleBotProjection({
          registryDir: params.registryDir,
          tenantDir,
          roleRef: ref,
          ignorePending: true,
        });
      }
    },
    fault: params.fault,
  });
  } catch (error) {
    for (const tombstone of tombstones.values()) tombstone.rollback();
    throw error;
  }
  return { restored, customRemoved };
}

// ── pending_rebuild repair / seed / migration ───────────────────────────────

export interface RepairSummary {
  repaired: string[];
  stillPending: string[];
}

/** 掃描 marker 並嘗試重建（seed 與啟動維運可呼叫）。 */
export function repairPendingProjections(params: {
  registryDir: string;
  tenantsRoot: string;
  configPath?: string;
}): RepairSummary {
  const repaired: string[] = [];
  const stillPending: string[] = [];
  const now = new Date().toISOString();
  const tryRepairRole = (tenantDir: string, botId: string, dir: string): boolean => {
    if (!botId.startsWith("role:")) return false;
    const roleRef = botId.slice(5);
    try {
      const derived = deriveTenantRoleOverride(params.registryDir, tenantDir, roleRef);
      const rootDir = path.join(tenantDir, "overrides", "bots");
      if (derived.content !== null) writeProjectionAtomic(rootDir, derived.path, derived.content);
      else {
        assertContainedTarget(rootDir, derived.path, "projection");
        removeFileStrict(derived.path);
      }
      // marker 尚未清除時以 ignorePending 驗證；驗證成功後才清 marker（strict）。
      verifyRoleBotProjection({
        registryDir: params.registryDir,
        tenantDir,
        roleRef,
        ignorePending: true,
      });
      clearPendingMarker(dir);
      return true;
    } catch {
      try {
        writePendingMarker(dir, botId, now);
      } catch {
        // ignore
      }
      return false;
    }
  };
  const tryRepairBase = (botId: string, dir: string): boolean => {
    if (!botId.startsWith("role:")) return false;
    const roleRef = botId.slice(5);
    try {
      const base = deriveBaseRoleBot(params.registryDir, roleRef);
      writeProjectionAtomic(path.join(params.registryDir, "bots"), base.path, base.content);
      const entry = loadBotEntry({
        registryDir: params.registryDir,
        botId,
        baseOnly: true,
        ignorePending: true,
      });
      if (!entry || !entry.available) return false;
      clearPendingMarker(dir);
      return true;
    } catch {
      try {
        writePendingMarker(dir, botId, now);
      } catch {
        // ignore
      }
      return false;
    }
  };
  // base registry markers
  const botsDir = path.join(params.registryDir, "bots");
  if (fs.existsSync(botsDir)) {
    for (const entry of fs.readdirSync(botsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(botsDir, entry.name);
      if (!fs.existsSync(markerPath(dir))) continue;
      const parsed = readYamlRecord(path.join(dir, "bot.yaml"));
      const botId = parsed && typeof parsed.id === "string" ? parsed.id : entry.name;
      if (tryRepairBase(botId, dir)) repaired.push(`base:${botId}`);
      else stillPending.push(`base:${botId}`);
    }
  }
  for (const tenant of listTenantDirs(params.tenantsRoot)) {
    const tenantDir = path.join(params.tenantsRoot, tenant);
    const overridesDir = path.join(tenantDir, "overrides", "bots");
    if (!fs.existsSync(overridesDir)) continue;
    for (const entry of fs.readdirSync(overridesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(overridesDir, entry.name);
      if (!fs.existsSync(markerPath(dir))) continue;
      let botId: string | null = null;
      try {
        const marker = JSON.parse(fs.readFileSync(markerPath(dir), "utf8")) as Record<string, unknown>;
        if (typeof marker.bot_id === "string") botId = marker.bot_id;
      } catch {
        botId = null;
      }
      if (!botId) {
        botId = botIdFromSafeDir(entry.name);
      }
      if (!botId) {
        stillPending.push(`${tenant}:${entry.name}`);
        continue;
      }
      let ok = false;
      if (botId === WORKSPACE_ASSISTANT_BOT_ID) {
        try {
          const derived = deriveWorkspaceAssistantOverride(params.registryDir, tenantDir, params.configPath);
          const rootDir = path.join(tenantDir, "overrides", "bots");
          if (derived.content !== null) writeProjectionAtomic(rootDir, derived.path, derived.content);
          else {
            assertContainedTarget(rootDir, derived.path, "projection");
            removeFileStrict(derived.path);
          }
          verifyWorkspaceAssistantProjection({
            registryDir: params.registryDir,
            tenantDir,
            configPath: params.configPath,
            ignorePending: true,
          });
          clearPendingMarker(dir);
          ok = true;
        } catch {
          try {
            writePendingMarker(dir, botId, now);
          } catch {
            // ignore
          }
          ok = false;
        }
      } else if (botId === ORCHESTRATOR_BOT_ID) {
        try {
          verifyOrchestratorProjection({
            registryDir: params.registryDir,
            tenantDir,
            ignorePending: true,
          });
          clearPendingMarker(dir);
          ok = true;
        } catch {
          try {
            writePendingMarker(dir, botId, now);
          } catch {
            // ignore
          }
          ok = false;
        }
      } else {
        ok = tryRepairRole(tenantDir, botId, dir);
      }
      if (ok) repaired.push(`${tenant}:${botId}`);
      else stillPending.push(`${tenant}:${botId}`);
    }
  }
  return { repaired, stillPending };
}

export interface SeedResult {
  base_written: string[];
  tenant_written: string[];
  removed: string[];
  verified: boolean;
  mismatches: string[];
  inventory: Record<string, string>;
  pending_rebuild: string[];
}

/**
 * 一次性 seed / migration（proposal §12.5）：
 * 1. 全域 role → base registry/bots projection
 * 2. 每 tenant role override → tenant bot projection
 * 3. 每 tenant custom role → tenant projection（必填 binding）
 * 4. 每 tenant assistant_model → workspace-assistant 投影
 * 5. orchestrator 留 unconfigured
 * 6. inventory 報告（tenant × bot × purpose × source）
 * 7. 驗證 before/after effective execute/review 模型逐一相同（不一致中止）
 * 可重跑 idempotent。
 */
export function runBotProjectionSeed(params: {
  registryDir: string;
  tenantsRoot: string;
  configPath?: string;
  fault?: ProjectionFaultHook;
  skipBase?: boolean;
}): SeedResult {
  assertLegacyProjectionWritesAllowed(params.tenantsRoot);
  const { registryDir, tenantsRoot } = params;
  const baseWritten: string[] = [];
  const tenantWritten: string[] = [];
  const removed: string[] = [];
  const mismatches: string[] = [];
  const inventory: Record<string, string> = {};
  const pendingRebuild: string[] = [];

  // before snapshot：每個 tenant × role 的舊權威 effective binding（execute/review 相同）
  const tenants = listTenantDirs(tenantsRoot);
  const beforeBindings = new Map<string, string | null>();
  const roleRefs = listGlobalRoleRefs(registryDir);
  for (const tenant of tenants) {
    const tenantDir = path.join(tenantsRoot, tenant);
    const refs = new Set([
      ...roleRefs.filter((ref) => !hasCustomRoleProfile(registryDir, tenantDir, ref)),
      ...listTenantOverrideRoleRefs(registryDir, tenantDir),
    ]);
    for (const ref of refs) {
      try {
        const eff = loadEffectiveRoleProfile(registryDir, ref, tenantDir);
        let norm: string | null = null;
        try {
          norm = JSON.stringify(
            bindingForYaml(roleModelBindingOrNull(eff.profile as unknown as Record<string, unknown>, ref)),
          );
        } catch {
          norm = "INVALID";
        }
        beforeBindings.set(`${tenant}:${ref}`, norm);
      } catch {
        beforeBindings.set(`${tenant}:${ref}`, "MISSING_ROLE");
      }
    }
  }

  // 先計算全部投影檔（不落盤）→ 單一多檔交易：backup → marker → write → verify → 清 marker。
  const files: ProjectionFileOp[] = [];
  const targetMap = new Map<string, PendingTarget>();
  const addTarget = (dir: string, botId: string): void => {
    if (!targetMap.has(dir)) targetMap.set(dir, { dir, botId });
  };

  if (!params.skipBase) {
    for (const singleton of ["orchestrator", "workspace-assistant"] as const) {
      const derived = deriveSingletonBase(singleton, registryDir);
      if (derived.changed) {
        files.push({
          path: derived.path,
          content: derived.content,
          rootDir: path.join(registryDir, "bots"),
        });
        baseWritten.push(derived.botId);
        addTarget(path.dirname(derived.path), derived.botId);
      }
    }
    for (const ref of roleRefs) {
      const derived = deriveBaseRoleBot(registryDir, ref);
      if (derived.changed) {
        files.push({
          path: derived.path,
          content: derived.content,
          rootDir: path.join(registryDir, "bots"),
        });
        baseWritten.push(derived.botId);
        addTarget(path.dirname(derived.path), derived.botId);
      }
    }
  }

  for (const tenant of tenants) {
    const tenantDir = path.join(tenantsRoot, tenant);
    const overridesRoot = path.join(tenantDir, "overrides", "bots");
    const refs = listTenantOverrideRoleRefs(registryDir, tenantDir);
    for (const ref of refs) {
      const botId = `role:${ref}`;
      const derived = deriveTenantRoleOverride(registryDir, tenantDir, ref);
      const exists = fs.existsSync(derived.path);
      if (derived.content === null) {
        if (exists) {
          files.push({ path: derived.path, content: null, rootDir: overridesRoot });
          removed.push(`${tenant}:${botId}`);
          addTarget(path.dirname(derived.path), botId);
        }
      } else {
        const existing = exists ? fs.readFileSync(derived.path, "utf8") : null;
        if (existing !== derived.content) {
          files.push({ path: derived.path, content: derived.content, rootDir: overridesRoot });
          tenantWritten.push(`${tenant}:${botId}`);
          addTarget(path.dirname(derived.path), botId);
        }
      }
    }
    const ws = deriveWorkspaceAssistantOverride(registryDir, tenantDir, params.configPath);
    const wsExists = fs.existsSync(ws.path);
    if (ws.content === null) {
      if (wsExists) {
        files.push({ path: ws.path, content: null, rootDir: overridesRoot });
        removed.push(`${tenant}:workspace-assistant`);
        addTarget(path.dirname(ws.path), "workspace-assistant");
      }
    } else {
      const existing = wsExists ? fs.readFileSync(ws.path, "utf8") : null;
      if (existing !== ws.content) {
        files.push({ path: ws.path, content: ws.content, rootDir: overridesRoot });
        tenantWritten.push(`${tenant}:workspace-assistant`);
        addTarget(path.dirname(ws.path), "workspace-assistant");
      }
    }
  }

  const mismatchesLocal: string[] = [];
  applyProjectionFilesTransaction({
    tenantsRoot: params.tenantsRoot,
    files,
    pendingTargets: [...targetMap.values()],
    fault: params.fault,
    verify: () => {
      if (!params.skipBase) {
        for (const botId of [
          ...roleRefs.map((ref) => `role:${ref}`),
          "orchestrator",
          "workspace-assistant",
        ]) {
          const entry = loadBotEntry({ registryDir, botId, baseOnly: true, ignorePending: true });
          if (!entry || !entry.available) {
            throw new ProjectionWriteError(
              `base bot 投影驗證失敗（${botId}）：${entry && !entry.available ? entry.message : "不存在"}`,
            );
          }
        }
      }
      for (const tenant of tenants) {
        const tenantDir = path.join(tenantsRoot, tenant);
        const entries = loadBotRegistry({ registryDir, tenantDir, ignorePending: true });
        for (const [key, beforeNorm] of beforeBindings) {
          if (!key.startsWith(`${tenant}:`)) continue;
          if (beforeNorm === "INVALID" || beforeNorm === "MISSING_ROLE") continue;
          const ref = key.slice(tenant.length + 1);
          const botId = `role:${ref}`;
          const entry = findBotEntry(entries, botId);
          if (!entry) {
            throw new ProjectionWriteError(`投影驗證失敗（${key}）：bot 不存在`);
          }
          if (!entry.available) {
            throw new ProjectionWriteError(`投影驗證失敗（${key}）：${entry.reason_code} ${entry.message}`);
          }
          const beforeObj = beforeNorm === null ? null : JSON.parse(beforeNorm);
          const afterObj = bindingForYaml(entry.bot.config.model_binding);
          if (JSON.stringify(beforeObj) !== JSON.stringify(afterObj)) {
            throw new ProjectionWriteError(
              `投影前後模型不一致（${key}）：before=${beforeNorm} after=${JSON.stringify(afterObj)}`,
            );
          }
        }
        for (const requiredBot of ["workspace-assistant", "orchestrator"]) {
          const entry = findBotEntry(entries, requiredBot);
          if (!entry || !entry.available) {
            throw new ProjectionWriteError(
              `tenant ${tenant} 的 ${requiredBot} 投影驗證失敗：${entry && !entry.available ? entry.message : "不存在"}`,
            );
          }
        }
      }
    },
  });
  mismatches.push(...mismatchesLocal);

  // transaction 成功後：inventory + bot_revisions 觀測
  for (const tenant of tenants) {
    const tenantDir = path.join(tenantsRoot, tenant);
    const entries = loadBotEntryListSafe(registryDir, tenantDir);
    const report = buildInventory(tenant, entries);
    const inventoryPath = path.join(tenantDir, "overrides", "bots", "inventory.json");
    writeProjectionAtomic(path.join(tenantDir, "overrides"), inventoryPath, `${JSON.stringify(report, null, 2)}\n`);
    inventory[tenant] = inventoryPath;
    try {
      const db = CatalogDb.open(tenantDir);
      try {
        for (const entry of entries) {
          if (entry.available) recordLoadedBotRevision(db.db, entry.bot);
        }
      } finally {
        db.close();
      }
    } catch {
      // revision 是觀測投影；DB 失敗不影響 seed 的投影一致性（下次 seed 會補）
    }
  }

  // pending markers check
  const repair = repairPendingProjections({ registryDir, tenantsRoot, configPath: params.configPath });
  pendingRebuild.push(...repair.stillPending);
  return {
    base_written: baseWritten,
    tenant_written: tenantWritten,
    removed,
    verified: mismatches.length === 0 && pendingRebuild.length === 0,
    mismatches,
    inventory,
    pending_rebuild: pendingRebuild,
  };
}

function loadBotEntryListSafe(registryDir: string, tenantDir: string) {
  try {
    return loadBotRegistry({ registryDir, tenantDir });
  } catch {
    return [];
  }
}

function buildInventory(tenant: string, entries: ReturnType<typeof loadBotRegistry>) {
  const models = (bot: LoadedBot) => {
    const purposes: Record<string, unknown> = {};
    for (const purpose of ["chat", "execute", "review", "a2a_summary"] as const) {
      purposes[purpose] = selectBotModelForPurpose({ bot, purpose });
    }
    return purposes;
  };
  return {
    generated_at: new Date().toISOString(),
    tenant,
    bots: entries.map((entry) => {
      if (!entry.available) {
        return {
          bot_id: entry.bot_id,
          available: false,
          reason_code: entry.reason_code,
          message: entry.message,
        };
      }
      const bot = entry.bot;
      return {
        bot_id: bot.id,
        available: true,
        kind: bot.kind,
        role_ref: bot.role_ref,
        display_name: bot.display_name,
        status: bot.status,
        bot_revision: bot.bot_revision,
        effective_bot_digest: bot.effective_bot_digest,
        model_binding: bot.config.model_binding,
        purposes: models(bot),
        declared_capabilities: bot.config.capabilities,
      };
    }),
  };
}

