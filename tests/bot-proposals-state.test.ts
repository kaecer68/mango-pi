/**
 * Durable bot_proposals state machine（§7.1／§7.2）：
 * confirm / reject / apply CAS + digest + lease + needs_reconcile / expiry。
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  getBotProposalById,
  insertBotProposal,
} from "../core/db/bot-db";
import {
  BotProposalError,
  BotProposalNeedsReconcileError,
  applyBotProposal,
  computeBotProposalConfirmationDigest,
  confirmBotProposal,
  reconcileBotProposals,
  rejectBotProposal,
  resolveReconcileBotProposal,
  type BotProposalExecutionSnapshot,
} from "../core/runtime/bot-proposals";
import { repoRoot } from "./helpers/test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

const schemaSql = fs.readFileSync(path.join(repoRoot(), "core", "db", "schema.sql"), "utf8");

function memoryDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  cleanups.push(() => db.close());
  return db;
}

function insertProposal(
  db: DatabaseSync,
  overrides: Partial<Parameters<typeof insertBotProposal>[1]> = {},
): string {
  return insertBotProposal(db, {
    tenant_id: "demo-tenant",
    bot_id: "role:copywriter",
    bot_revision: 2,
    effective_bot_digest: "ebd-1",
    resolved_model_digest: "rmd-1",
    project_config_digest: "pcd-1",
    role_execution_context_digest: "rec-1",
    policy_digest: "pol-1",
    conversation_id: "conv-1",
    kind: "update_s4_copy",
    scope_key: "scope-1",
    source_scope_json: "{}",
    profile_id: "content-collab",
    profile_revision: 1,
    route_fingerprint: "rf-1",
    target_json: JSON.stringify({ kind: "campaign_artifact", tenant: "demo-tenant" }),
    payload_json: JSON.stringify({ path: "drafts/a.md", content: "hello" }),
    confirmation_json: JSON.stringify({ type: "unified_diff" }),
    idempotency_digest: "idem-1",
    idempotency_key: `key-${Math.random()}`,
    expires_at: "2099-01-01T00:00:00.000Z",
    ...overrides,
  });
}

function snapshotFor(proposalId: string, db: DatabaseSync): BotProposalExecutionSnapshot {
  const row = getBotProposalById(db, proposalId)!;
  return {
    effective_bot_digest: row.effective_bot_digest,
    resolved_model_digest: row.resolved_model_digest,
    project_config_digest: row.project_config_digest,
    role_execution_context_digest: row.role_execution_context_digest,
    policy_digest: row.policy_digest,
    route_fingerprint: row.route_fingerprint,
    scope_key: row.scope_key,
    source_scope: JSON.parse(row.source_scope_json),
    write_target: row.write_target_json ? JSON.parse(row.write_target_json) : null,
  };
}

const APPLY_BASE = {
  tenantId: "demo-tenant",
  botId: "role:copywriter",
  operator: "owner-1",
  attemptId: "att-1",
  leaseOwner: "worker-1",
  leaseExpiresAt: "2099-01-01T00:00:00.000Z",
  now: "2026-12-27T00:00:00.000Z",
};

describe("bot_proposals：confirm / reject 狀態機", () => {
  it("pending → confirmed 寫入 confirmation_digest / confirmed_by；同人重試回放", () => {
    const db = memoryDb();
    const proposalId = insertProposal(db);
    const before = getBotProposalById(db, proposalId)!;
    expect(before.status).toBe("pending");
    expect(before.confirmation_digest).toBeNull();

    const confirmed = confirmBotProposal(db, {
      proposalId,
      tenantId: "demo-tenant",
      botId: "role:copywriter",
      confirmedBy: "owner-1",
      now: "2026-12-27T00:00:00.000Z",
    });
    expect(confirmed.status).toBe("confirmed");
    expect(confirmed.confirmed_by).toBe("owner-1");
    expect(confirmed.confirmed_at).toBe("2026-12-27T00:00:00.000Z");
    expect(confirmed.confirmation_digest).toBe(
      computeBotProposalConfirmationDigest(before, "owner-1"),
    );
    const replay = confirmBotProposal(db, {
      proposalId,
      tenantId: "demo-tenant",
      botId: "role:copywriter",
      confirmedBy: "owner-1",
    });
    expect(replay.status).toBe("confirmed");
    expect(replay.confirmation_digest).toBe(confirmed.confirmation_digest);
  });

  it("pending → rejected；confirmed 後不可 reject；跨 tenant/bot 視為找不到", () => {
    const db = memoryDb();
    const proposalId = insertProposal(db);
    expect(() =>
      rejectBotProposal(db, {
        proposalId,
        tenantId: "other-tenant",
        botId: "role:copywriter",
        rejectedBy: "owner-1",
      }),
    ).toThrow(BotProposalError);
    const rejected = rejectBotProposal(db, {
      proposalId,
      tenantId: "demo-tenant",
      botId: "role:copywriter",
      rejectedBy: "owner-1",
      reason: "不採用",
    });
    expect(rejected.status).toBe("rejected");
    expect(rejected.result_json).toContain("不採用");
    expect(() =>
      confirmBotProposal(db, {
        proposalId,
        tenantId: "demo-tenant",
        botId: "role:copywriter",
        confirmedBy: "owner-1",
      }),
    ).toThrow(/不可確認/);
  });

  it("pending TTL 過期 → confirm 觸發 expired", () => {
    const db = memoryDb();
    const proposalId = insertProposal(db, { expires_at: "2026-01-01T00:00:00.000Z" });
    expect(() =>
      confirmBotProposal(db, {
        proposalId,
        tenantId: "demo-tenant",
        botId: "role:copywriter",
        confirmedBy: "owner-1",
        now: "2026-06-01T00:00:00.000Z",
      }),
    ).toThrow(/過期/);
    expect(getBotProposalById(db, proposalId)!.status).toBe("expired");
  });
});

describe("bot_proposals：apply CAS / execution digest / reconcile", () => {
  function confirmedProposal(db: DatabaseSync, overrides: Partial<Parameters<typeof insertBotProposal>[1]> = {}) {
    const proposalId = insertProposal(db, overrides);
    confirmBotProposal(db, {
      proposalId,
      tenantId: "demo-tenant",
      botId: "role:copywriter",
      confirmedBy: "owner-1",
      now: "2026-12-27T00:00:00.000Z",
    });
    return proposalId;
  }

  it("apply 成功：confirmed → applying → applied；fence/attempt 遞增、result_json 寫入；重放 already_applied", async () => {
    const db = memoryDb();
    const proposalId = confirmedProposal(db);
    const result = await applyBotProposal(db, {
      proposalId,
      ...APPLY_BASE,
      execution: snapshotFor(proposalId, db),
      handler: async (proposal) => ({ wrote: proposal.proposal_id }),
    });
    expect(result.applied).toBe(true);
    expect(result.proposal.status).toBe("applied");
    expect(result.proposal.fence_token).toBe(1);
    expect(result.proposal.attempt_no).toBe(1);
    expect(result.proposal.result_json).toContain(proposalId);
    expect(result.proposal.lease_owner).toBeNull();

    const replay = await applyBotProposal(db, {
      proposalId,
      ...APPLY_BASE,
      execution: snapshotFor(proposalId, db),
      handler: async () => {
        throw new Error("不應重跑 handler");
      },
    });
    expect(replay.applied).toBe(false);
    expect(replay.already_applied).toBe(true);
  });

  it("operator ≠ confirmed_by → 403 CONFIRMATION_ACTOR_MISMATCH，零 handler 呼叫", async () => {
    const db = memoryDb();
    const proposalId = confirmedProposal(db);
    let called = 0;
    await expect(
      applyBotProposal(db, {
        proposalId,
        ...APPLY_BASE,
        operator: "other-user",
        execution: snapshotFor(proposalId, db),
        handler: async () => {
          called += 1;
        },
      }),
    ).rejects.toMatchObject({ code: "CONFIRMATION_ACTOR_MISMATCH", status: 403 });
    expect(called).toBe(0);
    expect(getBotProposalById(db, proposalId)!.status).toBe("confirmed");
  });

  it("execution snapshot 與確認時不同 → stale，零 handler；不得套用新模型／新路由", async () => {
    const db = memoryDb();
    const proposalId = confirmedProposal(db);
    const changed = { ...snapshotFor(proposalId, db), effective_bot_digest: "ebd-new" };
    let called = 0;
    await expect(
      applyBotProposal(db, {
        proposalId,
        ...APPLY_BASE,
        execution: changed,
        handler: async () => {
          called += 1;
        },
      }),
    ).rejects.toMatchObject({ code: "PROPOSAL_STALE", status: 409 });
    expect(called).toBe(0);
    expect(getBotProposalById(db, proposalId)!.status).toBe("stale");
  });

  it("handler 明確失敗 → failed；handler 結果未知 → needs_reconcile，lease 過期 reconcile 亦進 needs_reconcile", async () => {
    const db = memoryDb();
    const failedId = confirmedProposal(db);
    await expect(
      applyBotProposal(db, {
        proposalId: failedId,
        ...APPLY_BASE,
        execution: snapshotFor(failedId, db),
        handler: async () => {
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("boom");
    expect(getBotProposalById(db, failedId)!.status).toBe("failed");
    expect(getBotProposalById(db, failedId)!.error_code).toBe("PROPOSAL_APPLY_FAILED");

    const reconcileId = confirmedProposal(db);
    await expect(
      applyBotProposal(db, {
        proposalId: reconcileId,
        ...APPLY_BASE,
        execution: snapshotFor(reconcileId, db),
        handler: async () => {
          throw new BotProposalNeedsReconcileError("結果未知");
        },
      }),
    ).rejects.toBeInstanceOf(BotProposalNeedsReconcileError);
    expect(getBotProposalById(db, reconcileId)!.status).toBe("needs_reconcile");

    const manual = resolveReconcileBotProposal(db, {
      proposalId: reconcileId,
      outcome: "applied",
      resultJson: JSON.stringify({ reconciled: true }),
      now: "2026-12-27T01:00:00.000Z",
    });
    expect(manual).toBe(true);
    expect(getBotProposalById(db, reconcileId)!.status).toBe("applied");
    expect(getBotProposalById(db, reconcileId)!.result_json).toContain("reconciled");
  });

  it("applying 中 lease 過期 → reconcile mark needs_reconcile（不自動重跑）；pending TTL → expired", () => {
    const db = memoryDb();
    const proposalId = confirmedProposal(db);
    db.prepare(
      `UPDATE bot_proposals SET status='applying', fence_token=1, lease_owner='w',
       lease_expires_at='2026-12-27T00:00:00.000Z' WHERE proposal_id=?`,
    ).run(proposalId);
    const pendingId = insertProposal(db, { expires_at: "2026-12-27T00:00:00.000Z" });
    const summary = reconcileBotProposals(db, "2026-12-27T01:00:00.000Z");
    expect(summary.lease_expired).toContain(proposalId);
    expect(summary.expired).toContain(pendingId);
    expect(getBotProposalById(db, proposalId)!.status).toBe("needs_reconcile");
    expect(getBotProposalById(db, proposalId)!.error_code).toBe("LEASE_EXPIRED");
    expect(getBotProposalById(db, pendingId)!.status).toBe("expired");
  });
});
