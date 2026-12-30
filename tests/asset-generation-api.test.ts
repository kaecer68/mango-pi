import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createUiApp } from "../ui/server";
import { CatalogDb } from "../core/db/catalog-db";
import type { RenderAdapter, RenderCapabilities, RenderRequest, RenderResult } from "../adapters/base";
import { makeTempTenantsCopy, repoRoot } from "./helpers/test-utils";

const registryDir = path.join(repoRoot(), "registry");
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function sha(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function json(res: Response): Promise<any> {
  return (await res.json()) as any;
}

class TestImageAdapter implements RenderAdapter {
  readonly name = "image-stage4b-test";
  readonly capabilities: RenderCapabilities = {
    mediaTypes: ["image/png"],
    strategies: ["direct_image"],
    operations: ["text_to_image"],
    supportsAbortSignal: true,
    supportsIdempotency: true,
  };
  calls = 0;
  async healthCheck() {
    return { ok: true };
  }
  estimateCost() {
    return 0.02;
  }
  async execute(req: RenderRequest): Promise<RenderResult> {
    this.calls += 1;
    fs.mkdirSync(req.outputDir, { recursive: true });
    const out = path.join(req.outputDir, req.outputFileName);
    fs.writeFileSync(out, Buffer.from(`GENERATED:${req.prompt}:${req.idempotencyKey}`));
    return {
      adapter: this.name,
      mediaUnits: 1,
      estimatedCostUsd: 0.02,
      outputFiles: [{ path: out, width: req.width, height: req.height, mimeType: "image/png" }],
    };
  }
}

function setup() {
  const temp = makeTempTenantsCopy();
  cleanups.push(temp.cleanup);
  const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
  const campDir = path.join(tenantDir, "campaigns", "nordic-roast", "camp-stage4b");
  fs.mkdirSync(campDir, { recursive: true });
  fs.writeFileSync(
    path.join(campDir, "campaign_state.json"),
    JSON.stringify({
      schema_version: 1,
      campaign_id: "camp-stage4b",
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
  fs.mkdirSync(path.join(tenantDir, "assets"), { recursive: true });
  const original = Buffer.from("ORIGINAL-STAGE4B");
  fs.writeFileSync(path.join(tenantDir, "assets", "stage4b.png"), original);
  const db = CatalogDb.open(tenantDir);
  const asset = db.insertAsset({
    sha256: sha(original),
    tenant_id: "demo-tenant",
    brand_id: "nordic-roast",
    campaign_id: "camp-stage4b",
    brief_id: null,
    file_path: "assets/stage4b.png",
    media_type: "image/png",
    asset_type: "poster",
    aspect_ratio: "1:1",
    width: 256,
    height: 256,
    generator_adapter: "original",
    render_strategy: "direct_image",
    status: "approved",
    license_type: "owned",
    commercial_cleared: true,
    vlm_tags_json: "[]",
    lineage_json: "{}",
    created_at: "2026-12-25T00:00:00.000Z",
  });
  db.close();
  const adapter = new TestImageAdapter();
  const app = createUiApp({
    tenantsRoot: temp.tenantsRoot,
    registryDir,
    serveSpa: false,
    assetImageAdapter: adapter,
    assetJobQa: () => ({ verdict: "pass", summary: "mock pass" }),
  });
  return { temp, tenantDir, asset, original, adapter, app };
}

function scopeBase(assetId: number) {
  return {
    scopeVersion: 2,
    tenant: "demo-tenant",
    page: "/assets",
    roleIntent: "art-director",
    mode: "collab",
    assetId: String(assetId),
    writeTarget: { tenantId: "demo-tenant", brandId: "nordic-roast", campaignId: "camp-stage4b" },
  };
}

describe("Stage 4B：Assets plan preview → confirm → durable job → draft version → compare/lineage API", () => {
  it("plan 不呼叫 adapter；未確認不生成；超成本需重新確認；確認後 commit draft version 並保留 lineage", async () => {
    const f = setup();
    const base = scopeBase(f.asset.id);
    const ctxRes = await f.app.request(
      `/api/harness/v2/context?tenant=demo-tenant&page=%2Fassets&roleIntent=art-director&mode=collab&assetId=${f.asset.id}&writeTargetTenant=demo-tenant&writeTargetBrand=nordic-roast&writeTargetCampaignId=camp-stage4b`,
    );
    expect(ctxRes.status).toBe(200);
    const ctx = await json(ctxRes);
    expect(ctx.resolved_route.profile_id).toBe("visual-asset-workspace");
    expect(ctx.resolved_route.proposal_kinds).toContain("regenerate_asset");

    const planRes = await f.app.request("/api/harness/v2/assets/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...base,
        action: "regenerate",
        prompt: "把主體放在畫面中央",
        width: 256,
        height: 256,
        costCapUsd: 0.01,
      }),
    });
    expect(planRes.status).toBe(200);
    const planned = await json(planRes);
    expect(planned.plan.sourceSha256).toBe(f.asset.sha256);
    expect(planned.plan.estimatedCostUsd).toBeCloseTo(0.02);
    expect(planned.plan.requiresReconfirmation).toBe(true);
    expect(planned.requiresConfirmation).toBe(true);
    expect(f.adapter.calls).toBe(0);

    const unconfirmed = await f.app.request("/api/harness/v2/assets/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...base,
        action: "regenerate",
        prompt: "把主體放在畫面中央",
        width: 256,
        height: 256,
        costCapUsd: 0.01,
        planId: planned.planId,
        versionId: planned.plan.sourceVersionId,
        expectedSha256: planned.plan.sourceSha256,
      }),
    });
    expect(unconfirmed.status).toBe(400);
    expect((await json(unconfirmed)).code).toBe("CONFIRMATION_REQUIRED");
    expect(f.adapter.calls).toBe(0);

    const needsReconfirm = await f.app.request("/api/harness/v2/assets/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...base,
        action: "regenerate",
        prompt: "把主體放在畫面中央",
        width: 256,
        height: 256,
        costCapUsd: 0.01,
        planId: planned.planId,
        confirmed: true,
        versionId: planned.plan.sourceVersionId,
        expectedSha256: planned.plan.sourceSha256,
      }),
    });
    expect(needsReconfirm.status).toBe(200);
    expect((await json(needsReconfirm)).outcome).toBe("reconfirmation_required");
    expect(f.adapter.calls).toBe(0);

    const executed = await f.app.request("/api/harness/v2/assets/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...base,
        action: "regenerate",
        prompt: "把主體放在畫面中央",
        width: 256,
        height: 256,
        costCapUsd: 0.05,
        reconfirmedCostLimitUsd: 0.05,
        planId: planned.planId,
        confirmed: true,
        versionId: planned.plan.sourceVersionId,
        expectedSha256: planned.plan.sourceSha256,
      }),
    });
    expect(executed.status).toBe(200);
    const done = await json(executed);
    expect(done.outcome).toBe("committed");
    expect(done.job.status).toBe("committed");
    expect(done.versions).toHaveLength(1);
    expect(done.versions[0].status).toBe("draft");
    expect(done.versions[0].commercial_cleared).toBe(false);
    expect(f.adapter.calls).toBe(1);
    expect(fs.readFileSync(path.join(f.tenantDir, "assets", "stage4b.png"))).toEqual(f.original);

    const versionsRes = await f.app.request(
      `/api/harness/v2/assets/demo-tenant/${f.asset.id}/versions`,
    );
    expect(versionsRes.status).toBe(200);
    const versions = await json(versionsRes);
    expect(versions.versions).toHaveLength(2);
    expect(versions.current_version_id).toBe(done.versions[0].version_id);
    expect(versions.versions[1].parent_version_id).toBe(versions.versions[0].version_id);
    expect(versions.jobs.some((job: any) => job.id === done.job.id && job.status === "committed")).toBe(true);

    // 舊 version 的計畫／確認必須 stale。
    const stale = await f.app.request("/api/harness/v2/assets/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...base,
        action: "regenerate",
        prompt: "用舊版重新生成",
        width: 256,
        height: 256,
        versionId: versions.versions[0].version_id,
      }),
    });
    expect(stale.status).toBe(409);
    expect((await json(stale)).code).toBe("STALE_ASSET_VERSION");
  });

  it("adapter 不支援的操作明確拒絕，不偷換成 text-to-image", async () => {
    const f = setup();
    const res = await f.app.request("/api/harness/v2/assets/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...scopeBase(f.asset.id),
        action: "revise",
        prompt: "把標題改小",
        width: 256,
        height: 256,
      }),
    });
    expect(res.status).toBe(409);
    expect((await json(res)).code).toBe("ACTION_NOT_ALLOWED");
    expect(f.adapter.calls).toBe(0);
  });

  it("regenerate 未提供 prompt/尺寸時沿用來源 version 保存的 generator spec", async () => {
    const f = setup();
    const db = CatalogDb.open(f.tenantDir);
    try {
      const current = db.getCurrentAssetVersion(f.asset.id)!;
      db.createAssetVersion({
        assetId: f.asset.id,
        parentVersionId: current.version_id,
        sha256: current.sha256,
        filePath: current.file_path,
        mediaType: "image/png",
        width: 320,
        height: 180,
        operation: "regenerate_asset",
        generatorSpec: {
          adapter: "original",
          prompt: "SAVED GENERATOR PROMPT 16:9",
          width: 320,
          height: 180,
          aspectRatio: "16:9",
        },
        status: "draft",
        commercialCleared: false,
      });
    } finally {
      db.close();
    }
    const base = scopeBase(f.asset.id);
    const planRes = await f.app.request("/api/harness/v2/assets/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...base,
        action: "regenerate",
        costCapUsd: 0.05,
      }),
    });
    expect(planRes.status).toBe(200);
    const planned = await json(planRes);
    expect(planned.plan.prompt).toBe("SAVED GENERATOR PROMPT 16:9");
    expect(planned.plan.width).toBe(320);
    expect(planned.plan.height).toBe(180);
    expect(planned.plan.aspectRatio).toBe("16:9");
    expect(f.adapter.calls).toBe(0);

    const executed = await f.app.request("/api/harness/v2/assets/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...base,
        action: "regenerate",
        costCapUsd: 0.05,
        planId: planned.planId,
        confirmed: true,
        versionId: planned.plan.sourceVersionId,
        expectedSha256: planned.plan.sourceSha256,
      }),
    });
    expect(executed.status).toBe(200);
    const done = await json(executed);
    expect(done.outcome).toBe("committed");
    expect(done.versions[0].version_number).toBe(3);
  });

  it("N24：/assets/execute 帶不存在的 proposalId 拒絕，且不建立 job／不呼叫 adapter", async () => {
    const f = setup();
    const base = scopeBase(f.asset.id);
    const planRes = await f.app.request("/api/harness/v2/assets/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...base,
        action: "regenerate",
        prompt: "驗證 proposal provenance",
        width: 256,
        height: 256,
        costCapUsd: 0.05,
      }),
    });
    expect(planRes.status).toBe(200);
    const planned = await json(planRes);
    const executeRes = await f.app.request("/api/harness/v2/assets/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...base,
        action: "regenerate",
        prompt: "驗證 proposal provenance",
        width: 256,
        height: 256,
        costCapUsd: 0.05,
        planId: planned.planId,
        confirmed: true,
        versionId: planned.plan.sourceVersionId,
        expectedSha256: planned.plan.sourceSha256,
        proposalId: "prop-does-not-exist",
      }),
    });
    expect(executeRes.status).toBe(404);
    expect((await json(executeRes)).code).toBe("PROPOSAL_NOT_FOUND");
    expect(f.adapter.calls).toBe(0);
    const db = CatalogDb.open(f.tenantDir);
    try {
      expect(db.listAssetJobs()).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});
