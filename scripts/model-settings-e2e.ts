/**
 * 角色模型設定、AI 工作區助理模型、能力提示與外部連結 E2E 驗收（SSOT §九）。
 *
 * 執行：`npx tsx scripts/model-settings-e2e.ts`
 * - 零污染：mkdtemp 暫存租戶／config／credentials；不讀真實 .env 或 mkt.config.local.yaml。
 * - 完全離線：fake providers + 注入 deterministic harness responder（completeImpl 假回應）；
 *   不呼叫任何真實付費模型 API。
 * - 成功輸出：`MODEL_SETTINGS_E2E_PASS {json}`；失敗輸出 MODEL_SETTINGS_E2E_FAIL 並 exit 1。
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
import { createHarnessResponder, type CompleteFn } from "../core/runtime/harness-responder";
import { MODEL_INFO_LINKS } from "../shared/model-capabilities";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const shotsDir = "/tmp/mango-pi-model-settings-shots";
const TENANT = "demo-tenant";
const BRAND = "nordic-roast";
const CUSTOM_PROVIDER = "custom-openai";
const DS_PROVIDER = "deepseek";
const UNBOUND_ROLE = "unbound-e2e";
const UNBOUND_ROLE_NAME =
  "未綁定測試角色（很長的顯示名稱：用來驗證模型設定與能力提示長文字不會破版）";

const MODELS = {
  text: "e2e-text-model",
  reasoner: "e2e-reasoner-model",
  vision: "e2e-vision-model",
  visionAlt: "e2e-vision-alt",
  dsA: "mkt-ds-mode-a",
  dsB: "mkt-ds-mode-b",
} as const;

const DESKTOP_VIEWPORT = { width: 1440, height: 900 };
const NARROW_VIEWPORT = { width: 1024, height: 768 };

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
  intervalMs = 30,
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

// ── 隔離 fixture（暫存 config / credentials / tenants）────────────────

const FAKE_CONFIG = `version: 1
defaults:
  model_alias: reasoning-high
  max_auto_revisions: 2
  skills_dirs:
    - registry/skills
model_aliases:
  reasoning-high:
    provider: custom-openai
    model: e2e-reasoner-model
    thinking: high
  creative-copy:
    provider: custom-openai
    model: e2e-text-model
    thinking: low
  balanced:
    provider: deepseek
    model: mkt-ds-mode-a
    thinking: medium
  fast-cheap:
    provider: deepseek
    model: mkt-ds-mode-b
    thinking: 'off'
  vision-qa:
    provider: custom-openai
    model: e2e-vision-model
    thinking: medium
providers:
  anthropic:
    enabled: false
    visible_models: []
  openai:
    enabled: false
    visible_models: []
  google:
    enabled: false
    visible_models: []
  minimax-cn:
    enabled: false
    visible_models: []
  minimax:
    enabled: false
    visible_models: []
  kimi-coding:
    enabled: false
    visible_models: []
  moonshotai-cn:
    enabled: false
    visible_models: []
  opencode-go:
    enabled: false
    visible_models: []
  commandcode:
    enabled: false
    visible_models: []
  deepinfra:
    enabled: false
    visible_models: []
  openrouter:
    enabled: false
    visible_models: []
  deepseek:
    baseUrl: http://127.0.0.1:18082/v1
    visible_models:
      - mkt-ds-mode-a
      - mkt-ds-mode-b
    custom_models:
      - id: mkt-ds-mode-a
        name: E2E DS 推理 A
        capabilities: [text, reasoning, strategy]
      - id: mkt-ds-mode-b
        name: E2E DS 快速 B
        capabilities: [text, fast_cheap, structured_output]
  custom-openai:
    baseUrl: http://127.0.0.1:18081/v1
    visible_models:
      - e2e-text-model
      - e2e-reasoner-model
      - e2e-vision-model
      - e2e-vision-alt
    custom_models:
      - id: e2e-text-model
        name: E2E 文字模型
        capabilities: [text, zh_tw, creative_copy]
      - id: e2e-reasoner-model
        name: E2E 推理模型
        capabilities: [text, reasoning, strategy, long_context]
      - id: e2e-vision-model
        name: E2E 視覺模型
        capabilities: [vision, visual_design, zh_tw]
      - id: e2e-vision-alt
        name: E2E 視覺備援模型
        capabilities: [vision, visual_design, creative_copy]
assistant_model:
  provider: custom-openai
  model: e2e-text-model
  thinking: low
image_adapter: image-mock
image_model: mock-gradient
`;

const FAKE_CREDENTIALS = `version: 1
providers:
  custom-openai:
    api_key: e2e-fake-custom-key
    updated_at: "2026-12-24T00:00:00.000Z"
  deepseek:
    api_key: e2e-fake-deepseek-key
    updated_at: "2026-12-24T00:00:00.000Z"
`;

const UNBOUND_PROFILE = `# 缺 model_binding 的自訂角色（E2E fixture）
id: ${UNBOUND_ROLE}
name: ${UNBOUND_ROLE_NAME}
display_name: ${UNBOUND_ROLE_NAME}
stage: CUSTOM
description: 這是一個刻意缺少 model_binding 的自訂角色，用於驗證 Team 角色設定會明確要求選擇 provider 與 model、在儲存前阻止送出，且長文字不會造成版面破版或橫向溢出。
kind: exec
schema: copy_bundle.schema.json
skills: []
default_model_alias: balanced
default_max_turns: 10
output_rules: {}
`;

interface Fixture {
  tempRoot: string;
  tenantsRoot: string;
  configPath: string;
  credentialsPath: string;
  modelCatalogCachePath: string;
}

function buildFixture(): Fixture {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mango-model-settings-e2e-"));
  const tenantsRoot = path.join(tempRoot, "tenants");
  fs.mkdirSync(tenantsRoot, { recursive: true });
  fs.cpSync(path.join(repoRoot, "examples", "demo-tenant"), path.join(tenantsRoot, TENANT), {
    recursive: true,
  });
  const unboundDir = path.join(tenantsRoot, TENANT, "overrides", "roles", UNBOUND_ROLE);
  writeText(path.join(unboundDir, "profile.yaml"), UNBOUND_PROFILE);
  writeText(
    path.join(unboundDir, "overlay.md"),
    `# ${UNBOUND_ROLE_NAME}\n\nE2E fixture：刻意缺少 model_binding，用於驗證儲存前阻止。\n`,
  );
  const configPath = path.join(tempRoot, "mkt.config.local.yaml");
  writeText(configPath, `# model-settings e2e 註解保留驗證\n${FAKE_CONFIG}`);
  const credentialsPath = path.join(tempRoot, ".credentials.yaml");
  writeText(credentialsPath, FAKE_CREDENTIALS, 0o600);
  const modelCatalogCachePath = path.join(tempRoot, ".model-catalog.cache.json");
  return { tempRoot, tenantsRoot, configPath, credentialsPath, modelCatalogCachePath };
}

// ── API 驗證輔助（直接向隔離 UI server 確認持久化狀態）──────────────

async function getJson(base: string, urlPath: string): Promise<any> {
  const res = await fetch(`${base}${urlPath}`);
  const text = await res.text();
  assert.equal(
    res.status,
    200,
    `${urlPath} 應回 200，實際 ${res.status}：${text.slice(0, 240)}`,
  );
  return JSON.parse(text) as any;
}

async function getRoleDetail(base: string, ref: string): Promise<any> {
  const data = await getJson(
    base,
    `/api/roles/detail?ref=${encodeURIComponent(ref)}&tenant=${encodeURIComponent(TENANT)}`,
  );
  return data.role;
}

async function getProviderCenter(base: string): Promise<any> {
  return await getJson(base, "/api/setup/providers");
}

async function getHarnessContext(base: string, query: Record<string, string>): Promise<any> {
  const qs = new URLSearchParams(query).toString();
  return await getJson(base, `/api/harness/v2/context?${qs}`);
}

function assertBinding(
  role: any,
  expected: { provider: string; model: string; thinking?: string },
  label: string,
): void {
  const binding = role?.model_binding;
  assert.ok(binding, `${label}: 缺少 model_binding（${JSON.stringify(role?.model_binding)}）`);
  assert.equal(binding.provider, expected.provider, `${label}: provider 不符`);
  assert.equal(binding.model, expected.model, `${label}: model 不符`);
  if (expected.thinking !== undefined) {
    assert.equal(binding.thinking ?? "", expected.thinking, `${label}: thinking 不符`);
  }
}

async function waitRoleBinding(
  base: string,
  ref: string,
  expected: { provider: string; model: string; thinking?: string },
  label: string,
): Promise<any> {
  let latest: any = null;
  await waitFor(
    async () => {
      latest = await getRoleDetail(base, ref);
      const b = latest?.model_binding;
      return Boolean(
        b &&
          b.provider === expected.provider &&
          b.model === expected.model &&
          (expected.thinking === undefined || (b.thinking ?? "") === expected.thinking),
      );
    },
    label,
    8000,
  );
  return latest;
}

// ── Playwright 追蹤與 DOM 讀取 ────────────────────────────────────────

interface PageTracker {
  page: Page;
  consoleErrors: string[];
  pageErrors: string[];
  contextUrls: string[];
  chatRequests: Array<Record<string, any>>;
  chatResponses: Array<Record<string, any>>;
  rolePatchRequests: Array<Record<string, any>>;
  modelSlotRequests: Array<Record<string, any>>;
  externalRequests: string[];
}

function attachPage(page: Page): PageTracker {
  const tracker: PageTracker = {
    page,
    consoleErrors: [],
    pageErrors: [],
    contextUrls: [],
    chatRequests: [],
    chatResponses: [],
    rolePatchRequests: [],
    modelSlotRequests: [],
    externalRequests: [],
  };
  page.on("console", (msg: ConsoleMessage) => {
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
    if (url.includes("/api/harness/v2/context")) tracker.contextUrls.push(url);
    if (request.method() === "POST" && url.includes("/api/harness/v2/chat")) {
      try {
        tracker.chatRequests.push(JSON.parse(request.postData() ?? "{}"));
      } catch {
        tracker.chatRequests.push({ raw: request.postData() });
      }
    }
    if (request.method() === "PATCH" && url.includes("/api/roles/")) {
      try {
        tracker.rolePatchRequests.push(JSON.parse(request.postData() ?? "{}"));
      } catch {
        tracker.rolePatchRequests.push({ raw: request.postData() });
      }
    }
    if (request.method() === "PUT" && url.includes("/api/setup/model-slots")) {
      try {
        tracker.modelSlotRequests.push(JSON.parse(request.postData() ?? "{}"));
      } catch {
        tracker.modelSlotRequests.push({ raw: request.postData() });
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

async function newPage(
  browser: Browser,
  viewport = DESKTOP_VIEWPORT,
): Promise<{ context: BrowserContext; page: Page; tracker: PageTracker }> {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  await page.addInitScript({ content: "globalThis.__name = (fn) => fn;" });
  const tracker = attachPage(page);
  return { context, page, tracker };
}

async function gotoPage(page: Page, url: string): Promise<void> {
  const resp = await page.goto(url, { waitUntil: "domcontentloaded" });
  assert.ok(resp && resp.status() === 200, `頁面 ${url} 應回 200，實際 ${resp?.status()}`);
  await page.waitForSelector(".topbar");
}

async function shot(page: Page, name: string): Promise<void> {
  const file = path.join(shotsDir, `${name}.png`);
  await page.screenshot({ path: file });
  screenshots.push(file);
}

async function centerText(page: Page): Promise<string> {
  return await page.locator("#centerCanvas").innerText();
}

async function waitCenterText(page: Page, needle: string, label: string, timeout = 8000): Promise<void> {
  await waitFor(
    async () => (await centerText(page)).includes(needle),
    `${label}：找不到文字「${needle}」`,
    timeout,
  );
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

/**
 * 窄幅（<=1024）右側 rail 為離屏 fixed drawer，body.scrollWidth 會含離屏 drawer；
 * 以 documentElement.scrollWidth 與實際 scrollX 嘗試判定是否真的可橫向捲動。
 */
async function checkNarrowNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const info = await page.evaluate(() => {
    const center = document.querySelector("#centerCanvas") as HTMLElement | null;
    const centerRect = center?.getBoundingClientRect();
    return {
      docSw: document.documentElement.scrollWidth,
      scrollingSw: document.scrollingElement?.scrollWidth ?? 0,
      bodySw: document.body.scrollWidth,
      iw: window.innerWidth,
      centerSw: center?.scrollWidth ?? 0,
      centerCw: center?.clientWidth ?? 0,
      centerRight: centerRect ? Math.round(centerRect.right) : 0,
    };
  });
  assert.ok(
    info.docSw <= info.iw + 1 &&
      info.scrollingSw <= info.iw + 1 &&
      info.bodySw <= info.iw + 1 &&
      info.centerRight <= info.iw + 1 &&
      info.centerSw <= info.centerCw + 1,
    `${label}: 窄幅橫向溢出 ${JSON.stringify(info)}`,
  );
  const scrolledX = await page.evaluate(() => {
    const beforeY = window.scrollY;
    window.scrollTo(9999, beforeY);
    const x = window.scrollX;
    window.scrollTo(0, beforeY);
    return x;
  });
  assert.equal(scrolledX, 0, `${label}: 窄幅仍可橫向捲動（scrollX=${scrolledX}）`);
}

async function checkCenterNoOverflow(page: Page, label: string): Promise<void> {
  const info = await page.evaluate(() => {
    const center = document.querySelector("#centerCanvas") as HTMLElement | null;
    if (!center) return { missing: true, scroll: 0, client: 0, offenders: [] as string[] };
    const offenders: string[] = [];
    for (const el of Array.from(center.querySelectorAll("*"))) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.right > window.innerWidth + 1 && offenders.length < 5) {
        offenders.push(`${el.tagName}.${String(el.className).slice(0, 40)} right=${Math.round(r.right)}`);
      }
    }
    return {
      missing: false,
      scroll: center.scrollWidth,
      client: center.clientWidth,
      offenders,
    };
  });
  assert.ok(!info.missing, `${label}: 找不到 #centerCanvas`);
  assert.ok(
    info.scroll <= info.client + 1,
    `${label}: 中欄內部橫向溢出（${info.scroll}/${info.client}）`,
  );
  assert.equal(info.offenders.length, 0, `${label}: 元素超出視窗右緣 ${info.offenders.join("; ")}`);
}

interface PickerLink {
  text: string;
  href: string;
  target: string;
  rel: string;
}

interface PickerState {
  exists: boolean;
  selectValue: string | null;
  thinkingValue: string | null;
  maxTokensValue: string | null;
  options: Array<{ value: string; text: string; disabled: boolean }>;
  chips: Array<{ text: string; title: string }>;
  links: PickerLink[];
  currentText: string;
  rootText: string;
  excludedText: string;
  banners: Array<{ cls: string; role: string; text: string }>;
}

async function readPicker(page: Page, prefix: string): Promise<PickerState> {
  return await page.evaluate((p) => {
    const root = document.querySelector(`[data-testid="${p}-picker"]`) as HTMLElement | null;
    const select = document.querySelector(`#${p}-model`) as HTMLSelectElement | null;
    const thinking = document.querySelector(`#${p}-thinking`) as HTMLSelectElement | null;
    const maxTokens = document.querySelector(`#${p}-max-tokens`) as HTMLInputElement | null;
    const current = document.querySelector(`[data-testid="${p}-current"]`) as HTMLElement | null;
    const norm = (value: string | null | undefined) =>
      String(value ?? "").replace(/\s+/g, " ").trim();
    return {
      exists: Boolean(root),
      selectValue: select ? select.value : null,
      thinkingValue: thinking ? thinking.value : null,
      maxTokensValue: maxTokens ? maxTokens.value : null,
      options: select
        ? Array.from(select.options).map((option) => ({
            value: option.value,
            text: norm(option.textContent),
            disabled: option.disabled,
          }))
        : [],
      chips: current
        ? Array.from(current.querySelectorAll(".chip-wrap .chip")).map((el) => ({
            text: norm(el.textContent),
            title: el.getAttribute("title") ?? "",
          }))
        : [],
      links: root
        ? Array.from(root.querySelectorAll(".model-picker-links a")).map((a) => ({
            text: norm(a.textContent),
            href: a.getAttribute("href") ?? "",
            target: a.getAttribute("target") ?? "",
            rel: a.getAttribute("rel") ?? "",
          }))
        : [],
      currentText: norm(current?.innerText),
      rootText: norm(root?.innerText),
      excludedText: norm(root?.querySelector(".model-picker-excluded")?.textContent),
      banners: root
        ? Array.from(root.querySelectorAll(".banner")).map((b) => ({
            cls: b.className,
            role: b.getAttribute("role") ?? "",
            text: norm(b.textContent),
          }))
        : [],
    };
  }, prefix);
}

async function waitPickerLoaded(page: Page, prefix: string, expectedOptionsText = "已啟用顯示 6 個模型"): Promise<void> {
  await page.waitForFunction(
    ({ p, needle }) => {
      const root = document.querySelector(`[data-testid="${p}-picker"]`);
      return Boolean(root && (root.textContent ?? "").includes(needle));
    },
    { p: prefix, needle: expectedOptionsText },
    { timeout: 10000 },
  );
}

async function waitPickerValue(
  page: Page,
  prefix: string,
  expected: { select?: string; thinking?: string },
): Promise<void> {
  await page.waitForFunction(
    ({ p, select, thinking }) => {
      const sel = document.querySelector(`#${p}-model`) as HTMLSelectElement | null;
      const th = document.querySelector(`#${p}-thinking`) as HTMLSelectElement | null;
      if (select !== undefined && (!sel || sel.value !== select)) return false;
      if (thinking !== undefined && (!th || th.value !== thinking)) return false;
      return true;
    },
    { p: prefix, select: expected.select, thinking: expected.thinking },
    { timeout: 8000 },
  );
}

async function chooseBinding(
  page: Page,
  prefix: string,
  provider: string,
  model: string,
  thinking: string,
): Promise<PickerState> {
  const key = `${provider}::${model}`;
  await page.locator(`#${prefix}-model`).selectOption(key);
  await waitPickerValue(page, prefix, { select: key });
  await page.waitForFunction(
    (p) => !(document.querySelector(`#${p}-thinking`) as HTMLSelectElement | null)?.disabled,
    prefix,
    { timeout: 5000 },
  );
  await page.locator(`#${prefix}-thinking`).selectOption(thinking);
  await waitPickerValue(page, prefix, { select: key, thinking });
  const state = await readPicker(page, prefix);
  assert.equal(state.selectValue, key, `${prefix}: 模型選單值不符`);
  assert.equal(state.thinkingValue, thinking, `${prefix}: thinking 選單值不符`);
  return state;
}

function assertModelInfoLinks(state: PickerState, label: string, modelId?: string): void {
  const hf = state.links.find((link) => link.href === MODEL_INFO_LINKS.huggingface);
  const ollama = state.links.find((link) => link.href === MODEL_INFO_LINKS.ollama);
  assert.ok(hf, `${label}: 缺少 Hugging Face 連結 ${MODEL_INFO_LINKS.huggingface}`);
  assert.ok(ollama, `${label}: 缺少 Ollama 連結 ${MODEL_INFO_LINKS.ollama}`);
  for (const [name, link] of [
    ["Hugging Face", hf!],
    ["Ollama", ollama!],
  ] as const) {
    assert.equal(link.target, "_blank", `${label}: ${name} 連結 target 應為 _blank`);
    assert.ok(
      link.rel.split(/\s+/).includes("noopener"),
      `${label}: ${name} 連結 rel 應含 noopener（實際：${link.rel}）`,
    );
  }
  if (modelId) {
    const hfSearch = state.links.find(
      (link) =>
        link.href ===
        `https://huggingface.co/models?search=${encodeURIComponent(modelId)}`,
    );
    const ollamaSearch = state.links.find(
      (link) => link.href === `https://ollama.com/search?q=${encodeURIComponent(modelId)}`,
    );
    assert.ok(hfSearch, `${label}: 缺少依模型名稱搜尋的 HF 連結`);
    assert.ok(ollamaSearch, `${label}: 缺少依模型名稱搜尋的 Ollama 連結`);
  }
}

async function clickRoleAndWait(page: Page, ref: string): Promise<void> {
  const item = page.locator(`.left-rail .bot-item[data-bot-id="${ref}"]`);
  await item.waitFor({ state: "visible", timeout: 10000 });
  await item.click();
  await page.waitForFunction(
    (roleRef) => {
      const center = document.querySelector("#centerCanvas");
      return Boolean(center && (center.textContent ?? "").includes(`ref: ${roleRef}`));
    },
    ref,
    { timeout: 10000 },
  );
  await waitPickerLoaded(page, "team-role-model-picker");
}

interface RailState {
  exists: boolean;
  header: string;
  rows: Record<string, string>;
  assistantWarnings: string;
  roleWarnings: string;
  assistantLinkHref: string | null;
  assistantLinkText: string;
  linkCount: number;
}

async function readRail(page: Page): Promise<RailState> {
  return await page.evaluate(() => {
    const norm = (value: string | null | undefined) =>
      String(value ?? "").replace(/\s+/g, " ").trim();
    const card = document.querySelector('#harnessRail [data-testid="harness-card"]');
    const rows: Record<string, string> = {};
    if (card) {
      for (const row of Array.from(card.querySelectorAll(".harness-row"))) {
        const key = norm(row.querySelector(".harness-k")?.textContent);
        const value = norm(row.querySelector(".harness-v")?.textContent);
        if (key && rows[key] === undefined) rows[key] = value;
      }
    }
    const link = card?.querySelector('a[href="/setup?tab=models&focus=assistant"]') ?? null;
    return {
      exists: Boolean(card),
      header: norm(card?.querySelector(".harness-scope-page")?.textContent),
      rows,
      assistantWarnings: norm(
        document.querySelector('#harnessRail [data-testid="harness-assistant-model-warnings"]')
          ?.textContent,
      ),
      roleWarnings: norm(
        document.querySelector('#harnessRail [data-testid="harness-role-model-warnings"]')
          ?.textContent,
      ),
      assistantLinkHref: link?.getAttribute("href") ?? null,
      assistantLinkText: norm(link?.textContent),
      linkCount: card
        ? card.querySelectorAll('a[href="/setup?tab=models&focus=assistant"]').length
        : 0,
    };
  });
}

async function waitRail(
  page: Page,
  predicate: (rail: RailState) => boolean,
  label: string,
  timeoutMs = 12000,
): Promise<RailState> {
  let last: RailState | null = null;
  let lastError: unknown = null;
  await waitFor(
    async () => {
      try {
        last = await readRail(page);
        return predicate(last);
      } catch (error) {
        lastError = error;
        return false;
      }
    },
    `${label}（最後狀態：${JSON.stringify(last)}${lastError ? ` / ${String(lastError)}` : ""}）`,
    timeoutMs,
    60,
  );
  return last!;
}

async function sendChat(page: Page, message: string): Promise<void> {
  const textarea = page.locator('#harnessRail textarea[aria-label="輸入給 AI 工作區的訊息"]');
  await textarea.fill(message);
  await page.locator('#harnessRail button[aria-label="送出訊息"]').click();
}

async function waitAiReply(page: Page, needle: string, timeout = 10000): Promise<void> {
  await page.waitForFunction(
    (text) => {
      const messages = Array.from(document.querySelectorAll("#harnessRail .chat-messages .msg.ai"));
      return messages.some((message) => (message.textContent ?? "").includes(text));
    },
    needle,
    { timeout },
  );
}

async function main(): Promise<void> {
  fs.rmSync(shotsDir, { recursive: true, force: true });
  fs.mkdirSync(shotsDir, { recursive: true });
  const fixture = buildFixture();
  const repoLocalConfig = path.join(repoRoot, "mkt.config.local.yaml");
  const repoEnv = path.join(repoRoot, ".env");
  const repoCredentials = path.join(repoRoot, ".credentials.yaml");
  const beforeLocalHash = sha256File(repoLocalConfig);
  const beforeEnvHash = sha256File(repoEnv);
  const beforeCredentialsHash = sha256File(repoCredentials);

  const completeCalls: Array<{ provider: string; id: string; baseUrl: string }> = [];
  const completeImpl: CompleteFn = async (model, _context) => {
    const provider = String((model as any).provider ?? "");
    const id = String((model as any).id ?? "");
    completeCalls.push({ provider, id, baseUrl: String((model as any).baseUrl ?? "") });
    const text = JSON.stringify({ reply: `E2E deterministic reply（${provider}/${id}）` });
    return {
      role: "assistant",
      content: [{ type: "text", text }],
      api: "openai-completions",
      provider,
      model: id,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      stopReason: "stop",
      timestamp: Date.now(),
    } as any;
  };
  const responderInputs: Array<any> = [];
  const innerResponder = createHarnessResponder({
    configPath: fixture.configPath,
    credentialsPath: fixture.credentialsPath,
    env: {},
    localMockOnly: true,
    timeoutMs: 10_000,
    completeImpl,
  });
  const harnessResponder = async (input: any) => {
    responderInputs.push({
      message: String(input?.message ?? ""),
      assistant_model: input?.harness?.assistant_model ?? null,
      role_execution_model: input?.harness?.role_execution_model ?? null,
      role_id: input?.harness?.role_id ?? null,
      scope_role: input?.scope?.roleId ?? null,
      scope_page: input?.scope?.page ?? null,
    });
    return await innerResponder.responder(input);
  };
  const providerModelFetcher = (async () => {
    throw new Error("E2E：不得呼叫外部模型 API");
  }) as unknown as typeof fetch;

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
    providerModelFetcher,
    providerCenterEnv: {},
    harnessResponder: harnessResponder as any,
  });
  const base = handle.url;

  const executablePath = findChromiumExecutable();
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
  });
  const contexts: BrowserContext[] = [];
  const trackedPages: Array<{ tracker: PageTracker; label: string }> = [];

  const openPage = async (label: string, viewport = DESKTOP_VIEWPORT) => {
    const opened = await newPage(browser, viewport);
    contexts.push(opened.context);
    trackedPages.push({ tracker: opened.tracker, label });
    return opened;
  };
  const assertTrackersClean = () => {
    for (const { tracker, label } of trackedPages) {
      assert.equal(
        tracker.pageErrors.length,
        0,
        `${label}: pageerror：${JSON.stringify(tracker.pageErrors)}`,
      );
      assert.equal(
        tracker.consoleErrors.length,
        0,
        `${label}: console.error：${JSON.stringify(tracker.consoleErrors)}`,
      );
      assert.equal(
        tracker.externalRequests.length,
        0,
        `${label}: 出現外部網路請求：${JSON.stringify(tracker.externalRequests)}`,
      );
    }
  };

  try {
    // ────────────────────────────────────────────────────────────────
    // A. TeamPage：角色模型設定
    // ────────────────────────────────────────────────────────────────
    const { page, tracker } = await openPage("desktop");

    // A0. 隔離驗證：provider center 讀 temp config。
    const snap0 = await getProviderCenter(base);
    assert.equal(snap0.config_path, fixture.configPath, "provider center 未使用隔離 temp config");
    assert.equal(snap0.snapshot.config_path, fixture.configPath, "provider center snapshot 未使用 temp config");
    assert.equal(
      snap0.enabled_llm_models.length,
      6,
      `啟用 LLM 模型數應為 6，實際 ${snap0.enabled_llm_models.length}`,
    );
    assert.equal(snap0.assistant_model.provider, CUSTOM_PROVIDER);
    assert.equal(snap0.assistant_model.model, MODELS.text);
    pass("隔離：provider center 使用 temp config，且只啟用 6 個 fake 模型");

    // A1. TeamPage 載入中提示（延遲 detail API）。
    let delayedDetail = true;
    const detailRoute = async (route: any) => {
      if (delayedDetail) {
        delayedDetail = false;
        await sleep(700);
      }
      await route.continue();
    };
    await page.route("**/api/roles/detail*", detailRoute);
    await gotoPage(page, `${base}/team`);
    await page.getByText("正在載入角色設定…").waitFor({ state: "visible", timeout: 6000 });
    await page.locator(".left-rail .bot-item").first().waitFor({ state: "visible", timeout: 10000 });
    await waitPickerLoaded(page, "team-role-model-picker");
    await page.unroute("**/api/roles/detail*", detailRoute);
    pass("TeamPage：載入中提示（正在載入角色設定…）可見");

    // A2. copywriter：無跟隨全域、picker 提示/連結、鍵盤 focus、搜尋過濾。
    await clickRoleAndWait(page, "copywriter");
    const copyCenter = await centerText(page);
    assert.ok(
      !/跟隨全域|follow\s*global|inherit\s*global/i.test(copyCenter),
      "Team 角色設定出現禁止的「跟隨全域」文案",
    );
    const disallowedOptions = await page.evaluate(() =>
      Array.from(document.querySelectorAll("#centerCanvas select option"))
        .map((option) => (option.textContent ?? "").trim())
        .filter((text) => /跟隨|follow|inherit/i.test(text)),
    );
    assert.deepEqual(disallowedOptions, [], "Team 角色設定出現禁止的跟隨全域選項");
    assert.ok(
      copyCenter.includes("套用全域模型範本（只複製一次，之後不連動）"),
      "Team 缺少只複製一次的全域模型範本說明",
    );
    assert.ok(
      copyCenter.includes("複製後與全域模型範本完全分離、不再連動"),
      "Team 缺少複製後不連動說明",
    );
    const initialCopyPicker = await readPicker(page, "team-role-model-picker");
    assert.equal(
      initialCopyPicker.selectValue,
      "anthropic::claude-sonnet-4-5",
      "copywriter 初始應顯示自己的明確 model_binding",
    );
    assert.ok(
      initialCopyPicker.rootText.includes("文案角色：建議繁體中文與創意文案能力。"),
      "copywriter 缺少角色用途提示",
    );
    assert.ok(initialCopyPicker.rootText.includes("建議能力："), "picker 缺少建議能力提示");
    assert.ok(
      initialCopyPicker.rootText.includes("能力標籤（選擇提示，不代表評測保證）"),
      "picker 缺少能力標籤說明",
    );
    assertModelInfoLinks(initialCopyPicker, "copywriter picker", "claude-sonnet-4-5");

    // 鍵盤 focus 可見 + 鍵盤輸入搜尋「視覺」只留 vision 模型。
    await page.getByRole("button", { name: "前往 Setup 設定供應商與模型" }).focus();
    await page.keyboard.press("Tab");
    const focusInfo = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      const style = el ? getComputedStyle(el) : null;
      return {
        id: el?.id ?? "",
        tag: el?.tagName ?? "",
        outlineStyle: style?.outlineStyle ?? "",
        outlineWidth: style?.outlineWidth ?? "",
      };
    });
    assert.equal(
      focusInfo.id,
      "team-role-model-picker-search",
      `Tab 後焦點應在模型搜尋框，實際 ${JSON.stringify(focusInfo)}`,
    );
    assert.ok(
      focusInfo.outlineStyle !== "none" && parseFloat(focusInfo.outlineWidth) >= 1,
      `鍵盤 focus 不可見：${JSON.stringify(focusInfo)}`,
    );
    await page.keyboard.type("視覺");
    await page.waitForFunction(
      () => {
        const select = document.querySelector("#team-role-model-picker-model") as HTMLSelectElement | null;
        if (!select) return false;
        const enabled = Array.from(select.options).filter((option) => !option.disabled && option.value);
        return enabled.length === 2 && enabled.every((option) => option.value.includes("vision"));
      },
      undefined,
      { timeout: 6000 },
    );
    const filterState = await readPicker(page, "team-role-model-picker");
    assert.ok(
      filterState.options.filter((option) => !option.disabled).every((option) => option.value.includes("e2e-vision")),
      "搜尋「視覺」後仍列出非 vision 模型",
    );
    await page.locator("#team-role-model-picker-search").fill("");
    await page.waitForFunction(
      () => {
        const select = document.querySelector("#team-role-model-picker-model") as HTMLSelectElement | null;
        if (!select) return false;
        return Array.from(select.options).filter((option) => !option.disabled && option.value).length === 6;
      },
      undefined,
      { timeout: 6000 },
    );
    pass("TeamPage：picker 鍵盤 focus 可見、搜尋可用且「視覺」只留 vision 模型");

    // 選擇 copywriter 的明確模型（與 strategist 不同 provider/model/thinking）。
    const copySelected = await chooseBinding(
      page,
      "team-role-model-picker",
      CUSTOM_PROVIDER,
      MODELS.text,
      "minimal",
    );
    assert.deepEqual(
      copySelected.chips.map((chip) => chip.text),
      ["文字", "繁體中文", "創意文案"],
      `copywriter 能力 chips 不符：${JSON.stringify(copySelected.chips)}`,
    );
    assert.ok(
      copySelected.chips.some((chip) => chip.title.startsWith("文字：")),
      "能力 chip 缺少用途提示 title",
    );
    assert.ok(
      copySelected.currentText.includes("custom-openai/e2e-text-model；thinking：minimal"),
      `目前綁定模型文字不符：${copySelected.currentText}`,
    );
    assert.ok(
      copySelected.rootText.includes("能力標籤來自模型目錄與保守推估；最新模型資訊請查上方外部連結。"),
      "picker 缺少能力標籤來源說明",
    );
    assert.ok(
      copySelected.rootText.includes("已啟用顯示 6 個模型；目前列出 6 個"),
      `picker 模型數說明不符：${copySelected.rootText.slice(0, 240)}`,
    );
    assertModelInfoLinks(copySelected, "copywriter picker", MODELS.text);
    assert.equal(copySelected.banners.length, 0, "合法綁定不應顯示警告 banner");

    const patchesBeforeCopy = tracker.rolePatchRequests.length;
    await page.getByRole("button", { name: "儲存角色設定" }).click();
    await waitRoleBinding(
      base,
      "copywriter",
      { provider: CUSTOM_PROVIDER, model: MODELS.text, thinking: "minimal" },
      "copywriter 儲存後 API 生效",
    );
    assert.equal(
      tracker.rolePatchRequests.length,
      patchesBeforeCopy + 1,
      "copywriter 儲存應送出一次 PATCH",
    );
    await page
      .locator("#centerCanvas .banner-green")
      .filter({ hasText: "角色設定已儲存" })
      .waitFor({ state: "visible", timeout: 8000 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot(page, "02-team-saved-success");
    await page.locator('[data-testid="team-role-model-picker-picker"]').scrollIntoViewIfNeeded();
    await shot(page, "01-team-model-section");
    pass("TeamPage：copywriter 明確模型（custom-openai/e2e-text-model/minimal）儲存成功、能力 chips 與 HF/Ollama 連結正確");

    // reload 後保留。
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".topbar");
    await clickRoleAndWait(page, "copywriter");
    const copyReloaded = await readPicker(page, "team-role-model-picker");
    assert.equal(copyReloaded.selectValue, "custom-openai::e2e-text-model");
    assert.equal(copyReloaded.thinkingValue, "minimal");
    pass("TeamPage：copywriter reload 後保留明確 model_binding");

    // A3. strategist：第二個角色，不同 provider/model/thinking；互不影響。
    await clickRoleAndWait(page, "strategist");
    const stratBefore = await readPicker(page, "team-role-model-picker");
    assert.ok(
      stratBefore.rootText.includes("策略規劃：建議推理、策略與創意文案能力。"),
      "strategist 缺少角色用途提示",
    );
    const stratSelected = await chooseBinding(
      page,
      "team-role-model-picker",
      DS_PROVIDER,
      MODELS.dsA,
      "high",
    );
    assert.deepEqual(
      stratSelected.chips.map((chip) => chip.text),
      ["文字", "推理", "策略"],
      `strategist 能力 chips 不符：${JSON.stringify(stratSelected.chips)}`,
    );
    assertModelInfoLinks(stratSelected, "strategist picker", MODELS.dsA);
    const patchesBeforeStrat = tracker.rolePatchRequests.length;
    await page.getByRole("button", { name: "儲存角色設定" }).click();
    await waitRoleBinding(
      base,
      "strategist",
      { provider: DS_PROVIDER, model: MODELS.dsA, thinking: "high" },
      "strategist 儲存後 API 生效",
    );
    assert.equal(tracker.rolePatchRequests.length, patchesBeforeStrat + 1);
    await page
      .locator("#centerCanvas .banner-green")
      .filter({ hasText: "角色設定已儲存" })
      .waitFor({ state: "visible", timeout: 8000 });
    // copywriter 不被 strategist 儲存影響。
    assertBinding(
      await getRoleDetail(base, "copywriter"),
      { provider: CUSTOM_PROVIDER, model: MODELS.text, thinking: "minimal" },
      "strategist 儲存後 copywriter 應不受影響",
    );
    await page.locator('[data-testid="team-role-model-picker-picker"]').scrollIntoViewIfNeeded();
    await shot(page, "03-team-strategist-model");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".topbar");
    await clickRoleAndWait(page, "strategist");
    const stratReloaded = await readPicker(page, "team-role-model-picker");
    assert.equal(stratReloaded.selectValue, "deepseek::mkt-ds-mode-a");
    assert.equal(stratReloaded.thinkingValue, "high");
    await clickRoleAndWait(page, "copywriter");
    const copyAgain = await readPicker(page, "team-role-model-picker");
    assert.equal(copyAgain.selectValue, "custom-openai::e2e-text-model");
    assert.equal(copyAgain.thinkingValue, "minimal");
    pass("TeamPage：兩個角色各自不同 provider/model/thinking，reload 各自保留且互不影響");

    // 非視覺 scope：assistant model 非 vision 時不應出現視覺警告。
    const copyRail = await waitRail(
      page,
      (rail) =>
        rail.exists &&
        rail.rows["角色執行模型"] ===
          "custom-openai/e2e-text-model（thinking：minimal；來源：角色明確綁定）",
      "copywriter Harness 卡顯示角色執行模型",
    );
    assert.ok(
      !copyRail.assistantWarnings.includes("不支援視覺"),
      `非視覺 scope 不應顯示視覺警告：${copyRail.assistantWarnings}`,
    );
    pass("Harness：非視覺 scope（copywriter）不顯示視覺缺失警告");

    // A4. vlm-visual-qa：必要視覺能力、非 vision 不可選/不可存、選 vision 成功。
    await clickRoleAndWait(page, "reviewers/vlm-visual-qa");
    const vlmRequiredText = await centerText(page);
    assert.ok(
      vlmRequiredText.includes("成品品檢官須實際看圖，只能選擇具備視覺理解能力的模型。"),
      "vlm-visual-qa 缺少視覺硬限制說明",
    );
    const vlmPicker = await readPicker(page, "team-role-model-picker");
    assert.ok(
      vlmPicker.rootText.includes("必要能力（缺少時不可儲存）：視覺理解（看圖、讀圖表與版面品檢）"),
      "vlm picker 缺少必要能力提示",
    );
    assert.ok(
      vlmPicker.rootText.includes("視覺品檢：必須具備視覺理解能力（硬性限制）。"),
      "vlm picker 缺少角色用途提示",
    );
    assert.ok(
      vlmPicker.rootText.includes("已啟用顯示 6 個模型；目前列出 2 個，因必要能力（視覺理解）已隱藏 4 個不符合的模型"),
      `vlm picker 過濾數量說明不符：${vlmPicker.rootText.slice(0, 360)}`,
    );
    assert.ok(
      vlmPicker.excludedText.includes("已隱藏：") &&
        vlmPicker.excludedText.includes("缺少：視覺理解"),
      `vlm picker 缺少已隱藏原因：${vlmPicker.excludedText}`,
    );
    assert.ok(
      vlmPicker.excludedText.includes("另有 1 個"),
      `vlm picker 應摺疊其餘排除模型：${vlmPicker.excludedText}`,
    );
    const visionOption = vlmPicker.options.find((option) => option.value === "custom-openai::e2e-vision-model");
    assert.ok(visionOption && !visionOption.disabled, "vlm picker 應可選 e2e-vision-model");
    for (const option of vlmPicker.options) {
      if (
        option.value.includes(MODELS.text) ||
        option.value.includes(MODELS.reasoner) ||
        option.value.includes(MODELS.dsA) ||
        option.value.includes(MODELS.dsB)
      ) {
        assert.ok(option.disabled, `非 vision 模型 ${option.value} 應被 disabled 或隱藏`);
      }
    }
    assert.ok(
      vlmPicker.banners.some(
        (banner) =>
          banner.cls.includes("banner-red") &&
          banner.text.includes("不在已啟用模型清單中") &&
          banner.text.includes("視覺理解"),
      ),
      `vlm 目前綁定（google/gemini-2.5-pro）應顯示必要能力不足警示：${JSON.stringify(vlmPicker.banners)}`,
    );

    // 嘗試儲存：應被前端阻止且不送 PATCH。
    const patchesBeforeVlmBlocked = tracker.rolePatchRequests.length;
    await page.getByRole("button", { name: "儲存角色設定" }).click();
    await page
      .locator("#centerCanvas .banner-red")
      .filter({ hasText: "視覺理解" })
      .first()
      .waitFor({ state: "visible", timeout: 5000 });
    await sleep(250);
    assert.equal(
      tracker.rolePatchRequests.length,
      patchesBeforeVlmBlocked,
      "vlm 缺 vision 時儲存應被前端阻止，不得送出 PATCH",
    );
    assertBinding(
      await getRoleDetail(base, "reviewers/vlm-visual-qa"),
      { provider: "google", model: "gemini-2.5-pro", thinking: "medium" },
      "vlm 被阻止後 API 綁定應維持原值",
    );
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot(page, "04-team-vlm-blocked-error");
    pass("TeamPage：vlm-visual-qa 缺 vision 時顯示必要能力提示、非 vision 不可選且儲存被阻止");

    // 選擇 vision 模型 → 儲存成功。
    const vlmSelected = await chooseBinding(
      page,
      "team-role-model-picker",
      CUSTOM_PROVIDER,
      MODELS.vision,
      "low",
    );
    assert.ok(
      vlmSelected.chips.some((chip) => chip.text === "視覺理解"),
      `vlm 選 vision 模型後應顯示視覺理解 chip：${JSON.stringify(vlmSelected.chips)}`,
    );
    assert.ok(
      vlmSelected.chips.some((chip) => chip.text === "視覺設計"),
      "vlm 選 vision 模型後應顯示視覺設計 chip",
    );
    assertModelInfoLinks(vlmSelected, "vlm picker", MODELS.vision);
    assert.equal(vlmSelected.banners.length, 0, "vlm 選 vision 後不應再顯示必要能力警示");
    await page.locator('[data-testid="team-role-model-picker-picker"]').scrollIntoViewIfNeeded();
    await shot(page, "05-team-vlm-required-selected");
    await page.getByRole("button", { name: "儲存角色設定" }).click();
    await waitRoleBinding(
      base,
      "reviewers/vlm-visual-qa",
      { provider: CUSTOM_PROVIDER, model: MODELS.vision, thinking: "low" },
      "vlm 選 vision 模型後儲存成功",
    );
    await page
      .locator("#centerCanvas .banner-green")
      .filter({ hasText: "角色設定已儲存" })
      .waitFor({ state: "visible", timeout: 8000 });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".topbar");
    await clickRoleAndWait(page, "reviewers/vlm-visual-qa");
    const vlmReloaded = await readPicker(page, "team-role-model-picker");
    assert.equal(vlmReloaded.selectValue, "custom-openai::e2e-vision-model");
    assert.equal(vlmReloaded.thinkingValue, "low");
    assert.ok(vlmReloaded.chips.some((chip) => chip.text === "視覺理解"));
    pass("TeamPage：vlm-visual-qa 選 vision 模型成功儲存且 reload 保留");

    // A5. 缺 model_binding 的自訂角色：顯示需設定、阻止儲存、長文字不破版。
    await clickRoleAndWait(page, UNBOUND_ROLE);
    const unboundCenter = await centerText(page);
    assert.ok(
      unboundCenter.includes("此角色尚未設定明確模型綁定；儲存前必須選擇 provider / model（角色不會自動繼承全域模型範本）。"),
      "缺 binding 角色缺少明確需設定提示",
    );
    assert.equal(
      (await page.locator("#centerCanvas h1").innerText()).trim(),
      UNBOUND_ROLE_NAME,
      "自訂角色長名稱未正確顯示",
    );
    const unboundPicker = await readPicker(page, "team-role-model-picker");
    assert.equal(unboundPicker.selectValue, "", "缺 binding 角色 picker 應為未選取狀態");
    assert.ok(
      unboundPicker.rootText.includes("尚未設定明確模型綁定；請從清單選擇 provider / model"),
      "缺 binding picker 缺少提示",
    );
    await checkNoHorizontalOverflow(page, "Team 缺 binding 長文字角色");
    await checkCenterNoOverflow(page, "Team 缺 binding 長文字角色");
    const pickerOverflow = await page.evaluate(() =>
      Array.from(document.querySelectorAll(".model-picker")).map((el) => ({
        sw: el.scrollWidth,
        cw: el.clientWidth,
      })),
    );
    for (const item of pickerOverflow) {
      assert.ok(item.sw <= item.cw + 1, `長文字造成 model-picker 內部橫向溢出：${JSON.stringify(item)}`);
    }
    const patchesBeforeUnbound = tracker.rolePatchRequests.length;
    await page.getByRole("button", { name: "儲存角色設定" }).click();
    await page
      .locator("#centerCanvas .banner-red")
      .filter({ hasText: "請選擇明確的供應商與模型（必填；角色不會自動繼承全域模型範本）" })
      .first()
      .waitFor({ state: "visible", timeout: 5000 });
    await sleep(250);
    assert.equal(
      tracker.rolePatchRequests.length,
      patchesBeforeUnbound,
      "缺 model_binding 角色儲存應被前端阻止，不得送出 PATCH",
    );
    const unboundAfterBlocked = await getRoleDetail(base, UNBOUND_ROLE);
    assert.ok(!unboundAfterBlocked.model_binding, "缺 binding 角色被阻止後仍不應有 model_binding");
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot(page, "06-team-unbound-blocked-error");
    // 補選模型後可成功儲存。
    await chooseBinding(
      page,
      "team-role-model-picker",
      CUSTOM_PROVIDER,
      MODELS.reasoner,
      "medium",
    );
    await page.getByRole("button", { name: "儲存角色設定" }).click();
    await waitRoleBinding(
      base,
      UNBOUND_ROLE,
      { provider: CUSTOM_PROVIDER, model: MODELS.reasoner, thinking: "medium" },
      "缺 binding 角色補選模型後儲存成功",
    );
    await page
      .locator("#centerCanvas .banner-green")
      .filter({ hasText: "角色設定已儲存" })
      .waitFor({ state: "visible", timeout: 8000 });
    pass("TeamPage：缺 model_binding 的角色顯示需設定、阻止儲存且長文字不破版；補選後可儲存");

    // A6. 套用全域範本（只複製一次）：儲存後僅 role model_binding 改變。
    await clickRoleAndWait(page, "pm-macro");
    const templateSelect = page.locator("#team-template-slot");
    const templateOptions = await templateSelect
      .locator("option")
      .evaluateAll((els) =>
        els.map((el) => ({
          value: (el as HTMLOptionElement).value,
          text: (el.textContent ?? "").trim(),
        })),
      );
    assert.ok(
      templateOptions.some(
        (option) =>
          option.value === "reasoning-high" &&
          option.text.includes("策略推理主力") &&
          option.text.includes("custom-openai / e2e-reasoner-model"),
      ),
      `Team 缺少 reasoning-high 全域範本選項：${JSON.stringify(templateOptions)}`,
    );
    await templateSelect.selectOption("reasoning-high");
    await page.getByRole("button", { name: "複製到本角色" }).click();
    await waitPickerValue(page, "team-role-model-picker", {
      select: "custom-openai::e2e-reasoner-model",
      thinking: "high",
    });
    await page
      .locator("#centerCanvas .banner-green")
      .filter({ hasText: "已複製全域模型範本" })
      .waitFor({ state: "visible", timeout: 6000 });
    const copiedCenter = await centerText(page);
    assert.ok(
      copiedCenter.includes("只會複製 provider / model / thinking 到本角色自己的 model_binding；複製後與全域模型範本完全分離、不再連動。"),
      "Team 缺少複製後不連動說明",
    );
    await page.getByRole("button", { name: "儲存角色設定" }).click();
    await waitRoleBinding(
      base,
      "pm-macro",
      { provider: CUSTOM_PROVIDER, model: MODELS.reasoner, thinking: "high" },
      "pm-macro 套用全域範本後儲存",
    );
    await page
      .locator("#centerCanvas .banner-green")
      .filter({ hasText: "角色設定已儲存" })
      .waitFor({ state: "visible", timeout: 8000 });
    await page.locator("#team-template-slot").scrollIntoViewIfNeeded();
    await shot(page, "07-team-template-copied");
    pass("TeamPage：套用全域範本（只複製一次）後儲存，角色有自己的 model_binding");

    // ────────────────────────────────────────────────────────────────
    // B. SetupPage：全域範本說明 + AI 工作區助理模型
    // ────────────────────────────────────────────────────────────────
    let delayedProviders = true;
    let releaseProviderLoad: (() => void) | null = null;
    const providerRoute = async (route: any) => {
      if (delayedProviders) {
        delayedProviders = false;
        await new Promise<void>((resolve) => {
          releaseProviderLoad = resolve;
        });
      }
      await route.continue();
    };
    await page.route("**/api/setup/providers", providerRoute);
    await gotoPage(page, `${base}/setup?tab=models`);
    try {
      await page.getByText("正在載入供應商與模型目錄…").waitFor({ state: "visible", timeout: 6000 });
    } finally {
      (releaseProviderLoad as (() => void) | null)?.();
    }
    await page.locator("#assistant-model-section").waitFor({ state: "attached", timeout: 12000 });
    await page
      .locator('[data-testid="setup-assistant-model-picker-current"]')
      .waitFor({ state: "visible", timeout: 10000 });
    await waitPickerLoaded(page, "setup-assistant-model-picker");
    await page.unroute("**/api/setup/providers", providerRoute);
    pass("SetupPage：載入中提示（正在載入供應商與模型目錄…）可見");

    const setupCenter = normalizeText(await centerText(page));
    for (const needle of [
      "全域模型範本（只供新建角色或複製參考）",
      "這些範本不會被任何角色自動繼承，也不參與角色 runtime 執行；角色一律使用自己的明確模型綁定。",
      "全域模型範本只作設定參考；修改此處不會改變既有角色的執行模型。",
      "AI 工作區助理模型",
      "只用於右側 AI 工作區（Harness）對話，不影響任何角色執行模型；與角色模型完全分離（SSOT §9.3）。",
      fixture.configPath,
    ]) {
      assert.ok(setupCenter.includes(needle), `SetupPage 缺少文案或隔離路徑：${needle}`);
    }
    const assistantSection = page.locator("#assistant-model-section");
    assert.ok(
      (await assistantSection.locator('[data-testid="setup-assistant-model-picker-picker"]').count()) === 1,
      "Setup 缺少 AI 工作區助理模型 picker",
    );
    const initialAssistantSectionText = normalizeText(await assistantSection.innerText());
    assert.ok(
      initialAssistantSectionText.includes("目前已儲存助理模型：custom-openai/e2e-text-model；thinking：low"),
      `Setup 助理目前已儲存顯示不符：${initialAssistantSectionText.slice(0, 400)}`,
    );
    const initialAssistant = await readPicker(page, "setup-assistant-model-picker");
    assert.equal(initialAssistant.selectValue, "custom-openai::e2e-text-model");
    assert.equal(initialAssistant.thinkingValue, "low");
    assert.ok(
      initialAssistant.rootText.includes(
        "AI 工作區助理：建議文字與繁體中文能力；需要檢視圖片成品（美術／影音視覺工作）時必須具備 vision 能力。此設定不影響角色執行。",
      ),
      "Setup 助理模型 picker 缺用途提示",
    );
    assert.ok(initialAssistant.rootText.includes("建議能力："), "Setup 助理 picker 缺建議能力");
    assertModelInfoLinks(initialAssistant, "setup assistant picker", MODELS.text);
    pass("SetupPage：全域模型範本區明示只供範本、不是角色 runtime 繼承；AI 工作區助理模型為獨立區塊");

    // 修改 assistant_model（選一個與角色不同的模型）。
    const assistantSelected = await chooseBinding(
      page,
      "setup-assistant-model-picker",
      DS_PROVIDER,
      MODELS.dsB,
      "medium",
    );
    const assistantChips = assistantSelected.chips.map((chip) => chip.text);
    for (const expectedChip of ["文字", "高速低成本", "結構化輸出"]) {
      assert.ok(assistantChips.includes(expectedChip), `助理模型 chips 缺 ${expectedChip}：${assistantChips}`);
    }
    const slotRequestsBeforeAssistant = tracker.modelSlotRequests.length;
    await page.getByRole("button", { name: "儲存 AI 工作區助理模型" }).click();
    await page
      .locator("#assistant-model-section .banner-green")
      .filter({ hasText: "已儲存 AI 工作區助理模型" })
      .waitFor({ state: "visible", timeout: 8000 });
    assert.equal(
      tracker.modelSlotRequests.length,
      slotRequestsBeforeAssistant + 1,
      "助理模型儲存應送出一次 PUT /api/setup/model-slots",
    );
    await waitFor(
      async () => {
        const snap = await getProviderCenter(base);
        return (
          snap.assistant_model?.configured === true &&
          snap.assistant_model?.provider === DS_PROVIDER &&
          snap.assistant_model?.model === MODELS.dsB &&
          (snap.assistant_model?.thinking ?? "") === "medium"
        );
      },
      "assistant_model 寫入 temp config",
    );
    const snapAfterAssistant = await getProviderCenter(base);
    assert.equal(snapAfterAssistant.assistant_model.credential_ready, true);
    assert.equal(snapAfterAssistant.assistant_model.vision_ready, false);
    assert.deepEqual(
      [...snapAfterAssistant.assistant_model.capabilities].sort(),
      ["fast_cheap", "structured_output", "text"],
      `assistant_model capabilities 不符：${JSON.stringify(snapAfterAssistant.assistant_model.capabilities)}`,
    );
    assert.ok(
      normalizeText(await assistantSection.innerText()).includes(
        "目前已儲存助理模型：deepseek/mkt-ds-mode-b；thinking：medium",
      ),
      "Setup 助理目前已儲存顯示未更新",
    );
    // 角色模型不受 assistant model 影響。
    for (const [ref, expected] of [
      ["copywriter", { provider: CUSTOM_PROVIDER, model: MODELS.text, thinking: "minimal" }],
      ["strategist", { provider: DS_PROVIDER, model: MODELS.dsA, thinking: "high" }],
      ["reviewers/vlm-visual-qa", { provider: CUSTOM_PROVIDER, model: MODELS.vision, thinking: "low" }],
      ["pm-macro", { provider: CUSTOM_PROVIDER, model: MODELS.reasoner, thinking: "high" }],
    ] as const) {
      assertBinding(await getRoleDetail(base, ref), expected, `修改 assistant_model 後 ${ref} 應不變`);
    }
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".topbar");
    await page.locator("#assistant-model-section").waitFor({ state: "attached", timeout: 12000 });
    await waitPickerLoaded(page, "setup-assistant-model-picker");
    const assistantReloaded = await readPicker(page, "setup-assistant-model-picker");
    assert.equal(assistantReloaded.selectValue, "deepseek::mkt-ds-mode-b");
    assert.equal(assistantReloaded.thinkingValue, "medium");
    assert.ok(
      normalizeText(await assistantSection.innerText()).includes(
        "目前已儲存助理模型：deepseek/mkt-ds-mode-b；thinking：medium",
      ),
      "Setup reload 後助理模型顯示不符",
    );
    await assistantSection.scrollIntoViewIfNeeded();
    await shot(page, "08-setup-assistant-section");
    pass("SetupPage：助理模型改為 deepseek/mkt-ds-mode-b/medium，儲存+reload 反映且角色模型不受影響");

    // 修改全域槽位 reasoning-high：已儲存角色（pm-macro）不應改變。
    const slotCard = page.locator(".card.card-sm").filter({ hasText: "reasoning-high" }).first();
    await slotCard.scrollIntoViewIfNeeded();
    const slotSelects = slotCard.locator("select");
    assert.ok((await slotSelects.count()) >= 2, "找不到全域模型範本 select");
    await slotSelects.nth(0).selectOption(`${DS_PROVIDER}::${MODELS.dsB}`);
    await page.getByRole("button", { name: "儲存全域模型範本", exact: true }).click();
    await page
      .locator("#centerCanvas .banner-green")
      .filter({ hasText: "已儲存全域模型範本與生圖引擎綁定" })
      .waitFor({ state: "visible", timeout: 8000 });
    await waitFor(
      async () => {
        const snap = await getProviderCenter(base);
        const slot = snap.llm_slots.find((item: any) => item.slot === "reasoning-high");
        return Boolean(slot && slot.provider === DS_PROVIDER && slot.model === MODELS.dsB);
      },
      "全域槽位 reasoning-high 更新",
    );
    const snapAfterSlots = await getProviderCenter(base);
    const reasoningSlot = snapAfterSlots.llm_slots.find((item: any) => item.slot === "reasoning-high");
    assert.equal(reasoningSlot.thinking, "high", "slot thinking 應維持原值 high");
    assert.equal(
      snapAfterSlots.assistant_model.model,
      MODELS.dsB,
      "修改全域槽位不應改動 assistant_model",
    );
    assert.equal(snapAfterSlots.assistant_model.thinking, "medium");
    assertBinding(
      await getRoleDetail(base, "pm-macro"),
      { provider: CUSTOM_PROVIDER, model: MODELS.reasoner, thinking: "high" },
      "修改全域槽位後 pm-macro（曾複製範本）不應改變",
    );
    for (const [ref, expected] of [
      ["copywriter", { provider: CUSTOM_PROVIDER, model: MODELS.text, thinking: "minimal" }],
      ["strategist", { provider: DS_PROVIDER, model: MODELS.dsA, thinking: "high" }],
      ["reviewers/vlm-visual-qa", { provider: CUSTOM_PROVIDER, model: MODELS.vision, thinking: "low" }],
    ] as const) {
      assertBinding(await getRoleDetail(base, ref), expected, `修改全域槽位後 ${ref} 應不變`);
    }
    await page.locator(".card.card-sm").filter({ hasText: "reasoning-high" }).first().scrollIntoViewIfNeeded();
    await shot(page, "09-setup-global-templates-updated");
    pass("SetupPage：修改全域槽位 reasoning-high 不改變已儲存角色 model_binding 與 assistant_model");

    // ────────────────────────────────────────────────────────────────
    // C. HarnessChatRail：角色執行模型 vs AI 助理模型 + responder 接線
    // ────────────────────────────────────────────────────────────────
    await page.locator("nav.topnav").getByRole("link", { name: "Team", exact: true }).click();
    await page.waitForSelector(".left-rail .bot-item");
    await clickRoleAndWait(page, "art-director");
    const artHint = await readPicker(page, "team-role-model-picker");
    assert.ok(
      artHint.rootText.includes("必要能力（缺少時不可儲存）：視覺理解（看圖、讀圖表與版面品檢）"),
      "art-director picker 缺少必要視覺能力提示",
    );
    assert.ok(
      artHint.rootText.includes("美術設計：必須具備視覺理解；建議視覺設計能力。"),
      "art-director picker 缺少角色用途提示",
    );
    // 設定 art-director 明確 vision 模型（與助理模型不同）。
    await chooseBinding(
      page,
      "team-role-model-picker",
      CUSTOM_PROVIDER,
      MODELS.vision,
      "low",
    );
    await page.getByRole("button", { name: "儲存角色設定" }).click();
    await waitRoleBinding(
      base,
      "art-director",
      { provider: CUSTOM_PROVIDER, model: MODELS.vision, thinking: "low" },
      "art-director 儲存 vision 模型綁定",
    );
    await page
      .locator("#centerCanvas .banner-green")
      .filter({ hasText: "角色設定已儲存" })
      .waitFor({ state: "visible", timeout: 8000 });

    const railWarning = await waitRail(
      page,
      (rail) =>
        rail.exists &&
        rail.rows["角色執行模型"] ===
          "custom-openai/e2e-vision-model（thinking：low；來源：角色明確綁定）" &&
        rail.rows["AI 助理模型"] === "deepseek/mkt-ds-mode-b（thinking：medium；金鑰就緒）",
      "art-director Harness 卡顯示角色執行模型與 AI 助理模型",
    );
    assert.ok(
      railWarning.assistantWarnings.includes(
        "目前助理模型不支援視覺，無法檢視圖片成品；請改用具 vision 能力的模型",
      ),
      `視覺 scope 缺 vision 應顯示明確警告，實際：${railWarning.assistantWarnings}`,
    );
    assert.equal(
      railWarning.assistantLinkHref,
      "/setup?tab=models&focus=assistant",
      "Harness 助理模型設定連結錯誤",
    );
    assert.ok(
      railWarning.assistantLinkText.includes("前往 Setup 設定 AI 工作區助理模型"),
      "Harness 助理模型連結文案不符",
    );
    assert.notEqual(railWarning.rows["角色執行模型"], railWarning.rows["AI 助理模型"]);
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot(page, "10-harness-role-assistant-vision-warning");
    pass("Harness：art-director 視覺 scope 顯示角色執行模型 vs 助理模型，缺 vision 警告可見");

    // 送出 chat：responder 必須使用 assistant_model（deepseek/mkt-ds-mode-b），非角色模型。
    const beforeChatCount = completeCalls.length;
    await sendChat(page, "請幫我看這張圖的版面");
    await waitAiReply(page, "E2E deterministic reply（deepseek/mkt-ds-mode-b）");
    assert.equal(completeCalls.length, beforeChatCount + 1, "chat 應呼叫 responder complete 一次");
    const firstCall = completeCalls[completeCalls.length - 1]!;
    assert.equal(firstCall.provider, DS_PROVIDER);
    assert.equal(firstCall.id, MODELS.dsB);
    assert.match(firstCall.baseUrl, /^http:\/\/127\.0\.0\.1:/, "responder 模型 baseUrl 應為 loopback fake");
    const firstInput = responderInputs[responderInputs.length - 1];
    assert.equal(firstInput.message, "請幫我看這張圖的版面");
    assert.equal(firstInput.scope_role, "art-director");
    assert.equal(firstInput.assistant_model?.provider, DS_PROVIDER);
    assert.equal(firstInput.assistant_model?.model, MODELS.dsB);
    assert.equal(firstInput.role_execution_model?.provider, CUSTOM_PROVIDER);
    assert.equal(firstInput.role_execution_model?.model, MODELS.vision);
    assert.notEqual(
      `${firstInput.assistant_model?.provider}/${firstInput.assistant_model?.model}`,
      `${firstInput.role_execution_model?.provider}/${firstInput.role_execution_model?.model}`,
      "assistant_model 與 role_execution_model 應分離",
    );
    const chatReq = tracker.chatRequests.at(-1);
    assert.equal(chatReq?.message, "請幫我看這張圖的版面");
    const chatResp = tracker.chatResponses.at(-1);
    assert.equal(chatResp?.responderMode, "model");
    assert.ok(String(chatResp?.reply).includes("E2E deterministic reply"));
    pass("Harness chat：responder 使用 assistant_model（deepseek/mkt-ds-mode-b），非角色模型（custom-openai/e2e-vision-model）");

    // 點 Harness 連結 → 切到 Setup assistant 區塊並 focus。
    await page.locator('#harnessRail a[href="/setup?tab=models&focus=assistant"]').click();
    await page.waitForFunction(
      () => {
        const params = new URLSearchParams(window.location.search);
        return (
          window.location.pathname === "/setup" &&
          params.get("tab") === "models" &&
          params.get("focus") === "assistant"
        );
      },
      undefined,
      { timeout: 8000 },
    );
    await page.locator("#assistant-model-section").waitFor({ state: "visible", timeout: 12000 });
    await deviceWaitFocusAssistant(page);
    await waitPickerLoaded(page, "setup-assistant-model-picker");
    const activeTabLabel = normalizeText(await page.locator(".tabs .tab-btn.active").innerText());
    assert.equal(activeTabLabel, "模型與供應商", `Harness 連結應切到模型與供應商 tab，實際：${activeTabLabel}`);
    pass("Harness 連結：導向 /setup?tab=models&focus=assistant 並聚焦 AI 工作區助理模型區塊");

    // 切到有 vision 的 assistant model（e2e-vision-alt）→ 警告消失。
    await chooseBinding(page, "setup-assistant-model-picker", CUSTOM_PROVIDER, MODELS.visionAlt, "low");
    const slotReqBeforeVision = tracker.modelSlotRequests.length;
    await page.getByRole("button", { name: "儲存 AI 工作區助理模型" }).click();
    await page
      .locator("#assistant-model-section .banner-green")
      .filter({ hasText: "已儲存 AI 工作區助理模型" })
      .waitFor({ state: "visible", timeout: 8000 });
    assert.equal(tracker.modelSlotRequests.length, slotReqBeforeVision + 1);
    await waitFor(
      async () => {
        const snap = await getProviderCenter(base);
        return (
          snap.assistant_model?.provider === CUSTOM_PROVIDER &&
          snap.assistant_model?.model === MODELS.visionAlt &&
          (snap.assistant_model?.thinking ?? "") === "low"
        );
      },
      "assistant_model 切到 e2e-vision-alt",
    );
    const snapVisionAssistant = await getProviderCenter(base);
    assert.equal(snapVisionAssistant.assistant_model.vision_ready, true);
    assert.ok(snapVisionAssistant.assistant_model.capabilities.includes("vision"));
    assert.ok(
      normalizeText(await assistantSection.innerText()).includes(
        "此助理模型未標示視覺能力",
      ) === false,
      "切到 vision 助理模型後 Setup 不應再顯示缺視覺提示",
    );
    pass("SetupPage：assistant model 切到 e2e-vision-alt（具 vision）並儲存");

    // 回 Team art-director：警告消失、兩欄各自正確。
    await page.locator("nav.topnav").getByRole("link", { name: "Team", exact: true }).click();
    await page.waitForSelector(".left-rail .bot-item");
    await clickRoleAndWait(page, "art-director");
    const railCleared = await waitRail(
      page,
      (rail) =>
        rail.exists &&
        rail.rows["角色執行模型"] ===
          "custom-openai/e2e-vision-model（thinking：low；來源：角色明確綁定）" &&
        rail.rows["AI 助理模型"] ===
          "custom-openai/e2e-vision-alt（thinking：low；金鑰就緒；具視覺能力）",
      "art-director Harness 卡顯示 assistant 切到 vision 模型",
    );
    assert.ok(
      !railCleared.assistantWarnings.includes("不支援視覺"),
      `切到 vision 助理模型後視覺警告應消失，實際：${railCleared.assistantWarnings}`,
    );
    assert.equal(railCleared.assistantWarnings, "", `切到 vision 助理模型後應無 assistant 警告：${railCleared.assistantWarnings}`);
    assert.notEqual(railCleared.rows["角色執行模型"], railCleared.rows["AI 助理模型"]);
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot(page, "11-harness-vision-cleared");
    pass("Harness：assistant 切到具 vision 模型後視覺警告消失，角色與助理模型仍各自顯示正確");

    // 第二次 chat：responder 應用 e2e-vision-alt，不是角色模型。
    const beforeChat2 = completeCalls.length;
    await sendChat(page, "第二次訊息：確認視覺助理模型");
    await waitAiReply(page, "E2E deterministic reply（custom-openai/e2e-vision-alt）");
    assert.equal(completeCalls.length, beforeChat2 + 1);
    const secondCall = completeCalls[completeCalls.length - 1]!;
    assert.equal(secondCall.provider, CUSTOM_PROVIDER);
    assert.equal(secondCall.id, MODELS.visionAlt);
    const secondInput = responderInputs[responderInputs.length - 1];
    assert.equal(secondInput.message, "第二次訊息：確認視覺助理模型");
    assert.equal(secondInput.assistant_model?.provider, CUSTOM_PROVIDER);
    assert.equal(secondInput.assistant_model?.model, MODELS.visionAlt);
    assert.equal(secondInput.role_execution_model?.provider, CUSTOM_PROVIDER);
    assert.equal(secondInput.role_execution_model?.model, MODELS.vision);
    pass("Harness chat：assistant 切換後 responder 立即使用新 assistant_model（e2e-vision-alt）");

    // ────────────────────────────────────────────────────────────────
    // D. UI/UX：1440×900 無溢出與窄幅兩張截圖、console/pageerror=0
    // ────────────────────────────────────────────────────────────────
    await page.evaluate(() => window.scrollTo(0, 0));
    await checkNoHorizontalOverflow(page, "desktop Team");
    await checkCenterNoOverflow(page, "desktop Team");
    await gotoPage(page, `${base}/setup?tab=models`);
    await page.locator("#assistant-model-section").waitFor({ state: "attached", timeout: 12000 });
    await waitPickerLoaded(page, "setup-assistant-model-picker");
    await checkNoHorizontalOverflow(page, "desktop Setup");
    await checkCenterNoOverflow(page, "desktop Setup");
    assertTrackersClean();
    pass("UI/UX：1440×900 Team/Setup 無橫向溢出、console/pageerror 為 0、無外部請求");

    // 窄幅（1024×768，沿用既有窄版 drawer 斷點）截圖兩張。
    const narrow = await openPage("narrow", NARROW_VIEWPORT);
    await gotoPage(narrow.page, `${base}/team`);
    await narrow.page.locator(".left-rail .bot-item").first().waitFor({ state: "visible", timeout: 10000 });
    await clickRoleAndWait(narrow.page, "copywriter");
    await checkNarrowNoHorizontalOverflow(narrow.page, "narrow Team");
    await narrow.page.locator('[data-testid="team-role-model-picker-picker"]').scrollIntoViewIfNeeded();
    await shot(narrow.page, "12-narrow-team-model");
    await gotoPage(narrow.page, `${base}/setup?tab=models`);
    await narrow.page.locator("#assistant-model-section").waitFor({ state: "attached", timeout: 12000 });
    await waitPickerLoaded(narrow.page, "setup-assistant-model-picker");
    await checkNarrowNoHorizontalOverflow(narrow.page, "narrow Setup");
    await narrow.page.locator("#assistant-model-section").scrollIntoViewIfNeeded();
    await shot(narrow.page, "13-narrow-setup-assistant");
    assertTrackersClean();
    pass("UI/UX：窄幅 1024×768 Team/Setup 無橫向溢出，已截圖兩張");

    // 隔離與零污染最終檢查。
    assert.equal(sha256File(repoLocalConfig), beforeLocalHash, "真實 mkt.config.local.yaml 被改動（應只用 temp config）");
    assert.equal(sha256File(repoEnv), beforeEnvHash, "真實 .env 被改動");
    assert.equal(sha256File(repoCredentials), beforeCredentialsHash, "真實 .credentials.yaml 被改動／建立");
    assert.ok(
      fs.readFileSync(fixture.configPath, "utf8").includes("# model-settings e2e 註解保留驗證"),
      "temp config 註解保留驗證失敗",
    );
    const finalSnap = await getProviderCenter(base);
    assert.equal(finalSnap.config_path, fixture.configPath, "最終 provider center 應仍指向 temp config");
    pass("隔離：真實 .env／mkt.config.local.yaml／.credentials.yaml 未改動，temp config 註解保留");

    // final snapshot 驗證
    const finalContext = await getHarnessContext(base, {
      tenant: TENANT,
      brand: BRAND,
      page: "/team",
      roleIntent: "art-director",
      mode: "intel",
    });
    assert.equal(finalContext.snapshot.role_execution_model.provider, CUSTOM_PROVIDER);
    assert.equal(finalContext.snapshot.role_execution_model.model, MODELS.vision);
    assert.equal(finalContext.snapshot.assistant_model.provider, CUSTOM_PROVIDER);
    assert.equal(finalContext.snapshot.assistant_model.model, MODELS.visionAlt);
    assert.deepEqual(finalContext.snapshot.assistant_warnings, []);

    const summary = {
      checks: checks.length,
      checkNames: checks,
      screenshots,
      shotsDir,
      configPathIsTemp: finalSnap.config_path === fixture.configPath,
      final: {
        assistant_model: {
          provider: finalSnap.assistant_model.provider,
          model: finalSnap.assistant_model.model,
          thinking: finalSnap.assistant_model.thinking,
          vision_ready: finalSnap.assistant_model.vision_ready,
        },
        roles: {
          copywriter: (await getRoleDetail(base, "copywriter")).model_binding,
          strategist: (await getRoleDetail(base, "strategist")).model_binding,
          vlm_visual_qa: (await getRoleDetail(base, "reviewers/vlm-visual-qa")).model_binding,
          pm_macro: (await getRoleDetail(base, "pm-macro")).model_binding,
          art_director: (await getRoleDetail(base, "art-director")).model_binding,
          unbound_e2e: (await getRoleDetail(base, UNBOUND_ROLE)).model_binding ?? null,
        },
        global_reasoning_high_slot: reasoningSlot,
        completeCalls,
        externalRequests: trackedPages.reduce((acc, item) => acc + item.tracker.externalRequests.length, 0),
      },
    };
    console.log("MODEL_SETTINGS_E2E_PASS", JSON.stringify(summary));
  } finally {
    for (const context of contexts) {
      await context.close().catch(() => {});
    }
    await browser.close().catch(() => {});
    await handle.close().catch(() => {});
    fs.rmSync(fixture.tempRoot, { recursive: true, force: true });
  }
}

async function deviceWaitFocusAssistant(page: Page): Promise<void> {
  await page.waitForFunction(
    () => document.activeElement?.id === "assistant-model-section",
    undefined,
    { timeout: 8000 },
  );
}

main().catch((error) => {
  console.error("MODEL_SETTINGS_E2E_FAIL", error);
  process.exit(1);
});
