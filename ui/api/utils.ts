import fs from "node:fs";
import path from "node:path";
import type { Context } from "hono";
import { assertExpectedSha256, sha256Text } from "../../core/runtime/yaml-guard";

export interface ApiHttpError extends Error {
  statusCode: number;
  code?: string;
  detail?: unknown;
}

function redactPathToken(match: string): string {
  const segments = match.split(/[\\/]+/).filter(Boolean);
  const tail = segments.slice(-2).join("/");
  return tail ? `（本機路徑已隱藏：${tail}）` : "（本機路徑已隱藏）";
}

/** 對外錯誤訊息一律去除伺服器本機絕對路徑，避免洩漏部署位置。 */
export function sanitizeErrorMessage(message: string): string {
  if (!message) return message;
  let sanitized = String(message);
  // 先保護 URL，避免把 https://host/path 誤判成本機路徑。
  const urls: string[] = [];
  sanitized = sanitized.replace(/https?:\/\/[^\s"'`，。；：,;)]+/g, (m) => {
    urls.push(m);
    return `\u0000URL${urls.length - 1}\u0000`;
  });
  sanitized = sanitized
    .replace(/(?<![\w:/])\/[^\s"'`，。；：,;)]+/g, (m) => redactPathToken(m))
    .replace(/[A-Za-z]:\\[^\s"'`，。；：,;)]+/g, (m) => redactPathToken(m.replace(/\\/g, "/")));
  sanitized = sanitized.replace(/\u0000URL(\d+)\u0000/g, (_m, i) => urls[Number(i)] ?? "");
  return sanitized;
}

export function apiError(
  statusCode: number,
  message: string,
  code?: string,
  detail?: unknown,
): ApiHttpError {
  const error = new Error(sanitizeErrorMessage(message)) as ApiHttpError;
  error.statusCode = statusCode;
  error.code = code;
  error.detail = detail;
  return error;
}

const SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function assertSafeSlug(value: string | undefined, label: string): string {
  if (!value || !SLUG_RE.test(value) || value.includes("..")) {
    throw apiError(400, `${label} 不合法：${String(value ?? "")}`, "INVALID_PARAM");
  }
  return value;
}

export function requireParam(c: Context, name: string, label: string): string {
  const raw = c.req.param(name);
  if (raw === undefined) throw apiError(400, `缺少 ${label}`, "INVALID_PARAM");
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw apiError(400, `${label} URL 編碼不合法`, "INVALID_PARAM");
  }
  if (/%2e|%2f|%5c/i.test(raw)) {
    throw apiError(403, "路徑穿越被拒絕", "PATH_TRAVERSAL");
  }
  return assertSafeSlug(decoded, label);
}

export function requireRoleRef(c: Context): string {
  const raw = c.req.query("ref") ?? "";
  if (!raw) throw apiError(400, "缺少 ref 參數", "INVALID_PARAM");
  return validateRoleRef(raw, "ref");
}

/** 驗證角色 ref / roleId（允許 reviewers/foo 這種路徑，但禁止穿越）。 */
export function validateRoleRef(raw: string, label = "roleId"): string {
  if (!raw) throw apiError(400, `${label} 不可為空`, "INVALID_PARAM");
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw apiError(400, `${label} URL 編碼不合法`, "INVALID_PARAM");
  }
  if (decoded.includes("\u0000") || decoded.startsWith("/") || /^[A-Za-z]:/.test(decoded)) {
    throw apiError(403, "路徑穿越被拒絕", "PATH_TRAVERSAL");
  }
  const normalized = decoded.replace(/\\/g, "/");
  if (normalized.split("/").some((segment) => segment === ".." || segment === ".")) {
    throw apiError(403, "路徑穿越被拒絕", "PATH_TRAVERSAL");
  }
  const segments = normalized.split("/");
  if (segments.length === 0 || segments.length > 4 || segments.some((segment) => !segment || !SLUG_RE.test(segment))) {
    throw apiError(400, `${label} 不合法：${decoded}`, "INVALID_PARAM");
  }
  return segments.join("/");
}

export function optionalTenantQuery(c: Context): string | undefined {
  const raw = c.req.query("tenant");
  if (raw === undefined || raw === "") return undefined;
  return assertSafeSlug(raw, "tenant");
}

export async function readJsonBody(c: Context): Promise<Record<string, unknown>> {
  const contentType = c.req.header("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    const text = await c.req.text();
    if (!text.trim()) return {};
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw apiError(400, "請求 body 必須為 JSON 物件", "INVALID_BODY");
      }
      return parsed as Record<string, unknown>;
    } catch (error) {
      if ((error as ApiHttpError).statusCode) throw error;
      throw apiError(400, "JSON body 解析失敗", "INVALID_BODY");
    }
  }
  const parsed = (await c.req.json()) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw apiError(400, "請求 body 必須為 JSON 物件", "INVALID_BODY");
  }
  return parsed as Record<string, unknown>;
}

export function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw apiError(400, `${label} 必須為非空字串`, "INVALID_BODY");
  }
  return value;
}

export function pickString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function optionalStringArray(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw apiError(400, `${label} 必須為字串陣列`, "INVALID_BODY");
  }
  return (value as string[]).map((item) => item.trim()).filter(Boolean);
}

export function readExpectedSha256(c: Context, body: Record<string, unknown>): string | undefined {
  const rawBody = pickString(body.expected_sha256, body.expectedSha256);
  const header = c.req.header("if-match");
  let value = rawBody ?? header;
  if (!value) return undefined;
  value = value.trim();
  if (value.startsWith("W/")) value = value.slice(2).trim();
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  if (value.startsWith("sha256:")) value = value.slice(7);
  value = value.trim();
  return value.length > 0 ? value : undefined;
}

export function assertFileSha(
  rawContent: string,
  expectedSha256: string | undefined,
  label: string,
): string {
  const actual = sha256Text(rawContent);
  if (expectedSha256 !== undefined && expectedSha256 !== actual) {
    // 透過 yaml-guard 的 assertExpectedSha256 統一回 ConflictError(409)
    assertExpectedSha256(rawContent, expectedSha256, label);
  }
  return actual;
}

export function writeTextAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

export function writeJsonAtomic(filePath: string, value: unknown): void {
  writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export function requireTenantDir(deps: { tenantsRoot: string }, tenant: string): string {
  const dir = path.join(deps.tenantsRoot, tenant);
  if (!fs.existsSync(path.join(dir, "tenant.yaml"))) {
    throw apiError(404, `找不到租戶：${tenant}`, "NOT_FOUND");
  }
  return dir;
}

export function requireBrandDir(
  deps: { tenantsRoot: string },
  tenant: string,
  brandId: string,
): string {
  requireTenantDir(deps, tenant);
  const dir = path.join(deps.tenantsRoot, tenant, "brands", brandId);
  if (!fs.existsSync(path.join(dir, "brand.yaml"))) {
    throw apiError(404, `找不到品牌：${tenant}/${brandId}`, "NOT_FOUND");
  }
  return dir;
}

/** 確保相對路徑不逃出 root，並拒絕對稱連結越界（若已存在）。 */
export function resolveInside(rootDir: string, relPath: string, label = "path"): string {
  if (!relPath || relPath.includes("\u0000") || path.isAbsolute(relPath)) {
    throw apiError(400, `${label} 不合法`, "PATH_TRAVERSAL");
  }
  const parts = relPath.replace(/\\/g, "/").split("/");
  if (parts.some((part) => part === "..")) {
    throw apiError(400, `${label} 不合法`, "PATH_TRAVERSAL");
  }
  const rootAbs = path.resolve(rootDir);
  const abs = path.resolve(rootAbs, relPath);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) {
    throw apiError(400, `${label} 不合法`, "PATH_TRAVERSAL");
  }
  if (fs.existsSync(abs)) {
    const realRoot = fs.realpathSync(rootAbs);
    const realAbs = fs.realpathSync(abs);
    if (realAbs !== realRoot && !realAbs.startsWith(realRoot + path.sep)) {
      throw apiError(403, `${label} 跨越目錄邊界`, "PATH_TRAVERSAL");
    }
  }
  return abs;
}
