/**
 * Phase 2A：bot-aware Router / responder read path（feature flag MANGO_BOT_ROUTER）。
 *
 * 全部使用 temp tenants / temp registry / temp config + mock responder / fake complete；
 * 零真實 provider 呼叫；憑證檔只含假 key 且不輸出。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createUiApp } from "../ui/server";
import {
  clearPendingProposalsForTests,
  pendingProposalCountForTests,
} from "../ui/api/harness-v2-routes";
import {
  createHarnessResponder,
  HarnessResponderError,
  type CompleteFn,
} from "../core/runtime/harness-responder";
import { EMPTY_PROJECT_CONFIG_DIGEST } from "../core/runtime/bot-digest";
import { loadBotEntry } from "../core/runtime/bot-registry";
import { readBotBudgetGuardState } from "../core/runtime/bot-router-context";
import { HARNESS_ASSET_PROPOSAL_KINDS } from "../shared/harness-scope";
import { botIdSafeDir } from "../core/runtime/bot-id";
import { resolveBotModel } from "../core/runtime/bot-model";
import { runBotProjectionSeed } from "../core/runtime/bot-projection";
import { CatalogDb } from "../core/db/catalog-db";
import { isBotRouterEnabled, isBotRouterEnvEnabled, BOT_ROUTER_ENV_FLAG } from "../shared/feature-flags";
import { BOT_UNCONDITIONAL_RULE_IDS } from "../core/runtime/assistant-harness-router";
import {
  json,
  makeTempConfig,
  makeTempRegistryCopy,
  makeTempTenants,
  writeTenantBotOverride,
  writeTenantRoleOverride,
} from "./helpers/bot-test-utils";

const cleanups: Array<() => void> = [];
const ORIGINAL_ENV_FLAG = process.env[BOT_ROUTER_ENV_FLAG];

afterEach(() => {
  clearPendingProposalsForTests();
  for (const fn of cleanups.splice(0)) fn();
  if (ORIGINAL_ENV_FLAG === undefined) delete process.env[BOT_ROUTER_ENV_FLAG];
  else process.env[BOT_ROUTER_ENV_FLAG] = ORIGINAL_ENV_FLAG;
});

const MODEL_STUB = {
  id: "mock-model",
  name: "Mock Model",
  api: "openai-completions",
  provider: "p2a-custom",
  baseUrl: "http://127.0.0.1:9/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100000,
  maxTokens: 4096,
} as any;

interface FakeCompleteCapture {
  prompts: string[];
  models: Array<{ provider: string; model: string }>;
}

/** pi-ai 風格 usage；costTotal=null 代表 provider 沒回報 cost（未知成本）。 */
function fakeUsage(opts: {
  input?: number;
  output?: number;
  cacheRead?: number;
  costTotal?: number | null;
} = {}): Record<string, unknown> {
  const base = {
    input: opts.input ?? 3,
    output: opts.output ?? 2,
    cacheRead: opts.cacheRead ?? 1,
    cacheWrite: 0,
    totalTokens: (opts.input ?? 3) + (opts.output ?? 2) + (opts.cacheRead ?? 1),
  };
  if (opts.costTotal === null) return base;
  return {
    ...base,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: opts.costTotal ?? 0.031,
    },
  };
}

function fakeAssistant(
  content: unknown[],
  opts: { usage?: Record<string, unknown> | null; errorMessage?: string } = {},
): any {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "mock",
    model: "mock",
    ...(opts.usage !== undefined && opts.usage !== null ? { usage: opts.usage } : {}),
    stopReason: opts.errorMessage ? "error" : "stop",
    ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
    timestamp: Date.now(),
  };
}

function makeFakeComplete(
  capture: FakeCompleteCapture,
  text = '{"reply":"phase2a ok"}',
): CompleteFn {
  return (async (model: any, context: any) => {
    capture.prompts.push(String(context?.systemPrompt ?? ""));
    capture.models.push({ provider: String(model.provider), model: String(model.id) });
    return fakeAssistant([{ type: "text", text }], { usage: fakeUsage() });
  }) as CompleteFn;
}

function insertAsset(tenantDir: string, sha: string, campaignId = "camp-1"): number {
  const db = CatalogDb.open(tenantDir);
  try {
    const asset = db.insertAsset({
      sha256: sha,
      tenant_id: "demo-tenant",
      brand_id: "nordic-roast",
      campaign_id: campaignId,
      brief_id: null,
      file_path: "assets/p2a.png",
      media_type: "image/png",
      asset_type: "poster",
      aspect_ratio: "1:1",
      width: 512,
      height: 512,
      generator_adapter: "test",
      render_strategy: "solid_brand",
      status: "draft",
      license_type: "owned",
      commercial_cleared: false,
      vlm_tags_json: "[]",
      lineage_json: "{}",
      created_at: "2026-12-25T00:00:00.000Z",
    });
    return asset.id;
  } finally {
    db.close();
  }
}

/** campaign_state 需有 pipeline_id，gatherScopeFacts 才能解析 canonical stage facts。 */
function seedCampaign(
  tenantsRoot: string,
  campId: string,
  overrides?: Record<string, unknown>,
): string {
  const dir = path.join(tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", campId);
  fs.mkdirSync(path.join(dir, "drafts"), { recursive: true });
  const state: Record<string, unknown> = {
    schema_version: 1,
    campaign_id: campId,
    tenant_id: "demo-tenant",
    brand_id: "nordic-roast",
    mode: "pro",
    pipeline_id: "full-launch",
    created_at: "2026-12-21T00:00:00.000Z",
    updated_at: "2026-12-21T00:00:00.000Z",
    inputs_snapshot: [],
    seed_contracts: [],
    stages: {
      S3_COPY: {
        status: "waiting_gate",
        role: "copywriter",
        attempts: 1,
        revision_count: 0,
        input_hashes: {},
        output_hashes: {},
        output_paths: ["drafts/copy_main.md"],
        gate_history: [],
        revision_notes: [],
      },
    },
  };
  if (overrides) {
    state.project_config = {
      version: 2,
      workflow_id: "full-launch",
      workflow_mode: "pro",
      overrides,
      updated_at: "2026-12-21T00:00:00.000Z",
    };
  }
  fs.writeFileSync(path.join(dir, "campaign_state.json"), JSON.stringify(state, null, 2), "utf8");
  return dir;
}

/** Phase 1 pre-cutover：role bot 模型權威仍是 role profile；改權威後重跑 projection。 */
function setRoleModel(
  f: { registryDir: string; tenantsRoot: string; configPath: string },
  roleRef: string,
  binding: { provider: string; model: string; thinking?: string },
): void {
  writeTenantRoleOverride(f.tenantsRoot, "demo-tenant", roleRef, binding);
  const seed = runBotProjectionSeed({
    registryDir: f.registryDir,
    tenantsRoot: f.tenantsRoot,
    configPath: f.configPath,
  });
  expect(seed.verified, `projection seed for ${roleRef}`).toBe(true);
}

interface SetupOptions {
  /** 測試 app 的 flag 注入值；undefined 代表讀環境變數。 */
  flag?: boolean;
  /** null 代表不設定 assistant_model。 */
  assistantModel?: { provider: string; model: string } | null;
  withCredentials?: boolean;
}

const P2A_MODEL_IDS = ["m-ws", "m-chat", "m-vision", "m-exec", "m-review", "m-a2a"];

/** 寫入 temp config（可原地改 assistant_model 模擬舊權威漂移）。 */
function writeP2AConfig(
  configPath: string,
  assistantModel: { provider: string; model: string } | null,
): void {
  const lines = [
    "version: 1",
    "providers:",
    "  p2a-custom:",
    "    baseUrl: http://127.0.0.1:1/v1",
    "    custom_models:",
  ];
  for (const id of P2A_MODEL_IDS) {
    if (id === "m-vision") lines.push("      - id: m-vision", "        vision: true");
    else lines.push(`      - id: ${id}`);
  }
  if (assistantModel) {
    lines.push(
      "assistant_model:",
      `  provider: ${assistantModel.provider}`,
      `  model: ${assistantModel.model}`,
      "  thinking: off",
    );
  }
  fs.writeFileSync(configPath, `${lines.join("\n")}\n`, "utf8");
}

function setup(options: SetupOptions = {}) {
  const registryDir = makeTempRegistryCopy(cleanups);
  const tenants = makeTempTenants(cleanups);
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "mango-phase2a-config-"));
  cleanups.push(() => fs.rmSync(configDir, { recursive: true, force: true }));
  const configPath = path.join(configDir, "mkt.config.yaml");
  const assistantModel =
    options.assistantModel === undefined
      ? { provider: "p2a-custom", model: "m-ws" }
      : options.assistantModel;
  writeP2AConfig(configPath, assistantModel);

  let credentialsPath = path.join(tenants.tempRoot, "no-creds.yaml");
  if (options.withCredentials !== false) {
    credentialsPath = path.join(tenants.tempRoot, "credentials.yaml");
    fs.writeFileSync(
      credentialsPath,
      [
        "version: 1",
        "providers:",
        "  p2a-custom:",
        "    api_key: sk-phase2a-not-a-real-key",
        '    updated_at: "2026-12-25T00:00:00.000Z"',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
  }

  const tenantsRoot = tenants.tenantsRoot;
  const partial = { registryDir, tenantsRoot, configPath };
  // role 模型權威仍是 role profile（Phase 1 pre-cutover）：寫 tenant role override 後投影。
  setRoleModel(partial, "copywriter", { provider: "p2a-custom", model: "m-chat", thinking: "off" });
  setRoleModel(partial, "art-director", { provider: "p2a-custom", model: "m-vision", thinking: "off" });
  // 正式 registry 不再硬寫角色預設；測試需要一個未啟用 provider 的角色來驗 MODEL_DISABLED。
  setRoleModel(partial, "pm-product", { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "high" });
  const seed = runBotProjectionSeed({ registryDir, tenantsRoot, configPath });
  const tenantDir = path.join(tenantsRoot, "demo-tenant");
  seedCampaign(tenantsRoot, "camp-1");
  // 注意：orchestrator 保持 unconfigured；role:pm-product 保持原 anthropic binding（未啟用）。
  return { registryDir, tenants, tenantsRoot, tenantDir, configPath, credentialsPath, seed };
}

type SetupResult = ReturnType<typeof setup>;

function makeApp(
  f: SetupResult,
  options: { flag?: boolean; responder?: any } = {},
) {
  return createUiApp({
    tenantsRoot: f.tenantsRoot,
    registryDir: f.registryDir,
    configPath: f.configPath,
    credentialsPath: f.credentialsPath,
    providerCenterEnv: {},
    serveSpa: false,
    ...(options.flag !== undefined ? { botRouterEnabled: options.flag } : {}),
    ...(options.responder ? { harnessResponder: options.responder } : {}),
  });
}

function providerOptionsFor(f: SetupResult) {
  return {
    configPath: f.configPath,
    credentialsPath: f.credentialsPath,
    env: {} as Record<string, string | undefined>,
  };
}

async function getContext(
  app: ReturnType<typeof createUiApp>,
  query: Record<string, string>,
): Promise<{ status: number; body: any }> {
  const res = await app.request(`/api/harness/v2/context?${new URLSearchParams(query).toString()}`);
  return { status: res.status, body: await json(res) };
}

async function getBotContext(
  app: ReturnType<typeof createUiApp>,
  botId: string | null,
  query: Record<string, string>,
): Promise<{ status: number; body: any }> {
  const params = new URLSearchParams(query);
  if (botId !== null) params.set("botId", botId);
  const res = await app.request(`/api/harness/v2/bot/context?${params.toString()}`);
  return { status: res.status, body: await json(res) };
}

async function postChat(
  app: ReturnType<typeof createUiApp>,
  body: Record<string, unknown>,
): Promise<{ status: number; body: any }> {
  const res = await app.request("/api/harness/v2/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await json(res) };
}

async function postApply(
  app: ReturnType<typeof createUiApp>,
  body: Record<string, unknown>,
): Promise<{ status: number; body: any }> {
  const res = await app.request("/api/harness/v2/apply", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await json(res) };
}

async function getCapabilities(
  app: ReturnType<typeof createUiApp>,
  botId: string,
  query: Record<string, string>,
): Promise<{ status: number; body: any }> {
  const qs = new URLSearchParams(query).toString();
  const res = await app.request(
    `/api/bots/${encodeURIComponent(botId)}/capabilities?${qs}`,
  );
  return { status: res.status, body: await json(res) };
}

const COPY_SCOPE: Record<string, string> = {
  tenant: "demo-tenant",
  brand: "nordic-roast",
  page: "/verify",
  campaignId: "camp-1",
  stageId: "S3_COPY",
  mode: "intel",
};

const ART_SCOPE: Record<string, string> = {
  tenant: "demo-tenant",
  brand: "nordic-roast",
  page: "/verify",
  campaignId: "camp-1",
  stageId: "S4_CREATIVE",
  mode: "intel",
};

const COPY_CHAT_BASE = {
  scopeVersion: 2,
  tenant: "demo-tenant",
  brand: "nordic-roast",
  page: "/verify",
  campaignId: "camp-1",
  stageId: "S3_COPY",
  mode: "intel",
  message: "幫我把主標改精簡",
  history: [],
};

const ART_CHAT_BASE = {
  scopeVersion: 2,
  tenant: "demo-tenant",
  brand: "nordic-roast",
  page: "/verify",
  campaignId: "camp-1",
  stageId: "S4_CREATIVE",
  mode: "intel",
  message: "給我一版視覺方向",
  history: [],
};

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

describe("Phase 2A feature flag（MANGO_BOT_ROUTER）", () => {
  it("預設關閉；env=1 或 deps 注入才開啟", () => {
    expect(isBotRouterEnvEnabled({})).toBe(false);
    expect(isBotRouterEnvEnabled({ MANGO_BOT_ROUTER: "0" })).toBe(false);
    expect(isBotRouterEnvEnabled({ MANGO_BOT_ROUTER: "1" })).toBe(true);
    expect(isBotRouterEnabled({}, { MANGO_BOT_ROUTER: "1" })).toBe(true);
    expect(isBotRouterEnabled({ botRouterEnabled: false }, { MANGO_BOT_ROUTER: "1" })).toBe(false);
    expect(isBotRouterEnabled({ botRouterEnabled: true }, {})).toBe(true);
    expect(isBotRouterEnabled({}, {})).toBe(false);
  });

  it("env MANGO_BOT_ROUTER=1 可開啟 bot-aware context；未設定時回到舊路徑", async () => {
    const f = setup();
    process.env[BOT_ROUTER_ENV_FLAG] = "1";
    const appOn = makeApp(f);
    const on = await getContext(appOn, COPY_SCOPE);
    expect(on.status).toBe(200);
    expect(on.body.bot.id).toBe("workspace-assistant");

    delete process.env[BOT_ROUTER_ENV_FLAG];
    const appOff = makeApp(f);
    const off = await getContext(appOff, COPY_SCOPE);
    expect(off.status).toBe(200);
    expect(off.body.bot).toBeUndefined();
    expect(off.body.internal_scope_key).toBeUndefined();
    expect(off.body.resolved_route.fingerprint_domain).toBeUndefined();
  });
});

describe("Phase 2A flag off：舊行為與舊 DTO 完全保持", () => {
  it("context/chat 不使用 bot-aware 路徑：無 bot 欄位、fingerprint 舊 domain、responder 讀 assistant_model", async () => {
    const f = setup();
    const capture: FakeCompleteCapture = { prompts: [], models: [] };
    let readAssistantCalls = 0;
    const responder = createHarnessResponder({
      credentialsPath: f.credentialsPath,
      env: {},
      resolveModelImpl: (binding) => ({ ...MODEL_STUB, provider: binding.provider, id: binding.model }),
      readAssistantBindingImpl: () => {
        readAssistantCalls += 1;
        return { provider: "p2a-custom", model: "m-ws", thinking: "off" };
      },
      completeImpl: makeFakeComplete(capture),
    });
    const app = makeApp(f, { responder: responder.responder });
    const ctx = await getContext(app, COPY_SCOPE);
    expect(ctx.status).toBe(200);
    expect(ctx.body.scope.scopeVersion).toBe(2);
    expect(ctx.body.bot).toBeUndefined();
    expect(ctx.body.internal_scope_key).toBeUndefined();
    expect(ctx.body.resolved_route.fingerprint_domain).toBeUndefined();
    expect(ctx.body.resolved_route.bot_digests).toBeUndefined();
    // 舊路徑：assistant_model 來自全域設定檢視（provider/model 一致），不是 ResolvedBotModel。
    expect(ctx.body.snapshot.assistant_model.provider).toBe("p2a-custom");
    expect(ctx.body.snapshot.assistant_model.model).toBe("m-ws");
    expect(ctx.body.snapshot.assistant_model.bot_id).toBeUndefined();
    expect(ctx.body.responderMode).toBe("model");

    const chat = await postChat(app, {
      ...COPY_CHAT_BASE,
      sourceScope: ctx.body.scope,
      contextKey: ctx.body.contextKey,
    });
    expect(chat.status).toBe(200);
    expect(chat.body.bot).toBeUndefined();
    expect(readAssistantCalls).toBe(1);
    expect(capture.models[0]).toEqual({ provider: "p2a-custom", model: "m-ws" });
    // 舊路徑不寫 usage_ledger（Phase 2A 前行為）。
    expect(queryUsageRows(f.tenantDir)).toHaveLength(0);
  });

  it("flag off：新 bot-aware context 端點不存在（404）", async () => {
    const f = setup();
    const app = makeApp(f, { flag: false });
    const res = await app.request(
      `/api/harness/v2/bot/context?${new URLSearchParams({ ...COPY_SCOPE, botId: "role:copywriter" }).toString()}`,
    );
    expect(res.status).toBe(404);
    expect((await json(res)).code).toBe("BOT_ROUTER_DISABLED");
  });

  it("flag off：capabilities 維持 Phase 1 declared-only", async () => {
    const f = setup();
    const app = makeApp(f, { flag: false });
    const cap = await getCapabilities(app, "role:copywriter", {
      tenant: "demo-tenant",
      ...COPY_SCOPE,
    });
    expect(cap.status).toBe(200);
    expect(cap.body.source).toBe("declared");
    expect(cap.body.final_route).toBeNull();
    expect(cap.body.allowed_tools).toBeNull();
    expect(cap.body.allowed_proposal_kinds).toBeNull();
    expect(cap.body.models).toBeUndefined();
  });
});

describe("Phase 2A flag on：bot-aware context（explicit botId）", () => {
  it("兩個 role bot 各自的 chat 模型：snapshot／vision gate／route／fingerprint 用同一個 ResolvedBotModel", async () => {
    const f = setup();
    const app = makeApp(f, { flag: true });
    const copyModel = resolveBotModel({
      tenant: "demo-tenant",
      botId: "role:copywriter",
      purpose: "chat",
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      providerOptions: providerOptionsFor(f),
    });
    expect(copyModel.available).toBe(true);

    const copyCtx = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(copyCtx.status).toBe(200);
    const copyBody = copyCtx.body;
    expect(copyBody.scope.scopeVersion).toBe(2);
    expect(copyBody.scope.roleId).toBe("copywriter");
    expect(copyBody.scope.allowedProposalKinds).toEqual(["update_s4_copy"]);
    expect(copyBody.bot.id).toBe("role:copywriter");
    expect(copyBody.bot.kind).toBe("role");
    expect(copyBody.bot.role_ref).toBe("copywriter");
    expect(copyBody.bot.actor_class).toBe("role");
    expect(copyBody.internal_scope_key.startsWith("v3|")).toBe(true);
    expect(copyBody.internal_scope_key).toContain("bot:role:copywriter");
    if (!copyModel.available) throw new Error("unexpected");
    expect(copyBody.bot.effective_bot_digest).toBe(copyModel.model.effective_bot_digest);
    expect(copyBody.bot.resolved_model_digest.chat).toBe(copyModel.model.resolved_model_digest);
    expect(copyBody.snapshot.assistant_model.provider).toBe("p2a-custom");
    expect(copyBody.snapshot.assistant_model.model).toBe("m-chat");
    expect(copyBody.snapshot.assistant_model.bot_id).toBe("role:copywriter");
    expect(copyBody.snapshot.assistant_model.purpose).toBe("chat");
    expect(copyBody.snapshot.assistant_model.resolved_model_digest).toBe(
      copyModel.model.resolved_model_digest,
    );
    expect(copyBody.snapshot.assistant_model.vision_ready).toBe(false);
    expect(copyBody.resolved_route.fingerprint_domain).toBe("bot-harness-route-v1");
    expect(copyBody.resolved_route.bot_digests.id).toBe("role:copywriter");
    expect(copyBody.resolved_route.bot_digests.effective_bot_digest).toBe(
      copyModel.model.effective_bot_digest,
    );
    expect(copyBody.resolved_route.bot_digests.resolved_model_digest.chat).toBe(
      copyModel.model.resolved_model_digest,
    );
    expect(copyBody.resolved_route.bot_digests.profile_id).toBe("content-collab");
    expect(copyBody.resolved_route.bot_digests.capabilities_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(copyBody.resolved_route.bot_digests.role_execution_context_digest).toBe(
      copyBody.bot.role_execution_context_digest,
    );
    expect(copyBody.resolved_route.bot_digests.policy_digest).toBe(copyBody.bot.policy_digest);
    expect(copyBody.resolved_route.bot_digests.project_config_digest).toBe(
      copyBody.bot.project_config_digest,
    );

    // 第二個 bot（不同模型＋vision）
    const artModel = resolveBotModel({
      tenant: "demo-tenant",
      botId: "role:art-director",
      purpose: "chat",
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      providerOptions: providerOptionsFor(f),
    });
    if (!artModel.available) throw new Error("unexpected");
    const artCtx = await getBotContext(app, "role:art-director", ART_SCOPE);
    expect(artCtx.status).toBe(200);
    expect(artCtx.body.bot.id).toBe("role:art-director");
    expect(artCtx.body.bot.actor_class).toBe("role");
    expect(artCtx.body.snapshot.assistant_model.provider).toBe("p2a-custom");
    expect(artCtx.body.snapshot.assistant_model.model).toBe("m-vision");
    expect(artCtx.body.snapshot.assistant_model.vision_ready).toBe(true);
    expect(artCtx.body.snapshot.assistant_model.resolved_model_digest).toBe(
      artModel.model.resolved_model_digest,
    );
    expect(artCtx.body.bot.resolved_model_digest.chat).not.toBe(
      copyBody.bot.resolved_model_digest.chat,
    );
    expect(artCtx.body.resolved_route.fingerprint).not.toBe(copyBody.resolved_route.fingerprint);
    // 角色執行模型：同一個 role bot 的 execute 解析（不是 chat 模型偷換）。
    expect(artCtx.body.snapshot.role_execution_model.bot_id).toBe("role:art-director");
    expect(artCtx.body.snapshot.role_execution_model.model).toBe("m-vision");
  });

  it("vision gate：assets + art-director 缺 vision 的 chat 模型 → analyze_visual 被移除（bot_model_capability_guard）", async () => {
    const f = setup();
    const assetId = insertAsset(f.tenantDir, "a".repeat(64));
    const assetQuery = {
      tenant: "demo-tenant",
      page: "/assets",
      mode: "collab",
      assetId: String(assetId),
      writeTargetTenant: "demo-tenant",
      writeTargetBrand: "nordic-roast",
      writeTargetCampaignId: "camp-1",
    };
    const app = makeApp(f, { flag: true });
    const visionCtx = await getBotContext(app, "role:art-director", assetQuery);
    expect(visionCtx.status).toBe(200);
    expect(visionCtx.body.resolved_route.tools).toContain("analyze_visual");
    // final ⊆ Layer0 ∩ bot ∩ profile（image_generation 是否開啟由 brand Pi 底座決定）
    expect(visionCtx.body.resolved_route.proposal_kinds).toContain("update_asset_metadata");
    for (const kind of visionCtx.body.resolved_route.proposal_kinds) {
      expect(visionCtx.body.scope.allowedProposalKinds).toContain(kind);
    }

    // 同一個 art-director bot 換成沒有 vision 的 chat 模型 → 同一 ResolvedBotModel 觸發 vision gate。
    setRoleModel(f, "art-director", { provider: "p2a-custom", model: "m-chat", thinking: "off" });
    const noVision = await getBotContext(app, "role:art-director", assetQuery);
    expect(noVision.status).toBe(200);
    expect(noVision.body.snapshot.assistant_model.vision_ready).toBe(false);
    expect(noVision.body.resolved_route.tools).not.toContain("analyze_visual");
    expect(noVision.body.resolved_route.tools).toEqual(["inspect_asset", "compare_asset"]);
    expect(
      noVision.body.resolved_route.explain.some(
        (item: any) =>
          item.rule_id === "bot_model_capability_guard" && item.result === "vision_missing",
      ),
    ).toBe(true);
    const warningCodes = noVision.body.resolved_route.warnings.map((w: any) => w.code);
    expect(
      warningCodes.some(
        (code: string) =>
          code === "bot_model_capability_missing:vision" || code === "assistant_vision_unavailable",
      ),
    ).toBe(true);
  });

  it("bot 無條件規則即使 profile 漏列也出現在 explain（六條固定順序）", async () => {
    const f = setup();
    const app = makeApp(f, { flag: true });
    const ctx = await getBotContext(app, "role:copywriter", {
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/home",
      mode: "intel",
    });
    expect(ctx.status).toBe(200);
    const explainIds = ctx.body.resolved_route.explain
      .filter((item: any) => item.layer === "bot")
      .map((item: any) => item.rule_id);
    expect(explainIds).toEqual([...BOT_UNCONDITIONAL_RULE_IDS]);
    expect(ctx.body.resolved_route.bot_digests).toBeTruthy();
  });

  it("checker_readonly：reviewer bot 在 assets 頁不得取得 asset mutation（bot 無條件規則）", async () => {
    const f = setup();
    setRoleModel(f, "reviewers/vlm-visual-qa", {
      provider: "p2a-custom",
      model: "m-vision",
      thinking: "off",
    });
    const assetId = insertAsset(f.tenantDir, "b".repeat(64));
    const app = makeApp(f, { flag: true });
    const ctx = await getBotContext(app, "role:reviewers/vlm-visual-qa", {
      tenant: "demo-tenant",
      page: "/assets",
      mode: "collab",
      assetId: String(assetId),
      writeTargetTenant: "demo-tenant",
      writeTargetBrand: "nordic-roast",
      writeTargetCampaignId: "camp-1",
    });
    expect(ctx.status).toBe(200);
    expect(ctx.body.resolved_route.proposal_kinds).toEqual([]);
    expect(ctx.body.resolved_route.advisory_only).toBe(true);
    expect(ctx.body.scope.actorType).toBe("role");
  });
});

describe("Phase 2A flag on：legacy v2 映射固定 workspace-assistant", () => {
  it("無 botId 的 /api/harness/v2/context|chat → workspace-assistant 模型；legacy 能力矩陣不變", async () => {
    const f = setup();
    // flag off 對照組（舊能力矩陣）
    const offCtx = await getContext(makeApp(f, { flag: false }), COPY_SCOPE);
    expect(offCtx.status).toBe(200);

    const capture: FakeCompleteCapture = { prompts: [], models: [] };
    let readAssistantCalls = 0;
    const responder = createHarnessResponder({
      credentialsPath: f.credentialsPath,
      env: {},
      resolveModelImpl: (binding) => ({ ...MODEL_STUB, provider: binding.provider, id: binding.model }),
      readAssistantBindingImpl: () => {
        readAssistantCalls += 1;
        throw new Error("flag on 不應讀全域 assistant_model");
      },
      completeImpl: makeFakeComplete(capture),
    });
    const app = makeApp(f, { flag: true, responder: responder.responder });
    const ctx = await getContext(app, COPY_SCOPE);
    expect(ctx.status).toBe(200);
    expect(ctx.body.scope.scopeVersion).toBe(2);
    expect(ctx.body.bot.id).toBe("workspace-assistant");
    expect(ctx.body.bot.actor_class).toBe("legacy_workspace");
    // assistant = workspace-assistant 的 chat 模型（m-ws；與 copywriter m-chat 不同）
    expect(ctx.body.snapshot.assistant_model.provider).toBe("p2a-custom");
    expect(ctx.body.snapshot.assistant_model.model).toBe("m-ws");
    expect(ctx.body.snapshot.assistant_model.bot_id).toBe("workspace-assistant");
    // role execution = 依 scope role 解析 role:copywriter 的 execute（proposal §12.1）
    expect(ctx.body.snapshot.role_execution_model.bot_id).toBe("role:copywriter");
    expect(ctx.body.snapshot.role_execution_model.provider).toBe("p2a-custom");
    expect(ctx.body.snapshot.role_execution_model.model).toBe("m-chat");
    // H12：legacy_workspace 不因 workspace bot ceiling 或 profile 限制而改變能力矩陣。
    expect(ctx.body.scope.allowedProposalKinds).toEqual(offCtx.body.scope.allowedProposalKinds);
    expect(ctx.body.snapshot.allowed_proposal_kinds).toEqual(offCtx.body.snapshot.allowed_proposal_kinds);
    expect(ctx.body.snapshot.allowed_tools).toEqual(offCtx.body.snapshot.allowed_tools);
    expect(ctx.body.resolved_route.proposal_kinds).toEqual(offCtx.body.resolved_route.proposal_kinds);
    expect(ctx.body.resolved_route.fingerprint_domain).toBe("bot-harness-route-v1");
    expect(ctx.body.resolved_route.bot_digests.actor_class).toBe("legacy_workspace");
    // 新舊 fingerprint domain 不同（即使 scope 相同）
    expect(ctx.body.resolved_route.fingerprint).not.toBe(offCtx.body.resolved_route.fingerprint);

    const chat = await postChat(app, {
      ...COPY_CHAT_BASE,
      sourceScope: ctx.body.scope,
      contextKey: ctx.body.contextKey,
    });
    expect(chat.status).toBe(200);
    expect(chat.body.bot.id).toBe("workspace-assistant");
    expect(readAssistantCalls).toBe(0);
    expect(capture.models[0]).toEqual({ provider: "p2a-custom", model: "m-ws" });
    // prompt 顯示同一個 ResolvedBotModel
    expect(capture.prompts[0]).toContain("目前角色 Agent Bot：workspace-assistant");
    expect(capture.prompts[0]).toContain("p2a-custom/m-ws");
    expect(capture.prompts[0]).toContain(ctx.body.bot.resolved_model_digest.chat);

    // 舊 DTO 必填欄位仍存在
    expect(chat.body.scope.scopeVersion).toBe(2);
    expect(typeof chat.body.contextKey).toBe("string");
    expect(["model", "offline_rules"]).toContain(chat.body.responderMode);
    // usage 歸屬 workspace-assistant
    const rows = queryUsageRows(f.tenantDir);
    expect(rows).toHaveLength(1);
    expect(rows[0].bot_id).toBe("workspace-assistant");
    expect(rows[0].actor_type).toBe("bot");
    expect(rows[0].provider).toBe("p2a-custom");
    expect(rows[0].model).toBe("m-ws");
    expect(rows[0].resolved_model_digest).toBe(ctx.body.bot.resolved_model_digest.chat);
    expect(rows[0].effective_bot_digest).toBe(ctx.body.bot.effective_bot_digest);
    expect(rows[0].purpose).toBe("chat");
    expect(rows[0].estimated_usd).toBe(0.031);
    expect(rows[0].cost_unknown).toBe(0);
  });

  it("legacy 舊頁面 team/verify/campaign 仍可用（B7）；新 bot API 的 workspace-assistant 在同頁回 409（B8）", async () => {
    const f = setup();
    const app = makeApp(f, { flag: true });
    const legacyTeam = await getContext(app, {
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/team",
      roleIntent: "copywriter",
      mode: "collab",
    });
    expect(legacyTeam.status).toBe(200);
    expect(legacyTeam.body.bot.id).toBe("workspace-assistant");

    const explicitTeam = await getBotContext(app, "workspace-assistant", {
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/team",
      roleIntent: "copywriter",
      mode: "collab",
    });
    expect(explicitTeam.status).toBe(409);
    expect(explicitTeam.body.code).toBe("BOT_ROLE_SCOPE_MISMATCH");

    const explicitVerify = await getBotContext(app, "workspace-assistant", COPY_SCOPE);
    expect(explicitVerify.status).toBe(409);
    expect(explicitVerify.body.code).toBe("BOT_ROLE_SCOPE_MISMATCH");
  });
});

describe("Phase 2A flag on：bot-aware chat（explicit botId）與 usage 歸屬", () => {
  it("兩 bot 的 chat：prompt／resolver／route／usage 都是同一個 ResolvedBotModel，且不讀 assistant_model", async () => {
    const f = setup();
    const capture: FakeCompleteCapture = { prompts: [], models: [] };
    let readAssistantCalls = 0;
    const responder = createHarnessResponder({
      credentialsPath: f.credentialsPath,
      env: {},
      resolveModelImpl: (binding) => ({ ...MODEL_STUB, provider: binding.provider, id: binding.model }),
      readAssistantBindingImpl: () => {
        readAssistantCalls += 1;
        throw new Error("flag on 不應讀全域 assistant_model");
      },
      completeImpl: makeFakeComplete(capture),
    });
    const app = makeApp(f, { flag: true, responder: responder.responder });

    const copyCtx = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(copyCtx.status).toBe(200);
    const copyChat = await postChat(app, {
      ...COPY_CHAT_BASE,
      botId: "role:copywriter",
      sourceScope: copyCtx.body.scope,
      contextKey: copyCtx.body.contextKey,
    });
    expect(copyChat.status).toBe(200);
    expect(copyChat.body.ok).toBe(true);
    expect(copyChat.body.bot.id).toBe("role:copywriter");
    expect(copyChat.body.internal_scope_key).toBe(copyCtx.body.internal_scope_key);
    expect(copyChat.body.usage_recorded).toBe(true);
    expect(readAssistantCalls).toBe(0);
    expect(capture.models[0]).toEqual({ provider: "p2a-custom", model: "m-chat" });
    expect(capture.prompts[0]).toContain("目前角色 Agent Bot：role:copywriter");
    expect(capture.prompts[0]).toContain("p2a-custom/m-chat");
    expect(capture.prompts[0]).toContain(copyCtx.body.bot.resolved_model_digest.chat);

    const artCtx = await getBotContext(app, "role:art-director", ART_SCOPE);
    expect(artCtx.status).toBe(200);
    const artChat = await postChat(app, {
      ...ART_CHAT_BASE,
      botId: "role:art-director",
      sourceScope: artCtx.body.scope,
      contextKey: artCtx.body.contextKey,
    });
    expect(artChat.status).toBe(200);
    expect(artChat.body.bot.id).toBe("role:art-director");
    expect(capture.models[1]).toEqual({ provider: "p2a-custom", model: "m-vision" });
    expect(capture.prompts[1]).toContain("目前角色 Agent Bot：role:art-director");
    expect(capture.prompts[1]).toContain("p2a-custom/m-vision");
    expect(capture.prompts[1]).toContain(artCtx.body.bot.resolved_model_digest.chat);

    const rows = queryUsageRows(f.tenantDir);
    expect(rows).toHaveLength(2);
    expect(rows[0].bot_id).toBe("role:copywriter");
    expect(rows[0].model).toBe("m-chat");
    expect(rows[0].resolved_model_digest).toBe(copyCtx.body.bot.resolved_model_digest.chat);
    expect(rows[0].effective_bot_digest).toBe(copyCtx.body.bot.effective_bot_digest);
    expect(rows[0].role_id).toBe("copywriter");
    expect(rows[0].actor_type).toBe("bot");
    expect(rows[0].actor_id).toBe("role:copywriter");
    expect(rows[0].purpose).toBe("chat");
    expect(rows[0].model_source).toBe("bot_primary");
    expect(rows[0].input_tokens).toBe(3);
    expect(rows[0].cached_tokens).toBe(1);
    expect(rows[0].output_tokens).toBe(2);
    expect(rows[0].estimated_usd).toBe(0.031);
    expect(rows[0].cost_unknown).toBe(0);
    expect(rows[0].role_execution_context_digest).toBe(copyCtx.body.bot.role_execution_context_digest);
    expect(rows[0].policy_digest).toBe(copyCtx.body.bot.policy_digest);
    expect(rows[1].bot_id).toBe("role:art-director");
    expect(rows[1].model).toBe("m-vision");
    expect(rows[1].resolved_model_digest).toBe(artCtx.body.bot.resolved_model_digest.chat);
    expect(rows[1].role_id).toBe("art-director");
  });

  it("chat 提案綁定 bot-aware route fingerprint；apply 帶 botId 成功，不帶 botId（legacy route）→ ROUTE_STALE", async () => {
    const f = setup();
    const draftDir = path.join(f.tenantDir, "campaigns", "nordic-roast", "camp-1", "drafts");
    fs.mkdirSync(draftDir, { recursive: true });
    const draftPath = path.join(draftDir, "copy_main.md");
    const original = "# 原始\n\n北歐淺焙。\n";
    fs.writeFileSync(draftPath, original, "utf8");
    const expectedSha = crypto.createHash("sha256").update(original, "utf8").digest("hex");
    const responder = async () => ({
      reply: "已提案",
      proposal: {
        kind: "update_s4_copy",
        title: "更新文案草稿",
        description: "phase2a",
        payload: {
          path: "drafts/copy_main.md",
          content: "新的安全文案 https://nordic-roast.example/box",
          expected_sha256: expectedSha,
        },
      },
    });
    const app = makeApp(f, { flag: true, responder });
    const ctx = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(ctx.status).toBe(200);
    const chat = await postChat(app, {
      ...COPY_CHAT_BASE,
      botId: "role:copywriter",
      sourceScope: ctx.body.scope,
      contextKey: ctx.body.contextKey,
    });
    expect(chat.status).toBe(200);
    expect(chat.body.proposal.routeFingerprint).toBe(ctx.body.resolved_route.fingerprint);
    expect(chat.body.usage_recorded).toBe(true);
    const applyBase = {
      ...COPY_CHAT_BASE,
      message: undefined,
      sourceScope: ctx.body.scope,
      contextKey: ctx.body.contextKey,
      proposalId: chat.body.proposal.proposalId,
      target: chat.body.proposal.target,
    };
    // 同一提案用 legacy workspace-assistant route 套用 → fingerprint 不同（domain/bot 不同）→ stale
    const legacyApply = await postApply(app, applyBase);
    expect(legacyApply.status).toBe(409);
    expect(legacyApply.body.code).toBe("ROUTE_STALE");
    // durable 提案必須先確認；帶 botId 的 bot-aware legacy apply 才可套用
    const confirmRes = await app.request(
      `/api/bots/${encodeURIComponent("role:copywriter")}/proposals/${encodeURIComponent(chat.body.proposal.proposalId)}/confirm`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
      },
    );
    expect(confirmRes.status).toBe(200);
    const applied = await postApply(app, {
      ...applyBase,
      botId: "role:copywriter",
      operator: "owner-1",
    });
    expect(applied.status).toBe(200);
    expect(applied.body.applied).toBe(true);
    expect(fs.readFileSync(draftPath, "utf8")).toBe("新的安全文案 https://nordic-roast.example/box");
  });

  it("flag on + 金鑰未就緒：chat 降級 offline_rules、不呼叫 responder、零 provider", async () => {
    const f = setup({ withCredentials: false });
    let responderCalls = 0;
    const app = makeApp(f, {
      flag: true,
      responder: async () => {
        responderCalls += 1;
        return { reply: "should not run" };
      },
    });
    const ctx = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(ctx.status).toBe(200);
    expect(ctx.body.snapshot.assistant_model.credential_ready).toBe(false);
    expect(ctx.body.responderMode).toBe("offline_rules");
    const chat = await postChat(app, {
      ...COPY_CHAT_BASE,
      botId: "role:copywriter",
      sourceScope: ctx.body.scope,
      contextKey: ctx.body.contextKey,
    });
    expect(chat.status).toBe(200);
    expect(chat.body.responderMode).toBe("offline_rules");
    expect(responderCalls).toBe(0);
    expect(queryUsageRows(f.tenantDir)).toHaveLength(0);
  });
});

describe("Phase 2A flag on：缺 botId／未知 bot／不一致／模型不可用 → fail closed 零 provider", () => {
  it("新 bot-aware context 缺 botId 或空 botId → 400 INVALID_BOT_ID", async () => {
    const f = setup();
    let responderCalls = 0;
    const app = makeApp(f, {
      flag: true,
      responder: async () => {
        responderCalls += 1;
        return { reply: "no" };
      },
    });
    const missing = await getBotContext(app, null, COPY_SCOPE);
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe("INVALID_BOT_ID");
    const empty = await getBotContext(app, "", COPY_SCOPE);
    expect(empty.status).toBe(400);
    expect(empty.body.code).toBe("INVALID_BOT_ID");
    // 舊 context 端點「明確帶空 botId」也不猜測
    const explicitEmpty = await getContext(app, { ...COPY_SCOPE, botId: "" });
    expect(explicitEmpty.status).toBe(400);
    expect(explicitEmpty.body.code).toBe("INVALID_BOT_ID");
    // 畸形 bot id
    const malformed = await getBotContext(app, "role:../../etc", COPY_SCOPE);
    expect(malformed.status).toBe(400);
    expect(malformed.body.code).toBe("INVALID_BOT_ID");
    // 新 bot API 路徑缺／畸形 botId → 400
    const badBotPath = await getCapabilities(app, "not-a-bot", { tenant: "demo-tenant", page: "/home" });
    expect(badBotPath.status).toBe(400);
    expect(badBotPath.body.code).toBe("INVALID_BOT_ID");
    expect(responderCalls).toBe(0);
  });

  it("未知 bot → 404 BOT_NOT_FOUND；未知 bot chat → 404 零 responder", async () => {
    const f = setup();
    let responderCalls = 0;
    const app = makeApp(f, {
      flag: true,
      responder: async () => {
        responderCalls += 1;
        return { reply: "no" };
      },
    });
    const ctx = await getBotContext(app, "role:ghost", COPY_SCOPE);
    expect(ctx.status).toBe(404);
    expect(ctx.body.code).toBe("BOT_NOT_FOUND");
    const chat = await postChat(app, {
      ...COPY_CHAT_BASE,
      botId: "role:ghost",
      sourceScope: { scopeKey: "any" },
    });
    expect(chat.status).toBe(404);
    expect(chat.body.code).toBe("BOT_NOT_FOUND");
    expect(responderCalls).toBe(0);
  });

  it("bot／role 不一致 → 409 BOT_ROLE_SCOPE_MISMATCH（client roleIntent、stage role、singleton 越界）", async () => {
    const f = setup();
    let responderCalls = 0;
    const app = makeApp(f, {
      flag: true,
      responder: async () => {
        responderCalls += 1;
        return { reply: "no" };
      },
    });
    // client roleIntent 與 bot canonical role 不同
    const wrongIntent = await getBotContext(app, "role:copywriter", {
      ...COPY_SCOPE,
      roleIntent: "strategist",
    });
    expect(wrongIntent.status).toBe(409);
    expect(wrongIntent.body.code).toBe("BOT_ROLE_SCOPE_MISMATCH");
    // stage role（S4_CREATIVE=art-director）與 copywriter bot 不同
    const wrongStage = await getBotContext(app, "role:copywriter", ART_SCOPE);
    expect(wrongStage.status).toBe(409);
    expect(wrongStage.body.code).toBe("BOT_ROLE_SCOPE_MISMATCH");
    // chat 同規則
    const chatMismatch = await postChat(app, {
      ...COPY_CHAT_BASE,
      roleIntent: "strategist",
      botId: "role:copywriter",
      sourceScope: { scopeKey: "any" },
    });
    expect(chatMismatch.status).toBe(409);
    expect(chatMismatch.body.code).toBe("BOT_ROLE_SCOPE_MISMATCH");
    // singleton 不可帶 roleIntent
    const singletonRole = await getBotContext(app, "workspace-assistant", {
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/home",
      roleIntent: "copywriter",
      mode: "intel",
    });
    expect(singletonRole.status).toBe(409);
    expect(singletonRole.body.code).toBe("BOT_ROLE_SCOPE_MISMATCH");
    expect(responderCalls).toBe(0);
  });

  it("bot 缺模型（orchestrator unconfigured）／模型停用（未啟用 provider）→ 409 零 provider", async () => {
    const f = setup();
    let responderCalls = 0;
    const app = makeApp(f, {
      flag: true,
      responder: async () => {
        responderCalls += 1;
        return { reply: "no" };
      },
    });
    const orchestrator = await getBotContext(app, "orchestrator", {
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/home",
      mode: "intel",
    });
    expect(orchestrator.status).toBe(409);
    expect(orchestrator.body.code).toBe("BOT_MODEL_NOT_CONFIGURED");

    const orchestratorChat = await postChat(app, {
      scopeVersion: 2,
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/home",
      mode: "intel",
      message: "hi",
      history: [],
      botId: "orchestrator",
      sourceScope: { scopeKey: "any" },
    });
    expect(orchestratorChat.status).toBe(409);
    expect(orchestratorChat.body.code).toBe("BOT_MODEL_NOT_CONFIGURED");

    // role:pm-product 的 projection 是未啟用的 anthropic 模型 → MODEL_DISABLED（不 fallback）
    const disabled = await getBotContext(app, "role:pm-product", {
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/verify",
      campaignId: "camp-1",
      stageId: "S1B_PM_PRODUCT",
      mode: "intel",
    });
    expect(disabled.status).toBe(409);
    expect(disabled.body.code).toBe("MODEL_DISABLED");
    expect(responderCalls).toBe(0);
  });

  it("workspace-assistant 無 assistant_model（flag on legacy）→ 409 BOT_MODEL_NOT_CONFIGURED、零 provider", async () => {
    const f = setup({ assistantModel: null });
    let responderCalls = 0;
    const app = makeApp(f, {
      flag: true,
      responder: async () => {
        responderCalls += 1;
        return { reply: "no" };
      },
    });
    const ctx = await getContext(app, COPY_SCOPE);
    expect(ctx.status).toBe(409);
    expect(ctx.body.code).toBe("BOT_MODEL_NOT_CONFIGURED");
    const chat = await postChat(app, { ...COPY_CHAT_BASE, sourceScope: { scopeKey: "any" } });
    expect(chat.status).toBe(409);
    expect(chat.body.code).toBe("BOT_MODEL_NOT_CONFIGURED");
    expect(responderCalls).toBe(0);
  });

  it("bot disabled → 409 BOT_UNAVAILABLE，零 provider", async () => {
    const f = setup();
    setRoleModel(f, "strategist", { provider: "p2a-custom", model: "m-chat", thinking: "off" });
    writeTenantBotOverride(f.tenantsRoot, "demo-tenant", "role:strategist", [
      "status: disabled",
      "model_binding:",
      "  provider: p2a-custom",
      "  model: m-chat",
      "  thinking: off",
    ]);
    let responderCalls = 0;
    const app = makeApp(f, {
      flag: true,
      responder: async () => {
        responderCalls += 1;
        return { reply: "no" };
      },
    });
    const ctx = await getBotContext(app, "role:strategist", {
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/verify",
      campaignId: "camp-1",
      stageId: "S2_STRATEGY",
      mode: "intel",
    });
    expect(ctx.status).toBe(409);
    expect(ctx.body.code).toBe("BOT_UNAVAILABLE");
    expect(responderCalls).toBe(0);
  });
});

describe("Phase 2A flag on：route fingerprint 與 digests（domain 分離）", () => {
  it("fingerprint 含 bot id／effective_bot_digest／resolved_model_digest／project_config_digest／role context／policy／capabilities；改模型才改變", async () => {
    const f = setup();
    const app = makeApp(f, { flag: true });
    const first = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(first.status).toBe(200);
    const d1 = first.body.resolved_route.bot_digests;
    expect(d1.id).toBe("role:copywriter");
    expect(d1.effective_bot_digest).toBe(first.body.bot.effective_bot_digest);
    expect(d1.resolved_model_digest.chat).toBe(first.body.bot.resolved_model_digest.chat);
    expect(d1.resolved_model_digest.execute).toBe(first.body.bot.resolved_model_digest.execute);
    expect(d1.resolved_model_digest.review).toBe(first.body.bot.resolved_model_digest.review);
    expect(d1.resolved_model_digest.a2a_summary).toBe(first.body.bot.resolved_model_digest.a2a_summary);
    expect(d1.project_config_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(d1.role_execution_context_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(d1.policy_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(d1.capabilities_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(first.body.resolved_route.fingerprint_domain).toBe("bot-harness-route-v1");

    // description-only 改變：effective_bot_digest／resolved_model_digest／fingerprint 不變
    writeTenantBotOverride(f.tenantsRoot, "demo-tenant", "role:copywriter", [
      'description: "只有描述改變"',
      "model_binding:",
      "  provider: p2a-custom",
      "  model: m-chat",
      "  thinking: off",
    ]);
    const second = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(second.status).toBe(200);
    expect(second.body.bot.effective_bot_digest).toBe(first.body.bot.effective_bot_digest);
    expect(second.body.bot.resolved_model_digest.chat).toBe(first.body.bot.resolved_model_digest.chat);
    expect(second.body.resolved_route.fingerprint).toBe(first.body.resolved_route.fingerprint);

    // 換模型（舊權威 role profile 改 + 重投影）：digest 與 fingerprint 都改變
    setRoleModel(f, "copywriter", { provider: "p2a-custom", model: "m-exec", thinking: "off" });
    const third = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(third.status).toBe(200);
    expect(third.body.resolved_route.bot_digests.resolved_model_digest.chat).not.toBe(
      d1.resolved_model_digest.chat,
    );
    expect(third.body.resolved_route.fingerprint).not.toBe(first.body.resolved_route.fingerprint);
    expect(third.body.snapshot.assistant_model.model).toBe("m-exec");
  });

  it("專案 stage_models 覆寫進入 execute resolved_model_digest／role_execution_model（同 bot 不同模型）", async () => {
    const f = setup();
    seedCampaign(f.tenantsRoot, "camp-override", {
      stage_models: {
        S3_COPY: { provider: "p2a-custom", model: "m-exec", thinking: "off" },
      },
    });
    const app = makeApp(f, { flag: true });
    const base = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(base.status).toBe(200);
    const overridden = await getBotContext(app, "role:copywriter", {
      ...COPY_SCOPE,
      campaignId: "camp-override",
    });
    expect(overridden.status).toBe(200);
    // chat 不受專案覆寫影響（A8）
    expect(overridden.body.snapshot.assistant_model.model).toBe("m-chat");
    expect(overridden.body.resolved_route.bot_digests.resolved_model_digest.chat).toBe(
      base.body.resolved_route.bot_digests.resolved_model_digest.chat,
    );
    // execute 解析吃專案 stage_models 覆寫
    expect(overridden.body.snapshot.role_execution_model.model).toBe("m-exec");
    expect(overridden.body.snapshot.role_execution_model.model_source).toBe("project_stage_model");
    expect(overridden.body.resolved_route.bot_digests.resolved_model_digest.execute).not.toBe(
      base.body.resolved_route.bot_digests.resolved_model_digest.execute,
    );
    expect(overridden.body.resolved_route.fingerprint).not.toBe(base.body.resolved_route.fingerprint);
  });

  it("profile ⊆ bot.profiles：bot profiles 收窄後 auto 選序改變，pin 被拒（不 fallback、不聯集）", async () => {
    const f = setup();
    const app = makeApp(f, { flag: true });
    const before = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(before.status).toBe(200);
    expect(before.body.resolved_route.profile_id).toBe("content-collab");

    writeTenantBotOverride(f.tenantsRoot, "demo-tenant", "role:copywriter", [
      "model_binding:",
      "  provider: p2a-custom",
      "  model: m-chat",
      "  thinking: off",
      "profiles:",
      "  - general-advisory",
    ]);
    const pinned = await getBotContext(app, "role:copywriter", {
      ...COPY_SCOPE,
      harnessProfileId: "content-collab",
    });
    expect(pinned.status).toBe(400);
    expect(pinned.body.code).toBe("PROFILE_NOT_ALLOWED");

    const auto = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(auto.status).toBe(200);
    expect(auto.body.resolved_route.profile_id).toBe("general-advisory");
    expect(auto.body.resolved_route.proposal_kinds).toEqual([]);
    expect(auto.body.resolved_route.advisory_only).toBe(true);
  });

  it("route fingerprint domain 與舊 v2 DTO scopeVersion 分開版本化（scopeVersion 仍為 2）", async () => {
    const f = setup();
    const app = makeApp(f, { flag: true });
    const ctx = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(ctx.status).toBe(200);
    expect(ctx.body.scope.scopeVersion).toBe(2);
    expect(ctx.body.resolved_route.fingerprint_domain).toBe("bot-harness-route-v1");
    expect(ctx.body.internal_scope_key.startsWith("v3|")).toBe(true);
    expect(ctx.body.internal_scope_key).not.toBe(ctx.body.scope.scopeKey);
  });
});

describe("Phase 2A flag on：GET /api/bots/:botId/capabilities final route", () => {
  it("flag on 回 final route（source=final_route），非只 declared；flag off 仍 declared-only", async () => {
    const f = setup();
    const onApp = makeApp(f, { flag: true });
    const offApp = makeApp(f, { flag: false });
    const query = { tenant: "demo-tenant", ...COPY_SCOPE };
    const off = await getCapabilities(offApp, "role:copywriter", query);
    expect(off.status).toBe(200);
    expect(off.body.source).toBe("declared");

    const on = await getCapabilities(onApp, "role:copywriter", query);
    expect(on.status).toBe(200);
    expect(on.body.source).toBe("final_route");
    expect(on.body.available).toBe(true);
    expect(on.body.bot.id).toBe("role:copywriter");
    expect(on.body.final_route.fingerprint_domain).toBe("bot-harness-route-v1");
    expect(on.body.allowed_proposal_kinds).toEqual(["update_s4_copy"]);
    expect(on.body.declared_proposal_kinds.length).toBeGreaterThan(on.body.allowed_proposal_kinds.length);
    expect(on.body.advisory_only).toBe(false);
    expect(on.body.models.chat.available).toBe(true);
    expect(on.body.models.chat.model.model).toBe("m-chat");
    expect(on.body.scope.role_id).toBe("copywriter");
    expect(on.body.scope.page).toBe("verify");
    expect(on.body.bot.id).toBe("role:copywriter");
  });

  it("final ⊆ declared ∩ bot ∩ profile ∩ Layer2：缺 vision 時 analyze_visual 被移除", async () => {
    const f = setup();
    setRoleModel(f, "art-director", { provider: "p2a-custom", model: "m-chat", thinking: "off" });
    const assetId = insertAsset(f.tenantDir, "c".repeat(64));
    const app = makeApp(f, { flag: true });
    const cap = await getCapabilities(app, "role:art-director", {
      tenant: "demo-tenant",
      page: "/assets",
      mode: "collab",
      assetId: String(assetId),
      writeTargetTenant: "demo-tenant",
      writeTargetBrand: "nordic-roast",
      writeTargetCampaignId: "camp-1",
    });
    expect(cap.status).toBe(200);
    expect(cap.body.source).toBe("final_route");
    expect(cap.body.declared_tools).toContain("analyze_visual");
    expect(cap.body.allowed_tools).toEqual(["inspect_asset", "compare_asset"]);
    for (const tool of cap.body.allowed_tools) {
      expect(cap.body.declared_tools).toContain(tool);
    }
    for (const kind of cap.body.allowed_proposal_kinds) {
      expect(cap.body.declared_proposal_kinds).toContain(kind);
    }
  });

  it("capabilities flag on：orchestrator 無 mutation、無模型時 final route 誠實回報", async () => {
    const f = setup();
    const app = makeApp(f, { flag: true });
    const cap = await getCapabilities(app, "orchestrator", {
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/setup",
      mode: "intel",
    });
    expect(cap.status).toBe(200);
    expect(cap.body.source).toBe("final_route");
    expect(cap.body.available).toBe(true);
    expect(cap.body.allowed_proposal_kinds).toEqual([]);
    expect(cap.body.advisory_only).toBe(true);
    expect(cap.body.models.chat.available).toBe(false);
    expect(cap.body.models.chat.reason_code).toBe("BOT_MODEL_NOT_CONFIGURED");
    expect(cap.body.final_route.explain.some((item: any) => item.rule_id === "orchestrator_no_mutation")).toBe(true);
  });

  it("capabilities flag on：缺 page → 400；未知 bot → 404", async () => {
    const f = setup();
    const app = makeApp(f, { flag: true });
    const noPage = await getCapabilities(app, "role:copywriter", { tenant: "demo-tenant" });
    expect(noPage.status).toBe(400);
    expect(noPage.body.code).toBe("INVALID_PARAM");
    const unknown = await getCapabilities(app, "role:ghost", {
      tenant: "demo-tenant",
      page: "/home",
      brand: "nordic-roast",
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe("BOT_NOT_FOUND");
  });
});

describe("Phase 2A K1：capabilities final route 剩餘情境（無 vision／無 writeTarget／專案覆寫）", () => {
  it("無 vision：capabilities 警告與 allowed_tools 收斂一致；有 vision 時 analyze_visual 保留", async () => {
    const f = setup();
    const app = makeApp(f, { flag: true });
    const assetId = insertAsset(f.tenantDir, "d".repeat(64));
    const assetsQuery = {
      tenant: "demo-tenant",
      page: "/assets",
      mode: "collab",
      assetId: String(assetId),
      writeTargetTenant: "demo-tenant",
      writeTargetBrand: "nordic-roast",
      writeTargetCampaignId: "camp-1",
    };
    const vision = await getCapabilities(app, "role:art-director", assetsQuery);
    expect(vision.status).toBe(200);
    expect(vision.body.models.chat.model.capabilities).toContain("vision");
    expect(vision.body.allowed_tools).toContain("analyze_visual");
    expect(
      vision.body.final_route.warnings.filter((warning: any) => /vision/.test(warning.code)),
    ).toEqual([]);

    setRoleModel(f, "art-director", { provider: "p2a-custom", model: "m-chat", thinking: "off" });
    const noVision = await getCapabilities(app, "role:art-director", assetsQuery);
    expect(noVision.status).toBe(200);
    expect(noVision.body.models.chat.model.capabilities).not.toContain("vision");
    expect(noVision.body.allowed_tools).toEqual(["inspect_asset", "compare_asset"]);
    expect(
      noVision.body.final_route.warnings.some((warning: any) => /vision/.test(warning.code)),
    ).toBe(true);
    expect(noVision.body.warnings.join(" ")).toContain("沒有 vision 能力");
    expect(
      noVision.body.final_route.denied.some(
        (item: any) =>
          item.capability === "analyze_visual" &&
          (item.reason === "bot_model_capability_missing:vision" ||
            item.reason === "assistant_vision_unavailable"),
      ),
    ).toBe(true);
  });

  it("無 writeTarget：assets 唯讀（allowed_proposal_kinds=[]、advisory_only=true）；帶 writeTarget 才開放 asset mutation", async () => {
    const f = setup();
    const app = makeApp(f, { flag: true });
    const assetId = insertAsset(f.tenantDir, "e".repeat(64));
    const base = {
      tenant: "demo-tenant",
      page: "/assets",
      mode: "collab",
      assetId: String(assetId),
    };
    const noWriteTarget = await getCapabilities(app, "role:art-director", base);
    expect(noWriteTarget.status).toBe(200);
    expect(noWriteTarget.body.final_route.write_target).toBeUndefined();
    expect(noWriteTarget.body.allowed_proposal_kinds).toEqual([]);
    expect(noWriteTarget.body.advisory_only).toBe(true);
    // 素材與 vision 工具仍可用（唯讀），只少了 mutation 授權。
    expect(noWriteTarget.body.allowed_tools).toContain("analyze_visual");

    const withWriteTarget = await getCapabilities(app, "role:art-director", {
      ...base,
      writeTargetTenant: "demo-tenant",
      writeTargetBrand: "nordic-roast",
      writeTargetCampaignId: "camp-1",
    });
    expect(withWriteTarget.status).toBe(200);
    expect(withWriteTarget.body.final_route.write_target).toEqual({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-1",
    });
    expect(withWriteTarget.body.advisory_only).toBe(false);
    expect(withWriteTarget.body.allowed_proposal_kinds.length).toBeGreaterThan(0);
    for (const kind of withWriteTarget.body.allowed_proposal_kinds) {
      expect(HARNESS_ASSET_PROPOSAL_KINDS).toContain(kind);
    }
  });

  it("專案覆寫：capabilities models 的 execute／review 來源吃專案，chat 不受影響", async () => {
    const f = setup();
    seedCampaign(f.tenantsRoot, "camp-override", {
      role_bindings: {
        copywriter: { provider: "p2a-custom", model: "m-review", thinking: "low" },
      },
      stage_models: {
        S3_COPY: { provider: "p2a-custom", model: "m-exec", thinking: "off" },
      },
      checker_stage_models: {
        S3_COPY: { provider: "p2a-custom", model: "m-a2a", thinking: "high" },
      },
    });
    const app = makeApp(f, { flag: true });
    const base = await getCapabilities(app, "role:copywriter", {
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/verify",
      campaignId: "camp-1",
      stageId: "S3_COPY",
      mode: "intel",
    });
    const overridden = await getCapabilities(app, "role:copywriter", {
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/verify",
      campaignId: "camp-override",
      stageId: "S3_COPY",
      mode: "intel",
    });
    expect(base.status).toBe(200);
    expect(overridden.status).toBe(200);
    // chat 永遠不吃專案覆寫
    expect(base.body.models.chat.model.model).toBe("m-chat");
    expect(overridden.body.models.chat.model.model).toBe("m-chat");
    expect(base.body.models.execute.model.model_source).toBe("bot_primary");
    expect(overridden.body.models.execute.model.model).toBe("m-exec");
    expect(overridden.body.models.execute.model.model_source).toBe("project_stage_model");
    expect(overridden.body.models.review.model.model).toBe("m-a2a");
    expect(overridden.body.models.review.model.model_source).toBe("project_stage_model");

    // 無 stage 時 execute 走 role_bindings → project_role_binding；chat 仍是 bot 設定。
    const home = await getCapabilities(app, "role:copywriter", {
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/",
      campaignId: "camp-override",
    });
    expect(home.status).toBe(200);
    expect(home.body.models.execute.model.model).toBe("m-review");
    expect(home.body.models.execute.model.model_source).toBe("project_role_binding");
    expect(home.body.models.chat.model.model).toBe("m-chat");
    expect(home.body.models.chat.model.model_source).toBe("bot_primary");
  });
});

describe("Phase 2A：flag 回滾與 Phase 1 bot chat 契約不退化", () => {
  it("flag on → flag off（回滾）：同一 tenant/config 的舊路徑照常運作，不寫新 usage", async () => {
    const f = setup();
    const capture: FakeCompleteCapture = { prompts: [], models: [] };
    const responder = createHarnessResponder({
      credentialsPath: f.credentialsPath,
      env: {},
      resolveModelImpl: (binding) => ({ ...MODEL_STUB, provider: binding.provider, id: binding.model }),
      completeImpl: makeFakeComplete(capture),
    });
    const onApp = makeApp(f, { flag: true, responder: responder.responder });
    const onCtx = await getBotContext(onApp, "role:copywriter", COPY_SCOPE);
    expect(onCtx.status).toBe(200);
    const onChat = await postChat(onApp, {
      ...COPY_CHAT_BASE,
      botId: "role:copywriter",
      sourceScope: onCtx.body.scope,
      contextKey: onCtx.body.contextKey,
    });
    expect(onChat.status).toBe(200);
    expect(onChat.body.usage_recorded).toBe(true);
    expect(queryUsageRows(f.tenantDir)).toHaveLength(1);

    const offApp = makeApp(f, { flag: false, responder: responder.responder });
    const offCtx = await getContext(offApp, COPY_SCOPE);
    expect(offCtx.status).toBe(200);
    expect(offCtx.body.bot).toBeUndefined();
    expect(offCtx.body.resolved_route.fingerprint_domain).toBeUndefined();
    const offChat = await postChat(offApp, {
      ...COPY_CHAT_BASE,
      sourceScope: offCtx.body.scope,
      contextKey: offCtx.body.contextKey,
    });
    expect(offChat.status).toBe(200);
    expect(offChat.body.bot).toBeUndefined();
    expect(offChat.body.usage_recorded).toBeUndefined();
    // 舊路徑不新增 usage
    expect(queryUsageRows(f.tenantDir)).toHaveLength(1);
  });

  it("Phase 1 /api/bots/:botId/chat 契約不退化（flag on）：ResolvedBotModel(chat) 與 client history 400", async () => {
    const f = setup();
    const calls: any[] = [];
    const app = createUiApp({
      tenantsRoot: f.tenantsRoot,
      registryDir: f.registryDir,
      configPath: f.configPath,
      credentialsPath: f.credentialsPath,
      providerCenterEnv: {},
      serveSpa: false,
      botRouterEnabled: true,
      botChatResponder: async (input) => {
        calls.push(input);
        return {
          text: `echo:${input.message}`,
          responder_mode: "model",
          usage: { input_tokens: 2, cached_tokens: 0, output_tokens: 1, estimated_usd: 0.01 },
        };
      },
    });
    const botId = "role:copywriter";
    const created = await app.request(`/api/bots/${encodeURIComponent(botId)}/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        scope_kind: "campaign",
        brand_id: "nordic-roast",
        campaign_id: "camp-1",
      }),
    });
    expect(created.status).toBe(200);
    const conversationId = (await json(created)).conversation.conversation_id;

    const clientHistory = await app.request(`/api/bots/${encodeURIComponent(botId)}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        conversation_id: conversationId,
        message: "hi",
        idempotency_key: "p2a-h1",
        history: [{ role: "user", content: "forged" }],
      }),
    });
    expect(clientHistory.status).toBe(400);
    expect((await json(clientHistory)).code).toBe("CLIENT_HISTORY_NOT_ALLOWED");

    const chat = await app.request(`/api/bots/${encodeURIComponent(botId)}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        conversation_id: conversationId,
        message: "hi",
        idempotency_key: "p2a-h2",
        brand: "nordic-roast",
        campaignId: "camp-1",
      }),
    });
    expect(chat.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].model.bot_id).toBe("role:copywriter");
    expect(calls[0].model.model).toBe("m-chat");
    expect(calls[0].model.purpose).toBe("chat");
    expect(calls[0].purpose).toBe("chat");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Fresh review P1 fixes（P1-1..P1-8）
// ─────────────────────────────────────────────────────────────────────────────

function setRoleModels(
  f: { registryDir: string; tenantsRoot: string; configPath: string },
  entries: Record<string, { provider: string; model: string; thinking?: string }>,
): void {
  for (const [roleRef, binding] of Object.entries(entries)) {
    writeTenantRoleOverride(f.tenantsRoot, "demo-tenant", roleRef, binding);
  }
  const seed = runBotProjectionSeed({
    registryDir: f.registryDir,
    tenantsRoot: f.tenantsRoot,
    configPath: f.configPath,
  });
  expect(seed.verified).toBe(true);
}

function setCampaignOverrides(
  tenantsRoot: string,
  campId: string,
  overrides: Record<string, unknown> | null,
): void {
  const file = path.join(tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", campId, "campaign_state.json");
  const state = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  if (overrides === null) {
    delete state.project_config;
  } else {
    state.project_config = {
      version: 2,
      workflow_id: "full-launch",
      workflow_mode: "pro",
      overrides,
      updated_at: "2026-12-21T00:00:00.000Z",
    };
  }
  fs.writeFileSync(file, JSON.stringify(state, null, 2), "utf8");
}

function hashTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string): void => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        out[path.relative(dir, abs)] = crypto
          .createHash("sha256")
          .update(fs.readFileSync(abs))
          .digest("hex");
      }
    }
  };
  walk(dir);
  return out;
}

function workspacePendingMarkerPath(tenantsRoot: string): string {
  return path.join(
    tenantsRoot,
    "demo-tenant",
    "overrides",
    "bots",
    botIdSafeDir("workspace-assistant"),
    "projection_state.json",
  );
}

function writeUsageRow(
  tenantDir: string,
  params: { botId: string; roleId: string; estimatedUsd: number | null; timestamp?: string },
): number {
  const db = CatalogDb.open(tenantDir);
  try {
    return db.recordUsage({
      timestamp: params.timestamp ?? new Date().toISOString(),
      role_id: params.roleId,
      provider: "p2a-custom",
      model: "m-vision",
      input_tokens: 1,
      output_tokens: 1,
      estimated_usd: params.estimatedUsd,
      cost_unknown: params.estimatedUsd === null,
      actor_type: "bot",
      actor_id: params.botId,
      bot_id: params.botId,
      bot_revision: 1,
      effective_bot_digest: "e".repeat(64),
      resolved_model_digest: "r".repeat(64),
      project_config_digest: EMPTY_PROJECT_CONFIG_DIGEST,
      role_execution_context_digest: "c".repeat(64),
      policy_digest: "p".repeat(64),
      purpose: "chat",
      model_source: "bot_primary",
      call_index: 1,
    });
  } finally {
    db.close();
  }
}

/** 舊格式 usage（bot_id IS NULL；以 role_id 相容歸屬）。 */
function writeLegacyUsageRow(
  tenantDir: string,
  params: { roleId: string; estimatedUsd: number | null; timestamp?: string; botId?: string | null },
): void {
  const db = CatalogDb.open(tenantDir);
  try {
    db.db
      .prepare(
        `INSERT INTO usage_ledger (timestamp, role_id, provider, model, input_tokens, cached_tokens, output_tokens, media_units, estimated_usd, bot_id, cost_unknown)
         VALUES (?, ?, 'p2a-custom', 'm-vision', 1, 0, 1, 0, ?, ?, ?)`,
      )
      .run(
        params.timestamp ?? new Date().toISOString(),
        params.roleId,
        params.estimatedUsd,
        params.botId ?? null,
        params.estimatedUsd === null ? 1 : 0,
      );
  } finally {
    db.close();
  }
}

function assetQueryFor(assetId: number): Record<string, string> {
  return {
    tenant: "demo-tenant",
    page: "/assets",
    mode: "collab",
    assetId: String(assetId),
    writeTargetTenant: "demo-tenant",
    writeTargetBrand: "nordic-roast",
    writeTargetCampaignId: "camp-1",
  };
}

const STRATEGY_SCOPE: Record<string, string> = {
  tenant: "demo-tenant",
  brand: "nordic-roast",
  page: "/verify",
  campaignId: "camp-1",
  stageId: "S2_STRATEGY",
  mode: "intel",
};
const PM_MACRO_SCOPE: Record<string, string> = {
  tenant: "demo-tenant",
  brand: "nordic-roast",
  page: "/verify",
  campaignId: "camp-1",
  stageId: "S1A_PM_MACRO",
  mode: "intel",
};
const PM_PRODUCT_SCOPE: Record<string, string> = {
  tenant: "demo-tenant",
  brand: "nordic-roast",
  page: "/verify",
  campaignId: "camp-1",
  stageId: "S1B_PM_PRODUCT",
  mode: "intel",
};

function guardChatBase(scope: Record<string, string>, message: string): Record<string, unknown> {
  return {
    scopeVersion: 2,
    tenant: scope.tenant,
    brand: scope.brand,
    page: scope.page,
    campaignId: scope.campaignId,
    stageId: scope.stageId,
    mode: scope.mode,
    message,
    history: [],
  };
}

describe("Phase 2A P1-1：workspace-assistant projection 漂移 fail closed", () => {
  it("assistant_model 漂移／刪除／pending_rebuild：legacy 與 explicit 皆 409、零 provider、重 seed 才恢復", async () => {
    const f = setup();
    const capture: FakeCompleteCapture = { prompts: [], models: [] };
    let responderCalls = 0;
    const app = makeApp(f, {
      flag: true,
      responder: async (input: any) => {
        responderCalls += 1;
        return createHarnessResponder({
          credentialsPath: f.credentialsPath,
          env: {},
          resolveModelImpl: (binding) => ({ ...MODEL_STUB, provider: binding.provider, id: binding.model }),
          completeImpl: makeFakeComplete(capture),
        }).responder(input);
      },
    });
    const wsHome = { tenant: "demo-tenant", brand: "nordic-roast", page: "/home", mode: "intel" };
    const legacyChat = {
      scopeVersion: 2,
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/verify",
      campaignId: "camp-1",
      stageId: "S3_COPY",
      mode: "intel",
      message: "hi",
      history: [],
      sourceScope: { scopeKey: "any" },
    };

    const ok = await getContext(app, COPY_SCOPE);
    expect(ok.status).toBe(200);
    expect(ok.body.snapshot.assistant_model.model).toBe("m-ws");

    // 舊權威改值但未重 seed → derived projection 仍是 m-ws → 必須 fail closed
    writeP2AConfig(f.configPath, { provider: "p2a-custom", model: "m-exec" });
    const driftLegacy = await getContext(app, COPY_SCOPE);
    expect(driftLegacy.status).toBe(409);
    expect(driftLegacy.body.code).toBe("BOT_UNAVAILABLE");
    expect(driftLegacy.body.detail?.detail_code).toBe("WORKSPACE_PROJECTION_DRIFT");
    const driftExplicit = await getBotContext(app, "workspace-assistant", wsHome);
    expect(driftExplicit.status).toBe(409);
    expect(driftExplicit.body.code).toBe("BOT_UNAVAILABLE");
    const driftCaps = await getCapabilities(app, "workspace-assistant", wsHome);
    expect(driftCaps.status).toBe(409);
    expect(driftCaps.body.code).toBe("BOT_UNAVAILABLE");
    const driftChat = await postChat(app, { ...legacyChat, botId: "workspace-assistant" });
    expect(driftChat.status).toBe(409);
    expect(driftChat.body.code).toBe("BOT_UNAVAILABLE");
    expect(responderCalls).toBe(0);
    expect(queryUsageRows(f.tenantDir)).toHaveLength(0);
    expect(pendingProposalCountForTests()).toBe(0);

    // 重 seed 驗證後才恢復，且使用新權威模型
    expect(
      runBotProjectionSeed({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath }).verified,
    ).toBe(true);
    const recovered = await getContext(app, COPY_SCOPE);
    expect(recovered.status).toBe(200);
    expect(recovered.body.snapshot.assistant_model.model).toBe("m-exec");

    // pending_rebuild marker → fail closed（明確 projection reason）
    const marker = workspacePendingMarkerPath(f.tenantsRoot);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ state: "pending_rebuild" }), "utf8");
    const pendingLegacy = await getContext(app, COPY_SCOPE);
    expect(pendingLegacy.status).toBe(409);
    expect(pendingLegacy.body.code).toBe("BOT_UNAVAILABLE");
    expect(pendingLegacy.body.detail?.detail_code).toBe("PROJECTION_PENDING_REBUILD");
    const pendingExplicit = await getBotContext(app, "workspace-assistant", wsHome);
    expect(pendingExplicit.status).toBe(409);
    expect(pendingExplicit.body.code).toBe("BOT_UNAVAILABLE");
    fs.rmSync(marker, { force: true });
    expect((await getContext(app, COPY_SCOPE)).status).toBe(200);

    // 刪除 assistant_model 但未重 seed → 仍漂移 fail closed
    writeP2AConfig(f.configPath, null);
    const deletedDrift = await getContext(app, COPY_SCOPE);
    expect(deletedDrift.status).toBe(409);
    expect(deletedDrift.body.code).toBe("BOT_UNAVAILABLE");
    expect(responderCalls).toBe(0);
    expect(queryUsageRows(f.tenantDir)).toHaveLength(0);

    // 重 seed（移除 projection）→ 無有效 binding → BOT_MODEL_NOT_CONFIGURED
    runBotProjectionSeed({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath });
    const unconfiguredLegacy = await getContext(app, COPY_SCOPE);
    expect(unconfiguredLegacy.status).toBe(409);
    expect(unconfiguredLegacy.body.code).toBe("BOT_MODEL_NOT_CONFIGURED");
    const unconfiguredExplicit = await getBotContext(app, "workspace-assistant", wsHome);
    expect(unconfiguredExplicit.status).toBe(409);
    expect(unconfiguredExplicit.body.code).toBe("BOT_MODEL_NOT_CONFIGURED");
    expect(responderCalls).toBe(0);
  });
});

describe("Phase 2A P1-2：credential 未就緒的 offline_rules 不得核發 proposal", () => {
  it("各 guard kind 在 flag on offline 皆無 proposal／pending／usage／FS 變更；flag off 舊路徑仍產生", async () => {
    const f = setup({ withCredentials: false });
    setRoleModels(f, {
      strategist: { provider: "p2a-custom", model: "m-chat", thinking: "off" },
      "pm-macro": { provider: "p2a-custom", model: "m-chat", thinking: "off" },
      "pm-product": { provider: "p2a-custom", model: "m-chat", thinking: "off" },
    });
    let responderCalls = 0;
    const onApp = makeApp(f, {
      flag: true,
      responder: async () => {
        responderCalls += 1;
        return { reply: "must not be called" };
      },
    });
    const offApp = makeApp(f, { flag: false });

    const cases: Array<{
      name: string;
      botId: string;
      scope: Record<string, string>;
      message: string;
      expectedKind: string;
    }> = [
      { name: "update_s4_copy", botId: "role:copywriter", scope: COPY_SCOPE, message: "改文案：離線新標題", expectedKind: "update_s4_copy" },
      { name: "route_s3_traffic", botId: "role:strategist", scope: STRATEGY_SCOPE, message: "沒流量，做張圖", expectedKind: "route_s3_traffic" },
      { name: "normalize_creative_brief", botId: "role:strategist", scope: STRATEGY_SCOPE, message: "高級一點", expectedKind: "normalize_creative_brief" },
      { name: "backfill_market_gap", botId: "role:pm-macro", scope: PM_MACRO_SCOPE, message: "競品推出低價方案", expectedKind: "backfill_market_gap" },
      { name: "backfill_pain_stakes", botId: "role:pm-product", scope: PM_PRODUCT_SCOPE, message: "買單觸發：客戶說值得", expectedKind: "backfill_pain_stakes" },
      { name: "backfill_objection", botId: "role:pm-product", scope: PM_PRODUCT_SCOPE, message: "客戶說太貴", expectedKind: "backfill_objection" },
    ];

    for (const item of cases) {
      const before = hashTree(f.tenantDir);

      // 對照組：flag off 舊路徑（無 responder → offline guard）確實會產生該 kind 的 proposal
      const offCtx = await getContext(offApp, { ...item.scope, ...(item.botId === "role:copywriter" ? {} : {}) });
      expect(offCtx.status, `${item.name} flag-off context`).toBe(200);
      const offChat = await postChat(offApp, {
        ...guardChatBase(item.scope, item.message),
        sourceScope: offCtx.body.scope,
        contextKey: offCtx.body.contextKey,
      });
      expect(offChat.status, `${item.name} flag-off chat`).toBe(200);
      expect(offChat.body.proposal?.kind, `${item.name} flag-off guard kind`).toBe(item.expectedKind);
      const pendingAfterOff = pendingProposalCountForTests();

      // flag on + credential 未就緒：offline_rules，零 proposal／provider／usage／FS 變更
      const onCtx = await getBotContext(onApp, item.botId, item.scope);
      expect(onCtx.status, `${item.name} flag-on context`).toBe(200);
      expect(onCtx.body.snapshot.assistant_model.credential_ready).toBe(false);
      expect(onCtx.body.responderMode).toBe("offline_rules");
      const chat = await postChat(onApp, {
        ...guardChatBase(item.scope, item.message),
        botId: item.botId,
        sourceScope: onCtx.body.scope,
        contextKey: onCtx.body.contextKey,
      });
      expect(chat.status, `${item.name} flag-on chat`).toBe(200);
      expect(chat.body.responderMode).toBe("offline_rules");
      expect(chat.body.proposal, `${item.name} 不得核發 proposal`).toBeUndefined();
      expect(chat.body.usage_recorded).toBeUndefined();
      expect(chat.body.error).toBeTruthy();
      expect(responderCalls, `${item.name} 零 provider`).toBe(0);
      expect(queryUsageRows(f.tenantDir), `${item.name} 零 usage`).toHaveLength(0);
      expect(pendingProposalCountForTests(), `${item.name} pending 不增`).toBe(pendingAfterOff);
      expect(hashTree(f.tenantDir), `${item.name} 零 FS mutation`).toEqual(before);
    }
  });

  it("responder 回 offline_rules 時即使附帶 proposal 也不核發；responder 例外 fallback 也不核發", async () => {
    const f = setup();
    const draftsDir = path.join(f.tenantDir, "campaigns", "nordic-roast", "camp-1", "drafts");
    fs.mkdirSync(draftsDir, { recursive: true });
    const draftPath = path.join(draftsDir, "copy_main.md");
    fs.writeFileSync(draftPath, "原稿", "utf8");

    // (a) responder 自稱 offline_rules + proposal → 不得核發
    const offlineApp = makeApp(f, {
      flag: true,
      responder: async () => ({
        reply: "離線回覆",
        responderMode: "offline_rules",
        proposal: {
          kind: "update_s4_copy",
          payload: { path: "drafts/copy_main.md", content: "不應寫入" },
        },
      }),
    });
    const ctxA = await getBotContext(offlineApp, "role:copywriter", COPY_SCOPE);
    const pendingA = pendingProposalCountForTests();
    const chatA = await postChat(offlineApp, {
      ...guardChatBase(COPY_SCOPE, "改寫文案"),
      botId: "role:copywriter",
      sourceScope: ctxA.body.scope,
      contextKey: ctxA.body.contextKey,
    });
    expect(chatA.status).toBe(200);
    expect(chatA.body.responderMode).toBe("offline_rules");
    expect(chatA.body.proposal).toBeUndefined();
    expect(pendingProposalCountForTests()).toBe(pendingA);
    expect(fs.readFileSync(draftPath, "utf8")).toBe("原稿");
    expect(queryUsageRows(f.tenantDir)).toHaveLength(0);

    // (b) responder 例外 + guard 可觸發訊息 → offline fallback 不核發 proposal
    const boomApp = makeApp(f, {
      flag: true,
      responder: async () => {
        throw new HarnessResponderError("provider 暫時失敗", {
          input_tokens: 4,
          cached_tokens: 0,
          output_tokens: 1,
          estimated_usd: 0.012,
        });
      },
    });
    const ctxB = await getBotContext(boomApp, "role:copywriter", COPY_SCOPE);
    const pendingB = pendingProposalCountForTests();
    const chatB = await postChat(boomApp, {
      ...guardChatBase(COPY_SCOPE, "改文案：不應寫入"),
      botId: "role:copywriter",
      sourceScope: ctxB.body.scope,
      contextKey: ctxB.body.contextKey,
    });
    expect(chatB.status).toBe(200);
    expect(chatB.body.responderMode).toBe("offline_rules");
    expect(chatB.body.proposal).toBeUndefined();
    expect(pendingProposalCountForTests()).toBe(pendingB);
    expect(fs.readFileSync(draftPath, "utf8")).toBe("原稿");
    // provider 已呼叫部分的已知成本必須落帳（P1-7）
    expect(chatB.body.usage_recorded).toBe(true);
    const rowsB = queryUsageRows(f.tenantDir);
    expect(rowsB).toHaveLength(1);
    expect(rowsB[0].estimated_usd).toBe(0.012);
    expect(rowsB[0].cost_unknown).toBe(0);
    expect(rowsB[0].input_tokens).toBe(4);
    expect(rowsB[0].output_tokens).toBe(1);
  });
});

describe("Phase 2A P1-3：project／legacy digest 完整與 unavailable 名義 DTO", () => {
  it("同 campaign 原地改 stage/role override、thinking/max_tokens、disabled → project digest／execute digest／fingerprint 逐項正確", async () => {
    const f = setup();
    const app = makeApp(f, { flag: true });
    const base = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(base.status).toBe(200);
    expect(base.body.bot.project_config_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(base.body.bot.project_config_digest).toBe(
      base.body.resolved_route.bot_digests.project_config_digest,
    );
    expect(base.body.bot.resolved_model_digest.chat).toBe(
      base.body.resolved_route.bot_digests.resolved_model_digest.chat,
    );

    // 專案 stage_models 覆寫（同一 camp-1 原地改）
    setCampaignOverrides(f.tenantsRoot, "camp-1", {
      stage_models: { S3_COPY: { provider: "p2a-custom", model: "m-exec", thinking: "off" } },
    });
    const stage = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(stage.status).toBe(200);
    expect(stage.body.bot.project_config_digest).not.toBe(base.body.bot.project_config_digest);
    expect(stage.body.bot.project_config_digest).toBe(
      stage.body.resolved_route.bot_digests.project_config_digest,
    );
    expect(stage.body.bot.resolved_model_digest.execute).not.toBe(
      base.body.bot.resolved_model_digest.execute,
    );
    expect(stage.body.bot.resolved_model_digest.chat).toBe(base.body.bot.resolved_model_digest.chat);
    expect(stage.body.snapshot.assistant_model.model).toBe("m-chat");
    expect(stage.body.snapshot.role_execution_model.model).toBe("m-exec");
    expect(stage.body.snapshot.role_execution_model.model_source).toBe("project_stage_model");
    expect(stage.body.resolved_route.fingerprint).not.toBe(base.body.resolved_route.fingerprint);

    // thinking / max_tokens 改變 → project digest 與 execute digest 皆變
    setCampaignOverrides(f.tenantsRoot, "camp-1", {
      stage_models: {
        S3_COPY: { provider: "p2a-custom", model: "m-exec", thinking: "high", max_tokens: 1234 },
      },
    });
    const tuned = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(tuned.status).toBe(200);
    expect(tuned.body.bot.project_config_digest).not.toBe(stage.body.bot.project_config_digest);
    expect(tuned.body.bot.resolved_model_digest.execute).not.toBe(
      stage.body.bot.resolved_model_digest.execute,
    );
    expect(tuned.body.snapshot.role_execution_model.thinking).toBe("high");
    expect(tuned.body.resolved_route.fingerprint).not.toBe(stage.body.resolved_route.fingerprint);

    // role_bindings 覆寫（移除 stage_models）→ 走 project_role_binding
    setCampaignOverrides(f.tenantsRoot, "camp-1", {
      role_bindings: { copywriter: { provider: "p2a-custom", model: "m-review", thinking: "low" } },
    });
    const roleBound = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(roleBound.status).toBe(200);
    expect(roleBound.body.snapshot.role_execution_model.model).toBe("m-review");
    expect(roleBound.body.snapshot.role_execution_model.model_source).toBe("project_role_binding");
    expect(roleBound.body.bot.project_config_digest).not.toBe(tuned.body.bot.project_config_digest);
    expect(roleBound.body.resolved_route.fingerprint).not.toBe(tuned.body.resolved_route.fingerprint);

    // 專案覆寫指向未啟用模型 → execute unavailable（MODEL_DISABLED）＋名義 DTO＋warning
    setCampaignOverrides(f.tenantsRoot, "camp-1", {
      stage_models: { S3_COPY: { provider: "p2a-custom", model: "m-not-enabled", thinking: "medium" } },
    });
    const disabled = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(disabled.status).toBe(200);
    expect(disabled.body.bot.resolved_model_digest.execute.startsWith("unavailable:MODEL_DISABLED:")).toBe(true);
    expect(disabled.body.snapshot.role_execution_model.provider).toBe("p2a-custom");
    expect(disabled.body.snapshot.role_execution_model.model).toBe("m-not-enabled");
    expect(disabled.body.snapshot.role_execution_model.thinking).toBe("medium");
    expect(disabled.body.snapshot.role_execution_model.model_source).toBe("project_stage_model");
    expect(disabled.body.snapshot.model_warnings.length).toBeGreaterThan(0);
    // chat 仍可用且不受專案覆寫影響
    expect(disabled.body.snapshot.assistant_model.model).toBe("m-chat");
    expect(disabled.body.resolved_route.fingerprint).not.toBe(roleBound.body.resolved_route.fingerprint);
  });

  it("同 campaign 在 chat→apply 之間加 stage_models → proposal route fingerprint stale（ROUTE_STALE），原稿不變", async () => {
    const f = setup();
    const draftDir = path.join(f.tenantDir, "campaigns", "nordic-roast", "camp-1", "drafts");
    fs.mkdirSync(draftDir, { recursive: true });
    const draftPath = path.join(draftDir, "copy_main.md");
    const original = "# 原始\n\n北歐淺焙。\n";
    fs.writeFileSync(draftPath, original, "utf8");
    const expectedSha = crypto.createHash("sha256").update(original, "utf8").digest("hex");
    const app = makeApp(f, {
      flag: true,
      responder: async () => ({
        reply: "已提案",
        proposal: {
          kind: "update_s4_copy",
          title: "更新文案草稿",
          payload: {
            path: "drafts/copy_main.md",
            content: "新的安全文案 https://nordic-roast.example/box",
            expected_sha256: expectedSha,
          },
        },
      }),
    });
    const ctx = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(ctx.status).toBe(200);
    const chat = await postChat(app, {
      ...guardChatBase(COPY_SCOPE, "改文案"),
      botId: "role:copywriter",
      sourceScope: ctx.body.scope,
      contextKey: ctx.body.contextKey,
    });
    expect(chat.status).toBe(200);
    expect(chat.body.proposal).toBeTruthy();
    // 專案覆寫在 chat 與 apply 之間改變 → route fingerprint 改變 → stale
    setCampaignOverrides(f.tenantsRoot, "camp-1", {
      stage_models: { S3_COPY: { provider: "p2a-custom", model: "m-exec", thinking: "off" } },
    });
    const applied = await postApply(app, {
      ...guardChatBase(COPY_SCOPE, ""),
      message: undefined,
      botId: "role:copywriter",
      sourceScope: ctx.body.scope,
      contextKey: ctx.body.contextKey,
      proposalId: chat.body.proposal.proposalId,
      target: chat.body.proposal.target,
    });
    expect(applied.status).toBe(409);
    expect(applied.body.code).toBe("ROUTE_STALE");
    expect(fs.readFileSync(draftPath, "utf8")).toBe(original);
  });

  it("legacy workspace：scope role execute/review digest 與 project digest 進 fingerprint；role 模型改變即變", async () => {
    const f = setup();
    const app = makeApp(f, { flag: true });
    const first = await getContext(app, COPY_SCOPE);
    expect(first.status).toBe(200);
    expect(first.body.bot.id).toBe("workspace-assistant");
    expect(first.body.bot.resolved_model_digest.execute).toMatch(/^[0-9a-f]{64}$/);
    expect(first.body.bot.resolved_model_digest.review).toMatch(/^[0-9a-f]{64}$/);
    expect(first.body.bot.project_config_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(first.body.resolved_route.bot_digests.scoped_role.bot_id).toBe("role:copywriter");
    expect(first.body.resolved_route.bot_digests.scoped_role.role_execution_context_digest).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(first.body.snapshot.role_execution_model.model).toBe("m-chat");
    expect(first.body.snapshot.role_execution_model.bot_id).toBe("role:copywriter");

    // 同一 camp-1 加 stage_models 覆寫 → legacy project digest、execute digest、fingerprint 改變
    setCampaignOverrides(f.tenantsRoot, "camp-1", {
      stage_models: { S3_COPY: { provider: "p2a-custom", model: "m-exec", thinking: "off" } },
    });
    const withProject = await getContext(app, COPY_SCOPE);
    expect(withProject.status).toBe(200);
    expect(withProject.body.snapshot.role_execution_model.model).toBe("m-exec");
    expect(withProject.body.snapshot.role_execution_model.model_source).toBe("project_stage_model");
    expect(withProject.body.bot.project_config_digest).not.toBe(first.body.bot.project_config_digest);
    expect(withProject.body.resolved_route.bot_digests.project_config_digest).toBe(
      withProject.body.bot.project_config_digest,
    );
    expect(withProject.body.bot.resolved_model_digest.execute).not.toBe(
      first.body.bot.resolved_model_digest.execute,
    );
    expect(withProject.body.resolved_route.fingerprint).not.toBe(
      first.body.resolved_route.fingerprint,
    );

    // 移回無專案覆寫，改 role 模型權威（m-chat → m-review）→ legacy fingerprint 改變
    setCampaignOverrides(f.tenantsRoot, "camp-1", null);
    setRoleModel(f, "copywriter", { provider: "p2a-custom", model: "m-review", thinking: "off" });
    const roleChanged = await getContext(app, COPY_SCOPE);
    expect(roleChanged.status).toBe(200);
    expect(roleChanged.body.snapshot.role_execution_model.model).toBe("m-review");
    expect(roleChanged.body.bot.resolved_model_digest.execute).not.toBe(
      first.body.bot.resolved_model_digest.execute,
    );
    expect(roleChanged.body.resolved_route.fingerprint).not.toBe(
      first.body.resolved_route.fingerprint,
    );
  });

  it("unavailable legacy / credential 未就緒：role_execution_model 保留名義 binding + warning，不為 null", async () => {
    // (a) disabled 模型（pm-product 的 anthropic binding 未啟用）
    const f = setup();
    const app = makeApp(f, { flag: true });
    const disabled = await getContext(app, {
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/verify",
      campaignId: "camp-1",
      stageId: "S1B_PM_PRODUCT",
      mode: "intel",
    });
    expect(disabled.status).toBe(200);
    expect(disabled.body.bot.id).toBe("workspace-assistant");
    expect(disabled.body.snapshot.role_execution_model).toMatchObject({
      role_id: "pm-product",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      thinking: "high",
      resolved: "anthropic/claude-sonnet-4-5",
      source: "role_binding",
      model_source: "bot_primary",
      bot_id: "role:pm-product",
    });
    expect(disabled.body.snapshot.model_warnings.some((w: string) => w.includes("不在已啟用清單"))).toBe(true);
    expect(
      disabled.body.resolved_route.bot_digests.resolved_model_digest.execute.startsWith(
        "unavailable:MODEL_DISABLED:",
      ),
    ).toBe(true);

    // (b) credential 未就緒（explicit copywriter execute）
    const noCreds = setup({ withCredentials: false });
    const noCredsApp = makeApp(noCreds, { flag: true });
    const explicit = await getBotContext(noCredsApp, "role:copywriter", COPY_SCOPE);
    expect(explicit.status).toBe(200);
    expect(explicit.body.snapshot.assistant_model.credential_ready).toBe(false);
    expect(explicit.body.snapshot.assistant_model.model).toBe("m-chat");
    expect(explicit.body.snapshot.role_execution_model).toMatchObject({
      role_id: "copywriter",
      provider: "p2a-custom",
      model: "m-chat",
      resolved: "p2a-custom/m-chat",
      source: "role_binding",
      bot_id: "role:copywriter",
    });
    expect(
      explicit.body.snapshot.model_warnings.some((w: string) => w.includes("憑證尚未就緒")),
    ).toBe(true);
    expect(
      explicit.body.resolved_route.bot_digests.resolved_model_digest.execute.startsWith(
        "unavailable:CREDENTIAL_NOT_READY:",
      ),
    ).toBe(true);
  });
});

describe("Phase 2A P1-4：role profile／overlay／skill 缺失或損壞 fail closed", () => {
  it("role skill 內容缺失 → 409 SKILL_CONTENT_MISSING（explicit 與 legacy），零 provider", async () => {
    const f = setup();
    const app = makeApp(f, {
      flag: true,
      responder: async () => {
        throw new Error("should not call provider");
      },
    });
    writeTenantRoleOverride(f.tenantsRoot, "demo-tenant", "copywriter", { provider: "p2a-custom", model: "m-chat" }, [
      "skills:",
      "  - definitely-not-a-real-role-skill",
    ]);
    const explicit = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(explicit.status).toBe(409);
    expect(explicit.body.code).toBe("SKILL_CONTENT_MISSING");
    const legacy = await getContext(app, COPY_SCOPE);
    expect(legacy.status).toBe(409);
    expect(legacy.body.code).toBe("SKILL_CONTENT_MISSING");
    const chat = await postChat(app, {
      ...guardChatBase(COPY_SCOPE, "hi"),
      botId: "role:copywriter",
      sourceScope: { scopeKey: "any" },
    });
    expect(chat.status).toBe(409);
    expect(chat.body.code).toBe("SKILL_CONTENT_MISSING");
    expect(queryUsageRows(f.tenantDir)).toHaveLength(0);
    expect(pendingProposalCountForTests()).toBe(0);
  });

  it("role overlay 缺失／損壞 → ROLE_EXECUTION_CONTEXT_INVALID（fail closed）", async () => {
    const f = setup();
    const app = makeApp(f, { flag: true });
    const overlayPath = path.join(f.registryDir, "roles", "copywriter", "overlay.md");
    const backup = fs.readFileSync(overlayPath, "utf8");

    // 損壞（非 UTF-8 亂碼也要 fail closed；先以權限移除檔案模擬缺失）
    fs.rmSync(overlayPath, { force: true });
    const missing = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(missing.status).toBe(409);
    expect(missing.body.code).toBe("ROLE_EXECUTION_CONTEXT_INVALID");
    expect(missing.body.error ?? missing.body.message ?? "").toMatch(/overlay|角色/);

    // 還原 → 正常
    fs.writeFileSync(overlayPath, backup, "utf8");
    const restored = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(restored.status).toBe(200);
  });

  it("role profile 損壞 → fail closed（409 BOT_UNAVAILABLE），零 provider", async () => {
    const f = setup();
    const app = makeApp(f, { flag: true });
    const overrideDir = path.join(f.tenantsRoot, "demo-tenant", "overrides", "roles", "copywriter");
    fs.mkdirSync(overrideDir, { recursive: true });
    fs.writeFileSync(path.join(overrideDir, "profile.override.yaml"), "model_binding: [not-valid\n", "utf8");
    const bad = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(bad.status).toBe(409);
    expect(["BOT_UNAVAILABLE", "ROLE_EXECUTION_CONTEXT_INVALID"]).toContain(bad.body.code);
  });
});

describe("Phase 2A P1-5：bot.profiles 保序用於 auto 選序與 available_profiles", () => {
  it("對調兩個合法 profiles → auto 選擇與 available_profiles 都跟隨 bot 順序；digest/fingerprint 一致改變", async () => {
    const f = setup();
    const app = makeApp(f, { flag: true });
    const first = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(first.status).toBe(200);
    expect(first.body.resolved_route.profile_id).toBe("content-collab");
    expect(first.body.available_profiles.map((p: any) => p.id)).toEqual([
      "content-collab",
      "general-advisory",
    ]);

    writeTenantBotOverride(f.tenantsRoot, "demo-tenant", "role:copywriter", [
      "model_binding:",
      "  provider: p2a-custom",
      "  model: m-chat",
      "  thinking: off",
      "profiles:",
      "  - general-advisory",
      "  - content-collab",
    ]);
    const second = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(second.status).toBe(200);
    expect(second.body.resolved_route.profile_id).toBe("general-advisory");
    expect(second.body.available_profiles.map((p: any) => p.id)).toEqual([
      "general-advisory",
      "content-collab",
    ]);
    expect(second.body.bot.effective_bot_digest).not.toBe(first.body.bot.effective_bot_digest);
    expect(second.body.resolved_route.fingerprint).not.toBe(first.body.resolved_route.fingerprint);

    // pin 仍可用（subset 且 scope-available）
    const pinned = await getBotContext(app, "role:copywriter", {
      ...COPY_SCOPE,
      harnessProfileId: "content-collab",
    });
    expect(pinned.status).toBe(200);
    expect(pinned.body.resolved_route.profile_id).toBe("content-collab");
  });
});

describe("Phase 2A P1-6：workspace/orchestrator singleton 只允許 home/workflow/setup", () => {
  it("八種 page × 兩 singleton × context/chat/apply/capabilities：非允許頁一律 409，零 provider／FS 變更", async () => {
    const f = setup();
    let responderCalls = 0;
    const app = makeApp(f, {
      flag: true,
      responder: async () => {
        responderCalls += 1;
        return { reply: "must not be called" };
      },
    });
    const pageQueries: Array<{ page: string; query: Record<string, string>; allowed: boolean }> = [
      { page: "home", query: { tenant: "demo-tenant", brand: "nordic-roast", page: "/home", mode: "intel" }, allowed: true },
      {
        page: "workflow",
        query: { tenant: "demo-tenant", brand: "nordic-roast", page: "/workflow", workflowId: "full-launch", mode: "intel" },
        allowed: true,
      },
      { page: "setup", query: { tenant: "demo-tenant", brand: "nordic-roast", page: "/setup", mode: "intel" }, allowed: true },
      {
        page: "team",
        query: { tenant: "demo-tenant", brand: "nordic-roast", page: "/team", roleIntent: "copywriter", mode: "collab" },
        allowed: false,
      },
      {
        page: "target",
        query: { tenant: "demo-tenant", brand: "nordic-roast", page: "/target", campaignId: "camp-1", stageId: "S1A_PM_MACRO", mode: "intel" },
        allowed: false,
      },
      {
        page: "verify",
        query: COPY_SCOPE,
        allowed: false,
      },
      {
        page: "campaign",
        query: { tenant: "demo-tenant", brand: "nordic-roast", page: "/campaigns", campaignId: "camp-1", stageId: "S3_COPY", mode: "intel" },
        allowed: false,
      },
      {
        page: "assets",
        query: { tenant: "demo-tenant", brand: "nordic-roast", page: "/assets", mode: "collab" },
        allowed: false,
      },
    ];
    const before = hashTree(f.tenantDir);
    const pendingBefore = pendingProposalCountForTests();

    for (const botId of ["workspace-assistant", "orchestrator"]) {
      for (const entry of pageQueries) {
        const ctx = await getBotContext(app, botId, entry.query);
        const chat = await postChat(app, {
          scopeVersion: 2,
          tenant: entry.query.tenant,
          brand: entry.query.brand,
          page: entry.query.page,
          campaignId: entry.query.campaignId,
          stageId: entry.query.stageId,
          roleIntent: entry.query.roleIntent,
          workflowId: entry.query.workflowId,
          mode: entry.query.mode,
          message: "hi",
          history: [],
          botId,
          sourceScope: { scopeKey: "any" },
        });
        const apply = await postApply(app, {
          scopeVersion: 2,
          tenant: entry.query.tenant,
          brand: entry.query.brand,
          page: entry.query.page,
          campaignId: entry.query.campaignId,
          stageId: entry.query.stageId,
          roleIntent: entry.query.roleIntent,
          workflowId: entry.query.workflowId,
          mode: entry.query.mode,
          botId,
          sourceScope: { scopeKey: "any" },
          proposalId: "hpr_missing",
          target: { kind: "assistant_model" },
        });
        const caps = await getCapabilities(app, botId, entry.query);
        if (entry.allowed) {
          for (const res of [ctx, chat, apply, caps]) {
            expect(res.body.code, `${botId}/${entry.page} allowed page should not be scope mismatch`).not.toBe(
              "BOT_ROLE_SCOPE_MISMATCH",
            );
          }
        } else {
          for (const [label, res] of [
            ["context", ctx],
            ["chat", chat],
            ["apply", apply],
            ["capabilities", caps],
          ] as const) {
            expect(res.status, `${botId}/${entry.page}/${label}`).toBe(409);
            expect(res.body.code, `${botId}/${entry.page}/${label}`).toBe("BOT_ROLE_SCOPE_MISMATCH");
          }
        }
      }
    }
    expect(responderCalls).toBe(0);
    expect(queryUsageRows(f.tenantDir)).toHaveLength(0);
    expect(pendingProposalCountForTests()).toBe(pendingBefore);
    expect(hashTree(f.tenantDir)).toEqual(before);
  });
});

describe("Phase 2A P1-7：已知成本保留與多輪例外 usage", () => {
  const unitInput = (overrides: Record<string, unknown> = {}) => ({
    tenant: "demo-tenant",
    brand: "nordic-roast",
    message: "hi",
    mode: "intel",
    scope: {
      scopeKey: "demo|nordic-roast|verify|camp-1|S3_COPY|copywriter|-|intel",
      page: "verify",
      stageId: "S3_COPY",
      roleId: "copywriter",
      campaignId: "camp-1",
      allowedProposalKinds: [],
      model: { requested: null, resolved: "x", source: "config" },
    },
    harness: { role_id: "copywriter", role_name: "文案設計", locked_truths: [], hard_boundaries: [], active_skills: [] },
    history: [],
    ...overrides,
  });
  const unitHarnessRoute = (tools: string[]) =>
    ({
      route_id: "route:test",
      profile_id: "test",
      profile_revision: 1,
      profile_name: "Test",
      source: "auto",
      scope_key: "s",
      layers: ["scope"],
      advisory_only: tools.length === 0,
      modules: [],
      skills: [],
      tools,
      proposal_kinds: [],
      prompt_modules: ["base-assistant", "scope-boundary"],
      constraints: { max_prompt_tokens: 8000, require_confirmation_for_mutation: true, no_destructive_overwrite: true },
      explain: [],
      warnings: [],
      denied: [],
      fingerprint: "f".repeat(64),
    }) as any;

  const unitResponder = (completeImpl: CompleteFn) =>
    createHarnessResponder({
      configPath: makeTempConfig(cleanups, {
        assistant_model: { provider: "custom-openai", model: "m-chat" },
      }),
      credentialsPath: path.join(os.tmpdir(), "p2a-unit-no-creds.yaml"),
      env: { CUSTOM_OPENAI_API_KEY: "sk-fake" },
      resolveModelImpl: () => ({ ...MODEL_STUB, provider: "custom-openai" }),
      completeImpl,
    });
  const toolInput = () =>
    unitInput({
      harness_route: unitHarnessRoute(["inspect_asset"]),
      tool_executor: async () => ({ asset_id: "1" }),
    });
  const toolCallAssistant = (usage: Record<string, unknown> | null) =>
    fakeAssistant(
      [{ type: "toolCall", id: "c1", name: "inspect_asset", arguments: { asset_id: "1" } }],
      { usage },
    );
  const textAssistant = (text: string, usage: Record<string, unknown> | null) =>
    fakeAssistant([{ type: "text", text }], { usage });

  it("單輪／多輪已知 cost 累積；任一輪缺整個 usage 或 cost 未知 → 聚合 unknown", async () => {
    // 單輪已知
    const single = unitResponder((async () =>
      fakeAssistant([{ type: "text", text: '{"reply":"ok"}' }], {
        usage: fakeUsage({ input: 3, output: 2, cacheRead: 1, costTotal: 0.031 }),
      })) as CompleteFn);
    const r1 = await single.responder(unitInput());
    expect(r1.usage).toMatchObject({
      input_tokens: 3,
      cached_tokens: 1,
      output_tokens: 2,
      estimated_usd: 0.031,
    });

    // 多輪 tool call 已知 cost 累積
    let call = 0;
    const multi = unitResponder((async () => {
      call += 1;
      if (call === 1) {
        return toolCallAssistant(fakeUsage({ input: 1, output: 2, cacheRead: 0, costTotal: 0.01 }));
      }
      return textAssistant('{"reply":"done"}', fakeUsage({ input: 4, output: 5, cacheRead: 6, costTotal: 0.02 }));
    }) as CompleteFn);
    const r2 = await multi.responder(toolInput());
    expect(r2.usage).toMatchObject({
      input_tokens: 5,
      cached_tokens: 6,
      output_tokens: 7,
      estimated_usd: 0.03,
    });

    // 其中一輪有 usage 但 cost 未知（unknown→known）→ 不輸出 estimated_usd
    let call2 = 0;
    const costNullThenKnown = unitResponder((async () => {
      call2 += 1;
      if (call2 === 1) return toolCallAssistant(fakeUsage({ input: 1, output: 1, costTotal: null }));
      return textAssistant('{"reply":"done"}', fakeUsage({ input: 2, output: 2, costTotal: 0.02 }));
    }) as CompleteFn);
    const r3 = await costNullThenKnown.responder(toolInput());
    expect(r3.usage).toBeDefined();
    expect(r3.usage?.estimated_usd).toBeUndefined();
    expect(r3.usage?.input_tokens).toBe(3);

    // 第一輪完全缺 usage 物件（unknown→known，整個 usage 缺失）→ 聚合 unknown
    let call3 = 0;
    const missingThenKnown = unitResponder((async () => {
      call3 += 1;
      if (call3 === 1) return toolCallAssistant(null);
      return textAssistant('{"reply":"done"}', fakeUsage({ input: 2, output: 2, costTotal: 0.02 }));
    }) as CompleteFn);
    const r4 = await missingThenKnown.responder(toolInput());
    expect(r4.usage).toBeDefined();
    expect(r4.usage?.estimated_usd).toBeUndefined();
    expect(r4.usage?.input_tokens).toBe(2);

    // 第一輪已知、第二輪完全缺 usage（known→unknown）→ 聚合 unknown，保留第一輪 token 明細
    let call4 = 0;
    const knownThenMissing = unitResponder((async () => {
      call4 += 1;
      if (call4 === 1) {
        return toolCallAssistant(fakeUsage({ input: 2, output: 3, cacheRead: 1, costTotal: 0.01 }));
      }
      return textAssistant('{"reply":"done"}', null);
    }) as CompleteFn);
    const r5 = await knownThenMissing.responder(toolInput());
    expect(r5.usage).toMatchObject({ input_tokens: 2, output_tokens: 3, cached_tokens: 1 });
    expect(r5.usage?.estimated_usd).toBeUndefined();
  });

  it("provider throw／errorMessage：已完成回合 usage 保存、throw 回合標 unknown、有 usage 的 errorMessage 保留 known", async () => {
    // 第一輪 provider 直接 throw → HarnessResponderError 攜帶 usage（未知成本、tokens 0）
    const firstThrow = unitResponder((async () => {
      throw new Error("network boom");
    }) as CompleteFn);
    let caughtFirst: unknown;
    try {
      await firstThrow.responder(toolInput());
    } catch (error) {
      caughtFirst = error;
    }
    expect(caughtFirst).toBeInstanceOf(HarnessResponderError);
    expect((caughtFirst as HarnessResponderError).usage).toBeDefined();
    expect((caughtFirst as HarnessResponderError).usage?.estimated_usd).toBeUndefined();
    expect((caughtFirst as HarnessResponderError).usage?.input_tokens).toBe(0);

    // 第二輪 provider throw（第一輪已知 cost）→ 本次 attempt 成本不可確認 → 聚合 unknown
    let call = 0;
    const secondThrow = unitResponder((async () => {
      call += 1;
      if (call === 1) {
        return toolCallAssistant(fakeUsage({ input: 2, output: 3, cacheRead: 1, costTotal: 0.01 }));
      }
      throw new Error("network boom");
    }) as CompleteFn);
    let caught: unknown;
    try {
      await secondThrow.responder(toolInput());
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HarnessResponderError);
    expect((caught as HarnessResponderError).usage).toMatchObject({
      input_tokens: 2,
      output_tokens: 3,
      cached_tokens: 1,
    });
    expect((caught as HarnessResponderError).usage?.estimated_usd).toBeUndefined();

    // errorMessage 且帶明確 usage（known cost）→ 保留 known（不得被誤判 unknown）
    const errWithUsage = unitResponder((async () =>
      fakeAssistant([], {
        usage: fakeUsage({ input: 4, output: 1, cacheRead: 0, costTotal: 0.02 }),
        errorMessage: "429 rate limited",
      })) as CompleteFn);
    let caughtErr: unknown;
    try {
      await errWithUsage.responder(unitInput());
    } catch (error) {
      caughtErr = error;
    }
    expect(caughtErr).toBeInstanceOf(HarnessResponderError);
    expect((caughtErr as HarnessResponderError).usage).toMatchObject({
      input_tokens: 4,
      output_tokens: 1,
      estimated_usd: 0.02,
    });

    // errorMessage 且完全沒有 usage → unknown
    const errNoUsage = unitResponder((async () =>
      fakeAssistant([], { errorMessage: "boom" })) as CompleteFn);
    let caughtErrNoUsage: unknown;
    try {
      await errNoUsage.responder(unitInput());
    } catch (error) {
      caughtErrNoUsage = error;
    }
    expect(caughtErrNoUsage).toBeInstanceOf(HarnessResponderError);
    expect((caughtErrNoUsage as HarnessResponderError).usage).toBeDefined();
    expect((caughtErrNoUsage as HarnessResponderError).usage?.estimated_usd).toBeUndefined();

    // invalid JSON 帶已知 usage → 保留 known
    const invalidJson = unitResponder((async () =>
      textAssistant("not-json", fakeUsage({ input: 5, output: 1, costTotal: 0.004 }))) as CompleteFn);
    const r = await invalidJson.responder(unitInput());
    expect(r.error).toBe("MODEL_INVALID_JSON");
    expect(r.usage).toMatchObject({ input_tokens: 5, output_tokens: 1, estimated_usd: 0.004 });
  });

  it("API：responder usage 的已知成本寫入 estimated_usd／cost_unknown=0；未知 cost 寫 NULL", async () => {
    const f = setup();
    const app = makeApp(f, {
      flag: true,
      responder: async () => ({
        reply: "known",
        usage: { input_tokens: 2, cached_tokens: 0, output_tokens: 1, estimated_usd: 0.045 },
      }),
    });
    const ctx = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    const chat = await postChat(app, {
      ...guardChatBase(COPY_SCOPE, "hi"),
      botId: "role:copywriter",
      sourceScope: ctx.body.scope,
      contextKey: ctx.body.contextKey,
    });
    expect(chat.status).toBe(200);
    const rows = queryUsageRows(f.tenantDir);
    expect(rows).toHaveLength(1);
    expect(rows[0].estimated_usd).toBe(0.045);
    expect(rows[0].cost_unknown).toBe(0);

    // 未知 cost（responder 未回 estimated_usd）
    const appUnknown = makeApp(f, {
      flag: true,
      responder: async () => ({
        reply: "unknown",
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    });
    const ctx2 = await getBotContext(appUnknown, "role:copywriter", COPY_SCOPE);
    const chat2 = await postChat(appUnknown, {
      ...guardChatBase(COPY_SCOPE, "hi"),
      botId: "role:copywriter",
      sourceScope: ctx2.body.scope,
      contextKey: ctx2.body.contextKey,
    });
    expect(chat2.status).toBe(200);
    const rows2 = queryUsageRows(f.tenantDir);
    expect(rows2).toHaveLength(2);
    expect(rows2[1].estimated_usd).toBeNull();
    expect(rows2[1].cost_unknown).toBe(1);

    // responder 例外攜帶「未知成本」usage（tokens 有、estimated_usd 無）→ DB NULL / cost_unknown=1
    const appErrUnknown = makeApp(f, {
      flag: true,
      responder: async () => {
        throw new HarnessResponderError("provider 失敗", { input_tokens: 2, output_tokens: 1 });
      },
    });
    const ctx3 = await getBotContext(appErrUnknown, "role:copywriter", COPY_SCOPE);
    const chat3 = await postChat(appErrUnknown, {
      ...guardChatBase(COPY_SCOPE, "hi"),
      botId: "role:copywriter",
      sourceScope: ctx3.body.scope,
      contextKey: ctx3.body.contextKey,
    });
    expect(chat3.status).toBe(200);
    expect(chat3.body.responderMode).toBe("offline_rules");
    expect(chat3.body.usage_recorded).toBe(true);
    const rows3 = queryUsageRows(f.tenantDir);
    expect(rows3).toHaveLength(3);
    expect(rows3[2].estimated_usd).toBeNull();
    expect(rows3[2].cost_unknown).toBe(1);
    expect(rows3[2].input_tokens).toBe(2);
    expect(rows3[2].output_tokens).toBe(1);
  });
});

describe("Phase 2A P1-8：budget guard fail closed（unknown／DB 故障）與唯讀查詢", () => {
  function budgetSetup() {
    const f = setup();
    writeTenantBotOverride(f.tenantsRoot, "demo-tenant", "role:art-director", [
      "model_binding:",
      "  provider: p2a-custom",
      "  model: m-vision",
      "  thinking: off",
      "budget:",
      "  max_cost_usd_per_day: 0.01",
    ]);
    const assetId = insertAsset(f.tenantDir, "d".repeat(64));
    return { f, assetId, query: assetQueryFor(assetId) };
  }

  function budgetRule(ctxBody: any) {
    return ctxBody.resolved_route.explain.find((item: any) => item.rule_id === "bot_budget_guard");
  }

  it("無 DB／未達上限 → within；達上限 → exhausted；付費 proposal 全移除", async () => {
    const { f, query } = budgetSetup();
    const app = makeApp(f, { flag: true });

    const noDb = await getBotContext(app, "role:art-director", query);
    expect(noDb.status).toBe(200);
    expect(budgetRule(noDb.body).result).toBe("within");
    expect(noDb.body.resolved_route.proposal_kinds).toContain("update_asset_metadata");

    writeUsageRow(f.tenantDir, { botId: "role:art-director", roleId: "art-director", estimatedUsd: 0.004 });
    const within = await getBotContext(app, "role:art-director", query);
    expect(within.status).toBe(200);
    expect(budgetRule(within.body).result).toBe("within");
    expect(within.body.resolved_route.proposal_kinds).toContain("update_asset_metadata");

    writeUsageRow(f.tenantDir, { botId: "role:art-director", roleId: "art-director", estimatedUsd: 0.008 });
    const exhausted = await getBotContext(app, "role:art-director", query);
    expect(exhausted.status).toBe(200);
    expect(budgetRule(exhausted.body).result).toBe("exhausted");
    for (const kind of HARNESS_ASSET_PROPOSAL_KINDS) {
      expect(exhausted.body.resolved_route.proposal_kinds).not.toContain(kind);
    }
    expect(
      exhausted.body.resolved_route.warnings.some((w: any) => w.code === "bot_budget_exhausted"),
    ).toBe(true);
  });

  it("當日 unknown cost → unknown_cost（保守封鎖，不得回 budget_ok）；零 provider／零新 usage", async () => {
    const { f, query } = budgetSetup();
    const app = makeApp(f, {
      flag: true,
      responder: async () => {
        throw new Error("must not call provider");
      },
    });
    writeUsageRow(f.tenantDir, { botId: "role:art-director", roleId: "art-director", estimatedUsd: null });
    const rowsBefore = queryUsageRows(f.tenantDir).length;
    const ctx = await getBotContext(app, "role:art-director", query);
    expect(ctx.status).toBe(200);
    expect(budgetRule(ctx.body).result).toBe("unknown_cost");
    expect(budgetRule(ctx.body).result).not.toBe("budget_ok");
    for (const kind of HARNESS_ASSET_PROPOSAL_KINDS) {
      expect(ctx.body.resolved_route.proposal_kinds).not.toContain(kind);
    }
    expect(
      ctx.body.resolved_route.warnings.some((w: any) => w.code === "bot_budget_unknown_cost"),
    ).toBe(true);
    expect(queryUsageRows(f.tenantDir)).toHaveLength(rowsBefore);
  });

  it("DB 損壞 → unavailable（保守封鎖），且 read path 不改寫 DB 位元組", async () => {
    const { f } = budgetSetup();
    const app = makeApp(f, { flag: true });
    const dbFile = path.join(f.tenantDir, "assets", "catalog.db");
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    const corrupt = Buffer.from("this is not a sqlite database", "utf8");
    fs.writeFileSync(dbFile, corrupt);
    // 注意：assets + assetId 在 scope 階段就要讀 asset（corrupt DB → 404 fail closed）；
    // 這裡用 verify S4_CREATIVE 驗證 budget rule 本身的 unavailable／保守封鎖語義。
    const ctx = await getBotContext(app, "role:art-director", ART_SCOPE);
    expect(ctx.status).toBe(200);
    expect(budgetRule(ctx.body).result).toBe("unavailable");
    expect(budgetRule(ctx.body).result).not.toBe("budget_ok");
    for (const kind of HARNESS_ASSET_PROPOSAL_KINDS) {
      expect(ctx.body.resolved_route.proposal_kinds).not.toContain(kind);
    }
    expect(
      ctx.body.resolved_route.warnings.some((w: any) => w.code === "bot_budget_check_unavailable"),
    ).toBe(true);
    // read path 未觸發 schema／migration（唯讀連線）；損壞檔案位元組未被改寫
    expect(fs.readFileSync(dbFile).equals(corrupt)).toBe(true);

    // 對照：assets + assetId 遇損壞 DB 時 scope 解析本身 fail closed（404），零 provider
    const assets = await getBotContext(app, "role:art-director", assetQueryFor(1));
    expect(assets.status).toBe(404);
  });

  it("DB 被鎖定 → unavailable（保守封鎖，不 crash；唯讀查詢）", async () => {
    const { f } = budgetSetup();
    writeUsageRow(f.tenantDir, { botId: "role:art-director", roleId: "art-director", estimatedUsd: 0.001 });
    const botEntry = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId: "role:art-director" });
    expect(botEntry?.available).toBe(true);
    if (!botEntry || !botEntry.available) throw new Error("unexpected");
    const dbFile = path.join(f.tenantDir, "assets", "catalog.db");
    const locker = new DatabaseSync(dbFile);
    try {
      locker.exec("BEGIN EXCLUSIVE;");
      const state = readBotBudgetGuardState({ bot: botEntry.bot, tenantDir: f.tenantDir });
      expect(state.status).toBe("unavailable");
    } finally {
      try {
        locker.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      locker.close();
    }
    // 解鎖後回到正常可讀狀態
    const after = readBotBudgetGuardState({ bot: botEntry.bot, tenantDir: f.tenantDir });
    expect(after.status).toBe("within");
  });

  it("legacy bot_id NULL + role_id 相容歸屬計入 budget（與 summarizeBotUsage 一致）", async () => {
    // (a) 舊格式 known 超額 → exhausted；與 summarizeBotUsage 口徑一致
    {
      const { f, query } = budgetSetup();
      const app = makeApp(f, { flag: true });
      writeLegacyUsageRow(f.tenantDir, { roleId: "art-director", estimatedUsd: 0.05 });
      const ctx = await getBotContext(app, "role:art-director", query);
      expect(ctx.status).toBe(200);
      expect(budgetRule(ctx.body).result).toBe("exhausted");
      for (const kind of HARNESS_ASSET_PROPOSAL_KINDS) {
        expect(ctx.body.resolved_route.proposal_kinds).not.toContain(kind);
      }
      const db = CatalogDb.open(f.tenantDir);
      try {
        const summary = db.summarizeBotUsage({
          botId: "role:art-director",
          roleIdProjection: "art-director",
        });
        expect(summary.estimated_usd).toBeCloseTo(0.05, 6);
      } finally {
        db.close();
      }
    }

    // (b) 舊格式 unknown（bot_id NULL）→ unknown_cost；付費提案移除
    {
      const { f, query } = budgetSetup();
      const app = makeApp(f, { flag: true });
      writeLegacyUsageRow(f.tenantDir, { roleId: "art-director", estimatedUsd: null });
      const ctx = await getBotContext(app, "role:art-director", query);
      expect(ctx.status).toBe(200);
      expect(budgetRule(ctx.body).result).toBe("unknown_cost");
      for (const kind of HARNESS_ASSET_PROPOSAL_KINDS) {
        expect(ctx.body.resolved_route.proposal_kinds).not.toContain(kind);
      }
    }

    // (c) 新舊格式合計：新 bot_id 0.006 + 舊 role_id 0.004 ≥ 0.01 → exhausted
    {
      const { f, query } = budgetSetup();
      const app = makeApp(f, { flag: true });
      writeUsageRow(f.tenantDir, {
        botId: "role:art-director",
        roleId: "art-director",
        estimatedUsd: 0.006,
      });
      const before = await getBotContext(app, "role:art-director", query);
      expect(budgetRule(before.body).result).toBe("within");
      writeLegacyUsageRow(f.tenantDir, { roleId: "art-director", estimatedUsd: 0.004 });
      const combined = await getBotContext(app, "role:art-director", query);
      expect(budgetRule(combined.body).result).toBe("exhausted");
      expect(
        combined.body.resolved_route.explain.find((item: any) => item.rule_id === "bot_budget_guard")
          .input_digest,
      ).toBeTruthy();
    }

    // (d) 不相干 role／其他 bot actor 不計入（含 legacy 未知成本列）
    {
      const { f, query } = budgetSetup();
      const app = makeApp(f, { flag: true });
      writeLegacyUsageRow(f.tenantDir, { roleId: "copywriter", estimatedUsd: 100 });
      writeLegacyUsageRow(f.tenantDir, { roleId: "copywriter", estimatedUsd: null });
      writeLegacyUsageRow(f.tenantDir, {
        roleId: "art-director",
        estimatedUsd: 100,
        botId: "role:someone-else",
      });
      writeLegacyUsageRow(f.tenantDir, { roleId: "workspace-assistant", estimatedUsd: 100 });
      const ctx = await getBotContext(app, "role:art-director", query);
      expect(ctx.status).toBe(200);
      expect(budgetRule(ctx.body).result).toBe("within");
      expect(ctx.body.resolved_route.proposal_kinds).toContain("update_asset_metadata");
    }

    // (e) workspace-assistant／orchestrator 的 legacy projection 也納入（role_id = bot 名）
    {
      const { f } = budgetSetup();
      writeLegacyUsageRow(f.tenantDir, { roleId: "workspace-assistant", estimatedUsd: 0.02 });
      writeLegacyUsageRow(f.tenantDir, { roleId: "orchestrator", estimatedUsd: 0.03 });
      const artEntry = loadBotEntry({
        registryDir: f.registryDir,
        tenantDir: f.tenantDir,
        botId: "role:art-director",
      });
      if (!artEntry || !artEntry.available) throw new Error("unexpected");
      const base = artEntry.bot;
      const makeSynthetic = (id: string, kind: "workspace-assistant" | "orchestrator") =>
        ({
          ...base,
          id,
          kind,
          role_ref: null,
          config: {
            ...base.config,
            id,
            kind,
            role_ref: null,
            budget: { max_cost_usd_per_day: 0.01 },
          },
        }) as any;
      const ws = readBotBudgetGuardState({
        bot: makeSynthetic("workspace-assistant", "workspace-assistant"),
        tenantDir: f.tenantDir,
      });
      expect(ws).toMatchObject({ status: "exhausted", known_cost_usd: 0.02 });
      const orch = readBotBudgetGuardState({
        bot: makeSynthetic("orchestrator", "orchestrator"),
        tenantDir: f.tenantDir,
      });
      expect(orch).toMatchObject({ status: "exhausted", known_cost_usd: 0.03 });
    }
  });

  it("W2 bot-aware route：copywriter 在 verify/campaign + collab 允許 run_stage_task；intel 不允許", async () => {
    const f = setup();
    const app = makeApp(f, { flag: true });
    const collab = await getBotContext(app, "role:copywriter", {
      ...COPY_SCOPE,
      mode: "collab",
    });
    expect(collab.status).toBe(200);
    expect(collab.body.scope.allowedProposalKinds).toContain("run_stage_task");
    expect(collab.body.scope.allowedProposalKinds).toContain("update_s4_copy");
    const intel = await getBotContext(app, "role:copywriter", COPY_SCOPE);
    expect(intel.status).toBe(200);
    expect(intel.body.scope.allowedProposalKinds).not.toContain("run_stage_task");
  });
});
