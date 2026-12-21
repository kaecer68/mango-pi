import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultMarketingOsDir,
  loadMktConfig,
  resolveModelAlias,
  type MktConfig,
} from "../core/runtime/agent-factory";

const originalConfigEnv = process.env.MKT_CONFIG_PATH;
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mkt-config-test-"));
  tempDirs.push(dir);
  return dir;
}

function writeYaml(dir: string, name: string, content: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, "utf8");
  return file;
}

afterEach(() => {
  if (originalConfigEnv === undefined) delete process.env.MKT_CONFIG_PATH;
  else process.env.MKT_CONFIG_PATH = originalConfigEnv;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("loadMktConfig 設定覆寫優先順序", () => {
  it("優先順序：明確傳入 configPath > MKT_CONFIG_PATH > 預設 fallback", () => {
    const dir = tempDir();
    const explicitFile = writeYaml(
      dir,
      "explicit.yaml",
      `model_aliases:
  explicit-alias:
    provider: openai
    model: gpt-4.1
`,
    );
    const envFile = writeYaml(
      dir,
      "env.yaml",
      `model_aliases:
  env-alias:
    provider: openai
    model: gpt-4.1
`,
    );
    process.env.MKT_CONFIG_PATH = envFile;

    const fromExplicit = loadMktConfig(explicitFile);
    expect(fromExplicit.model_aliases?.["explicit-alias"]).toBeDefined();
    expect(fromExplicit.model_aliases?.["env-alias"]).toBeUndefined();

    const fromEnv = loadMktConfig();
    expect(fromEnv.model_aliases?.["env-alias"]).toBeDefined();
    expect(fromEnv.model_aliases?.["explicit-alias"]).toBeUndefined();

    delete process.env.MKT_CONFIG_PATH;
    const localFile = path.join(defaultMarketingOsDir(), "mkt.config.local.yaml");
    if (!fs.existsSync(localFile)) {
      const fromDefault = loadMktConfig();
      expect(fromDefault.model_aliases?.["reasoning-high"]).toBeDefined();
      expect(fromDefault.model_aliases?.["env-alias"]).toBeUndefined();
    }
  });

  it("明確傳入不存在的 configPath 維持回傳 {}", () => {
    const dir = tempDir();
    expect(loadMktConfig(path.join(dir, "not-exist.yaml"))).toEqual({});
  });

  it("MKT_CONFIG_PATH 指向不存在檔案時 throw 清楚錯誤", () => {
    const dir = tempDir();
    const missing = path.join(dir, "missing-config.yaml");
    process.env.MKT_CONFIG_PATH = missing;
    expect(() => loadMktConfig()).toThrow(/MKT_CONFIG_PATH/);
    expect(() => loadMktConfig()).toThrow(/不存在/);
  });

  it("MKT_CONFIG_PATH 只有空白時視為未設定（fallback 到預設）", () => {
    process.env.MKT_CONFIG_PATH = "   ";
    const localFile = path.join(defaultMarketingOsDir(), "mkt.config.local.yaml");
    if (!fs.existsSync(localFile)) {
      const cfg = loadMktConfig();
      expect(cfg.model_aliases?.["reasoning-high"]).toBeDefined();
    }
  });
});

describe("resolveModelAlias fallback 與自訂覆寫", () => {
  it("pi-ai 未知模型（deepseek custom-nonexistent-model）回傳 fallback 而非 undefined", () => {
    const config: MktConfig = {
      model_aliases: {
        unknownDeepseek: {
          provider: "deepseek",
          model: "custom-nonexistent-model",
        },
      },
    };
    const model = resolveModelAlias("unknownDeepseek", config);
    expect(model).toBeDefined();
    expect(model.provider).toBe("deepseek");
    expect(model.id).toBe("custom-nonexistent-model");
    expect(model.api).toBe("openai-completions");
    expect(model.baseUrl).toBe("https://api.deepseek.com");
    expect(model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(model.contextWindow).toBe(200000);
    expect(model.maxTokens).toBe(8192);
  });

  it("provider 預設值對應：anthropic / google / kimi-coding / minimax / openai", () => {
    const config: MktConfig = {
      model_aliases: {
        a: { provider: "anthropic", model: "nope-a" },
        g: { provider: "google", model: "nope-g" },
        k: { provider: "kimi-coding", model: "nope-k" },
        m: { provider: "minimax", model: "nope-m" },
        o: { provider: "openai", model: "nope-o" },
        unknown: { provider: "other-provider", model: "nope-u" },
      },
    };
    expect(resolveModelAlias("a", config)).toMatchObject({
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
    });
    expect(resolveModelAlias("g", config)).toMatchObject({
      api: "google-generative-ai",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    });
    expect(resolveModelAlias("k", config)).toMatchObject({
      api: "anthropic-messages",
      baseUrl: "https://api.kimi.com/coding",
    });
    expect(resolveModelAlias("m", config)).toMatchObject({
      api: "anthropic-messages",
      baseUrl: "https://api.minimax.io/anthropic",
    });
    expect(resolveModelAlias("o", config)).toMatchObject({
      api: "openai-completions",
      baseUrl: "https://api.openai.com/v1",
    });
    expect(resolveModelAlias("unknown", config)).toMatchObject({
      api: "openai-completions",
      baseUrl: "https://api.openai.com/v1",
    });
  });

  it("自訂 baseUrl / api 即使模型存在於 pi-ai 也優先採用覆寫值", () => {
    const config: MktConfig = {
      model_aliases: {
        customProxy: {
          provider: "openai",
          model: "gpt-4.1",
          baseUrl: "https://proxy.example.test/v1",
          api: "anthropic-messages",
        },
        customBaseOnly: {
          provider: "deepseek",
          model: "deepseek-v4-flash",
          baseUrl: "https://gateway.example.test/v1",
        },
      },
    };
    const model = resolveModelAlias("customProxy", config);
    expect(model.id).toBe("gpt-4.1");
    expect(model.provider).toBe("openai");
    expect(model.api).toBe("anthropic-messages");
    expect(model.baseUrl).toBe("https://proxy.example.test/v1");

    const baseOnly = resolveModelAlias("customBaseOnly", config);
    expect(baseOnly.id).toBe("deepseek-v4-flash");
    expect(baseOnly.api).toBe("openai-completions");
    expect(baseOnly.baseUrl).toBe("https://gateway.example.test/v1");
  });
});
