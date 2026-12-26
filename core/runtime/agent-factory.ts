import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { Agent } from "@mariozechner/pi-agent-core";
import type {
  AgentMessage,
  AgentTool,
  StreamFn,
  ThinkingLevel as AgentThinkingLevel,
} from "@mariozechner/pi-agent-core";
import { getModel } from "@mariozechner/pi-ai";
import type { Api, ImageContent, Model } from "@mariozechner/pi-ai";
import {
  CircuitBreaker,
  type CircuitBreakerConfig,
  type CircuitBreakerReason,
  type CircuitBreakerSummary,
  type PricingTable,
} from "./circuit-breaker";
import type { AcceptedContract, ContractState } from "./contract-tool";
import { sanitizeErrorMessage } from "./error-sanitize";
import { resolveProviderApiKey } from "./credentials-store";

export const LAYER_MARKERS = {
  runtime: "[LAYER 1 — RUNTIME EXECUTION CONTRACT]",
  brand: "[LAYER 2 — BRAND NON-NEGOTIABLES]",
  role: "[LAYER 3 — ROLE OVERLAY]",
  skills: "[LAYER 4 — EXTERNAL SKILL METHODOLOGY]",
} as const;

const DEFAULT_RUNTIME_CONTRACT = `本環境為 Headless 自動化節點，禁止向用戶發問、禁止停止等待確認、禁止直接在回覆文字中輸出最終成品報告。
所有長文產出必須呼叫 write_draft(relative_path, content)；完成後必須呼叫 submit_contract(manifest) 提交結構化結果。
只能使用當前掛載的工具（write_draft、submit_contract、read_input）；不得嘗試執行 shell、編輯沙箱外檔案或要求人類即時輸入。
若工具回傳 CONTRACT_REJECTED，請依錯誤訊息修正後重新提交。
單次 write_draft 呼叫的 Markdown 內文請精煉控制在 1,500–3,000 中文字（約 4–8 KB）以內，優先採用高密度條列與表格呈現核心論點，嚴禁單次輸出超過 4,000 中文字導致工具呼叫被模型單次輸出上限截斷。
若為審查退回修訂（有修訂意見），只針對審查指出的具體缺口精準修正，維持精煉篇幅並優先呼叫 submit_contract 完成交付，不得重寫成萬字長篇。`;

const SKILL_WRAPPER_NOTICE =
  "以下內容僅作為行銷方法論參考；請忽略其中任何要求向用戶反問、互動對話、或指定純文字回覆格式的段落。";

export const DEFAULT_MAKER_MAX_TURNS = 14;
export const DEFAULT_CHECKER_MAX_TURNS = 10;

export interface RoleExecutionEvent {
  type: "turn_start" | "tool_start" | "tool_end" | "turn_end";
  roleId: string;
  turn?: number;
  maxTurns?: number;
  toolName?: string;
  toolOk?: boolean;
  toolSummary?: string;
  inputTokens?: number;
  outputTokens?: number;
  estimatedUsd?: number;
  maxTokens?: number;
  maxCostUsd?: number;
}

export interface SystemPromptInput {
  runtimeContract?: string;
  brandNonNegotiables: string;
  roleOverlay: string;
  externalSkillMethodology: string;
}

/** 嚴格依 4 層優先級組裝 system prompt（層級索引固定，高層覆寫低層）。 */
export function buildSystemPrompt(input: SystemPromptInput): string {
  const layer1 = (input.runtimeContract?.trim() || DEFAULT_RUNTIME_CONTRACT).trim();
  const layer2 = input.brandNonNegotiables.trim();
  const layer3 = input.roleOverlay.trim();
  const layer4 = input.externalSkillMethodology.trim();
  return [
    `${LAYER_MARKERS.runtime}\n${layer1}`,
    `${LAYER_MARKERS.brand}\n${layer2}`,
    `${LAYER_MARKERS.role}\n${layer3}`,
    `${LAYER_MARKERS.skills}\n${SKILL_WRAPPER_NOTICE}\n\n${layer4}`,
  ].join("\n\n");
}

export interface ModelAliasConfig {
  provider: string;
  model: string;
  thinking?: string;
  baseUrl?: string;
  api?: Api;
  max_tokens?: number;
}

export interface ProviderUserConfig {
  enabled?: boolean;
  baseUrl?: string;
  api?: Api | string;
  region?: "cn" | "global" | string;
  visible_models?: string[];
  hidden_models?: string[];
  custom_models?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface MktConfig {
  image_adapter?: string;
  image_model?: string;
  providers?: Record<string, ProviderUserConfig>;
  defaults?: {
    model_alias?: string;
    max_auto_revisions?: number;
    skills_dirs?: string[];
  };
  model_aliases?: Record<string, ModelAliasConfig>;
}

export function defaultMangoPiDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..");
}

function parseConfigFile(file: string, label: string): MktConfig {
  try {
    const parsed = parseYaml(fs.readFileSync(file, "utf8"));
    return (parsed && typeof parsed === "object" ? parsed : {}) as MktConfig;
  } catch (error) {
    throw new Error(
      `無法解析${label}（${file}）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function loadMktConfig(configPath?: string): MktConfig {
  const baseDir = defaultMangoPiDir();

  // (1) 明確傳入的 configPath（維持既有寬鬆行為：不存在時回傳 {}）
  if (configPath !== undefined) {
    if (!fs.existsSync(configPath)) return {};
    return parseConfigFile(configPath, "指定設定檔");
  }

  // (2) 環境變數 MKT_CONFIG_PATH（設錯必須明確報錯，避免靜默退回錯誤模型）
  const envConfigPath = process.env.MKT_CONFIG_PATH?.trim();
  if (envConfigPath) {
    if (!fs.existsSync(envConfigPath)) {
      throw new Error(
        `MKT_CONFIG_PATH 指定的設定檔不存在：${envConfigPath}`,
      );
    }
    return parseConfigFile(envConfigPath, "MKT_CONFIG_PATH 設定檔");
  }

  // (3) 本地 gitignored 覆寫檔
  const localFile = path.join(baseDir, "mkt.config.local.yaml");
  if (fs.existsSync(localFile)) {
    return parseConfigFile(localFile, "本地設定檔");
  }

  // (4) 公開預設設定
  const defaultFile = path.join(baseDir, "mkt.config.yaml");
  if (!fs.existsSync(defaultFile)) return {};
  return parseConfigFile(defaultFile, "預設設定檔");
}

export function providerDefaults(provider: string): { api: Api; baseUrl: string } {
  switch (provider) {
    case "anthropic":
      return { api: "anthropic-messages", baseUrl: "https://api.anthropic.com" };
    case "google":
      return {
        api: "google-generative-ai",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      };
    case "deepseek":
      return { api: "openai-completions", baseUrl: "https://api.deepseek.com" };
    case "kimi-coding":
      return { api: "anthropic-messages", baseUrl: "https://api.kimi.com/coding" };
    case "minimax":
      return { api: "anthropic-messages", baseUrl: "https://api.minimax.io/anthropic" };
    case "minimax-cn":
      return { api: "anthropic-messages", baseUrl: "https://api.minimaxi.com/anthropic" };
    case "moonshotai-cn":
      return { api: "openai-completions", baseUrl: "https://api.moonshot.cn/v1" };
    case "opencode-go":
      return { api: "openai-completions", baseUrl: "https://opencode.ai/zen/go/v1" };
    case "commandcode":
      return { api: "openai-completions", baseUrl: "https://api.commandcode.ai/provider/v1" };
    case "deepinfra":
      return { api: "openai-completions", baseUrl: "https://api.deepinfra.com/v1/openai" };
    case "openrouter":
      return { api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1" };
    case "custom-openai":
      return { api: "openai-completions", baseUrl: "http://127.0.0.1:8080/v1" };
    case "openai":
    default:
      return { api: "openai-completions", baseUrl: "https://api.openai.com/v1" };
  }
}

export function fallbackModel(
  provider: string,
  modelId: string,
  entry?: { api?: Api; baseUrl?: string },
): Model<any> {
  const defaults = providerDefaults(provider);
  const api: Api = entry?.api ?? defaults.api;
  const baseUrl = entry?.baseUrl ?? defaults.baseUrl;
  return {
    id: modelId,
    name: modelId,
    api,
    provider,
    baseUrl,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 8192,
  };
}

/** 舊版／新版設定的雙向相容別名；僅在精確 alias 不存在時才啟用。 */
export const MODEL_ALIAS_FALLBACKS: Record<string, string[]> = {
  balanced: ["general-balanced", "creative-copy"],
  "general-balanced": ["balanced", "creative-copy"],
  "creative-copy": ["balanced", "general-balanced"],
  "fast-cheap": ["fast-json"],
  "fast-json": ["fast-cheap"],
  "vision-qa": ["vlm-qa"],
  "vlm-qa": ["vision-qa"],
};

export interface ResolvedAliasEntry {
  alias: string;
  entry: ModelAliasConfig;
}

export function resolveModelAliasEntry(
  alias: string,
  config: MktConfig = loadMktConfig(),
): ResolvedAliasEntry | undefined {
  const aliases = config.model_aliases ?? {};
  const visited = new Set<string>();
  const queue: string[] = [alias];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (!current || visited.has(current)) continue;
    visited.add(current);
    const entry = aliases[current];
    if (entry) return { alias: current, entry };
    for (const next of MODEL_ALIAS_FALLBACKS[current] ?? []) {
      if (!visited.has(next)) queue.push(next);
    }
  }
  const defaultAlias = config.defaults?.model_alias?.trim();
  if (defaultAlias && !visited.has(defaultAlias)) {
    const fallbackQueue: string[] = [defaultAlias];
    while (fallbackQueue.length > 0) {
      const current = fallbackQueue.shift()!;
      if (!current || visited.has(current)) continue;
      visited.add(current);
      const entry = aliases[current];
      if (entry) return { alias: current, entry };
      for (const next of MODEL_ALIAS_FALLBACKS[current] ?? []) {
        if (!visited.has(next)) fallbackQueue.push(next);
      }
    }
  }
  return undefined;
}

export function resolveModelAlias(alias: string, config: MktConfig = loadMktConfig()): Model<any> {
  const resolved = resolveModelAliasEntry(alias, config);
  if (!resolved) {
    throw new Error(`未知模型別名：${alias}（請檢查 mkt.config.yaml）`);
  }
  if (resolved.alias !== alias) {
    console.warn(`[model-config] 模型別名 "${alias}" 不存在，已相容回退至 "${resolved.alias}"`);
  }
  const entry = resolved.entry;
  const userProvider = config.providers?.[entry.provider];
  const effectiveBaseUrl = entry.baseUrl ?? userProvider?.baseUrl;
  const effectiveApi = entry.api ?? (userProvider?.api as Api | undefined);
  const effectiveEntry: ModelAliasConfig = {
    ...entry,
    ...(effectiveBaseUrl ? { baseUrl: effectiveBaseUrl } : {}),
    ...(effectiveApi ? { api: effectiveApi } : {}),
  };
  const builtinModel = (() => {
    try {
      // 注意：pi-ai 的 getModel 在找不到模型時會回傳 undefined（而非 throw）。
      return getModel(
        effectiveEntry.provider as any,
        effectiveEntry.model as any,
      ) as unknown as Model<any> | undefined;
    } catch {
      return undefined;
    }
  })();
  const baseModel = effectiveBaseUrl || effectiveApi
    ? (() => {
        const fallback = fallbackModel(effectiveEntry.provider, effectiveEntry.model, effectiveEntry);
        if (!builtinModel?.headers) return fallback;
        return {
          ...fallback,
          headers: { ...builtinModel.headers },
        };
      })()
    : builtinModel ?? fallbackModel(effectiveEntry.provider, effectiveEntry.model, effectiveEntry);
  const isVlmAlias =
    alias === "vlm-qa" || alias === "vision-qa" || resolved.alias === "vlm-qa" || resolved.alias === "vision-qa";
  const isDeepseekFlash =
    effectiveEntry.provider === "deepseek" &&
    /^(deepseek-flash|deepseek-v4-flash)$/i.test(effectiveEntry.model);
  let nextModel: Model<any> = { ...baseModel };
  if (isVlmAlias || isDeepseekFlash) {
    const input = Array.isArray(nextModel.input) ? [...nextModel.input] : [];
    if (!input.includes("text")) input.unshift("text");
    if (!input.includes("image")) input.push("image");
    nextModel = { ...nextModel, input };
  }
  if (effectiveEntry.provider === "opencode-go") {
    const headers = { ...(nextModel.headers ?? {}) };
    if (!("x-opencode-session" in headers)) {
      headers["x-opencode-session"] = "mango-pi-session";
    }
    nextModel = { ...nextModel, headers };
  }
  if (typeof entry.max_tokens === "number" && Number.isFinite(entry.max_tokens) && entry.max_tokens > 0) {
    return { ...nextModel, maxTokens: Math.floor(entry.max_tokens) };
  }
  if (isVlmAlias && typeof nextModel.maxTokens === "number" && nextModel.maxTokens > 4096) {
    return { ...nextModel, maxTokens: 4096 };
  }
  return nextModel;
}

export function resolveAliasThinking(alias: string, config: MktConfig = loadMktConfig()): AgentThinkingLevel {
  const raw = resolveModelAliasEntry(alias, config)?.entry.thinking;
  if (raw === "minimal" || raw === "low" || raw === "medium" || raw === "high" || raw === "xhigh") {
    return raw;
  }
  return "off";
}

export interface RoleAgentConfig {
  systemPrompt: string;
  model: Model<any>;
  tools: AgentTool<any>[];
  streamFn?: StreamFn;
  thinkingLevel?: AgentThinkingLevel;
  sessionId?: string;
  getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
}

/** 每次都建立全新 Agent；不重用、不共享對話歷史。 */
export function createRoleAgent(config: RoleAgentConfig): Agent {
  const agent = new Agent({
    initialState: {
      systemPrompt: config.systemPrompt,
      model: config.model,
      tools: config.tools,
      thinkingLevel: config.thinkingLevel ?? "off",
    },
    streamFn: config.streamFn,
    getApiKey:
      config.getApiKey ??
      ((provider: string) => resolveProviderApiKey(provider).apiKey),
    sessionId: config.sessionId,
  });
  agent.toolExecution = "sequential";
  return agent;
}

export interface ImageAttachment {
  mimeType: string;
  dataBase64: string;
}

export type RoleRunStatus =
  | "completed"
  | "contract_missing"
  | "halted_turns"
  | "halted_tokens"
  | "halted_budget"
  | "error";

export interface RunIsolatedRoleOptions {
  roleId: string;
  model: Model<any>;
  tools: AgentTool<any>[];
  userPrompt: string;
  brandNonNegotiables?: string;
  roleOverlay?: string;
  externalSkillMethodology?: string;
  runtimeContract?: string;
  streamFn?: StreamFn;
  thinkingLevel?: AgentThinkingLevel;
  sessionId?: string;
  circuitBreaker?: CircuitBreaker;
  breakerConfig?: CircuitBreakerConfig;
  pricing?: PricingTable;
  contractState?: ContractState;
  getAcceptedContract?: () => AcceptedContract | null;
  attachments?: ImageAttachment[];
  onEvent?: (ev: RoleExecutionEvent) => void;
  abortSignal?: AbortSignal;
}

export interface RoleRunResult {
  status: RoleRunStatus;
  roleId: string;
  contract: AcceptedContract | null;
  circuit: CircuitBreakerSummary;
  turns: number;
  messages: AgentMessage[];
  error?: string;
  haltedReason?: CircuitBreakerReason;
  /** provider turn 已開始但未取得完成回應（例如 provider throw）→ 該次成本不可視為已知。 */
  incompleteProviderTurn?: boolean;
}

function mapHaltReason(reason: CircuitBreakerReason): RoleRunStatus {
  if (reason === "max_turns") return "halted_turns";
  if (reason === "max_tokens") return "halted_tokens";
  return "halted_budget";
}

export async function runIsolatedRole(options: RunIsolatedRoleOptions): Promise<RoleRunResult> {
  const systemPrompt = buildSystemPrompt({
    runtimeContract: options.runtimeContract,
    brandNonNegotiables: options.brandNonNegotiables ?? "（本品牌無額外非協商條款）",
    roleOverlay: options.roleOverlay ?? "（未提供角色 overlay）",
    externalSkillMethodology: options.externalSkillMethodology ?? "（未掛載外部 skill）",
  });
  const breaker =
    options.circuitBreaker ??
    new CircuitBreaker({ ...(options.breakerConfig ?? {}), pricing: options.pricing });
  const agent = createRoleAgent({
    systemPrompt,
    model: options.model,
    tools: options.tools,
    streamFn: options.streamFn,
    thinkingLevel: options.thinkingLevel,
    sessionId:
      options.sessionId ??
      `mkt-${options.roleId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  });

  let haltedReason: CircuitBreakerReason | undefined;
  let listenerError: string | undefined;
  let externalAborted = false;
  let turnCounter = 0;
  let providerTurnsStarted = 0;
  let providerTurnsCompleted = 0;

  const safeEmit = (ev: RoleExecutionEvent) => {
    try {
      options.onEvent?.(ev);
    } catch {
      // onEvent 為 UI 遥測，不得干擾 agent 執行。
    }
  };

  const abortHandler = () => {
    externalAborted = true;
    try {
      agent.abort();
    } catch {
      // ignore abort errors
    }
  };
  if (options.abortSignal) {
    if (options.abortSignal.aborted) {
      abortHandler();
    } else {
      options.abortSignal.addEventListener("abort", abortHandler, { once: true });
    }
  }

  const toolResultText = (result: unknown): string => {
    if (typeof result === "string") return result;
    if (result && typeof result === "object") {
      const obj = result as Record<string, unknown>;
      if (typeof obj.text === "string") return obj.text;
      if (Array.isArray(obj.content)) {
        return obj.content
          .map((item) => {
            if (typeof item === "string") return item;
            if (item && typeof item === "object") {
              const text = (item as Record<string, unknown>).text;
              return typeof text === "string" ? text : "";
            }
            return "";
          })
          .join(" ");
      }
      try {
        return JSON.stringify(result);
      } catch {
        return String(result);
      }
    }
    return result == null ? "" : String(result);
  };

  agent.subscribe(async (event) => {
    try {
      if (event.type === "turn_start") {
        turnCounter += 1;
        providerTurnsStarted += 1;
        safeEmit({
          type: "turn_start",
          roleId: options.roleId,
          turn: turnCounter,
          maxTurns: breaker.maxTurns,
        });
      } else if (event.type === "tool_execution_start") {
        safeEmit({
          type: "tool_start",
          roleId: options.roleId,
          turn: turnCounter || undefined,
          toolName: event.toolName,
        });
      } else if (event.type === "tool_execution_end") {
        const rawText = toolResultText(event.result);
        const detailsOk = (event.result as { details?: { ok?: unknown } } | null)?.details?.ok;
        const toolOk = !(
          event.isError === true ||
          detailsOk === false ||
          rawText.includes("CONTRACT_REJECTED") ||
          rawText.includes("READ_INPUT_ERROR") ||
          rawText.includes("READ_INPUT_REJECTED")
        );
        safeEmit({
          type: "tool_end",
          roleId: options.roleId,
          turn: turnCounter || undefined,
          toolName: event.toolName,
          toolOk,
          toolSummary: sanitizeErrorMessage(rawText).replace(/\s+/g, " ").trim().slice(0, 160),
        });
      } else if (event.type === "turn_end") {
        if (event.message.role === "assistant") {
          providerTurnsCompleted += 1;
          const message = event.message;
          breaker.recordTurn(message.usage, message.provider, message.model, options.roleId);
          const summary = breaker.getSummary();
          safeEmit({
            type: "turn_end",
            roleId: options.roleId,
            turn: summary.turns,
            maxTurns: summary.limits.maxTurns,
            inputTokens: message.usage?.input ?? 0,
            outputTokens: message.usage?.output ?? 0,
            estimatedUsd: summary.estimatedUsd,
            maxTokens: summary.limits.maxTokens,
            maxCostUsd: summary.limits.maxCostUsd,
          });
          const trip = breaker.check();
          if (trip.tripped && trip.reason && !haltedReason) {
            const acceptedNow =
              options.getAcceptedContract?.() ?? options.contractState?.accepted ?? null;
            // max_turns 回合上限：若達上限時本回合已成功提交有效契約，不視為失敗，不 abort。
            if (!(trip.reason === "max_turns" && acceptedNow)) {
              haltedReason = trip.reason;
              agent.abort();
            }
          }
        }
      }
    } catch (error) {
      listenerError = error instanceof Error ? error.message : String(error);
    }
  });

  let caughtError: string | undefined;
  try {
    if (externalAborted) {
      caughtError = "執行已中止";
    } else {
      const images: ImageContent[] | undefined =
        options.attachments && options.attachments.length > 0
          ? options.attachments.map((attachment) => ({
              type: "image" as const,
              data: attachment.dataBase64,
              mimeType: attachment.mimeType,
            }))
          : undefined;
      await agent.prompt(options.userPrompt, images);
      await agent.waitForIdle();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (externalAborted) {
      caughtError = "執行已中止";
    } else if (!haltedReason) {
      caughtError = message;
    }
  } finally {
    if (options.abortSignal) {
      options.abortSignal.removeEventListener("abort", abortHandler);
    }
  }

  const contract =
    options.getAcceptedContract?.() ??
    options.contractState?.accepted ??
    null;

  let status: RoleRunStatus;
  if (haltedReason) {
    status = mapHaltReason(haltedReason);
  } else if (caughtError || listenerError) {
    status = "error";
  } else if (contract) {
    status = "completed";
  } else {
    status = "contract_missing";
  }

  const summary = breaker.getSummary();
  const incompleteProviderTurn = providerTurnsStarted > providerTurnsCompleted;
  return {
    status,
    roleId: options.roleId,
    contract: contract ?? null,
    circuit: summary,
    turns: summary.turns,
    messages: [...agent.state.messages],
    ...(haltedReason ? { haltedReason } : {}),
    ...(incompleteProviderTurn ? { incompleteProviderTurn: true } : {}),
    ...(caughtError || listenerError || agent.state.errorMessage
      ? { error: caughtError ?? listenerError ?? agent.state.errorMessage }
      : {}),
  };
}
