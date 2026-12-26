/**
 * Phase 2B：headless model resolution 收斂（feature flag MANGO_BOT_ROUTER）。
 *
 * 全部使用 temp tenants / temp registry / temp config + mock streamFn；
 * 零真實 provider 呼叫；憑證檔只含假 key 且不輸出。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import { createAssistantMessageEventStream } from "@mariozechner/pi-ai";
import { CampaignEngine } from "../core/engine/state-machine";
import { TaskRunner } from "../core/engine/task-runner";
import { VideoPipelineEngine } from "../core/engine/video-pipeline";
import { runEvalFile } from "../core/eval/eval-runner";
import { loadMktConfig } from "../core/runtime/agent-factory";
import { resolveBotModel } from "../core/runtime/bot-model";
import {
  HeadlessBotModelError,
  resolveHeadlessRoleModel,
} from "../core/runtime/bot-headless";
import { runBotProjectionSeed } from "../core/runtime/bot-projection";
import { sha256Text } from "../core/runtime/yaml-guard";
import { isBotRouterEnabled, BOT_ROUTER_ENV_FLAG } from "../shared/feature-flags";
import { createMockLLM } from "./helpers/mock-llm";
import { makeTempTenantsCopy, mockModel, repoRoot } from "./helpers/test-utils";
import {
  makeTempConfig,
  makeTempRegistryCopy,
  makeTempTenants,
  writeTenantBotOverride,
  writeTenantRoleOverride,
} from "./helpers/bot-test-utils";

const cleanups: Array<() => void> = [];
const ORIGINAL_ENV_FLAG = process.env[BOT_ROUTER_ENV_FLAG];

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  if (ORIGINAL_ENV_FLAG === undefined) delete process.env[BOT_ROUTER_ENV_FLAG];
  else process.env[BOT_ROUTER_ENV_FLAG] = ORIGINAL_ENV_FLAG;
});

const P2B_PROVIDER = "custom-openai";
const P2B_MODELS = [
  "m-primary",
  "m-chat",
  "m-exec",
  "m-review",
  "m-stage",
  "m-role",
  "m-alt",
  "m-vision",
];

interface Binding {
  provider: string;
  model: string;
  thinking?: string;
  max_tokens?: number;
}

function writesRoleAndOverrides(
  tenantsRoot: string,
  roleRef: string,
  binding: Binding,
  purposeOverrides?: Record<string, Binding>,
): void {
  writeTenantRoleOverride(tenantsRoot, "demo-tenant", roleRef, {
    provider: binding.provider,
    model: binding.model,
    ...(binding.thinking ? { thinking: binding.thinking } : {}),
    ...(binding.max_tokens !== undefined ? { max_tokens: binding.max_tokens } : {}),
  });
  if (!purposeOverrides || Object.keys(purposeOverrides).length === 0) return;
  const lines = [
    "model_binding:",
    `  provider: ${binding.provider}`,
    `  model: ${binding.model}`,
  ];
  if (binding.thinking) lines.push(`  thinking: ${binding.thinking}`);
  if (binding.max_tokens !== undefined) lines.push(`  max_tokens: ${binding.max_tokens}`);
  lines.push("purpose_overrides:");
  for (const [purpose, b] of Object.entries(purposeOverrides)) {
    lines.push(`  ${purpose}:`, `    provider: ${b.provider}`, `    model: ${b.model}`);
    if (b.thinking) lines.push(`    thinking: ${b.thinking}`);
    if (b.max_tokens !== undefined) lines.push(`    max_tokens: ${b.max_tokens}`);
  }
  writeTenantBotOverride(tenantsRoot, "demo-tenant", `role:${roleRef}`, lines);
}

function writeCredentials(tempRoot: string): string {
  const file = path.join(tempRoot, "credentials.yaml");
  fs.writeFileSync(
    file,
    [
      "version: 1",
      "providers:",
      `  ${P2B_PROVIDER}:`,
      "    api_key: sk-phase2b-not-a-real-key",
      '    updated_at: "2026-12-26T00:00:00.000Z"',
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  return file;
}

interface P2BSetupOptions {
  /** 覆寫某些 role 的 binding（未列出的用預設 m-exec / m-review）。 */
  bindings?: Record<string, Binding>;
  purposeOverrides?: Record<string, Record<string, Binding>>;
  bindDefaults?: boolean;
}

function setupP2B(options: P2BSetupOptions = {}) {
  const registryDir = makeTempRegistryCopy(cleanups);
  const tenants = makeTempTenants(cleanups);
  const configPath = makeTempConfig(cleanups, {
    models: P2B_MODELS,
    assistant_model: { provider: P2B_PROVIDER, model: "m-primary" },
  });
  const credentialsPath = writeCredentials(tenants.tempRoot);
  const tenantsRoot = tenants.tenantsRoot;
  const f = { registryDir, tenantsRoot, tenantDir: path.join(tenantsRoot, "demo-tenant"), configPath, credentialsPath, tenants };
  if (options.bindDefaults !== false) {
    const exec: Binding = { provider: P2B_PROVIDER, model: "m-exec", thinking: "low", max_tokens: 2048 };
    const review: Binding = { provider: P2B_PROVIDER, model: "m-review", thinking: "off" };
    const defaults: Record<string, Binding> = {
      "site-crawler": exec,
      "pm-macro": exec,
      "pm-product": exec,
      "reviewers/positioning-auditor": review,
      "strategist": exec,
      "reviewers/strategy-auditor": review,
      "copywriter": exec,
      "reviewers/copy-auditor": review,
      "art-director": exec,
      "reviewers/brief-auditor": review,
      "reviewers/vlm-visual-qa": { provider: P2B_PROVIDER, model: "m-vision", thinking: "off" },
      "video-director": exec,
      "distribution-ops": exec,
    };
    for (const [roleRef, binding] of Object.entries({ ...defaults, ...(options.bindings ?? {}) })) {
      writesRoleAndOverrides(
        tenantsRoot,
        roleRef,
        binding,
        options.purposeOverrides?.[roleRef],
      );
    }
  } else if (options.bindings) {
    for (const [roleRef, binding] of Object.entries(options.bindings)) {
      writesRoleAndOverrides(tenantsRoot, roleRef, binding, options.purposeOverrides?.[roleRef]);
    }
  } else if (options.purposeOverrides) {
    throw new Error("purposeOverrides 需要 bindings");
  }
  const seed = runBotProjectionSeed({ registryDir, tenantsRoot, configPath });
  expect(seed.verified).toBe(true);
  return f;
}

type P2BSetup = ReturnType<typeof setupP2B>;

function makeEngine(
  f: P2BSetup,
  streamFn: StreamFn,
  options: {
    botRouterEnabled?: boolean;
    model?: any;
    recordToCatalog?: boolean;
  } = {},
) {
  return new CampaignEngine({
    tenantsRoot: f.tenantsRoot,
    registryDir: f.registryDir,
    mktConfig: loadMktConfig(f.configPath),
    streamFn,
    recordToCatalog: options.recordToCatalog ?? true,
    ...(options.botRouterEnabled !== undefined ? { botRouterEnabled: options.botRouterEnabled } : {}),
    configPath: f.configPath,
    credentialsPath: f.credentialsPath,
    providerCenterEnv: {},
    ...(options.model ? { model: options.model } : {}),
  });
}

function queryUsageRows(tenantDir: string): any[] {
  const dbFile = path.join(tenantDir, "assets", "catalog.db");
  if (!fs.existsSync(dbFile)) return [];
  const db = new DatabaseSync(dbFile);
  try {
    return db.prepare("SELECT * FROM usage_ledger ORDER BY id ASC").all() as any[];
  } finally {
    db.close();
  }
}

async function runCampaignToS1B(
  engine: CampaignEngine,
  campaignId: string,
  projectOverrides?: Record<string, unknown>,
): Promise<void> {
  await engine.createCampaign({
    tenantId: "demo-tenant",
    brandId: "nordic-roast",
    mode: "pro",
    url: "https://nordic-roast.example/",
    campaignId,
    ...(projectOverrides ? { projectOverrides: projectOverrides as any } : {}),
  });
  let state = await engine.resumeCampaign("demo-tenant", "nordic-roast", campaignId);
  expect(state.stages.S0_CATALOG?.status).toBe("waiting_gate");
  await engine.approveStage("demo-tenant", "nordic-roast", campaignId, "S0_CATALOG");
  state = await engine.resumeCampaign("demo-tenant", "nordic-roast", campaignId);
  expect(state.stages.S1A_PM_MACRO?.status).toBe("approved");
  expect(state.stages.S1B_PM_PRODUCT?.status).toBe("waiting_gate");
}

function makeCapturingStream(mock = createMockLLM()) {
  const models: Array<{ provider: string; id: string; maxTokens?: number }> = [];
  const streamFn: StreamFn = (model, context, options) => {
    models.push({
      provider: String((model as any)?.provider ?? ""),
      id: String((model as any)?.id ?? ""),
      maxTokens: (model as any)?.maxTokens,
    });
    return mock.streamFn(model as any, context as any, options as any);
  };
  return { mock, streamFn, models };
}

/** 回傳的 streamFn 把 assistant message 的 usage 移除（模擬成本未知）。 */
function makeNoUsageStream(inner: StreamFn): StreamFn {
  return (model, context, options) => {
    const source = inner(model, context, options) as any;
    const out = createAssistantMessageEventStream();
    (async () => {
      try {
        for await (const event of source) {
          if (event && event.type === "done" && event.message) {
            const msg = { ...event.message };
            delete msg.usage;
            out.push({ ...event, message: msg } as any);
            out.end(msg as any);
          } else {
            out.push(event as any);
          }
        }
      } catch (error) {
        out.push({
          type: "error",
          reason: "error",
          error: { message: error instanceof Error ? error.message : String(error) },
        } as any);
        out.end();
      }
    })();
    return out as any;
  };
}

const PROVIDER_OPTIONS_FOR_SETUP = (f: P2BSetup) => ({
  configPath: f.configPath,
  credentialsPath: f.credentialsPath,
  env: {} as Record<string, string | undefined>,
});

function project(roleRef: string, stageId = "S1B_PM_PRODUCT") {
  return {
    brandId: "nordic-roast",
    campaignId: "camp-1",
    stageId,
    roleRef,
  };
}

describe("Phase 2B flag off：舊 headless 行為不變", () => {
  it("CampaignEngine flag off：沿用舊角色 model_binding；usage 不帶 bot 歸屬/digest", async () => {
    const f = setupP2B();
    const { mock, streamFn } = makeCapturingStream();
    const engine = makeEngine(f, streamFn, { botRouterEnabled: false });
    await runCampaignToS1B(engine, "camp-off");
    const makerCall = mock.calls.find((c) => c.kind === "maker" && c.stage === "S1B_PM_PRODUCT");
    const checkerCall = mock.calls.find((c) => c.kind === "checker" && c.stage === "S1B_PM_PRODUCT");
    expect(makerCall?.modelProvider).toBe(P2B_PROVIDER);
    expect(makerCall?.modelId).toBe("m-exec");
    expect(checkerCall?.modelProvider).toBe(P2B_PROVIDER);
    expect(checkerCall?.modelId).toBe("m-review");

    const rows = queryUsageRows(f.tenantDir);
    const makerRow = rows.find((row) => row.role_id === "pm-product");
    const checkerRow = rows.find((row) => row.role_id === "reviewers/positioning-auditor");
    expect(makerRow).toBeTruthy();
    expect(checkerRow).toBeTruthy();
    expect(makerRow.bot_id).toBeNull();
    expect(makerRow.purpose).toBeNull();
    expect(makerRow.actor_type).toBeNull();
    expect(checkerRow.bot_id).toBeNull();
  });

  it("env 未設定時 isBotRouterEnabled 預設關閉；Rollback：flag on → off 後同一 engine 回舊行為", async () => {
    // Phase 2A 的既有 flag 測試已覆蓋 isBotRouterEnabled 本身；這裡驗 headless rollback。
    const f = setupP2B();
    const mock = createMockLLM();
    const engine = makeEngine(f, mock.streamFn);
    process.env[BOT_ROUTER_ENV_FLAG] = "1";
    expect(isBotRouterEnabled({}, process.env)).toBe(true);
    await runCampaignToS1B(engine, "camp-on-off-1");
    const onRows = queryUsageRows(f.tenantDir);
    expect(onRows.some((row) => row.bot_id === "role:pm-product" && row.purpose === "execute")).toBe(true);

    delete process.env[BOT_ROUTER_ENV_FLAG];
    expect(isBotRouterEnabled({}, process.env)).toBe(false);
    await runCampaignToS1B(engine, "camp-on-off-2");
    const rows = queryUsageRows(f.tenantDir);
    // camp-on-off-2 的 maker/checker 是舊路徑：bot_id 仍為 NULL。
    const offMaker = rows.filter((row) => row.role_id === "pm-product").slice(-1)[0];
    expect(offMaker.bot_id).toBeNull();
    expect(offMaker.purpose).toBeNull();
  });
});


describe("Phase 2B flag on：state-machine 兩角色 bot 各自 execute/review", () => {
  it("S1B maker=pm-product(execute) / checker=positioning-auditor(review) 實際送出的 provider/model 與 ResolvedBotModel 一致", async () => {
    const f = setupP2B();
    const { mock, streamFn, models } = makeCapturingStream();
    const engine = makeEngine(f, streamFn, { botRouterEnabled: true });
    await runCampaignToS1B(engine, "camp-on");

    const makerCall = mock.calls.find(
      (call) => call.kind === "maker" && call.stage === "S1B_PM_PRODUCT",
    );
    const checkerCall = mock.calls.find(
      (call) => call.kind === "checker" && call.stage === "S1B_PM_PRODUCT",
    );
    expect(makerCall?.modelProvider).toBe(P2B_PROVIDER);
    expect(makerCall?.modelId).toBe("m-exec");
    expect(checkerCall?.modelProvider).toBe(P2B_PROVIDER);
    expect(checkerCall?.modelId).toBe("m-review");
    // max_tokens 從 binding 帶進實際 Model（m-exec 設 2048）。
    expect(models.some((item) => item.id === "m-exec" && item.maxTokens === 2048)).toBe(true);

    const rows = queryUsageRows(f.tenantDir);
    const makerRow = rows.find((row) => row.role_id === "pm-product");
    const checkerRow = rows.find((row) => row.role_id === "reviewers/positioning-auditor");
    expect(makerRow).toBeTruthy();
    expect(checkerRow).toBeTruthy();
    expect(makerRow.actor_type).toBe("bot");
    expect(makerRow.actor_id).toBe("role:pm-product");
    expect(makerRow.bot_id).toBe("role:pm-product");
    expect(makerRow.bot_revision).toBeGreaterThan(0);
    expect(makerRow.purpose).toBe("execute");
    expect(makerRow.model_source).toBe("bot_primary");
    expect(makerRow.provider).toBe(P2B_PROVIDER);
    expect(makerRow.model).toBe("m-exec");
    for (const key of [
      "effective_bot_digest",
      "resolved_model_digest",
      "project_config_digest",
      "role_execution_context_digest",
      "policy_digest",
    ]) {
      expect(String(makerRow[key])).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(makerRow.estimated_usd).not.toBeNull();

    expect(checkerRow.actor_type).toBe("bot");
    expect(checkerRow.bot_id).toBe("role:reviewers/positioning-auditor");
    expect(checkerRow.purpose).toBe("review");
    expect(checkerRow.provider).toBe(P2B_PROVIDER);
    expect(checkerRow.model).toBe("m-review");
    expect(String(checkerRow.resolved_model_digest)).toMatch(/^[0-9a-f]{64}$/);

    // usage digest 必須等於同一個 resolveHeadlessRoleModel 的結果（不是舊模型）。
    const expectedMaker = resolveHeadlessRoleModel({
      tenantId: "demo-tenant",
      roleRef: "pm-product",
      purpose: "execute",
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      mktConfig: loadMktConfig(f.configPath),
      project: { brandId: "nordic-roast", campaignId: "camp-on", stageId: "S1B_PM_PRODUCT" },
      projectOverrides: null,
      mode: "pro",
      skills: ["product-marketing", "offers", "marketing-psychology"],
      providerOptions: PROVIDER_OPTIONS_FOR_SETUP(f),
    });
    expect(makerRow.resolved_model_digest).toBe(expectedMaker.resolved.resolved_model_digest);
    expect(makerRow.project_config_digest).toBe(expectedMaker.resolved.project_config_digest);
    expect(makerRow.role_execution_context_digest).toBe(
      expectedMaker.usage.role_execution_context_digest,
    );
    expect(makerRow.policy_digest).toBe(expectedMaker.usage.policy_digest);

    // trace 也要帶 bot 歸屬與 digests（不能顯示舊模型）。
    const trace = fs
      .readFileSync(path.join(f.tenantDir, "campaigns", "nordic-roast", "camp-on", "trace.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const traceMaker = trace.find((entry) => entry.role_id === "pm-product");
    const traceChecker = trace.find((entry) => entry.role_id === "reviewers/positioning-auditor");
    expect(traceMaker?.model).toBe(`${P2B_PROVIDER}/m-exec`);
    expect(traceMaker?.bot_id).toBe("role:pm-product");
    expect(traceMaker?.resolved_model_digest).toBe(expectedMaker.resolved.resolved_model_digest);
    expect(traceChecker?.model).toBe(`${P2B_PROVIDER}/m-review`);
    expect(traceChecker?.bot_id).toBe("role:reviewers/positioning-auditor");
    expect(traceChecker?.purpose).toBe("review");
  });
});

describe("Phase 2B D10 precedence（resolveHeadlessRoleModel，flag on）", () => {
  function precedenceSetup() {
    const binding = (model: string, extra: Partial<Binding> = {}): Binding => ({
      provider: P2B_PROVIDER,
      model,
      ...extra,
    });
    return setupP2B({
      bindDefaults: false,
      bindings: {
        copywriter: binding("m-primary"),
        "reviewers/copy-auditor": binding("m-primary"),
        strategist: binding("m-primary"),
        "reviewers/vlm-visual-qa": binding("m-primary"),
      },
      purposeOverrides: {
        copywriter: { execute: binding("m-exec") },
        "reviewers/copy-auditor": { review: binding("m-review") },
      },
    });
  }

  it("execute：stage_models → role_bindings → bot purpose_overrides.execute → bot primary", () => {
    const f = precedenceSetup();
    const base = {
      tenantId: "demo-tenant",
      roleRef: "copywriter",
      purpose: "execute" as const,
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      mktConfig: loadMktConfig(f.configPath),
      project: { brandId: "nordic-roast", campaignId: "camp-1", stageId: "S3_COPY" },
      skills: ["copywriting", "marketing-psychology"],
      providerOptions: PROVIDER_OPTIONS_FOR_SETUP(f),
    };
    const stage = resolveHeadlessRoleModel({
      ...base,
      projectOverrides: {
        stage_models: {
          S3_COPY: { provider: P2B_PROVIDER, model: "m-stage", thinking: "medium", max_tokens: 1500 },
        },
      },
    });
    expect(stage.resolved.model).toBe("m-stage");
    expect(stage.resolved.model_source).toBe("project_stage_model");
    expect(stage.resolved.thinking).toBe("medium");
    expect(stage.resolved.max_tokens).toBe(1500);
    expect(stage.model.maxTokens).toBe(1500);
    expect(stage.thinking).toBe("medium");

    const role = resolveHeadlessRoleModel({
      ...base,
      projectOverrides: {
        stage_models: { S3_COPY: null as any },
        role_bindings: { copywriter: { provider: P2B_PROVIDER, model: "m-role" } },
      },
    });
    expect(role.resolved.model).toBe("m-role");
    expect(role.resolved.model_source).toBe("project_role_binding");

    const botPurpose = resolveHeadlessRoleModel({
      ...base,
      projectOverrides: { role_bindings: { copywriter: null as any } },
    });
    expect(botPurpose.resolved.model).toBe("m-exec");
    expect(botPurpose.resolved.model_source).toBe("bot_purpose_override");

    const primary = resolveHeadlessRoleModel({
      ...base,
      roleRef: "strategist",
      project: { brandId: "nordic-roast", campaignId: "camp-1", stageId: "S2_STRATEGY" },
      projectOverrides: {},
    });
    expect(primary.resolved.model).toBe("m-primary");
    expect(primary.resolved.model_source).toBe("bot_primary");
  });

  it("review：checker_stage_models → role_bindings[checker] → bot purpose_overrides.review → bot primary", () => {
    const f = precedenceSetup();
    const base = {
      tenantId: "demo-tenant",
      roleRef: "reviewers/copy-auditor",
      purpose: "review" as const,
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      mktConfig: loadMktConfig(f.configPath),
      project: {
        brandId: "nordic-roast",
        campaignId: "camp-1",
        stageId: "S3_COPY",
      },
      skills: ["copy-editing", "marketing-psychology"],
      providerOptions: PROVIDER_OPTIONS_FOR_SETUP(f),
    };
    const stage = resolveHeadlessRoleModel({
      ...base,
      projectOverrides: {
        checker_stage_models: { S3_COPY: { provider: P2B_PROVIDER, model: "m-stage" } },
      },
    });
    expect(stage.resolved.model).toBe("m-stage");
    expect(stage.resolved.model_source).toBe("project_stage_model");

    const role = resolveHeadlessRoleModel({
      ...base,
      projectOverrides: {
        checker_stage_models: { S3_COPY: null as any },
        role_bindings: {
          "reviewers/copy-auditor": { provider: P2B_PROVIDER, model: "m-role" },
        },
      },
    });
    expect(role.resolved.model).toBe("m-role");
    expect(role.resolved.model_source).toBe("project_role_binding");

    const botPurpose = resolveHeadlessRoleModel({
      ...base,
      projectOverrides: { role_bindings: { "reviewers/copy-auditor": null as any } },
    });
    expect(botPurpose.resolved.model).toBe("m-review");
    expect(botPurpose.resolved.model_source).toBe("bot_purpose_override");

    const primary = resolveHeadlessRoleModel({
      ...base,
      roleRef: "reviewers/vlm-visual-qa",
      project: {
        brandId: "nordic-roast",
        campaignId: "camp-1",
        stageId: "S5_PRODUCTION",
      },
      projectOverrides: {},
    });
    expect(primary.resolved.model).toBe("m-primary");
    expect(primary.resolved.model_source).toBe("bot_primary");
  });

  it("無效 override（malformed／模型停用）fail closed，不落到下一層", () => {
    const f = precedenceSetup();
    const base = {
      tenantId: "demo-tenant",
      roleRef: "copywriter",
      purpose: "execute" as const,
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      mktConfig: loadMktConfig(f.configPath),
      project: { brandId: "nordic-roast", campaignId: "camp-1", stageId: "S3_COPY" },
      skills: ["copywriting", "marketing-psychology"],
      providerOptions: PROVIDER_OPTIONS_FOR_SETUP(f),
    };
    let malformed: unknown;
    try {
      resolveHeadlessRoleModel({
        ...base,
        projectOverrides: {
          stage_models: { S3_COPY: { provider: "", model: "m-stage" } },
        },
      });
    } catch (error) {
      malformed = error;
    }
    expect(malformed).toBeInstanceOf(HeadlessBotModelError);
    expect((malformed as HeadlessBotModelError).code).toBe("PROJECT_MODEL_OVERRIDE_INVALID");

    let disabled: unknown;
    try {
      resolveHeadlessRoleModel({
        ...base,
        projectOverrides: {
          stage_models: { S3_COPY: { provider: P2B_PROVIDER, model: "m-not-enabled" } },
        },
      });
    } catch (error) {
      disabled = error;
    }
    expect(disabled).toBeInstanceOf(HeadlessBotModelError);
    expect((disabled as HeadlessBotModelError).code).toBe("MODEL_DISABLED");
  });

  it("chat 不讀 execute/review 專案覆寫（A8 回歸）", () => {
    const f = precedenceSetup();
    const chat = resolveBotModel({
      tenant: "demo-tenant",
      botId: "role:copywriter",
      purpose: "chat",
      project: { brandId: "nordic-roast", campaignId: "camp-1", stageId: "S3_COPY", roleRef: "copywriter" },
      projectOverrides: {
        stage_models: { S3_COPY: { provider: P2B_PROVIDER, model: "m-stage" } },
        role_bindings: { copywriter: { provider: P2B_PROVIDER, model: "m-role" } },
      },
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      providerOptions: PROVIDER_OPTIONS_FOR_SETUP(f),
    });
    expect(chat.available).toBe(true);
    if (chat.available) {
      // copywriter 沒有 chat purpose override → bot primary；不因專案覆寫變成 m-stage/m-role。
      expect(chat.model.model).toBe("m-primary");
      expect(chat.model.model_source).toBe("bot_primary");
    }
  });
});

describe("Phase 2B invalid override：headless 路徑 fail closed 且零 provider 呼叫", () => {
  it("project 模型停用 → S0 直接 interrupted，mock 零呼叫，不落到 primary", async () => {
    const f = setupP2B();
    const mock = createMockLLM();
    const engine = makeEngine(f, mock.streamFn, { botRouterEnabled: true });
    await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      url: "https://nordic-roast.example/",
      campaignId: "camp-invalid-override",
      projectOverrides: {
        stage_models: {
          S0_CATALOG: { provider: P2B_PROVIDER, model: "m-not-enabled" },
        },
      } as any,
    });
    await expect(
      engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-invalid-override"),
    ).rejects.toThrow(/MODEL_DISABLED/);
    expect(mock.calls).toHaveLength(0);
    const state = await engine.getCampaignStatus("demo-tenant", "nordic-roast", "camp-invalid-override");
    expect(state.stages.S0_CATALOG?.status).toBe("interrupted");
    expect(state.stages.S0_CATALOG?.last_error).toMatch(/MODEL_DISABLED/);
  });

  it("project override malformed → PROJECT_MODEL_OVERRIDE_INVALID，mock 零呼叫", async () => {
    const f = setupP2B();
    const mock = createMockLLM();
    const engine = makeEngine(f, mock.streamFn, { botRouterEnabled: true });
    await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      url: "https://nordic-roast.example/",
      campaignId: "camp-malformed-override",
      projectOverrides: {
        stage_models: {
          S0_CATALOG: { provider: P2B_PROVIDER, model: "m-stage", unknown_field: true },
        },
      } as any,
    });
    await expect(
      engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-malformed-override"),
    ).rejects.toThrow(/PROJECT_MODEL_OVERRIDE_INVALID/);
    expect(mock.calls).toHaveLength(0);
  });
});


describe("Phase 2B projection authority：drift／pending_rebuild fail closed", () => {
  it("role projection 與舊權威漂移 → 零 provider 呼叫、S0 interrupted", async () => {
    const f = setupP2B();
    // seed 之後改 role override，不重跑 projection → drift。
    writeTenantRoleOverride(f.tenantsRoot, "demo-tenant", "site-crawler", {
      provider: P2B_PROVIDER,
      model: "m-alt",
    });
    let directError: unknown;
    try {
      resolveHeadlessRoleModel({
        tenantId: "demo-tenant",
        roleRef: "site-crawler",
        purpose: "execute",
        registryDir: f.registryDir,
        tenantDir: f.tenantDir,
        mktConfig: loadMktConfig(f.configPath),
        project: { brandId: "nordic-roast", campaignId: "camp-drift", stageId: "S0_CATALOG" },
        projectOverrides: null,
        skills: ["reverse-engineer-marketing", "market-research"],
        providerOptions: PROVIDER_OPTIONS_FOR_SETUP(f),
      });
    } catch (error) {
      directError = error;
    }
    expect(directError).toBeInstanceOf(HeadlessBotModelError);
    expect((directError as HeadlessBotModelError).code).toBe("BOT_UNAVAILABLE");
    expect((directError as HeadlessBotModelError).detailCode).toBe("ROLE_PROJECTION_DRIFT");

    const mock = createMockLLM();
    const engine = makeEngine(f, mock.streamFn, { botRouterEnabled: true });
    await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      url: "https://nordic-roast.example/",
      campaignId: "camp-drift",
    });
    await expect(
      engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-drift"),
    ).rejects.toThrow(/投影|BOT_UNAVAILABLE/);
    expect(mock.calls).toHaveLength(0);
    const state = await engine.getCampaignStatus("demo-tenant", "nordic-roast", "camp-drift");
    expect(state.stages.S0_CATALOG?.status).toBe("interrupted");
  });

  it("pending_rebuild marker → fail closed 零呼叫", async () => {
    const f = setupP2B();
    const { botIdSafeDir } = await import("../core/runtime/bot-id");
    const safeDir = botIdSafeDir("role:site-crawler");
    const markerDir = path.join(f.tenantDir, "overrides", "bots", safeDir);
    fs.mkdirSync(markerDir, { recursive: true });
    fs.writeFileSync(
      path.join(markerDir, "projection_state.json"),
      JSON.stringify({ state: "pending_rebuild", bot_id: "role:site-crawler" }),
      "utf8",
    );
    let directError: unknown;
    try {
      resolveHeadlessRoleModel({
        tenantId: "demo-tenant",
        roleRef: "site-crawler",
        purpose: "execute",
        registryDir: f.registryDir,
        tenantDir: f.tenantDir,
        mktConfig: loadMktConfig(f.configPath),
        project: { brandId: "nordic-roast", campaignId: "camp-pending", stageId: "S0_CATALOG" },
        projectOverrides: null,
        skills: ["reverse-engineer-marketing", "market-research"],
        providerOptions: PROVIDER_OPTIONS_FOR_SETUP(f),
      });
    } catch (error) {
      directError = error;
    }
    expect(directError).toBeInstanceOf(HeadlessBotModelError);
    expect((directError as HeadlessBotModelError).detailCode).toBe("PROJECTION_PENDING_REBUILD");

    const mock = createMockLLM();
    const engine = makeEngine(f, mock.streamFn, { botRouterEnabled: true });
    await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      url: "https://nordic-roast.example/",
      campaignId: "camp-pending",
    });
    await expect(
      engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-pending"),
    ).rejects.toThrow(/pending_rebuild|BOT_UNAVAILABLE/);
    expect(mock.calls).toHaveLength(0);
  });
});

describe("Phase 2B task-runner：task role 與 checker 分開解析", () => {
  function makeTaskRunner(f: P2BSetup, streamFn: StreamFn) {
    return new TaskRunner({
      tenantsRoot: f.tenantsRoot,
      registryDir: f.registryDir,
      mktConfig: loadMktConfig(f.configPath),
      streamFn,
      botRouterEnabled: true,
      configPath: f.configPath,
      credentialsPath: f.credentialsPath,
      providerCenterEnv: {},
    });
  }

  it("flag on：maker(copywriter)=m-exec、checker(copy-auditor)=m-review；usage/trace 歸屬 checker", async () => {
    const f = setupP2B();
    const { mock, streamFn } = makeCapturingStream();
    const runner = makeTaskRunner(f, streamFn);
    const result = await runner.runTask({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      taskName: "social-batch",
      params: { platforms: "linkedin,threads" },
      taskId: "task-p2b-checker",
    });
    expect(result.state.status).toBe("completed");
    const makerCall = mock.calls.find((call) => call.kind === "maker" && call.task === "social-batch");
    const checkerCall = mock.calls.find((call) => call.kind === "checker");
    expect(makerCall?.modelProvider).toBe(P2B_PROVIDER);
    expect(makerCall?.modelId).toBe("m-exec");
    expect(checkerCall?.modelProvider).toBe(P2B_PROVIDER);
    expect(checkerCall?.modelId).toBe("m-review");
    expect(checkerCall?.modelId).not.toBe(makerCall?.modelId);

    const rows = queryUsageRows(f.tenantDir);
    const makerRow = rows.find(
      (row) => row.task_id === "task-p2b-checker" && row.role_id === "copywriter",
    );
    const checkerRow = rows.find(
      (row) => row.task_id === "task-p2b-checker" && row.role_id === "reviewers/copy-auditor",
    );
    expect(makerRow?.bot_id).toBe("role:copywriter");
    expect(makerRow?.purpose).toBe("execute");
    expect(makerRow?.model).toBe("m-exec");
    expect(checkerRow?.bot_id).toBe("role:reviewers/copy-auditor");
    expect(checkerRow?.purpose).toBe("review");
    expect(checkerRow?.provider).toBe(P2B_PROVIDER);
    expect(checkerRow?.model).toBe("m-review");
    expect(String(checkerRow?.resolved_model_digest)).toMatch(/^[0-9a-f]{64}$/);
    expect(String(checkerRow?.role_execution_context_digest)).toMatch(/^[0-9a-f]{64}$/);

    const trace = fs
      .readFileSync(path.join(result.taskDir, "trace.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const checkerTrace = trace.find((entry) => entry.role_id === "reviewers/copy-auditor");
    expect(checkerTrace?.model).toBe(`${P2B_PROVIDER}/m-review`);
    expect(checkerTrace?.bot_id).toBe("role:reviewers/copy-auditor");
    expect(checkerTrace?.purpose).toBe("review");
  });

  it("未知成本保持 NULL（不得 ?? 0）：assistant 無 usage 時 usage_ledger estimated_usd=NULL、cost_unknown=1", async () => {
    const f = setupP2B();
    const mock = createMockLLM();
    const runner = makeTaskRunner(f, makeNoUsageStream(mock.streamFn));
    const result = await runner.runTask({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      taskName: "social-batch",
      params: { platforms: "linkedin,threads" },
      taskId: "task-p2b-unknown-cost",
    });
    expect(result.state.status).toBe("completed");
    const rows = queryUsageRows(f.tenantDir).filter(
      (row) => row.task_id === "task-p2b-unknown-cost",
    );
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const row of rows) {
      expect(row.estimated_usd).toBeNull();
      expect(row.cost_unknown).toBe(1);
      expect(row.bot_id).toBeTruthy();
    }
  });
});

describe("Phase 2B video-pipeline：video-director / brief-auditor / vlm-visual-qa", () => {
  function toolCall(id: string, name: string, args: Record<string, unknown>) {
    return { type: "toolCall" as const, id, name, arguments: args };
  }
  function streamOf(calls: any[]) {
    const message: any = {
      role: "assistant",
      content: calls,
      api: "faux",
      provider: "mock",
      model: "mock-model",
      usage: {
        input: 500,
        output: 200,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 700,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: Date.now(),
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: "toolUse", message } as any);
    stream.end(message as any);
    return stream as any;
  }
  function lastUserText(context: any): string {
    const users = context.messages.filter((m: any) => m.role === "user");
    const last = users[users.length - 1];
    if (!last) return "";
    if (typeof last.content === "string") return last.content;
    if (Array.isArray(last.content)) {
      return last.content
        .filter((part: any) => part?.type === "text")
        .map((part: any) => part.text)
        .join("\n");
    }
    return "";
  }

  it("Gate V1/V2 皆用各自 ResolvedBotModel；checker/VLM 不沿用 maker；usage 有 bot 歸屬", async () => {
    const f = setupP2B();
    const campaignDir = path.join(f.tenantDir, "campaigns", "nordic-roast", "camp-video-p2b");
    fs.mkdirSync(path.join(campaignDir, "artifacts"), { recursive: true });
    fs.mkdirSync(path.join(campaignDir, "drafts"), { recursive: true });
    const narrative = {
      storyboard_id: "sb_camp-video-p2b",
      report_path: "drafts/video_narrative.md",
      title: "北歐烘焙咖啡體驗盒 30 秒",
      target_duration_sec: 30,
      hook: "你的網站，AI 讀得懂嗎？",
      script_segments: [
        {
          id: "seg_1",
          timecode: "00:00-00:30",
          narration: "每盒四款單品豆附風味卡與沖煮建議",
          subtitle: "附風味卡與沖煮建議",
          visual_cue: "咖啡豆與風味卡",
        },
      ],
      story_beats: [{ beat_id: "beat_1", phase: "hook", emotion: "好奇", summary: "提出疑問" }],
    };
    const storyboard = {
      storyboard_id: "sb_camp-video-p2b",
      report_path: "drafts/video_storyboard.md",
      music_style: "calm minimal electronic, 90bpm",
      shots: [
        {
          shot_id: "shot_01",
          duration_sec: 30,
          shot_type: "medium",
          camera_movement: "slow push in",
          prompt_en: "A calm office desk, soft morning light",
          prompt_zh: "冷靜辦公室桌面",
          transition: "cut",
          needs_end_keyframe: false,
          keyframe_prompt_start: "無任何文字，辦公室桌面，留白上方",
          color_palette: ["#090a0e", "#52f0be"],
        },
      ],
    };
    const captures: Array<{ kind: string; provider: string; model: string; maxTokens?: number }> = [];
    const baseStream: StreamFn = (model, context) => {
      const text = lastUserText(context);
      const toolNames = (context.tools ?? []).map((tool: any) => tool.name);
      const hasWriteResult = context.messages.some(
        (message: any) => message.role === "toolResult" && message.toolName === "write_draft",
      );
      const provider = String((model as any)?.provider ?? "");
      const modelId = String((model as any)?.id ?? "");
      if (text.includes("[CHECKER_GATE] 階段：VIDEO_GATE_V1")) {
        captures.push({ kind: "v1-checker", provider, model: modelId });
        return streamOf([
          toolCall("v1-review", "submit_contract", {
            verdict: "PASS",
            summary: "腳本與故事節拍一致。",
            issues: [],
          }),
        ]);
      }
      if (text.includes("[CHECKER_GATE] 階段：VIDEO_GATE_V2")) {
        captures.push({ kind: "v2-checker", provider, model: modelId });
        return streamOf([
          toolCall("v2-review", "submit_contract", {
            verdict: "PASS",
            summary: "分鏡完整。",
            issues: [],
          }),
        ]);
      }
      if (text.includes("[CHECKER_GATE] 階段：VIDEO_QA:")) {
        captures.push({ kind: "vlm-qa", provider, model: modelId });
        return streamOf([
          toolCall("vlm-review", "submit_contract", {
            verdict: "PASS",
            score: 92,
            summary: "關鍵幀可用。",
            text_artifact_detected: false,
            contrast_ok: true,
            subject_occluded: false,
            vlm_tags: ["ok"],
            issues: [],
          }),
        ]);
      }
      if (text.includes("[STAGE] VIDEO_GATE_V1")) {
        if (!hasWriteResult) {
          return streamOf([
            toolCall("v1-draft", "write_draft", {
              relative_path: "drafts/video_narrative.md",
              content: "# Gate V1 Narrative\n\n腳本與故事節拍。",
            }),
          ]);
        }
        captures.push({ kind: "v1-maker", provider, model: modelId });
        return streamOf([toolCall("v1-submit", "submit_contract", narrative)]);
      }
      if (text.includes("[STAGE] VIDEO_GATE_V2")) {
        if (!hasWriteResult) {
          return streamOf([
            toolCall("v2-draft", "write_draft", {
              relative_path: "drafts/video_storyboard.md",
              content: "# Gate V2 Storyboard\n\n逐鏡分鏡。",
            }),
          ]);
        }
        captures.push({ kind: "v2-maker", provider, model: modelId });
        return streamOf([toolCall("v2-submit", "submit_contract", storyboard)]);
      }
      throw new Error(`未預期 prompt：${text.slice(0, 120)} (tools=${toolNames.join(",")})`);
    };

    const { MockImageAdapter } = await import("../adapters/image/image-mock");
    const engine = new VideoPipelineEngine({
      tenantsRoot: f.tenantsRoot,
      registryDir: f.registryDir,
      mktConfig: loadMktConfig(f.configPath),
      streamFn: baseStream,
      imageAdapter: new MockImageAdapter(),
      keyframeWidth: 270,
      keyframeHeight: 480,
      botRouterEnabled: true,
      configPath: f.configPath,
      credentialsPath: f.credentialsPath,
      providerCenterEnv: {},
    });
    let state = await engine.start({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-video-p2b",
      brief: "精品咖啡體驗盒",
    });
    expect(state.status).toBe("waiting_gate_v1");
    state = await engine.approveGate("demo-tenant", "nordic-roast", "camp-video-p2b", "v1");
    state = await engine.resume("demo-tenant", "nordic-roast", "camp-video-p2b");
    expect(state.status).toBe("waiting_gate_v2");

    const byKind = (kind: string) => captures.find((item) => item.kind === kind);
    expect(byKind("v1-maker")?.provider).toBe(P2B_PROVIDER);
    expect(byKind("v1-maker")?.model).toBe("m-exec");
    expect(byKind("v1-checker")?.model).toBe("m-review");
    expect(byKind("v2-maker")?.model).toBe("m-exec");
    expect(byKind("v2-checker")?.model).toBe("m-review");
    expect(byKind("vlm-qa")?.provider).toBe(P2B_PROVIDER);
    expect(byKind("vlm-qa")?.model).toBe("m-vision");
    expect(byKind("v1-maker")?.model).not.toBe(byKind("v1-checker")?.model);

    const rows = queryUsageRows(f.tenantDir);
    const makerRow = rows.find((row) => row.role_id === "video-director" && row.model === "m-exec");
    const checkerRow = rows.find(
      (row) => row.role_id === "reviewers/brief-auditor" && row.model === "m-review",
    );
    const vlmRow = rows.find(
      (row) => row.role_id === "reviewers/vlm-visual-qa" && row.model === "m-vision",
    );
    expect(makerRow?.bot_id).toBe("role:video-director");
    expect(makerRow?.purpose).toBe("execute");
    expect(checkerRow?.bot_id).toBe("role:reviewers/brief-auditor");
    expect(checkerRow?.purpose).toBe("review");
    expect(vlmRow?.bot_id).toBe("role:reviewers/vlm-visual-qa");
    expect(vlmRow?.purpose).toBe("review");
    expect(String(vlmRow?.resolved_model_digest)).toMatch(/^[0-9a-f]{64}$/);
  }, 40000);
});

describe("Phase 2B eval-runner：以角色身分改用同一個 bot resolver", () => {
  it("flag on：copywriter eval 實際呼叫 = ResolvedBotModel(execute)，report 帶 digests", async () => {
    const f = setupP2B();
    const evalFile = path.join(f.tenants.tempRoot, "evals.json");
    fs.writeFileSync(
      evalFile,
      JSON.stringify({
        evals: [{ id: "case_1", prompt: "請回覆 hi", assertions: ["hi"] }],
      }),
      "utf8",
    );
    const captured: Array<{ provider: string; id: string; maxTokens?: number }> = [];
    const streamFn: StreamFn = (model, context: any) => {
      captured.push({
        provider: String((model as any)?.provider ?? ""),
        id: String((model as any)?.id ?? ""),
        maxTokens: (model as any)?.maxTokens,
      });
      const message: any = {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "eval-1",
            name: "submit_contract",
            arguments: { response: "hi" },
          },
        ],
        api: "faux",
        provider: "mock",
        model: "mock-model",
        usage: {
          input: 100,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 120,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: Date.now(),
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "toolUse", message } as any);
      stream.end(message as any);
      return stream as any;
    };
    const report = await runEvalFile({
      roleId: "copywriter",
      evalFile,
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      tenantId: "demo-tenant",
      mktConfig: loadMktConfig(f.configPath),
      streamFn,
      botRouterEnabled: true,
      configPath: f.configPath,
      credentialsPath: f.credentialsPath,
      providerCenterEnv: {},
    });
    expect(report.passedCases).toBe(1);
    expect(report.totalCases).toBe(1);
    expect(report.model).toBe(`${P2B_PROVIDER}/m-exec`);
    expect(report.bot_id).toBe("role:copywriter");
    expect(report.purpose).toBe("execute");
    expect(report.model_source).toBe("bot_primary");
    expect(report.resolved_model_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(report.role_execution_context_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(report.policy_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(captured[0]?.provider).toBe(P2B_PROVIDER);
    expect(captured[0]?.id).toBe("m-exec");
  });
});

describe("Phase 2B virtual executor 不受影響", () => {
  it("flag on 時 asset-indexer（無 role bot）仍走 pipeline/stage alias fallback，不被強迫當 bot", () => {
    const f = setupP2B();
    const engine = new CampaignEngine({
      tenantsRoot: f.tenantsRoot,
      registryDir: f.registryDir,
      mktConfig: {
        model_aliases: {
          "fast-json": { provider: P2B_PROVIDER, model: "m-exec" },
        },
        defaults: { model_alias: "fast-json" },
      },
      streamFn: createMockLLM().streamFn,
      recordToCatalog: false,
      botRouterEnabled: true,
      configPath: f.configPath,
      credentialsPath: f.credentialsPath,
      providerCenterEnv: {},
    });
    const stageDef = {
      id: "S6_VAULT",
      role: "asset-indexer",
      executor: "asset-indexer",
      model_alias: "fast-json",
    } as any;
    const pipeline = { id: "full-launch", mode: "pro", stages: [] } as any;
    const executorModel = (engine as any).resolveExecutorStageModel(stageDef, pipeline);
    expect(executorModel.label).toBe(`${P2B_PROVIDER}/m-exec`);
    expect(executorModel.model.provider).toBe(P2B_PROVIDER);
  });
});


describe("Phase 2B state-machine S4 revise call site（maker/checker 皆走 bot resolver）", () => {
  function makeBriefArtifact(): Record<string, unknown> {
    return {
      report_path: "drafts/05_art_brief.md",
      brief_items: [
        {
          brief_id: "card_a",
          source_copy_ref: "threads_01",
          asset_type: "social_graphic",
          render_strategy: "direct_image",
          aspect_ratio: "4:5",
          dimensions: { width: 1080, height: 1350 },
          visual_concept: {
            subject: "合成產品示意",
            mood: "明亮",
            color_palette: ["#ffffff", "#111111"],
            negative_constraints: ["不捏造"],
          },
          selling_axis: "use_case",
        },
        {
          brief_id: "card_b",
          source_copy_ref: "threads_02",
          asset_type: "poster",
          render_strategy: "hybrid_bg_plus_layout",
          aspect_ratio: "1:1",
          dimensions: { width: 1080, height: 1080 },
          layout_grammar: {
            family: "floating_card",
            alignment: "left",
            surface_style: "light_clean",
            accent_variant: "primary",
            badge_position: "top_left",
          },
          visual_concept: {
            subject: "原始示意圖",
            mood: "沉穩",
            color_palette: ["#f5f5f5"],
            negative_constraints: ["不捏造"],
          },
          typography_overlay: {
            enabled: true,
            headline: "原卡片標題",
            subheadline: "原副標",
            cta_badge: "查看",
          },
          selling_axis: "product_feature",
        },
      ],
    };
  }

  it("reviseArtBriefItem flag on：maker=art-director(m-exec)、checker=brief-auditor(m-review)，usage/trace 有 bot 歸屬", async () => {
    const f = setupP2B();
    const captured: Array<{ role: string; provider: string; id: string }> = [];
    const makeCall = (id: string, name: string, args: Record<string, unknown>) => ({
      type: "toolCall" as const,
      id,
      name,
      arguments: args,
    });
    const streamFrom = (calls: any[]) => {
      const message: any = {
        role: "assistant",
        content: calls,
        api: "faux",
        provider: "mock",
        model: "mock-model",
        usage: {
          input: 400,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 500,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: Date.now(),
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "toolUse", message } as any);
      stream.end(message as any);
      return stream as any;
    };
    const brief = makeBriefArtifact();
    const revisedTarget = {
      ...((brief.brief_items as Array<Record<string, unknown>>)[0] as Record<string, unknown>),
      typography_overlay: {
        enabled: true,
        headline: "新修正標題",
        subheadline: "修正副標",
        cta_badge: "查看",
      },
    };
    const streamFn: StreamFn = (model, context: any) => {
      const provider = String((model as any)?.provider ?? "");
      const id = String((model as any)?.id ?? "");
      const users = context.messages.filter((m: any) => m.role === "user");
      const last = users[users.length - 1];
      const text =
        typeof last?.content === "string"
          ? last.content
          : Array.isArray(last?.content)
            ? last.content
                .filter((part: any) => part?.type === "text")
                .map((part: any) => part.text)
                .join("\n")
            : "";
      if (text.includes("[CHECKER_GATE]")) {
        captured.push({ role: "checker", provider, id });
        return streamFrom([
          makeCall("checker-1", "submit_contract", {
            verdict: "PASS",
            summary: "局部修訂通過。",
            issues: [],
          }),
        ]);
      }
      captured.push({ role: "maker", provider, id });
      const hasWrite = context.messages.some(
        (m: any) => m.role === "toolResult" && m.toolName === "write_draft",
      );
      if (!hasWrite) {
        return streamFrom([
          makeCall("maker-write", "write_draft", {
            relative_path: "drafts/05_art_brief.md",
            content: "更新後視覺簡報草稿",
          }),
        ]);
      }
      const cardB = (brief.brief_items as Array<Record<string, unknown>>)[1]!;
      return streamFrom([
        makeCall("maker-submit", "submit_contract", {
          report_path: "drafts/05_art_brief.md",
          brief_items: [revisedTarget, cardB],
        }),
      ]);
    };

    const engine = makeEngine(f, streamFn, { botRouterEnabled: true });
    const created = await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      url: "https://nordic-roast.example/",
      campaignId: "camp-s4-p2b",
    });
    const campaignDir = created.campaignDir;
    fs.mkdirSync(path.join(campaignDir, "artifacts"), { recursive: true });
    fs.mkdirSync(path.join(campaignDir, "drafts"), { recursive: true });
    const artifactRel = "artifacts/05_art_brief.json";
    const draftRel = "drafts/05_art_brief.md";
    const briefRaw = `${JSON.stringify(brief, null, 2)}\n`;
    fs.writeFileSync(path.join(campaignDir, artifactRel), briefRaw, "utf8");
    fs.writeFileSync(path.join(campaignDir, draftRel), "初始視覺簡報草稿", "utf8");
    const statePath = path.join(campaignDir, "campaign_state.json");
    const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as any;
    for (const id of ["S0_CATALOG", "S1A_PM_MACRO", "S1B_PM_PRODUCT", "S2_STRATEGY", "S3_COPY"]) {
      state.stages[id].status = "approved";
    }
    const s4 = state.stages.S4_CREATIVE;
    s4.status = "waiting_gate";
    s4.attempts = 1;
    s4.output_paths = [artifactRel, draftRel];
    s4.output_hashes = {
      [artifactRel]: sha256Text(briefRaw),
      [draftRel]: sha256Text("初始視覺簡報草稿"),
    };
    const s5 = state.stages.S5_PRODUCTION;
    s5.status = "approved";
    s5.input_hashes = { [artifactRel]: sha256Text(briefRaw) };
    fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");

    const updated = await engine.reviseArtBriefItem(
      "demo-tenant",
      "nordic-roast",
      "camp-s4-p2b",
      "card_a",
      "請增強主視覺的層次與可讀性",
    );
    expect(updated.stages.S4_CREATIVE?.status).toBe("waiting_gate");
    const makerCapture = captured.find((item) => item.role === "maker");
    const checkerCapture = captured.find((item) => item.role === "checker");
    expect(makerCapture?.provider).toBe(P2B_PROVIDER);
    expect(makerCapture?.id).toBe("m-exec");
    expect(checkerCapture?.provider).toBe(P2B_PROVIDER);
    expect(checkerCapture?.id).toBe("m-review");
    expect(checkerCapture?.id).not.toBe(makerCapture?.id);

    const rows = queryUsageRows(f.tenantDir).filter(
      (row) => row.campaign_id === "camp-s4-p2b",
    );
    const makerRow = rows.find(
      (row) => row.role_id === "art-director" && row.purpose === "execute",
    );
    const checkerRow = rows.find(
      (row) => row.role_id === "reviewers/brief-auditor" && row.purpose === "review",
    );
    expect(makerRow?.bot_id).toBe("role:art-director");
    expect(makerRow?.model).toBe("m-exec");
    expect(checkerRow?.bot_id).toBe("role:reviewers/brief-auditor");
    expect(checkerRow?.model).toBe("m-review");
    expect(String(checkerRow?.resolved_model_digest)).toMatch(/^[0-9a-f]{64}$/);

    const trace = fs
      .readFileSync(path.join(campaignDir, "trace.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(trace.find((entry) => String(entry.run_id).includes("revise-maker"))?.bot_id).toBe(
      "role:art-director",
    );
    expect(trace.find((entry) => String(entry.run_id).includes("revise-checker"))?.bot_id).toBe(
      "role:reviewers/brief-auditor",
    );
  });
});
