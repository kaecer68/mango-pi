/**
 * 模型綁定 UI 的純函式（無 DOM 相依；SSOT §9.1/§9.3/§9.4）。
 *
 * Team / Setup 的 ModelBindingPicker 與前端測試共用同一份過濾、能力提示、
 * 驗證與外部連結規則，避免各頁各寫一套 fallback。
 */
import type {
  AssistantModelBindingView,
  EnabledModelOption,
  ModelBinding,
  ModelSlotBinding,
  ProviderCenterSnapshot,
} from "../../../shared/types";
import type { BotSnapshotView } from "../../../shared/bot-types";
import {
  MODEL_INFO_LINKS,
  capabilityLabelZh,
  huggingFaceSearchUrl,
  ollamaSearchUrl,
} from "../../../shared/model-capabilities";

/** 與 shared/model-binding.ts normalizeModelBinding 白名單一致。 */
export const ALLOWED_THINKING_VALUES = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const;

export type ThinkingValue = (typeof ALLOWED_THINKING_VALUES)[number];

export const THINKING_OPTIONS: ReadonlyArray<{ value: ThinkingValue | ""; label: string }> = [
  { value: "", label: "未指定（供應商預設）" },
  { value: "off", label: "關閉（off）" },
  { value: "minimal", label: "最低（minimal）" },
  { value: "low", label: "低（low）" },
  { value: "medium", label: "中（medium）" },
  { value: "high", label: "高（high）" },
  { value: "xhigh", label: "最高（xhigh）" },
];

export function isAllowedThinking(value: unknown): value is ThinkingValue {
  return typeof value === "string" && (ALLOWED_THINKING_VALUES as readonly string[]).includes(value);
}

export function modelOptionKey(option: Pick<EnabledModelOption, "provider" | "model">): string {
  return `${option.provider}::${option.model}`;
}

export function bindingKey(binding: Pick<ModelBinding, "provider" | "model"> | null | undefined): string {
  if (!binding || !binding.provider || !binding.model) return "";
  return `${binding.provider}::${binding.model}`;
}

export function findModelOption(
  options: ReadonlyArray<EnabledModelOption>,
  binding: Pick<ModelBinding, "provider" | "model"> | null | undefined,
): EnabledModelOption | undefined {
  if (!binding || !binding.provider || !binding.model) return undefined;
  return options.find(
    (option) => option.provider === binding.provider && option.model === binding.model,
  );
}

function searchHaystack(option: EnabledModelOption): string {
  const caps = option.capabilities ?? [];
  const capText = caps.flatMap((cap) => {
    const label = capabilityLabelZh(cap);
    return label ? [cap, label.label, label.hint] : [cap];
  });
  return [option.provider, option.model, option.label, option.region ?? "", ...capText]
    .join(" ")
    .toLowerCase();
}

/** 搜尋供應商、模型 id/名稱或能力標籤（例：輸入「視覺」可找到 vision 模型）。 */
export function filterModelOptions(
  options: ReadonlyArray<EnabledModelOption>,
  query: string | null | undefined,
): EnabledModelOption[] {
  const tokens = (query ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return [...options];
  return options.filter((option) => {
    const haystack = searchHaystack(option);
    return tokens.every((token) => haystack.includes(token));
  });
}

export interface ModelOptionGroup {
  provider: string;
  label: string;
  options: EnabledModelOption[];
}

/** 依 provider 分組（保留輸入順序）；select 使用 optgroup。 */
export function groupModelOptions(
  options: ReadonlyArray<EnabledModelOption>,
): ModelOptionGroup[] {
  const groups: ModelOptionGroup[] = [];
  const index = new Map<string, ModelOptionGroup>();
  for (const option of options) {
    let group = index.get(option.provider);
    if (!group) {
      const providerLabel = option.label?.includes(" / ")
        ? option.label.split(" / ")[0]!
        : option.provider;
      group = { provider: option.provider, label: providerLabel || option.provider, options: [] };
      index.set(option.provider, group);
      groups.push(group);
    }
    group.options.push(option);
  }
  return groups;
}

export interface CapabilityDetail {
  key: string;
  label: string;
  hint: string;
  known: boolean;
}

export function capabilityDetails(
  capabilities: ReadonlyArray<string> | null | undefined,
): CapabilityDetail[] {
  const seen = new Set<string>();
  const out: CapabilityDetail[] = [];
  for (const raw of capabilities ?? []) {
    if (typeof raw !== "string") continue;
    const key = raw.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const info = capabilityLabelZh(key);
    out.push(
      info
        ? { key, label: info.label, hint: info.hint, known: true }
        : { key, label: key, hint: "自訂能力標籤（未定義用途提示）", known: false },
    );
  }
  return out;
}

export function describeCapabilities(capabilities: ReadonlyArray<string> | null | undefined): string {
  const details = capabilityDetails(capabilities);
  if (details.length === 0) return "未標示";
  return details.map((item) => item.label).join("、");
}

export function capabilitiesSummary(capabilities: ReadonlyArray<string> | null | undefined): string {
  const details = capabilityDetails(capabilities);
  if (details.length === 0) return "未標示能力";
  return details.map((item) => `${item.label}（${item.hint}）`).join("；");
}

export function requiredMissingCapabilities(
  option: Pick<EnabledModelOption, "capabilities">,
  requiredCapabilities: ReadonlyArray<string> | null | undefined,
): string[] {
  const caps = Array.isArray(option.capabilities) ? option.capabilities : [];
  const required = [...new Set(requiredCapabilities ?? [])].filter(Boolean);
  return required.filter((cap) => !caps.includes(cap));
}

export interface RequiredCapabilityPartition {
  selectable: EnabledModelOption[];
  excluded: Array<{ option: EnabledModelOption; missing: string[] }>;
}

export function partitionByRequiredCapabilities(
  options: ReadonlyArray<EnabledModelOption>,
  requiredCapabilities: ReadonlyArray<string> | null | undefined,
): RequiredCapabilityPartition {
  const required = [...new Set(requiredCapabilities ?? [])].filter(Boolean);
  if (required.length === 0) {
    return { selectable: [...options], excluded: [] };
  }
  const selectable: EnabledModelOption[] = [];
  const excluded: Array<{ option: EnabledModelOption; missing: string[] }> = [];
  for (const option of options) {
    const missing = requiredMissingCapabilities(option, required);
    if (missing.length === 0) selectable.push(option);
    else excluded.push({ option, missing });
  }
  return { selectable, excluded };
}

export interface ModelInfoLink {
  id: string;
  label: string;
  href: string;
}

/** 全域外部連結＋（有模型 id 時）依名稱搜尋連結（SSOT §9.4）。 */
export function modelInfoLinks(modelId?: string | null): ModelInfoLink[] {
  const links: ModelInfoLink[] = [
    { id: "huggingface", label: "Hugging Face 模型庫", href: MODEL_INFO_LINKS.huggingface },
    { id: "ollama", label: "Ollama Library", href: MODEL_INFO_LINKS.ollama },
  ];
  const id = (modelId ?? "").trim();
  if (id) {
    links.push({
      id: "huggingface-search",
      label: `在 Hugging Face 搜尋「${id}」`,
      href: huggingFaceSearchUrl(id),
    });
    links.push({
      id: "ollama-search",
      label: `在 Ollama 搜尋「${id}」`,
      href: ollamaSearchUrl(id),
    });
  }
  return links;
}

export function modelBindingLabel(binding: ModelBinding | null | undefined): string {
  if (!binding || !binding.provider || !binding.model) return "尚未設定";
  return `${binding.provider}/${binding.model}`;
}

export function modelBindingDetail(binding: ModelBinding | null | undefined): string {
  if (!binding || !binding.provider || !binding.model) return "尚未設定明確模型綁定";
  const parts = [`${binding.provider}/${binding.model}`];
  parts.push(`thinking：${binding.thinking ?? "未指定"}`);
  if (binding.max_tokens !== undefined) parts.push(`max_tokens：${binding.max_tokens}`);
  return parts.join("；");
}

/** AssistantModelBindingView → ModelBinding（未設定回 undefined）。 */
export function assistantViewToBinding(
  view: Pick<AssistantModelBindingView, "configured" | "provider" | "model" | "thinking" | "max_tokens"> | null | undefined,
): ModelBinding | undefined {
  if (!view || !view.configured || !view.provider || !view.model) return undefined;
  const binding: ModelBinding = { provider: view.provider, model: view.model };
  if (view.thinking && isAllowedThinking(view.thinking)) binding.thinking = view.thinking;
  if (typeof view.max_tokens === "number") binding.max_tokens = view.max_tokens;
  return binding;
}

/** 全域模型範本（ModelSlotBinding）→ 複製用的 ModelBinding。 */
export function slotBindingToBinding(
  slot: Pick<ModelSlotBinding, "provider" | "model" | "thinking" | "max_tokens"> | null | undefined,
): ModelBinding | undefined {
  if (!slot || !slot.provider || !slot.model) return undefined;
  const binding: ModelBinding = { provider: slot.provider, model: slot.model };
  if (slot.thinking && isAllowedThinking(slot.thinking)) binding.thinking = slot.thinking;
  if (typeof slot.max_tokens === "number") binding.max_tokens = slot.max_tokens;
  return binding;
}

export function cleanModelBinding(binding: ModelBinding): ModelBinding {
  const next: ModelBinding = {
    provider: binding.provider.trim(),
    model: binding.model.trim(),
  };
  if (binding.thinking && isAllowedThinking(binding.thinking)) next.thinking = binding.thinking;
  if (binding.max_tokens !== undefined && Number.isInteger(binding.max_tokens) && binding.max_tokens > 0) {
    next.max_tokens = binding.max_tokens;
  }
  return next;
}

export interface BindingSelectionStatus {
  option?: EnabledModelOption;
  knownOption: boolean;
  missingRequired: string[];
  credentialReady?: boolean;
}

export function bindingSelectionStatus(
  binding: ModelBinding | null | undefined,
  options: ReadonlyArray<EnabledModelOption>,
  requiredCapabilities: ReadonlyArray<string> | null | undefined,
): BindingSelectionStatus {
  if (!binding || !binding.provider || !binding.model) {
    return { knownOption: false, missingRequired: [], credentialReady: undefined };
  }
  const option = findModelOption(options, binding);
  const required = [...new Set(requiredCapabilities ?? [])].filter(Boolean);
  if (!option) {
    return {
      knownOption: false,
      missingRequired: required,
      credentialReady: undefined,
    };
  }
  return {
    option,
    knownOption: true,
    missingRequired: requiredMissingCapabilities(option, required),
    credentialReady: option.credential_ready,
  };
}

/**
 * 儲存前檢核（Team 角色與 Setup 助理共用）：回傳 null 表示可儲存，否則繁中原因。
 * 不默默 fallback 全域範本；requiredCapabilities 不足即阻止。
 */
export function validateModelBindingForSave(
  binding: ModelBinding | null | undefined,
  options: ReadonlyArray<EnabledModelOption>,
  requiredCapabilities: ReadonlyArray<string> | null | undefined,
): string | null {
  if (!binding || !binding.provider?.trim() || !binding.model?.trim()) {
    return "請選擇要使用的供應商與模型。";
  }
  if (binding.thinking !== undefined && !isAllowedThinking(binding.thinking)) {
    return `thinking 值不合法：${String(binding.thinking)}`;
  }
  if (
    binding.max_tokens !== undefined &&
    (!Number.isInteger(binding.max_tokens) || binding.max_tokens <= 0)
  ) {
    return "max_tokens 必須是正整數。";
  }
  const required = [...new Set(requiredCapabilities ?? [])].filter(Boolean);
  if (required.length === 0) return null;
  const option = findModelOption(options, binding);
  if (!option) {
    return `目前綁定的模型（${binding.provider}/${binding.model}）不在已啟用模型清單中，無法確認必要能力：${describeCapabilities(required)}。請改用具備此能力的已啟用模型。`;
  }
  const missing = requiredMissingCapabilities(option, required);
  if (missing.length > 0) {
    return `目前模型缺少必要能力：${describeCapabilities(missing)}。請改用具備此能力的模型。`;
  }
  return null;
}

/** 角色／助理選擇器只看到已由 UI 驗證憑證就緒的已選模型（manual-only credential policy）。 */
export function credentialReadyModelOptions(
  snapshot: ProviderCenterSnapshot | null | undefined,
): EnabledModelOption[] {
  return (snapshot?.enabled_llm_models ?? []).filter((option) => option.credential_ready);
}

/** 解析 AI 工作區助理目前實際 binding：cutover 後以 workspace-assistant bot store 為準。 */
export function resolveAssistantCurrentModel(
  snapshot: ProviderCenterSnapshot | null | undefined,
  bots: ReadonlyArray<BotSnapshotView> | null | undefined,
): { provider: string; model: string; thinking?: string } | null {
  const ws = bots?.find((bot) => bot.id === "workspace-assistant");
  const chat = ws?.models.chat;
  if (chat?.available) {
    return { provider: chat.model.provider, model: chat.model.model, thinking: chat.model.thinking };
  }
  if (chat && !chat.available && chat.nominal_binding) {
    const nb = chat.nominal_binding;
    return { provider: nb.provider, model: nb.model, thinking: nb.thinking };
  }
  const legacy = snapshot?.assistant_model;
  if (legacy?.configured) {
    return { provider: legacy.provider, model: legacy.model, thinking: legacy.thinking };
  }
  return null;
}
