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
  actor_type: "user" | "bot" | "executor" | "system";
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

export function claimBotChatRequest(
  db: DatabaseSync,
  params: { requestId: string; attemptId: string; leaseOwner: string; leaseExpiresAt: string; now?: string },
): BotChatRequestRow | null {
  const now = params.now ?? new Date().toISOString();
  const info = db
    .prepare(
      `UPDATE bot_chat_requests
       SET status = 'in_progress', fence_token = fence_token + 1, attempt_id = ?,
           attempt_no = attempt_no + 1, lease_owner = ?, lease_expires_at = ?, updated_at = ?
       WHERE request_id = ? AND status = 'pending'`,
    )
    .run(params.attemptId, params.leaseOwner, params.leaseExpiresAt, now, params.requestId);
  if (Number(info.changes) === 0) return null;
  return getBotChatRequestById(db, params.requestId);
}

/**
 * 寫 user message，且在 ticket 交易內以 fence_token 條件確認 owner 仍是這個 attempt。
 * 回傳 false = fence 不符（零 provider 呼叫）。
 */
export function appendChatUserMessageWithFence(
  db: DatabaseSync,
  params: {
    requestId: string;
    fenceToken: number;
    conversationId: string;
    message: Omit<BotMessageInsert, "request_id" | "message_seq" | "role">;
  },
): BotMessageRow | null {
  return inTransaction(db, () => {
    const row = db
      .prepare("SELECT status, fence_token FROM bot_chat_requests WHERE request_id = ?")
      .get(params.requestId) as { status?: string; fence_token?: number } | undefined;
    if (!row || row.status !== "in_progress" || Number(row.fence_token) !== params.fenceToken) {
      return null;
    }
    const messages = insertBotMessagesTx(db, params.conversationId, [
      {
        ...params.message,
        request_id: params.requestId,
        message_seq: 0,
        role: "user",
      },
    ]);
    return messages[0] ?? null;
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
       SET status = 'needs_reconcile', error_code = COALESCE(?, error_code), updated_at = ?
       WHERE request_id = ? AND status IN ('in_progress','pending')`,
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

/**
 * 完成交易（§7.3 規則 6）：
 * request CAS completed（status+fence）→ 同交易插入 tool/assistant messages、journal finished、
 * usage_ledger；任一寫入失敗整筆 rollback（owner 之後由 reconcile 標 needs_reconcile）。
 */
export function commitBotChatCompletion(
  db: DatabaseSync,
  params: ChatCompletionParams,
  recordUsage?: (entry: UsageLedgerEntryInput) => number,
): {
  committed: boolean;
  assistantMessage?: BotMessageRow;
  extraMessages?: BotMessageRow[];
  responseJson?: string;
  usageId?: number | null;
} {
  return inTransaction(db, () => {
    const info = db
      .prepare(
        `UPDATE bot_chat_requests
         SET status = 'completed', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE request_id = ? AND status = 'in_progress' AND fence_token = ?`,
      )
      .run(params.now, params.requestId, params.fenceToken);
    if (Number(info.changes) === 0) {
      return { committed: false, usageId: null };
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
    if (params.journal) {
      const j = params.journal;
      const costKnown =
        j.costKnown !== false &&
        typeof j.estimatedUsd === "number" &&
        Number.isFinite(j.estimatedUsd);
      db.prepare(
        `UPDATE bot_call_journal
         SET status = ?, input_tokens = ?, cached_tokens = ?, output_tokens = ?, media_units = ?,
             estimated_usd = ?, cost_unknown = ?, provider_idempotency_key = COALESCE(?, provider_idempotency_key),
             error_code = ?, finished_at = ?
         WHERE journal_id = ? AND status = 'started'`,
      ).run(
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
      );
    }
    if (params.usage && recordUsage) {
      usageId = recordUsage({ ...params.usage, journal_id: params.journal?.journalId ?? params.usage.journal_id ?? null });
      if (params.journal) {
        db.prepare("UPDATE bot_call_journal SET usage_ledger_id = ? WHERE journal_id = ?").run(
          usageId,
          params.journal.journalId,
        );
      }
    }
    return { committed: true, assistantMessage, extraMessages, responseJson, usageId };
  });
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
  resolved_model_digest?: string | null;
  project_config_digest?: string | null;
}

/** Phase 1：bot_proposals 表已建立並可用（完整 proposal state machine 屬 Phase 2）。 */
export function insertBotProposal(db: DatabaseSync, input: BotProposalInsertInput): string {
  const proposalId = input.proposal_id ?? newId("prop");
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO bot_proposals (
      proposal_id, tenant_id, bot_id, bot_revision, effective_bot_digest,
      resolved_model_digest, project_config_digest, role_execution_context_digest,
      policy_digest, conversation_id, kind, scope_key, source_scope_json,
      profile_id, profile_revision, route_fingerprint, target_json, payload_json,
      confirmation_json, idempotency_digest, idempotency_key, status, created_at,
      updated_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    input.kind,
    input.scope_key,
    input.source_scope_json,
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
  );
  return proposalId;
}
