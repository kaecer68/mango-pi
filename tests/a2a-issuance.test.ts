import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAllowedProposalKinds } from "../shared/harness-scope";
import { createUiApp } from "../ui/server";
import { getBotProposalById } from "../core/db/bot-db";
import { CatalogDb } from "../core/db/catalog-db";
import {
  appendA2AMessage,
  getA2ATaskById,
  insertA2AArtifact,
  insertA2ATask,
  listA2AArtifacts,
  listA2AMessages,
  listA2ATasks,
} from "../core/db/a2a-db";
import { runA2ATaskOnce } from "../ui/api/a2a-worker-runtime";
import { createA2ATaskSnapshotGuard } from "../ui/api/harness-v2-routes";
import type { ApiDeps } from "../ui/api/deps";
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

function makeApp(
  f: ReturnType<typeof setup>,
  a2aEnabled: boolean,
  outputContract: { kind: "proposal" | "artifact_refs" | "verdict"; max_items: number } = {
    kind: "proposal",
    max_items: 1,
  },
  payloadOverrides: Record<string, unknown> = {},
) {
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
          output_contract: outputContract,
          artifact_grants: [],
          purpose: "execute",
          budget: { max_cost_usd: 1, max_calls: 1 },
          ttl_sec: 3600,
          parent_task_id: null,
          expected_sha256: null,
          ...payloadOverrides,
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


async function issueDispatch(app: ReturnType<typeof makeApp>) {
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
  if (ctxRes.status !== 200) throw new Error(`context status ${ctxRes.status}: ${JSON.stringify(ctx)}`);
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
  return chat.proposal.proposalId as string;
}

function botProposalUrl(proposalId: string, action: "confirm" | "apply"): string {
  return `/api/bots/${encodeURIComponent("orchestrator")}/proposals/${encodeURIComponent(proposalId)}/${action}`;
}

function insertParentTask(
  tenantDir: string,
  taskId: string,
  fromBotId: string,
  toBotId: string,
  hop: number,
  visitedBots: string[],
): void {
  const db = CatalogDb.open(tenantDir);
  try {
    insertA2ATask(db.db, {
      task_id: taskId,
      tenant_id: "demo-tenant",
      from_bot_id: fromBotId,
      from_bot_digest: "a".repeat(64),
      from_resolved_model_digest: "b".repeat(64),
      to_bot_id: toBotId,
      to_bot_digest: "c".repeat(64),
      to_resolved_model_digest: "d".repeat(64),
      grantor_principal: "owner-1",
      grantor_scope_json: JSON.stringify({ tenantId: "demo-tenant" }),
      grantor_route_fingerprint: "1".repeat(64),
      grantor_grant_count: 1,
      sender_policy_digest: "e".repeat(64),
      recipient_policy_digest: "f".repeat(64),
      sender_role_execution_context_digest: "2".repeat(64),
      recipient_role_execution_context_digest: "3".repeat(64),
      parent_task_id: null,
      hop,
      visited_bots_json: JSON.stringify(visitedBots),
      source_scope_json: JSON.stringify({ tenant: "demo-tenant", page: "/home" }),
      handoff_brief: "parent brief",
      requested_tools_json: JSON.stringify([]),
      requested_proposal_kinds_json: JSON.stringify([]),
      output_contract_json: JSON.stringify({ kind: "proposal", max_items: 1 }),
      artifact_grants_json: JSON.stringify([]),
      purpose: "execute",
      budget_json: JSON.stringify({ max_cost_usd: 1, max_calls: 1 }),
      max_calls: 1,
      idempotency_digest: "9".repeat(64),
      confirmation_digest: "8".repeat(64),
      execution_digest: "8".repeat(64),
      confirmed_by: "owner-1",
      confirmed_at: "2026-12-28T00:00:00.000Z",
      status: "completed",
      idempotency_key: `idem-${taskId}`,
      sender_route_fingerprint: "7".repeat(64),
      recipient_route_fingerprint: "6".repeat(64),
      recipient_profile_id: "content-collab",
      recipient_profile_revision: 1,
      expires_at: "2099-01-01T00:00:00.000Z",
    });
  } finally {
    db.close();
  }
}

describe("Phase 3 A2A：confirm／apply 建立 queued task", () => {
  it("confirm 固定 grantor；apply 建立 queued a2a_task、連結 proposal、重播不重複；flag off fail closed", async () => {
    const f = setup();
    const app = makeApp(f, true);
    const proposalId = await issueDispatch(app);

    const offApp = makeApp(f, false);
    const offConfirm = await offApp.request(botProposalUrl(proposalId, "confirm"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
    });
    expect(offConfirm.status).toBe(409);
    expect((await json(offConfirm)).code).toBe("A2A_DISABLED");

    const confirmRes = await app.request(botProposalUrl(proposalId, "confirm"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
    });
    const confirmed = await json(confirmRes);
    if (confirmRes.status !== 200) throw new Error(`confirm status ${confirmRes.status}: ${JSON.stringify(confirmed)}`);
    expect(confirmed.proposal?.status).toBe("confirmed");

    const db = CatalogDb.open(f.tenantDir);
    try {
      const row = getBotProposalById(db.db, proposalId);
      expect(row?.status).toBe("confirmed");
      expect(row?.grantor_principal).toBe("owner-1");
      expect(JSON.parse(row!.grantor_scope_json!)).toMatchObject({
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        campaignId: null,
      });
      expect(row?.grantor_route_fingerprint).toBe(row?.route_fingerprint);
      expect(row?.grantor_grant_count).toBe(0);
      expect(row?.confirmation_digest).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      db.close();
    }

    const applyRes = await app.request(botProposalUrl(proposalId, "apply"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
    });
    const applied = await json(applyRes);
    if (applyRes.status !== 200) throw new Error(`apply status ${applyRes.status}: ${JSON.stringify(applied)}`);
    expect(applied.applied).toBe(true);
    expect(applied.proposal?.status).toBe("applied");

    const db2 = CatalogDb.open(f.tenantDir);
    try {
      const proposal = getBotProposalById(db2.db, proposalId);
      expect(proposal?.a2a_task_id).toMatch(/^task_/);
      const task = getA2ATaskById(db2.db, {
        taskId: proposal!.a2a_task_id!,
        tenantId: "demo-tenant",
      });
      expect(task?.status).toBe("queued");
      expect(task?.from_bot_id).toBe("orchestrator");
      expect(task?.to_bot_id).toBe("role:copywriter");
      expect(task?.grantor_principal).toBe("owner-1");
      expect(task?.grantor_grant_count).toBe(0);
      expect(task?.confirmed_by).toBe("owner-1");
      expect(task?.confirmation_digest).toBe(proposal?.confirmation_digest);
      expect(task?.execution_digest).toBe(proposal?.execution_digest);
      expect(task?.calls_started).toBe(0);
      expect(task?.fence_token).toBe(0);
      expect(listA2ATasks(db2.db, { tenantId: "demo-tenant" })).toHaveLength(1);
      const audit = db2.db
        .prepare("SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = 'a2a_task_queued'")
        .get() as { n: number };
      expect(audit.n).toBe(1);
    } finally {
      db2.close();
    }

    const replayRes = await app.request(botProposalUrl(proposalId, "apply"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
    });
    const replay = await json(replayRes);
    expect(replayRes.status).toBe(200);
    expect(replay.already_applied).toBe(true);
    const db3 = CatalogDb.open(f.tenantDir);
    try {
      const tasks = listA2ATasks(db3.db, { tenantId: "demo-tenant" });
      expect(tasks).toHaveLength(1);
      const guard = createA2ATaskSnapshotGuard(
        {
          tenantsRoot: f.tenantsRoot,
          registryDir: f.registryDir,
          configPath: f.configPath,
          credentialsPath: f.credentialsPath,
          providerCenterEnv: {},
          botRouterEnabled: true,
          a2aEnabled: true,
        } as unknown as ApiDeps,
        db3.db,
      );
      expect(guard(tasks[0])).toMatchObject({
        ok: true,
        executionDigest: tasks[0].confirmation_digest,
      });

      writeTenantRoleOverride(f.tenantsRoot, "demo-tenant", "copywriter", {
        provider: "custom-openai",
        model: "m-exec",
        thinking: "off",
      });
      const seed = runBotProjectionSeed({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        configPath: f.configPath,
      });
      expect(seed.verified).toBe(true);
      appendA2AMessage(db3.db, {
        taskId: tasks[0].task_id,
        tenantId: "demo-tenant",
        senderBotId: "orchestrator",
        kind: "brief",
        contentText: "請整理本週文案方向",
      });
      const artifactDir = path.join(f.tenantDir, "a2a", "artifacts");
      fs.mkdirSync(artifactDir, { recursive: true });
      const artifactBytes = Buffer.from("verdict-1-result");
      const artifactSha = crypto.createHash("sha256").update(artifactBytes).digest("hex");
      fs.writeFileSync(path.join(artifactDir, "verdict-1"), artifactBytes);
      insertA2AArtifact(db3.db, {
        taskId: tasks[0].task_id,
        tenantId: "demo-tenant",
        direction: "output",
        kind: "verdict",
        brandId: "nordic-roast",
        campaignId: null,
        refId: "verdict-1",
        versionId: "v1",
        sha256: artifactSha,
        grantSource: "recipient_scope",
      });

      const apiListRes = await app.request(`/api/a2a/tasks?tenant=demo-tenant`);
      const apiList = await json(apiListRes);
      expect(apiListRes.status).toBe(200);
      expect(apiList.a2aApiVersion).toBe(1);
      expect(apiList.tasks).toHaveLength(1);
      expect(apiList.tasks[0]).toMatchObject({
        task_id: tasks[0].task_id,
        to_bot_id: "role:copywriter",
        status: "queued",
        purpose: "execute",
      });
      const apiDetailRes = await app.request(
        `/api/a2a/tasks/${encodeURIComponent(tasks[0].task_id)}?tenant=demo-tenant`,
      );
      const apiDetail = await json(apiDetailRes);
      expect(apiDetailRes.status).toBe(200);
      expect(apiDetail.task.task_id).toBe(tasks[0].task_id);
      expect(apiDetail.messages).toHaveLength(1);
      expect(apiDetail.messages[0]).toMatchObject({
        sender_bot_id: "orchestrator",
        kind: "brief",
        content_text: "請整理本週文案方向",
      });
      expect(apiDetail.artifacts).toHaveLength(1);
      expect(apiDetail.artifacts[0]).toMatchObject({
        direction: "output",
        grant_source: "recipient_scope",
        ref_id: "verdict-1",
      });
      const senderRes = await app.request(
        `/api/a2a/tasks/${encodeURIComponent(tasks[0].task_id)}?tenant=demo-tenant&bot_id=orchestrator`,
      );
      expect(senderRes.status).toBe(400);
      expect((await json(senderRes)).code).toBe("BOT_CALLER_NOT_SUPPORTED");
      const recipientRes = await app.request(
        `/api/a2a/tasks/${encodeURIComponent(tasks[0].task_id)}?tenant=demo-tenant&bot_id=${encodeURIComponent("role:copywriter")}`,
      );
      expect(recipientRes.status).toBe(400);
      expect((await json(recipientRes)).code).toBe("BOT_CALLER_NOT_SUPPORTED");
      fs.writeFileSync(path.join(artifactDir, "verdict-1"), Buffer.from("tampered"));
      const tamperedRes = await app.request(
        `/api/a2a/tasks/${encodeURIComponent(tasks[0].task_id)}?tenant=demo-tenant`,
      );
      expect(tamperedRes.status).toBe(200);
      const tamperedDetail = await json(tamperedRes);
      expect(tamperedDetail.artifacts).toHaveLength(0);
      expect(tamperedDetail.artifact_errors).toEqual([
        expect.objectContaining({ code: "A2A_ARTIFACT_INTEGRITY_FAILED" }),
      ]);
      const offApiRes = await offApp.request(`/api/a2a/tasks?tenant=demo-tenant`);
      expect(offApiRes.status).toBe(400);

      const staleCheck = guard(tasks[0]);
      expect(staleCheck.ok).toBe(false);
      if (!staleCheck.ok) expect(staleCheck.code).toBe("A2A_TASK_STALE");
    } finally {
      db3.close();
    }
  });

  it("confirm 後 recipient 模型／route 漂移 → apply 409 PROPOSAL_STALE 且零 task", async () => {
    const f = setup();
    const app = makeApp(f, true);
    const proposalId = await issueDispatch(app);
    const confirmRes = await app.request(botProposalUrl(proposalId, "confirm"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
    });
    expect(confirmRes.status).toBe(200);

    writeTenantRoleOverride(f.tenantsRoot, "demo-tenant", "copywriter", {
      provider: "custom-openai",
      model: "m-exec",
      thinking: "off",
    });
    const seed = runBotProjectionSeed({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
    });
    expect(seed.verified).toBe(true);

    const applyRes = await app.request(botProposalUrl(proposalId, "apply"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
    });
    expect(applyRes.status).toBe(409);
    expect((await json(applyRes)).code).toBe("PROPOSAL_STALE");
    const db = CatalogDb.open(f.tenantDir);
    try {
      expect(getBotProposalById(db.db, proposalId)?.status).toBe("stale");
      expect(listA2ATasks(db.db, { tenantId: "demo-tenant" })).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});


describe("Phase 3 A2A：nested dispatch（parent hop／visited）與 cancel API", () => {
  it("parent task 參與者才可 nested dispatch；hop/visited 入 digest 與 guard；tamper → stale", async () => {
    const f = setup();
    writeTenantRoleOverride(f.tenantsRoot, "demo-tenant", "strategist", {
      provider: "custom-openai",
      model: "m-chat",
      thinking: "off",
    });
    const seed = runBotProjectionSeed({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
    });
    expect(seed.verified).toBe(true);
    insertParentTask(
      f.tenantDir,
      "task-parent-1",
      "orchestrator",
      "role:copywriter",
      1,
      ["orchestrator", "role:copywriter"],
    );
    const app = makeApp(
      f,
      true,
      { kind: "proposal", max_items: 1 },
      { to_bot_id: "role:strategist", parent_task_id: "task-parent-1" },
    );
    const proposalId = await issueDispatch(app);
    const confirmRes = await app.request(botProposalUrl(proposalId, "confirm"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
    });
    if (confirmRes.status !== 200) throw new Error(`confirm failed: ${JSON.stringify(await json(confirmRes))}`);
    const applyRes = await app.request(botProposalUrl(proposalId, "apply"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
    });
    if (applyRes.status !== 200) throw new Error(`apply failed: ${JSON.stringify(await json(applyRes))}`);

    const db = CatalogDb.open(f.tenantDir);
    try {
      const child = listA2ATasks(db.db, { tenantId: "demo-tenant" }).find(
        (task) => task.from_bot_id === "orchestrator" && task.to_bot_id === "role:strategist",
      );
      expect(child).toBeTruthy();
      expect(child!.parent_task_id).toBe("task-parent-1");
      expect(child!.hop).toBe(2);
      expect(JSON.parse(child!.visited_bots_json)).toEqual([
        "orchestrator",
        "role:copywriter",
        "role:strategist",
      ]);
      const deps = {
        tenantsRoot: f.tenantsRoot,
        registryDir: f.registryDir,
        configPath: f.configPath,
        credentialsPath: f.credentialsPath,
        providerCenterEnv: {},
        botRouterEnabled: true,
        a2aEnabled: true,
      } as unknown as ApiDeps;
      const guard = createA2ATaskSnapshotGuard(deps, db.db);
      expect(guard(child!)).toMatchObject({ ok: true, executionDigest: child!.confirmation_digest });
      db.db.prepare("UPDATE a2a_tasks SET hop = 3 WHERE task_id = ?").run(child!.task_id);
      const hopTampered = getA2ATaskById(db.db, { taskId: child!.task_id })!;
      expect(guard(hopTampered)).toMatchObject({ ok: false, code: "A2A_TASK_STALE" });
      db.db.prepare("UPDATE a2a_tasks SET hop = 2 WHERE task_id = ?").run(child!.task_id);
      db.db
        .prepare("UPDATE a2a_tasks SET visited_bots_json = ? WHERE task_id = ?")
        .run(JSON.stringify(["orchestrator", "role:copywriter", "role:strategist", "extra"]), child!.task_id);
      const visitedTampered = getA2ATaskById(db.db, { taskId: child!.task_id })!;
      expect(guard(visitedTampered)).toMatchObject({ ok: false, code: "A2A_TASK_STALE" });
    } finally {
      db.close();
    }

    insertParentTask(
      f.tenantDir,
      "task-parent-2",
      "role:copywriter",
      "role:strategist",
      1,
      ["role:copywriter", "role:strategist"],
    );
    const nonParticipantApp = makeApp(
      f,
      true,
      { kind: "proposal", max_items: 1 },
      { to_bot_id: "role:strategist", parent_task_id: "task-parent-2" },
    );
    const badProposalId = await issueDispatch(nonParticipantApp);
    const badConfirm = await nonParticipantApp.request(botProposalUrl(badProposalId, "confirm"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
    });
    expect(badConfirm.status).toBe(409);
    expect((await json(badConfirm)).code).toBe("A2A_PARENT_NOT_PARTICIPANT");
  });

  it("POST /api/a2a/tasks/:taskId/cancel 只取消 queued，重播 idempotent", async () => {
    const f = setup();
    const app = makeApp(f, true, { kind: "proposal", max_items: 1 }, { requested_proposal_kinds: [] });
    const proposalId = await issueDispatch(app);
    await app.request(botProposalUrl(proposalId, "confirm"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
    });
    await app.request(botProposalUrl(proposalId, "apply"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
    });
    const db = CatalogDb.open(f.tenantDir);
    let taskId = "";
    try {
      taskId = listA2ATasks(db.db, { tenantId: "demo-tenant" })[0]!.task_id;
    } finally {
      db.close();
    }
    const markerDir = path.join(f.tenantsRoot, ".bot-cutover");
    fs.mkdirSync(markerDir, { recursive: true });
    const markerPath = path.join(markerDir, "preparing.json");
    fs.writeFileSync(
      markerPath,
      JSON.stringify({
        schema_version: 1,
        phase: "preparing",
        cutover_id: null,
        started_at: new Date().toISOString(),
        operator: "owner-1",
      }),
    );
    const frozen = await app.request(`/api/a2a/tasks/${encodeURIComponent(taskId)}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", actor: "owner-1" }),
    });
    expect(frozen.status).toBe(409);
    expect((await json(frozen)).code).toBe("CUTOVER_FROZEN");
    fs.rmSync(markerPath, { force: true });
    for (let i = 0; i < 2; i += 1) {
      const res = await app.request(`/api/a2a/tasks/${encodeURIComponent(taskId)}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant: "demo-tenant", actor: "owner-1" }),
      });
      expect(res.status).toBe(200);
      expect((await json(res)).task.status).toBe("cancelled");
    }
  });

  it("非 loopback 未明確 allowRemoteA2A 時不掛 A2A 路由；有 opt-in 才回任務清單", async () => {
    const f = setup();
    const base = {
      tenantsRoot: f.tenantsRoot,
      registryDir: f.registryDir,
      configPath: f.configPath,
      credentialsPath: f.credentialsPath,
      providerCenterEnv: {},
      serveSpa: false,
      botRouterEnabled: true,
      a2aEnabled: true,
      hostname: "0.0.0.0",
    };
    const blockedApp = createUiApp(base);
    const blocked = await blockedApp.request("/api/a2a/tasks?tenant=demo-tenant");
    expect(blocked.status).toBe(400);
    const allowedApp = createUiApp({ ...base, allowRemoteA2A: true });
    const allowed = await allowedApp.request("/api/a2a/tasks?tenant=demo-tenant");
    expect(allowed.status).toBe(200);
  });
});

describe("Phase 3 A2A：worker 實際執行（真實 guard／recipient model）", () => {
  it("queued task 經 worker 完成、寫 reply message 與 output artifact、journal finished", async () => {
    const f = setup();
    const app = makeApp(
      f,
      true,
      { kind: "artifact_refs", max_items: 2 },
      { requested_proposal_kinds: [] },
    );
    const proposalId = await issueDispatch(app);
    const confirmRes = await app.request(botProposalUrl(proposalId, "confirm"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
    });
    expect(confirmRes.status).toBe(200);
    const applyRes = await app.request(botProposalUrl(proposalId, "apply"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
    });
    expect(applyRes.status).toBe(200);

    const db = CatalogDb.open(f.tenantDir);
    let taskId = "";
    try {
      const tasks = listA2ATasks(db.db, { tenantId: "demo-tenant" });
      expect(tasks).toHaveLength(1);
      taskId = tasks[0].task_id;
    } finally {
      db.close();
    }

    const deps = {
      tenantsRoot: f.tenantsRoot,
      registryDir: f.registryDir,
      configPath: f.configPath,
      credentialsPath: f.credentialsPath,
      providerCenterEnv: {},
      botRouterEnabled: true,
      a2aEnabled: true,
    } as unknown as ApiDeps;
    const workerArtifactDir = path.join(f.tenantDir, "a2a", "artifacts");
    fs.mkdirSync(workerArtifactDir, { recursive: true });
    const workerArtifactBytes = Buffer.from("verdict-worker-1-result");
    const workerArtifactSha = crypto
      .createHash("sha256")
      .update(workerArtifactBytes)
      .digest("hex");
    fs.writeFileSync(path.join(workerArtifactDir, "verdict-worker-1"), workerArtifactBytes);
    const ran = await runA2ATaskOnce(deps, {
      tenantId: "demo-tenant",
      taskId,
      responder: async () => ({
        text: "已完成本週文案整理",
        artifacts: [
          {
            kind: "verdict",
            brand_id: "nordic-roast",
            campaign_id: null,
            ref_id: "verdict-worker-1",
            version_id: "v1",
            sha256: workerArtifactSha,
          },
        ],
        usage: { input_tokens: 3, output_tokens: 5, estimated_usd: 0.25 },
      }),
    });
    expect(ran.outcome).toBe("completed");
    if (ran.outcome !== "completed") throw new Error(`worker outcome ${JSON.stringify(ran)}`);
    expect(ran.task.status).toBe("completed");
    expect(ran.task.calls_started).toBe(1);

    const db2 = CatalogDb.open(f.tenantDir);
    try {
      const messages = listA2AMessages(db2.db, { taskId, tenantId: "demo-tenant" });
      expect(messages.map((m) => m.kind)).toEqual(["brief", "reply"]);
      expect(messages[1].sender_bot_id).toBe("role:copywriter");
      const artifacts = listA2AArtifacts(db2.db, { taskId, tenantId: "demo-tenant" });
      expect(artifacts).toHaveLength(1);
      expect(artifacts[0]).toMatchObject({
        direction: "output",
        grant_source: "recipient_scope",
        ref_id: "verdict-worker-1",
      });
      const journal = db2.db
        .prepare("SELECT status, estimated_usd, cost_unknown, provider, model FROM bot_call_journal WHERE task_id = ?")
        .get(taskId) as Record<string, unknown>;
      expect(journal.status).toBe("finished");
      expect(journal.estimated_usd).toBe(0.25);
      expect(journal.cost_unknown).toBe(0);
      expect(journal.provider).toBe("custom-openai");
      expect(journal.model).toBe("m-chat");
    } finally {
      db2.close();
    }
  });
});


function seedVerifyCampaign(tenantsRoot: string): string {
  const dir = path.join(tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", "camp-1");
  fs.mkdirSync(path.join(dir, "drafts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "artifacts"), { recursive: true });
  const stages: Record<string, unknown> = {
    S3_COPY: {
      status: "waiting_gate",
      role: "copywriter",
      attempts: 1,
      revision_count: 0,
      input_hashes: {},
      output_hashes: {},
      output_paths: ["drafts/copy_main.md"],
      gate_history: [],
      revision_notes: [],
    },
  };
  const state = {
    schema_version: 1,
    campaign_id: "camp-1",
    tenant_id: "demo-tenant",
    brand_id: "nordic-roast",
    mode: "pro",
    pipeline_id: "full-launch",
    created_at: "2026-12-21T00:00:00.000Z",
    updated_at: "2026-12-21T00:00:00.000Z",
    inputs_snapshot: [],
    seed_contracts: [],
    stages,
  };
  fs.writeFileSync(
    path.join(dir, "campaign_state.json"),
    JSON.stringify(state, null, 2),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "drafts", "copy_main.md"),
    "# 原始草稿\n\n北歐淺焙，適合早晨。\n",
    "utf8",
  );
  return dir;
}

describe("Phase 3 A2A：output_contract=proposal → waiting_approval", () => {
  it("worker 建立 recipient proposal／task 雙向關聯；人確認並 apply 後 task 完成", async () => {
    const f = setup();
    seedVerifyCampaign(f.tenantsRoot);
    const app = makeApp(
      f,
      true,
      { kind: "proposal", max_items: 1 },
      {
        source_scope: {
          tenant: "demo-tenant",
          page: "/verify",
          brand: "nordic-roast",
          campaignId: "camp-1",
          stageId: "S3_COPY",
          mode: "collab",
        },
        requested_proposal_kinds: ["update_s4_copy"],
      },
    );
    const proposalId = await issueDispatch(app);
    const confirmRes = await app.request(botProposalUrl(proposalId, "confirm"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
    });
    expect(confirmRes.status).toBe(200);
    const applyRes = await app.request(botProposalUrl(proposalId, "apply"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
    });
    expect(applyRes.status).toBe(200);

    const db = CatalogDb.open(f.tenantDir);
    let taskId = "";
    try {
      const tasks = listA2ATasks(db.db, { tenantId: "demo-tenant" });
      expect(tasks).toHaveLength(1);
      taskId = tasks[0].task_id;
    } finally {
      db.close();
    }

    const deps = {
      tenantsRoot: f.tenantsRoot,
      registryDir: f.registryDir,
      configPath: f.configPath,
      credentialsPath: f.credentialsPath,
      providerCenterEnv: {},
      botRouterEnabled: true,
      a2aEnabled: true,
    } as unknown as ApiDeps;
    const ran = await runA2ATaskOnce(deps, {
      tenantId: "demo-tenant",
      taskId,
      responder: async () => ({
        text: "已提出文案修訂提案",
        proposal: {
          kind: "update_s4_copy",
          payload: {
            path: "drafts/copy_main.md",
            content: "# 新草稿\n\n北歐中焙，適合午後。\n",
          },
        },
        usage: { input_tokens: 4, output_tokens: 6, estimated_usd: 0.2 },
      }),
    });
    expect(ran.outcome).toBe("waiting_approval");
    if (ran.outcome !== "waiting_approval") throw new Error(`worker outcome ${JSON.stringify(ran)}`);
    expect(ran.task.status).toBe("waiting_approval");
    expect(ran.task.pending_proposal_id).toBe(ran.proposalId);

    const linkedProposalId = ran.proposalId;
    const db2 = CatalogDb.open(f.tenantDir);
    try {
      const linked = getBotProposalById(db2.db, linkedProposalId);
      expect(linked?.tenant_id).toBe("demo-tenant");
      expect(linked?.bot_id).toBe("role:copywriter");
      expect(linked?.kind).toBe("update_s4_copy");
      expect(linked?.a2a_task_id).toBe(taskId);
      expect(linked?.status).toBe("pending");
      const messages = listA2AMessages(db2.db, { taskId, tenantId: "demo-tenant" });
      expect(messages.map((m) => m.kind)).toEqual(["brief", "reply"]);
      const task = getA2ATaskById(db2.db, { taskId, tenantId: "demo-tenant" });
      expect(task?.pending_proposal_id).toBe(linkedProposalId);
    } finally {
      db2.close();
    }

    const proposerBot = encodeURIComponent("role:copywriter");
    const linkedConfirm = await app.request(
      `/api/bots/${proposerBot}/proposals/${encodeURIComponent(linkedProposalId)}/confirm`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
      },
    );
    if (linkedConfirm.status !== 200) {
      throw new Error(`linked confirm ${linkedConfirm.status}: ${JSON.stringify(await json(linkedConfirm))}`);
    }
    const linkedApply = await app.request(
      `/api/bots/${proposerBot}/proposals/${encodeURIComponent(linkedProposalId)}/apply`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
      },
    );
    if (linkedApply.status !== 200) {
      throw new Error(`linked apply ${linkedApply.status}: ${JSON.stringify(await json(linkedApply))}`);
    }

    const db3 = CatalogDb.open(f.tenantDir);
    try {
      const proposal = getBotProposalById(db3.db, linkedProposalId);
      expect(proposal?.status).toBe("applied");
      const task = getA2ATaskById(db3.db, { taskId, tenantId: "demo-tenant" });
      expect(task?.status).toBe("completed");
      expect(task?.pending_proposal_id).toBeNull();
      expect(task?.pending_job_id).toBeNull();
    } finally {
      db3.close();
    }
    const draft = fs.readFileSync(
      path.join(f.tenantDir, "campaigns", "nordic-roast", "camp-1", "drafts", "copy_main.md"),
      "utf8",
    );
    expect(draft).toContain("北歐中焙");
  });
});


describe("Phase 3 A2A：worker recipient route capability 檢查", () => {
  it("requested_proposal_kinds 不在 recipient final route → fail closed、零 responder、零 journal", async () => {
    const f = setup();
    seedVerifyCampaign(f.tenantsRoot);
    const app = makeApp(
      f,
      true,
      { kind: "verdict", max_items: 1 },
      {
        source_scope: {
          tenant: "demo-tenant",
          page: "/verify",
          brand: "nordic-roast",
          campaignId: "camp-1",
          stageId: "S3_COPY",
          mode: "collab",
        },
        requested_proposal_kinds: ["install_skill"],
      },
    );
    const proposalId = await issueDispatch(app);
    const confirmRes = await app.request(botProposalUrl(proposalId, "confirm"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
    });
    expect(confirmRes.status).toBe(200);
    const applyRes = await app.request(botProposalUrl(proposalId, "apply"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
    });
    expect(applyRes.status).toBe(200);

    const db = CatalogDb.open(f.tenantDir);
    let taskId = "";
    try {
      const tasks = listA2ATasks(db.db, { tenantId: "demo-tenant" });
      expect(tasks).toHaveLength(1);
      taskId = tasks[0].task_id;
    } finally {
      db.close();
    }

    const deps = {
      tenantsRoot: f.tenantsRoot,
      registryDir: f.registryDir,
      configPath: f.configPath,
      credentialsPath: f.credentialsPath,
      providerCenterEnv: {},
      botRouterEnabled: true,
      a2aEnabled: true,
    } as unknown as ApiDeps;
    let responderCalls = 0;
    const ran = await runA2ATaskOnce(deps, {
      tenantId: "demo-tenant",
      taskId,
      responder: async () => {
        responderCalls += 1;
        return { text: "不應呼叫" };
      },
    });
    expect(ran.outcome).toBe("failed");
    if (ran.outcome === "failed") expect(ran.code).toBe("A2A_CAPABILITY_NOT_AVAILABLE");
    expect(responderCalls).toBe(0);
    const db2 = CatalogDb.open(f.tenantDir);
    try {
      const task = getA2ATaskById(db2.db, { taskId, tenantId: "demo-tenant" });
      expect(task?.status).toBe("failed");
      expect(task?.error_code).toBe("A2A_CAPABILITY_NOT_AVAILABLE");
      expect(task?.calls_started).toBe(0);
      const journals = db2.db
        .prepare("SELECT COUNT(*) AS n FROM bot_call_journal WHERE task_id = ?")
        .get(taskId) as { n: number };
      expect(journals.n).toBe(0);
    } finally {
      db2.close();
    }
  });
});


describe("Phase 3 A2A：confirm grant 驗證與 confirmation preview", () => {
  it("preview 顯示完整欄位與 grants；跨 tenant grant confirm 409 且不改狀態", async () => {
    const f = setup();
    const app = makeApp(
      f,
      true,
      { kind: "proposal", max_items: 1 },
      {
        artifact_grants: [
          {
            kind: "brief",
            tenant_id: "other-tenant",
            brand_id: null,
            campaign_id: null,
            ref_id: "brief-x",
            version_id: "v1",
            sha256: "a".repeat(64),
          },
        ],
      },
    );
    const proposalId = await issueDispatch(app);
    const db = CatalogDb.open(f.tenantDir);
    try {
      const row = getBotProposalById(db.db, proposalId);
      expect(row?.confirmation_json).toBeTruthy();
      const confirmation = JSON.parse(row!.confirmation_json) as {
        type: string;
        afterJson: Record<string, unknown>;
      };
      expect(confirmation.type).toBe("json_preview");
      expect(confirmation.afterJson).toMatchObject({
        to_bot_id: "role:copywriter",
        purpose: "execute",
        handoff_brief: "請整理本週文案方向",
        artifact_grant_count: 1,
        ttl_sec: 3600,
      });
      expect(Array.isArray(confirmation.afterJson.requested_tools)).toBe(true);
      expect(confirmation.afterJson.source_scope).toBeTruthy();
      expect(confirmation.afterJson.budget).toBeTruthy();
      expect(confirmation.afterJson.recipient_snapshot).toBeTruthy();
      expect(Array.isArray(confirmation.afterJson.artifact_grants)).toBe(true);
      expect((confirmation.afterJson.artifact_grants as unknown[]).length).toBe(1);
    } finally {
      db.close();
    }

    const confirmRes = await app.request(botProposalUrl(proposalId, "confirm"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
    });
    expect(confirmRes.status).toBe(409);
    expect((await json(confirmRes)).code).toBe("A2A_CROSS_TENANT");
    const db2 = CatalogDb.open(f.tenantDir);
    try {
      expect(getBotProposalById(db2.db, proposalId)?.status).toBe("pending");
      expect(listA2ATasks(db2.db, { tenantId: "demo-tenant" })).toHaveLength(0);
    } finally {
      db2.close();
    }
  });

  it("asset_version grant preview 解析實際 asset 名／檔名；ref_id 與 asset 不一致時不採信並拒絕 confirm", async () => {
    const f = setup();
    const assetDir = path.join(f.tenantDir, "assets");
    fs.mkdirSync(assetDir, { recursive: true });
    const bytes = Buffer.from("asset-preview-bytes");
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    fs.writeFileSync(path.join(assetDir, "brief.png"), bytes);
    const db = CatalogDb.open(f.tenantDir);
    let assetId = 0;
    let versionId = "";
    try {
      const asset = db.insertAsset({
        sha256,
        tenant_id: "demo-tenant",
        brand_id: "nordic-roast",
        campaign_id: null,
        file_path: "assets/brief.png",
        media_type: "image/png",
        status: "approved",
        license_type: "owned",
        commercial_cleared: true,
        lineage_json: "{}",
        created_at: "2026-12-28T00:00:00.000Z",
      });
      assetId = asset.id;
      const version = db.getCurrentAssetVersion(asset.id);
      expect(version).toBeTruthy();
      versionId = version!.version_id;
    } finally {
      db.close();
    }
    const stylizedSourceScope = {
      tenant: "demo-tenant",
      page: "/home",
      brand: "nordic-roast",
      mode: "collab",
    };
    const mismatched = makeApp(
      f,
      true,
      { kind: "proposal", max_items: 1 },
      {
        source_scope: stylizedSourceScope,
        artifact_grants: [
          {
            kind: "asset_version",
            tenant_id: "demo-tenant",
            brand_id: "nordic-roast",
            campaign_id: null,
            ref_id: "harmless-label",
            version_id: versionId,
            sha256,
          },
        ],
      },
    );
    const badProposalId = await issueDispatch(mismatched);
    const db2 = CatalogDb.open(f.tenantDir);
    try {
      const row = getBotProposalById(db2.db, badProposalId)!;
      const confirmation = JSON.parse(row.confirmation_json) as {
        afterJson: { artifact_grants: Array<Record<string, unknown>> };
      };
      const grant = confirmation.afterJson.artifact_grants[0]!;
      expect(String(grant.display_name)).toContain("brief.png");
      expect(String(grant.display_name)).not.toContain("harmless-label");
      expect(grant.resolved_asset).toMatchObject({
        asset_id: assetId,
        asset_ref: `asset:${assetId}`,
        file_name: "brief.png",
        ref_id_matches_asset: false,
        sha256_matches: true,
      });
    } finally {
      db2.close();
    }
    const badConfirm = await mismatched.request(botProposalUrl(badProposalId, "confirm"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
    });
    expect(badConfirm.status).toBe(409);
    expect((await json(badConfirm)).code).toBe("A2A_ARTIFACT_NOT_GRANTED");

    const matching = makeApp(
      f,
      true,
      { kind: "proposal", max_items: 1 },
      {
        source_scope: stylizedSourceScope,
        artifact_grants: [
          {
            kind: "asset_version",
            tenant_id: "demo-tenant",
            brand_id: "nordic-roast",
            campaign_id: null,
            ref_id: `asset:${assetId}`,
            version_id: versionId,
            sha256,
          },
        ],
      },
    );
    const goodProposalId = await issueDispatch(matching);
    const goodConfirm = await matching.request(botProposalUrl(goodProposalId, "confirm"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
    });
    expect(goodConfirm.status).toBe(200);
  });

  it("grant brand／campaign 與 grantor scope 不一致 → 409 A2A_GRANTOR_NOT_AUTHORIZED", async () => {
    const f = setup();
    const app = makeApp(
      f,
      true,
      { kind: "proposal", max_items: 1 },
      {
        artifact_grants: [
          {
            kind: "brief",
            tenant_id: "demo-tenant",
            brand_id: "other-brand",
            campaign_id: null,
            ref_id: "brief-x",
            version_id: "v1",
            sha256: "a".repeat(64),
          },
        ],
      },
    );
    const proposalId = await issueDispatch(app);
    const confirmRes = await app.request(botProposalUrl(proposalId, "confirm"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
    });
    expect(confirmRes.status).toBe(409);
    expect((await json(confirmRes)).code).toBe("A2A_GRANTOR_NOT_AUTHORIZED");
  });
});
