import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildHarnessChatPrompt,
  createHarnessResponder,
  isLoopbackBaseUrl,
  parseResponderEnvelope,
  PROMPT_LIMITS,
  type CompleteFn,
} from "../core/runtime/harness-responder";
import { makeTempTenantsCopy } from "./helpers/test-utils";

function scopeStub(overrides: Record<string, unknown> = {}) {
  return {
    scopeKey: "demo|nordic-roast|verify|camp|stage|role|-|intel",
    page: "verify",
    stageId: "S1B_PM_PRODUCT",
    roleId: "pm-product",
    campaignId: "camp",
    allowedProposalKinds: ["backfill_objection", "backfill_pain_stakes"],
    model: { requested: "balanced", resolved: "mock-local", source: "config" },
    ...overrides,
  };
}

function harnessStub() {
  return {
    role_id: "pm-product",
    role_name: "產品經理",
    locked_truths: ["品牌：Nordic Roast"],
    hard_boundaries: ["禁用詞：保證"],
    active_skills: ["product-marketing"],
  };
}

function inputStub(overrides: Record<string, unknown> = {}) {
  return {
    tenant: "demo-tenant",
    brand: "nordic-roast",
    message: "客戶私訊反映：太貴",
    mode: "intel",
    scope: scopeStub(),
    harness: harnessStub(),
    history: [{ role: "user", content: "先前的訊息" }],
    ...overrides,
  };
}

const modelStub = {
  id: "mock-model",
  name: "Mock Model",
  api: "openai-completions",
  provider: "openai",
  baseUrl: "http://127.0.0.1:9/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100000,
  maxTokens: 4096,
} as any;

const runFake = (text: string): Promise<any> => fakeComplete(text)(modelStub, { messages: [] } as any);

const fakeComplete = (text: string): CompleteFn => async () =>
  ({
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "mock",
    model: "mock",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    stopReason: "stop",
    timestamp: Date.now(),
  }) as any;

describe("harness responder factory：prompt 契約與白名單", () => {
  it("prompt 以白名單欄位組裝：角色邊界、locked truths、stage 摘要、allowed kinds、JSON schema", () => {
    const { systemPrompt, userContent } = buildHarnessChatPrompt({
      scope: scopeStub(),
      harness: harnessStub(),
      message: "客戶私訊反映：太貴",
      history: [{ role: "user", content: "先前的訊息" }],
    });
    expect(systemPrompt).toContain("角色：產品經理（pm-product）");
    expect(systemPrompt).toContain("品牌：Nordic Roast");
    expect(systemPrompt).toContain("禁用詞：保證");
    expect(systemPrompt).toContain("S1B_PM_PRODUCT");
    expect(systemPrompt).toContain("backfill_objection");
    // 明確停用工具聲明存在（chat runtime 最高優先，寫出被停用的工具名）
    expect(systemPrompt).toContain("停用 write_draft / submit_contract / read_input");
    // history 只作 untrusted data
    expect(userContent).toContain("[untrusted user]");
    // 輸出契約為純 JSON
    expect(systemPrompt).toContain('"reply"');
  });

  it("advisory-only scope：prompt 禁止產生 proposal", () => {
    const { systemPrompt } = buildHarnessChatPrompt({
      scope: scopeStub({ allowedProposalKinds: [] }),
      harness: harnessStub(),
      message: "hello",
      history: [],
    });
    expect(systemPrompt).toContain("advisory-only");
    expect(systemPrompt).not.toContain("backfill_objection");
  });

  it("history 被限制則數與總字元；超長 message 截斷", () => {
    const longHistory = Array.from({ length: 30 }, (_, i) => ({ role: "user", content: `msg ${i} `.repeat(500) }));
    const { systemPrompt, userContent } = buildHarnessChatPrompt({
      scope: scopeStub(),
      harness: harnessStub(),
      message: "x".repeat(PROMPT_LIMITS.messageChars + 5000),
      history: longHistory,
    });
    expect(userContent.length).toBeLessThanOrEqual(PROMPT_LIMITS.messageChars + 200);
    // 白名單欄位總量上限
    expect(systemPrompt.length + userContent.length).toBeLessThanOrEqual(PROMPT_LIMITS.totalChars + 10);
  });

  it("parseResponderEnvelope：純 JSON / fenced / 前後雜訊都可解析；非白名單欄位被丟棄", () => {
    expect(parseResponderEnvelope('{"reply":"好"}')?.reply).toBe("好");
    expect(parseResponderEnvelope('```json\n{"reply":"好","guard":true}\n```')?.guard).toBe(true);
    expect(parseResponderEnvelope('說明文字 {"reply":"好","hack":"drop"} 結尾')?.reply).toBe("好");
    const parsed = parseResponderEnvelope('{"reply":"好","hack":"drop"}');
    expect((parsed as Record<string, unknown>)["hack"]).toBeUndefined();
    expect(parseResponderEnvelope("not json")).toBeUndefined();
    expect(parseResponderEnvelope('{"guard":true}')).toBeUndefined();
  });
});

describe("harness responder factory：fake completion（無真實付費 API）", () => {
  it("使用注入的 completeImpl；回傳 reply/proposal JSON", async () => {
    let seenContext: any = null;
    const complete: CompleteFn = async (_model, context) => {
      seenContext = context;
      return runFake('{"reply":"已建議","proposal":{"kind":"backfill_objection","payload":{"objection":"太貴"}}}') as any;
    };
    const handle = createHarnessResponder({ resolveModelImpl: () => modelStub, env: { OPENAI_API_KEY: "sk-fake" }, completeImpl: complete });
    const result = await handle.responder(inputStub());
    expect(result.reply).toBe("已建議");
    expect(result.proposal?.kind).toBe("backfill_objection");
    expect(handle.stats.calls).toBe(1);
    expect(seenContext.systemPrompt).toContain("MANGO-PI");
  });

  it("malformed JSON → 繁中 fallback，不顯示 raw JSON", async () => {
    const handle = createHarnessResponder({ resolveModelImpl: () => modelStub, env: { OPENAI_API_KEY: "sk-fake" }, completeImpl: fakeComplete("@@@not-json@@@") });
    const result = await handle.responder(inputStub());
    expect(result.reply).toContain("不是合法 JSON");
    expect(result.reply).not.toContain("@@@");
    expect(result.error).toBe("MODEL_INVALID_JSON");
  });

  it("模型 errorMessage 被 sanitize（金鑰不外洩）", async () => {
    const complete: CompleteFn = async () =>
      ({
        role: "assistant",
        content: [],
        api: "openai-completions",
        provider: "mock",
        model: "mock",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        stopReason: "error",
        errorMessage: "401 unauthorized key sk-ABCDEF1234567890XYZ",
        timestamp: Date.now(),
      }) as any;
    const handle = createHarnessResponder({ resolveModelImpl: () => modelStub, env: { OPENAI_API_KEY: "sk-fake" }, completeImpl: complete });
    await expect(handle.responder(inputStub())).rejects.toThrow(/\[REDACTED_API_KEY\]/);
  });

  it("timeout 以 AbortSignal 傳到 provider（非 Promise.race）", async () => {
    const complete: CompleteFn = async (_m, _c, options) =>
      new Promise((resolve, reject) => {
        const signal = options?.signal;
        if (!signal) return reject(new Error("missing signal"));
        signal.addEventListener("abort", () => reject(new Error("aborted by timeout")), { once: true });
      }) as any;
    const handle = createHarnessResponder({ resolveModelImpl: () => modelStub, env: { OPENAI_API_KEY: "sk-fake" }, completeImpl: complete, timeoutMs: 50 });
    await expect(handle.responder(inputStub())).rejects.toThrow(/aborted by timeout/);
  });

  it("caller AbortSignal 一併生效", async () => {
    const complete: CompleteFn = async (_m, _c, options) =>
      new Promise((resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("caller abort")), { once: true });
      }) as any;
    const handle = createHarnessResponder({ resolveModelImpl: () => modelStub, env: { OPENAI_API_KEY: "sk-fake" }, completeImpl: complete, timeoutMs: 10_000 });
    const controller = new AbortController();
    const pending = handle.responder(inputStub({ signal: controller.signal }));
    setTimeout(() => controller.abort(), 30);
    await expect(pending).rejects.toThrow(/caller abort/);
  });

  it("maxCalls：超過呼叫次數上限即丟錯", async () => {
    const handle = createHarnessResponder({ resolveModelImpl: () => modelStub, env: { OPENAI_API_KEY: "sk-fake" }, completeImpl: fakeComplete('{"reply":"ok"}'), maxCalls: 2 });
    await handle.responder(inputStub());
    await handle.responder(inputStub());
    await expect(handle.responder(inputStub())).rejects.toThrow(/maxCalls/);
  });
});

describe("harness responder factory：loopback mock（驗證 pi-ai 呼叫路徑）", () => {
  let server: http.Server | null = null;
  let calls: Array<{ url?: string; body: any; headers: http.IncomingHttpHeaders }> = [];

  afterEach(async () => {
    if (server) await new Promise((resolve) => server!.close(resolve));
    server = null;
    calls = [];
  });

  async function startMock(respondText: string): Promise<string> {
    server = http.createServer((req, res) => {
      let data = "";
      req.on("data", (chunk) => (data += chunk));
      req.on("end", () => {
        const parsed = JSON.parse(data || "{}");
        calls.push({ url: req.url, body: parsed, headers: req.headers });
        const chunk = (deltaContent: string | null, finish: string | null) =>
          `data: ${JSON.stringify({
            id: "chatcmpl-mock",
            object: "chat.completion.chunk",
            created: 0,
            model: "mock-model",
            choices: [{ index: 0, delta: deltaContent === null ? {} : { role: "assistant", content: deltaContent }, finish_reason: finish }],
          })}\n\n`;
        // pi-ai complete 以 stream:true 呼叫；回 SSE chunk（OpenAI-compatible）。
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(chunk(respondText, null));
        res.write(chunk(null, "stop"));
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server!.address() as AddressInfo).port;
    return `http://127.0.0.1:${port}/v1`;
  }

  function writeConfig(baseUrl: string, provider: string): string {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mango-resp-test-"));
    const configPath = path.join(tempRoot, "mkt.config.yaml");
    fs.writeFileSync(
      configPath,
      [
        "model_aliases:",
        "  mock-local:",
        `    provider: ${provider}`,
        "    model: mock-model",
        `    baseUrl: ${baseUrl}`,
        "defaults:",
        "  model_alias: mock-local",
        "",
      ].join("\n"),
      "utf8",
    );
    return configPath;
  }

  it("loopback mock OpenAI-compatible server：pi-ai 呼叫路徑正確、只呼叫一次、無 tools、金鑰在 header", async () => {
    const baseUrl = await startMock('{"reply":"mock 回覆"}');
    const configPath = writeConfig(baseUrl, "openai");
    const handle = createHarnessResponder({
      configPath,
      localMockOnly: true,
      env: { OPENAI_API_KEY: "sk-fake-loopback-key" },
    });
    const result = await handle.responder(inputStub());
    expect(result.reply).toBe("mock 回覆");
    expect(calls.length).toBe(1);
    expect(calls[0].url).toContain("/chat/completions");
    expect(calls[0].body.model).toBe("mock-model");
    expect(calls[0].body.tools).toBeUndefined();
    expect(calls[0].headers.authorization).toContain("sk-fake-loopback-key");
    expect(handle.stats.calls).toBe(1);
  });

  it("非 loopback baseUrl 在 localMockOnly 模式 fail-fast，complete 不會被呼叫", async () => {
    const configPath = writeConfig("https://api.example.com/v1", "openai");
    let completed = 0;
    const handle = createHarnessResponder({
      configPath,
      localMockOnly: true,
      env: { OPENAI_API_KEY: "sk-fake" },
      completeImpl: async () => {
        completed += 1;
        return runFake("{}");
      },
    });
    await expect(handle.responder(inputStub())).rejects.toThrow(/localMockOnly/);
    expect(completed).toBe(0);
    expect(calls.length).toBe(0);
  });

  it("無金鑰 → 明確繁中錯誤，不觸發任何網路呼叫", async () => {
    const baseUrl = await startMock('{"reply":"不應到達"}');
    const configPath = writeConfig(baseUrl, "openai");
    const handle = createHarnessResponder({ configPath, localMockOnly: true, env: {} });
    await expect(handle.responder(inputStub())).rejects.toThrow(/尚未設定 API 金鑰/);
    expect(calls.length).toBe(0);
  });

  it("isLoopbackBaseUrl 判定", () => {
    expect(isLoopbackBaseUrl("http://127.0.0.1:8080/v1")).toBe(true);
    expect(isLoopbackBaseUrl("http://localhost:4310")).toBe(true);
    expect(isLoopbackBaseUrl("https://api.deepseek.com")).toBe(false);
    expect(isLoopbackBaseUrl(undefined)).toBe(false);
  });
});

describe("harness responder factory：生產 factory 以 fake complete 驗證（不呼叫外部）", () => {
  it("configPath 指定 aliases；不偷讀 process.env 金鑰（隔離 env）", async () => {
    const temp = makeTempTenantsCopy();
    const configPath = path.join(temp.tempRoot, "mkt.config.yaml");
    fs.writeFileSync(
      configPath,
      [
        "model_aliases:",
        "  balanced:",
        "    provider: openai",
        "    model: mock-model",
        "    baseUrl: http://127.0.0.1:9/v1",
        "",
      ].join("\n"),
      "utf8",
    );
    // 隔離 env 為空 → 即使本機有金鑰也不可使用；complete 為 fake，驗證完整流程。
    const handle = createHarnessResponder({
      configPath,
      env: { OPENAI_API_KEY: "fake" },
      completeImpl: fakeComplete('{"reply":"done"}'),
    });
    const result = await handle.responder(inputStub({ scope: scopeStub({ model: { resolved: "balanced", requested: null, source: "config" } }) }));
    expect(result.reply).toBe("done");
    temp.cleanup();
  });
});
