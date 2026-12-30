import path from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./helpers/test-utils";
import { validateA2ADispatchTarget } from "../core/runtime/a2a-contracts";
import type { A2ADispatchPayload } from "../shared/a2a-types";

const registryDir = path.join(repoRoot(), "registry");

function payload(overrides: Partial<A2ADispatchPayload> = {}): A2ADispatchPayload {
  return {
    to_bot_id: "role:copywriter",
    source_scope: { tenant: "demo-tenant", page: "/home" },
    write_target: null,
    handoff_brief: "請整理本週文案方向",
    requested_tools: [],
    requested_proposal_kinds: ["update_s4_copy"],
    output_contract: { kind: "proposal", max_items: 1 },
    artifact_grants: [],
    purpose: "execute",
    budget: { max_cost_usd: 1, max_calls: 1 },
    ttl_sec: 3600,
    parent_task_id: null,
    expected_sha256: null,
    ...overrides,
  };
}

function validate(overrides: Partial<A2ADispatchPayload> = {}, input: Record<string, unknown> = {}) {
  return validateA2ADispatchTarget({
    payload: payload(overrides),
    senderBotId: "orchestrator",
    tenant: "demo-tenant",
    registryDir,
    ...input,
  });
}

describe("Phase 3 A2A：target validator（recipient／allow／hop／loop）", () => {
  it("orchestrator outbox allow 與 copywriter inbox allow 相符時通過，hop+1", () => {
    const res = validate();
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.sender.id).toBe("orchestrator");
      expect(res.recipient.id).toBe("role:copywriter");
      expect(res.hop).toBe(1);
      expect(res.visitedBots).toEqual(["role:copywriter"]);
    }
  });

  it("跨 tenant、自己分派自己、未知 recipient、visited 迴圈都拒絕", () => {
    const cross = validate({ source_scope: { tenant: "other-tenant", page: "/home" } });
    expect(cross.ok).toBe(false);
    if (!cross.ok) expect(cross.issue.code).toBe("A2A_CROSS_TENANT");
    const self = validate({ to_bot_id: "orchestrator" });
    expect(self.ok).toBe(false);
    if (!self.ok) expect(self.issue.code).toBe("A2A_LOOP_DETECTED");
    const unknown = validate({ to_bot_id: "role:does-not-exist" });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.issue.code).toBe("A2A_RECIPIENT_NOT_ALLOWED");
    const loop = validate({}, { visitedBots: ["role:copywriter"] });
    expect(loop.ok).toBe(false);
    if (!loop.ok) expect(loop.issue.code).toBe("A2A_LOOP_DETECTED");
  });

  it("hop 超過 max_hops 拒絕；sender 不存在拒絕", () => {
    const tooHop = validate({}, { parentHop: 2 });
    expect(tooHop.ok).toBe(false);
    if (!tooHop.ok) expect(tooHop.issue.code).toBe("A2A_HOP_LIMIT_EXCEEDED");
    const tooManyVisited = validate(
      {},
      { visitedBots: Array.from({ length: 8 }, (_, i) => `bot-${i}`) },
    );
    expect(tooManyVisited.ok).toBe(false);
    if (!tooManyVisited.ok) expect(tooManyVisited.issue.code).toBe("A2A_HOP_LIMIT_EXCEEDED");
    const noSender = validate({}, { senderBotId: "role:does-not-exist" });
    expect(noSender.ok).toBe(false);
    if (!noSender.ok) expect(noSender.issue.code).toBe("A2A_SENDER_NOT_AVAILABLE");
  });
});
