import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Model } from "@mariozechner/pi-ai";

/** 指向 marketing-os 套件根目錄（完全自包含，不依賴外部父目錄）。 */
export function packageRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..");
}

/** @deprecated 請改用 packageRoot() */
export const repoRoot = packageRoot;

export function makeTempTenantsCopy(): { tempRoot: string; tenantsRoot: string; cleanup: () => void } {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "marketing-os-test-"));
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
