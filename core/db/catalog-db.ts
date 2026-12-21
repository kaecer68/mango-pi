import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

export interface CampaignRecordInput {
  id: string;
  brand_id: string;
  mode: string;
  pipeline_id: string;
  current_stage?: string | null;
  status: string;
  total_cost_usd?: number;
  created_at: string;
  updated_at: string;
}

export interface UsageLedgerEntryInput {
  timestamp?: string;
  campaign_id?: string | null;
  task_id?: string | null;
  role_id: string;
  provider: string;
  model: string;
  input_tokens?: number;
  cached_tokens?: number;
  output_tokens?: number;
  media_units?: number;
  estimated_usd?: number;
}

export interface UsageLedgerRow {
  id: number;
  timestamp: string;
  campaign_id: string | null;
  task_id: string | null;
  role_id: string;
  provider: string;
  model: string;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  media_units: number;
  estimated_usd: number;
}

export interface UsageRoleSummary {
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  media_units: number;
  estimated_usd: number;
  entries: number;
}

export interface UsageSummary {
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  media_units: number;
  estimated_usd: number;
  entries: UsageLedgerRow[];
  byRole: Record<string, UsageRoleSummary>;
}

export interface PerformanceMetricInput {
  asset_id?: number | null;
  campaign_id?: string | null;
  brand_id: string;
  channel: string;
  selling_axis?: string | null;
  utm_campaign?: string | null;
  impressions?: number;
  clicks?: number;
  conversions?: number;
  ctr?: number;
  recorded_at?: string;
}

export interface PerformanceMetricRow {
  id: number;
  asset_id: number | null;
  campaign_id: string | null;
  brand_id: string;
  channel: string;
  selling_axis: string | null;
  utm_campaign: string | null;
  impressions: number;
  clicks: number;
  conversions: number;
  ctr: number;
  recorded_at: string;
}

export interface PerformanceMetricFilter {
  brandId?: string;
  campaignId?: string;
  channel?: string;
  sellingAxis?: string;
  utmCampaign?: string;
}

export interface LoopLockRow {
  tenant_id: string;
  brand_id: string;
  loop_id: string;
  acquired_at: string;
  expires_at: string;
  owner: string;
}

export interface AssetQueryFilter {
  brandId?: string;
  campaignId?: string;
  axis?: string;
  ratio?: string;
  status?: string;
  minScore?: number;
  commercialClearedOnly?: boolean;
}

export interface AssetRecord {
  id: number;
  sha256: string;
  tenant_id: string;
  brand_id: string;
  campaign_id: string | null;
  brief_id: string | null;
  file_path: string;
  media_type: string;
  asset_type: string | null;
  aspect_ratio: string | null;
  width: number | null;
  height: number | null;
  duration_sec: number | null;
  generator_adapter: string | null;
  render_strategy: string | null;
  selling_axis: string | null;
  status: string;
  human_score: number | null;
  human_notes: string | null;
  license_type: string;
  commercial_cleared: boolean;
  vlm_tags_json: string | null;
  vlm_tags: string[];
  lineage_json: string;
  lineage: Record<string, unknown>;
  created_at: string;
  [key: string]: unknown;
}

export interface AssetInsertInput {
  sha256: string;
  tenant_id: string;
  brand_id: string;
  campaign_id?: string | null;
  brief_id?: string | null;
  file_path: string;
  media_type: string;
  asset_type?: string | null;
  aspect_ratio?: string | null;
  width?: number | null;
  height?: number | null;
  duration_sec?: number | null;
  generator_adapter?: string | null;
  render_strategy?: string | null;
  selling_axis?: string | null;
  status: string;
  human_score?: number | null;
  human_notes?: string | null;
  license_type: string;
  commercial_cleared: boolean | number;
  vlm_tags_json?: string | null;
  lineage_json: string;
  created_at: string;
}

const ASSET_UPDATE_COLUMNS = [
  "campaign_id",
  "brief_id",
  "file_path",
  "media_type",
  "asset_type",
  "aspect_ratio",
  "width",
  "height",
  "duration_sec",
  "generator_adapter",
  "render_strategy",
  "selling_axis",
  "status",
  "human_score",
  "human_notes",
  "license_type",
  "commercial_cleared",
  "vlm_tags_json",
  "lineage_json",
] as const;

function schemaFilePath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "schema.sql");
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || value.trim().length === 0) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseJsonStringArray(value: unknown): string[] {
  if (typeof value !== "string" || value.trim().length === 0) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

export function mapAssetRow(row: Record<string, unknown>): AssetRecord {
  const raw = { ...row };
  return {
    ...raw,
    id: Number(raw.id),
    sha256: String(raw.sha256),
    tenant_id: String(raw.tenant_id),
    brand_id: String(raw.brand_id),
    campaign_id: raw.campaign_id === null || raw.campaign_id === undefined ? null : String(raw.campaign_id),
    brief_id: raw.brief_id === null || raw.brief_id === undefined ? null : String(raw.brief_id),
    file_path: String(raw.file_path),
    media_type: String(raw.media_type),
    asset_type: raw.asset_type === null || raw.asset_type === undefined ? null : String(raw.asset_type),
    aspect_ratio:
      raw.aspect_ratio === null || raw.aspect_ratio === undefined ? null : String(raw.aspect_ratio),
    width: raw.width === null || raw.width === undefined ? null : Number(raw.width),
    height: raw.height === null || raw.height === undefined ? null : Number(raw.height),
    duration_sec:
      raw.duration_sec === null || raw.duration_sec === undefined ? null : Number(raw.duration_sec),
    generator_adapter:
      raw.generator_adapter === null || raw.generator_adapter === undefined
        ? null
        : String(raw.generator_adapter),
    render_strategy:
      raw.render_strategy === null || raw.render_strategy === undefined
        ? null
        : String(raw.render_strategy),
    selling_axis:
      raw.selling_axis === null || raw.selling_axis === undefined ? null : String(raw.selling_axis),
    status: String(raw.status),
    human_score:
      raw.human_score === null || raw.human_score === undefined ? null : Number(raw.human_score),
    human_notes:
      raw.human_notes === null || raw.human_notes === undefined ? null : String(raw.human_notes),
    license_type: String(raw.license_type),
    commercial_cleared: Boolean(Number(raw.commercial_cleared)),
    vlm_tags_json:
      raw.vlm_tags_json === null || raw.vlm_tags_json === undefined
        ? null
        : String(raw.vlm_tags_json),
    vlm_tags: parseJsonStringArray(raw.vlm_tags_json),
    lineage_json: String(raw.lineage_json ?? "{}"),
    lineage: parseJsonObject(raw.lineage_json),
    created_at: String(raw.created_at),
  };
}

export class CatalogDb {
  readonly tenantDir: string;
  readonly dbPath: string;
  readonly db: DatabaseSync;

  private constructor(tenantDir: string) {
    this.tenantDir = path.resolve(tenantDir);
    fs.mkdirSync(path.join(this.tenantDir, "assets"), { recursive: true });
    this.dbPath = path.join(this.tenantDir, "assets", "catalog.db");
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = DELETE;");
    this.db.exec(fs.readFileSync(schemaFilePath(), "utf8"));
  }

  static open(tenantDir: string): CatalogDb {
    return new CatalogDb(tenantDir);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // 重複關閉時忽略
    }
  }

  upsertCampaign(record: CampaignRecordInput): void {
    const stmt = this.db.prepare(`
      INSERT INTO campaigns (id, brand_id, mode, pipeline_id, current_stage, status, total_cost_usd, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        brand_id = excluded.brand_id,
        mode = excluded.mode,
        pipeline_id = excluded.pipeline_id,
        current_stage = excluded.current_stage,
        status = excluded.status,
        total_cost_usd = excluded.total_cost_usd,
        updated_at = excluded.updated_at
    `);
    stmt.run(
      record.id,
      record.brand_id,
      record.mode,
      record.pipeline_id,
      record.current_stage ?? null,
      record.status,
      record.total_cost_usd ?? 0,
      record.created_at,
      record.updated_at,
    );
  }

  recordUsage(entry: UsageLedgerEntryInput): number {
    const stmt = this.db.prepare(`
      INSERT INTO usage_ledger (
        timestamp, campaign_id, task_id, role_id, provider, model,
        input_tokens, cached_tokens, output_tokens, media_units, estimated_usd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(
      entry.timestamp ?? new Date().toISOString(),
      entry.campaign_id ?? null,
      entry.task_id ?? null,
      entry.role_id,
      entry.provider,
      entry.model,
      entry.input_tokens ?? 0,
      entry.cached_tokens ?? 0,
      entry.output_tokens ?? 0,
      entry.media_units ?? 0,
      entry.estimated_usd ?? 0,
    );
    return Number(info.lastInsertRowid);
  }

  summarizeUsage(filter: { campaignId?: string; taskId?: string; roleId?: string } = {}): UsageSummary {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filter.campaignId !== undefined) {
      where.push("campaign_id = ?");
      params.push(filter.campaignId);
    }
    if (filter.taskId !== undefined) {
      where.push("task_id = ?");
      params.push(filter.taskId);
    }
    if (filter.roleId !== undefined) {
      where.push("role_id = ?");
      params.push(filter.roleId);
    }
    const sql = `SELECT id, timestamp, campaign_id, task_id, role_id, provider, model,
      COALESCE(input_tokens, 0) AS input_tokens,
      COALESCE(cached_tokens, 0) AS cached_tokens,
      COALESCE(output_tokens, 0) AS output_tokens,
      COALESCE(media_units, 0) AS media_units,
      COALESCE(estimated_usd, 0) AS estimated_usd
      FROM usage_ledger ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id ASC`;
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    const entries: UsageLedgerRow[] = rows.map((row) => ({
      id: Number(row.id),
      timestamp: String(row.timestamp),
      campaign_id: row.campaign_id === null || row.campaign_id === undefined ? null : String(row.campaign_id),
      task_id: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
      role_id: String(row.role_id),
      provider: String(row.provider),
      model: String(row.model),
      input_tokens: Number(row.input_tokens ?? 0),
      cached_tokens: Number(row.cached_tokens ?? 0),
      output_tokens: Number(row.output_tokens ?? 0),
      media_units: Number(row.media_units ?? 0),
      estimated_usd: Number(row.estimated_usd ?? 0),
    }));
    const totals: UsageSummary = {
      input_tokens: 0,
      cached_tokens: 0,
      output_tokens: 0,
      media_units: 0,
      estimated_usd: 0,
      entries,
      byRole: {},
    };
    for (const row of entries) {
      totals.input_tokens += row.input_tokens;
      totals.cached_tokens += row.cached_tokens;
      totals.output_tokens += row.output_tokens;
      totals.media_units += row.media_units;
      totals.estimated_usd += row.estimated_usd;
      const role = (totals.byRole[row.role_id] ??= {
        input_tokens: 0,
        cached_tokens: 0,
        output_tokens: 0,
        media_units: 0,
        estimated_usd: 0,
        entries: 0,
      });
      role.input_tokens += row.input_tokens;
      role.cached_tokens += row.cached_tokens;
      role.output_tokens += row.output_tokens;
      role.media_units += row.media_units;
      role.estimated_usd += row.estimated_usd;
      role.entries += 1;
    }
    return totals;
  }

  getAssetById(id: number): AssetRecord | null {
    const row = this.db.prepare("SELECT * FROM assets WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapAssetRow(row) : null;
  }

  getAssetBySha(sha256: string): AssetRecord | null {
    const row = this.db.prepare("SELECT * FROM assets WHERE sha256 = ?").get(sha256) as
      | Record<string, unknown>
      | undefined;
    return row ? mapAssetRow(row) : null;
  }

  insertAsset(asset: AssetInsertInput): AssetRecord {
    const stmt = this.db.prepare(`
      INSERT INTO assets (
        sha256, tenant_id, brand_id, campaign_id, brief_id, file_path, media_type,
        asset_type, aspect_ratio, width, height, duration_sec, generator_adapter,
        render_strategy, selling_axis, status, human_score, human_notes,
        license_type, commercial_cleared, vlm_tags_json, lineage_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(
      asset.sha256,
      asset.tenant_id,
      asset.brand_id,
      asset.campaign_id ?? null,
      asset.brief_id ?? null,
      asset.file_path,
      asset.media_type,
      asset.asset_type ?? null,
      asset.aspect_ratio ?? null,
      asset.width ?? null,
      asset.height ?? null,
      asset.duration_sec ?? null,
      asset.generator_adapter ?? null,
      asset.render_strategy ?? null,
      asset.selling_axis ?? null,
      asset.status,
      asset.human_score ?? null,
      asset.human_notes ?? null,
      asset.license_type,
      asset.commercial_cleared ? 1 : 0,
      asset.vlm_tags_json ?? null,
      asset.lineage_json,
      asset.created_at,
    );
    const created = this.getAssetById(Number(info.lastInsertRowid));
    if (!created) throw new Error("寫入 assets 資料表後找不到紀錄");
    return created;
  }

  updateAsset(id: number, fields: Record<string, unknown>): AssetRecord {
    const keys = Object.keys(fields).filter((key) =>
      (ASSET_UPDATE_COLUMNS as readonly string[]).includes(key),
    );
    if (keys.length > 0) {
      const assignments = keys.map((key) => `${key} = ?`).join(", ");
      const values = keys.map((key) => {
        const value = fields[key];
        if (key === "commercial_cleared") return value ? 1 : 0;
        if (value === undefined) return null;
        return value as string | number | null;
      });
      this.db.prepare(`UPDATE assets SET ${assignments} WHERE id = ?`).run(...values, id);
    }
    const updated = this.getAssetById(id);
    if (!updated) throw new Error(`找不到 asset id=${id}`);
    return updated;
  }

  recordPerformanceMetric(entry: PerformanceMetricInput): number {
    const impressions = Number(entry.impressions ?? 0);
    const clicks = Number(entry.clicks ?? 0);
    const conversions = Number(entry.conversions ?? 0);
    const ctr =
      entry.ctr !== undefined
        ? Number(entry.ctr)
        : impressions > 0
          ? clicks / impressions
          : 0;
    const stmt = this.db.prepare(`
      INSERT INTO performance_metrics (
        asset_id, campaign_id, brand_id, channel, selling_axis, utm_campaign,
        impressions, clicks, conversions, ctr, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(
      entry.asset_id ?? null,
      entry.campaign_id ?? null,
      entry.brand_id,
      entry.channel,
      entry.selling_axis ?? null,
      entry.utm_campaign ?? null,
      impressions,
      clicks,
      conversions,
      ctr,
      entry.recorded_at ?? new Date().toISOString(),
    );
    return Number(info.lastInsertRowid);
  }

  queryPerformanceMetrics(filter: PerformanceMetricFilter = {}): PerformanceMetricRow[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filter.brandId !== undefined) {
      where.push("brand_id = ?");
      params.push(filter.brandId);
    }
    if (filter.campaignId !== undefined) {
      where.push("campaign_id = ?");
      params.push(filter.campaignId);
    }
    if (filter.channel !== undefined) {
      where.push("channel = ?");
      params.push(filter.channel);
    }
    if (filter.sellingAxis !== undefined) {
      where.push("selling_axis = ?");
      params.push(filter.sellingAxis);
    }
    if (filter.utmCampaign !== undefined) {
      where.push("utm_campaign = ?");
      params.push(filter.utmCampaign);
    }
    const sql = `SELECT * FROM performance_metrics ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id ASC`;
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      asset_id: row.asset_id === null || row.asset_id === undefined ? null : Number(row.asset_id),
      campaign_id:
        row.campaign_id === null || row.campaign_id === undefined ? null : String(row.campaign_id),
      brand_id: String(row.brand_id),
      channel: String(row.channel),
      selling_axis:
        row.selling_axis === null || row.selling_axis === undefined ? null : String(row.selling_axis),
      utm_campaign:
        row.utm_campaign === null || row.utm_campaign === undefined ? null : String(row.utm_campaign),
      impressions: Number(row.impressions ?? 0),
      clicks: Number(row.clicks ?? 0),
      conversions: Number(row.conversions ?? 0),
      ctr: Number(row.ctr ?? 0),
      recorded_at: String(row.recorded_at),
    }));
  }

  acquireLoopLock(
    tenantId: string,
    brandId: string,
    loopId: string,
    owner: string,
    ttlSec = 300,
    now: Date = new Date(),
  ): boolean {
    const nowIso = now.toISOString();
    const expiresIso = new Date(now.getTime() + ttlSec * 1000).toISOString();
    const existing = this.db
      .prepare("SELECT expires_at FROM loop_locks WHERE tenant_id = ? AND brand_id = ? AND loop_id = ?")
      .get(tenantId, brandId, loopId) as { expires_at?: string } | undefined;
    if (!existing) {
      this.db
        .prepare(
          "INSERT INTO loop_locks (tenant_id, brand_id, loop_id, acquired_at, expires_at, owner) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(tenantId, brandId, loopId, nowIso, expiresIso, owner);
      return true;
    }
    if (existing.expires_at && existing.expires_at <= nowIso) {
      this.db
        .prepare(
          "UPDATE loop_locks SET acquired_at = ?, expires_at = ?, owner = ? WHERE tenant_id = ? AND brand_id = ? AND loop_id = ?",
        )
        .run(nowIso, expiresIso, owner, tenantId, brandId, loopId);
      return true;
    }
    return false;
  }

  releaseLoopLock(tenantId: string, brandId: string, loopId: string, owner: string): void {
    this.db
      .prepare("DELETE FROM loop_locks WHERE tenant_id = ? AND brand_id = ? AND loop_id = ? AND owner = ?")
      .run(tenantId, brandId, loopId, owner);
  }

  queryAssets(filter: AssetQueryFilter = {}): AssetRecord[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filter.brandId !== undefined) {
      where.push("brand_id = ?");
      params.push(filter.brandId);
    }
    if (filter.campaignId !== undefined) {
      where.push("campaign_id = ?");
      params.push(filter.campaignId);
    }
    if (filter.axis !== undefined) {
      where.push("selling_axis = ?");
      params.push(filter.axis);
    }
    if (filter.ratio !== undefined) {
      where.push("aspect_ratio = ?");
      params.push(filter.ratio);
    }
    if (filter.status !== undefined) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter.minScore !== undefined) {
      where.push("human_score >= ?");
      params.push(filter.minScore);
    }
    if (filter.commercialClearedOnly) {
      where.push("commercial_cleared = 1");
    }
    const sql = `SELECT * FROM assets ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC`;
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map(mapAssetRow);
  }
}
