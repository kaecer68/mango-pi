/**
 * 專案配置快照：工作流、角色模型、技能、底座在建立專案時寫入 project_config；
 * 複製專案沿用快照；執行時以專案快照優先（不再被後續租戶變更影響）。
 * 全部使用隔離 temp tenants + mock streamFn；不呼叫真實付費 API。
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CampaignEngine } from "../core/engine/state-machine";
import { createMockLLM } from "./helpers/mock-llm";
import { makeTempTenantsCopy, repoRoot } from "./helpers/test-utils";

const registryDir = path.join(repoRoot(), "registry");
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function writeTenantRoleBinding(tenantsRoot: string, roleRef: string, provider: string, model: string) {
  const dir = path.join(tenantsRoot, "demo-tenant", "overrides", "roles", roleRef);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "profile.override.yaml"),
    `model_binding:\n  provider: ${provider}\n  model: ${model}\n`,
    "utf8",
  );
}

describe("專案配置快照（project_config）", () => {
  it("建立專案時保存所選工作流、角色模型、技能與底座快照", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    writeTenantRoleBinding(temp.tenantsRoot, "pm-product", "google", "gemini-2.5-flash");
    const engine = new CampaignEngine({
      tenantsRoot: temp.tenantsRoot,
      registryDir,
      streamFn: createMockLLM().streamFn,
      recordToCatalog: false,
    });
    await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      pipelineId: "quick-campaign",
      url: "https://nordic-roast.example/",
      campaignId: "camp-config",
    });
    const state = await engine.getCampaignStatus("demo-tenant", "nordic-roast", "camp-config");
    expect(state.pipeline_id).toBe("quick-campaign");
    expect(state.mode).toBe("lite");
    const cfg = state.project_config;
    expect(cfg?.workflow_id).toBe("quick-campaign");
    expect(cfg?.workflow_mode).toBe("lite");
    expect(cfg?.role_bindings["pm-product"]).toMatchObject({ provider: "google", model: "gemini-2.5-flash" });
    expect(cfg?.role_bindings["pm-macro"]).toBeTruthy();
    expect(cfg?.stage_skills["S1B_PM_PRODUCT"]).toContain("product-marketing");
    expect(cfg?.stage_checker_skills["S1B_PM_PRODUCT"]).toContain("marketing-council");
    expect(cfg?.harness?.preset_id).toBeTruthy();
  });

  it("建立後變更租戶角色模型，不影響已建立專案的快照模型", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    writeTenantRoleBinding(temp.tenantsRoot, "pm-product", "google", "gemini-2.5-flash");
    const mock = createMockLLM();
    const engine = new CampaignEngine({
      tenantsRoot: temp.tenantsRoot,
      registryDir,
      streamFn: mock.streamFn,
      recordToCatalog: false,
    });
    await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      url: "https://nordic-roast.example/",
      campaignId: "camp-snapshot",
    });
    // 建立後才把租戶角色模型改掉；專案應仍用快照的 google。
    writeTenantRoleBinding(temp.tenantsRoot, "pm-product", "openai", "gpt-4.1");
    let state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-snapshot");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-snapshot", "S0_CATALOG");
    state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-snapshot");
    expect(state.stages.S1A_PM_MACRO?.status).toBe("approved");
    state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-snapshot");
    expect(state.stages.S1B_PM_PRODUCT?.status).toBe("waiting_gate");
    const makerCall = mock.calls.find(
      (call) => call.kind === "maker" && call.stage === "S1B_PM_PRODUCT",
    );
    expect(makerCall?.modelProvider).toBe("google");
    expect(makerCall?.modelId).toBe("gemini-2.5-flash");
  });
});
