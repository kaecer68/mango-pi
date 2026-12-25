import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { startUiServer } from "../ui/server";
import { generateMockPng } from "../adapters/image/image-mock";
import { findChromiumExecutable } from "../adapters/layout/layout-playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const shotsDir = "/tmp/mango-pi-phase3-shots";
const executablePath = findChromiumExecutable();

function seedFixture(tenantsRoot: string): void {
  fs.mkdirSync(tenantsRoot, { recursive: true });
  fs.cpSync(path.join(repoRoot, "examples", "demo-tenant"), path.join(tenantsRoot, "demo-tenant"), {
    recursive: true,
  });
  const campDir = path.join(tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", "camp-phase3");
  fs.mkdirSync(path.join(campDir, "inputs"), { recursive: true });
  fs.mkdirSync(path.join(campDir, "drafts"), { recursive: true });
  fs.mkdirSync(path.join(campDir, "artifacts"), { recursive: true });
  fs.writeFileSync(path.join(campDir, "inputs", "01_human_intel.json"), JSON.stringify({ target_audience: "小家庭" }, null, 2), "utf8");
  fs.writeFileSync(path.join(campDir, "drafts", "copy_main.md"), "原本安全文案 https://nordic-roast.example/box", "utf8");
  fs.writeFileSync(path.join(campDir, "drafts", "master_hero_safe.md"), "故事母本 Safe：北歐烘焙體驗盒，把不同產區風味整理成可在家比較的體驗。", "utf8");
  fs.writeFileSync(path.join(campDir, "drafts", "copy_comic.md"), "四格漫畫：起承轉合。", "utf8");
  fs.writeFileSync(
    path.join(campDir, "artifacts", "02b_positioning.json"),
    JSON.stringify({ product_id: "prod_starter_box", target_segment: "小家庭", positioning_statement: "清楚可核對", top_objections: [] }, null, 2),
    "utf8",
  );
  fs.writeFileSync(
    path.join(campDir, "artifacts", "02a_macro_market.json"),
    JSON.stringify({ market_summary: "測試", competitors: [], swot: { strengths: [], weaknesses: [], opportunities: [], threats: [] }, gaps: [], report_path: "drafts/macro.md", mental_gap: "缺可比較體驗盒" }, null, 2),
    "utf8",
  );
  fs.writeFileSync(
    path.join(campDir, "artifacts", "03_campaign_plan.json"),
    JSON.stringify({ product_id: "prod_starter_box", primary_axis: "use_case", funnel_stages: ["曝光"], channels: [], assets: [], report_path: "drafts/plan.md", hooks: [{ angle: "原切角" }], creative_brief: {} }, null, 2),
    "utf8",
  );
  fs.writeFileSync(
    path.join(campDir, "artifacts", "04_copy_bundle.json"),
    JSON.stringify(
      {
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
          },
          {
            item_id: "comic_1",
            channel: "instagram",
            carrier_type: "comic_4panel",
            content_path: "drafts/copy_comic.md",
            derived_from_master_id: "master_hero_safe",
            panels: [
              { panel_no: 1, beat: "起", scene_visual: "展會後飯店桌面", caption: "一疊名片", dialogue_or_vo: "今晚先整理" },
              { panel_no: 2, beat: "承", scene_visual: "手機通訊錄", caption: "名字想不起來", dialogue_or_vo: "我記得他懂風味" },
              { panel_no: 3, beat: "轉", scene_visual: "抽屜堆滿名片", caption: "機會流失", dialogue_or_vo: "那條線被別人先用掉" },
              { panel_no: 4, beat: "合", scene_visual: "體驗盒頁面", caption: "用一句話找回", dialogue_or_vo: "現在就試" },
            ],
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(
    path.join(campDir, "drafts", "05_art_brief.md"),
    "# 視覺構想\n\n海報與四格漫畫 Art Brief（M7B fixture）。",
    "utf8",
  );
  const visualDir = path.join(campDir, "artifacts", "visual");
  fs.mkdirSync(visualDir, { recursive: true });
  fs.writeFileSync(
    path.join(visualDir, "brief_poster_background.png"),
    generateMockPng(1080, 1350, ["#090a0e", "#101216", "#52f0be"]),
  );
  fs.writeFileSync(
    path.join(visualDir, "brief_poster_final.png"),
    generateMockPng(1080, 1350, ["#090a0e", "#181b1f", "#52f0be"]),
  );
  fs.writeFileSync(
    path.join(visualDir, "brief_comic_background.png"),
    generateMockPng(1080, 1080, ["#101216", "#181b1f", "#eec469"]),
  );
  fs.writeFileSync(
    path.join(visualDir, "brief_comic_final.png"),
    generateMockPng(1080, 1080, ["#090a0e", "#52f0be", "#eec469"]),
  );
  for (let i = 0; i < 4; i += 1) {
    fs.writeFileSync(
      path.join(visualDir, `brief_comic_panel_${i + 1}.png`),
      generateMockPng(540, 540, [
        ["#0f172a", "#52f0be", "#eec469"],
        ["#1e293b", "#60a5fa", "#f472b6"],
        ["#312e81", "#a78bfa", "#fbbf24"],
        ["#3f1d2e", "#fb7185", "#34d399"],
      ][i]!),
    );
  }
  fs.writeFileSync(
    path.join(campDir, "artifacts", "05_art_brief.json"),
    JSON.stringify(
      {
        report_path: "drafts/05_art_brief.md",
        brief_items: [
          {
            brief_id: "brief_poster",
            source_copy_ref: "drafts/copy_main.md",
            asset_type: "poster",
            render_strategy: "hybrid_bg_plus_layout",
            aspect_ratio: "4:5",
            dimensions: { width: 1080, height: 1350 },
            layout_grammar: {
              family: "full_bleed_scrim",
              alignment: "left",
              surface_style: "dark_glass",
              accent_variant: "primary",
              badge_position: "top_left",
            },
            visual_concept: {
              subject: "北歐烘焙咖啡體驗盒",
              mood: "冷靜專業",
              color_palette: ["#090a0e", "#52f0be"],
              negative_constraints: ["不可出現亂碼"],
              safe_zone_top_pct: 8,
              safe_zone_bottom_pct: 12,
            },
            typography_overlay: {
              enabled: true,
              headline: "把不同產區的風味帶回家。",
              subheadline: "每盒 4 款 20g 單品咖啡豆，附風味卡與沖煮建議。",
              cta_badge: "查看體驗盒",
              show_logo: true,
            },
            selling_axis: "use_case",
            derived_from_master_id: "master_hero_safe",
            source_item_id: "social_1",
          },
          {
            brief_id: "brief_comic",
            source_copy_ref: "drafts/copy_comic.md",
            asset_type: "comic_4panel",
            render_strategy: "hybrid_bg_plus_layout",
            aspect_ratio: "1:1",
            dimensions: { width: 1080, height: 1080 },
            layout_grammar: {
              family: "comic_4panel_grid",
              alignment: "center",
              surface_style: "dark_glass",
              accent_variant: "primary",
              badge_position: "top_left",
            },
            visual_concept: {
              subject: "四格漫畫：整理名片到找回機會",
              mood: "溫暖真實",
              color_palette: ["#090a0e", "#52f0be", "#eec469"],
              negative_constraints: ["不可出現亂碼"],
              safe_zone_top_pct: 8,
              safe_zone_bottom_pct: 10,
            },
            typography_overlay: {
              enabled: true,
              headline: "名片整理，也能找回下一條機會。",
              subheadline: "四格漫畫分鏡",
              cta_badge: "查看體驗盒",
              show_logo: true,
            },
            selling_axis: "use_case",
            derived_from_master_id: "master_hero_safe",
            source_item_id: "comic_1",
            comic_panels: [
              { panel_no: 1, beat: "起", scene_visual: "展會後飯店桌面", caption: "一疊名片", dialogue_or_vo: "今晚先整理" },
              { panel_no: 2, beat: "承", scene_visual: "手機通訊錄", caption: "名字想不起來", dialogue_or_vo: "我記得他懂風味" },
              { panel_no: 3, beat: "轉", scene_visual: "抽屜堆滿名片", caption: "機會流失", dialogue_or_vo: "那條線被別人先用掉" },
              { panel_no: 4, beat: "合", scene_visual: "體驗盒頁面", caption: "用一句話找回", dialogue_or_vo: "現在就試" },
            ],
            storyboard_bridge: {
              storyboard_id: "sb_brief_comic",
              music_style: "溫暖木吉他",
              shots: [{ shot_id: "shot_1", duration_sec: 2, prompt_zh: "展會後飯店桌面與一疊名片" }],
            },
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(
    path.join(campDir, "artifacts", "05_production_manifest.json"),
    JSON.stringify(
      {
        campaign_id: "camp-phase3",
        generated_at: "2026-12-21T00:00:00.000Z",
        items: [
          {
            brief_id: "brief_poster",
            asset_type: "poster",
            is_mock_placeholder: true,
            master_id: "master_hero_safe",
            derived_from_master_id: "master_hero_safe",
            item_id: "social_1",
            source_item_id: "social_1",
            initial_strategy: "hybrid_bg_plus_layout",
            final_strategy: "hybrid_bg_plus_layout",
            generator_adapter: "image-mock+layout-playwright",
            background_path: "artifacts/visual/brief_poster_background.png",
            final_path: "artifacts/visual/brief_poster_final.png",
            width: 1080,
            height: 1350,
            aspect_ratio: "4:5",
            fallback_triggered: false,
            vlm_verdict: "PASS",
            vlm_tags: ["chinese_text_ok", "contrast_ok"],
            vlm_summary: "文字清晰，主體完整。",
            vlm_score: 92,
            vlm_issues: [{ severity: "info", message: "安全區配置良好。" }],
            vlm_flags: { text_artifact_detected: false, contrast_ok: true, subject_occluded: false },
            attempts: 1,
            media_units: 1,
            estimated_usd: 0,
          },
          {
            brief_id: "brief_comic",
            asset_type: "comic_4panel",
            is_mock_placeholder: false,
            panel_paths: [
              "artifacts/visual/brief_comic_panel_1.png",
              "artifacts/visual/brief_comic_panel_2.png",
              "artifacts/visual/brief_comic_panel_3.png",
              "artifacts/visual/brief_comic_panel_4.png",
            ],
            master_id: "master_hero_safe",
            derived_from_master_id: "master_hero_safe",
            item_id: "comic_1",
            source_item_id: "comic_1",
            initial_strategy: "hybrid_bg_plus_layout",
            final_strategy: "hybrid_bg_plus_layout",
            generator_adapter: "image-minimax+layout-playwright",
            background_path: "artifacts/visual/brief_comic_background.png",
            final_path: "artifacts/visual/brief_comic_final.png",
            width: 1080,
            height: 1080,
            aspect_ratio: "1:1",
            fallback_triggered: false,
            vlm_verdict: "PASS",
            vlm_tags: ["chinese_text_ok", "comic_panels_ok"],
            vlm_summary: "四格分鏡清楚，對話氣泡可讀。",
            vlm_score: 90,
            vlm_issues: [],
            vlm_flags: { text_artifact_detected: false, contrast_ok: true, subject_occluded: false },
            attempts: 1,
            media_units: 1,
            estimated_usd: 0,
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );
  const stages: Record<string, unknown> = {
    S0_CATALOG: { status: "approved", role: "site-crawler", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
    S1A_PM_MACRO: { status: "approved", role: "pm-macro", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
    S1B_PM_PRODUCT: { status: "approved", role: "pm-product", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
    S2_STRATEGY: { status: "approved", role: "strategist", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
    S3_COPY: { status: "waiting_gate", role: "copywriter", artifact: "04_copy_bundle.json", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: { "drafts/copy_main.md": "x" }, output_paths: ["drafts/copy_main.md"], gate_history: [], revision_notes: [] },
    S4_CREATIVE: { status: "approved", role: "art-director", artifact: "05_art_brief.json", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: { "artifacts/05_art_brief.json": "x", "drafts/05_art_brief.md": "x" }, output_paths: ["artifacts/05_art_brief.json", "drafts/05_art_brief.md"], gate_history: [], revision_notes: [] },
    S5_PRODUCTION: { status: "waiting_gate", role: "visual-production", artifact: "05_production_manifest.json", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: { "artifacts/05_production_manifest.json": "x" }, output_paths: ["artifacts/05_production_manifest.json", "artifacts/visual/brief_poster_background.png", "artifacts/visual/brief_poster_final.png", "artifacts/visual/brief_comic_background.png", "artifacts/visual/brief_comic_final.png"], gate_history: [], revision_notes: [] },
    S6_VAULT: { status: "pending", role: "asset-indexer", attempts: 0, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
  };
  fs.writeFileSync(
    path.join(campDir, "campaign_state.json"),
    JSON.stringify({ schema_version: 1, campaign_id: "camp-phase3", name: "2026 春季體驗盒", tenant_id: "demo-tenant", brand_id: "nordic-roast", mode: "pro", pipeline_id: "full-launch", created_at: "2026-12-21T00:00:00.000Z", updated_at: "2026-12-21T00:00:00.000Z", inputs_snapshot: [], seed_contracts: [], stages }, null, 2),
    "utf8",
  );
}

async function main(): Promise<void> {
  fs.rmSync(shotsDir, { recursive: true, force: true });
  fs.mkdirSync(shotsDir, { recursive: true });
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mango-phase3-e2e-"));
  const tenantsRoot = path.join(tempRoot, "tenants");
  seedFixture(tenantsRoot);
  const configPath = path.join(tempRoot, "mkt.config.local.yaml");
  const baseConfig = fs.readFileSync(path.join(repoRoot, "mkt.config.yaml"), "utf8");
  fs.writeFileSync(configPath, `# e2e 註解保留驗證\n${baseConfig}`, "utf8");
  const credentialsPath = path.join(tempRoot, ".credentials.yaml");
  const modelCatalogCachePath = path.join(tempRoot, ".model-catalog.cache.json");
  const providerModelFetcher = (async () => ({
    status: 200,
    ok: true,
    json: async () => ({
      data: [
        { id: "deepseek-v4-flash" },
        { id: "deepseek-e2e-extra", name: "DeepSeek E2E Extra" },
      ],
    }),
  })) as unknown as typeof fetch;
  // deterministic harness responder（離線、無任何網路呼叫）：
  // 只為驗證 responder 注入接線；抗拒點屬 S1B/pm-product scope，市場缺口屬 S1A/pm-macro（v2 能力表）。
  const phase3HarnessResponder = async (input: Record<string, unknown>) => {
    const message = String(input.message ?? "");
    if (/抗拒|私訊|太貴|擔心/.test(message)) {
      return {
        ok: true,
        reply: "已辨識為客戶抗拒／私訊阻力，建議回填 S1B 抗拒點與拆彈邏輯。",
        proposal: {
          kind: "backfill_objection",
          title: "回填客戶抗拒點至 S1B",
          description: message.slice(0, 200),
          stage_id: "S1B_PM_PRODUCT",
          objection: message,
          response: "在產品頁與文案前置具體拆彈證據，降低購買門檻。",
        },
      };
    }
    if (/競品|低價|比較價格|市場缺口/.test(message)) {
      return {
        ok: true,
        reply: "已辨識為競品／市場位移情報，建議回填 S1A 市場總監的競品心智空缺。",
        proposal: {
          kind: "backfill_market_gap",
          title: "回填競品心智空缺至 S1A",
          description: message.slice(0, 200),
          stage_id: "S1A_PM_MACRO",
          mental_gap: message,
        },
      };
    }
    return { ok: true, reply: `（deterministic responder）已收到：${message.slice(0, 80)}` };
  };
  const handle = await startUiServer({
    tenantsRoot,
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
    harnessResponder: phase3HarnessResponder,
  });
  const browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), headless: true });
  const errors: string[] = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
    });
    page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));

    const overflow = async (label: string) => {
      const info = await page.evaluate(() => ({
        sw: document.documentElement.scrollWidth,
        iw: window.innerWidth,
        bodySw: document.body.scrollWidth,
      }));
      if (info.sw > info.iw || info.bodySw > info.iw) {
        throw new Error(`${label} 橫向溢出：${JSON.stringify(info)}`);
      }
    };

    // Home
    await page.goto(`${handle.url}/`, { waitUntil: "networkidle" });
    await page.waitForSelector(".topbar");
    if ((await page.locator(".topbar .topnav").count()) !== 0) {
      throw new Error("核心頁面導覽不應留在最上方 TopBar");
    }
    if ((await page.locator(".center-topbar .topnav").count()) !== 1) {
      throw new Error("中間欄頂部缺少核心頁面 Top Bar");
    }
    for (const label of ["Home", "Team", "Target", "Verify", "Assets"]) {
      const count = await page.locator(".center-topbar .topnav").getByText(label, { exact: true }).count();
      if (count < 1) throw new Error(`中間欄 Top Bar 缺少 ${label}`);
    }
    if ((await page.locator(".center-topbar .topnav").getByText("Workflow", { exact: true }).count()) !== 0) {
      throw new Error("Workflow 不應出現在核心頁面導覽");
    }
    if ((await page.locator(".center-workflow-bar #topWorkflowSel").count()) !== 1) {
      throw new Error("中間欄頂部缺少工作流選單");
    }
    const targetSelect = page.locator('#targetSel, select[aria-label="選擇行銷目標"]');
    if ((await targetSelect.count()) !== 1) throw new Error("TopBar 缺少行銷目標切換選單");
    const targetOptions = await targetSelect.locator("option").allTextContents();
    if (targetOptions.length < 1) throw new Error("TopBar 行銷目標選單沒有任何選項");
    if ((await page.locator(".new-flow-btn").count()) !== 1) throw new Error("TopBar 缺少新建快捷按鈕");
    const botCount = await page.locator(".bot-item").count();
    if (botCount !== 12) throw new Error(`左側角色數應為 12，實際 ${botCount}`);
    await page.waitForSelector("text=持續進化提案");
    const adoptBtn = page.locator(".card-evolution button").first();
    await adoptBtn.click();
    await page.waitForSelector("text=已進化", { timeout: 5000 });
    await overflow("Home");
    await page.screenshot({ path: path.join(shotsDir, "01-home.png") });

    // Target tree + honest role boundary
    await page.getByRole("link", { name: "Target", exact: true }).click();
    await page.waitForSelector("text=行銷目標（市場總監建立）");
    await page.waitForSelector("text=專案・執行配置與產出");
    await page.locator(".bot-item", { hasText: "文案設計" }).first().click();
    await page.waitForSelector("text=不負責建立 Target 標的");
    if ((await page.locator("text=儲存行銷目標").count()) > 0) {
      throw new Error("選中 copywriter 時不應顯示 Target 表單");
    }
    await page.screenshot({ path: path.join(shotsDir, "02-target-boundary.png") });
    await page.getByRole("button", { name: /切回市場總監/ }).click();
    await page.waitForSelector("text=儲存行銷目標");
    await overflow("Target");

    // Harness intel backfill
    await page.waitForSelector(".chat-input-wrap .assistant-model-trigger");
    if ((await page.locator('[data-testid="harness-card"]').count()) > 0) {
      throw new Error("AI 工作區上方仍顯示多餘的工作範圍說明卡");
    }
    const quickLabels = await page.locator(".quick-chip").allInnerTexts();
    const staleQuick = quickLabels.filter((label) => /沒磨豆機|大包豆子|99 元|超商聯名/.test(label));
    if (staleQuick.length > 0) throw new Error(`Harness 快捷仍含舊示範文案：${staleQuick.join("、")}`);
    // Target + pm-macro 的正確 scope：只允許 backfill_market_gap（抗拒點屬 S1B/pm-product，不在此套用）。
    await page.getByRole("button", { name: "競品動態" }).click();
    await page.waitForSelector(".proposal-card", { timeout: 5000 });
    const chatText = await page.locator(".chat-messages").innerText();
    if (/沒磨豆機|大包豆子|99 元|超商聯名/.test(chatText)) {
      throw new Error("Harness 快捷訊息仍含舊示範文案");
    }
    await page.getByRole("button", { name: /回填|套用/ }).last().click();
    await page.waitForSelector("text=已套用", { timeout: 5000 });
    const macroMarket = JSON.parse(
      fs.readFileSync(path.join(tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", "camp-phase3", "artifacts", "02a_macro_market.json"), "utf8"),
    ) as { mental_gap?: unknown };
    if (macroMarket.mental_gap === undefined || macroMarket.mental_gap === null || macroMarket.mental_gap === "") {
      throw new Error("Harness 回填未寫入 02a_macro_market.json mental_gap");
    }
    if (!fs.existsSync(path.join(tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", "camp-phase3", "intel_bank.json"))) {
      throw new Error("Harness 回填未寫入 intel_bank.json");
    }

    // 「抗拒點私訊」的正確 scope：Verify + S1B_PM_PRODUCT + pm-product（v2 能力表）。
    await page.getByRole("link", { name: "Verify", exact: true }).click();
    await page.waitForSelector('[data-verify-node="S1A_PM_MACRO"]');
    await page.locator('[data-verify-node="S1A_PM_MACRO"]').first().click();
    await page.getByRole("button", { name: "S1B 產品定位", exact: true }).click();
    await page.waitForSelector(".chat-input-wrap .assistant-model-trigger", { timeout: 10000 });
    await page.getByRole("button", { name: "抗拒點私訊" }).click();
    await page.waitForSelector(".proposal-card", { timeout: 5000 });
    await page.getByRole("button", { name: /回填|套用/ }).last().click();
    await page.waitForSelector("text=已套用", { timeout: 5000 });
    const positioning = JSON.parse(
      fs.readFileSync(path.join(tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", "camp-phase3", "artifacts", "02b_positioning.json"), "utf8"),
    ) as { top_objections?: unknown[] };
    if (!Array.isArray(positioning.top_objections) || positioning.top_objections.length === 0) {
      throw new Error("Harness 回填未寫入 positioning.top_objections");
    }

    // Workflow Always-On / Newsjacking (M8)
    await page.locator(".center-workflow-bar").getByRole("button", { name: /查看流程/ }).click();
    await page.waitForSelector("text=接棒流程", { timeout: 10000 });
    await page.getByRole("button", { name: /例行排程/ }).click();
    await page.waitForSelector("text=品牌編輯日曆與內容支柱", { timeout: 10000 });
    await page.waitForSelector("text=近 14 天反重複記憶庫", { timeout: 10000 });
    await page.waitForSelector("text=時事借勢雷達工作匣", { timeout: 10000 });
    await page.waitForSelector("text=每日時事借勢雷達", { timeout: 10000 });
    await page.waitForSelector("text=週一至週日 3H 排班表", { timeout: 10000 });
    await page.getByLabel("熱點標題").fill("產業趨勢報告出爐");
    await page.getByLabel("熱點摘要").fill("新品發表與市場變化觀察");
    await page.getByRole("button", { name: "試算借勢切角", exact: true }).click();
    await page.waitForSelector("text=通過，可產借勢母本草稿", { timeout: 10000 });
    const workflowLoopsText = await page.locator("main").innerText();
    if (
      !workflowLoopsText.includes("建議切角") ||
      !workflowLoopsText.includes("時事借勢") ||
      !workflowLoopsText.includes("實用價值與情緒共鳴")
    ) {
      throw new Error("Workflow 例行排程未顯示借勢試算結果或編輯日曆內容");
    }
    await overflow("Workflow 例行排程");
    await page.screenshot({ path: path.join(shotsDir, "07-workflow-always-on.png") });

    // Verify S3 M7A story master / derived grouping
    await page.getByRole("link", { name: "Verify", exact: true }).click();
    await page.waitForSelector('[data-verify-node="S3_COPY"]');
    await page.locator('[data-verify-node="S3_COPY"]').click();
    await page.waitForSelector("text=故事母本（Safe / Bold / Wild）", { timeout: 10000 });
    await page.waitForSelector("text=多載體派生資產", { timeout: 10000 });
    const s3GroupText = await page.locator("main").innerText();
    if (!s3GroupText.includes("master_hero_safe") || !s3GroupText.includes("四格漫畫兼分鏡")) {
      throw new Error("Verify S3 未顯示故事母本或四格漫畫派生");
    }
    await page.screenshot({ path: path.join(shotsDir, "04-verify-s3-m7a.png") });

    // Verify S4 comic_4panel storyboard preview
    await page.locator('[data-verify-node="S4_CREATIVE"]').click();
    await page.waitForSelector("text=四格分鏡預覽（2×2）", { timeout: 10000 });
    const s4Text = await page.locator("main").innerText();
    if (
      !s4Text.includes("來源母本：master_hero_safe") ||
      !s4Text.includes("四格漫畫") ||
      !s4Text.includes("已附影音分鏡銜接摘要")
    ) {
      throw new Error("Verify S4 未顯示四格分鏡、來源母本或影音銜接摘要");
    }

    // Verify S5 real image preview + VLM light
    await page.locator('[data-verify-node="S5_PRODUCTION"]').click();
    await page.waitForSelector("text=成品預覽與 VLM 品檢", { timeout: 10000 });
    await page.waitForSelector('img[alt*="成品預覽"]', { timeout: 10000 });
    await page.waitForSelector('a:has-text("第 1 格")', { timeout: 10000 });
    const s5Text = await page.locator("main").innerText();
    if (
      !s5Text.includes("VLM 通過") ||
      !s5Text.includes("四格漫畫") ||
      !s5Text.includes("來源母本：master_hero_safe") ||
      !s5Text.includes("文字清晰，主體完整。")
    ) {
      throw new Error("Verify S5 未顯示 VLM 燈號、載體標籤或品檢意見");
    }
    if (
      !s5Text.includes("測試佔位底圖（非真實生圖）") ||
      !s5Text.includes("真實生圖（MiniMax）＋排版") ||
      !s5Text.includes("第 1 格") ||
      !s5Text.includes("第 4 格")
    ) {
      throw new Error("Verify S5 未顯示真實／佔位徽章或四格原始插圖連結");
    }
    const previewLoaded = await page.locator('img[alt*="成品預覽"]').evaluateAll((imgs) =>
      imgs.every((img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0),
    );
    if (!previewLoaded) throw new Error("Verify S5 成品實圖預覽未成功載入");
    await page.screenshot({ path: path.join(shotsDir, "06-verify-s5-visual.png") });

    // Verify S7 funnel diagnose
    await page.waitForSelector('[data-verify-node="S7"]');
    if ((await page.locator('[data-verify-node="S0_CATALOG"]').count()) < 1) {
      throw new Error("Verify 進度軌缺少 S0_CATALOG 節點");
    }
    await page.locator('[data-verify-node="S7"]').click();
    await page.waitForSelector("text=漏斗斷點歸因");
    await page.getByRole("button", { name: "情境 A", exact: true }).click();
    await page.getByRole("button", { name: /診斷並回灌工單/ }).click();
    await page.waitForSelector("text=工單已回灌至負責關卡", { timeout: 5000 });
    const funnelFile = path.join(tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", "camp-phase3", "artifacts", "07_funnel_attribution.json");
    if (!fs.existsSync(funnelFile)) throw new Error("S7 未落盤 07_funnel_attribution.json");
    const state = JSON.parse(fs.readFileSync(path.join(tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", "camp-phase3", "campaign_state.json"), "utf8")) as { stages: Record<string, Record<string, unknown>> };
    if (!state.stages.S3_COPY?.needs_attention) throw new Error("S7 診斷未寫入 S3 待處理標記");
    await overflow("Verify S7");
    await page.screenshot({ path: path.join(shotsDir, "03-verify-s7.png") });

    // Assets Story Master Tree
    await page.getByRole("link", { name: "Assets", exact: true }).click();
    await page.waitForSelector("text=資產血緣樹（Story Master Tree）", { timeout: 10000 });
    await page.getByRole("button", { name: "資產血緣樹（Story Master Tree）" }).click();
    await page.waitForSelector("text=master_hero_safe", { timeout: 10000 });
    const treeText = await page.locator("main").innerText();
    if (!treeText.includes("四格漫畫兼分鏡") || !treeText.includes("視角：實戰派")) {
      throw new Error("Assets 血緣樹未顯示派生載體或視角標籤");
    }
    await page.screenshot({ path: path.join(shotsDir, "05-assets-tree.png") });

    // Setup sidebar dim + real backup
    await page.getByRole("button", { name: "系統設定與備份" }).click();
    await page.waitForSelector("text=系統設定為全域範圍；點角色會切至 Team");
    const railClass = await page.locator("#leftRail").getAttribute("class");
    if (!railClass?.includes("rail-dimmed")) throw new Error("Setup 左側欄未淡化");
    await page.getByLabel("備份備註").fill("e2e snapshot");
    await page.getByRole("button", { name: "立即建立備份" }).click();
    await page.waitForSelector("text=已建立備份", { timeout: 5000 });
    const backupsDir = path.join(tenantsRoot, "_backups");
    const backupFiles = fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir).filter((f) => f.endsWith(".json")) : [];
    if (backupFiles.length === 0) throw new Error("Setup 未建立真實備份快照");
    await overflow("Setup");

    // M10A Setup 模型與供應商：DSH 式新增供應商 → 取得模型 → 儲存
    await page.getByRole("button", { name: "模型與供應商", exact: true }).click();
    await page.waitForSelector("text=填入各供應商的 API Key", { timeout: 10000 });
    await page.getByRole("button", { name: "＋ 新增模型供應商" }).click();
    await page.locator(".provider-editor-add").waitFor({ state: "visible" });
    const secret = "sk-e2e-secret-1234567890";
    await page.getByLabel("API Key").fill(secret);
    await page.getByRole("button", { name: "取得可用模型" }).click();
    await page.waitForSelector("text=請勾選要開放的模型", { timeout: 5000 });
    await page.locator(".provider-model-row", { hasText: "deepseek-v4-flash" }).locator("input[type=checkbox]").check();
    await page.locator(".provider-model-row", { hasText: "deepseek-e2e-extra" }).locator("input[type=checkbox]").check();
    await page.locator(".provider-editor-add").getByRole("button", { name: "新增供應商", exact: true }).click();
    await page.locator(".provider-row-card", { hasText: "DeepSeek" }).waitFor({ state: "visible", timeout: 8000 });
    const setupText = await page.locator("main").innerText();
    if (setupText.includes(secret)) throw new Error("Setup 頁面洩漏明文 API 金鑰");
    if (!setupText.includes("已新增供應商「DeepSeek」")) throw new Error("Setup 未顯示新增供應商結果");
    if (!fs.existsSync(credentialsPath)) throw new Error("M10A 未寫入隔離憑證檔");
    if (process.platform !== "win32" && (fs.statSync(credentialsPath).mode & 0o777) !== 0o600) {
      throw new Error("M10A 憑證檔權限不是 0o600");
    }
    if (!fs.readFileSync(configPath, "utf8").includes("# e2e 註解保留驗證")) {
      throw new Error("M10A 寫回設定時未保留 YAML 註解");
    }
    // AI 助理模型設定位置：右側 AI 工作區底部 composer（與 DSH 相同），不在 Setup 頁。
    if ((await page.locator('[data-testid="setup-assistant-model"]').count()) > 0) {
      throw new Error("AI 助理模型設定不應留在 Setup 頁");
    }
    const assistantTrigger = page.locator(".assistant-model-trigger");
    await assistantTrigger.waitFor({ state: "visible", timeout: 8000 });
    await assistantTrigger.click();
    await page.locator(".assistant-model-menu-row", { hasText: "模型" }).first().click();
    await page.locator(".assistant-model-option", { hasText: "DeepSeek E2E Extra" }).click();
    await page.waitForFunction(
      () => document.querySelector(".assistant-model-trigger")?.textContent?.includes("DeepSeek E2E Extra"),
      null,
      { timeout: 8000 },
    );
    await page.screenshot({ path: path.join(shotsDir, "08-setup-provider-center.png") });

    // Team 角色編輯：明確 model binding（無跟隨全域選項）、能力提示與跳轉
    await page.getByRole("link", { name: "Team", exact: true }).click();
    await page.waitForSelector("text=模型設定", { timeout: 10000 });
    const teamModelSelect = page.locator('select[aria-label="角色模型（供應商 / 模型）"]');
    if ((await teamModelSelect.count()) !== 1) {
      throw new Error("Team 缺少角色模型選擇器（ModelBindingPicker）");
    }
    const selectedRoleModel = await teamModelSelect.locator("option:checked").textContent();
    if (!selectedRoleModel || !selectedRoleModel.includes("claude-sonnet-4-5")) {
      throw new Error(`Team 未顯示角色明確 model_binding：${selectedRoleModel}`);
    }
    const teamText = await page.locator("main").innerText();
    if (/跟隨全域|follow global/i.test(teamText)) {
      throw new Error("Team 出現了禁止的跟隨全域選項文案");
    }
    if (!teamText.includes("全域模型範本") || !teamText.includes("只複製")) {
      throw new Error("Team 缺少只複製不連動的全域模型範本區塊");
    }
    if ((await page.getByRole("button", { name: "前往 Setup 設定供應商與模型" }).count()) < 1) {
      throw new Error("Team 缺少前往 Setup 設定供應商與模型按鈕");
    }

    // M10B Pi 底座裝配
    await page.goto(`${handle.url}/setup?tab=harness`, { waitUntil: "networkidle" });
    await page.waitForSelector("text=Pi 底座裝配", { timeout: 10000 });
    await page.waitForSelector("text=一鍵底座範本（4）", { timeout: 10000 });
    for (const layerLabel of ["Core（不可關閉）", "Context（情境與記憶）", "Gates（品檢與閘門）", "Tools（工具鏈）", "Resilience（韌性）"]) {
      if ((await page.getByText(layerLabel, { exact: true }).count()) < 1) {
        throw new Error(`Pi 底座裝配缺少能力層：${layerLabel}`);
      }
    }
    await page.getByRole("button", { name: /極速社群貼文模式/ }).click();
    await page.getByRole("button", { name: "儲存裝配", exact: true }).click();
    await page.waitForSelector("text=已儲存 Pi 底座裝配", { timeout: 5000 });
    const harnessFile = path.join(tenantsRoot, "demo-tenant", "overrides", "harness.yaml");
    if (!fs.existsSync(harnessFile)) throw new Error("M10B 未寫入租戶 harness.yaml");
    const harnessRaw = fs.readFileSync(harnessFile, "utf8");
    if (!harnessRaw.includes("fast-social-sprint")) throw new Error("M10B harness.yaml 未套用所選範本");
    await page.screenshot({ path: path.join(shotsDir, "09-setup-harness-assembly.png") });

    await page.goto(`${handle.url}/workflow`, { waitUntil: "networkidle" });
    await page.waitForSelector("text=Pi 底座：極速社群貼文模式（工作空間覆寫）", { timeout: 10000 });
    if ((await page.getByRole("button", { name: "調整底座" }).count()) < 1) {
      throw new Error("Workflow 缺少調整底座按鈕");
    }
    await overflow("Workflow harness pill");

    // Reload SPA routes directly
    for (const route of ["/team", "/target", "/workflow", "/verify", "/assets", "/new", "/setup"]) {
      const resp = await page.goto(`${handle.url}${route}`, { waitUntil: "networkidle" });
      if (!resp || resp.status() !== 200) throw new Error(`SPA 直接載入 ${route} 失敗：${resp?.status()}`);
      await page.waitForSelector(".topbar");
      const bodyText = await page.locator("#centerCanvas").innerText();
      if (bodyText.includes("找不到這個頁面")) throw new Error(`${route} 顯示 404`);
      await overflow(route);
    }

    // Unknown campaign URL: friendly empty state and no repeated 404 console errors
    await page.goto(`${handle.url}/campaigns/demo-tenant/nordic-roast/unknown-campaign-id`, {
      waitUntil: "networkidle",
    });
    await page.waitForSelector("text=找不到這個專案");
    await page.waitForSelector("text=前往 Target 建立／切換專案");
    await overflow("Verify unknown campaign");

    if (errors.length > 0) {
      throw new Error(`E2E 出現 console/page error：\n${errors.join("\n")}`);
    }
    console.log("PHASE3_E2E_PASS", JSON.stringify({ shotsDir, screenshots: ["01-home.png", "02-target-boundary.png", "03-verify-s7.png", "04-verify-s3-m7a.png", "05-assets-tree.png", "06-verify-s5-visual.png", "07-workflow-always-on.png", "08-setup-provider-center.png", "09-setup-harness-assembly.png"], backupFiles: backupFiles.length }));
  } finally {
    await browser.close();
    await handle.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
