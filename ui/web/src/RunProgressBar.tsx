import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RunEvent, RunInfo, RunStatus } from "../../../shared/types";
import { api } from "./api";
import { formatNumber, formatPercent, formatTime, formatUsd, runStatusLabel } from "./stageMeta";
import { Badge, Button, Card, ErrorState, Spinner, StatusBadge, cn } from "./ui";
import { IconActivity, IconStop, IconTerminal } from "./icons";

interface ToolStep {
  seq: number;
  ts: string;
  toolName: string;
  status: "running" | "ok" | "error";
  toolSummary?: string;
  turn?: number;
}

const EVENT_TYPES = [
  "run_start",
  "run_end",
  "stage_start",
  "stage_end",
  "turn_start",
  "turn_end",
  "tool_start",
  "tool_end",
  "abort_requested",
  "heartbeat",
  "log",
  "error",
];

function Meter({
  label,
  value,
  max,
  display,
  tone = "accent",
}: {
  label: string;
  value: number;
  max?: number;
  display: string;
  tone?: "accent" | "blue" | "gold";
}) {
  const hasMax = typeof max === "number" && max > 0;
  const percent = hasMax ? Math.min(100, Math.round((value / max) * 100)) : 0;
  const danger = hasMax && percent >= 85;
  const barColor = danger
    ? "bg-[#ff7b72]"
    : tone === "blue"
      ? "bg-[#62b6ff]"
      : tone === "gold"
        ? "bg-[#f5c45e]"
        : "bg-[#45e6b4]";
  return (
    <div className="min-w-0 flex-1">
      <div className="flex items-baseline justify-between gap-2 text-[10px]">
        <span className="font-semibold uppercase tracking-wider text-[#718096]">{label}</span>
        <span className={cn("font-mono font-bold", danger ? "text-[#ff9a93]" : "text-slate-200")}>
          {display}
        </span>
      </div>
      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-[#182231]">
        <div
          className={cn("h-full rounded-full transition-all duration-500", barColor)}
          style={{ width: `${hasMax ? percent : value > 0 ? 12 : 0}%` }}
        />
      </div>
    </div>
  );
}

export function RunProgressBar({
  run,
  onAbort,
  onFinished,
}: {
  run: RunInfo;
  onAbort?: (runId: string) => Promise<void> | void;
  onFinished?: (runId: string) => void;
}) {
  const [status, setStatus] = useState<RunStatus>(run.status);
  const [turn, setTurn] = useState(0);
  const [maxTurns, setMaxTurns] = useState<number | undefined>(undefined);
  const [inputTokens, setInputTokens] = useState(0);
  const [outputTokens, setOutputTokens] = useState(0);
  const [maxTokens, setMaxTokens] = useState<number | undefined>(undefined);
  const [estimatedUsd, setEstimatedUsd] = useState(0);
  const [maxCostUsd, setMaxCostUsd] = useState<number | undefined>(undefined);
  const [steps, setSteps] = useState<ToolStep[]>([]);
  const [eventsMeta, setEventsMeta] = useState<RunEvent[]>([]);
  const [abortRequested, setAbortRequested] = useState(false);
  const [aborting, setAborting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);

  const seenRef = useRef<Set<number>>(new Set());
  const finishedRef = useRef(false);
  const esRef = useRef<EventSource | null>(null);
  const onFinishedRef = useRef(onFinished);
  const runIdRef = useRef(run.run_id);
  onFinishedRef.current = onFinished;
  runIdRef.current = run.run_id;

  const handleEvent = useCallback((raw: MessageEvent) => {
    let event: RunEvent;
    try {
      event = JSON.parse(raw.data) as RunEvent;
    } catch {
      return;
    }
    if (typeof event.seq === "number") {
      if (seenRef.current.has(event.seq)) return;
      seenRef.current.add(event.seq);
    }
    setEventsMeta((prev) => [...prev.slice(-79), event]);
    const type = event.type;
    const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
    if (type === "run_start") {
      setStatus("running");
    } else if (type === "turn_start") {
      const nextTurn = num(event.turn);
      if (nextTurn !== undefined) setTurn(nextTurn);
      else setTurn((prev) => prev + 1);
      const max = num(event.maxTurns);
      if (max !== undefined) setMaxTurns(max);
    } else if (type === "turn_end") {
      const nextTurn = num(event.turn);
      if (nextTurn !== undefined) setTurn(nextTurn);
      const max = num(event.maxTurns);
      if (max !== undefined) setMaxTurns(max);
      const input = num(event.inputTokens) ?? 0;
      const output = num(event.outputTokens) ?? 0;
      setInputTokens((prev) => prev + input);
      setOutputTokens((prev) => prev + output);
      const maxTok = num(event.maxTokens);
      if (maxTok !== undefined) setMaxTokens(maxTok);
      const usd = num(event.estimatedUsd);
      if (usd !== undefined) setEstimatedUsd(usd);
      const maxCost = num(event.maxCostUsd);
      if (maxCost !== undefined) setMaxCostUsd(maxCost);
    } else if (type === "tool_start" || type === "tool_end") {
      const toolName = typeof event.toolName === "string" ? event.toolName : "tool";
      const toolSummary = typeof event.toolSummary === "string" ? event.toolSummary : undefined;
      const toolOk = event.toolOk !== false;
      const turnValue = num(event.turn);
      const nextStep: ToolStep = {
        seq: event.seq,
        ts: event.ts,
        toolName,
        status: type === "tool_start" ? "running" : toolOk ? "ok" : "error",
        toolSummary,
        turn: turnValue,
      };
      setSteps((prev) => {
        if (type === "tool_end") {
          for (let i = prev.length - 1; i >= 0; i -= 1) {
            if (prev[i]?.status === "running" && prev[i]?.toolName === toolName) {
              const copy = [...prev];
              copy[i] = { ...copy[i]!, ...nextStep };
              return copy;
            }
          }
        }
        return [...prev.slice(-49), nextStep];
      });
    } else if (type === "abort_requested") {
      setAbortRequested(true);
    } else if (type === "run_end") {
      const nextStatus = (typeof event.status === "string" ? event.status : "completed") as RunStatus;
      setStatus(nextStatus);
      if (typeof event.error === "string" && event.error) setError(event.error);
      if (!finishedRef.current) {
        finishedRef.current = true;
        esRef.current?.close();
        onFinishedRef.current?.(runIdRef.current);
      }
    }
  }, []);

  useEffect(() => {
    setStatus(run.status);
    setError(run.error ?? null);
    setAbortRequested(false);
    seenRef.current = new Set();
    finishedRef.current = false;
    setTurn(0);
    setMaxTurns(undefined);
    setInputTokens(0);
    setOutputTokens(0);
    setMaxTokens(undefined);
    setEstimatedUsd(0);
    setMaxCostUsd(undefined);
    setSteps([]);
    setEventsMeta([]);
    const es = new EventSource(api.eventsUrl(run.run_id));
    esRef.current = es;
    es.onopen = () => setConnected(true);
    es.onmessage = (event) => handleEvent(event);
    for (const type of EVENT_TYPES) {
      es.addEventListener(type, (event) => handleEvent(event as MessageEvent));
    }
    es.onerror = () => {
      setConnected(false);
      // EventSource 會自動重連；run_end 已收到時不再重連。
      if (status !== "running" && finishedRef.current) es.close();
    };
    return () => {
      es.close();
      esRef.current = null;
    };
  }, [run.run_id, handleEvent]);

  const totalTokens = inputTokens + outputTokens;
  const isRunning = status === "running";
  const stepCount = useMemo(() => steps.filter((step) => step.status !== "running").length, [steps]);

  const triggerAbort = async () => {
    if (!isRunning || aborting) return;
    setAborting(true);
    setError(null);
    try {
      if (onAbort) await onAbort(run.run_id);
      else await api.abortRun(run.run_id);
      setAbortRequested(true);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setAborting(false);
    }
  };

  return (
    <Card
      className={cn(
        "overflow-hidden border-[#22354a] bg-[linear-gradient(135deg,#0b1520,#0a1017)]",
        isRunning && "border-[#2a5575]",
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#1c2a3a] px-4 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="flex items-center gap-1.5 text-xs font-bold text-slate-100">
              <IconActivity className={cn("h-4 w-4 text-[#62b6ff]", isRunning && "pulse-dot")} />
              Run 進度
            </span>
            <span className="truncate font-mono text-[11px] text-[#8d9aad]">{run.run_id}</span>
            <Badge tone="outline">{run.action ?? "run"}</Badge>
            {run.stage_id && <Badge tone="info">{run.stage_id}</Badge>}
            <Badge tone={isRunning ? "info" : status === "completed" ? "ok" : status === "aborted" || status === "failed" ? "danger" : "warn"}>
              {runStatusLabel(status)}
            </Badge>
            {abortRequested && isRunning && <Badge tone="warn">正在中止…</Badge>}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-[#718096]">
            <span>開始 {formatTime(run.started_at)}</span>
            {run.ended_at && <span>結束 {formatTime(run.ended_at)}</span>}
            <span className="inline-flex items-center gap-1">
              {connected && isRunning ? (
                <>
                  <span className="h-1.5 w-1.5 rounded-full bg-[#45e6b4] pulse-dot" /> EventSource 已連線
                </>
              ) : isRunning ? (
                <>
                  <Spinner className="h-2.5 w-2.5" /> 連線中…
                </>
              ) : (
                "歷史事件已重播"
              )}
            </span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {isRunning && (
            <Button
              variant="danger"
              size="sm"
              onClick={() => void triggerAbort()}
              loading={aborting}
              disabled={abortRequested || aborting}
            >
              <IconStop className="h-3 w-3" /> 立即中止（Abort）
            </Button>
          )}
        </div>
      </div>

      <div className="space-y-4 px-4 py-4">
        {error && <ErrorState message={error} />}
        <div className="grid gap-4 sm:grid-cols-3">
          <Meter
            label="Turn / 上限"
            value={turn}
            max={maxTurns}
            display={`${turn}${maxTurns ? ` / ${maxTurns}` : " / —"}`}
          />
          <Meter
            label="Token / 上限"
            value={totalTokens}
            max={maxTokens}
            display={`${formatNumber(totalTokens)}${maxTokens ? ` / ${formatNumber(maxTokens)}` : " / —"}`}
            tone="blue"
          />
          <Meter
            label="USD / 上限"
            value={estimatedUsd}
            max={maxCostUsd}
            display={`${formatUsd(estimatedUsd)}${maxCostUsd !== undefined ? ` / ${formatUsd(maxCostUsd)}` : " / —"}`}
            tone="gold"
          />
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[10px] text-[#6f8196]">
          <span>
            input <span className="font-mono text-[#9fb0c1]">{formatNumber(inputTokens)}</span>
          </span>
          <span>
            output <span className="font-mono text-[#9fb0c1]">{formatNumber(outputTokens)}</span>
          </span>
          <span>
            finished tools <span className="font-mono text-[#9fb0c1]">{stepCount}</span>
          </span>
          <span>
            events <span className="font-mono text-[#9fb0c1]">{eventsMeta.length}</span>
          </span>
        </div>

        <div>
          <div className="mb-2 flex items-center gap-1.5 text-[11px] font-bold text-[#8d9aad]">
            <IconTerminal className="h-3.5 w-3.5" /> 每步工具時間軸
          </div>
          {steps.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[#243143] px-3 py-4 text-[11px] text-[#718096]">
              {isRunning ? "等待第一個工具事件…" : "此 Run 尚無工具事件紀錄。"}
            </div>
          ) : (
            <div className="flex gap-2 overflow-x-auto pb-1">
              {steps.map((step, index) => {
                const dotClass =
                  step.status === "ok"
                    ? "bg-[#45e6b4] shadow-[0_0_10px_rgba(69,230,180,0.55)]"
                    : step.status === "error"
                      ? "bg-[#ff7b72] shadow-[0_0_10px_rgba(255,123,114,0.55)]"
                      : "bg-[#62b6ff] pulse-dot";
                return (
                  <div key={`${step.seq}-${index}`} className="flex shrink-0 items-center gap-2">
                    <div
                      className={cn(
                        "w-[172px] rounded-xl border px-3 py-2",
                        step.status === "error"
                          ? "border-[#7c3330] bg-[#2a1212]"
                          : step.status === "running"
                            ? "border-[#2a5575] bg-[#0d1d2c]"
                            : "border-[#203a34] bg-[#0b1a17]",
                      )}
                      title={step.toolSummary}
                    >
                      <div className="flex items-center gap-2">
                        <span className={cn("h-2 w-2 shrink-0 rounded-full", dotClass)} />
                        <span className="truncate font-mono text-[11px] font-bold text-slate-100">
                          {step.toolName}
                        </span>
                        {step.turn !== undefined && (
                          <span className="ml-auto text-[9px] text-[#718096]">T{step.turn}</span>
                        )}
                      </div>
                      <div className="mt-1 flex items-center justify-between gap-2 text-[9px] text-[#7f8fa4]">
                        <span className="truncate">
                          {step.status === "ok"
                            ? "成功"
                            : step.status === "error"
                              ? "失敗 / CONTRACT_REJECTED"
                              : "執行中…"}
                          {step.toolSummary ? ` · ${step.toolSummary}` : ""}
                        </span>
                        <span className="shrink-0 font-mono">{formatTime(step.ts)}</span>
                      </div>
                    </div>
                    {index < steps.length - 1 && <span className="h-px w-3 bg-[#2a3647]" />}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}
