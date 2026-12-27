/**
 * Phase 1 Projection / seed / write hooks 測試（proposal §12.5、§12.9；§13 I1/I2/I6/I10/I11/I12、A7/I8、A5）。
 * 全部使用 temp tenants / temp registry / temp config；零真實 provider 呼叫。
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createUiApp } from "../ui/server";
import { loadMktConfig } from "../core/runtime/agent-factory";
import { peekAssistantModelBinding } from "../core/runtime/model-binding";
import { resolveBotModel } from "../core/runtime/bot-model";
import { findBotEntry, loadBotEntry, loadBotRegistry } from "../core/runtime/bot-registry";
import { botIdSafeDir } from "../core/runtime/bot-id";
import {
  repairPendingProjections,
  runBotProjectionSeed,
  verifyRoleBotProjection,
  type ProjectionFaultHook,
} from "../core/runtime/bot-projection";
import { loadEffectiveRoleProfile } from "../core/engine/override-resolver";
import { resolveRoleModelBinding } from "../core/runtime/model-binding";
import { repoRoot } from "./helpers/test-utils";
import {
  createCampaignStub,
  json,
  makeTempConfig,
  makeTempRegistryCopy,
  makeTempTenants,
  makeSecondTenantCopy,
  writeTenantRoleOverride,
} from "./helpers/bot-test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function setup(options: { assistant_model?: { provider: string; model: string } } = {}) {
  const regDir = makeTempRegistryCopy(cleanups);
  const tenants = makeTempTenants(cleanups);
  const configPath = makeTempConfig(cleanups, {
    assistant_model: options.assistant_model,
  });
  const credentialsPath = path.join(tenants.tempRoot, "no-creds.json");
  const providerOptions = {
    configPath,
    credentialsPath,
    env: {} as Record<string, string | undefined>,
  };
  const tenantDir = path.join(tenants.tenantsRoot, "demo-tenant");
  return { regDir, tenants, configPath, credentialsPath, providerOptions, tenantDir };
}

function projectBotModel(
  ctx: ReturnType<typeof setup>,
  botId: string,
  purpose: "chat" | "execute" | "review" | "a2a_summary" = "chat",
  tenant = "demo-tenant",
) {
  return resolveBotModel({
    tenant,
    botId,
    purpose,
    registryDir: ctx.regDir,
    tenantDir: path.join(ctx.tenants.tenantsRoot, tenant),
    providerOptions: ctx.providerOptions,
  });
}

describe("seed / migration（§12.5；I1/I6）", () => {
  it("逐 tenant 列舉、產 inventory、可重跑 idempotent，前後 effective 模型一致", () => {
    const f = setup({ assistant_model: { provider: "custom-openai", model: "m-chat" } });
    const first = runBotProjectionSeed({
      registryDir: f.regDir,
      tenantsRoot: f.tenants.tenantsRoot,
      configPath: f.configPath,
    });
    expect(first.verified).toBe(true);
    expect(first.mismatches).toEqual([]);
    expect(first.pending_rebuild).toEqual([]);
    const inventoryPath = path.join(f.tenantDir, "overrides", "bots", "inventory.json");
    expect(fs.existsSync(inventoryPath)).toBe(true);
    const inventory = JSON.parse(fs.readFileSync(inventoryPath, "utf8")) as {
      tenant: string;
      bots: Array<{ bot_id: string; available: boolean; purposes?: Record<string, unknown> }>;
    };
    expect(inventory.tenant).toBe("demo-tenant");
    expect(inventory.bots.length).toBeGreaterThanOrEqual(15);
    const copy = inventory.bots.find((bot) => bot.bot_id === "role:copywriter")!;
    expect(copy.available).toBe(true);
    expect(copy.purposes?.chat).toBeTruthy();
    expect(JSON.stringify(inventory)).not.toMatch(/api_key|secret|password/i);

    // workspace-assistant 投影來自 assistant_model
    const ws = projectBotModel(f, "workspace-assistant", "chat");
    expect(ws.available).toBe(true);
    if (ws.available) expect(ws.model.model).toBe("m-chat");

    // 正式 registry 不再硬寫角色 model_binding：初始角色 bot 為 unconfigured（等待人工選擇）。
    const roleProfile = loadEffectiveRoleProfile(f.regDir, "copywriter", f.tenantDir).profile;
    expect((roleProfile as any).model_binding ?? null).toBeNull();
    const entry = loadBotEntry({ registryDir: f.regDir, tenantDir: f.tenantDir, botId: "role:copywriter" })!;
    expect(entry.available).toBe(true);
    if (entry.available) expect(entry.bot.config.model_binding).toBeNull();
    const resolved = projectBotModel(f, "role:copywriter", "execute");
    expect(resolved.available).toBe(false);
    if (!resolved.available) expect(resolved.reason_code).toBe("BOT_MODEL_NOT_CONFIGURED");

    // 重跑 idempotent：不再寫入
    const second = runBotProjectionSeed({
      registryDir: f.regDir,
      tenantsRoot: f.tenants.tenantsRoot,
      configPath: f.configPath,
    });
    expect(second.verified).toBe(true);
    expect(second.base_written).toEqual([]);
    expect(second.tenant_written).toEqual([]);
  });

  it("兩個 tenant 對同一 role 有不同 override → 各自投影保持各自原值（I6）", () => {
    const f = setup();
    makeSecondTenantCopy(f.tenants.tenantsRoot, "tenant-b");
    writeTenantRoleOverride(f.tenants.tenantsRoot, "demo-tenant", "copywriter", {
      provider: "custom-openai",
      model: "m-primary",
    });
    writeTenantRoleOverride(f.tenants.tenantsRoot, "tenant-b", "copywriter", {
      provider: "custom-openai",
      model: "m-custom",
    });
    const result = runBotProjectionSeed({
      registryDir: f.regDir,
      tenantsRoot: f.tenants.tenantsRoot,
      configPath: f.configPath,
    });
    expect(result.verified).toBe(true);
    expect(result.mismatches).toEqual([]);
    const a = projectBotModel(f, "role:copywriter", "chat", "demo-tenant");
    const b = projectBotModel(f, "role:copywriter", "chat", "tenant-b");
    expect(a.available && b.available).toBe(true);
    if (a.available && b.available) {
      expect(a.model.model).toBe("m-primary");
      expect(b.model.model).toBe("m-custom");
    }
    const roleA = loadEffectiveRoleProfile(f.regDir, "copywriter", f.tenantDir).profile;
    const roleB = loadEffectiveRoleProfile(
      f.regDir,
      "copywriter",
      path.join(f.tenants.tenantsRoot, "tenant-b"),
    ).profile;
    expect((roleA.model_binding as any).model).toBe("m-primary");
    expect((roleB.model_binding as any).model).toBe("m-custom");
  });

  it("custom role 建立帶 binding 並投影（I2）", async () => {
    const f = setup();
    const app = createUiApp({
      tenantsRoot: f.tenants.tenantsRoot,
      registryDir: f.regDir,
      configPath: f.configPath,
      serveSpa: false,
    });
    const res = await app.request("/api/roles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        slug: "custom-bot",
        schema: "positioning.schema.json",
        display_name: "自訂 Bot 角色",
        model_binding: { provider: "custom-openai", model: "m-custom", thinking: "low" },
      }),
    });
    expect(res.status).toBe(200);
    const profileFile = path.join(f.tenantDir, "overrides", "roles", "custom-bot", "profile.yaml");
    const profile = loadEffectiveRoleProfile(f.regDir, "custom-bot", f.tenantDir).profile;
    expect((profile.model_binding as any).model).toBe("m-custom");
    expect(fs.existsSync(profileFile)).toBe(true);
    const entry = loadBotEntry({ registryDir: f.regDir, tenantDir: f.tenantDir, botId: "role:custom-bot" })!;
    expect(entry.available).toBe(true);
    if (entry.available) {
      expect(entry.bot.config.model_binding?.model).toBe("m-custom");
      expect(entry.bot.config.role_ref).toBe("custom-bot");
    }
    const resolved = projectBotModel(f, "role:custom-bot", "chat");
    expect(resolved.available).toBe(true);
    if (resolved.available) expect(resolved.model.model).toBe("m-custom");
    // 投影檔存在
    expect(
      fs.existsSync(
        path.join(f.tenantDir, "overrides", "bots", botIdSafeDir("role:custom-bot"), "bot.override.yaml"),
      ),
    ).toBe(true);

    // strict binding：max_tokens 1.5 → 400 INVALID_MODEL_BINDING，且不建立 role 目錄
    const bad = await app.request("/api/roles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        slug: "bad-binding-role",
        schema: "positioning.schema.json",
        model_binding: { provider: "custom-openai", model: "m-custom", max_tokens: 1.5 },
      }),
    });
    expect(bad.status).toBe(400);
    expect((await json(bad)).code).toBe("INVALID_MODEL_BINDING");
    expect(fs.existsSync(path.join(f.tenantDir, "overrides", "roles", "bad-binding-role"))).toBe(false);

    const missing = await app.request("/api/roles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        slug: "no-binding-role",
        schema: "positioning.schema.json",
      }),
    });
    expect(missing.status).toBe(400);
    expect((await json(missing)).code).toBe("MODEL_BINDING_REQUIRED");
  });
});

describe("Phase 1 寫入矩陣（I10）：舊 Team / composer / orchestrator / custom", () => {
  it("舊 Team 改 copywriter 模型 → role profile、舊 resolver 與新 bot resolver 立即一致；直接 PUT bot 模型回 BOT_CUTOVER_REQUIRED", async () => {
    const f = setup();
    const app = createUiApp({
      tenantsRoot: f.tenants.tenantsRoot,
      registryDir: f.regDir,
      configPath: f.configPath,
      serveSpa: false,
    });
    const before = await json(await app.request("/api/roles/detail?tenant=demo-tenant&ref=copywriter"));
    const patch = await app.request("/api/roles/copywriter", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        expected_sha256: before.role.sha256,
        patch: {
          model_binding: { provider: "custom-openai", model: "m-custom", thinking: "medium", max_tokens: 1024 },
        },
      }),
    });
    expect(patch.status).toBe(200);
    const role = await json(await app.request("/api/roles/detail?tenant=demo-tenant&ref=copywriter"));
    expect(role.role.model_binding).toEqual({
      provider: "custom-openai",
      model: "m-custom",
      thinking: "medium",
      max_tokens: 1024,
    });
    // 舊執行路徑的 resolver（headless maker/checker 使用同一 loadEffectiveRoleProfile + resolveRoleModelBinding）
    const legacyResolved = resolveRoleModelBinding(
      "copywriter",
      loadEffectiveRoleProfile(f.regDir, "copywriter", f.tenantDir).profile,
      loadMktConfig(f.configPath),
    );
    expect(legacyResolved.model.provider).toBe("custom-openai");
    expect(legacyResolved.model.id).toBe("m-custom");
    expect(legacyResolved.thinking).toBe("medium");
    // 新 bot resolver 立即看到同一值
    const chat = projectBotModel(f, "role:copywriter", "chat");
    const execute = projectBotModel(f, "role:copywriter", "execute");
    expect(chat.available && execute.available).toBe(true);
    if (chat.available && execute.available) {
      expect(chat.model.provider).toBe("custom-openai");
      expect(chat.model.model).toBe("m-custom");
      expect(chat.model.thinking).toBe("medium");
      expect(chat.model.max_tokens).toBe(1024);
      expect(execute.model.model).toBe("m-custom");
    }
    // GET bot detail 也一致
    const detail = await json(await app.request("/api/bots/role%3Acopywriter?tenant=demo-tenant"));
    expect(detail.bot.models.chat.available).toBe(true);
    expect(detail.bot.models.chat.model.model).toBe("m-custom");
    expect(detail.bot.projection).toBe("derived_readonly");
    // revisions 有記錄
    const revisions = await json(await app.request("/api/bots/role%3Acopywriter/revisions?tenant=demo-tenant"));
    expect(revisions.revisions.length).toBeGreaterThanOrEqual(1);
    expect(
      revisions.revisions.some(
        (row: any) => row.effective_bot_digest === detail.bot.effective_bot_digest,
      ),
    ).toBe(true);

    // 直接 PUT role bot 模型 → 409 BOT_CUTOVER_REQUIRED（權威未變）
    const cut = await app.request("/api/bots/role%3Acopywriter", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        model_binding: { provider: "custom-openai", model: "m-chat" },
      }),
    });
    expect(cut.status).toBe(409);
    expect((await json(cut)).code).toBe("BOT_CUTOVER_REQUIRED");
    const cut2 = await app.request("/api/bots/role%3Acopywriter/model", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", model_binding: { provider: "custom-openai", model: "m-chat" } }),
    });
    expect(cut2.status).toBe(409);
    expect((await json(cut2)).code).toBe("BOT_CUTOVER_REQUIRED");
    // 其他欄位不可改
    const other = await app.request("/api/bots/role%3Acopywriter", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", description: "我想改說明" }),
    });
    expect(other.status).toBe(403);
    expect((await json(other)).code).toBe("BOT_NOT_OVERRIDABLE");
    // 模型權威仍為剛才 PATCH 的值
    const still = projectBotModel(f, "role:copywriter", "chat");
    expect(still.available && still.model.model).toBe("m-custom");
  });

  it("workspace-assistant model-only：只寫舊 assistant_model 再投影；未知欄位 400；purpose_overrides 409；PUT 403", async () => {
    const f = setup();
    const app = createUiApp({
      tenantsRoot: f.tenants.tenantsRoot,
      registryDir: f.regDir,
      configPath: f.configPath,
      serveSpa: false,
    });
    const res = await app.request("/api/bots/workspace-assistant/model", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        model_binding: { provider: "custom-openai", model: "m-chat", thinking: "low" },
      }),
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.model_binding.model).toBe("m-chat");
    // 舊權威 assistant_model 已寫入
    const legacy = peekAssistantModelBinding(loadMktConfig(f.configPath));
    expect(legacy?.provider).toBe("custom-openai");
    expect(legacy?.model).toBe("m-chat");
    expect(legacy?.thinking).toBe("low");
    // 投影一致
    const ws = projectBotModel(f, "workspace-assistant", "chat");
    expect(ws.available).toBe(true);
    if (ws.available) {
      expect(ws.model.model).toBe("m-chat");
      expect(ws.model.provider).toBe("custom-openai");
    }
    expect(
      fs.existsSync(
        path.join(f.tenantDir, "overrides", "bots", botIdSafeDir("workspace-assistant"), "bot.override.yaml"),
      ),
    ).toBe(true);

    const unknown = await app.request("/api/bots/workspace-assistant/model", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        model_binding: { provider: "custom-openai", model: "m-chat" },
        description: "not allowed",
      }),
    });
    expect(unknown.status).toBe(400);
    expect((await json(unknown)).code).toBe("UNKNOWN_FIELD");

    const purpose = await app.request("/api/bots/workspace-assistant/model", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        purpose_overrides: { chat: { provider: "custom-openai", model: "m-primary" } },
      }),
    });
    expect(purpose.status).toBe(409);
    expect((await json(purpose)).code).toBe("BOT_CUTOVER_REQUIRED");

    const put = await app.request("/api/bots/workspace-assistant", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", model_binding: { provider: "custom-openai", model: "m-chat" } }),
    });
    expect(put.status).toBe(403);
    expect((await json(put)).code).toBe("BOT_NOT_OVERRIDABLE");

    const disabled = await app.request("/api/bots/workspace-assistant/model", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        model_binding: { provider: "custom-openai", model: "m-not-enabled" },
      }),
    });
    expect(disabled.status).toBe(409);
    expect((await json(disabled)).code).toBe("MODEL_DISABLED");

    const invalid = await app.request("/api/bots/workspace-assistant/model", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        model_binding: { provider: "custom-openai", model: "m-chat", max_tokens: 1.5 },
      }),
    });
    expect(invalid.status).toBe(400);
    expect((await json(invalid)).code).toBe("INVALID_MODEL_BINDING");
  });

  it("composer（PUT /api/setup/model-slots）寫 assistant_model 後投影同步、舊 assistant 與 projection 一致", async () => {
    const f = setup();
    const app = createUiApp({
      tenantsRoot: f.tenants.tenantsRoot,
      registryDir: f.regDir,
      configPath: f.configPath,
      serveSpa: false,
    });
    const res = await app.request("/api/setup/model-slots", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        assistant_model: { provider: "custom-openai", model: "m-primary", thinking: "off" },
      }),
    });
    expect(res.status).toBe(200);
    const legacy = peekAssistantModelBinding(loadMktConfig(f.configPath));
    expect(legacy?.model).toBe("m-primary");
    const ws = projectBotModel(f, "workspace-assistant", "chat");
    expect(ws.available).toBe(true);
    if (ws.available) {
      expect(ws.model.provider).toBe(legacy?.provider);
      expect(ws.model.model).toBe(legacy?.model);
    }
  });

  it("orchestrator model-only（A7/I8）：初始 unconfigured → 設定後可用；改其他欄位 403；未知欄位 400", async () => {
    const f = setup();
    const app = createUiApp({
      tenantsRoot: f.tenants.tenantsRoot,
      registryDir: f.regDir,
      configPath: f.configPath,
      serveSpa: false,
    });
    const before = await json(await app.request("/api/bots/orchestrator?tenant=demo-tenant"));
    expect(before.bot.models.chat.available).toBe(false);
    expect(before.bot.models.chat.reason_code).toBe("BOT_MODEL_NOT_CONFIGURED");
    const beforeResolve = projectBotModel(f, "orchestrator", "chat");
    expect(beforeResolve.available).toBe(false);

    const set = await app.request("/api/bots/orchestrator/model", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        model_binding: { provider: "custom-openai", model: "m-primary", thinking: "low" },
        purpose_overrides: { chat: { provider: "custom-openai", model: "m-chat" } },
      }),
    });
    expect(set.status).toBe(200);
    const setBody = await json(set);
    expect(setBody.model_binding.model).toBe("m-primary");
    expect(setBody.models.chat.available).toBe(true);
    expect(setBody.models.chat.model.model).toBe("m-chat");
    expect(setBody.models.chat.model.model_source).toBe("bot_purpose_override");
    const after = await json(await app.request("/api/bots/orchestrator?tenant=demo-tenant"));
    expect(after.bot.models.chat.available).toBe(true);
    expect(after.bot.models.chat.model.model).toBe("m-chat");

    // 清除 chat override（null）→ 落到 primary
    const clear = await app.request("/api/bots/orchestrator/model", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", purpose_overrides: { chat: null } }),
    });
    expect(clear.status).toBe(200);
    const cleared = await json(clear);
    expect(cleared.models.chat.model.model).toBe("m-primary");
    expect(cleared.models.chat.model.model_source).toBe("bot_primary");

    const unknown = await app.request("/api/bots/orchestrator/model", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", description: "x" }),
    });
    expect(unknown.status).toBe(400);
    expect((await json(unknown)).code).toBe("UNKNOWN_FIELD");

    const forbidden = await app.request("/api/bots/orchestrator", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", description: "x" }),
    });
    expect(forbidden.status).toBe(403);
    expect((await json(forbidden)).code).toBe("BOT_NOT_OVERRIDABLE");

    const disabled = await app.request("/api/bots/orchestrator/model", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", model_binding: { provider: "custom-openai", model: "nope" } }),
    });
    expect(disabled.status).toBe(409);
    expect((await json(disabled)).code).toBe("MODEL_DISABLED");

    const invalid = await app.request("/api/bots/orchestrator/model", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        model_binding: { provider: "custom-openai", model: "m-primary", thinking: "super" },
      }),
    });
    expect(invalid.status).toBe(400);
    expect((await json(invalid)).code).toBe("INVALID_MODEL_BINDING");
  });
});

describe("多檔 projection 兩階段：fault injection / 還原 / pending_rebuild（I11/I12）", () => {
  it("write_projection 失敗 → 還原舊權威、不留半寫、回 500 PROJECTION_WRITE_FAILED；之後可正常重試", async () => {
    const f = setup();
    let failOnce: string | null = "write_projection";
    const fault: ProjectionFaultHook = (stage) => {
      if (stage === failOnce) {
        failOnce = null;
        throw new Error(`injected fault at ${stage}`);
      }
    };
    const app = createUiApp({
      tenantsRoot: f.tenants.tenantsRoot,
      registryDir: f.regDir,
      configPath: f.configPath,
      serveSpa: false,
      botProjectionFault: fault,
    });
    const overrideFile = path.join(f.tenantDir, "overrides", "roles", "copywriter", "profile.override.yaml");
    const botOverrideFile = path.join(
      f.tenantDir,
      "overrides",
      "bots",
      botIdSafeDir("role:copywriter"),
      "bot.override.yaml",
    );
    const before = await json(await app.request("/api/roles/detail?tenant=demo-tenant&ref=copywriter"));
    const failed = await app.request("/api/roles/copywriter", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        expected_sha256: before.role.sha256,
        patch: { model_binding: { provider: "custom-openai", model: "m-primary" } },
      }),
    });
    expect(failed.status).toBe(500);
    expect((await json(failed)).code).toBe("PROJECTION_WRITE_FAILED");
    // 舊權威已還原（原本沒有 override 檔）
    expect(fs.existsSync(overrideFile)).toBe(false);
    expect(fs.existsSync(botOverrideFile)).toBe(false);
    const marker = path.join(path.dirname(botOverrideFile), "projection_state.json");
    expect(fs.existsSync(marker)).toBe(false);
    // bot 仍是原 base binding（正式 registry 初始未綁定；未寫入新投影）
    const still = loadBotEntry({ registryDir: f.regDir, tenantDir: f.tenantDir, botId: "role:copywriter" })!;
    expect(still.available).toBe(true);
    if (still.available) expect(still.bot.config.model_binding).toBeNull();
    // 舊團隊讀取也還原（未綁定）
    const roleAfterFail = await json(await app.request("/api/roles/detail?tenant=demo-tenant&ref=copywriter"));
    expect(roleAfterFail.role.model_binding ?? null).toBeNull();

    // 重試成功
    const retry = await app.request("/api/roles/copywriter", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        expected_sha256: roleAfterFail.role.sha256,
        patch: { model_binding: { provider: "custom-openai", model: "m-primary" } },
      }),
    });
    expect(retry.status).toBe(200);
    const ok = projectBotModel(f, "role:copywriter", "chat");
    expect(ok.available && ok.model.model).toBe("m-primary");
    expect(verifyRoleBotProjection({ registryDir: f.regDir, tenantDir: f.tenantDir, roleRef: "copywriter" }).config.model_binding?.model).toBe(
      "m-primary",
    );
  });

  it("restore 也失敗 → pending_rebuild marker 保留、loader quarantine；repairPendingProjections 重建後恢復", async () => {
    const f = setup();
    const fired = new Set<string>();
    const fault: ProjectionFaultHook = (stage) => {
      if ((stage === "write_projection" || stage === "restore") && !fired.has(stage)) {
        fired.add(stage);
        throw new Error(`injected fault at ${stage}`);
      }
    };
    const app = createUiApp({
      tenantsRoot: f.tenants.tenantsRoot,
      registryDir: f.regDir,
      configPath: f.configPath,
      serveSpa: false,
      botProjectionFault: fault,
    });
    const before = await json(await app.request("/api/roles/detail?tenant=demo-tenant&ref=copywriter"));
    const failed = await app.request("/api/roles/copywriter", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        expected_sha256: before.role.sha256,
        patch: { model_binding: { provider: "custom-openai", model: "m-primary" } },
      }),
    });
    expect(failed.status).toBe(500);
    expect((await json(failed)).code).toBe("PROJECTION_WRITE_FAILED");
    const botDir = path.join(f.tenantDir, "overrides", "bots", botIdSafeDir("role:copywriter"));
    expect(fs.existsSync(path.join(botDir, "projection_state.json"))).toBe(true);
    const quarantined = loadBotEntry({ registryDir: f.regDir, tenantDir: f.tenantDir, botId: "role:copywriter" })!;
    expect(quarantined.available).toBe(false);
    if (!quarantined.available) {
      expect(quarantined.reason_code).toBe("PROJECTION_PENDING_REBUILD");
      expect(quarantined.projection_state).toBe("pending_rebuild");
    }
    const apiView = await json(await app.request("/api/bots/role%3Acopywriter?tenant=demo-tenant"));
    expect(apiView.bot.available).toBe(false);
    expect(apiView.bot.quarantine_reason_code).toBe("PROJECTION_PENDING_REBUILD");

    // repair（下次啟動／重跑 provisioning）：由現行舊權威重建並驗證 → 清除 marker
    const repaired = repairPendingProjections({
      registryDir: f.regDir,
      tenantsRoot: f.tenants.tenantsRoot,
      configPath: f.configPath,
    });
    expect(repaired.repaired).toContain("demo-tenant:role:copywriter");
    expect(repaired.stillPending).toEqual([]);
    expect(fs.existsSync(path.join(botDir, "projection_state.json"))).toBe(false);
    const recovered = loadBotEntry({ registryDir: f.regDir, tenantDir: f.tenantDir, botId: "role:copywriter" })!;
    expect(recovered.available).toBe(true);
    if (recovered.available) expect(recovered.bot.config.model_binding?.model).toBe("m-primary");
  });

  it("engine scope PATCH 同步重建 base bot 投影與 tenant 驗證；DELETE/restore-defaults 同步 projection 狀態", async () => {
    const f = setup();
    const app = createUiApp({
      tenantsRoot: f.tenants.tenantsRoot,
      registryDir: f.regDir,
      configPath: f.configPath,
      serveSpa: false,
    });
    // engine scope：直接改 base role profile（需 confirm_engine_edit）
    const enginePatch = await app.request("/api/roles/copywriter", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "engine",
        confirm_engine_edit: true,
        patch: { model_binding: { provider: "custom-openai", model: "m-stage" } },
      }),
    });
    expect(enginePatch.status).toBe(200);
    const baseEntry = loadBotEntry({ registryDir: f.regDir, botId: "role:copywriter", baseOnly: true })!;
    expect(baseEntry.available).toBe(true);
    if (baseEntry.available) expect(baseEntry.bot.config.model_binding?.model).toBe("m-stage");
    const tenantEntry = loadBotEntry({ registryDir: f.regDir, tenantDir: f.tenantDir, botId: "role:copywriter" })!;
    expect(tenantEntry.available).toBe(true);
    if (tenantEntry.available) expect(tenantEntry.bot.config.model_binding?.model).toBe("m-stage");

    // DELETE builtin → disabled 寫入 role override + bot projection 狀態同步 disabled
    const del = await app.request("/api/roles/copywriter?tenant=demo-tenant", { method: "DELETE" });
    expect(del.status).toBe(200);
    const disabledEntry = loadBotEntry({ registryDir: f.regDir, tenantDir: f.tenantDir, botId: "role:copywriter" })!;
    expect(disabledEntry.available).toBe(true);
    if (disabledEntry.available) expect(disabledEntry.bot.config.status).toBe("disabled");

    // restore-defaults → override 移除 + projection 清除（bot 回到 base active）
    const restore = await app.request("/api/roles/restore-defaults", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant" }),
    });
    expect(restore.status).toBe(200);
    const restoredEntry = loadBotEntry({ registryDir: f.regDir, tenantDir: f.tenantDir, botId: "role:copywriter" })!;
    expect(restoredEntry.available).toBe(true);
    if (restoredEntry.available) expect(restoredEntry.bot.config.status).toBe("active");

    // custom role 建立後刪除 → bot 投影一併移除（不留 BOT_NOT_FOUND 半成品）
    const created = await app.request("/api/roles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        slug: "temp-bot",
        schema: "positioning.schema.json",
        model_binding: { provider: "custom-openai", model: "m-custom" },
      }),
    });
    expect(created.status).toBe(200);
    const customBotDir = path.join(f.tenantDir, "overrides", "bots", botIdSafeDir("role:temp-bot"));
    expect(fs.existsSync(customBotDir)).toBe(true);
    const deleted = await app.request("/api/roles/temp-bot?tenant=demo-tenant", { method: "DELETE" });
    expect(deleted.status).toBe(200);
    // 刪除後保留 tombstone（status=deleted；由 bot_revisions sanitized snapshot 載入）
    expect(fs.existsSync(customBotDir)).toBe(true);
    expect(fs.existsSync(path.join(customBotDir, "bot.override.yaml"))).toBe(false);
    expect(fs.existsSync(path.join(customBotDir, "bot.tombstone.json"))).toBe(true);
    const tomb = loadBotEntry({ registryDir: f.regDir, tenantDir: f.tenantDir, botId: "role:temp-bot" })!;
    expect(tomb.available).toBe(true);
    if (tomb.available) expect(tomb.bot.status).toBe("deleted");
  });

  it("composer 多 tenant workspace-assistant 投影：投影失敗 → config 還原、所有 tenant 投影還原", async () => {
    const f = setup();
    makeSecondTenantCopy(f.tenants.tenantsRoot, "tenant-b");
    let failOnce: string | null = "write_projection";
    const fault: ProjectionFaultHook = (stage) => {
      if (stage === failOnce) {
        failOnce = null;
        throw new Error("injected composer projection fault");
      }
    };
    const app = createUiApp({
      tenantsRoot: f.tenants.tenantsRoot,
      registryDir: f.regDir,
      configPath: f.configPath,
      serveSpa: false,
      botProjectionFault: fault,
    });
    const res = await app.request("/api/bots/workspace-assistant/model", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        model_binding: { provider: "custom-openai", model: "m-chat" },
      }),
    });
    expect(res.status).toBe(500);
    expect((await json(res)).code).toBe("PROJECTION_WRITE_FAILED");
    expect(peekAssistantModelBinding(loadMktConfig(f.configPath))).toBeUndefined();
    for (const tenant of ["demo-tenant", "tenant-b"]) {
      const overridePath = path.join(
        f.tenants.tenantsRoot,
        tenant,
        "overrides",
        "bots",
        botIdSafeDir("workspace-assistant"),
        "bot.override.yaml",
      );
      expect(fs.existsSync(overridePath)).toBe(false);
      expect(fs.existsSync(path.join(path.dirname(overridePath), "projection_state.json"))).toBe(false);
    }
  });
});
