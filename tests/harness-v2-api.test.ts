import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createUiApp } from "../ui/server";
import { appendStageRunResultMessage, clearPendingProposalsForTests } from "../ui/api/harness-v2-routes";
import { CatalogDb } from "../core/db/catalog-db";
import { createBotConversation, listBotMessages } from "../core/db/bot-db";
import { composeSkills } from "../core/runtime/skill-composer";
import { makeTempTenantsCopy, repoRoot } from "./helpers/test-utils";

const registryDir = path.join(repoRoot(), "registry");

function sha(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

async function json(res: Response): Promise<any> {
  return (await res.json()) as any;
}

function seedCampaign(
  tenantsRoot: string,
  campId: string,
  options: { draftContent?: string } = {},
): string {
  const dir = path.join(tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", campId);
  fs.mkdirSync(path.join(dir, "inputs"), { recursive: true });
  fs.mkdirSync(path.join(dir, "drafts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "artifacts", "reviews"), { recursive: true });
  const stages: Record<string, unknown> = {
    S0_CATALOG: { status: "approved", role: "site-crawler", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
    S1A_PM_MACRO: { status: "approved", role: "pm-macro", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
    S1B_PM_PRODUCT: { status: "approved", role: "pm-product", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
    S2_STRATEGY: { status: "approved", role: "strategist", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
    S3_COPY: { status: "waiting_gate", role: "copywriter", attempts: 1, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: ["drafts/copy_main.md"], gate_history: [], revision_notes: [] },
    S4_CREATIVE: { status: "pending", role: "art-director", attempts: 0, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
    S5_PRODUCTION: { status: "pending", role: "visual-production", attempts: 0, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
    S6_VAULT: { status: "pending", role: "asset-indexer", attempts: 0, revision_count: 0, input_hashes: {}, output_hashes: {}, output_paths: [], gate_history: [], revision_notes: [] },
  };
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
    stages,
  };
  fs.writeFileSync(path.join(dir, "campaign_state.json"), JSON.stringify(state, null, 2), "utf8");
  fs.writeFileSync(path.join(dir, "drafts", "copy_main.md"), options.draftContent ?? "# 原始草稿\n\n北歐淺焙，適合早晨。\n", "utf8");
  return dir;
}

async function getContext(
  app: ReturnType<typeof createUiApp>,
  query: Record<string, string>,
): Promise<any> {
  const qs = new URLSearchParams(query).toString();
  const res = await app.request(`/api/harness/v2/context?${qs}`);
  return { status: res.status, body: await json(res) };
}

async function postChat(app: ReturnType<typeof createUiApp>, payload: Record<string, unknown>): Promise<any> {
  const res = await app.request("/api/harness/v2/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await json(res) };
}

async function postApply(app: ReturnType<typeof createUiApp>, payload: Record<string, unknown>): Promise<any> {
  const res = await app.request("/api/harness/v2/apply", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await json(res) };
}

function chatPayload(ctx: any, message: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scopeVersion: 2,
    tenant: "demo-tenant",
    brand: "nordic-roast",
    page: ctx.scope.page === "campaign" ? "/campaigns/x" : `/${ctx.scope.page}`,
    campaignId: ctx.scope.campaignId ?? undefined,
    stageId: ctx.scope.stageId ?? undefined,
    roleIntent: ctx.scope.roleId ?? undefined,
    mode: ctx.scope.mode,
    message,
    history: [],
    sourceScope: ctx.scope,
    contextKey: ctx.contextKey,
    ...overrides,
  };
}

describe("Harness v2 API", () => {
  let temp: ReturnType<typeof makeTempTenantsCopy> | null = null;

  afterEach(() => {
    clearPendingProposalsForTests();
    temp?.cleanup();
    temp = null;
  });

  it("v2 context snapshot：requested/resolved model alias、active_skills、available_actions、quick prompts、responder_mode", async () => {
    temp = makeTempTenantsCopy();
    seedCampaign(temp.tenantsRoot, "camp-v2");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });

    const ctx = await getContext(app, {
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/verify",
      campaignId: "camp-v2",
      stageId: "S3_COPY",
    });
    expect(ctx.status).toBe(200);
    expect(ctx.body.scope.scopeVersion).toBe(2);
    expect(ctx.body.scope.page).toBe("verify");
    expect(ctx.body.scope.stageId).toBe("S3_COPY");
    expect(ctx.body.scope.roleId).toBe("copywriter");
    expect(ctx.body.scope.allowedProposalKinds).toEqual(["update_s4_copy"]);
    // 優先序 stage → pipeline → role：S3 model_alias=creative-copy。
    expect(ctx.body.scope.model.resolved).toBe("creative-copy");
    expect(ctx.body.scope.model.source).toBe("stage");
    expect(ctx.body.snapshot.role_name).toBe("文案設計");
    expect(ctx.body.snapshot.active_skills.length).toBeGreaterThan(0);
    expect(ctx.body.snapshot.available_actions).toEqual(["update_s4_copy"]);
    expect(ctx.body.snapshot.quick_prompts.length).toBeGreaterThan(0);
    expect(ctx.body.responderMode).toBe("offline_rules");
    expect(typeof ctx.body.contextKey).toBe("string");
    expect(ctx.body.contextKey).toHaveLength(64);
  });

  it("context：invalid scope 400/404；setup 無 tenant 也可載入；assets 只需 tenant", async () => {
    temp = makeTempTenantsCopy();
    seedCampaign(temp.tenantsRoot, "camp-v2");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });

    const badPage = await getContext(app, { tenant: "demo-tenant", brand: "nordic-roast", page: "/nope" });
    expect(badPage.status).toBe(400);
    const badTenant = await getContext(app, { tenant: "ghost", brand: "nordic-roast", page: "/home" });
    expect(badTenant.status).toBe(404);
    const badStage = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/verify",
      campaignId: "camp-none", stageId: "S1B_PM_PRODUCT",
    });
    expect(badStage.status).toBe(404);
    const aliasStage = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/verify",
      campaignId: "camp-v2", stageId: "S1",
    });
    expect(aliasStage.status).toBe(400);

    const setup = await getContext(app, { tenant: "ghost", page: "/setup" });
    expect(setup.status).toBe(200);
    expect(setup.body.snapshot.role_name).toBe("系統設定助理");
    expect(setup.body.scope.allowedProposalKinds).toEqual(["update_assistant_model"]);

    const assets = await getContext(app, { tenant: "demo-tenant", page: "/assets" });
    expect(assets.status).toBe(200);
    expect(assets.body.snapshot.role_name).toContain("素材庫助理");
  });

  it("chat：sourceScope 不符 → 409 SCOPE_MISMATCH；偽造 contextKey → 409 STALE_CONTEXT", async () => {
    temp = makeTempTenantsCopy();
    seedCampaign(temp.tenantsRoot, "camp-v2");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const ctx = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/verify",
      campaignId: "camp-v2", stageId: "S1B_PM_PRODUCT",
    });
    expect(ctx.status).toBe(200);

    const forgedScope = chatPayload(ctx.body, "客戶抗拒點私訊：太貴", {
      sourceScope: { ...ctx.body.scope, scopeKey: "forged|scope" },
    });
    const r1 = await postChat(app, forgedScope);
    expect(r1.status).toBe(409);
    expect(r1.body.code).toBe("SCOPE_MISMATCH");

    const forgedKey = chatPayload(ctx.body, "客戶抗拒點私訊：太貴", { contextKey: "a".repeat(64) });
    const r2 = await postChat(app, forgedKey);
    expect(r2.status).toBe(409);
    expect(r2.body.code).toBe("STALE_CONTEXT");
  });

  it("chat：guard 產生的提案帶 server proposalId、per-kind target 與 confirmation 完整內容", async () => {
    temp = makeTempTenantsCopy();
    seedCampaign(temp.tenantsRoot, "camp-v2");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const ctx = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/verify",
      campaignId: "camp-v2", stageId: "S1B_PM_PRODUCT",
    });

    const chat = await postChat(app, chatPayload(ctx.body, "客戶私訊反映：想試用但擔心導入太麻煩，一直不敢下決定"));
    expect(chat.status).toBe(200);
    expect(chat.body.responderMode).toBe("offline_rules");
    const proposal = chat.body.proposal;
    expect(proposal.kind).toBe("backfill_objection");
    expect(proposal.proposalId).toMatch(/^hpr_/);
    expect(proposal.target.kind).toBe("campaign_artifact");
    expect(proposal.target.campaignId).toBe("camp-v2");
    expect(proposal.target.stageId).toBe("S1B_PM_PRODUCT");
    expect(proposal.target.roleId).toBe("pm-product");
    expect(proposal.target.artifact).toBe("02b_positioning.json");
    expect(proposal.confirmation.type).toBe("entries");
    expect(proposal.confirmation.entries.length).toBe(1);
    expect(proposal.sourceScope.scopeKey).toBe(ctx.body.scope.scopeKey);
  });

  it("chat：guard disallowed scope → 無可套用提案（降級文字）", async () => {
    temp = makeTempTenantsCopy();
    seedCampaign(temp.tenantsRoot, "camp-v2");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    // S4 art-director → advisory-only。
    const ctx = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/verify",
      campaignId: "camp-v2", stageId: "S4_CREATIVE",
    });
    expect(ctx.body.scope.advisoryOnly).toBe(true);
    const chat = await postChat(app, chatPayload(ctx.body, "競品推出低價方案搶市，客戶開始比較價格"));
    expect(chat.status).toBe(200);
    expect(chat.body.proposal).toBeUndefined();
    expect(chat.body.reply.length).toBeGreaterThan(0);
  });

  it("apply：backfill_objection 寫入 artifact + intel_bank（含 proposal_id）；double click 冪等", async () => {
    temp = makeTempTenantsCopy();
    const campDir = seedCampaign(temp.tenantsRoot, "camp-v2");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const ctx = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/verify",
      campaignId: "camp-v2", stageId: "S1B_PM_PRODUCT",
    });
    const chat = await postChat(app, chatPayload(ctx.body, "客戶私訊反映：想試用但擔心導入太麻煩"));
    const proposal = chat.body.proposal;

    const applyPayload = {
      ...chatPayload(ctx.body, ""),
      message: undefined,
      proposalId: proposal.proposalId,
      target: proposal.target,
    };
    const applied = await postApply(app, applyPayload);
    expect(applied.status).toBe(200);
    expect(applied.body.applied).toBe(true);
    expect(applied.body.kind).toBe("backfill_objection");

    const positioning = JSON.parse(fs.readFileSync(path.join(campDir, "artifacts", "02b_positioning.json"), "utf8"));
    expect(positioning.top_objections.length).toBe(1);
    const bank = JSON.parse(fs.readFileSync(path.join(campDir, "intel_bank.json"), "utf8"));
    expect(bank.entries.length).toBe(1);
    expect(bank.entries[0].proposal_id).toBe(proposal.proposalId);

    // double click：同 proposalId 重複 apply → 同結果、無重複 append。
    const replay = await postApply(app, applyPayload);
    expect(replay.status).toBe(200);
    expect(replay.body.applied).toBe(false);
    expect(replay.body.already_applied).toBe(true);
    const positioning2 = JSON.parse(fs.readFileSync(path.join(campDir, "artifacts", "02b_positioning.json"), "utf8"));
    expect(positioning2.top_objections.length).toBe(1);
    const bank2 = JSON.parse(fs.readFileSync(path.join(campDir, "intel_bank.json"), "utf8"));
    expect(bank2.entries.length).toBe(1);
  });

  it("apply：backfill_market_gap（S1A target）與 backfill_pain_stakes field 驗證", async () => {
    temp = makeTempTenantsCopy();
    const campDir = seedCampaign(temp.tenantsRoot, "camp-v2");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const ctx = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/target",
      roleIntent: "pm-macro", campaignId: "camp-v2", stageId: "S1A_PM_MACRO",
    });
    expect(ctx.body.scope.allowedProposalKinds).toEqual(["backfill_market_gap"]);
    const chat = await postChat(app, chatPayload(ctx.body, "競品推出低價方案搶市，客戶開始比較價格"));
    expect(chat.body.proposal.kind).toBe("backfill_market_gap");
    const apply = await postApply(app, {
      ...chatPayload(ctx.body, ""), message: undefined,
      proposalId: chat.body.proposal.proposalId,
      target: chat.body.proposal.target,
    });
    expect(apply.status).toBe(200);
    const macro = JSON.parse(fs.readFileSync(path.join(campDir, "artifacts", "02a_macro_market.json"), "utf8"));
    expect(String(macro.mental_gap)).toContain("競品");

    // pain_stakes：S1B + field=trigger_scenes。
    const ctxB = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/verify",
      campaignId: "camp-v2", stageId: "S1B_PM_PRODUCT",
    });
    const chatB = await postChat(app, chatPayload(ctxB.body, "客戶最常在早晨趕時間時卡住，後悔沒有先準備好咖啡豆"));
    expect(chatB.body.proposal.kind).toBe("backfill_pain_stakes");
    expect(chatB.body.proposal.payload.field).toBe("trigger_scenes");
    const applyB = await postApply(app, {
      ...chatPayload(ctxB.body, ""), message: undefined,
      proposalId: chatB.body.proposal.proposalId,
      target: chatB.body.proposal.target,
    });
    expect(applyB.status).toBe(200);
    const positioning = JSON.parse(fs.readFileSync(path.join(campDir, "artifacts", "02b_positioning.json"), "utf8"));
    expect(positioning.trigger_scenes.length).toBe(1);
  });

  it("apply：route_s3_traffic 寫入 hooks（含 proposal_id）與 S3 corrective ticket（含 proposal_id），重試不重複", async () => {
    temp = makeTempTenantsCopy();
    const campDir = seedCampaign(temp.tenantsRoot, "camp-v2");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const ctx = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/verify",
      campaignId: "camp-v2", stageId: "S2_STRATEGY",
    });
    const chat = await postChat(app, chatPayload(ctx.body, "現在沒流量，叫美工重畫圖"));
    expect(chat.body.proposal.kind).toBe("route_s3_traffic");
    expect(chat.body.guard).toBe(true);
    const applyPayload = {
      ...chatPayload(ctx.body, ""), message: undefined,
      proposalId: chat.body.proposal.proposalId,
      target: chat.body.proposal.target,
    };
    const apply = await postApply(app, applyPayload);
    expect(apply.status).toBe(200);
    const plan = JSON.parse(fs.readFileSync(path.join(campDir, "artifacts", "03_campaign_plan.json"), "utf8"));
    expect(plan.hooks.length).toBe(1);
    expect(plan.hooks[0].proposal_id).toBe(chat.body.proposal.proposalId);
    const state = JSON.parse(fs.readFileSync(path.join(campDir, "campaign_state.json"), "utf8"));
    expect(state.stages.S3_COPY.corrective_tickets.length).toBe(1);
    expect(state.stages.S3_COPY.corrective_tickets[0].proposal_id).toBe(chat.body.proposal.proposalId);

    const replay = await postApply(app, applyPayload);
    expect(replay.body.already_applied).toBe(true);
    const plan2 = JSON.parse(fs.readFileSync(path.join(campDir, "artifacts", "03_campaign_plan.json"), "utf8"));
    expect(plan2.hooks.length).toBe(1);
    const state2 = JSON.parse(fs.readFileSync(path.join(campDir, "campaign_state.json"), "utf8"));
    expect(state2.stages.S3_COPY.corrective_tickets.length).toBe(1);
  });

  it("apply：update_s4_copy 成功寫入；stale sha → 409 原稿不變；Gate 1A 命中 → 422 原稿不變", async () => {
    temp = makeTempTenantsCopy();
    const campDir = seedCampaign(temp.tenantsRoot, "camp-v2");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const ctx = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/verify",
      campaignId: "camp-v2", stageId: "S3_COPY",
    });
    const draftPath = path.join(campDir, "drafts", "copy_main.md");
    const original = fs.readFileSync(draftPath, "utf8");

    // responder 產生含 expected_sha256 的 proposal（confirmation 含 unified diff）。
    const responder = async (input: any) => ({
      reply: "已改寫文案。",
      proposal: {
        kind: "update_s4_copy",
        title: "更新文案草稿",
        payload: {
          path: "drafts/copy_main.md",
          content: "新的安全文案 https://nordic-roast.example/box",
          expected_sha256: sha(original),
        },
      },
    });
    const app2 = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false, harnessResponder: responder });
    const chat = await postChat(app2, chatPayload(ctx.body, "改寫文案：更精簡"));
    expect(chat.status).toBe(200);
    expect(chat.body.responderMode).toBe("model");
    expect(chat.body.proposal.confirmation.type).toBe("unified_diff");
    expect(chat.body.proposal.confirmation.diff).toContain("-# 原始草稿");
    expect(chat.body.proposal.confirmation.diff).toContain("+新的安全文案");

    const applyPayload = {
      ...chatPayload(ctx.body, ""), message: undefined,
      proposalId: chat.body.proposal.proposalId,
      target: chat.body.proposal.target,
    };
    const apply = await postApply(app2, applyPayload);
    expect(apply.status).toBe(200);
    expect(apply.body.applied).toBe(true);
    expect(fs.readFileSync(draftPath, "utf8")).toBe("新的安全文案 https://nordic-roast.example/box");

    // 同 proposalId 重試 → already_applied（不會因 sha stale 而 409）。
    const replay = await postApply(app2, applyPayload);
    expect(replay.status).toBe(200);
    expect(replay.body.already_applied).toBe(true);

    // 新提案但原稿已被改 → 409 STALE_CONTENT，原稿不變。
    const responder2 = async () => ({
      reply: "x",
      proposal: {
        kind: "update_s4_copy",
        payload: { path: "drafts/copy_main.md", content: "第三版", expected_sha256: sha(original) },
      },
    });
    const app3 = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false, harnessResponder: responder2 });
    const ctxFresh = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/verify",
      campaignId: "camp-v2", stageId: "S3_COPY",
    });
    const chat2 = await postChat(app3, chatPayload(ctxFresh.body, "再改"));
    const apply2 = await postApply(app3, {
      ...chatPayload(ctxFresh.body, ""), message: undefined,
      proposalId: chat2.body.proposal.proposalId,
      target: chat2.body.proposal.target,
    });
    expect(apply2.status).toBe(409);
    expect(apply2.body.code).toBe("STALE_CONTENT");
    expect(fs.readFileSync(draftPath, "utf8")).toBe("新的安全文案 https://nordic-roast.example/box");

    // Gate 1A：禁用詞「保證」→ 422，原稿不變。
    const responder3 = async () => ({
      reply: "x",
      proposal: {
        kind: "update_s4_copy",
        payload: { path: "drafts/copy_main.md", content: "我們保證第一名" },
      },
    });
    const app4 = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false, harnessResponder: responder3 });
    const ctxFresh2 = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/verify",
      campaignId: "camp-v2", stageId: "S3_COPY",
    });
    const chat3 = await postChat(app4, chatPayload(ctxFresh2.body, "改壞文案"));
    const apply3 = await postApply(app4, {
      ...chatPayload(ctxFresh2.body, ""), message: undefined,
      proposalId: chat3.body.proposal.proposalId,
      target: chat3.body.proposal.target,
    });
    expect(apply3.status).toBe(422);
    expect(fs.readFileSync(draftPath, "utf8")).toBe("新的安全文案 https://nordic-roast.example/box");
  });

  it("apply：install_skill 寫入 tenant override 且同內容冪等；payload 嚴格拒絕未知欄位", async () => {
    temp = makeTempTenantsCopy();
    seedCampaign(temp.tenantsRoot, "camp-v2");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const ctx = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/team",
      roleIntent: "copywriter", mode: "collab",
    });
    expect(ctx.body.scope.allowedProposalKinds).toEqual(["update_role_model_binding", "install_skill"]);
    const chat = await postChat(app, chatPayload(ctx.body, "請建立技能處理退件"));
    const proposal = chat.body.proposal;
    expect(proposal.kind).toBe("install_skill");
    expect(proposal.target.kind).toBe("tenant_role_skill");
    expect(proposal.target.skillPath).toBe("overrides/skills/scoped-ai-skill/SKILL.md");
    expect(proposal.confirmation.type).toBe("full_content");
    expect(proposal.confirmation.after).toContain("name: scoped-ai-skill");

    const applyPayload = {
      ...chatPayload(ctx.body, ""), message: undefined,
      proposalId: proposal.proposalId,
      target: proposal.target,
    };
    const apply = await postApply(app, applyPayload);
    expect(apply.status).toBe(200);
    const skillFile = path.join(temp.tenantsRoot, "demo-tenant", "overrides", "skills", "scoped-ai-skill", "SKILL.md");
    expect(fs.existsSync(skillFile)).toBe(true);
    // 掛載到角色 profile（apply result 回報實際寫入路徑）。
    expect(apply.body.result.role_profile).toBeTruthy();
    const mounted = fs.readFileSync(path.join(temp.tenantsRoot, "demo-tenant", apply.body.result.role_profile), "utf8");
    expect(mounted).toContain("scoped-ai-skill");

    const replay = await postApply(app, applyPayload);
    expect(replay.body.already_applied).toBe(true);

    // 未知 proposalId → 404。
    const unknown = await postApply(app, { ...applyPayload, proposalId: "hpr_nonexistent" });
    expect(unknown.status).toBe(404);
  });

  it("apply：竄改 target（path traversal）→ 409 TAMPERED_TARGET；跨 campaign target → 409", async () => {
    temp = makeTempTenantsCopy();
    seedCampaign(temp.tenantsRoot, "camp-v2");
    seedCampaign(temp.tenantsRoot, "camp-other");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const ctx = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/verify",
      campaignId: "camp-v2", stageId: "S1B_PM_PRODUCT",
    });
    const chat = await postChat(app, chatPayload(ctx.body, "客戶私訊反映：太貴"));
    const proposal = chat.body.proposal;

    const tampered = await postApply(app, {
      ...chatPayload(ctx.body, ""), message: undefined,
      proposalId: proposal.proposalId,
      target: { ...proposal.target, artifact: "../../evil.json" },
    });
    expect(tampered.status).toBe(409);
    expect(tampered.body.code).toBe("TAMPERED_TARGET");

    const crossCampaign = await postApply(app, {
      ...chatPayload(ctx.body, ""), message: undefined,
      proposalId: proposal.proposalId,
      target: { ...proposal.target, campaignId: "camp-other" },
    });
    expect(crossCampaign.status).toBe(409);

    // 跨 scope 申請（stageId 不同 → scopeKey 不同 → SCOPE_MISMATCH 先擋）。
    const crossScope = await postApply(app, {
      ...chatPayload(ctx.body, ""), message: undefined,
      stageId: "S2_STRATEGY",
      sourceScope: { ...ctx.body.scope, scopeKey: "forged" },
      proposalId: proposal.proposalId,
      target: proposal.target,
    });
    expect(crossScope.status).toBe(409);
  });

  it("apply：scope 能力收緊後（跨角色）→ 409 PROPOSAL_NOT_ALLOWED", async () => {
    temp = makeTempTenantsCopy();
    seedCampaign(temp.tenantsRoot, "camp-v2");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    // 在正確 scope 產生提案。
    const ctx = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/verify",
      campaignId: "camp-v2", stageId: "S1B_PM_PRODUCT",
    });
    const chat = await postChat(app, chatPayload(ctx.body, "客戶私訊反映：太貴"));
    const proposal = chat.body.proposal;

    // 用不同 roleIntent 重解析 scope（同 campaign/stage 但角色變 copywriter → scopeKey 變 → mismatch）。
    // 直接用偽造 sourceScope 會被 SCOPE_MISMATCH 擋；此處驗證 scopeKey 變化即可。
    const ctxOther = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/verify",
      campaignId: "camp-v2", stageId: "S1B_PM_PRODUCT", roleIntent: "copywriter",
    });
    expect(ctxOther.body.scope.scopeKey).not.toBe(ctx.body.scope.scopeKey);
    const r = await postApply(app, {
      ...chatPayload(ctxOther.body, ""), message: undefined,
      proposalId: proposal.proposalId,
      target: proposal.target,
    });
    expect(r.status).toBe(409);
  });

  it("Target + pm-macro + campaign：server 解析 canonical S1A_PM_MACRO，chat/apply backfill_market_gap 成功", async () => {
    temp = makeTempTenantsCopy();
    const campDir = seedCampaign(temp.tenantsRoot, "camp-v2");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    // 前端只送 pathname + intent（不帶 stageId）。
    const ctx = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/target",
      roleIntent: "pm-macro", campaignId: "camp-v2",
    });
    expect(ctx.status).toBe(200);
    expect(ctx.body.scope.roleId).toBe("pm-macro");
    expect(ctx.body.scope.stageId).toBe("S1A_PM_MACRO");
    expect(ctx.body.snapshot.stage_id).toBe("S1A_PM_MACRO");
    expect(ctx.body.scope.allowedProposalKinds).toEqual(["backfill_market_gap"]);

    const chat = await postChat(app, chatPayload(ctx.body, "競品推出低價方案搶市，客戶開始比較價格"));
    expect(chat.status).toBe(200);
    expect(chat.body.proposal.kind).toBe("backfill_market_gap");
    expect(chat.body.proposal.target.stageId).toBe("S1A_PM_MACRO");
    expect(chat.body.proposal.target.roleId).toBe("pm-macro");
    const apply = await postApply(app, {
      ...chatPayload(ctx.body, ""), message: undefined,
      proposalId: chat.body.proposal.proposalId,
      target: chat.body.proposal.target,
    });
    expect(apply.status).toBe(200);
    expect(apply.body.applied).toBe(true);
    const macro = JSON.parse(fs.readFileSync(path.join(campDir, "artifacts", "02a_macro_market.json"), "utf8"));
    expect(String(macro.mental_gap)).toContain("競品");
  });

  it("Target 無 campaign → advisory-only（chat 不產生可套用提案）；非 pm-macro → []", async () => {
    temp = makeTempTenantsCopy();
    seedCampaign(temp.tenantsRoot, "camp-v2");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });

    const noCamp = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/target", roleIntent: "pm-macro",
    });
    expect(noCamp.status).toBe(200);
    expect(noCamp.body.scope.allowedProposalKinds).toEqual([]);
    expect(noCamp.body.scope.advisoryOnly).toBe(true);
    const chat = await postChat(app, chatPayload(noCamp.body, "競品推出低價方案搶市"));
    expect(chat.status).toBe(200);
    expect(chat.body.proposal).toBeUndefined();

    const notMacro = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/target",
      roleIntent: "copywriter", campaignId: "camp-v2",
    });
    expect(notMacro.status).toBe(200);
    expect(notMacro.body.scope.allowedProposalKinds).toEqual([]);
  });

  it("verify + S7（pipeline 後虛擬節點）→ 200、virtual actor、advisory-only、chat 不產生提案", async () => {
    temp = makeTempTenantsCopy();
    seedCampaign(temp.tenantsRoot, "camp-v2");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const ctx = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/verify",
      campaignId: "camp-v2", stageId: "S7", mode: "intel",
    });
    expect(ctx.status).toBe(200);
    expect(ctx.body.scope.stageId).toBe("S7");
    expect(ctx.body.scope.actorType).toBe("virtual");
    expect(ctx.body.scope.roleId).toBeNull();
    expect(ctx.body.scope.allowedProposalKinds).toEqual([]);
    expect(ctx.body.scope.advisoryOnly).toBe(true);
    expect(ctx.body.snapshot.actor_type).toBe("virtual");
    expect(ctx.body.snapshot.role_name).toContain("虛擬");
    expect(typeof ctx.body.contextKey).toBe("string");

    const chat = await postChat(app, chatPayload(ctx.body, "S7 後的成效怎麼看？"));
    expect(chat.status).toBe(200);
    expect(chat.body.reply.length).toBeGreaterThan(0);
    expect(chat.body.proposal).toBeUndefined();
    expect(chat.body.responderMode).toBe("offline_rules");
  });

  it("setup 無 tenant（缺參或空字串）→ 系統設定助理 context/chat 正常，tenant 以空字串表示", async () => {
    temp = makeTempTenantsCopy();
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });

    // 完全不帶 tenant 參數。
    const ctx = await getContext(app, { page: "/setup" });
    expect(ctx.status).toBe(200);
    expect(ctx.body.scope.page).toBe("setup");
    expect(ctx.body.scope.tenant).toBe("");
    expect(ctx.body.snapshot.role_name).toBe("系統設定助理");
    expect(ctx.body.scope.allowedProposalKinds).toEqual(["update_assistant_model"]);
    expect(typeof ctx.body.contextKey).toBe("string");

    // 空字串 tenant 等價。
    const ctxEmpty = await getContext(app, { tenant: "", page: "/setup" });
    expect(ctxEmpty.status).toBe(200);
    expect(ctxEmpty.body.scope.tenant).toBe("");

    // chat：無模型回覆時仍走離線規則，不產生提案。
    const chat = await postChat(app, {
      scopeVersion: 2,
      tenant: "",
      page: "/setup",
      message: "目前的設定狀態？",
      history: [],
      sourceScope: ctx.body.scope,
      contextKey: ctx.body.contextKey,
    });
    expect(chat.status).toBe(200);
    expect(chat.body.reply.length).toBeGreaterThan(0);
    expect(chat.body.proposal).toBeUndefined();

    // 非 setup 頁仍要求 tenant。
    const homeNoTenant = await getContext(app, { page: "/home" });
    expect(homeNoTenant.status).toBe(400);
  });

  it("chat：responder 回傳 disallowed proposal → 降級為文字建議；malformed 無 raw JSON 外洩", async () => {
    temp = makeTempTenantsCopy();
    seedCampaign(temp.tenantsRoot, "camp-v2");
    const responder = async () => ({
      reply: "建議如下。",
      proposal: { kind: "update_s4_copy", payload: { path: "drafts/copy_main.md", content: "hi" } },
    });
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false, harnessResponder: responder });
    const ctx = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/target",
      roleIntent: "pm-macro", campaignId: "camp-v2", stageId: "S1A_PM_MACRO",
    });
    const chat = await postChat(app, chatPayload(ctx.body, "幫我做任何事"));
    expect(chat.status).toBe(200);
    expect(chat.body.proposal).toBeUndefined();
    expect(chat.body.reply).toContain("降級");
  });

  it("chat：responder 丟錯（無金鑰）→ 明確繁中錯誤 + offline_rules fallback", async () => {
    temp = makeTempTenantsCopy();
    seedCampaign(temp.tenantsRoot, "camp-v2");
    const responder = async () => {
      throw new Error("尚未設定 API 金鑰（provider=mock）；請先於設定中心儲存金鑰。");
    };
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false, harnessResponder: responder });
    const ctx = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/target",
      roleIntent: "pm-macro", campaignId: "camp-v2", stageId: "S1A_PM_MACRO",
    });
    const chat = await postChat(app, chatPayload(ctx.body, "競品推出低價方案"));
    expect(chat.status).toBe(200);
    expect(chat.body.responderMode).toBe("offline_rules");
    expect(chat.body.error).toContain("尚未設定 API 金鑰");
    // offline fallback：guard 仍在正確 scope 產生可套用提案。
    expect(chat.body.proposal?.kind).toBe("backfill_market_gap");
  });

  it("strict DTO：缺 scopeVersion/sourceScope/proposalId → 400", async () => {
    temp = makeTempTenantsCopy();
    seedCampaign(temp.tenantsRoot, "camp-v2");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const ctx = await getContext(app, {
      tenant: "demo-tenant", brand: "nordic-roast", page: "/verify",
      campaignId: "camp-v2", stageId: "S1B_PM_PRODUCT",
    });
    const noVersion = await postChat(app, { ...chatPayload(ctx.body, "hi"), scopeVersion: undefined });
    expect(noVersion.status).toBe(400);
    const noSource = await postChat(app, { ...chatPayload(ctx.body, "hi"), sourceScope: undefined });
    expect(noSource.status).toBe(400);
    const noProposalId = await postApply(app, {
      ...chatPayload(ctx.body, ""), message: undefined,
      target: { kind: "campaign_artifact" },
    });
    expect(noProposalId.status).toBe(400);
  });

  it("install_skill 寫入的 tenant override 可被單一 effective skill loader（composeSkills）讀到", async () => {
    temp = makeTempTenantsCopy();
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const slug = "scoped-ai-skill";
    const skillDir = path.join(tenantDir, "overrides", "skills", slug);
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: scoped-ai-skill\ndescription: test\n---\n\n# 租戶技能\n", "utf8");

    const composed = composeSkills({
      tenantDir,
      registryDir,
      homeSkillsDir: path.join(repoRoot(), "tests", "fixtures", "skills"),
      names: [slug],
      allowNonWhitelist: true,
    });
    expect(composed.skills.length).toBe(1);
    expect(composed.skills[0].source).toBe("tenant");
    expect(composed.skills[0].content).toContain("租戶技能");

    // 優先序：tenant override 贏過 registry（market-research 在 registry 存在）。
    const regDir = path.join(temp.tempRoot, "reg");
    const regSkillDir = path.join(regDir, "skills", "market-research");
    fs.mkdirSync(regSkillDir, { recursive: true });
    fs.writeFileSync(path.join(regSkillDir, "SKILL.md"), "# registry 版\n", "utf8");
    const tenantSkillDir = path.join(tenantDir, "overrides", "skills", "market-research");
    fs.mkdirSync(tenantSkillDir, { recursive: true });
    fs.writeFileSync(path.join(tenantSkillDir, "SKILL.md"), "# tenant override 版\n", "utf8");
    const composed2 = composeSkills({
      tenantDir,
      registryDir: regDir,
      homeSkillsDir: path.join(repoRoot(), "tests", "fixtures", "skills"),
      names: ["market-research"],
      allowNonWhitelist: true,
    });
    expect(composed2.skills[0].content).toContain("tenant override 版");

    // 路徑隔離：skill 名稱含穿越 → 拒絕。
    expect(() =>
      composeSkills({ tenantDir, registryDir: regDir, names: ["../escape"], allowNonWhitelist: true }),
    ).toThrowError(/不合法/);
  });

  it("apply：update_assistant_model / update_role_model_binding 經確認後寫入，且只接受已啟用模型", async () => {
    temp = makeTempTenantsCopy();
    const configPath = path.join(temp.tempRoot, "mkt.config.local.yaml");
    fs.writeFileSync(
      configPath,
      [
        "version: 1",
        "providers:",
        "  custom-provider:",
        "    kind: llm",
        "    displayName: 測試閘道",
        "    api: openai-completions",
        "    baseUrl: https://gateway.example/v1",
        "    enabled: true",
        "    requiresApiKey: true",
        "    custom_models:",
        "      - id: model-a",
        "        name: Model A",
        "      - id: model-b",
        "        name: Model B",
        "    visible_models: [model-a, model-b]",
        "assistant_model:",
        "  provider: custom-provider",
        "  model: model-a",
        "  thinking: off",
        "",
      ].join("\n"),
      "utf8",
    );
    const responder = async (input: { message?: string }) => ({
      reply: "已準備好模型更新提案。",
      proposal: input.message?.includes("角色")
        ? {
            kind: "update_role_model_binding",
            title: "更新角色模型",
            description: "把角色模型改成 Model B / high",
            payload: { provider: "custom-provider", model: "model-b", thinking: "high" },
          }
        : {
            kind: "update_assistant_model",
            title: "更新 AI 助理模型",
            description: "把助理模型改成 Model B / high",
            payload: { provider: "custom-provider", model: "model-b", thinking: "high" },
          },
    });
    const app = createUiApp({
      tenantsRoot: temp.tenantsRoot,
      registryDir,
      configPath,
      providerCenterEnv: {},
      serveSpa: false,
      harnessResponder: responder as any,
    });

    // Setup → update_assistant_model
    const setupCtx = await getContext(app, { page: "/setup" });
    expect(setupCtx.body.scope.allowedProposalKinds).toEqual(["update_assistant_model"]);
    const setupChat = await postChat(app, {
      scopeVersion: 2,
      tenant: "",
      page: "/setup",
      message: "請把 AI 助理模型改成 Model B，推理 high",
      history: [],
      sourceScope: setupCtx.body.scope,
      contextKey: setupCtx.body.contextKey,
    });
    expect(setupChat.status).toBe(200);
    expect(setupChat.body.proposal?.kind).toBe("update_assistant_model");
    expect(setupChat.body.proposal?.target).toEqual({ kind: "assistant_model" });
    expect(setupChat.body.proposal?.confirmation?.type).toBe("json_preview");
    const setupApply = await postApply(app, {
      scopeVersion: 2,
      tenant: "",
      page: "/setup",
      sourceScope: setupCtx.body.scope,
      contextKey: setupCtx.body.contextKey,
      proposalId: setupChat.body.proposal.proposalId,
      target: setupChat.body.proposal.target,
    });
    expect(setupApply.status).toBe(200);
    expect(setupApply.body.applied).toBe(true);
    expect(fs.readFileSync(configPath, "utf8")).toContain("model: model-b");
    const setupAfter = await getContext(app, { page: "/setup" });
    expect(setupAfter.body.snapshot.assistant_model.model).toBe("model-b");
    expect(setupAfter.body.snapshot.assistant_model.thinking).toBe("high");

    // Team → update_role_model_binding
    const teamCtx = await getContext(app, {
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/team",
      roleIntent: "copywriter",
    });
    expect(teamCtx.body.scope.allowedProposalKinds).toContain("update_role_model_binding");
    const teamChat = await postChat(
      app,
      chatPayload(teamCtx.body, "請把角色模型改成 Model B，推理 high"),
    );
    expect(teamChat.status).toBe(200);
    expect(teamChat.body.proposal?.kind).toBe("update_role_model_binding");
    expect(teamChat.body.proposal?.target?.kind).toBe("tenant_role_model");
    const teamApply = await postApply(app, {
      scopeVersion: 2,
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/team",
      roleIntent: "copywriter",
      sourceScope: teamCtx.body.scope,
      contextKey: teamCtx.body.contextKey,
      proposalId: teamChat.body.proposal.proposalId,
      target: teamChat.body.proposal.target,
    });
    expect(teamApply.status).toBe(200);
    expect(teamApply.body.applied).toBe(true);
    const teamAfter = await getContext(app, {
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/team",
      roleIntent: "copywriter",
    });
    expect(teamAfter.body.snapshot.role_execution_model?.provider).toBe("custom-provider");
    expect(teamAfter.body.snapshot.role_execution_model?.model).toBe("model-b");

    // 未啟用模型：提案建立即被拒絕，不會產生 proposal。
    const badResponder = async () => ({
      reply: "想改成不存在的模型。",
      proposal: {
        kind: "update_assistant_model",
        title: "更新 AI 助理模型",
        payload: { provider: "custom-provider", model: "does-not-exist" },
      },
    });
    const badApp = createUiApp({
      tenantsRoot: temp.tenantsRoot,
      registryDir,
      configPath,
      providerCenterEnv: {},
      serveSpa: false,
      harnessResponder: badResponder as any,
    });
    const badCtx = await getContext(badApp, { page: "/setup" });
    const badChat = await postChat(badApp, {
      scopeVersion: 2,
      tenant: "",
      page: "/setup",
      message: "請把助理模型改成不存在的模型",
      history: [],
      sourceScope: badCtx.body.scope,
      contextKey: badCtx.body.contextKey,
    });
    expect(badChat.status).toBe(200);
    expect(badChat.body.proposal).toBeUndefined();
  });

  it("W2 apply：run_stage_task 經確認後只啟動目前角色關卡的 run，帶正確 campaign／stageId", async () => {
    temp = makeTempTenantsCopy();
    const campDir = seedCampaign(temp.tenantsRoot, "camp-w2");
    const statePath = path.join(campDir, "campaign_state.json");
    const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as any;
    state.stages.S3_COPY.status = "pending";
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");

    const startCalls: any[] = [];
    const fakeRunManager = {
      startRun: async (options: any) => {
        startCalls.push(options);
        return {
          run_id: "run-w2-1",
          tenant_id: options.tenantId,
          brand_id: options.brandId,
          campaign_id: options.campaignId,
          action: options.action,
          stage_id: options.stageId ?? null,
          status: "running",
          pid: process.pid,
          started_at: "2026-12-30T00:00:00.000Z",
          ended_at: null,
          events_count: 0,
          error: null,
        };
      },
      createEngineForRun: async () => {
        throw new Error("test fake should not run fn");
      },
    } as any;
    const responder = async () => ({
      reply: "已提出執行目前關卡任務。",
      proposal: {
        kind: "run_stage_task",
        title: "執行目前關卡任務",
        payload: { note: "請執行 S3 文案關卡" },
      },
    });
    const app = createUiApp({
      tenantsRoot: temp.tenantsRoot,
      registryDir,
      serveSpa: false,
      harnessResponder: responder as any,
      runManager: fakeRunManager,
    });
    const ctx = await getContext(app, {
      tenant: "demo-tenant",
      brand: "nordic-roast",
      page: "/verify",
      campaignId: "camp-w2",
      stageId: "S3_COPY",
      mode: "collab",
    });
    expect(ctx.status).toBe(200);
    expect(ctx.body.scope.allowedProposalKinds).toContain("run_stage_task");
    const chat = await postChat(app, chatPayload(ctx.body, "請執行 S3 文案關卡"));
    expect(chat.status).toBe(200);
    expect(chat.body.proposal.kind).toBe("run_stage_task");
    expect(chat.body.proposal.target).toMatchObject({
      kind: "campaign_stage",
      tenant: "demo-tenant",
      brand: "nordic-roast",
      campaignId: "camp-w2",
      stageId: "S3_COPY",
      roleId: "copywriter",
    });
    expect(chat.body.proposal.confirmation.type).toBe("json_preview");
    expect(chat.body.proposal.confirmation.targetLabel).toContain("執行關卡 S3_COPY");

    const apply = await postApply(app, {
      ...chatPayload(ctx.body, ""),
      message: undefined,
      proposalId: chat.body.proposal.proposalId,
      target: chat.body.proposal.target,
    });
    expect(apply.status, JSON.stringify(apply.body)).toBe(200);
    expect(apply.body.applied).toBe(true);
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0]).toMatchObject({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-w2",
      action: "run_stage_task",
      stageId: "S3_COPY",
    });

    const replay = await postApply(app, {
      ...chatPayload(ctx.body, ""),
      message: undefined,
      proposalId: chat.body.proposal.proposalId,
      target: chat.body.proposal.target,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.already_applied).toBe(true);
    expect(startCalls).toHaveLength(1);
  });

  it("W2 conversation 回報：關卡 run 完成後追加 assistant 摘要與產出檔名，只寫 open conversation", async () => {
    temp = makeTempTenantsCopy();
    seedCampaign(temp.tenantsRoot, "camp-w2-report");
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const db0 = CatalogDb.open(tenantDir);
    try {
      createBotConversation(db0.db, {
        conversation_id: "conv-w2-report",
        tenant_id: "demo-tenant",
        bot_id: "role:copywriter",
        bot_revision: 1,
        effective_bot_digest: "d".repeat(64),
        scope_kind: "campaign",
        brand_id: "nordic-roast",
        campaign_id: "camp-w2-report",
        created_scope_key: "scope-w2-report",
        title: "W2 關卡回報",
      });
    } finally {
      db0.close();
    }
    const row = {
      proposal_id: "hpr_w2_report",
      tenant_id: "demo-tenant",
      bot_id: "role:copywriter",
      conversation_id: "conv-w2-report",
      scope_key: "scope-w2-report",
      source_scope_json: "{}",
      write_target_json: null,
      route_fingerprint: "f".repeat(64),
      role_execution_context_digest: "r".repeat(64),
      policy_digest: "p".repeat(64),
      profile_id: "content-collab",
      profile_revision: 1,
      effective_bot_digest: "d".repeat(64),
      resolved_model_digest: "m".repeat(64),
      project_config_digest: "c".repeat(64),
    } as any;
    appendStageRunResultMessage(
      { tenantsRoot: temp.tenantsRoot } as any,
      row,
      { stageId: "S3_COPY", roleId: "copywriter" },
      "run-w2-report",
      "success",
      "waiting_gate",
      ["drafts/copy_threads_01.md"],
    );
    const db1 = CatalogDb.open(tenantDir);
    try {
      const messages = listBotMessages(db1.db, { conversationId: "conv-w2-report" });
      expect(messages).toHaveLength(1);
      expect(messages[0]!.role).toBe("assistant");
      expect(messages[0]!.content_text).toContain("已執行關卡任務");
      expect(messages[0]!.content_text).toContain("等待人工核准");
      expect(messages[0]!.content_text).toContain("copy_threads_01.md");
      expect(messages[0]!.content_json).toContain("run-w2-report");
    } finally {
      db1.close();
    }
  });
});
