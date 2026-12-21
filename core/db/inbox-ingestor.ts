import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { Workspace, defaultRegistryDir, defaultTenantsRoot } from "../tenant/workspace";
import { CatalogDb } from "./catalog-db";
import {
  computeAspectRatio,
  indexAsset,
  parseImageMetadata,
  rateAsset,
} from "./asset-indexer";
import { CampaignEngine } from "../engine/state-machine";

export interface VideoProbeInfo {
  width: number;
  height: number;
  durationSec: number;
  mediaType?: string;
}

export type ProbeFn = (filePath: string) => VideoProbeInfo;

export interface IngestOptions {
  tenantId: string;
  brandId?: string;
  campaignId?: string;
  status?: "draft" | "approved" | "rejected" | "archived";
  tenantsRoot?: string;
  registryDir?: string;
  db?: CatalogDb;
  probeFn?: ProbeFn;
  ffprobePath?: string;
}

export interface IngestedMediaResult {
  file: string;
  deduplicated: boolean;
  asset_id: number;
  file_path: string;
  brand_id: string;
  campaign_id: string | null;
  brief_id: string | null;
  media_type: string;
  width: number;
  height: number;
  duration_sec: number | null;
  aspect_ratio: string;
  status: string;
  needs_assignment?: boolean;
}

export interface IngestFeedbackResult {
  file: string;
  applied_stage_decisions: number;
  applied_asset_ratings: number;
  errors: string[];
}

export interface IngestResult {
  tenant_id: string;
  processed_media: IngestedMediaResult[];
  feedback: IngestFeedbackResult[];
  errors: Array<{ file: string; error: string }>;
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm"]);

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function moveFile(source: string, destDir: string): string {
  ensureDir(destDir);
  const base = path.basename(source);
  let target = path.join(destDir, base);
  if (fs.existsSync(target)) {
    const ext = path.extname(base);
    const stem = base.slice(0, base.length - ext.length);
    target = path.join(destDir, `${stem}_${Date.now()}${ext}`);
  }
  try {
    fs.renameSync(source, target);
  } catch {
    fs.copyFileSync(source, target);
    fs.unlinkSync(source);
  }
  return target;
}

function mediaTypeForExt(ext: string): string {
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".mp4":
      return "video/mp4";
    case ".mov":
      return "video/quicktime";
    case ".webm":
      return "video/webm";
    default:
      return "application/octet-stream";
  }
}

export function defaultFfprobe(
  filePath: string,
  options: { ffprobePath?: string } = {},
): VideoProbeInfo {
  const candidate =
    options.ffprobePath ??
    process.env.MKT_FFPROBE_PATH ??
    (fs.existsSync("/opt/homebrew/bin/ffprobe") ? "/opt/homebrew/bin/ffprobe" : "ffprobe");
  const stdout = execFileSync(
    candidate,
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height,duration:format=duration",
      "-of",
      "json",
      filePath,
    ],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(stdout) as any;
  const stream = Array.isArray(parsed.streams) ? parsed.streams[0] : {};
  const width = Number(stream?.width);
  const height = Number(stream?.height);
  const durationSec = Number(stream?.duration ?? parsed?.format?.duration ?? 0);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error(`ffprobe 無法解析影片寬高：${filePath}`);
  }
  const ext = path.extname(filePath).toLowerCase();
  return {
    width,
    height,
    durationSec: Number.isFinite(durationSec) ? durationSec : 0,
    mediaType: mediaTypeForExt(ext),
  };
}

function findFlowPackageForCampaign(
  tenantDir: string,
  campaignId: string,
  preferredBrand?: string,
): { brandId: string; manifest: Record<string, any>; packageDir: string } | null {
  const brandsDir = path.join(tenantDir, "brands");
  const brands: string[] = [];
  if (preferredBrand) brands.push(preferredBrand);
  if (fs.existsSync(brandsDir)) {
    for (const entry of fs.readdirSync(brandsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && !brands.includes(entry.name)) brands.push(entry.name);
    }
  }
  for (const brandId of brands) {
    const flowRoot = path.join(tenantDir, "campaigns", brandId, campaignId, "flow_package");
    if (!fs.existsSync(flowRoot)) continue;
    const packages = fs.readdirSync(flowRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
    for (const pkg of packages) {
      const manifestFile = path.join(flowRoot, pkg.name, "manifest.json");
      if (!fs.existsSync(manifestFile)) continue;
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as Record<string, any>;
        return { brandId: String(manifest.brand_id ?? brandId), manifest, packageDir: path.join(flowRoot, pkg.name) };
      } catch {
        continue;
      }
    }
  }
  return null;
}

export async function ingestInbox(options: IngestOptions): Promise<IngestResult> {
  const workspace = new Workspace(
    options.tenantsRoot ?? defaultTenantsRoot(),
    options.registryDir ?? defaultRegistryDir(),
  );
  workspace.loadTenant(options.tenantId);
  const tenantDir = workspace.tenantDir(options.tenantId);
  const inboxDir = path.join(tenantDir, "assets", "inbox");
  ensureDir(inboxDir);
  const processedDir = path.join(inboxDir, "processed");
  const rejectedDir = path.join(inboxDir, "rejected");
  const result: IngestResult = {
    tenant_id: options.tenantId,
    processed_media: [],
    feedback: [],
    errors: [],
  };

  let ownedDb: CatalogDb | null = null;
  const db = options.db ?? (ownedDb = CatalogDb.open(tenantDir));
  const engine = new CampaignEngine({
    workspace,
    recordToCatalog: true,
  });

  try {
    const entries = fs.readdirSync(inboxDir, { withFileTypes: true }).filter((entry) => entry.isFile());
    for (const entry of entries) {
      const fileName = entry.name;
      const filePath = path.join(inboxDir, fileName);

      if (/^client_feedback.*\.json$/i.test(fileName)) {
        const fileNameSafe = path.basename(filePath);
        try {
          const payload = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, any>;
          if (payload.tenant_id !== options.tenantId) {
            const message = `client_feedback 跨租戶注入被拒絕：tenant_id=${String(payload.tenant_id ?? "")}，預期 ${options.tenantId}`;
            result.errors.push({ file: fileNameSafe, error: message });
            moveFile(filePath, rejectedDir);
            continue;
          }
          const brandId = String(payload.brand_id ?? options.brandId ?? "");
          const campaignId = String(payload.campaign_id ?? options.campaignId ?? "");
          if (!brandId || !campaignId) {
            const message = "client_feedback 缺少 brand_id 或 campaign_id";
            result.errors.push({ file: fileNameSafe, error: message });
            moveFile(filePath, rejectedDir);
            continue;
          }
          const feedbackResult: IngestFeedbackResult = {
            file: fileNameSafe,
            applied_stage_decisions: 0,
            applied_asset_ratings: 0,
            errors: [],
          };
          const stageDecisions = Array.isArray(payload.stage_decisions) ? payload.stage_decisions : [];
          for (const decision of stageDecisions as Array<Record<string, any>>) {
            const stage = String(decision?.stage ?? "");
            const action = String(decision?.action ?? "");
            try {
              if (!stage) throw new Error("stage 不可為空");
              if (action === "approve") {
                await engine.approveStage(options.tenantId, brandId, campaignId, stage);
                feedbackResult.applied_stage_decisions += 1;
              } else if (action === "revise") {
                const note = String(decision?.note ?? decision?.comment ?? "客戶審批退回");
                await engine.reviseStage(options.tenantId, brandId, campaignId, stage, note);
                feedbackResult.applied_stage_decisions += 1;
              } else {
                throw new Error(`不支援的 stage decision action：${action}`);
              }
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error);
              feedbackResult.errors.push(`stage ${stage}: ${msg}`);
              result.errors.push({ file: fileNameSafe, error: `stage ${stage}: ${msg}` });
            }
          }
          const ratings = Array.isArray(payload.asset_ratings) ? payload.asset_ratings : [];
          for (const rating of ratings as Array<Record<string, any>>) {
            const assetId = Number(rating?.asset_id ?? rating?.assetId ?? rating?.id);
            try {
              if (!Number.isInteger(assetId)) throw new Error("asset_id 必須是整數");
              const score =
                rating?.score !== undefined && rating?.score !== null && String(rating.score) !== ""
                  ? Number(rating.score)
                  : undefined;
              const notes =
                rating?.notes !== undefined
                  ? String(rating.notes)
                  : rating?.note !== undefined
                    ? String(rating.note)
                    : undefined;
              const status =
                rating?.status !== undefined && String(rating.status) !== ""
                  ? (String(rating.status) as "draft" | "approved" | "rejected" | "archived")
                  : undefined;
              rateAsset({
                db,
                tenantDir,
                assetId,
                score,
                notes,
                status,
              });
              feedbackResult.applied_asset_ratings += 1;
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error);
              feedbackResult.errors.push(`asset ${String(rating?.asset_id ?? "")}: ${msg}`);
              result.errors.push({ file: fileNameSafe, error: `asset ${String(rating?.asset_id ?? "")}: ${msg}` });
            }
          }
          result.feedback.push(feedbackResult);
          moveFile(filePath, processedDir);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          result.errors.push({ file: fileNameSafe, error: `client_feedback 解析失敗：${message}` });
          try {
            moveFile(filePath, rejectedDir);
          } catch {
            // ignore
          }
        }
        continue;
      }

      const ext = path.extname(fileName).toLowerCase();
      if (!IMAGE_EXTS.has(ext) && !VIDEO_EXTS.has(ext)) continue;

      try {
        const buffer = fs.readFileSync(filePath);
        const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
        const existing = db.getAssetBySha(sha256);
        if (existing) {
          result.processed_media.push({
            file: fileName,
            deduplicated: true,
            asset_id: existing.id,
            file_path: existing.file_path,
            brand_id: existing.brand_id,
            campaign_id: existing.campaign_id,
            brief_id: existing.brief_id,
            media_type: existing.media_type,
            width: existing.width ?? 0,
            height: existing.height ?? 0,
            duration_sec: existing.duration_sec,
            aspect_ratio: existing.aspect_ratio ?? "unknown",
            status: existing.status,
          });
          moveFile(filePath, processedDir);
          continue;
        }

        const isVideo = VIDEO_EXTS.has(ext);
        let width: number;
        let height: number;
        let durationSec: number | null = null;
        let mediaType: string;
        if (isVideo) {
          const probe: ProbeFn =
            options.probeFn ?? ((p) => defaultFfprobe(p, { ffprobePath: options.ffprobePath }));
          const info = probe(filePath);
          width = info.width;
          height = info.height;
          durationSec = info.durationSec;
          mediaType = info.mediaType ?? mediaTypeForExt(ext);
        } else {
          const meta = parseImageMetadata(buffer);
          width = meta.width;
          height = meta.height;
          mediaType = meta.mediaType;
        }
        const aspectRatio = computeAspectRatio(width, height);

        const baseName = fileName.slice(0, fileName.length - ext.length);
        const prefixParts = baseName.split("__");
        const hasPrefix = prefixParts.length >= 3 && prefixParts[0] && prefixParts[1];
        const parsedCampaignId = hasPrefix ? prefixParts[0] : undefined;
        const parsedBriefId = hasPrefix ? prefixParts[1] : undefined;
        const rest = hasPrefix ? prefixParts.slice(2).join("__") : baseName;

        const campaignId = parsedCampaignId ?? options.campaignId;
        const flow = campaignId
          ? findFlowPackageForCampaign(tenantDir, campaignId, options.brandId)
          : null;
        let brandId = flow?.brandId ?? options.brandId ?? "unassigned";
        let needsAssignment = false;
        if (!flow && !options.brandId) {
          brandId = "unassigned";
          needsAssignment = true;
        }
        const brandDir =
          brandId !== "unassigned" && fs.existsSync(path.join(tenantDir, "brands", brandId))
            ? path.join(tenantDir, "brands", brandId)
            : undefined;
        const briefId = parsedBriefId ?? flow?.manifest?.storyboard_id ?? undefined;
        const defaultStatus =
          brandId === "unassigned" ? "draft" : ("approved" as const);
        const status = options.status ?? defaultStatus;
        const lineage = {
          tenant_id: options.tenantId,
          brand_id: brandId,
          campaign_id: campaignId ?? null,
          brief_id: briefId ?? null,
          storyboard_id: flow?.manifest?.storyboard_id ?? parsedBriefId ?? null,
          flow_package_id: flow?.manifest?.package_id ?? null,
          expected_filename_prefix: flow?.manifest?.expected_filename_prefix ?? null,
          original_filename: fileName,
          source: "inbox",
          rest,
          needs_assignment: needsAssignment,
        };
        const indexed = indexAsset({
          db,
          tenantDir,
          tenantId: options.tenantId,
          brandId,
          brandDir,
          filePath,
          campaignId: campaignId ?? undefined,
          briefId: briefId ?? undefined,
          assetType: isVideo ? "video" : "image",
          status,
          mediaType,
          width,
          height,
          durationSec,
          aspectRatio,
          lineage,
        });
        result.processed_media.push({
          file: fileName,
          deduplicated: indexed.deduplicated,
          asset_id: indexed.asset.id,
          file_path: indexed.asset.file_path,
          brand_id: indexed.asset.brand_id,
          campaign_id: indexed.asset.campaign_id,
          brief_id: indexed.asset.brief_id,
          media_type: indexed.asset.media_type,
          width: indexed.asset.width ?? width,
          height: indexed.asset.height ?? height,
          duration_sec: indexed.asset.duration_sec,
          aspect_ratio: indexed.asset.aspect_ratio ?? aspectRatio,
          status: indexed.asset.status,
          ...(needsAssignment ? { needs_assignment: true } : {}),
        });
        moveFile(filePath, processedDir);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push({ file: fileName, error: message });
      }
    }
  } finally {
    ownedDb?.close();
  }
  void rejectedDir;
  return result;
}
