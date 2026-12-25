/**
 * Strict bot model binding validator（proposal §4.4）。
 *
 * 在既有 normalizeModelBinding() 之前執行；既有函式維持寬鬆相容，本檔嚴格拒絕：
 * - 未知欄位（allowlist: provider/model/thinking/max_tokens）
 * - provider/model 非空字串
 * - thinking 非白名單
 * - max_tokens 非正整數（1.5 / 0 / 負數 / 字串一律拒絕）
 *
 * 「可用性」（模型是否在已啟用清單、金鑰是否就緒）屬 Layer 2，由 bot-model resolver
 * 與寫入端（409 MODEL_DISABLED）處理；本檔只判斷語法。
 */
import type { ModelBinding } from "./types";
import { BOT_PURPOSES, BOT_THINKING_LEVELS, type BotPurpose } from "./bot-types";

export const BOT_BINDING_ALLOWED_FIELDS = ["provider", "model", "thinking", "max_tokens"] as const;

const ALLOWED_FIELDS_SET = new Set<string>(BOT_BINDING_ALLOWED_FIELDS);
const THINKING_SET = new Set<string>(BOT_THINKING_LEVELS);
const PURPOSE_SET = new Set<string>(BOT_PURPOSES);

export interface BotBindingValidationError {
  ok: false;
  code: "INVALID_MODEL_BINDING";
  message: string;
  field?: string;
}

export interface BotBindingValidationOk {
  ok: true;
  binding: ModelBinding;
}

export type BotBindingValidationResult = BotBindingValidationOk | BotBindingValidationError;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 嚴格驗證單一 ModelBinding；成功回傳只含白名單欄位且已 trim 的 binding。 */
export function validateBotModelBinding(
  value: unknown,
  options: { purpose?: string; label?: string } = {},
): BotBindingValidationResult {
  const label = options.label ?? "model_binding";
  if (options.purpose !== undefined && !PURPOSE_SET.has(options.purpose)) {
    return {
      ok: false,
      code: "INVALID_MODEL_BINDING",
      message: `${label} 的 purpose 不合法：${String(options.purpose)}`,
      field: "purpose",
    };
  }
  if (!isRecord(value)) {
    return {
      ok: false,
      code: "INVALID_MODEL_BINDING",
      message: `${label} 必須是物件（provider/model）`,
      field: label,
    };
  }
  for (const key of Object.keys(value)) {
    if (!ALLOWED_FIELDS_SET.has(key)) {
      return {
        ok: false,
        code: "INVALID_MODEL_BINDING",
        message: `${label} 含未知欄位：${key}`,
        field: key,
      };
    }
  }
  const provider = typeof value.provider === "string" ? value.provider.trim() : "";
  if (!provider) {
    return {
      ok: false,
      code: "INVALID_MODEL_BINDING",
      message: `${label}.provider 必須為非空字串`,
      field: "provider",
    };
  }
  const model = typeof value.model === "string" ? value.model.trim() : "";
  if (!model) {
    return {
      ok: false,
      code: "INVALID_MODEL_BINDING",
      message: `${label}.model 必須為非空字串`,
      field: "model",
    };
  }
  if (provider.length > 200 || model.length > 300) {
    return {
      ok: false,
      code: "INVALID_MODEL_BINDING",
      message: `${label} 的 provider/model 長度超限`,
      field: provider.length > 200 ? "provider" : "model",
    };
  }
  const binding: ModelBinding = { provider, model };
  if (value.thinking !== undefined) {
    if (typeof value.thinking !== "string" || !THINKING_SET.has(value.thinking.trim())) {
      return {
        ok: false,
        code: "INVALID_MODEL_BINDING",
        message: `${label}.thinking 必須是 ${BOT_THINKING_LEVELS.join("|")}`,
        field: "thinking",
      };
    }
    binding.thinking = value.thinking.trim();
  }
  if (value.max_tokens !== undefined) {
    const maxTokens = value.max_tokens;
    if (
      typeof maxTokens !== "number" ||
      !Number.isFinite(maxTokens) ||
      !Number.isInteger(maxTokens) ||
      maxTokens <= 0
    ) {
      return {
        ok: false,
        code: "INVALID_MODEL_BINDING",
        message: `${label}.max_tokens 必須是正整數`,
        field: "max_tokens",
      };
    }
    binding.max_tokens = maxTokens;
  }
  return { ok: true, binding };
}

export interface BotPurposeOverridesValidationOk {
  ok: true;
  /** null 代表明確清除（僅 tenant override 允許）。 */
  overrides: Partial<Record<BotPurpose, ModelBinding | null>>;
}

export interface BotPurposeOverridesValidationError {
  ok: false;
  code: "INVALID_MODEL_BINDING";
  message: string;
  field?: string;
}

export function validateBotPurposeOverrides(
  value: unknown,
  options: { label?: string; allowNull?: boolean } = {},
): BotPurposeOverridesValidationOk | BotPurposeOverridesValidationError {
  const label = options.label ?? "purpose_overrides";
  if (!isRecord(value)) {
    return {
      ok: false,
      code: "INVALID_MODEL_BINDING",
      message: `${label} 必須是物件`,
      field: label,
    };
  }
  const overrides: Partial<Record<BotPurpose, ModelBinding | null>> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!PURPOSE_SET.has(key)) {
      return {
        ok: false,
        code: "INVALID_MODEL_BINDING",
        message: `${label} 只能使用 ${BOT_PURPOSES.join("|")}；收到 ${key}`,
        field: key,
      };
    }
    if (raw === null) {
      if (!options.allowNull) {
        return {
          ok: false,
          code: "INVALID_MODEL_BINDING",
          message: `${label}.${key} 不可為 null`,
          field: key,
        };
      }
      overrides[key as BotPurpose] = null;
      continue;
    }
    const validated = validateBotModelBinding(raw, { purpose: key, label: `${label}.${key}` });
    if (!validated.ok) return validated;
    overrides[key as BotPurpose] = validated.binding;
  }
  return { ok: true, overrides };
}

export function validateBotPurpose(purpose: unknown): BotPurpose {
  if (typeof purpose !== "string" || !PURPOSE_SET.has(purpose)) {
    throw new Error(`不合法 bot purpose：${String(purpose)}`);
  }
  return purpose as BotPurpose;
}
