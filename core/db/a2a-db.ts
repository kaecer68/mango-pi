/**
 * Phase 3 A2A durable DB layer（flag MANGO_A2A；目前只提供 task CRUD／CAS，不呼叫 provider）。
 */
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export interface A2ATaskRow {
  task_id: string;
  tenant_id: string;
  from_bot_id: string;
  from_bot_digest: string;
  from_resolved_model_digest: string;
  to_bot_id: string;
  to_bot_digest: string;
  to_resolved_model_digest: string;
  grantor_principal: string;
  grantor_scope_json: string;
  grantor_route_fingerprint: string | null;
  grantor_grant_count: number;
  sender_policy_digest: string;
  recipient_policy_digest: string;
  sender_role_execution_context_digest: string;
  recipient_role_execution_context_digest: string;
  parent_task_id: string | null;
  hop: number;
  visited_bots_json: string;
  origin_conversation_id: string | null;
  recipient_conversation_id: string | null;
  source_scope_json: string;
  write_target_json: string | null;
  handoff_brief: string;
  requested_tools_json: string;
  requested_proposal_kinds_json: string;
  output_contract_json: string;
  artifact_grants_json: string;
  purpose: string;
  budget_json: string;
  max_calls: number;
  idempotency_digest: string;
  confirmation_digest: string;
  execution_digest: string;
  confirmed_by: string;
  confirmed_at: string;
  requires_human_confirm: number;
  status: string;
  attempt_id: string | null;
  attempt_no: number;
  fence_token: number;
  lease_owner: string | null;
  lease_expires_at: string | null;
  calls_started: number;
  pending_proposal_id: string | null;
  pending_job_id: string | null;
  idempotency_key: string;
  sender_route_fingerprint: string;
  recipient_route_fingerprint: string;
  recipient_profile_id: string;
  recipient_profile_revision: number;
  error_code: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
}

export interface A2ATaskInsertInput {
  task_id?: string;
  tenant_id: string;
  from_bot_id: string;
  from_bot_digest: string;
  from_resolved_model_digest: string;
  to_bot_id: string;
  to_bot_digest: string;
  to_resolved_model_digest: string;
  grantor_principal: string;
  grantor_scope_json: string;
  grantor_route_fingerprint?: string | null;
  grantor_grant_count?: number;
  sender_policy_digest: string;
  recipient_policy_digest: string;
  sender_role_execution_context_digest: string;
  recipient_role_execution_context_digest: string;
  parent_task_id?: string | null;
  hop?: number;
  visited_bots_json: string;
  origin_conversation_id?: string | null;
  recipient_conversation_id?: string | null;
  source_scope_json: string;
  write_target_json?: string | null;
  handoff_brief: string;
  requested_tools_json: string;
  requested_proposal_kinds_json: string;
  output_contract_json: string;
  artifact_grants_json: string;
  purpose: string;
  budget_json: string;
  max_calls: number;
  idempotency_digest: string;
  confirmation_digest: string;
  execution_digest: string;
  confirmed_by: string;
  confirmed_at: string;
  requires_human_confirm?: number;
  status?: string;
  attempt_id?: string | null;
  attempt_no?: number;
  fence_token?: number;
  lease_owner?: string | null;
  lease_expires_at?: string | null;
  calls_started?: number;
  pending_proposal_id?: string | null;
  pending_job_id?: string | null;
  idempotency_key: string;
  sender_route_fingerprint: string;
  recipient_route_fingerprint: string;
  recipient_profile_id: string;
  recipient_profile_revision: number;
  error_code?: string | null;
  now?: string;
  expires_at: string;
}

function str(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}
function strOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}
function num(value: unknown): number {
  return Number(value ?? 0);
}

export function mapA2ATaskRow(row: Record<string, unknown>): A2ATaskRow {
  return {
    task_id: str(row.task_id),
    tenant_id: str(row.tenant_id),
    from_bot_id: str(row.from_bot_id),
    from_bot_digest: str(row.from_bot_digest),
    from_resolved_model_digest: str(row.from_resolved_model_digest),
    to_bot_id: str(row.to_bot_id),
    to_bot_digest: str(row.to_bot_digest),
    to_resolved_model_digest: str(row.to_resolved_model_digest),
    grantor_principal: str(row.grantor_principal),
    grantor_scope_json: str(row.grantor_scope_json),
    grantor_route_fingerprint: strOrNull(row.grantor_route_fingerprint),
    grantor_grant_count: num(row.grantor_grant_count),
    sender_policy_digest: str(row.sender_policy_digest),
    recipient_policy_digest: str(row.recipient_policy_digest),
    sender_role_execution_context_digest: str(row.sender_role_execution_context_digest),
    recipient_role_execution_context_digest: str(row.recipient_role_execution_context_digest),
    parent_task_id: strOrNull(row.parent_task_id),
    hop: num(row.hop),
    visited_bots_json: str(row.visited_bots_json),
    origin_conversation_id: strOrNull(row.origin_conversation_id),
    recipient_conversation_id: strOrNull(row.recipient_conversation_id),
    source_scope_json: str(row.source_scope_json),
    write_target_json: strOrNull(row.write_target_json),
    handoff_brief: str(row.handoff_brief),
    requested_tools_json: str(row.requested_tools_json),
    requested_proposal_kinds_json: str(row.requested_proposal_kinds_json),
    output_contract_json: str(row.output_contract_json),
    artifact_grants_json: str(row.artifact_grants_json),
    purpose: str(row.purpose),
    budget_json: str(row.budget_json),
    max_calls: num(row.max_calls),
    idempotency_digest: str(row.idempotency_digest),
    confirmation_digest: str(row.confirmation_digest),
    execution_digest: str(row.execution_digest),
    confirmed_by: str(row.confirmed_by),
    confirmed_at: str(row.confirmed_at),
    requires_human_confirm: num(row.requires_human_confirm),
    status: str(row.status),
    attempt_id: strOrNull(row.attempt_id),
    attempt_no: num(row.attempt_no),
    fence_token: num(row.fence_token),
    lease_owner: strOrNull(row.lease_owner),
    lease_expires_at: strOrNull(row.lease_expires_at),
    calls_started: num(row.calls_started),
    pending_proposal_id: strOrNull(row.pending_proposal_id),
    pending_job_id: strOrNull(row.pending_job_id),
    idempotency_key: str(row.idempotency_key),
    sender_route_fingerprint: str(row.sender_route_fingerprint),
    recipient_route_fingerprint: str(row.recipient_route_fingerprint),
    recipient_profile_id: str(row.recipient_profile_id),
    recipient_profile_revision: num(row.recipient_profile_revision),
    error_code: strOrNull(row.error_code),
    created_at: str(row.created_at),
    updated_at: str(row.updated_at),
    expires_at: str(row.expires_at),
  };
}

export function insertA2ATask(db: DatabaseSync, input: A2ATaskInsertInput): string {
  const taskId = input.task_id ?? `task_${crypto.randomUUID()}`;
  const now = input.now ?? new Date().toISOString();
  try {
  db.prepare(
    `INSERT INTO a2a_tasks (
      task_id, tenant_id, from_bot_id, from_bot_digest, from_resolved_model_digest,
      to_bot_id, to_bot_digest, to_resolved_model_digest, grantor_principal, grantor_scope_json,
      grantor_route_fingerprint, grantor_grant_count, sender_policy_digest, recipient_policy_digest,
      sender_role_execution_context_digest, recipient_role_execution_context_digest,
      parent_task_id, hop, visited_bots_json, origin_conversation_id, recipient_conversation_id,
      source_scope_json, write_target_json, handoff_brief, requested_tools_json,
      requested_proposal_kinds_json, output_contract_json, artifact_grants_json, purpose,
      budget_json, max_calls, idempotency_digest, confirmation_digest, execution_digest,
      confirmed_by, confirmed_at, requires_human_confirm, status, attempt_id, attempt_no,
      fence_token, lease_owner, lease_expires_at, calls_started, pending_proposal_id,
      pending_job_id, idempotency_key, sender_route_fingerprint, recipient_route_fingerprint,
      recipient_profile_id, recipient_profile_revision, error_code, created_at, updated_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    taskId,
    input.tenant_id,
    input.from_bot_id,
    input.from_bot_digest,
    input.from_resolved_model_digest,
    input.to_bot_id,
    input.to_bot_digest,
    input.to_resolved_model_digest,
    input.grantor_principal,
    input.grantor_scope_json,
    input.grantor_route_fingerprint ?? null,
    input.grantor_grant_count ?? 0,
    input.sender_policy_digest,
    input.recipient_policy_digest,
    input.sender_role_execution_context_digest,
    input.recipient_role_execution_context_digest,
    input.parent_task_id ?? null,
    input.hop ?? 0,
    input.visited_bots_json,
    input.origin_conversation_id ?? null,
    input.recipient_conversation_id ?? null,
    input.source_scope_json,
    input.write_target_json ?? null,
    input.handoff_brief,
    input.requested_tools_json,
    input.requested_proposal_kinds_json,
    input.output_contract_json,
    input.artifact_grants_json,
    input.purpose,
    input.budget_json,
    input.max_calls,
    input.idempotency_digest,
    input.confirmation_digest,
    input.execution_digest,
    input.confirmed_by,
    input.confirmed_at,
    input.requires_human_confirm ?? 1,
    input.status ?? "queued",
    input.attempt_id ?? null,
    input.attempt_no ?? 0,
    input.fence_token ?? 0,
    input.lease_owner ?? null,
    input.lease_expires_at ?? null,
    input.calls_started ?? 0,
    input.pending_proposal_id ?? null,
    input.pending_job_id ?? null,
    input.idempotency_key,
    input.sender_route_fingerprint,
    input.recipient_route_fingerprint,
    input.recipient_profile_id,
    input.recipient_profile_revision,
    input.error_code ?? null,
    now,
    now,
    input.expires_at,
  );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      message.includes("UNIQUE constraint failed: a2a_tasks.tenant_id") &&
      message.includes("idempotency_key")
    ) {
      const existing = db
        .prepare(
          "SELECT task_id, idempotency_digest FROM a2a_tasks WHERE tenant_id = ? AND idempotency_key = ?",
        )
        .get(input.tenant_id, input.idempotency_key) as
        | { task_id?: unknown; idempotency_digest?: unknown }
        | undefined;
      if (existing?.task_id && existing.idempotency_digest === input.idempotency_digest) {
        return String(existing.task_id);
      }
      throw new A2ADbError(
        "A2A_IDEMPOTENCY_CONFLICT",
        "A2A task idempotency_key 已存在但 payload digest 不同",
      );
    }
    throw error;
  }
  return taskId;
}

export function getA2ATaskById(
  db: DatabaseSync,
  params: { taskId: string; tenantId?: string },
): A2ATaskRow | null {
  const row = db
    .prepare(
      `SELECT * FROM a2a_tasks WHERE task_id = ?${params.tenantId ? " AND tenant_id = ?" : ""}`,
    )
    .get(
      ...(params.tenantId
        ? [params.taskId, params.tenantId]
        : [params.taskId]),
    ) as Record<string, unknown> | undefined;
  return row ? mapA2ATaskRow(row) : null;
}

export function listA2ATasks(
  db: DatabaseSync,
  params: { tenantId: string; botId?: string; status?: string; limit?: number },
): A2ATaskRow[] {
  const limit = Math.max(1, Math.min(200, Math.trunc(params.limit ?? 50)));
  const where = ["tenant_id = ?"];
  const args: Array<string | number> = [params.tenantId];
  if (params.botId) {
    where.push("(from_bot_id = ? OR to_bot_id = ?)");
    args.push(params.botId, params.botId);
  }
  if (params.status) {
    where.push("status = ?");
    args.push(params.status);
  }
  args.push(limit);
  return (
    db
      .prepare(
        `SELECT * FROM a2a_tasks WHERE ${where.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...(args as never[])) as Array<Record<string, unknown>>
  ).map(mapA2ATaskRow);
}

/** CAS claim queued → running：fence+1、attempt+1、lease；只允許目前 status=queued。 */
export function claimA2ATaskForWorker(
  db: DatabaseSync,
  params: {
    taskId: string;
    tenantId: string;
    attemptId: string;
    leaseOwner: string;
    leaseExpiresAt: string;
    now?: string;
  },
): A2ATaskRow | null {
  const now = params.now ?? new Date().toISOString();
  const info = db
    .prepare(
      `UPDATE a2a_tasks
       SET status = 'running', fence_token = fence_token + 1, attempt_no = attempt_no + 1,
           attempt_id = ?, lease_owner = ?, lease_expires_at = ?, updated_at = ?
       WHERE task_id = ? AND tenant_id = ? AND status = 'queued'`,
    )
    .run(
      params.attemptId,
      params.leaseOwner,
      params.leaseExpiresAt,
      now,
      params.taskId,
      params.tenantId,
    );
  if (Number(info.changes) === 0) return null;
  return getA2ATaskById(db, { taskId: params.taskId, tenantId: params.tenantId });
}


export const A2A_MAX_MESSAGES_PER_TASK = 20;
export const A2A_MAX_ARTIFACTS_PER_TASK = 20;

export class A2ADbError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "A2ADbError";
    this.code = code;
  }
}

export interface A2AMessageRow {
  message_id: string;
  task_id: string;
  seq: number;
  sender_bot_id: string;
  kind: string;
  content_text: string | null;
  content_json: string | null;
  reply_to: string | null;
  created_at: string;
}

export interface A2AArtifactRow {
  artifact_id: string;
  task_id: string;
  direction: "input" | "output";
  kind: string;
  tenant_id: string;
  brand_id: string | null;
  campaign_id: string | null;
  ref_id: string;
  version_id: string;
  sha256: string;
  grant_source: "human_confirmed" | "recipient_scope";
  created_at: string;
}

function mapA2AMessageRow(row: Record<string, unknown>): A2AMessageRow {
  return {
    message_id: str(row.message_id),
    task_id: str(row.task_id),
    seq: num(row.seq),
    sender_bot_id: str(row.sender_bot_id),
    kind: str(row.kind),
    content_text: strOrNull(row.content_text),
    content_json: strOrNull(row.content_json),
    reply_to: strOrNull(row.reply_to),
    created_at: str(row.created_at),
  };
}

function mapA2AArtifactRow(row: Record<string, unknown>): A2AArtifactRow {
  return {
    artifact_id: str(row.artifact_id),
    task_id: str(row.task_id),
    direction: str(row.direction) as A2AArtifactRow["direction"],
    kind: str(row.kind),
    tenant_id: str(row.tenant_id),
    brand_id: strOrNull(row.brand_id),
    campaign_id: strOrNull(row.campaign_id),
    ref_id: str(row.ref_id),
    version_id: str(row.version_id),
    sha256: str(row.sha256),
    grant_source: str(row.grant_source) as A2AArtifactRow["grant_source"],
    created_at: str(row.created_at),
  };
}

const A2A_MESSAGE_KINDS_SET = new Set([
  "brief",
  "reply",
  "evidence",
  "rejection",
  "reconcile_note",
]);
const A2A_ARTIFACT_KINDS_SET = new Set([
  "asset_version",
  "campaign_artifact",
  "brief",
  "verdict",
]);
const A2A_MAX_MESSAGE_JSON_BYTES = 32 * 1024;
const A2A_MAX_MESSAGE_JSON_DEPTH = 8;
const FORBIDDEN_JSON_KEY_FRAGMENTS = [
  "filepath",
  "base64",
  "apikey",
  "password",
  "passwd",
  "secret",
  "token",
  "authorization",
  "cookie",
  "credential",
  "privatekey",
  "accesskey",
];
const FORBIDDEN_JSON_EXACT_KEYS = new Set(["key", "auth", "filepath"]);

function normalizeJsonKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isForbiddenJsonKey(key: string): boolean {
  const normalized = normalizeJsonKey(key);
  if (FORBIDDEN_JSON_EXACT_KEYS.has(normalized)) return true;
  return FORBIDDEN_JSON_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

function looksLikeEmbeddedSecret(value: string): boolean {
  if (value.includes("-----BEGIN ")) return true;
  if (/^data:[^;]+;base64,/i.test(value)) return true;
  const trimmed = value.trim();
  if (trimmed.length < 256 || /\s/.test(trimmed)) return false;
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) return false;
  const hasDigit = /[0-9]/.test(trimmed);
  const hasLetter = /[A-Za-z]/.test(trimmed);
  if (hasDigit && hasLetter) return true;
  return trimmed.length >= 512;
}

function assertNoForbiddenJsonKeys(value: unknown, path = "", depth = 0): void {
  if (depth > A2A_MAX_MESSAGE_JSON_DEPTH) {
    throw new A2ADbError("A2A_MESSAGE_JSON_TOO_DEEP", "content_json 巢狀深度超過上限");
  }
  if (typeof value === "string") {
    if (looksLikeEmbeddedSecret(value)) {
      throw new A2ADbError("A2A_MESSAGE_CONTENT_FORBIDDEN", `content_json value 不可含憑證或 base64（${path || "root"}）`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      assertNoForbiddenJsonKeys(value[index], `${path}[${index}]`, depth + 1);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (isForbiddenJsonKey(key)) {
        throw new A2ADbError("A2A_MESSAGE_CONTENT_FORBIDDEN", `content_json 不得含 ${path}${key}`);
      }
      assertNoForbiddenJsonKeys(nested, `${path}${key}.`, depth + 1);
    }
  }
}

export function appendA2AMessage(
  db: DatabaseSync,
  input: {
    taskId: string;
    tenantId: string;
    senderBotId: string;
    kind: string;
    contentText?: string | null;
    contentJson?: string | null;
    replyTo?: string | null;
    now?: string;
  },
): A2AMessageRow {
  if (!A2A_MESSAGE_KINDS_SET.has(input.kind)) {
    throw new A2ADbError("A2A_INVALID_MESSAGE_KIND", `未知 A2A message kind：${input.kind}`);
  }
  const contentText = input.contentText ?? null;
  const contentJson = input.contentJson ?? null;
  if (contentText === null && contentJson === null) {
    throw new A2ADbError("A2A_EMPTY_MESSAGE", "A2A message 必須有 content_text 或 content_json");
  }
  if (contentText !== null && contentText.length > 8000) {
    throw new A2ADbError("A2A_MESSAGE_TOO_LONG", "A2A message 文字上限 8000 字");
  }
  if (contentText !== null && looksLikeEmbeddedSecret(contentText)) {
    throw new A2ADbError("A2A_MESSAGE_CONTENT_FORBIDDEN", "content_text 不可含憑證或 base64");
  }
  if (contentJson !== null) {
    if (Buffer.byteLength(contentJson, "utf8") > A2A_MAX_MESSAGE_JSON_BYTES) {
      throw new A2ADbError("A2A_MESSAGE_TOO_LONG", "content_json 上限 32KB");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(contentJson) as unknown;
    } catch {
      throw new A2ADbError("A2A_INVALID_MESSAGE_JSON", "content_json 不是合法 JSON");
    }
    assertNoForbiddenJsonKeys(parsed);
  }
  const now = input.now ?? new Date().toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    const task = getA2ATaskById(db, { taskId: input.taskId, tenantId: input.tenantId });
    if (!task) throw new A2ADbError("A2A_TASK_NOT_FOUND", "找不到 A2A task");
    if (input.senderBotId !== task.from_bot_id && input.senderBotId !== task.to_bot_id) {
      throw new A2ADbError("A2A_MESSAGE_SENDER_NOT_ALLOWED", "sender 不是此 task 的參與 bot");
    }
    const countRow = db
      .prepare("SELECT COUNT(*) AS n, COALESCE(MAX(seq), 0) AS max_seq FROM a2a_messages WHERE task_id = ?")
      .get(task.task_id) as { n: number; max_seq: number };
    if (Number(countRow.n) >= A2A_MAX_MESSAGES_PER_TASK) {
      throw new A2ADbError("A2A_MESSAGE_LIMIT_EXCEEDED", "task 的 message 數已達上限");
    }
    const messageId = `msg_${crypto.randomUUID()}`;
    const seq = Number(countRow.max_seq) + 1;
    db.prepare(
      `INSERT INTO a2a_messages (
        message_id, task_id, seq, sender_bot_id, kind, content_text, content_json, reply_to, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      messageId,
      task.task_id,
      seq,
      input.senderBotId,
      input.kind,
      contentText,
      contentJson,
      input.replyTo ?? null,
      now,
    );
    db.exec("COMMIT");
    return {
      message_id: messageId,
      task_id: task.task_id,
      seq,
      sender_bot_id: input.senderBotId,
      kind: input.kind,
      content_text: contentText,
      content_json: contentJson,
      reply_to: input.replyTo ?? null,
      created_at: now,
    };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 交易已回滾
    }
    throw error;
  }
}

export function listA2AMessages(
  db: DatabaseSync,
  params: { taskId: string; tenantId: string },
): A2AMessageRow[] {
  const task = getA2ATaskById(db, { taskId: params.taskId, tenantId: params.tenantId });
  if (!task) return [];
  return (
    db
      .prepare("SELECT * FROM a2a_messages WHERE task_id = ? ORDER BY seq ASC")
      .all(task.task_id) as Array<Record<string, unknown>>
  ).map(mapA2AMessageRow);
}

export interface A2AArtifactInput {
  taskId: string;
  tenantId: string;
  direction: "input" | "output";
  kind: string;
  brandId?: string | null;
  campaignId?: string | null;
  refId: string;
  versionId: string;
  sha256: string;
  grantSource: "human_confirmed" | "recipient_scope";
  now?: string;
}

function isSafeArtifactScope(value: string | null): boolean {
  if (value === null) return true;
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) && !value.includes("..");
}

export function insertA2AArtifact(db: DatabaseSync, input: A2AArtifactInput): A2AArtifactRow {
  if (!A2A_ARTIFACT_KINDS_SET.has(input.kind)) {
    throw new A2ADbError("A2A_INVALID_ARTIFACT_KIND", `未知 A2A artifact kind：${input.kind}`);
  }
  if (input.direction !== "input" && input.direction !== "output") {
    throw new A2ADbError("A2A_INVALID_ARTIFACT_DIRECTION", "direction 必須是 input 或 output");
  }
  if (!/^[a-f0-9]{64}$/i.test(input.sha256)) {
    throw new A2ADbError("A2A_INVALID_ARTIFACT_SHA256", "artifact sha256 必須是 64 位 hex");
  }
  if (input.direction === "input" && input.grantSource !== "human_confirmed") {
    throw new A2ADbError("A2A_ARTIFACT_GRANT_SOURCE_INVALID", "input artifact 必須是 human_confirmed grant");
  }
  if (input.direction === "output" && input.grantSource !== "recipient_scope") {
    throw new A2ADbError("A2A_ARTIFACT_GRANT_SOURCE_INVALID", "output artifact 必須是 recipient_scope");
  }
  const refId = input.refId.trim();
  const versionId = input.versionId.trim();
  if (!refId || !versionId) {
    throw new A2ADbError("A2A_INVALID_ARTIFACT_REF", "artifact ref_id／version_id 必填");
  }
  if (refId.length > 512 || versionId.length > 512) {
    throw new A2ADbError("A2A_INVALID_ARTIFACT_REF", "artifact ref 長度上限 512");
  }
  const normalizedBrandId = input.brandId?.trim() || null;
  const normalizedCampaignId = input.campaignId?.trim() || null;
  if (!isSafeArtifactScope(normalizedBrandId) || !isSafeArtifactScope(normalizedCampaignId)) {
    throw new A2ADbError("A2A_INVALID_ARTIFACT_REF", "artifact scope 路徑不合法");
  }
  const now = input.now ?? new Date().toISOString();
  const sha256 = input.sha256.toLowerCase();
  db.exec("BEGIN IMMEDIATE");
  try {
    const task = getA2ATaskById(db, { taskId: input.taskId, tenantId: input.tenantId });
    if (!task) throw new A2ADbError("A2A_TASK_NOT_FOUND", "找不到 A2A task");
    if (input.tenantId !== task.tenant_id) {
      throw new A2ADbError("A2A_CROSS_TENANT", "artifact tenant 必須與 task tenant 相同");
    }
    const brandId = normalizedBrandId;
    const campaignId = normalizedCampaignId;
    if (input.direction === "input") {
      let grants: Array<Record<string, unknown>> = [];
      try {
        const parsed = JSON.parse(task.artifact_grants_json) as unknown;
        if (Array.isArray(parsed)) grants = parsed.filter((g) => g && typeof g === "object") as Array<Record<string, unknown>>;
      } catch {
        grants = [];
      }
      const matched = grants.some((grant) => {
        return (
          grant.kind === input.kind &&
          grant.tenant_id === input.tenantId &&
          (grant.brand_id ?? null) === brandId &&
          (grant.campaign_id ?? null) === campaignId &&
          grant.ref_id === refId &&
          grant.version_id === versionId &&
          String(grant.sha256 ?? "").toLowerCase() === sha256
        );
      });
      if (!matched) {
        throw new A2ADbError("A2A_ARTIFACT_NOT_GRANTED", "input artifact 不在 task 的明確 grant 中");
      }
    }
    const countRow = db
      .prepare("SELECT COUNT(*) AS n FROM a2a_artifacts WHERE task_id = ?")
      .get(task.task_id) as { n: number };
    if (Number(countRow.n) >= A2A_MAX_ARTIFACTS_PER_TASK) {
      throw new A2ADbError("A2A_ARTIFACT_LIMIT_EXCEEDED", "task 的 artifact 數已達上限");
    }
    const artifactId = `art_${crypto.randomUUID()}`;
    db.prepare(
      `INSERT INTO a2a_artifacts (
        artifact_id, task_id, direction, kind, tenant_id, brand_id, campaign_id,
        ref_id, version_id, sha256, grant_source, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      artifactId,
      task.task_id,
      input.direction,
      input.kind,
      input.tenantId,
      brandId,
      campaignId,
      refId,
      versionId,
      sha256,
      input.grantSource,
      now,
    );
    db.exec("COMMIT");
    return {
      artifact_id: artifactId,
      task_id: task.task_id,
      direction: input.direction,
      kind: input.kind,
      tenant_id: input.tenantId,
      brand_id: brandId,
      campaign_id: campaignId,
      ref_id: refId,
      version_id: versionId,
      sha256,
      grant_source: input.grantSource,
      created_at: now,
    };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 交易已回滾
    }
    throw error;
  }
}

export function listA2AArtifacts(
  db: DatabaseSync,
  params: { taskId: string; tenantId: string; direction?: "input" | "output" },
): A2AArtifactRow[] {
  const task = getA2ATaskById(db, { taskId: params.taskId, tenantId: params.tenantId });
  if (!task) return [];
  const rows = params.direction
    ? db
        .prepare("SELECT * FROM a2a_artifacts WHERE task_id = ? AND direction = ? ORDER BY created_at ASC, rowid ASC")
        .all(task.task_id, params.direction)
    : db
        .prepare("SELECT * FROM a2a_artifacts WHERE task_id = ? ORDER BY created_at ASC, rowid ASC")
        .all(task.task_id);
  return (rows as Array<Record<string, unknown>>).map(mapA2AArtifactRow);
}
