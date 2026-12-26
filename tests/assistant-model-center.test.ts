/**
 * AI 工作區助理模型（SSOT §9.3）與能力標籤（SSOT §9.4）後端測試。
 * 全部使用隔離 temp config/tenants；不呼叫真實付費 API。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createUiApp } from "../ui/server";
import { makeTempTenantsCopy, repoRoot } from "./helpers/test-utils";
import { writeTenantRoleOverride } from "./helpers/bot-test-utils";
import {
  buildProviderCenterSnapshot,
  updateModelSlots,
} from "../core/runtime/model-catalog";
import { inferCapabilities, capabilitiesList } from "../core/runtime/model-catalog";
import { MODEL_CAPABILITY_LABELS_ZH, suggestionForRole } from "../shared/model-capabilities";

const registryDir = path.join(repoRoot(), "registry");
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function tempConfigFile(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mango-asst-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "mkt.config.yaml");
  fs.writeFileSync(file, content, "utf8");
  return file;
}

async function json(res: Response): Promise<any> {
  return (await res.json()) as any;
}

describe("provider center：assistant_model（SSOT §9.3）", () => {
  it("未設定 → snapshot assistant_model configured:false", () => {
    const configPath = tempConfigFile("version: 1\n");
    const snapshot = buildProviderCenterSnapshot({ configPath });
    expect(snapshot.assistant_model.slot).toBe("assistant");
    expect(snapshot.assistant_model.configured).toBe(false);
    expect(snapshot.assistant_model.credential_ready).toBe(false);
    expect(snapshot.assistant_model.capabilities).toEqual([]);
  });

  it("updateModelSlots 寫入 assistant_model；snapshot 回傳 credential/vision 資訊", () => {
    const configPath = tempConfigFile("version: 1\n");
    const result = updateModelSlots(
      {
        assistant_model: {
          provider: "custom-openai",
          model: "local-vision-llm",
          thinking: "low",
          max_tokens: 2048,
        },
      },
      { configPath },
    );
    expect(result.snapshot.assistant_model.configured).toBe(true);
    expect(result.snapshot.assistant_model.provider).toBe("custom-openai");
    expect(result.snapshot.assistant_model.model).toBe("local-vision-llm");
    expect(result.snapshot.assistant_model.thinking).toBe("low");
    expect(result.snapshot.assistant_model.max_tokens).toBe(2048);
    expect(result.snapshot.assistant_model.credential_ready).toBe(true); // custom-openai 不需金鑰
    expect(result.snapshot.assistant_model.vision_ready).toBe(false); // 未補 vision 標籤
    // 重新讀取 snapshot 仍保留（持久化）。
    const reread = buildProviderCenterSnapshot({ configPath });
    expect(reread.assistant_model.configured).toBe(true);
    expect(reread.assistant_model.model).toBe("local-vision-llm");
  });

  it("assistant_model 缺 provider/model → 400 ValidationError", () => {
    const configPath = tempConfigFile("version: 1\n");
    expect(() =>
      updateModelSlots({ assistant_model: { model: "x" } as any }, { configPath }),
    ).toThrow(/assistant_model/);
  });

  it("custom model 補 capability 標籤（SSOT §9.4）→ snapshot 模型 capabilities 含標籤", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const configPath = tempConfigFile("version: 1\n");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, configPath, serveSpa: false });
    const res = await app.request("/api/setup/providers/custom-openai", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        custom_models: [
          { id: "local-vision-llm", name: "本地視覺模型", capabilities: ["vision", "zh_tw"] },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    const model = body.snapshot.providers
      .find((p: any) => p.id === "custom-openai")
      .models.find((m: any) => m.id === "local-vision-llm");
    expect(model.capabilities).toContain("vision");
    expect(model.capabilities).toContain("zh_tw");
    expect(model.capabilities).toContain("text");
  });

  it("legacy llm_slots 更新不受 assistant_model 影響（回歸）", () => {
    const configPath = tempConfigFile("version: 1\n");
    const first = updateModelSlots(
      { llm_slots: { "reasoning-high": { provider: "custom-openai", model: "m1" } } },
      { configPath },
    );
    expect(first.snapshot.llm_slots.find((s) => s.slot === "reasoning-high")?.model).toBe("m1");
    expect(first.snapshot.assistant_model.configured).toBe(false);
  });
});

describe("能力推斷（SSOT §9.4 保守推估）", () => {
  it("context_window ≥ 128k → long_context；family hints 保守推估", () => {
    const flags = inferCapabilities("openai", {
      id: "gpt-4.1",
      input: ["text", "image"],
      context_window: 1_000_000,
    });
    const caps = capabilitiesList(flags);
    expect(caps).toContain("long_context");
    expect(caps).toContain("vision");
    expect(caps).toContain("coding");
    expect(caps).toContain("zh_tw");
    expect(caps).toContain("structured_output");
    // 高速低成本不會誤標在旗艦模型上。
    expect(caps).not.toContain("fast_cheap");
  });

  it("fast_cheap family hint（flash/mini/haiku）", () => {
    const caps = capabilitiesList(
      inferCapabilities("google", { id: "gemini-2.5-flash", input: ["text"] }),
    );
    expect(caps).toContain("fast_cheap");
  });

  it("shared capability labels/hints 供前端使用（SSOT §9.4）", () => {
    expect(MODEL_CAPABILITY_LABELS_ZH.vision.label).toBe("視覺理解");
    expect(MODEL_CAPABILITY_LABELS_ZH.fast_cheap.label).toBe("高速低成本");
    expect(suggestionForRole("reviewers/vlm-visual-qa").required).toContain("vision");
    expect(suggestionForRole("copywriter").suggested).toContain("creative_copy");
    expect(suggestionForRole("art-director").required).toContain("vision");
    expect(suggestionForRole("some-custom-role").suggested).toContain("text");
  });
});

describe("harness v2 context：角色執行模型與助理模型分欄（SSOT §9.3）", () => {
  it("setup scope：assistant_model 未設定 → configured:false + 明確 missing_reason 與警告", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const configPath = tempConfigFile("version: 1\n");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, configPath, serveSpa: false });
    const res = await app.request("/api/harness/v2/context?page=/setup");
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.snapshot.assistant_model.configured).toBe(false);
    expect(body.snapshot.assistant_model.missing_reason).toContain("assistant_model");
    expect(body.snapshot.assistant_warnings.join(" ")).toContain("助理模型");
    expect(body.snapshot.role_execution_model).toBeNull();
  });

  it("team scope 角色：role_execution_model 為角色明確 binding；助理模型與其分離", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    writeTenantRoleOverride(temp.tenantsRoot, "demo-tenant", "copywriter", {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      thinking: "low",
    });
    const configPath = tempConfigFile(
      [
        "providers:",
        "  custom-openai:",
        "    baseUrl: http://127.0.0.1:48080/v1",
        "assistant_model:",
        "  provider: custom-openai",
        "  model: assistant-llm",
        "",
      ].join("\n"),
    );
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, configPath, serveSpa: false });
    const res = await app.request(
      "/api/harness/v2/context?page=/team&tenant=demo-tenant&brand=nordic-roast&roleIntent=copywriter&mode=collab",
    );
    expect(res.status).toBe(200);
    const body = await json(res);
    // 角色執行模型：copywriter 的明確 binding（registry 初始值）。
    expect(body.snapshot.role_execution_model.source).toBe("role_binding");
    expect(body.snapshot.role_execution_model.role_id).toBe("copywriter");
    expect(body.snapshot.role_execution_model.provider).toBe("anthropic");
    expect(body.snapshot.role_execution_model.resolved).toBe("anthropic/claude-sonnet-4-5");
    // 助理模型：獨立 binding，不是角色模型。
    expect(body.snapshot.assistant_model.configured).toBe(true);
    expect(body.snapshot.assistant_model.provider).toBe("custom-openai");
    expect(body.snapshot.assistant_model.model).toBe("assistant-llm");
    // 非視覺 scope → 無視覺警告。
    expect(body.snapshot.assistant_warnings.join(" ")).not.toContain("視覺");
  });

  it("視覺 scope（art-director）且助理缺 vision → 明確繁中警告；助理具 vision → 無警告", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    // 先建 custom model 補 vision 標籤的版本。
    const configPath = tempConfigFile(
      [
        "providers:",
        "  custom-openai:",
        "    baseUrl: http://127.0.0.1:48080/v1",
        "    custom_models:",
        "      - id: text-only-llm",
        "        capabilities: []",
        "      - id: vision-llm",
        "        capabilities: [vision]",
        "assistant_model:",
        "  provider: custom-openai",
        "  model: text-only-llm",
        "",
      ].join("\n"),
    );
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, configPath, serveSpa: false });
    const res = await app.request(
      "/api/harness/v2/context?page=/team&tenant=demo-tenant&brand=nordic-roast&roleIntent=art-director&mode=intel",
    );
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.snapshot.assistant_model.vision_ready).toBe(false);
    expect(body.snapshot.assistant_warnings.join(" ")).toContain("不支援視覺");

    // 切到具 vision 的助理模型 → 警告消失。
    const configPath2 = tempConfigFile(
      [
        "providers:",
        "  custom-openai:",
        "    baseUrl: http://127.0.0.1:48080/v1",
        "    custom_models:",
        "      - id: vision-llm",
        "        capabilities: [vision]",
        "assistant_model:",
        "  provider: custom-openai",
        "  model: vision-llm",
        "",
      ].join("\n"),
    );
    const app2 = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, configPath: configPath2, serveSpa: false });
    const res2 = await app2.request(
      "/api/harness/v2/context?page=/team&tenant=demo-tenant&brand=nordic-roast&roleIntent=art-director&mode=intel",
    );
    const body2 = await json(res2);
    expect(body2.snapshot.assistant_model.vision_ready).toBe(true);
    expect(body2.snapshot.assistant_warnings.join(" ")).not.toContain("不支援視覺");
  });

  it("virtual actor（campaign/S5_PRODUCTION）→ role_execution_model 標示 stage/pipeline alias fallback", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const campDir = path.join(temp.tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", "camp-v5");
    fs.mkdirSync(path.join(campDir, "inputs"), { recursive: true });
    const state = {
      schema_version: 1,
      campaign_id: "camp-v5",
      tenant_id: "demo-tenant",
      brand_id: "nordic-roast",
      mode: "pro",
      pipeline_id: "full-launch",
      created_at: "2026-12-24T00:00:00.000Z",
      updated_at: "2026-12-24T00:00:00.000Z",
      inputs_snapshot: [],
      seed_contracts: [],
      stages: {
        S5_PRODUCTION: {
          status: "pending",
          role: "visual-production",
          attempts: 0,
          revision_count: 0,
          input_hashes: {},
          output_hashes: {},
          output_paths: [],
          gate_history: [],
          revision_notes: [],
        },
      },
    };
    fs.writeFileSync(path.join(campDir, "campaign_state.json"), JSON.stringify(state, null, 2), "utf8");
    const configPath = tempConfigFile(
      [
        "defaults:",
        "  model_alias: reasoning-high",
        "model_aliases:",
        "  reasoning-high:",
        "    provider: custom-openai",
        "    model: alias-llm",
        "providers:",
        "  custom-openai:",
        "    baseUrl: http://127.0.0.1:48080/v1",
        "assistant_model:",
        "  provider: custom-openai",
        "  model: assistant-llm",
        "",
      ].join("\n"),
    );
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, configPath, serveSpa: false });
    const res = await app.request(
      "/api/harness/v2/context?page=/campaigns/camp-v5&tenant=demo-tenant&brand=nordic-roast&campaignId=camp-v5&stageId=S5_PRODUCTION",
    );
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.snapshot.actor_type).toBe("virtual");
    // virtual executor：pipeline/stage model_alias fallback（SSOT §9.2），不是角色 binding。
    // S5 stage 自帶 model_alias: vlm-qa → stage alias fallback。
    expect(body.snapshot.role_execution_model.source).toBe("stage_alias");
    expect(body.snapshot.role_execution_model.resolved).toBe("alias:vlm-qa");
    expect(body.snapshot.role_execution_model.provider).toBeNull();
    // 助理模型仍是獨立 binding。
    expect(body.snapshot.assistant_model.model).toBe("assistant-llm");
  });
});
