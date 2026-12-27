/**
 * Phase 2C fresh-review P0/P1 反例回歸（temp tenants / temp registry / mock only；零真實 provider／tenant）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { createUiApp } from "../ui/server";
import { clearPendingProposalsForTests } from "../ui/api/harness-v2-routes";
import {
  BotCutoverError,
  applyBotCutover,
  checkBotCutoverReadiness,
  createBotCutoverBackup,
  cutoffLegacyProposalsForCutover,
  drainBotCutoverInFlightJobs,
  reverseBotCutover,
  verifyBotCutoverBackup,
} from "../core/runtime/bot-cutover";
import {
  assertBotAuthorityStateUsable,
  botCutoverAuditPath,
  botCutoverReversingPath,
  botCutoverStatePath,
  isBotCutoverActive,
  readBotCutoverState,
  isBotCutoverPreparing,
  readBotCutoverPreparing,
  isBotCutoverReversing,
  listLegacyPendingProposals,
  registerLegacyPendingProposal,
  resolveBotAuthorityMode,
  writeBotCutoverReversing,
  type BotCutoverState,
} from "../core/runtime/bot-cutover-state";
import {
  readBotStoreOverrideSha,
  tenantBotOverridePath,
  writeTenantBotStoreModel,
  writeTenantBotStoreModelBatch,
} from "../core/runtime/bot-store-writes";
import { runBotProjectionSeed } from "../core/runtime/bot-projection";
import { loadBotEntry } from "../core/runtime/bot-registry";
import { botIdSafeDir } from "../core/runtime/bot-id";
import { resolveBotModel } from "../core/runtime/bot-model";
import { resolveHeadlessRoleModel, headlessProviderOptions } from "../core/runtime/bot-headless";
import { runAssetGenerationJob, createAssetGenerationJob } from "../core/runtime/asset-version-jobs";
import { CatalogDb, type AssetJobStatus } from "../core/db/catalog-db";
import { saveProviderCredential } from "../core/runtime/credentials-store";
import { loadEffectiveRoleProfile } from "../core/engine/override-resolver";
import { repoRoot } from "./helpers/test-utils";
import {
  CUSTOM_PROVIDER_MODELS,
  json,
  makeTempConfig,
  makeTempRegistryCopy,
  makeTempTenants,
  writeTenantRoleOverride,
} from "./helpers/bot-test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  clearPendingProposalsForTests();
  for (const fn of cleanups.splice(0)) fn();
});

function seedCampaign(tenantsRoot: string, tenant = "demo-tenant", campId = "camp-1"): void {
  const dir = path.join(tenantsRoot, tenant, "campaigns", "nordic-roast", campId);
  fs.mkdirSync(path.join(dir, "drafts"), { recursive: true });
  const state: Record<string, unknown> = {
    schema_version: 1,
    campaign_id: campId,
    tenant_id: tenant,
    brand_id: "nordic-roast",
    mode: "pro",
    pipeline_id: "full-launch",
    created_at: "2026-12-21T00:00:00.000Z",
    updated_at: "2026-12-21T00:00:00.000Z",
    inputs_snapshot: [],
    seed_contracts: [],
    stages: {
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
    },
  };
  fs.writeFileSync(path.join(dir, "campaign_state.json"), JSON.stringify(state, null, 2), "utf8");
}

interface Fixture {
  registryDir: string;
  tenants: ReturnType<typeof makeTempTenants>;
  tenantsRoot: string;
  tenantDir: string;
  configPath: string;
  credentialsPath: string;
}

function setup(): Fixture {
  const registryDir = makeTempRegistryCopy(cleanups);
  const tenants = makeTempTenants(cleanups);
  const tenantsRoot = tenants.tenantsRoot;
  const configPath = makeTempConfig(cleanups, {
    models: CUSTOM_PROVIDER_MODELS,
    assistant_model: { provider: "custom-openai", model: "m-primary", thinking: "off" },
  });
  const credentialsPath = path.join(tenants.tempRoot, "creds.json");
  saveProviderCredential("custom-openai", "sk-placeholder-not-real", credentialsPath);
  writeTenantRoleOverride(tenantsRoot, "demo-tenant", "copywriter", {
    provider: "custom-openai",
    model: "m-chat",
    thinking: "off",
  });
  writeTenantRoleOverride(tenantsRoot, "demo-tenant", "art-director", {
    provider: "custom-openai",
    model: "m-primary",
    thinking: "off",
  });
  const seed = runBotProjectionSeed({ registryDir, tenantsRoot, configPath });
  expect(seed.verified).toBe(true);
  seedCampaign(tenantsRoot);
  return {
    registryDir,
    tenants,
    tenantsRoot,
    tenantDir: path.join(tenantsRoot, "demo-tenant"),
    configPath,
    credentialsPath,
  };
}

function addSecondTenant(f: Fixture): string {
  const secondDir = path.join(f.tenantsRoot, "tenant-b");
  fs.cpSync(f.tenantDir, secondDir, { recursive: true });
  fs.rmSync(path.join(secondDir, "assets"), { recursive: true, force: true });
  const tenantYaml = path.join(secondDir, "tenant.yaml");
  const raw = fs.readFileSync(tenantYaml, "utf8").replace(/tenant_id:\s*\S+/, "tenant_id: tenant-b");
  fs.writeFileSync(tenantYaml, raw, "utf8");
  const seed = runBotProjectionSeed({
    registryDir: f.registryDir,
    tenantsRoot: f.tenantsRoot,
    configPath: f.configPath,
  });
  expect(seed.verified).toBe(true);
  return secondDir;
}

function makeApp(f: Fixture, options: { flag?: boolean; responder?: any } = {}) {
  return createUiApp({
    tenantsRoot: f.tenantsRoot,
    registryDir: f.registryDir,
    configPath: f.configPath,
    credentialsPath: f.credentialsPath,
    providerCenterEnv: {},
    serveSpa: false,
    ...(options.flag !== undefined ? { botRouterEnabled: options.flag } : {}),
    ...(options.responder ? { harnessResponder: options.responder } : {}),
  });
}

function prepareCutover(f: Fixture) {
  return cutoffLegacyProposalsForCutover({ tenantsRoot: f.tenantsRoot, operator: "p2c-hardening-test" });
}

function applyCutover(f: Fixture, options: { drain?: boolean } = {}) {
  prepareCutover(f);
  return applyBotCutover({
    registryDir: f.registryDir,
    tenantsRoot: f.tenantsRoot,
    configPath: f.configPath,
    confirm: true,
    operator: "p2c-hardening-test",
    ...(options.drain ? { drain: true } : {}),
  });
}

async function getContext(app: ReturnType<typeof createUiApp>, query: Record<string, string>) {
  const res = await app.request(`/api/harness/v2/context?${new URLSearchParams(query).toString()}`);
  return { status: res.status, body: await json(res) };
}

async function postChat(app: ReturnType<typeof createUiApp>, body: Record<string, unknown>) {
  const res = await app.request("/api/harness/v2/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await json(res) };
}

async function postApply(app: ReturnType<typeof createUiApp>, body: Record<string, unknown>) {
  const res = await app.request("/api/harness/v2/apply", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await json(res) };
}

async function patchRole(app: ReturnType<typeof createUiApp>, roleRef: string, body: Record<string, unknown>) {
  const res = await app.request(`/api/roles/${encodeURIComponent(roleRef)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await json(res) };
}

async function putBot(app: ReturnType<typeof createUiApp>, botId: string, body: Record<string, unknown>) {
  const res = await app.request(`/api/bots/${encodeURIComponent(botId)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await json(res) };
}

async function putBotModel(app: ReturnType<typeof createUiApp>, botId: string, body: Record<string, unknown>) {
  const res = await app.request(`/api/bots/${encodeURIComponent(botId)}/model`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await json(res) };
}

async function putModelSlots(app: ReturnType<typeof createUiApp>, body: Record<string, unknown>) {
  const res = await app.request("/api/setup/model-slots", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await json(res) };
}

const TEAM_COPY_QUERY: Record<string, string> = {
  tenant: "demo-tenant",
  brand: "nordic-roast",
  page: "/team",
  roleIntent: "copywriter",
  campaignId: "camp-1",
  stageId: "S3_COPY",
  mode: "intel",
};

function createRawJob(
  tenantDir: string,
  opts: {
    key: string;
    status?: AssetJobStatus;
    variantCount?: number;
    routeFingerprint?: string;
    profileId?: string;
    profileRevision?: number;
    withStaging?: boolean;
  },
): string {
  const db = CatalogDb.open(tenantDir);
  try {
    // runAssetGenerationJob 需要有效來源版本：建立（或重用）來源 asset + v1。
    const originalBytes = Buffer.from("p2c-hardening-original");
    const sha = crypto.createHash("sha256").update(originalBytes).digest("hex");
    let assetIdNum = 1;
    let sourceSha = sha;
    const existingAsset = db.db.prepare("SELECT id, sha256 FROM assets ORDER BY id ASC LIMIT 1").get() as
      | { id?: number; sha256?: string }
      | undefined;
    if (existingAsset?.id) {
      assetIdNum = Number(existingAsset.id);
      sourceSha = String(existingAsset.sha256 ?? sha);
    } else {
      fs.mkdirSync(path.join(tenantDir, "assets"), { recursive: true });
      fs.writeFileSync(path.join(tenantDir, "assets", "p2c-original.png"), originalBytes);
      const asset = db.insertAsset({
        sha256: sha,
        tenant_id: "demo-tenant",
        brand_id: "nordic-roast",
        campaign_id: "camp-1",
        brief_id: null,
        file_path: "assets/p2c-original.png",
        media_type: "image/png",
        asset_type: "poster",
        aspect_ratio: "1:1",
        width: 512,
        height: 512,
        generator_adapter: "test",
        render_strategy: "solid_brand",
        status: "approved",
        license_type: "owned",
        commercial_cleared: true,
        vlm_tags_json: "[]",
        lineage_json: "{}",
        created_at: "2026-12-26T00:00:00.000Z",
      });
      assetIdNum = asset.id;
      sourceSha = sha;
    }
    const sourceVersionId = `asset:${assetIdNum}:v1`;
    const job = db.createAssetJob({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-1",
      assetId: assetIdNum,
      sourceVersionId,
      sourceSha256: sourceSha,
      operation: "regenerate_asset",
      idempotencyKey: opts.key,
      prompt: "p2c hardening job",
      width: 512,
      height: 512,
      variantCount: opts.variantCount ?? 1,
      maxGenerations: opts.variantCount ?? 1,
      profileId: opts.profileId ?? "content-collab",
      profileRevision: opts.profileRevision ?? 1,
      routeFingerprint: opts.routeFingerprint ?? "fp-hardening",
      sourceScope: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-1" },
      writeTarget: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-1" },
      adapterName: "mock-adapter",
      adapterOperations: ["text_to_image"],
      costLimitUsd: 1,
      estimatedCostUsd: 0.1,
    });
    const target = opts.status ?? "planned";
    const flow: AssetJobStatus[] = ["planned", "staged", "generating", "generated", "qa"];
    let current: AssetJobStatus = "planned";
    const advanceTo = (next: AssetJobStatus): void => {
      if (next === current) return;
      const from = flow.indexOf(current);
      const to = flow.indexOf(next);
      for (let k = from; k < to; k += 1) db.transitionAssetJob(job.id, [flow[k]!], flow[k + 1]!, {});
      current = next;
    };
    if (flow.includes(target)) advanceTo(target);
    if (opts.withStaging) {
      const stagingRel = path.join("assets", "staging", job.id);
      const absDir = path.join(tenantDir, stagingRel);
      fs.mkdirSync(absDir, { recursive: true });
      fs.writeFileSync(path.join(absDir, "variant_1.png"), Buffer.from("png-bytes"));
      db.updateAssetJob(job.id, {
        staging_dir: stagingRel.split(path.sep).join("/"),
        staging_files: [`${stagingRel.split(path.sep).join("/")}/variant_1.png`],
        staging_manifest: [
          { path: `${stagingRel.split(path.sep).join("/")}/variant_1.png`, mimeType: "image/png", width: 512, height: 512 },
        ],
      });
    }
    return job.id;
  } finally {
    db.close();
  }
}

const ROUTE_BINDING = {
  profileId: "content-collab",
  profileRevision: 1,
  routeFingerprint: "fp-hardening",
  sourceScope: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-1" },
  writeTarget: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-1" },
};

function mockAdapter(onExecute?: (req: any) => Promise<void> | void) {
  const calls: any[] = [];
  return {
    calls,
    adapter: {
      name: "mock-adapter",
      capabilities: { operations: ["text_to_image"] },
      estimateCost: () => 0.1,
      execute: async (req: any) => {
        calls.push(req);
        if (onExecute) await onExecute(req);
        const outPath = path.join(req.outputDir, req.outputFileName);
        fs.mkdirSync(req.outputDir, { recursive: true });
        fs.writeFileSync(outPath, Buffer.from("mock-png-" + calls.length));
        return { outputFiles: [{ path: outPath, mimeType: "image/png", width: 512, height: 512 }], estimatedCostUsd: 0.01, mediaUnits: 1 };
      },
    } as any,
  };
}

function countRows(tenantDir: string, sql: string, ...args: unknown[]): number {
  const db = CatalogDb.open(tenantDir);
  try {
    const row = db.db.prepare(sql).get(...(args as any[])) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  } finally {
    db.close();
  }
}

function jobRow(tenantDir: string, jobId: string): { status: string; reconcile_from_status: string | null; fence_token: number } {
  const db = CatalogDb.open(tenantDir);
  try {
    const row = db.db
      .prepare("SELECT status, reconcile_from_status, fence_token FROM asset_jobs WHERE id = ?")
      .get(jobId) as any;
    return { status: row.status, reconcile_from_status: row.reconcile_from_status ?? null, fence_token: Number(row.fence_token ?? 0) };
  } finally {
    db.close();
  }
}

function runCutoverCli(args: string[], env: Record<string, string | undefined> = {}) {
  const tsxBin = path.join(repoRoot(), "node_modules", ".bin", "tsx");
  const script = path.join(repoRoot(), "scripts", "bot-cutover.ts");
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(tsxBin, [script, ...args], {
      cwd: repoRoot(),
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("P0-1：drain 後不得再呼叫 adapter／QA／commit／扣費", () => {
  it("3-variant 生成中 drain（第一次 adapter 內觸發）→ adapter_calls=1、usage=1、停止後續 variant", async () => {
    const f = setup();
    applyCutover(f);
    const jobId = createRawJob(f.tenantDir, { key: "p0-1-multi", variantCount: 3 });
    const { calls, adapter } = mockAdapter(async () => {
      // 模擬另一個 process 的 drain 在第一次付費呼叫進行中發生
      drainBotCutoverInFlightJobs({ tenantsRoot: f.tenantsRoot });
    });
    const db = CatalogDb.open(f.tenantDir);
    try {
      const run = await runAssetGenerationJob({
        db,
        tenantDir: f.tenantDir,
        jobId,
        adapter,
        routeBinding: ROUTE_BINDING,
        refreshRouteBinding: () => ROUTE_BINDING,
        confirmed: true,
      });
      expect(run.outcome).toBe("needs_reconcile");
      expect(calls.length).toBe(1);
      expect(countRows(f.tenantDir, "SELECT COUNT(*) AS n FROM asset_job_usage WHERE job_id = ?", jobId)).toBe(1);
      const row = jobRow(f.tenantDir, jobId);
      expect(row.status).toBe("needs_reconcile");
      expect(row.reconcile_from_status).toBe("generating");
    } finally {
      db.close();
    }
  });

  it("QA 期間 drain → 不 commit、零 version；QA 只呼叫一次", async () => {
    const f = setup();
    applyCutover(f);
    const jobId = createRawJob(f.tenantDir, { key: "p0-1-qa", status: "generated", withStaging: true });
    let qaCalls = 0;
    const db = CatalogDb.open(f.tenantDir);
    try {
      const run = await runAssetGenerationJob({
        db,
        tenantDir: f.tenantDir,
        jobId,
        adapter: mockAdapter().adapter,
        routeBinding: ROUTE_BINDING,
        refreshRouteBinding: () => ROUTE_BINDING,
        confirmed: true,
        qa: async () => {
          qaCalls += 1;
          drainBotCutoverInFlightJobs({ tenantsRoot: f.tenantsRoot });
          return { verdict: "pass", summary: "ok" };
        },
      });
      expect(run.outcome).toBe("needs_reconcile");
      expect(qaCalls).toBe(1);
      expect(run.versions).toBeUndefined();
      expect(countRows(f.tenantDir, "SELECT COUNT(*) AS n FROM asset_versions WHERE task_id = ?", jobId)).toBe(0);
      expect(jobRow(f.tenantDir, jobId).status).toBe("needs_reconcile");
    } finally {
      db.close();
    }
  });

  it("preparing（cutoff）期間：停止新提案、停寫 bot store／Team／model-slots／orchestrator、停 asset job 建立與執行", async () => {
    const f = setup();
    prepareCutover(f); // preparing marker（含新 epoch）
    const responder = async () => ({
      reply: "準備提案",
      proposal: {
        kind: "update_role_model_binding",
        title: "更新角色模型",
        payload: { provider: "custom-openai", model: "m-exec", thinking: "off" },
      },
    });
    const app = makeApp(f, { flag: false, responder });
    const ctx = await getContext(app, TEAM_COPY_QUERY);
    expect(ctx.status).toBe(200);
    const chat = await postChat(app, {
      scopeVersion: 2,
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/team",
      roleIntent: "copywriter",
      campaignId: "camp-1",
      stageId: "S3_COPY",
      mode: "intel",
      message: "請把角色模型改一下",
      history: [],
      sourceScope: ctx.body.scope,
      contextKey: ctx.body.contextKey,
    });
    expect(chat.status).toBe(409);
    expect(chat.body.code).toBe("LEGACY_CUTOFF");
    expect(chat.body.detail?.authority_mode).toBe("preparing");
    expect(chat.body.proposal).toBeUndefined();
    expect(listLegacyPendingProposals(f.tenantsRoot).count).toBe(0);
    // bot store 寫入 / Team / model-slots / orchestrator 全部 CUTOVER_FROZEN
    const store = await putBot(app, "role:copywriter", {
      tenant: "demo-tenant",
      model_binding: { provider: "custom-openai", model: "m-exec" },
    });
    expect(store.status).toBe(409);
    expect(store.body.code).toBe("CUTOVER_FROZEN");
    const team = await patchRole(app, "copywriter", {
      tenant: "demo-tenant",
      patch: { model_binding: { provider: "custom-openai", model: "m-exec" } },
    });
    expect(team.status).toBe(409);
    expect(team.body.code).toBe("CUTOVER_FROZEN");
    const slots = await putModelSlots(app, {
      assistant_model: { provider: "custom-openai", model: "m-role" },
    });
    expect(slots.status).toBe(409);
    expect(slots.body.code).toBe("CUTOVER_FROZEN");
    const orch = await putBotModel(app, "orchestrator", {
      tenant: "demo-tenant",
      model_binding: { provider: "custom-openai", model: "m-role" },
    });
    expect(orch.status).toBe(409);
    expect(orch.body.code).toBe("CUTOVER_FROZEN");
    // asset job 建立／執行停止
    const db = CatalogDb.open(f.tenantDir);
    try {
      expect(() =>
        createAssetGenerationJob({
          db,
          tenantDir: f.tenantDir,
          assetId: 1,
          operation: "regenerate_asset",
          idempotencyKey: "p0-1-frozen-create",
          routeBinding: ROUTE_BINDING,
          adapter: mockAdapter().adapter,
          prompt: "x",
          width: 512,
          height: 512,
          costLimitUsd: 1,
        }),
      ).toThrowError(/cutover/i);
    } finally {
      db.close();
    }
    const jobId = createRawJob(f.tenantDir, { key: "p0-1-frozen-run", variantCount: 2 });
    const { calls, adapter } = mockAdapter();
    const db2 = CatalogDb.open(f.tenantDir);
    try {
      const run = await runAssetGenerationJob({
        db: db2,
        tenantDir: f.tenantDir,
        jobId,
        adapter,
        routeBinding: ROUTE_BINDING,
        refreshRouteBinding: () => ROUTE_BINDING,
        confirmed: true,
      });
      expect(run.outcome).toBe("needs_reconcile");
      expect(calls.length).toBe(0);
    } finally {
      db2.close();
    }
  });

  it("drain 交易化＋冪等：非終態全部 needs_reconcile（fence+1），終態不變；重跑 0", () => {
    const f = setup();
    const ids: Record<string, string> = {};
    for (const status of ["planned", "staged", "generating", "generated", "qa"] as AssetJobStatus[]) {
      ids[status] = createRawJob(f.tenantDir, { key: `p0-1-tx-${status}`, status });
    }
    cutoffLegacyProposalsForCutover({ tenantsRoot: f.tenantsRoot });
    const first = drainBotCutoverInFlightJobs({ tenantsRoot: f.tenantsRoot });
    expect(first.total).toBe(5);
    for (const status of ["planned", "staged", "generating", "generated", "qa"]) {
      const row = jobRow(f.tenantDir, ids[status]!);
      expect(row.status).toBe("needs_reconcile");
      expect(row.reconcile_from_status).toBe(status);
      expect(row.fence_token).toBeGreaterThanOrEqual(1);
    }
    expect(drainBotCutoverInFlightJobs({ tenantsRoot: f.tenantsRoot }).total).toBe(0);
  });
});

describe("P0-2：readiness fail closed（DB 故障／實際 pending registry／apply 各階段 recheck）", () => {
  it("catalog.db 損壞／鎖定／缺欄 → ASSET_JOB_SCAN_FAILED，且不改 DB bytes", () => {
    const f1 = setup();
    const dbFile1 = path.join(f1.tenantDir, "assets", "catalog.db");
    const beforeBytes = fs.readFileSync(dbFile1);
    const junk = Buffer.from("this is not a sqlite database at all");
    fs.writeFileSync(dbFile1, junk);
    const check1 = checkBotCutoverReadiness({ registryDir: f1.registryDir, tenantsRoot: f1.tenantsRoot, configPath: f1.configPath });
    expect(check1.ok).toBe(false);
    expect(check1.blockers.some((b) => b.code === "ASSET_JOB_SCAN_FAILED")).toBe(true);
    expect(check1.in_flight_jobs).toHaveLength(0);
    expect(fs.readFileSync(dbFile1).equals(junk)).toBe(true);
    void beforeBytes;

    const f2 = setup();
    const dbFile2 = path.join(f2.tenantDir, "assets", "catalog.db");
    const lock = new DatabaseSync(dbFile2);
    try {
      lock.exec("BEGIN EXCLUSIVE");
      const check2 = checkBotCutoverReadiness({ registryDir: f2.registryDir, tenantsRoot: f2.tenantsRoot, configPath: f2.configPath });
      expect(check2.ok).toBe(false);
      expect(check2.blockers.some((b) => b.code === "ASSET_JOB_SCAN_FAILED")).toBe(true);
    } finally {
      try {
        lock.exec("ROLLBACK");
      } catch {
        // ignore
      }
      lock.close();
    }

    const f3 = setup();
    const dbFile3 = path.join(f3.tenantDir, "assets", "catalog.db");
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(dbFile3 + suffix, { force: true });
    const raw = new DatabaseSync(dbFile3);
    try {
      raw.exec("CREATE TABLE asset_jobs (id TEXT PRIMARY KEY)");
    } finally {
      raw.close();
    }
    const check3 = checkBotCutoverReadiness({ registryDir: f3.registryDir, tenantsRoot: f3.tenantsRoot, configPath: f3.configPath });
    expect(check3.ok).toBe(false);
    expect(check3.blockers.some((b) => b.code === "ASSET_JOB_SCAN_FAILED")).toBe(true);
  });

  it("apply 前置檢查通過後：check 後注入 job、backup 後注入 pending、drain 後注入 pending 全部被 recheck 拒絕且零 state", () => {
    // (a) after_precheck 注入新 in-flight job → 拒絕
    const fa = setup();
    prepareCutover(fa);
    let injectedJob: string | null = null;
    expect(() =>
      applyBotCutover({
        registryDir: fa.registryDir,
        tenantsRoot: fa.tenantsRoot,
        configPath: fa.configPath,
        confirm: true,
        fault: (stage) => {
          if (stage === "after_precheck") injectedJob = createRawJob(fa.tenantDir, { key: "p0-2-injected-after-precheck", status: "planned" });
        },
      }),
    ).toThrowError(BotCutoverError);
    expect(injectedJob).not.toBeNull();
    expect(isBotCutoverActive(fa.tenantsRoot)).toBe(false);
    expect(fs.existsSync(botCutoverStatePath(fa.tenantsRoot))).toBe(false);

    // (b) after_backup 注入新 pending registry → 拒絕
    const fb = setup();
    prepareCutover(fb);
    let thrownB: any = null;
    try {
      applyBotCutover({
        registryDir: fb.registryDir,
        tenantsRoot: fb.tenantsRoot,
        configPath: fb.configPath,
        confirm: true,
        fault: (stage) => {
          if (stage === "after_backup") {
            registerLegacyPendingProposal(fb.tenantsRoot, "hpr_injected_after_backup", { kind: "update_s4_copy" });
          }
        },
      });
    } catch (error) {
      thrownB = error;
    }
    expect(thrownB).toBeInstanceOf(BotCutoverError);
    expect(thrownB.code).toBe("CUTOVER_PRECONDITION_FAILED");
    expect(thrownB.blockers.some((b: any) => b.code === "PENDING_LEGACY_PROPOSALS")).toBe(true);
    expect(isBotCutoverActive(fb.tenantsRoot)).toBe(false);
    expect(fs.existsSync(botCutoverStatePath(fb.tenantsRoot))).toBe(false);

    // (c) drain 後注入新 pending → drain recheck 必須拒絕（非只看 in-flight）
    const fc = setup();
    prepareCutover(fc);
    createRawJob(fc.tenantDir, { key: "p0-2-drain-race", status: "qa" });
    let thrownC: any = null;
    try {
      applyBotCutover({
        registryDir: fc.registryDir,
        tenantsRoot: fc.tenantsRoot,
        configPath: fc.configPath,
        confirm: true,
        drain: true,
        fault: (stage) => {
          if (stage === "after_drain") {
            registerLegacyPendingProposal(fc.tenantsRoot, "hpr_injected_after_drain", { kind: "update_s4_copy" });
          }
        },
      });
    } catch (error) {
      thrownC = error;
    }
    expect(thrownC).toBeInstanceOf(BotCutoverError);
    expect(thrownC.code).toBe("CUTOVER_PRECONDITION_FAILED");
    expect(thrownC.blockers.some((b: any) => b.code === "PENDING_LEGACY_PROPOSALS")).toBe(true);
    expect(isBotCutoverActive(fc.tenantsRoot)).toBe(false);
  });

  it("check 的 backup manifest 驗證會真正檢查結果（壞備份 → BACKUP_VERIFY_FAILED）", () => {
    const f = setup();
    prepareCutover(f);
    const backup = createBotCutoverBackup({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
    });
    // 竄改 manifest 後 check 必須阻擋
    const manifestPath = path.join(backup.backup_dir, "manifest.json");
    fs.appendFileSync(manifestPath, " ", "utf8");
    const check = checkBotCutoverReadiness({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
      backupManifestPath: manifestPath,
      expectedBackupManifestSha256: backup.manifest_sha256,
    });
    expect(check.ok).toBe(false);
    expect(check.blockers.some((b) => b.code === "BACKUP_VERIFY_FAILED")).toBe(true);
  });
});

describe("P1-1：cutover state 損壞 → 全鏈路 BOT_CUTOVER_STATE_INVALID（fail closed）", () => {
  it("截斷 JSON／錯 schema → context/chat/apply/bot API/Team/model-slots/headless 全部 fail closed，零 provider", async () => {
    for (const payload of ["{not-json", JSON.stringify({ schema_version: 2, status: "cutover" })]) {
      const f = setup();
      fs.mkdirSync(path.join(f.tenantsRoot, ".bot-cutover"), { recursive: true });
      fs.writeFileSync(botCutoverStatePath(f.tenantsRoot), payload, "utf8");
      expect(resolveBotAuthorityMode(f.tenantsRoot)).toBe("invalid");
      let responderCalls = 0;
      const app = makeApp(f, {
        flag: false,
        responder: async () => {
          responderCalls += 1;
          return { reply: "should not run" };
        },
      });
      const ctx = await getContext(app, TEAM_COPY_QUERY);
      expect(ctx.status).toBe(409);
      expect(ctx.body.code).toBe("BOT_CUTOVER_STATE_INVALID");
      const chat = await postChat(app, {
        scopeVersion: 2,
        tenant: "demo-tenant",
        brand: "nordic-roast",
        page: "/team",
        roleIntent: "copywriter",
        campaignId: "camp-1",
        stageId: "S3_COPY",
        mode: "intel",
        message: "hi",
        history: [],
        sourceScope: ctx.body.scope ?? { scopeKey: "x" },
        contextKey: "x",
      });
      expect(chat.status).toBe(409);
      expect(chat.body.code).toBe("BOT_CUTOVER_STATE_INVALID");
      const apply = await postApply(app, {
        scopeVersion: 2,
        tenant: "demo-tenant",
        page: "/team",
        sourceScope: { scopeKey: "x" },
        proposalId: "hpr_x",
        target: { kind: "assistant_model" },
      });
      expect(apply.status).toBe(409);
      expect(apply.body.code).toBe("BOT_CUTOVER_STATE_INVALID");
      const bots = await app.request("/api/bots?tenant=demo-tenant");
      expect(bots.status).toBe(409);
      expect((await json(bots)).code).toBe("BOT_CUTOVER_STATE_INVALID");
      const team = await patchRole(app, "copywriter", {
        tenant: "demo-tenant",
        patch: { model_binding: { provider: "custom-openai", model: "m-exec" } },
      });
      expect(team.status).toBe(409);
      expect(team.body.code).toBe("BOT_CUTOVER_STATE_INVALID");
      const slots = await putModelSlots(app, {
        assistant_model: { provider: "custom-openai", model: "m-role" },
      });
      expect(slots.status).toBe(409);
      expect(slots.body.code).toBe("BOT_CUTOVER_STATE_INVALID");
      expect(responderCalls).toBe(0);
      // headless resolver fail closed
      expect(() =>
        resolveHeadlessRoleModel({
          tenantId: "demo-tenant",
          roleRef: "copywriter",
          purpose: "execute",
          registryDir: f.registryDir,
          tenantDir: f.tenantDir,
          execution_context: {
            role_overlay_text: "",
            role_profile_record: {},
            compiled_skills: [],
          },
          providerOptions: headlessProviderOptions({}),
        }),
      ).toThrowError(/BOT_CUTOVER_STATE_INVALID|cutover state/);
      // resolver 也不得給出可用模型
      const resolution = resolveBotModel({
        tenant: "demo-tenant",
        botId: "role:copywriter",
        purpose: "execute",
        registryDir: f.registryDir,
        tenantDir: f.tenantDir,
      });
      expect(resolution.available).toBe(false);
      expect(resolution.available === false && resolution.detail_code).toBe("BOT_CUTOVER_STATE_INVALID");
    }
  });

  it(".bot-cutover 目錄是 symlink → 一律視為 invalid fail closed", () => {
    const f = setup();
    const external = path.join(f.tenants.tempRoot, "external-cutover-dir");
    fs.mkdirSync(external, { recursive: true });
    fs.symlinkSync(external, path.join(f.tenantsRoot, ".bot-cutover"), "dir");
    expect(resolveBotAuthorityMode(f.tenantsRoot)).toBe("invalid");
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(true);
  });
});

describe("P1-2：engine-scope base bot 模型寫入（cutover 後）", () => {
  it("engine PATCH 成功寫 base bot store、舊 base role YAML 不變、回應投影 bot store；錯誤 SHA 409", async () => {
    const f = setup();
    applyCutover(f);
    const app = makeApp(f, { flag: false });
    const baseProfilePath = path.join(f.registryDir, "roles", "copywriter", "profile.yaml");
    const baseProfileBefore = fs.readFileSync(baseProfilePath, "utf8");
        const patched = await patchRole(app, "copywriter", {
      scope: "engine",
      confirm_engine_edit: true,
      patch: { model_binding: { provider: "custom-openai", model: "m-exec", thinking: "high" } },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.model_authority.source).toBe("bot_store");
    expect(patched.body.model_authority.scope).toBe("engine");
    expect(patched.body.model_authority.model_binding.model).toBe("m-exec");
    expect(patched.body.role.model_binding.model).toBe("m-exec");
    expect(patched.body.role.model_binding_source).toBe("bot_store");
    // 舊 base role YAML 未被改寫（不雙寫）
    expect(fs.readFileSync(baseProfilePath, "utf8")).toBe(baseProfileBefore);
    // base bot store 收到新模型；tenant 無 override 的角色會讀到 base
    const baseEntry = loadBotEntry({
      registryDir: f.registryDir,
      botId: "role:copywriter",
      baseOnly: true,
      cutoverActive: true,
      ignorePending: true,
    });
    expect(baseEntry && baseEntry.available && baseEntry.bot.config.model_binding?.model).toBe("m-exec");
    // 錯誤 SHA → 409；base 不變
    const baseBotFile = path.join(f.registryDir, "bots", botIdSafeDir("role:copywriter"), "bot.yaml");
    const baseBotBefore = fs.readFileSync(baseBotFile, "utf8");
    const conflict = await patchRole(app, "copywriter", {
      scope: "engine",
      confirm_engine_edit: true,
      expected_sha256: "0".repeat(64),
      patch: { model_binding: { provider: "custom-openai", model: "m-review", thinking: "off" } },
    });
    expect(conflict.status).toBe(409);
    expect(fs.readFileSync(baseBotFile, "utf8")).toBe(baseBotBefore);
  });
});

describe("P1-3：lifecycle 同步、混合未知欄位拒絕、proposal enabled-model、跨 process 樂觀鎖", () => {
  it("Team disabled 與 bot store 同步（不再 200 假成功）；重新啟用同步", async () => {
    const f = setup();
    applyCutover(f);
    const app = makeApp(f, { flag: false });
    const res = await patchRole(app, "copywriter", { tenant: "demo-tenant", patch: { disabled: true } });
    expect(res.status).toBe(200);
    expect(res.body.role.disabled).toBe(true);
    const entry = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId: "role:copywriter" });
    expect(entry && entry.available && entry.bot.config.status).toBe("disabled");
    const resolution = resolveBotModel({
      tenant: "demo-tenant",
      botId: "role:copywriter",
      purpose: "chat",
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
    });
    expect(resolution.available).toBe(false);
    expect(resolution.available === false && resolution.reason_code).toBe("BOT_UNAVAILABLE");
    const reenable = await patchRole(app, "copywriter", { tenant: "demo-tenant", patch: { disabled: false } });
    expect(reenable.status).toBe(200);
    const entry2 = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId: "role:copywriter" });
    expect(entry2 && entry2.available && entry2.bot.config.status).toBe("active");
  });

  it("PUT /api/bots/:botId 混合未知欄位（model_binding + capabilities/status）整體 403，零寫入", async () => {
    const f = setup();
    applyCutover(f);
    const app = makeApp(f, { flag: false });
    const overridePath = tenantBotOverridePath(f.tenantDir, "role:copywriter");
    const beforeRaw = fs.readFileSync(overridePath, "utf8");
    const res = await putBot(app, "role:copywriter", {
      tenant: "demo-tenant",
      model_binding: { provider: "custom-openai", model: "m-exec" },
      capabilities: { tools: [] },
      status: "disabled",
    });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("BOT_NOT_OVERRIDABLE");
    expect(fs.readFileSync(overridePath, "utf8")).toBe(beforeRaw);
    const entry = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId: "role:copywriter" });
    expect(entry && entry.available && entry.bot.config.model_binding?.model).toBe("m-chat");
  });

  it("舊 proposal 執行時模型已被停用 → 409 MODEL_DISABLED，零寫入（bot store／role YAML 不變）", async () => {
    const f = setup();
    applyCutover(f);
    const responder = async () => ({
      reply: "準備角色模型提案",
      proposal: {
        kind: "update_role_model_binding",
        title: "更新角色模型",
        payload: { provider: "custom-openai", model: "m-exec", thinking: "off" },
      },
    });
    const app = makeApp(f, { flag: false, responder });
    const ctx = await getContext(app, TEAM_COPY_QUERY);
    expect(ctx.status).toBe(200);
    const chatPayload = {
      scopeVersion: 2,
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/team",
      roleIntent: "copywriter",
      campaignId: "camp-1",
      stageId: "S3_COPY",
      mode: "intel",
      message: "請把角色模型改一下",
      history: [],
      sourceScope: ctx.body.scope,
      contextKey: ctx.body.contextKey,
    };
    const chat = await postChat(app, chatPayload);
    expect(chat.status).toBe(200);
    expect(chat.body.proposal?.kind).toBe("update_role_model_binding");
    const overridePath = tenantBotOverridePath(f.tenantDir, "role:copywriter");
    const overrideBefore = fs.readFileSync(overridePath, "utf8");
    const roleOverridePath = path.join(f.tenantDir, "overrides", "roles", "copywriter", "profile.override.yaml");
    const roleBefore = fs.readFileSync(roleOverridePath, "utf8");
    // 停用 m-exec（從 provider center 的 custom_models 移除）
    const cfg = fs.readFileSync(f.configPath, "utf8");
    const nextCfg = cfg
      .split("\n")
      .filter((line) => !/^\s*-\s*id:\s*m-exec\s*$/.test(line))
      .join("\n");
    expect(nextCfg).not.toBe(cfg);
    fs.writeFileSync(f.configPath, nextCfg, "utf8");
    const confirmRes = await app.request(
      `/api/bots/${encodeURIComponent("workspace-assistant")}/proposals/${encodeURIComponent(chat.body.proposal.proposalId)}/confirm`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
      },
    );
    expect(confirmRes.status).toBe(200);
    const applied = await postApply(app, {
      ...chatPayload,
      message: undefined,
      proposalId: chat.body.proposal.proposalId,
      target: chat.body.proposal.target,
      operator: "owner-1",
    });
    expect(applied.status).toBe(409);
    expect(applied.body.code).toBe("MODEL_DISABLED");
    expect(fs.readFileSync(overridePath, "utf8")).toBe(overrideBefore);
    expect(fs.readFileSync(roleOverridePath, "utf8")).toBe(roleBefore);
  });

  it("跨 process 樂觀鎖：兩個 process 同 SHA 併發寫入 → 只有一個成功、另一個 conflict；最終值為勝者", async () => {
    const f = setup();
    applyCutover(f);
    const sha = readBotStoreOverrideSha(f.tenantDir, "role:copywriter");
    const tsxBin = path.join(repoRoot(), "node_modules", ".bin", "tsx");
    const worker = path.join(repoRoot(), "tests", "helpers", "bot-store-race-worker.ts");
    const runWorker = (model: string) =>
      new Promise<{ ok: boolean; code?: string | null; model?: string | null }>((resolve) => {
        const child = spawn(
          tsxBin,
          [
            worker,
            JSON.stringify({
              registryDir: f.registryDir,
              tenantDir: f.tenantDir,
              botId: "role:copywriter",
              model,
              expectedSha256: sha,
            }),
          ],
          { cwd: repoRoot(), env: process.env, stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        child.stdout.on("data", (chunk) => {
          stdout += String(chunk);
        });
        child.on("close", () => {
          const lines = stdout
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean);
          let parsed: any = { ok: false };
          for (let i = lines.length - 1; i >= 0; i -= 1) {
            try {
              parsed = JSON.parse(lines[i]!);
              break;
            } catch {
              // ignore
            }
          }
          resolve(parsed);
        });
      });
    const [a, b] = await Promise.all([runWorker("m-exec"), runWorker("m-review")]);
    const results = [a, b];
    const winners = results.filter((r) => r.ok);
    const losers = results.filter((r) => !r.ok);
    expect(winners.length).toBe(1);
    expect(losers.length).toBe(1);
    expect(losers[0]!.code).toBe("BOT_OPTIMISTIC_LOCK_CONFLICT");
    const finalEntry = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId: "role:copywriter" });
    const finalModel = finalEntry && finalEntry.available ? finalEntry.bot.config.model_binding?.model : null;
    expect(finalModel).toBe(winners[0]!.model);
  }, 40000);
});

describe("P1-4：model-slots 多 tenant 原子寫入＋樂觀鎖；reversing 全域停寫", () => {
  it("第 N 個 tenant 失敗 → 前 N-1 個完全不變；non-assistant slot 失敗／bot 失敗都 rollback config；expected_bot_shas 生效", async () => {
    const f = setup();
    const secondDir = addSecondTenant(f);
    applyCutover(f);
    const app = makeApp(f, { flag: false });
    const demoWs = tenantBotOverridePath(f.tenantDir, "workspace-assistant");
    const secondWs = tenantBotOverridePath(secondDir, "workspace-assistant");
    const demoBefore = fs.readFileSync(demoWs, "utf8");
    const secondBefore = fs.readFileSync(secondWs, "utf8");
    // 讓 tenant-b 的 workspace-assistant override 壞掉 → 整個 batch 必須零部分成功
    fs.writeFileSync(secondWs, "- not-an-object\n", "utf8");
    const fail = await putModelSlots(app, {
      assistant_model: { provider: "custom-openai", model: "m-role" },
    });
    expect(fail.status).toBeGreaterThanOrEqual(400);
    expect(["INVALID_BOT_OVERRIDE", "BOT_STORE_WRITE_FAILED"].includes(fail.body.code)).toBe(true);
    expect(fs.readFileSync(demoWs, "utf8")).toBe(demoBefore);
    expect(fs.readFileSync(secondWs, "utf8")).toBe("- not-an-object\n");
    fs.writeFileSync(secondWs, secondBefore, "utf8");
    // expected_bot_shas：tenant-b 錯誤 SHA → 409，全部不變
    const shaDemo = readBotStoreOverrideSha(f.tenantDir, "workspace-assistant");
    const shaSecond = readBotStoreOverrideSha(secondDir, "workspace-assistant");
    const conflict = await putModelSlots(app, {
      assistant_model: { provider: "custom-openai", model: "m-role" },
      expected_bot_shas: { "demo-tenant": shaDemo, "tenant-b": "0".repeat(64) },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("BOT_OPTIMISTIC_LOCK_CONFLICT");
    expect(readBotStoreOverrideSha(f.tenantDir, "workspace-assistant")).toBe(shaDemo);
    expect(readBotStoreOverrideSha(secondDir, "workspace-assistant")).toBe(shaSecond);
    // 正確 SHA → 全部成功
    const ok = await putModelSlots(app, {
      assistant_model: { provider: "custom-openai", model: "m-role" },
      expected_bot_shas: { "demo-tenant": shaDemo, "tenant-b": shaSecond },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.authority).toBe("bot_store");
    expect(ok.body.legacy_readonly_snapshot).toBe(true);
    expect(ok.body.bots).toHaveLength(2);
    for (const tenant of ["demo-tenant", "tenant-b"]) {
      const entry = loadBotEntry({
        registryDir: f.registryDir,
        tenantDir: path.join(f.tenantsRoot, tenant),
        botId: "workspace-assistant",
      });
      expect(entry && entry.available && entry.bot.config.model_binding?.model).toBe("m-role");
    }
    // bot batch 失敗時：先寫的 non-assistant slots 必須 rollback（config 回到原 bytes）
    const configBefore = fs.readFileSync(f.configPath, "utf8");
    fs.writeFileSync(secondWs, "- not-an-object\n", "utf8");
    const partial = await putModelSlots(app, {
      assistant_model: { provider: "custom-openai", model: "m-stage" },
      llm_slots: { "reasoning-high": { provider: "custom-openai", model: "m-role" } },
    });
    expect(partial.status).toBeGreaterThanOrEqual(400);
    expect(fs.readFileSync(f.configPath, "utf8")).toBe(configBefore);
    const demoEntry = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId: "workspace-assistant" });
    expect(demoEntry && demoEntry.available && demoEntry.bot.config.model_binding?.model).toBe("m-role");
    // 非 assistant slot 先失敗（config 無法解析 → updateModelSlots throw）→ 尚未寫任何 bot store
    fs.writeFileSync(secondWs, secondBefore, "utf8");
    const configGood = fs.readFileSync(f.configPath, "utf8");
    const demoBeforeSlotFail = fs.readFileSync(demoWs, "utf8");
    fs.writeFileSync(f.configPath, "providers: [unclosed\n", "utf8");
    const slotFail = await putModelSlots(app, {
      assistant_model: { provider: "custom-openai", model: "m-stage" },
      llm_slots: { "reasoning-high": { provider: "custom-openai", model: "m-role" } },
    });
    expect(slotFail.status).toBeGreaterThanOrEqual(400);
    expect(fs.readFileSync(demoWs, "utf8")).toBe(demoBeforeSlotFail);
    fs.writeFileSync(f.configPath, configGood, "utf8");
  });

  it("reversing 停寫涵蓋 bot store／base（engine PATCH）／orchestrator／model-slots／asset job 執行", async () => {
    const f = setup();
    applyCutover(f);
    writeBotCutoverReversing(f.tenantsRoot, { cutover_id: "manual-reversing" });
    try {
      const app = makeApp(f, { flag: false });
      const teamEngine = await patchRole(app, "copywriter", {
        scope: "engine",
        confirm_engine_edit: true,
        patch: { model_binding: { provider: "custom-openai", model: "m-exec" } },
      });
      expect(teamEngine.status).toBe(409);
      expect(teamEngine.body.code).toBe("CUTOVER_FROZEN");
      const orch = await putBotModel(app, "orchestrator", {
        tenant: "demo-tenant",
        model_binding: { provider: "custom-openai", model: "m-role" },
      });
      expect(orch.status).toBe(409);
      expect(orch.body.code).toBe("CUTOVER_FROZEN");
      const slots = await putModelSlots(app, {
        assistant_model: { provider: "custom-openai", model: "m-role" },
      });
      expect(slots.status).toBe(409);
      expect(slots.body.code).toBe("CUTOVER_FROZEN");
      const bot = await putBot(app, "role:copywriter", {
        tenant: "demo-tenant",
        model_binding: { provider: "custom-openai", model: "m-exec" },
      });
      expect(bot.status).toBe(409);
      expect(bot.body.code).toBe("CUTOVER_FROZEN");
      const jobId = createRawJob(f.tenantDir, { key: "p1-4-reversing-job", variantCount: 2 });
      const { calls, adapter } = mockAdapter();
      const db = CatalogDb.open(f.tenantDir);
      try {
        const run = await runAssetGenerationJob({
          db,
          tenantDir: f.tenantDir,
          jobId,
          adapter,
          routeBinding: ROUTE_BINDING,
          refreshRouteBinding: () => ROUTE_BINDING,
          confirmed: true,
        });
        expect(run.outcome).toBe("needs_reconcile");
        expect(calls.length).toBe(0);
      } finally {
        db.close();
      }
      // proposal apply 在 reversing 期間也必須停寫（CUTOVER_FROZEN）
      const ctx = await getContext(app, TEAM_COPY_QUERY);
      expect(ctx.status).toBe(200);
      const applyFrozen = await postApply(app, {
        scopeVersion: 2,
        tenant: "demo-tenant",
        brand: "nordic-roast",
        page: "/team",
        roleIntent: "copywriter",
        campaignId: "camp-1",
        stageId: "S3_COPY",
        mode: "intel",
        sourceScope: ctx.body.scope,
        contextKey: ctx.body.contextKey,
        proposalId: "hpr_any",
        target: { kind: "assistant_model" },
      });
      expect(applyFrozen.status).toBe(409);
      expect(applyFrozen.body.code).toBe("CUTOVER_FROZEN");
    } finally {
      fs.rmSync(botCutoverReversingPath(f.tenantsRoot), { force: true });
    }
  });
});

describe("P1-5：reverse divergence／新 custom role／新 tenant／audit 失敗／restore 故障 rollback", () => {
  it("cutover 後新建 custom role：預設 REVERSE_DIVERGED；discard 才遷移回 role profile＋seed 成功且可用", async () => {
    const f = setup();
    applyCutover(f);
    const app = makeApp(f, { flag: false });
    const created = await app.request("/api/roles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        slug: "custom-after-cutover",
        display_name: "Cutover 自訂角色",
        schema: "copy_bundle.schema.json",
        model_binding: { provider: "custom-openai", model: "m-custom", thinking: "off" },
      }),
    });
    expect(created.status).toBe(200);
    let diverged: any = null;
    try {
      reverseBotCutover({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        configPath: f.configPath,
        confirm: true,
      });
    } catch (error) {
      diverged = error;
    }
    expect(diverged).toBeInstanceOf(BotCutoverError);
    expect(diverged.code).toBe("REVERSE_DIVERGED");
    expect(diverged.detail.new_files.some((rel: string) => rel.endsWith("custom-after-cutover/profile.yaml"))).toBe(true);
    expect(diverged.detail.new_files.some((rel: string) => rel.includes("overrides/bots/") && rel.endsWith("bot.override.yaml"))).toBe(true);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(true);
    const reversed = reverseBotCutover({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
      confirm: true,
      discardCutoverChanges: true,
    });
    expect(reversed.removed_state).toBe(true);
    expect(reversed.post_reverse_seed?.verified).toBe(true);
    expect(reversed.divergence.migrated_new_custom_roles).toContain("role:custom-after-cutover");
    // 遷移後 role profile 有 model_binding；pre-cutover bot loader 可用
    const profile = parseYaml(
      fs.readFileSync(path.join(f.tenantDir, "overrides", "roles", "custom-after-cutover", "profile.yaml"), "utf8"),
    ) as Record<string, any>;
    expect(profile.model_binding?.model).toBe("m-custom");
    const effective = loadEffectiveRoleProfile(f.registryDir, "custom-after-cutover", f.tenantDir);
    expect((effective.profile as any).model_binding?.model).toBe("m-custom");
    const entry = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId: "role:custom-after-cutover" });
    expect(entry && entry.available && entry.bot.config.model_binding?.model).toBe("m-custom");
    // 重跑 seed 可對齊（不再 PROVISIONING_INCOMPLETE）
    const reseed = runBotProjectionSeed({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath });
    expect(reseed.verified).toBe(true);
  });

  it("cutover 後新增 tenant → 預設 REVERSE_DIVERGED（new_tenants）；discard 後 seed 成功、新 tenant 可用", () => {
    const f = setup();
    applyCutover(f);
    const newTenantDir = path.join(f.tenantsRoot, "tenant-c");
    fs.mkdirSync(newTenantDir, { recursive: true });
    const tenantYaml = fs
      .readFileSync(path.join(f.tenantDir, "tenant.yaml"), "utf8")
      .replace(/tenant_id:\s*\S+/, "tenant_id: tenant-c");
    fs.writeFileSync(path.join(newTenantDir, "tenant.yaml"), tenantYaml, "utf8");
    let diverged: any = null;
    try {
      reverseBotCutover({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath, confirm: true });
    } catch (error) {
      diverged = error;
    }
    expect(diverged).toBeInstanceOf(BotCutoverError);
    expect(diverged.code).toBe("REVERSE_DIVERGED");
    expect(diverged.detail.new_tenants).toContain("tenant-c");
    const reversed = reverseBotCutover({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
      confirm: true,
      discardCutoverChanges: true,
    });
    expect(reversed.post_reverse_seed?.verified).toBe(true);
    const entry = loadBotEntry({
      registryDir: f.registryDir,
      tenantDir: newTenantDir,
      botId: "workspace-assistant",
    });
    expect(entry && entry.available && entry.bot.config.model_binding?.model).toBe("m-primary");
  });

  it("cutover 後 role 非模型欄位修改 → 預設 REVERSE_DIVERGED；discard 還原備份", async () => {
    const f = setup();
    applyCutover(f);
    const app = makeApp(f, { flag: false });
    const patched = await patchRole(app, "copywriter", {
      tenant: "demo-tenant",
      patch: { description: "changed after cutover" },
    });
    expect(patched.status).toBe(200);
    const roleOverridePath = path.join(f.tenantDir, "overrides", "roles", "copywriter", "profile.override.yaml");
    const changedYaml = fs.readFileSync(roleOverridePath, "utf8");
    expect(changedYaml).toContain("changed after cutover");
    let diverged: any = null;
    try {
      reverseBotCutover({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath, confirm: true });
    } catch (error) {
      diverged = error;
    }
    expect(diverged).toBeInstanceOf(BotCutoverError);
    expect(diverged.code).toBe("REVERSE_DIVERGED");
    expect(
      diverged.detail.changed.some((rel: string) => rel.endsWith("overrides/roles/copywriter/profile.override.yaml")),
    ).toBe(true);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(true);
    const reversed = reverseBotCutover({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
      confirm: true,
      discardCutoverChanges: true,
    });
    expect(reversed.removed_state).toBe(true);
    expect(reversed.post_reverse_seed?.verified).toBe(true);
    expect(fs.readFileSync(roleOverridePath, "utf8")).not.toContain("changed after cutover");
  });

  it("reverse 稽核失敗 → CUTOVER_AUDIT_FAILED、state 保留（不得 state 已移除才發現）", () => {
    const f = setup();
    applyCutover(f);
    const auditPath = botCutoverAuditPath(f.tenantsRoot);
    fs.rmSync(auditPath, { force: true });
    fs.mkdirSync(auditPath, { recursive: true });
    let thrown: any = null;
    try {
      reverseBotCutover({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath, confirm: true });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(BotCutoverError);
    expect(thrown.code).toBe("CUTOVER_AUDIT_FAILED");
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(true);
    expect(fs.existsSync(botCutoverStatePath(f.tenantsRoot))).toBe(true);
  });

  it("restore 中途故障 → rollback 回還原前（零部分覆蓋），解除停寫；重試成功", () => {
    const f = setup();
    applyCutover(f);
    writeTenantBotStoreModel({
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      botId: "role:copywriter",
      patch: { model_binding: { provider: "custom-openai", model: "m-exec", thinking: "off" } },
    });
    const botOverridePath = tenantBotOverridePath(f.tenantDir, "role:copywriter");
    const botBefore = fs.readFileSync(botOverridePath, "utf8");
    const roleOverridePath = path.join(f.tenantDir, "overrides", "roles", "copywriter", "profile.override.yaml");
    const roleBefore = fs.readFileSync(roleOverridePath, "utf8");
    let calls = 0;
    let thrown: any = null;
    try {
      reverseBotCutover({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        configPath: f.configPath,
        confirm: true,
        discardCutoverChanges: true,
        fault: (stage) => {
          if (stage === "after_write") {
            calls += 1;
            if (calls === 2) throw new Error("injected restore fault");
          }
        },
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(BotCutoverError);
    expect(thrown.code).toBe("REVERSE_FAILED");
    // 已 rollback：所有檔案回到還原前
    expect(fs.readFileSync(botOverridePath, "utf8")).toBe(botBefore);
    expect(fs.readFileSync(roleOverridePath, "utf8")).toBe(roleBefore);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(true);
    expect(isBotCutoverReversing(f.tenantsRoot)).toBe(false);
    // 重試成功（仍可 discard）
    const retry = reverseBotCutover({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
      confirm: true,
      discardCutoverChanges: true,
    });
    expect(retry.removed_state).toBe(true);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(false);
  });
});

describe("P1-6：backup/restore 路徑、symlink、atomic、manifest 嚴格驗證", () => {
  it("authority 含 symlink（檔案／目錄）→ BACKUP_SYMLINK_NOT_ALLOWED，零 partial backup", () => {
    const f = setup();
    const outside = path.join(f.tenants.tempRoot, "outside-secret.yaml");
    fs.writeFileSync(outside, "model_binding: {provider: x, model: y}\n", "utf8");
    fs.symlinkSync(outside, path.join(f.tenantDir, "overrides", "roles", "copywriter", "linked.yaml"));
    let err: any = null;
    try {
      createBotCutoverBackup({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath });
    } catch (error) {
      err = error;
    }
    expect(err).toBeInstanceOf(BotCutoverError);
    expect(err.code).toBe("BACKUP_SYMLINK_NOT_ALLOWED");
    expect(fs.existsSync(path.join(f.tenantsRoot, ".bot-cutover", "backups"))).toBe(false);

    const f2 = setup();
    const outsideDir = path.join(f2.tenants.tempRoot, "outside-bot-dir");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "bot.override.yaml"), "model_binding: {provider: x, model: y}\n", "utf8");
    fs.symlinkSync(outsideDir, path.join(f2.tenantDir, "overrides", "bots", "linked-bot"));
    expect(() =>
      createBotCutoverBackup({ registryDir: f2.registryDir, tenantsRoot: f2.tenantsRoot, configPath: f2.configPath }),
    ).toThrowError(/symlink/);
  });

  it("config 無法解析 → BACKUP_CONFIG_INVALID；寫入中途故障 → 清理 partial backup；cutover_id grammar 拒絕", () => {
    const f = setup();
    fs.writeFileSync(f.configPath, "providers: [unclosed\n", "utf8");
    let err: any = null;
    try {
      createBotCutoverBackup({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath });
    } catch (error) {
      err = error;
    }
    expect(err).toBeInstanceOf(BotCutoverError);
    expect(err.code).toBe("BACKUP_CONFIG_INVALID");
    const backupsRoot = path.join(f.tenantsRoot, ".bot-cutover", "backups");
    expect(!fs.existsSync(backupsRoot) || fs.readdirSync(backupsRoot).length === 0).toBe(true);

    const f2 = setup();
    let thrown: any = null;
    try {
      createBotCutoverBackup({
        registryDir: f2.registryDir,
        tenantsRoot: f2.tenantsRoot,
        configPath: f2.configPath,
        cutoverId: "good-id",
        fault: (stage) => {
          if (stage === "after_files") throw new Error("injected backup fault");
        },
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(BotCutoverError);
    expect(thrown.code).toBe("BACKUP_WRITE_FAILED");
    const backupsRoot2 = path.join(f2.tenantsRoot, ".bot-cutover", "backups");
    expect(fs.existsSync(backupsRoot2) ? fs.readdirSync(backupsRoot2) : []).toEqual([]);

    const f3 = setup();
    let grammarErr: any = null;
    try {
      createBotCutoverBackup({
        registryDir: f3.registryDir,
        tenantsRoot: f3.tenantsRoot,
        configPath: f3.configPath,
        cutoverId: "../evil",
      });
    } catch (error) {
      grammarErr = error;
    }
    expect(grammarErr).toBeInstanceOf(BotCutoverError);
    expect(grammarErr.code).toBe("INVALID_CUTOVER_ID");
  });

  it("manifest 嚴格驗證：未知欄位、../ 逃逸、絕對路徑、缺檔、篡改 sha 全部拒絕", () => {
    const f = setup();
    const backup = createBotCutoverBackup({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
      cutoverId: "manifest-check",
    });
    const manifestPath = path.join(backup.backup_dir, "manifest.json");
    const originalRaw = fs.readFileSync(manifestPath, "utf8");
    const original = JSON.parse(originalRaw);
    const writeManifest = (obj: unknown) => fs.writeFileSync(manifestPath, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
    const expectReject = () => {
      expect(() => verifyBotCutoverBackup(backup.backup_dir)).toThrowError(BotCutoverError);
    };
    // extra key
    writeManifest({ ...original, extra: true });
    expectReject();
    // ../ escape
    const escaped = JSON.parse(originalRaw);
    escaped.files[0].rel = "../evil";
    writeManifest(escaped);
    expectReject();
    // absolute rel
    const absolute = JSON.parse(originalRaw);
    absolute.files[0].rel = "/etc/passwd";
    writeManifest(absolute);
    expectReject();
    // unknown file kind
    const badKind = JSON.parse(originalRaw);
    badKind.files[0].kind = "something_else";
    writeManifest(badKind);
    expectReject();
    // 還原合法 manifest；刪檔 → 拒絕
    writeManifest(original);
    expect(verifyBotCutoverBackup(backup.backup_dir).files.length).toBe(original.files.length);
    const firstRel = original.files[0].rel as string;
    const firstFile = path.join(backup.backup_dir, "files", firstRel);
    const saved = fs.readFileSync(firstFile);
    fs.rmSync(firstFile, { force: true });
    expectReject();
    fs.writeFileSync(firstFile, saved);
    // 篡改檔案內容 → sha 不符拒絕
    fs.appendFileSync(firstFile, "tampered");
    expectReject();
    fs.writeFileSync(firstFile, saved);
    expect(verifyBotCutoverBackup(backup.backup_dir, backup.manifest_sha256).files.length).toBe(original.files.length);
  });

  it("restore 目的地是 symlink → REVERSE_PATH_UNSAFE，零覆寫（outside 檔不變）", () => {
    const f = setup();
    applyCutover(f);
    const roleOverridePath = path.join(f.tenantDir, "overrides", "roles", "copywriter", "profile.override.yaml");
    const outside = path.join(f.tenants.tempRoot, "outside-role-target.yaml");
    fs.writeFileSync(outside, "# outside must not change\n", "utf8");
    fs.rmSync(roleOverridePath, { force: true });
    fs.symlinkSync(outside, roleOverridePath);
    let thrown: any = null;
    try {
      reverseBotCutover({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        configPath: f.configPath,
        confirm: true,
        discardCutoverChanges: true,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(BotCutoverError);
    expect(thrown.code).toBe("REVERSE_PATH_UNSAFE");
    expect(fs.readFileSync(outside, "utf8")).toBe("# outside must not change\n");
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(true);
    expect(isBotCutoverReversing(f.tenantsRoot)).toBe(false);
  });
});

describe("Phase 2C CLI：temp 完整 cutoff → drain → apply → reverse 流程（安全旗標）", () => {
  it("CLI 真正執行於 temp：cutoff/drain/apply/status/reverse 全流程成功", async () => {
    const f = setup();
    const base = ["--tenants-root", f.tenantsRoot, "--registry-dir", f.registryDir, "--config", f.configPath];
    const env = { MANGO_BOT_CUTOVER_CONFIRM: "1" };
    const cutoff = await runCutoverCli(["cutoff", ...base, "--confirm-cutover", "--operator", "cli-test"], env);
    expect(cutoff.code).toBe(0);
    expect(JSON.parse(cutoff.stdout).ok).toBe(true);
    const drain = await runCutoverCli(["drain", ...base, "--confirm-cutover"], env);
    expect(drain.code).toBe(0);
    expect(JSON.parse(drain.stdout).total).toBe(0);
    const apply = await runCutoverCli(["apply", ...base, "--confirm-cutover"], env);
    expect(apply.code).toBe(0);
    const applyJson = JSON.parse(apply.stdout);
    expect(applyJson.ok).toBe(true);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(true);
    const status = await runCutoverCli(["status", ...base], { MANGO_BOT_CUTOVER_CONFIRM: undefined });
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout).mode).toBe("cutover");
    const refusedReverse = await runCutoverCli(["reverse", ...base, "--confirm-reverse"], {
      MANGO_BOT_CUTOVER_CONFIRM: undefined,
    });
    expect(refusedReverse.code).toBe(2);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(true);
    const reverse = await runCutoverCli(["reverse", ...base, "--confirm-reverse", "--operator", "cli-test"], env);
    expect(reverse.code).toBe(0);
    const reverseJson = JSON.parse(reverse.stdout);
    expect(reverseJson.ok).toBe(true);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(false);
    const statusAfter = await runCutoverCli(["status", ...base], { MANGO_BOT_CUTOVER_CONFIRM: undefined });
    expect(JSON.parse(statusAfter.stdout).mode).toBe("pre-cutover");
  }, 60000);
});

describe("Phase 2C v2 fresh-review 反例回歸（跨 process 序列化／I/O fail closed／reverse 全補償／model-slots 補償）", () => {
  it("P0-1 v2：兩個真正 CLI process 同時 apply → deployment lock 序列化；只有一個成功、一份備份、一筆 cutover_applied audit", async () => {
    const f = setup();
    prepareCutover(f);
    const args = [
      "apply",
      "--tenants-root",
      f.tenantsRoot,
      "--registry-dir",
      f.registryDir,
      "--config",
      f.configPath,
      "--confirm-cutover",
    ];
    const env = { MANGO_BOT_CUTOVER_CONFIRM: "1" };
    const [a, b] = await Promise.all([runCutoverCli(args, env), runCutoverCli(args, env)]);
    const winners = [a, b].filter((r) => r.code === 0);
    const losers = [a, b].filter((r) => r.code !== 0);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    const loser = losers[0]!;
    expect(loser.code).toBe(1);
    expect(`${loser.stdout}\n${loser.stderr}`).toMatch(/CUTOVER_ALREADY_ACTIVE|CUTOVER_LOCK_BUSY/);
    const state = readBotCutoverState(f.tenantsRoot);
    expect(state.active).toBe(true);
    expect(state.valid).toBe(true);
    expect(state.state?.status).toBe("cutover");
    const winnerMatch = winners[0]!.stdout.match(/"cutover_id"\s*:\s*"([^"]+)"/);
    expect(winnerMatch?.[1]).toBe(state.state?.cutover_id);
    const backupsRoot = path.join(f.tenantsRoot, ".bot-cutover", "backups");
    const backups = fs.readdirSync(backupsRoot).filter((name) => !name.startsWith("."));
    expect(backups).toHaveLength(1);
    const events = fs
      .readFileSync(botCutoverAuditPath(f.tenantsRoot), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event?: string; cutover_id?: string });
    const appliedEvents = events.filter((event) => event.event === "cutover_applied");
    expect(appliedEvents).toHaveLength(1);
    expect(appliedEvents[0]!.cutover_id).toBe(state.state?.cutover_id);
    // 第二次（序列化後）也不會產生第二份備份／第二筆 audit／第二個 cutover state
  }, 60000);

  it("P1-1 v2：cutover 後 state 檔案／.bot-cutover 目錄權限錯誤 → invalid fail closed（不回頭讀舊權威）", async () => {
    const f = setup();
    applyCutover(f);
    const stateFile = botCutoverStatePath(f.tenantsRoot);
    const dir = path.dirname(stateFile);
    const app = makeApp(f, { flag: false });
    fs.chmodSync(stateFile, 0o000);
    try {
      const read = readBotCutoverState(f.tenantsRoot);
      expect(read.active).toBe(true);
      expect(read.valid).toBe(false);
      expect(resolveBotAuthorityMode(f.tenantsRoot)).toBe("invalid");
      let usableErr: any = null;
      try {
        assertBotAuthorityStateUsable(f.tenantsRoot);
      } catch (error) {
        usableErr = error;
      }
      expect(usableErr?.code).toBe("BOT_CUTOVER_STATE_INVALID");
      const ctx = await getContext(app, TEAM_COPY_QUERY);
      expect(ctx.status).toBe(409);
      expect(ctx.body.code).toBe("BOT_CUTOVER_STATE_INVALID");
      const botPut = await putBotModel(app, "workspace-assistant", {
        tenant: "demo-tenant",
        model_binding: { provider: "custom-openai", model: "m-role" },
      });
      expect(botPut.status).toBe(409);
      expect(botPut.body.code).toBe("BOT_CUTOVER_STATE_INVALID");
      const slots = await putModelSlots(app, {
        assistant_model: { provider: "custom-openai", model: "m-role" },
      });
      expect(slots.status).toBe(409);
      expect(slots.body.code).toBe("BOT_CUTOVER_STATE_INVALID");
    } finally {
      fs.chmodSync(stateFile, 0o600);
    }
    // 目錄不可讀（lstat 無法判斷 state 存在）也不得 fail-open 回 pre_cutover
    fs.chmodSync(dir, 0o000);
    try {
      const read = readBotCutoverState(f.tenantsRoot);
      expect(read.active).toBe(true);
      expect(read.valid).toBe(false);
      expect(resolveBotAuthorityMode(f.tenantsRoot)).toBe("invalid");
      const ctx = await getContext(app, TEAM_COPY_QUERY);
      expect(ctx.status).toBe(409);
      expect(ctx.body.code).toBe("BOT_CUTOVER_STATE_INVALID");
      let drainErr: any = null;
      try {
        drainBotCutoverInFlightJobs({ tenantsRoot: f.tenantsRoot });
      } catch (error) {
        drainErr = error;
      }
      expect(drainErr?.code).toBe("BOT_CUTOVER_STATE_INVALID");
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    const restored = readBotCutoverState(f.tenantsRoot);
    expect(restored.valid).toBe(true);
    expect(restored.state?.status).toBe("cutover");
  });

  it("drain 直接 API 在 pre-cutover（無 preparing／無 state）→ CUTOVER_PREPARING_REQUIRED；cutover 有效時允許冪等", () => {
    const f = setup();
    let err: any = null;
    try {
      drainBotCutoverInFlightJobs({ tenantsRoot: f.tenantsRoot });
    } catch (error) {
      err = error;
    }
    expect(err).toBeInstanceOf(BotCutoverError);
    expect(err.code).toBe("CUTOVER_PREPARING_REQUIRED");
    expect(fs.existsSync(path.join(f.tenantsRoot, ".bot-cutover"))).toBe(false);
    applyCutover(f);
    expect(drainBotCutoverInFlightJobs({ tenantsRoot: f.tenantsRoot }).total).toBe(0);
  });

  it("P1-2 v2：reverse discard 全交易補償（migration／manifest／new-file 刪除／assistant config／audit／state remove 各點故障都完整還原）", async () => {
    const f = setup();
    applyCutover(f);
    const app = makeApp(f, { flag: false });
    const created = await app.request("/api/roles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        slug: "custom-v2-reverse",
        display_name: "V2 自訂角色",
        schema: "copy_bundle.schema.json",
        model_binding: { provider: "custom-openai", model: "m-custom", thinking: "off" },
      }),
    });
    expect(created.status).toBe(200);
    const profilePath = path.join(f.tenantDir, "overrides", "roles", "custom-v2-reverse", "profile.yaml");
    const botOverridePath = tenantBotOverridePath(f.tenantDir, "role:custom-v2-reverse");
    const profileBefore = fs.readFileSync(profilePath, "utf8");
    const botOverrideBefore = fs.readFileSync(botOverridePath, "utf8");
    // 模擬 cutover 後 assistant_model config 被改動（reverse 會還原成 backup 值；rollback 必須還原成改動後 bytes）
    const cfg = parseYaml(fs.readFileSync(f.configPath, "utf8")) as Record<string, any>;
    cfg.assistant_model = { provider: "custom-openai", model: "m-role", thinking: "off" };
    fs.writeFileSync(f.configPath, stringifyYaml(cfg), "utf8");
    const configBeforeReverse = fs.readFileSync(f.configPath, "utf8");
    const auditPath = botCutoverAuditPath(f.tenantsRoot);
    const auditBefore = fs.readFileSync(auditPath, "utf8");
    const stages = [
      "after_migration",
      "after_write",
      "after_delete_new",
      "after_assistant_model",
      "after_audit",
      "before_state_remove",
      "after_state_remove",
    ] as const;
    for (const stage of stages) {
      let thrown: any = null;
      try {
        reverseBotCutover({
          registryDir: f.registryDir,
          tenantsRoot: f.tenantsRoot,
          configPath: f.configPath,
          confirm: true,
          discardCutoverChanges: true,
          fault: (s) => {
            if (s === stage) throw new Error(`inject ${stage}`);
          },
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown, `stage=${stage} 應失敗`).toBeTruthy();
      expect(fs.readFileSync(profilePath, "utf8"), `profile 補償 (${stage})`).toBe(profileBefore);
      expect(fs.readFileSync(botOverridePath, "utf8"), `bot override 補償 (${stage})`).toBe(botOverrideBefore);
      expect(fs.readFileSync(f.configPath, "utf8"), `config 補償 (${stage})`).toBe(configBeforeReverse);
      expect(fs.readFileSync(auditPath, "utf8"), `audit 補償 (${stage})`).toBe(auditBefore);
      expect(isBotCutoverActive(f.tenantsRoot), `state 保留 (${stage})`).toBe(true);
      expect(isBotCutoverReversing(f.tenantsRoot), `reversing 解除 (${stage})`).toBe(false);
      const st = readBotCutoverState(f.tenantsRoot);
      expect(st.valid, `state 有效 (${stage})`).toBe(true);
      expect(
        countRows(f.tenantDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_reversed"),
        `tenant audit rollback (${stage})`,
      ).toBe(0);
    }
    const done = reverseBotCutover({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
      confirm: true,
      discardCutoverChanges: true,
    });
    expect(done.removed_state).toBe(true);
    expect(done.post_reverse_seed?.verified).toBe(true);
    const cfgAfter = parseYaml(fs.readFileSync(f.configPath, "utf8")) as Record<string, any>;
    expect(cfgAfter.assistant_model.model).toBe("m-primary");
    expect(fs.readFileSync(auditPath, "utf8")).not.toBe(auditBefore);
  });

  it("P1-2 v2：post-seed 失敗 → 不得回傳成功（throw REVERSE_POST_SEED_FAILED 且寫入失敗 audit）", async () => {
    const f = setup();
    applyCutover(f);
    const app = makeApp(f, { flag: false });
    const created = await app.request("/api/roles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        slug: "custom-v2-postseed",
        display_name: "V2 PostSeed 角色",
        schema: "copy_bundle.schema.json",
        model_binding: { provider: "custom-openai", model: "m-custom", thinking: "off" },
      }),
    });
    expect(created.status).toBe(200);
    let thrown: any = null;
    try {
      reverseBotCutover({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        configPath: f.configPath,
        confirm: true,
        discardCutoverChanges: true,
        fault: (s) => {
          if (s === "after_post_seed") throw new Error("injected post-seed failure");
        },
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(BotCutoverError);
    expect(thrown.code).toBe("REVERSE_POST_SEED_FAILED");
    expect(thrown.detail?.post_reverse_seed?.verified).toBe(false);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(false);
    const events = fs
      .readFileSync(botCutoverAuditPath(f.tenantsRoot), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event?: string });
    expect(events.some((event) => event.event === "cutover_reverse_post_seed_failed")).toBe(true);
  });

  it("P1-3 v2：model-slots 只設 MKT_CONFIG_PATH（無 deps.configPath）→ 統一 resolver、bot 批次失敗後 alias 原子 rollback 且有驗證", async () => {
    const f = setup();
    const secondDir = addSecondTenant(f);
    applyCutover(f);
    const appNoConfig = createUiApp({
      tenantsRoot: f.tenantsRoot,
      registryDir: f.registryDir,
      credentialsPath: f.credentialsPath,
      providerCenterEnv: {},
      serveSpa: false,
      botRouterEnabled: false,
    });
    const prevEnv = process.env.MKT_CONFIG_PATH;
    process.env.MKT_CONFIG_PATH = f.configPath;
    try {
      const secondWs = tenantBotOverridePath(secondDir, "workspace-assistant");
      fs.writeFileSync(secondWs, "- not-an-object\n", "utf8");
      const cfgBefore = fs.readFileSync(f.configPath, "utf8");
      const res = await putModelSlots(appNoConfig, {
        assistant_model: { provider: "custom-openai", model: "m-stage" },
        llm_slots: { "reasoning-high": { provider: "custom-openai", model: "m-role" } },
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(fs.readFileSync(f.configPath, "utf8")).toBe(cfgBefore);
      expect(res.body.detail?.config_rolled_back).toBe(true);
    } finally {
      if (prevEnv === undefined) delete process.env.MKT_CONFIG_PATH;
      else process.env.MKT_CONFIG_PATH = prevEnv;
    }
  });

  it("P1-3 v2：backup 與 reverse 以 MKT_CONFIG_PATH 統一 resolver 找到 config（未傳 configPath）", () => {
    const f = setup();
    const prevEnv = process.env.MKT_CONFIG_PATH;
    process.env.MKT_CONFIG_PATH = f.configPath;
    try {
      prepareCutover(f);
      const applied = applyBotCutover({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        confirm: true,
      });
      expect(applied.state.status).toBe("cutover");
      const backupDir = path.join(f.tenantsRoot, applied.state.backup_dir);
      const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, "manifest.json"), "utf8")) as Record<string, any>;
      expect(manifest.assistant_model?.provider).toBe("custom-openai");
      expect(manifest.assistant_model?.model).toBe("m-primary");
      const cfg = parseYaml(fs.readFileSync(f.configPath, "utf8")) as Record<string, any>;
      cfg.assistant_model = { provider: "custom-openai", model: "m-role", thinking: "off" };
      fs.writeFileSync(f.configPath, stringifyYaml(cfg), "utf8");
      const reversed = reverseBotCutover({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        confirm: true,
      });
      expect(reversed.assistant_model_restored?.model).toBe("m-primary");
      const cfgAfter = parseYaml(fs.readFileSync(f.configPath, "utf8")) as Record<string, any>;
      expect(cfgAfter.assistant_model.model).toBe("m-primary");
    } finally {
      if (prevEnv === undefined) delete process.env.MKT_CONFIG_PATH;
      else process.env.MKT_CONFIG_PATH = prevEnv;
    }
  });

  it("P1-3 v2：bot store batch 寫入後故障 → 全部檔案 rollback；rollback 本身失敗 → BOT_STORE_ROLLBACK_FAILED（不吞）", () => {
    const f = setup();
    const secondDir = addSecondTenant(f);
    applyCutover(f);
    const firstWs = tenantBotOverridePath(f.tenantDir, "workspace-assistant");
    const secondWs = tenantBotOverridePath(secondDir, "workspace-assistant");
    const firstBefore = fs.readFileSync(firstWs, "utf8");
    const secondBefore = fs.readFileSync(secondWs, "utf8");
    const patch = { model_binding: { provider: "custom-openai", model: "m-stage", thinking: "off" as const } };
    let thrown: any = null;
    try {
      writeTenantBotStoreModelBatch({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        writes: [
          { tenantDir: f.tenantDir, botId: "workspace-assistant", patch },
          { tenantDir: secondDir, botId: "workspace-assistant", patch },
        ],
        fault: (_stage, index) => {
          if (index === 1) throw new Error("injected after second write");
        },
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeTruthy();
    expect(fs.readFileSync(firstWs, "utf8")).toBe(firstBefore);
    expect(fs.readFileSync(secondWs, "utf8")).toBe(secondBefore);
    // rollback 本身失敗（目錄不可寫）→ 必須明確 BOT_STORE_ROLLBACK_FAILED
    const botsDir = path.dirname(firstWs);
    let rollbackErr: any = null;
    try {
      writeTenantBotStoreModelBatch({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        writes: [
          { tenantDir: f.tenantDir, botId: "workspace-assistant", patch },
          { tenantDir: secondDir, botId: "workspace-assistant", patch },
        ],
        fault: (_stage, index) => {
          if (index === 1) {
            fs.chmodSync(botsDir, 0o500);
            throw new Error("injected after second write (rollback blocked)");
          }
        },
      });
    } catch (error) {
      rollbackErr = error;
    } finally {
      fs.chmodSync(botsDir, 0o700);
    }
    expect(rollbackErr).toBeTruthy();
    expect(rollbackErr.code).toBe("BOT_STORE_ROLLBACK_FAILED");
    expect(rollbackErr.detail?.rollback_failed).toBe(true);
  });

  it("P1-2 v2：reverse 分歧檢查遇 symlink → 預設 fail closed（REVERSE_DIVERGENCE_SYMLINK）且解除 reversing；移除後可 reverse", () => {
    const f = setup();
    applyCutover(f);
    const outside = path.join(f.tenants.tempRoot, "outside-divergence.yaml");
    fs.writeFileSync(outside, "x: 1\n", "utf8");
    const link = path.join(f.tenantDir, "overrides", "bots", "evil-link.yaml");
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(outside, link);
    let thrown: any = null;
    try {
      reverseBotCutover({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        configPath: f.configPath,
        confirm: true,
        discardCutoverChanges: true,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(BotCutoverError);
    expect(thrown.code).toBe("REVERSE_DIVERGENCE_SYMLINK");
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(true);
    expect(isBotCutoverReversing(f.tenantsRoot)).toBe(false);
    expect(fs.readFileSync(outside, "utf8")).toBe("x: 1\n");
    fs.rmSync(link, { force: true });
    const reversed = reverseBotCutover({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
      confirm: true,
    });
    expect(reversed.removed_state).toBe(true);
  });
});

describe("Phase 2C v3：per-tenant audit 交易／可重入 finalization／精確 undo", () => {
  function installAuditFailTrigger(tenantDir: string, action: string): string {
    const trigger = `fail_audit_${action.replace(/[^a-z0-9_]/gi, "_")}`;
    const db = CatalogDb.open(tenantDir);
    try {
      db.db.exec(
        `CREATE TRIGGER ${trigger} BEFORE INSERT ON bot_audit_log WHEN NEW.action = '${action}' BEGIN SELECT RAISE(ABORT, 'injected audit insert failure'); END;`,
      );
    } finally {
      db.close();
    }
    return trigger;
  }

  function dropTrigger(tenantDir: string, trigger: string): void {
    const db = CatalogDb.open(tenantDir);
    try {
      db.db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
    } finally {
      db.close();
    }
  }

  function readCutoverAuditEvents(tenantsRoot: string): Array<Record<string, any>> {
    const file = botCutoverAuditPath(tenantsRoot);
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as Record<string, any>);
  }

  for (const failTenant of ["tenant-b", "demo-tenant"] as const) {
    it(`v3：apply 在 ${failTenant} 的 audit insert 失敗 → 完整撤銷本次 state/audit/tenant rows，preparing 保留；移除 trigger 可重入成功`, () => {
      const f = setup();
      const secondDir = addSecondTenant(f);
      prepareCutover(f);
      const auditPath = botCutoverAuditPath(f.tenantsRoot);
      const auditBefore = fs.readFileSync(auditPath, "utf8");
      const failDir = failTenant === "demo-tenant" ? f.tenantDir : secondDir;
      const trigger = installAuditFailTrigger(failDir, "bot_cutover_applied");
      let thrown: any = null;
      try {
        applyBotCutover({
          registryDir: f.registryDir,
          tenantsRoot: f.tenantsRoot,
          configPath: f.configPath,
          confirm: true,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(BotCutoverError);
      expect(thrown.code).toBe("CUTOVER_FINALIZATION_FAILED");
      expect(thrown.detail?.applied).toBe(false);
      expect(thrown.detail?.rolled_back).toBe(true);
      expect(readBotCutoverState(f.tenantsRoot).active).toBe(false);
      expect(isBotCutoverPreparing(f.tenantsRoot)).toBe(true);
      expect(fs.readFileSync(auditPath, "utf8")).toBe(auditBefore);
      expect(
        readCutoverAuditEvents(f.tenantsRoot).filter((event) => event.event === "cutover_applied"),
      ).toHaveLength(0);
      expect(
        countRows(f.tenantDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_applied"),
      ).toBe(0);
      expect(
        countRows(secondDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_applied"),
      ).toBe(0);
      if (failTenant === "tenant-b") {
        // tenant1（demo-tenant）已插入的 row 必須被精確 undo
        expect(thrown.detail?.inserted_rows_removed?.some((row: any) => row.tenant === "demo-tenant")).toBe(true);
      }
      dropTrigger(failDir, trigger);
      const retried = applyBotCutover({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        configPath: f.configPath,
        confirm: true,
      });
      expect(retried.state.status).toBe("cutover");
      const state = readBotCutoverState(f.tenantsRoot);
      expect(state.valid).toBe(true);
      expect(state.state?.cutover_id).toBe(retried.state.cutover_id);
      expect(isBotCutoverPreparing(f.tenantsRoot)).toBe(false);
      const appliedEvents = readCutoverAuditEvents(f.tenantsRoot).filter(
        (event) => event.event === "cutover_applied",
      );
      expect(appliedEvents).toHaveLength(1);
      expect(appliedEvents[0]!.cutover_id).toBe(retried.state.cutover_id);
      expect(
        countRows(f.tenantDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_applied"),
      ).toBe(1);
      expect(
        countRows(secondDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_applied"),
      ).toBe(1);
    });
  }

  it("v3：apply audit.jsonl 路徑無效（pre-state）與 append 失敗（finalization 中）皆完整 rollback，移除障礙可重入成功", () => {
    const f = setup();
    const secondDir = addSecondTenant(f);
    prepareCutover(f);
    const auditPath = botCutoverAuditPath(f.tenantsRoot);
    const auditBefore = fs.readFileSync(auditPath, "utf8");
    // (a) pre-state：audit.jsonl 是目錄 → 寫 state 前就失敗（零 state），不洩漏 raw error
    fs.rmSync(auditPath, { force: true });
    fs.mkdirSync(auditPath);
    let preErr: any = null;
    try {
      applyBotCutover({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath, confirm: true });
    } catch (error) {
      preErr = error;
    }
    expect(preErr).toBeInstanceOf(BotCutoverError);
    expect(preErr.code).toBe("CUTOVER_AUDIT_FAILED");
    expect(readBotCutoverState(f.tenantsRoot).active).toBe(false);
    expect(isBotCutoverPreparing(f.tenantsRoot)).toBe(true);
    fs.rmSync(auditPath, { recursive: true, force: true });
    // (b) finalization 中 append 失敗：state 已寫，fault 把 audit.jsonl 變目錄 → 必須 rollback state + audit 並保留 preparing
    let fired = false;
    let appendErr: any = null;
    try {
      applyBotCutover({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        configPath: f.configPath,
        confirm: true,
        fault: (stage) => {
          if (stage === "before_audit_append" && !fired) {
            fired = true;
            fs.writeFileSync(auditPath, auditBefore, "utf8");
            fs.rmSync(auditPath, { force: true });
            fs.mkdirSync(auditPath);
          }
        },
      });
    } catch (error) {
      appendErr = error;
    }
    expect(appendErr).toBeInstanceOf(BotCutoverError);
    expect(appendErr.code).toBe("CUTOVER_FINALIZATION_FAILED");
    expect(appendErr.detail?.rolled_back).toBe(true);
    expect(appendErr.detail?.original_code).toBe("CUTOVER_AUDIT_FAILED");
    expect(readBotCutoverState(f.tenantsRoot).active).toBe(false);
    expect(isBotCutoverPreparing(f.tenantsRoot)).toBe(true);
    // rollback 還原到本次 finalization 前 snapshot（audit 檔不存在；fault 建立的目錄被移除）
    expect(fs.existsSync(auditPath)).toBe(false);
    expect(
      countRows(f.tenantDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_applied"),
    ).toBe(0);
    expect(
      countRows(secondDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_applied"),
    ).toBe(0);
    const retried = applyBotCutover({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
      confirm: true,
    });
    expect(retried.state.status).toBe("cutover");
    expect(isBotCutoverPreparing(f.tenantsRoot)).toBe(false);
    expect(
      readCutoverAuditEvents(f.tenantsRoot).filter((event) => event.event === "cutover_applied"),
    ).toHaveLength(1);
  });

  it("v3：apply preparing clear 失敗 → 完整 rollback（state/audit/tenant rows、preparing 保留），可重入成功", () => {
    const f = setup();
    const secondDir = addSecondTenant(f);
    prepareCutover(f);
    const auditPath = botCutoverAuditPath(f.tenantsRoot);
    const auditBefore = fs.readFileSync(auditPath, "utf8");
    let fired = false;
    let thrown: any = null;
    try {
      applyBotCutover({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        configPath: f.configPath,
        confirm: true,
        fault: (stage) => {
          if (stage === "before_preparing_clear" && !fired) {
            fired = true;
            throw new Error("injected preparing clear failure");
          }
        },
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(BotCutoverError);
    expect(thrown.code).toBe("CUTOVER_FINALIZATION_FAILED");
    expect(thrown.detail?.rolled_back).toBe(true);
    expect(readBotCutoverState(f.tenantsRoot).active).toBe(false);
    expect(isBotCutoverPreparing(f.tenantsRoot)).toBe(true);
    expect(fs.readFileSync(auditPath, "utf8")).toBe(auditBefore);
    expect(
      countRows(f.tenantDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_applied"),
    ).toBe(0);
    expect(
      countRows(secondDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_applied"),
    ).toBe(0);
    const retried = applyBotCutover({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
      confirm: true,
    });
    expect(retried.state.status).toBe("cutover");
    expect(isBotCutoverPreparing(f.tenantsRoot)).toBe(false);
    expect(
      readCutoverAuditEvents(f.tenantsRoot).filter((event) => event.event === "cutover_applied"),
    ).toHaveLength(1);
  });

  it("v3：apply rollback 的 state remove 失敗 → 明確可重入 CUTOVER_FINALIZATION_ROLLBACK_FAILED（applied:true），重跑 apply 續行 finalization 成功且只有一份 state/audit", () => {
    const f = setup();
    const secondDir = addSecondTenant(f);
    prepareCutover(f);
    const auditPath = botCutoverAuditPath(f.tenantsRoot);
    const auditBefore = fs.readFileSync(auditPath, "utf8");
    let fired = false;
    let thrown: any = null;
    try {
      applyBotCutover({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        configPath: f.configPath,
        confirm: true,
        fault: (stage) => {
          if (stage === "after_audit_file" && !fired) {
            fired = true;
            throw new Error("injected finalization failure");
          }
          if (stage === "before_rollback_state_remove") {
            throw new Error("injected state remove failure");
          }
        },
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(BotCutoverError);
    expect(thrown.code).toBe("CUTOVER_FINALIZATION_ROLLBACK_FAILED");
    expect(thrown.detail?.applied).toBe(true);
    expect(thrown.detail?.state_removed).toBe(false);
    expect(thrown.detail?.resumable).toBe(true);
    const stateBefore = readBotCutoverState(f.tenantsRoot);
    expect(stateBefore.active).toBe(true);
    expect(stateBefore.valid).toBe(true);
    expect(isBotCutoverPreparing(f.tenantsRoot)).toBe(true);
    // audit rows/file 已 rollback（無已切但半寫）
    expect(fs.readFileSync(auditPath, "utf8")).toBe(auditBefore);
    expect(
      countRows(f.tenantDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_applied"),
    ).toBe(0);
    // 重跑 apply → 續行 finalization（同 cutover_id、不新增 backup）
    const resumed = applyBotCutover({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
      confirm: true,
    });
    expect(resumed.state.cutover_id).toBe(stateBefore.state!.cutover_id);
    expect(isBotCutoverPreparing(f.tenantsRoot)).toBe(false);
    const stateAfter = readBotCutoverState(f.tenantsRoot);
    expect(stateAfter.valid).toBe(true);
    expect(stateAfter.state?.cutover_id).toBe(stateBefore.state!.cutover_id);
    const backupsRoot = path.join(f.tenantsRoot, ".bot-cutover", "backups");
    expect(fs.readdirSync(backupsRoot).filter((name) => !name.startsWith("."))).toHaveLength(1);
    const appliedEvents = readCutoverAuditEvents(f.tenantsRoot).filter(
      (event) => event.event === "cutover_applied",
    );
    expect(appliedEvents).toHaveLength(1);
    expect(appliedEvents[0]!.cutover_id).toBe(stateBefore.state!.cutover_id);
    expect(appliedEvents[0]!.detail?.resumed).toBe(true);
    expect(
      countRows(f.tenantDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_applied"),
    ).toBe(1);
    expect(
      countRows(secondDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_applied"),
    ).toBe(1);
  });

  for (const failTenant of ["tenant-b", "demo-tenant"] as const) {
    it(`v3：reverse 在 ${failTenant} 的 audit insert 失敗 → rollback 必須精確刪除其他 tenant 已插入的 reversed row，state 保留；移除 trigger 可重入成功`, () => {
      const f = setup();
      const secondDir = addSecondTenant(f);
      applyCutover(f);
      const auditPath = botCutoverAuditPath(f.tenantsRoot);
      const auditBefore = fs.readFileSync(auditPath, "utf8");
      const failDir = failTenant === "demo-tenant" ? f.tenantDir : secondDir;
      const trigger = installAuditFailTrigger(failDir, "bot_cutover_reversed");
      let thrown: any = null;
      try {
        reverseBotCutover({
          registryDir: f.registryDir,
          tenantsRoot: f.tenantsRoot,
          configPath: f.configPath,
          confirm: true,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(BotCutoverError);
      expect(thrown.code).toBe("CUTOVER_AUDIT_FAILED");
      expect(isBotCutoverActive(f.tenantsRoot)).toBe(true);
      expect(isBotCutoverReversing(f.tenantsRoot)).toBe(false);
      expect(readBotCutoverState(f.tenantsRoot).valid).toBe(true);
      expect(fs.readFileSync(auditPath, "utf8")).toBe(auditBefore);
      expect(
        countRows(f.tenantDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_reversed"),
      ).toBe(0);
      expect(
        countRows(secondDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_reversed"),
      ).toBe(0);
      expect(
        readCutoverAuditEvents(f.tenantsRoot).filter((event) => event.event === "cutover_reversed"),
      ).toHaveLength(0);
      dropTrigger(failDir, trigger);
      const reversed = reverseBotCutover({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        configPath: f.configPath,
        confirm: true,
      });
      expect(reversed.removed_state).toBe(true);
      expect(isBotCutoverActive(f.tenantsRoot)).toBe(false);
      expect(
        countRows(f.tenantDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_reversed"),
      ).toBe(1);
      expect(
        countRows(secondDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_reversed"),
      ).toBe(1);
      expect(
        readCutoverAuditEvents(f.tenantsRoot).filter((event) => event.event === "cutover_reversed"),
      ).toHaveLength(1);
    });
  }

  it("v3：apply 在 clear preparing 之後才失敗 → rollback 還原同一 cutover_epoch 的 preparing marker，重跑 apply 可正常成功", () => {
    const f = setup();
    const secondDir = addSecondTenant(f);
    prepareCutover(f);
    const auditPath = botCutoverAuditPath(f.tenantsRoot);
    const auditBefore = fs.readFileSync(auditPath, "utf8");
    const prepBefore = readBotCutoverPreparing(f.tenantsRoot)!;
    let fired = false;
    let thrown: any = null;
    try {
      applyBotCutover({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        configPath: f.configPath,
        confirm: true,
        fault: (stage) => {
          if (stage === "after_preparing_clear" && !fired) {
            fired = true;
            throw new Error("injected post-preparing-clear failure");
          }
        },
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(BotCutoverError);
    expect(thrown.code).toBe("CUTOVER_FINALIZATION_FAILED");
    expect(thrown.detail?.rolled_back).toBe(true);
    expect(readBotCutoverState(f.tenantsRoot).active).toBe(false);
    const prepAfter = readBotCutoverPreparing(f.tenantsRoot);
    expect(prepAfter).not.toBeNull();
    expect(prepAfter?.cutover_epoch).toBe(prepBefore.cutover_epoch);
    expect(fs.readFileSync(auditPath, "utf8")).toBe(auditBefore);
    expect(
      countRows(f.tenantDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_applied"),
    ).toBe(0);
    expect(
      countRows(secondDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_applied"),
    ).toBe(0);
    const retried = applyBotCutover({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
      confirm: true,
    });
    expect(retried.state.status).toBe("cutover");
    expect(retried.state.cutover_epoch).toBe(prepBefore.cutover_epoch);
    expect(isBotCutoverPreparing(f.tenantsRoot)).toBe(false);
    expect(
      readCutoverAuditEvents(f.tenantsRoot).filter((event) => event.event === "cutover_applied"),
    ).toHaveLength(1);
  });

  it("v3：apply 在 clear preparing 後 finalization 失敗且 rollback 的 state remove 失敗 → preparing 已還原，重跑 apply 續行 finalization", () => {
    const f = setup();
    const secondDir = addSecondTenant(f);
    prepareCutover(f);
    const prepBefore = readBotCutoverPreparing(f.tenantsRoot)!;
    let fired = false;
    let thrown: any = null;
    try {
      applyBotCutover({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        configPath: f.configPath,
        confirm: true,
        fault: (stage) => {
          if (stage === "after_preparing_clear" && !fired) {
            fired = true;
            throw new Error("injected post-preparing-clear failure");
          }
          if (stage === "before_rollback_state_remove") {
            throw new Error("injected state remove failure");
          }
        },
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(BotCutoverError);
    expect(thrown.code).toBe("CUTOVER_FINALIZATION_ROLLBACK_FAILED");
    expect(thrown.detail?.applied).toBe(true);
    expect(thrown.detail?.resumable).toBe(true);
    const stateMid = readBotCutoverState(f.tenantsRoot);
    expect(stateMid.active && stateMid.valid).toBe(true);
    expect(readBotCutoverPreparing(f.tenantsRoot)?.cutover_epoch).toBe(prepBefore.cutover_epoch);
    const resumed = applyBotCutover({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
      confirm: true,
    });
    expect(resumed.state.cutover_id).toBe(stateMid.state!.cutover_id);
    expect(isBotCutoverPreparing(f.tenantsRoot)).toBe(false);
    expect(
      readCutoverAuditEvents(f.tenantsRoot).filter((event) => event.event === "cutover_applied"),
    ).toHaveLength(1);
    expect(
      countRows(f.tenantDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_applied"),
    ).toBe(1);
    expect(
      countRows(secondDir, "SELECT COUNT(*) AS n FROM bot_audit_log WHERE action = ?", "bot_cutover_applied"),
    ).toBe(1);
  });

  it("v3：已有有效 cutover state 時 cutoff 直接拒絕（CUTOVER_ALREADY_ACTIVE），不重新封存／不覆寫 epoch", () => {
    const f = setup();
    const applied = applyCutover(f);
    const stateBefore = readBotCutoverState(f.tenantsRoot);
    let thrown: any = null;
    try {
      cutoffLegacyProposalsForCutover({ tenantsRoot: f.tenantsRoot });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(BotCutoverError);
    expect(thrown.code).toBe("CUTOVER_ALREADY_ACTIVE");
    const stateAfter = readBotCutoverState(f.tenantsRoot);
    expect(stateAfter.state?.cutover_id).toBe(applied.state.cutover_id);
    expect(stateAfter.state?.cutover_epoch).toBe(stateBefore.state?.cutover_epoch);
    expect(isBotCutoverPreparing(f.tenantsRoot)).toBe(false);
  });
});

describe("Phase 2C H9：多 process／多 app instance cutoff→drain 一致性", () => {
  it("app A（真 CLI process）cutoff 後：app B 舊 pending／chat／apply／新提案全 409 LEGACY_CUTOFF，responder 零呼叫；page／asset job／state 一致；drain→apply 後僅 bot-aware 權威", async () => {
    const f = setup();
    let responderCalls = 0;
    const responder = async () => {
      responderCalls += 1;
      return {
        reply: "已提案",
        proposal: {
          kind: "update_role_model_binding",
          title: "更新角色模型",
          payload: { provider: "custom-openai", model: "m-exec", thinking: "off" },
        },
      };
    };
    // 兩個獨立 app 實例共用同一 tenantsRoot／state（flag off = 舊 v2 client）
    const appA = makeApp(f, { flag: false, responder });
    const appB = makeApp(f, { flag: false, responder });
    const pageA = await getContext(appA, TEAM_COPY_QUERY);
    const pageB = await getContext(appB, TEAM_COPY_QUERY);
    expect(pageA.status).toBe(200);
    expect(pageB.status).toBe(200);
    expect(pageB.body.scope.scopeVersion).toBe(2);
    expect(pageB.body.scope.scopeKey).toBe(pageA.body.scope.scopeKey);
    expect(pageB.body.contextKey).toBe(pageA.body.contextKey);
    expect(pageB.body.snapshot.assistant_model.authority_source).toBe("legacy_authority");

    // app B 在 cutoff 前核發舊 pending 提案
    const oldChatPayload = {
      scopeVersion: 2,
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/team",
      roleIntent: "copywriter",
      campaignId: "camp-1",
      stageId: "S3_COPY",
      mode: "intel",
      message: "請把角色模型改一下",
      history: [],
      sourceScope: pageB.body.scope,
      contextKey: pageB.body.contextKey,
    };
    const oldChat = await postChat(appB, oldChatPayload);
    expect(oldChat.status).toBe(200);
    expect(oldChat.body.proposal?.kind).toBe("update_role_model_binding");
    const oldProposalId = oldChat.body.proposal.proposalId as string;
    const oldTarget = oldChat.body.proposal.target;
    expect(listLegacyPendingProposals(f.tenantsRoot).ids).toContain(oldProposalId);
    expect(responderCalls).toBe(1);

    // cutoff 前已存在的 in-flight asset job（generated 非終態）
    const jobId = createRawJob(f.tenantDir, { key: "h9-multi-process-job", status: "generated" });
    expect(jobRow(f.tenantDir, jobId).status).toBe("generated");

    // app A 以真正獨立 CLI process 執行 cutoff（寫 preparing marker + 封存舊 pending）
    const cutoff = await runCutoverCli(
      [
        "cutoff",
        "--tenants-root",
        f.tenantsRoot,
        "--registry-dir",
        f.registryDir,
        "--operator",
        "h9-app-a",
        "--confirm-cutover",
      ],
      { MANGO_BOT_CUTOVER_CONFIRM: "1" },
    );
    expect(cutoff.code).toBe(0);
    expect(cutoff.stdout).toContain(oldProposalId);
    expect(isBotCutoverPreparing(f.tenantsRoot)).toBe(true);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(false);
    expect(listLegacyPendingProposals(f.tenantsRoot).count).toBe(0);

    // app B 舊 page 仍可讀（legacy DTO 欄位存在且 scope 一致），authority 仍標 legacy（preparing 非 cutover）
    const pageAfterCutoff = await getContext(appB, TEAM_COPY_QUERY);
    expect(pageAfterCutoff.status).toBe(200);
    expect(pageAfterCutoff.body.scope.scopeVersion).toBe(2);
    expect(pageAfterCutoff.body.scope.scopeKey).toBe(pageB.body.scope.scopeKey);
    expect(pageAfterCutoff.body.snapshot.assistant_model.authority_source).toBe("legacy_authority");
    expect(pageAfterCutoff.body.bot).toBeUndefined();

    // app B／app A 舊路徑 chat 一律 409 LEGACY_CUTOFF（不再呼叫 responder、不再核發舊提案）
    const responderBefore = responderCalls;
    for (const [label, app] of [
      ["appB", appB],
      ["appA", appA],
    ] as const) {
      const cutoffChat = await postChat(app, oldChatPayload);
      expect(cutoffChat.status, `${label} chat after cutoff`).toBe(409);
      expect(cutoffChat.body.code, `${label} chat code`).toBe("LEGACY_CUTOFF");
      expect(cutoffChat.body.detail?.authority_mode).toBe("preparing");
      expect(cutoffChat.body.proposal).toBeUndefined();
    }
    expect(responderCalls).toBe(responderBefore);
    expect(listLegacyPendingProposals(f.tenantsRoot).count).toBe(0);

    // app B 舊 pending apply → 409 LEGACY_CUTOFF（不是 PROPOSAL_NOT_FOUND／CUTOVER_FROZEN）
    const oldApplyPayload = {
      scopeVersion: 2,
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/team",
      roleIntent: "copywriter",
      campaignId: "camp-1",
      stageId: "S3_COPY",
      mode: "intel",
      sourceScope: pageB.body.scope,
      contextKey: pageB.body.contextKey,
      proposalId: oldProposalId,
      target: oldTarget,
    };
    const cutoffApply = await postApply(appB, oldApplyPayload);
    expect(cutoffApply.status).toBe(409);
    expect(cutoffApply.body.code).toBe("LEGACY_CUTOFF");
    const missingApply = await postApply(appB, { ...oldApplyPayload, proposalId: "hpr_missing_h9" });
    expect(missingApply.status).toBe(409);
    expect(missingApply.body.code).toBe("LEGACY_CUTOFF");

    // preparing 期間 asset job 不得呼叫付費 adapter（needs_reconcile、零呼叫）
    const roleOverridePath = path.join(f.tenantDir, "overrides", "roles", "copywriter", "profile.override.yaml");
    expect(fs.readFileSync(roleOverridePath, "utf8")).toContain("model: m-chat");
    const runWithFrozen = async (): Promise<{ outcome: string; calls: number }> => {
      let calls = 0;
      const adapter = mockAdapter();
      adapter.adapter.execute = async () => {
        calls += 1;
        throw new Error("adapter must not be called after cutoff");
      };
      const db = CatalogDb.open(f.tenantDir);
      try {
        const run = await runAssetGenerationJob({
          db,
          tenantDir: f.tenantDir,
          jobId,
          adapter: adapter.adapter,
          routeBinding: ROUTE_BINDING,
          refreshRouteBinding: () => ROUTE_BINDING,
          confirmed: true,
        });
        return { outcome: run.outcome, calls };
      } finally {
        db.close();
      }
    };
    const frozenRun = await runWithFrozen();
    expect(frozenRun.outcome).toBe("needs_reconcile");
    expect(frozenRun.calls).toBe(0);

    // 真正獨立 CLI process drain：asset job → needs_reconcile；preparing 仍存在
    const drain = await runCutoverCli(
      ["drain", "--tenants-root", f.tenantsRoot, "--registry-dir", f.registryDir, "--confirm-cutover"],
      { MANGO_BOT_CUTOVER_CONFIRM: "1" },
    );
    expect(drain.code).toBe(0);
    expect(jobRow(f.tenantDir, jobId).status).toBe("needs_reconcile");
    expect(jobRow(f.tenantDir, jobId).reconcile_from_status).toBe("generated");
    expect(isBotCutoverPreparing(f.tenantsRoot)).toBe(true);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(false);

    // 真正獨立 CLI process apply：state 切換、preparing 清除、tenants 一致
    const apply = await runCutoverCli(
      [
        "apply",
        "--tenants-root",
        f.tenantsRoot,
        "--registry-dir",
        f.registryDir,
        "--config",
        f.configPath,
        "--operator",
        "h9-app-a",
        "--confirm-cutover",
      ],
      { MANGO_BOT_CUTOVER_CONFIRM: "1" },
    );
    expect(apply.code).toBe(0);
    const state = readBotCutoverState(f.tenantsRoot);
    expect(state.active).toBe(true);
    expect(state.valid).toBe(true);
    expect(state.state?.status).toBe("cutover");
    expect(state.state?.tenants).toEqual(["demo-tenant"]);
    expect(isBotCutoverPreparing(f.tenantsRoot)).toBe(false);

    // drain 後 job 仍 needs_reconcile（cutover 後也不得自動續跑、零 adapter 呼叫）
    const postRun = await runWithFrozen();
    expect(postRun.outcome).toBe("needs_reconcile");
    expect(postRun.calls).toBe(0);

    // app B 舊 pending 在 cutover 後仍 409 LEGACY_CUTOFF（舊 epoch 不得被 bot-aware 路徑接受）
    const postOldApply = await postApply(appB, oldApplyPayload);
    expect(postOldApply.status).toBe(409);
    expect(postOldApply.body.code).toBe("LEGACY_CUTOFF");

    // app B page（flag off → 自動 bot-aware）：舊 DTO 必填欄位存在、authority bot_store、additive bot
    const pagePost = await getContext(appB, TEAM_COPY_QUERY);
    expect(pagePost.status).toBe(200);
    expect(pagePost.body.scope.scopeVersion).toBe(2);
    expect(pagePost.body.snapshot.assistant_model.authority_source).toBe("bot_store");
    expect(pagePost.body.snapshot.role_execution_model.authority_source).toBe("bot_store");
    expect(pagePost.body.snapshot.assistant_model.model).toBe("m-primary");
    expect(pagePost.body.snapshot.role_execution_model.model).toBe("m-chat");
    expect(pagePost.body.snapshot.assistant_warnings).toEqual(expect.any(Array));
    expect(pagePost.body.snapshot.model_warnings).toEqual(expect.any(Array));
    expect(pagePost.body.bot?.id).toBe("workspace-assistant");
    expect(pagePost.body.bot?.actor_class).toBe("legacy_workspace");
    expect(pagePost.body.internal_scope_key).toEqual(expect.any(String));
    // app A 與 app B 看到同一 state／page（一致）
    const pagePostA = await getContext(appA, TEAM_COPY_QUERY);
    expect(pagePostA.status).toBe(200);
    expect(pagePostA.body.contextKey).toBe(pagePost.body.contextKey);
    expect(pagePostA.body.snapshot.assistant_model.model).toBe(pagePost.body.snapshot.assistant_model.model);
    expect(pagePostA.body.bot?.effective_bot_digest).toBe(pagePost.body.bot?.effective_bot_digest);
    // 舊 role YAML 未被舊 pending 改動
    expect(fs.readFileSync(roleOverridePath, "utf8")).toContain("model: m-chat");
    // 只產生一次 cutover_applied audit，state 與 audit 一致
    const auditEvents = fs
      .readFileSync(botCutoverAuditPath(f.tenantsRoot), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event?: string; cutover_id?: string });
    const appliedEvents = auditEvents.filter((event) => event.event === "cutover_applied");
    expect(appliedEvents).toHaveLength(1);
    expect(appliedEvents[0]!.cutover_id).toBe(state.state?.cutover_id);
  }, 60000);
});

describe("Phase 2C readiness：workspace-assistant 模型必須在供應商中心已啟用清單", () => {
  it("模型未啟用時 check 必須回 WORKSPACE_ASSISTANT_MODEL_DISABLED（避免 cutover 後 chat 變 unavailable）", () => {
    const f = setup();
    const raw = fs.readFileSync(f.configPath, "utf8");
    const stripped = raw.replace(/\nproviders:[\s\S]*?(?=\nassistant_model:)/, "\n");
    expect(stripped).not.toContain("providers:");
    fs.writeFileSync(f.configPath, stripped, "utf8");
    const check = checkBotCutoverReadiness({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
    });
    expect(check.ok).toBe(false);
    expect(
      check.blockers.some((b) => b.code === "WORKSPACE_ASSISTANT_MODEL_DISABLED" && b.tenant === "demo-tenant"),
    ).toBe(true);
  });
});
