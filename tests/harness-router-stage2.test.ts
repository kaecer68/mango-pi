import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createUiApp } from "../ui/server";
import { CatalogDb } from "../core/db/catalog-db";
import { executeAssistantTool, AssistantToolError } from "../core/runtime/assistant-tools";
import { buildHarnessChatPrompt, PROMPT_LIMITS } from "../core/runtime/harness-responder";
import { resolveHarnessScope, type HarnessScopeFacts, type ResolvedHarnessScope } from "../shared/harness-scope";
import {
  loadAssistantHarnessRegistry,
  resolveAssistantHarnessRoute,
  type AssistantRouterContext,
} from "../core/runtime/assistant-harness-router";
import { makeTempTenantsCopy, repoRoot } from "./helpers/test-utils";

const registryDir = path.join(repoRoot(), "registry");
const registry = loadAssistantHarnessRegistry(registryDir);
const SHA = "b".repeat(64);
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function assetFacts(assetId = "1"): HarnessScopeFacts {
  return {
    tenantExists: true,
    brandExists: true,
    roleIntentExists: true,
    asset: {
      id: assetId,
      tenant: "demo-tenant",
      brand: "nordic-roast",
      campaignId: "camp-test",
      versionId: "v1",
      versionNumber: 1,
      sha256: SHA,
      visible: true,
    },
    writeTarget: {
      tenant: "demo-tenant",
      brand: "nordic-roast",
      campaignId: "camp-test",
      tenantExists: true,
      brandExists: true,
      campaignExists: true,
      authorized: true,
    },
  };
}

function assetScope(assetId = "1"): ResolvedHarnessScope {
  return resolveHarnessScope(
    {
      tenant: "demo-tenant",
      page: "/assets",
      roleIntent: "art-director",
      mode: "collab",
      assetId,
      writeTarget: { tenant: "demo-tenant", brand: "nordic-roast", campaignId: "camp-test" },
    },
    assetFacts(assetId),
  );
}

const fullContext: AssistantRouterContext = {
  assistant_vision: true,
  adapter_operations: ["text_to_image", "image_edit"],
  pi_base_gates: { image_generation: true, vlm_visual_qa: true, step_budget_guard: true },
  brand_rules_digest: "brand-v1",
  assistant_model_digest: "assistant-v1",
};

function insertAsset(tenantDir: string, sha: string, id?: number): number {
  const db = CatalogDb.open(tenantDir);
  try {
    const asset = db.insertAsset({
      sha256: sha,
      tenant_id: "demo-tenant",
      brand_id: "nordic-roast",
      campaign_id: "camp-test",
      brief_id: null,
      file_path: "assets/test.png",
      media_type: "image/png",
      asset_type: "poster",
      aspect_ratio: "1:1",
      width: 1080,
      height: 1080,
      generator_adapter: "test",
      render_strategy: "solid_brand",
      status: "draft",
      license_type: "owned",
      commercial_cleared: false,
      vlm_tags_json: "[]",
      lineage_json: "{}",
      created_at: "2026-12-25T00:00:00.000Z",
    });
    return asset.id;
  } finally {
    db.close();
  }
}

async function json(res: Response): Promise<any> {
  return (await res.json()) as any;
}

function seedMinimalCampaign(tenantsRoot: string, campId: string): void {
  const dir = path.join(tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", campId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "campaign_state.json"),
    JSON.stringify({
      schema_version: 1,
      campaign_id: campId,
      tenant_id: "demo-tenant",
      brand_id: "nordic-roast",
      mode: "pro",
      pipeline_id: "full-launch",
      created_at: "2026-12-25T00:00:00.000Z",
      updated_at: "2026-12-25T00:00:00.000Z",
      inputs_snapshot: [],
      seed_contracts: [],
      stages: {},
    }),
    "utf8",
  );
}

describe("Stage 2：server-side assistant tools", () => {
  it("inspect_asset / compare_asset 由 server 讀 CatalogDb，拒絕未允許 tool，analyze_visual 尚未實作回 501", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const id1 = insertAsset(tenantDir, "c".repeat(64));
    const id2 = insertAsset(tenantDir, "d".repeat(64));
    const scope = assetScope(String(id1));
    const route = resolveAssistantHarnessRoute({ scope, registry, context: fullContext });
    expect(route.tools).toContain("inspect_asset");
    const inspected = await executeAssistantTool({
      route,
      tool: "inspect_asset",
      args: { asset_id: String(id1) },
      tenantsRoot: temp.tenantsRoot,
    });
    expect(inspected.ok).toBe(true);
    expect(inspected.result.asset_id).toBe(String(id1));
    expect(inspected.result.sha256).toBe("c".repeat(64));
    expect(inspected.result.file_path).toBeUndefined();

    const compared = await executeAssistantTool({
      route,
      tool: "compare_asset",
      args: { asset_ids: [String(id1), String(id2)] },
      tenantsRoot: temp.tenantsRoot,
    });
    expect(compared.result.count).toBe(2);

    const general = resolveAssistantHarnessRoute({
      scope,
      registry,
      requestedProfileId: "general-advisory",
      context: fullContext,
    });
    await expect(
      executeAssistantTool({
        route: general,
        tool: "inspect_asset",
        args: { asset_id: String(id1) },
        tenantsRoot: temp.tenantsRoot,
      }),
    ).rejects.toMatchObject({ code: "TOOL_NOT_ALLOWED" });

    await expect(
      executeAssistantTool({
        route,
        tool: "analyze_visual",
        args: { asset_id: String(id1), question: "這張圖如何？" },
        tenantsRoot: temp.tenantsRoot,
      }),
    ).rejects.toMatchObject({ code: "ASSET_FILE_MISSING" });
  });

  it("analyze_visual 讀目前版本圖片、驗 sha，回傳 image attachment 且不露 file_path", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const bytes = Buffer.from("fake-png-bytes-for-analyze-visual");
    const sha = crypto.createHash("sha256").update(bytes).digest("hex");
    const assetDir = path.join(tenantDir, "assets");
    fs.mkdirSync(assetDir, { recursive: true });
    fs.writeFileSync(path.join(assetDir, "test.png"), bytes);
    const id = insertAsset(tenantDir, sha);
    const scope = assetScope(String(id));
    const route = resolveAssistantHarnessRoute({ scope, registry, context: fullContext });
    expect(route.tools).toContain("analyze_visual");
    const analyzed = await executeAssistantTool({
      route,
      tool: "analyze_visual",
      args: { asset_id: String(id), question: "這張圖如何？" },
      tenantsRoot: temp.tenantsRoot,
    });
    expect(analyzed.ok).toBe(true);
    expect(analyzed.result.asset_id).toBe(String(id));
    expect(analyzed.result.sha256).toBe(sha);
    expect(analyzed.result.question).toBe("這張圖如何？");
    expect(analyzed.result.file_path).toBeUndefined();
    expect(analyzed.attachments).toHaveLength(1);
    expect(analyzed.attachments?.[0].mimeType).toBe("image/png");
    expect(Buffer.from(analyzed.attachments![0].data, "base64").equals(bytes)).toBe(true);

    // 篡改 current version 檔案 ⇒ 拒絕送出視覺分析。
    fs.writeFileSync(path.join(assetDir, "test.png"), Buffer.from("tampered"));
    await expect(
      executeAssistantTool({
        route,
        tool: "analyze_visual",
        args: { asset_id: String(id), question: "再分析" },
        tenantsRoot: temp.tenantsRoot,
      }),
    ).rejects.toMatchObject({ code: "ASSET_HASH_MISMATCH" });
  });
});

describe("Stage 2：prompt route-aware 與安全預算", () => {
  it("prompt 使用 route allowlist、tools、prompt modules，不隱式 union 角色 active_skills", () => {
    const scope = assetScope();
    const route = resolveAssistantHarnessRoute({ scope, registry, context: fullContext });
    const { systemPrompt } = buildHarnessChatPrompt({
      scope: { ...scope, allowedProposalKinds: route.proposal_kinds } as any,
      harnessRoute: route,
      harness: {
        role_name: "美術設計",
        active_skills: ["SHOULD_NOT_APPEAR_IMPLICITLY"],
        hard_boundaries: ["不得捏造事實"],
        locked_truths: ["品牌：Nordic Roast"],
        active_skills_list: [],
      } as any,
      message: "這張圖如何？",
      history: [],
    });
    expect(systemPrompt).toContain("visual-asset-workspace");
    expect(systemPrompt).toContain("inspect_asset");
    expect(systemPrompt).toContain("revise_asset");
    expect(systemPrompt).toContain("Assets 視覺資產工作區");
    expect(systemPrompt).not.toContain("SHOULD_NOT_APPEAR_IMPLICITLY");
    expect(systemPrompt).toContain("輸出契約");
  });

  it("超長 history 不會截斷安全段與輸出 schema；超出硬預算 fail closed", () => {
    const scope = assetScope();
    const route = resolveAssistantHarnessRoute({ scope, registry, context: fullContext });
    const longHistory = Array.from({ length: 30 }, (_, i) => ({
      role: "user",
      content: `msg ${i} `.repeat(1000),
    }));
    const { systemPrompt, userContent } = buildHarnessChatPrompt({
      scope: { ...scope, allowedProposalKinds: route.proposal_kinds } as any,
      harnessRoute: route,
      harness: {
        role_name: "美術設計",
        hard_boundaries: ["不得捏造事實"],
        locked_truths: ["品牌：Nordic Roast"],
      },
      message: "x".repeat(PROMPT_LIMITS.messageChars + 1000),
      history: longHistory,
    });
    expect(systemPrompt).toContain("輸出契約");
    expect(systemPrompt).toContain("不得捏造事實");
    expect(systemPrompt.length + userContent.length).toBeLessThanOrEqual(PROMPT_LIMITS.totalChars + 200);

    const tinyRoute = { ...route, constraints: { ...route.constraints, max_prompt_tokens: 1000 } };
    expect(() =>
      buildHarnessChatPrompt({
        scope: { ...scope, allowedProposalKinds: route.proposal_kinds } as any,
        harnessRoute: tinyRoute,
        harness: {
          role_name: "美術設計",
          hard_boundaries: Array.from({ length: 12 }, (_, i) => `邊界${i}:` + "長".repeat(190)),
        },
        message: "y".repeat(PROMPT_LIMITS.messageChars),
        history: [],
      }),
    ).toThrow(/PROMPT_BUDGET_EXCEEDED/);
  });
});

describe("Stage 2：v2 API route 整合與 legacy guard", () => {
  it("context 回 resolved_route / available_profiles；proposal 綁 profile/fingerprint；route 變更回 ROUTE_STALE", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    seedMinimalCampaign(temp.tenantsRoot, "camp-route");
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });

    const ctxRes = await app.request(
      "/api/harness/v2/context?tenant=demo-tenant&brand=nordic-roast&page=%2Fteam&roleIntent=copywriter&mode=collab&harnessProfileId=general-advisory",
    );
    expect(ctxRes.status).toBe(200);
    const ctx = await json(ctxRes);
    expect(ctx.resolved_route.profile_id).toBe("general-advisory");
    expect(Array.isArray(ctx.available_profiles)).toBe(true);
    expect(ctx.available_profiles.some((p: any) => p.id === "config-assistant")).toBe(true);
    expect(ctx.snapshot.allowed_proposal_kinds).toEqual([]);
    expect(ctx.scope.allowedProposalKinds).toEqual([]);

    const ctx2Res = await app.request(
      "/api/harness/v2/context?tenant=demo-tenant&brand=nordic-roast&page=%2Fteam&roleIntent=copywriter&mode=collab",
    );
    const ctx2 = await json(ctx2Res);
    expect(ctx2.resolved_route.profile_id).toBe("config-assistant");
    expect(ctx2.snapshot.allowed_proposal_kinds).toEqual(
      expect.arrayContaining(["update_role_model_binding", "install_skill"]),
    );
    const coreScope = {
      tenant: ctx2.scope.tenant,
      brand: ctx2.scope.brand,
      page: "/team",
      roleIntent: "copywriter",
      mode: "collab",
      sourceScope: ctx2.scope,
      contextKey: ctx2.contextKey,
    };
    const chatRes = await app.request("/api/harness/v2/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...coreScope, scopeVersion: 2, message: "請建立角色技能" }),
    });
    expect(chatRes.status).toBe(200);
    const chat = await json(chatRes);
    expect(chat.proposal?.kind).toBe("install_skill");
    expect(chat.proposal.profileId).toBe("config-assistant");
    expect(chat.proposal.routeFingerprint).toHaveLength(64);

    // 改動品牌設定 → route fingerprint 改變，apply 必須 ROUTE_STALE
    const brandFile = path.join(temp.tenantsRoot, "demo-tenant", "brands", "nordic-roast", "brand.yaml");
    fs.appendFileSync(brandFile, "\n# route stale test\n", "utf8");
    const applyRes = await app.request("/api/harness/v2/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...coreScope,
        scopeVersion: 2,
        proposalId: chat.proposal.proposalId,
        target: chat.proposal.target,
      }),
    });
    expect(applyRes.status).toBe(409);
    const applyBody = await json(applyRes);
    expect(applyBody.code).toBe("ROUTE_STALE");
  });

  it("Assets scope 讀 current immutable version 並把 version/sha 納入 route fingerprint", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    fs.mkdirSync(path.join(tenantDir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(tenantDir, "assets", "cur.png"), Buffer.from("v1"));
    const db = CatalogDb.open(tenantDir);
    const asset = db.insertAsset({
      sha256: "1".repeat(64),
      tenant_id: "demo-tenant",
      brand_id: "nordic-roast",
      campaign_id: "camp-route",
      brief_id: null,
      file_path: "assets/cur.png",
      media_type: "image/png",
      asset_type: "poster",
      aspect_ratio: "1:1",
      width: 256,
      height: 256,
      generator_adapter: "test",
      render_strategy: "solid_brand",
      status: "approved",
      license_type: "owned",
      commercial_cleared: false,
      vlm_tags_json: "[]",
      lineage_json: "{}",
      created_at: "2026-12-25T00:00:00.000Z",
    });
    const v1 = db.getCurrentAssetVersion(asset.id)!;
    const v2 = db.createAssetVersion({
      assetId: asset.id,
      parentVersionId: v1.version_id,
      sha256: "2".repeat(64),
      filePath: "assets/cur.png",
      mediaType: "image/png",
      operation: "regenerate",
      status: "draft",
    });
    db.close();
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const res = await app.request(
      `/api/harness/v2/context?tenant=demo-tenant&page=%2Fassets&roleIntent=art-director&mode=collab&assetId=${asset.id}`,
    );
    expect(res.status).toBe(200);
    const ctx = await json(res);
    expect(ctx.scope.sourceScope.versionId).toBe(v2.version_id);
    expect(ctx.scope.sourceScope.versionNumber).toBe(2);
    expect(ctx.scope.sourceScope.sha256).toBe("2".repeat(64));
    expect(ctx.resolved_route.source_scope.sha256).toBe("2".repeat(64));
    expect(ctx.snapshot.allowed_tools).toEqual(ctx.scope.allowedTools);
    expect(ctx.snapshot.allowed_proposal_kinds).toEqual(ctx.scope.allowedProposalKinds);
  });

  it("legacy v1 apply 拒絕 client 自造未經 chat 發出 kind 的 proposal", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const app = createUiApp({ tenantsRoot: temp.tenantsRoot, registryDir, serveSpa: false });
    const res = await app.request("/api/harness/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenant: "demo-tenant",
        brand: "nordic-roast",
        proposal: { kind: "route_s3_traffic", hook: "hack", reason: "hack" },
      }),
    });
    expect(res.status).toBe(409);
    expect((await json(res)).code).toBe("LEGACY_PROPOSAL_NOT_ISSUED");
  });

  it("W2 read_campaign_context：只讀 scope 內 artifacts/drafts，解析 JSON、截斷與拒絕 traversal", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const campaignDir = path.join(
      temp.tenantsRoot,
      "demo-tenant",
      "campaigns",
      "nordic-roast",
      "camp-read",
    );
    fs.mkdirSync(path.join(campaignDir, "artifacts"), { recursive: true });
    fs.mkdirSync(path.join(campaignDir, "drafts"), { recursive: true });
    fs.writeFileSync(
      path.join(campaignDir, "artifacts", "02a_macro_market.json"),
      JSON.stringify({ summary: "北歐市場摘要", mental_gap: ["少見冷萃禮盒"] }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(campaignDir, "drafts", "copy_threads_01.md"),
      "文案草稿內文\n",
      "utf8",
    );
    const route = {
      tools: ["read_campaign_context"],
      source_scope: {
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        campaignId: "camp-read",
      },
    } as any;
    const artifact = await executeAssistantTool({
      route,
      tool: "read_campaign_context",
      args: { path: "artifacts/02a_macro_market.json" },
      tenantsRoot: temp.tenantsRoot,
    });
    expect(artifact.result.path).toBe("artifacts/02a_macro_market.json");
    expect(artifact.result.json).toMatchObject({ summary: "北歐市場摘要" });
    const draft = await executeAssistantTool({
      route,
      tool: "read_campaign_context",
      args: { path: "drafts/copy_threads_01.md" },
      tenantsRoot: temp.tenantsRoot,
    });
    expect(draft.result.content).toContain("文案草稿內文");
    expect(draft.result.truncated).toBe(false);

    await expect(
      executeAssistantTool({
        route,
        tool: "read_campaign_context",
        args: { path: "../campaign_read/campaign_state.json" },
        tenantsRoot: temp.tenantsRoot,
      }),
    ).rejects.toBeInstanceOf(AssistantToolError);
    await expect(
      executeAssistantTool({
        route,
        tool: "read_campaign_context",
        args: { path: "campaign_state.json" },
        tenantsRoot: temp.tenantsRoot,
      }),
    ).rejects.toBeInstanceOf(AssistantToolError);
    await expect(
      executeAssistantTool({
        route: { ...route, source_scope: { tenantId: "demo-tenant" } },
        tool: "read_campaign_context",
        args: { path: "artifacts/02a_macro_market.json" },
        tenantsRoot: temp.tenantsRoot,
      }),
    ).rejects.toMatchObject({ code: "CAMPAIGN_SCOPE_REQUIRED" });
    await expect(
      executeAssistantTool({
        route: { ...route, tools: [] },
        tool: "read_campaign_context",
        args: { path: "artifacts/02a_macro_market.json" },
        tenantsRoot: temp.tenantsRoot,
      }),
    ).rejects.toMatchObject({ code: "TOOL_NOT_ALLOWED" });
  });
});
