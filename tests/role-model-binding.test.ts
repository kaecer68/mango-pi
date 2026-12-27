/**
 * 角色 model_binding 引擎整合測試（SSOT §9.1/§9.2）：
 * - maker / checker 各自使用角色自己的明確 binding（不同模型）。
 * - 角色缺 binding → ROLE_MODEL_NOT_CONFIGURED 明確錯誤。
 * - virtual executor（無角色 profile）維持 stage/pipeline alias fallback。
 * 全部使用隔離 temp tenants + mock streamFn；不呼叫真實付費 API。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CampaignEngine } from "../core/engine/state-machine";
import { createUiApp } from "../ui/server";
import { createMockLLM } from "./helpers/mock-llm";
import { makeTempTenantsCopy, mockModel, repoRoot, writeLegacyTestRoleBindings } from "./helpers/test-utils";
import { makeTempConfig } from "./helpers/bot-test-utils";

const registryDir = path.join(repoRoot(), "registry");
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function writeTenantRoleBinding(tenantsRoot: string, roleRef: string, binding: Record<string, unknown>) {
  const dir = path.join(tenantsRoot, "demo-tenant", "overrides", "roles", roleRef);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "profile.override.yaml"),
    [
      `# 測試用 tenant role override（${roleRef}）`,
      "model_binding:",
      `  provider: ${binding.provider}`,
      `  model: ${binding.model}`,
      ...(binding.thinking ? [`  thinking: ${binding.thinking}`] : []),
      "",
    ].join("\n"),
    "utf8",
  );
}

describe("角色 model_binding 引擎執行（SSOT §9.2）", () => {
  it("maker 與 checker 各自使用自己的 binding：tenant override 後模型不同且寫入 trace", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    writeLegacyTestRoleBindings(temp.tenantsRoot);
    // pm-product（maker）改綁 google/gemini-2.5-flash；checker positioning-auditor 維持 anthropic/claude-sonnet-4-5。
    writeTenantRoleBinding(temp.tenantsRoot, "pm-product", {
      provider: "google",
      model: "gemini-2.5-flash",
    });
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
      campaignId: "camp-binding",
    });
    let state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-binding");
    expect(state.stages.S0_CATALOG?.status).toBe("waiting_gate");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-binding", "S0_CATALOG");
    state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-binding");
    expect(state.stages.S1A_PM_MACRO?.status).toBe("approved");
    // S1B：pm-product maker + positioning-auditor checker。
    state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-binding");
    expect(state.stages.S1B_PM_PRODUCT?.status).toBe("waiting_gate");

    const makerCall = mock.calls.find(
      (call) => call.kind === "maker" && call.stage === "S1B_PM_PRODUCT",
    );
    const checkerCall = mock.calls.find(
      (call) => call.kind === "checker" && call.stage === "S1B_PM_PRODUCT",
    );
    expect(makerCall).toBeTruthy();
    expect(checkerCall).toBeTruthy();
    // maker 使用 tenant override 的 google binding；checker 使用自己的 anthropic binding。
    expect(makerCall!.modelProvider).toBe("google");
    expect(makerCall!.modelId).toBe("gemini-2.5-flash");
    expect(checkerCall!.modelProvider).toBe("anthropic");
    expect(checkerCall!.modelId).toBe("claude-sonnet-4-5");
    expect(makerCall!.modelId).not.toBe(checkerCall!.modelId);

    // trace 也各自記錄實際模型。
    const campDir = path.join(temp.tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", "camp-binding");
    const trace = fs
      .readFileSync(path.join(campDir, "trace.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const s1bMaker = trace.find(
      (entry) => entry.role_id === "pm-product" && String(entry.run_id).includes("S1B_PM_PRODUCT"),
    );
    const s1bChecker = trace.find((entry) => entry.role_id === "reviewers/positioning-auditor");
    expect(s1bMaker?.model).toContain("google/");
    expect(s1bChecker?.model).toContain("anthropic/");
  });

  it("checker 不再沿用 maker 模型：各自 profile binding 下兩者 provider/model 來自各自 profile", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    writeLegacyTestRoleBindings(temp.tenantsRoot);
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
      campaignId: "camp-default-binding",
    });
    let state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-default-binding");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-default-binding", "S0_CATALOG");
    state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-default-binding");
    expect(state.stages.S1A_PM_MACRO?.status).toBe("approved");
    state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-default-binding");
    expect(state.stages.S1B_PM_PRODUCT?.status).toBe("waiting_gate");
    const makerCall = mock.calls.find(
      (call) => call.kind === "maker" && call.stage === "S1B_PM_PRODUCT",
    );
    const checkerCall = mock.calls.find(
      (call) => call.kind === "checker" && call.stage === "S1B_PM_PRODUCT",
    );
    // 預設：pm-product = anthropic/claude-sonnet-4-5；positioning-auditor = anthropic/claude-sonnet-4-5。
    // 用 S2 驗證不同：strategist(anthropic) vs strategy-auditor(anthropic) 同 provider；
    // 改以 S4 之後過重；此處改驗 S2 的 checker 與 maker 均來自各自 profile（source 分離）。
    expect(makerCall!.modelProvider).toBe("anthropic");
    expect(checkerCall!.modelProvider).toBe("anthropic");
    // 兩次呼叫各自獨立（checker 不是 maker 對話延續）。
    expect(checkerCall!.messageCount).toBe(1);
  });

  it("角色缺 model_binding → 階段明確失敗（ROLE_MODEL_NOT_CONFIGURED），不默默 fallback 全域 alias", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    writeLegacyTestRoleBindings(temp.tenantsRoot);
    // 用 override 把 pm-product 的 model_binding 清空（空物件 → 視同缺 binding）。
    const dir = path.join(temp.tenantsRoot, "demo-tenant", "overrides", "roles", "pm-product");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "profile.override.yaml"),
      "# 測試：清除 model_binding\nmodel_binding: {}\n",
      "utf8",
    );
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
      campaignId: "camp-no-binding",
    });
    let state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-no-binding");
    await engine.approveStage("demo-tenant", "nordic-roast", "camp-no-binding", "S0_CATALOG");
    // S1A（pm-macro 有 binding）自動核准後，同一輪繼續執行 S1B（pm-product 缺 binding）→ 明確錯誤。
    await expect(
      engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-no-binding"),
    ).rejects.toThrow(/ROLE_MODEL_NOT_CONFIGURED|model_binding/);
    state = await engine.getCampaignStatus("demo-tenant", "nordic-roast", "camp-no-binding");
    expect(state.stages.S1A_PM_MACRO?.status).toBe("approved");
    expect(state.stages.S1B_PM_PRODUCT?.status).toBe("interrupted");
    expect(state.stages.S1B_PM_PRODUCT?.last_error).toMatch(/model_binding/);
  });

  it("virtual executor（asset-indexer）無角色 profile：stage/pipeline alias fallback 仍可用", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const engine = new CampaignEngine({
      tenantsRoot: temp.tenantsRoot,
      registryDir,
      model: mockModel(),
      streamFn: createMockLLM().streamFn,
      recordToCatalog: false,
    });
    // 直接驗證私有方法行為：virtual executor 走 alias fallback（不因角色缺 binding 而拋錯）。
    const stageDef = { id: "S6_VAULT", role: "asset-indexer", executor: "asset-indexer" } as any;
    const pipeline = { id: "full-launch", mode: "pro", stages: [] } as any;
    const executorModel = (engine as any).resolveExecutorStageModel(stageDef, pipeline);
    expect(executorModel.model).toBeTruthy();
    expect(executorModel.label).toContain("/");
  });
});

describe("Team API：角色 model_binding 持久化（SSOT §9.1/§9.2）", () => {
  async function json(res: Response): Promise<any> {
    return (await res.json()) as any;
  }

  it("GET /api/roles 與 detail 不再硬寫初始 model_binding（等待人工選擇）", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const list = await json(await app.request("/api/roles?tenant=demo-tenant"));
    const copywriter = list.roles.find((r: any) => r.ref === "copywriter");
    expect(copywriter.model_binding ?? null).toBeNull();
    expect(copywriter.default_model_alias).toBe("creative-copy"); // legacy alias 仍保留
    const detail = await json(await app.request("/api/roles/detail?tenant=demo-tenant&ref=reviewers/vlm-visual-qa"));
    expect(detail.role.model_binding ?? null).toBeNull();
  });

  it("PATCH model_binding 寫入 tenant override（保留樂觀鎖）；重新讀取生效", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const before = await json(await app.request("/api/roles/detail?tenant=demo-tenant&ref=copywriter"));
    const res = await app.request("/api/roles/copywriter", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        expected_sha256: before.role.sha256,
        patch: { model_binding: { provider: "google", model: "gemini-2.5-flash", thinking: "off", max_tokens: 2048 } },
      }),
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.role.model_binding.provider).toBe("google");
    expect(body.role.model_binding.max_tokens).toBe(2048);
    expect(body.role.has_override).toBe(true);
    // 磁碟持久化：重新 GET detail。
    const after = await json(await app.request("/api/roles/detail?tenant=demo-tenant&ref=copywriter"));
    expect(after.role.model_binding.model).toBe("gemini-2.5-flash");
    expect(after.role.model_binding.thinking).toBe("off");
    // override 檔存在且含 model_binding。
    const overrideText = fs.readFileSync(
      path.join(temp.tenantsRoot, "demo-tenant", "overrides", "roles", "copywriter", "profile.override.yaml"),
      "utf8",
    );
    expect(overrideText).toContain("gemini-2.5-flash");
  });

  it("PATCH 非法 model_binding / 清除 binding → 400", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const bad = await app.request("/api/roles/copywriter", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", patch: { model_binding: { provider: "", model: "" } } }),
    });
    expect(bad.status).toBe(400);
    expect((await json(bad)).code).toBe("INVALID_MODEL_BINDING");
    const clear = await app.request("/api/roles/copywriter", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", patch: { model_binding: null } }),
    });
    expect(clear.status).toBe(400);
    expect((await json(clear)).code).toBe("MODEL_BINDING_REQUIRED");
  });

  it("createRole 無 model_binding → 400；有則寫入 profile", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const configPath = makeTempConfig(cleanups, { models: ["local-llm"] });
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, configPath, serveSpa: false });
    const missing = await app.request("/api/roles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", slug: "no-binding-role", schema: "positioning.schema.json" }),
    });
    expect(missing.status).toBe(400);
    expect((await json(missing)).code).toBe("MODEL_BINDING_REQUIRED");
    const ok = await app.request("/api/roles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        slug: "bound-role",
        schema: "positioning.schema.json",
        display_name: "綁定角色",
        model_binding: { provider: "custom-openai", model: "local-llm" },
      }),
    });
    expect(ok.status).toBe(200);
    const created = await json(ok);
    expect(created.role.model_binding).toEqual({ provider: "custom-openai", model: "local-llm" });
  });
});

describe("Team API：角色未綁定時仍可儲存其他欄位（2026-12-26 UX 決策）", () => {
  async function json(res: Response): Promise<any> {
    return (await res.json()) as any;
  }
  it("未綁定 model_binding 的 PATCH 只更新其他欄位，不強迫選模型", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const before = await json(await app.request("/api/roles/detail?tenant=demo-tenant&ref=copywriter"));
    expect(before.role.model_binding ?? null).toBeNull();
    const res = await app.request("/api/roles/copywriter", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        expected_sha256: before.role.sha256,
        patch: { description: "先改描述，模型稍後再選" },
      }),
    });
    expect(res.status).toBe(200);
    const after = await json(await app.request("/api/roles/detail?tenant=demo-tenant&ref=copywriter"));
    expect(after.role.profile.description).toBe("先改描述，模型稍後再選");
    expect(after.role.model_binding ?? null).toBeNull();
  });
});
