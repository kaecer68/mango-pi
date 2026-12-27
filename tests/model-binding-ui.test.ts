import { describe, expect, it } from "vitest";
import type {
  EnabledModelOption,
  HarnessAssistantModelView,
  HarnessSnapshotV2,
  ModelSlotBinding,
} from "../shared/types";
import { normalizeModelBinding } from "../shared/model-binding";
import {
  MODEL_INFO_LINKS,
  suggestionForRole,
} from "../shared/model-capabilities";
import {
  ALLOWED_THINKING_VALUES,
  THINKING_OPTIONS,
  assistantViewToBinding,
  bindingSelectionStatus,
  capabilitiesSummary,
  capabilityDetails,
  cleanModelBinding,
  describeCapabilities,
  filterModelOptions,
  findModelOption,
  groupModelOptions,
  modelBindingDetail,
  modelInfoLinks,
  partitionByRequiredCapabilities,
  requiredMissingCapabilities,
  resolveAssistantCurrentModel,
  slotBindingToBinding,
  validateModelBindingForSave,
} from "../ui/web/src/modelBindingUi";
import {
  ASSISTANT_MODEL_SETUP_HREF,
  assistantModelDisplay,
  roleExecutionModelDisplay,
} from "../ui/web/src/harnessRail";

function option(overrides: Partial<EnabledModelOption> & Pick<EnabledModelOption, "provider" | "model">): EnabledModelOption {
  return {
    label: `${overrides.provider} / ${overrides.model}`,
    capabilities: [],
    credential_ready: true,
    ...overrides,
  } as EnabledModelOption;
}

const OPTIONS: EnabledModelOption[] = [
  option({
    provider: "deepseek",
    model: "deepseek-v4.1-flash",
    label: "DeepSeek / V4.1 Flash",
    capabilities: ["text", "zh_tw", "creative_copy"],
    credential_ready: true,
  }),
  option({
    provider: "google",
    model: "gemini-2.5-pro",
    label: "Google / Gemini 2.5 Pro",
    capabilities: ["text", "reasoning", "vision"],
    credential_ready: false,
  }),
  option({
    provider: "custom-openai",
    model: "local-vlm",
    label: "Local OpenAI / Local VLM",
    capabilities: ["vision", "fast_cheap"],
    credential_ready: true,
  }),
];

function snapshot(overrides: Partial<HarnessSnapshotV2> = {}): HarnessSnapshotV2 {
  return {
    role_id: "copywriter",
    role_name: "文案設計",
    actor_type: "role",
    page: "team",
    stage_id: null,
    model: { requested: "creative-copy", resolved: "creative-copy", source: "config" },
    locked_truths: [],
    hard_boundaries: [],
    active_skills: [],
    allowed_proposal_kinds: [],
    available_actions: [],
    advisory_only: false,
    quick_prompts: [],
    ...overrides,
  };
}

function assistantView(
  overrides: Partial<HarnessAssistantModelView & { max_tokens?: number }> = {},
): HarnessAssistantModelView & { max_tokens?: number } {
  return {
    provider: "deepseek",
    model: "deepseek-v4.1-flash",
    thinking: "off",
    configured: true,
    credential_ready: true,
    vision_ready: false,
    capabilities: ["text", "zh_tw"],
    ...overrides,
  };
}

describe("modelBindingUi：搜尋、分組與能力標籤（SSOT §9.4）", () => {
  it("搜尋可命中供應商、模型與能力中文標籤（例：視覺）", () => {
    expect(filterModelOptions(OPTIONS, "").length).toBe(OPTIONS.length);
    expect(filterModelOptions(OPTIONS, "deepseek").map((item) => item.model)).toEqual([
      "deepseek-v4.1-flash",
    ]);
    expect(filterModelOptions(OPTIONS, "視覺").map((item) => item.model)).toEqual([
      "gemini-2.5-pro",
      "local-vlm",
    ]);
    expect(filterModelOptions(OPTIONS, "gemini reasoning").map((item) => item.model)).toEqual([
      "gemini-2.5-pro",
    ]);
    expect(filterModelOptions(OPTIONS, " no-such-model ")).toEqual([]);
  });

  it("依 provider 分組且保留順序", () => {
    const groups = groupModelOptions(OPTIONS);
    expect(groups.map((group) => group.provider)).toEqual(["deepseek", "google", "custom-openai"]);
    expect(groups[0]!.label).toBe("DeepSeek");
    expect(groups[0]!.options.map((item) => item.model)).toEqual(["deepseek-v4.1-flash"]);
  });

  it("能力標籤與用途提示使用 shared/model-capabilities 的標籤", () => {
    const details = capabilityDetails(["vision", "zh_tw", "custom_cap", "vision"]);
    expect(details.map((item) => item.label)).toEqual(["視覺理解", "繁體中文", "custom_cap"]);
    expect(details[0]!.hint).toContain("看圖");
    expect(details[1]!.hint).toContain("繁中");
    expect(details[2]!.known).toBe(false);
    expect(describeCapabilities([])).toBe("未標示");
    expect(describeCapabilities(["vision", "creative_copy"])).toBe("視覺理解、創意文案");
    expect(capabilitiesSummary([])).toBe("未標示能力");
    expect(capabilitiesSummary(["vision"])).toContain("視覺理解（");
  });

  it("找不到綁定模型時 findModelOption 回 undefined", () => {
    expect(findModelOption(OPTIONS, { provider: "google", model: "gemini-2.5-pro" })?.model).toBe(
      "gemini-2.5-pro",
    );
    expect(findModelOption(OPTIONS, { provider: "google", model: "missing" })).toBeUndefined();
    expect(findModelOption(OPTIONS, undefined)).toBeUndefined();
  });
});

describe("modelBindingUi：必要能力過濾與儲存前檢核（SSOT §9.1/§9.2）", () => {
  it("vlm-visual-qa 角色提示要求 vision；文案與策略角色提示對齊", () => {
    const vlm = suggestionForRole("reviewers/vlm-visual-qa");
    expect(vlm.required).toContain("vision");
    expect(vlm.hint).toContain("視覺");
    const copywriter = suggestionForRole("copywriter");
    expect(copywriter.suggested).toContain("zh_tw");
    expect(copywriter.suggested).toContain("creative_copy");
    const strategist = suggestionForRole("strategist");
    expect(strategist.suggested).toEqual(expect.arrayContaining(["reasoning", "strategy"]));
    const art = suggestionForRole("art-director");
    expect(art.required).toContain("vision");
    const video = suggestionForRole("video-director");
    expect(video.required).toContain("vision");
    expect(video.suggested).toContain("video_storyboard");
  });

  it("依 requiredCapabilities 過濾選項並保留缺少原因", () => {
    const partitioned = partitionByRequiredCapabilities(OPTIONS, ["vision"]);
    expect(partitioned.selectable.map((item) => item.model)).toEqual([
      "gemini-2.5-pro",
      "local-vlm",
    ]);
    expect(partitioned.excluded).toHaveLength(1);
    expect(partitioned.excluded[0]!.option.model).toBe("deepseek-v4.1-flash");
    expect(partitioned.excluded[0]!.missing).toEqual(["vision"]);
    expect(requiredMissingCapabilities(OPTIONS[1]!, ["vision", "zh_tw"])).toEqual(["zh_tw"]);
    expect(partitionByRequiredCapabilities(OPTIONS, []).excluded).toEqual([]);
  });

  it("validateModelBindingForSave：必填、必要能力不足與未知模型都要阻止並說明原因", () => {
    expect(validateModelBindingForSave(undefined, OPTIONS, [])).toContain("供應商與模型");
    expect(
      validateModelBindingForSave({ provider: "", model: "" }, OPTIONS, []),
    ).toContain("供應商與模型");
    expect(
      validateModelBindingForSave({ provider: "google", model: "gemini-2.5-pro" }, OPTIONS, []),
    ).toBeNull();
    // 不在已啟用清單但無必要能力限制：可儲存（仍保留明確綁定）。
    expect(
      validateModelBindingForSave({ provider: "legacy", model: "old-model" }, OPTIONS, []),
    ).toBeNull();
    // vlm 必要能力：缺 vision 阻止。
    expect(
      validateModelBindingForSave(
        { provider: "deepseek", model: "deepseek-v4.1-flash" },
        OPTIONS,
        ["vision"],
      ),
    ).toContain("視覺理解");
    expect(
      validateModelBindingForSave(
        { provider: "google", model: "gemini-2.5-pro" },
        OPTIONS,
        ["vision"],
      ),
    ).toBeNull();
    // 不在已啟用清單時無法確認必要能力 → 阻止。
    expect(
      validateModelBindingForSave(
        { provider: "unknown", model: "vision-ish" },
        OPTIONS,
        ["vision"],
      ),
    ).toContain("不在已啟用模型清單");
  });

  it("validateModelBindingForSave：thinking 與 max_tokens 白名單檢核", () => {
    expect(
      validateModelBindingForSave(
        { provider: "google", model: "gemini-2.5-pro", thinking: "turbo" as never },
        OPTIONS,
        [],
      ),
    ).toContain("thinking");
    expect(
      validateModelBindingForSave(
        { provider: "google", model: "gemini-2.5-pro", max_tokens: 0 },
        OPTIONS,
        [],
      ),
    ).toContain("max_tokens");
    expect(
      validateModelBindingForSave(
        { provider: "google", model: "gemini-2.5-pro", max_tokens: 12.5 },
        OPTIONS,
        [],
      ),
    ).toContain("max_tokens");
    expect(
      validateModelBindingForSave(
        { provider: "google", model: "gemini-2.5-pro", thinking: "high", max_tokens: 2048 },
        OPTIONS,
        [],
      ),
    ).toBeNull();
  });

  it("THINKING 選單值與 shared normalizeModelBinding 白名單一致", () => {
    const selectable = THINKING_OPTIONS.map((item) => item.value).filter(Boolean);
    expect(selectable).toEqual([...ALLOWED_THINKING_VALUES]);
    for (const thinking of ALLOWED_THINKING_VALUES) {
      expect(
        normalizeModelBinding({ provider: "p", model: "m", thinking })?.thinking,
      ).toBe(thinking);
    }
    expect(
      normalizeModelBinding({ provider: "p", model: "m", thinking: "bogus" })?.thinking,
    ).toBeUndefined();
    expect(THINKING_OPTIONS.some((item) => item.value === "")).toBe(true);
  });

  it("bindingSelectionStatus 提供目前模型、缺少能力與金鑰狀態", () => {
    const missing = bindingSelectionStatus(
      { provider: "deepseek", model: "deepseek-v4.1-flash" },
      OPTIONS,
      ["vision"],
    );
    expect(missing.knownOption).toBe(true);
    expect(missing.missingRequired).toEqual(["vision"]);
    expect(missing.credentialReady).toBe(true);
    const unknown = bindingSelectionStatus(
      { provider: "unknown", model: "x" },
      OPTIONS,
      ["vision"],
    );
    expect(unknown.knownOption).toBe(false);
    expect(unknown.missingRequired).toEqual(["vision"]);
    const google = bindingSelectionStatus(
      { provider: "google", model: "gemini-2.5-pro" },
      OPTIONS,
      ["vision"],
    );
    expect(google.missingRequired).toEqual([]);
    expect(google.credentialReady).toBe(false);
  });
});

describe("modelBindingUi：外部連結、binding 顯示與轉換", () => {
  it("HF/Ollama 全域連結與依模型搜尋連結（target 由元件設 _blank/noopener）", () => {
    const base = modelInfoLinks();
    expect(base.map((item) => item.id)).toEqual(["huggingface", "ollama"]);
    expect(base[0]!.href).toBe(MODEL_INFO_LINKS.huggingface);
    expect(base[1]!.href).toBe(MODEL_INFO_LINKS.ollama);
    const withModel = modelInfoLinks("google/gemini 2.5");
    expect(withModel.map((item) => item.id)).toEqual([
      "huggingface",
      "ollama",
      "huggingface-search",
      "ollama-search",
    ]);
    expect(withModel[2]!.href).toBe(
      `https://huggingface.co/models?search=${encodeURIComponent("google/gemini 2.5")}`,
    );
    expect(withModel[3]!.href).toBe(
      `https://ollama.com/search?q=${encodeURIComponent("google/gemini 2.5")}`,
    );
    expect(withModel[2]!.href).toContain("google%2Fgemini%202.5");
  });

  it("assistantViewToBinding / slotBindingToBinding / cleanModelBinding", () => {
    expect(assistantViewToBinding(assistantView({ configured: false, provider: "", model: "" }))).toBeUndefined();
    expect(assistantViewToBinding(assistantView())).toEqual({
      provider: "deepseek",
      model: "deepseek-v4.1-flash",
      thinking: "off",
    });
    expect(
      assistantViewToBinding(assistantView({ thinking: "low", max_tokens: 2048 })),
    ).toEqual({
      provider: "deepseek",
      model: "deepseek-v4.1-flash",
      thinking: "low",
      max_tokens: 2048,
    });
    const slot: ModelSlotBinding = {
      slot: "reasoning-high",
      label: "策略推理主力",
      provider: "deepseek",
      model: "deepseek-v4.1-flash",
      thinking: "high",
      compatible_aliases: ["reasoning-high"],
      credential_ready: true,
      vision_ready: false,
    };
    expect(slotBindingToBinding(slot)).toEqual({
      provider: "deepseek",
      model: "deepseek-v4.1-flash",
      thinking: "high",
    });
    expect(
      slotBindingToBinding({ ...slot, provider: "", model: "", thinking: "" }),
    ).toBeUndefined();
    expect(
      cleanModelBinding({
        provider: " deepseek ",
        model: " deepseek-v4.1-flash ",
        thinking: "low",
        max_tokens: 1024,
      }),
    ).toEqual({
      provider: "deepseek",
      model: "deepseek-v4.1-flash",
      thinking: "low",
      max_tokens: 1024,
    });
    expect(modelBindingDetail({ provider: "p", model: "m", thinking: "low" })).toContain(
      "p/m；thinking：low",
    );
    expect(modelBindingDetail(undefined)).toContain("尚未設定");
  });
});

describe("harnessRail：角色執行模型與 AI 助理模型分欄顯示（SSOT §9.3）", () => {
  it("角色有明確 binding → 顯示 provider/model、thinking 與來源", () => {
    const display = roleExecutionModelDisplay(
      snapshot({
        role_execution_model: {
          role_id: "copywriter",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          thinking: "low",
          resolved: "anthropic/claude-sonnet-4-5",
          source: "role_binding",
        },
      }),
    );
    expect(display.configured).toBe(true);
    expect(display.value).toBe(
      "anthropic/claude-sonnet-4-5（thinking：low；來源：角色明確綁定）",
    );
    expect(display.notes).toEqual([]);
  });

  it("virtual executor 使用 stage alias fallback 並標明來源", () => {
    const display = roleExecutionModelDisplay(
      snapshot({
        actor_type: "virtual",
        role_id: "visual-production",
        role_name: "虛擬執行器",
        role_execution_model: {
          role_id: "visual-production",
          provider: null,
          model: null,
          resolved: "alias:reasoning-high",
          source: "stage_alias",
        },
      }),
    );
    expect(display.value).toBe(
      "alias:reasoning-high（來源：關卡 alias（虛擬執行器））",
    );
  });

  it("角色缺 model_binding → 明確顯示未設定與警告，不假裝有模型", () => {
    const display = roleExecutionModelDisplay(
      snapshot({
        role_execution_model: {
          role_id: "copywriter",
          provider: null,
          model: null,
          resolved: null,
          source: "none",
        },
        model_warnings: ["角色尚未設定明確模型綁定"],
      }),
    );
    expect(display.configured).toBe(false);
    expect(display.value).toContain("尚未設定");
    expect(display.notes).toContain("角色尚未設定明確模型綁定");
  });

  it("workspace scope 沒有角色執行模型", () => {
    const display = roleExecutionModelDisplay(
      snapshot({ actor_type: "workspace", role_id: null, role_execution_model: null }),
    );
    expect(display.configured).toBe(false);
    expect(display.value).toContain("不適用");
  });

  it("assistant 未設定 → 顯示未設定、提供 Setup 提示且不使用角色模型", () => {
    const display = assistantModelDisplay(
      snapshot({
        role_execution_model: {
          role_id: "copywriter",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          resolved: "anthropic/claude-sonnet-4-5",
          source: "role_binding",
        },
        assistant_model: {
          provider: "",
          model: "",
          thinking: "off",
          configured: false,
          credential_ready: false,
          vision_ready: false,
          capabilities: [],
          missing_reason: "尚未設定 AI 工作區助理模型（assistant_model）",
        },
        assistant_warnings: ["尚未設定 AI 工作區助理模型（assistant_model）"],
      }),
    );
    expect(display.configured).toBe(false);
    expect(display.value).toContain("尚未設定");
    expect(display.value).not.toContain("claude-sonnet");
    expect(display.notes.join(" ")).toContain("assistant_model");
    expect(ASSISTANT_MODEL_SETUP_HREF).toBe("/setup?tab=models&focus=assistant");
  });

  it("assistant 金鑰未就緒 / 視覺不足 → 可讀繁中提示且保留警告", () => {
    const display = assistantModelDisplay(
      snapshot({
        assistant_model: assistantView({
          credential_ready: false,
          missing_reason: "助理模型 deepseek/deepseek-v4.1-flash 的 API 金鑰未就緒",
        }),
        assistant_warnings: ["目前助理模型不支援視覺，無法檢視圖片成品；請改用具 vision 能力的模型。"],
      }),
    );
    expect(display.configured).toBe(true);
    expect(display.value).toBe(
      "deepseek/deepseek-v4.1-flash（thinking：off；金鑰未就緒）",
    );
    expect(display.notes.join(" ")).toContain("金鑰未就緒");
    expect(display.notes.join(" ")).toContain("不支援視覺");
  });

  it("assistant 已設定且有 vision → 顯示具視覺能力", () => {
    const display = assistantModelDisplay(
      snapshot({
        assistant_model: assistantView({
          provider: "google",
          model: "gemini-2.5-pro",
          thinking: "medium",
          vision_ready: true,
          capabilities: ["text", "vision"],
        }),
      }),
    );
    expect(display.configured).toBe(true);
    expect(display.value).toBe(
      "google/gemini-2.5-pro（thinking：medium；金鑰就緒；具視覺能力）",
    );
    expect(display.notes).toEqual([]);
  });
});

describe("resolveAssistantCurrentModel：cutover 後取 bot store 現值", () => {
  it("優先讀 workspace-assistant bot chat model，不讀 legacy config snapshot", () => {
    const snapshot = { assistant_model: { configured: true, provider: "legacy", model: "old" } } as any;
    const bots = [{ id: "workspace-assistant", models: { chat: { available: true, model: { provider: "minimax-cn", model: "MiniMax-M3.1-Flash", thinking: "medium" } } } }] as any;
    expect(resolveAssistantCurrentModel(snapshot, bots)).toEqual({
      provider: "minimax-cn",
      model: "MiniMax-M3.1-Flash",
      thinking: "medium",
    });
  });
  it("bot unavailable 時用 nominal_binding；沒有 bot 才 fallback legacy snapshot", () => {
    const snapshot = { assistant_model: { configured: true, provider: "legacy", model: "old", thinking: "off" } } as any;
    const unavailable = [{ id: "workspace-assistant", models: { chat: { available: false, nominal_binding: { provider: "minimax-cn", model: "MiniMax-M4", thinking: "high" } } } }] as any;
    expect(resolveAssistantCurrentModel(snapshot, unavailable)).toEqual({ provider: "minimax-cn", model: "MiniMax-M4", thinking: "high" });
    expect(resolveAssistantCurrentModel(snapshot, null)).toEqual({ provider: "legacy", model: "old", thinking: "off" });
  });
});
