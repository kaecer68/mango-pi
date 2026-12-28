/**
 * Phase 2C：bot authority cutover 協定（proposal §12.2 / §12.3 / §12.6、D1/D2/D8/D10/D11/D12）。
 *
 * 流程（scripts/bot-cutover.ts 呼叫；全部 fail closed）：
 *   cutoff  → 寫 preparing marker（含新 cutover_epoch，所有 process 立即 cutoff 舊提案／停新寫入）＋
 *              封存既有 legacy pending registry（舊 pending 之後一律 409 LEGACY_CUTOFF）
 *   check   → 前置檢查（唯讀、零副作用；drift／pending_rebuild／inventory／in-flight 付費 job／
 *              舊 pending registry／DB 掃描失敗／備份驗證／決策 gate → blockers）
 *   drain   → 需 preparing；abort active job controllers＋所有非終態 asset job 標 needs_reconcile（冪等）
 *   apply   → 需 preparing；前置檢查（零副作用）→ drain（可選）→ 完整 recheck → 備份（atomic）→
 *              recheck（含 backup 驗證 + pending）→ 寫 cutover state（沿用 preparing epoch）→ 讀回驗 → 稽核
 *   reverse → 顯式、可稽核一次性反向遷移（必須 confirm；先停寫 reversing marker → 重掃 in-flight 付費 job →
 *              分歧 inventory（預設 REVERSE_DIVERGED fail closed）→ 驗備份 → 原子恢復＋驗證 → 稽核 → 移除 state）
 *
 * 本模組不呼叫任何 provider／不輸出任何憑證。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { normalizeModelBinding } from "../../shared/model-binding";
import type { ModelBinding } from "../../shared/types";
import { sha256Text } from "./yaml-guard";
import { CatalogDb } from "../db/catalog-db";
import { syncWaitingJobA2ATaskFromAssetJob } from "./a2a-broker";
import { insertBotAuditLog } from "../db/bot-db";
import { buildProviderCenterSnapshot, updateModelSlots } from "./model-catalog";
import { loadBotRegistry, BotRegistryFatalError } from "./bot-registry";
import {
  verifyRoleBotProjection,
  verifyWorkspaceAssistantProjection,
  runBotProjectionSeed,
} from "./bot-projection";
import { abortActiveAssetJobControllersForCutover } from "./asset-version-jobs";
import { withDeploymentLock } from "./bot-cutover-lock";
import { resolveCatalogConfigPath } from "./model-catalog";
import {
  BOT_CUTOVER_DECISION_GATE,
  BOT_CUTOVER_SCHEMA_VERSION,
  botCutoverAuditPath,
  botCutoverBackupsRoot,
  botCutoverDir,
  botCutoverStatePath,
  readBotCutoverState,
  readBotCutoverPreparing,
  readBotCutoverReversing,
  writeBotCutoverStateAtomic,
  writeBotCutoverPreparing,
  clearBotCutoverPreparing,
  writeBotCutoverReversing,
  clearBotCutoverReversing,
  ensureBotCutoverDir,
  writeSecureFileAtomic,
  listLegacyPendingProposals,
  legacyPendingDir,
  assertBotAuthorityStateUsable,
  type BotCutoverState,
  type BotCutoverGateMarker,
} from "./bot-cutover-state";

export const BOT_CUTOVER_IN_FLIGHT_JOB_STATUSES = [
  "planned",
  "staged",
  "generating",
  "generated",
  "qa",
] as const;
export const BOT_CUTOVER_DRAINED_JOB_STATUS = "needs_reconcile" as const;
/** 反向遷移視為 in-flight 付費 job 的狀態（含已停止待對帳的 needs_reconcile）。 */
export const BOT_CUTOVER_REVERSE_BLOCKING_JOB_STATUSES = [
  ...BOT_CUTOVER_IN_FLIGHT_JOB_STATUSES,
  BOT_CUTOVER_DRAINED_JOB_STATUS,
] as const;

export class BotCutoverError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly blockers?: CutoverBlocker[];
  readonly detail?: Record<string, unknown>;
  constructor(
    code: string,
    message: string,
    statusCode = 409,
    blockers?: CutoverBlocker[],
    detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "BotCutoverError";
    this.code = code;
    this.statusCode = statusCode;
    if (blockers) this.blockers = blockers;
    if (detail) this.detail = detail;
  }
}

export interface CutoverBlocker {
  code: string;
  message: string;
  tenant?: string;
  bot_id?: string;
  detail?: Record<string, unknown>;
}

export interface InFlightJobRef {
  tenant: string;
  job_id: string;
  status: string;
  operation?: string | null;
}

export interface BotCutoverCheckResult {
  ok: boolean;
  checked_at: string;
  tenants: string[];
  blockers: CutoverBlocker[];
  warnings: string[];
  inventory: Record<string, { bots: number; quarantined: string[] }>;
  in_flight_jobs: InFlightJobRef[];
  needs_reconcile_jobs: InFlightJobRef[];
  pending_legacy_proposals: number;
  legacy_pending_ids: string[];
  decisions: typeof BOT_CUTOVER_DECISION_GATE;
  backup: string[];
  preparing: boolean;
  preparing_epoch: string | null;
}

export interface BotCutoverBackupManifestFile {
  rel: string;
  sha256: string;
  bytes: number;
  kind:
    | "registry_role_profile"
    | "registry_bot_base"
    | "tenant_role_file"
    | "tenant_bot_file"
    | "tenant_meta";
}

export interface BotCutoverBackupManifest {
  schema_version: 1;
  cutover_id: string;
  created_at: string;
  tenants: string[];
  assistant_model: ModelBinding | null;
  config_path_basename: string | null;
  files: BotCutoverBackupManifestFile[];
  excluded: string[];
}

export interface BotCutoverBackupResult {
  cutover_id: string;
  backup_dir: string;
  backup_dir_rel: string;
  manifest_path: string;
  manifest_sha256: string;
  manifest: BotCutoverBackupManifest;
}

export interface BotCutoverDrainResult {
  drained_at: string;
  total: number;
  jobs: Array<{ tenant: string; job_id: string; from: string; to: "needs_reconcile" }>;
  aborted_controllers: number;
}

export interface BotCutoverCutoffResult {
  cutover_epoch: string;
  preparing: BotCutoverGateMarker;
  archived_pending: string[];
  archive_dir: string | null;
}

export interface BotCutoverApplyResult {
  state: BotCutoverState;
  backup: BotCutoverBackupResult;
  drain: BotCutoverDrainResult;
  audit_file: string;
}

export interface BotCutoverReverseDivergence {
  changed: string[];
  removed: string[];
  new_files: string[];
  new_tenants: string[];
  migrated_new_custom_roles: string[];
}

export interface BotCutoverReverseResult {
  reversed_at: string;
  cutover_id: string | null;
  restored_files: number;
  removed_state: boolean;
  assistant_model_restored: ModelBinding | null;
  audit_file: string;
  divergence: BotCutoverReverseDivergence;
  post_reverse_seed: { verified: boolean; mismatches: string[] } | null;
}

function nowIso(now?: string): string {
  return now ?? new Date().toISOString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** tenant 清單（tenantsRoot/<tenant>/tenant.yaml），deterministic 排序。 */
export function listCutoverTenants(tenantsRoot: string): string[] {
  const root = path.resolve(tenantsRoot);
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(root, entry.name, "tenant.yaml")))
    .map((entry) => entry.name)
    .sort();
}

// ── asset job 唯讀掃描（P0-2：明確成功/失敗；DB 故障一律 fail closed）──────────

export type AssetJobScanResult =
  | { ok: true; jobs: Array<{ job_id: string; status: string; operation: string | null }> }
  | { ok: false; error: string };

/**
 * 唯讀掃描 asset_jobs（不跑 migration、不建檔、不改 DB bytes）。
 * 檔案不存在＝尚未有 DB（空集合，成功）；存在但打不開／不是 SQLite／缺表缺欄／locked／權限錯誤
 * 一律回 ok:false（呼叫端必須當 blocker，不可當空集合）。
 */
export function scanAssetJobStatuses(
  tenantDir: string,
  statuses: readonly string[],
): AssetJobScanResult {
  const dbFile = path.join(tenantDir, "assets", "catalog.db");
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dbFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { ok: true, jobs: [] };
    return { ok: false, error: `無法讀取 catalog.db 狀態：${error instanceof Error ? error.message : String(error)}` };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { ok: false, error: "catalog.db 不是正規檔案（symlink／非檔案）" };
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'asset_jobs'")
      .get() as { name?: string } | undefined;
    if (!table?.name) {
      return { ok: false, error: "catalog.db 缺少 asset_jobs 表（schema 未初始化；不可視為無 job）" };
    }
    const placeholders = statuses.map(() => "?").join(", ");
    const rows = db
      .prepare(`SELECT id, status, operation FROM asset_jobs WHERE status IN (${placeholders}) ORDER BY created_at ASC`)
      .all(...statuses) as Array<Record<string, unknown>>;
    return {
      ok: true,
      jobs: rows.map((row) => ({
        job_id: String(row.id),
        status: String(row.status),
        operation: row.operation === null || row.operation === undefined ? null : String(row.operation),
      })),
    };
  } catch (error) {
    return {
      ok: false,
      error: `asset_jobs 掃描失敗：${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/** 單一 tenant 的舊 authority 漂移／pending 檢查（唯讀）。 */
function checkTenantProjection(params: {
  registryDir: string;
  tenantsRoot: string;
  configPath?: string;
  tenant: string;
  blockers: CutoverBlocker[];
  warnings: string[];
}): { bots: number; quarantined: string[] } {
  const { registryDir, tenantsRoot, tenant, blockers, warnings } = params;
  const tenantDir = path.join(tenantsRoot, tenant);
  let entries;
  try {
    entries = loadBotRegistry({ registryDir, tenantDir });
  } catch (error) {
    if (error instanceof BotRegistryFatalError) {
      blockers.push({ code: "BOT_REGISTRY_FATAL", tenant, message: error.message });
      return { bots: 0, quarantined: [] };
    }
    blockers.push({
      code: "BOT_REGISTRY_UNREADABLE",
      tenant,
      message: error instanceof Error ? error.message : String(error),
    });
    return { bots: 0, quarantined: [] };
  }
  const quarantined: string[] = [];
  for (const entry of entries) {
    if (!entry.available) {
      quarantined.push(entry.bot_id);
      if (entry.projection_state === "pending_rebuild" || entry.reason_code === "PROJECTION_PENDING_REBUILD") {
        blockers.push({ code: "PROJECTION_PENDING_REBUILD", tenant, bot_id: entry.bot_id, message: entry.message });
      } else if (entry.reason_code === "PROVISIONING_INCOMPLETE") {
        blockers.push({ code: "PROVISIONING_INCOMPLETE", tenant, bot_id: entry.bot_id, message: entry.message });
      } else {
        blockers.push({
          code: "BOT_QUARANTINED",
          tenant,
          bot_id: entry.bot_id,
          message: `${entry.reason_code}: ${entry.message}`,
        });
      }
      continue;
    }
    const bot = entry.bot;
    if (bot.kind === "role" && bot.role_ref) {
      try {
        verifyRoleBotProjection({ registryDir, tenantDir, roleRef: bot.role_ref });
      } catch (error) {
        blockers.push({
          code: "PROJECTION_DRIFT",
          tenant,
          bot_id: bot.id,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    } else if (bot.kind === "workspace-assistant") {
      try {
        verifyWorkspaceAssistantProjection({
          registryDir,
          tenantDir,
          ...(params.configPath ? { configPath: params.configPath } : {}),
        });
      } catch (error) {
        blockers.push({
          code: "PROJECTION_DRIFT",
          tenant,
          bot_id: bot.id,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // Cutover 後 bot resolver 必須在 provider center 的已啟用模型清單找到 binding；
    // 舊 legacy 路徑不檢查 enabled 清單，若 cutover 前未驗證，會讓 workspace-assistant
    // 在 cutover 後突然變成 MODEL_DISABLED。至少把這個不可用狀態擋在 gate。
    if (bot.kind === "workspace-assistant") {
      const binding = bot.config.purpose_overrides.chat ?? bot.config.model_binding;
      if (binding) {
        try {
          const snapshot = buildProviderCenterSnapshot({
            ...(params.configPath ? { configPath: params.configPath } : {}),
          });
          const enabled = snapshot.enabled_llm_models.some(
            (item) => item.provider === binding.provider && item.model === binding.model,
          );
          if (!enabled) {
            blockers.push({
              code: "WORKSPACE_ASSISTANT_MODEL_DISABLED",
              tenant,
              bot_id: bot.id,
              message: `workspace-assistant 模型 ${binding.provider}/${binding.model} 不在供應商中心已啟用清單；cutover 後 chat 會回 MODEL_DISABLED。請先加入供應商並啟用該模型。`,
              detail: { provider: binding.provider, model: binding.model },
            });
          }
        } catch (error) {
          blockers.push({
            code: "PROVIDER_CENTER_UNAVAILABLE",
            tenant,
            bot_id: bot.id,
            message: `無法讀取供應商中心模型清單（fail closed）：${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
    }
  }
  const inventoryFile = path.join(tenantDir, "overrides", "bots", "inventory.json");
  if (!fs.existsSync(inventoryFile)) {
    blockers.push({
      code: "INVENTORY_MISSING",
      tenant,
      message: `找不到 inventory（${path.relative(tenantDir, inventoryFile)}）；請先完成 projection seed。`,
    });
  } else {
    try {
      const parsed = JSON.parse(fs.readFileSync(inventoryFile, "utf8")) as unknown;
      const listed =
        isRecord(parsed) && Array.isArray(parsed.bots)
          ? new Set(
              (parsed.bots as unknown[])
                .map((item) => (isRecord(item) && typeof item.bot_id === "string" ? item.bot_id : null))
                .filter((id): id is string => Boolean(id)),
            )
          : null;
      if (!listed) {
        blockers.push({ code: "INVENTORY_INVALID", tenant, message: "inventory.json 格式錯誤（缺少 bots 陣列）" });
      } else {
        const missing = entries.map((entry) => entry.bot_id).filter((id) => !listed.has(id));
        if (missing.length > 0) {
          blockers.push({
            code: "INVENTORY_INCOMPLETE",
            tenant,
            message: `inventory 缺少 bots：${missing.join(", ")}`,
            detail: { missing },
          });
        }
      }
    } catch (error) {
      blockers.push({
        code: "INVENTORY_INVALID",
        tenant,
        message: `inventory.json 無法解析：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  const rolesDir = path.join(registryDir, "roles");
  if (!fs.existsSync(rolesDir)) {
    warnings.push(`tenant ${tenant}: registry roles 目錄不存在（僅 custom roles）`);
  }
  return { bots: entries.length, quarantined };
}

/**
 * 前置檢查（零副作用；唯讀 SQLite）。失敗 fail closed：
 * drift／pending_rebuild／inventory 不完整／DB 掃描失敗／未處理 in-flight 付費 job／
 * 舊 pending registry／備份失敗（apply 時提供 backup 參數）／決策 gate 不完整 → blockers。
 */
export function checkBotCutoverReadiness(params: {
  registryDir: string;
  tenantsRoot: string;
  configPath?: string;
  /** 呼叫端已知的 in-process 舊 pending proposal 數量（server 內）；durable registry 另行計算。 */
  pendingLegacyProposals?: number;
  /** apply 時把已建立的備份一起驗（backup manifest sha 必須相符）。 */
  backupManifestPath?: string;
  expectedBackupManifestSha256?: string;
}): BotCutoverCheckResult {
  const checkedAt = nowIso();
  const tenantsRoot = path.resolve(params.tenantsRoot);
  const blockers: CutoverBlocker[] = [];
  const warnings: string[] = [];
  const inventory: Record<string, { bots: number; quarantined: string[] }> = {};
  const inFlight: InFlightJobRef[] = [];
  const needsReconcile: InFlightJobRef[] = [];
  const backup: string[] = [];
  const tenants = listCutoverTenants(tenantsRoot);
  const explicitPending = params.pendingLegacyProposals ?? 0;
  const stateRead = readBotCutoverState(tenantsRoot);
  const preparing = readBotCutoverPreparing(tenantsRoot);

  const decisionGate: Record<string, string> = { ...BOT_CUTOVER_DECISION_GATE };
  if (decisionGate.D10 !== "approved" || decisionGate.D11 !== "approved" || decisionGate.D12 !== "approved") {
    blockers.push({
      code: "DECISION_GATE_NOT_SATISFIED",
      message: "D10／D11／D12 尚未全部拍板，禁止 cutover（proposal §12.4 M1）。",
    });
  }
  if (stateRead.active && !stateRead.valid) {
    blockers.push({
      code: "CUTOVER_STATE_INVALID",
      message: `cutover state 損壞（fail closed）：${stateRead.error ?? "unknown"}`,
    });
  }
  // durable legacy pending registry（跨 process / CLI 可見；不依賴手填數字）
  const pendingRegistry = listLegacyPendingProposals(tenantsRoot);
  if (!pendingRegistry.ok) {
    blockers.push({
      code: "LEGACY_PENDING_REGISTRY_UNREADABLE",
      message: `legacy pending registry 無法讀取（fail closed）：${pendingRegistry.error ?? "unknown"}`,
    });
  }
  const pendingCount = pendingRegistry.count + explicitPending;
  if (pendingCount > 0) {
    blockers.push({
      code: "PENDING_LEGACY_PROPOSALS",
      message: `仍有 ${pendingCount} 個舊路徑 pending proposal 未 cutoff（durable registry=${pendingRegistry.count}${
        explicitPending > 0 ? `，in-process=${explicitPending}` : ""
      }）；請先執行 cutoff 或等候既有提案完成。`,
      detail: { registry_ids: pendingRegistry.ids, in_process: explicitPending },
    });
  }
  if (tenants.length === 0) {
    blockers.push({
      code: "NO_TENANTS",
      message: "tenantsRoot 沒有可 cutover 的 tenant（找不到 <tenant>/tenant.yaml）。",
    });
  }
  for (const tenant of tenants) {
    const tenantDir = path.join(tenantsRoot, tenant);
    inventory[tenant] = checkTenantProjection({
      registryDir: params.registryDir,
      tenantsRoot,
      ...(params.configPath ? { configPath: params.configPath } : {}),
      tenant,
      blockers,
      warnings,
    });
    const inFlightScan = scanAssetJobStatuses(tenantDir, BOT_CUTOVER_IN_FLIGHT_JOB_STATUSES);
    if (!inFlightScan.ok) {
      blockers.push({
        code: "ASSET_JOB_SCAN_FAILED",
        tenant,
        message: `無法確認 in-flight asset jobs（fail closed）：${inFlightScan.error}`,
      });
    } else {
      for (const job of inFlightScan.jobs) {
        const ref: InFlightJobRef = { tenant, job_id: job.job_id, status: job.status, operation: job.operation };
        inFlight.push(ref);
        blockers.push({
          code: "IN_FLIGHT_ASSET_JOBS",
          tenant,
          message: `asset job ${job.job_id} 仍在 ${job.status}（未處理的 in-flight 付費 job）；請先 drain（標 needs_reconcile）或完成對帳。`,
          detail: { job_id: job.job_id, status: job.status },
        });
      }
    }
    const reconcileScan = scanAssetJobStatuses(tenantDir, [BOT_CUTOVER_DRAINED_JOB_STATUS]);
    if (!reconcileScan.ok) {
      blockers.push({
        code: "ASSET_JOB_SCAN_FAILED",
        tenant,
        message: `無法確認 needs_reconcile asset jobs（fail closed）：${reconcileScan.error}`,
      });
    } else {
      for (const job of reconcileScan.jobs) {
        needsReconcile.push({ tenant, job_id: job.job_id, status: job.status, operation: job.operation });
      }
    }
    const tenantNeedsReconcile = needsReconcile.filter((j) => j.tenant === tenant).length;
    if (tenantNeedsReconcile > 0) {
      warnings.push(`tenant ${tenant}: 有 ${tenantNeedsReconcile} 個 needs_reconcile job（已停止，恢復前需重驗）。`);
    }
  }
  if (params.backupManifestPath) {
    try {
      const verified = verifyBotCutoverBackup(
        path.dirname(params.backupManifestPath),
        params.expectedBackupManifestSha256,
      );
      backup.push(`manifest:${params.expectedBackupManifestSha256 ?? "unverified"}`, `files:${verified.files.length}`);
    } catch (error) {
      blockers.push({
        code: "BACKUP_VERIFY_FAILED",
        message: `備份驗證失敗：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  return {
    ok: blockers.length === 0,
    checked_at: checkedAt,
    tenants,
    blockers,
    warnings,
    inventory,
    in_flight_jobs: inFlight,
    needs_reconcile_jobs: needsReconcile,
    pending_legacy_proposals: pendingRegistry.count,
    legacy_pending_ids: pendingRegistry.ids,
    decisions: { ...BOT_CUTOVER_DECISION_GATE },
    backup,
    preparing: Boolean(preparing),
    preparing_epoch: preparing?.cutover_epoch ?? null,
  };
}

// ── cutoff（preparing marker + 封存 legacy pending）────────────────────────

/**
 * 公告 cutoff：寫 preparing marker（含新 epoch；所有 process 立即停新提案／停寫入／舊 pending → LEGACY_CUTOFF），
 * 並把目前 legacy pending registry 封存到 `.bot-cutover/legacy-pending-cutoff/<ts>/`（不再可執行）。
 * 冪等：若已在 preparing，沿用同一 epoch（不重複換 epoch）；新出現的 pending 也會被再次封存。
 */
function cutoffLegacyProposalsForCutoverInner(params: {
  tenantsRoot: string;
  operator?: string | null;
  now?: string;
}): BotCutoverCutoffResult {
  const tenantsRoot = path.resolve(params.tenantsRoot);
  assertBotAuthorityStateUsable(tenantsRoot);
  const stateRead = readBotCutoverState(tenantsRoot);
  if (stateRead.active && stateRead.valid) {
    // v3 觀察：已有有效 cutover state 時拒絕 cutoff，避免把 cutover 後 bot-aware pending 封存／重新凍結。
    throw new BotCutoverError(
      "CUTOVER_ALREADY_ACTIVE",
      "已處於有效 cutover 狀態；不可再執行 cutoff（反向遷移需顯式 reverse 協定）。",
      409,
    );
  }
  const at = nowIso(params.now);
  const existing = readBotCutoverPreparing(tenantsRoot);
  const epoch = existing?.cutover_epoch ?? crypto.randomUUID();
  const marker =
    existing && existing.cutover_epoch
      ? existing
      : writeBotCutoverPreparing(tenantsRoot, {
          operator: params.operator ?? null,
          now: at,
          cutover_epoch: epoch,
        });
  const registryDir = legacyPendingDir(tenantsRoot);
  const archived: string[] = [];
  let archiveDir: string | null = null;
  if (fs.existsSync(registryDir)) {
    const stamp = at.replace(/[:.]/g, "-").toLowerCase();
    archiveDir = path.join(botCutoverDir(tenantsRoot), "legacy-pending-cutoff", `${stamp}-${epoch.slice(0, 8)}`);
    fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
    for (const entry of fs.readdirSync(registryDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const src = path.join(registryDir, entry.name);
      const dst = path.join(archiveDir, entry.name);
      fs.renameSync(src, dst);
      archived.push(entry.name.slice(0, -".json".length));
    }
  }
  appendBotCutoverAudit(tenantsRoot, {
    event: "cutover_cutoff",
    at,
    cutover_id: null,
    cutover_epoch: epoch,
    operator: params.operator ?? null,
    detail: { archived_pending: archived, archive_dir: archiveDir },
  });
  return { cutover_epoch: epoch, preparing: marker, archived_pending: archived, archive_dir: archiveDir };
}

// ── backup ─────────────────────────────────────────────────────────────────

const SECRET_FILENAME_RE = /(credentials?|secrets?|\.env($|\.)|id_rsa|\.pem$)/i;
const SECRET_CONTENT_RE = /\b(api[_-]?key|password|passwd|secret|access[_-]?token|refresh[_-]?token|authorization|bearer)\s*:/i;
const CUTOVER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,80}$/;

function realInside(rootDir: string, target: string): boolean {
  try {
    const rootReal = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir);
    const targetReal = fs.existsSync(target) ? fs.realpathSync(target) : path.resolve(target);
    return targetReal === rootReal || targetReal.startsWith(rootReal + path.sep);
  } catch {
    return false;
  }
}

/** 走訪 authority 目錄：任何 symlink（檔案或目錄）→ fail closed；跳過 dot 檔。 */
function walkAuthorityFiles(
  rootDir: string,
  relPrefix: string,
  kind: BotCutoverBackupManifestFile["kind"],
  out: Array<{ rel: string; abs: string; kind: BotCutoverBackupManifestFile["kind"] }>,
): void {
  if (!fs.existsSync(rootDir)) return;
  const rootReal = fs.realpathSync(rootDir);
  const walk = (dir: string, relDir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const abs = path.join(dir, entry.name);
      const rel = `${relPrefix}/${relDir ? `${relDir}/` : ""}${entry.name}`;
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) {
        throw new BotCutoverError(
          "BACKUP_SYMLINK_NOT_ALLOWED",
          `備份範圍含 symlink（拒絕）：${rel}`,
          409,
        );
      }
      if (stat.isDirectory()) {
        const real = fs.realpathSync(abs);
        if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
          throw new BotCutoverError("BACKUP_PATH_ESCAPE", `備份目錄逃出 root：${rel}`, 409);
        }
        walk(abs, relDir ? `${relDir}/${entry.name}` : entry.name);
      } else if (stat.isFile()) {
        const real = fs.realpathSync(abs);
        if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
          throw new BotCutoverError("BACKUP_PATH_ESCAPE", `備份檔案逃出 root：${rel}`, 409);
        }
        if (SECRET_FILENAME_RE.test(entry.name)) {
          throw new BotCutoverError(
            "BACKUP_CONTAINS_SECRET",
            `備份範圍含疑似憑證檔（${entry.name}）；拒絕備份 credentials。`,
            409,
          );
        }
        out.push({ rel, abs, kind });
      }
    }
  };
  walk(rootDir, "");
}

/**
 * 讀取 config 的 assistant_model（備份用）。config 存在但無法解析 / 不是物件 / assistant_model 無效 →
 * fail closed（不可吞成 null 仍宣稱備份成功）。
 */
function extractAssistantModelForBackup(configPath?: string): {
  assistant_model: ModelBinding | null;
  basename: string | null;
} {
  // P1-3 v2：統一使用 model-catalog 的 resolveCatalogConfigPath（與寫入／補償同一 resolver；
  // 支援明示 configPath、MKT_CONFIG_PATH、default path）。
  const explicit = Boolean(configPath && configPath.trim());
  const resolvedPath = resolveCatalogConfigPath(configPath);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolvedPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" && !explicit) {
      return { assistant_model: null, basename: path.basename(resolvedPath) };
    }
    throw new BotCutoverError(
      "BACKUP_CONFIG_INVALID",
      `無法讀取 config（${path.basename(resolvedPath)}）：${error instanceof Error ? error.message : String(error)}`,
      409,
    );
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new BotCutoverError("BACKUP_CONFIG_INVALID", "config 不是正規檔案（symlink／非檔案）", 409);
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(fs.readFileSync(resolvedPath, "utf8"));
  } catch (error) {
    throw new BotCutoverError(
      "BACKUP_CONFIG_INVALID",
      `config 無法解析：${error instanceof Error ? error.message : String(error)}`,
      409,
    );
  }
  if (!isRecord(parsed)) {
    throw new BotCutoverError("BACKUP_CONFIG_INVALID", "config YAML 不是物件", 409);
  }
  const raw = parsed.assistant_model;
  if (raw === undefined || raw === null) {
    return { assistant_model: null, basename: path.basename(resolvedPath) };
  }
  const binding = normalizeModelBinding(raw);
  if (!binding) {
    throw new BotCutoverError("BACKUP_CONFIG_INVALID", "config assistant_model 無效", 409);
  }
  return { assistant_model: binding, basename: path.basename(resolvedPath) };
}

export interface BotCutoverBackupOptions {
  registryDir: string;
  tenantsRoot: string;
  configPath?: string;
  cutoverId?: string;
  now?: string;
  /** 測試故障注入（寫檔後／rename 前）。 */
  fault?: (stage: "after_files" | "before_rename") => void;
}

/**
 * 備份舊 authority 到 <tenantsRoot>/.bot-cutover/backups/<cutover_id>/（atomic 整批發佈）。
 * 內容：registry roles base、registry bots base、每 tenant overrides/roles＋overrides/bots＋tenant.yaml、
 *       assistant_model binding（不複製 config／credentials）。
 * 不含凭證；偵測 symlink／憑證／無法解析 config → fail closed；失敗不留下 partial backup。
 */
function createBotCutoverBackupInner(params: BotCutoverBackupOptions): BotCutoverBackupResult {
  const tenantsRoot = path.resolve(params.tenantsRoot);
  const registryDir = path.resolve(params.registryDir);
  assertBotAuthorityStateUsable(tenantsRoot);
  const at = nowIso(params.now);
  const cutoverId =
    params.cutoverId ??
    `cutover_${at.replace(/[:.]/g, "-")}_${crypto.randomUUID().slice(0, 8)}`.toLowerCase();
  if (!CUTOVER_ID_RE.test(cutoverId)) {
    throw new BotCutoverError(
      "INVALID_CUTOVER_ID",
      "cutover_id 只允許小寫字母、數字、_、-（長度 ≤ 81）",
      400,
    );
  }
  // 先完成全部唯讀驗證（walk／symlink／憑證掃描／config 解析），通過後才在 .bot-cutover 建立任何目錄，
  // 確保驗證失敗時零 side effect（不留空 backups 目錄或 partial backup）。
  const entries: Array<{ rel: string; abs: string; kind: BotCutoverBackupManifestFile["kind"] }> = [];
  const tenants = listCutoverTenants(tenantsRoot);

  walkAuthorityFiles(path.join(registryDir, "roles"), "registry/roles", "registry_role_profile", entries);
  // registry bots：只備份 bot.yaml（非 symlink；走訪仍會對整個目錄做 symlink/containment 檢查）
  const botFiles: Array<{ rel: string; abs: string; kind: BotCutoverBackupManifestFile["kind"] }> = [];
  walkAuthorityFiles(path.join(registryDir, "bots"), "registry/bots", "registry_bot_base", botFiles);
  for (const file of botFiles) {
    if (file.rel.endsWith("/bot.yaml")) entries.push(file);
  }
  for (const tenant of tenants) {
    const tenantDir = path.join(tenantsRoot, tenant);
    const tenantYaml = path.join(tenantDir, "tenant.yaml");
    const tyStat = fs.lstatSync(tenantYaml);
    if (tyStat.isSymbolicLink() || !tyStat.isFile()) {
      throw new BotCutoverError("BACKUP_SYMLINK_NOT_ALLOWED", `tenant.yaml 不是正規檔案：${tenant}`, 409);
    }
    entries.push({ rel: `tenants/${tenant}/tenant.yaml`, abs: tenantYaml, kind: "tenant_meta" });
    walkAuthorityFiles(path.join(tenantDir, "overrides", "roles"), `tenants/${tenant}/overrides/roles`, "tenant_role_file", entries);
    walkAuthorityFiles(path.join(tenantDir, "overrides", "bots"), `tenants/${tenant}/overrides/bots`, "tenant_bot_file", entries);
  }
  for (const entry of entries) {
    const text = fs.readFileSync(entry.abs, "utf8");
    if (SECRET_CONTENT_RE.test(text)) {
      throw new BotCutoverError(
        "BACKUP_CONTAINS_SECRET",
        `備份檔案 ${entry.rel} 疑似含憑證欄位；拒絕備份（備份不得含 credentials）。`,
        409,
      );
    }
  }
  const { assistant_model: assistantModel, basename: configBasename } = extractAssistantModelForBackup(params.configPath);

  ensureBotCutoverDir(tenantsRoot);
  const backupsRoot = botCutoverBackupsRoot(tenantsRoot);
  const backupsStat = (() => {
    try {
      return fs.lstatSync(backupsRoot);
    } catch {
      return null;
    }
  })();
  if (backupsStat?.isSymbolicLink()) {
    throw new BotCutoverError("BACKUP_PATH_ESCAPE", "backups 目錄不可為 symlink", 409);
  }
  if (!backupsStat) fs.mkdirSync(backupsRoot, { recursive: true, mode: 0o700 });
  if (!realInside(tenantsRoot, backupsRoot)) {
    throw new BotCutoverError("BACKUP_PATH_ESCAPE", "backups 目錄逃出 tenantsRoot", 409);
  }
  const backupDir = path.join(backupsRoot, cutoverId);
  if (fs.existsSync(backupDir)) {
    throw new BotCutoverError("BACKUP_ALREADY_EXISTS", `備份目錄已存在：cutover_id=${cutoverId}`, 409);
  }

  // 整批 atomic：先在 backupsRoot 內的暫存目錄寫完＋驗完，再 rename 成正式目錄。
  const tmpDir = path.join(backupsRoot, `.tmp-${cutoverId}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  try {
    const files: BotCutoverBackupManifestFile[] = [];
    for (const entry of entries) {
      const content = fs.readFileSync(entry.abs);
      const dest = path.join(tmpDir, "files", entry.rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      fs.writeFileSync(dest, content, { mode: 0o600 });
      const readBack = crypto.createHash("sha256").update(fs.readFileSync(dest)).digest("hex");
      const sha256 = crypto.createHash("sha256").update(content).digest("hex");
      if (readBack !== sha256) {
        throw new BotCutoverError("BACKUP_WRITE_FAILED", `備份檔案讀回 hash 不符：${entry.rel}`, 500);
      }
      files.push({ rel: entry.rel, sha256, bytes: content.length, kind: entry.kind });
    }
    const manifest: BotCutoverBackupManifest = {
      schema_version: 1,
      cutover_id: cutoverId,
      created_at: at,
      tenants,
      assistant_model: assistantModel,
      config_path_basename: configBasename,
      files,
      excluded: [
        "credentials（任何憑證檔／金鑰）",
        "mkt config 其他欄位（只備份 assistant_model binding）",
        "tenant assets / catalog.db（資料不複製）",
      ],
    };
    const manifestPathTmp = path.join(tmpDir, "manifest.json");
    fs.writeFileSync(manifestPathTmp, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    const manifestSha = sha256Text(fs.readFileSync(manifestPathTmp, "utf8"));
    // 發佈前先自我驗（strict manifest + 全檔 hash）
    verifyBotCutoverBackup(tmpDir, manifestSha);
    params.fault?.("after_files");
    params.fault?.("before_rename");
    fs.renameSync(tmpDir, backupDir);
    const manifestPath = path.join(backupDir, "manifest.json");
    const publishedSha = sha256Text(fs.readFileSync(manifestPath, "utf8"));
    if (publishedSha !== manifestSha) {
      throw new BotCutoverError("BACKUP_WRITE_FAILED", "備份 manifest 發佈後 hash 不符", 500);
    }
    return {
      cutover_id: cutoverId,
      backup_dir: backupDir,
      backup_dir_rel: path.relative(tenantsRoot, backupDir).split(path.sep).join("/"),
      manifest_path: manifestPath,
      manifest_sha256: manifestSha,
      manifest,
    };
  } catch (error) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    if (error instanceof BotCutoverError) throw error;
    throw new BotCutoverError(
      "BACKUP_WRITE_FAILED",
      `備份建立失敗（已清理 partial backup）：${error instanceof Error ? error.message : String(error)}`,
      500,
    );
  }
}

const MANIFEST_ALLOWED_KEYS = new Set([
  "schema_version",
  "cutover_id",
  "created_at",
  "tenants",
  "assistant_model",
  "config_path_basename",
  "files",
  "excluded",
]);
const MANIFEST_FILE_ALLOWED_KEYS = new Set(["rel", "sha256", "bytes", "kind"]);
const MANIFEST_FILE_KINDS = new Set([
  "registry_role_profile",
  "registry_bot_base",
  "tenant_role_file",
  "tenant_bot_file",
  "tenant_meta",
]);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function assertSafeBackupRel(rel: unknown, label: string): asserts rel is string {
  if (typeof rel !== "string" || !rel) {
    throw new BotCutoverError("BACKUP_VERIFY_FAILED", `${label} 必須是非空字串`, 409);
  }
  if (rel.includes("\\") || rel.includes("\u0000") || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) {
    throw new BotCutoverError("BACKUP_VERIFY_FAILED", `${label} 不是 canonical 相對路徑：${rel}`, 409);
  }
  const segments = rel.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new BotCutoverError("BACKUP_VERIFY_FAILED", `${label} 含不合法路徑片段：${rel}`, 409);
  }
  if (!(rel.startsWith("registry/") || rel.startsWith("tenants/"))) {
    throw new BotCutoverError("BACKUP_VERIFY_FAILED", `${label} 不在 registry/ 或 tenants/ 之下：${rel}`, 409);
  }
}

/** 讀取並嚴格驗證備份（manifest schema + 每個檔案 rel 安全 + symlink 拒絕 + sha/bytes + realpath containment）。 */
export function verifyBotCutoverBackup(backupDir: string, expectedManifestSha256?: string): BotCutoverBackupManifest {
  const dirAbs = path.resolve(backupDir);
  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(dirAbs);
  } catch {
    throw new BotCutoverError("BACKUP_VERIFY_FAILED", `找不到備份目錄：${path.basename(dirAbs)}`, 409);
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new BotCutoverError("BACKUP_VERIFY_FAILED", "備份目錄不是正規目錄（symlink？）", 409);
  }
  const dirReal = fs.realpathSync(dirAbs);
  const manifestPath = path.join(dirAbs, "manifest.json");
  let manifestStat: fs.Stats;
  try {
    manifestStat = fs.lstatSync(manifestPath);
  } catch {
    throw new BotCutoverError("BACKUP_VERIFY_FAILED", "找不到備份 manifest", 409);
  }
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new BotCutoverError("BACKUP_VERIFY_FAILED", "備份 manifest 不是正規檔案", 409);
  }
  const raw = fs.readFileSync(manifestPath, "utf8");
  const sha = sha256Text(raw);
  if (expectedManifestSha256 && sha !== expectedManifestSha256) {
    throw new BotCutoverError("BACKUP_VERIFY_FAILED", "備份 manifest sha256 不符", 409);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new BotCutoverError(
      "BACKUP_VERIFY_FAILED",
      `備份 manifest 無法解析：${error instanceof Error ? error.message : String(error)}`,
      409,
    );
  }
  if (!isRecord(parsed)) throw new BotCutoverError("BACKUP_VERIFY_FAILED", "備份 manifest 必須是物件", 409);
  for (const key of Object.keys(parsed)) {
    if (!MANIFEST_ALLOWED_KEYS.has(key)) {
      throw new BotCutoverError("BACKUP_VERIFY_FAILED", `備份 manifest 含未知欄位：${key}`, 409);
    }
  }
  if (parsed.schema_version !== 1) throw new BotCutoverError("BACKUP_VERIFY_FAILED", "備份 manifest schema_version 必須為 1", 409);
  if (typeof parsed.cutover_id !== "string" || !CUTOVER_ID_RE.test(parsed.cutover_id)) {
    throw new BotCutoverError("BACKUP_VERIFY_FAILED", "備份 manifest cutover_id 不合法", 409);
  }
  if (typeof parsed.created_at !== "string" || !parsed.created_at) {
    throw new BotCutoverError("BACKUP_VERIFY_FAILED", "備份 manifest created_at 不合法", 409);
  }
  if (!Array.isArray(parsed.tenants) || parsed.tenants.some((t) => typeof t !== "string" || !t || t.includes("/") || t.includes(".."))) {
    throw new BotCutoverError("BACKUP_VERIFY_FAILED", "備份 manifest tenants 不合法", 409);
  }
  if (parsed.assistant_model !== null) {
    if (!isRecord(parsed.assistant_model) || normalizeModelBinding(parsed.assistant_model) === null) {
      throw new BotCutoverError("BACKUP_VERIFY_FAILED", "備份 manifest assistant_model 不合法", 409);
    }
  }
  if (parsed.config_path_basename !== null && typeof parsed.config_path_basename !== "string") {
    throw new BotCutoverError("BACKUP_VERIFY_FAILED", "備份 manifest config_path_basename 不合法", 409);
  }
  if (!Array.isArray(parsed.excluded) || parsed.excluded.some((x) => typeof x !== "string")) {
    throw new BotCutoverError("BACKUP_VERIFY_FAILED", "備份 manifest excluded 不合法", 409);
  }
  if (!Array.isArray(parsed.files)) throw new BotCutoverError("BACKUP_VERIFY_FAILED", "備份 manifest files 必須是陣列", 409);
  const filesRoot = path.join(dirAbs, "files");
  const seenRel = new Set<string>();
  const files: BotCutoverBackupManifestFile[] = [];
  for (const rawFile of parsed.files as unknown[]) {
    if (!isRecord(rawFile)) throw new BotCutoverError("BACKUP_VERIFY_FAILED", "備份 manifest file 必須是物件", 409);
    for (const key of Object.keys(rawFile)) {
      if (!MANIFEST_FILE_ALLOWED_KEYS.has(key)) {
        throw new BotCutoverError("BACKUP_VERIFY_FAILED", `備份 manifest file 含未知欄位：${key}`, 409);
      }
    }
    assertSafeBackupRel(rawFile.rel, "manifest file.rel");
    const rel = rawFile.rel as string;
    if (seenRel.has(rel)) throw new BotCutoverError("BACKUP_VERIFY_FAILED", `備份 manifest 重複檔案：${rel}`, 409);
    seenRel.add(rel);
    if (typeof rawFile.sha256 !== "string" || !SHA256_HEX_RE.test(rawFile.sha256)) {
      throw new BotCutoverError("BACKUP_VERIFY_FAILED", `備份 manifest sha256 不合法：${rel}`, 409);
    }
    if (typeof rawFile.bytes !== "number" || !Number.isInteger(rawFile.bytes) || rawFile.bytes < 0) {
      throw new BotCutoverError("BACKUP_VERIFY_FAILED", `備份 manifest bytes 不合法：${rel}`, 409);
    }
    if (typeof rawFile.kind !== "string" || !MANIFEST_FILE_KINDS.has(rawFile.kind)) {
      throw new BotCutoverError("BACKUP_VERIFY_FAILED", `備份 manifest kind 不合法：${rel}`, 409);
    }
    if (rel.startsWith("tenants/")) {
      const tenantSeg = rel.split("/")[1]!;
      if (!(parsed.tenants as string[]).includes(tenantSeg)) {
        throw new BotCutoverError("BACKUP_VERIFY_FAILED", `備份檔案 tenant 不在 manifest.tenants：${rel}`, 409);
      }
    }
    const dest = path.join(filesRoot, rel);
    if (!realInside(dirAbs, path.dirname(dest)) || !realInside(filesRoot, dest)) {
      throw new BotCutoverError("BACKUP_VERIFY_FAILED", `備份檔案路徑逃出備份目錄：${rel}`, 409);
    }
    let fileStat: fs.Stats;
    try {
      fileStat = fs.lstatSync(dest);
    } catch {
      throw new BotCutoverError("BACKUP_VERIFY_FAILED", `備份缺少檔案：${rel}`, 409);
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw new BotCutoverError("BACKUP_VERIFY_FAILED", `備份檔案不是正規檔案：${rel}`, 409);
    }
    if (!fs.realpathSync(dest).startsWith(dirReal + path.sep)) {
      throw new BotCutoverError("BACKUP_VERIFY_FAILED", `備份檔案 realpath 逃出備份目錄：${rel}`, 409);
    }
    const content = fs.readFileSync(dest);
    const actual = crypto.createHash("sha256").update(content).digest("hex");
    if (actual !== rawFile.sha256) {
      throw new BotCutoverError("BACKUP_VERIFY_FAILED", `備份檔案 hash 不符：${rel}`, 409);
    }
    if (content.length !== rawFile.bytes) {
      throw new BotCutoverError("BACKUP_VERIFY_FAILED", `備份檔案大小不符：${rel}`, 409);
    }
    files.push({
      rel,
      sha256: rawFile.sha256 as string,
      bytes: rawFile.bytes as number,
      kind: rawFile.kind as BotCutoverBackupManifestFile["kind"],
    });
  }
  return {
    schema_version: 1,
    cutover_id: parsed.cutover_id,
    created_at: parsed.created_at,
    tenants: [...(parsed.tenants as string[])],
    assistant_model:
      parsed.assistant_model === null ? null : (normalizeModelBinding(parsed.assistant_model) as ModelBinding),
    config_path_basename: (parsed.config_path_basename as string | null) ?? null,
    files,
    excluded: [...(parsed.excluded as string[])],
  };
}

// ── drain / cutoff ─────────────────────────────────────────────────────────

/**
 * Cutover drain（冪等可重入）：需 preparing marker（cutoff 已公告）或由 apply 呼叫時已建立。
 * 1) abort 同 process active job controllers（立即停止進行中的 worker 迴圈；每個 variant 前仍會重驗 DB）。
 * 2) 所有非終態 asset job 一律標 needs_reconcile（記 reconcile_from_status；fence_token + 1）。
 * 終態（committed/quarantined/failed/cancelled）不變。不呼叫 provider。
 */
function drainBotCutoverInFlightJobsInner(params: {
  tenantsRoot: string;
  now?: string;
  operator?: string | null;
  /** CLI drain 先建立 preparing marker（需由已確認旗標的呼叫端設 true）。 */
  ensurePreparing?: boolean;
}): BotCutoverDrainResult {
  const tenantsRoot = path.resolve(params.tenantsRoot);
  assertBotAuthorityStateUsable(tenantsRoot);
  // v2 建議：drain 必須在已公告 cutoff（preparing marker）或已 cutover 的狀態下執行；
  // pre-cutover 且沒有 preparing marker → 拒絕（不可繞過 cutoff 協定）。
  const preparingNow = readBotCutoverPreparing(tenantsRoot);
  if (!preparingNow && !readBotCutoverState(tenantsRoot).active) {
    throw new BotCutoverError(
      "CUTOVER_PREPARING_REQUIRED",
      "drain 前必須先公告 cutoff（寫入 preparing marker）；拒絕在未 cutoff 的 pre-cutover 狀態直接 drain。",
      409,
    );
  }
  const now = nowIso(params.now);
  const jobs: BotCutoverDrainResult["jobs"] = [];
  // 先在同一交易把全部非終態 job 標 needs_reconcile＋fence_token+1，再 abort 同 process controllers
  // （若先 abort，worker 可能先看到 aborted 而把 job 記成 cancelled；順序反了）。
  for (const tenant of listCutoverTenants(tenantsRoot)) {
    const tenantDir = path.join(tenantsRoot, tenant);
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    if (!fs.existsSync(dbFile)) continue;
    const db = CatalogDb.open(tenantDir);
    try {
      const drained = db.drainInFlightAssetJobsForCutover(now);
      for (const item of drained) {
        jobs.push({ tenant, job_id: item.job_id, from: item.from_status, to: "needs_reconcile" });
        if (item.a2a_task_id) {
          syncWaitingJobA2ATaskFromAssetJob(db.db, {
            tenantId: item.tenant_id,
            taskId: item.a2a_task_id,
            jobId: item.job_id,
            jobStatus: "needs_reconcile",
            errorCode: "CUTOVER_NEEDS_RECONCILE",
            now,
          });
        }
      }
    } finally {
      db.close();
    }
  }
  const aborted = abortActiveAssetJobControllersForCutover();
  return { drained_at: now, total: jobs.length, jobs, aborted_controllers: aborted };
}

// ── audit ──────────────────────────────────────────────────────────────────

export interface BotCutoverAuditEvent {
  event:
    | "cutover_check"
    | "cutover_cutoff"
    | "cutover_backup"
    | "cutover_drain"
    | "cutover_applied"
    | "cutover_reversed"
    | "cutover_reverse_started"
    | "cutover_reverse_post_seed_failed";
  at: string;
  cutover_id?: string | null;
  cutover_epoch?: string | null;
  operator?: string | null;
  detail?: Record<string, unknown>;
}

export function appendBotCutoverAudit(tenantsRoot: string, event: BotCutoverAuditEvent): string {
  ensureBotCutoverDir(tenantsRoot);
  const file = botCutoverAuditPath(tenantsRoot);
  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(file);
  } catch {
    stat = null;
  }
  if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
    throw new BotCutoverError("CUTOVER_AUDIT_FAILED", "audit.jsonl 不是正規檔案", 500);
  }
  try {
    fs.appendFileSync(file, `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    throw new BotCutoverError(
      "CUTOVER_AUDIT_FAILED",
      `無法寫入 cutover audit：${error instanceof Error ? error.message : String(error)}`,
      500,
    );
  }
  return file;
}

interface BotCutoverAuditFileSnapshot {
  file: string;
  existed: boolean;
  raw: Buffer | null;
}

/** 稽核檔交易前 snapshot（fail closed：非正規檔／I/O 錯誤不可繼續）。 */
function snapshotBotCutoverAuditFile(tenantsRoot: string): BotCutoverAuditFileSnapshot {
  const file = botCutoverAuditPath(tenantsRoot);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { file, existed: false, raw: null };
    }
    throw new BotCutoverError(
      "CUTOVER_AUDIT_FAILED",
      `audit.jsonl 無法讀取：${error instanceof Error ? error.message : String(error)}`,
      500,
    );
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new BotCutoverError("CUTOVER_AUDIT_FAILED", "audit.jsonl 不是正規檔案", 500);
  }
  return { file, existed: true, raw: fs.readFileSync(file) };
}

/** 還原 audit.jsonl 到 snapshot（原子＋讀回驗證）；回傳失敗訊息或 null。 */
function restoreBotCutoverAuditFile(snapshot: BotCutoverAuditFileSnapshot): string | null {
  try {
    if (!snapshot.existed || snapshot.raw === null) {
      if (fs.existsSync(snapshot.file)) {
        const stat = fs.lstatSync(snapshot.file);
        if (stat.isDirectory()) fs.rmSync(snapshot.file, { recursive: true, force: true });
        else fs.rmSync(snapshot.file, { force: true });
      }
      if (fs.existsSync(snapshot.file)) return "還原後 audit.jsonl 仍存在";
      return null;
    }
    const dir = path.dirname(snapshot.file);
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(snapshot.file)) {
      const existingStat = fs.lstatSync(snapshot.file);
      if (existingStat.isDirectory()) fs.rmSync(snapshot.file, { recursive: true, force: true });
      else fs.rmSync(snapshot.file, { force: true });
    }
    const tmp = path.join(dir, `.audit-rollback-${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`);
    fs.writeFileSync(tmp, snapshot.raw, { mode: 0o600 });
    fs.renameSync(tmp, snapshot.file);
    if (!fs.readFileSync(snapshot.file).equals(snapshot.raw)) {
      return "還原後 audit.jsonl 內容與 before 不符";
    }
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function auditFileHasCutoverEvent(
  tenantsRoot: string,
  event: string,
  cutoverId: string,
  cutoverEpoch: string,
): { exists: boolean; mismatch?: string } {
  const file = botCutoverAuditPath(tenantsRoot);
  if (!fs.existsSync(file)) return { exists: false };
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    throw new BotCutoverError(
      "CUTOVER_AUDIT_FAILED",
      `audit.jsonl 無法讀取：${error instanceof Error ? error.message : String(error)}`,
      500,
    );
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new BotCutoverError("CUTOVER_AUDIT_FAILED", "audit.jsonl 不是正規檔案", 500);
  }
  const lines = fs.readFileSync(file, "utf8").split("\n").filter((line) => line.trim());
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    if (parsed.event !== event || parsed.cutover_id !== cutoverId) continue;
    if (parsed.cutover_epoch !== undefined && parsed.cutover_epoch !== cutoverEpoch) {
      return { exists: true, mismatch: "audit.jsonl 既有事件 epoch 不符" };
    }
    return { exists: true };
  }
  return { exists: false };
}

interface TenantAuditInsertion {
  tenant: string;
  row_id: number;
}

/**
 * Phase 2C v3：per-tenant audit 逐筆寫入；每成功一筆立即回報 row id（呼叫端必須在下一筆 mutation 前
 * 註冊精確 undo）；任何 DB／trigger 錯誤一律轉為 BotCutoverError（不洩漏 raw SQLite error）。
 */
function writeTenantAuditIncremental(params: {
  tenantsRoot: string;
  tenants: string[];
  action: string;
  at: string;
  bot_id?: string | null;
  detail: Record<string, unknown>;
  /** 可重入 finalization：若已存在相同 action + detail_json 的 row，視為已寫入並略過。 */
  idempotent?: boolean;
  /** 每筆成功插入後立即呼叫（before 下一次 mutation）；可 throw 以中止（該 row 已插入）。 */
  onInserted?: (entry: TenantAuditInsertion) => void;
}): TenantAuditInsertion[] {
  const inserted: TenantAuditInsertion[] = [];
  const detailJson = JSON.stringify(params.detail);
  for (const tenant of params.tenants) {
    const tenantDir = path.join(params.tenantsRoot, tenant);
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    if (!fs.existsSync(dbFile)) continue;
    let db: CatalogDb | null = null;
    try {
      db = CatalogDb.open(tenantDir);
      if (params.idempotent === true) {
        // 冪等判定：同 action + 同 detail_json，或（本 cutover 的 detail.cutover_id 相同）→ 視為已寫入。
        // 後者可容忍 resume 時 drained_jobs 等非關鍵欄位與首次呼叫不同。
        const rows = db.db
          .prepare("SELECT id, detail_json FROM bot_audit_log WHERE tenant_id = ? AND action = ?")
          .all(tenant, params.action) as Array<{ id?: number; detail_json?: string | null }>;
        const targetCutoverId =
          typeof params.detail.cutover_id === "string" ? params.detail.cutover_id : null;
        const already = rows.some((row) => {
          if (row.detail_json === detailJson) return true;
          if (!targetCutoverId || !row.detail_json) return false;
          try {
            const parsed = JSON.parse(row.detail_json) as unknown;
            return isRecord(parsed) && parsed.cutover_id === targetCutoverId;
          } catch {
            return false;
          }
        });
        if (already) continue;
      }
      let rowId: number;
      try {
        rowId = insertBotAuditLog(db.db, {
          at: params.at,
          tenant_id: tenant,
          bot_id: params.bot_id ?? null,
          actor_type: "system",
          actor_id: "bot-cutover",
          action: params.action,
          decision: "allow",
          detail_json: detailJson,
        });
      } catch (error) {
        throw new BotCutoverError(
          "CUTOVER_AUDIT_FAILED",
          `tenant ${tenant} bot_audit_log 寫入失敗：${error instanceof Error ? error.message : String(error)}`,
          500,
          undefined,
          { failed_tenant: tenant, inserted_rows: inserted, cause: error instanceof Error ? error.message : String(error) },
        );
      }
      const entry: TenantAuditInsertion = { tenant, row_id: rowId };
      inserted.push(entry);
      // 立即回報實際 row id（呼叫端立刻註冊精確 undo，早於任何後續 mutation／讀回驗證）。
      params.onInserted?.(entry);
      // 讀回驗證（row 已插入；失敗時 inserted 已含此 row → 呼叫端可精確 undo）。
      const readBack = db.db.prepare("SELECT id, action FROM bot_audit_log WHERE id = ?").get(rowId) as
        | { id?: number; action?: string }
        | undefined;
      if (Number(readBack?.id) !== rowId || readBack?.action !== params.action) {
        throw new BotCutoverError(
          "CUTOVER_AUDIT_FAILED",
          `tenant ${tenant} bot_audit_log 讀回驗證失敗（row_id=${rowId}）`,
          500,
          undefined,
          { failed_tenant: tenant, inserted_rows: inserted },
        );
      }
    } catch (error) {
      if (error instanceof BotCutoverError) throw error;
      throw new BotCutoverError(
        "CUTOVER_AUDIT_FAILED",
        `tenant ${tenant} bot_audit_log 寫入失敗：${error instanceof Error ? error.message : String(error)}`,
        500,
        undefined,
        { failed_tenant: tenant, inserted_rows: inserted, cause: error instanceof Error ? error.message : String(error) },
      );
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }
  return inserted;
}

/** 精確刪除本次插入的 tenant audit rows（以 row id）；回傳失敗訊息清單。 */
function deleteTenantAuditRowsStrict(
  tenantsRoot: string,
  rows: TenantAuditInsertion[],
): string[] {
  const failures: string[] = [];
  const byTenant = new Map<string, number[]>();
  for (const row of rows) {
    const list = byTenant.get(row.tenant) ?? [];
    list.push(row.row_id);
    byTenant.set(row.tenant, list);
  }
  for (const [tenant, ids] of byTenant) {
    const tenantDir = path.join(tenantsRoot, tenant);
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    if (!fs.existsSync(dbFile)) {
      failures.push(`${tenant}: catalog.db 不存在（row ${ids.join(",")}）`);
      continue;
    }
    let db: CatalogDb | null = null;
    try {
      db = CatalogDb.open(tenantDir);
      const stmt = db.db.prepare("DELETE FROM bot_audit_log WHERE id = ?");
      for (const id of ids) {
        stmt.run(id);
        const remaining = db.db.prepare("SELECT id FROM bot_audit_log WHERE id = ?").get(id) as
          | { id?: number }
          | undefined;
        if (remaining?.id !== undefined) failures.push(`${tenant}: row ${id} 刪除後仍存在`);
      }
    } catch (error) {
      failures.push(`${tenant}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }
  return failures;
}

function writeTenantAudit(params: {
  tenantsRoot: string;
  tenants: string[];
  action: string;
  at: string;
  bot_id?: string | null;
  detail: Record<string, unknown>;
}): TenantAuditInsertion[] {
  return writeTenantAuditIncremental(params);
}

function blockerCodes(check: BotCutoverCheckResult): string {
  return check.blockers.map((b) => b.code).join(", ");
}

// ── apply ──────────────────────────────────────────────────────────────────

/**
 * 執行 cutover（顯式；必須 confirm=true；需先由 cutoffLegacyProposalsForCutover 建立 preparing marker）。
 * 順序：assert state → 讀 preparing → 前置檢查（零副作用）→（可選 drain→recheck）→ 備份（atomic）→
 *       recheck（含 pending registry＋backup 驗證）→ 寫 state（沿用 preparing epoch）→ 讀回驗 → 稽核 → 清 preparing。
 * 任何 recheck 失敗都 throw，且不寫 state（preparing marker 保留，供修正後重入 execute apply）。
 */
type BotCutoverApplyFaultStage = "after_precheck" | "after_drain" | "after_backup" | "after_state_write" | "before_audit_append" | "after_audit_file" | "after_tenant_audit" | "before_preparing_clear" | "after_preparing_clear" | "before_rollback_state_remove";

function applyBotCutoverInner(params: {
  registryDir: string;
  tenantsRoot: string;
  configPath?: string;
  confirm: boolean;
  operator?: string | null;
  now?: string;
  pendingLegacyProposals?: number;
  /** 允許 apply 時一併 drain（明確要求；預設 false：in-flight job 一律阻擋）。 */
  drain?: boolean;
  /** 測試故障／競態注入（在各階段後呼叫；呼叫端可插入新 job／pending 驗證 recheck）。 */
  fault?: (stage: BotCutoverApplyFaultStage) => void;
}): BotCutoverApplyResult {
  if (params.confirm !== true) {
    throw new BotCutoverError(
      "CUTOVER_CONFIRM_REQUIRED",
      "cutover 是破壞性操作：必須明確 confirm=true。",
      400,
    );
  }
  const tenantsRoot = path.resolve(params.tenantsRoot);
  assertBotAuthorityStateUsable(tenantsRoot);
  const existing = readBotCutoverState(tenantsRoot);
  const preparing = readBotCutoverPreparing(tenantsRoot);
  if (existing.active) {
    if (
      existing.valid &&
      existing.state &&
      preparing &&
      preparing.cutover_epoch &&
      preparing.cutover_epoch === existing.state.cutover_epoch
    ) {
      // Phase 2C v3：中斷的 finalization（state 已寫、preparing 未清）→ 可重入續行 finalization。
      return resumeBotCutoverFinalization(existing.state, params, tenantsRoot);
    }
    throw new BotCutoverError(
      "CUTOVER_ALREADY_ACTIVE",
      "已處於 cutover 狀態；不可重複 apply（反向遷移需顯式 reverse 協定）。",
      409,
    );
  }
  if (!preparing || !preparing.cutover_epoch) {
    throw new BotCutoverError(
      "CUTOVER_PREPARING_REQUIRED",
      "cutover 前必須先公告 cutoff（寫入 preparing marker 並封存舊 pending）：請先執行 cutoffLegacyProposalsForCutover／CLI cutoff。",
      409,
    );
  }
  const at = nowIso(params.now);
  const checkBase = {
    registryDir: params.registryDir,
    tenantsRoot,
    ...(params.configPath ? { configPath: params.configPath } : {}),
    ...(params.pendingLegacyProposals !== undefined ? { pendingLegacyProposals: params.pendingLegacyProposals } : {}),
  };
  // 1) 前置檢查（零副作用）
  const preCheck = checkBotCutoverReadiness(checkBase);
  if (!preCheck.ok) {
    const blockers = params.drain
      ? preCheck.blockers.filter((b) => b.code !== "IN_FLIGHT_ASSET_JOBS")
      : preCheck.blockers;
    if (blockers.length > 0) {
      throw new BotCutoverError(
        "CUTOVER_PRECONDITION_FAILED",
        `cutover 前置檢查失敗（${blockers.length} 個 blockers）：${blockers.map((b) => b.code).join(", ")}`,
        409,
        preCheck.blockers,
      );
    }
  }
  params.fault?.("after_precheck");
  // 2) 可選 drain → 必須完整重檢（同一組條件，含 pending registry）
  let drain: BotCutoverDrainResult = { drained_at: at, total: 0, jobs: [], aborted_controllers: 0 };
  if (!preCheck.ok) {
    drain = drainBotCutoverInFlightJobs({ tenantsRoot, now: at });
    params.fault?.("after_drain");
    const afterDrain = checkBotCutoverReadiness(checkBase);
    if (!afterDrain.ok) {
      throw new BotCutoverError(
        "CUTOVER_PRECONDITION_FAILED",
        `drain 後 cutover 前置檢查仍失敗：${blockerCodes(afterDrain)}`,
        409,
        afterDrain.blockers,
      );
    }
  }
  // 3) 備份（atomic）＋ 4) 完整 recheck（含 backup 驗證與 pending）
  const backup = createBotCutoverBackup({
    registryDir: params.registryDir,
    tenantsRoot,
    ...(params.configPath ? { configPath: params.configPath } : {}),
    now: at,
  });
  params.fault?.("after_backup");
  const afterBackup = checkBotCutoverReadiness({
    ...checkBase,
    backupManifestPath: backup.manifest_path,
    expectedBackupManifestSha256: backup.manifest_sha256,
  });
  if (!afterBackup.ok) {
    throw new BotCutoverError(
      "CUTOVER_PRECONDITION_FAILED",
      `備份後 cutover 前置檢查失敗（可能有新 job／proposal 插入）：${blockerCodes(afterBackup)}`,
      409,
      afterBackup.blockers,
      { backup_dir: backup.backup_dir_rel, manifest_sha256: backup.manifest_sha256 },
    );
  }
  // 4.5) audit.jsonl preflight snapshot（在寫 state 前；audit 路徑不安全 → 零 state 變更）
  const auditFileSnapshot = snapshotBotCutoverAuditFile(tenantsRoot);
  // 5) 寫 state（沿用 preparing epoch）並讀回驗證
  const state: BotCutoverState = {
    schema_version: BOT_CUTOVER_SCHEMA_VERSION,
    status: "cutover",
    cutover_id: backup.cutover_id,
    cutover_at: at,
    cutover_epoch: preparing.cutover_epoch,
    tenants: afterBackup.tenants,
    authority: "bot_store",
    legacy_authority: "readonly_backup",
    backup_dir: backup.backup_dir_rel,
    manifest_sha256: backup.manifest_sha256,
    decisions: { ...BOT_CUTOVER_DECISION_GATE },
    operator: params.operator ?? preparing.operator ?? null,
  };
  try {
    writeBotCutoverStateAtomic(tenantsRoot, state);
  } catch (error) {
    if (error && (error as { code?: string }).code === "CUTOVER_ALREADY_ACTIVE") {
      throw new BotCutoverError(
        "CUTOVER_ALREADY_ACTIVE",
        "已存在 cutover state（CAS 失敗）；不可覆寫另一個 process 的 cutover。",
        409,
      );
    }
    throw error;
  }
  const readBack = readBotCutoverState(tenantsRoot);
  if (!readBack.valid || !readBack.state || readBack.state.cutover_epoch !== state.cutover_epoch) {
    try {
      fs.rmSync(botCutoverStatePath(tenantsRoot), { force: true });
    } catch {
      // ignore
    }
    throw new BotCutoverError("CUTOVER_MARKER_VERIFY_FAILED", "cutover marker 寫入後讀回驗證失敗", 500);
  }
  if (sha256Text(JSON.stringify(readBack.state, null, 2) + "\n") !== sha256Text(JSON.stringify(state, null, 2) + "\n")) {
    throw new BotCutoverError("CUTOVER_MARKER_VERIFY_FAILED", "cutover marker 檔案內容不一致", 500);
  }
  // 6) finalization 交易：audit.jsonl + per-tenant bot_audit_log + clear preparing；
  //    任一階段失敗 → 完整撤銷本次 state／audit.jsonl／已插入 tenant rows（保留 preparing 供重入 apply），
  //    不洩漏 raw SQLite error；rollback 不完整則明確 CUTOVER_FINALIZATION_ROLLBACK_FAILED（state 仍有效時可重入 apply 續行）。
  const insertedRows: TenantAuditInsertion[] = [];
  let auditFile = botCutoverAuditPath(tenantsRoot);
  try {
    params.fault?.("after_state_write");
    params.fault?.("before_audit_append");
    auditFile = appendBotCutoverAudit(tenantsRoot, {
      event: "cutover_applied",
      at,
      cutover_id: state.cutover_id,
      cutover_epoch: state.cutover_epoch,
      operator: state.operator,
      detail: {
        tenants: state.tenants,
        backup_dir: state.backup_dir,
        manifest_sha256: state.manifest_sha256,
        drained_jobs: drain.total,
        decisions: state.decisions,
      },
    });
    params.fault?.("after_audit_file");
    writeTenantAuditIncremental({
      tenantsRoot,
      tenants: state.tenants,
      action: "bot_cutover_applied",
      at,
      detail: {
        cutover_id: state.cutover_id,
        cutover_epoch: state.cutover_epoch,
        backup_dir: state.backup_dir,
        manifest_sha256: state.manifest_sha256,
        drained_jobs: drain.total,
      },
      onInserted: (entry) => {
        insertedRows.push(entry);
      },
    });
    params.fault?.("after_tenant_audit");
    params.fault?.("before_preparing_clear");
    clearBotCutoverPreparing(tenantsRoot);
    params.fault?.("after_preparing_clear");
  } catch (error) {
    const rollbackFailures: string[] = [];
    let stateRemoved = false;
    let stateRemoveBlocked = false;
    try {
      params.fault?.("before_rollback_state_remove");
    } catch (faultError) {
      stateRemoveBlocked = true;
      rollbackFailures.push(
        `state_remove: ${faultError instanceof Error ? faultError.message : String(faultError)}`,
      );
    }
    if (!stateRemoveBlocked) {
      try {
        const current = readBotCutoverState(tenantsRoot);
        if (current.active && current.state && current.state.cutover_epoch === state.cutover_epoch) {
          fs.rmSync(botCutoverStatePath(tenantsRoot), { force: true });
        }
        const afterRemove = readBotCutoverState(tenantsRoot);
        if (afterRemove.active) rollbackFailures.push("state_remove: cutover state 仍存在");
        else stateRemoved = true;
      } catch (removeError) {
        rollbackFailures.push(
          `state_remove: ${removeError instanceof Error ? removeError.message : String(removeError)}`,
        );
      }
    }
    rollbackFailures.push(...deleteTenantAuditRowsStrict(tenantsRoot, insertedRows));
    const auditRestoreError = restoreBotCutoverAuditFile(auditFileSnapshot);
    if (auditRestoreError) rollbackFailures.push(`audit_file_restore: ${auditRestoreError}`);
    // 若失敗發生在 clear preparing 之後（如 after_preparing_clear fault），rollback 必須還原 preparing marker
    // （同 cutover_epoch），確保可重入 apply（正常重試或續行 finalization）。
    try {
      const currentPrep = readBotCutoverPreparing(tenantsRoot);
      if (!currentPrep || currentPrep.cutover_epoch !== preparing.cutover_epoch) {
        writeBotCutoverPreparing(tenantsRoot, {
          cutover_id: preparing.cutover_id ?? state.cutover_id,
          operator: preparing.operator ?? state.operator,
          now: preparing.started_at,
          cutover_epoch: preparing.cutover_epoch,
        });
      }
      const restoredPrep = readBotCutoverPreparing(tenantsRoot);
      if (!restoredPrep || restoredPrep.cutover_epoch !== preparing.cutover_epoch) {
        rollbackFailures.push("preparing_restore: preparing marker 無法還原");
      }
    } catch (prepError) {
      rollbackFailures.push(
        `preparing_restore: ${prepError instanceof Error ? prepError.message : String(prepError)}`,
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    const originalCode = error instanceof BotCutoverError ? error.code : null;
    if (rollbackFailures.length > 0) {
      throw new BotCutoverError(
        "CUTOVER_FINALIZATION_ROLLBACK_FAILED",
        `cutover finalization 失敗且 rollback 不完整（state_removed=${stateRemoved}）：${rollbackFailures.join("；")}；原始錯誤：${message}。${
          stateRemoved
            ? "state 已移除、preparing 保留；修正後重跑 apply。"
            : "state 仍有效且 preparing 保留；修正後重跑 apply 會續行 finalization。"
        }`,
        500,
        undefined,
        {
          applied: !stateRemoved,
          rolled_back: false,
          rollback_failed: true,
          failures: rollbackFailures,
          state_removed: stateRemoved,
          resumable: !stateRemoved,
          original_error: message,
          original_code: originalCode,
          inserted_rows: insertedRows,
        },
      );
    }
    throw new BotCutoverError(
      "CUTOVER_FINALIZATION_FAILED",
      `cutover finalization 失敗，已完整撤銷 state／audit（applied=false；preparing 保留，修正後可重跑 apply）：${message}`,
      500,
      undefined,
      {
        applied: false,
        rolled_back: true,
        rollback_failed: false,
        state_removed: true,
        resumable: true,
        original_error: message,
        original_code: originalCode,
        inserted_rows_removed: insertedRows,
      },
    );
  }
  return { state, backup, drain, audit_file: auditFile };
}

/**
 * Phase 2C v3：中斷 finalization 的可重入續行（state 已寫入且 preparing epoch 相同）。
 * 冪等：audit.jsonl 已有同 cutover_id/epoch 的 cutover_applied 就不重複 append；
 * per-tenant audit 已有相同 action+detail_json 就略過；最後清 preparing。
 * 失敗時保留 state 與 preparing（applied=true、resumable=true），下次 apply 可再續行。
 */
function resumeBotCutoverFinalization(
  state: BotCutoverState,
  params: {
    registryDir: string;
    tenantsRoot: string;
    configPath?: string;
    confirm: boolean;
    operator?: string | null;
    now?: string;
    pendingLegacyProposals?: number;
    drain?: boolean;
    fault?: (stage: BotCutoverApplyFaultStage) => void;
  },
  tenantsRoot: string,
): BotCutoverApplyResult {
  const backupDir = path.join(tenantsRoot, state.backup_dir);
  let manifest: BotCutoverBackupManifest;
  try {
    manifest = verifyBotCutoverBackup(backupDir, state.manifest_sha256);
  } catch (error) {
    throw new BotCutoverError(
      "CUTOVER_FINALIZATION_FAILED",
      `中斷的 cutover finalization 無法驗證備份（fail closed）：${error instanceof Error ? error.message : String(error)}`,
      500,
      undefined,
      { applied: true, resumable: false, resumable_reason: "backup_verify_failed" },
    );
  }
  let auditSnapshot: BotCutoverAuditFileSnapshot;
  try {
    auditSnapshot = snapshotBotCutoverAuditFile(tenantsRoot);
  } catch (error) {
    throw new BotCutoverError(
      "CUTOVER_FINALIZATION_FAILED",
      `中斷的 cutover finalization 無法檢查 audit.jsonl：${error instanceof Error ? error.message : String(error)}`,
      500,
      undefined,
      { applied: true, resumable: true, original_error: error instanceof Error ? error.message : String(error) },
    );
  }
  const at = state.cutover_at;
  const insertedRows: TenantAuditInsertion[] = [];
  try {
    const auditCheck = auditFileHasCutoverEvent(
      tenantsRoot,
      "cutover_applied",
      state.cutover_id,
      state.cutover_epoch,
    );
    if (auditCheck.mismatch) {
      throw new BotCutoverError("CUTOVER_FINALIZATION_FAILED", auditCheck.mismatch, 500);
    }
    if (!auditCheck.exists) {
      appendBotCutoverAudit(tenantsRoot, {
        event: "cutover_applied",
        at,
        cutover_id: state.cutover_id,
        cutover_epoch: state.cutover_epoch,
        operator: state.operator,
        detail: {
          tenants: state.tenants,
          backup_dir: state.backup_dir,
          manifest_sha256: state.manifest_sha256,
          drained_jobs: 0,
          decisions: state.decisions,
          resumed: true,
        },
      });
    }
    writeTenantAuditIncremental({
      tenantsRoot,
      tenants: state.tenants,
      action: "bot_cutover_applied",
      at,
      detail: {
        cutover_id: state.cutover_id,
        cutover_epoch: state.cutover_epoch,
        backup_dir: state.backup_dir,
        manifest_sha256: state.manifest_sha256,
        drained_jobs: 0,
      },
      idempotent: true,
      onInserted: (entry) => {
        insertedRows.push(entry);
      },
    });
    params.fault?.("before_preparing_clear");
    clearBotCutoverPreparing(tenantsRoot);
  } catch (error) {
    const failures: string[] = [];
    failures.push(...deleteTenantAuditRowsStrict(tenantsRoot, insertedRows));
    const auditRestoreError = restoreBotCutoverAuditFile(auditSnapshot);
    if (auditRestoreError) failures.push(`audit_file_restore: ${auditRestoreError}`);
    const message = error instanceof Error ? error.message : String(error);
    throw new BotCutoverError(
      failures.length > 0 ? "CUTOVER_FINALIZATION_ROLLBACK_FAILED" : "CUTOVER_FINALIZATION_FAILED",
      `cutover 已套用（state 有效）但 finalization 仍未完成：${message}${
        failures.length > 0 ? `；rollback 不完整：${failures.join("；")}` : ""
      }；修正後重跑 apply 會續行 finalization。`,
      500,
      undefined,
      {
        applied: true,
        rolled_back: failures.length === 0,
        rollback_failed: failures.length > 0,
        state_removed: false,
        resumable: true,
        failures,
        original_error: message,
        inserted_rows: insertedRows,
      },
    );
  }
  const backup: BotCutoverBackupResult = {
    cutover_id: state.cutover_id,
    backup_dir: backupDir,
    backup_dir_rel: state.backup_dir,
    manifest_path: path.join(backupDir, "manifest.json"),
    manifest_sha256: state.manifest_sha256,
    manifest,
  };
  return {
    state,
    backup,
    drain: { drained_at: at, total: 0, jobs: [], aborted_controllers: 0 },
    audit_file: botCutoverAuditPath(tenantsRoot),
  };
}

// ── reverse（顯式、可稽核、一次性；divergence fail closed）─────────────────

function applyFileAtomic(filePath: string, content: Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function destinationForBackupRel(
  rel: string,
  registryDir: string,
  tenantsRoot: string,
): { dest: string; root: string } {
  assertSafeBackupRel(rel, "backup rel");
  if (rel.startsWith("registry/")) {
    const dest = path.join(registryDir, rel.slice("registry/".length));
    if (!realInside(registryDir, path.dirname(dest))) {
      throw new BotCutoverError("BACKUP_VERIFY_FAILED", `還原路徑逃出 registryDir：${rel}`, 409);
    }
    return { dest, root: registryDir };
  }
  const dest = path.join(tenantsRoot, rel.slice("tenants/".length));
  if (!realInside(tenantsRoot, path.dirname(dest))) {
    throw new BotCutoverError("BACKUP_VERIFY_FAILED", `還原路徑逃出 tenantsRoot：${rel}`, 409);
  }
  return { dest, root: tenantsRoot };
}

function listTenantAuthorityScanRoots(registryDir: string, tenantsRoot: string): string[] {
  const dirs = [path.join(registryDir, "roles"), path.join(registryDir, "bots")];
  for (const tenant of listCutoverTenants(tenantsRoot)) {
    const tenantDir = path.join(tenantsRoot, tenant);
    dirs.push(path.join(tenantDir, "overrides", "roles"), path.join(tenantDir, "overrides", "bots"));
  }
  return dirs;
}

/**
 * 反向遷移分歧 inventory：比較目前 authority 檔案與 backup manifest。
 * 任何 cutover 後新增／修改／移除的 authority 檔（含新 tenant）都會被列出。
 */
export function collectBotCutoverReverseDivergence(params: {
  registryDir: string;
  tenantsRoot: string;
  manifest: BotCutoverBackupManifest;
  backupDir: string;
}): BotCutoverReverseDivergence {
  const registryDir = path.resolve(params.registryDir);
  const tenantsRoot = path.resolve(params.tenantsRoot);
  const manifestByRel = new Map(params.manifest.files.map((f) => [f.rel, f]));
  const current: Array<{ rel: string; abs: string }> = [];
  const scanCurrent = (dir: string, relPrefix: string, predicate: (rel: string) => boolean): void => {
    if (!fs.existsSync(dir)) return;
    const walk = (d: string, relDir: string): void => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        const abs = path.join(d, entry.name);
        const rel = `${relPrefix}/${relDir ? `${relDir}/` : ""}${entry.name}`;
        const stat = fs.lstatSync(abs);
        if (stat.isSymbolicLink()) {
          // P1-2 v2：divergence 走訪遇到 symlink 必須 fail closed（不可略過）。
          throw new BotCutoverError(
            "REVERSE_DIVERGENCE_SYMLINK",
            `反向遷移分歧檢查遇到 symlink（fail closed）：${rel}`,
            409,
          );
        }
        if (stat.isDirectory()) walk(abs, relDir ? `${relDir}/${entry.name}` : entry.name);
        else if (stat.isFile() && predicate(rel)) current.push({ rel, abs });
      }
    };
    walk(dir, "");
  };
  scanCurrent(path.join(registryDir, "roles"), "registry/roles", () => true);
  scanCurrent(path.join(registryDir, "bots"), "registry/bots", (rel) => rel.endsWith("/bot.yaml"));
  for (const tenant of listCutoverTenants(tenantsRoot)) {
    const tenantDir = path.join(tenantsRoot, tenant);
    const tenantYaml = path.join(tenantDir, "tenant.yaml");
    if (fs.existsSync(tenantYaml)) {
      const tyStat = fs.lstatSync(tenantYaml);
      if (tyStat.isSymbolicLink()) {
        throw new BotCutoverError(
          "REVERSE_DIVERGENCE_SYMLINK",
          `反向遷移分歧檢查遇到 symlink（fail closed）：tenants/${tenant}/tenant.yaml`,
          409,
        );
      }
      if (tyStat.isFile()) {
        current.push({ rel: `tenants/${tenant}/tenant.yaml`, abs: tenantYaml });
      }
    }
    scanCurrent(path.join(tenantDir, "overrides", "roles"), `tenants/${tenant}/overrides/roles`, () => true);
    scanCurrent(path.join(tenantDir, "overrides", "bots"), `tenants/${tenant}/overrides/bots`, () => true);
  }
  const changed: string[] = [];
  const removed: string[] = [];
  const newFiles: string[] = [];
  const seen = new Set<string>();
  for (const file of current) {
    seen.add(file.rel);
    const backupEntry = manifestByRel.get(file.rel);
    if (!backupEntry) {
      newFiles.push(file.rel);
      continue;
    }
    const content = fs.readFileSync(file.abs);
    const sha = crypto.createHash("sha256").update(content).digest("hex");
    if (sha !== backupEntry.sha256) changed.push(file.rel);
  }
  for (const file of params.manifest.files) {
    if (!seen.has(file.rel)) removed.push(file.rel);
  }
  const manifestTenants = new Set(params.manifest.tenants);
  const newTenants = listCutoverTenants(tenantsRoot).filter((t) => !manifestTenants.has(t));
  return {
    changed: changed.sort(),
    removed: removed.sort(),
    new_files: newFiles.sort(),
    new_tenants: newTenants,
    migrated_new_custom_roles: [],
  };
}

/**
 * discard 模式：把 cutover 後新建的 custom role（bot store 有 binding、role profile 無 model_binding）
 * 遷移回舊權威（寫入 role profile model_binding），讓 pre-cutover 後可用。
 */
function migrateNewCustomRolesForReverse(params: {
  registryDir: string;
  tenantsRoot: string;
  divergence: BotCutoverReverseDivergence;
  manifest: BotCutoverBackupManifest;
  /** 呼叫端提供：先 snapshot 原檔再寫入（納入同一補償交易）。 */
  writeProfile: (profileFile: string, content: string) => void;
}): string[] {
  const migrated: string[] = [];
  const manifestRels = new Set(params.manifest.files.map((f) => f.rel));
  for (const rel of params.divergence.new_files) {
    if (!rel.endsWith("/bot.override.yaml") || !rel.includes("/overrides/bots/")) continue;
    if (manifestRels.has(rel)) continue;
    const abs = path.join(params.tenantsRoot, rel.slice("tenants/".length));
    const tenant = rel.split("/")[1]!;
    const tenantDir = path.join(params.tenantsRoot, tenant);
    const override = (() => {
      try {
        const parsed = parseYaml(fs.readFileSync(abs, "utf8"));
        return isRecord(parsed) ? parsed : null;
      } catch {
        return null;
      }
    })();
    if (!override) continue;
    const binding = normalizeModelBinding(override.model_binding);
    if (!binding) continue;
    // 由 override 路徑反推 bot_id（safe_dir）；只有 role:<ref> 且 role profile 存在才遷移。
    const safeDir = rel.split("/")[4]!;
    let botId: string | null = null;
    try {
      botId = botIdFromSafeDirLocal(safeDir);
    } catch {
      botId = null;
    }
    if (!botId || !botId.startsWith("role:")) continue;
    const roleRef = botId.slice("role:".length);
    const profileFile = path.join(tenantDir, "overrides", "roles", roleRef, "profile.yaml");
    if (!fs.existsSync(profileFile)) continue;
    const profileRel = `tenants/${tenant}/overrides/roles/${roleRef}/profile.yaml`;
    if (manifestRels.has(profileRel)) continue; // 只有新 custom role 才遷移
    try {
      const parsed = parseYaml(fs.readFileSync(profileFile, "utf8"));
      if (!isRecord(parsed)) continue;
      if (parsed.model_binding !== undefined && parsed.model_binding !== null) continue;
      const next = { ...parsed, model_binding: binding };
      params.writeProfile(
        profileFile,
        `# 由 cutover 後 bot store 遷移回的 model_binding（reverse discard 模式）\n${stringifyYaml(next)}`,
      );
      migrated.push(botId);
    } catch {
      // 遷移失敗：由呼叫端視為 divergence 仍未處理（拋錯）
      throw new BotCutoverError(
        "REVERSE_DIVERGED",
        `無法遷移 cutover 後新建 custom role ${botId} 的 model_binding 回 role profile（fail closed）。`,
        409,
      );
    }
  }
  return migrated.sort();
}

function botIdFromSafeDirLocal(safeDir: string): string | null {
  if (!safeDir.startsWith("sd_")) return null;
  try {
    const decoded = Buffer.from(safeDir.slice(3), "base64url").toString("utf8");
    return decoded || null;
  } catch {
    return null;
  }
}

function assertNoInFlightPaidJobsForReverse(tenantsRoot: string): InFlightJobRef[] {
  const found: InFlightJobRef[] = [];
  const scanFailures: string[] = [];
  for (const tenant of listCutoverTenants(tenantsRoot)) {
    const tenantDir = path.join(tenantsRoot, tenant);
    const result = scanAssetJobStatuses(tenantDir, BOT_CUTOVER_REVERSE_BLOCKING_JOB_STATUSES);
    if (!result.ok) {
      scanFailures.push(`${tenant}: ${result.error}`);
      continue;
    }
    for (const job of result.jobs) {
      found.push({ tenant, job_id: job.job_id, status: job.status, operation: job.operation });
    }
  }
  if (scanFailures.length > 0) {
    throw new BotCutoverError(
      "REVERSE_BLOCKED_JOB_SCAN_FAILED",
      `反向遷移被阻擋：無法確認 in-flight 付費 job（fail closed）：${scanFailures.join("；")}`,
      409,
      scanFailures.map((message) => ({ code: "ASSET_JOB_SCAN_FAILED", message })),
    );
  }
  return found;
}

/**
 * 反向遷移（bot store → 舊 role YAML／assistant_model；proposal §12.2 / H8）。
 * - 必須 confirm=true；state 必須合法（損壞 → BOT_CUTOVER_STATE_INVALID）。
 * - 順序：寫 reversing marker（先停寫所有寫入面與付費副作用）→ 重掃 in-flight 付費 job → 分歧 inventory
 *   （預設 REVERSE_DIVERGED fail closed；需 discardCutoverChanges=true 才會還原並遷移新建 custom role）→
 *   驗備份（strict）→ 預驗所有還原路徑 → snapshot → 還原＋驗 sha（失敗 rollback）→ 還原 assistant_model →
 *   journal/稽核（audit 失敗時 state 保留，可重試）→ 移除 state/reversing →（discard 模式）重跑 seed 驗證。
 */
function reverseBotCutoverInner(params: {
  registryDir: string;
  tenantsRoot: string;
  configPath?: string;
  confirm: boolean;
  operator?: string | null;
  now?: string;
  backupDir?: string;
  /** 明確接受 cutover 後的分歧變更（還原備份；新 custom role 遷移回 role profile）。預設 false → REVERSE_DIVERGED。 */
  discardCutoverChanges?: boolean;
  /** 測試故障注入：還原檔案寫入 mid-failure。 */
  fault?: (stage: "after_migration" | "after_write" | "after_delete_new" | "after_assistant_model" | "after_audit" | "before_state_remove" | "after_state_remove" | "after_post_seed") => void;
}): BotCutoverReverseResult {
  if (params.confirm !== true) {
    throw new BotCutoverError(
      "REVERSE_CONFIRM_REQUIRED",
      "反向遷移必須明確 confirm=true；不得自動回滾或以 flag off 偷回舊模型。",
      400,
    );
  }
  const tenantsRoot = path.resolve(params.tenantsRoot);
  const registryDir = path.resolve(params.registryDir);
  const at = nowIso(params.now);
  assertBotAuthorityStateUsable(tenantsRoot);
  const read = readBotCutoverState(tenantsRoot);
  if (!read.active) {
    throw new BotCutoverError("CUTOVER_NOT_ACTIVE", "目前不是 cutover 狀態，無可反向遷移。", 409);
  }
  if (!read.valid || !read.state) {
    throw new BotCutoverError(
      "BOT_CUTOVER_STATE_INVALID",
      `cutover state 損壞，需人工處理：${read.error ?? "unknown"}`,
      409,
    );
  }
  const state = read.state;
  // 1) 先停寫（reversing marker 必須先寫；所有寫入面／付費 job 立即拒絕）
  const reversing = writeBotCutoverReversing(tenantsRoot, {
    cutover_id: state.cutover_id,
    operator: params.operator ?? null,
    now: at,
  });
  void reversing;
  const journalPath = path.join(botCutoverDir(tenantsRoot), "reverse-journal.json");
  const writeJournal = (phase: string, extra: Record<string, unknown> = {}): void => {
    try {
      writeSecureFileAtomic(
        journalPath,
        `${JSON.stringify(
          { cutover_id: state.cutover_id, started_at: at, operator: params.operator ?? null, phase, ...extra },
          null,
          2,
        )}\n`,
      );
    } catch {
      // journal 是輔助；主要 gate 是 reversing marker + state
    }
  };
  writeJournal("started");
  const abortReversing = (): void => {
    try {
      clearBotCutoverReversing(tenantsRoot);
      fs.rmSync(journalPath, { force: true });
    } catch {
      // ignore
    }
  };
  // 2) 重掃 in-flight（寫 reversing 之後再掃，關閉 check→marker 之間的競態窗口）
  const blocking = assertNoInFlightPaidJobsForReverse(tenantsRoot);
  if (blocking.length > 0) {
    abortReversing();
    throw new BotCutoverError(
      "REVERSE_BLOCKED_IN_FLIGHT_JOBS",
      `反向遷移被阻擋：仍有 ${blocking.length} 個 in-flight／待對帳付費 job（${blocking
        .map((j) => `${j.tenant}:${j.job_id}:${j.status}`)
        .join(", ")}）；請先完成對帳／取消。`,
      409,
    );
  }
  // 3) 驗備份（strict）+ 分歧 inventory
  const backupDir = path.resolve(params.backupDir ?? path.join(tenantsRoot, state.backup_dir));
  if (!realInside(path.join(tenantsRoot, ".bot-cutover", "backups"), backupDir) && !params.backupDir) {
    throw new BotCutoverError("BACKUP_VERIFY_FAILED", "state.backup_dir 不在 backups 目錄內", 409);
  }
  let manifest: BotCutoverBackupManifest;
  try {
    manifest = verifyBotCutoverBackup(backupDir, state.manifest_sha256);
  } catch (error) {
    abortReversing();
    if (error instanceof BotCutoverError) throw error;
    throw new BotCutoverError("BACKUP_VERIFY_FAILED", "備份驗證失敗", 409);
  }
  // 4) 還原前完整預驗：所有 manifest 檔路徑＋目的地 containment／symlink 拒絕
  const restorePlan: Array<{
    rel: string;
    src: string;
    dest: string;
    sha256: string;
    before: { existed: boolean; content: Buffer | null };
  }> = [];
  for (const file of manifest.files) {
    const src = path.join(backupDir, "files", file.rel);
    const { dest } = destinationForBackupRel(file.rel, registryDir, tenantsRoot);
    const destStat = (() => {
      try {
        return fs.lstatSync(dest);
      } catch {
        return null;
      }
    })();
    if (destStat?.isSymbolicLink()) {
      abortReversing();
      throw new BotCutoverError("REVERSE_PATH_UNSAFE", `還原目的地是 symlink（拒絕）：${file.rel}`, 409);
    }
    if (destStat && !destStat.isFile()) {
      abortReversing();
      throw new BotCutoverError("REVERSE_PATH_UNSAFE", `還原目的地不是正規檔案：${file.rel}`, 409);
    }
    restorePlan.push({
      rel: file.rel,
      src,
      dest,
      sha256: file.sha256,
      before: destStat ? { existed: true, content: fs.readFileSync(dest) } : { existed: false, content: null },
    });
  }
  let divergence: BotCutoverReverseDivergence;
  try {
    divergence = collectBotCutoverReverseDivergence({ registryDir, tenantsRoot, manifest, backupDir });
  } catch (error) {
    // 分歧檢查失敗（含 symlink fail closed／I/O）→ 解除 reversing，維持原本 cutover 可運作。
    abortReversing();
    if (error instanceof BotCutoverError) throw error;
    throw new BotCutoverError(
      "REVERSE_FAILED",
      `反向遷移分歧檢查失敗：${error instanceof Error ? error.message : String(error)}`,
      500,
    );
  }
  const hasDivergence =
    divergence.changed.length > 0 ||
    divergence.removed.length > 0 ||
    divergence.new_files.length > 0 ||
    divergence.new_tenants.length > 0;
  if (hasDivergence && params.discardCutoverChanges !== true) {
    abortReversing();
    throw new BotCutoverError(
      "REVERSE_DIVERGED",
      "反向遷移被阻擋：cutover 後 authority 檔案已分歧（changed／new／removed）；預設 fail closed，不得默默覆蓋。請先匯出並人工處理，或明確以 discardCutoverChanges=true 還原備份（新 custom role 會遷移回 role profile）。",
      409,
      undefined,
      {
        changed: divergence.changed,
        removed: divergence.removed,
        new_files: divergence.new_files,
        new_tenants: divergence.new_tenants,
      },
    );
  }
  writeJournal("divergence_checked", { discard: params.discardCutoverChanges === true, divergence });
  // 5) 單一可恢復交易：所有 mutation（custom role migration、manifest restore、new-file delete、
  //    assistant_model config restore、audit、state remove）都先 snapshot 並 push undo；任何一步失敗全部還原。
  const migrated: string[] = [];
  type UndoEntry = { label: string; revert: () => void };
  const undoStack: UndoEntry[] = [];
  const captureUndo = (file: string, label: string): void => {
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw new BotCutoverError(
          "REVERSE_FAILED",
          `無法讀取還原前檔案狀態（${label}）：${error instanceof Error ? error.message : String(error)}`,
          500,
        );
      }
      stat = null;
    }
    if (stat?.isSymbolicLink()) {
      throw new BotCutoverError("REVERSE_PATH_UNSAFE", `還原交易遇到 symlink（拒絕）：${label}`, 409);
    }
    if (stat && !stat.isFile()) {
      throw new BotCutoverError("REVERSE_PATH_UNSAFE", `還原交易遇到非正規檔案：${label}`, 409);
    }
    const before = stat ? fs.readFileSync(file) : null;
    undoStack.push({
      label,
      revert: () => {
        if (before === null) {
          if (fs.existsSync(file)) fs.rmSync(file, { force: true });
          if (fs.existsSync(file)) throw new Error(`rollback 無法移除 ${label}`);
        } else {
          applyFileAtomic(file, before);
          const after = fs.readFileSync(file);
          if (!after.equals(before)) throw new Error(`rollback 內容不符 ${label}`);
        }
      },
    });
  };
  const configFile = resolveCatalogConfigPath(params.configPath);
  const configStat = (() => {
    try {
      return fs.lstatSync(configFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      abortReversing();
      throw new BotCutoverError(
        "BACKUP_CONFIG_INVALID",
        `無法讀取 config（reverse restore）：${error instanceof Error ? error.message : String(error)}`,
        409,
      );
    }
  })();
  if (configStat?.isSymbolicLink() || (configStat && !configStat.isFile())) {
    abortReversing();
    throw new BotCutoverError("BACKUP_CONFIG_INVALID", "config 不是正規檔案（symlink／非檔案）", 409);
  }
  const configBefore = configStat ? fs.readFileSync(configFile) : null;
  let configUndoPushed = false;
  const ensureConfigUndo = (): void => {
    if (configUndoPushed) return;
    configUndoPushed = true;
    undoStack.push({
      label: "assistant_model_config",
      revert: () => {
        if (configBefore === null) {
          if (fs.existsSync(configFile)) fs.rmSync(configFile, { force: true });
        } else {
          applyFileAtomic(configFile, configBefore);
          const after = fs.readFileSync(configFile);
          if (!after.equals(configBefore)) throw new Error("rollback config 內容不符");
        }
      },
    });
  };
  const auditFilePath = botCutoverAuditPath(tenantsRoot);
  const snapshotAuditForUndo = (): void => {
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(auditFilePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw new BotCutoverError("CUTOVER_AUDIT_FAILED", "audit.jsonl 無法讀取", 500);
      }
      stat = null;
    }
    if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
      throw new BotCutoverError("CUTOVER_AUDIT_FAILED", "audit.jsonl 不是正規檔案", 500);
    }
    const before = stat ? fs.readFileSync(auditFilePath) : null;
    undoStack.push({
      label: "cutover_audit_file",
      revert: () => {
        if (before === null) fs.rmSync(auditFilePath, { force: true });
        else applyFileAtomic(auditFilePath, before);
      },
    });
  };

  let restoredFiles = 0;
  const written: typeof restorePlan = [];
  let assistantModelRestored: ModelBinding | null = null;
  let auditFile = "";
  try {
    // 5a) discard：遷移 cutover 後新建的 custom role（每次寫入先 snapshot → undo）
    if (hasDivergence && params.discardCutoverChanges === true) {
      migrated.push(
        ...migrateNewCustomRolesForReverse({
          registryDir,
          tenantsRoot,
          divergence,
          manifest,
          writeProfile: (profileFile, content) => {
            captureUndo(profileFile, `migrate:${path.relative(tenantsRoot, profileFile)}`);
            writeSecureFileAtomic(profileFile, content);
          },
        }),
      );
      params.fault?.("after_migration");
    }
    // 5b) manifest restore（先驗備份 hash；每個檔寫前 push undo）
    for (const item of restorePlan) {
      const content = fs.readFileSync(item.src);
      const sha = crypto.createHash("sha256").update(content).digest("hex");
      if (sha !== item.sha256) {
        throw new BotCutoverError("BACKUP_VERIFY_FAILED", `備份檔案 hash 不符：${item.rel}`, 409);
      }
      undoStack.push({
        label: `restore:${item.rel}`,
        revert: () => {
          if (item.before.existed && item.before.content) {
            applyFileAtomic(item.dest, item.before.content);
            if (!fs.readFileSync(item.dest).equals(item.before.content)) {
              throw new Error(`rollback 內容不符 restore:${item.rel}`);
            }
          } else {
            fs.rmSync(item.dest, { force: true });
          }
        },
      });
      applyFileAtomic(item.dest, content);
      written.push(item);
      restoredFiles += 1;
      params.fault?.("after_write");
    }
    for (const item of written) {
      const actual = crypto.createHash("sha256").update(fs.readFileSync(item.dest)).digest("hex");
      if (actual !== item.sha256) {
        throw new BotCutoverError("REVERSE_VERIFY_FAILED", `恢復後檔案 hash 不符：${item.rel}`, 500);
      }
    }
    params.fault?.("before_state_remove");
    // 5c) 移除不在備份中的 pre-cutover derived bot override（含新 custom role 的 bot-only binding →
    //     已遷移進 role profile；pre-cutover 投影由 seed 重建）。刪前 snapshot → undo）。
    if (hasDivergence && params.discardCutoverChanges === true) {
      const manifestRels = new Set(manifest.files.map((f) => f.rel));
      for (const rel of divergence.new_files) {
        if (manifestRels.has(rel)) continue;
        if (!rel.includes("/overrides/bots/")) continue;
        const abs = path.join(tenantsRoot, rel.slice("tenants/".length));
        captureUndo(abs, `delete-new:${rel}`);
        fs.rmSync(abs, { force: true });
        params.fault?.("after_delete_new");
      }
    }
    // 5d) 還原 assistant_model（與 backup 同一 config resolver；snapshot → undo 納入同一交易）
    if (manifest.assistant_model) {
      ensureConfigUndo();
      updateModelSlots(
        {
          assistant_model: {
            provider: manifest.assistant_model.provider,
            model: manifest.assistant_model.model,
            ...(manifest.assistant_model.thinking ? { thinking: manifest.assistant_model.thinking } : {}),
            ...(manifest.assistant_model.max_tokens !== undefined
              ? { max_tokens: manifest.assistant_model.max_tokens }
              : {}),
          },
        },
        { configPath: configFile },
      );
      const afterConfig = parseYaml(fs.readFileSync(configFile, "utf8")) as unknown;
      const restoredBinding = isRecord(afterConfig) ? normalizeModelBinding(afterConfig.assistant_model) : null;
      if (
        !restoredBinding ||
        restoredBinding.provider !== manifest.assistant_model.provider ||
        restoredBinding.model !== manifest.assistant_model.model
      ) {
        throw new BotCutoverError("REVERSE_VERIFY_FAILED", "assistant_model 還原驗證失敗", 500);
      }
      assistantModelRestored = manifest.assistant_model;
      params.fault?.("after_assistant_model");
    }
    // 5e) 稽核（失敗 → 整筆交易 rollback；audit 檔案本身也 undo）
    snapshotAuditForUndo();
    const auditDetail = {
      restored_files: restoredFiles,
      assistant_model_restored: assistantModelRestored,
      backup_dir: state.backup_dir,
      manifest_sha256: state.manifest_sha256,
      divergence: { ...divergence, migrated_new_custom_roles: migrated },
    };
    auditFile = appendBotCutoverAudit(tenantsRoot, {
      event: "cutover_reversed",
      at,
      cutover_id: state.cutover_id,
      cutover_epoch: state.cutover_epoch,
      operator: params.operator ?? null,
      detail: auditDetail,
    });
    // P1 v3：每成功插入一筆 tenant audit，立即（在下一次 mutation 前）以實際 row id 註冊 undo；
    // 第二個 tenant 插入失敗時，第一個 tenant 的 row 一定在 undo stack 中可被精確刪除。
    writeTenantAuditIncremental({
      tenantsRoot,
      tenants: state.tenants,
      action: "bot_cutover_reversed",
      at,
      detail: {
        cutover_id: state.cutover_id,
        restored_files: restoredFiles,
        assistant_model_restored: assistantModelRestored,
        operator: params.operator ?? null,
        migrated_new_custom_roles: migrated,
      },
      onInserted: (entry) => {
        undoStack.push({
          label: `tenant_bot_audit_log:${entry.tenant}:${entry.row_id}`,
          revert: () => {
            const failures = deleteTenantAuditRowsStrict(tenantsRoot, [entry]);
            if (failures.length > 0) throw new Error(failures.join("；"));
          },
        });
      },
    });
    params.fault?.("after_audit");
    // 5f) 移除 cutover state + reversing marker（commit point）；state 先 snapshot 供 rollback。
    const statePath = botCutoverStatePath(tenantsRoot);
    const stateRaw = fs.readFileSync(statePath);
    undoStack.push({
      label: "cutover-state",
      revert: () => {
        writeSecureFileAtomic(statePath, stateRaw);
      },
    });
    fs.rmSync(statePath, { force: true });
    clearBotCutoverReversing(tenantsRoot);
    params.fault?.("after_state_remove");
  } catch (error) {
    // 完整 rollback（reverse undo 順序）：restore 過的檔、migration、刪除的新檔、config、audit、state。
    const failedLabels: string[] = [];
    for (const entry of [...undoStack].reverse()) {
      try {
        entry.revert();
      } catch {
        failedLabels.push(entry.label);
      }
    }
    if (failedLabels.length > 0) {
      writeJournal("rollback_failed", {
        error: error instanceof Error ? error.message : String(error),
        failed: failedLabels,
      });
      throw new BotCutoverError(
        "REVERSE_ROLLBACK_FAILED",
        `反向遷移失敗且 rollback 不完整（cutover state 與 reversing marker 保留，fail closed）：failed=${failedLabels.join(", ")}`,
        500,
        undefined,
        { rollback_failed: true, failed: failedLabels },
      );
    }
    writeJournal("rolled_back", { error: error instanceof Error ? error.message : String(error) });
    try {
      clearBotCutoverReversing(tenantsRoot);
    } catch {
      // ignore（rollback 已完整；reversing marker 清不掉則維持 frozen 也安全）
    }
    throw error instanceof BotCutoverError
      ? error
      : new BotCutoverError(
          "REVERSE_FAILED",
          `反向遷移失敗（已完整 rollback 回還原前；cutover state 保留）：${error instanceof Error ? error.message : String(error)}`,
          500,
        );
  }
  // 10) discard 模式：re-run projection seed（pre-cutover）讓新 custom role／override／新 tenant 可用。
  //     P1-2 v2：post-seed 未驗證成功 → 必須 throw（CLI/API ok:false），不得回成功。
  let postSeed: { verified: boolean; mismatches: string[] } | null = null;
  if (hasDivergence && params.discardCutoverChanges === true) {
    try {
      const seed = runBotProjectionSeed({
        registryDir,
        tenantsRoot,
        ...(params.configPath ? { configPath: params.configPath } : {}),
      });
      params.fault?.("after_post_seed");
      postSeed = { verified: seed.verified, mismatches: seed.mismatches };
    } catch (error) {
      postSeed = {
        verified: false,
        mismatches: [error instanceof Error ? error.message : String(error)],
      };
    }
    if (!postSeed.verified) {
      try {
        appendBotCutoverAudit(tenantsRoot, {
          event: "cutover_reverse_post_seed_failed",
          at: nowIso(),
          cutover_id: state.cutover_id,
          detail: { mismatches: postSeed.mismatches },
        });
      } catch {
        // ignore
      }
      throw new BotCutoverError(
        "REVERSE_POST_SEED_FAILED",
        `反向遷移已還原舊權威並移除 cutover state，但 pre-cutover projection seed 未通過（不得視為成功）；請修正後手動重跑 runBotProjectionSeed。mismatches：${postSeed.mismatches.join("；")}`,
        500,
        undefined,
        { cutover_id: state.cutover_id, post_reverse_seed: postSeed },
      );
    }
  }
  try {
    fs.rmSync(journalPath, { force: true });
  } catch {
    // ignore
  }
  return {
    reversed_at: at,
    cutover_id: state.cutover_id,
    restored_files: restoredFiles,
    removed_state: true,
    assistant_model_restored: assistantModelRestored,
    audit_file: auditFile,
    divergence: { ...divergence, migrated_new_custom_roles: migrated },
    post_reverse_seed: postSeed,
  };

}


// ── deployment-level 跨 process 序列化 wrappers（P0-1 v2）────────────────────

/**
 * 備份（可單獨 CLI 執行，也可由 apply 內呼叫；同 process 可重入）。
 */
export function createBotCutoverBackup(params: BotCutoverBackupOptions): BotCutoverBackupResult {
  const tenantsRoot = path.resolve(params.tenantsRoot);
  return withDeploymentLock(tenantsRoot, () => createBotCutoverBackupInner(params), { waitMs: 30_000 });
}

export function cutoffLegacyProposalsForCutover(params: {
  tenantsRoot: string;
  operator?: string | null;
  now?: string;
}): BotCutoverCutoffResult {
  const tenantsRoot = path.resolve(params.tenantsRoot);
  return withDeploymentLock(tenantsRoot, () => cutoffLegacyProposalsForCutoverInner(params), { waitMs: 30_000 });
}

export function drainBotCutoverInFlightJobs(params: {
  tenantsRoot: string;
  now?: string;
  operator?: string | null;
  ensurePreparing?: boolean;
}): BotCutoverDrainResult {
  const tenantsRoot = path.resolve(params.tenantsRoot);
  return withDeploymentLock(tenantsRoot, () => drainBotCutoverInFlightJobsInner(params), { waitMs: 30_000 });
}

export function applyBotCutover(params: {
  registryDir: string;
  tenantsRoot: string;
  configPath?: string;
  confirm: boolean;
  operator?: string | null;
  now?: string;
  pendingLegacyProposals?: number;
  drain?: boolean;
  fault?: (stage: BotCutoverApplyFaultStage) => void;
}): BotCutoverApplyResult {
  const tenantsRoot = path.resolve(params.tenantsRoot);
  if (params.confirm !== true) {
    // 拒絕前不得建立任何目錄／鎖（零副作用）
    return applyBotCutoverInner(params);
  }
  // 整個 apply（precheck → drain → backup → 最終 recheck → state CAS → audit）在同一 deployment lock 內序列化；
  // 兩個真正 process 同時 apply：只有一個成功，另一個依序看到 active state → CUTOVER_ALREADY_ACTIVE。
  return withDeploymentLock(tenantsRoot, () => applyBotCutoverInner(params), { waitMs: 60_000 });
}

export function reverseBotCutover(params: {
  registryDir: string;
  tenantsRoot: string;
  configPath?: string;
  confirm: boolean;
  operator?: string | null;
  now?: string;
  backupDir?: string;
  discardCutoverChanges?: boolean;
  fault?: (stage: "after_migration" | "after_write" | "after_delete_new" | "after_assistant_model" | "after_audit" | "before_state_remove" | "after_state_remove" | "after_post_seed") => void;
}): BotCutoverReverseResult {
  const tenantsRoot = path.resolve(params.tenantsRoot);
  if (params.confirm !== true) {
    return reverseBotCutoverInner(params);
  }
  return withDeploymentLock(tenantsRoot, () => reverseBotCutoverInner(params), { waitMs: 60_000 });
}
