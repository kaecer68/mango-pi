import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { createUiApp } from "../ui/server";
import {
  maskApiKey,
  resolveProviderApiKey,
  saveProviderCredential,
  toCredentialStatus,
} from "../core/runtime/credentials-store";
import { resolveImageAdapter } from "../adapters/image/resolver";
import { createRoleAgent, resolveModelAlias } from "../core/runtime/agent-factory";
import { makeTempTenantsCopy, mockModel, repoRoot } from "./helpers/test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

const registryDir = path.join(repoRoot(), "registry");

function setupProviderTest(fetcher?: typeof fetch) {
  const temp = makeTempTenantsCopy();
  cleanups.push(temp.cleanup);
  const configPath = path.join(temp.tempRoot, "mkt.config.local.yaml");
  const baseConfig = fs.readFileSync(path.join(repoRoot(), "mkt.config.yaml"), "utf8");
  fs.writeFileSync(configPath, `# 測試註解：請完整保留\n${baseConfig}`, "utf8");
  const credentialsPath = path.join(temp.tempRoot, ".credentials.yaml");
  const modelCatalogCachePath = path.join(temp.tempRoot, ".model-catalog.cache.json");
  const app = createUiApp({
    tenantsRoot: temp.tenantsRoot,
    registryDir,
    serveSpa: false,
    configPath,
    credentialsPath,
    modelCatalogCachePath,
    providerModelFetcher: fetcher,
    providerCenterEnv: {},
  });
  return { temp, configPath, credentialsPath, modelCatalogCachePath, app };
}

async function jsonRequest(
  app: ReturnType<typeof createUiApp>,
  url: string,
  init?: RequestInit,
): Promise<{ status: number; text: string; body: any }> {
  const res = await app.request(url, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, text, body };
}

describe("M10A 模組 1：唯寫憑證庫與安全 API", () => {
  it("PUT api_key 寫入 0o600 憑證檔，API 回應與 GET 皆不含明文金鑰，clear_api_key 可清除", async () => {
    const { app, credentialsPath } = setupProviderTest();
    const secret = "sk-test-secret-1234567890";
    const initial = await jsonRequest(app, "/api/setup/providers");
    expect(initial.status).toBe(200);
    expect(initial.body.ok).toBe(true);
    expect(initial.body.providers.length).toBeGreaterThan(5);
    const deepseekBefore = initial.body.providers.find((p: any) => p.id === "deepseek");
    expect(deepseekBefore.credential.configured).toBe(false);
    expect(deepseekBefore.credential.source).toBe("none");

    const put = await jsonRequest(app, "/api/setup/providers/deepseek", {
      method: "PUT",
      body: JSON.stringify({
        api_key: secret,
        expected_sha256: initial.body.config_sha256,
      }),
    });
    expect(put.status).toBe(200);
    expect(put.text).not.toContain(secret);
    const deepseekAfter = put.body.snapshot.providers.find((p: any) => p.id === "deepseek");
    expect(deepseekAfter.credential.configured).toBe(true);
    expect(deepseekAfter.credential.source).toBe("credentials");
    expect(deepseekAfter.credential.masked_hint).toBe(maskApiKey(secret));
    expect(deepseekAfter).not.toHaveProperty("api_key");
    expect(deepseekAfter.credential).not.toHaveProperty("api_key");
    expect(fs.existsSync(credentialsPath)).toBe(true);
    const stat = fs.statSync(credentialsPath);
    if (process.platform !== "win32") {
      expect(stat.mode & 0o777).toBe(0o600);
    }
    const stored = parseYaml(fs.readFileSync(credentialsPath, "utf8")) as any;
    expect(stored.providers.deepseek.api_key).toBe(secret);
    expect(maskApiKey("short")).toBe("***");

    const getAgain = await jsonRequest(app, "/api/setup/providers");
    expect(getAgain.text).not.toContain(secret);
    expect(getAgain.body.providers.find((p: any) => p.id === "deepseek").credential.masked_hint).toBe(
      maskApiKey(secret),
    );

    const clear = await jsonRequest(app, "/api/setup/providers/deepseek", {
      method: "PUT",
      body: JSON.stringify({
        clear_api_key: true,
        expected_sha256: put.body.snapshot.config_sha256,
      }),
    });
    expect(clear.status).toBe(200);
    expect(clear.text).not.toContain(secret);
    const cleared = clear.body.snapshot.providers.find((p: any) => p.id === "deepseek");
    expect(cleared.credential.configured).toBe(false);
    expect(cleared.credential.source).toBe("none");
  });

  it("內建包含 commandcode、deepinfra 與 openrouter，並支援預設模型與各自 /models 刷新", async () => {
    const calledUrls: string[] = [];
    const mockFetcher = (async (input: any) => {
      const url = String(input);
      calledUrls.push(url);
      return {
        status: 200,
        ok: true,
        json: async () => ({
          data: [{ id: url.includes("commandcode") ? "commandcode/live-model" : "deepinfra/live-model" }],
        }),
      };
    }) as unknown as typeof fetch;
    const { app, credentialsPath } = setupProviderTest(mockFetcher);
    saveProviderCredential("commandcode", "sk-cc-test-key", credentialsPath);
    saveProviderCredential("deepinfra", "sk-di-test-key", credentialsPath);

    const res = await jsonRequest(app, "/api/setup/providers");
    expect(res.status).toBe(200);
    const byId = new Map<string, any>(res.body.providers.map((p: any) => [p.id, p]));

    const cc = byId.get("commandcode");
    expect(cc).toBeTruthy();
    expect(cc.base_url).toBe("https://api.commandcode.ai/provider/v1");
    expect(cc.supports_refresh).toBe(true);
    expect(cc.env_vars).toEqual(["COMMANDCODE_API_KEY", "COMMAND_CODE_API_KEY"]);
    expect(cc.models.some((m: any) => m.id === "deepseek/deepseek-v4.1-flash")).toBe(true);

    const di = byId.get("deepinfra");
    expect(di).toBeTruthy();
    expect(di.base_url).toBe("https://api.deepinfra.com/v1/openai");
    expect(di.supports_refresh).toBe(true);
    expect(di.env_vars).toEqual(["DEEPINFRA_API_KEY"]);
    expect(di.models.some((m: any) => m.id === "deepseek-ai/DeepSeek-V4.1-Flash-1214")).toBe(true);

    const or = byId.get("openrouter");
    expect(or).toBeTruthy();
    expect(or.base_url).toBe("https://openrouter.ai/api/v1");
    expect(or.supports_refresh).toBe(true);
    expect(or.env_vars).toEqual(["OPENROUTER_API_KEY"]);

    const ccRefresh = await jsonRequest(app, "/api/setup/providers/commandcode/refresh", {
      method: "POST",
      body: "{}",
    });
    expect(ccRefresh.status).toBe(200);
    expect(ccRefresh.body.refresh_mode).toBe("live_api");
    expect(ccRefresh.body.models.some((m: any) => m.id === "commandcode/live-model")).toBe(true);

    const diRefresh = await jsonRequest(app, "/api/setup/providers/deepinfra/refresh", {
      method: "POST",
      body: "{}",
    });
    expect(diRefresh.status).toBe(200);
    expect(diRefresh.body.refresh_mode).toBe("live_api");
    expect(diRefresh.body.models.some((m: any) => m.id === "deepinfra/live-model")).toBe(true);

    expect(calledUrls).toContain("https://api.commandcode.ai/provider/v1/models");
    expect(calledUrls).toContain("https://api.deepinfra.com/v1/openai/models");
  });
});

describe("M10A 模組 2：模型列表刷新", () => {
  it("Live /models 取得最新清單並寫入快取、重複刷新不重複；404／不支援供應商回 catalog_fallback，不自動啟用內建目錄", async () => {
    const calls: Array<{ url: string; auth?: string }> = [];
    let mode: "live" | "404" = "live";
    const mockFetcher = (async (input: any, init?: any) => {
      const url = String(input);
      calls.push({ url, auth: init?.headers?.Authorization });
      if (mode === "404") {
        return { status: 404, ok: false, json: async () => ({}) };
      }
      return {
        status: 200,
        ok: true,
        json: async () => ({
          data: [
            { id: "deepseek-v4-flash" },
            { id: "deepseek-new-model", name: "DeepSeek New Model" },
          ],
        }),
      };
    }) as unknown as typeof fetch;
    const { app, credentialsPath, modelCatalogCachePath } = setupProviderTest(mockFetcher);
    saveProviderCredential("deepseek", "test-deepseek-key", credentialsPath);

    const first = await jsonRequest(app, "/api/setup/providers/deepseek/refresh", {
      method: "POST",
      body: "{}",
    });
    expect(first.status).toBe(200);
    expect(first.body.refresh_mode).toBe("live_api");
    expect(first.body.added_count).toBe(1);
    expect(calls[0]?.url).toBe("https://api.deepseek.com/models");
    expect(calls[0]?.auth).toBe("Bearer test-deepseek-key");
    const ids = first.body.models.map((m: any) => m.id);
    expect(ids).toContain("deepseek-v4-pro");
    expect(ids).toContain("deepseek-new-model");
    expect(ids.filter((id: string) => id === "deepseek-v4-flash")).toHaveLength(1);
    expect(fs.existsSync(modelCatalogCachePath)).toBe(true);
    const cache = JSON.parse(fs.readFileSync(modelCatalogCachePath, "utf8")) as any;
    expect(cache.providers.deepseek.models.some((m: any) => m.id === "deepseek-new-model")).toBe(true);

    const second = await jsonRequest(app, "/api/setup/providers/deepseek/refresh", {
      method: "POST",
      body: "{}",
    });
    expect(second.status).toBe(200);
    expect(second.body.added_count).toBe(0);
    expect(second.body.models.filter((m: any) => m.id === "deepseek-new-model")).toHaveLength(1);

    mode = "404";
    const fallback404 = await jsonRequest(app, "/api/setup/providers/deepseek/refresh", {
      method: "POST",
      body: "{}",
    });
    expect(fallback404.status).toBe(200);
    expect(fallback404.body.refresh_mode).toBe("catalog_fallback");
    expect(fallback404.body.message).toContain("手動新增");

    const noEndpoint = await jsonRequest(app, "/api/setup/providers/minimax-cn/refresh", {
      method: "POST",
      body: "{}",
    });
    expect(noEndpoint.status).toBe(200);
    expect(noEndpoint.body.refresh_mode).toBe("catalog_fallback");
  });

  it("401 刷新錯誤經 sanitizeErrorMessage 清洗，不含 API key", async () => {
    const secret = "sk-test-refresh-secret-9999";
    const mockFetcher = (async () => ({
      status: 401,
      ok: false,
      text: async () => `Incorrect API key provided: ${secret}`,
      json: async () => ({}),
    })) as unknown as typeof fetch;
    const { app, credentialsPath } = setupProviderTest(mockFetcher);
    saveProviderCredential("deepseek", secret, credentialsPath);
    const res = await jsonRequest(app, "/api/setup/providers/deepseek/refresh", {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.text).not.toContain(secret);
  });
});

describe("M10A 模組 2：顯示開關、註解保留與樂觀鎖", () => {
  it("隱藏模型後寫回 YAML 保留註解；過期 expected_sha256 回 409", async () => {
    const { app, configPath } = setupProviderTest();
    const initial = await jsonRequest(app, "/api/setup/providers");
    const oldSha = initial.body.config_sha256;
    const put = await jsonRequest(app, "/api/setup/providers/deepseek", {
      method: "PUT",
      body: JSON.stringify({
        hidden_models: ["deepseek-v4-pro"],
        expected_sha256: oldSha,
      }),
    });
    expect(put.status).toBe(200);
    const provider = put.body.snapshot.providers.find((p: any) => p.id === "deepseek");
    const hidden = provider.models.find((m: any) => m.id === "deepseek-v4-pro");
    expect(hidden.visible).toBe(false);
    expect(
      put.body.snapshot.enabled_llm_models.some(
        (option: any) => option.provider === "deepseek" && option.model === "deepseek-v4-pro",
      ),
    ).toBe(false);
    const raw = fs.readFileSync(configPath, "utf8");
    expect(raw).toContain("# 測試註解：請完整保留");
    const parsed = parseYaml(raw) as any;
    expect(parsed.providers.deepseek.hidden_models).toEqual(["deepseek-v4-pro"]);

    const stale = await jsonRequest(app, "/api/setup/providers/deepseek", {
      method: "PUT",
      body: JSON.stringify({
        hidden_models: [],
        expected_sha256: oldSha,
      }),
    });
    expect(stale.status).toBe(409);
  });

  it("409 樂觀鎖衝突時不覆寫 .credentials.yaml 原金鑰；hidden_models 不遮蔽新刷新與新自訂模型且可推斷能力", async () => {
    const mockFetcher = (async () => ({
      status: 200,
      ok: true,
      json: async () => ({
        data: [
          { id: "deepseek-v4-flash" },
          { id: "deepseek-vl-r1-preview" },
        ],
      }),
    })) as unknown as typeof fetch;
    const { app, credentialsPath } = setupProviderTest(mockFetcher);
    const originalKey = "sk-original-safe-key-1111";
    const rogueKey = "sk-rogue-stale-key-9999";
    saveProviderCredential("deepseek", originalKey, credentialsPath);

    const initial = await jsonRequest(app, "/api/setup/providers");
    const oldSha = initial.body.config_sha256;

    const firstSave = await jsonRequest(app, "/api/setup/providers/deepseek", {
      method: "PUT",
      body: JSON.stringify({
        hidden_models: ["deepseek-v4-pro"],
        expected_sha256: oldSha,
      }),
    });
    expect(firstSave.status).toBe(200);

    const staleWithKey = await jsonRequest(app, "/api/setup/providers/deepseek", {
      method: "PUT",
      body: JSON.stringify({
        api_key: rogueKey,
        hidden_models: [],
        expected_sha256: oldSha,
      }),
    });
    expect(staleWithKey.status).toBe(409);
    const storedAfterConflict = parseYaml(fs.readFileSync(credentialsPath, "utf8")) as any;
    expect(storedAfterConflict.providers.deepseek.api_key).toBe(originalKey);

    const refreshed = await jsonRequest(app, "/api/setup/providers/deepseek/refresh", {
      method: "POST",
      body: "{}",
    });
    expect(refreshed.status).toBe(200);
    const liveModel = refreshed.body.models.find((m: any) => m.id === "deepseek-vl-r1-preview");
    expect(liveModel).toBeTruthy();
    expect(liveModel.visible).toBe(true);
    expect(liveModel.capabilities).toContain("vision");
    expect(liveModel.capabilities).toContain("reasoning");
    expect(refreshed.body.models.find((m: any) => m.id === "deepseek-v4-pro").visible).toBe(false);

    const withCustom = await jsonRequest(app, "/api/setup/providers/deepseek", {
      method: "PUT",
      body: JSON.stringify({
        expected_sha256: refreshed.body.snapshot.config_sha256,
        custom_models: [{ id: "deepseek-custom-v4-vision", name: "Custom V4" }],
      }),
    });
    expect(withCustom.status).toBe(200);
    const customProvider = withCustom.body.snapshot.providers.find((p: any) => p.id === "deepseek");
    expect(customProvider.models.find((m: any) => m.id === "deepseek-custom-v4-vision").visible).toBe(true);
    expect(customProvider.models.find((m: any) => m.id === "deepseek-custom-v4-vision").capabilities).toContain("vision");
    expect(customProvider.models.find((m: any) => m.id === "deepseek-v4-pro").visible).toBe(false);
  });
});

describe("M10A 模組 2：恢復預設", () => {
  it("reset 還原端點與顯示設定，保留已存金鑰；clear_api_key 才清除金鑰", async () => {
    const { app, configPath } = setupProviderTest();
    const initial = await jsonRequest(app, "/api/setup/providers");
    const put = await jsonRequest(app, "/api/setup/providers/deepseek", {
      method: "PUT",
      body: JSON.stringify({
        api_key: "sk-reset-test-key-0000",
        base_url: "https://example.test/v1",
        hidden_models: ["deepseek-v4-pro"],
        expected_sha256: initial.body.config_sha256,
      }),
    });
    expect(put.status).toBe(200);
    const reset = await jsonRequest(app, "/api/setup/providers/deepseek/reset", {
      method: "POST",
      body: JSON.stringify({ expected_sha256: put.body.snapshot.config_sha256 }),
    });
    expect(reset.status).toBe(200);
    const provider = reset.body.snapshot.providers.find((p: any) => p.id === "deepseek");
    expect(provider.base_url).toBe("https://api.deepseek.com");
    expect(provider.credential.configured).toBe(true);
    expect(provider.credential.masked_hint).toBe(maskApiKey("sk-reset-test-key-0000"));
    // 未經 live fetch／未勾選的內建目錄模型不再自動 visible（模型清單只在輸入憑證取得後出現）
    expect(provider.models.find((m: any) => m.id === "deepseek-v4-pro").visible).toBe(false);
    expect(fs.readFileSync(configPath, "utf8")).toContain("# 測試註解：請完整保留");

    const resetClear = await jsonRequest(app, "/api/setup/providers/deepseek/reset", {
      method: "POST",
      body: JSON.stringify({
        expected_sha256: reset.body.snapshot.config_sha256,
        clear_api_key: true,
      }),
    });
    expect(resetClear.status).toBe(200);
    expect(
      resetClear.body.snapshot.providers.find((p: any) => p.id === "deepseek").credential.configured,
    ).toBe(false);
  });
});

describe("M10A 模組 2：槽位綁定與相容別名同步", () => {
  it("更新 5 個 LLM 槽位同步相容別名與生圖槽位；樂觀鎖 409 生效", async () => {
    const { app, configPath } = setupProviderTest();
    const initial = await jsonRequest(app, "/api/setup/providers");
    const oldSha = initial.body.config_sha256;
    const update = await jsonRequest(app, "/api/setup/model-slots", {
      method: "PUT",
      body: JSON.stringify({
        expected_sha256: oldSha,
        llm_slots: {
          "reasoning-high": { provider: "deepseek", model: "deepseek-v4-flash", thinking: "high" },
          "creative-copy": { provider: "deepseek", model: "deepseek-v4-pro", thinking: "low" },
          balanced: { provider: "openai", model: "gpt-4.1", thinking: "medium" },
          "fast-cheap": { provider: "google", model: "gemini-2.5-flash", thinking: "off" },
          "vision-qa": { provider: "google", model: "gemini-2.5-pro", thinking: "medium" },
        },
        image_slot: { adapter: "image-minimax", model: "MiniMax-H3-Image" },
      }),
    });
    expect(update.status).toBe(200);
    const parsed = parseYaml(fs.readFileSync(configPath, "utf8")) as any;
    expect(parsed.model_aliases.balanced.provider).toBe("openai");
    expect(parsed.model_aliases["general-balanced"].provider).toBe("openai");
    expect(parsed.model_aliases["general-balanced"].model).toBe("gpt-4.1");
    expect(parsed.model_aliases["fast-cheap"].provider).toBe("google");
    expect(parsed.model_aliases["fast-json"].provider).toBe("google");
    expect(parsed.model_aliases["vision-qa"].provider).toBe("google");
    expect(parsed.model_aliases["vlm-qa"].provider).toBe("google");
    expect(parsed.image_adapter).toBe("image-minimax");
    expect(parsed.image_model).toBe("MiniMax-H3-Image");
    expect(update.body.snapshot.image_slot.model).toBe("MiniMax-H3-Image");
    const slot = update.body.snapshot.llm_slots.find((s: any) => s.slot === "balanced");
    expect(slot.provider).toBe("openai");
    expect(slot.model).toBe("gpt-4.1");

    const stale = await jsonRequest(app, "/api/setup/model-slots", {
      method: "PUT",
      body: JSON.stringify({
        expected_sha256: oldSha,
        llm_slots: {
          balanced: { provider: "deepseek", model: "deepseek-v4-flash", thinking: "off" },
        },
      }),
    });
    expect(stale.status).toBe(409);
  });
});

describe("M10A 模組 2：Runtime 接線", () => {
  it("resolveProviderApiKey 優先讀 .credentials.yaml；resolveImageAdapter 套用 image_model；createRoleAgent getApiKey 讀取憑證", async () => {
    const { temp, credentialsPath } = setupProviderTest();
    saveProviderCredential("deepseek", "cred-deepseek-key", credentialsPath);
    saveProviderCredential("image-minimax", "cred-minimax-key", credentialsPath);
    const resolved = resolveProviderApiKey("deepseek", {
      credentialsPath,
      env: { DEEPSEEK_API_KEY: "env-key" },
    });
    expect(resolved.source).toBe("credentials");
    expect(resolved.apiKey).toBe("cred-deepseek-key");
    const status = toCredentialStatus(resolved);
    expect(status).toMatchObject({
      configured: true,
      source: "credentials",
      masked_hint: maskApiKey("cred-deepseek-key"),
    });
    expect(JSON.stringify(status)).not.toContain("cred-deepseek-key");
    const kimi = resolveProviderApiKey("kimi-coding", {
      credentialsPath,
      env: { KIMI_CODE_API_KEY: "kimi-code-key" },
    });
    // 明確注入 options.env（測試／sandbox）可用；未注入時不會自動讀 process.env
    expect(kimi.source).toBe("env");
    expect(kimi.envVar).toBe("KIMI_CODE_API_KEY");
    const kimiNoInjection = resolveProviderApiKey("kimi-coding", {
      credentialsPath,
    });
    expect(kimiNoInjection.source).toBe("none");

    const adapter = resolveImageAdapter({
      credentialsPath,
      config: {
        image_adapter: "minimax",
        image_model: "MiniMax-H3-Image",
        providers: {
          "image-minimax": {
            region: "cn",
            baseUrl: "https://example.test/v1/image_generation",
          },
        },
      } as any,
    });
    expect(adapter.name).toBe("image-minimax");
    const health = await adapter.healthCheck();
    expect(health.ok).toBe(true);
    expect(health.detail).toContain("model=MiniMax-H3-Image");
    expect(health.detail).toContain("https://example.test/v1/image_generation");
    expect(health.detail).not.toContain("cred-minimax-key");

    const previous = process.env.MKT_CREDENTIALS_PATH;
    process.env.MKT_CREDENTIALS_PATH = credentialsPath;
    try {
      const agent = createRoleAgent({
        systemPrompt: "test",
        model: mockModel(),
        tools: [],
      });
      const keyFn = (agent as any).getApiKey as
        | ((provider: string) => Promise<string | undefined> | string | undefined)
        | undefined;
      expect(typeof keyFn).toBe("function");
      expect(await keyFn!("deepseek")).toBe("cred-deepseek-key");
    } finally {
      if (previous === undefined) delete process.env.MKT_CREDENTIALS_PATH;
      else process.env.MKT_CREDENTIALS_PATH = previous;
    }
  });
});


describe("UAT-009-FIX M10A：測試連線與 deepseek-flash 視覺能力", () => {
  it("POST /test 對 /models 供應商成功，回傳 ok/status/latency/message 且不含金鑰", async () => {
    const secret = "sk-test-connection-1234567890";
    const calls: Array<{ url: string; auth?: string }> = [];
    const mockFetcher = (async (input: any, init?: any) => {
      calls.push({ url: String(input), auth: init?.headers?.Authorization });
      return { status: 200, ok: true, json: async () => ({ data: [] }) };
    }) as unknown as typeof fetch;
    const { app, credentialsPath } = setupProviderTest(mockFetcher);
    saveProviderCredential("deepseek", secret, credentialsPath);
    const res = await jsonRequest(app, "/api/setup/providers/deepseek/test", {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(secret);
    expect(res.body.ok).toBe(true);
    expect(res.body.provider_id).toBe("deepseek");
    expect(res.body.status_code).toBe(200);
    expect(res.body.message).toContain("連線成功");
    expect(typeof res.body.latency_ms).toBe("number");
    expect(calls[0]?.url).toBe("https://api.deepseek.com/models");
    expect(calls[0]?.auth).toBe(`Bearer ${secret}`);
  });

  it("POST /test 401 回失敗與繁中可操作訊息，不洩漏金鑰", async () => {
    const secret = "sk-test-connection-bad-9999";
    const mockFetcher = (async () => ({
      status: 401,
      ok: false,
      json: async () => ({}),
    })) as unknown as typeof fetch;
    const { app, credentialsPath } = setupProviderTest(mockFetcher);
    saveProviderCredential("deepseek", secret, credentialsPath);
    const res = await jsonRequest(app, "/api/setup/providers/deepseek/test", {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(secret);
    expect(res.body.ok).toBe(false);
    expect(res.body.status_code).toBe(401);
    expect(res.body.message).toContain("金鑰無效或已過期");
    expect(res.body.message).toContain("Setup → 模型與供應商");
  });

  it("POST /test 對 kimi-coding 發送 max_tokens:1 探針並帶 KimiCLI User-Agent", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    const mockFetcher = (async (input: any, init?: any) => {
      calls.push({
        url: String(input),
        headers: init?.headers ?? {},
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return { status: 200, ok: true, json: async () => ({}) };
    }) as unknown as typeof fetch;
    const { app, credentialsPath } = setupProviderTest(mockFetcher);
    saveProviderCredential("kimi-coding", "sk-kimi-test-key", credentialsPath);
    const res = await jsonRequest(app, "/api/setup/providers/kimi-coding/test", {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(calls[0]?.url).toBe("https://api.kimi.com/coding/v1/messages");
    expect(calls[0]?.headers["User-Agent"]).toBe("KimiCLI/1.5");
    expect(calls[0]?.headers["x-api-key"]).toBe("sk-kimi-test-key");
    expect(calls[0]?.body.max_tokens).toBe(1);
    expect(calls[0]?.body.model).toBe("kimi-for-coding");
  });

  it("POST /test 對 kimi-coding 401 保留完整繁中可操作 message", async () => {
    const secret = "sk-kimi-bad-key-123456";
    const mockFetcher = (async () => ({
      status: 401,
      ok: false,
      text: async () => "unauthorized",
      json: async () => ({}),
    })) as unknown as typeof fetch;
    const { app, credentialsPath } = setupProviderTest(mockFetcher);
    saveProviderCredential("kimi-coding", secret, credentialsPath);
    const res = await jsonRequest(app, "/api/setup/providers/kimi-coding/test", {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(secret);
    expect(res.body.ok).toBe(false);
    expect(res.body.status_code).toBe(401);
    expect(res.body.message).toContain("金鑰無效或已過期（HTTP 401）");
    expect(res.body.message).toContain("Setup → 模型與供應商");
    expect(res.body.message).toContain("更新金鑰");
  });

  it("deepseek-flash 與 deepseek-v4-flash 標示 vision，且設為 vision-qa 時 vision_ready=true", async () => {
    const { app } = setupProviderTest();
    const initial = await jsonRequest(app, "/api/setup/providers");
    expect(initial.status).toBe(200);
    const deepseek = initial.body.providers.find((p: any) => p.id === "deepseek");
    for (const id of ["deepseek-flash", "deepseek-v4-flash"]) {
      const model = deepseek.models.find((m: any) => m.id === id);
      expect(model, `缺少模型 ${id}`).toBeTruthy();
      expect(model.capabilities).toContain("vision");
      expect(model.capabilities).toContain("reasoning");
    }
    const update = await jsonRequest(app, "/api/setup/model-slots", {
      method: "PUT",
      body: JSON.stringify({
        expected_sha256: initial.body.config_sha256,
        llm_slots: {
          "vision-qa": { provider: "deepseek", model: "deepseek-flash", thinking: "off" },
        },
      }),
    });
    expect(update.status).toBe(200);
    const slot = update.body.snapshot.llm_slots.find((s: any) => s.slot === "vision-qa");
    expect(slot.provider).toBe("deepseek");
    expect(slot.model).toBe("deepseek-flash");
    expect(slot.vision_ready).toBe(true);
  });
});


describe("UAT-009-FIX agent-factory：模型 header 與多模態能力", () => {
  it("保留 pi-ai 內建 headers（kimi-coding）、補 deepseek-flash 視覺 input、補 opencode-go session header", () => {
    const kimi = resolveModelAlias("vlm-qa", {
      model_aliases: {
        "vlm-qa": { provider: "kimi-coding", model: "kimi-for-coding", thinking: "off" },
      },
      providers: {
        "kimi-coding": { baseUrl: "https://kimi-proxy.example/coding" },
      },
    });
    expect(kimi.baseUrl).toBe("https://kimi-proxy.example/coding");
    expect(kimi.headers?.["User-Agent"]).toBe("KimiCLI/1.5");

    const flash = resolveModelAlias("reasoning-high", {
      model_aliases: {
        "reasoning-high": { provider: "deepseek", model: "deepseek-flash", thinking: "off" },
      },
    });
    expect(flash.input).toContain("image");
    expect(flash.input).toContain("text");

    const oc = resolveModelAlias("balanced", {
      model_aliases: {
        balanced: { provider: "opencode-go", model: "deepseek-v4.1-flash", thinking: "off" },
      },
    });
    expect(oc.headers?.["x-opencode-session"]).toBe("mango-pi-session");
  });
});
