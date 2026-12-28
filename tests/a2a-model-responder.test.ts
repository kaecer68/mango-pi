import { describe, expect, it } from "vitest";
import { createA2ATaskModelResponder } from "../core/runtime/a2a-model-responder";
import { A2AWorkerReconcileError } from "../core/runtime/a2a-worker";

function input(outputContract: { kind: "verdict" | "artifact_refs" | "proposal"; max_items: number }) {
  return {
    tenantId: "demo-tenant",
    task: {
      task_id: "task-1",
      tenant_id: "demo-tenant",
      from_bot_id: "orchestrator",
      to_bot_id: "role:copywriter",
      handoff_brief: "請整理文案",
    } as any,
    payload: {
      to_bot_id: "role:copywriter",
      source_scope: { tenant: "demo-tenant", page: "/home" },
      write_target: null,
      handoff_brief: "請整理文案",
      requested_tools: [],
      requested_proposal_kinds: outputContract.kind === "proposal" ? ["update_s4_copy"] : [],
      output_contract: outputContract,
      artifact_grants: [],
      purpose: "execute" as const,
      budget: { max_cost_usd: 1, max_calls: 1 },
      ttl_sec: 3600,
      parent_task_id: null,
      expected_sha256: null,
    },
    model: {
      provider: "test-provider",
      model: "test-model",
      thinking: "off",
      max_tokens: 512,
      model_source: "bot_binding",
    },
    call: { journalId: "jrn-1", callIndex: 1, fenceToken: 1, attemptId: "att-1" },
    message: "請整理文案",
  };
}

function fakeAssistant(text: string) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    usage: { input: 10, output: 20, cacheRead: 5, cost: { total: 0.02 } },
  } as any;
}

function responderWith(text: string | (() => string)) {
  return createA2ATaskModelResponder({
    localMockOnly: true,
    completeImpl: async () => fakeAssistant(typeof text === "function" ? text() : text),
    resolveModelImpl: () =>
      ({ provider: "test-provider", model: "test-model", baseUrl: "http://127.0.0.1:1234", maxTokens: 512 }) as any,
    resolveApiKeyImpl: () => ({ apiKey: "sk-test-not-real" }),
  });
}

describe("Phase 3 A2A model responder adapter", () => {
  it("verdict／artifact_refs／proposal JSON 解析與 usage 回傳", async () => {
    const verdict = await responderWith(JSON.stringify({ reply: "完成" }))(
      input({ kind: "verdict", max_items: 1 }),
    );
    expect(verdict.text).toBe("完成");
    expect(verdict.usage?.estimated_usd).toBe(0.02);

    const artifacts = await responderWith(
      JSON.stringify({
        reply: "已產出",
        artifacts: [
          {
            kind: "verdict",
            ref_id: "verdict-1",
            version_id: "v1",
            sha256: "a".repeat(64),
          },
        ],
      }),
    )(input({ kind: "artifact_refs", max_items: 2 }));
    expect(artifacts.artifacts).toHaveLength(1);
    expect(artifacts.artifacts?.[0]?.ref_id).toBe("verdict-1");

    const proposal = await responderWith(
      JSON.stringify({
        reply: "已提出",
        proposal: {
          kind: "update_s4_copy",
          payload: { path: "drafts/copy_main.md", content: "new" },
        },
      }),
    )(input({ kind: "proposal", max_items: 1 }));
    expect(proposal.proposal?.kind).toBe("update_s4_copy");
    expect(proposal.proposal?.payload.content).toBe("new");
  });

  it("非法 JSON／provider 錯誤／缺憑證皆回 reconcile error", async () => {
    const invalid = responderWith("not-json");
    await expect(invalid(input({ kind: "verdict", max_items: 1 }))).rejects.toBeInstanceOf(
      A2AWorkerReconcileError,
    );
    try {
      await invalid(input({ kind: "verdict", max_items: 1 }));
    } catch (error) {
      expect((error as A2AWorkerReconcileError).code).toBe("A2A_OUTPUT_INVALID");
      expect((error as A2AWorkerReconcileError).usage?.estimated_usd).toBe(0.02);
    }

    const providerFail = createA2ATaskModelResponder({
      localMockOnly: true,
      completeImpl: async () => {
        throw new Error("provider boom");
      },
      resolveModelImpl: () =>
        ({ provider: "test-provider", model: "test-model", baseUrl: "http://127.0.0.1:1234" }) as any,
      resolveApiKeyImpl: () => ({ apiKey: "sk-test-not-real" }),
    });
    try {
      await providerFail(input({ kind: "verdict", max_items: 1 }));
      throw new Error("expected error");
    } catch (error) {
      expect(error).toBeInstanceOf(A2AWorkerReconcileError);
      expect((error as A2AWorkerReconcileError).code).toBe("A2A_PROVIDER_UNKNOWN");
    }

    const missingKey = createA2ATaskModelResponder({
      completeImpl: async () => fakeAssistant('{"reply":"x"}'),
      resolveModelImpl: () =>
        ({ provider: "test-provider", model: "test-model", baseUrl: "http://127.0.0.1:1234" }) as any,
      resolveApiKeyImpl: () => ({ apiKey: undefined }),
    });
    try {
      await missingKey(input({ kind: "verdict", max_items: 1 }));
      throw new Error("expected error");
    } catch (error) {
      expect(error).toBeInstanceOf(A2AWorkerReconcileError);
      expect((error as A2AWorkerReconcileError).code).toBe("A2A_CREDENTIAL_UNAVAILABLE");
    }
  });
});
