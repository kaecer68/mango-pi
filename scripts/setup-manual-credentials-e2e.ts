/**
 * Setup 手動憑證流程隔離 E2E（ModelProviderCenter）。
 *
 * 執行：`npx tsx scripts/setup-manual-credentials-e2e.ts`
 * - 零污染：mkdtemp 暫存 tenant／config／credentials／model catalog cache；不讀真實 .env、mkt.config.local.yaml
 *   或 mango-pi-clients 實體租戶。
 * - 完全離線：注入 mock providerModelFetcher（只認得 fake URL 與 fake key），
 *   任何非預期 URL 或非有效 key 都只回 mock 錯誤，不呼叫任何真實 provider API。
 * - 流程：新增供應商 → 輸入 API Key → 驗證憑證取得最新模型（無效 key 顯示錯誤、不顯示模型）
 *   → 勾選儲存 → Team 角色選單出現該模型 → 編輯供應商重新驗證並改選模型
 *   → 刪除設定（logout）後從 configured 移除、供應商底座回到目錄可重新加入
 *   → 自訂模型 API 分支新增／刪除／同名重新加入。
 * - 成功輸出：`SETUP_MANUAL_CREDENTIALS_E2E_PASS {json}`；失敗輸出 SETUP_MANUAL_CREDENTIALS_E2E_FAIL 並 exit 1。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import type { Browser, Page } from "playwright-core";
import { chromium } from "playwright-core";
import { startUiServer } from "../ui/server";
import { findChromiumExecutable } from "../adapters/layout/layout-playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const shotsDir = "/tmp/mango-pi-setup-credentials-shots";
const TENANT = "demo-tenant";
const DEEPSEEK_ID = "deepseek";
const DEEPSEEK_LIVE_URL = "https://api.deepseek.com/models";
const CUSTOM_NAME = "E2E Gateway";
const CUSTOM_ID = "custom-e2e-gateway";
const CUSTOM_BASE_URL = "https://gateway.e2e.test/v1";
const CUSTOM_LIVE_URL = `${CUSTOM_BASE_URL}/models`;
const CONFIG_COMMENT = "Setup 手動憑證 e2e 註解保留驗證";

// 每次執行產生隨機 fake key（永不印出明文；只做相等比較與遮蔽檢查）。
const RUN_ID = crypto.randomBytes(4).toString("hex");
const KEYS = {
  add: `sk-e2e-add-${RUN_ID}-valid`,
  edit: `sk-e2e-edit-${RUN_ID}-valid`,
  readd: `sk-e2e-readd-${RUN_ID}-valid`,
  custom: `sk-e2e-custom-${RUN_ID}-valid`,
  customReadd: `sk-e2e-custom2-${RUN_ID}-valid`,
  invalid: `sk-e2e-invalid-${RUN_ID}`,
} as const;
const ALL_KEYS: string[] = Object.values(KEYS);

interface LiveModel {
  id: string;
  display_name: string;
}

const LIVE_MODELS: Record<string, LiveModel[]> = {
  [KEYS.add]: [
    { id: "e2e-live-alpha", display_name: "E2E Live Alpha" },
    { id: "e2e-live-beta", display_name: "E2E Live Beta" },
  ],
  [KEYS.edit]: [
    { id: "e2e-live-alpha", display_name: "E2E Live Alpha" },
    { id: "e2e-live-beta", display_name: "E2E Live Beta" },
    { id: "e2e-live-gamma", display_name: "E2E Live Gamma" },
  ],
  [KEYS.readd]: [
    { id: "e2e-readd-delta", display_name: "E2E Readded Delta" },
  ],
  [KEYS.custom]: [
    { id: "gateway-model-1", display_name: "Gateway Model 1" },
  ],
  [KEYS.customReadd]: [
    { id: "gateway-model-2", display_name: "Gateway Model 2" },
  ],
};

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
  intervalMs = 40,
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

function sha256File(file: string): string | null {
  return fs.existsSync(file) ? sha256Text(fs.readFileSync(file, "utf8")) : null;
}

function writeText(file: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", ...(mode !== undefined ? { mode } : {}) });
  fs.renameSync(tmp, file);
  if (mode !== undefined) {
    try {
      fs.chmodSync(file, mode);
    } catch {
      // chmod may be unavailable on some platforms
    }
  }
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function assertNoPlainKey(text: string, label: string): void {
  for (const key of ALL_KEYS) {
    assert.ok(!text.includes(key), `${label}：不得出現明文 API Key`);
  }
}

/** 畫面上唯一允許持有明文 key 的位置是密碼輸入框本身（值屬性）；其餘文字／屬性皆不得外洩。 */
async function assertKeyOnlyInPasswordInput(page: Page, key: string, label: string): Promise<void> {
  const result = await page.evaluate((secret) => {
    const passwordInputs = new Set(
      Array.from(document.querySelectorAll('input[type="password"]')),
    );
    const leaks: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if ((walker.currentNode.textContent ?? "").includes(secret)) leaks.push("text");
    }
    for (const el of Array.from(document.querySelectorAll("*"))) {
      if (passwordInputs.has(el as HTMLInputElement)) continue;
      for (const attr of Array.from(el.attributes)) {
        if (attr.value.includes(secret)) leaks.push(`${el.tagName}[${attr.name}]`);
      }
    }
    return {
      innerTextHas: (document.body.innerText ?? "").includes(secret),
      leaks,
    };
  }, key);
  assert.equal(result.innerTextHas, false, `${label}：visible innerText 不得出現明文 API Key`);
  assert.equal(result.leaks.length, 0, `${label}：明文 API Key 出現在非密碼輸入框位置 ${JSON.stringify(result.leaks)}`);
}

// ── 隔離 fixture（暫存 config / credentials / tenants）────────────────

const FAKE_CONFIG = `# ${CONFIG_COMMENT}
version: 1
defaults:
  model_alias: reasoning-high
  max_auto_revisions: 2
  skills_dirs:
    - registry/skills
model_aliases:
  reasoning-high:
    provider: deepseek
    model: e2e-live-alpha
    thinking: high
  creative-copy:
    provider: deepseek
    model: e2e-live-beta
    thinking: low
  balanced:
    provider: deepseek
    model: e2e-live-alpha
    thinking: medium
  fast-cheap:
    provider: deepseek
    model: e2e-readd-delta
    thinking: 'off'
  vision-qa:
    provider: deepseek
    model: e2e-live-gamma
    thinking: medium
providers: {}
assistant_model:
  provider: deepseek
  model: e2e-live-alpha
  thinking: low
image_adapter: image-mock
image_model: mock-gradient
`;

const FAKE_CREDENTIALS = `version: 1
providers: {}
`;

interface Fixture {
  tempRoot: string;
  tenantsRoot: string;
  configPath: string;
  credentialsPath: string;
  modelCatalogCachePath: string;
}

function buildFixture(): Fixture {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mango-setup-credentials-e2e-"));
  const tenantsRoot = path.join(tempRoot, "tenants");
  fs.mkdirSync(tenantsRoot, { recursive: true });
  fs.cpSync(path.join(repoRoot, "examples", "demo-tenant"), path.join(tenantsRoot, TENANT), {
    recursive: true,
  });
  const configPath = path.join(tempRoot, "mkt.config.local.yaml");
  writeText(configPath, FAKE_CONFIG);
  const credentialsPath = path.join(tempRoot, ".credentials.yaml");
  writeText(credentialsPath, FAKE_CREDENTIALS, 0o600);
  const modelCatalogCachePath = path.join(tempRoot, ".model-catalog.cache.json");
  return { tempRoot, tenantsRoot, configPath, credentialsPath, modelCatalogCachePath };
}

// ── Mock providerModelFetcher（不連外）──────────────────────────────

type KeyClass = "valid" | "invalid" | "missing" | "other";

interface FetcherCall {
  url: string;
  method: string;
  keyClass: KeyClass;
}

function mockResponse(status: number, body: unknown): Response {
  const text = JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => text,
  } as unknown as Response;
}

const fetcherCalls: FetcherCall[] = [];

const mockProviderFetcher = (async (input: any, init?: any) => {
  const url = String(input);
  const method = String(init?.method ?? "GET").toUpperCase();
  const headers = (init?.headers ?? {}) as Record<string, string>;
  const auth = headers.Authorization ?? headers.authorization ?? "";
  const key = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
  const keyClass: KeyClass = LIVE_MODELS[key]
    ? "valid"
    : key === KEYS.invalid
      ? "invalid"
      : key
        ? "other"
        : "missing";
  fetcherCalls.push({ url, method, keyClass });
  if (url !== DEEPSEEK_LIVE_URL && url !== CUSTOM_LIVE_URL) {
    return mockResponse(500, { error: "unexpected_url" });
  }
  if (keyClass !== "valid") {
    return mockResponse(401, { error: "invalid_api_key" });
  }
  return mockResponse(200, { data: LIVE_MODELS[key] });
}) as unknown as typeof fetch;

// ── API helpers（直接向隔離 UI server 確認持久化狀態）────────────────

async function getJson(base: string, urlPath: string): Promise<any> {
  const res = await fetch(`${base}${urlPath}`);
  const text = await res.text();
  assert.equal(res.status, 200, `${urlPath} 應回 200，實際 ${res.status}`);
  return JSON.parse(text) as any;
}

async function getSnapshot(base: string): Promise<any> {
  return await getJson(base, "/api/setup/providers");
}

function snapshotProvider(snapshot: any, id: string): any {
  return (snapshot.providers ?? []).find((provider: any) => provider.id === id);
}

function enabledModelsFor(snapshot: any, providerId: string): string[] {
  return (snapshot.enabled_llm_models ?? [])
    .filter((option: any) => option.provider === providerId)
    .map((option: any) => option.model)
    .sort();
}

function readConfigYaml(configPath: string): any {
  return parseYaml(fs.readFileSync(configPath, "utf8")) as any;
}

function readCredentialsYaml(credentialsPath: string): any {
  return parseYaml(fs.readFileSync(credentialsPath, "utf8")) as any;
}

function assertNoKeyInStoredFiles(fixture: Fixture): void {
  for (const file of [fixture.configPath, fixture.modelCatalogCachePath]) {
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, "utf8");
    for (const key of ALL_KEYS) {
      assert.ok(!raw.includes(key), `${path.basename(file)} 不得含明文 API Key`);
    }
  }
}

// ── Playwright 追蹤與 DOM helpers ────────────────────────────────────

interface PageTracker {
  page: Page;
  consoleErrors: string[];
  pageErrors: string[];
  externalRequests: string[];
  setupSnapshotGets: number;
  apiResponseTexts: string[];
  pendingResponses: Array<Promise<void>>;
}

function attachPage(page: Page): PageTracker {
  const tracker: PageTracker = {
    page,
    consoleErrors: [],
    pageErrors: [],
    externalRequests: [],
    setupSnapshotGets: 0,
    apiResponseTexts: [],
    pendingResponses: [],
  };
  page.on("console", (msg) => {
    if (msg.type() === "error") tracker.consoleErrors.push(msg.text());
  });
  page.on("pageerror", (error: Error) => tracker.pageErrors.push(error.message));
  page.on("request", (request) => {
    const url = request.url();
    if (
      /^https?:\/\//i.test(url) &&
      !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(url)
    ) {
      tracker.externalRequests.push(url);
    }
  });
  page.on("response", (response) => {
    const url = response.url();
    if (!url.includes("/api/setup/providers")) return;
    const pathname = new URL(url).pathname;
    if (pathname === "/api/setup/providers" && response.request().method() === "GET") {
      tracker.setupSnapshotGets += 1;
    }
    tracker.pendingResponses.push(
      (async () => {
        try {
          tracker.apiResponseTexts.push(await response.text());
        } catch {
          // ignore body read failure
        }
      })(),
    );
  });
  return tracker;
}

async function drainResponses(tracker: PageTracker): Promise<void> {
  await Promise.all(tracker.pendingResponses);
}

async function gotoPage(page: Page, url: string): Promise<void> {
  const resp = await page.goto(url, { waitUntil: "domcontentloaded" });
  assert.ok(resp && resp.status() === 200, `頁面 ${url} 應回 200，實際 ${resp?.status()}`);
  await page.waitForSelector(".topbar", { timeout: 10000 });
}

async function shot(page: Page, name: string): Promise<void> {
  const file = path.join(shotsDir, `${name}.png`);
  await page.screenshot({ path: file });
  screenshots.push(file);
}

async function gotoSetupModels(page: Page, base: string): Promise<void> {
  await gotoPage(page, `${base}/setup?tab=models`);
  await page.waitForSelector(".provider-heading", { timeout: 10000 });
}

async function openAddDialog(page: Page): Promise<void> {
  await page.locator(".provider-add-row").click();
  await page.waitForSelector(".provider-editor", { timeout: 8000 });
  await page.waitForFunction(
    () => {
      const tab = document.querySelector('.provider-mode-tabs button[role="tab"][aria-selected="true"]');
      return Boolean(tab && (tab.textContent ?? "").includes("第三方模型供應商"));
    },
    undefined,
    { timeout: 5000 },
  );
}

async function readCatalogOptions(page: Page): Promise<Array<{ value: string; text: string }>> {
  return await page.evaluate(() => {
    const select = document.querySelector(".provider-editor select") as HTMLSelectElement | null;
    if (!select) return [];
    return Array.from(select.options).map((option) => ({
      value: option.value,
      text: (option.textContent ?? "").replace(/\s+/g, " ").trim(),
    }));
  });
}

async function selectCatalogProvider(page: Page, id: string): Promise<void> {
  await page.locator(".provider-editor select").first().selectOption(id);
  await page.waitForFunction(
    (expected) => {
      const select = document.querySelector(".provider-editor select") as HTMLSelectElement | null;
      return Boolean(select && select.value === expected);
    },
    id,
    { timeout: 5000 },
  );
}

async function fillApiKey(page: Page, key: string): Promise<void> {
  await page.locator('.provider-editor .provider-key-block input[type="password"]').fill(key);
}

async function clickFetchModels(page: Page): Promise<void> {
  await page.locator(".provider-editor .provider-models-head button").click();
}

interface ModelChoiceRow {
  id: string;
  name: string;
  checked: boolean;
}

async function readModelChoices(page: Page): Promise<ModelChoiceRow[]> {
  return await page.evaluate(() => {
    const norm = (value: string | null | undefined) =>
      String(value ?? "").replace(/\s+/g, " ").trim();
    return Array.from(
      document.querySelectorAll(".provider-editor .provider-model-row"),
    ).map((row) => {
      const checkbox = row.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
      const name = norm(row.querySelector(".provider-model-name")?.textContent);
      const id = norm(row.querySelector(".provider-model-id")?.textContent) || name;
      return { id, name, checked: Boolean(checkbox?.checked) };
    });
  });
}

async function setChoice(page: Page, modelId: string, checked: boolean): Promise<void> {
  const checkbox = page
    .locator(".provider-editor .provider-model-row", { hasText: modelId })
    .locator('input[type="checkbox"]');
  assert.equal(await checkbox.count(), 1, `模型列 ${modelId} 應唯一存在`);
  if ((await checkbox.isChecked()) !== checked) await checkbox.click();
}

async function waitChoices(page: Page, expectedIds: string[], label: string): Promise<void> {
  const expected = [...expectedIds].sort();
  await waitFor(
    async () => {
      const rows = await readModelChoices(page);
      return JSON.stringify(rows.map((row) => row.id).sort()) === JSON.stringify(expected);
    },
    label,
    8000,
  );
}

async function waitEditorClosed(page: Page, label: string): Promise<void> {
  await waitFor(async () => (await page.locator(".provider-editor").count()) === 0, label, 8000);
}

async function waitBannerGreen(page: Page, needle: string, label: string): Promise<void> {
  await waitFor(
    async () => {
      const banner = page.locator(".banner-green").first();
      if ((await banner.count()) === 0) return false;
      return normalizeText(await banner.innerText()).includes(needle);
    },
    label,
    8000,
  );
}

async function waitEditorError(page: Page, needle: string, label: string): Promise<string> {
  await waitFor(
    async () => {
      const banner = page.locator(".provider-editor .banner-red").first();
      if ((await banner.count()) === 0) return false;
      return normalizeText(await banner.innerText()).includes(needle);
    },
    label,
    8000,
  );
  return normalizeText(await page.locator(".provider-editor .banner-red").first().innerText());
}

async function waitEditorNote(page: Page, needle: string, label: string): Promise<string> {
  await waitFor(
    async () => {
      const note = page.locator(".provider-editor .provider-inline-note").first();
      if ((await note.count()) === 0) return false;
      return normalizeText(await note.innerText()).includes(needle);
    },
    label,
    8000,
  );
  return normalizeText(await page.locator(".provider-editor .provider-inline-note").first().innerText());
}

function providerCard(page: Page, nameOrId: string) {
  return page.locator(".provider-row-card", { hasText: nameOrId }).first();
}

async function teamRoleOptions(page: Page, base: string, tracker: PageTracker, roleRef: string): Promise<Array<{ value: string; text: string }>> {
  const beforeGets = tracker.setupSnapshotGets;
  await gotoPage(page, `${base}/team`);
  const item = page.locator(`.left-rail .bot-item[data-bot-id="${roleRef}"]`);
  await item.waitFor({ state: "visible", timeout: 10000 });
  await item.click();
  await page.waitForFunction(
    (ref) => Boolean(document.querySelector("#centerCanvas")?.textContent?.includes(`ref: ${ref}`)),
    roleRef,
    { timeout: 10000 },
  );
  await page.waitForSelector("#team-role-model-picker-model", { timeout: 10000 });
  // 等 TeamPage 的 GET /api/setup/providers 回應，避免把「尚未載入」誤判成「沒有模型」。
  await waitFor(
    () => tracker.setupSnapshotGets > beforeGets,
    "Team 取得 provider snapshot",
    8000,
  );
  // fixture config 有 5 個 model_aliases，snapshot 載入後 #team-template-slot 才會有選項。
  await page.waitForFunction(
    () => document.querySelectorAll("#team-template-slot option").length > 1,
    undefined,
    { timeout: 8000 },
  );
  return await page.evaluate(() => {
    const select = document.querySelector("#team-role-model-picker-model") as HTMLSelectElement | null;
    if (!select) return [];
    return Array.from(select.options).map((option) => ({
      value: option.value,
      text: (option.textContent ?? "").replace(/\s+/g, " ").trim(),
    }));
  });
}

// ── 主流程 ──────────────────────────────────────────────────────────

async function main(): Promise<void> {
  fs.rmSync(shotsDir, { recursive: true, force: true });
  fs.mkdirSync(shotsDir, { recursive: true });
  const fixture = buildFixture();
  const beforeLocalHash = sha256File(path.join(repoRoot, "mkt.config.local.yaml"));
  const beforeEnvHash = sha256File(path.join(repoRoot, ".env"));
  const beforeCredentialsHash = sha256File(path.join(repoRoot, ".credentials.yaml"));

  const handle = await startUiServer({
    tenantsRoot: fixture.tenantsRoot,
    registryDir: path.join(repoRoot, "registry"),
    port: 0,
    hostname: "127.0.0.1",
    serveSpa: true,
    spaDistDir: path.join(repoRoot, "ui", "web", "dist"),
    configPath: fixture.configPath,
    credentialsPath: fixture.credentialsPath,
    modelCatalogCachePath: fixture.modelCatalogCachePath,
    providerModelFetcher: mockProviderFetcher,
    providerCenterEnv: {},
  });
  const base = handle.url;
  const executablePath = findChromiumExecutable();
  const browser: Browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
  });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.addInitScript({ content: "globalThis.__name = (fn) => fn;" });
    const tracker = attachPage(page);

    // A. 隔離＋初始狀態：暫存 config/credentials、沒有任何 configured provider。
    const initial = await getSnapshot(base);
    assert.equal(initial.config_path, fixture.configPath, "provider center 必須使用暫存 config");
    assert.equal(
      initial.credentials_path_hint,
      fixture.credentialsPath,
      "provider center 必須使用暫存 credentials",
    );
    assert.equal(
      (initial.providers ?? []).filter((provider: any) => provider.configured).length,
      0,
      "初始不應有 configured provider",
    );
    assert.equal(enabledModelsFor(initial, DEEPSEEK_ID).length, 0, "初始不應有已啟用模型");
    const deepseekInitial = snapshotProvider(initial, DEEPSEEK_ID);
    assert.equal(deepseekInitial.configured, false);
    assert.equal(deepseekInitial.credential.configured, false);
    assert.equal(deepseekInitial.credential.source, "none");
    assertNoPlainKey(JSON.stringify(initial), "初始 snapshot");
    pass("隔離：provider center 使用暫存 config／credentials，初始無 configured provider／已啟用模型");

    // B. 新增（第三方目錄）DeepSeek：無效 key → 錯誤且不顯示模型；有效 key → 取得模型清單 → 勾選儲存。
    await gotoSetupModels(page, base);
    await page.locator(".provider-heading").waitFor({ state: "visible", timeout: 10000 });
    await openAddDialog(page);
    const catalogOptions = await readCatalogOptions(page);
    assert.ok(
      catalogOptions.some((option) => option.value === DEEPSEEK_ID),
      `新增目錄應包含 DeepSeek，實際 ${JSON.stringify(catalogOptions.map((o) => o.value))}`,
    );
    await selectCatalogProvider(page, DEEPSEEK_ID);
    await fillApiKey(page, KEYS.invalid);
    await clickFetchModels(page);
    const invalidAddError = await waitEditorError(
      page,
      "API Key 無效或已過期",
      "無效 key 顯示錯誤",
    );
    assertNoPlainKey(await page.locator(".provider-editor").first().innerText(), "無效 key 表單文字");
    assertNoPlainKey(invalidAddError, "無效 key 錯誤訊息");
    const invalidChoices = await readModelChoices(page);
    assert.equal(invalidChoices.length, 0, "無效 key 不得顯示任何模型");
    assert.equal(await page.locator(".provider-editor .provider-model-list").count(), 0);
    assert.equal(await page.locator(".provider-editor .provider-inline-note").count(), 0);
    await assertKeyOnlyInPasswordInput(page, KEYS.invalid, "無效 key 表單");
    const snapshotAfterInvalidAdd = await getSnapshot(base);
    assert.equal(snapshotProvider(snapshotAfterInvalidAdd, DEEPSEEK_ID).configured, false);
    assert.equal(enabledModelsFor(snapshotAfterInvalidAdd, DEEPSEEK_ID).length, 0);
    assert.equal(readCredentialsYaml(fixture.credentialsPath).providers?.[DEEPSEEK_ID], undefined);
    assert.equal(readConfigYaml(fixture.configPath).providers?.[DEEPSEEK_ID], undefined);
    await shot(page, "01-add-invalid-key");
    pass("新增供應商：無效 API Key 顯示錯誤訊息、不顯示任何模型，且不寫入 config／credentials");

    await fillApiKey(page, KEYS.add);
    await clickFetchModels(page);
    await waitEditorNote(page, "取得 2 個可用模型", "有效 key 取得模型清單");
    await waitChoices(page, ["e2e-live-alpha", "e2e-live-beta"], "有效 key 模型清單");
    assert.equal(await page.locator(".provider-editor .banner-red").count(), 0, "有效 key 後錯誤應清除");
    const fetchedRows = await readModelChoices(page);
    assert.equal(fetchedRows.find((row) => row.id === "e2e-live-alpha")?.name, "E2E Live Alpha");
    assert.equal(fetchedRows.find((row) => row.id === "e2e-live-beta")?.name, "E2E Live Beta");
    await shot(page, "02-add-models-fetched");

    await setChoice(page, "e2e-live-alpha", true);
    await waitFor(
      async () => {
        const text = normalizeText(await page.locator(".provider-editor").first().innerText());
        return text.includes("已選 1 個模型");
      },
      "勾選 1 個模型",
    );
    await page.locator(".provider-editor-actions .btn-grad").click();
    await waitEditorClosed(page, "新增供應商後表單關閉");
    await waitBannerGreen(page, "已新增供應商「DeepSeek」。", "新增供應商成功提示");
    await providerCard(page, "DeepSeek").waitFor({ state: "visible", timeout: 8000 });

    const afterAdd = await getSnapshot(base);
    const deepseekAfterAdd = snapshotProvider(afterAdd, DEEPSEEK_ID);
    assert.equal(deepseekAfterAdd.configured, true);
    assert.equal(deepseekAfterAdd.credential.configured, true);
    assert.equal(deepseekAfterAdd.credential.source, "credentials");
    assertNoPlainKey(JSON.stringify(afterAdd), "新增後 snapshot");
    assert.deepEqual(enabledModelsFor(afterAdd, DEEPSEEK_ID), ["e2e-live-alpha"]);
    const storedAfterAdd = readCredentialsYaml(fixture.credentialsPath);
    assert.equal(storedAfterAdd.providers[DEEPSEEK_ID].api_key, KEYS.add);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(fixture.credentialsPath).mode & 0o777, 0o600, "credentials 應為 0o600");
    }
    const configAfterAddRaw = fs.readFileSync(fixture.configPath, "utf8");
    assert.ok(configAfterAddRaw.includes(CONFIG_COMMENT), "寫入 config 後應保留註解");
    const configAfterAdd = readConfigYaml(fixture.configPath);
    assert.equal(configAfterAdd.providers[DEEPSEEK_ID].enabled, true);
    assert.deepEqual(configAfterAdd.providers[DEEPSEEK_ID].visible_models, ["e2e-live-alpha"]);
    assertNoKeyInStoredFiles(fixture);
    await shot(page, "03-add-saved");
    pass("新增供應商：有效 key 取得最新模型清單 → 勾選儲存 → configured 且憑證寫入暫存 credentials（不留明文於 config）");

    // C. 編輯 DeepSeek：無效 key 顯示錯誤且不新增模型；有效 key 重新取得最新清單 → 改選模型 → 儲存。
    await providerCard(page, "DeepSeek").getByRole("button", { name: "編輯", exact: true }).click();
    await page.waitForSelector(".provider-editor", { timeout: 8000 });
    const editKeyInput = page.locator('.provider-editor .provider-key-block input[type="password"]');
    assert.equal(await editKeyInput.inputValue(), "", "編輯表單不得回顯既有 API Key");
    const editMetaText = normalizeText(await page.locator(".provider-key-meta").first().innerText());
    assert.ok(editMetaText.includes("已設定"), "編輯表單應顯示金鑰已設定");
    assert.ok(editMetaText.includes("儲存時清除 API Key"));
    assert.deepEqual((await readModelChoices(page)).map((row) => row.id), ["e2e-live-alpha"]);
    assert.equal((await readModelChoices(page))[0]?.checked, true, "既有可見模型應預設勾選");

    await fillApiKey(page, KEYS.invalid);
    await clickFetchModels(page);
    await waitEditorError(page, "API Key 無效或已過期", "編輯無效 key 顯示錯誤");
    const editInvalidChoices = await readModelChoices(page);
    assert.deepEqual(editInvalidChoices.map((row) => row.id), ["e2e-live-alpha"], "編輯無效 key 不得新增模型");
    assert.equal(editInvalidChoices[0]?.checked, true);
    const snapshotAfterInvalidEdit = await getSnapshot(base);
    assert.deepEqual(enabledModelsFor(snapshotAfterInvalidEdit, DEEPSEEK_ID), ["e2e-live-alpha"]);
    assert.equal(readCredentialsYaml(fixture.credentialsPath).providers[DEEPSEEK_ID].api_key, KEYS.add);
    assert.deepEqual(readConfigYaml(fixture.configPath).providers[DEEPSEEK_ID].visible_models, [
      "e2e-live-alpha",
    ]);
    pass("編輯供應商：無效 API Key 顯示錯誤、不新增／不變更既有模型清單，且不覆寫既有設定／金鑰");

    await fillApiKey(page, KEYS.edit);
    await clickFetchModels(page);
    await waitEditorNote(page, "取得 3 個可用模型", "編輯有效 key 取得最新模型清單");
    await waitChoices(
      page,
      ["e2e-live-alpha", "e2e-live-beta", "e2e-live-gamma"],
      "編輯後合併最新模型清單",
    );
    assert.equal(await page.locator(".provider-editor .banner-red").count(), 0);
    await setChoice(page, "e2e-live-alpha", false);
    await setChoice(page, "e2e-live-beta", true);
    await setChoice(page, "e2e-live-gamma", true);
    await waitFor(
      async () => {
        const text = normalizeText(await page.locator(".provider-editor").first().innerText());
        return text.includes("已選 2 個模型");
      },
      "編輯改選 2 個模型",
    );
    await shot(page, "04-edit-reselected");
    await page.locator(".provider-editor-actions .btn-grad").click();
    await waitEditorClosed(page, "編輯儲存後表單關閉");
    await waitBannerGreen(page, "已儲存「DeepSeek」。", "編輯儲存成功提示");

    const afterEdit = await getSnapshot(base);
    assert.deepEqual(enabledModelsFor(afterEdit, DEEPSEEK_ID), ["e2e-live-beta", "e2e-live-gamma"]);
    const deepseekAfterEdit = snapshotProvider(afterEdit, DEEPSEEK_ID);
    assert.equal(deepseekAfterEdit.credential.configured, true);
    assertNoPlainKey(JSON.stringify(afterEdit), "編輯後 snapshot");
    assert.equal(readCredentialsYaml(fixture.credentialsPath).providers[DEEPSEEK_ID].api_key, KEYS.edit);
    const configAfterEdit = readConfigYaml(fixture.configPath);
    assert.deepEqual(configAfterEdit.providers[DEEPSEEK_ID].visible_models, [
      "e2e-live-beta",
      "e2e-live-gamma",
    ]);
    assertNoKeyInStoredFiles(fixture);
    pass("編輯供應商：有效 key 取得最新模型清單 → 改選 2 個模型儲存 → 舊模型移除、新模型啟用");

    // D. Team 角色選單出現剛儲存的模型。
    const teamOptionsAfterEdit = await teamRoleOptions(page, base, tracker, "copywriter");
    const valuesAfterEdit = teamOptionsAfterEdit.map((option) => option.value);
    assert.ok(
      valuesAfterEdit.includes("deepseek::e2e-live-beta"),
      `Team 選單缺少 e2e-live-beta：${JSON.stringify(valuesAfterEdit)}`,
    );
    assert.ok(
      valuesAfterEdit.includes("deepseek::e2e-live-gamma"),
      `Team 選單缺少 e2e-live-gamma：${JSON.stringify(valuesAfterEdit)}`,
    );
    assert.ok(
      !valuesAfterEdit.includes("deepseek::e2e-live-alpha"),
      "Team 選單不應包含未勾選的 e2e-live-alpha",
    );
    const betaOption = teamOptionsAfterEdit.find((option) => option.value === "deepseek::e2e-live-beta");
    assert.ok(betaOption?.text.includes("DeepSeek"), "Team 選項應顯示供應商名稱 DeepSeek");
    assert.ok(betaOption?.text.includes("E2E Live Beta"), "Team 選項應顯示模型名稱 E2E Live Beta");
    await shot(page, "05-team-role-options");
    pass("Team：角色模型選單出現已勾選的新模型（未勾選模型不出現）");

    // E. 刪除設定（logout）：從 configured 移除、金鑰清除、供應商底座仍留在新增目錄。
    await gotoSetupModels(page, base);
    await providerCard(page, "DeepSeek").waitFor({ state: "visible", timeout: 8000 });
    await providerCard(page, "DeepSeek").getByRole("button", { name: "刪除", exact: true }).click();
    await page.waitForSelector(".provider-confirm-modal", { timeout: 8000 });
    const deleteModalText = normalizeText(await page.locator(".provider-confirm-modal").innerText());
    assert.ok(deleteModalText.includes("刪除「DeepSeek」的設定？"));
    assert.ok(deleteModalText.includes("供應商底座仍保留，可隨時重新加入"));
    await shot(page, "06-delete-confirm");
    await page.locator(".provider-confirm-modal .provider-danger-btn").click();
    await waitBannerGreen(page, "已移除「DeepSeek」的設定", "刪除設定成功提示");
    await waitFor(
      async () => (await page.locator(".provider-row-card").count()) === 0,
      "刪除後 configured 卡片消失",
    );

    const afterDelete = await getSnapshot(base);
    const deepseekAfterDelete = snapshotProvider(afterDelete, DEEPSEEK_ID);
    assert.ok(deepseekAfterDelete, "供應商底座定義仍應存在於 snapshot");
    assert.equal(deepseekAfterDelete.configured, false, "刪除設定後 configured 應為 false");
    assert.equal(deepseekAfterDelete.credential.configured, false);
    assert.equal(deepseekAfterDelete.credential.source, "none");
    assert.equal(enabledModelsFor(afterDelete, DEEPSEEK_ID).length, 0);
    assertNoPlainKey(JSON.stringify(afterDelete), "刪除後 snapshot");
    const configAfterDelete = readConfigYaml(fixture.configPath);
    assert.equal(configAfterDelete.providers?.[DEEPSEEK_ID], undefined, "config 應移除該供應商設定");
    const credsAfterDelete = readCredentialsYaml(fixture.credentialsPath);
    assert.equal(credsAfterDelete.providers?.[DEEPSEEK_ID], undefined, "credentials 應清除該供應商金鑰");
    if (fs.existsSync(fixture.modelCatalogCachePath)) {
      const cacheAfterDelete = JSON.parse(fs.readFileSync(fixture.modelCatalogCachePath, "utf8")) as any;
      assert.equal(cacheAfterDelete.providers?.[DEEPSEEK_ID], undefined, "model cache 應清除該供應商");
    }
    assert.ok(fs.readFileSync(fixture.configPath, "utf8").includes(CONFIG_COMMENT), "刪除後仍保留 config 註解");

    const teamOptionsAfterDelete = await teamRoleOptions(page, base, tracker, "copywriter");
    assert.ok(
      !teamOptionsAfterDelete.some((option) => option.value.startsWith("deepseek::")),
      `Team 選單删除後不應再出現 deepseek 模型：${JSON.stringify(teamOptionsAfterDelete.map((o) => o.value))}`,
    );
    await shot(page, "07-team-after-delete");
    pass("刪除設定（logout）：configured=false、金鑰與模型快取清除、Team 不再出現該模型、底座定義保留");

    // F. 供應商底座可重新加入（目錄仍有 DeepSeek）→ 重新驗證並勾選模型 → Team 再次出現。
    await gotoSetupModels(page, base);
    await openAddDialog(page);
    const catalogAfterDelete = await readCatalogOptions(page);
    assert.ok(
      catalogAfterDelete.some((option) => option.value === DEEPSEEK_ID),
      "刪除設定後 DeepSeek 應重新出現在新增目錄",
    );
    await selectCatalogProvider(page, DEEPSEEK_ID);
    await fillApiKey(page, KEYS.readd);
    await clickFetchModels(page);
    await waitEditorNote(page, "取得 1 個可用模型", "重新加入取得模型清單");
    await waitChoices(page, ["e2e-readd-delta"], "重新加入模型清單");
    await setChoice(page, "e2e-readd-delta", true);
    await page.locator(".provider-editor-actions .btn-grad").click();
    await waitEditorClosed(page, "重新加入後表單關閉");
    await waitBannerGreen(page, "已新增供應商「DeepSeek」。", "重新加入成功提示");

    const afterReadd = await getSnapshot(base);
    const deepseekAfterReadd = snapshotProvider(afterReadd, DEEPSEEK_ID);
    assert.equal(deepseekAfterReadd.configured, true);
    assert.equal(deepseekAfterReadd.credential.configured, true);
    assert.deepEqual(enabledModelsFor(afterReadd, DEEPSEEK_ID), ["e2e-readd-delta"]);
    const teamOptionsAfterReadd = await teamRoleOptions(page, base, tracker, "copywriter");
    assert.ok(
      teamOptionsAfterReadd.some((option) => option.value === "deepseek::e2e-readd-delta"),
      "重新加入後 Team 選單應再次出現模型",
    );
    await shot(page, "08-readded");
    pass("供應商底座重新加入：目錄仍有 DeepSeek → 重新驗證／勾選儲存 → configured 恢復且 Team 選單出現新模型");

    // G. 自訂模型 API 分支：新增（自訂名稱／URL／Key）→ Team 出現 → 刪除設定 → 同名可重新加入。
    await gotoSetupModels(page, base);
    await openAddDialog(page);
    await page.locator(".provider-mode-tabs button", { hasText: "自訂模型 API" }).click();
    await page.waitForFunction(
      () => Boolean(document.querySelector('.provider-editor input[placeholder="例如：公司 AI 閘道"]')),
      undefined,
      { timeout: 5000 },
    );
    await page.getByPlaceholder("例如：公司 AI 閘道").fill(CUSTOM_NAME);
    await page.getByPlaceholder("https://gateway.example/v1").fill(CUSTOM_BASE_URL);
    const customProtocol = await page
      .locator(".provider-editor select")
      .first()
      .inputValue();
    assert.equal(customProtocol, "openai-completions", "自訂供應商預設 API 類型應為 OpenAI 相容");
    await fillApiKey(page, KEYS.custom);
    await clickFetchModels(page);
    await waitEditorNote(page, "取得 1 個可用模型", "自訂供應商取得模型清單");
    await waitChoices(page, ["gateway-model-1"], "自訂供應商模型清單");
    await setChoice(page, "gateway-model-1", true);
    await page.locator(".provider-editor-actions .btn-grad").click();
    await waitEditorClosed(page, "自訂供應商表單關閉");
    await waitBannerGreen(page, `已新增供應商「${CUSTOM_NAME}」。`, "自訂供應商新增成功提示");
    await providerCard(page, CUSTOM_NAME).waitFor({ state: "visible", timeout: 8000 });

    const afterCustomAdd = await getSnapshot(base);
    const customAfterAdd = snapshotProvider(afterCustomAdd, CUSTOM_ID);
    assert.ok(customAfterAdd, "自訂供應商應以 custom-e2e-gateway 加入");
    assert.equal(customAfterAdd.configured, true);
    assert.equal(customAfterAdd.is_custom, true);
    assert.equal(customAfterAdd.base_url, CUSTOM_BASE_URL);
    assert.equal(customAfterAdd.credential.configured, true);
    assert.equal(customAfterAdd.credential.source, "credentials");
    assert.deepEqual(enabledModelsFor(afterCustomAdd, CUSTOM_ID), ["gateway-model-1"]);
    assertNoPlainKey(JSON.stringify(afterCustomAdd), "自訂供應商 snapshot");
    assert.equal(readCredentialsYaml(fixture.credentialsPath).providers[CUSTOM_ID].api_key, KEYS.custom);
    const configAfterCustomAdd = readConfigYaml(fixture.configPath);
    assert.equal(configAfterCustomAdd.providers[CUSTOM_ID].baseUrl, CUSTOM_BASE_URL);
    assertNoKeyInStoredFiles(fixture);
    const teamOptionsWithCustom = await teamRoleOptions(page, base, tracker, "copywriter");
    assert.ok(
      teamOptionsWithCustom.some((option) => option.value === `${CUSTOM_ID}::gateway-model-1`),
      "Team 選單應出現自訂供應商模型",
    );
    await shot(page, "09-custom-provider");

    await gotoSetupModels(page, base);
    await providerCard(page, CUSTOM_NAME).getByRole("button", { name: "刪除", exact: true }).click();
    await page.waitForSelector(".provider-confirm-modal", { timeout: 8000 });
    await page.locator(".provider-confirm-modal .provider-danger-btn").click();
    await waitBannerGreen(page, `已移除「${CUSTOM_NAME}」的設定`, "自訂供應商刪除成功提示");
    await waitFor(
      async () => (await page.locator(".provider-row-card", { hasText: CUSTOM_NAME }).count()) === 0,
      "自訂供應商卡片移除",
    );
    const afterCustomDelete = await getSnapshot(base);
    assert.equal(snapshotProvider(afterCustomDelete, CUSTOM_ID), undefined, "自訂供應商刪除後不再 configured");
    assert.equal(enabledModelsFor(afterCustomDelete, CUSTOM_ID).length, 0);
    assert.equal(readConfigYaml(fixture.configPath).providers?.[CUSTOM_ID], undefined);
    assert.equal(readCredentialsYaml(fixture.credentialsPath).providers?.[CUSTOM_ID], undefined);

    await openAddDialog(page);
    await page.locator(".provider-mode-tabs button", { hasText: "自訂模型 API" }).click();
    await page.waitForFunction(
      () => Boolean(document.querySelector('.provider-editor input[placeholder="例如：公司 AI 閘道"]')),
      undefined,
      { timeout: 5000 },
    );
    await page.getByPlaceholder("例如：公司 AI 閘道").fill(CUSTOM_NAME);
    await page.getByPlaceholder("https://gateway.example/v1").fill(CUSTOM_BASE_URL);
    await fillApiKey(page, KEYS.customReadd);
    await clickFetchModels(page);
    await waitEditorNote(page, "取得 1 個可用模型", "自訂供應商重新加入取得模型清單");
    await waitChoices(page, ["gateway-model-2"], "自訂供應商重新加入模型清單");
    await setChoice(page, "gateway-model-2", true);
    await page.locator(".provider-editor-actions .btn-grad").click();
    await waitEditorClosed(page, "自訂供應商重新加入表單關閉");
    await waitBannerGreen(page, `已新增供應商「${CUSTOM_NAME}」。`, "自訂供應商重新加入成功提示");
    const afterCustomReadd = await getSnapshot(base);
    const customAfterReadd = snapshotProvider(afterCustomReadd, CUSTOM_ID);
    assert.ok(customAfterReadd, "自訂供應商同名重新加入應重用相同 id");
    assert.equal(customAfterReadd.configured, true);
    assert.equal(customAfterReadd.is_custom, true);
    assert.deepEqual(enabledModelsFor(afterCustomReadd, CUSTOM_ID), ["gateway-model-2"]);
    pass("自訂模型 API：新增→Team 出現→刪除設定→同名重新加入（新模型）成功");

    // H. 安全與乾淨：無明文金鑰外洩、無外部請求、console/pageerror 為 0。
    await drainResponses(tracker);
    for (const body of tracker.apiResponseTexts) {
      assertNoPlainKey(body, "Setup API 回應");
    }
    assertNoPlainKey(await page.evaluate(() => document.documentElement.innerHTML), "最終頁面 HTML");
    assert.equal(tracker.externalRequests.length, 0, `外部請求：${JSON.stringify(tracker.externalRequests)}`);
    assert.equal(tracker.pageErrors.length, 0, `pageerror：${JSON.stringify(tracker.pageErrors)}`);
    assert.equal(tracker.consoleErrors.length, 0, `console.error：${JSON.stringify(tracker.consoleErrors)}`);
    assert.ok(fetcherCalls.length >= 7, `mock fetcher 應被呼叫多次，實際 ${fetcherCalls.length}`);
    assert.ok(
      fetcherCalls.every((call) => call.method === "GET" && (call.url === DEEPSEEK_LIVE_URL || call.url === CUSTOM_LIVE_URL)),
      "mock fetcher 只應收到預期的 /models URL",
    );
    assert.ok(
      fetcherCalls.some((call) => call.keyClass === "invalid"),
      "應有一次以無效 key 探測的 mock 呼叫",
    );
    assert.ok(
      fetcherCalls.some((call) => call.keyClass === "valid" && call.url === DEEPSEEK_LIVE_URL),
      "應有以有效 key 探測 DeepSeek /models 的 mock 呼叫",
    );
    assert.ok(
      fetcherCalls.some((call) => call.keyClass === "valid" && call.url === CUSTOM_LIVE_URL),
      "應有以有效 key 探測自訂端點 /models 的 mock 呼叫",
    );
    pass("安全與乾淨：API 回應與頁面無明文金鑰、0 外部請求、console/pageerror 為 0、mock fetcher 只打預期 URL");

    // 零污染：repo 設定/憑證沒有被改動。
    assert.equal(sha256File(path.join(repoRoot, "mkt.config.local.yaml")), beforeLocalHash, "repo config 被改");
    assert.equal(sha256File(path.join(repoRoot, ".env")), beforeEnvHash, "repo .env 被改");
    assert.equal(sha256File(path.join(repoRoot, ".credentials.yaml")), beforeCredentialsHash, "repo credentials 被改");
    assert.ok(fs.readFileSync(fixture.configPath, "utf8").includes(CONFIG_COMMENT), "暫存 config 註解應保留");
    pass("零污染：repo config/.env/credentials 未被修改，暫存 config 註解保留");
  } finally {
    await browser.close();
    await handle.close();
    fs.rmSync(fixture.tempRoot, { recursive: true, force: true });
  }
  console.log(`SETUP_MANUAL_CREDENTIALS_E2E_PASS ${JSON.stringify({ checks, screenshots })}`);
}

main().catch((error) => {
  console.error("SETUP_MANUAL_CREDENTIALS_E2E_FAIL", error);
  process.exit(1);
});
