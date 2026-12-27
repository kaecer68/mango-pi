import { useEffect, useMemo, useState } from "react";
import type { CampaignConfigBundle, CampaignConfigResponse, ModelBinding, ProductCatalogItem, ProviderCenterSnapshot, RiskAppetite, WorkflowSummary } from "../../../shared/types";
import { ApiError, api } from "./api";
import { useWorkspace } from "./WorkspaceContext";
import { useRouter } from "./router";
import { roleLabel, roleStageId } from "./roleMeta";
import { credentialReadyModelOptions } from "./modelBindingUi";
import { formatDate } from "./stageMeta";
import { IPlus, IRefresh, ISearch, ITarget } from "./icons3";

function friendlyLaunchError(caught: unknown): string {
  if (caught instanceof ApiError) {
    if (caught.code === "PRODUCT_POSITIONING_REQUIRED" || caught.message.includes("產品定位檔")) {
      return "此產品尚未建立基準定位；若要跳過上游階段，請先從頭執行完整流程（從市場盤點起步），或先補齊產品定位資料。";
    }
    if (caught.code === "PRODUCT_NOT_FOUND" || caught.message.includes("找不到產品")) {
      return "找不到對應的產品資料，請重新整理產品清單後再試一次。";
    }
    if (caught.status === 409) return "同名專案或行銷目標已存在，請改用其他名稱。";
    return caught.message.replace(/(?<![\w:/])\/[^\s"'`，。；：,;)]+/g, "（本機路徑已隱藏）");
  }
  return caught instanceof Error ? caught.message : String(caught);
}


function modelKey(binding: { provider: string; model: string } | null | undefined): string {
  return binding ? `${binding.provider}::${binding.model}` : "";
}

function parseModelKey(value: string): ModelBinding | null {
  const split = value.indexOf("::");
  if (split <= 0) return null;
  return { provider: value.slice(0, split), model: value.slice(split + 2) };
}

const RISK_OPTIONS: Array<{ id: RiskAppetite; label: string; note: string }> = [
  { id: "safe", label: "穩健 Safe", note: "語氣克制審慎，避免驚嘆號與高張力焦慮。" },
  { id: "bold", label: "進攻 Bold", note: "允許強場景代入、真實損失代價與銳利對比（預設）。" },
  { id: "wild", label: "破格 Wild", note: "最大化停頓感與情緒爆發力，只守 L1 法定硬死線。" },
];

const SCALE_OPTIONS = [
  { id: "300k", label: "年目標 30 萬（利基深耕・高轉換）", note: "小眾精準即可達標，重視口碑與回購。" },
  { id: "10m", label: "年目標 1,000 萬（區域擴張・多渠道）", note: "需建立穩定獲客漏斗與 3 組以上切角。" },
  { id: "100m", label: "年目標 1 億（大眾破圈・品類擴張）", note: "小眾盤子裝不下，必須擴大市場人群邊界與心智卡位。" },
];

export function TargetPage() {
  const { navigate } = useRouter();
  const {
    selectedRole,
    selectedRoleRef,
    setSelectedRoleRef,
    setHarnessRoleIntent,
    selectedTenantId,
    selectedBrandId,
    tenants,
    brandDetail,
    campaigns,
    selectedCampaignId,
    setSelectedBrandId,
    setSelectedCampaignId,
    selectedCampaign,
    dataVersion,
    refreshAll,
    refreshBrand,
    refreshCampaigns,
    setSelectedStageId,
  } = useWorkspace();
  useEffect(() => {
    setHarnessRoleIntent(selectedRoleRef);
  }, [selectedRoleRef, setHarnessRoleIntent]);

  const [scale, setScale] = useState("300k");
  const [riskAppetite, setRiskAppetite] = useState<RiskAppetite>("bold");
  const [mode, setMode] = useState("url");
  const [baseUrl, setBaseUrl] = useState("");
  const [products, setProducts] = useState<ProductCatalogItem[]>([]);
  const [probeResult, setProbeResult] = useState<Record<string, unknown> | null>(null);
  const [probing, setProbing] = useState(false);
  const [savingSubject, setSavingSubject] = useState(false);
  const [subjectError, setSubjectError] = useState<string | null>(null);
  const [subjectNotice, setSubjectNotice] = useState<string | null>(null);
  const [projectQuery, setProjectQuery] = useState("");
  const [redlineOpen, setRedlineOpen] = useState(false);
  const [redlineWords, setRedlineWords] = useState("");
  const [redlineSoftTerms, setRedlineSoftTerms] = useState("");
  const [redlineChannels, setRedlineChannels] = useState("");
  const [redlineColors, setRedlineColors] = useState("");
  const [redlineTone, setRedlineTone] = useState("");
  const [redlineFontNote, setRedlineFontNote] = useState("");
  const [redlineContacts, setRedlineContacts] = useState("");
  const [redlineSaving, setRedlineSaving] = useState(false);
  const [redlineError, setRedlineError] = useState<string | null>(null);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newNote, setNewNote] = useState("");
  const [newProduct, setNewProduct] = useState("");
  const [newMode, setNewMode] = useState<"pro" | "lite">("pro");
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [newPipelineId, setNewPipelineId] = useState("");
  const [projectError, setProjectError] = useState<string | null>(null);
  const [projectNotice, setProjectNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [brandOpen, setBrandOpen] = useState(false);
  const [newBrandId, setNewBrandId] = useState("");
  const [newBrandName, setNewBrandName] = useState("");
  const [newBrandUrl, setNewBrandUrl] = useState("");
  const [newBrandDescription, setNewBrandDescription] = useState("");
  const [newBrandSource, setNewBrandSource] = useState("");
  const [brandError, setBrandError] = useState<string | null>(null);
  const [creatingBrand, setCreatingBrand] = useState(false);
  const [pendingBrandId, setPendingBrandId] = useState("");
  const [configOpen, setConfigOpen] = useState(false);
  const [configCampaignId, setConfigCampaignId] = useState("");
  const [configData, setConfigData] = useState<CampaignConfigResponse | null>(null);
  const [configLoading, setConfigLoading] = useState(false);
  const [configSaving, setConfigSaving] = useState(false);
  const [configName, setConfigName] = useState("");
  const [configNote, setConfigNote] = useState("");
  const [configUrl, setConfigUrl] = useState("");
  const [configProduct, setConfigProduct] = useState("");
  const [configWorkflow, setConfigWorkflow] = useState("");
  const [configStageModels, setConfigStageModels] = useState<Record<string, string>>({});
  const [configCheckerModels, setConfigCheckerModels] = useState<Record<string, string>>({});
  const [providerSnapshot, setProviderSnapshot] = useState<ProviderCenterSnapshot | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [configNotice, setConfigNotice] = useState<string | null>(null);
  const [configExporting, setConfigExporting] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importName, setImportName] = useState("");
  const [importNote, setImportNote] = useState("");
  const [importProduct, setImportProduct] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    let alive = true;
    void api
      .getWorkflows(selectedTenantId || undefined)
      .then((res) => {
        if (!alive) return;
        const list = res.workflows ?? [];
        setWorkflows(list);
        setNewPipelineId((current) => {
          if (current && list.some((item) => item.id === current)) return current;
          return list.find((item) => item.id === "full-launch")?.id ?? list[0]?.id ?? "";
        });
      })
      .catch(() => {
        if (alive) setWorkflows([]);
      });
    return () => {
      alive = false;
    };
  }, [selectedTenantId, dataVersion]);

  useEffect(() => {
    const chosen = workflows.find((item) => item.id === newPipelineId);
    if (chosen?.mode === "lite" || chosen?.mode === "pro") {
      setNewMode(chosen.mode);
    }
  }, [newPipelineId, workflows]);

  const gateRules = (brandDetail?.gate_rules ?? {}) as Record<string, unknown>;
  const bannedWords = Array.isArray(gateRules.banned_words)
    ? (gateRules.banned_words as unknown[]).filter((x): x is string => typeof x === "string")
    : [];
  const softStyleTerms = Array.isArray(gateRules.soft_style_terms)
    ? (gateRules.soft_style_terms as unknown[]).filter((x): x is string => typeof x === "string")
    : [];
  const blockedChannels = Array.isArray(gateRules.blocked_channels)
    ? (gateRules.blocked_channels as unknown[]).filter((x): x is string => typeof x === "string")
    : [];
  const tokens = (brandDetail?.design_tokens ?? {}) as Record<string, unknown>;
  const tokenColors = Array.isArray(tokens.colors)
    ? (tokens.colors as unknown[]).filter((x): x is string => typeof x === "string")
    : Object.values((tokens.colors as Record<string, unknown> | undefined) ?? {}).filter(
        (x): x is string => typeof x === "string",
      );
  const fontNote = typeof (tokens.font_note ?? gateRules.font_note) === "string" ? String(tokens.font_note ?? gateRules.font_note) : "";

  useEffect(() => {
    if (!brandDetail) return;
    setScale(String(brandDetail.owner_scale_goal ?? "300k"));
    setRiskAppetite(
      brandDetail.risk_appetite === "safe" || brandDetail.risk_appetite === "wild"
        ? brandDetail.risk_appetite
        : "bold",
    );
    setMode(String(brandDetail.mode ?? "url"));
    setBaseUrl(String(brandDetail.base_url ?? ""));
    const rawProducts = brandDetail.products ?? brandDetail.products_catalog ?? [];
    setProducts(Array.isArray(rawProducts) ? rawProducts.map((p) => ({ ...p })) : []);
  }, [brandDetail?.brand_id, brandDetail?.sha256, dataVersion]);

  useEffect(() => {
    if (!pendingBrandId || !selectedTenantId) return;
    const tenant = tenants.find((t) => t.tenant_id === selectedTenantId);
    if (tenant?.brands.some((b) => b.brand_id === pendingBrandId)) {
      setSelectedBrandId(pendingBrandId);
      setSubjectNotice(`已建立並切換至行銷目標：${pendingBrandId}`);
      setPendingBrandId("");
    }
  }, [pendingBrandId, tenants, selectedTenantId, setSelectedBrandId]);

  const createBrand = async () => {
    if (!selectedTenantId || creatingBrand) return;
    setCreatingBrand(true);
    setBrandError(null);
    try {
      const asciiSlug = (value: string) =>
        value
          .trim()
          .normalize("NFKD")
          .replace(/[^\x00-\x7F]/g, "")
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "");
      let autoSlug = asciiSlug(newBrandName);
      if (!autoSlug && newBrandUrl.trim()) {
        try {
          autoSlug = asciiSlug(new URL(newBrandUrl.trim()).hostname.replace(/^www\./i, ""));
        } catch {
          // 無效網址改用時間戳後綴。
        }
      }
      if (!autoSlug) autoSlug = `target-${Date.now().toString(36)}`;
      const res = await api.createBrand(selectedTenantId, {
        brand_id: newBrandId.trim() || autoSlug,
        ...(newBrandName.trim() ? { name: newBrandName.trim(), display_name: newBrandName.trim() } : {}),
        ...(newBrandUrl.trim() ? { base_url: newBrandUrl.trim() } : {}),
        ...(newBrandDescription.trim() ? { description: newBrandDescription.trim() } : {}),
        ...(newBrandSource.trim() ? { plan_source: newBrandSource.trim() } : {}),
      });
      setBrandOpen(false);
      setNewBrandId("");
      setNewBrandName("");
      setNewBrandUrl("");
      setNewBrandDescription("");
      setNewBrandSource("");
      setPendingBrandId(res.brand_id);
      await refreshAll();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setBrandError("此行銷目標代號已存在，請改用其他代號。");
      } else {
        setBrandError(friendlyLaunchError(caught));
      }
    } finally {
      setCreatingBrand(false);
    }
  };

  useEffect(() => {
    if (!projectError && !projectNotice) return;
    const timer = setTimeout(() => {
      setProjectError(null);
      setProjectNotice(null);
    }, 6000);
    return () => clearTimeout(timer);
  }, [projectError, projectNotice]);

  const filteredCampaigns = useMemo(() => {
    const q = projectQuery.trim().toLowerCase();
    if (!q) return campaigns;
    return campaigns.filter((c) =>
      `${c.name ?? ""} ${c.campaign_id} ${c.product_id ?? ""} ${c.status ?? ""}`.toLowerCase().includes(q),
    );
  }, [campaigns, projectQuery]);

  if (selectedRole && (selectedRole.ref ?? selectedRole.id) !== "pm-macro") {
    const stage = roleStageId(selectedRole) ?? "S3_COPY";
    return (
      <div className="stack">
        <div className="page-bar">
          <h1>Target</h1>
        </div>
        <div className="card stack" style={{ maxWidth: 680, margin: "18px auto", padding: 26 }}>
          <div className="row" style={{ gap: 12 }}>
            <span className={`bot-avatar ${(selectedRole.ref ?? "").startsWith("reviewers/") ? "review" : "exec"}`} style={{ width: 44, height: 44 }}>
              <ITarget width={20} height={20} />
            </span>
            <div>
              <h2>{roleLabel(selectedRole)} 不負責建立 Target 標的</h2>
              <div className="sub">
                標的（網址拆產品與開立專案名稱）專責由 <strong>市場總監</strong> 建立與管理。
              </div>
            </div>
          </div>
          <div className="banner banner-exec">
            <span>
              <strong>{roleLabel(selectedRole)}</strong> 在目前專案負責 <strong>{stage}</strong>：
              {selectedRole.description || "依上游契約交付"}
            </span>
          </div>
          <div className="row">
            <button
              type="button"
              className="btn btn-grad"
              onClick={() => {
                setSelectedStageId(stage);
                navigate("/verify");
              }}
            >
              前往 Verify 進入他的工作台 →
            </button>
            <button type="button" className="btn" onClick={() => navigate("/workflow")}>
              前往 Workflow 看負責關卡
            </button>
            <button type="button" className="btn" onClick={() => navigate("/team")}>
              前往 Team 設定身分與技能
            </button>
          </div>
          <div style={{ paddingTop: 6 }}>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSelectedRoleRef("pm-macro")}>
              ← 切回市場總監檢視 Target
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!selectedTenantId || !selectedBrandId) {
    return (
      <div className="stack">
        <div className="page-bar"><h1>行銷目標與專案</h1></div>
        <div className="card empty-card">
          <div>尚未建立行銷目標。</div>
          <button type="button" className="btn btn-grad" onClick={() => navigate("/new")}>＋ 新建行銷目標</button>
        </div>
      </div>
    );
  }

  const saveSubject = async (overrideProducts?: ProductCatalogItem[], overrideRisk?: RiskAppetite) => {
    if (!selectedTenantId || !selectedBrandId || savingSubject) return;
    setSavingSubject(true);
    setSubjectError(null);
    setSubjectNotice(null);
    try {
      const nextProducts = (overrideProducts ?? products).map((p) => ({ ...p }));
      const res = await api.updateBrandSubject(selectedTenantId, selectedBrandId, {
        owner_scale_goal: scale,
        risk_appetite: overrideRisk ?? riskAppetite,
        mode,
        base_url: baseUrl.trim(),
        products: nextProducts,
        ...(brandDetail?.sha256 ? { expected_sha256: brandDetail.sha256 } : {}),
      });
      setSubjectNotice(`已儲存行銷目標（brand sha256 ${res.sha256.slice(0, 10)}…）`);
      await refreshBrand();
      await refreshAll();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setSubjectError("行銷目標設定已被其他操作修改（409 Conflict），請重新載入後再儲存。");
        await refreshBrand();
      } else {
        setSubjectError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setSavingSubject(false);
    }
  };

  const changeRisk = async (next: RiskAppetite) => {
    if (next === riskAppetite) return;
    setRiskAppetite(next);
    await saveSubject(undefined, next);
  };

  const runProbe = async () => {
    if (!baseUrl.trim() || probing) return;
    setProbing(true);
    setSubjectError(null);
    try {
      const res = await api.probeTarget({
        url: baseUrl.trim(),
        maxLinks: 30,
        ...(selectedTenantId ? { tenant_id: selectedTenantId } : {}),
        ...(selectedBrandId ? { brand_id: selectedBrandId } : {}),
      });
      setProbeResult(res as unknown as Record<string, unknown>);
      setSubjectNotice(
        res.ok
          ? `P0 探針完成：${String((res as unknown as { title?: string }).title ?? "已讀取網站")}`
          : `P0 探針失敗：${String((res as unknown as { error?: string }).error ?? "請檢查網址")}`,
      );
    } catch (caught) {
      setSubjectError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setProbing(false);
    }
  };

  const setMainProduct = async (productId: string) => {
    const next = products.map((p) => ({ ...p, selected: p.product_id === productId }));
    setProducts(next);
    await saveSubject(next);
  };

  const updateProductField = (productId: string, key: string, value: unknown) => {
    setProducts((list) => list.map((p) => (p.product_id === productId ? { ...p, [key]: value } : p)));
  };

  const openRedline = () => {
    setRedlineWords(bannedWords.join("，"));
    setRedlineSoftTerms(softStyleTerms.join("，"));
    setRedlineChannels(blockedChannels.join("，"));
    setRedlineColors(tokenColors.join("，"));
    setRedlineTone(typeof gateRules.tone === "string" ? gateRules.tone : "");
    setRedlineFontNote(fontNote);
    setRedlineContacts((brandDetail?.public_contacts ?? []).join("，"));
    setRedlineError(null);
    setRedlineOpen(true);
  };

  const splitList = (value: string) =>
    value
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);

  const saveRedlines = async () => {
    if (!selectedTenantId || !selectedBrandId || redlineSaving) return;
    setRedlineSaving(true);
    setRedlineError(null);
    try {
      await api.updateBrandRedlines(selectedTenantId, selectedBrandId, {
        banned_words: splitList(redlineWords),
        soft_style_terms: splitList(redlineSoftTerms),
        blocked_channels: splitList(redlineChannels),
        colors: splitList(redlineColors),
        ...(redlineTone.trim() ? { tone: redlineTone.trim() } : {}),
        ...(redlineFontNote.trim() ? { font_note: redlineFontNote.trim() } : {}),
        public_contacts: splitList(redlineContacts),
        ...(brandDetail?.sha256 ? { expected_sha256: brandDetail.sha256 } : {}),
      });
      setRedlineOpen(false);
      setSubjectNotice("已更新行銷目標固定規範");
      await refreshBrand();
      await refreshAll();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setRedlineError("行銷目標紅線已被其他操作修改（409 Conflict），請重新載入。");
      } else {
        setRedlineError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setRedlineSaving(false);
    }
  };

  const loadProject = (campaignId: string) => {
    setSelectedCampaignId(campaignId);
    setSelectedStageId("S0_CATALOG");
    navigate("/verify");
  };

  const cloneProject = async (campaignId: string) => {
    if (!selectedTenantId || !selectedBrandId) return;
    setProjectError(null);
    try {
      const source = campaigns.find((c) => c.campaign_id === campaignId);
      const res = await api.cloneCampaign(selectedTenantId, selectedBrandId, campaignId, {
        name: `${source?.name || campaignId}（新檔期）`,
        note: "由 Target 頁複製配置",
      });
      setSelectedCampaignId(res.campaign_id);
      setProjectNotice(`已複製專案配置：${res.name || res.campaign_id}`);
      await refreshCampaigns();
      await refreshAll();
    } catch (caught) {
      setProjectError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const deleteProject = async (campaignId: string) => {
    if (!selectedTenantId || !selectedBrandId) return;
    setProjectError(null);
    try {
      await api.deleteCampaign(selectedTenantId, selectedBrandId, campaignId);
      if (selectedCampaignId === campaignId) setSelectedCampaignId("");
      setProjectNotice(`已刪除專案：${campaignId}`);
      await refreshCampaigns();
      await refreshAll();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setProjectError("此專案仍有執行中的 Run，請先到 Verify 中止後再刪除（409 Conflict）。");
      } else {
        setProjectError(caught instanceof Error ? caught.message : String(caught));
      }
    }
  };

  const createProject = async () => {
    if (!selectedTenantId || !selectedBrandId || creating) return;
    setCreating(true);
    setProjectError(null);
    try {
      const campaignId = `camp-${Date.now().toString(36)}`;
      const res = await api.launchCampaign({
        tenantId: selectedTenantId,
        brandId: selectedBrandId,
        mode: newMode,
        ...(newPipelineId ? { pipelineId: newPipelineId } : {}),
        url: baseUrl.trim(),
        ...(newProduct ? { productId: newProduct } : {}),
        campaignId,
        ...(newName.trim() ? { name: newName.trim() } : {}),
        ...(newNote.trim() ? { note: newNote.trim() } : {}),
      });
      setNewProjectOpen(false);
      setNewName("");
      setNewNote("");
      setSelectedCampaignId(res.campaign_id);
      setProjectNotice(`已建立並啟動專案：${res.name || newName.trim() || newProduct || res.campaign_id}`);
      await refreshCampaigns();
      await refreshAll();
    } catch (caught) {
      setProjectError(friendlyLaunchError(caught));
    } finally {
      setCreating(false);
    }
  };

  const refreshConfig = async (campaignId: string): Promise<void> => {
    if (!selectedTenantId || !selectedBrandId) return;
    setConfigLoading(true);
    setConfigError(null);
    try {
      const res = await api.getCampaignConfig(selectedTenantId, selectedBrandId, campaignId);
      setConfigData(res);
      const summary = campaigns.find((item) => item.campaign_id === campaignId);
      setConfigName(res.name || summary?.name || "");
      setConfigNote(res.project_config.note || res.note || summary?.note || "");
      setConfigUrl(res.effective.url || summary?.url || "");
      setConfigProduct(res.effective.product_id || summary?.product_id || "");
      setConfigWorkflow(res.effective.workflow_id);
      const makerMap: Record<string, string> = {};
      for (const [stageId, binding] of Object.entries(res.effective.stage_models ?? {})) {
        makerMap[stageId] = modelKey(binding);
      }
      const checkerMap: Record<string, string> = {};
      for (const [stageId, binding] of Object.entries(res.effective.checker_stage_models ?? {})) {
        checkerMap[stageId] = modelKey(binding);
      }
      setConfigStageModels(makerMap);
      setConfigCheckerModels(checkerMap);
    } catch (caught) {
      setConfigError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setConfigLoading(false);
    }
  };

  const openCampaignConfig = (campaignId: string): void => {
    setConfigCampaignId(campaignId);
    setConfigData(null);
    setConfigNotice(null);
    setConfigError(null);
    setConfigOpen(true);
    void refreshConfig(campaignId);
    if (!providerSnapshot) {
      void api.getSetupProviders().then(setProviderSnapshot).catch(() => setProviderSnapshot(null));
    }
  };

  const saveCampaignConfig = async (): Promise<void> => {
    if (!selectedTenantId || !selectedBrandId || !configCampaignId || configSaving) return;
    setConfigSaving(true);
    setConfigError(null);
    setConfigNotice(null);
    try {
      const stageModelsPayload: Record<string, ModelBinding | null> = {};
      const checkerModelsPayload: Record<string, ModelBinding | null> = {};
      if (configData) {
        for (const stage of configData.effective.stages) {
          const makerVal = configStageModels[stage.id] || "";
          if (makerVal) {
            const binding = parseModelKey(makerVal);
            if (binding) stageModelsPayload[stage.id] = binding;
          } else if (configData.effective.stage_models?.[stage.id]) {
            stageModelsPayload[stage.id] = null;
          }
          if (stage.checker_role) {
            const checkerVal = configCheckerModels[stage.id] || "";
            if (checkerVal) {
              const binding = parseModelKey(checkerVal);
              if (binding) checkerModelsPayload[stage.id] = binding;
            } else if (configData.effective.checker_stage_models?.[stage.id]) {
              checkerModelsPayload[stage.id] = null;
            }
          }
        }
      }
      const res = await api.updateCampaignConfig(selectedTenantId, selectedBrandId, configCampaignId, {
        name: configName.trim(),
        note: configNote.trim(),
        url: configUrl.trim(),
        product_id: configProduct || null,
        workflow_id: configWorkflow,
        ...(Object.keys(stageModelsPayload).length > 0 ? { stage_models: stageModelsPayload } : {}),
        ...(Object.keys(checkerModelsPayload).length > 0 ? { checker_stage_models: checkerModelsPayload } : {}),
      });
      setConfigData((prev) =>
        prev
          ? {
              ...prev,
              project_config: res.project_config,
              effective: {
                ...prev.effective,
                workflow_id: res.pipeline_id,
                workflow_mode: res.mode,
                url: res.url ?? null,
                product_id: res.product_id ?? null,
              },
            }
          : prev,
      );
      setConfigNotice("已儲存專案配置");
      await refreshConfig(configCampaignId);
      await refreshCampaigns();
      await refreshAll();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setConfigError(caught.message || "此專案目前無法修改工作流。");
      } else {
        setConfigError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setConfigSaving(false);
    }
  };

  const resetProjectOverrides = async (): Promise<void> => {
    if (!selectedTenantId || !selectedBrandId || !configCampaignId || configSaving) return;
    setConfigSaving(true);
    setConfigError(null);
    setConfigNotice(null);
    try {
      await api.updateCampaignConfig(selectedTenantId, selectedBrandId, configCampaignId, {
        reset_overrides: true,
      });
      setConfigNotice("已改回跟隨 Team／平台目前設定");
      await refreshConfig(configCampaignId);
      await refreshCampaigns();
      await refreshAll();
    } catch (caught) {
      setConfigError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setConfigSaving(false);
    }
  };

  const exportProjectConfig = async (): Promise<void> => {
    if (!selectedTenantId || !selectedBrandId || !configCampaignId || configExporting) return;
    setConfigExporting(true);
    setConfigError(null);
    setConfigNotice(null);
    try {
      const res = await api.exportCampaignConfig(selectedTenantId, selectedBrandId, configCampaignId);
      const text = JSON.stringify(res.bundle, null, 2);
      const blob = new Blob([text], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = res.file_name;
      link.click();
      URL.revokeObjectURL(url);
      try {
        await navigator.clipboard.writeText(text);
        setConfigNotice(`已下載 ${res.file_name}，並複製分享 JSON`);
      } catch {
        setConfigNotice(`已下載 ${res.file_name}`);
      }
    } catch (caught) {
      setConfigError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setConfigExporting(false);
    }
  };

  const openImportConfig = (): void => {
    setImportText("");
    setImportName("");
    setImportNote("");
    setImportProduct("");
    setImportError(null);
    setImportNotice(null);
    setImportOpen(true);
  };

  const importProjectConfig = async (): Promise<void> => {
    if (!selectedTenantId || !selectedBrandId || importing) return;
    const name = importName.trim();
    if (!name) {
      setImportError("請填寫新專案名稱。");
      return;
    }
    let bundle: unknown;
    try {
      bundle = JSON.parse(importText);
    } catch {
      setImportError("分享配置不是有效 JSON，請重新貼上或選擇檔案。");
      return;
    }
    setImporting(true);
    setImportError(null);
    setImportNotice(null);
    try {
      const res = await api.importCampaignConfig({
        tenantId: selectedTenantId,
        brandId: selectedBrandId,
        name,
        ...(importNote.trim() ? { note: importNote.trim() } : {}),
        ...(importProduct ? { productId: importProduct } : {}),
        bundle: bundle as CampaignConfigBundle,
      });
      setImportOpen(false);
      setSelectedCampaignId(res.campaign_id);
      setProjectNotice(`已匯入分享配置並建立專案：${res.name || name}`);
      await refreshCampaigns();
      await refreshAll();
    } catch (caught) {
      setImportError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setImporting(false);
    }
  };

  const currentScale = SCALE_OPTIONS.find((s) => s.id === scale) ?? SCALE_OPTIONS[0]!;
  const tenantBrands = tenants.find((t) => t.tenant_id === selectedTenantId)?.brands ?? [];
  const configCampaignSummary = campaigns.find((item) => item.campaign_id === configCampaignId);
  const configHasOverrides = Boolean(configData?.project_config.overrides);
  const configWorkflowLocked = Boolean(
    configCampaignSummary?.stages &&
      Object.values(configCampaignSummary.stages).some((stage) => stage.status !== "pending"),
  );

  return (
    <div className="stack">
      <div className="page-bar">
        <h1>行銷目標與專案</h1>
        <div className="row">
          <span className="tiny">行銷目標</span>
          <select
            aria-label="切換行銷目標"
            value={selectedBrandId}
            onChange={(e) => setSelectedBrandId(e.target.value)}
            style={{ width: "auto", maxWidth: 190 }}
          >
            {tenantBrands.map((b) => (
              <option key={b.brand_id} value={b.brand_id}>
                {b.display_name || b.name || b.brand_id}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => { setBrandError(null); setBrandOpen(true); }}
          >
            <IPlus width={14} height={14} /> 新增行銷目標
          </button>
          <button
            type="button"
            className="btn btn-grad btn-sm"
            onClick={() => {
              setProjectError(null);
              setNewProduct(products[0]?.product_id ?? "");
              setNewNote("");
              setNewProjectOpen(true);
            }}
          >
            <IPlus width={14} height={14} /> 新增專案
          </button>
          <button type="button" className="btn btn-sm" onClick={openImportConfig}>
            匯入分享配置
          </button>
        </div>
      </div>

      <div className="banner banner-red">
        <div className="row">
          <strong>行銷目標固定規範：</strong>
          {bannedWords.length === 0 && <span className="tiny">尚無禁用詞</span>}
          {bannedWords.map((word) => (
            <span className="pill pill-red" key={word}>{word}</span>
          ))}
          {blockedChannels.map((ch) => (
            <span className="pill pill-amber" key={`ch-${ch}`}>禁發 {ch}</span>
          ))}
          {tokenColors.slice(0, 4).map((c) => (
            <span className="swatch" key={c} style={{ background: c }} title={c} />
          ))}
        </div>
        <button type="button" className="btn btn-sm" onClick={openRedline}>
          編輯行銷目標固定規範
        </button>
      </div>

      {subjectError && <div className="banner banner-red"><span>{subjectError}</span></div>}
      {subjectNotice && <div className="banner banner-green"><span>{subjectNotice}</span></div>}

      <div className="card card-hl-exec stack">
        <div className="between">
          <div className="row">
            <span className="pill pill-exec">行銷目標（市場總監建立）</span>
            <h2>{brandDetail?.name || selectedBrandId}</h2>
            {brandDetail?.sha256 && <span className="tiny inline-code">sha {brandDetail.sha256.slice(0, 8)}</span>}
          </div>
          <button type="button" className="btn btn-sm" onClick={() => setMode((m) => (m === "url" ? "product" : "url"))}>
            切換：目前 {mode === "url" ? "網址模式" : "單品模式"}
          </button>
        </div>

        <div className="grid-2">
          <div className="field">
            <label>業主年度目標規模（公司治理輸入・非市場總監決定預算）</label>
            <select value={scale} onChange={(e) => setScale(e.target.value)}>
              {SCALE_OPTIONS.map((option) => (
                <option key={option.id} value={option.id}>{option.label}</option>
              ))}
            </select>
            <span className="tiny">{currentScale.note}</span>
          </div>
          <div className="field">
            <label>P0 網站探針（先拆解產品清單，再選定主打）</label>
            <div className="row" style={{ flexWrap: "nowrap" }}>
              <input
                type="text"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="貼上網站網址"
                aria-label="網站網址"
              />
              <button type="button" className="btn btn-grad btn-sm" style={{ flexShrink: 0, height: 36 }} onClick={() => void runProbe()} disabled={probing}>
                {probing ? "掃描中…" : "掃描拆品"}
              </button>
            </div>
            <span className="tiny">模式：{mode} ｜ 官網：{baseUrl || "尚未設定"}</span>
          </div>
        </div>

        <div className="field">
          <label>行銷目標風險胃納（L2 語氣指引與 L3 軟提醒火力）</label>
          <div className="row">
            {RISK_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                className={`btn btn-sm ${riskAppetite === option.id ? "btn-grad" : ""}`}
                aria-pressed={riskAppetite === option.id}
                onClick={() => void changeRisk(option.id)}
              >
                {option.label}
              </button>
            ))}
          </div>
          <span className="tiny">
            {RISK_OPTIONS.find((option) => option.id === riskAppetite)?.note}
          </span>
        </div>

        {probeResult && (
          <div className="card card-sm stack" style={{ gap: 6 }}>
            <div className="between">
              <strong>P0 探針結果</strong>
              <span className="pill">{String(probeResult.status ?? "—")}</span>
            </div>
            <div className="sub">{String(probeResult.title ?? "未讀取到標題")}</div>
            <div className="tiny">
              連結 {String((probeResult.link_count as number | undefined) ?? 0)} 條 ｜ 標題 {Array.isArray(probeResult.headings) ? (probeResult.headings as string[]).slice(0, 4).join(" / ") : "—"}
            </div>
          </div>
        )}

        <div className="between" style={{ marginTop: 2 }}>
          <span className="block-tag">產品清單與主打產品</span>
          <button type="button" className="btn btn-sm" onClick={() => void saveSubject()} disabled={savingSubject}>
            {savingSubject ? "儲存中…" : "儲存行銷目標"}
          </button>
        </div>
        <div className="grid-3">
          {products.length === 0 && <div className="sub">尚未建立產品目錄，請先設定網站並掃描或新增產品。</div>}
          {products.map((product) => {
            const selected = Boolean(product.selected);
            return (
              <div className={`prod-card ${selected ? "active-prod" : ""}`} key={product.product_id}>
                <div className="between">
                  <input
                    type="text"
                    value={String(product.name ?? product.product_id)}
                    onChange={(e) => updateProductField(product.product_id, "name", e.target.value)}
                    aria-label="產品名稱"
                  />
                </div>
                <input
                  type="text"
                  value={String(product.description ?? "")}
                  onChange={(e) => updateProductField(product.product_id, "description", e.target.value)}
                  placeholder="產品摘要"
                  aria-label="產品摘要"
                />
                <div className="tiny">
                  {product.product_id}
                  {selected && " ｜ 本專案主打"}
                </div>
                <button
                  type="button"
                  className={`btn btn-sm ${selected ? "btn-green" : ""}`}
                  onClick={() => void setMainProduct(product.product_id)}
                >
                  {selected ? "✓ 本專案主打產品" : "設為主打產品"}
                </button>
              </div>
            );
          })}
        </div>
      </div>

      <div className="tree-branch">
        <div className="card stack">
          <div className="between">
            <div className="row">
              <span className="pill pill-green">專案・執行配置與產出（保存後續各角色所有產出）</span>
              <span className="tiny">共 {campaigns.length} 個專案</span>
            </div>
            <div className="field-row" style={{ maxWidth: 240 }}>
              <ISearch width={14} height={14} />
              <input
                type="text"
                placeholder="搜尋專案名稱…"
                value={projectQuery}
                onChange={(e) => setProjectQuery(e.target.value)}
                style={{ padding: "5px 10px", fontSize: 13 }}
              />
            </div>
          </div>
          {projectError && <div className="banner banner-red"><span>{projectError}</span></div>}
          {projectNotice && <div className="banner banner-green"><span>{projectNotice}</span></div>}
          <table className="hist-table">
            <thead>
              <tr>
                <th>專案名稱</th>
                <th>對應主打產品</th>
                <th>狀態</th>
                <th>更新</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {filteredCampaigns.map((campaign) => {
                const isCur = campaign.campaign_id === selectedCampaignId;
                const statusCls =
                  campaign.status === "completed"
                    ? "pill-exec"
                    : campaign.status === "halted"
                      ? "pill-red"
                      : "pill-green";
                return (
                  <tr className={isCur ? "cur-row" : ""} key={campaign.campaign_id}>
                    <td>
                      <strong>{campaign.name || campaign.campaign_id}</strong>
                      <div className="tiny">{campaign.note || campaign.campaign_id}</div>
                    </td>
                    <td className="sub">{campaign.product_id || "—"}</td>
                    <td>
                      <span className={`pill ${statusCls}`}>
                        {campaign.status === "completed" ? "已結案" : campaign.status === "waiting_gate" ? "待審核" : campaign.status === "halted" ? "已停止" : "進行中"}
                      </span>
                    </td>
                    <td className="sub">{formatDate(campaign.updated_at || campaign.created_at)}</td>
                    <td>
                      <div className="row" style={{ gap: 5 }}>
                        {isCur ? (
                          <span className="pill pill-green">目前</span>
                        ) : (
                          <button type="button" className="btn btn-sm" onClick={() => loadProject(campaign.campaign_id)}>
                            載入
                          </button>
                        )}
                        <button type="button" className="btn btn-sm" onClick={() => openCampaignConfig(campaign.campaign_id)}>
                          配置
                        </button>
                        <button type="button" className="btn btn-sm" onClick={() => void cloneProject(campaign.campaign_id)}>
                          複製配置
                        </button>
                        <button type="button" className="btn btn-ghost btn-sm" style={{ color: "var(--red)" }} onClick={() => void deleteProject(campaign.campaign_id)}>
                          刪除
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
              {filteredCampaigns.length === 0 && (
                <tr>
                  <td colSpan={5} className="sub" style={{ textAlign: "center", padding: 18 }}>
                    {projectQuery ? "找不到符合搜尋的專案。" : "尚未建立專案，請點右上角「新增專案」。"}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          <div className="between" style={{ paddingTop: 4 }}>
            <span className="tiny">同一個網址或產品，可依不同季節／活動建立多個專案名稱，產出結果互不覆蓋。</span>
            <button type="button" className="btn btn-grad" onClick={() => navigate("/workflow")}>
              下一步：確認接棒流程 →
            </button>
          </div>
        </div>
      </div>

      {redlineOpen && (
        <div className="backdrop center-modal" onClick={(e) => e.target === e.currentTarget && setRedlineOpen(false)}>
          <div className="modal stack modal-stack">
            <div>
              <h2>編輯行銷目標固定規範</h2>
              <p className="sub">儲存後即時連動 Verify 與 Harness 後置安檢。</p>
            </div>
            <div className="grid-2">
              <div className="field">
                <label>L1 法定／行銷目標硬死線（命中擋稿 BLOCK）</label>
                <textarea rows={3} value={redlineWords} onChange={(e) => setRedlineWords(e.target.value)} />
              </div>
              <div className="field">
                <label>L3 語氣軟提醒（僅黃燈提醒，不擋稿）</label>
                <textarea rows={3} value={redlineSoftTerms} onChange={(e) => setRedlineSoftTerms(e.target.value)} />
              </div>
            </div>
            <div className="field">
              <label>禁發渠道</label>
              <input type="text" value={redlineChannels} onChange={(e) => setRedlineChannels(e.target.value)} />
            </div>
            <div className="field">
              <label>色票（#hex，逗號分隔）</label>
              <input type="text" value={redlineColors} onChange={(e) => setRedlineColors(e.target.value)} />
            </div>
            <div className="field">
              <label>語氣規範</label>
              <input type="text" value={redlineTone} onChange={(e) => setRedlineTone(e.target.value)} />
            </div>
            <div className="field">
              <label>字體備註</label>
              <input type="text" value={redlineFontNote} onChange={(e) => setRedlineFontNote(e.target.value)} />
            </div>
            <div className="field">
              <label>公開聯絡信箱（逗號分隔）</label>
              <input type="text" value={redlineContacts} onChange={(e) => setRedlineContacts(e.target.value)} />
            </div>
            {redlineError && <div className="banner banner-red"><span>{redlineError}</span></div>}
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="btn" onClick={() => setRedlineOpen(false)}>取消</button>
              <button type="button" className="btn btn-grad" onClick={() => void saveRedlines()} disabled={redlineSaving}>
                {redlineSaving ? "儲存中…" : "儲存規範"}
              </button>
            </div>
          </div>
        </div>
      )}

      {brandOpen && (
        <div className="backdrop center-modal" onClick={(e) => e.target === e.currentTarget && setBrandOpen(false)}>
          <div className="modal stack modal-stack">
            <div>
              <h2>新增行銷目標</h2>
              <p className="sub">建立行銷目標（網址或產品）；同一個行銷目標可以建立多個專案，保存不同配置。</p>
            </div>
            <div className="field">
              <label>系統代號（可留空，系統自動產生）</label>
              <input
                type="text"
                value={newBrandId}
                onChange={(e) => setNewBrandId(e.target.value)}
                placeholder="可留空；例如 nordic-roast"
                aria-label="行銷目標代號"
              />
            </div>
            <div className="field">
              <label>行銷目標名稱</label>
              <input
                type="text"
                value={newBrandName}
                onChange={(e) => setNewBrandName(e.target.value)}
                placeholder="例如：北歐烘焙體驗盒"
                aria-label="行銷目標名稱"
              />
            </div>
            <div className="field">
              <label>官網或產品網址（選填）</label>
              <input
                type="text"
                value={newBrandUrl}
                onChange={(e) => setNewBrandUrl(e.target.value)}
                placeholder="https://example.com/"
                aria-label="行銷目標網址"
              />
            </div>
            <div className="field">
              <label>客戶說明（選填）</label>
              <input
                type="text"
                value={newBrandDescription}
                onChange={(e) => setNewBrandDescription(e.target.value)}
                placeholder="例如：主打小家庭、希望強調可比較的體驗盒"
              />
            </div>
            <div className="field">
              <label>計畫來源（選填）</label>
              <input
                type="text"
                value={newBrandSource}
                onChange={(e) => setNewBrandSource(e.target.value)}
                placeholder="例如：業主提供、舊專案遷移"
              />
            </div>
            {brandError && <div className="banner banner-red"><span>{brandError}</span></div>}
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="btn" onClick={() => setBrandOpen(false)}>取消</button>
              <button type="button" className="btn btn-grad" onClick={() => void createBrand()} disabled={creatingBrand}>
                {creatingBrand ? "建立中…" : "建立行銷目標"}
              </button>
            </div>
          </div>
        </div>
      )}

      {newProjectOpen && (
        <div className="backdrop center-modal" onClick={(e) => e.target === e.currentTarget && setNewProjectOpen(false)}>
          <div className="modal stack modal-stack">
            <div>
              <h2>新增專案</h2>
              <p className="sub">在目前標的底下開立新專案，獨立保存後續所有角色的產出。</p>
            </div>
            <div className="field">
              <label>專案名稱</label>
              <input type="text" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="例如：2026 雙 11 體驗促銷" />
            </div>
            <div className="field">
              <label>專案備註（選填）</label>
              <input type="text" value={newNote} onChange={(e) => setNewNote(e.target.value)} placeholder="例如：Q2 活動版本" />
            </div>
            <div className="field">
              <label>對應主打產品</label>
              <select value={newProduct} onChange={(e) => setNewProduct(e.target.value)}>
                {products.map((p) => (
                  <option key={p.product_id} value={p.product_id}>{String(p.name ?? p.product_id)}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>工作流</label>
              <select
                value={newPipelineId}
                onChange={(e) => setNewPipelineId(e.target.value)}
                disabled={workflows.length === 0}
              >
                {workflows.length === 0 && <option value="">尚無可用工作流</option>}
                {workflows.map((workflow) => (
                  <option key={workflow.id} value={workflow.id}>
                    {(workflow.name || workflow.id)}（{workflow.stage_count} 關）
                  </option>
                ))}
              </select>
            </div>
            {projectError && <div className="banner banner-red"><span>{projectError}</span></div>}
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="btn" onClick={() => setNewProjectOpen(false)}>取消</button>
              <button type="button" className="btn btn-grad" onClick={() => void createProject()} disabled={creating}>
                {creating ? "建立中…" : "建立專案"}
              </button>
            </div>
          </div>
        </div>
      )}

      {configOpen && (
        <div className="backdrop center-modal" onClick={(e) => e.target === e.currentTarget && !configSaving && setConfigOpen(false)}>
          <div className="modal stack modal-stack" style={{ maxWidth: 680, maxHeight: "86vh", overflowY: "auto" }}>
            <div className="between" style={{ flexWrap: "nowrap", alignItems: "flex-start" }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <h2>專案配置</h2>
                <p className="sub">專案名稱、產品、入口與工作流屬於這個專案；角色模型與技能預設跟隨 Team 與平台目前設定。</p>
              </div>
              <button type="button" className="icon-only" style={{ width: 28, height: 28, flexShrink: 0 }} onClick={() => setConfigOpen(false)} aria-label="關閉專案配置">×</button>
            </div>
            {configLoading && <div className="sub">正在讀取專案配置…</div>}
            {configError && <div className="banner banner-red" role="alert"><span>{configError}</span></div>}
            {configNotice && <div className="banner banner-green" role="status"><span>{configNotice}</span></div>}
            {!configLoading && configData && (
              <>
                <div className="grid-2">
                  <div className="field">
                    <label>專案名稱</label>
                    <input
                      type="text"
                      value={configName}
                      onChange={(e) => setConfigName(e.target.value)}
                      placeholder="例如：2026 春季體驗盒"
                    />
                  </div>
                  <div className="field">
                    <label>專案備註（選填）</label>
                    <input
                      type="text"
                      value={configNote}
                      onChange={(e) => setConfigNote(e.target.value)}
                      placeholder="例如：Q2 活動版本"
                    />
                  </div>
                  <div className="field">
                    <label>工作流</label>
                    <select
                      value={configWorkflow}
                      onChange={(e) => setConfigWorkflow(e.target.value)}
                      disabled={configWorkflowLocked || workflows.length === 0}
                    >
                      {workflows.length === 0 && <option value="">尚無可用工作流</option>}
                      {workflows.map((workflow) => (
                        <option key={workflow.id} value={workflow.id}>
                          {(workflow.name || workflow.id)}（{workflow.stage_count} 關）
                        </option>
                      ))}
                    </select>
                    {configWorkflowLocked && (
                      <span className="tiny">此專案已開始執行，工作流已鎖定；可複製配置成新專案再切換。</span>
                    )}
                  </div>
                  <div className="field">
                    <label>主打產品</label>
                    <select value={configProduct} onChange={(e) => setConfigProduct(e.target.value)}>
                      <option value="">未指定</option>
                      {products.map((product) => (
                        <option key={product.product_id} value={product.product_id}>
                          {String(product.name ?? product.product_id)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field" style={{ gridColumn: "1 / -1" }}>
                    <label>官網或產品入口網址（選填）</label>
                    <input
                      type="url"
                      value={configUrl}
                      onChange={(e) => setConfigUrl(e.target.value)}
                      placeholder="https://example.com/"
                    />
                  </div>
                </div>
                <details className="model-picker-more">
                  <summary>每一步模型覆寫（選填；留空跟隨角色 Team 設定）</summary>
                  <div className="stack-sm" style={{ marginTop: 8 }}>
                    {configData.effective.stages.length === 0 && (
                      <span className="tiny">此工作流沒有可設定的關卡。</span>
                    )}
                    {configData.effective.stages.map((stage) => (
                      <div className="grid-2" key={stage.id}>
                        <label className="field">
                          <span>{stage.id}{stage.name ? ` ・ ${stage.name}` : ""}</span>
                          <select
                            value={configStageModels[stage.id] || ""}
                            onChange={(e) =>
                              setConfigStageModels((prev) => ({ ...prev, [stage.id]: e.target.value }))
                            }
                          >
                            <option value="">跟隨角色 Team 設定</option>
                            {(credentialReadyModelOptions(providerSnapshot)).map((option) => {
                              const value = `${option.provider}::${option.model}`;
                              return (
                                <option key={value} value={value}>
                                  {option.label}
                                </option>
                              );
                            })}
                          </select>
                        </label>
                        {stage.checker_role && (
                          <label className="field">
                            <span>Checker（{stage.checker_role}）</span>
                            <select
                              value={configCheckerModels[stage.id] || ""}
                              onChange={(e) =>
                                setConfigCheckerModels((prev) => ({ ...prev, [stage.id]: e.target.value }))
                              }
                            >
                              <option value="">跟隨 Checker Team 設定</option>
                              {(credentialReadyModelOptions(providerSnapshot)).map((option) => {
                                const value = `${option.provider}::${option.model}`;
                                return (
                                  <option key={value} value={value}>
                                    {option.label}
                                  </option>
                                );
                              })}
                            </select>
                          </label>
                        )}
                      </div>
                    ))}
                    <div className="tiny">關卡模型覆寫屬於此專案；Team 改角色模型時，未覆寫的關卡會自動跟上。</div>
                  </div>
                </details>
                <div className="card card-sm stack">
                  <div className="between">
                    <strong>角色模型、技能與 Pi 底座</strong>
                    <span className={`pill ${configHasOverrides ? "pill-amber" : "pill-green"}`}>
                      {configHasOverrides ? "含分享覆寫" : "跟隨 Team／平台目前設定"}
                    </span>
                  </div>
                  <div className="tiny">
                    {configHasOverrides
                      ? "此專案帶有匯入或自訂的覆寫；Team 新設定不會自動覆蓋這些覆寫，可重設回目前設定。"
                      : "Team 修改角色模型或技能後，會直接套用到此專案；既有文案與圖片等資產不會遺失。"}
                  </div>
                  <div className="tiny">
                    Pi 底座：{configData.effective.harness.preset_name} ｜ 角色 {Object.keys(configData.effective.roles).length} ｜ 關卡模型覆寫 {Object.keys(configData.effective.stage_models).length + Object.keys(configData.effective.checker_stage_models).length}
                  </div>
                  {configHasOverrides && (
                    <div>
                      <button type="button" className="btn btn-amber btn-sm" onClick={() => void resetProjectOverrides()} disabled={configSaving}>
                        重設為 Team／平台目前設定
                      </button>
                    </div>
                  )}
                </div>
                <div className="row" style={{ justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <button type="button" className="btn btn-sm" onClick={() => void exportProjectConfig()} disabled={configExporting}>
                    {configExporting ? "匯出中…" : "匯出分享配置"}
                  </button>
                  <div className="row" style={{ gap: 6 }}>
                    <button type="button" className="btn" onClick={() => setConfigOpen(false)} disabled={configSaving}>關閉</button>
                    <button type="button" className="btn btn-grad" onClick={() => void saveCampaignConfig()} disabled={configSaving}>
                      {configSaving ? "儲存中…" : "儲存專案配置"}
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {importOpen && (
        <div className="backdrop center-modal" onClick={(e) => e.target === e.currentTarget && !importing && setImportOpen(false)}>
          <div className="modal stack modal-stack" style={{ maxWidth: 680, maxHeight: "86vh", overflowY: "auto" }}>
            <div className="between" style={{ flexWrap: "nowrap", alignItems: "flex-start" }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <h2>匯入分享配置</h2>
                <p className="sub">貼上或選擇其他工作空間／專案匯出的 JSON，建立一個帶相同配置的新專案。</p>
              </div>
              <button type="button" className="icon-only" style={{ width: 28, height: 28, flexShrink: 0 }} onClick={() => setImportOpen(false)} aria-label="關閉匯入分享配置">×</button>
            </div>
            <label className="field">
              <span>分享配置 JSON</span>
              <textarea
                rows={8}
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                placeholder='{"format":"mango-pi-project-config","version":1,...}'
                style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12 }}
              />
            </label>
            <div className="field">
              <label>或選擇 JSON 檔案</label>
              <input
                type="file"
                accept="application/json,.json"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  void file.text().then((text) => {
                    setImportText(text);
                    if (!importName) {
                      try {
                        const parsed = JSON.parse(text) as { source?: { name?: string } };
                        if (parsed.source?.name) setImportName(`${parsed.source.name}（分享）`);
                      } catch {
                        // 由送出時統一驗證 JSON。
                      }
                    }
                  });
                }}
              />
            </div>
            <div className="grid-2">
              <div className="field">
                <label>新專案名稱</label>
                <input
                  type="text"
                  value={importName}
                  onChange={(e) => setImportName(e.target.value)}
                  placeholder="例如：春季體驗盒（分享版）"
                />
              </div>
              <div className="field">
                <label>專案備註（選填）</label>
                <input
                  type="text"
                  value={importNote}
                  onChange={(e) => setImportNote(e.target.value)}
                  placeholder="例如：來自分店配置"
                />
              </div>
              <div className="field">
                <label>主打產品（選填）</label>
                <select value={importProduct} onChange={(e) => setImportProduct(e.target.value)}>
                  <option value="">未指定</option>
                  {products.map((product) => (
                    <option key={product.product_id} value={product.product_id}>
                      {String(product.name ?? product.product_id)}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            {importError && <div className="banner banner-red" role="alert"><span>{importError}</span></div>}
            {importNotice && <div className="banner banner-green" role="status"><span>{importNotice}</span></div>}
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="btn" onClick={() => setImportOpen(false)} disabled={importing}>取消</button>
              <button type="button" className="btn btn-grad" onClick={() => void importProjectConfig()} disabled={importing}>
                {importing ? "匯入中…" : "匯入並建立專案"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
