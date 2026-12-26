import fs from "node:fs";
import path from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Model } from "@mariozechner/pi-ai";
import { Workspace, defaultRegistryDir, defaultTenantsRoot } from "../tenant/workspace";
import { SandboxFs } from "../runtime/sandbox-fs";
import { createContractState, createContractTools } from "../runtime/contract-tool";
import {
  runIsolatedRole,
  loadMktConfig,
  defaultMangoPiDir,
  type MktConfig,
} from "../runtime/agent-factory";
import { resolveBinding, resolveRoleModelBinding } from "../runtime/model-binding";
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
} from "../runtime/bot-headless";
import { composeSkills } from "../runtime/skill-composer";
import { loadPricingTable, type PricingTable, type CircuitBreakerConfig } from "../runtime/circuit-breaker";
import { runCheckerGate } from "../gates/checker-gate";
import { TraceLogger } from "./trace-logger";
import {
  buildBrandNonNegotiables,
  loadRoleOverlay,
  loadRoleProfile,
  loadSchemaFile,
} from "./shared";
import { CatalogDb } from "../db/catalog-db";
import { MockImageAdapter } from "../../adapters/image/image-mock";
import type { RenderAdapter } from "../../adapters/base";
import { packageVideoFlow } from "../../adapters/video/video-flow-handoff";

export type VideoStatus =
  | "pending"
  | "waiting_gate_v1"
  | "v1_approved"
  | "waiting_gate_v2"
  | "v2_approved"
  | "packaged"
  | "halted";

export interface VideoKeyframeState {
  shot_id: string;
  kind: "start" | "end";
  path: string;
  vlm_verdict?: string;
  vlm_score?: number;
  vlm_tags?: string[];
}

export interface VideoState {
  schema_version: 1;
  tenant_id: string;
  brand_id: string;
  campaign_id: string;
  storyboard_id: string;
  brief?: string;
  status: VideoStatus;
  created_at: string;
  updated_at: string;
  narrative_path?: string;
  draft_narrative_path?: string;
  storyboard_path?: string;
  draft_storyboard_path?: string;
  keyframes: VideoKeyframeState[];
  package_id?: string;
  package_dir?: string;
  manifest_path?: string;
  last_error?: string;
}

export interface VideoPipelineOptions {
  workspace?: Workspace;
  tenantsRoot?: string;
  registryDir?: string;
  homeSkillsDir?: string;
  mktConfig?: MktConfig;
  pricing?: PricingTable;
  pricingPath?: string;
  streamFn?: StreamFn;
  model?: Model<any>;
  imageAdapter?: RenderAdapter;
  catalogDb?: CatalogDb;
  recordToCatalog?: boolean;
  keyframeWidth?: number;
  keyframeHeight?: number;
  /** Phase 2B（flag MANGO_BOT_ROUTER）：headless bot-aware model resolver；flag off 行為完全不變。 */
  botRouterEnabled?: boolean;
  configPath?: string;
  credentialsPath?: string;
  modelCatalogCachePath?: string;
  providerCenterEnv?: Record<string, string | undefined>;
}

export interface StartVideoOptions {
  tenantId: string;
  brandId: string;
  campaignId: string;
  brief?: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function safeSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned : "shot";
}

export class VideoPipelineEngine {
  readonly workspace: Workspace;
  readonly registryDir: string;
  readonly homeSkillsDir?: string;
  readonly mktConfig: MktConfig;
  readonly pricing?: PricingTable;
  readonly streamFn?: StreamFn;
  readonly modelOverride?: Model<any>;
  readonly imageAdapter: RenderAdapter;
  readonly catalogDb?: CatalogDb;
  readonly recordToCatalog: boolean;
  readonly keyframeWidth: number;
  readonly keyframeHeight: number;
  readonly botRouterConfig: HeadlessBotRouterConfig;

  constructor(options: VideoPipelineOptions = {}) {
    this.workspace =
      options.workspace ??
      new Workspace(
        options.tenantsRoot ?? defaultTenantsRoot(),
        options.registryDir ?? defaultRegistryDir(),
      );
    this.registryDir = options.registryDir ?? this.workspace.registryDir;
    this.homeSkillsDir = options.homeSkillsDir;
    this.mktConfig = options.mktConfig ?? loadMktConfig();
    if (options.pricing) this.pricing = options.pricing;
    else {
      const pricingPath = options.pricingPath ?? path.join(defaultMangoPiDir(), "pricing.yaml");
      this.pricing = fs.existsSync(pricingPath) ? loadPricingTable(pricingPath) : undefined;
    }
    this.streamFn = options.streamFn;
    this.modelOverride = options.model;
    this.imageAdapter = options.imageAdapter ?? new MockImageAdapter();
    this.catalogDb = options.catalogDb;
    this.recordToCatalog = options.recordToCatalog !== false;
    this.keyframeWidth = options.keyframeWidth ?? 1080;
    this.keyframeHeight = options.keyframeHeight ?? 1920;
    this.botRouterConfig = {
      ...(options.botRouterEnabled !== undefined ? { botRouterEnabled: options.botRouterEnabled } : {}),
      ...(options.configPath ? { configPath: options.configPath } : {}),
      ...(options.credentialsPath ? { credentialsPath: options.credentialsPath } : {}),
      ...(options.modelCatalogCachePath ? { modelCatalogCachePath: options.modelCatalogCachePath } : {}),
      ...(options.providerCenterEnv ? { providerCenterEnv: options.providerCenterEnv } : {}),
    };
  }

  private isHeadlessBotEnabled(tenantDir?: string | null): boolean {
    return isHeadlessBotAuthorityActive(this.botRouterConfig, tenantDir ?? null);
  }

  private campaignDir(tenantId: string, brandId: string, campaignId: string): string {
    return path.join(this.workspace.tenantDir(tenantId), "campaigns", brandId, campaignId);
  }

  private openCatalog(tenantId: string): { db: CatalogDb | null; close: () => void } {
    if (this.catalogDb) return { db: this.catalogDb, close: () => {} };
    if (!this.recordToCatalog) return { db: null, close: () => {} };
    const db = CatalogDb.open(this.workspace.tenantDir(tenantId));
    return { db, close: () => db.close() };
  }

  /**
   * 單一 resolver 收口（SSOT §9.2）：video-director / brief-auditor / vlm-visual-qa
   * 各以自己的 model_binding 執行；modelOverride（測試注入）優先。
   * Phase 2B（flag on）：改走同一個 bot resolver（execute/review；D10 專案覆寫），
   * 不讀全域 alias，modelOverride 不再繞過 bot 解析（確保實際模型 = ResolvedBotModel）。
   */
  private resolveRoleModel(
    roleRef: string,
    tenantId: string,
    context: {
      brandId?: string;
      campaignId?: string;
      stageId?: string;
      executionContext: HeadlessExecutionContext;
      requiredCapabilities?: readonly string[];
    },
  ): EngineResolvedRoleModel {
    if (this.isHeadlessBotEnabled(this.workspace.tenantDir(tenantId))) {
      const purpose = roleRef.startsWith("reviewers/") ? "review" : "execute";
      return resolveHeadlessRoleModel({
        tenantId,
        roleRef,
        purpose,
        registryDir: this.registryDir,
        tenantDir: this.workspace.tenantDir(tenantId),
        mktConfig: this.mktConfig,
        ...(context.brandId && context.campaignId
          ? {
              project: {
                brandId: context.brandId,
                campaignId: context.campaignId,
                stageId: context.stageId ?? null,
              },
            }
          : {}),
        execution_context: context.executionContext,
        ...(context.requiredCapabilities
          ? { requiredCapabilities: context.requiredCapabilities }
          : {}),
        providerOptions: headlessProviderOptions(this.botRouterConfig),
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
    const profile = loadRoleProfile(this.registryDir, roleRef, this.workspace.tenantDir(tenantId));
    return resolveRoleModelBinding(roleRef, profile, this.mktConfig);
  }

  private loadState(campaignDir: string): VideoState | null {
    const file = path.join(campaignDir, "video_state.json");
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as VideoState;
  }

  private saveState(campaignDir: string, state: VideoState): void {
    state.updated_at = nowIso();
    const sandbox = new SandboxFs(campaignDir);
    sandbox.writeJson("video_state.json", state);
  }

  private loadContextArtifacts(campaignDir: string): {
    positioning?: unknown;
    campaignPlan?: unknown;
    copyBundle?: unknown;
  } {
    const read = (rel: string): unknown | undefined => {
      const file = path.join(campaignDir, rel);
      if (!fs.existsSync(file)) return undefined;
      try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        return undefined;
      }
    };
    return {
      positioning: read("artifacts/02b_positioning.json"),
      campaignPlan: read("artifacts/03_campaign_plan.json"),
      copyBundle: read("artifacts/04_copy_bundle.json"),
    };
  }

  /**
   * 建立一次實際使用的角色 prompt context（profile/overlay/composed skills）。
   * flag on 時 resolver digest 與實際 prompt 共用同一份 executionContext。
   */
  private buildRoleContext(
    roleRef: string,
    overrideSkills: string[] | undefined,
    tenantId: string,
  ) {
    const tenantDir = this.workspace.tenantDir(tenantId);
    const headless = this.isHeadlessBotEnabled(tenantDir);
    const profile = loadRoleProfile(this.registryDir, roleRef, headless ? tenantDir : undefined);
    const skills = overrideSkills?.length ? overrideSkills : profile.skills ?? [];
    const composed = composeSkills({
      tenantDir,
      registryDir: this.registryDir,
      homeSkillsDir: this.homeSkillsDir,
      names: skills,
    });
    const overlay = loadRoleOverlay(this.registryDir, roleRef, headless ? tenantDir : undefined);
    const executionContext = buildHeadlessExecutionContext({
      roleOverlayText: overlay,
      roleProfile: profile as unknown as Record<string, unknown>,
      composedSkills: composed.skills,
      homeSkillsDir: this.homeSkillsDir,
    });
    return { skills, profile, composed, overlay, executionContext };
  }

  async start(options: StartVideoOptions): Promise<VideoState> {
    const campaignDir = this.campaignDir(options.tenantId, options.brandId, options.campaignId);
    if (!fs.existsSync(campaignDir)) throw new Error(`找不到 campaign 目錄：${campaignDir}`);
    if (this.loadState(campaignDir)) throw new Error("video_state.json 已存在，請使用 mkt video resume");
    const storyboardId = `sb_${options.campaignId}`;
    const state: VideoState = {
      schema_version: 1,
      tenant_id: options.tenantId,
      brand_id: options.brandId,
      campaign_id: options.campaignId,
      storyboard_id: storyboardId,
      ...(options.brief ? { brief: options.brief } : {}),
      status: "pending",
      created_at: nowIso(),
      updated_at: nowIso(),
      keyframes: [],
    };
    this.saveState(campaignDir, state);
    return this.resume(options.tenantId, options.brandId, options.campaignId);
  }

  async approveGate(
    tenantId: string,
    brandId: string,
    campaignId: string,
    gate: "v1" | "v2",
  ): Promise<VideoState> {
    const campaignDir = this.campaignDir(tenantId, brandId, campaignId);
    const state = this.loadState(campaignDir);
    if (!state) throw new Error("找不到 video_state.json，請先執行 mkt video start");
    if (gate === "v1") {
      if (state.status !== "waiting_gate_v1") {
        throw new Error(`Gate V1 目前狀態為 ${state.status}，不可核准`);
      }
      state.status = "v1_approved";
    } else {
      if (state.status !== "waiting_gate_v2") {
        throw new Error(`Gate V2 目前狀態為 ${state.status}，不可核准`);
      }
      state.status = "v2_approved";
    }
    this.saveState(campaignDir, state);
    return state;
  }

  async resume(tenantId: string, brandId: string, campaignId: string): Promise<VideoState> {
    const campaignDir = this.campaignDir(tenantId, brandId, campaignId);
    const state = this.loadState(campaignDir);
    if (!state) throw new Error("找不到 video_state.json，請先執行 mkt video start");
    if (
      state.status === "waiting_gate_v1" ||
      state.status === "waiting_gate_v2" ||
      state.status === "packaged" ||
      state.status === "halted"
    ) {
      return state;
    }
    const catalog = this.openCatalog(tenantId);
    try {
      if (state.status === "pending") {
        await this.executeGateV1(state, campaignDir, catalog.db);
      } else if (state.status === "v1_approved") {
        await this.executeGateV2(state, campaignDir, catalog.db);
      } else if (state.status === "v2_approved") {
        this.executePackaging(state, campaignDir);
      }
      return state;
    } finally {
      catalog.close();
    }
  }

  private async executeGateV1(state: VideoState, campaignDir: string, db: CatalogDb | null): Promise<void> {
    const tenant = this.workspace.loadTenant(state.tenant_id);
    const brand = this.workspace.loadBrand(state.tenant_id, state.brand_id);
    const rules = this.workspace.loadGateRules(state.tenant_id, state.brand_id);
    const brandNonNegotiables = buildBrandNonNegotiables(brand, rules);
    const schema = loadSchemaFile(this.registryDir, "video_narrative.schema.json");
    const directorCtx = this.buildRoleContext("video-director", ["video"], state.tenant_id);
    const briefAuditorCtx = this.buildRoleContext("reviewers/brief-auditor", ["image"], state.tenant_id);
    const roleOverlay = directorCtx.overlay;
    const composed = directorCtx.composed;
    const checkerOverlay = briefAuditorCtx.overlay;
    const checkerSkills = briefAuditorCtx.composed;
    const reviewSchema = loadSchemaFile(this.registryDir, "review_verdict.schema.json");
    const makerModelInfo = this.resolveRoleModel("video-director", state.tenant_id, {
      brandId: state.brand_id,
      campaignId: state.campaign_id,
      stageId: "VIDEO_GATE_V1",
      executionContext: directorCtx.executionContext,
    });
    const breakerConfig: CircuitBreakerConfig = {
      maxTurns: tenant.default_budget?.max_turns ?? 8,
      maxTokens: tenant.default_budget?.max_tokens ?? 150000,
      maxCostUsd: tenant.default_budget?.max_cost_usd ?? 0.5,
    };
    const context = this.loadContextArtifacts(campaignDir);
    const trace = new TraceLogger(path.join(campaignDir, "trace.jsonl"));
    const sandbox = new SandboxFs(campaignDir);
    const draftRel = "drafts/video_narrative.md";
    const artifactRel = "artifacts/video/video_narrative.json";
    let feedback = "";
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const contractState = createContractState();
      const bundle = createContractTools({
        sandbox,
        schema,
        schemaName: "video_narrative.schema.json",
        pointerFields: ["report_path"],
        allowedDirs: ["drafts"],
        state: contractState,
      });
      const prompt = [
        "[STAGE] VIDEO_GATE_V1",
        "執行角色：video-director",
        `品牌：${brand.display_name ?? brand.name}`,
        `活動：${state.campaign_id}`,
        `故事板 ID：${state.storyboard_id}`,
        `主題：${state.brief ?? "依現有定位與文案規劃短影音"}`,
        "",
        "## 上游上下文",
        JSON.stringify(context, null, 2),
        "",
        "## 輸出",
        `請以 write_draft 寫入 ${draftRel}，再以 submit_contract 提交 video_narrative.schema.json 契約。`,
        feedback ? `修訂要求：\n${feedback}` : "",
      ].join("\n");
      const run = await runIsolatedRole({
        roleId: "video-director",
        model: makerModelInfo.model,
        tools: bundle.tools,
        userPrompt: prompt,
        brandNonNegotiables,
        roleOverlay,
        externalSkillMethodology: composed.combinedContent,
        streamFn: this.streamFn,
        pricing: this.pricing,
        breakerConfig,
        contractState,
        thinkingLevel: makerModelInfo.thinking,
      });
      db?.recordUsage({
        campaign_id: state.campaign_id,
        role_id: "video-director",
        provider: makerModelInfo.model.provider,
        model: makerModelInfo.model.id,
        input_tokens: run.circuit.inputTokens,
        cached_tokens: run.circuit.cachedTokens,
        output_tokens: run.circuit.outputTokens,
        estimated_usd: run.circuit.estimatedUsd,
        ...(isHeadlessResolvedRoleModel(makerModelInfo)
          ? headlessUsageFields(makerModelInfo, run, this.pricing)
          : {}),
      });
      trace.log({
        run_id: `${state.campaign_id}:video:v1:maker:${attempt}:${Date.now()}`,
        role_id: "video-director",
        model: makerModelInfo.label,
        ...headlessTraceFields(makerModelInfo),
        skill_hashes: composed.hashes,
        input_hashes: {},
        turns: run.turns,
        input_tokens: run.circuit.inputTokens,
        output_tokens: run.circuit.outputTokens,
        estimated_usd: run.circuit.estimatedUsd,
        ...headlessTraceCostFields(makerModelInfo, run, this.pricing),
        status: run.status,
        output_hashes: {},
        warnings: [],
        gate: "V1",
      });
      if (run.status !== "completed" || !run.contract) {
        state.status = "halted";
        state.last_error = `Gate V1 Maker 未完成：${run.status}`;
        this.saveState(campaignDir, state);
        return;
      }
      const narrative = run.contract.data as Record<string, any>;
      sandbox.writeJson(artifactRel, narrative);
      const narrativeHash = sandbox.sha256(sandbox.readText(artifactRel));
      // Checker 使用自己的 model_binding，不得沿用 maker 模型（SSOT §9.2）。
      const checkerModelInfo = this.resolveRoleModel("reviewers/brief-auditor", state.tenant_id, {
        brandId: state.brand_id,
        campaignId: state.campaign_id,
        stageId: "VIDEO_GATE_V1",
        executionContext: briefAuditorCtx.executionContext,
      });
      const checker = await runCheckerGate({
        sandbox,
        roleId: "reviewers/brief-auditor",
        stageId: "VIDEO_GATE_V1",
        roleOverlay: checkerOverlay,
        skillMethodology: checkerSkills.combinedContent,
        brandNonNegotiables,
        model: checkerModelInfo.model,
        thinkingLevel: checkerModelInfo.thinking,
        schema: reviewSchema,
        upstreamContracts: context as Record<string, unknown>,
        currentContract: narrative,
        drafts: [{ path: draftRel, content: sandbox.readText(draftRel) }],
        gate1aSummary: "Gate V1：腳本與故事節拍文字審查（無圖片附件）",
        streamFn: this.streamFn,
        pricing: this.pricing,
        breakerConfig,
      });
      db?.recordUsage({
        campaign_id: state.campaign_id,
        role_id: "reviewers/brief-auditor",
        provider: checkerModelInfo.model.provider,
        model: checkerModelInfo.model.id,
        input_tokens: checker.run.circuit.inputTokens,
        cached_tokens: checker.run.circuit.cachedTokens,
        output_tokens: checker.run.circuit.outputTokens,
        estimated_usd: checker.run.circuit.estimatedUsd,
        ...(isHeadlessResolvedRoleModel(checkerModelInfo)
          ? headlessUsageFields(checkerModelInfo, checker.run, this.pricing)
          : {}),
      });
      trace.log({
        run_id: `${state.campaign_id}:video:v1:checker:${attempt}:${Date.now()}`,
        role_id: "reviewers/brief-auditor",
        model: checkerModelInfo.label,
        ...headlessTraceFields(checkerModelInfo),
        skill_hashes: checkerSkills.hashes,
        input_hashes: { [artifactRel]: narrativeHash },
        turns: checker.run.turns,
        input_tokens: checker.run.circuit.inputTokens,
        output_tokens: checker.run.circuit.outputTokens,
        estimated_usd: checker.run.circuit.estimatedUsd,
        ...headlessTraceCostFields(checkerModelInfo, checker.run, this.pricing),
        status: checker.status === "completed" ? `checker_${checker.verdict}` : checker.status,
        output_hashes: {},
        warnings: [],
        gate: "V1",
      });
      if (checker.status !== "completed" || !checker.verdict) {
        state.status = "halted";
        state.last_error = `Gate V1 Checker 未完成：${checker.status}`;
        this.saveState(campaignDir, state);
        return;
      }
      if (checker.verdict !== "PASS") {
        feedback = `Checker ${checker.verdict}: ${checker.summary ?? ""}\n${checker.issues
          .map((issue) => `- [${issue.severity}] ${issue.message}`)
          .join("\n")}`;
        if (attempt < 2) continue;
        state.status = "halted";
        state.last_error = "Gate V1 Checker 未通過且已達重試上限";
        this.saveState(campaignDir, state);
        return;
      }
      state.narrative_path = artifactRel;
      state.draft_narrative_path = draftRel;
      if (typeof narrative.storyboard_id === "string") state.storyboard_id = narrative.storyboard_id;
      state.status = "waiting_gate_v1";
      state.last_error = undefined;
      this.saveState(campaignDir, state);
      return;
    }
  }

  private async executeGateV2(state: VideoState, campaignDir: string, db: CatalogDb | null): Promise<void> {
    const tenant = this.workspace.loadTenant(state.tenant_id);
    const brand = this.workspace.loadBrand(state.tenant_id, state.brand_id);
    const rules = this.workspace.loadGateRules(state.tenant_id, state.brand_id);
    const brandNonNegotiables = buildBrandNonNegotiables(brand, rules);
    const schema = loadSchemaFile(this.registryDir, "video_storyboard.schema.json");
    const directorCtx = this.buildRoleContext("video-director", ["video"], state.tenant_id);
    const briefAuditorCtx = this.buildRoleContext("reviewers/brief-auditor", ["image"], state.tenant_id);
    const vlmCtx = this.buildRoleContext("reviewers/vlm-visual-qa", ["image"], state.tenant_id);
    const roleOverlay = directorCtx.overlay;
    const composed = directorCtx.composed;
    const checkerOverlay = briefAuditorCtx.overlay;
    const checkerSkills = briefAuditorCtx.composed;
    const vlmOverlay = vlmCtx.overlay;
    const vlmSkills = vlmCtx.composed;
    const reviewSchema = loadSchemaFile(this.registryDir, "review_verdict.schema.json");
    const qaSchema = loadSchemaFile(this.registryDir, "visual_qa_verdict.schema.json");
    const makerModelInfo = this.resolveRoleModel("video-director", state.tenant_id, {
      brandId: state.brand_id,
      campaignId: state.campaign_id,
      stageId: "VIDEO_GATE_V2",
      executionContext: directorCtx.executionContext,
    });
    const checkerModelInfo = this.resolveRoleModel("reviewers/brief-auditor", state.tenant_id, {
      brandId: state.brand_id,
      campaignId: state.campaign_id,
      stageId: "VIDEO_GATE_V2",
      executionContext: briefAuditorCtx.executionContext,
    });
    const vlmModelInfo = this.resolveRoleModel("reviewers/vlm-visual-qa", state.tenant_id, {
      brandId: state.brand_id,
      campaignId: state.campaign_id,
      stageId: "VIDEO_GATE_V2",
      executionContext: vlmCtx.executionContext,
      requiredCapabilities: ["vision"],
    });
    const breakerConfig: CircuitBreakerConfig = {
      maxTurns: tenant.default_budget?.max_turns ?? 8,
      maxTokens: tenant.default_budget?.max_tokens ?? 150000,
      maxCostUsd: tenant.default_budget?.max_cost_usd ?? 0.5,
    };
    const trace = new TraceLogger(path.join(campaignDir, "trace.jsonl"));
    const sandbox = new SandboxFs(campaignDir);
    const narrative = state.narrative_path
      ? sandbox.readJson<Record<string, any>>(state.narrative_path)
      : {};
    const draftRel = "drafts/video_storyboard.md";
    const artifactRel = "artifacts/video/video_storyboard.json";
    const context = this.loadContextArtifacts(campaignDir);

    const contractState = createContractState();
    const bundle = createContractTools({
      sandbox,
      schema,
      schemaName: "video_storyboard.schema.json",
      pointerFields: ["report_path"],
      allowedDirs: ["drafts"],
      state: contractState,
    });
    const prompt = [
      "[STAGE] VIDEO_GATE_V2",
      "執行角色：video-director",
      `品牌：${brand.display_name ?? brand.name}`,
      `活動：${state.campaign_id}`,
      `故事板 ID：${state.storyboard_id}`,
      "",
      "## 已核准 Gate V1 Narrative",
      JSON.stringify(narrative, null, 2),
      "",
      "## 其他上游上下文",
      JSON.stringify(context, null, 2),
      "",
      "## 輸出",
      `請以 write_draft 寫入 ${draftRel}，再以 submit_contract 提交 video_storyboard.schema.json 契約。`,
    ].join("\n");
    const run = await runIsolatedRole({
      roleId: "video-director",
      model: makerModelInfo.model,
      tools: bundle.tools,
      userPrompt: prompt,
      brandNonNegotiables,
      roleOverlay,
      externalSkillMethodology: composed.combinedContent,
      streamFn: this.streamFn,
      pricing: this.pricing,
      breakerConfig,
      contractState,
      thinkingLevel: makerModelInfo.thinking,
    });
    db?.recordUsage({
      campaign_id: state.campaign_id,
      role_id: "video-director",
      provider: makerModelInfo.model.provider,
      model: makerModelInfo.model.id,
      input_tokens: run.circuit.inputTokens,
      cached_tokens: run.circuit.cachedTokens,
      output_tokens: run.circuit.outputTokens,
      estimated_usd: run.circuit.estimatedUsd,
      ...(isHeadlessResolvedRoleModel(makerModelInfo)
        ? headlessUsageFields(makerModelInfo, run, this.pricing)
        : {}),
    });
    trace.log({
      run_id: `${state.campaign_id}:video:v2:maker:${Date.now()}`,
      role_id: "video-director",
      model: makerModelInfo.label,
      ...headlessTraceFields(makerModelInfo),
      skill_hashes: composed.hashes,
      input_hashes: {},
      turns: run.turns,
      input_tokens: run.circuit.inputTokens,
      output_tokens: run.circuit.outputTokens,
      estimated_usd: run.circuit.estimatedUsd,
      ...headlessTraceCostFields(makerModelInfo, run, this.pricing),
      status: run.status,
      output_hashes: {},
      warnings: [],
      gate: "V2",
    });
    if (run.status !== "completed" || !run.contract) {
      state.status = "halted";
      state.last_error = `Gate V2 Maker 未完成：${run.status}`;
      this.saveState(campaignDir, state);
      return;
    }
    const storyboard = run.contract.data as Record<string, any>;
    sandbox.writeJson(artifactRel, storyboard);
    const storyboardHash = sandbox.sha256(sandbox.readText(artifactRel));

    // Checker 使用自己的 model_binding，不得沿用 maker 模型（SSOT §9.2）。
    const checker = await runCheckerGate({
      sandbox,
      roleId: "reviewers/brief-auditor",
      stageId: "VIDEO_GATE_V2",
      roleOverlay: checkerOverlay,
      skillMethodology: checkerSkills.combinedContent,
      brandNonNegotiables,
      model: checkerModelInfo.model,
      thinkingLevel: checkerModelInfo.thinking,
      schema: reviewSchema,
      upstreamContracts: { narrative, ...(context as Record<string, unknown>) },
      currentContract: storyboard,
      drafts: [{ path: draftRel, content: sandbox.readText(draftRel) }],
      gate1aSummary: "Gate V2：分鏡與關鍵幀規格文字審查",
      streamFn: this.streamFn,
      pricing: this.pricing,
      breakerConfig,
    });
    db?.recordUsage({
      campaign_id: state.campaign_id,
      role_id: "reviewers/brief-auditor",
      provider: checkerModelInfo.model.provider,
      model: checkerModelInfo.model.id,
      input_tokens: checker.run.circuit.inputTokens,
      cached_tokens: checker.run.circuit.cachedTokens,
      output_tokens: checker.run.circuit.outputTokens,
      estimated_usd: checker.run.circuit.estimatedUsd,
      ...(isHeadlessResolvedRoleModel(checkerModelInfo)
        ? headlessUsageFields(checkerModelInfo, checker.run, this.pricing)
        : {}),
    });
    trace.log({
      run_id: `${state.campaign_id}:video:v2:checker:${Date.now()}`,
      role_id: "reviewers/brief-auditor",
      model: checkerModelInfo.label,
      ...headlessTraceFields(checkerModelInfo),
      skill_hashes: checkerSkills.hashes,
      input_hashes: { [artifactRel]: storyboardHash },
      turns: checker.run.turns,
      input_tokens: checker.run.circuit.inputTokens,
      output_tokens: checker.run.circuit.outputTokens,
      estimated_usd: checker.run.circuit.estimatedUsd,
      ...headlessTraceCostFields(checkerModelInfo, checker.run, this.pricing),
      status: checker.status === "completed" ? `checker_${checker.verdict}` : checker.status,
      output_hashes: {},
      warnings: [],
      gate: "V2",
    });
    if (checker.status !== "completed" || checker.verdict !== "PASS") {
      state.status = "halted";
      state.last_error = `Gate V2 Checker 未通過：${checker.status}/${checker.verdict ?? "unknown"}`;
      this.saveState(campaignDir, state);
      return;
    }

    const shots: Array<Record<string, any>> = Array.isArray(storyboard.shots) ? storyboard.shots : [];
    const keyframesDirRel = "artifacts/video/keyframes";
    const keyframesDirAbs = path.join(campaignDir, keyframesDirRel);
    fs.mkdirSync(keyframesDirAbs, { recursive: true });
    const keyframes: VideoKeyframeState[] = [];
    for (const shot of shots) {
      const shotId = String(shot.shot_id ?? "shot");
      const frameKinds: Array<{ kind: "start" | "end"; prompt: string }> = [
        { kind: "start", prompt: String(shot.keyframe_prompt_start ?? shot.prompt_en ?? "") },
      ];
      if (shot.needs_end_keyframe === true) {
        frameKinds.push({
          kind: "end",
          prompt: String(shot.keyframe_prompt_end ?? shot.keyframe_prompt_start ?? shot.prompt_en ?? ""),
        });
      }
      for (const frame of frameKinds) {
        const fileName = `${safeSegment(shotId)}_${frame.kind}.png`;
        const render = await this.imageAdapter.execute({
          prompt: frame.prompt,
          width: this.keyframeWidth,
          height: this.keyframeHeight,
          aspectRatio: "9:16",
          outputDir: keyframesDirAbs,
          outputFileName: fileName,
          assetType: "video_keyframe",
          colorPalette: Array.isArray(shot.color_palette)
            ? shot.color_palette.map(String)
            : undefined,
          metadata: { shot_id: shotId, kind: frame.kind },
        });
        const absPath = render.outputFiles[0]?.path ?? path.join(keyframesDirAbs, fileName);
        const relPath = path.relative(campaignDir, absPath).split(path.sep).join("/");
        const fileHash = sandbox.sha256(fs.readFileSync(absPath));
        trace.log({
          run_id: `${state.campaign_id}:video:image:${shotId}:${frame.kind}:${Date.now()}`,
          role_id: "image-adapter",
          model: this.imageAdapter.name,
          skill_hashes: {},
          input_hashes: { shot: shotId },
          turns: 0,
          input_tokens: 0,
          output_tokens: 0,
          estimated_usd: render.estimatedCostUsd,
          status: "completed",
          output_hashes: { [relPath]: fileHash },
          warnings: [],
          stage: "video_keyframe",
        });
        db?.recordUsage({
          campaign_id: state.campaign_id,
          role_id: "image-adapter",
          provider: "adapter",
          model: this.imageAdapter.name,
          media_units: render.mediaUnits,
          estimated_usd: render.estimatedCostUsd,
        });
        const dataBase64 = fs.readFileSync(absPath).toString("base64");
        const qa = await runCheckerGate({
          sandbox,
          roleId: "reviewers/vlm-visual-qa",
          stageId: `VIDEO_QA:${state.storyboard_id}:${shotId}:${frame.kind}`,
          roleOverlay: vlmOverlay,
          skillMethodology: vlmSkills.combinedContent,
          brandNonNegotiables,
          model: vlmModelInfo.model,
          thinkingLevel: vlmModelInfo.thinking,
          schema: qaSchema,
          schemaName: "visual_qa_verdict.schema.json",
          upstreamContracts: { shot, storyboard_id: state.storyboard_id },
          currentContract: { shot_id: shotId, kind: frame.kind, path: relPath },
          drafts: [],
          gate1aSummary: "影音關鍵幀視覺品檢（以下為實際 PNG 附件）",
          attachments: [{ mimeType: "image/png", dataBase64 }],
          streamFn: this.streamFn,
          pricing: this.pricing,
          breakerConfig,
        });
        db?.recordUsage({
          campaign_id: state.campaign_id,
          role_id: "reviewers/vlm-visual-qa",
          provider: vlmModelInfo.model.provider,
          model: vlmModelInfo.model.id,
          input_tokens: qa.run.circuit.inputTokens,
          cached_tokens: qa.run.circuit.cachedTokens,
          output_tokens: qa.run.circuit.outputTokens,
          estimated_usd: qa.run.circuit.estimatedUsd,
          ...(isHeadlessResolvedRoleModel(vlmModelInfo)
            ? headlessUsageFields(vlmModelInfo, qa.run, this.pricing)
            : {}),
        });
        trace.log({
          run_id: `${state.campaign_id}:video:vlm:${shotId}:${frame.kind}:${Date.now()}`,
          role_id: "reviewers/vlm-visual-qa",
          model: vlmModelInfo.label,
          ...headlessTraceFields(vlmModelInfo),
          skill_hashes: vlmSkills.hashes,
          input_hashes: { [relPath]: fileHash },
          turns: qa.run.turns,
          input_tokens: qa.run.circuit.inputTokens,
          output_tokens: qa.run.circuit.outputTokens,
          estimated_usd: qa.run.circuit.estimatedUsd,
          ...headlessTraceCostFields(vlmModelInfo, qa.run, this.pricing),
          status: qa.status === "completed" ? `checker_${qa.verdict}` : qa.status,
          output_hashes: {},
          warnings: [],
          stage: "video_keyframe_qa",
        });
        if (qa.status !== "completed" || !qa.contract) {
          state.status = "halted";
          state.last_error = `關鍵幀 VLM 品檢未完成：${shotId}/${frame.kind}`;
          this.saveState(campaignDir, state);
          return;
        }
        const qaContract = qa.contract as Record<string, any>;
        keyframes.push({
          shot_id: shotId,
          kind: frame.kind,
          path: relPath,
          vlm_verdict: String(qaContract.verdict ?? "UNKNOWN"),
          vlm_score: Number(qaContract.score ?? 0),
          vlm_tags: Array.isArray(qaContract.vlm_tags) ? qaContract.vlm_tags.map(String) : [],
        });
      }
    }
    state.storyboard_path = artifactRel;
    state.draft_storyboard_path = draftRel;
    state.keyframes = keyframes;
    state.status = "waiting_gate_v2";
    state.last_error = undefined;
    this.saveState(campaignDir, state);
  }

  private executePackaging(state: VideoState, campaignDir: string): void {
    if (!state.narrative_path || !state.storyboard_path) {
      state.status = "halted";
      state.last_error = "缺少 narrative 或 storyboard 產物，無法打包";
      this.saveState(campaignDir, state);
      return;
    }
    const narrative = JSON.parse(
      fs.readFileSync(path.join(campaignDir, state.narrative_path), "utf8"),
    ) as Record<string, any>;
    const storyboard = JSON.parse(
      fs.readFileSync(path.join(campaignDir, state.storyboard_path), "utf8"),
    ) as Record<string, any>;
    const result = packageVideoFlow({
      tenantId: state.tenant_id,
      brandId: state.brand_id,
      campaignId: state.campaign_id,
      campaignDir,
      narrative,
      storyboard,
      keyframes: state.keyframes.map((kf) => ({
        shot_id: kf.shot_id,
        kind: kf.kind,
        sourcePath: path.join(campaignDir, kf.path),
      })),
    });
    state.package_id = result.packageId;
    state.package_dir = path.relative(
      path.join(campaignDir, "..", "..", ".."),
      result.packageDir,
    ).split(path.sep).join("/");
    state.manifest_path = path.relative(campaignDir, result.manifestPath).split(path.sep).join("/");
    state.status = "packaged";
    state.last_error = undefined;
    this.saveState(campaignDir, state);
    const trace = new TraceLogger(path.join(campaignDir, "trace.jsonl"));
    const sandbox = new SandboxFs(campaignDir);
    trace.log({
      run_id: `${state.campaign_id}:video:package:${Date.now()}`,
      role_id: "video-flow-handoff",
      model: "local",
      skill_hashes: {},
      input_hashes: {},
      turns: 0,
      input_tokens: 0,
      output_tokens: 0,
      estimated_usd: 0,
      status: "completed",
      output_hashes: {
        [path.relative(campaignDir, result.manifestPath).split(path.sep).join("/")]: sandbox.sha256(
          fs.readFileSync(result.manifestPath),
        ),
      },
      warnings: [],
    });
  }
}
