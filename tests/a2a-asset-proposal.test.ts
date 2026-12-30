import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createUiApp } from "../ui/server";
import { CatalogDb } from "../core/db/catalog-db";
import { getBotProposalById } from "../core/db/bot-db";
import { getA2ATaskById, listA2ATasks } from "../core/db/a2a-db";
import {
  reconcileAndListQueuedA2ATasksForWorker,
  runA2ATaskOnce,
} from "../ui/api/a2a-worker-runtime";
import { runAssetProposalJobById } from "../ui/api/harness-v2-routes";
import { runBotProjectionSeed } from "../core/runtime/bot-projection";
import type { RenderAdapter, RenderCapabilities, RenderRequest, RenderResult } from "../adapters/base";
import {
  json,
  makeTempConfig,
  makeTempRegistryCopy,
  makeTempTenants,
  writeTenantBotOverride,
  writeTenantRoleOverride,
} from "./helpers/bot-test-utils";
import { createCampaignStub } from "./helpers/bot-test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

class TestAssetAdapter implements RenderAdapter {
  readonly name = "image-test";
  readonly capabilities: RenderCapabilities = {
    mediaTypes: ["image/png"],
    strategies: ["direct_image"],
    operations: ["text_to_image", "image_edit", "variant"],
    supportsAbortSignal: true,
    supportsIdempotency: false,
  };
  calls = 0;
  readonly bytes = Buffer.from("A2A-REVISED-ASSET-BYTES");
  healthCheck() {
    return { ok: true };
  }
  estimateCost() {
    return 0.02;
  }
  async execute(req: RenderRequest): Promise<RenderResult> {
    this.calls += 1;
    fs.mkdirSync(req.outputDir, { recursive: true });
    const out = path.join(req.outputDir, req.outputFileName);
    fs.writeFileSync(out, this.bytes);
    return {
      adapter: this.name,
      mediaUnits: 1,
      estimatedCostUsd: 0.02,
      outputFiles: [{ path: out, width: req.width, height: req.height, mimeType: "image/png" }],
    };
  }
}

function setup() {
  const registryDir = makeTempRegistryCopy(cleanups);
  const tenants = makeTempTenants(cleanups);
  const tenantsRoot = tenants.tenantsRoot;
  const tenantDir = path.join(tenantsRoot, "demo-tenant");
  const campaignId = "camp-test";
  createCampaignStub(tenantsRoot, "demo-tenant", "nordic-roast", campaignId);
  const adapter = new TestAssetAdapter();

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
  writeTenantRoleOverride(tenantsRoot, "demo-tenant", "art-director", {
    provider: "custom-openai",
    model: "m-chat",
    thinking: "off",
  });

  const assetDir = path.join(tenantDir, "assets");
  fs.mkdirSync(assetDir, { recursive: true });
  const originalBytes = Buffer.from("ORIGINAL-ASSET-BYTES");
  const originalSha = crypto.createHash("sha256").update(originalBytes).digest("hex");
  fs.writeFileSync(path.join(assetDir, "original.png"), originalBytes);
  const db = CatalogDb.open(tenantDir);
  let asset: ReturnType<CatalogDb["insertAsset"]>;
  let version: ReturnType<CatalogDb["getCurrentAssetVersion"]>;
  try {
    asset = db.insertAsset({
      sha256: originalSha,
      tenant_id: "demo-tenant",
      brand_id: "nordic-roast",
      campaign_id: campaignId,
      file_path: "assets/original.png",
      media_type: "image/png",
      asset_type: "poster",
      aspect_ratio: "1:1",
      width: 512,
      height: 512,
      status: "approved",
      license_type: "owned",
      commercial_cleared: true,
      lineage_json: JSON.stringify({ role_id: "art-director" }),
      created_at: "2026-12-25T00:00:00.000Z",
    });
    version = db.getCurrentAssetVersion(asset.id);
  } finally {
    db.close();
  }
  const seed = runBotProjectionSeed({ registryDir, tenantsRoot, configPath });
  expect(seed.verified).toBe(true);
  return {
    registryDir,
    tenantsRoot,
    tenantDir,
    configPath,
    credentialsPath,
    adapter,
    asset,
    version: version!,
    campaignId,
  };
}

function makeApp(
  f: ReturnType<typeof setup>,
  options: {
    harnessResponder?: any;
    assetJobQa?: any;
    assetJobAutoSchedule?: boolean;
    dispatchBudgetUsd?: number;
  } = {},
) {
  return createUiApp({
    tenantsRoot: f.tenantsRoot,
    registryDir: f.registryDir,
    configPath: f.configPath,
    credentialsPath: f.credentialsPath,
    providerCenterEnv: {},
    serveSpa: false,
    botRouterEnabled: true,
    a2aEnabled: true,
    assetImageAdapter: f.adapter,
    assetJobQa: options.assetJobQa ?? (() => ({ verdict: "pass", summary: "ok" })),
    ...(options.assetJobAutoSchedule !== undefined
      ? { assetJobAutoSchedule: options.assetJobAutoSchedule }
      : {}),
    harnessResponder:
      options.harnessResponder ??
      ((async () => ({
      reply: "已準備分派資產修改",
      proposal: {
        kind: "dispatch_a2a_task",
        title: "分派資產修改",
        payload: {
          to_bot_id: "role:art-director",
          source_scope: {
            tenant: "demo-tenant",
            page: "/assets",
            brand: "nordic-roast",
            campaignId: f.campaignId,
            roleId: "art-director",
            mode: "collab",
            assetId: String(f.asset.id),
          },
          write_target: {
            tenantId: "demo-tenant",
            brandId: "nordic-roast",
            campaignId: f.campaignId,
          },
          handoff_brief: "請把主視覺調成暖色調",
          requested_tools: [],
          requested_proposal_kinds: [
            "revise_asset",
            "regenerate_asset",
            "create_asset_variant",
            "update_asset_metadata",
          ],
          output_contract: { kind: "proposal", max_items: 1 },
          artifact_grants: [],
          purpose: "execute",
          budget: { max_cost_usd: options.dispatchBudgetUsd ?? 1, max_calls: 1 },
          ttl_sec: 3600,
          parent_task_id: null,
          expected_sha256: null,
        },
      },
    })) as any),
  });
}

async function issueDispatch(app: ReturnType<typeof createUiApp>): Promise<string> {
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
  const chatRes = await app.request("/api/harness/v2/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      scopeVersion: 2,
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/home",
      mode: "collab",
      message: "請角色執行資產修改",
      history: [],
      botId: "orchestrator",
      sourceScope: ctx.scope,
      contextKey: ctx.contextKey,
    }),
  });
  const chat = await json(chatRes);
  if (chatRes.status !== 200) throw new Error(`chat status ${chatRes.status}: ${JSON.stringify(chat)}`);
  if (!chat.proposal) throw new Error(`no proposal: ${JSON.stringify(chat)}`);
  return chat.proposal.proposalId as string;
}

function proposalUrl(botId: string, proposalId: string, action: "confirm" | "apply"): string {
  return `/api/bots/${encodeURIComponent(botId)}/proposals/${encodeURIComponent(proposalId)}/${action}`;
}

async function waitForTaskTerminal(tenantDir: string, taskId: string, ms = 5000): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const db = CatalogDb.open(tenantDir);
    try {
      const task = getA2ATaskById(db.db, { taskId, tenantId: "demo-tenant" });
      if (task && ["completed", "failed", "needs_reconcile", "stale", "cancelled"].includes(task.status)) {
        return task.status;
      }
    } finally {
      db.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const db = CatalogDb.open(tenantDir);
  try {
    return getA2ATaskById(db.db, { taskId, tenantId: "demo-tenant" })?.status ?? "missing";
  } finally {
    db.close();
  }
}


async function waitForAssetJobTerminal(
  tenantDir: string,
  jobId: string,
  ms = 5000,
): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const db = CatalogDb.open(tenantDir);
    try {
      const job = db.getAssetJob(jobId);
      if (job && ["committed", "quarantined", "failed", "cancelled", "needs_reconcile"].includes(job.status)) {
        return job.status;
      }
    } finally {
      db.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const db = CatalogDb.open(tenantDir);
  try {
    return db.getAssetJob(jobId)?.status ?? "missing";
  } finally {
    db.close();
  }
}

function workerDeps(
  f: ReturnType<typeof setup>,
  overrides: Record<string, unknown> = {},
) {
  return {
    tenantsRoot: f.tenantsRoot,
    registryDir: f.registryDir,
    configPath: f.configPath,
    credentialsPath: f.credentialsPath,
    providerCenterEnv: {},
    botRouterEnabled: true,
    a2aEnabled: true,
    assetImageAdapter: f.adapter,
    assetJobQa: () => ({ verdict: "pass", summary: "ok" }),
    ...overrides,
  } as any;
}

async function prepareRecipientWaitingApproval(
  f: ReturnType<typeof setup>,
  app: ReturnType<typeof createUiApp>,
  opts: {
    kind?: string;
    payload?: Record<string, unknown>;
    depsOverrides?: Record<string, unknown>;
  } = {},
): Promise<{ taskId: string; recipientProposalId: string; deps: any }> {
  const dispatchId = await issueDispatch(app);
  const dc = await app.request(proposalUrl("orchestrator", dispatchId, "confirm"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
  });
  expect(dc.status).toBe(200);
  const da = await app.request(proposalUrl("orchestrator", dispatchId, "apply"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
  });
  expect(da.status).toBe(200);
  const db0 = CatalogDb.open(f.tenantDir);
  let taskId = "";
  try {
    taskId = listA2ATasks(db0.db, { tenantId: "demo-tenant" })[0]!.task_id;
  } finally {
    db0.close();
  }
  const deps = workerDeps(f, opts.depsOverrides);
  const worker = await runA2ATaskOnce(deps, {
    tenantId: "demo-tenant",
    taskId,
    responder: async () => ({
      text: "已提出資產修改建議",
      usage: { input_tokens: 10, output_tokens: 20, estimated_usd: 0.01 },
      proposal: {
        kind: opts.kind ?? "revise_asset",
        payload: opts.payload ?? {
          instructions: "把主視覺背景調成暖色調",
          width: 512,
          height: 512,
        },
      },
    }),
  });
  if (worker.outcome !== "waiting_approval") throw new Error(JSON.stringify(worker));
  expect(worker.outcome).toBe("waiting_approval");
  const db1 = CatalogDb.open(f.tenantDir);
  let recipientProposalId = "";
  try {
    const task = getA2ATaskById(db1.db, { taskId, tenantId: "demo-tenant" });
    recipientProposalId = task!.pending_proposal_id!;
  } finally {
    db1.close();
  }
  const confirm = await app.request(
    proposalUrl("role:art-director", recipientProposalId, "confirm"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
    },
  );
  const confirmBody = await json(confirm);
  expect(confirm.status, JSON.stringify(confirmBody)).toBe(200);
  return { taskId, recipientProposalId, deps };
}

async function applyRecipient(
  app: ReturnType<typeof createUiApp>,
  recipientProposalId: string,
): Promise<{ res: Response; body: any }> {
  const res = await app.request(
    proposalUrl("role:art-director", recipientProposalId, "apply"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
    },
  );
  return { res, body: await json(res) };
}

function assetsQuery(f: ReturnType<typeof setup>, botId = "role:art-director"): string {
  return new URLSearchParams({
    tenant: "demo-tenant",
    brand: "nordic-roast",
    page: "/assets",
    campaignId: "camp-test",
    roleIntent: "art-director",
    mode: "collab",
    assetId: String(f.asset.id),
    writeTargetTenant: "demo-tenant",
    writeTargetBrand: "nordic-roast",
    writeTargetCampaignId: "camp-test",
    botId,
  }).toString();
}

async function assetsChat(
  app: ReturnType<typeof createUiApp>,
  f: ReturnType<typeof setup>,
): Promise<{ status: number; body: any }> {
  const ctxRes = await app.request(`/api/harness/v2/bot/context?${assetsQuery(f)}`);
  const ctx = await json(ctxRes);
  expect(ctxRes.status, JSON.stringify(ctx)).toBe(200);
  const chatRes = await app.request("/api/harness/v2/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      scopeVersion: 2,
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/assets",
      campaignId: "camp-test",
      roleIntent: "art-director",
      mode: "collab",
      assetId: String(f.asset.id),
      writeTarget: {
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        campaignId: "camp-test",
      },
      message: "請修改主視覺",
      history: [],
      botId: "role:art-director",
      sourceScope: ctx.scope,
      contextKey: ctx.contextKey,
    }),
  });
  return { status: chatRes.status, body: await json(chatRes) };
}

describe("A2A asset proposal executor / waiting_job", { timeout: 150000 }, () => {
  it("recipient bot 提出 revise_asset → confirm → apply → waiting_job → job committed → task completed", async () => {
    const f = setup();
    const app = makeApp(f);
    const dispatchId = await issueDispatch(app);
    const dConfirm = await app.request(proposalUrl("orchestrator", dispatchId, "confirm"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
    });
    expect(dConfirm.status).toBe(200);
    const dApply = await app.request(proposalUrl("orchestrator", dispatchId, "apply"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
    });
    expect(dApply.status).toBe(200);

    const db0 = CatalogDb.open(f.tenantDir);
    let taskId = "";
    try {
      const tasks = listA2ATasks(db0.db, { tenantId: "demo-tenant" });
      expect(tasks).toHaveLength(1);
      taskId = tasks[0]!.task_id;
    } finally {
      db0.close();
    }

    const deps = {
      tenantsRoot: f.tenantsRoot,
      registryDir: f.registryDir,
      configPath: f.configPath,
      credentialsPath: f.credentialsPath,
      providerCenterEnv: {},
      botRouterEnabled: true,
      a2aEnabled: true,
      assetImageAdapter: f.adapter,
      assetJobQa: () => ({ verdict: "pass", summary: "ok" }),
    } as any;
    const worker = await runA2ATaskOnce(deps, {
      tenantId: "demo-tenant",
      taskId,
      responder: async () => ({
        text: "已提出資產修改建議",
        usage: { input_tokens: 10, output_tokens: 20, estimated_usd: 0.01 },
        proposal: {
          kind: "revise_asset",
          payload: {
            instructions: "把主視覺背景調成暖色調",
            width: 512,
            height: 512,
          },
        },
      }),
    });
    if (worker.outcome !== "waiting_approval") throw new Error(JSON.stringify(worker));
    expect(worker.outcome).toBe("waiting_approval");

    const db1 = CatalogDb.open(f.tenantDir);
    let recipientProposalId = "";
    try {
      const task = getA2ATaskById(db1.db, { taskId, tenantId: "demo-tenant" });
      expect(task?.pending_proposal_id).toBeTruthy();
      recipientProposalId = task!.pending_proposal_id!;
      const row = getBotProposalById(db1.db, recipientProposalId);
      expect(row?.kind).toBe("revise_asset");
      expect(row?.target_json).toContain("asset_action");
    } finally {
      db1.close();
    }

    const confirmRes = await app.request(
      proposalUrl("role:art-director", recipientProposalId, "confirm"),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
      },
    );
    const confirmBody = await json(confirmRes);
    expect(confirmRes.status, JSON.stringify(confirmBody)).toBe(200);
    const applyRes = await app.request(
      proposalUrl("role:art-director", recipientProposalId, "apply"),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
      },
    );
    const applyBody = await json(applyRes);
    expect(applyRes.status, JSON.stringify(applyBody)).toBe(200);
    expect(applyBody.applied).toBe(true);

    const db2 = CatalogDb.open(f.tenantDir);
    try {
      const waiting = getA2ATaskById(db2.db, { taskId, tenantId: "demo-tenant" })!;
      expect(waiting.status).toBe("waiting_job");
      expect(waiting.pending_job_id).toBeTruthy();
    } finally {
      db2.close();
    }

    const finalStatus = await waitForTaskTerminal(f.tenantDir, taskId, 5000);
    expect(finalStatus).toBe("completed");
    const db3 = CatalogDb.open(f.tenantDir);
    try {
      const task = getA2ATaskById(db3.db, { taskId, tenantId: "demo-tenant" })!;
      expect(task.pending_job_id).toBeNull();
      expect(task.error_code).toBeNull();
      const versions = db3.listAssetVersions(f.asset.id);
      expect(versions.length).toBeGreaterThanOrEqual(2);
      expect(versions.some((v) => v.operation === "revise_asset" || v.operation === "image_edit")).toBe(true);
      const jobs = db3.db
        .prepare("SELECT * FROM asset_jobs WHERE a2a_task_id = ?")
        .all(taskId) as Array<Record<string, unknown>>;
      expect(jobs).toHaveLength(1);
      expect(jobs[0]!.status).toBe("committed");
      expect(jobs[0]!.proposal_id).toBe(recipientProposalId);
      expect(f.adapter.calls).toBe(1);
    } finally {
      db3.close();
    }
  });

  it("direct role bot chat on /assets 提出 revise_asset → confirm → apply → durable job committed", async () => {
    const f = setup();
    const app = makeApp(f, {
      harnessResponder: async () => ({
        reply: "已提出資產修改",
        usage: { input_tokens: 10, output_tokens: 20, estimated_usd: 0.01 },
        proposal: {
          kind: "revise_asset",
          payload: { instructions: "把主視覺調成暖色調", width: 512, height: 512 },
        },
      }),
    });
    const chat = await assetsChat(app, f);
    expect(chat.status, JSON.stringify(chat.body)).toBe(200);
    expect(chat.body.proposal?.kind).toBe("revise_asset");
    expect(chat.body.proposal?.target?.kind).toBe("asset_action");
    expect(String(chat.body.proposal?.payload?.asset_id)).toBe(String(f.asset.id));
    expect(chat.body.proposal?.payload?.version_id).toBe(f.version.version_id);
    expect(chat.body.proposal?.payload?.expected_sha256).toBe(f.version.sha256);
    expect(chat.body.proposal?.payload?.cost_cap_usd).toBe(0.5);
    expect(chat.body.proposal?.confirmation?.afterJson?.instructions).toBe(
      "把主視覺調成暖色調",
    );
    expect(chat.body.proposal?.confirmation?.afterJson?.adapter_id).toBe("image-test");
    const proposalId = chat.body.proposal.proposalId as string;

    const confirmRes = await app.request(
      proposalUrl("role:art-director", proposalId, "confirm"),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
      },
    );
    const confirmBody = await json(confirmRes);
    expect(confirmRes.status, JSON.stringify(confirmBody)).toBe(200);
    const applyRes = await app.request(proposalUrl("role:art-director", proposalId, "apply"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
    });
    const applyBody = await json(applyRes);
    expect(applyRes.status, JSON.stringify(applyBody)).toBe(200);
    expect(applyBody.applied).toBe(true);

    const db0 = CatalogDb.open(f.tenantDir);
    let jobId = "";
    try {
      const jobs = db0.db
        .prepare("SELECT id FROM asset_jobs WHERE proposal_id = ?")
        .all(proposalId) as Array<{ id?: unknown }>;
      expect(jobs).toHaveLength(1);
      jobId = String(jobs[0]!.id ?? "");
    } finally {
      db0.close();
    }
    expect(await waitForAssetJobTerminal(f.tenantDir, jobId, 5000)).toBe("committed");
    const db = CatalogDb.open(f.tenantDir);
    try {
      expect(db.listAssetVersions(f.asset.id).length).toBeGreaterThanOrEqual(2);
      const jobs = db.db
        .prepare("SELECT * FROM asset_jobs WHERE proposal_id = ?")
        .all(proposalId) as Array<Record<string, unknown>>;
      expect(jobs).toHaveLength(1);
      expect(jobs[0]!.status).toBe("committed");
      expect(jobs[0]!.a2a_task_id).toBeNull();
      expect(listA2ATasks(db.db, { tenantId: "demo-tenant" })).toHaveLength(0);
      expect(f.adapter.calls).toBe(1);
    } finally {
      db.close();
    }
  });

  it("recipient bot 提出 update_asset_metadata → confirm → apply 只更新白名單欄位且不呼叫 adapter", async () => {
    const f = setup();
    const app = makeApp(f);
    const { taskId, recipientProposalId } = await prepareRecipientWaitingApproval(f, app, {
      kind: "update_asset_metadata",
      payload: {
        note: "暖色主視覺 <b>hero</b>",
        labels: ["warm", "<script>x</script>"],
      },
    });
    const dbPreview = CatalogDb.open(f.tenantDir);
    try {
      const row = getBotProposalById(dbPreview.db, recipientProposalId)!;
      const confirmation = JSON.parse(row.confirmation_json) as {
        afterJson?: Record<string, unknown>;
      };
      expect(confirmation.afterJson?.adapter_id).toBeNull();
    } finally {
      dbPreview.close();
    }
    const { res, body } = await applyRecipient(app, recipientProposalId);
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(await waitForTaskTerminal(f.tenantDir, taskId, 5000)).toBe("completed");
    const db = CatalogDb.open(f.tenantDir);
    try {
      const task = getA2ATaskById(db.db, { taskId, tenantId: "demo-tenant" })!;
      expect(task.pending_job_id).toBeNull();
      expect(task.error_code).toBeNull();
      const asset = db.getAssetById(f.asset.id)!;
      expect(asset.human_notes).toBe("暖色主視覺 ‹b›hero‹/b›");
      expect(asset.vlm_tags).toEqual(["warm", "‹script›x‹/script›"]);
      expect(db.listAssetVersions(f.asset.id)).toHaveLength(1);
      const jobs = db.db
        .prepare("SELECT * FROM asset_jobs WHERE a2a_task_id = ?")
        .all(taskId) as Array<Record<string, unknown>>;
      expect(jobs).toHaveLength(0);
      expect(f.adapter.calls).toBe(0);
    } finally {
      db.close();
    }
  });

  it("update_asset_metadata 非法 links 欄位被拒，不核發提案", async () => {
    const f = setup();
    const app = makeApp(f, {
      harnessResponder: async () => ({
        reply: "已提出 metadata 修改",
        proposal: {
          kind: "update_asset_metadata",
          payload: { links: ["https://example.invalid/a"] },
        },
      }),
    });
    const chat = await assetsChat(app, f);
    expect(chat.status, JSON.stringify(chat.body)).toBe(200);
    expect(chat.body.proposal).toBeUndefined();
    expect(String(chat.body.reply)).toContain("links");
    expect(f.adapter.calls).toBe(0);
    const db = CatalogDb.open(f.tenantDir);
    try {
      expect(db.listAssetVersions(f.asset.id)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("adapter 缺 image_edit → revise_asset 不在 route，chat 不核發 asset proposal", async () => {
    const f = setup();
    f.adapter.capabilities.operations = ["text_to_image", "variant"];
    const app = makeApp(f, {
      harnessResponder: async () => ({
        reply: "已提出修改",
        proposal: {
          kind: "revise_asset",
          payload: { instructions: "把主視覺調成暖色調", width: 512, height: 512 },
        },
      }),
    });
    const ctxRes = await app.request(`/api/harness/v2/bot/context?${assetsQuery(f)}`);
    const ctx = await json(ctxRes);
    expect(ctxRes.status, JSON.stringify(ctx)).toBe(200);
    expect(ctx.resolved_route.proposal_kinds).not.toContain("revise_asset");
    expect(ctx.resolved_route.denied.some((item: any) => item.reason === "adapter_missing:image_edit")).toBe(true);
    const chat = await assetsChat(app, f);
    expect(chat.status, JSON.stringify(chat.body)).toBe(200);
    expect(chat.body.proposal).toBeUndefined();
    expect(String(chat.body.reply)).toContain("超出此 route 能力");
    expect(f.adapter.calls).toBe(0);
  });

  it("A2A waiting_job 後 task snapshot 漂移：job needs_reconcile、task stale、零 adapter 呼叫", async () => {
    const f = setup();
    const app = makeApp(f);
    const { taskId, recipientProposalId } = await prepareRecipientWaitingApproval(f, app);
    const applyRes = await app.request(
      proposalUrl("role:art-director", recipientProposalId, "apply"),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
      },
    );
    const db0 = CatalogDb.open(f.tenantDir);
    try {
      db0.db
        .prepare("UPDATE a2a_tasks SET confirmed_by = ? WHERE task_id = ? AND tenant_id = ?")
        .run("owner-2", taskId, "demo-tenant");
    } finally {
      db0.close();
    }
    const applyBody = await json(applyRes);
    expect(applyRes.status, JSON.stringify(applyBody)).toBe(200);
    const status = await waitForTaskTerminal(f.tenantDir, taskId, 5000);
    expect(status).toBe("stale");
    const db = CatalogDb.open(f.tenantDir);
    try {
      const task = getA2ATaskById(db.db, { taskId, tenantId: "demo-tenant" })!;
      expect(task.error_code).toBe("A2A_TASK_STALE");
      const job = db.db
        .prepare("SELECT * FROM asset_jobs WHERE a2a_task_id = ?")
        .get(taskId) as Record<string, unknown>;
      expect(job.status).toBe("needs_reconcile");
      expect(job.reconcile_from_status).toBe("planned");
      expect(job.error_code).toBe("A2A_TASK_STALE");
      expect(db.listAssetVersions(f.asset.id)).toHaveLength(1);
      expect(f.adapter.calls).toBe(0);
    } finally {
      db.close();
    }
  });

  it("成本超過 payload 上限：A2A job needs_reconcile／task needs_reconcile，零 adapter 呼叫", async () => {
    const f = setup();
    const app = makeApp(f);
    const { taskId, recipientProposalId } = await prepareRecipientWaitingApproval(f, app, {
      payload: {
        instructions: "把主視覺調成暖色調",
        width: 512,
        height: 512,
        cost_cap_usd: 0.001,
      },
    });
    const { res, body } = await applyRecipient(app, recipientProposalId);
    expect(res.status, JSON.stringify(body)).toBe(200);
    const status = await waitForTaskTerminal(f.tenantDir, taskId, 5000);
    expect(status).toBe("needs_reconcile");
    const db = CatalogDb.open(f.tenantDir);
    let jobId = "";
    try {
      const task = getA2ATaskById(db.db, { taskId, tenantId: "demo-tenant" })!;
      expect(task.error_code).toBe("RECONFIRMATION_REQUIRED");
      const job = db.db
        .prepare("SELECT * FROM asset_jobs WHERE a2a_task_id = ?")
        .get(taskId) as Record<string, unknown>;
      jobId = String(job.id);
      expect(job.status).toBe("needs_reconcile");
      expect(job.reconcile_from_status).toBe("planned");
      expect(job.error_code).toBe("RECONFIRMATION_REQUIRED");
      expect(f.adapter.calls).toBe(0);
      expect(db.listAssetVersions(f.asset.id)).toHaveLength(1);
    } finally {
      db.close();
    }
    // N1：resume 不得繞過 server 1 USD 上限。
    const tooHighRes = await app.request(`/api/harness/v2/assets/jobs/${jobId}/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        confirmed: true,
        reconfirmedCostLimitUsd: 50,
      }),
    });
    const tooHighBody = await json(tooHighRes);
    expect(tooHighRes.status, JSON.stringify(tooHighBody)).toBe(400);
    expect(tooHighBody.code).toBe("ASSET_COST_CAP_EXCEEDS_SERVER_MAX");
    // H2/H3：operator resume 以目前 route＋明確重確認成本上限恢復 job，並回復 task waiting_job 後完成。
    const resumeRes = await app.request(`/api/harness/v2/assets/jobs/${jobId}/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        confirmed: true,
        reconfirmedCostLimitUsd: 0.1,
      }),
    });
    const resumeBody = await json(resumeRes);
    expect(resumeRes.status, JSON.stringify(resumeBody)).toBe(200);
    expect(resumeBody.outcome).toBe("reopened");
    expect(await waitForTaskTerminal(f.tenantDir, taskId, 5000)).toBe("completed");
    const db2 = CatalogDb.open(f.tenantDir);
    try {
      const job = db2.getAssetJob(jobId)!;
      expect(job.status).toBe("committed");
      expect(job.cost_limit_usd).toBe(0.1);
      expect(db2.listAssetVersions(f.asset.id).length).toBeGreaterThanOrEqual(2);
      expect(f.adapter.calls).toBe(1);
    } finally {
      db2.close();
    }
  });

  it("QA block：job quarantined、task failed、不產生新 asset version", async () => {
    const f = setup();
    const app = makeApp(f, {
      assetJobQa: () => ({ verdict: "block", summary: "視覺檢查未通過" }),
    });
    const { taskId, recipientProposalId } = await prepareRecipientWaitingApproval(f, app);
    const { res, body } = await applyRecipient(app, recipientProposalId);
    expect(res.status, JSON.stringify(body)).toBe(200);
    const status = await waitForTaskTerminal(f.tenantDir, taskId, 5000);
    expect(status).toBe("failed");
    const db = CatalogDb.open(f.tenantDir);
    try {
      const task = getA2ATaskById(db.db, { taskId, tenantId: "demo-tenant" })!;
      expect(task.error_code).toBe("JOB_QA_BLOCKED");
      const job = db.db
        .prepare("SELECT * FROM asset_jobs WHERE a2a_task_id = ?")
        .get(taskId) as Record<string, unknown>;
      expect(job.status).toBe("quarantined");
      expect(f.adapter.calls).toBe(1);
      expect(db.listAssetVersions(f.asset.id)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("worker reconcile 掃描 planned A2A asset job 可接手（不重複建立 job）", async () => {
    const f = setup();
    const app = makeApp(f, { assetJobAutoSchedule: false });
    const { taskId, recipientProposalId, deps } = await prepareRecipientWaitingApproval(f, app);
    const { res, body } = await applyRecipient(app, recipientProposalId);
    expect(res.status, JSON.stringify(body)).toBe(200);
    reconcileAndListQueuedA2ATasksForWorker(deps);
    expect(await waitForTaskTerminal(f.tenantDir, taskId, 5000)).toBe("completed");
    const db = CatalogDb.open(f.tenantDir);
    try {
      const jobs = db.db
        .prepare("SELECT * FROM asset_jobs WHERE a2a_task_id = ?")
        .all(taskId) as Array<Record<string, unknown>>;
      expect(jobs).toHaveLength(1);
      expect(jobs[0]!.status).toBe("committed");
      expect(f.adapter.calls).toBe(1);
      expect(db.listAssetVersions(f.asset.id).length).toBeGreaterThanOrEqual(2);
    } finally {
      db.close();
    }
  });

  it("A2A waiting_job 後 asset current version 漂移：job needs_reconcile、task stale、零 adapter 呼叫", async () => {
    const f = setup();
    const app = makeApp(f);
    const { taskId, recipientProposalId } = await prepareRecipientWaitingApproval(f, app);
    const applyRes = await app.request(
      proposalUrl("role:art-director", recipientProposalId, "apply"),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
      },
    );
    const driftBytes = Buffer.from("DRIFT-ASSET-BYTES");
    const driftSha = crypto.createHash("sha256").update(driftBytes).digest("hex");
    fs.writeFileSync(path.join(f.tenantDir, "assets", "drift.png"), driftBytes);
    const db0 = CatalogDb.open(f.tenantDir);
    try {
      db0.createAssetVersion({
        assetId: f.asset.id,
        sha256: driftSha,
        filePath: "assets/drift.png",
        mediaType: "image/png",
        operation: "revise_asset",
        width: 512,
        height: 512,
      });
    } finally {
      db0.close();
    }
    const applyBody = await json(applyRes);
    expect(applyRes.status, JSON.stringify(applyBody)).toBe(200);
    expect(await waitForTaskTerminal(f.tenantDir, taskId, 5000)).toBe("stale");
    const db = CatalogDb.open(f.tenantDir);
    try {
      const task = getA2ATaskById(db.db, { taskId, tenantId: "demo-tenant" })!;
      expect(task.error_code).toBe("STALE_ASSET_VERSION");
      const job = db.db
        .prepare("SELECT * FROM asset_jobs WHERE a2a_task_id = ?")
        .get(taskId) as Record<string, unknown>;
      expect(job.status).toBe("needs_reconcile");
      expect(job.reconcile_from_status).toBe("planned");
      expect(job.error_code).toBe("STALE_ASSET_VERSION");
      expect(db.listAssetVersions(f.asset.id)).toHaveLength(2);
      expect(f.adapter.calls).toBe(0);
    } finally {
      db.close();
    }
  });

  it("cost_cap_usd 超過伺服器上限被拒，不核發 proposal", async () => {
    const f = setup();
    const app = makeApp(f, {
      harnessResponder: async () => ({
        reply: "已提出修改",
        usage: { input_tokens: 10, output_tokens: 20, estimated_usd: 0.01 },
        proposal: {
          kind: "revise_asset",
          payload: {
            instructions: "把主視覺調成暖色調",
            width: 512,
            height: 512,
            cost_cap_usd: 5,
          },
        },
      }),
    });
    const chat = await assetsChat(app, f);
    expect(chat.status, JSON.stringify(chat.body)).toBe(200);
    expect(chat.body.proposal).toBeUndefined();
    expect(String(chat.body.reply)).toContain("伺服器上限");
    expect(f.adapter.calls).toBe(0);
  });

  it("A2A task budget.max_cost_usd 夾住 asset proposal cap；超過 task budget fail closed", async () => {
    const f = setup();
    const app = makeApp(f, { dispatchBudgetUsd: 0.01 });
    const { taskId, recipientProposalId } = await prepareRecipientWaitingApproval(f, app);
    const db0 = CatalogDb.open(f.tenantDir);
    try {
      const row = getBotProposalById(db0.db, recipientProposalId)!;
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      expect(payload.cost_cap_usd).toBe(0.01);
      const confirmation = JSON.parse(row.confirmation_json) as {
        afterJson?: Record<string, unknown>;
      };
      expect(confirmation.afterJson?.cost_cap_usd).toBe(0.01);
    } finally {
      db0.close();
    }
    const { res, body } = await applyRecipient(app, recipientProposalId);
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(await waitForTaskTerminal(f.tenantDir, taskId, 5000)).toBe("stale");
    const db = CatalogDb.open(f.tenantDir);
    try {
      const task = getA2ATaskById(db.db, { taskId, tenantId: "demo-tenant" })!;
      expect(task.error_code).toBe("A2A_BUDGET_EXCEEDED");
      const job = db.db
        .prepare("SELECT * FROM asset_jobs WHERE a2a_task_id = ?")
        .get(taskId) as Record<string, unknown>;
      expect(job.status).toBe("needs_reconcile");
      expect(job.reconcile_from_status).toBe("planned");
      expect(job.error_code).toBe("A2A_BUDGET_EXCEEDED");
      expect(f.adapter.calls).toBe(0);
    } finally {
      db.close();
    }
  });

  it("regenerate_asset confirmation preview 顯示實際 generator_spec prompt／尺寸／server adapter", async () => {
    const f = setup();
    const app = makeApp(f, {
      harnessResponder: async () => ({
        reply: "已提出重新生成",
        usage: { input_tokens: 10, output_tokens: 20, estimated_usd: 0.01 },
        proposal: {
          kind: "regenerate_asset",
          payload: {
            generator_spec: { prompt: "北歐暖光重生成", width: 640, height: 640 },
            cost_cap_usd: 0.2,
          },
        },
      }),
    });
    const chat = await assetsChat(app, f);
    expect(chat.status, JSON.stringify(chat.body)).toBe(200);
    expect(chat.body.proposal?.kind).toBe("regenerate_asset");
    const after = chat.body.proposal?.confirmation?.afterJson ?? {};
    expect(after.instructions).toBe("北歐暖光重生成");
    expect(after.width).toBe(640);
    expect(after.height).toBe(640);
    expect(after.adapter_id).toBe("image-test");
    expect(after.cost_cap_usd).toBe(0.2);
    expect(after.model).toBeUndefined();
    expect(f.adapter.calls).toBe(0);
  });

  it("waiting_job TTL sweep：generated job → needs_reconcile、task needs_reconcile、保留 reconcile_from_status", async () => {
    const f = setup();
    const app = makeApp(f, { assetJobAutoSchedule: false });
    const { taskId, recipientProposalId, deps } = await prepareRecipientWaitingApproval(f, app);
    const { res, body } = await applyRecipient(app, recipientProposalId);
    expect(res.status, JSON.stringify(body)).toBe(200);
    const db0 = CatalogDb.open(f.tenantDir);
    let jobId = "";
    try {
      const job = db0.db
        .prepare("SELECT * FROM asset_jobs WHERE a2a_task_id = ?")
        .get(taskId) as Record<string, unknown>;
      jobId = String(job.id);
      db0.db
        .prepare("UPDATE asset_jobs SET status = 'generated', error_code = NULL WHERE id = ?")
        .run(jobId);
      db0.db
        .prepare("UPDATE a2a_tasks SET expires_at = ? WHERE task_id = ? AND tenant_id = ?")
        .run("2000-01-01T00:00:00.000Z", taskId, "demo-tenant");
    } finally {
      db0.close();
    }
    // N3：updated_at 仍在 5 分鐘內 → 先不殺 active job。
    reconcileAndListQueuedA2ATasksForWorker(deps);
    const dbFresh = CatalogDb.open(f.tenantDir);
    try {
      expect(getA2ATaskById(dbFresh.db, { taskId, tenantId: "demo-tenant" })?.status).toBe(
        "waiting_job",
      );
      expect(dbFresh.getAssetJob(jobId)?.status).toBe("generated");
    } finally {
      dbFresh.close();
    }
    const dbOld = CatalogDb.open(f.tenantDir);
    try {
      dbOld.db
        .prepare("UPDATE asset_jobs SET updated_at = ? WHERE id = ?")
        .run("2000-01-01T00:00:00.000Z", jobId);
    } finally {
      dbOld.close();
    }
    reconcileAndListQueuedA2ATasksForWorker(deps);
    const db = CatalogDb.open(f.tenantDir);
    try {
      const task = getA2ATaskById(db.db, { taskId, tenantId: "demo-tenant" })!;
      expect(task.status).toBe("needs_reconcile");
      expect(task.error_code).toBe("A2A_TASK_EXPIRED");
      expect(task.pending_job_id).toBe(jobId);
      const job = db.getAssetJob(jobId)!;
      expect(job.status).toBe("needs_reconcile");
      expect(job.reconcile_from_status).toBe("generated");
      expect(job.error_code).toBe("A2A_TASK_EXPIRED");
      expect(job.fence_token).toBeGreaterThan(0);
      expect(f.adapter.calls).toBe(0);
    } finally {
      db.close();
    }
  });

  it("worker recovery scan 接手 direct（非 A2A）proposal planned job", async () => {
    const f = setup();
    const app = makeApp(f, {
      assetJobAutoSchedule: false,
      harnessResponder: async () => ({
        reply: "已提出資產修改",
        usage: { input_tokens: 10, output_tokens: 20, estimated_usd: 0.01 },
        proposal: {
          kind: "revise_asset",
          payload: { instructions: "把主視覺調成暖色調", width: 512, height: 512 },
        },
      }),
    });
    const chat = await assetsChat(app, f);
    expect(chat.status, JSON.stringify(chat.body)).toBe(200);
    const proposalId = chat.body.proposal.proposalId as string;
    const confirmRes = await app.request(
      proposalUrl("role:art-director", proposalId, "confirm"),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
      },
    );
    expect(confirmRes.status).toBe(200);
    const applyRes = await app.request(proposalUrl("role:art-director", proposalId, "apply"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
    });
    expect(applyRes.status).toBe(200);
    const db0 = CatalogDb.open(f.tenantDir);
    let jobId = "";
    try {
      const job = db0.db
        .prepare("SELECT id FROM asset_jobs WHERE proposal_id = ?")
        .get(proposalId) as { id?: unknown };
      jobId = String(job.id ?? "");
      expect(jobId).toBeTruthy();
    } finally {
      db0.close();
    }
    reconcileAndListQueuedA2ATasksForWorker(workerDeps(f));
    expect(await waitForAssetJobTerminal(f.tenantDir, jobId, 5000)).toBe("committed");
    expect(f.adapter.calls).toBe(1);
  });

  it("reconcile route 可回收 needs_reconcile(from generating) 的 staged paid output", async () => {
    const f = setup();
    const app = makeApp(f, { assetJobAutoSchedule: false });
    const { taskId, recipientProposalId, deps } = await prepareRecipientWaitingApproval(f, app);
    const { res, body } = await applyRecipient(app, recipientProposalId);
    expect(res.status, JSON.stringify(body)).toBe(200);
    const stagedPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const db0 = CatalogDb.open(f.tenantDir);
    let jobId = "";
    try {
      const job = db0.db
        .prepare("SELECT id FROM asset_jobs WHERE a2a_task_id = ?")
        .get(taskId) as Record<string, unknown>;
      jobId = String(job.id);
      const stagingRel = `assets/staging/${jobId}/attempt-paid`;
      const stagingAbs = path.join(f.tenantDir, stagingRel);
      fs.mkdirSync(stagingAbs, { recursive: true });
      fs.writeFileSync(path.join(stagingAbs, "variant_1.png"), stagedPng);
      fs.writeFileSync(path.join(stagingAbs, "junk.tmp"), "not-an-image");
      db0.db
        .prepare(
          `UPDATE asset_jobs
           SET status = 'needs_reconcile', reconcile_from_status = 'generating',
               staging_dir = ?, staging_files_json = '[]', staging_manifest_json = '[]',
               error_code = 'CUTOVER_LOCK_BUSY', updated_at = ?
           WHERE id = ?`,
        )
        .run(stagingRel, "2000-01-01T00:00:00.000Z", jobId);
      db0.db
        .prepare(
          `UPDATE a2a_tasks
           SET status = 'needs_reconcile', error_code = 'CUTOVER_LOCK_BUSY', pending_job_id = ?
           WHERE task_id = ? AND tenant_id = ?`,
        )
        .run(jobId, taskId, "demo-tenant");
    } finally {
      db0.close();
    }
    const recNoForceRes = await app.request(`/api/harness/v2/assets/jobs/${jobId}/reconcile`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant" }),
    });
    const recNoForceBody = await json(recNoForceRes);
    expect(recNoForceRes.status, JSON.stringify(recNoForceBody)).toBe(409);
    expect(recNoForceBody.code).toBe("JOB_MAY_BE_ACTIVE");
    const recRes = await app.request(`/api/harness/v2/assets/jobs/${jobId}/reconcile`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", force: true }),
    });
    const recBody = await json(recRes);
    expect(recRes.status, JSON.stringify(recBody)).toBe(200);
    expect(recBody.job?.status).toBe("generated");
    const db1 = CatalogDb.open(f.tenantDir);
    try {
      const task = getA2ATaskById(db1.db, { taskId, tenantId: "demo-tenant" })!;
      expect(task.status).toBe("waiting_job");
      expect(task.pending_job_id).toBe(jobId);
    } finally {
      db1.close();
    }
    await runAssetProposalJobById(deps, "demo-tenant", jobId);
    expect(await waitForTaskTerminal(f.tenantDir, taskId, 5000)).toBe("completed");
    const db2 = CatalogDb.open(f.tenantDir);
    try {
      const job = db2.getAssetJob(jobId)!;
      expect(job.status).toBe("committed");
      expect(f.adapter.calls).toBe(0);
      const versions = db2.listAssetVersions(f.asset.id);
      expect(versions.length).toBeGreaterThanOrEqual(2);
      expect(
        versions.some((v) => {
          const p = path.join(f.tenantDir, v.file_path);
          return (
            fs.existsSync(p) &&
            fs.readFileSync(p).equals(stagedPng) &&
            v.media_type === "image/png"
          );
        }),
      ).toBe(true);
    } finally {
      db2.close();
    }
  });

  it("reconcile 無 staging 的 needs_reconcile(from generating) → failed/ORPHAN_RECONCILED，不重付費", async () => {
    const f = setup();
    const app = makeApp(f, { assetJobAutoSchedule: false });
    const { taskId, recipientProposalId } = await prepareRecipientWaitingApproval(f, app);
    const { res, body } = await applyRecipient(app, recipientProposalId);
    expect(res.status, JSON.stringify(body)).toBe(200);
    const db0 = CatalogDb.open(f.tenantDir);
    let jobId = "";
    try {
      const job = db0.db
        .prepare("SELECT id FROM asset_jobs WHERE a2a_task_id = ?")
        .get(taskId) as { id?: unknown };
      jobId = String(job.id ?? "");
      db0.db
        .prepare(
          `UPDATE asset_jobs
           SET status = 'needs_reconcile', reconcile_from_status = 'generating',
               staging_dir = ?, staging_files_json = '[]', staging_manifest_json = '[]',
               error_code = 'CUTOVER_LOCK_BUSY', updated_at = ?
           WHERE id = ?`,
        )
        .run(`assets/staging/${jobId}/empty-attempt`, "2000-01-01T00:00:00.000Z", jobId);
      db0.db
        .prepare(
          `UPDATE a2a_tasks SET status = 'needs_reconcile', error_code = 'CUTOVER_LOCK_BUSY',
               pending_job_id = ? WHERE task_id = ? AND tenant_id = ?`,
        )
        .run(jobId, taskId, "demo-tenant");
    } finally {
      db0.close();
    }
    const recRes = await app.request(`/api/harness/v2/assets/jobs/${jobId}/reconcile`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", force: true }),
    });
    const recBody = await json(recRes);
    expect(recRes.status, JSON.stringify(recBody)).toBe(200);
    expect(recBody.job?.status).toBe("failed");
    expect(recBody.job?.error_code).toBe("ORPHAN_RECONCILED");
    expect(recBody.job?.actual_cost_unknown).toBe(true);
    const db = CatalogDb.open(f.tenantDir);
    try {
      const task = getA2ATaskById(db.db, { taskId, tenantId: "demo-tenant" })!;
      expect(task.status).toBe("failed");
      expect(f.adapter.calls).toBe(0);
    } finally {
      db.close();
    }
  });

  it("direct（無 proposal_id）job reconcile 後保持 generated，不被 proposal runner 翻回 needs_reconcile", async () => {
    const f = setup();
    const app = makeApp(f);
    const db0 = CatalogDb.open(f.tenantDir);
    let jobId = "";
    try {
      const job = db0.createAssetJob({
        id: "job-direct-n22",
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        assetId: f.asset.id,
        operation: "revise_asset",
        idempotencyKey: "direct-n22",
        prompt: "direct job",
        width: 512,
        height: 512,
        routeFingerprint: "f".repeat(64),
        profileId: "visual-asset-workspace",
        profileRevision: 1,
      });
      jobId = job.id;
      const stagingRel = `assets/staging/${jobId}/attempt-paid`;
      const stagingAbs = path.join(f.tenantDir, stagingRel);
      fs.mkdirSync(stagingAbs, { recursive: true });
      fs.writeFileSync(
        path.join(stagingAbs, "variant_1.png"),
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          "base64",
        ),
      );
      db0.transitionAssetJob(job.id, ["planned"], "generating", { staging_dir: stagingRel });
      db0.markAssetJobNeedsReconcile(job.id, {
        fromStatuses: ["generating"],
        errorCode: "CUTOVER_LOCK_BUSY",
        errorMessage: "lock busy",
        now: "2026-12-30T00:00:00.000Z",
      });
    } finally {
      db0.close();
    }
    const recRes = await app.request(`/api/harness/v2/assets/jobs/${jobId}/reconcile`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", force: true }),
    });
    const recBody = await json(recRes);
    expect(recRes.status, JSON.stringify(recBody)).toBe(200);
    expect(recBody.job?.status).toBe("generated");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const db1 = CatalogDb.open(f.tenantDir);
    try {
      const job = db1.getAssetJob(jobId)!;
      expect(job.status).toBe("generated");
      expect(job.proposal_id).toBeNull();
      expect(job.error_code).toBeNull();
    } finally {
      db1.close();
    }
  });

  it("N24：無效 proposal_id 的 job reconcile 後保持 generated，不被 proposal runner 翻成 needs_reconcile", async () => {
    const f = setup();
    const app = makeApp(f);
    const db0 = CatalogDb.open(f.tenantDir);
    let jobId = "";
    try {
      const job = db0.createAssetJob({
        id: "job-bogus-proposal-n24",
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        assetId: f.asset.id,
        operation: "revise_asset",
        idempotencyKey: "bogus-proposal-n24",
        proposalId: "prop-missing-n24",
        prompt: "bogus provenance job",
        width: 512,
        height: 512,
        routeFingerprint: "f".repeat(64),
        profileId: "visual-asset-workspace",
        profileRevision: 1,
      });
      jobId = job.id;
      const stagingRel = `assets/staging/${jobId}/attempt-paid`;
      const stagingAbs = path.join(f.tenantDir, stagingRel);
      fs.mkdirSync(stagingAbs, { recursive: true });
      fs.writeFileSync(
        path.join(stagingAbs, "variant_1.png"),
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          "base64",
        ),
      );
      db0.transitionAssetJob(job.id, ["planned"], "generating", { staging_dir: stagingRel });
      db0.markAssetJobNeedsReconcile(job.id, {
        fromStatuses: ["generating"],
        errorCode: "CUTOVER_LOCK_BUSY",
        errorMessage: "lock busy",
        now: "2026-12-30T00:00:00.000Z",
      });
    } finally {
      db0.close();
    }
    const recRes = await app.request(`/api/harness/v2/assets/jobs/${jobId}/reconcile`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", force: true }),
    });
    const recBody = await json(recRes);
    expect(recRes.status, JSON.stringify(recBody)).toBe(200);
    expect(recBody.job?.status).toBe("generated");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const db1 = CatalogDb.open(f.tenantDir);
    try {
      const job = db1.getAssetJob(jobId)!;
      expect(job.status).toBe("generated");
      expect(job.proposal_id).toBe("prop-missing-n24");
      expect(job.error_code).toBeNull();
      expect(f.adapter.calls).toBe(0);
    } finally {
      db1.close();
    }
  });

  it("N27：TRANSIENT_RETRY_EXHAUSTED planned job 不被 worker scan 重踢；operator reconcile 可重啟", async () => {
    const f = setup();
    const app = makeApp(f, { assetJobAutoSchedule: false });
    const { taskId, recipientProposalId, deps } = await prepareRecipientWaitingApproval(f, app);
    const applied = await applyRecipient(app, recipientProposalId);
    expect(applied.res.status, JSON.stringify(applied.body)).toBe(200);
    const db0 = CatalogDb.open(f.tenantDir);
    let jobId = "";
    try {
      const job = db0.db
        .prepare("SELECT id FROM asset_jobs WHERE a2a_task_id = ?")
        .get(taskId) as { id?: unknown };
      jobId = String(job.id ?? "");
      expect(jobId).toBeTruthy();
      db0.updateAssetJob(jobId, {
        error_code: "TRANSIENT_RETRY_EXHAUSTED",
        error_message: "重試次數已用盡",
      });
    } finally {
      db0.close();
    }
    reconcileAndListQueuedA2ATasksForWorker(deps);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const db1 = CatalogDb.open(f.tenantDir);
    try {
      const job = db1.getAssetJob(jobId)!;
      expect(job.status).toBe("planned");
      expect(job.error_code).toBe("TRANSIENT_RETRY_EXHAUSTED");
      expect(getA2ATaskById(db1.db, { taskId, tenantId: "demo-tenant" })?.status).toBe("waiting_job");
      expect(f.adapter.calls).toBe(0);
    } finally {
      db1.close();
    }
    const recoveryApp = makeApp(f, { assetJobAutoSchedule: true });
    const recRes = await recoveryApp.request(`/api/harness/v2/assets/jobs/${jobId}/reconcile`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", force: true }),
    });
    const recBody = await json(recRes);
    expect(recRes.status, JSON.stringify(recBody)).toBe(200);
    expect(await waitForTaskTerminal(f.tenantDir, taskId, 5000)).toBe("completed");
    const db2 = CatalogDb.open(f.tenantDir);
    try {
      const job = db2.getAssetJob(jobId)!;
      expect(job.status).toBe("committed");
      expect(job.error_code).toBeNull();
      expect(f.adapter.calls).toBe(1);
    } finally {
      db2.close();
    }
  });
});
