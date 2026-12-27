import { useEffect, useMemo, useRef, useState } from "react";
import type {
  BackupSnapshotMeta,
  ModelBinding,
  ProviderCenterSnapshot,
  ProviderModelCapability,
  ProviderSnapshotItem,
  ProviderTestResponse,
  HarnessAssemblySnapshot,
  HarnessCapabilityDef,
  HarnessParams,
  HarnessPresetSummary,
} from "../../../shared/types";
import { ApiError, api } from "./api";
import { useWorkspace } from "./WorkspaceContext";
import { formatDate, formatUsd, formatNumber } from "./stageMeta";
import { capabilityLabelZh } from "../../../shared/model-capabilities";
import { roleLabel } from "./roleMeta";
import { ModelBindingPicker } from "./components/ModelBindingPicker";
import { ModelProviderCenter } from "./components/ModelProviderCenter";
import {
  assistantViewToBinding,
  cleanModelBinding,
  credentialReadyModelOptions,
  modelBindingDetail,
  validateModelBindingForSave,
} from "./modelBindingUi";
import { IRefresh } from "./icons3";

type SetupTab = "storage" | "models" | "harness" | "isolation" | "ledger";

const TABS: Array<{ id: SetupTab; label: string }> = [
  { id: "storage", label: "儲存與備份" },
  { id: "models", label: "模型與供應商" },
  { id: "harness", label: "Pi 底座裝配" },
  { id: "isolation", label: "客戶隔離與熔斷" },
  { id: "ledger", label: "費用帳本" },
];

function parseSetupQuery(): { tab: SetupTab; focusAssistant: boolean } {
  if (typeof window === "undefined") return { tab: "storage", focusAssistant: false };
  const params = new URLSearchParams(window.location.search);
  const tabParam = params.get("tab");
  const tab: SetupTab =
    tabParam === "storage" ||
    tabParam === "models" ||
    tabParam === "harness" ||
    tabParam === "isolation" ||
    tabParam === "ledger"
      ? tabParam
      : "storage";
  return { tab, focusAssistant: params.get("focus") === "assistant" };
}

const MODEL_SOURCE_LABELS: Record<string, string> = {
  builtin: "內建",
  live: "線上",
  custom: "自訂",
};

const THINKING_OPTIONS = [
  { value: "off", label: "關閉" },
  { value: "minimal", label: "最低" },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "xhigh", label: "最高" },
];

const HARNESS_LAYER_LABELS: Record<string, string> = {
  core: "Core（不可關閉）",
  context: "Context（情境與記憶）",
  gates: "Gates（品檢與閘門）",
  tools: "Tools（工具鏈）",
  resilience: "Resilience（韌性）",
};

function defaultHarnessParams(): HarnessParams {
  return {
    vlm_min_score: 60,
    vlm_mode: "blocking",
    max_auto_revisions: 2,
    default_risk_appetite: "bold",
    max_turns_override: null,
    max_cost_usd_override: null,
  };
}

function harnessScopeLabel(scope: string): string {
  if (scope === "campaign") return "專案覆寫";
  if (scope === "brand") return "行銷目標覆寫";
  if (scope === "tenant") return "工作空間覆寫";
  return "引擎預設";
}

const API_PROTOCOL_OPTIONS = [
  { value: "openai-completions", label: "OpenAI 相容（chat completions）" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "anthropic-messages", label: "Anthropic Messages" },
  { value: "google-generative-ai", label: "Google Generative AI" },
];

interface ProviderDraft {
  api_key: string;
  base_url: string;
  api: string;
  region: string;
  search: string;
  newModelId: string;
  newModelVision: boolean;
  newModelReasoning: boolean;
  newModelImageGen: boolean;
}

interface SlotDraft {
  provider: string;
  model: string;
  thinking: string;
}

function makeProviderDraft(provider: ProviderSnapshotItem | undefined): ProviderDraft {
  return {
    api_key: "",
    base_url: provider?.base_url ?? "",
    api: provider?.api ?? "",
    region: provider?.region ?? "",
    search: "",
    newModelId: "",
    newModelVision: false,
    newModelReasoning: false,
    newModelImageGen: false,
  };
}

function providerStatusMeta(provider: ProviderSnapshotItem): { label: string; cls: string } {
  if (provider.credential.source === "credentials") {
    return { label: "已存金鑰", cls: "pill-green" };
  }
  if (provider.credential.source === "env") {
    return { label: "環境變數就緒", cls: "pill-green" };
  }
  if (provider.credential.source === "mmx_config") {
    return { label: "本機預設", cls: "pill-green" };
  }
  if (!provider.requires_api_key) return { label: "免金鑰", cls: "" };
  return { label: "未設定", cls: "pill-amber" };
}

function providerCredentialHint(provider: ProviderSnapshotItem): string {
  if (provider.credential.masked_hint) return provider.credential.masked_hint;
  if (provider.credential.env_var) return `環境變數 ${provider.credential.env_var}`;
  if (!provider.requires_api_key) return "此供應商不需 API Key";
  return "尚未設定金鑰";
}

function providerCredentialSourceHint(provider: ProviderSnapshotItem): string {
  if (provider.credential.source === "credentials") return "來源：本機唯寫憑證";
  if (provider.credential.source === "env") {
    return provider.credential.env_var
      ? `來源：環境變數 ${provider.credential.env_var}`
      : "來源：環境變數";
  }
  if (provider.credential.source === "mmx_config") return "來源：本機預設（~/.mmx/config.json）";
  if (!provider.requires_api_key) return "此供應商不需 API Key";
  return "尚未設定金鑰";
}

function capabilityLabel(capability: ProviderModelCapability): string {
  return capabilityLabelZh(capability)?.label ?? capability;
}

export function SetupPage() {
  const { tenants, roles, selectedTenantId, selectedBrandId, refreshAll } = useWorkspace();
  const [tab, setTab] = useState<SetupTab>(() => parseSetupQuery().tab);
  const [focusAssistant, setFocusAssistant] = useState<boolean>(
    () => parseSetupQuery().focusAssistant,
  );
  const [assistantFocusNonce, setAssistantFocusNonce] = useState(0);
  const assistantSectionRef = useRef<HTMLDivElement | null>(null);
  const [storageRoot, setStorageRoot] = useState("");
  const [storageExists, setStorageExists] = useState(false);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [storageNotice, setStorageNotice] = useState<string | null>(null);
  const [backups, setBackups] = useState<BackupSnapshotMeta[]>([]);
  const [backupNote, setBackupNote] = useState("");
  const [backupBusy, setBackupBusy] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [providerSnapshot, setProviderSnapshot] = useState<ProviderCenterSnapshot | null>(null);
  const [providerDrafts, setProviderDrafts] = useState<Record<string, ProviderDraft>>({});
  const [expandedProvider, setExpandedProvider] = useState<string | null>(null);
  const [providerLoading, setProviderLoading] = useState(false);
  const [providerBusyId, setProviderBusyId] = useState<string | null>(null);
  const [providerError, setProviderError] = useState<string | null>(null);
  const [providerNotice, setProviderNotice] = useState<string | null>(null);
  const [providerConflict, setProviderConflict] = useState<string | null>(null);
  const [providerTestResults, setProviderTestResults] = useState<Record<string, ProviderTestResponse>>({});
  const [providerTestingId, setProviderTestingId] = useState<string | null>(null);
  const [modelLimits, setModelLimits] = useState<Record<string, number>>({});
  const [slotDraft, setSlotDraft] = useState<Record<string, SlotDraft>>({});
  const [imageSlotDraft, setImageSlotDraft] = useState<{ adapter: string; model: string }>({
    adapter: "",
    model: "",
  });
  const [slotsBusy, setSlotsBusy] = useState(false);
  const [slotsNotice, setSlotsNotice] = useState<string | null>(null);
  const [slotsError, setSlotsError] = useState<string | null>(null);
  const [assistantDraft, setAssistantDraft] = useState<ModelBinding | undefined>(undefined);
  const [assistantBusy, setAssistantBusy] = useState(false);
  const [assistantNotice, setAssistantNotice] = useState<string | null>(null);
  const [assistantError, setAssistantError] = useState<string | null>(null);
  const [assistantConflict, setAssistantConflict] = useState<string | null>(null);
  const [harnessSnapshot, setHarnessSnapshot] = useState<HarnessAssemblySnapshot | null>(null);
  const [harnessLoading, setHarnessLoading] = useState(false);
  const [harnessBusy, setHarnessBusy] = useState(false);
  const [harnessError, setHarnessError] = useState<string | null>(null);
  const [harnessNotice, setHarnessNotice] = useState<string | null>(null);
  const [harnessConflict, setHarnessConflict] = useState<string | null>(null);
  const [harnessScope, setHarnessScope] = useState<"tenant" | "brand">("tenant");
  const [harnessPresetId, setHarnessPresetId] = useState<string>("full-agency-studio");
  const [harnessCapabilities, setHarnessCapabilities] = useState<Record<string, boolean>>({});
  const [harnessParams, setHarnessParams] = useState<HarnessParams>(() => defaultHarnessParams());
  const [harnessPresetNotice, setHarnessPresetNotice] = useState<string | null>(null);

  const applyProviderSnapshot = (snapshot: ProviderCenterSnapshot): void => {
    setProviderSnapshot(snapshot);
    setProviderDrafts((prev) => {
      const next: Record<string, ProviderDraft> = {};
      for (const provider of snapshot.providers) {
        const existing = prev[provider.id];
        next[provider.id] = existing
          ? {
              ...existing,
              base_url: provider.base_url ?? "",
              api: provider.api ?? "",
              region: provider.region ?? "",
            }
          : makeProviderDraft(provider);
      }
      return next;
    });
    const nextSlots: Record<string, SlotDraft> = {};
    for (const slot of snapshot.llm_slots) {
      nextSlots[slot.slot] = {
        provider: slot.provider,
        model: slot.model,
        thinking: slot.thinking || "off",
      };
    }
    setSlotDraft(nextSlots);
    setImageSlotDraft({
      adapter: snapshot.image_slot.provider_id || snapshot.image_slot.adapter || "image-mock",
      model: snapshot.image_slot.model || "",
    });
    setAssistantDraft(assistantViewToBinding(snapshot.assistant_model));
  };

  const loadProviderCenter = async (): Promise<void> => {
    setProviderLoading(true);
    setProviderError(null);
    try {
      const snapshot = await api.getSetupProviders();
      applyProviderSnapshot(snapshot);
    } catch (caught) {
      setProviderError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setProviderLoading(false);
    }
  };

  const handleProviderFailure = async (caught: unknown): Promise<void> => {
    if (caught instanceof ApiError && caught.status === 409) {
      setProviderConflict("設定已被其他操作修改（409 樂觀鎖衝突）；已重新載入最新設定，請再次確認後儲存。");
      setProviderError(null);
      await loadProviderCenter();
      return;
    }
    setProviderError(caught instanceof Error ? caught.message : String(caught));
  };

  const updateProviderDraft = (providerId: string, patch: Partial<ProviderDraft>): void => {
    setProviderDrafts((prev) => ({
      ...prev,
      [providerId]: { ...(prev[providerId] ?? makeProviderDraft(undefined)), ...patch },
    }));
  };

  const saveProvider = async (provider: ProviderSnapshotItem): Promise<void> => {
    if (!providerSnapshot || providerBusyId) return;
    const draft = providerDrafts[provider.id] ?? makeProviderDraft(provider);
    setProviderBusyId(provider.id);
    setProviderError(null);
    setProviderNotice(null);
    setProviderConflict(null);
    setProviderTestResults((prev) => {
      const next = { ...prev };
      delete next[provider.id];
      return next;
    });
    try {
      const res = await api.updateSetupProvider(provider.id, {
        expected_sha256: providerSnapshot.config_sha256,
        ...(draft.api_key.trim() ? { api_key: draft.api_key.trim() } : {}),
        base_url: draft.base_url.trim(),
        ...(draft.api ? { api: draft.api } : {}),
        ...(provider.kind === "image" ? { region: draft.region.trim() } : {}),
      });
      applyProviderSnapshot(res.snapshot);
      updateProviderDraft(provider.id, { api_key: "" });
      setProviderNotice(`已儲存 ${provider.name} 設定`);
    } catch (caught) {
      await handleProviderFailure(caught);
    } finally {
      setProviderBusyId(null);
    }
  };

  const clearProviderKey = async (provider: ProviderSnapshotItem): Promise<void> => {
    if (!providerSnapshot || providerBusyId) return;
    setProviderBusyId(provider.id);
    setProviderError(null);
    setProviderNotice(null);
    setProviderConflict(null);
    try {
      const res = await api.updateSetupProvider(provider.id, {
        expected_sha256: providerSnapshot.config_sha256,
        clear_api_key: true,
      });
      applyProviderSnapshot(res.snapshot);
      updateProviderDraft(provider.id, { api_key: "" });
      setProviderNotice(`已清除 ${provider.name} 的已存金鑰`);
    } catch (caught) {
      await handleProviderFailure(caught);
    } finally {
      setProviderBusyId(null);
    }
  };

  const setProviderVisibleModels = async (
    provider: ProviderSnapshotItem,
    visibleIds: string[],
  ): Promise<void> => {
    if (!providerSnapshot || providerBusyId) return;
    const visibleSet = new Set(visibleIds);
    const hiddenIds = provider.models
      .map((model) => model.id)
      .filter((id) => !visibleSet.has(id));
    setProviderBusyId(provider.id);
    setProviderError(null);
    setProviderConflict(null);
    try {
      const res = await api.updateSetupProvider(provider.id, {
        expected_sha256: providerSnapshot.config_sha256,
        visible_models: null,
        hidden_models: hiddenIds,
      });
      applyProviderSnapshot(res.snapshot);
    } catch (caught) {
      await handleProviderFailure(caught);
    } finally {
      setProviderBusyId(null);
    }
  };

  const toggleModelVisibility = async (
    provider: ProviderSnapshotItem,
    modelId: string,
    nextVisible: boolean,
  ): Promise<void> => {
    const visibleIds = provider.models
      .map((model) => model.id)
      .filter((id) => (id === modelId ? nextVisible : provider.models.find((m) => m.id === id)?.visible));
    await setProviderVisibleModels(provider, visibleIds);
  };

  const refreshProvider = async (provider: ProviderSnapshotItem): Promise<void> => {
    if (providerBusyId) return;
    setProviderBusyId(provider.id);
    setProviderError(null);
    setProviderNotice(null);
    try {
      const res = await api.refreshSetupProvider(provider.id);
      applyProviderSnapshot(res.snapshot);
      setProviderNotice(`${provider.name}：${res.message}`);
    } catch (caught) {
      await handleProviderFailure(caught);
    } finally {
      setProviderBusyId(null);
    }
  };

  const testProvider = async (provider: ProviderSnapshotItem): Promise<void> => {
    if (providerTestingId) return;
    setProviderTestingId(provider.id);
    setProviderError(null);
    setProviderNotice(null);
    setProviderConflict(null);
    try {
      const result = await api.testSetupProvider(provider.id);
      setProviderTestResults((prev) => ({ ...prev, [provider.id]: result }));
    } catch (caught) {
      setProviderTestResults((prev) => ({
        ...prev,
        [provider.id]: {
          ok: false,
          provider_id: provider.id,
          latency_ms: 0,
          message: caught instanceof Error ? caught.message : String(caught),
        },
      }));
    } finally {
      setProviderTestingId(null);
    }
  };

  const resetProvider = async (provider: ProviderSnapshotItem): Promise<void> => {
    if (!providerSnapshot || providerBusyId) return;
    setProviderBusyId(provider.id);
    setProviderError(null);
    setProviderNotice(null);
    setProviderConflict(null);
    try {
      const res = await api.resetSetupProvider(provider.id, {
        expected_sha256: providerSnapshot.config_sha256,
      });
      applyProviderSnapshot(res.snapshot);
      setProviderNotice(`已恢復 ${provider.name} 預設設定（已存金鑰保留）`);
    } catch (caught) {
      await handleProviderFailure(caught);
    } finally {
      setProviderBusyId(null);
    }
  };

  const addCustomModel = async (provider: ProviderSnapshotItem): Promise<void> => {
    if (!providerSnapshot || providerBusyId) return;
    const draft = providerDrafts[provider.id] ?? makeProviderDraft(provider);
    const id = draft.newModelId.trim();
    if (!id) {
      setProviderError("請輸入自訂模型 ID");
      return;
    }
    const existingCustom = provider.models
      .filter((model) => model.source === "custom")
      .map((model) => ({
        id: model.id,
        name: model.name,
        vision: model.capabilities.includes("vision"),
        reasoning: model.capabilities.includes("reasoning"),
        image_gen: model.capabilities.includes("image_gen"),
      }));
    const nextCustom = [
      ...existingCustom.filter((model) => model.id !== id),
      {
        id,
        name: id,
        vision: draft.newModelVision,
        reasoning: draft.newModelReasoning,
        image_gen: provider.kind === "image" ? true : draft.newModelImageGen,
      },
    ];
    setProviderBusyId(provider.id);
    setProviderError(null);
    setProviderConflict(null);
    try {
      const res = await api.updateSetupProvider(provider.id, {
        expected_sha256: providerSnapshot.config_sha256,
        custom_models: nextCustom,
      });
      applyProviderSnapshot(res.snapshot);
      updateProviderDraft(provider.id, {
        newModelId: "",
        newModelVision: false,
        newModelReasoning: false,
        newModelImageGen: false,
      });
      setProviderNotice(`已新增自訂模型 ${id}`);
    } catch (caught) {
      await handleProviderFailure(caught);
    } finally {
      setProviderBusyId(null);
    }
  };

  const saveSlots = async (): Promise<void> => {
    if (!providerSnapshot || slotsBusy) return;
    setSlotsBusy(true);
    setSlotsError(null);
    setSlotsNotice(null);
    setProviderConflict(null);
    try {
      const llmSlots: Record<string, { provider: string; model: string; thinking: string }> = {};
      for (const slot of providerSnapshot.llm_slots) {
        const draft = slotDraft[slot.slot] ?? {
          provider: slot.provider,
          model: slot.model,
          thinking: slot.thinking,
        };
        llmSlots[slot.slot] = {
          provider: draft.provider,
          model: draft.model,
          thinking: draft.thinking,
        };
      }
      const res = await api.updateModelSlots({
        expected_sha256: providerSnapshot.config_sha256,
        llm_slots: llmSlots,
        image_slot: {
          adapter: imageSlotDraft.adapter,
          model: imageSlotDraft.model,
        },
      });
      applyProviderSnapshot(res.snapshot);
      setSlotsNotice("已儲存全域模型範本與生圖引擎綁定");
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setProviderConflict("全域模型範本已被其他操作修改（409 樂觀鎖衝突）；已重新載入最新設定。");
        await loadProviderCenter();
      } else {
        setSlotsError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setSlotsBusy(false);
    }
  };

  const saveAssistantModel = async (): Promise<void> => {
    if (!providerSnapshot || assistantBusy) return;
    setAssistantBusy(true);
    setAssistantError(null);
    setAssistantNotice(null);
    setAssistantConflict(null);
    try {
      const validation = validateModelBindingForSave(
        assistantDraft,
        credentialReadyModelOptions(providerSnapshot),
        [],
      );
      if (validation) {
        setAssistantError(validation);
        return;
      }
      if (!assistantDraft) return;
      const binding = cleanModelBinding({
        ...assistantDraft,
        thinking: assistantDraft.thinking ?? "off",
      });
      const res = await api.updateModelSlots({
        expected_sha256: providerSnapshot.config_sha256,
        assistant_model: {
          provider: binding.provider,
          model: binding.model,
          ...(binding.thinking ? { thinking: binding.thinking } : {}),
          ...(binding.max_tokens !== undefined ? { max_tokens: binding.max_tokens } : {}),
        },
      });
      applyProviderSnapshot(res.snapshot);
      setAssistantNotice("已儲存 AI 工作區助理模型（僅供右側 AI 工作區使用）");
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setAssistantConflict(
          "AI 工作區助理模型已被其他操作修改（409 樂觀鎖衝突）；已重新載入最新設定。",
        );
        await loadProviderCenter();
      } else {
        setAssistantError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setAssistantBusy(false);
    }
  };

  const applyHarnessSnapshot = (snapshot: HarnessAssemblySnapshot): void => {
    setHarnessSnapshot(snapshot);
    setHarnessPresetId(snapshot.effective.preset_id);
    setHarnessCapabilities({ ...snapshot.effective.capabilities });
    setHarnessParams({ ...defaultHarnessParams(), ...snapshot.effective.params });
  };

  const loadHarness = async (): Promise<void> => {
    if (!selectedTenantId) return;
    setHarnessLoading(true);
    setHarnessError(null);
    try {
      const snapshot = await api.getHarnessAssembly(
        selectedTenantId,
        selectedBrandId || undefined,
      );
      applyHarnessSnapshot(snapshot);
    } catch (caught) {
      setHarnessError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setHarnessLoading(false);
    }
  };

  const harnessPresetDiffCount = (preset: HarnessPresetSummary): number => {
    let changes = 0;
    const catalog = harnessSnapshot?.catalog ?? [];
    for (const cap of catalog) {
      if (Boolean(harnessCapabilities[cap.id]) !== Boolean(preset.capabilities[cap.id])) changes += 1;
    }
    const keys: Array<keyof HarnessParams> = [
      "vlm_min_score",
      "vlm_mode",
      "max_auto_revisions",
      "default_risk_appetite",
      "max_turns_override",
      "max_cost_usd_override",
    ];
    for (const key of keys) {
      if ((harnessParams[key] ?? null) !== (preset.params[key] ?? null)) changes += 1;
    }
    return changes;
  };

  const applyHarnessPreset = (preset: HarnessPresetSummary): void => {
    const changes = harnessPresetDiffCount(preset);
    setHarnessPresetId(preset.id);
    setHarnessCapabilities({ ...preset.capabilities });
    setHarnessParams({ ...defaultHarnessParams(), ...preset.params });
    setHarnessPresetNotice(
      `已套用範本「${preset.name}」到草稿（與目前草稿差異 ${changes} 項）`,
    );
    setHarnessError(null);
    setHarnessConflict(null);
  };

  const toggleHarnessCapability = (cap: HarnessCapabilityDef): void => {
    if (cap.immutable) return;
    setHarnessCapabilities((prev) => ({
      ...prev,
      [cap.id]: !prev[cap.id],
    }));
  };

  const updateHarnessParam = (key: keyof HarnessParams, value: unknown): void => {
    setHarnessParams((prev) => ({ ...prev, [key]: value }));
  };

  const saveHarness = async (): Promise<void> => {
    if (!harnessSnapshot || harnessBusy || !selectedTenantId) return;
    if (harnessScope === "brand" && !selectedBrandId) {
      setHarnessError("品牌覆寫需要先選擇品牌。");
      return;
    }
    setHarnessBusy(true);
    setHarnessError(null);
    setHarnessNotice(null);
    setHarnessConflict(null);
    const expected =
      harnessScope === "brand"
        ? harnessSnapshot.effective.brand_sha256 ?? undefined
        : harnessSnapshot.effective.tenant_sha256 ?? undefined;
    try {
      const res = await api.updateHarnessAssembly({
        tenant: selectedTenantId,
        ...(selectedBrandId ? { brand: selectedBrandId } : {}),
        scope: harnessScope,
        preset_id: harnessPresetId,
        capabilities: harnessCapabilities,
        params: harnessParams,
        ...(expected ? { expected_sha256: expected } : {}),
      });
      applyHarnessSnapshot(res.snapshot);
      setHarnessNotice("已儲存 Pi 底座裝配");
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setHarnessConflict("底座設定已被其他操作修改（409 樂觀鎖衝突）；已重新載入最新設定。");
        await loadHarness();
      } else {
        setHarnessError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setHarnessBusy(false);
    }
  };

  const resetHarness = async (): Promise<void> => {
    if (!harnessSnapshot || harnessBusy || !selectedTenantId) return;
    if (harnessScope === "brand" && !selectedBrandId) {
      setHarnessError("品牌覆寫需要先選擇品牌。");
      return;
    }
    setHarnessBusy(true);
    setHarnessError(null);
    setHarnessNotice(null);
    setHarnessConflict(null);
    const expected =
      harnessScope === "brand"
        ? harnessSnapshot.effective.brand_sha256 ?? undefined
        : harnessSnapshot.effective.tenant_sha256 ?? undefined;
    try {
      const res = await api.resetHarnessAssembly({
        tenant: selectedTenantId,
        ...(selectedBrandId ? { brand: selectedBrandId } : {}),
        scope: harnessScope,
        ...(expected ? { expected_sha256: expected } : {}),
      });
      applyHarnessSnapshot(res.snapshot);
      setHarnessNotice("已恢復上層預設底座設定");
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setHarnessConflict("底座設定已被其他操作修改（409 樂觀鎖衝突）；已重新載入最新設定。");
        await loadHarness();
      } else {
        setHarnessError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setHarnessBusy(false);
    }
  };

  const loadStorage = async () => {
    try {
      const info = await api.getSetupStorage();
      setStorageRoot(info.tenantsRoot);
      setStorageExists(info.exists);
      setStorageError(null);
    } catch (caught) {
      setStorageError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const loadBackups = async () => {
    try {
      const res = await api.listBackups();
      setBackups(res.backups ?? []);
    } catch (caught) {
      setStorageError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  useEffect(() => {
    void loadStorage();
    void loadBackups();
  }, []);

  useEffect(() => {
    const syncFromUrl = () => {
      const next = parseSetupQuery();
      setTab(next.tab);
      setFocusAssistant(next.focusAssistant);
      if (next.focusAssistant) setAssistantFocusNonce((value) => value + 1);
    };
    window.addEventListener("popstate", syncFromUrl);
    window.addEventListener("mango-setup-focus", syncFromUrl);
    return () => {
      window.removeEventListener("popstate", syncFromUrl);
      window.removeEventListener("mango-setup-focus", syncFromUrl);
    };
  }, []);

  useEffect(() => {
    if (tab !== "models" || !focusAssistant || !providerSnapshot) return;
    const el = assistantSectionRef.current;
    if (!el) return;
    const frame = window.requestAnimationFrame(() => {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      el.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [tab, focusAssistant, assistantFocusNonce, providerSnapshot]);

  useEffect(() => {
    if (tab === "harness") {
      void loadHarness();
    }
  }, [tab, selectedTenantId, selectedBrandId]);

  const saveStorage = async () => {
    setStorageError(null);
    setStorageNotice(null);
    try {
      const info = await api.updateSetupStorage(storageRoot.trim());
      setStorageRoot(info.tenantsRoot);
      setStorageExists(info.exists);
      setStorageNotice("已更新執行期客戶資料儲存目錄");
      await loadBackups();
      await refreshAll();
    } catch (caught) {
      setStorageError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const createBackup = async () => {
    if (backupBusy) return;
    setBackupBusy(true);
    setStorageError(null);
    setStorageNotice(null);
    try {
      const res = await api.createBackup({
        ...(selectedTenantId ? { tenant: selectedTenantId } : {}),
        note: backupNote.trim() || "手動快照備份",
      });
      setBackupNote("");
      setStorageNotice(`已建立備份：${res.backup.id}`);
      await loadBackups();
    } catch (caught) {
      setStorageError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBackupBusy(false);
    }
  };

  const restore = async (id: string) => {
    if (restoringId) return;
    setRestoringId(id);
    setStorageError(null);
    setStorageNotice(null);
    try {
      const res = await api.restoreBackup(id);
      setStorageNotice(`已還原 ${res.restored_files} 個檔案（${res.restored_tenants.join("、")}）`);
      await loadStorage();
      await refreshAll();
    } catch (caught) {
      setStorageError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRestoringId(null);
    }
  };

  const totalUsage = useMemo(
    () =>
      tenants.reduce(
        (acc, t) => ({
          input: acc.input + Number(t.usage?.input_tokens ?? 0),
          output: acc.output + Number(t.usage?.output_tokens ?? 0),
          media: acc.media + Number(t.usage?.media_units ?? 0),
          cost: acc.cost + Number(t.usage?.estimated_usd ?? 0),
        }),
        { input: 0, output: 0, media: 0, cost: 0 },
      ),
    [tenants],
  );

  const modelAliases = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const role of roles) {
      const alias = role.default_model_alias || "balanced";
      const list = map.get(alias) ?? [];
      list.push(roleLabel(role));
      map.set(alias, list);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [roles]);

  return (
    <div className="stack">
      <div className="page-bar">
        <h1>Setup（全域與客戶系統設定）</h1>
        {tab !== "models" && (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              void loadStorage();
              void loadBackups();
              if (tab === "harness") void loadHarness();
            }}
          >
            <IRefresh width={13} height={13} /> 重新整理
          </button>
        )}
      </div>

      <div className="tabs">
        {TABS.map((item) => (
          <button
            type="button"
            key={item.id}
            className={`tab-btn ${tab === item.id ? "active" : ""}`}
            onClick={() => {
              setTab(item.id);
              if (item.id !== "models") setFocusAssistant(false);
            }}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === "storage" && (
        <div className="card stack">
          <div className="between">
            <h2>客戶資料儲存與快照備份</h2>
            <span className={`pill ${storageExists ? "pill-green" : "pill-amber"}`}>
              {storageExists ? "目錄存在" : "目錄尚未存在"}
            </span>
          </div>
          <div className="field">
            <label>客戶資料儲存目錄（tenantsRoot）</label>
            <div className="field-row">
              <input type="text" value={storageRoot} onChange={(e) => setStorageRoot(e.target.value)} aria-label="客戶資料儲存目錄" />
              <button type="button" className="btn btn-grad btn-sm" onClick={() => void saveStorage()}>儲存路徑</button>
            </div>
            <span className="tiny">禁止包含 .. 路徑穿越或指向 symlink；儲存後即時套用於 API 與執行器。</span>
          </div>
          {storageError && <div className="banner banner-red"><span>{storageError}</span></div>}
          {storageNotice && <div className="banner banner-green"><span>{storageNotice}</span></div>}

          <div className="field">
            <label>備份備註</label>
            <div className="field-row">
              <input type="text" value={backupNote} onChange={(e) => setBackupNote(e.target.value)} placeholder="例如：上線前快照" aria-label="備份備註" />
              <button type="button" className="btn btn-grad btn-sm" onClick={() => void createBackup()} disabled={backupBusy}>
                {backupBusy ? "備份中…" : "立即建立備份"}
              </button>
            </div>
          </div>

          <div className="stack-sm">
            <div className="block-tag">可用快照（{backups.length}）</div>
            {backups.map((bk) => (
              <div className="check-row" key={bk.id}>
                <div>
                  <strong>{bk.note || bk.id}</strong>
                  <div className="tiny">
                    {bk.id} ｜ {formatDate(bk.created_at)} ｜ {(bk.size_bytes / 1024).toFixed(1)} KB ｜ {bk.tenant_count} 個客戶
                  </div>
                </div>
                <button type="button" className="btn btn-sm" onClick={() => void restore(bk.id)} disabled={restoringId !== null}>
                  {restoringId === bk.id ? "還原中…" : "還原"}
                </button>
              </div>
            ))}
            {backups.length === 0 && <div className="sub">尚未建立任何快照。</div>}
          </div>
        </div>
      )}

      {tab === "models" && (
        <ModelProviderCenter
          roles={roles}
          focusAssistant={focusAssistant}
          assistantFocusNonce={assistantFocusNonce}
        />
      )}

      {tab === "harness" && (
        <div className="stack">
          {harnessError && <div className="banner banner-red"><span>{harnessError}</span></div>}
          {harnessNotice && <div className="banner banner-green"><span>{harnessNotice}</span></div>}
          {harnessConflict && <div className="banner banner-amber"><span>{harnessConflict}</span></div>}
          {harnessLoading && !harnessSnapshot && (
            <div className="card sub">正在載入 Pi 底座裝配…</div>
          )}
          {!selectedTenantId && <div className="card sub">請先選擇客戶後再裝配 Pi 底座。</div>}
          {harnessSnapshot && (
            <>
              <div className="card stack">
                <div className="between">
                  <div>
                    <h2>Pi 底座裝配</h2>
                    <div className="tiny">
                      目前生效：<strong>{harnessSnapshot.effective.preset_name}</strong>
                      （{harnessSnapshot.effective.preset_id}） ｜ 繼承來源：
                      <span className="pill">{harnessScopeLabel(harnessSnapshot.effective.source_scope)}</span>
                      {selectedTenantId ? ` ｜ 客戶：${selectedTenantId}` : ""}
                      {selectedBrandId ? ` ｜ 品牌：${selectedBrandId}` : ""}
                    </div>
                  </div>
                  <button type="button" className="btn btn-sm" onClick={() => void loadHarness()}>
                    <IRefresh width={13} height={13} /> 重新載入
                  </button>
                </div>
                <div className="banner banner-amber">
                  <span>安全硬邊界：Core 層 4 個能力（pi_agent_core／sandbox_fs／contract_validator／reviewer_tool_lock）為 immutable，禁止關閉；違反或依賴矛盾會被 API 以 400 拒絕。</span>
                </div>
                <div className="row">
                  <span className="tiny">作用範圍</span>
                  <button
                    type="button"
                    className={`btn btn-sm ${harnessScope === "tenant" ? "btn-green" : ""}`}
                    onClick={() => setHarnessScope("tenant")}
                  >
                    目前客戶共用覆寫
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm ${harnessScope === "brand" ? "btn-green" : ""}`}
                    onClick={() => setHarnessScope("brand")}
                    disabled={!selectedBrandId}
                  >
                    目前品牌專屬覆寫
                  </button>
                  <span className="tiny">寫入層級：{harnessScope === "brand" ? "品牌 harness.yaml" : "客戶 overrides/harness.yaml"}</span>
                </div>
              </div>

              <div className="card stack">
                <div className="between">
                  <h3>一鍵底座範本（{harnessSnapshot.presets.length}）</h3>
                  <span className="tiny">點擊範本只會套入草稿，需按下方「儲存裝配」才會落盤</span>
                </div>
                {harnessPresetNotice && (
                  <div className="banner banner-green"><span>{harnessPresetNotice}</span></div>
                )}
                <div className="grid-2">
                  {harnessSnapshot.presets.map((preset) => (
                    <button
                      type="button"
                      key={preset.id}
                      className="card card-sm stack"
                      onClick={() => applyHarnessPreset(preset)}
                      style={{
                        gap: 6,
                        textAlign: "left",
                        cursor: "pointer",
                        borderColor: harnessPresetId === preset.id ? "var(--accent)" : undefined,
                      }}
                    >
                      <div className="between">
                        <strong>{preset.name}</strong>
                        <div className="row">
                          {preset.is_default && <span className="pill">預設</span>}
                          {harnessPresetId === preset.id && <span className="pill pill-green">草稿選用</span>}
                        </div>
                      </div>
                      <div className="tiny">{preset.description}</div>
                      <div className="tiny">
                        VLM 門檻 {preset.params.vlm_min_score} 分／{preset.params.vlm_mode} ｜ 自動修訂 {preset.params.max_auto_revisions} 次 ｜ 風險 {preset.params.default_risk_appetite}
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              <div className="card stack">
                <h3>5 層可插拔能力裝配矩陣</h3>
                {(["core", "context", "gates", "tools", "resilience"] as const).map((layer) => (
                  <div className="stack-sm" key={layer}>
                    <div className="block-tag">{HARNESS_LAYER_LABELS[layer] ?? layer}</div>
                    {harnessSnapshot.catalog
                      .filter((cap) => cap.layer === layer)
                      .map((cap) => {
                        const enabled = harnessCapabilities[cap.id] !== false;
                        return (
                          <div className="check-row" key={cap.id}>
                            <div>
                              <div className="row">
                                <strong>{cap.name}</strong>
                                <span className="tiny inline-code">{cap.id}</span>
                                {cap.immutable && <span className="pill">🔒 不可關閉</span>}
                              </div>
                              <div className="tiny">{cap.description}</div>
                              <div className="tiny">
                                成本影響：{cap.cost_hint}
                                {cap.depends_on.length > 0 ? ` ｜ 相依：${cap.depends_on.join(" / ")}` : ""}
                              </div>
                            </div>
                            <button
                              type="button"
                              className={`btn btn-sm ${enabled ? "btn-green" : ""}`}
                              disabled={cap.immutable || harnessBusy}
                              onClick={() => toggleHarnessCapability(cap)}
                            >
                              {cap.immutable ? "已鎖定" : enabled ? "已開啟" : "已關閉"}
                            </button>
                          </div>
                        );
                      })}
                  </div>
                ))}
              </div>

              <div className="card stack">
                <h3>進階參數</h3>
                <div className="grid-2">
                  <div className="field">
                    <label>VLM 最低合格分數（0–100）</label>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={harnessParams.vlm_min_score}
                      onChange={(e) => updateHarnessParam("vlm_min_score", Number(e.target.value))}
                    />
                  </div>
                  <div className="field">
                    <label>VLM 模式</label>
                    <select
                      value={harnessParams.vlm_mode}
                      onChange={(e) => updateHarnessParam("vlm_mode", e.target.value)}
                    >
                      <option value="blocking">blocking（阻擋型）</option>
                      <option value="warn_only">warn_only（僅警示）</option>
                    </select>
                  </div>
                  <div className="field">
                    <label>自動退回上限（max_auto_revisions）</label>
                    <input
                      type="number"
                      min={0}
                      value={harnessParams.max_auto_revisions}
                      onChange={(e) => updateHarnessParam("max_auto_revisions", Number(e.target.value))}
                    />
                  </div>
                  <div className="field">
                    <label>預設風險胃納</label>
                    <select
                      value={harnessParams.default_risk_appetite}
                      onChange={(e) => updateHarnessParam("default_risk_appetite", e.target.value)}
                    >
                      <option value="safe">safe（保守）</option>
                      <option value="bold">bold（進取）</option>
                      <option value="wild">wild（破格）</option>
                    </select>
                  </div>
                  <div className="field">
                    <label>單步回合上限覆寫（留空使用預設）</label>
                    <input
                      type="number"
                      min={1}
                      placeholder="例如 8"
                      value={harnessParams.max_turns_override ?? ""}
                      onChange={(e) =>
                        updateHarnessParam(
                          "max_turns_override",
                          e.target.value === "" ? null : Number(e.target.value),
                        )
                      }
                    />
                  </div>
                  <div className="field">
                    <label>單步費用上限覆寫 USD（留空使用預設）</label>
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      placeholder="例如 0.5"
                      value={harnessParams.max_cost_usd_override ?? ""}
                      onChange={(e) =>
                        updateHarnessParam(
                          "max_cost_usd_override",
                          e.target.value === "" ? null : Number(e.target.value),
                        )
                      }
                    />
                  </div>
                </div>
              </div>

              <div className="row">
                <button
                  type="button"
                  className="btn btn-green"
                  onClick={() => void saveHarness()}
                  disabled={harnessBusy}
                >
                  {harnessBusy ? "儲存中…" : "儲存裝配"}
                </button>
                <button
                  type="button"
                  className="btn btn-amber"
                  onClick={() => void resetHarness()}
                  disabled={harnessBusy}
                >
                  恢復上層預設
                </button>
                <span className="tiny">
                  目前草稿：範本 {harnessPresetId} ｜ 已啟用能力{" "}
                  {Object.values(harnessCapabilities).filter(Boolean).length} / {harnessSnapshot.catalog.length}
                </span>
              </div>
            </>
          )}
        </div>
      )}

      {tab === "isolation" && (
        <div className="stack">
          {tenants.map((tenant) => (
            <div className="card stack" key={tenant.tenant_id}>
              <div className="between">
                <h2>{tenant.name || tenant.tenant_id}</h2>
                <span className={`pill ${tenant.loops_enabled ? "pill-green" : ""}`}>
                  {tenant.loops_enabled ? "例行排程啟用" : "例行排程停用"}
                </span>
              </div>
              <div className="grid-3">
                <div className="ammo-box">
                  <strong>客戶獨立憑證</strong>
                  {tenant.credential_namespace || "—"}
                </div>
                <div className="ammo-box">
                  <strong>合規等級</strong>
                  {tenant.compliance_level || "standard"}
                </div>
                <div className="ammo-box">
                  <strong>預算熔斷</strong>
                  {tenant.default_budget
                    ? `max_turns ${String(tenant.default_budget.max_turns ?? "—")} ｜ max_cost ${String(tenant.default_budget.max_cost_usd ?? "—")} USD`
                    : "使用系統預設"}
                </div>
              </div>
              <div className="tiny">
                客戶品牌：{(tenant.brands ?? []).map((b) => b.brand_id).join("、") || "—"}
              </div>
            </div>
          ))}
          {tenants.length === 0 && <div className="card sub">尚未載入客戶設定。</div>}
        </div>
      )}

      {tab === "ledger" && (
        <div className="stack">
          <div className="grid-4">
            <div className="kpi">
              <span className="kpi-label">總花費</span>
              <span className="kpi-val">{formatUsd(totalUsage.cost)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Input tokens</span>
              <span className="kpi-val">{formatNumber(totalUsage.input)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Output tokens</span>
              <span className="kpi-val">{formatNumber(totalUsage.output)}</span>
            </div>
            <div className="kpi">
              <span className="kpi-label">Media units</span>
              <span className="kpi-val">{formatNumber(totalUsage.media)}</span>
            </div>
          </div>
          {tenants.map((tenant) => {
            const usage = tenant.usage;
            const byRole = usage?.by_role ?? {};
            const roleEntries = Object.entries(byRole);
            return (
              <div className="card stack" key={tenant.tenant_id}>
                <div className="between">
                  <h2>{tenant.name || tenant.tenant_id}・費用帳本</h2>
                  <span className="pill">{formatUsd(usage?.estimated_usd ?? 0)}</span>
                </div>
                {roleEntries.length === 0 ? (
                  <div className="sub">尚無 usage_ledger 明細。</div>
                ) : (
                  <table className="hist-table">
                    <thead>
                      <tr>
                        <th>角色</th>
                        <th>Calls</th>
                        <th>Input</th>
                        <th>Output</th>
                        <th>Media</th>
                        <th>估算花費</th>
                      </tr>
                    </thead>
                    <tbody>
                      {roleEntries.map(([roleId, data]) => (
                        <tr key={roleId}>
                          <td><strong>{roleId}</strong></td>
                          <td>{formatNumber(data.calls ?? 0)}</td>
                          <td>{formatNumber(data.input_tokens ?? 0)}</td>
                          <td>{formatNumber(data.output_tokens ?? 0)}</td>
                          <td>{formatNumber(data.media_units ?? 0)}</td>
                          <td>{formatUsd(data.estimated_usd ?? 0)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
