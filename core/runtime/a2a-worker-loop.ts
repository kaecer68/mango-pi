/**
 * Phase 3 A2A 背景 worker loop（server 內部；不暴露 HTTP）。
 * 依序 claim queued task；單 tick 不重入；handler 以注入 callback 便於測試。
 */
import type { A2AWorkerRunOutcome } from "./a2a-worker";

export interface A2AWorkerLoopTarget {
  tenantId: string;
  taskId: string;
}

export interface A2AWorkerLoopOptions {
  listQueued: () => Promise<A2AWorkerLoopTarget[]> | A2AWorkerLoopTarget[];
  runTask: (target: A2AWorkerLoopTarget) => Promise<A2AWorkerRunOutcome>;
  intervalMs?: number;
  maxPerTick?: number;
  signal?: AbortSignal;
  autoStart?: boolean;
  onOutcome?: (target: A2AWorkerLoopTarget, outcome: A2AWorkerRunOutcome) => void;
  onError?: (target: A2AWorkerLoopTarget, error: unknown) => void;
  reconcile?: () => void | Promise<void>;
}

export interface A2AWorkerLoopHandle {
  stop: () => void;
  tick: () => Promise<number>;
  isStopped: () => boolean;
}

export function createA2AWorkerLoop(options: A2AWorkerLoopOptions): A2AWorkerLoopHandle {
  const intervalMs = Math.max(50, options.intervalMs ?? 2000);
  const maxPerTick = Math.max(1, Math.floor(options.maxPerTick ?? 5));
  let stopped = options.signal?.aborted === true;
  let ticking = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let tickCount = 0;

  options.signal?.addEventListener(
    "abort",
    () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    { once: true },
  );

  const tick = async (): Promise<number> => {
    if (stopped || ticking) return 0;
    ticking = true;
    let processed = 0;
    try {
      if (options.reconcile) {
        try {
          await options.reconcile();
        } catch (error) {
          options.onError?.({ tenantId: "*", taskId: "*" }, error);
        }
      }
      let targets: A2AWorkerLoopTarget[] = [];
      try {
        targets = await options.listQueued();
      } catch (error) {
        const target = { tenantId: "*", taskId: "*" };
        options.onError?.(target, error);
      }
      for (const target of targets.slice(0, maxPerTick)) {
        if (stopped) break;
        try {
          const outcome = await options.runTask(target);
          processed += 1;
          options.onOutcome?.(target, outcome);
        } catch (error) {
          processed += 1;
          options.onError?.(target, error);
        }
      }
      tickCount += 1;
      return processed;
    } finally {
      ticking = false;
    }
  };

  const schedule = () => {
    if (stopped) return;
    const delay = tickCount === 0 ? 0 : intervalMs;
    timer = setTimeout(async () => {
      timer = null;
      await tick();
      schedule();
    }, delay);
    timer.unref?.();
  };

  if (options.autoStart !== false && !stopped) {
    schedule();
  }

  return {
    tick,
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    isStopped: () => stopped,
  };
}
