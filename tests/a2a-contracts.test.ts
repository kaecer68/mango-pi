import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./helpers/test-utils";
import {
  A2A_ENV_FLAG,
  isA2AEnabled,
  isA2AEnvEnabled,
} from "../shared/feature-flags";
import { validateA2ADispatchPayload } from "../core/runtime/a2a-contracts";

const schemaSql = fs.readFileSync(
  path.join(repoRoot(), "core", "db", "schema.sql"),
  "utf8",
);

function validPayload(overrides: Record<string, unknown> = {}) {
  return {
    to_bot_id: "role:copywriter",
    source_scope: { tenant: "demo-tenant", page: "/home" },
    write_target: null,
    handoff_brief: "請整理本週文案方向",
    requested_tools: ["analyze_visual", "inspect_asset", "inspect_asset"],
    requested_proposal_kinds: ["update_s4_copy", "update_s4_copy"],
    output_contract: { kind: "proposal", max_items: 1 },
    artifact_grants: [],
    purpose: "execute",
    budget: { max_cost_usd: 1.5, max_calls: 3 },
    ttl_sec: 3600,
    parent_task_id: null,
    expected_sha256: null,
    ...overrides,
  };
}

describe("Phase 3 A2A：flag 與 schema 先落地（flag 預設關）", () => {
  it("MANGO_A2A 預設關閉；env=1 或 deps a2aEnabled=true 才啟用", () => {
    expect(A2A_ENV_FLAG).toBe("MANGO_A2A");
    expect(isA2AEnabled({}, {})).toBe(false);
    expect(isA2AEnabled({}, { MANGO_A2A: "0" })).toBe(false);
    expect(isA2AEnvEnabled({ MANGO_A2A: "1" })).toBe(true);
    expect(isA2AEnabled({ a2aEnabled: true }, {})).toBe(true);
    expect(isA2AEnabled({ a2aEnabled: false }, { MANGO_A2A: "1" })).toBe(false);
  });

  it("schema 建立 a2a_tasks／a2a_messages／a2a_artifacts 與 indexes；artifacts CHECK 生效", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(schemaSql);
      for (const table of ["a2a_tasks", "a2a_messages", "a2a_artifacts"]) {
        const row = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(table) as { name?: string } | undefined;
        expect(row?.name).toBe(table);
      }
      const insertArtifact = db.prepare(
        `INSERT INTO a2a_artifacts (
          artifact_id, task_id, direction, kind, tenant_id, ref_id, version_id, sha256, grant_source, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      // input 必須 human_confirmed
      insertArtifact.run("a1", "t1", "input", "brief", "demo", "ref", "v1", "a".repeat(64), "human_confirmed", "2026-01-01T00:00:00Z");
      expect(() =>
        insertArtifact.run("a2", "t1", "input", "brief", "demo", "ref", "v1", "a".repeat(64), "recipient_scope", "2026-01-01T00:00:00Z"),
      ).toThrow();
      // output 必須 recipient_scope
      insertArtifact.run("a3", "t1", "output", "brief", "demo", "ref", "v1", "b".repeat(64), "recipient_scope", "2026-01-01T00:00:00Z");
      expect(() =>
        insertArtifact.run("a4", "t1", "output", "brief", "demo", "ref", "v1", "b".repeat(64), "human_confirmed", "2026-01-01T00:00:00Z"),
      ).toThrow();
    } finally {
      db.close();
    }
  });
});

describe("Phase 3 A2A：dispatch_a2a_task payload 契約", () => {
  it("合法 payload 正規化：requested sets 排序去重、grants canonical 排序", () => {
    const res = validateA2ADispatchPayload(
      validPayload({
        artifact_grants: [
          {
            kind: "brief",
            tenant_id: "demo-tenant",
            ref_id: "r2",
            version_id: "v2",
            sha256: "B".repeat(64),
          },
          {
            kind: "brief",
            tenant_id: "demo-tenant",
            ref_id: "r1",
            version_id: "v1",
            sha256: "A".repeat(64),
          },
        ],
      }),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.requested_tools).toEqual(["analyze_visual", "inspect_asset"]);
      expect(res.value.requested_proposal_kinds).toEqual(["update_s4_copy"]);
      expect(res.value.artifact_grants).toHaveLength(2);
      expect(res.value.artifact_grants[0]!.sha256).toBe("a".repeat(64));
      expect(res.value.output_contract).toEqual({ kind: "proposal", max_items: 1 });
    }
  });

  it("未知欄位／未知能力／超限契約／非法 TTL 全拒", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ unknown_field: true }, "A2A_UNKNOWN_FIELD"],
      [{ requested_tools: ["bash"] }, "A2A_UNKNOWN_CAPABILITY"],
      [{ requested_proposal_kinds: ["update_assistant_model_typo"] }, "A2A_UNKNOWN_CAPABILITY"],
      [{ output_contract: { kind: "proposal", max_items: 2 } }, "A2A_OUTPUT_CONTRACT_UNSUPPORTED"],
      [{ output_contract: { kind: "bogus", max_items: 1 } }, "A2A_OUTPUT_CONTRACT_UNSUPPORTED"],
      [{ ttl_sec: 30 }, "A2A_INVALID_TTL"],
      [{ ttl_sec: 86401 }, "A2A_INVALID_TTL"],
      [{ requires_human_confirm: false }, "A2A_CONFIRM_REQUIRED"],
    ];
    for (const [override, code] of cases) {
      const res = validateA2ADispatchPayload(validPayload(override));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.issue.code).toBe(code);
    }
  });

  it("recipient id、brief 長度、budget、artifact grant 欄位都有 fail closed", () => {
    const badId = validateA2ADispatchPayload(validPayload({ to_bot_id: "orchestrator bad" }));
    expect(badId.ok).toBe(false);
    if (!badId.ok) expect(badId.issue.code).toBe("A2A_INVALID_BODY");
    const tooLong = validateA2ADispatchPayload(validPayload({ handoff_brief: "x".repeat(2001) }));
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.issue.code).toBe("A2A_INVALID_BODY");
    const badBudget = validateA2ADispatchPayload(validPayload({ budget: { max_cost_usd: 1, max_calls: 0 } }));
    expect(badBudget.ok).toBe(false);
    const badSha = validateA2ADispatchPayload(
      validPayload({
        artifact_grants: [
          {
            kind: "brief",
            tenant_id: "demo-tenant",
            ref_id: "r1",
            version_id: "v1",
            sha256: "not-a-sha",
          },
        ],
      }),
    );
    expect(badSha.ok).toBe(false);
  });
});
