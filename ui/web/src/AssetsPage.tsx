import { useEffect, useMemo, useState } from "react";
import type { DragEvent as ReactDragEvent } from "react";
import type { AssetDto } from "./api";
import type { AssetTreeResponse, StoryMasterTreeDto } from "../../../shared/types";
import { api } from "./api";
import { useWorkspace } from "./WorkspaceContext";
import { useRouter } from "./router";
import { roleLabel } from "./roleMeta";
import { formatDate, formatUsd, stageMeta } from "./stageMeta";
import { collectUnboundVisualAssets } from "./assetTree";
import { AssetGenerationPanel } from "./components/AssetGenerationPanel";

function startAssetDrag(event: ReactDragEvent<HTMLDivElement>, asset: AssetDto | Record<string, unknown>): void {
  const record = asset as Record<string, unknown>;
  const filePath = typeof record.file_path === "string" ? record.file_path : "";
  const label =
    (typeof record.brief_id === "string" && record.brief_id) ||
    filePath.split("/").pop() ||
    String(record.id ?? "asset");
  event.dataTransfer.effectAllowed = "copy";
  event.dataTransfer.setData(
    "application/x-mango-asset",
    JSON.stringify({
      id: record.id,
      label,
      ...(filePath ? { file_path: filePath } : {}),
      ...(typeof record.media_type === "string" ? { media_type: record.media_type } : {}),
      ...(typeof record.asset_type === "string" ? { asset_type: record.asset_type } : {}),
      ...(typeof record.campaign_id === "string" ? { campaign_id: record.campaign_id } : {}),
      ...(typeof record.brief_id === "string" ? { brief_id: record.brief_id } : {}),
      ...(typeof record.tenant_id === "string" ? { tenant_id: record.tenant_id } : {}),
    }),
  );
}

const CARRIER_LABELS: Record<string, string> = {
  social_post: "社群短貼文",
  comic_4panel: "四格漫畫兼分鏡",
  poster_copy: "海報字案",
  short_video_script: "短影音口播",
  carousel_script: "輪播腳本",
};


const ASSET_TYPE_LABELS: Record<string, string> = {
  poster: "海報",
  social_graphic: "社群圖卡",
  blog_illustration: "文章配圖",
  product_mockup: "產品示意",
  comic_4panel: "四格漫畫",
  video: "影片",
};

const ASSET_STATUS_LABELS: Record<string, string> = {
  approved: "已核准",
  rejected: "已退回",
  pending: "待審",
};

function assetTypeLabel(value: unknown): string {
  const key = String(value ?? "");
  return ASSET_TYPE_LABELS[key] ?? (key || "圖片");
}

function assetStatusLabel(value: unknown): string {
  const key = String(value ?? "");
  return ASSET_STATUS_LABELS[key] ?? (key || "待審");
}

const SPICE_LABELS: Record<string, string> = {
  safe: "穩健 Safe",
  bold: "進攻 Bold",
  wild: "破格 Wild",
};

const LENS_LABELS: Record<string, string> = {
  contrarian: "反直覺",
  practitioner: "實戰派",
  futurist: "趨勢派",
  empathy: "共情故事",
  simplifier: "極簡拆解",
};

const TRIGGER_LABELS: Record<string, string> = {
  evergreen_scene: "長青場景",
  newsjack: "時事借勢",
  audience_qa: "受眾提問",
  product_launch: "新品推廣",
};

const AXIS_LABELS: Record<string, string> = {
  product_feature: "產品功能",
  use_case: "應用場景",
  pain_anxiety: "痛點代價",
  ideology: "品牌理念",
};

const LENS_OPTIONS = ["all", "contrarian", "practitioner", "futurist", "empathy", "simplifier"];
const CARRIER_OPTIONS = ["all", "social_post", "comic_4panel", "poster_copy", "short_video_script", "carousel_script"];

function stageIdsFromLineage(asset: AssetDto): string[] {
  const found = new Set<string>();
  const inspect = (value: unknown) => {
    if (typeof value === "string") {
      const match = value.match(/S[0-7](?:[A-Z])?(?:_[A-Z_]+)?/g);
      if (match) for (const m of match) found.add(m);
    } else if (Array.isArray(value)) {
      for (const v of value) inspect(v);
    } else if (value && typeof value === "object") {
      for (const v of Object.values(value as Record<string, unknown>)) inspect(v);
    }
  };
  inspect(asset.lineage);
  inspect(asset.brief_id);
  if (found.size === 0) found.add("S6_VAULT");
  return [...found].slice(0, 4);
}

export function AssetsPage() {
  const { navigate } = useRouter();
  const {
    selectedTenantId,
    selectedRole,
    selectedRoleRef,
    selectedCampaignId,
    selectedAssetId,
    setSelectedAssetId,
    setSelectedAssetTarget,
    setSelectedCampaignId,
    setSelectedStageId,
    setHarnessRoleIntent,
    dataVersion,
  } = useWorkspace();
  const [assets, setAssets] = useState<AssetDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [typeFilter, setTypeFilter] = useState("all");
  const [onlyFive, setOnlyFive] = useState(false);
  const [commercialOnly, setCommercialOnly] = useState(false);
  const [roleFallbackNote, setRoleFallbackNote] = useState<string | null>(null);
  const [ratingAssetId, setRatingAssetId] = useState<number | null>(null);
  const [view, setView] = useState<"gallery" | "tree">("gallery");
  const [tree, setTree] = useState<AssetTreeResponse | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [treeCarrierFilter, setTreeCarrierFilter] = useState("all");
  const [treeLensFilter, setTreeLensFilter] = useState("all");
  const [assetRefreshNonce, setAssetRefreshNonce] = useState(0);

  useEffect(() => {
    setHarnessRoleIntent(selectedRoleRef);
  }, [selectedRoleRef, setHarnessRoleIntent]);

  const toggleSelectAsset = (asset: AssetDto | Record<string, unknown>) => {
    const id = String(asset.id);
    if (selectedAssetId === id) {
      setSelectedAssetId(null);
      setSelectedAssetTarget(null);
      return;
    }
    setSelectedAssetId(id);
    setSelectedAssetTarget({
      brandId: String((asset as Record<string, unknown>).brand_id ?? ""),
      campaignId: String((asset as Record<string, unknown>).campaign_id ?? ""),
    });
  };

  useEffect(() => {
    if (!selectedTenantId) {
      setAssets([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .getAssets(selectedTenantId)
      .then((list) => {
        if (!cancelled) setAssets(list);
      })
      .catch((caught) => {
        if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedTenantId, dataVersion, assetRefreshNonce]);

  useEffect(() => {
    if (!selectedTenantId) {
      setTree(null);
      return;
    }
    let cancelled = false;
    setTreeLoading(true);
    setTreeError(null);
    api
      .getAssetTree(selectedTenantId)
      .then((data) => {
        if (!cancelled) setTree(data);
      })
      .catch((caught) => {
        if (!cancelled) setTreeError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => {
        if (!cancelled) setTreeLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedTenantId, dataVersion, assetRefreshNonce]);

  const selectedAsset = useMemo(
    () => assets.find((asset) => String(asset.id) === selectedAssetId) ?? null,
    [assets, selectedAssetId],
  );

  const treeMasters = useMemo<StoryMasterTreeDto[]>(() => {
    const list = tree?.trees ?? tree?.masters ?? [];
    return list
      .filter((master) => treeLensFilter === "all" || master.perspective_lens === treeLensFilter)
      .map((master) => ({
        ...master,
        derivatives: (master.derivatives ?? []).filter(
          (derivative) =>
            treeCarrierFilter === "all" || derivative.carrier_type === treeCarrierFilter,
        ),
      }))
      .filter((master) => treeCarrierFilter === "all" || (master.derivatives ?? []).length > 0);
  }, [tree, treeCarrierFilter, treeLensFilter]);

  const unboundVisualAssets = useMemo(() => collectUnboundVisualAssets(tree), [tree]);

  const types = useMemo(() => {
    const set = new Set<string>();
    for (const asset of assets) {
      if (asset.asset_type) set.add(asset.asset_type);
    }
    return ["all", ...[...set].sort()];
  }, [assets]);

  const roleScoped = useMemo(() => {
    if (!selectedRoleRef || !selectedRole) return { active: false, list: assets, note: null as string | null };
    const matched = assets.filter((asset) => {
      const lineage = (asset.lineage ?? {}) as Record<string, unknown>;
      const refs = [lineage.role_id, lineage.role, lineage.actor, asset.generator_adapter].filter(
        (v): v is string => typeof v === "string",
      );
      return refs.some((ref) => ref === selectedRoleRef || ref === selectedRole.id);
    });
    if (matched.length === 0) {
      return {
        active: false,
        list: assets,
        note: `${roleLabel(selectedRole)} 在目前資產庫尚無產出，已自動顯示全部畫廊。`,
      };
    }
    return { active: true, list: matched, note: null };
  }, [assets, selectedRole, selectedRoleRef]);

  useEffect(() => {
    setRoleFallbackNote(roleScoped.note);
  }, [roleScoped.note]);

  const filtered = useMemo(() => {
    return roleScoped.list.filter((asset) => {
      if (typeFilter !== "all" && asset.asset_type !== typeFilter) return false;
      if (onlyFive && asset.human_score !== 5) return false;
      if (commercialOnly && !asset.commercial_cleared) return false;
      return true;
    });
  }, [roleScoped.list, typeFilter, onlyFive, commercialOnly]);

  const rate = async (asset: AssetDto, payload: { score?: number; status?: string }) => {
    if (!selectedTenantId || ratingAssetId !== null) return;
    setRatingAssetId(asset.id);
    setError(null);
    try {
      const res = await api.rateAsset(selectedTenantId, asset.id, payload);
      setAssets((list) => list.map((a) => (a.id === asset.id ? { ...a, ...res.asset } : a)));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRatingAssetId(null);
    }
  };

  const jumpLineage = (asset: AssetDto, stageId: string) => {
    if (asset.campaign_id) setSelectedCampaignId(asset.campaign_id);
    const normalized = stageId.startsWith("S6") ? "S6_VAULT" : stageId;
    setSelectedStageId(normalized);
    navigate("/verify");
  };

  const viewToggle = (
    <div className="tabs" style={{ margin: 0 }}>
      <button
        type="button"
        className={`tab-btn ${view === "gallery" ? "active" : ""}`}
        onClick={() => setView("gallery")}
      >
        畫廊
      </button>
      <button
        type="button"
        className={`tab-btn ${view === "tree" ? "active" : ""}`}
        onClick={() => setView("tree")}
      >
        素材來源
      </button>
    </div>
  );

  if (view === "tree") {
    return (
      <div className="stack">
        <div className="page-bar">
          <h1>{selectedRole ? `Assets ・ ${roleLabel(selectedRole)}` : "Assets"}</h1>
          <div className="row">
            {viewToggle}
            <span className="tiny">故事母本 → 文案 → 視覺成品</span>
          </div>
        </div>
        {treeError && <div className="banner banner-red"><span>{treeError}</span></div>}
        {treeLoading && !tree && <div className="card sub">正在載入素材來源…</div>}
        <div className="between">
          <div className="tabs" style={{ margin: 0 }}>
            {CARRIER_OPTIONS.map((kind) => (
              <button
                type="button"
                key={kind}
                className={`tab-btn ${treeCarrierFilter === kind ? "active" : ""}`}
                onClick={() => setTreeCarrierFilter(kind)}
              >
                {kind === "all" ? "全部載體" : CARRIER_LABELS[kind] ?? kind}
              </button>
            ))}
          </div>
          <div className="row">
            <span className="tiny">視角</span>
            <select
              aria-label="篩選 perspective_lens"
              value={treeLensFilter}
              onChange={(e) => setTreeLensFilter(e.target.value)}
              style={{ width: "auto" }}
            >
              {LENS_OPTIONS.map((lens) => (
                <option key={lens} value={lens}>
                  {lens === "all" ? "全部視角" : (LENS_LABELS[lens] ?? lens)}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="stack">
          {treeMasters.map((master) => {
            const key = `${String(master.campaign_id ?? "")}:${master.master_id}`;
            const derivatives = master.derivatives ?? [];
            return (
              <div className="card stack" key={key}>
                <div className="between">
                  <div className="row">
                    <strong>{master.master_id}</strong>
                    {master.spice_tier && (
                      <span className="pill">{SPICE_LABELS[master.spice_tier] ?? master.spice_tier}</span>
                    )}
                    {master.pillar && (
                      <span className="pill">
                        支柱：{master.pillar}
                      </span>
                    )}
                    {master.perspective_lens && (
                      <span className="pill">
                        視角：{LENS_LABELS[master.perspective_lens] ?? master.perspective_lens}
                      </span>
                    )}
                    {master.source_trigger && (
                      <span className="pill">
                        來源：{TRIGGER_LABELS[master.source_trigger] ?? master.source_trigger}
                      </span>
                    )}
                  </div>
                  <span className="tiny">{String(master.campaign_id ?? "")} ｜ {String(master.brand_id ?? "")}</span>
                </div>
                <div className="tiny">
                  賣法軸：{AXIS_LABELS[String(master.selling_axis ?? "")] ?? String(master.selling_axis ?? "—")} ｜ 觸發情境：{String(master.target_scene_id ?? "—")}
                  {master.variant_group ? ` ｜ 主題組：${String(master.variant_group)}` : ""}
                                  </div>
                {master.content && (
                  <div className="sub" style={{ whiteSpace: "pre-wrap", maxHeight: 150, overflowY: "auto" }}>
                    {String(master.content).slice(0, 280)}
                  </div>
                )}
                <div className="grid-2">
                  {derivatives.map((derivative, idx) => {
                    const carrier = String(derivative.carrier_type ?? "");
                    const panels = Array.isArray(derivative.panels)
                      ? (derivative.panels as Array<Record<string, unknown>>)
                      : [];
                    return (
                      <div className="card card-sm stack" key={`${String(derivative.item_id ?? idx)}-${idx}`} style={{ gap: 5 }}>
                        <div className="between">
                          <strong>{String(derivative.item_id ?? derivative.content_path ?? "derivative")}</strong>
                          <span className="pill">{CARRIER_LABELS[carrier] ?? (carrier || "文案")}</span>
                        </div>
                        <div className="tiny">
                          來源母本：{String(derivative.derived_from_master_id ?? master.master_id)} ｜ 平台：{String(derivative.platform ?? derivative.channel ?? "—")}
                          {derivative.spice_tier ? ` ｜ ${SPICE_LABELS[String(derivative.spice_tier)] ?? String(derivative.spice_tier)}` : ""}
                        </div>
                        {carrier === "comic_4panel" && panels.length === 4 && (
                          <div className="grid-2">
                            {panels.map((panel, panelIdx) => (
                              <div className="card card-sm stack" key={panelIdx} style={{ gap: 2 }}>
                                <div className="tiny">
                                  第 {String(panel.panel_no ?? panelIdx + 1)} 格 ｜ {String(panel.beat ?? "")}
                                </div>
                                <strong>{String(panel.caption ?? "")}</strong>
                                <div className="tiny">{String(panel.scene_visual ?? "")}</div>
                                <div className="sub">{String(panel.dialogue_or_vo ?? "")}</div>
                              </div>
                            ))}
                          </div>
                        )}
                        {derivative.content && (
                          <div className="sub" style={{ whiteSpace: "pre-wrap", maxHeight: 120, overflowY: "auto" }}>
                            {String(derivative.content).slice(0, 220)}
                          </div>
                        )}
                        <div className="tiny inline-code">{String(derivative.content_path ?? "")}</div>
                      </div>
                    );
                  })}
                  {derivatives.length === 0 && (
                    <div className="sub">此母本尚無符合篩選條件的派生資產。</div>
                  )}
                </div>
                {Array.isArray(master.visual_assets) && master.visual_assets.length > 0 && (
                  <div className="stack-sm">
                    <span className="block-tag">視覺成品</span>
                    {master.visual_assets.map((asset, idx) => (
                      <div className="tiny inline-code" key={`${String(asset.id ?? idx)}-${idx}`}>
                        {String(asset.file_path ?? "")} ｜ {String(asset.status ?? "")} ｜ 分數 {String(asset.human_score ?? "—")}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
          {unboundVisualAssets.length > 0 && (
            <div className="card stack">
              <div className="between">
                <div className="row">
                  <strong>尚未綁定的圖片</strong>
                  <span className="pill pill-amber">待處理</span>
                </div>
                <span className="tiny">共 {unboundVisualAssets.length} 筆</span>
              </div>
              <div className="sub">
                這些圖片尚未對應到故事母本，先暫存在這裡。
              </div>
              <div className="grid-2">
                {unboundVisualAssets.map((asset, idx) => {
                  const filePath = String(asset.file_path ?? "");
                  const imageUrl = selectedTenantId && filePath ? api.assetFileUrl(selectedTenantId, filePath) : "";
                  const isVideo = typeof asset.media_type === "string" && asset.media_type.startsWith("video/");
                  const label = String(asset.brief_id ?? "") || filePath.split("/").pop() || `asset ${idx + 1}`;
                  return (
                    <div
                      className={`card card-sm stack asset-card-draggable ${selectedAssetId === String(asset.id) ? "asset-card-selected" : ""}`}
                      key={`${String(asset.id ?? filePath)}-${idx}`}
                      style={{ gap: 8 }}
                      draggable
                      data-asset-id={String(asset.id)}
                      title="拖曳到右側 AI 工作區，指定要交給 AI 助理處理的資產"
                      onDragStart={(event) => startAssetDrag(event, asset)}
                    >
                      {isVideo ? (
                        <video className="asset-card-img" src={imageUrl} controls preload="metadata" />
                      ) : (
                        <img className="asset-card-img" src={imageUrl} alt={label} loading="lazy" />
                      )}
                      <div className="between">
                        <div style={{ minWidth: 0 }}>
                          <strong>{label}</strong>
                          <div className="tiny">
                            類型：{String(asset.asset_type ?? "圖片")} ｜ 分數：{asset.human_score ?? "—"}
                          </div>
                          <div className="tiny">專案：{String(asset.campaign_id ?? "—")}</div>
                        </div>
                        <span className="pill pill-amber">待處理</span>
                      </div>
                      <button
                        type="button"
                        className={`btn btn-sm ${selectedAssetId === String(asset.id) ? "btn-green" : ""}`}
                        aria-pressed={selectedAssetId === String(asset.id)}
                        data-asset-select={String(asset.id)}
                        onClick={() => toggleSelectAsset(asset)}
                      >
                        {selectedAssetId === String(asset.id) ? "已指定給 AI 助理" : "指定給 AI 助理"}
                      </button>
                      <details className="tiny"><summary>技術資訊</summary><div className="inline-code">{filePath}</div></details>
                      <div className="tiny">尚未綁定故事母本</div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          {!treeLoading && treeMasters.length === 0 && (
            <div className="card empty-card">
              <div>目前尚無故事母本或符合篩選條件的派生資產。</div>
              <div className="sub">文案階段產生故事母本後，對應內容會顯示在這裡。</div>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="page-bar">
        <h1>{selectedRole ? `Assets ・ ${roleLabel(selectedRole)}` : "Assets"}</h1>
        <div className="row">
          {viewToggle}
          <span className="tiny">拖曳卡片到右側 AI 工作區可指定目標</span>
        </div>
      </div>

      {roleFallbackNote && <div className="banner banner-amber"><span>{roleFallbackNote}</span></div>}
      {error && <div className="banner banner-red"><span>{error}</span></div>}
      {loading && assets.length === 0 && <div className="card sub">正在載入素材庫…</div>}

      <div className="between">
        <div className="tabs" style={{ margin: 0 }}>
          {types.map((type) => (
            <button
              type="button"
              key={type}
              className={`tab-btn ${typeFilter === type ? "active" : ""}`}
              onClick={() => setTypeFilter(type)}
            >
              {type === "all" ? "全部" : assetTypeLabel(type)}
            </button>
          ))}
        </div>
        <div className="row">
          <button
            type="button"
            className={`btn btn-sm ${onlyFive ? "btn-amber" : ""}`}
            onClick={() => setOnlyFive((v) => !v)}
          >
            {onlyFive ? "★ 僅看 5 星" : "☆ 僅看 5 星"}
          </button>
          <button
            type="button"
            className={`btn btn-sm ${commercialOnly ? "btn-green" : ""}`}
            onClick={() => setCommercialOnly((v) => !v)}
          >
            {commercialOnly ? "✓ 僅看授權已清" : "僅看授權已清"}
          </button>
        </div>
      </div>

      {selectedAsset && selectedTenantId && (
        <AssetGenerationPanel
          tenantId={selectedTenantId}
          asset={selectedAsset}
          roleRef={selectedRoleRef}
          onUpdated={() => {
            setAssetRefreshNonce((value) => value + 1);
          }}
        />
      )}

      <div className="grid-2">
        {filtered.map((asset) => {
          const lineageStages = stageIdsFromLineage(asset);
          const imageUrl = selectedTenantId ? api.assetFileUrl(selectedTenantId, asset.file_path) : "";
          const isVideo = asset.media_type?.startsWith("video/");
          return (
            <div
              className={`card card-sm stack asset-card-draggable ${selectedAssetId === String(asset.id) ? "asset-card-selected" : ""}`}
              key={asset.id}
              style={{ gap: 8 }}
              draggable
              data-asset-id={String(asset.id)}
              title="拖曳到右側 AI 工作區，指定要交給 AI 助理處理的資產"
              onDragStart={(event) => startAssetDrag(event, asset)}
            >
              <div className="between">
                <div className="lineage-mini">
                  {lineageStages.map((sid, idx) => (
                    <span key={sid} style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                      {idx > 0 && <span style={{ color: "var(--ink-muted)", fontSize: 11 }}>›</span>}
                      <button
                        type="button"
                        className="lineage-dot ok"
                        title={`查看 ${stageMeta(sid).short}`}
                        onClick={() => jumpLineage(asset, sid)}
                      >
                        {stageMeta(sid).short}✓
                      </button>
                    </span>
                  ))}
                </div>
                <span className={`pill ${asset.commercial_cleared ? "pill-green" : "pill-amber"}`}>
                  {asset.commercial_cleared ? "授權已清" : "授權待確認"}
                </span>
              </div>
              <button
                type="button"
                className={`btn btn-sm ${selectedAssetId === String(asset.id) ? "btn-green" : ""}`}
                aria-pressed={selectedAssetId === String(asset.id)}
                data-asset-select={String(asset.id)}
                onClick={() => toggleSelectAsset(asset)}
              >
                {selectedAssetId === String(asset.id) ? "已指定給 AI 助理" : "指定給 AI 助理"}
              </button>

              {isVideo ? (
                <video className="asset-card-img" src={imageUrl} controls preload="metadata" />
              ) : (
                <img className="asset-card-img" src={imageUrl} alt={asset.brief_id || asset.sha256.slice(0, 8)} loading="lazy" />
              )}

              <div className="between">
                <div style={{ minWidth: 0 }}>
                  <strong>{asset.brief_id || asset.file_path.split("/").pop()}</strong>
                  <div className="tiny">
                    {asset.brand_id} ｜ {assetTypeLabel(asset.asset_type)} ｜ {asset.aspect_ratio || "—"}
                  </div>
                  <div className="tiny">
                    授權：{asset.license_type === "ofl_font" ? "OFL 字體" : asset.license_type} ｜ 分數：{asset.human_score ?? "—"} ｜ {formatDate(asset.created_at)}
                  </div>
                </div>
                <span className="pill">{assetStatusLabel(asset.status)}</span>
              </div>

              <div className="row">
                {[1, 2, 3, 4, 5].map((score) => (
                  <button
                    type="button"
                    key={score}
                    className={`btn btn-sm ${asset.human_score === score ? "btn-amber" : ""}`}
                    style={{ padding: "3px 7px" }}
                    onClick={() => void rate(asset, { score })}
                    disabled={ratingAssetId === asset.id}
                    aria-label={`評分 ${score} 星`}
                  >
                    {"★".repeat(score)}
                  </button>
                ))}
                <button type="button" className="btn btn-green btn-sm" onClick={() => void rate(asset, { status: "approved" })} disabled={ratingAssetId === asset.id}>
                  核准
                </button>
                <button type="button" className="btn btn-red btn-sm" onClick={() => void rate(asset, { status: "rejected" })} disabled={ratingAssetId === asset.id}>
                  退回
                </button>
                <button type="button" className="btn btn-sm" onClick={() => jumpLineage(asset, lineageStages[0] ?? "S6_VAULT")}>
                  查看來源
                </button>
              </div>
              <details className="tiny"><summary>技術資訊</summary><div className="inline-code">sha256 {asset.sha256.slice(0, 16)}… ｜ {asset.file_path}</div></details>
            </div>
          );
        })}
        {!loading && filtered.length === 0 && (
          <div className="card empty-card" style={{ gridColumn: "1 / -1" }}>
            <div>目前篩選條件下尚無素材。</div>
            <div className="sub">完成 Verify 的視覺與入庫關卡後，成品會自動出現在這裡。</div>
            <button type="button" className="btn btn-grad" onClick={() => navigate("/verify")}>
              前往 Verify →
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
