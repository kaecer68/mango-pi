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
import { clearPendingProposalsForTests } from "../ui/api/harness-v2-routes";
import { createHarnessResponder, type CompleteFn } from "../core/runtime/harness-responder";
import { resolveBotModel } from "../core/runtime/bot-model";
import { runBotProjectionSeed } from "../core/runtime/bot-projection";
import { CatalogDb } from "../core/db/catalog-db";
import { isBotRouterEnabled, isBotRouterEnvEnabled, BOT_ROUTER_ENV_FLAG } from "../shared/feature-flags";
import { BOT_UNCONDITIONAL_RULE_IDS } from "../core/runtime/assistant-harness-router";
import {
  json,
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

function makeFakeComplete(
  capture: FakeCompleteCapture,
  text = '{"reply":"phase2a ok"}',
): CompleteFn {
  return (async (model: any, context: any) => {
    capture.prompts.push(String(context?.systemPrompt ?? ""));
    capture.models.push({ provider: String(model.provider), model: String(model.id) });
    return {
      role: "assistant",
      content: [{ type: "text", text }],
      api: "openai-completions",
      provider: "mock",
      model: "mock",
      usage: { input: 3, output: 2, cacheRead: 1, cacheWrite: 0 },
      stopReason: "stop",
      timestamp: Date.now(),
    } as any;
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

function setup(options: SetupOptions = {}) {
  const registryDir = makeTempRegistryCopy(cleanups);
  const tenants = makeTempTenants(cleanups);
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "mango-phase2a-config-"));
  cleanups.push(() => fs.rmSync(configDir, { recursive: true, force: true }));
  const configPath = path.join(configDir, "mkt.config.yaml");
  const lines = [
    "version: 1",
    "providers:",
    "  p2a-custom:",
    "    baseUrl: http://127.0.0.1:1/v1",
    "    custom_models:",
    "      - id: m-ws",
    "      - id: m-chat",
    "      - id: m-vision",
    "        vision: true",
    "      - id: m-exec",
    "      - id: m-review",
    "      - id: m-a2a",
  ];
  const assistantModel =
    options.assistantModel === undefined
      ? { provider: "p2a-custom", model: "m-ws" }
      : options.assistantModel;
  if (assistantModel) {
    lines.push(
      "assistant_model:",
      `  provider: ${assistantModel.provider}`,
      `  model: ${assistantModel.model}`,
      "  thinking: off",
    );
  }
  fs.writeFileSync(configPath, `${lines.join("\n")}\n`, "utf8");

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
    expect(off.body.resolved_route.fingerprint_domain).toBe("assistant-harness-route-v1");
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
    expect(ctx.body.resolved_route.fingerprint_domain).toBe("assistant-harness-route-v1");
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
    expect(rows[0].estimated_usd).toBeNull();
    expect(rows[0].cost_unknown).toBe(1);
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
    expect(rows[0].estimated_usd).toBeNull();
    expect(rows[0].cost_unknown).toBe(1);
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
    // 帶 botId 的 bot-aware apply → 同一 route 驗證通過
    const applied = await postApply(app, { ...applyBase, botId: "role:copywriter" });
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
    expect(offCtx.body.resolved_route.fingerprint_domain).toBe("assistant-harness-route-v1");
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
