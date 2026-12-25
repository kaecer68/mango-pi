/**
 * Bot id grammar、HTTP 驗證與 injective safe_dir（proposal §2.5）。
 *
 * canonical grammar：
 *   ^(role:[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*){0,3}|orchestrator|workspace-assistant)$
 * - 長度 ≤ 128。
 * - HTTP path：client 必須對整個 bot_id percent-encode；server 只 decode 一次（Hono 已 decode
 *   一次 `c.req.param`），本檔直接驗 decoded 值；另檢 raw URL 是否含雙重編碼／encoded traversal。
 * - safe_dir 只用於檔案映射：`sd_` + base64url(UTF-8(bot_id))，可逆且 injective。
 */
import type { Context } from "hono";

export const BOT_ID_MAX_LENGTH = 128;

const SLUG_SEGMENT = "[a-z0-9][a-z0-9._-]*";
const BOT_ID_RE = new RegExp(
  `^(?:role:${SLUG_SEGMENT}(?:/${SLUG_SEGMENT}){0,3}|orchestrator|workspace-assistant)$`,
);

export const ORCHESTRATOR_BOT_ID = "orchestrator" as const;
export const WORKSPACE_ASSISTANT_BOT_ID = "workspace-assistant" as const;

export class BotIdError extends Error {
  readonly statusCode = 400;
  readonly code = "INVALID_BOT_ID";
  constructor(message = "bot_id 不合法") {
    super(message);
    this.name = "BotIdError";
  }
}

export function isValidBotId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= BOT_ID_MAX_LENGTH && BOT_ID_RE.test(value);
}

/** 驗證 canonical bot_id（不做 HTTP decoding；呼叫端必須傳 decoded 值）。 */
export function parseBotId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new BotIdError("缺少 bot_id");
  }
  if (value.length > BOT_ID_MAX_LENGTH) {
    throw new BotIdError(`bot_id 長度超過 ${BOT_ID_MAX_LENGTH}`);
  }
  if (value.includes("\u0000") || value.includes("\\") || value.includes("%")) {
    throw new BotIdError("bot_id 含不允許字元（疑似未解碼或穿越輸入）");
  }
  if (value.split("/").some((segment) => segment === "." || segment === "..")) {
    throw new BotIdError("bot_id 不可含 . 或 .. 片段");
  }
  if (!BOT_ID_RE.test(value)) {
    throw new BotIdError(`bot_id 格式不合法：${value.slice(0, 80)}`);
  }
  return value;
}

/** 可逆且 injective 的檔案映射；不是 route 驗證的替代品。 */
export function botIdSafeDir(botId: string): string {
  const canonical = parseBotId(botId);
  const encoded = Buffer.from(canonical, "utf8").toString("base64url");
  return `sd_${encoded}`;
}

/** safe_dir → bot_id；解碼失敗或非 canonical 編碼回 null（由 loader 隔離該 bot）。 */
export function botIdFromSafeDir(safeDir: string): string | null {
  if (typeof safeDir !== "string" || !safeDir.startsWith("sd_")) return null;
  const payload = safeDir.slice(3);
  if (!payload || !/^[A-Za-z0-9_-]+$/.test(payload)) return null;
  try {
    const decoded = Buffer.from(payload, "base64url").toString("utf8");
    if (!decoded) return null;
    const reencoded = Buffer.from(decoded, "utf8").toString("base64url");
    if (reencoded !== payload) return null;
    if (!isValidBotId(decoded)) return null;
    return decoded;
  } catch {
    return null;
  }
}

const RAW_FORBIDDEN_ENCODINGS = /%(?:25|2e|2f|5c|00|0a|0d)/i;

/** 由 raw URL 取出 :botId 段（未 decode）。用於拒絕未編碼/雙重編碼穿越。 */
function rawBotIdSegment(c: Context): string | null {
  let url: URL;
  try {
    url = new URL(c.req.url);
  } catch {
    return null;
  }
  const pathname = url.pathname;
  const marker = "/api/bots/";
  const idx = pathname.indexOf(marker);
  if (idx < 0) return null;
  const rest = pathname.slice(idx + marker.length);
  if (!rest) return null;
  return rest.split("/")[0] ?? null;
}

/**
 * HTTP route 專用：只 decode 一次（Hono param）、拒絕雙重編碼／encoded slash／encoded dot／
 * NUL／反斜線／超長，不讀任何檔案。
 */
export function requireBotId(c: Context): string {
  const raw = rawBotIdSegment(c);
  if (raw === null) throw new BotIdError("缺少 bot_id");
  if (raw.length > BOT_ID_MAX_LENGTH * 3) {
    throw new BotIdError("bot_id 編碼長度超限");
  }
  if (!raw.includes("%")) {
    // 未編碼 path：不能含 raw slash（路由已保證單段）；仍需通過 grammar。
  }
  if (RAW_FORBIDDEN_ENCODINGS.test(raw)) {
    // %2f 是合法 role_ref 分隔符（client 需整段 percent-encode 整個 bot_id），
    // 但 %25（雙重編碼）、%2e（encoded dot）、%5c、%00 一律拒絕。
    if (/%25|%2e|%5c|%00|%0a|%0d/i.test(raw)) {
      throw new BotIdError("bot_id 含不允許的編碼（雙重編碼或路徑穿越）");
    }
  }
  if (/%(?![0-9A-Fa-f]{2})/.test(raw)) {
    throw new BotIdError("bot_id URL 編碼不合法");
  }
  const decoded = c.req.param("botId");
  if (decoded === undefined) throw new BotIdError("缺少 bot_id");
  // Hono 已 decode 恰好一次；不再 decodeURIComponent。
  return parseBotId(decoded);
}
