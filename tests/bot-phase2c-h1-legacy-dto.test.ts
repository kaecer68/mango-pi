/**
 * Phase 2C H1 / H11 / H12 gate：真舊 v2 client 全頁 DTO fixture。
 *
 * 使用 fixture（tests/fixtures/legacy-v2-full-page-dto.json）逐頁驗證 cutover 前後：
 * - 舊必填欄位（scopeVersion:2、HarnessScopeV2、assistant_model、role_execution_model、warnings…）逐欄存在；
 * - 新 bot / models / digest 只 additive（移除 additive 欄位後與 cutover 前完全一致）；
 * - 舊 page 的 legacy_workspace 行為不退化（actorType／roleId／allowed_tools／allowed_proposal_kinds／advisory_only…）。
 * 全測試 temp tenants/registry/config + placeholder credential；零真實 provider 呼叫。
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createUiApp } from "../ui/server";
import { applyBotCutover, cutoffLegacyProposalsForCutover } from "../core/runtime/bot-cutover";
import { runBotProjectionSeed } from "../core/runtime/bot-projection";
import { saveProviderCredential } from "../core/runtime/credentials-store";
import { repoRoot } from "./helpers/test-utils";
import {
  CUSTOM_PROVIDER_MODELS,
  makeTempConfig,
  makeTempRegistryCopy,
  makeTempTenants,
  writeTenantRoleOverride,
} from "./helpers/bot-test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

const fixture = JSON.parse(
  fs.readFileSync(path.join(repoRoot(), "tests", "fixtures", "legacy-v2-full-page-dto.json"), "utf8"),
) as {
  pages: Array<{
    key: string;
    query: Record<string, string>;
    expect: {
      page: string;
      actorType: string;
      roleId: string | null;
      tenant: string;
      brand?: string | null;
      stageId?: string | null;
    };
  }>;
  requiredLegacyPaths: Record<string, string>;
  requiredRoleExecutionColumns: Record<string, string>;
  additiveKeys: {
    top_level: string[];
    assistant_model: string[];
    role_execution_model: string[];
    route: string[];
    bot_view_required: string[];
  };
};

interface Fixture {
  registryDir: string;
  tenantsRoot: string;
  tenantDir: string;
  configPath: string;
  credentialsPath: string;
}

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
      S0_CATALOG: { status: "approved", role: "site-crawler", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
      S1A_PM_MACRO: { status: "approved", role: "pm-macro", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
      S1B_PM_PRODUCT: { status: "approved", role: "pm-product", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
      S2_STRATEGY: { status: "approved", role: "strategist", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
      S3_COPY: { status: "waiting_gate", role: "copywriter", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: ["drafts/copy_main.md"], gate_history: [], revision_notes: [] },
      S4_CREATIVE: { status: "pending", role: "art-director", attempts: 0, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
      S5_PRODUCTION: { status: "pending", role: "visual-production", attempts: 0, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
      S6_VAULT: { status: "pending", role: "asset-indexer", attempts: 0, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
    },
  };
  fs.writeFileSync(path.join(dir, "campaign_state.json"), JSON.stringify(state, null, 2), "utf8");
  fs.writeFileSync(path.join(dir, "drafts", "copy_main.md"), "# 原始草稿\n\n北歐淺焙，適合早晨。\n", "utf8");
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
  writeTenantRoleOverride(tenantsRoot, "demo-tenant", "pm-macro", {
    provider: "custom-openai",
    model: "m-role",
    thinking: "off",
  });
  const seed = runBotProjectionSeed({ registryDir, tenantsRoot, configPath });
  expect(seed.verified).toBe(true);
  seedCampaign(tenantsRoot);
  return { registryDir, tenantsRoot, tenantDir: path.join(tenantsRoot, "demo-tenant"), configPath, credentialsPath };
}

function makeApp(f: Fixture, flag: boolean) {
  return createUiApp({
    tenantsRoot: f.tenantsRoot,
    registryDir: f.registryDir,
    configPath: f.configPath,
    credentialsPath: f.credentialsPath,
    providerCenterEnv: {},
    serveSpa: false,
    botRouterEnabled: flag,
  });
}

async function getContext(app: ReturnType<typeof createUiApp>, query: Record<string, string>) {
  const res = await app.request(`/api/harness/v2/context?${new URLSearchParams(query).toString()}`);
  return { status: res.status, body: (await res.json()) as any };
}

function readPath(obj: unknown, dotted: string): { found: boolean; value: unknown } {
  const segments = dotted.split(".");
  let current: any = obj;
  for (const segment of segments) {
    if (
      current === null ||
      current === undefined ||
      typeof current !== "object" ||
      !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      return { found: false, value: undefined };
    }
    current = current[segment];
  }
  return { found: true, value: current };
}

function matchesType(value: unknown, spec: string): boolean {
  switch (spec) {
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    case "object|null":
      return value === null || (value !== null && typeof value === "object" && !Array.isArray(value));
    case "array":
      return Array.isArray(value);
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "nonempty-string":
      return typeof value === "string" && value.length > 0;
    case "string|null":
      return value === null || typeof value === "string";
    case "number:2":
      return value === 2;
    case "true":
      return value === true;
    default:
      throw new Error(`未知 fixture 型別：${spec}`);
  }
}

function assertLegacyColumns(body: any, label: string): void {
  for (const [dotted, spec] of Object.entries(fixture.requiredLegacyPaths)) {
    const read = readPath(body, dotted);
    expect(read.found, `${label} 缺少舊必填欄位 ${dotted}`).toBe(true);
    expect(matchesType(read.value, spec), `${label} 欄位 ${dotted} 型別不符（期望 ${spec}，實得 ${typeof read.value}/${String(read.value)}）`).toBe(true);
  }
  const exec = body.snapshot.role_execution_model;
  if (exec !== null) {
    for (const [key, spec] of Object.entries(fixture.requiredRoleExecutionColumns)) {
      expect(Object.prototype.hasOwnProperty.call(exec, key), `${label} role_execution_model 缺少 ${key}`).toBe(true);
      expect(matchesType(exec[key], spec), `${label} role_execution_model.${key} 型別不符`).toBe(true);
    }
  }
}

/** 移除 additive（bot／digest／authority_source）後，舊 client 可見 payload 應完全相同。 */
function legacyComparable(body: any): any {
  const clone = JSON.parse(JSON.stringify(body));
  for (const key of fixture.additiveKeys.top_level) delete clone[key];
  if (clone.snapshot?.assistant_model) {
    for (const key of fixture.additiveKeys.assistant_model) delete clone.snapshot.assistant_model[key];
  }
  if (clone.snapshot?.role_execution_model) {
    for (const key of fixture.additiveKeys.role_execution_model) delete clone.snapshot.role_execution_model[key];
  }
  if (clone.resolved_route) {
    for (const key of fixture.additiveKeys.route) delete clone.resolved_route[key];
  }
  return clone;
}

function assertAdditiveBot(body: any, label: string): void {
  expect(body.bot, `${label} 應有 additive bot view`).toBeTruthy();
  for (const key of fixture.additiveKeys.bot_view_required) {
    expect(Object.prototype.hasOwnProperty.call(body.bot, key), `${label} bot.${key} 缺少`).toBe(true);
  }
  expect(body.bot.id).toBe("workspace-assistant");
  expect(body.bot.actor_class).toBe("legacy_workspace");
  expect(typeof body.internal_scope_key).toBe("string");
  expect(body.internal_scope_key.length).toBeGreaterThan(0);
  expect(body.bot.resolved_model_digest).toMatchObject({
    chat: expect.any(String),
    a2a_summary: expect.any(String),
  });
}

function assertNoUnexpectedAdditiveOnly(pre: any, post: any, label: string): void {
  // 任何新增 key 只能是已知 additive 白名單；移除 additive 後完全相同。
  const preComparable = legacyComparable(pre);
  const postComparable = legacyComparable(post);
  expect(postComparable, `${label}：舊 client payload 不得改變或減少`).toEqual(preComparable);
  const topDelta = Object.keys(post).filter((key) => !(key in pre));
  for (const key of topDelta) {
    expect(fixture.additiveKeys.top_level, `${label}：未預期新增 top-level key ${key}`).toContain(key);
  }
  if (post.resolved_route && pre.resolved_route) {
    const routeDelta = Object.keys(post.resolved_route).filter((key) => !(key in pre.resolved_route));
    for (const key of routeDelta) {
      expect(fixture.additiveKeys.route, `${label}：未預期新增 resolved_route key ${key}`).toContain(key);
    }
  }
  const snapPre = pre.snapshot ?? {};
  const snapPost = post.snapshot ?? {};
  const snapDelta = Object.keys(snapPost).filter((key) => !(key in snapPre));
  expect(snapDelta, `${label}：snapshot 不得新增非 additive 欄位`).toEqual([]);
}

describe("Phase 2C H1／H11／H12：真舊 v2 client 全頁 DTO fixture（cutover 前後）", () => {
  it("全頁（home/team/target/workflow/verify/campaign/assets/setup）舊必填欄位逐欄存在；cutover 前後舊 payload 一致；bot/models 只 additive；legacy_workspace 不退化", async () => {
    const f = setup();
    const legacyPre = makeApp(f, false);
    const botAwarePre = makeApp(f, true);
    const preLegacyByPage = new Map<string, any>();
    const preFlagOnByPage = new Map<string, any>();

    for (const page of fixture.pages) {
      const label = `pre-cutover/${page.key}`;
      const res = await getContext(legacyPre, page.query);
      expect(res.status, `${label} status`).toBe(200);
      assertLegacyColumns(res.body, label);
      expect(res.body.scope.scopeVersion).toBe(2);
      expect(res.body.scope.page).toBe(page.expect.page);
      expect(res.body.scope.actorType).toBe(page.expect.actorType);
      expect(res.body.scope.roleId).toBe(page.expect.roleId);
      expect(res.body.scope.tenant).toBe(page.expect.tenant);
      if (page.expect.brand !== undefined) expect(res.body.scope.brand).toBe(page.expect.brand);
      if (page.expect.stageId !== undefined) expect(res.body.stageId ?? res.body.scope.stageId).toBe(page.expect.stageId);
      // warning 陣列逐頁都存在（可能是空陣列）
      expect(Array.isArray(res.body.snapshot.assistant_warnings)).toBe(true);
      expect(Array.isArray(res.body.snapshot.model_warnings)).toBe(true);
      expect(res.body.snapshot.assistant_model.authority_source).toBe("legacy_authority");
      if (res.body.snapshot.role_execution_model) {
        expect(res.body.snapshot.role_execution_model.authority_source ?? "legacy_authority").toBe("legacy_authority");
      }
      // flag off pre-cutover 不得有 bot additive
      expect(res.body.bot).toBeUndefined();
      expect(res.body.internal_scope_key).toBeUndefined();
      preLegacyByPage.set(page.key, res.body);

      // flag on（legacy client 無 botId → legacy_workspace 映射）：舊欄位仍逐欄存在＋bot additive
      const on = await getContext(botAwarePre, page.query);
      expect(on.status, `pre-cutover flag-on/${page.key} status`).toBe(200);
      assertLegacyColumns(on.body, `pre-cutover flag-on/${page.key}`);
      expect(on.body.scope.scopeVersion).toBe(2);
      expect(on.body.scope.actorType).toBe(page.expect.actorType);
      expect(on.body.scope.roleId).toBe(page.expect.roleId);
      assertAdditiveBot(on.body, `pre-cutover flag-on/${page.key}`);
      // H11/H12：legacy_workspace 能力矩陣與顯示不因 bot ceiling 增減
      expect(on.body.scope.allowedTools).toEqual(res.body.scope.allowedTools);
      expect(on.body.scope.allowedProposalKinds).toEqual(res.body.scope.allowedProposalKinds);
      expect(on.body.scope.availableActions).toEqual(res.body.scope.availableActions);
      expect(on.body.scope.advisoryOnly).toBe(res.body.scope.advisoryOnly);
      expect(on.body.snapshot.allowed_tools).toEqual(res.body.snapshot.allowed_tools);
      expect(on.body.snapshot.allowed_proposal_kinds).toEqual(res.body.snapshot.allowed_proposal_kinds);
      expect(on.body.snapshot.available_actions).toEqual(res.body.snapshot.available_actions);
      expect(on.body.snapshot.advisory_only).toBe(res.body.snapshot.advisory_only);
      expect(on.body.snapshot.role_name).toBe(res.body.snapshot.role_name);
      if (page.key === "setup_no_tenant") {
        // tenant-less setup：沒有 tenant bot store 可解析 → 誠實 unavailable（configured=false + warnings），
        // 不讀舊 assistant_model；舊 DTO 欄位仍逐欄存在、能力矩陣不變。
        expect(on.body.snapshot.assistant_model.configured).toBe(false);
        expect(on.body.snapshot.assistant_warnings.length).toBeGreaterThan(0);
      } else {
        expect(on.body.snapshot.assistant_model.provider).toBe(res.body.snapshot.assistant_model.provider);
        expect(on.body.snapshot.assistant_model.model).toBe(res.body.snapshot.assistant_model.model);
      }
      expect(on.body.snapshot.model).toEqual(res.body.snapshot.model);
      preFlagOnByPage.set(page.key, on.body);
    }

    // cutover（temp only）
    cutoffLegacyProposalsForCutover({ tenantsRoot: f.tenantsRoot, operator: "h1-fixture-test" });
    const applied = applyBotCutover({
      registryDir: f.registryDir,
      tenantsRoot: f.tenantsRoot,
      configPath: f.configPath,
      confirm: true,
      operator: "h1-fixture-test",
    });
    expect(applied.state.status).toBe("cutover");

    // cutover 後：flag off（舊 v2 client）自動走 bot-aware 讀取，但舊欄位仍逐欄存在且 payload 一致
    for (const page of fixture.pages) {
      const pre = preLegacyByPage.get(page.key);
      const label = `post-cutover/${page.key}`;
      const res = await getContext(legacyPre, page.query);
      expect(res.status, `${label} status`).toBe(200);
      assertLegacyColumns(res.body, label);
      expect(res.body.scope.scopeVersion).toBe(2);
      expect(res.body.scope.page).toBe(page.expect.page);
      expect(res.body.scope.actorType).toBe(page.expect.actorType);
      expect(res.body.scope.roleId).toBe(page.expect.roleId);
      expect(res.body.snapshot.assistant_model.authority_source).toBe("bot_store");
      if (res.body.snapshot.role_execution_model) {
        expect(res.body.snapshot.role_execution_model.authority_source).toBe("bot_store");
      }
      assertAdditiveBot(res.body, label);
      if (page.key === "setup_no_tenant") {
        // tenant-less setup：cutover 後不得讀舊模型；仍以 legacy DTO 回 200，assistant_model 誠實 unavailable + warnings，
        // 其他舊欄位與能力矩陣不變。
        expect(res.body.snapshot.assistant_model.configured).toBe(false);
        expect(res.body.snapshot.assistant_warnings.length).toBeGreaterThan(0);
        expect(res.body.scope).toEqual(pre.scope);
        expect(res.body.snapshot.role_name).toBe(pre.snapshot.role_name);
        expect(res.body.snapshot.allowed_tools).toEqual(pre.snapshot.allowed_tools);
        expect(res.body.snapshot.allowed_proposal_kinds).toEqual(pre.snapshot.allowed_proposal_kinds);
        expect(res.body.snapshot.advisory_only).toBe(pre.snapshot.advisory_only);
        expect(res.body.snapshot.model).toEqual(pre.snapshot.model);
        expect(res.body.snapshot.role_execution_model).toEqual(pre.snapshot.role_execution_model);
      } else {
        assertNoUnexpectedAdditiveOnly(pre, res.body, label);
        // 舊 client 必填值仍一致（非 additive）
        expect(res.body.snapshot.assistant_model.provider).toBe(pre.snapshot.assistant_model.provider);
        expect(res.body.snapshot.assistant_model.model).toBe(pre.snapshot.assistant_model.model);
        if (pre.snapshot.role_execution_model === null) {
          expect(res.body.snapshot.role_execution_model).toBeNull();
        } else {
          expect(res.body.snapshot.role_execution_model).toMatchObject({
            role_id: pre.snapshot.role_execution_model.role_id,
            provider: pre.snapshot.role_execution_model.provider,
            model: pre.snapshot.role_execution_model.model,
            source: pre.snapshot.role_execution_model.source,
          });
        }
      }
      // flag on 也維持 additive-only
      const on = await getContext(botAwarePre, page.query);
      expect(on.status, `post-cutover flag-on/${page.key}`).toBe(200);
      assertLegacyColumns(on.body, `post-cutover flag-on/${page.key}`);
      assertAdditiveBot(on.body, `post-cutover flag-on/${page.key}`);
      if (page.key === "setup_no_tenant") {
        expect(on.body.snapshot.assistant_model.configured).toBe(false);
        expect(on.body.snapshot.assistant_warnings.length).toBeGreaterThan(0);
        expect(on.body.scope).toEqual(preFlagOnByPage.get(page.key).scope);
      } else {
        assertNoUnexpectedAdditiveOnly(preFlagOnByPage.get(page.key), on.body, `post-cutover flag-on/${page.key}`);
      }
    }
  });
});
