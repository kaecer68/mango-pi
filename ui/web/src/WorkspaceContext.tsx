import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type {
  BrandDetail,
  CampaignSummary,
  RoleSummary,
  SkillSummary,
  TenantSummary,
} from "../../../shared/types";
import type { BotSnapshotView } from "../../../shared/bot-types";
import { api } from "./api";
import { botUiFlagPreferenceFromSearch, resolveBotUiEnabled } from "./botUi";
import { matchCampaignRoute, usePathname } from "./router";
import { resolvePageKeyFromPathname } from "../../../shared/harness-scope";
import { roleStageId } from "./roleMeta";
import type { HarnessScopeIntent } from "./harnessRail";

interface WorkspaceContextValue {
  tenants: TenantSummary[];
  campaigns: CampaignSummary[];
  roles: RoleSummary[];
  skills: SkillSummary[];
  /** Phase 4 UI flag（?botUi=1 或 localStorage mango.botUi=1；預設 false＝legacy v2 畫面）。 */
  botUiEnabled: boolean;
  bots: BotSnapshotView[];
  botsLoading: boolean;
  botsError: string | null;
  selectedBotId: string | null;
  brandDetail: BrandDetail | null;
  selectedTenantId: string;
  selectedBrandId: string;
  selectedCampaignId: string;
  selectedCampaign: CampaignSummary | null;
  selectedWorkflowId: string;
  selectedAssetId: string | null;
  selectedAssetTarget: { brandId: string; campaignId: string } | null;
  selectedRoleRef: string | null;
  selectedRole: RoleSummary | null;
  selectedStageId: string;
  /** 頁面以原子方式設定的 Harness scope intent（已對齊目前 pageKey）。 */
  scopeIntent: HarnessScopeIntent;
  /** 設定目前頁面 roleIntent（不動 resolved 角色）。 */
  setHarnessRoleIntent: (ref: string | null) => void;
  /** 設定目前頁面 canonical stage intent（清 role override）。 */
  setHarnessStageIntent: (stageId: string) => void;
  /** 設定 Workflow 頁 workflowId + stage intent。 */
  setHarnessWorkflowIntent: (workflowId: string | null, stageId: string | null) => void;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  harnessDrawerOpen: boolean;
  setHarnessDrawerOpen: (open: boolean) => void;
  isNarrowViewport: boolean;
  dataVersion: number;
  loading: boolean;
  campaignsLoading: boolean;
  rolesLoading: boolean;
  error: string | null;
  setLeftCollapsed: (value: boolean) => void;
  setRightCollapsed: (value: boolean) => void;
  setSelectedTenantId: (id: string) => void;
  setSelectedBrandId: (id: string) => void;
  setSelectedCampaignId: (id: string) => void;
  /** 以行銷目標（tenant + brand）為單位切換，清除不屬於新目標的專案與角色。 */
  setSelectedTarget: (tenantId: string, brandId: string) => void;
  setSelectedWorkflowId: (id: string) => void;
  setSelectedAssetId: (id: string | null) => void;
  setSelectedAssetTarget: (target: { brandId: string; campaignId: string } | null) => void;
  setSelectedRoleRef: (ref: string | null) => void;
  setSelectedBotId: (id: string | null) => void;
  setSelectedStageId: (id: string) => void;
  refreshAll: () => Promise<void>;
  refreshCampaigns: () => Promise<void>;
  refreshRoles: () => Promise<void>;
  refreshBots: () => Promise<void>;
  refreshBrand: () => Promise<void>;
  refreshSkills: () => Promise<void>;
  bumpDataVersion: () => void;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

function readInitialBotUiEnabled(): boolean {
  if (typeof window === "undefined") return false;
  let stored: string | null = null;
  try {
    stored = window.localStorage.getItem("mango.botUi");
  } catch {
    stored = null;
  }
  const enabled = resolveBotUiEnabled(window.location.search, stored);
  const preference = botUiFlagPreferenceFromSearch(window.location.search);
  if (preference) {
    try {
      if (preference === "1") window.localStorage.setItem("mango.botUi", "1");
      else window.localStorage.removeItem("mango.botUi");
    } catch {
      // storage 不可用時仍以本次 query 為準。
    }
  }
  return enabled;
}

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [tenants, setTenants] = useState<TenantSummary[]>([]);
  const [campaigns, setCampaigns] = useState<CampaignSummary[]>([]);
  const [roles, setRoles] = useState<RoleSummary[]>([]);
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [botUiEnabled] = useState(readInitialBotUiEnabled);
  const [bots, setBots] = useState<BotSnapshotView[]>([]);
  const [botsLoading, setBotsLoadingState] = useState(false);
  const [botsError, setBotsError] = useState<string | null>(null);
  const [selectedBotId, setSelectedBotIdState] = useState<string | null>("workspace-assistant");
  const [brandDetail, setBrandDetail] = useState<BrandDetail | null>(null);
  const [selectedTenantId, setSelectedTenantIdState] = useState("");
  const [selectedBrandId, setSelectedBrandIdState] = useState("");
  const [selectedCampaignId, setSelectedCampaignIdState] = useState("");
  const [selectedWorkflowId, setSelectedWorkflowIdState] = useState("");
  const [selectedAssetId, setSelectedAssetIdState] = useState<string | null>(null);
  const [selectedAssetTarget, setSelectedAssetTargetState] = useState<{
    brandId: string;
    campaignId: string;
  } | null>(null);
  const [selectedRoleRef, setSelectedRoleRefState] = useState<string | null>(null);
  const [selectedStageId, setSelectedStageIdState] = useState("S3_COPY");
  const [harnessIntent, setHarnessIntent] = useState<HarnessScopeIntent>({
    pageKey: null,
    roleIntent: null,
    stageId: null,
    workflowId: null,
  });
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [harnessDrawerOpen, setHarnessDrawerOpen] = useState(false);
  const [isNarrowViewport, setIsNarrowViewport] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 1024px)").matches,
  );
  const [dataVersion, setDataVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const [campaignsLoadingState, setCampaignsLoadingState] = useState(true);
  const [campaignsLoadedKey, setCampaignsLoadedKey] = useState<string | null>(null);
  const [rolesLoadingState, setRolesLoadingState] = useState(true);
  const [rolesForTenant, setRolesForTenant] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pageKey = resolvePageKeyFromPathname(pathname);

  // 換頁即清掉上一頁的 scope intent（render 期間同步校正，避免子頁 effect 後被蓋掉）。
  const [intentPathname, setIntentPathname] = useState(pathname);
  if (intentPathname !== pathname) {
    setIntentPathname(pathname);
    setHarnessIntent({ pageKey: null, roleIntent: null, stageId: null, workflowId: null });
  }

  const selectedAssetIdSetter = useCallback((id: string | null) => {
    setSelectedAssetIdState(id);
    if (!id) setSelectedAssetTargetState(null);
  }, []);
  const selectedAssetTargetSetter = useCallback(
    (target: { brandId: string; campaignId: string } | null) => {
      setSelectedAssetTargetState(target);
    },
    [],
  );

  useEffect(() => {
    if (pageKey !== "assets") {
      setSelectedAssetIdState(null);
      setSelectedAssetTargetState(null);
    }
  }, [pageKey]);

  // Direct URL /campaigns/:tenant/:brand/:campId：render 期同步，避免換路由第一幀用舊 campaign 送 context。
  const [routeSyncedPathname, setRouteSyncedPathname] = useState<string | null>(null);
  const campaignRoute = matchCampaignRoute(pathname);
  if (routeSyncedPathname !== pathname) {
    setRouteSyncedPathname(pathname);
    if (campaignRoute) {
      setSelectedTenantIdState(campaignRoute.tenant);
      setSelectedBrandIdState(campaignRoute.brand);
      setSelectedCampaignIdState(campaignRoute.campId);
    }
  }

  useEffect(() => {
    if (typeof window === "undefined") return;
    const media = window.matchMedia("(max-width: 1024px)");
    const onChange = () => setIsNarrowViewport(media.matches);
    onChange();
    media.addEventListener?.("change", onChange);
    return () => media.removeEventListener?.("change", onChange);
  }, []);

  const setSelectedTenantId = useCallback((id: string) => {
    setSelectedTenantIdState((prev) => (prev === id ? prev : id));
    setSelectedBrandIdState("");
    setSelectedCampaignIdState("");
    setSelectedAssetIdState(null);
    setSelectedAssetTargetState(null);
    setSelectedRoleRefState(null);
    setSelectedBotIdState("workspace-assistant");
    setHarnessIntent((prev) => ({ ...prev, roleIntent: null }));
  }, []);
  const setSelectedBrandId = useCallback((id: string) => {
    setSelectedBrandIdState(id);
    setSelectedCampaignIdState("");
  }, []);
  const setSelectedCampaignId = useCallback((id: string) => {
    setSelectedCampaignIdState(id);
  }, []);
  const setSelectedTarget = useCallback(
    (tenantId: string, brandId: string) => {
      const sameTarget = tenantId === selectedTenantId && brandId === selectedBrandId;
      setSelectedTenantIdState(tenantId);
      setSelectedBrandIdState(brandId);
      if (!sameTarget) {
        setSelectedCampaignIdState("");
        setSelectedRoleRefState(null);
        setSelectedBotIdState("workspace-assistant");
        setHarnessIntent((prev) => ({ ...prev, roleIntent: null }));
      }
    },
    [selectedTenantId, selectedBrandId],
  );
  const setSelectedWorkflowId = useCallback((id: string) => {
    setSelectedWorkflowIdState(id);
  }, []);

  const setHarnessRoleIntent = useCallback(
    (ref: string | null) => {
      if (!pageKey) return;
      if (pageKey === "verify" || pageKey === "campaign") {
        setHarnessIntent({
          pageKey,
          roleIntent: ref,
          stageId: selectedStageId,
          workflowId: null,
        });
        return;
      }
      if (pageKey === "team" || pageKey === "target" || pageKey === "home" || pageKey === "assets") {
        setHarnessIntent({ pageKey, roleIntent: ref, stageId: null, workflowId: null });
      }
    },
    [pageKey, selectedStageId],
  );

  const setHarnessStageIntent = useCallback(
    (stageId: string) => {
      if (!pageKey) return;
      if (pageKey === "verify" || pageKey === "campaign") {
        setHarnessIntent({ pageKey, roleIntent: null, stageId, workflowId: null });
      } else if (pageKey === "workflow") {
        setHarnessIntent((prev) => ({
          pageKey,
          roleIntent: null,
          stageId,
          workflowId: prev.pageKey === pageKey ? prev.workflowId : null,
        }));
      }
    },
    [pageKey],
  );

  const setHarnessWorkflowIntent = useCallback(
    (workflowId: string | null, stageId: string | null) => {
      if (pageKey !== "workflow") return;
      setHarnessIntent({ pageKey, roleIntent: null, stageId, workflowId });
    },
    [pageKey],
  );

  const setSelectedRoleRef = useCallback(
    (ref: string | null) => {
      setSelectedRoleRefState(ref);
      setSelectedBotIdState((prev) => {
        if (ref) return `role:${ref}`;
        if (prev && prev.startsWith("role:")) return "workspace-assistant";
        return prev;
      });
      if (!pageKey) return;
      if (pageKey === "verify" || pageKey === "campaign") {
        if (!ref) {
          setHarnessIntent((prev) => ({
            pageKey,
            roleIntent: null,
            stageId: prev.pageKey === pageKey ? prev.stageId : selectedStageId,
            workflowId: null,
          }));
          return;
        }
        const role = roles.find((r) => (r.ref ?? r.id) === ref) ?? null;
        const mappedStage = roleStageId(role);
        const nextStage = mappedStage ?? selectedStageId;
        // 點角色同時設定合法 stage + role（原子），不再靠 effect 猜關卡。
        if (mappedStage) setSelectedStageIdState(mappedStage);
        setHarnessIntent({
          pageKey,
          roleIntent: ref,
          stageId: nextStage,
          workflowId: null,
        });
        return;
      }
      if (pageKey === "team" || pageKey === "target" || pageKey === "home") {
        setHarnessIntent({ pageKey, roleIntent: ref, stageId: null, workflowId: null });
      }
      // workflow / assets / setup：角色只影響 UI 高亮，不送 roleIntent。
    },
    [pageKey, roles, selectedStageId],
  );

  const setSelectedBotId = useCallback((id: string | null) => {
    setSelectedBotIdState(id);
  }, []);

  const setSelectedStageId = useCallback(
    (id: string) => {
      setSelectedStageIdState(id);
      if (pageKey === "verify" || pageKey === "campaign") {
        // 點 stage 清 role override，回到 maker。
        setHarnessIntent({ pageKey, roleIntent: null, stageId: id, workflowId: null });
      } else if (pageKey === "workflow") {
        setHarnessIntent((prev) => ({
          pageKey,
          roleIntent: null,
          stageId: id,
          workflowId: prev.pageKey === pageKey ? prev.workflowId : null,
        }));
      }
    },
    [pageKey],
  );

  const bumpDataVersion = useCallback(() => setDataVersion((v) => v + 1), []);

  const loadTenants = useCallback(async () => {
    try {
      const list = await api.getTenants();
      setTenants(list);
      setSelectedTenantIdState((prev) => {
        if (prev && list.some((t) => t.tenant_id === prev)) return prev;
        return list[0]?.tenant_id ?? "";
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTenants();
  }, [loadTenants, dataVersion]);

  const currentTenant = useMemo(
    () => tenants.find((t) => t.tenant_id === selectedTenantId) ?? null,
    [tenants, selectedTenantId],
  );

  useEffect(() => {
    if (!currentTenant) {
      if (!selectedBrandId) setBrandDetail(null);
      return;
    }
    const brands = currentTenant.brands ?? [];
    if (!selectedBrandId || !brands.some((b) => b.brand_id === selectedBrandId)) {
      setSelectedBrandIdState(brands[0]?.brand_id ?? "");
      setSelectedCampaignIdState("");
    }
  }, [currentTenant, selectedBrandId]);

  const loadCampaigns = useCallback(async () => {
    const key = `${selectedTenantId}::${selectedBrandId}`;
    if (!selectedTenantId || !selectedBrandId) {
      setCampaigns([]);
      setCampaignsLoadedKey(key);
      setCampaignsLoadingState(false);
      return;
    }
    setCampaignsLoadingState(true);
    try {
      const list = await api.listCampaigns({
        tenant: selectedTenantId,
        brand: selectedBrandId,
      });
      setCampaigns(list);
      setSelectedCampaignIdState((prev) => {
        if (prev) return prev;
        return list[0]?.campaign_id ?? "";
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setCampaignsLoadedKey(key);
      setCampaignsLoadingState(false);
    }
  }, [selectedTenantId, selectedBrandId]);

  useEffect(() => {
    void loadCampaigns();
  }, [loadCampaigns, dataVersion]);

  const loadRoles = useCallback(async () => {
    if (!selectedTenantId) {
      setRoles([]);
      setRolesForTenant("");
      setRolesLoadingState(false);
      return;
    }
    setRolesLoadingState(true);
    try {
      const list = await api.getRoles(selectedTenantId);
      setRoles(list);
      setRolesForTenant(selectedTenantId);
      setSelectedRoleRefState((prev) =>
        prev && list.some((r) => r.ref === prev) ? prev : null,
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRolesForTenant(selectedTenantId);
      setRolesLoadingState(false);
    }
  }, [selectedTenantId]);

  useEffect(() => {
    void loadRoles();
  }, [loadRoles, dataVersion]);

  const loadBots = useCallback(async () => {
    if (!botUiEnabled || !selectedTenantId) {
      setBots([]);
      setBotsLoadingState(false);
      setBotsError(null);
      return;
    }
    setBotsLoadingState(true);
    setBotsError(null);
    try {
      const list = await api.getBots(selectedTenantId);
      setBots(list);
      setSelectedBotIdState((prev) => {
        if (prev && list.some((bot) => bot.id === prev)) return prev;
        if (list.some((bot) => bot.id === "workspace-assistant")) return "workspace-assistant";
        return list[0]?.id ?? prev;
      });
    } catch (caught) {
      setBotsError(caught instanceof Error ? caught.message : String(caught));
      setBots([]);
    } finally {
      setBotsLoadingState(false);
    }
  }, [botUiEnabled, selectedTenantId]);

  useEffect(() => {
    if (botUiEnabled) void loadBots();
  }, [botUiEnabled, loadBots, dataVersion]);

  const loadSkills = useCallback(async () => {
    try {
      const list = await api.getSkills(selectedTenantId || undefined);
      setSkills(list);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [selectedTenantId]);

  useEffect(() => {
    void loadSkills();
  }, [loadSkills, dataVersion]);

  const loadBrand = useCallback(async () => {
    if (!selectedTenantId || !selectedBrandId) {
      setBrandDetail(null);
      return;
    }
    try {
      const detail = await api.getBrand(selectedTenantId, selectedBrandId);
      setBrandDetail(detail);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [selectedTenantId, selectedBrandId]);

  useEffect(() => {
    void loadBrand();
  }, [loadBrand, dataVersion]);

  const refreshAll = useCallback(async () => {
    setDataVersion((v) => v + 1);
  }, []);

  const campaignsLoading =
    campaignsLoadingState ||
    campaignsLoadedKey !== `${selectedTenantId}::${selectedBrandId}`;
  const rolesLoading = rolesLoadingState || rolesForTenant !== selectedTenantId;

  const scopeIntent = useMemo<HarnessScopeIntent>(() => {
    // team/target/home 的 scope intent 必須與頁面目前選取一致，避免換租戶/角色清單更新時殘留舊角色。
    if (pageKey === "team" || pageKey === "target" || pageKey === "home") {
      return { pageKey, roleIntent: selectedRoleRef, stageId: null, workflowId: null };
    }
    if (harnessIntent.pageKey === pageKey) return harnessIntent;
    // 第一幀 fallback：只用頁面目前顯示的 stage，不猜 role。
    if (pageKey === "verify" || pageKey === "campaign") {
      return { pageKey, roleIntent: null, stageId: selectedStageId, workflowId: null };
    }
    return { pageKey, roleIntent: null, stageId: null, workflowId: null };
  }, [harnessIntent, pageKey, selectedRoleRef, selectedStageId]);

  const value = useMemo<WorkspaceContextValue>(() => {
    const selectedCampaign =
      campaigns.find((c) => c.campaign_id === selectedCampaignId) ?? null;
    const selectedRole = roles.find((r) => r.ref === selectedRoleRef) ?? null;
    return {
      tenants,
      campaigns,
      roles,
      skills,
      botUiEnabled,
      bots,
      botsLoading,
      botsError,
      selectedBotId,
      brandDetail,
      selectedTenantId,
      selectedBrandId,
      selectedCampaignId,
      selectedCampaign,
      selectedWorkflowId,
      selectedAssetId,
      selectedAssetTarget,
      setSelectedAssetId: selectedAssetIdSetter,
      setSelectedAssetTarget: selectedAssetTargetSetter,
      selectedRoleRef,
      selectedRole,
      selectedStageId,
      scopeIntent,
      setHarnessRoleIntent,
      setHarnessStageIntent,
      setHarnessWorkflowIntent,
      leftCollapsed,
      rightCollapsed,
      harnessDrawerOpen,
      setHarnessDrawerOpen,
      isNarrowViewport,
      dataVersion,
      loading,
      campaignsLoading,
      rolesLoading,
      error,
      setLeftCollapsed,
      setRightCollapsed,
      setSelectedTenantId,
      setSelectedBrandId,
      setSelectedCampaignId,
      setSelectedTarget,
      setSelectedWorkflowId,
      setSelectedRoleRef,
      setSelectedBotId,
      setSelectedStageId,
      refreshAll,
      refreshCampaigns: loadCampaigns,
      refreshRoles: loadRoles,
      refreshBots: loadBots,
      refreshBrand: loadBrand,
      refreshSkills: loadSkills,
      bumpDataVersion,
    };
  }, [
    tenants,
    campaigns,
    roles,
    skills,
    botUiEnabled,
    bots,
    botsLoading,
    botsError,
    selectedBotId,
    brandDetail,
    selectedTenantId,
    selectedBrandId,
    selectedCampaignId,
    selectedWorkflowId,
    selectedAssetId,
    selectedAssetTarget,
    selectedAssetIdSetter,
    selectedAssetTargetSetter,
    selectedRoleRef,
    selectedStageId,
    scopeIntent,
    setHarnessRoleIntent,
    setHarnessStageIntent,
    setHarnessWorkflowIntent,
    leftCollapsed,
    rightCollapsed,
    harnessDrawerOpen,
    isNarrowViewport,
    dataVersion,
    loading,
    campaignsLoading,
    rolesLoading,
    error,
    loadCampaigns,
    loadRoles,
    loadBots,
    loadBrand,
    loadSkills,
    setSelectedBotId,
    bumpDataVersion,
  ]);

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error("useWorkspace 必須在 WorkspaceProvider 內使用");
  return ctx;
}

export function roleKindOf(role: RoleSummary | null | undefined): "exec" | "review" {
  if (!role) return "exec";
  if ((role.ref ?? "").startsWith("reviewers/")) return "review";
  if (role.stage && /^CHECKER/i.test(role.stage)) return "review";
  if (role.id && role.id.includes("auditor")) return "review";
  return "exec";
}

export function roleShortName(role: RoleSummary | null | undefined): string {
  if (!role) return "";
  return role.display_name || role.name || role.id || role.ref || "";
}
