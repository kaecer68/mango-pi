import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./helpers/test-utils";
import { getA2ATaskById, insertA2ATask, type A2ATaskInsertInput } from "../core/db/a2a-db";
import {
  A2ABrokerError,
  beginA2ATaskCall,
  claimA2ATaskWithGuards,
  reconcileExpiredA2ATaskLeases,
} from "../core/runtime/a2a-broker";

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
