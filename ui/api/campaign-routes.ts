import fs from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import type { ApiDeps } from "./deps";
import {
  apiError,
  assertSafeSlug,
  isPlainObject,
  pickString,
  readJsonBody,
  requireParam,
  requireString,
  sanitizeErrorMessage,
  writeJsonAtomic,
} from "./utils";
import { SandboxFs } from "../../core/runtime/sandbox-fs";
import { probeSite } from "../../core/adapters/site-probe";
import {
  loadEffectivePipeline,
  loadEffectiveRoleProfile,
} from "../../core/engine/override-resolver";
import {
  loadHarnessPreset,
  resolveEffectiveHarness,
  validateHarnessConfig,
} from "../../core/runtime/harness-assembler";
import { normalizeModelBinding } from "../../shared/model-binding";
import type { CampaignState, StageState } from "../../core/engine/state-machine";
import type {
  CampaignConfigBundle,
  CampaignConfigExportResponse,
  CampaignConfigResponse,
  CampaignConfigUpdateResponse,
  CampaignDetail,
  CampaignProjectConfig,
  CampaignProjectOverrides,
  CampaignSummary,
  DraftFileDto,
  GateCheckItem,
  GateSummaryDto,
  LaunchPreviewStage,
  ModelBinding,
  ReviewVerdictDto,
  StageDetail,
  StageStatus,
  TraceSummaryItem,
} from "../../shared/types";

const FULL_STAGE_ORDER = [
  "S0_CATALOG",
  "S1A_PM_MACRO",
  "S1B_PM_PRODUCT",
  "S2_STRATEGY",
  "S3_COPY",
  "S4_CREATIVE",
  "S5_PRODUCTION",
  "S6_VAULT",
];

function campaignDirOf(deps: ApiDeps, tenant: string, brandId: string, campId: string): string {
  return path.join(deps.tenantsRoot, tenant, "campaigns", brandId, campId);
}

function statePathOf(deps: ApiDeps, tenant: string, brandId: string, campId: string): string {
  return path.join(campaignDirOf(deps, tenant, brandId, campId), "campaign_state.json");
}

function readState(deps: ApiDeps, tenant: string, brandId: string, campId: string): CampaignState {
  const file = statePathOf(deps, tenant, brandId, campId);
  if (!fs.existsSync(file)) {
    throw apiError(404, `找不到 campaign：${tenant}/${brandId}/${campId}`, "NOT_FOUND");
  }
  return JSON.parse(fs.readFileSync(file, "utf8")) as CampaignState;
}

function writeState(deps: ApiDeps, tenant: string, brandId: string, campId: string, state: CampaignState): void {
  const file = statePathOf(deps, tenant, brandId, campId);
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

function computeCampaignStatus(state: CampaignState): string {
  const statuses = Object.values(state.stages).map((st) => st.status);
  if (statuses.includes("halted")) return "halted";
  if (statuses.includes("waiting_gate")) return "waiting_gate";
  if (statuses.includes("interrupted")) return "interrupted";
  if (statuses.includes("revised")) return "revised";
  if (statuses.includes("stale")) return "stale";
  if (statuses.length > 0 && statuses.every((s) => s === "approved" || s === "skipped")) {
    return "completed";
  }
  return "in_progress";
}

function summarizeStage(st: StageState, stageId: string, def?: { role?: string; schema?: string; artifact?: string; requires_contracts?: string[]; provides?: string }): StageDetail {
  return {
    stage_id: stageId,
    status: st.status as StageStatus,
    role: def?.role ?? st.role,
    schema: def?.schema ?? st.schema,
    artifact_name: def?.artifact ?? st.artifact,
    artifact_path: `artifacts/${st.artifact}`,
    requires_contracts: def?.requires_contracts ?? st.requires_contracts,
    provides: def?.provides ?? st.provides,
    attempts: st.attempts,
    revision_count: st.revision_count,
    input_hashes: st.input_hashes,
    output_hashes: st.output_hashes,
    output_paths: st.output_paths,
    gate1a: st.last_gate1a ?? null,
    gate_history: st.gate_history ?? [],
    revision_notes: st.revision_notes ?? [],
    started_at: st.started_at,
    completed_at: st.completed_at,
    approved_at: st.approved_at,
    last_error: st.last_error,
    forced_keep: st.forced_keep,
    forced_keep_reason: st.forced_keep_reason,
  };
}

function buildCampaignSummary(deps: ApiDeps, state: CampaignState): CampaignSummary {
  const entries = Object.entries(state.stages);
  const waiting = entries.filter(([, st]) => st.status === "waiting_gate").map(([id]) => id);
  const current = entries.find(([, st]) => st.status !== "approved" && st.status !== "skipped");
  return {
    campaign_id: state.campaign_id,
    tenant_id: state.tenant_id,
    brand_id: state.brand_id,
    mode: state.mode,
    pipeline_id: state.pipeline_id,
    status: computeCampaignStatus(state),
    current_stage: current ? current[0] : null,
    created_at: state.created_at,
    updated_at: state.updated_at,
    url: state.url ?? null,
    product_id: state.product_id ?? null,
    ...(typeof (state as unknown as Record<string, unknown>).name === "string"
      ? { name: String((state as unknown as Record<string, unknown>).name) }
      : {}),
    ...(typeof (state as unknown as Record<string, unknown>).note === "string"
      ? { note: String((state as unknown as Record<string, unknown>).note) }
      : {}),
    waiting_stages: waiting,
    stages: Object.fromEntries(
      entries.map(([id, st]) => [
        id,
        {
          status: st.status as StageStatus,
          role: st.role,
          schema: st.schema,
          artifact: st.artifact,
          attempts: st.attempts,
          revision_count: st.revision_count,
          last_error: st.last_error,
        },
      ]),
    ),
  };
}

function readTrace(campaignDir: string): TraceSummaryItem[] {
  const tracePath = path.join(campaignDir, "trace.jsonl");
  if (!fs.existsSync(tracePath)) return [];
  const out: TraceSummaryItem[] = [];
  for (const line of fs.readFileSync(tracePath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as TraceSummaryItem);
    } catch {
      // skip corrupt line
    }
  }
  return out.slice(-150);
}

function buildStageDetail(
  deps: ApiDeps,
  tenant: string,
  brandId: string,
  campId: string,
  stageId: string,
  state: CampaignState,
): StageDetail {
  const st = state.stages[stageId];
  if (!st) throw apiError(404, `找不到階段：${stageId}`, "NOT_FOUND");
  const campaignDir = campaignDirOf(deps, tenant, brandId, campId);
  const brand = deps.workspace.loadBrand(tenant, brandId);
  const sandbox = new SandboxFs(campaignDir, { publicContacts: brand.public_contacts ?? [] });
  const tenantDir = deps.workspace.tenantDir(tenant);
  let stageDef: { role?: string; schema?: string; artifact?: string; requires_contracts?: string[]; provides?: string } | undefined;
  try {
    const pipeline = loadEffectivePipeline(deps.registryDir, state.pipeline_id, tenantDir);
    stageDef = pipeline.stages.find((stage) => stage.id === stageId);
  } catch {
    stageDef = undefined;
  }

  const artifactRel = `artifacts/${st.artifact}`;
  let artifact: unknown = undefined;
  if (sandbox.exists(artifactRel)) {
    try {
      artifact = sandbox.readJson<unknown>(artifactRel);
    } catch {
      artifact = undefined;
    }
  }
  const inputList: Array<Record<string, unknown>> = Object.entries(st.input_hashes ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rel, hash]) => ({
      path: rel,
      sha256: hash,
      exists: sandbox.exists(rel),
    }));
  const draftPaths = new Set<string>(
    (st.output_paths ?? []).filter((rel) => rel.startsWith("drafts/")),
  );
  const collectDraftStrings = (value: unknown): void => {
    if (typeof value === "string") {
      if (value.startsWith("drafts/") && value.endsWith(".md")) draftPaths.add(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) collectDraftStrings(item);
      return;
    }
    if (isPlainObject(value)) {
      for (const item of Object.values(value)) collectDraftStrings(item);
    }
  };
  collectDraftStrings(artifact);
  const drafts: DraftFileDto[] = [];
  for (const rel of [...draftPaths].sort()) {
    if (!sandbox.exists(rel)) continue;
    try {
      const content = sandbox.readText(rel);
      drafts.push({
        path: rel,
        content,
        sha256: sandbox.sha256(content),
        size: Buffer.byteLength(content, "utf8"),
      });
    } catch {
      // skip unreadable draft
    }
  }
  const reviews: ReviewVerdictDto[] = [];
  const reviewsDir = path.join(campaignDir, "artifacts", "reviews");
  if (fs.existsSync(reviewsDir)) {
    const candidates = fs
      .readdirSync(reviewsDir)
      .filter((file) => file.startsWith(`${stageId}_`) && file.endsWith(".json"))
      .sort();
    for (const file of candidates) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(reviewsDir, file), "utf8")) as Record<string, unknown>;
        const attemptMatch = file.match(/_attempt(\d+)\.json$/);
        reviews.push({
          ...(raw as unknown as ReviewVerdictDto),
          verdict: (raw.verdict as ReviewVerdictDto["verdict"]) ?? "REVISE",
          summary: typeof raw.summary === "string" ? raw.summary : "",
          issues: Array.isArray(raw.issues) ? (raw.issues as ReviewVerdictDto["issues"]) : [],
          artifact_path: `artifacts/reviews/${file}`,
          stage_id: stageId,
          attempt: attemptMatch ? Number(attemptMatch[1]) : undefined,
        });
      } catch {
        // skip corrupt review
      }
    }
  }
  if (reviews.length === 0 && st.last_review) {
    const raw = st.last_review;
    reviews.push({
      ...(raw as unknown as ReviewVerdictDto),
      verdict: (raw.verdict as ReviewVerdictDto["verdict"]) ?? "REVISE",
      summary: typeof raw.summary === "string" ? raw.summary : "",
      issues: Array.isArray(raw.issues) ? (raw.issues as ReviewVerdictDto["issues"]) : [],
      artifact_path: typeof raw.artifact_path === "string" ? raw.artifact_path : undefined,
      stage_id: stageId,
    });
  }
  return {
    ...summarizeStage(st, stageId, stageDef),
    artifact,
    inputs: inputList,
    drafts,
    gate1a: (st.last_gate1a as GateSummaryDto | undefined) ?? null,
    reviews,
    gate_history: st.gate_history ?? [],
    revision_notes: st.revision_notes ?? [],
    trace: readTrace(campaignDir),
  };
}

function resolveLaunchParams(body: Record<string, unknown>): {
  tenantId: string;
  brandId: string;
  mode: "pro" | "lite";
  pipelineId?: string;
  url?: string;
  from?: string;
  productId?: string;
  campaignId?: string;
  name?: string;
  note?: string;
} {
  const tenantId = pickString(body.tenantId, body.tenant_id, body.tenant);
  const brandId = pickString(body.brandId, body.brand_id, body.brand);
  if (!tenantId) throw apiError(400, "缺少 tenantId", "INVALID_BODY");
  if (!brandId) throw apiError(400, "缺少 brandId", "INVALID_BODY");
  const modeRaw = pickString(body.mode) ?? "pro";
  if (modeRaw !== "pro" && modeRaw !== "lite") {
    throw apiError(400, "mode 只能是 pro 或 lite", "INVALID_BODY");
  }
  const pipelineId = pickString(body.pipelineId, body.pipeline_id, body.workflowId, body.workflow_id);
  const from = pickString(body.from, body.fromStage, body.from_stage);
  const productId = pickString(body.productId, body.product_id, body.product);
  const campaignId = pickString(body.campaignId, body.campaign_id);
  if (from && !FULL_STAGE_ORDER.includes(from)) {
    // pipeline 可能自訂 stage id，交給後面檢核
  }
  return {
    tenantId,
    brandId,
    mode: modeRaw,
    ...(pipelineId ? { pipelineId } : {}),
    url: pickString(body.url),
    from,
    productId,
    campaignId,
    name: pickString(body.name),
    note: pickString(body.note),
  };
}

function loadBrandProductIds(deps: ApiDeps, tenant: string, brandId: string): string[] {
  const productsDir = path.join(deps.workspace.brandDir(tenant, brandId), "products");
  if (!fs.existsSync(productsDir)) return [];
  const ids: string[] = [];
  for (const file of fs.readdirSync(productsDir)) {
    if (!file.endsWith(".json")) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(productsDir, file), "utf8")) as unknown;
      if (Array.isArray(raw)) {
        for (const item of raw) {
          if (isPlainObject(item) && typeof item.product_id === "string") ids.push(item.product_id);
        }
      } else if (isPlainObject(raw)) {
        if (typeof raw.product_id === "string") ids.push(raw.product_id);
        if (Array.isArray(raw.products)) {
          for (const item of raw.products) {
            if (isPlainObject(item) && typeof item.product_id === "string") ids.push(item.product_id);
          }
        }
      }
    } catch {
      // skip invalid product file
    }
  }
  return [...new Set(ids)];
}

function createRunFn(
  deps: ApiDeps,
  tenantId: string,
  brandId: string,
  campaignId: string,
  action: string,
): (ctx: {
  runId: string;
  emit: (ev: { type: string; [key: string]: unknown }) => unknown;
  abortSignal: AbortSignal;
}) => Promise<void> {
  return async ({ emit, abortSignal }) => {
    const roleEventSink = (ev: { type: string; [key: string]: unknown }) =>
      emit({ ...ev });
    const engine = await deps.runManager.createEngineForRun({
      tenantId,
      brandId,
      campaignId,
      action,
      onEvent: roleEventSink as any,
      abortSignal,
    });
    await engine.resumeCampaign(tenantId, brandId, campaignId, {
      onEvent: roleEventSink as any,
      abortSignal,
    });
  };
}

async function updateSelectedProduct(
  deps: ApiDeps,
  tenant: string,
  brandId: string,
  campId: string,
  productId: string,
): Promise<CampaignState> {
  const productIds = loadBrandProductIds(deps, tenant, brandId);
  if (productIds.length > 0 && !productIds.includes(productId)) {
    throw apiError(422, `找不到產品：${productId}`, "INVALID_PRODUCT");
  }
  const state = readState(deps, tenant, brandId, campId);
  const campaignDir = campaignDirOf(deps, tenant, brandId, campId);
  const brand = deps.workspace.loadBrand(tenant, brandId);
  const sandbox = new SandboxFs(campaignDir, { publicContacts: brand.public_contacts ?? [] });
  const artifactRel = "artifacts/01_product_catalog.json";
  if (sandbox.exists(artifactRel)) {
    try {
      const artifact = sandbox.readJson<Record<string, unknown>>(artifactRel);
      artifact.selected_product_id = productId;
      const written = sandbox.writeJson(artifactRel, artifact);
      const st = state.stages["S0_CATALOG"];
      if (st) {
        if (!st.output_paths.includes(artifactRel)) st.output_paths.push(artifactRel);
        st.output_hashes[artifactRel] = written.sha256;
        st.gate_history.push({
          at: new Date().toISOString(),
          action: "select_product",
          source: "human",
          actor: "human",
          detail: { selected_product_id: productId },
        });
      }
    } catch {
      // artifact 壞掉時仍更新 state.product_id
    }
  }
  state.product_id = productId;
  state.selected_product_id = productId;
  if (state.project_config) state.project_config.product_id = productId;
  state.updated_at = new Date().toISOString();
  writeState(deps, tenant, brandId, campId, state);
  return state;
}

async function prepareLaunchSiteProbe(
  deps: ApiDeps,
  params: { tenantId: string; brandId: string; url?: string },
): Promise<Record<string, unknown> | undefined> {
  let tenantId: string;
  let brandId: string;
  try {
    tenantId = assertSafeSlug(params.tenantId, "tenantId");
    brandId = assertSafeSlug(params.brandId, "brandId");
  } catch {
    return undefined;
  }
  const brandDir = path.join(deps.tenantsRoot, tenantId, "brands", brandId);
  if (!fs.existsSync(brandDir) || !fs.statSync(brandDir).isDirectory()) return undefined;
  const cachePath = path.join(brandDir, "site_probe.json");
  if (fs.existsSync(cachePath)) return undefined;
  let targetUrl = params.url;
  if (!targetUrl) {
    try {
      const brand = deps.workspace.loadBrand(tenantId, brandId);
      targetUrl = typeof brand.base_url === "string" ? brand.base_url : undefined;
    } catch {
      return undefined;
    }
  }
  if (!targetUrl) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  } catch {
    return undefined;
  }
  if (!(Boolean(deps.siteProbeFetcher) || !process.env.VITEST)) return undefined;
  try {
    const result = await probeSite(parsed.toString(), {
      ...(deps.siteProbeFetcher ? { fetcher: deps.siteProbeFetcher } : {}),
      timeoutMs: 6000,
    });
    if (result.ok !== true) {
      return {
        available: false,
        url: parsed.toString(),
        reason: sanitizeErrorMessage(result.error ?? "站點探針取得失敗"),
      };
    }
    const payload = {
      ...result,
      probed_at: new Date().toISOString(),
      available: true,
    };
    writeJsonAtomic(cachePath, payload);
    return payload;
  } catch (error) {
    return {
      available: false,
      url: parsed.toString(),
      reason: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
    };
  }
}

function projectConfigOf(state: CampaignState): CampaignProjectConfig {
  const raw = state.project_config;
  const overrides =
    raw && raw.version === 2 && raw.overrides && Object.keys(raw.overrides).length > 0
      ? raw.overrides
      : undefined;
  return {
    version: 2,
    workflow_id: raw?.workflow_id || state.pipeline_id,
    workflow_mode: raw?.workflow_mode ?? state.mode,
    ...(raw?.url || state.url ? { url: raw?.url ?? state.url } : {}),
    ...(raw?.product_id || state.product_id
      ? { product_id: raw?.product_id ?? state.product_id }
      : {}),
    ...(raw?.note || state.note ? { note: raw?.note ?? state.note } : {}),
    ...(overrides ? { overrides } : {}),
    ...(raw?.imported_from ? { imported_from: raw.imported_from } : {}),
    ...(raw?.updated_at ? { updated_at: raw.updated_at } : {}),
  };
}

function stringsOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
  return items;
}

function normalizeBindingMap(value: unknown): Record<string, ModelBinding> | undefined {
  if (!isPlainObject(value)) return undefined;
  const out: Record<string, ModelBinding> = {};
  for (const [key, raw] of Object.entries(value)) {
    const binding = normalizeModelBinding(raw);
    if (binding) out[key] = binding;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeStringArrayMap(value: unknown): Record<string, string[]> | undefined {
  if (!isPlainObject(value)) return undefined;
  const out: Record<string, string[]> = {};
  for (const [key, raw] of Object.entries(value)) {
    const arr = stringsOf(raw);
    if (arr) out[key] = arr;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function resolveProjectHarness(
  deps: ApiDeps,
  state: CampaignState,
  tenantDir: string,
  brandDir: string,
): Pick<CampaignConfigBundle["harness"], "preset_id" | "preset_name" | "capabilities" | "params"> {
  const override = state.project_config?.overrides?.harness;
  if (!override) {
    const live = resolveEffectiveHarness(deps.registryDir, tenantDir, brandDir);
    return {
      preset_id: live.preset_id,
      preset_name: live.preset_name,
      capabilities: { ...live.capabilities },
      params: { ...live.params },
    };
  }
  const engineDefault = resolveEffectiveHarness(deps.registryDir);
  return {
    preset_id: override.preset_id,
    preset_name: override.preset_name || engineDefault.preset_name,
    capabilities: { ...engineDefault.capabilities, ...override.capabilities },
    params: { ...engineDefault.params, ...override.params },
  };
}

function resolveProjectEffectiveConfig(
  deps: ApiDeps,
  tenant: string,
  brandId: string,
  state: CampaignState,
  pipelineId?: string,
) {
  const tenantDir = deps.workspace.tenantDir(tenant);
  const brandDir = deps.workspace.brandDir(tenant, brandId);
  const pipeline = loadEffectivePipeline(deps.registryDir, pipelineId ?? state.pipeline_id, tenantDir);
  const config = projectConfigOf(state);
  const overrides = config.overrides;
  const harness = resolveProjectHarness(deps, state, tenantDir, brandDir);
  const roleRefs = new Set<string>();
  for (const stage of pipeline.stages) {
    if (stage.role) roleRefs.add(stage.role);
    if (stage.checker_role) roleRefs.add(stage.checker_role);
  }
  for (const key of Object.keys(overrides?.role_bindings ?? {})) roleRefs.add(key);
  for (const key of Object.keys(overrides?.role_skills ?? {})) roleRefs.add(key);
  const roles: CampaignConfigResponse["effective"]["roles"] = {};
  const rolesWithBinding: CampaignConfigBundle["roles"] = {};
  for (const roleRef of roleRefs) {
    let baseBinding: ModelBinding | undefined;
    let baseSkills: string[] = [];
    try {
      const profile = loadEffectiveRoleProfile(deps.registryDir, roleRef, tenantDir).profile as Record<string, unknown>;
      const normalized = normalizeModelBinding(profile.model_binding);
      if (normalized) baseBinding = normalized;
      baseSkills = stringsOf(profile.skills) ?? [];
    } catch {
      // 角色可能已不存在；仍保留覆寫值。
    }
    const binding = overrides?.role_bindings?.[roleRef] ?? baseBinding ?? null;
    const skills = overrides?.role_skills?.[roleRef] ?? baseSkills;
    roles[roleRef] = { model_binding: binding, skills };
    if (binding) rolesWithBinding[roleRef] = { model_binding: binding, skills };
  }
  const stageSkills: Record<string, string[]> = {};
  const stageCheckerSkills: Record<string, string[]> = {};
  for (const stage of pipeline.stages) {
    const stageOverride = overrides?.stage_skills;
    if (stageOverride && Object.prototype.hasOwnProperty.call(stageOverride, stage.id)) {
      stageSkills[stage.id] = [...(stageOverride[stage.id] ?? [])];
    } else if (Array.isArray(stage.skills)) {
      stageSkills[stage.id] = [...stage.skills];
    }
    const checkerOverride = overrides?.stage_checker_skills;
    if (checkerOverride && Object.prototype.hasOwnProperty.call(checkerOverride, stage.id)) {
      stageCheckerSkills[stage.id] = [...(checkerOverride[stage.id] ?? [])];
    } else if (Array.isArray(stage.checker_skills)) {
      stageCheckerSkills[stage.id] = [...stage.checker_skills];
    }
  }
  for (const [stageId, arr] of Object.entries(overrides?.stage_skills ?? {})) {
    if (!(stageId in stageSkills)) stageSkills[stageId] = [...arr];
  }
  for (const [stageId, arr] of Object.entries(overrides?.stage_checker_skills ?? {})) {
    if (!(stageId in stageCheckerSkills)) stageCheckerSkills[stageId] = [...arr];
  }
  return {
    config,
    pipeline,
    effective: {
      workflow_id: pipeline.id,
      workflow_mode: pipeline.mode === "lite" ? "lite" as const : "pro" as const,
      url: config.url ?? null,
      product_id: config.product_id ?? null,
      harness,
      roles,
      stage_skills: stageSkills,
      stage_checker_skills: stageCheckerSkills,
      stage_models: { ...(overrides?.stage_models ?? {}) },
      checker_stage_models: { ...(overrides?.checker_stage_models ?? {}) },
      stages: pipeline.stages.map((stage) => ({
        id: stage.id,
        ...(stage.name ? { name: stage.name } : {}),
        ...(stage.role ? { role: stage.role } : {}),
        ...(stage.checker_role !== undefined ? { checker_role: stage.checker_role } : {}),
      })),
    },
    bundleRoles: rolesWithBinding,
  };
}

function buildConfigBundle(
  deps: ApiDeps,
  tenant: string,
  brandId: string,
  state: CampaignState,
): CampaignConfigBundle {
  const resolved = resolveProjectEffectiveConfig(deps, tenant, brandId, state);
  const cfg = resolved.config;
  return {
    format: "mango-pi-project-config",
    version: 1,
    exported_at: new Date().toISOString(),
    source: {
      tenant_id: tenant,
      brand_id: brandId,
      campaign_id: state.campaign_id,
      ...(state.name ? { name: state.name } : {}),
    },
    workflow: { id: resolved.pipeline.id, mode: resolved.pipeline.mode === "lite" ? "lite" : "pro" },
    project: {
      ...(cfg.url ? { url: cfg.url } : {}),
      ...(cfg.product_id ? { product_id: cfg.product_id } : {}),
      ...(cfg.note ? { note: cfg.note } : {}),
    },
    harness: resolved.effective.harness,
    roles: resolved.bundleRoles,
    stage_skills: resolved.effective.stage_skills,
    stage_checker_skills: resolved.effective.stage_checker_skills,
    stage_models: resolved.effective.stage_models,
    checker_stage_models: resolved.effective.checker_stage_models,
  };
}

function parseConfigBundle(deps: ApiDeps, raw: unknown): CampaignConfigBundle {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw) as unknown;
    } catch {
      throw apiError(400, "分享配置不是有效 JSON", "INVALID_CONFIG_BUNDLE");
    }
  }
  if (!isPlainObject(obj) || obj.format !== "mango-pi-project-config" || obj.version !== 1) {
    throw apiError(400, "分享配置格式不符（需為 mango-pi-project-config v1）", "INVALID_CONFIG_BUNDLE");
  }
  const workflow = isPlainObject(obj.workflow) ? obj.workflow : {};
  const workflowId = pickString(workflow.id);
  if (!workflowId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(workflowId)) {
    throw apiError(400, "分享配置缺少有效的工作流 id", "INVALID_CONFIG_BUNDLE");
  }
  const harnessRaw = isPlainObject(obj.harness) ? obj.harness : null;
  const presetId = harnessRaw ? pickString(harnessRaw.preset_id) : "";
  if (!presetId) throw apiError(400, "分享配置缺少 Pi 底座 preset_id", "INVALID_CONFIG_BUNDLE");
  let preset;
  try {
    preset = loadHarnessPreset(deps.registryDir, presetId);
  } catch {
    throw apiError(400, `分享配置的 Pi 底座 preset 不存在：${presetId}`, "INVALID_CONFIG_BUNDLE");
  }
  const caps = {
    ...preset.capabilities,
    ...(isPlainObject(harnessRaw?.capabilities) ? harnessRaw!.capabilities as Record<string, boolean> : {}),
  };
  const params = {
    ...preset.params,
    ...(isPlainObject(harnessRaw?.params) ? harnessRaw!.params as Record<string, unknown> : {}),
  };
  try {
    validateHarnessConfig(caps, params);
  } catch (error) {
    throw apiError(400, `分享配置的 Pi 底座參數不合法：${sanitizeErrorMessage(error instanceof Error ? error.message : String(error))}`, "INVALID_CONFIG_BUNDLE");
  }
  const rolesRaw = isPlainObject(obj.roles) ? obj.roles : {};
  const roles: CampaignConfigBundle["roles"] = {};
  for (const [roleRef, val] of Object.entries(rolesRaw)) {
    if (!isPlainObject(val)) continue;
    const binding = normalizeModelBinding(val.model_binding);
    if (!binding) continue;
    roles[roleRef] = { model_binding: binding, skills: stringsOf(val.skills) ?? [] };
  }
  const source = isPlainObject(obj.source) ? obj.source : {};
  const project = isPlainObject(obj.project) ? obj.project : {};
  return {
    format: "mango-pi-project-config",
    version: 1,
    exported_at: pickString(obj.exported_at) ?? new Date().toISOString(),
    source: {
      tenant_id: pickString(source.tenant_id) ?? "",
      brand_id: pickString(source.brand_id) ?? "",
      campaign_id: pickString(source.campaign_id) ?? "",
      ...(pickString(source.name) ? { name: pickString(source.name)! } : {}),
    },
    workflow: {
      id: workflowId,
      mode: workflow.mode === "lite" ? "lite" : "pro",
    },
    project: {
      ...(pickString(project.url) ? { url: pickString(project.url)! } : {}),
      ...(pickString(project.product_id) ? { product_id: pickString(project.product_id)! } : {}),
      ...(pickString(project.note) ? { note: pickString(project.note)! } : {}),
    },
    harness: {
      preset_id: presetId,
      preset_name: preset.name,
      capabilities: caps,
      params: params as CampaignConfigBundle["harness"]["params"],
    },
    roles,
    stage_skills: normalizeStringArrayMap(obj.stage_skills) ?? {},
    stage_checker_skills: normalizeStringArrayMap(obj.stage_checker_skills) ?? {},
    stage_models: normalizeBindingMap(obj.stage_models) ?? {},
    checker_stage_models: normalizeBindingMap(obj.checker_stage_models) ?? {},
  };
}

function bundleToOverrides(bundle: CampaignConfigBundle): CampaignProjectOverrides {
  const roleBindings: Record<string, ModelBinding> = {};
  const roleSkills: Record<string, string[]> = {};
  for (const [roleRef, value] of Object.entries(bundle.roles)) {
    roleBindings[roleRef] = value.model_binding;
    roleSkills[roleRef] = value.skills;
  }
  return {
    role_bindings: roleBindings,
    role_skills: roleSkills,
    stage_skills: bundle.stage_skills,
    stage_checker_skills: bundle.stage_checker_skills,
    stage_models: bundle.stage_models,
    checker_stage_models: bundle.checker_stage_models,
    harness: bundle.harness,
  };
}

function freshStagesForPipeline(pipeline: ReturnType<typeof loadEffectivePipeline>): Record<string, StageState> {
  return Object.fromEntries(
    pipeline.stages.map((stage) => [
      stage.id,
      {
        status: "pending" as const,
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
      },
    ]),
  );
}

export function registerCampaignRoutes(app: Hono, deps: ApiDeps): void {
  app.post("/api/launch/preview", async (c) => {
    const body = await readJsonBody(c);
    const params = resolveLaunchParams(body);
    if (
      !fs.existsSync(path.join(deps.workspace.tenantDir(params.tenantId), "tenant.yaml"))
    ) {
      throw apiError(404, `找不到租戶：${params.tenantId}`, "NOT_FOUND");
    }
    if (!fs.existsSync(path.join(deps.workspace.brandDir(params.tenantId, params.brandId), "brand.yaml"))) {
      throw apiError(404, `找不到品牌：${params.tenantId}/${params.brandId}`, "NOT_FOUND");
    }
    const tenantDir = deps.workspace.tenantDir(params.tenantId);
    const tenantConfig = deps.workspace.loadTenant(params.tenantId);
    const budget = tenantConfig.default_budget ?? {};
    const pipelineId = params.pipelineId ?? (params.mode === "pro" ? "full-launch" : "quick-campaign");
    let pipeline: ReturnType<typeof loadEffectivePipeline>;
    try {
      pipeline = loadEffectivePipeline(deps.registryDir, pipelineId, tenantDir);
    } catch {
      throw apiError(404, `找不到工作流：${pipelineId}`, "PIPELINE_NOT_FOUND");
    }
    const defaultAlias = pipeline.default_model_alias ?? "reasoning-high";
    const warnings: string[] = [];
    const errors: string[] = [];
    let startIndex = 0;
    if (params.from) {
      startIndex = pipeline.stages.findIndex((stage) => stage.id === params.from);
      if (startIndex < 0) {
        throw apiError(400, `from 指定的階段不存在：${params.from}`, "INVALID_PARAM");
      }
    }
    if (params.productId) {
      const ids = loadBrandProductIds(deps, params.tenantId, params.brandId);
      if (ids.length > 0 && !ids.includes(params.productId)) {
        errors.push(`找不到產品：${params.productId}`);
      } else if (ids.length === 0) {
        warnings.push(`品牌產品目錄為空，將使用指定產品 ${params.productId}`);
      }
    }
    const available = new Set<string>();
    const stages: LaunchPreviewStage[] = [];
    pipeline.stages.forEach((stage, index) => {
      const skipped = params.from ? index < startIndex : false;
      const requires = stage.requires_contracts ?? [];
      const blockers: string[] = [];
      if (!skipped) {
        for (const req of requires) {
          const norm = req.split("@")[0] ?? req;
          if (!available.has(norm)) {
            if (norm === "product_catalog" && params.productId) {
              available.add(norm);
            } else {
              blockers.push(`缺少上游契約 ${req}`);
            }
          }
        }
      }
      const satisfied = blockers.length === 0;
      if (!satisfied) errors.push(`${stage.id}：${blockers.join("、")}`);
      if (stage.provides) available.add(stage.provides.split("@")[0] ?? stage.provides);
      stages.push({
        id: stage.id,
        stage_id: stage.id,
        name: stage.name,
        role: stage.role,
        executor: stage.executor,
        skills: stage.skills ?? [],
        requires_contracts: requires,
        provides: stage.provides,
        human_gate: stage.human_gate,
        checker_role: stage.checker_role ?? null,
        checker_skills: stage.checker_skills ?? [],
        deterministic_gate: stage.deterministic_gate ?? false,
        schema: stage.schema,
        artifact: stage.artifact,
        model_alias: stage.model_alias ?? defaultAlias,
        max_auto_revisions: stage.max_auto_revisions,
        max_turns: stage.max_turns ?? budget.max_turns ?? 14,
        checker_max_turns: stage.checker_max_turns ?? 10,
        budget: {
          max_turns: stage.max_turns ?? budget.max_turns ?? 14,
          checker_max_turns: stage.checker_max_turns ?? 10,
          max_tokens: budget.max_tokens ?? 150000,
          max_cost_usd: budget.max_cost_usd ?? 0.5,
        },
        instructions: stage.instructions,
        gate_group: stage.gate_group,
        satisfied,
        skipped,
        blocker: blockers.length > 0 ? blockers.join("；") : undefined,
      });
    });
    return c.json({
      ok: true,
      tenant_id: params.tenantId,
      brand_id: params.brandId,
      mode: params.mode,
      pipeline_id: pipeline.id ?? pipelineId,
      from: params.from ?? null,
      product_id: params.productId ?? null,
      stages,
      warnings,
      errors,
    });
  });

  app.post("/api/campaigns/launch", async (c) => {
    const body = await readJsonBody(c);
    const params = resolveLaunchParams(body);
    const mode = params.mode;
    const campaignId =
      params.campaignId ??
      `camp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(campaignId) || campaignId.includes("..")) {
      throw apiError(400, `campaignId 不合法：${campaignId}`, "INVALID_PARAM");
    }
    if (fs.existsSync(statePathOf(deps, params.tenantId, params.brandId, campaignId))) {
      throw apiError(409, `campaign 已存在：${campaignId}`, "CONFLICT");
    }
    const launchSiteProbe = await prepareLaunchSiteProbe(deps, params);
    const created = await deps.engine.createCampaign({
      tenantId: params.tenantId,
      brandId: params.brandId,
      mode,
      ...(params.pipelineId ? { pipelineId: params.pipelineId } : {}),
      url: params.url,
      from: params.from,
      productId: params.productId,
      campaignId,
      ...(params.name ? { name: params.name } : {}),
      ...(params.note ? { note: params.note } : {}),
      ...(launchSiteProbe ? { siteProbe: launchSiteProbe } : {}),
    });
    const run = await deps.runManager.startRun({
      tenantId: params.tenantId,
      brandId: params.brandId,
      campaignId: created.state.campaign_id,
      action: "launch",
      fn: createRunFn(deps, params.tenantId, params.brandId, created.state.campaign_id, "launch"),
    });
    return c.json(
      {
        ok: true,
        campaign_id: created.state.campaign_id,
        run_id: run.run_id,
        ...(created.state.name ? { name: created.state.name } : {}),
        ...(created.state.note ? { note: created.state.note } : {}),
      },
      202,
    );
  });

  app.get("/api/campaigns/:tenant/:brand/:campId/config", (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brandId = requireParam(c, "brand", "brandId");
    const campId = requireParam(c, "campId", "campId");
    const state = readState(deps, tenant, brandId, campId);
    const resolved = resolveProjectEffectiveConfig(deps, tenant, brandId, state);
    const response: CampaignConfigResponse = {
      ok: true,
      campaign_id: state.campaign_id,
      ...(state.name ? { name: state.name } : {}),
      ...(state.note ? { note: state.note } : {}),
      project_config: resolved.config,
      effective: resolved.effective,
    };
    return c.json(response);
  });

  app.put("/api/campaigns/:tenant/:brand/:campId/config", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brandId = requireParam(c, "brand", "brandId");
    const campId = requireParam(c, "campId", "campId");
    const state = readState(deps, tenant, brandId, campId);
    const body = await readJsonBody(c);
    const tenantDir = deps.workspace.tenantDir(tenant);
    const nextPipelineId = pickString(body.workflow_id, body.pipeline_id);
    if (nextPipelineId && nextPipelineId !== state.pipeline_id) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(nextPipelineId)) {
        throw apiError(400, `工作流 id 不合法：${nextPipelineId}`, "INVALID_PARAM");
      }
      let nextPipeline: ReturnType<typeof loadEffectivePipeline>;
      try {
        nextPipeline = loadEffectivePipeline(deps.registryDir, nextPipelineId, tenantDir);
      } catch {
        throw apiError(404, `找不到工作流：${nextPipelineId}`, "PIPELINE_NOT_FOUND");
      }
      deps.runManager.assertCampaignIdle(tenant, brandId, campId);
      const hasProgress = Object.values(state.stages).some(
        (stage) => stage.attempts > 0 || stage.status !== "pending" || stage.output_paths.length > 0,
      );
      if (hasProgress) {
        throw apiError(
          409,
          "此專案已開始執行，不能直接切換工作流；請複製或匯入成新專案後再切換。",
          "WORKFLOW_LOCKED",
        );
      }
      state.pipeline_id = nextPipeline.id;
      state.mode = nextPipeline.mode === "lite" ? "lite" : "pro";
      state.stages = freshStagesForPipeline(nextPipeline);
    }
    if (body.name !== undefined) {
      const name = pickString(body.name);
      if (!name) throw apiError(400, "專案名稱不可為空", "INVALID_BODY");
      state.name = name;
    }
    if (body.note !== undefined) {
      const note = typeof body.note === "string" ? body.note.trim() : "";
      if (note) state.note = note;
      else delete state.note;
    }
    if (body.url !== undefined) {
      const url = typeof body.url === "string" ? body.url.trim() : "";
      if (url) state.url = url;
      else delete state.url;
    }
    if (body.product_id !== undefined) {
      if (body.product_id === null || body.product_id === "") {
        delete state.product_id;
        delete state.selected_product_id;
      } else {
        const productId = pickString(body.product_id);
        if (!productId) throw apiError(400, "product_id 不合法", "INVALID_BODY");
        const productIds = loadBrandProductIds(deps, tenant, brandId);
        if (productIds.length > 0 && !productIds.includes(productId)) {
          throw apiError(422, `找不到產品：${productId}`, "INVALID_PRODUCT");
        }
        state.product_id = productId;
        state.selected_product_id = productId;
      }
    }
    const config = projectConfigOf(state);
    config.workflow_id = state.pipeline_id;
    config.workflow_mode = state.mode;
    if (state.url) config.url = state.url;
    else delete config.url;
    if (state.product_id) config.product_id = state.product_id;
    else delete config.product_id;
    if (state.note) config.note = state.note;
    else delete config.note;
    if (body.reset_overrides === true) delete config.overrides;
    for (const key of ["stage_models", "checker_stage_models"] as const) {
      if (body[key] === undefined) continue;
      if (!isPlainObject(body[key])) throw apiError(400, `${key} 必須是物件`, "INVALID_BODY");
      const overrides = config.overrides ?? {};
      const map: Record<string, ModelBinding> = { ...(overrides[key] ?? {}) };
      for (const [stageId, raw] of Object.entries(body[key] as Record<string, unknown>)) {
        if (raw === null || raw === "") {
          delete map[stageId];
          continue;
        }
        const binding = normalizeModelBinding(raw);
        if (!binding) throw apiError(400, `關卡 ${stageId} 的模型綁定不合法`, "INVALID_MODEL_BINDING");
        map[stageId] = binding;
      }
      if (Object.keys(map).length > 0) overrides[key] = map;
      else delete overrides[key];
      if (Object.keys(overrides).length > 0) config.overrides = overrides;
      else delete config.overrides;
    }
    const now = new Date().toISOString();
    config.updated_at = now;
    state.project_config = config;
    state.updated_at = now;
    writeState(deps, tenant, brandId, campId, state);
    const response: CampaignConfigUpdateResponse = {
      ok: true,
      campaign_id: state.campaign_id,
      project_config: config,
      ...(state.name ? { name: state.name } : {}),
      ...(state.note ? { note: state.note } : {}),
      url: state.url ?? null,
      product_id: state.product_id ?? null,
      mode: state.mode,
      pipeline_id: state.pipeline_id,
    };
    return c.json(response);
  });

  app.get("/api/campaigns/:tenant/:brand/:campId/config/export", (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brandId = requireParam(c, "brand", "brandId");
    const campId = requireParam(c, "campId", "campId");
    const state = readState(deps, tenant, brandId, campId);
    const bundle = buildConfigBundle(deps, tenant, brandId, state);
    const base = (state.name || state.campaign_id).replace(/[\\/:*?"<>|\s]+/g, "-");
    const response: CampaignConfigExportResponse = {
      ok: true,
      file_name: `${base}-config.json`,
      bundle,
    };
    return c.json(response);
  });

  app.post("/api/campaigns/import-config", async (c) => {
    const body = await readJsonBody(c);
    const tenantId = pickString(body.tenantId, body.tenant_id, body.tenant);
    const brandId = pickString(body.brandId, body.brand_id, body.brand);
    if (!tenantId || !brandId) throw apiError(400, "缺少 tenantId 或 brandId", "INVALID_BODY");
    const tenant = assertSafeSlug(tenantId, "tenantId");
    const brand = assertSafeSlug(brandId, "brandId");
    if (!fs.existsSync(path.join(deps.workspace.tenantDir(tenant), "tenant.yaml"))) {
      throw apiError(404, `找不到租戶：${tenant}`, "NOT_FOUND");
    }
    if (!fs.existsSync(path.join(deps.workspace.brandDir(tenant, brand), "brand.yaml"))) {
      throw apiError(404, `找不到行銷目標：${tenant}/${brand}`, "NOT_FOUND");
    }
    const bundle = parseConfigBundle(deps, body.bundle ?? body.config_bundle ?? body.config);
    const tenantDir = deps.workspace.tenantDir(tenant);
    let pipeline: ReturnType<typeof loadEffectivePipeline>;
    try {
      pipeline = loadEffectivePipeline(deps.registryDir, bundle.workflow.id, tenantDir);
    } catch {
      throw apiError(404, `找不到工作流：${bundle.workflow.id}`, "PIPELINE_NOT_FOUND");
    }
    const name =
      pickString(body.name, body.projectName, body.project_name) ??
      (bundle.source.name ? `${bundle.source.name}（分享）` : `分享專案-${Date.now().toString(36)}`);
    const note = pickString(body.note) ?? bundle.project.note;
    const destProductIds = loadBrandProductIds(deps, tenant, brand);
    const requestedProduct = pickString(body.productId, body.product_id);
    let productId = requestedProduct;
    if (productId && destProductIds.length > 0 && !destProductIds.includes(productId)) {
      throw apiError(422, `找不到產品：${productId}`, "INVALID_PRODUCT");
    }
    if (!productId && bundle.project.product_id && destProductIds.includes(bundle.project.product_id)) {
      productId = bundle.project.product_id;
    }
    const campaignId = `camp-${Date.now().toString(36)}`;
    const brandConfig = deps.workspace.loadBrand(tenant, brand);
    const created = await deps.engine.createCampaign({
      tenantId: tenant,
      brandId: brand,
      mode: pipeline.mode === "lite" ? "lite" : "pro",
      pipelineId: pipeline.id,
      url: bundle.project.url ?? brandConfig.base_url,
      ...(productId ? { productId } : {}),
      campaignId,
      name,
      ...(note ? { note } : {}),
      projectOverrides: bundleToOverrides(bundle),
      importedFrom: {
        ...bundle.source,
        exported_at: bundle.exported_at,
        imported_at: new Date().toISOString(),
      },
    });
    const run = await deps.runManager.startRun({
      tenantId: tenant,
      brandId: brand,
      campaignId: created.state.campaign_id,
      action: "launch",
      fn: createRunFn(deps, tenant, brand, created.state.campaign_id, "launch"),
    });
    return c.json(
      {
        ok: true,
        campaign_id: created.state.campaign_id,
        run_id: run.run_id,
        name: created.state.name,
        ...(created.state.note ? { note: created.state.note } : {}),
        source: bundle.source,
      },
      202,
    );
  });

  app.get("/api/campaigns", (c) => {
    const tenantFilter = c.req.query("tenant") ?? c.req.query("tenantId");
    const brandFilter = c.req.query("brand") ?? c.req.query("brandId");
    const statusFilter = c.req.query("status");
    const campaigns: CampaignSummary[] = [];
    if (fs.existsSync(deps.tenantsRoot)) {
      for (const tenantEntry of fs.readdirSync(deps.tenantsRoot, { withFileTypes: true })) {
        if (!tenantEntry.isDirectory() || tenantEntry.name.startsWith(".")) continue;
        const tenantId = tenantEntry.name;
        if (tenantFilter && tenantFilter !== tenantId) continue;
        const campaignsRoot = path.join(deps.tenantsRoot, tenantId, "campaigns");
        if (!fs.existsSync(campaignsRoot)) continue;
        for (const brandEntry of fs.readdirSync(campaignsRoot, { withFileTypes: true })) {
          if (!brandEntry.isDirectory() || brandEntry.name.startsWith(".")) continue;
          const brandId = brandEntry.name;
          if (brandFilter && brandFilter !== brandId) continue;
          const brandDir = path.join(campaignsRoot, brandId);
          for (const campEntry of fs.readdirSync(brandDir, { withFileTypes: true })) {
            if (!campEntry.isDirectory() || campEntry.name.startsWith(".")) continue;
            const stateFile = path.join(brandDir, campEntry.name, "campaign_state.json");
            if (!fs.existsSync(stateFile)) continue;
            try {
              const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as CampaignState;
              const summary = buildCampaignSummary(deps, state);
              if (statusFilter && summary.status !== statusFilter) continue;
              campaigns.push(summary);
            } catch {
              // skip corrupted state
            }
          }
        }
      }
    }
    campaigns.sort((a, b) =>
      String(b.updated_at ?? b.created_at ?? "").localeCompare(
        String(a.updated_at ?? a.created_at ?? ""),
      ),
    );
    return c.json({ ok: true, campaigns });
  });

  app.get("/api/campaigns/:tenant/:brand/:campId", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brandId = requireParam(c, "brand", "brand");
    const campId = requireParam(c, "campId", "campId");
    readState(deps, tenant, brandId, campId);
    const state = await deps.engine.getCampaignStatus(tenant, brandId, campId);
    const summary = buildCampaignSummary(deps, state);
    const stages: Record<string, StageDetail> = {};
    for (const stageId of Object.keys(state.stages)) {
      stages[stageId] = summarizeStage(state.stages[stageId]!, stageId);
    }
    const detail: CampaignDetail = {
      ...summary,
      stages,
      inputs_snapshot: state.inputs_snapshot,
      seed_contracts: state.seed_contracts,
    };
    return c.json({
      ok: true,
      campaign_id: detail.campaign_id,
      tenant_id: detail.tenant_id,
      brand_id: detail.brand_id,
      status: detail.status,
      stages: detail.stages,
      campaign: detail,
    });
  });

  app.post("/api/campaigns/:tenant/:brand/:campId/resume", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brandId = requireParam(c, "brand", "brand");
    const campId = requireParam(c, "campId", "campId");
    readState(deps, tenant, brandId, campId);
    const run = await deps.runManager.startRun({
      tenantId: tenant,
      brandId,
      campaignId: campId,
      action: "resume",
      fn: createRunFn(deps, tenant, brandId, campId, "resume"),
    });
    return c.json({ ok: true, campaign_id: campId, run_id: run.run_id }, 202);
  });

  app.get("/api/campaigns/:tenant/:brand/:campId/stages/:stageId", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brandId = requireParam(c, "brand", "brand");
    const campId = requireParam(c, "campId", "campId");
    const stageId = requireParam(c, "stageId", "stageId");
    readState(deps, tenant, brandId, campId);
    const state = await deps.engine.getCampaignStatus(tenant, brandId, campId);
    const detail = buildStageDetail(deps, tenant, brandId, campId, stageId, state);
    return c.json({ ok: true, stage: detail, stage_id: detail.stage_id, status: detail.status });
  });

  app.get("/api/campaigns/:tenant/:brand/:campId/stages/:stageId/stale-preview", (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brandId = requireParam(c, "brand", "brand");
    const campId = requireParam(c, "campId", "campId");
    const stageId = requireParam(c, "stageId", "stageId");
    readState(deps, tenant, brandId, campId);
    // previewStaleImpact 為同步計算（回傳 Promise 或純物件均可相容）。
    const maybe = deps.engine.previewStaleImpact(tenant, brandId, campId, stageId) as
      | { target: string; affected: string[] }
      | Promise<{ target: string; affected: string[] }>;
    return Promise.resolve(maybe).then((preview) =>
      c.json({ ok: true, target: preview.target, affected: preview.affected, preview }),
    );
  });

  app.post("/api/campaigns/:tenant/:brand/:campId/stages/:stageId/approve", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brandId = requireParam(c, "brand", "brand");
    const campId = requireParam(c, "campId", "campId");
    const stageId = requireParam(c, "stageId", "stageId");
    readState(deps, tenant, brandId, campId);
    const body = await readJsonBody(c);
    const selected = pickString(body.selected_product_id, body.selectedProductId);
    if (stageId === "S0_CATALOG" && selected) {
      await updateSelectedProduct(deps, tenant, brandId, campId, selected);
    }
    let state: CampaignState;
    try {
      state = await deps.engine.approveStage(tenant, brandId, campId, stageId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("stale")) throw apiError(409, message, "CONFLICT");
      if (message.includes("不可核准")) throw apiError(409, message, "CONFLICT");
      if (message.includes("沒有階段")) throw apiError(404, message, "NOT_FOUND");
      throw error;
    }
    const autoResume = body.autoResume === true || body.auto_resume === true;
    let runId: string | undefined;
    if (autoResume) {
      const run = await deps.runManager.startRun({
        tenantId: tenant,
        brandId,
        campaignId: campId,
        action: "resume",
        fn: createRunFn(deps, tenant, brandId, campId, "resume"),
      });
      runId = run.run_id;
    }
    return c.json({
      ok: true,
      campaign: state,
      ...(runId ? { run_id: runId } : {}),
    });
  });

  app.post("/api/campaigns/:tenant/:brand/:campId/stages/:stageId/revise", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brandId = requireParam(c, "brand", "brand");
    const campId = requireParam(c, "campId", "campId");
    const stageId = requireParam(c, "stageId", "stageId");
    readState(deps, tenant, brandId, campId);
    const body = await readJsonBody(c);
    const note = requireString(body.note, "note");
    deps.runManager.assertCampaignIdle(tenant, brandId, campId);
    const state = await deps.engine.reviseStage(tenant, brandId, campId, stageId, note);
    return c.json({ ok: true, campaign: state });
  });

  app.post("/api/campaigns/:tenant/:brand/:campId/stages/:stageId/force-keep", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brandId = requireParam(c, "brand", "brand");
    const campId = requireParam(c, "campId", "campId");
    const stageId = requireParam(c, "stageId", "stageId");
    readState(deps, tenant, brandId, campId);
    const body = await readJsonBody(c);
    const reason = pickString(body.reason, body.note) ?? "人工 force-keep";
    const state = await deps.engine.forceKeepStage(tenant, brandId, campId, stageId, reason);
    return c.json({ ok: true, campaign: state });
  });

  app.put("/api/campaigns/:tenant/:brand/:campId/stages/S3_COPY/drafts", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brandId = requireParam(c, "brand", "brand");
    const campId = requireParam(c, "campId", "campId");
    readState(deps, tenant, brandId, campId);
    const body = await readJsonBody(c);
    if (typeof body.content !== "string") {
      throw apiError(400, "content 必須為字串", "INVALID_BODY");
    }
    let draftPath = pickString(
      body.path,
      body.draft_path,
      body.draftPath,
      body.rel_path,
      body.relative_path,
      body.draftRelPath,
      body.draft,
      body.file,
      c.req.query("path"),
    );
    if (!draftPath) {
      const state = readState(deps, tenant, brandId, campId);
      const s3 = state.stages["S3_COPY"];
      if (s3) {
        const candidates = (s3.output_paths ?? []).filter(
          (rel) => rel.startsWith("drafts/") && rel.endsWith(".md"),
        );
        if (candidates.length === 1) draftPath = candidates[0];
      }
    }
    if (!draftPath) {
      throw apiError(400, "缺少 path（draft 相對路徑）", "INVALID_BODY");
    }
    const expectedRaw = body.expectedSha256 ?? body.expected_sha256;
    if (expectedRaw !== undefined && expectedRaw !== null && typeof expectedRaw !== "string") {
      throw apiError(400, "expectedSha256 必須為字串", "INVALID_BODY");
    }
    const expectedSha256 =
      typeof expectedRaw === "string" && expectedRaw.trim() ? expectedRaw : undefined;
    const result = await deps.engine.updateCopyDraft(
      tenant,
      brandId,
      campId,
      draftPath,
      body.content,
      expectedSha256,
    );
    return c.json({
      ok: true,
      path: result.path,
      sha256: result.sha256,
      gate1a: result.gate1a,
    });
  });

  app.put(
    "/api/campaigns/:tenant/:brand/:campId/stages/S4_CREATIVE/briefs/:briefId",
    async (c) => {
      const tenant = requireParam(c, "tenant", "tenant");
      const brandId = requireParam(c, "brand", "brand");
      const campId = requireParam(c, "campId", "campId");
      const briefId = requireParam(c, "briefId", "briefId");
      readState(deps, tenant, brandId, campId);
      const body = await readJsonBody(c);
      const expectedRaw = body.expectedSha256 ?? body.expected_sha256;
      if (expectedRaw !== undefined && expectedRaw !== null && typeof expectedRaw !== "string") {
        throw apiError(400, "expectedSha256 必須為字串", "INVALID_BODY");
      }
      const expectedSha256 =
        typeof expectedRaw === "string" && expectedRaw.trim() ? expectedRaw : undefined;
      let patch: Record<string, unknown>;
      if (isPlainObject(body.patch)) {
        patch = body.patch;
      } else {
        patch = {};
        for (const key of [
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
        ]) {
          if (Object.prototype.hasOwnProperty.call(body, key)) patch[key] = body[key];
        }
      }
      const result = await deps.engine.updateArtBriefItem(
        tenant,
        brandId,
        campId,
        briefId,
        patch,
        expectedSha256,
      );
      return c.json({
        ok: true,
        brief_id: result.brief_id,
        sha256: result.sha256,
        brief_item: result.brief_item,
        gate1a: result.gate1a,
      });
    },
  );

  app.post(
    "/api/campaigns/:tenant/:brand/:campId/stages/S4_CREATIVE/briefs/:briefId/revise",
    async (c) => {
      const tenant = requireParam(c, "tenant", "tenant");
      const brandId = requireParam(c, "brand", "brand");
      const campId = requireParam(c, "campId", "campId");
      const briefId = requireParam(c, "briefId", "briefId");
      const state = readState(deps, tenant, brandId, campId);
      const body = await readJsonBody(c);
      const note = requireString(body.note, "note");
      const campaignDir = campaignDirOf(deps, tenant, brandId, campId);
      const artifactPath = path.join(campaignDir, "artifacts", "05_art_brief.json");
      if (!fs.existsSync(artifactPath)) {
        throw apiError(404, "找不到 artifacts/05_art_brief.json", "NOT_FOUND");
      }
      let items: Array<Record<string, unknown>> = [];
      try {
        const parsed = JSON.parse(fs.readFileSync(artifactPath, "utf8")) as Record<string, unknown>;
        items = Array.isArray(parsed.brief_items)
          ? (parsed.brief_items as Array<Record<string, unknown>>)
          : [];
      } catch {
        throw apiError(422, "art_brief.json 無法解析", "INVALID_ART_BRIEF");
      }
      if (!items.some((item) => item.brief_id === briefId)) {
        throw apiError(404, `找不到 brief item：${briefId}`, "NOT_FOUND");
      }
      const run = await deps.runManager.startRun({
        tenantId: tenant,
        brandId,
        campaignId: campId,
        action: "revise-art-brief",
        stageId: "S4_CREATIVE",
        fn: async ({ emit, abortSignal }) => {
          const roleEventSink = (ev: { type: string; [key: string]: unknown }) =>
            emit({ ...ev });
          const engine = await deps.runManager.createEngineForRun({
            tenantId: tenant,
            brandId,
            campaignId: campId,
            action: "revise-art-brief",
            stageId: "S4_CREATIVE",
            onEvent: roleEventSink as any,
            abortSignal,
          });
          await engine.reviseArtBriefItem(tenant, brandId, campId, briefId, note, {
            onEvent: roleEventSink as any,
            abortSignal,
          });
        },
      });
      return c.json({ ok: true, run_id: run.run_id }, 202);
    },
  );
}
