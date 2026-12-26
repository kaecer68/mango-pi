/**
 * Phase 1 fresh-review 反例回歸測試（P0-1、P1-2..P1-10）。
 * 全部隔離 temp tenants / temp registry / temp config；不呼叫真實 provider。
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { createUiApp } from "../ui/server";
import {
  runBotProjectionSeed,
  writeOrchestratorModelOverride,
} from "../core/runtime/bot-projection";
import {
  appendBotCallJournalForChatAttempt,
  claimBotChatRequest,
  insertBotChatRequest,
  insertBotCallJournal,
  getBotChatRequestById,
  markExpiredChatLeasesNeedsReconcile,
  reconcileBotChatState,
  settleStaleChatAttemptWithCost,
} from "../core/db/bot-db";
import { CatalogDb } from "../core/db/catalog-db";
import { botIdSafeDir } from "../core/runtime/bot-id";
import { loadBotEntry, loadBotRegistry } from "../core/runtime/bot-registry";
import { resolveBotModel, selectBotModelForPurpose } from "../core/runtime/bot-model";
import { EMPTY_PROJECT_CONFIG_DIGEST, computeRoleExecutionContextDigest } from "../core/runtime/bot-digest";
import { assertSafeBotToolContent, BotContentGuardError } from "../core/runtime/bot-content-guard";
import { findProviderReferences } from "../core/runtime/provider-usage";
import { saveProviderCredential } from "../core/runtime/credentials-store";
import type { BotChatResponder, BotChatResponderInput } from "../core/runtime/bot-chat";
import type { ProjectionFaultHook, ProjectionFaultStage } from "../core/runtime/bot-projection";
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
import { repoRoot } from "./helpers/test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

type MockResult = Awaited<ReturnType<BotChatResponder>>;

function setup(options: {
  responder?: BotChatResponder | ((input: BotChatResponderInput) => MockResult);
  assistant_model?: { provider: string; model: string } | null;
  fault?: ProjectionFaultHook;
  configRequiresKey?: boolean;
} = {}) {
  const regDir = makeTempRegistryCopy(cleanups);
  const tenants = makeTempTenants(cleanups);
  const configPath = options.configRequiresKey
    ? makeTempConfig(cleanups, {
        includeCustomOpenAI: false,
        providersExtraYaml: [
          "  custom-keyed:",
          "    baseUrl: http://127.0.0.1:1/v1",
          "    requiresApiKey: true",
          "    custom_models:",
          "      - id: m-chat",
          "      - id: m-primary",
          "      - id: m-custom",
        ],
        ...(options.assistant_model === null
          ? {}
          : { assistant_model: options.assistant_model ?? { provider: "custom-keyed", model: "m-chat" } }),
      })
    : makeTempConfig(cleanups, {
        ...(options.assistant_model === null
          ? {}
          : { assistant_model: options.assistant_model ?? { provider: "custom-openai", model: "m-chat" } }),
      });
  const credentialsPath = path.join(tenants.tempRoot, "no-creds.json");
  const seed = runBotProjectionSeed({
    registryDir: regDir,
    tenantsRoot: tenants.tenantsRoot,
    configPath,
  });
  const tenantDir = path.join(tenants.tenantsRoot, "demo-tenant");
  createCampaignStub(tenants.tenantsRoot, "demo-tenant", "nordic-roast", "camp-1");
  createCampaignStub(tenants.tenantsRoot, "demo-tenant", "nordic-roast", "camp-2");
  const calls: BotChatResponderInput[] = [];
  const responder: BotChatResponder | undefined = options.responder
    ? (async (input: BotChatResponderInput) => {
        calls.push(input);
        return (options.responder as BotChatResponder)(input);
      })
    : undefined;
  const app = createUiApp({
    tenantsRoot: tenants.tenantsRoot,
    registryDir: regDir,
    configPath,
    credentialsPath,
    serveSpa: false,
    botChatResponder: responder,
    botProjectionFault: options.fault,
  });
  return { regDir, tenants, configPath, credentialsPath, seed, tenantDir, app, calls };
}

function modelResponder(overrides: Partial<MockResult> = {}): BotChatResponder {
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
): Promise<any> {
  const res = await app.request(`/api/bots/${encodeURIComponent(botId)}/conversations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tenant: "demo-tenant", ...body }),
  });
  expect(res.status).toBe(200);
  return json(res);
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

function writeRoleOverride(
  deps: { tenants: { tenantsRoot: string } },
  roleRef: string,
  binding: { provider: string; model: string },
): string {
  return writeTenantRoleOverride(deps.tenants.tenantsRoot, "demo-tenant", roleRef, binding);
}

function bindBotOverride(
  tenantsRoot: string,
  tenant: string,
  botId: string,
  binding: { provider: string; model: string },
): void {
  writeTenantBotOverride(tenantsRoot, tenant, botId, [
    "model_binding:",
    `  provider: ${binding.provider}`,
    `  model: ${binding.model}`,
  ]);
}

describe("P0-1 owner fence / pending TTL / reconcile", () => {
  it("expired pending 不可 claim，轉 cancelled CHAT_REQUEST_EXPIRED", async () => {
    const f = setup();
    const conv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    const db = CatalogDb.open(f.tenantDir);
    try {
      const req = insertBotChatRequest(db.db, {
        tenant_id: "demo-tenant",
        conversation_id: conv.conversation.conversation_id,
        bot_id: "workspace-assistant",
        idempotency_key: "expired-key",
        idempotency_digest: "idem-expired",
        execution_binding_digest: "bind",
        expires_at: "2020-01-01T00:00:00.000Z",
      });
      const claimed = claimBotChatRequest(db.db, {
        requestId: req.request_id,
        attemptId: "att_expired",
        leaseOwner: "test",
        leaseExpiresAt: "2099-01-01T00:00:00.000Z",
        now: "2026-01-01T00:00:00.000Z",
      });
      expect(claimed).toBeNull();
      const after = queryRows(
        f.tenantDir,
        "bot_chat_requests",
        "WHERE request_id = ?",
        [req.request_id],
      )[0];
      expect(after.status).toBe("cancelled");
      expect(after.error_code).toBe("CHAT_REQUEST_EXPIRED");
    } finally {
      db.close();
    }
  });

  it("錯誤 fence / 錯誤 owner 不得插入 journal started", async () => {
    const f = setup();
    const conv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    const db = CatalogDb.open(f.tenantDir);
    try {
      const req = insertBotChatRequest(db.db, {
        tenant_id: "demo-tenant",
        conversation_id: conv.conversation.conversation_id,
        bot_id: "workspace-assistant",
        idempotency_key: "fence-key",
        idempotency_digest: "idem-fence",
        execution_binding_digest: "bind",
        expires_at: "2099-01-01T00:00:00.000Z",
      });
      const claimed = claimBotChatRequest(db.db, {
        requestId: req.request_id,
        attemptId: "att_good",
        leaseOwner: "test",
        leaseExpiresAt: "2099-01-01T00:00:00.000Z",
      })!;
      const journalBase = {
        tenant_id: "demo-tenant",
        owner_type: "chat" as const,
        owner_id: claimed.request_id,
        owner_attempt_id: "att_good",
        purpose: "chat",
        call_index: 1,
        actor_type: "bot" as const,
        actor_id: "workspace-assistant",
        bot_id: "workspace-assistant",
        conversation_id: conv.conversation.conversation_id,
        request_id: claimed.request_id,
        provider: "custom-openai",
        model: "m-chat",
        model_source: "bot_primary",
        fence_token: claimed.fence_token,
        role_execution_context_digest: "role-exec-digest",
        policy_digest: "policy-digest",
      };
      const badFence = appendBotCallJournalForChatAttempt(db.db, {
        fence: {
          requestId: claimed.request_id,
          fenceToken: claimed.fence_token + 1,
          attemptId: "att_good",
          tenantId: "demo-tenant",
          botId: "workspace-assistant",
          conversationId: conv.conversation.conversation_id,
        },
        journal: journalBase,
      });
      expect(badFence.ok).toBe(false);
      expect(queryRows(f.tenantDir, "bot_call_journal")).toHaveLength(0);
      const badAttempt = appendBotCallJournalForChatAttempt(db.db, {
        fence: {
          requestId: claimed.request_id,
          fenceToken: claimed.fence_token,
          attemptId: "att_other",
          tenantId: "demo-tenant",
          botId: "workspace-assistant",
          conversationId: conv.conversation.conversation_id,
        },
        journal: journalBase,
      });
      expect(badAttempt.ok).toBe(false);
      expect(queryRows(f.tenantDir, "bot_call_journal")).toHaveLength(0);
      const ok = appendBotCallJournalForChatAttempt(db.db, {
        fence: {
          requestId: claimed.request_id,
          fenceToken: claimed.fence_token,
          attemptId: "att_good",
          tenantId: "demo-tenant",
          botId: "workspace-assistant",
          conversationId: conv.conversation.conversation_id,
        },
        journal: journalBase,
      });
      expect(ok.ok).toBe(true);
      expect(queryRows(f.tenantDir, "bot_call_journal")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("20 併發同 idempotency key：僅一個 provider 呼叫、其餘 CHAT_REQUEST_IN_PROGRESS、journal/usage 各 1", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const responder = modelResponder();
    const f = setup({
      responder: async (input) => {
        await gate;
        return responder(input);
      },
    });
    const conv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    const body = {
      conversation_id: conv.conversation.conversation_id,
      message: "concurrent",
      idempotency_key: "same-key",
    };
    const pending = Promise.all(
      Array.from({ length: 20 }, () => chat(f.app, "workspace-assistant", body)),
    );
    // 讓第一個請求進入 in_progress 並卡在 responder
    await new Promise((resolve) => setTimeout(resolve, 150));
    release();
    const responses = await pending;
    const ok = responses.filter((r) => r.status === 200);
    const inProgress = responses.filter(
      (r) => r.status === 409 && r.body.code === "CHAT_REQUEST_IN_PROGRESS",
    );
    expect(ok, JSON.stringify(responses.map((r) => [r.status, r.body.code, r.body.message]))).toHaveLength(1);
    expect(inProgress).toHaveLength(19);
    expect(f.calls).toHaveLength(1);
    expect(queryRows(f.tenantDir, "bot_call_journal")).toHaveLength(1);
    expect(queryRows(f.tenantDir, "usage_ledger", "WHERE purpose = 'chat'")).toHaveLength(1);
    expect(queryRows(f.tenantDir, "bot_messages")).toHaveLength(2);
    expect(queryRows(f.tenantDir, "bot_chat_requests")[0].status).toBe("completed");
  }, 15000);

  it("慢舊 worker：provider 期間 lease 過期 / 狀態被改 → 不 commit、不新增 assistant message/usage 重複", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const responder = modelResponder();
    const f = setup({
      responder: async (input) => {
        await gate;
        return responder(input);
      },
    });
    const conv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    const pending = chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation.conversation_id,
      message: "slow",
      idempotency_key: "slow-key",
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    // 第二個 DB 連線（模擬另一 process）把 lease 設為過期
    const db2 = new DatabaseSync(path.join(f.tenantDir, "assets", "catalog.db"));
    db2
      .prepare("UPDATE bot_chat_requests SET lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE idempotency_key = 'slow-key'")
      .run();
    db2.close();
    release();
    const res = await pending;
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("CHAT_REQUEST_NEEDS_RECONCILE");
    const req = queryRows(f.tenantDir, "bot_chat_requests")[0];
    expect(req.status).toBe("needs_reconcile");
    expect(["LEASE_EXPIRED", "CHAT_COMMIT_FENCE_LOST"]).toContain(req.error_code);
    // 無 assistant/tool 訊息；只有 user 訊息；成本已保存且無重複
    const msgs = queryRows(f.tenantDir, "bot_messages");
    expect(msgs.filter((m) => m.role === "assistant")).toHaveLength(0);
    const usage = queryRows(f.tenantDir, "usage_ledger", "WHERE purpose = 'chat'");
    expect(usage).toHaveLength(1);
    expect(usage[0].estimated_usd).toBeCloseTo(0.01);
    expect(usage[0].cost_unknown).toBe(0);
    // 重試同 key：needs_reconcile，零新 provider 呼叫
    const retry = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation.conversation_id,
      message: "slow",
      idempotency_key: "slow-key",
    });
    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe("CHAT_REQUEST_NEEDS_RECONCILE");
    expect(f.calls).toHaveLength(1);
  }, 15000);

  it("archive/delete race：provider 期間 conversation 被 archive → 不 commit completed", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const responder = modelResponder();
    const f = setup({
      responder: async (input) => {
        await gate;
        return responder(input);
      },
    });
    const conv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    const pending = chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation.conversation_id,
      message: "archive-race",
      idempotency_key: "archive-key",
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const db2 = new DatabaseSync(path.join(f.tenantDir, "assets", "catalog.db"));
    db2
      .prepare("UPDATE bot_conversations SET status = 'archived' WHERE conversation_id = ?")
      .run(conv.conversation.conversation_id);
    db2.close();
    release();
    const res = await pending;
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("CHAT_REQUEST_NEEDS_RECONCILE");
    const req = queryRows(f.tenantDir, "bot_chat_requests")[0];
    expect(req.status).toBe("needs_reconcile");
    expect(queryRows(f.tenantDir, "bot_messages").filter((m) => m.role === "assistant")).toHaveLength(0);
  }, 15000);

  it("reconcile scanner：finished 無 usage、usage 對非 finished journal、started 未結案 → owner needs_reconcile", async () => {
    const f = setup();
    const conv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    const db = CatalogDb.open(f.tenantDir);
    try {
      const makeReq = (key: string, status = "completed") => {
        const req = insertBotChatRequest(db.db, {
          tenant_id: "demo-tenant",
          conversation_id: conv.conversation.conversation_id,
          bot_id: "workspace-assistant",
          idempotency_key: key,
          idempotency_digest: `idem-${key}`,
          execution_binding_digest: "bind",
          expires_at: "2099-01-01T00:00:00.000Z",
        });
        db.db.prepare("UPDATE bot_chat_requests SET status = ? WHERE request_id = ?").run(status, req.request_id);
        return req.request_id;
      };
      const reqFinishedNoUsage = makeReq("finished-no-usage");
      const finishedJournal = insertBotCallJournal(db.db, {
        tenant_id: "demo-tenant",
        owner_type: "chat",
        owner_id: reqFinishedNoUsage,
        owner_attempt_id: "att1",
        purpose: "chat",
        call_index: 1,
        actor_type: "bot",
        actor_id: "workspace-assistant",
        bot_id: "workspace-assistant",
        conversation_id: conv.conversation.conversation_id,
        request_id: reqFinishedNoUsage,
        provider: "custom-openai",
        model: "m-chat",
        model_source: "bot_primary",
        fence_token: 1,
        role_execution_context_digest: "role-exec-digest",
        policy_digest: "policy-digest",
      });
      db.db.prepare("UPDATE bot_call_journal SET status = 'finished', finished_at = ? WHERE journal_id = ?").run(new Date().toISOString(), finishedJournal);
      const reqStarted = makeReq("started", "in_progress");
      const startedJournal = insertBotCallJournal(db.db, {
        tenant_id: "demo-tenant",
        owner_type: "chat",
        owner_id: reqStarted,
        owner_attempt_id: "att2",
        purpose: "chat",
        call_index: 1,
        actor_type: "bot",
        actor_id: "workspace-assistant",
        bot_id: "workspace-assistant",
        conversation_id: conv.conversation.conversation_id,
        request_id: reqStarted,
        provider: "custom-openai",
        model: "m-chat",
        model_source: "bot_primary",
        fence_token: 1,
        role_execution_context_digest: "role-exec-digest",
        policy_digest: "policy-digest",
      });
      const reqMismatch = makeReq("mismatch", "completed");
      const mismatchJournal = insertBotCallJournal(db.db, {
        tenant_id: "demo-tenant",
        owner_type: "chat",
        owner_id: reqMismatch,
        owner_attempt_id: "att3",
        purpose: "chat",
        call_index: 1,
        actor_type: "bot",
        actor_id: "workspace-assistant",
        bot_id: "workspace-assistant",
        conversation_id: conv.conversation.conversation_id,
        request_id: reqMismatch,
        provider: "custom-openai",
        model: "m-chat",
        model_source: "bot_primary",
        fence_token: 1,
        role_execution_context_digest: "role-exec-digest",
        policy_digest: "policy-digest",
      });
      db.db.prepare("UPDATE bot_call_journal SET status = 'failed' WHERE journal_id = ?").run(mismatchJournal);
      db.db
        .prepare(
          `INSERT INTO usage_ledger (timestamp, role_id, provider, model, input_tokens, cached_tokens, output_tokens, estimated_usd, cost_unknown, actor_type, actor_id, bot_id, role_execution_context_digest, policy_digest, journal_id, request_id, purpose)
           VALUES (?, 'assistant', 'custom-openai', 'm-chat', 1, 0, 1, 0.01, 0, 'bot', 'workspace-assistant', 'workspace-assistant', 'role-exec-digest', 'policy-digest', ?, ?, 'chat')`,
        )
        .run(new Date().toISOString(), mismatchJournal, reqMismatch);
      const summary = reconcileBotChatState(db.db);
      expect(summary.journal_started_unsettled).toContain(startedJournal);
      expect(summary.journal_usage_missing).toContain(finishedJournal);
      expect(summary.usage_journal_mismatch).toContain(mismatchJournal);
      for (const id of [reqFinishedNoUsage, reqStarted, reqMismatch]) {
        expect(queryRows(f.tenantDir, "bot_chat_requests", "WHERE request_id = ?", [id])[0].status).toBe(
          "needs_reconcile",
        );
      }
    } finally {
      db.close();
    }
  });
});

describe("P1-2 projection transaction / restore / seed / marker", () => {
  it("verify 期間 pending marker 仍存在（不得先清再驗）", async () => {
    let markerSeenDuringVerify = false;
    const markerPath = () => {
      // 用 temp registry? tenant bot dir under setup temp; captured via closure after setup
      return ''; // replaced below
    };
    void markerPath;
    let f!: ReturnType<typeof setup>;
    const fault: ProjectionFaultHook = (stage: ProjectionFaultStage) => {
      if (stage === "verify") {
        const botDir = path.join(f.tenantDir, "overrides", "bots", botIdSafeDir("role:copywriter"));
        markerSeenDuringVerify = fs.existsSync(path.join(botDir, "projection_state.json"));
        throw new Error("injected verify fault");
      }
    };
    f = setup({ fault });
    writeRoleOverride(f, "copywriter", { provider: "custom-openai", model: "m-primary" });
    const detail = await json(await f.app.request("/api/roles/detail?tenant=demo-tenant&ref=copywriter"));
    const patch = await f.app.request("/api/roles/copywriter", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        expected_sha256: detail.role.sha256,
        patch: { model_binding: { provider: "custom-openai", model: "m-stage" } },
      }),
    });
    expect(patch.status).toBe(500);
    expect((await json(patch)).code).toBe("PROJECTION_WRITE_FAILED");
    expect(markerSeenDuringVerify).toBe(true);
    // 舊權威已還原（m-primary）
    const after = await json(await f.app.request("/api/roles/detail?tenant=demo-tenant&ref=copywriter"));
    expect(after.role.model_binding.model).toBe("m-primary");
  });

  it("restore-defaults verify fault → 500 且舊 override 完整還原、投影仍可用；重跑成功", async () => {
    let failVerify = true;
    const fault: ProjectionFaultHook = (stage) => {
      if (stage === "verify" && failVerify) throw new Error("injected restore-defaults verify fault");
    };
    const f = setup({ fault });
    const overridePath = writeRoleOverride(f, "copywriter", {
      provider: "custom-openai",
      model: "m-primary",
    });
    // seed + projection 先就緒
    runBotProjectionSeed({ registryDir: f.regDir, tenantsRoot: f.tenants.tenantsRoot, configPath: f.configPath });
    const beforeSha = (await import("node:crypto"))
      .createHash("sha256")
      .update(fs.readFileSync(overridePath, "utf8"))
      .digest("hex");
    const res = await f.app.request("/api/roles/restore-defaults", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", clear_custom: true }),
    });
    expect(res.status).toBe(500);
    expect((await json(res)).code).toBe("PROJECTION_WRITE_FAILED");
    expect(fs.existsSync(overridePath)).toBe(true);
    const afterSha = (await import("node:crypto"))
      .createHash("sha256")
      .update(fs.readFileSync(overridePath, "utf8"))
      .digest("hex");
    expect(afterSha).toBe(beforeSha);
    // 舊權威仍可被舊 resolver/投影讀到
    const detail = await json(await f.app.request("/api/roles/detail?tenant=demo-tenant&ref=copywriter"));
    expect(detail.role.model_binding.model).toBe("m-primary");
    // 取消 fault 後可正常重跑
    failVerify = false;
    const retry = await f.app.request("/api/roles/restore-defaults", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", clear_custom: true }),
    });
    expect(retry.status).toBe(200);
    expect(fs.existsSync(overridePath)).toBe(false);
  }, 15000);

  it("custom role delete 投影 fault → 500 且角色目錄/投影完整還原；重跑成功", async () => {
    let failNext = false;
    const fault: ProjectionFaultHook = (stage) => {
      if (stage === "write_projection" && failNext) {
        failNext = false;
        throw new Error("injected custom delete fault");
      }
    };
    const f = setup({ fault });
    const created = await f.app.request("/api/roles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        slug: "temp-delete",
        schema: "positioning.schema.json",
        model_binding: { provider: "custom-openai", model: "m-custom" },
      }),
    });
    expect(created.status).toBe(200);
    const customDir = path.join(f.tenantDir, "overrides", "roles", "temp-delete");
    const botDir = path.join(f.tenantDir, "overrides", "bots", botIdSafeDir("role:temp-delete"));
    const profileBefore = fs.readFileSync(path.join(customDir, "profile.yaml"), "utf8");
    failNext = true;
    const deleted = await f.app.request("/api/roles/temp-delete?tenant=demo-tenant", { method: "DELETE" });
    expect(deleted.status).toBe(500);
    expect(fs.existsSync(path.join(customDir, "profile.yaml"))).toBe(true);
    expect(fs.readFileSync(path.join(customDir, "profile.yaml"), "utf8")).toBe(profileBefore);
    expect(fs.existsSync(path.join(botDir, "bot.override.yaml"))).toBe(true);
    const retry = await f.app.request("/api/roles/temp-delete?tenant=demo-tenant", { method: "DELETE" });
    expect(retry.status).toBe(200);
    expect(fs.existsSync(customDir)).toBe(false);
    expect(fs.existsSync(botDir)).toBe(false);
  }, 15000);

  it("seed 多檔 transaction：write_projection fault → 全部投影檔還原、零半寫、無 marker", () => {
    const f = setup();
    // 先建立可被 seed 改寫的 tenant override 檔：直接改 registry base? 用 temp tenant role override 改內容
    // 這裡用 assistant_model 新增 tenant workspace-assistant 投影，再移除並以 fault 重跑
    const wsPath = path.join(
      f.tenantDir,
      "overrides",
      "bots",
      botIdSafeDir("workspace-assistant"),
      "bot.override.yaml",
    );
    expect(fs.existsSync(wsPath)).toBe(true);
    const before = fs.readFileSync(wsPath, "utf8");
    // 移除投影檔，再 fault 在 write_projection：seed 會嘗試重建 → 失敗應還原到不存在且無殘留 marker
    fs.rmSync(wsPath, { force: true });
    expect(fs.existsSync(wsPath)).toBe(false);
    let faulted = false;
    const fault: ProjectionFaultHook = (stage) => {
      if (stage === "write_projection" && !faulted) {
        faulted = true;
        throw new Error("injected seed fault");
      }
    };
    expect(() =>
      runBotProjectionSeed({
        registryDir: f.regDir,
        tenantsRoot: f.tenants.tenantsRoot,
        configPath: f.configPath,
        fault,
      }),
    ).toThrow(/projection/i);
    expect(faulted).toBe(true);
    expect(fs.existsSync(wsPath)).toBe(false);
    const botDir = path.dirname(wsPath);
    expect(fs.existsSync(path.join(botDir, "projection_state.json"))).toBe(false);
    // 再跑一次（無 fault）成功重建，內容一致
    const res = runBotProjectionSeed({
      registryDir: f.regDir,
      tenantsRoot: f.tenants.tenantsRoot,
      configPath: f.configPath,
    });
    expect(res.verified).toBe(true);
    expect(fs.readFileSync(wsPath, "utf8")).toBe(before);
  }, 15000);
});

describe("P1-3 registry 身份 / nested override / containment / skills", () => {
  function rewriteBaseBot(regDir: string, botId: string, mutate: (doc: Record<string, unknown>) => void): void {
    const dir = path.join(regDir, "bots", botIdSafeDir(botId));
    const file = path.join(dir, "bot.yaml");
    const doc = parseYaml(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    mutate(doc);
    fs.writeFileSync(file, stringifyYaml(doc), "utf8");
  }

  it("role id ↔ role_ref / kind 不一致 → 只 quarantine 該 bot，其他 bot 正常", () => {
    const f = setup();
    rewriteBaseBot(f.regDir, "role:copywriter", (doc) => {
      doc.role_ref = "strategist";
    });
    const bad = loadBotEntry({ registryDir: f.regDir, tenantDir: f.tenantDir, botId: "role:copywriter" })!;
    expect(bad.available).toBe(false);
    const good = loadBotEntry({ registryDir: f.regDir, tenantDir: f.tenantDir, botId: "role:strategist" })!;
    expect(good.available).toBe(true);

    rewriteBaseBot(f.regDir, "role:copywriter", (doc) => {
      doc.id = "role:copywriter";
      doc.role_ref = "copywriter";
      doc.kind = "orchestrator";
    });
    const badKind = loadBotEntry({ registryDir: f.regDir, tenantDir: f.tenantDir, botId: "role:copywriter" })!;
    expect(badKind.available).toBe(false);
  });

  it("nested override 只寫 tools:[] / a2a.inbox.max_hops：省略欄位繼承 base", () => {
    const f = setup();
    const base = loadBotEntry({ registryDir: f.regDir, tenantDir: f.tenantDir, botId: "role:copywriter" })!;
    expect(base.available).toBe(true);
    if (!base.available) throw new Error("expected base bot available");
    const baseProposalCount = base.bot.config.capabilities.proposal_kinds.length;
    const baseAllow = base.bot.config.a2a.inbox.allow;
    expect(baseProposalCount).toBeGreaterThan(0);
    writeTenantBotOverride(f.tenants.tenantsRoot, "demo-tenant", "role:copywriter", [
      "capabilities:",
      "  tools: []",
      "a2a:",
      "  inbox:",
      "    max_hops: 1",
    ]);
    const merged = loadBotEntry({ registryDir: f.regDir, tenantDir: f.tenantDir, botId: "role:copywriter" })!;
    expect(merged.available).toBe(true);
    if (merged.available) {
      expect(merged.bot.config.capabilities.tools).toEqual([]);
      expect(merged.bot.config.capabilities.proposal_kinds.length).toBe(baseProposalCount);
      expect(merged.bot.config.a2a.inbox.allow).toEqual(baseAllow);
      expect(merged.bot.config.a2a.inbox.max_hops).toBe(1);
    }
  });

  it("symlink 投影目錄指向 root 外 → 寫入被拒、root 外零寫入；讀取 symlink 也 quarantine", () => {
    const f = setup();
    const outside = fs.mkdtempSync(path.join(f.tenants.tempRoot, "outside-bot-"));
    cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }));
    const botDir = path.join(f.tenantDir, "overrides", "bots", botIdSafeDir("orchestrator"));
    fs.rmSync(botDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(botDir), { recursive: true });
    fs.symlinkSync(outside, botDir);
    expect(() =>
      writeOrchestratorModelOverride({
        registryDir: f.regDir,
        tenantDir: f.tenantDir,
        patch: { model_binding: { provider: "custom-openai", model: "m-chat" } },
        validateBinding: (value) => value as { provider: string; model: string },
        validatePurposeOverrides: () => ({}),
      }),
    ).toThrow();
    expect(fs.existsSync(path.join(outside, "bot.override.yaml"))).toBe(false);

    // base bot 目錄 symlink 到 root 外 → loader quarantine
    const outsideBase = fs.mkdtempSync(path.join(f.tenants.tempRoot, "outside-base-"));
    cleanups.push(() => fs.rmSync(outsideBase, { recursive: true, force: true }));
    const baseBotDir = path.join(f.regDir, "bots", botIdSafeDir("role:copywriter"));
    fs.cpSync(baseBotDir, outsideBase, { recursive: true });
    fs.rmSync(baseBotDir, { recursive: true, force: true });
    fs.symlinkSync(outsideBase, baseBotDir);
    const entry = loadBotEntry({ registryDir: f.regDir, tenantDir: f.tenantDir, botId: "role:copywriter" })!;
    expect(entry.available).toBe(false);
  });

  it("未知 skill fail closed；合法 skill 仍可用；missing skill content digest 不合成假資料", () => {
    const f = setup();
    writeTenantBotOverride(f.tenants.tenantsRoot, "demo-tenant", "role:copywriter", [
      "skills:",
      "  - definitely-not-a-real-skill",
    ]);
    const bad = loadBotEntry({ registryDir: f.regDir, tenantDir: f.tenantDir, botId: "role:copywriter" })!;
    expect(bad.available).toBe(false);

    writeTenantBotOverride(f.tenants.tenantsRoot, "demo-tenant", "role:copywriter", [
      "skills:",
      "  - copywriting",
    ]);
    const good = loadBotEntry({ registryDir: f.regDir, tenantDir: f.tenantDir, botId: "role:copywriter" })!;
    expect(good.available).toBe(true);
    if (good.available) {
      expect(() =>
        computeRoleExecutionContextDigest({
          tenant: "demo-tenant",
          bot_id: "role:copywriter",
          role_ref: "copywriter",
          purpose: "chat",
          scope: { brand: null, campaign: null, stage: null, mode: null },
          prompt_modules: good.bot.config.prompt_modules,
          skills: ["definitely-missing-skill"],
          tenantDir: f.tenantDir,
          registryDir: f.regDir,
        }),
      ).toThrow();
    }
  });
});

describe("P1-4 resolver fail closed", () => {
  const registryDir = path.join(process.cwd(), "registry");

  function resolverSetup() {
    const tenants = makeTempTenants(cleanups);
    const configPath = makeTempConfig(cleanups, {
      includeCustomOpenAI: false,
      providersExtraYaml: [
        "  custom-keyed:",
        "    baseUrl: http://127.0.0.1:1/v1",
        "    requiresApiKey: true",
        "    custom_models:",
        "      - id: m-primary",
        "      - id: m-chat",
        "      - id: m-exec",
        "      - id: m-review",
        "      - id: m-role",
      ],
    });
    const credentialsPath = path.join(tenants.tempRoot, "missing-creds.json");
    const tenantDir = path.join(tenants.tenantsRoot, "demo-tenant");
    const providerOptions = { configPath, credentialsPath, env: {} };
    writeRoleOverride(
      { tenants },
      "copywriter",
      { provider: "custom-keyed", model: "m-primary" },
    );
    writeTenantBotOverride(tenants.tenantsRoot, "demo-tenant", "role:copywriter", [
      "model_binding:",
      "  provider: custom-keyed",
      "  model: m-primary",
      "purpose_overrides:",
      "  chat:",
      "    provider: custom-keyed",
      "    model: m-chat",
      "  execute:",
      "    provider: custom-keyed",
      "    model: m-exec",
      "  review:",
      "    provider: custom-keyed",
      "    model: m-review",
      "  a2a_summary:",
      "    provider: custom-keyed",
      "    model: m-chat",
    ]);
    return { tenants, tenantDir, providerOptions };
  }

  it("缺金鑰：execute / review / a2a_summary 一律 unavailable CREDENTIAL_NOT_READY；chat 仍 offline 可用", () => {
    const f = resolverSetup();
    for (const purpose of ["execute", "review", "a2a_summary"] as const) {
      const res = resolveBotModel({
        tenant: "demo-tenant",
        botId: "role:copywriter",
        purpose,
        registryDir,
        tenantDir: f.tenantDir,
        providerOptions: f.providerOptions,
      });
      expect(res.available, purpose).toBe(false);
      if (!res.available) {
        expect(res.reason_code, purpose).toBe("CREDENTIAL_NOT_READY");
      }
    }
    const chatRes = resolveBotModel({
      tenant: "demo-tenant",
      botId: "role:copywriter",
      purpose: "chat",
      registryDir,
      tenantDir: f.tenantDir,
      providerOptions: f.providerOptions,
    });
    expect(chatRes.available).toBe(true);
    if (chatRes.available) expect(chatRes.model.credential_ready).toBe(false);
  });

  it("malformed project override container（string/array）與磁碟毀損 JSON → PROJECT_MODEL_OVERRIDE_INVALID", () => {
    const f = resolverSetup();
    const project = {
      brandId: "nordic-roast",
      campaignId: "camp-bad",
      stageId: "S3_COPY",
      roleRef: "copywriter",
    };
    for (const bad of [
      { stage_models: "malformed" },
      { stage_models: ["x"] },
      { role_bindings: "malformed" },
      { checker_stage_models: 123 },
    ]) {
      const res = resolveBotModel({
        tenant: "demo-tenant",
        botId: "role:copywriter",
        purpose: "execute",
        project,
        projectOverrides: bad as any,
        registryDir,
        tenantDir: f.tenantDir,
        providerOptions: f.providerOptions,
      });
      expect(res.available).toBe(false);
      if (!res.available) {
        expect(res.reason_code).toBe("PROJECT_MODEL_OVERRIDE_INVALID");
        expect(res.source_ref).toBeTruthy();
      }
    }
    // 磁碟 JSON 損毀
    const dir = path.join(f.tenantDir, "campaigns", "nordic-roast", "camp-bad");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "campaign_state.json"), "{not-json", "utf8");
    const diskBad = resolveBotModel({
      tenant: "demo-tenant",
      botId: "role:copywriter",
      purpose: "execute",
      project,
      registryDir,
      tenantDir: f.tenantDir,
      providerOptions: f.providerOptions,
    });
    expect(diskBad.available).toBe(false);
    if (!diskBad.available) expect(diskBad.reason_code).toBe("PROJECT_MODEL_OVERRIDE_INVALID");

    // 無效 binding（provider 空）同樣 fail closed
    const entry = loadBotEntry({ registryDir, tenantDir: f.tenantDir, botId: "role:copywriter" })!;
    if (!entry.available) throw new Error("expected copywriter bot available");
    const invalidBinding = selectBotModelForPurpose({
      bot: entry.bot as any,
      purpose: "execute",
      project,
      overrides: { stage_models: { S3_COPY: { provider: "", model: "m" } } } as any,
    });
    expect(invalidBinding.ok).toBe(false);
    if (!invalidBinding.ok) expect(invalidBinding.reason_code).toBe("PROJECT_MODEL_OVERRIDE_INVALID");
  });

  it("project.roleRef 與 bot.role_ref 不符 → BOT_ROLE_SCOPE_MISMATCH（不得借他人 binding）", () => {
    const f = resolverSetup();
    const res = resolveBotModel({
      tenant: "demo-tenant",
      botId: "role:copywriter",
      purpose: "execute",
      project: {
        brandId: "nordic-roast",
        campaignId: "camp-1",
        stageId: "S3_COPY",
        roleRef: "strategist",
      },
      projectOverrides: { role_bindings: { strategist: { provider: "custom-openai", model: "m-role" } } },
      registryDir,
      tenantDir: f.tenantDir,
      providerOptions: f.providerOptions,
    });
    expect(res.available).toBe(false);
    if (!res.available) expect(res.detail_code).toBe("BOT_ROLE_SCOPE_MISMATCH");
  });
});

describe("P1-5 custom role 新入口 availability / grammar", () => {
  it("disabled model / unknown provider → 409 MODEL_DISABLED 零 FS 寫入；非法 slug → 400 零寫入", async () => {
    const f = setup();
    const customDir = path.join(f.tenantDir, "overrides", "roles", "bad-role");
    const botDir = path.join(f.tenantDir, "overrides", "bots", botIdSafeDir("role:bad-role"));
    const disabled = await f.app.request("/api/roles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        slug: "bad-role",
        schema: "positioning.schema.json",
        model_binding: { provider: "custom-openai", model: "m-not-enabled" },
      }),
    });
    expect(disabled.status).toBe(409);
    expect((await json(disabled)).code).toBe("MODEL_DISABLED");
    expect(fs.existsSync(customDir)).toBe(false);
    expect(fs.existsSync(botDir)).toBe(false);

    const unknownProvider = await f.app.request("/api/roles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        slug: "bad-role",
        schema: "positioning.schema.json",
        model_binding: { provider: "no-such-provider", model: "m" },
      }),
    });
    expect(unknownProvider.status).toBe(409);
    expect((await json(unknownProvider)).code).toBe("MODEL_DISABLED");
    expect(fs.existsSync(customDir)).toBe(false);

    const uppercase = await f.app.request("/api/roles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        slug: "Bad-Slug",
        schema: "positioning.schema.json",
        model_binding: { provider: "custom-openai", model: "m-custom" },
      }),
    });
    expect(uppercase.status).toBe(400);
    expect((await json(uppercase)).code).toBe("INVALID_PARAM");
    expect(fs.existsSync(path.join(f.tenantDir, "overrides", "roles", "Bad-Slug"))).toBe(false);
  });
});

describe("P1-6 writeTarget canonical / scope / idempotency", () => {
  it("跨 tenant/brand/campaign、未知 key/alias、非 campaign conversation 全部拒絕且零 request/message/responder", async () => {
    const f = setup({ responder: modelResponder() });
    const conv = await createConversation(f.app, "workspace-assistant", {
      scope_kind: "campaign",
      brand_id: "nordic-roast",
      campaign_id: "camp-1",
    });
    const cases: Array<{ target: unknown; status: number; code: string }> = [
      { target: { tenant: "other-tenant", brand: "nordic-roast", campaignId: "camp-1" }, status: 409, code: "CONVERSATION_SCOPE_MISMATCH" },
      { target: { tenant: "demo-tenant", brand: "other-brand", campaignId: "camp-1" }, status: 409, code: "CONVERSATION_SCOPE_MISMATCH" },
      { target: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-2" }, status: 409, code: "CONVERSATION_SCOPE_MISMATCH" },
      { target: { tenant: "demo-tenant", brandId: "nordic-roast", campaignId: "camp-1" }, status: 400, code: "INVALID_WRITE_TARGET" },
      { target: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-1", extra: true }, status: 400, code: "INVALID_WRITE_TARGET" },
      { target: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-missing" }, status: 409, code: "CONVERSATION_SCOPE_MISMATCH" },
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const res = await chat(f.app, "workspace-assistant", {
        conversation_id: conv.conversation.conversation_id,
        message: "hi",
        idempotency_key: `bad-target-${i}`,
        brand: "nordic-roast",
        campaignId: "camp-1",
        writeTarget: cases[i]!.target,
      });
      expect(res.status, `case ${i}`).toBe(cases[i]!.status);
      expect(res.body.code, `case ${i}`).toBe(cases[i]!.code);
    }
    // target 與 conversation scope 相符但專案不存在 → 404
    const conv2 = await createConversation(f.app, "workspace-assistant", {
      scope_kind: "campaign",
      brand_id: "nordic-roast",
      campaign_id: "camp-2",
    });
    fs.rmSync(path.join(f.tenantDir, "campaigns", "nordic-roast", "camp-2"), { recursive: true, force: true });
    const missingCampaign = await chat(f.app, "workspace-assistant", {
      conversation_id: conv2.conversation.conversation_id,
      message: "hi",
      idempotency_key: "missing-campaign",
      brand: "nordic-roast",
      campaignId: "camp-2",
      writeTarget: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-2" },
    });
    expect(missingCampaign.status).toBe(404);
    expect(missingCampaign.body.code).toBe("WRITE_TARGET_NOT_FOUND");
    // 非 campaign scope conversation 帶 writeTarget
    const tenantConv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    const nonCampaign = await chat(f.app, "workspace-assistant", {
      conversation_id: tenantConv.conversation.conversation_id,
      message: "hi",
      idempotency_key: "tenant-target",
      writeTarget: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-1" },
    });
    expect(nonCampaign.status).toBe(409);
    expect(nonCampaign.body.code).toBe("CONVERSATION_SCOPE_MISMATCH");
    expect(f.calls).toHaveLength(0);
    expect(queryRows(f.tenantDir, "bot_chat_requests")).toHaveLength(0);
    expect(queryRows(f.tenantDir, "bot_messages")).toHaveLength(0);
  });

  it("合法 canonical target 可完成；同 key 跨 scope target 拒絕；同 key 同 target → replay", async () => {
    const f = setup({ responder: modelResponder() });
    const conv = await createConversation(f.app, "workspace-assistant", {
      scope_kind: "campaign",
      brand_id: "nordic-roast",
      campaign_id: "camp-1",
    });
    const first = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation.conversation_id,
      message: "canonical",
      idempotency_key: "wt-key",
      brand: "nordic-roast",
      campaignId: "camp-1",
      writeTarget: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-1" },
    });
    expect(first.status).toBe(200);
    expect(first.body.responder_mode).toBe("model");
    const msgs = queryRows(f.tenantDir, "bot_messages", "ORDER BY seq");
    expect(JSON.parse(msgs[0].write_target_json)).toEqual({
      tenant: "demo-tenant",
      brand: "nordic-roast",
      campaignId: "camp-1",
    });
    expect(JSON.parse(msgs[0].source_scope_json).write_target).toEqual({
      tenant: "demo-tenant",
      brand: "nordic-roast",
      campaignId: "camp-1",
    });

    // 同 key 改 writeTarget（即使 message 相同）→ 不得 replay
    const changed = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation.conversation_id,
      message: "canonical",
      idempotency_key: "wt-key",
      brand: "nordic-roast",
      campaignId: "camp-1",
      writeTarget: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-1" },
    });
    const differentTargetSameKey = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation.conversation_id,
      message: "canonical",
      idempotency_key: "wt-key",
      brand: "nordic-roast",
      campaignId: "camp-1",
      writeTarget: { tenant: "demo-tenant", brand: "other-brand", campaignId: "camp-1" },
    });
    expect(differentTargetSameKey.status).toBe(409);
    expect(differentTargetSameKey.body.code).toBe("CONVERSATION_SCOPE_MISMATCH");
    expect(f.calls).toHaveLength(1);
    expect(changed.status).toBe(200);
    expect(changed.body.replayed).toBe(true);
    expect(f.calls).toHaveLength(1);

    // 另一個 conversation 的 camp-2 用同一 key 不同 target → conflict（不同 conversation 本身獨立，但 idempotency
    // key 作用域是 conversation；改用同 conversation 的 pending/已完成驗證已足夠；此處測無法改 target 的 alias）
    const alias = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation.conversation_id,
      message: "canonical",
      idempotency_key: "wt-key",
      brand: "nordic-roast",
      campaignId: "camp-1",
      writeTarget: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-1", brandId: "x" },
    });
    expect(alias.status).toBe(400);
    expect(alias.body.code).toBe("INVALID_WRITE_TARGET");
  });

  it("conversation PATCH：scope 欄位不可變 409；open→archived 精確 200 且 DB 狀態更新", async () => {
    const f = setup({ responder: modelResponder() });
    const conv = await createConversation(f.app, "workspace-assistant", {
      scope_kind: "campaign",
      brand_id: "nordic-roast",
      campaign_id: "camp-1",
    });
    const url = `/api/bots/workspace-assistant/conversations/${conv.conversation.conversation_id}`;
    const scopeChange = await f.app.request(url, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        scope_kind: "brand",
        brand_id: "other-brand",
        campaign_id: "camp-2",
      }),
    });
    expect(scopeChange.status).toBe(409);
    expect((await json(scopeChange)).code).toBe("CONVERSATION_SCOPE_IMMUTABLE");
    const beforeRow = queryRows(
      f.tenantDir,
      "bot_conversations",
      "WHERE conversation_id = ?",
      [conv.conversation.conversation_id],
    )[0];
    expect(beforeRow.status).toBe("open");
    expect(beforeRow.scope_kind).toBe("campaign");
    expect(beforeRow.brand_id).toBe("nordic-roast");
    expect(beforeRow.campaign_id).toBe("camp-1");

    const archive = await f.app.request(url, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", status: "archived" }),
    });
    expect(archive.status).toBe(200);
    const archiveBody = await json(archive);
    expect(archiveBody.conversation.status).toBe("archived");
    const afterRow = queryRows(
      f.tenantDir,
      "bot_conversations",
      "WHERE conversation_id = ?",
      [conv.conversation.conversation_id],
    )[0];
    expect(afterRow.status).toBe("archived");
    expect(afterRow.scope_kind).toBe("campaign");
    expect(afterRow.brand_id).toBe("nordic-roast");
    expect(afterRow.campaign_id).toBe("camp-1");
  });
});

describe("P1-7 tool content guard", () => {
  it("unit：合法 typed asset ref 通過；敏感 key / 絕對路徑 / base64 / cookie / authorization 拒絕", () => {
    expect(() =>
      assertSafeBotToolContent(null, {
        assets: [{ kind: "image", asset_id: "asset-1", version_id: "v1", sha256: "a".repeat(64) }],
      }),
    ).not.toThrow();
    const bads: unknown[] = [
      { file_path: "/etc/passwd" },
      { items: [{ api_key: "sk-fake" }] },
      { nested: { token: "abc" } },
      { "api-key": "abc" },
      { url: "/Users/kaecer/secret" },
      { data: "A".repeat(80) + "==" },
      { header: "Bearer abcdef" },
      { cookie: "session=abc" },
      { authorization: "Basic dXNlcjpwYXNz" },
    ];
    for (const bad of bads) {
      expect(() => assertSafeBotToolContent(null, bad)).toThrow(BotContentGuardError);
    }
    expect(() => assertSafeBotToolContent("file:///etc/passwd", null)).toThrow(BotContentGuardError);
  });

  it("chat mock 回傳敏感 tool 欄位：needs_reconcile、成本保存、DB/API 均無敏感內容", async () => {
    const f = setup({
      responder: modelResponder({
        tool_messages: [
          {
            content_text: "查詢結果",
            content_json: { file_path: "/etc/passwd", nested: { api_key: "sk-fake-123" } },
          },
        ],
      }),
    });
    const conv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    const res = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation.conversation_id,
      message: "use tool",
      idempotency_key: "unsafe-tool",
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("CHAT_REQUEST_NEEDS_RECONCILE");
    const req = queryRows(f.tenantDir, "bot_chat_requests")[0];
    expect(req.status).toBe("needs_reconcile");
    expect(req.error_code).toBe("UNSAFE_TOOL_CONTENT");
    // 成本保留
    const usage = queryRows(f.tenantDir, "usage_ledger", "WHERE purpose = 'chat'");
    expect(usage).toHaveLength(1);
    expect(usage[0].estimated_usd).toBeCloseTo(0.01);
    expect(usage[0].cost_unknown).toBe(0);
    const journal = queryRows(f.tenantDir, "bot_call_journal")[0];
    expect(journal.status).toBe("finished");
    expect(journal.usage_ledger_id).toBe(usage[0].id);
    // 無 tool/assistant message；DB raw bytes 與 messages API 無敏感字串
    const msgs = queryRows(f.tenantDir, "bot_messages");
    expect(msgs.map((m) => m.role)).toEqual(["user"]);
    const raw = fs.readFileSync(path.join(f.tenantDir, "assets", "catalog.db"));
    expect(raw.includes(Buffer.from("sk-fake-123", "utf8"))).toBe(false);
    expect(raw.includes(Buffer.from("/etc/passwd", "utf8"))).toBe(false);
    const apiMsgs = await json(
      await f.app.request(
        `/api/bots/workspace-assistant/conversations/${conv.conversation.conversation_id}/messages?tenant=demo-tenant`,
      ),
    );
    expect(JSON.stringify(apiMsgs)).not.toContain("sk-fake-123");
    expect(JSON.stringify(apiMsgs)).not.toContain("/etc/passwd");
  }, 15000);

  it("provider 回傳後 commit/postprocess 例外 → needs_reconcile 且已知成本保存", async () => {
    const f = setup({
      responder: modelResponder({
        usage: { input_tokens: 3, output_tokens: 2, estimated_usd: 0.03 },
        text: { bad: true } as unknown as string,
      }),
    });
    const conv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    const res = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation.conversation_id,
      message: "bigint",
      idempotency_key: "bigint-key",
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("CHAT_REQUEST_NEEDS_RECONCILE");
    const req = queryRows(f.tenantDir, "bot_chat_requests")[0];
    expect(req.status).toBe("needs_reconcile");
    expect(req.error_code).toBe("CHAT_POSTPROCESS_FAILED");
    const usage = queryRows(f.tenantDir, "usage_ledger", "WHERE purpose = 'chat'");
    expect(usage).toHaveLength(1);
    expect(usage[0].estimated_usd).toBeCloseTo(0.03);
    expect(usage[0].cost_unknown).toBe(0);
    const journal = queryRows(f.tenantDir, "bot_call_journal")[0];
    expect(journal.status).toBe("finished");
    expect(journal.usage_ledger_id).toBe(usage[0].id);
    expect(queryRows(f.tenantDir, "bot_messages").some((m) => m.role === "assistant")).toBe(false);
  }, 15000);
});

describe("P1-8 actor 歸屬 / usage invariant", () => {
  it("recordUsage：bot/orchestrator actor 缺 digests 拒絕；DB CHECK 也拒絕 raw insert", () => {
    const f = setup();
    const db = CatalogDb.open(f.tenantDir);
    try {
      expect(() =>
        db.recordUsage({
          role_id: "copywriter",
          provider: "custom-openai",
          model: "m-chat",
          actor_type: "bot",
          actor_id: "role:copywriter",
          bot_id: "role:copywriter",
        }),
      ).toThrow(/role_execution_context_digest/);
      expect(() =>
        db.recordUsage({
          role_id: "orchestrator",
          provider: "custom-openai",
          model: "m-chat",
          actor_type: "orchestrator",
          actor_id: "orchestrator",
          bot_id: "orchestrator",
          role_execution_context_digest: "r",
        }),
      ).toThrow(/policy_digest/);
      const okId = db.recordUsage({
        role_id: "orchestrator",
        provider: "custom-openai",
        model: "m-chat",
        actor_type: "orchestrator",
        actor_id: "orchestrator",
        bot_id: "orchestrator",
        role_execution_context_digest: "r",
        policy_digest: "p",
      });
      expect(okId).toBeGreaterThan(0);
      expect(() =>
        db.db
          .prepare(
            `INSERT INTO usage_ledger (timestamp, role_id, provider, model, input_tokens, cached_tokens, output_tokens, estimated_usd, cost_unknown, actor_type, actor_id, bot_id)
             VALUES (?, 'orchestrator', 'custom-openai', 'm-chat', 1, 0, 1, 0.01, 0, 'orchestrator', 'orchestrator', 'orchestrator')`,
          )
          .run(new Date().toISOString()),
      ).toThrow(/CHECK|constraint/i);
    } finally {
      db.close();
    }
  });

  it("orchestrator chat 的 journal / usage actor_type = orchestrator", async () => {
    const f = setup({ responder: modelResponder() });
    writeOrchestratorModelOverride({
      registryDir: f.regDir,
      tenantDir: f.tenantDir,
      patch: { model_binding: { provider: "custom-openai", model: "m-chat" } },
      validateBinding: (value) => value as { provider: string; model: string },
      validatePurposeOverrides: () => ({}),
    });
    const conv = await createConversation(f.app, "orchestrator", { scope_kind: "tenant" });
    const res = await chat(f.app, "orchestrator", {
      conversation_id: conv.conversation.conversation_id,
      message: "route",
      idempotency_key: "orch-key",
    });
    expect(res.status).toBe(200);
    expect(queryRows(f.tenantDir, "bot_call_journal")[0].actor_type).toBe("orchestrator");
    expect(queryRows(f.tenantDir, "usage_ledger", "WHERE purpose = 'chat'")[0].actor_type).toBe(
      "orchestrator",
    );
  }, 15000);
});

describe("P1-9 snapshot responder 四象限", () => {
  async function snapshot(f: ReturnType<typeof setup>) {
    const res = await f.app.request("/api/bots?tenant=demo-tenant");
    expect(res.status).toBe(200);
    const body = await json(res);
    return body.bots.find((b: any) => b.id === "workspace-assistant");
  }

  it("無 responder + credential ready → offline_rules / responder_configured=false；chat offline 無 journal/usage", async () => {
    const f = setup();
    const ws = await snapshot(f);
    expect(ws.responder_mode).toBe("offline_rules");
    expect(ws.responder_configured).toBe(false);
    const conv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    const res = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation.conversation_id,
      message: "hi",
      idempotency_key: "offline-1",
    });
    expect(res.status).toBe(200);
    expect(res.body.responder_mode).toBe("offline_rules");
    expect(queryRows(f.tenantDir, "bot_call_journal")).toHaveLength(0);
    expect(queryRows(f.tenantDir, "usage_ledger")).toHaveLength(0);
  });

  it("有 responder + credential ready → model / responder_configured=true；chat model", async () => {
    const f = setup({ responder: modelResponder() });
    const ws = await snapshot(f);
    expect(ws.responder_mode).toBe("model");
    expect(ws.responder_configured).toBe(true);
    const conv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    const res = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation.conversation_id,
      message: "hi",
      idempotency_key: "model-1",
    });
    expect(res.status).toBe(200);
    expect(res.body.responder_mode).toBe("model");
    expect(f.calls).toHaveLength(1);
  });

  it("有 responder + 無 credential → offline_rules；chat offline、零 responder/journal/usage", async () => {
    const f = setup({ responder: modelResponder(), configRequiresKey: true });
    const ws = await snapshot(f);
    expect(ws.responder_mode).toBe("offline_rules");
    expect(ws.responder_configured).toBe(true);
    const conv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    const res = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation.conversation_id,
      message: "hi",
      idempotency_key: "nokey-1",
    });
    expect(res.status).toBe(200);
    expect(res.body.responder_mode).toBe("offline_rules");
    expect(f.calls).toHaveLength(0);
    expect(queryRows(f.tenantDir, "bot_call_journal")).toHaveLength(0);
    expect(queryRows(f.tenantDir, "usage_ledger")).toHaveLength(0);
  });

  it("無 responder + 無 credential → offline_rules / responder_configured=false", async () => {
    const f = setup({ configRequiresKey: true });
    const ws = await snapshot(f);
    expect(ws.responder_mode).toBe("offline_rules");
    expect(ws.responder_configured).toBe(false);
  });
});

describe("P1-10 PROVIDER_IN_USE reference scan", () => {
  function editBaseBotBinding(regDir: string, botId: string, provider: string, model: string): void {
    const file = path.join(regDir, "bots", botIdSafeDir(botId), "bot.yaml");
    const doc = parseYaml(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    doc.model_binding = { provider, model };
    fs.writeFileSync(file, stringifyYaml(doc), "utf8");
  }

  it("base / 兩 tenant / custom / orchestrator+workspace / 三種 project override 引用 → 409 PROVIDER_IN_USE、零變更", async () => {
    const f = setup();
    const secondDir = makeSecondTenantCopy(f.tenants.tenantsRoot, "tenant-b");
    // 1. base bot
    editBaseBotBinding(f.regDir, "role:strategist", "custom-openai", "m-primary");
    // 2. tenant bot override（tenant-b + orchestrator）
    bindBotOverride(f.tenants.tenantsRoot, "tenant-b", "role:strategist", {
      provider: "custom-openai",
      model: "m-primary",
    });
    bindBotOverride(f.tenants.tenantsRoot, "demo-tenant", "orchestrator", {
      provider: "custom-openai",
      model: "m-chat",
    });
    // 3. tenant role override（舊 role）＋ custom role profile
    writeRoleOverride(f, "copywriter", { provider: "custom-openai", model: "m-primary" });
    const customRoleDir = path.join(f.tenantDir, "overrides", "roles", "custom-ref");
    fs.mkdirSync(customRoleDir, { recursive: true });
    fs.writeFileSync(
      path.join(customRoleDir, "profile.yaml"),
      "id: custom-ref\nmodel_binding:\n  provider: custom-openai\n  model: m-custom\n",
      "utf8",
    );
    // 4. 專案 overrides：三種 map + 第二 tenant
    createCampaignStub(f.tenants.tenantsRoot, "demo-tenant", "nordic-roast", "camp-refs", {
      role_bindings: { copywriter: { provider: "custom-openai", model: "m-role" } },
      stage_models: { S3_COPY: { provider: "custom-openai", model: "m-stage" } },
      checker_stage_models: { S3_COPY: { provider: "custom-openai", model: "m-review" } },
    });
    createCampaignStub(f.tenants.tenantsRoot, "tenant-b", "nordic-roast", "camp-b", {
      role_bindings: { strategist: { provider: "custom-openai", model: "m-role" } },
    });
    // credential 檔案
    saveProviderCredential("custom-openai", "sk-placeholder-not-real", f.credentialsPath);
    const configBefore = fs.readFileSync(f.configPath, "utf8");
    const credentialsBefore = fs.readFileSync(f.credentialsPath, "utf8");
    const wsOverridePath = path.join(
      f.tenantDir,
      "overrides",
      "bots",
      botIdSafeDir("workspace-assistant"),
      "bot.override.yaml",
    );
    const wsBefore = fs.readFileSync(wsOverridePath, "utf8");

    const scan = findProviderReferences("custom-openai", {
      registryDir: f.regDir,
      tenantsRoot: f.tenants.tenantsRoot,
      configPath: f.configPath,
    });
    const kinds = new Set(scan.references.map((r) => r.kind));
    expect(scan.scan_errors).toEqual([]);
    expect(kinds.has("base_bot")).toBe(true);
    expect(kinds.has("tenant_bot")).toBe(true);
    expect(kinds.has("tenant_role_profile")).toBe(true);
    expect(kinds.has("assistant_model")).toBe(true);
    expect(kinds.has("project_overrides")).toBe(true);
    expect(scan.references.some((r) => r.ref.includes("orchestrator"))).toBe(true);
    expect(scan.references.some((r) => r.ref.includes("workspace-assistant"))).toBe(true);
    expect(scan.references.some((r) => r.ref.includes("tenant-b"))).toBe(true);
    expect(scan.references.some((r) => r.ref.includes("custom-ref"))).toBe(true);

    const reset = await f.app.request("/api/setup/providers/custom-openai/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clear_api_key: true }),
    });
    expect(reset.status).toBe(409);
    const body = await json(reset);
    expect(body.code).toBe("PROVIDER_IN_USE");
    expect(Array.isArray(body.detail?.references)).toBe(true);
    expect(body.detail.references.length).toBe(scan.references.length);
    // config / credential / projection 零改變
    expect(fs.readFileSync(f.configPath, "utf8")).toBe(configBefore);
    expect(fs.readFileSync(f.credentialsPath, "utf8")).toBe(credentialsBefore);
    expect(fs.readFileSync(wsOverridePath, "utf8")).toBe(wsBefore);
    // provider 仍存在
    const snap = await json(await f.app.request("/api/setup/providers"));
    expect(snap.providers.some((p: any) => p.id === "custom-openai")).toBe(true);
  }, 15000);

  it("無任何引用時 reset 成功刪除 provider config / credential", async () => {
    const f = setup({ assistant_model: null });
    saveProviderCredential("custom-openai", "sk-placeholder-not-real", f.credentialsPath);
    const reset = await f.app.request("/api/setup/providers/custom-openai/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clear_api_key: true }),
    });
    expect(reset.status).toBe(200);
    const configAfter = fs.readFileSync(f.configPath, "utf8");
    expect(configAfter).not.toContain("custom-openai");
    const credAfter = parseYaml(fs.readFileSync(f.credentialsPath, "utf8")) as any;
    expect(credAfter?.providers?.["custom-openai"]).toBeUndefined();
  }, 15000);
});

// ── v2 fresh-review must-fix regressions ────────────────────────────────────

const TSX_BIN = path.join(repoRoot(), "node_modules", ".bin", "tsx");
const RACE_WORKER = path.join(repoRoot(), "tests", "helpers", "chat-race-worker.ts");

function runChatWorker(args: Record<string, unknown>): Promise<{ code: number | null; result: any; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(TSX_BIN, [RACE_WORKER, JSON.stringify(args)], {
      cwd: repoRoot(),
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("close", (code) => {
      const lines = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      let result: any = null;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          result = JSON.parse(lines[i]!);
          break;
        } catch {
          // ignore non-JSON line
        }
      }
      resolve({ code, result, stderr });
    });
  });
}

function workerArgs(
  f: ReturnType<typeof setup>,
  conversationId: string,
  key: string,
  counterFile: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    tenant: "demo-tenant",
    botId: "workspace-assistant",
    conversationId,
    message: `msg-${key}`,
    idempotencyKey: key,
    registryDir: f.regDir,
    tenantsRoot: f.tenants.tenantsRoot,
    configPath: f.configPath,
    credentialsPath: f.credentialsPath,
    counterFile,
    delayMs: 500,
    ...extra,
  };
}

function makeTrigger(tenantDir: string, sql: string): void {
  const db = new DatabaseSync(path.join(tenantDir, "assets", "catalog.db"));
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

describe("v2 P0-1 settlement 自身失敗：成本保存狀態與回應一致", () => {
  const unsafeResponder = () =>
    modelResponder({
      usage: { input_tokens: 5, cached_tokens: 0, output_tokens: 3, estimated_usd: 0.25 },
      tool_messages: [{ content_text: "x", content_json: { api_key: "sk-fake-should-not-persist" } }],
    });

  async function runUnsafeChat(f: ReturnType<typeof setup>) {
    const conv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    return chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation.conversation_id,
      message: "settle-fault",
      idempotency_key: `settle-${Math.random()}`,
    });
  }

  it("usage insert 失敗：不宣稱成本已保存、owner needs_reconcile、journal 仍保存成本、audit 留痕", async () => {
    const f = setup({ responder: unsafeResponder() });
    // 先建 conversation，再注入 recordUsage 失敗（避免影響 setup/seed）
    const conv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    const spy = vi.spyOn(CatalogDb.prototype, "recordUsage").mockImplementation(() => {
      throw new Error("injected usage insert failure");
    });
    let res: { status: number; body: any };
    try {
      res = await chat(f.app, "workspace-assistant", {
        conversation_id: conv.conversation.conversation_id,
        message: "usage-fail",
        idempotency_key: "usage-fail-key",
      });
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("CHAT_REQUEST_NEEDS_RECONCILE");
    expect(res.body.error).toContain("結算未完成");
    expect(res.body.error).toContain("成本保存狀態未知");
    expect(res.body.error).not.toContain("成本已保存");
    const req = queryRows(f.tenantDir, "bot_chat_requests")[0];
    expect(req.status).toBe("needs_reconcile");
    expect(queryRows(f.tenantDir, "usage_ledger")).toHaveLength(0);
    const journal = queryRows(f.tenantDir, "bot_call_journal")[0];
    expect(journal.status).toBe("finished");
    expect(journal.estimated_usd).toBeCloseTo(0.25);
    expect(journal.cost_unknown).toBe(0);
    const audits = queryRows(f.tenantDir, "bot_audit_log", "WHERE action = 'settlement_incomplete'");
    expect(audits).toHaveLength(1);
    expect(audits[0].reason_code).toBe("CHAT_SETTLEMENT_INCOMPLETE");
    expect(audits[0].detail_json).toContain("usage_insert_failed");
    // 無自動重試：同 key 再送仍是 needs_reconcile、provider 呼叫數不變
    const callsBefore = f.calls.length;
    const retry = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation.conversation_id,
      message: "usage-fail",
      idempotency_key: "usage-fail-key",
    });
    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe("CHAT_REQUEST_NEEDS_RECONCILE");
    expect(f.calls.length).toBe(callsBefore);
  }, 15000);

  it("owner update 失敗（trigger）：owner 留在 in_progress、journal/usage 成本仍保存、回應不宣稱成功", async () => {
    const f = setup({ responder: unsafeResponder() });
    makeTrigger(
      f.tenantDir,
      `CREATE TRIGGER fail_owner_update BEFORE UPDATE ON bot_chat_requests
       WHEN NEW.status = 'needs_reconcile'
       BEGIN SELECT RAISE(ABORT, 'injected owner update failure'); END;`,
    );
    const res = await runUnsafeChat(f);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("CHAT_REQUEST_NEEDS_RECONCILE");
    expect(res.body.error).toContain("結算未完成");
    expect(res.body.error).not.toContain("成本已保存");
    const req = queryRows(f.tenantDir, "bot_chat_requests")[0];
    expect(req.status).toBe("in_progress");
    const journal = queryRows(f.tenantDir, "bot_call_journal")[0];
    expect(journal.status).toBe("finished");
    expect(journal.estimated_usd).toBeCloseTo(0.25);
    const usage = queryRows(f.tenantDir, "usage_ledger");
    expect(usage).toHaveLength(1);
    expect(usage[0].estimated_usd).toBeCloseTo(0.25);
    expect(journal.usage_ledger_id).toBe(usage[0].id);
    const audits = queryRows(f.tenantDir, "bot_audit_log", "WHERE action = 'settlement_incomplete'");
    expect(audits).toHaveLength(1);
    expect(audits[0].detail_json).toContain("owner_update_failed");
  }, 15000);

  it("journal finish 失敗（trigger）：usage 仍保存（journal_id 空、非靜默）、owner needs_reconcile", async () => {
    const f = setup({ responder: unsafeResponder() });
    makeTrigger(
      f.tenantDir,
      `CREATE TRIGGER fail_journal_finish BEFORE UPDATE ON bot_call_journal
       WHEN NEW.status = 'finished'
       BEGIN SELECT RAISE(ABORT, 'injected journal finish failure'); END;`,
    );
    const res = await runUnsafeChat(f);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("CHAT_REQUEST_NEEDS_RECONCILE");
    expect(res.body.error).toContain("結算未完成");
    expect(res.body.error).not.toContain("成本已保存");
    const req = queryRows(f.tenantDir, "bot_chat_requests")[0];
    expect(req.status).toBe("needs_reconcile");
    const journal = queryRows(f.tenantDir, "bot_call_journal")[0];
    expect(journal.status).toBe("started");
    const usage = queryRows(f.tenantDir, "usage_ledger");
    expect(usage).toHaveLength(1);
    expect(usage[0].estimated_usd).toBeCloseTo(0.25);
    // 不再以 NULL 作為救援 fallback：保留穩定 journal key 供 UNIQUE 與 reconcile 追蹤。
    expect(usage[0].journal_id).toBe(journal.journal_id);
    expect(usage[0].request_id).toBe(req.request_id);
    expect(usage[0].attempt_id).toBeTruthy();
    expect(usage[0].call_index).toBe(1);
    const audit = queryRows(f.tenantDir, "bot_audit_log", "WHERE action = 'settlement_incomplete'")[0];
    expect(audit.detail_json).toContain("journal_update_failed");
    expect(audit.detail_json).toContain("usage_journal_unavailable");
    // reconcile 必須列出 started journal + usage 的異常
    const db = CatalogDb.open(f.tenantDir);
    try {
      const summary = reconcileBotChatState(db.db);
      expect(summary.usage_journal_mismatch).toContain(journal.journal_id);
    } finally {
      db.close();
    }
  }, 15000);

  it("journal link 失敗（trigger）：owner needs_reconcile、usage 存在、link 未驗證時不得宣稱已保存", async () => {
    const f = setup({ responder: unsafeResponder() });
    makeTrigger(
      f.tenantDir,
      `CREATE TRIGGER fail_journal_link BEFORE UPDATE OF usage_ledger_id ON bot_call_journal
       WHEN NEW.usage_ledger_id IS NOT NULL
       BEGIN SELECT RAISE(ABORT, 'injected journal link failure'); END;`,
    );
    const res = await runUnsafeChat(f);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("CHAT_REQUEST_NEEDS_RECONCILE");
    expect(res.body.error).toContain("結算未完成");
    expect(res.body.error).not.toContain("成本已保存");
    const req = queryRows(f.tenantDir, "bot_chat_requests")[0];
    expect(req.status).toBe("needs_reconcile");
    const journal = queryRows(f.tenantDir, "bot_call_journal")[0];
    expect(journal.status).toBe("finished");
    expect(journal.estimated_usd).toBeCloseTo(0.25);
    expect(journal.usage_ledger_id).toBeNull();
    const usage = queryRows(f.tenantDir, "usage_ledger");
    expect(usage).toHaveLength(1);
    expect(usage[0].journal_id).toBe(journal.journal_id);
    const audit = queryRows(f.tenantDir, "bot_audit_log", "WHERE action = 'settlement_incomplete'")[0];
    expect(audit.detail_json).toContain("journal_link_not_verified");
  }, 15000);

  it("正常 settlement 成功：回應明確說成本已保存（對照組）", async () => {
    const f = setup({ responder: unsafeResponder() });
    const res = await runUnsafeChat(f);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("CHAT_REQUEST_NEEDS_RECONCILE");
    expect(res.body.error).toContain("成本已保存");
    expect(queryRows(f.tenantDir, "bot_chat_requests")[0].status).toBe("needs_reconcile");
    expect(queryRows(f.tenantDir, "usage_ledger")).toHaveLength(1);
    const journal = queryRows(f.tenantDir, "bot_call_journal")[0];
    expect(journal.usage_ledger_id).toBe(queryRows(f.tenantDir, "usage_ledger")[0].id);
  }, 15000);
});

describe("v2 P1-2 provider scan fail-closed / sanitized", () => {
  it("malformed tenant YAML + malformed campaign JSON → 409 PROVIDER_REFERENCE_SCAN_FAILED、零變更、detail 無絕對路徑", async () => {
    const f = setup({ assistant_model: null });
    const badRoleDir = path.join(f.tenantDir, "overrides", "roles", "bad-ref");
    fs.mkdirSync(badRoleDir, { recursive: true });
    fs.writeFileSync(path.join(badRoleDir, "profile.yaml"), "model_binding: [unclosed\n", "utf8");
    createCampaignStub(f.tenants.tenantsRoot, "demo-tenant", "nordic-roast", "camp-malformed");
    fs.writeFileSync(
      path.join(f.tenantDir, "campaigns", "nordic-roast", "camp-malformed", "campaign_state.json"),
      "{not-json",
      "utf8",
    );
    saveProviderCredential("custom-openai", "sk-placeholder-not-real", f.credentialsPath);
    const configBefore = fs.readFileSync(f.configPath, "utf8");
    const credBefore = fs.readFileSync(f.credentialsPath, "utf8");

    const scan = findProviderReferences("custom-openai", {
      registryDir: f.regDir,
      tenantsRoot: f.tenants.tenantsRoot,
      configPath: f.configPath,
    });
    expect(scan.references).toHaveLength(0);
    expect(scan.scan_errors.length).toBeGreaterThanOrEqual(2);
    expect(scan.scan_errors.some((e) => e.startsWith("yaml_read_or_parse_failed:"))).toBe(true);
    expect(scan.scan_errors.some((e) => e.startsWith("json_read_or_parse_failed:"))).toBe(true);
    expect(scan.scan_errors.join("\n")).not.toContain(f.tenantDir);
    expect(scan.scan_errors.join("\n")).not.toContain("/private/");

    const reset = await f.app.request("/api/setup/providers/custom-openai/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clear_api_key: true }),
    });
    expect(reset.status).toBe(409);
    const body = await json(reset);
    expect(body.code).toBe("PROVIDER_REFERENCE_SCAN_FAILED");
    expect(body.detail.scan_error_count).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(body)).not.toContain(f.tenantDir);
    expect(JSON.stringify(body)).not.toContain("/private/");
    expect(fs.readFileSync(f.configPath, "utf8")).toBe(configBefore);
    expect(fs.readFileSync(f.credentialsPath, "utf8")).toBe(credBefore);
    const snap = await json(await f.app.request("/api/setup/providers"));
    expect(snap.providers.some((p: any) => p.id === "custom-openai")).toBe(true);
  }, 15000);

  it("symlink escape / unreadable file → scan_errors，reset fail-closed", async () => {
    const f = setup({ assistant_model: null });
    const roleDir = path.join(f.tenantDir, "overrides", "roles", "symlink-ref");
    fs.mkdirSync(roleDir, { recursive: true });
    const outsideFile = path.join(f.tenants.tempRoot, "outside-profile.yaml");
    fs.writeFileSync(outsideFile, "model_binding:\n  provider: custom-openai\n  model: m-chat\n", "utf8");
    fs.symlinkSync(outsideFile, path.join(roleDir, "profile.yaml"));
    const scanSymlink = findProviderReferences("custom-openai", {
      registryDir: f.regDir,
      tenantsRoot: f.tenants.tenantsRoot,
      configPath: f.configPath,
    });
    expect(scanSymlink.scan_errors.some((e) => e.startsWith("symlink_escape:"))).toBe(true);
    expect(scanSymlink.scan_errors.join("\n")).not.toContain(f.tenants.tempRoot);
    const resetSymlink = await f.app.request("/api/setup/providers/custom-openai/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(resetSymlink.status).toBe(409);
    expect((await json(resetSymlink)).code).toBe("PROVIDER_REFERENCE_SCAN_FAILED");

    // 移除 symlink，建立不可讀檔
    fs.unlinkSync(path.join(roleDir, "profile.yaml"));
    fs.writeFileSync(path.join(roleDir, "profile.yaml"), "id: symlink-ref\n", "utf8");
    fs.chmodSync(path.join(roleDir, "profile.yaml"), 0o000);
    try {
      const scanUnreadable = findProviderReferences("custom-openai", {
        registryDir: f.regDir,
        tenantsRoot: f.tenants.tenantsRoot,
        configPath: f.configPath,
      });
      expect(scanUnreadable.scan_errors.some((e) => e.startsWith("yaml_read_or_parse_failed:"))).toBe(true);
    } finally {
      fs.chmodSync(path.join(roleDir, "profile.yaml"), 0o644);
    }
  }, 15000);

  it("configPath 缺省時沿用 provider center 的 MKT_CONFIG_PATH / baseline 解析，不漏 assistant_model 參照", async () => {
    const f = setup();
    const previous = process.env.MKT_CONFIG_PATH;
    process.env.MKT_CONFIG_PATH = f.configPath;
    try {
      const scan = findProviderReferences("custom-openai", {
        registryDir: f.regDir,
        tenantsRoot: f.tenants.tenantsRoot,
      });
      expect(scan.scan_errors).toEqual([]);
      expect(scan.references.some((r) => r.kind === "assistant_model")).toBe(true);
      // 不傳 configPath 的 app 仍使用同一個 config（provider center 與 scanner 一致）
      const appNoConfig = createUiApp({
        tenantsRoot: f.tenants.tenantsRoot,
        registryDir: f.regDir,
        serveSpa: false,
      });
      const reset = await appNoConfig.request("/api/setup/providers/custom-openai/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(reset.status).toBe(409);
      expect((await json(reset)).code).toBe("PROVIDER_IN_USE");
    } finally {
      if (previous === undefined) delete process.env.MKT_CONFIG_PATH;
      else process.env.MKT_CONFIG_PATH = previous;
    }
  }, 15000);

  it("無引用 reset 成功前 scan_errors 必為空", async () => {
    const f = setup({ assistant_model: null });
    const scan = findProviderReferences("custom-openai", {
      registryDir: f.regDir,
      tenantsRoot: f.tenants.tenantsRoot,
      configPath: f.configPath,
    });
    expect(scan.scan_errors).toEqual([]);
    expect(scan.references).toEqual([]);
  });
});

describe("v2 P1-3 projection pre-existing marker / custom delete cleanup", () => {
  it("操作前已有 pending marker：write_projection fault 後 marker 原內容保留、authority/projection 還原", async () => {
    let faultActive = false;
    const fault: ProjectionFaultHook = (stage) => {
      if (stage === "write_projection" && faultActive) throw new Error("injected marker fault");
    };
    const f = setup({ fault });
    writeRoleOverride(f, "copywriter", { provider: "custom-openai", model: "m-primary" });
    runBotProjectionSeed({ registryDir: f.regDir, tenantsRoot: f.tenants.tenantsRoot, configPath: f.configPath });
    const botDir = path.join(f.tenantDir, "overrides", "bots", botIdSafeDir("role:copywriter"));
    const markerPath = path.join(botDir, "projection_state.json");
    const markerBefore = `${JSON.stringify({ state: "pending_rebuild", bot_id: "role:copywriter", at: "2026-01-01T00:00:00.000Z" }, null, 2)}\n`;
    fs.writeFileSync(markerPath, markerBefore, "utf8");
    const overridePath = path.join(f.tenantDir, "overrides", "roles", "copywriter", "profile.override.yaml");
    const overrideBefore = fs.readFileSync(overridePath, "utf8");
    const botFileBefore = fs.readFileSync(path.join(botDir, "bot.override.yaml"), "utf8");
    const detail = await json(await f.app.request("/api/roles/detail?tenant=demo-tenant&ref=copywriter"));
    faultActive = true;
    const res = await f.app.request("/api/roles/copywriter", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        expected_sha256: detail.role.sha256,
        patch: { model_binding: { provider: "custom-openai", model: "m-stage" } },
      }),
    });
    expect(res.status).toBe(500);
    expect(fs.readFileSync(overridePath, "utf8")).toBe(overrideBefore);
    expect(fs.readFileSync(path.join(botDir, "bot.override.yaml"), "utf8")).toBe(botFileBefore);
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(fs.readFileSync(markerPath, "utf8")).toBe(markerBefore);
    // 關閉 fault 後重試成功（重建並驗證後才清 marker）
    faultActive = false;
    const retry = await f.app.request("/api/roles/copywriter", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        expected_sha256: detail.role.sha256,
        patch: { model_binding: { provider: "custom-openai", model: "m-stage" } },
      }),
    });
    expect(retry.status).toBe(200);
    expect(fs.existsSync(markerPath)).toBe(false);
  }, 15000);

  it("seed 純投影交易：操作前 pending marker 在 fault 後保留，成功重跑才清", () => {
    const f = setup();
    const botDir = path.join(f.tenantDir, "overrides", "bots", botIdSafeDir("workspace-assistant"));
    const wsPath = path.join(botDir, "bot.override.yaml");
    const wsBefore = fs.readFileSync(wsPath, "utf8");
    const markerPath = path.join(botDir, "projection_state.json");
    const markerBefore = `${JSON.stringify({ state: "pending_rebuild", bot_id: "workspace-assistant", at: "2026-02-02T00:00:00.000Z" }, null, 2)}\n`;
    fs.writeFileSync(markerPath, markerBefore, "utf8");
    fs.rmSync(wsPath, { force: true });
    let faulted = false;
    const fault: ProjectionFaultHook = (stage) => {
      if (stage === "write_projection" && !faulted) {
        faulted = true;
        throw new Error("injected seed marker fault");
      }
    };
    expect(() =>
      runBotProjectionSeed({
        registryDir: f.regDir,
        tenantsRoot: f.tenants.tenantsRoot,
        configPath: f.configPath,
        fault,
      }),
    ).toThrow();
    expect(faulted).toBe(true);
    expect(fs.existsSync(wsPath)).toBe(false);
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(fs.readFileSync(markerPath, "utf8")).toBe(markerBefore);
    const retry = runBotProjectionSeed({
      registryDir: f.regDir,
      tenantsRoot: f.tenants.tenantsRoot,
      configPath: f.configPath,
    });
    expect(retry.verified).toBe(true);
    expect(fs.readFileSync(wsPath, "utf8")).toBe(wsBefore);
    expect(fs.existsSync(markerPath)).toBe(false);
  }, 15000);

  it("custom delete 最後 botDir cleanup 失敗：API 仍成功（非 500）、authority/projection 完整刪除、無 marker", async () => {
    const f = setup();
    const created = await f.app.request("/api/roles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        slug: "cleanup-fail",
        schema: "positioning.schema.json",
        model_binding: { provider: "custom-openai", model: "m-custom" },
      }),
    });
    expect(created.status).toBe(200);
    const customDir = path.join(f.tenantDir, "overrides", "roles", "cleanup-fail");
    const botDir = path.join(f.tenantDir, "overrides", "bots", botIdSafeDir("role:cleanup-fail"));
    const originalRmSync = fs.rmSync.bind(fs);
    const spy = vi.spyOn(fs, "rmSync").mockImplementation((target: any, ...rest: any[]) => {
      if (String(target) === botDir) throw new Error("injected final cleanup failure");
      return (originalRmSync as any)(target, ...rest);
    });
    let deletedRes: Response;
    try {
      deletedRes = await f.app.request("/api/roles/cleanup-fail?tenant=demo-tenant", { method: "DELETE" });
    } finally {
      spy.mockRestore();
    }
    expect(deletedRes.status).toBe(200);
    expect(fs.existsSync(customDir)).toBe(false);
    expect(fs.existsSync(path.join(botDir, "bot.override.yaml"))).toBe(false);
    expect(fs.existsSync(path.join(botDir, "projection_state.json"))).toBe(false);
  }, 15000);
});

describe("v2 P1-4 chat / a2a_summary 不讀 project overrides", () => {
  it("malformed/valid/disabled project overrides 不影響 chat/a2a_summary 的模型、source 與 digest；execute 仍 fail closed", () => {
    const tenants = makeTempTenants(cleanups);
    const configPath = makeTempConfig(cleanups, {
      includeCustomOpenAI: false,
      providersExtraYaml: [
        "  custom-keyed:",
        "    baseUrl: http://127.0.0.1:1/v1",
        "    requiresApiKey: true",
        "    custom_models:",
        "      - id: m-primary",
        "      - id: m-chat",
        "      - id: m-exec",
        "      - id: m-review",
        "      - id: m-stage",
        "      - id: m-role",
      ],
    });
    const credentialsPath = path.join(tenants.tempRoot, "creds.json");
    saveProviderCredential("custom-keyed", "sk-placeholder-not-real", credentialsPath);
    const tenantDir = path.join(tenants.tenantsRoot, "demo-tenant");
    const providerOptions = { configPath, credentialsPath, env: {} };
    const registryDir = path.join(repoRoot(), "registry");
    writeTenantRoleOverride(tenants.tenantsRoot, "demo-tenant", "copywriter", {
      provider: "custom-keyed",
      model: "m-primary",
    });
    writeTenantBotOverride(tenants.tenantsRoot, "demo-tenant", "role:copywriter", [
      "model_binding:",
      "  provider: custom-keyed",
      "  model: m-primary",
      "purpose_overrides:",
      "  chat:",
      "    provider: custom-keyed",
      "    model: m-chat",
      "  execute:",
      "    provider: custom-keyed",
      "    model: m-exec",
      "  review:",
      "    provider: custom-keyed",
      "    model: m-review",
      "  a2a_summary:",
      "    provider: custom-keyed",
      "    model: m-chat",
    ]);
    const baseResolve = {
      tenant: "demo-tenant",
      botId: "role:copywriter",
      registryDir,
      tenantDir,
      providerOptions,
    };
    const project = {
      brandId: "nordic-roast",
      campaignId: "camp-1",
      stageId: "S3_COPY",
      roleRef: "copywriter",
    };
    const overrideVariants: Array<Record<string, unknown>> = [
      { stage_models: "malformed" },
      { role_bindings: ["bad"] },
      { checker_stage_models: 123 },
      { stage_models: { S3_COPY: { provider: "custom-keyed", model: "m-stage" } } },
      { role_bindings: { copywriter: { provider: "custom-keyed", model: "m-role" } } },
      { checker_stage_models: { S3_COPY: { provider: "custom-keyed", model: "m-review" } } },
    ];
    for (const purpose of ["chat", "a2a_summary"] as const) {
      const baseline = resolveBotModel({ ...baseResolve, purpose });
      expect(baseline.available, `${purpose} baseline`).toBe(true);
      if (!baseline.available) continue;
      expect(baseline.model.model).toBe("m-chat");
      expect(baseline.model.model_source).toBe("bot_purpose_override");
      expect(baseline.model.project_config_digest).toBe(EMPTY_PROJECT_CONFIG_DIGEST);
      for (const overrides of overrideVariants) {
        const res = resolveBotModel({
          ...baseResolve,
          purpose,
          project,
          projectOverrides: overrides as any,
        });
        expect(res.available, `${purpose} ${JSON.stringify(overrides)}`).toBe(true);
        if (res.available) {
          expect(res.model.model).toBe("m-chat");
          expect(res.model.model_source).toBe("bot_purpose_override");
          expect(res.model.resolved_model_digest).toBe(baseline.model.resolved_model_digest);
          expect(res.model.project_config_digest).toBe(EMPTY_PROJECT_CONFIG_DIGEST);
        }
      }
    }
    // execute 同資料維持 fail closed（malformed）與 precedence（valid）
    const executeMalformed = resolveBotModel({
      ...baseResolve,
      purpose: "execute",
      project,
      projectOverrides: { stage_models: "malformed" } as any,
    });
    expect(executeMalformed.available).toBe(false);
    if (!executeMalformed.available) {
      expect(executeMalformed.reason_code).toBe("PROJECT_MODEL_OVERRIDE_INVALID");
    }
    const executeValid = resolveBotModel({
      ...baseResolve,
      purpose: "execute",
      project,
      projectOverrides: { stage_models: { S3_COPY: { provider: "custom-keyed", model: "m-stage" } } } as any,
    });
    expect(executeValid.available).toBe(true);
    if (executeValid.available) {
      expect(executeValid.model.model).toBe("m-stage");
      expect(executeValid.model.model_source).toBe("project_stage_model");
    }
  });
});

describe("v2 P1-5 非法 custom role id 只隔離該 bot", () => {
  it("uppercase/過長/過深/空白/毀損 YAML/缺 binding 不使 registry throw，其他 bot 正常", () => {
    const f = setup();
    const rolesRoot = path.join(f.tenantDir, "overrides", "roles");
    const writeProfile = (rel: string, content: string) => {
      const dir = path.join(rolesRoot, rel);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "profile.yaml"), content, "utf8");
    };
    writeProfile(
      "BadSlug",
      "id: BadSlug\nmodel_binding:\n  provider: custom-openai\n  model: m-custom\n",
    );
    writeProfile(
      `${"a".repeat(130)}`,
      "model_binding:\n  provider: custom-openai\n  model: m-custom\n",
    );
    writeProfile(
      "a/b/c/d/e",
      "model_binding:\n  provider: custom-openai\n  model: m-custom\n",
    );
    writeProfile(
      "bad name",
      "model_binding:\n  provider: custom-openai\n  model: m-custom\n",
    );
    writeProfile("broken", "model_binding: [unclosed\n");
    bindBotOverride(f.tenants.tenantsRoot, "demo-tenant", "role:broken", {
      provider: "custom-openai",
      model: "m-custom",
    });
    writeProfile("no-binding", "id: no-binding\nname: No Binding\n");
    bindBotOverride(f.tenants.tenantsRoot, "demo-tenant", "role:no-binding", {
      provider: "custom-openai",
      model: "m-custom",
    });

    let entries: ReturnType<typeof loadBotRegistry> = [];
    expect(() => {
      entries = loadBotRegistry({ registryDir: f.regDir, tenantDir: f.tenantDir });
    }).not.toThrow();
    const copywriter = entries.find((e) => e.bot_id === "role:copywriter");
    expect(copywriter?.available).toBe(true);
    for (const badId of ["role:BadSlug", "role:bad name", "role:broken", "role:no-binding"]) {
      const entry = entries.find((e) => e.bot_id === badId);
      expect(entry, badId).toBeTruthy();
      expect(entry?.available, badId).toBe(false);
    }
    // 過長 / 過深以 role: 前綴記錄
    expect(entries.some((e) => e.bot_id.startsWith("role:") && !e.available && e.reason_code === "INVALID_BOT_ID_PATH")).toBe(true);
    // resolver 對非法 custom role 零 provider、不可執行
    const resolved = resolveBotModel({
      tenant: "demo-tenant",
      botId: "role:BadSlug",
      purpose: "chat",
      registryDir: f.regDir,
      tenantDir: f.tenantDir,
    });
    expect(resolved.available).toBe(false);
    if (!resolved.available) expect(resolved.reason_code).toBe("BOT_UNAVAILABLE");
  }, 15000);
});

describe("v2 P1-6 跨 process idempotency / subprocess crash", () => {
  it("3 個獨立 process 同 key 併發：僅一次 provider、一個有效 attempt、其餘 409 或 replay、無 500", async () => {
    const f = setup();
    const conv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    const counterFile = path.join(f.tenants.tempRoot, "race-same.counter");
    const args = workerArgs(f, conv.conversation.conversation_id, "race-same-key", counterFile, {
      delayMs: 700,
    });
    const results = await Promise.all([runChatWorker(args), runChatWorker(args), runChatWorker(args)]);
    for (const r of results) {
      expect(r.result, r.stderr).toBeTruthy();
      expect(
        r.result.status,
        JSON.stringify({ result: r.result, stderr: r.stderr.slice(-800) }),
      ).not.toBe(500);
    }
    const okResponses = results.filter((r) => r.result.status === 200);
    const actualCompletions = okResponses.filter((r) => r.result.body?.replayed !== true);
    expect(actualCompletions).toHaveLength(1);
    for (const other of results.filter((r) => r.result.status !== 200)) {
      expect(other.result.status).toBe(409);
      expect(other.result.code).toBe("CHAT_REQUEST_IN_PROGRESS");
    }
    const counterLines = fs
      .readFileSync(counterFile, "utf8")
      .split("\n")
      .filter(Boolean);
    expect(counterLines).toHaveLength(1);
    const requests = queryRows(f.tenantDir, "bot_chat_requests");
    expect(requests).toHaveLength(1);
    expect(requests[0].status).toBe("completed");
    expect(Number(requests[0].attempt_no)).toBe(1);
    expect(queryRows(f.tenantDir, "bot_call_journal")).toHaveLength(1);
    expect(queryRows(f.tenantDir, "usage_ledger", "WHERE purpose = 'chat'")).toHaveLength(1);
    expect(queryRows(f.tenantDir, "bot_messages")).toHaveLength(2);
  }, 35000);

  it("兩個獨立 process 不同 key 併發：各自成功、provider 各一次、無 UNIQUE 500", async () => {
    const f = setup();
    const conv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    const counterFile = path.join(f.tenants.tempRoot, "race-diff.counter");
    const a = workerArgs(f, conv.conversation.conversation_id, "race-key-a", counterFile, { delayMs: 350 });
    const b = workerArgs(f, conv.conversation.conversation_id, "race-key-b", counterFile, { delayMs: 350 });
    const results = await Promise.all([runChatWorker(a), runChatWorker(b)]);
    for (const r of results) {
      expect(r.result, r.stderr).toBeTruthy();
      expect(r.result.status, r.stderr).toBe(200);
    }
    const counterLines = fs
      .readFileSync(counterFile, "utf8")
      .split("\n")
      .filter(Boolean);
    expect(counterLines).toHaveLength(2);
    expect(queryRows(f.tenantDir, "bot_chat_requests")).toHaveLength(2);
    expect(queryRows(f.tenantDir, "bot_chat_requests").every((r) => r.status === "completed")).toBe(true);
    expect(queryRows(f.tenantDir, "bot_call_journal")).toHaveLength(2);
    expect(queryRows(f.tenantDir, "usage_ledger", "WHERE purpose = 'chat'")).toHaveLength(2);
    expect(queryRows(f.tenantDir, "bot_messages")).toHaveLength(4);
  }, 25000);

  it("真 subprocess crash（provider 已觸發後 exit）：lease 到期後重開入口進 needs_reconcile、零新 provider 呼叫", async () => {
    const f = setup({ responder: modelResponder() });
    const conv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    const counterFile = path.join(f.tenants.tempRoot, "crash.counter");
    const crashed = await runChatWorker(
      workerArgs(f, conv.conversation.conversation_id, "crash-key", counterFile, {
        crash: true,
        leaseTtlMs: 3000,
      }),
    );
    expect(crashed.code, JSON.stringify({ result: crashed.result, stderr: crashed.stderr.slice(-800) })).toBe(97);
    const counterAfterCrash = fs
      .readFileSync(counterFile, "utf8")
      .split("\n")
      .filter(Boolean);
    expect(counterAfterCrash).toHaveLength(1);
    const crashedReq = queryRows(f.tenantDir, "bot_chat_requests")[0];
    expect(crashedReq.status).toBe("in_progress");
    expect(queryRows(f.tenantDir, "bot_call_journal")[0].status).toBe("started");
    // 等 lease 到期後由正常 app chat 入口 reconcile（啟動/入口 sweep）
    await new Promise((resolve) => setTimeout(resolve, 3200));
    const retry = await chat(f.app, "workspace-assistant", {
      conversation_id: conv.conversation.conversation_id,
      message: "msg-crash-key",
      idempotency_key: "crash-key",
    });
    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe("CHAT_REQUEST_NEEDS_RECONCILE");
    expect(f.calls).toHaveLength(0);
    const counterAfterRetry = fs
      .readFileSync(counterFile, "utf8")
      .split("\n")
      .filter(Boolean);
    expect(counterAfterRetry).toHaveLength(1);
    const req = queryRows(f.tenantDir, "bot_chat_requests")[0];
    expect(req.status).toBe("needs_reconcile");
    expect(req.error_code).toBe("LEASE_EXPIRED");
    expect(queryRows(f.tenantDir, "usage_ledger", "WHERE purpose = 'chat'")).toHaveLength(0);
  }, 40000);
});

describe("v3 P0-1 settlement 冪等與 logical journal key", () => {
  async function setupSettleRequest(key = "settle-idem") {
    const f = setup();
    const conv = await createConversation(f.app, "workspace-assistant", { scope_kind: "tenant" });
    const db = CatalogDb.open(f.tenantDir);
    cleanups.push(() => db.close());
    const req = insertBotChatRequest(db.db, {
      tenant_id: "demo-tenant",
      conversation_id: conv.conversation.conversation_id,
      bot_id: "workspace-assistant",
      idempotency_key: key,
      idempotency_digest: `idem-${key}`,
      execution_binding_digest: "bind",
      expires_at: "2099-01-01T00:00:00.000Z",
    });
    const claimed = claimBotChatRequest(db.db, {
      requestId: req.request_id,
      attemptId: "att-1",
      leaseOwner: "test",
      leaseExpiresAt: "2099-01-01T00:00:00.000Z",
      tenantId: "demo-tenant",
      botId: "workspace-assistant",
      conversationId: conv.conversation.conversation_id,
    })!;
    return { f, conv, db, requestId: req.request_id, claimed };
  }

  function makeUsage(
    tenantDir: string,
    conversationId: string,
    requestId: string,
  ): Record<string, any> {
    return {
      timestamp: "2026-12-26T00:00:00.000Z",
      role_id: "assistant",
      provider: "custom-openai",
      model: "m-chat",
      input_tokens: 10,
      cached_tokens: 2,
      output_tokens: 5,
      media_units: 0,
      estimated_usd: 0.25,
      actor_type: "bot",
      actor_id: "workspace-assistant",
      bot_id: "workspace-assistant",
      bot_revision: 1,
      effective_bot_digest: "ebd",
      resolved_model_digest: "rmd",
      project_config_digest: "pcd",
      role_execution_context_digest: "rec",
      policy_digest: "pol",
      purpose: "chat",
      model_source: "bot_primary",
      conversation_id: conversationId,
      request_id: requestId,
      attempt_id: "att-1",
      call_index: 1,
      cost_unknown: false,
    };
  }

  function journalInput(journalId: string, requestId: string) {
    return {
      journal_id: journalId,
      tenant_id: "demo-tenant",
      owner_type: "chat" as const,
      owner_id: requestId,
      owner_attempt_id: "att-1",
      purpose: "chat",
      call_index: 1,
      actor_type: "bot" as const,
      actor_id: "workspace-assistant",
      bot_id: "workspace-assistant",
      effective_bot_digest: "ebd",
      resolved_model_digest: "rmd",
      project_config_digest: "pcd",
      role_execution_context_digest: "rec",
      policy_digest: "pol",
      request_id: requestId,
      provider: "custom-openai",
      model: "m-chat",
      model_source: "bot_primary",
      fence_token: 1,
      provider_idempotency_key: "pik-1",
    };
  }

  function settleParams(
    requestId: string,
    conversationId: string,
    journalId: string,
    usage: Record<string, unknown>,
    fenceToken = 1,
  ) {
    return {
      requestId,
      fenceToken,
      errorCode: "CHAT_POSTPROCESS_FAILED",
      now: "2026-12-26T00:00:01.000Z",
      journal: {
        journalId,
        status: "finished" as const,
        inputTokens: 10,
        cachedTokens: 2,
        outputTokens: 5,
        mediaUnits: 0,
        estimatedUsd: 0.25,
        costKnown: true,
        providerIdempotencyKey: "pik-1",
        errorCode: "CHAT_POSTPROCESS_FAILED",
        finishedAt: "2026-12-26T00:00:01.000Z",
      },
      usage: usage as any,
    };
  }

  function usageRows(db: CatalogDb): any[] {
    return db.db.prepare("SELECT * FROM usage_ledger ORDER BY id").all() as any[];
  }

  it("journal missing：連續救援兩次只產生一筆 usage（同一 id、保留穩定 journal key），reconcile 列出 mismatch", async () => {
    const s = await setupSettleRequest("missing-journal");
    const journalId = "j-logical-missing";
    const usage = makeUsage(s.f.tenantDir, s.conv.conversation.conversation_id, s.requestId);
    const record = (entry: any) => s.db.recordUsage(entry);
    const p = settleParams(s.requestId, s.conv.conversation.conversation_id, journalId, usage, s.claimed.fence_token);
    const r1 = settleStaleChatAttemptWithCost(s.db.db, p, record);
    const r2 = settleStaleChatAttemptWithCost(s.db.db, p, record);
    expect(r1.complete).toBe(false);
    expect(r2.complete).toBe(false);
    expect(r1.costSaved).toBe(false);
    expect(r2.costSaved).toBe(false);
    expect(r1.usageId).not.toBeNull();
    expect(r2.usageId).toBe(r1.usageId);
    expect(r1.failures).toContain("journal_missing");
    expect(r2.failures).toContain("journal_missing");
    const rows = usageRows(s.db);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(r1.usageId);
    expect(rows[0].journal_id).toBe(journalId);
    expect(rows[0].estimated_usd).toBeCloseTo(0.25);
    expect(rows[0].input_tokens).toBe(10);
    expect(rows[0].cached_tokens).toBe(2);
    expect(rows[0].output_tokens).toBe(5);
    expect(rows[0].actor_type).toBe("bot");
    expect(rows[0].actor_id).toBe("workspace-assistant");
    expect(rows[0].request_id).toBe(s.requestId);
    expect(rows[0].attempt_id).toBe("att-1");
    expect(rows[0].call_index).toBe(1);
    expect(rows[0].effective_bot_digest).toBe("ebd");
    expect(rows[0].resolved_model_digest).toBe("rmd");
    expect(rows[0].project_config_digest).toBe("pcd");
    expect(rows[0].role_execution_context_digest).toBe("rec");
    expect(rows[0].policy_digest).toBe("pol");
    const req = getBotChatRequestById(s.db.db, s.requestId)!;
    expect(req.status).toBe("needs_reconcile");
    const summary = reconcileBotChatState(s.db.db);
    expect(summary.usage_journal_mismatch).toContain(journalId);
  });

  it("journal finish failed（started）：兩次救援同一 usage id、journal_id 保留、reconcile 列 mismatch", async () => {
    const s = await setupSettleRequest("finish-fail-idem");
    const journalId = "j-finish-failed";
    insertBotCallJournal(s.db.db, journalInput(journalId, s.requestId));
    makeTrigger(
      s.f.tenantDir,
      `CREATE TRIGGER fail_finish_idem BEFORE UPDATE ON bot_call_journal
       WHEN NEW.status = 'finished'
       BEGIN SELECT RAISE(ABORT, 'fail finish'); END;`,
    );
    const usage = makeUsage(s.f.tenantDir, s.conv.conversation.conversation_id, s.requestId);
    const record = (entry: any) => s.db.recordUsage(entry);
    const p = settleParams(s.requestId, s.conv.conversation.conversation_id, journalId, usage, s.claimed.fence_token);
    const r1 = settleStaleChatAttemptWithCost(s.db.db, p, record);
    const r2 = settleStaleChatAttemptWithCost(s.db.db, p, record);
    expect(r1.complete).toBe(false);
    expect(r2.complete).toBe(false);
    expect(r1.usageId).toBe(r2.usageId);
    const rows = usageRows(s.db);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(r1.usageId);
    expect(rows[0].journal_id).toBe(journalId);
    const journal = s.db.db.prepare("SELECT * FROM bot_call_journal WHERE journal_id = ?").get(journalId) as any;
    expect(journal.status).toBe("started");
    expect(journal.usage_ledger_id).toBe(rows[0].id);
    expect(getBotChatRequestById(s.db.db, s.requestId)!.status).toBe("needs_reconcile");
    const summary = reconcileBotChatState(s.db.db);
    expect(summary.usage_journal_mismatch).toContain(journalId);
  });

  it("journal link failed：兩次救援同一 usage id、journal_id 與 usage 一對一，reconcile 列 link mismatch", async () => {
    const s = await setupSettleRequest("link-fail-idem");
    const journalId = "j-link-failed";
    insertBotCallJournal(s.db.db, journalInput(journalId, s.requestId));
    makeTrigger(
      s.f.tenantDir,
      `CREATE TRIGGER fail_link_idem BEFORE UPDATE OF usage_ledger_id ON bot_call_journal
       WHEN NEW.usage_ledger_id IS NOT NULL
       BEGIN SELECT RAISE(ABORT, 'fail link'); END;`,
    );
    const usage = makeUsage(s.f.tenantDir, s.conv.conversation.conversation_id, s.requestId);
    const record = (entry: any) => s.db.recordUsage(entry);
    const p = settleParams(s.requestId, s.conv.conversation.conversation_id, journalId, usage, s.claimed.fence_token);
    const r1 = settleStaleChatAttemptWithCost(s.db.db, p, record);
    const r2 = settleStaleChatAttemptWithCost(s.db.db, p, record);
    expect(r1.complete).toBe(false);
    expect(r2.complete).toBe(false);
    expect(r1.usageId).toBe(r2.usageId);
    expect(r1.failures).toContain("journal_link_not_verified");
    expect(r2.failures).toContain("journal_link_not_verified");
    const rows = usageRows(s.db);
    expect(rows).toHaveLength(1);
    expect(rows[0].journal_id).toBe(journalId);
    const journal = s.db.db.prepare("SELECT * FROM bot_call_journal WHERE journal_id = ?").get(journalId) as any;
    expect(journal.status).toBe("finished");
    expect(journal.usage_ledger_id).toBeNull();
    const summary = reconcileBotChatState(s.db.db);
    expect(summary.usage_journal_mismatch).toContain(journalId);
  });

  it("usage first-attempt failed：第一次失敗後第二次只一筆 usage、同 logical key、link 補上、complete", async () => {
    const s = await setupSettleRequest("usage-fail-retry");
    const journalId = "j-usage-fail-retry";
    insertBotCallJournal(s.db.db, journalInput(journalId, s.requestId));
    const usage = makeUsage(s.f.tenantDir, s.conv.conversation.conversation_id, s.requestId);
    let attempts = 0;
    const record = (entry: any) => {
      attempts += 1;
      if (attempts === 1) throw new Error("injected transient usage failure");
      return s.db.recordUsage(entry);
    };
    const p = settleParams(s.requestId, s.conv.conversation.conversation_id, journalId, usage, s.claimed.fence_token);
    const r1 = settleStaleChatAttemptWithCost(s.db.db, p, record);
    expect(r1.usageId).toBeNull();
    expect(r1.complete).toBe(false);
    expect(r1.failures).toContain("usage_insert_failed");
    expect(usageRows(s.db)).toHaveLength(0);
    const r2 = settleStaleChatAttemptWithCost(s.db.db, p, record);
    expect(r2.usageId).not.toBeNull();
    expect(r2.complete).toBe(true);
    expect(r2.costSaved).toBe(true);
    const rows = usageRows(s.db);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(r2.usageId);
    expect(rows[0].journal_id).toBe(journalId);
    const journal = s.db.db.prepare("SELECT * FROM bot_call_journal WHERE journal_id = ?").get(journalId) as any;
    expect(journal.usage_ledger_id).toBe(rows[0].id);
    expect(reconcileBotChatState(s.db.db).usage_journal_mismatch).toEqual([]);
  });

  it("並發 writer UNIQUE 競態：模擬另一 connection 先寫入 → 本次 adopt 同一 usage id、不新增第二筆", async () => {
    const s = await setupSettleRequest("usage-race");
    const journalId = "j-usage-race";
    insertBotCallJournal(s.db.db, journalInput(journalId, s.requestId));
    const usage = makeUsage(s.f.tenantDir, s.conv.conversation.conversation_id, s.requestId);
    let winnerId: number | null = null;
    let calls = 0;
    const record = (entry: any) => {
      calls += 1;
      // 模擬另一 process 在本次 SELECT→INSERT 間先寫入同 journal key
      const db2 = CatalogDb.open(s.f.tenantDir);
      try {
        winnerId = db2.recordUsage(entry);
      } finally {
        db2.close();
      }
      throw new Error("UNIQUE constraint failed: usage_ledger.journal_id");
    };
    const p = settleParams(s.requestId, s.conv.conversation.conversation_id, journalId, usage, s.claimed.fence_token);
    const r1 = settleStaleChatAttemptWithCost(s.db.db, p, record);
    expect(calls).toBe(1);
    expect(winnerId).not.toBeNull();
    expect(r1.usageId).toBe(winnerId);
    expect(r1.complete).toBe(true);
    expect(r1.costSaved).toBe(true);
    expect(r1.failures).toEqual([]);
    // 重跑救援不再 insert，回同一 id
    const r2 = settleStaleChatAttemptWithCost(s.db.db, p, (entry: any) => s.db.recordUsage(entry));
    expect(r2.usageId).toBe(winnerId);
    expect(r2.complete).toBe(true);
    const rows = usageRows(s.db);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(winnerId);
    expect(rows[0].journal_id).toBe(journalId);
    const journal = s.db.db.prepare("SELECT * FROM bot_call_journal WHERE journal_id = ?").get(journalId) as any;
    expect(journal.usage_ledger_id).toBe(winnerId);
  });

  it("existing usage 成本/token/actor/digest 不符：不覆寫、不新增、不得 complete", async () => {
    const s = await setupSettleRequest("usage-mismatch");
    const journalId = "j-usage-mismatch";
    insertBotCallJournal(s.db.db, journalInput(journalId, s.requestId));
    const wrong = makeUsage(s.f.tenantDir, s.conv.conversation.conversation_id, s.requestId);
    wrong.estimated_usd = 0.1;
    wrong.input_tokens = 99;
    wrong.actor_id = "other-bot";
    wrong.resolved_model_digest = "other-digest";
    const wrongId = s.db.recordUsage({ ...wrong, journal_id: journalId } as any);
    const usage = makeUsage(s.f.tenantDir, s.conv.conversation.conversation_id, s.requestId);
    const p = settleParams(s.requestId, s.conv.conversation.conversation_id, journalId, usage, s.claimed.fence_token);
    const r1 = settleStaleChatAttemptWithCost(s.db.db, p, (entry: any) => s.db.recordUsage(entry));
    expect(r1.usageId).toBe(wrongId);
    expect(r1.complete).toBe(false);
    expect(r1.costSaved).toBe(false);
    expect(r1.failures.some((f) => f.startsWith("usage_existing_mismatch:"))).toBe(true);
    const mismatchText = r1.failures.find((f) => f.startsWith("usage_existing_mismatch:"))!;
    expect(mismatchText).toContain("estimated_usd");
    expect(mismatchText).toContain("input_tokens");
    expect(mismatchText).toContain("actor_id");
    expect(mismatchText).toContain("resolved_model_digest");
    const rows = usageRows(s.db);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(wrongId);
    expect(rows[0].estimated_usd).toBeCloseTo(0.1);
    expect(rows[0].input_tokens).toBe(99);
    expect(rows[0].actor_id).toBe("other-bot");
    expect(rows[0].resolved_model_digest).toBe("other-digest");
    expect(getBotChatRequestById(s.db.db, s.requestId)!.status).toBe("needs_reconcile");
  });
});
