import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./helpers/test-utils";
import {
  A2ADbError,
  appendA2AMessage,
  insertA2AArtifact,
  insertA2ATask,
  listA2AArtifacts,
  listA2AMessages,
  type A2ATaskInsertInput,
} from "../core/db/a2a-db";

const schemaSql = fs.readFileSync(
  path.join(repoRoot(), "core", "db", "schema.sql"),
  "utf8",
);

function makeDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  return db;
}

const GRANT = {
  kind: "brief",
  tenant_id: "demo-tenant",
  brand_id: "nordic-roast",
  campaign_id: "cmp-1",
  ref_id: "brief-1",
  version_id: "v1",
  sha256: "a".repeat(64),
};

function taskInput(overrides: Partial<A2ATaskInsertInput> = {}): A2ATaskInsertInput {
  return {
    tenant_id: "demo-tenant",
    from_bot_id: "orchestrator",
    from_bot_digest: "b".repeat(64),
    from_resolved_model_digest: "c".repeat(64),
    to_bot_id: "role:copywriter",
    to_bot_digest: "d".repeat(64),
    to_resolved_model_digest: "e".repeat(64),
    grantor_principal: "owner-1",
    grantor_scope_json: JSON.stringify({ tenant: "demo-tenant" }),
    grantor_route_fingerprint: "1".repeat(64),
    grantor_grant_count: 1,
    sender_policy_digest: "f".repeat(64),
    recipient_policy_digest: "2".repeat(64),
    sender_role_execution_context_digest: "3".repeat(64),
    recipient_role_execution_context_digest: "4".repeat(64),
    visited_bots_json: JSON.stringify(["orchestrator", "role:copywriter"]),
    source_scope_json: JSON.stringify({ tenant: "demo-tenant", brand: "nordic-roast", campaign: "cmp-1" }),
    write_target_json: JSON.stringify({ tenantId: "demo-tenant", brandId: "nordic-roast", campaignId: "cmp-1" }),
    handoff_brief: "請整理本週文案方向",
    requested_tools_json: JSON.stringify([]),
    requested_proposal_kinds_json: JSON.stringify([]),
    output_contract_json: JSON.stringify({ kind: "proposal", max_items: 1 }),
    artifact_grants_json: JSON.stringify([GRANT]),
    purpose: "execute",
    budget_json: JSON.stringify({ max_cost_usd: 1, max_calls: 2 }),
    max_calls: 2,
    idempotency_digest: "9".repeat(64),
    confirmation_digest: "8".repeat(64),
    execution_digest: "8".repeat(64),
    confirmed_by: "owner-1",
    confirmed_at: "2026-12-27T00:00:00.000Z",
    idempotency_key: "idem-msg-art-1",
    sender_route_fingerprint: "5".repeat(64),
    recipient_route_fingerprint: "6".repeat(64),
    recipient_profile_id: "content-collab",
    recipient_profile_revision: 2,
    expires_at: "2099-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("Phase 3 A2A messages／artifacts DB", () => {
  it("message seq 遞增、sender 必須是 task 參與 bot、tenant 隔離、上限 20", () => {
    const db = makeDb();
    try {
      const taskId = insertA2ATask(db, taskInput());
      const brief = appendA2AMessage(db, {
        taskId,
        tenantId: "demo-tenant",
        senderBotId: "orchestrator",
        kind: "brief",
        contentText: "brief",
      });
      const reply = appendA2AMessage(db, {
        taskId,
        tenantId: "demo-tenant",
        senderBotId: "role:copywriter",
        kind: "reply",
        contentJson: JSON.stringify({ summary: "ok" }),
        replyTo: brief.message_id,
      });
      expect([brief.seq, reply.seq]).toEqual([1, 2]);
      expect(listA2AMessages(db, { taskId, tenantId: "demo-tenant" })).toHaveLength(2);
      expect(listA2AMessages(db, { taskId, tenantId: "other-tenant" })).toHaveLength(0);

      const wrongSender = () => {
        try {
          appendA2AMessage(db, {
            taskId,
            tenantId: "demo-tenant",
            senderBotId: "role:strategist",
            kind: "reply",
            contentText: "x",
          });
          throw new Error("expected error");
        } catch (error) {
          expect(error).toBeInstanceOf(A2ADbError);
          return (error as A2ADbError).code;
        }
      };
      expect(wrongSender()).toBe("A2A_MESSAGE_SENDER_NOT_ALLOWED");

      const invalidKind = () => {
        try {
          appendA2AMessage(db, {
            taskId,
            tenantId: "demo-tenant",
            senderBotId: "orchestrator",
            kind: "question",
            contentText: "x",
          });
          throw new Error("expected error");
        } catch (error) {
          expect(error).toBeInstanceOf(A2ADbError);
          return (error as A2ADbError).code;
        }
      };
      expect(invalidKind()).toBe("A2A_INVALID_MESSAGE_KIND");

      for (const contentText of ["x".repeat(8001)]) {
        expect(() =>
          appendA2AMessage(db, {
            taskId,
            tenantId: "demo-tenant",
            senderBotId: "orchestrator",
            kind: "reply",
            contentText,
          }),
        ).toThrowError(A2ADbError);
      }
      for (const contentJson of [
        JSON.stringify({ file_path: "/tmp/x" }),
        JSON.stringify({ nested: { base64: "abc" } }),
        JSON.stringify({ api_key: "secret" }),
      ]) {
        expect(() =>
          appendA2AMessage(db, {
            taskId,
            tenantId: "demo-tenant",
            senderBotId: "orchestrator",
            kind: "reply",
            contentJson,
          }),
        ).toThrowError(A2ADbError);
      }

      const limitTask = insertA2ATask(db, taskInput({ idempotency_key: "idem-msg-limit" }));
      for (let i = 0; i < 20; i += 1) {
        appendA2AMessage(db, {
          taskId: limitTask,
          tenantId: "demo-tenant",
          senderBotId: "orchestrator",
          kind: "evidence",
          contentText: `m-${i}`,
        });
      }
      expect(() =>
        appendA2AMessage(db, {
          taskId: limitTask,
          tenantId: "demo-tenant",
          senderBotId: "orchestrator",
          kind: "evidence",
          contentText: "over",
        }),
      ).toThrowError(A2ADbError);
      expect(listA2AMessages(db, { taskId: limitTask, tenantId: "demo-tenant" })).toHaveLength(20);
    } finally {
      db.close();
    }
  });

  it("artifact input 必須精確命中 grant；output 必須 recipient_scope；方向／tenant／上限檢查", () => {
    const db = makeDb();
    try {
      const taskId = insertA2ATask(db, taskInput());
      const input = insertA2AArtifact(db, {
        taskId,
        tenantId: "demo-tenant",
        direction: "input",
        kind: "brief",
        brandId: "nordic-roast",
        campaignId: "cmp-1",
        refId: "brief-1",
        versionId: "v1",
        sha256: "a".repeat(64),
        grantSource: "human_confirmed",
      });
      expect(input.direction).toBe("input");
      expect(input.grant_source).toBe("human_confirmed");

      for (const mismatch of [
        { sha256: "b".repeat(64) },
        { refId: "brief-2" },
        { campaignId: "cmp-2" },
      ]) {
        expect(() =>
          insertA2AArtifact(db, {
            taskId,
            tenantId: "demo-tenant",
            direction: "input",
            kind: "brief",
            brandId: "nordic-roast",
            campaignId: "cmp-1",
            refId: "brief-1",
            versionId: "v1",
            sha256: "a".repeat(64),
            grantSource: "human_confirmed",
            ...mismatch,
          }),
        ).toThrowError(A2ADbError);
      }
      expect(() =>
        insertA2AArtifact(db, {
          taskId,
          tenantId: "demo-tenant",
          direction: "input",
          kind: "brief",
          refId: "brief-1",
          versionId: "v1",
          sha256: "a".repeat(64),
          grantSource: "recipient_scope",
        }),
      ).toThrowError(A2ADbError);

      const output = insertA2AArtifact(db, {
        taskId,
        tenantId: "demo-tenant",
        direction: "output",
        kind: "verdict",
        refId: "verdict-1",
        versionId: "v1",
        sha256: "c".repeat(64),
        grantSource: "recipient_scope",
      });
      expect(output.direction).toBe("output");
      expect(() =>
        insertA2AArtifact(db, {
          taskId,
          tenantId: "demo-tenant",
          direction: "output",
          kind: "verdict",
          refId: "verdict-2",
          versionId: "v1",
          sha256: "c".repeat(64),
          grantSource: "human_confirmed",
        }),
      ).toThrowError(A2ADbError);
      expect(listA2AArtifacts(db, { taskId, tenantId: "demo-tenant" })).toHaveLength(2);
      expect(listA2AArtifacts(db, { taskId, tenantId: "demo-tenant", direction: "input" })).toHaveLength(1);

      const limitTask = insertA2ATask(db, taskInput({ idempotency_key: "idem-art-limit" }));
      for (let i = 0; i < 20; i += 1) {
        insertA2AArtifact(db, {
          taskId: limitTask,
          tenantId: "demo-tenant",
          direction: "output",
          kind: "verdict",
          refId: `verdict-${i}`,
          versionId: "v1",
          sha256: "d".repeat(64),
          grantSource: "recipient_scope",
        });
      }
      expect(() =>
        insertA2AArtifact(db, {
          taskId: limitTask,
          tenantId: "demo-tenant",
          direction: "output",
          kind: "verdict",
          refId: "verdict-over",
          versionId: "v1",
          sha256: "d".repeat(64),
          grantSource: "recipient_scope",
        }),
      ).toThrowError(A2ADbError);
      expect(() =>
        insertA2AArtifact(db, {
          taskId: limitTask,
          tenantId: "demo-tenant",
          direction: "output",
          kind: "verdict",
          refId: "x".repeat(513),
          versionId: "v1",
          sha256: "d".repeat(64),
          grantSource: "recipient_scope",
        }),
      ).toThrowError(A2ADbError);
      expect(() =>
        insertA2AArtifact(db, {
          taskId: limitTask,
          tenantId: "demo-tenant",
          direction: "output",
          kind: "verdict",
          brandId: "../escape",
          refId: "verdict-bad-scope",
          versionId: "v1",
          sha256: "d".repeat(64),
          grantSource: "recipient_scope",
        }),
      ).toThrowError(A2ADbError);
    } finally {
      db.close();
    }
  });

  it("content_text 長 ASCII 散文不誤判；無空白長 base64 token 拒絕", () => {
    const db = makeDb();
    try {
      const taskId = insertA2ATask(db, taskInput({ idempotency_key: "idem-msg-text-scan" }));
      const prose = Array.from(
        { length: 40 },
        () => "This is a long normal marketing prose sentence with spaces.",
      ).join(" ");
      const msg = appendA2AMessage(db, {
        taskId,
        tenantId: "demo-tenant",
        senderBotId: "orchestrator",
        kind: "reply",
        contentText: prose,
        now: "2026-12-27T00:00:00.000Z",
      });
      expect(msg.content_text).toBe(prose);
      try {
        appendA2AMessage(db, {
          taskId,
          tenantId: "demo-tenant",
          senderBotId: "orchestrator",
          kind: "reply",
          contentText: "Ab1".repeat(120),
          now: "2026-12-27T00:00:00.000Z",
        });
        throw new Error("expected forbidden");
      } catch (error) {
        expect(error).toBeInstanceOf(A2ADbError);
        expect((error as A2ADbError).code).toBe("A2A_MESSAGE_CONTENT_FORBIDDEN");
      }
    } finally {
      db.close();
    }
  });

  it("content_json 大小／深度／denylist 與 base64 value 限制", () => {
    const db = makeDb();
    try {
      const taskId = insertA2ATask(db, taskInput({ idempotency_key: "idem-msg-json-limits" }));
      const codeOf = (contentJson: string): string => {
        try {
          appendA2AMessage(db, {
            taskId,
            tenantId: "demo-tenant",
            senderBotId: "orchestrator",
            kind: "reply",
            contentJson,
            now: "2026-12-27T00:00:00.000Z",
          });
        } catch (error) {
          expect(error).toBeInstanceOf(A2ADbError);
          return (error as A2ADbError).code;
        }
        throw new Error("expected A2ADbError");
      };
      expect(codeOf(JSON.stringify({ huge: "a".repeat(33000) }))).toBe("A2A_MESSAGE_TOO_LONG");
      let deep: unknown = "leaf";
      for (let i = 0; i < 1000; i += 1) deep = { nested: deep };
      expect(codeOf(JSON.stringify(deep))).toBe("A2A_MESSAGE_JSON_TOO_DEEP");
      for (const key of ["client_secret", "access_token", "filePath", "file-path", "password", "cookie"]) {
        expect(codeOf(JSON.stringify({ [key]: "x" }))).toBe("A2A_MESSAGE_CONTENT_FORBIDDEN");
      }
      expect(codeOf(JSON.stringify({ nested: { value: `data:text/plain;base64,${"A".repeat(300)}` } }))).toBe(
        "A2A_MESSAGE_CONTENT_FORBIDDEN",
      );
    } finally {
      db.close();
    }
  });
});
