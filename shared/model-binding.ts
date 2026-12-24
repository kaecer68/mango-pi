/**
 * ModelBinding 正規化（SSOT §9.1）— runtime-neutral pure module。
 *
 * 角色 profile（registry / tenant override）與 config assistant_model 的
 * model_binding 一律經由此處解析；格式不合法時回 undefined（由呼叫端決定報錯）。
 */
import type { ModelBinding } from "./types";

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 由未知來源（YAML profile、JSON body）正規化 ModelBinding。
 * provider / model 必須是非空字串；thinking 僅接受白名單值；max_tokens 為正整數。
 */
export function normalizeModelBinding(value: unknown): ModelBinding | undefined {
  if (!isPlainRecord(value)) return undefined;
  const provider = typeof value.provider === "string" ? value.provider.trim() : "";
  const model = typeof value.model === "string" ? value.model.trim() : "";
  if (!provider || !model) return undefined;
  const binding: ModelBinding = { provider, model };
  const thinking = typeof value.thinking === "string" ? value.thinking.trim() : "";
  if (
    thinking === "off" ||
    thinking === "minimal" ||
    thinking === "low" ||
    thinking === "medium" ||
    thinking === "high" ||
    thinking === "xhigh"
  ) {
    binding.thinking = thinking;
  }
  const maxTokens = value.max_tokens;
  if (typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0) {
    binding.max_tokens = Math.floor(maxTokens);
  }
  return binding;
}

export function sameModelBinding(a: ModelBinding | undefined, b: ModelBinding | undefined): boolean {
  if (!a || !b) return a === b;
  return (
    a.provider === b.provider &&
    a.model === b.model &&
    (a.thinking ?? "") === (b.thinking ?? "") &&
    (a.max_tokens ?? 0) === (b.max_tokens ?? 0)
  );
}
