import { useEffect, useId, useState } from "react";
import type { EnabledModelOption, ModelBinding } from "../../../../shared/types";
import {
  THINKING_OPTIONS,
  bindingKey,
  bindingSelectionStatus,
  capabilityDetails,
  describeCapabilities,
  findModelOption,
  groupModelOptions,
  isAllowedThinking,
  modelBindingDetail,
  modelOptionKey,
  partitionByRequiredCapabilities,
} from "../modelBindingUi";

export interface ModelBindingPickerProps {
  id: string;
  label: string;
  options: ReadonlyArray<EnabledModelOption>;
  value: ModelBinding | null | undefined;
  onChange: (next: ModelBinding | undefined) => void;
  requiredCapabilities?: ReadonlyArray<string>;
  suggestedCapabilities?: ReadonlyArray<string>;
  hint?: string;
  disabled?: boolean;
}

export function ModelBindingPicker({
  id,
  label,
  options,
  value,
  onChange,
  requiredCapabilities = [],
  suggestedCapabilities = [],
  hint,
  disabled = false,
}: ModelBindingPickerProps) {
  const autoId = useId();
  const prefix = id || `model-binding-${autoId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const selectId = `${prefix}-model`;
  const thinkingId = `${prefix}-thinking`;
  const maxTokensId = `${prefix}-max-tokens`;
  const hintId = `${prefix}-hint`;
  const errorId = `${prefix}-error`;

  const [maxTokensText, setMaxTokensText] = useState(
    value?.max_tokens !== undefined ? String(value.max_tokens) : "",
  );
  useEffect(() => {
    setMaxTokensText(value?.max_tokens !== undefined ? String(value.max_tokens) : "");
  }, [value?.provider, value?.model, value?.max_tokens]);

  const hasSelection = Boolean(value && value.provider && value.model);
  const currentKey = bindingKey(value);
  const currentOption = findModelOption(options, value);
  const status = bindingSelectionStatus(value, options, requiredCapabilities);
  const required = [...new Set(requiredCapabilities)].filter(Boolean);
  const suggested = [...new Set(suggestedCapabilities)].filter(Boolean);
  const requiredDetails = capabilityDetails(required);
  const suggestedDetails = capabilityDetails(suggested);
  const partitioned = partitionByRequiredCapabilities(options, required);
  const groups = groupModelOptions(partitioned.selectable);
  const currentInList = partitioned.selectable.some(
    (option) => modelOptionKey(option) === currentKey,
  );

  const hasMissingRequired = required.length > 0 && status.missingRequired.length > 0;
  const missingReason = !hasSelection
    ? null
    : hasMissingRequired
      ? status.knownOption
        ? `目前模型缺少必要能力：${describeCapabilities(status.missingRequired)}。`
        : "目前綁定的模型不在可用清單中，無法確認必要能力。請改用具備此能力的已啟用模型。"
      : null;

  const maxTokensError =
    maxTokensText.trim() !== "" &&
    (!Number.isInteger(Number(maxTokensText)) || Number(maxTokensText) <= 0)
      ? "請輸入正整數，或留空使用預設。"
      : null;

  const handleModelChange = (nextKey: string) => {
    if (!nextKey) return;
    const option =
      options.find((item) => modelOptionKey(item) === nextKey) ??
      (currentKey === nextKey ? currentOption : undefined);
    if (!option) return;
    const next: ModelBinding = { provider: option.provider, model: option.model };
    if (value?.thinking && isAllowedThinking(value.thinking)) next.thinking = value.thinking;
    else next.thinking = "off";
    if (value?.max_tokens !== undefined) next.max_tokens = value.max_tokens;
    onChange(next);
  };

  const handleThinkingChange = (thinking: string) => {
    if (!hasSelection || !value) return;
    const next: ModelBinding = { provider: value.provider, model: value.model };
    if (thinking && isAllowedThinking(thinking)) next.thinking = thinking;
    if (value.max_tokens !== undefined) next.max_tokens = value.max_tokens;
    onChange(next);
  };

  const handleMaxTokensChange = (raw: string) => {
    setMaxTokensText(raw);
    if (!hasSelection || !value) return;
    const next: ModelBinding = { provider: value.provider, model: value.model };
    if (value.thinking && isAllowedThinking(value.thinking)) next.thinking = value.thinking;
    if (raw.trim() === "") {
      onChange(next);
      return;
    }
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0) {
      next.max_tokens = parsed;
      onChange(next);
    }
  };

  return (
    <div className="model-picker model-picker-compact" data-testid={`${prefix}-picker`}>
      {(requiredDetails.length > 0 || suggestedDetails.length > 0 || hint) && (
        <div className="tiny model-picker-hint" id={hintId}>
          {requiredDetails.length > 0 && (
            <div><strong>必要能力：</strong>{requiredDetails.map((item) => item.label).join("、")}</div>
          )}
          {suggestedDetails.length > 0 && (
            <div><strong>建議：</strong>{suggestedDetails.map((item) => item.label).join("、")}</div>
          )}
          {hint && <div>{hint}</div>}
        </div>
      )}

      <div className="model-picker-fields">
        <label className="field">
          <span>{label}</span>
          <select
            id={selectId}
            aria-label={label}
            aria-required={true}
            aria-invalid={hasMissingRequired ? true : undefined}
            aria-describedby={hasSelection && missingReason ? errorId : undefined}
            value={currentKey}
            disabled={disabled}
            onChange={(event) => handleModelChange(event.target.value)}
          >
            {!hasSelection && (
              <option value="" disabled>請選擇模型</option>
            )}
            {hasSelection && !currentInList && (
              <option value={currentKey}>
                {value?.provider} / {value?.model}（目前設定）
              </option>
            )}
            {groups.map((group) => (
              <optgroup key={group.provider} label={group.label}>
                {group.options.map((option) => (
                  <option key={modelOptionKey(option)} value={modelOptionKey(option)}>
                    {option.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>

        <label className="field">
          <span>推理程度</span>
          <select
            id={thinkingId}
            aria-label={`${label}：推理程度`}
            value={value?.thinking ?? "off"}
            disabled={disabled || !hasSelection}
            onChange={(event) => handleThinkingChange(event.target.value)}
          >
            {THINKING_OPTIONS.filter((option) => option.value !== "").map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
      </div>

      {partitioned.excluded.length > 0 && (
        <div className="tiny model-picker-excluded">
          另有 {partitioned.excluded.length} 個模型缺少必要能力，未列出。
        </div>
      )}

      {hasSelection && missingReason && (
        <div className="tiny model-picker-error" id={errorId} role="alert">{missingReason}</div>
      )}

      {hasSelection && (
        <div className="model-picker-current" data-testid={`${prefix}-current`}>
          <span>{modelBindingDetail(value)}</span>
          {status.credentialReady !== undefined && (
            <span className={`pill ${status.credentialReady ? "pill-green" : "pill-amber"}`}>
              {status.credentialReady ? "金鑰就緒" : "金鑰未就緒"}
            </span>
          )}
        </div>
      )}

      <details className="model-picker-more">
        <summary>進階設定</summary>
        <label className="field">
          <span>最大輸出長度（max_tokens，選填）</span>
          <input
            id={maxTokensId}
            type="number"
            min={1}
            step={1}
            inputMode="numeric"
            value={maxTokensText}
            placeholder="留空使用模型預設"
            disabled={disabled || !hasSelection}
            aria-invalid={maxTokensError ? true : undefined}
            onChange={(event) => handleMaxTokensChange(event.target.value)}
          />
          {maxTokensError && <span className="tiny model-picker-error">{maxTokensError}</span>}
        </label>
      </details>
    </div>
  );
}
