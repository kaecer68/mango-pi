import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveA2ARecipientSnapshot } from "../ui/api/harness-v2-routes";
import { Workspace } from "../core/tenant/workspace";
import { CampaignEngine } from "../core/engine/state-machine";
import { RunManager } from "../core/runtime/run-manager";
import { loadBotEntry } from "../core/runtime/bot-registry";
import { runBotProjectionSeed } from "../core/runtime/bot-projection";
import {
  makeTempConfig,
  makeTempRegistryCopy,
  makeTempTenants,
  writeTenantRoleOverride,
} from "./helpers/bot-test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function setup() {
  const registryDir = makeTempRegistryCopy(cleanups);
  const tenants = makeTempTenants(cleanups);
  const configPath = makeTempConfig(cleanups, {
    models: ["m-chat", "m-exec", "m-review"],
    assistant_model: { provider: "custom-openai", model: "m-chat" },
  });
  const credentialsPath = path.join(tenants.tempRoot, "credentials.yaml");
  fs.writeFileSync(
    credentialsPath,
    [
      "version: 1",
      "providers:",
      "  custom-openai:",
      "    api_key: sk-test-not-a-real-key",
      '    updated_at: "2026-12-27T00:00:00.000Z"',
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  writeTenantRoleOverride(tenants.tenantsRoot, "demo-tenant", "copywriter", {
    provider: "custom-openai",
    model: "m-chat",
    thinking: "off",
  });
  const seed = runBotProjectionSeed({ registryDir, tenantsRoot: tenants.tenantsRoot, configPath });
  expect(seed.verified).toBe(true);
  const workspace = new Workspace(tenants.tenantsRoot, registryDir);
  const engine = new CampaignEngine({
    tenantsRoot: tenants.tenantsRoot,
    registryDir,
    recordToCatalog: true,
    botRouterEnabled: true,
    configPath,
    credentialsPath,
  });
  const runManager = new RunManager({
    tenantsRoot: tenants.tenantsRoot,
    registryDir,
    botRouterEnabled: true,
    configPath,
    credentialsPath,
  });
  return {
    registryDir,
    tenantsRoot: tenants.tenantsRoot,
    tenantDir: path.join(tenants.tenantsRoot, "demo-tenant"),
    configPath,
    credentialsPath,
    deps: {
      tenantsRoot: tenants.tenantsRoot,
      registryDir,
      workspace,
      engine,
      runManager,
      configPath,
      credentialsPath,
      providerCenterEnv: {},
      botRouterEnabled: true,
    },
  };
}

describe("Phase 3 A2A：recipient snapshot resolver", () => {
  it("resolve copywriter execute snapshot：recipient 8 欄完整、digest 對齊 bot store", () => {
    const f = setup();
    const snapshot = resolveA2ARecipientSnapshot({
      deps: f.deps as any,
      tenant: "demo-tenant",
      toBotId: "role:copywriter",
      fromBotId: "orchestrator",
      purpose: "execute",
      sourceScope: {
        tenant: "demo-tenant",
        page: "/home",
        brand: "nordic-roast",
        mode: "collab",
      },
    });
    const entry = loadBotEntry({
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      botId: "role:copywriter",
    });
    if (!entry || !entry.available) throw new Error("copywriter test bot unavailable");
    expect(snapshot.to_bot_id).toBe("role:copywriter");
    expect(snapshot.to_bot_digest).toBe(entry.bot.effective_bot_digest);
    expect(snapshot.to_resolved_model_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(snapshot.recipient_route_fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(snapshot.recipient_policy_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(snapshot.recipient_role_execution_context_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(snapshot.recipient_profile_id).toBeTruthy();
    expect(snapshot.recipient_profile_revision).toBeGreaterThan(0);
  });

  it("未知 recipient／自己分派自己 fail closed", () => {
    const f = setup();
    expect(() =>
      resolveA2ARecipientSnapshot({
        deps: f.deps as any,
        tenant: "demo-tenant",
        toBotId: "role:does-not-exist",
        fromBotId: "orchestrator",
        purpose: "execute",
        sourceScope: { tenant: "demo-tenant", page: "/home", brand: "nordic-roast", mode: "collab" },
      }),
    ).toThrow();
    expect(() =>
      resolveA2ARecipientSnapshot({
        deps: f.deps as any,
        tenant: "demo-tenant",
        toBotId: "role:copywriter",
        fromBotId: "role:copywriter",
        purpose: "execute",
        sourceScope: { tenant: "demo-tenant", page: "/home", brand: "nordic-roast", mode: "collab" },
      }),
    ).toThrow(/sender/);
  });
});
