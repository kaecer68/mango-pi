import { useEffect, useMemo, useState } from "react";
import { ApiError, api } from "./api";
import { useWorkspace } from "./WorkspaceContext";
import { useRouter } from "./router";
import type { RiskAppetite, WorkflowSummary } from "../../../shared/types";

function friendlyError(caught: unknown): string {
  if (caught instanceof ApiError) {
    if (caught.status === 409) return "名稱已被使用，請改用其他名稱。";
    return caught.message;
  }
  return caught instanceof Error ? caught.message : String(caught);
}

function asciiSlug(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[^\x00-\x7F]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function slugFromName(name: string, url?: string): string {
  const fromName = asciiSlug(name);
  if (fromName) return fromName;
  if (url) {
    try {
      const host = new URL(url).hostname.replace(/^www\./i, "");
      const fromHost = asciiSlug(host);
      if (fromHost) return fromHost;
    } catch {
      // 無效網址時改用時間戳後綴。
    }
  }
  return `target-${Date.now().toString(36)}`;
}

export function NewPage() {
  const { navigate } = useRouter();
  const {
    tenants,
    selectedTenantId,
    selectedBrandId,
    selectedCampaignId,
    brandDetail,
    campaigns,
    refreshAll,
    refreshCampaigns,
    setSelectedTarget,
    setSelectedCampaignId,
    selectedWorkflowId,
    dataVersion,
  } = useWorkspace();

  const targetOptions = useMemo(
    () =>
      tenants.flatMap((tenant) =>
        (tenant.brands ?? []).map((brand) => ({
          tenantId: tenant.tenant_id,
          brandId: brand.brand_id,
          label: brand.display_name || brand.name || brand.domain || brand.brand_id,
        })),
      ),
    [tenants],
  );

  const [step, setStep] = useState<1 | 2>(1);
  const [targetTenantId, setTargetTenantId] = useState(selectedTenantId);
  const [targetBrandId, setTargetBrandId] = useState(selectedBrandId);
  const [creatingNewTarget, setCreatingNewTarget] = useState(false);
  const [targetName, setTargetName] = useState("");
  const [targetUrl, setTargetUrl] = useState("");
  const [targetMode, setTargetMode] = useState<"url" | "product">("url");
  const [targetDescription, setTargetDescription] = useState("");
  const [targetSource, setTargetSource] = useState("");
  const [targetScale, setTargetScale] = useState("300k");
  const [targetRisk, setTargetRisk] = useState<RiskAppetite>("bold");
  const [creatingTarget, setCreatingTarget] = useState(false);
  const [targetError, setTargetError] = useState<string | null>(null);
  const [pendingTarget, setPendingTarget] = useState<{ tenantId: string; brandId: string } | null>(null);

  const [projectName, setProjectName] = useState("");
  const [projectNote, setProjectNote] = useState("");
  const [projectMode, setProjectMode] = useState<"pro" | "lite">("pro");
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [projectWorkflowId, setProjectWorkflowId] = useState("");
  const [projectProduct, setProjectProduct] = useState("");
  const [cloneSource, setCloneSource] = useState("");
  const [creatingProject, setCreatingProject] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);

  useEffect(() => {
    if (targetTenantId && targetBrandId) return;
    if (selectedTenantId && selectedBrandId) {
      setTargetTenantId(selectedTenantId);
      setTargetBrandId(selectedBrandId);
      return;
    }
    const first = targetOptions[0];
    if (first) {
      setTargetTenantId(first.tenantId);
      setTargetBrandId(first.brandId);
    }
  }, [selectedTenantId, selectedBrandId, targetTenantId, targetBrandId, targetOptions]);

  useEffect(() => {
    setCreatingNewTarget(targetOptions.length === 0);
  }, [targetOptions.length]);

  useEffect(() => {
    if (!pendingTarget) return;
    const tenant = tenants.find((item) => item.tenant_id === pendingTarget.tenantId);
    if (tenant?.brands.some((brand) => brand.brand_id === pendingTarget.brandId)) {
      setSelectedTarget(pendingTarget.tenantId, pendingTarget.brandId);
      setTargetTenantId(pendingTarget.tenantId);
      setTargetBrandId(pendingTarget.brandId);
      setPendingTarget(null);
      setStep(2);
      setCreatingNewTarget(false);
      awaitCampaignRefresh();
    }
  }, [tenants, pendingTarget, setSelectedTarget]);

  useEffect(() => {
    if (!projectProduct) {
      const first = brandDetail?.products?.[0]?.product_id;
      if (first) setProjectProduct(first);
    }
  }, [brandDetail, projectProduct]);

  useEffect(() => {
    let alive = true;
    void api
      .getWorkflows(targetTenantId || undefined)
      .then((res) => {
        if (!alive) return;
        const list = res.workflows ?? [];
        setWorkflows(list);
        setProjectWorkflowId((current) => {
          const keep = current && list.some((item) => item.id === current);
          const chosen = keep
            ? current
            : (selectedWorkflowId && list.some((item) => item.id === selectedWorkflowId)
                ? selectedWorkflowId
                : (list.find((item) => item.id === "full-launch")?.id ?? list[0]?.id ?? ""));
          return chosen;
        });
      })
      .catch(() => {
        if (alive) setWorkflows([]);
      });
    return () => {
      alive = false;
    };
  }, [targetTenantId, dataVersion, selectedWorkflowId]);

  useEffect(() => {
    const chosen = workflows.find((item) => item.id === projectWorkflowId);
    if (chosen?.mode === "lite" || chosen?.mode === "pro") {
      setProjectMode(chosen.mode);
    }
  }, [projectWorkflowId, workflows]);

  const awaitCampaignRefresh = (): void => {
    void refreshCampaigns();
    void refreshAll();
  };

  const createTarget = async (): Promise<void> => {
    if (creatingTarget) return;
    const name = targetName.trim();
    if (!name) {
      setTargetError("請填寫行銷目標名稱。");
      return;
    }
    setCreatingTarget(true);
    setTargetError(null);
    try {
      const res = await api.createMarketingTarget({
        brand_id: slugFromName(name, targetUrl.trim()),
        name,
        display_name: name,
        ...(targetUrl.trim() ? { base_url: targetUrl.trim() } : {}),
        mode: targetMode,
        owner_scale_goal: targetScale,
        risk_appetite: targetRisk,
        ...(targetDescription.trim() ? { description: targetDescription.trim() } : {}),
        ...(targetSource.trim() ? { plan_source: targetSource.trim() } : {}),
        ...(selectedTenantId ? { tenant: selectedTenantId } : {}),
      });
      setPendingTarget({ tenantId: res.tenant_id, brandId: res.brand_id });
      setTargetName("");
      setTargetUrl("");
      setTargetDescription("");
      setTargetSource("");
      await refreshAll();
    } catch (caught) {
      setTargetError(friendlyError(caught));
    } finally {
      setCreatingTarget(false);
    }
  };

  const chooseExistingTarget = (): void => {
    if (!targetTenantId || !targetBrandId) {
      setTargetError("請先選擇行銷目標。");
      return;
    }
    setSelectedTarget(targetTenantId, targetBrandId);
    setStep(2);
    setProjectError(null);
  };

  const createProject = async (): Promise<void> => {
    if (creatingProject || !targetTenantId || !targetBrandId) return;
    const name = projectName.trim();
    if (!name) {
      setProjectError("請填寫專案名稱。");
      return;
    }
    setCreatingProject(true);
    setProjectError(null);
    try {
      if (cloneSource) {
        const res = await api.cloneCampaign(targetTenantId, targetBrandId, cloneSource, {
          name,
          ...(projectNote.trim() ? { note: projectNote.trim() } : {}),
        });
        setSelectedCampaignId(res.campaign_id);
      } else {
        const res = await api.launchCampaign({
          tenantId: targetTenantId,
          brandId: targetBrandId,
          mode: projectMode,
          ...(projectWorkflowId ? { pipelineId: projectWorkflowId } : {}),
          url: brandDetail?.base_url || "",
          ...(projectProduct ? { productId: projectProduct } : {}),
          campaignId: `camp-${Date.now().toString(36)}`,
          name,
          ...(projectNote.trim() ? { note: projectNote.trim() } : {}),
        });
        setSelectedCampaignId(res.campaign_id);
      }
      await refreshCampaigns();
      await refreshAll();
      navigate("/target");
    } catch (caught) {
      setProjectError(friendlyError(caught));
    } finally {
      setCreatingProject(false);
    }
  };

  const products = brandDetail?.products ?? brandDetail?.products_catalog ?? [];

  return (
    <div className="stack new-flow-page">
      <div className="page-bar">
        <div>
          <h1>新建</h1>
          <p className="sub">先建立或選擇行銷目標，再為這個目標建立專案。專案可以保存參數、角色、技能與工作流程，之後複製重用或再微調。</p>
        </div>
        <ol className="new-steps" aria-label="新建步驟">
          <li className={step === 1 ? "active" : "done"}>1 行銷目標</li>
          <li className={step === 2 ? "active" : ""}>2 專案</li>
        </ol>
      </div>

      {step === 1 && (
        <section className="card stack new-step-card">
          <div className="between">
            <div>
              <h2>行銷目標</h2>
              <p className="sub">行銷目標是要推廣的產品、網站或服務；同一個行銷目標可以建立多個專案。</p>
            </div>
            {targetOptions.length > 0 && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => { setCreatingNewTarget((value) => !value); setTargetError(null); }}
              >
                {creatingNewTarget ? "選擇既有行銷目標" : "＋ 新增行銷目標"}
              </button>
            )}
          </div>

          {!creatingNewTarget && targetOptions.length > 0 && (
            <div className="stack-sm">
              <label className="field">
                <span>選擇行銷目標</span>
                <select
                  aria-label="選擇行銷目標"
                  value={targetTenantId && targetBrandId ? `${targetTenantId}::${targetBrandId}` : ""}
                  onChange={(event) => {
                    const value = event.target.value;
                    const split = value.indexOf("::");
                    if (split <= 0) return;
                    setTargetTenantId(value.slice(0, split));
                    setTargetBrandId(value.slice(split + 2));
                    setProjectError(null);
                  }}
                >
                  {targetOptions.map((target) => (
                    <option key={`${target.tenantId}::${target.brandId}`} value={`${target.tenantId}::${target.brandId}`}>
                      {target.label}
                    </option>
                  ))}
                </select>
              </label>
              {targetError && <div className="banner banner-red"><span>{targetError}</span></div>}
              <div className="row">
                <button type="button" className="btn btn-grad" onClick={chooseExistingTarget}>
                  使用這個行銷目標，下一步
                </button>
              </div>
            </div>
          )}

          {creatingNewTarget && (
            <div className="stack-sm">
              <div className="grid-2">
                <label className="field">
                  <span>行銷目標名稱</span>
                  <input
                    type="text"
                    value={targetName}
                    onChange={(event) => setTargetName(event.target.value)}
                    placeholder="例如：北歐烘焙體驗盒"
                    autoFocus
                  />
                </label>
                <label className="field">
                  <span>官網或產品網址（選填）</span>
                  <input
                    type="url"
                    value={targetUrl}
                    onChange={(event) => setTargetUrl(event.target.value)}
                    placeholder="https://example.com/"
                  />
                </label>
                <label className="field">
                  <span>經營模式</span>
                  <select value={targetMode} onChange={(event) => setTargetMode(event.target.value as "url" | "product")}>
                    <option value="url">網址模式</option>
                    <option value="product">產品模式</option>
                  </select>
                </label>
                <label className="field">
                  <span>年度目標規模</span>
                  <select value={targetScale} onChange={(event) => setTargetScale(event.target.value)}>
                    <option value="300k">30 萬</option>
                    <option value="10m">1,000 萬</option>
                    <option value="100m">1 億</option>
                  </select>
                </label>
                <label className="field provider-span-2">
                  <span>客戶說明（選填）</span>
                  <input
                    type="text"
                    value={targetDescription}
                    onChange={(event) => setTargetDescription(event.target.value)}
                    placeholder="例如：主打小家庭、希望強調可比較的體驗盒"
                  />
                </label>
                <label className="field">
                  <span>計畫來源（選填）</span>
                  <input
                    type="text"
                    value={targetSource}
                    onChange={(event) => setTargetSource(event.target.value)}
                    placeholder="例如：業主提供、舊專案遷移"
                  />
                </label>
              </div>
              {targetError && <div className="banner banner-red"><span>{targetError}</span></div>}
              <div className="row">
                <button type="button" className="btn btn-grad" onClick={() => void createTarget()} disabled={creatingTarget}>
                  {creatingTarget ? "建立中…" : "建立行銷目標，下一步"}
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {step === 2 && (
        <section className="card stack new-step-card">
          <div className="between">
            <div>
              <h2>專案名稱</h2>
              <p className="sub">這個專案會保存目前的產品、流程、角色、技能與模型配置，後續可以再複製或微調。</p>
            </div>
            <button type="button" className="btn btn-sm" onClick={() => { setStep(1); setProjectError(null); }}>
              ← 更換行銷目標
            </button>
          </div>

          <div className="card card-sm new-target-summary">
            <span className="tiny">目前行銷目標</span>
            <strong>
              {targetOptions.find((item) => item.tenantId === targetTenantId && item.brandId === targetBrandId)?.label ||
                targetBrandId}
            </strong>
          </div>

          <div className="grid-2">
            <label className="field">
              <span>專案名稱</span>
              <input
                type="text"
                value={projectName}
                onChange={(event) => setProjectName(event.target.value)}
                placeholder="例如：2026 春季體驗盒"
                autoFocus
              />
            </label>
            <label className="field">
              <span>專案備註（選填）</span>
              <input
                type="text"
                value={projectNote}
                onChange={(event) => setProjectNote(event.target.value)}
                placeholder="例如：Q2 活動版本"
              />
            </label>
            <label className="field">
              <span>沿用既有專案配置</span>
              <select
                value={cloneSource}
                onChange={(event) => setCloneSource(event.target.value)}
              >
                <option value="">不沿用，建立新專案</option>
                {campaigns.map((campaign) => (
                  <option key={campaign.campaign_id} value={campaign.campaign_id}>
                    複製：{campaign.name || campaign.campaign_id}
                  </option>
                ))}
              </select>
            </label>
            {!cloneSource && (
              <>
                <label className="field">
                  <span>工作流</span>
                  <select
                    value={projectWorkflowId}
                    onChange={(event) => {
                      const next = event.target.value;
                      setProjectWorkflowId(next);
                      const chosen = workflows.find((item) => item.id === next);
                      if (chosen?.mode === "lite" || chosen?.mode === "pro") {
                        setProjectMode(chosen.mode);
                      }
                    }}
                    disabled={workflows.length === 0}
                  >
                    {workflows.length === 0 && <option value="">尚無可用工作流</option>}
                    {workflows.map((workflow) => (
                      <option key={workflow.id} value={workflow.id}>
                        {(workflow.name || workflow.id)}（{workflow.stage_count} 關）
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>主打產品（選填）</span>
                  <select value={projectProduct} onChange={(event) => setProjectProduct(event.target.value)}>
                    <option value="">未指定</option>
                    {products.map((product) => (
                      <option key={product.product_id} value={product.product_id}>
                        {String(product.name ?? product.product_id)}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            )}
          </div>
          {cloneSource && (
            <div className="tiny">會沿用來源專案的工作流、產品、角色、技能、模型與 AI 引擎設定；建立後可再調整。</div>
          )}
          {projectError && <div className="banner banner-red"><span>{projectError}</span></div>}
          <div className="row">
            <button type="button" className="btn btn-grad" onClick={() => void createProject()} disabled={creatingProject}>
              {creatingProject ? "建立中…" : cloneSource ? "複製配置並建立專案" : "建立專案"}
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
