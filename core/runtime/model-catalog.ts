import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { getModel, getModels } from "@mariozechner/pi-ai";
import type {
  CredentialSource,
  EnabledModelOption,
  ImageSlotBinding,
  ImageSlotUpdateItem,
  ModelSlotBinding,
  ModelSlotsUpdatePayload,
  ProviderCenterSnapshot,
  ProviderCustomModelInput,
  ProviderModelCapability,
  ProviderModelView,
  ProviderRefreshResponse,
  ProviderSnapshotItem,
  ProviderTestResponse,
  ProviderUpdatePayload,
} from "../../shared/types";
import {
  BUILTIN_PROVIDERS,
  getProviderDefinition,
  listProviderDefinitions,
  type ProviderDefinition,
  type ProviderModelSeed,
} from "./provider-registry";
import {
  resolveCredentialsPath,
  resolveProviderApiKey,
  toCredentialStatus,
} from "./credentials-store";
import {
  assertExpectedSha256,
  ConflictError,
  sha256Text,
  updateYamlPreservingComments,
  ValidationError,
} from "./yaml-guard";
import { sanitizeErrorMessage } from "./error-sanitize";
import { normalizeModelBinding } from "../../shared/model-binding";

export interface ProviderCenterOptions {
  configPath?: string;
  credentialsPath?: string;
  modelCatalogCachePath?: string;
  env?: Record<string, string | undefined>;
}

export interface ProviderRefreshOptions extends ProviderCenterOptions {
  providerModelFetcher?: typeof fetch;
  now?: Date | string;
}

export interface ProviderModelSeedCache {
  id: string;
  name?: string;
  source?: string;
  vision?: boolean;
  reasoning?: boolean;
  image_gen?: boolean;
  context_window?: number;
  max_tokens?: number;
  /** 自訂／供應商標示的能力標籤（SSOT §9.4；自訂模型可補，不代表已驗證）。 */
  capabilities?: string[];
}

export interface ModelCatalogCacheProvider {
  models: ProviderModelSeedCache[];
  last_refreshed_at: string;
}

export interface ModelCatalogCache {
  version: number;
  providers: Record<string, ModelCatalogCacheProvider>;
}

export interface SlotDefinition {
  slot: string;
  label: string;
  description: string;
  compatible_aliases: string[];
}

export const MODEL_SLOT_DEFINITIONS: SlotDefinition[] = [
  {
    slot: "reasoning-high",
    label: "策略推理主力",
    description: "策略規劃、複雜推理與多步驟決策。",
    compatible_aliases: ["reasoning-high"],
  },
  {
    slot: "creative-copy",
    label: "創意文案主力",
    description: "長文文案、故事母本與創意切角。",
    compatible_aliases: ["creative-copy"],
  },
  {
    slot: "balanced",
    label: "平衡通用",
    description: "一般任務與平衡成本／品質。",
    compatible_aliases: ["balanced", "general-balanced"],
  },
  {
    slot: "fast-cheap",
    label: "高速低價",
    description: "快速盤點、摘要與低風險任務。",
    compatible_aliases: ["fast-cheap", "fast-json"],
  },
  {
    slot: "vision-qa",
    label: "視覺品檢 (VLM)",
    description: "需要看圖的多模態視覺品檢。",
    compatible_aliases: ["vision-qa", "vlm-qa"],
  },
];

function defaultMangoPiDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..");
}

export function resolveModelCatalogCachePath(customPath?: string): string {
  const explicit = customPath?.trim() || process.env.MKT_MODEL_CATALOG_CACHE_PATH?.trim();
  if (explicit) return path.resolve(explicit);
  return path.join(defaultMangoPiDir(), ".model-catalog.cache.json");
}

export function resolveCatalogConfigPath(customPath?: string): string {
  const explicit = customPath?.trim() || process.env.MKT_CONFIG_PATH?.trim();
  if (explicit) return path.resolve(explicit);
  return path.join(defaultMangoPiDir(), "mkt.config.local.yaml");
}

function baselineConfigRaw(): string {
  const file = path.join(defaultMangoPiDir(), "mkt.config.yaml");
  if (fs.existsSync(file)) return fs.readFileSync(file, "utf8");
  return "version: 1\n";
}

function readConfigRaw(options: ProviderCenterOptions): { raw: string; path: string; exists: boolean } {
  const configFile = resolveCatalogConfigPath(options.configPath);
  if (fs.existsSync(configFile)) {
    return { raw: fs.readFileSync(configFile, "utf8"), path: configFile, exists: true };
  }
  return { raw: baselineConfigRaw(), path: configFile, exists: false };
}

function parseConfigObject(raw: string): Record<string, any> {
  try {
    const parsed = parseYaml(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, any>)
      : {};
  } catch (error) {
    throw new ValidationError(
      `設定檔 YAML 無法解析：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function writeTextAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  writeTextAtomic(filePath, JSON.stringify(value, null, 2) + "\n");
}

export function loadModelCatalogCache(
  customPath?: string,
  env?: Record<string, string | undefined>,
): ModelCatalogCache {
  const file = resolveModelCatalogCachePath(customPath);
  const effectivePath =
    env?.MKT_MODEL_CATALOG_CACHE_PATH && !customPath ? env.MKT_MODEL_CATALOG_CACHE_PATH : file;
  if (!fs.existsSync(effectivePath)) return { version: 1, providers: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(effectivePath, "utf8")) as Record<string, unknown>;
    const providersRaw = isPlainObject(parsed.providers) ? parsed.providers : {};
    const providers: Record<string, ModelCatalogCacheProvider> = {};
    for (const [id, value] of Object.entries(providersRaw)) {
      if (!isPlainObject(value)) continue;
      const models = Array.isArray(value.models)
        ? (value.models as unknown[])
            .filter(isPlainObject)
            .map((item) => ({
              id: String(item.id ?? ""),
              ...(typeof item.name === "string" ? { name: item.name } : {}),
              ...(typeof item.source === "string" ? { source: item.source } : {}),
              ...(typeof item.vision === "boolean" ? { vision: item.vision } : {}),
              ...(typeof item.reasoning === "boolean" ? { reasoning: item.reasoning } : {}),
              ...(typeof item.image_gen === "boolean" ? { image_gen: item.image_gen } : {}),
              ...(typeof item.context_window === "number"
                ? { context_window: item.context_window }
                : {}),
              ...(typeof item.max_tokens === "number" ? { max_tokens: item.max_tokens } : {}),
            }))
            .filter((item) => item.id)
        : [];
      providers[id] = {
        models,
        last_refreshed_at:
          typeof value.last_refreshed_at === "string"
            ? value.last_refreshed_at
            : new Date(0).toISOString(),
      };
    }
    return { version: 1, providers };
  } catch {
    return { version: 1, providers: {} };
  }
}

export function saveModelCatalogCache(
  cache: ModelCatalogCache,
  customPath?: string,
  env?: Record<string, string | undefined>,
): void {
  const explicit =
    customPath?.trim() ||
    env?.MKT_MODEL_CATALOG_CACHE_PATH?.trim() ||
    process.env.MKT_MODEL_CATALOG_CACHE_PATH?.trim();
  const file = explicit
    ? path.resolve(explicit)
    : resolveModelCatalogCachePath(customPath);
  writeJsonAtomic(file, { version: 1, providers: cache.providers });
}

export interface ModelCapabilityFlags {
  text: boolean;
  reasoning: boolean;
  vision: boolean;
  image_gen: boolean;
  video_gen: boolean;
  audio: boolean;
  tool_calling: boolean;
  long_context: boolean;
  structured_output: boolean;
  coding: boolean;
  frontend_ui: boolean;
  zh_tw: boolean;
  creative_copy: boolean;
  visual_design: boolean;
  video_storyboard: boolean;
  strategy: boolean;
  fast_cheap: boolean;
  [label: string]: boolean | undefined;
}

/** 已知能力標籤的穩定輸出順序（其餘自訂標籤附加在後）。 */
export const KNOWN_MODEL_CAPABILITIES: readonly string[] = [
  "text",
  "reasoning",
  "vision",
  "image_gen",
  "video_gen",
  "audio",
  "tool_calling",
  "long_context",
  "structured_output",
  "coding",
  "frontend_ui",
  "zh_tw",
  "creative_copy",
  "visual_design",
  "video_storyboard",
  "strategy",
  "fast_cheap",
];

/**
 * 保守模型家族提示：依模型 id 字樣推估任務傾向（SSOT §9.4），
 * 不捏造精確 benchmark；有明確標示（vision/reasoning/...）時以標示為準。
 */
const FAMILY_HINT_PATTERNS: Array<[string, RegExp]> = [
  ["fast_cheap", /flash|mini|haiku|lite|nano|gemma|turbo|8b|4b/i],
  ["coding", /claude|gpt-|codex|deepseek|kimi|qwen|glm|gemini|sonnet|opus|\bo[134]\b/i],
  ["frontend_ui", /claude|gpt-4|gpt-5|gemini/i],
  ["zh_tw", /claude|gpt|gemini|deepseek|kimi|minimax|glm|qwen|sonnet|command/i],
  ["creative_copy", /claude|gpt-4|gpt-5|gemini|deepseek|command/i],
  ["structured_output", /claude|gpt-4|gpt-5|gemini|deepseek|glm|kimi|command/i],
  ["tool_calling", /claude|gpt|gemini|deepseek|kimi|glm|qwen|minimax|command/i],
  ["video_gen", /veo|sora|video|kling|runway|pika|\bwan\b|luma|hailuo/i],
  ["audio", /audio|whisper|tts|voice|sonic/i],
];

export function inferCapabilities(
  providerId: string,
  rawModel: Record<string, any>,
): ModelCapabilityFlags {
  const kind = getProviderDefinition(providerId)?.kind ?? "llm";
  const input = Array.isArray(rawModel?.input) ? rawModel.input.map(String) : [];
  const hasExplicitVision = rawModel?.vision !== undefined || input.length > 0;
  const hasExplicitReasoning = rawModel?.reasoning !== undefined;
  const modelId = typeof rawModel?.id === "string" ? rawModel.id : "";
  const deepseekFlashVision =
    /deepseek-flash|deepseek-v4-flash/i.test(modelId) && rawModel?.vision !== false;
  const inferredVision =
    deepseekFlashVision ||
    (!hasExplicitVision &&
      /vision|vlm|\bvl\b|4o|4\.1|gemini|claude-3|claude-sonnet|claude-opus|kimi-for-coding|kimi-k2\.[56]/i.test(
        modelId,
      ));
  const inferredReasoning =
    !hasExplicitReasoning &&
    /reason|r1|\bo[134]\b|thinking|v4|m2\.7|m3|k2/i.test(modelId);
  const visionFlag = Boolean(rawModel?.vision) || input.includes("image") || inferredVision;
  const reasoningFlag = Boolean(rawModel?.reasoning) || inferredReasoning;
  const flags: ModelCapabilityFlags = {
    text: input.length === 0 ? rawModel?.text !== false : input.includes("text"),
    reasoning: reasoningFlag,
    vision: visionFlag,
    image_gen: Boolean(rawModel?.image_gen),
    video_gen: false,
    audio: input.includes("audio"),
    tool_calling: false,
    long_context:
      typeof rawModel?.context_window === "number" && rawModel.context_window >= 128_000,
    structured_output: false,
    coding: false,
    frontend_ui: false,
    zh_tw: false,
    creative_copy: false,
    visual_design: false,
    video_storyboard: false,
    strategy: false,
    fast_cheap: false,
  };
  if (kind === "image") {
    flags.text = false;
    flags.reasoning = false;
    flags.vision = false;
    flags.image_gen = rawModel?.image_gen === false ? false : true;
    flags.visual_design = flags.image_gen;
  } else {
    // 任務傾向：保守家族提示（僅在未有明確標示時補）。
    for (const [capability, pattern] of FAMILY_HINT_PATTERNS) {
      if (!flags[capability] && pattern.test(modelId)) flags[capability] = true;
    }
    flags.visual_design = flags.visual_design || visionFlag;
    flags.video_storyboard = flags.video_storyboard || (visionFlag && reasoningFlag);
    flags.strategy = flags.strategy || reasoningFlag;
    flags.long_context =
      flags.long_context ||
      (typeof rawModel?.context_window === "number" && rawModel.context_window >= 128_000);
  }
  // 自訂／供應商明確標示的能力標籤（SSOT §9.4：允許補上，不偽造驗證）。
  if (Array.isArray(rawModel?.capabilities)) {
    for (const label of rawModel.capabilities) {
      if (typeof label === "string" && label.trim()) flags[label.trim()] = true;
    }
  }
  return flags;
}

export function capabilitiesList(flags: ModelCapabilityFlags): ProviderModelCapability[] {
  const out: ProviderModelCapability[] = [];
  for (const capability of KNOWN_MODEL_CAPABILITIES) {
    if (flags[capability]) out.push(capability as ProviderModelCapability);
  }
  for (const [label, enabled] of Object.entries(flags)) {
    if (enabled === true && !KNOWN_MODEL_CAPABILITIES.includes(label)) {
      out.push(label as ProviderModelCapability);
    }
  }
  return out;
}

function builtinModelsFor(definition: ProviderDefinition): ProviderModelSeed[] {
  if (definition.kind === "image") return definition.defaultModels ?? [];
  const merged = new Map<string, ProviderModelSeed>();
  try {
    const rawModels = getModels(definition.id as any) as unknown as Array<Record<string, any>>;
    if (Array.isArray(rawModels)) {
      for (const model of rawModels) {
        const id = String(model.id);
        merged.set(id, {
          id,
          name: typeof model.name === "string" ? model.name : id,
          ...(Array.isArray(model.input) ? { input: model.input } : {}),
          ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
          ...(typeof model.contextWindow === "number" ? { context_window: model.contextWindow } : {}),
          ...(typeof model.maxTokens === "number" ? { max_tokens: model.maxTokens } : {}),
        } as ProviderModelSeed);
      }
    }
  } catch {
    // ignore unknown pi-ai provider
  }
  for (const seed of definition.defaultModels ?? []) {
    const existing = merged.get(seed.id);
    if (!existing) {
      merged.set(seed.id, seed);
      continue;
    }
    merged.set(seed.id, {
      ...existing,
      ...(seed.name ? { name: seed.name } : {}),
      ...(seed.vision === true ? { vision: true } : {}),
      ...(seed.reasoning === true ? { reasoning: true } : {}),
      ...(seed.image_gen === true ? { image_gen: true } : {}),
    });
  }
  return [...merged.values()];
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeCustomModels(value: unknown): ProviderModelSeedCache[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isPlainObject)
    .map((item) => ({
      id: String(item.id ?? "").trim(),
      ...(typeof item.name === "string" && item.name.trim() ? { name: item.name.trim() } : {}),
      ...(typeof item.vision === "boolean" ? { vision: item.vision } : {}),
      ...(typeof item.reasoning === "boolean" ? { reasoning: item.reasoning } : {}),
      ...(typeof item.image_gen === "boolean" ? { image_gen: item.image_gen } : {}),
      ...(Array.isArray(item.capabilities)
        ? {
            capabilities: item.capabilities
              .filter((label): label is string => typeof label === "string" && label.trim().length > 0)
              .map((label) => label.trim()),
          }
        : {}),
      ...(typeof item.context_window === "number" && Number.isFinite(item.context_window)
        ? { context_window: item.context_window }
        : {}),
      ...(typeof item.max_tokens === "number" && Number.isFinite(item.max_tokens)
        ? { max_tokens: item.max_tokens }
        : {}),
    }))
    .filter((item) => item.id);
}

function readProviderUserConfig(parsed: Record<string, any>, providerId: string): Record<string, any> {
  const providers = isPlainObject(parsed.providers) ? parsed.providers : {};
  return isPlainObject(providers[providerId]) ? providers[providerId] : {};
}

function refreshStrategyForApi(api: unknown): ProviderDefinition["refreshStrategy"] {
  const value = typeof api === "string" ? api : "";
  if (value === "anthropic-messages") return "anthropic_models";
  if (value === "google-generative-ai") return "google_models";
  if (value === "openai-completions" || value === "openai-responses") return "openai_models";
  return "none";
}

/** 由設定檔內的使用者自訂供應商建立執行期 definition；不是內建目錄的一部分。 */
export function customProviderDefinition(
  providerId: string,
  userConfig: Record<string, any>,
): ProviderDefinition {
  const api = typeof userConfig.api === "string" ? userConfig.api : "openai-completions";
  const kind = userConfig.kind === "image" ? "image" : "llm";
  return {
    id: providerId,
    name:
      typeof userConfig.displayName === "string" && userConfig.displayName.trim()
        ? userConfig.displayName.trim()
        : typeof userConfig.display_name === "string" && userConfig.display_name.trim()
          ? userConfig.display_name.trim()
          : providerId,
    kind,
    api,
    ...(typeof userConfig.baseUrl === "string" && userConfig.baseUrl.trim()
      ? { baseUrl: userConfig.baseUrl.trim() }
      : {}),
    envVars: [],
    refreshStrategy: refreshStrategyForApi(api),
    supportsRefresh: api !== undefined,
    requiresApiKey: userConfig.requiresApiKey === false ? false : true,
  };
}

/** 內建定義或已在設定檔中的自訂供應商。 */
export function resolveProviderDefinition(
  providerId: string,
  options: ProviderCenterOptions = {},
): ProviderDefinition | undefined {
  const builtin = getProviderDefinition(providerId);
  if (builtin) return builtin;
  try {
    const parsed = parseConfigObject(readConfigRaw(options).raw);
    const userConfig = readProviderUserConfig(parsed, providerId);
    if (Object.keys(userConfig).length === 0) return undefined;
    return customProviderDefinition(providerId, userConfig);
  } catch {
    return undefined;
  }
}

export function providerExists(providerId: string, options: ProviderCenterOptions = {}): boolean {
  return resolveProviderDefinition(providerId, options) !== undefined;
}

export function configuredCustomProviderIds(parsed: Record<string, any>): string[] {
  const providers = isPlainObject(parsed.providers) ? parsed.providers : {};
  const builtinIds = new Set(BUILTIN_PROVIDERS.map((item) => item.id));
  return Object.keys(providers).filter(
    (id) => !builtinIds.has(id) && isPlainObject(providers[id]),
  );
}

function buildModelsForProvider(
  definition: ProviderDefinition,
  userConfig: Record<string, any>,
  cacheEntry: ModelCatalogCacheProvider | undefined,
): ProviderModelView[] {
  const map = new Map<
    string,
    { raw: ProviderModelSeedCache; source: string }
  >();
  // 內建目錄只作 metadata／能力推斷，不再自動當成已啟用的可選清單。
  // 只有使用者透過 live fetch（已驗證憑證）或手動新增並勾選的模型才會 visible／enabled。
  for (const model of builtinModelsFor(definition)) {
    map.set(model.id, {
      raw: {
        id: model.id,
        ...(model.name ? { name: model.name } : {}),
        ...(model.vision !== undefined ? { vision: model.vision } : {}),
        ...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
        ...(model.image_gen !== undefined ? { image_gen: model.image_gen } : {}),
        ...((model as any).input ? { input: (model as any).input } : {}),
        ...((model as any).context_window ? { context_window: (model as any).context_window } : {}),
        ...((model as any).max_tokens ? { max_tokens: (model as any).max_tokens } : {}),
      } as ProviderModelSeedCache,
      source: "builtin",
    });
  }
  const visibleIds = stringArray(userConfig.visible_models) ?? [];
  for (const id of visibleIds) {
    if (!map.has(id)) {
      map.set(id, {
        raw: { id, name: id } as ProviderModelSeedCache,
        source: "configured",
      });
    }
  }
  for (const model of cacheEntry?.models ?? []) {
    const existing = map.get(model.id);
    map.set(model.id, {
      raw: {
        ...(existing?.raw ?? {}),
        ...model,
        id: model.id,
        name: model.name ?? existing?.raw.name ?? model.id,
      },
      source: model.source ?? "live",
    });
  }
  for (const model of normalizeCustomModels(userConfig.custom_models)) {
    const existing = map.get(model.id);
    map.set(model.id, {
      raw: {
        ...(existing?.raw ?? {}),
        ...model,
        id: model.id,
        name: model.name ?? existing?.raw.name ?? model.id,
      },
      source: "custom",
    });
  }
  const visibleSet = Array.isArray(userConfig.visible_models)
    ? new Set(visibleIds)
    : undefined;
  const hiddenSet = new Set(stringArray(userConfig.hidden_models) ?? []);
  return [...map.values()].map(({ raw, source }) => {
    const flags = inferCapabilities(definition.id, raw as unknown as Record<string, any>);
    const visible = visibleSet
      ? visibleSet.has(raw.id) && !hiddenSet.has(raw.id)
      : (source === "custom" || source === "live") && !hiddenSet.has(raw.id);
    return {
      id: raw.id,
      name: raw.name ?? raw.id,
      source,
      capabilities: capabilitiesList(flags),
      visible,
      ...(typeof raw.context_window === "number" ? { context_window: raw.context_window } : {}),
      ...(typeof raw.max_tokens === "number" ? { max_tokens: raw.max_tokens } : {}),
    };
  });
}

function normalizeImageProviderId(adapter: unknown): string {
  const value = typeof adapter === "string" ? adapter.trim().toLowerCase() : "";
  if (value === "minimax" || value === "image-minimax" || value === "minimax-cn") return "image-minimax";
  if (value === "nanobanana" || value === "image-nanobanana" || value === "gemini") return "image-nanobanana";
  if (value === "comfyui" || value === "image-comfyui") return "image-comfyui";
  if (value === "mock" || value === "image-mock") return "image-mock";
  return value;
}

function findModelCapabilities(
  providerItems: ProviderSnapshotItem[],
  providerId: string,
  modelId: string,
): ProviderModelCapability[] {
  const provider = providerItems.find((item) => item.id === providerId);
  const model = provider?.models.find((item) => item.id === modelId);
  if (model) return model.capabilities;
  try {
    const found = getModel(providerId as any, modelId as any) as unknown as
      | Record<string, any>
      | undefined;
    if (found) return capabilitiesList(inferCapabilities(providerId, found));
  } catch {
    // ignore
  }
  return [];
}

function credentialReadyFor(
  providerId: string,
  options: ProviderCenterOptions,
): { ready: boolean; status: ReturnType<typeof toCredentialStatus> } {
  const resolved = resolveProviderApiKey(providerId, {
    credentialsPath: options.credentialsPath,
    ...(options.env ? { env: options.env } : {}),
  });
  const status = toCredentialStatus(resolved);
  const definition = resolveProviderDefinition(providerId, options);
  return {
    ready: status.configured || definition?.requiresApiKey === false,
    status,
  };
}

/** AI 工作區助理模型檢視（SSOT §9.3）：獨立全域 binding，不是角色槽位 alias。 */
export function buildAssistantModelView(
  parsed: Record<string, any>,
  providerItems: ProviderSnapshotItem[],
  options: ProviderCenterOptions,
): import("../../shared/types").AssistantModelBindingView {
  const binding = normalizeModelBinding(parsed.assistant_model);
  if (!binding) {
    return {
      slot: "assistant",
      label: "AI 工作區助理模型",
      description: "右側 AI 工作區助理專用；與角色執行模型完全分離（SSOT §9.3）。",
      provider: "",
      model: "",
      thinking: "off",
      configured: false,
      credential_ready: false,
      vision_ready: false,
      capabilities: [],
    };
  }
  const credential = credentialReadyFor(binding.provider, options);
  const capabilities = findModelCapabilities(providerItems, binding.provider, binding.model);
  return {
    slot: "assistant",
    label: "AI 工作區助理模型",
    description: "右側 AI 工作區助理專用；與角色執行模型完全分離（SSOT §9.3）。",
    provider: binding.provider,
    model: binding.model,
    thinking: binding.thinking ?? "off",
    ...(binding.max_tokens !== undefined ? { max_tokens: binding.max_tokens } : {}),
    configured: true,
    credential_ready: credential.ready,
    vision_ready: capabilities.includes("vision"),
    capabilities,
  };
}

export function buildProviderCenterSnapshot(
  options: ProviderCenterOptions = {},
): ProviderCenterSnapshot {
  const configRead = readConfigRaw(options);
  const parsed = parseConfigObject(configRead.raw);
  const cache = loadModelCatalogCache(options.modelCatalogCachePath, options.env);
  const providers: ProviderSnapshotItem[] = [];

  const definitions: ProviderDefinition[] = [...listProviderDefinitions()];
  for (const customId of configuredCustomProviderIds(parsed)) {
    definitions.push(customProviderDefinition(customId, readProviderUserConfig(parsed, customId)));
  }
  for (const definition of definitions) {
    const userConfig = readProviderUserConfig(parsed, definition.id);
    const configured = Object.keys(userConfig).length > 0;
    const displayName =
      typeof userConfig.displayName === "string" && userConfig.displayName.trim()
        ? userConfig.displayName.trim()
        : typeof userConfig.display_name === "string" && userConfig.display_name.trim()
          ? userConfig.display_name.trim()
          : definition.name;
    const cacheEntry = cache.providers[definition.id];
    const models = buildModelsForProvider(definition, userConfig, cacheEntry);
    const credentials = credentialReadyFor(definition.id, options);
    const baseUrl =
      typeof userConfig.baseUrl === "string" && userConfig.baseUrl.trim()
        ? userConfig.baseUrl.trim()
        : definition.baseUrl;
    const api =
      typeof userConfig.api === "string" && userConfig.api.trim()
        ? userConfig.api.trim()
        : definition.api;
    const region =
      typeof userConfig.region === "string" && userConfig.region.trim()
        ? userConfig.region.trim()
        : definition.region;
    const enabled = userConfig.enabled === false ? false : true;
    providers.push({
      id: definition.id,
      name: displayName,
      display_name: displayName,
      kind: definition.kind,
      ...(api ? { api } : {}),
      ...(baseUrl ? { base_url: baseUrl } : {}),
      ...(region ? { region } : {}),
      env_vars: [...definition.envVars],
      enabled,
      configured,
      is_custom: getProviderDefinition(definition.id) === undefined,
      supports_refresh: definition.supportsRefresh,
      refresh_strategy: definition.refreshStrategy,
      models,
      last_refreshed_at: cacheEntry?.last_refreshed_at ?? null,
      enabled_count: models.filter((model) => model.visible).length,
      total_count: models.length,
      credential: credentials.status,
      requires_api_key: definition.requiresApiKey,
      ...(definition.notes ? { notes: definition.notes } : {}),
    });
  }

  const modelAliases = isPlainObject(parsed.model_aliases) ? parsed.model_aliases : {};
  const llmSlots: ModelSlotBinding[] = MODEL_SLOT_DEFINITIONS.map((slotDef) => {
    let entry: Record<string, any> | undefined;
    let matchedAlias = slotDef.slot;
    for (const alias of slotDef.compatible_aliases) {
      if (isPlainObject(modelAliases[alias])) {
        entry = modelAliases[alias] as Record<string, any>;
        matchedAlias = alias;
        break;
      }
    }
    const provider = typeof entry?.provider === "string" ? entry.provider : "";
    const model = typeof entry?.model === "string" ? entry.model : "";
    const thinking = typeof entry?.thinking === "string" ? entry.thinking : "off";
    const maxTokens =
      typeof entry?.max_tokens === "number" ? entry.max_tokens : undefined;
    const credential = provider ? credentialReadyFor(provider, options) : { ready: false };
    const capabilities = provider && model
      ? findModelCapabilities(providers, provider, model)
      : [];
    return {
      slot: slotDef.slot,
      label: slotDef.label,
      description: slotDef.description,
      provider,
      model,
      thinking,
      ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
      compatible_aliases: slotDef.compatible_aliases,
      credential_ready: credential.ready,
      vision_ready: capabilities.includes("vision"),
      ...(matchedAlias !== slotDef.slot ? { matched_alias: matchedAlias } : {}),
    } as ModelSlotBinding;
  });

  const assistantModel = buildAssistantModelView(parsed, providers, options);

  const configuredAdapter =
    typeof parsed.image_adapter === "string" && parsed.image_adapter.trim()
      ? parsed.image_adapter.trim()
      : "image-mock";
  const imageProviderId = normalizeImageProviderId(configuredAdapter) || "image-mock";
  const imageDefinition = getProviderDefinition(imageProviderId);
  const configuredImageModel =
    typeof parsed.image_model === "string" && parsed.image_model.trim()
      ? parsed.image_model.trim()
      : undefined;
  const imageModel =
    configuredImageModel ??
    imageDefinition?.defaultModels?.[0]?.id ??
    "mock-gradient";
  const imageCredential = credentialReadyFor(imageProviderId, options);
  const imageSlot: ImageSlotBinding = {
    adapter: configuredAdapter,
    model: imageModel,
    provider_id: imageProviderId,
    credential_ready: imageCredential.ready,
  };

  const enabledLlmModels: EnabledModelOption[] = [];
  const enabledImageModels: EnabledModelOption[] = [];
  for (const provider of providers) {
    if (!provider.enabled || !provider.configured) continue;
    for (const model of provider.models) {
      if (!model.visible) continue;
      const option: EnabledModelOption = {
        provider: provider.id,
        model: model.id,
        label: `${provider.name} / ${model.name}`,
        capabilities: model.capabilities,
        credential_ready: provider.credential.configured || !provider.requires_api_key,
        ...(provider.region ? { region: provider.region } : {}),
      };
      if (provider.kind === "llm") enabledLlmModels.push(option);
      else enabledImageModels.push(option);
    }
  }

  return {
    config_path: configRead.path,
    config_sha256: sha256Text(configRead.raw),
    credentials_path_hint: resolveCredentialsPath(options.credentialsPath),
    providers,
    llm_slots: llmSlots,
    assistant_model: assistantModel,
    image_slot: imageSlot,
    enabled_llm_models: enabledLlmModels,
    enabled_image_models: enabledImageModels,
  };
}

export function getProviderCenterSnapshot(options: ProviderCenterOptions = {}): ProviderCenterSnapshot {
  return buildProviderCenterSnapshot(options);
}

function configResponseSnapshot(
  options: ProviderCenterOptions,
  afterRaw: string,
): ProviderCenterSnapshot {
  const snapshot = buildProviderCenterSnapshot(options);
  return { ...snapshot, config_sha256: sha256Text(afterRaw) };
}

function mutateCatalogConfig(
  options: ProviderCenterOptions,
  expectedSha256: string | undefined,
  mutate: (doc: Parameters<typeof updateYamlPreservingComments>[1] extends (doc: infer D) => void ? D : never) => void,
): { rawBefore: string; rawAfter: string } {
  const read = readConfigRaw(options);
  if (expectedSha256 !== undefined) {
    assertExpectedSha256(read.raw, expectedSha256, "mkt.config.local.yaml");
  }
  const rawAfter = updateYamlPreservingComments(read.raw, (doc) => mutate(doc as any));
  const finalRaw = rawAfter.endsWith("\n") ? rawAfter : `${rawAfter}\n`;
  writeTextAtomic(read.path, finalRaw);
  return { rawBefore: read.raw, rawAfter: finalRaw };
}

export function updateProviderConfig(
  providerId: string,
  payload: ProviderUpdatePayload,
  options: ProviderCenterOptions = {},
): { config_sha256: string; snapshot: ProviderCenterSnapshot } {
  const definition = resolveProviderDefinition(providerId, options);
  if (!definition) throw new Error(`未知供應商：${providerId}`);
  const read = readConfigRaw(options);
  const parsed = parseConfigObject(read.raw);
  const existing = readProviderUserConfig(parsed, providerId);
  const next: Record<string, any> = { ...existing };
  if (payload.enabled !== undefined) next.enabled = Boolean(payload.enabled);
  if (payload.display_name !== undefined) {
    const clean = String(payload.display_name).trim();
    if (!clean) delete next.displayName;
    else next.displayName = clean;
  }
  if (payload.base_url !== undefined) {
    if (payload.base_url === null || String(payload.base_url).trim() === "") delete next.baseUrl;
    else next.baseUrl = String(payload.base_url).trim();
  }
  if (payload.api !== undefined) {
    if (payload.api === null || String(payload.api).trim() === "") delete next.api;
    else next.api = String(payload.api).trim();
  }
  if (payload.region !== undefined) {
    const region = String(payload.region).trim();
    if (!region) delete next.region;
    else next.region = region;
  }
  if (payload.visible_models === null) {
    delete next.visible_models;
  } else if (payload.visible_models !== undefined) {
    next.visible_models = stringArray(payload.visible_models) ?? [];
  }
  if (payload.hidden_models !== undefined) {
    next.hidden_models = stringArray(payload.hidden_models) ?? [];
  }
  if (payload.custom_models !== undefined) {
    const customModels = normalizeCustomModels(payload.custom_models);
    next.custom_models = customModels;
    const prevCustomIds = new Set(normalizeCustomModels(existing.custom_models).map((m) => m.id));
    const addedCustomIds = customModels
      .map((m) => m.id)
      .filter((id) => !prevCustomIds.has(id));
    if (addedCustomIds.length > 0) {
      if (Array.isArray(next.hidden_models)) {
        const addedSet = new Set(addedCustomIds);
        next.hidden_models = (stringArray(next.hidden_models) ?? []).filter(
          (id) => !addedSet.has(id),
        );
      }
      if (Array.isArray(next.visible_models)) {
        const visible = stringArray(next.visible_models) ?? [];
        const visibleSet = new Set(visible);
        for (const id of addedCustomIds) {
          if (!visibleSet.has(id)) {
            visible.push(id);
            visibleSet.add(id);
          }
        }
        next.visible_models = visible;
      }
    }
  }
  const { rawAfter } = mutateCatalogConfig(options, payload.expected_sha256, (doc) => {
    if (Object.keys(next).length === 0) {
      if (doc.hasIn(["providers", providerId])) doc.deleteIn(["providers", providerId]);
    } else {
      doc.setIn(["providers", providerId], next);
    }
  });
  return {
    config_sha256: sha256Text(rawAfter),
    snapshot: configResponseSnapshot(options, rawAfter),
  };
}

export function resetProviderConfig(
  providerId: string,
  payload: { expected_sha256?: string; clear_api_key?: boolean } = {},
  options: ProviderCenterOptions = {},
): { config_sha256: string; snapshot: ProviderCenterSnapshot } {
  const definition = resolveProviderDefinition(providerId, options);
  if (!definition) throw new Error(`未知供應商：${providerId}`);
  const { rawAfter } = mutateCatalogConfig(options, payload.expected_sha256, (doc) => {
    if (doc.hasIn(["providers", providerId])) doc.deleteIn(["providers", providerId]);
  });
  // /logout：同時移除該供應商的 live model cache，避免重新加入時自動出現舊模型清單。
  const cache = loadModelCatalogCache(options.modelCatalogCachePath, options.env);
  if (Object.prototype.hasOwnProperty.call(cache.providers, providerId)) {
    const nextProviders = { ...cache.providers };
    delete nextProviders[providerId];
    saveModelCatalogCache(
      { version: cache.version, providers: nextProviders },
      options.modelCatalogCachePath,
      options.env,
    );
  }
  return {
    config_sha256: sha256Text(rawAfter),
    snapshot: configResponseSnapshot(options, rawAfter),
  };
}

export function updateModelSlots(
  payload: ModelSlotsUpdatePayload,
  options: ProviderCenterOptions = {},
): { config_sha256: string; snapshot: ProviderCenterSnapshot } {
  const read = readConfigRaw(options);
  const parsed = parseConfigObject(read.raw);
  const existingAliases = isPlainObject(parsed.model_aliases) ? parsed.model_aliases : {};
  const updates = new Map<string, Record<string, any>>();
  const rawSlots = payload.llm_slots;
  const entries: Array<{ slot: string; item: Record<string, any> }> = [];
  if (Array.isArray(rawSlots)) {
    rawSlots.forEach((item, index) => {
      if (!isPlainObject(item)) return;
      const slot = typeof item.slot === "string" ? item.slot : String(index);
      entries.push({ slot, item });
    });
  } else if (isPlainObject(rawSlots)) {
    for (const [slot, item] of Object.entries(rawSlots)) {
      if (isPlainObject(item)) entries.push({ slot, item });
    }
  }
  for (const { slot, item } of entries) {
    const definition = MODEL_SLOT_DEFINITIONS.find(
      (candidate) =>
        candidate.slot === slot || candidate.compatible_aliases.includes(slot),
    );
    if (!definition) {
      throw new ValidationError(`未知模型槽位：${slot}`);
    }
    const provider = typeof item.provider === "string" ? item.provider.trim() : "";
    const model = typeof item.model === "string" ? item.model.trim() : "";
    if (!provider || !model) {
      throw new ValidationError(`槽位 ${definition.slot} 需要 provider 與 model`);
    }
    for (const alias of definition.compatible_aliases) {
      const previous = isPlainObject(existingAliases[alias]) ? existingAliases[alias] : {};
      updates.set(alias, {
        ...previous,
        provider,
        model,
        ...(typeof item.thinking === "string" ? { thinking: item.thinking } : {}),
        ...(typeof item.max_tokens === "number" ? { max_tokens: item.max_tokens } : {}),
      });
    }
  }
  const imageSlot = isPlainObject(payload.image_slot)
    ? (payload.image_slot as ImageSlotUpdateItem)
    : undefined;
  const assistantSlot = isPlainObject(payload.assistant_model)
    ? normalizeModelBinding(payload.assistant_model)
    : undefined;
  if (isPlainObject(payload.assistant_model) && !assistantSlot) {
    throw new ValidationError("assistant_model 需要非空 provider 與 model");
  }
  if (updates.size === 0 && !imageSlot && !assistantSlot) {
    throw new ValidationError("沒有可更新的槽位");
  }
  const { rawAfter } = mutateCatalogConfig(options, payload.expected_sha256, (doc) => {
    for (const [alias, value] of updates) {
      doc.setIn(["model_aliases", alias], value);
    }
    if (assistantSlot) {
      doc.set("assistant_model", {
        provider: assistantSlot.provider,
        model: assistantSlot.model,
        ...(assistantSlot.thinking ? { thinking: assistantSlot.thinking } : {}),
        ...(assistantSlot.max_tokens !== undefined ? { max_tokens: assistantSlot.max_tokens } : {}),
      });
    }
    if (imageSlot) {
      const adapter = typeof imageSlot.adapter === "string" ? imageSlot.adapter.trim() : "";
      if (adapter) doc.set("image_adapter", adapter);
      if (typeof imageSlot.model === "string" && imageSlot.model.trim()) {
        doc.set("image_model", imageSlot.model.trim());
      }
    }
  });
  return {
    config_sha256: sha256Text(rawAfter),
    snapshot: configResponseSnapshot(options, rawAfter),
  };
}

function parseLiveModels(providerId: string, payload: unknown): ProviderModelSeedCache[] {
  const out: ProviderModelSeedCache[] = [];
  const seen = new Set<string>();
  const push = (id: unknown, name?: unknown) => {
    const cleanId = typeof id === "string" ? id.trim() : "";
    if (!cleanId || seen.has(cleanId)) return;
    seen.add(cleanId);
    out.push({
      id: cleanId,
      name: typeof name === "string" && name.trim() ? name.trim() : cleanId,
    });
  };
  if (!payload || typeof payload !== "object") return out;
  const obj = payload as Record<string, any>;
  const list = Array.isArray(obj.data)
    ? obj.data
    : Array.isArray(obj.models)
      ? obj.models
      : Array.isArray(payload)
        ? payload
        : [];
  for (const item of list) {
    if (typeof item === "string") {
      push(item);
      continue;
    }
    if (!isPlainObject(item)) continue;
    let id = item.id ?? item.name ?? item.model;
    if (typeof id === "string" && id.startsWith("models/")) id = id.slice("models/".length);
    const name = item.display_name ?? item.displayName ?? item.name ?? item.id;
    push(id, name);
  }
  return out;
}

function refreshUrlAndHeaders(
  definition: ProviderDefinition,
  baseUrl: string,
  apiKey: string | undefined,
): { url: string; headers: Record<string, string> } | undefined {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (definition.refreshStrategy === "openai_models") {
    return {
      url: `${trimmed}/models`,
      headers: {
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
    };
  }
  if (definition.refreshStrategy === "anthropic_models") {
    const url = trimmed.endsWith("/v1") ? `${trimmed}/models` : `${trimmed}/v1/models`;
    return {
      url,
      headers: {
        ...(apiKey ? { "x-api-key": apiKey } : {}),
        "anthropic-version": "2023-06-01",
      },
    };
  }
  if (definition.refreshStrategy === "google_models") {
    return {
      url: `${trimmed}/models${apiKey ? `?key=${encodeURIComponent(apiKey)}` : ""}`,
      headers: {},
    };
  }
  return undefined;
}

export interface ProbeProviderModelsInput {
  provider_id?: string;
  display_name?: string;
  api?: string;
  base_url?: string;
  api_key?: string;
  kind?: "llm" | "image";
}

export interface ProbeProviderModelsResult {
  refresh_mode: "live_api" | "catalog_fallback";
  message: string;
  models: ProviderModelSeedCache[];
}

/** 用表單目前的 URL／協定／金鑰向端點查詢可用模型，不先寫入設定。 */
export async function probeProviderModels(
  input: ProbeProviderModelsInput,
  options: ProviderRefreshOptions = {},
): Promise<ProbeProviderModelsResult> {
  const providerId = input.provider_id?.trim() || "custom";
  const baseUrl = (input.base_url ?? "").trim();
  if (!baseUrl) {
    return { refresh_mode: "catalog_fallback", message: "請先填入 API URL。", models: [] };
  }
  let apiKey = input.api_key?.trim();
  if (!apiKey && input.provider_id) {
    const resolved = resolveProviderApiKey(input.provider_id, {
      credentialsPath: options.credentialsPath,
      ...(options.env ? { env: options.env } : {}),
    });
    apiKey = resolved.apiKey;
  }
  const api = input.api?.trim() || "openai-completions";
  const definition = customProviderDefinition(providerId, {
    api,
    baseUrl,
    kind: input.kind === "image" ? "image" : "llm",
    requiresApiKey: input.kind === "image" ? false : true,
  });
  const live = refreshUrlAndHeaders(definition, baseUrl, apiKey);
  if (!live) {
    return {
      refresh_mode: "catalog_fallback",
      message: "此 API 類型不支援自動取得模型，請手動新增模型。",
      models: [],
    };
  }
  const fetcher = options.providerModelFetcher ?? fetch;
  try {
    const response = await fetcher(live.url, { method: "GET", headers: live.headers });
    if (response.status === 401 || response.status === 403) {
      return { refresh_mode: "catalog_fallback", message: "API Key 無效或已過期，請重新確認。", models: [] };
    }
    if (response.status === 404 || response.status === 405) {
      return { refresh_mode: "catalog_fallback", message: "此端點沒有模型清單，請手動新增模型。", models: [] };
    }
    if (!response.ok) {
      return { refresh_mode: "catalog_fallback", message: `端點暫時無法查詢（HTTP ${response.status}），請手動新增模型。`, models: [] };
    }
    const payload = await response.json();
    const models = parseLiveModels(providerId, payload);
    if (models.length === 0) {
      return { refresh_mode: "catalog_fallback", message: "端點沒有回傳模型，請手動新增模型。", models: [] };
    }
    return { refresh_mode: "live_api", message: `取得 ${models.length} 個可用模型。`, models };
  } catch (error) {
    return {
      refresh_mode: "catalog_fallback",
      message: sanitizeErrorMessage(
        `查詢模型失敗：${error instanceof Error ? error.message : String(error)}`,
      ),
      models: [],
    };
  }
}

export interface CreateCustomProviderPayload {
  id?: string;
  display_name: string;
  api?: string;
  base_url: string;
  api_key?: string;
  requires_api_key?: boolean;
  models: ProviderCustomModelInput[];
  expected_sha256?: string;
}

export function createCustomProvider(
  payload: CreateCustomProviderPayload,
  options: ProviderCenterOptions = {},
): { provider_id: string; config_sha256: string; snapshot: ProviderCenterSnapshot } {
  const displayName = payload.display_name?.trim() ?? "";
  if (!displayName) throw new ValidationError("請填寫供應商名稱");
  const baseUrl = payload.base_url?.trim() ?? "";
  if (!/^https?:\/\//i.test(baseUrl)) throw new ValidationError("請填寫有效的 API URL");
  let providerId = payload.id?.trim().toLowerCase() || "";
  if (!providerId) {
    const slug = displayName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32);
    providerId = `custom-${slug || "api"}`;
  }
  if (!/^[a-z][a-z0-9-]{1,40}$/.test(providerId)) {
    throw new ValidationError("供應商識別碼格式無效");
  }
  const read = readConfigRaw(options);
  const parsed = parseConfigObject(read.raw);
  const existingProviders = isPlainObject(parsed.providers) ? parsed.providers : {};
  if (getProviderDefinition(providerId) || Object.prototype.hasOwnProperty.call(existingProviders, providerId)) {
    if (!providerId.startsWith("custom-")) {
      throw new ValidationError("此供應商識別碼已被使用");
    }
    // 產生 slug 時若撞名，加上後綴避免覆蓋既有自訂供應商。
    let suffix = 2;
    let candidate = `${providerId}-${suffix}`;
    while (Object.prototype.hasOwnProperty.call(existingProviders, candidate)) {
      suffix += 1;
      candidate = `${providerId}-${suffix}`;
    }
    providerId = candidate;
  }
  const models = normalizeCustomModels(payload.models);
  if (models.length === 0) throw new ValidationError("請至少加入一個模型");
  const api = payload.api?.trim() || "openai-completions";
  const requiresApiKey = payload.requires_api_key !== false;
  const { rawAfter } = mutateCatalogConfig(options, payload.expected_sha256, (doc) => {
    doc.setIn(["providers", providerId], {
      kind: "llm",
      displayName,
      api,
      baseUrl,
      enabled: true,
      requiresApiKey,
      custom_models: models,
      visible_models: models.map((model) => model.id),
    });
  });
  return {
    provider_id: providerId,
    config_sha256: sha256Text(rawAfter),
    snapshot: configResponseSnapshot(options, rawAfter),
  };
}

export async function refreshProviderModels(
  providerId: string,
  options: ProviderRefreshOptions = {},
): Promise<ProviderRefreshResponse> {
  const definition = resolveProviderDefinition(providerId, options);
  if (!definition) throw new Error(`未知供應商：${providerId}`);
  const read = readConfigRaw(options);
  const parsed = parseConfigObject(read.raw);
  const userConfig = readProviderUserConfig(parsed, providerId);
  const baseUrl =
    typeof userConfig.baseUrl === "string" && userConfig.baseUrl.trim()
      ? userConfig.baseUrl.trim()
      : definition.baseUrl ?? "";
  const resolved = resolveProviderApiKey(providerId, {
    credentialsPath: options.credentialsPath,
    ...(options.env ? { env: options.env } : {}),
    ...(typeof userConfig.region === "string" ? { region: userConfig.region } : {}),
  });
  const apiKey = resolved.apiKey;
  const credential = toCredentialStatus(resolved);
  const fallback = (message: string): ProviderRefreshResponse => {
    const snapshot = buildProviderCenterSnapshot(options);
    const provider = snapshot.providers.find((item) => item.id === providerId);
    return {
      provider_id: providerId,
      refresh_mode: "catalog_fallback",
      message,
      added_count: 0,
      models: provider?.models ?? [],
      snapshot,
    };
  };
  const live = refreshUrlAndHeaders(definition, baseUrl, apiKey);
  const requiresKey = definition.requiresApiKey;
  if (!definition.supportsRefresh || !live) {
    return fallback("此供應商不支援線上模型列表，請手動新增模型。");
  }
  if (requiresKey && !apiKey) {
    return fallback("尚未設定 API 金鑰；未取得可用模型清單。");
  }
  const fetcher = options.providerModelFetcher ?? fetch;
  let response: Response | undefined;
  try {
    response = await fetcher(live.url, { method: "GET", headers: live.headers });
  } catch (error) {
    return fallback(
      sanitizeErrorMessage(
        `線上模型列表連線失敗：${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
  const status = response.status;
  if (status === 401 || status === 403) {
    let detail = "";
    try {
      detail = await response.text();
    } catch {
      detail = "";
    }
    throw new Error(
      sanitizeErrorMessage(
        `刷新模型列表失敗：HTTP ${status}${detail ? `（${detail}）` : ""}`,
      ),
    );
  }
  if (status === 404 || status === 405) {
    return fallback("此供應商沒有可用的 /models 端點，請手動新增模型。");
  }
  if (status < 200 || status >= 300) {
    return fallback(`線上模型列表暫時不可用（HTTP ${status}），請稍後再試或手動新增模型。`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return fallback("線上模型列表回應無法解析，請稍後再試或手動新增模型。");
  }
  const liveModels = parseLiveModels(providerId, payload);
  if (liveModels.length === 0) {
    return fallback("線上模型列表為空，請手動新增模型。");
  }

  const cache = loadModelCatalogCache(options.modelCatalogCachePath, options.env);
  const builtinIds = new Set(builtinModelsFor(definition).map((model) => model.id));
  const previousIds = new Set((cache.providers[providerId]?.models ?? []).map((model) => model.id));
  const customIds = new Set(normalizeCustomModels(userConfig.custom_models).map((model) => model.id));
  const addedCount = liveModels.filter(
    (model) => !builtinIds.has(model.id) && !previousIds.has(model.id) && !customIds.has(model.id),
  ).length;
  const nowIso =
    (options.now instanceof Date
      ? options.now.toISOString()
      : typeof options.now === "string"
        ? new Date(options.now).toISOString()
        : new Date().toISOString());
  const nextCache: ModelCatalogCache = {
    version: 1,
    providers: {
      ...cache.providers,
      [providerId]: {
        models: liveModels,
        last_refreshed_at: nowIso,
      },
    },
  };
  saveModelCatalogCache(nextCache, options.modelCatalogCachePath, options.env);
  const snapshot = buildProviderCenterSnapshot(options);
  const provider = snapshot.providers.find((item) => item.id === providerId);
  return {
    provider_id: providerId,
    refresh_mode: "live_api",
    message: `已刷新 ${providerId} 模型列表（新增 ${addedCount} 個模型）`,
    added_count: addedCount,
    models: provider?.models ?? [],
    snapshot,
  };
}

function testProbeModelId(definition: ProviderDefinition, parsed: Record<string, any>): string {
  if (definition.id === "kimi-coding") return "kimi-for-coding";
  const aliases = isPlainObject(parsed.model_aliases) ? parsed.model_aliases : {};
  for (const entry of Object.values(aliases)) {
    if (!isPlainObject(entry)) continue;
    if (entry.provider === definition.id && typeof entry.model === "string" && entry.model.trim()) {
      return entry.model.trim();
    }
  }
  if (definition.id === "image-minimax") {
    if (typeof parsed.image_model === "string" && parsed.image_model.trim()) {
      return parsed.image_model.trim();
    }
    return definition.defaultModels?.[0]?.id ?? "image-01";
  }
  return builtinModelsFor(definition)[0]?.id ?? definition.defaultModels?.[0]?.id ?? "default";
}

function probeErrorMessage(status: number): string {
  if (status === 401 || status === 403) {
    return `金鑰無效或已過期（HTTP ${status}），請前往「Setup → 模型與供應商」更新金鑰後重試。`;
  }
  if (status === 402) {
    return "額度不足或請求超限（HTTP 402），請檢查供應商額度後重試。";
  }
  if (status === 404 || status === 405) {
    return `找不到可用的模型或端點（HTTP ${status}），請確認供應商設定後重試。`;
  }
  if (status === 429) {
    return "請求過於頻繁（HTTP 429），請稍後再試。";
  }
  return `連線失敗（HTTP ${status}），請稍後再試。`;
}

export async function testProviderConnection(
  providerId: string,
  options: ProviderRefreshOptions = {},
): Promise<ProviderTestResponse> {
  const startedAt = Date.now();
  const definition = resolveProviderDefinition(providerId, options);
  if (!definition) throw new Error(`未知供應商：${providerId}`);
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);
  const respond = (
    ok: boolean,
    message: string,
    statusCode?: number,
  ): ProviderTestResponse => ({
    ok,
    provider_id: providerId,
    ...(statusCode !== undefined ? { status_code: statusCode } : {}),
    latency_ms: elapsed(),
    message: sanitizeErrorMessage(message),
  });

  if (providerId === "image-mock") {
    return respond(true, "測試佔位底圖（Mock）已就緒（不需 API 金鑰）。");
  }

  const read = readConfigRaw(options);
  const parsed = parseConfigObject(read.raw);
  const userConfig = readProviderUserConfig(parsed, providerId);
  const baseUrl =
    typeof userConfig.baseUrl === "string" && userConfig.baseUrl.trim()
      ? userConfig.baseUrl.trim()
      : definition.baseUrl ?? "";

  if (providerId === "image-comfyui") {
    const comfyUrl =
      baseUrl ||
      options.env?.COMFYUI_BASE_URL?.trim() ||
      process.env.COMFYUI_BASE_URL?.trim() ||
      "";
    if (!comfyUrl) {
      return respond(false, "尚未設定 ComfyUI Base URL，請於展開卡片填入端點後再測試。");
    }
    try {
      const parsedUrl = new URL(comfyUrl);
      if (!/^https?:$/.test(parsedUrl.protocol)) {
        return respond(false, "ComfyUI Base URL 必須是 http 或 https 端點。");
      }
    } catch {
      return respond(false, "ComfyUI Base URL 格式無效，請填入完整 http(s) 端點。");
    }
    return respond(true, "ComfyUI Base URL 設定有效（本機端點免 API 金鑰）。");
  }

  const resolved = resolveProviderApiKey(providerId, {
    credentialsPath: options.credentialsPath,
    ...(options.env ? { env: options.env } : {}),
    ...(typeof userConfig.region === "string" ? { region: userConfig.region } : {}),
  });
  const apiKey = resolved.apiKey;
  if (definition.requiresApiKey && !apiKey) {
    return respond(
      false,
      `尚未設定 API 金鑰，請於展開卡片填入或設定環境變數（${definition.envVars.join("、") || "無"}）後重試。`,
    );
  }

  const fetcher = options.providerModelFetcher ?? fetch;

  if (definition.supportsRefresh) {
    const live = refreshUrlAndHeaders(definition, baseUrl, apiKey);
    if (!live) {
      return respond(false, "此供應商尚未支援線上連線測試。");
    }
    try {
      const response = await fetcher(live.url, { method: "GET", headers: live.headers });
      const status = response.status;
      if (status >= 200 && status < 300) {
        return respond(true, `連線成功（HTTP ${status}），模型列表端點正常。`, status);
      }
      return respond(false, probeErrorMessage(status), status);
    } catch (error) {
      return respond(
        false,
        `連線失敗：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (
    providerId === "kimi-coding" ||
    providerId === "minimax-cn" ||
    providerId === "minimax" ||
    providerId === "image-minimax"
  ) {
    const model = testProbeModelId(definition, parsed);
    let url: string;
    let headers: Record<string, string>;
    let body: Record<string, unknown>;
    if (providerId === "image-minimax") {
      const region = String(userConfig.region ?? definition.region ?? "cn");
      const endpoint =
        baseUrl ||
        (region === "global"
          ? "https://api.minimax.io/v1/image_generation"
          : "https://api.minimaxi.com/v1/image_generation");
      url = endpoint;
      headers = {
        "content-type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      };
      body = { model, prompt: "ping", max_tokens: 1 };
    } else {
      const trimmed = baseUrl.replace(/\/+$/, "");
      url = trimmed.endsWith("/v1") ? `${trimmed}/messages` : `${trimmed}/v1/messages`;
      headers = {
        "content-type": "application/json",
        "x-api-key": apiKey ?? "",
        "anthropic-version": "2023-06-01",
        ...(providerId === "kimi-coding" ? { "User-Agent": "KimiCLI/1.5" } : {}),
      };
      body = {
        model,
        max_tokens: 1,
        messages: [{ role: "user", content: "ping" }],
      };
    }
    try {
      const response = await fetcher(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      const status = response.status;
      if (status >= 200 && status < 300) {
        return respond(true, `連線成功（HTTP ${status}），金鑰可用且端點回應正常。`, status);
      }
      return respond(false, probeErrorMessage(status), status);
    } catch (error) {
      return respond(
        false,
        `連線失敗：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return respond(false, "此供應商尚未支援連線測試。");
}
