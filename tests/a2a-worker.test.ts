import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./helpers/test-utils";
import {
  getA2ATaskById,
  insertA2ATask,
  listA2AArtifacts,
  listA2AMessages,
  type A2ATaskInsertInput,
} from "../core/db/a2a-db";
import {
  A2AWorkerReconcileError,
  runA2ATaskWorkerOnce,
  type A2ATaskPrepareCall,
  type A2ATaskResponder,
} from "../core/runtime/a2a-worker";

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
    source_scope_json: JSON.stringify({ tenant: "demo-tenant", page: "/home", brand: "nordic-roast" }),
    handoff_brief: "請整理本週文案方向",
    requested_tools_json: JSON.stringify([]),
    requested_proposal_kinds_json: JSON.stringify([]),
    output_contract_json: JSON.stringify({ kind: "artifact_refs", max_items: 2 }),
    artifact_grants_json: JSON.stringify([]),
    purpose: "execute",
    budget_json: JSON.stringify({ max_cost_usd: 1, max_calls: 2 }),
    max_calls: 2,
    idempotency_digest: "9".repeat(64),
    confirmation_digest: "8".repeat(64),
    execution_digest: "8".repeat(64),
    confirmed_by: "owner-1",
    confirmed_at: "2026-12-27T00:00:00.000Z",
    idempotency_key: "idem-worker-1",
    sender_route_fingerprint: "7".repeat(64),
    recipient_route_fingerprint: "6".repeat(64),
    recipient_profile_id: "content-collab",
    recipient_profile_revision: 2,
    expires_at: "2099-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const model = {
  provider: "custom-openai",
  model: "m-chat",
  thinking: "off",
  max_tokens: 1024,
  model_source: "bot_binding" as const,
};

const prepare: A2ATaskPrepareCall = () => ({ ok: true, model });

function baseParams(db: DatabaseSync, taskId: string, responder: A2ATaskResponder) {
  return {
    tenantId: "demo-tenant",
    taskId,
    attemptId: "att-1",
    leaseOwner: "worker-1",
    leaseExpiresAt: "2099-01-01T00:05:00.000Z",
    guard: (task: { confirmation_digest: string }) => ({
      ok: true as const,
      executionDigest: task.confirmation_digest,
    }),
    prepareCall: prepare,
    responder,
    verifyOutputArtifact: () => ({ ok: true as const }),
  };
}

describe("Phase 3 A2A worker：claim → model → call journal → responder → messages/artifacts → completed", () => {
  it("artifact_refs：寫 brief/reply message 與 output artifact、journal settled、task completed", async () => {
    const db = makeDb();
    try {
      const taskId = insertA2ATask(db, taskInput());
      let seenCallIndex = 0;
      const responder: A2ATaskResponder = async (input) => {
        seenCallIndex = input.call.callIndex;
        expect(input.model.provider).toBe("custom-openai");
        expect(input.message).toBe("請整理本週文案方向");
        return {
          text: "完成本週文案整理",
          artifacts: [
            {
              kind: "verdict",
              ref_id: "verdict-1",
              version_id: "v1",
              sha256: "d".repeat(64),
            },
          ],
          usage: { input_tokens: 10, output_tokens: 20, estimated_usd: 0.5 },
        };
      };
      const ran = await runA2ATaskWorkerOnce(db, baseParams(db, taskId, responder));
      expect(ran.outcome).toBe("completed");
      if (ran.outcome !== "completed") throw new Error("not completed");
      expect(seenCallIndex).toBe(1);
      expect(ran.task.status).toBe("completed");
      expect(ran.task.calls_started).toBe(1);
      expect(ran.artifactIds).toHaveLength(1);

      const messages = listA2AMessages(db, { taskId, tenantId: "demo-tenant" });
      expect(messages.map((m) => m.kind)).toEqual(["brief", "reply"]);
      expect(messages[1].sender_bot_id).toBe("role:copywriter");
      expect(messages[1].reply_to).toBe(messages[0].message_id);
      const artifacts = listA2AArtifacts(db, { taskId, tenantId: "demo-tenant" });
      expect(artifacts).toHaveLength(1);
      expect(artifacts[0]).toMatchObject({
        direction: "output",
        grant_source: "recipient_scope",
        kind: "verdict",
        ref_id: "verdict-1",
      });
      const journal = db
        .prepare("SELECT * FROM bot_call_journal WHERE journal_id = ?")
        .get(ran.journalId) as Record<string, unknown>;
      expect(journal.status).toBe("finished");
      expect(journal.owner_type).toBe("a2a_task");
      expect(journal.fence_token).toBe(1);
      expect(journal.estimated_usd).toBe(0.5);
      expect(journal.cost_unknown).toBe(0);
      expect(journal.usage_ledger_id).toBeTruthy();
      const usage = db
        .prepare("SELECT * FROM usage_ledger WHERE journal_id = ?")
        .get(ran.journalId) as Record<string, unknown>;
      expect(usage).toBeTruthy();
      expect(usage.a2a_task_id).toBe(taskId);
      expect(usage.estimated_usd).toBe(0.5);
      expect(usage.cost_unknown).toBe(0);
      const audit = db
        .prepare("SELECT COUNT(*) AS n FROM bot_audit_log WHERE action IN ('a2a_claimed','a2a_task_completed')")
        .get() as { n: number };
      expect(audit.n).toBe(2);
    } finally {
      db.close();
    }
  });

  it("output artifact 驗證失敗或缺少驗證器 → needs_reconcile、零 artifact、未完成的 task 不完成", async () => {
    const db = makeDb();
    try {
      for (const [key, paramsOverride, expectedCode] of [
        [
          "missing",
          { verifyOutputArtifact: undefined },
          "A2A_ARTIFACT_VERIFY_UNAVAILABLE",
        ],
        [
          "denied",
          {
            verifyOutputArtifact: () => ({
              ok: false as const,
              code: "A2A_ARTIFACT_INTEGRITY_FAILED",
              message: "artifact 不存在或 sha 不符",
            }),
          },
          "A2A_ARTIFACT_INTEGRITY_FAILED",
        ],
      ] as const) {
        const taskId = insertA2ATask(db, taskInput({ idempotency_key: `idem-worker-verify-${key}` }));
        const ran = await runA2ATaskWorkerOnce(db, {
          ...baseParams(db, taskId, async () => ({
            text: "完成",
            artifacts: [
              {
                kind: "verdict",
                ref_id: "verdict-missing",
                version_id: "v1",
                sha256: "e".repeat(64),
              },
            ],
            usage: { input_tokens: 2, output_tokens: 3, estimated_usd: 0.01 },
          })),
          ...paramsOverride,
        });
        expect(ran.outcome).toBe("needs_reconcile");
        if (ran.outcome === "needs_reconcile") expect(ran.code).toBe(expectedCode);
        expect(getA2ATaskById(db, { taskId })?.status).toBe("needs_reconcile");
        expect(listA2AArtifacts(db, { taskId, tenantId: "demo-tenant" })).toHaveLength(0);
      }
    } finally {
      db.close();
    }
  });

  it("proposal output contract 尚未接線 → failed 且零 model／journal", async () => {
    const db = makeDb();
    try {
      const taskId = insertA2ATask(
        db,
        taskInput({
          idempotency_key: "idem-worker-proposal",
          output_contract_json: JSON.stringify({ kind: "proposal", max_items: 1 }),
        }),
      );
      let calls = 0;
      const ran = await runA2ATaskWorkerOnce(
        db,
        baseParams(db, taskId, () => {
          calls += 1;
          return { text: "x" };
        }),
      );
      expect(ran.outcome).toBe("failed");
      if (ran.outcome === "failed") expect(ran.code).toBe("A2A_WAITING_APPROVAL_NOT_IMPLEMENTED");
      expect(calls).toBe(0);
      expect(getA2ATaskById(db, { taskId })?.status).toBe("failed");
      expect(getA2ATaskById(db, { taskId })?.calls_started).toBe(0);
      const journals = db
        .prepare("SELECT COUNT(*) AS n FROM bot_call_journal WHERE task_id = ?")
        .get(taskId) as { n: number };
      expect(journals.n).toBe(0);
    } finally {
      db.close();
    }
  });

  it("prepareCall 失敗 → failed 且零呼叫；guard stale → stale 且零呼叫", async () => {
    const db = makeDb();
    try {
      const taskId = insertA2ATask(db, taskInput({ idempotency_key: "idem-worker-prep" }));
      let calls = 0;
      const failed = await runA2ATaskWorkerOnce(db, {
        ...baseParams(db, taskId, () => {
          calls += 1;
          return { text: "x" };
        }),
        prepareCall: () => ({ ok: false, code: "A2A_MODEL_UNAVAILABLE", message: "model unavailable" }),
      });
      expect(failed.outcome).toBe("failed");
      expect(calls).toBe(0);
      expect(getA2ATaskById(db, { taskId })?.status).toBe("failed");

      const staleId = insertA2ATask(db, taskInput({ idempotency_key: "idem-worker-stale" }));
      const stale = await runA2ATaskWorkerOnce(db, {
        ...baseParams(db, staleId, () => {
          calls += 1;
          return { text: "x" };
        }),
        guard: () => ({ ok: false, code: "A2A_TASK_STALE", message: "drift" }),
      });
      expect(stale.outcome).toBe("stale");
      expect(calls).toBe(0);
      expect(getA2ATaskById(db, { taskId: staleId })?.status).toBe("stale");
    } finally {
      db.close();
    }
  });

  it("responder 結果不確定 → journal unknown、task needs_reconcile、零自動重試", async () => {
    const db = makeDb();
    try {
      const taskId = insertA2ATask(db, taskInput({ idempotency_key: "idem-worker-reconcile" }));
      const ran = await runA2ATaskWorkerOnce(
        db,
        baseParams(db, taskId, () => {
          throw new A2AWorkerReconcileError("A2A_PROVIDER_UNKNOWN", "provider outcome unknown");
        }),
      );
      expect(ran.outcome).toBe("needs_reconcile");
      if (ran.outcome === "needs_reconcile") expect(ran.code).toBe("A2A_PROVIDER_UNKNOWN");
      expect(getA2ATaskById(db, { taskId })?.status).toBe("needs_reconcile");
      expect(getA2ATaskById(db, { taskId })?.calls_started).toBe(1);
      const journal = db
        .prepare("SELECT status, cost_unknown FROM bot_call_journal WHERE task_id = ?")
        .get(taskId) as { status: string; cost_unknown: number };
      expect(journal.status).toBe("unknown");
      expect(journal.cost_unknown).toBe(1);

      const retry = await runA2ATaskWorkerOnce(
        db,
        baseParams(db, taskId, () => ({ text: "should not run" })),
      );
      expect(retry.outcome).toBe("not_claimable");
    } finally {
      db.close();
    }
  });
});


describe("Phase 3 A2A worker：已知 usage 在 parse failure 仍保留並入 ledger", () => {
  it("responder 回傳 A2AWorkerReconcileError(usage) → journal/usage 保存已知成本、task needs_reconcile", async () => {
    const db = makeDb();
    try {
      const taskId = insertA2ATask(db, taskInput({ idempotency_key: "idem-worker-usage-error" }));
      const ran = await runA2ATaskWorkerOnce(
        db,
        baseParams(db, taskId, () => {
          throw new A2AWorkerReconcileError("A2A_OUTPUT_INVALID", "bad json", {
            input_tokens: 7,
            output_tokens: 9,
            estimated_usd: 0.03,
          });
        }),
      );
      expect(ran.outcome).toBe("needs_reconcile");
      const journal = db
        .prepare("SELECT * FROM bot_call_journal WHERE task_id = ?")
        .get(taskId) as Record<string, unknown>;
      expect(journal.status).toBe("unknown");
      expect(journal.estimated_usd).toBe(0.03);
      expect(journal.cost_unknown).toBe(0);
      expect(journal.usage_ledger_id).toBeTruthy();
      const usage = db
        .prepare("SELECT * FROM usage_ledger WHERE journal_id = ?")
        .get(journal.journal_id as string) as Record<string, unknown>;
      expect(usage.estimated_usd).toBe(0.03);
      expect(usage.cost_unknown).toBe(0);
      expect(usage.input_tokens).toBe(7);
      expect(usage.output_tokens).toBe(9);
      expect(getA2ATaskById(db, { taskId })?.status).toBe("needs_reconcile");
    } finally {
      db.close();
    }
  });
});
