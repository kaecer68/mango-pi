/**
 * Phase 3 A2A server 內部 broker／worker 基礎（flag MANGO_A2A；不暴露 HTTP endpoint）。
 *
 * - claim：先由注入的 snapshot guard 重算 sender/recipient 並比對 execution_digest，再 CAS queued→running。
 * - 每次模型呼叫：同一交易內 calls_started++（fence + max_calls 硬上限）並插入 started call journal。
 * - lease 到期：reconcile 掃描只標 needs_reconcile；不自動重試、不重建 attempt。
 */
import type { DatabaseSync } from "node:sqlite";
import {
  claimA2ATaskForWorker,
  getA2ATaskById,
  type A2ATaskRow,
} from "../db/a2a-db";
import { insertBotCallJournal } from "../db/bot-db";

export class A2ABrokerError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "A2ABrokerError";
    this.status = status;
    this.code = code;
  }
}

export type A2ATaskSnapshotGuardResult =
  | { ok: true; executionDigest: string }
  | { ok: false; code: string; message: string };

export type A2ATaskSnapshotGuard = (task: A2ATaskRow) => A2ATaskSnapshotGuardResult;

export type ClaimA2ATaskResult =
  | { outcome: "claimed"; task: A2ATaskRow; executionDigest: string }
  | { outcome: "not_found" }
  | { outcome: "not_claimable"; task: A2ATaskRow }
  | { outcome: "stale"; task: A2ATaskRow; code: string; message: string };

function markTaskStale(
  db: DatabaseSync,
  params: { taskId: string; tenantId: string; code: string; now: string },
): A2ATaskRow | null {
  db.prepare(
    `UPDATE a2a_tasks
     SET status = 'stale', error_code = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
     WHERE task_id = ? AND tenant_id = ? AND status = 'queued'`,
  ).run(params.code, params.now, params.taskId, params.tenantId);
  return getA2ATaskById(db, { taskId: params.taskId, tenantId: params.tenantId });
}

export function claimA2ATaskWithGuards(
  db: DatabaseSync,
  params: {
    tenantId: string;
    taskId: string;
    attemptId: string;
    leaseOwner: string;
    leaseExpiresAt: string;
    guard: A2ATaskSnapshotGuard;
    now?: string;
  },
): ClaimA2ATaskResult {
  const now = params.now ?? new Date().toISOString();
  const task = getA2ATaskById(db, { taskId: params.taskId, tenantId: params.tenantId });
  if (!task) return { outcome: "not_found" };
  if (task.status !== "queued") return { outcome: "not_claimable", task };
  const checked = params.guard(task);
  if (!checked.ok) {
    const stale = markTaskStale(db, {
      taskId: task.task_id,
      tenantId: task.tenant_id,
      code: checked.code,
      now,
    });
    return {
      outcome: "stale",
      task: stale ?? task,
      code: checked.code,
      message: checked.message,
    };
  }
  if (
    checked.executionDigest !== task.confirmation_digest ||
    checked.executionDigest !== task.execution_digest
  ) {
    const stale = markTaskStale(db, {
      taskId: task.task_id,
      tenantId: task.tenant_id,
      code: "A2A_TASK_STALE",
      now,
    });
    return {
      outcome: "stale",
      task: stale ?? task,
      code: "A2A_TASK_STALE",
      message: "執行 digest 與確認 digest 不一致。",
    };
  }
  const claimed = claimA2ATaskForWorker(db, {
    taskId: task.task_id,
    tenantId: task.tenant_id,
    attemptId: params.attemptId,
    leaseOwner: params.leaseOwner,
    leaseExpiresAt: params.leaseExpiresAt,
    now,
  });
  if (!claimed) {
    const current = getA2ATaskById(db, { taskId: task.task_id, tenantId: task.tenant_id });
    if (!current) return { outcome: "not_found" };
    return { outcome: "not_claimable", task: current };
  }
  return { outcome: "claimed", task: claimed, executionDigest: checked.executionDigest };
}

/** running 且 lease 已過期 → needs_reconcile（零自動重試）。回傳受影響列數。 */
export function reconcileExpiredA2ATaskLeases(
  db: DatabaseSync,
  params: { tenantId?: string; now?: string } = {},
): number {
  const now = params.now ?? new Date().toISOString();
  const where = [
    "status = 'running'",
    "lease_expires_at IS NOT NULL",
    "lease_expires_at < ?",
  ];
  const args: string[] = [now, now];
  if (params.tenantId) {
    where.push("tenant_id = ?");
    args.push(params.tenantId);
  }
  const info = db
    .prepare(
      `UPDATE a2a_tasks
       SET status = 'needs_reconcile', error_code = COALESCE(error_code, 'A2A_LEASE_EXPIRED'),
           lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE ${where.join(" AND ")}`,
    )
    .run(...args);
  return Number(info.changes);
}

export interface BeginA2ATaskCallInput {
  taskId: string;
  tenantId: string;
  attemptId: string;
  fenceToken: number;
  provider: string;
  model: string;
  thinking?: string | null;
  maxTokens?: number | null;
  modelSource: string;
  projectConfigDigest?: string | null;
  providerIdempotencyKey?: string | null;
  now?: string;
}

/** 同交易：CAS calls_started++（status=running/fence 相符且 <max_calls）＋ insert journal started。 */
export function beginA2ATaskCall(
  db: DatabaseSync,
  input: BeginA2ATaskCallInput,
): { task: A2ATaskRow; journalId: string; callIndex: number } {
  const now = input.now ?? new Date().toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = getA2ATaskById(db, { taskId: input.taskId, tenantId: input.tenantId });
    if (!current) {
      throw new A2ABrokerError(404, "A2A_TASK_NOT_FOUND", "找不到 A2A task。");
    }
    if (current.status !== "running") {
      throw new A2ABrokerError(409, "A2A_TASK_NOT_RUNNING", `A2A task 狀態為 ${current.status}，不可呼叫模型。`);
    }
    if (current.fence_token !== input.fenceToken || current.attempt_id !== input.attemptId) {
      throw new A2ABrokerError(409, "A2A_FENCE_MISMATCH", "A2A task fence 或 attempt 已失效。");
    }
    if (current.calls_started >= current.max_calls) {
      throw new A2ABrokerError(409, "BUDGET_EXCEEDED", "A2A task 已達 max_calls 上限。");
    }
    const info = db
      .prepare(
        `UPDATE a2a_tasks
         SET calls_started = calls_started + 1, updated_at = ?
         WHERE task_id = ? AND tenant_id = ? AND status = 'running'
           AND fence_token = ? AND attempt_id = ? AND calls_started < max_calls`,
      )
      .run(
        now,
        input.taskId,
        input.tenantId,
        input.fenceToken,
        input.attemptId,
      );
    if (Number(info.changes) === 0) {
      throw new A2ABrokerError(409, "A2A_FENCE_MISMATCH", "A2A task calls_started CAS 失敗。");
    }
    const after = getA2ATaskById(db, { taskId: input.taskId, tenantId: input.tenantId });
    if (!after) {
      throw new A2ABrokerError(404, "A2A_TASK_NOT_FOUND", "找不到 A2A task。");
    }
    const callIndex = after.calls_started;
    const journalId = insertBotCallJournal(db, {
      tenant_id: after.tenant_id,
      owner_type: "a2a_task",
      owner_id: after.task_id,
      owner_attempt_id: input.attemptId,
      purpose: after.purpose,
      call_index: callIndex,
      actor_type: "bot",
      actor_id: after.to_bot_id,
      bot_id: after.to_bot_id,
      effective_bot_digest: after.to_bot_digest,
      resolved_model_digest: after.to_resolved_model_digest,
      project_config_digest: input.projectConfigDigest ?? null,
      role_execution_context_digest: after.recipient_role_execution_context_digest,
      policy_digest: after.recipient_policy_digest,
      route_fingerprint: after.recipient_route_fingerprint,
      source_scope_json: after.source_scope_json,
      write_target_json: after.write_target_json,
      task_id: after.task_id,
      proposal_id: after.pending_proposal_id,
      conversation_id: after.recipient_conversation_id,
      provider: input.provider,
      model: input.model,
      thinking: input.thinking ?? null,
      max_tokens: input.maxTokens ?? null,
      model_source: input.modelSource,
      fence_token: after.fence_token,
      provider_idempotency_key: input.providerIdempotencyKey ?? null,
      started_at: now,
    });
    db.exec("COMMIT");
    return { task: after, journalId, callIndex };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 交易已回滾
    }
    throw error;
  }
}


export interface A2ATaskCallUsage {
  input_tokens?: number | null;
  cached_tokens?: number | null;
  output_tokens?: number | null;
  media_units?: number | null;
  estimated_usd?: number | null;
}

export function finishA2ATaskCall(
  db: DatabaseSync,
  params: {
    journalId: string;
    tenantId: string;
    taskId: string;
    attemptId: string;
    fenceToken: number;
    status: "finished" | "failed" | "unknown";
    usage?: A2ATaskCallUsage | null;
    errorCode?: string | null;
    now?: string;
  },
): boolean {
  const now = params.now ?? new Date().toISOString();
  const usage = params.usage ?? null;
  const estimated = usage?.estimated_usd;
  const costUnknown =
    typeof estimated === "number" && Number.isFinite(estimated) ? 0 : 1;
  const info = db
    .prepare(
      `UPDATE bot_call_journal
       SET status = ?, input_tokens = ?, cached_tokens = ?, output_tokens = ?, media_units = ?,
           estimated_usd = ?, cost_unknown = ?, error_code = ?, finished_at = ?
       WHERE journal_id = ? AND tenant_id = ? AND task_id = ? AND owner_type = 'a2a_task'
         AND owner_id = ? AND owner_attempt_id = ? AND fence_token = ? AND status = 'started'`,
    )
    .run(
      params.status,
      usage?.input_tokens ?? null,
      usage?.cached_tokens ?? null,
      usage?.output_tokens ?? null,
      usage?.media_units ?? null,
      typeof estimated === "number" && Number.isFinite(estimated) ? estimated : null,
      costUnknown,
      params.errorCode ?? null,
      now,
      params.journalId,
      params.tenantId,
      params.taskId,
      params.taskId,
      params.attemptId,
      params.fenceToken,
    );
  return Number(info.changes) > 0;
}

function transitionRunningA2ATask(
  db: DatabaseSync,
  params: {
    taskId: string;
    tenantId: string;
    attemptId: string;
    fenceToken: number;
    status: "completed" | "failed" | "needs_reconcile";
    errorCode?: string | null;
    now?: string;
  },
): boolean {
  const now = params.now ?? new Date().toISOString();
  const info = db
    .prepare(
      `UPDATE a2a_tasks
       SET status = ?, error_code = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE task_id = ? AND tenant_id = ? AND status = 'running' AND fence_token = ? AND attempt_id = ?`,
    )
    .run(
      params.status,
      params.errorCode ?? null,
      now,
      params.taskId,
      params.tenantId,
      params.fenceToken,
      params.attemptId,
    );
  return Number(info.changes) > 0;
}

export function completeA2ATask(
  db: DatabaseSync,
  params: {
    taskId: string;
    tenantId: string;
    attemptId: string;
    fenceToken: number;
    now?: string;
  },
): boolean {
  return transitionRunningA2ATask(db, { ...params, status: "completed" });
}

export function failA2ATask(
  db: DatabaseSync,
  params: {
    taskId: string;
    tenantId: string;
    attemptId: string;
    fenceToken: number;
    errorCode: string;
    now?: string;
  },
): boolean {
  return transitionRunningA2ATask(db, { ...params, status: "failed" });
}

export function transitionWaitingApprovalA2ATask(
  db: DatabaseSync,
  params: {
    tenantId: string;
    taskId: string;
    proposalId: string;
    outcome: "completed" | "waiting_job" | "failed" | "stale" | "cancelled";
    jobId?: string | null;
    errorCode?: string | null;
    now?: string;
  },
): boolean {
  const now = params.now ?? new Date().toISOString();
  const status =
    params.outcome === "completed"
      ? "completed"
      : params.outcome === "waiting_job"
        ? "waiting_job"
        : params.outcome === "stale"
          ? "stale"
          : params.outcome === "cancelled"
            ? "cancelled"
            : "failed";
  const pendingJobId =
    params.outcome === "waiting_job" ? (params.jobId ?? null) : null;
  if (params.outcome === "waiting_job" && !pendingJobId) return false;
  const info = db
    .prepare(
      `UPDATE a2a_tasks
       SET status = ?, pending_proposal_id = NULL, pending_job_id = ?,
           error_code = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE task_id = ? AND tenant_id = ? AND status = 'waiting_approval'
         AND pending_proposal_id = ?`,
    )
    .run(
      status,
      pendingJobId,
      params.outcome === "completed" || params.outcome === "waiting_job"
        ? null
        : (params.errorCode ?? null),
      now,
      params.taskId,
      params.tenantId,
      params.proposalId,
    );
  return Number(info.changes) > 0;
}

export function syncWaitingJobA2ATaskFromAssetJob(
  db: DatabaseSync,
  params: {
    tenantId: string;
    taskId: string;
    jobId: string;
    jobStatus: string;
    errorCode?: string | null;
    now?: string;
  },
): boolean {
  const now = params.now ?? new Date().toISOString();
  let outcome: "completed" | "failed" | "needs_reconcile" | null = null;
  let errorCode: string | null = null;
  if (params.jobStatus === "committed") {
    outcome = "completed";
  } else if (params.jobStatus === "cancelled") {
    outcome = "failed";
    errorCode = "JOB_CANCELLED";
  } else if (params.jobStatus === "failed" || params.jobStatus === "quarantined") {
    outcome = "failed";
    errorCode = params.jobStatus === "quarantined" ? "JOB_QA_BLOCKED" : "JOB_FAILED";
  } else if (params.jobStatus === "needs_reconcile") {
    outcome = "needs_reconcile";
    errorCode = params.errorCode ?? "JOB_NEEDS_RECONCILE";
  }
  if (!outcome) return false;
  const info =
    outcome === "needs_reconcile"
      ? db
          .prepare(
            `UPDATE a2a_tasks
             SET status = 'needs_reconcile', pending_proposal_id = NULL,
                 error_code = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
             WHERE task_id = ? AND tenant_id = ? AND status = 'waiting_job' AND pending_job_id = ?`,
          )
          .run(errorCode, now, params.taskId, params.tenantId, params.jobId)
      : db
          .prepare(
            `UPDATE a2a_tasks
             SET status = ?, pending_job_id = NULL, pending_proposal_id = NULL,
                 error_code = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
             WHERE task_id = ? AND tenant_id = ? AND status IN ('waiting_job','needs_reconcile')
               AND pending_job_id = ?`,
          )
          .run(outcome, errorCode, now, params.taskId, params.tenantId, params.jobId);
  return Number(info.changes) > 0;
}

export function markRunningA2ATaskNeedsReconcile(
  db: DatabaseSync,
  params: {
    taskId: string;
    tenantId: string;
    attemptId: string;
    fenceToken: number;
    errorCode: string;
    now?: string;
  },
): boolean {
  return transitionRunningA2ATask(db, { ...params, status: "needs_reconcile" });
}
