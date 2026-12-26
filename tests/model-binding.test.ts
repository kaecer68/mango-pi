/**
 * 單一模型解析器（SSOT §9.2）與 ModelBinding 契約測試。
 * 全部使用隔離 temp config；不呼叫真實付費 API。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AssistantModelNotConfiguredError,
  readAssistantModelBinding,
  resolveAssistantModel,
  resolveBinding,
  resolveBindingThinking,
  resolveModelBinding,
  resolveRoleModelBinding,
  RoleModelNotConfiguredError,
} from "../core/runtime/model-binding";
import { loadMktConfig } from "../core/runtime/agent-factory";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function tempConfig(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mango-mb-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "mkt.config.yaml");
  fs.writeFileSync(file, content, "utf8");
  return file;
}

describe("resolveModelBinding：明確 binding 直接解析（SSOT §9.2）", () => {
  it("provider/model/thinking/max_tokens 直接解析；max_tokens 覆寫 maxTokens", () => {
    const config = loadMktConfig(tempConfig("version: 1\n"));
    const model = resolveModelBinding(
      { provider: "custom-openai", model: "local-llm", max_tokens: 1234 },
      config,
    );
    expect(model.provider).toBe("custom-openai");
    expect(model.id).toBe("local-llm");
    expect(model.maxTokens).toBe(1234);
    expect(model.baseUrl).toBe("http://127.0.0.1:8080/v1");
  });

  it("config.providers baseUrl/api 覆寫生效（不走 alias）", () => {
    const config = loadMktConfig(
      tempConfig(
        [
          "providers:",
          "  openai:",
          "    baseUrl: http://127.0.0.1:4999/v1",
          "    api: openai-completions",
          "",
        ].join("\n"),
      ),
    );
    const model = resolveModelBinding({ provider: "openai", model: "mock-model" }, config);
    expect(model.baseUrl).toBe("http://127.0.0.1:4999/v1");
    expect(model.api).toBe("openai-completions");
  });

  it("deepseek-flash binding 補上 image 輸入（視覺品檢相容行為）", () => {
    const config = loadMktConfig(tempConfig("version: 1\n"));
    const model = resolveModelBinding({ provider: "deepseek", model: "deepseek-v4-flash" }, config);
    expect(model.input).toContain("image");
  });

  it("thinking 正規化：合法值保留、其餘 off", () => {
    expect(resolveBindingThinking({ provider: "a", model: "b", thinking: "high" })).toBe("high");
    expect(resolveBindingThinking({ provider: "a", model: "b", thinking: "bogus" } as any)).toBe("off");
    expect(resolveBindingThinking({ provider: "a", model: "b" })).toBe("off");
  });

  it("resolveBinding 回傳 label 與 binding", () => {
    const resolved = resolveBinding({ provider: "custom-openai", model: "m1" });
    expect(resolved.label).toBe("custom-openai/m1");
    expect(resolved.binding.model).toBe("m1");
  });
});

describe("resolveRoleModelBinding：缺 binding 明確錯誤（SSOT §9.1/§9.2）", () => {
  it("profile 有 model_binding → 解析成功", () => {
    const resolved = resolveRoleModelBinding(
      "copywriter",
      { model_binding: { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "low" } },
      loadMktConfig(tempConfig("version: 1\n")),
    );
    expect(resolved.model.id).toBe("claude-sonnet-4-5");
    expect(resolved.thinking).toBe("low");
  });

  it("profile 缺 model_binding → RoleModelNotConfiguredError（不 fallback 全域 alias）", () => {
    try {
      resolveRoleModelBinding("ghost-role", { default_model_alias: "reasoning-high" });
      expect.unreachable("應拋錯");
    } catch (error) {
      expect(error).toBeInstanceOf(RoleModelNotConfiguredError);
      expect((error as RoleModelNotConfiguredError).code).toBe("ROLE_MODEL_NOT_CONFIGURED");
      expect((error as Error).message).toContain("ghost-role");
    }
  });

  it("profile 為 null（角色不存在）→ 同樣明確錯誤", () => {
    expect(() => resolveRoleModelBinding("missing", null)).toThrow(RoleModelNotConfiguredError);
  });

  it("binding 格式不合法（缺 model）→ 明確錯誤", () => {
    expect(() =>
      resolveRoleModelBinding("bad", { model_binding: { provider: "openai" } as any }),
    ).toThrow(RoleModelNotConfiguredError);
  });
});

describe("assistant_model 獨立全域 binding（SSOT §9.3）", () => {
  it("config 無 assistant_model → AssistantModelNotConfiguredError", () => {
    const config = loadMktConfig(tempConfig("version: 1\n"));
    expect(() => readAssistantModelBinding(config)).toThrow(AssistantModelNotConfiguredError);
    expect(() => resolveAssistantModel(config)).toThrow(/assistant_model/);
  });

  it("config 有 assistant_model → 解析（且與 model_aliases 無關）", () => {
    const config = loadMktConfig(
      tempConfig(
        [
          "model_aliases:",
          "  reasoning-high:",
          "    provider: anthropic",
          "    model: claude-sonnet-4-5",
          "assistant_model:",
          "  provider: google",
          "  model: gemini-2.5-flash",
          "  thinking: off",
          "",
        ].join("\n"),
      ),
    );
    const resolved = resolveAssistantModel(config);
    expect(resolved.model.id).toBe("gemini-2.5-flash");
    expect(resolved.binding.provider).toBe("google");
  });

  it("registry 角色不硬寫預設 model_binding（由使用者在 Team 選擇）", async () => {
    const { loadEffectiveRoleProfile } = await import("../core/engine/override-resolver");
    const { defaultRegistryDir } = await import("../core/tenant/workspace");
    const { normalizeModelBinding } = await import("../shared/model-binding");
    const registryDir = defaultRegistryDir();
    const roles = [
      "art-director",
      "copywriter",
      "distribution-ops",
      "pm-macro",
      "pm-product",
      "site-crawler",
      "strategist",
      "video-director",
      "reviewers/brief-auditor",
      "reviewers/copy-auditor",
      "reviewers/positioning-auditor",
      "reviewers/strategy-auditor",
      "reviewers/vlm-visual-qa",
    ];
    for (const role of roles) {
      const profile = loadEffectiveRoleProfile(registryDir, role).profile;
      expect(normalizeModelBinding(profile.model_binding), role).toBeUndefined();
    }
  });
});
