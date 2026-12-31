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
import { SandboxFs, SandboxEscapeError } from "../runtime/sandbox-fs";
import {
  createContractState,
  createContractTools,
  listAvailableSandboxFiles,
} from "../runtime/contract-tool";
import {
  runIsolatedRole,
  loadMktConfig,
  resolveModelAlias,
  resolveAliasThinking,
  defaultMangoPiDir,
  DEFAULT_MAKER_MAX_TURNS,
  DEFAULT_CHECKER_MAX_TURNS,
  type MktConfig,
  type RoleExecutionEvent,
  type RoleRunResult,
} from "../runtime/agent-factory";
import {
  resolveBinding,
  resolveRoleModelBinding,
} from "../runtime/model-binding";
import {
  buildHeadlessExecutionContext,
  headlessProviderOptions,
  headlessTraceCostFields,
  headlessTraceFields,
  headlessUsageFields,
  isHeadlessBotAuthorityActive,
  isHeadlessBotRouterEnabled,
  isHeadlessResolvedRoleModel,
  resolveHeadlessRoleModel,
  type EngineResolvedRoleModel,
  type HeadlessBotRouterConfig,
  type HeadlessExecutionContext,
  type HeadlessResolvedRoleModel,
} from "../runtime/bot-headless";
import { normalizeModelBinding } from "../../shared/model-binding";
import type {
  CampaignProjectConfig,
  CampaignProjectOverrides,
  HarnessEffectiveConfig,
  ModelBinding,
} from "../../shared/types";
export type { CampaignProjectConfig, CampaignProjectOverrides } from "../../shared/types";
import { composeSkills } from "../runtime/skill-composer";
import { loadPricingTable, type PricingTable } from "../runtime/circuit-breaker";
import { sanitizeErrorMessage } from "../runtime/error-sanitize";
import {
  runDeterministicGate,
  summarizeGateResult,
  type Fetcher,
  type GateResult,
} from "../gates/deterministic-gate";
import { runCheckerGate, type CheckerDraft } from "../gates/checker-gate";
import { TraceLogger } from "./trace-logger";
import {
  ConflictError,
  ValidationError,
  assertExpectedSha256,
  sha256Text,
} from "../runtime/yaml-guard";
import { CatalogDb } from "../db/catalog-db";
import { indexAsset } from "../db/asset-indexer";
import { runVisualProduction } from "./visual-production";
import { resolveEffectiveHarness } from "../runtime/harness-assembler";
import { antiFatiguePromptBlock } from "./anti-fatigue";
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
  | "interrupted"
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
  project_config?: CampaignProjectConfig;
  created_at: string;
  updated_at: string;
  url?: string;
  name?: string;
  note?: string;
  product_id?: string;
  selected_product_id?: string;
  inputs_snapshot: InputSnapshotEntry[];
  seed_contracts: SeedContractEntry[];
  stages: Record<string, StageState>;
}

const CARRIER_TYPE_NAMES = new Set([
  "social_post",
  "poster_copy",
  "carousel_script",
  "short_video_script",
  "comic_4panel",
  "story_master",
]);

/** 解析 Gate 1A 實際渠道名稱：優先採用 platform，避免模型誤把載體名填入 channel 繞過字數檢查。 */
export function resolveCopyItemChannel(item: Record<string, unknown>): string | undefined {
  if (typeof item.platform === "string" && item.platform.trim()) {
    return item.platform.trim().toLowerCase();
  }
  if (typeof item.channel === "string" && item.channel.trim()) {
    const ch = item.channel.trim().toLowerCase();
    return CARRIER_TYPE_NAMES.has(ch) ? ch : ch;
  }
  return undefined;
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
  onEvent?: (ev: RoleExecutionEvent & { stageId: string }) => void;
  abortSignal?: AbortSignal;
  overrideResolver?: CampaignOverrideResolver;
  /** Phase 2B（flag MANGO_BOT_ROUTER）：headless bot-aware model resolver；flag off 時完全不影響舊行為。 */
  botRouterEnabled?: boolean;
  /** provider center 快照設定（僅 flag on 的 bot provider 可用性檢查使用；不改 flag off 的 mktConfig）。 */
  configPath?: string;
  credentialsPath?: string;
  modelCatalogCachePath?: string;
  providerCenterEnv?: Record<string, string | undefined>;
}

export interface CampaignOverrideResolver {
  loadRoleProfile?: typeof loadRoleProfile;
  loadRoleOverlay?: typeof loadRoleOverlay;
  loadPipeline?: typeof loadPipeline;
}

export interface EngineRunControl {
  onEvent?: (ev: RoleExecutionEvent & { stageId: string }) => void;
  abortSignal?: AbortSignal;
}

export interface CreateCampaignOptions {
  tenantId: string;
  brandId: string;
  mode: "pro" | "lite";
  pipelineId?: string;
  url?: string;
  from?: string;
  fromStage?: string;
  productId?: string;
  campaignId?: string;
  name?: string;
  note?: string;
  siteProbe?: Record<string, unknown>;
  projectOverrides?: CampaignProjectOverrides;
  importedFrom?: Record<string, unknown>;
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

type StructuredEngineError = Error & { statusCode: number; code: string };

function engineError(message: string, code: string, statusCode = 400): StructuredEngineError {
  const error = new Error(message) as StructuredEngineError;
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function normalizedSiteHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, "");
}

function sameSiteProbeTarget(probeUrl: unknown, targetUrl: string | undefined): boolean {
  if (typeof probeUrl !== "string" || !probeUrl.trim()) return !targetUrl;
  if (!targetUrl) return true;
  try {
    const probe = new URL(probeUrl);
    const target = new URL(targetUrl);
    return (
      probe.origin === target.origin ||
      normalizedSiteHost(probe.hostname) === normalizedSiteHost(target.hostname)
    );
  } catch {
    return probeUrl.trim() === targetUrl.trim();
  }
}

function readCachedSiteProbe(brandDir: string, targetUrl: string | undefined): Record<string, unknown> | undefined {
  const cachePath = path.join(brandDir, "site_probe.json");
  if (!fs.existsSync(cachePath)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8")) as unknown;
    if (!isPlainObject(parsed)) return undefined;
    const probeUrl = parsed.url ?? (isPlainObject(parsed.probe) ? parsed.probe.url : undefined);
    if (!sameSiteProbeTarget(probeUrl, targetUrl)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function validateJsonSchema(schema: Record<string, unknown>, data: unknown, label: string): void {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  if (!validate(data)) {
    const errors = (validate.errors ?? [])
      .map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`)
      .join("; ");
    throw new ValidationError(`${label} Schema 驗證失敗：${errors}`, {
      errors: validate.errors ?? [],
    });
  }
}

function notFoundError(message: string): Error & { statusCode: number } {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = 404;
  return error;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function deepMergeValue(current: unknown, patch: unknown): unknown {
  if (isPlainObject(current) && isPlainObject(patch)) {
    const out: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(patch)) {
      out[key] = deepMergeValue(current[key], value);
    }
    return out;
  }
  return patch;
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
  readonly onEvent?: (ev: RoleExecutionEvent & { stageId: string }) => void;
  readonly abortSignal?: AbortSignal;
  readonly overrideResolver?: CampaignOverrideResolver;
  readonly botRouterConfig: HeadlessBotRouterConfig;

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
      const pricingPath = options.pricingPath ?? path.join(defaultMangoPiDir(), "pricing.yaml");
      this.pricing = fs.existsSync(pricingPath) ? loadPricingTable(pricingPath) : undefined;
    }
    this.streamFn = options.streamFn;
    this.fetcher = options.fetcher;
    this.modelOverride = options.model;
    this.catalogDb = options.catalogDb;
    this.recordToCatalog = options.recordToCatalog !== false;
    this.imageAdapter = options.imageAdapter;
    this.layoutRenderer = options.layoutRenderer;
    this.onEvent = options.onEvent;
    this.abortSignal = options.abortSignal;
    this.overrideResolver = options.overrideResolver;
    this.botRouterConfig = {
      ...(options.botRouterEnabled !== undefined ? { botRouterEnabled: options.botRouterEnabled } : {}),
      ...(options.configPath ? { configPath: options.configPath } : {}),
      ...(options.credentialsPath ? { credentialsPath: options.credentialsPath } : {}),
      ...(options.modelCatalogCachePath ? { modelCatalogCachePath: options.modelCatalogCachePath } : {}),
      ...(options.providerCenterEnv ? { providerCenterEnv: options.providerCenterEnv } : {}),
    };
  }

  private resolveRoleProfile(
    roleRef: string,
    tenantDir?: string,
    projectConfig?: CampaignProjectConfig,
  ) {
    const fn = this.overrideResolver?.loadRoleProfile ?? loadRoleProfile;
    const profile = fn(this.registryDir, roleRef, tenantDir);
    return this.applyProjectRoleConfig(
      profile as unknown as Record<string, unknown>,
      roleRef,
      projectConfig,
    ) as unknown as typeof profile;
  }

  private resolveRoleOverlay(roleRef: string, tenantDir?: string): string {
    const fn = this.overrideResolver?.loadRoleOverlay ?? loadRoleOverlay;
    return fn(this.registryDir, roleRef, tenantDir);
  }

  private resolvePipeline(pipelineId: string, tenantDir?: string): PipelineDefinition {
    const fn = this.overrideResolver?.loadPipeline ?? loadPipeline;
    return fn(this.registryDir, pipelineId, tenantDir);
  }

  private makeStageEventSink(
    stageId: string,
    onEvent?: (ev: RoleExecutionEvent & { stageId: string }) => void,
  ): ((ev: RoleExecutionEvent) => void) | undefined {
    const callback = onEvent ?? this.onEvent;
    if (!callback) return undefined;
    return (ev: RoleExecutionEvent) => {
      try {
        callback({ ...ev, stageId });
      } catch {
        // 遥測回呼不可影響引擎
      }
    };
  }

  private markStageInterrupted(
    stageState: StageState,
    sandbox: SandboxFs,
    state: CampaignState,
    note = "執行已中止",
  ): void {
    stageState.status = "interrupted";
    stageState.last_error = note;
    stageState.gate_history.push({
      at: nowIso(),
      action: "interrupted",
      source: "engine",
      note,
    });
    this.saveCampaignState(sandbox, state);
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

  private pipelineForMode(mode: "pro" | "lite", tenantId?: string): PipelineDefinition {
    const tenantDir = tenantId ? this.workspace.tenantDir(tenantId) : undefined;
    return this.resolvePipeline(
      mode === "pro" ? "full-launch" : "quick-campaign",
      tenantDir,
    );
  }

  private buildProjectConfig(
    pipeline: PipelineDefinition,
    opts: CreateCampaignOptions,
  ): CampaignProjectConfig {
    return {
      version: 2,
      workflow_id: pipeline.id,
      workflow_mode: opts.mode,
      ...(opts.url ? { url: opts.url } : {}),
      ...(opts.productId ? { product_id: opts.productId } : {}),
      ...(opts.projectOverrides ? { overrides: opts.projectOverrides } : {}),
      ...(opts.importedFrom ? { imported_from: opts.importedFrom } : {}),
      updated_at: nowIso(),
    };
  }

  private resolveHarnessForState(
    state: CampaignState,
    tenantDir?: string,
    brandDir?: string,
  ): HarnessEffectiveConfig {
    const snapshot = state.project_config?.overrides?.harness;
    if (!snapshot) {
      return resolveEffectiveHarness(this.registryDir, tenantDir, brandDir);
    }
    const engineDefault = resolveEffectiveHarness(this.registryDir);
    return {
      preset_id: snapshot.preset_id,
      preset_name: snapshot.preset_name || engineDefault.preset_name,
      source_scope: "campaign",
      capabilities: { ...engineDefault.capabilities, ...snapshot.capabilities },
      params: { ...engineDefault.params, ...snapshot.params },
      tenant_sha256: null,
      brand_sha256: null,
      tenant_override_exists: false,
      brand_override_exists: false,
    };
  }

  private applyProjectRoleConfig<T extends Record<string, unknown>>(
    profile: T,
    roleRef: string,
    projectConfig?: CampaignProjectConfig,
  ): T {
    if (!projectConfig) return profile;
    const binding = projectConfig.overrides?.role_bindings?.[roleRef];
    const skills = projectConfig.overrides?.role_skills?.[roleRef];
    if (!binding && !skills) return profile;
    return {
      ...profile,
      ...(binding ? { model_binding: binding } : {}),
      ...(skills ? { skills: [...skills] } : {}),
    };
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

  private ensureStageStates(state: CampaignState, pipeline: PipelineDefinition): boolean {
    let changed = false;
    for (const stage of pipeline.stages) {
      if (!state.stages[stage.id]) {
        state.stages[stage.id] = this.initialStageState(stage);
        changed = true;
      }
    }
    return changed;
  }

  async createCampaign(opts: CreateCampaignOptions): Promise<{ state: CampaignState; campaignDir: string }> {
    const tenant = this.workspace.loadTenant(opts.tenantId);
    const brand = this.workspace.loadBrand(opts.tenantId, opts.brandId);
    const requestedPipelineId = opts.pipelineId?.trim();
    if (requestedPipelineId && !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(requestedPipelineId)) {
      throw engineError(`工作流 id 不合法：${requestedPipelineId}`, "INVALID_PIPELINE_ID");
    }
    const pipeline = requestedPipelineId
      ? (() => {
          const tenantDir = this.workspace.tenantDir(opts.tenantId);
          try {
            return this.resolvePipeline(requestedPipelineId, tenantDir);
          } catch {
            throw engineError(`找不到工作流：${requestedPipelineId}`, "PIPELINE_NOT_FOUND", 404);
          }
        })()
      : this.pipelineForMode(opts.mode, opts.tenantId);
    const campaignMode: "pro" | "lite" =
      requestedPipelineId && (pipeline.mode === "pro" || pipeline.mode === "lite")
        ? pipeline.mode
        : opts.mode;
    const fromStage = opts.from ?? opts.fromStage;
    const campaignId =
      opts.campaignId ?? `camp-${safeTimestamp()}-${Math.random().toString(36).slice(2, 6)}`;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(campaignId) || campaignId.includes("..")) {
      throw engineError(`campaign_id 不合法：${campaignId}`, "INVALID_CAMPAIGN_ID");
    }
    const campaignDir = this.campaignDir(opts.tenantId, opts.brandId, campaignId);
    const statePath = path.join(campaignDir, "campaign_state.json");
    if (fs.existsSync(statePath) || fs.existsSync(campaignDir)) {
      throw engineError(`campaign 已存在：${campaignId}`, "CAMPAIGN_EXISTS", 409);
    }

    // ---- 所有前置檢核都在建立 campaign 目錄之前完成（失敗不留空殼）----
    const brandDir = this.workspace.brandDir(opts.tenantId, opts.brandId);
    const pmSource = path.join(brandDir, "product-marketing.md");
    if (!fs.existsSync(pmSource)) {
      throw engineError("品牌缺少必要輸入檔：product-marketing.md", "MISSING_BRAND_INPUT");
    }
    const pmContent = fs.readFileSync(pmSource, "utf8");

    const catalogSource = path.join(brandDir, "products", "catalog.json");
    let catalogContent: string | undefined;
    let catalogItems: Record<string, unknown>[] = [];
    if (fs.existsSync(catalogSource)) {
      catalogContent = fs.readFileSync(catalogSource, "utf8");
      try {
        const parsed = JSON.parse(catalogContent) as unknown;
        if (Array.isArray(parsed)) {
          catalogItems = parsed.filter((item): item is Record<string, unknown> => isPlainObject(item));
        } else if (isPlainObject(parsed) && Array.isArray(parsed.products)) {
          catalogItems = parsed.products.filter((item): item is Record<string, unknown> =>
            isPlainObject(item),
          );
        }
      } catch {
        if (opts.productId) {
          throw engineError(
            "品牌產品目錄格式不正確：products/catalog.json",
            "INVALID_BRAND_CATALOG",
          );
        }
      }
    }

    let startIndex = -1;
    let startStage: StageDefinition | undefined;
    if (fromStage) {
      startIndex = pipeline.stages.findIndex((stage) => stage.id === fromStage);
      if (startIndex < 0) {
        throw engineError(`pipeline ${pipeline.id} 不存在階段：${fromStage}`, "INVALID_FROM_STAGE");
      }
      startStage = pipeline.stages[startIndex]!;
    }
    const skippedProvidesPositioning =
      startIndex > 0 &&
      pipeline.stages.slice(0, startIndex).some((stage) => {
        const norm = normalizeContractName(stage.provides);
        return norm === "positioning" || norm === "product_positioning";
      });
    const requiresPositioningSeed = Boolean(
      startStage &&
        (skippedProvidesPositioning ||
          (startStage.requires_contracts ?? []).some((req) => {
            const norm = normalizeContractName(req);
            return norm === "positioning" || norm === "product_positioning";
          })),
    );

    let productPositionContent: string | undefined;
    let productPositionJson: unknown;
    let productCatalogEntry: Record<string, unknown> | undefined;
    if (opts.productId) {
      if (!/^[a-zA-Z0-9_-]+$/.test(opts.productId)) {
        throw engineError(`product_id 不合法：${opts.productId}`, "INVALID_PRODUCT");
      }
      const productSource = path.join(brandDir, "products", `${opts.productId}.json`);
      if (fs.existsSync(productSource)) {
        productPositionContent = fs.readFileSync(productSource, "utf8");
        try {
          productPositionJson = JSON.parse(productPositionContent) as unknown;
        } catch {
          throw engineError(
            `產品定位檔格式不正確：products/${opts.productId}.json`,
            "INVALID_PRODUCT_POSITIONING",
          );
        }
        const positioningSchema = loadSchemaFile(this.registryDir, "positioning.schema.json");
        validateJsonSchema(
          positioningSchema,
          productPositionJson,
          `品牌產品檔 products/${opts.productId}.json`,
        );
      } else if (requiresPositioningSeed) {
        throw engineError(
          `跳過上游階段需要產品定位檔：products/${opts.productId}.json 尚未建立；請先從頭執行完整流程或補齊定位檔`,
          "PRODUCT_POSITIONING_REQUIRED",
        );
      } else {
        productCatalogEntry = catalogItems.find(
          (item) => String(item.product_id ?? "") === opts.productId,
        );
        if (!productCatalogEntry) {
          throw engineError(
            `找不到產品：${opts.productId}（品牌產品目錄沒有此項目）`,
            "PRODUCT_NOT_FOUND",
          );
        }
      }
    }

    const state: CampaignState = {
      schema_version: 1,
      campaign_id: campaignId,
      tenant_id: opts.tenantId,
      brand_id: opts.brandId,
      mode: campaignMode,
      pipeline_id: pipeline.id,
      project_config: this.buildProjectConfig(pipeline, { ...opts, mode: campaignMode }),
      created_at: nowIso(),
      updated_at: nowIso(),
      ...(opts.url ? { url: opts.url } : { url: brand.base_url }),
      ...(opts.name?.trim() ? { name: opts.name.trim() } : {}),
      ...(opts.note?.trim() ? { note: opts.note.trim() } : {}),
      ...(opts.productId ? { product_id: opts.productId, selected_product_id: opts.productId } : {}),
      inputs_snapshot: [],
      seed_contracts: [],
      stages: Object.fromEntries(pipeline.stages.map((stage) => [stage.id, this.initialStageState(stage)])),
    };

    const snapshotPlan: Array<{ rel: string; content: string }> = [];
    const planSnapshot = (
      sourceRel: string,
      snapshotRel: string,
      kind: string,
      content: string,
    ): InputSnapshotEntry => {
      const entry: InputSnapshotEntry = {
        source_rel: sourceRel,
        snapshot_path: snapshotRel,
        sha256: sha256Text(content),
        kind,
      };
      state.inputs_snapshot.push(entry);
      snapshotPlan.push({ rel: snapshotRel, content });
      return entry;
    };

    // 1) 品牌 context 快照（所有階段只讀快照）
    planSnapshot("product-marketing.md", "inputs/product-marketing.md", "product-marketing", pmContent);
    if (catalogContent !== undefined) {
      planSnapshot("products/catalog.json", "inputs/products/catalog.json", "product-catalog", catalogContent);
    }

    // 1b) 站點探針快照：後端 opts.siteProbe > 品牌可信快取（URL 相符） > 優雅降級
    const targetUrl = opts.url ?? brand.base_url;
    let siteProbeSnapshot: Record<string, unknown>;
    if (isPlainObject(opts.siteProbe)) {
      siteProbeSnapshot = opts.siteProbe;
    } else {
      const cachedProbe = readCachedSiteProbe(brandDir, targetUrl);
      siteProbeSnapshot = cachedProbe ?? {
        available: false,
        url: targetUrl ?? null,
        reason:
          "尚未取得站點探針結果或此專案為純產品描述模式，請依 inputs/product-marketing.md 與 inputs/products/selected_product.json 完成盤點，未確認站點細節標記為待確認",
      };
    }
    planSnapshot(
      "site_probe.json",
      "inputs/site_probe.json",
      "site-probe",
      `${JSON.stringify(siteProbeSnapshot, null, 2)}\n`,
    );

    // 2) 產品定位快照與 seed contract（僅當定位檔已存在時）
    if (opts.productId && productPositionContent !== undefined) {
      const entry = planSnapshot(
        `products/${opts.productId}.json`,
        `inputs/products/${opts.productId}.json`,
        "product-positioning",
        productPositionContent,
      );
      state.seed_contracts.push({
        name: "positioning@v1",
        source_rel: `products/${opts.productId}.json`,
        snapshot_path: entry.snapshot_path,
        sha256: entry.sha256,
        schema: "positioning.schema.json",
      });
    }
    // 尚未有定位檔時，改快照 catalog 內的選定產品，讓後續 S1B 正式產出定位檔。
    if (opts.productId && productPositionContent === undefined && productCatalogEntry) {
      const selectionContent = `${JSON.stringify(
        {
          selected_product_id: opts.productId,
          source: "products/catalog.json",
          product: productCatalogEntry,
        },
        null,
        2,
      )}\n`;
      planSnapshot(
        `products/catalog.json#${opts.productId}`,
        "inputs/products/selected_product.json",
        "product-catalog-selection",
        selectionContent,
      );
    }

    // 3) --from 切入驗證（所有錯誤皆為結構化 400，且不含本機絕對路徑）
    if (fromStage) {
      for (let i = 0; i < startIndex; i += 1) {
        const stage = pipeline.stages[i];
        if (stage) state.stages[stage.id]!.status = "skipped";
      }
      const availableContracts = new Set([
        ...state.seed_contracts.map((seed) => normalizeContractName(seed.name)),
        ...pipeline.stages
          .slice(0, startIndex)
          .map((stage) => normalizeContractName(stage.provides)),
      ]);
      for (const req of startStage?.requires_contracts ?? []) {
        const norm = normalizeContractName(req);
        if (!availableContracts.has(norm)) {
          const isPositioning = norm === "positioning" || norm === "product_positioning";
          throw engineError(
            `無法從 ${fromStage} 切入：缺少上游契約 ${req}${isPositioning ? "（可先從頭執行完整流程或補齊產品定位檔）" : ""}`,
            isPositioning ? "PRODUCT_POSITIONING_REQUIRED" : "MISSING_UPSTREAM_CONTRACT",
          );
        }
        const seed = state.seed_contracts.find(
          (item) => normalizeContractName(item.name) === norm,
        );
        if (!seed) {
          const producer = pipeline.stages.find(
            (stage) => normalizeContractName(stage.provides) === norm,
          );
          if (producer && state.stages[producer.id]?.status === "skipped") {
            const isPositioning = norm === "positioning" || norm === "product_positioning";
            throw engineError(
              `無法從 ${fromStage} 切入：缺少上游契約的 seed 快照 ${req}${isPositioning ? "（請先從頭執行完整流程或補齊產品定位檔）" : ""}`,
              isPositioning ? "PRODUCT_POSITIONING_REQUIRED" : "MISSING_UPSTREAM_CONTRACT",
            );
          }
        }
      }
    }

    let createdCampaignDir = false;
    try {
      fs.mkdirSync(campaignDir, { recursive: true });
      createdCampaignDir = true;
      fs.mkdirSync(path.join(campaignDir, "inputs"), { recursive: true });
      fs.mkdirSync(path.join(campaignDir, "drafts"), { recursive: true });
      fs.mkdirSync(path.join(campaignDir, "artifacts"), { recursive: true });
      const sandbox = new SandboxFs(campaignDir, { publicContacts: brand.public_contacts ?? [] });
      for (const snap of snapshotPlan) {
        sandbox.writeText(snap.rel, snap.content);
      }
      sandbox.writeJson("campaign_state.json", state);
      const catalog = this.openCatalog(opts.tenantId);
      try {
        this.syncCampaign(catalog.db, state);
      } finally {
        catalog.close();
      }
      return { state, campaignDir };
    } catch (error) {
      if (createdCampaignDir) {
        try {
          fs.rmSync(campaignDir, { recursive: true, force: true });
        } catch {
          // rollback 失敗不覆蓋原始錯誤
        }
      }
      throw error;
    }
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

  /**
   * Virtual executor（visual-production / asset-indexer 等無角色 profile 的內部執行器）：
   * pipeline/stage model_alias 僅在此作 fallback（SSOT §9.2）。
   */
  private resolveExecutorStageModel(
    stage: StageDefinition,
    pipeline: PipelineDefinition,
    projectConfig?: CampaignProjectConfig,
  ): {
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
    const stageBinding = projectConfig?.overrides?.stage_models?.[stage.id];
    if (stageBinding) {
      const resolved = resolveBinding(stageBinding, this.mktConfig);
      return { model: resolved.model, thinking: resolved.thinking, label: resolved.label };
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

  private isHeadlessBotEnabled(tenantDir?: string | null): boolean {
    // Phase 2C：cutover 後 flag off 也不得退回舊 role YAML。
    return isHeadlessBotAuthorityActive(this.botRouterConfig, tenantDir ?? null);
  }

  /**
   * Phase 2B（flag MANGO_BOT_ROUTER=1）：以角色身分解析 headless 模型（execute/review）。
   * 唯一 resolver = resolveBotModel；只用 Phase 1 derived projection，drift／pending_rebuild／
   * 無效 override 一律 fail closed（零 provider 呼叫）。flag off 不會呼叫此方法。
   */
  private resolveHeadlessStageRoleModel(params: {
    state: Pick<CampaignState, "tenant_id" | "brand_id" | "campaign_id" | "mode" | "project_config">;
    tenantDir: string;
    stageId: string | null;
    roleRef: string;
    purpose: "execute" | "review";
    executionContext: HeadlessExecutionContext;
    requiredCapabilities?: readonly string[];
  }): HeadlessResolvedRoleModel {
    return resolveHeadlessRoleModel({
      tenantId: params.state.tenant_id,
      roleRef: params.roleRef,
      purpose: params.purpose,
      registryDir: this.registryDir,
      tenantDir: params.tenantDir,
      mktConfig: this.mktConfig,
      project: {
        brandId: params.state.brand_id,
        campaignId: params.state.campaign_id,
        stageId: params.stageId,
      },
      projectOverrides: params.state.project_config?.overrides ?? null,
      mode: params.state.mode,
      execution_context: params.executionContext,
      ...(params.requiredCapabilities ? { requiredCapabilities: params.requiredCapabilities } : {}),
      providerOptions: headlessProviderOptions(this.botRouterConfig),
    });
  }

  /**
   * Maker：flag on → bot resolver（execute；D10 precedence，含專案 stage_models/role_bindings）；
   * flag off → 舊角色明確 model_binding（SSOT §9.1/§9.2，行為完全不變）。
   */
  private resolveMakerStageModel(
    stage: StageDefinition,
    state: Pick<CampaignState, "tenant_id" | "brand_id" | "campaign_id" | "mode" | "project_config">,
    tenantDir: string | undefined,
    executionContext: HeadlessExecutionContext,
  ): EngineResolvedRoleModel {
    const projectConfig = state.project_config;
    if (this.isHeadlessBotEnabled(tenantDir)) {
      if (!tenantDir) {
        throw new Error("headless bot resolver 需要 tenantDir（MANGO_BOT_ROUTER=1）");
      }
      return this.resolveHeadlessStageRoleModel({
        state,
        tenantDir,
        stageId: stage.id,
        roleRef: stage.role,
        purpose: "execute",
        executionContext,
      });
    }
    if (this.modelOverride) {
      return {
        model: this.modelOverride,
        thinking: "off",
        label: `${this.modelOverride.provider}/${this.modelOverride.id}`,
        binding: {
          provider: this.modelOverride.provider,
          model: this.modelOverride.id,
        },
      };
    }
    const stageBinding = projectConfig?.overrides?.stage_models?.[stage.id];
    if (stageBinding) return resolveBinding(stageBinding, this.mktConfig);
    const profile = this.resolveRoleProfile(stage.role, tenantDir, projectConfig);
    return resolveRoleModelBinding(stage.role, profile, this.mktConfig);
  }

  /**
   * Checker/reviewer：flag on → bot resolver（review；不得沿用 maker）；
   * flag off → 舊 checker 角色自己的 model_binding（SSOT §9.2，行為完全不變）。
   */
  private resolveCheckerModel(
    checkerRole: string,
    checkerProfile: { model_binding?: unknown } | null | undefined,
    state: Pick<CampaignState, "tenant_id" | "brand_id" | "campaign_id" | "mode" | "project_config">,
    tenantDir: string | undefined,
    stageId: string | undefined,
    executionContext: HeadlessExecutionContext,
  ): EngineResolvedRoleModel {
    const projectConfig = state.project_config;
    if (this.isHeadlessBotEnabled(tenantDir)) {
      if (!tenantDir) {
        throw new Error("headless bot resolver 需要 tenantDir（MANGO_BOT_ROUTER=1）");
      }
      return this.resolveHeadlessStageRoleModel({
        state,
        tenantDir,
        stageId: stageId ?? null,
        roleRef: checkerRole,
        purpose: "review",
        executionContext,
      });
    }
    if (this.modelOverride) {
      return {
        model: this.modelOverride,
        thinking: "off",
        label: `${this.modelOverride.provider}/${this.modelOverride.id}`,
        binding: {
          provider: this.modelOverride.provider,
          model: this.modelOverride.id,
        },
      };
    }
    const stageBinding = stageId
      ? projectConfig?.overrides?.checker_stage_models?.[stageId]
      : undefined;
    if (stageBinding) return resolveBinding(stageBinding, this.mktConfig);
    return resolveRoleModelBinding(checkerRole, checkerProfile, this.mktConfig);
  }

  /** Phase 2B（flag on）：補寫 headless 角色 model call 的 usage 歸屬（flag off 不呼叫）。 */
  private recordHeadlessRoleUsage(params: {
    tenantId: string;
    campaignId: string;
    roleId: string;
    info: EngineResolvedRoleModel;
    run: Pick<RoleRunResult, "circuit" | "incompleteProviderTurn">;
  }): void {
    if (!isHeadlessResolvedRoleModel(params.info)) return;
    const catalog = this.openCatalog(params.tenantId);
    try {
      catalog.db?.recordUsage({
        campaign_id: params.campaignId,
        role_id: params.roleId,
        provider: params.info.model.provider,
        model: params.info.model.id,
        input_tokens: params.run.circuit.inputTokens,
        cached_tokens: params.run.circuit.cachedTokens,
        output_tokens: params.run.circuit.outputTokens,
        media_units: 0,
        estimated_usd: params.run.circuit.estimatedUsd,
        ...headlessUsageFields(params.info, params.run, this.pricing),
      });
    } finally {
      catalog.close();
    }
  }

  private buildStageUserPrompt(
    stageDef: StageDefinition,
    state: CampaignState,
    sources: ResolvedContractSources,
    brand: BrandConfig,
    revisionNotes: RevisionNote[],
    sandbox: SandboxFs,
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
    const availableFiles = listAvailableSandboxFiles(sandbox, 200);
    const fileList = availableFiles.length
      ? availableFiles.map((file) => `- ${file}`).join("\n")
      : "- （目前無可用檔案）";
    const antiFatigueBlock =
      stageDef.id === "S2_STRATEGY" || stageDef.id === "S3_COPY"
        ? antiFatiguePromptBlock(this.workspace, state.tenant_id, state.brand_id, {
            excludeCampaignId: state.campaign_id,
          })
        : "";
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
      "目前沙箱實際存在檔案（僅可讀取以下路徑）：",
      fileList,
      "",
      "硬性規則：僅可讀取上方列出的實際存在檔案路徑，嚴禁猜測未列出的檔名。若清單中沒有 `inputs/products/<id>.json`，請改讀 `inputs/products/selected_product.json` 與 `inputs/products/catalog.json`；若 `inputs/site_probe.json` 的 `available` 為 `false`，請依既有上下文完成盤點並於報告將站點細節標記為「待確認」。",
      "",
      ...(antiFatigueBlock
        ? ["", "## 近 14 天反重複排除清單（必遵守）", antiFatigueBlock]
        : []),
      "",
      "## 修訂要求（若有）",
      feedback,
      "",
      "## 輸出方式",
      `1. 長文請先用 write_draft 寫入 drafts/ 內的相對路徑。`,
      `2. 再以 submit_contract 提交符合 ${stageDef.schema} 的 Manifest；指標欄位必須指向已存在且非空的草稿。`,
      `3. 本階段指標欄位：${(stageDef.pointer_fields ?? []).join(", ") || "（無）"}`,
      `4. 篇幅紀律：單份草稿精煉控制在 1,500–3,000 中文字（約 4–8 KB）以內，優先採用高密度條列與表格；單次 write_draft 嚴禁超過 4,000 中文字。`,
      ...(revisionNotes.length > 0
        ? ["5. 目前為審查修訂回合：請只針對上方修訂要求指出的缺口精準修改，維持精煉篇幅並立刻呼叫 `submit_contract`。"]
        : []),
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
    const storyMasters = Array.isArray(contract.story_masters)
      ? (contract.story_masters as Array<Record<string, unknown>>)
      : [];
    for (const master of storyMasters) {
      const contentPath = typeof master.content_path === "string" ? master.content_path : "";
      if (contentPath) paths.push(contentPath);
    }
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
    control?: EngineRunControl,
  ): Promise<void> {
    const stageState = state.stages[stageDef.id]!;
    const sandbox = this.campaignSandbox(state.tenant_id, state.brand_id, state.campaign_id);
    const sources = this.resolveContractSources(state, pipeline, sandbox, stageDef);
    const inputHashes = this.collectStageInputHashes(state, sandbox, sources);
    const trace = new TraceLogger(path.join(campaignDir, "trace.jsonl"));
    const tenantDir = this.workspace.tenantDir(state.tenant_id);
    const brandDir = this.workspace.brandDir(state.tenant_id, state.brand_id);
    const harness = this.resolveHarnessForState(state, tenantDir, brandDir);
    const abortSignal = control?.abortSignal ?? this.abortSignal;
    const onEvent = this.makeStageEventSink(stageDef.id, control?.onEvent);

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

    if (abortSignal?.aborted) {
      this.markStageInterrupted(stageState, sandbox, state);
      return;
    }

    try {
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
        onEvent,
        abortSignal,
      );
      if (abortSignal?.aborted && (stageState.status as StageStatus) !== "interrupted") {
        this.markStageInterrupted(stageState, sandbox, state);
      }
      return;
    }

    const schema = loadSchemaFile(this.registryDir, stageDef.schema);
    const roleOverlay = this.resolveRoleOverlay(stageDef.role, tenantDir);
    const roleProfile = this.resolveRoleProfile(stageDef.role, tenantDir, state.project_config);
    const brandNonNegotiables = buildBrandNonNegotiables(brand, rules);
    const skillsToLoad =
      state.project_config?.overrides?.stage_skills?.[stageDef.id] ??
      (stageDef.skills?.length ? stageDef.skills : roleProfile.skills ?? []);
    const composed = composeSkills({
      tenantDir,
      registryDir: this.registryDir,
      homeSkillsDir: this.homeSkillsDir,
      names: skillsToLoad,
    });
    const makerExecutionContext = buildHeadlessExecutionContext({
      roleOverlayText: roleOverlay,
      roleProfile: roleProfile as unknown as Record<string, unknown>,
      composedSkills: composed.skills,
      homeSkillsDir: this.homeSkillsDir,
    });
    const maxRevisions =
      harness.source_scope !== "engine"
        ? harness.params.max_auto_revisions
        : stageDef.max_auto_revisions ??
          pipeline.max_auto_revisions ??
          this.mktConfig.defaults?.max_auto_revisions ??
          harness.params.max_auto_revisions ??
          2;
    const maxGate1aRetries = 2;
    const maxTotalAttempts = maxRevisions + maxGate1aRetries + 1;
    let gate1aBlocks = 0;
    let checkerRevisions = 0;
    const maxTurnsOverride = harness.capabilities.step_budget_guard
      ? harness.params.max_turns_override ?? undefined
      : undefined;
    const maxCostOverride = harness.capabilities.step_budget_guard
      ? harness.params.max_cost_usd_override ?? undefined
      : undefined;
    const breakerConfig = {
      maxTurns:
        maxTurnsOverride ??
        stageDef.max_turns ??
        tenant.default_budget?.max_turns ??
        DEFAULT_MAKER_MAX_TURNS,
      maxTokens: tenant.default_budget?.max_tokens,
      maxCostUsd: maxCostOverride ?? tenant.default_budget?.max_cost_usd,
    };
    const checkerBreakerConfig = {
      maxTurns: maxTurnsOverride ?? stageDef.checker_max_turns ?? DEFAULT_CHECKER_MAX_TURNS,
      maxTokens: tenant.default_budget?.max_tokens,
      maxCostUsd: maxCostOverride ?? tenant.default_budget?.max_cost_usd,
    };

    const localFeedback: RevisionNote[] = [...stageState.revision_notes];
    for (let attempt = 1; attempt <= maxTotalAttempts; attempt += 1) {
      if (abortSignal?.aborted) {
        this.markStageInterrupted(stageState, sandbox, state);
        return;
      }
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
      const prompt = this.buildStageUserPrompt(stageDef, state, sources, brand, localFeedback, sandbox);
      const makerSpecial = this.resolveMakerStageModel(stageDef, state, tenantDir, makerExecutionContext);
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
        onEvent,
        abortSignal,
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
        ...(isHeadlessResolvedRoleModel(makerSpecial)
          ? headlessUsageFields(makerSpecial, run, this.pricing)
          : {}),
      });
      if (abortSignal?.aborted) {
        trace.log({
          run_id: `${state.campaign_id}:${stageDef.id}:maker:${attempt}:${Date.now()}`,
          role_id: stageDef.role,
          model: makerSpecial.label,
          ...headlessTraceFields(makerSpecial),
          skill_hashes: composed.hashes,
          input_hashes: inputHashes,
          turns: run.turns,
          input_tokens: run.circuit.inputTokens,
          output_tokens: run.circuit.outputTokens,
          estimated_usd: run.circuit.estimatedUsd,
          ...headlessTraceCostFields(makerSpecial, run, this.pricing),
          status: "interrupted",
          output_hashes: {},
          warnings: sandbox.warnings.slice(warnStart),
        });
        this.markStageInterrupted(stageState, sandbox, state);
        return;
      }
      if (run.status !== "completed" || !run.contract) {
        trace.log({
          run_id: `${state.campaign_id}:${stageDef.id}:maker:${attempt}:${Date.now()}`,
          role_id: stageDef.role,
          model: makerSpecial.label,
          ...headlessTraceFields(makerSpecial),
          skill_hashes: composed.hashes,
          input_hashes: inputHashes,
          turns: run.turns,
          input_tokens: run.circuit.inputTokens,
          output_tokens: run.circuit.outputTokens,
          estimated_usd: run.circuit.estimatedUsd,
          ...headlessTraceCostFields(makerSpecial, run, this.pricing),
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
      const masterList = Array.isArray(contract.story_masters)
        ? (contract.story_masters as Array<Record<string, unknown>>)
        : [];
      for (const master of masterList) {
        const contentPath = typeof master.content_path === "string" ? master.content_path : "";
        let invalid = false;
        let reason = "";
        try {
          if (!contentPath || !sandbox.exists(contentPath)) {
            invalid = true;
            reason = `故事母本檔案不存在：${contentPath || "(missing)"}`;
          } else if (!sandbox.readText(contentPath).trim()) {
            invalid = true;
            reason = `故事母本檔案為空：${contentPath}`;
          }
        } catch {
          invalid = true;
          reason = `故事母本檔案無法讀取：${contentPath || "(missing)"}`;
        }
        if (invalid) {
          stageState.status = "halted";
          stageState.last_error = reason;
          stageState.gate_history.push({
            at: nowIso(),
            action: "run_failed",
            source: "engine",
            verdict: "invalid_story_master",
            note: reason,
          });
          this.saveCampaignState(sandbox, state);
          return;
        }
      }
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
        ...headlessTraceFields(makerSpecial),
        skill_hashes: composed.hashes,
        input_hashes: inputHashes,
        turns: run.turns,
        input_tokens: run.circuit.inputTokens,
        output_tokens: run.circuit.outputTokens,
        estimated_usd: run.circuit.estimatedUsd,
        ...headlessTraceCostFields(makerSpecial, run, this.pricing),
        status: run.status,
        output_hashes: outputHashes,
        warnings: sandbox.warnings.slice(warnStart),
      });

      // Gate 1A（0-token 機械檢查）
      let gate1a: GateResult | undefined;
      if (stageDef.deterministic_gate && !harness.capabilities.gate1a_deterministic) {
        stageState.gate_history.push({
          at: nowIso(),
          action: "gate1a_skipped_by_harness",
          source: "engine",
          verdict: "SKIPPED",
          note: "已依目前 Pi 底座設定跳過 Gate 1A 機械阻擋（仍保留結構化 schema 驗證）。",
        });
      }
      if (stageDef.deterministic_gate && harness.capabilities.gate1a_deterministic) {
        const documents: Array<{
          path: string;
          content: string;
          channel?: string;
          skipChannelLength?: boolean;
          carrierKind?: string;
        }> = [];
        const storyMastersForGate = Array.isArray(contract.story_masters)
          ? (contract.story_masters as Array<Record<string, unknown>>)
          : [];
        for (const master of storyMastersForGate) {
          const contentPath = typeof master.content_path === "string" ? master.content_path : undefined;
          if (!contentPath) continue;
          documents.push({
            path: contentPath,
            content: sandbox.readText(contentPath),
            skipChannelLength: true,
            carrierKind: "story_master",
          });
        }
        const copyItems = Array.isArray(contract.copy_items) ? contract.copy_items : [];
        if (copyItems.length > 0) {
          for (const item of copyItems) {
            const obj = item as Record<string, unknown>;
            const contentPath = typeof obj.content_path === "string" ? obj.content_path : undefined;
            if (!contentPath) continue;
            const carrierType = typeof obj.carrier_type === "string" ? obj.carrier_type : undefined;
            const skipChannelLength =
              carrierType === "comic_4panel" ||
              carrierType === "poster_copy" ||
              carrierType === "short_video_script";
            documents.push({
              path: contentPath,
              content: sandbox.readText(contentPath),
              channel: resolveCopyItemChannel(obj),
              ...(skipChannelLength ? { skipChannelLength: true } : {}),
              ...(carrierType ? { carrierKind: carrierType } : {}),
            });
          }
        } else if (storyMastersForGate.length === 0) {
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
          gate1aBlocks += 1;
          if (gate1aBlocks <= maxGate1aRetries && attempt < maxTotalAttempts) continue;
          stageState.status = "waiting_gate";
          stageState.output_paths = outputPaths;
          stageState.output_hashes = outputHashes;
          stageState.last_error = `Gate 1A 阻擋且已達機械重試上限（${gate1aBlocks} 次），待人工裁決`;
          this.saveCampaignState(sandbox, state);
          return;
        }
      }

      // Gate 1B（獨立 Checker 子會話）
      if (stageDef.checker_role && !harness.capabilities.checker_dual_review) {
        stageState.gate_history.push({
          at: nowIso(),
          action: "checker_skipped_by_harness",
          source: "engine",
          verdict: "SKIPPED",
          note: "已依目前 Pi 底座設定跳過 Checker 自動審查，直接進入人工審批。",
        });
      } else if (stageDef.checker_role) {
        const checkerProfile = this.resolveRoleProfile(stageDef.checker_role, tenantDir, state.project_config);
        const checkerSkills =
          state.project_config?.overrides?.stage_checker_skills?.[stageDef.id] ??
          (stageDef.checker_skills?.length
            ? stageDef.checker_skills
            : checkerProfile.skills ?? []);
        const checkerComposed = composeSkills({
          tenantDir,
          registryDir: this.registryDir,
          homeSkillsDir: this.homeSkillsDir,
          names: checkerSkills,
        });
        const checkerOverlay = this.resolveRoleOverlay(stageDef.checker_role, tenantDir);
        const checkerExecutionContext = buildHeadlessExecutionContext({
          roleOverlayText: checkerOverlay,
          roleProfile: checkerProfile as unknown as Record<string, unknown>,
          composedSkills: checkerComposed.skills,
          homeSkillsDir: this.homeSkillsDir,
        });
        // Checker 使用自己的 model_binding，不得沿用 maker 模型（SSOT §9.2）。
        const checkerSpecial = this.resolveCheckerModel(
          stageDef.checker_role,
          checkerProfile,
          state,
          tenantDir,
          stageDef.id,
          checkerExecutionContext,
        );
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
          model: checkerSpecial.model,
          thinkingLevel: checkerSpecial.thinking,
          schema: reviewSchema,
          upstreamContracts,
          currentContract: contract,
          drafts,
          gate1aSummary: gate1a ? summarizeGateResult(gate1a) : undefined,
          streamFn: this.streamFn,
          pricing: this.pricing,
          breakerConfig: checkerBreakerConfig,
          onEvent,
          abortSignal,
        });
        db?.recordUsage({
          campaign_id: state.campaign_id,
          role_id: stageDef.checker_role,
          provider: checkerSpecial.model.provider,
          model: checkerSpecial.model.id,
          input_tokens: checkerResult.run.circuit.inputTokens,
          cached_tokens: checkerResult.run.circuit.cachedTokens,
          output_tokens: checkerResult.run.circuit.outputTokens,
          media_units: 0,
          estimated_usd: checkerResult.run.circuit.estimatedUsd,
          ...(isHeadlessResolvedRoleModel(checkerSpecial)
            ? headlessUsageFields(checkerSpecial, checkerResult.run, this.pricing)
            : {}),
        });
        if (abortSignal?.aborted) {
          trace.log({
            run_id: `${state.campaign_id}:${stageDef.id}:checker:${attempt}:${Date.now()}`,
            role_id: stageDef.checker_role,
            model: checkerSpecial.label,
            ...headlessTraceFields(checkerSpecial),
            skill_hashes: checkerComposed.hashes,
            input_hashes: outputHashes,
            turns: checkerResult.run.turns,
            input_tokens: checkerResult.run.circuit.inputTokens,
            output_tokens: checkerResult.run.circuit.outputTokens,
            estimated_usd: checkerResult.run.circuit.estimatedUsd,
            ...headlessTraceCostFields(checkerSpecial, checkerResult.run, this.pricing),
            status: "interrupted",
            output_hashes: {},
            warnings: sandbox.warnings.slice(checkerWarnStart),
          });
          this.markStageInterrupted(stageState, sandbox, state);
          return;
        }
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
          model: checkerSpecial.label,
          ...headlessTraceFields(checkerSpecial),
          skill_hashes: checkerComposed.hashes,
          input_hashes: outputHashes,
          turns: checkerResult.run.turns,
          input_tokens: checkerResult.run.circuit.inputTokens,
          output_tokens: checkerResult.run.circuit.outputTokens,
          estimated_usd: checkerResult.run.circuit.estimatedUsd,
          ...headlessTraceCostFields(checkerSpecial, checkerResult.run, this.pricing),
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
          checkerRevisions += 1;
          if (checkerRevisions <= maxRevisions && attempt < maxTotalAttempts) continue;
          stageState.status = "waiting_gate";
          stageState.output_paths = outputPaths;
          stageState.output_hashes = outputHashes;
          stageState.last_error = `Checker 未通過且已達自動修訂上限（已修訂 ${checkerRevisions} 次），待人工裁決`;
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
    } catch (caught) {
      if (!abortSignal?.aborted && (stageState.status as StageStatus) !== "interrupted") {
        const sanitized = sanitizeErrorMessage(caught instanceof Error ? caught.message : String(caught));
        stageState.status = "interrupted";
        stageState.last_error = sanitized;
        stageState.gate_history.push({
          at: nowIso(),
          action: "failed",
          source: "engine",
          note: sanitized,
        });
        this.saveCampaignState(sandbox, state);
        try {
          if (db) {
            this.syncCampaign(db, state);
          } else {
            const catalog = this.openCatalog(state.tenant_id);
            try {
              this.syncCampaign(catalog.db, state);
            } finally {
              catalog.close();
            }
          }
        } catch {
          // 同步失敗不得蓋掉原始錯誤
        }
      }
      throw caught;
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
    onEvent?: (ev: RoleExecutionEvent) => void,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    const stageState = state.stages[stageDef.id]!;
    stageState.attempts += 1;
    const brandNonNegotiables = buildBrandNonNegotiables(brand, rules);
    const tenantDir = this.workspace.tenantDir(state.tenant_id);
    const brandDir = this.workspace.brandDir(state.tenant_id, state.brand_id);
    const harness = this.resolveHarnessForState(state, tenantDir, brandDir);
    const maxTurnsOverride = harness.capabilities.step_budget_guard
      ? harness.params.max_turns_override ?? undefined
      : undefined;
    const maxCostOverride = harness.capabilities.step_budget_guard
      ? harness.params.max_cost_usd_override ?? undefined
      : undefined;
    const breakerConfig = {
      maxTurns: maxTurnsOverride ?? tenant.default_budget?.max_turns,
      maxTokens: tenant.default_budget?.max_tokens,
      maxCostUsd: maxCostOverride ?? tenant.default_budget?.max_cost_usd,
    };
    const stageSpecial = this.resolveExecutorStageModel(stageDef, pipeline, state.project_config);

    if (stageDef.executor === "visual-production") {
      const brief = sources.byName["art_brief"]?.json as Record<string, unknown> | undefined;
      const positioning = sources.byName["positioning"]?.json as Record<string, unknown> | undefined;
      if (!brief) throw new Error("visual-production 缺少 art_brief 上游契約");
      const designTokens = this.workspace.loadDesignTokens(state.tenant_id, state.brand_id);
      const skipVlm = harness.capabilities.vlm_visual_qa === false;
      // Phase 2B（flag on）：只有真正要跑 VLM QA（skipVlm=false）時才解析 reviewers/vlm-visual-qa；
      // skip 路徑不得因 VLM bot/model/credential 故障而阻塞 S5，也不得產生 VLM provider/usage。
      let vlmRoleModel: HeadlessResolvedRoleModel | undefined;
      let vlmContext:
        | { roleOverlay: string; skillMethodology: string; skillHashes: Record<string, string> }
        | undefined;
      if (this.isHeadlessBotEnabled(tenantDir) && !skipVlm) {
        const vlmRoleRef = "reviewers/vlm-visual-qa";
        const vlmProfile = this.resolveRoleProfile(vlmRoleRef, tenantDir, state.project_config);
        const vlmSkills =
          state.project_config?.overrides?.stage_checker_skills?.[stageDef.id] ??
          (stageDef.checker_skills?.length
            ? stageDef.checker_skills
            : vlmProfile.skills ?? ["image"]);
        const vlmOverlay = this.resolveRoleOverlay(vlmRoleRef, tenantDir);
        const vlmComposed = composeSkills({
          tenantDir,
          registryDir: this.registryDir,
          homeSkillsDir: this.homeSkillsDir,
          names: vlmSkills,
        });
        const vlmExecutionContext = buildHeadlessExecutionContext({
          roleOverlayText: vlmOverlay,
          roleProfile: vlmProfile as unknown as Record<string, unknown>,
          composedSkills: vlmComposed.skills,
          homeSkillsDir: this.homeSkillsDir,
        });
        vlmRoleModel = this.resolveHeadlessStageRoleModel({
          state,
          tenantDir,
          stageId: stageDef.id,
          roleRef: vlmRoleRef,
          purpose: "review",
          executionContext: vlmExecutionContext,
          requiredCapabilities: ["vision"],
        });
        vlmContext = {
          roleOverlay: vlmOverlay,
          skillMethodology: vlmComposed.combinedContent,
          skillHashes: vlmComposed.hashes,
        };
      }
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
        ...(vlmRoleModel ? { vlmRoleModel, vlmContext } : {}),
        streamFn: this.streamFn,
        pricing: this.pricing,
        breakerConfig,
        brandNonNegotiables,
        registryDir: this.registryDir,
        homeSkillsDir: this.homeSkillsDir,
        db,
        recordToCatalog: this.recordToCatalog,
        onEvent,
        abortSignal,
        enableCheckpoints: harness.capabilities.durable_checkpoints !== false,
        skipVlm,
        vlmMode: harness.params.vlm_mode,
        singleItemResilience: harness.capabilities.single_item_resilience !== false,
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
          const derivedFromMasterId =
            (typeof briefItem?.derived_from_master_id === "string" &&
              briefItem.derived_from_master_id.trim()) ||
            (typeof item.master_id === "string" && item.master_id.trim()) ||
            (typeof item.derived_from_master_id === "string" && item.derived_from_master_id.trim()) ||
            "";
          const sourceItemId =
            (typeof briefItem?.source_item_id === "string" && briefItem.source_item_id.trim()) ||
            (typeof item.item_id === "string" && item.item_id.trim()) ||
            (typeof item.source_item_id === "string" && item.source_item_id.trim()) ||
            "";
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
              master_id: derivedFromMasterId || null,
              derived_from_master_id: derivedFromMasterId || null,
              item_id: sourceItemId || null,
              source_item_id: sourceItemId || null,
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

  async resumeCampaign(
    tenantId: string,
    brandId: string,
    campaignId: string,
    control?: EngineRunControl,
  ): Promise<CampaignState> {
    const tenant = this.workspace.loadTenant(tenantId);
    const brand = this.workspace.loadBrand(tenantId, brandId);
    const rules = this.workspace.loadGateRules(tenantId, brandId);
    const sandbox = this.campaignSandbox(tenantId, brandId, campaignId);
    const state = sandbox.readJson<CampaignState>("campaign_state.json");
    const tenantDir = this.workspace.tenantDir(tenantId);
    const pipeline = this.resolvePipeline(state.pipeline_id, tenantDir);
    const stageAdded = this.ensureStageStates(state, pipeline);
    const abortSignal = control?.abortSignal ?? this.abortSignal;
    if (stageAdded || this.refreshStale(state, pipeline, sandbox)) {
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
        if (abortSignal?.aborted) break;
        // pending / revised / stale / halted / interrupted / running 皆重新執行
        await this.executeStage(
          tenant,
          brand,
          rules,
          pipeline,
          stageDef,
          state,
          campaignDir,
          catalog.db,
          control,
        );
        this.syncCampaign(catalog.db, state);
        if (abortSignal?.aborted) break;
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

  /**
   * W2：只執行指定的一個 pipeline 關卡；不自動推進下游，也不跳過人工 gate。
   * 要求上游關卡已 approved/skipped；expectedRoleId 由 proposal target 帶入並對 pipeline stageDef.role 再驗。
   */
  async runStage(
    tenantId: string,
    brandId: string,
    campaignId: string,
    stageId: string,
    control?: EngineRunControl & { expectedRoleId?: string | null },
  ): Promise<CampaignState> {
    const tenant = this.workspace.loadTenant(tenantId);
    const brand = this.workspace.loadBrand(tenantId, brandId);
    const rules = this.workspace.loadGateRules(tenantId, brandId);
    const sandbox = this.campaignSandbox(tenantId, brandId, campaignId);
    const state = sandbox.readJson<CampaignState>("campaign_state.json");
    const tenantDir = this.workspace.tenantDir(tenantId);
    const pipeline = this.resolvePipeline(state.pipeline_id, tenantDir);
    const stageAdded = this.ensureStageStates(state, pipeline);
    if (stageAdded || this.refreshStale(state, pipeline, sandbox)) {
      this.saveCampaignState(sandbox, state);
    }
    const stageIndex = pipeline.stages.findIndex((item) => item.id === stageId);
    const stageDef = stageIndex >= 0 ? pipeline.stages[stageIndex]! : null;
    if (!stageDef) throw new Error(`STAGE_NOT_FOUND: campaign 中找不到關卡 ${stageId}`);
    const stageRole = stageDef.role ?? null;
    if (control?.expectedRoleId && stageRole !== control.expectedRoleId) {
      throw new Error(
        `STAGE_ROLE_MISMATCH: 關卡 ${stageId} 的角色是 ${String(stageRole)}，不是 ${control.expectedRoleId}`,
      );
    }
    for (const previous of pipeline.stages.slice(0, stageIndex)) {
      const prevState = state.stages[previous.id];
      if (!prevState) continue;
      if (prevState.status !== "approved" && prevState.status !== "skipped") {
        throw new Error(
          `STAGE_NOT_READY: 上游關卡 ${previous.id} 尚未完成（目前 ${prevState.status}）`,
        );
      }
    }
    const stageState = state.stages[stageId];
    if (!stageState) throw new Error(`STAGE_NOT_FOUND: campaign 中找不到關卡狀態 ${stageId}`);
    if (stageState.status === "approved" || stageState.status === "skipped") {
      throw new Error(`STAGE_ALREADY_DONE: 關卡 ${stageId} 已完成（${stageState.status}）`);
    }
    if (stageState.status === "waiting_gate") {
      throw new Error(`STAGE_WAITING_GATE: 關卡 ${stageId} 正在等待人工核准或退件`);
    }
    if (control?.abortSignal?.aborted) throw new Error("關卡任務已中止");
    const campaignDir = this.campaignDir(tenantId, brandId, campaignId);
    const catalog = this.openCatalog(tenantId);
    try {
      await this.executeStage(
        tenant,
        brand,
        rules,
        pipeline,
        stageDef,
        state,
        campaignDir,
        catalog.db,
        control,
      );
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
    const tenantDir = this.workspace.tenantDir(tenantId);
    const pipeline = this.resolvePipeline(state.pipeline_id, tenantDir);
    if (this.ensureStageStates(state, pipeline) || this.refreshStale(state, pipeline, sandbox)) {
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
    const tenantDir = this.workspace.tenantDir(tenantId);
    const pipeline = this.resolvePipeline(state.pipeline_id, tenantDir);
    if (this.refreshStale(state, pipeline, sandbox)) {
      this.saveCampaignState(sandbox, state);
    }
    const st = state.stages[stageId];
    if (!st) throw new Error(`campaign ${campaignId} 沒有階段 ${stageId}`);
    return { sandbox, state, pipeline, st };
  }


  async previewStaleImpact(
    tenantId: string,
    brandId: string,
    campaignId: string,
    targetStageId: string,
  ): Promise<{ target: string; affected: string[] }> {
    const sandbox = this.campaignSandbox(tenantId, brandId, campaignId);
    const state = sandbox.readJson<CampaignState>("campaign_state.json");
    const tenantDir = this.workspace.tenantDir(tenantId);
    const pipeline = this.resolvePipeline(state.pipeline_id, tenantDir);
    if (!pipeline.stages.some((stage) => stage.id === targetStageId)) {
      throw Object.assign(new Error(`campaign ${campaignId} 沒有階段 ${targetStageId}`), {
        statusCode: 404,
      });
    }
    const affected: string[] = [];
    const visited = new Set<string>();
    const queue = [targetStageId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const currentContract = normalizeContractName(
        pipeline.stages.find((stage) => stage.id === current)?.provides ?? "",
      );
      for (const stage of pipeline.stages) {
        if (visited.has(stage.id)) continue;
        const requires = (stage.requires_contracts ?? []).map(normalizeContractName);
        if (!requires.includes(currentContract)) continue;
        visited.add(stage.id);
        const st = state.stages[stage.id];
        if (st && st.status !== "pending" && st.status !== "skipped") {
          affected.push(stage.id);
        }
        queue.push(stage.id);
      }
    }
    return { target: targetStageId, affected };
  }

  private validateDraftRelPath(draftRelPath: string): string {
    if (typeof draftRelPath !== "string" || draftRelPath.trim().length === 0) {
      throw new SandboxEscapeError("草稿路徑不可為空");
    }
    const normalized = draftRelPath.replace(/\\/g, "/");
    if (
      normalized.startsWith("/") ||
      normalized.includes("\0") ||
      normalized.split("/").some((segment) => segment === ".." || segment === ".") ||
      !normalized.startsWith("drafts/") ||
      !normalized.endsWith(".md")
    ) {
      throw new SandboxEscapeError(`草稿路徑不合法（必須位於 drafts/ 且為 .md）：${draftRelPath}`);
    }
    return normalized;
  }

  private async runTypographyOverlayGate(
    briefId: string,
    item: Record<string, unknown>,
    brand: BrandConfig,
    rules: GateRules,
  ): Promise<GateResult | null> {
    const overlay = item.typography_overlay;
    if (!isPlainObject(overlay) || overlay.enabled === false) return null;
    const content = ["headline", "subheadline", "cta_badge", "required_disclaimer", "required_cta_question"]
      .map((key) => (typeof overlay[key] === "string" ? (overlay[key] as string) : ""))
      .filter((value) => value.length > 0)
      .join("\n");
    return await runDeterministicGate({
      rules,
      brand,
      documents: [{ path: `art_brief:${briefId}:typography_overlay`, content }],
      fetcher: this.fetcher,
    });
  }

  async updateCopyDraft(
    tenantId: string,
    brandId: string,
    campaignId: string,
    draftRelPath: string,
    content: string,
    expectedSha256?: string,
  ): Promise<{ path: string; sha256: string; gate1a: GateResult }> {
    const normalized = this.validateDraftRelPath(draftRelPath);
    const sandbox = this.campaignSandbox(tenantId, brandId, campaignId);
    const state = sandbox.readJson<CampaignState>("campaign_state.json");
    const tenantDir = this.workspace.tenantDir(tenantId);
    const pipeline = this.resolvePipeline(state.pipeline_id, tenantDir);
    const st = state.stages["S3_COPY"];
    if (!st) throw notFoundError(`campaign ${campaignId} 沒有階段 S3_COPY`);
    sandbox.resolve(normalized);
    const currentContent = sandbox.exists(normalized) ? sandbox.readText(normalized) : "";
    assertExpectedSha256(currentContent, expectedSha256, normalized);

    let channel: string | undefined;
    let carrierKind: string | undefined;
    let skipChannelLength = false;
    if (sandbox.exists("artifacts/04_copy_bundle.json")) {
      try {
        const bundle = sandbox.readJson<Record<string, unknown>>("artifacts/04_copy_bundle.json");
        const masters = Array.isArray(bundle.story_masters)
          ? (bundle.story_masters as Array<Record<string, unknown>>)
          : [];
        const isStoryMaster = masters.some((master) => {
          const contentPath =
            typeof master.content_path === "string"
              ? master.content_path.replace(/^\.\//, "")
              : "";
          return contentPath === normalized;
        });
        if (isStoryMaster) {
          skipChannelLength = true;
          carrierKind = "story_master";
        } else {
          const items = Array.isArray(bundle.copy_items)
            ? (bundle.copy_items as Array<Record<string, unknown>>)
            : [];
          const found = items.find((item) => {
            const contentPath =
              typeof item.content_path === "string"
                ? item.content_path.replace(/^\.\//, "")
                : "";
            return contentPath === normalized;
          });
          if (found) channel = resolveCopyItemChannel(found);
          if (found && typeof found.carrier_type === "string") {
            carrierKind = found.carrier_type;
            skipChannelLength =
              carrierKind === "comic_4panel" ||
              carrierKind === "poster_copy" ||
              carrierKind === "short_video_script";
          }
        }
      } catch {
        // 索引檔無法解析時仍執行無 channel 的 Gate 1A
      }
    }

    const brand = this.workspace.loadBrand(tenantId, brandId);
    const rules = this.workspace.loadGateRules(tenantId, brandId);
    // 先跑 Gate 1A，通過前絕不寫入磁碟、也不更動 output_paths/output_hashes。
    const gate1a = await runDeterministicGate({
      rules,
      brand,
      documents: [
        {
          path: normalized,
          content,
          channel,
          ...(skipChannelLength ? { skipChannelLength: true } : {}),
          ...(carrierKind ? { carrierKind } : {}),
        },
      ],
      fetcher: this.fetcher,
    });
    if (gate1a.verdict === "BLOCK") {
      st.last_gate1a = {
        verdict: gate1a.verdict,
        blockingCount: gate1a.blockingCount,
        warnCount: gate1a.warnCount,
      };
      st.gate_history.push({
        at: nowIso(),
        action: "copy_draft_blocked",
        source: "human",
        actor: "human",
        verdict: "BLOCK",
        note: summarizeGateResult(gate1a),
        detail: { path: normalized, channel: channel ?? null, blocked: true },
      });
      this.saveCampaignState(sandbox, state);
      try {
        const catalog = this.openCatalog(tenantId);
        try {
          this.syncCampaign(catalog.db, state);
        } finally {
          catalog.close();
        }
      } catch {
        // catalog 同步失敗不得掩蓋 Gate 1A 阻擋錯誤
      }
      throw new ValidationError(
        `文案草稿 ${normalized} 觸發 Gate 1A 紅線阻擋：${summarizeGateResult(gate1a)}`,
        gate1a,
      );
    }

    const written = sandbox.writeText(normalized, content);
    if (!st.output_paths.includes(normalized)) st.output_paths.push(normalized);
    st.output_hashes[normalized] = written.sha256;
    st.last_gate1a = {
      verdict: gate1a.verdict,
      blockingCount: gate1a.blockingCount,
      warnCount: gate1a.warnCount,
    };
    st.gate_history.push({
      at: nowIso(),
      action: "copy_draft_update",
      source: "human",
      actor: "human",
      verdict: gate1a.verdict,
      detail: { path: normalized, sha256: written.sha256, channel: channel ?? null },
    });

    const changed = this.refreshStale(state, pipeline, sandbox);
    if (!changed) this.markDownstreamStale(state, pipeline, "S3_COPY");
    this.saveCampaignState(sandbox, state);
    const catalog = this.openCatalog(tenantId);
    try {
      this.syncCampaign(catalog.db, state);
    } finally {
      catalog.close();
    }
    return { path: normalized, sha256: written.sha256, gate1a };
  }

  async updateArtBriefItem(
    tenantId: string,
    brandId: string,
    campaignId: string,
    briefId: string,
    patch: Record<string, unknown>,
    expectedSha256?: string,
  ): Promise<{
    state: CampaignState;
    brief_id: string;
    sha256: string;
    brief_item: Record<string, unknown>;
    gate1a: GateResult | null;
  }> {
    const artifactRel = "artifacts/05_art_brief.json";
    const sandbox = this.campaignSandbox(tenantId, brandId, campaignId);
    const state = sandbox.readJson<CampaignState>("campaign_state.json");
    const tenantDir = this.workspace.tenantDir(tenantId);
    const pipeline = this.resolvePipeline(state.pipeline_id, tenantDir);
    if (!sandbox.exists(artifactRel)) throw notFoundError(`找不到 ${artifactRel}`);
    const raw = sandbox.readText(artifactRel);
    assertExpectedSha256(raw, expectedSha256, artifactRel);
    const brief = JSON.parse(raw) as Record<string, unknown>;
    const items = Array.isArray(brief.brief_items)
      ? (brief.brief_items as Array<Record<string, unknown>>)
      : [];
    const targetIndex = items.findIndex((item) => item.brief_id === briefId);
    if (targetIndex < 0) throw notFoundError(`找不到 brief item：${briefId}`);
    if (!isPlainObject(patch)) {
      throw new ValidationError("patch 必須為物件");
    }

    const editableFields = [
      "asset_type",
      "render_strategy",
      "aspect_ratio",
      "dimensions",
      "layout_grammar",
      "visual_concept",
      "typography_overlay",
      "selling_axis",
      "derived_from_master_id",
      "source_item_id",
      "comic_panels",
      "storyboard_bridge",
    ];
    const updatedItem: Record<string, unknown> = { ...items[targetIndex]! };
    for (const field of editableFields) {
      if (!Object.prototype.hasOwnProperty.call(patch, field)) continue;
      const value = patch[field];
      if (value === undefined) continue;
      updatedItem[field] = deepMergeValue(updatedItem[field], value);
    }
    const nextItems = items.map((item, index) => (index === targetIndex ? updatedItem : item));
    const nextBrief = { ...brief, brief_items: nextItems };
    const schema = loadSchemaFile(this.registryDir, "art_brief.schema.json");
    validateJsonSchema(schema, nextBrief, "art_brief");

    const brand = this.workspace.loadBrand(tenantId, brandId);
    const rules = this.workspace.loadGateRules(tenantId, brandId);
    const gate1a = await this.runTypographyOverlayGate(briefId, updatedItem, brand, rules);
    if (gate1a && gate1a.verdict === "BLOCK") {
      throw new ValidationError(
        `brief ${briefId} 的 typography_overlay 觸發 Gate 1A 阻擋`,
        gate1a,
      );
    }

    const written = sandbox.writeJson(artifactRel, nextBrief);
    const st = state.stages["S4_CREATIVE"];
    if (st) {
      if (!st.output_paths.includes(artifactRel)) st.output_paths.push(artifactRel);
      st.output_hashes[artifactRel] = written.sha256;
      if (gate1a) {
        st.last_gate1a = {
          verdict: gate1a.verdict,
          blockingCount: gate1a.blockingCount,
          warnCount: gate1a.warnCount,
        };
      }
      st.gate_history.push({
        at: nowIso(),
        action: "art_brief_update",
        source: "human",
        actor: "human",
        verdict: gate1a?.verdict ?? "SKIPPED",
        detail: { brief_id: briefId, sha256: written.sha256 },
      });
    }
    const changed = this.refreshStale(state, pipeline, sandbox);
    if (!changed) this.markDownstreamStale(state, pipeline, "S4_CREATIVE");
    this.saveCampaignState(sandbox, state);
    const catalog = this.openCatalog(tenantId);
    try {
      this.syncCampaign(catalog.db, state);
    } finally {
      catalog.close();
    }
    return {
      state,
      brief_id: briefId,
      sha256: written.sha256,
      brief_item: updatedItem,
      gate1a,
    };
  }

  async reviseArtBriefItem(
    tenantId: string,
    brandId: string,
    campaignId: string,
    briefId: string,
    note: string,
    opts?: { onEvent?: (ev: RoleExecutionEvent & { stageId: string }) => void; abortSignal?: AbortSignal },
  ): Promise<CampaignState> {
    const artifactRel = "artifacts/05_art_brief.json";
    const tenant = this.workspace.loadTenant(tenantId);
    const brand = this.workspace.loadBrand(tenantId, brandId);
    const rules = this.workspace.loadGateRules(tenantId, brandId);
    const sandbox = this.campaignSandbox(tenantId, brandId, campaignId);
    const state = sandbox.readJson<CampaignState>("campaign_state.json");
    const campaignDir = this.campaignDir(tenantId, brandId, campaignId);
    const tenantDir = this.workspace.tenantDir(tenantId);
    const pipeline = this.resolvePipeline(state.pipeline_id, tenantDir);
    const stageDef = pipeline.stages.find((stage) => stage.id === "S4_CREATIVE");
    const st = state.stages["S4_CREATIVE"];
    if (!stageDef || !st) throw notFoundError(`campaign ${campaignId} 沒有階段 S4_CREATIVE`);
    if (!sandbox.exists(artifactRel)) throw notFoundError(`找不到 ${artifactRel}`);
    const briefRaw = sandbox.readJson<Record<string, unknown>>(artifactRel);
    const originalItems = Array.isArray(briefRaw.brief_items)
      ? (briefRaw.brief_items as Array<Record<string, unknown>>)
      : [];
    const targetOriginal = originalItems.find((item) => item.brief_id === briefId);
    if (!targetOriginal) throw notFoundError(`找不到 brief item：${briefId}`);
    const lockedItems = originalItems
      .filter((item) => item.brief_id !== briefId)
      .map((item) => structuredClone(item));
    const lockedSummary = lockedItems.map((item) => ({
      brief_id: item.brief_id,
      asset_type: item.asset_type,
      selling_axis: item.selling_axis,
      aspect_ratio: item.aspect_ratio,
      dimensions: item.dimensions,
      typography_overlay: item.typography_overlay,
    }));

    const abortSignal = opts?.abortSignal ?? this.abortSignal;
    const onEvent = this.makeStageEventSink("S4_CREATIVE", opts?.onEvent ?? this.onEvent);
    const trace = new TraceLogger(path.join(campaignDir, "trace.jsonl"));
    const previousStatus = st.status;
    st.status = "running";
    st.started_at = nowIso();
    this.saveCampaignState(sandbox, state);
    if (abortSignal?.aborted) {
      this.markStageInterrupted(st, sandbox, state);
      return state;
    }

    const schema = loadSchemaFile(this.registryDir, "art_brief.schema.json");
    const roleOverlay = this.resolveRoleOverlay(stageDef.role, tenantDir);
    const roleProfile = this.resolveRoleProfile(stageDef.role, tenantDir, state.project_config);
    const skillsToLoad =
      state.project_config?.overrides?.stage_skills?.[stageDef.id] ??
      (stageDef.skills?.length ? stageDef.skills : roleProfile.skills ?? []);
    const composed = composeSkills({
      tenantDir,
      registryDir: this.registryDir,
      homeSkillsDir: this.homeSkillsDir,
      names: skillsToLoad,
    });
    const makerExecutionContext = buildHeadlessExecutionContext({
      roleOverlayText: roleOverlay,
      roleProfile: roleProfile as unknown as Record<string, unknown>,
      composedSkills: composed.skills,
      homeSkillsDir: this.homeSkillsDir,
    });
    const brandNonNegotiables = buildBrandNonNegotiables(brand, rules);
    const makerBreakerConfig = {
      maxTurns: stageDef.max_turns ?? tenant.default_budget?.max_turns ?? DEFAULT_MAKER_MAX_TURNS,
      maxTokens: tenant.default_budget?.max_tokens,
      maxCostUsd: tenant.default_budget?.max_cost_usd,
    };
    const checkerBreakerConfig = {
      maxTurns: stageDef.checker_max_turns ?? DEFAULT_CHECKER_MAX_TURNS,
      maxTokens: tenant.default_budget?.max_tokens,
      maxCostUsd: tenant.default_budget?.max_cost_usd,
    };
    const makerSpecial = this.resolveMakerStageModel(stageDef, state, tenantDir, makerExecutionContext);
    const contractState = createContractState();
    const contractBundle = createContractTools({
      sandbox,
      schema,
      schemaName: "art_brief.schema.json",
      pointerFields: stageDef.pointer_fields,
      allowedDirs: ["drafts"],
      state: contractState,
    });
    const prompt = [
      `[STAGE] S4_CREATIVE`,
      `[ROLE_ID] ${stageDef.role}`,
      `執行角色：${stageDef.role}`,
      `品牌：${brand.display_name ?? brand.name}（${brand.brand_id}）`,
      `產品：${state.product_id ?? "未指定"}`,
      "",
      "## 本次任務（局部修訂單張 Art Brief 卡片）",
      `僅重寫目標卡片 brief_id=${briefId}。`,
      `人類批註：${note}`,
      "其他卡片已鎖定，禁止修改、刪除或重排；請勿更動其內容。",
      "",
      "## 目標卡片（可重寫）",
      JSON.stringify(targetOriginal, null, 2),
      "",
      "## 唯讀鎖定卡片摘要（禁止修改）",
      JSON.stringify(lockedSummary, null, 2),
      "",
      "## 輸出方式",
      "1. 長文或更新後的簡報請用 write_draft 寫入 drafts/ 內的相對路徑。",
      "2. 再以 submit_contract 提交完整 art_brief Manifest（符合 art_brief.schema.json）。",
      "3. 程式層會將其他鎖定卡片原封不動合併回 brief_items[]。",
      `4. 本階段指標欄位：${(stageDef.pointer_fields ?? []).join(", ") || "（無）"}`,
    ].join("\n");

    const makerRun = await runIsolatedRole({
      roleId: stageDef.role,
      model: makerSpecial.model,
      tools: contractBundle.tools,
      userPrompt: prompt,
      brandNonNegotiables,
      roleOverlay,
      externalSkillMethodology: composed.combinedContent,
      streamFn: this.streamFn,
      pricing: this.pricing,
      breakerConfig: makerBreakerConfig,
      contractState,
      thinkingLevel: makerSpecial.thinking,
      onEvent,
      abortSignal,
      sessionId: `revise-brief-${state.campaign_id}-${briefId}-${Date.now()}`,
    });
    this.recordHeadlessRoleUsage({
      tenantId,
      campaignId: state.campaign_id,
      roleId: stageDef.role,
      info: makerSpecial,
      run: makerRun,
    });
    if (abortSignal?.aborted) {
      this.markStageInterrupted(st, sandbox, state);
      return state;
    }
    if (makerRun.status !== "completed" || !makerRun.contract) {
      st.status = "halted";
      st.last_error = `Art Brief 修訂 Maker 未完成：${makerRun.status}${
        makerRun.error ? `（${makerRun.error}）` : ""
      }`;
      st.gate_history.push({
        at: nowIso(),
        action: "art_brief_revise_failed",
        source: "engine",
        verdict: makerRun.status,
        note: st.last_error,
      });
      this.saveCampaignState(sandbox, state);
      return state;
    }

    const submitted = makerRun.contract.data as Record<string, unknown>;
    const submittedItems = Array.isArray(submitted.brief_items)
      ? (submitted.brief_items as Array<Record<string, unknown>>)
      : [];
    const submittedTarget = submittedItems.find((item) => item.brief_id === briefId);
    if (!submittedTarget) {
      st.status = previousStatus;
      st.last_error = `Maker 未提交目標卡片 ${briefId}`;
      st.gate_history.push({
        at: nowIso(),
        action: "art_brief_revise_invalid",
        source: "engine",
        note: st.last_error,
      });
      this.saveCampaignState(sandbox, state);
      throw new ValidationError(st.last_error);
    }
    // 程式層強制保留所有非目標卡片（不受 Maker 篡改或刪除影響）。
    const mergedItems = originalItems.map((item) =>
      item.brief_id === briefId ? structuredClone(submittedTarget) : structuredClone(item),
    );
    const mergedBrief = { ...submitted, brief_items: mergedItems };
    try {
      validateJsonSchema(schema, mergedBrief, "art_brief");
    } catch (error) {
      st.status = previousStatus;
      st.last_error = error instanceof Error ? error.message : String(error);
      st.gate_history.push({
        at: nowIso(),
        action: "art_brief_revise_invalid",
        source: "engine",
        note: st.last_error,
      });
      this.saveCampaignState(sandbox, state);
      throw error;
    }
    const updatedTarget = mergedItems.find((item) => item.brief_id === briefId)!;
    const gate1a = await this.runTypographyOverlayGate(briefId, updatedTarget, brand, rules);
    st.gate_history.push({
      at: nowIso(),
      action: "art_brief_revise_gate1a",
      source: "engine",
      verdict: gate1a?.verdict ?? "SKIPPED",
      note: gate1a ? summarizeGateResult(gate1a) : "目標卡片無 typography_overlay，無須 Gate 1A",
      detail: {
        brief_id: briefId,
        gate1a: gate1a
          ? {
              verdict: gate1a.verdict,
              blockingCount: gate1a.blockingCount,
              warnCount: gate1a.warnCount,
            }
          : null,
      },
    });
    if (gate1a) {
      st.last_gate1a = {
        verdict: gate1a.verdict,
        blockingCount: gate1a.blockingCount,
        warnCount: gate1a.warnCount,
      };
    }
    if (gate1a && gate1a.verdict === "BLOCK") {
      st.status = previousStatus;
      st.last_error = `brief ${briefId} 的 typography_overlay 觸發 Gate 1A 阻擋`;
      this.saveCampaignState(sandbox, state);
      throw new ValidationError(st.last_error, gate1a);
    }

    const writtenBrief = sandbox.writeJson(artifactRel, mergedBrief);
    const outputPaths = this.stageOutputPaths(mergedBrief, stageDef);
    const outputHashes = hashPaths(sandbox, outputPaths);
    st.output_paths = outputPaths;
    st.output_hashes = outputHashes;
    if (st.output_hashes[artifactRel] !== writtenBrief.sha256) {
      st.output_hashes[artifactRel] = writtenBrief.sha256;
    }
    trace.log({
      run_id: `${state.campaign_id}:S4_CREATIVE:revise-maker:${Date.now()}`,
      role_id: stageDef.role,
      model: makerSpecial.label,
      ...headlessTraceFields(makerSpecial),
      skill_hashes: composed.hashes,
      input_hashes: st.input_hashes,
      turns: makerRun.turns,
      input_tokens: makerRun.circuit.inputTokens,
      output_tokens: makerRun.circuit.outputTokens,
      estimated_usd: makerRun.circuit.estimatedUsd,
      ...headlessTraceCostFields(makerSpecial, makerRun, this.pricing),
      status: makerRun.status,
      output_hashes: outputHashes,
      warnings: [],
    });

    const checkerRole = stageDef.checker_role ?? "reviewers/brief-auditor";
    const checkerProfile = this.resolveRoleProfile(checkerRole, tenantDir, state.project_config);
    const checkerSkills =
      state.project_config?.overrides?.stage_checker_skills?.[stageDef.id] ??
      (stageDef.checker_skills?.length
        ? stageDef.checker_skills
        : checkerProfile.skills ?? []);
    const checkerComposed = composeSkills({
      tenantDir,
      registryDir: this.registryDir,
      homeSkillsDir: this.homeSkillsDir,
      names: checkerSkills,
    });
    const checkerOverlay = this.resolveRoleOverlay(checkerRole, tenantDir);
    const checkerExecutionContext = buildHeadlessExecutionContext({
      roleOverlayText: checkerOverlay,
      roleProfile: checkerProfile as unknown as Record<string, unknown>,
      composedSkills: checkerComposed.skills,
      homeSkillsDir: this.homeSkillsDir,
    });
    // Checker 使用自己的 model_binding，不得沿用 maker 模型（SSOT §9.2）。
    const checkerSpecial = this.resolveCheckerModel(
      checkerRole,
      checkerProfile,
      state,
      tenantDir,
      stageDef.id,
      checkerExecutionContext,
    );
    const reviewSchema = loadSchemaFile(this.registryDir, "review_verdict.schema.json");
    const drafts_ = collectFilesFromPointers(mergedBrief, stageDef.pointer_fields)
      .filter((rel) => sandbox.exists(rel))
      .map((rel) => ({ path: rel, content: sandbox.readText(rel) }));
    const upstreamContracts: Record<string, unknown> = {};
    for (const [rel, key] of [
      ["artifacts/02b_positioning.json", "positioning"],
      ["artifacts/04_copy_bundle.json", "copy_bundle"],
    ] as const) {
      if (!sandbox.exists(rel)) continue;
      try {
        upstreamContracts[key] = sandbox.readJson<unknown>(rel);
      } catch {
        // ignore unreadable upstream
      }
    }
    const checkerResult = await runCheckerGate({
      sandbox,
      roleId: checkerRole,
      stageId: "S4_CREATIVE",
      roleOverlay: checkerOverlay,
      skillMethodology: checkerComposed.combinedContent,
      brandNonNegotiables,
      model: checkerSpecial.model,
      thinkingLevel: checkerSpecial.thinking,
      schema: reviewSchema,
      upstreamContracts,
      currentContract: mergedBrief,
      drafts: drafts_,
      gate1aSummary: gate1a ? summarizeGateResult(gate1a) : undefined,
      streamFn: this.streamFn,
      pricing: this.pricing,
      breakerConfig: checkerBreakerConfig,
      onEvent,
      abortSignal,
    });
    this.recordHeadlessRoleUsage({
      tenantId,
      campaignId: state.campaign_id,
      roleId: checkerRole,
      info: checkerSpecial,
      run: checkerResult.run,
    });
    if (abortSignal?.aborted) {
      this.markStageInterrupted(st, sandbox, state);
      return state;
    }
    const reviewPath = `artifacts/reviews/S4_CREATIVE_revise_${Date.now()}.json`;
    const reviewArtifact = checkerResult.contract ?? {
      status: checkerResult.status,
      verdict: checkerResult.verdict ?? null,
      summary: checkerResult.summary ?? checkerResult.run.error ?? "",
      issues: checkerResult.issues ?? [],
    };
    sandbox.writeJson(reviewPath, reviewArtifact);
    const reviewHash = hashPaths(sandbox, [reviewPath]);
    trace.log({
      run_id: `${state.campaign_id}:S4_CREATIVE:revise-checker:${Date.now()}`,
      role_id: checkerRole,
      model: checkerSpecial.label,
      ...headlessTraceFields(checkerSpecial),
      skill_hashes: checkerComposed.hashes,
      input_hashes: outputHashes,
      turns: checkerResult.run.turns,
      input_tokens: checkerResult.run.circuit.inputTokens,
      output_tokens: checkerResult.run.circuit.outputTokens,
      estimated_usd: checkerResult.run.circuit.estimatedUsd,
      ...headlessTraceCostFields(checkerSpecial, checkerResult.run, this.pricing),
      status:
        checkerResult.status === "completed"
          ? `checker_${checkerResult.verdict}`
          : checkerResult.status,
      output_hashes: reviewHash,
      warnings: [],
    });
    if (checkerResult.status !== "completed" || !checkerResult.verdict) {
      st.status = "halted";
      st.last_error = `Art Brief 修訂 Checker 未完成：${checkerResult.status}${
        checkerResult.run.error ? `（${checkerResult.run.error}）` : ""
      }`;
      st.gate_history.push({
        at: nowIso(),
        action: "checker_failed",
        source: "engine",
        verdict: checkerResult.status,
        note: st.last_error,
      });
      this.saveCampaignState(sandbox, state);
      return state;
    }
    st.last_review = {
      verdict: checkerResult.verdict,
      summary: checkerResult.summary ?? "",
      issues: checkerResult.issues,
      artifact_path: reviewPath,
    };
    st.gate_history.push({
      at: nowIso(),
      action: "checker_review",
      source: "engine",
      verdict: checkerResult.verdict,
      note: checkerResult.summary ?? "",
      detail: { revise: true, brief_id: briefId, review_path: reviewPath },
    });
    st.revision_notes.push({ at: nowIso(), source: "human", note });
    st.revision_count = (st.revision_count ?? 0) + 1;
    st.completed_at = nowIso();
    st.status = "waiting_gate";
    delete st.last_error;
    st.gate_history.push({
      at: nowIso(),
      action: "art_brief_revise",
      source: "engine",
      verdict: checkerResult.verdict,
      note,
      detail: { brief_id: briefId, locked_count: lockedItems.length },
    });
    this.markDownstreamStale(state, pipeline, "S4_CREATIVE");
    st.status = "waiting_gate";
    this.saveCampaignState(sandbox, state);
    const catalog = this.openCatalog(tenantId);
    try {
      this.syncCampaign(catalog.db, state);
    } finally {
      catalog.close();
    }
    return state;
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
