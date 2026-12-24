import { useEffect, useId, useState } from "react";
import type { EnabledModelOption, ModelBinding } from "../../../../shared/types";
import {
  THINKING_OPTIONS,
  bindingKey,
  bindingSelectionStatus,
  capabilityDetails,
  describeCapabilities,
  filterModelOptions,
  findModelOption,
  groupModelOptions,
  isAllowedThinking,
  modelBindingDetail,
  modelInfoLinks,
  modelOptionKey,
  partitionByRequiredCapabilities,
} from "../modelBindingUi";

export interface ModelBindingPickerProps {
  /** 唯一前綴（用於 html id / data-testid）。 */
  id: string;
  /** 主要欄位標籤（select 的 label 與 aria-label）。 */
  label: string;
  /** 已啟用顯示的模型清單（ProviderCenterSnapshot.enabled_llm_models）。 */
  options: ReadonlyArray<EnabledModelOption>;
  value: ModelBinding | null | undefined;
  onChange: (next: ModelBinding | undefined) => void;
  /** 必要能力（缺少時過濾選項，並阻止目前綁定儲存）。 */
  requiredCapabilities?: ReadonlyArray<string>;
  /** 建議能力（顯示用途提示）。 */
  suggestedCapabilities?: ReadonlyArray<string>;
  /** 角色／用途的簡短提示。 */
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
  const searchId = `${prefix}-search`;
  const selectId = `${prefix}-model`;
  const thinkingId = `${prefix}-thinking`;
  const maxTokensId = `${prefix}-max-tokens`;
  const hintId = `${prefix}-hint`;
  const requiredId = `${prefix}-required`;
  const errorId = `${prefix}-error`;

  const [query, setQuery] = useState("");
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

  const filtered = filterModelOptions(options, query);
  const partitioned = partitionByRequiredCapabilities(filtered, required);
  const groups = groupModelOptions(partitioned.selectable);
  const currentInList = partitioned.selectable.some(
    (option) => modelOptionKey(option) === currentKey,
  );

  const selectedCapabilities = currentOption?.capabilities ?? [];
  const selectedDetails = capabilityDetails(selectedCapabilities);
  const links = modelInfoLinks(value?.model);

  const hasMissingRequired = required.length > 0 && status.missingRequired.length > 0;
  const missingReason = !hasSelection
    ? null
    : hasMissingRequired
      ? status.knownOption
        ? `目前模型缺少必要能力：${describeCapabilities(status.missingRequired)}。請改用具備此能力的模型。`
        : `目前綁定的模型（${value?.provider}/${value?.model}）不在已啟用模型清單中，無法確認必要能力：${describeCapabilities(status.missingRequired)}。請改用具備此能力的已啟用模型。`
      : null;

  const maxTokensError =
    maxTokensText.trim() !== "" &&
    (!Number.isInteger(Number(maxTokensText)) || Number(maxTokensText) <= 0)
      ? "max_tokens 需為正整數（或留空使用模型預設）。"
      : null;

  const handleModelChange = (nextKey: string) => {
    if (!nextKey) return;
    const option =
      options.find((item) => modelOptionKey(item) === nextKey) ??
      (currentKey === nextKey ? currentOption : undefined);
    if (!option) return;
    const next: ModelBinding = { provider: option.provider, model: option.model };
    const thinking = value?.thinking && isAllowedThinking(value.thinking) ? value.thinking : "off";
    next.thinking = thinking;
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
    <div className="model-picker stack-sm" data-testid={`${prefix}-picker`}>
      {(requiredDetails.length > 0 || suggestedDetails.length > 0 || hint) && (
        <div className="tiny model-picker-hint" id={hintId}>
          {requiredDetails.length > 0 && (
            <div id={requiredId}>
              <strong>必要能力（缺少時不可儲存）：</strong>
              {requiredDetails.map((item) => `${item.label}（${item.hint}）`).join("、")}
            </div>
          )}
          {suggestedDetails.length > 0 && (
            <div>
              <strong>建議能力：</strong>
              {suggestedDetails.map((item) => `${item.label}（${item.hint}）`).join("、")}
            </div>
          )}
          {hint && <div>{hint}</div>}
        </div>
      )}

      <div className="grid-2">
        <div className="field">
          <label htmlFor={searchId}>搜尋已啟用模型</label>
          <input
            id={searchId}
            type="text"
            value={query}
            disabled={disabled}
            placeholder="輸入供應商、模型或能力（例：視覺）"
            aria-label={`${label}：搜尋模型`}
            aria-describedby={requiredId && hasMissingRequired ? `${requiredId} ${errorId}` : undefined}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor={selectId}>{label}</label>
          <select
            id={selectId}
            aria-label={label}
            aria-required={true}
            aria-invalid={hasMissingRequired ? true : undefined}
            aria-describedby={
              [hasSelection && missingReason ? errorId : null, partitioned.excluded.length > 0 ? requiredId : null]
                .filter(Boolean)
                .join(" ") || undefined
            }
            value={currentKey}
            disabled={disabled}
            onChange={(event) => handleModelChange(event.target.value)}
          >
            {!hasSelection && (
              <option value="" disabled>
                請選擇啟用中的模型（必填）…
              </option>
            )}
            {hasSelection && currentKey && !currentInList && (
              <option value={currentKey} disabled>
                {value?.provider} / {value?.model}（
                {currentOption ? "不符合必要能力，請改選" : "目前綁定；不在已啟用清單"}
                ）
              </option>
            )}
            {groups.map((group) => (
              <optgroup key={group.provider} label={group.label}>
                {group.options.map((option) => (
                  <option key={modelOptionKey(option)} value={modelOptionKey(option)}>
                    {option.provider} / {option.model}（
                    {option.capabilities.length
                      ? describeCapabilities(option.capabilities)
                      : "未標示能力"}
                    ）{option.credential_ready ? "" : " ⚠ 金鑰未就緒"}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
      </div>

      <div className="tiny">
        已啟用顯示 {options.length} 個模型；目前列出 {partitioned.selectable.length} 個
        {partitioned.excluded.length > 0
          ? `，因必要能力（${describeCapabilities(required)}）已隱藏 ${partitioned.excluded.length} 個不符合的模型`
          : ""}
        。
        {query.trim() && partitioned.selectable.length === 0 && " 沒有符合搜尋條件的可用模型。"}
      </div>

      {partitioned.excluded.length > 0 && (
        <div className="tiny model-picker-excluded" role="note">
          已隱藏：
          {partitioned.excluded
            .slice(0, 3)
            .map(
              (item) =>
                `${item.option.provider}/${item.option.model}（缺少：${describeCapabilities(item.missing)}）`,
            )
            .join("、")}
          {partitioned.excluded.length > 3
            ? `，另有 ${partitioned.excluded.length - 3} 個`
            : ""}
          。
        </div>
      )}

      {!hasSelection && (
        <div className="banner banner-amber" style={{ margin: 0 }} role="status" id={errorId}>
          <span>
            尚未設定明確模型綁定；請從清單選擇 provider / model（角色與助理皆不會自動繼承全域模型範本）。
          </span>
        </div>
      )}
      {hasSelection && missingReason && (
        <div className="banner banner-red" style={{ margin: 0 }} role="alert" id={errorId}>
          <span>{missingReason}</span>
        </div>
      )}
      {hasSelection && !missingReason && !status.knownOption && (
        <div className="banner banner-amber" style={{ margin: 0 }} role="status">
          <span>
            目前綁定的模型（{value?.provider} / {value?.model}）不在已啟用模型清單中；仍沿用此綁定，若要改選請從清單挑選。
          </span>
        </div>
      )}

      <div className="grid-2">
        <div className="field">
          <label htmlFor={thinkingId}>思考強度（thinking）</label>
          <select
            id={thinkingId}
            aria-label={`${label}：thinking（思考強度）`}
            value={value?.thinking && isAllowedThinking(value.thinking) ? value.thinking : ""}
            disabled={disabled || !hasSelection}
            onChange={(event) => handleThinkingChange(event.target.value)}
          >
            {THINKING_OPTIONS.map((option) => (
              <option key={option.value || "unset"} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={maxTokensId}>max_tokens（選填）</label>
          <input
            id={maxTokensId}
            type="number"
            min={1}
            step={1}
            inputMode="numeric"
            value={maxTokensText}
            placeholder="留空使用模型預設"
            disabled={disabled || !hasSelection}
            aria-label={`${label}：max_tokens（選填）`}
            aria-invalid={maxTokensError ? true : undefined}
            aria-describedby={maxTokensError ? `${prefix}-max-tokens-error` : undefined}
            onChange={(event) => handleMaxTokensChange(event.target.value)}
          />
          {maxTokensError && (
            <span
              id={`${prefix}-max-tokens-error`}
              className="tiny"
              style={{ color: "var(--red)" }}
            >
              {maxTokensError}
            </span>
          )}
        </div>
      </div>

      <div className="card card-sm stack-sm" data-testid={`${prefix}-current`}>
        <div className="between">
          <div>
            <strong>{hasSelection ? "目前綁定模型" : "尚未選擇模型"}</strong>
            <div className="tiny inline-code">
              {hasSelection ? modelBindingDetail(value) : "—"}
            </div>
          </div>
          <div className="row">
            {hasSelection && status.credentialReady !== undefined && (
              <span className={`pill ${status.credentialReady ? "pill-green" : "pill-amber"}`}>
                {status.credentialReady ? "金鑰就緒" : "金鑰未就緒"}
              </span>
            )}
          </div>
        </div>
        {hasSelection && !status.knownOption && (
          <div className="tiny">能力資訊：未在已啟用清單中，無法標示能力。</div>
        )}
        <div className="stack-sm">
          <div className="tiny">能力標籤（選擇提示，不代表評測保證）</div>
          {selectedDetails.length > 0 ? (
            <>
              <div className="chip-wrap">
                {selectedDetails.map((item) => (
                  <span key={item.key} className="chip" title={`${item.label}：${item.hint}`}>
                    {item.label}
                  </span>
                ))}
              </div>
              <div className="tiny model-picker-cap-hints">
                {selectedDetails.map((item) => `${item.label}：${item.hint}`).join("；")}
              </div>
            </>
          ) : (
            <div className="tiny">未標示能力</div>
          )}
        </div>
        <div className="model-picker-links">
          {links.map((link) => (
            <a
              key={link.id}
              href={link.href}
              target="_blank"
              rel="noopener noreferrer"
            >
              {link.label}
            </a>
          ))}
        </div>
        <div className="tiny">
          能力標籤來自模型目錄與保守推估；最新模型資訊請查上方外部連結。
        </div>
      </div>
    </div>
  );
}
