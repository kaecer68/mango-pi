import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./helpers/test-utils";
import { getA2ATaskById, insertA2ATask, type A2ATaskInsertInput } from "../core/db/a2a-db";
import {
  A2ABrokerError,
  beginA2ATaskCall,
  cancelA2ATask,
  claimA2ATaskWithGuards,
  reconcileA2ATaskWorkerState,
  reconcileExpiredA2ATaskLeases,
  reconcileWaitingApprovalA2ATasks,
  resolveA2AParentDispatchContext,
  syncWaitingJobA2ATaskFromAssetJob,
  transitionWaitingApprovalA2ATask,
} from "../core/runtime/a2a-broker";
import { getBotProposalById, insertBotProposal } from "../core/db/bot-db";

const schemaSql = fs.readFileSync(
  path.join(repoRoot(), "core", "db", "schema.sql"),
  "utf8",
);

function makeDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  return db;
}

function taskInput(overrides: Partial<A2ATaskInsertInput> = {}): A2ATaskInsertInput {
  return {
    tenant_id: "demo-tenant",
    from_bot_id: "orchestrator",
    from_bot_digest: "a".repeat(64),
    from_resolved_model_digest: "b".repeat(64),
    to_bot_id: "role:copywriter",
    to_bot_digest: "c".repeat(64),
    to_resolved_model_digest: "d".repeat(64),
    grantor_principal: "owner-1",
    grantor_scope_json: JSON.stringify({ tenant: "demo-tenant" }),
    grantor_route_fingerprint: "1".repeat(64),
    grantor_grant_count: 1,
    sender_policy_digest: "e".repeat(64),
    recipient_policy_digest: "f".repeat(64),
    sender_role_execution_context_digest: "2".repeat(64),
    recipient_role_execution_context_digest: "3".repeat(64),
    visited_bots_json: JSON.stringify(["orchestrator", "role:copywriter"]),
    source_scope_json: JSON.stringify({ tenant: "demo-tenant", page: "/home" }),
    handoff_brief: "請整理本週文案方向",
    requested_tools_json: JSON.stringify(["inspect_asset"]),
    requested_proposal_kinds_json: JSON.stringify(["update_s4_copy"]),
    output_contract_json: JSON.stringify({ kind: "proposal", max_items: 1 }),
    artifact_grants_json: JSON.stringify([]),
    purpose: "execute",
    budget_json: JSON.stringify({ max_cost_usd: 1, max_calls: 2 }),
    max_calls: 2,
    idempotency_digest: "9".repeat(64),
    confirmation_digest: "8".repeat(64),
    execution_digest: "8".repeat(64),
    confirmed_by: "owner-1",
    confirmed_at: "2026-12-27T00:00:00.000Z",
    idempotency_key: "idem-a2a-broker-1",
    sender_route_fingerprint: "7".repeat(64),
    recipient_route_fingerprint: "6".repeat(64),
    recipient_profile_id: "content-collab",
    recipient_profile_revision: 2,
    expires_at: "2099-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function insertWaitingProposal(
  db: DatabaseSync,
  proposalId: string,
  taskId: string,
  expiresAt = "2099-01-01T00:00:00.000Z",
): string {
  return insertBotProposal(db, {
    proposal_id: proposalId,
    tenant_id: "demo-tenant",
    bot_id: "role:copywriter",
    bot_revision: 1,
    effective_bot_digest: "a".repeat(64),
    role_execution_context_digest: "b".repeat(64),
    policy_digest: "c".repeat(64),
    kind: "update_s4_copy",
    scope_key: "scope-a2a",
    source_scope_json: JSON.stringify({ tenant: "demo-tenant", page: "/verify" }),
    profile_id: "content-collab",
    profile_revision: 2,
    route_fingerprint: "d".repeat(64),
    target_json: JSON.stringify({ kind: "campaign_artifact" }),
    payload_json: JSON.stringify({}),
    confirmation_json: JSON.stringify({ type: "json_preview" }),
    idempotency_digest: "e".repeat(64),
    idempotency_key: `idem-${proposalId}`,
    expires_at: expiresAt,
    status: "pending",
    a2a_task_id: taskId,
  });
}

describe("Phase 3 A2A broker：claim guard、call inbox 與 lease reconcile", () => {
  it("claim 先驗 execution_digest；成功後 fence/attempt 遞增，第二次 claim 不可重入", () => {
    const db = makeDb();
    try {
      const taskId = insertA2ATask(db, taskInput());
      const first = claimA2ATaskWithGuards(db, {
        tenantId: "demo-tenant",
        taskId,
        attemptId: "att-1",
        leaseOwner: "worker-1",
        leaseExpiresAt: "2099-01-01T00:05:00.000Z",
        guard: (task) => ({ ok: true, executionDigest: task.confirmation_digest }),
      });
      expect(first.outcome).toBe("claimed");
      if (first.outcome !== "claimed") throw new Error("not claimed");
      expect(first.task.status).toBe("running");
      expect(first.task.fence_token).toBe(1);
      expect(first.task.attempt_no).toBe(1);
      expect(first.task.attempt_id).toBe("att-1");

      const second = claimA2ATaskWithGuards(db, {
        tenantId: "demo-tenant",
        taskId,
        attemptId: "att-2",
        leaseOwner: "worker-2",
        leaseExpiresAt: "2099-01-01T00:05:00.000Z",
        guard: (task) => ({ ok: true, executionDigest: task.confirmation_digest }),
      });
      expect(second.outcome).toBe("not_claimable");
      expect(getA2ATaskById(db, { taskId })?.fence_token).toBe(1);
    } finally {
      db.close();
    }
  });

  it("guard 失敗或 digest 不符 → task stale，零 claim", () => {
    const db = makeDb();
    try {
      const id1 = insertA2ATask(db, taskInput({ idempotency_key: "idem-stale-1" }));
      const stale = claimA2ATaskWithGuards(db, {
        tenantId: "demo-tenant",
        taskId: id1,
        attemptId: "att-1",
        leaseOwner: "worker-1",
        leaseExpiresAt: "2099-01-01T00:05:00.000Z",
        guard: () => ({ ok: false, code: "A2A_TASK_STALE", message: "recipient 已改變" }),
      });
      expect(stale.outcome).toBe("stale");
      expect(getA2ATaskById(db, { taskId: id1 })?.status).toBe("stale");
      expect(getA2ATaskById(db, { taskId: id1 })?.error_code).toBe("A2A_TASK_STALE");
      expect(getA2ATaskById(db, { taskId: id1 })?.fence_token).toBe(0);

      const id2 = insertA2ATask(db, taskInput({ idempotency_key: "idem-stale-2" }));
      const mismatch = claimA2ATaskWithGuards(db, {
        tenantId: "demo-tenant",
        taskId: id2,
        attemptId: "att-1",
        leaseOwner: "worker-1",
        leaseExpiresAt: "2099-01-01T00:05:00.000Z",
        guard: () => ({ ok: true, executionDigest: "0".repeat(64) }),
      });
      expect(mismatch.outcome).toBe("stale");
      expect(getA2ATaskById(db, { taskId: id2 })?.status).toBe("stale");
    } finally {
      db.close();
    }
  });

  it("beginA2ATaskCall：calls_started 與 journal 同交易；max_calls 硬上限、fence 不符零副作用", () => {
    const db = makeDb();
    try {
      const taskId = insertA2ATask(db, taskInput());
      const claimed = claimA2ATaskWithGuards(db, {
        tenantId: "demo-tenant",
        taskId,
        attemptId: "att-1",
        leaseOwner: "worker-1",
        leaseExpiresAt: "2099-01-01T00:05:00.000Z",
        guard: (task) => ({ ok: true, executionDigest: task.confirmation_digest }),
      });
      if (claimed.outcome !== "claimed") throw new Error("not claimed");
      const fence = claimed.task.fence_token;

      const first = beginA2ATaskCall(db, {
        taskId,
        tenantId: "demo-tenant",
        attemptId: "att-1",
        fenceToken: fence,
        provider: "custom-openai",
        model: "m-chat",
        modelSource: "bot_binding",
        projectConfigDigest: "p".repeat(64),
      });
      expect(first.callIndex).toBe(1);
      expect(first.task.calls_started).toBe(1);
      const journal = db
        .prepare("SELECT * FROM bot_call_journal WHERE journal_id = ?")
        .get(first.journalId) as Record<string, unknown>;
      expect(journal.owner_type).toBe("a2a_task");
      expect(journal.owner_id).toBe(taskId);
      expect(journal.task_id).toBe(taskId);
      expect(journal.fence_token).toBe(fence);
      expect(journal.call_index).toBe(1);
      expect(journal.status).toBe("started");
      expect(journal.actor_id).toBe("role:copywriter");
      expect(journal.effective_bot_digest).toBe("c".repeat(64));

      const second = beginA2ATaskCall(db, {
        taskId,
        tenantId: "demo-tenant",
        attemptId: "att-1",
        fenceToken: fence,
        provider: "custom-openai",
        model: "m-chat",
        modelSource: "bot_binding",
      });
      expect(second.task.calls_started).toBe(2);
      expect(
        () =>
          beginA2ATaskCall(db, {
            taskId,
            tenantId: "demo-tenant",
            attemptId: "att-1",
            fenceToken: fence,
            provider: "custom-openai",
            model: "m-chat",
            modelSource: "bot_binding",
          }),
      ).toThrowError(A2ABrokerError);
      try {
        beginA2ATaskCall(db, {
          taskId,
          tenantId: "demo-tenant",
          attemptId: "att-1",
          fenceToken: fence,
          provider: "custom-openai",
          model: "m-chat",
          modelSource: "bot_binding",
        });
        throw new Error("expected BUDGET_EXCEEDED");
      } catch (error) {
        expect(error).toBeInstanceOf(A2ABrokerError);
        expect((error as A2ABrokerError).code).toBe("BUDGET_EXCEEDED");
      }
      expect(getA2ATaskById(db, { taskId })?.calls_started).toBe(2);
      const count = db
        .prepare("SELECT COUNT(*) AS n FROM bot_call_journal WHERE task_id = ?")
        .get(taskId) as { n: number };
      expect(count.n).toBe(2);

      try {
        beginA2ATaskCall(db, {
          taskId,
          tenantId: "demo-tenant",
          attemptId: "att-1",
          fenceToken: fence + 1,
          provider: "custom-openai",
          model: "m-chat",
          modelSource: "bot_binding",
        });
        throw new Error("expected A2A_FENCE_MISMATCH");
      } catch (error) {
        expect(error).toBeInstanceOf(A2ABrokerError);
        expect((error as A2ABrokerError).code).toBe("A2A_FENCE_MISMATCH");
      }
      expect(getA2ATaskById(db, { taskId })?.calls_started).toBe(2);
      const countAfter = db
        .prepare("SELECT COUNT(*) AS n FROM bot_call_journal WHERE task_id = ?")
        .get(taskId) as { n: number };
      expect(countAfter.n).toBe(2);
    } finally {
      db.close();
    }
  });

  it("lease 到期只標 needs_reconcile（不自動重試）；未到期 leave running", () => {
    const db = makeDb();
    try {
      const expiredId = insertA2ATask(db, taskInput({ idempotency_key: "idem-lease-1" }));
      const futureId = insertA2ATask(db, taskInput({ idempotency_key: "idem-lease-2" }));
      const now = "2026-12-27T01:00:00.000Z";
      for (const id of [expiredId, futureId]) {
        const claimed = claimA2ATaskWithGuards(db, {
          tenantId: "demo-tenant",
          taskId: id,
          attemptId: "att-1",
          leaseOwner: "worker-1",
          leaseExpiresAt: id === expiredId ? "2026-12-27T00:59:00.000Z" : "2026-12-27T01:05:00.000Z",
          guard: (task) => ({ ok: true, executionDigest: task.confirmation_digest }),
          now,
        });
        expect(claimed.outcome).toBe("claimed");
      }
      expect(reconcileExpiredA2ATaskLeases(db, { tenantId: "demo-tenant", now })).toBe(1);
      const expired = getA2ATaskById(db, { taskId: expiredId });
      expect(expired?.status).toBe("needs_reconcile");
      expect(expired?.error_code).toBe("A2A_LEASE_EXPIRED");
      expect(expired?.lease_owner).toBeNull();
      expect(getA2ATaskById(db, { taskId: futureId })?.status).toBe("running");
      expect(reconcileExpiredA2ATaskLeases(db, { tenantId: "demo-tenant", now })).toBe(0);
    } finally {
      db.close();
    }
  });
});


describe("Phase 3 A2A：waiting_approval／waiting_job 與 linked 結果回寫", () => {
  it("waiting_approval → waiting_job（pending_job_id）；job committed → completed", () => {
    const db = makeDb();
    try {
      const taskId = insertA2ATask(
        db,
        taskInput({
          idempotency_key: "idem-wait-job-1",
          status: "waiting_approval",
          pending_proposal_id: "prop-1",
        }),
      );
      expect(
        transitionWaitingApprovalA2ATask(db, {
          tenantId: "demo-tenant",
          taskId,
          proposalId: "prop-1",
          outcome: "waiting_job",
          jobId: "job-1",
        }),
      ).toBe(true);
      const waiting = getA2ATaskById(db, { taskId })!;
      expect(waiting.status).toBe("waiting_job");
      expect(waiting.pending_job_id).toBe("job-1");
      expect(waiting.pending_proposal_id).toBeNull();

      expect(
        syncWaitingJobA2ATaskFromAssetJob(db, {
          tenantId: "demo-tenant",
          taskId,
          jobId: "job-1",
          jobStatus: "committed",
        }),
      ).toBe(true);
      const done = getA2ATaskById(db, { taskId })!;
      expect(done.status).toBe("completed");
      expect(done.pending_job_id).toBeNull();
      expect(done.error_code).toBeNull();
    } finally {
      db.close();
    }
  });

  it("linked proposal reject／stale 轉 failed／stale；job failed／cancelled／quarantined 映射 error code", () => {
    const db = makeDb();
    try {
      const rejectedId = insertA2ATask(
        db,
        taskInput({
          idempotency_key: "idem-wait-reject",
          status: "waiting_approval",
          pending_proposal_id: "prop-r",
        }),
      );
      expect(
        transitionWaitingApprovalA2ATask(db, {
          tenantId: "demo-tenant",
          taskId: rejectedId,
          proposalId: "prop-r",
          outcome: "failed",
          errorCode: "RECIPIENT_PROPOSAL_REJECTED",
        }),
      ).toBe(true);
      expect(getA2ATaskById(db, { taskId: rejectedId })?.status).toBe("failed");
      expect(getA2ATaskById(db, { taskId: rejectedId })?.error_code).toBe(
        "RECIPIENT_PROPOSAL_REJECTED",
      );

      for (const [key, jobStatus, expectedStatus, expectedCode] of [
        ["idem-wait-failed", "failed", "failed", "JOB_FAILED"],
        ["idem-wait-cancel", "cancelled", "failed", "JOB_CANCELLED"],
        ["idem-wait-qa", "quarantined", "failed", "JOB_QA_BLOCKED"],
      ] as const) {
        const id = insertA2ATask(
          db,
          taskInput({
            idempotency_key: key,
            status: "waiting_job",
            pending_job_id: `job-${key}`,
          }),
        );
        expect(
          syncWaitingJobA2ATaskFromAssetJob(db, {
            tenantId: "demo-tenant",
            taskId: id,
            jobId: `job-${key}`,
            jobStatus,
          }),
        ).toBe(true);
        const row = getA2ATaskById(db, { taskId: id })!;
        expect(row.status).toBe(expectedStatus);
        expect(row.error_code).toBe(expectedCode);
      }
    } finally {
      db.close();
    }
  });

  it("job needs_reconcile 保留 pending_job_id；之後 committed 仍可完成", () => {
    const db = makeDb();
    try {
      const taskId = insertA2ATask(
        db,
        taskInput({
          idempotency_key: "idem-wait-reconcile",
          status: "waiting_job",
          pending_job_id: "job-r",
        }),
      );
      expect(
        syncWaitingJobA2ATaskFromAssetJob(db, {
          tenantId: "demo-tenant",
          taskId,
          jobId: "job-r",
          jobStatus: "needs_reconcile",
          errorCode: "CUTOVER_NEEDS_RECONCILE",
        }),
      ).toBe(true);
      const reconciled = getA2ATaskById(db, { taskId })!;
      expect(reconciled.status).toBe("needs_reconcile");
      expect(reconciled.pending_job_id).toBe("job-r");
      expect(reconciled.error_code).toBe("CUTOVER_NEEDS_RECONCILE");

      expect(
        syncWaitingJobA2ATaskFromAssetJob(db, {
          tenantId: "demo-tenant",
          taskId,
          jobId: "job-r",
          jobStatus: "committed",
        }),
      ).toBe(true);
      expect(getA2ATaskById(db, { taskId })?.status).toBe("completed");
      expect(getA2ATaskById(db, { taskId })?.pending_job_id).toBeNull();
    } finally {
      db.close();
    }
  });
});


describe("Phase 3 A2A：task TTL 強制", () => {
  it("queued task 過期 → expired、零 claim、零 provider", () => {
    const db = makeDb();
    try {
      const taskId = insertA2ATask(
        db,
        taskInput({
          idempotency_key: "idem-ttl-queued",
          expires_at: "2020-01-01T00:00:00.000Z",
        }),
      );
      let guardCalls = 0;
      const result = claimA2ATaskWithGuards(db, {
        tenantId: "demo-tenant",
        taskId,
        attemptId: "att-1",
        leaseOwner: "worker-1",
        leaseExpiresAt: "2099-01-01T00:05:00.000Z",
        now: "2026-12-28T00:00:00.000Z",
        guard: (task) => {
          guardCalls += 1;
          return { ok: true, executionDigest: task.confirmation_digest };
        },
      });
      expect(result.outcome).toBe("expired");
      if (result.outcome === "expired") expect(result.code).toBe("A2A_TASK_EXPIRED");
      expect(guardCalls).toBe(0);
      const row = getA2ATaskById(db, { taskId })!;
      expect(row.status).toBe("expired");
      expect(row.error_code).toBe("A2A_TASK_EXPIRED");
      expect(row.fence_token).toBe(0);
      expect(row.calls_started).toBe(0);
    } finally {
      db.close();
    }
  });

  it("running task 過期 → beginA2ATaskCall 拒絕、零 journal/calls_started", () => {
    const db = makeDb();
    try {
      const taskId = insertA2ATask(
        db,
        taskInput({
          idempotency_key: "idem-ttl-running",
          expires_at: "2020-01-01T00:00:00.000Z",
          status: "running",
          attempt_id: "att-1",
          attempt_no: 1,
          fence_token: 1,
        }),
      );
      try {
        beginA2ATaskCall(db, {
          taskId,
          tenantId: "demo-tenant",
          attemptId: "att-1",
          fenceToken: 1,
          provider: "custom-openai",
          model: "m-chat",
          modelSource: "bot_binding",
          now: "2026-12-28T00:00:00.000Z",
        });
        throw new Error("expected A2A_TASK_EXPIRED");
      } catch (error) {
        expect(error).toBeInstanceOf(A2ABrokerError);
        expect((error as A2ABrokerError).code).toBe("A2A_TASK_EXPIRED");
      }
      expect(getA2ATaskById(db, { taskId })?.calls_started).toBe(0);
      const journals = db
        .prepare("SELECT COUNT(*) AS n FROM bot_call_journal WHERE task_id = ?")
        .get(taskId) as { n: number };
      expect(journals.n).toBe(0);
    } finally {
      db.close();
    }
  });
});


describe("Phase 3 A2A：worker reconcile sweep", () => {
  it("lease 過期 running task → needs_reconcile；started journal → unknown + usage_ledger cost_unknown", () => {
    const db = makeDb();
    try {
      const taskId = insertA2ATask(db, taskInput({ idempotency_key: "idem-sweep-1" }));
      const claimed = claimA2ATaskWithGuards(db, {
        tenantId: "demo-tenant",
        taskId,
        attemptId: "att-1",
        leaseOwner: "worker-1",
        leaseExpiresAt: "2026-12-28T00:00:00.000Z",
        guard: (task) => ({ ok: true, executionDigest: task.confirmation_digest }),
        now: "2026-12-28T00:00:00.000Z",
      });
      if (claimed.outcome !== "claimed") throw new Error("not claimed");
      const begun = beginA2ATaskCall(db, {
        taskId,
        tenantId: "demo-tenant",
        attemptId: "att-1",
        fenceToken: claimed.task.fence_token,
        provider: "custom-openai",
        model: "m-chat",
        modelSource: "bot_binding",
        now: "2026-12-28T00:00:00.000Z",
      });
      db.prepare("UPDATE a2a_tasks SET lease_expires_at = ? WHERE task_id = ?").run(
        "2026-12-28T00:01:00.000Z",
        taskId,
      );
      const swept = reconcileA2ATaskWorkerState(db, {
        tenantId: "demo-tenant",
        now: "2026-12-28T00:02:00.000Z",
      });
      expect(swept.expired_leases).toBe(1);
      expect(swept.orphaned_journals).toBe(1);
      const task = getA2ATaskById(db, { taskId })!;
      expect(task.status).toBe("needs_reconcile");
      expect(task.error_code).toBe("A2A_LEASE_EXPIRED");
      const journal = db
        .prepare("SELECT * FROM bot_call_journal WHERE journal_id = ?")
        .get(begun.journalId) as Record<string, unknown>;
      expect(journal.status).toBe("unknown");
      expect(journal.cost_unknown).toBe(1);
      expect(journal.usage_ledger_id).toBeTruthy();
      const usage = db
        .prepare("SELECT * FROM usage_ledger WHERE journal_id = ?")
        .get(begun.journalId) as Record<string, unknown>;
      expect(usage.cost_unknown).toBe(1);
      expect(usage.a2a_task_id).toBe(taskId);
    } finally {
      db.close();
    }
  });
});

describe("Phase 3 A2A：Medium 修補（proposal applying retry、waiting_approval sweep、cancel、fence）", () => {
  it("parent context 必須存在且 sender 是 parent 參與 bot，才回傳 hop／visited", () => {
    const db = makeDb();
    try {
      const parentId = insertA2ATask(
        db,
        taskInput({
          idempotency_key: "idem-parent-ctx",
          hop: 1,
          visited_bots_json: JSON.stringify(["orchestrator", "role:copywriter"]),
        }),
      );
      const ok = resolveA2AParentDispatchContext(db, {
        tenantId: "demo-tenant",
        parentTaskId: parentId,
        senderBotId: "orchestrator",
      });
      expect(ok).toMatchObject({
        ok: true,
        parentHop: 1,
        visitedBots: ["orchestrator", "role:copywriter"],
      });
      const notParticipant = resolveA2AParentDispatchContext(db, {
        tenantId: "demo-tenant",
        parentTaskId: parentId,
        senderBotId: "role:strategist",
      });
      expect(notParticipant.ok).toBe(false);
      if (!notParticipant.ok) expect(notParticipant.code).toBe("A2A_PARENT_NOT_PARTICIPANT");
      const missing = resolveA2AParentDispatchContext(db, {
        tenantId: "demo-tenant",
        parentTaskId: "task-missing",
        senderBotId: "orchestrator",
      });
      expect(missing.ok).toBe(false);
      if (!missing.ok) expect(missing.code).toBe("A2A_PARENT_NOT_FOUND");
    } finally {
      db.close();
    }
  });

  it("guard retryable（proposal applying）→ not_claimable，task 保持 queued 不標 stale", () => {
    const db = makeDb();
    try {
      const taskId = insertA2ATask(db, taskInput({ idempotency_key: "idem-retryable" }));
      let calls = 0;
      const result = claimA2ATaskWithGuards(db, {
        tenantId: "demo-tenant",
        taskId,
        attemptId: "att-1",
        leaseOwner: "worker-1",
        leaseExpiresAt: "2099-01-01T00:05:00.000Z",
        guard: () => {
          calls += 1;
          return {
            ok: false,
            code: "A2A_PROPOSAL_IN_PROGRESS",
            message: "proposal 套用中",
            retryable: true,
          };
        },
      });
      expect(result.outcome).toBe("not_claimable");
      expect(calls).toBe(1);
      const row = getA2ATaskById(db, { taskId })!;
      expect(row.status).toBe("queued");
      expect(row.fence_token).toBe(0);
    } finally {
      db.close();
    }
  });

  it("waiting_approval sweep：linked proposal 過期 → failed RECIPIENT_PROPOSAL_EXPIRED；task TTL 過期 → expired", () => {
    const db = makeDb();
    try {
      const propTask = insertA2ATask(
        db,
        taskInput({
          idempotency_key: "idem-wait-prop-exp",
          status: "waiting_approval",
          pending_proposal_id: "prop-expired",
        }),
      );
      insertWaitingProposal(db, "prop-expired", propTask, "2026-12-28T00:00:00.000Z");
      const ttlTask = insertA2ATask(
        db,
        taskInput({
          idempotency_key: "idem-wait-task-exp",
          status: "waiting_approval",
          pending_proposal_id: "prop-ttl",
          expires_at: "2020-01-01T00:00:00.000Z",
        }),
      );
      insertWaitingProposal(db, "prop-ttl", ttlTask);
      const changed = reconcileWaitingApprovalA2ATasks(db, {
        tenantId: "demo-tenant",
        now: "2026-12-29T00:00:00.000Z",
      });
      expect(changed).toBe(2);
      const propRow = getA2ATaskById(db, { taskId: propTask })!;
      expect(propRow.status).toBe("failed");
      expect(propRow.error_code).toBe("RECIPIENT_PROPOSAL_EXPIRED");
      expect(getBotProposalById(db, "prop-expired")?.status).toBe("expired");
      const ttlRow = getA2ATaskById(db, { taskId: ttlTask })!;
      expect(ttlRow.status).toBe("expired");
      expect(ttlRow.error_code).toBe("A2A_TASK_EXPIRED");
      expect(getBotProposalById(db, "prop-ttl")?.status).toBe("stale");
    } finally {
      db.close();
    }
  });

  it("transitionWaitingApproval 驗 fence；cancel 只允許 queued／waiting_approval，並同步 linked proposal", () => {
    const db = makeDb();
    try {
      const queuedId = insertA2ATask(db, taskInput({ idempotency_key: "idem-cancel-queued" }));
      const queuedCancel = cancelA2ATask(db, {
        tenantId: "demo-tenant",
        taskId: queuedId,
        actor: "owner-1",
      });
      expect(queuedCancel.ok).toBe(true);
      expect(getA2ATaskById(db, { taskId: queuedId })?.status).toBe("cancelled");

      const runningId = insertA2ATask(
        db,
        taskInput({ idempotency_key: "idem-cancel-running", status: "running", fence_token: 1 }),
      );
      const runningCancel = cancelA2ATask(db, {
        tenantId: "demo-tenant",
        taskId: runningId,
      });
      expect(runningCancel.ok).toBe(false);
      if (!runningCancel.ok) expect(runningCancel.code).toBe("A2A_TASK_NOT_CANCELLABLE");

      const waitId = insertA2ATask(
        db,
        taskInput({
          idempotency_key: "idem-cancel-wait",
          status: "waiting_approval",
          pending_proposal_id: "prop-cancel",
          fence_token: 2,
        }),
      );
      insertWaitingProposal(db, "prop-cancel", waitId);
      expect(
        transitionWaitingApprovalA2ATask(db, {
          tenantId: "demo-tenant",
          taskId: waitId,
          proposalId: "prop-cancel",
          outcome: "failed",
          fenceToken: 1,
        }),
      ).toBe(false);
      const badFence = cancelA2ATask(db, {
        tenantId: "demo-tenant",
        taskId: waitId,
        fenceToken: 1,
      });
      expect(badFence.ok).toBe(false);
      const goodCancel = cancelA2ATask(db, {
        tenantId: "demo-tenant",
        taskId: waitId,
        fenceToken: 2,
        actor: "owner-1",
      });
      expect(goodCancel.ok).toBe(true);
      expect(getA2ATaskById(db, { taskId: waitId })?.status).toBe("cancelled");
      expect(getA2ATaskById(db, { taskId: waitId })?.pending_proposal_id).toBeNull();
      const proposal = getBotProposalById(db, "prop-cancel")!;
      expect(proposal.status).toBe("stale");
      expect(proposal.error_code).toBe("A2A_TASK_CANCELLED");
    } finally {
      db.close();
    }
  });

  it("cancel 遇到 linked proposal applying／applied 時拒絕；sweep 查到不存在的 job_id → needs_reconcile", () => {
    const db = makeDb();
    try {
      const applyingTask = insertA2ATask(
        db,
        taskInput({
          idempotency_key: "idem-cancel-applying",
          status: "waiting_approval",
          pending_proposal_id: "prop-applying",
        }),
      );
      insertWaitingProposal(db, "prop-applying", applyingTask);
      db.prepare("UPDATE bot_proposals SET status = 'applying' WHERE proposal_id = ?").run(
        "prop-applying",
      );
      const refused = cancelA2ATask(db, {
        tenantId: "demo-tenant",
        taskId: applyingTask,
      });
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.code).toBe("A2A_TASK_NOT_CANCELLABLE");
      expect(getA2ATaskById(db, { taskId: applyingTask })?.status).toBe("waiting_approval");

      const bogusJobTask = insertA2ATask(
        db,
        taskInput({
          idempotency_key: "idem-sweep-bogus-job",
          status: "waiting_approval",
          pending_proposal_id: "prop-bogus-job",
        }),
      );
      insertWaitingProposal(db, "prop-bogus-job", bogusJobTask);
      db.prepare(
        "UPDATE bot_proposals SET status = 'applied', result_json = ? WHERE proposal_id = ?",
      ).run(JSON.stringify({ job_id: "job-bogus" }), "prop-bogus-job");
      const changed = reconcileWaitingApprovalA2ATasks(db, {
        tenantId: "demo-tenant",
        now: "2026-12-29T00:00:00.000Z",
      });
      expect(changed).toBe(1);
      const bogusTask = getA2ATaskById(db, { taskId: bogusJobTask })!;
      expect(bogusTask.status).toBe("needs_reconcile");
      expect(bogusTask.error_code).toBe("RECIPIENT_PROPOSAL_JOB_MISSING");
    } finally {
      db.close();
    }
  });
});
