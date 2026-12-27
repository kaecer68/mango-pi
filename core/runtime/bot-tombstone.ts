/**
 * Custom bot tombstone（proposal §3.2 / §3.3 invariant 2 / §12.9）。
 *
 * 自訂角色刪除後，bot 進入 `status=deleted` tombstone：
 * - bot.override.yaml 移除；tenant bot 目錄留下 `bot.tombstone.json` marker。
 * - 最後一份 sanitized snapshot 寫入 tenant `bot_revisions`（含 role_ref、display_name、
 *   model_binding、capabilities、a2a、budget 等 canonical config）。
 * - loader 在 role profile 已不存在時，從 `bot_revisions` 的 deleted snapshot 重建 bot；
 *   任何執行入口（chat / router / headless / proposal / a2a）都會看到 status=deleted 並回
 *   BOT_UNAVAILABLE（detail BOT_DELETED），永不執行；歷史 conversation/task/proposal/audit/revision
 *   全部原樣保留，其他 bot 不受影響。
 * - 同一 slug 重新建立角色時清除 marker，重新成為 active bot。
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  BotA2AConfig,
  BotBudget,
  BotCapabilities,
  BotMergedConfig,
  BotPurpose,
  LoadedBot,
} from "../../shared/bot-types";
import type { ModelBinding } from "../../shared/types";
import { botIdSafeDir, ORCHESTRATOR_BOT_ID } from "./bot-id";
import {
  computeBotSectionDigests,
  computeDisplayDigest,
  computeEffectiveBotDigest,
} from "./bot-digest";
import { CatalogDb } from "../db/catalog-db";
import { insertBotAuditLog, recordLoadedBotRevision } from "../db/bot-db";

export const BOT_TOMBSTONE_FILENAME = "bot.tombstone.json";

export interface BotTombstoneMarker {
  schema_version: 1;
  bot_id: string;
  role_ref: string | null;
  status: "deleted";
  deleted_at: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function botTombstonePath(tenantDir: string, botId: string): string {
  return path.join(tenantDir, "overrides", "bots", botIdSafeDir(botId), BOT_TOMBSTONE_FILENAME);
}

export function tombstoneMarkerContent(params: {
  botId: string;
  roleRef: string | null;
  deletedAt?: string;
}): string {
  const marker: BotTombstoneMarker = {
    schema_version: 1,
    bot_id: params.botId,
    role_ref: params.roleRef,
    status: "deleted",
    deleted_at: params.deletedAt ?? new Date().toISOString(),
  };
  return `${JSON.stringify(marker, null, 2)}\n`;
}

export function readTombstoneMarker(tenantDir: string, botId: string): BotTombstoneMarker | null {
  let file: string;
  try {
    file = botTombstonePath(tenantDir, botId);
  } catch {
    return null;
  }
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!isRecord(parsed)) return null;
    if (parsed.schema_version !== 1) return null;
    if (parsed.bot_id !== botId) return null;
    if (parsed.status !== "deleted") return null;
    if (parsed.role_ref !== null && typeof parsed.role_ref !== "string") return null;
    if (typeof parsed.deleted_at !== "string") return null;
    return {
      schema_version: 1,
      bot_id: parsed.bot_id,
      role_ref: parsed.role_ref as string | null,
      status: "deleted",
      deleted_at: parsed.deleted_at,
    };
  } catch {
    return null;
  }
}

export function clearTombstoneMarker(tenantDir: string, botId: string): void {
  let file: string;
  try {
    file = botTombstonePath(tenantDir, botId);
  } catch {
    return;
  }
  if (fs.existsSync(file)) fs.rmSync(file, { force: true });
}

function cloneBinding(value: unknown): ModelBinding | null {
  if (!isRecord(value)) return null;
  if (typeof value.provider !== "string" || typeof value.model !== "string") return null;
  const out: ModelBinding = { provider: value.provider, model: value.model };
  if (typeof value.thinking === "string") out.thinking = value.thinking as ModelBinding["thinking"];
  if (typeof value.max_tokens === "number") out.max_tokens = value.max_tokens;
  return out;
}

function configFromSnapshot(raw: unknown): BotMergedConfig | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string") return null;
  if (raw.kind !== "role" && raw.kind !== "orchestrator" && raw.kind !== "workspace-assistant") return null;
  if (raw.status !== "active" && raw.status !== "disabled" && raw.status !== "deleted") return null;
  if (raw.role_ref !== null && typeof raw.role_ref !== "string") return null;
  if (!isStringArray(raw.profiles) || !isStringArray(raw.prompt_modules) || !isStringArray(raw.skills)) {
    return null;
  }
  if (!isRecord(raw.capabilities)) return null;
  if (!isStringArray(raw.capabilities.tools) || !isStringArray(raw.capabilities.proposal_kinds)) return null;
  if (!isRecord(raw.a2a) || !isRecord(raw.a2a.inbox) || !isRecord(raw.a2a.outbox)) return null;
  if (!isStringArray(raw.a2a.inbox.allow) || !isStringArray(raw.a2a.outbox.allow)) return null;
  if (typeof raw.a2a.inbox.max_hops !== "number") return null;
  if (raw.a2a.auto_reply !== false) return null;
  const rawPurpose = isRecord(raw.purpose_overrides) ? raw.purpose_overrides : {};
  const purpose_overrides: Partial<Record<BotPurpose, ModelBinding>> = {};
  for (const [purpose, binding] of Object.entries(rawPurpose)) {
    const cloned = cloneBinding(binding);
    if (cloned) purpose_overrides[purpose as BotPurpose] = cloned;
  }
  const budget: BotBudget = isRecord(raw.budget) ? { ...(raw.budget as BotBudget) } : {};
  const capabilities: BotCapabilities = {
    tools: [...raw.capabilities.tools],
    proposal_kinds: [...raw.capabilities.proposal_kinds],
  };
  const a2a: BotA2AConfig = {
    inbox: { allow: [...raw.a2a.inbox.allow], max_hops: raw.a2a.inbox.max_hops },
    outbox: { allow: [...raw.a2a.outbox.allow] },
    auto_reply: false,
  };
  return {
    id: raw.id,
    kind: raw.kind,
    role_ref: raw.role_ref as string | null,
    status: raw.status,
    model_binding: cloneBinding(raw.model_binding),
    purpose_overrides,
    profiles: [...raw.profiles],
    prompt_modules: [...raw.prompt_modules],
    skills: [...raw.skills],
    capabilities,
    a2a,
    budget,
  };
}

interface TombstoneRevisionRow {
  base_digest: string | null;
  override_digest: string | null;
  sanitized_snapshot_json: string;
}

function queryRevisionRows(tenantDir: string, botId: string): TombstoneRevisionRow[] {
  const dbFile = path.join(tenantDir, "assets", "catalog.db");
  if (!fs.existsSync(dbFile)) return [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    return db
      .prepare(
        `SELECT base_digest, override_digest, sanitized_snapshot_json
           FROM bot_revisions
          WHERE bot_id = ?
          ORDER BY first_seen_at DESC, rowid DESC`,
      )
      .all(botId) as unknown as TombstoneRevisionRow[];
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function loadedBotFromRevisionRow(
  tenantDir: string,
  botId: string,
  row: TombstoneRevisionRow,
): LoadedBot | null {
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(row.sanitized_snapshot_json);
  } catch {
    return null;
  }
  if (!isRecord(snapshot)) return null;
  if (snapshot.id !== botId) return null;
  if (typeof snapshot.display_name !== "string") return null;
  if (typeof snapshot.description !== "string") return null;
  if (typeof snapshot.bot_revision !== "number") return null;
  const config = configFromSnapshot(snapshot.config);
  if (!config || config.id !== botId) return null;
  const display_name = snapshot.display_name;
  const description = snapshot.description;
  return {
    id: config.id,
    kind: config.kind,
    role_ref: config.role_ref,
    display_name,
    description,
    status: config.status,
    bot_revision: snapshot.bot_revision,
    base_digest: row.base_digest,
    override_digest: row.override_digest,
    effective_bot_digest: computeEffectiveBotDigest(config),
    display_digest: computeDisplayDigest({ id: config.id, display_name, description }),
    section_digests: computeBotSectionDigests(config),
    config,
    base_path: botTombstonePath(tenantDir, botId),
    override_path: null,
    custom: true,
    projection_state: null,
  };
}

/** 載入 tombstone：只接受 bot_revisions 中 status=deleted 的最後一份 snapshot。 */
export function loadTombstoneBotFromRevisions(tenantDir: string, botId: string): LoadedBot | null {
  for (const row of queryRevisionRows(tenantDir, botId)) {
    const bot = loadedBotFromRevisionRow(tenantDir, botId, row);
    if (bot && bot.status === "deleted") return bot;
  }
  return null;
}

/** 取最新任一 status 的 revision snapshot（刪除時舊 bot 無法載入的 fallback 基礎）。 */
export function loadLatestRevisionBot(tenantDir: string, botId: string): LoadedBot | null {
  for (const row of queryRevisionRows(tenantDir, botId)) {
    const bot = loadedBotFromRevisionRow(tenantDir, botId, row);
    if (bot) return bot;
  }
  return null;
}

/** 由現有 bot（或 revision fallback）產生 tombstone LoadedBot（status=deleted，重算 digest）。 */
export function buildTombstoneBot(params: {
  botId: string;
  roleRef: string | null;
  previous?: LoadedBot | null;
}): LoadedBot {
  const previous = params.previous ?? null;
  const roleRef = params.roleRef ?? previous?.role_ref ?? (params.botId.startsWith("role:") ? params.botId.slice(5) : null);
  const baseConfig: BotMergedConfig = previous
    ? {
        ...previous.config,
        id: params.botId,
        kind: "role",
        role_ref: roleRef,
        status: "deleted",
        model_binding: previous.config.model_binding ? { ...previous.config.model_binding } : null,
        purpose_overrides: {
          ...Object.fromEntries(
            Object.entries(previous.config.purpose_overrides).map(([purpose, binding]) => [
              purpose,
              binding ? { ...binding } : binding,
            ]),
          ),
        } as Partial<Record<BotPurpose, ModelBinding>>,
        profiles: [...previous.config.profiles],
        prompt_modules: [...previous.config.prompt_modules],
        skills: [...previous.config.skills],
        capabilities: {
          tools: [...previous.config.capabilities.tools],
          proposal_kinds: [...previous.config.capabilities.proposal_kinds],
        },
        a2a: {
          inbox: {
            allow: [...previous.config.a2a.inbox.allow],
            max_hops: previous.config.a2a.inbox.max_hops,
          },
          outbox: { allow: [...previous.config.a2a.outbox.allow] },
          auto_reply: false,
        },
        budget: { ...previous.config.budget },
      }
    : {
        id: params.botId,
        kind: "role",
        role_ref: roleRef,
        status: "deleted",
        model_binding: null,
        purpose_overrides: {},
        profiles: ["general-advisory"],
        prompt_modules: ["base-assistant", "scope-boundary"],
        skills: [],
        capabilities: { tools: [], proposal_kinds: [] },
        a2a: {
          inbox: { allow: [ORCHESTRATOR_BOT_ID], max_hops: 1 },
          outbox: { allow: [ORCHESTRATOR_BOT_ID] },
          auto_reply: false,
        },
        budget: {},
      };
  baseConfig.status = "deleted";
  const display_name = previous?.display_name ?? roleRef ?? params.botId;
  const description = previous?.description ?? "";
  const bot_revision = Math.max(1, (previous?.bot_revision ?? 0) + 1);
  return {
    id: params.botId,
    kind: "role",
    role_ref: roleRef,
    display_name,
    description,
    status: "deleted",
    bot_revision,
    base_digest: previous?.base_digest ?? null,
    override_digest: previous?.override_digest ?? null,
    effective_bot_digest: computeEffectiveBotDigest(baseConfig),
    display_digest: computeDisplayDigest({ id: params.botId, display_name, description }),
    section_digests: computeBotSectionDigests(baseConfig),
    config: baseConfig,
    base_path: previous?.base_path ?? "",
    override_path: null,
    custom: true,
    projection_state: null,
  };
}

export interface RecordedBotTombstone {
  inserted_revision: boolean;
  audit_id: number;
  rollback: () => void;
}

/**
 * 寫最後一份 deleted sanitized snapshot 到 bot_revisions，並記一筆 tombstone audit。
 * 失敗會 throw（呼叫端不得在無 snapshot 情況下刪除角色）。
 */
export function recordBotTombstone(params: {
  tenantId?: string;
  tenantDir: string;
  bot: LoadedBot;
  deletedAt?: string;
}): RecordedBotTombstone {
  if (params.bot.status !== "deleted") {
    throw new Error("recordBotTombstone 只接受 status=deleted 的 tombstone bot");
  }
  const tenantId = params.tenantId ?? path.basename(path.resolve(params.tenantDir));
  const deletedAt = params.deletedAt ?? new Date().toISOString();
  const db = CatalogDb.open(params.tenantDir);
  try {
    const insertedRevision = recordLoadedBotRevision(db.db, params.bot, deletedAt);
    const auditId = insertBotAuditLog(db.db, {
      at: deletedAt,
      tenant_id: tenantId,
      bot_id: params.bot.id,
      effective_bot_digest: params.bot.effective_bot_digest,
      actor_type: "user",
      action: "bot_tombstoned",
      decision: "allow",
      reason_code: "CUSTOM_ROLE_DELETED",
      detail_json: JSON.stringify({
        role_ref: params.bot.role_ref,
        status: params.bot.status,
        bot_revision: params.bot.bot_revision,
      }),
    });
    let rolledBack = false;
    return {
      inserted_revision: insertedRevision,
      audit_id: auditId,
      rollback: () => {
        if (rolledBack) return;
        rolledBack = true;
        try {
          const cleanupDb = CatalogDb.open(params.tenantDir);
          try {
            if (insertedRevision) {
              cleanupDb.db
                .prepare("DELETE FROM bot_revisions WHERE bot_id = ? AND effective_bot_digest = ?")
                .run(params.bot.id, params.bot.effective_bot_digest);
            }
            cleanupDb.db.prepare("DELETE FROM bot_audit_log WHERE id = ?").run(auditId);
          } finally {
            cleanupDb.close();
          }
        } catch {
          // rollback 是 best-effort；多一筆 append-only observation 不影響安全。
        }
      },
    };
  } finally {
    db.close();
  }
}
