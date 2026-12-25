import { describe, expect, it } from "vitest";
import type { HarnessProposalV2, HarnessScopeV2, HarnessSnapshotV2 } from "../shared/types";
import {
  applyBlockReason,
  buildChatHistory,
  buildHarnessScopeInput,
  buildQuickChips,
  contextGreeting,
  contextPlaceholder,
  proposalNeedsCampaign,
  quickPromptLabel,
  resolveHarnessScopeReadiness,
  safeDisplayText,
  scopeBucketKey,
  type HarnessScopeReadinessInput,
} from "../ui/web/src/harnessRail";

function scope(overrides: Partial<HarnessScopeV2> = {}): HarnessScopeV2 {
  return {
    scopeVersion: 2,
    scopeKey: "demo|brand|team|-|-|copywriter|-|collab",
    tenant: "demo",
    brand: "brand",
    page: "team",
    campaignId: null,
    stageId: null,
    roleId: "copywriter",
    actorType: "role",
    mode: "collab",
    workflowId: null,
    allowedTools: [],
    allowedProposalKinds: ["install_skill"],
    availableActions: ["install_skill"],
    advisoryOnly: false,
    model: { requested: null, resolved: "balanced", source: "config" },
    ...overrides,
  };
}

function proposal(overrides: Partial<HarnessProposalV2> = {}): HarnessProposalV2 {
  const sourceScope = overrides.sourceScope ?? scope();
  return {
    proposalId: "hpr_1",
    kind: "install_skill",
    title: "安裝技能",
    description: "",
    sourceScope,
    target: {
      kind: "tenant_role_skill",
      tenant: "demo",
      roleId: "copywriter",
      slug: "my-skill",
      skillPath: "overrides/skills/my-skill/SKILL.md",
    },
    payload: { slug: "my-skill", skill_md: "# hi" },
    confirmation: { type: "full_content", targetLabel: "tenant=demo / role=copywriter", after: "# hi" },
    ...overrides,
  };
}

function snapshot(overrides: Partial<HarnessSnapshotV2> = {}): HarnessSnapshotV2 {
  return {
    role_id: "copywriter",
    role_name: "文案設計",
    actor_type: "role",
    page: "team",
    stage_id: null,
    model: { requested: null, resolved: "balanced", source: "config" },
    locked_truths: [],
    hard_boundaries: [],
    active_skills: [],
    allowed_proposal_kinds: ["install_skill"],
    available_actions: ["install_skill"],
    advisory_only: false,
    quick_prompts: [],
    ...overrides,
  };
}

describe("harnessRail：scope input（只送 pathname + 明確 intent）", () => {
  it("Team 帶 roleIntent；不自行補 strategist", () => {
    const input = buildHarnessScopeInput({
      pathname: "/team",
      tenantId: "demo",
      brandId: "brand",
      campaignId: "camp1",
      intent: { pageKey: "team", roleIntent: "copywriter", stageId: null, workflowId: null },
      mode: "collab",
    });
    expect(input).toEqual({
      tenant: "demo",
      brand: "brand",
      page: "/team",
      campaignId: "camp1",
      roleIntent: "copywriter",
      mode: "collab",
    });
  });

  it("Home 沒 intent 時不送 roleIntent（server 會回 workspace assistant）", () => {
    const input = buildHarnessScopeInput({
      pathname: "/",
      tenantId: "demo",
      brandId: "brand",
      campaignId: "camp1",
      intent: null,
      mode: "intel",
    });
    expect(input.roleIntent).toBeUndefined();
    expect(input.page).toBe("/");
  });

  it("Verify 帶 canonical stageId + roleIntent；非 canonical stage 忽略", () => {
    const ok = buildHarnessScopeInput({
      pathname: "/verify",
      tenantId: "demo",
      brandId: "brand",
      campaignId: "camp1",
      intent: { pageKey: "verify", roleIntent: "pm-product", stageId: "S1B_PM_PRODUCT", workflowId: null },
      mode: "collab",
    });
    expect(ok.stageId).toBe("S1B_PM_PRODUCT");
    expect(ok.roleIntent).toBe("pm-product");
    const bad = buildHarnessScopeInput({
      pathname: "/verify",
      tenantId: "demo",
      brandId: "brand",
      campaignId: "camp1",
      intent: { pageKey: "verify", roleIntent: null, stageId: "S1B", workflowId: null },
      mode: "collab",
    });
    expect(bad.stageId).toBeUndefined();
  });

  it("Workflow 只帶 workflowId + stageId，不送 roleIntent", () => {
    const input = buildHarnessScopeInput({
      pathname: "/workflow",
      tenantId: "demo",
      brandId: "brand",
      campaignId: "camp1",
      intent: {
        pageKey: "workflow",
        roleIntent: "copywriter",
        stageId: "S2_STRATEGY",
        workflowId: "full-launch",
      },
      mode: "intel",
    });
    expect(input.workflowId).toBe("full-launch");
    expect(input.stageId).toBe("S2_STRATEGY");
    expect(input.roleIntent).toBeUndefined();
    const noCampaign = buildHarnessScopeInput({
      pathname: "/workflow",
      tenantId: "demo",
      brandId: "brand",
      campaignId: "",
      intent: {
        pageKey: "workflow",
        roleIntent: null,
        stageId: "S2_STRATEGY",
        workflowId: "full-launch",
      },
      mode: "intel",
    });
    expect(noCampaign.workflowId).toBe("full-launch");
    expect(noCampaign.stageId).toBeUndefined();
  });

  it("Assets 送 tenant + roleIntent + 選取 asset，不帶 top bar brand/campaign；Setup 完全不帶 tenant/brand", () => {
    const assets = buildHarnessScopeInput({
      pathname: "/assets",
      tenantId: "demo",
      brandId: "brand",
      campaignId: "camp1",
      intent: { pageKey: "assets", roleIntent: "art-director", stageId: null, workflowId: null },
      mode: "intel",
      selectedAssetId: "42",
    });
    expect(assets.brand).toBeUndefined();
    expect(assets.campaignId).toBeUndefined();
    expect(assets.roleIntent).toBe("art-director");
    expect(assets.assetId).toBe("42");
    expect(assets.tenant).toBe("demo");
    const setup = buildHarnessScopeInput({
      pathname: "/setup",
      tenantId: "demo",
      brandId: "brand",
      campaignId: "camp1",
      intent: null,
      mode: "intel",
    });
    expect(setup.tenant).toBeUndefined();
    expect(setup.brand).toBeUndefined();
    expect(setup.campaignId).toBeUndefined();
    expect(setup.page).toBe("/setup");
  });

  it("其他頁面的 intent 不會套用到目前頁面", () => {
    const input = buildHarnessScopeInput({
      pathname: "/target",
      tenantId: "demo",
      brandId: "brand",
      campaignId: "camp1",
      intent: { pageKey: "team", roleIntent: "copywriter", stageId: null, workflowId: null },
      mode: "intel",
    });
    expect(input.roleIntent).toBeUndefined();
  });
});

describe("harnessRail：回覆淨化與 quick chips", () => {
  it("malformed / 純 JSON 不直接顯示 raw JSON；合法 JSON 取 reply", () => {
    expect(safeDisplayText("{not valid json")).toBe("（AI 回覆格式異常，已隱藏原始內容）");
    expect(safeDisplayText('{"foo": 1}')).toBe("（AI 回覆格式異常，已隱藏原始內容）");
    expect(safeDisplayText('{"reply": "已收到情報"}')).toBe("已收到情報");
    expect(safeDisplayText('```json\n{"message":"ok"}\n```')).toBe("ok");
    expect(safeDisplayText("一般回覆文字")).toBe("一般回覆文字");
    expect(safeDisplayText("  ")).toBe("");
  });

  it("quick chips 由 server prompts 產生，標籤縮短但訊息保留原文", () => {
    const chips = buildQuickChips([
      "競品動向與市場缺口情報",
      "客戶抗拒點私訊",
      "客戶抗拒點私訊",
      "觀察到競品降價 displacement",
    ]);
    expect(chips.length).toBe(3);
    expect(chips[0]).toEqual({ label: "競品動態", message: "競品動向與市場缺口情報" });
    expect(chips[1]).toEqual({ label: "抗拒點私訊", message: "客戶抗拒點私訊" });
    expect(quickPromptLabel("客戶真實痛點場景")).toBe("真實痛點場景");
    expect(quickPromptLabel("")).toBe("");
  });

  it("history 只帶目前 bucket 的 user/ai 純文字，跳過錯誤與 pending，限制則數與長度", () => {
    const messages = [
      { role: "user" as const, text: "u1" },
      { role: "ai" as const, text: "a1" },
      { role: "ai" as const, text: "失敗", error: true },
      { role: "user" as const, text: "u2", pending: true },
      { role: "user" as const, text: "x".repeat(20) },
    ];
    const history = buildChatHistory(messages, { limit: 2, maxChars: 5 });
    expect(history).toEqual([
      { role: "assistant", content: "a1" },
      { role: "user", content: "xxxxx" },
    ]);
  });
});

describe("harnessRail：apply 前置檢查與文案", () => {
  it("install_skill 無 campaignId 也可套用（Team 租戶角色技能）", () => {
    const s = scope({ campaignId: null, roleId: "copywriter", allowedProposalKinds: ["install_skill"] });
    expect(proposalNeedsCampaign(proposal())).toBe(false);
    expect(applyBlockReason(proposal({ sourceScope: s }), s)).toBeNull();
  });

  it("AI 助理模型與角色模型提案可套用，但角色目標必須與 scope 相符", () => {
    const s = scope({ allowedProposalKinds: ["update_assistant_model", "update_role_model_binding"] });
    const assistant = proposal({
      kind: "update_assistant_model",
      sourceScope: s,
      target: { kind: "assistant_model" },
      payload: { provider: "p", model: "m" },
    });
    expect(applyBlockReason(assistant, s)).toBeNull();
    const roleModel = proposal({
      kind: "update_role_model_binding",
      sourceScope: s,
      target: { kind: "tenant_role_model", tenant: "demo", roleId: "copywriter" },
      payload: { provider: "p", model: "m" },
    });
    expect(applyBlockReason(roleModel, s)).toBeNull();
    const wrongRole = proposal({
      ...roleModel,
      target: { kind: "tenant_role_model", tenant: "demo", roleId: "strategist" },
    });
    expect(applyBlockReason(wrongRole, s)).toContain("不同");
  });

  it("campaign-scoped 提案無 campId 時禁用並提示先選專案，不自動選第一個", () => {
    const s = scope({
      page: "target",
      scopeKey: "demo|brand|target|-|-|pm-macro|-|intel",
      roleId: "pm-macro",
      allowedProposalKinds: ["backfill_market_gap"],
      campaignId: null,
    });
    const p = proposal({
      kind: "backfill_market_gap",
      sourceScope: s,
      target: {
        kind: "campaign_artifact",
        tenant: "demo",
        brand: "brand",
        campaignId: "camp1",
        stageId: "S1A_PM_MACRO",
        roleId: "pm-macro",
        artifact: "02a_macro_market.json",
      },
    });
    expect(proposalNeedsCampaign(p)).toBe(true);
    expect(applyBlockReason(p, s)).toContain("先選定專案");
    const withCamp = scope({ ...s, campaignId: "camp1" });
    expect(applyBlockReason(p, withCamp)).toBeNull();
    const otherCamp = scope({ ...s, campaignId: "camp2" });
    expect(applyBlockReason(p, otherCamp)).toContain("不同");
  });

  it("跨 scope、未允許 kind、未解析 scope 皆禁用", () => {
    const s = scope();
    expect(
      applyBlockReason(proposal({ sourceScope: scope({ scopeKey: "other-scope" }) }), s),
    ).toContain("其他工作範圍");
    expect(
      applyBlockReason(proposal({ kind: "update_s4_copy", sourceScope: s }), s),
    ).toContain("不允許");
    expect(applyBlockReason(proposal(), null)).toContain("尚未解析");
    expect(applyBlockReason(proposal(), s, { contextReady: false })).toContain("尚未解析");
  });

  it("greeting / placeholder 依 server snapshot（advisory vs actionable）", () => {
    const advisory = snapshot({
      role_name: "工作區助理",
      advisory_only: true,
      allowed_proposal_kinds: [],
    });
    expect(contextGreeting(advisory, scope({ advisoryOnly: true, allowedProposalKinds: [] }))).toContain(
      "直接輸入訊息",
    );
    expect(contextGreeting(snapshot(), scope())).toContain("安裝租戶角色技能");
    expect(contextPlaceholder(scope({ page: "team" }), snapshot())).toContain("角色技能");
    expect(contextPlaceholder(scope({ page: "home", advisoryOnly: true }), advisory)).toContain("輸入訊息或提問");
  });

  it("bucket key 含 scopeKey 與 mode", () => {
    expect(scopeBucketKey("a|b", "collab")).toBe("a|b::collab");
    expect(scopeBucketKey("a|b", "collab", "visual-asset-workspace:1:auto")).toBe(
      "a|b::collab::visual-asset-workspace:1:auto",
    );
  });
});

function readiness(overrides: Partial<HarnessScopeReadinessInput> = {}): HarnessScopeReadinessInput {
  return {
    pathname: "/",
    mode: "intel",
    intent: { pageKey: "home", roleIntent: null, stageId: null, workflowId: null },
    tenantId: "demo",
    brandId: "brand",
    campaignId: "camp1",
    workspaceLoading: false,
    campaignsLoading: false,
    rolesLoading: false,
    tenantKnown: true,
    tenantHasBrands: true,
    brandKnown: true,
    campaignKnown: true,
    rolesCount: 12,
    ...overrides,
  };
}

describe("harnessRail：context request gating（前提未齊不 fetch）", () => {
  it("setup 無 tenant/loading 也可立即 ready，且 scopeInput 不帶 tenant", () => {
    const result = resolveHarnessScopeReadiness(
      readiness({
        pathname: "/setup",
        workspaceLoading: true,
        tenantId: "",
        brandId: "",
        campaignId: "",
        tenantKnown: false,
        intent: null,
      }),
    );
    expect(result.status).toBe("ready");
    expect(result.pageKey).toBe("setup");
    expect(result.scopeInput).toEqual({ page: "/setup", mode: "intel" });
  });

  it("workspaceLoading 或 tenant/brand 未齊時 loading/blocked，不產生 scopeInput", () => {
    const loading = resolveHarnessScopeReadiness(readiness({ workspaceLoading: true }));
    expect(loading.status).toBe("loading");
    expect(loading.scopeInput).toBeUndefined();
    const noTenant = resolveHarnessScopeReadiness(readiness({ tenantId: "", tenantKnown: false }));
    expect(noTenant.status).toBe("blocked");
    const unknownTenant = resolveHarnessScopeReadiness(readiness({ tenantKnown: false }));
    expect(unknownTenant.status).toBe("blocked");
    expect(unknownTenant.message).toContain("找不到行銷目標");
    const noBrands = resolveHarnessScopeReadiness(readiness({ tenantHasBrands: false, brandId: "", brandKnown: false }));
    expect(noBrands.status).toBe("blocked");
    const brandSyncing = resolveHarnessScopeReadiness(readiness({ brandId: "", brandKnown: false }));
    expect(brandSyncing.status).toBe("loading");
    const unknownBrand = resolveHarnessScopeReadiness(readiness({ brandKnown: false }));
    expect(unknownBrand.status).toBe("blocked");
    expect(unknownBrand.message).toContain("找不到行銷目標");
  });

  it("home/target 只需 tenant+brand；未載入 campaign 時不送未知 campaignId", () => {
    const home = resolveHarnessScopeReadiness(
      readiness({ pathname: "/", intent: { pageKey: "home", roleIntent: null, stageId: null, workflowId: null }, campaignKnown: false }),
    );
    expect(home.status).toBe("ready");
    expect(home.scopeInput?.brand).toBe("brand");
    expect(home.scopeInput?.campaignId).toBeUndefined();
    const target = resolveHarnessScopeReadiness(
      readiness({ pathname: "/target", intent: { pageKey: "target", roleIntent: "copywriter", stageId: null, workflowId: null } }),
    );
    expect(target.status).toBe("ready");
    expect(target.scopeInput?.roleIntent).toBe("copywriter");
    expect(
      resolveHarnessScopeReadiness(
        readiness({ pathname: "/target", campaignsLoading: true, intent: { pageKey: "target", roleIntent: "pm-macro", stageId: null, workflowId: null } }),
      ).status,
    ).toBe("loading");
  });

  it("assets 只需 tenant，不帶 brand/campaign", () => {
    const result = resolveHarnessScopeReadiness(
      readiness({ pathname: "/assets", brandId: "", brandKnown: false, tenantHasBrands: false, intent: null }),
    );
    expect(result.status).toBe("ready");
    expect(result.scopeInput).toEqual({ tenant: "demo", page: "/assets", mode: "intel" });
  });

  it("team 需要 roles 載入完成 + roleIntent；無角色時 blocked", () => {
    const base = readiness({ pathname: "/team", intent: { pageKey: "team", roleIntent: "copywriter", stageId: null, workflowId: null } });
    expect(resolveHarnessScopeReadiness(base).status).toBe("ready");
    expect(
      resolveHarnessScopeReadiness({ ...base, rolesLoading: true }).status,
    ).toBe("loading");
    expect(
      resolveHarnessScopeReadiness({ ...base, rolesCount: 0, intent: { pageKey: "team", roleIntent: null, stageId: null, workflowId: null } }).status,
    ).toBe("blocked");
    expect(
      resolveHarnessScopeReadiness({ ...base, rolesCount: 3, intent: { pageKey: "team", roleIntent: null, stageId: null, workflowId: null } }).status,
    ).toBe("loading");
  });

  it("workflow 需要 tenant+brand+workflowId；缺 workflowId 不送 request", () => {
    const missing = resolveHarnessScopeReadiness(
      readiness({ pathname: "/workflow", intent: { pageKey: "workflow", roleIntent: null, stageId: "S3_COPY", workflowId: null } }),
    );
    expect(missing.status).toBe("loading");
    expect(missing.scopeInput).toBeUndefined();
    const ok = resolveHarnessScopeReadiness(
      readiness({ pathname: "/workflow", intent: { pageKey: "workflow", roleIntent: null, stageId: "S3_COPY", workflowId: "full-launch" } }),
    );
    expect(ok.status).toBe("ready");
    expect(ok.scopeInput?.workflowId).toBe("full-launch");
    expect(ok.scopeInput?.stageId).toBe("S3_COPY");
    const noCampaign = resolveHarnessScopeReadiness(
      readiness({
        pathname: "/workflow",
        campaignId: "",
        campaignKnown: false,
        intent: { pageKey: "workflow", roleIntent: null, stageId: "S3_COPY", workflowId: "full-launch" },
      }),
    );
    expect(noCampaign.status).toBe("ready");
    expect(noCampaign.scopeInput?.stageId).toBeUndefined();
  });

  it("verify/campaign 需要 campaigns 載入、已知 campaignId、canonical stageId；未知 campaign 不送 request", () => {
    const base = readiness({
      pathname: "/verify",
      intent: { pageKey: "verify", roleIntent: null, stageId: "S1B_PM_PRODUCT", workflowId: null },
    });
    expect(resolveHarnessScopeReadiness(base).status).toBe("ready");
    expect(resolveHarnessScopeReadiness({ ...base, campaignsLoading: true }).status).toBe("loading");
    const noCampaign = resolveHarnessScopeReadiness({ ...base, campaignId: "", campaignKnown: false });
    expect(noCampaign.status).toBe("blocked");
    expect(noCampaign.scopeInput).toBeUndefined();
    const unknownCampaign = resolveHarnessScopeReadiness({ ...base, campaignId: "ghost", campaignKnown: false });
    expect(unknownCampaign.status).toBe("blocked");
    expect(unknownCampaign.message).toContain("找不到專案");
    expect(unknownCampaign.scopeInput).toBeUndefined();
    expect(
      resolveHarnessScopeReadiness({ ...base, intent: { pageKey: "verify", roleIntent: null, stageId: null, workflowId: null } }).status,
    ).toBe("loading");
    expect(
      resolveHarnessScopeReadiness({ ...base, intent: { pageKey: "verify", roleIntent: null, stageId: "S1B", workflowId: null } }).status,
    ).toBe("blocked");
    const s7 = resolveHarnessScopeReadiness({ ...base, intent: { pageKey: "verify", roleIntent: null, stageId: "S7", workflowId: null } });
    expect(s7.status).toBe("ready");
    expect(s7.scopeInput?.stageId).toBe("S7");
    const unknownCampaignRoute = resolveHarnessScopeReadiness({
      ...base,
      pathname: "/campaigns/demo/brand/unknown-campaign-id",
      campaignId: "unknown-campaign-id",
      campaignKnown: false,
      intent: { pageKey: "campaign", roleIntent: null, stageId: "S3_COPY", workflowId: null },
    });
    expect(unknownCampaignRoute.status).toBe("blocked");
    expect(unknownCampaignRoute.scopeInput).toBeUndefined();
  });
});
