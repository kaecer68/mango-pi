import fs from "node:fs";
import path from "node:path";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Model } from "@mariozechner/pi-ai";
import {
  Workspace,
  defaultRegistryDir,
  defaultTenantsRoot,
} from "../tenant/workspace";
import type { BrandConfig, GateRules, TenantConfig } from "../tenant/workspace";
import { SandboxFs } from "../runtime/sandbox-fs";
import {
  createContractState,
  createContractTools,
} from "../runtime/contract-tool";
import {
  runIsolatedRole,
  loadMktConfig,
  resolveModelAlias,
  resolveAliasThinking,
  defaultMarketingOsDir,
  type MktConfig,
} from "../runtime/agent-factory";
import { composeSkills } from "../runtime/skill-composer";
import { loadPricingTable, type PricingTable } from "../runtime/circuit-breaker";
import {
  runDeterministicGate,
  summarizeGateResult,
  type Fetcher,
  type GateResult,
} from "../gates/deterministic-gate";
import { runCheckerGate, type CheckerDraft } from "../gates/checker-gate";
import { TraceLogger } from "./trace-logger";
import { CatalogDb } from "../db/catalog-db";
import { indexAsset } from "../db/asset-indexer";
import { runVisualProduction } from "./visual-production";
import type { RenderAdapter } from "../../adapters/base";
import type { LayoutRenderer } from "../../adapters/layout/layout-playwright";
import {
  buildBrandNonNegotiables,
  loadPipeline,
  loadRoleOverlay,
  loadRoleProfile,
  loadSchemaFile,
  normalizeContractName,
  safeTimestamp,
  type PipelineDefinition,
  type StageDefinition,
} from "./shared";

export type StageStatus =
  | "pending"
  | "running"
  | "waiting_gate"
  | "approved"
  | "revised"
  | "stale"
  | "halted"
  | "skipped";

export interface GateHistoryEntry {
  at: string;
  action: string;
  note?: string;
  verdict?: string;
  source?: string;
  actor?: string;
  detail?: unknown;
}

export interface RevisionNote {
  at: string;
  source: "human" | "checker" | "gate1a";
  note: string;
  attempt?: number;
}

export interface StageState {
  status: StageStatus;
  role: string;
  schema: string;
  artifact: string;
  requires_contracts: string[];
  provides: string;
  input_hashes: Record<string, string>;
  output_paths: string[];
  output_hashes: Record<string, string>;
  gate_history: GateHistoryEntry[];
  revision_notes: RevisionNote[];
  revision_count: number;
  attempts: number;
  started_at?: string;
  completed_at?: string;
  approved_at?: string;
  last_error?: string;
  last_gate1a?: Record<string, unknown>;
  last_review?: Record<string, unknown>;
  forced_keep?: boolean;
  forced_keep_reason?: string;
}

export interface InputSnapshotEntry {
  source_rel: string;
  snapshot_path: string;
  sha256: string;
  kind: string;
}

export interface SeedContractEntry {
  name: string;
  source_rel: string;
  snapshot_path: string;
  sha256: string;
  schema: string;
}

export interface CampaignState {
  schema_version: 1;
  campaign_id: string;
  tenant_id: string;
  brand_id: string;
  mode: "pro" | "lite";
  pipeline_id: string;
  created_at: string;
  updated_at: string;
  url?: string;
  product_id?: string;
  inputs_snapshot: InputSnapshotEntry[];
  seed_contracts: SeedContractEntry[];
  stages: Record<string, StageState>;
}

export interface CampaignEngineOptions {
  workspace?: Workspace;
  tenantsRoot?: string;
  registryDir?: string;
  homeSkillsDir?: string;
  mktConfig?: MktConfig;
  pricing?: PricingTable;
  pricingPath?: string;
  streamFn?: StreamFn;
  fetcher?: Fetcher;
  model?: Model<any>;
  catalogDb?: CatalogDb;
  recordToCatalog?: boolean;
  imageAdapter?: RenderAdapter;
  layoutRenderer?: LayoutRenderer;
}

export interface CreateCampaignOptions {
  tenantId: string;
  brandId: string;
  mode: "pro" | "lite";
  url?: string;
  from?: string;
  productId?: string;
  campaignId?: string;
}

interface ContractSource {
  name: string;
  json: unknown;
  paths: string[];
}

interface ResolvedContractSources {
  byName: Record<string, ContractSource>;
}

function nowIso(): string {
  return new Date().toISOString();
}

function validateJsonSchema(schema: Record<string, unknown>, data: unknown, label: string): void {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  if (!validate(data)) {
    const errors = (validate.errors ?? [])
      .map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`)
      .join("; ");
    throw new Error(`${label} Schema 驗證失敗：${errors}`);
  }
}

function collectFilesFromPointers(data: unknown, pointerFields: string[] | undefined): string[] {
  const fields = pointerFields ?? [];
  const out: string[] = [];
  const walk = (value: unknown, pointerIndex: number, pointerSegments: string[]): void => {
    if (pointerIndex >= pointerSegments.length) {
      if (typeof value === "string" && value.trim().length > 0) out.push(value);
      return;
    }
    const raw = pointerSegments[pointerIndex] ?? "";
    const isArray = raw.endsWith("[]");
    const key = isArray ? raw.slice(0, -2) : raw;
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const child = (value as Record<string, unknown>)[key];
    if (isArray) {
      if (Array.isArray(child)) {
        for (const item of child) walk(item, pointerIndex + 1, pointerSegments);
      }
    } else {
      walk(child, pointerIndex + 1, pointerSegments);
    }
  };
  for (const field of fields) {
    walk(data, 0, field.split(".").filter(Boolean));
  }
  return [...new Set(out)];
}

function hashPaths(sandbox: SandboxFs, paths: string[]): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const rel of [...new Set(paths)].sort()) {
    try {
      if (sandbox.exists(rel)) {
        hashes[rel] = sandbox.sha256(sandbox.readText(rel));
      }
    } catch {
      // 不存在的路徑不列入；由 stale 檢查另行處理
    }
  }
  return hashes;
}

export class CampaignEngine {
  readonly workspace: Workspace;
  readonly registryDir: string;
  readonly homeSkillsDir?: string;
  readonly mktConfig: MktConfig;
  readonly pricing?: PricingTable;
  readonly streamFn?: StreamFn;
  readonly fetcher?: Fetcher;
  readonly modelOverride?: Model<any>;
  readonly catalogDb?: CatalogDb;
  readonly recordToCatalog: boolean;
  readonly imageAdapter?: RenderAdapter;
  readonly layoutRenderer?: LayoutRenderer;

  constructor(options: CampaignEngineOptions = {}) {
    this.workspace =
      options.workspace ??
      new Workspace(options.tenantsRoot ?? defaultTenantsRoot(), options.registryDir ?? defaultRegistryDir());
    this.registryDir = options.registryDir ?? this.workspace.registryDir;
    this.homeSkillsDir = options.homeSkillsDir;
    this.mktConfig = options.mktConfig ?? loadMktConfig();
    if (options.pricing) {
      this.pricing = options.pricing;
    } else {
      const pricingPath = options.pricingPath ?? path.join(defaultMarketingOsDir(), "pricing.yaml");
      this.pricing = fs.existsSync(pricingPath) ? loadPricingTable(pricingPath) : undefined;
    }
    this.streamFn = options.streamFn;
    this.fetcher = options.fetcher;
    this.modelOverride = options.model;
    this.catalogDb = options.catalogDb;
    this.recordToCatalog = options.recordToCatalog !== false;
    this.imageAdapter = options.imageAdapter;
    this.layoutRenderer = options.layoutRenderer;
  }

  private openCatalog(tenantId: string): { db: CatalogDb | null; close: () => void } {
    if (this.catalogDb) return { db: this.catalogDb, close: () => {} };
    if (!this.recordToCatalog) return { db: null, close: () => {} };
    const db = CatalogDb.open(this.workspace.tenantDir(tenantId));
    return { db, close: () => db.close() };
  }

  private syncCampaign(db: CatalogDb | null, state: CampaignState): void {
    if (!db) return;
    const entries = Object.entries(state.stages);
    const statuses = entries.map(([, st]) => st.status);
    let status = "in_progress";
    if (statuses.includes("halted")) status = "halted";
    else if (statuses.includes("waiting_gate")) status = "waiting_gate";
    else if (statuses.includes("revised")) status = "revised";
    else if (statuses.includes("stale")) status = "stale";
    else if (entries.length > 0 && statuses.every((s) => s === "approved" || s === "skipped")) {
      status = "completed";
    }
    const current = entries.find(([, st]) => st.status !== "approved" && st.status !== "skipped");
    const currentStage = current ? current[0] : entries.length > 0 ? entries[entries.length - 1]![0] : null;
    let totalCost = 0;
    try {
      totalCost = db.summarizeUsage({ campaignId: state.campaign_id }).estimated_usd;
    } catch {
      totalCost = 0;
    }
    db.upsertCampaign({
      id: state.campaign_id,
      brand_id: state.brand_id,
      mode: state.mode,
      pipeline_id: state.pipeline_id,
      current_stage: currentStage,
      status,
      total_cost_usd: totalCost,
      created_at: state.created_at,
      updated_at: state.updated_at,
    });
  }

  campaignDir(tenantId: string, brandId: string, campaignId: string): string {
    return path.join(this.workspace.tenantDir(tenantId), "campaigns", brandId, campaignId);
  }

  private campaignSandbox(tenantId: string, brandId: string, campaignId: string): SandboxFs {
    const brand = this.workspace.loadBrand(tenantId, brandId);
    return new SandboxFs(this.campaignDir(tenantId, brandId, campaignId), {
      publicContacts: brand.public_contacts ?? [],
    });
  }

  private pipelineForMode(mode: "pro" | "lite"): PipelineDefinition {
    return loadPipeline(this.registryDir, mode === "pro" ? "full-launch" : "quick-campaign");
  }

  private initialStageState(stage: StageDefinition): StageState {
    return {
      status: "pending",
      role: stage.role,
      schema: stage.schema,
      artifact: stage.artifact,
      requires_contracts: stage.requires_contracts ?? [],
      provides: stage.provides,
      input_hashes: {},
      output_paths: [],
      output_hashes: {},
      gate_history: [],
      revision_notes: [],
      revision_count: 0,
      attempts: 0,
    };
  }

  async createCampaign(opts: CreateCampaignOptions): Promise<{ state: CampaignState; campaignDir: string }> {
    const tenant = this.workspace.loadTenant(opts.tenantId);
    const brand = this.workspace.loadBrand(opts.tenantId, opts.brandId);
    const pipeline = this.pipelineForMode(opts.mode);
    const campaignId =
      opts.campaignId ?? `camp-${safeTimestamp()}-${Math.random().toString(36).slice(2, 6)}`;
    if (!/^[a-zA-Z0-9._-]+$/.test(campaignId)) {
      throw new Error(`campaign_id 不合法：${campaignId}`);
    }
    const campaignDir = this.campaignDir(opts.tenantId, opts.brandId, campaignId);
    const statePath = path.join(campaignDir, "campaign_state.json");
    if (fs.existsSync(statePath)) {
      throw new Error(`campaign 已存在：${campaignDir}`);
    }
    fs.mkdirSync(path.join(campaignDir, "inputs"), { recursive: true });
    fs.mkdirSync(path.join(campaignDir, "drafts"), { recursive: true });
    fs.mkdirSync(path.join(campaignDir, "artifacts"), { recursive: true });
    const sandbox = new SandboxFs(campaignDir, { publicContacts: brand.public_contacts ?? [] });
    const brandDir = this.workspace.brandDir(opts.tenantId, opts.brandId);

    const state: CampaignState = {
      schema_version: 1,
      campaign_id: campaignId,
      tenant_id: opts.tenantId,
      brand_id: opts.brandId,
      mode: opts.mode,
      pipeline_id: pipeline.id,
      created_at: nowIso(),
      updated_at: nowIso(),
      ...(opts.url ? { url: opts.url } : { url: brand.base_url }),
      ...(opts.productId ? { product_id: opts.productId } : {}),
      inputs_snapshot: [],
      seed_contracts: [],
      stages: Object.fromEntries(pipeline.stages.map((stage) => [stage.id, this.initialStageState(stage)])),
    };

    const snapshotFile = (sourceAbs: string, snapshotRel: string, kind: string, sourceRel: string): InputSnapshotEntry => {
      if (!fs.existsSync(sourceAbs)) {
        throw new Error(`找不到要快照的品牌輸入檔：${sourceAbs}`);
      }
      const content = fs.readFileSync(sourceAbs, "utf8");
      const written = sandbox.writeText(snapshotRel, content);
      const entry: InputSnapshotEntry = {
        source_rel: sourceRel,
        snapshot_path: snapshotRel,
        sha256: written.sha256,
        kind,
      };
      state.inputs_snapshot.push(entry);
      return entry;
    };

    // 1) 品牌 context 快照（所有階段只讀快照）
    snapshotFile(
      path.join(brandDir, "product-marketing.md"),
      "inputs/product-marketing.md",
      "product-marketing",
      "product-marketing.md",
    );

    const catalogSource = path.join(brandDir, "products", "catalog.json");
    if (fs.existsSync(catalogSource)) {
      snapshotFile(catalogSource, "inputs/products/catalog.json", "product-catalog", "products/catalog.json");
    }

    // 2) 產品定位快照與 seed contract
    if (opts.productId) {
      if (!/^[a-zA-Z0-9_-]+$/.test(opts.productId)) {
        throw new Error(`product_id 不合法：${opts.productId}`);
      }
      const productSource = path.join(brandDir, "products", `${opts.productId}.json`);
      if (!fs.existsSync(productSource)) {
        throw new Error(`找不到產品定位檔：${productSource}`);
      }
      const entry = snapshotFile(
        productSource,
        `inputs/products/${opts.productId}.json`,
        "product-positioning",
        `products/${opts.productId}.json`,
      );
      const productJson = JSON.parse(fs.readFileSync(productSource, "utf8")) as unknown;
      const positioningSchema = loadSchemaFile(this.registryDir, "positioning.schema.json");
      validateJsonSchema(positioningSchema, productJson, `品牌產品檔 products/${opts.productId}.json`);
      state.seed_contracts.push({
        name: "positioning@v1",
        source_rel: `products/${opts.productId}.json`,
        snapshot_path: entry.snapshot_path,
        sha256: entry.sha256,
        schema: "positioning.schema.json",
      });
    }

    // 3) --from 切入驗證
    if (opts.from) {
      const startIndex = pipeline.stages.findIndex((stage) => stage.id === opts.from);
      if (startIndex < 0) {
        throw new Error(`pipeline ${pipeline.id} 不存在階段：${opts.from}`);
      }
      for (let i = 0; i < startIndex; i += 1) {
        const stage = pipeline.stages[i];
        if (stage) state.stages[stage.id]!.status = "skipped";
      }
      const startStage = pipeline.stages[startIndex]!;
      const availableContracts = new Set([
        ...state.seed_contracts.map((seed) => normalizeContractName(seed.name)),
        ...pipeline.stages
          .slice(0, startIndex)
          .map((stage) => normalizeContractName(stage.provides)),
      ]);
      for (const req of startStage.requires_contracts ?? []) {
        const norm = normalizeContractName(req);
        if (!availableContracts.has(norm)) {
          throw new Error(
            `無法從 ${opts.from} 切入：缺少上游契約 ${req}（可用產品定位檔 --product 或先完成前段階段）`,
          );
        }
        const seed = state.seed_contracts.find((s) => normalizeContractName(s.name) === norm);
        if (!seed) {
          // 若生產者階段被標為 skipped 且沒有 seed，代表無法滿足
          const producer = pipeline.stages.find((s) => normalizeContractName(s.provides) === norm);
          if (producer && state.stages[producer.id]?.status === "skipped") {
            throw new Error(`無法從 ${opts.from} 切入：缺少上游契約的 seed 快照 ${req}`);
          }
        }
      }
    }

    sandbox.writeJson("campaign_state.json", state);
    const catalog = this.openCatalog(opts.tenantId);
    try {
      this.syncCampaign(catalog.db, state);
    } finally {
      catalog.close();
    }
    return { state, campaignDir };
  }

  async startCampaign(opts: CreateCampaignOptions): Promise<{ state: CampaignState; campaignDir: string }> {
    const created = await this.createCampaign(opts);
    const state = await this.resumeCampaign(opts.tenantId, opts.brandId, created.state.campaign_id);
    return { state, campaignDir: created.campaignDir };
  }

  loadCampaignState(tenantId: string, brandId: string, campaignId: string): CampaignState {
    const sandbox = this.campaignSandbox(tenantId, brandId, campaignId);
    return sandbox.readJson<CampaignState>("campaign_state.json");
  }

  private saveCampaignState(sandbox: SandboxFs, state: CampaignState): void {
    state.updated_at = nowIso();
    sandbox.writeJson("campaign_state.json", state);
  }

  private findProducer(pipeline: PipelineDefinition, contractName: string): StageDefinition | undefined {
    const norm = normalizeContractName(contractName);
    return pipeline.stages.find((stage) => normalizeContractName(stage.provides) === norm);
  }

  private markDownstreamStale(state: CampaignState, pipeline: PipelineDefinition, stageId: string): void {
    const visited = new Set<string>();
    const queue = [stageId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const currentContract = normalizeContractName(pipeline.stages.find((s) => s.id === current)?.provides ?? "");
      for (const stage of pipeline.stages) {
        if (visited.has(stage.id)) continue;
        const requires = (stage.requires_contracts ?? []).map(normalizeContractName);
        if (!requires.includes(currentContract)) continue;
        visited.add(stage.id);
        const st = state.stages[stage.id];
        if (st && st.status !== "pending" && st.status !== "skipped") {
          st.status = "stale";
          st.forced_keep = false;
          st.forced_keep_reason = undefined;
          st.gate_history.push({
            at: nowIso(),
            action: "marked_stale",
            source: "engine",
            detail: { upstream_stage: current },
          });
        }
        queue.push(stage.id);
      }
    }
  }

  refreshStale(state: CampaignState, pipeline: PipelineDefinition, sandbox: SandboxFs): boolean {
    let changed = false;
    const maxPasses = pipeline.stages.length + 1;
    for (let pass = 0; pass < maxPasses; pass += 1) {
      let passChanged = false;
      for (const stageDef of pipeline.stages) {
        const st = state.stages[stageDef.id];
        if (!st) continue;
        if (st.status !== "approved" && st.status !== "waiting_gate") continue;
        if (st.forced_keep) continue;
        let staleReason: string | undefined;
        for (const req of stageDef.requires_contracts ?? []) {
          const norm = normalizeContractName(req);
          const producer = this.findProducer(pipeline, norm);
          if (producer && state.stages[producer.id]?.status !== "skipped") {
            const producerStatus = state.stages[producer.id]?.status;
            if (producerStatus !== "approved") {
              staleReason = `上游 ${producer.id} 狀態為 ${producerStatus}`;
              break;
            }
          }
        }
        if (!staleReason) {
          for (const [rel, hash] of Object.entries(st.input_hashes ?? {})) {
            try {
              if (!sandbox.exists(rel)) {
                staleReason = `輸入檔不存在：${rel}`;
                break;
              }
              const current = sandbox.sha256(sandbox.readText(rel));
              if (current !== hash) {
                staleReason = `輸入檔 hash 已變動：${rel}`;
                break;
              }
            } catch (error) {
              staleReason = `輸入檔驗證失敗 ${rel}：${error instanceof Error ? error.message : String(error)}`;
              break;
            }
          }
        }
        if (staleReason) {
          st.status = "stale";
          st.gate_history.push({
            at: nowIso(),
            action: "marked_stale",
            source: "engine",
            note: staleReason,
          });
          passChanged = true;
          changed = true;
        }
      }
      if (!passChanged) break;
    }
    return changed;
  }

  private resolveContractSources(
    state: CampaignState,
    pipeline: PipelineDefinition,
    sandbox: SandboxFs,
    stageDef: StageDefinition,
  ): ResolvedContractSources {
    const byName: Record<string, ContractSource> = {};
    for (const req of stageDef.requires_contracts ?? []) {
      const norm = normalizeContractName(req);
      const producer = this.findProducer(pipeline, norm);
      let resolved: ContractSource | undefined;
      if (producer && state.stages[producer.id]?.status !== "skipped") {
        const pst = state.stages[producer.id]!;
        if (pst.status !== "approved") {
          throw new Error(
            `階段 ${stageDef.id} 需要契約 ${req}，但生產者 ${producer.id} 狀態為 ${pst.status}（需先核准）`,
          );
        }
        const artifactPath = `artifacts/${producer.artifact}`;
        const json = sandbox.readJson<unknown>(artifactPath);
        const paths = pst.output_paths.length > 0 ? pst.output_paths : [artifactPath];
        resolved = { name: norm, json, paths };
      } else {
        const seed = state.seed_contracts.find((entry) => normalizeContractName(entry.name) === norm);
        if (seed) {
          const json = sandbox.readJson<unknown>(seed.snapshot_path);
          resolved = { name: norm, json, paths: [seed.snapshot_path] };
        }
      }
      if (!resolved) {
        throw new Error(`階段 ${stageDef.id} 找不到上游契約 ${req}`);
      }
      byName[norm] = resolved;
    }
    return { byName };
  }

  private collectStageInputHashes(
    state: CampaignState,
    sandbox: SandboxFs,
    sources: ResolvedContractSources,
  ): Record<string, string> {
    const paths: string[] = [];
    for (const snapshot of state.inputs_snapshot) paths.push(snapshot.snapshot_path);
    for (const source of Object.values(sources.byName)) paths.push(...source.paths);
    return hashPaths(sandbox, paths);
  }

  private resolveStageModel(stage: StageDefinition, pipeline: PipelineDefinition): {
    model: Model<any>;
    thinking: ReturnType<typeof resolveAliasThinking>;
    label: string;
  } {
    if (this.modelOverride) {
      return {
        model: this.modelOverride,
        thinking: "off",
        label: `${this.modelOverride.provider}/${this.modelOverride.id}`,
      };
    }
    const alias =
      stage.model_alias ??
      pipeline.default_model_alias ??
      this.mktConfig.defaults?.model_alias ??
      "reasoning-high";
    const model = resolveModelAlias(alias, this.mktConfig);
    return {
      model,
      thinking: resolveAliasThinking(alias, this.mktConfig),
      label: `${model.provider}/${model.id}`,
    };
  }

  private buildStageUserPrompt(
    stageDef: StageDefinition,
    state: CampaignState,
    sources: ResolvedContractSources,
    brand: BrandConfig,
    revisionNotes: RevisionNote[],
  ): string {
    const upstream: Record<string, unknown> = {};
    for (const [key, source] of Object.entries(sources.byName)) {
      upstream[key] = source.json;
    }
    const feedback =
      revisionNotes.length > 0
        ? revisionNotes
            .map((note, i) => `${i + 1}. [${note.source}] ${note.note}`)
            .join("\n")
        : "無";
    return [
      `[STAGE] ${stageDef.id}`,
      `[ROLE_ID] ${stageDef.role}`,
      `執行角色：${stageDef.role}`,
      `品牌：${brand.display_name ?? brand.name}（${brand.brand_id}）`,
      `產品：${state.product_id ?? "未指定"}`,
      `網站：${state.url ?? brand.base_url ?? ""}`,
      "",
      "## 本次任務",
      stageDef.instructions?.trim() || `請完成階段 ${stageDef.id}：${stageDef.name ?? ""}`,
      "",
      "## 上游核准契約",
      JSON.stringify(upstream, null, 2),
      "",
      "## 品牌上下文快照",
      "可用 read_input 讀取 `inputs/product-marketing.md` 與 `inputs/products/` 內的產品快照。",
      "",
      "## 修訂要求（若有）",
      feedback,
      "",
      "## 輸出方式",
      `1. 長文請先用 write_draft 寫入 drafts/ 內的相對路徑。`,
      `2. 再以 submit_contract 提交符合 ${stageDef.schema} 的 Manifest；指標欄位必須指向已存在且非空的草稿。`,
      `3. 本階段指標欄位：${(stageDef.pointer_fields ?? []).join(", ") || "（無）"}`,
    ].join("\n");
  }

  private stageOutputPaths(
    contract: Record<string, unknown>,
    stageDef: StageDefinition,
  ): string[] {
    const paths = [`artifacts/${stageDef.artifact}`];
    for (const extra of stageDef.extra_artifacts ?? []) {
      if (contract[extra.from_field] !== undefined) {
        paths.push(`artifacts/${extra.artifact}`);
      }
    }
    const pointers = collectFilesFromPointers(contract, stageDef.pointer_fields);
    return [...new Set([...paths, ...pointers])];
  }

  private async executeStage(
    tenant: TenantConfig,
    brand: BrandConfig,
    rules: GateRules,
    pipeline: PipelineDefinition,
    stageDef: StageDefinition,
    state: CampaignState,
    campaignDir: string,
    db: CatalogDb | null = null,
  ): Promise<void> {
    const stageState = state.stages[stageDef.id]!;
    const sandbox = this.campaignSandbox(state.tenant_id, state.brand_id, state.campaign_id);
    const sources = this.resolveContractSources(state, pipeline, sandbox, stageDef);
    const inputHashes = this.collectStageInputHashes(state, sandbox, sources);
    const trace = new TraceLogger(path.join(campaignDir, "trace.jsonl"));

    stageState.status = "running";
    stageState.started_at = nowIso();
    stageState.input_hashes = inputHashes;
    stageState.output_paths = [];
    stageState.output_hashes = {};
    stageState.last_error = undefined;
    stageState.forced_keep = false;
    stageState.forced_keep_reason = undefined;
    delete stageState.last_review;
    delete stageState.last_gate1a;
    this.saveCampaignState(sandbox, state);

    if (stageDef.executor) {
      await this.executeExecutorStage(
        tenant,
        brand,
        rules,
        pipeline,
        stageDef,
        state,
        campaignDir,
        sandbox,
        sources,
        inputHashes,
        trace,
        db,
      );
      return;
    }

    const schema = loadSchemaFile(this.registryDir, stageDef.schema);
    const roleOverlay = loadRoleOverlay(this.registryDir, stageDef.role);
    const roleProfile = loadRoleProfile(this.registryDir, stageDef.role);
    const brandNonNegotiables = buildBrandNonNegotiables(brand, rules);
    const skillsToLoad = stageDef.skills?.length ? stageDef.skills : roleProfile.skills ?? [];
    const composed = composeSkills({
      tenantDir: this.workspace.tenantDir(state.tenant_id),
      registryDir: this.registryDir,
      homeSkillsDir: this.homeSkillsDir,
      names: skillsToLoad,
    });
    const maxRevisions =
      stageDef.max_auto_revisions ??
      pipeline.max_auto_revisions ??
      this.mktConfig.defaults?.max_auto_revisions ??
      2;
    const totalAttempts = maxRevisions + 1;
    const breakerConfig = {
      maxTurns: tenant.default_budget?.max_turns,
      maxTokens: tenant.default_budget?.max_tokens,
      maxCostUsd: tenant.default_budget?.max_cost_usd,
    };

    const localFeedback: RevisionNote[] = [...stageState.revision_notes];
    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      stageState.attempts += 1;
      const contractState = createContractState();
      const contractBundle = createContractTools({
        sandbox,
        schema,
        schemaName: stageDef.schema,
        pointerFields: stageDef.pointer_fields,
        allowedDirs: ["drafts"],
        state: contractState,
      });
      const prompt = this.buildStageUserPrompt(stageDef, state, sources, brand, localFeedback);
      const makerSpecial = this.resolveStageModel(stageDef, pipeline);
      const warnStart = sandbox.warnings.length;
      const run = await runIsolatedRole({
        roleId: stageDef.role,
        model: makerSpecial.model,
        tools: contractBundle.tools,
        userPrompt: prompt,
        brandNonNegotiables,
        roleOverlay,
        externalSkillMethodology: composed.combinedContent,
        streamFn: this.streamFn,
        pricing: this.pricing,
        breakerConfig,
        contractState,
        thinkingLevel: makerSpecial.thinking,
        sessionId: `maker-${stageDef.id}-${state.campaign_id}-${attempt}`,
      });
      db?.recordUsage({
        campaign_id: state.campaign_id,
        role_id: stageDef.role,
        provider: makerSpecial.model.provider,
        model: makerSpecial.model.id,
        input_tokens: run.circuit.inputTokens,
        cached_tokens: run.circuit.cachedTokens,
        output_tokens: run.circuit.outputTokens,
        media_units: 0,
        estimated_usd: run.circuit.estimatedUsd,
      });
      if (run.status !== "completed" || !run.contract) {
        trace.log({
          run_id: `${state.campaign_id}:${stageDef.id}:maker:${attempt}:${Date.now()}`,
          role_id: stageDef.role,
          model: makerSpecial.label,
          skill_hashes: composed.hashes,
          input_hashes: inputHashes,
          turns: run.turns,
          input_tokens: run.circuit.inputTokens,
          output_tokens: run.circuit.outputTokens,
          estimated_usd: run.circuit.estimatedUsd,
          status: run.status,
          output_hashes: {},
          warnings: sandbox.warnings.slice(warnStart),
        });
        stageState.status = "halted";
        stageState.last_error = `Maker 執行未完成：${run.status}${run.error ? `（${run.error}）` : ""}`;
        stageState.gate_history.push({
          at: nowIso(),
          action: "run_failed",
          source: "engine",
          verdict: run.status,
          note: stageState.last_error,
        });
        this.saveCampaignState(sandbox, state);
        return;
      }

      const contract = run.contract.data as Record<string, unknown>;
      const artifactRel = `artifacts/${stageDef.artifact}`;
      sandbox.writeJson(artifactRel, contract);
      for (const extra of stageDef.extra_artifacts ?? []) {
        const fieldValue = contract[extra.from_field];
        if (fieldValue !== undefined) {
          sandbox.writeJson(`artifacts/${extra.artifact}`, fieldValue);
        }
      }
      const outputPaths = this.stageOutputPaths(contract, stageDef);
      const outputHashes = hashPaths(sandbox, outputPaths);
      trace.log({
        run_id: `${state.campaign_id}:${stageDef.id}:maker:${attempt}:${Date.now()}`,
        role_id: stageDef.role,
        model: makerSpecial.label,
        skill_hashes: composed.hashes,
        input_hashes: inputHashes,
        turns: run.turns,
        input_tokens: run.circuit.inputTokens,
        output_tokens: run.circuit.outputTokens,
        estimated_usd: run.circuit.estimatedUsd,
        status: run.status,
        output_hashes: outputHashes,
        warnings: sandbox.warnings.slice(warnStart),
      });

      // Gate 1A（0-token 機械檢查）
      let gate1a: GateResult | undefined;
      if (stageDef.deterministic_gate) {
        const documents: Array<{ path: string; content: string; channel?: string }> = [];
        const copyItems = Array.isArray(contract.copy_items) ? contract.copy_items : [];
        if (copyItems.length > 0) {
          for (const item of copyItems) {
            const obj = item as Record<string, unknown>;
            const contentPath = typeof obj.content_path === "string" ? obj.content_path : undefined;
            if (!contentPath) continue;
            documents.push({
              path: contentPath,
              content: sandbox.readText(contentPath),
              channel: typeof obj.channel === "string" ? obj.channel : undefined,
            });
          }
        } else {
          for (const pointer of collectFilesFromPointers(contract, stageDef.pointer_fields)) {
            documents.push({ path: pointer, content: sandbox.readText(pointer) });
          }
        }
        gate1a = await runDeterministicGate({
          rules,
          brand,
          documents,
          fetcher: this.fetcher,
        });
        stageState.last_gate1a = {
          verdict: gate1a.verdict,
          blockingCount: gate1a.blockingCount,
          warnCount: gate1a.warnCount,
        };
        trace.log({
          run_id: `${state.campaign_id}:${stageDef.id}:gate1a:${attempt}:${Date.now()}`,
          role_id: "deterministic-gate",
          model: "deterministic",
          skill_hashes: {},
          input_hashes: outputHashes,
          turns: 0,
          input_tokens: 0,
          output_tokens: 0,
          estimated_usd: 0,
          status: `gate1a_${gate1a.verdict}`,
          output_hashes: {},
          warnings: gate1a.checks.filter((c) => c.severity === "BLOCK" || c.severity === "WARN"),
        });
        if (gate1a.verdict === "BLOCK") {
          const note = summarizeGateResult(gate1a);
          stageState.revision_notes.push({ at: nowIso(), source: "gate1a", note, attempt });
          localFeedback.push({ at: nowIso(), source: "gate1a", note, attempt });
          stageState.gate_history.push({
            at: nowIso(),
            action: "gate1a_block",
            source: "engine",
            verdict: "BLOCK",
            note,
          });
          if (attempt < totalAttempts) continue;
          stageState.status = "waiting_gate";
          stageState.output_paths = outputPaths;
          stageState.output_hashes = outputHashes;
          stageState.last_error = "Gate 1A 阻擋且已達自動修訂上限，待人工裁決";
          this.saveCampaignState(sandbox, state);
          return;
        }
      }

      // Gate 1B（獨立 Checker 子會話）
      if (stageDef.checker_role) {
        const checkerProfile = loadRoleProfile(this.registryDir, stageDef.checker_role);
        const checkerSkills = stageDef.checker_skills?.length
          ? stageDef.checker_skills
          : checkerProfile.skills ?? [];
        const checkerComposed = composeSkills({
          tenantDir: this.workspace.tenantDir(state.tenant_id),
          registryDir: this.registryDir,
          homeSkillsDir: this.homeSkillsDir,
          names: checkerSkills,
        });
        const checkerOverlay = loadRoleOverlay(this.registryDir, stageDef.checker_role);
        const reviewSchema = loadSchemaFile(this.registryDir, "review_verdict.schema.json");
        const drafts: CheckerDraft[] = collectFilesFromPointers(contract, stageDef.pointer_fields).map(
          (p) => ({ path: p, content: sandbox.readText(p) }),
        );
        const upstreamContracts: Record<string, unknown> = {};
        for (const [key, source] of Object.entries(sources.byName)) upstreamContracts[key] = source.json;
        const checkerWarnStart = sandbox.warnings.length;
        const checkerResult = await runCheckerGate({
          sandbox,
          roleId: stageDef.checker_role,
          stageId: stageDef.id,
          roleOverlay: checkerOverlay,
          skillMethodology: checkerComposed.combinedContent,
          brandNonNegotiables,
          model: makerSpecial.model,
          schema: reviewSchema,
          upstreamContracts,
          currentContract: contract,
          drafts,
          gate1aSummary: gate1a ? summarizeGateResult(gate1a) : undefined,
          streamFn: this.streamFn,
          pricing: this.pricing,
          breakerConfig,
        });
        db?.recordUsage({
          campaign_id: state.campaign_id,
          role_id: stageDef.checker_role,
          provider: makerSpecial.model.provider,
          model: makerSpecial.model.id,
          input_tokens: checkerResult.run.circuit.inputTokens,
          cached_tokens: checkerResult.run.circuit.cachedTokens,
          output_tokens: checkerResult.run.circuit.outputTokens,
          media_units: 0,
          estimated_usd: checkerResult.run.circuit.estimatedUsd,
        });
        const reviewPath = `artifacts/reviews/${stageDef.id}_attempt${attempt}.json`;
        const reviewArtifact = checkerResult.contract ?? {
          status: checkerResult.status,
          verdict: checkerResult.verdict ?? null,
          summary: checkerResult.summary ?? checkerResult.run.error ?? "",
          issues: checkerResult.issues ?? [],
        };
        sandbox.writeJson(reviewPath, reviewArtifact);
        const reviewHash = hashPaths(sandbox, [reviewPath]);
        trace.log({
          run_id: `${state.campaign_id}:${stageDef.id}:checker:${attempt}:${Date.now()}`,
          role_id: stageDef.checker_role,
          model: makerSpecial.label,
          skill_hashes: checkerComposed.hashes,
          input_hashes: outputHashes,
          turns: checkerResult.run.turns,
          input_tokens: checkerResult.run.circuit.inputTokens,
          output_tokens: checkerResult.run.circuit.outputTokens,
          estimated_usd: checkerResult.run.circuit.estimatedUsd,
          status: checkerResult.status === "completed" ? `checker_${checkerResult.verdict}` : checkerResult.status,
          output_hashes: reviewHash,
          warnings: sandbox.warnings.slice(checkerWarnStart),
        });
        if (checkerResult.status !== "completed" || !checkerResult.verdict) {
          stageState.status = "halted";
          stageState.last_error = `Checker 執行未完成：${checkerResult.status}${
            checkerResult.run.error ? `（${checkerResult.run.error}）` : ""
          }`;
          stageState.gate_history.push({
            at: nowIso(),
            action: "checker_failed",
            source: "engine",
            verdict: checkerResult.status,
            note: stageState.last_error,
          });
          this.saveCampaignState(sandbox, state);
          return;
        }
        stageState.last_review = {
          verdict: checkerResult.verdict,
          summary: checkerResult.summary ?? "",
          issues: checkerResult.issues,
          artifact_path: reviewPath,
        };
        stageState.gate_history.push({
          at: nowIso(),
          action: "checker_review",
          source: "engine",
          verdict: checkerResult.verdict,
          note: checkerResult.summary ?? "",
          detail: { attempt, review_path: reviewPath },
        });
        if (checkerResult.verdict !== "PASS") {
          const issueLines = checkerResult.issues
            .map((issue) => `- [${issue.severity}] ${issue.location ? `${issue.location}: ` : ""}${issue.message}${issue.suggestion ? `（建議：${issue.suggestion}）` : ""}`)
            .join("\n");
          const note = `Checker ${checkerResult.verdict}: ${checkerResult.summary ?? ""}\n${issueLines}`;
          stageState.revision_notes.push({ at: nowIso(), source: "checker", note, attempt });
          localFeedback.push({ at: nowIso(), source: "checker", note, attempt });
          if (attempt < totalAttempts) continue;
          stageState.status = "waiting_gate";
          stageState.output_paths = outputPaths;
          stageState.output_hashes = outputHashes;
          stageState.last_error = "Checker 未通過且已達自動修訂上限，待人工裁決";
          this.saveCampaignState(sandbox, state);
          return;
        }
      }

      // 成功完成本次階段
      stageState.output_paths = outputPaths;
      stageState.output_hashes = outputHashes;
      stageState.completed_at = nowIso();
      stageState.revision_count = Math.max(0, stageState.attempts - 1);
      const needsHumanGate = stageDef.human_gate !== false;
      stageState.status = needsHumanGate ? "waiting_gate" : "approved";
      stageState.gate_history.push({
        at: nowIso(),
        action: needsHumanGate ? "waiting_gate" : "auto_approved",
        source: "engine",
        verdict: "PASS",
        detail: { attempt, output_paths: outputPaths },
      });
      if (!needsHumanGate) stageState.approved_at = nowIso();
      this.saveCampaignState(sandbox, state);
      return;
    }
  }

  private async executeExecutorStage(
    tenant: TenantConfig,
    brand: BrandConfig,
    rules: GateRules,
    pipeline: PipelineDefinition,
    stageDef: StageDefinition,
    state: CampaignState,
    campaignDir: string,
    sandbox: SandboxFs,
    sources: ResolvedContractSources,
    inputHashes: Record<string, string>,
    trace: TraceLogger,
    db: CatalogDb | null,
  ): Promise<void> {
    const stageState = state.stages[stageDef.id]!;
    stageState.attempts += 1;
    const brandNonNegotiables = buildBrandNonNegotiables(brand, rules);
    const breakerConfig = {
      maxTurns: tenant.default_budget?.max_turns,
      maxTokens: tenant.default_budget?.max_tokens,
      maxCostUsd: tenant.default_budget?.max_cost_usd,
    };
    const stageSpecial = this.resolveStageModel(stageDef, pipeline);
    const tenantDir = this.workspace.tenantDir(state.tenant_id);

    if (stageDef.executor === "visual-production") {
      const brief = sources.byName["art_brief"]?.json as Record<string, unknown> | undefined;
      const positioning = sources.byName["positioning"]?.json as Record<string, unknown> | undefined;
      if (!brief) throw new Error("visual-production 缺少 art_brief 上游契約");
      const designTokens = this.workspace.loadDesignTokens(state.tenant_id, state.brand_id);
      const visualResult = await runVisualProduction({
        tenantId: state.tenant_id,
        brandId: state.brand_id,
        campaignId: state.campaign_id,
        campaignDir,
        tenantDir,
        positioning,
        brief,
        designTokens,
        imageAdapter: this.imageAdapter,
        layoutRenderer: this.layoutRenderer,
        model: stageSpecial.model,
        streamFn: this.streamFn,
        pricing: this.pricing,
        breakerConfig,
        brandNonNegotiables,
        registryDir: this.registryDir,
        homeSkillsDir: this.homeSkillsDir,
        db,
        recordToCatalog: this.recordToCatalog,
      });
      const manifest = visualResult.manifest as unknown as Record<string, unknown>;
      const artifactRel = `artifacts/${stageDef.artifact}`;
      sandbox.writeJson(artifactRel, manifest);
      const outputPaths = [artifactRel];
      const items = Array.isArray(manifest.items) ? (manifest.items as Array<Record<string, unknown>>) : [];
      for (const item of items) {
        for (const key of ["final_path", "background_path"]) {
          const rel = item[key];
          if (typeof rel === "string" && sandbox.exists(rel)) outputPaths.push(rel);
        }
      }
      const outputHashes = hashPaths(sandbox, outputPaths);
      stageState.output_paths = [...new Set(outputPaths)];
      stageState.output_hashes = outputHashes;
      stageState.completed_at = nowIso();
      stageState.revision_count = Math.max(0, stageState.attempts - 1);
      const needsGate = stageDef.human_gate !== false;
      stageState.status = needsGate ? "waiting_gate" : "approved";
      if (!needsGate) stageState.approved_at = nowIso();
      stageState.gate_history.push({
        at: nowIso(),
        action: needsGate ? "waiting_gate" : "auto_approved",
        source: "executor:visual-production",
        verdict: "COMPLETED",
        detail: { items: items.length, output_paths: stageState.output_paths },
      });
      const totalVisualCost = items.reduce(
        (sum, item) => sum + Number(item.estimated_usd ?? 0),
        0,
      );
      trace.log({
        run_id: `${state.campaign_id}:${stageDef.id}:executor:${Date.now()}`,
        role_id: stageDef.role,
        model: `${stageSpecial.model.provider}/${stageSpecial.model.id}`,
        skill_hashes: {},
        input_hashes: inputHashes,
        turns: 0,
        input_tokens: 0,
        output_tokens: 0,
        estimated_usd: totalVisualCost,
        status: "completed",
        output_hashes: outputHashes,
        warnings: [],
        executor: "visual-production",
      });
      this.saveCampaignState(sandbox, state);
      return;
    }

    if (stageDef.executor === "asset-indexer") {
      const production = sources.byName["production_manifest"]?.json as
        | Record<string, unknown>
        | undefined;
      if (!production) throw new Error("asset-indexer 缺少 production_manifest 上游契約");
      const items = Array.isArray(production.items)
        ? (production.items as Array<Record<string, unknown>>)
        : [];
      const designTokens = this.workspace.loadDesignTokens(state.tenant_id, state.brand_id);
      const brandDir = this.workspace.brandDir(state.tenant_id, state.brand_id);
      let ownedCatalog: CatalogDb | null = null;
      const catalog = db ?? (ownedCatalog = CatalogDb.open(tenantDir));
      try {
        let briefItemById = new Map<string, Record<string, unknown>>();
        if (sandbox.exists("artifacts/05_art_brief.json")) {
          const artBrief = sandbox.readJson<Record<string, unknown>>("artifacts/05_art_brief.json");
          const briefItems = Array.isArray(artBrief.brief_items)
            ? (artBrief.brief_items as Array<Record<string, unknown>>)
            : [];
          briefItemById = new Map(
            briefItems
              .filter((item) => typeof item.brief_id === "string")
              .map((item) => [String(item.brief_id), item]),
          );
        }
        const commercialCleared =
          typeof designTokens.commercial_cleared === "boolean"
            ? designTokens.commercial_cleared
            : false;
        const licenseType =
          typeof designTokens.license_type === "string" ? designTokens.license_type : "client_owned";
        const vaultRecords: Array<Record<string, unknown>> = [];
        for (const item of items) {
          const briefId = String(item.brief_id ?? "");
          const finalRel = String(item.final_path ?? "");
          const finalAbs = path.resolve(campaignDir, finalRel);
          if (!finalRel || !fs.existsSync(finalAbs)) {
            throw new Error(`asset-indexer 找不到最終素材：${finalRel}`);
          }
          const briefItem = briefItemById.get(briefId);
          const sellingAxis =
            (typeof briefItem?.selling_axis === "string" && briefItem.selling_axis) ||
            (state.product_id ? "positioning" : "");
          const indexed = indexAsset({
            db: catalog,
            tenantDir,
            tenantId: state.tenant_id,
            brandId: state.brand_id,
            brandDir,
            filePath: finalAbs,
            campaignId: state.campaign_id,
            briefId,
            assetType: typeof item.asset_type === "string" ? item.asset_type : undefined,
            generatorAdapter:
              typeof item.generator_adapter === "string" ? item.generator_adapter : undefined,
            renderStrategy:
              typeof item.final_strategy === "string" ? item.final_strategy : undefined,
            sellingAxis: sellingAxis || undefined,
            status: commercialCleared ? "approved" : "draft",
            licenseType,
            commercialCleared,
            vlmTags: Array.isArray(item.vlm_tags) ? item.vlm_tags.map(String) : [],
            lineage: {
              tenant_id: state.tenant_id,
              brand_id: state.brand_id,
              campaign_id: state.campaign_id,
              product_id: state.product_id ?? null,
              selling_axis: sellingAxis || null,
              brief_id: briefId,
              source_copy_ref:
                typeof briefItem?.source_copy_ref === "string" ? briefItem.source_copy_ref : null,
              background_path: item.background_path ?? null,
              fallback_triggered: Boolean(item.fallback_triggered),
              fallback_reason: item.fallback_reason ?? null,
              generator_adapter: item.generator_adapter ?? null,
              render_strategy: item.final_strategy ?? null,
              vlm_verdict: item.vlm_verdict ?? null,
              vlm_tags: item.vlm_tags ?? [],
              width: item.width ?? null,
              height: item.height ?? null,
              aspect_ratio: item.aspect_ratio ?? null,
            },
          });
          vaultRecords.push({
            brief_id: briefId,
            asset_id: indexed.asset.id,
            deduplicated: indexed.deduplicated,
            file_path: indexed.asset.file_path,
            status: indexed.asset.status,
            license_type: indexed.asset.license_type,
            commercial_cleared: indexed.asset.commercial_cleared,
            sha256: indexed.asset.sha256,
          });
        }
        const vaultManifest = {
          ...production,
          vault_records: vaultRecords,
        };
        const artifactRel = `artifacts/${stageDef.artifact}`;
        sandbox.writeJson(artifactRel, vaultManifest);
        const outputPaths = [artifactRel];
        const outputHashes = hashPaths(sandbox, outputPaths);
        stageState.output_paths = outputPaths;
        stageState.output_hashes = outputHashes;
        stageState.completed_at = nowIso();
        stageState.revision_count = Math.max(0, stageState.attempts - 1);
        const needsGate = stageDef.human_gate !== false;
        stageState.status = needsGate ? "waiting_gate" : "approved";
        if (!needsGate) stageState.approved_at = nowIso();
        stageState.gate_history.push({
          at: nowIso(),
          action: needsGate ? "waiting_gate" : "auto_approved",
          source: "executor:asset-indexer",
          verdict: "COMPLETED",
          detail: { vaulted: vaultRecords.length },
        });
        trace.log({
          run_id: `${state.campaign_id}:${stageDef.id}:executor:${Date.now()}`,
          role_id: stageDef.role,
          model: "asset-indexer",
          skill_hashes: {},
          input_hashes: inputHashes,
          turns: 0,
          input_tokens: 0,
          output_tokens: 0,
          estimated_usd: 0,
          status: "completed",
          output_hashes: outputHashes,
          warnings: [],
          executor: "asset-indexer",
          vaulted_assets: vaultRecords.length,
        });
        this.saveCampaignState(sandbox, state);
      } finally {
        ownedCatalog?.close();
      }
      return;
    }

    throw new Error(`未知的 executor：${String(stageDef.executor)}`);
  }

  async resumeCampaign(tenantId: string, brandId: string, campaignId: string): Promise<CampaignState> {
    const tenant = this.workspace.loadTenant(tenantId);
    const brand = this.workspace.loadBrand(tenantId, brandId);
    const rules = this.workspace.loadGateRules(tenantId, brandId);
    const sandbox = this.campaignSandbox(tenantId, brandId, campaignId);
    const state = sandbox.readJson<CampaignState>("campaign_state.json");
    const pipeline = loadPipeline(this.registryDir, state.pipeline_id);
    if (this.refreshStale(state, pipeline, sandbox)) {
      this.saveCampaignState(sandbox, state);
    }
    const campaignDir = this.campaignDir(tenantId, brandId, campaignId);
    const catalog = this.openCatalog(tenantId);
    try {
      for (const stageDef of pipeline.stages) {
        const st = state.stages[stageDef.id];
        if (!st) continue;
        if (st.status === "approved" || st.status === "skipped") continue;
        if (st.status === "waiting_gate") break;
        // pending / revised / stale / halted / running 皆重新執行
        await this.executeStage(tenant, brand, rules, pipeline, stageDef, state, campaignDir, catalog.db);
        this.syncCampaign(catalog.db, state);
        const after = state.stages[stageDef.id];
        if (!after || after.status !== "approved") break;
      }
      this.saveCampaignState(sandbox, state);
      this.syncCampaign(catalog.db, state);
      return state;
    } finally {
      catalog.close();
    }
  }

  async getCampaignStatus(tenantId: string, brandId: string, campaignId: string): Promise<CampaignState> {
    const sandbox = this.campaignSandbox(tenantId, brandId, campaignId);
    const state = sandbox.readJson<CampaignState>("campaign_state.json");
    const pipeline = loadPipeline(this.registryDir, state.pipeline_id);
    if (this.refreshStale(state, pipeline, sandbox)) {
      this.saveCampaignState(sandbox, state);
    }
    return state;
  }

  private mutateStage(
    tenantId: string,
    brandId: string,
    campaignId: string,
    stageId: string,
  ): { sandbox: SandboxFs; state: CampaignState; pipeline: PipelineDefinition; st: StageState } {
    const sandbox = this.campaignSandbox(tenantId, brandId, campaignId);
    const state = sandbox.readJson<CampaignState>("campaign_state.json");
    const pipeline = loadPipeline(this.registryDir, state.pipeline_id);
    if (this.refreshStale(state, pipeline, sandbox)) {
      this.saveCampaignState(sandbox, state);
    }
    const st = state.stages[stageId];
    if (!st) throw new Error(`campaign ${campaignId} 沒有階段 ${stageId}`);
    return { sandbox, state, pipeline, st };
  }

  async approveStage(
    tenantId: string,
    brandId: string,
    campaignId: string,
    stageId: string,
  ): Promise<CampaignState> {
    const { sandbox, state, st } = this.mutateStage(tenantId, brandId, campaignId, stageId);
    if (st.status === "stale") {
      throw new Error(
        `階段 ${stageId} 已標記為 stale，禁止直接核准；請重新執行（campaign resume）或使用 gate force-keep。`,
      );
    }
    if (st.status === "approved") {
      return state;
    }
    if (st.status !== "waiting_gate") {
      throw new Error(`階段 ${stageId} 狀態為 ${st.status}，目前不可核准（需 waiting_gate）。`);
    }
    st.status = "approved";
    st.approved_at = nowIso();
    st.gate_history.push({ at: nowIso(), action: "approve", source: "human", actor: "human" });
    this.saveCampaignState(sandbox, state);
    const catalog = this.openCatalog(tenantId);
    try {
      this.syncCampaign(catalog.db, state);
    } finally {
      catalog.close();
    }
    return state;
  }

  async reviseStage(
    tenantId: string,
    brandId: string,
    campaignId: string,
    stageId: string,
    note: string,
  ): Promise<CampaignState> {
    const { sandbox, state, pipeline, st } = this.mutateStage(tenantId, brandId, campaignId, stageId);
    st.status = "revised";
    st.revision_notes.push({ at: nowIso(), source: "human", note });
    st.gate_history.push({ at: nowIso(), action: "revise", source: "human", actor: "human", note });
    this.markDownstreamStale(state, pipeline, stageId);
    this.saveCampaignState(sandbox, state);
    const catalog = this.openCatalog(tenantId);
    try {
      this.syncCampaign(catalog.db, state);
    } finally {
      catalog.close();
    }
    return state;
  }

  async forceKeepStage(
    tenantId: string,
    brandId: string,
    campaignId: string,
    stageId: string,
    reason: string,
  ): Promise<CampaignState> {
    const { sandbox, state, st } = this.mutateStage(tenantId, brandId, campaignId, stageId);
    st.status = "approved";
    st.forced_keep = true;
    st.forced_keep_reason = reason;
    st.approved_at = nowIso();
    st.gate_history.push({
      at: nowIso(),
      action: "force_keep",
      source: "human",
      actor: "human",
      note: reason,
    });
    this.saveCampaignState(sandbox, state);
    const catalog = this.openCatalog(tenantId);
    try {
      this.syncCampaign(catalog.db, state);
    } finally {
      catalog.close();
    }
    return state;
  }
}
