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
    providerModelFetcher: (async () => {
      throw new Error("E2E：不得呼叫外部模型 API");
    }) as unknown as typeof fetch,
    providerCenterEnv: {},
  });
  const base = handle.url;

  const executablePath = findChromiumExecutable();
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
  });
  try {
    const { page, tracker } = await newPage(browser, DESKTOP_VIEWPORT);
    // A. Provider center API + Setup UI：已加入供應商與模型，不把助理模型放 Setup 頁。
    const snap = await getProviderCenter(base);
    assert.equal(snap.enabled_llm_models.length, 6, "應只顯示 6 個 fake 模型");
    assert.equal(snap.assistant_model.provider, CUSTOM_PROVIDER);
    assert.equal(snap.assistant_model.model, MODELS.text);
    pass("隔離：provider center 使用 temp config，且只啟用 6 個 fake 模型");

    await gotoPage(page, `${base}/setup?tab=models`);
    await page.waitForSelector(".provider-row-card", { timeout: 10000 });
    assert.ok((await page.locator(".provider-row-card").count()) >= 2, "Setup 應顯示已加入的供應商卡片");
    assert.equal(
      await page.locator("#centerCanvas .assistant-model-trigger").count(),
      0,
      "AI 助理模型選擇器不應出現在 Setup 頁中央內容",
    );
    await shot(page, "01-setup-providers");
    pass("Setup：顯示已加入供應商，AI 助理模型不在 Setup 中央內容");

    // B. Team：角色模型選擇器可載入、選擇並儲存到 tenant override。
    await gotoPage(page, `${base}/team`);
    const copyItem = page.locator('.left-rail .bot-item[data-bot-id="copywriter"]');
    await copyItem.waitFor({ state: "visible", timeout: 10000 });
    await copyItem.click();
    await page.waitForFunction(
      () => Boolean(document.querySelector("#centerCanvas")?.textContent?.includes("ref: copywriter")),
      undefined,
      { timeout: 10000 },
    );
    await page.waitForSelector("#team-role-model-picker-model", { timeout: 10000 });
    const optionValues = await page
      .locator("#team-role-model-picker-model option")
      .evaluateAll((els) => els.map((el) => (el as HTMLOptionElement).value));
    assert.ok(
      optionValues.includes("custom-openai::e2e-text-model"),
      `角色模型選單缺少 fake 模型：${JSON.stringify(optionValues)}`,
    );
    const teamText = await centerText(page);
    assert.ok(!/跟隨全域|follow\s*global|inherit\s*global/i.test(teamText), "Team 不應出現跟隨全域模型");
    await page.locator("#team-role-model-picker-model").selectOption("custom-openai::e2e-text-model");
    await page.getByRole("button", { name: "儲存角色設定", exact: true }).click();
    await page.waitForFunction(
      () => Boolean(document.querySelector("#centerCanvas")?.textContent?.includes("角色設定已儲存")),
      undefined,
      { timeout: 10000 },
    );
    await waitRoleBinding(
      base,
      "copywriter",
      { provider: "custom-openai", model: MODELS.text },
      "copywriter 角色模型儲存",
    );
    await shot(page, "02-team-role-model");
    pass("Team：角色模型選擇器載入、儲存並持久化明確 model_binding");

    // C. AI 工作區：助理模型選擇器在右側 composer，選擇後立即保存。
    await gotoPage(page, `${base}/`);
    const trigger = page.locator("#harnessRail .assistant-model-trigger");
    await trigger.waitFor({ state: "visible", timeout: 10000 });
    await trigger.click();
    await page.getByRole("menuitem", { name: /模型/ }).click();
    const optionCount = await page.locator('.assistant-model-option[role="menuitemradio"]').count();
    assert.ok(optionCount >= 2, `AI 助理模型選單應有多個模型，實際 ${optionCount}`);
    await page.getByRole("menuitemradio", { name: /E2E 推理模型/ }).click();
    await waitFor(
      async () => (await getProviderCenter(base)).assistant_model.model === MODELS.reasoner,
      "AI 助理模型寫入 config",
      8000,
    );
    await page.waitForFunction(
      () => Boolean(document.querySelector("#harnessRail .assistant-model-trigger")?.textContent?.includes("推理")),
      undefined,
      { timeout: 8000 },
    );
    await shot(page, "03-assistant-model");
    pass("AI 工作區：助理模型選擇器在 composer 且選擇後立即持久化");

    // D. 版面與 console/網路乾淨。
    await checkNoHorizontalOverflow(page, "Home");
    assert.equal(tracker.pageErrors.length, 0, `pageerror：${JSON.stringify(tracker.pageErrors)}`);
    assert.equal(tracker.consoleErrors.length, 0, `console.error：${JSON.stringify(tracker.consoleErrors)}`);
    assert.equal(tracker.externalRequests.length, 0, `外部請求：${JSON.stringify(tracker.externalRequests)}`);
    pass("UI/UX：1440×900 無橫向溢出，console/pageerror/外部請求皆為 0");

    // 零污染：repo 設定/憑證沒有被改動。
    assert.equal(sha256File(path.join(repoRoot, "mkt.config.local.yaml")), beforeLocalHash, "repo config 被改");
    assert.equal(sha256File(path.join(repoRoot, ".env")), beforeEnvHash, "repo .env 被改");
    assert.equal(sha256File(path.join(repoRoot, ".credentials.yaml")), beforeCredentialsHash, "repo credentials 被改");
    pass("零污染：repo config/.env/credentials 未被修改");
  } finally {
    await browser.close();
    await handle.close();
    fs.rmSync(fixture.tempRoot, { recursive: true, force: true });
  }
  console.log(`MODEL_SETTINGS_E2E_PASS ${JSON.stringify({ checks, screenshots })}`);
}

main().catch((error) => {
  console.error("MODEL_SETTINGS_E2E_FAIL", error);
  process.exit(1);
});
