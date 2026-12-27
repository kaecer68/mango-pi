/**
 * Custom bot tombstone／生命週期（proposal §12.9；Phase 2C 補完）。
 * pre-cutover 與 cutover 後都要：刪除自訂角色 → status=deleted tombstone bot、
 * bot_revisions/audit/conversation 歷史保留、deleted bot 永不執行且回 BOT_UNAVAILABLE、
 * 不影響其他 bot；同一 slug 重建可清除 tombstone。
 * 全部隔離 temp tenants + temp registry；零真實 provider。
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createUiApp } from "../ui/server";
import { cutoffLegacyProposalsForCutover, applyBotCutover } from "../core/runtime/bot-cutover";
import { runBotProjectionSeed } from "../core/runtime/bot-projection";
import { loadBotEntry } from "../core/runtime/bot-registry";
import { botIdSafeDir } from "../core/runtime/bot-id";
import { resolveBotModel } from "../core/runtime/bot-model";
import { resolveBotRouterTarget, BotRouterError } from "../core/runtime/bot-router-context";
import { HeadlessBotModelError, headlessProviderOptions, resolveHeadlessRoleModel } from "../core/runtime/bot-headless";
import { saveProviderCredential } from "../core/runtime/credentials-store";
import {
  CUSTOM_PROVIDER_MODELS,
  json,
  makeTempConfig,
  makeTempRegistryCopy,
  makeTempTenants,
  writeTenantRoleOverride,
} from "./helpers/bot-test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

interface Fixture {
  registryDir: string;
  tenants: ReturnType<typeof makeTempTenants>;
  tenantsRoot: string;
  tenantDir: string;
  configPath: string;
  credentialsPath: string;
}

function setup(): Fixture {
  const registryDir = makeTempRegistryCopy(cleanups);
  const tenants = makeTempTenants(cleanups);
  const tenantsRoot = tenants.tenantsRoot;
  const configPath = makeTempConfig(cleanups, {
    models: CUSTOM_PROVIDER_MODELS,
    assistant_model: { provider: "custom-openai", model: "m-primary", thinking: "off" },
  });
  const credentialsPath = path.join(tenants.tempRoot, "creds.json");
  saveProviderCredential("custom-openai", "sk-placeholder-not-real", credentialsPath);
  writeTenantRoleOverride(tenantsRoot, "demo-tenant", "copywriter", {
    provider: "custom-openai",
    model: "m-chat",
    thinking: "off",
  });
  const seed = runBotProjectionSeed({ registryDir, tenantsRoot, configPath });
  expect(seed.verified).toBe(true);
  return {
    registryDir,
    tenants,
    tenantsRoot,
    tenantDir: path.join(tenantsRoot, "demo-tenant"),
    configPath,
    credentialsPath,
  };
}

function makeApp(f: Fixture, responderCalls: { n: number } = { n: 0 }) {
  return createUiApp({
    tenantsRoot: f.tenantsRoot,
    registryDir: f.registryDir,
    configPath: f.configPath,
    credentialsPath: f.credentialsPath,
    providerCenterEnv: {},
    serveSpa: false,
    botChatResponder: async (input) => {
      responderCalls.n += 1;
      return {
        text: `echo:${input.message}`,
        responder_mode: "model",
        usage: { input_tokens: 10, cached_tokens: 1, output_tokens: 5, estimated_usd: 0.01 },
      };
    },
  });
}

function applyCutover(f: Fixture) {
  cutoffLegacyProposalsForCutover({ tenantsRoot: f.tenantsRoot, operator: "tombstone-test" });
  return applyBotCutover({
    registryDir: f.registryDir,
    tenantsRoot: f.tenantsRoot,
    configPath: f.configPath,
    confirm: true,
    operator: "tombstone-test",
  });
}

function queryRows(tenantDir: string, sql: string, params: unknown[] = []): any[] {
  const dbFile = path.join(tenantDir, "assets", "catalog.db");
  if (!fs.existsSync(dbFile)) return [];
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    return db.prepare(sql).all(...(params as any[])) as any[];
  } finally {
    db.close();
  }
}

async function createCustomRole(app: ReturnType<typeof createUiApp>, slug: string) {
  const res = await app.request("/api/roles", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tenant: "demo-tenant",
      slug,
      display_name: `自訂 ${slug}`,
      schema: "positioning.schema.json",
      model_binding: { provider: "custom-openai", model: "m-custom", thinking: "off" },
      skills: ["copywriting"],
      capabilities: { tools: ["read_input"], proposal_kinds: ["update_s4_copy"] },
    }),
  });
  expect(res.status).toBe(200);
  return json(res);
}

async function expectDeletedBotLifecycle(f: Fixture, app: ReturnType<typeof createUiApp>, slug: string, responderCalls: { n: number }) {
  const botId = `role:${slug}`;
  const botDir = path.join(f.tenantDir, "overrides", "bots", botIdSafeDir(botId));
  // 刪除前先建立對話與一則 chat（歷史必須保留）
  const convRes = await app.request(`/api/bots/${encodeURIComponent(botId)}/conversations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tenant: "demo-tenant", scope_kind: "tenant", title: "before delete" }),
  });
  expect(convRes.status).toBe(200);
  const conv = (await json(convRes)).conversation;
  const chatBefore = await app.request(`/api/bots/${encodeURIComponent(botId)}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tenant: "demo-tenant",
      conversation_id: conv.conversation_id,
      message: "hello before delete",
      idempotency_key: `pre-${slug}`,
    }),
  });
  expect(chatBefore.status).toBe(200);
  expect(responderCalls.n).toBe(1);

  // 刪除自訂角色 → tombstone
  const deleted = await app.request(`/api/roles/${slug}?tenant=demo-tenant`, { method: "DELETE" });
  expect(deleted.status).toBe(200);

  // 1) 角色 authority 已刪；bot 目錄留 tombstone marker、可寫 override 移除
  expect(fs.existsSync(path.join(f.tenantDir, "overrides", "roles", slug))).toBe(false);
  expect(fs.existsSync(path.join(botDir, "bot.override.yaml"))).toBe(false);
  expect(fs.existsSync(path.join(botDir, "bot.tombstone.json"))).toBe(true);

  // 2) loader 由 bot_revisions deleted snapshot 載入 status=deleted
  const entry = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId })!;
  expect(entry.available).toBe(true);
  if (entry.available) {
    expect(entry.bot.status).toBe("deleted");
    expect(entry.bot.role_ref).toBe(slug);
    expect(entry.bot.display_name).toBe(`自訂 ${slug}`);
    expect(entry.bot.config.model_binding?.model).toBe("m-custom");
    expect(entry.bot.config.capabilities).toBeTruthy();
  }

  // 3) revision 保留且最後一份為 deleted sanitized snapshot；audit 有 tombstoned
  const revisions = queryRows(
    f.tenantDir,
    "SELECT * FROM bot_revisions WHERE bot_id = ? ORDER BY first_seen_at ASC, rowid ASC",
    [botId],
  );
  expect(revisions.length).toBeGreaterThan(0);
  const snapshots = revisions.map((row) => JSON.parse(row.sanitized_snapshot_json));
  expect(snapshots.some((snap) => snap.status !== "deleted")).toBe(true);
  const deletedSnapshot = snapshots[snapshots.length - 1];
  expect(deletedSnapshot.status).toBe("deleted");
  expect(deletedSnapshot.role_ref).toBe(slug);
  expect(deletedSnapshot.display_name).toBe(`自訂 ${slug}`);
  expect(deletedSnapshot.config.model_binding.model).toBe("m-custom");
  expect(Array.isArray(deletedSnapshot.config.capabilities.tools)).toBe(true);
  expect(Array.isArray(deletedSnapshot.config.capabilities.proposal_kinds)).toBe(true);
  const audits = queryRows(
    f.tenantDir,
    "SELECT * FROM bot_audit_log WHERE tenant_id = ? AND bot_id = ? AND action = ?",
    ["demo-tenant", botId, "bot_tombstoned"],
  );
  expect(audits.length).toBe(1);

  // 4) 歷史 conversation/messages 仍可查（bot 已 deleted 但不影響稽核）
  const listRes = await app.request(
    `/api/bots/${encodeURIComponent(botId)}/conversations?tenant=demo-tenant`,
  );
  expect(listRes.status).toBe(200);
  const listed = await json(listRes);
  expect(listed.conversations.some((row: any) => row.conversation_id === conv.conversation_id)).toBe(true);
  const messagesRes = await app.request(
    `/api/bots/${encodeURIComponent(botId)}/conversations/${conv.conversation_id}/messages?tenant=demo-tenant`,
  );
  expect(messagesRes.status).toBe(200);
  const messages = await json(messagesRes);
  expect(messages.messages.length).toBe(2);
  expect(messages.messages.some((row: any) => row.role === "assistant")).toBe(true);

  // 5) deleted bot 永不執行：chat 409 BOT_UNAVAILABLE，零 responder 呼叫、零新請求列
  const callsBefore = responderCalls.n;
  const requestsBefore = queryRows(f.tenantDir, "SELECT COUNT(*) AS n FROM bot_chat_requests")[0].n;
  const chatAfter = await app.request(`/api/bots/${encodeURIComponent(botId)}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tenant: "demo-tenant",
      conversation_id: conv.conversation_id,
      message: "should not run",
      idempotency_key: `post-${slug}`,
    }),
  });
  expect(chatAfter.status).toBe(409);
  expect((await json(chatAfter)).code).toBe("BOT_UNAVAILABLE");
  expect(responderCalls.n).toBe(callsBefore);
  expect(queryRows(f.tenantDir, "SELECT COUNT(*) AS n FROM bot_chat_requests")[0].n).toBe(requestsBefore);

  // 新 conversation 也拒絕（BOT_UNAVAILABLE）
  const newConv = await app.request(`/api/bots/${encodeURIComponent(botId)}/conversations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tenant: "demo-tenant", scope_kind: "tenant" }),
  });
  expect(newConv.status).toBe(409);
  expect((await json(newConv)).code).toBe("BOT_UNAVAILABLE");

  // 6) 所有 purpose 的 resolver 都 unavailable BOT_UNAVAILABLE / detail BOT_DELETED
  const providerOptions = {
    configPath: f.configPath,
    credentialsPath: f.credentialsPath,
    env: {},
  };
  for (const purpose of ["chat", "execute", "review", "a2a_summary"] as const) {
    const resolution = resolveBotModel({
      tenant: "demo-tenant",
      botId,
      purpose,
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      providerOptions,
    });
    expect(resolution.available).toBe(false);
    if (!resolution.available) {
      expect(resolution.reason_code).toBe("BOT_UNAVAILABLE");
      expect(resolution.detail_code).toBe("BOT_DELETED");
      expect(resolution.effective_bot_digest).toBeTruthy();
    }
  }
  // router context fail closed
  let routerErr: any = null;
  try {
    resolveBotRouterTarget({
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      botId,
      legacy: false,
    });
  } catch (error) {
    routerErr = error;
  }
  expect(routerErr).toBeInstanceOf(BotRouterError);
  expect(routerErr.code).toBe("BOT_UNAVAILABLE");
  expect(routerErr.detailCode).toBe("BOT_DELETED");
  // headless fail closed（零 provider）
  let headlessErr: any = null;
  try {
    resolveHeadlessRoleModel({
      tenantId: "demo-tenant",
      roleRef: slug,
      purpose: "execute",
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      execution_context: {
        role_overlay_text: "",
        role_profile_record: {},
        compiled_skills: [],
      },
      providerOptions: headlessProviderOptions({}),
    });
  } catch (error) {
    headlessErr = error;
  }
  expect(headlessErr).toBeInstanceOf(HeadlessBotModelError);
  expect(headlessErr.code).toBe("BOT_UNAVAILABLE");
  expect(headlessErr.detailCode).toBe("BOT_DELETED");

  // 7) 其他 bot 不受影響
  const other = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId: "role:copywriter" })!;
  expect(other.available).toBe(true);
  if (other.available) expect(other.bot.status).toBe("active");
  const otherResolved = resolveBotModel({
    tenant: "demo-tenant",
    botId: "role:copywriter",
    purpose: "chat",
    registryDir: f.registryDir,
    tenantDir: f.tenantDir,
    providerOptions,
  });
  expect(otherResolved.available).toBe(true);
}

describe("§12.9 custom bot tombstone（pre-cutover / post-cutover）", () => {
  it("pre-cutover：刪除自訂角色 → tombstone、歷史/revision/audit 保留、BOT_UNAVAILABLE、零 provider", async () => {
    const f = setup();
    const calls = { n: 0 };
    const app = makeApp(f, calls);
    await createCustomRole(app, "custom-tomb-pre");
    await expectDeletedBotLifecycle(f, app, "custom-tomb-pre", calls);
  }, 30000);

  it("cutover 後：刪除自訂角色走同一 tombstone 生命週期（bot store 權威）", async () => {
    const f = setup();
    const cut = applyCutover(f);
    expect(cut.state.status).toBe("cutover");
    const calls = { n: 0 };
    const app = makeApp(f, calls);
    await createCustomRole(app, "custom-tomb-post");
    await expectDeletedBotLifecycle(f, app, "custom-tomb-post", calls);
    const deleted = await app.request("/api/roles/custom-tomb-post?tenant=demo-tenant", { method: "DELETE" });
    // 已刪除不可再次刪除（404），且不可復活
    expect(deleted.status).toBe(404);
  }, 30000);

  it("同一 slug 重建角色：清除 tombstone marker，bot 回到 active 可用", async () => {
    const f = setup();
    const calls = { n: 0 };
    const app = makeApp(f, calls);
    await createCustomRole(app, "custom-reuse");
    const del = await app.request("/api/roles/custom-reuse?tenant=demo-tenant", { method: "DELETE" });
    expect(del.status).toBe(200);
    const botId = "role:custom-reuse";
    const botDir = path.join(f.tenantDir, "overrides", "bots", botIdSafeDir(botId));
    expect(fs.existsSync(path.join(botDir, "bot.tombstone.json"))).toBe(true);

    await createCustomRole(app, "custom-reuse");
    expect(fs.existsSync(path.join(botDir, "bot.tombstone.json"))).toBe(false);
    expect(fs.existsSync(path.join(botDir, "bot.override.yaml"))).toBe(true);
    const entry = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId })!;
    expect(entry.available).toBe(true);
    if (entry.available) expect(entry.bot.status).toBe("active");
    const resolved = resolveBotModel({
      tenant: "demo-tenant",
      botId,
      purpose: "chat",
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      providerOptions: {
        configPath: f.configPath,
        credentialsPath: f.credentialsPath,
        env: {},
      },
    });
    expect(resolved.available).toBe(true);
  }, 30000);

  it("restore-defaults clear_custom：被移除的自訂角色也轉 tombstone（不是 BOT_NOT_FOUND）", async () => {
    const f = setup();
    const app = makeApp(f);
    await createCustomRole(app, "custom-restored");
    const restored = await app.request("/api/roles/restore-defaults", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", clear_custom: true }),
    });
    expect(restored.status).toBe(200);
    const botId = "role:custom-restored";
    const entry = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId })!;
    expect(entry.available).toBe(true);
    if (entry.available) expect(entry.bot.status).toBe("deleted");
    const resolution = resolveBotModel({
      tenant: "demo-tenant",
      botId,
      purpose: "chat",
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
    });
    expect(resolution.available).toBe(false);
    if (!resolution.available) expect(resolution.reason_code).toBe("BOT_UNAVAILABLE");
  }, 30000);
});
