import { describe, expect, it } from "vitest";
import {
  buildContextKeyMaterial,
  CANONICAL_STAGE_IDS,
  isCanonicalStageId,
  quickPromptsForScope,
  resolveHarnessScope,
  resolvePageKeyFromPathname,
  ScopeResolutionError,
  type HarnessScopeFacts,
} from "../shared/harness-scope";

const baseFacts: HarnessScopeFacts = {
  tenantExists: true,
  brandExists: true,
  campaignExists: true,
  roleIntentExists: true,
  workflowExists: true,
};

function facts(overrides: Partial<HarnessScopeFacts> = {}): HarnessScopeFacts {
  return { ...baseFacts, ...overrides };
}

describe("shared/harness-scope：canonical stage 與 route alias", () => {
  it("canonical stage id 固定為 S0_CATALOG…S7，且不接受商業別名", () => {
    expect(CANONICAL_STAGE_IDS).toEqual([
      "S0_CATALOG",
      "S1A_PM_MACRO",
      "S1B_PM_PRODUCT",
      "S2_STRATEGY",
      "S3_COPY",
      "S4_CREATIVE",
      "S5_PRODUCTION",
      "S6_VAULT",
      "S7",
    ]);
    expect(isCanonicalStageId("S1A_PM_MACRO")).toBe(true);
    expect(isCanonicalStageId("S7")).toBe(true);
    expect(isCanonicalStageId("S1")).toBe(false);
    expect(isCanonicalStageId("S2")).toBe(false);
    expect(isCanonicalStageId("S3")).toBe(false);
    expect(isCanonicalStageId("s1a_pm_macro")).toBe(false);
  });

  it("pathname 別名換算 page key（/roles /skills→team、/launch→target、/campaigns/*→campaign）", () => {
    expect(resolvePageKeyFromPathname("/")).toBe("home");
    expect(resolvePageKeyFromPathname("/team")).toBe("team");
    expect(resolvePageKeyFromPathname("/roles")).toBe("team");
    expect(resolvePageKeyFromPathname("/skills")).toBe("team");
    expect(resolvePageKeyFromPathname("/target")).toBe("target");
    expect(resolvePageKeyFromPathname("/launch")).toBe("target");
    expect(resolvePageKeyFromPathname("/workflow")).toBe("workflow");
    expect(resolvePageKeyFromPathname("/workflows")).toBe("workflow");
    expect(resolvePageKeyFromPathname("/verify")).toBe("verify");
    expect(resolvePageKeyFromPathname("/campaigns")).toBe("campaign");
    expect(resolvePageKeyFromPathname("/campaigns/camp-1/verify")).toBe("campaign");
    expect(resolvePageKeyFromPathname("/assets")).toBe("assets");
    expect(resolvePageKeyFromPathname("/setup")).toBe("setup");
    expect(resolvePageKeyFromPathname("/no-such-page")).toBeNull();
    expect(resolvePageKeyFromPathname("/..\\evil")).toBeNull();
  });
});

describe("shared/harness-scope：resolver 唯一權威（不得默默回 strategist）", () => {
  it("home 無 roleIntent → workspace assistant（roleId null），不是 strategist", () => {
    const scope = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/home" },
      facts(),
    );
    expect(scope.actorType).toBe("workspace");
    expect(scope.roleId).toBeNull();
    expect(scope.allowedProposalKinds).toEqual([]);
    expect(scope.advisoryOnly).toBe(true);
  });

  it("home 有 roleIntent 用該角色", () => {
    const scope = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/home", roleIntent: "strategist" },
      facts(),
    );
    expect(scope.actorType).toBe("role");
    expect(scope.roleId).toBe("strategist");
  });

  it("team 無角色 → 400 ROLE_REQUIRED（不假造助理）", () => {
    expect(() =>
      resolveHarnessScope({ tenant: "t1", brand: "b1", page: "/team" }, facts()),
    ).toThrowError(ScopeResolutionError);
    try {
      resolveHarnessScope({ tenant: "t1", brand: "b1", page: "/team" }, facts());
    } catch (error) {
      expect((error as ScopeResolutionError).statusCode).toBe(400);
      expect((error as ScopeResolutionError).code).toBe("ROLE_REQUIRED");
    }
  });

  it("team + 角色 + collab → install_skill；intel mode → advisory", () => {
    const collab = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/team", roleIntent: "copywriter", mode: "collab" },
      facts(),
    );
    expect(collab.allowedProposalKinds).toEqual(["update_role_model_binding", "install_skill"]);
    const intel = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/team", roleIntent: "copywriter", mode: "intel" },
      facts(),
    );
    expect(intel.allowedProposalKinds).toEqual(["update_role_model_binding"]);
  });

  it("target 只有 pm-macro 有 backfill_market_gap（需 campaign 解析 S1A）；其他角色 honest boundary", () => {
    const macro = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/target", roleIntent: "pm-macro", campaignId: "c1" },
      facts({ stage: { id: "S1A_PM_MACRO", role: "pm-macro" } }),
    );
    expect(macro.stageId).toBe("S1A_PM_MACRO");
    expect(macro.allowedProposalKinds).toEqual(["backfill_market_gap"]);
    const copy = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/target", roleIntent: "copywriter", campaignId: "c1" },
      facts({ stage: { id: "S1A_PM_MACRO", role: "pm-macro" } }),
    );
    expect(copy.allowedProposalKinds).toEqual([]);
    expect(copy.advisoryOnly).toBe(true);
  });

  it("workflow 必須帶 workflowId 且第一版 advisory-only", () => {
    expect(() =>
      resolveHarnessScope({ tenant: "t1", brand: "b1", page: "/workflow" }, facts()),
    ).toThrowError(/workflowId/);
    const scope = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/workflow", workflowId: "full-launch" },
      facts(),
    );
    expect(scope.allowedProposalKinds).toEqual([]);
    expect(scope.workflowId).toBe("full-launch");
  });

  it("verify 必須帶 stageId；stage+maker 能力矩陣逐格正確", () => {
    expect(() =>
      resolveHarnessScope({ tenant: "t1", brand: "b1", page: "/verify", campaignId: "c1" }, facts()),
    ).toThrowError(/stageId/);

    const matrix: Array<[string, string, string[], string | null]> = [
      ["S1A_PM_MACRO", "pm-macro", ["backfill_market_gap"], null],
      ["S1B_PM_PRODUCT", "pm-product", ["backfill_pain_stakes", "backfill_objection"], null],
      ["S2_STRATEGY", "strategist", ["normalize_creative_brief", "route_s3_traffic"], null],
      ["S3_COPY", "copywriter", ["update_s4_copy"], null],
      ["S4_CREATIVE", "art-director", [], null],
      ["S1A_PM_MACRO", "copywriter", [], null], // 跨角色 → 無能力
      ["S3_COPY", "strategist", [], null], // 跨角色 → 無能力
    ];
    for (const [stageId, role, kinds] of matrix) {
      const scope = resolveHarnessScope(
        { tenant: "t1", brand: "b1", page: "/verify", campaignId: "c1", stageId, roleIntent: role },
        facts({ stage: { id: stageId, role } }),
      );
      expect(scope.allowedProposalKinds).toEqual(kinds);
    }
  });

  it("verify maker fallback：無 roleIntent 時用 stage maker", () => {
    const scope = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/verify", campaignId: "c1", stageId: "S1B_PM_PRODUCT" },
      facts({ stage: { id: "S1B_PM_PRODUCT", role: "pm-product" } }),
    );
    expect(scope.roleId).toBe("pm-product");
    expect(scope.allowedProposalKinds).toEqual(["backfill_pain_stakes", "backfill_objection"]);
  });

  it("checker/reviewer 一律 advisory-only", () => {
    const scope = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/verify", campaignId: "c1", stageId: "S1B_PM_PRODUCT", roleIntent: "reviewers/positioning-auditor" },
      facts({ stage: { id: "S1B_PM_PRODUCT", role: "pm-product" } }),
      { roleIsChecker: true },
    );
    expect(scope.allowedProposalKinds).toEqual([]);
  });

  it("S5/S6 virtual actor advisory-only；S7 為合法 canonical id", () => {
    const s5 = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/verify", campaignId: "c1", stageId: "S5_PRODUCTION" },
      facts({ stage: { id: "S5_PRODUCTION", role: "visual-production" } }),
    );
    expect(s5.actorType).toBe("virtual");
    expect(s5.allowedProposalKinds).toEqual([]);

    // S7 不在 pipeline → 404；提供 stage facts 時 → virtual actor。
    expect(() =>
      resolveHarnessScope(
        { tenant: "t1", brand: "b1", page: "/verify", campaignId: "c1", stageId: "S7" },
        facts({ stage: null }),
      ),
    ).toThrowError(ScopeResolutionError);
    const s7 = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/verify", campaignId: "c1", stageId: "S7" },
      facts({ stage: { id: "S7", role: null } }),
    );
    expect(s7.actorType).toBe("virtual");
    expect(s7.allowedProposalKinds).toEqual([]);
  });

  it("target + pm-macro + campaign：解析 canonical S1A_PM_MACRO；無 campaign 或非 pm-macro → []", () => {
    const withCamp = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/target", roleIntent: "pm-macro", campaignId: "c1" },
      facts({ stage: { id: "S1A_PM_MACRO", role: "pm-macro" } }),
    );
    expect(withCamp.stageId).toBe("S1A_PM_MACRO");
    expect(withCamp.allowedProposalKinds).toEqual(["backfill_market_gap"]);

    // 無 campaign → advisory-only（apply target 需要 campaignId）。
    const noCamp = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/target", roleIntent: "pm-macro" },
      facts(),
    );
    expect(noCamp.allowedProposalKinds).toEqual([]);
    expect(noCamp.advisoryOnly).toBe(true);

    // 非 pm-macro（honest boundary）。
    const notMacro = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/target", roleIntent: "copywriter", campaignId: "c1" },
      facts({ stage: { id: "S1A_PM_MACRO", role: "pm-macro" } }),
    );
    expect(notMacro.allowedProposalKinds).toEqual([]);

    // pipeline 無 S1A facts（stage facts null）→ 不硬造 stageId。
    const noFacts = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/target", roleIntent: "pm-macro", campaignId: "c1" },
      facts({ stage: null }),
    );
    expect(noFacts.stageId).toBeNull();
    expect(noFacts.allowedProposalKinds).toEqual([]);
  });

  it("setup：tenant 空字串可 resolve，tenant 以空字串表示", () => {
    const scope = resolveHarnessScope(
      { tenant: "", page: "/setup" },
      facts({ tenantExists: false, brandExists: false }),
    );
    expect(scope.page).toBe("setup");
    expect(scope.tenant).toBe("");
    expect(scope.actorType).toBe("workspace");
    expect(scope.allowedProposalKinds).toEqual(["update_assistant_model"]);
    expect(scope.advisoryOnly).toBe(false);
    // 非 setup 頁空 tenant → 400。
    expect(() =>
      resolveHarnessScope({ tenant: "", brand: "b1", page: "/home" }, facts()),
    ).toThrowError(ScopeResolutionError);
  });

  it("assets 只需 tenant；setup 無 tenant/brand 也可載入", () => {
    const assets = resolveHarnessScope(
      { tenant: "t1", page: "/assets" },
      facts({ brandExists: false }),
    );
    expect(assets.page).toBe("assets");
    expect(assets.brand).toBeNull();

    const setup = resolveHarnessScope(
      { tenant: "ghost", page: "/setup" },
      facts({ tenantExists: false, brandExists: false }),
    );
    expect(setup.page).toBe("setup");
    expect(setup.actorType).toBe("workspace");
  });

  it("無效 tenant/brand/campaign/stage/role → 400/404，無默默 fallback", () => {
    expect(() =>
      resolveHarnessScope({ tenant: "ghost", brand: "b1", page: "/home" }, facts({ tenantExists: false })),
    ).toThrowError(ScopeResolutionError);
    expect(() =>
      resolveHarnessScope({ tenant: "t1", brand: "ghost", page: "/home" }, facts({ brandExists: false })),
    ).toThrowError(ScopeResolutionError);
    expect(() =>
      resolveHarnessScope({ tenant: "t1", brand: "b1", page: "/home", campaignId: "ghost" }, facts({ campaignExists: false })),
    ).toThrowError(ScopeResolutionError);
    expect(() =>
      resolveHarnessScope({ tenant: "t1", brand: "b1", page: "/home", roleIntent: "ghost" }, facts({ roleIntentExists: false })),
    ).toThrowError(ScopeResolutionError);
    // 商業別名 S1 不是 canonical id → 400 INVALID_STAGE
    try {
      resolveHarnessScope(
        { tenant: "t1", brand: "b1", page: "/verify", campaignId: "c1", stageId: "S1" },
        facts(),
      );
      expect.unreachable();
    } catch (error) {
      expect((error as ScopeResolutionError).code).toBe("INVALID_STAGE");
    }
    // stageId 在 facts 中不存在 → 404
    expect(() =>
      resolveHarnessScope(
        { tenant: "t1", brand: "b1", page: "/verify", campaignId: "c1", stageId: "S2_STRATEGY" },
        facts({ stage: null }),
      ),
    ).toThrowError(ScopeResolutionError);
  });

  it("model alias 優先序 stage → pipeline → role → config；requested 顯示角色別名", () => {
    const byStage = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/verify", campaignId: "c1", stageId: "S3_COPY", roleIntent: "copywriter" },
      facts({ stage: { id: "S3_COPY", role: "copywriter", modelAlias: "creative-copy" }, pipelineDefaultModelAlias: "reasoning-high", roleModelAlias: "balanced" }),
    );
    expect(byStage.model).toEqual({ requested: "balanced", resolved: "creative-copy", source: "stage" });

    const byPipeline = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/verify", campaignId: "c1", stageId: "S3_COPY", roleIntent: "copywriter" },
      facts({ stage: { id: "S3_COPY", role: "copywriter" }, pipelineDefaultModelAlias: "reasoning-high", roleModelAlias: "fast-json" }),
    );
    expect(byPipeline.model.resolved).toBe("reasoning-high");
    expect(byPipeline.model.source).toBe("pipeline");
    expect(byPipeline.model.requested).toBe("fast-json");

    const byRole = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/home", roleIntent: "strategist" },
      facts({ roleModelAlias: "reasoning-high" }),
    );
    expect(byRole.model.resolved).toBe("reasoning-high");
    expect(byRole.model.source).toBe("role");

    const byConfig = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/home" },
      facts(),
      { configDefaultModelAlias: "general-balanced" },
    );
    expect(byConfig.model.resolved).toBe("general-balanced");
    expect(byConfig.model.source).toBe("config");
  });

  it("active_skills 與 available_actions 分離；scopeKey 穩定", () => {
    const scope = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/target", roleIntent: "pm-macro" },
      facts(),
    );
    expect(scope.allowedProposalKinds).toEqual(scope.availableActions);
    const again = resolveHarnessScope(
      { tenant: "t1", brand: "b1", page: "/target", roleIntent: "pm-macro" },
      facts(),
    );
    expect(again.scopeKey).toBe(scope.scopeKey);
    expect(scope.scopeKey).toContain("target");
  });
});

describe("shared/harness-scope：contextKey 材料與 quick prompts", () => {
  it("contextKey 材料隨 scope 與資料指紋變化", () => {
    const a = buildContextKeyMaterial({ scopeKey: "a|b" }, "t1");
    const b = buildContextKeyMaterial({ scopeKey: "a|b" }, "t2");
    const c = buildContextKeyMaterial({ scopeKey: "a|c" }, "t1");
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
    expect(buildContextKeyMaterial({ scopeKey: "a|b" }, "t1")).toBe(a);
  });

  it("quick prompts 依能力給予 context-specific 內容", () => {
    expect(quickPromptsForScope({ page: "target", stageId: null, roleId: "pm-macro", allowedProposalKinds: ["backfill_market_gap"] })).toContain("競品動向與市場缺口情報");
    expect(quickPromptsForScope({ page: "verify", stageId: "S1B_PM_PRODUCT", roleId: "pm-product", allowedProposalKinds: ["backfill_objection"] })).toContain("客戶抗拒點私訊");
    expect(quickPromptsForScope({ page: "assets", stageId: null, roleId: null, allowedProposalKinds: [] })).toEqual(["你可以幫我做什麼？"]);
  });
});


describe("shared/harness-scope：W2 角色 bot 執行自己的關卡", () => {
  it("verify／collab 下對應角色關卡可提出 run_stage_task；intel／跨角色／checker／virtual 不可", () => {
    const pairs: Array<[string, string]> = [
      ["S1A_PM_MACRO", "pm-macro"],
      ["S1B_PM_PRODUCT", "pm-product"],
      ["S2_STRATEGY", "strategist"],
      ["S3_COPY", "copywriter"],
    ];
    for (const [stageId, roleId] of pairs) {
      const collab = resolveHarnessScope(
        {
          tenant: "t1",
          brand: "b1",
          page: "/verify",
          campaignId: "c1",
          stageId,
          roleIntent: roleId,
          mode: "collab",
        },
        facts({ stage: { id: stageId, role: roleId } }),
      );
      expect(collab.allowedProposalKinds).toContain("run_stage_task");
      expect(collab.allowedTools).toContain("read_campaign_context");

      const intel = resolveHarnessScope(
        {
          tenant: "t1",
          brand: "b1",
          page: "/verify",
          campaignId: "c1",
          stageId,
          roleIntent: roleId,
          mode: "intel",
        },
        facts({ stage: { id: stageId, role: roleId } }),
      );
      expect(intel.allowedProposalKinds).not.toContain("run_stage_task");
    }

    const crossRole = resolveHarnessScope(
      {
        tenant: "t1",
        brand: "b1",
        page: "/verify",
        campaignId: "c1",
        stageId: "S3_COPY",
        roleIntent: "strategist",
        mode: "collab",
      },
      facts({ stage: { id: "S3_COPY", role: "copywriter" } }),
    );
    expect(crossRole.allowedProposalKinds).not.toContain("run_stage_task");

    const checker = resolveHarnessScope(
      {
        tenant: "t1",
        brand: "b1",
        page: "/verify",
        campaignId: "c1",
        stageId: "S3_COPY",
        roleIntent: "reviewers/copy-auditor",
        mode: "collab",
      },
      facts({ stage: { id: "S3_COPY", role: "copywriter" } }),
      { roleIsChecker: true },
    );
    expect(checker.allowedProposalKinds).not.toContain("run_stage_task");

    const s5 = resolveHarnessScope(
      {
        tenant: "t1",
        brand: "b1",
        page: "/verify",
        campaignId: "c1",
        stageId: "S5_PRODUCTION",
        mode: "collab",
      },
      facts({ stage: { id: "S5_PRODUCTION", role: "visual-production" } }),
    );
    expect(s5.allowedProposalKinds).not.toContain("run_stage_task");
  });
});
