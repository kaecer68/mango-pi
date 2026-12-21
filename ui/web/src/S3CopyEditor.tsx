import { useEffect, useMemo, useState } from "react";
import type { GateSummaryDto, StageDetail } from "../../../shared/types";
import { ApiError, api } from "./api";
import { channelLabel } from "./stageMeta";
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
  MarkdownPreview,
  TabsBar,
  Textarea,
  VerdictBadge,
  cn,
} from "./ui";
import { IconCheck, IconPen, IconRefresh, IconShield } from "./icons";

interface CopyItem {
  item_id?: string;
  channel?: string;
  content_path?: string;
}

function gateChecks(gate: unknown): Array<{ severity?: string; message?: string; path?: string; evidence?: string }> {
  if (!gate || typeof gate !== "object") return [];
  const checks = (gate as { checks?: unknown }).checks;
  if (!Array.isArray(checks)) return [];
  return checks.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object")) as Array<Record<string, unknown>>;
}

export function S3CopyEditor({
  tenant,
  brand,
  campId,
  stage,
  onRefresh,
}: {
  tenant: string;
  brand: string;
  campId: string;
  stage: StageDetail;
  onRefresh: () => Promise<void> | void;
}) {
  const artifact = (stage.artifact ?? {}) as { copy_items?: CopyItem[] };
  const items = Array.isArray(artifact.copy_items) ? artifact.copy_items : [];
  const draftByPath = useMemo(() => {
    const map = new Map<string, { path: string; content: string; sha256: string }>();
    for (const draft of stage.drafts ?? []) {
      map.set(draft.path, { path: draft.path, content: draft.content, sha256: draft.sha256 });
    }
    return map;
  }, [stage.drafts]);

  const paths = useMemo(() => {
    const list: Array<{ key: string; path: string; channel?: string; itemId?: string }> = [];
    items.forEach((item, index) => {
      if (item.content_path) {
        list.push({
          key: `${item.content_path}::${item.item_id ?? index}`,
          path: item.content_path,
          channel: item.channel,
          itemId: item.item_id,
        });
      }
    });
    for (const draft of stage.drafts ?? []) {
      if (!list.some((entry) => entry.path === draft.path)) {
        list.push({ key: draft.path, path: draft.path, channel: undefined, itemId: undefined });
      }
    }
    return list;
  }, [items, stage.drafts]);

  const [selectedKey, setSelectedKey] = useState(paths[0]?.key ?? "");
  const selected = paths.find((entry) => entry.key === selectedKey) ?? paths[0] ?? null;
  const selectedPath = selected?.path ?? "";
  const draft = selectedPath ? draftByPath.get(selectedPath) ?? null : null;

  const [content, setContent] = useState(draft?.content ?? "");
  const [baseSha, setBaseSha] = useState(draft?.sha256 ?? "");
  const [savedContent, setSavedContent] = useState(draft?.content ?? "");
  const [gate1a, setGate1a] = useState<GateSummaryDto | Record<string, unknown> | null>(
    (stage.gate1a as GateSummaryDto | Record<string, unknown> | null) ?? null,
  );
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);

  useEffect(() => {
    if (!paths.some((entry) => entry.key === selectedKey)) {
      setSelectedKey(paths[0]?.key ?? "");
    }
  }, [paths, selectedKey]);

  useEffect(() => {
    setContent(draft?.content ?? "");
    setSavedContent(draft?.content ?? "");
    setBaseSha(draft?.sha256 ?? "");
    setConflict(null);
    setError(null);
  }, [selectedPath, draft?.sha256]);

  useEffect(() => {
    setGate1a((stage.gate1a as GateSummaryDto | Record<string, unknown> | null) ?? null);
  }, [stage.gate1a]);

  const dirty = content !== savedContent;
  const checks = gateChecks(gate1a);
  const verdict = gate1a && typeof gate1a.verdict === "string" ? gate1a.verdict : undefined;

  const save = async () => {
    if (!selectedPath || !draft) return;
    setSaving(true);
    setError(null);
    setConflict(null);
    try {
      const result = await api.updateCopyDraft(
        tenant,
        brand,
        campId,
        selectedPath,
        content,
        baseSha || undefined,
      );
      setBaseSha(result.sha256);
      setSavedContent(content);
      setGate1a(result.gate1a);
      await onRefresh();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        setConflict(caught.message);
      } else {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setSaving(false);
    }
  };

  const reloadLatest = async () => {
    setRefreshing(true);
    setError(null);
    setConflict(null);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  if (paths.length === 0) {
    return (
      <Card>
        <CardContent className="p-6 text-sm text-[#8d9aad]">
          此階段 artifact 尚無 copy_items 或草稿檔。請先執行 S3 或回來重新整理。
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-3">
      <TabsBar
        items={paths.map((entry) => ({
          id: entry.key,
          label: `${channelLabel(entry.channel)}${entry.itemId ? ` · ${entry.itemId}` : ""}`,
        }))}
        active={selected?.key ?? ""}
        onChange={(key) => setSelectedKey(key)}
      />

      <Card className="overflow-hidden">
        <CardHeader className="border-b border-[#1a2432] py-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-2 text-sm">
                <IconPen className="h-4 w-4 text-[#45e6b4]" />
                {selected?.channel ? channelLabel(selected.channel) : "文案草稿"}
                {dirty && <Badge tone="warn">未儲存</Badge>}
              </CardTitle>
              <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[10px] text-[#718096]">
                <span>{selectedPath}</span>
                {baseSha && <span>sha256 {baseSha.slice(0, 12)}…</span>}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void reloadLatest()}
                loading={refreshing}
              >
                <IconRefresh className="h-3.5 w-3.5" /> 重新載入
              </Button>
              <Button size="sm" onClick={() => void save()} loading={saving} disabled={!dirty || !draft}>
                <IconShield className="h-3.5 w-3.5" /> 儲存並重跑 Gate 1A
              </Button>
            </div>
          </div>
        </CardHeader>

        <CardContent className="space-y-3 p-4">
          {conflict && (
            <InfoBanner
              tone="danger"
              title="409 樂觀鎖衝突：草稿已被其他操作修改"
              icon={<IconRefresh className="h-4 w-4" />}
              action={
                <Button size="xs" variant="secondary" onClick={() => void reloadLatest()} loading={refreshing}>
                  重新載入最新版本
                </Button>
              }
            >
              {conflict}
            </InfoBanner>
          )}
          {error && <ErrorState message={error} />}

          <div className="grid gap-3 lg:grid-cols-2">
            <Field label="Markdown 編輯區" hint="草稿檔案只能放可直接發佈的純文案正文；不要加入標題、metadata 或自審備註。">
              <Textarea
                value={content}
                onChange={(event) => setContent(event.target.value)}
                className="min-h-[420px] font-mono text-[12px] leading-relaxed"
                spellCheck={false}
                disabled={saving}
              />
            </Field>
            <div className="min-w-0">
              <div className="mb-1.5 text-xs font-semibold text-[#9eacbd]">Markdown 預覽</div>
              <div className="max-h-[480px] min-h-[420px] overflow-y-auto rounded-xl border border-[#2a3647] bg-[#0a0f16] p-4">
                <MarkdownPreview content={content} />
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-[#223040] bg-[#0a0f16] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-bold text-slate-200">
                <IconShield className="h-4 w-4 text-[#45e6b4]" /> Gate 1A 即時檢核燈號
              </div>
              <div className="flex items-center gap-1.5">
                {dirty && <Badge tone="warn">修改尚未儲存</Badge>}
                {!dirty && <VerdictBadge verdict={verdict} />}
              </div>
            </div>
            <div className="mt-2 grid gap-2 text-[11px] text-[#8d9aad] sm:grid-cols-3">
              <div className={cn(
                "flex items-center gap-2 rounded-lg border px-2.5 py-1.5",
                verdict === "PASS" ? "border-[#1f6f5b] bg-[#0d2c24] text-[#7df0cd]" : "border-[#222c3a] bg-[#0d121a]",
              )}>
                <span className={cn("h-2 w-2 rounded-full", verdict === "PASS" ? "bg-[#45e6b4]" : "bg-[#334155]")} />
                綠燈 PASS
              </div>
              <div className={cn(
                "flex items-center gap-2 rounded-lg border px-2.5 py-1.5",
                verdict === "WARN" ? "border-[#71551e] bg-[#2b210d] text-[#f5c45e]" : "border-[#222c3a] bg-[#0d121a]",
              )}>
                <span className={cn("h-2 w-2 rounded-full", verdict === "WARN" ? "bg-[#f5c45e]" : "bg-[#334155]")} />
                黃燈 WARN
              </div>
              <div className={cn(
                "flex items-center gap-2 rounded-lg border px-2.5 py-1.5",
                verdict === "BLOCK" ? "border-[#7c3330] bg-[#2a1212] text-[#ff9a93]" : "border-[#222c3a] bg-[#0d121a]",
              )}>
                <span className={cn("h-2 w-2 rounded-full", verdict === "BLOCK" ? "bg-[#ff7b72]" : "bg-[#334155]")} />
                紅燈 BLOCK
              </div>
            </div>
            {checks.filter((check) => check.severity === "BLOCK" || check.severity === "WARN").length > 0 && (
              <div className="mt-3 space-y-1.5">
                {checks
                  .filter((check) => check.severity === "BLOCK" || check.severity === "WARN")
                  .map((check, index) => (
                    <div
                      key={index}
                      className={cn(
                        "rounded-lg border px-2.5 py-1.5 text-[11px]",
                        check.severity === "BLOCK"
                          ? "border-[#7c3330] bg-[#2a1212] text-[#ffc0bb]"
                          : "border-[#71551e] bg-[#2b210d] text-[#f5c45e]",
                      )}
                    >
                      <span className="font-bold">{check.severity}</span>{" "}
                      {String(check.message ?? "")}
                      {check.evidence ? (
                        <span className="mt-0.5 block font-mono text-[10px] opacity-80">
                          證據：{String(check.evidence)}
                        </span>
                      ) : null}
                    </div>
                  ))}
              </div>
            )}
            {!dirty && verdict === "PASS" && checks.length === 0 && (
              <div className="mt-2 flex items-center gap-1.5 text-[11px] text-[#7df0cd]">
                <IconCheck className="h-3.5 w-3.5" /> 最近一次 Gate 1A 通過，無阻擋項目。
              </div>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
