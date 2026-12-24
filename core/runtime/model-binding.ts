/**
 * 單一模型解析器（SSOT §9.2 Single Resolver）。
 *
 * 所有以「角色身分」執行的路徑（state-machine maker/checker、task-runner、
 * video-pipeline、eval-runner）與 Harness 助理（assistant_model）都收斂到此處：
 * 1. 讀取明確 ModelBinding（provider/model/thinking/max_tokens）。
 * 2. 以 config providers baseUrl/api 覆寫 + pi-ai getModel + fallbackModel 解析。
 * 3. 角色缺 binding → RoleModelNotConfiguredError（不默默 fallback 全域 alias）。
 * 4. pipeline/stage model_alias 只作無角色 profile 的 virtual executor fallback
 *    （由 caller 明決策，見 state-machine.resolveExecutorStageModel）。
 */
import { getModel } from "@mariozechner/pi-ai";
import type { Api, Model } from "@mariozechner/pi-ai";
import type { ThinkingLevel as AgentThinkingLevel } from "@mariozechner/pi-agent-core";
import type { ModelBinding } from "../../shared/types";
import { normalizeModelBinding } from "../../shared/model-binding";
import { fallbackModel, loadMktConfig, type MktConfig } from "./agent-factory";

/** 角色缺少明確 model_binding（SSOT §9.1/§9.2：不得默默回退全域模型）。 */
export class RoleModelNotConfiguredError extends Error {
  readonly code = "ROLE_MODEL_NOT_CONFIGURED" as const;
  readonly roleId: string;
  constructor(roleId: string) {
    super(
      `角色「${roleId}」尚未設定明確模型綁定（model_binding）。請先於 Team 角色設定選擇 provider／model；角色不再自動跟隨全域模型槽位。`,
    );
    this.name = "RoleModelNotConfiguredError";
    this.roleId = roleId;
  }
}

/** AI 工作區助理模型缺少設定（SSOT §9.3：不得偷偷改用角色模型）。 */
export class AssistantModelNotConfiguredError extends Error {
  readonly code = "ASSISTANT_MODEL_NOT_CONFIGURED" as const;
  constructor() {
    super(
      "尚未設定 AI 工作區助理模型（assistant_model）。請至「設定 → 模型與供應商 → AI 工作區助理模型」選擇 provider／model；助理不使用角色執行模型。",
    );
    this.name = "AssistantModelNotConfiguredError";
  }
}

export interface ResolvedBindingModel {
  model: Model<any>;
  thinking: AgentThinkingLevel;
  /** 顯示用 "provider/model"。 */
  label: string;
  binding: ModelBinding;
}

export function resolveBindingThinking(binding: ModelBinding): AgentThinkingLevel {
  const raw = binding.thinking;
  if (raw === "minimal" || raw === "low" || raw === "medium" || raw === "high" || raw === "xhigh") {
    return raw;
  }
  return "off";
}

/**
 * 由明確 ModelBinding 直接解析模型（不經 alias、不做全域 fallback）。
 * baseUrl/api 以 config.providers[provider] 的覆寫為準，其次 provider 預設值。
 */
export function resolveModelBinding(
  binding: ModelBinding,
  config: MktConfig = loadMktConfig(),
): Model<any> {
  const userProvider = config.providers?.[binding.provider];
  const effectiveBaseUrl = userProvider?.baseUrl;
  const effectiveApi = userProvider?.api as Api | undefined;
  const builtinModel = (() => {
    try {
      // pi-ai 的 getModel 找不到模型時回傳 undefined（而非 throw）。
      return getModel(binding.provider as any, binding.model as any) as unknown as
        | Model<any>
        | undefined;
    } catch {
      return undefined;
    }
  })();
  const baseModel =
    effectiveBaseUrl || effectiveApi
      ? (() => {
          const fallback = fallbackModel(binding.provider, binding.model, {
            ...(effectiveApi ? { api: effectiveApi } : {}),
            ...(effectiveBaseUrl ? { baseUrl: effectiveBaseUrl } : {}),
          });
          if (!builtinModel?.headers) return fallback;
          return { ...fallback, headers: { ...builtinModel.headers } };
        })()
      : (builtinModel ?? fallbackModel(binding.provider, binding.model));
  let nextModel: Model<any> = { ...baseModel };
  const isDeepseekFlash =
    binding.provider === "deepseek" && /^(deepseek-flash|deepseek-v4-flash)$/i.test(binding.model);
  if (isDeepseekFlash) {
    const input = Array.isArray(nextModel.input) ? [...nextModel.input] : [];
    if (!input.includes("text")) input.unshift("text");
    if (!input.includes("image")) input.push("image");
    nextModel = { ...nextModel, input };
  }
  if (binding.provider === "opencode-go") {
    const headers = { ...(nextModel.headers ?? {}) };
    if (!("x-opencode-session" in headers)) {
      headers["x-opencode-session"] = "mango-pi-session";
    }
    nextModel = { ...nextModel, headers };
  }
  if (
    typeof binding.max_tokens === "number" &&
    Number.isFinite(binding.max_tokens) &&
    binding.max_tokens > 0
  ) {
    return { ...nextModel, maxTokens: Math.floor(binding.max_tokens) };
  }
  return nextModel;
}

export function resolveBinding(
  binding: ModelBinding,
  config: MktConfig = loadMktConfig(),
): ResolvedBindingModel {
  const model = resolveModelBinding(binding, config);
  return {
    model,
    thinking: resolveBindingThinking(binding),
    label: `${model.provider}/${model.id}`,
    binding,
  };
}

/**
 * 解析角色 effective profile 的明確 model_binding。
 * profile 為 null（角色不存在）或缺 binding → RoleModelNotConfiguredError。
 */
export function resolveRoleModelBinding(
  roleId: string,
  profile: unknown,
  config: MktConfig = loadMktConfig(),
): ResolvedBindingModel {
  const binding = normalizeModelBinding(
    (profile as { model_binding?: unknown } | null | undefined)?.model_binding,
  );
  if (!binding) {
    throw new RoleModelNotConfiguredError(roleId);
  }
  return resolveBinding(binding, config);
}

/** 讀取 config 頂層獨立全域 assistant_model binding（SSOT §9.3）。 */
export function readAssistantModelBinding(config: MktConfig): ModelBinding {
  const binding = normalizeModelBinding((config as { assistant_model?: unknown }).assistant_model);
  if (!binding) {
    throw new AssistantModelNotConfiguredError();
  }
  return binding;
}

export function peekAssistantModelBinding(config: MktConfig): ModelBinding | undefined {
  return normalizeModelBinding((config as { assistant_model?: unknown }).assistant_model);
}

export function resolveAssistantModel(config: MktConfig = loadMktConfig()): ResolvedBindingModel {
  return resolveBinding(readAssistantModelBinding(config), config);
}
