import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  HARNESS_TOOL_IDS,
  resolveHarnessScope,
  ScopeResolutionError,
  type HarnessScopeFacts,
  type HarnessScopeInput,
  type ResolvedHarnessScope,
} from "../shared/harness-scope";
import {
  AssistantHarnessRouterError,
  availableAssistantProfiles,
  canonicalJson,
  loadAssistantHarnessRegistry,
  resolveAssistantHarnessRoute,
  type AssistantRouterContext,
} from "../core/runtime/assistant-harness-router";
import { repoRoot } from "./helpers/test-utils";

const registryDir = path.join(repoRoot(), "registry");
const registry = loadAssistantHarnessRegistry(registryDir);
const SHA = "a".repeat(64);

function assetFacts(overrides: Partial<HarnessScopeFacts> = {}): HarnessScopeFacts {
  return {
    tenantExists: true,
    brandExists: true,
    roleIntentExists: true,
    asset: {
      id: "42",
      tenant: "demo",
      brand: "nordic-roast",
      campaignId: "camp-1",
      versionId: "v2",
      versionNumber: 2,
      sha256: SHA,
      visible: true,
    },
    writeTarget: {
      tenant: "demo",
      brand: "nordic-roast",
      campaignId: "camp-1",
      tenantExists: true,
      brandExists: true,
      campaignExists: true,
      authorized: true,
    },
    ...overrides,
  };
}

function assetInput(overrides: Partial<HarnessScopeInput> = {}): HarnessScopeInput {
  return {
    tenant: "demo",
    page: "/assets",
    roleIntent: "art-director",
    mode: "collab",
    assetId: "42",
    writeTarget: { tenant: "demo", brand: "nordic-roast", campaignId: "camp-1" },
    ...overrides,
  };
}

function assetScope(overrides: Partial<HarnessScopeInput> = {}, facts?: HarnessScopeFacts): ResolvedHarnessScope {
  return resolveHarnessScope(assetInput(overrides), facts ?? assetFacts());
}

const fullContext: AssistantRouterContext = {
  assistant_vision: true,
  adapter_operations: ["text_to_image", "image_edit"],
  pi_base_gates: { image_generation: true, vlm_visual_qa: true, step_budget_guard: true },
  brand_rules_digest: "brand-v1",
  assistant_model_digest: "assistant-v1",
  adapter_id: "test-adapter",
};

describe("Stage 1：Layer 0 Assets canonical scope", () => {
  it("Assets + 美術設計 + collab + writeTarget 取得完整 tools 與 mutation；visual-work 正規化為 collab", () => {
    const visualWork = assetScope({ mode: "visual-work" });
    const collab = assetScope({ mode: "collab" });
    expect(visualWork.mode).toBe("collab");
    expect(visualWork.scopeKey).toBe(collab.scopeKey);
    expect(visualWork.roleId).toBe("art-director");
    expect(visualWork.brand).toBe("nordic-roast");
    expect(visualWork.campaignId).toBe("camp-1");
    expect(visualWork.sourceScope).toMatchObject({
      tenantId: "demo",
      brandId: "nordic-roast",
      campaignId: "camp-1",
      assetId: "42",
      versionId: "v2",
      versionNumber: 2,
      sha256: SHA,
    });
    expect(visualWork.writeTarget).toEqual({
      tenantId: "demo",
      brandId: "nordic-roast",
      campaignId: "camp-1",
    });
    expect(visualWork.allowedTools).toEqual(["inspect_asset", "compare_asset", "analyze_visual"]);
    expect(visualWork.allowedProposalKinds).toEqual([
      "revise_asset",
      "regenerate_asset",
      "create_asset_variant",
      "update_asset_metadata",
    ]);
    expect(visualWork.advisoryOnly).toBe(false);
    expect(visualWork.scopeKey).toContain("src:demo:nordic-roast:camp-1:42:v2:");
    expect(visualWork.scopeKey).toContain("wr:demo:nordic-roast:camp-1");
  });

  it("沒有 writeTarget 或 intel 模式不得取得 asset mutation，但可唯讀／分析", () => {
    const noTargetScope = assetScope({ writeTarget: undefined });
    expect(noTargetScope.allowedProposalKinds).toEqual([]);
    expect(noTargetScope.allowedTools).toEqual(["inspect_asset", "compare_asset", "analyze_visual"]);
    expect(noTargetScope.advisoryOnly).toBe(true);

    const intel = assetScope({ mode: "intel" });
    expect(intel.allowedProposalKinds).toEqual([]);
    expect(intel.allowedTools).toEqual(["inspect_asset", "compare_asset", "analyze_visual"]);
  });

  it("checker、virtual、無 asset、無權限 asset、錯誤 writeTarget 一律 fail closed", () => {
    const checker = assetScope({ roleIntent: "reviewers/vlm-visual-qa" });
    expect(checker.allowedTools).toEqual(["inspect_asset", "compare_asset", "analyze_visual"]);
    expect(checker.allowedProposalKinds).toEqual([]);

    expect(() => assetScope({ roleIntent: "visual-production" })).toThrow(/virtual executor/);

    const noAsset = assetScope({ assetId: undefined });
    expect(noAsset.allowedTools).toEqual([]);
    expect(noAsset.allowedProposalKinds).toEqual([]);

    expect(() =>
      assetScope({}, assetFacts({ asset: { ...assetFacts().asset!, visible: false } })),
    ).toThrow(ScopeResolutionError);
    expect(() =>
      assetScope({}, assetFacts({ asset: { ...assetFacts().asset!, tenant: "other" } })),
    ).toThrow(ScopeResolutionError);
    expect(() =>
      assetScope(
        { writeTarget: { tenant: "demo", brand: "nordic-roast", campaignId: "wrong" } },
      ),
    ).toThrow(ScopeResolutionError);
    expect(() =>
      assetScope(
        {},
        assetFacts({
          writeTarget: { ...assetFacts().writeTarget!, authorized: false },
        }),
      ),
    ).toThrow(ScopeResolutionError);
  });

  it("Assets source scope 不可被 Top Bar campaign 隱式替換；write_target 改變會改變 scopeKey", () => {
    const first = assetScope({ campaignId: "topbar-other" });
    expect(first.campaignId).toBe("camp-1");
    expect(first.sourceScope.campaignId).toBe("camp-1");

    const factsDifferentTarget = assetFacts({
      writeTarget: {
        tenant: "demo",
        brand: "nordic-roast",
        campaignId: "camp-2",
        tenantExists: true,
        brandExists: true,
        campaignExists: true,
        authorized: true,
      },
    });
    const second = assetScope(
      { writeTarget: { tenant: "demo", brand: "nordic-roast", campaignId: "camp-2" } },
      factsDifferentTarget,
    );
    expect(second.scopeKey).not.toBe(first.scopeKey);
    expect(second.writeTarget?.campaignId).toBe("camp-2");
  });
});

describe("Stage 1：Assistant Harness Router 純核心", () => {
  it("registry 載入 5 個第一版 profiles 與 3 個 tool manifests", () => {
    expect(registry.profiles.map((p) => p.id).sort()).toEqual([
      "config-assistant",
      "content-collab",
      "general-advisory",
      "visual-asset-workspace",
      "visual-qa",
    ]);
    expect(registry.tools.map((t) => t.id).sort()).toEqual([...HARNESS_TOOL_IDS].sort());
    expect(registry.registry_revision).toHaveLength(64);
  });

  it("Assets + art-director 自動選 visual-asset-workspace，並在完整能力下取得 tools/proposals", () => {
    const scope = assetScope();
    const available = availableAssistantProfiles(scope, registry).map((p) => p.id);
    expect(available[0]).toBe("visual-asset-workspace");
    expect(available).toContain("general-advisory");
    const route = resolveAssistantHarnessRoute({ scope, registry, context: fullContext });
    expect(route.profile_id).toBe("visual-asset-workspace");
    expect(route.source).toBe("auto");
    expect(route.tools).toEqual(["inspect_asset", "compare_asset", "analyze_visual"]);
    expect(route.proposal_kinds).toEqual([
      "revise_asset",
      "regenerate_asset",
      "create_asset_variant",
      "update_asset_metadata",
    ]);
    expect(route.advisory_only).toBe(false);
    expect(route.layers).toContain("pi_base");
    expect(route.explain.some((e) => e.rule_id === "layer0_scope_policy")).toBe(true);
  });

  it("Layer2 capability guard 會移除沒有 vision / adapter 能力的工具與提案並標記 denied", () => {
    const scope = assetScope();
    const noVision = resolveAssistantHarnessRoute({
      scope,
      registry,
      context: { ...fullContext, assistant_vision: false },
    });
    expect(noVision.tools).not.toContain("analyze_visual");
    expect(noVision.denied.some((d) => d.capability === "analyze_visual" && d.reason === "assistant_vision_unavailable")).toBe(true);
    expect(noVision.proposal_kinds).toContain("revise_asset");

    const noAdapters = resolveAssistantHarnessRoute({
      scope,
      registry,
      context: { ...fullContext, adapter_operations: [] },
    });
    expect(noAdapters.proposal_kinds).toEqual(["update_asset_metadata"]);
    expect(noAdapters.denied.map((d) => d.capability)).toEqual(
      expect.arrayContaining(["revise_asset", "regenerate_asset", "create_asset_variant"]),
    );
  });

  it("Pi 底座 gate 關閉 image_generation / vlm_visual_qa 會收窄 route", () => {
    const scope = assetScope();
    const route = resolveAssistantHarnessRoute({
      scope,
      registry,
      context: {
        ...fullContext,
        pi_base_gates: { image_generation: false, vlm_visual_qa: false, step_budget_guard: true },
      },
    });
    expect(route.tools).not.toContain("analyze_visual");
    expect(route.proposal_kinds).toEqual(["update_asset_metadata"]);
    expect(route.denied.some((d) => d.reason === "pi_base_image_generation_disabled")).toBe(true);
    expect(route.denied.some((d) => d.reason === "pi_base_vlm_visual_qa_disabled")).toBe(true);
  });

  it("intel 模式只讀；checker 為 visual-qa profile 且不能有 mutation", () => {
    const intel = assetScope({ mode: "intel" });
    const intelRoute = resolveAssistantHarnessRoute({ scope: intel, registry, context: fullContext });
    expect(intelRoute.proposal_kinds).toEqual([]);
    expect(intelRoute.advisory_only).toBe(true);
    expect(intelRoute.tools).toEqual(["inspect_asset", "compare_asset", "analyze_visual"]);

    const qaScope = assetScope({ roleIntent: "reviewers/vlm-visual-qa" });
    const qaRoute = resolveAssistantHarnessRoute({ scope: qaScope, registry, context: fullContext });
    expect(qaRoute.profile_id).toBe("visual-qa");
    expect(qaRoute.proposal_kinds).toEqual([]);
    expect(qaRoute.advisory_only).toBe(true);
    expect(qaRoute.tools).toEqual(["inspect_asset", "compare_asset", "analyze_visual"]);
  });

  it("明確 profile 選擇只接受此 scope 可用 profile；不可用時 PROFILE_NOT_ALLOWED，不 silent fallback", () => {
    const scope = assetScope();
    expect(() =>
      resolveAssistantHarnessRoute({ scope, registry, requestedProfileId: "visual-qa", context: fullContext }),
    ).toThrow(AssistantHarnessRouterError);
    try {
      resolveAssistantHarnessRoute({ scope, registry, requestedProfileId: "visual-qa", context: fullContext });
    } catch (error) {
      expect((error as AssistantHarnessRouterError).code).toBe("PROFILE_NOT_ALLOWED");
    }
    const selected = resolveAssistantHarnessRoute({
      scope,
      registry,
      requestedProfileId: "general-advisory",
      context: fullContext,
    });
    expect(selected.profile_id).toBe("general-advisory");
    expect(selected.source).toBe("user_selected");
    expect(selected.proposal_kinds).toEqual([]);
    expect(selected.tools).toEqual([]);
  });

  it("Setup config-assistant 只取得 scope 允許的 update_assistant_model，不允許其他 proposal", () => {
    const setupScope = resolveHarnessScope(
      { tenant: "", page: "/setup", mode: "intel" },
      { tenantExists: false, brandExists: false },
    );
    expect(setupScope.allowedProposalKinds).toEqual(["update_assistant_model"]);
    const route = resolveAssistantHarnessRoute({ scope: setupScope, registry });
    expect(route.profile_id).toBe("config-assistant");
    expect(route.proposal_kinds).toEqual(["update_assistant_model"]);
    expect(route.denied.some((d) => d.capability === "update_role_model_binding")).toBe(true);
  });

  it("canonical fingerprint 穩定、與 key 順序無關、會隨有效輸入改變", () => {
    const scope = assetScope();
    const a = resolveAssistantHarnessRoute({ scope, registry, context: fullContext });
    const b = resolveAssistantHarnessRoute({ scope, registry, context: fullContext });
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.route_id).toBe(b.route_id);
    expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/);

    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(
      canonicalJson({ a: { c: 3, d: 2 }, b: 1 }),
    );

    const differentAdapter = resolveAssistantHarnessRoute({
      scope,
      registry,
      context: { ...fullContext, adapter_operations: ["image_edit"] },
    });
    expect(differentAdapter.fingerprint).not.toBe(a.fingerprint);

    const differentWriteTargetFacts = assetFacts({
      writeTarget: {
        tenant: "demo",
        brand: "nordic-roast",
        campaignId: "camp-2",
        tenantExists: true,
        brandExists: true,
        campaignExists: true,
        authorized: true,
      },
    });
    const differentTarget = resolveAssistantHarnessRoute({
      scope: assetScope(
        { writeTarget: { tenant: "demo", brand: "nordic-roast", campaignId: "camp-2" } },
        differentWriteTargetFacts,
      ),
      registry,
      context: fullContext,
    });
    expect(differentTarget.fingerprint).not.toBe(a.fingerprint);
  });

  it("property：所有 profile/rule 輸出永遠是 Layer 0 上限的子集，checker/virtual 不得有 asset mutation", () => {
    const facts = assetFacts();
    const pages = ["/", "/team", "/target", "/workflow", "/verify", "/assets", "/setup"];
    const roles = [undefined, "art-director", "reviewers/vlm-visual-qa", "copywriter", "pm-macro"];
    const modes = ["intel", "collab", "visual-work"];
    for (const page of pages) {
      for (const roleIntent of roles) {
        for (const mode of modes) {
          if (page !== "/assets" && page !== "/team" && page !== "/setup" && !roleIntent) continue;
          const factsForPage: HarnessScopeFacts = {
            ...facts,
            stage: page === "/verify" ? { id: "S1A_PM_MACRO", role: "pm-macro", modelAlias: null } : undefined,
            roleIntentExists: true,
            workflowExists: true,
          };
          let scope: ResolvedHarnessScope;
          try {
            scope = resolveHarnessScope(
              {
                tenant: page === "/setup" ? "" : "demo",
                brand: page === "/setup" || page === "/assets" ? undefined : "nordic-roast",
                page,
                campaignId: page === "/assets" || page === "/setup" ? undefined : "camp-1",
                stageId: page === "/verify" ? "S1A_PM_MACRO" : undefined,
                workflowId: page === "/workflow" ? "full-launch" : undefined,
                roleIntent,
                mode,
                assetId: page === "/assets" ? "42" : undefined,
                writeTarget:
                  page === "/assets"
                    ? { tenant: "demo", brand: "nordic-roast", campaignId: "camp-1" }
                    : undefined,
              },
              factsForPage,
            );
          } catch {
            continue;
          }
          const route = resolveAssistantHarnessRoute({
            scope,
            registry,
            context: fullContext,
          });
          for (const tool of route.tools) expect(scope.allowedTools).toContain(tool);
          for (const kind of route.proposal_kinds) expect(scope.allowedProposalKinds).toContain(kind);
          if (scope.roleId?.startsWith("reviewers/") || scope.actorType === "virtual") {
            expect(route.proposal_kinds.some((k) => k.includes("asset"))).toBe(false);
          }
        }
      }
    }
  });
});
