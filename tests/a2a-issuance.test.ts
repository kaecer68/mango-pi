import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAllowedProposalKinds } from "../shared/harness-scope";
import { createUiApp } from "../ui/server";
import { getBotProposalById } from "../core/db/bot-db";
import { CatalogDb } from "../core/db/catalog-db";
import { runBotProjectionSeed } from "../core/runtime/bot-projection";
import {
  json,
  makeTempConfig,
  makeTempRegistryCopy,
  makeTempTenants,
  writeTenantBotOverride,
  writeTenantRoleOverride,
} from "./helpers/bot-test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function setup() {
  const registryDir = makeTempRegistryCopy(cleanups);
  const tenants = makeTempTenants(cleanups);
  const tenantsRoot = tenants.tenantsRoot;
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
  writeTenantBotOverride(tenantsRoot, "demo-tenant", "orchestrator", [
    "model_binding:",
    "  provider: custom-openai",
    "  model: m-chat",
    "  thinking: off",
  ]);
  writeTenantRoleOverride(tenantsRoot, "demo-tenant", "copywriter", {
    provider: "custom-openai",
    model: "m-chat",
    thinking: "off",
  });
  const seed = runBotProjectionSeed({ registryDir, tenantsRoot, configPath });
  expect(seed.verified).toBe(true);
  return {
    registryDir,
    tenantsRoot,
    tenantDir: path.join(tenantsRoot, "demo-tenant"),
    configPath,
    credentialsPath,
  };
}

function makeApp(f: ReturnType<typeof setup>, a2aEnabled: boolean) {
  return createUiApp({
    tenantsRoot: f.tenantsRoot,
    registryDir: f.registryDir,
    configPath: f.configPath,
    credentialsPath: f.credentialsPath,
    providerCenterEnv: {},
    serveSpa: false,
    botRouterEnabled: true,
    a2aEnabled,
    harnessResponder: (async () => ({
      reply: "已準備分派",
      proposal: {
        kind: "dispatch_a2a_task",
        title: "分派文案任務",
        payload: {
          to_bot_id: "role:copywriter",
          source_scope: {
            tenant: "demo-tenant",
            page: "/home",
            brand: "nordic-roast",
            mode: "collab",
          },
          write_target: null,
          handoff_brief: "請整理本週文案方向",
          requested_tools: [],
          requested_proposal_kinds: ["update_s4_copy"],
          output_contract: { kind: "proposal", max_items: 1 },
          artifact_grants: [],
          purpose: "execute",
          budget: { max_cost_usd: 1, max_calls: 1 },
          ttl_sec: 3600,
          parent_task_id: null,
          expected_sha256: null,
        },
      },
    })) as any,
  });
}

describe("Phase 3 A2A：dispatch 政策與 issuance 接線", () => {
  it("Layer 0 只允許 orchestrator（home/workflow + collab + flag on）取得 dispatch_a2a_task", () => {
    const base = {
      page: "home" as const,
      stageId: null,
      roleId: null,
      mode: "collab",
      roleIsChecker: false,
    };
    expect(
      resolveAllowedProposalKinds({ ...base, actorClass: "orchestrator", a2aEnabled: true }),
    ).toEqual(["dispatch_a2a_task"]);
    expect(
      resolveAllowedProposalKinds({ ...base, actorClass: "orchestrator", a2aEnabled: false }),
    ).toEqual([]);
    expect(
      resolveAllowedProposalKinds({ ...base, page: "workflow", actorClass: "orchestrator", a2aEnabled: true }),
    ).toEqual(["dispatch_a2a_task"]);
    expect(
      resolveAllowedProposalKinds({ ...base, page: "workflow", mode: "intel", actorClass: "orchestrator", a2aEnabled: true }),
    ).toEqual([]);
    expect(
      resolveAllowedProposalKinds({ ...base, page: "team", actorClass: "orchestrator", a2aEnabled: true }),
    ).toEqual([]);
    expect(
      resolveAllowedProposalKinds({
        ...base,
        roleId: "copywriter",
        actorClass: "orchestrator",
        a2aEnabled: true,
      }),
    ).toEqual([]);
  });

  it("orchestrator chat 的 dispatch proposal 會持久化 8 個 recipient 欄位；flag off 不核發", async () => {
    const f = setup();
    const app = makeApp(f, true);
    const ctxRes = await app.request(
      `/api/harness/v2/bot/context?${new URLSearchParams({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        page: "/home",
        mode: "collab",
        botId: "orchestrator",
      }).toString()}`,
    );
    const ctx = await json(ctxRes);
    expect(ctxRes.status).toBe(200);
    expect(ctx.bot?.id).toBe("orchestrator");
    expect(ctx.available_profiles?.length ?? 0).toBeGreaterThan(0);
    const chatRes = await app.request("/api/harness/v2/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scopeVersion: 2,
        tenant: "demo-tenant",
        brand: "nordic-roast",
        page: "/home",
        mode: "collab",
        message: "分派文案",
        history: [],
        botId: "orchestrator",
        sourceScope: ctx.scope,
        contextKey: ctx.contextKey,
      }),
    });
    const chat = await json(chatRes);
    if (chatRes.status !== 200) throw new Error(`chat status ${chatRes.status}: ${JSON.stringify(chat)}`);
    if (!chat.proposal) throw new Error(`chat no proposal: ${JSON.stringify(chat)}`);
    expect(chat.proposal.kind).toBe("dispatch_a2a_task");
    expect(chat.proposal?.target).toEqual({
      kind: "a2a_task",
      tenant: "demo-tenant",
      fromBotId: "orchestrator",
      toBotId: "role:copywriter",
    });
    const db = CatalogDb.open(f.tenantDir);
    try {
      const row = getBotProposalById(db.db, chat.proposal.proposalId as string);
      expect(row).toBeTruthy();
      expect(row?.to_bot_id).toBe("role:copywriter");
      expect(row?.to_bot_digest).toMatch(/^[0-9a-f]{64}$/);
      expect(row?.to_resolved_model_digest).toMatch(/^[0-9a-f]{64}$/);
      expect(row?.recipient_route_fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(row?.recipient_policy_digest).toMatch(/^[0-9a-f]{64}$/);
      expect(row?.recipient_role_execution_context_digest).toMatch(/^[0-9a-f]{64}$/);
      expect(row?.recipient_profile_id).toBeTruthy();
      expect(row?.recipient_profile_revision).toBeGreaterThan(0);
    } finally {
      db.close();
    }

    const offApp = makeApp(f, false);
    const offCtxRes = await offApp.request(
      `/api/harness/v2/bot/context?${new URLSearchParams({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        page: "/home",
        mode: "collab",
        botId: "orchestrator",
      }).toString()}`,
    );
    const offCtx = await json(offCtxRes);
    expect(offCtxRes.status).toBe(200);
    expect(offCtx.resolved_route?.proposal_kinds ?? []).not.toContain("dispatch_a2a_task");
  });
});
