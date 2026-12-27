/**
 * Phase 1 bot durable store（proposal §6 / §7）：conversation、chat request、messages、
 * revisions、call journal、audit log、proposals。
 *
 * 全部使用 node:sqlite DatabaseSync（由 CatalogDb.open 提供）；本模組不自行開 DB。
 * 交易紀律：所有 multi-write 狀態轉移在短交易內以 CAS（status + fence_token）完成；
 * DB transaction 不跨 network / responder 呼叫。
 */
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { UsageLedgerEntryInput } from "./catalog-db";
import type { BotSectionDigests, LoadedBot } from "../../shared/bot-types";

export type BotConversationStatus = "open" | "archived" | "deleted";
export type BotConversationScopeKind = "tenant" | "brand" | "campaign";
export type BotChatRequestStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "needs_reconcile"
  | "cancelled";

export interface BotConversationRow {
  conversation_id: string;
  tenant_id: string;
  bot_id: string;
  bot_revision: number;
  effective_bot_digest: string;
  scope_kind: BotConversationScopeKind;
  brand_id: string | null;
  campaign_id: string | null;
  created_scope_key: string;
  title: string | null;
  status: BotConversationStatus;
  retention_until: string | null;
  created_at: string;
  updated_at: string;
}

export interface BotChatRequestRow {
  request_id: string;
  tenant_id: string;
  conversation_id: string;
  bot_id: string;
  idempotency_key: string;
  idempotency_digest: string;
  execution_binding_digest: string | null;
  status: BotChatRequestStatus;
  attempt_id: string | null;
  attempt_no: number;
  fence_token: number;
  lease_owner: string | null;
  lease_expires_at: string | null;
  response_json: string | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
}

export interface BotMessageRow {
  message_id: string;
  conversation_id: string;
  request_id: string;
  seq: number;
  message_seq: number;
  role: "user" | "assistant" | "tool" | "system";
  content_text: string | null;
  content_json: string | null;
  scope_key: string;
  source_scope_json: string;
  write_target_json: string | null;
  route_fingerprint: string | null;
  role_execution_context_digest: string | null;
  policy_digest: string | null;
  profile_id: string | null;
  profile_revision: number | null;
  effective_bot_digest: string;
  resolved_model_digest: string | null;
  project_config_digest: string | null;
  model_provider: string | null;
  model_id: string | null;
  model_purpose: string | null;
  model_source: string | null;
  idempotency_digest: string;
  execution_binding_digest: string | null;
  input_tokens: number | null;
  cached_tokens: number | null;
  output_tokens: number | null;
  estimated_usd: number | null;
  cost_unknown: boolean;
  created_at: string;
}

export interface BotMessageInsert {
  request_id: string;
  message_seq: number;
  role: "user" | "assistant" | "tool" | "system";
  content_text?: string | null;
  content_json?: string | null;
  scope_key: string;
  source_scope_json: string;
  write_target_json?: string | null;
  route_fingerprint?: string | null;
  role_execution_context_digest?: string | null;
  policy_digest?: string | null;
  profile_id?: string | null;
  profile_revision?: number | null;
  effective_bot_digest: string;
  resolved_model_digest?: string | null;
  project_config_digest?: string | null;
  model_provider?: string | null;
  model_id?: string | null;
  model_purpose?: string | null;
  model_source?: string | null;
  idempotency_digest: string;
  execution_binding_digest?: string | null;
  input_tokens?: number | null;
  cached_tokens?: number | null;
  output_tokens?: number | null;
  estimated_usd?: number | null;
  cost_unknown?: boolean;
  created_at?: string;
}

export interface BotRevisionRow {
  bot_id: string;
  effective_bot_digest: string;
  base_digest: string | null;
  override_digest: string | null;
  bot_revision: number;
  sanitized_snapshot_json: string;
  model_section_digest: string;
  capability_section_digest: string;
  a2a_section_digest: string;
  prompt_section_digest: string;
  first_seen_at: string;
}

export interface BotAuditLogInput {
  at?: string;
  tenant_id: string;
  bot_id?: string | null;
  effective_bot_digest?: string | null;
  resolved_model_digest?: string | null;
  project_config_digest?: string | null;
  role_execution_context_digest?: string | null;
  policy_digest?: string | null;
  actor_type: "user" | "bot" | "orchestrator" | "executor" | "system";
  actor_id?: string | null;
  action: string;
  scope_key?: string | null;
  route_fingerprint?: string | null;
  decision: "allow" | "deny";
  reason_code?: string | null;
  detail_json?: string | null;
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

function strOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function numOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function mapBotConversationRow(row: Record<string, unknown>): BotConversationRow {
  return {
    conversation_id: String(row.conversation_id),
    tenant_id: String(row.tenant_id),
    bot_id: String(row.bot_id),
    bot_revision: Number(row.bot_revision),
    effective_bot_digest: String(row.effective_bot_digest),
    scope_kind: String(row.scope_kind) as BotConversationScopeKind,
    brand_id: strOrNull(row.brand_id),
    campaign_id: strOrNull(row.campaign_id),
    created_scope_key: String(row.created_scope_key),
    title: strOrNull(row.title),
    status: String(row.status) as BotConversationStatus,
    retention_until: strOrNull(row.retention_until),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function mapBotChatRequestRow(row: Record<string, unknown>): BotChatRequestRow {
  return {
    request_id: String(row.request_id),
    tenant_id: String(row.tenant_id),
    conversation_id: String(row.conversation_id),
    bot_id: String(row.bot_id),
    idempotency_key: String(row.idempotency_key),
    idempotency_digest: String(row.idempotency_digest),
    execution_binding_digest: strOrNull(row.execution_binding_digest),
    status: String(row.status) as BotChatRequestStatus,
    attempt_id: strOrNull(row.attempt_id),
    attempt_no: Number(row.attempt_no ?? 0),
    fence_token: Number(row.fence_token ?? 0),
    lease_owner: strOrNull(row.lease_owner),
    lease_expires_at: strOrNull(row.lease_expires_at),
    response_json: strOrNull(row.response_json),
    error_code: strOrNull(row.error_code),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    expires_at: String(row.expires_at),
  };
}

export function mapBotMessageRow(row: Record<string, unknown>): BotMessageRow {
  return {
    message_id: String(row.message_id),
    conversation_id: String(row.conversation_id),
    request_id: String(row.request_id),
    seq: Number(row.seq),
    message_seq: Number(row.message_seq ?? 0),
    role: String(row.role) as BotMessageRow["role"],
    content_text: strOrNull(row.content_text),
    content_json: strOrNull(row.content_json),
    scope_key: String(row.scope_key),
    source_scope_json: String(row.source_scope_json),
    write_target_json: strOrNull(row.write_target_json),
    route_fingerprint: strOrNull(row.route_fingerprint),
    role_execution_context_digest: strOrNull(row.role_execution_context_digest),
    policy_digest: strOrNull(row.policy_digest),
    profile_id: strOrNull(row.profile_id),
    profile_revision: numOrNull(row.profile_revision),
    effective_bot_digest: String(row.effective_bot_digest),
    resolved_model_digest: strOrNull(row.resolved_model_digest),
    project_config_digest: strOrNull(row.project_config_digest),
    model_provider: strOrNull(row.model_provider),
    model_id: strOrNull(row.model_id),
    model_purpose: strOrNull(row.model_purpose),
    model_source: strOrNull(row.model_source),
    idempotency_digest: String(row.idempotency_digest),
    execution_binding_digest: strOrNull(row.execution_binding_digest),
    input_tokens: numOrNull(row.input_tokens),
    cached_tokens: numOrNull(row.cached_tokens),
    output_tokens: numOrNull(row.output_tokens),
    estimated_usd: numOrNull(row.estimated_usd),
    cost_unknown: Number(row.cost_unknown ?? 0) === 1 || row.estimated_usd === null,
    created_at: String(row.created_at),
  };
}

export function mapBotRevisionRow(row: Record<string, unknown>): BotRevisionRow {
  return {
    bot_id: String(row.bot_id),
    effective_bot_digest: String(row.effective_bot_digest),
    base_digest: strOrNull(row.base_digest),
    override_digest: strOrNull(row.override_digest),
    bot_revision: Number(row.bot_revision),
    sanitized_snapshot_json: String(row.sanitized_snapshot_json),
    model_section_digest: String(row.model_section_digest),
    capability_section_digest: String(row.capability_section_digest),
    a2a_section_digest: String(row.a2a_section_digest),
    prompt_section_digest: String(row.prompt_section_digest),
    first_seen_at: String(row.first_seen_at),
  };
}

function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback error
    }
    throw error;
  }
}

// ── bot_revisions ──────────────────────────────────────────────────────────

export interface RecordBotRevisionInput {
  bot_id: string;
  effective_bot_digest: string;
  base_digest: string | null;
  override_digest: string | null;
  bot_revision: number;
  sanitized_snapshot: Record<string, unknown>;
  section_digests: BotSectionDigests;
}

/** append-only：同一 (bot_id, effective_bot_digest) 已存在即保留第一次 first_seen_at。 */
export function recordBotRevision(db: DatabaseSync, input: RecordBotRevisionInput, now = new Date().toISOString()): boolean {
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO bot_revisions (
        bot_id, effective_bot_digest, base_digest, override_digest, bot_revision,
        sanitized_snapshot_json, model_section_digest, capability_section_digest,
        a2a_section_digest, prompt_section_digest, first_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.bot_id,
      input.effective_bot_digest,
      input.base_digest,
      input.override_digest,
      input.bot_revision,
      JSON.stringify(input.sanitized_snapshot),
      input.section_digests.model_section_digest,
      input.section_digests.capability_section_digest,
      input.section_digests.a2a_section_digest,
      input.section_digests.prompt_section_digest,
      now,
    );
  return Number(info.changes) > 0;
}

/** 從 LoadedBot 直接記錄一筆修訂（sanitized snapshot 不含任何金鑰）。 */
export function recordLoadedBotRevision(db: DatabaseSync, bot: LoadedBot, now = new Date().toISOString()): boolean {
  return recordBotRevision(
    db,
    {
      bot_id: bot.id,
      effective_bot_digest: bot.effective_bot_digest,
      base_digest: bot.base_digest,
      override_digest: bot.override_digest,
      bot_revision: bot.bot_revision,
      sanitized_snapshot: {
        id: bot.id,
        kind: bot.kind,
        role_ref: bot.role_ref,
        display_name: bot.display_name,
        description: bot.description,
        status: bot.status,
        bot_revision: bot.bot_revision,
        config: bot.config,
      },
      section_digests: bot.section_digests,
    },
    now,
  );
}

export function listBotRevisions(db: DatabaseSync, botId: string): BotRevisionRow[] {
  const rows = db
    .prepare("SELECT * FROM bot_revisions WHERE bot_id = ? ORDER BY first_seen_at DESC, bot_revision DESC")
    .all(botId) as Array<Record<string, unknown>>;
  return rows.map(mapBotRevisionRow);
}

// ── conversations ──────────────────────────────────────────────────────────

export interface CreateBotConversationInput {
  conversation_id?: string;
  tenant_id: string;
  bot_id: string;
  bot_revision: number;
  effective_bot_digest: string;
  scope_kind: BotConversationScopeKind;
  brand_id?: string | null;
  campaign_id?: string | null;
  created_scope_key: string;
  title?: string | null;
  retention_until?: string | null;
  created_at?: string;
}

export function createBotConversation(db: DatabaseSync, input: CreateBotConversationInput): BotConversationRow {
  const now = input.created_at ?? new Date().toISOString();
  const conversationId = input.conversation_id ?? newId("conv");
  db.prepare(
    `INSERT INTO bot_conversations (
      conversation_id, tenant_id, bot_id, bot_revision, effective_bot_digest,
      scope_kind, brand_id, campaign_id, created_scope_key, title, status,
      retention_until, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
  ).run(
    conversationId,
    input.tenant_id,
    input.bot_id,
    input.bot_revision,
    input.effective_bot_digest,
    input.scope_kind,
    input.brand_id ?? null,
    input.campaign_id ?? null,
    input.created_scope_key,
    input.title ?? null,
    input.retention_until ?? null,
    now,
    now,
  );
  return getBotConversation(db, {
    tenantId: input.tenant_id,
    botId: input.bot_id,
    conversationId,
  })!;
}

export function getBotConversation(
  db: DatabaseSync,
  params: { tenantId: string; botId: string; conversationId: string },
): BotConversationRow | null {
  const row = db
    .prepare(
      "SELECT * FROM bot_conversations WHERE tenant_id = ? AND bot_id = ? AND conversation_id = ?",
    )
    .get(params.tenantId, params.botId, params.conversationId) as Record<string, unknown> | undefined;
  return row ? mapBotConversationRow(row) : null;
}

export function listBotConversations(
  db: DatabaseSync,
  params: { tenantId: string; botId: string; includeDeleted?: boolean; status?: BotConversationStatus },
): BotConversationRow[] {
  const where = ["tenant_id = ?", "bot_id = ?"];
  const args: Array<string | number> = [params.tenantId, params.botId];
  if (params.status) {
    where.push("status = ?");
    args.push(params.status);
  } else if (!params.includeDeleted) {
    where.push("status <> 'deleted'");
  }
  const rows = db
    .prepare(
      `SELECT * FROM bot_conversations WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, created_at DESC`,
    )
    .all(...args) as Array<Record<string, unknown>>;
  return rows.map(mapBotConversationRow);
}

export function updateBotConversationStatus(
  db: DatabaseSync,
  params: {
    tenantId: string;
    botId: string;
    conversationId: string;
    status: BotConversationStatus;
    now?: string;
  },
): BotConversationRow | null {
  const now = params.now ?? new Date().toISOString();
  const info = db
    .prepare(
      `UPDATE bot_conversations SET status = ?, updated_at = ?
       WHERE tenant_id = ? AND bot_id = ? AND conversation_id = ?`,
    )
    .run(params.status, now, params.tenantId, params.botId, params.conversationId);
  if (Number(info.changes) === 0) return null;
  return getBotConversation(db, params);
}

// ── messages ───────────────────────────────────────────────────────────────

function insertBotMessageTx(
  db: DatabaseSync,
  conversationId: string,
  item: BotMessageInsert,
  nextSeq: number,
  now: string,
): BotMessageRow {
  const messageId = newId("msg");
  const costUnknown =
    item.cost_unknown === true ||
    typeof item.estimated_usd !== "number" ||
    !Number.isFinite(item.estimated_usd);
  db.prepare(
    `INSERT INTO bot_messages (
      message_id, conversation_id, request_id, seq, message_seq, role,
      content_text, content_json, scope_key, source_scope_json, write_target_json,
      route_fingerprint, role_execution_context_digest, policy_digest,
      profile_id, profile_revision, effective_bot_digest, resolved_model_digest,
      project_config_digest, model_provider, model_id, model_purpose, model_source,
      idempotency_digest, execution_binding_digest, input_tokens, cached_tokens,
      output_tokens, estimated_usd, cost_unknown, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    messageId,
    conversationId,
    item.request_id,
    nextSeq,
    item.message_seq,
    item.role,
    item.content_text ?? null,
    item.content_json ?? null,
    item.scope_key,
    item.source_scope_json,
    item.write_target_json ?? null,
    item.route_fingerprint ?? null,
    item.role_execution_context_digest ?? null,
    item.policy_digest ?? null,
    item.profile_id ?? null,
    item.profile_revision ?? null,
    item.effective_bot_digest,
    item.resolved_model_digest ?? null,
    item.project_config_digest ?? null,
    item.model_provider ?? null,
    item.model_id ?? null,
    item.model_purpose ?? null,
    item.model_source ?? null,
    item.idempotency_digest,
    item.execution_binding_digest ?? null,
    item.input_tokens ?? null,
    item.cached_tokens ?? null,
    item.output_tokens ?? null,
    costUnknown ? null : (item.estimated_usd as number),
    costUnknown ? 1 : 0,
    item.created_at ?? now,
  );
  return getBotMessage(db, { messageId })!;
}

function getBotMessage(db: DatabaseSync, params: { messageId: string }): BotMessageRow | null {
  const row = db.prepare("SELECT * FROM bot_messages WHERE message_id = ?").get(params.messageId) as
    | Record<string, unknown>
    | undefined;
  return row ? mapBotMessageRow(row) : null;
}

/** 依 (request_id, role, message_seq) 取訊息（replay/聚合用）。 */
export function getBotMessageByRequestRole(
  db: DatabaseSync,
  params: { requestId: string; role: string; messageSeq: number },
): BotMessageRow | null {
  const row = db
    .prepare("SELECT * FROM bot_messages WHERE request_id = ? AND role = ? AND message_seq = ?")
    .get(params.requestId, params.role, params.messageSeq) as Record<string, unknown> | undefined;
  return row ? mapBotMessageRow(row) : null;
}

/** 在既有交易中配置 seq 並插入多則訊息（同一 request 的 user/tool/assistant 不撞鍵）。 */
export function insertBotMessagesTx(
  db: DatabaseSync,
  conversationId: string,
  items: BotMessageInsert[],
): BotMessageRow[] {
  const now = new Date().toISOString();
  const maxRow = db
    .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM bot_messages WHERE conversation_id = ?")
    .get(conversationId) as { max_seq?: number } | undefined;
  let seq = Number(maxRow?.max_seq ?? 0);
  const out: BotMessageRow[] = [];
  for (const item of items) {
    seq += 1;
    out.push(insertBotMessageTx(db, conversationId, item, seq, now));
  }
  return out;
}

export function appendBotMessages(
  db: DatabaseSync,
  conversationId: string,
  items: BotMessageInsert[],
): BotMessageRow[] {
  return inTransaction(db, () => insertBotMessagesTx(db, conversationId, items));
}

export function listBotMessages(
  db: DatabaseSync,
  params: { conversationId: string; limit?: number; beforeSeq?: number; ascending?: boolean },
): BotMessageRow[] {
  const limit = Math.max(1, Math.min(200, params.limit ?? 50));
  const where = ["conversation_id = ?"];
  const args: Array<string | number> = [params.conversationId];
  if (params.beforeSeq !== undefined) {
    where.push("seq < ?");
    args.push(params.beforeSeq);
  }
  const rows = db
    .prepare(`SELECT * FROM bot_messages WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`)
    .all(...args, limit) as Array<Record<string, unknown>>;
  const mapped = rows.map(mapBotMessageRow);
  // 預設回傳最近 N 則的說話順序（舊→新）；beforeSeq 搭配 ascending 控制翻頁。
  return params.ascending === false ? mapped : mapped.reverse();
}

// ── chat requests ──────────────────────────────────────────────────────────

export function getBotChatRequestById(db: DatabaseSync, requestId: string): BotChatRequestRow | null {
  const row = db.prepare("SELECT * FROM bot_chat_requests WHERE request_id = ?").get(requestId) as
    | Record<string, unknown>
    | undefined;
  return row ? mapBotChatRequestRow(row) : null;
}

export function getBotChatRequestByKey(
  db: DatabaseSync,
  params: { tenantId: string; conversationId: string; idempotencyKey: string },
): BotChatRequestRow | null {
  const row = db
    .prepare(
      "SELECT * FROM bot_chat_requests WHERE tenant_id = ? AND conversation_id = ? AND idempotency_key = ?",
    )
    .get(params.tenantId, params.conversationId, params.idempotencyKey) as
    | Record<string, unknown>
    | undefined;
  return row ? mapBotChatRequestRow(row) : null;
}

export interface InsertBotChatRequestInput {
  request_id?: string;
  tenant_id: string;
  conversation_id: string;
  bot_id: string;
  idempotency_key: string;
  idempotency_digest: string;
  execution_binding_digest: string;
  expires_at: string;
  created_at?: string;
}

export function insertBotChatRequest(db: DatabaseSync, input: InsertBotChatRequestInput): BotChatRequestRow {
  const now = input.created_at ?? new Date().toISOString();
  const requestId = input.request_id ?? newId("req");
  db.prepare(
    `INSERT INTO bot_chat_requests (
      request_id, tenant_id, conversation_id, bot_id, idempotency_key,
      idempotency_digest, execution_binding_digest, status, attempt_id,
      attempt_no, fence_token, lease_owner, lease_expires_at, response_json,
      error_code, created_at, updated_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, 0, 0, NULL, NULL, NULL, NULL, ?, ?, ?)`,
  ).run(
    requestId,
    input.tenant_id,
    input.conversation_id,
    input.bot_id,
    input.idempotency_key,
    input.idempotency_digest,
    input.execution_binding_digest,
    now,
    now,
    input.expires_at,
  );
  return getBotChatRequestById(db, requestId)!;
}

/**
 * 同 idempotency key 的 SELECT→INSERT 必須原子化（跨 process 也安全）：
 * 以 BEGIN IMMEDIATE 序列化；若仍有 UNIQUE 競態，重讀現有 row 回傳 created=false。
 */
export function getOrInsertBotChatRequest(
  db: DatabaseSync,
  input: InsertBotChatRequestInput,
): { created: boolean; request: BotChatRequestRow } {
  try {
    return inTransaction(db, () => {
      const existing = getBotChatRequestByKey(db, {
        tenantId: input.tenant_id,
        conversationId: input.conversation_id,
        idempotencyKey: input.idempotency_key,
      });
      if (existing) return { created: false, request: existing };
      return { created: true, request: insertBotChatRequest(db, input) };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/UNIQUE constraint failed/i.test(message)) {
      const existing = getBotChatRequestByKey(db, {
        tenantId: input.tenant_id,
        conversationId: input.conversation_id,
        idempotencyKey: input.idempotency_key,
      });
      if (existing) return { created: false, request: existing };
    }
    throw error;
  }
}

export type ChatAttemptFenceCheck =
  | { ok: true; request: BotChatRequestRow }
  | {
      ok: false;
      reason:
        | "not_found"
        | "not_in_progress"
        | "fence_mismatch"
        | "attempt_mismatch"
        | "lease_expired"
        | "conversation_not_open";
      status?: string;
      conversation_status?: string;
    };

/**
 * 真正的 owner CAS/fence 檢查（§7.1）：status=in_progress + attempt_id + fence_token +
 * 有效 lease + conversation 仍 open 且 tenant/bot/conversation 完全一致。
 */
export function checkChatAttemptFence(
  db: DatabaseSync,
  params: {
    requestId: string;
    fenceToken: number;
    attemptId?: string;
    tenantId?: string;
    botId?: string;
    conversationId?: string;
    now?: string;
  },
): ChatAttemptFenceCheck {
  const now = params.now ?? new Date().toISOString();
  const request = getBotChatRequestById(db, params.requestId);
  if (!request) return { ok: false, reason: "not_found" };
  if (request.status !== "in_progress") {
    return { ok: false, reason: "not_in_progress", status: request.status };
  }
  if (Number(request.fence_token) !== Number(params.fenceToken)) {
    return { ok: false, reason: "fence_mismatch", status: request.status };
  }
  if (params.attemptId !== undefined && request.attempt_id !== params.attemptId) {
    return { ok: false, reason: "attempt_mismatch", status: request.status };
  }
  if (
    params.tenantId !== undefined &&
    request.tenant_id !== params.tenantId
  ) {
    return { ok: false, reason: "conversation_not_open" };
  }
  if (params.botId !== undefined && request.bot_id !== params.botId) {
    return { ok: false, reason: "conversation_not_open" };
  }
  if (
    params.conversationId !== undefined &&
    request.conversation_id !== params.conversationId
  ) {
    return { ok: false, reason: "conversation_not_open" };
  }
  if (
    request.lease_expires_at !== null &&
    request.lease_expires_at !== undefined &&
    request.lease_expires_at < now
  ) {
    return { ok: false, reason: "lease_expired", status: request.status };
  }
  const conversation = db
    .prepare("SELECT status, tenant_id, bot_id FROM bot_conversations WHERE conversation_id = ?")
    .get(request.conversation_id) as Record<string, unknown> | undefined;
  if (
    !conversation ||
    conversation.status !== "open" ||
    String(conversation.tenant_id) !== request.tenant_id ||
    String(conversation.bot_id) !== request.bot_id
  ) {
    return {
      ok: false,
      reason: "conversation_not_open",
      conversation_status: conversation ? String(conversation.status) : undefined,
    };
  }
  return { ok: true, request };
}

export function assertChatAttemptFence(
  db: DatabaseSync,
  params: Parameters<typeof checkChatAttemptFence>[1],
): ChatAttemptFenceCheck {
  return checkChatAttemptFence(db, params);
}

/**
 * Claim：pending TTL 過期先轉 cancelled；只有未過期、且 conversation 仍 open（tenant/bot/conversation 一致）
 * 的 pending 才可 CAS 成 in_progress 並遞增 fence_token。
 */
export function claimBotChatRequest(
  db: DatabaseSync,
  params: {
    requestId: string;
    attemptId: string;
    leaseOwner: string;
    leaseExpiresAt: string;
    now?: string;
    tenantId?: string;
    botId?: string;
    conversationId?: string;
  },
): BotChatRequestRow | null {
  const now = params.now ?? new Date().toISOString();
  return inTransaction(db, () => {
    db.prepare(
      `UPDATE bot_chat_requests
       SET status = 'cancelled', error_code = 'CHAT_REQUEST_EXPIRED',
           lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE request_id = ? AND status = 'pending' AND expires_at < ?`,
    ).run(now, params.requestId, now);
    const info = db
      .prepare(
        `UPDATE bot_chat_requests
         SET status = 'in_progress', fence_token = fence_token + 1, attempt_id = ?,
             attempt_no = attempt_no + 1, lease_owner = ?, lease_expires_at = ?, updated_at = ?
         WHERE request_id = ? AND status = 'pending' AND expires_at >= ?
           AND (? IS NULL OR tenant_id = ?)
           AND (? IS NULL OR bot_id = ?)
           AND (? IS NULL OR conversation_id = ?)
           AND EXISTS (
             SELECT 1 FROM bot_conversations c
             WHERE c.conversation_id = bot_chat_requests.conversation_id
               AND c.status = 'open'
               AND c.tenant_id = bot_chat_requests.tenant_id
               AND c.bot_id = bot_chat_requests.bot_id
           )`,
      )
      .run(
        params.attemptId,
        params.leaseOwner,
        params.leaseExpiresAt,
        now,
        params.requestId,
        now,
        params.tenantId ?? null,
        params.tenantId ?? null,
        params.botId ?? null,
        params.botId ?? null,
        params.conversationId ?? null,
        params.conversationId ?? null,
      );
    if (Number(info.changes) === 0) return null;
    return getBotChatRequestById(db, params.requestId);
  });
}

export type AppendChatUserMessageResult =
  | { ok: true; message: BotMessageRow }
  | {
      ok: false;
      reason: "fence_or_owner" | "conversation_not_open";
      conversation_status?: string;
      request_status?: string;
    };

/**
 * 寫 user message：同一交易內以 owner status/attempt/fence/lease + conversation open 條件驗證；
 * fence 不符或 conversation 已封存／刪除 → 不寫任何訊息（零 provider）。
 */
export function appendChatUserMessageWithFence(
  db: DatabaseSync,
  params: {
    requestId: string;
    fenceToken: number;
    attemptId?: string;
    tenantId?: string;
    botId?: string;
    conversationId: string;
    now?: string;
    message: Omit<BotMessageInsert, "request_id" | "message_seq" | "role">;
  },
): AppendChatUserMessageResult {
  return inTransaction(db, () => {
    const check = checkChatAttemptFence(db, {
      requestId: params.requestId,
      fenceToken: params.fenceToken,
      attemptId: params.attemptId,
      tenantId: params.tenantId,
      botId: params.botId,
      conversationId: params.conversationId,
      now: params.now,
    });
    if (!check.ok) {
      if (check.reason === "conversation_not_open") {
        return {
          ok: false,
          reason: "conversation_not_open",
          conversation_status: check.conversation_status,
          request_status: check.status,
        };
      }
      return { ok: false, reason: "fence_or_owner", request_status: check.status };
    }
    const messages = insertBotMessagesTx(db, params.conversationId, [
      {
        ...params.message,
        request_id: params.requestId,
        message_seq: 0,
        role: "user",
      },
    ]);
    return { ok: true, message: messages[0]! };
  });
}

export function failBotChatRequest(
  db: DatabaseSync,
  params: { requestId: string; fenceToken: number; errorCode: string; now?: string },
): boolean {
  const now = params.now ?? new Date().toISOString();
  const info = db
    .prepare(
      `UPDATE bot_chat_requests
       SET status = 'failed', error_code = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE request_id = ? AND status = 'in_progress' AND fence_token = ?`,
    )
    .run(params.errorCode, now, params.requestId, params.fenceToken);
  return Number(info.changes) > 0;
}

export function markBotChatRequestNeedsReconcile(
  db: DatabaseSync,
  params: { requestId: string; errorCode?: string; now?: string },
): boolean {
  const now = params.now ?? new Date().toISOString();
  const info = db
    .prepare(
      `UPDATE bot_chat_requests
       SET status = 'needs_reconcile', error_code = COALESCE(error_code, ?), updated_at = ?
       WHERE request_id = ? AND status IN ('in_progress','pending','completed')`,
    )
    .run(params.errorCode ?? null, now, params.requestId);
  return Number(info.changes) > 0;
}

/** lease 過期的 in_progress request → needs_reconcile（零自動重試；需人工對帳）。 */
export function markExpiredChatLeasesNeedsReconcile(db: DatabaseSync, now = new Date().toISOString()): string[] {
  const rows = db
    .prepare(
      "SELECT request_id FROM bot_chat_requests WHERE status = 'in_progress' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?",
    )
    .all(now) as Array<Record<string, unknown>>;
  const ids: string[] = [];
  for (const row of rows) {
    const id = String(row.request_id);
    if (markBotChatRequestNeedsReconcile(db, { requestId: id, errorCode: "LEASE_EXPIRED", now })) ids.push(id);
  }
  return ids;
}

export type BotChatReconcileSummary = {
  cancelled_pending: string[];
  lease_expired: string[];
  journal_started_unsettled: string[];
  journal_usage_missing: string[];
  usage_journal_mismatch: string[];
  flagged_requests: string[];
};

/**
 * 完整 reconcile scanner（§7.3 / F11）：
 * - pending TTL 過期 → cancelled（CHAT_REQUEST_EXPIRED）
 * - in_progress lease 過期 → needs_reconcile（LEASE_EXPIRED）
 * - journal started 未結案、journal finished 無 usage、usage 指向非 finished journal → owner needs_reconcile
 * 零自動重試；需人工對帳。
 */
export function reconcileBotChatState(
  db: DatabaseSync,
  now = new Date().toISOString(),
): BotChatReconcileSummary {
  return inTransaction(db, () => {
    const summary: BotChatReconcileSummary = {
      cancelled_pending: [],
      lease_expired: [],
      journal_started_unsettled: [],
      journal_usage_missing: [],
      usage_journal_mismatch: [],
      flagged_requests: [],
    };
    const cancelled: string[] = [];
    const expiredPending = db
      .prepare("SELECT request_id FROM bot_chat_requests WHERE status = 'pending' AND expires_at < ?")
      .all(now) as Array<Record<string, unknown>>;
    for (const row of expiredPending) {
      const id = String(row.request_id);
      const info = db
        .prepare(
          `UPDATE bot_chat_requests
           SET status = 'cancelled', error_code = 'CHAT_REQUEST_EXPIRED', updated_at = ?
           WHERE request_id = ? AND status = 'pending'`,
        )
        .run(now, id);
      if (Number(info.changes) > 0) cancelled.push(id);
    }
    summary.cancelled_pending = cancelled;
    summary.lease_expired = markExpiredChatLeasesNeedsReconcile(db, now);

    const flag = (requestId: string | null, code: string): boolean => {
      if (!requestId) return false;
      const info = db
        .prepare(
          `UPDATE bot_chat_requests
           SET status = 'needs_reconcile', error_code = COALESCE(error_code, ?), updated_at = ?
           WHERE request_id = ? AND status IN ('pending','in_progress','completed')`,
        )
        .run(code, now, requestId);
      return Number(info.changes) > 0;
    };

    const started = db
      .prepare(
        "SELECT journal_id, owner_id, request_id FROM bot_call_journal WHERE owner_type = 'chat' AND status = 'started'",
      )
      .all() as Array<Record<string, unknown>>;
    for (const row of started) {
      const requestId = strOrNull(row.request_id) ?? strOrNull(row.owner_id);
      summary.journal_started_unsettled.push(String(row.journal_id));
      // 進行中且 lease 仍有效的 attempt（另有 worker 正在跑）不可被掃描器誤判；
      // 只有 owner 已非 in_progress 或 lease 過期（崩潰／慢舊 worker）才標 needs_reconcile。
      if (requestId) {
        const owner = getBotChatRequestById(db, requestId);
        const activeWithLease =
          owner?.status === "in_progress" &&
          owner.lease_expires_at !== null &&
          owner.lease_expires_at !== undefined &&
          owner.lease_expires_at >= now;
        if (activeWithLease) continue;
      }
      if (flag(requestId, "JOURNAL_STARTED_UNSETTLED")) summary.flagged_requests.push(requestId!);
    }

    const finishedNoUsage = db
      .prepare(
        `SELECT j.journal_id, j.owner_id, j.request_id
         FROM bot_call_journal j
         LEFT JOIN usage_ledger u ON u.journal_id = j.journal_id
         WHERE j.owner_type = 'chat' AND j.status = 'finished' AND u.id IS NULL`,
      )
      .all() as Array<Record<string, unknown>>;
    for (const row of finishedNoUsage) {
      const requestId = strOrNull(row.request_id) ?? strOrNull(row.owner_id);
      summary.journal_usage_missing.push(String(row.journal_id));
      if (flag(requestId, "JOURNAL_USAGE_MISSING")) summary.flagged_requests.push(requestId!);
    }

    const usageMismatch = db
      .prepare(
        `SELECT u.journal_id, COALESCE(u.request_id, j.request_id) AS request_id
         FROM usage_ledger u
         LEFT JOIN bot_call_journal j ON j.journal_id = u.journal_id
         WHERE u.journal_id IS NOT NULL
           AND (
             j.journal_id IS NULL
             OR j.status <> 'finished'
             OR j.usage_ledger_id IS NULL
             OR j.usage_ledger_id <> u.id
           )`,
      )
      .all() as Array<Record<string, unknown>>;
    for (const row of usageMismatch) {
      const requestId = strOrNull(row.request_id);
      summary.usage_journal_mismatch.push(String(row.journal_id));
      if (flag(requestId, "USAGE_JOURNAL_MISMATCH")) summary.flagged_requests.push(requestId!);
    }
    summary.flagged_requests = [...new Set(summary.flagged_requests)];
    return summary;
  });
}

export interface JournalFinishInput {
  journalId: string;
  status?: "finished" | "failed" | "unknown";
  inputTokens?: number | null;
  cachedTokens?: number | null;
  outputTokens?: number | null;
  mediaUnits?: number | null;
  estimatedUsd?: number | null;
  costKnown?: boolean;
  providerIdempotencyKey?: string | null;
  errorCode?: string | null;
  finishedAt?: string;
}

export interface ChatCompletionParams {
  requestId: string;
  fenceToken: number;
  responseJson:
    | string
    | ((ctx: { assistantMessage: BotMessageRow; extraMessages: BotMessageRow[] }) => string);
  now: string;
  /** 同 request 的其他訊息（例：tool message），在 assistant message 之前插入。 */
  beforeAssistantMessages?: BotMessageInsert[];
  assistantMessage: BotMessageInsert;
  journal?: JournalFinishInput;
  usage?: UsageLedgerEntryInput | null;
}

export type ChatCommitResult = {
  committed: boolean;
  reason?: "fence_or_owner" | "conversation_not_open";
  assistantMessage?: BotMessageRow;
  extraMessages?: BotMessageRow[];
  responseJson?: string;
  usageId?: number | null;
};

/**
 * 完成交易（§7.3 規則 6）：
 * 交易內先驗 conversation 仍 open + request CAS completed（status+fence）→ 同交易插入 tool/assistant messages、
 * journal CAS finished（必須 changes===1）、usage_ledger；任一寫入失敗或 invariant 不符整筆 rollback。
 */
export function commitBotChatCompletion(
  db: DatabaseSync,
  params: ChatCompletionParams,
  recordUsage?: (entry: UsageLedgerEntryInput) => number,
): ChatCommitResult {
  return inTransaction(db, () => {
    // owner status + attempt/fence + 有效 lease + conversation still open（P0-1）。
    const fenceCheck = checkChatAttemptFence(db, {
      requestId: params.requestId,
      fenceToken: params.fenceToken,
      now: params.now,
    });
    if (!fenceCheck.ok) {
      return {
        committed: false,
        reason: fenceCheck.reason === "conversation_not_open" ? "conversation_not_open" : "fence_or_owner",
        usageId: null,
      };
    }
    const j = params.journal;
    if (j && (j.status ?? "finished") !== "failed" && !params.usage) {
      throw new Error("CHAT_JOURNAL_USAGE_INVARIANT：finished journal 必須同交易寫入一筆 usage_ledger");
    }
    if (!j && params.usage) {
      throw new Error("CHAT_JOURNAL_USAGE_INVARIANT：usage 必須對應 journal（journal_id 不可為空）");
    }
    const info = db
      .prepare(
        `UPDATE bot_chat_requests
         SET status = 'completed', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE request_id = ? AND status = 'in_progress' AND fence_token = ?`,
      )
      .run(params.now, params.requestId, params.fenceToken);
    if (Number(info.changes) === 0) {
      return { committed: false, reason: "fence_or_owner", usageId: null };
    }
    const request = getBotChatRequestById(db, params.requestId)!;
    const extraMessages = params.beforeAssistantMessages?.length
      ? insertBotMessagesTx(db, request.conversation_id, params.beforeAssistantMessages)
      : [];
    const [assistantMessage] = insertBotMessagesTx(db, request.conversation_id, [params.assistantMessage]);
    const responseJson =
      typeof params.responseJson === "function"
        ? params.responseJson({ assistantMessage, extraMessages })
        : params.responseJson;
    db.prepare("UPDATE bot_chat_requests SET response_json = ? WHERE request_id = ?").run(
      responseJson,
      params.requestId,
    );
    let usageId: number | null = null;
    if (j) {
      const costKnown =
        j.costKnown !== false &&
        typeof j.estimatedUsd === "number" &&
        Number.isFinite(j.estimatedUsd);
      const journalInfo = db
        .prepare(
          `UPDATE bot_call_journal
           SET status = ?, input_tokens = ?, cached_tokens = ?, output_tokens = ?, media_units = ?,
               estimated_usd = ?, cost_unknown = ?, provider_idempotency_key = COALESCE(?, provider_idempotency_key),
               error_code = ?, finished_at = ?
           WHERE journal_id = ? AND status = 'started' AND fence_token = ?`,
        )
        .run(
          j.status ?? "finished",
          j.inputTokens ?? null,
          j.cachedTokens ?? null,
          j.outputTokens ?? null,
          j.mediaUnits ?? null,
          costKnown ? (j.estimatedUsd as number) : null,
          costKnown ? 0 : 1,
          j.providerIdempotencyKey ?? null,
          j.errorCode ?? null,
          j.finishedAt ?? params.now,
          j.journalId,
          params.fenceToken,
        );
      if (Number(journalInfo.changes) !== 1) {
        throw new Error("CHAT_JOURNAL_FENCE_INVARIANT：journal 不存在、非 started 或 fence 不符");
      }
    }
    if (params.usage && recordUsage && j) {
      usageId = recordUsage({ ...params.usage, journal_id: j.journalId });
      db.prepare("UPDATE bot_call_journal SET usage_ledger_id = ? WHERE journal_id = ?").run(
        usageId,
        j.journalId,
      );
    }
    return { committed: true, assistantMessage, extraMessages, responseJson, usageId };
  });
}

// ── P0-1：owner CAS journal started / stale-attempt cost settlement ─────────

export function appendBotCallJournalForChatAttempt(
  db: DatabaseSync,
  params: {
    fence: {
      requestId: string;
      fenceToken: number;
      attemptId?: string;
      tenantId?: string;
      botId?: string;
      conversationId?: string;
      now?: string;
    };
    journal: Omit<BotCallJournalInput, "journal_id"> & { journal_id?: string };
  },
): { ok: true; journalId: string } | { ok: false; reason: string } {
  return inTransaction(db, () => {
    const check = checkChatAttemptFence(db, params.fence);
    if (!check.ok) return { ok: false as const, reason: check.reason };
    const journalId = insertBotCallJournal(db, {
      ...params.journal,
      started_at: params.journal.started_at ?? params.fence.now,
    });
    return { ok: true as const, journalId };
  });
}

export function markBotCallJournalFailedNoCost(
  db: DatabaseSync,
  params: { journalId: string; errorCode: string; now?: string },
): boolean {
  const now = params.now ?? new Date().toISOString();
  const info = db
    .prepare(
      `UPDATE bot_call_journal
       SET status = 'failed', error_code = ?, cost_unknown = 0, finished_at = ?
       WHERE journal_id = ? AND status = 'started'`,
    )
    .run(params.errorCode, now, params.journalId);
  return Number(info.changes) > 0;
}

export interface SettleStaleChatAttemptParams {
  requestId: string;
  fenceToken?: number | null;
  errorCode: string;
  now: string;
  journal?: JournalFinishInput | null;
  usage?: UsageLedgerEntryInput | null;
}

/**
 * provider 已回傳但結果未 commit / post-processing 失敗 / fence 已失效時：
 * - 保留已知成本（journal finished + usage_ledger 同交易；未知成本維持 NULL）
 * - owner 只在仍屬本 attempt（fence 相符、in_progress/pending）時標 needs_reconcile；
 *   不覆蓋其他 attempt 的 completed / needs_reconcile 狀態。
 * - 零自動重試。
 */
function usageRowMismatches(
  row: Record<string, unknown>,
  expected: UsageLedgerEntryInput,
): string[] {
  const mismatches: string[] = [];
  const expectedCostKnown =
    expected.cost_unknown !== true &&
    typeof expected.estimated_usd === "number" &&
    Number.isFinite(expected.estimated_usd);
  const numericFields: Array<[string, number]> = [
    ["input_tokens", expected.input_tokens ?? 0],
    ["cached_tokens", expected.cached_tokens ?? 0],
    ["output_tokens", expected.output_tokens ?? 0],
    ["media_units", expected.media_units ?? 0],
    ["cost_unknown", expectedCostKnown ? 0 : 1],
  ];
  if (expected.bot_revision !== undefined && expected.bot_revision !== null) {
    numericFields.push(["bot_revision", expected.bot_revision]);
  }
  if (expected.call_index !== undefined && expected.call_index !== null) {
    numericFields.push(["call_index", expected.call_index]);
  }
  for (const [field, want] of numericFields) {
    const got = row[field];
    if (got === null || got === undefined || Number(got) !== want) mismatches.push(field);
  }
  const costMatches = expectedCostKnown
    ? row.estimated_usd !== null &&
      row.estimated_usd !== undefined &&
      Number(row.estimated_usd) === expected.estimated_usd
    : row.estimated_usd === null || row.estimated_usd === undefined;
  if (!costMatches) mismatches.push("estimated_usd");
  const stringFields: Array<[string, string | null]> = [
    ["role_id", expected.role_id],
    ["provider", expected.provider],
    ["model", expected.model],
    ["journal_id", expected.journal_id ?? null],
    ["actor_type", expected.actor_type ?? null],
    ["actor_id", expected.actor_id ?? null],
    ["bot_id", expected.bot_id ?? null],
    ["effective_bot_digest", expected.effective_bot_digest ?? null],
    ["resolved_model_digest", expected.resolved_model_digest ?? null],
    ["project_config_digest", expected.project_config_digest ?? null],
    ["role_execution_context_digest", expected.role_execution_context_digest ?? null],
    ["policy_digest", expected.policy_digest ?? null],
    ["purpose", expected.purpose ?? null],
    ["model_source", expected.model_source ?? null],
    ["conversation_id", expected.conversation_id ?? null],
    ["request_id", expected.request_id ?? null],
    ["proposal_id", expected.proposal_id ?? null],
    ["a2a_task_id", expected.a2a_task_id ?? null],
    ["attempt_id", expected.attempt_id ?? null],
    ["campaign_id", expected.campaign_id ?? null],
    ["task_id", expected.task_id ?? null],
  ];
  for (const [field, want] of stringFields) {
    const got = row[field];
    const gotNorm = got === null || got === undefined ? null : String(got);
    if (gotNorm !== want) mismatches.push(field);
  }
  return mismatches;
}

export interface SettleStaleChatAttemptResult {
  ownerUpdated: boolean;
  ownerStatus: string | null;
  journalUpdated: boolean;
  journalStatus: string | null;
  journalCostVerified: boolean;
  usageId: number | null;
  usageVerified: boolean;
  linkVerified: boolean;
  costSaved: boolean;
  complete: boolean;
  failures: string[];
}

/**
 * provider 已回傳但結果未 commit / post-processing 失敗 / fence 已失效時的成本救援：
 * - owner、journal、usage 各自獨立可回復，不再把三者綁在單一 transaction 互相拖垮。
 * - owner 先標 needs_reconcile（獨立）；journal 保存 estimated_usd/cost_unknown（獨立）；
 *   usage 寫入即使 journal 不可用也保留（journal_id 留空並記錄 failure，不靜默）。
 * - 每一步讀回驗證；任一缺失 `complete=false`、`costSaved=false`，呼叫端不得宣稱已保存。
 * - 零自動重試；不重呼叫 provider。
 */
export function settleStaleChatAttemptWithCost(
  db: DatabaseSync,
  params: SettleStaleChatAttemptParams,
  recordUsage?: (entry: UsageLedgerEntryInput) => number,
): SettleStaleChatAttemptResult {
  const failures: string[] = [];
  let ownerUpdated = false;
  let ownerStatus: string | null = null;

  // 1. owner 狀態救援（獨立 autocommit，失敗不影響 journal/usage 保存）
  try {
    if (params.fenceToken !== undefined && params.fenceToken !== null) {
      const info = db
        .prepare(
          `UPDATE bot_chat_requests
           SET status = 'needs_reconcile', error_code = COALESCE(error_code, ?),
               lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE request_id = ? AND status IN ('in_progress','pending') AND fence_token = ?`,
        )
        .run(params.errorCode, params.now, params.requestId, params.fenceToken);
      ownerUpdated = Number(info.changes) > 0;
    } else {
      const info = db
        .prepare(
          `UPDATE bot_chat_requests
           SET status = 'needs_reconcile', error_code = COALESCE(error_code, ?),
               lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE request_id = ? AND status IN ('in_progress','pending')`,
        )
        .run(params.errorCode, params.now, params.requestId);
      ownerUpdated = Number(info.changes) > 0;
    }
  } catch {
    failures.push("owner_update_failed");
  }
  try {
    const row = db
      .prepare("SELECT status FROM bot_chat_requests WHERE request_id = ?")
      .get(params.requestId) as Record<string, unknown> | undefined;
    ownerStatus = row ? String(row.status) : null;
    if (ownerStatus !== "needs_reconcile" && ownerStatus !== "completed") {
      failures.push("owner_not_needs_reconcile");
    }
  } catch {
    failures.push("owner_readback_failed");
  }

  // 2. journal 成本（獨立）：不存在或 update changes=0 都不得靜默
  let journalUpdated = false;
  let journalStatus: string | null = null;
  let journalCostVerified = false;
  const j = params.journal ?? null;
  if (j) {
    const costKnown =
      j.costKnown !== false && typeof j.estimatedUsd === "number" && Number.isFinite(j.estimatedUsd);
    try {
      const info = db
        .prepare(
          `UPDATE bot_call_journal
           SET status = ?, input_tokens = ?, cached_tokens = ?, output_tokens = ?, media_units = ?,
               estimated_usd = ?, cost_unknown = ?, provider_idempotency_key = COALESCE(?, provider_idempotency_key),
               error_code = COALESCE(?, error_code), finished_at = COALESCE(finished_at, ?)
           WHERE journal_id = ? AND status = 'started'`,
        )
        .run(
          j.status ?? "finished",
          j.inputTokens ?? null,
          j.cachedTokens ?? null,
          j.outputTokens ?? null,
          j.mediaUnits ?? null,
          costKnown ? (j.estimatedUsd as number) : null,
          costKnown ? 0 : 1,
          j.providerIdempotencyKey ?? null,
          j.errorCode ?? params.errorCode,
          j.finishedAt ?? params.now,
          j.journalId,
        );
      journalUpdated = Number(info.changes) > 0;
    } catch {
      failures.push("journal_update_failed");
    }
    try {
      const row = db
        .prepare(
          "SELECT status, estimated_usd, cost_unknown FROM bot_call_journal WHERE journal_id = ?",
        )
        .get(j.journalId) as Record<string, unknown> | undefined;
      if (!row) {
        failures.push("journal_missing");
      } else {
        journalStatus = String(row.status);
        const expectedStatus = j.status ?? "finished";
        const expectedUnknown = costKnown ? 0 : 1;
        const expectedCost = costKnown ? (j.estimatedUsd as number) : null;
        const costMatches = expectedCost === null
          ? row.estimated_usd === null || row.estimated_usd === undefined
          : Number(row.estimated_usd) === expectedCost;
        journalCostVerified =
          journalStatus === expectedStatus &&
          (expectedStatus === "failed"
            ? true
            : Number(row.cost_unknown) === expectedUnknown && costMatches);
        if (!journalCostVerified) failures.push("journal_cost_not_verified");
        if (!journalUpdated && !journalCostVerified) failures.push("journal_update_zero_changes");
      }
    } catch {
      failures.push("journal_readback_failed");
    }
  }

  // 3. usage（獨立）：保留穩定 logical journal key（永不以 NULL fallback）；UNIQUE(journal_id) 防重複。
  let usageId: number | null = null;
  let usageVerified = false;
  let linkVerified = false;
  const usageExpected = Boolean(params.usage && recordUsage);
  if (usageExpected) {
    const requestedJournalId = j?.journalId ?? params.usage?.journal_id ?? null;
    // 即使 journal row 暫時缺失，仍保留 caller 的 journal_id；若 caller 完全沒有 journal id，
    // 用 request/attempt/call 推導穩定 logical call key（非 NULL、可被 UNIQUE 與 reconcile 追蹤）。
    const stableJournalId =
      requestedJournalId ??
      `logical:${params.requestId}:${params.usage?.attempt_id ?? "na"}:${params.usage?.call_index ?? 1}`;
    const expectedUsage: UsageLedgerEntryInput = {
      ...params.usage!,
      journal_id: stableJournalId,
      request_id: params.usage?.request_id ?? params.requestId,
    };
    const journalExpectedStatus = j?.status ?? "finished";
    const journalRowExists = journalStatus !== null;
    const journalFinishOk = Boolean(
      j && journalRowExists && journalStatus === journalExpectedStatus && journalCostVerified,
    );
    if (j && !journalFinishOk) failures.push("usage_journal_unavailable");
    if (!journalRowExists) failures.push("usage_journal_unavailable");

    const adoptExistingUsage = (row: Record<string, unknown> | undefined): boolean => {
      if (!row) return false;
      usageId = Number(row.id);
      const mismatches = usageRowMismatches(row, expectedUsage);
      if (mismatches.length > 0) {
        failures.push(`usage_existing_mismatch:${mismatches.join(",")}`);
        usageVerified = false;
        return true;
      }
      usageVerified = true;
      return true;
    };

    // 先查同一 logical journal key（journal missing/started 也照樣查）
    try {
      const existing = db
        .prepare("SELECT * FROM usage_ledger WHERE journal_id = ?")
        .get(stableJournalId) as Record<string, unknown> | undefined;
      adoptExistingUsage(existing);
    } catch {
      failures.push("usage_lookup_failed");
    }
    if (usageId === null) {
      try {
        usageId = recordUsage!(expectedUsage);
        const row = db
          .prepare("SELECT * FROM usage_ledger WHERE id = ?")
          .get(usageId) as Record<string, unknown> | undefined;
        if (!row) {
          failures.push("usage_missing");
          usageVerified = false;
          usageId = null;
        } else {
          const mismatches = usageRowMismatches(row, expectedUsage);
          if (mismatches.length > 0) {
            failures.push(`usage_readback_mismatch:${mismatches.join(",")}`);
            usageVerified = false;
          } else {
            usageVerified = true;
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/UNIQUE constraint failed/i.test(message)) {
          // 併發救援：另一個 writer 已寫入同 logical key → 重讀並比對，不得新增第二筆。
          try {
            const existing = db
              .prepare("SELECT * FROM usage_ledger WHERE journal_id = ?")
              .get(stableJournalId) as Record<string, unknown> | undefined;
            if (!adoptExistingUsage(existing)) failures.push("usage_insert_failed");
          } catch {
            failures.push("usage_readback_failed");
          }
        } else {
          failures.push("usage_insert_failed");
          usageId = null;
        }
      }
    }

    if (usageId !== null) {
      // journal link：row 存在才可 link；missing/started 仍保留 usage.journal_id 給 reconcile。
      try {
        const journalRow = db
          .prepare("SELECT status, usage_ledger_id FROM bot_call_journal WHERE journal_id = ?")
          .get(stableJournalId) as Record<string, unknown> | undefined;
        if (!journalRow) {
          linkVerified = false;
        } else {
          try {
            db.prepare(
              "UPDATE bot_call_journal SET usage_ledger_id = COALESCE(usage_ledger_id, ?) WHERE journal_id = ?",
            ).run(usageId, stableJournalId);
          } catch {
            failures.push("journal_link_update_failed");
          }
          const linkRow = db
            .prepare("SELECT usage_ledger_id FROM bot_call_journal WHERE journal_id = ?")
            .get(stableJournalId) as Record<string, unknown> | undefined;
          linkVerified = Boolean(linkRow && Number(linkRow.usage_ledger_id) === usageId);
          if (!linkVerified) failures.push("journal_link_not_verified");
        }
      } catch {
        failures.push("usage_link_or_readback_failed");
      }
    }
  }

  const costSaved =
    failures.length === 0 &&
    (!j || journalCostVerified) &&
    (!usageExpected || (usageVerified && linkVerified));
  return {
    ownerUpdated,
    ownerStatus,
    journalUpdated,
    journalStatus,
    journalCostVerified,
    usageId,
    usageVerified,
    linkVerified,
    costSaved,
    complete: failures.length === 0,
    failures,
  };
}

// ── call journal / audit / proposals ───────────────────────────────────────

export interface BotCallJournalInput {
  journal_id?: string;
  tenant_id: string;
  owner_type: "chat" | "proposal" | "a2a_task" | "asset_job" | "headless";
  owner_id: string;
  owner_attempt_id: string;
  purpose: string;
  call_index: number;
  actor_type: "bot" | "executor" | "orchestrator" | "system";
  actor_id: string;
  bot_id?: string | null;
  effective_bot_digest?: string | null;
  resolved_model_digest?: string | null;
  project_config_digest?: string | null;
  role_execution_context_digest?: string | null;
  policy_digest?: string | null;
  route_fingerprint?: string | null;
  source_scope_json?: string | null;
  write_target_json?: string | null;
  task_id?: string | null;
  proposal_id?: string | null;
  conversation_id?: string | null;
  request_id?: string | null;
  asset_job_id?: string | null;
  provider: string;
  model: string;
  thinking?: string | null;
  max_tokens?: number | null;
  model_source: string;
  fence_token: number;
  provider_idempotency_key?: string | null;
  started_at?: string;
}

export function insertBotCallJournal(db: DatabaseSync, input: BotCallJournalInput): string {
  const journalId = input.journal_id ?? newId("jrn");
  db.prepare(
    `INSERT INTO bot_call_journal (
      journal_id, tenant_id, owner_type, owner_id, owner_attempt_id, purpose, call_index,
      actor_type, actor_id, bot_id, effective_bot_digest, resolved_model_digest,
      project_config_digest, role_execution_context_digest, policy_digest, route_fingerprint,
      source_scope_json, write_target_json, task_id, proposal_id, conversation_id,
      request_id, asset_job_id, provider, model, thinking, max_tokens, model_source,
      fence_token, status, provider_idempotency_key, started_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'started', ?, ?)`,
  ).run(
    journalId,
    input.tenant_id,
    input.owner_type,
    input.owner_id,
    input.owner_attempt_id,
    input.purpose,
    input.call_index,
    input.actor_type,
    input.actor_id,
    input.bot_id ?? null,
    input.effective_bot_digest ?? null,
    input.resolved_model_digest ?? null,
    input.project_config_digest ?? null,
    input.role_execution_context_digest ?? null,
    input.policy_digest ?? null,
    input.route_fingerprint ?? null,
    input.source_scope_json ?? null,
    input.write_target_json ?? null,
    input.task_id ?? null,
    input.proposal_id ?? null,
    input.conversation_id ?? null,
    input.request_id ?? null,
    input.asset_job_id ?? null,
    input.provider,
    input.model,
    input.thinking ?? null,
    input.max_tokens ?? null,
    input.model_source,
    input.fence_token,
    input.provider_idempotency_key ?? null,
    input.started_at ?? new Date().toISOString(),
  );
  return journalId;
}

export function insertBotAuditLog(db: DatabaseSync, input: BotAuditLogInput): number {
  const info = db
    .prepare(
      `INSERT INTO bot_audit_log (
        at, tenant_id, bot_id, effective_bot_digest, resolved_model_digest,
        project_config_digest, role_execution_context_digest, policy_digest,
        actor_type, actor_id, action, scope_key, route_fingerprint, decision,
        reason_code, detail_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.at ?? new Date().toISOString(),
      input.tenant_id,
      input.bot_id ?? null,
      input.effective_bot_digest ?? null,
      input.resolved_model_digest ?? null,
      input.project_config_digest ?? null,
      input.role_execution_context_digest ?? null,
      input.policy_digest ?? null,
      input.actor_type,
      input.actor_id ?? null,
      input.action,
      input.scope_key ?? null,
      input.route_fingerprint ?? null,
      input.decision,
      input.reason_code ?? null,
      input.detail_json ?? null,
    );
  return Number(info.lastInsertRowid);
}

export function listBotAuditLog(
  db: DatabaseSync,
  params: { tenantId: string; botId?: string; limit?: number },
): Array<Record<string, unknown>> {
  const limit = Math.max(1, Math.min(500, params.limit ?? 100));
  if (params.botId) {
    return db
      .prepare("SELECT * FROM bot_audit_log WHERE tenant_id = ? AND bot_id = ? ORDER BY id DESC LIMIT ?")
      .all(params.tenantId, params.botId, limit) as Array<Record<string, unknown>>;
  }
  return db
    .prepare("SELECT * FROM bot_audit_log WHERE tenant_id = ? ORDER BY id DESC LIMIT ?")
    .all(params.tenantId, limit) as Array<Record<string, unknown>>;
}

export type BotProposalStatus =
  | "pending"
  | "confirmed"
  | "applying"
  | "applied"
  | "rejected"
  | "expired"
  | "stale"
  | "needs_reconcile"
  | "failed";

export interface BotProposalRow {
  proposal_id: string;
  tenant_id: string;
  bot_id: string;
  bot_revision: number;
  effective_bot_digest: string;
  resolved_model_digest: string | null;
  project_config_digest: string | null;
  role_execution_context_digest: string;
  policy_digest: string;
  conversation_id: string | null;
  a2a_task_id: string | null;
  kind: string;
  scope_key: string;
  source_scope_json: string;
  write_target_json: string | null;
  profile_id: string;
  profile_revision: number;
  route_fingerprint: string;
  target_json: string;
  payload_json: string;
  confirmation_json: string;
  idempotency_digest: string;
  confirmation_digest: string | null;
  execution_digest: string | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
  grantor_principal: string | null;
  grantor_scope_json: string | null;
  grantor_route_fingerprint: string | null;
  grantor_grant_count: number;
  to_bot_id: string | null;
  to_bot_digest: string | null;
  to_resolved_model_digest: string | null;
  recipient_route_fingerprint: string | null;
  recipient_policy_digest: string | null;
  recipient_role_execution_context_digest: string | null;
  recipient_profile_id: string | null;
  recipient_profile_revision: number | null;
  idempotency_key: string;
  status: BotProposalStatus;
  attempt_id: string | null;
  attempt_no: number;
  fence_token: number;
  lease_owner: string | null;
  lease_expires_at: string | null;
  result_json: string | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
}

export function mapBotProposalRow(row: Record<string, unknown>): BotProposalRow {
  return {
    proposal_id: String(row.proposal_id),
    tenant_id: String(row.tenant_id),
    bot_id: String(row.bot_id),
    bot_revision: Number(row.bot_revision),
    effective_bot_digest: String(row.effective_bot_digest),
    resolved_model_digest: strOrNull(row.resolved_model_digest),
    project_config_digest: strOrNull(row.project_config_digest),
    role_execution_context_digest: String(row.role_execution_context_digest),
    policy_digest: String(row.policy_digest),
    conversation_id: strOrNull(row.conversation_id),
    a2a_task_id: strOrNull(row.a2a_task_id),
    kind: String(row.kind),
    scope_key: String(row.scope_key),
    source_scope_json: String(row.source_scope_json),
    write_target_json: strOrNull(row.write_target_json),
    profile_id: String(row.profile_id),
    profile_revision: Number(row.profile_revision),
    route_fingerprint: String(row.route_fingerprint),
    target_json: String(row.target_json),
    payload_json: String(row.payload_json),
    confirmation_json: String(row.confirmation_json),
    idempotency_digest: String(row.idempotency_digest),
    confirmation_digest: strOrNull(row.confirmation_digest),
    execution_digest: strOrNull(row.execution_digest),
    confirmed_by: strOrNull(row.confirmed_by),
    confirmed_at: strOrNull(row.confirmed_at),
    grantor_principal: strOrNull(row.grantor_principal),
    grantor_scope_json: strOrNull(row.grantor_scope_json),
    grantor_route_fingerprint: strOrNull(row.grantor_route_fingerprint),
    grantor_grant_count: Number(row.grantor_grant_count ?? 0),
    to_bot_id: strOrNull(row.to_bot_id),
    to_bot_digest: strOrNull(row.to_bot_digest),
    to_resolved_model_digest: strOrNull(row.to_resolved_model_digest),
    recipient_route_fingerprint: strOrNull(row.recipient_route_fingerprint),
    recipient_policy_digest: strOrNull(row.recipient_policy_digest),
    recipient_role_execution_context_digest: strOrNull(row.recipient_role_execution_context_digest),
    recipient_profile_id: strOrNull(row.recipient_profile_id),
    recipient_profile_revision: numOrNull(row.recipient_profile_revision),
    idempotency_key: String(row.idempotency_key),
    status: String(row.status) as BotProposalStatus,
    attempt_id: strOrNull(row.attempt_id),
    attempt_no: Number(row.attempt_no ?? 0),
    fence_token: Number(row.fence_token ?? 0),
    lease_owner: strOrNull(row.lease_owner),
    lease_expires_at: strOrNull(row.lease_expires_at),
    result_json: strOrNull(row.result_json),
    error_code: strOrNull(row.error_code),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    expires_at: String(row.expires_at),
  };
}

export function getBotProposalById(db: DatabaseSync, proposalId: string): BotProposalRow | null {
  const row = db.prepare("SELECT * FROM bot_proposals WHERE proposal_id = ?").get(proposalId) as
    | Record<string, unknown>
    | undefined;
  return row ? mapBotProposalRow(row) : null;
}

export function getBotProposalByKey(
  db: DatabaseSync,
  params: { tenantId: string; idempotencyKey: string },
): BotProposalRow | null {
  const row = db
    .prepare("SELECT * FROM bot_proposals WHERE tenant_id = ? AND idempotency_key = ?")
    .get(params.tenantId, params.idempotencyKey) as Record<string, unknown> | undefined;
  return row ? mapBotProposalRow(row) : null;
}

export function getDispatchBotProposalByA2ATaskId(
  db: DatabaseSync,
  params: { tenantId: string; taskId: string },
): BotProposalRow | null {
  const row = db
    .prepare(
      `SELECT * FROM bot_proposals
       WHERE tenant_id = ? AND a2a_task_id = ? AND kind = 'dispatch_a2a_task'
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(params.tenantId, params.taskId) as Record<string, unknown> | undefined;
  return row ? mapBotProposalRow(row) : null;
}

export function listBotProposals(
  db: DatabaseSync,
  params: { tenantId: string; botId?: string; status?: BotProposalStatus; limit?: number },
): BotProposalRow[] {
  const limit = Math.max(1, Math.min(200, Math.trunc(params.limit ?? 50)));
  const where = ["tenant_id = ?"];
  const values: unknown[] = [params.tenantId];
  if (params.botId) {
    where.push("bot_id = ?");
    values.push(params.botId);
  }
  if (params.status) {
    where.push("status = ?");
    values.push(params.status);
  }
  values.push(limit);
  return (
    db
      .prepare(`SELECT * FROM bot_proposals WHERE ${where.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...(values as never[])) as Array<Record<string, unknown>>
  ).map(mapBotProposalRow);
}

export interface BotProposalInsertInput {
  proposal_id?: string;
  tenant_id: string;
  bot_id: string;
  bot_revision: number;
  effective_bot_digest: string;
  role_execution_context_digest: string;
  policy_digest: string;
  kind: string;
  scope_key: string;
  source_scope_json: string;
  profile_id: string;
  profile_revision: number;
  route_fingerprint: string;
  target_json: string;
  payload_json: string;
  confirmation_json: string;
  idempotency_digest: string;
  idempotency_key: string;
  expires_at: string;
  status?: string;
  conversation_id?: string | null;
  a2a_task_id?: string | null;
  resolved_model_digest?: string | null;
  project_config_digest?: string | null;
  write_target_json?: string | null;
  to_bot_id?: string | null;
  to_bot_digest?: string | null;
  to_resolved_model_digest?: string | null;
  recipient_route_fingerprint?: string | null;
  recipient_policy_digest?: string | null;
  recipient_role_execution_context_digest?: string | null;
  recipient_profile_id?: string | null;
  recipient_profile_revision?: number | null;
}

/** Phase 1：bot_proposals 表已建立並可用（完整 proposal state machine 屬 Phase 2）。 */
export function insertBotProposal(db: DatabaseSync, input: BotProposalInsertInput): string {
  const proposalId = input.proposal_id ?? newId("prop");
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO bot_proposals (
      proposal_id, tenant_id, bot_id, bot_revision, effective_bot_digest,
      resolved_model_digest, project_config_digest, role_execution_context_digest,
      policy_digest, conversation_id, a2a_task_id, kind, scope_key, source_scope_json,
      write_target_json, profile_id, profile_revision, route_fingerprint, target_json, payload_json,
      confirmation_json, idempotency_digest, idempotency_key, status, created_at,
      updated_at, expires_at, to_bot_id, to_bot_digest, to_resolved_model_digest,
      recipient_route_fingerprint, recipient_policy_digest,
      recipient_role_execution_context_digest, recipient_profile_id, recipient_profile_revision
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    proposalId,
    input.tenant_id,
    input.bot_id,
    input.bot_revision,
    input.effective_bot_digest,
    input.resolved_model_digest ?? null,
    input.project_config_digest ?? null,
    input.role_execution_context_digest,
    input.policy_digest,
    input.conversation_id ?? null,
    input.a2a_task_id ?? null,
    input.kind,
    input.scope_key,
    input.source_scope_json,
    input.write_target_json ?? null,
    input.profile_id,
    input.profile_revision,
    input.route_fingerprint,
    input.target_json,
    input.payload_json,
    input.confirmation_json,
    input.idempotency_digest,
    input.idempotency_key,
    input.status ?? "pending",
    now,
    now,
    input.expires_at,
    input.to_bot_id ?? null,
    input.to_bot_digest ?? null,
    input.to_resolved_model_digest ?? null,
    input.recipient_route_fingerprint ?? null,
    input.recipient_policy_digest ?? null,
    input.recipient_role_execution_context_digest ?? null,
    input.recipient_profile_id ?? null,
    input.recipient_profile_revision ?? null,
  );
  return proposalId;
}

export function markBotProposalConfirmed(
  db: DatabaseSync,
  params: {
    proposalId: string;
    tenantId: string;
    botId: string;
    confirmedBy: string;
    confirmationDigest: string;
    grantor?: {
      principal: string;
      scopeJson: string;
      routeFingerprint?: string | null;
      grantCount?: number;
    };
    now?: string;
  },
): boolean {
  const now = params.now ?? new Date().toISOString();
  const grantor = params.grantor;
  const info = db
    .prepare(
      `UPDATE bot_proposals
       SET status = 'confirmed', confirmation_digest = ?, confirmed_by = ?, confirmed_at = ?,
           error_code = NULL, updated_at = ?,
           grantor_principal = COALESCE(?, grantor_principal),
           grantor_scope_json = COALESCE(?, grantor_scope_json),
           grantor_route_fingerprint = COALESCE(?, grantor_route_fingerprint),
           grantor_grant_count = COALESCE(?, grantor_grant_count)
       WHERE proposal_id = ? AND tenant_id = ? AND bot_id = ?
         AND status = 'pending' AND expires_at >= ?`,
    )
    .run(
      params.confirmationDigest,
      params.confirmedBy,
      now,
      now,
      grantor?.principal ?? null,
      grantor?.scopeJson ?? null,
      grantor?.routeFingerprint ?? null,
      grantor?.grantCount ?? null,
      params.proposalId,
      params.tenantId,
      params.botId,
      now,
    );
  return Number(info.changes) > 0;
}

export function markBotProposalRejected(
  db: DatabaseSync,
  params: { proposalId: string; tenantId: string; botId: string; rejectedBy: string; reason?: string; now?: string },
): boolean {
  const now = params.now ?? new Date().toISOString();
  const resultJson = JSON.stringify({
    rejected_by: params.rejectedBy,
    ...(params.reason ? { reason: params.reason } : {}),
  });
  const info = db
    .prepare(
      `UPDATE bot_proposals
       SET status = 'rejected', result_json = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE proposal_id = ? AND tenant_id = ? AND bot_id = ? AND status = 'pending'`,
    )
    .run(resultJson, now, params.proposalId, params.tenantId, params.botId);
  return Number(info.changes) > 0;
}

export function markBotProposalExpiredByTimeout(
  db: DatabaseSync,
  params: { proposalId: string; now?: string },
): boolean {
  const now = params.now ?? new Date().toISOString();
  const info = db
    .prepare(
      `UPDATE bot_proposals
       SET status = 'expired', error_code = COALESCE(error_code, 'PROPOSAL_EXPIRED'), updated_at = ?
       WHERE proposal_id = ? AND status = 'pending' AND expires_at < ?`,
    )
    .run(now, params.proposalId, now);
  return Number(info.changes) > 0;
}

export function markBotProposalStale(
  db: DatabaseSync,
  params: { proposalId: string; tenantId?: string; botId?: string; errorCode?: string; now?: string },
): boolean {
  const now = params.now ?? new Date().toISOString();
  const info = db
    .prepare(
      `UPDATE bot_proposals
       SET status = 'stale', error_code = COALESCE(error_code, ?), lease_owner = NULL,
           lease_expires_at = NULL, updated_at = ?
       WHERE proposal_id = ?
         AND status IN ('pending','confirmed')
         AND (? IS NULL OR tenant_id = ?)
         AND (? IS NULL OR bot_id = ?)`,
    )
    .run(
      params.errorCode ?? "PROPOSAL_STALE",
      now,
      params.proposalId,
      params.tenantId ?? null,
      params.tenantId ?? null,
      params.botId ?? null,
      params.botId ?? null,
    );
  return Number(info.changes) > 0;
}

export function claimBotProposalForApply(
  db: DatabaseSync,
  params: {
    proposalId: string;
    tenantId: string;
    botId: string;
    operator: string;
    attemptId: string;
    leaseOwner: string;
    leaseExpiresAt: string;
    confirmationDigest: string;
    executionDigest: string;
    now?: string;
  },
): boolean {
  const now = params.now ?? new Date().toISOString();
  const info = db
    .prepare(
      `UPDATE bot_proposals
       SET status = 'applying', execution_digest = ?, fence_token = fence_token + 1,
           attempt_id = ?, attempt_no = attempt_no + 1, lease_owner = ?, lease_expires_at = ?,
           error_code = NULL, updated_at = ?
       WHERE proposal_id = ? AND tenant_id = ? AND bot_id = ?
         AND status = 'confirmed' AND confirmed_by = ?
         AND confirmation_digest = ? AND expires_at >= ?`,
    )
    .run(
      params.executionDigest,
      params.attemptId,
      params.leaseOwner,
      params.leaseExpiresAt,
      now,
      params.proposalId,
      params.tenantId,
      params.botId,
      params.operator,
      params.confirmationDigest,
      now,
    );
  return Number(info.changes) > 0;
}

export function completeBotProposalApply(
  db: DatabaseSync,
  params: {
    proposalId: string;
    fenceToken: number;
    resultJson?: string | null;
    now?: string;
  },
): boolean {
  const now = params.now ?? new Date().toISOString();
  const info = db
    .prepare(
      `UPDATE bot_proposals
       SET status = 'applied', result_json = ?, error_code = NULL, lease_owner = NULL,
           lease_expires_at = NULL, updated_at = ?
       WHERE proposal_id = ? AND status = 'applying' AND fence_token = ?`,
    )
    .run(params.resultJson ?? null, now, params.proposalId, params.fenceToken);
  return Number(info.changes) > 0;
}

export function linkBotProposalA2ATask(
  db: DatabaseSync,
  params: {
    proposalId: string;
    tenantId: string;
    taskId: string;
    now?: string;
  },
): boolean {
  const now = params.now ?? new Date().toISOString();
  const info = db
    .prepare(
      `UPDATE bot_proposals
       SET a2a_task_id = ?, updated_at = ?
       WHERE proposal_id = ? AND tenant_id = ? AND status = 'applying'
         AND (a2a_task_id IS NULL OR a2a_task_id = ?)`,
    )
    .run(params.taskId, now, params.proposalId, params.tenantId, params.taskId);
  return Number(info.changes) > 0;
}

export function failBotProposalApply(
  db: DatabaseSync,
  params: {
    proposalId: string;
    fenceToken: number;
    errorCode: string;
    resultJson?: string | null;
    now?: string;
  },
): boolean {
  const now = params.now ?? new Date().toISOString();
  const info = db
    .prepare(
      `UPDATE bot_proposals
       SET status = 'failed', error_code = ?, result_json = COALESCE(?, result_json),
           lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE proposal_id = ? AND status = 'applying' AND fence_token = ?`,
    )
    .run(params.errorCode, params.resultJson ?? null, now, params.proposalId, params.fenceToken);
  return Number(info.changes) > 0;
}

export function markBotProposalNeedsReconcile(
  db: DatabaseSync,
  params: { proposalId: string; fenceToken?: number; errorCode?: string; now?: string },
): boolean {
  const now = params.now ?? new Date().toISOString();
  const info = db
    .prepare(
      `UPDATE bot_proposals
       SET status = 'needs_reconcile', error_code = COALESCE(error_code, ?),
           lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE proposal_id = ?
         AND ((status = 'applying' AND (? IS NULL OR fence_token = ?)) OR status = 'confirmed')`,
    )
    .run(
      params.errorCode ?? "PROPOSAL_NEEDS_RECONCILE",
      now,
      params.proposalId,
      params.fenceToken ?? null,
      params.fenceToken ?? null,
    );
  return Number(info.changes) > 0;
}

export function resolveBotProposalReconcile(
  db: DatabaseSync,
  params: {
    proposalId: string;
    outcome: "applied" | "failed";
    resultJson?: string | null;
    errorCode?: string | null;
    now?: string;
  },
): boolean {
  const now = params.now ?? new Date().toISOString();
  const info = db
    .prepare(
      `UPDATE bot_proposals
       SET status = ?, result_json = COALESCE(?, result_json), error_code = ?,
           lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE proposal_id = ? AND status = 'needs_reconcile'`,
    )
    .run(params.outcome, params.resultJson ?? null, params.errorCode ?? null, now, params.proposalId);
  return Number(info.changes) > 0;
}

export function markExpiredProposalLeasesNeedsReconcile(
  db: DatabaseSync,
  now = new Date().toISOString(),
): string[] {
  const rows = db
    .prepare(
      "SELECT proposal_id FROM bot_proposals WHERE status = 'applying' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?",
    )
    .all(now) as Array<Record<string, unknown>>;
  const ids: string[] = [];
  for (const row of rows) {
    const id = String(row.proposal_id);
    if (markBotProposalNeedsReconcile(db, { proposalId: id, errorCode: "LEASE_EXPIRED", now })) ids.push(id);
  }
  return ids;
}

export function expirePendingBotProposals(db: DatabaseSync, now = new Date().toISOString()): string[] {
  const rows = db
    .prepare("SELECT proposal_id FROM bot_proposals WHERE status = 'pending' AND expires_at < ?")
    .all(now) as Array<Record<string, unknown>>;
  const ids: string[] = [];
  for (const row of rows) {
    const id = String(row.proposal_id);
    if (markBotProposalExpiredByTimeout(db, { proposalId: id, now })) ids.push(id);
  }
  return ids;
}

export function reconcileBotProposalState(
  db: DatabaseSync,
  now = new Date().toISOString(),
): { expired: string[]; lease_expired: string[] } {
  return inTransaction(db, () => ({
    expired: expirePendingBotProposals(db, now),
    lease_expired: markExpiredProposalLeasesNeedsReconcile(db, now),
  }));
}
