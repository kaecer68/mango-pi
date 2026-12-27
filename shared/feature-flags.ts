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

/**
 * Phase 3 A2A／Orchestrator（獨立 flag；預設關閉）。
 * - 關閉時不註冊任何 A2A 路由、不建立 a2a_tasks，維持既有 /api/harness/v2/* 與 bot API。
 * - 設定 `MANGO_A2A=1`（或 server/deps 明確注入 a2aEnabled=true）才啟用。
 */
export const A2A_ENV_FLAG = "MANGO_A2A" as const;

export interface A2AFlagDeps {
  a2aEnabled?: boolean;
}

export interface A2AFlagEnvSource {
  [key: string]: unknown;
}

export function isA2AEnvEnabled(env: A2AFlagEnvSource = process.env): boolean {
  return env[A2A_ENV_FLAG] === "1";
}

export function isA2AEnabled(
  deps: A2AFlagDeps,
  env: A2AFlagEnvSource = process.env,
): boolean {
  if (typeof deps.a2aEnabled === "boolean") return deps.a2aEnabled;
  return isA2AEnvEnabled(env);
}
