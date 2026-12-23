import fs from "node:fs";
import path from "node:path";

/** 解析 .env 內容，僅回傳 KEY -> VALUE（忽略空白、# 註解、支援 export 前綴與成對引號）。 */
export function parseEnvContent(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIndex = withoutExport.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = withoutExport.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = withoutExport.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

/** 若 KIMI_API_KEY 未設定而 KIMI_CODE_API_KEY 已設定，安全映射至 KIMI_API_KEY（不覆寫既有值）。 */
export function mapKimiCodeApiKey(
  targetEnv: Record<string, string | undefined> = process.env,
): boolean {
  if (
    targetEnv.KIMI_API_KEY === undefined &&
    typeof targetEnv.KIMI_CODE_API_KEY === "string" &&
    targetEnv.KIMI_CODE_API_KEY.trim().length > 0
  ) {
    targetEnv.KIMI_API_KEY = targetEnv.KIMI_CODE_API_KEY;
    return true;
  }
  return false;
}

/** 依序載入候選 .env 檔，僅在 targetEnv[key] === undefined 時寫入（不覆蓋已 export 的環境變數）。 */
export function loadLocalEnv(
  candidateFiles: string[],
  targetEnv: Record<string, string | undefined> = process.env,
): string[] {
  const loaded: string[] = [];
  for (const file of candidateFiles) {
    const resolved = path.resolve(file);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) continue;
    const parsed = parseEnvContent(fs.readFileSync(resolved, "utf8"));
    for (const [key, value] of Object.entries(parsed)) {
      if (targetEnv[key] === undefined) {
        targetEnv[key] = value;
      }
    }
    loaded.push(resolved);
  }
  mapKimiCodeApiKey(targetEnv);
  return loaded;
}
