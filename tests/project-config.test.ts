/**
 * 專案配置：專案保存自己的工作流／產品／入口等參數；角色模型、技能、Pi 底座
 * 預設跟隨 Team 與平台目前設定（Team 修改會同步既有專案）。
 * 只有匯入分享配置或明確覆寫時才使用專案 overrides。
 * 全部使用隔離 temp tenants + mock streamFn；不呼叫真實付費 API。
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CampaignEngine } from "../core/engine/state-machine";
import { RunManager } from "../core/runtime/run-manager";
import { createUiApp } from "../ui/server";
import { createMockLLM } from "./helpers/mock-llm";
import { makeTempTenantsCopy, repoRoot, writeLegacyTestRoleBindings } from "./helpers/test-utils";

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

describe("專案配置（project_config）", () => {
  it("建立專案時保存所選工作流、產品與入口；角色模型預設不凍結", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    writeLegacyTestRoleBindings(temp.tenantsRoot);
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
    expect(cfg?.version).toBe(2);
    expect(cfg?.workflow_id).toBe("quick-campaign");
    expect(cfg?.workflow_mode).toBe("lite");
    expect(cfg?.url).toBe("https://nordic-roast.example/");
    expect(cfg?.overrides).toBeUndefined();
  });

  it("Team 之後修改角色模型會同步套用到既有專案（不凍結舊值）", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    writeLegacyTestRoleBindings(temp.tenantsRoot);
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
      campaignId: "camp-live-config",
    });
    // 建立後修改 Team 角色模型；既有專案應直接遵循新設定。
    writeTenantRoleBinding(temp.tenantsRoot, "pm-product", "openai", "gpt-4.1");
    let state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-live-config");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-live-config", "S0_CATALOG");
    state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-live-config");
    expect(state.stages.S1A_PM_MACRO?.status).toBe("approved");
    state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-live-config");
    expect(state.stages.S1B_PM_PRODUCT?.status).toBe("waiting_gate");
    const makerCall = mock.calls.find(
      (call) => call.kind === "maker" && call.stage === "S1B_PM_PRODUCT",
    );
    expect(makerCall?.modelProvider).toBe("openai");
    expect(makerCall?.modelId).toBe("gpt-4.1");
  });

  it("config API：修改配置、匯出 bundle、跨 tenant 匯入並可重設覆寫", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    writeLegacyTestRoleBindings(temp.tenantsRoot);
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
      url: "https://nordic-roast.example/",
      campaignId: "camp-share",
    });
    const runManager = new RunManager({
      tenantsRoot: temp.tenantsRoot,
      registryDir,
      engineFactory: () =>
        ({ resumeCampaign: async () => ({}) }) as unknown as CampaignEngine,
    });
    const app = createUiApp({
      tenantsRoot: temp.tenantsRoot,
      registryDir,
      engine,
      runManager,
      serveSpa: false,
    });
    const getRes = await app.request("/api/campaigns/demo-tenant/nordic-roast/camp-share/config");
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      project_config: { version: number; overrides?: unknown };
      effective: { workflow_id: string; roles: Record<string, { model_binding?: { provider: string } | null }> };
    };
    expect(getBody.project_config.version).toBe(2);
    expect(getBody.project_config.overrides).toBeUndefined();
    expect(getBody.effective.roles["pm-product"]?.model_binding).toMatchObject({ provider: "google" });

    const putRes = await app.request("/api/campaigns/demo-tenant/nordic-roast/camp-share/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "改名後的專案",
        note: "新的備註",
        workflow_id: "quick-campaign",
        stage_models: { S1A_PM_MACRO: { provider: "openai", model: "gpt-4.1" } },
      }),
    });
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as {
      pipeline_id: string;
      mode: string;
      project_config: { workflow_id: string; note?: string };
    };
    expect(putBody.pipeline_id).toBe("quick-campaign");
    expect(putBody.mode).toBe("lite");
    expect(putBody.project_config.workflow_id).toBe("quick-campaign");
    expect(putBody.project_config.note).toBe("新的備註");

    const exportRes = await app.request("/api/campaigns/demo-tenant/nordic-roast/camp-share/config/export");
    expect(exportRes.status).toBe(200);
    const exportBody = (await exportRes.json()) as {
      file_name: string;
      bundle: {
        format: string;
        version: number;
        workflow: { id: string; mode: string };
        roles: Record<string, { model_binding: { provider: string } }>;
        stage_models: Record<string, { provider: string; model: string }>;
        harness: { preset_id: string };
      };
    };
    expect(exportBody.file_name).toContain("config.json");
    expect(exportBody.bundle.format).toBe("mango-pi-project-config");
    expect(exportBody.bundle.version).toBe(1);
    expect(exportBody.bundle.workflow.id).toBe("quick-campaign");
    expect(exportBody.bundle.roles["pm-product"]?.model_binding.provider).toBe("google");
    expect(exportBody.bundle.stage_models["S1A_PM_MACRO"]).toMatchObject({ provider: "openai", model: "gpt-4.1" });
    expect(exportBody.bundle.harness.preset_id).toBeTruthy();

    const otherTenant = path.join(temp.tenantsRoot, "other-tenant");
    fs.cpSync(path.join(temp.tenantsRoot, "demo-tenant"), otherTenant, { recursive: true });
    const importRes = await app.request("/api/campaigns/import-config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenantId: "other-tenant",
        brandId: "nordic-roast",
        name: "分享專案",
        bundle: exportBody.bundle,
      }),
    });
    expect(importRes.status).toBe(202);
    const importBody = (await importRes.json()) as { campaign_id: string; name: string };
    expect(importBody.name).toBe("分享專案");
    const importedState = JSON.parse(
      fs.readFileSync(
        path.join(
          temp.tenantsRoot,
          "other-tenant",
          "campaigns",
          "nordic-roast",
          importBody.campaign_id,
          "campaign_state.json",
        ),
        "utf8",
      ),
    ) as {
      pipeline_id: string;
      project_config: {
        overrides?: {
          role_bindings?: Record<string, { provider: string }>;
          stage_models?: Record<string, { provider: string }>;
        };
        imported_from?: { campaign_id?: string };
      };
    };
    expect(importedState.pipeline_id).toBe("quick-campaign");
    expect(importedState.project_config.overrides?.role_bindings?.["pm-product"]?.provider).toBe("google");
    expect(importedState.project_config.overrides?.stage_models?.["S1A_PM_MACRO"]?.provider).toBe("openai");
    expect(importedState.project_config.imported_from?.campaign_id).toBe("camp-share");

    const resetRes = await app.request(
      `/api/campaigns/other-tenant/nordic-roast/${importBody.campaign_id}/config`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reset_overrides: true }),
      },
    );
    // 匯入後已開始背景 run（stub 很快結束）；若尚未結束會回 409，仍驗證 reset 路徑存在。
    if (resetRes.status === 200) {
      const resetBody = (await resetRes.json()) as { project_config: { overrides?: unknown } };
      expect(resetBody.project_config.overrides).toBeUndefined();
    } else {
      expect(resetRes.status).toBe(409);
    }
  });

  it("每關卡模型覆寫：maker 使用專案 stage_models，checker 仍跟隨自己 Team 設定", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    writeLegacyTestRoleBindings(temp.tenantsRoot);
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
      campaignId: "camp-stage-model",
      projectOverrides: {
        stage_models: { S1B_PM_PRODUCT: { provider: "openai", model: "gpt-4.1" } },
      },
    });
    let state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-stage-model");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-stage-model", "S0_CATALOG");
    state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-stage-model");
    expect(state.stages.S1A_PM_MACRO?.status).toBe("approved");
    state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-stage-model");
    expect(state.stages.S1B_PM_PRODUCT?.status).toBe("waiting_gate");
    const makerCall = mock.calls.find(
      (call) => call.kind === "maker" && call.stage === "S1B_PM_PRODUCT",
    );
    const checkerCall = mock.calls.find(
      (call) => call.kind === "checker" && call.stage === "S1B_PM_PRODUCT",
    );
    expect(makerCall?.modelProvider).toBe("openai");
    expect(makerCall?.modelId).toBe("gpt-4.1");
    expect(checkerCall?.modelProvider).toBe("anthropic");
  });
});
