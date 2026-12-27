/**
 * Phase 1 Bot API / conversation / chat 測試（proposal §6 / §11.4；§13 C1–C9、A5 read-only）。
 * 全部使用 temp tenants / temp registry / temp config + 注入 mock responder；零真實 provider 呼叫。
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { createUiApp } from "../ui/server";
import { CatalogDb } from "../core/db/catalog-db";
import { insertBotProposal } from "../core/db/bot-db";
import { runBotProjectionSeed } from "../core/runtime/bot-projection";
import { botIdSafeDir } from "../core/runtime/bot-id";
import {
  createCampaignStub,
  json,
  makeSecondTenantCopy,
  makeTempConfig,
  makeTempRegistryCopy,
  makeTempTenants,
  writeTenantBotOverride,
  writeTenantRoleOverride,
} from "./helpers/bot-test-utils";
import type { BotChatResponder, BotChatResponderInput } from "../core/runtime/bot-chat";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

type MockResult = Awaited<ReturnType<BotChatResponder>>;

function setup(options: {
  responder?: BotChatResponder | ((input: BotChatResponderInput) => MockResult);
  assistant_model?: { provider: string; model: string };
  harnessResponder?: (input: any) => any;
} = {}) {
  const regDir = makeTempRegistryCopy(cleanups);
  const tenants = makeTempTenants(cleanups);
  const configPath = makeTempConfig(cleanups, {
    assistant_model: options.assistant_model ?? { provider: "custom-openai", model: "m-chat" },
  });
  const credentialsPath = path.join(tenants.tempRoot, "no-creds.json");
  const seed = runBotProjectionSeed({
    registryDir: regDir,
    tenantsRoot: tenants.tenantsRoot,
    configPath,
  });
  const tenantDir = path.join(tenants.tenantsRoot, "demo-tenant");
  writeTenantRoleOverride(tenants.tenantsRoot, "demo-tenant", "copywriter", {
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    thinking: "low",
  });
  writeTenantBotOverride(tenants.tenantsRoot, "demo-tenant", "role:copywriter", [
    "model_binding:",
    "  provider: anthropic",
    "  model: claude-sonnet-4-5",
    "  thinking: low",
  ]);
  createCampaignStub(tenants.tenantsRoot, "demo-tenant", "nordic-roast", "camp-1");
  createCampaignStub(tenants.tenantsRoot, "demo-tenant", "nordic-roast", "camp-2");
  const calls: BotChatResponderInput[] = [];
  const responder: BotChatResponder | undefined = options.responder
    ? (async (input: BotChatResponderInput) => {
        calls.push(input);
        const fn = options.responder as BotChatResponder;
        return fn(input);
      })
    : undefined;
  const app = createUiApp({
    tenantsRoot: tenants.tenantsRoot,
    registryDir: regDir,
    configPath,
    serveSpa: false,
    botChatResponder: responder,
    harnessResponder: options.harnessResponder,
  });
  return { regDir, tenants, configPath, credentialsPath, seed, tenantDir, app, calls };
}

function defaultResponder(overrides: Partial<MockResult> = {}): BotChatResponder {
  return async (input) => ({
    text: `echo:${input.message}`,
    responder_mode: "model",
    usage: { input_tokens: 10, cached_tokens: 1, output_tokens: 5, estimated_usd: 0.01 },
    ...overrides,
  });
}

async function createConversation(
  app: ReturnType<typeof createUiApp>,
  botId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: any }> {
  const res = await app.request(`/api/bots/${encodeURIComponent(botId)}/conversations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tenant: "demo-tenant", ...body }),
  });
  return { status: res.status, body: await json(res) };
}

async function chat(
  app: ReturnType<typeof createUiApp>,
  botId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: any }> {
  const res = await app.request(`/api/bots/${encodeURIComponent(botId)}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tenant: "demo-tenant", ...body }),
  });
  return { status: res.status, body: await json(res) };
}

function queryRows(tenantDir: string, table: string, where = "", params: unknown[] = []): any[] {
  const dbFile = path.join(tenantDir, "assets", "catalog.db");
  if (!fs.existsSync(dbFile)) return [];
  const db = new DatabaseSync(dbFile);
  try {
    return db.prepare(`SELECT * FROM ${table} ${where}`).all(...(params as any[])) as any[];
  } finally {
    db.close();
  }
}

describe("read-only bot API（§11.4；tenant 隔離；不暴露秘密）", () => {
  it("GET /api/bots：roster + models 可用性 + declared capabilities；無任何金鑰欄位", async () => {
    const f = setup();
    expect(f.seed.verified).toBe(true);
    const res = await f.app.request("/api/bots?tenant=demo-tenant");
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.botApiVersion).toBe(1);
    expect(body.bots.length).toBeGreaterThanOrEqual(15);
    const ws = body.bots.find((bot: any) => bot.id === "workspace-assistant");
    expect(ws.available).toBe(true);
    expect(ws.projection).toBe("derived_readonly");
    expect(ws.models.chat.available).toBe(true);
    expect(ws.models.chat.model.provider).toBe("custom-openai");
    expect(ws.models.chat.model.model).toBe("m-chat");
    expect(ws.responder_mode).toBe("offline_rules");
    expect(ws.responder_configured).toBe(false);
    expect(ws.models.execute).toBeNull();
    const orche = body.bots.find((bot: any) => bot.id === "orchestrator");
    expect(orche.models.chat.available).toBe(false);
    expect(orche.models.chat.reason_code).toBe("BOT_MODEL_NOT_CONFIGURED");
    const copy = body.bots.find((bot: any) => bot.id === "role:copywriter");
    // base binding anthropic 未在 temp config 啟用 → MODEL_DISABLED（不是 registry 失敗）
    expect(copy.available).toBe(true);
    expect(copy.models.chat.available).toBe(false);
    expect(copy.models.chat.reason_code).toBe("MODEL_DISABLED");
    expect(copy.models.execute.reason_code).toBe("MODEL_DISABLED");
    expect(JSON.stringify(body)).not.toMatch(/api_key|apiKey|secret|password|credential_path/i);
    // 所有 bot 都帶 safe degests
    for (const bot of body.bots) {
      expect(bot.effective_bot_digest.length).toBeGreaterThan(0);
      expect(bot.display_digest.length).toBeGreaterThan(0);
    }
  });

  it("GET /api/bots/:botId（percent-encoded reviewers）與 capabilities / revisions；缺 tenant 400", async () => {
    const f = setup();
    const detail = await f.app.request("/api/bots/role%3Areviewers%2Fvlm-visual-qa?tenant=demo-tenant");
    expect(detail.status).toBe(200);
    const detailBody = await json(detail);
    expect(detailBody.bot.id).toBe("role:reviewers/vlm-visual-qa");
    expect(detailBody.bot.models.chat).toBeTruthy();

    const caps = await json(
      await f.app.request(
        "/api/bots/role%3Aart-director/capabilities?tenant=demo-tenant&brand=nordic-roast&campaignId=camp-1&stageId=S4_CREATIVE&mode=collab&page=assets",
      ),
    );
    expect(caps.source).toBe("declared");
    expect(caps.final_route).toBeNull();
    expect(caps.declared_tools).toEqual(expect.arrayContaining(["inspect_asset", "analyze_visual"]));
    expect(caps.warnings.join(" ")).toContain("Phase 1");
    expect(caps.scope.campaign).toBe("camp-1");

    const revs = await json(await f.app.request("/api/bots/workspace-assistant/revisions?tenant=demo-tenant"));
    expect(revs.revisions.length).toBeGreaterThanOrEqual(1);
    expect(revs.current.effective_bot_digest).toBe(revs.revisions[0].effective_bot_digest);
    expect(JSON.stringify(revs)).not.toMatch(/api_key|secret|password/i);

    const noTenant = await f.app.request("/api/bots/role%3Acopywriter");
    expect(noTenant.status).toBe(400);
    const unknown = await f.app.request("/api/bots/role%3Aghost?tenant=demo-tenant");
    expect(unknown.status).toBe(404);
    const usage = await json(await f.app.request("/api/bots/workspace-assistant/usage?tenant=demo-tenant"));
    expect(usage.entries).toEqual([]);
    expect(usage.estimated_usd).toBe(0);
  });
});

describe("conversation 固定 scope 與隔離（C1、C3、C4、C5）", () => {
  it("建立 conversation 驗證 scope；tenant 不是 wildcard；bad scope → 400/404", async () => {
    const f = setup();
    const tenantConv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    expect(tenantConv.status).toBe(200);
    expect(tenantConv.body.conversation.scope_kind).toBe("tenant");
    expect(tenantConv.body.conversation.brand_id).toBeNull();
    const brandConv = await createConversation(f.app, "workspace-assistant", {
      scope_kind: "brand",
      brand_id: "nordic-roast",
    });
    expect(brandConv.status).toBe(200);
    const campConv = await createConversation(f.app, "workspace-assistant", {
      scope_kind: "campaign",
      brand_id: "nordic-roast",
      campaign_id: "camp-1",
    });
    expect(campConv.status).toBe(200);
    expect(campConv.body.conversation.campaign_id).toBe("camp-1");

    expect(
      (await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant", brand_id: "nordic-roast" }))
        .status,
    ).toBe(400);
    expect(
      (
        await createConversation(f.app, "workspace-assistant", {
          scope_kind: "brand",
          brand_id: "nordic-roast",
          campaign_id: "camp-1",
        })
      ).status,
    ).toBe(400);
    expect(
      (await createConversation(f.app, "workspace-assistant", { scope_kind: "brand", brand_id: "no-such-brand" }))
        .status,
    ).toBe(404);
    expect(
      (
        await createConversation(f.app, "workspace-assistant", {
          scope_kind: "campaign",
          brand_id: "nordic-roast",
          campaign_id: "no-such-camp",
        })
      ).status,
    ).toBe(404);
    // C3：tenant scope conversation 帶 brand scope 送 chat → 409 CONVERSATION_SCOPE_MISMATCH
    const bad = await chat(f.app, "workspace-assistant", {
      conversation_id: tenantConv.body.conversation.conversation_id,
      message: "hi",
      idempotency_key: "scope-bad",
      brand: "nordic-roast",
    });
    expect(bad.status).toBe(409);
    expect(bad.body.code).toBe("CONVERSATION_SCOPE_MISMATCH");
  });

  it("C1/C3：cross-campaign / cross-brand turn scope → 409；A 的歷史不進入 B 的 prompt", async () => {
    const f = setup({ responder: defaultResponder() });
    const convA = (
      await createConversation(f.app, "workspace-assistant", {
        scope_kind: "campaign",
        brand_id: "nordic-roast",
        campaign_id: "camp-1",
      })
    ).body.conversation;
    const convB = (
      await createConversation(f.app, "workspace-assistant", {
        scope_kind: "campaign",
        brand_id: "nordic-roast",
        campaign_id: "camp-2",
      })
    ).body.conversation;
    const brandConv = (
      await createConversation(f.app, "workspace-assistant", { scope_kind: "brand", brand_id: "nordic-roast" })
    ).body.conversation;

    const first = await chat(f.app, "workspace-assistant", {
      conversation_id: convA.conversation_id,
      message: "camp-1 的秘密內容",
      idempotency_key: "c1-a-1",
      brand: "nordic-roast",
      campaign: "camp-1",
    });
    expect(first.status).toBe(200);
    expect(f.calls).toHaveLength(1);

    // 帶 campaign-2 scope 打 convA → 409；mock 不被呼叫；A 歷史不進 B prompt
    const mismatch = await chat(f.app, "workspace-assistant", {
      conversation_id: convA.conversation_id,
      message: "偷換 scope",
      idempotency_key: "c1-a-2",
      brand: "nordic-roast",
      campaign: "camp-2",
    });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe("CONVERSATION_SCOPE_MISMATCH");
    expect(f.calls).toHaveLength(1);
    // convA 沒有新增任何訊息
    const msgsA = (
      await json(
        await f.app.request(
          `/api/bots/workspace-assistant/conversations/${convA.conversation_id}/messages?tenant=demo-tenant`,
        ),
      )
    ).messages;
    expect(msgsA).toHaveLength(2);

    // brand conversation 帶 campaign → 409
    const brandMismatch = await chat(f.app, "workspace-assistant", {
      conversation_id: brandConv.conversation_id,
      message: "hi",
      idempotency_key: "c1-brand-1",
      brand: "nordic-roast",
      campaign: "camp-1",
    });
    expect(brandMismatch.status).toBe(409);
    expect(brandMismatch.body.code).toBe("CONVERSATION_SCOPE_MISMATCH");

    // convB 的第一則 chat：mock prompt history 只能是 convB 自己的（空），不得含 convA 的內容
    const bFirst = await chat(f.app, "workspace-assistant", {
      conversation_id: convB.conversation_id,
      message: "camp-2 的第一句",
      idempotency_key: "c1-b-1",
      brand: "nordic-roast",
      campaign: "camp-2",
    });
    expect(bFirst.status).toBe(200);
    expect(f.calls).toHaveLength(2);
    const inputB = f.calls[1]!;
    expect(inputB.history).toEqual([]);
    expect(JSON.stringify(inputB.history)).not.toContain("camp-1 的秘密內容");
  });

  it("C4：改 conversation scope 欄位 → 409 CONVERSATION_SCOPE_IMMUTABLE", async () => {
    const f = setup();
    const conv = (
      await createConversation(f.app, "workspace-assistant", {
        scope_kind: "campaign",
        brand_id: "nordic-roast",
        campaign_id: "camp-1",
      })
    ).body.conversation;
    for (const body of [
      { scope_kind: "brand" },
      { brand_id: "other-brand" },
      { campaign_id: "camp-2" },
      { campaign: "camp-2" },
      { bot_id: "role:copywriter" },
    ]) {
      const res = await f.app.request(
        `/api/bots/workspace-assistant/conversations/${conv.conversation_id}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tenant: "demo-tenant", ...body }),
        },
      );
      expect(res.status, JSON.stringify(body)).toBe(409);
      expect((await json(res)).code).toBe("CONVERSATION_SCOPE_IMMUTABLE");
    }
  });

  it("C5：跨 bot / 跨 tenant 讀 conversation 統一 404（不洩漏存在性）", async () => {
    const f = setup();
    const conv = (
      await createConversation(f.app, "workspace-assistant", {
        scope_kind: "campaign",
        brand_id: "nordic-roast",
        campaign_id: "camp-1",
      })
    ).body.conversation;
    const crossBot = await f.app.request(
      `/api/bots/role%3Acopywriter/conversations/${conv.conversation_id}/messages?tenant=demo-tenant`,
    );
    expect(crossBot.status).toBe(404);
    const crossBotList = await json(
      await f.app.request("/api/bots/role%3Acopywriter/conversations?tenant=demo-tenant"),
    );
    expect(crossBotList.conversations).toEqual([]);
    const crossBotPatch = await f.app.request(
      `/api/bots/role%3Acopywriter/conversations/${conv.conversation_id}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant: "demo-tenant", status: "archived" }),
      },
    );
    expect(crossBotPatch.status).toBe(404);

    makeSecondTenantCopy(f.tenants.tenantsRoot, "tenant-b");
    const crossTenant = await f.app.request(
      `/api/bots/workspace-assistant/conversations/${conv.conversation_id}/messages?tenant=tenant-b`,
    );
    expect(crossTenant.status).toBe(404);
    const crossTenantDelete = await f.app.request(
      `/api/bots/workspace-assistant/conversations/${conv.conversation_id}?tenant=tenant-b`,
      { method: "DELETE" },
    );
    expect(crossTenantDelete.status).toBe(404);
  });
});

describe("conversation 狀態機（C9）", () => {
  it("open → archived（唯讀，chat 409）→ open → deleted（不進清單、不可 chat、歷史可讀）", async () => {
    const f = setup({ responder: defaultResponder() });
    const conv = (
      await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" })
    ).body.conversation;
    const cid = conv.conversation_id;
    const first = await chat(f.app, "workspace-assistant", {
      conversation_id: cid,
      message: "第一句",
      idempotency_key: "c9-1",
    });
    expect(first.status).toBe(200);

    const patch = async (status: string) => {
      const res = await f.app.request(`/api/bots/workspace-assistant/conversations/${cid}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant: "demo-tenant", status }),
      });
      return { status: res.status, body: await json(res) };
    };
    expect((await patch("archived")).status).toBe(200);
    // archived：chat 409 CONVERSATION_ARCHIVED；唯讀仍可讀
    const archivedChat = await chat(f.app, "workspace-assistant", {
      conversation_id: cid,
      message: "封存中",
      idempotency_key: "c9-archived",
    });
    expect(archivedChat.status).toBe(409);
    expect(archivedChat.body.code).toBe("CONVERSATION_ARCHIVED");
    const readArchived = await f.app.request(
      `/api/bots/workspace-assistant/conversations/${cid}/messages?tenant=demo-tenant`,
    );
    expect(readArchived.status).toBe(200);
    // 重新 open → 可 chat
    expect((await patch("open")).status).toBe(200);
    const reopened = await chat(f.app, "workspace-assistant", {
      conversation_id: cid,
      message: "重新開啟",
      idempotency_key: "c9-reopen",
    });
    expect(reopened.status).toBe(200);
    // deleted
    const del = await f.app.request(
      `/api/bots/workspace-assistant/conversations/${cid}?tenant=demo-tenant`,
      { method: "DELETE" },
    );
    expect(del.status).toBe(200);
    expect((await json(del)).conversation.status).toBe("deleted");
    const deletedChat = await chat(f.app, "workspace-assistant", {
      conversation_id: cid,
      message: "已刪除",
      idempotency_key: "c9-deleted",
    });
    expect(deletedChat.status).toBe(409);
    expect(deletedChat.body.code).toBe("CONVERSATION_DELETED");
    // 預設清單不列；includeDeleted=1 才列
    const list = await json(await f.app.request("/api/bots/workspace-assistant/conversations?tenant=demo-tenant"));
    expect(list.conversations.some((c: any) => c.conversation_id === cid)).toBe(false);
    const listDeleted = await json(
      await f.app.request(
        "/api/bots/workspace-assistant/conversations?tenant=demo-tenant&includeDeleted=1",
      ),
    );
    expect(listDeleted.conversations.some((c: any) => c.conversation_id === cid)).toBe(true);
    // audit：conversation_deleted 有記錄；chat 也有 model_resolved / chat_completed
    const audit = queryRows(f.tenantDir, "bot_audit_log");
    expect(audit.some((row: any) => row.action === "conversation_deleted")).toBe(true);
    expect(audit.some((row: any) => row.action === "chat_completed")).toBe(true);
    expect(audit.some((row: any) => row.action === "model_resolved" && row.decision === "allow")).toBe(true);
    // 歷史保留可讀（稽核）
    const readDeleted = await f.app.request(
      `/api/bots/workspace-assistant/conversations/${cid}/messages?tenant=demo-tenant`,
    );
    expect(readDeleted.status).toBe(200);
    expect((await json(readDeleted)).messages.length).toBeGreaterThan(0);
    // deleted 不可復原
    expect((await patch("open")).status).toBe(409);
    expect((await patch("open")).body.code).toBe("CONVERSATION_STATE_INVALID");
    expect((await patch("bogus")).status).toBe(400);
  });
});

describe("server-only history 與訊息（C2、C6、C7、C8）", () => {
  it("C2：非空 client history → 400 CLIENT_HISTORY_NOT_ALLOWED，零 responder、零 request、零 message；空陣列允許", async () => {
    const f = setup({ responder: defaultResponder() });
    const conv = (
      await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" })
    ).body.conversation;
    for (const history of [
      [{ role: "user", content: "client 假歷史" }],
      "not-array",
      { role: "user", content: "x" },
    ]) {
      const res = await chat(f.app, "workspace-assistant", {
        conversation_id: conv.conversation_id,
        message: "hi",
        idempotency_key: "c2-bad",
        history,
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("CLIENT_HISTORY_NOT_ALLOWED");
    }
    expect(f.calls).toHaveLength(0);
    expect(queryRows(f.tenantDir, "bot_chat_requests")).toHaveLength(0);
    expect(queryRows(f.tenantDir, "bot_messages")).toHaveLength(0);
    const ok = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation_id,
      message: "hi",
      idempotency_key: "c2-ok",
      history: [],
    });
    expect(ok.status).toBe(200);
    expect(f.calls).toHaveLength(1);
  });

  it("C6：每則訊息保存 canonical source/write scope 與 digests；同 request user/tool/assistant 多則", async () => {
    const f = setup({
      responder: defaultResponder({
        text: "最終回覆",
        tool_messages: [
          { content_text: "工具結果 1", content_json: { tool: "inspect_asset", result: "ok" } },
          { content_text: "工具結果 2" },
        ],
      }),
    });
    const conv = (
      await createConversation(f.app, "workspace-assistant", {
        scope_kind: "campaign",
        brand_id: "nordic-roast",
        campaign_id: "camp-1",
      })
    ).body.conversation;
    const res = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation_id,
      message: "請看內容",
      idempotency_key: "c6-1",
      brand: "nordic-roast",
      campaign: "camp-1",
      stageId: "S3_COPY",
      mode: "collab",
      page: "campaign",
      writeTarget: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-1" },
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("completed");
    expect(res.body.responder_mode).toBe("model");
    const msgs = (
      await json(
        await f.app.request(
          `/api/bots/workspace-assistant/conversations/${conv.conversation_id}/messages?tenant=demo-tenant`,
        ),
      )
    ).messages;
    expect(msgs.map((m: any) => m.role)).toEqual(["user", "tool", "tool", "assistant"]);
    expect(msgs.map((m: any) => m.message_seq)).toEqual([0, 1, 2, 3]);
    expect(new Set(msgs.map((m: any) => m.seq)).size).toBe(4);
    for (const m of msgs) {
      expect(m.effective_bot_digest.length).toBeGreaterThan(0);
      expect(m.resolved_model_digest.length).toBeGreaterThan(0);
      expect(m.project_config_digest.length).toBeGreaterThan(0);
      expect(m.role_execution_context_digest.length).toBeGreaterThan(0);
      expect(m.policy_digest.length).toBeGreaterThan(0);
      expect(m.route_fingerprint.length).toBeGreaterThan(0);
      expect(m.idempotency_digest.length).toBeGreaterThan(0);
      expect(m.execution_binding_digest.length).toBeGreaterThan(0);
      const source = JSON.parse(m.source_scope_json);
      expect(source.conversation_scope).toEqual({
        scope_kind: "campaign",
        brand_id: "nordic-roast",
        campaign_id: "camp-1",
      });
      expect(source.turn_scope.stage_id).toBe("S3_COPY");
      expect(m.model_provider).toBe("custom-openai");
      expect(m.model_id).toBe("m-chat");
      expect(m.model_purpose).toBe("chat");
      expect(m.model_source).toBe("bot_primary");
    }
    expect(JSON.parse(msgs[0].write_target_json)).toEqual({
      tenant: "demo-tenant",
      brand: "nordic-roast",
      campaignId: "camp-1",
    });
    expect(msgs[1].content_json).toEqual({ tool: "inspect_asset", result: "ok" });
    expect(msgs[3].content_text).toBe("最終回覆");
  });

  it("history 只由 server 讀同 conversation 的訊息，且標記 untrusted；不同 conversation 不共享", async () => {
    const f = setup({ responder: defaultResponder() });
    const conv1 = (
      await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" })
    ).body.conversation;
    const conv2 = (
      await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" })
    ).body.conversation;
    await chat(f.app, "workspace-assistant", {
      conversation_id: conv1.conversation_id,
      message: "第一句",
      idempotency_key: "hist-1",
    });
    await chat(f.app, "workspace-assistant", {
      conversation_id: conv1.conversation_id,
      message: "第二句",
      idempotency_key: "hist-2",
    });
    expect(f.calls).toHaveLength(2);
    const secondInput = f.calls[1]!;
    expect(secondInput.history.map((h) => h.role)).toEqual(["user", "assistant"]);
    expect(secondInput.history[0]!.content).toContain("第一句");
    expect(secondInput.history[0]!.untrusted).toBe(true);
    expect(secondInput.history[1]!.content).toContain("echo:第一句");
    await chat(f.app, "workspace-assistant", {
      conversation_id: conv2.conversation_id,
      message: "另一個對話",
      idempotency_key: "hist-3",
    });
    expect(f.calls[2]!.history).toEqual([]);
  });

  it("C8：只改 description（display-only）不鎖死舊 conversation 歷史；每則訊息記當次 digest", async () => {
    const f = setup({ responder: defaultResponder() });
    const conv = (
      await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" })
    ).body.conversation;
    const first = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation_id,
      message: "改說明前",
      idempotency_key: "c8-1",
    });
    expect(first.status).toBe(200);
    // 改 base workspace-assistant bot 的 description（display-only）
    const botFile = path.join(f.regDir, "bots", botIdSafeDir("workspace-assistant"), "bot.yaml");
    const doc = parseYaml(fs.readFileSync(botFile, "utf8")) as Record<string, any>;
    doc.description = "只改顯示說明，不影響安全欄位";
    fs.writeFileSync(botFile, stringifyYaml(doc), "utf8");
    const second = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation_id,
      message: "改說明後",
      idempotency_key: "c8-2",
    });
    expect(second.status).toBe(200);
    const msgs = (
      await json(
        await f.app.request(
          `/api/bots/workspace-assistant/conversations/${conv.conversation_id}/messages?tenant=demo-tenant`,
        ),
      )
    ).messages;
    const userMsgs = msgs.filter((m: any) => m.role === "user");
    expect(userMsgs).toHaveLength(2);
    // 兩則 user 訊息各記當次 effective digest；description-only 不變 → digest 相同
    expect(userMsgs[0].effective_bot_digest).toBe(userMsgs[1].effective_bot_digest);
  });

  it("C7：legacy harness v2 context/chat 路徑不建立、不寫入 bot_conversations / bot_messages", async () => {
    const f = setup({
      responder: defaultResponder(),
      harnessResponder: () => ({ text: "legacy reply", proposals: [], warnings: [] }),
    });
    const legacyCtx = await f.app.request(
      "/api/harness/v2/context?page=/team&tenant=demo-tenant&brand=nordic-roast&roleIntent=copywriter&mode=collab",
    );
    expect(legacyCtx.status).toBe(200);
    expect(queryRows(f.tenantDir, "bot_conversations")).toHaveLength(0);
    expect(queryRows(f.tenantDir, "bot_messages")).toHaveLength(0);
    expect(queryRows(f.tenantDir, "bot_chat_requests")).toHaveLength(0);
    expect(f.calls).toHaveLength(0);
  });
});

describe("durable bot_proposals API：list / get / confirm / reject", () => {
  function insertOne(f: ReturnType<typeof setup>, idempotencyKey: string): string {
    const db = CatalogDb.open(f.tenantDir);
    try {
      return insertBotProposal(db.db, {
        tenant_id: "demo-tenant",
        bot_id: "role:copywriter",
        bot_revision: 1,
        effective_bot_digest: "ebd-api",
        resolved_model_digest: "rmd-api",
        project_config_digest: "pcd-api",
        role_execution_context_digest: "rec-api",
        policy_digest: "pol-api",
        kind: "update_s4_copy",
        scope_key: "scope-api",
        source_scope_json: "{}",
        profile_id: "content-collab",
        profile_revision: 1,
        route_fingerprint: "rf-api",
        target_json: JSON.stringify({ kind: "campaign_artifact" }),
        payload_json: JSON.stringify({ path: "drafts/a.md", content: "hello" }),
        confirmation_json: JSON.stringify({ type: "unified_diff" }),
        idempotency_digest: "idem-api",
        idempotency_key: idempotencyKey,
        expires_at: "2099-01-01T00:00:00.000Z",
      });
    } finally {
      db.close();
    }
  }

  it("列出、讀取、確認與拒絕 proposal；跨 tenant 不洩漏", async () => {
    const f = setup();
    const p1 = insertOne(f, "key-api-1");
    const p2 = insertOne(f, "key-api-2");

    const list = await json(
      await f.app.request("/api/bots/role%3Acopywriter/proposals?tenant=demo-tenant"),
    );
    expect(list.proposals.map((p: any) => p.proposal_id)).toContain(p1);
    expect(list.proposals[0].proposal_id).toBeTruthy();

    const got = await json(
      await f.app.request(`/api/bots/role%3Acopywriter/proposals/${p1}?tenant=demo-tenant`),
    );
    expect(got.proposal.status).toBe("pending");
    expect(got.proposal.target.kind).toBe("campaign_artifact");

    const confirmedRes = await f.app.request(
      `/api/bots/role%3Acopywriter/proposals/${p1}/confirm`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
      },
    );
    expect(confirmedRes.status).toBe(200);
    const confirmed = await json(confirmedRes);
    expect(confirmed.proposal.status).toBe("confirmed");
    expect(confirmed.proposal.confirmed_by).toBe("owner-1");
    expect(confirmed.proposal.confirmation_digest).toBeTruthy();

    const rejectConfirmed = await f.app.request(
      `/api/bots/role%3Acopywriter/proposals/${p1}/reject`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant: "demo-tenant", rejected_by: "owner-1" }),
      },
    );
    expect(rejectConfirmed.status).toBe(409);

    const rejectedRes = await f.app.request(
      `/api/bots/role%3Acopywriter/proposals/${p2}/reject`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant: "demo-tenant", rejected_by: "owner-1", reason: "不採用" }),
      },
    );
    expect(rejectedRes.status).toBe(200);
    expect((await json(rejectedRes)).proposal.status).toBe("rejected");

    const wrongTenant = await f.app.request(
      `/api/bots/role%3Acopywriter/proposals/${p1}?tenant=tenant-b`,
    );
    expect(wrongTenant.status).toBe(404);
  });
});
