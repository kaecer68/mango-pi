import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildRoleReadinessReport, OFFICIAL_ROLE_REFS } from "../scripts/role-readiness";
import { checkProviderModelsReadOnly } from "../scripts/provider-models-readonly";
import { runBotProjectionSeed } from "../core/runtime/bot-projection";
import { createUiApp } from "../ui/server";
import {
  makeTempConfig,
  makeTempRegistryCopy,
  makeTempTenants,
  writeTenantBotOverride,
  writeTenantRoleOverride,
} from "./helpers/bot-test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function setup() {
  const registryDir = makeTempRegistryCopy(cleanups);
  const tenants = makeTempTenants(cleanups);
  const tenantsRoot = tenants.tenantsRoot;
  const tenant = "demo-tenant";
  const configPath = makeTempConfig(cleanups, {
    models: ["m-chat"],
    assistant_model: { provider: "custom-openai", model: "m-chat" },
  });
  const credentialsPath = path.join(tenants.tempRoot, "credentials.yaml");
  const secret = "sk-test-readiness-not-a-real-key";
  fs.writeFileSync(
    credentialsPath,
    [
      "version: 1",
      "providers:",
      "  custom-openai:",
      `    api_key: ${secret}`,
      '    updated_at: "2026-12-27T00:00:00.000Z"',
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  return { registryDir, tenantsRoot, tenant, configPath, credentialsPath, secret };
}

describe("W3 角色模型就緒檢查與 provider /models 唯讀檢查", () => {
  it("列出 12 位角色狀態：ready / 缺 binding / 缺憑證 / vision 缺口；不輸出金鑰", () => {
    const f = setup();
    writeTenantBotOverride(f.tenantsRoot, f.tenant, "role:copywriter", [
      "model_binding:",
      "  provider: custom-openai",
      "  model: m-chat",
      "  thinking: off",
    ]);
    writeTenantRoleOverride(f.tenantsRoot, f.tenant, "copywriter", {
      provider: "custom-openai",
      model: "m-chat",
      thinking: "off",
    });
    writeTenantBotOverride(f.tenantsRoot, f.tenant, "role:strategist", [
      "model_binding:",
      "  provider: anthropic",
      "  model: claude-sonnet-4-5",
      "  thinking: high",
    ]);
    writeTenantRoleOverride(f.tenantsRoot, f.tenant, "strategist", {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      thinking: "high",
    });
    writeTenantBotOverride(f.tenantsRoot, f.tenant, "role:reviewers/vlm-visual-qa", [
      "model_binding:",
      "  provider: custom-openai",
      "  model: m-chat",
      "  thinking: off",
    ]);
    writeTenantRoleOverride(f.tenantsRoot, f.tenant, "reviewers/vlm-visual-qa", {
      provider: "custom-openai",
      model: "m-chat",
      thinking: "off",
    });
    const seed = runBotProjectionSeed({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
    });
    expect(seed.verified).toBe(true);
    const report = buildRoleReadinessReport({
      tenant: f.tenant,
      tenantsRoot: f.tenantsRoot,
      registryDir: f.registryDir,
      configPath: f.configPath,
      credentialsPath: f.credentialsPath,
    });
    expect(report.roles).toHaveLength(12);
    expect(report.roles.map((item) => item.role_ref)).toEqual([...OFFICIAL_ROLE_REFS]);
    const copy = report.roles.find((item) => item.role_ref === "copywriter")!;
    expect(copy.status).toBe("ready");
    expect(copy.model_binding).toMatchObject({ provider: "custom-openai", model: "m-chat" });
    expect(copy.credential_ready).toBe(true);
    const macro = report.roles.find((item) => item.role_ref === "pm-macro")!;
    expect(macro.status).toBe("missing_model_binding");
    expect(macro.next_step).toContain("Team");
    const strategist = report.roles.find((item) => item.role_ref === "strategist")!;
    expect(["credential_missing", "model_disabled"]).toContain(strategist.status);
    const visual = report.roles.find((item) => item.role_ref === "reviewers/vlm-visual-qa")!;
    expect(visual.status).toBe("capability_gap");
    expect(visual.vision_required).toBe(true);
    expect(JSON.stringify(report)).not.toContain(f.secret);
    expect(report.summary.total).toBe(12);
    expect(report.summary.ready).toBeGreaterThanOrEqual(1);
  });

  it("真實 /models 唯讀檢查只送 GET 請求、不呼叫 completion；mock live_api 可驗收", async () => {
    const deepseekConfig = makeTempConfig(cleanups, {
      includeCustomOpenAI: false,
      providersExtraYaml: [
        "  deepseek:",
        "    baseUrl: http://127.0.0.1:1/v1",
      ],
    });
    const dir = path.dirname(deepseekConfig);
    const credentialsPath = path.join(dir, "credentials.yaml");
    const secret = "sk-test-deepseek-readonly-secret";
    fs.writeFileSync(
      credentialsPath,
      [
        "version: 1",
        "providers:",
        "  deepseek:",
        `    api_key: ${secret}`,
        '    updated_at: "2026-12-27T00:00:00.000Z"',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher = (async (url: any, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(
        JSON.stringify({
          object: "list",
          data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const result = await checkProviderModelsReadOnly({
      providerId: "deepseek",
      configPath: deepseekConfig,
      credentialsPath,
      modelCatalogCachePath: path.join(dir, "model-cache.json"),
      providerModelFetcher: fetcher,
    });
    expect(result.refresh_mode).toBe("live_api");
    expect(result.credential_ready).toBe(true);
    expect(result.model_count).toBeGreaterThanOrEqual(2);
    expect(result.models.map((model) => model.id)).toContain("deepseek-chat");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init?.method ?? "GET").toBe("GET");
    expect(calls[0]!.url).toContain("/models");
    expect(JSON.stringify(result)).not.toContain(secret);
  });
});


describe("W3 Setup API：角色模型就緒", () => {
  it("GET /api/setup/role-readiness 回 12 位角色狀態與下一步，不輸出金鑰", async () => {
    const f = setup();
    writeTenantBotOverride(f.tenantsRoot, f.tenant, "role:copywriter", [
      "model_binding:",
      "  provider: custom-openai",
      "  model: m-chat",
      "  thinking: off",
    ]);
    writeTenantRoleOverride(f.tenantsRoot, f.tenant, "copywriter", {
      provider: "custom-openai",
      model: "m-chat",
      thinking: "off",
    });
    const seed = runBotProjectionSeed({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
    });
    expect(seed.verified).toBe(true);
    const app = createUiApp({
      tenantsRoot: f.tenantsRoot,
      registryDir: f.registryDir,
      configPath: f.configPath,
      credentialsPath: f.credentialsPath,
      providerCenterEnv: {},
      serveSpa: false,
    });
    const res = await app.request("/api/setup/role-readiness?tenant=demo-tenant");
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.tenant).toBe("demo-tenant");
    expect(body.summary.total).toBe(12);
    expect(body.roles).toHaveLength(12);
    const copy = body.roles.find((item: any) => item.role_ref === "copywriter");
    expect(copy.status).toBe("ready");
    expect(copy.credential_ready).toBe(true);
    expect(JSON.stringify(body)).not.toContain(f.secret);
    const missing = await app.request("/api/setup/role-readiness");
    expect(missing.status).toBe(400);
  });
});
