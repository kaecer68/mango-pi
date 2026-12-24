/**
 * HarnessChatRail v3 真人操作前後端 E2E 驗收（Playwright Chromium + 真實 UI server + 暫存租戶）。
 *
 * 執行：`npx tsx scripts/harness-e2e.ts`
 * - 零污染：全部寫入 mkdtemp 暫存租戶；不呼叫真實 model/付費 API；不讀真實 credentials。
 * - responder 注入 deterministic/fake 回應，支援 deferred promise 製造 async race。
 * - 成功輸出：`HARNESS_E2E_PASS {json}`；失敗以 HARNESS_E2E_FAIL 結束並 exit 1。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext, ConsoleMessage, Page } from "playwright-core";
import { chromium } from "playwright-core";
import { startUiServer } from "../ui/server";
import { findChromiumExecutable } from "../adapters/layout/layout-playwright";
import { composeSkills } from "../core/runtime/skill-composer";
import {
  assistantModelDisplay,
  pageLabel,
  proposalKindLabel,
  quickPromptLabel,
  applyBlockReason,
  roleExecutionModelDisplay,
} from "../ui/web/src/harnessRail";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const shotsDir = "/tmp/mango-pi-harness-e2e";
const desktopViewport = { width: 1440, height: 900 };
const narrowViewport = { width: 1024, height: 768 };

const SEL = {
  rail: "#harnessRail",
  card: '[data-testid="harness-card"]',
  cardLoading: '[data-testid="harness-card-loading"]',
  cardBlocked: '[data-testid="harness-card-blocked"]',
  cardError: '[data-testid="harness-card-error"]',
  header: "#harnessRail [data-testid=\"harness-card\"] .harness-scope-page",
  row: "#harnessRail [data-testid=\"harness-card\"] .harness-row",
  quick: "#harnessRail .quick-chip",
  chat: "#harnessRail .chat-messages",
  userMsg: "#harnessRail .chat-messages .msg.user",
  aiMsg: "#harnessRail .chat-messages .msg.ai",
  textarea: '#harnessRail textarea[aria-label="輸入給 AI 工作區的訊息"]',
  sendBtn: '#harnessRail button[aria-label="送出訊息"]',
  clearBtn: '#harnessRail button[aria-label="清空目前工作區對話"]',
  proposal: "#harnessRail .proposal-card",
  proposalError: "#harnessRail .proposal-error",
  trigger: '[data-harness-trigger="true"]',
  tenantSel: 'select[aria-label="選擇客戶"]',
  brandSel: 'select[aria-label="選擇品牌"]',
  campaignSel: 'select[aria-label="選擇專案"]',
} as const;

interface Fixture {
  tempRoot: string;
  tenantsRoot: string;
  campaignDir: (tenant: string, brand: string, camp: string) => string;
}

interface DeferredState {
  pending: Map<string, (value: unknown) => void>;
  seen: string[];
}

interface CapturedResponderCall {
  message: string;
  tenant: string;
  brand: string | null;
  campaignId: string | null;
  page: string;
  stageId: string | null;
  roleId: string | null;
  mode: string;
  scopeKey: string;
  contextKey: string | null;
  history: Array<{ role?: string; content?: string }>;
}

interface PageTracker {
  page: Page;
  contextUrls: string[];
  chatRequests: Array<Record<string, any>>;
  chatResponses: Array<Record<string, any>>;
  applyRequests: Array<Record<string, any>>;
  consoleErrors: string[];
  pageErrors: string[];
}

const checks: string[] = [];
const screenshots: string[] = [];

function pass(name: string): void {
  checks.push(name);
  process.stdout.write(`✓ ${name}\n`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 8000,
  intervalMs = 25,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`等待逾時：${label}（${timeoutMs}ms）`);
}

function sha256Text(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, "utf8")) as any;
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

// ── 暫存租戶 fixture（零污染、完全離線）────────────────────────────

const STAGE_ROLES: Record<string, string> = {
  S0_CATALOG: "site-crawler",
  S1A_PM_MACRO: "pm-macro",
  S1B_PM_PRODUCT: "pm-product",
  S2_STRATEGY: "strategist",
  S3_COPY: "copywriter",
  S4_CREATIVE: "art-director",
  S5_PRODUCTION: "visual-production",
  S6_VAULT: "asset-indexer",
};

function seedCampaign(
  tenantsRoot: string,
  tenant: string,
  brand: string,
  campaignId: string,
  options: { statuses?: Record<string, string>; draftContent?: string; updatedAt?: string } = {},
): string {
  const campDir = path.join(tenantsRoot, tenant, "campaigns", brand, campaignId);
  for (const sub of ["inputs", "drafts", "artifacts", "artifacts/reviews"]) {
    ensureDir(path.join(campDir, sub));
  }
  writeJson(path.join(campDir, "inputs", "01_human_intel.json"), { target_audience: "小家庭" });
  const draftContent = options.draftContent ?? "# 初始文案\n\n北歐淺焙咖啡，適合早晨的小家庭。\n";
  fs.writeFileSync(path.join(campDir, "drafts", "copy_main.md"), draftContent, "utf8");
  fs.writeFileSync(
    path.join(campDir, "drafts", "master_hero_safe.md"),
    "故事母本 Safe：北歐烘焙體驗盒，把不同產區風味整理成可在家比較的體驗。\n",
    "utf8",
  );
  fs.writeFileSync(path.join(campDir, "drafts", "copy_comic.md"), "四格漫畫：起承轉合。\n", "utf8");
  fs.writeFileSync(
    path.join(campDir, "drafts", "05_art_brief.md"),
    "# 視覺構想\n\n海報與四格漫畫 Art Brief（E2E fixture）。\n",
    "utf8",
  );
  writeJson(path.join(campDir, "artifacts", "02a_macro_market.json"), {
    market_summary: "E2E 市場摘要",
    competitors: [],
    swot: { strengths: [], weaknesses: [], opportunities: [], threats: [] },
    gaps: [],
    report_path: "drafts/macro.md",
    mental_gap: "舊市場缺口",
  });
  writeJson(path.join(campDir, "artifacts", "02b_positioning.json"), {
    product_id: "prod_starter_box",
    target_segment: "小家庭",
    positioning_statement: "清楚可核對",
    top_objections: [],
    trigger_scenes: [],
    cost_of_inaction: [],
  });
  writeJson(path.join(campDir, "artifacts", "03_campaign_plan.json"), {
    product_id: "prod_starter_box",
    primary_axis: "use_case",
    funnel_stages: ["曝光"],
    channels: [],
    assets: [],
    report_path: "drafts/plan.md",
    hooks: [{ angle: "原切角" }],
    creative_brief: {},
  });
  writeJson(path.join(campDir, "artifacts", "04_copy_bundle.json"), {
    product_id: "prod_starter_box",
    story_masters: [
      {
        master_id: "master_hero_safe",
        variant_group: "hero_story",
        spice_tier: "safe",
        content_path: "drafts/master_hero_safe.md",
        selling_axis: "use_case",
        target_scene_id: "S1",
        recommended_derivatives: ["social_post", "comic_4panel"],
        pillar: "實用",
        perspective_lens: "practitioner",
        source_trigger: "evergreen_scene",
        topic_fingerprint: "nordic-box-safe",
      },
    ],
    copy_items: [
      {
        item_id: "social_1",
        channel: "threads",
        carrier_type: "social_post",
        content_path: "drafts/copy_main.md",
        derived_from_master_id: "master_hero_safe",
        spice_tier: "safe",
        variant_group: "hero_post",
        platform: "threads",
        awareness_stage: "cold_problem_aware",
        single_goal: "E2E 測試",
        cold_category_statement: "北歐烘焙體驗盒",
        cta_count: 1,
      },
    ],
  });
  writeJson(path.join(campDir, "artifacts", "05_art_brief.json"), {
    report_path: "drafts/05_art_brief.md",
    brief_items: [],
  });

  const statuses = options.statuses ?? {};
  const stages: Record<string, unknown> = {};
  for (const [stageId, role] of Object.entries(STAGE_ROLES)) {
    const status = statuses[stageId] ?? "approved";
    stages[stageId] = {
      status,
      role,
      attempts: status === "pending" ? 0 : 1,
      revision_count: 0,
      input_hashes: {},
      output_hashes: {},
      output_paths: stageId === "S3_COPY" ? ["drafts/copy_main.md"] : [],
      gate_history: [],
      revision_notes: [],
    };
  }
  writeJson(path.join(campDir, "campaign_state.json"), {
    schema_version: 1,
    campaign_id: campaignId,
    name: `E2E ${campaignId}`,
    tenant_id: tenant,
    brand_id: brand,
    mode: "pro",
    pipeline_id: "full-launch",
    created_at: "2026-12-21T00:00:00.000Z",
    updated_at: options.updatedAt ?? "2026-12-21T00:00:00.000Z",
    inputs_snapshot: [],
    seed_contracts: [],
    stages,
  });
  return campDir;
}

function rewriteBrandFiles(brandDir: string, brandId: string, displayName: string): void {
  const brandYaml = path.join(brandDir, "brand.yaml");
  if (fs.existsSync(brandYaml)) {
    let text = fs.readFileSync(brandYaml, "utf8");
    text = text.replace(/^brand_id:.*$/m, `brand_id: ${brandId}`);
    text = text.replace(/^display_name:.*$/m, `display_name: ${displayName}`);
    text = text.replace(/^name:.*$/m, `name: ${displayName}`);
    fs.writeFileSync(brandYaml, text, "utf8");
  }
  const gateRules = path.join(brandDir, "gate-rules.yaml");
  if (fs.existsSync(gateRules)) {
    const text = fs.readFileSync(gateRules, "utf8").replace(/^brand_id:.*$/m, `brand_id: ${brandId}`);
    fs.writeFileSync(gateRules, text, "utf8");
  }
}

function cloneBrand(
  tenantsRoot: string,
  tenant: string,
  sourceBrand: string,
  destBrand: string,
  displayName: string,
): void {
  const src = path.join(tenantsRoot, tenant, "brands", sourceBrand);
  const dest = path.join(tenantsRoot, tenant, "brands", destBrand);
  fs.cpSync(src, dest, { recursive: true });
  fs.rmSync(path.join(dest, "campaigns"), { recursive: true, force: true });
  rewriteBrandFiles(dest, destBrand, displayName);
}

function buildFixture(): Fixture {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mango-harness-e2e-"));
  const tenantsRoot = path.join(tempRoot, "tenants");
  ensureDir(tenantsRoot);
  fs.cpSync(path.join(repoRoot, "examples", "demo-tenant"), path.join(tenantsRoot, "demo-tenant"), {
    recursive: true,
  });

  seedCampaign(tenantsRoot, "demo-tenant", "nordic-roast", "camp-e2e", {
    statuses: { S3_COPY: "waiting_gate", S4_CREATIVE: "pending", S5_PRODUCTION: "pending", S6_VAULT: "pending" },
    draftContent: "# 主專案文案\n\n北歐烘焙體驗盒，適合小家庭的早晨。\n",
  });
  seedCampaign(tenantsRoot, "demo-tenant", "nordic-roast", "camp-apply", {
    statuses: { S1B_PM_PRODUCT: "waiting_gate", S3_COPY: "approved" },
    draftContent: "# camp-apply 文案\n\n用於抗拒點回填。\n",
  });
  seedCampaign(tenantsRoot, "demo-tenant", "nordic-roast", "camp-target", {
    statuses: { S1B_PM_PRODUCT: "approved", S3_COPY: "waiting_gate" },
  });
  seedCampaign(tenantsRoot, "demo-tenant", "nordic-roast", "camp-copy", {
    statuses: { S1B_PM_PRODUCT: "approved", S3_COPY: "waiting_gate" },
    draftContent: "# 原始草稿\n\n北歐淺焙，適合早晨的小家庭。\n",
  });
  seedCampaign(tenantsRoot, "demo-tenant", "nordic-roast", "camp-stale", {
    statuses: { S1B_PM_PRODUCT: "waiting_gate", S3_COPY: "approved" },
    draftContent: "# camp-stale 文案\n\n用於 stale context 測試。\n",
  });
  seedCampaign(tenantsRoot, "demo-tenant", "nordic-roast", "camp-race", {
    statuses: { S1B_PM_PRODUCT: "approved", S3_COPY: "waiting_gate", S4_CREATIVE: "pending" },
    draftContent: "# camp-race 文案\n\n用於 async race 測試。\n",
  });
  seedCampaign(tenantsRoot, "demo-tenant", "nordic-roast", "camp-other", {
    statuses: { S1B_PM_PRODUCT: "approved", S3_COPY: "approved" },
  });
  seedCampaign(tenantsRoot, "demo-tenant", "nordic-roast", "camp-api", {
    statuses: { S1B_PM_PRODUCT: "waiting_gate", S3_COPY: "approved" },
  });

  // demo-tenant 的第二品牌：無任何 campaign（測 Target 無 campaign / Team 無 campaign install_skill）。
  cloneBrand(tenantsRoot, "demo-tenant", "nordic-roast", "empty-brand", "空白品牌");

  // 第二租戶（tenant / brand 切換 race）。
  const demoDir = path.join(tenantsRoot, "demo-tenant");
  const altDir = path.join(tenantsRoot, "alt-tenant");
  fs.cpSync(demoDir, altDir, { recursive: true });
  fs.rmSync(path.join(altDir, "campaigns"), { recursive: true, force: true });
  fs.rmSync(path.join(altDir, "overrides"), { recursive: true, force: true });
  const altTenantYaml = path.join(altDir, "tenant.yaml");
  const altTenantText = fs
    .readFileSync(altTenantYaml, "utf8")
    .replace(/^tenant_id:.*$/m, "tenant_id: alt-tenant")
    .replace(/^name:.*$/m, "name: 備援租戶（Alt Tenant）");
  fs.writeFileSync(altTenantYaml, altTenantText, "utf8");
  fs.cpSync(path.join(altDir, "brands", "nordic-roast"), path.join(altDir, "brands", "alt-brand"), {
    recursive: true,
  });
  fs.rmSync(path.join(altDir, "brands", "nordic-roast"), { recursive: true, force: true });
  fs.rmSync(path.join(altDir, "brands", "empty-brand"), { recursive: true, force: true });
  rewriteBrandFiles(path.join(altDir, "brands", "alt-brand"), "alt-brand", "備援品牌");
  cloneBrand(tenantsRoot, "alt-tenant", "alt-brand", "alt-brand2", "備援品牌二");
  seedCampaign(tenantsRoot, "alt-tenant", "alt-brand", "camp-alt", {
    statuses: { S1B_PM_PRODUCT: "approved", S3_COPY: "waiting_gate" },
  });
  seedCampaign(tenantsRoot, "alt-tenant", "alt-brand2", "camp-alt2", {
    statuses: { S1B_PM_PRODUCT: "approved", S3_COPY: "waiting_gate" },
  });

  return {
    tempRoot,
    tenantsRoot,
    campaignDir: (tenant, brand, camp) =>
      path.join(tenantsRoot, tenant, "campaigns", brand, camp),
  };
}

// ── deterministic responder（含可控 deferred）────────────────────────

function createResponder(tenantsRoot: string, deferred: DeferredState) {
  const calls: CapturedResponderCall[] = [];
  const responder = async (input: Record<string, any>): Promise<Record<string, unknown>> => {
    const message = String(input.message ?? "");
    const scope = (input.scope ?? {}) as Record<string, any>;
    calls.push({
      message,
      tenant: String(input.tenant ?? ""),
      brand: input.brand ? String(input.brand) : null,
      campaignId: (input.campaignId ?? input.campId ?? null) as string | null,
      page: String(scope.page ?? input.page ?? ""),
      stageId: scope.stageId ? String(scope.stageId) : null,
      roleId: scope.roleId ? String(scope.roleId) : null,
      mode: String(input.mode ?? scope.mode ?? ""),
      scopeKey: String(scope.scopeKey ?? ""),
      contextKey: input.contextKey ? String(input.contextKey) : null,
      history: Array.isArray(input.history) ? input.history : [],
    });

    const deferredMatch = /DEFER:([A-Za-z0-9_-]+)/.exec(message);
    if (deferredMatch) {
      const token = deferredMatch[1]!;
      deferred.seen.push(token);
      return await new Promise<Record<string, unknown>>((resolve) => {
        deferred.pending.set(token, (value) => resolve((value ?? {}) as Record<string, unknown>));
      });
    }

    const tenant = String(input.tenant ?? "");
    const brand = input.brand ? String(input.brand) : "";
    const campaignId = String(input.campaignId ?? input.campId ?? "");
    const campDir =
      tenant && brand && campaignId
        ? path.join(tenantsRoot, tenant, "campaigns", brand, campaignId)
        : null;
    const currentCopy = () => {
      const file = campDir ? path.join(campDir, "drafts", "copy_main.md") : "";
      return file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    };

    if (/建立角色技能|安裝技能|建立技能|退件通知/.test(message)) {
      return {
        reply: "已準備租戶角色技能提案，請確認完整內容後套用。",
        proposal: {
          kind: "install_skill",
          title: "安裝角色技能：退件通知",
          description: "E2E deterministic responder 產生的角色技能提案。",
          payload: {
            slug: "e2e-reject-notify",
            skill_md:
              "---\nname: e2e-reject-notify\ndescription: E2E 測試技能：整理客戶退件通知與下一步\n---\n\n# E2E 退件通知技能\n\n收到退件時，整理原因、責任人與下一步。\n",
          },
        },
      };
    }
    if (/GATE1A|保證第一名/.test(message)) {
      return {
        reply: "已改寫文案（含品牌紅線詞，會被 Gate 1A 攔截）。",
        proposal: {
          kind: "update_s4_copy",
          title: "更新文案草稿（Gate 1A 測試）",
          description: "含品牌禁用詞，預期 422 且原稿不變。",
          payload: {
            path: "drafts/copy_main.md",
            content: "我們保證第一名，現在就買！",
            expected_sha256: sha256Text(currentCopy()),
          },
        },
      };
    }
    if (/改寫文案/.test(message)) {
      const nextContent = "E2E 新文案：北歐烘焙體驗盒，把不同產區風味帶回家。";
      return {
        reply: "已產生 S3 文案改寫提案。",
        proposal: {
          kind: "update_s4_copy",
          title: "更新 S3 文案草稿",
          description: "E2E 改寫文案，含完整 unified diff。",
          payload: {
            path: "drafts/copy_main.md",
            content: nextContent,
            expected_sha256: sha256Text(currentCopy()),
          },
        },
      };
    }
    if (/抗拒點|太貴|擔心|私訊/.test(message)) {
      return {
        reply: "已辨識客戶抗拒點，建議回填 S1B 抗拒點與拆彈邏輯。",
        proposal: {
          kind: "backfill_objection",
          title: "回填客戶抗拒點至 S1B",
          description: message.slice(0, 160),
          payload: {
            objection: "E2E 抗拒點：擔心導入太麻煩",
            response: "用三步驟上手清單降低門檻",
          },
        },
      };
    }
    if (/痛點場景|白白損失/.test(message)) {
      return {
        reply: "已辨識真實痛點場景，建議回填 S1B。",
        proposal: {
          kind: "backfill_pain_stakes",
          title: "回填真實痛點場景至 S1B",
          payload: {
            field: "trigger_scenes",
            entries: [
              {
                scene_id: "e2e-scene",
                trigger_moment: "早晨趕時間",
                friction: "找不到想喝的豆子",
                emotional_pain: "手忙腳亂",
              },
            ],
          },
        },
      };
    }
    if (/競品|市場缺口|displacement/.test(message)) {
      return {
        reply: "已辨識競品與市場位移情報，建議回填 S1A 市場缺口。",
        proposal: {
          kind: "backfill_market_gap",
          title: "回填競品心智空缺至 S1A",
          description: message.slice(0, 160),
          payload: { mental_gap: "E2E 市場缺口：競品低價但缺少可比較的體驗盒" },
        },
      };
    }
    if (/流量不足|補導流/.test(message)) {
      return {
        reply: "已偵測流量不足，建議補強導流切角。",
        guard: true,
        proposal: {
          kind: "route_s3_traffic",
          title: "轉回 S3 補強導流",
          payload: { hook: "E2E 導流切角", reason: "目前流量不足" },
        },
      };
    }
    return { reply: `E2E 回覆已收到：${message.slice(0, 120)}` };
  };
  return { responder, calls };
}

// ── Playwright / UI helpers ──────────────────────────────────────────

function attachPage(page: Page): PageTracker {
  const tracker: PageTracker = {
    page,
    contextUrls: [],
    chatRequests: [],
    chatResponses: [],
    applyRequests: [],
    consoleErrors: [],
    pageErrors: [],
  };
  page.on("console", (msg: ConsoleMessage) => {
    if (msg.type() === "error") tracker.consoleErrors.push(msg.text());
  });
  page.on("pageerror", (error: Error) => tracker.pageErrors.push(error.message));
  page.on("request", (request) => {
    const url = request.url();
    if (url.includes("/api/harness/v2/context")) {
      tracker.contextUrls.push(url);
    }
    if (request.method() === "POST" && url.includes("/api/harness/v2/chat")) {
      try {
        tracker.chatRequests.push(JSON.parse(request.postData() ?? "{}"));
      } catch {
        tracker.chatRequests.push({ raw: request.postData() });
      }
    }
    if (request.method() === "POST" && url.includes("/api/harness/v2/apply")) {
      try {
        tracker.applyRequests.push(JSON.parse(request.postData() ?? "{}"));
      } catch {
        tracker.applyRequests.push({ raw: request.postData() });
      }
    }
  });
  page.on("response", async (response) => {
    const url = response.url();
    if (url.includes("/api/harness/v2/chat") && response.request().method() === "POST") {
      try {
        tracker.chatResponses.push((await response.json()) as Record<string, any>);
      } catch {
        // ignore non-json
      }
    }
  });
  return tracker;
}

function dropExpectedNetworkConsoleErrors(tracker: PageTracker, stepLabel: string): void {
  const networkNoise = /Failed to load resource|net::ERR|ERR_FAILED|status of 500|status of 503/i;
  const unexpected = tracker.consoleErrors.filter((message) => !networkNoise.test(message));
  assert.equal(
    unexpected.length,
    0,
    `${stepLabel}: 出現非預期的 console.error：${JSON.stringify(unexpected)}`,
  );
  tracker.consoleErrors = tracker.consoleErrors.filter((message) => networkNoise.test(message));
  // 清掉本步驟刻意注入的網路失敗噪音（已確認全屬資源載入失敗）。
  tracker.consoleErrors.length = 0;
}

async function newPage(browser: Browser, viewport = desktopViewport): Promise<{ context: BrowserContext; page: Page; tracker: PageTracker }> {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  // tsx/esbuild keepNames 會在 evaluate 序列化的回呼內插入 __name(...)；在頁面全域提供 no-op。
  await page.addInitScript({ content: "globalThis.__name = (fn) => fn;" });
  const tracker = attachPage(page);
  return { context, page, tracker };
}

async function goto(page: Page, url: string): Promise<void> {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".topbar");
}

async function shot(page: Page, name: string): Promise<void> {
  const file = path.join(shotsDir, `${name}.png`);
  await page.screenshot({ path: file });
  screenshots.push(file);
}

async function waitScope(
  page: Page,
  expected: { header?: string | string[]; identity?: string | string[] },
  timeout = 12000,
): Promise<void> {
  await page.waitForFunction(
    (exp) => {
      const card = document.querySelector('[data-testid="harness-card"]');
      if (!card) return false;
      const header = card.querySelector(".harness-scope-page")?.textContent ?? "";
      const headers = Array.isArray(exp.header) ? exp.header : exp.header ? [exp.header] : [];
      for (const item of headers) if (!header.includes(item)) return false;
      const rows = Array.from(card.querySelectorAll(".harness-scope-head ~ .harness-row, .harness-card > .harness-row"));
      const identityRow = Array.from(card.querySelectorAll(".harness-row")).find(
        (row) => row.querySelector(".harness-k")?.textContent?.trim() === "身分",
      );
      const identity = identityRow?.querySelector(".harness-v")?.textContent ?? "";
      const identities = Array.isArray(exp.identity)
        ? exp.identity
        : exp.identity
          ? [exp.identity]
          : [];
      for (const item of identities) if (!identity.includes(item)) return false;
      void rows;
      return true;
    },
    expected,
    { timeout },
  );
}

async function readScope(page: Page): Promise<{
  header: string;
  rows: Record<string, string>;
  pills: string[];
  quickTitles: string[];
  quickLabels: string[];
  assistantHref: string | null;
  assistantWarning: string;
}> {
  const data = await page.evaluate(() => {
    const card = document.querySelector('[data-testid="harness-card"]');
    if (!card) return null;
    const header = card.querySelector(".harness-scope-page")?.textContent ?? "";
    const rows: Record<string, string> = {};
    for (const row of Array.from(card.querySelectorAll(".harness-row"))) {
      const key = row.querySelector(".harness-k")?.textContent?.trim() ?? "";
      const value = row.querySelector(".harness-v")?.textContent?.trim() ?? "";
      if (key && rows[key] === undefined) rows[key] = value;
    }
    const pills = Array.from(card.querySelectorAll(".harness-scope-head .pill")).map((el) =>
      (el.textContent ?? "").trim(),
    );
    const quick = Array.from(document.querySelectorAll("#harnessRail .quick-chip")).map((el) => ({
      title: el.getAttribute("title") ?? "",
      label: (el.textContent ?? "").trim(),
    }));
    const assistantLink = card.querySelector('a[href="/setup?tab=models&focus=assistant"]');
    const assistantWarning = card.querySelector(
      '[data-testid="harness-assistant-model-warnings"]',
    )?.textContent ?? "";
    return {
      header: header.trim(),
      rows,
      pills,
      quickTitles: quick.map((item) => item.title),
      quickLabels: quick.map((item) => item.label),
      assistantHref: assistantLink?.getAttribute("href") ?? null,
      assistantWarning: assistantWarning.trim(),
    };
  });
  assert.ok(data, "右側 AI 工作區卡片不存在");
  return data;
}

async function latestContext(urlBase: string, tracker: PageTracker): Promise<any> {
  const url = tracker.contextUrls.at(-1);
  assert.ok(url, "未捕捉到 /api/harness/v2/context 請求");
  const res = await fetch(url);
  assert.equal(res.status, 200, `context API ${url} 應為 200，實際 ${res.status}`);
  void urlBase;
  return await res.json();
}

async function expectScopeMatchesContext(
  page: Page,
  tracker: PageTracker,
  label: string,
  urlBase: string,
): Promise<any> {
  const ctx = await latestContext(urlBase, tracker);
  const scope = ctx.scope;
  const snapshot = ctx.snapshot;
  const ui = await readScope(page);
  const expectedHeader = `${pageLabel(scope.page)}${scope.stageId ? ` · ${scope.stageId}` : ""}`;
  assert.equal(ui.header, expectedHeader, `${label}: 右側頁面標題不符（UI=${ui.header}）`);
  assert.equal(
    ui.rows["身分"],
    `${snapshot.role_name}（${snapshot.role_id ?? snapshot.actor_type}）`,
    `${label}: 身分列不符`,
  );
  assert.equal(
    ui.rows["頁面"],
    `${pageLabel(scope.page)}${scope.stageId ? ` ｜ 關卡 ${scope.stageId}` : ""}`,
    `${label}: 頁面列不符`,
  );
  const expectedRoleModel = roleExecutionModelDisplay(snapshot);
  assert.equal(
    ui.rows["角色執行模型"],
    expectedRoleModel.value,
    `${label}: 角色執行模型列不符`,
  );
  const expectedAssistantModel = assistantModelDisplay(snapshot);
  assert.equal(
    ui.rows["AI 助理模型"],
    expectedAssistantModel.value,
    `${label}: AI 助理模型列不符`,
  );
  assert.equal(
    ui.assistantHref,
    "/setup?tab=models&focus=assistant",
    `${label}: 缺少 AI 助理模型 Setup 設定連結`,
  );
  if (!snapshot.assistant_model?.configured) {
    assert.ok(
      ui.assistantWarning.includes("assistant_model") || ui.assistantWarning.includes("尚未設定"),
      `${label}: 助理模型未設定時應顯示可讀提示（實際：${ui.assistantWarning}）`,
    );
  }
  assert.equal(
    ui.rows["回應模式"],
    ctx.responderMode === "model" ? "模型（model）" : "離線規則（offline_rules）",
    `${label}: 回應模式列不符`,
  );
  const expectedActions =
    snapshot.allowed_proposal_kinds.length > 0
      ? snapshot.allowed_proposal_kinds.map((kind: string) => proposalKindLabel(kind)).join("、")
      : "唯讀（無可套用動作）";
  assert.equal(ui.rows["可用動作"], expectedActions, `${label}: 可用動作列不符`);
  const expectedSkills =
    snapshot.active_skills.length > 0 ? snapshot.active_skills.join("、") : "尚未掛載技能";
  assert.equal(ui.rows["啟用技能"], expectedSkills, `${label}: 啟用技能列不符`);
  assert.equal(
    ui.pills.includes("唯讀建議"),
    Boolean(snapshot.advisory_only),
    `${label}: 唯讀建議標籤與 server advisory_only 不一致`,
  );
  assert.deepEqual(
    ui.quickTitles,
    snapshot.quick_prompts,
    `${label}: quick chips 的 title（訊息）與 server quick_prompts 不一致`,
  );
  assert.deepEqual(
    ui.quickLabels,
    snapshot.quick_prompts.map((prompt: string) => quickPromptLabel(prompt)),
    `${label}: quick chips 標籤與 server quick_prompts 不一致`,
  );
  return ctx;
}

function assertQuery(url: string, expected: Record<string, string | null>, label: string): void {
  const params = new URL(url).searchParams;
  for (const [key, value] of Object.entries(expected)) {
    const actual = params.get(key);
    if (value === null) {
      assert.equal(actual, null, `${label}: query ${key} 應不存在，實際 ${String(actual)}`);
    } else {
      assert.equal(actual, value, `${label}: query ${key} 應為 ${value}，實際 ${String(actual)}`);
    }
  }
}

async function waitNoBusy(page: Page, timeout = 8000): Promise<void> {
  await page.waitForFunction(
    () => {
      const busyMsg = document.querySelector('#harnessRail .chat-messages .msg[aria-busy="true"]');
      const send = document.querySelector('#harnessRail button[aria-label="送出訊息"]');
      return !busyMsg && (!send || send.getAttribute("aria-busy") !== "true");
    },
    null,
    { timeout },
  );
}

async function waitAiText(page: Page, token: string, timeout = 8000): Promise<void> {
  await page.waitForFunction(
    (needle) => {
      const messages = Array.from(document.querySelectorAll("#harnessRail .chat-messages .msg.ai"));
      return messages.some((message) => (message.textContent ?? "").includes(needle));
    },
    token,
    { timeout },
  );
}

async function sendViaButton(page: Page, text: string): Promise<void> {
  await page.locator(SEL.textarea).fill(text);
  await page.locator(SEL.sendBtn).click();
}

async function sendViaKey(page: Page, text: string, combo: "Meta+Enter" | "Control+Enter"): Promise<void> {
  await page.locator(SEL.textarea).fill(text);
  await page.locator(SEL.textarea).press(combo);
}

async function clickQuick(page: Page, label: string): Promise<void> {
  const chip = page.locator(SEL.quick).filter({ hasText: label }).first();
  await chip.click();
}

async function selectVerifyStage(page: Page, stageId: string): Promise<void> {
  if (stageId === "S1B_PM_PRODUCT") {
    const btn = page.getByRole("button", { name: "S1B 產品定位" });
    if ((await btn.count()) === 0) {
      await page.locator('[data-verify-node="S1A_PM_MACRO"]').click();
      await btn.waitFor({ state: "visible", timeout: 8000 });
    }
    await btn.click();
    return;
  }
  await page.locator(`[data-verify-node="${stageId}"]`).click();
}

async function waitProposal(page: Page, kind: string, timeout = 8000) {
  const card = page.locator(`${SEL.proposal}[data-proposal-kind="${kind}"]`).last();
  await card.waitFor({ state: "visible", timeout });
  return card;
}

async function waitChatText(page: Page, needle: string, timeout = 8000): Promise<void> {
  await page.waitForFunction(
    (text) => {
      const area = document.querySelector("#harnessRail .chat-messages");
      return Boolean(area && (area.textContent ?? "").includes(text));
    },
    needle,
    { timeout },
  );
}

async function chatText(page: Page): Promise<string> {
  return await page.locator(SEL.chat).innerText();
}

async function chatUserTexts(page: Page): Promise<string[]> {
  return await page.locator(SEL.userMsg).allInnerTexts();
}

async function waitCardReady(page: Page, timeout = 12000): Promise<void> {
  await page.waitForSelector(SEL.card, { timeout });
}

async function selectContext(
  page: Page,
  opts: { tenant?: string; brand?: string; campaign?: string },
): Promise<void> {
  if (opts.tenant) {
    await page.locator(SEL.tenantSel).selectOption(opts.tenant);
    await page.waitForFunction(
      (tenant) => (document.querySelector('select[aria-label="選擇客戶"]') as HTMLSelectElement | null)?.value === tenant,
      opts.tenant,
    );
    if (opts.brand) {
      await waitFor(
        async () =>
          (await page.locator(`${SEL.brandSel} option`).evaluateAll((els) =>
            els.map((el) => (el as HTMLOptionElement).value),
          )).includes(opts.brand!),
        `品牌清單載入 ${opts.brand}`,
      );
    }
  }
  if (opts.brand) {
    await page.locator(SEL.brandSel).selectOption(opts.brand);
    await page.waitForFunction(
      (brand) => (document.querySelector('select[aria-label="選擇品牌"]') as HTMLSelectElement | null)?.value === brand,
      opts.brand,
    );
  }
  if (opts.campaign) {
    await waitFor(
      async () =>
        (await page.locator(`${SEL.campaignSel} option`).evaluateAll((els) =>
          els.map((el) => (el as HTMLOptionElement).value),
        )).includes(opts.campaign!),
      `專案清單載入 ${opts.campaign}`,
    );
    await page.locator(SEL.campaignSel).selectOption(opts.campaign);
    await page.waitForFunction(
      (camp) => (document.querySelector('select[aria-label="選擇專案"]') as HTMLSelectElement | null)?.value === camp,
      opts.campaign,
    );
  }
}

async function clickNav(page: Page, label: string): Promise<void> {
  await page.locator("nav.topnav").getByRole("link", { name: label, exact: true }).click();
}

async function checkNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const info = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    iw: window.innerWidth,
    bodySw: document.body.scrollWidth,
  }));
  assert.ok(
    info.sw <= info.iw + 1 && info.bodySw <= info.iw + 1,
    `${label}: 橫向溢出 ${JSON.stringify(info)}`,
  );
}

async function checkDesktopLayout(page: Page, label: string): Promise<void> {
  await checkNoHorizontalOverflow(page, label);
  const layout = await page.evaluate(() => {
    const rect = (selector: string) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const rail = document.querySelector("#harnessRail") as HTMLElement | null;
    const railStyle = rail ? getComputedStyle(rail) : null;
    const chat = document.querySelector("#harnessRail .chat-messages") as HTMLElement | null;
    const chatStyle = chat ? getComputedStyle(chat) : null;
    const card = document.querySelector("#harnessRail .harness-card") as HTMLElement | null;
    const cardStyle = card ? getComputedStyle(card) : null;
    const msg = document.querySelector("#harnessRail .chat-messages .msg") as HTMLElement | null;
    const msgStyle = msg ? getComputedStyle(msg) : null;
    return {
      left: rect(".left-rail"),
      center: rect(".center"),
      rail: rect("#harnessRail"),
      railPosition: railStyle?.position ?? "",
      railScrollWidth: rail?.scrollWidth ?? 0,
      railClientWidth: rail?.clientWidth ?? 0,
      chatOverflowY: chatStyle?.overflowY ?? "",
      chatClientHeight: chat?.clientHeight ?? 0,
      chatScrollHeight: chat?.scrollHeight ?? 0,
      cardOverflowY: cardStyle?.overflowY ?? "",
      msgFontSize: msgStyle?.fontSize ?? "",
      innerHeight: window.innerHeight,
      innerWidth: window.innerWidth,
    };
  });
  assert.ok(layout.left && layout.center && layout.rail, `${label}: 缺少三欄元素`);
  assert.ok(layout.left!.width > 40, `${label}: 左欄寬度異常 ${layout.left!.width}`);
  assert.ok(layout.center!.width > 200, `${label}: 中欄寬度異常 ${layout.center!.width}`);
  assert.ok(layout.rail!.width >= 260, `${label}: 右欄寬度過窄 ${layout.rail!.width}`);
  assert.ok(
    layout.center!.right <= layout.rail!.left + 1,
    `${label}: 右欄遮擋中欄（center.right=${layout.center!.right}, rail.left=${layout.rail!.left}）`,
  );
  assert.ok(
    layout.left!.right <= layout.center!.left + 1,
    `${label}: 左欄遮擋中欄`,
  );
  assert.ok(layout.railPosition !== "fixed", `${label}: 桌機右欄不應為 fixed（${layout.railPosition}）`);
  assert.ok(layout.rail!.right <= layout.innerWidth + 1, `${label}: 右欄超出視窗右緣`);
  assert.ok(layout.rail!.bottom <= layout.innerHeight + 1, `${label}: 右欄超出視窗下緣`);
  assert.ok(
    layout.railScrollWidth <= layout.railClientWidth + 2,
    `${label}: 右欄內部橫向溢出（${layout.railScrollWidth}/${layout.railClientWidth}）`,
  );
  assert.ok(
    ["auto", "scroll"].includes(layout.chatOverflowY),
    `${label}: 對話區不可捲（overflow-y=${layout.chatOverflowY}）`,
  );
  assert.ok(
    ["auto", "scroll"].includes(layout.cardOverflowY),
    `${label}: 範圍卡不可捲（overflow-y=${layout.cardOverflowY}）`,
  );
  assert.ok(parseFloat(layout.msgFontSize) >= 12, `${label}: 對話文字過小 ${layout.msgFontSize}`);
}

async function waitScopeSettled(
  page: Page,
  tracker: PageTracker,
  label: string,
  timeoutMs = 8000,
  expectedQuery?: Record<string, string | null>,
): Promise<any> {
  let lastError: unknown = null;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if (expectedQuery) {
        const latest = tracker.contextUrls.at(-1);
        assert.ok(latest, `${label}: 尚未捕捉到 context 請求`);
        assertQuery(latest, expectedQuery, label);
      }
      return await expectScopeMatchesContext(page, tracker, label, "");
    } catch (error) {
      lastError = error;
      await sleep(80);
    }
  }
  if (lastError instanceof Error) throw lastError;
  throw new Error(`${label}: 右側範圍卡在時限內未與 server context 對齊`);
}

function mapRows(rows: Record<string, string>, key: string): string {
  return rows[key] ?? "";
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  fs.rmSync(shotsDir, { recursive: true, force: true });
  ensureDir(shotsDir);

  const fixture = buildFixture();
  const deferred: DeferredState = { pending: new Map(), seen: [] };
  const { responder, calls: responderCalls } = createResponder(fixture.tenantsRoot, deferred);

  const configPath = path.join(fixture.tempRoot, "mkt.config.local.yaml");
  fs.writeFileSync(
    configPath,
    `# harness e2e 註解保留驗證\n${fs.readFileSync(path.join(repoRoot, "mkt.config.yaml"), "utf8")}`,
    "utf8",
  );
  const credentialsPath = path.join(fixture.tempRoot, ".credentials.yaml");
  const modelCatalogCachePath = path.join(fixture.tempRoot, ".model-catalog.cache.json");
  const providerModelFetcher = (async () => ({
    status: 200,
    ok: true,
    json: async () => ({
      data: [{ id: "deepseek-v4-flash" }, { id: "deepseek-e2e-extra", name: "DeepSeek E2E Extra" }],
    }),
  })) as unknown as typeof fetch;

  const handle = await startUiServer({
    tenantsRoot: fixture.tenantsRoot,
    registryDir: path.join(repoRoot, "registry"),
    port: 0,
    hostname: "127.0.0.1",
    serveSpa: true,
    spaDistDir: path.join(repoRoot, "ui", "web", "dist"),
    configPath,
    credentialsPath,
    modelCatalogCachePath,
    providerModelFetcher,
    providerCenterEnv: {},
    harnessResponder: responder,
  });

  const executablePath = findChromiumExecutable();
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
  });
  const contexts: BrowserContext[] = [];
  const trackerLabels = new Map<PageTracker, string>();

  const openPage = async (label: string, viewport = desktopViewport) => {
    const opened = await newPage(browser, viewport);
    contexts.push(opened.context);
    trackerLabels.set(opened.tracker, label);
    return opened;
  };

  const assertTrackerClean = (tracker: PageTracker) => {
    const label = trackerLabels.get(tracker) ?? "page";
    assert.equal(tracker.pageErrors.length, 0, `${label}: pageerror：${JSON.stringify(tracker.pageErrors)}`);
    assert.equal(
      tracker.consoleErrors.length,
      0,
      `${label}: console.error：${JSON.stringify(tracker.consoleErrors)}`,
    );
  };

  try {
    // ────────────────────────────────────────────────────────────────
    // 1. 路由 / scope 走訪（真實控制項、canonical stage、無前頁殘留）
    // ────────────────────────────────────────────────────────────────
    {
      const { page, tracker } = await openPage("nav-scope");

      // Home：workspace assistant（不得默默 strategist）
      await goto(page, `${handle.url}/`);
      await waitFor(async () => {
        const values = await page.locator(`${SEL.campaignSel} option`).evaluateAll((els) =>
          els.map((el) => (el as HTMLOptionElement).value),
        );
        return values.some((value) => value.length > 0);
      }, "Home campaign 清單載入");
      await waitScope(page, { header: "Home 總覽" }, 15000);
      const homeCtx = await waitScopeSettled(page, tracker, "Home 初始");
      assert.equal(homeCtx.scope.page, "home");
      assert.equal(homeCtx.snapshot.actor_type, "workspace");
      assert.equal(homeCtx.snapshot.role_name, "工作區助理");
      assert.equal(homeCtx.scope.advisoryOnly, true);
      const homeUi = await readScope(page);
      assert.ok(!homeUi.rows["身分"]?.includes("行銷企劃"), "Home 不應殘留 strategist");
      assert.ok(!homeUi.rows["身分"]?.includes("strategist"), "Home 不應殘留 strategist id");
      await checkDesktopLayout(page, "Home");
      await shot(page, "01-desktop-home");
      pass("nav: Home 顯示工作區助理（非 strategist）且三欄不溢出");

      // Team：切角色 + 模式切換（intel → collab 改變可用動作/quick chips）
      await clickNav(page, "Team");
      await waitScope(page, { header: "Team 角色" });
      await page.locator('.bot-item[data-bot-id="copywriter"]').click();
      await waitScope(page, { header: "Team 角色", identity: "文案設計" });
      const teamCopy = await waitScopeSettled(page, tracker, "Team copywriter");
      assert.equal(teamCopy.scope.page, "team");
      assert.equal(teamCopy.scope.roleId, "copywriter");
      assert.equal(teamCopy.scope.mode, "intel");
      assert.deepEqual(teamCopy.scope.allowedProposalKinds, []);
      assert.equal(teamCopy.scope.model.requested, "creative-copy");
      assert.ok(teamCopy.snapshot.active_skills.includes("copywriting"));
      const teamCopyUi = await readScope(page);
      assert.ok(teamCopyUi.rows["可用動作"]?.includes("唯讀"), "Team intel 應為唯讀");
      assert.deepEqual(teamCopyUi.quickTitles, ["目前的邊界與建議？"]);

      await page
        .locator("#harnessRail .right-tab")
        .filter({ hasText: "協作修訂／建技能" })
        .click();
      await page.waitForFunction(
        () => document.querySelector("#harnessRail .quick-chip")?.getAttribute("title") === "建立角色技能",
        null,
        { timeout: 8000 },
      );
      const teamCollab = await waitScopeSettled(page, tracker, "Team copywriter collab");
      assert.equal(teamCollab.scope.mode, "collab");
      assert.deepEqual(teamCollab.scope.allowedProposalKinds, ["install_skill"]);
      const teamCollabUi = await readScope(page);
      assert.ok(teamCollabUi.rows["可用動作"]?.includes("安裝租戶角色技能"));
      assert.deepEqual(teamCollabUi.quickTitles, ["建立角色技能"]);

      await page.locator('.bot-item[data-bot-id="art-director"]').click();
      await waitScope(page, { header: "Team 角色", identity: "美術設計" });
      const teamArt = await waitScopeSettled(page, tracker, "Team art-director collab");
      assert.equal(teamArt.scope.roleId, "art-director");
      assert.equal(teamArt.scope.model.requested, "balanced");
      assert.deepEqual(teamArt.snapshot.active_skills, ["image"]);
      assert.deepEqual(teamArt.scope.allowedProposalKinds, ["install_skill"]);
      await checkDesktopLayout(page, "Team");
      await shot(page, "02-desktop-team-rail");
      pass("nav: Team 切角色/切模式更新角色、模型請求、skills、actions、quick chips");

      // 前頁角色殘留：Team 選 strategist → 點 TopBar Verify → 應為 S3 maker copywriter
      await page.locator('.bot-item[data-bot-id="strategist"]').click();
      await waitScope(page, { header: "Team 角色", identity: "行銷企劃" });
      await waitScopeSettled(page, tracker, "Team strategist collab");
      await clickNav(page, "Verify");
      await waitScope(page, { header: "Verify 關卡" });
      const verifyResidue = await waitScopeSettled(page, tracker, "Verify 無 strategist 殘留");
      assert.equal(verifyResidue.scope.page, "verify");
      assert.equal(verifyResidue.scope.roleId, "copywriter");
      assert.equal(verifyResidue.scope.stageId, "S3_COPY");
      const verifyResidueUi = await readScope(page);
      assert.ok(!verifyResidueUi.rows["身分"]?.includes("行銷企劃"));
      assert.ok(!verifyResidueUi.rows["身分"]?.includes("strategist"));
      pass("nav: Team 選 strategist 後進 Verify 不殘留前頁角色");

      // Target：非 pm-macro honest boundary（唯讀、無提案）→ 切回市場總監
      await clickNav(page, "Target");
      await waitScope(page, { header: "Target 標的" });
      await page.waitForSelector("text=不負責建立 Target 標的");
      assert.equal(await page.getByRole("button", { name: /儲存父層標的/ }).count(), 0);
      const targetBoundary = await waitScopeSettled(page, tracker, "Target 非 pm-macro");
      assert.equal(targetBoundary.scope.page, "target");
      assert.equal(targetBoundary.scope.roleId, "strategist");
      assert.equal(targetBoundary.scope.stageId, null);
      assert.deepEqual(targetBoundary.scope.allowedProposalKinds, []);
      assert.equal(targetBoundary.scope.advisoryOnly, true);
      await sendViaButton(page, "競品動向與市場缺口情報");
      await waitAiText(page, "降級");
      await waitNoBusy(page);
      assert.equal(await page.locator(SEL.proposal).count(), 0, "非 pm-macro 不應產生可套用提案卡");
      await shot(page, "04-desktop-target-non-pm");
      pass("nav: Target 非 pm-macro 顯示邊界、唯讀、無提案卡");

      await page.getByRole("button", { name: /切回市場總監/ }).click();
      await waitScope(page, { header: "Target 標的", identity: "市場總監" });
      const targetMacro = await waitScopeSettled(page, tracker, "Target pm-macro");
      assert.equal(targetMacro.scope.roleId, "pm-macro");
      assert.ok(targetMacro.scope.stageId, "Target pm-macro 應解析 canonical S1A stage");
      assert.deepEqual(targetMacro.scope.allowedProposalKinds, ["backfill_market_gap"]);
      const targetMacroUi = await readScope(page);
      assert.ok(targetMacroUi.rows["可用動作"]?.includes("回填市場缺口"));
      assert.deepEqual(targetMacroUi.quickTitles, ["競品動向與市場缺口情報", "觀察到競品降價 displacement"]);
      await checkDesktopLayout(page, "Target");
      await shot(page, "03-desktop-target-pm-macro");
      pass("nav: Target pm-macro 恢復 S1A 能力與 quick chips");

      // Workflow：選 stage（advisory-only，不能套用）
      await clickNav(page, "Workflow");
      await waitScope(page, { header: "Workflow 流程" });
      await page.waitForSelector('[data-node-id="S2_STRATEGY"]');
      const workflowS3 = await waitScopeSettled(page, tracker, "Workflow S3");
      assert.equal(workflowS3.scope.page, "workflow");
      assert.equal(workflowS3.scope.stageId, "S3_COPY");
      assert.equal(workflowS3.scope.roleId, null);
      assert.equal(workflowS3.scope.advisoryOnly, true);
      assert.deepEqual(workflowS3.scope.allowedProposalKinds, []);
      assert.equal(workflowS3.scope.model.resolved, "creative-copy");

      await page.locator('[data-node-id="S2_STRATEGY"]').click();
      await waitScope(page, { header: "Workflow 流程 · S2_STRATEGY" });
      const workflowS2 = await waitScopeSettled(page, tracker, "Workflow S2");
      assert.equal(workflowS2.scope.stageId, "S2_STRATEGY");
      assert.equal(workflowS2.scope.advisoryOnly, true);
      assert.equal(workflowS2.scope.model.resolved, "reasoning-high");
      assert.deepEqual(workflowS2.scope.allowedProposalKinds, []);

      await page.locator('[data-node-id="S4_CREATIVE"]').click();
      await waitScope(page, { header: "Workflow 流程 · S4_CREATIVE" });
      const workflowS4 = await waitScopeSettled(page, tracker, "Workflow S4");
      assert.equal(workflowS4.scope.stageId, "S4_CREATIVE");
      assert.equal(workflowS4.scope.advisoryOnly, true);
      assert.equal(workflowS4.scope.model.resolved, "creative-copy");
      await checkDesktopLayout(page, "Workflow");
      await shot(page, "05-desktop-workflow-s4");
      pass("nav: Workflow 選 stage 更新 stage/model 且維持 advisory-only");

      // Verify：S4 → S3 → S1A → checker 原子切換 → S3 → S7
      await clickNav(page, "Verify");
      await waitScope(page, { header: "Verify 關卡" });
      await waitScopeSettled(page, tracker, "Verify 初次載入");
      await page.locator('[data-verify-node="S4_CREATIVE"]').click();
      await waitScope(page, { header: "Verify 關卡 · S4_CREATIVE", identity: "美術設計" });
      const verifyS4 = await waitScopeSettled(page, tracker, "Verify S4");
      assert.equal(verifyS4.scope.stageId, "S4_CREATIVE");
      assert.equal(verifyS4.scope.roleId, "art-director");
      assert.equal(verifyS4.scope.advisoryOnly, true);
      assert.deepEqual(verifyS4.scope.allowedProposalKinds, []);
      assert.deepEqual(verifyS4.snapshot.active_skills, ["image"]);
      await shot(page, "07-desktop-verify-s4");

      await page.locator('[data-verify-node="S3_COPY"]').click();
      await waitScope(page, { header: "Verify 關卡 · S3_COPY", identity: "文案設計" });
      const verifyS3 = await waitScopeSettled(page, tracker, "Verify S3");
      assert.equal(verifyS3.scope.stageId, "S3_COPY");
      assert.equal(verifyS3.scope.roleId, "copywriter");
      assert.deepEqual(verifyS3.scope.allowedProposalKinds, ["update_s4_copy"]);
      assert.equal(verifyS3.scope.model.resolved, "creative-copy");
      assert.equal(verifyS3.scope.model.source, "stage");
      const verifyS3Ui = await readScope(page);
      assert.deepEqual(verifyS3Ui.quickTitles, ["改寫文案："]);
      await checkDesktopLayout(page, "Verify S3");
      await shot(page, "06-desktop-verify-s3");

      await page.locator('[data-verify-node="S1A_PM_MACRO"]').click();
      await waitScope(page, { header: "Verify 關卡 · S1A_PM_MACRO", identity: "市場總監" });
      const verifyS1A = await waitScopeSettled(page, tracker, "Verify S1A");
      assert.equal(verifyS1A.scope.roleId, "pm-macro");
      assert.deepEqual(verifyS1A.scope.allowedProposalKinds, ["backfill_market_gap"]);
      assert.ok(verifyS1A.snapshot.active_skills.includes("competitor-profiling"));

      // checker 原子切換：點角色 → 指定合法 stage + roleIntent、唯讀；點 stage → 清 override 回 maker
      await page.locator('.bot-item[data-bot-id="reviewers/copy-auditor"]').click();
      await waitScope(page, { header: "Verify 關卡 · S3_COPY", identity: "文案審查官" });
      const verifyChecker = await waitScopeSettled(page, tracker, "Verify checker copy-auditor");
      assert.equal(verifyChecker.scope.roleId, "reviewers/copy-auditor");
      assert.equal(verifyChecker.scope.stageId, "S3_COPY");
      assert.equal(verifyChecker.scope.advisoryOnly, true);
      assert.deepEqual(verifyChecker.scope.allowedProposalKinds, []);
      await page.locator('[data-verify-node="S3_COPY"]').click();
      await waitScope(page, { header: "Verify 關卡 · S3_COPY", identity: "文案設計" });
      const verifyBackMaker = await waitScopeSettled(page, tracker, "Verify 回 maker");
      assert.equal(verifyBackMaker.scope.roleId, "copywriter");
      assert.deepEqual(verifyBackMaker.scope.allowedProposalKinds, ["update_s4_copy"]);
      pass("nav: Verify S3/S4/S1A 與 checker 原子切換正確更新 scope");

      await page.locator('[data-verify-node="S7"]').click();
      await waitScope(page, { header: "Verify 關卡 · S7", identity: "虛擬執行器" });
      const verifyS7 = await waitScopeSettled(page, tracker, "Verify S7");
      assert.equal(verifyS7.scope.stageId, "S7");
      assert.equal(verifyS7.scope.actorType, "virtual");
      assert.equal(verifyS7.scope.roleId, null);
      assert.equal(verifyS7.scope.advisoryOnly, true);
      assert.deepEqual(verifyS7.scope.allowedProposalKinds, []);
      assert.ok(verifyS7.snapshot.role_name.includes("虛擬"));
      assert.equal(verifyS7.snapshot.model.resolved, "reasoning-high");
      await shot(page, "08-desktop-verify-s7");
      pass("nav: Verify S7 顯示 virtual actor、advisory-only");

      // Assets（唯讀）
      await clickNav(page, "Assets");
      await waitScope(page, { header: "Assets 素材" });
      const assetsCtx = await waitScopeSettled(page, tracker, "Assets");
      assert.equal(assetsCtx.scope.page, "assets");
      assert.equal(assetsCtx.scope.roleId, null);
      assert.equal(assetsCtx.scope.advisoryOnly, true);
      assert.deepEqual(assetsCtx.scope.allowedProposalKinds, []);
      assert.ok(assetsCtx.snapshot.role_name.includes("唯讀"));
      await checkDesktopLayout(page, "Assets");
      await shot(page, "12-desktop-assets");

      // Setup（系統設定助理，無 tenant/brand 也可載入）
      await page.locator('button[aria-label="系統設定與備份"]').click();
      await waitScope(page, { header: "Setup 設定" }, 15000);
      const setupCtx = await waitScopeSettled(page, tracker, "Setup");
      assert.equal(setupCtx.scope.page, "setup");
      assert.equal(setupCtx.scope.tenant, "");
      assert.equal(setupCtx.scope.advisoryOnly, true);
      assert.equal(setupCtx.snapshot.role_name, "系統設定助理");
      assert.deepEqual(setupCtx.scope.allowedProposalKinds, []);
      await checkDesktopLayout(page, "Setup");
      await shot(page, "13-desktop-setup");
      pass("nav: Assets/Setup 唯讀且正確 scope");

      // route aliases
      const aliasCases: Array<[string, string, string]> = [
        ["/roles", "Team 角色", "team"],
        ["/skills", "Team 角色", "team"],
        ["/launch", "Target 標的", "target"],
        ["/workflows", "Workflow 流程", "workflow"],
      ];
      for (const [aliasPath, headerLabel, pageKey] of aliasCases) {
        await goto(page, `${handle.url}${aliasPath}`);
        await waitScope(page, { header: headerLabel }, 15000);
        const aliasCtx = await waitScopeSettled(page, tracker, `alias ${aliasPath}`);
        assert.equal(aliasCtx.scope.page, pageKey, `alias ${aliasPath} page key 應為 ${pageKey}`);
        pass(`nav: route alias ${aliasPath} → ${pageKey}`);
      }

      // 有效 /campaigns/:tenant/:brand/:campId
      await goto(page, `${handle.url}/campaigns/demo-tenant/nordic-roast/camp-apply`);
      await waitScope(page, { header: "專案關卡" }, 15000);
      await waitScope(page, { header: "專案關卡 · S1B_PM_PRODUCT", identity: "產品經理" }, 15000);
      const campaignRouteCtx = await waitScopeSettled(page, tracker, "campaigns route 有效");
      assert.equal(campaignRouteCtx.scope.page, "campaign");
      assert.equal(campaignRouteCtx.scope.campaignId, "camp-apply");
      assert.equal(campaignRouteCtx.scope.stageId, "S1B_PM_PRODUCT");
      assert.equal(campaignRouteCtx.scope.roleId, "pm-product");
      assert.deepEqual(campaignRouteCtx.scope.allowedProposalKinds, [
        "backfill_pain_stakes",
        "backfill_objection",
      ]);
      assert.equal(await page.locator(SEL.tenantSel).inputValue(), "demo-tenant");
      assert.equal(await page.locator(SEL.brandSel).inputValue(), "nordic-roast");
      assert.equal(await page.locator(SEL.campaignSel).inputValue(), "camp-apply");
      pass("nav: /campaigns 有效路由同步 tenant/brand/campaign 與 Verify scope");

      // 未知 campaign → blocked 卡片（不發 context）
      const beforeUnknown = tracker.contextUrls.length;
      await goto(page, `${handle.url}/campaigns/demo-tenant/nordic-roast/ghost-camp`);
      await page.waitForSelector(SEL.cardBlocked, { timeout: 12000 });
      const blockedText = await page.locator(SEL.cardBlocked).innerText();
      assert.ok(blockedText.includes("找不到專案「ghost-camp」"), `未知 campaign 訊息不符：${blockedText}`);
      assert.equal(await page.locator(SEL.cardBlocked).getAttribute("role"), "status");
      await sleep(150);
      const unknownContexts = tracker.contextUrls
        .slice(beforeUnknown)
        .filter((url) => url.includes("ghost-camp"));
      assert.equal(unknownContexts.length, 0, "未知 campaign 不應送 context 請求");
      await shot(page, "15-desktop-blocked-unknown-campaign");
      pass("nav: 未知 campaign 顯示 blocked 卡片且不送 context");

      assertTrackerClean(tracker);
      await contexts[contexts.length - 1]!.close();
    }

    // ────────────────────────────────────────────────────────────────
    // 2. 真人操作、對話隔離、鍵盤、busy/retry、loading/error
    // ────────────────────────────────────────────────────────────────
    {
      const { context, page, tracker } = await openPage("chat-ux");
      await goto(page, `${handle.url}/team`);
      await selectContext(page, { tenant: "demo-tenant", brand: "nordic-roast", campaign: "camp-e2e" });
      await waitScope(page, { header: "Team 角色" });
      await page.locator('.bot-item[data-bot-id="copywriter"]').click();
      await waitScope(page, { header: "Team 角色", identity: "文案設計" });
      const teamCtx = await waitScopeSettled(page, tracker, "chat Team copywriter");
      const teamGreeting = await page.locator(SEL.aiMsg).first().innerText();
      assert.ok(
        teamGreeting.includes("文案設計") && teamGreeting.includes("唯讀工作範圍"),
        `Team intel 空狀態招呼語不符：${teamGreeting}`,
      );

      // 送出按鈕（真實輸入 + click）
      await sendViaButton(page, "TEAM_SCOPE_ONLY_訊息");
      await waitAiText(page, "E2E 回覆已收到：TEAM_SCOPE_ONLY_訊息");
      await waitNoBusy(page);
      const teamReq = tracker.chatRequests.at(-1)!;
      assert.equal(teamReq.page, "/team");
      assert.equal(teamReq.roleIntent, "copywriter");
      assert.equal(teamReq.mode, "intel");
      assert.equal(teamReq.sourceScope?.scopeKey, teamCtx.scope.scopeKey);
      assert.equal(teamReq.contextKey, teamCtx.contextKey);
      assert.equal(teamReq.sourceScope?.page, "team");
      assert.equal(teamReq.sourceScope?.roleId, "copywriter");
      pass("chat: Team 送出訊息且 request 與 server context 一致");

      // Team 送訊息 → Verify 不顯示 → 回 Team 仍保留
      await clickNav(page, "Verify");
      await waitScope(page, { header: "Verify 關卡" });
      await waitScope(page, { header: "Verify 關卡 · S3_COPY", identity: "文案設計" });
      await waitScopeSettled(page, tracker, "chat Verify S3");
      assert.ok(!(await chatText(page)).includes("TEAM_SCOPE_ONLY_訊息"), "Verify 不得顯示 Team 訊息");
      assert.equal(await page.locator(SEL.userMsg).count(), 0);

      // 鍵盤 Cmd+Enter
      await sendViaKey(page, "VERIFY_S3_ONLY_訊息", "Meta+Enter");
      await waitAiText(page, "E2E 回覆已收到：VERIFY_S3_ONLY_訊息");
      await waitNoBusy(page);
      await clickNav(page, "Team");
      await waitScope(page, { header: "Team 角色", identity: "文案設計" });
      await waitScopeSettled(page, tracker, "chat Team 回來");
      await waitChatText(page, "TEAM_SCOPE_ONLY_訊息");
      assert.ok(!(await chatText(page)).includes("VERIFY_S3_ONLY_訊息"), "Team 不得顯示 Verify 訊息");
      pass("chat: Team/Verify 對話 scope 隔離且回 Team 保留");

      // 模式分桶（intel vs collab）
      await page.locator("#harnessRail .right-tab").filter({ hasText: "協作修訂／建技能" }).click();
      await page.waitForFunction(
        () => document.querySelector("#harnessRail .quick-chip")?.getAttribute("title") === "建立角色技能",
        null,
        { timeout: 8000 },
      );
      await waitScopeSettled(page, tracker, "chat Team collab 模式");
      assert.equal(await page.locator(SEL.userMsg).count(), 0, "collab 模式應為獨立對話桶");
      assert.ok(!(await chatText(page)).includes("TEAM_SCOPE_ONLY_訊息"));
      await page.locator("#harnessRail .right-tab").filter({ hasText: "情報消化回填" }).click();
      await waitChatText(page, "TEAM_SCOPE_ONLY_訊息");
      await waitScopeSettled(page, tracker, "chat Team intel 模式");
      pass("chat: mode 切換不串對話");

      // 清空只清當前 scope
      await page.locator(SEL.clearBtn).click();
      await waitFor(async () => (await page.locator(SEL.userMsg).count()) === 0, "Team 對話已清空");
      assert.ok(!(await chatText(page)).includes("TEAM_SCOPE_ONLY_訊息"));
      await clickNav(page, "Verify");
      await waitScope(page, { header: "Verify 關卡 · S3_COPY" });
      await waitScopeSettled(page, tracker, "chat Verify 清空後");
      await waitChatText(page, "VERIFY_S3_ONLY_訊息");
      await page.locator(SEL.clearBtn).click();
      await waitFor(async () => (await page.locator(SEL.userMsg).count()) === 0, "Verify 對話已清空");
      await clickNav(page, "Team");
      await waitScope(page, { header: "Team 角色" });
      await waitScopeSettled(page, tracker, "chat Team 清空後");
      assert.equal(await page.locator(SEL.userMsg).count(), 0);
      pass("chat: 清空只清當前 scope");

      // 鍵盤操作 / 空白不送 / Ctrl+Enter / 送出按鈕
      await clickNav(page, "Assets");
      await waitScope(page, { header: "Assets 素材" });
      await waitScopeSettled(page, tracker, "chat Assets 空狀態");
      assert.equal(await page.locator(SEL.sendBtn).isDisabled(), true, "空輸入時送出按鈕應 disabled");
      await page.locator(SEL.textarea).fill("   ");
      assert.equal(await page.locator(SEL.sendBtn).isDisabled(), true, "空白輸入時送出按鈕應 disabled");
      const requestsBeforeBlank = tracker.chatRequests.length;
      await page.locator(SEL.textarea).press("Meta+Enter");
      await sleep(200);
      assert.equal(tracker.chatRequests.length, requestsBeforeBlank, "空白輸入不得送出");
      assert.equal(await page.locator(SEL.userMsg).count(), 0);

      // 焦點可見性與 Tab 操作（rail 內）
      await page.locator('#harnessRail button[aria-label="收合 AI 工作區"]').focus();
      await page.keyboard.press("Tab");
      const focusInfo = await page.evaluate(() => {
        const active = document.activeElement as HTMLElement | null;
        const style = active ? getComputedStyle(active) : null;
        return {
          tag: active?.tagName ?? "",
          aria: active?.getAttribute("aria-label") ?? "",
          text: (active?.textContent ?? "").trim().slice(0, 40),
          outlineStyle: style?.outlineStyle ?? "",
          outlineWidth: style?.outlineWidth ?? "",
          insideRail: Boolean(active?.closest("#harnessRail")),
        };
      });
      assert.equal(focusInfo.insideRail, true, "Tab 焦點應留在 rail 內");
      assert.ok(
        focusInfo.outlineStyle !== "none" || parseFloat(focusInfo.outlineWidth) > 0,
        "鍵盤 focus 應有可見 outline",
      );
      pass("ui: 鍵盤 Tab 可操作且有可見 focus 樣式");

      await page.locator(SEL.textarea).fill("");
      await page.locator(SEL.textarea).focus();
      await page.keyboard.type("鍵盤輸入訊息 A");
      assert.equal(await page.locator(SEL.textarea).inputValue(), "鍵盤輸入訊息 A");
      await page.locator(SEL.sendBtn).click();
      await waitAiText(page, "E2E 回覆已收到：鍵盤輸入訊息 A");
      await waitNoBusy(page);
      assert.equal(await page.locator(SEL.textarea).inputValue(), "", "送出成功後應清空輸入");

      await sendViaKey(page, "快捷鍵訊息 B", "Meta+Enter");
      await waitAiText(page, "E2E 回覆已收到：快捷鍵訊息 B");
      await waitNoBusy(page);
      await sendViaKey(page, "控制鍵訊息 C", "Control+Enter");
      await waitAiText(page, "E2E 回覆已收到：控制鍵訊息 C");
      await waitNoBusy(page);
      const sentUserTexts = await chatUserTexts(page);
      assert.equal(sentUserTexts.filter((text) => text.includes("鍵盤輸入訊息 A")).length, 1);
      assert.equal(sentUserTexts.filter((text) => text.includes("快捷鍵訊息 B")).length, 1);
      assert.equal(sentUserTexts.filter((text) => text.includes("控制鍵訊息 C")).length, 1);
      pass("ui: 鍵盤輸入、送出按鈕、Cmd/Ctrl+Enter 皆可送出且不重複");

      // busy / disabled（deferred responder）
      await sendViaButton(page, "DEFER:busy1 BUSY_TEST");
      await waitFor(() => deferred.seen.includes("busy1"), "deferred busy1 已抵達 responder", 6000);
      assert.equal(await page.locator(SEL.sendBtn).isDisabled(), true, "busy 時送出按鈕應 disabled");
      assert.equal(await page.locator(SEL.sendBtn).getAttribute("aria-busy"), "true");
      await page.waitForSelector('#harnessRail .chat-messages .msg.ai[aria-busy="true"]');
      const quickDisabled = await page.locator(SEL.quick).first().isDisabled();
      assert.equal(quickDisabled, true, "busy 時 quick chip 應 disabled");
      const beforeBusySecond = tracker.chatRequests.length;
      await page.locator(SEL.textarea).fill("BUSY_NO_SECOND");
      await page.locator(SEL.textarea).press("Meta+Enter");
      await sleep(180);
      assert.equal(tracker.chatRequests.length, beforeBusySecond, "busy 期間不得再送訊息");
      deferred.pending.get("busy1")?.({ reply: "忙碌測試回覆 OK" });
      deferred.pending.delete("busy1");
      await waitAiText(page, "忙碌測試回覆 OK");
      await waitNoBusy(page);
      assert.ok(!(await chatText(page)).includes("BUSY_NO_SECOND"));
      await page.locator(SEL.textarea).fill("");
      pass("chat: busy 狀態 disabled 且不會重複送出");

      // 失敗重試：不重複 user message、history 不重複
      let failOnce = true;
      const abortHandler = async (route: any) => {
        if (failOnce) {
          failOnce = false;
          await route.abort("failed");
          return;
        }
        await route.continue();
      };
      await page.route("**/api/harness/v2/chat", abortHandler);
      await sendViaButton(page, "RETRY_ME_訊息");
      await waitChatText(page, "無法取得回覆");
      const retryBtn = page.locator("#harnessRail .chat-messages button").filter({ hasText: "重試" });
      await retryBtn.waitFor({ state: "visible", timeout: 5000 });
      assert.equal(
        (await chatUserTexts(page)).filter((text) => text.includes("RETRY_ME_訊息")).length,
        1,
        "失敗時 user message 只應出現一次",
      );
      await page.unroute("**/api/harness/v2/chat", abortHandler);
      await retryBtn.click();
      await waitAiText(page, "E2E 回覆已收到：RETRY_ME_訊息");
      await waitNoBusy(page);
      assert.equal(
        (await chatUserTexts(page)).filter((text) => text.includes("RETRY_ME_訊息")).length,
        1,
        "重試成功後 user message 仍只一次",
      );
      assert.ok(!(await chatText(page)).includes("無法取得回覆"), "重試成功後錯誤訊息應移除");
      const retryReq = tracker.chatRequests.at(-1)!;
      assert.equal(retryReq.message, "RETRY_ME_訊息");
      assert.ok(
        !(retryReq.history ?? []).some((item: any) => String(item?.content ?? "").includes("RETRY_ME_訊息")),
        "重試 history 不得重複同一 user message",
      );
      dropExpectedNetworkConsoleErrors(tracker, "chat 失敗重試");
      pass("chat: 失敗顯示重試、重試不重複 user message 且 history 去重");

      // 長 unicode / 無空格長字串不破版
      const longText =
        "長字測試🚀".repeat(30) + "SupercalifragilisticExpialidocious".repeat(6) + "ＡＢＣ".repeat(24);
      await sendViaButton(page, longText);
      await waitAiText(page, "E2E 回覆已收到");
      await waitNoBusy(page);
      const fit = await page.evaluate(() => {
        const rail = document.querySelector("#harnessRail") as HTMLElement;
        const area = document.querySelector("#harnessRail .chat-messages") as HTMLElement;
        const railRect = rail.getBoundingClientRect();
        const messages = Array.from(document.querySelectorAll("#harnessRail .chat-messages .msg")) as HTMLElement[];
        const bad = messages.filter((el) => {
          const rect = el.getBoundingClientRect();
          return rect.right > railRect.right + 2 || rect.left < railRect.left - 2;
        });
        return {
          bad: bad.length,
          areaOverflow: area.scrollWidth - area.clientWidth,
          railOverflow: rail.scrollWidth - rail.clientWidth,
        };
      });
      assert.equal(fit.bad, 0, "長文字氣泡超出 rail 邊界");
      assert.ok(fit.areaOverflow <= 2, `對話區橫向溢出 ${fit.areaOverflow}`);
      assert.ok(fit.railOverflow <= 2, `rail 橫向溢出 ${fit.railOverflow}`);
      await checkDesktopLayout(page, "長文字");
      await shot(page, "17-desktop-long-text");
      pass("ui: 長 unicode/長字串不破版");

      assertTrackerClean(tracker);
      await context.close();
    }

    // ── context loading skeleton 與 error/重試（注入延遲/500）─────────
    {
      const { context, page, tracker } = await openPage("ui-states");
      let releaseHold: (() => void) | null = null;
      const hold = new Promise<void>((resolve) => {
        releaseHold = resolve;
      });
      let held = false;
      await page.route("**/api/harness/v2/context*", async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get("page") === "/assets") {
          held = true;
          await hold;
          try {
            await route.continue();
          } catch {
            // 舊請求可能已被 AbortController 取消
          }
          return;
        }
        await route.continue();
      });
      await goto(page, `${handle.url}/assets`);
      await waitFor(() => held, "Assets context 請求被攔住", 10000);
      await page.waitForSelector(SEL.cardLoading, { timeout: 5000 });
      assert.equal(await page.locator(SEL.cardLoading).getAttribute("aria-busy"), "true");
      assert.ok((await page.locator(SEL.cardLoading).innerText()).includes("Assets 素材"));
      await page.waitForSelector(SEL.cardLoading + " .harness-skeleton");
      await checkDesktopLayout(page, "loading 狀態");
      await shot(page, "14-desktop-loading");
      releaseHold?.();
      await waitScope(page, { header: "Assets 素材" });
      await waitScopeSettled(page, tracker, "loading 釋放後");
      await page.unroute("**/api/harness/v2/context*");

      // error + 重試
      let failContextOnce = true;
      const errorHandler = async (route: any) => {
        if (failContextOnce) {
          failContextOnce = false;
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ ok: false, error: "E2E 注入的 context 失敗" }),
          });
          return;
        }
        await route.continue();
      };
      await page.route("**/api/harness/v2/context*", errorHandler);
      await goto(page, `${handle.url}/setup`);
      await page.waitForSelector(SEL.cardError, { timeout: 15000 });
      const errorCardText = await page.locator(SEL.cardError).innerText();
      assert.ok(errorCardText.includes("E2E 注入的 context 失敗"), `error 卡片文字不符：${errorCardText}`);
      assert.equal(await page.locator(SEL.cardError).getAttribute("role"), "alert");
      await shot(page, "16-desktop-error-retry");
      await page.unroute("**/api/harness/v2/context*", errorHandler);
      await page.getByRole("button", { name: "重試載入工作範圍" }).click();
      await waitScope(page, { header: "Setup 設定" }, 15000);
      await waitScopeSettled(page, tracker, "context error 重試後");
      dropExpectedNetworkConsoleErrors(tracker, "context 500 注入");
      assertTrackerClean(tracker);
      pass("ui: loading skeleton 與 context error/重試狀態");
      await context.close();
    }

    // ────────────────────────────────────────────────────────────────
    // 3. 提案與 apply：Team install_skill（無 campaign）、Target 市場缺口、
    //    Verify S1B 抗拒點、S3 copy diff / Gate 1A 422 / stale context
    // ────────────────────────────────────────────────────────────────
    {
      const { context, page, tracker } = await openPage("empty-brand-skill");
      await goto(page, `${handle.url}/team`);
      await selectContext(page, { tenant: "demo-tenant", brand: "empty-brand" });
      await waitScope(page, { header: "Team 角色" });
      await page.locator('.bot-item[data-bot-id="copywriter"]').click();
      await waitScope(page, { header: "Team 角色", identity: "文案設計" });
      await page.locator("#harnessRail .right-tab").filter({ hasText: "協作修訂／建技能" }).click();
      await page.waitForFunction(
        () => document.querySelector("#harnessRail .quick-chip")?.getAttribute("title") === "建立角色技能",
        null,
        { timeout: 8000 },
      );
      const skillCtx = await waitScopeSettled(page, tracker, "無 campaign Team install_skill", 8000, { brand: "empty-brand", page: "/team", roleIntent: "copywriter", mode: "collab" });
      assert.equal(skillCtx.scope.page, "team");
      assert.equal(skillCtx.scope.campaignId, null);
      assert.equal(skillCtx.scope.mode, "collab");
      assert.deepEqual(skillCtx.scope.allowedProposalKinds, ["install_skill"]);
      const skillCtxUrl = tracker.contextUrls.at(-1)!;
      assertQuery(skillCtxUrl, { page: "/team", roleIntent: "copywriter", mode: "collab", campaignId: null }, "team 無 campaign context");

      await clickQuick(page, "建立角色技能");
      const skillCard = await waitProposal(page, "install_skill");
      const skillCardText = await skillCard.innerText();
      assert.ok(
        skillCardText.includes(
          "tenant=demo-tenant / role=copywriter / slug=e2e-reject-notify → overrides/skills/e2e-reject-notify/SKILL.md",
        ),
        `install_skill 精確目標不符：${skillCardText.slice(0, 300)}`,
      );
      assert.equal(await skillCard.locator(".proposal-toggle").getAttribute("aria-expanded"), "true");
      const skillDetail = skillCard.locator(".proposal-detail");
      assert.equal(await skillDetail.isVisible(), true);
      const skillDetailText = await skillDetail.innerText();
      assert.ok(skillDetailText.includes("寫入路徑：overrides/skills/e2e-reject-notify/SKILL.md"));
      assert.ok(skillDetailText.includes("# E2E 退件通知技能"));
      assert.ok(skillDetailText.includes("name: e2e-reject-notify"));
      await shot(page, "09-desktop-skill-proposal");

      const skillApplyResp = page.waitForResponse(
        (res) => res.url().includes("/api/harness/v2/apply") && res.request().method() === "POST",
      );
      await skillCard.getByRole("button", { name: /套用提案/ }).click();
      const skillApplyRes = await skillApplyResp;
      const skillApplyJson = (await skillApplyRes.json()) as any;
      assert.equal(skillApplyRes.status(), 200, `install_skill apply 失敗：${JSON.stringify(skillApplyJson)}`);
      assert.equal(skillApplyJson.applied, true);
      assert.equal(skillApplyJson.kind, "install_skill");
      assert.equal(skillApplyJson.result.mounted_role, "copywriter");
      assert.ok(String(skillApplyJson.result.role_profile).includes("profile.override.yaml"));
      await waitFor(async () => (await skillCard.innerText()).includes("已套用"), "skill UI 顯示已套用");

      const tenantDir = path.join(fixture.tenantsRoot, "demo-tenant");
      const skillFile = path.join(tenantDir, "overrides", "skills", "e2e-reject-notify", "SKILL.md");
      assert.ok(fs.existsSync(skillFile), "install_skill 未寫入暫存租戶 overrides/skills");
      const skillFileText = fs.readFileSync(skillFile, "utf8");
      assert.ok(skillFileText.includes("name: e2e-reject-notify"));
      assert.ok(skillFileText.includes("# E2E 退件通知技能"));
      const roleOverride = path.join(tenantDir, "overrides", "roles", "copywriter", "profile.override.yaml");
      assert.ok(fs.existsSync(roleOverride), "install_skill 未掛載至角色 override");
      assert.ok(fs.readFileSync(roleOverride, "utf8").includes("e2e-reject-notify"));
      const roleDetailRes = await fetch(
        `${handle.url}/api/roles/detail?ref=copywriter&tenant=demo-tenant`,
      );
      assert.equal(roleDetailRes.status, 200);
      const roleDetailJson = (await roleDetailRes.json()) as any;
      assert.ok((roleDetailJson.role?.skills ?? []).includes("e2e-reject-notify"), "角色 detail 未包含新技能");
      const composed = composeSkills({
        tenantDir,
        registryDir: path.join(repoRoot, "registry"),
        homeSkillsDir: path.join(repoRoot, "tests", "fixtures", "skills"),
        names: ["e2e-reject-notify"],
        allowNonWhitelist: true,
      });
      assert.equal(composed.skills.length, 1, "effective composeSkills 未讀到租戶技能");
      assert.equal(composed.skills[0]!.source, "tenant");
      assert.ok(composed.skills[0]!.content.includes("E2E 退件通知技能"));
      await checkDesktopLayout(page, "Team 無 campaign 提案");
      pass("apply: Team install_skill 無 campaign 可套用且 effective loader 讀得到");

      // Target 無 campaign（empty-brand）→ advisory-only、不產生提案卡
      await clickNav(page, "Target");
      await waitScope(page, { header: "Target 標的" });
      // copywriter 目前選取中 → 先切回市場總監
      const backToMacro = page.getByRole("button", { name: /切回市場總監/ });
      if (await backToMacro.count()) await backToMacro.click();
      await waitScope(page, { header: "Target 標的", identity: "市場總監" });
      const targetNoCamp = await waitScopeSettled(page, tracker, "Target 無 campaign", 8000, { brand: "empty-brand", page: "/target" });
      assert.equal(targetNoCamp.scope.page, "target");
      assert.equal(targetNoCamp.scope.campaignId, null);
      assert.equal(targetNoCamp.scope.roleId, "pm-macro");
      assert.equal(targetNoCamp.scope.advisoryOnly, true);
      assert.deepEqual(targetNoCamp.scope.allowedProposalKinds, []);
      const targetNoCampUrl = tracker.contextUrls.at(-1)!;
      assertQuery(targetNoCampUrl, { page: "/target", brand: "empty-brand", campaignId: null }, "target 無 campaign context");
      await sendViaButton(page, "競品動向與市場缺口情報");
      await waitAiText(page, "降級");
      await waitNoBusy(page);
      assert.equal(await page.locator(SEL.proposal).count(), 0, "Target 無 campaign 不得產生提案卡");

      const blockedByCampaignGuard = applyBlockReason(
        {
          proposalId: "hpr_x",
          kind: "backfill_market_gap",
          title: "x",
          description: "",
          sourceScope: { scopeKey: "same-scope" },
          target: {
            kind: "campaign_artifact",
            tenant: "demo-tenant",
            brand: "empty-brand",
            campaignId: "camp-x",
            stageId: "S1A_PM_MACRO",
            roleId: "pm-macro",
            artifact: "02a_macro_market.json",
          },
          payload: { mental_gap: "x" },
          confirmation: { type: "json_preview" },
        } as any,
        {
          scopeVersion: 2,
          scopeKey: "same-scope",
          tenant: "demo-tenant",
          brand: "empty-brand",
          page: "target",
          campaignId: null,
          stageId: "S1A_PM_MACRO",
          roleId: "pm-macro",
          actorType: "role",
          mode: "intel",
          workflowId: null,
          allowedProposalKinds: ["backfill_market_gap"],
          availableActions: ["backfill_market_gap"],
          advisoryOnly: false,
          model: { requested: null, resolved: "reasoning-high", source: "stage" },
        } as any,
        { contextReady: true },
      );
      assert.ok(
        blockedByCampaignGuard?.includes("先選定專案"),
        `campaign-scoped 無 campaign 前端提示不符：${String(blockedByCampaignGuard)}`,
      );
      const blockedByScopeGuard = applyBlockReason(
        {
          proposalId: "hpr_y",
          kind: "backfill_market_gap",
          title: "x",
          description: "",
          sourceScope: { scopeKey: targetNoCamp.scope.scopeKey },
          target: {
            kind: "campaign_artifact",
            tenant: "demo-tenant",
            brand: "empty-brand",
            campaignId: "camp-x",
            stageId: "S1A_PM_MACRO",
            roleId: "pm-macro",
            artifact: "02a_macro_market.json",
          },
          payload: { mental_gap: "x" },
          confirmation: { type: "json_preview" },
        } as any,
        targetNoCamp.scope as any,
        { contextReady: true },
      );
      assert.ok(
        blockedByScopeGuard?.includes("不允許套用"),
        `無 campaign scope 應禁用 campaign-scoped 提案，實際：${String(blockedByScopeGuard)}`,
      );
      await shot(page, "18-desktop-target-no-campaign");
      pass("apply: campaign-scoped 無 campaign 前端禁用並提示先選專案");
      assertTrackerClean(tracker);
      await context.close();
    }

    // ── Target 市場缺口 apply + 雙擊冪等 + API 回放 ──────────────────
    {
      const { context, page, tracker } = await openPage("target-market-gap");
      await goto(page, `${handle.url}/target`);
      await selectContext(page, { tenant: "demo-tenant", brand: "nordic-roast", campaign: "camp-target" });
      await waitScope(page, { header: "Target 標的", identity: "市場總監" });
      const targetCtx = await waitScopeSettled(page, tracker, "Target camp-target", 8000, { campaignId: "camp-target" });
      assert.equal(targetCtx.scope.campaignId, "camp-target");
      assert.ok(targetCtx.scope.stageId);
      assert.deepEqual(targetCtx.scope.allowedProposalKinds, ["backfill_market_gap"]);

      const chatRespPromise = page.waitForResponse(
        (res) => res.url().includes("/api/harness/v2/chat") && res.request().method() === "POST",
      );
      await clickQuick(page, "競品動態");
      const chatJson = (await (await chatRespPromise).json()) as any;
      assert.ok(chatJson.proposal, "Target pm-macro chat 應產生 proposal");
      assert.equal(chatJson.proposal.kind, "backfill_market_gap");
      const gapText = "E2E 市場缺口：競品低價但缺少可比較的體驗盒";
      assert.equal(chatJson.proposal.payload?.mental_gap, gapText);
      const gapCard = await waitProposal(page, "backfill_market_gap");
      const gapCardText = await gapCard.innerText();
      assert.ok(
        gapCardText.includes(
          "campaign=camp-target / stage=S1A_PM_MACRO / role=pm-macro / 02a_macro_market.json / mental_gap",
        ),
        `market gap 精確目標不符：${gapCardText.slice(0, 400)}`,
      );
      assert.equal(await gapCard.locator(".proposal-toggle").getAttribute("aria-expanded"), "false");
      await gapCard.locator(".proposal-toggle").click();
      assert.equal(await gapCard.locator(".proposal-toggle").getAttribute("aria-expanded"), "true");
      const gapDetail = gapCard.locator(".proposal-detail");
      assert.equal(await gapDetail.isVisible(), true);
      const gapDetailText = await gapDetail.innerText();
      assert.ok(gapDetailText.includes("變更前"));
      assert.ok(gapDetailText.includes("舊市場缺口"));
      assert.ok(gapDetailText.includes("變更後"));
      assert.ok(gapDetailText.includes(gapText));
      await shot(page, "11-desktop-target-proposal");

      const gapApplyResp = page.waitForResponse(
        (res) => res.url().includes("/api/harness/v2/apply") && res.request().method() === "POST",
      );
      await gapCard.getByRole("button", { name: /套用提案/ }).dblclick({ force: true });
      const gapApplyRes = await gapApplyResp;
      assert.equal(gapApplyRes.status(), 200);
      const gapApplyJson = (await gapApplyRes.json()) as any;
      assert.ok(gapApplyJson.ok);
      await waitFor(async () => (await gapCard.innerText()).includes("已套用"), "市場缺口 UI 顯示已套用");
      await waitNoBusy(page);

      const campTargetDir = fixture.campaignDir("demo-tenant", "nordic-roast", "camp-target");
      const macro = readJson(path.join(campTargetDir, "artifacts", "02a_macro_market.json"));
      assert.equal(
        String(macro.mental_gap).split(gapText).length - 1,
        1,
        `雙擊後 mental_gap 只應寫入一次，實際：${String(macro.mental_gap)}`,
      );
      const bankPath = path.join(campTargetDir, "intel_bank.json");
      assert.ok(fs.existsSync(bankPath), "backfill_market_gap 未寫入 intel_bank");
      const bank = readJson(bankPath);
      const matches = (bank.entries ?? []).filter(
        (entry: any) => entry.proposal_id === chatJson.proposal.proposalId,
      );
      assert.equal(matches.length, 1, "雙擊後 intel_bank 只應有一筆同 proposalId");
      const duplicateApplyRequests = tracker.applyRequests.filter(
        (body) => body.proposalId === chatJson.proposal.proposalId,
      ).length;
      assert.ok(duplicateApplyRequests >= 1, "應有送出 apply 請求");

      // API 回放同 proposalId → already_applied、不再寫入
      const replayRes = await fetch(`${handle.url}/api/harness/v2/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scopeVersion: 2,
          tenant: "demo-tenant",
          brand: "nordic-roast",
          page: "/target",
          campaignId: "camp-target",
          sourceScope: chatJson.scope,
          contextKey: chatJson.contextKey,
          proposalId: chatJson.proposal.proposalId,
          target: chatJson.proposal.target,
        }),
      });
      assert.equal(replayRes.status, 200);
      const replayJson = (await replayRes.json()) as any;
      assert.equal(replayJson.applied, false);
      assert.equal(replayJson.already_applied, true);
      const macro2 = readJson(path.join(campTargetDir, "artifacts", "02a_macro_market.json"));
      assert.equal(
        String(macro2.mental_gap).split(gapText).length - 1,
        1,
        "回放後 mental_gap 不得重複",
      );
      const bank2 = readJson(bankPath);
      assert.equal(
        (bank2.entries ?? []).filter((entry: any) => entry.proposal_id === chatJson.proposal.proposalId).length,
        1,
        "回放後 intel_bank 不得重複",
      );
      pass("apply: Target 市場缺口回填成功、雙擊/回放只一次副作用");

      assertTrackerClean(tracker);
      await context.close();
    }

    // ── Verify S1B 抗拒點回填 / S3 copy diff / Gate 1A 422 / stale 409 ──
    {
      const { context, page, tracker } = await openPage("verify-apply");
      await goto(page, `${handle.url}/verify`);
      await selectContext(page, { tenant: "demo-tenant", brand: "nordic-roast", campaign: "camp-apply" });
      await waitScope(page, { header: "Verify 關卡" });
      await selectVerifyStage(page, "S1B_PM_PRODUCT");
      await waitScope(page, { header: "Verify 關卡 · S1B_PM_PRODUCT", identity: "產品經理" });
      const s1bCtx = await waitScopeSettled(page, tracker, "Verify camp-apply S1B", 8000, { campaignId: "camp-apply", stageId: "S1B_PM_PRODUCT" });
      assert.equal(s1bCtx.scope.campaignId, "camp-apply");
      assert.deepEqual(s1bCtx.scope.allowedProposalKinds, ["backfill_pain_stakes", "backfill_objection"]);

      const objectionRespPromise = page.waitForResponse(
        (res) => res.url().includes("/api/harness/v2/chat") && res.request().method() === "POST",
      );
      await clickQuick(page, "抗拒點私訊");
      const objectionChat = (await (await objectionRespPromise).json()) as any;
      assert.equal(objectionChat.proposal?.kind, "backfill_objection");
      const objectionCard = await waitProposal(page, "backfill_objection");
      const objectionText = await objectionCard.innerText();
      assert.ok(
        objectionText.includes(
          "campaign=camp-apply / stage=S1B_PM_PRODUCT / role=pm-product / 02b_positioning.json / top_objections",
        ),
        `backfill_objection 精確目標不符：${objectionText.slice(0, 400)}`,
      );
      assert.equal(await objectionCard.locator(".proposal-toggle").getAttribute("aria-expanded"), "false");
      await objectionCard.locator(".proposal-toggle").click();
      const objectionDetailText = await objectionCard.locator(".proposal-detail").innerText();
      assert.ok(objectionDetailText.includes("新增 entries（1 筆）"));
      assert.ok(objectionDetailText.includes("E2E 抗拒點：擔心導入太麻煩"));
      const objectionApplyResp = page.waitForResponse(
        (res) => res.url().includes("/api/harness/v2/apply") && res.request().method() === "POST",
      );
      await objectionCard.getByRole("button", { name: /套用提案/ }).click();
      assert.equal((await objectionApplyResp).status(), 200);
      await waitFor(async () => (await objectionCard.innerText()).includes("已套用"), "抗拒點 UI 顯示已套用");
      const campApplyDir = fixture.campaignDir("demo-tenant", "nordic-roast", "camp-apply");
      const positioning = readJson(path.join(campApplyDir, "artifacts", "02b_positioning.json"));
      assert.equal(positioning.top_objections.length, 1);
      assert.equal(positioning.top_objections[0].objection, "E2E 抗拒點：擔心導入太麻煩");
      const bank = readJson(path.join(campApplyDir, "intel_bank.json"));
      assert.equal(
        (bank.entries ?? []).filter((e: any) => e.proposal_id === objectionChat.proposal.proposalId).length,
        1,
      );
      pass("apply: Verify S1B 抗拒點回填寫入 artifact 與 intel_bank");

      // S3 copy：unified diff 完整展開 + 套用成功
      await selectContext(page, { campaign: "camp-copy" });
      await waitScope(page, { header: "Verify 關卡" });
      await page.locator('[data-verify-node="S3_COPY"]').click();
      await waitScope(page, { header: "Verify 關卡 · S3_COPY", identity: "文案設計" });
      const copyCtx = await waitScopeSettled(page, tracker, "Verify camp-copy S3", 8000, { campaignId: "camp-copy", stageId: "S3_COPY" });
      assert.equal(copyCtx.scope.campaignId, "camp-copy");
      assert.deepEqual(copyCtx.scope.allowedProposalKinds, ["update_s4_copy"]);
      const campCopyDir = fixture.campaignDir("demo-tenant", "nordic-roast", "camp-copy");
      const draftFile = path.join(campCopyDir, "drafts", "copy_main.md");
      const originalDraft = fs.readFileSync(draftFile, "utf8");
      const originalSha = sha256Text(originalDraft);

      const copyRespPromise = page.waitForResponse(
        (res) => res.url().includes("/api/harness/v2/chat") && res.request().method() === "POST",
      );
      await sendViaButton(page, "改寫文案：E2E 精簡版");
      const copyChat = (await (await copyRespPromise).json()) as any;
      const newCopy = "E2E 新文案：北歐烘焙體驗盒，把不同產區風味帶回家。";
      assert.equal(copyChat.proposal?.kind, "update_s4_copy");
      assert.equal(copyChat.proposal.confirmation?.type, "unified_diff");
      assert.equal(copyChat.proposal.payload?.expected_sha256, originalSha);
      assert.ok(String(copyChat.proposal.confirmation?.diff).includes("-# 原始草稿"));
      assert.ok(String(copyChat.proposal.confirmation?.diff).includes(`+${newCopy}`));
      const copyCard = await waitProposal(page, "update_s4_copy");
      const copyCardText = await copyCard.innerText();
      assert.ok(
        copyCardText.includes(
          "campaign=camp-copy / stage=S3_COPY / role=copywriter / 04_copy_bundle.json / drafts/copy_main.md",
        ),
        `update_s4_copy 精確目標不符：${copyCardText.slice(0, 400)}`,
      );
      assert.ok(copyCardText.includes("path：drafts/copy_main.md"));
      assert.ok(copyCardText.includes(`expected sha256：${originalSha.slice(0, 12)}…`));
      assert.equal(await copyCard.locator(".proposal-toggle").getAttribute("aria-expanded"), "true");
      const copyDetail = copyCard.locator(".proposal-detail");
      assert.equal(await copyDetail.isVisible(), true);
      const copyDetailText = await copyDetail.innerText();
      assert.ok(copyDetailText.includes("-# 原始草稿"));
      assert.ok(copyDetailText.includes(`+${newCopy}`));
      assert.ok(copyDetailText.includes("drafts/copy_main.md"));
      await shot(page, "09b-desktop-copy-diff");

      const copyApplyResp = page.waitForResponse(
        (res) => res.url().includes("/api/harness/v2/apply") && res.request().method() === "POST",
      );
      await copyCard.getByRole("button", { name: /套用提案/ }).click();
      assert.equal((await copyApplyResp).status(), 200);
      await waitFor(async () => (await copyCard.innerText()).includes("已套用"), "copy UI 顯示已套用");
      assert.equal(fs.readFileSync(draftFile, "utf8"), newCopy, "S3 copy 套用後檔案內容不符");

      // Gate 1A 422：UI 顯示錯誤、原稿不變
      const gateRespPromise = page.waitForResponse(
        (res) => res.url().includes("/api/harness/v2/chat") && res.request().method() === "POST",
      );
      await sendViaButton(page, "GATE1A 改寫文案");
      const gateChat = (await (await gateRespPromise).json()) as any;
      assert.equal(gateChat.proposal?.kind, "update_s4_copy");
      const gateCard = page
        .locator(`${SEL.proposal}[data-proposal-kind="update_s4_copy"]`)
        .filter({ hasText: "Gate 1A 測試" })
        .last();
      await gateCard.waitFor({ state: "visible", timeout: 8000 });
      const gateApplyResp = page.waitForResponse(
        (res) => res.url().includes("/api/harness/v2/apply") && res.request().method() === "POST",
      );
      await gateCard.getByRole("button", { name: /套用提案/ }).click();
      const gateApplyRes = await gateApplyResp;
      assert.equal(gateApplyRes.status(), 422, "Gate 1A 應回 422");
      await gateCard.locator(".proposal-error").waitFor({ state: "visible", timeout: 5000 });
      const gateErrorText = await gateCard.locator(".proposal-error").innerText();
      assert.ok(gateErrorText.includes("Gate 1A 紅線攔截"), `Gate 1A 錯誤文字不符：${gateErrorText}`);
      assert.equal(await gateCard.locator(".proposal-error").getAttribute("role"), "alert");
      assert.equal(fs.readFileSync(draftFile, "utf8"), newCopy, "Gate 1A 422 後原稿不得改變");
      const gateCardText = await gateCard.innerText();
      assert.ok(gateCardText.includes("✓ 套用提案"), "Gate 1A 失敗後按鈕應回到可重試狀態");
      await checkDesktopLayout(page, "Gate 1A 錯誤");
      await shot(page, "10-desktop-copy-gate1a-error");
      pass("apply: S3 copy 展開 diff、套用成功、Gate 1A 422 顯示錯誤且原稿不變");

      // stale context 409：UI 顯示 stale 錯誤、artifact 不變
      await selectContext(page, { campaign: "camp-stale" });
      await waitScope(page, { header: "Verify 關卡" });
      await selectVerifyStage(page, "S1B_PM_PRODUCT");
      await waitScope(page, { header: "Verify 關卡 · S1B_PM_PRODUCT", identity: "產品經理" });
      await waitScopeSettled(page, tracker, "Verify camp-stale S1B", 8000, { campaignId: "camp-stale", stageId: "S1B_PM_PRODUCT" });
      const staleRespPromise = page.waitForResponse(
        (res) => res.url().includes("/api/harness/v2/chat") && res.request().method() === "POST",
      );
      await clickQuick(page, "抗拒點私訊");
      await staleRespPromise;
      const staleCard = await waitProposal(page, "backfill_objection");
      const campStaleDir = fixture.campaignDir("demo-tenant", "nordic-roast", "camp-stale");
      const statePath = path.join(campStaleDir, "campaign_state.json");
      const state = readJson(statePath);
      state.updated_at = "2026-12-22T12:34:56.000Z";
      writeJson(statePath, state);
      const staleApplyResp = page.waitForResponse(
        (res) => res.url().includes("/api/harness/v2/apply") && res.request().method() === "POST",
      );
      await staleCard.getByRole("button", { name: /套用提案/ }).click();
      const staleApplyRes = await staleApplyResp;
      assert.equal(staleApplyRes.status(), 409, "stale context apply 應回 409");
      const staleJson = (await staleApplyRes.json()) as any;
      assert.equal(staleJson.code, "STALE_CONTEXT");
      await staleCard.locator(".proposal-error").waitFor({ state: "visible", timeout: 5000 });
      const staleErrorText = await staleCard.locator(".proposal-error").innerText();
      assert.ok(staleErrorText.includes("工作範圍已更新（stale context）"), `stale 錯誤文字不符：${staleErrorText}`);
      const stalePositioning = readJson(path.join(campStaleDir, "artifacts", "02b_positioning.json"));
      assert.equal(stalePositioning.top_objections.length, 0, "stale 拒絕後不得寫入 artifact");
      assert.ok(!fs.existsSync(path.join(campStaleDir, "intel_bank.json")), "stale 拒絕後不得寫入 intel_bank");
      await shot(page, "19-desktop-copy-stale-error");
      pass("apply: stale context 409 UI 顯示錯誤且無副作用");

      dropExpectedNetworkConsoleErrors(tracker, "預期 422/409 HTTP 錯誤");
      assertTrackerClean(tracker);
      await context.close();
    }

    // ────────────────────────────────────────────────────────────────
    // 4. Async race：deferred responder、晚回、tenant/brand 切換、
    //    apply 進行中切 campaign、舊 context 晚回
    // ────────────────────────────────────────────────────────────────
    {
      const { context, page, tracker } = await openPage("race");
      await goto(page, `${handle.url}/team`);
      await selectContext(page, { tenant: "demo-tenant", brand: "nordic-roast", campaign: "camp-race" });
      await waitScope(page, { header: "Team 角色" });
      await page.locator('.bot-item[data-bot-id="copywriter"]').click();
      await waitScope(page, { header: "Team 角色", identity: "文案設計" });
      await waitScopeSettled(page, tracker, "race Team copywriter");

      // A. Team 送出後立刻切 Verify
      await sendViaButton(page, "DEFER:raceTeam TEAM_RACE_MSG");
      await waitFor(() => deferred.seen.includes("raceTeam"), "deferred raceTeam 已抵達", 6000);
      await clickNav(page, "Verify");
      await waitScope(page, { header: "Verify 關卡 · S3_COPY", identity: "文案設計" });
      await waitScopeSettled(page, tracker, "race Verify S3");
      assert.ok(!(await chatText(page)).includes("TEAM_RACE_MSG"), "Verify 不得顯示 Team 進行中訊息");
      assert.equal(
        await page.locator('#harnessRail .chat-messages .msg[aria-busy="true"]').count(),
        0,
        "Verify 不應顯示 Team 的 busy 狀態",
      );
      deferred.pending.get("raceTeam")?.({ reply: "OLD_TEAM_REPLY_TOKEN" });
      deferred.pending.delete("raceTeam");
      await sleep(350);
      assert.ok(!(await chatText(page)).includes("OLD_TEAM_REPLY_TOKEN"), "Team 晚回不得串到 Verify");
      await clickNav(page, "Team");
      await waitScope(page, { header: "Team 角色", identity: "文案設計" });
      await waitScopeSettled(page, tracker, "race Team 晚回後");
      await waitChatText(page, "TEAM_RACE_MSG");
      await waitChatText(page, "OLD_TEAM_REPLY_TOKEN");
      pass("race: Team 送出後立刻切 Verify 不串訊息，晚回存入原 scope");

      // B. 連續切 S3 / S4 + 亂序晚回
      await clickNav(page, "Verify");
      await waitScope(page, { header: "Verify 關卡 · S3_COPY", identity: "文案設計" });
      await waitScopeSettled(page, tracker, "race Verify S3 again");
      await sendViaButton(page, "DEFER:raceS3 S3_RACE_MSG");
      await waitFor(() => deferred.seen.includes("raceS3"), "deferred raceS3 已抵達", 6000);
      await page.locator('[data-verify-node="S4_CREATIVE"]').click();
      await waitScope(page, { header: "Verify 關卡 · S4_CREATIVE", identity: "美術設計" });
      await waitScopeSettled(page, tracker, "race Verify S4");
      assert.ok(!(await chatText(page)).includes("S3_RACE_MSG"), "S4 不得顯示 S3 訊息");
      await sendViaButton(page, "DEFER:raceS4 S4_RACE_MSG");
      await waitFor(() => deferred.seen.includes("raceS4"), "deferred raceS4 已抵達", 6000);
      deferred.pending.get("raceS4")?.({ reply: "S4_LATE_REPLY" });
      deferred.pending.delete("raceS4");
      await waitAiText(page, "S4_LATE_REPLY");
      assert.ok(!(await chatText(page)).includes("S3_RACE_MSG"));
      deferred.pending.get("raceS3")?.({ reply: "S3_LATE_REPLY" });
      deferred.pending.delete("raceS3");
      await sleep(350);
      assert.ok(!(await chatText(page)).includes("S3_LATE_REPLY"), "S3 晚回不得串到 S4");
      await page.locator('[data-verify-node="S3_COPY"]').click();
      await waitScope(page, { header: "Verify 關卡 · S3_COPY", identity: "文案設計" });
      await waitScopeSettled(page, tracker, "race S3 late bucket");
      await waitChatText(page, "S3_RACE_MSG");
      await waitChatText(page, "S3_LATE_REPLY");
      assert.ok(!(await chatText(page)).includes("S4_LATE_REPLY"), "S3 不得顯示 S4 回覆");
      pass("race: 連續切 S3/S4 且亂序晚回，訊息不串、卡片不串");

      // C. tenant / brand 切換 + 舊 deferred 晚回
      await sendViaButton(page, "DEFER:raceTenant TENANT_RACE_MSG");
      await waitFor(() => deferred.seen.includes("raceTenant"), "deferred raceTenant 已抵達", 6000);
      await selectContext(page, { tenant: "alt-tenant", brand: "alt-brand", campaign: "camp-alt" });
      await waitScope(page, { header: "Verify 關卡" });
      await waitScopeSettled(page, tracker, "race alt-tenant", 8000, { tenant: "alt-tenant", brand: "alt-brand", campaignId: "camp-alt" });
      const altUrl = tracker.contextUrls.at(-1)!;
      assertQuery(altUrl, { tenant: "alt-tenant", brand: "alt-brand", campaignId: "camp-alt" }, "tenant 切換 context");
      assert.ok(!(await chatText(page)).includes("TENANT_RACE_MSG"), "切 tenant 後不得顯示舊 tenant 訊息");
      await selectContext(page, { brand: "alt-brand2", campaign: "camp-alt2" });
      await waitScopeSettled(page, tracker, "race alt-brand2", 8000, { tenant: "alt-tenant", brand: "alt-brand2", campaignId: "camp-alt2" });
      const alt2Url = tracker.contextUrls.at(-1)!;
      assertQuery(alt2Url, { tenant: "alt-tenant", brand: "alt-brand2", campaignId: "camp-alt2" }, "brand 切換 context");
      assert.ok(!(await chatText(page)).includes("TENANT_RACE_MSG"));
      deferred.pending.get("raceTenant")?.({ reply: "TENANT_OLD_REPLY" });
      deferred.pending.delete("raceTenant");
      await sleep(350);
      assert.ok(!(await chatText(page)).includes("TENANT_OLD_REPLY"), "舊 tenant 晚回不得串到新 brand");
      await selectContext(page, { tenant: "demo-tenant", brand: "nordic-roast", campaign: "camp-race" });
      await waitScope(page, { header: "Verify 關卡" });
      await waitScopeSettled(page, tracker, "race 回原 tenant", 8000, { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-race" });
      await page.locator('[data-verify-node="S3_COPY"]').click();
      await waitScope(page, { header: "Verify 關卡 · S3_COPY", identity: "文案設計" });
      await waitScopeSettled(page, tracker, "race 回原 S3");
      await waitChatText(page, "TENANT_RACE_MSG");
      await waitChatText(page, "TENANT_OLD_REPLY");
      pass("race: tenant/brand 切換隔離，舊 deferred 晚回不串 scope");

      // D. apply 進行中切 campaign：不寫錯 campaign、按鈕 disabled
      await selectVerifyStage(page, "S1B_PM_PRODUCT");
      await waitScope(page, { header: "Verify 關卡 · S1B_PM_PRODUCT", identity: "產品經理" });
      await waitScopeSettled(page, tracker, "race S1B for apply");
      const applyChatRespPromise = page.waitForResponse(
        (res) => res.url().includes("/api/harness/v2/chat") && res.request().method() === "POST",
      );
      await clickQuick(page, "抗拒點私訊");
      const applyChat = (await (await applyChatRespPromise).json()) as any;
      const applyCard = await waitProposal(page, "backfill_objection");
      let releaseApply: (() => void) | null = null;
      const holdApply = new Promise<void>((resolve) => {
        releaseApply = resolve;
      });
      let markApplySeen: (() => void) | null = null;
      const applySeen = new Promise<void>((resolve) => {
        markApplySeen = resolve;
      });
      const applyHoldHandler = async (route: any) => {
        if (route.request().method() !== "POST") {
          await route.continue();
          return;
        }
        markApplySeen?.();
        await holdApply;
        await route.continue();
      };
      await page.route("**/api/harness/v2/apply", applyHoldHandler);
      const heldApplyResp = page.waitForResponse(
        (res) => res.url().includes("/api/harness/v2/apply") && res.request().method() === "POST",
      );
      await applyCard.getByRole("button", { name: /套用提案/ }).click();
      await applySeen;
      await waitFor(async () => (await applyCard.innerText()).includes("套用中"), "apply 按鈕進入套用中");
      const busyBtn = applyCard.getByRole("button", { name: /套用中/ });
      assert.equal(await busyBtn.isDisabled(), true, "apply 進行中按鈕應 disabled");
      assert.equal(await busyBtn.getAttribute("aria-busy"), "true");
      await selectContext(page, { campaign: "camp-other" });
      await waitScope(page, { header: "Verify 關卡" });
      await waitScopeSettled(page, tracker, "race switch campaign during apply", 8000, { campaignId: "camp-other" });
      assert.ok(!(await chatText(page)).includes("E2E 抗拒點：擔心導入太麻煩"), "新 campaign 不應顯示舊提案訊息");
      releaseApply?.();
      const heldApplyRes = await heldApplyResp;
      assert.equal(heldApplyRes.status(), 200);
      await page.unroute("**/api/harness/v2/apply", applyHoldHandler);
      await sleep(300);
      const raceDir = fixture.campaignDir("demo-tenant", "nordic-roast", "camp-race");
      const otherDir = fixture.campaignDir("demo-tenant", "nordic-roast", "camp-other");
      const racePositioning = readJson(path.join(raceDir, "artifacts", "02b_positioning.json"));
      const otherPositioning = readJson(path.join(otherDir, "artifacts", "02b_positioning.json"));
      assert.equal(racePositioning.top_objections.length, 1, "apply 應寫入原 campaign（camp-race）");
      assert.equal(
        racePositioning.top_objections[0].objection,
        "E2E 抗拒點：擔心導入太麻煩",
      );
      assert.equal(otherPositioning.top_objections.length, 0, "切換後的新 campaign（camp-other）不得被寫入");
      assert.ok(!fs.existsSync(path.join(otherDir, "intel_bank.json")), "camp-other 不得產生 intel_bank");
      const raceBank = readJson(path.join(raceDir, "intel_bank.json"));
      assert.equal(
        (raceBank.entries ?? []).filter((entry: any) => entry.proposal_id === applyChat.proposal.proposalId).length,
        1,
      );
      assert.ok(!(await chatText(page)).includes("已套用"), "目前 camp-other 不應顯示已套用");
      await selectContext(page, { campaign: "camp-race" });
      await waitScope(page, { header: "Verify 關卡" });
      await selectVerifyStage(page, "S1B_PM_PRODUCT");
      await waitScope(page, { header: "Verify 關卡 · S1B_PM_PRODUCT", identity: "產品經理" });
      await waitScopeSettled(page, tracker, "race 回 camp-race 顯示已套用", 8000, { campaignId: "camp-race" });
      const appliedCard = await waitProposal(page, "backfill_objection");
      await waitFor(async () => (await appliedCard.innerText()).includes("已套用"), "原 scope 的卡片應為已套用");
      pass("race: apply 進行中切 campaign 不寫錯 campaign 且按鈕 disabled");

      // E. 舊 context 晚回（loading skeleton 期間切 stage）
      await page.locator('[data-verify-node="S3_COPY"]').click();
      await waitScope(page, { header: "Verify 關卡 · S3_COPY", identity: "文案設計" });
      await waitScopeSettled(page, tracker, "race S3 before old-context");
      let releaseContext: (() => void) | null = null;
      const holdContext = new Promise<void>((resolve) => {
        releaseContext = resolve;
      });
      let contextHeld = false;
      const contextHoldHandler = async (route: any) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get("stageId") === "S4_CREATIVE" && url.searchParams.get("campaignId") === "camp-race") {
          contextHeld = true;
          await holdContext;
          try {
            await route.continue();
          } catch {
            // 已被 AbortController 取消
          }
          return;
        }
        await route.continue();
      };
      await page.route("**/api/harness/v2/context*", contextHoldHandler);
      await page.locator('[data-verify-node="S4_CREATIVE"]').click();
      await waitFor(() => contextHeld, "S4 context 被攔住", 6000);
      await page.waitForSelector(SEL.cardLoading, { timeout: 5000 });
      assert.equal(await page.locator(SEL.cardLoading).getAttribute("aria-busy"), "true");
      await page.locator('[data-verify-node="S3_COPY"]').click();
      await waitScope(page, { header: "Verify 關卡 · S3_COPY", identity: "文案設計" });
      await waitScopeSettled(page, tracker, "race S3 ready while S4 held");
      releaseContext?.();
      await sleep(350);
      const currentScope = await readScope(page);
      assert.ok(
        currentScope.header.includes("S3_COPY"),
        `舊 context 晚回不得覆蓋目前 scope：${currentScope.header}`,
      );
      assert.ok(!currentScope.header.includes("S4_CREATIVE"));
      assert.equal(await page.locator(SEL.cardLoading).count(), 0);
      await page.unroute("**/api/harness/v2/context*", contextHoldHandler);
      await page.locator('[data-verify-node="S4_CREATIVE"]').click();
      await waitScope(page, { header: "Verify 關卡 · S4_CREATIVE", identity: "美術設計" });
      await waitScopeSettled(page, tracker, "race S4 after unhold");
      pass("race: 舊 context 晚回被 sequence/abort 守衛丟棄，不覆蓋目前 scope");

      dropExpectedNetworkConsoleErrors(tracker, "race aborted context");
      assertTrackerClean(tracker);
      await context.close();
    }

    // ────────────────────────────────────────────────────────────────
    // 5. API 輔助斷言：偽造 contextKey / 跨 scope / 偽造 target / path traversal
    // ────────────────────────────────────────────────────────────────
    {
      const apiJson = async (pathName: string, init?: RequestInit) => {
        const res = await fetch(`${handle.url}${pathName}`, init);
        let body: any = null;
        try {
          body = await res.json();
        } catch {
          body = null;
        }
        return { status: res.status, body };
      };
      const getContext = async (query: Record<string, string>) => {
        const qs = new URLSearchParams(query).toString();
        return await apiJson(`/api/harness/v2/context?${qs}`);
      };
      const postChat = async (body: Record<string, unknown>) =>
        await apiJson("/api/harness/v2/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      const postApply = async (body: Record<string, unknown>) =>
        await apiJson("/api/harness/v2/apply", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });

      // 5.1 Target 無 campaign：server 降級、不產生可套用提案
      const noCampCtx = await getContext({
        tenant: "demo-tenant",
        brand: "empty-brand",
        page: "/target",
        roleIntent: "pm-macro",
      });
      assert.equal(noCampCtx.status, 200);
      assert.equal(noCampCtx.body.scope.advisoryOnly, true);
      assert.deepEqual(noCampCtx.body.scope.allowedProposalKinds, []);
      const noCampChat = await postChat({
        scopeVersion: 2,
        tenant: "demo-tenant",
        brand: "empty-brand",
        page: "/target",
        roleIntent: "pm-macro",
        mode: "intel",
        message: "競品推出低價方案搶市，客戶開始比較價格",
        history: [],
        sourceScope: noCampCtx.body.scope,
        contextKey: noCampCtx.body.contextKey,
      });
      assert.equal(noCampChat.status, 200);
      assert.equal(noCampChat.body.proposal, undefined, "無 campaign 不得回傳可套用提案");
      assert.ok(String(noCampChat.body.reply).includes("降級"), "預期回覆標示提案已降級");
      pass("api: Target 無 campaign 提案降級（server 能力表）");

      // 5.2 S1B camp-api 的正常提案 + 各種非法請求
      const campApiDir = fixture.campaignDir("demo-tenant", "nordic-roast", "camp-api");
      const ctxS1B = await getContext({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        page: "/verify",
        campaignId: "camp-api",
        stageId: "S1B_PM_PRODUCT",
      });
      assert.equal(ctxS1B.status, 200);
      const chatBody = {
        scopeVersion: 2,
        tenant: "demo-tenant",
        brand: "nordic-roast",
        page: "/verify",
        campaignId: "camp-api",
        stageId: "S1B_PM_PRODUCT",
        mode: "intel",
        message: "客戶抗拒點私訊：API 測試太貴",
        history: [],
        sourceScope: ctxS1B.body.scope,
        contextKey: ctxS1B.body.contextKey,
      };
      const validChat = await postChat(chatBody);
      assert.equal(validChat.status, 200);
      const proposal = validChat.body.proposal;
      assert.equal(proposal.kind, "backfill_objection");
      const baseApply = {
        scopeVersion: 2,
        tenant: "demo-tenant",
        brand: "nordic-roast",
        page: "/verify",
        campaignId: "camp-api",
        stageId: "S1B_PM_PRODUCT",
        mode: "intel",
        sourceScope: ctxS1B.body.scope,
        contextKey: ctxS1B.body.contextKey,
        proposalId: proposal.proposalId,
        target: proposal.target,
      };

      const forgedScopeChat = await postChat({
        ...chatBody,
        sourceScope: { ...ctxS1B.body.scope, scopeKey: "forged|scope" },
      });
      assert.equal(forgedScopeChat.status, 409);
      assert.equal(forgedScopeChat.body.code, "SCOPE_MISMATCH");

      const forgedKeyChat = await postChat({ ...chatBody, contextKey: "a".repeat(64) });
      assert.equal(forgedKeyChat.status, 409);
      assert.equal(forgedKeyChat.body.code, "STALE_CONTEXT");

      const forgedKeyApply = await postApply({ ...baseApply, contextKey: "b".repeat(64) });
      assert.equal(forgedKeyApply.status, 409);
      assert.equal(forgedKeyApply.body.code, "STALE_CONTEXT");

      const tamperedTarget = await postApply({
        ...baseApply,
        target: { ...proposal.target, artifact: "../../evil.json" },
      });
      assert.equal(tamperedTarget.status, 409);
      assert.equal(tamperedTarget.body.code, "TAMPERED_TARGET");

      const crossCampaign = await postApply({
        ...baseApply,
        target: { ...proposal.target, campaignId: "camp-other" },
      });
      assert.equal(crossCampaign.status, 409);
      assert.ok(
        ["TAMPERED_TARGET", "CROSS_SCOPE"].includes(crossCampaign.body.code),
        `跨 campaign target 應被拒（TAMPERED_TARGET 或 CROSS_SCOPE），實際 ${String(crossCampaign.body.code)}`,
      );

      const ctxOtherRole = await getContext({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        page: "/verify",
        campaignId: "camp-api",
        stageId: "S1B_PM_PRODUCT",
        roleIntent: "copywriter",
      });
      assert.equal(ctxOtherRole.status, 200);
      const crossScopeApply = await postApply({
        scopeVersion: 2,
        tenant: "demo-tenant",
        brand: "nordic-roast",
        page: "/verify",
        campaignId: "camp-api",
        stageId: "S1B_PM_PRODUCT",
        roleIntent: "copywriter",
        mode: "intel",
        sourceScope: ctxOtherRole.body.scope,
        contextKey: ctxOtherRole.body.contextKey,
        proposalId: proposal.proposalId,
        target: proposal.target,
      });
      assert.equal(crossScopeApply.status, 409);
      assert.ok(
        ["CROSS_SCOPE", "SCOPE_MISMATCH", "PROPOSAL_NOT_ALLOWED"].includes(crossScopeApply.body.code),
        `跨 scope 應被拒，實際 code=${String(crossScopeApply.body.code)}`,
      );

      const missingVersion = await postApply({ ...baseApply, scopeVersion: undefined });
      assert.equal(missingVersion.status, 400);
      assert.equal(missingVersion.body.code, "INVALID_BODY");

      const unknownProposal = await postApply({ ...baseApply, proposalId: "hpr_does_not_exist" });
      assert.equal(unknownProposal.status, 404);
      assert.equal(unknownProposal.body.code, "PROPOSAL_NOT_FOUND");

      // 以上全部被拒：artifact 與 intel_bank 未變、沒有 path traversal 產物
      const apiPositioning = readJson(path.join(campApiDir, "artifacts", "02b_positioning.json"));
      assert.equal(apiPositioning.top_objections.length, 0, "被拒請求不得寫入 artifact");
      assert.ok(!fs.existsSync(path.join(campApiDir, "intel_bank.json")), "被拒請求不得寫入 intel_bank");
      const evilFiles: string[] = [];
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const abs = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(abs);
          else if (entry.name.includes("evil")) evilFiles.push(abs);
        }
      };
      walk(fixture.tenantsRoot);
      assert.deepEqual(evilFiles, [], `path traversal 不得產生檔案：${JSON.stringify(evilFiles)}`);

      // 最後正式套用成功（證明前面被拒未消耗/污染 pending proposal）
      const validApply = await postApply(baseApply);
      assert.equal(validApply.status, 200);
      assert.equal(validApply.body.applied, true);
      const apiPositioningAfter = readJson(path.join(campApiDir, "artifacts", "02b_positioning.json"));
      assert.equal(apiPositioningAfter.top_objections.length, 1);
      const replayAfter = await postApply(baseApply);
      assert.equal(replayAfter.status, 200);
      assert.equal(replayAfter.body.already_applied, true);
      assert.equal(readJson(path.join(campApiDir, "artifacts", "02b_positioning.json")).top_objections.length, 1);
      pass("api: 偽造 contextKey/跨 scope/偽造 target/path traversal 皆被拒且無副作用");
    }

    // ────────────────────────────────────────────────────────────────
    // 6. UI/UX：窄寬 drawer、aria、focus trap、Esc/遮罩、焦點還原、touch target
    // ────────────────────────────────────────────────────────────────
    {
      const { context, page, tracker } = await openPage("narrow-drawer", narrowViewport);
      await goto(page, `${handle.url}/verify`);
      await page.waitForSelector("#harnessRail.drawer-closed", { state: "attached", timeout: 10000 });
      const trigger = page.locator(SEL.trigger);
      const rail = page.locator("#harnessRail");
      assert.equal(await rail.getAttribute("aria-hidden"), "true");
      assert.equal(await rail.getAttribute("role"), null);
      assert.equal(await trigger.getAttribute("aria-expanded"), "false");
      assert.equal(await trigger.getAttribute("aria-controls"), "harnessRail");
      await shot(page, "20-narrow-drawer-closed-1024");

      await trigger.click();
      await page.waitForSelector("#harnessRail.drawer-open", { timeout: 5000 });
      await waitScope(page, { header: "Verify 關卡" }, 15000);
      await waitScopeSettled(page, tracker, "narrow drawer Verify");
      await sleep(60); // 等待初始焦點 setTimeout
      assert.equal(await rail.getAttribute("role"), "dialog");
      assert.equal(await rail.getAttribute("aria-modal"), "true");
      const labelledBy = await rail.getAttribute("aria-labelledby");
      assert.ok(labelledBy, "dialog 應有 aria-labelledby");
      const labelText = await page.evaluate((id) => document.getElementById(id)?.textContent ?? "", labelledBy!);
      assert.equal(labelText.trim(), "AI 工作區", "aria-labelledby 應指向 AI 工作區標題");
      assert.equal(await trigger.getAttribute("aria-expanded"), "true");
      assert.equal(await rail.getAttribute("aria-hidden"), null);
      assert.equal(await page.locator(".harness-backdrop").count(), 1);
      assert.equal(await page.locator(".harness-backdrop").isVisible(), true);
      const bodyOverflow = await page.evaluate(() => document.body.style.overflow);
      assert.equal(bodyOverflow, "hidden", "drawer 開啟時應鎖住背景捲動");
      const inertState = await page.evaluate(() => ({
        topbar: document.querySelector(".topbar")?.hasAttribute("inert") ?? false,
        center: document.querySelector(".center")?.hasAttribute("inert") ?? false,
        left: document.querySelector(".left-rail")?.hasAttribute("inert") ?? false,
      }));
      assert.equal(inertState.topbar, true, "背景 topbar 應 inert");
      assert.equal(inertState.center, true, "背景 center 應 inert");
      assert.equal(inertState.left, true, "背景 left rail 應 inert");
      await waitFor(
        async () => await page.evaluate(() => Boolean(document.activeElement?.closest("#harnessRail"))),
        "drawer 初始焦點進入 rail",
        2000,
      ).catch(() => {
        // 交由下方 assert 報告實際焦點
      });
      const initialFocus = await page.evaluate(() => {
        const active = document.activeElement as HTMLElement | null;
        return {
          inRail: Boolean(active?.closest("#harnessRail")),
          aria: active?.getAttribute("aria-label") ?? "",
          tag: active?.tagName ?? "",
          id: active?.id ?? "",
          cls: active?.className ?? "",
        };
      });
      assert.equal(
        initialFocus.inRail,
        true,
        `drawer 開啟後初始焦點應在 rail 內，實際：${JSON.stringify(initialFocus)}`,
      );
      await shot(page, "21-narrow-drawer-open-1024");

      const focusablesInfo = async () =>
        await page.evaluate(() => {
          const root = document.querySelector("#harnessRail") as HTMLElement;
          const list = Array.from(
            root.querySelectorAll<HTMLElement>(
              'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ),
          ).filter((el) => el.offsetParent !== null || el === document.activeElement);
          const active = document.activeElement as HTMLElement | null;
          return {
            count: list.length,
            index: active ? list.indexOf(active) : -1,
            inRail: Boolean(active?.closest("#harnessRail")),
          };
        });
      await page.evaluate(() => {
        const root = document.querySelector("#harnessRail") as HTMLElement;
        const list = Array.from(
          root.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.offsetParent !== null || el === document.activeElement);
        list[0]?.focus();
      });
      await page.keyboard.press("Shift+Tab");
      const shiftWrap = await focusablesInfo();
      assert.equal(shiftWrap.index, shiftWrap.count - 1, "Shift+Tab 應由首個 focusable 循環至最後一個");
      await page.evaluate(() => {
        const root = document.querySelector("#harnessRail") as HTMLElement;
        const list = Array.from(
          root.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.offsetParent !== null || el === document.activeElement);
        list[list.length - 1]?.focus();
      });
      await page.keyboard.press("Tab");
      const tabWrap = await focusablesInfo();
      assert.equal(tabWrap.index, 0, "Tab 應由最後一個 focusable 循環至第一個");
      assert.equal(tabWrap.inRail, true, "focus trap 不得逃出 rail");

      const touch = await page.evaluate(() => {
        const heights = Array.from(
          document.querySelectorAll("#harnessRail button.icon-only, #harnessRail .quick-chip, #harnessRail .btn"),
        )
          .filter((el) => (el as HTMLElement).offsetParent !== null)
          .map((el) => Math.round(el.getBoundingClientRect().height));
        return { heights, min: Math.min(...heights) };
      });
      assert.ok(touch.min >= 38, `touch target 高度過小：${JSON.stringify(touch)}`);

      // Esc 關閉 + 焦點還原
      await page.keyboard.press("Escape");
      await page.waitForSelector("#harnessRail.drawer-closed", { state: "attached", timeout: 5000 });
      assert.equal(await rail.getAttribute("role"), null);
      assert.equal(await rail.getAttribute("aria-hidden"), "true");
      assert.equal(await trigger.getAttribute("aria-expanded"), "false");
      await sleep(60);
      const restoreAfterEsc = await page.evaluate(() => ({
        overflow: document.body.style.overflow,
        inertTopbar: document.querySelector(".topbar")?.hasAttribute("inert") ?? false,
        onTrigger: document.activeElement === document.querySelector('[data-harness-trigger="true"]'),
      }));
      assert.equal(restoreAfterEsc.overflow, "", "關閉後應還原 body overflow");
      assert.equal(restoreAfterEsc.inertTopbar, false, "關閉後應移除 inert");
      assert.equal(restoreAfterEsc.onTrigger, true, "Esc 關閉後焦點應還原到 TopBar 觸發按鈕");

      // 關閉按鈕
      await trigger.click();
      await page.waitForSelector("#harnessRail.drawer-open", { timeout: 5000 });
      await page.locator('#harnessRail button[aria-label="關閉 AI 工作區"]').click();
      await page.waitForSelector("#harnessRail.drawer-closed", { state: "attached", timeout: 5000 });
      await sleep(60);
      assert.equal(await trigger.getAttribute("aria-expanded"), "false");
      const restoreAfterBtn = await page.evaluate(
        () => document.activeElement === document.querySelector('[data-harness-trigger="true"]'),
      );
      assert.equal(restoreAfterBtn, true, "關閉按鈕關閉後焦點應還原到觸發按鈕");

      // 遮罩點擊關閉
      await trigger.click();
      await page.waitForSelector("#harnessRail.drawer-open", { timeout: 5000 });
      await page.locator(".harness-backdrop").click({ position: { x: 10, y: 10 } });
      await page.waitForSelector("#harnessRail.drawer-closed", { state: "attached", timeout: 5000 });
      assert.equal(await trigger.getAttribute("aria-expanded"), "false");
      pass("ui: 1024 窄寬 drawer aria/focus trap/Esc/遮罩/焦點還原/touch target 全部通過");

      assertTrackerClean(tracker);
      await context.close();
    }

    // ── final：全頁 console/pageerror 應為 0 ───────────────────────
    for (const [tracker, label] of trackerLabels) {
      assertTrackerClean(tracker);
      void label;
    }

    const summary = {
      ok: true,
      checks: checks.length,
      checkNames: checks,
      screenshots,
      screenshotsCount: screenshots.length,
      responderCalls: responderCalls.length,
      deferredTokens: deferred.seen,
      durationMs: Date.now() - startedAt,
      shotsDir,
    };
    console.log(`HARNESS_E2E_PASS ${JSON.stringify(summary)}`);
  } catch (error) {
    console.error(
      "HARNESS_E2E_FAIL",
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
    process.exitCode = 1;
  } finally {
    for (const context of contexts) {
      try {
        await context.close();
      } catch {
        // already closed
      }
    }
    await browser.close().catch(() => {});
    await handle.close().catch(() => {});
    fs.rmSync(fixture.tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("HARNESS_E2E_FAIL", error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
