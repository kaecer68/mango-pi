import { useEffect, useMemo, useState } from "react";
import type { AssetDto } from "./api";
import { api } from "./api";
import { useWorkspace } from "./WorkspaceContext";
import { useRouter } from "./router";
import { roleLabel } from "./roleMeta";
import { formatDate, formatUsd } from "./stageMeta";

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
    setSelectedCampaignId,
    setSelectedStageId,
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
  }, [selectedTenantId, dataVersion]);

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

  return (
    <div className="stack">
      <div className="page-bar">
        <h1>{selectedRole ? `Assets ・ ${roleLabel(selectedRole)}` : "Assets"}</h1>
        <div className="row">
          <span className="tiny">真實素材庫（catalog.db）</span>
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
              {type === "all" ? "全部" : type}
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

      <div className="grid-2">
        {filtered.map((asset) => {
          const lineageStages = stageIdsFromLineage(asset);
          const imageUrl = selectedTenantId ? api.assetFileUrl(selectedTenantId, asset.file_path) : "";
          const isVideo = asset.media_type?.startsWith("video/");
          return (
            <div className="card card-sm stack" key={asset.id} style={{ gap: 8 }}>
              <div className="between">
                <div className="lineage-mini">
                  {lineageStages.map((sid, idx) => (
                    <span key={sid} style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                      {idx > 0 && <span style={{ color: "var(--ink-muted)", fontSize: 11 }}>›</span>}
                      <button
                        type="button"
                        className="lineage-dot ok"
                        title={`開啟 Verify ${sid}`}
                        onClick={() => jumpLineage(asset, sid)}
                      >
                        {sid.split("_")[0]}✓
                      </button>
                    </span>
                  ))}
                </div>
                <span className={`pill ${asset.commercial_cleared ? "pill-green" : "pill-amber"}`}>
                  {asset.commercial_cleared ? "授權已清" : "授權待確認"}
                </span>
              </div>

              {isVideo ? (
                <video className="asset-card-img" src={imageUrl} controls preload="metadata" />
              ) : (
                <img className="asset-card-img" src={imageUrl} alt={asset.brief_id || asset.sha256.slice(0, 8)} loading="lazy" />
              )}

              <div className="between">
                <div style={{ minWidth: 0 }}>
                  <strong>{asset.brief_id || asset.file_path.split("/").pop()}</strong>
                  <div className="tiny">
                    {asset.brand_id} ｜ {asset.asset_type || "asset"} ｜ {asset.aspect_ratio || "—"}
                  </div>
                  <div className="tiny">
                    授權：{asset.license_type} ｜ 分數：{asset.human_score ?? "—"} ｜ {formatDate(asset.created_at)}
                  </div>
                </div>
                <span className="pill">{asset.status}</span>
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
                  回節點
                </button>
              </div>
              <div className="tiny inline-code">sha256 {asset.sha256.slice(0, 16)}… ｜ {asset.file_path}</div>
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
