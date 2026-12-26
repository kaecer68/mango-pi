/**
 * Phase 2C：bot authority cutover 狀態（proposal §12.2 / §12.3 / §12.6）。
 *
 * 單一狀態檔位置：`<tenantsRoot>/.bot-cutover/state.json`（deployment 層級；所有 process 共用）。
 * - 檔案不存在 = pre-cutover（預設）：舊 role YAML／assistant_model 仍是執行權威，
 *   bot store 只是 derived read-only projection。
 * - 檔案存在且合法 = cutover 後：bot store 是唯一模型／寫入權威；舊 role YAML／assistant_model
 *   只作 migration input／唯讀備份；`MANGO_BOT_ROUTER=0` 不得讀回舊模型。
 * - 檔案存在但損壞 = fail closed（視為 cutover 中，唯讀層不得退回舊權威）。
 *
 * 本檔（state）刻意不 import registry／projection，避免循環；操作型流程在 bot-cutover.ts。
 */
import fs from "node:fs";
import path from "node:path";
import { isBotRouterEnabled } from "../../shared/feature-flags";

export const BOT_CUTOVER_SCHEMA_VERSION = 1 as const;
export const BOT_CUTOVER_DIR_NAME = ".bot-cutover" as const;
export const BOT_CUTOVER_STATE_FILE = "state.json" as const;

/** Phase 0 決策 gate（M1）：D10／D11／D12 已於 2026-12-25 拍板。 */
export const BOT_CUTOVER_DECISION_GATE = {
  decisions_ref: "docs/ROLE-AGENT-BOT-DECISIONS.md",
  decided_at: "2026-12-25",
  D10: "approved",
  D11: "approved",
  D12: "approved",
} as const;

export interface BotCutoverState {
  schema_version: typeof BOT_CUTOVER_SCHEMA_VERSION;
  status: "cutover";
  cutover_id: string;
  cutover_at: string;
  /** 每次 cutover 換新 epoch；舊 pending proposal 以此判定 LEGACY_CUTOFF。 */
  cutover_epoch: string;
  tenants: string[];
  authority: "bot_store";
  legacy_authority: "readonly_backup";
  /** 相對 tenantsRoot 的備份目錄。 */
  backup_dir: string;
  manifest_sha256: string;
  decisions: typeof BOT_CUTOVER_DECISION_GATE;
  operator: string | null;
}

export interface BotCutoverReadResult {
  /** 有效 cutover（合法狀態檔）或損壞狀態檔（fail closed）皆為 true。 */
  active: boolean;
  state: BotCutoverState | null;
  valid: boolean;
  error?: string;
}

export function botCutoverDir(tenantsRoot: string): string {
  return path.join(path.resolve(tenantsRoot), BOT_CUTOVER_DIR_NAME);
}

export function botCutoverStatePath(tenantsRoot: string): string {
  return path.join(botCutoverDir(tenantsRoot), BOT_CUTOVER_STATE_FILE);
}

export function botCutoverAuditPath(tenantsRoot: string): string {
  return path.join(botCutoverDir(tenantsRoot), "audit.jsonl");
}

export function botCutoverBackupsRoot(tenantsRoot: string): string {
  return path.join(botCutoverDir(tenantsRoot), "backups");
}

/** tenantDir 的父目錄即 tenantsRoot（tenantsRoot/<tenant>/tenant.yaml）。 */
export function tenantsRootForTenantDir(tenantDir: string): string {
  return path.dirname(path.resolve(tenantDir));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 嚴格驗證狀態檔；任何缺欄或型別錯誤都視為損壞（fail closed）。 */
export function parseBotCutoverState(raw: unknown): { ok: true; state: BotCutoverState } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: "cutover state 必須是物件" };
  if (raw.schema_version !== BOT_CUTOVER_SCHEMA_VERSION) {
    return { ok: false, error: `cutover state schema_version 必須為 ${BOT_CUTOVER_SCHEMA_VERSION}` };
  }
  if (raw.status !== "cutover") return { ok: false, error: "cutover state status 必須為 cutover" };
  for (const key of ["cutover_id", "cutover_at", "cutover_epoch", "backup_dir", "manifest_sha256"] as const) {
    if (typeof raw[key] !== "string" || !(raw[key] as string).trim()) {
      return { ok: false, error: `cutover state 缺少 ${key}` };
    }
  }
  if (!Array.isArray(raw.tenants) || raw.tenants.some((t) => typeof t !== "string" || !t.trim())) {
    return { ok: false, error: "cutover state tenants 必須是字串陣列" };
  }
  if (raw.authority !== "bot_store") return { ok: false, error: "cutover state authority 必須為 bot_store" };
  if (raw.legacy_authority !== "readonly_backup") {
    return { ok: false, error: "cutover state legacy_authority 必須為 readonly_backup" };
  }
  const decisions = raw.decisions;
  if (!isRecord(decisions) || decisions.D10 !== "approved" || decisions.D11 !== "approved" || decisions.D12 !== "approved") {
    return { ok: false, error: "cutover state decisions gate（D10/D11/D12）不完整" };
  }
  return {
    ok: true,
    state: {
      schema_version: BOT_CUTOVER_SCHEMA_VERSION,
      status: "cutover",
      cutover_id: raw.cutover_id as string,
      cutover_at: raw.cutover_at as string,
      cutover_epoch: raw.cutover_epoch as string,
      tenants: [...(raw.tenants as string[])],
      authority: "bot_store",
      legacy_authority: "readonly_backup",
      backup_dir: raw.backup_dir as string,
      manifest_sha256: raw.manifest_sha256 as string,
      decisions: BOT_CUTOVER_DECISION_GATE,
      operator: typeof raw.operator === "string" ? raw.operator : null,
    },
  };
}

interface LstatResult {
  exists: boolean;
  isSymbolicLink: boolean;
  isDirectory?: boolean;
  isFile?: boolean;
  error?: string;
}

/**
 * Phase 2C v2 P1-1：只有明確 ENOENT 才視為「不存在」；EACCES／EPERM／EIO／ENOTDIR 等 I/O 錯誤
 * 一律回 error（呼叫端必須 fail closed，不可當成 pre-cutover）。
 */
function safeLstat(file: string): LstatResult {
  try {
    const stat = fs.lstatSync(file);
    return {
      exists: true,
      isSymbolicLink: stat.isSymbolicLink(),
      isDirectory: stat.isDirectory(),
      isFile: stat.isFile(),
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { exists: false, isSymbolicLink: false };
    return {
      exists: false,
      isSymbolicLink: false,
      error: `lstat 失敗（${code ?? "unknown"}）：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function readBotCutoverState(tenantsRoot: string | null | undefined): BotCutoverReadResult {
  if (!tenantsRoot) return { active: false, state: null, valid: false };
  const dir = botCutoverDir(tenantsRoot);
  const dirStat = safeLstat(dir);
  if (dirStat.error) {
    return { active: true, state: null, valid: false, error: `.bot-cutover 目錄無法讀取（fail closed）：${dirStat.error}` };
  }
  if (dirStat.exists && dirStat.isSymbolicLink) {
    return { active: true, state: null, valid: false, error: ".bot-cutover 目錄不可為 symlink（fail closed）" };
  }
  if (dirStat.exists && !dirStat.isDirectory) {
    return { active: true, state: null, valid: false, error: ".bot-cutover 不是目錄（fail closed）" };
  }
  const file = botCutoverStatePath(tenantsRoot);
  const fileStat = safeLstat(file);
  if (fileStat.error) {
    return { active: true, state: null, valid: false, error: `cutover state 無法讀取（fail closed）：${fileStat.error}` };
  }
  if (!fileStat.exists) return { active: false, state: null, valid: false };
  if (fileStat.isSymbolicLink) {
    return { active: true, state: null, valid: false, error: "cutover state 必須是實體檔案（不可為 symlink）" };
  }
  if (!fileStat.isFile) {
    return { active: true, state: null, valid: false, error: "cutover state 不是正規檔案" };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    const checked = parseBotCutoverState(parsed);
    if (!checked.ok) return { active: true, state: null, valid: false, error: checked.error };
    return { active: true, state: checked.state, valid: true };
  } catch (error) {
    return {
      active: true,
      state: null,
      valid: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function isBotCutoverActive(tenantsRoot: string | null | undefined): boolean {
  return readBotCutoverState(tenantsRoot).active;
}

export function isBotCutoverActiveForTenantDir(tenantDir: string | null | undefined): boolean {
  if (!tenantDir) return false;
  return isBotCutoverActive(tenantsRootForTenantDir(tenantDir));
}

/** Phase 2C P1-1：authority 三態。invalid 一律 fail closed（不得選舊或新權威繼續）。 */
export type BotAuthorityMode = "pre_cutover" | "cutover_valid" | "invalid";

export function resolveBotAuthorityMode(tenantsRoot: string | null | undefined): BotAuthorityMode {
  const read = readBotCutoverState(tenantsRoot);
  if (!read.active) return "pre_cutover";
  return read.valid ? "cutover_valid" : "invalid";
}

export function isBotCutoverStateInvalid(tenantsRoot: string | null | undefined): boolean {
  return resolveBotAuthorityMode(tenantsRoot) === "invalid";
}

export class BotCutoverStateError extends Error {
  readonly code = "BOT_CUTOVER_STATE_INVALID" as const;
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = "BotCutoverStateError";
  }
}

export class BotCutoverFrozenError extends Error {
  readonly code = "CUTOVER_FROZEN" as const;
  readonly statusCode = 409;
  constructor(message = "bot authority cutover 進行中（preparing／reversing）：全域停寫。") {
    super(message);
    this.name = "BotCutoverFrozenError";
  }
}

/** 所有 bot store／authority 寫入面的統一守門：state 損壞 → BOT_CUTOVER_STATE_INVALID；frozen → CUTOVER_FROZEN。 */
export function assertBotStoreWriteAllowed(tenantsRoot: string | null | undefined): void {
  if (!tenantsRoot) return;
  assertBotAuthorityStateUsable(tenantsRoot);
  if (isBotCutoverWriteFrozen(tenantsRoot)) throw new BotCutoverFrozenError();
}

/** authority 解析前守門：state 損壞 → throw（BOT_CUTOVER_STATE_INVALID）。 */
export function assertBotAuthorityStateUsable(tenantsRoot: string | null | undefined): BotAuthorityMode {
  const read = readBotCutoverState(tenantsRoot);
  if (read.active && !read.valid) {
    throw new BotCutoverStateError(
      `bot authority cutover state 損壞（fail closed；不可選舊或新權威繼續）：${read.error ?? "unknown"}。請人工修復 ${botCutoverStatePath(tenantsRoot ?? "")}。`,
    );
  }
  return resolveBotAuthorityMode(tenantsRoot);
}

/** 目前 cutover epoch（pre-cutover 回 null）。 */
export function readBotCutoverEpoch(tenantsRoot: string | null | undefined): string | null {
  const read = readBotCutoverState(tenantsRoot);
  return read.valid && read.state ? read.state.cutover_epoch : null;
}

/**
 * 確保 .bot-cutover 目錄安全（不是 symlink、realpath 在 tenantsRoot 內）並存在（0700）。
 */
export function ensureBotCutoverDir(tenantsRoot: string): string {
  const rootReal = fs.existsSync(path.resolve(tenantsRoot))
    ? fs.realpathSync(path.resolve(tenantsRoot))
    : path.resolve(tenantsRoot);
  const dir = botCutoverDir(tenantsRoot);
  const stat = safeLstat(dir);
  if (stat.error) {
    throw new BotCutoverStateError(`.bot-cutover 目錄無法讀取（fail closed）：${stat.error}`);
  }
  if (stat.exists) {
    if (stat.isSymbolicLink) {
      throw new BotCutoverStateError(".bot-cutover 目錄不可為 symlink");
    }
    if (!stat.isDirectory) throw new BotCutoverStateError(".bot-cutover 不是目錄");
    let dirReal: string;
    try {
      dirReal = fs.realpathSync(dir);
    } catch (error) {
      throw new BotCutoverStateError(
        `.bot-cutover realpath 失敗（fail closed）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (dirReal !== rootReal && !dirReal.startsWith(rootReal + path.sep)) {
      throw new BotCutoverStateError(".bot-cutover 目錄逃出 tenantsRoot");
    }
  } else {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new BotCutoverStateError(
        `.bot-cutover 目錄無法建立（fail closed）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // 盡力而為（某些檔案系統不支援）
  }
  return dir;
}

/** 寫入安全檔案（0600；tmp 同目錄 atomic rename；不跟隨 symlink）。 */
export function writeSecureFileAtomic(filePath: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  try {
    fs.renameSync(tmp, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // ignore
    }
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    throw error;
  }
}

export class BotCutoverAlreadyActiveError extends Error {
  readonly code = "CUTOVER_ALREADY_ACTIVE" as const;
  readonly statusCode = 409;
  constructor(message = "已存在 cutover state（不可覆寫；CAS 失敗）") {
    super(message);
    this.name = "BotCutoverAlreadyActiveError";
  }
}

/**
 * 建立 cutover state（P0-1 v2：write-once CAS）。
 * 以同目錄 temp 寫入後 `link()` 原子建立；若 state 已存在（EEXIST）→ throw
 * BotCutoverAlreadyActiveError，絕不覆寫另一個 process 剛寫入的 state。
 */
export function writeBotCutoverStateAtomic(tenantsRoot: string, state: BotCutoverState): string {
  ensureBotCutoverDir(tenantsRoot);
  const file = botCutoverStatePath(tenantsRoot);
  const stat = safeLstat(file);
  if (stat.error) throw new BotCutoverStateError(`cutover state 無法讀取（fail closed）：${stat.error}`);
  if (stat.exists) {
    throw new BotCutoverAlreadyActiveError("cutover state 已存在；不得覆寫（CAS fail closed）。");
  }
  const content = `${JSON.stringify(state, null, 2)}\n`;
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  try {
    try {
      fs.linkSync(tmp, file);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        throw new BotCutoverAlreadyActiveError("cutover state 已存在；不得覆寫（CAS fail closed）。");
      }
      throw new BotCutoverStateError(
        `cutover state 無法建立（fail closed）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // ignore
    }
    return content;
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
  }
}

// ── preparing / reversing / legacy-pending registry（P0-1 / P0-2 / P1-5）────────

export const BOT_CUTOVER_PREPARING_FILE = "preparing.json" as const;
export const BOT_CUTOVER_REVERSING_FILE = "reversing.json" as const;

export interface BotCutoverGateMarker {
  schema_version: 1;
  phase: "preparing" | "reversing";
  cutover_id: string | null;
  started_at: string;
  operator: string | null;
  /** preparing：cutoff 的新 epoch（舊 pending 以此判定 LEGACY_CUTOFF；apply 沿用為 state.cutover_epoch）。 */
  cutover_epoch?: string;
}

export function botCutoverPreparingPath(tenantsRoot: string): string {
  return path.join(botCutoverDir(tenantsRoot), BOT_CUTOVER_PREPARING_FILE);
}

export function botCutoverReversingPath(tenantsRoot: string): string {
  return path.join(botCutoverDir(tenantsRoot), BOT_CUTOVER_REVERSING_FILE);
}

function readGateMarker(file: string): BotCutoverGateMarker | null {
  const stat = safeLstat(file);
  if (!stat.exists || stat.isSymbolicLink) return null;
  if (!stat.isFile) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as BotCutoverGateMarker;
  } catch {
    return null;
  }
}

/** gate marker 狀態（P1-1 v2）：I/O 錯誤一律視為「可能存在（fail closed frozen）」。 */
function gateMarkerState(file: string): "present" | "absent" | "unreadable" {
  const stat = safeLstat(file);
  if (stat.error) return "unreadable";
  if (!stat.exists) return "absent";
  return "present";
}

function writeGateMarker(file: string, marker: BotCutoverGateMarker): void {
  const stat = safeLstat(file);
  if (stat.error) throw new BotCutoverStateError(`gate marker 無法讀取（fail closed）：${stat.error}`);
  if (stat.exists && stat.isSymbolicLink) {
    throw new BotCutoverStateError(`gate marker 不可為 symlink：${path.basename(file)}`);
  }
  writeSecureFileAtomic(file, `${JSON.stringify(marker, null, 2)}\n`);
}

export function writeBotCutoverPreparing(
  tenantsRoot: string,
  info: { cutover_id?: string | null; operator?: string | null; now?: string; cutover_epoch?: string } = {},
): BotCutoverGateMarker {
  ensureBotCutoverDir(tenantsRoot);
  const marker: BotCutoverGateMarker = {
    schema_version: 1,
    phase: "preparing",
    cutover_id: info.cutover_id ?? null,
    started_at: info.now ?? new Date().toISOString(),
    operator: info.operator ?? null,
    ...(info.cutover_epoch ? { cutover_epoch: info.cutover_epoch } : {}),
  };
  writeGateMarker(botCutoverPreparingPath(tenantsRoot), marker);
  return marker;
}

export function readBotCutoverPreparing(tenantsRoot: string | null | undefined): BotCutoverGateMarker | null {
  if (!tenantsRoot) return null;
  const file = botCutoverPreparingPath(tenantsRoot);
  const state = gateMarkerState(file);
  if (state === "absent") return null;
  const marker = readGateMarker(file);
  if (marker) return marker;
  // present 但不可解析或 I/O 錯誤 → fail closed：視為 preparing 存在（無 epoch → apply 會拒絕）
  return {
    schema_version: 1,
    phase: "preparing",
    cutover_id: null,
    started_at: new Date(0).toISOString(),
    operator: null,
  };
}

export function readBotCutoverReversing(tenantsRoot: string | null | undefined): BotCutoverGateMarker | null {
  if (!tenantsRoot) return null;
  const file = botCutoverReversingPath(tenantsRoot);
  const state = gateMarkerState(file);
  if (state === "absent") return null;
  const marker = readGateMarker(file);
  if (marker) return marker;
  return {
    schema_version: 1,
    phase: "reversing",
    cutover_id: null,
    started_at: new Date(0).toISOString(),
    operator: null,
  };
}

/**
 * 目前的 cutoff epoch：preparing marker 的 epoch（舊 pending 立即失效）或 state.cutover_epoch。
 */
export function readEffectiveCutoverEpoch(tenantsRoot: string | null | undefined): string | null {
  if (!tenantsRoot) return null;
  const preparing = readGateMarker(botCutoverPreparingPath(tenantsRoot));
  if (preparing?.cutover_epoch) return preparing.cutover_epoch;
  const read = readBotCutoverState(tenantsRoot);
  return read.valid && read.state ? read.state.cutover_epoch : null;
}

export function clearBotCutoverPreparing(tenantsRoot: string): void {
  const file = botCutoverPreparingPath(tenantsRoot);
  const stat = safeLstat(file);
  if (stat.error) throw new BotCutoverStateError(`preparing marker 無法讀取（fail closed）：${stat.error}`);
  if (stat.exists) {
    if (stat.isSymbolicLink) throw new BotCutoverStateError("preparing marker 是 symlink，拒絕處理");
    fs.unlinkSync(file);
  }
}

export function isBotCutoverPreparing(tenantsRoot: string | null | undefined): boolean {
  if (!tenantsRoot) return false;
  if (gateMarkerState(botCutoverPreparingPath(tenantsRoot)) !== "absent") return true;
  return false;
}

export function writeBotCutoverReversing(
  tenantsRoot: string,
  info: { cutover_id?: string | null; operator?: string | null; now?: string } = {},
): BotCutoverGateMarker {
  ensureBotCutoverDir(tenantsRoot);
  const marker: BotCutoverGateMarker = {
    schema_version: 1,
    phase: "reversing",
    cutover_id: info.cutover_id ?? null,
    started_at: info.now ?? new Date().toISOString(),
    operator: info.operator ?? null,
  };
  writeGateMarker(botCutoverReversingPath(tenantsRoot), marker);
  return marker;
}

export function clearBotCutoverReversing(tenantsRoot: string): void {
  const file = botCutoverReversingPath(tenantsRoot);
  const stat = safeLstat(file);
  if (stat.error) throw new BotCutoverStateError(`reversing marker 無法讀取（fail closed）：${stat.error}`);
  if (stat.exists) {
    if (stat.isSymbolicLink) throw new BotCutoverStateError("reversing marker 是 symlink，拒絕處理");
    fs.unlinkSync(file);
  }
}

export function isBotCutoverReversing(tenantsRoot: string | null | undefined): boolean {
  if (!tenantsRoot) return false;
  return gateMarkerState(botCutoverReversingPath(tenantsRoot)) !== "absent";
}

export function isBotCutoverWriteFrozen(tenantsRoot: string | null | undefined): boolean {
  if (!tenantsRoot) return false;
  return isBotCutoverPreparing(tenantsRoot) || isBotCutoverReversing(tenantsRoot);
}

export function isBotCutoverWriteFrozenForTenantDir(tenantDir: string | null | undefined): boolean {
  if (!tenantDir) return false;
  return isBotCutoverWriteFrozen(tenantsRootForTenantDir(tenantDir));
}

// ── legacy pending registry（P0-2：可由任何 process / CLI 實際讀取）───────────

const LEGACY_PENDING_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

export function legacyPendingDir(tenantsRoot: string): string {
  return path.join(botCutoverDir(tenantsRoot), "legacy-pending");
}

function legacyPendingFile(tenantsRoot: string, proposalId: string): string {
  if (!LEGACY_PENDING_ID_RE.test(proposalId) || proposalId.includes("..")) {
    throw new BotCutoverStateError(`legacy pending proposalId 不合法：${proposalId.slice(0, 40)}`);
  }
  return path.join(legacyPendingDir(tenantsRoot), `${proposalId}.json`);
}

/** 舊路徑 pending proposal 核發時寫入 durable registry（跨 process／restart 可見）。 */
export function registerLegacyPendingProposal(
  tenantsRoot: string,
  proposalId: string,
  meta: Record<string, unknown> = {},
): void {
  ensureBotCutoverDir(tenantsRoot);
  const dir = legacyPendingDir(tenantsRoot);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = legacyPendingFile(tenantsRoot, proposalId);
  writeSecureFileAtomic(
    file,
    `${JSON.stringify({ proposal_id: proposalId, pid: process.pid, registered_at: new Date().toISOString(), ...meta }, null, 2)}\n`,
  );
}

export function unregisterLegacyPendingProposal(tenantsRoot: string, proposalId: string): void {
  try {
    const file = legacyPendingFile(tenantsRoot, proposalId);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch {
    // best effort：殘留會被 check 視為 pending（fail closed）
  }
}

export interface LegacyPendingRegistryRead {
  ok: boolean;
  ids: string[];
  count: number;
  error?: string;
}

export function listLegacyPendingProposals(tenantsRoot: string | null | undefined): LegacyPendingRegistryRead {
  if (!tenantsRoot) return { ok: true, ids: [], count: 0 };
  const dir = legacyPendingDir(tenantsRoot);
  const dirStat = safeLstat(dir);
  if (dirStat.error) return { ok: false, ids: [], count: 0, error: dirStat.error };
  if (!dirStat.exists) return { ok: true, ids: [], count: 0 };
  if (dirStat.isSymbolicLink || !dirStat.isDirectory) {
    return { ok: false, ids: [], count: 0, error: "legacy-pending 目錄不可為 symlink／非目錄" };
  }
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const ids: string[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (!entry.name.endsWith(".json")) continue;
      const abs = path.join(dir, entry.name);
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return { ok: false, ids: [], count: 0, error: `legacy-pending 含非正規檔案：${entry.name}` };
      }
      const id = entry.name.slice(0, -".json".length);
      ids.push(id);
    }
    ids.sort();
    return { ok: true, ids, count: ids.length };
  } catch (error) {
    return {
      ok: false,
      ids: [],
      count: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Phase 2C：bot-aware read path 是否生效 = flag 開啟 OR 已 cutover（含損壞 state → 強制進 bot 路徑，
 * 由 authority 守門回 BOT_CUTOVER_STATE_INVALID，fail closed）。
 */
export function isBotRouterActiveForDeps(deps: {
  botRouterEnabled?: boolean;
  tenantsRoot?: string | null;
}): boolean {
  return isBotRouterEnabled(deps) || isBotCutoverActive(deps.tenantsRoot ?? null);
}
