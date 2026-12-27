/**
 * High-3：apply「claim→執行」跨 process TOCTOU 修正回歸。
 *
 * 安全性質：preparing／reversing（freeze）期間，durable apply 與 legacy apply 都不得 mutation；
 * freeze marker 只可能出現在 claim 之前（claim 檢查可見）或執行完畢之後，
 * 不可能穿插在執行期間（apply 全程持 deployment lock，marker 寫入需要同一把鎖）。
 *
 * temp tenants / temp registry / mock only；零真實 provider／tenant。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { createUiApp } from "../ui/server";
import {
  clearPendingProposalsForTests,
  setApplyFreezeProbeForTests,
} from "../ui/api/harness-v2-routes";
import { applyBotCutover, cutoffLegacyProposalsForCutover } from "../core/runtime/bot-cutover";
import {
  botCutoverReversingPath,
  writeBotCutoverPreparing,
  writeBotCutoverReversing,
} from "../core/runtime/bot-cutover-state";
import {
  deploymentLockPath,
  withDeploymentLock,
  withDeploymentLockAsync,
} from "../core/runtime/bot-cutover-lock";
import { isProcessLockHeldInThisProcess } from "../core/runtime/process-lock";
import { CatalogDb } from "../core/db/catalog-db";
import { runBotProjectionSeed } from "../core/runtime/bot-projection";
import { saveProviderCredential } from "../core/runtime/credentials-store";
import { tenantBotOverridePath } from "../core/runtime/bot-store-writes";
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
  setApplyFreezeProbeForTests(null);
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

function applyCutover(f: Fixture) {
  cutoffLegacyProposalsForCutover({ tenantsRoot: f.tenantsRoot, operator: "freeze-lock-test" });
  return applyBotCutover({
    registryDir: f.registryDir,
    tenantsRoot: f.tenantsRoot,
    configPath: f.configPath,
    confirm: true,
    operator: "freeze-lock-test",
  });
}

function roleModelResponder(model = "m-exec") {
  return async () => ({
    reply: "準備角色模型提案",
    proposal: {
      kind: "update_role_model_binding",
      title: "更新角色模型",
      payload: { provider: "custom-openai", model, thinking: "off" },
    },
  });
}

function makeApp(f: Fixture, responder?: () => Promise<unknown>) {
  return createUiApp({
    tenantsRoot: f.tenantsRoot,
    registryDir: f.registryDir,
    configPath: f.configPath,
    credentialsPath: f.credentialsPath,
    providerCenterEnv: {},
    serveSpa: false,
    botRouterEnabled: false,
    ...(responder ? { harnessResponder: responder as any } : {}),
  });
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

async function getContext(app: ReturnType<typeof createUiApp>) {
  const res = await app.request(`/api/harness/v2/context?${new URLSearchParams(TEAM_COPY_QUERY).toString()}`);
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

/** 建立 role model 提案（durable）並確認；回傳 apply 所需 payload。 */
async function buildConfirmedRoleProposal(
  app: ReturnType<typeof createUiApp>,
  options: { confirm?: boolean } = {},
): Promise<{ proposalId: string; target: unknown; chatPayload: Record<string, unknown> }> {
  const confirm = options.confirm !== false;
  const ctx = await getContext(app);
  expect(ctx.status).toBe(200);
  const chatPayload: Record<string, unknown> = {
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
  const proposalId = chat.body.proposal.proposalId as string;
  if (!confirm) return { proposalId, target: chat.body.proposal.target, chatPayload };
  const confirmRes = await app.request(
    `/api/bots/${encodeURIComponent("workspace-assistant")}/proposals/${encodeURIComponent(proposalId)}/confirm`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenant: "demo-tenant", confirmed_by: "owner-1" }),
    },
  );
  expect(confirmRes.status).toBe(200);
  return { proposalId, target: chat.body.proposal.target, chatPayload };
}

function proposalStatus(tenantDir: string, proposalId: string): string | null {
  const dbFile = path.join(tenantDir, "assets", "catalog.db");
  if (!fs.existsSync(dbFile)) return null;
  const db = CatalogDb.open(tenantDir);
  try {
    const row = db.db
      .prepare("SELECT status FROM bot_proposals WHERE proposal_id = ?")
      .get(proposalId) as { status: string } | undefined;
    return row?.status ?? null;
  } finally {
    db.close();
  }
}

const tsxBin = (): string => path.join(repoRoot(), "node_modules", ".bin", "tsx");

function runWorker(
  worker: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(tsxBin(), [worker, JSON.stringify(args)], {
      cwd: repoRoot(),
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.on("error", reject);
    child.on("close", () => {
      const lines = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          resolve(JSON.parse(lines[i]!) as Record<string, unknown>);
          return;
        } catch {
          // continue
        }
      }
      reject(new Error(`worker 無 JSON 輸出：${stdout}`));
    });
  });
}

describe("withDeploymentLockAsync（apply 專用 async lock 變體）", () => {
  it("await 期間持鎖：同 process 可重入、結束／異常都釋放、跨 process 忙碌", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mango-freeze-lock-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const lockPath = deploymentLockPath(root);

    // 1) await 期間仍持鎖；同 process 巢狀同步鎖重入不 deadlock。
    let heldDuringAwait = false;
    let nestedOk = false;
    await withDeploymentLockAsync(root, async () => {
      heldDuringAwait = isProcessLockHeldInThisProcess(lockPath);
      await new Promise((resolve) => setTimeout(resolve, 30));
      withDeploymentLock(root, () => {
        nestedOk = isProcessLockHeldInThisProcess(lockPath);
      });
    });
    expect(heldDuringAwait).toBe(true);
    expect(nestedOk).toBe(true);
    expect(isProcessLockHeldInThisProcess(lockPath)).toBe(false);

    // 2) 異常時釋放。
    await expect(
      withDeploymentLockAsync(root, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(isProcessLockHeldInThisProcess(lockPath)).toBe(false);

    // 3) 持鎖期間另一 process 無法取得（waitMs=0 → busy）。
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holding = withDeploymentLockAsync(root, async () => {
      await gate;
    });
    const probe = await runWorker(path.join(repoRoot(), "tests", "helpers", "lock-probe-worker.ts"), {
      lockPath,
      waitMs: 0,
    });
    release();
    await holding;
    expect(probe.locked).toBe(false);

    // 4) 釋放後另一 process 可取得。
    const probe2 = await runWorker(path.join(repoRoot(), "tests", "helpers", "lock-probe-worker.ts"), {
      lockPath,
      waitMs: 2_000,
    });
    expect(probe2.locked).toBe(true);
  });
});

describe("High-3：freeze 期間 harness v2 apply 不 mutation", () => {
  it("durable legacy apply：claim→執行 之間出現 reversing marker → 409 CUTOVER_FROZEN、bot store 未變、row 未 applied", async () => {
    const f = setup();
    applyCutover(f);
    const app = makeApp(f, roleModelResponder());
    const { proposalId, target, chatPayload } = await buildConfirmedRoleProposal(app);
    const overridePath = tenantBotOverridePath(f.tenantDir, "role:copywriter");
    const before = fs.readFileSync(overridePath, "utf8");

    setApplyFreezeProbeForTests(({ tenantsRoot }) => {
      writeBotCutoverReversing(tenantsRoot, { cutover_id: "probe-reversing" });
    });
    try {
      const applied = await postApply(app, {
        ...chatPayload,
        message: undefined,
        proposalId,
        target,
        operator: "owner-1",
      });
      expect(applied.status).toBe(409);
      expect(applied.body.code).toBe("CUTOVER_FROZEN");
      expect(fs.readFileSync(overridePath, "utf8")).toBe(before);
      expect(proposalStatus(f.tenantDir, proposalId)).not.toBe("applied");
    } finally {
      fs.rmSync(botCutoverReversingPath(f.tenantsRoot), { force: true });
    }
  });

  it("legacy（非 durable）apply：claim→執行 之間出現 preparing marker → 409 CUTOVER_FROZEN、role YAML 未變", async () => {
    const f = setup();
    const app = makeApp(f, roleModelResponder());
    // pre-cutover 非 durable 提案沒有 durable row：legacy apply 不需要 confirm（confirm API 只服務 durable）。
    const { proposalId, target, chatPayload } = await buildConfirmedRoleProposal(app, { confirm: false });
    const roleOverridePath = path.join(f.tenantDir, "overrides", "roles", "copywriter", "profile.override.yaml");
    const before = fs.readFileSync(roleOverridePath, "utf8");

    setApplyFreezeProbeForTests(({ tenantsRoot }) => {
      writeBotCutoverPreparing(tenantsRoot, {
        cutover_id: "probe-preparing",
        cutover_epoch: `epoch_${crypto.randomUUID()}`,
      });
    });
    try {
      const applied = await postApply(app, {
        ...chatPayload,
        message: undefined,
        proposalId,
        target,
        operator: "owner-1",
      });
      expect(applied.status).toBe(409);
      expect(applied.body.code).toBe("CUTOVER_FROZEN");
      expect(fs.readFileSync(roleOverridePath, "utf8")).toBe(before);
    } finally {
      fs.rmSync(path.join(f.tenantsRoot, ".bot-cutover", "preparing.json"), { force: true });
    }
  });

  it("跨 process：apply 執行期間 freeze writer 取不到 deployment lock（freeze 不可穿插）", async () => {
    const f = setup();
    applyCutover(f);
    const app = makeApp(f, roleModelResponder("m-role"));
    const { proposalId, target, chatPayload } = await buildConfirmedRoleProposal(app);
    const overridePath = tenantBotOverridePath(f.tenantDir, "role:copywriter");
    const before = fs.readFileSync(overridePath, "utf8");

    const signalDir = fs.mkdtempSync(path.join(os.tmpdir(), "mango-freeze-signal-"));
    cleanups.push(() => fs.rmSync(signalDir, { recursive: true, force: true }));
    const signalFile = path.join(signalDir, "probe-fired.json");

    // probe：通知 worker「執行即將開始」後停 3s（執行窗口保持開啟；
    // 需大於 tsx worker 冷啟動時間，確保 worker 是在 apply 持鎖期間嘗試取鎖）。
    setApplyFreezeProbeForTests(() => {
      fs.writeFileSync(signalFile, "1", "utf8");
      const sab = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(sab, 0, 0, 3_000);
    });

    const workerPromise = runWorker(path.join(repoRoot(), "tests", "helpers", "freeze-race-worker.ts"), {
      tenantsRoot: f.tenantsRoot,
      signalFile,
      waitMs: 1_500,
    });
    const applied = await postApply(app, {
      ...chatPayload,
      message: undefined,
      proposalId,
      target,
      operator: "owner-1",
    });
    const worker = await workerPromise;

    // 修正後：apply 全程持鎖 → worker 逾時 → marker 寫不進去；apply 正常完成（freeze 在其後）。
    expect(worker.saw_signal).toBe(true);
    expect(worker.marker_written).toBe(false);
    expect(applied.status).toBe(200);
    expect(applied.body.result?.model_binding?.model).toBe("m-role");
    expect(fs.readFileSync(overridePath, "utf8")).not.toBe(before);
    expect(fs.existsSync(botCutoverReversingPath(f.tenantsRoot))).toBe(false);
  });
});

describe("High-3：freeze 期間 bot-routes durable apply 不 mutation", () => {
  it("reversing 期間 POST /api/bots/:botId/proposals/:proposalId/apply → 409 CUTOVER_FROZEN、零寫入", async () => {
    const f = setup();
    applyCutover(f);
    const app = makeApp(f, roleModelResponder());
    const { proposalId } = await buildConfirmedRoleProposal(app);
    const overridePath = tenantBotOverridePath(f.tenantDir, "role:copywriter");
    const before = fs.readFileSync(overridePath, "utf8");

    writeBotCutoverReversing(f.tenantsRoot, { cutover_id: "manual-reversing" });
    try {
      const res = await app.request(
        `/api/bots/${encodeURIComponent("workspace-assistant")}/proposals/${encodeURIComponent(proposalId)}/apply`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tenant: "demo-tenant", operator: "owner-1" }),
        },
      );
      const body = await json(res);
      expect(res.status).toBe(409);
      expect(body.code).toBe("CUTOVER_FROZEN");
      expect(fs.readFileSync(overridePath, "utf8")).toBe(before);
      expect(proposalStatus(f.tenantDir, proposalId)).toBe("confirmed");
    } finally {
      fs.rmSync(botCutoverReversingPath(f.tenantsRoot), { force: true });
    }
  });
});
