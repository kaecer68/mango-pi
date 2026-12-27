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
