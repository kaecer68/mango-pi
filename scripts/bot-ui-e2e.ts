/**
 * Phase 4 Bot UI E2E（最小 K1–K5 對照；Playwright Chromium + 真實 UI server + 暫存租戶）。
 *
 * 執行：`npx tsx scripts/bot-ui-e2e.ts`
 * - 零污染：mkdtemp 暫存 tenants / registry / config；不讀真實 credentials。
 * - 零 provider：注入 deterministic botChatResponder；providerModelFetcher 一律拒絕。
 * - 驗收：Bot UI 預設開啟 / roster / per-bot conversation / API 對照 / ?botUi=0 legacy 回退 /
 *   無 fingerprint、sha、digest、raw kind / 封存與刪除確認 / 舊訊息分頁 / 窄螢幕可讀。
 */
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { chromium } from "playwright-core";
import { startUiServer } from "../ui/server";
import { CatalogDb } from "../core/db/catalog-db";
import { insertBotProposal } from "../core/db/bot-db";
import { runBotProjectionSeed } from "../core/runtime/bot-projection";
import type { BotChatResponder, BotChatResponderInput } from "../core/runtime/bot-chat";
import { findChromiumExecutable } from "../adapters/layout/layout-playwright";
import { BOT_MESSAGE_PAGE_SIZE } from "../ui/web/src/botUi";
import {
  createCampaignStub,
  makeTempConfig,
  makeTempRegistryCopy,
  makeTempTenants,
  writeTenantRoleOverride,
} from "../tests/helpers/bot-test-utils";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const shotsDir = "/tmp/mango-pi-bot-ui-e2e";
const TENANT = "demo-tenant";
const BRAND = "nordic-roast";
const CAMP = "camp-ui-e2e";
const COPY_BOT = "role:copywriter";
const PAGE_SIZE = BOT_MESSAGE_PAGE_SIZE;

const checks: string[] = [];
function pass(name: string): void {
  checks.push(name);
  process.stdout.write(`✓ ${name}\n`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const cleanups: Array<() => void> = [];
let activeServer: Awaited<ReturnType<typeof startUiServer>> | null = null;

function cleanupAll(): void {
  if (activeServer) {
    const server = activeServer;
    activeServer = null;
    void server.close().catch(() => undefined);
  }
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      fn();
    } catch {
      // ignore cleanup errors
    }
  }
}

function turnScopeForConversation(conversation: any): Record<string, string> {
  if (conversation.scope_kind === "tenant") return {};
  if (conversation.scope_kind === "brand") return { brand: conversation.brand_id };
  return { brand: conversation.brand_id, campaign: conversation.campaign_id };
}

async function apiJson(
  base: string,
  pathname: string,
  init?: RequestInit,
): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}${pathname}`, init);
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

async function waitForMessagesIdle(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const root = document.querySelector("#harnessRail .chat-messages");
    if (!root) return false;
    return root.querySelectorAll('[aria-busy="true"]').length === 0;
  });
}

function bubbleCount(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      document.querySelectorAll(
        "#harnessRail .chat-messages .msg.user, #harnessRail .chat-messages .msg.ai:not([aria-busy='true'])",
      ).length,
  );
}

async function main(): Promise<void> {
  const handle = await (async () => {
    const cleanupsRef = cleanups;
    const regDir = makeTempRegistryCopy(cleanupsRef);
    const tenants = makeTempTenants(cleanupsRef);
    const configPath = makeTempConfig(cleanupsRef, {
      models: ["m-chat", "m-exec", "m-review"],
      assistant_model: { provider: "custom-openai", model: "m-chat" },
    });
    const credentialsPath = path.join(tenants.tempRoot, "no-creds.json");
    writeTenantRoleOverride(tenants.tenantsRoot, TENANT, "copywriter", {
      provider: "custom-openai",
      model: "m-chat",
      thinking: "low",
    });
    // K1 無 vision：art-director 的 chat 模型沒有 vision 標籤。
    writeTenantRoleOverride(tenants.tenantsRoot, TENANT, "art-director", {
      provider: "custom-openai",
      model: "m-chat",
      thinking: "low",
    });
    // K1 專案覆寫：此專案把 copywriter 的 execute 模型覆寫成 m-exec（chat 仍為 m-chat）。
    createCampaignStub(tenants.tenantsRoot, TENANT, BRAND, CAMP, {
      role_bindings: {
        copywriter: { provider: "custom-openai", model: "m-exec", thinking: "low" },
      },
    });
    const campaignStateFile = path.join(
      tenants.tenantsRoot,
      TENANT,
      "campaigns",
      BRAND,
      CAMP,
      "campaign_state.json",
    );
    const campaignState = JSON.parse(fs.readFileSync(campaignStateFile, "utf8")) as {
      stages?: Record<string, unknown>;
      pipeline_id?: string;
    };
    campaignState.pipeline_id = campaignState.pipeline_id ?? "full-launch";
    campaignState.stages = { ...(campaignState.stages ?? {}), S3_COPY: { status: "ready" } };
    fs.writeFileSync(campaignStateFile, JSON.stringify(campaignState, null, 2), "utf8");
    const seed = runBotProjectionSeed({
      registryDir: regDir,
      tenantsRoot: tenants.tenantsRoot,
      configPath,
    });
    assert.equal(seed.verified, true, "bot projection seed 必須 verified");
    assert.deepEqual(seed.mismatches, []);

    // K1 assets：放入一筆有實體檔案的素材，供無 vision／無 writeTarget 對照。
    const tenantDir = path.join(tenants.tenantsRoot, TENANT);
    fs.mkdirSync(path.join(tenantDir, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(tenantDir, "assets", "e2e.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const assetId = (() => {
      const db = CatalogDb.open(tenantDir);
      try {
        return db.insertAsset({
          sha256: "f".repeat(64),
          tenant_id: TENANT,
          brand_id: BRAND,
          campaign_id: CAMP,
          brief_id: null,
          file_path: "assets/e2e.png",
          media_type: "image/png",
          asset_type: "poster",
          aspect_ratio: "1:1",
          width: 512,
          height: 512,
          generator_adapter: "e2e",
          render_strategy: "solid_brand",
          status: "approved",
          license_type: "owned",
          commercial_cleared: false,
          vlm_tags_json: "[]",
          lineage_json: "{}",
          created_at: "2026-12-27T00:00:00.000Z",
        }).id;
      } finally {
        db.close();
      }
    })();

    const responderCalls: BotChatResponderInput[] = [];
    const responder: BotChatResponder = async (input) => {
      responderCalls.push(input);
      if (input.message === "fail-once") {
        throw new Error("E2E mock provider failure");
      }
      return {
        text: `echo:${input.message}`,
        responder_mode: "model",
        usage: { input_tokens: 4, cached_tokens: 1, output_tokens: 3, estimated_usd: 0 },
      };
    };
    const server = await startUiServer({
      tenantsRoot: tenants.tenantsRoot,
      registryDir: regDir,
      port: 0,
      hostname: "127.0.0.1",
      serveSpa: true,
      spaDistDir: path.join(repoRoot, "ui", "web", "dist"),
      configPath,
      credentialsPath,
      modelCatalogCachePath: path.join(tenants.tempRoot, "model-catalog-cache.json"),
      botChatResponder: responder,
      providerModelFetcher: (async () => {
        throw new Error("E2E：不得呼叫外部模型 API");
      }) as unknown as typeof fetch,
      providerCenterEnv: {},
      botRouterEnabled: true,
    });
    activeServer = server;
    return { server, responderCalls, tenantDir, assetId };
  })();
  const { server, responderCalls, tenantDir, assetId } = handle;
  const base = server.url;

  fs.mkdirSync(shotsDir, { recursive: true });

  // ── API 對照來源 ────────────────────────────────────────────────────────
  const botsRes = await apiJson(base, `/api/bots?tenant=${encodeURIComponent(TENANT)}`);
  assert.equal(botsRes.status, 200);
  const apiBots: any[] = botsRes.body.bots;
  const copyApi = apiBots.find((bot) => bot.id === COPY_BOT);
  assert.ok(copyApi, "API 必須有 role:copywriter");
  assert.equal(copyApi.available, true);
  assert.equal(copyApi.models.chat.available, true, "copywriter chat 模型應可用");
  assert.equal(copyApi.models.chat.model.model, "m-chat");
  assert.equal(copyApi.models.chat.model.model_source, "bot_primary");
  assert.ok(copyApi.declared_capabilities.proposal_kinds.includes("update_s4_copy"));
  const capsRes = await apiJson(
    base,
    `/api/bots/${encodeURIComponent(COPY_BOT)}/capabilities?tenant=${TENANT}&brand=${BRAND}&campaignId=${CAMP}&page=${encodeURIComponent("/")}`,
  );
  assert.equal(capsRes.status, 200, `K3 capabilities API 失敗：${JSON.stringify(capsRes.body)}`);
  assert.equal(capsRes.body.source, "final_route");
  assert.ok(
    !capsRes.body.allowed_proposal_kinds.includes("update_s4_copy"),
    "K3：home 的 final route 不應照抄 declared proposal kinds",
  );
  // K1 專案覆寫（API 事實）：capabilities 帶 campaignId → execute 吃 role_bindings；
  // /api/bots（無 campaign scope）仍只顯示 bot 設定。
  assert.equal(capsRes.body.models.chat.model.model, "m-chat");
  assert.equal(capsRes.body.models.chat.model.model_source, "bot_primary");
  assert.equal(capsRes.body.models.execute.available, true);
  assert.equal(capsRes.body.models.execute.model.model, "m-exec");
  assert.equal(capsRes.body.models.execute.model.model_source, "project_role_binding");
  assert.equal(copyApi.models.execute?.model.model, "m-chat");
  assert.equal(copyApi.models.execute?.model.model_source, "bot_primary");
  const scopedCapsRes = await apiJson(
    base,
    `/api/bots/${encodeURIComponent(COPY_BOT)}/capabilities?tenant=${TENANT}&brand=${BRAND}&campaignId=${CAMP}&stageId=S3_COPY&page=${encodeURIComponent("/verify")}`,
  );
  assert.equal(scopedCapsRes.status, 200, `K3 scoped capabilities 失敗：${JSON.stringify(scopedCapsRes.body)}`);
  assert.equal(scopedCapsRes.body.source, "final_route");
  assert.ok(
    scopedCapsRes.body.allowed_proposal_kinds.includes("update_s4_copy"),
    "K3：S3 copywriter 在 verify 範圍的 final route 應允許 update_s4_copy",
  );
  const orchApi = apiBots.find((bot) => bot.id === "orchestrator");
  assert.ok(orchApi);
  assert.equal(orchApi.models.chat.available, false);
  assert.equal(orchApi.models.chat.reason_code, "BOT_MODEL_NOT_CONFIGURED");
  pass("API 對照來源：兩 bot（copywriter 可用 / orchestrator 缺模型）");

  // 插入一筆 durable 提案供 proposal panel E2E 使用（不呼叫模型）。
  const proposalId = "prop-e2e-1";
  {
    const db = CatalogDb.open(tenantDir);
    try {
      insertBotProposal(db.db, {
        proposal_id: proposalId,
        tenant_id: TENANT,
        bot_id: COPY_BOT,
        bot_revision: copyApi.bot_revision,
        effective_bot_digest: copyApi.effective_bot_digest,
        resolved_model_digest: copyApi.models.chat.model.resolved_model_digest,
        project_config_digest: copyApi.models.chat.model.project_config_digest,
        role_execution_context_digest: "rec-e2e",
        policy_digest: "pol-e2e",
        kind: "update_s4_copy",
        scope_key: "scope-e2e",
        source_scope_json: "{}",
        profile_id: "content-collab",
        profile_revision: 1,
        route_fingerprint: "rf-e2e",
        target_json: JSON.stringify({ kind: "campaign_artifact", artifact: "05_art_brief.json" }),
        payload_json: JSON.stringify({ path: "drafts/a.md", content: "hello" }),
        confirmation_json: JSON.stringify({
          type: "unified_diff",
          targetLabel: "更新 S3 文案草稿",
          diff: "+ hello",
        }),
        idempotency_digest: "idem-e2e-1",
        idempotency_key: "key-e2e-1",
        expires_at: "2099-01-01T00:00:00.000Z",
      });
      insertBotProposal(db.db, {
        proposal_id: "prop-e2e-2",
        tenant_id: TENANT,
        bot_id: COPY_BOT,
        bot_revision: copyApi.bot_revision,
        effective_bot_digest: copyApi.effective_bot_digest,
        resolved_model_digest: copyApi.models.chat.model.resolved_model_digest,
        project_config_digest: copyApi.models.chat.model.project_config_digest,
        role_execution_context_digest: "rec-e2e-2",
        policy_digest: "pol-e2e-2",
        kind: "update_s4_copy",
        scope_key: "scope-e2e-2",
        source_scope_json: "{}",
        profile_id: "content-collab",
        profile_revision: 1,
        route_fingerprint: "rf-e2e-2",
        target_json: JSON.stringify({ kind: "campaign_artifact", artifact: "05_art_brief.json" }),
        payload_json: JSON.stringify({ path: "drafts/b.md", content: "queue" }),
        confirmation_json: JSON.stringify({
          type: "unified_diff",
          targetLabel: "佇列審批測試提案",
          diff: "+ queue",
        }),
        idempotency_digest: "idem-e2e-2",
        idempotency_key: "key-e2e-2",
        expires_at: "2099-01-01T00:00:00.000Z",
      });
    } finally {
      db.close();
    }
  }

  const executablePath = findChromiumExecutable();
  assert.ok(executablePath, "找不到 Chromium executable");
  const browser: Browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-gpu"],
  });
  cleanups.push(() => void browser.close());

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  let expectFailureConsole = false;
  const botRequests: Array<{ method: string; url: string; postData: string | null }> = [];
  const context: BrowserContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  cleanups.push(() => void context.close());
  const page = await context.newPage();
  page.on("console", (message: any) => {
    if (message.type() !== "error") return;
    const text = message.text();
    // 刻意讓 mock responder 失敗時，Chromium 會把 409 記成 Failed to load resource；屬預期。
    if (expectFailureConsole && /status of 409/i.test(text)) return;
    consoleErrors.push(text);
  });
  page.on("pageerror", (error: any) => pageErrors.push(String(error)));
  const badResponses: string[] = [];
  page.on("response", (response: any) => {
    if (response.status() >= 400) badResponses.push(`${response.status()} ${response.url()}`);
  });
  page.on("request", (request: any) => {
    const url = request.url();
    if (url.includes("/api/bots")) {
      botRequests.push({ method: request.method(), url, postData: request.postData() });
    }
  });

  // ── W1：Bot UI 預設開啟 ──────────────────────────────────────────────────
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#leftRail .bot-roster-item");
  await page.waitForFunction(
    (expected) => document.querySelectorAll("#leftRail .bot-roster-item").length === expected,
    apiBots.length,
  );
  assert.equal(await page.locator("#leftRail .rail-title").innerText(), "AI 成員");
  assert.ok(
    botRequests.some((request) => request.url.includes("/api/bots?") && request.url.includes(`tenant=${TENANT}`)),
    "預設 Bot UI 必須 GET /api/bots?tenant=",
  );
  await sleep(500);
  pass("預設進入 Bot UI：per-bot roster + GET /api/bots?tenant=");

  // ── W1：?botUi=0 legacy 回退，維持零 /api/bots ───────────────────────────
  const legacyBotRequestsStart = botRequests.length;
  await page.goto(`${base}/?botUi=0`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#leftRail .bot-list .bot-row");
  await page.waitForSelector("#harnessRail .right-tabs");
  const legacyTitle = await page.locator("#leftRail .rail-title").innerText();
  assert.equal(legacyTitle, "AI 團隊");
  assert.equal(await page.locator("#harnessRail .bot-roster-card").count(), 0);
  assert.equal(await page.locator("#harnessRail select[aria-label=\"選擇 bot 對話\"]").count(), 0);
  await sleep(300);
  assert.equal(
    botRequests.slice(legacyBotRequestsStart).filter((request) => request.url.includes("/api/bots")).length,
    0,
    "?botUi=0 legacy 回退不應呼叫 /api/bots",
  );
  pass("?botUi=0 legacy 回退：AI 團隊 rail + HarnessChatRail，零 /api/bots 請求");

  // ── ?botUi=1：roster / API 對照 / K5 進階診斷 ────────────────────────────
  await page.goto(`${base}/?botUi=1`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#leftRail .bot-roster-item");
  assert.equal(await page.locator("#leftRail .rail-title").innerText(), "AI 成員");
  await page.waitForFunction(
    (expected) => document.querySelectorAll("#leftRail .bot-roster-item").length === expected,
    apiBots.length,
  );
  assert.ok(
    botRequests.some((request) => request.url.includes("/api/bots?") && request.url.includes(`tenant=${TENANT}`)),
    "flag on 必須 GET /api/bots?tenant=",
  );
  await page.locator('#leftRail [data-bot-id="copywriter"]').click();
  await page.waitForFunction(() =>
    (document.querySelector("#harnessRail .bot-roster-card")?.textContent ?? "").includes("文案設計"),
  );
  // K1 專案覆寫（UI 對照）：能力卡 execute 要來自 capabilities 的專案 models，不是 /api/bots 的 bot 設定。
  await page.waitForFunction(() =>
    (document.querySelector("#harnessRail .bot-roster-card")?.textContent ?? "").includes("此專案角色覆寫"),
  );
  const card = page.locator("#harnessRail .bot-roster-card");
  const cardMainText = await card.innerText();
  assert.ok(cardMainText.includes("可用"));
  assert.ok(cardMainText.includes("此 bot 的主要設定"));
  assert.ok(cardMainText.includes("執行模型"));
  assert.ok(cardMainText.includes("此專案角色覆寫"));
  assert.ok(!cardMainText.includes("更新 S3 文案草稿"), "K3：home 主畫面不得顯示 declared proposal");
  assert.ok(cardMainText.includes("能做"));
  assert.ok(cardMainText.includes("不能做"));
  assert.ok(cardMainText.includes("缺什麼"));
  assert.ok(cardMainText.includes("對話模型"));
  if (copyApi.models.execute?.available) {
    assert.ok(cardMainText.includes("執行模型"));
  }
  if (copyApi.models.review?.available) {
    assert.ok(cardMainText.includes("審查模型"));
  }
  assert.ok(
    botRequests.some((request) => request.url.includes("/capabilities")),
    "K3：UI 必須向 capabilities final route 對照能力",
  );
  // K5：主流程不顯示 raw provider/model；展開進階診斷才顯示。
  assert.ok(!cardMainText.includes("custom-openai/m-chat"), "主流程不應顯示 raw provider/model id");
  await card.locator("details summary").click();
  await page.waitForFunction(() =>
    (document.querySelector("#harnessRail .bot-roster-card details")?.textContent ?? "").includes(
      "custom-openai/m-chat",
    ),
  );
  pass("?botUi=1 roster 與 API 對照：身份/模型來源/能做不能做/缺什麼；raw 模型只在進階診斷");

  // 缺模型 bot（對照 API unavailable）
  await page.locator("#leftRail .bot-roster-item").filter({ hasText: "總指揮" }).click();
  await page.waitForFunction(() =>
    (document.querySelector("#harnessRail .bot-roster-card")?.textContent ?? "").includes("總指揮"),
  );
  const orchCardText = await page.locator("#harnessRail .bot-roster-card").innerText();
  assert.ok(orchCardText.includes("不可用 · 尚未設定模型"));
  assert.ok(orchCardText.includes("缺什麼"));
  assert.ok(orchCardText.includes("Team"));
  assert.equal(await page.locator("#harnessRail .bot-conv-bar button", { hasText: "新對話" }).isDisabled(), true);
  await page.waitForSelector('[data-a2a-disabled="true"]');
  assert.ok((await page.locator('[data-a2a-disabled="true"]').innerText()).includes("多角色協作目前未啟用"));
  pass("roster 顯示模型缺失（orchestrator：不可用 · 尚未設定模型）並停用新對話；A2A 關閉不發失敗請求");

  // 回到 copywriter
  await page.locator('#leftRail [data-bot-id="copywriter"]').click();
  await page.waitForFunction(() =>
    (document.querySelector("#harnessRail .bot-roster-card")?.textContent ?? "").includes("文案設計"),
  );
  // 回到 copywriter
  await page.locator('#leftRail [data-bot-id="copywriter"]').click();
  await page.waitForFunction(() =>
    (document.querySelector("#harnessRail .bot-roster-card")?.textContent ?? "").includes("文案設計"),
  );
  await page.waitForSelector(`[data-bot-proposal="${proposalId}"]`);
  const proposalCard = page.locator(`[data-bot-proposal="${proposalId}"]`);
  const proposalText = await proposalCard.innerText();
  assert.ok(proposalText.includes("等待確認"));
  assert.ok(proposalText.includes("更新 S3 文案草稿"));
  assert.ok(!proposalText.includes("tenant="));
  await proposalCard.locator('[data-bot-proposal-action="confirm"]').click();
  await page.waitForFunction(
    (id) => (document.querySelector(`[data-bot-proposal="${id}"]`)?.textContent ?? "").includes("已確認，待套用"),
    proposalId,
  );
  assert.equal(await proposalCard.locator('[data-bot-proposal-action="apply"]').count(), 1);
  pass("提案面板：durable proposal 清單、白話摘要、確認後顯示待套用／套用按鈕");
  await page.locator('[data-bot-approval-queue="true"]').click();
  await page.waitForSelector('[data-bot-approval-modal="true"]');
  await page.waitForSelector('[data-bot-approval-proposal="prop-e2e-2"]');
  const queueCard = page.locator('[data-bot-approval-proposal="prop-e2e-2"]');
  assert.ok((await queueCard.innerText()).includes("等待確認"));
  await queueCard.locator('[data-bot-approval-action="confirm"]').click();
  await page.waitForFunction(
    () => (document.querySelector('[data-bot-approval-proposal="prop-e2e-2"]')?.textContent ?? "").includes("已確認，待套用"),
  );
  await page.locator('[data-bot-approval-modal="true"] button:has-text("關閉")').click();
  pass("跨 bot 審批佇列：集中列出待審批提案並可直接確認");
  await page.locator("#leftRail .bot-roster-item").filter({ hasText: "總指揮" }).click();
  await page.waitForFunction(() =>
    (document.querySelector("#harnessRail .bot-roster-card")?.textContent ?? "").includes("總指揮"),
  );
  assert.equal(await page.locator('[data-bot-proposal="prop-e2e-1"]').count(), 0, "K4：切 bot 後不得保留前一個 bot 的提案");
  await page.locator('#leftRail [data-bot-id="copywriter"]').click();
  await page.waitForFunction(() =>
    (document.querySelector("#harnessRail .bot-roster-card")?.textContent ?? "").includes("文案設計"),
  );
  await page.waitForSelector('[data-bot-proposal="prop-e2e-1"]');
  pass("K4：切換 bot 後不延續前一個 bot 的提案狀態");

  // ── per-bot conversation：建立、送出、server-only history ─────────────────
  const newBtn = page.locator("#harnessRail .bot-conv-bar button", { hasText: "新對話" });
  await newBtn.click();
  await page.waitForSelector('#harnessRail select[aria-label="選擇 bot 對話"]');
  const textarea = page.locator("#harnessRail textarea");
  await page.waitForFunction(() => {
    const el = document.querySelector("#harnessRail textarea") as HTMLTextAreaElement | null;
    return Boolean(el && !el.disabled);
  });

  const convList1 = await apiJson(base, `/api/bots/${encodeURIComponent(COPY_BOT)}/conversations?tenant=${TENANT}`);
  assert.equal(convList1.status, 200);
  assert.equal(convList1.body.conversations.length, 1);
  const convA = convList1.body.conversations[0];
  assert.ok(["tenant", "brand", "campaign"].includes(convA.scope_kind));
  const createRequest = botRequests.find(
    (request) => request.method === "POST" && request.url.endsWith(`/api/bots/${encodeURIComponent(COPY_BOT)}/conversations`),
  );
  assert.ok(createRequest?.postData, "建立對話必須送 POST /conversations");
  const createBody = JSON.parse(createRequest.postData!);
  assert.equal(createBody.tenant, TENANT);
  assert.equal(createBody.scope_kind, convA.scope_kind);

  await textarea.fill("第一則訊息");
  await page.locator('#harnessRail button[aria-label="送出訊息"]').click();
  await page.waitForFunction(() =>
    (document.querySelector("#harnessRail .chat-messages")?.innerText ?? "").includes("echo:第一則訊息"),
  );
  await waitForMessagesIdle(page);
  assert.equal(responderCalls.length, 1);
  assert.equal(responderCalls[0]!.bot_id, COPY_BOT);
  assert.equal(responderCalls[0]!.message, "第一則訊息");
  assert.equal(responderCalls[0]!.history.length, 0);
  const firstChatRequest = botRequests.find(
    (request) => request.method === "POST" && request.url.endsWith(`/api/bots/${encodeURIComponent(COPY_BOT)}/chat`),
  );
  assert.ok(firstChatRequest?.postData);
  const firstChatBody = JSON.parse(firstChatRequest.postData!);
  assert.equal(firstChatBody.history, undefined, "新 bot API 不得由 client 送 history");
  assert.equal(firstChatBody.conversation_id, convA.conversation_id);
  assert.ok(typeof firstChatBody.idempotency_key === "string" && firstChatBody.idempotency_key.length > 0);
  const expectedTurn = turnScopeForConversation(convA);
  if (expectedTurn.brand) assert.equal(firstChatBody.brand, expectedTurn.brand);
  if (expectedTurn.campaign) assert.equal(firstChatBody.campaign, expectedTurn.campaign);

  await textarea.fill("第二則訊息");
  await page.locator('#harnessRail button[aria-label="送出訊息"]').click();
  await page.waitForFunction(() =>
    (document.querySelector("#harnessRail .chat-messages")?.innerText ?? "").includes("echo:第二則訊息"),
  );
  await waitForMessagesIdle(page);
  assert.equal(responderCalls.length, 2);
  assert.ok(responderCalls[1]!.history.some((item) => item.role === "user" && item.content === "第一則訊息"));
  assert.ok(responderCalls[1]!.history.some((item) => item.role === "assistant" && item.content === "echo:第一則訊息"));
  const chatRequestsAfterTwo = botRequests.filter(
    (request) => request.method === "POST" && request.url.endsWith(`/api/bots/${encodeURIComponent(COPY_BOT)}/chat`),
  );
  assert.equal(chatRequestsAfterTwo.length, 2);
  assert.equal(JSON.parse(chatRequestsAfterTwo[1]!.postData!).history, undefined);
  pass("per-bot conversation：POST /conversations + /chat（無 client history；第二輪 server 帶回第一輪歷史）");

  // ── 封存 / 重新開啟 / 刪除（需確認） ─────────────────────────────────────
  await page.locator('[data-bot-conv-action="archive"]').click();
  await page.waitForSelector('[data-bot-conv-confirm="archive"]');
  assert.equal(
    (await apiJson(base, `/api/bots/${encodeURIComponent(COPY_BOT)}/conversations?tenant=${TENANT}`)).body
      .conversations[0].status,
    "open",
    "未確認前不得封存",
  );
  await page.locator('[data-bot-conv-confirm-button="archive"]').click();
  await page.waitForSelector('[data-bot-conv-status="archived"]');
  assert.equal(
    (await apiJson(base, `/api/bots/${encodeURIComponent(COPY_BOT)}/conversations?tenant=${TENANT}`)).body
      .conversations[0].status,
    "archived",
  );
  assert.equal(await textarea.isDisabled(), true, "封存後輸入應停用");
  await page.locator('[data-bot-conv-action="reopen"]').click();
  await page.waitForSelector('[data-bot-conv-status="open"]');
  assert.equal(
    (await apiJson(base, `/api/bots/${encodeURIComponent(COPY_BOT)}/conversations?tenant=${TENANT}`)).body
      .conversations[0].status,
    "open",
  );
  await page.waitForFunction(() => {
    const el = document.querySelector("#harnessRail textarea") as HTMLTextAreaElement | null;
    return Boolean(el && !el.disabled);
  });
  pass("封存／重新開啟：inline 確認後才 PATCH；archived 唯讀、reopen 可再對話");

  await newBtn.click();
  await page.waitForFunction(
    () => document.querySelectorAll('#harnessRail select[aria-label="選擇 bot 對話"] option').length === 2,
  );
  const convList2 = await apiJson(base, `/api/bots/${encodeURIComponent(COPY_BOT)}/conversations?tenant=${TENANT}`);
  assert.equal(convList2.body.conversations.length, 2);
  const convB = convList2.body.conversations.find((item: any) => item.conversation_id !== convA.conversation_id);
  assert.ok(convB);
  await page.locator('[data-bot-conv-action="delete"]').click();
  await page.waitForSelector('[data-bot-conv-confirm="delete"]');
  assert.equal(
    (await apiJson(base, `/api/bots/${encodeURIComponent(COPY_BOT)}/conversations?tenant=${TENANT}`)).body
      .conversations.length,
    2,
    "未確認前不得刪除",
  );
  await page.locator('[data-bot-conv-confirm-button="delete"]').click();
  await page.waitForFunction(
    () => document.querySelectorAll('#harnessRail select[aria-label="選擇 bot 對話"] option').length === 1,
  );
  const convList3 = await apiJson(base, `/api/bots/${encodeURIComponent(COPY_BOT)}/conversations?tenant=${TENANT}`);
  assert.equal(convList3.body.conversations.length, 1);
  assert.equal(convList3.body.conversations[0].conversation_id, convA.conversation_id);
  pass("刪除：inline 確認後才 DELETE；清單移除並自動選回其他對話");

  // ── 舊訊息分頁（API 已有 beforeSeq；UI 用 beforeSeq 載入更舊） ──────────
  const totalTurns = PAGE_SIZE / 2 + 1; // 11 turns = 22 messages > PAGE_SIZE(20)
  for (let i = 3; i <= totalTurns; i += 1) {
    const chatRes = await apiJson(base, `/api/bots/${encodeURIComponent(COPY_BOT)}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: TENANT,
        conversation_id: convA.conversation_id,
        message: `seed-msg-${i}`,
        idempotency_key: `e2e-seed-${i}`,
        ...turnScopeForConversation(convA),
        page: "/",
      }),
    });
    assert.equal(chatRes.status, 200, `seed chat ${i} 失敗：${JSON.stringify(chatRes.body)}`);
  }
  const allMessages = await apiJson(
    base,
    `/api/bots/${encodeURIComponent(COPY_BOT)}/conversations/${convA.conversation_id}/messages?tenant=${TENANT}&limit=200`,
  );
  assert.equal(allMessages.body.messages.length, totalTurns * 2);

  await page.goto(`${base}/?botUi=1`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#leftRail .bot-roster-item");
  await page.locator('#leftRail [data-bot-id="copywriter"]').click();
  await page.waitForSelector('#harnessRail select[aria-label="選擇 bot 對話"]');
  await page.waitForFunction(() =>
    (document.querySelector("#harnessRail .chat-messages")?.innerText ?? "").includes("echo:seed-msg-11"),
  );
  await waitForMessagesIdle(page);
  assert.equal(await bubbleCount(page), PAGE_SIZE, "初次只載入最近 20 則");
  const olderButton = page.locator('[data-bot-load-older="true"]');
  assert.equal(await olderButton.isVisible(), true, "應顯示「載入更舊訊息」");
  await olderButton.click();
  await page.waitForFunction(() =>
    (document.querySelector("#harnessRail .chat-messages")?.innerText ?? "").includes("第一則訊息"),
  );
  await waitForMessagesIdle(page);
  assert.equal(await bubbleCount(page), totalTurns * 2, "載入更舊訊息後應含全部 22 則");
  assert.equal(await page.locator('[data-bot-load-older="true"]').count(), 0, "載完最舊訊息後按鈕消失");
  const olderRequest = botRequests.find((request) => request.url.includes("beforeSeq="));
  assert.ok(olderRequest, "UI 必須以 beforeSeq 載入舊訊息");
  pass("舊訊息分頁：API 既有 beforeSeq；UI 先載最近 20 則，再載入其餘並隱藏按鈕");
  await page.evaluate(() => {
    const box = document.querySelector("#harnessRail .chat-messages") as HTMLElement | null;
    if (box) {
      box.scrollTop = 0;
      box.dispatchEvent(new Event("scroll"));
    }
  });
  await page.waitForSelector('[data-bot-jump-latest="true"]');
  await page.locator('[data-bot-jump-latest="true"]').click();
  await page.waitForFunction(() => {
    const box = document.querySelector("#harnessRail .chat-messages") as HTMLElement | null;
    if (!box) return false;
    return box.scrollHeight - box.scrollTop - box.clientHeight < 30;
  });
  pass("跳至最新：向上捲動出現按鈕，點擊後回到最新訊息");

  // ── chat 失敗且 server 已持久化 user message：重抓 server history、不還原草稿 ──
  const messagesBeforeFail = await apiJson(
    base,
    `/api/bots/${encodeURIComponent(COPY_BOT)}/conversations/${convA.conversation_id}/messages?tenant=${TENANT}&limit=200`,
  );
  const countBeforeFail = messagesBeforeFail.body.messages.length;
  expectFailureConsole = true;
  await textarea.fill("fail-once");
  await page.locator('#harnessRail button[aria-label="送出訊息"]').click();
  await page.waitForFunction(() =>
    (document.querySelector("#harnessRail")?.innerText ?? "").includes("不會自動重試"),
  );
  await waitForMessagesIdle(page);
  await sleep(150);
  expectFailureConsole = false;
  const messagesAfterFail = await apiJson(
    base,
    `/api/bots/${encodeURIComponent(COPY_BOT)}/conversations/${convA.conversation_id}/messages?tenant=${TENANT}&limit=200`,
  );
  assert.equal(
    messagesAfterFail.body.messages.length,
    countBeforeFail + 1,
    "失敗的 request 仍會持久化 user message",
  );
  assert.ok(
    messagesAfterFail.body.messages.at(-1).role === "user" &&
      messagesAfterFail.body.messages.at(-1).content_text === "fail-once",
  );
  const afterFailUi = await page.evaluate(() => ({
    text: document.querySelector("#harnessRail .chat-messages")?.innerText ?? "",
    draft: (document.querySelector("#harnessRail textarea") as HTMLTextAreaElement | null)?.value ?? "",
  }));
  assert.ok(afterFailUi.text.includes("fail-once"), "失敗後 UI 必須重抓並顯示 server 已持久化的 user 訊息");
  assert.equal(afterFailUi.draft, "", "server 已持久化時不得把草稿還原（避免重複送）");
  pass("chat 失敗重對帳：server 已持久化 user message 時重抓 history、不還原草稿");

  // ── 隱私：不暴露 fingerprint / sha / digest / raw kind ──────────────────
  const messagesApi = await apiJson(
    base,
    `/api/bots/${encodeURIComponent(COPY_BOT)}/conversations/${convA.conversation_id}/messages?tenant=${TENANT}&limit=5`,
  );
  const secretStrings = new Set<string>();
  const collectSecrets = (value: unknown, key = ""): void => {
    if (typeof value === "string") {
      if (/(digest|fingerprint|sha256|scope_key)$/i.test(key) && value.length >= 8) secretStrings.add(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) collectSecrets(item, key);
      return;
    }
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) collectSecrets(v, k);
    }
  };
  collectSecrets(botsRes.body);
  collectSecrets(messagesApi.body);
  assert.ok(secretStrings.size > 0, "至少要收集到 API 的 digest/fingerprint 值");
  await page.waitForSelector("#harnessRail .bot-roster-card");
  const pageText = await page.locator("body").innerText();
  const pageHtml = await page.content();
  for (const secret of secretStrings) {
    assert.ok(!pageText.includes(secret), `主畫面文字洩漏秘密欄位：${secret}`);
    assert.ok(!pageHtml.includes(secret), `HTML 洩漏秘密欄位：${secret}`);
  }
  for (const token of ["fingerprint", "route_fingerprint", "effective_bot_digest", "resolved_model_digest", "sha256"]) {
    assert.ok(!pageText.toLowerCase().includes(token), `主畫面文字不應出現 ${token}`);
  }
  for (const rawKind of [COPY_BOT, "workspace-assistant", "orchestrator"]) {
    assert.ok(!pageText.includes(rawKind), `主畫面文字不應暴露 raw kind / raw id：${rawKind}`);
  }
  pass("隱私：主畫面文字與 HTML 不含 fingerprint / sha / digest / raw kind；進階診斷才有 raw model");

  await page.screenshot({ path: path.join(shotsDir, "desktop-bot-ui.png"), fullPage: false });

  // ── 窄螢幕可讀 ───────────────────────────────────────────────────────────
  const narrowContext = await browser.newContext({ viewport: { width: 1024, height: 768 } });
  cleanups.push(() => void narrowContext.close());
  const narrow = await narrowContext.newPage();
  narrow.on("console", (message: any) => {
    if (message.type() === "error") consoleErrors.push(`[narrow] ${message.text()}`);
  });
  narrow.on("pageerror", (error: any) => pageErrors.push(`[narrow] ${String(error)}`));
  await narrow.goto(`${base}/?botUi=1`, { waitUntil: "domcontentloaded" });
  await narrow.waitForSelector("#leftRail .bot-roster-item");
  await narrow.locator('#leftRail [data-bot-id="copywriter"]').click();
  await narrow.locator('[data-harness-trigger="true"]').click();
  await narrow.waitForSelector("#harnessRail.drawer-open");
  await narrow.waitForFunction(() =>
    (document.querySelector("#harnessRail .bot-roster-card")?.textContent ?? "").includes("文案設計"),
  );
  // 等 drawer 的 0.2s transform 進場結束再量測（避免量到動畫中繼位置）。
  await narrow.waitForFunction(() => {
    const rail = document.querySelector("#harnessRail");
    if (!rail) return false;
    const rect = rail.getBoundingClientRect();
    return rect.left >= -1 && rect.right <= window.innerWidth + 1;
  });
  const narrowInfo = await narrow.evaluate(() => {
    const rail = document.querySelector("#harnessRail") as HTMLElement | null;
    const card = document.querySelector("#harnessRail .bot-roster-card") as HTMLElement | null;
    if (!rail || !card) return null;
    const rect = rail.getBoundingClientRect();
    return {
      railWidth: rect.width,
      railLeft: rect.left,
      railRight: rect.right,
      viewportWidth: window.innerWidth,
      railOverflow: rail.scrollWidth - rail.clientWidth,
      cardOverflow: card.scrollWidth - card.clientWidth,
      cardText: card.innerText,
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      backdrop: Boolean(document.querySelector(".harness-backdrop")),
    };
  });
  assert.ok(narrowInfo, "窄螢幕應取得 right rail 與 roster card");
  assert.ok(narrowInfo!.railWidth >= 300 && narrowInfo!.railWidth <= narrowInfo!.viewportWidth + 1);
  assert.ok(narrowInfo!.railLeft >= 0, `right rail 左緣超出視埠：${narrowInfo!.railLeft}`);
  assert.ok(
    narrowInfo!.railRight <= narrowInfo!.viewportWidth + 1,
    `right rail 右緣超出視埠：${narrowInfo!.railRight} > ${narrowInfo!.viewportWidth}`,
  );
  assert.ok(narrowInfo!.cardOverflow <= 2, `roster card 橫向溢出 ${narrowInfo!.cardOverflow}px`);
  assert.ok(narrowInfo!.cardText.includes("文案設計"));
  assert.ok(narrowInfo!.cardText.includes("能做"));
  assert.ok(narrowInfo!.cardText.includes("不能做"));
  assert.ok(narrowInfo!.cardText.includes("缺什麼"));
  assert.ok(narrowInfo!.railOverflow <= 2, `right rail 橫向溢出 ${narrowInfo!.railOverflow}px`);
  assert.ok(narrowInfo!.docOverflow <= 2, `頁面橫向溢出 ${narrowInfo!.docOverflow}px`);
  assert.equal(narrowInfo!.backdrop, true);
  await narrow.locator("#harnessRail textarea").focus();
  for (let i = 0; i < 8; i += 1) {
    await narrow.keyboard.press("Tab");
    const inside = await narrow.evaluate(() => {
      const rail = document.querySelector("#harnessRail");
      return Boolean(rail && document.activeElement && rail.contains(document.activeElement));
    });
    assert.equal(inside, true, "focus trap 必須把 Tab 焦點留在 drawer 內");
  }
  await narrow.screenshot({ path: path.join(shotsDir, "narrow-bot-ui.png"), fullPage: false });
  await narrow.keyboard.press("Escape");
  await narrow.waitForFunction(() => {
    const rail = document.querySelector("#harnessRail");
    return Boolean(rail && rail.classList.contains("drawer-closed"));
  });
  pass("窄螢幕可讀：drawer 開啟顯示 roster 身份/能做不能做/缺什麼，無橫向溢出，Esc 可關");

  // ── K1 無 vision／無 writeTarget：assets 能力卡與 capabilities API 對照 ──
  const noVisionQuery = new URLSearchParams({
    tenant: TENANT,
    page: "/assets",
    assetId: String(assetId),
    writeTargetTenant: TENANT,
    writeTargetBrand: BRAND,
    writeTargetCampaignId: CAMP,
  });
  const artCapsNoVision = await apiJson(
    base,
    `/api/bots/${encodeURIComponent("role:art-director")}/capabilities?${noVisionQuery.toString()}`,
  );
  assert.equal(
    artCapsNoVision.status,
    200,
    `K1 art-director capabilities 失敗：${JSON.stringify(artCapsNoVision.body)}`,
  );
  assert.equal(artCapsNoVision.body.source, "final_route");
  assert.equal(artCapsNoVision.body.models.chat.model.model, "m-chat");
  assert.ok(!artCapsNoVision.body.models.chat.model.capabilities.includes("vision"));
  assert.deepEqual(artCapsNoVision.body.allowed_tools, ["inspect_asset", "compare_asset"]);
  assert.ok(
    artCapsNoVision.body.final_route.warnings.some((warning: any) => /vision/.test(warning.code)),
    "API 應回 vision 缺失 warning",
  );
  assert.ok(artCapsNoVision.body.warnings.join(" ").includes("沒有 vision 能力"));

  const readOnlyQuery = new URLSearchParams({
    tenant: TENANT,
    page: "/assets",
    mode: "collab",
    assetId: String(assetId),
  });
  const readOnlyCaps = await apiJson(
    base,
    `/api/bots/${encodeURIComponent("role:art-director")}/capabilities?${readOnlyQuery.toString()}`,
  );
  assert.equal(readOnlyCaps.status, 200);
  assert.equal(readOnlyCaps.body.final_route.write_target, undefined);
  assert.deepEqual(readOnlyCaps.body.allowed_proposal_kinds, []);
  assert.equal(readOnlyCaps.body.advisory_only, true);
  const writableQuery = new URLSearchParams({
    tenant: TENANT,
    page: "/assets",
    mode: "collab",
    assetId: String(assetId),
    writeTargetTenant: TENANT,
    writeTargetBrand: BRAND,
    writeTargetCampaignId: CAMP,
  });
  const writableCaps = await apiJson(
    base,
    `/api/bots/${encodeURIComponent("role:art-director")}/capabilities?${writableQuery.toString()}`,
  );
  assert.equal(writableCaps.status, 200);
  assert.equal(writableCaps.body.advisory_only, false);
  assert.ok(writableCaps.body.allowed_proposal_kinds.length > 0);

  const assetsContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  cleanups.push(() => void assetsContext.close());
  const assetsPage = await assetsContext.newPage();
  assetsPage.on("console", (message: any) => {
    if (message.type() === "error") consoleErrors.push(`[assets] ${message.text()}`);
  });
  assetsPage.on("pageerror", (error: any) => pageErrors.push(`[assets] ${String(error)}`));
  const assetCapabilityRequests: string[] = [];
  assetsPage.on("request", (request: any) => {
    if (request.url().includes("/capabilities")) assetCapabilityRequests.push(request.url());
  });
  await assetsPage.goto(`${base}/?botUi=1`, { waitUntil: "domcontentloaded" });
  await assetsPage.waitForSelector("#leftRail .bot-roster-item");
  await assetsPage.locator('#leftRail [data-bot-id="art-director"]').click();
  await assetsPage.waitForFunction(() =>
    (document.querySelector("#harnessRail .bot-roster-card")?.textContent ?? "").includes("美術設計"),
  );
  await assetsPage.locator('a.nav-btn[href="/assets"]').click();
  await assetsPage.waitForSelector(".asset-card-draggable, .asset-card", { timeout: 15000 });
  // 未選素材（無 assetId／無 writeTarget）→ capabilities 只回唯讀；能力卡不能提案。
  await assetsPage.waitForFunction(() =>
    (document.querySelector("#harnessRail .bot-roster-card")?.textContent ?? "").includes("提出變更提案"),
  );
  const bareAssetsCaps = await apiJson(
    base,
    `/api/bots/${encodeURIComponent("role:art-director")}/capabilities?${new URLSearchParams({
      tenant: TENANT,
      page: "/assets",
    }).toString()}`,
  );
  assert.equal(bareAssetsCaps.status, 200);
  assert.deepEqual(bareAssetsCaps.body.allowed_tools, []);
  assert.deepEqual(bareAssetsCaps.body.allowed_proposal_kinds, []);
  assert.equal(bareAssetsCaps.body.advisory_only, true);
  const bareCardText = await assetsPage.locator("#harnessRail .bot-roster-card").innerText();
  assert.ok(bareCardText.includes("不能做"));
  assert.ok(bareCardText.includes("提出變更提案"));
  pass("K1 無 writeTarget：未帶 writeTarget 時 capabilities 回唯讀（無 mutation），能力卡同步顯示不能提案");

  // 選素材 → UI 以 assetId + writeTarget 查 final route；無 vision 的 analyze_visual 被移除並顯示白話提示。
  const selectAssetButton = assetsPage.getByRole("button", { name: "指定給 AI 助理" }).first();
  await selectAssetButton.waitFor();
  await selectAssetButton.click();
  await assetsPage.waitForFunction(() =>
    (document.querySelector("#harnessRail .bot-roster-card")?.textContent ?? "").includes("沒有看圖能力"),
  );
  const capabilityRequest = assetCapabilityRequests.find((url) => url.includes("assetId="));
  assert.ok(capabilityRequest, "UI 選素材後 capabilities 必須帶 assetId");
  assert.ok(capabilityRequest!.includes(`writeTargetBrand=${BRAND}`));
  assert.ok(capabilityRequest!.includes(`writeTargetCampaignId=${CAMP}`));
  const assetsCardText = await assetsPage.locator("#harnessRail .bot-roster-card").innerText();
  const assetsCanDoText = await assetsPage.evaluate(() => {
    for (const row of document.querySelectorAll("#harnessRail .bot-roster-card .harness-row")) {
      const key = row.querySelector(".harness-k")?.textContent?.trim();
      if (key === "能做") return row.querySelector(".harness-v")?.textContent?.trim() ?? "";
    }
    return "";
  });
  assert.ok(assetsCanDoText.includes("檢視素材"));
  assert.ok(assetsCanDoText.includes("比較素材"));
  assert.ok(!assetsCanDoText.includes("分析圖片內容"), "無 vision 時「能做」不得顯示分析圖片");
  assert.ok(assetsCardText.includes("沒有看圖能力"));
  assert.ok(!assetsCardText.includes("role:art-director"), "主流程不得露出 raw bot id");
  const warningText = await assetsPage
    .locator('[data-bot-capability-warnings="true"]')
    .innerText();
  assert.ok(warningText.includes("沒有看圖能力"));
  pass("K1 無 vision：能力卡不顯示分析圖片，capabilities warning 以白話提示（與 API allowed_tools 一致）");
  await assetsPage.close();

  // ── K1 offline_rules：沒有注入 botChatResponder 的 server，UI 與 API 同一事實 ──
  const offlineHandle = await (async () => {
    const offlineRegDir = makeTempRegistryCopy(cleanups);
    const offlineTenants = makeTempTenants(cleanups);
    const offlineConfigPath = makeTempConfig(cleanups, {
      models: ["m-chat", "m-exec", "m-review"],
      assistant_model: { provider: "custom-openai", model: "m-chat" },
    });
    const offlineCredentialsPath = path.join(offlineTenants.tempRoot, "no-creds.json");
    writeTenantRoleOverride(offlineTenants.tenantsRoot, TENANT, "copywriter", {
      provider: "custom-openai",
      model: "m-chat",
      thinking: "low",
    });
    createCampaignStub(offlineTenants.tenantsRoot, TENANT, BRAND, CAMP);
    const offlineSeed = runBotProjectionSeed({
      registryDir: offlineRegDir,
      tenantsRoot: offlineTenants.tenantsRoot,
      configPath: offlineConfigPath,
    });
    assert.equal(offlineSeed.verified, true, "offline server 的 bot projection seed 必須 verified");
    return startUiServer({
      tenantsRoot: offlineTenants.tenantsRoot,
      registryDir: offlineRegDir,
      port: 0,
      hostname: "127.0.0.1",
      serveSpa: true,
      spaDistDir: path.join(repoRoot, "ui", "web", "dist"),
      configPath: offlineConfigPath,
      credentialsPath: offlineCredentialsPath,
      modelCatalogCachePath: path.join(offlineTenants.tempRoot, "model-catalog-cache.json"),
      providerModelFetcher: (async () => {
        throw new Error("E2E：不得呼叫外部模型 API");
      }) as unknown as typeof fetch,
      providerCenterEnv: {},
      botRouterEnabled: true,
      // 刻意不注入 botChatResponder → responder_mode=offline_rules。
    });
  })();
  cleanups.push(() => void offlineHandle.close().catch(() => undefined));
  const offlineBase = offlineHandle.url;
  const offlineBotsRes = await apiJson(offlineBase, `/api/bots?tenant=${encodeURIComponent(TENANT)}`);
  assert.equal(offlineBotsRes.status, 200);
  const offlineCopy = offlineBotsRes.body.bots.find((bot: any) => bot.id === COPY_BOT);
  assert.ok(offlineCopy);
  assert.equal(offlineCopy.models.chat.available, true, "offline_rules 仍應有可用 chat 模型設定");
  assert.equal(offlineCopy.responder_mode, "offline_rules");
  assert.equal(offlineCopy.responder_configured, false);

  const offlineContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  cleanups.push(() => void offlineContext.close());
  const offlinePage = await offlineContext.newPage();
  offlinePage.on("console", (message: any) => {
    if (message.type() === "error") consoleErrors.push(`[offline] ${message.text()}`);
  });
  offlinePage.on("pageerror", (error: any) => pageErrors.push(`[offline] ${String(error)}`));
  await offlinePage.goto(`${offlineBase}/?botUi=1`, { waitUntil: "domcontentloaded" });
  await offlinePage.waitForSelector("#leftRail .bot-roster-item");
  await offlinePage.locator('#leftRail [data-bot-id="copywriter"]').click();
  await offlinePage.waitForFunction(() =>
    (document.querySelector("#harnessRail .bot-roster-card")?.textContent ?? "").includes("離線規則對話"),
  );
  const offlineCardText = await offlinePage.locator("#harnessRail .bot-roster-card").innerText();
  assert.ok(offlineCardText.includes("離線規則回覆"));
  assert.ok(offlineCardText.includes("不會呼叫模型"));
  assert.ok(offlineCardText.includes("尚未接入模型回覆器"));
  assert.ok(offlineCardText.includes("呼叫模型回覆（目前為離線規則）"));
  await offlinePage.locator("#harnessRail .bot-conv-bar button", { hasText: "新對話" }).click();
  await offlinePage.waitForSelector('#harnessRail select[aria-label="選擇 bot 對話"]');
  const offlineTextarea = offlinePage.locator("#harnessRail textarea");
  await offlinePage.waitForFunction(() => {
    const el = document.querySelector("#harnessRail textarea") as HTMLTextAreaElement | null;
    return Boolean(el && !el.disabled);
  });
  await offlineTextarea.fill("離線規則檢查");
  await offlinePage.locator('#harnessRail button[aria-label="送出訊息"]').click();
  await offlinePage.waitForFunction(() =>
    (document.querySelector("#harnessRail .chat-messages")?.innerText ?? "").includes("未呼叫模型"),
  );
  await waitForMessagesIdle(offlinePage);
  const offlineChatText = await offlinePage.locator("#harnessRail .chat-messages").innerText();
  assert.ok(offlineChatText.includes("離線規則回覆"));
  assert.ok(offlineChatText.includes("未呼叫模型"));
  const offlineConv = await apiJson(
    offlineBase,
    `/api/bots/${encodeURIComponent(COPY_BOT)}/conversations?tenant=${TENANT}`,
  );
  assert.equal(offlineConv.status, 200);
  const offlineConversation = offlineConv.body.conversations[0];
  const offlineChatApi = await apiJson(offlineBase, `/api/bots/${encodeURIComponent(COPY_BOT)}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tenant: TENANT,
      conversation_id: offlineConversation.conversation_id,
      ...turnScopeForConversation(offlineConversation),
      message: "API offline 對照",
      idempotency_key: "e2e-offline-api-1",
      page: "/",
    }),
  });
  assert.equal(offlineChatApi.status, 200, `offline chat API 失敗：${JSON.stringify(offlineChatApi.body)}`);
  assert.equal(offlineChatApi.body.responder_mode, "offline_rules");
  assert.ok(offlineChatApi.body.message.content_text.includes("未呼叫模型"));
  pass("K1 offline_rules：API 回 responder_mode=offline_rules／responder_configured=false；能力卡與回覆內容一致顯示未呼叫模型");
  await offlineHandle.close();

  assert.deepEqual(consoleErrors, [], `console.error：${consoleErrors.join(" | ")}；bad=${badResponses.join(" | ")}`);
  assert.deepEqual(pageErrors, [], `pageerror：${pageErrors.join(" | ")}`);

  await server.close();
  if (activeServer === server) activeServer = null;
  console.log(
    `BOT_UI_E2E_PASS ${JSON.stringify({
      checks: checks.length,
      screenshots: path.join(shotsDir, "desktop-bot-ui.png"),
      api_bots: apiBots.length,
      responder_calls: responderCalls.length,
    })}`,
  );
}

try {
  await main();
} catch (error) {
  console.error(`BOT_UI_E2E_FAIL ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  cleanupAll();
  process.exit(1);
} finally {
  cleanupAll();
}
