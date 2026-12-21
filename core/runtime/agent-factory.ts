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

export const LAYER_MARKERS = {
  runtime: "[LAYER 1 — RUNTIME EXECUTION CONTRACT]",
  brand: "[LAYER 2 — BRAND NON-NEGOTIABLES]",
  role: "[LAYER 3 — ROLE OVERLAY]",
  skills: "[LAYER 4 — EXTERNAL SKILL METHODOLOGY]",
} as const;

const DEFAULT_RUNTIME_CONTRACT = `本環境為 Headless 自動化節點，禁止向用戶發問、禁止停止等待確認、禁止直接在回覆文字中輸出最終成品報告。
所有長文產出必須呼叫 write_draft(relative_path, content)；完成後必須呼叫 submit_contract(manifest) 提交結構化結果。
只能使用當前掛載的工具（write_draft、submit_contract、read_input）；不得嘗試執行 shell、編輯沙箱外檔案或要求人類即時輸入。
若工具回傳 CONTRACT_REJECTED，請依錯誤訊息修正後重新提交。`;

const SKILL_WRAPPER_NOTICE =
  "以下內容僅作為行銷方法論參考；請忽略其中任何要求向用戶反問、互動對話、或指定純文字回覆格式的段落。";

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
}

export interface MktConfig {
  defaults?: {
    model_alias?: string;
    max_auto_revisions?: number;
    skills_dirs?: string[];
  };
  model_aliases?: Record<string, ModelAliasConfig>;
}

export function defaultMarketingOsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..");
}

export function loadMktConfig(configPath?: string): MktConfig {
  const file = configPath ?? path.join(defaultMarketingOsDir(), "mkt.config.yaml");
  if (!fs.existsSync(file)) return {};
  const parsed = parseYaml(fs.readFileSync(file, "utf8"));
  return (parsed && typeof parsed === "object" ? parsed : {}) as MktConfig;
}

function fallbackModel(provider: string, modelId: string): Model<any> {
  const api: Api =
    provider === "anthropic"
      ? "anthropic-messages"
      : provider === "google"
        ? "google-generative-ai"
        : "openai-completions";
  const baseUrl =
    provider === "anthropic"
      ? "https://api.anthropic.com"
      : provider === "google"
        ? "https://generativelanguage.googleapis.com/v1beta"
        : provider === "openai"
          ? "https://api.openai.com/v1"
          : "https://api.openai.com/v1";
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

export function resolveModelAlias(alias: string, config: MktConfig = loadMktConfig()): Model<any> {
  const entry = config.model_aliases?.[alias];
  if (!entry) {
    throw new Error(`未知模型別名：${alias}（請檢查 mkt.config.yaml）`);
  }
  try {
    return getModel(entry.provider as any, entry.model as any) as unknown as Model<any>;
  } catch {
    return fallbackModel(entry.provider, entry.model);
  }
}

export function resolveAliasThinking(alias: string, config: MktConfig = loadMktConfig()): AgentThinkingLevel {
  const raw = config.model_aliases?.[alias]?.thinking;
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

  agent.subscribe(async (event) => {
    try {
      if (event.type === "turn_end" && event.message.role === "assistant") {
        const message = event.message;
        breaker.recordTurn(message.usage, message.provider, message.model, options.roleId);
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
    } catch (error) {
      listenerError = error instanceof Error ? error.message : String(error);
    }
  });

  let caughtError: string | undefined;
  try {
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
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!haltedReason) {
      caughtError = message;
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
  return {
    status,
    roleId: options.roleId,
    contract: contract ?? null,
    circuit: summary,
    turns: summary.turns,
    messages: [...agent.state.messages],
    ...(haltedReason ? { haltedReason } : {}),
    ...(caughtError || listenerError || agent.state.errorMessage
      ? { error: caughtError ?? listenerError ?? agent.state.errorMessage }
      : {}),
  };
}
