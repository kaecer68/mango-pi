import fs from "node:fs";
import path from "node:path";
import { ConflictError } from "./yaml-guard";
import { sanitizeErrorMessage } from "./error-sanitize";
import { CampaignEngine, type CampaignState } from "../engine/state-machine";
import { resolveImageAdapter } from "../../adapters/image/resolver";
import type { RoleExecutionEvent } from "./agent-factory";
import type {
  RunEvent,
  RunEventType,
  RunInfo,
  RunStatus,
} from "../../shared/types";

export interface RunEngineContext {
  runId?: string;
  tenantId: string;
  brandId: string;
  campaignId: string;
  action?: string;
  stageId?: string | null;
  onEvent?: (ev: RoleExecutionEvent & { stageId: string }) => void;
  abortSignal?: AbortSignal;
}

export type RunEngineFactory = (
  context: RunEngineContext,
) => CampaignEngine | Promise<CampaignEngine>;

export interface RunManagerOptions {
  tenantsRoot: string;
  registryDir: string;
  engineFactory?: RunEngineFactory;
  homeSkillsDir?: string;
  /** Phase 2B：傳給預設 engineFactory（flag on 的 headless bot resolver）；flag off 不影響舊行為。 */
  botRouterEnabled?: boolean;
  configPath?: string;
  credentialsPath?: string;
  modelCatalogCachePath?: string;
  providerCenterEnv?: Record<string, string | undefined>;
}

export type RunEmitInput = {
  type: RunEventType;
  [key: string]: unknown;
};

export interface StartRunContext {
  runId: string;
  tenantId: string;
  brandId: string;
  campaignId: string;
  emit: (event: RunEmitInput) => RunEvent;
  abortSignal: AbortSignal;
}

export interface StartRunOptions {
  tenantId: string;
  brandId: string;
  campaignId: string;
  action: string;
  stageId?: string;
  fn: (context: StartRunContext) => Promise<unknown> | unknown;
}

export interface RunManagerFilter {
  tenantId?: string;
  brandId?: string;
  campaignId?: string;
  status?: RunStatus | string;
  limit?: number;
}

export interface ReconcileItem {
  tenant_id: string;
  brand_id: string;
  campaign_id: string;
  run_id: string | null;
  pid: number | null;
  stages: string[];
}

export interface ReconcileResult {
  repaired: number;
  count: number;
  repairedCount: number;
  items: ReconcileItem[];
  details: ReconcileItem[];
}

interface ActiveRun {
  runId: string;
  campaignKey: string;
  tenantId: string;
  brandId: string;
  campaignId: string;
  meta: RunInfo;
  controller: AbortController;
  eventsPath: string;
  events: RunEvent[];
  subscribers: Set<(event: RunEvent) => void>;
  emit?: (event: RunEmitInput) => RunEvent;
  done?: Promise<void>;
}

function nowIso(): string {
  return new Date().toISOString();
}

function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

function reclaimRunningStages(campaignDir: string, error: string, finishedAt: string): void {
  const statePath = path.join(campaignDir, "campaign_state.json");
  if (!fs.existsSync(statePath)) return;
  try {
    const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
      stages?: Record<string, Record<string, unknown>>;
      updated_at?: string;
    };
    if (!state.stages || typeof state.stages !== "object") return;
    let changed = false;
    for (const stage of Object.values(state.stages)) {
      if (!stage || typeof stage !== "object" || stage.status !== "running") continue;
      stage.status = "interrupted";
      stage.last_error = error;
      const history = Array.isArray(stage.gate_history) ? [...(stage.gate_history as unknown[])] : [];
      history.push({
        at: finishedAt,
        action: "failed",
        source: "run-manager",
        note: error,
      });
      stage.gate_history = history;
      changed = true;
    }
    if (changed) {
      state.updated_at = finishedAt;
      writeJsonAtomic(statePath, state);
    }
  } catch {
    // campaign_state 損壞或不可寫時，不得影響 run 收尾
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ESRCH";
  }
}

function campaignKey(tenantId: string, brandId: string, campaignId: string): string {
  return `${tenantId}/${brandId}/${campaignId}`;
}

export class RunManager {
  readonly tenantsRoot: string;
  readonly registryDir: string;
  readonly engineFactory?: RunEngineFactory;
  readonly homeSkillsDir?: string;
  private readonly botRouterOptions: {
    botRouterEnabled?: boolean;
    configPath?: string;
    credentialsPath?: string;
    modelCatalogCachePath?: string;
    providerCenterEnv?: Record<string, string | undefined>;
  };
  private readonly active = new Map<string, ActiveRun>();
  private readonly activeByCampaign = new Map<string, string>();

  constructor(options: RunManagerOptions) {
    this.tenantsRoot = options.tenantsRoot;
    this.registryDir = options.registryDir;
    this.engineFactory = options.engineFactory;
    this.homeSkillsDir = options.homeSkillsDir;
    this.botRouterOptions = {
      ...(options.botRouterEnabled !== undefined ? { botRouterEnabled: options.botRouterEnabled } : {}),
      ...(options.configPath ? { configPath: options.configPath } : {}),
      ...(options.credentialsPath ? { credentialsPath: options.credentialsPath } : {}),
      ...(options.modelCatalogCachePath ? { modelCatalogCachePath: options.modelCatalogCachePath } : {}),
      ...(options.providerCenterEnv ? { providerCenterEnv: options.providerCenterEnv } : {}),
    };
  }

  campaignDir(tenantId: string, brandId: string, campaignId: string): string {
    return path.join(this.tenantsRoot, tenantId, "campaigns", brandId, campaignId);
  }

  private repairDeadLock(
    lockPath: string,
    tenantId: string,
    brandId: string,
    campaignId: string,
    lockData: Record<string, unknown> | null,
  ): ReconcileItem | null {
    if (!fs.existsSync(lockPath)) return null;
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore race
    }
    const campaignDir = this.campaignDir(tenantId, brandId, campaignId);
    const statePath = path.join(campaignDir, "campaign_state.json");
    const stages: string[] = [];
    if (fs.existsSync(statePath)) {
      try {
        const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as CampaignState;
        const changed = Object.entries(state.stages ?? {}).filter(
          ([, st]) => st.status === "running",
        );
        for (const [stageId, st] of changed) {
          st.status = "interrupted";
          st.gate_history = Array.isArray(st.gate_history) ? st.gate_history : [];
          st.gate_history.push({
            at: nowIso(),
            action: "interrupted",
            source: "run-manager",
            note: `偵測到殘留 run_lock（pid ${String(lockData?.pid ?? "unknown")} 已不存在），已修復為 interrupted`,
          });
          stages.push(stageId);
        }
        state.updated_at = nowIso();
        writeJsonAtomic(statePath, state);
      } catch {
        // 狀態檔壞掉時仍移除殘留鎖
      }
    }
    const runId = typeof lockData?.run_id === "string" ? lockData.run_id : null;
    if (runId) {
      const metaPath = path.join(campaignDir, "runs", runId, "meta.json");
      if (fs.existsSync(metaPath)) {
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as RunInfo;
          if (meta.status === "running") {
            meta.status = "interrupted";
            meta.ended_at = meta.ended_at ?? nowIso();
            meta.error = meta.error ?? "行程已不存在，啟動時修復為 interrupted";
            writeJsonAtomic(metaPath, meta);
          }
        } catch {
          // ignore
        }
      }
    }
    return {
      tenant_id: tenantId,
      brand_id: brandId,
      campaign_id: campaignId,
      run_id: runId,
      pid: typeof lockData?.pid === "number" ? lockData.pid : null,
      stages,
    };
  }

  reconcileStaleLocks(): ReconcileResult {
    const items: ReconcileItem[] = [];
    if (!fs.existsSync(this.tenantsRoot)) {
      return { repaired: 0, count: 0, repairedCount: 0, items: [], details: [] };
    }
    for (const tenantEntry of fs.readdirSync(this.tenantsRoot, { withFileTypes: true })) {
      if (!tenantEntry.isDirectory() || tenantEntry.name.startsWith(".")) continue;
      const tenantId = tenantEntry.name;
      const campaignsDir = path.join(this.tenantsRoot, tenantId, "campaigns");
      if (!fs.existsSync(campaignsDir)) continue;
      for (const brandEntry of fs.readdirSync(campaignsDir, { withFileTypes: true })) {
        if (!brandEntry.isDirectory() || brandEntry.name.startsWith(".")) continue;
        const brandId = brandEntry.name;
        const brandCampaignsDir = path.join(campaignsDir, brandId);
        for (const campaignEntry of fs.readdirSync(brandCampaignsDir, { withFileTypes: true })) {
          if (!campaignEntry.isDirectory() || campaignEntry.name.startsWith(".")) continue;
          const campaignId = campaignEntry.name;
          const lockPath = path.join(brandCampaignsDir, campaignId, "run_lock.json");
          if (!fs.existsSync(lockPath)) continue;
          let lockData: Record<string, unknown> | null = null;
          try {
            lockData = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Record<string, unknown>;
          } catch {
            lockData = null;
          }
          const pid = Number(lockData?.pid);
          if (lockData && isPidAlive(pid)) continue;
          const repaired = this.repairDeadLock(
            lockPath,
            tenantId,
            brandId,
            campaignId,
            lockData,
          );
          if (repaired) items.push(repaired);
        }
      }
    }
    return {
      repaired: items.length,
      count: items.length,
      repairedCount: items.length,
      items,
      details: items,
    };
  }

  assertCampaignIdle(tenantId: string, brandId: string, campaignId: string): void {
    const key = campaignKey(tenantId, brandId, campaignId);
    if (this.activeByCampaign.has(key)) {
      throw new ConflictError(`Campaign ${campaignId} 已有執行中的 Run`);
    }
    const lockPath = path.join(this.campaignDir(tenantId, brandId, campaignId), "run_lock.json");
    if (!fs.existsSync(lockPath)) return;
    try {
      const lock = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Record<string, unknown>;
      const pid = Number(lock.pid);
      if (isPidAlive(pid)) {
        throw new ConflictError(
          `Campaign ${campaignId} 已有其他 Run 正在執行（pid ${String(lock.pid)}）`,
        );
      }
    } catch (error) {
      if (error instanceof ConflictError) throw error;
    }
  }

  async startRun(options: StartRunOptions): Promise<RunInfo> {
    const { tenantId, brandId, campaignId, action, stageId, fn } = options;
    const campaignDir = this.campaignDir(tenantId, brandId, campaignId);
    if (!fs.existsSync(campaignDir)) {
      const error = new Error(`找不到 Campaign 目錄：${campaignId}`) as Error & {
        statusCode?: number;
      };
      error.statusCode = 404;
      throw error;
    }
    const key = campaignKey(tenantId, brandId, campaignId);
    if (this.activeByCampaign.has(key)) {
      throw new ConflictError(`Campaign ${campaignId} 已有執行中的 Run`);
    }
    const lockPath = path.join(campaignDir, "run_lock.json");
    if (fs.existsSync(lockPath)) {
      let lockData: Record<string, unknown> | null = null;
      try {
        lockData = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Record<string, unknown>;
      } catch {
        lockData = null;
      }
      if (lockData && isPidAlive(Number(lockData.pid))) {
        throw new ConflictError(
          `Campaign ${campaignId} 已有其他 Run 正在執行（pid ${String(lockData.pid)}）`,
        );
      }
      // 殘留死鎖：先修復再繼續。
      this.repairDeadLock(lockPath, tenantId, brandId, campaignId, lockData);
    }

    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const runDir = path.join(campaignDir, "runs", runId);
    fs.mkdirSync(runDir, { recursive: true });
    const eventsPath = path.join(runDir, "events.jsonl");
    fs.writeFileSync(eventsPath, "", "utf8");
    const startedAt = nowIso();
    const meta: RunInfo = {
      run_id: runId,
      tenant_id: tenantId,
      brand_id: brandId,
      campaign_id: campaignId,
      action,
      stage_id: stageId ?? null,
      status: "running",
      pid: process.pid,
      started_at: startedAt,
      ended_at: null,
      events_count: 0,
      error: null,
    };
    writeJsonAtomic(path.join(runDir, "meta.json"), meta);
    writeJsonAtomic(lockPath, {
      run_id: runId,
      pid: process.pid,
      stage_id: stageId ?? null,
      started_at: startedAt,
      action,
    });

    const controller = new AbortController();
    const active: ActiveRun = {
      runId,
      campaignKey: key,
      tenantId,
      brandId,
      campaignId,
      meta,
      controller,
      eventsPath,
      events: [],
      subscribers: new Set(),
      done: undefined,
    };

    const emit = (input: RunEmitInput): RunEvent => {
      const event = {
        ...input,
        seq: active.meta.events_count! + 1,
        ts: nowIso(),
        run_id: runId,
      } as RunEvent;
      active.meta.events_count = event.seq;
      active.events.push(event);
      fs.appendFileSync(active.eventsPath, `${JSON.stringify(event)}\n`, "utf8");
      for (const listener of [...active.subscribers]) {
        try {
          listener(event);
        } catch {
          // 訂閱者錯誤不得影響 run
        }
      }
      return event;
    };
    active.emit = emit;
    this.active.set(runId, active);
    this.activeByCampaign.set(key, runId);
    emit({ type: "run_start", action, stage_id: stageId ?? null });

    active.done = (async () => {
      let status: RunStatus = "completed";
      let error: string | null = null;
      try {
        await fn({
          runId,
          tenantId,
          brandId,
          campaignId,
          emit,
          abortSignal: controller.signal,
        });
        if (controller.signal.aborted) status = "aborted";
      } catch (caught) {
        if (controller.signal.aborted) {
          status = "aborted";
        } else {
          status = "failed";
          error = sanitizeErrorMessage(caught instanceof Error ? caught.message : String(caught));
        }
      }
      const finishedAt = nowIso();
      if (status === "failed") {
        reclaimRunningStages(campaignDir, error ?? "執行失敗", finishedAt);
      }
      active.meta.status = status;
      active.meta.ended_at = finishedAt;
      active.meta.error = error;
      try {
        emit({
          type: "run_end",
          status,
          ...(error ? { error } : {}),
        });
      } catch {
        // ignore
      }
      active.meta.events_count = active.events.length;
      writeJsonAtomic(path.join(runDir, "meta.json"), active.meta);
      try {
        if (fs.existsSync(lockPath)) {
          const currentLock = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Record<
            string,
            unknown
          >;
          if (currentLock.run_id === runId) fs.unlinkSync(lockPath);
        }
      } catch {
        try {
          if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
        } catch {
          // ignore
        }
      }
      this.active.delete(runId);
      if (this.activeByCampaign.get(key) === runId) this.activeByCampaign.delete(key);
    })();

    return { ...meta };
  }

  async waitForRun(runId: string, timeoutMs = 10_000): Promise<RunInfo | null> {
    const active = this.active.get(runId);
    if (active?.done) {
      await Promise.race([
        active.done,
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
      return this.getRun(runId);
    }
    return this.getRun(runId);
  }

  abort(runId: string): boolean {
    const active = this.active.get(runId);
    if (!active || active.meta.status !== "running") return false;
    if (active.controller.signal.aborted) return false;
    active.controller.abort();
    try {
      active.emit?.({ type: "abort_requested" });
    } catch {
      // ignore
    }
    return true;
  }

  private locateRunDir(runId: string): string | null {
    if (!fs.existsSync(this.tenantsRoot)) return null;
    for (const tenantEntry of fs.readdirSync(this.tenantsRoot, { withFileTypes: true })) {
      if (!tenantEntry.isDirectory() || tenantEntry.name.startsWith(".")) continue;
      const campaignsDir = path.join(this.tenantsRoot, tenantEntry.name, "campaigns");
      if (!fs.existsSync(campaignsDir)) continue;
      let brandEntries: fs.Dirent[] = [];
      try {
        brandEntries = fs.readdirSync(campaignsDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const brandEntry of brandEntries) {
        if (!brandEntry.isDirectory() || brandEntry.name.startsWith(".")) continue;
        const brandDir = path.join(campaignsDir, brandEntry.name);
        let campaignEntries: fs.Dirent[] = [];
        try {
          campaignEntries = fs.readdirSync(brandDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const campaignEntry of campaignEntries) {
          if (!campaignEntry.isDirectory() || campaignEntry.name.startsWith(".")) continue;
          const candidate = path.join(brandDir, campaignEntry.name, "runs", runId);
          if (fs.existsSync(path.join(candidate, "meta.json"))) return candidate;
        }
      }
    }
    return null;
  }

  getRun(runId: string): RunInfo | null {
    const active = this.active.get(runId);
    if (active) return { ...active.meta, events_count: active.events.length };
    const runDir = this.locateRunDir(runId);
    if (!runDir) return null;
    try {
      return JSON.parse(fs.readFileSync(path.join(runDir, "meta.json"), "utf8")) as RunInfo;
    } catch {
      return null;
    }
  }

  listRuns(filter: RunManagerFilter = {}): RunInfo[] {
    const byId = new Map<string, RunInfo>();
    for (const active of this.active.values()) {
      byId.set(active.runId, { ...active.meta, events_count: active.events.length });
    }
    if (fs.existsSync(this.tenantsRoot)) {
      for (const tenantEntry of fs.readdirSync(this.tenantsRoot, { withFileTypes: true })) {
        if (!tenantEntry.isDirectory() || tenantEntry.name.startsWith(".")) continue;
        const tenantId = tenantEntry.name;
        if (filter.tenantId && filter.tenantId !== tenantId) continue;
        const campaignsDir = path.join(this.tenantsRoot, tenantId, "campaigns");
        if (!fs.existsSync(campaignsDir)) continue;
        for (const brandEntry of fs.readdirSync(campaignsDir, { withFileTypes: true })) {
          if (!brandEntry.isDirectory() || brandEntry.name.startsWith(".")) continue;
          const brandId = brandEntry.name;
          if (filter.brandId && filter.brandId !== brandId) continue;
          const brandDir = path.join(campaignsDir, brandId);
          for (const campaignEntry of fs.readdirSync(brandDir, { withFileTypes: true })) {
            if (!campaignEntry.isDirectory() || campaignEntry.name.startsWith(".")) continue;
            const campaignId = campaignEntry.name;
            if (filter.campaignId && filter.campaignId !== campaignId) continue;
            const runsDir = path.join(brandDir, campaignId, "runs");
            if (!fs.existsSync(runsDir)) continue;
            for (const runEntry of fs.readdirSync(runsDir, { withFileTypes: true })) {
              if (!runEntry.isDirectory()) continue;
              const metaPath = path.join(runsDir, runEntry.name, "meta.json");
              if (!fs.existsSync(metaPath)) continue;
              try {
                const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as RunInfo;
                if (!byId.has(meta.run_id)) byId.set(meta.run_id, meta);
              } catch {
                // skip corrupted meta
              }
            }
          }
        }
      }
    }
    let runs = [...byId.values()];
    if (filter.status) runs = runs.filter((run) => run.status === filter.status);
    runs.sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
    const limit = filter.limit && filter.limit > 0 ? filter.limit : 100;
    return runs.slice(0, limit);
  }

  readEvents(runId: string): RunEvent[] {
    const active = this.active.get(runId);
    const eventsPath =
      active?.eventsPath ?? (() => {
        const runDir = this.locateRunDir(runId);
        return runDir ? path.join(runDir, "events.jsonl") : null;
      })();
    if (!eventsPath || !fs.existsSync(eventsPath)) return [];
    const raw = fs.readFileSync(eventsPath, "utf8");
    const events: RunEvent[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        events.push(JSON.parse(trimmed) as RunEvent);
      } catch {
        // skip partial/corrupt line
      }
    }
    return events;
  }

  subscribe(runId: string, listener: (event: RunEvent) => void): () => void {
    const active = this.active.get(runId);
    if (!active) {
      for (const event of this.readEvents(runId)) {
        try {
          listener(event);
        } catch {
          // ignore listener errors during replay
        }
      }
      return () => {};
    }
    active.subscribers.add(listener);
    return () => {
      active.subscribers.delete(listener);
    };
  }

  async createEngineForRun(context: RunEngineContext): Promise<CampaignEngine> {
    if (this.engineFactory) return await this.engineFactory(context);
    return new CampaignEngine({
      tenantsRoot: this.tenantsRoot,
      registryDir: this.registryDir,
      homeSkillsDir: this.homeSkillsDir,
      onEvent: context.onEvent,
      abortSignal: context.abortSignal,
      imageAdapter: resolveImageAdapter(),
      ...this.botRouterOptions,
    });
  }
}
