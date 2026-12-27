/**
 * Phase 2C：bot authority cutover 協定、cutover 後單一權威寫入／讀取、in-flight job reconcile、
 * 反向遷移（H1–H9 相關；proposal §12.2 / §12.3 / §12.6）。
 *
 * 全部使用 temp tenants / temp registry / temp config + mock responder；零真實 provider 呼叫；
 * 零真實 tenant 操作（所有 cutover 僅在 temp tenantsRoot 執行）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { createUiApp } from "../ui/server";
import {
  clearPendingProposalsForTests,
} from "../ui/api/harness-v2-routes";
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
  botCutoverAuditPath,
  botCutoverStatePath,
  isBotCutoverActive,
  isBotRouterActiveForDeps,
  readBotCutoverState,
  registerLegacyPendingProposal,
  listLegacyPendingProposals,
  isBotCutoverReversing,
  writeBotCutoverReversing,
  clearBotCutoverReversing,
} from "../core/runtime/bot-cutover-state";
import {
  writeTenantBotStoreModel,
  readBotStoreOverrideSha,
  tenantBotOverridePath,
} from "../core/runtime/bot-store-writes";
import { writeTenantRoleWithProjection, runBotProjectionSeed } from "../core/runtime/bot-projection";
import { loadBotEntry } from "../core/runtime/bot-registry";
import { resumeAssetJobAfterCutoverReconcile, runAssetGenerationJob } from "../core/runtime/asset-version-jobs";
import { CatalogDb, type AssetJobStatus } from "../core/db/catalog-db";
import { saveProviderCredential } from "../core/runtime/credentials-store";
import { botIdSafeDir } from "../core/runtime/bot-id";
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

function seedCampaign(tenantsRoot: string, campId = "camp-1"): string {
  const dir = path.join(tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", campId);
  fs.mkdirSync(path.join(dir, "drafts"), { recursive: true });
  const state: Record<string, unknown> = {
    schema_version: 1,
    campaign_id: campId,
    tenant_id: "demo-tenant",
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
  return dir;
}

interface Fixture {
  registryDir: string;
  tenants: ReturnType<typeof makeTempTenants>;
  tenantsRoot: string;
  tenantDir: string;
  configPath: string;
  credentialsPath: string;
}

function setup(options: { verifiedSeed?: boolean } = {}): Fixture {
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

function makeApp(
  f: Fixture,
  options: { flag?: boolean; responder?: any } = {},
): ReturnType<typeof createUiApp> {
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

async function confirmDurableProposal(
  app: ReturnType<typeof createUiApp>,
  botId: string,
  proposalId: string,
  confirmedBy = "owner-1",
) {
  const res = await app.request(
    `/api/bots/${encodeURIComponent(botId)}/proposals/${encodeURIComponent(proposalId)}/confirm`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: confirmedBy }),
    },
  );
  return { status: res.status, body: await json(res) };
}

async function patchRole(
  app: ReturnType<typeof createUiApp>,
  roleRef: string,
  body: Record<string, unknown>,
) {
  const res = await app.request(`/api/roles/${encodeURIComponent(roleRef)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await json(res) };
}

async function putBot(
  app: ReturnType<typeof createUiApp>,
  botId: string,
  body: Record<string, unknown>,
) {
  const res = await app.request(`/api/bots/${encodeURIComponent(botId)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await json(res) };
}

async function putBotModel(
  app: ReturnType<typeof createUiApp>,
  botId: string,
  body: Record<string, unknown>,
) {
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

function prepareCutover(f: Fixture) {
  return cutoffLegacyProposalsForCutover({ tenantsRoot: f.tenantsRoot, operator: "phase2c-test" });
}

function applyCutover(f: Fixture, options: { drain?: boolean } = {}) {
  prepareCutover(f);
  return applyBotCutover({
    registryDir: f.registryDir,
    tenantsRoot: f.tenantsRoot,
    configPath: f.configPath,
    confirm: true,
    operator: "phase2c-test",
    ...(options.drain ? { drain: true } : {}),
  });
}

function createJob(
  tenantDir: string,
  opts: {
    status: AssetJobStatus;
    key: string;
    routeFingerprint?: string;
    profileId?: string;
    profileRevision?: number;
  },
): string {
  const db = CatalogDb.open(tenantDir);
  try {
    const job = db.createAssetJob({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-1",
      assetId: 1,
      operation: "regenerate_asset",
      idempotencyKey: opts.key,
      prompt: "phase2c job",
      width: 512,
      height: 512,
      profileId: opts.profileId ?? "content-collab",
      profileRevision: opts.profileRevision ?? 1,
      routeFingerprint: opts.routeFingerprint ?? "fp-pre-cutover",
      sourceScope: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-1" },
      writeTarget: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-1" },
      adapterName: "mock-adapter",
      adapterOperations: ["text_to_image"],
      costLimitUsd: 0.5,
      estimatedCostUsd: 0.1,
    });
    const flow: AssetJobStatus[] = ["planned", "staged", "generating", "generated", "qa"];
    let current: AssetJobStatus = "planned";
    const advanceTo = (target: AssetJobStatus): void => {
      if (target === current) return;
      const from = flow.indexOf(current);
      const to = flow.indexOf(target);
      for (let k = from; k < to; k += 1) {
        db.transitionAssetJob(job.id, [flow[k]!], flow[k + 1]!, {});
      }
      current = target;
    };
    if (flow.includes(opts.status)) {
      advanceTo(opts.status);
    } else {
      advanceTo("qa");
      db.transitionAssetJob(job.id, ["qa"], opts.status, {
        finished_at: "2026-12-26T00:00:00.000Z",
      });
      current = opts.status;
    }
    return job.id;
  } finally {
    db.close();
  }
}

function jobStatus(tenantDir: string, jobId: string): { status: string; reconcile_from_status: string | null; error_code: string | null } {
  const db = CatalogDb.open(tenantDir);
  try {
    const row = db.db.prepare("SELECT status, reconcile_from_status, error_code FROM asset_jobs WHERE id = ?").get(jobId) as any;
    return { status: row.status, reconcile_from_status: row.reconcile_from_status ?? null, error_code: row.error_code ?? null };
  } finally {
    db.close();
  }
}

describe("Phase 2C cutover 狀態與預設（pre-cutover 不變）", () => {
  it("預設 pre-cutover：沒有 state 檔、flag off 仍走舊權威、legacy DTO 標 authority_source=legacy_authority", async () => {
    const f = setup();
    expect(readBotCutoverState(f.tenantsRoot).active).toBe(false);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(false);
    expect(isBotRouterActiveForDeps({ botRouterEnabled: false, tenantsRoot: f.tenantsRoot })).toBe(false);
    expect(isBotRouterActiveForDeps({ botRouterEnabled: true, tenantsRoot: f.tenantsRoot })).toBe(true);
    const app = makeApp(f, { flag: false });
    const ctx = await getContext(app, TEAM_COPY_QUERY);
    expect(ctx.status).toBe(200);
    expect(ctx.body.scope.scopeVersion).toBe(2);
    expect(ctx.body.snapshot.assistant_model.model).toBe("m-primary");
    expect(ctx.body.snapshot.assistant_model.authority_source).toBe("legacy_authority");
    expect(ctx.body.snapshot.role_execution_model.model).toBe("m-chat");
    expect(ctx.body.snapshot.role_execution_model.authority_source).toBe("legacy_authority");
  });

  it("apply 未明確 confirm → 拒絕且零副作用（不建 .bot-cutover）", () => {
    const f = setup();
    expect(() =>
      applyBotCutover({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath, confirm: false }),
    ).toThrowError(BotCutoverError);
    expect(fs.existsSync(path.join(f.tenantsRoot, ".bot-cutover"))).toBe(false);
  });
});

describe("Phase 2C cutover 前置檢查（fail closed、零副作用）", () => {
  it("projection drift → PROJECTION_DRIFT／BOT_QUARANTINED；apply 失敗不留 state 或備份", () => {
    const f = setup();
    // 舊權威改動但未重建投影 → drift
    writeTenantRoleOverride(f.tenantsRoot, "demo-tenant", "copywriter", {
      provider: "custom-openai",
      model: "m-exec",
      thinking: "off",
    });
    const check = checkBotCutoverReadiness({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
    });
    expect(check.ok).toBe(false);
    expect(check.blockers.some((b) => b.code === "PROJECTION_DRIFT" || b.code === "BOT_QUARANTINED")).toBe(true);
    prepareCutover(f);
    expect(() => applyCutover(f)).toThrowError(BotCutoverError);
    expect(fs.existsSync(botCutoverStatePath(f.tenantsRoot))).toBe(false);
    expect(fs.existsSync(path.join(f.tenantsRoot, ".bot-cutover", "backups"))).toBe(false);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(false);
  });

  it("pending_rebuild、inventory 缺漏、in-flight 付費 job、舊 pending proposal 各自阻擋", () => {
    const f = setup();
    // pending_rebuild marker
    const markerDir = path.join(f.tenantDir, "overrides", "bots", botIdSafeDir("role:copywriter"));
    fs.writeFileSync(path.join(markerDir, "projection_state.json"), JSON.stringify({ state: "pending_rebuild" }), "utf8");
    let check = checkBotCutoverReadiness({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath });
    expect(check.blockers.some((b) => b.code === "PROJECTION_PENDING_REBUILD")).toBe(true);
    fs.rmSync(path.join(markerDir, "projection_state.json"), { force: true });
    // inventory 缺漏
    const inv = path.join(f.tenantDir, "overrides", "bots", "inventory.json");
    const invBackup = fs.readFileSync(inv, "utf8");
    fs.rmSync(inv, { force: true });
    check = checkBotCutoverReadiness({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath });
    expect(check.blockers.some((b) => b.code === "INVENTORY_MISSING")).toBe(true);
    fs.writeFileSync(inv, invBackup, "utf8");
    // in-flight paid job
    const jobId = createJob(f.tenantDir, { status: "generated", key: "p2c-check-job" });
    check = checkBotCutoverReadiness({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath });
    expect(check.ok).toBe(false);
    expect(check.blockers.some((b) => b.code === "IN_FLIGHT_ASSET_JOBS")).toBe(true);
    expect(check.in_flight_jobs.some((j) => j.job_id === jobId)).toBe(true);
    // pending legacy proposals
    check = checkBotCutoverReadiness({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
      pendingLegacyProposals: 2,
    });
    expect(check.blockers.some((b) => b.code === "PENDING_LEGACY_PROPOSALS")).toBe(true);
    // apply 仍 fail closed 且零副作用（除明確 cutoff marker 外不寫 state／不動 job）
    prepareCutover(f);
    expect(() => applyCutover(f)).toThrowError(BotCutoverError);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(false);
    expect(fs.existsSync(path.join(f.tenantsRoot, ".bot-cutover", "backups"))).toBe(false);
    expect(jobStatus(f.tenantDir, jobId).status).toBe("generated");
  });

  it("備份含疑似憑證 → 拒絕（BACKUP_CONTAINS_SECRET），apply 零副作用", () => {
    const f = setup();
    fs.mkdirSync(path.join(f.tenantDir, "overrides", "roles", "note-secret"), { recursive: true });
    fs.writeFileSync(
      path.join(f.tenantDir, "overrides", "roles", "note-secret", "leak.yaml"),
      "api_key: sk-should-not-be-backed-up\n",
      "utf8",
    );
    expect(() =>
      createBotCutoverBackup({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath }),
    ).toThrowError(BotCutoverError);
    prepareCutover(f);
    expect(() => applyCutover(f)).toThrowError(BotCutoverError);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(false);
    expect(fs.existsSync(path.join(f.tenantsRoot, ".bot-cutover", "backups"))).toBe(false);
  });
});

describe("Phase 2C 成功 cutover（state／backup／audit）與 H1–H3", () => {
  it("apply 寫入並驗證 marker、備份 manifest 可驗、稽核落盤；cutover 後 flag off 也唯讀 bot store", async () => {
    const f = setup();
    const applied = applyCutover(f);
    expect(applied.state.status).toBe("cutover");
    expect(applied.state.authority).toBe("bot_store");
    expect(applied.state.legacy_authority).toBe("readonly_backup");
    expect(applied.state.decisions.D10).toBe("approved");
    const stateRead = readBotCutoverState(f.tenantsRoot);
    expect(stateRead.active).toBe(true);
    expect(stateRead.valid).toBe(true);
    const manifest = verifyBotCutoverBackup(applied.backup.backup_dir, applied.state.manifest_sha256);
    expect(manifest.tenants).toEqual(["demo-tenant"]);
    expect(manifest.assistant_model).toEqual({ provider: "custom-openai", model: "m-primary", thinking: "off" });
    // 備份不含 credentials、且 manifest 不列 config 檔
    expect(manifest.files.some((file) => /credential|\.env/i.test(file.rel))).toBe(false);
    expect(fs.readdirSync(applied.backup.backup_dir).join(",")).not.toContain("credentials");
    // 稽核：檔案與 per-tenant bot_audit_log
    const auditText = fs.readFileSync(botCutoverAuditPath(f.tenantsRoot), "utf8");
    expect(auditText).toContain("cutover_applied");
    const db = new DatabaseSync(path.join(f.tenantDir, "assets", "catalog.db"));
    try {
      const rows = db.prepare("SELECT * FROM bot_audit_log WHERE action = 'bot_cutover_applied'").all() as any[];
      expect(rows.length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
    // H3：cutover 後 flag off 仍走 bot-aware（不讀舊模型）
    expect(isBotRouterActiveForDeps({ botRouterEnabled: false, tenantsRoot: f.tenantsRoot })).toBe(true);
    const app = makeApp(f, { flag: false });
    const ctx = await getContext(app, TEAM_COPY_QUERY);
    expect(ctx.status).toBe(200);
    expect(ctx.body.scope.scopeVersion).toBe(2);
    expect(ctx.body.bot?.id).toBe("workspace-assistant");
    expect(ctx.body.snapshot.assistant_model.authority_source).toBe("bot_store");
    expect(ctx.body.snapshot.role_execution_model.authority_source).toBe("bot_store");
    // H1：舊 DTO 必填欄位仍在
    expect(ctx.body.snapshot).toMatchObject({
      role_id: "copywriter",
      role_name: expect.any(String),
      actor_type: "role",
      page: "team",
      assistant_model: expect.any(Object),
      role_execution_model: expect.any(Object),
      locked_truths: expect.any(Array),
      hard_boundaries: expect.any(Array),
      active_skills: expect.any(Array),
      allowed_tools: expect.any(Array),
      allowed_proposal_kinds: expect.any(Array),
      available_actions: expect.any(Array),
      advisory_only: expect.any(Boolean),
      quick_prompts: expect.any(Array),
    });
    // bot snapshot 標示 bot_store 權威
    const botRes = await app.request(`/api/bots/${encodeURIComponent("role:copywriter")}?tenant=demo-tenant`);
    const botBody = await json(botRes);
    expect(botRes.status).toBe(200);
    expect(botBody.bot.projection).toBe("bot_store");
  });

  it("H3：cutover 後改舊 config assistant_model 不影響 legacy API；移除 bot binding → 舊 API 也 fail closed", async () => {
    const f = setup();
    applyCutover(f);
    // 透過 bot store 改 workspace-assistant（cutover 後唯一權威）
    writeTenantBotStoreModel({
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      botId: "workspace-assistant",
      patch: { model_binding: { provider: "custom-openai", model: "m-role", thinking: "off" } },
    });
    // 偷改舊 config assistant_model（cutover 後不再是權威）
    const cfg = fs.readFileSync(f.configPath, "utf8");
    expect(cfg).toContain("model: m-primary");
    fs.writeFileSync(f.configPath, cfg.replace("model: m-primary", "model: m-exec"), "utf8");
    const app = makeApp(f, { flag: false });
    const ctx = await getContext(app, TEAM_COPY_QUERY);
    expect(ctx.status).toBe(200);
    expect(ctx.body.snapshot.assistant_model.model).toBe("m-role");
    // 移除 bot binding（刪 tenant override；base workspace-assistant 沒有 binding）→ 舊 API fail closed
    fs.rmSync(tenantBotOverridePath(f.tenantDir, "workspace-assistant"), { force: true });
    const broken = await getContext(app, TEAM_COPY_QUERY);
    expect(broken.status).toBe(409);
    expect(broken.body.code).toBe("BOT_MODEL_NOT_CONFIGURED");
  });

  it("H2：bot-aware context 缺 botId 400；/api/bots 缺 tenant 400", async () => {
    const f = setup();
    applyCutover(f);
    const app = makeApp(f, { flag: false });
    const res = await app.request(`/api/harness/v2/bot/context?${new URLSearchParams(TEAM_COPY_QUERY).toString()}`);
    expect(res.status).toBe(400);
    expect((await json(res)).code).toBe("INVALID_BOT_ID");
    const botsRes = await app.request("/api/bots");
    expect(botsRes.status).toBe(400);
  });
});

describe("Phase 2C cutover 後寫入委託 bot store（單一權威，不雙寫舊 YAML）", () => {
  it("Team PATCH role model → 只寫 bot store；舊 role YAML 不變；舊角色列表／context 讀 bot store", async () => {
    const f = setup();
    applyCutover(f);
    const app = makeApp(f, { flag: false });
    const roleOverridePath = path.join(f.tenantDir, "overrides", "roles", "copywriter", "profile.override.yaml");
    const beforeYaml = fs.readFileSync(roleOverridePath, "utf8");
    expect(beforeYaml).toContain("model: m-chat");
    const patched = await patchRole(app, "copywriter", {
      tenant: "demo-tenant",
      patch: { model_binding: { provider: "custom-openai", model: "m-exec", thinking: "high" } },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.model_authority.source).toBe("bot_store");
    expect(patched.body.role.model_binding.model).toBe("m-exec");
    expect(patched.body.role.model_binding_source).toBe("bot_store");
    // 舊 role YAML 未被寫入（不雙寫）
    expect(fs.readFileSync(roleOverridePath, "utf8")).toBe(beforeYaml);
    // bot store 收到
    const entry = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId: "role:copywriter" });
    expect(entry && entry.available && entry.bot.config.model_binding?.model).toBe("m-exec");
    // 舊 headless／context 都讀 bot store
    const ctx = await getContext(app, TEAM_COPY_QUERY);
    expect(ctx.status).toBe(200);
    expect(ctx.body.snapshot.role_execution_model.model).toBe("m-exec");
    expect(ctx.body.snapshot.role_execution_model.model_source).toBe("bot_primary");
    // Team UI 重新讀 detail 時也必須看到 bot store 現值（不能退回舊 YAML null，否則顯示未設定）。
    const detailAfter = await json(await app.request("/api/roles/detail?tenant=demo-tenant&ref=copywriter"));
    expect(detailAfter.role.model_binding?.model).toBe("m-exec");
    expect(detailAfter.role.model_binding_source).toBe("bot_store");
    const listAfter = await json(await app.request("/api/roles?tenant=demo-tenant"));
    expect(listAfter.roles.find((r: any) => r.ref === "copywriter")?.model_binding?.model).toBe("m-exec");
    // 舊 role 寫入+投影交易在 cutover 後一律拒絕（不得覆寫 bot store）
    expect(() =>
      writeTenantRoleWithProjection({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        tenant: "demo-tenant",
        roleRef: "copywriter",
        authorityPath: roleOverridePath,
        writeAuthority: () => {
          throw new Error("should not reach");
        },
      }),
    ).toThrowError(/cutover/);
  });

  it("composer／assistant model（model-slots、workspace-assistant/model）→ 只寫 workspace-assistant bot store", async () => {
    const f = setup();
    applyCutover(f);
    const app = makeApp(f, { flag: false });
    const cfgBefore = fs.readFileSync(f.configPath, "utf8");
    expect(cfgBefore).toContain("model: m-primary");
    const slots = await putModelSlots(app, {
      assistant_model: { provider: "custom-openai", model: "m-role", thinking: "off" },
    });
    expect(slots.status).toBe(200);
    expect(slots.body.authority).toBe("bot_store");
    expect(slots.body.bots[0].model_binding.model).toBe("m-role");
    // 舊 config assistant_model 未被改寫（不雙寫）
    expect(fs.readFileSync(f.configPath, "utf8")).toBe(cfgBefore);
    const ctx = await getContext(app, TEAM_COPY_QUERY);
    expect(ctx.body.snapshot.assistant_model.model).toBe("m-role");
    expect(ctx.body.snapshot.assistant_model.authority_source).toBe("bot_store");
    // /api/bots/workspace-assistant/model（cutover 後）→ bot store（允許 purpose_overrides）
    const ws = await putBotModel(app, "workspace-assistant", {
      tenant: "demo-tenant",
      model_binding: { provider: "custom-openai", model: "m-review", thinking: "off" },
      purpose_overrides: { chat: { provider: "custom-openai", model: "m-stage", thinking: "off" } },
    });
    expect(ws.status).toBe(200);
    expect(ws.body.source).toBe("bot_store");
    expect(ws.body.purpose_overrides.chat.model).toBe("m-stage");
    expect(fs.readFileSync(f.configPath, "utf8")).toBe(cfgBefore);
    const ctx2 = await getContext(app, TEAM_COPY_QUERY);
    expect(ctx2.body.snapshot.assistant_model.model).toBe("m-stage");
  });

  it("PUT /api/bots/role:copywriter 樂觀鎖：成功寫 bot store、錯誤 sha 409、正確 sha 可再寫", async () => {
    const f = setup();
    applyCutover(f);
    const app = makeApp(f, { flag: false });
    const first = await putBot(app, "role:copywriter", {
      tenant: "demo-tenant",
      model_binding: { provider: "custom-openai", model: "m-stage", thinking: "off" },
    });
    expect(first.status).toBe(200);
    expect(first.body.source).toBe("bot_store");
    expect(first.body.model_binding.model).toBe("m-stage");
    const sha = first.body.override_sha256 as string;
    expect(sha).toBe(readBotStoreOverrideSha(f.tenantDir, "role:copywriter"));
    const conflict = await putBot(app, "role:copywriter", {
      tenant: "demo-tenant",
      expected_sha256: "0".repeat(64),
      model_binding: { provider: "custom-openai", model: "m-review" },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("BOT_OPTIMISTIC_LOCK_CONFLICT");
    const second = await putBot(app, "role:copywriter", {
      tenant: "demo-tenant",
      expected_sha256: sha,
      model_binding: { provider: "custom-openai", model: "m-review" },
    });
    expect(second.status).toBe(200);
    expect(second.body.model_binding.model).toBe("m-review");
    // 不可改其他欄位（不得繞過 Router 改權限）
    const forbidden = await putBot(app, "role:copywriter", {
      tenant: "demo-tenant",
      capabilities: { tools: ["bash"] },
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe("BOT_NOT_OVERRIDABLE");
  });

  it("舊 proposal（update_role_model_binding／update_assistant_model）在 cutover 後委託 bot store，不寫舊 YAML/config", async () => {
    const f = setup();
    applyCutover(f);
    const responder = async (input: { message?: string }) => ({
      reply: "已提案",
      proposal: input.message?.includes("角色")
        ? {
            kind: "update_role_model_binding",
            title: "更新角色模型",
            payload: { provider: "custom-openai", model: "m-exec", thinking: "off" },
          }
        : {
            kind: "update_assistant_model",
            title: "更新助理模型",
            payload: { provider: "custom-openai", model: "m-role", thinking: "off" },
          },
    });
    const app = makeApp(f, { flag: false, responder });
    // model-slots 不在這測；用 team/role proposal + bot-aware context（cutover 後 flag off 自動 bot-aware）
    const roleCtx = await getContext(app, TEAM_COPY_QUERY);
    expect(roleCtx.status).toBe(200);
    const roleChat = await postChat(app, {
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
      sourceScope: roleCtx.body.scope,
      contextKey: roleCtx.body.contextKey,
    });
    expect(roleChat.status).toBe(200);
    expect(roleChat.body.proposal?.kind).toBe("update_role_model_binding");
    // durable bot_proposals：cutover 後提案同時落地（proposal_id 與 legacy pending 一致）。
    {
      const db = CatalogDb.open(f.tenantDir);
      try {
        const row = db.db
          .prepare("SELECT * FROM bot_proposals WHERE proposal_id = ?")
          .get(roleChat.body.proposal.proposalId) as Record<string, unknown> | undefined;
        expect(row).toBeTruthy();
        expect(row?.kind).toBe("update_role_model_binding");
        expect(String(row?.effective_bot_digest ?? "").length).toBeGreaterThan(0);
      } finally {
        db.close();
      }
    }
    expect(
      (
        await confirmDurableProposal(
          app,
          "workspace-assistant",
          roleChat.body.proposal.proposalId,
        )
      ).status,
    ).toBe(200);
    const roleApply = await postApply(app, {
      scopeVersion: 2,
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/team",
      roleIntent: "copywriter",
      campaignId: "camp-1",
      stageId: "S3_COPY",
      mode: "intel",
      sourceScope: roleCtx.body.scope,
      contextKey: roleCtx.body.contextKey,
      proposalId: roleChat.body.proposal.proposalId,
      target: roleChat.body.proposal.target,
      operator: "owner-1",
    });
    expect(roleApply.status).toBe(200);
    expect(roleApply.body.result.source).toBe("bot_store");
    expect(roleApply.body.result.model_binding.model).toBe("m-exec");
    const roleOverridePath = path.join(f.tenantDir, "overrides", "roles", "copywriter", "profile.override.yaml");
    expect(fs.readFileSync(roleOverridePath, "utf8")).toContain("model: m-chat");
    // assistant proposal（setup page）
    const setupCtx = await getContext(app, { tenant: "demo-tenant", page: "/setup" });
    expect(setupCtx.status).toBe(200);
    const setupChat = await postChat(app, {
      scopeVersion: 2,
      tenant: "demo-tenant",
      page: "/setup",
      message: "請把助理模型改一下",
      history: [],
      sourceScope: setupCtx.body.scope,
      contextKey: setupCtx.body.contextKey,
    });
    expect(setupChat.status).toBe(200);
    expect(setupChat.body.proposal?.kind).toBe("update_assistant_model");
    expect(
      (
        await confirmDurableProposal(
          app,
          "workspace-assistant",
          setupChat.body.proposal.proposalId,
        )
      ).status,
    ).toBe(200);
    const setupApply = await postApply(app, {
      scopeVersion: 2,
      tenant: "demo-tenant",
      page: "/setup",
      sourceScope: setupCtx.body.scope,
      contextKey: setupCtx.body.contextKey,
      proposalId: setupChat.body.proposal.proposalId,
      target: setupChat.body.proposal.target,
      operator: "owner-1",
    });
    expect(setupApply.status).toBe(200);
    expect(setupApply.body.result.source).toBe("bot_store");
    expect(setupApply.body.result.assistant_model.model).toBe("m-role");
    expect(fs.readFileSync(f.configPath, "utf8")).toContain("model: m-primary");
    const wsEntry = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId: "workspace-assistant" });
    expect(wsEntry && wsEntry.available && wsEntry.bot.config.model_binding?.model).toBe("m-role");
  });

  it("cutover 後建立 custom role：role profile 不含 model_binding、binding 落 bot store，bot 可用", async () => {
    const f = setup();
    applyCutover(f);
    const app = makeApp(f, { flag: false });
    const res = await app.request("/api/roles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        slug: "custom-p2c",
        display_name: "自訂 P2C",
        schema: "copy_bundle.schema.json",
        model_binding: { provider: "custom-openai", model: "m-custom", thinking: "off" },
      }),
    });
    const body = await json(res);
    expect(res.status).toBe(200);
    const profileFile = path.join(f.tenantDir, "overrides", "roles", "custom-p2c", "profile.yaml");
    const profile = parseYaml(fs.readFileSync(profileFile, "utf8")) as Record<string, unknown>;
    expect(profile.model_binding).toBeUndefined();
    const entry = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId: "role:custom-p2c" });
    expect(entry && entry.available && entry.bot.config.model_binding?.model).toBe("m-custom");
  });
});

describe("Phase 2C H9：legacy pending registry 實際阻擋／cutoff → LEGACY_CUTOFF", () => {
  it("pending registry 被 check/apply 實際看到；cutoff 封存後舊 pending 409 LEGACY_CUTOFF、缺失 proposal 也是 LEGACY_CUTOFF", async () => {
    const f = setup();
    const responder = async () => ({
      reply: "已準備角色模型提案",
      proposal: {
        kind: "update_role_model_binding",
        title: "更新角色模型",
        payload: { provider: "custom-openai", model: "m-exec", thinking: "off" },
      },
    });
    const app = makeApp(f, { flag: false, responder });
    const ctx = await getContext(app, TEAM_COPY_QUERY);
    expect(ctx.status).toBe(200);
    expect(ctx.body.snapshot.role_execution_model.model).toBe("m-chat");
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
    expect(chat.status).toBe(200);
    expect(chat.body.proposal?.kind).toBe("update_role_model_binding");
    const proposalId = chat.body.proposal.proposalId as string;
    // durable registry 立即看得到（不依賴手填數字）
    const pendingBefore = listLegacyPendingProposals(f.tenantsRoot);
    expect(pendingBefore.ids).toContain(proposalId);
    const blocked = checkBotCutoverReadiness({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.blockers.some((b) => b.code === "PENDING_LEGACY_PROPOSALS")).toBe(true);
    // 未 cutoff → apply 直接拒絕（PREPARING_REQUIRED），零寫入
    expect(() =>
      applyBotCutover({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        configPath: f.configPath,
        confirm: true,
      }),
    ).toThrowError(/cutoff/);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(false);
    // cutoff：寫 preparing marker（新 epoch）＋封存舊 pending
    const cutoffResult = prepareCutover(f);
    expect(cutoffResult.archived_pending).toContain(proposalId);
    expect(listLegacyPendingProposals(f.tenantsRoot).count).toBe(0);
    expect(checkBotCutoverReadiness({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath }).ok).toBe(true);
    // 舊 pending 在 cutoff 後（甚至 cutover 前）即失效：apply 回 LEGACY_CUTOFF（不是 PROPOSAL_NOT_FOUND／CUTOVER_FROZEN）
    const applyBase = {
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
      proposalId,
      target: chat.body.proposal.target,
    };
    const cutoffApply = await postApply(app, applyBase);
    expect(cutoffApply.status).toBe(409);
    expect(cutoffApply.body.code).toBe("LEGACY_CUTOFF");
    // 完成 cutover
    const applied = applyBotCutover({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
      confirm: true,
    });
    expect(applied.state.status).toBe("cutover");
    const legacy = await postApply(app, applyBase);
    expect(legacy.status).toBe(409);
    expect(legacy.body.code).toBe("LEGACY_CUTOFF");
    const roleOverridePath = path.join(f.tenantDir, "overrides", "roles", "copywriter", "profile.override.yaml");
    expect(fs.readFileSync(roleOverridePath, "utf8")).toContain("model: m-chat");
    const missing = await postApply(app, { ...applyBase, proposalId: "hpr_does_not_exist" });
    expect(missing.status).toBe(409);
    expect(missing.body.code).toBe("LEGACY_CUTOFF");
  });

  it("第二個 process 仍有 pending（registry 有檔）→ 不得 cutover；cutoff 後新注入 pending → apply recheck 拒絕且零 state", () => {
    const f = setup();
    registerLegacyPendingProposal(f.tenantsRoot, "hpr_other_process_pending", { kind: "update_role_model_binding" });
    const check = checkBotCutoverReadiness({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath });
    expect(check.ok).toBe(false);
    expect(check.legacy_pending_ids).toContain("hpr_other_process_pending");
    expect(check.blockers.some((b) => b.code === "PENDING_LEGACY_PROPOSALS")).toBe(true);
    const cutoff = prepareCutover(f);
    expect(cutoff.archived_pending).toContain("hpr_other_process_pending");
    // cutoff 後又冒出新的 pending（模擬繞過正常入口注入）→ apply 必須拒絕
    registerLegacyPendingProposal(f.tenantsRoot, "hpr_injected_after_cutoff", { kind: "update_role_model_binding" });
    const checkInjected = checkBotCutoverReadiness({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath });
    expect(checkInjected.ok).toBe(false);
    expect(checkInjected.legacy_pending_ids).toEqual(["hpr_injected_after_cutoff"]);
    expect(() =>
      applyBotCutover({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        configPath: f.configPath,
        confirm: true,
      }),
    ).toThrowError(BotCutoverError);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(false);
    expect(fs.existsSync(path.join(f.tenantsRoot, ".bot-cutover", "backups"))).toBe(false);
    // 清除後可完成
    cutoffLegacyProposalsForCutover({ tenantsRoot: f.tenantsRoot, operator: "phase2c-test" });
    const applied = applyBotCutover({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
      confirm: true,
    });
    expect(applied.state.status).toBe("cutover");
  });
});

describe("Phase 2C H5–H7：in-flight asset jobs drain／reconcile／恢復重驗", () => {
  it("drain：所有非終態 → needs_reconcile；終態不變；冪等可重入", () => {
    const f = setup();
    const statuses: AssetJobStatus[] = ["planned", "staged", "generated", "qa", "committed", "failed", "cancelled", "quarantined"];
    const ids: Record<string, string> = {};
    for (const status of statuses) {
      ids[status] = createJob(f.tenantDir, { status, key: `p2c-drain-${status}` });
    }
    cutoffLegacyProposalsForCutover({ tenantsRoot: f.tenantsRoot });
    const first = drainBotCutoverInFlightJobs({ tenantsRoot: f.tenantsRoot, now: "2026-12-26T00:00:00.000Z" });
    const drainedIds = first.jobs.map((j) => j.job_id).sort();
    expect(drainedIds).toEqual(
      ["planned", "staged", "generated", "qa"].map((s) => ids[s]).sort(),
    );
    for (const status of ["planned", "staged", "generated", "qa"]) {
      const row = jobStatus(f.tenantDir, ids[status]!);
      expect(row.status).toBe("needs_reconcile");
      expect(row.reconcile_from_status).toBe(status);
      expect(row.error_code).toBe("CUTOVER_NEEDS_RECONCILE");
    }
    for (const status of ["committed", "failed", "cancelled", "quarantined"]) {
      expect(jobStatus(f.tenantDir, ids[status]!).status).toBe(status);
    }
    const second = drainBotCutoverInFlightJobs({ tenantsRoot: f.tenantsRoot });
    expect(second.total).toBe(0);
  });

  it("H5：check 遇未 drain 的 in-flight job 阻擋；--drain apply 標 needs_reconcile 後才切換；cutover 後不得自動續跑", async () => {
    const f = setup();
    const qaJob = createJob(f.tenantDir, { status: "qa", key: "p2c-apply-qa" });
    expect(() => applyCutover(f)).toThrowError(BotCutoverError);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(false);
    expect(jobStatus(f.tenantDir, qaJob).status).toBe("qa");
    const applied = applyCutover(f, { drain: true });
    expect(applied.drain.total).toBe(1);
    expect(jobStatus(f.tenantDir, qaJob).status).toBe("needs_reconcile");
    expect(jobStatus(f.tenantDir, qaJob).reconcile_from_status).toBe("qa");
    // runAssetGenerationJob 對 needs_reconcile 只回報，不呼叫 adapter、不 QA、不 commit
    let adapterCalls = 0;
    const adapter: any = {
      name: "mock-adapter",
      capabilities: { operations: ["text_to_image"] },
      estimateCost: () => 0.1,
      execute: async () => {
        adapterCalls += 1;
        throw new Error("must not be called");
      },
    };
    const db = CatalogDb.open(f.tenantDir);
    try {
      const storedBinding = {
        profileId: "content-collab",
        profileRevision: 1,
        routeFingerprint: "fp-pre-cutover",
        sourceScope: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-1" },
        writeTarget: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-1" },
      };
      const run = await runAssetGenerationJob({
        db,
        tenantDir: f.tenantDir,
        jobId: qaJob,
        adapter,
        routeBinding: storedBinding,
        refreshRouteBinding: () => storedBinding,
      });
      expect(run.outcome).toBe("needs_reconcile");
      expect(adapterCalls).toBe(0);
    } finally {
      db.close();
    }
  });

  it("H6：generated/qa 遇 route（指紋 domain／digest）改變 → 不得沿用舊 job commit；恢復必須重驗當前 route／成本／確認", () => {
    const f = setup();
    const qaJob = createJob(f.tenantDir, { status: "qa", key: "p2c-h6-qa", routeFingerprint: "fp-old-domain" });
    const generatedJob = createJob(f.tenantDir, { status: "generated", key: "p2c-h6-generated", routeFingerprint: "fp-old-domain" });
    applyCutover(f, { drain: true });
    const adapter: any = {
      name: "mock-adapter",
      capabilities: { operations: ["text_to_image"] },
      estimateCost: () => 0.1,
      execute: async () => {
        throw new Error("must not be called");
      },
    };
    const db = CatalogDb.open(f.tenantDir);
    try {
      const stored = {
        profileId: "content-collab",
        profileRevision: 1,
        sourceScope: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-1" },
        writeTarget: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-1" },
      };
      // 當前 route 已變（cutover 後 bot-aware fingerprint domain 不同）
      const changedRoute = { ...stored, routeFingerprint: "fp-new-bot-domain" };
      for (const jobId of [qaJob, generatedJob]) {
        expect(() =>
          resumeAssetJobAfterCutoverReconcile({
            db,
            tenantDir: f.tenantDir,
            jobId,
            currentRouteBinding: changedRoute,
            confirmed: true,
            adapter,
          }),
        ).toThrowError(/Harness route/);
        expect(jobStatus(f.tenantDir, jobId).status).toBe("needs_reconcile");
      }
      // 未重新確認 → 拒絕
      const sameRoute = { ...stored, routeFingerprint: "fp-old-domain" };
      expect(() =>
        resumeAssetJobAfterCutoverReconcile({
          db,
          tenantDir: f.tenantDir,
          jobId: qaJob,
          currentRouteBinding: sameRoute,
          confirmed: false,
          adapter,
        }),
      ).toThrowError(/重新確認/);
      // 成本上限不足 → 需重新確認更高上限
      expect(() =>
        resumeAssetJobAfterCutoverReconcile({
          db,
          tenantDir: f.tenantDir,
          jobId: qaJob,
          currentRouteBinding: sameRoute,
          confirmed: true,
          adapter,
          reconfirmedCostLimitUsd: 0.01,
        }),
      ).toThrowError(/超過/);
      // 以當前 route（相同）＋成本確認重新驗證後才可還原到 qa；後續仍由 runAssetGenerationJob 每步重驗
      const reopened = resumeAssetJobAfterCutoverReconcile({
        db,
        tenantDir: f.tenantDir,
        jobId: qaJob,
        currentRouteBinding: sameRoute,
        confirmed: true,
        adapter,
      });
      expect(reopened.outcome).toBe("reopened");
      expect(reopened.from_status).toBe("qa");
      expect(jobStatus(f.tenantDir, qaJob).status).toBe("qa");
      expect(jobStatus(f.tenantDir, qaJob).reconcile_from_status).toBeNull();
    } finally {
      db.close();
    }
  });

  it("H7：generating 中斷（付費結果未知）→ 不得自動重呼叫 provider；needs_reconcile 恢復被拒", () => {
    const f = setup();
    const generatingJob = createJob(f.tenantDir, { status: "generating", key: "p2c-h7-generating" });
    applyCutover(f, { drain: true });
    expect(jobStatus(f.tenantDir, generatingJob).status).toBe("needs_reconcile");
    expect(jobStatus(f.tenantDir, generatingJob).reconcile_from_status).toBe("generating");
    const adapter: any = {
      name: "mock-adapter",
      capabilities: { operations: ["text_to_image"] },
      estimateCost: () => 0.1,
      execute: async () => {
        throw new Error("must not be called");
      },
    };
    const db = CatalogDb.open(f.tenantDir);
    try {
      expect(() =>
        resumeAssetJobAfterCutoverReconcile({
          db,
          tenantDir: f.tenantDir,
          jobId: generatingJob,
          currentRouteBinding: {
            profileId: "content-collab",
            profileRevision: 1,
            routeFingerprint: "fp-pre-cutover",
            sourceScope: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-1" },
            writeTarget: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-1" },
          },
          confirmed: true,
          adapter,
        }),
      ).toThrowError(/不得自動重呼叫 provider/);
      expect(jobStatus(f.tenantDir, generatingJob).status).toBe("needs_reconcile");
    } finally {
      db.close();
    }
  });
});

describe("Phase 2C H8：反向遷移（顯式停寫、阻擋 in-flight、divergence fail closed、備份恢復、稽核）", () => {
  it("未 confirm 拒絕；in-flight／needs_reconcile 付費 job 阻擋；分歧預設 REVERSE_DIVERGED；明確 discard 才還原並遷移＋seed", () => {
    const f = setup();
    applyCutover(f);
    const roleOverridePath = path.join(f.tenantDir, "overrides", "roles", "copywriter", "profile.override.yaml");
    const originalRoleYaml = fs.readFileSync(roleOverridePath, "utf8");
    const overridePath = tenantBotOverridePath(f.tenantDir, "role:copywriter");
    const overrideBeforeDivergence = fs.readFileSync(overridePath, "utf8");
    // cutover 後改 bot store（造成 divergence：反向遷移預設不得默默覆蓋）
    writeTenantBotStoreModel({
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      botId: "role:copywriter",
      patch: { model_binding: { provider: "custom-openai", model: "m-exec", thinking: "off" } },
    });
    expect(() =>
      reverseBotCutover({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath, confirm: false }),
    ).toThrowError(BotCutoverError);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(true);
    // in-flight paid job（planned）→ 阻擋
    const jobId = createJob(f.tenantDir, { status: "planned", key: "p2c-reverse-block" });
    expect(() =>
      reverseBotCutover({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath, confirm: true }),
    ).toThrowError(/in-flight/);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(true);
    expect(isBotCutoverReversing(f.tenantsRoot)).toBe(false);
    // needs_reconcile（待對帳付費 job）也阻擋
    const drainedJob = createJob(f.tenantDir, { status: "qa", key: "p2c-reverse-block-drained" });
    drainBotCutoverInFlightJobs({ tenantsRoot: f.tenantsRoot });
    expect(jobStatus(f.tenantDir, drainedJob).status).toBe("needs_reconcile");
    expect(() =>
      reverseBotCutover({ registryDir: f.registryDir, tenantsRoot: f.tenantsRoot, configPath: f.configPath, confirm: true }),
    ).toThrowError(/in-flight/);
    // 清除兩 job（取消）
    const db0 = CatalogDb.open(f.tenantDir);
    try {
      db0.updateAssetJob(jobId, { status: "cancelled", finished_at: "2026-12-26T00:00:00.000Z" });
      db0.updateAssetJob(drainedJob, { status: "cancelled", finished_at: "2026-12-26T00:00:00.000Z" });
    } finally {
      db0.close();
    }
    // 分歧（cutover 後模型變更）→ 預設 REVERSE_DIVERGED（fail closed，不覆蓋）
    let diverged: any = null;
    try {
      reverseBotCutover({
        registryDir: f.registryDir,
        tenantsRoot: f.tenantsRoot,
        configPath: f.configPath,
        confirm: true,
        operator: "phase2c-test",
      });
    } catch (error) {
      diverged = error;
    }
    expect(diverged).toBeInstanceOf(BotCutoverError);
    expect(diverged.code).toBe("REVERSE_DIVERGED");
    expect(diverged.detail.changed.some((rel: string) => rel.includes("overrides/bots") && rel.endsWith("bot.override.yaml"))).toBe(true);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(true);
    expect(isBotCutoverReversing(f.tenantsRoot)).toBe(false);
    expect(fs.readFileSync(overridePath, "utf8")).toBe(
      fs.readFileSync(overridePath, "utf8"),
    );
    expect(fs.readFileSync(roleOverridePath, "utf8")).toBe(originalRoleYaml);
    const stillCutover = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId: "role:copywriter" });
    expect(stillCutover && stillCutover.available && stillCutover.bot.config.model_binding?.model).toBe("m-exec");
    expect(fs.readFileSync(overridePath, "utf8")).not.toBe(overrideBeforeDivergence);
    // 明確 discardCutoverChanges=true → 還原備份＋遷移＋seed
    const reversed = reverseBotCutover({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
      confirm: true,
      operator: "phase2c-test",
      discardCutoverChanges: true,
    });
    expect(reversed.removed_state).toBe(true);
    expect(reversed.restored_files).toBeGreaterThan(0);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(false);
    expect(isBotCutoverReversing(f.tenantsRoot)).toBe(false);
    expect(fs.existsSync(botCutoverStatePath(f.tenantsRoot))).toBe(false);
    // 舊 role YAML 與 config assistant_model 已從備份恢復
    expect(fs.readFileSync(roleOverridePath, "utf8")).toBe(originalRoleYaml);
    expect(fs.readFileSync(f.configPath, "utf8")).toContain("model: m-primary");
    // bot store 恢復到 cutover 前（projection = m-chat）＋ post-reverse seed 驗證
    expect(reversed.post_reverse_seed?.verified).toBe(true);
    const entry = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId: "role:copywriter" });
    expect(entry && entry.available && entry.bot.config.model_binding?.model).toBe("m-chat");
    // 稽核
    const audit = fs.readFileSync(botCutoverAuditPath(f.tenantsRoot), "utf8");
    expect(audit).toContain("cutover_reversed");
    const db = new DatabaseSync(path.join(f.tenantDir, "assets", "catalog.db"));
    try {
      const rows = db.prepare("SELECT * FROM bot_audit_log WHERE action = 'bot_cutover_reversed'").all() as any[];
      expect(rows.length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it("cutover 後反向遷移不會被 flag off 自動觸發：flag off 在 cutover 期間仍讀 bot store", async () => {
    const f = setup();
    applyCutover(f);
    writeTenantBotStoreModel({
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      botId: "role:copywriter",
      patch: { model_binding: { provider: "custom-openai", model: "m-review", thinking: "off" } },
    });
    const app = makeApp(f, { flag: false });
    const ctx = await getContext(app, TEAM_COPY_QUERY);
    expect(ctx.status).toBe(200);
    expect(ctx.body.snapshot.role_execution_model.model).toBe("m-review");
  });
});

function runCutoverCli(
  args: string[],
  env: Record<string, string | undefined> = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const tsxBin = path.join(repoRoot(), "node_modules", ".bin", "tsx");
  const script = path.join(repoRoot(), "scripts", "bot-cutover.ts");
  return new Promise((resolve) => {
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

describe("Phase 2C CLI 安全預設與 H4 old-DB migration", () => {
  it("CLI：未帶確認旗標的 apply 只做唯讀檢查（exit 2、dry_run、零 state／備份）；status 顯示 pre-cutover", async () => {
    const f = setup();
    const base = ["--tenants-root", f.tenantsRoot, "--registry-dir", f.registryDir, "--config", f.configPath];
    const status = await runCutoverCli(["status", ...base], { MANGO_BOT_CUTOVER_CONFIRM: undefined });
    expect(status.code).toBe(0);
    const statusJson = JSON.parse(status.stdout);
    expect(statusJson.mode).toBe("pre-cutover");
    const refused = await runCutoverCli(["apply", ...base], { MANGO_BOT_CUTOVER_CONFIRM: undefined });
    expect(refused.code).toBe(2);
    const refusedJson = JSON.parse(refused.stdout);
    expect(refusedJson.dry_run).toBe(true);
    expect(refusedJson.check.ok).toBe(true);
    expect(fs.existsSync(botCutoverStatePath(f.tenantsRoot))).toBe(false);
    expect(fs.existsSync(path.join(f.tenantsRoot, ".bot-cutover", "backups"))).toBe(false);
    // 有 --confirm-cutover 但缺環境變數也拒絕
    const refused2 = await runCutoverCli(["apply", ...base, "--confirm-cutover"], { MANGO_BOT_CUTOVER_CONFIRM: undefined });
    expect(refused2.code).toBe(2);
    expect(isBotCutoverActive(f.tenantsRoot)).toBe(false);
  }, 30000);

  it("H4：舊 DB（asset_jobs 缺 reconcile_from_status 欄）重開仍可 migration；加欄在 index 之後亦可 drain（不因 index 依賴新欄失敗）", () => {
    const f = setup();
    // 先建 modern DB，再移除新欄模擬 cutover 前的舊 DB fixture
    const jobId = createJob(f.tenantDir, { status: "qa", key: "p2c-h4-job" });
    const dbFile = path.join(f.tenantDir, "assets", "catalog.db");
    const raw = new DatabaseSync(dbFile);
    try {
      raw.exec("ALTER TABLE asset_jobs DROP COLUMN reconcile_from_status");
      const cols = raw.prepare("PRAGMA table_info(asset_jobs)").all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === "reconcile_from_status")).toBe(false);
    } finally {
      raw.close();
    }
    // 重開 CatalogDb → migrateStage4AColumns 先加欄（在 schema/index 建立之後亦可），drain 生效
    const db = CatalogDb.open(f.tenantDir);
    try {
      const cols = db.db.prepare("PRAGMA table_info(asset_jobs)").all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === "reconcile_from_status")).toBe(true);
      const drained = db.drainInFlightAssetJobsForCutover("2026-12-26T00:00:00.000Z");
      expect(drained).toHaveLength(1);
      expect(drained[0]!.job_id).toBe(jobId);
    } finally {
      db.close();
    }
    expect(jobStatus(f.tenantDir, jobId).status).toBe("needs_reconcile");
    expect(jobStatus(f.tenantDir, jobId).reconcile_from_status).toBe("qa");
  });
});

describe("durable bot_proposals API：cutover 後 creation → confirm → apply", () => {
  it("chat 核發的提案落地 bot_proposals；confirm 後 apply 只執行一次，legacy 結果一致", async () => {
    const f = setup();
    applyCutover(f);
    const responder = async () => ({
      reply: "已提案",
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
    expect(chat.status).toBe(200);
    const proposalId = chat.body.proposal.proposalId as string;
    const botPath = `/api/bots/${encodeURIComponent("workspace-assistant")}/proposals/${encodeURIComponent(proposalId)}`;

    const confirmRes = await app.request(`${botPath}/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
    });
    expect(confirmRes.status).toBe(200);
    const confirmed = await json(confirmRes);
    expect(confirmed.proposal.status).toBe("confirmed");

    const applyRes = await app.request(`${botPath}/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
    });
    const applyBody = await json(applyRes);
    expect(applyRes.status).toBe(200);
    expect(applyBody.applied).toBe(true);
    expect(applyBody.proposal.status).toBe("applied");
    const entry = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId: "role:copywriter" });
    expect(entry && entry.available && entry.bot.config.model_binding?.model).toBe("m-exec");

    const replayRes = await app.request(`${botPath}/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
    });
    const replay = await json(replayRes);
    expect(replayRes.status).toBe(200);
    expect(replay.applied).toBe(false);
    expect(replay.already_applied).toBe(true);
  });

  it("apply 重算 current route/state：confirm 後 bot 設定改變 → PROPOSAL_STALE", async () => {
    const f = setup();
    applyCutover(f);
    const responder = async () => ({
      reply: "已提案",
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
    expect(chat.status).toBe(200);
    const proposalId = chat.body.proposal.proposalId as string;
    const botPath = `/api/bots/${encodeURIComponent("workspace-assistant")}/proposals/${encodeURIComponent(proposalId)}`;
    const confirmRes = await app.request(`${botPath}/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
    });
    expect(confirmRes.status).toBe(200);
    writeTenantBotStoreModel({
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      botId: "workspace-assistant",
      patch: { model_binding: { provider: "custom-openai", model: "m-review", thinking: "off" } },
    });
    const applyRes = await app.request(`${botPath}/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
    });
    expect(applyRes.status).toBe(409);
    expect((await json(applyRes)).code).toBe("PROPOSAL_STALE");
  });

  it("legacy apply 不可繞過 durable 狀態：未確認／已拒絕／非 confirmer 全部拒絕且零套用", async () => {
    const f = setup();
    applyCutover(f);
    const responder = async () => ({
      reply: "已提案",
      proposal: {
        kind: "update_role_model_binding",
        title: "更新角色模型",
        payload: { provider: "custom-openai", model: "m-exec", thinking: "off" },
      },
    });
    const app = makeApp(f, { flag: false, responder });
    const ctx = await getContext(app, TEAM_COPY_QUERY);
    expect(ctx.status).toBe(200);
    const chatBody = (message: string) => ({
      scopeVersion: 2,
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/team",
      roleIntent: "copywriter",
      campaignId: "camp-1",
      stageId: "S3_COPY",
      mode: "intel",
      message,
      history: [],
      sourceScope: ctx.body.scope,
      contextKey: ctx.body.contextKey,
    });
    const chat1 = await postChat(app, chatBody("請改角色模型 1"));
    expect(chat1.status).toBe(200);
    const proposal1 = chat1.body.proposal.proposalId as string;
    const applyBody = (proposal: any, extra: Record<string, unknown> = {}) => ({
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
      proposalId: proposal.proposalId,
      target: proposal.target,
      ...extra,
    });
    const unconfirmed = await postApply(app, applyBody(chat1.body.proposal));
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body.code).toBe("PROPOSAL_NOT_CONFIRMED");
    const rejectRes = await app.request(
      `/api/bots/${encodeURIComponent("workspace-assistant")}/proposals/${encodeURIComponent(proposal1)}/reject`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenant: "demo-tenant", rejected_by: "owner-1" }),
      },
    );
    expect(rejectRes.status).toBe(200);
    const rejectedApply = await postApply(app, applyBody(chat1.body.proposal, { operator: "owner-1" }));
    expect(rejectedApply.status).toBe(409);
    expect(rejectedApply.body.code).toBe("PROPOSAL_REJECTED");
    const allowedBefore = loadBotEntry({
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      botId: "role:copywriter",
    });
    expect(allowedBefore && allowedBefore.available && allowedBefore.bot.config.model_binding?.model).not.toBe("m-exec");

    const chat2 = await postChat(app, chatBody("請改角色模型 2"));
    expect(chat2.status).toBe(200);
    const proposal2 = chat2.body.proposal.proposalId as string;
    expect(
      (await confirmDurableProposal(app, "workspace-assistant", proposal2, "owner-1")).status,
    ).toBe(200);
    const wrongOperator = await postApply(
      app,
      applyBody(chat2.body.proposal, { operator: "someone-else" }),
    );
    expect(wrongOperator.status).toBe(403);
    expect(wrongOperator.body.code).toBe("CONFIRMATION_ACTOR_MISMATCH");
    const allowedStill = loadBotEntry({
      registryDir: f.registryDir,
      tenantDir: f.tenantDir,
      botId: "role:copywriter",
    });
    expect(allowedStill && allowedStill.available && allowedStill.bot.config.model_binding?.model).not.toBe("m-exec");
  });

  it("durable 提案缺少 durable row → legacy apply fail closed（PROPOSAL_DURABLE_MISSING）", async () => {
    const f = setup();
    applyCutover(f);
    const responder = async () => ({
      reply: "已提案",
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
      message: "請改角色模型 missing",
      history: [],
      sourceScope: ctx.body.scope,
      contextKey: ctx.body.contextKey,
    });
    expect(chat.status).toBe(200);
    const proposalId = chat.body.proposal.proposalId as string;
    const db = CatalogDb.open(f.tenantDir);
    try {
      db.db.prepare("DELETE FROM bot_proposals WHERE proposal_id = ?").run(proposalId);
    } finally {
      db.close();
    }
    const applied = await postApply(app, {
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
      proposalId,
      target: chat.body.proposal.target,
      operator: "owner-1",
    });
    expect(applied.status).toBe(409);
    expect(applied.body.code).toBe("PROPOSAL_DURABLE_MISSING");
    const entry = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId: "role:copywriter" });
    expect(entry && entry.available && entry.bot.config.model_binding?.model).not.toBe("m-exec");
  });

  it("legacy apply 的 already_applied replay 必補 durable 同步（不重複執行）", async () => {
    const f = setup();
    applyCutover(f);
    const responder = async () => ({
      reply: "已提案",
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
      message: "請改角色模型 replay",
      history: [],
      sourceScope: ctx.body.scope,
      contextKey: ctx.body.contextKey,
    });
    expect(chat.status).toBe(200);
    const proposalId = chat.body.proposal.proposalId as string;
    expect(
      (await confirmDurableProposal(app, "workspace-assistant", proposalId, "owner-1")).status,
    ).toBe(200);
    const body = {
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
      proposalId,
      target: chat.body.proposal.target,
      operator: "owner-1",
    };
    const first = await postApply(app, body);
    expect(first.status).toBe(200);
    expect(first.body.applied).toBe(true);
    const db = CatalogDb.open(f.tenantDir);
    try {
      db.db
        .prepare("UPDATE bot_proposals SET status = 'confirmed', result_json = NULL WHERE proposal_id = ?")
        .run(proposalId);
    } finally {
      db.close();
    }
    const replay = await postApply(app, body);
    expect(replay.status).toBe(200);
    expect(replay.body.already_applied).toBe(true);
    expect(replay.body.applied).toBe(false);
    const db2 = CatalogDb.open(f.tenantDir);
    try {
      const row = db2.db
        .prepare("SELECT status FROM bot_proposals WHERE proposal_id = ?")
        .get(proposalId) as { status?: string } | undefined;
      expect(row?.status).toBe("applied");
    } finally {
      db2.close();
    }
  });

  it("durable apply 在 cutover reversing 期間必須 CUTOVER_FROZEN 且零套用", async () => {
    const f = setup();
    applyCutover(f);
    const responder = async () => ({
      reply: "已提案",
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
      message: "請改角色模型 frozen",
      history: [],
      sourceScope: ctx.body.scope,
      contextKey: ctx.body.contextKey,
    });
    expect(chat.status).toBe(200);
    const proposalId = chat.body.proposal.proposalId as string;
    expect(
      (await confirmDurableProposal(app, "workspace-assistant", proposalId, "owner-1")).status,
    ).toBe(200);
    writeBotCutoverReversing(f.tenantsRoot, { cutover_id: "test-reversing", operator: "owner-1" });
    try {
      const applyRes = await app.request(
        `/api/bots/${encodeURIComponent("workspace-assistant")}/proposals/${encodeURIComponent(proposalId)}/apply`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
        },
      );
      expect(applyRes.status).toBe(409);
      expect((await json(applyRes)).code).toBe("CUTOVER_FROZEN");
    } finally {
      clearBotCutoverReversing(f.tenantsRoot);
    }
    const entry = loadBotEntry({ registryDir: f.registryDir, tenantDir: f.tenantDir, botId: "role:copywriter" });
    expect(entry && entry.available && entry.bot.config.model_binding?.model).not.toBe("m-exec");
  });
});
