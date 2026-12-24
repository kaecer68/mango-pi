/**
 * 模型能力標籤與用途提示（SSOT §9.4）— runtime-neutral pure module。
 *
 * 能力標籤屬「選擇提示」，不代表評測保證；無資料時 UI 顯示「未標示」。
 * 前端（Team / Setup / Harness）共用此檔，避免各寫一套標籤與 fallback 規則。
 */

export interface CapabilityLabel {
  label: string;
  hint: string;
}

export const MODEL_CAPABILITY_LABELS_ZH: Record<string, CapabilityLabel> = {
  text: { label: "文字", hint: "一般文字理解與生成" },
  reasoning: { label: "推理", hint: "多步驟推理與複雜分析" },
  vision: { label: "視覺理解", hint: "看圖、讀圖表與版面品檢" },
  image_gen: { label: "圖像生成", hint: "生成圖片素材" },
  video_gen: { label: "影音生成", hint: "生成影片素材" },
  audio: { label: "音訊", hint: "語音與音訊理解／生成" },
  tool_calling: { label: "工具呼叫", hint: "代理式工具呼叫與函式呼叫" },
  long_context: { label: "長上下文", hint: "適合長文件與大量資料" },
  structured_output: { label: "結構化輸出", hint: "穩定輸出 JSON／Schema 格式" },
  coding: { label: "程式", hint: "程式撰寫與除錯" },
  frontend_ui: { label: "前端介面", hint: "UI 版面與前端程式" },
  zh_tw: { label: "繁體中文", hint: "繁中語感與台灣用語" },
  creative_copy: { label: "創意文案", hint: "廣告文案與創意切角" },
  visual_design: { label: "視覺設計", hint: "美感、配色與設計判斷" },
  video_storyboard: { label: "影音腳本", hint: "分鏡、腳本與敘事節奏" },
  strategy: { label: "策略", hint: "定位、策略與商業分析" },
  fast_cheap: { label: "高速低成本", hint: "大量盤查與低風險快速任務" },
};

/** 外部最新公開模型資訊連結（SSOT §9.4 要求提供）。 */
export const MODEL_INFO_LINKS = {
  huggingface: "https://huggingface.co/models",
  ollama: "https://ollama.com/library",
} as const;

export function huggingFaceSearchUrl(modelId: string): string {
  return `https://huggingface.co/models?search=${encodeURIComponent(modelId)}`;
}

export function ollamaSearchUrl(modelId: string): string {
  return `https://ollama.com/search?q=${encodeURIComponent(modelId)}`;
}

export function capabilityLabelZh(capability: string): CapabilityLabel | undefined {
  return MODEL_CAPABILITY_LABELS_ZH[capability];
}

export interface RoleCapabilitySuggestion {
  /** 必要能力（缺少時 UI 應阻止或強烈提示）。 */
  required: string[];
  /** 建議能力（用途提示）。 */
  suggested: string[];
  hint: string;
}

/**
 * 各角色類型的建議能力（SSOT §9.4「這類角色建議具備什麼能力」）。
 * key 為角色 ref（或前綴比對）；DEFAULT 為後備。
 */
export const ROLE_CAPABILITY_SUGGESTIONS: Record<string, RoleCapabilitySuggestion> = {
  DEFAULT: {
    required: [],
    suggested: ["text", "zh_tw"],
    hint: "一般角色：建議具備文字與繁體中文能力。",
  },
  copywriter: {
    required: [],
    suggested: ["zh_tw", "creative_copy", "text"],
    hint: "文案角色：建議繁體中文與創意文案能力。",
  },
  "pm-macro": {
    required: [],
    suggested: ["reasoning", "strategy", "long_context"],
    hint: "市場研究：建議推理、策略與長上下文能力。",
  },
  "pm-product": {
    required: [],
    suggested: ["reasoning", "strategy"],
    hint: "產品定位：建議推理與策略能力。",
  },
  strategist: {
    required: [],
    suggested: ["reasoning", "strategy", "creative_copy"],
    hint: "策略規劃：建議推理、策略與創意文案能力。",
  },
  "art-director": {
    required: ["vision"],
    suggested: ["visual_design", "creative_copy"],
    hint: "美術設計：必須具備視覺理解；建議視覺設計能力。",
  },
  "video-director": {
    required: ["vision"],
    suggested: ["video_storyboard", "visual_design"],
    hint: "影音導演：必須具備視覺理解；建議影音腳本能力。",
  },
  "site-crawler": {
    required: [],
    suggested: ["long_context", "fast_cheap"],
    hint: "站點盤查：建議長上下文；大量盤查可用高速低成本模型。",
  },
  "distribution-ops": {
    required: [],
    suggested: ["fast_cheap"],
    hint: "分發操作：建議高速低成本模型。",
  },
  "reviewers/vlm-visual-qa": {
    required: ["vision"],
    suggested: [],
    hint: "視覺品檢：必須具備視覺理解能力（硬性限制）。",
  },
  "reviewers/copy-auditor": {
    required: [],
    suggested: ["reasoning", "zh_tw", "creative_copy"],
    hint: "文案審查：建議推理、繁中與創意文案能力。",
  },
};

export function suggestionForRole(roleRef: string): RoleCapabilitySuggestion {
  return (
    ROLE_CAPABILITY_SUGGESTIONS[roleRef] ??
    (roleRef.startsWith("reviewers/")
      ? {
          required: [],
          suggested: ["reasoning", "zh_tw"],
          hint: "審查官：建議推理與繁體中文能力。",
        }
      : ROLE_CAPABILITY_SUGGESTIONS.DEFAULT!)
  );
}
