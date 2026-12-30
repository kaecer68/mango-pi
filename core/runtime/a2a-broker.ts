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
import {
  getBotProposalById,
  insertBotCallJournal,
  markBotProposalExpiredByTimeout,
  markBotProposalStale,
} from "../db/bot-db";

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
  | { ok: false; code: string; message: string; retryable?: boolean };

export type A2ATaskSnapshotGuard = (task: A2ATaskRow) => A2ATaskSnapshotGuardResult;

export type ClaimA2ATaskResult =
  | { outcome: "claimed"; task: A2ATaskRow; executionDigest: string }
  | { outcome: "not_found" }
  | { outcome: "not_claimable"; task: A2ATaskRow }
  | { outcome: "stale"; task: A2ATaskRow; code: string; message: string }
  | { outcome: "expired"; task: A2ATaskRow; code: string; message: string };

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

export type A2AParentDispatchContextResult =
  | { ok: true; parentHop: number; visitedBots: string[] }
  | { ok: false; code: string; message: string };

/** nested dispatch 共用解析：parent 必須同 tenant 存在，sender 必須是 parent task 的參與 bot。 */
export function resolveA2AParentDispatchContext(
  db: DatabaseSync,
  params: { tenantId: string; parentTaskId: string; senderBotId: string },
): A2AParentDispatchContextResult {
  const parent = getA2ATaskById(db, {
    taskId: params.parentTaskId,
    tenantId: params.tenantId,
  });
  if (!parent) {
    return { ok: false, code: "A2A_PARENT_NOT_FOUND", message: "找不到 parent A2A task" };
  }
  if (parent.from_bot_id !== params.senderBotId && parent.to_bot_id !== params.senderBotId) {
    return {
      ok: false,
      code: "A2A_PARENT_NOT_PARTICIPANT",
      message: "sender 不是 parent A2A task 的參與 bot",
    };
  }
  let visitedBots: string[] = [];
  try {
    const parsed = JSON.parse(parent.visited_bots_json) as unknown;
    if (Array.isArray(parsed)) {
      visitedBots = parsed.filter((item): item is string => typeof item === "string");
    }
  } catch {
    visitedBots = [];
  }
  return { ok: true, parentHop: parent.hop, visitedBots };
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
  if (task.expires_at <= now) {
    db.prepare(
      `UPDATE a2a_tasks
       SET status = 'expired', error_code = 'A2A_TASK_EXPIRED', lease_owner = NULL,
           lease_expires_at = NULL, updated_at = ?
       WHERE task_id = ? AND tenant_id = ? AND status = 'queued'`,
    ).run(now, task.task_id, task.tenant_id);
    const expired = getA2ATaskById(db, { taskId: task.task_id, tenantId: task.tenant_id }) ?? task;
    return { outcome: "expired", task: expired, code: "A2A_TASK_EXPIRED", message: "A2A task 已超過 TTL。" };
  }
  const checked = params.guard(task);
  if (!checked.ok) {
    if (checked.retryable) {
      return { outcome: "not_claimable", task };
    }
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

function jobIdFromProposalResult(resultJson: string | null): string | null {
  if (!resultJson) return null;
  try {
    const parsed = JSON.parse(resultJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    for (const key of ["job_id", "asset_job_id", "pending_job_id"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * waiting_approval sweep：linked proposal 已到終態或 task 已過 TTL 時同步 task。
 * 不自動重試、不執行 proposal；只把停滯狀態收斂成可稽核終態。
 */
export function reconcileWaitingApprovalA2ATasks(
  db: DatabaseSync,
  params: { tenantId?: string; now?: string } = {},
): number {
  const now = params.now ?? new Date().toISOString();
  const where = ["status = 'waiting_approval'"];
  const args: string[] = [];
  if (params.tenantId) {
    where.push("tenant_id = ?");
    args.push(params.tenantId);
  }
  const rows = db
    .prepare(`SELECT * FROM a2a_tasks WHERE ${where.join(" AND ")} ORDER BY created_at ASC`)
    .all(...(args as never[])) as Array<Record<string, unknown>>;
  let changed = 0;
  for (const raw of rows) {
    const task = getA2ATaskById(db, {
      taskId: String(raw.task_id ?? ""),
      tenantId: String(raw.tenant_id ?? ""),
    });
    if (!task || task.status !== "waiting_approval") continue;
    if (task.expires_at <= now) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const info = db
          .prepare(
            `UPDATE a2a_tasks
             SET status = 'expired', pending_proposal_id = NULL, error_code = 'A2A_TASK_EXPIRED',
                 lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
             WHERE task_id = ? AND tenant_id = ? AND status = 'waiting_approval'`,
          )
          .run(now, task.task_id, task.tenant_id);
        if (Number(info.changes) > 0 && task.pending_proposal_id) {
          const proposal = getBotProposalById(db, task.pending_proposal_id);
          if (proposal && (proposal.status === "pending" || proposal.status === "confirmed")) {
            markBotProposalStale(db, {
              proposalId: proposal.proposal_id,
              tenantId: proposal.tenant_id,
              botId: proposal.bot_id,
              errorCode: "A2A_TASK_EXPIRED",
              now,
            });
          }
        }
        db.exec("COMMIT");
        if (Number(info.changes) > 0) changed += 1;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // 交易已回滾
        }
        throw error;
      }
      continue;
    }
    if (!task.pending_proposal_id) {
      const info = db
        .prepare(
          `UPDATE a2a_tasks
           SET status = 'failed', error_code = 'RECIPIENT_PROPOSAL_MISSING',
               lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE task_id = ? AND tenant_id = ? AND status = 'waiting_approval'`,
        )
        .run(now, task.task_id, task.tenant_id);
      if (Number(info.changes) > 0) changed += 1;
      continue;
    }
    let proposal = getBotProposalById(db, task.pending_proposal_id);
    if (!proposal || proposal.tenant_id !== task.tenant_id) {
      const info = db
        .prepare(
          `UPDATE a2a_tasks
           SET status = 'failed', pending_proposal_id = NULL, error_code = 'RECIPIENT_PROPOSAL_MISSING',
               lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE task_id = ? AND tenant_id = ? AND status = 'waiting_approval'
             AND pending_proposal_id = ?`,
        )
        .run(now, task.task_id, task.tenant_id, task.pending_proposal_id);
      if (Number(info.changes) > 0) changed += 1;
      continue;
    }
    if (proposal.status === "pending" && proposal.expires_at < now) {
      markBotProposalExpiredByTimeout(db, { proposalId: proposal.proposal_id, now });
      proposal = getBotProposalById(db, proposal.proposal_id);
    }
    if (!proposal) continue;
    if (
      proposal.status === "pending" ||
      proposal.status === "confirmed" ||
      proposal.status === "applying"
    ) {
      continue;
    }
    if (proposal.status === "needs_reconcile") {
      const info = db
        .prepare(
          `UPDATE a2a_tasks
           SET status = 'needs_reconcile', pending_proposal_id = NULL,
               error_code = COALESCE(error_code, 'RECIPIENT_PROPOSAL_NEEDS_RECONCILE'),
               lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE task_id = ? AND tenant_id = ? AND status = 'waiting_approval'
             AND pending_proposal_id = ?`,
        )
        .run(now, task.task_id, task.tenant_id, task.pending_proposal_id);
      if (Number(info.changes) > 0) changed += 1;
      continue;
    }
    let outcome:
      | "completed"
      | "waiting_job"
      | "needs_reconcile"
      | "failed"
      | "stale"
      | null = null;
    let errorCode: string | null = null;
    let jobId: string | null = null;
    if (proposal.status === "applied") {
      jobId = jobIdFromProposalResult(proposal.result_json);
      if (!jobId) {
        outcome = "completed";
      } else {
        const jobRow = db
          .prepare(
            "SELECT id FROM asset_jobs WHERE id = ? AND tenant_id = ? AND proposal_id = ?",
          )
          .get(jobId, task.tenant_id, proposal.proposal_id) as { id?: unknown } | undefined;
        if (jobRow?.id) {
          outcome = "waiting_job";
        } else {
          jobId = null;
          outcome = "needs_reconcile";
          errorCode = "RECIPIENT_PROPOSAL_JOB_MISSING";
        }
      }
    } else if (proposal.status === "expired") {
      outcome = "failed";
      errorCode = "RECIPIENT_PROPOSAL_EXPIRED";
    } else if (proposal.status === "rejected") {
      outcome = "failed";
      errorCode = "RECIPIENT_PROPOSAL_REJECTED";
    } else if (proposal.status === "stale") {
      outcome = "stale";
      errorCode = "RECIPIENT_PROPOSAL_STALE";
    } else if (proposal.status === "failed") {
      outcome = "failed";
      errorCode = "RECIPIENT_PROPOSAL_FAILED";
    }
    if (!outcome) continue;
    const synced = transitionWaitingApprovalA2ATask(db, {
      tenantId: task.tenant_id,
      taskId: task.task_id,
      proposalId: task.pending_proposal_id,
      outcome,
      ...(jobId ? { jobId } : {}),
      ...(errorCode ? { errorCode } : {}),
      now,
    });
    if (synced) changed += 1;
  }
  return changed;
}

/**
 * H3 waiting_job sweep：terminal／needs_reconcile job 立即同步；job 缺失或 pending_job_id 不符
 * 收斂成 needs_reconcile；task 過 TTL 時把仍在執行的 job 也標 needs_reconcile（保留
 * reconcile_from_status、遞增 fence_token），避免 task 永久卡 waiting_job。不自動重試付費。
 */
export function reconcileWaitingJobA2ATasks(
  db: DatabaseSync,
  params: { tenantId?: string; now?: string } = {},
): number {
  const now = params.now ?? new Date().toISOString();
  const where = ["status = 'waiting_job'"];
  const args: string[] = [];
  if (params.tenantId) {
    where.push("tenant_id = ?");
    args.push(params.tenantId);
  }
  const rows = db
    .prepare(`SELECT * FROM a2a_tasks WHERE ${where.join(" AND ")} ORDER BY created_at ASC`)
    .all(...(args as never[])) as Array<Record<string, unknown>>;
  let changed = 0;
  const terminal = new Set(["committed", "quarantined", "failed", "cancelled"]);
  for (const raw of rows) {
    const taskId = typeof raw.task_id === "string" ? raw.task_id : "";
    const tenantId = typeof raw.tenant_id === "string" ? raw.tenant_id : "";
    if (!taskId || !tenantId) continue;
    const pendingJobId =
      typeof raw.pending_job_id === "string" && raw.pending_job_id ? raw.pending_job_id : null;
    if (!pendingJobId) {
      const info = db
        .prepare(
          `UPDATE a2a_tasks
           SET status = 'needs_reconcile', pending_job_id = NULL, error_code = 'A2A_JOB_MISSING',
               lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE task_id = ? AND tenant_id = ? AND status = 'waiting_job' AND pending_job_id IS NULL`,
        )
        .run(now, taskId, tenantId);
      if (Number(info.changes) > 0) changed += 1;
      continue;
    }
    const job = db
      .prepare(
        `SELECT id, status, a2a_task_id, error_code, reconcile_from_status, updated_at
         FROM asset_jobs WHERE id = ? AND tenant_id = ?`,
      )
      .get(pendingJobId, tenantId) as
      | {
          id?: unknown;
          status?: unknown;
          a2a_task_id?: unknown;
          error_code?: unknown;
          reconcile_from_status?: unknown;
          updated_at?: unknown;
        }
      | undefined;
    if (!job || job.a2a_task_id !== taskId) {
      const info = db
        .prepare(
          `UPDATE a2a_tasks
           SET status = 'needs_reconcile', pending_job_id = NULL, error_code = 'A2A_JOB_MISSING',
               lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE task_id = ? AND tenant_id = ? AND status = 'waiting_job' AND pending_job_id = ?`,
        )
        .run(now, taskId, tenantId, pendingJobId);
      if (Number(info.changes) > 0) changed += 1;
      continue;
    }
    const jobStatus = typeof job.status === "string" ? job.status : "";
    if (terminal.has(jobStatus) || jobStatus === "needs_reconcile") {
      const synced = syncWaitingJobA2ATaskFromAssetJob(db, {
        tenantId,
        taskId,
        jobId: pendingJobId,
        jobStatus,
        errorCode:
          typeof job.error_code === "string" && job.error_code
            ? job.error_code
            : jobStatus === "needs_reconcile"
              ? "JOB_NEEDS_RECONCILE"
              : null,
        now,
      });
      if (synced) changed += 1;
      continue;
    }
    if (typeof raw.expires_at !== "string" || raw.expires_at > now) continue;
    // N3：近期仍有狀態更新（可能是 active runner／長 adapter call）先不殺，避免錯殺。
    const jobUpdatedMs =
      typeof job.updated_at === "string" ? Date.parse(job.updated_at) : Number.NaN;
    if (Number.isFinite(jobUpdatedMs) && Date.parse(now) - jobUpdatedMs < 5 * 60_000) {
      continue;
    }
    // waiting_job TTL 到了：停止非終態 job（不重試付費），task 收斂 needs_reconcile。
    db.exec("BEGIN IMMEDIATE");
    try {
      const jobUpdate = db
        .prepare(
          `UPDATE asset_jobs
           SET status = 'needs_reconcile',
               reconcile_from_status = COALESCE(reconcile_from_status, ?),
               fence_token = COALESCE(fence_token, 0) + 1,
               error_code = 'A2A_TASK_EXPIRED', error_message = ?, updated_at = ?
           WHERE id = ? AND tenant_id = ? AND status = ?`,
        )
        .run(
          jobStatus,
          "A2A task 在 waiting_job 超過 TTL；停止 job 並交由人工對帳。",
          now,
          pendingJobId,
          tenantId,
          jobStatus,
        );
      let synced = false;
      if (Number(jobUpdate.changes) > 0) {
        db.prepare("INSERT INTO asset_job_events (job_id, at, status, detail_json) VALUES (?, ?, ?, ?)")
          .run(
            pendingJobId,
            now,
            "needs_reconcile",
            JSON.stringify({ from: jobStatus, reason: "A2A_TASK_EXPIRED" }),
          );
        // N3：只有真的成功把 job 轉成 needs_reconcile 才同步 task；UPDATE 0 列（並行 committed／changed）
        // 不再誤寫 task；下一個 sweep 會依實際 job 狀態同步。
        synced = syncWaitingJobA2ATaskFromAssetJob(db, {
          tenantId,
          taskId,
          jobId: pendingJobId,
          jobStatus: "needs_reconcile",
          errorCode: "A2A_TASK_EXPIRED",
          now,
        });
      }
      db.exec("COMMIT");
      if (Number(jobUpdate.changes) > 0 || synced) changed += 1;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // 交易已回滾
      }
      throw error;
    }
  }
  return changed;
}

/** running 且 lease 已過期 → needs_reconcile（零自動重試）。回傳受影響列數。 */
export function reconcileA2ATaskWorkerState(
  db: DatabaseSync,
  params: { tenantId?: string; now?: string } = {},
): {
  expired_leases: number;
  orphaned_journals: number;
  waiting_approval_synced: number;
  waiting_job_synced: number;
} {
  const now = params.now ?? new Date().toISOString();
  const expiredLeases = reconcileExpiredA2ATaskLeases(db, { ...params, now });
  const waitingApprovalSynced = reconcileWaitingApprovalA2ATasks(db, { ...params, now });
  const waitingJobSynced = reconcileWaitingJobA2ATasks(db, { ...params, now });
  const tenantClause = params.tenantId ? "AND j.tenant_id = ?" : "";
  const rows = db
    .prepare(
      `SELECT j.*, t.status AS task_status, t.lease_expires_at AS task_lease_expires_at
       FROM bot_call_journal j
       JOIN a2a_tasks t ON t.task_id = j.owner_id AND t.tenant_id = j.tenant_id
       WHERE j.owner_type = 'a2a_task' AND j.status = 'started' ${tenantClause}`,
    )
    .all(...(params.tenantId ? [params.tenantId] : [])) as Array<Record<string, unknown>>;
  let orphaned = 0;
  for (const row of rows) {
    const taskStatus = typeof row.task_status === "string" ? row.task_status : "";
    const leaseExpired =
      typeof row.task_lease_expires_at === "string" && row.task_lease_expires_at <= now;
    if (taskStatus === "running" && !leaseExpired) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      const info = db
        .prepare(
          `UPDATE bot_call_journal
           SET status = 'unknown', cost_unknown = 1,
               error_code = COALESCE(error_code, 'A2A_CALL_INTERRUPTED'),
               finished_at = COALESCE(finished_at, ?)
           WHERE journal_id = ? AND status = 'started'`,
        )
        .run(now, String(row.journal_id ?? ""));
      if (Number(info.changes) === 0) {
        db.exec("ROLLBACK");
        continue;
      }
      const usageId = insertA2AUsageLedgerRow(db, row, {
        tenantId: String(row.tenant_id ?? params.tenantId ?? ""),
        taskId: String(row.owner_id ?? row.task_id ?? ""),
        usage: null,
        costUnknown: true,
        estimatedUsd: null,
        now,
      });
      db.prepare("UPDATE bot_call_journal SET usage_ledger_id = ? WHERE journal_id = ?").run(
        usageId,
        String(row.journal_id ?? ""),
      );
      db.exec("COMMIT");
      orphaned += 1;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // 交易已回滾
      }
      throw error;
    }
  }
  return {
    expired_leases: expiredLeases,
    orphaned_journals: orphaned,
    waiting_approval_synced: waitingApprovalSynced,
    waiting_job_synced: waitingJobSynced,
  };
}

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
    if (current.expires_at <= now) {
      throw new A2ABrokerError(409, "A2A_TASK_EXPIRED", "A2A task 已超過 TTL，不可再呼叫模型。");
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

function insertA2AUsageLedgerRow(
  db: DatabaseSync,
  journal: Record<string, unknown>,
  params: {
    tenantId: string;
    taskId: string;
    usage: A2ATaskCallUsage | null;
    costUnknown: boolean;
    estimatedUsd: number | null;
    now: string;
  },
): number {
  const sourceScopeJson = typeof journal.source_scope_json === "string" ? journal.source_scope_json : null;
  let campaignId: string | null = null;
  if (sourceScopeJson) {
    try {
      const source = JSON.parse(sourceScopeJson) as Record<string, unknown>;
      const raw = source.campaignId ?? source.campaign_id ?? source.campaign;
      campaignId = typeof raw === "string" && raw.trim() ? raw.trim() : null;
    } catch {
      campaignId = null;
    }
  }
  const actorType = typeof journal.actor_type === "string" ? journal.actor_type : null;
  const actorId = typeof journal.actor_id === "string" ? journal.actor_id : null;
  const botId = typeof journal.bot_id === "string" ? journal.bot_id : null;
  const roleId = actorId ?? botId ?? "a2a";
  const info = db
    .prepare(
      `INSERT INTO usage_ledger (
        timestamp, campaign_id, task_id, role_id, provider, model,
        input_tokens, cached_tokens, output_tokens, media_units, estimated_usd,
        actor_type, actor_id, bot_id, bot_revision, effective_bot_digest,
        resolved_model_digest, project_config_digest, role_execution_context_digest,
        policy_digest, purpose, model_source, conversation_id, request_id,
        proposal_id, a2a_task_id, attempt_id, call_index, journal_id, cost_unknown
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      params.now,
      campaignId,
      params.taskId,
      roleId,
      String(journal.provider ?? ""),
      String(journal.model ?? ""),
      params.usage?.input_tokens ?? 0,
      params.usage?.cached_tokens ?? 0,
      params.usage?.output_tokens ?? 0,
      params.usage?.media_units ?? 0,
      params.costUnknown ? null : params.estimatedUsd,
      actorType,
      actorId,
      botId,
      null,
      typeof journal.effective_bot_digest === "string" ? journal.effective_bot_digest : null,
      typeof journal.resolved_model_digest === "string" ? journal.resolved_model_digest : null,
      typeof journal.project_config_digest === "string" ? journal.project_config_digest : null,
      typeof journal.role_execution_context_digest === "string"
        ? journal.role_execution_context_digest
        : null,
      typeof journal.policy_digest === "string" ? journal.policy_digest : null,
      typeof journal.purpose === "string" ? journal.purpose : null,
      typeof journal.model_source === "string" ? journal.model_source : null,
      typeof journal.conversation_id === "string" ? journal.conversation_id : null,
      typeof journal.request_id === "string" ? journal.request_id : null,
      typeof journal.proposal_id === "string" ? journal.proposal_id : null,
      params.taskId,
      typeof journal.owner_attempt_id === "string" ? journal.owner_attempt_id : null,
      typeof journal.call_index === "number" ? journal.call_index : null,
      typeof journal.journal_id === "string" ? journal.journal_id : null,
      params.costUnknown ? 1 : 0,
    );
  return Number(info.lastInsertRowid);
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
  const estimatedUsd =
    typeof estimated === "number" && Number.isFinite(estimated) && estimated >= 0 ? estimated : null;
  const costUnknown = estimatedUsd === null ? 1 : 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    const journal = db
      .prepare(
        `SELECT * FROM bot_call_journal
         WHERE journal_id = ? AND tenant_id = ? AND task_id = ? AND owner_type = 'a2a_task'
           AND owner_id = ? AND owner_attempt_id = ? AND fence_token = ? AND status = 'started'`,
      )
      .get(
        params.journalId,
        params.tenantId,
        params.taskId,
        params.taskId,
        params.attemptId,
        params.fenceToken,
      ) as Record<string, unknown> | undefined;
    if (!journal) {
      db.exec("ROLLBACK");
      return false;
    }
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
        estimatedUsd,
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
    if (Number(info.changes) === 0) {
      db.exec("ROLLBACK");
      return false;
    }
    const usageId = insertA2AUsageLedgerRow(db, journal, {
      tenantId: params.tenantId,
      taskId: params.taskId,
      usage,
      costUnknown: costUnknown === 1,
      estimatedUsd,
      now,
    });
    db.prepare("UPDATE bot_call_journal SET usage_ledger_id = ? WHERE journal_id = ?").run(
      usageId,
      params.journalId,
    );
    db.exec("COMMIT");
    return true;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 交易已回滾
    }
    throw error;
  }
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
    outcome: "completed" | "waiting_job" | "needs_reconcile" | "failed" | "stale" | "cancelled";
    fenceToken?: number;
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
        : params.outcome === "needs_reconcile"
          ? "needs_reconcile"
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
         AND pending_proposal_id = ?
         AND (? IS NULL OR fence_token = ?)`,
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
      params.fenceToken ?? null,
      params.fenceToken ?? null,
    );
  return Number(info.changes) > 0;
}

export type CancelA2ATaskResult =
  | { ok: true; task: A2ATaskRow }
  | { ok: false; status: number; code: string; message: string; task?: A2ATaskRow };

/** 人明確取消：只允許 queued／waiting_approval；running／waiting_job 走各自 reconcile/cancel 路徑。 */
export function cancelA2ATask(
  db: DatabaseSync,
  params: {
    tenantId: string;
    taskId: string;
    actor?: string | null;
    reason?: string | null;
    fenceToken?: number;
    now?: string;
  },
): CancelA2ATaskResult {
  const now = params.now ?? new Date().toISOString();
  const task = getA2ATaskById(db, { taskId: params.taskId, tenantId: params.tenantId });
  if (!task) {
    return { ok: false, status: 404, code: "A2A_TASK_NOT_FOUND", message: "找不到 A2A task" };
  }
  if (task.status === "cancelled") return { ok: true, task };
  if (task.status === "waiting_approval" && task.pending_proposal_id) {
    const pendingProposal = getBotProposalById(db, task.pending_proposal_id);
    if (
      pendingProposal &&
      (pendingProposal.status === "applying" ||
        pendingProposal.status === "applied" ||
        pendingProposal.status === "needs_reconcile")
    ) {
      return {
        ok: false,
        status: 409,
        code: "A2A_TASK_NOT_CANCELLABLE",
        message: `linked proposal 狀態為 ${pendingProposal.status}，不可取消 task`,
        task,
      };
    }
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    let changed = false;
    if (task.status === "queued") {
      const info = db
        .prepare(
          `UPDATE a2a_tasks
           SET status = 'cancelled', error_code = 'A2A_TASK_CANCELLED', updated_at = ?
           WHERE task_id = ? AND tenant_id = ? AND status = 'queued'`,
        )
        .run(now, task.task_id, task.tenant_id);
      changed = Number(info.changes) > 0;
    } else if (task.status === "waiting_approval" && task.pending_proposal_id) {
      changed = transitionWaitingApprovalA2ATask(db, {
        tenantId: task.tenant_id,
        taskId: task.task_id,
        proposalId: task.pending_proposal_id,
        outcome: "cancelled",
        ...(params.fenceToken !== undefined ? { fenceToken: params.fenceToken } : {}),
        errorCode: "A2A_TASK_CANCELLED",
        now,
      });
      if (changed) {
        const proposal = getBotProposalById(db, task.pending_proposal_id);
        if (proposal && (proposal.status === "pending" || proposal.status === "confirmed")) {
          markBotProposalStale(db, {
            proposalId: proposal.proposal_id,
            tenantId: proposal.tenant_id,
            botId: proposal.bot_id,
            errorCode: "A2A_TASK_CANCELLED",
            now,
          });
        }
      }
    }
    if (!changed) {
      db.exec("ROLLBACK");
      const current = getA2ATaskById(db, { taskId: task.task_id, tenantId: task.tenant_id }) ?? task;
      if (current.status === "cancelled") return { ok: true, task: current };
      return {
        ok: false,
        status: 409,
        code: "A2A_TASK_NOT_CANCELLABLE",
        message: `A2A task 狀態為 ${current.status}，不可取消`,
        task: current,
      };
    }
    db.exec("COMMIT");
    return {
      ok: true,
      task: getA2ATaskById(db, { taskId: task.task_id, tenantId: task.tenant_id }) ?? task,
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

export function markWaitingJobA2ATaskStaleFromAssetJob(
  db: DatabaseSync,
  params: {
    tenantId: string;
    taskId: string;
    jobId: string;
    errorCode?: string | null;
    now?: string;
  },
): boolean {
  const now = params.now ?? new Date().toISOString();
  const info = db
    .prepare(
      `UPDATE a2a_tasks
       SET status = 'stale', pending_proposal_id = NULL, pending_job_id = NULL,
           error_code = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE task_id = ? AND tenant_id = ? AND pending_job_id = ?
         AND status IN ('waiting_job','needs_reconcile')`,
    )
    .run(
      params.errorCode ?? "A2A_TASK_STALE",
      now,
      params.taskId,
      params.tenantId,
      params.jobId,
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
