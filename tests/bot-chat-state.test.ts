/**
 * Phase 1 chat request durable 狀態機 / 冪等 / journal + usage（proposal §6.5、§7.3、§10；§13 F3/F4/F7/F9/F15/F16/F17、G1/G4/G5）。
 * 全部使用 temp tenants + 注入 mock responder；零真實 provider 呼叫。
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { createUiApp } from "../ui/server";
import { runBotProjectionSeed } from "../core/runtime/bot-projection";
import { canonicalJson } from "../core/runtime/assistant-harness-router";
import { sha256Text } from "../core/runtime/yaml-guard";
import { CatalogDb } from "../core/db/catalog-db";
import {
  insertBotChatRequest,
  markExpiredChatLeasesNeedsReconcile,
} from "../core/db/bot-db";
import {
  createCampaignStub,
  json,
  makeTempConfig,
  makeTempRegistryCopy,
  makeTempTenants,
  writeTenantBotOverride,
  writeTenantRoleOverride,
} from "./helpers/bot-test-utils";
import type { BotChatResponder, BotChatResponderInput, BotChatResponderResult } from "../core/runtime/bot-chat";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

type ResponderFn = (input: BotChatResponderInput) => BotChatResponderResult | Promise<BotChatResponderResult>;

function setup(options: {
  responder?: ResponderFn;
  assistant_model?: { provider: string; model: string };
  extraProvidersYaml?: string[];
}) {
  const regDir = makeTempRegistryCopy(cleanups);
  const tenants = makeTempTenants(cleanups);
  const configPath = makeTempConfig(cleanups, {
    assistant_model: options.assistant_model ?? { provider: "custom-openai", model: "m-chat" },
    providersExtraYaml: options.extraProvidersYaml,
  });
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
  const calls: BotChatResponderInput[] = [];
  const inner = options.responder;
  const responder: BotChatResponder = async (input) => {
    calls.push(input);
    if (!inner) {
      return { text: `echo:${input.message}`, responder_mode: "model" };
    }
    return inner(input);
  };
  const app = createUiApp({
    tenantsRoot: tenants.tenantsRoot,
    registryDir: regDir,
    configPath,
    serveSpa: false,
    botChatResponder: responder,
  });
  return { regDir, tenants, configPath, seed, tenantDir, app, calls };
}

async function createConversation(
  app: ReturnType<typeof createUiApp>,
  botId: string,
  body: Record<string, unknown> = {},
): Promise<any> {
  const res = await app.request(`/api/bots/${encodeURIComponent(botId)}/conversations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tenant: "demo-tenant", scope_kind: "tenant", ...body }),
  });
  expect(res.status).toBe(200);
  return (await json(res)).conversation;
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

function idemDigest(conversationId: string, message: string, botId = "workspace-assistant"): string {
  return sha256Text(
    canonicalJson({
      digest_version: "idem-v2",
      tenant: "demo-tenant",
      kind: "chat",
      bot_id: botId,
      conversation_id: conversationId,
      message,
      scope_inputs: { brand: null, campaign: null, stage_id: null, mode: null, page: null },
      write_target: null,
      purpose: "chat",
    }),
  );
}

function rows(tenantDir: string, table: string, where = "", params: unknown[] = []): any[] {
  const db = new DatabaseSync(path.join(tenantDir, "assets", "catalog.db"));
  try {
    return db.prepare(`SELECT * FROM ${table} ${where}`).all(...(params as any[])) as any[];
  } finally {
    db.close();
  }
}

describe("chat 冪等與請求狀態機（F3/F4/F15/F16/F17；§6.5、§7.3）", () => {
  it("同 key 同 payload → 回放 response_json（不重跑、不新增訊息）；同 key 不同 payload → 409 IDEMPOTENCY_CONFLICT", async () => {
    let callNo = 0;
    const f = setup({
      responder: (input) => {
        callNo += 1;
        return {
          text: `reply-${callNo}:${input.message}`,
          responder_mode: "model",
          usage: { input_tokens: 10, output_tokens: 5, estimated_usd: 0.01 },
        };
      },
    });
    const conv = await createConversation(f.app, "workspace-assistant");
    const first = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation_id,
      message: "hello",
      idempotency_key: "k1",
    });
    expect(first.status).toBe(200);
    expect(first.body.replayed).toBeUndefined();
    expect(f.calls).toHaveLength(1);
    const second = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation_id,
      message: "hello",
      idempotency_key: "k1",
    });
    expect(second.status).toBe(200);
    expect(second.body.replayed).toBe(true);
    expect(second.body.message.message_id).toBe(first.body.message.message_id);
    expect(second.body.message.content_text).toBe(first.body.message.content_text);
    expect(f.calls).toHaveLength(1);
    expect(rows(f.tenantDir, "bot_messages")).toHaveLength(2);
    expect(rows(f.tenantDir, "bot_chat_requests")).toHaveLength(1);

    const conflict = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation_id,
      message: "changed payload",
      idempotency_key: "k1",
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(f.calls).toHaveLength(1);
    expect(rows(f.tenantDir, "bot_messages")).toHaveLength(2);
  });

  it("F15：completed request terminal replay 不因模型設定改變而重跑；idempotency_digest 不含浮動執行設定", async () => {
    let callNo = 0;
    const f = setup({
      responder: () => {
        callNo += 1;
        return {
          text: `reply-${callNo}`,
          responder_mode: "model",
          usage: { input_tokens: 1, output_tokens: 1, estimated_usd: 0.001 },
        };
      },
    });
    const conv = await createConversation(f.app, "workspace-assistant");
    const first = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation_id,
      message: "hello",
      idempotency_key: "k1",
    });
    expect(first.status).toBe(200);
    expect(first.body.model.model).toBe("m-chat");
    // 換模型設定（workspace-assistant → m-primary）
    const upd = await f.app.request("/api/bots/workspace-assistant/model", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        model_binding: { provider: "custom-openai", model: "m-primary" },
      }),
    });
    expect(upd.status).toBe(200);
    // 同 key 同 payload → 回放舊 response（舊模型），零呼叫、無 conflict
    const replay = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation_id,
      message: "hello",
      idempotency_key: "k1",
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.model.model).toBe("m-chat");
    expect(replay.body.response_json).toBeUndefined();
    expect(f.calls).toHaveLength(1);
    expect(rows(f.tenantDir, "bot_messages")).toHaveLength(2);
    // 新 key → 使用新模型
    const fresh = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation_id,
      message: "hello again",
      idempotency_key: "k2",
    });
    expect(fresh.status).toBe(200);
    expect(fresh.body.model.model).toBe("m-primary");
    expect(f.calls).toHaveLength(2);
  });

  it("F16：unavailable 時不建立 request、不寫 idempotency state；修好設定後同 key 可重試成功", async () => {
    const f = setup({
      responder: (input) => ({
        text: `ok:${input.message}`,
        responder_mode: "model",
        usage: { input_tokens: 1, output_tokens: 1, estimated_usd: 0.001 },
      }),
    });
    // role:copywriter 的 base binding anthropic 未在 config 啟用 → MODEL_DISABLED
    const conv = await createConversation(f.app, "role:copywriter");
    const failed = await chat(f.app, "role:copywriter", {
      conversation_id: conv.conversation_id,
      message: "hi",
      idempotency_key: "fix-me",
    });
    expect(failed.status).toBe(409);
    expect(failed.body.code).toBe("MODEL_DISABLED");
    expect(f.calls).toHaveLength(0);
    expect(rows(f.tenantDir, "bot_chat_requests")).toHaveLength(0);
    expect(rows(f.tenantDir, "bot_messages")).toHaveLength(0);

    const before = await json(await f.app.request("/api/roles/detail?tenant=demo-tenant&ref=copywriter"));
    const patch = await f.app.request("/api/roles/copywriter", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        expected_sha256: before.role.sha256,
        patch: { model_binding: { provider: "custom-openai", model: "m-chat" } },
      }),
    });
    expect(patch.status).toBe(200);
    const ok = await chat(f.app, "role:copywriter", {
      conversation_id: conv.conversation_id,
      message: "hi",
      idempotency_key: "fix-me",
    });
    expect(ok.status).toBe(200);
    expect(f.calls).toHaveLength(1);
    expect(rows(f.tenantDir, "bot_chat_requests")).toHaveLength(1);
    expect(rows(f.tenantDir, "bot_messages")).toHaveLength(2);
  });

  it("F17：pending request 遇 execution binding 改變 → 409 CHAT_EXECUTION_BINDING_CHANGED，不偷用新模型", async () => {
    const f = setup({
      responder: () => ({ text: "should not run", responder_mode: "model" }),
    });
    const conv = await createConversation(f.app, "workspace-assistant");
    const db = CatalogDb.open(f.tenantDir);
    try {
      insertBotChatRequest(db.db, {
        tenant_id: "demo-tenant",
        conversation_id: conv.conversation_id,
        bot_id: "workspace-assistant",
        idempotency_key: "pending-key",
        idempotency_digest: idemDigest(conv.conversation_id, "pending message"),
        execution_binding_digest: "stale-binding-digest",
        expires_at: "2099-01-01T00:00:00.000Z",
      });
    } finally {
      db.close();
    }
    const res = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation_id,
      message: "pending message",
      idempotency_key: "pending-key",
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("CHAT_EXECUTION_BINDING_CHANGED");
    expect(f.calls).toHaveLength(0);
    expect(rows(f.tenantDir, "bot_messages")).toHaveLength(0);
  });

  it("in_progress / needs_reconcile / failed 狀態回對應錯誤；lease 過期 → needs_reconcile（零自動重試）", async () => {
    const f = setup({ responder: () => ({ text: "no", responder_mode: "model" }) });
    const conv = await createConversation(f.app, "workspace-assistant");
    const db = CatalogDb.open(f.tenantDir);
    try {
      const make = (key: string, message: string) =>
        insertBotChatRequest(db.db, {
          tenant_id: "demo-tenant",
          conversation_id: conv.conversation_id,
          bot_id: "workspace-assistant",
          idempotency_key: key,
          idempotency_digest: idemDigest(conv.conversation_id, message),
          execution_binding_digest: "x",
          expires_at: "2099-01-01T00:00:00.000Z",
        });
      const inProgress = make("ip", "ip");
      db.db.prepare("UPDATE bot_chat_requests SET status='in_progress', fence_token=1 WHERE request_id=?").run(inProgress.request_id);
      const nr = make("nr", "nr");
      db.db.prepare("UPDATE bot_chat_requests SET status='needs_reconcile' WHERE request_id=?").run(nr.request_id);
      const failed = make("failed", "failed");
      db.db
        .prepare("UPDATE bot_chat_requests SET status='failed', error_code='PROVIDER_REJECTED' WHERE request_id=?")
        .run(failed.request_id);
      // lease 過期的 in_progress
      const expired = make("expired", "expired");
      db.db
        .prepare(
          "UPDATE bot_chat_requests SET status='in_progress', lease_expires_at='2020-01-01T00:00:00.000Z' WHERE request_id=?",
        )
        .run(expired.request_id);

      const r1 = await chat(f.app, "workspace-assistant", {
        conversation_id: conv.conversation_id,
        message: "ip",
        idempotency_key: "ip",
      });
      expect(r1.status).toBe(409);
      expect(r1.body.code).toBe("CHAT_REQUEST_IN_PROGRESS");
      const r2 = await chat(f.app, "workspace-assistant", {
        conversation_id: conv.conversation_id,
        message: "nr",
        idempotency_key: "nr",
      });
      expect(r2.status).toBe(409);
      expect(r2.body.code).toBe("CHAT_REQUEST_NEEDS_RECONCILE");
      const r3 = await chat(f.app, "workspace-assistant", {
        conversation_id: conv.conversation_id,
        message: "failed",
        idempotency_key: "failed",
      });
      expect(r3.status).toBe(409);
      expect(r3.body.code).toBe("PROVIDER_REJECTED");

      // 入口 reconcile 已把過期 lease 轉 needs_reconcile（零自動重試）。
      const afterEntry = rows(f.tenantDir, "bot_chat_requests", "WHERE request_id = ?", [expired.request_id])[0];
      expect(afterEntry.status).toBe("needs_reconcile");
      expect(afterEntry.error_code).toBe("LEASE_EXPIRED");
      // scanner 本身（startup sweep 同函式）仍會處理之後過期的 lease。
      const freshExpired = make("expired-later", "later");
      db.db
        .prepare(
          "UPDATE bot_chat_requests SET status='in_progress', lease_expires_at='2020-01-01T00:00:00.000Z' WHERE request_id=?",
        )
        .run(freshExpired.request_id);
      const reconciled = markExpiredChatLeasesNeedsReconcile(db.db, "2026-01-01T00:00:00.000Z");
      expect(reconciled).toContain(freshExpired.request_id);
      const after = rows(f.tenantDir, "bot_chat_requests", "WHERE request_id = ?", [freshExpired.request_id])[0];
      expect(after.status).toBe("needs_reconcile");
      expect(after.error_code).toBe("LEASE_EXPIRED");
      expect(f.calls).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});

describe("call journal + usage 歸屬與未知成本（G1/G4/G5；§7.5、§10）", () => {
  it("已知成本：journal started→finished + usage_ledger 同交易、usage_ledger_id 對帳、provider_idempotency_key 穩定", async () => {
    const f = setup({
      responder: () => ({
        text: "有成本的回覆",
        responder_mode: "model",
        usage: { input_tokens: 10, cached_tokens: 2, output_tokens: 7, estimated_usd: 0.02 },
      }),
    });
    const conv = await createConversation(f.app, "workspace-assistant");
    const res = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation_id,
      message: "hello",
      idempotency_key: "usage-known",
    });
    expect(res.status).toBe(200);
    expect(res.body.usage.estimated_usd).toBeCloseTo(0.02);
    expect(res.body.usage.cost_unknown).toBe(false);
    const requestId = res.body.request_id as string;
    const journal = rows(f.tenantDir, "bot_call_journal")[0];
    expect(journal).toBeTruthy();
    expect(journal.status).toBe("finished");
    expect(journal.actor_type).toBe("bot");
    expect(journal.actor_id).toBe("workspace-assistant");
    expect(journal.bot_id).toBe("workspace-assistant");
    expect(journal.owner_type).toBe("chat");
    expect(journal.owner_id).toBe(requestId);
    expect(journal.purpose).toBe("chat");
    expect(journal.call_index).toBe(1);
    expect(journal.provider).toBe("custom-openai");
    expect(journal.model).toBe("m-chat");
    expect(journal.model_source).toBe("bot_primary");
    expect(journal.fence_token).toBe(1);
    expect(journal.role_execution_context_digest).toBeTruthy();
    expect(journal.policy_digest).toBeTruthy();
    expect(journal.usage_ledger_id).toBeTruthy();
    expect(journal.finished_at).toBeTruthy();
    expect(journal.estimated_usd).toBeCloseTo(0.02);
    expect(journal.cost_unknown).toBe(0);
    // F7：provider_idempotency_key 對同一 logical step 穩定（不含 attempt_no）
    expect(journal.provider_idempotency_key).toBe(sha256Text(`demo-tenant|chat|${requestId}|chat`));

    const usageRows = rows(f.tenantDir, "usage_ledger");
    expect(usageRows).toHaveLength(1);
    const usage = usageRows[0];
    expect(usage.id).toBe(journal.usage_ledger_id);
    expect(usage.journal_id).toBe(journal.journal_id);
    expect(usage.actor_type).toBe("bot");
    expect(usage.actor_id).toBe("workspace-assistant");
    expect(usage.bot_id).toBe("workspace-assistant");
    expect(usage.purpose).toBe("chat");
    expect(usage.model_source).toBe("bot_primary");
    expect(usage.role_id).toBe("workspace-assistant");
    expect(usage.conversation_id).toBe(conv.conversation_id);
    expect(usage.request_id).toBe(requestId);
    expect(usage.call_index).toBe(1);
    expect(usage.estimated_usd).toBeCloseTo(0.02);
    expect(usage.cost_unknown).toBe(0);
    expect(usage.role_execution_context_digest).toBe(journal.role_execution_context_digest);
    expect(usage.policy_digest).toBe(journal.policy_digest);
    expect(usage.effective_bot_digest).toBe(res.body.message.effective_bot_digest);
    expect(usage.resolved_model_digest).toBe(res.body.message.resolved_model_digest);
    expect(usage.project_config_digest).toBe(res.body.message.project_config_digest);

    const assistant = rows(f.tenantDir, "bot_messages", "WHERE role = 'assistant'")[0];
    expect(assistant.input_tokens).toBe(10);
    expect(assistant.cached_tokens).toBe(2);
    expect(assistant.output_tokens).toBe(7);
    expect(assistant.estimated_usd).toBeCloseTo(0.02);
    expect(assistant.cost_unknown).toBe(0);

    const usageApi = await json(await f.app.request("/api/bots/workspace-assistant/usage?tenant=demo-tenant"));
    expect(usageApi.entries).toHaveLength(1);
    expect(usageApi.estimated_usd).toBeCloseTo(0.02);
    expect(usageApi.cost_unknown).toBe(false);
    expect(usageApi.cost_unknown_entries).toBe(0);
    expect(usageApi.byPurpose.chat.entries).toBe(1);
    expect(usageApi.byBot["workspace-assistant"].entries).toBe(1);
    expect(usageApi.byActor["bot:workspace-assistant"].entries).toBe(1);
  });

  it("未知成本：estimated_usd 保持 NULL、cost_unknown=1（assistant message / usage_ledger / usage API）", async () => {
    const f = setup({
      responder: () => ({
        text: "成本未知",
        responder_mode: "model",
        usage: { input_tokens: 5, output_tokens: 2 },
      }),
    });
    const conv = await createConversation(f.app, "workspace-assistant");
    const res = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation_id,
      message: "hello",
      idempotency_key: "usage-unknown",
    });
    expect(res.status).toBe(200);
    expect(res.body.usage.estimated_usd).toBeNull();
    expect(res.body.usage.cost_unknown).toBe(true);
    const usage = rows(f.tenantDir, "usage_ledger")[0];
    expect(usage.estimated_usd).toBeNull();
    expect(usage.cost_unknown).toBe(1);
    const journal = rows(f.tenantDir, "bot_call_journal")[0];
    expect(journal.estimated_usd).toBeNull();
    expect(journal.cost_unknown).toBe(1);
    const assistant = rows(f.tenantDir, "bot_messages", "WHERE role = 'assistant'")[0];
    expect(assistant.estimated_usd).toBeNull();
    expect(assistant.cost_unknown).toBe(1);
    const usageApi = await json(await f.app.request("/api/bots/workspace-assistant/usage?tenant=demo-tenant"));
    expect(usageApi.entries).toHaveLength(1);
    expect(usageApi.entries[0].estimated_usd).toBeNull();
    expect(usageApi.cost_unknown).toBe(true);
    expect(usageApi.cost_unknown_entries).toBe(1);
  });

  it("缺金鑰（credential_ready=false）：chat 降級 offline_rules，零 responder、零 journal、零 usage", async () => {
    const f = setup({
      responder: () => ({ text: "不該被呼叫", responder_mode: "model" }),
      extraProvidersYaml: [
        "  anthropic:",
        "    baseUrl: http://127.0.0.1:1",
        "    visible_models:",
        "      - claude-sonnet-4-5",
      ],
    });
    // copywriter base binding = anthropic/claude-sonnet-4-5，但沒有金鑰（credentialsPath 不存在、env 空）
    const conv = await createConversation(f.app, "role:copywriter");
    const res = await chat(f.app, "role:copywriter", {
      conversation_id: conv.conversation_id,
      message: "看圖問題",
      idempotency_key: "offline-1",
    });
    expect(res.status).toBe(200);
    expect(res.body.responder_mode).toBe("offline_rules");
    expect(res.body.usage).toBeNull();
    expect(res.body.model.credential_ready).toBe(false);
    expect(res.body.message.content_text).toContain("未呼叫模型");
    expect(f.calls).toHaveLength(0);
    expect(rows(f.tenantDir, "bot_call_journal")).toHaveLength(0);
    expect(rows(f.tenantDir, "usage_ledger")).toHaveLength(0);
    expect(rows(f.tenantDir, "bot_messages")).toHaveLength(2);
  });

  it("responder 失敗 → needs_reconcile（journal started 保留、零自動重試、同 key retry 409）", async () => {
    const f = setup({
      responder: () => {
        throw new Error("mock provider crash");
      },
    });
    const conv = await createConversation(f.app, "workspace-assistant");
    const first = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation_id,
      message: "crash",
      idempotency_key: "crash-1",
    });
    expect(first.status).toBe(409);
    expect(first.body.code).toBe("CHAT_REQUEST_NEEDS_RECONCILE");
    expect(f.calls).toHaveLength(1);
    const req = rows(f.tenantDir, "bot_chat_requests")[0];
    expect(req.status).toBe("needs_reconcile");
    expect(req.error_code).toBe("CHAT_RESPONDER_FAILED");
    const journal = rows(f.tenantDir, "bot_call_journal")[0];
    expect(journal.status).toBe("started");
    expect(rows(f.tenantDir, "bot_messages", "WHERE role = 'assistant'")).toHaveLength(0);
    // 同 key retry：不再呼叫模型
    const retry = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation_id,
      message: "crash",
      idempotency_key: "crash-1",
    });
    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe("CHAT_REQUEST_NEEDS_RECONCILE");
    expect(f.calls).toHaveLength(1);
  });
});
