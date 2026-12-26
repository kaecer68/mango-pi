import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Model } from "@mariozechner/pi-ai";

/** 指向 mango-pi 套件根目錄（完全自包含，不依賴外部父目錄）。 */
export function packageRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..");
}

/** @deprecated 請改用 packageRoot() */
export const repoRoot = packageRoot;

export function makeTempTenantsCopy(): { tempRoot: string; tenantsRoot: string; cleanup: () => void } {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mango-pi-test-"));
  const tenantsRoot = path.join(tempRoot, "tenants");
  fs.mkdirSync(tenantsRoot, { recursive: true });
  const src = path.join(packageRoot(), "examples", "demo-tenant");
  fs.cpSync(src, path.join(tenantsRoot, "demo-tenant"), { recursive: true });
  return {
    tempRoot,
    tenantsRoot,
    cleanup: () => fs.rmSync(tempRoot, { recursive: true, force: true }),
  };
}

export function mockModel(): Model<any> {
  return {
    id: "mock-model",
    name: "Mock Model",
    api: "faux",
    provider: "mock",
    baseUrl: "http://localhost:0",
    reasoning: false,
    input: ["text"],
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
    contextWindow: 100000,
    maxTokens: 8192,
  };
}

/** 測試 fixture：舊引擎測試需要的明確角色 model_binding（正式 registry 不再內建預設）。 */
export function writeLegacyTestRoleBindings(
  tenantsRoot: string,
  tenant = "demo-tenant",
  overrides: Record<string, { provider: string; model: string; thinking?: string }> = {},
): void {
  const defaults: Record<string, { provider: string; model: string; thinking?: string }> = {
    "art-director": { provider: "openai", model: "gpt-4.1", thinking: "medium" },
    copywriter: { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "low" },
    "distribution-ops": { provider: "google", model: "gemini-2.5-flash", thinking: "off" },
    "pm-macro": { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "high" },
    "pm-product": { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "high" },
    "site-crawler": { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "high" },
    strategist: { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "high" },
    "video-director": { provider: "openai", model: "gpt-4.1", thinking: "medium" },
    "reviewers/brief-auditor": { provider: "openai", model: "gpt-4.1", thinking: "medium" },
    "reviewers/copy-auditor": { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "high" },
    "reviewers/positioning-auditor": { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "high" },
    "reviewers/strategy-auditor": { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "high" },
    "reviewers/vlm-visual-qa": { provider: "google", model: "gemini-2.5-pro", thinking: "medium" },
  };
  for (const [roleRef, binding] of Object.entries({ ...defaults, ...overrides })) {
    const dir = path.join(tenantsRoot, tenant, "overrides", "roles", roleRef);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "profile.override.yaml"),
      [
        `# 測試 fixture role binding（${roleRef}）`,
        "model_binding:",
        `  provider: ${binding.provider}`,
        `  model: ${binding.model}`,
        ...(binding.thinking ? [`  thinking: ${binding.thinking}`] : []),
        "",
      ].join("\n"),
      "utf8",
    );
  }
}
