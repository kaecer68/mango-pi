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
import { loadPricingTable, type PricingTable } from "../runtime/circuit-breaker";
import {
  runDeterministicGate,
  summarizeGateResult,
  type Fetcher,
  type GateResult,
} from "../gates/deterministic-gate";
import { runCheckerGate } from "../gates/checker-gate";
import { TraceLogger } from "./trace-logger";
import { CatalogDb } from "../db/catalog-db";
import {
  buildBrandNonNegotiables,
  loadRoleOverlay,
  loadRoleProfile,
  loadSchemaFile,
  loadTaskDefinition,
  safeTimestamp,
  type TaskDefinition,
} from "./shared";

export interface TaskStoreSnapshot {
  source_rel: string;
  snapshot_path: string;
  sha256: string;
  kind: string;
}

export interface TaskState {
  schema_version: 1;
  task_id: string;
  task_name: string;
  tenant_id: string;
  brand_id: string;
  product_id?: string;
  params: Record<string, string>;
  created_at: string;
  updated_at: string;
  status: "running" | "completed" | "failed";
  input_snapshots: TaskStoreSnapshot[];
  input_hashes: Record<string, string>;
  output_paths: string[];
  output_hashes: Record<string, string>;
  attempts: number;
  max_auto_revisions: number;
  gate1a?: Record<string, unknown>;
  review?: Record<string, unknown>;
  error?: string;
}

export interface TaskRunnerOptions {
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
  /** Phase 2B（flag MANGO_BOT_ROUTER）：headless bot-aware model resolver；flag off 行為完全不變。 */
  botRouterEnabled?: boolean;
  configPath?: string;
  credentialsPath?: string;
  modelCatalogCachePath?: string;
  providerCenterEnv?: Record<string, string | undefined>;
}

export interface RunTaskOptions {
  tenantId: string;
  brandId: string;
  taskName: string;
  productId?: string;
  params?: Record<string, string>;
  taskId?: string;
}

export interface RunTaskResult {
  taskId: string;
  taskDir: string;
  state: TaskState;
}

function nowIso(): string {
  return new Date().toISOString();
}

function collectFilesFromPointers(data: unknown, pointerFields: string[] | undefined): string[] {
  const fields = pointerFields ?? [];
  const out: string[] = [];
  const walk = (value: unknown, pointerIndex: number, segments: string[]): void => {
    if (pointerIndex >= segments.length) {
      if (typeof value === "string" && value.trim().length > 0) out.push(value);
      return;
    }
    const raw = segments[pointerIndex] ?? "";
    const isArray = raw.endsWith("[]");
    const key = isArray ? raw.slice(0, -2) : raw;
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const child = (value as Record<string, unknown>)[key];
    if (isArray) {
      if (Array.isArray(child)) for (const item of child) walk(item, pointerIndex + 1, segments);
    } else {
      walk(child, pointerIndex + 1, segments);
    }
  };
  for (const field of fields) walk(data, 0, field.split(".").filter(Boolean));
  return [...new Set(out)];
}

function hashPaths(sandbox: SandboxFs, paths: string[]): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const rel of [...new Set(paths)].sort()) {
    if (sandbox.exists(rel)) hashes[rel] = sandbox.sha256(sandbox.readText(rel));
  }
  return hashes;
}

export class TaskRunner {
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
  readonly botRouterConfig: HeadlessBotRouterConfig;

  constructor(options: TaskRunnerOptions = {}) {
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

  /**
   * Phase 2B（flag on）：task role 與 checker 分開走 bot resolver（execute/review）；
   * 沒有 campaign/project context，D10 只剩 bot purpose override → primary。
   */
  private resolveHeadlessTaskRoleModel(params: {
    tenantId: string;
    tenantDir: string;
    roleRef: string;
    purpose: "execute" | "review";
    executionContext: HeadlessExecutionContext;
  }): EngineResolvedRoleModel {
    return resolveHeadlessRoleModel({
      tenantId: params.tenantId,
      roleRef: params.roleRef,
      purpose: params.purpose,
      registryDir: this.registryDir,
      tenantDir: params.tenantDir,
      mktConfig: this.mktConfig,
      projectOverrides: null,
      execution_context: params.executionContext,
      providerOptions: headlessProviderOptions(this.botRouterConfig),
    });
  }

  /** Task 以 task.role 角色身分執行：一律使用該角色的明確 model_binding（SSOT §9.2）。 */
  private resolveTaskModel(task: TaskDefinition, tenantDir?: string): ReturnType<typeof resolveBinding> {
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
    const profile = loadRoleProfile(this.registryDir, task.role, tenantDir);
    return resolveRoleModelBinding(task.role, profile, this.mktConfig);
  }

  async runTask(options: RunTaskOptions): Promise<RunTaskResult> {
    let owned: CatalogDb | null = null;
    let db = this.catalogDb ?? null;
    if (!db && this.recordToCatalog) {
      owned = CatalogDb.open(this.workspace.tenantDir(options.tenantId));
      db = owned;
    }
    try {
      return await this.runTaskInternal(options, db);
    } finally {
      owned?.close();
    }
  }

  private async runTaskInternal(options: RunTaskOptions, db: CatalogDb | null): Promise<RunTaskResult> {
    const tenant = this.workspace.loadTenant(options.tenantId);
    const brand = this.workspace.loadBrand(options.tenantId, options.brandId);
    const rules = this.workspace.loadGateRules(options.tenantId, options.brandId);
    const taskDef = loadTaskDefinition(this.registryDir, options.taskName);
    const taskId =
      options.taskId ?? `${options.taskName}-${safeTimestamp()}-${Math.random().toString(36).slice(2, 6)}`;
    if (!/^[a-zA-Z0-9._-]+$/.test(taskId)) {
      throw new Error(`task_id 不合法：${taskId}`);
    }
    const taskDir = path.join(
      this.workspace.tenantDir(options.tenantId),
      "tasks",
      options.brandId,
      taskId,
    );
    const statePath = path.join(taskDir, "task_state.json");
    if (fs.existsSync(statePath)) {
      throw new Error(`task 已存在：${taskDir}`);
    }
    fs.mkdirSync(path.join(taskDir, "inputs"), { recursive: true });
    fs.mkdirSync(path.join(taskDir, "drafts"), { recursive: true });
    fs.mkdirSync(path.join(taskDir, "artifacts"), { recursive: true });
    const sandbox = new SandboxFs(taskDir, { publicContacts: brand.public_contacts ?? [] });
    const brandDir = this.workspace.brandDir(options.tenantId, options.brandId);
    const params = options.params ?? {};
    const maxRevisions = taskDef.max_auto_revisions ?? this.mktConfig.defaults?.max_auto_revisions ?? 2;

    const state: TaskState = {
      schema_version: 1,
      task_id: taskId,
      task_name: taskDef.id,
      tenant_id: options.tenantId,
      brand_id: options.brandId,
      ...(options.productId ? { product_id: options.productId } : {}),
      params,
      created_at: nowIso(),
      updated_at: nowIso(),
      status: "running",
      input_snapshots: [],
      input_hashes: {},
      output_paths: [],
      output_hashes: {},
      attempts: 0,
      max_auto_revisions: maxRevisions,
    };

    const snapshot = (sourceAbs: string, snapshotRel: string, kind: string, sourceRel: string): void => {
      if (!fs.existsSync(sourceAbs)) throw new Error(`找不到要快照的輸入檔：${sourceAbs}`);
      const content = fs.readFileSync(sourceAbs, "utf8");
      const written = sandbox.writeText(snapshotRel, content);
      state.input_snapshots.push({
        source_rel: sourceRel,
        snapshot_path: snapshotRel,
        sha256: written.sha256,
        kind,
      });
    };
    snapshot(
      path.join(brandDir, "product-marketing.md"),
      "inputs/product-marketing.md",
      "product-marketing",
      "product-marketing.md",
    );
    const catalogPath = path.join(brandDir, "products", "catalog.json");
    if (fs.existsSync(catalogPath)) {
      snapshot(catalogPath, "inputs/products/catalog.json", "product-catalog", "products/catalog.json");
    }
    let productJson: unknown;
    if (options.productId) {
      if (!/^[a-zA-Z0-9_-]+$/.test(options.productId)) {
        throw new Error(`product_id 不合法：${options.productId}`);
      }
      const productPath = path.join(brandDir, "products", `${options.productId}.json`);
      snapshot(
        productPath,
        `inputs/products/${options.productId}.json`,
        "product-positioning",
        `products/${options.productId}.json`,
      );
      productJson = JSON.parse(fs.readFileSync(productPath, "utf8"));
    }
    state.input_hashes = hashPaths(
      sandbox,
      state.input_snapshots.map((entry) => entry.snapshot_path),
    );
    const save = (): void => {
      state.updated_at = nowIso();
      sandbox.writeJson("task_state.json", state);
    };
    save();

    const trace = new TraceLogger(path.join(taskDir, "trace.jsonl"));
    const schema = loadSchemaFile(this.registryDir, taskDef.schema);
    const tenantDir = this.workspace.tenantDir(options.tenantId);
    const headlessMode = this.isHeadlessBotEnabled(tenantDir);
    const roleOverlay = loadRoleOverlay(
      this.registryDir,
      taskDef.role,
      headlessMode ? tenantDir : undefined,
    );
    const roleProfile = loadRoleProfile(
      this.registryDir,
      taskDef.role,
      headlessMode ? tenantDir : undefined,
    );
    const brandNonNegotiables = buildBrandNonNegotiables(brand, rules);
    const skillsToLoad = taskDef.skills?.length ? taskDef.skills : roleProfile.skills ?? [];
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
    const makerModel: EngineResolvedRoleModel = headlessMode
      ? this.resolveHeadlessTaskRoleModel({
          tenantId: options.tenantId,
          tenantDir,
          roleRef: taskDef.role,
          purpose: "execute",
          executionContext: makerExecutionContext,
        })
      : this.resolveTaskModel(taskDef, tenantDir);
    const breakerConfig = {
      maxTurns: tenant.default_budget?.max_turns,
      maxTokens: tenant.default_budget?.max_tokens,
      maxCostUsd: tenant.default_budget?.max_cost_usd,
    };
    const totalAttempts = maxRevisions + 1;
    const feedback: Array<{ source: string; note: string }> = [];
    let lastContract: Record<string, unknown> | undefined;
    let lastOutputPaths: string[] = [];
    let lastOutputHashes: Record<string, string> = {};
    let lastGate1a: GateResult | undefined;

    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      state.attempts += 1;
      const contractState = createContractState();
      const contractBundle = createContractTools({
        sandbox,
        schema,
        schemaName: taskDef.schema,
        pointerFields: taskDef.pointer_fields,
        allowedDirs: ["drafts"],
        state: contractState,
      });
      const userPrompt = [
        `[TASK] ${taskDef.id}`,
        `[ROLE_ID] ${taskDef.role}`,
        `執行角色：${taskDef.role}`,
        `品牌：${brand.display_name ?? brand.name}（${brand.brand_id}）`,
        `產品：${options.productId ?? "未指定"}`,
        "",
        "## 任務說明",
        taskDef.instructions?.trim() || taskDef.description || `請執行任務 ${taskDef.id}`,
        "",
        "## 參數",
        JSON.stringify(params, null, 2),
        "",
        "## 品牌上下文快照",
        "可用 read_input 讀取 `inputs/product-marketing.md`。",
        productJson !== undefined
          ? `產品定位快照：\n${JSON.stringify(productJson, null, 2)}`
          : "（未提供產品定位快照）",
        "",
        "## 修訂要求（若有）",
        feedback.length > 0 ? feedback.map((f, i) => `${i + 1}. [${f.source}] ${f.note}`).join("\n") : "無",
        "",
        "## 輸出方式",
        "1. 長文用 write_draft 寫入 drafts/ 相對路徑。",
        `2. 以 submit_contract 提交符合 ${taskDef.schema} 的 Manifest；指標欄位：${
          (taskDef.pointer_fields ?? []).join(", ") || "（無）"
        }`,
      ].join("\n");

      const warnStart = sandbox.warnings.length;
      const run = await runIsolatedRole({
        roleId: taskDef.role,
        model: makerModel.model,
        tools: contractBundle.tools,
        userPrompt,
        brandNonNegotiables,
        roleOverlay,
        externalSkillMethodology: composed.combinedContent,
        streamFn: this.streamFn,
        pricing: this.pricing,
        breakerConfig,
        contractState,
        thinkingLevel: makerModel.thinking,
        sessionId: `task-${taskId}-${attempt}`,
      });
      db?.recordUsage({
        task_id: taskId,
        role_id: taskDef.role,
        provider: makerModel.model.provider,
        model: makerModel.model.id,
        input_tokens: run.circuit.inputTokens,
        cached_tokens: run.circuit.cachedTokens,
        output_tokens: run.circuit.outputTokens,
        media_units: 0,
        estimated_usd: run.circuit.estimatedUsd,
        ...(isHeadlessResolvedRoleModel(makerModel)
          ? headlessUsageFields(makerModel, run, this.pricing)
          : {}),
      });
      if (run.status !== "completed" || !run.contract) {
        trace.log({
          run_id: `${taskId}:maker:${attempt}:${Date.now()}`,
          role_id: taskDef.role,
          model: makerModel.label,
          ...headlessTraceFields(makerModel),
          skill_hashes: composed.hashes,
          input_hashes: state.input_hashes,
          turns: run.turns,
          input_tokens: run.circuit.inputTokens,
          output_tokens: run.circuit.outputTokens,
          estimated_usd: run.circuit.estimatedUsd,
          ...headlessTraceCostFields(makerModel, run, this.pricing),
          status: run.status,
          output_hashes: {},
          warnings: sandbox.warnings.slice(warnStart),
        });
        state.status = "failed";
        state.error = `Maker 執行未完成：${run.status}${run.error ? `（${run.error}）` : ""}`;
        save();
        return { taskId, taskDir, state };
      }
      lastContract = run.contract.data as Record<string, unknown>;
      const artifactRel = `artifacts/${taskDef.artifact}`;
      sandbox.writeJson(artifactRel, lastContract);
      lastOutputPaths = [
        ...new Set([artifactRel, ...collectFilesFromPointers(lastContract, taskDef.pointer_fields)]),
      ];
      lastOutputHashes = hashPaths(sandbox, lastOutputPaths);
      trace.log({
        run_id: `${taskId}:maker:${attempt}:${Date.now()}`,
        role_id: taskDef.role,
        model: makerModel.label,
        ...headlessTraceFields(makerModel),
        skill_hashes: composed.hashes,
        input_hashes: state.input_hashes,
        turns: run.turns,
        input_tokens: run.circuit.inputTokens,
        output_tokens: run.circuit.outputTokens,
        estimated_usd: run.circuit.estimatedUsd,
        ...headlessTraceCostFields(makerModel, run, this.pricing),
        status: run.status,
        output_hashes: lastOutputHashes,
        warnings: sandbox.warnings.slice(warnStart),
      });

      if (taskDef.deterministic_gate) {
        const documents: Array<{ path: string; content: string; channel?: string }> = [];
        const copyItems = Array.isArray(lastContract.copy_items) ? lastContract.copy_items : [];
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
          for (const pointer of collectFilesFromPointers(lastContract, taskDef.pointer_fields)) {
            documents.push({ path: pointer, content: sandbox.readText(pointer) });
          }
        }
        lastGate1a = await runDeterministicGate({ rules, brand, documents, fetcher: this.fetcher });
        state.gate1a = {
          verdict: lastGate1a.verdict,
          blockingCount: lastGate1a.blockingCount,
          warnCount: lastGate1a.warnCount,
        };
        trace.log({
          run_id: `${taskId}:gate1a:${attempt}:${Date.now()}`,
          role_id: "deterministic-gate",
          model: "deterministic",
          skill_hashes: {},
          input_hashes: lastOutputHashes,
          turns: 0,
          input_tokens: 0,
          output_tokens: 0,
          estimated_usd: 0,
          status: `gate1a_${lastGate1a.verdict}`,
          output_hashes: {},
          warnings: lastGate1a.checks.filter((c) => c.severity === "BLOCK" || c.severity === "WARN"),
        });
        if (lastGate1a.verdict === "BLOCK") {
          const note = summarizeGateResult(lastGate1a);
          feedback.push({ source: "gate1a", note });
          if (attempt < totalAttempts) continue;
          state.status = "failed";
          state.error = "Gate 1A 阻擋且已達自動修訂上限";
          save();
          return { taskId, taskDir, state };
        }
      }

      if (taskDef.checker_role) {
        const headlessChecker = headlessMode;
        const checkerProfile = headlessChecker
          ? loadRoleProfile(this.registryDir, taskDef.checker_role, tenantDir)
          : loadRoleProfile(this.registryDir, taskDef.checker_role);
        const checkerSkills = taskDef.checker_skills?.length
          ? taskDef.checker_skills
          : checkerProfile.skills ?? [];
        const checkerComposed = composeSkills({
          tenantDir,
          registryDir: this.registryDir,
          homeSkillsDir: this.homeSkillsDir,
          names: checkerSkills,
        });
        const checkerOverlay = loadRoleOverlay(
          this.registryDir,
          taskDef.checker_role,
          headlessChecker ? tenantDir : undefined,
        );
        const checkerExecutionContext = buildHeadlessExecutionContext({
          roleOverlayText: checkerOverlay,
          roleProfile: checkerProfile as unknown as Record<string, unknown>,
          composedSkills: checkerComposed.skills,
          homeSkillsDir: this.homeSkillsDir,
        });
        // Phase 2B（flag on）：checker 以 review purpose 單獨解析（不得沿用 maker 模型）；
        // flag off：保留既有行為（Phase 2B 前 checker 沿用 maker model），確保可回滾。
        const checkerModel: EngineResolvedRoleModel = headlessChecker
          ? this.resolveHeadlessTaskRoleModel({
              tenantId: options.tenantId,
              tenantDir,
              roleRef: taskDef.checker_role,
              purpose: "review",
              executionContext: checkerExecutionContext,
            })
          : makerModel;
        const reviewSchema = loadSchemaFile(this.registryDir, "review_verdict.schema.json");
        const drafts = collectFilesFromPointers(lastContract, taskDef.pointer_fields).map((p) => ({
          path: p,
          content: sandbox.readText(p),
        }));
        const checkerWarnStart = sandbox.warnings.length;
        const checkerResult = await runCheckerGate({
          sandbox,
          roleId: taskDef.checker_role,
          stageId: taskDef.id,
          roleOverlay: checkerOverlay,
          skillMethodology: checkerComposed.combinedContent,
          brandNonNegotiables,
          model: checkerModel.model,
          ...(isHeadlessResolvedRoleModel(checkerModel)
            ? { thinkingLevel: checkerModel.thinking }
            : {}),
          schema: reviewSchema,
          upstreamContracts: { input_hashes: state.input_hashes },
          currentContract: lastContract,
          drafts,
          gate1aSummary: lastGate1a ? summarizeGateResult(lastGate1a) : undefined,
          streamFn: this.streamFn,
          pricing: this.pricing,
          breakerConfig,
        });
        db?.recordUsage({
          task_id: taskId,
          role_id: taskDef.checker_role,
          provider: checkerModel.model.provider,
          model: checkerModel.model.id,
          input_tokens: checkerResult.run.circuit.inputTokens,
          cached_tokens: checkerResult.run.circuit.cachedTokens,
          output_tokens: checkerResult.run.circuit.outputTokens,
          media_units: 0,
          estimated_usd: checkerResult.run.circuit.estimatedUsd,
          ...(isHeadlessResolvedRoleModel(checkerModel)
            ? headlessUsageFields(checkerModel, checkerResult.run, this.pricing)
            : {}),
        });
        const reviewPath = `artifacts/reviews/${taskId}_attempt${attempt}.json`;
        sandbox.writeJson(
          reviewPath,
          checkerResult.contract ?? {
            status: checkerResult.status,
            verdict: checkerResult.verdict ?? null,
            summary: checkerResult.summary ?? checkerResult.run.error ?? "",
            issues: checkerResult.issues ?? [],
          },
        );
        const reviewHash = hashPaths(sandbox, [reviewPath]);
        trace.log({
          run_id: `${taskId}:checker:${attempt}:${Date.now()}`,
          role_id: taskDef.checker_role,
          model: checkerModel.label,
          ...headlessTraceFields(checkerModel),
          skill_hashes: checkerComposed.hashes,
          input_hashes: lastOutputHashes,
          turns: checkerResult.run.turns,
          input_tokens: checkerResult.run.circuit.inputTokens,
          output_tokens: checkerResult.run.circuit.outputTokens,
          estimated_usd: checkerResult.run.circuit.estimatedUsd,
          ...headlessTraceCostFields(checkerModel, checkerResult.run, this.pricing),
          status:
            checkerResult.status === "completed"
              ? `checker_${checkerResult.verdict}`
              : checkerResult.status,
          output_hashes: reviewHash,
          warnings: sandbox.warnings.slice(checkerWarnStart),
        });
        if (checkerResult.status !== "completed" || !checkerResult.verdict) {
          state.status = "failed";
          state.error = `Checker 執行未完成：${checkerResult.status}`;
          save();
          return { taskId, taskDir, state };
        }
        state.review = {
          verdict: checkerResult.verdict,
          summary: checkerResult.summary ?? "",
          issues: checkerResult.issues,
          artifact_path: reviewPath,
        };
        if (checkerResult.verdict !== "PASS") {
          const issueLines = checkerResult.issues
            .map((issue) => `- [${issue.severity}] ${issue.message}${issue.suggestion ? `（建議：${issue.suggestion}）` : ""}`)
            .join("\n");
          feedback.push({
            source: "checker",
            note: `Checker ${checkerResult.verdict}: ${checkerResult.summary ?? ""}\n${issueLines}`,
          });
          if (attempt < totalAttempts) continue;
          state.status = "failed";
          state.error = "Checker 未通過且已達自動修訂上限";
          save();
          return { taskId, taskDir, state };
        }
      }

      state.status = "completed";
      state.output_paths = lastOutputPaths;
      state.output_hashes = lastOutputHashes;
      save();
      return { taskId, taskDir, state };
    }

    state.status = "failed";
    state.error = "未知的任務執行失敗";
    save();
    return { taskId, taskDir, state };
  }
}
