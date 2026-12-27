import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EnabledModelOption, ProviderCenterSnapshot } from "../../../../shared/types";
import { api } from "../api";
import { useWorkspace } from "../WorkspaceContext";
import {
  THINKING_OPTIONS,
  credentialReadyModelOptions,
  groupModelOptions,
  isAllowedThinking,
  modelOptionKey,
  resolveAssistantCurrentModel,
} from "../modelBindingUi";

type MenuPane = "root" | "model" | "effort";

function displayModelName(option: EnabledModelOption): string {
  const parts = option.label.split(" / ");
  return parts.length > 1 ? parts.slice(1).join(" / ") : option.model;
}

function effortLabel(value: string | undefined): string {
  const found = THINKING_OPTIONS.find((option) => option.value === (value ?? "off"));
  return found ? found.label : value ?? "off";
}

export function AssistantModelSelect({ warnings = [] }: { warnings?: string[] }) {
  const { selectedTenantId, tenants } = useWorkspace();
  const effectiveTenantId = selectedTenantId || tenants[0]?.tenant_id || "";
  const [snapshot, setSnapshot] = useState<ProviderCenterSnapshot | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [botCurrent, setBotCurrent] = useState<{ provider: string; model: string; thinking?: string } | null>(null);
  const [open, setOpen] = useState(false);
  const [pane, setPane] = useState<MenuPane>("root");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const next = await api.getSetupProviders();
      // cutover 後 assistant model 現值在 workspace-assistant bot store，不在 legacy config snapshot。
      let bots: Awaited<ReturnType<typeof api.getBots>> | null = null;
      // legacy（未 cutover）維持不呼叫 /api/bots；cutover 後才讀 workspace-assistant bot store。
      if (next.assistant_model_authority === "bot_store") {
        let tenantId = effectiveTenantId;
        if (!tenantId) {
          try { tenantId = (await api.getTenants())[0]?.tenant_id ?? ""; } catch { tenantId = ""; }
        }
        if (tenantId) {
          try { bots = await api.getBots(tenantId); } catch { bots = null; }
        }
      }
      setBotCurrent(resolveAssistantCurrentModel(next, bots));
      setSnapshot(next);
      setLoaded(true);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [effectiveTenantId]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    const reload = (): void => { void load(); };
    window.addEventListener("mango-assistant-model-updated", reload);
    window.addEventListener("mango-harness-context-reload", reload);
    return () => {
      window.removeEventListener("mango-assistant-model-updated", reload);
      window.removeEventListener("mango-harness-context-reload", reload);
    };
  }, [load]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
        setPane("root");
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        setOpen(false);
        setPane("root");
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (open && pane === "model" && credentialReadyModelOptions(snapshot).length > 4) {
      searchRef.current?.focus();
    }
  }, [open, pane, snapshot]);

  const models = credentialReadyModelOptions(snapshot);
  const configAssistant = snapshot?.assistant_model;
  const current = botCurrent ?? (configAssistant?.configured
    ? { provider: configAssistant.provider, model: configAssistant.model, thinking: configAssistant.thinking }
    : null);
  const currentConfigured = Boolean(current?.provider && current?.model);
  const currentOption = models.find(
    (option) => option.provider === current?.provider && option.model === current?.model,
  );
  const currentModelLabel = currentConfigured
    ? (currentOption ? displayModelName(currentOption) : current!.model)
    : null;
  const currentEffort = effortLabel(current?.thinking);

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return models;
    return models.filter((option) =>
      [option.provider, option.model, option.label].some((value) =>
        value.toLowerCase().includes(term),
      ),
    );
  }, [models, query]);
  const groups = useMemo(() => groupModelOptions(filtered), [filtered]);

  const save = async (input: {
    provider: string;
    model: string;
    thinking: string;
  }): Promise<void> => {
    if (busy || !snapshot) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.updateModelSlots({
        expected_sha256: snapshot.config_sha256,
        assistant_model: input,
      });
      setSnapshot(res.snapshot);
      setBotCurrent({ ...input });
      setPane("root");
      setQuery("");
      window.dispatchEvent(new CustomEvent("mango-assistant-model-updated"));
      window.dispatchEvent(new CustomEvent("mango-harness-context-reload"));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  const chooseModel = (option: EnabledModelOption): void => {
    const thinking = current?.thinking && isAllowedThinking(current.thinking)
      ? current.thinking
      : "off";
    void save({ provider: option.provider, model: option.model, thinking });
  };

  const chooseEffort = (value: string): void => {
    if (!currentConfigured || !isAllowedThinking(value) || !current) return;
    void save({ provider: current.provider, model: current.model, thinking: value });
  };

  const triggerLabel = busy
    ? "儲存中…"
    : !loaded
      ? "讀取中…"
      : currentModelLabel ?? (models.length > 0 ? "選擇 AI 模型" : "尚未有可用模型");

  return (
    <div className="assistant-model-select" ref={rootRef}>
      {open && (
        <div className="assistant-model-popover" role="menu" aria-label="AI 助理模型設定">
          {warnings.length > 0 && currentConfigured && (
            <div className="assistant-model-popover-warning" data-testid="harness-assistant-model-warnings" role="status">
              {warnings.map((warning, index) => <div key={index}>{warning}</div>)}
            </div>
          )}
          {pane === "root" && (
            <>
              <button
                type="button"
                role="menuitem"
                className="assistant-model-menu-row"
                onClick={() => { setPane("model"); setQuery(""); }}
                disabled={busy || models.length === 0}
              >
                <span className="assistant-model-menu-label">模型</span>
                <span className="assistant-model-menu-value">{currentModelLabel ?? "尚未選擇"}</span>
                <span aria-hidden="true">›</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="assistant-model-menu-row"
                onClick={() => setPane("effort")}
                disabled={busy || !currentConfigured}
              >
                <span className="assistant-model-menu-label">推理等級</span>
                <span className="assistant-model-menu-value">{currentConfigured ? currentEffort : "—"}</span>
                <span aria-hidden="true">›</span>
              </button>
              {models.length === 0 && (
                <div className="assistant-model-empty">
                  請先在模型設定加入供應商並挑選模型。
                </div>
              )}
            </>
          )}

          {pane === "model" && (
            <>
              <div className="assistant-model-pane-head">
                <button type="button" onClick={() => { setPane("root"); setQuery(""); }} aria-label="返回">‹</button>
                <strong>模型</strong>
              </div>
              {models.length > 4 && (
                <input
                  ref={searchRef}
                  type="search"
                  className="assistant-model-search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜尋模型"
                  aria-label="搜尋 AI 助理模型"
                />
              )}
              <div className="assistant-model-list">
                {groups.length === 0 && (
                  <div className="assistant-model-empty">找不到符合的模型。</div>
                )}
                {groups.map((group) => (
                  <div className="assistant-model-group" key={group.provider}>
                    <div className="assistant-model-group-label">{group.label}</div>
                    {group.options.map((option) => {
                      const selected = currentOption
                        ? modelOptionKey(currentOption) === modelOptionKey(option)
                        : false;
                      return (
                        <button
                          key={modelOptionKey(option)}
                          type="button"
                          role="menuitemradio"
                          aria-checked={selected}
                          className={`assistant-model-option ${selected ? "selected" : ""}`}
                          disabled={busy}
                          onClick={() => chooseModel(option)}
                        >
                          <span>{displayModelName(option)}</span>
                          {selected && <span aria-hidden="true">✓</span>}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            </>
          )}

          {pane === "effort" && (
            <>
              <div className="assistant-model-pane-head">
                <button type="button" onClick={() => setPane("root")} aria-label="返回">‹</button>
                <strong>推理等級</strong>
              </div>
              <div className="assistant-model-list">
                {THINKING_OPTIONS.filter((option) => option.value !== "").map((option) => {
                  const selected = (current?.thinking ?? "off") === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      className={`assistant-model-option ${selected ? "selected" : ""}`}
                      disabled={busy || !currentConfigured}
                      onClick={() => chooseEffort(option.value)}
                    >
                      <span>{option.label}</span>
                      {selected && <span aria-hidden="true">✓</span>}
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}

      {error && <div className="assistant-model-error" role="alert">{error}</div>}

      <button
        type="button"
        className={`assistant-model-trigger ${currentModelLabel ? "" : "unset"}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="AI 助理模型與推理等級"
        title={warnings.length > 0 && currentConfigured ? warnings.join(" ") : undefined}
        disabled={busy}
        onClick={() => {
          setOpen((value) => !value);
          setPane("root");
          setQuery("");
          setError(null);
        }}
      >
        <span className="assistant-model-trigger-model">{triggerLabel}</span>
        {currentConfigured && (
          <span className="assistant-model-trigger-effort">
            {THINKING_OPTIONS.find((option) => option.value === (current!.thinking ?? "off"))?.label.replace(/（.*?）/, "")}
          </span>
        )}
        <span className="assistant-model-chevron" aria-hidden="true">⌄</span>
      </button>
    </div>
  );
}
