import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./helpers/test-utils";
import {
  A2ADbError,
  claimA2ATaskForWorker,
  getA2ATaskById,
  insertA2ATask,
  listA2ATasks,
  type A2ATaskInsertInput,
} from "../core/db/a2a-db";
import {
  getBotProposalById,
  insertBotProposal,
  markBotProposalConfirmed,
} from "../core/db/bot-db";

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
    grantor_grant_count: 0,
    sender_policy_digest: "e".repeat(64),
    recipient_policy_digest: "f".repeat(64),
    sender_role_execution_context_digest: "1".repeat(64),
    recipient_role_execution_context_digest: "2".repeat(64),
    visited_bots_json: JSON.stringify(["orchestrator"]),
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
    idempotency_key: "idem-a2a-1",
    sender_route_fingerprint: "7".repeat(64),
    recipient_route_fingerprint: "6".repeat(64),
    recipient_profile_id: "content-collab",
    recipient_profile_revision: 2,
    expires_at: "2099-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("Phase 3 A2A DB：a2a_tasks CRUD 與 CAS claim", () => {
  it("idempotency_key 同 digest 回放回同一 task；不同 digest 回 A2A_IDEMPOTENCY_CONFLICT", () => {
    const db = makeDb();
    try {
      const first = insertA2ATask(db, taskInput({ idempotency_key: "idem-replay" }));
      const replay = insertA2ATask(db, taskInput({ idempotency_key: "idem-replay" }));
      expect(replay).toBe(first);
      try {
        insertA2ATask(
          db,
          taskInput({
            idempotency_key: "idem-replay",
            idempotency_digest: "1".repeat(64),
          }),
        );
        throw new Error("expected A2A_IDEMPOTENCY_CONFLICT");
      } catch (error) {
        expect(error).toBeInstanceOf(A2ADbError);
        expect((error as A2ADbError).code).toBe("A2A_IDEMPOTENCY_CONFLICT");
      }
      expect(listA2ATasks(db, { tenantId: "demo-tenant" })).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("insert／get／list 以 tenant + bot 隔離；claim queued→running 只成功一次", () => {
    const db = makeDb();
    try {
      const taskId = insertA2ATask(db, taskInput());
      const row = getA2ATaskById(db, { taskId, tenantId: "demo-tenant" });
      expect(row?.status).toBe("queued");
      expect(row?.fence_token).toBe(0);
      expect(row?.attempt_no).toBe(0);
      expect(row?.to_bot_id).toBe("role:copywriter");
      expect(getA2ATaskById(db, { taskId, tenantId: "other-tenant" })).toBeNull();
      expect(listA2ATasks(db, { tenantId: "demo-tenant", botId: "orchestrator" })).toHaveLength(1);
      expect(listA2ATasks(db, { tenantId: "other-tenant" })).toHaveLength(0);

      const claimed = claimA2ATaskForWorker(db, {
        taskId,
        tenantId: "demo-tenant",
        attemptId: "att-1",
        leaseOwner: "worker-1",
        leaseExpiresAt: "2099-01-01T00:05:00.000Z",
      });
      expect(claimed?.status).toBe("running");
      expect(claimed?.fence_token).toBe(1);
      expect(claimed?.attempt_no).toBe(1);
      expect(claimed?.attempt_id).toBe("att-1");
      expect(
        claimA2ATaskForWorker(db, {
          taskId,
          tenantId: "demo-tenant",
          attemptId: "att-2",
          leaseOwner: "worker-2",
          leaseExpiresAt: "2099-01-01T00:05:00.000Z",
        }),
      ).toBeNull();
    } finally {
      db.close();
    }
  });

  it("a2a_tasks CHECK：grantor_grant_count>0 必須有 grantor_route_fingerprint", () => {
    const db = makeDb();
    try {
      expect(() =>
        insertA2ATask(db, taskInput({ grantor_grant_count: 1, grantor_route_fingerprint: null })),
      ).toThrow();
      const ok = insertA2ATask(
        db,
        taskInput({ grantor_grant_count: 1, grantor_route_fingerprint: "5".repeat(64) }),
      );
      expect(getA2ATaskById(db, { taskId: ok })?.grantor_grant_count).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe("Phase 3 A2A DB：bot_proposals recipient 欄位與 confirm grantor", () => {
  function insertDispatchProposal(db: DatabaseSync, withRecipient = true): string {
    return insertBotProposal(db, {
      proposal_id: "prop-a2a-1",
      tenant_id: "demo-tenant",
      bot_id: "orchestrator",
      bot_revision: 1,
      effective_bot_digest: "a".repeat(64),
      resolved_model_digest: "b".repeat(64),
      project_config_digest: "c".repeat(64),
      role_execution_context_digest: "d".repeat(64),
      policy_digest: "e".repeat(64),
      kind: "dispatch_a2a_task",
      scope_key: "scope-a2a",
      source_scope_json: JSON.stringify({ tenantId: "demo-tenant" }),
      profile_id: "general-advisory",
      profile_revision: 1,
      route_fingerprint: "f".repeat(64),
      target_json: JSON.stringify({ kind: "a2a_task" }),
      payload_json: JSON.stringify({ handoff_brief: "brief" }),
      confirmation_json: JSON.stringify({ type: "a2a_dispatch", targetLabel: "分派 A2A 任務" }),
      idempotency_digest: "1".repeat(64),
      idempotency_key: "idem-a2a-prop-1",
      expires_at: "2099-01-01T00:00:00.000Z",
      ...(withRecipient
        ? {
            to_bot_id: "role:copywriter",
            to_bot_digest: "2".repeat(64),
            to_resolved_model_digest: "3".repeat(64),
            recipient_route_fingerprint: "4".repeat(64),
            recipient_policy_digest: "5".repeat(64),
            recipient_role_execution_context_digest: "6".repeat(64),
            recipient_profile_id: "content-collab",
            recipient_profile_revision: 2,
          }
        : {}),
    });
  }

  it("dispatch proposal 寫入 8 個 recipient 欄位；缺任一 recipient 欄位被 CHECK 拒絕", () => {
    const db = makeDb();
    try {
      const id = insertDispatchProposal(db, true);
      const row = getBotProposalById(db, id);
      expect(row?.to_bot_id).toBe("role:copywriter");
      expect(row?.recipient_profile_id).toBe("content-collab");
      expect(row?.recipient_profile_revision).toBe(2);
      expect(() => insertDispatchProposal(db, false)).toThrow();
    } finally {
      db.close();
    }
  });

  it("confirm 可寫入 grantor snapshot；getBotProposalById 讀回", () => {
    const db = makeDb();
    try {
      const id = insertDispatchProposal(db, true);
      const changed = markBotProposalConfirmed(db, {
        proposalId: id,
        tenantId: "demo-tenant",
        botId: "orchestrator",
        confirmedBy: "owner-1",
        confirmationDigest: "7".repeat(64),
        grantor: {
          principal: "owner-1",
          scopeJson: JSON.stringify({ tenant: "demo-tenant" }),
          routeFingerprint: "8".repeat(64),
          grantCount: 1,
        },
        now: "2026-12-27T00:00:00.000Z",
      });
      expect(changed).toBe(true);
      const row = getBotProposalById(db, id);
      expect(row?.status).toBe("confirmed");
      expect(row?.grantor_principal).toBe("owner-1");
      expect(row?.grantor_route_fingerprint).toBe("8".repeat(64));
      expect(row?.grantor_grant_count).toBe(1);
    } finally {
      db.close();
    }
  });
});
