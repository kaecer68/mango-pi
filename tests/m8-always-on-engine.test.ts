import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type ToolCall,
} from "@mariozechner/pi-ai";
import { Workspace } from "../core/tenant/workspace";
import {
  defaultEditorialPlan,
  loadEditorialPlan,
  saveEditorialPlan,
  validateEditorialPlan,
} from "../core/engine/editorial-cadence";
import {
  buildAntiFatigueSnapshot,
  antiFatiguePromptBlock,
} from "../core/engine/anti-fatigue";
import { evaluateNewsjackCandidates } from "../core/engine/newsjack-filter";
import { DefaultLoopScheduler, validateLoopSpec } from "../core/engine/loop-scheduler";
import { CampaignEngine } from "../core/engine/state-machine";
import { createUiApp } from "../ui/server";
import { ConflictError, ValidationError } from "../core/runtime/yaml-guard";
import { makeTempTenantsCopy, mockModel, repoRoot } from "./helpers/test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

const registryDir = path.join(repoRoot(), "registry");

function setupTenant() {
  const temp = makeTempTenantsCopy();
  cleanups.push(temp.cleanup);
  const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
  const brandDir = path.join(tenantDir, "brands", "nordic-roast");
  const workspace = new Workspace(temp.tenantsRoot, registryDir);
  return { temp, tenantDir, brandDir, workspace };
}

function enableLoops(tenantDir: string): void {
  const file = path.join(tenantDir, "tenant.yaml");
  const text = fs.readFileSync(file, "utf8");
  const next = /loops_enabled:\s*(true|false)/.test(text)
    ? text.replace(/loops_enabled:\s*(true|false)/, "loops_enabled: true")
    : `${text}\nloops_enabled: true\n`;
  fs.writeFileSync(file, next, "utf8");
}

function seedCampaign(
  tenantDir: string,
  campaignId: string,
  updatedAt: string,
  masters: Array<Record<string, unknown>>,
): void {
  const dir = path.join(tenantDir, "campaigns", "nordic-roast", campaignId);
  fs.mkdirSync(path.join(dir, "artifacts"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "campaign_state.json"),
    JSON.stringify(
      {
        schema_version: 1,
        campaign_id: campaignId,
        tenant_id: "demo-tenant",
        brand_id: "nordic-roast",
        mode: "pro",
        pipeline_id: "full-launch",
        created_at: updatedAt,
        updated_at: updatedAt,
        inputs_snapshot: [],
        seed_contracts: [],
        stages: {},
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "artifacts", "04_copy_bundle.json"),
    JSON.stringify({ product_id: "prod_starter_box", story_masters: masters, copy_items: [] }, null, 2),
    "utf8",
  );
}

function makeAssistantMessage(content: ToolCall[]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "faux",
    provider: "mock",
    model: "mock-model",
    usage: {
      input: 1000,
      output: 200,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1200,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}

function streamWithToolCalls(toolCalls: ToolCall[]) {
  const message = makeAssistantMessage(toolCalls);
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "done", reason: "toolUse", message });
  stream.end(message);
  return stream;
}

describe("M8 模組 1：品牌編輯日曆", () => {
  it("不存在時回安全預設：3–5 支柱、70/20/10、週一至週日 7 排班、冷卻 14 天", () => {
    const { brandDir } = setupTenant();
    const loaded = loadEditorialPlan(brandDir);
    expect(loaded.is_default).toBe(true);
    expect(loaded.plan.pillars.length).toBeGreaterThanOrEqual(3);
    expect(loaded.plan.pillars.length).toBeLessThanOrEqual(5);
    expect(loaded.plan.mix_ratio).toEqual({
      value_empathy_pct: 70,
      trend_interact_pct: 20,
      direct_offer_pct: 10,
    });
    expect(loaded.plan.weekly_slots.map((slot) => slot.day)).toEqual([
      "mon",
      "tue",
      "wed",
      "thu",
      "fri",
      "sat",
      "sun",
    ]);
    expect(loaded.plan.cooldown_days).toBe(14);
    expect(Array.isArray(loaded.plan.newsjack_keywords)).toBe(true);
    expect(Array.isArray(loaded.plan.newsjack_forbidden_topics)).toBe(true);
  });

  it("寫回保留註解、樂觀鎖成功，舊 sha 回 ConflictError（409）", () => {
    const { brandDir } = setupTenant();
    const plan = defaultEditorialPlan();
    plan.cooldown_days = 10;
    const first = saveEditorialPlan(brandDir, undefined, undefined, plan);
    expect(first.is_default).toBe(false);
    const file = path.join(brandDir, "editorial-plan.yaml");
    const withComment = `# 品牌自訂註解：請保留\n${fs.readFileSync(file, "utf8")}`;
    fs.writeFileSync(file, withComment, "utf8");
    const loaded = loadEditorialPlan(brandDir);
    const nextPlan = { ...loaded.plan, cooldown_days: 21 };
    const saved = saveEditorialPlan(brandDir, undefined, undefined, nextPlan, loaded.sha256);
    expect(saved.plan.cooldown_days).toBe(21);
    const text = fs.readFileSync(file, "utf8");
    expect(text).toContain("# 品牌自訂註解：請保留");
    expect(text).toContain("cooldown_days: 21");
    expect(() =>
      saveEditorialPlan(brandDir, undefined, undefined, nextPlan, loaded.sha256),
    ).toThrow(ConflictError);
    expect(() =>
      saveEditorialPlan(brandDir, undefined, undefined, nextPlan),
    ).toThrow(ConflictError);
  });

  it("無效支柱數或比例合計被 ValidationError 拒絕", () => {
    const plan = defaultEditorialPlan();
    expect(() =>
      validateEditorialPlan({ ...plan, pillars: plan.pillars.slice(0, 2) }),
    ).toThrow(ValidationError);
    expect(() =>
      validateEditorialPlan({
        ...plan,
        mix_ratio: { value_empathy_pct: 60, trend_interact_pct: 20, direct_offer_pct: 10 },
      }),
    ).toThrow(ValidationError);
  });
});

describe("M8 模組 2：14 天反重複記憶庫與 Prompt 注入", () => {
  const now = new Date("2026-12-23T12:00:00.000Z");

  it("掃描近 cooldown_days 的 story_masters，排除過期、統計 5 視角與過熱、組裝 exclude_prompt_block", () => {
    const { workspace, tenantDir } = setupTenant();
    seedCampaign(tenantDir, "camp-recent-a", "2026-12-22T10:00:00.000Z", [
      {
        master_id: "m1",
        pillar: "practical_value",
        target_scene_id: "TS1",
        selling_axis: "use_case",
        perspective_lens: "empathy",
        source_trigger: "evergreen_scene",
        topic_fingerprint: "fp-a1",
      },
      {
        master_id: "m2",
        pillar: "scene_story",
        target_scene_id: "TS2",
        selling_axis: "pain_anxiety",
        perspective_lens: "empathy",
        source_trigger: "evergreen_scene",
        topic_fingerprint: "fp-a2",
      },
    ]);
    seedCampaign(tenantDir, "camp-recent-b", "2026-12-21T10:00:00.000Z", [
      {
        master_id: "m3",
        pillar: "trend_view",
        target_scene_id: "TS3",
        selling_axis: "product_feature",
        perspective_lens: "practitioner",
        source_trigger: "newsjack",
        topic_fingerprint: "fp-b1",
      },
    ]);
    seedCampaign(tenantDir, "camp-old", "2026-11-01T10:00:00.000Z", [
      {
        master_id: "m-old",
        pillar: "practical_value",
        perspective_lens: "simplifier",
        topic_fingerprint: "fp-old",
      },
    ]);
    const snapshot = buildAntiFatigueSnapshot({
      workspace,
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      now,
      plan: defaultEditorialPlan(),
      planIsDefault: true,
    });
    expect(snapshot.scanned_campaigns).toBe(2);
    expect(snapshot.recent_items.map((item) => item.topic_fingerprint)).toEqual([
      "fp-a1",
      "fp-a2",
      "fp-b1",
    ]);
    expect(snapshot.blocked_fingerprints).toEqual(["fp-a1", "fp-a2", "fp-b1"]);
    expect(snapshot.lens_counts.empathy).toBe(2);
    expect(snapshot.lens_counts.practitioner).toBe(1);
    expect(snapshot.lens_counts.contrarian).toBe(0);
    expect(snapshot.overused_lenses).toEqual(["empathy"]);
    expect(snapshot.recommended_next_slot.perspective_lens).not.toBe("empathy");
    expect(snapshot.exclude_prompt_block).toContain("禁止重用指紋");
    expect(snapshot.exclude_prompt_block).toContain("fp-a1");
    expect(snapshot.exclude_prompt_block).toContain("近期過熱視角：empathy");
    expect(antiFatiguePromptBlock(workspace, "demo-tenant", "nordic-roast", { now })).toContain(
      "fp-a1",
    );
  });

  it("無歷史題材且無自訂 plan 時 exclude_prompt_block 為空字串", () => {
    const { workspace } = setupTenant();
    const snapshot = buildAntiFatigueSnapshot({
      workspace,
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      now,
      plan: defaultEditorialPlan(),
      planIsDefault: true,
    });
    expect(snapshot.exclude_prompt_block).toBe("");
    expect(antiFatiguePromptBlock(workspace, "demo-tenant", "nordic-roast", { now })).toBe("");
  });

  it("state-machine 在 S2 Prompt 自動注入反重複排除清單", async () => {
    const { temp, tenantDir } = setupTenant();
    seedCampaign(tenantDir, "camp-history", "2026-12-22T10:00:00.000Z", [
      {
        master_id: "m-history",
        pillar: "practical_value",
        perspective_lens: "empathy",
        topic_fingerprint: "fp-history",
      },
    ]);
    const engine = new CampaignEngine({
      tenantsRoot: temp.tenantsRoot,
      registryDir,
      model: mockModel(),
    });
    const { campaignDir } = await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      campaignId: "camp-m8-prompt",
    });
    const statePath = path.join(campaignDir, "campaign_state.json");
    const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as any;
    for (const id of ["S0_CATALOG", "S1A_PM_MACRO", "S1B_PM_PRODUCT"]) {
      if (state.stages[id]) {
        state.stages[id].status = "approved";
        state.stages[id].attempts = 1;
        state.stages[id].approved_at = "2026-12-23T00:00:00.000Z";
      }
    }
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
    fs.mkdirSync(path.join(campaignDir, "artifacts"), { recursive: true });
    fs.writeFileSync(
      path.join(campaignDir, "artifacts", "02b_positioning.json"),
      JSON.stringify({ product_id: "prod_starter_box", report_path: "drafts/02b_positioning.md" }),
      "utf8",
    );
    let capturedPrompt = "";
    const streamFn: StreamFn = (_model, context) => {
      const lastUser = [...context.messages].reverse().find((message: any) => message.role === "user") as any;
      capturedPrompt =
        typeof lastUser?.content === "string"
          ? lastUser.content
          : Array.isArray(lastUser?.content)
            ? lastUser.content.map((part: any) => (part?.type === "text" ? part.text : "")).join("\n")
            : "";
      return streamWithToolCalls([]);
    };
    const engine2 = new CampaignEngine({
      tenantsRoot: temp.tenantsRoot,
      registryDir,
      model: mockModel(),
      streamFn,
    });
    await engine2.resumeCampaign("demo-tenant", "nordic-roast", "camp-m8-prompt");
    expect(capturedPrompt).toContain("近 14 天反重複排除清單");
    expect(capturedPrompt).toContain("fp-history");
  });
});

describe("M8 模組 3：時事借勢兩道 0-token 濾網", () => {
  const plan = {
    ...defaultEditorialPlan(),
    newsjack_keywords: ["AI", "永續"],
    newsjack_forbidden_topics: ["裁員"],
  };
  const snapshot = {
    brand_id: "nordic-roast",
    cooldown_days: 14,
    window_start: "2026-12-09T00:00:00.000Z",
    scanned_campaigns: 1,
    recent_items: [],
    blocked_fingerprints: ["blocked-1"],
    lens_counts: { contrarian: 0, practitioner: 0, futurist: 0, empathy: 2, simplifier: 0 },
    overused_lenses: ["empathy"],
    recommended_next_slot: {
      day: "wed",
      tier: "hub" as const,
      pillar_id: "practical_value",
      pillar_name: "實用指南",
      perspective_lens: "futurist" as const,
      preferred_carriers: ["social_post"],
      source_trigger: "newsjack" as const,
      reason: "test",
    },
    exclude_prompt_block: "test",
  };

  it("危機／悲劇與品牌禁蹭一律 rejected_crisis；低相關、冷卻、通過配對分流", () => {
    const evaluation = evaluateNewsjackCandidates({
      plan,
      snapshot,
      candidates: [
        { title: "地震傷亡最新消息", summary: "災情擴大", fingerprint: "crisis-1" },
        { title: "大型裁員潮來襲", summary: "產業震盪", fingerprint: "brand-1" },
        { title: "今天午餐吃什麼", summary: "美食", fingerprint: "low-1" },
        { title: "AI 新工具觀察", summary: "永續與 AI 的變化", fingerprint: "blocked-1" },
        { title: "AI 與永續新趨勢", summary: "產業變化", fingerprint: "new-1" },
      ],
    });
    const statuses = evaluation.results.map((result) => result.status);
    expect(statuses).toEqual([
      "rejected_crisis",
      "rejected_crisis",
      "rejected_low_relevance",
      "rejected_cooldown",
      "approved_brief",
    ]);
    expect(evaluation.results[0]?.reason).toContain("地震傷亡");
    expect(evaluation.results[1]?.reason).toContain("裁員");
    expect(evaluation.results[3]?.reason).toContain("blocked-1");
    const brief = evaluation.results[4]?.newsjack_brief;
    expect(brief).toBeDefined();
    expect(brief?.source_trigger).toBe("newsjack");
    expect(brief?.draft_only).toBe(true);
    expect(brief?.perspective_lens).toBe("futurist");
    expect(brief?.perspective_lens).not.toBe("empathy");
    expect(brief?.pillar_id).toBe("practical_value");
    expect(brief?.topic_fingerprint).toContain("new-1");
    expect(brief?.topic_fingerprint).not.toContain("nj_nj_");
    expect(evaluation.counts.approved_brief).toBe(1);
    expect(evaluation.counts.rejected_crisis).toBe(2);
    expect(evaluation.counts.rejected_low_relevance).toBe(1);
    expect(evaluation.counts.rejected_cooldown).toBe(1);
  });
});

describe("M8 模組 3：daily-trend-newsjack loop tick", () => {
  it("YAML 9 要素合法；無訊號 skipped_noop；有訊號產草稿與結構化提案", async () => {
    const spec = parseYaml(
      fs.readFileSync(path.join(registryDir, "loops", "daily-trend-newsjack.yaml"), "utf8"),
    );
    expect(() => validateLoopSpec(spec, "daily-trend-newsjack")).not.toThrow();
    expect((spec as any).check_cadence).toBe("daily");
    expect((spec as any).cooldown_sec).toBe(21600);
    expect((spec as any).probe).toBe("trend-newsjack");
    expect((spec as any).handler).toBe("daily-trend-newsjack");

    const { temp, tenantDir } = setupTenant();
    enableLoops(tenantDir);
    const scheduler = new DefaultLoopScheduler({ tenantsRoot: temp.tenantsRoot, registryDir });
    const noop = await scheduler.tick("demo-tenant", "nordic-roast", "daily-trend-newsjack", {
      now: new Date("2026-12-23T09:00:00.000Z"),
    });
    expect(noop.status).toBe("skipped_noop");

    const completed = await scheduler.tick("demo-tenant", "nordic-roast", "daily-trend-newsjack", {
      now: new Date("2026-12-23T10:00:00.000Z"),
      signals: [
        {
          key: "newsjack:trend-1",
          label: "產業趨勢報告",
          message: "產業趨勢與新品發表觀察",
          data: { title: "產業趨勢報告出爐", summary: "新品發表與市場變化", fingerprint: "loop-fp-1" },
        },
      ],
    });
    expect(completed.status).toBe("completed");
    expect(completed.output_path).toBeTruthy();
    expect(completed.proposal_path).toBeTruthy();
    const report = fs.readFileSync(path.join(tenantDir, completed.output_path!), "utf8");
    expect(report).toContain("時事借勢評估結果");
    expect(report).toContain("approved_brief");
    expect(report).toContain("source_trigger=newsjack");
    const sidecar = JSON.parse(
      fs.readFileSync(path.join(tenantDir, completed.proposal_path!), "utf8"),
    ) as any;
    expect(sidecar.approved_briefs).toHaveLength(1);
    expect(sidecar.results[0].newsjack_brief.source_trigger).toBe("newsjack");
    expect(sidecar.results[0].newsjack_brief.draft_only).toBe(true);
  });
});

describe("M8 模組 4：4 個 REST API", () => {
  it("editorial-plan GET/PUT 樂觀鎖 409、anti-fatigue GET、newsjack evaluate POST", async () => {
    const { temp, tenantDir } = setupTenant();
    seedCampaign(tenantDir, "camp-api", "2026-12-22T10:00:00.000Z", [
      {
        master_id: "m-api",
        pillar: "practical_value",
        perspective_lens: "empathy",
        topic_fingerprint: "fp-api",
      },
    ]);
    const app = createUiApp({
      tenantsRoot: temp.tenantsRoot,
      registryDir,
      serveSpa: false,
    });
    const getPlan = await app.request("/api/brands/demo-tenant/nordic-roast/editorial-plan");
    expect(getPlan.status).toBe(200);
    const planBody = (await getPlan.json()) as any;
    expect(planBody.ok).toBe(true);
    expect(planBody.is_default).toBe(true);
    expect(planBody.plan.pillars.length).toBeGreaterThanOrEqual(3);
    const nextPlan = { ...planBody.plan, cooldown_days: 20 };
    const putRes = await app.request("/api/brands/demo-tenant/nordic-roast/editorial-plan", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": planBody.sha256 },
      body: JSON.stringify({ plan: nextPlan }),
    });
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as any;
    expect(putBody.ok).toBe(true);
    expect(putBody.plan.cooldown_days).toBe(20);
    expect(putBody.is_default).toBe(false);
    const stalePut = await app.request("/api/brands/demo-tenant/nordic-roast/editorial-plan", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": planBody.sha256 },
      body: JSON.stringify({ plan: nextPlan }),
    });
    expect(stalePut.status).toBe(409);

    const antiRes = await app.request("/api/brands/demo-tenant/nordic-roast/anti-fatigue");
    expect(antiRes.status).toBe(200);
    const antiBody = (await antiRes.json()) as any;
    expect(antiBody.ok).toBe(true);
    expect(antiBody.blocked_fingerprints).toContain("fp-api");
    expect(antiBody.snapshot.blocked_fingerprints).toContain("fp-api");

    const evalRes = await app.request("/api/brands/demo-tenant/nordic-roast/newsjack/evaluate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        candidates: [
          { title: "地震傷亡消息", fingerprint: "crisis-api" },
          { title: "產業趨勢報告", summary: "新品發表", fingerprint: "new-api" },
        ],
      }),
    });
    expect(evalRes.status).toBe(200);
    const evalBody = (await evalRes.json()) as any;
    expect(evalBody.ok).toBe(true);
    expect(evalBody.results.map((result: any) => result.status)).toEqual([
      "rejected_crisis",
      "approved_brief",
    ]);
  });
});
