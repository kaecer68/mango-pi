import type { ReactNode } from "react";
import type { StageDetail } from "../../../shared/types";
import {
  ASSET_TYPE_LABELS,
  AXIS_LABELS,
  channelLabel,
} from "./stageMeta";
import {
  Badge,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  InfoBanner,
  MarkdownPreview,
  cn,
} from "./ui";
import {
  IconAlert,
  IconCheck,
  IconExternal,
  IconFolder,
  IconImage,
  IconShield,
  IconSpark,
} from "./icons";

function pickReportDraft(stage: StageDetail, reportPath?: unknown) {
  const drafts = stage.drafts ?? [];
  if (typeof reportPath === "string") {
    const exact = drafts.find((draft) => draft.path === reportPath);
    if (exact) return exact;
  }
  return drafts[0] ?? null;
}

function ListBlock({ items, empty = "（無）" }: { items: unknown[]; empty?: string }) {
  const values = items.filter((item) => item !== undefined && item !== null);
  if (values.length === 0) return <span className="text-xs text-[#718096]">{empty}</span>;
  return (
    <ul className="space-y-1.5 text-xs leading-relaxed text-[#cbd7e2]">
      {values.map((item, index) => (
        <li key={index} className="flex gap-2">
          <span className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-[#45e6b4]" />
          <span>{typeof item === "string" ? item : JSON.stringify(item)}</span>
        </li>
      ))}
    </ul>
  );
}

function ReportSection({ stage, reportPath }: { stage: StageDetail; reportPath?: unknown }) {
  const draft = pickReportDraft(stage, reportPath);
  if (!draft) return null;
  return (
    <Card>
      <CardHeader className="py-3">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="text-sm">完整報告</CardTitle>
          <span className="font-mono text-[10px] text-[#718096]">{draft.path}</span>
        </div>
      </CardHeader>
      <CardContent className="max-h-[520px] overflow-y-auto border-t border-[#1a2432] pt-4">
        <MarkdownPreview content={draft.content} />
      </CardContent>
    </Card>
  );
}

export function S0CatalogView({
  stage,
  selectedProductId,
  onSelectProduct,
}: {
  stage: StageDetail;
  selectedProductId?: string;
  onSelectProduct: (productId: string) => void;
}) {
  const artifact = (stage.artifact ?? {}) as Record<string, unknown>;
  const siteAudit = (artifact.site_audit ?? {}) as Record<string, unknown>;
  const products = Array.isArray(artifact.products)
    ? (artifact.products as Array<Record<string, unknown>>)
    : [];
  const selected =
    selectedProductId ??
    (typeof artifact.selected_product_id === "string" ? artifact.selected_product_id : "");
  const issues = Array.isArray(siteAudit.issues) ? siteAudit.issues : [];
  const files = Array.isArray(siteAudit.files_checked) ? siteAudit.files_checked : [];

  return (
    <div className="space-y-3">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-2">
                <IconFolder className="h-4 w-4 text-[#45e6b4]" /> 網站健檢報告
              </CardTitle>
              <div className="mt-1 break-all text-xs text-[#8bc9ff]">
                {typeof artifact.site_url === "string" ? artifact.site_url : "（未提供網址）"}
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {typeof siteAudit.pages_sampled === "number" && (
                <Badge tone="info">抽樣 {siteAudit.pages_sampled} 頁</Badge>
              )}
              {files.length > 0 && <Badge tone="outline">{files.length} 個站點檔</Badge>}
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {typeof siteAudit.summary === "string" && siteAudit.summary && (
            <p className="text-sm leading-relaxed text-[#cbd7e2]">{siteAudit.summary}</p>
          )}
          {files.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {files.map((file, index) => (
                <span
                  key={index}
                  className="rounded-md border border-[#2a3a4e] bg-[#111a26] px-2 py-0.5 font-mono text-[10px] text-[#a8b8ca]"
                >
                  {String(file)}
                </span>
              ))}
            </div>
          )}
          {issues.length > 0 ? (
            <div className="space-y-1.5">
              {issues.map((issue, index) => (
                <div
                  key={index}
                  className="rounded-lg border border-[#4a3c1d] bg-[#221b0c] px-3 py-2 text-xs text-[#ebc878]"
                >
                  {typeof issue === "string" ? issue : JSON.stringify(issue)}
                </div>
              ))}
            </div>
          ) : (
            <InfoBanner tone="ok" title="健檢未列出異常" icon={<IconCheck className="h-4 w-4" />}>
              站點抽樣檢查完成，無額外異常項目。
            </InfoBanner>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2">
              <IconImage className="h-4 w-4 text-[#b795ff]" /> 多產品清單與目標產品確認
            </CardTitle>
            <Badge tone="outline">共 {products.length} 個產品</Badge>
          </div>
          <p className="mt-1 text-xs text-[#8d9aad]">
            點選卡片設定本次目標產品；按右側「核准」時會一併送出 selected_product_id。
          </p>
        </CardHeader>
        <CardContent>
          {products.length === 0 ? (
            <EmptyState title="尚未盤點出產品" description="S0 artifact 中沒有 products[] 清單。" />
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {products.map((product) => {
                const productId = String(product.product_id ?? "");
                const active = selected === productId;
                const urls = Array.isArray(product.source_urls) ? product.source_urls : [];
                return (
                  <button
                    key={productId}
                    type="button"
                    onClick={() => onSelectProduct(productId)}
                    className={cn(
                      "rounded-2xl border p-4 text-left transition-all",
                      active
                        ? "border-[#45e6b4] bg-[#0e2520] shadow-[0_0_0_1px_rgba(69,230,180,0.22)]"
                        : "border-[#263345] bg-[#0b1017] hover:border-[#3a4f66]",
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-slate-50">
                            {String(product.name ?? productId)}
                          </span>
                          {active && <Badge tone="ok">本次目標</Badge>}
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-[#7f8fa4]">{productId}</div>
                      </div>
                      <span
                        className={cn(
                          "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border",
                          active
                            ? "border-[#45e6b4] bg-[#45e6b4] text-[#04241b]"
                            : "border-[#35465b] text-transparent",
                        )}
                      >
                        <IconCheck className="h-3 w-3" />
                      </span>
                    </div>
                    {typeof product.category === "string" && (
                      <div className="mt-2">
                        <Badge tone="info">{product.category}</Badge>
                      </div>
                    )}
                    {typeof product.description === "string" && (
                      <p className="mt-2 text-xs leading-relaxed text-[#9fb0c1]">
                        {product.description}
                      </p>
                    )}
                    {urls.length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {urls.slice(0, 3).map((url, index) => (
                          <span
                            key={index}
                            className="truncate rounded-md bg-[#111a26] px-1.5 py-0.5 text-[10px] text-[#7fb7dd]"
                          >
                            {String(url)}
                          </span>
                        ))}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
      <ReportSection stage={stage} reportPath={artifact.report_path} />
    </div>
  );
}

export function S1AMacroView({ stage }: { stage: StageDetail }) {
  const artifact = (stage.artifact ?? {}) as Record<string, unknown>;
  const competitors = Array.isArray(artifact.competitors)
    ? (artifact.competitors as Array<Record<string, unknown>>)
    : [];
  const swot = (artifact.swot ?? {}) as Record<string, unknown>;
  const gaps = Array.isArray(artifact.gaps) ? artifact.gaps : [];
  const quads = [
    { key: "strengths", label: "Strengths 優勢", tone: "border-[#1f6f5b] bg-[#0b241f] text-[#9fe9d8]" },
    { key: "weaknesses", label: "Weaknesses 弱勢", tone: "border-[#7c3330] bg-[#281313] text-[#ffb0aa]" },
    { key: "opportunities", label: "Opportunities 機會", tone: "border-[#2a5575] bg-[#0d2131] text-[#b7ddff]" },
    { key: "threats", label: "Threats 威脅", tone: "border-[#5b478b] bg-[#1a1430] text-[#d7c6ff]" },
  ];

  return (
    <div className="space-y-3">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <IconSpark className="h-4 w-4 text-[#45e6b4]" /> 市場摘要
          </CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm leading-relaxed text-[#d5e0eb]">
            {typeof artifact.market_summary === "string" && artifact.market_summary
              ? artifact.market_summary
              : "（尚未提供市場摘要）"}
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">競品矩陣</CardTitle>
        </CardHeader>
        <CardContent>
          {competitors.length === 0 ? (
            <span className="text-xs text-[#718096]">（無競品資料）</span>
          ) : (
            <div className="grid gap-2 md:grid-cols-2">
              {competitors.map((competitor, index) => {
                const entries = Object.entries(competitor);
                return (
                  <div key={index} className="rounded-xl border border-[#223040] bg-[#0a0f16] p-3">
                    {entries.map(([key, value]) => (
                      <div key={key} className="text-xs leading-relaxed">
                        <span className="text-[#64748b]">{key}：</span>
                        <span className="text-[#cbd7e2]">
                          {Array.isArray(value) ? value.join("、") : String(value)}
                        </span>
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <div className="grid gap-3 md:grid-cols-2">
        {quads.map((quad) => {
          const values = Array.isArray(swot[quad.key]) ? (swot[quad.key] as unknown[]) : [];
          return (
            <div key={quad.key} className={cn("rounded-2xl border p-4", quad.tone)}>
              <div className="text-xs font-bold">{quad.label}</div>
              <div className="mt-2">
                <ListBlock items={values} />
              </div>
            </div>
          );
        })}
      </div>

      {gaps.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">市場缺口</CardTitle>
          </CardHeader>
          <CardContent>
            <ListBlock items={gaps} />
          </CardContent>
        </Card>
      )}
      <ReportSection stage={stage} reportPath={artifact.report_path} />
    </div>
  );
}

export function S1BProductView({ stage }: { stage: StageDetail }) {
  const artifact = (stage.artifact ?? {}) as Record<string, unknown>;
  const primary = String(artifact.primary_axis ?? "");
  const secondary = String(artifact.secondary_axis ?? "");
  const valueProps = Array.isArray(artifact.value_props) ? artifact.value_props : [];
  const proofPoints = Array.isArray(artifact.proof_points) ? artifact.proof_points : [];
  return (
    <div className="space-y-3">
      <Card className="border-[#1f3b35] bg-[linear-gradient(135deg,#0b1c18,#0a1017)]">
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="ok">主軸 {AXIS_LABELS[primary] ?? primary ?? "—"}</Badge>
            <Badge tone="info">副軸 {AXIS_LABELS[secondary] ?? secondary ?? "—"}</Badge>
            {typeof artifact.product_id === "string" && (
              <span className="font-mono text-[10px] text-[#7f8fa4]">{artifact.product_id}</span>
            )}
          </div>
          <div className="mt-3 text-lg font-extrabold leading-relaxed text-slate-50">
            {typeof artifact.positioning_statement === "string"
              ? artifact.positioning_statement
              : "（尚未提供定位陳述）"}
          </div>
        </CardHeader>
      </Card>

      <div className="grid gap-3 md:grid-cols-2">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">目標客群</CardTitle>
          </CardHeader>
          <CardContent className="text-xs leading-relaxed text-[#cbd7e2]">
            {typeof artifact.target_segment === "string" ? artifact.target_segment : "—"}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">反人設</CardTitle>
          </CardHeader>
          <CardContent className="text-xs leading-relaxed text-[#ffb0aa]">
            {typeof artifact.anti_persona === "string" ? artifact.anti_persona : "—"}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">價值主張</CardTitle>
          </CardHeader>
          <CardContent>
            <ListBlock items={valueProps} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">證據點</CardTitle>
          </CardHeader>
          <CardContent>
            <ListBlock items={proofPoints} />
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">CTA 與轉換路徑</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2 text-xs">
          {typeof artifact.cta_primary === "string" && artifact.cta_primary && (
            <a
              href={artifact.cta_primary}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#2a5575] bg-[#0d2131] px-3 py-2 text-[#8bc9ff] no-underline hover:border-[#62b6ff]"
            >
              主 CTA <IconExternal className="h-3 w-3" />
            </a>
          )}
          {typeof artifact.cta_secondary === "string" && artifact.cta_secondary && (
            <a
              href={artifact.cta_secondary}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#2b394b] bg-[#111a26] px-3 py-2 text-[#a8b8ca] no-underline hover:border-[#45e6b4]"
            >
              副 CTA <IconExternal className="h-3 w-3" />
            </a>
          )}
        </CardContent>
      </Card>
      <ReportSection stage={stage} reportPath={artifact.report_path} />
    </div>
  );
}

export function S2StrategyView({
  stage,
  blockedChannels = [],
}: {
  stage: StageDetail;
  blockedChannels?: string[];
}) {
  const artifact = (stage.artifact ?? {}) as Record<string, unknown>;
  const funnel = Array.isArray(artifact.funnel_stages) ? artifact.funnel_stages : [];
  const channels = Array.isArray(artifact.channels)
    ? (artifact.channels as Array<Record<string, unknown>>)
    : [];
  const assets = Array.isArray(artifact.assets)
    ? (artifact.assets as Array<Record<string, unknown>>)
    : [];
  return (
    <div className="space-y-3">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <IconFolder className="h-4 w-4 text-[#45e6b4]" /> AARRR 路徑
          </CardTitle>
        </CardHeader>
        <CardContent>
          {funnel.length === 0 ? (
            <span className="text-xs text-[#718096]">（無漏斗階段）</span>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {funnel.map((item, index) => (
                <div key={index} className="flex items-center gap-2">
                  <div className="rounded-xl border border-[#2a5575] bg-[#0d2131] px-3 py-2 text-xs font-semibold text-[#b7ddff]">
                    {String(item)}
                  </div>
                  {index < funnel.length - 1 && <span className="text-[#4a617a]">→</span>}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">渠道 × 場景矩陣</CardTitle>
        </CardHeader>
        <CardContent>
          {channels.length === 0 ? (
            <span className="text-xs text-[#718096]">（無渠道矩陣）</span>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[420px] border-collapse text-xs">
                <thead>
                  <tr className="border-b border-[#243143] text-left text-[10px] uppercase tracking-wider text-[#718096]">
                    <th className="py-2 pr-3 font-semibold">渠道</th>
                    <th className="py-2 font-semibold">場景</th>
                  </tr>
                </thead>
                <tbody>
                  {channels.map((row, index) => {
                    const channel = String(row.channel ?? "");
                    const blocked = blockedChannels.includes(channel);
                    return (
                      <tr key={index} className="border-b border-[#1a2432]">
                        <td className="py-2.5 pr-3 align-top">
                          <Badge tone={blocked ? "danger" : "info"}>{channelLabel(channel)}</Badge>
                        </td>
                        <td className="py-2.5 align-top leading-relaxed text-[#cbd7e2]">
                          {String(row.scene ?? row.note ?? "—")}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {blockedChannels.length > 0 && (
        <InfoBanner tone="warn" title="本季禁發渠道（不得規劃）" icon={<IconAlert className="h-4 w-4" />}>
          <div className="mt-1 flex flex-wrap gap-1.5">
            {blockedChannels.map((channel) => (
              <span
                key={channel}
                className="rounded-md border border-[#71551e] bg-[#2b210d] px-2 py-0.5 text-[11px] font-semibold text-[#f5c45e]"
              >
                {channelLabel(channel)}
              </span>
            ))}
          </div>
        </InfoBanner>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">素材分流清單</CardTitle>
        </CardHeader>
        <CardContent>
          {assets.length === 0 ? (
            <span className="text-xs text-[#718096]">（無素材分流）</span>
          ) : (
            <div className="flex flex-wrap gap-2">
              {assets.map((asset, index) => (
                <div
                  key={index}
                  className="inline-flex items-center gap-2 rounded-xl border border-[#223040] bg-[#0a0f16] px-3 py-1.5 text-xs text-[#cbd7e2]"
                >
                  <Badge tone="violet">{String(asset.type ?? "asset")}</Badge>
                  <span>{channelLabel(String(asset.channel ?? ""))}</span>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
      <ReportSection stage={stage} reportPath={artifact.report_path} />
    </div>
  );
}

export function ProductionSummaryView({
  stage,
  tenant,
  brand,
  campId,
  kind,
}: {
  stage: StageDetail;
  tenant: string;
  brand: string;
  campId: string;
  kind: "S5_PRODUCTION" | "S6_VAULT";
}) {
  const artifact = (stage.artifact ?? {}) as Record<string, unknown>;
  const items = Array.isArray(artifact.items)
    ? (artifact.items as Array<Record<string, unknown>>)
    : [];
  const vaultRecords = Array.isArray(artifact.vault_records)
    ? (artifact.vault_records as Array<Record<string, unknown>>)
    : [];
  const rows = kind === "S6_VAULT" && vaultRecords.length > 0 ? vaultRecords : items;
  return (
    <div className="space-y-3">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2">
              <IconImage className="h-4 w-4 text-[#45e6b4]" />
              {kind === "S5_PRODUCTION" ? "渲染與視覺品檢摘要" : "入庫與血緣摘要"}
            </CardTitle>
            <Badge tone="violet">M4C 收編</Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap gap-2 text-xs">
            <Badge tone="outline">階段狀態 {stage.status}</Badge>
            <Badge tone="outline">{rows.length} 個項目</Badge>
            {typeof artifact.estimated_total_usd === "number" && (
              <Badge tone="info">估算 US${artifact.estimated_total_usd.toFixed(4)}</Badge>
            )}
          </div>
          {rows.length === 0 ? (
            <EmptyState
              title="尚無渲染 / 入庫項目"
              description="完整畫廊與素材評分將於 M4C 收編進控制中心；目前可先開啟既有 SSR 畫廊與素材庫。"
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] border-collapse text-xs">
                <thead>
                  <tr className="border-b border-[#243143] text-left text-[10px] uppercase tracking-wider text-[#718096]">
                    <th className="py-2 pr-3">brief_id</th>
                    <th className="py-2 pr-3">素材類型</th>
                    <th className="py-2 pr-3">策略 / 狀態</th>
                    <th className="py-2">檔案 / asset</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row, index) => (
                    <tr key={index} className="border-b border-[#1a2432] align-top">
                      <td className="py-2.5 pr-3 font-mono text-[11px] text-[#9fe9d8]">
                        {String(row.brief_id ?? "—")}
                      </td>
                      <td className="py-2.5 pr-3 text-[#cbd7e2]">
                        {ASSET_TYPE_LABELS[String(row.asset_type ?? "")] ?? String(row.asset_type ?? "—")}
                      </td>
                      <td className="py-2.5 pr-3 text-[#cbd7e2]">
                        {String(row.final_strategy ?? row.status ?? row.vlm_verdict ?? "—")}
                      </td>
                      <td className="py-2.5 break-all font-mono text-[10px] text-[#8d9aad]">
                        {String(row.final_path ?? row.file_path ?? row.asset_id ?? "—")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">既有檢視入口（M4C 收編前）</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          <a
            href={`/campaigns/${encodeURIComponent(tenant)}/${encodeURIComponent(brand)}/${encodeURIComponent(campId)}/gallery`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-2 rounded-xl border border-[#2a5575] bg-[#0d2131] px-3 py-2 text-xs font-semibold text-[#8bc9ff] no-underline hover:border-[#62b6ff]"
          >
            <IconImage className="h-3.5 w-3.5" /> 開啟既有畫廊
            <IconExternal className="h-3 w-3" />
          </a>
          <a
            href={`/assets/${encodeURIComponent(tenant)}`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-2 rounded-xl border border-[#2b394b] bg-[#111a26] px-3 py-2 text-xs font-semibold text-[#a8b8ca] no-underline hover:border-[#45e6b4]"
          >
            <IconFolder className="h-3.5 w-3.5" /> 開啟素材庫
            <IconExternal className="h-3 w-3" />
          </a>
          <span className="inline-flex items-center gap-1 text-[11px] text-[#718096]">
            <IconSpark className="h-3.5 w-3.5" /> 完整畫廊、VLM 細節與素材評分將於 M4C 收編進 React 控制中心
          </span>
        </CardContent>
      </Card>
    </div>
  );
}

export function GenericStageView({ stage }: { stage: StageDetail }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm">Artifact 原始內容</CardTitle>
      </CardHeader>
      <CardContent>
        <pre className="max-h-[560px] overflow-auto whitespace-pre-wrap rounded-xl border border-[#223040] bg-[#0a0f16] p-3 font-mono text-[11px] leading-relaxed text-[#b7c7d8]">
          {JSON.stringify(stage.artifact ?? null, null, 2)}
        </pre>
      </CardContent>
    </Card>
  );
}
