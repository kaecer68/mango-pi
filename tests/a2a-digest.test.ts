import { describe, expect, it } from "vitest";
import { canonicalJson } from "../core/runtime/assistant-harness-router";
import {
  buildA2AExtensionMaterial,
  computeA2ADispatchIdempotencyDigest,
  type A2AExtensionMaterialInput,
} from "../core/runtime/a2a-digest";
import type { A2ADispatchPayload } from "../shared/a2a-types";

function payload(overrides: Partial<A2ADispatchPayload> = {}): A2ADispatchPayload {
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

function extension(overrides: Partial<A2AExtensionMaterialInput> = {}): A2AExtensionMaterialInput {
  return {
    from_bot_id: "orchestrator",
    from_bot_digest: "a".repeat(64),
    from_resolved_model_digest: "b".repeat(64),
    sender_route_fingerprint: "c".repeat(64),
    sender_policy_digest: "d".repeat(64),
    sender_role_execution_context_digest: "e".repeat(64),
    to_bot_id: "role:copywriter",
    to_bot_digest: "f".repeat(64),
    to_resolved_model_digest: "1".repeat(64),
    recipient_route_fingerprint: "2".repeat(64),
    recipient_policy_digest: "3".repeat(64),
    recipient_role_execution_context_digest: "4".repeat(64),
    recipient_profile_id: "content-collab",
    recipient_profile_revision: 3,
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
    hop: 1,
    ...overrides,
  };
}

describe("Phase 3 A2A：idempotency digest 與 extension material", () => {
  it("同 payload 排序去重後 idempotency_digest 相同；不含 model／route／grantor", () => {
    const first = computeA2ADispatchIdempotencyDigest({ tenant: "demo-tenant", payload: payload() });
    const second = computeA2ADispatchIdempotencyDigest({
      tenant: "demo-tenant",
      payload: payload({
        requested_tools: ["inspect_asset", "analyze_visual"],
        requested_proposal_kinds: ["update_s4_copy"],
      }),
    });
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
  });

  it("payload 或 tenant 改變 → idempotency_digest 改變", () => {
    const base = computeA2ADispatchIdempotencyDigest({ tenant: "demo-tenant", payload: payload() });
    expect(
      computeA2ADispatchIdempotencyDigest({
        tenant: "demo-tenant",
        payload: payload({ handoff_brief: "不同的 brief" }),
      }),
    ).not.toBe(base);
    expect(
      computeA2ADispatchIdempotencyDigest({ tenant: "other-tenant", payload: payload() }),
    ).not.toBe(base);
  });

  it("extension material 排序去重 grants，任一 sender/recipient 欄位改變都不同", () => {
    const grantA = {
      kind: "brief" as const,
      tenant_id: "demo-tenant",
      brand_id: null,
      campaign_id: null,
      ref_id: "r2",
      version_id: "v2",
      sha256: "b".repeat(64),
    };
    const grantB = {
      kind: "brief" as const,
      tenant_id: "demo-tenant",
      brand_id: null,
      campaign_id: null,
      ref_id: "r1",
      version_id: "v1",
      sha256: "a".repeat(64),
    };
    const m1 = buildA2AExtensionMaterial(extension({ artifact_grants: [grantA, grantB] }));
    const m2 = buildA2AExtensionMaterial(extension({ artifact_grants: [grantB, grantA] }));
    expect(canonicalJson(m1)).toBe(canonicalJson(m2));
    expect(m1.requested_tools).toEqual(["analyze_visual", "inspect_asset"]);
    expect(m1.requested_proposal_kinds).toEqual(["update_s4_copy"]);
    const changedRecipient = buildA2AExtensionMaterial(
      extension({ recipient_route_fingerprint: "9".repeat(64) }),
    );
    expect(canonicalJson(m1)).not.toBe(canonicalJson(changedRecipient));
    const changedSender = buildA2AExtensionMaterial(
      extension({ sender_policy_digest: "8".repeat(64) }),
    );
    expect(canonicalJson(m1)).not.toBe(canonicalJson(changedSender));
    const visitedA = buildA2AExtensionMaterial(
      extension({ visited_bots: ["orchestrator", "role:copywriter", "role:strategist"] }),
    );
    const visitedB = buildA2AExtensionMaterial(
      extension({ visited_bots: ["role:strategist", "orchestrator", "role:copywriter"] }),
    );
    const visitedChanged = buildA2AExtensionMaterial(
      extension({ visited_bots: ["orchestrator", "role:copywriter"] }),
    );
    expect(canonicalJson(visitedA)).toBe(canonicalJson(visitedB));
    expect(visitedA.visited_bots).toEqual(["orchestrator", "role:copywriter", "role:strategist"]);
    expect(canonicalJson(visitedA)).not.toBe(canonicalJson(visitedChanged));
  });
});
