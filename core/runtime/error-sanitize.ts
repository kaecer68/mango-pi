function redactPathToken(match: string): string {
  const segments = match.split(/[\\/]+/).filter(Boolean);
  const tail = segments.slice(-2).join("/");
  return tail ? `（本機路徑已隱藏：${tail}）` : "（本機路徑已隱藏）";
}

/** 對外錯誤訊息一律去除伺服器本機絕對路徑與 API 金鑰片段，避免洩漏部署位置或憑證。 */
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
    .replace(/sk-[A-Za-z0-9*_.-]{6,}/g, "[REDACTED_API_KEY]")
    .replace(/Bearer\s+[A-Za-z0-9*_.-]{6,}/gi, "Bearer [REDACTED_API_KEY]")
    .replace(/((?:api[_-]?key|token)\s*[:=]\s*)["']?[A-Za-z0-9*_.-]{6,}["']?/gi, "$1[REDACTED_API_KEY]")
    .replace(/(?<![\w:/])\/(?:Users|home|var|tmp|private|opt|etc|Volumes|root|usr|Library|Applications|mnt|srv)\/[^\s"'`，。；：,;)]+/g, (m) => redactPathToken(m))
    .replace(/[A-Za-z]:\\[^\s"'`，。；：,;)]+/g, (m) => redactPathToken(m.replace(/\\/g, "/")));
  sanitized = sanitized.replace(/\u0000URL(\d+)\u0000/g, (_m, i) => urls[Number(i)] ?? "");
  return sanitized;
}
