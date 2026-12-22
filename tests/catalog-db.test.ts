import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CatalogDb } from "../core/db/catalog-db";
import {
  computeAspectRatio,
  indexAsset,
  parseImageDimensions,
  rateAsset,
  searchAssets,
} from "../core/db/asset-indexer";
import { generateMockPng } from "../adapters/image/image-mock";

const tempDirs: string[] = [];
function makeTenant(name: string, tokens?: Record<string, unknown>): {
  tempRoot: string;
  tenantDir: string;
  brandDir: string;
} {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-db-test-"));
  tempDirs.push(tempRoot);
  const tenantDir = path.join(tempRoot, name);
  const brandDir = path.join(tenantDir, "brands", "nordic-roast");
  fs.mkdirSync(path.join(brandDir, "products"), { recursive: true });
  fs.writeFileSync(
    path.join(brandDir, "design-tokens.json"),
    JSON.stringify(
      tokens ?? {
        brand_name: "Nordic Roast",
        license_type: "ai_commercial",
        commercial_cleared: true,
      },
      null,
      2,
    ),
    "utf8",
  );
  return { tempRoot, tenantDir, brandDir };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("CatalogDb 租戶級 SQLite", () => {
  it("開啟兩次建表冪等，四張表存在且 campaigns upsert 不重複", () => {
    const { tenantDir } = makeTenant("tenant-a");
    const db1 = CatalogDb.open(tenantDir);
    db1.close();
    const db2 = CatalogDb.open(tenantDir);
    try {
      const tables = (db2.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
        (row) => row.name,
      );
      expect(tables).toEqual(expect.arrayContaining(["campaigns", "assets", "usage_ledger", "loop_locks"]));
      db2.upsertCampaign({
        id: "camp-1",
        brand_id: "nordic-roast",
        mode: "pro",
        pipeline_id: "full-launch",
        current_stage: "S0_CATALOG",
        status: "waiting_gate",
        total_cost_usd: 0.1,
        created_at: "2026-12-21T00:00:00.000Z",
        updated_at: "2026-12-21T00:00:01.000Z",
      });
      db2.upsertCampaign({
        id: "camp-1",
        brand_id: "nordic-roast",
        mode: "pro",
        pipeline_id: "full-launch",
        current_stage: "S1B_PM_PRODUCT",
        status: "approved",
        total_cost_usd: 0.5,
        created_at: "2026-12-21T00:00:00.000Z",
        updated_at: "2026-12-21T00:00:02.000Z",
      });
      const rows = db2.db.prepare("SELECT id, status, current_stage, total_cost_usd FROM campaigns").all() as any[];
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: "camp-1",
        status: "approved",
        current_stage: "S1B_PM_PRODUCT",
        total_cost_usd: 0.5,
      });
    } finally {
      db2.close();
    }
  });

  it("indexAsset SHA-256 去重、PNG 尺寸解析與比例、授權欄位與 commercialClearedOnly", () => {
    const { tenantDir, brandDir } = makeTenant("tenant-a");
    const inbox = path.join(tenantDir, "assets", "inbox");
    fs.mkdirSync(inbox, { recursive: true });
    const pngA = path.join(inbox, "poster-a.png");
    const pngB = path.join(inbox, "wide-b.png");
    const bufferA = generateMockPng(1080, 1350, ["#090a0e", "#52f0be"]);
    fs.writeFileSync(pngA, bufferA);
    fs.writeFileSync(pngB, generateMockPng(1200, 675, ["#101216", "#eec469"]));

    expect(parseImageDimensions(bufferA)).toEqual({ width: 1080, height: 1350 });
    expect(computeAspectRatio(1080, 1350)).toBe("4:5");
    expect(computeAspectRatio(1200, 675)).toBe("16:9");

    const db = CatalogDb.open(tenantDir);
    try {
      const first = indexAsset({
        db,
        tenantDir,
        tenantId: "tenant-a",
        brandId: "nordic-roast",
        brandDir,
        filePath: pngA,
        campaignId: "camp-1",
        briefId: "brief-1",
        assetType: "poster",
        sellingAxis: "pain_anxiety",
        status: "draft",
        lineage: { source: "test" },
      });
      expect(first.deduplicated).toBe(false);
      expect(first.asset.width).toBe(1080);
      expect(first.asset.height).toBe(1350);
      expect(first.asset.aspect_ratio).toBe("4:5");
      expect(first.asset.license_type).toBe("ai_commercial");
      expect(first.asset.commercial_cleared).toBe(true);
      expect(first.asset.lineage.source).toBe("test");

      const second = indexAsset({
        db,
        tenantDir,
        tenantId: "tenant-a",
        brandId: "nordic-roast",
        brandDir,
        filePath: pngA,
        status: "draft",
      });
      expect(second.deduplicated).toBe(true);
      expect(second.asset.id).toBe(first.asset.id);

      const notCleared = indexAsset({
        db,
        tenantDir,
        tenantId: "tenant-a",
        brandId: "nordic-roast",
        brandDir,
        filePath: pngB,
        status: "draft",
        licenseType: "licensed_stock",
        commercialCleared: false,
        sellingAxis: "use_case",
      });
      expect(notCleared.asset.commercial_cleared).toBe(false);
      expect(notCleared.asset.license_type).toBe("licensed_stock");

      const clearedOnly = searchAssets(db, { commercialClearedOnly: true });
      expect(clearedOnly).toHaveLength(1);
      expect(clearedOnly[0]?.id).toBe(first.asset.id);
      const byRatio = searchAssets(db, { ratio: "16:9", status: "draft" });
      expect(byRatio).toHaveLength(1);
      expect(byRatio[0]?.id).toBe(notCleared.asset.id);
    } finally {
      db.close();
    }
  });

  it("rateAsset 驗證 1–5 分數、更新評分並於轉 approved 時歸檔到 assets/approved/{brand}/", () => {
    const { tenantDir, brandDir } = makeTenant("tenant-a");
    const file = path.join(tenantDir, "assets", "inbox", "rate.png");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, generateMockPng(1080, 1350));
    const db = CatalogDb.open(tenantDir);
    try {
      const indexed = indexAsset({
        db,
        tenantDir,
        tenantId: "tenant-a",
        brandId: "nordic-roast",
        brandDir,
        filePath: file,
        status: "draft",
      });
      const id = indexed.asset.id;
      expect(() => rateAsset({ db, tenantDir, assetId: id, score: 0 })).toThrow(/1 到 5/);
      expect(() => rateAsset({ db, tenantDir, assetId: id, score: 6 })).toThrow(/1 到 5/);
      const rated = rateAsset({ db, tenantDir, assetId: id, score: 5, notes: "很符合品牌" });
      expect(rated.human_score).toBe(5);
      expect(rated.human_notes).toBe("很符合品牌");

      const approved = rateAsset({ db, tenantDir, assetId: id, status: "approved" });
      expect(approved.status).toBe("approved");
      expect(approved.file_path).toMatch(/^assets\/approved\/nordic-roast\//);
      expect(fs.existsSync(path.join(tenantDir, approved.file_path))).toBe(true);
      expect(fs.readFileSync(path.join(tenantDir, approved.file_path)).equals(fs.readFileSync(file))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("usage_ledger 寫入、角色彙總與 campaignId 過濾", () => {
    const { tenantDir } = makeTenant("tenant-a");
    const db = CatalogDb.open(tenantDir);
    try {
      db.recordUsage({
        timestamp: "2026-12-21T01:00:00.000Z",
        campaign_id: "camp-1",
        role_id: "copywriter",
        provider: "mock",
        model: "mock-model",
        input_tokens: 100,
        cached_tokens: 20,
        output_tokens: 50,
        media_units: 0,
        estimated_usd: 0.1,
      });
      db.recordUsage({
        timestamp: "2026-12-21T01:01:00.000Z",
        campaign_id: "camp-1",
        role_id: "reviewers/copy-auditor",
        provider: "mock",
        model: "mock-model",
        input_tokens: 80,
        cached_tokens: 10,
        output_tokens: 30,
        media_units: 0,
        estimated_usd: 0.05,
      });
      db.recordUsage({
        timestamp: "2026-12-21T01:02:00.000Z",
        campaign_id: "camp-2",
        role_id: "copywriter",
        provider: "mock",
        model: "mock-model",
        input_tokens: 70,
        cached_tokens: 0,
        output_tokens: 20,
        media_units: 1,
        estimated_usd: 0.15,
      });
      const all = db.summarizeUsage();
      expect(all.entries).toHaveLength(3);
      expect(all.input_tokens).toBe(250);
      expect(all.cached_tokens).toBe(30);
      expect(all.output_tokens).toBe(100);
      expect(all.media_units).toBe(1);
      expect(all.estimated_usd).toBeCloseTo(0.3, 6);
      expect(all.byRole.copywriter?.entries).toBe(2);
      expect(all.byRole.copywriter?.estimated_usd).toBeCloseTo(0.25, 6);
      expect(all.byRole["reviewers/copy-auditor"]?.entries).toBe(1);

      const camp1 = db.summarizeUsage({ campaignId: "camp-1" });
      expect(camp1.entries).toHaveLength(2);
      expect(camp1.input_tokens).toBe(180);
      expect(camp1.estimated_usd).toBeCloseTo(0.15, 6);
      expect(Object.keys(camp1.byRole).sort()).toEqual(["copywriter", "reviewers/copy-auditor"]);

      const roleOnly = db.summarizeUsage({ roleId: "copywriter" });
      expect(roleOnly.entries).toHaveLength(2);
      expect(roleOnly.input_tokens).toBe(170);
    } finally {
      db.close();
    }
  });

  it("雙租戶實體隔離：各自擁有自己的 catalog.db，資料互不可見", () => {
    const a = makeTenant("tenant-a");
    const b = makeTenant("tenant-b");
    const dbA = CatalogDb.open(a.tenantDir);
    const dbB = CatalogDb.open(b.tenantDir);
    try {
      expect(dbA.dbPath).toBe(path.join(a.tenantDir, "assets", "catalog.db"));
      expect(dbB.dbPath).toBe(path.join(b.tenantDir, "assets", "catalog.db"));
      expect(dbA.dbPath).not.toBe(dbB.dbPath);
      const fileA = path.join(a.tenantDir, "assets", "inbox", "only-a.png");
      fs.mkdirSync(path.dirname(fileA), { recursive: true });
      fs.writeFileSync(fileA, generateMockPng(1080, 1350));
      indexAsset({
        db: dbA,
        tenantDir: a.tenantDir,
        tenantId: "tenant-a",
        brandId: "nordic-roast",
        brandDir: a.brandDir,
        filePath: fileA,
        status: "draft",
      });
      expect(searchAssets(dbA, { brandId: "nordic-roast" })).toHaveLength(1);
      expect(searchAssets(dbB, { brandId: "nordic-roast" })).toHaveLength(0);
      dbB.recordUsage({
        task_id: "task-b",
        role_id: "copywriter",
        provider: "mock",
        model: "mock-model",
        input_tokens: 10,
        estimated_usd: 0.01,
      });
      expect(dbB.summarizeUsage().entries).toHaveLength(1);
      expect(dbA.summarizeUsage().entries).toHaveLength(0);
    } finally {
      dbA.close();
      dbB.close();
    }
  });
});
