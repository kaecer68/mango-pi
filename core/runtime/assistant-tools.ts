/**
 * Assistant server-side tool executor（Stage 2 邊界）
 *
 * - 只有 route.tools 明確允許的 tool 才能執行。
 * - 前端不能傳 file_path / base64 / URL；server 以 asset id 查 CatalogDb。
 * - 唯讀 asset metadata tools；analyze_visual 由 server 讀取 current version 並驗 hash，回傳 image attachment。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CatalogDb, type AssetRecord } from "../db/catalog-db";
import { HARNESS_TOOL_IDS, type HarnessToolId } from "../../shared/harness-scope";
import type { AssistantResolvedRoute } from "./assistant-harness-router";
import { Type } from "@sinclair/typebox";

export class AssistantToolError extends Error {
  readonly code: string;
  readonly statusCode: number;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = "AssistantToolError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface ExecuteAssistantToolInput {
  route: AssistantResolvedRoute;
  tool: string;
  args?: Record<string, unknown>;
  tenantsRoot: string;
}

export interface AssistantToolAttachment {
  mimeType: string;
  data: string;
}

export interface AssistantToolExecutionResult {
  ok: true;
  tool: HarnessToolId;
  result: Record<string, unknown>;
  attachments?: AssistantToolAttachment[];
}

const VISUAL_ANALYSIS_MAX_BYTES = 6 * 1024 * 1024;
const VISUAL_ANALYSIS_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

function resolveTenantFile(tenantDir: string, relPath: string): string {
  const realRoot = fs.existsSync(tenantDir) ? fs.realpathSync(tenantDir) : path.resolve(tenantDir);
  const candidate = path.resolve(realRoot, relPath);
  if (candidate !== realRoot && !candidate.startsWith(realRoot + path.sep)) {
    throw new AssistantToolError("ASSET_FILE_OUT_OF_SCOPE", "資產檔案路徑超出 tenant", 403);
  }
  if (!fs.existsSync(candidate)) {
    throw new AssistantToolError("ASSET_FILE_MISSING", "找不到資產檔案", 404);
  }
  const realFile = fs.realpathSync(candidate);
  if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) {
    throw new AssistantToolError("ASSET_FILE_OUT_OF_SCOPE", "資產檔案路徑超出 tenant", 403);
  }
  return realFile;
}

function summarizeAsset(
  asset: AssetRecord,
  version?: ReturnType<CatalogDb["getCurrentAssetVersion"]>,
): Record<string, unknown> {
  return {
    asset_id: String(asset.id),
    tenant_id: asset.tenant_id,
    brand_id: asset.brand_id,
    campaign_id: asset.campaign_id ?? null,
    brief_id: asset.brief_id ?? null,
    media_type: asset.media_type,
    asset_type: asset.asset_type ?? null,
    aspect_ratio: asset.aspect_ratio ?? null,
    width: asset.width ?? null,
    height: asset.height ?? null,
    duration_sec: asset.duration_sec ?? null,
    status: asset.status,
    commercial_cleared: Boolean(asset.commercial_cleared),
    vlm_tags: asset.vlm_tags,
    sha256: version?.sha256 ?? asset.sha256,
    ...(version
      ? {
          version_id: version.version_id,
          version_number: version.version_number,
          version_status: version.status,
          parent_version_id: version.parent_version_id,
        }
      : {}),
    lineage_keys: Object.keys(asset.lineage ?? {}),
    created_at: asset.created_at,
  };
}

function requireAssetId(value: unknown, label = "asset_id"): string {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && value.trim()) return value.trim();
  throw new AssistantToolError("INVALID_TOOL_ARGS", `${label} 必填`);
}

function openTenantCatalog(tenantsRoot: string, tenantId: string): CatalogDb {
  if (!tenantId) {
    throw new AssistantToolError("TOOL_CONTEXT_MISSING", "route 缺少 tenant scope", 409);
  }
  return CatalogDb.open(path.join(tenantsRoot, tenantId));
}

function loadVisibleAsset(db: CatalogDb, tenantId: string, assetId: string): AssetRecord {
  const numeric = Number(assetId);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw new AssistantToolError("ASSET_NOT_FOUND", `找不到資產：${assetId}`, 404);
  }
  const asset = db.getAssetById(numeric);
  if (!asset || asset.tenant_id !== tenantId) {
    throw new AssistantToolError("ASSET_NOT_FOUND", `找不到或無權限的資產：${assetId}`, 404);
  }
  return asset;
}

export async function executeAssistantTool(
  input: ExecuteAssistantToolInput,
): Promise<AssistantToolExecutionResult> {
  const { route, tenantsRoot } = input;
  const tool = input.tool as HarnessToolId;
  if (!(HARNESS_TOOL_IDS as readonly string[]).includes(tool)) {
    throw new AssistantToolError("INVALID_TOOL", `未知 tool：${input.tool}`);
  }
  if (!route.tools.includes(tool)) {
    throw new AssistantToolError(
      "TOOL_NOT_ALLOWED",
      `tool ${tool} 不在此 Harness route 的允許清單`,
      403,
    );
  }
  const args = input.args ?? {};
  const assertArgs = (allowed: string[]) => {
    const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
    if (unknown.length > 0) {
      throw new AssistantToolError("INVALID_TOOL_ARGS", `未知 tool 參數：${unknown.join(", ")}`);
    }
  };
  const tenantId = route.source_scope?.tenantId ?? "";
  if (tool === "read_campaign_context") {
    assertArgs(["path"]);
    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    if (!rawPath || rawPath.length > 300) {
      throw new AssistantToolError("INVALID_TOOL_ARGS", "path 必填且長度需在 300 內");
    }
    const brandId = route.source_scope?.brandId ?? "";
    const campaignId = route.source_scope?.campaignId ?? "";
    const safeSegment = (value: string) =>
      Boolean(value) && /^[A-Za-z0-9._-]+$/.test(value) && value !== "." && value !== "..";
    if (!tenantId || !safeSegment(brandId) || !safeSegment(campaignId)) {
      throw new AssistantToolError(
        "CAMPAIGN_SCOPE_REQUIRED",
        "讀取專案內容需要已解析的 tenant／brand／campaign scope",
        409,
      );
    }
    const normalized = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (
      normalized.includes("..") ||
      !/^(artifacts|drafts)\/[A-Za-z0-9._/-]+$/.test(normalized) ||
      normalized.split("/").some((part) => !part || part === "." || part === "..")
    ) {
      throw new AssistantToolError(
        "PATH_NOT_ALLOWED",
        "只能讀取此專案的 artifacts/ 或 drafts/ 檔案",
        403,
      );
    }
    if (!/\.(json|md|txt)$/i.test(normalized)) {
      throw new AssistantToolError("PATH_NOT_ALLOWED", "只允許讀取 .json／.md／.txt 專案內容", 403);
    }
    const tenantDir = path.join(tenantsRoot, tenantId);
    const rel = path.join("campaigns", brandId, campaignId, normalized);
    const abs = resolveTenantFile(tenantDir, rel);
    const stat = fs.statSync(abs);
    if (!stat.isFile()) {
      throw new AssistantToolError("CAMPAIGN_FILE_NOT_FOUND", "找不到專案內容檔案", 404);
    }
    if (stat.size > 2 * 1024 * 1024) {
      throw new AssistantToolError("CAMPAIGN_FILE_TOO_LARGE", "專案內容檔案過大，拒絕讀取", 413);
    }
    const raw = fs.readFileSync(abs, "utf8");
    const limit = 12000;
    const content = raw.length > limit ? raw.slice(0, limit) : raw;
    let parsedJson: unknown = undefined;
    if (normalized.endsWith(".json") && raw.length <= limit) {
      try {
        parsedJson = JSON.parse(raw);
      } catch {
        parsedJson = undefined;
      }
    }
    return {
      ok: true,
      tool,
      result: {
        path: normalized,
        bytes: stat.size,
        truncated: raw.length > limit,
        ...(parsedJson !== undefined ? { json: parsedJson } : {}),
        content,
      },
    };
  }
  if (tool === "inspect_asset") {
    assertArgs(["asset_id", "assetId"]);
    const assetId = requireAssetId(args.asset_id ?? args.assetId ?? route.source_scope?.assetId);
    if (route.source_scope?.assetId && route.source_scope.assetId !== assetId) {
      throw new AssistantToolError(
        "ASSET_NOT_IN_SCOPE",
        "inspect_asset 只能讀取目前 scope 解析的 asset；其他資產請先重新選取 scope",
        403,
      );
    }
    const db = openTenantCatalog(tenantsRoot, tenantId);
    try {
      const asset = loadVisibleAsset(db, tenantId, assetId);
      return { ok: true, tool, result: summarizeAsset(asset, db.getCurrentAssetVersion(asset.id) ?? undefined) };
    } finally {
      db.close();
    }
  }
  if (tool === "compare_asset") {
    assertArgs(["asset_ids", "assetIds"]);
    const rawIds = Array.isArray(args.asset_ids)
      ? args.asset_ids
      : Array.isArray(args.assetIds)
        ? args.assetIds
        : [];
    const assetIds = [...new Set(rawIds.map((item) => requireAssetId(item)))];
    if (assetIds.length < 1 || assetIds.length > 5) {
      throw new AssistantToolError("INVALID_TOOL_ARGS", "compare_asset 需要 1–5 個 asset id");
    }
    const db = openTenantCatalog(tenantsRoot, tenantId);
    try {
      const summaries = assetIds.map((id) => {
        const asset = loadVisibleAsset(db, tenantId, id);
        return summarizeAsset(asset, db.getCurrentAssetVersion(asset.id) ?? undefined);
      });
      return {
        ok: true,
        tool,
        result: {
          count: summaries.length,
          assets: summaries,
        },
      };
    } finally {
      db.close();
    }
  }
  if (tool === "analyze_visual") {
    assertArgs(["asset_id", "assetId", "question"]);
    const assetId = requireAssetId(args.asset_id ?? args.assetId ?? route.source_scope?.assetId);
    if (route.source_scope?.assetId && route.source_scope.assetId !== assetId) {
      throw new AssistantToolError(
        "ASSET_NOT_IN_SCOPE",
        "analyze_visual 只能讀取目前 scope 解析的 asset；其他資產請先重新選取 scope",
        403,
      );
    }
    const rawQuestion = args.question;
    if (rawQuestion !== undefined && typeof rawQuestion !== "string") {
      throw new AssistantToolError("INVALID_TOOL_ARGS", "question 必須是字串");
    }
    const question =
      typeof rawQuestion === "string" ? rawQuestion.trim().slice(0, 1000) : undefined;
    const tenantDir = path.join(tenantsRoot, tenantId);
    const db = openTenantCatalog(tenantsRoot, tenantId);
    try {
      const asset = loadVisibleAsset(db, tenantId, assetId);
      const version = db.getCurrentAssetVersion(asset.id);
      if (!version) {
        throw new AssistantToolError("ASSET_VERSION_NOT_FOUND", "資產沒有可分析的版本", 404);
      }
      if (!VISUAL_ANALYSIS_MIME_TYPES.has(version.media_type)) {
        throw new AssistantToolError(
          "UNSUPPORTED_MEDIA_TYPE",
          `analyze_visual 只支援圖片，收到 ${version.media_type}`,
          415,
        );
      }
      const filePath = resolveTenantFile(tenantDir, version.file_path);
      const stat = fs.statSync(filePath);
      if (stat.size > VISUAL_ANALYSIS_MAX_BYTES) {
        throw new AssistantToolError(
          "ASSET_FILE_TOO_LARGE",
          `圖片超過 analyze_visual 上限（${VISUAL_ANALYSIS_MAX_BYTES} bytes）`,
          413,
        );
      }
      const bytes = fs.readFileSync(filePath);
      const actualSha = crypto.createHash("sha256").update(bytes).digest("hex");
      if (version.sha256 && actualSha !== version.sha256) {
        throw new AssistantToolError(
          "ASSET_HASH_MISMATCH",
          "目前版本檔案 hash 與版本紀錄不一致，拒絕送出視覺分析",
          409,
        );
      }
      return {
        ok: true,
        tool,
        result: {
          asset_id: String(asset.id),
          version_id: version.version_id,
          version_number: version.version_number,
          sha256: actualSha,
          media_type: version.media_type,
          width: version.width,
          height: version.height,
          bytes: bytes.length,
          ...(question ? { question } : {}),
        },
        attachments: [
          {
            mimeType: version.media_type,
            data: bytes.toString("base64"),
          },
        ],
      };
    } finally {
      db.close();
    }
  }
  throw new AssistantToolError("ASSISTANT_TOOL_NOT_IMPLEMENTED", `tool ${tool} 尚未實作`, 501);
}


/** 只把 route.tools 變成 provider tool definitions；真正執行仍由 executeAssistantTool 重新檢查 route。 */
export function assistantProviderTools(toolIds: HarnessToolId[]) {
  const defs = [];
  if (toolIds.includes("inspect_asset")) {
    defs.push({
      name: "inspect_asset",
      description: "讀取目前 tenant 內指定資產的 metadata 與 current version；不得指定檔案路徑或 URL。",
      parameters: Type.Object({
        asset_id: Type.Optional(Type.String({ description: "Asset id；省略時使用目前 scope 的 asset" })),
      }),
    });
  }
  if (toolIds.includes("compare_asset")) {
    defs.push({
      name: "compare_asset",
      description: "比較 1–5 個目前 tenant 可見資產的 metadata／版本資訊。",
      parameters: Type.Object({
        asset_ids: Type.Array(Type.String(), { minItems: 1, maxItems: 5 }),
      }),
    });
  }
  if (toolIds.includes("analyze_visual")) {
    defs.push({
      name: "analyze_visual",
      description: "視覺分析目前 scope 的資產；server 會把目前版本的圖片附件交給具 vision 能力的模型。",
      parameters: Type.Object({
        asset_id: Type.Optional(Type.String()),
        question: Type.Optional(Type.String()),
      }),
    });
  }
  return defs;
}
