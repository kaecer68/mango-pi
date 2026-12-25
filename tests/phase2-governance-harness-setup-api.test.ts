import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { createUiApp } from "../ui/server";
import { makeTempTenantsCopy, repoRoot } from "./helpers/test-utils";

const registryDir = path.join(repoRoot(), "registry");

async function json(res: Response): Promise<any> {
  return (await res.json()) as any;
}

function makeStages(overrides: Record<string, any> = {}): Record<string, any> {
  const base: Record<string, any> = {
    S0_CATALOG: { status: "approved", role: "site-crawler" },
    S1A_PM_MACRO: { status: "approved", role: "pm-macro" },
    S1B_PM_PRODUCT: { status: "approved", role: "pm-product" },
    S2_STRATEGY: { status: "approved", role: "strategist" },
    S3_COPY: { status: "waiting_gate", role: "copywriter", output_paths: ["drafts/copy_main.md"] },
    S4_CREATIVE: { status: "pending", role: "art-director" },
    S5_PRODUCTION: { status: "pending", role: "visual-production" },
    S6_VAULT: { status: "pending", role: "asset-indexer" },
  };
  for (const [id, st] of Object.entries(overrides)) base[id] = { ...(base[id] ?? {}), ...st };
  return Object.fromEntries(
    Object.entries(base).map(([id, st]) => [
      id,
      {
        attempts: 1,
        revision_count: 0,
        input_hashes: {},
        output_hashes: {},
        output_paths: [],
        gate_history: [],
        revision_notes: [],
        ...st,
      },
    ]),
  );
}

function seedCampaign(
  tenantsRoot: string,
  campId: string,
  options: { stages?: Record<string, any>; artifacts?: Record<string, unknown>; draft?: string } = {},
): string {
  const dir = path.join(tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", campId);
  fs.mkdirSync(path.join(dir, "inputs"), { recursive: true });
  fs.mkdirSync(path.join(dir, "drafts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "artifacts"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "drafts", "copy_main.md"),
    options.draft ?? "原本安全文案 https://nordic-roast.example/box",
    "utf8",
  );
  for (const [name, value] of Object.entries(options.artifacts ?? {})) {
    fs.writeFileSync(path.join(dir, "artifacts", name), JSON.stringify(value, null, 2), "utf8");
  }
  const state = {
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
    stages: options.stages ?? makeStages(),
  };
  fs.writeFileSync(path.join(dir, "campaign_state.json"), JSON.stringify(state, null, 2), "utf8");
  return dir;
}

function readState(campDir: string): any {
  return JSON.parse(fs.readFileSync(path.join(campDir, "campaign_state.json"), "utf8"));
}

function validateFunnelReport(report: unknown): void {
  const schema = JSON.parse(
    fs.readFileSync(path.join(registryDir, "schemas", "funnel_attribution.schema.json"), "utf8"),
  );
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  if (!validate(report)) {
    throw new Error(ajv.errorsText(validate.errors));
  }
}

describe("Phase 2 Governance / Harness / Setup API", () => {
  let temp: ReturnType<typeof makeTempTenantsCopy> | null = null;

  afterEach(() => {
    temp?.cleanup();
    temp = null;
  });

  it("reject-upstream 將目標設 revised 並把受影響下游標記 stale", async () => {
    temp = makeTempTenantsCopy();
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const campDir = seedCampaign(temp.tenantsRoot, "camp-reject", {
      stages: makeStages({
        S1B_PM_PRODUCT: { status: "approved" },
        S2_STRATEGY: { status: "approved" },
        S3_COPY: { status: "waiting_gate" },
        S4_CREATIVE: { status: "pending" },
      }),
    });
    const res = await app.request(
      "/api/campaigns/demo-tenant/nordic-roast/camp-reject/stages/S4_CREATIVE/reject-upstream",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target_stage_id: "S1B_PM_PRODUCT", reason: "定位賣法不清楚" }),
      },
    );
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.target_stage_id).toBe("S1B_PM_PRODUCT");
    expect(body.stale_stages).toEqual(expect.arrayContaining(["S2_STRATEGY", "S3_COPY"]));
    const state = readState(campDir);
    expect(state.stages.S1B_PM_PRODUCT.status).toBe("revised");
    expect(state.stages.S1B_PM_PRODUCT.rejection_reason).toBe("定位賣法不清楚");
    expect(state.stages.S1B_PM_PRODUCT.rejected_from).toBe("S4_CREATIVE");
    expect(typeof state.stages.S1B_PM_PRODUCT.rejected_at).toBe("string");
    expect(state.stages.S2_STRATEGY.status).toBe("stale");
    expect(state.stages.S3_COPY.status).toBe("stale");
    expect(state.stages.S4_CREATIVE.status).toBe("pending");

    const missing = await app.request(
      "/api/campaigns/demo-tenant/nordic-roast/camp-reject/stages/S4_CREATIVE/reject-upstream",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target_stage_id: "S99_NOPE", reason: "x" }),
      },
    );
    expect(missing.status).toBe(404);
  });

  it("funnel/diagnose 情境 A/B/C 歸因正確、嚴格 schema 通過且寫入工單", async () => {
    temp = makeTempTenantsCopy();
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const scenarios = [
      {
        id: "camp-funnel-a",
        metrics: { impressions: 300, ctr: 2, bounce_3s: 30, scroll_depth: 70, add_to_cart: 5, checkout: 60 },
        owner: "S3",
        metric: "impressions",
      },
      {
        id: "camp-funnel-b",
        metrics: { impressions: 5000, ctr: 2, bounce_3s: 75, scroll_depth: 70, add_to_cart: 5, checkout: 60 },
        owner: "S5",
        metric: "bounce_3s",
      },
      {
        id: "camp-funnel-c",
        metrics: { impressions: 5000, ctr: 2, bounce_3s: 30, scroll_depth: 70, add_to_cart: 1, checkout: 80 },
        owner: "S2",
        metric: "add_to_cart",
      },
    ];
    for (const scenario of scenarios) {
      const campDir = seedCampaign(temp.tenantsRoot, scenario.id);
      const res = await app.request(
        `/api/campaigns/demo-tenant/nordic-roast/${scenario.id}/funnel/diagnose`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ funnel_metrics: scenario.metrics, dispatch_ticket: true }),
        },
      );
      expect(res.status).toBe(200);
      const body = await json(res);
      expect(body.report.primary_owner_stage).toBe(scenario.owner);
      expect(body.report.breakpoints.some((b: any) => b.metric === scenario.metric)).toBe(true);
      expect(body.report.corrective_tickets.length).toBeGreaterThan(0);
      validateFunnelReport(body.report);
      const file = path.join(campDir, "artifacts", "07_funnel_attribution.json");
      expect(fs.existsSync(file)).toBe(true);
      const state = readState(campDir);
      const stageKey = scenario.owner === "S3" ? "S3_COPY" : scenario.owner === "S5" ? "S5_PRODUCTION" : "S2_STRATEGY";
      expect(state.stages[stageKey].needs_attention).toBe(true);
      expect(Array.isArray(state.stages[stageKey].corrective_tickets)).toBe(true);
      expect(state.stages[stageKey].corrective_tickets.length).toBeGreaterThan(0);
    }
  });

  it("evolutions 讀取自動初始化；rule/skill/strategy_weight 三層採納與 idempotent；skill 可掛載角色", async () => {
    temp = makeTempTenantsCopy();
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const getRes = await app.request("/api/tenants/demo-tenant/evolutions");
    expect(getRes.status).toBe(200);
    const listed = await json(getRes);
    expect(listed.evolutions.length).toBeGreaterThanOrEqual(3);
    const layers = listed.evolutions.map((e: any) => e.layer);
    expect(layers).toEqual(expect.arrayContaining(["rule", "skill", "strategy_weight"]));
    const evoFile = path.join(temp.tenantsRoot, "demo-tenant", "evolutions.json");
    expect(fs.existsSync(evoFile)).toBe(true);

    const gatePath = path.join(
      temp.tenantsRoot,
      "demo-tenant",
      "brands",
      "nordic-roast",
      "gate-rules.yaml",
    );
    const ruleRes = await app.request("/api/tenants/demo-tenant/evolutions/evo-rule-001/adopt", {
      method: "POST",
    });
    expect(ruleRes.status).toBe(200);
    expect(fs.readFileSync(gatePath, "utf8")).toContain("絕對最低價");
    const ruleAgain = await app.request("/api/tenants/demo-tenant/evolutions/evo-rule-001/adopt", {
      method: "POST",
    });
    expect(ruleAgain.status).toBe(200);
    expect((await json(ruleAgain)).already_applied).toBe(true);

    const skillRes = await app.request("/api/tenants/demo-tenant/evolutions/evo-skill-001/adopt", {
      method: "POST",
    });
    expect(skillRes.status).toBe(200);
    expect(
      fs.existsSync(
        path.join(
          temp.tenantsRoot,
          "demo-tenant",
          "overrides",
          "skills",
          "funnel-breakpoint-audit",
          "SKILL.md",
        ),
      ),
    ).toBe(true);

    const strategyRes = await app.request("/api/tenants/demo-tenant/evolutions/evo-strategy-001/adopt", {
      method: "POST",
    });
    expect(strategyRes.status).toBe(200);
    const weights = JSON.parse(
      fs.readFileSync(
        path.join(temp.tenantsRoot, "demo-tenant", "brands", "nordic-roast", "strategy_weights.json"),
        "utf8",
      ),
    );
    expect(weights.axes.pain_anxiety).toBe(0.35);

    // 掛載角色技能
    const rawEvo = JSON.parse(fs.readFileSync(evoFile, "utf8"));
    rawEvo.evolutions.push({
      id: "evo-skill-mount",
      layer: "skill",
      title: "掛載技能",
      slug: "mount-skill",
      role_id: "copywriter",
      skill_md: "---\nname: mount-skill\ndescription: mount\n---\n\n# Mount\n",
      status: "proposed",
    });
    fs.writeFileSync(evoFile, JSON.stringify(rawEvo, null, 2), "utf8");
    const mountRes = await app.request("/api/tenants/demo-tenant/evolutions/evo-skill-mount/adopt", {
      method: "POST",
    });
    expect(mountRes.status).toBe(200);
    const overrideProfile = path.join(
      temp.tenantsRoot,
      "demo-tenant",
      "overrides",
      "roles",
      "copywriter",
      "profile.override.yaml",
    );
    expect(fs.readFileSync(overrideProfile, "utf8")).toContain("mount-skill");
  });

  it("harness chat 組裝真實邊界卡、抗拒回填 S2、高級防呆、沒流量重畫駁回、update_s4_copy 422 不屈寫、install_skill 落地", async () => {
    temp = makeTempTenantsCopy();
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const campDir = seedCampaign(temp.tenantsRoot, "camp-harness", {
      artifacts: {
        "02b_positioning.json": {
          product_id: "prod_demo",
          target_segment: "小家庭",
          positioning_statement: "清楚可核對",
          top_objections: [],
        },
        "02a_macro_market.json": { mental_gap: "缺可比較體驗盒" },
        "03_campaign_plan.json": {
          creative_brief: {},
          hooks: [{ angle: "原切角" }],
        },
        "04_copy_bundle.json": {
          copy_items: [{ content_path: "drafts/copy_main.md", channel: "threads" }],
        },
      },
      draft: "原本安全文案 https://nordic-roast.example/box",
    });

    const chatObjection = await app.request("/api/harness/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        campId: "camp-harness",
        roleId: "copywriter",
        mode: "intel",
        message: "客戶私訊反映：想試用但擔心導入太麻煩，一直不敢下決定",
      }),
    });
    expect(chatObjection.status).toBe(200);
    const objectionBody = await json(chatObjection);
    expect(objectionBody.proposal.kind).toBe("backfill_objection");
    expect(objectionBody.harness.role_id).toBe("copywriter");
    expect(Array.isArray(objectionBody.harness.locked_truths)).toBe(true);
    expect(objectionBody.harness.locked_truths.length).toBeGreaterThan(0);
    expect(objectionBody.harness.active_skills.length).toBeGreaterThan(0);
    expect(objectionBody.harness.hard_boundaries.length).toBeGreaterThan(0);
    const objectionApply = await app.request("/api/harness/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        campId: "camp-harness",
        proposal: objectionBody.proposal,
      }),
    });
    expect(objectionApply.status).toBe(200);
    const positioning = JSON.parse(
      fs.readFileSync(path.join(campDir, "artifacts", "02b_positioning.json"), "utf8"),
    );
    expect(positioning.top_objections.length).toBeGreaterThan(0);
    expect(JSON.stringify(positioning.top_objections)).toContain("擔心導入太麻煩");
    const intelBank = JSON.parse(fs.readFileSync(path.join(campDir, "intel_bank.json"), "utf8"));
    expect(intelBank.entries.some((e: any) => e.kind === "objection")).toBe(true);

    const chatVague = await app.request("/api/harness/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        campId: "camp-harness",
        mode: "collab",
        message: "再高級一點、質感好一點",
      }),
    });
    const vagueBody = await json(chatVague);
    expect(vagueBody.guard).toBe(true);
    expect(vagueBody.proposal.kind).toBe("normalize_creative_brief");
    const vagueApply = await app.request("/api/harness/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        campId: "camp-harness",
        proposal: vagueBody.proposal,
      }),
    });
    expect(vagueApply.status).toBe(200);
    const plan1 = JSON.parse(fs.readFileSync(path.join(campDir, "artifacts", "03_campaign_plan.json"), "utf8"));
    expect(plan1.creative_brief).toBeTruthy();
    expect(JSON.stringify(plan1.creative_brief)).toContain("35%");
    expect(JSON.stringify(plan1.creative_brief)).toContain("定價");

    const chatTraffic = await app.request("/api/harness/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        campId: "camp-harness",
        mode: "collab",
        message: "沒流量，重畫圖",
      }),
    });
    const trafficBody = await json(chatTraffic);
    expect(trafficBody.guard).toBe(true);
    expect(trafficBody.proposal.kind).toBe("route_s3_traffic");
    const trafficApply = await app.request("/api/harness/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        campId: "camp-harness",
        proposal: trafficBody.proposal,
      }),
    });
    expect(trafficApply.status).toBe(200);
    const plan2 = JSON.parse(fs.readFileSync(path.join(campDir, "artifacts", "03_campaign_plan.json"), "utf8"));
    expect(plan2.hooks.length).toBeGreaterThanOrEqual(2);
    const stateAfterTraffic = readState(campDir);
    expect(stateAfterTraffic.stages.S3_COPY.needs_attention).toBe(true);
    expect(stateAfterTraffic.stages.S3_COPY.corrective_tickets.length).toBeGreaterThan(0);

    const chatCopy = await app.request("/api/harness/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        campId: "camp-harness",
        mode: "collab",
        message: "改寫文案：保證第一名",
      }),
    });
    const copyBody = await json(chatCopy);
    expect(copyBody.proposal.kind).toBe("update_s4_copy");
    const draftPath = path.join(campDir, "drafts", "copy_main.md");
    const draftBefore = fs.readFileSync(draftPath, "utf8");
    const blockedCopy = await app.request("/api/harness/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        campId: "camp-harness",
        proposal: copyBody.proposal,
      }),
    });
    expect(blockedCopy.status).toBe(422);
    expect(fs.readFileSync(draftPath, "utf8")).toBe(draftBefore);
    // legacy v1 不接受 client 自造 payload，即使 kind 相同也不行。
    const forgedCopy = await app.request("/api/harness/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        campId: "camp-harness",
        proposal: {
          kind: "update_s4_copy",
          draft_path: "drafts/copy_main.md",
          content: "新的安全文案 https://nordic-roast.example/box",
        },
      }),
    });
    expect(forgedCopy.status).toBe(409);
    expect((await json(forgedCopy)).code).toBe("LEGACY_PROPOSAL_NOT_ISSUED");

    const chatSafeCopy = await app.request("/api/harness/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        campId: "camp-harness",
        mode: "collab",
        message: "改寫文案：新的安全文案 https://nordic-roast.example/box",
      }),
    });
    const safeBody = await json(chatSafeCopy);
    expect(safeBody.proposal.kind).toBe("update_s4_copy");
    const safeCopy = await app.request("/api/harness/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        campId: "camp-harness",
        proposal: safeBody.proposal,
      }),
    });
    expect(safeCopy.status).toBe(200);
    expect(fs.readFileSync(draftPath, "utf8")).toBe("新的安全文案 https://nordic-roast.example/box");

    const chatSkill = await app.request("/api/harness/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        roleId: "copywriter",
        mode: "collab",
        message: "請建立技能處理退件",
      }),
    });
    const skillBody = await json(chatSkill);
    expect(skillBody.proposal.kind).toBe("install_skill");

    // 同 kind 竄改 slug／role／內容必須被拒。
    const tamperedSkill = await app.request("/api/harness/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        proposal: {
          ...skillBody.proposal,
          slug: "objection-handling",
          role_id: "copywriter",
          skill_md: "---\nname: objection-handling\ndescription: 抗拒處理\n---\n\n# 抗拒處理\n",
        },
      }),
    });
    expect(tamperedSkill.status).toBe(409);
    expect((await json(tamperedSkill)).code).toBe("LEGACY_PROPOSAL_NOT_ISSUED");

    const skillApply = await app.request("/api/harness/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        proposal: skillBody.proposal,
      }),
    });
    expect(skillApply.status).toBe(200);
    expect(
      fs.existsSync(
        path.join(
          temp.tenantsRoot,
          "demo-tenant",
          "overrides",
          "skills",
          "scoped-ai-skill",
          "SKILL.md",
        ),
      ),
    ).toBe(true);
    expect(
      fs.readFileSync(
        path.join(
          temp.tenantsRoot,
          "demo-tenant",
          "overrides",
          "roles",
          "copywriter",
          "profile.override.yaml",
        ),
        "utf8",
      ),
    ).toContain("scoped-ai-skill");

    // harnessResponder 注入
    let responderCalled = false;
    const injectedApp = createUiApp({
      tenantsRoot: temp.tenantsRoot,
      registryDir,
      serveSpa: false,
      harnessResponder: async (input) => {
        responderCalled = true;
        expect(input.harness.role_id).toBeTruthy();
        return { reply: "注入測試回覆", proposal: { kind: "custom_injected" } };
      },
    });
    const injected = await injectedApp.request("/api/harness/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        mode: "intel",
        message: "測試",
      }),
    });
    const injectedBody = await json(injected);
    expect(responderCalled).toBe(true);
    expect(injectedBody.reply).toBe("注入測試回覆");
    expect(injectedBody.proposal.kind).toBe("custom_injected");
  });

  it("setup storage 檢視/更新、備份建立/列舉/還原、防路徑穿越", async () => {
    temp = makeTempTenantsCopy();
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const storage = await json(await app.request("/api/setup/storage"));
    expect(storage.tenantsRoot).toBe(temp.tenantsRoot);
    expect(storage.exists).toBe(true);

    const gatePath = path.join(
      temp.tenantsRoot,
      "demo-tenant",
      "brands",
      "nordic-roast",
      "gate-rules.yaml",
    );
    const originalGate = fs.readFileSync(gatePath, "utf8");
    const backupRes = await app.request("/api/setup/backup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note: "snapshot one" }),
    });
    expect(backupRes.status).toBe(200);
    const backupBody = await json(backupRes);
    const backupId = backupBody.backup.id;
    expect(backupBody.backup.tenant_count).toBe(1);
    expect(backupBody.backup.size_bytes).toBeGreaterThan(0);
    expect(backupBody.backup.note).toBe("snapshot one");

    const list = await json(await app.request("/api/setup/backups"));
    expect(list.backups.some((b: any) => b.id === backupId)).toBe(true);
    const listed = list.backups.find((b: any) => b.id === backupId);
    expect(listed.tenant_count).toBe(1);
    expect(listed.size_bytes).toBeGreaterThan(0);

    fs.writeFileSync(gatePath, originalGate + "\n# 被改動\n", "utf8");
    const restore = await app.request("/api/setup/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ backup_id: backupId }),
    });
    expect(restore.status).toBe(200);
    const restoreBody = await json(restore);
    expect(restoreBody.restored_files).toBeGreaterThan(0);
    expect(restoreBody.restored_tenants).toContain("demo-tenant");
    expect(fs.readFileSync(gatePath, "utf8")).toBe(originalGate);

    for (const badId of ["../evil", "a/b", ".."]) {
      const bad = await app.request("/api/setup/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ backup_id: badId }),
      });
      expect([400, 404]).toContain(bad.status);
      expect(bad.status).toBe(400);
    }
    const missing = await app.request("/api/setup/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ backup_id: "does-not-exist" }),
    });
    expect(missing.status).toBe(404);

    const altRoot = path.join(temp.tempRoot, "alt-tenants");
    fs.mkdirSync(altRoot, { recursive: true });
    const putRes = await app.request("/api/setup/storage", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantsRoot: altRoot }),
    });
    expect(putRes.status).toBe(200);
    const storageAfter = await json(await app.request("/api/setup/storage"));
    expect(storageAfter.tenantsRoot).toBe(path.resolve(altRoot));
    expect(storageAfter.exists).toBe(true);
    const invalidStorage = await app.request("/api/setup/storage", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantsRoot: "" }),
    });
    expect(invalidStorage.status).toBe(400);
  });
});
