import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./helpers/test-utils";
import {
  computeBotProposalConfirmationDigest,
  confirmBotProposal,
} from "../core/runtime/bot-proposals";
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

function insertDispatch(db: DatabaseSync): string {
  return insertBotProposal(db, {
    proposal_id: "prop-a2a-confirm",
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
    source_scope_json: JSON.stringify({ tenantId: "demo-tenant", page: "home" }),
    profile_id: "general-advisory",
    profile_revision: 1,
    route_fingerprint: "f".repeat(64),
    target_json: JSON.stringify({ kind: "a2a_task" }),
    payload_json: JSON.stringify({ handoff_brief: "brief" }),
    confirmation_json: JSON.stringify({ type: "a2a_dispatch", targetLabel: "分派 A2A 任務" }),
    idempotency_digest: "1".repeat(64),
    idempotency_key: "idem-a2a-confirm",
    expires_at: "2099-01-01T00:00:00.000Z",
    to_bot_id: "role:copywriter",
    to_bot_digest: "2".repeat(64),
    to_resolved_model_digest: "3".repeat(64),
    recipient_route_fingerprint: "4".repeat(64),
    recipient_policy_digest: "5".repeat(64),
    recipient_role_execution_context_digest: "6".repeat(64),
    recipient_profile_id: "content-collab",
    recipient_profile_revision: 2,
  });
}

const extension = {
  from_bot_id: "orchestrator",
  from_bot_digest: "a".repeat(64),
  from_resolved_model_digest: "b".repeat(64),
  sender_route_fingerprint: "f".repeat(64),
  sender_policy_digest: "e".repeat(64),
  sender_role_execution_context_digest: "d".repeat(64),
  to_bot_id: "role:copywriter",
  to_bot_digest: "2".repeat(64),
  to_resolved_model_digest: "3".repeat(64),
  recipient_route_fingerprint: "4".repeat(64),
  recipient_policy_digest: "5".repeat(64),
  recipient_role_execution_context_digest: "6".repeat(64),
  recipient_profile_id: "content-collab",
  recipient_profile_revision: 2,
  source_scope: { tenant: "demo-tenant", page: "home" },
  write_target: null,
  handoff_brief: "brief",
  requested_tools: [],
  requested_proposal_kinds: [],
  output_contract: { kind: "proposal", max_items: 1 },
  artifact_grants: [],
  purpose: "execute",
  budget: { max_cost_usd: 1, max_calls: 1 },
  ttl_sec: 3600,
  parent_task_id: null,
  hop: 1,
};

describe("Phase 3 A2A：confirm grantor 與 extension digest hook", () => {
  it("a2a extension 進 confirmation_digest；extension 改變 digest 改變", () => {
    const db = makeDb();
    try {
      const id = insertDispatch(db);
      const row = getBotProposalById(db, id)!;
      const base = computeBotProposalConfirmationDigest(row, "owner-1");
      const withA2A = computeBotProposalConfirmationDigest(row, "owner-1", undefined, extension);
      const changed = computeBotProposalConfirmationDigest(row, "owner-1", undefined, {
        ...extension,
        recipient_route_fingerprint: "9".repeat(64),
      });
      expect(withA2A).not.toBe(base);
      expect(changed).not.toBe(withA2A);
    } finally {
      db.close();
    }
  });

  it("confirm 可固定 grantor＝confirmed_by，digest 與寫回的 grantor 一致", () => {
    const db = makeDb();
    try {
      const id = insertDispatch(db);
      const grantor = {
        scopeJson: JSON.stringify({ tenantId: "demo-tenant" }),
        routeFingerprint: "f".repeat(64),
        grantCount: 1,
      };
      const confirmed = confirmBotProposal(db, {
        proposalId: id,
        tenantId: "demo-tenant",
        botId: "orchestrator",
        confirmedBy: "owner-1",
        grantor,
        a2aExtension: extension,
        now: "2026-12-27T00:00:00.000Z",
      });
      expect(confirmed.status).toBe("confirmed");
      expect(confirmed.confirmed_by).toBe("owner-1");
      expect(confirmed.grantor_principal).toBe("owner-1");
      expect(confirmed.grantor_scope_json).toBe(grantor.scopeJson);
      expect(confirmed.grantor_route_fingerprint).toBe(grantor.routeFingerprint);
      expect(confirmed.grantor_grant_count).toBe(1);
      expect(confirmed.confirmation_digest).toBe(
        computeBotProposalConfirmationDigest(confirmed, "owner-1", undefined, extension),
      );
    } finally {
      db.close();
    }
  });
});
