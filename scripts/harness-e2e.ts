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
import { CatalogDb } from "../core/db/catalog-db";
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
  assetIds: [string, string];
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
  contextResponses: Array<Record<string, any>>;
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

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

class E2EAssetImageAdapter {
  readonly name = "image-e2e-mock";
  readonly capabilities = {
    mediaTypes: ["image/png"],
    strategies: ["direct_image"],
    operations: ["text_to_image", "image_edit", "variant"],
    supportsAbortSignal: true,
    supportsIdempotency: true,
  };
  calls = 0;
  async healthCheck() {
    return { ok: true };
  }
  estimateCost() {
    return 0.02;
  }
  async execute(req: {
    outputDir: string;
    outputFileName: string;
    width: number;
    height: number;
    prompt: string;
    idempotencyKey?: string;
  }) {
    this.calls += 1;
    fs.mkdirSync(req.outputDir, { recursive: true });
    const out = path.join(req.outputDir, req.outputFileName);
    fs.writeFileSync(out, Buffer.from(`E2E-GENERATED:${req.prompt}:${req.idempotencyKey ?? ""}`));
    return {
      adapter: this.name,
      mediaUnits: 1,
      estimatedCostUsd: 0.02,
      outputFiles: [{ path: out, width: req.width, height: req.height, mimeType: "image/png" }],
    };
  }
}

function seedAssets(tenantsRoot: string, tenant: string): [string, string] {
  const tenantDir = path.join(tenantsRoot, tenant);
  fs.mkdirSync(path.join(tenantDir, "assets"), { recursive: true });
  const db = CatalogDb.open(tenantDir);
  const ids: string[] = [];
  try {
    for (const [name, sha] of [
      ["e2e-asset-a.png", "a".repeat(64)],
      ["e2e-asset-b.png", "b".repeat(64)],
    ] as const) {
      const file = path.join(tenantDir, "assets", name);
      fs.writeFileSync(file, TINY_PNG);
      const asset = db.insertAsset({
        sha256: sha,
        tenant_id: tenant,
        brand_id: "nordic-roast",
        campaign_id: "camp-e2e",
        brief_id: null,
        file_path: `assets/${name}`,
        media_type: "image/png",
        asset_type: "poster",
        aspect_ratio: "1:1",
        width: 512,
        height: 512,
        generator_adapter: "test-render",
        render_strategy: "solid_brand",
        status: "approved",
        license_type: "owned",
        commercial_cleared: false,
        vlm_tags_json: "[]",
        lineage_json: JSON.stringify({ role_id: "art-director", role: "art-director" }),
        created_at: "2026-12-25T00:00:00.000Z",
      });
      ids.push(String(asset.id));
    }
  } finally {
    db.close();
  }
  return [ids[0]!, ids[1]!];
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

  const assetIds = seedAssets(tenantsRoot, "demo-tenant");

  return {
    tempRoot,
    tenantsRoot,
    campaignDir: (tenant, brand, camp) =>
      path.join(tenantsRoot, tenant, "campaigns", brand, camp),
    assetIds,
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
    contextResponses: [],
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
    if (url.includes("/api/harness/v2/context")) {
      try {
        tracker.contextResponses.push((await response.json()) as Record<string, any>);
      } catch {
        // ignore non-json
      }
    }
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

async function waitRouteBar(
  page: Page,
  tracker: PageTracker,
  expectedProfileId?: string,
): Promise<{ profileId: string; source: string; fingerprint: string }> {
  const readAttrs = async () =>
    page.locator('[data-testid="assistant-route-bar"]').evaluate((el) => ({
      profileId: el.getAttribute("data-route-profile-id") ?? "",
      source: el.getAttribute("data-route-source") ?? "",
      fingerprint: el.getAttribute("data-route-fingerprint") ?? "",
    }));
  await page.waitForFunction(
    (expected) => {
      const el = document.querySelector('[data-testid="assistant-route-bar"]');
      if (!el) return false;
      const profileId = el.getAttribute("data-route-profile-id") ?? "";
      const fingerprint = el.getAttribute("data-route-fingerprint") ?? "";
      return (
        profileId.length > 0 &&
        fingerprint.length > 0 &&
        (!expected || profileId === expected)
      );
    },
    expectedProfileId ?? "",
    { timeout: 12000, polling: 50 },
  );
  const attrs = await readAttrs();
  await waitFor(
    async () =>
      tracker.contextResponses.some(
        (response) =>
          response.resolved_route?.profile_id === attrs.profileId &&
          response.resolved_route?.fingerprint === attrs.fingerprint &&
          response.resolved_route?.source === attrs.source,
      ),
    5000,
    25,
  );
  return attrs;
}

function lastContextUrl(tracker: PageTracker): string {
  return decodeURIComponent(tracker.contextUrls[tracker.contextUrls.length - 1] ?? "");
}

function mapRows(rows: Record<string, string>, key: string): string {
  return rows[key] ?? "";
}

async function main(): Promise<void> {
  fs.rmSync(shotsDir, { recursive: true, force: true });
  ensureDir(shotsDir);

  const fixture = buildFixture();
  const deferred: DeferredState = { pending: new Map(), seen: [] };
  const { responder } = createResponder(fixture.tenantsRoot, deferred);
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

  const assetImageAdapter = new E2EAssetImageAdapter();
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
    assetImageAdapter: assetImageAdapter as any,
    assetJobQa: () => ({ verdict: "pass", summary: "E2E QA pass" }),
  });

  const executablePath = findChromiumExecutable();
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
  });
  try {
    const { page, tracker } = await newPage(browser, desktopViewport);

    // A. 中間欄自己的 Top Bar：核心導覽不留在最上方 Top Bar，工作流也放中間欄。
    await goto(page, `${handle.url}/`);
    await page.waitForSelector(".center-topbar .topnav a", { timeout: 10000 });
    // 固定測試 tenant/brand/campaign，避免 tenant 檔名排序決定預設值。
    const targetSelect = page.locator('select[aria-label="選擇行銷目標"]');
    await targetSelect.waitFor({ state: "visible", timeout: 10000 });
    await targetSelect.selectOption("demo-tenant::nordic-roast");
    await waitFor(
      async () =>
        (await page.locator('select[aria-label="選擇專案名稱"] option').count()) > 0 &&
        (await page.locator('select[aria-label="選擇專案名稱"] option[value="camp-e2e"]').count()) >
          0,
      "camp-e2e campaign option",
    );
    await page.locator('select[aria-label="選擇專案名稱"]').selectOption("camp-e2e");
    await waitFor(
      async () =>
        lastContextUrl(tracker).includes("tenant=demo-tenant") &&
        lastContextUrl(tracker).includes("campaignId=camp-e2e"),
      "demo-tenant Home context request",
    );
    assert.equal(
      await page.locator(".topbar .topnav").count(),
      0,
      "核心頁面導覽不應留在最上方 Top Bar",
    );
    assert.ok(
      (await page.locator(".center-topbar .center-workflow-bar #topWorkflowSel").count()) === 1,
      "中間欄 Top Bar 缺少工作流選單",
    );
    for (const label of ["Home", "Team", "Target", "Verify", "Assets"]) {
      assert.ok(
        (await page.locator(".center-topbar .topnav").getByText(label, { exact: true }).count()) >= 1,
        `中間欄 Top Bar 缺少 ${label}`,
      );
    }
    await page.waitForSelector("#harnessRail .assistant-model-trigger", { timeout: 10000 });
    await waitFor(async () => {
      const text = await page.locator("#harnessRail .chat-messages").innerText();
      return text.includes("工作區助理") || text.includes("你可以幫我做什麼");
    }, "Home 右側 AI 工作區問候");
    await waitFor(
      async () => tracker.contextUrls.some((url) => decodeURIComponent(url).includes("page=/")),
      "Home context request",
    );
    assert.ok((await page.locator("#harnessRail .quick-chip").count()) >= 1, "Home 缺少快捷問題");
    const homeRoute = await waitRouteBar(page, tracker);
    assert.ok(homeRoute.profileId.length > 0, "Home 缺少 resolved route profile");
    const homeRouteText = await page.locator('[data-testid="assistant-route-bar"]').innerText();
    for (const label of ["AI 工作模式", "模組", "工具"]) {
      assert.ok(homeRouteText.includes(label), `Home route bar 缺少 ${label}`);
    }
    await checkNoHorizontalOverflow(page, "Home");
    await shot(page, "01-home-center-topbar");
    pass("nav: 核心導覽與工作流位於中間欄 Top Bar，Home 工作區助理載入");

    // A2. Route UI：current route 與 server context 一致，明細顯示模組／工具／提案。

    // B. Team：切角色、切模式、送出訊息，request scope 與 UI 一致。
    await page.locator(".center-topbar .topnav a").filter({ hasText: "Team" }).click();
    const copyItem = page.locator('.left-rail .bot-item[data-bot-id="copywriter"]');
    await copyItem.waitFor({ state: "visible", timeout: 10000 });
    await copyItem.click();
    await waitFor(
      async () =>
        tracker.contextUrls.some(
          (url) =>
            decodeURIComponent(url).includes("page=/team") &&
            url.includes("roleIntent=copywriter"),
        ),
      "Team copywriter context request",
    );
    await waitFor(async () => {
      const text = await page.locator("#harnessRail").innerText();
      return text.includes("文案設計") && text.includes("幫我選這個角色的模型");
    }, "Team copywriter rail");
    await page
      .locator("#harnessRail .right-tab")
      .filter({ hasText: "協作修訂／建技能" })
      .click();
    await waitFor(async () => {
      const title = await page.locator("#harnessRail .quick-chip").first().getAttribute("title");
      return title === "建立角色技能";
    }, "Team collab quick chip");
    const teamRoute = await waitRouteBar(page, tracker, "config-assistant");
    assert.equal(teamRoute.source, "auto", "Team 預設應為自動選 profile");
    const teamRouteBar = page.locator('[data-testid="assistant-route-bar"]');
    const teamRouteText = await teamRouteBar.innerText();
    for (const label of ["配置助理", "角色：", "模式：", "模型設定", "角色設定", "工具"]) {
      assert.ok(teamRouteText.includes(label), `Team route bar 缺少 ${label}`);
    }
    await teamRouteBar.locator(".assistant-route-detail-toggle").click();
    assert.ok((await teamRouteBar.innerText()).includes("提案"), "route 明細缺少提案能力");
    await page
      .locator('#harnessRail textarea[aria-label="輸入給 AI 工作區的訊息"]')
      .fill("請幫我建立角色技能");
    await page.locator('#harnessRail button[aria-label="送出訊息"]').click();
    await waitFor(async () => tracker.chatRequests.length > 0, "Team chat request");
    const teamReq = tracker.chatRequests[tracker.chatRequests.length - 1]!;
    assert.equal(teamReq.page, "/team", "chat request page 應為 /team");
    assert.equal(teamReq.roleIntent, "copywriter", "chat request roleIntent 應為 copywriter");
    assert.equal(teamReq.mode, "collab", "chat request mode 應為 collab");
    await waitFor(async () => {
      const text = await page.locator("#harnessRail .chat-messages").innerText();
      return text.includes("已準備租戶角色技能提案");
    }, "Team AI reply");
    await shot(page, "02-team-collab-chat");
    pass("chat: Team 角色/模式切換、快捷問題、送出與 request scope 一致");

    // B2. Profile 切換／pin：server 重新解析 route，舊對話不落入新 route。
    const routeSelect = page.locator(
      '[data-testid="assistant-route-bar"] select[aria-label="選擇 AI 工作模式"]',
    );
    const teamOptions = await routeSelect.locator("option").allInnerTexts();
    assert.ok(teamOptions.some((text) => text.includes("配置助理")), "Team 缺少配置助理選項");
    assert.ok(teamOptions.some((text) => text.includes("一般顧問")), "Team 缺少一般顧問選項");
    await routeSelect.selectOption("general-advisory");
    await waitFor(
      async () => lastContextUrl(tracker).includes("harnessProfileId=general-advisory"),
      "Team pinned context request",
    );
    const pinnedTeam = await waitRouteBar(page, tracker, "general-advisory");
    assert.equal(pinnedTeam.source, "user_selected", "pin 後 source 應為 user_selected");
    const pinnedRailText = await page.locator("#harnessRail .chat-messages").innerText();
    assert.ok(
      !pinnedRailText.includes("已準備租戶角色技能提案"),
      "切換 profile 後仍殘留上一個 route 的對話／提案",
    );
    await shot(page, "03-team-profile-pinned");
    pass("route: 可切換/pin profile，route chip 與 server context 一致且舊 route 狀態隔離");

    // C. 對話隔離：切到 Verify 應清除舊 pin，不應看到 Team 對話。
    await page.locator(".center-topbar .topnav a").filter({ hasText: "Verify" }).click();
    await waitFor(
      async () => lastContextUrl(tracker).includes("page=/verify"),
      "Verify context request",
    );
    const verifyRoute = await waitRouteBar(page, tracker);
    assert.equal(verifyRoute.source, "auto", "切頁後舊 profile pin 不應落入新 route");
    assert.ok(
      !lastContextUrl(tracker).includes("harnessProfileId="),
      "Verify context request 殘留舊 harnessProfileId",
    );
    const verifyRail = await page.locator("#harnessRail .chat-messages").innerText();
    assert.ok(!verifyRail.includes("請幫我建立角色技能"), "Verify 顯示了 Team 的對話（scope 未隔離）");
    await checkNoHorizontalOverflow(page, "Verify");
    await shot(page, "04-verify-scope-isolation");
    pass("scope: Verify 與 Team 對話隔離，不殘留前頁訊息、pin 或舊 role");

    // E. Assets：選角色／選 asset／換 asset；pin 不跨 asset；route 與 server 一致。
    await page.locator(".center-topbar .topnav a").filter({ hasText: "Assets" }).click();
    await waitFor(
      async () => lastContextUrl(tracker).includes("page=/assets"),
      "Assets context request",
    );
    const artRole = page.locator('.left-rail .bot-item[data-bot-id="art-director"]');
    await artRole.waitFor({ state: "visible", timeout: 10000 });
    await artRole.click();
    await waitFor(
      async () =>
        lastContextUrl(tracker).includes("page=/assets") &&
        lastContextUrl(tracker).includes("roleIntent=art-director"),
      "Assets art-director context request",
    );
    // asset 卡片在中央 Assets 頁，不在右側 rail。
    await page.locator(`[data-asset-select="${fixture.assetIds[0]}"]`).click();
    await waitFor(
      async () => lastContextUrl(tracker).includes(`assetId=${fixture.assetIds[0]}`),
      "Assets asset A context request",
    );
    const assetRouteA = await waitRouteBar(page, tracker, "visual-asset-workspace");
    assert.equal(assetRouteA.source, "auto", "Assets 換 asset 後應回到自動 profile");
    const assetBar = page.locator('[data-testid="assistant-route-bar"]');
    const assetText = await assetBar.innerText();
    for (const label of ["視覺資產工作區", "資產脈絡", "檢視資產", "比較資產"]) {
      assert.ok(assetText.includes(label), `Assets route bar 缺少 ${label}`);
    }
    assert.ok(
      assetText.includes("沒有 vision 能力") || assetText.includes("只能讀取資產 metadata"),
      "Assets route bar 應顯示無 vision 能力的 warning",
    );
    const assetOptions = await assetBar.locator("select option").allInnerTexts();
    assert.ok(assetOptions.some((text) => text.includes("視覺資產工作區")), "Assets 缺少視覺資產工作區選項");
    assert.ok(
      !assetOptions.some((text) => text.includes("配置助理")),
      "Assets 不應顯示不相容的配置助理選項",
    );
    await checkNoHorizontalOverflow(page, "Assets");
    await shot(page, "05-assets-route-bar");

    await assetBar.locator("select").selectOption("general-advisory");
    await waitFor(
      async () => lastContextUrl(tracker).includes("harnessProfileId=general-advisory"),
      "Assets pinned profile context request",
    );
    const pinnedAsset = await waitRouteBar(page, tracker, "general-advisory");
    assert.equal(pinnedAsset.source, "user_selected", "Assets pin 後 source 應為 user_selected");
    const pinnedAssetText = await assetBar.innerText();
    assert.ok(!pinnedAssetText.includes("檢視資產"), "pin 一般顧問後仍顯示上一個 route 的工具");

    await page.locator(`[data-asset-select="${fixture.assetIds[1]}"]`).click();
    await waitFor(
      async () => lastContextUrl(tracker).includes(`assetId=${fixture.assetIds[1]}`),
      "Assets asset B context request",
    );
    assert.ok(
      !lastContextUrl(tracker).includes("harnessProfileId="),
      "換 asset 後舊 profile pin 不應落入新 route",
    );
    const assetRouteB = await waitRouteBar(page, tracker, "visual-asset-workspace");
    assert.notEqual(
      assetRouteB.fingerprint,
      assetRouteA.fingerprint,
      "換 asset 後 route fingerprint 應改變",
    );
    await shot(page, "06-assets-asset-b");
    pass("assets: 切角色／選 asset／換 asset 時 route、pin 與 server 一致且舊狀態隔離");

    // F. Stage 4B：plan preview → confirm → durable job → draft version → compare/lineage。
    const genPanel = page.locator('[data-testid="asset-generation-panel"]');
    await genPanel.waitFor({ state: "visible", timeout: 10000 });
    await genPanel.locator('textarea[aria-label="影像生成提示詞"]').fill("E2E 生成新版本：主體置中、品牌色");
    await genPanel.locator("[data-asset-plan-button]").click();
    await page.waitForSelector('[data-testid="asset-plan-preview"]', { timeout: 10000 });
    const planText = await page.locator('[data-testid="asset-plan-preview"]').innerText();
    assert.ok(planText.includes("預估成本"), "plan preview 缺少預估成本");
    assert.ok(planText.includes("需確認後才呼叫生成"), "plan preview 缺少確認提示");
    assert.equal(assetImageAdapter.calls, 0, "plan preview 不應呼叫生成 adapter");
    await shot(page, "07-assets-plan-preview");

    await genPanel.locator("[data-asset-confirm-button]").click();
    await waitFor(async () => {
      const text = await page.locator('[data-testid="asset-job-result"]').innerText().catch(() => "");
      return text.includes("committed");
    }, "asset job committed", 12000);
    assert.equal(assetImageAdapter.calls, 1, "確認後應呼叫 adapter 一次");
    await waitFor(
      async () => (await genPanel.locator(".asset-version-row").count()) >= 2,
      "version lineage rows",
      8000,
    );
    const panelText = await genPanel.innerText();
    assert.ok(panelText.includes("版本血緣"), "panel 缺少版本血緣");
    assert.ok(panelText.includes("版本比較"), "panel 缺少版本比較");
    assert.ok(await genPanel.locator(".asset-compare-img").count() >= 1, "缺少 compare 影像");
    await shot(page, "08-assets-generated-version");
    pass("assets Stage 4B: plan preview → 確認才生成 → commit draft version → lineage/compare UI");

    // D. console/pageerror 為 0。
    assert.equal(tracker.pageErrors.length, 0, `pageerror：${JSON.stringify(tracker.pageErrors)}`);
    assert.equal(tracker.consoleErrors.length, 0, `console.error：${JSON.stringify(tracker.consoleErrors)}`);
    pass("ui: console.error 與 pageerror 皆為 0");

    console.log(`HARNESS_E2E_PASS ${JSON.stringify({ checks, screenshots })}`);
  } finally {
    await browser.close();
    await handle.close();
    fs.rmSync(fixture.tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("HARNESS_E2E_FAIL", error);
  process.exit(1);
});
