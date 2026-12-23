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
import { api } from "./api";
import { matchCampaignRoute, usePathname } from "./router";

interface WorkspaceContextValue {
  tenants: TenantSummary[];
  campaigns: CampaignSummary[];
  roles: RoleSummary[];
  skills: SkillSummary[];
  brandDetail: BrandDetail | null;
  selectedTenantId: string;
  selectedBrandId: string;
  selectedCampaignId: string;
  selectedCampaign: CampaignSummary | null;
  selectedRoleRef: string | null;
  selectedRole: RoleSummary | null;
  selectedStageId: string;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  dataVersion: number;
  loading: boolean;
  campaignsLoading: boolean;
  error: string | null;
  setLeftCollapsed: (value: boolean) => void;
  setRightCollapsed: (value: boolean) => void;
  setSelectedTenantId: (id: string) => void;
  setSelectedBrandId: (id: string) => void;
  setSelectedCampaignId: (id: string) => void;
  setSelectedRoleRef: (ref: string | null) => void;
  setSelectedStageId: (id: string) => void;
  refreshAll: () => Promise<void>;
  refreshCampaigns: () => Promise<void>;
  refreshRoles: () => Promise<void>;
  refreshBrand: () => Promise<void>;
  refreshSkills: () => Promise<void>;
  bumpDataVersion: () => void;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [tenants, setTenants] = useState<TenantSummary[]>([]);
  const [campaigns, setCampaigns] = useState<CampaignSummary[]>([]);
  const [roles, setRoles] = useState<RoleSummary[]>([]);
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [brandDetail, setBrandDetail] = useState<BrandDetail | null>(null);
  const [selectedTenantId, setSelectedTenantIdState] = useState("");
  const [selectedBrandId, setSelectedBrandIdState] = useState("");
  const [selectedCampaignId, setSelectedCampaignIdState] = useState("");
  const [selectedRoleRef, setSelectedRoleRefState] = useState<string | null>(null);
  const [selectedStageId, setSelectedStageId] = useState("S3_COPY");
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [dataVersion, setDataVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const [campaignsLoading, setCampaignsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const setSelectedTenantId = useCallback((id: string) => {
    setSelectedTenantIdState((prev) => (prev === id ? prev : id));
    setSelectedBrandIdState("");
    setSelectedCampaignIdState("");
    setSelectedRoleRefState(null);
  }, []);
  const setSelectedBrandId = useCallback((id: string) => {
    setSelectedBrandIdState(id);
    setSelectedCampaignIdState("");
  }, []);
  const setSelectedCampaignId = useCallback((id: string) => {
    setSelectedCampaignIdState(id);
  }, []);
  const setSelectedRoleRef = useCallback((ref: string | null) => {
    setSelectedRoleRefState(ref);
  }, []);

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

  // Direct URL /campaigns/:tenant/:brand/:campId sync
  useEffect(() => {
    const match = matchCampaignRoute(pathname);
    if (!match) return;
    setSelectedTenantIdState(match.tenant);
    setSelectedBrandIdState(match.brand);
    setSelectedCampaignIdState(match.campId);
  }, [pathname]);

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
    if (!selectedTenantId || !selectedBrandId) {
      setCampaigns([]);
      setCampaignsLoading(false);
      return;
    }
    setCampaignsLoading(true);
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
      setCampaignsLoading(false);
    }
  }, [selectedTenantId, selectedBrandId]);

  useEffect(() => {
    void loadCampaigns();
  }, [loadCampaigns, dataVersion]);

  const loadRoles = useCallback(async () => {
    if (!selectedTenantId) {
      setRoles([]);
      return;
    }
    try {
      const list = await api.getRoles(selectedTenantId);
      setRoles(list);
      setSelectedRoleRefState((prev) =>
        prev && list.some((r) => r.ref === prev) ? prev : prev === null ? null : null,
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [selectedTenantId]);

  useEffect(() => {
    void loadRoles();
  }, [loadRoles, dataVersion]);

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

  const value = useMemo<WorkspaceContextValue>(() => {
    const selectedCampaign =
      campaigns.find((c) => c.campaign_id === selectedCampaignId) ?? null;
    const selectedRole = roles.find((r) => r.ref === selectedRoleRef) ?? null;
    return {
      tenants,
      campaigns,
      roles,
      skills,
      brandDetail,
      selectedTenantId,
      selectedBrandId,
      selectedCampaignId,
      selectedCampaign,
      selectedRoleRef,
      selectedRole,
      selectedStageId,
      leftCollapsed,
      rightCollapsed,
      dataVersion,
      loading,
      campaignsLoading,
      error,
      setLeftCollapsed,
      setRightCollapsed,
      setSelectedTenantId,
      setSelectedBrandId,
      setSelectedCampaignId,
      setSelectedRoleRef,
      setSelectedStageId,
      refreshAll,
      refreshCampaigns: loadCampaigns,
      refreshRoles: loadRoles,
      refreshBrand: loadBrand,
      refreshSkills: loadSkills,
      bumpDataVersion,
    };
  }, [
    tenants,
    campaigns,
    roles,
    skills,
    brandDetail,
    selectedTenantId,
    selectedBrandId,
    selectedCampaignId,
    selectedRoleRef,
    selectedStageId,
    leftCollapsed,
    rightCollapsed,
    dataVersion,
    loading,
    campaignsLoading,
    error,
    loadCampaigns,
    loadRoles,
    loadBrand,
    loadSkills,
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
