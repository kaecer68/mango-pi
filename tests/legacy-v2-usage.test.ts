import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  legacyV2UsagePath,
  recordLegacyV2Usage,
  summarizeLegacyV2Usage,
} from "../core/runtime/legacy-v2-usage";
import { createUiApp } from "../ui/server";
import { makeTempTenantsCopy, repoRoot } from "./helpers/test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function tempRoot(): string {
  const temp = makeTempTenantsCopy();
  cleanups.push(temp.cleanup);
  return temp.tenantsRoot;
}

describe("W6 legacy v2 使用觀察", () => {
  it("record 只寫安全欄位並可摘要；不含 body、原始 UA 或憑證", () => {
    const root = tempRoot();
    recordLegacyV2Usage(root, {
      method: "post",
      path: "/api/harness/v2/chat?tenant=demo-tenant",
      status: 200,
      tenant: "demo-tenant",
      clientLabel: "legacy-cli!@#",
      userAgent: "Client/1.0 secret-ua",
      now: "2026-12-30T10:00:00.000Z",
    });
    recordLegacyV2Usage(root, {
      method: "GET",
      path: "/api/harness/v2/context",
      status: 200,
      tenant: "demo-tenant",
      clientLabel: "legacy-cli",
      userAgent: "Client/1.0 secret-ua",
      now: "2026-12-31T10:00:00.000Z",
    });
    const file = legacyV2UsagePath(root);
    const raw = fs.readFileSync(file, "utf8");
    expect(raw).not.toContain("secret-ua");
    expect(raw).not.toContain("api_key");
    expect(raw.split("\n").filter(Boolean)).toHaveLength(2);
    const first = JSON.parse(raw.split("\n")[0]!) as Record<string, unknown>;
    expect(first.path).toBe("/api/harness/v2/chat");
    expect(first.client).toBe("legacy-cli");
    expect(first.user_agent_hash).toMatch(/^[0-9a-f]{12}$/);
    const summary = summarizeLegacyV2Usage(root);
    expect(summary.total).toBe(2);
    expect(summary.first_seen).toBe("2026-12-30T10:00:00.000Z");
    expect(summary.last_seen).toBe("2026-12-31T10:00:00.000Z");
    expect(summary.unique_clients).toEqual(["legacy-cli"]);
    expect(summary.by_path["/api/harness/v2/chat"]).toBe(1);
    expect(summary.by_path["/api/harness/v2/context"]).toBe(1);
    expect(summary.by_day["2026-12-30"]).toBe(1);
  });

  it("legacy /api/harness/v2/* 呼叫會被 middleware 記錄 route/status/tenant/client hint", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const app = createUiApp({
      tenantsRoot: temp.tenantsRoot,
      registryDir: path.join(repoRoot(), "registry"),
      serveSpa: false,
    });
    const res = await app.request(
      "/api/harness/v2/context?tenant=demo-tenant&brand=nordic-roast&page=%2Fhome",
      { headers: { "x-mango-client": "legacy-client-a" } },
    );
    expect(res.status).toBe(200);
    const summary = summarizeLegacyV2Usage(temp.tenantsRoot);
    expect(summary.total).toBeGreaterThanOrEqual(1);
    expect(summary.by_path["/api/harness/v2/context"]).toBeGreaterThanOrEqual(1);
    expect(summary.by_tenant["demo-tenant"]).toBeGreaterThanOrEqual(1);
    expect(summary.unique_clients).toContain("legacy-client-a");
    expect(summary.by_status["200"]).toBeGreaterThanOrEqual(1);
  });
});
