import { useEffect, useState } from "react";
import { stageMeta } from "./stageMeta";
import { Badge, Button, Field, InfoBanner, LoadingState, Modal, Textarea } from "./ui";
import { IconAlert, IconRefresh } from "./icons";

export function StalePreviewModal({
  open,
  target,
  affected,
  loading,
  previewError,
  submitting,
  error,
  onClose,
  onConfirm,
  onRetryPreview,
}: {
  open: boolean;
  target: string | null;
  affected: string[];
  loading: boolean;
  previewError?: string | null;
  submitting: boolean;
  error?: string | null;
  onClose: () => void;
  onConfirm: (note: string) => void;
  onRetryPreview?: () => void;
}) {
  const [note, setNote] = useState("");

  useEffect(() => {
    if (open) setNote("");
  }, [open, target]);

  return (
    <Modal
      open={open}
      title="確認退回修訂"
      description={target ? `退回 ${stageMeta(target).code} · ${stageMeta(target).label}，並通知下游關卡需要重跑。` : undefined}
      onClose={submitting ? () => {} : onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button
            variant="danger"
            onClick={() => onConfirm(note.trim())}
            loading={submitting}
            disabled={!note.trim() || loading || Boolean(previewError)}
          >
            確認退回並標記下游
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {loading ? (
          <LoadingState label="正在計算 stale 影響範圍…" className="py-8" />
        ) : previewError ? (
          <InfoBanner
            tone="danger"
            title="無法取得 stale 預覽"
            icon={<IconAlert className="h-4 w-4" />}
            action={
              onRetryPreview ? (
                <Button size="xs" variant="secondary" onClick={onRetryPreview}>
                  <IconRefresh className="h-3 w-3" /> 重試
                </Button>
              ) : undefined
            }
          >
            {previewError}
          </InfoBanner>
        ) : (
          <>
            {target && (
              <div className="flex items-center gap-2 text-xs text-[#9eacbd]">
                退回目標：
                <Badge tone="warn">
                  {stageMeta(target).code} · {stageMeta(target).label}
                </Badge>
              </div>
            )}
            {affected.length === 0 ? (
              <InfoBanner tone="ok" title="沒有下游關卡會變成 stale">
                目前沒有已執行或待審的下游關卡；退回後只有本關進入待修訂狀態。
              </InfoBanner>
            ) : (
              <InfoBanner tone="warn" title={`以下 ${affected.length} 個下游關卡會變成 stale`}>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {affected.map((stageId) => (
                    <span
                      key={stageId}
                      className="inline-flex items-center gap-1 rounded-lg border border-[#71551e] bg-[#2b210d] px-2 py-1 text-[11px] font-semibold text-[#f5c45e]"
                    >
                      {stageMeta(stageId).code} · {stageMeta(stageId).label}
                    </span>
                  ))}
                </div>
                <p className="mt-2 text-[11px] text-[#d9b96c]">
                  下游已核准或待審產出將被標記為 stale，需重新執行或由人工 force-keep。
                </p>
              </InfoBanner>
            )}
          </>
        )}

        <Field label="退回批註（必填）" hint="批註會寫入 revision_notes，作為 Maker 下一輪修訂依據。">
          <Textarea
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="例如：主 CTA 不夠明確，請在結尾補上獨立行動指引。"
            rows={4}
          />
        </Field>
        {error && (
          <InfoBanner tone="danger" title="退回失敗" icon={<IconAlert className="h-4 w-4" />}>
            {error}
          </InfoBanner>
        )}
      </div>
    </Modal>
  );
}
