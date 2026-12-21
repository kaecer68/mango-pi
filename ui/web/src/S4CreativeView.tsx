import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { ArtBriefItemDto, StageDetail } from "../../../shared/types";
import { ApiError, api, gateChecksOf, gateVerdictOf } from "./api";
import {
  ACCENT_VARIANT_LABELS,
  ALIGNMENT_LABELS,
  ASSET_TYPE_LABELS,
  AXIS_LABELS,
  BADGE_POSITION_LABELS,
  LAYOUT_FAMILY_LABELS,
  RENDER_STRATEGY_LABELS,
  SURFACE_STYLE_LABELS,
} from "./stageMeta";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  ErrorState,
  Field,
  InfoBanner,
  Input,
  MarkdownPreview,
  VerdictBadge,
  cn,
} from "./ui";
import {
  IconAlert,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconImage,
  IconLock,
  IconPen,
  IconRefresh,
  IconShield,
  IconSpark,
} from "./icons";

interface CardEdit {
  enabled: boolean;
  headline: string;
  subheadline: string;
  ctaBadge: string;
  showLogo: boolean;
}

interface CardFeedback {
  tone: "ok" | "danger" | "warn" | "info";
  message: string;
  detail?: unknown;
}

function editFromItem(item: ArtBriefItemDto): CardEdit {
  const overlay = (item.typography_overlay ?? {}) as Record<string, unknown>;
  return {
    enabled: overlay.enabled !== false,
    headline: typeof overlay.headline === "string" ? overlay.headline : "",
    subheadline: typeof overlay.subheadline === "string" ? overlay.subheadline : "",
    ctaBadge: typeof overlay.cta_badge === "string" ? overlay.cta_badge : "",
    showLogo: overlay.show_logo === true,
  };
}

function isEditDirty(item: ArtBriefItemDto, edit: CardEdit): boolean {
  const base = editFromItem(item);
  return (
    base.enabled !== edit.enabled ||
    base.headline !== edit.headline ||
    base.subheadline !== edit.subheadline ||
    base.ctaBadge !== edit.ctaBadge ||
    base.showLogo !== edit.showLogo
  );
}

function gateViolations(detail: unknown): Array<{ severity?: string; message?: string; evidence?: string; path?: string }> {
  return gateChecksOf(detail).filter(
    (check) => check.severity === "BLOCK" || check.severity === "WARN",
  );
}

function MiniPosterPreview({ item, edit }: { item: ArtBriefItemDto; edit: CardEdit }) {
  const palette =
    ((item.visual_concept as Record<string, unknown> | undefined)?.color_palette as unknown[]) ?? [];
  const colors = palette.filter((c): c is string => typeof c === "string");
  const bg = colors[0] ?? "#17332b";
  const fg = colors[1] ?? "#f3fffb";
  return (
    <div
      className="relative flex aspect-[4/5] w-full max-w-[190px] flex-col justify-between overflow-hidden rounded-2xl border border-[#2a3647] p-3.5 shadow-inner"
      style={{
        background: `linear-gradient(145deg, ${bg}, ${colors[2] ?? "#0a1017"})`,
        color: fg,
      }}
    >
      <div className="flex items-center justify-between text-[9px] font-bold uppercase tracking-wider opacity-80">
        <span>{ASSET_TYPE_LABELS[String(item.asset_type ?? "")] ?? String(item.asset_type ?? "")}</span>
        <span>{item.aspect_ratio}</span>
      </div>
      <div>
        {edit.enabled ? (
          <>
            <div className="text-[15px] font-extrabold leading-snug drop-shadow">
              {edit.headline || "（主標）"}
            </div>
            {edit.subheadline && (
              <div className="mt-1 text-[10px] leading-snug opacity-85">{edit.subheadline}</div>
            )}
            {edit.ctaBadge && (
              <div className="mt-2 inline-flex rounded-md bg-black/35 px-2 py-1 text-[9px] font-bold backdrop-blur">
                {edit.ctaBadge}
              </div>
            )}
          </>
        ) : (
          <div className="text-[11px] opacity-70">Typography overlay 已停用（純視覺卡）</div>
        )}
      </div>
    </div>
  );
}

function KeyValue({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="rounded-xl border border-[#1d2837] bg-[#0a0f16] px-3 py-2">
      <div className="text-[10px] font-bold uppercase tracking-wider text-[#64748b]">{label}</div>
      <div className="mt-1 text-xs text-[#d5e0eb]">{value}</div>
    </div>
  );
}

export function S4CreativeView({
  tenant,
  brand,
  campId,
  stage,
  onRefresh,
  onRunStarted,
}: {
  tenant: string;
  brand: string;
  campId: string;
  stage: StageDetail;
  onRefresh: () => Promise<void> | void;
  onRunStarted: (runId: string) => void;
}) {
  const artifact = (stage.artifact ?? {}) as {
    report_path?: string;
    brief_items?: ArtBriefItemDto[];
  };
  const items = useMemo(
    () => (Array.isArray(artifact.brief_items) ? artifact.brief_items : []),
    [artifact.brief_items],
  );
  const artifactPath = "artifacts/05_art_brief.json";
  const signature = useMemo(() => JSON.stringify(items), [items]);
  const [artifactSha, setArtifactSha] = useState(
    () => stage.output_hashes?.[artifactPath] ?? "",
  );
  const [edits, setEdits] = useState<Record<string, CardEdit>>(() => {
    const map: Record<string, CardEdit> = {};
    for (const item of items) map[item.brief_id] = editFromItem(item);
    return map;
  });
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(items.map((item) => item.brief_id)));
  const [feedback, setFeedback] = useState<Record<string, CardFeedback | undefined>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [reviseId, setReviseId] = useState<string | null>(null);
  const [reviseNotes, setReviseNotes] = useState<Record<string, string>>({});
  const [revisingId, setRevisingId] = useState<string | null>(null);
  const [showReport, setShowReport] = useState(false);

  useEffect(() => {
    setArtifactSha(stage.output_hashes?.[artifactPath] ?? "");
  }, [stage.output_hashes]);

  useEffect(() => {
    const map: Record<string, CardEdit> = {};
    for (const item of items) map[item.brief_id] = editFromItem(item);
    setEdits(map);
    setExpanded((prev) => {
      if (prev.size === 0) return new Set(items.map((item) => item.brief_id));
      const next = new Set(prev);
      for (const item of items) next.add(item.brief_id);
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  const updateEdit = (briefId: string, patch: Partial<CardEdit>) => {
    setEdits((prev) => {
      const current = prev[briefId] ?? {
        enabled: true,
        headline: "",
        subheadline: "",
        ctaBadge: "",
        showLogo: false,
      };
      return { ...prev, [briefId]: { ...current, ...patch } };
    });
    setFeedback((prev) => ({ ...prev, [briefId]: undefined }));
  };

  const saveCard = async (item: ArtBriefItemDto) => {
    const edit = edits[item.brief_id];
    if (!edit) return;
    setSavingId(item.brief_id);
    setFeedback((prev) => ({ ...prev, [item.brief_id]: undefined }));
    try {
      const result = await api.updateArtBriefItem(
        tenant,
        brand,
        campId,
        item.brief_id,
        {
          typography_overlay: {
            enabled: edit.enabled,
            headline: edit.headline,
            subheadline: edit.subheadline,
            cta_badge: edit.ctaBadge,
            show_logo: edit.showLogo,
          },
        },
        artifactSha || undefined,
      );
      setArtifactSha(result.sha256);
      setFeedback((prev) => ({
        ...prev,
        [item.brief_id]: {
          tone: "ok",
          message: `已儲存並重跑 Gate 1A（${gateVerdictOf(result.gate1a) ?? "完成"}），artifact hash 已更新。`,
          detail: result.gate1a,
        },
      }));
      await onRefresh();
    } catch (caught) {
      if (caught instanceof ApiError) {
        if (caught.status === 409) {
          setFeedback((prev) => ({
            ...prev,
            [item.brief_id]: {
              tone: "warn",
              message: `409 樂觀鎖衝突：${caught.message}`,
            },
          }));
        } else if (caught.status === 422) {
          setFeedback((prev) => ({
            ...prev,
            [item.brief_id]: {
              tone: "danger",
              message: caught.message,
              detail: caught.detail,
            },
          }));
        } else {
          setFeedback((prev) => ({
            ...prev,
            [item.brief_id]: { tone: "danger", message: caught.message },
          }));
        }
      } else {
        setFeedback((prev) => ({
          ...prev,
          [item.brief_id]: {
            tone: "danger",
            message: caught instanceof Error ? caught.message : String(caught),
          },
        }));
      }
    } finally {
      setSavingId(null);
    }
  };

  const reviseCard = async (item: ArtBriefItemDto) => {
    const note = (reviseNotes[item.brief_id] ?? "").trim();
    if (!note) return;
    setRevisingId(item.brief_id);
    setFeedback((prev) => ({ ...prev, [item.brief_id]: undefined }));
    try {
      const result = await api.reviseArtBriefItem(tenant, brand, campId, item.brief_id, note);
      setFeedback((prev) => ({
        ...prev,
        [item.brief_id]: {
          tone: "info",
          message: `已建立局部修訂 Run ${result.run_id}；其他卡片已鎖定，不會被修改。`,
        },
      }));
      setReviseNotes((prev) => ({ ...prev, [item.brief_id]: "" }));
      setReviseId(null);
      onRunStarted(result.run_id);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setFeedback((prev) => ({
          ...prev,
          [item.brief_id]: {
            tone: "warn",
            message: `409 併發衝突：${caught.message}`,
          },
        }));
      } else {
        setFeedback((prev) => ({
          ...prev,
          [item.brief_id]: {
            tone: "danger",
            message: caught instanceof Error ? caught.message : String(caught),
          },
        }));
      }
    } finally {
      setRevisingId(null);
    }
  };

  const reportDraft = (stage.drafts ?? []).find(
    (draft) => draft.path === artifact.report_path,
  ) ?? (stage.drafts ?? [])[0];

  if (items.length === 0) {
    return (
      <Card>
        <CardContent className="p-6 text-sm text-[#8d9aad]">
          `artifacts/05_art_brief.json` 尚無 `brief_items[]` 卡片。
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#223040] bg-[#0a0f16] px-3 py-2 text-[11px] text-[#8d9aad]">
        <span className="inline-flex items-center gap-2">
          <IconImage className="h-4 w-4 text-[#45e6b4]" />
          Art Brief 共 {items.length} 張卡片 · 儲存會重跑 Gate 1A 並更新 artifact hash
        </span>
        <span className="font-mono text-[10px] text-[#64748b]">
          {artifactSha ? `sha256 ${artifactSha.slice(0, 12)}…` : "artifact hash 未取得"}
        </span>
      </div>

      {items.map((item, index) => {
        const edit = edits[item.brief_id] ?? editFromItem(item);
        const dirty = isEditDirty(item, edit);
        const open = expanded.has(item.brief_id);
        const fb = feedback[item.brief_id];
        const violations = fb?.tone === "danger" ? gateViolations(fb.detail) : [];
        const layout = (item.layout_grammar ?? {}) as Record<string, unknown>;
        const concept = (item.visual_concept ?? {}) as Record<string, unknown>;
        const palette = Array.isArray(concept.color_palette)
          ? concept.color_palette.filter((value): value is string => typeof value === "string")
          : [];
        const negatives = Array.isArray(concept.negative_constraints)
          ? concept.negative_constraints.filter((value): value is string => typeof value === "string")
          : [];
        return (
          <Card key={item.brief_id} className={cn("overflow-hidden", dirty && "border-[#71551e]")}>
            <button
              type="button"
              onClick={() => {
                setExpanded((prev) => {
                  const next = new Set(prev);
                  if (next.has(item.brief_id)) next.delete(item.brief_id);
                  else next.add(item.brief_id);
                  return next;
                });
              }}
              className="flex w-full items-center justify-between gap-3 border-b border-[#1a2432] bg-[#0b1119] px-4 py-3 text-left transition-colors hover:bg-[#101824]"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {open ? (
                  <IconChevronDown className="h-4 w-4 shrink-0 text-[#8d9aad]" />
                ) : (
                  <IconChevronRight className="h-4 w-4 shrink-0 text-[#8d9aad]" />
                )}
                <span className="font-mono text-[11px] font-bold text-[#45e6b4]">#{index + 1}</span>
                <span className="text-sm font-bold text-slate-50">{item.brief_id}</span>
                <Badge tone="outline">
                  {ASSET_TYPE_LABELS[String(item.asset_type ?? "")] ?? String(item.asset_type ?? "")}
                </Badge>
                <Badge tone="info">
                  {String(item.render_strategy ?? "") === "direct_image"
                    ? "Direct"
                    : String(item.render_strategy ?? "") === "hybrid_bg_plus_layout"
                      ? "Hybrid"
                      : "AI Native"}
                </Badge>
                <Badge>{item.aspect_ratio}</Badge>
                {dirty && <Badge tone="warn">有未儲存變更</Badge>}
              </div>
              <div className="hidden shrink-0 items-center gap-2 text-[11px] text-[#7f8fa4] sm:flex">
                <span>來源 {item.source_copy_ref}</span>
                <span>·</span>
                <span>軸 {AXIS_LABELS[String(item.selling_axis ?? "")] ?? item.selling_axis ?? "—"}</span>
              </div>
            </button>

            {open && (
              <CardContent className="space-y-4 p-4">
                <div className="grid gap-4 lg:grid-cols-[190px_1fr]">
                  <div className="space-y-2">
                    <MiniPosterPreview item={item} edit={edit} />
                    <div className="text-center text-[10px] text-[#64748b]">
                      {ASSET_TYPE_LABELS[String(item.asset_type ?? "")] ?? item.asset_type} ·{" "}
                      {item.dimensions?.width ?? "?"}×{item.dimensions?.height ?? "?"}
                    </div>
                  </div>

                  <div className="min-w-0 space-y-3">
                    <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
                      <KeyValue
                        label="來源文案參考"
                        value={
                          <span className="font-mono text-[11px] text-[#9fe9d8]">
                            {item.source_copy_ref}
                          </span>
                        }
                      />
                      <KeyValue
                        label="賣法軸"
                        value={AXIS_LABELS[String(item.selling_axis ?? "")] ?? item.selling_axis ?? "—"}
                      />
                      <KeyValue
                        label="素材類型"
                        value={ASSET_TYPE_LABELS[String(item.asset_type ?? "")] ?? String(item.asset_type)}
                      />
                      <KeyValue
                        label="渲染策略"
                        value={
                          <span className="text-[11px]">
                            {RENDER_STRATEGY_LABELS[String(item.render_strategy ?? "")] ??
                              String(item.render_strategy)}
                          </span>
                        }
                      />
                    </div>

                    <div className="rounded-xl border border-[#1d2837] bg-[#0a0f16] p-3">
                      <div className="flex items-center gap-2 text-xs font-bold text-slate-200">
                        <IconSpark className="h-4 w-4 text-[#62b6ff]" /> Layout Grammar（4 結構家族 × 4 變數）
                      </div>
                      <div className="mt-2 grid gap-2 text-[11px] sm:grid-cols-2 xl:grid-cols-3">
                        <div>
                          <span className="text-[#64748b]">family：</span>
                          {LAYOUT_FAMILY_LABELS[String(layout.family ?? "")] ?? String(layout.family ?? "—")}
                        </div>
                        <div>
                          <span className="text-[#64748b]">alignment：</span>
                          {ALIGNMENT_LABELS[String(layout.alignment ?? "")] ?? String(layout.alignment ?? "—")}
                        </div>
                        <div>
                          <span className="text-[#64748b]">surface_style：</span>
                          {SURFACE_STYLE_LABELS[String(layout.surface_style ?? "")] ??
                            String(layout.surface_style ?? "—")}
                        </div>
                        <div>
                          <span className="text-[#64748b]">accent_variant：</span>
                          {ACCENT_VARIANT_LABELS[String(layout.accent_variant ?? "")] ??
                            String(layout.accent_variant ?? "—")}
                        </div>
                        <div>
                          <span className="text-[#64748b]">badge_position：</span>
                          {BADGE_POSITION_LABELS[String(layout.badge_position ?? "")] ??
                            String(layout.badge_position ?? "—")}
                        </div>
                      </div>
                    </div>

                    <div className="rounded-xl border border-[#1d2837] bg-[#0a0f16] p-3">
                      <div className="flex items-center gap-2 text-xs font-bold text-slate-200">
                        <IconImage className="h-4 w-4 text-[#b795ff]" /> Visual Concept
                      </div>
                      <div className="mt-2 grid gap-2 text-[11px] sm:grid-cols-2">
                        <div>
                          <span className="text-[#64748b]">subject：</span>
                          <span className="text-[#d5e0eb]">{String(concept.subject ?? "—")}</span>
                        </div>
                        <div>
                          <span className="text-[#64748b]">mood：</span>
                          <span className="text-[#d5e0eb]">{String(concept.mood ?? "—")}</span>
                        </div>
                        <div className="sm:col-span-2">
                          <span className="text-[#64748b]">color_palette：</span>
                          <span className="inline-flex flex-wrap items-center gap-1.5">
                            {palette.length > 0 ? (
                              palette.map((color) => (
                                <span
                                  key={color}
                                  className="inline-flex items-center gap-1 rounded-md border border-[#2a3647] bg-[#111a26] px-1.5 py-0.5 font-mono text-[10px]"
                                >
                                  <span
                                    className="h-2.5 w-2.5 rounded-sm border border-white/20"
                                    style={{ background: color }}
                                  />
                                  {color}
                                </span>
                              ))
                            ) : (
                              "—"
                            )}
                          </span>
                        </div>
                        <div className="sm:col-span-2">
                          <span className="text-[#64748b]">negative_constraints：</span>
                          <span className="text-[#ffb0aa]">
                            {negatives.length > 0 ? negatives.join("、") : "—"}
                          </span>
                        </div>
                        {(concept.safe_zone_top_pct !== undefined ||
                          concept.safe_zone_bottom_pct !== undefined) && (
                          <div className="sm:col-span-2 text-[#8d9aad]">
                            安全區：top {String(concept.safe_zone_top_pct ?? "—")}% / bottom{" "}
                            {String(concept.safe_zone_bottom_pct ?? "—")}%
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="rounded-xl border border-[#1f3b35] bg-[#0a1714] p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs font-bold text-[#9fe9d8]">
                      <IconPen className="h-4 w-4" /> 可編輯 typography_overlay
                    </div>
                    <label className="inline-flex cursor-pointer items-center gap-2 text-[11px] text-[#8d9aad]">
                      <input
                        type="checkbox"
                        checked={edit.enabled}
                        onChange={(event) => updateEdit(item.brief_id, { enabled: event.target.checked })}
                        className="h-3.5 w-3.5 accent-[#45e6b4]"
                      />
                      enabled（停用時不檢查 overlay 文字）
                    </label>
                  </div>
                  <div className="mt-3 grid gap-3 md:grid-cols-3">
                    <Field label="headline 標題">
                      <Input
                        value={edit.headline}
                        disabled={!edit.enabled}
                        onChange={(event) => updateEdit(item.brief_id, { headline: event.target.value })}
                        placeholder="主標題"
                      />
                    </Field>
                    <Field label="subheadline 副標">
                      <Input
                        value={edit.subheadline}
                        disabled={!edit.enabled}
                        onChange={(event) => updateEdit(item.brief_id, { subheadline: event.target.value })}
                        placeholder="副標題"
                      />
                    </Field>
                    <Field label="cta_badge CTA">
                      <Input
                        value={edit.ctaBadge}
                        disabled={!edit.enabled}
                        onChange={(event) => updateEdit(item.brief_id, { ctaBadge: event.target.value })}
                        placeholder="例如：立即查看"
                      />
                    </Field>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
                    {dirty && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setEdits((prev) => ({ ...prev, [item.brief_id]: editFromItem(item) }));
                          setFeedback((prev) => ({ ...prev, [item.brief_id]: undefined }));
                        }}
                      >
                        還原
                      </Button>
                    )}
                    <Button
                      size="sm"
                      onClick={() => void saveCard(item)}
                      loading={savingId === item.brief_id}
                      disabled={!dirty || savingId !== null}
                    >
                      <IconShield className="h-3.5 w-3.5" /> 儲存變更（重跑 Gate 1A）
                    </Button>
                  </div>
                </div>

                {fb && (
                  <div>
                    {fb.tone === "danger" ? (
                      <InfoBanner
                        tone="danger"
                        title="422 驗證 / Gate 1A 阻擋，未寫入"
                        icon={<IconAlert className="h-4 w-4" />}
                      >
                        <div className="font-semibold">{fb.message}</div>
                        {violations.length > 0 ? (
                          <ul className="mt-2 space-y-1.5">
                            {violations.map((check, idx) => (
                              <li
                                key={idx}
                                className="rounded-lg border border-[#7c3330] bg-[#351513] px-2.5 py-1.5"
                              >
                                <span className="font-bold">{check.severity ?? "BLOCK"}</span>{" "}
                                {String(check.message ?? "")}
                                {check.evidence ? (
                                  <div className="mt-0.5 font-mono text-[10px] text-[#ffb0aa]">
                                    證據：{String(check.evidence)}
                                  </div>
                                ) : null}
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <pre className="mt-2 overflow-x-auto whitespace-pre-wrap rounded-lg bg-black/30 p-2 font-mono text-[10px]">
                            {JSON.stringify(fb.detail ?? {}, null, 2)}
                          </pre>
                        )}
                      </InfoBanner>
                    ) : fb.tone === "warn" ? (
                      <InfoBanner
                        tone="warn"
                        title="409 樂觀鎖衝突"
                        action={
                          <Button
                            size="xs"
                            variant="secondary"
                            onClick={() => {
                              void onRefresh();
                              setFeedback((prev) => ({ ...prev, [item.brief_id]: undefined }));
                            }}
                          >
                            <IconRefresh className="h-3 w-3" /> 重新載入
                          </Button>
                        }
                      >
                        {fb.message}
                      </InfoBanner>
                    ) : fb.tone === "ok" ? (
                      <InfoBanner tone="ok" title="儲存成功" icon={<IconCheck className="h-4 w-4" />}>
                        <div>{fb.message}</div>
                        {gateVerdictOf(fb.detail) && (
                          <div className="mt-1 flex items-center gap-1.5">
                            Gate 1A：<VerdictBadge verdict={gateVerdictOf(fb.detail)} />
                          </div>
                        )}
                      </InfoBanner>
                    ) : (
                      <InfoBanner tone="info" title="局部修訂已排入執行">
                        {fb.message}
                      </InfoBanner>
                    )}
                  </div>
                )}

                <div className="rounded-xl border border-[#233247] bg-[#0a0f16] p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs font-bold text-slate-200">
                      <IconLock className="h-4 w-4 text-[#f5c45e]" /> 只退回這張圖（其他卡片鎖定）
                    </div>
                    <Button
                      size="xs"
                      variant={reviseId === item.brief_id ? "secondary" : "outline"}
                      onClick={() => setReviseId(reviseId === item.brief_id ? null : item.brief_id)}
                    >
                      <IconPen className="h-3 w-3" /> 只退回這張圖
                    </Button>
                  </div>
                  <p className="mt-1.5 text-[11px] text-[#7f8fa4]">
                    Maker 只重寫 brief_id <span className="font-mono text-[#9fe9d8]">{item.brief_id}</span>
                    ，程式層會把其他 {items.length - 1} 張卡片原封不動合併回 brief_items[]，不會被洗掉。
                  </p>
                  {reviseId === item.brief_id && (
                    <div className="mt-3 space-y-2">
                      <Field label="這張圖的修訂批註">
                        <Input
                          value={reviseNotes[item.brief_id] ?? ""}
                          onChange={(event) =>
                            setReviseNotes((prev) => ({ ...prev, [item.brief_id]: event.target.value }))
                          }
                          placeholder="例如：主標太弱，請加強安全區內的層次與 CTA 可讀性。"
                        />
                      </Field>
                      <div className="flex justify-end">
                        <Button
                          size="sm"
                          variant="warn"
                          onClick={() => void reviseCard(item)}
                          loading={revisingId === item.brief_id}
                          disabled={!(reviseNotes[item.brief_id] ?? "").trim() || revisingId !== null}
                        >
                          <IconSpark className="h-3.5 w-3.5" /> 送出局部修訂 Run
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              </CardContent>
            )}
          </Card>
        );
      })}

      {reportDraft && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2 py-3">
            <div>
              <CardTitle className="text-sm">Art Brief 完整簡報</CardTitle>
              <div className="mt-0.5 font-mono text-[10px] text-[#718096]">{reportDraft.path}</div>
            </div>
            <Button size="xs" variant="secondary" onClick={() => setShowReport((prev) => !prev)}>
              {showReport ? "收合" : "展開全文"}
            </Button>
          </CardHeader>
          {showReport && (
            <CardContent className="border-t border-[#1a2432] pt-4">
              <MarkdownPreview content={reportDraft.content} />
            </CardContent>
          )}
        </Card>
      )}
    </div>
  );
}
