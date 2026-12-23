import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  BrandDetail,
  LaunchPreviewResponse,
  LaunchRequest,
  TenantSummary,
  WorkflowSummary,
} from "../../../shared/types";
import { api } from "./api";
import { useRouter } from "./router";
import {
  ASSET_TYPE_LABELS,
  formatNumber,
  formatUsd,
  stageMeta,
} from "./stageMeta";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  Field,
  InfoBanner,
  Input,
  LoadingState,
  Select,
  cn,
} from "./ui";
import {
  IconArrowLeft,
  IconArrowRight,
  IconCheck,
  IconPlay,
  IconShield,
  IconSpark,
} from "./icons";

const STEPS = [
  { id: 1, label: "選擇租戶與品牌" },
  { id: 2, label: "工作流與切入點" },
  { id: 3, label: "Dry-Run 預覽" },
];

export function LaunchWizardPage() {
  const { navigate } = useRouter();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [tenants, setTenants] = useState<TenantSummary[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [brandDetail, setBrandDetail] = useState<BrandDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [tenantId, setTenantId] = useState("");
  const [brandId, setBrandId] = useState("");
  const [targetMode, setTargetMode] = useState<"url" | "product">("url");
  const [url, setUrl] = useState("");
  const [productId, setProductId] = useState("");
  const [pipelineId, setPipelineId] = useState("full-launch");
  const [from, setFrom] = useState("");

  const [previewNonce, setPreviewNonce] = useState(0);
  const [preview, setPreview] = useState<LaunchPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [launching, setLaunching] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    api
      .getTenants()
      .then((list) => {
        if (cancelled) return;
        setTenants(list);
        const first = list[0];
        if (first) {
          setTenantId((prev) => prev || first.tenant_id);
          const firstBrand = first.brands?.[0];
          if (firstBrand) setBrandId((prev) => prev || firstBrand.brand_id);
        }
      })
      .catch((caught) => {
        if (!cancelled) setLoadError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .getWorkflows(tenantId || undefined)
      .then((data) => {
        if (cancelled) return;
        const list = data.workflows ?? [];
        setWorkflows(list);
        if (list.length > 0 && !list.some((w) => w.id === pipelineId)) {
          const preferred = list.find((w) => w.id === "full-launch") ?? list[0];
          if (preferred) setPipelineId(preferred.id);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [tenantId, pipelineId]);

  useEffect(() => {
    if (!tenantId || !brandId) {
      setBrandDetail(null);
      return;
    }
    let cancelled = false;
    api
      .getBrand(tenantId, brandId)
      .then((detail) => {
        if (cancelled) return;
        setBrandDetail(detail);
        const products = detail.products_catalog ?? detail.products ?? [];
        if (!products.some((item) => item.product_id === productId)) {
          setProductId(products[0]?.product_id ?? "");
        }
      })
      .catch(() => {
        if (!cancelled) setBrandDetail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [tenantId, brandId]);

  const selectedTenant = tenants.find((tenant) => tenant.tenant_id === tenantId) ?? null;
  const brands = selectedTenant?.brands ?? [];
  const products = useMemo(
    () => brandDetail?.products_catalog ?? brandDetail?.products ?? [],
    [brandDetail],
  );
  const selectedWorkflow = workflows.find((workflow) => workflow.id === pipelineId) ?? null;
  const mode = selectedWorkflow?.mode === "lite" ? "lite" : "pro";
  const stageOptions = selectedWorkflow?.stages ?? [];

  const buildPayload = useCallback(
    (): LaunchRequest => ({
      tenantId,
      brandId,
      mode,
      ...(targetMode === "url" ? { url: url.trim() || undefined } : { productId: productId || undefined }),
      ...(from ? { from } : {}),
    }),
    [tenantId, brandId, mode, targetMode, url, productId, from],
  );

  useEffect(() => {
    if (step !== 3) return;
    if (!tenantId || !brandId || !pipelineId) return;
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewError(null);
    setLaunchError(null);
    api
      .previewLaunch(buildPayload())
      .then((data) => {
        if (!cancelled) setPreview(data);
      })
      .catch((caught) => {
        if (!cancelled) {
          setPreview(null);
          setPreviewError(caught instanceof Error ? caught.message : String(caught));
        }
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [step, tenantId, brandId, pipelineId, buildPayload, previewNonce]);

  const step1Valid =
    Boolean(tenantId && brandId) &&
    (targetMode === "product" ? Boolean(productId) : true);
  const step2Valid = Boolean(pipelineId);

  const startLaunch = async () => {
    if (!preview || preview.errors.length > 0) return;
    setLaunching(true);
    setLaunchError(null);
    try {
      const result = await api.launchCampaign(buildPayload());
      navigate(
        `/campaigns/${encodeURIComponent(tenantId)}/${encodeURIComponent(brandId)}/${encodeURIComponent(result.campaign_id)}`,
      );
    } catch (caught) {
      setLaunchError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLaunching(false);
    }
  };

  if (loading) return <LoadingState label="正在載入租戶與工作流資料…" />;

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <div className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.22em] text-[#45e6b4]">
            <IconPlay className="h-3.5 w-3.5" /> Launch Wizard
          </div>
          <h1 className="mt-2 text-3xl font-extrabold tracking-tight text-slate-50">啟動新項目</h1>
          <p className="mt-2 text-sm text-[#93a1b4]">
            先選租戶、品牌與目標，再選工作流；送出前以 Dry-Run 預覽每一關的 Maker、Skills、Checker、Gate 1A、模型與預算。
          </p>
        </div>
        <Button variant="secondary" onClick={() => navigate("/")}>
          <IconArrowLeft className="h-4 w-4" /> 回總覽
        </Button>
      </div>

      {loadError && <ErrorState message={loadError} />}

      <div className="flex items-center gap-2 overflow-x-auto rounded-2xl border border-[#222c3a] bg-[#0b1017] p-2">
        {STEPS.map((item, index) => {
          const active = step === item.id;
          const done = step > item.id;
          return (
            <div key={item.id} className="flex min-w-0 flex-1 items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  if (item.id === 1 || (item.id === 2 && step1Valid) || (item.id === 3 && step1Valid && step2Valid)) {
                    setStep(item.id as 1 | 2 | 3);
                  }
                }}
                className={cn(
                  "flex min-w-0 flex-1 items-center gap-2.5 rounded-xl px-3 py-2 text-left transition-colors",
                  active ? "bg-[#13251f]" : done ? "bg-[#0f2922]/50 hover:bg-[#122f27]" : "hover:bg-[#121a25]",
                )}
              >
                <span
                  className={cn(
                    "flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-[11px] font-bold",
                    active
                      ? "border-[#45e6b4] bg-[#45e6b4] text-[#04241b]"
                      : done
                        ? "border-[#1f6f5b] bg-[#0d2c24] text-[#7df0cd]"
                        : "border-[#2b394b] text-[#718096]",
                  )}
                >
                  {done ? <IconCheck className="h-3 w-3" /> : item.id}
                </span>
                <span className={cn("truncate text-xs font-semibold", active ? "text-[#9fe9d8]" : done ? "text-[#87b9ac]" : "text-[#718096]")}>
                  {item.label}
                </span>
              </button>
              {index < STEPS.length - 1 && <span className="hidden h-px w-4 bg-[#2a3647] sm:block" />}
            </div>
          );
        })}
      </div>

      {step === 1 && (
        <Card>
          <CardHeader>
            <CardTitle>Step 1 · 選擇租戶、品牌與目標</CardTitle>
            <p className="mt-1 text-xs text-[#8d9aad]">選擇要啟動的租戶與品牌，並輸入目標網址或選擇既有已定位產品。</p>
          </CardHeader>
          <CardContent className="space-y-5">
            {tenants.length === 0 ? (
              <EmptyState title="尚無可用租戶" description="請先以 CLI 初始化租戶與品牌。" />
            ) : (
              <>
                <div className="grid gap-4 md:grid-cols-2">
                  <Field label="租戶">
                    <Select
                      value={tenantId}
                      onChange={(event) => {
                        const nextTenant = event.target.value;
                        setTenantId(nextTenant);
                        const tenant = tenants.find((t) => t.tenant_id === nextTenant);
                        const nextBrand = tenant?.brands?.[0]?.brand_id ?? "";
                        setBrandId(nextBrand);
                        setProductId("");
                        setFrom("");
                      }}
                    >
                      {tenants.map((tenant) => (
                        <option key={tenant.tenant_id} value={tenant.tenant_id}>
                          {tenant.name ?? tenant.tenant_id}（{tenant.tenant_id}）
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Field label="品牌">
                    <Select
                      value={brandId}
                      onChange={(event) => {
                        setBrandId(event.target.value);
                        setProductId("");
                      }}
                    >
                      {brands.map((brand) => (
                        <option key={brand.brand_id} value={brand.brand_id}>
                          {brand.display_name ?? brand.name}（{brand.brand_id}）
                        </option>
                      ))}
                    </Select>
                  </Field>
                </div>

                {selectedTenant && (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-[#8d9aad]">
                    <Badge tone="outline">ns {selectedTenant.credential_namespace ?? "—"}</Badge>
                    <Badge tone={selectedTenant.loops_enabled ? "ok" : "neutral"}>
                      loops {selectedTenant.loops_enabled ? "on" : "off"}
                    </Badge>
                    {brandDetail?.domain && <Badge tone="info">{brandDetail.domain}</Badge>}
                    {brandDetail?.base_url && <span className="truncate">{brandDetail.base_url}</span>}
                  </div>
                )}

                <div>
                  <div className="mb-2 text-xs font-semibold text-[#9eacbd]">目標來源</div>
                  <div className="inline-flex rounded-xl border border-[#223040] bg-[#0a0f16] p-1">
                    {(
                      [
                        { id: "url", label: "輸入目標網址" },
                        { id: "product", label: "選擇既有已定位產品" },
                      ] as const
                    ).map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setTargetMode(item.id)}
                        className={cn(
                          "rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors",
                          targetMode === item.id
                            ? "bg-[#182433] text-[#8ef0d4]"
                            : "text-[#8d9aad] hover:text-slate-200",
                        )}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>

                {targetMode === "url" ? (
                  <Field
                    label="目標網址"
                    hint="留空時使用品牌設定的 base_url；填入時會以此網址作為本次網站盤點目標。"
                  >
                    <Input
                      value={url}
                      onChange={(event) => setUrl(event.target.value)}
                      placeholder="https://brand.example.com/"
                    />
                  </Field>
                ) : (
                  <Field
                    label="既有已定位產品"
                    hint="從品牌 products/ 目錄與產品目錄檔讀取可用的已定位產品。"
                  >
                    {products.length === 0 ? (
                      <InfoBanner tone="warn">
                        此品牌尚無已定位產品檔案。請改用「輸入目標網址」，或在 tenant 的 brands/
                        {brandId}/products/ 建立 positioning 產品檔。
                      </InfoBanner>
                    ) : (
                      <Select value={productId} onChange={(event) => setProductId(event.target.value)}>
                        {products.map((product) => (
                          <option key={product.product_id} value={product.product_id}>
                            {String(product.product_name ?? product.name ?? product.product_id)}（
                            {String(product.product_id)}）
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                )}
              </>
            )}
            <div className="flex justify-end gap-2 border-t border-[#1c2634] pt-4">
              <Button disabled={!step1Valid} onClick={() => setStep(2)}>
                下一步：選工作流 <IconArrowRight className="h-4 w-4" />
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {step === 2 && (
        <Card>
          <CardHeader>
            <CardTitle>Step 2 · 工作流與切入點</CardTitle>
            <p className="mt-1 text-xs text-[#8d9aad]">
              選擇 Pro（完整多關卡）或 Lite（精簡策略確認單）工作流，並可設定 --from 從既有關卡切入。
            </p>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="grid gap-3 md:grid-cols-2">
              {workflows.map((workflow) => {
                const active = workflow.id === pipelineId;
                return (
                  <button
                    key={workflow.id}
                    type="button"
                    onClick={() => {
                      setPipelineId(workflow.id);
                      setFrom("");
                    }}
                    className={cn(
                      "rounded-2xl border p-4 text-left transition-all",
                      active
                        ? "border-[#45e6b4] bg-[#0e2520] shadow-[0_0_0_1px_rgba(69,230,180,0.25)]"
                        : "border-[#263345] bg-[#0b1017] hover:border-[#3a4f66]",
                    )}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-bold text-slate-50">
                            {workflow.name ?? workflow.id}
                          </span>
                          <Badge tone={workflow.mode === "pro" ? "info" : "violet"}>
                            {workflow.mode === "pro" ? "Pro" : "Lite"}
                          </Badge>
                        </div>
                        <div className="mt-1 text-[11px] text-[#718096]">{workflow.id}</div>
                      </div>
                      {active && (
                        <span className="flex h-5 w-5 items-center justify-center rounded-full bg-[#45e6b4] text-[#04241b]">
                          <IconCheck className="h-3 w-3" />
                        </span>
                      )}
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-[#93a1b4]">
                      {workflow.description ?? "（無描述）"}
                    </p>
                    <div className="mt-3 flex flex-wrap gap-1.5 text-[10px] text-[#8d9aad]">
                      <span className="rounded-md bg-[#141d2a] px-2 py-0.5">
                        {workflow.stage_count} 關
                      </span>
                      <span className="rounded-md bg-[#141d2a] px-2 py-0.5">
                        預設模型 {workflow.default_model_alias ?? "reasoning-high"}
                      </span>
                    </div>
                  </button>
                );
              })}
              {workflows.length === 0 && (
                <EmptyState title="找不到工作流" description="registry/pipelines 目前沒有可用的 pipeline 定義。" className="md:col-span-2" />
              )}
            </div>

            {selectedWorkflow && (
              <>
                <Field
                  label="切入點（--from）"
                  hint="從中段切入時，前面的階段會被標記為 skipped；請確認上游契約可由此產品定位檔或既有產出提供。"
                >
                  <Select value={from} onChange={(event) => setFrom(event.target.value)}>
                    <option value="">從頭開始（第一關）</option>
                    {stageOptions.map((stage) => (
                      <option key={stage.id} value={stage.id}>
                        {stageMeta(stage.id).code} · {stageMeta(stage.id).label}（{stage.id}）
                      </option>
                    ))}
                  </Select>
                </Field>
                <div className="rounded-xl border border-[#1e2a3a] bg-[#0a0f16] p-3">
                  <div className="text-[11px] font-bold text-[#8d9aad]">工作流關卡預覽</div>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {stageOptions.map((stage, index) => (
                      <div key={stage.id} className="flex items-center gap-1.5">
                        <span
                          className={cn(
                            "rounded-lg border px-2 py-1 text-[11px] font-semibold",
                            stage.id === from
                              ? "border-[#45e6b4] bg-[#123027] text-[#9fe9d8]"
                              : "border-[#2a3647] bg-[#111a25] text-[#a6b4c5]",
                          )}
                        >
                          {stageMeta(stage.id).code} · {stageMeta(stage.id).short}
                        </span>
                        {index < stageOptions.length - 1 && <IconArrowRight className="h-3 w-3 text-[#425469]" />}
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )}
            <div className="flex flex-wrap justify-between gap-2 border-t border-[#1c2634] pt-4">
              <Button variant="secondary" onClick={() => setStep(1)}>
                <IconArrowLeft className="h-4 w-4" /> 上一步
              </Button>
              <Button disabled={!step2Valid} onClick={() => setStep(3)}>
                下一步：Dry-Run 預覽 <IconArrowRight className="h-4 w-4" />
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {step === 3 && (
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <CardTitle>Step 3 · Dry-Run 路由預覽</CardTitle>
                  <p className="mt-1 text-xs text-[#8d9aad]">
                    以下預覽不呼叫 LLM、不寫入 Campaign；確認後才會建立 Campaign 並啟動背景 Run。
                  </p>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <Badge tone="outline">{tenantId}</Badge>
                  <Badge tone="outline">{brandId}</Badge>
                  <Badge tone={mode === "pro" ? "info" : "violet"}>{mode === "pro" ? "Pro" : "Lite"}</Badge>
                  {from && <Badge tone="warn">from {from}</Badge>}
                </div>
              </div>
            </CardHeader>
            <CardContent>
              {previewLoading ? (
                <LoadingState label="正在計算 Dry-Run 路由預覽…" />
              ) : previewError ? (
                <ErrorState message={previewError} onRetry={() => setPreviewNonce((n) => n + 1)} />
              ) : preview ? (
                <div className="space-y-3">
                  {launchError && <ErrorState message={launchError} />}
                  {preview.warnings.map((warning, index) => (
                    <InfoBanner key={index} tone="warn" title="提醒">
                      {warning}
                    </InfoBanner>
                  ))}
                  {preview.errors.length > 0 && (
                    <InfoBanner tone="danger" title={`預覽發現 ${preview.errors.length} 個阻擋項目`}>
                      <ul className="mt-1 list-disc space-y-1 pl-4">
                        {preview.errors.map((error, index) => (
                          <li key={index}>{error}</li>
                        ))}
                      </ul>
                    </InfoBanner>
                  )}

                  <div className="space-y-2">
                    {preview.stages.map((stage, index) => {
                      const meta = stageMeta(stage.stage_id);
                      const budget = stage.budget;
                      return (
                        <div key={stage.stage_id} className="flex items-stretch gap-2">
                          <div className="flex w-7 shrink-0 flex-col items-center">
                            <span className="flex h-7 w-7 items-center justify-center rounded-full border border-[#2b3d52] bg-[#0e1824] text-[11px] font-bold text-[#9fe9d8]">
                              {index + 1}
                            </span>
                            {index < preview.stages.length - 1 && (
                              <span className="my-1 w-px flex-1 bg-[#253345]" />
                            )}
                          </div>
                          <div
                            className={cn(
                              "min-w-0 flex-1 rounded-2xl border p-4 transition-colors",
                              stage.skipped
                                ? "border-[#222c3a] bg-[#0a0f16] opacity-60"
                                : stage.satisfied
                                  ? "border-[#263b34] bg-[#0c1715]"
                                  : "border-[#7c3330] bg-[#241313]",
                            )}
                          >
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div>
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-mono text-[11px] font-bold text-[#45e6b4]">
                                    {meta.code}
                                  </span>
                                  <span className="text-sm font-bold text-slate-50">
                                    {stage.name ?? meta.label}
                                  </span>
                                  <span className="text-[11px] text-[#718096]">{stage.stage_id}</span>
                                  {stage.executor && <Badge tone="violet">executor {stage.executor}</Badge>}
                                  {stage.skipped && <Badge>切入前略過</Badge>}
                                  {!stage.skipped && !stage.satisfied && <Badge tone="danger">上游不足</Badge>}
                                </div>
                                {stage.blocker && (
                                  <div className="mt-1 text-xs text-[#ff9a93]">{stage.blocker}</div>
                                )}
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                <Badge tone={stage.human_gate === false ? "neutral" : "warn"}>
                                  {stage.human_gate === false ? "自動核准" : "人類關卡"}
                                </Badge>
                                <Badge tone={stage.deterministic_gate ? "ok" : "neutral"}>
                                  Gate 1A {stage.deterministic_gate ? "ON" : "OFF"}
                                </Badge>
                              </div>
                            </div>

                            <div className="mt-3 grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
                              <div className="rounded-xl border border-[#1d2837] bg-[#0a0f16] p-2.5">
                                <div className="text-[10px] font-bold uppercase tracking-wider text-[#64748b]">
                                  Maker
                                </div>
                                <div className="mt-1 font-semibold text-[#9fe9d8]">
                                  {stage.role ?? "—"}
                                </div>
                                <div className="mt-1 text-[11px] text-[#7f8fa4]">
                                  模型別名：{stage.model_alias ?? "reasoning-high"}
                                </div>
                              </div>
                              <div className="rounded-xl border border-[#1d2837] bg-[#0a0f16] p-2.5">
                                <div className="text-[10px] font-bold uppercase tracking-wider text-[#64748b]">
                                  生效 Skills
                                </div>
                                <div className="mt-1 flex flex-wrap gap-1">
                                  {(stage.skills ?? []).length > 0 ? (
                                    stage.skills?.map((skill) => (
                                      <span
                                        key={skill}
                                        className="rounded-md border border-[#2a3a4e] bg-[#111a26] px-1.5 py-0.5 text-[10px] text-[#a8b8ca]"
                                      >
                                        {skill}
                                      </span>
                                    ))
                                  ) : (
                                    <span className="text-[11px] text-[#718096]">（無）</span>
                                  )}
                                </div>
                              </div>
                              <div className="rounded-xl border border-[#1d2837] bg-[#0a0f16] p-2.5">
                                <div className="text-[10px] font-bold uppercase tracking-wider text-[#64748b]">
                                  Checker
                                </div>
                                <div className="mt-1 font-semibold text-[#b7ddff]">
                                  {stage.checker_role ?? "無獨立 Checker"}
                                </div>
                                {(stage.checker_skills ?? []).length > 0 && (
                                  <div className="mt-1 flex flex-wrap gap-1">
                                    {stage.checker_skills?.map((skill) => (
                                      <span
                                        key={skill}
                                        className="rounded-md bg-[#111a26] px-1.5 py-0.5 text-[10px] text-[#8fa3b8]"
                                      >
                                        {skill}
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </div>
                              <div className="rounded-xl border border-[#1d2837] bg-[#0a0f16] p-2.5">
                                <div className="text-[10px] font-bold uppercase tracking-wider text-[#64748b]">
                                  預算上限
                                </div>
                                <div className="mt-1 text-[11px] leading-relaxed text-[#9fb0c1]">
                                  Maker {stage.max_turns ?? budget?.max_turns ?? 14} turns · Checker{" "}
                                  {stage.checker_max_turns ?? budget?.checker_max_turns ?? 10} turns
                                  <br />
                                  tokens {formatNumber(budget?.max_tokens ?? 150000)} ·{" "}
                                  {formatUsd(budget?.max_cost_usd ?? 0.5)}
                                </div>
                              </div>
                            </div>

                            <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[#7f8fa4]">
                              <span>Schema：{stage.schema ?? "—"}</span>
                              <span>Artifact：{stage.artifact ?? "—"}</span>
                              <span>Requires：{(stage.requires_contracts ?? []).join("、") || "—"}</span>
                              <span>Provides：{stage.provides ?? "—"}</span>
                            </div>
                            {stage.instructions && (
                              <details className="mt-2 text-xs text-[#8d9aad]">
                                <summary className="cursor-pointer select-none font-semibold text-[#9eacbd]">
                                  關卡指示
                                </summary>
                                <pre className="mt-2 whitespace-pre-wrap rounded-lg border border-[#1d2837] bg-[#0a0f16] p-3 font-sans text-[11px] leading-relaxed text-[#a8b8ca]">
                                  {stage.instructions}
                                </pre>
                              </details>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </CardContent>
          </Card>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button variant="secondary" onClick={() => setStep(2)}>
              <IconArrowLeft className="h-4 w-4" /> 上一步
            </Button>
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                onClick={() => setPreviewNonce((n) => n + 1)}
                loading={previewLoading}
                disabled={!tenantId || !brandId}
              >
                <IconShield className="h-4 w-4" /> 重跑預覽
              </Button>
              <Button
                onClick={() => void startLaunch()}
                loading={launching}
                disabled={!preview || previewLoading || preview.errors.length > 0}
              >
                <IconSpark className="h-4 w-4" /> 啟動執行
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const _assetLabels = ASSET_TYPE_LABELS;

export default LaunchWizardPage;
