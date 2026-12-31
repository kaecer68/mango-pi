import { useCallback, useEffect, useMemo, useState } from "react";
import type { AssetDto } from "../api";
import { api } from "../api";
import { formatUsd } from "../stageMeta";

type AssetAction = "revise" | "regenerate" | "variant";

const ACTION_LABELS: Record<AssetAction, string> = {
  revise: "修改圖片",
  regenerate: "重新生成",
  variant: "新尺寸／渠道版本",
};

const STATUS_LABELS: Record<string, string> = {
  committed: "已完成",
  completed: "已完成",
  running: "生成中",
  pending: "等待中",
  failed: "失敗",
  qa_passed: "已通過品檢",
  qa_failed: "品檢未通過",
  needs_reconcile: "待確認",
};

const QA_LABELS: Record<string, string> = {
  PASS: "通過",
  REVISE: "建議修改",
  FAIL: "不通過",
};

function statusText(value: unknown): string {
  const key = String(value ?? "");
  return STATUS_LABELS[key] ?? (key || "—");
}

function errText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function AssetGenerationPanel(props: {
  tenantId: string;
  asset: AssetDto;
  roleRef: string | null;
  onUpdated: () => void | Promise<void>;
}) {
  const { tenantId, asset, roleRef, onUpdated } = props;
  const rec = asset as Record<string, any>;
  const brandId = String(rec.brand_id ?? "");
  const campaignId = String(rec.campaign_id ?? "");
  const [action, setAction] = useState<AssetAction>("regenerate");
  const [prompt, setPrompt] = useState("");
  const [width, setWidth] = useState(String(asset.width ?? 1024));
  const [height, setHeight] = useState(String(asset.height ?? 1024));
  const [aspectRatio, setAspectRatio] = useState(String(asset.aspect_ratio ?? "1:1"));
  const [variantCount, setVariantCount] = useState("1");
  const [costCap, setCostCap] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<Record<string, any> | null>(null);
  const [planId, setPlanId] = useState<string | null>(null);
  const [result, setResult] = useState<Record<string, any> | null>(null);
  const [versions, setVersions] = useState<Array<Record<string, any>>>([]);
  const [currentVersionId, setCurrentVersionId] = useState<string | null>(null);
  const [jobs, setJobs] = useState<Array<Record<string, any>>>([]);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [compareA, setCompareA] = useState<string>("");
  const [compareB, setCompareB] = useState<string>("");
  const [refreshTick, setRefreshTick] = useState(0);

  const loadVersions = useCallback(async () => {
    if (!tenantId || !asset.id) return;
    try {
      const data = await api.getAssetVersions(tenantId, asset.id);
      setVersions(data.versions ?? []);
      setCurrentVersionId(data.current_version_id ?? null);
      setJobs(data.jobs ?? []);
      setVersionsError(null);
    } catch (caught) {
      setVersionsError(errText(caught));
    }
  }, [tenantId, asset.id]);

  useEffect(() => {
    void loadVersions();
  }, [loadVersions, refreshTick]);

  useEffect(() => {
    setPlan(null);
    setPlanId(null);
    setResult(null);
    setError(null);
    setPrompt("");
    setWidth(String(asset.width ?? 1024));
    setHeight(String(asset.height ?? 1024));
    setAspectRatio(String(asset.aspect_ratio ?? "1:1"));
    setVariantCount("1");
    setCostCap("");
    // asset identity 改變時清掉上一個 asset 的 plan/result，不沿用。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asset.id]);

  useEffect(() => {
    if (versions.length === 0) return;
    setCompareB((prev) =>
      versions.some((v) => String(v.version_id) === prev) ? prev : String(currentVersionId ?? versions[versions.length - 1]!.version_id),
    );
    setCompareA((prev) =>
      versions.some((v) => String(v.version_id) === prev)
        ? prev
        : String(versions.length > 1 ? versions[versions.length - 2]!.version_id : versions[0]!.version_id),
    );
  }, [versions, currentVersionId]);

  const scopeBase = useMemo(
    () => ({
      scopeVersion: 2,
      tenant: tenantId,
      page: "/assets",
      roleIntent: roleRef ?? undefined,
      mode: "collab",
      assetId: String(asset.id),
      writeTarget: { tenantId, brandId, campaignId },
    }),
    [tenantId, roleRef, asset.id, brandId, campaignId],
  );

  const generationParams = () => ({
    action,
    prompt: prompt.trim(),
    width: Number(width),
    height: Number(height),
    aspectRatio: aspectRatio.trim() || undefined,
    variantCount: Number(variantCount) || 1,
    costCapUsd: costCap.trim() === "" ? undefined : Number(costCap),
    currency: "USD",
  });

  const previewPlan = async () => {
    setBusy(true);
    setError(null);
    setResult(null);
    setPlan(null);
    setPlanId(null);
    try {
      const response = await api.planAssetGeneration({
        ...scopeBase,
        ...generationParams(),
      });
      setPlan(response.plan ?? null);
      setPlanId(String(response.planId ?? ""));
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setBusy(false);
    }
  };

  const executePlan = async () => {
    if (!plan || !planId) return;
    const params = generationParams();
    const requiresReconfirm = Boolean(plan.requiresReconfirmation);
    const cap = params.costCapUsd;
    if (
      requiresReconfirm &&
      (cap === undefined || cap < Number(plan.estimatedCostUsd ?? 0))
    ) {
      setError("成本超過原確認上限；請調高成本上限並重新預覽，再確認執行。");
      return;
    }
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const response = await api.executeAssetGeneration({
        ...scopeBase,
        ...params,
        planId,
        confirmed: true,
        versionId: plan.sourceVersionId,
        expectedSha256: plan.sourceSha256,
        ...(requiresReconfirm ? { reconfirmedCostLimitUsd: cap } : {}),
      });
      setResult(response);
      if (response.outcome === "committed") {
        setPlan(null);
        setPlanId(null);
      }
      setRefreshTick((value) => value + 1);
      await onUpdated();
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setBusy(false);
    }
  };

  const cancelLatest = async () => {
    const latest = [...jobs].reverse().find((job) => job.status === "generating" || job.status === "qa");
    if (!latest) return;
    try {
      await api.cancelAssetJob(tenantId, String(latest.id));
      setRefreshTick((value) => value + 1);
    } catch (caught) {
      setError(errText(caught));
    }
  };

  const versionById = (id: string) => versions.find((v) => String(v.version_id) === id) ?? null;
  const versionA = versionById(compareA);
  const versionB = versionById(compareB);
  const latestJob = jobs[jobs.length - 1] ?? null;
  const requiresReconfirm = Boolean(plan?.requiresReconfirmation);
  const capNum = costCap.trim() === "" ? null : Number(costCap);
  const capAllows = !requiresReconfirm || (capNum !== null && capNum >= Number(plan?.estimatedCostUsd ?? 0));

  return (
    <div className="card stack asset-generation-panel" data-testid="asset-generation-panel">
      <div className="between">
        <div>
          <strong>AI 影像工作</strong>
          <div className="tiny">
            版本紀錄與影像生成
          </div>
        </div>
        <span className="pill pill-purple">影像生成</span>
      </div>

      {roleRef !== "art-director" && (
        <div className="banner banner-amber" role="status">
          請先在左側選擇「美術設計」，才能使用影像生成。
        </div>
      )}

      <div className="asset-action-form">
        <label className="field">
          <span>操作</span>
          <select
            aria-label="選擇影像操作"
            value={action}
            onChange={(event) => {
              setAction(event.target.value as AssetAction);
              setPlan(null);
              setPlanId(null);
            }}
          >
            {(Object.keys(ACTION_LABELS) as AssetAction[]).map((key) => (
              <option key={key} value={key}>
                {ACTION_LABELS[key]}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>寬</span>
          <input aria-label="生成寬度" type="number" value={width} onChange={(e) => setWidth(e.target.value)} />
        </label>
        <label className="field">
          <span>高</span>
          <input aria-label="生成高度" type="number" value={height} onChange={(e) => setHeight(e.target.value)} />
        </label>
        <label className="field">
          <span>比例</span>
          <input aria-label="生成比例" value={aspectRatio} onChange={(e) => setAspectRatio(e.target.value)} />
        </label>
        <label className="field">
          <span>Variant 數</span>
          <input
            aria-label="Variant 數量"
            type="number"
            min={1}
            max={4}
            value={variantCount}
            onChange={(e) => setVariantCount(e.target.value)}
          />
        </label>
        <label className="field">
          <span>成本上限（USD）</span>
          <input
            aria-label="成本上限 USD"
            type="number"
            min={0}
            step="0.01"
            value={costCap}
            placeholder="選填"
            onChange={(e) => setCostCap(e.target.value)}
          />
        </label>
      </div>
      <div className="tiny">
        成本上限採事前估算與伺服器檢查；實際扣費以供應商回報為準，未知成本會標示待對帳。
      </div>
      <label className="field">
        <span>
          {action === "revise"
            ? "修改指示（必填）"
            : action === "regenerate"
              ? "生成提示（選填；留空沿用來源版本）"
              : "生成提示（必填）"}
        </span>
        <textarea
          aria-label="影像生成提示詞"
          rows={2}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder={
            action === "revise"
              ? "例如：保留原圖構圖與品牌色，只把標題改得更清楚、提高手機可讀性"
              : action === "regenerate"
                ? "留空會沿用來源版本的生成提示；也可輸入新的提示"
                : "描述想生成的畫面、主體、氛圍與不可出現的元素"
          }
        />
      </label>

      <div className="row" style={{ flexWrap: "wrap" }}>
        <button
          type="button"
          className="btn btn-grad btn-sm"
          onClick={() => void previewPlan()}
          disabled={busy || !prompt.trim() || roleRef !== "art-director"}
          data-asset-plan-button
        >
          {busy && !plan ? "產生計畫中…" : "預覽生成計畫"}
        </button>
        {plan && (
          <button
            type="button"
            className="btn btn-green btn-sm"
            onClick={() => void executePlan()}
            disabled={busy || !capAllows}
            data-asset-confirm-button
          >
            {busy ? "生成／QA 中…" : "確認並生成"}
          </button>
        )}
        {latestJob && (latestJob.status === "generating" || latestJob.status === "qa") && (
          <button type="button" className="btn btn-red btn-sm" onClick={() => void cancelLatest()}>
            取消最近 job（best effort）
          </button>
        )}
      </div>

      {error && (
        <div className="banner banner-red" role="alert">
          <span>{error}</span>
        </div>
      )}

      {plan && (
        <div className="asset-plan-preview" data-testid="asset-plan-preview">
          <div className="between">
            <strong>生成確認</strong>
            <span className="pill">確認後才會開始生成</span>
          </div>
          <div className="tiny">
            來源版本 v{String(plan.sourceVersionNumber)} ｜ 操作{" "}
            {ACTION_LABELS[String(plan.renderOperation) as AssetAction] ?? String(plan.renderOperation)}
          </div>
          <div className="tiny">
            尺寸 {String(plan.width)}×{String(plan.height)}
            {plan.aspectRatio ? `（${String(plan.aspectRatio)}）` : ""} ｜ 產生 {String(plan.variantCount)} 張 ｜
            預估成本 {formatUsd(Number(plan.estimatedCostUsd ?? 0))} {String(plan.currency)}
            {plan.costLimitUsd !== null && plan.costLimitUsd !== undefined
              ? ` ｜ 上限 ${formatUsd(Number(plan.costLimitUsd))}`
              : ""}
          </div>
          {requiresReconfirm && (
            <div className="banner banner-amber" role="status">
              預估成本超過原本上限；請將上方成本上限調高到至少 {formatUsd(Number(plan.estimatedCostUsd ?? 0))} 才能確認。
            </div>
          )}
        </div>
      )}

      {result && (
        <div
          className={`asset-job-result ${result.outcome === "committed" ? "ok" : "warn"}`}
          data-testid="asset-job-result"
          role="status"
        >
          <strong>生成結果：{result.outcome === "committed" ? "已完成" : statusText(result.outcome)}</strong>
          <div className="tiny">
            狀態：{statusText(result.job?.status)}
            {result.job?.qa_report?.verdict ? ` ｜ 品檢 ${QA_LABELS[String(result.job.qa_report.verdict)] ?? String(result.job.qa_report.verdict)}` : ""}
            {result.message ? ` ｜ ${String(result.message)}` : ""}
          </div>
          {Array.isArray(result.versions) && result.versions.length > 0 && (
            <div className="tiny">
              已產生版本：{result.versions.map((v: any) => `v${v.version_number}（${statusText(v.status)}）`).join("、")}
            </div>
          )}
        </div>
      )}

      <div className="stack-sm">
        <div className="between">
          <strong>版本紀錄</strong>
          <span className="tiny">{versions.length} 個版本</span>
        </div>
        {versionsError && <div className="tiny" style={{ color: "var(--red, #ff8a8a)" }}>{versionsError}</div>}
        {versions.length === 0 && <div className="tiny">尚無版本紀錄。</div>}
        <div className="asset-version-list">
          {versions.map((version) => {
            const id = String(version.version_id);
            return (
              <div
                key={id}
                className={`asset-version-row ${id === currentVersionId ? "current" : ""}`}
                data-version-id={id}
              >
                <div className="tiny">
                  <strong>v{String(version.version_number)}</strong> ｜ {statusText(version.status)} ｜{" "}
                  {ACTION_LABELS[String(version.operation) as AssetAction] ?? String(version.operation)}
                  {version.qa_report?.verdict ? ` ｜ 品檢 ${QA_LABELS[String(version.qa_report.verdict)] ?? String(version.qa_report.verdict)}` : ""}
                </div>
                <div className="tiny">{String(version.created_at ?? "")}</div>
              </div>
            );
          })}
        </div>

        {versions.length >= 2 && (
          <div className="asset-compare-grid">
            <div className="between">
              <strong>版本比較</strong>
              <div className="row">
                <select
                  aria-label="比較版本 A"
                  value={compareA}
                  onChange={(e) => setCompareA(e.target.value)}
                >
                  {versions.map((v) => (
                    <option key={String(v.version_id)} value={String(v.version_id)}>
                      v{String(v.version_number)} · {String(v.status)}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="比較版本 B"
                  value={compareB}
                  onChange={(e) => setCompareB(e.target.value)}
                >
                  {versions.map((v) => (
                    <option key={String(v.version_id)} value={String(v.version_id)}>
                      v{String(v.version_number)} · {String(v.status)}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="grid-2">
              {[
                { label: "A", version: versionA },
                { label: "B", version: versionB },
              ].map(({ label, version }) => (
                <div className="card card-sm stack" key={label}>
                  <div className="tiny">
                    {label}：{version ? `v${String(version.version_number)} · ${ACTION_LABELS[String(version.operation) as AssetAction] ?? String(version.operation)} · ${statusText(version.status)}` : "—"}
                  </div>
                  {version?.file_url && (
                    <img className="asset-compare-img" src={String(version.file_url)} alt={`version ${label}`} />
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {latestJob && (
        <div className="tiny">
          最近一次生成：{statusText(latestJob.status)}
        </div>
      )}
    </div>
  );
}
