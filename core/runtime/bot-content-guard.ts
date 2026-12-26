/**
 * Bot tool/result 內容安全守衛（proposal §6.2 / P1-7）。
 *
 * 拒絕：

 * - 敏感欄位名稱（file_path/path/api_key/token/password/cookie/authorization/credential/...）
 * - 絕對路徑、Windows 絕對路徑、UNC 路徑、`..` 路徑穿越、file:// / data: URI
 * - base64 長字串、secret 值樣式（Bearer/Basic/private key/常見 token 前綴）
 * - 過深（>6）或過大（>500 nodes / >16k JSON chars）
 *
 * 合法 typed asset ref（kind/asset_id/version_id/sha256）可通過。
 */
export const BOT_CONTENT_GUARD_ERROR = "UNSAFE_TOOL_CONTENT" as const;

export class BotContentGuardError extends Error {
  readonly code = BOT_CONTENT_GUARD_ERROR;
  constructor(message: string) {
    super(message);
    this.name = "BotContentGuardError";
  }
}

const MAX_DEPTH = 6;
const MAX_NODES = 500;
const MAX_JSON_CHARS = 16_000;
const MAX_STRING_CHARS = 8_000;

const BLOCKED_KEY_EXACT = new Set([
  "filepath",
  "path",
  "file",
  "filename",
  "absolutepath",
  "abspath",
  "realfilepath",
  "localpath",
  "secret",
  "secrets",
  "apikey",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "authtoken",
  "password",
  "passwd",
  "pwd",
  "cookie",
  "setcookie",
  "authorization",
  "auth",
  "credential",
  "credentials",
  "privatekey",
  "clientsecret",
  "sessionkey",
  "sessiontoken",
  "bearer",
]);

const BLOCKED_KEY_SUFFIXES = [
  "path",
  "token",
  "secret",
  "password",
  "passwd",
  "apikey",
  "cookie",
  "authorization",
  "privatekey",
  "credential",
  "credentials",
];

function normalizeKey(key: string): string {
  return key.replace(/[\s_-]/g, "").toLowerCase();
}

function isBlockedKey(key: string): boolean {
  const norm = normalizeKey(key);
  if (BLOCKED_KEY_EXACT.has(norm)) return true;
  return BLOCKED_KEY_SUFFIXES.some((suffix) => norm.endsWith(suffix));
}

const ABSOLUTE_PATH_RE = /^(\/|[A-Za-z]:[\\/]|\\\\)/;
const SECRET_VALUE_RE =
  /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|authorization)\s*[:=]\s*\S+/i;
const TOKEN_PREFIX_RE =
  /^(?:Bearer\s+|Basic\s+|gh[pousr]_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{8,})/;
const PRIVATE_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const DATA_URI_RE = /^data:[^,]*,/i;
const FILE_URI_RE = /^file:\/\//i;
const BASE64_LONG_RE = /^[A-Za-z0-9+/]{32,}={0,2}$/;
const BASE64_PADDED_RE = /^[A-Za-z0-9+/]{16,}={1,2}$/;
const BASE64URL_LONG_RE = /^[A-Za-z0-9_-]{128,}$/;

function assertSafeString(value: string, where: string): void {
  if (value.length > MAX_STRING_CHARS) {
    throw new BotContentGuardError(`${where} 字串過長（>${MAX_STRING_CHARS}）`);
  }
  if (ABSOLUTE_PATH_RE.test(value)) {
    throw new BotContentGuardError(`${where} 不可含絕對路徑`);
  }
  if (value.includes("../") || value.includes("..\\")) {
    throw new BotContentGuardError(`${where} 不可含路徑穿越（..）`);
  }
  if (DATA_URI_RE.test(value) || FILE_URI_RE.test(value)) {
    throw new BotContentGuardError(`${where} 不可含 data:/file: URI`);
  }
  if (SECRET_VALUE_RE.test(value) || TOKEN_PREFIX_RE.test(value) || PRIVATE_KEY_RE.test(value)) {
    throw new BotContentGuardError(`${where} 疑似含憑證／secret 值樣式`);
  }
  const pureHexDigest = /^[0-9a-fA-F]{32,}$/.test(value);
  if (
    !pureHexDigest &&
    (BASE64_LONG_RE.test(value) || BASE64_PADDED_RE.test(value) || BASE64URL_LONG_RE.test(value))
  ) {
    throw new BotContentGuardError(`${where} 疑似含 base64 內容`);
  }
}

function walkContent(value: unknown, where: string, depth: number, counter: { nodes: number }): void {
  if (depth > MAX_DEPTH) {
    throw new BotContentGuardError(`${where} 巢狀深度超過 ${MAX_DEPTH}`);
  }
  counter.nodes += 1;
  if (counter.nodes > MAX_NODES) {
    throw new BotContentGuardError(`${where} 節點數超過 ${MAX_NODES}`);
  }
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    assertSafeString(value, where);
    return;
  }
  if (typeof value === "number" || typeof value === "boolean") return;
  if (Array.isArray(value)) {
    if (value.length > 100) throw new BotContentGuardError(`${where} 陣列長度超過 100`);
    value.forEach((item, index) => walkContent(item, `${where}[${index}]`, depth + 1, counter));
    return;
  }
  if (typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (isBlockedKey(key)) {
        throw new BotContentGuardError(`${where}.${key} 是禁止欄位（${BOT_CONTENT_GUARD_ERROR}）`);
      }
      walkContent(child, `${where}.${key}`, depth + 1, counter);
    }
    return;
  }
  throw new BotContentGuardError(`${where} 不支援的內容型別`);
}

/** 驗證工具訊息文字與 JSON；失敗丟 BotContentGuardError（不 mutate 原物件）。 */
export function assertSafeBotToolContent(
  contentText: string | null | undefined,
  contentJson: unknown,
): void {
  const counter = { nodes: 0 };
  if (typeof contentText === "string" && contentText.length > 0) {
    assertSafeString(contentText, "tool.content_text");
  }
  if (contentJson !== undefined && contentJson !== null) {
    walkContent(contentJson, "tool.content_json", 0, counter);
    let serialized = "";
    try {
      serialized = JSON.stringify(contentJson);
    } catch {
      throw new BotContentGuardError("tool.content_json 無法序列化");
    }
    if (serialized.length > MAX_JSON_CHARS) {
      throw new BotContentGuardError(`tool.content_json 過大（>${MAX_JSON_CHARS} chars）`);
    }
  }
}
