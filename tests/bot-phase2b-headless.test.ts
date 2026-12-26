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
import { MockImageAdapter } from "../adapters/image/image-mock";
import { CampaignEngine } from "../core/engine/state-machine";
import { TaskRunner } from "../core/engine/task-runner";
import { VideoPipelineEngine } from "../core/engine/video-pipeline";
import { runEvalFile } from "../core/eval/eval-runner";
import { loadMktConfig } from "../core/runtime/agent-factory";
import { CircuitBreaker } from "../core/runtime/circuit-breaker";
import { resolveBotModel } from "../core/runtime/bot-model";
import {
  HeadlessBotModelError,
  buildHeadlessExecutionContext,
  headlessRunCostFields,
  resolveHeadlessRoleModel,
} from "../core/runtime/bot-headless";
import { runBotProjectionSeed } from "../core/runtime/bot-projection";
import { botIdSafeDir } from "../core/runtime/bot-id";
import { composeSkills } from "../core/runtime/skill-composer";
import { loadRoleOverlay, loadRoleProfile } from "../core/engine/shared";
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
  "m-text",
];

/** 測試固定 pricing（不依賴本機 ~/.mango-pi/pricing.yaml）。 */
const P2B_PRICING = {
  models: {
    default: { input: 1, cached: 0.1, output: 2 },
  },
};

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
    pricing: P2B_PRICING,
    recordToCatalog: options.recordToCatalog ?? true,
    ...(options.botRouterEnabled !== undefined ? { botRouterEnabled: options.botRouterEnabled } : {}),
    configPath: f.configPath,
    credentialsPath: f.credentialsPath,
    providerCenterEnv: {},
    ...(options.model ? { model: options.model } : {}),
  });
}

/** 以實際載入的 role profile/overlay/composed skills 建立 headless digest 輸入。 */
function actualExecutionContext(
  f: P2BSetup,
  roleRef: string,
  skills: readonly string[],
  homeSkillsDir?: string,
) {
  const profile = loadRoleProfile(f.registryDir, roleRef, f.tenantDir);
  const overlay = loadRoleOverlay(f.registryDir, roleRef, f.tenantDir);
  const composed = composeSkills({
    tenantDir: f.tenantDir,
    registryDir: f.registryDir,
    homeSkillsDir,
    names: [...skills],
  });
  return buildHeadlessExecutionContext({
    roleOverlayText: overlay,
    roleProfile: profile as unknown as Record<string, unknown>,
    composedSkills: composed.skills,
    homeSkillsDir,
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



function p2bToolCall(id: string, name: string, args: Record<string, unknown>) {
  return { type: "toolCall" as const, id, name, arguments: args };
}

function p2bStreamOfMessage(message: any) {
  const stream = createAssistantMessageEventStream();
  const reason =
    message.stopReason === "toolUse" ? "toolUse" : message.stopReason === "error" ? "error" : "stop";
  stream.push({ type: "done", reason, message } as any);
  stream.end(message as any);
  return stream as any;
}

function p2bAssistantMessage(
  content: any[],
  opts: {
    provider?: string;
    model?: string;
    usage?: any;
    stopReason?: string;
    errorMessage?: string;
  } = {},
) {
  return {
    role: "assistant",
    content,
    api: "faux",
    provider: opts.provider ?? "mock",
    model: opts.model ?? "mock-model",
    ...(opts.usage !== undefined ? { usage: opts.usage } : {}),
    stopReason: opts.stopReason ?? "toolUse",
    ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
    timestamp: Date.now(),
  };
}

function p2bUsage(opts: { input?: number; output?: number; costTotal?: number | null } = {}) {
  const base: any = {
    input: opts.input ?? 100,
    output: opts.output ?? 20,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: (opts.input ?? 100) + (opts.output ?? 20),
  };
  if (opts.costTotal !== null) {
    base.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: opts.costTotal ?? 0.01 };
  }
  return base;
}

function p2bLastUserText(context: any): string {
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

const S5_DIRECT_BRIEF_ITEM = {
  brief_id: "brief_direct",
  source_copy_ref: "drafts/copy_main.md",
  asset_type: "poster",
  render_strategy: "direct_image",
  aspect_ratio: "1:1",
  dimensions: { width: 270, height: 270 },
  visual_concept: {
    subject: "北歐烘焙咖啡體驗盒",
    mood: "冷靜專業",
    color_palette: ["#090a0e", "#52f0be"],
    negative_constraints: ["不可出現亂碼"],
  },
  selling_axis: "use_case",
};

/** 建立只差 S5 執行的 campaign（S0–S4 已 approved、art_brief 與 positioning 已寫入）。 */
async function createS5Campaign(
  engine: CampaignEngine,
  campaignId: string,
  projectOverrides: Record<string, unknown>,
) {
  const created = await engine.createCampaign({
    tenantId: "demo-tenant",
    brandId: "nordic-roast",
    mode: "pro",
    url: "https://nordic-roast.example/",
    campaignId,
    projectOverrides: projectOverrides as any,
  });
  const campaignDir = created.campaignDir;
  fs.mkdirSync(path.join(campaignDir, "artifacts"), { recursive: true });
  fs.mkdirSync(path.join(campaignDir, "drafts"), { recursive: true });
  const brief = {
    report_path: "drafts/05_art_brief.md",
    brief_items: [S5_DIRECT_BRIEF_ITEM],
  };
  fs.writeFileSync(
    path.join(campaignDir, "artifacts", "05_art_brief.json"),
    `${JSON.stringify(brief, null, 2)}\n`,
    "utf8",
  );
  fs.writeFileSync(path.join(campaignDir, "drafts", "05_art_brief.md"), "S5 brief draft", "utf8");
  fs.writeFileSync(
    path.join(campaignDir, "artifacts", "02b_positioning.json"),
    `${JSON.stringify({ product_id: "prod_starter_box", report_path: "drafts/02b_positioning.md" }, null, 2)}\n`,
    "utf8",
  );
  const statePath = path.join(campaignDir, "campaign_state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as any;
  for (const id of [
    "S0_CATALOG",
    "S1A_PM_MACRO",
    "S1B_PM_PRODUCT",
    "S2_STRATEGY",
    "S3_COPY",
    "S4_CREATIVE",
  ]) {
    if (state.stages[id]) state.stages[id].status = "approved";
  }
  if (state.stages.S5_PRODUCTION) state.stages.S5_PRODUCTION.status = "pending";
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  return { campaignDir, brief };
}

function makeS5VlmStream(capture: Array<{ provider: string; id: string; systemPrompt: string }>) {
  const streamFn: StreamFn = (model, context: any) => {
    capture.push({
      provider: String((model as any)?.provider ?? ""),
      id: String((model as any)?.id ?? ""),
      systemPrompt: String(context?.systemPrompt ?? ""),
    });
    return p2bStreamOfMessage(
      p2bAssistantMessage(
        [
          p2bToolCall("vlm-pass", "submit_contract", {
            verdict: "PASS",
            score: 92,
            summary: "視覺品檢通過。",
            text_artifact_detected: false,
            contrast_ok: true,
            subject_occluded: false,
            vlm_tags: ["ok"],
            issues: [],
          }),
        ],
        {
          provider: String((model as any)?.provider ?? ""),
          model: String((model as any)?.id ?? ""),
          usage: p2bUsage({ costTotal: 0.02 }),
        },
      ),
    );
  };
  return streamFn;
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
      execution_context: actualExecutionContext(f, "pm-product", [
        "product-marketing",
        "offers",
        "marketing-psychology",
      ]),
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
      execution_context: actualExecutionContext(f, "copywriter", [
        "copywriting",
        "marketing-psychology",
      ]),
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
      execution_context: actualExecutionContext(f, "strategist", [
        "marketing-plan",
        "content-strategy",
      ]),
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
      execution_context: actualExecutionContext(f, "reviewers/copy-auditor", [
        "copy-editing",
        "marketing-psychology",
      ]),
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
      execution_context: actualExecutionContext(f, "reviewers/vlm-visual-qa", ["image"]),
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
      execution_context: actualExecutionContext(f, "copywriter", [
        "copywriting",
        "marketing-psychology",
      ]),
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
        execution_context: actualExecutionContext(f, "site-crawler", [
          "reverse-engineer-marketing",
          "market-research",
        ]),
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
        execution_context: actualExecutionContext(f, "site-crawler", [
          "reverse-engineer-marketing",
          "market-research",
        ]),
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
      pricing: P2B_PRICING,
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
    const trace = fs
      .readFileSync(path.join(result.taskDir, "trace.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter(
        (entry) => entry.role_id === "copywriter" || entry.role_id === "reviewers/copy-auditor",
      );
    expect(trace.length).toBeGreaterThanOrEqual(2);
    for (const entry of trace) {
      expect(entry.estimated_usd).toBeNull();
      expect(entry.cost_unknown).toBe(true);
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
      pricing: P2B_PRICING,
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
      pricing: P2B_PRICING,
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


describe("Phase 2B P1-1：成本 known/unknown 判定與 trace NULL", () => {
  const EMPTY_PRICING = { models: {} };

  function makeRunnerForCost(f: P2BSetup, streamFn: StreamFn, pricing: any = P2B_PRICING) {
    return new TaskRunner({
      tenantsRoot: f.tenantsRoot,
      registryDir: f.registryDir,
      mktConfig: loadMktConfig(f.configPath),
      streamFn,
      pricing,
      botRouterEnabled: true,
      configPath: f.configPath,
      credentialsPath: f.credentialsPath,
      providerCenterEnv: {},
    });
  }

  function readTrace(dir: string): any[] {
    return fs
      .readFileSync(path.join(dir, "trace.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  it("純函數：明確 cost.total=0 且無 pricing → known 0；incompleteProviderTurn → unknown NULL", () => {
    const explicitZero = {
      circuit: {
        usageRecords: [
          { provider: "p", model: "m", raw: { input: 10, output: 5, cost: { total: 0 } } },
        ],
        estimatedUsd: 0,
      },
      incompleteProviderTurn: false,
    };
    expect(headlessRunCostFields(explicitZero as any, EMPTY_PRICING)).toEqual({
      estimated_usd: 0,
      cost_unknown: false,
    });
    const knownThenThrow = {
      circuit: {
        usageRecords: [
          { provider: "p", model: "m", raw: { input: 10, output: 5, cost: { total: 0.01 } } },
        ],
        estimatedUsd: 0.01,
      },
      incompleteProviderTurn: true,
    };
    expect(headlessRunCostFields(knownThenThrow as any, EMPTY_PRICING)).toEqual({
      estimated_usd: null,
      cost_unknown: true,
    });
    const genuinelyUnknown = {
      circuit: {
        usageRecords: [
          { provider: "p", model: "m", raw: { input: 10, output: 5 } },
        ],
        estimatedUsd: 0,
      },
      incompleteProviderTurn: false,
    };
    expect(headlessRunCostFields(genuinelyUnknown as any, EMPTY_PRICING)).toEqual({
      estimated_usd: null,
      cost_unknown: true,
    });
  });

  it("明確 zero cost 無 pricing：ledger 與 trace 都是 known 0（不得誤標 unknown）", async () => {
    const f = setupP2B();
    const mock = createMockLLM(); // usage.cost.total = 0，且有 tokens
    const runner = makeRunnerForCost(f, mock.streamFn, EMPTY_PRICING);
    const result = await runner.runTask({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      taskName: "social-batch",
      params: { platforms: "linkedin,threads" },
      taskId: "task-p2b-zero-cost",
    });
    expect(result.state.status).toBe("completed");
    const rows = queryUsageRows(f.tenantDir).filter((row) => row.task_id === "task-p2b-zero-cost");
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const row of rows) {
      expect(row.estimated_usd).toBe(0);
      expect(row.cost_unknown).toBe(0);
    }
    const trace = readTrace(result.taskDir).filter(
      (entry) => entry.role_id === "copywriter" || entry.role_id === "reviewers/copy-auditor",
    );
    expect(trace.length).toBeGreaterThanOrEqual(2);
    for (const entry of trace) {
      expect(entry.estimated_usd).toBe(0);
      expect(entry.cost_unknown).toBe(false);
    }
  });

  it("known → provider throw：聚合成本 unknown NULL，但保留已完成回合 token；ledger 與 trace 一致", async () => {
    const f = setupP2B();
    const calls: number[] = [];
    const streamFn: StreamFn = (model) => {
      calls.push(1);
      if (calls.length === 1) {
        return p2bStreamOfMessage(
          p2bAssistantMessage(
            [
              p2bToolCall("w-1", "write_draft", {
                relative_path: "drafts/copy_linkedin_01.md",
                content: "第一回合已完成的內容",
              }),
            ],
            {
              provider: String((model as any)?.provider ?? ""),
              model: String((model as any)?.id ?? ""),
              usage: p2bUsage({ input: 100, output: 30, costTotal: 0.01 }),
            },
          ),
        );
      }
      throw new Error("provider boom after known turn");
    };
    const runner = makeRunnerForCost(f, streamFn, EMPTY_PRICING);
    const result = await runner.runTask({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      taskName: "social-batch",
      params: { platforms: "linkedin,threads" },
      taskId: "task-p2b-known-then-throw",
    });
    expect(result.state.status).toBe("failed");
    expect(calls.length).toBe(2);
    const rows = queryUsageRows(f.tenantDir).filter(
      (row) => row.task_id === "task-p2b-known-then-throw",
    );
    const makerRow = rows.find((row) => row.role_id === "copywriter");
    expect(makerRow).toBeTruthy();
    expect(makerRow.estimated_usd).toBeNull();
    expect(makerRow.cost_unknown).toBe(1);
    expect(makerRow.input_tokens).toBe(100);
    expect(makerRow.output_tokens).toBe(30);
    expect(makerRow.bot_id).toBe("role:copywriter");
    const makerTrace = readTrace(result.taskDir).find(
      (entry) => entry.role_id === "copywriter" && entry.status !== "completed",
    );
    expect(makerTrace).toBeTruthy();
    expect(makerTrace.estimated_usd).toBeNull();
    expect(makerTrace.cost_unknown).toBe(true);
    expect(makerTrace.input_tokens).toBe(100);
    expect(makerTrace.output_tokens).toBe(30);
  });

  it("errorMessage + known usage：成本保持 known，token 明細保留；ledger 與 trace 一致", async () => {
    const f = setupP2B();
    const streamFn: StreamFn = (model) =>
      p2bStreamOfMessage(
        p2bAssistantMessage([], {
          provider: String((model as any)?.provider ?? ""),
          model: String((model as any)?.id ?? ""),
          usage: p2bUsage({ input: 120, output: 40, costTotal: 0.01 }),
          stopReason: "error",
          errorMessage: "provider quota error",
        }),
      );
    const runner = makeRunnerForCost(f, streamFn, EMPTY_PRICING);
    const result = await runner.runTask({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      taskName: "social-batch",
      params: { platforms: "linkedin,threads" },
      taskId: "task-p2b-error-known-usage",
    });
    expect(result.state.status).toBe("failed");
    const rows = queryUsageRows(f.tenantDir).filter(
      (row) => row.task_id === "task-p2b-error-known-usage",
    );
    const makerRow = rows.find((row) => row.role_id === "copywriter");
    expect(makerRow).toBeTruthy();
    expect(makerRow.estimated_usd).toBeCloseTo(0.01, 8);
    expect(makerRow.cost_unknown).toBe(0);
    expect(makerRow.input_tokens).toBe(120);
    expect(makerRow.output_tokens).toBe(40);
    const makerTrace = readTrace(result.taskDir).find(
      (entry) => entry.role_id === "copywriter",
    );
    expect(makerTrace).toBeTruthy();
    expect(makerTrace.estimated_usd).toBeCloseTo(0.01, 8);
    expect(makerTrace.cost_unknown).toBe(false);
    expect(makerTrace.input_tokens).toBe(120);
    expect(makerTrace.output_tokens).toBe(40);
  });

  it("完全缺 usage：state-machine trace 與 ledger 都寫 NULL（不寫 circuit 0）", async () => {
    const f = setupP2B();
    const mock = createMockLLM();
    const engine = makeEngine(f, makeNoUsageStream(mock.streamFn), { botRouterEnabled: true });
    await runCampaignToS1B(engine, "camp-no-usage-trace");
    const tracePath = path.join(
      f.tenantDir,
      "campaigns",
      "nordic-roast",
      "camp-no-usage-trace",
      "trace.jsonl",
    );
    const trace = readTrace(path.dirname(tracePath)).filter(
      (entry) =>
        entry.role_id === "pm-product" || entry.role_id === "reviewers/positioning-auditor",
    );
    expect(trace.length).toBeGreaterThanOrEqual(2);
    for (const entry of trace) {
      expect(entry.estimated_usd).toBeNull();
      expect(entry.cost_unknown).toBe(true);
      expect(entry.bot_id).toBeTruthy();
    }
    const rows = queryUsageRows(f.tenantDir).filter((row) => row.campaign_id === "camp-no-usage-trace");
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const row of rows) {
      expect(row.estimated_usd).toBeNull();
      expect(row.cost_unknown).toBe(1);
    }
  });


  it("P1-1a：非空 pricing 下 provider 明確成本（含 0／正數）不被 circuit 估算覆蓋", () => {
    const pricing = {
      models: {
        default: { input: 1, cached: 0.1, output: 2 },
        "p/model-specific": { input: 1, cached: 0, output: 0 },
      },
    };
    const breakerZero = new CircuitBreaker({ pricing });
    breakerZero.recordTurn(
      { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      "p",
      "m-other",
    );
    expect(breakerZero.getSummary().estimatedUsd).toBe(1);
    expect(
      headlessRunCostFields({ circuit: breakerZero.getSummary() }, pricing),
    ).toEqual({ estimated_usd: 0, cost_unknown: false });

    const breakerPositive = new CircuitBreaker({ pricing });
    breakerPositive.recordTurn(
      { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
      "p",
      "model-specific",
    );
    expect(breakerPositive.getSummary().estimatedUsd).toBe(1);
    expect(
      headlessRunCostFields({ circuit: breakerPositive.getSummary() }, pricing),
    ).toEqual({ estimated_usd: 0.01, cost_unknown: false });
  });

  it("P1-1a：混合成本（provider 明確成本 + pricing 估算）逐筆正確相加", () => {
    const pricing = {
      models: {
        "p/modelA": { input: 10, cached: 0, output: 0 },
        "p/modelB": { input: 0.5, cached: 0, output: 0 },
      },
    };
    const breaker = new CircuitBreaker({ pricing });
    breaker.recordTurn(
      { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.25 } },
      "p",
      "modelA",
    );
    breaker.recordTurn(
      { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      "p",
      "modelB",
    );
    // circuit 會用 pricing 算成 10 + 0.5；flag-on 必須是 provider 0.25 + pricing 0.5。
    expect(breaker.getSummary().estimatedUsd).toBe(10.5);
    expect(
      headlessRunCostFields({ circuit: breaker.getSummary() }, pricing),
    ).toEqual({ estimated_usd: 0.75, cost_unknown: false });
  });

  it("P1-1a 整合：非空 default pricing 下 explicit zero 的 ledger 與 trace 精確為 0", async () => {
    const f = setupP2B();
    const mock = createMockLLM(); // usage.cost.total = 0, tokens 1000/200
    const pricing = { models: { default: { input: 5, cached: 0, output: 10 } } };
    const runner = makeRunnerForCost(f, mock.streamFn, pricing);
    const result = await runner.runTask({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      taskName: "social-batch",
      params: { platforms: "linkedin,threads" },
      taskId: "task-p2b-zero-with-pricing",
    });
    expect(result.state.status).toBe("completed");
    const rows = queryUsageRows(f.tenantDir).filter(
      (row) => row.task_id === "task-p2b-zero-with-pricing",
    );
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const row of rows) {
      expect(row.estimated_usd).toBe(0);
      expect(row.cost_unknown).toBe(0);
    }
    const trace = readTrace(result.taskDir).filter(
      (entry) => entry.role_id === "copywriter" || entry.role_id === "reviewers/copy-auditor",
    );
    for (const entry of trace) {
      expect(entry.estimated_usd).toBe(0);
      expect(entry.cost_unknown).toBe(false);
    }
  });

  it("P1-1a 整合：混合成本 ledger 與 trace 精確為 provider 0.25 + pricing 0.125 = 0.375", async () => {
    const f = setupP2B();
    const inner = createMockLLM();
    const pricing = {
      models: {
        default: { input: 125, cached: 0, output: 0 },
        [`${P2B_PROVIDER}/m-exec`]: { input: 125, cached: 0, output: 0 },
      },
    };
    let makerTurn = 0;
    const streamFn: StreamFn = (model, context, options) => {
      const source = inner.streamFn(model as any, context as any, options as any) as any;
      const out = createAssistantMessageEventStream();
      const modelId = String((model as any)?.id ?? "");
      (async () => {
        try {
          for await (const event of source) {
            if (event && event.type === "done" && event.message) {
              let msg = { ...event.message };
              if (modelId === "m-exec") {
                makerTurn += 1;
                if (makerTurn === 1) {
                  msg = {
                    ...msg,
                    usage: {
                      input: 1000,
                      output: 0,
                      cacheRead: 0,
                      cacheWrite: 0,
                      totalTokens: 1000,
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
                    },
                  };
                } else {
                  msg = {
                    ...msg,
                    usage: {
                      input: 1000,
                      output: 0,
                      cacheRead: 0,
                      cacheWrite: 0,
                      totalTokens: 1000,
                    },
                  };
                }
              }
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
    const runner = makeRunnerForCost(f, streamFn, pricing);
    const result = await runner.runTask({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      taskName: "social-batch",
      params: { platforms: "linkedin,threads" },
      taskId: "task-p2b-mixed-cost",
    });
    expect(result.state.status, result.state.error).toBe("completed");
    const rows = queryUsageRows(f.tenantDir).filter(
      (row) => row.task_id === "task-p2b-mixed-cost",
    );
    const makerRow = rows.find((row) => row.role_id === "copywriter");
    expect(makerRow).toBeTruthy();
    expect(makerRow.estimated_usd).toBe(0.375);
    expect(makerRow.cost_unknown).toBe(0);
    const makerTrace = readTrace(result.taskDir).find(
      (entry) => entry.role_id === "copywriter" && entry.status === "completed",
    );
    expect(makerTrace).toBeTruthy();
    expect(makerTrace.estimated_usd).toBe(0.375);
    expect(makerTrace.cost_unknown).toBe(false);
  });
});


describe("Phase 2B P1-2 / P1-4：S5 skipVlm 與 VLM vision guard", () => {
  function makeS5Engine(f: P2BSetup, streamFn: StreamFn) {
    return new CampaignEngine({
      tenantsRoot: f.tenantsRoot,
      registryDir: f.registryDir,
      mktConfig: {
        ...loadMktConfig(f.configPath),
        model_aliases: {
          "vlm-qa": { provider: P2B_PROVIDER, model: "m-exec" },
        },
      },
      pricing: P2B_PRICING,
      streamFn,
      imageAdapter: new MockImageAdapter(),
      recordToCatalog: true,
      botRouterEnabled: true,
      configPath: f.configPath,
      credentialsPath: f.credentialsPath,
      providerCenterEnv: {},
    });
  }

  function s5HarnessProject(vlmVisualQa: boolean): Record<string, unknown> {
    return {
      harness: {
        preset_id: "p2b-test",
        preset_name: "p2b-test",
        capabilities: { vlm_visual_qa: vlmVisualQa },
        params: {},
      },
    };
  }

  it("skipVlm=true 且 VLM binding/projection 故障：S5 依 skip 完成，VLM 零呼叫、零 usage", async () => {
    const f = setupP2B();
    // seed 後改 vlm role binding，不重投影 → VLM 投影 drift（若被解析必定 fail closed）。
    writeTenantRoleOverride(f.tenantsRoot, "demo-tenant", "reviewers/vlm-visual-qa", {
      provider: P2B_PROVIDER,
      model: "m-alt",
    });
    const capture: Array<{ provider: string; id: string; systemPrompt: string }> = [];
    const engine = makeS5Engine(f, makeS5VlmStream(capture));
    const { campaignDir } = await createS5Campaign(engine, "camp-s5-skip", s5HarnessProject(false));
    const state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-s5-skip");
    expect(state.stages.S5_PRODUCTION?.status).toBe("waiting_gate");
    expect(fs.existsSync(path.join(campaignDir, "artifacts", "05_production_manifest.json"))).toBe(true);
    expect(capture).toHaveLength(0);
    const vlmRows = queryUsageRows(f.tenantDir).filter(
      (row) => row.role_id === "reviewers/vlm-visual-qa",
    );
    expect(vlmRows).toHaveLength(0);
    const skipTrace = fs
      .readFileSync(path.join(campaignDir, "trace.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(skipTrace.some((entry) => entry.role_id === "reviewers/vlm-visual-qa")).toBe(false);
  });

  it("vlm_visual_qa=true 且同樣 VLM projection drift：在 VLM provider 前 fail closed（不靜默跳過）", async () => {
    const f = setupP2B();
    writeTenantRoleOverride(f.tenantsRoot, "demo-tenant", "reviewers/vlm-visual-qa", {
      provider: P2B_PROVIDER,
      model: "m-alt",
    });
    const capture: Array<{ provider: string; id: string; systemPrompt: string }> = [];
    const engine = makeS5Engine(f, makeS5VlmStream(capture));
    await createS5Campaign(engine, "camp-s5-qa-drift", s5HarnessProject(true));
    await expect(
      engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-s5-qa-drift"),
    ).rejects.toThrow(/投影|BOT_UNAVAILABLE/);
    expect(capture).toHaveLength(0);
    const vlmRows = queryUsageRows(f.tenantDir).filter(
      (row) => row.role_id === "reviewers/vlm-visual-qa",
    );
    expect(vlmRows).toHaveLength(0);
    const state = await engine.getCampaignStatus("demo-tenant", "nordic-roast", "camp-s5-qa-drift");
    expect(state.stages.S5_PRODUCTION?.status).toBe("interrupted");
  });

  it("text-only VLM binding（enabled/credential ready 但無 vision）：S5 零 VLM provider、fail closed", async () => {
    const f = setupP2B();
    writesRoleAndOverrides(f.tenantsRoot, "reviewers/vlm-visual-qa", {
      provider: P2B_PROVIDER,
      model: "m-text",
    });
    expect(
      runBotProjectionSeed({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        configPath: f.configPath,
      }).verified,
    ).toBe(true);
    const capture: Array<{ provider: string; id: string; systemPrompt: string }> = [];
    const engine = makeS5Engine(f, makeS5VlmStream(capture));
    await createS5Campaign(engine, "camp-s5-vision-guard", s5HarnessProject(true));
    await expect(
      engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-s5-vision-guard"),
    ).rejects.toThrow(/MODEL_CAPABILITY_MISSING/);
    expect(capture).toHaveLength(0);
    const vlmRows = queryUsageRows(f.tenantDir).filter(
      (row) => row.role_id === "reviewers/vlm-visual-qa",
    );
    expect(vlmRows).toHaveLength(0);
    const state = await engine.getCampaignStatus("demo-tenant", "nordic-roast", "camp-s5-vision-guard");
    expect(state.stages.S5_PRODUCTION?.status).toBe("interrupted");
    expect(state.stages.S5_PRODUCTION?.last_error).toMatch(/MODEL_CAPABILITY_MISSING/);
  });

  it("S5 project checker skills 與實際 VLM prompt/usage digest 一致（vision-enabled）", async () => {
    const f = setupP2B();
    const skillDir = path.join(f.tenantDir, "overrides", "skills", "market-research");
    fs.mkdirSync(skillDir, { recursive: true });
    const marker = "TENANT_S5_MARKER_2026";
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), `# market-research\n\n${marker}\n`, "utf8");
    const overlayDir = path.join(f.tenantDir, "overrides", "roles", "reviewers", "vlm-visual-qa");
    fs.mkdirSync(overlayDir, { recursive: true });
    const overlayMarker = "TENANT_S5_OVERLAY_MARKER_2026";
    fs.writeFileSync(path.join(overlayDir, "overlay.append.md"), `\n${overlayMarker}\n`, "utf8");
    const overrides = {
      ...s5HarnessProject(true),
      stage_checker_skills: { S5_PRODUCTION: ["market-research"] },
    };
    const capture: Array<{ provider: string; id: string; systemPrompt: string }> = [];
    const engine = makeS5Engine(f, makeS5VlmStream(capture));
    const { campaignDir: s5CampaignDir } = await createS5Campaign(engine, "camp-s5-context", overrides);
    const state = await engine.resumeCampaign("demo-tenant", "nordic-roast", "camp-s5-context");
    expect(state.stages.S5_PRODUCTION?.status).toBe("waiting_gate");
    expect(capture).toHaveLength(1);
    expect(capture[0]?.provider).toBe(P2B_PROVIDER);
    expect(capture[0]?.id).toBe("m-vision");
    expect(capture[0]?.systemPrompt).toContain(marker);
    expect(capture[0]?.systemPrompt).toContain(overlayMarker);

    const vlmRows = queryUsageRows(f.tenantDir).filter(
      (row) =>
        row.campaign_id === "camp-s5-context" &&
        row.role_id === "reviewers/vlm-visual-qa" &&
        row.model === "m-vision",
    );
    expect(vlmRows).toHaveLength(1);
    const expectedProfile = loadRoleProfile(
      f.registryDir,
      "reviewers/vlm-visual-qa",
      f.tenantDir,
    );
    const expectedOverlay = loadRoleOverlay(f.registryDir, "reviewers/vlm-visual-qa", f.tenantDir);
    const expectedComposed = composeSkills({
      tenantDir: f.tenantDir,
      registryDir: f.registryDir,
      names: ["market-research"],
    });
    const expected = resolveHeadlessRoleModel({
      tenantId: "demo-tenant",
      roleRef: "reviewers/vlm-visual-qa",
      purpose: "review",
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      mktConfig: loadMktConfig(f.configPath),
      project: { brandId: "nordic-roast", campaignId: "camp-s5-context", stageId: "S5_PRODUCTION" },
      projectOverrides: overrides as any,
      mode: "pro",
      execution_context: buildHeadlessExecutionContext({
        roleOverlayText: expectedOverlay,
        roleProfile: expectedProfile as unknown as Record<string, unknown>,
        composedSkills: expectedComposed.skills,
      }),
      requiredCapabilities: ["vision"],
      providerOptions: PROVIDER_OPTIONS_FOR_SETUP(f),
    });
    expect(vlmRows[0].purpose).toBe("review");
    expect(vlmRows[0].bot_id).toBe("role:reviewers/vlm-visual-qa");
    expect(vlmRows[0].role_execution_context_digest).toBe(
      expected.usage.role_execution_context_digest,
    );
    expect(vlmRows[0].resolved_model_digest).toBe(expected.resolved.resolved_model_digest);
    const s5Trace = fs
      .readFileSync(path.join(s5CampaignDir, "trace.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const vlmTrace = s5Trace.find((entry) => entry.role_id === "reviewers/vlm-visual-qa");
    expect(vlmTrace?.model).toBe(`${P2B_PROVIDER}/m-vision`);
    expect(vlmTrace?.bot_id).toBe("role:reviewers/vlm-visual-qa");
    expect(vlmTrace?.role_execution_context_digest).toBe(
      expected.usage.role_execution_context_digest,
    );
  });

  it("video V2：text-only VLM binding → MODEL_CAPABILITY_MISSING、零 streamFn 呼叫", async () => {
    const f = setupP2B();
    writesRoleAndOverrides(f.tenantsRoot, "reviewers/vlm-visual-qa", {
      provider: P2B_PROVIDER,
      model: "m-text",
    });
    expect(
      runBotProjectionSeed({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        configPath: f.configPath,
      }).verified,
    ).toBe(true);
    const campaignDir = path.join(
      f.tenantDir,
      "campaigns",
      "nordic-roast",
      "camp-video-vision-guard",
    );
    fs.mkdirSync(campaignDir, { recursive: true });
    const now = new Date().toISOString();
    fs.writeFileSync(
      path.join(campaignDir, "video_state.json"),
      JSON.stringify(
        {
          schema_version: 1,
          tenant_id: "demo-tenant",
          brand_id: "nordic-roast",
          campaign_id: "camp-video-vision-guard",
          storyboard_id: "sb_guard",
          status: "v1_approved",
          created_at: now,
          updated_at: now,
          keyframes: [],
        },
        null,
        2,
      ),
      "utf8",
    );
    let calls = 0;
    const streamFn: StreamFn = () => {
      calls += 1;
      return p2bStreamOfMessage(p2bAssistantMessage([]));
    };
    const engine = new VideoPipelineEngine({
      tenantsRoot: f.tenantsRoot,
      registryDir: f.registryDir,
      mktConfig: loadMktConfig(f.configPath),
      pricing: P2B_PRICING,
      streamFn,
      imageAdapter: new MockImageAdapter(),
      keyframeWidth: 270,
      keyframeHeight: 480,
      botRouterEnabled: true,
      configPath: f.configPath,
      credentialsPath: f.credentialsPath,
      providerCenterEnv: {},
    });
    await expect(
      engine.resume("demo-tenant", "nordic-roast", "camp-video-vision-guard"),
    ).rejects.toThrow(/MODEL_CAPABILITY_MISSING/);
    expect(calls).toBe(0);
    const rows = queryUsageRows(f.tenantDir).filter(
      (row) => row.role_id === "reviewers/vlm-visual-qa",
    );
    expect(rows).toHaveLength(0);
  });
});


describe("Phase 2B P1-3：role_execution_context_digest 必須等於實際 prompt context", () => {
  function writeEvalJson(f: P2BSetup, name: string): string {
    const file = path.join(f.tenants.tempRoot, name);
    fs.writeFileSync(
      file,
      JSON.stringify({ evals: [{ id: "case_1", prompt: "請回覆 hi", assertions: ["hi"] }] }),
      "utf8",
    );
    return file;
  }

  function makeEvalCaptureStream(
    capture: Array<{ provider: string; id: string; systemPrompt: string }>,
  ): StreamFn {
    const streamFn: StreamFn = (model, context: any) => {
      const provider = String((model as any)?.provider ?? "");
      const id = String((model as any)?.id ?? "");
      capture.push({ provider, id, systemPrompt: String(context?.systemPrompt ?? "") });
      return p2bStreamOfMessage(
        p2bAssistantMessage(
          [p2bToolCall("eval-submit", "submit_contract", { response: "hi" })],
          { provider, model: id, usage: p2bUsage({ costTotal: 0.01 }) },
        ),
      );
    };
    return streamFn;
  }

  it("自訂 homeSkillsDir：實際 prompt 與 digest 同步使用 custom home 的 skill 內容", async () => {
    const f = setupP2B();
    const customHome = fs.mkdtempSync(path.join(os.tmpdir(), "p2b-custom-home-"));
    cleanups.push(() => fs.rmSync(customHome, { recursive: true, force: true }));
    fs.cpSync(path.join(repoRoot(), "tests", "fixtures", "skills"), customHome, {
      recursive: true,
    });
    const copySkill = path.join(customHome, "copywriting", "SKILL.md");
    fs.writeFileSync(copySkill, "# copywriting\n\nCUSTOM_HOME_MARKER_V1\n", "utf8");
    const emptyEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), "p2b-empty-skills-"));
    cleanups.push(() => fs.rmSync(emptyEnvDir, { recursive: true, force: true }));
    const previousEnv = process.env.MKT_SKILLS_DIR;
    process.env.MKT_SKILLS_DIR = emptyEnvDir;
    try {
      const evalFile = writeEvalJson(f, "evals-custom-home.json");
      const capture1: Array<{ provider: string; id: string; systemPrompt: string }> = [];
      const report1 = await runEvalFile({
        roleId: "copywriter",
        evalFile,
        registryDir: f.registryDir,
        tenantDir: f.tenantDir,
        tenantId: "demo-tenant",
        mktConfig: loadMktConfig(f.configPath),
        streamFn: makeEvalCaptureStream(capture1),
        pricing: P2B_PRICING,
        homeSkillsDir: customHome,
        botRouterEnabled: true,
        configPath: f.configPath,
        credentialsPath: f.credentialsPath,
        providerCenterEnv: {},
      });
      expect(capture1[0]?.systemPrompt).toContain("CUSTOM_HOME_MARKER_V1");
      expect(report1.role_execution_context_digest).toMatch(/^[0-9a-f]{64}$/);
      expect(capture1[0]?.id).toBe("m-exec");

      fs.writeFileSync(copySkill, "# copywriting\n\nCUSTOM_HOME_MARKER_V2\n", "utf8");
      const capture2: Array<{ provider: string; id: string; systemPrompt: string }> = [];
      const report2 = await runEvalFile({
        roleId: "copywriter",
        evalFile,
        registryDir: f.registryDir,
        tenantDir: f.tenantDir,
        tenantId: "demo-tenant",
        mktConfig: loadMktConfig(f.configPath),
        streamFn: makeEvalCaptureStream(capture2),
        pricing: P2B_PRICING,
        homeSkillsDir: customHome,
        botRouterEnabled: true,
        configPath: f.configPath,
        credentialsPath: f.credentialsPath,
        providerCenterEnv: {},
      });
      expect(capture2[0]?.systemPrompt).toContain("CUSTOM_HOME_MARKER_V2");
      expect(report2.role_execution_context_digest).not.toBe(
        report1.role_execution_context_digest,
      );
    } finally {
      if (previousEnv === undefined) delete process.env.MKT_SKILLS_DIR;
      else process.env.MKT_SKILLS_DIR = previousEnv;
    }
  });

  it("tenant skill 同名覆寫與 tenant overlay：實際 prompt 與 digest 同步改變", async () => {
    const f = setupP2B();
    const evalFile = writeEvalJson(f, "evals-tenant-skill.json");
    const run = async (capture: Array<{ provider: string; id: string; systemPrompt: string }>) =>
      runEvalFile({
        roleId: "copywriter",
        evalFile,
        registryDir: f.registryDir,
        tenantDir: f.tenantDir,
        tenantId: "demo-tenant",
        mktConfig: loadMktConfig(f.configPath),
        streamFn: makeEvalCaptureStream(capture),
        pricing: P2B_PRICING,
        botRouterEnabled: true,
        configPath: f.configPath,
        credentialsPath: f.credentialsPath,
        providerCenterEnv: {},
      });
    const capture0: Array<{ provider: string; id: string; systemPrompt: string }> = [];
    const report0 = await run(capture0);
    const skillDir = path.join(f.tenantDir, "overrides", "skills", "copywriting");
    fs.mkdirSync(skillDir, { recursive: true });
    const tenantMarker = "TENANT_SKILL_MARKER_0323";
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), `# copywriting\n\n${tenantMarker}\n`, "utf8");
    const capture1: Array<{ provider: string; id: string; systemPrompt: string }> = [];
    const report1 = await run(capture1);
    expect(capture1[0]?.systemPrompt).toContain(tenantMarker);
    expect(report1.role_execution_context_digest).not.toBe(
      report0.role_execution_context_digest,
    );

    const overlayDir = path.join(f.tenantDir, "overrides", "roles", "copywriter");
    fs.mkdirSync(overlayDir, { recursive: true });
    const overlayMarker = "TENANT_OVERLAY_MARKER_7788";
    fs.writeFileSync(path.join(overlayDir, "overlay.append.md"), `\n${overlayMarker}\n`, "utf8");
    const capture2: Array<{ provider: string; id: string; systemPrompt: string }> = [];
    const report2 = await run(capture2);
    expect(capture2[0]?.systemPrompt).toContain(overlayMarker);
    expect(report2.role_execution_context_digest).not.toBe(
      report1.role_execution_context_digest,
    );
  });

  it("eval flag on：非 whitelist／缺 skill 必須先 fail closed，零 provider 呼叫", async () => {
    const f = setupP2B();
    const evalFile = writeEvalJson(f, "evals-skill-fail.json");
    let capturedCalls = 0;
    const streamFn: StreamFn = () => {
      capturedCalls += 1;
      return p2bStreamOfMessage(p2bAssistantMessage([]));
    };
    const baseOptions = {
      roleId: "copywriter",
      evalFile,
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      tenantId: "demo-tenant",
      mktConfig: loadMktConfig(f.configPath),
      streamFn,
      pricing: P2B_PRICING,
      botRouterEnabled: true,
      configPath: f.configPath,
      credentialsPath: f.credentialsPath,
      providerCenterEnv: {},
    };
    writeTenantRoleOverride(
      f.tenantsRoot,
      "demo-tenant",
      "copywriter",
      { provider: P2B_PROVIDER, model: "m-exec", thinking: "low", max_tokens: 2048 },
      ["skills_add:", "  - not-in-whitelist"],
    );
    await expect(runEvalFile(baseOptions)).rejects.toThrow(/not-in-whitelist|核心白名單/);
    expect(capturedCalls).toBe(0);

    writeTenantRoleOverride(
      f.tenantsRoot,
      "demo-tenant",
      "copywriter",
      { provider: P2B_PROVIDER, model: "m-exec", thinking: "low", max_tokens: 2048 },
      [
        "skills_remove:",
        "  - copywriting",
        "  - social",
        "  - copy-editing",
        "  - marketing-psychology",
        "skills_add:",
        "  - copywriting",
      ],
    );
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), "p2b-empty-home-"));
    cleanups.push(() => fs.rmSync(emptyHome, { recursive: true, force: true }));
    await expect(
      runEvalFile({ ...baseOptions, homeSkillsDir: emptyHome }),
    ).rejects.toThrow(/找不到 skill/);
    expect(capturedCalls).toBe(0);
  });

  it("project role_skills 只計入目前 role 的 entry：無關角色改變不影響本角色 digest", () => {
    const f = setupP2B();
    const executionContext = actualExecutionContext(f, "copywriter", [
      "copywriting",
      "marketing-psychology",
    ]);
    const baseInput = {
      tenantId: "demo-tenant",
      roleRef: "copywriter",
      purpose: "execute" as const,
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      mktConfig: loadMktConfig(f.configPath),
      project: { brandId: "nordic-roast", campaignId: "camp-1", stageId: "S3_COPY" },
      mode: "pro",
      execution_context: executionContext,
      providerOptions: PROVIDER_OPTIONS_FOR_SETUP(f),
    };
    const a = resolveHeadlessRoleModel({
      ...baseInput,
      projectOverrides: {
        role_skills: {
          copywriter: ["copywriting"],
          strategist: ["marketing-plan"],
        },
      } as any,
    });
    const b = resolveHeadlessRoleModel({
      ...baseInput,
      projectOverrides: {
        role_skills: {
          copywriter: ["copywriting"],
          strategist: ["content-strategy"],
        },
      } as any,
    });
    expect(b.usage.role_execution_context_digest).toBe(a.usage.role_execution_context_digest);

    const c = resolveHeadlessRoleModel({
      ...baseInput,
      projectOverrides: {
        role_skills: {
          copywriter: ["marketing-psychology"],
          strategist: ["content-strategy"],
        },
      } as any,
    });
    expect(c.usage.role_execution_context_digest).not.toBe(a.usage.role_execution_context_digest);
  });
});
