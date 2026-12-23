import type {
  ProviderKind,
  ProviderRefreshStrategy,
} from "../../shared/types";

export interface ProviderModelSeed {
  id: string;
  name?: string;
  vision?: boolean;
  reasoning?: boolean;
  image_gen?: boolean;
}

export interface ProviderDefinition {
  id: string;
  name: string;
  kind: ProviderKind;
  api?: string;
  baseUrl?: string;
  region?: "cn" | "global";
  envVars: string[];
  refreshStrategy: ProviderRefreshStrategy;
  supportsRefresh: boolean;
  requiresApiKey: boolean;
  defaultModels?: ProviderModelSeed[];
  notes?: string;
}

export const BUILTIN_PROVIDERS: ProviderDefinition[] = [
  {
    id: "deepseek",
    name: "DeepSeek",
    kind: "llm",
    api: "openai-completions",
    baseUrl: "https://api.deepseek.com",
    envVars: ["DEEPSEEK_API_KEY"],
    refreshStrategy: "openai_models",
    supportsRefresh: true,
    requiresApiKey: true,
    defaultModels: [
      { id: "deepseek-flash", name: "DeepSeek V4.1 Flash", reasoning: true, vision: true },
      { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", reasoning: true, vision: true },
    ],
  },
  {
    id: "minimax-cn",
    name: "MiniMax（中國站）",
    kind: "llm",
    api: "anthropic-messages",
    baseUrl: "https://api.minimaxi.com/anthropic",
    envVars: ["MINIMAX_CN_API_KEY"],
    refreshStrategy: "pi_catalog",
    supportsRefresh: false,
    requiresApiKey: true,
  },
  {
    id: "minimax",
    name: "MiniMax（國際站）",
    kind: "llm",
    api: "anthropic-messages",
    baseUrl: "https://api.minimax.io/anthropic",
    envVars: ["MINIMAX_API_KEY"],
    refreshStrategy: "pi_catalog",
    supportsRefresh: false,
    requiresApiKey: true,
  },
  {
    id: "kimi-coding",
    name: "Kimi Coding",
    kind: "llm",
    api: "anthropic-messages",
    baseUrl: "https://api.kimi.com/coding",
    envVars: ["KIMI_API_KEY", "KIMI_CODE_API_KEY"],
    refreshStrategy: "pi_catalog",
    supportsRefresh: false,
    requiresApiKey: true,
  },
  {
    id: "moonshotai-cn",
    name: "Moonshot（中國站）",
    kind: "llm",
    api: "openai-completions",
    baseUrl: "https://api.moonshot.cn/v1",
    envVars: ["MOONSHOT_API_KEY"],
    refreshStrategy: "openai_models",
    supportsRefresh: true,
    requiresApiKey: true,
  },
  {
    id: "opencode-go",
    name: "OpenCode Go",
    kind: "llm",
    api: "openai-completions",
    baseUrl: "https://opencode.ai/zen/go/v1",
    envVars: ["OPENCODE_API_KEY", "OPENCODE_GO_API_KEY"],
    refreshStrategy: "openai_models",
    supportsRefresh: true,
    requiresApiKey: true,
  },
  {
    id: "commandcode",
    name: "Command Code",
    kind: "llm",
    api: "openai-completions",
    baseUrl: "https://api.commandcode.ai/provider/v1",
    envVars: ["COMMANDCODE_API_KEY", "COMMAND_CODE_API_KEY"],
    refreshStrategy: "openai_models",
    supportsRefresh: true,
    requiresApiKey: true,
    defaultModels: [
      { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", reasoning: true, vision: true },
      { id: "glm-5.3-flash", name: "GLM-5.3 Flash", reasoning: true },
      { id: "glm-5.3", name: "GLM-5.3", reasoning: true },
    ],
  },
  {
    id: "deepinfra",
    name: "DeepInfra",
    kind: "llm",
    api: "openai-completions",
    baseUrl: "https://api.deepinfra.com/v1/openai",
    envVars: ["DEEPINFRA_API_KEY"],
    refreshStrategy: "openai_models",
    supportsRefresh: true,
    requiresApiKey: true,
    defaultModels: [
      {
        id: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
        name: "DeepSeek-V4.1-Flash-1214",
        reasoning: true,
        vision: true,
      },
    ],
  },
  {
    id: "openrouter",
    name: "OpenRouter（多模型備援）",
    kind: "llm",
    api: "openai-completions",
    baseUrl: "https://openrouter.ai/api/v1",
    envVars: ["OPENROUTER_API_KEY"],
    refreshStrategy: "openai_models",
    supportsRefresh: true,
    requiresApiKey: true,
    notes: "多模型聚合備援閘道；建議於展開後按需開關要顯示的模型。",
  },
  {
    id: "openai",
    name: "OpenAI",
    kind: "llm",
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    envVars: ["OPENAI_API_KEY"],
    refreshStrategy: "openai_models",
    supportsRefresh: true,
    requiresApiKey: true,
  },
  {
    id: "anthropic",
    name: "Anthropic",
    kind: "llm",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    envVars: ["ANTHROPIC_API_KEY"],
    refreshStrategy: "anthropic_models",
    supportsRefresh: true,
    requiresApiKey: true,
  },
  {
    id: "google",
    name: "Google Gemini",
    kind: "llm",
    api: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    refreshStrategy: "google_models",
    supportsRefresh: true,
    requiresApiKey: true,
  },
  {
    id: "custom-openai",
    name: "自訂 OpenAI 相容端點",
    kind: "llm",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:8080/v1",
    envVars: ["CUSTOM_OPENAI_API_KEY"],
    refreshStrategy: "openai_models",
    supportsRefresh: true,
    requiresApiKey: false,
    notes: "本機端點可不填 API Key；若端點需要驗證請於金鑰欄填寫。",
  },
  {
    id: "image-minimax",
    name: "MiniMax 生圖",
    kind: "image",
    region: "cn",
    envVars: ["MINIMAX_CN_API_KEY", "MINIMAX_API_KEY"],
    refreshStrategy: "none",
    supportsRefresh: false,
    requiresApiKey: true,
    defaultModels: [
      { id: "image-01", name: "image-01", image_gen: true },
      { id: "MiniMax-H3-Image", name: "MiniMax-H3-Image", image_gen: true },
    ],
    notes: "支援 cn／global 區域切換；未單獨填寫金鑰時沿用 minimax-cn／minimax 憑證。",
  },
  {
    id: "image-nanobanana",
    name: "Gemini 生圖（NanoBanana）",
    kind: "image",
    envVars: ["GEMINI_API_KEY", "GEMINI_IMAGE_MODEL"],
    refreshStrategy: "none",
    supportsRefresh: false,
    requiresApiKey: true,
    defaultModels: [
      { id: "gemini-2.5-flash-image-preview", name: "gemini-2.5-flash-image-preview", image_gen: true },
    ],
  },
  {
    id: "image-comfyui",
    name: "ComfyUI 本地生圖",
    kind: "image",
    envVars: ["COMFYUI_BASE_URL"],
    refreshStrategy: "none",
    supportsRefresh: false,
    requiresApiKey: false,
    defaultModels: [{ id: "default-workflow", name: "default-workflow", image_gen: true }],
    notes: "以 Base URL 設定端點，不強制 API Key。",
  },
  {
    id: "image-mock",
    name: "測試佔位底圖（Mock）",
    kind: "image",
    envVars: [],
    refreshStrategy: "none",
    supportsRefresh: false,
    requiresApiKey: false,
    defaultModels: [{ id: "mock-gradient", name: "mock-gradient", image_gen: true }],
    notes: "僅供管線測試，非真實生圖。",
  },
];

export function listProviderDefinitions(kind?: ProviderKind): ProviderDefinition[] {
  return kind
    ? BUILTIN_PROVIDERS.filter((provider) => provider.kind === kind)
    : [...BUILTIN_PROVIDERS];
}

export function getProviderDefinition(providerId: string): ProviderDefinition | undefined {
  return BUILTIN_PROVIDERS.find((provider) => provider.id === providerId);
}

export function requireProviderDefinition(providerId: string): ProviderDefinition {
  const definition = getProviderDefinition(providerId);
  if (!definition) throw new Error(`未知供應商：${providerId}`);
  return definition;
}
