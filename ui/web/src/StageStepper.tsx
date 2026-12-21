import type { CampaignSummary, StageStatus } from "../../../shared/types";
import { stageMeta, stageOrderFor, stageStatusOf } from "./stageMeta";
import { cn, stageStatusMeta } from "./ui";

export function StageStepper({
  campaign,
  selectedStageId,
  onSelect,
}: {
  campaign: CampaignSummary;
  selectedStageId: string | null;
  onSelect: (stageId: string) => void;
}) {
  const order = stageOrderFor(campaign);
  return (
    <div className="sticky top-[57px] z-30 -mx-4 border-y border-[#1e2938] bg-[#080c12]/92 px-4 py-2.5 backdrop-blur-xl sm:-mx-6 sm:px-6">
      <div className="mx-auto flex max-w-[1560px] items-center gap-1 overflow-x-auto pb-0.5">
        {order.map((stageId, index) => {
          const status = stageStatusOf(campaign, stageId);
          const meta = stageMeta(stageId);
          const statusMeta = stageStatusMeta[status as StageStatus] ?? stageStatusMeta.pending;
          const active = selectedStageId === stageId;
          return (
            <div key={stageId} className="flex shrink-0 items-center">
              <button
                type="button"
                onClick={() => onSelect(stageId)}
                title={`${stageId} · ${meta.label} · ${statusMeta.label}`}
                className={cn(
                  "group flex min-w-[104px] items-center gap-2 rounded-xl border px-2.5 py-1.5 text-left transition-all",
                  active
                    ? "border-[#45e6b4] bg-[#102a24] shadow-[0_0_0_1px_rgba(69,230,180,0.18)]"
                    : "border-[#222c3a] bg-[#0c121a] hover:border-[#354760] hover:bg-[#101823]",
                )}
              >
                <span
                  className={cn(
                    "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border text-[10px] font-extrabold",
                    statusMeta.border,
                    statusMeta.text,
                    status === "running" && "bg-[#0e2031]",
                  )}
                >
                  {meta.icon}
                </span>
                <span className="min-w-0">
                  <span className="flex items-center gap-1.5">
                    <span className={cn("font-mono text-[10px] font-bold", active ? "text-[#8ef0d4]" : "text-[#8d9aad]")}>
                      {meta.code}
                    </span>
                    <span className={cn("h-1.5 w-1.5 rounded-full", statusMeta.dot)} />
                  </span>
                  <span className={cn("block truncate text-[10px] font-semibold", active ? "text-slate-100" : "text-[#7f8fa4]")}>
                    {meta.short}
                  </span>
                </span>
              </button>
              {index < order.length - 1 && (
                <span
                  className={cn(
                    "stage-connector mx-1",
                    status === "approved" && "bg-[#2b7c67]",
                  )}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
