import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { Workspace, defaultRegistryDir, defaultTenantsRoot } from "../tenant/workspace";
import { CatalogDb } from "../db/catalog-db";
import { proposeStrategyWeights } from "../gates/learning-promoter";
import { loadEditorialPlan } from "./editorial-cadence";
import { buildAntiFatigueSnapshot } from "./anti-fatigue";
import { evaluateNewsjackCandidates } from "./newsjack-filter";
import type { NewsjackCandidateDto } from "../../shared/types";

export interface LoopSpec {
  check_cadence: string;
  acts_when: string;
  purpose: string;
  skills: string[];
  steps: string[];
  self_check: string;
  state_idempotency: string;
  stop_bailout: string;
  output: string;
  cooldown_sec?: number;
  always_escalate?: boolean;
  probe?: string;
  handler?: string;
}

export type LoopTickStatus =
  | "skipped_disabled"
  | "locked"
  | "skipped_cooldown"
  | "skipped_noop"
  | "escalated"
  | "completed"
  | "stub_not_implemented";

export interface LoopSignal {
  key: string;
  label?: string;
  severity?: "info" | "warn" | "critical";
  message?: string;
  data?: unknown;
}

export interface LoopTickResult {
  loop_id: string;
  tenant_id: string;
  brand_id: string;
  status: LoopTickStatus;
  detail?: string;
  output_path?: string;
  output_abs_path?: string;
  signals?: LoopSignal[];
  proposal_path?: string;
}

export interface LoopTickOptions {
  signals?: LoopSignal[];
  probe?: (
    context: LoopTickContext,
  ) => LoopSignal[] | Promise<LoopSignal[]>;
  handlers?: Record<string, (context: LoopTickContext) => void | Promise<void>>;
  db?: CatalogDb;
  now?: Date | string;
  lockTtlSec?: number;
  minImpressions?: number;
}

export interface LoopTickContext {
  tenantId: string;
  brandId: string;
  loopId: string;
  spec: LoopSpec;
  tenantDir: string;
  brandComplianceLevel?: string;
  workspace: Workspace;
  db: CatalogDb;
  signals: LoopSignal[];
  nowIso: string;
}

export interface LoopSchedulerOptions {
  workspace?: Workspace;
  tenantsRoot?: string;
  registryDir?: string;
  db?: CatalogDb;
  now?: () => Date | string;
  probe?: LoopTickOptions["probe"];
  handlers?: LoopTickOptions["handlers"];
}

export interface LoopScheduler {
  tick(tenantId: string, brandId: string, loopId: string, options?: LoopTickOptions): Promise<LoopTickResult>;
}

const REQUIRED_STRING_FIELDS = [
  "check_cadence",
  "acts_when",
  "purpose",
  "self_check",
  "state_idempotency",
  "stop_bailout",
  "output",
] as const;
const REQUIRED_ARRAY_FIELDS = ["skills", "steps"] as const;

export function validateLoopSpec(spec: unknown, loopId: string): LoopSpec {
  if (!spec || typeof spec !== "object") {
    throw new Error(`loop ${loopId} 定義不是物件`);
  }
  const obj = spec as Record<string, unknown>;
  const missing: string[] = [];
  for (const field of REQUIRED_STRING_FIELDS) {
    const value = obj[field];
    if (typeof value !== "string" || value.trim().length === 0) missing.push(field);
  }
  for (const field of REQUIRED_ARRAY_FIELDS) {
    const value = obj[field];
    if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== "string" || item.trim().length === 0)) {
      missing.push(field);
    }
  }
  if (missing.length > 0) {
    throw new Error(`loop ${loopId} 缺少或空白必要 9 要素：${missing.join(", ")}`);
  }
  return obj as unknown as LoopSpec;
}

function loadLoopSpec(registryDir: string, loopId: string): LoopSpec {
  const file = path.join(registryDir, "loops", `${loopId}.yaml`);
  if (!fs.existsSync(file)) throw new Error(`找不到 loop 定義：${file}`);
  const parsed = parseYaml(fs.readFileSync(file, "utf8"));
  return validateLoopSpec(parsed, loopId);
}

function safeTimestamp(iso: string): string {
  return iso.replace(/[:.]/g, "-");
}

function parseNow(value: Date | string | undefined): Date {
  if (value instanceof Date) return new Date(value.getTime());
  if (typeof value === "string") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}

function defaultProbe(context: LoopTickContext): LoopSignal[] {
  if (context.loopId === "weekly-competitor-watch") {
    // 通用競品與市場動態巡檢：由外部訊號源（選配 probe 或 signals）注入；
    // 沒有新訊號時保持 noop，不執行任何第三方腳本。
    return [];
  }
  if (context.loopId === "daily-trend-newsjack") {
    // 無外部訊號源時安全 noop；外部可透過 signals 或 probe 注入候選熱點。
    return [];
  }
  if (context.loopId === "campaign-postmortem") {
    const metrics = context.db.queryPerformanceMetrics({ brandId: context.brandId });
    if (metrics.length === 0) return [];
    const lastId = metrics[metrics.length - 1]!.id;
    return [
      {
        key: `postmortem:${context.brandId}:${metrics.length}:${lastId}`,
        label: "成效數據更新",
        severity: "info",
        message: `共有 ${metrics.length} 筆成效數據可產出權重提案`,
      },
    ];
  }
  return [];
}

function writeStateAtomic(stateFile: string, stateJson: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(stateJson, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, stateFile);
}

export class DefaultLoopScheduler implements LoopScheduler {
  readonly workspace: Workspace;
  readonly registryDir: string;
  readonly defaultDb?: CatalogDb;
  readonly defaultNow?: () => Date | string;
  readonly defaultProbe?: LoopTickOptions["probe"];
  readonly defaultHandlers?: LoopTickOptions["handlers"];

  constructor(options: LoopSchedulerOptions = {}) {
    this.workspace =
      options.workspace ??
      new Workspace(
        options.tenantsRoot ?? defaultTenantsRoot(),
        options.registryDir ?? defaultRegistryDir(),
      );
    this.registryDir = options.registryDir ?? this.workspace.registryDir;
    this.defaultDb = options.db;
    this.defaultNow = options.now;
    this.defaultProbe = options.probe;
    this.defaultHandlers = options.handlers;
  }

  async tick(
    tenantId: string,
    brandId: string,
    loopId: string,
    options: LoopTickOptions = {},
  ): Promise<LoopTickResult> {
    const spec = loadLoopSpec(this.registryDir, loopId);
    const tenant = this.workspace.loadTenant(tenantId);
    if (tenant.loops_enabled !== true) {
      return {
        loop_id: loopId,
        tenant_id: tenantId,
        brand_id: brandId,
        status: "skipped_disabled",
        detail: "tenant.yaml loops_enabled 非 true（Kill Switch 生效）",
      };
    }
    const brand = this.workspace.loadBrand(tenantId, brandId);
    const tenantDir = this.workspace.tenantDir(tenantId);
    const nowDate = parseNow(options.now ?? this.defaultNow?.());
    const nowIso = nowDate.toISOString();
    const ts = safeTimestamp(nowIso);

    let ownedDb: CatalogDb | null = null;
    const db = options.db ?? this.defaultDb ?? (ownedDb = CatalogDb.open(tenantDir));
    const owner = `owner-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const lockTtlSec = options.lockTtlSec ?? 300;
    let acquired = false;
    try {
      acquired = db.acquireLoopLock(tenantId, brandId, loopId, owner, lockTtlSec, nowDate);
      if (!acquired) {
        return {
          loop_id: loopId,
          tenant_id: tenantId,
          brand_id: brandId,
          status: "locked",
          detail: "loop_locks 已有未過期鎖",
        };
      }
      const loopDir = path.join(tenantDir, "loops", brandId, loopId);
      const stateFile = path.join(loopDir, "state.json");
      const state: Record<string, any> = fs.existsSync(stateFile)
        ? JSON.parse(fs.readFileSync(stateFile, "utf8"))
        : { last_run_at: null, cooldown_until: null, handled_keys: [] };
      if (!Array.isArray(state.handled_keys)) state.handled_keys = [];

      if (state.cooldown_until && new Date(state.cooldown_until).getTime() > nowDate.getTime()) {
        return {
          loop_id: loopId,
          tenant_id: tenantId,
          brand_id: brandId,
          status: "skipped_cooldown",
          detail: `冷卻中至 ${String(state.cooldown_until)}`,
        };
      }

      let signals: LoopSignal[];
      if (options.signals) {
        signals = options.signals;
      } else {
        const contextBase: LoopTickContext = {
          tenantId,
          brandId,
          loopId,
          spec,
          tenantDir,
          brandComplianceLevel: brand.compliance_level,
          workspace: this.workspace,
          db,
          signals: [],
          nowIso,
        };
        const probeFn = options.probe ?? this.defaultProbe ?? defaultProbe;
        signals = await probeFn(contextBase);
      }
      const newSignals = signals.filter(
        (signal) => signal?.key && !state.handled_keys.includes(signal.key),
      );
      if (newSignals.length === 0) {
        return {
          loop_id: loopId,
          tenant_id: tenantId,
          brand_id: brandId,
          status: "skipped_noop",
          detail: "沒有新的異常訊號或訊號已處理",
        };
      }

      const runsDir = path.join(loopDir, "runs");
      fs.mkdirSync(runsDir, { recursive: true });
      const cooldownSec = Number(spec.cooldown_sec ?? 3600);
      const nextCooldownUntil = new Date(nowDate.getTime() + cooldownSec * 1000).toISOString();
      const reportLines = [
        `# Loop Run — ${loopId}`,
        "",
        `- 時間：${nowIso}`,
        `- 租戶：${tenantId}`,
        `- 品牌：${brandId}`,
        `- 目的：${spec.purpose}`,
        `- 檢查節奏：${spec.check_cadence}`,
        "",
        "## 觸發訊號",
        ...newSignals.map(
          (signal) =>
            `- \`${signal.key}\`（${signal.severity ?? "info"}）：${signal.message ?? signal.label ?? ""}`,
        ),
        "",
        "## 執行步驟",
        ...spec.steps.map((step, index) => `${index + 1}. ${step}`),
        "",
        "## 自我檢查",
        spec.self_check,
        "",
        "## 停止與退場",
        spec.stop_bailout,
        "",
        "## 預期輸出",
        spec.output,
      ];

      if (
        brand.compliance_level === "strict_financial" ||
        spec.always_escalate === true
      ) {
        const reportRel = path.posix.join(
          "loops",
          brandId,
          loopId,
          "runs",
          `${ts}_escalated.md`,
        );
        const reportAbs = path.join(tenantDir, reportRel);
        fs.writeFileSync(
          reportAbs,
          [
            ...reportLines,
            "",
            "> 高合規風險：此迴圈為 always_escalate／strict_financial，僅寫入待人工確認報告，未自動執行動作。",
            "",
          ].join("\n"),
          "utf8",
        );
        state.last_run_at = nowIso;
        state.cooldown_until = nextCooldownUntil;
        state.handled_keys = [...state.handled_keys, ...newSignals.map((s) => s.key)];
        state.last_output_path = reportRel;
        writeStateAtomic(stateFile, state);
        return {
          loop_id: loopId,
          tenant_id: tenantId,
          brand_id: brandId,
          status: "escalated",
          detail: "高合規風險，僅產出待人工確認報告",
          output_path: reportRel,
          output_abs_path: reportAbs,
          signals: newSignals,
        };
      }

      const reportRel = path.posix.join("loops", brandId, loopId, "runs", `${ts}.md`);
      const reportAbs = path.join(tenantDir, reportRel);
      let proposalRel: string | undefined;
      let proposalAbs: string | undefined;
      const handler = options.handlers?.[loopId] ?? this.defaultHandlers?.[loopId];
      const context: LoopTickContext = {
        tenantId,
        brandId,
        loopId,
        spec,
        tenantDir,
        brandComplianceLevel: brand.compliance_level,
        workspace: this.workspace,
        db,
        signals: newSignals,
        nowIso,
      };
      if (handler) {
        await handler(context);
      }
      if (loopId === "daily-trend-newsjack") {
        const loaded = loadEditorialPlan(context.workspace.brandDir(context.tenantId, context.brandId));
        const snapshot = buildAntiFatigueSnapshot({
          workspace: context.workspace,
          tenantId: context.tenantId,
          brandId: context.brandId,
          now: context.nowIso,
          plan: loaded.plan,
          planIsDefault: loaded.is_default,
        });
        const candidates: NewsjackCandidateDto[] = context.signals.map((signal) => {
          const data =
            signal.data && typeof signal.data === "object" && !Array.isArray(signal.data)
              ? (signal.data as Record<string, unknown>)
              : {};
          const title =
            typeof data.title === "string" && data.title.trim()
              ? data.title.trim()
              : String(signal.label ?? signal.message ?? signal.key);
          return {
            title,
            ...(typeof data.summary === "string" ? { summary: data.summary } : {}),
            ...(typeof data.source === "string" ? { source: data.source } : {}),
            ...(typeof data.url === "string" ? { url: data.url } : {}),
            ...(typeof data.published_at === "string" ? { published_at: data.published_at } : {}),
            ...(typeof data.fingerprint === "string"
              ? { fingerprint: data.fingerprint }
              : { fingerprint: String(signal.key) }),
          };
        });
        const evaluation = evaluateNewsjackCandidates({
          plan: loaded.plan,
          snapshot,
          candidates,
        });
        proposalRel = path.posix.join(
          "loops",
          brandId,
          loopId,
          "runs",
          `${ts}_newsjack_briefs.json`,
        );
        proposalAbs = path.join(tenantDir, proposalRel);
        fs.writeFileSync(
          proposalAbs,
          JSON.stringify(
            {
              loop_id: loopId,
              brand_id: brandId,
              generated_at: context.nowIso,
              plan_sha256: loaded.sha256,
              snapshot: {
                cooldown_days: snapshot.cooldown_days,
                blocked_fingerprints: snapshot.blocked_fingerprints,
                overused_lenses: snapshot.overused_lenses,
                recommended_next_slot: snapshot.recommended_next_slot,
              },
              ...evaluation,
            },
            null,
            2,
          ) + "\n",
          "utf8",
        );
        reportLines.push(
          "",
          "## 時事借勢評估結果（0-token 機械濾網）",
          `- 候選數：${evaluation.counts.total}；通過：${evaluation.counts.approved_brief ?? 0}；危機攔截：${evaluation.counts.rejected_crisis ?? 0}；低相關：${evaluation.counts.rejected_low_relevance ?? 0}；冷卻去重：${evaluation.counts.rejected_cooldown ?? 0}`,
          `- 結構化提案：\`${proposalRel}\``,
          ...evaluation.results.flatMap((result) => {
            const lines = [
              `- [${result.status}] ${result.candidate.title}：${result.reason}`,
            ];
            if (result.newsjack_brief) {
              lines.push(
                `  - 建議切角：${result.newsjack_brief.angle}`,
                `  - 配對：視角 ${result.newsjack_brief.perspective_lens}／支柱 ${result.newsjack_brief.pillar_name}／source_trigger=${result.newsjack_brief.source_trigger}／指紋 ${result.newsjack_brief.topic_fingerprint}`,
                `  - 安全聲明：${result.newsjack_brief.safety_note}`,
              );
            }
            return lines;
          }),
        );
      }
      if (loopId === "campaign-postmortem") {
        const metrics = db.queryPerformanceMetrics({ brandId });
        const proposal = proposeStrategyWeights(metrics, {
          minImpressions: options.minImpressions ?? 100,
        });
        proposalRel = path.posix.join(
          "loops",
          brandId,
          loopId,
          "runs",
          `${ts}_strategy_weights_proposal.json`,
        );
        proposalAbs = path.join(tenantDir, proposalRel);
        fs.writeFileSync(proposalAbs, JSON.stringify(proposal, null, 2) + "\n", "utf8");
        reportLines.push(
          "",
          "## 成效權重提案",
          `- 提案檔：\`${proposalRel}\`（未覆寫 strategy_weights.json）`,
          ...proposal.axes.map(
            (axis) =>
              `- ${axis.selling_axis}：impressions=${axis.impressions}, clicks=${axis.clicks}, conversions=${axis.conversions}, ctr=${axis.ctr.toFixed(4)}, conversion_rate=${axis.conversion_rate.toFixed(4)}, status=${axis.status}, suggested_weight=${axis.suggested_weight.toFixed(4)}`,
          ),
        );
      }
      fs.writeFileSync(reportAbs, reportLines.join("\n") + "\n", "utf8");
      state.last_run_at = nowIso;
      state.cooldown_until = nextCooldownUntil;
      state.handled_keys = [...state.handled_keys, ...newSignals.map((s) => s.key)];
      state.last_output_path = reportRel;
      writeStateAtomic(stateFile, state);
      return {
        loop_id: loopId,
        tenant_id: tenantId,
        brand_id: brandId,
        status: "completed",
        output_path: reportRel,
        output_abs_path: reportAbs,
        ...(proposalRel ? { proposal_path: proposalRel } : {}),
        signals: newSignals,
      };
    } finally {
      if (acquired) {
        try {
          db.releaseLoopLock(tenantId, brandId, loopId, owner);
        } catch {
          // ignore
        }
      }
      ownedDb?.close();
    }
  }
}
