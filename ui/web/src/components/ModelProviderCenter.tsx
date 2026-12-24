
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  EnabledModelOption,
  ModelBinding,
  ProviderCenterSnapshot,
  ProviderModelView,
  ProviderSnapshotItem,
  RoleSummary,
} from "../../../../shared/types";
import { ApiError, api } from "../api";
import { ModelBindingPicker } from "./ModelBindingPicker";
import { assistantViewToBinding } from "../modelBindingUi";
import { IRefresh } from "../icons3";

interface ModelProviderCenterProps {
  roles: RoleSummary[];
  focusAssistant?: boolean;
  assistantFocusNonce?: number;
}

interface ModelChoice {
  id: string;
  name?: string;
}

type AddMode = "catalog" | "custom";

const PROTOCOLS: Array<{ value: string; label: string }> = [
  { value: "openai-completions", label: "OpenAI 相容（最常見）" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "anthropic-messages", label: "Anthropic Messages" },
  { value: "google-generative-ai", label: "Google Gemini" },
];

function providerIsReady(provider: ProviderSnapshotItem): boolean {
  return provider.credential.configured || !provider.requires_api_key;
}

function visibleModels(provider: ProviderSnapshotItem): ProviderModelView[] {
  return provider.models.filter((model) => model.visible);
}

function mergeModels(first: ModelChoice[], next: ModelChoice[]): ModelChoice[] {
  const map = new Map<string, ModelChoice>();
  for (const item of first) map.set(item.id, item);
  for (const item of next) {
    if (!item.id) continue;
    const prior = map.get(item.id);
    map.set(item.id, { id: item.id, name: item.name ?? prior?.name ?? item.id });
  }
  return [...map.values()];
}

function ProviderFormDialog({
  mode,
  provider,
  catalog,
  snapshotSha,
  onClose,
  onSaved,
}: {
  mode: "add" | "edit";
  provider?: ProviderSnapshotItem;
  catalog: ProviderSnapshotItem[];
  snapshotSha: string;
  onClose: () => void;
  onSaved: (snapshot: ProviderCenterSnapshot, message: string) => void;
}) {
  const [draftMode, setDraftMode] = useState<AddMode>(
    mode === "add" ? "catalog" : "custom",
  );
  const [catalogId, setCatalogId] = useState(catalog[0]?.id ?? "");
  const [displayName, setDisplayName] = useState(
    mode === "edit"
      ? provider?.name ?? ""
      : "",
  );
  const [apiProtocol, setApiProtocol] = useState(
    mode === "edit"
      ? provider?.api ?? "openai-completions"
      : "openai-completions",
  );
  const [baseUrl, setBaseUrl] = useState(
    mode === "edit" ? provider?.base_url ?? "" : "",
  );
  const [apiKey, setApiKey] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [choices, setChoices] = useState<ModelChoice[]>(() =>
    provider ? visibleModels(provider).map((m) => ({ id: m.id, name: m.name })) : [],
  );
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(mode === "edit" && provider ? visibleModels(provider).map((m) => m.id) : []),
  );
  const [manualModel, setManualModel] = useState("");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showManual, setShowManual] = useState(false);

  const catalogChoice = catalog.find((item) => item.id === catalogId);
  const selectedCatalog = mode === "add" && draftMode === "catalog" ? catalogChoice : undefined;
  const effectiveProvider = mode === "edit" ? provider : selectedCatalog;
  const editingCustom = mode === "edit" ? provider?.is_custom === true : draftMode === "custom";
  const canProbe = Boolean(
    (effectiveProvider?.base_url || baseUrl) &&
      (effectiveProvider?.api || apiProtocol),
  );

  const filteredChoices = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return choices;
    return choices.filter(
      (choice) =>
        choice.id.toLowerCase().includes(term) ||
        (choice.name ?? "").toLowerCase().includes(term),
    );
  }, [choices, search]);

  const handleCatalogChange = (id: string): void => {
    setCatalogId(id);
    setChoices([]);
    setSelected(new Set());
    setMessage(null);
    setError(null);
    setApiProtocol(catalog.find((item) => item.id === id)?.api ?? "openai-completions");
    setBaseUrl(catalog.find((item) => item.id === id)?.base_url ?? "");
  };

  const fetchModels = async (): Promise<void> => {
    if (!canProbe || fetching) return;
    setFetching(true);
    setError(null);
    setMessage(null);
    try {
      const result = await api.probeSetupProviderModels({
        ...(mode === "edit" && provider ? { provider_id: provider.id } : {}),
        ...(effectiveProvider?.id && draftMode === "catalog" ? { provider_id: effectiveProvider.id } : {}),
        api: effectiveProvider?.api ?? apiProtocol,
        base_url: effectiveProvider?.base_url || baseUrl,
        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
        kind: effectiveProvider?.kind === "image" ? "image" : "llm",
      });
      if (result.models.length > 0) {
        setChoices((prev) => mergeModels(prev, result.models));
        setMessage(`${result.message} 請勾選要開放的模型。`);
      } else {
        setMessage(result.message || "查不到模型，請手動新增。");
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setFetching(false);
    }
  };

  const addManualModel = (): void => {
    const id = manualModel.trim();
    if (!id) return;
    setChoices((prev) => mergeModels(prev, [{ id, name: id }]));
    setSelected((prev) => new Set(prev).add(id));
    setManualModel("");
    setMessage(null);
  };

  const toggleModel = (id: string): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const makeSelectedPayload = (): Array<{ id: string; name?: string }> => {
    const lookup = new Map(choices.map((choice) => [choice.id, choice]));
    return [...selected].map((id) => ({
      id,
      name: lookup.get(id)?.name ?? id,
    }));
  };

  const save = async (): Promise<void> => {
    if (busy) return;
    setError(null);
    const models = makeSelectedPayload();
    if (models.length === 0) {
      setError("請至少勾選或新增一個模型。");
      return;
    }
    if (mode === "add" && draftMode === "catalog" && !selectedCatalog) {
      setError("請先選擇供應商。");
      return;
    }
    if ((mode === "add" && draftMode === "custom") || (mode === "edit" && provider?.is_custom)) {
      if (!displayName.trim()) {
        setError("請填寫供應商名稱。");
        return;
      }
      if (!/^https?:\/\//i.test(baseUrl.trim())) {
        setError("請填寫有效的 API URL。");
        return;
      }
    }
    setBusy(true);
    try {
      if (mode === "add" && draftMode === "custom") {
        const result = await api.createCustomSetupProvider({
          display_name: displayName.trim(),
          api: apiProtocol,
          base_url: baseUrl.trim(),
          ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
          models,
          expected_sha256: snapshotSha,
        });
        onSaved(result.snapshot, `已新增供應商「${displayName.trim()}」。`);
        return;
      }
      const target = mode === "edit" ? provider : selectedCatalog;
      if (!target) return;
      const payload: Record<string, unknown> = {
        expected_sha256: snapshotSha,
        enabled: true,
        visible_models: models.map((model) => model.id),
        custom_models: models,
      };
      if (mode === "edit") {
        if (displayName.trim()) payload.display_name = displayName.trim();
        if (clearApiKey) {
          payload.clear_api_key = true;
        } else if (apiKey.trim()) {
          payload.api_key = apiKey.trim();
        }
        if (provider?.is_custom) {
          payload.api = apiProtocol;
          payload.base_url = baseUrl.trim();
        }
      } else if (apiKey.trim()) {
        payload.api_key = apiKey.trim();
      }
      const result = await api.updateSetupProvider(target.id, payload as any);
      onSaved(
        result.snapshot,
        mode === "edit" ? `已儲存「${target.name}」。` : `已新增供應商「${target.name}」。`,
      );
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setError("設定已被其他操作修改。請關閉後重新整理，再試一次。");
      } else {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setBusy(false);
    }
  };

  const currentReady = effectiveProvider ? providerIsReady(effectiveProvider) : false;
  const showProfileFields = mode === "add" ? draftMode === "custom" : provider?.is_custom === true;

  return (
    <div className={`provider-editor ${mode === "add" ? "provider-editor-add" : ""}`}>
      {mode === "add" && (
        <>
          <div className="provider-mode-tabs" role="tablist" aria-label="新增方式">
            <button
              type="button"
              role="tab"
              aria-selected={draftMode === "catalog"}
              className={draftMode === "catalog" ? "active" : ""}
              onClick={() => { setDraftMode("catalog"); setError(null); }}
            >
              第三方模型供應商
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={draftMode === "custom"}
              className={draftMode === "custom" ? "active" : ""}
              onClick={() => { setDraftMode("custom"); setError(null); }}
            >
              自訂模型 API
            </button>
          </div>
          <p className="tiny provider-editor-hint">
            {draftMode === "catalog"
              ? "從內建目錄選擇服務，填入 API Key 即可使用。"
              : "連接自架服務、代理或相容端點；需要 API 位址、協定與至少一個模型。"}
          </p>
        </>
      )}

      {mode === "add" && draftMode === "catalog" && (
        <div className="provider-form-grid">
          <label className="field provider-span-2">
            <span>供應商</span>
            <select value={catalogId} onChange={(event) => handleCatalogChange(event.target.value)}>
              {catalog.length === 0 && <option value="">目錄中的供應商都已加入</option>}
              {catalog.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}{item.kind === "image" ? "（生圖）" : ""}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      {showProfileFields && (
        <div className="provider-form-grid">
          <label className="field">
            <span>顯示名稱</span>
            <input
              type="text"
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              placeholder="例如：公司 AI 閘道"
            />
          </label>
          <label className="field">
            <span>API 類型</span>
            <select value={apiProtocol} onChange={(event) => setApiProtocol(event.target.value)}>
              {PROTOCOLS.map((protocol) => (
                <option key={protocol.value} value={protocol.value}>{protocol.label}</option>
              ))}
            </select>
          </label>
          <label className="field provider-span-2">
            <span>API URL</span>
            <input
              type="url"
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              placeholder="https://gateway.example/v1"
            />
          </label>
        </div>
      )}

      <div className="provider-key-block">
        <label className="field">
          <span>API Key</span>
          <input
            type="password"
            autoComplete="new-password"
            value={apiKey}
            onChange={(event) => { setApiKey(event.target.value); setClearApiKey(false); }}
            placeholder={
              mode === "edit"
                ? "留空保留目前金鑰；輸入新值即可替換"
                : currentReady
                  ? "已使用環境金鑰；可留空"
                  : "輸入 API Key"
            }
          />
        </label>
        {mode === "edit" && provider?.requires_api_key && provider.credential.configured && (
          <div className="provider-key-meta">
            <span className="provider-status ok"><span className="provider-dot" aria-hidden="true" />已設定</span>
            <label className="provider-clear-key">
              <input
                type="checkbox"
                checked={clearApiKey}
                onChange={(event) => setClearApiKey(event.target.checked)}
              />
              <span>儲存時清除 API Key</span>
            </label>
          </div>
        )}
      </div>

      {mode === "edit" && !showProfileFields && (
        <details className="provider-advanced">
          <summary>進階設定</summary>
          <div className="provider-form-grid">
            <label className="field">
              <span>顯示名稱</span>
              <input type="text" value={displayName} onChange={(event) => setDisplayName(event.target.value)} />
            </label>
            <label className="field">
              <span>API 類型</span>
              <select value={apiProtocol} onChange={(event) => setApiProtocol(event.target.value)}>
                {PROTOCOLS.map((protocol) => (
                  <option key={protocol.value} value={protocol.value}>{protocol.label}</option>
                ))}
              </select>
            </label>
            <label className="field provider-span-2">
              <span>API URL</span>
              <input type="url" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} />
            </label>
          </div>
        </details>
      )}

      <div className="provider-models-block">
        <div className="provider-models-head">
          <strong>模型</strong>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void fetchModels()}
            disabled={!canProbe || fetching || busy}
          >
            {fetching ? "正在取得…" : "取得可用模型"}
          </button>
        </div>
        <div className="tiny">只有勾選的模型會出現在角色與 AI 助理的選擇器。</div>
        {choices.length > 4 && (
          <input
            type="search"
            className="provider-model-search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="搜尋模型"
            aria-label="搜尋模型"
          />
        )}
        {choices.length === 0 ? (
          <div className="provider-model-empty-box">
            尚未挑選模型。取得可用模型或手動新增後，只提供勾選的模型。
          </div>
        ) : (
          <div className="provider-model-list">
            {filteredChoices.length === 0 && (
              <div className="provider-model-empty">找不到符合搜尋的模型。</div>
            )}
            {filteredChoices.map((choice) => (
              <label key={choice.id} className="provider-model-row">
                <input
                  type="checkbox"
                  checked={selected.has(choice.id)}
                  onChange={() => toggleModel(choice.id)}
                />
                <span className="provider-model-name">{choice.name && choice.name !== choice.id ? choice.name : choice.id}</span>
                {choice.name && choice.name !== choice.id && <span className="tiny provider-model-id">{choice.id}</span>}
              </label>
            ))}
          </div>
        )}
        {showManual ? (
          <div className="provider-model-add">
            <input
              type="text"
              value={manualModel}
              onChange={(event) => setManualModel(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); addManualModel(); } }}
              placeholder="輸入模型 ID"
              aria-label="手動輸入模型 ID"
            />
            <button type="button" className="btn btn-sm" onClick={addManualModel} disabled={!manualModel.trim()}>加入</button>
            <button type="button" className="btn btn-sm" onClick={() => setShowManual(false)}>取消</button>
          </div>
        ) : (
          <button type="button" className="provider-add-model-btn" onClick={() => setShowManual(true)}>
            ＋ 新增模型
          </button>
        )}
        {selected.size > 0 && <div className="tiny">已選 {selected.size} 個模型</div>}
      </div>

      {message && <div className="provider-inline-note">{message}</div>}
      {error && <div className="banner banner-red"><span>{error}</span></div>}

      <div className="provider-editor-actions">
        <button type="button" className="btn" onClick={onClose} disabled={busy}>取消</button>
        <button type="button" className="btn btn-grad" onClick={() => void save()} disabled={busy}>
          {busy ? "儲存中…" : mode === "add" ? "新增供應商" : "儲存"}
        </button>
      </div>
    </div>
  );
}

export function ModelProviderCenter({
  roles,
  focusAssistant = false,
  assistantFocusNonce = 0,
}: ModelProviderCenterProps) {
  const [snapshot, setSnapshot] = useState<ProviderCenterSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ mode: "add" | "edit"; provider?: ProviderSnapshotItem } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ProviderSnapshotItem | null>(null);
  const [assistantDraft, setAssistantDraft] = useState<ModelBinding | undefined>(undefined);
  const [assistantBusy, setAssistantBusy] = useState(false);
  const [assistantNotice, setAssistantNotice] = useState<string | null>(null);
  const [assistantError, setAssistantError] = useState<string | null>(null);
  const assistantRef = useRef<HTMLElement | null>(null);

  const load = useCallback(async (showInitial = false): Promise<void> => {
    if (showInitial) setLoading(true);
    else setRefreshing(true);
    setError(null);
    try {
      const next = await api.getSetupProviders();
      setSnapshot(next);
      setAssistantDraft(assistantViewToBinding(next.assistant_model));
      if (!showInitial) setNotice("已重新載入最新設定。");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { void load(true); }, [load]);

  useEffect(() => {
    const handleRefresh = (): void => { void load(false); };
    window.addEventListener("mango-models-refresh", handleRefresh);
    return () => window.removeEventListener("mango-models-refresh", handleRefresh);
  }, [load]);

  useEffect(() => {
    if (!focusAssistant || !snapshot) return;
    const frame = window.requestAnimationFrame(() => {
      const el = assistantRef.current;
      if (!el) return;
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      el.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusAssistant, assistantFocusNonce, snapshot]);

  const configuredProviders = useMemo(
    () => (snapshot?.providers ?? []).filter((provider) => provider.configured),
    [snapshot],
  );
  const catalogProviders = useMemo(() => {
    const order = [
      "deepseek",
      "openai",
      "anthropic",
      "google",
      "openrouter",
      "moonshotai-cn",
      "minimax-cn",
      "minimax",
      "kimi-coding",
      "opencode-go",
      "commandcode",
      "deepinfra",
      "image-minimax",
      "image-nanobanana",
      "image-comfyui",
    ];
    const rank = new Map(order.map((id, index) => [id, index]));
    return (snapshot?.providers ?? [])
      .filter(
        (provider) =>
          !provider.configured &&
          provider.id !== "custom-openai" &&
          provider.id !== "image-mock",
      )
      .sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999));
  }, [snapshot]);

  const providerDependencies = useCallback((providerId: string): string[] => {
    const out: string[] = [];
    for (const role of roles) {
      if (role.model_binding?.provider === providerId) {
        out.push(role.display_name || role.name || role.id);
      }
    }
    if (snapshot?.assistant_model.configured && snapshot.assistant_model.provider === providerId) {
      out.push("AI 工作區助理");
    }
    if (snapshot?.image_slot?.provider_id === providerId) {
      out.push("生圖引擎設定");
    }
    return out;
  }, [roles, snapshot]);

  const deleteProvider = async (provider: ProviderSnapshotItem): Promise<void> => {
    if (!snapshot) return;
    setDeleteTarget(null);
    const usedBy = providerDependencies(provider.id);
    if (usedBy.length > 0) {
      setError(`「${provider.name}」正被 ${usedBy.join("、")} 使用，請先在 Team 或 AI 助理設定改用其他模型，再刪除供應商。`);
      return;
    }
    setRefreshing(true);
    setError(null);
    try {
      await api.resetSetupProvider(provider.id, {
        clear_api_key: true,
        expected_sha256: snapshot.config_sha256,
      });
      await load(false);
      setNotice(`已刪除供應商「${provider.name}」。`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRefreshing(false);
    }
  };

  const saveAssistant = async (): Promise<void> => {
    if (!snapshot || assistantBusy) return;
    if (!assistantDraft) {
      setAssistantError("請選擇 AI 助理模型。");
      return;
    }
    setAssistantBusy(true);
    setAssistantError(null);
    setAssistantNotice(null);
    try {
      const res = await api.updateModelSlots({
        expected_sha256: snapshot.config_sha256,
        assistant_model: {
          provider: assistantDraft.provider,
          model: assistantDraft.model,
          ...(assistantDraft.thinking ? { thinking: assistantDraft.thinking } : {}),
          ...(assistantDraft.max_tokens !== undefined ? { max_tokens: assistantDraft.max_tokens } : {}),
        },
      });
      setSnapshot(res.snapshot);
      setAssistantDraft(assistantViewToBinding(res.snapshot.assistant_model));
      setAssistantNotice("已儲存 AI 助理模型。");
      window.dispatchEvent(new CustomEvent("mango-harness-context-reload"));
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setAssistantError("設定已被其他操作修改。請按重新整理後再儲存。");
      } else {
        setAssistantError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setAssistantBusy(false);
    }
  };

  if (loading && !snapshot) {
    return (
      <div className="card stack">
        <div className="provider-loading"><span className="spin">◌</span> 正在載入模型設定…</div>
      </div>
    );
  }

  return (
    <div className="stack provider-center">
      <div className="provider-heading">
        <div>
          <h2>模型</h2>
          <p className="tiny">填入各供應商的 API Key 即可使用其模型。</p>
        </div>
        <div className="row">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void load(false)}
            disabled={refreshing}
          >
            {refreshing ? <span className="spin">◌</span> : <IRefresh width={13} height={13} />}
            {refreshing ? "重新載入中…" : "重新整理"}
          </button>
        </div>
      </div>

      {error && <div className="banner banner-red"><span>{error}</span></div>}
      {notice && <div className="banner banner-green"><span>{notice}</span></div>}

      {configuredProviders.length > 0 && (
        <div className="provider-list">
          {configuredProviders.map((provider) => {
            const ready = providerIsReady(provider);
            const count = visibleModels(provider).length;
            const open = dialog?.mode === "edit" && dialog.provider?.id === provider.id;
            const disabledProvider = provider.enabled === false;
            const statusText = disabledProvider
              ? "已停用"
              : !ready
                ? "未設定 API Key"
                : count === 0
                  ? "尚未挑選模型"
                  : "";
            const statusOk = !disabledProvider && ready && count > 0;
            return (
              <div className={`provider-row-card ${open ? "open" : ""}`} key={provider.id}>
                <div className="provider-row">
                  <div className="provider-row-name">
                    <strong>{provider.name}</strong>
                    {provider.is_custom && <span className="provider-tag">自訂</span>}
                    {provider.kind === "image" && <span className="provider-tag">生圖</span>}
                    <span
                      className={`provider-status ${statusOk ? "ok" : "warn"}`}
                      title={statusOk ? "已就緒" : statusText}
                      aria-label={statusOk ? "已就緒" : statusText}
                    >
                      <span className="provider-dot" aria-hidden="true" />
                      {statusText}
                    </span>
                  </div>
                  <div className="provider-row-actions">
                    <button
                      type="button"
                      className="provider-action"
                      onClick={() => { setError(null); setDialog({ mode: "edit", provider }); }}
                    >
                      編輯
                    </button>
                    <button
                      type="button"
                      className="provider-action provider-action-danger"
                      disabled={refreshing}
                      onClick={() => {
                        const usedBy = providerDependencies(provider.id);
                        if (usedBy.length > 0) {
                          setError(`「${provider.name}」正被 ${usedBy.join("、")} 使用，請先改用其他模型，再刪除供應商。`);
                          return;
                        }
                        setError(null);
                        setDeleteTarget(provider);
                      }}
                    >
                      刪除
                    </button>
                  </div>
                </div>
                {open && snapshot && (
                  <ProviderFormDialog
                    key={`edit-${provider.id}`}
                    mode="edit"
                    provider={provider}
                    catalog={catalogProviders}
                    snapshotSha={snapshot.config_sha256}
                    onClose={() => setDialog(null)}
                    onSaved={(next, message) => {
                      setSnapshot(next);
                      setAssistantDraft(assistantViewToBinding(next.assistant_model));
                      setDialog(null);
                      setError(null);
                      setNotice(message);
                      window.dispatchEvent(new CustomEvent("mango-harness-context-reload"));
                    }}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {dialog?.mode === "add" && snapshot ? (
        <div className="provider-add-editor">
          <ProviderFormDialog
            key="add"
            mode="add"
            catalog={catalogProviders}
            snapshotSha={snapshot.config_sha256}
            onClose={() => setDialog(null)}
            onSaved={(next, message) => {
              setSnapshot(next);
              setAssistantDraft(assistantViewToBinding(next.assistant_model));
              setDialog(null);
              setError(null);
              setNotice(message);
              window.dispatchEvent(new CustomEvent("mango-harness-context-reload"));
            }}
          />
        </div>
      ) : (
        <button
          type="button"
          className="provider-add-row"
          onClick={() => { setError(null); setDialog({ mode: "add" }); }}
        >
          ＋ 新增模型供應商
        </button>
      )}

      <section
        className="card provider-assistant"
        id="assistant-model-section"
        data-testid="setup-assistant-model"
        ref={assistantRef as any}
        tabIndex={-1}
      >
        <div className="provider-assistant-head">
          <div>
            <h2>AI 工作區助理</h2>
            <p className="tiny">只用於右側 AI 工作區對話，不影響任何角色執行模型。要檢視或修改圖片成品時，請選具備視覺能力的模型。</p>
          </div>
          <span className="tiny provider-assistant-saved">
            {snapshot?.assistant_model.configured
              ? `已儲存：${snapshot.assistant_model.provider}/${snapshot.assistant_model.model}`
              : "尚未設定"}
          </span>
        </div>
        {assistantError && <div className="banner banner-red"><span>{assistantError}</span></div>}
        {assistantNotice && <div className="banner banner-green"><span>{assistantNotice}</span></div>}
        {(snapshot?.enabled_llm_models.length ?? 0) > 0 ? (
          <div className="provider-assistant-form">
            <div className="provider-assistant-picker">
              <ModelBindingPicker
                id="setup-assistant-model-picker"
                label="AI 工作區助理模型"
                options={snapshot?.enabled_llm_models ?? []}
                value={assistantDraft}
                onChange={(next) => setAssistantDraft(next)}
              />
            </div>
            <button
              type="button"
              className="btn btn-grad btn-sm"
              onClick={() => void saveAssistant()}
              disabled={assistantBusy || !assistantDraft}
            >
              {assistantBusy ? "儲存中…" : "儲存"}
            </button>
          </div>
        ) : (
          <div className="provider-inline-note">請先新增供應商並挑選模型。</div>
        )}
      </section>

      {deleteTarget && (
        <div className="backdrop center-modal" role="presentation">
          <div className="modal provider-confirm-modal" role="dialog" aria-modal="true" aria-labelledby="delete-provider-title">
            <h2 id="delete-provider-title">刪除「{deleteTarget.name}」？</h2>
            <p>刪除會移除這位供應商的設定與已存 API Key。使用中的角色或助理必須先改用其他模型。</p>
            <div className="provider-confirm-actions">
              <button type="button" className="btn" onClick={() => setDeleteTarget(null)} disabled={refreshing}>取消</button>
              <button
                type="button"
                className="btn provider-danger-btn"
                onClick={() => void deleteProvider(deleteTarget)}
                disabled={refreshing}
              >
                {refreshing ? "刪除中…" : "刪除供應商"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}