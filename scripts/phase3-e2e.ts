import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { startUiServer } from "../ui/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const shotsDir = "/tmp/mango-pi-phase3-shots";
const executablePath =
  "/Users/kaecer/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";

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
    JSON.stringify({ copy_items: [{ content_path: "drafts/copy_main.md", channel: "threads", carrier_type: "social_post" }] }, null, 2),
    "utf8",
  );
  const stages: Record<string, unknown> = {
    S0_CATALOG: { status: "approved", role: "site-crawler", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
    S1A_PM_MACRO: { status: "approved", role: "pm-macro", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
    S1B_PM_PRODUCT: { status: "approved", role: "pm-product", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
    S2_STRATEGY: { status: "approved", role: "strategist", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
    S3_COPY: { status: "waiting_gate", role: "copywriter", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: { "drafts/copy_main.md": "x" }, output_paths: ["drafts/copy_main.md"], gate_history: [], revision_notes: [] },
    S4_CREATIVE: { status: "pending", role: "art-director", attempts: 0, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
    S5_PRODUCTION: { status: "pending", role: "visual-production", attempts: 0, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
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
  const handle = await startUiServer({
    tenantsRoot,
    registryDir: path.join(repoRoot, "registry"),
    port: 0,
    hostname: "127.0.0.1",
    serveSpa: true,
    spaDistDir: path.join(repoRoot, "ui", "web", "dist"),
  });
  const browser = await chromium.launch({ executablePath, headless: true });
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
    for (const label of ["Home", "Team", "Target", "Workflow", "Verify", "Assets"]) {
      const count = await page.locator(".topnav").getByText(label, { exact: true }).count();
      if (count < 1) throw new Error(`TopBar 缺少 ${label}`);
    }
    const brandSelect = page.locator('#brandSel, select[aria-label="選擇品牌"]');
    if ((await brandSelect.count()) !== 1) throw new Error("TopBar 缺少品牌切換選單");
    const brandOptions = await brandSelect.locator("option").allTextContents();
    if (brandOptions.length < 1) throw new Error("TopBar 品牌選單沒有任何品牌選項");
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
    await page.waitForSelector("text=父層・標的");
    await page.waitForSelector("text=子層・專案名稱容器");
    await page.locator(".bot-item", { hasText: "文案設計" }).first().click();
    await page.waitForSelector("text=不負責建立 Target 標的");
    if ((await page.locator("text=儲存父層標的").count()) > 0) {
      throw new Error("選中 copywriter 時不應顯示 Target 表單");
    }
    await page.screenshot({ path: path.join(shotsDir, "02-target-boundary.png") });
    await page.getByRole("button", { name: /切回市場總監/ }).click();
    await page.waitForSelector("text=儲存父層標的");
    await overflow("Target");

    // Harness intel backfill
    await page.waitForSelector('[data-testid="harness-card"]');
    const harnessText = await page.locator('[data-testid="harness-card"]').innerText();
    if (!harnessText.includes("模型槽") || !harnessText.includes("硬邊界")) {
      throw new Error("Harness 邊界卡缺少欄位");
    }
    const quickLabels = await page.locator(".quick-chip").allInnerTexts();
    const staleQuick = quickLabels.filter((label) => /沒磨豆機|大包豆子|99 元|超商聯名/.test(label));
    if (staleQuick.length > 0) throw new Error(`Harness 快捷仍含舊示範文案：${staleQuick.join("、")}`);
    await page.getByRole("button", { name: "抗拒點私訊" }).click();
    await page.waitForSelector(".proposal-card", { timeout: 5000 });
    const chatText = await page.locator(".chat-messages").innerText();
    if (/沒磨豆機|大包豆子|99 元|超商聯名/.test(chatText)) {
      throw new Error("Harness 快捷訊息仍含舊示範文案");
    }
    await page.getByRole("button", { name: /回填至中間欄參數/ }).last().click();
    await page.waitForSelector("text=已套用至畫布", { timeout: 5000 });
    const positioning = JSON.parse(
      fs.readFileSync(path.join(tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", "camp-phase3", "artifacts", "02b_positioning.json"), "utf8"),
    ) as { top_objections?: unknown[] };
    if (!Array.isArray(positioning.top_objections) || positioning.top_objections.length === 0) {
      throw new Error("Harness 回填未寫入 positioning.top_objections");
    }
    if (!fs.existsSync(path.join(tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", "camp-phase3", "intel_bank.json"))) {
      throw new Error("Harness 回填未寫入 intel_bank.json");
    }

    // Verify S7 funnel diagnose
    await page.getByRole("link", { name: "Verify", exact: true }).click();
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

    // Reload SPA routes directly
    for (const route of ["/team", "/target", "/workflow", "/verify", "/assets", "/setup"]) {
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
    console.log("PHASE3_E2E_PASS", JSON.stringify({ shotsDir, screenshots: ["01-home.png", "02-target-boundary.png", "03-verify-s7.png"], backupFiles: backupFiles.length }));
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
