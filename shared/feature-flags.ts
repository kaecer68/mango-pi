/**
 * Feature flags（proposal §12.2 / §12.6）。
 *
 * `MANGO_BOT_ROUTER`：Phase 2A bot-aware Router / responder read path。
 * - 預設關閉（false）：舊 /api/harness/v2/*、responder、route 行為與舊 DTO 完全保持。
 * - 設定 `MANGO_BOT_ROUTER=1`（或 server/deps 明確注入 botRouterEnabled=true）才啟用。
 * - 僅供 cutover 前回滾使用；cutover 後不得用 flag 讀回舊 assistant_model（Phase 2C）。
 */
export const BOT_ROUTER_ENV_FLAG = "MANGO_BOT_ROUTER" as const;

export interface BotRouterFlagDeps {
  /** server/deps 明確注入（測試用）；未設定時讀環境變數。 */
  botRouterEnabled?: boolean;
}

export interface BotRouterFlagEnvSource {
  [key: string]: unknown;
}

export function isBotRouterEnvEnabled(env: BotRouterFlagEnvSource = process.env): boolean {
  return env[BOT_ROUTER_ENV_FLAG] === "1";
}

export function isBotRouterEnabled(
  deps: BotRouterFlagDeps,
  env: BotRouterFlagEnvSource = process.env,
): boolean {
  if (typeof deps.botRouterEnabled === "boolean") return deps.botRouterEnabled;
  return isBotRouterEnvEnabled(env);
}
