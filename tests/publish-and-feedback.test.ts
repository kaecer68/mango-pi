import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CredentialIsolationError,
  publishPostizDraft,
} from "../adapters/publish/publish-postiz";
import { publishExportPack } from "../adapters/publish/publish-export-pack";
import { CatalogDb } from "../core/db/catalog-db";
import { indexAsset } from "../core/db/asset-indexer";
import { ingestInbox } from "../core/db/inbox-ingestor";
import { generateMockPng } from "../adapters/image/image-mock";
import { makeTempTenantsCopy, repoRoot } from "./helpers/test-utils";

const registryDir = path.join(repoRoot(), "registry");
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const originalNsKey = process.env.TENANT_DEMO_POSTIZ_API_KEY;
const originalGlobalKey = process.env.POSTIZ_API_KEY;
afterEach(() => {
  if (originalNsKey === undefined) delete process.env.TENANT_DEMO_POSTIZ_API_KEY;
  else process.env.TENANT_DEMO_POSTIZ_API_KEY = originalNsKey;
  if (originalGlobalKey === undefined) delete process.env.POSTIZ_API_KEY;
  else process.env.POSTIZ_API_KEY = originalGlobalKey;
});

describe("publish-postiz 憑證隔離與 Tier-2 安全護欄", () => {
  it("只設全域 POSTIZ_API_KEY 時必須拋 CredentialIsolationError", async () => {
    delete process.env.TENANT_DEMO_POSTIZ_API_KEY;
    process.env.POSTIZ_API_KEY = "global-secret-must-not-be-used";
    let called = 0;
    await expect(
      publishPostizDraft({
        tenant: { tenant_id: "demo-tenant", credential_namespace: "TENANT_DEMO" },
        campaignId: "camp-1",
        content: "測試草稿",
        assets: [
          { id: 1, file_path: "assets/approved/nordic-roast/a.png", status: "approved", commercial_cleared: true },
        ],
        fetcher: async () => {
          called += 1;
          return { status: 200, json: async () => ({ id: "draft-x" }) };
        },
        env: process.env,
      }),
    ).rejects.toBeInstanceOf(CredentialIsolationError);
    expect(called).toBe(0);
  });

  it("正確命名空間金鑰可建立草稿，payload 強制 type=draft / publishNow=false，並寫 trace / ledger", async () => {
    process.env.TENANT_DEMO_POSTIZ_API_KEY = "ns-secret-key";
    process.env.POSTIZ_API_KEY = "global-should-not-win";
    const tempCampaign = tempDir("postiz-trace-");
    const tracePath = path.join(tempCampaign, "trace.jsonl");
    const tenantDir = tempDir("postiz-tenant-");
    fs.mkdirSync(path.join(tenantDir, "assets"), { recursive: true });
    const db = CatalogDb.open(tenantDir);
    let capturedUrl = "";
    let capturedInit: any;
    try {
      const result = await publishPostizDraft({
        tenant: { tenant_id: "demo-tenant", credential_namespace: "TENANT_DEMO" },
        campaignId: "camp-postiz",
        content: "品牌貼文內容",
        integrationId: "int-42",
        assets: [
          { id: 7, file_path: "assets/approved/nordic-roast/final.png", status: "approved", commercial_cleared: true },
        ],
        fetcher: async (url, init) => {
          capturedUrl = url;
          capturedInit = init;
          return { status: 200, json: async () => ({ id: "draft-123" }) };
        },
        env: process.env,
        tracePath,
        db,
      });
      expect(result.ok).toBe(true);
      expect(result.draftId).toBe("draft-123");
      expect(capturedUrl).toContain("/public/v1/posts");
      expect(capturedInit.headers.Authorization).toBe("Bearer ns-secret-key");
      const body = JSON.parse(capturedInit.body);
      expect(body.type).toBe("draft");
      expect(body.publishNow).toBe(false);
      expect(body.content).toBe("品牌貼文內容");
      expect(body.integrationId).toBe("int-42");

      const traces = new TraceLoggerLite(tracePath).read();
      expect(traces).toHaveLength(1);
      expect(traces[0]).toMatchObject({ role_id: "publish-postiz", status: "completed" });
      const usage = db.summarizeUsage({ campaignId: "camp-postiz" });
      expect(usage.entries).toHaveLength(1);
      expect(usage.entries[0]?.role_id).toBe("publish-postiz");
      expect(usage.entries[0]?.media_units).toBe(1);
    } finally {
      db.close();
    }
  });

  it("未核准或 commercial_cleared=false 的素材被拒絕", async () => {
    process.env.TENANT_DEMO_POSTIZ_API_KEY = "ns-secret-key";
    const base = {
      tenant: { tenant_id: "demo-tenant", credential_namespace: "TENANT_DEMO" },
      campaignId: "camp-x",
      content: "x",
      env: process.env,
    };
    await expect(
      publishPostizDraft({
        ...base,
        assets: [{ id: 1, status: "draft", commercial_cleared: true }],
        fetcher: async () => ({ status: 200, json: async () => ({}) }),
      }),
    ).rejects.toThrow(/Tier-2|安全護欄|approved/);
    await expect(
      publishPostizDraft({
        ...base,
        assets: [{ id: 2, status: "approved", commercial_cleared: false }],
        fetcher: async () => ({ status: 200, json: async () => ({}) }),
      }),
    ).rejects.toThrow(/Tier-2|安全護欄|commercial_cleared/);
  });
});

// 簡易 trace 讀取避免與其它 import 重名
class TraceLoggerLite {
  constructor(private readonly file: string) {}
  read(): any[] {
    if (!fs.existsSync(this.file)) return [];
    return fs
      .readFileSync(this.file, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }
}

describe("publish-export-pack 與 client_feedback 回流", () => {
  it("未授權素材預設拋錯列 ID；allowUnclearedInternal 顯示內部預覽 banner；授權成功產出零 CDN 單檔 HTML", () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const inbox = path.join(tenantDir, "assets", "inbox");
    fs.mkdirSync(inbox, { recursive: true });
    const clearedFile = path.join(inbox, "pack-cleared.png");
    const unclearedFile = path.join(inbox, "pack-uncleared.png");
    fs.writeFileSync(clearedFile, generateMockPng(64, 80, ["#090a0e", "#52f0be"]));
    fs.writeFileSync(unclearedFile, generateMockPng(64, 80, ["#101216", "#eec469"]));
    const options = {
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-pack",
      brandName: "Nordic Roast",
      positioningSummary: "定位摘要 <script>alert(1)</script>",
      copyDrafts: [
        { path: "drafts/copy_threads_01.md", title: "Threads 文案", content: "文案 <b>粗體</b> & 內容" },
      ],
      stages: [{ stage: "S3_COPY", title: "文案" }],
      tenantDir,
    };
    const cleared = {
      id: 101,
      file_path: "assets/inbox/pack-cleared.png",
      status: "approved",
      license_type: "ai_commercial",
      commercial_cleared: true,
    };
    const uncleared = {
      id: 202,
      file_path: "assets/inbox/pack-uncleared.png",
      status: "approved",
      license_type: "ai_commercial",
      commercial_cleared: false,
    };
    expect(() => publishExportPack({ ...options, assets: [cleared, uncleared] })).toThrow(/202/);
    const internal = publishExportPack({
      ...options,
      assets: [cleared, uncleared],
      allowUnclearedInternal: true,
    });
    expect(internal.internalPreview).toBe(true);
    expect(internal.html).toContain("內部預覽・未取得商業授權，禁止對外交付");

    const outPath = path.join(tenantDir, "campaigns/nordic-roast/camp-pack/review_pack.html");
    const result = publishExportPack({
      ...options,
      assets: [cleared],
      outPath,
    });
    expect(result.internalPreview).toBe(false);
    expect(result.includedAssets).toBe(1);
    expect(fs.existsSync(outPath)).toBe(true);
    const html = result.html;
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;b&gt;粗體&lt;/b&gt; &amp; 內容");
    expect(html).toContain("data:image/png;base64,");
    expect(html).toContain("client_feedback.json");
    expect(html).toContain("stage_decisions");
    expect(html).toContain("asset_ratings");
    expect(html).not.toContain("cdn.jsdelivr");
    expect(html).not.toContain("https://");
    expect(html).not.toContain("內部預覽・未取得商業授權");
  });

  it("client_feedback 跨租戶 tenant_id 被拒絕且不套用；合法回饋自動推進關卡、打分並移至 processed", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const brandDir = path.join(tenantDir, "brands", "nordic-roast");
    const campaignDir = path.join(tenantDir, "campaigns", "nordic-roast", "camp-pub");
    fs.mkdirSync(path.join(campaignDir, "inputs"), { recursive: true });
    fs.mkdirSync(path.join(campaignDir, "drafts"), { recursive: true });
    fs.mkdirSync(path.join(campaignDir, "artifacts"), { recursive: true });
    const now = new Date().toISOString();
    const stageBase = (provides: string, requires: string[]) => ({
      status: "waiting_gate",
      role: "copywriter",
      schema: "copy_bundle.schema.json",
      artifact: "04_copy_bundle.json",
      requires_contracts: requires,
      provides,
      input_hashes: {},
      output_paths: [],
      output_hashes: {},
      gate_history: [],
      revision_notes: [],
      revision_count: 0,
      attempts: 1,
    });
    const state = {
      schema_version: 1,
      campaign_id: "camp-pub",
      tenant_id: "demo-tenant",
      brand_id: "nordic-roast",
      mode: "pro",
      pipeline_id: "full-launch",
      created_at: now,
      updated_at: now,
      inputs_snapshot: [],
      seed_contracts: [],
      stages: {
        S0_CATALOG: stageBase("product_catalog@v1", []),
        S1A_PM_MACRO: stageBase("macro_market@v1", ["product_catalog@v1"]),
        S3_COPY: stageBase("copy_bundle@v1", ["positioning@v1", "campaign_plan@v1"]),
      },
    };
    fs.writeFileSync(
      path.join(campaignDir, "campaign_state.json"),
      JSON.stringify(state, null, 2),
      "utf8",
    );
    const assetFile = path.join(tenantDir, "assets", "uploads", "feedback-asset.png");
    fs.mkdirSync(path.dirname(assetFile), { recursive: true });
    fs.writeFileSync(assetFile, generateMockPng(120, 150));
    const db = CatalogDb.open(tenantDir);
    let assetId = 0;
    try {
      const indexed = indexAsset({
        db,
        tenantDir,
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        brandDir,
        filePath: assetFile,
        campaignId: "camp-pub",
        status: "draft",
      });
      assetId = indexed.asset.id;
    } finally {
      db.close();
    }

    const inboxDir = path.join(tenantDir, "assets", "inbox");
    fs.mkdirSync(inboxDir, { recursive: true });
    const badFeedback = {
      tenant_id: "other-tenant",
      brand_id: "nordic-roast",
      campaign_id: "camp-pub",
      stage_decisions: [{ stage: "S0_CATALOG", action: "approve" }],
      asset_ratings: [{ asset_id: assetId, score: 5 }],
      exported_at: now,
    };
    const badFile = path.join(inboxDir, "client_feedback_bad.json");
    fs.writeFileSync(badFile, JSON.stringify(badFeedback), "utf8");
    const rejected = await ingestInbox({
      tenantId: "demo-tenant",
      tenantsRoot: temp.tenantsRoot,
      registryDir,
    });
    expect(rejected.errors.some((error) => /跨租戶/.test(error.error))).toBe(true);
    expect(fs.existsSync(path.join(inboxDir, "rejected", "client_feedback_bad.json"))).toBe(true);
    const stateAfterBad = JSON.parse(
      fs.readFileSync(path.join(campaignDir, "campaign_state.json"), "utf8"),
    ) as any;
    expect(stateAfterBad.stages.S0_CATALOG.status).toBe("waiting_gate");
    const dbAfterBad = CatalogDb.open(tenantDir);
    try {
      const asset = dbAfterBad.getAssetById(assetId);
      expect(asset?.status).toBe("draft");
      expect(asset?.human_score).toBeNull();
    } finally {
      dbAfterBad.close();
    }

    const goodFeedback = {
      tenant_id: "demo-tenant",
      brand_id: "nordic-roast",
      campaign_id: "camp-pub",
      stage_decisions: [
        { stage: "S0_CATALOG", action: "approve" },
        { stage: "S1A_PM_MACRO", action: "revise", note: "客戶要求補競品" },
      ],
      asset_ratings: [{ asset_id: assetId, score: 5, notes: "客戶選定", status: "approved" }],
      exported_at: now,
    };
    const goodFile = path.join(inboxDir, "client_feedback.json");
    fs.writeFileSync(goodFile, JSON.stringify(goodFeedback), "utf8");
    const applied = await ingestInbox({
      tenantId: "demo-tenant",
      tenantsRoot: temp.tenantsRoot,
      registryDir,
    });
    expect(applied.errors).toEqual([]);
    expect(applied.feedback).toHaveLength(1);
    expect(applied.feedback[0]?.applied_stage_decisions).toBe(2);
    expect(applied.feedback[0]?.applied_asset_ratings).toBe(1);
    expect(fs.existsSync(path.join(inboxDir, "processed", "client_feedback.json"))).toBe(true);
    const stateAfterGood = JSON.parse(
      fs.readFileSync(path.join(campaignDir, "campaign_state.json"), "utf8"),
    ) as any;
    expect(stateAfterGood.stages.S0_CATALOG.status).toBe("approved");
    expect(stateAfterGood.stages.S1A_PM_MACRO.status).toBe("revised");
    expect(stateAfterGood.stages.S1A_PM_MACRO.revision_notes[0].note).toBe("客戶要求補競品");
    const dbAfterGood = CatalogDb.open(tenantDir);
    try {
      const asset = dbAfterGood.getAssetById(assetId);
      expect(asset?.human_score).toBe(5);
      expect(asset?.human_notes).toBe("客戶選定");
      expect(asset?.status).toBe("approved");
      expect(asset?.file_path).toMatch(/^assets\/approved\/nordic-roast\//);
    } finally {
      dbAfterGood.close();
    }
  });
});
