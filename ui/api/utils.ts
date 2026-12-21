import type { Context } from "hono";

export interface ApiHttpError extends Error {
  statusCode: number;
  code?: string;
  detail?: unknown;
}

export function apiError(
  statusCode: number,
  message: string,
  code?: string,
  detail?: unknown,
): ApiHttpError {
  const error = new Error(message) as ApiHttpError;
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
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw apiError(400, "ref 編碼不合法", "INVALID_PARAM");
  }
  if (decoded.includes("\u0000") || decoded.startsWith("/") || /^[A-Za-z]:/.test(decoded)) {
    throw apiError(403, "路徑穿越被拒絕", "PATH_TRAVERSAL");
  }
  const normalized = decoded.replace(/\\/g, "/");
  if (normalized.split("/").some((segment) => segment === "..")) {
    throw apiError(403, "路徑穿越被拒絕", "PATH_TRAVERSAL");
  }
  const segments = normalized.split("/");
  if (
    segments.length === 0 ||
    segments.length > 4 ||
    segments.some(
      (segment) => !segment || segment === "." || segment === ".." || !SLUG_RE.test(segment),
    )
  ) {
    throw apiError(400, `ref 不合法：${decoded}`, "INVALID_PARAM");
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
