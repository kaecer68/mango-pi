import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { AssetQueryFilter, AssetRecord, CatalogDb } from "./catalog-db";

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface ImageMetadata extends ImageDimensions {
  mediaType: string;
  aspectRatio: string;
}

export function detectMediaType(buffer: Buffer): string {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return "application/octet-stream";
}

function parsePngDimensions(buffer: Buffer): ImageDimensions | null {
  if (buffer.length < 24) return null;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buffer.subarray(0, 8).equals(sig)) return null;
  if (buffer.subarray(12, 16).toString("ascii") !== "IHDR") return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function parseJpegDimensions(buffer: Buffer): ImageDimensions | null {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  const sofMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
  while (offset + 1 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
    if (offset >= buffer.length) break;
    const marker = buffer[offset]!;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker >= 0xd0 && marker <= 0xd7) continue;
    if (offset + 1 >= buffer.length) break;
    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2) break;
    if (sofMarkers.has(marker)) {
      if (offset + 7 >= buffer.length) return null;
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      return { width, height };
    }
    offset += segmentLength;
  }
  return null;
}

function parseWebpDimensions(buffer: Buffer): ImageDimensions | null {
  if (buffer.length < 30) return null;
  if (buffer.subarray(0, 4).toString("ascii") !== "RIFF") return null;
  if (buffer.subarray(8, 12).toString("ascii") !== "WEBP") return null;
  const fourcc = buffer.subarray(12, 16).toString("ascii");
  if (fourcc === "VP8 ") {
    const width = buffer.readUInt16LE(26) & 0x3fff;
    const height = buffer.readUInt16LE(28) & 0x3fff;
    return { width, height };
  }
  if (fourcc === "VP8L") {
    if (buffer[20] !== 0x2f) return null;
    const bits = buffer.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  if (fourcc === "VP8X") {
    const width = buffer.readUIntLE(24, 3) + 1;
    const height = buffer.readUIntLE(27, 3) + 1;
    return { width, height };
  }
  return null;
}

/** 純 JS 解析 PNG / JPEG / WEBP 尺寸（零 native 依賴）。 */
export function parseImageDimensions(buffer: Buffer): ImageDimensions | null {
  const mediaType = detectMediaType(buffer);
  if (mediaType === "image/png") return parsePngDimensions(buffer);
  if (mediaType === "image/jpeg") return parseJpegDimensions(buffer);
  if (mediaType === "image/webp") return parseWebpDimensions(buffer);
  return null;
}

const COMMON_RATIOS: Array<[string, number, number]> = [
  ["1:1", 1, 1],
  ["4:5", 4, 5],
  ["5:4", 5, 4],
  ["16:9", 16, 9],
  ["9:16", 9, 16],
  ["3:2", 3, 2],
  ["2:3", 2, 3],
  ["4:3", 4, 3],
  ["3:4", 3, 4],
  ["2:1", 2, 1],
  ["1:2", 1, 2],
  ["21:9", 21, 9],
  ["9:21", 9, 21],
  ["3:1", 3, 1],
  ["1:3", 1, 3],
];

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

/** 自動推算比例：命中常見比例（誤差 ≤1%）回傳慣用寫法，否則回傳最簡分數。 */
export function computeAspectRatio(width: number, height: number): string {
  if (!width || !height || width <= 0 || height <= 0) return "unknown";
  const ratio = width / height;
  for (const [label, w, h] of COMMON_RATIOS) {
    if (Math.abs(ratio - w / h) / (w / h) <= 0.01) return label;
  }
  const divisor = gcd(width, height);
  return `${Math.round(width / divisor)}:${Math.round(height / divisor)}`;
}

export function parseImageMetadata(buffer: Buffer): ImageMetadata {
  const dims = parseImageDimensions(buffer);
  if (!dims) throw new Error("無法解析圖片尺寸（僅支援 PNG / JPEG / WEBP）");
  return {
    width: dims.width,
    height: dims.height,
    mediaType: detectMediaType(buffer),
    aspectRatio: computeAspectRatio(dims.width, dims.height),
  };
}

function toTenantRelative(tenantDir: string, absolutePath: string): string {
  const tenantAbs = path.resolve(tenantDir);
  const rel = path.relative(tenantAbs, path.resolve(absolutePath));
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`素材檔案必須位於租戶目錄內：${absolutePath}`);
  }
  return rel.split(path.sep).join("/");
}

function readDesignTokenLicense(brandDir?: string): { licenseType?: string; commercialCleared?: boolean } {
  if (!brandDir) return {};
  const file = path.join(brandDir, "design-tokens.json");
  if (!fs.existsSync(file)) return {};
  try {
    const tokens = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    return {
      licenseType: typeof tokens.license_type === "string" ? tokens.license_type : undefined,
      commercialCleared:
        tokens.commercial_cleared === undefined ? undefined : Boolean(tokens.commercial_cleared),
    };
  } catch {
    return {};
  }
}

function copyToApproved(tenantDir: string, brandId: string, sourceAbs: string, sha256: string): string {
  const destDir = path.join(tenantDir, "assets", "approved", brandId);
  fs.mkdirSync(destDir, { recursive: true });
  const base = path.basename(sourceAbs);
  const destAbs = path.join(destDir, `${sha256.slice(0, 12)}-${base}`);
  if (path.resolve(sourceAbs) !== path.resolve(destAbs)) {
    fs.copyFileSync(sourceAbs, destAbs);
  }
  return toTenantRelative(tenantDir, destAbs);
}

export interface IndexAssetOptions {
  db: CatalogDb;
  tenantDir: string;
  tenantId: string;
  brandId: string;
  brandDir?: string;
  /** 絕對路徑或相對於 tenantDir 的路徑 */
  filePath: string;
  campaignId?: string;
  briefId?: string;
  assetType?: string;
  generatorAdapter?: string;
  renderStrategy?: string;
  sellingAxis?: string;
  status?: "draft" | "approved" | "rejected" | "archived";
  licenseType?: string;
  commercialCleared?: boolean;
  vlmTags?: string[];
  lineage?: Record<string, unknown>;
  humanScore?: number;
  humanNotes?: string;
  createdAt?: string;
  /** 影片或無法由圖片 header 解析時可顯式傳入 */
  mediaType?: string;
  width?: number;
  height?: number;
  durationSec?: number | null;
  aspectRatio?: string;
}

export interface IndexAssetResult {
  deduplicated: boolean;
  asset: AssetRecord;
}

export function indexAsset(options: IndexAssetOptions): IndexAssetResult {
  const tenantDir = path.resolve(options.tenantDir);
  const sourceAbs = path.isAbsolute(options.filePath)
    ? path.resolve(options.filePath)
    : path.resolve(tenantDir, options.filePath);
  if (!fs.existsSync(sourceAbs) || !fs.statSync(sourceAbs).isFile()) {
    throw new Error(`找不到要入庫的素材檔案：${sourceAbs}`);
  }
  const buffer = fs.readFileSync(sourceAbs);
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  const existing = options.db.getAssetBySha(sha256);
  if (existing) {
    return { deduplicated: true, asset: existing };
  }
  let imageMeta: ImageMetadata | null = null;
  try {
    imageMeta = parseImageMetadata(buffer);
  } catch {
    imageMeta = null;
  }
  const width = options.width ?? imageMeta?.width ?? null;
  const height = options.height ?? imageMeta?.height ?? null;
  if (width === null || height === null) {
    throw new Error("無法解析素材尺寸（請提供 width/height 或使用支援的圖片格式）");
  }
  const meta = {
    width,
    height,
    mediaType: options.mediaType ?? imageMeta?.mediaType ?? detectMediaType(buffer),
    aspectRatio:
      options.aspectRatio ?? imageMeta?.aspectRatio ?? computeAspectRatio(width, height),
  };
  const tokenDefaults = readDesignTokenLicense(options.brandDir);
  const licenseType = options.licenseType ?? tokenDefaults.licenseType ?? "client_owned";
  const commercialCleared =
    options.commercialCleared !== undefined
      ? options.commercialCleared
      : tokenDefaults.commercialCleared ?? false;
  const status = options.status ?? "draft";
  let filePath = toTenantRelative(tenantDir, sourceAbs);
  if (status === "approved") {
    filePath = copyToApproved(tenantDir, options.brandId, sourceAbs, sha256);
  }
  const lineage = {
    tenant_id: options.tenantId,
    brand_id: options.brandId,
    campaign_id: options.campaignId ?? null,
    brief_id: options.briefId ?? null,
    ...(options.lineage ?? {}),
  };
  const asset = options.db.insertAsset({
    sha256,
    tenant_id: options.tenantId,
    brand_id: options.brandId,
    campaign_id: options.campaignId ?? null,
    brief_id: options.briefId ?? null,
    file_path: filePath,
    media_type: meta.mediaType,
    asset_type: options.assetType ?? null,
    aspect_ratio: meta.aspectRatio,
    width: meta.width,
    height: meta.height,
    duration_sec: options.durationSec ?? null,
    generator_adapter: options.generatorAdapter ?? null,
    render_strategy: options.renderStrategy ?? null,
    selling_axis: options.sellingAxis ?? null,
    status,
    human_score: options.humanScore ?? null,
    human_notes: options.humanNotes ?? null,
    license_type: licenseType,
    commercial_cleared: commercialCleared,
    vlm_tags_json: JSON.stringify(options.vlmTags ?? []),
    lineage_json: JSON.stringify(lineage),
    created_at: options.createdAt ?? new Date().toISOString(),
  });
  return { deduplicated: false, asset };
}

export function searchAssets(db: CatalogDb, filter: AssetQueryFilter = {}): AssetRecord[] {
  return db.queryAssets(filter);
}

export interface RateAssetOptions {
  db: CatalogDb;
  tenantDir: string;
  assetId: number;
  score?: number;
  notes?: string;
  status?: "draft" | "approved" | "rejected" | "archived";
}

export function rateAsset(options: RateAssetOptions): AssetRecord {
  if (options.score !== undefined) {
    if (!Number.isInteger(options.score) || options.score < 1 || options.score > 5) {
      throw new Error("評分必須是 1 到 5 的整數");
    }
  }
  const existing = options.db.getAssetById(options.assetId);
  if (!existing) throw new Error(`找不到 asset id=${options.assetId}`);
  const fields: Record<string, unknown> = {};
  if (options.score !== undefined) fields.human_score = options.score;
  if (options.notes !== undefined) fields.human_notes = options.notes;
  if (options.status !== undefined) {
    if (!["draft", "approved", "rejected", "archived"].includes(options.status)) {
      throw new Error(`不支援的 asset status：${options.status}`);
    }
    fields.status = options.status;
    if (options.status === "approved") {
      const sourceAbs = path.resolve(options.tenantDir, existing.file_path);
      if (!fs.existsSync(sourceAbs)) {
        throw new Error(`找不到要歸檔的素材檔案：${sourceAbs}`);
      }
      fields.file_path = copyToApproved(
        path.resolve(options.tenantDir),
        existing.brand_id,
        sourceAbs,
        existing.sha256,
      );
    }
  }
  return options.db.updateAsset(options.assetId, fields);
}
