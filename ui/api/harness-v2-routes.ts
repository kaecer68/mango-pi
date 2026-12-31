/**
 * Harness v2 API（規劃 v3 §1–§2）：scoped context/chat/apply。
 *
 * - server 每次由磁碟狀態重解析 canonical scope；contextKey 只比對 stale，不作授權。
 * - proposal 為 per-kind discriminated union target + server 核發 proposalId。
 * - idempotency：同 process 重試同 proposalId 回同結果（applied:false + already_applied）；
 *   append 類寫入（intel_bank、route hooks/tickets）以 proposal_id 去重；
 *   copy 以 expected_sha256 擋 stale（409，原稿不變）；install_skill 同 slug+內容冪等。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Hono } from "hono";
import type {
  AssistantModelBindingView,
  HarnessAssistantModelView,
  HarnessProposalConfirmationV2,
  HarnessProposalTargetV2,
  HarnessProposalV2,
  HarnessRoleExecutionModel,
  HarnessScopeV2,
  HarnessSnapshotV2,
  HarnessV2ApplyResponse,
  HarnessV2ChatResponse,
  HarnessV2ContextResponse,
} from "../../shared/types";
import {
  buildContextKeyMaterial,
  canRoleRunStageTask,
  isCanonicalStageId,
  quickPromptsForScope,
  resolveHarnessScope,
  ScopeResolutionError,
  type HarnessProposalKind,
  type HarnessScopeFacts,
  type HarnessScopeInput,
  type HarnessSourceScope,
  type HarnessWriteTarget,
  type HarnessWriteTargetInput,
  type ResolvedHarnessScope,
} from "../../shared/harness-scope";
import { loadMktConfig } from "../../core/runtime/agent-factory";
import { peekAssistantModelBinding } from "../../core/runtime/model-binding";
import { buildProviderCenterSnapshot, updateModelSlots } from "../../core/runtime/model-catalog";
import { writeAssistantModelWithProjection } from "../../core/runtime/bot-projection";
import {
  isBotRouterActiveForDeps,
  readBotCutoverState,
  readBotCutoverEpoch,
  readEffectiveCutoverEpoch,
  isBotCutoverActive,
  isBotCutoverStateInvalid,
  isBotCutoverWriteFrozen,
  registerLegacyPendingProposal,
  unregisterLegacyPendingProposal,
} from "../../core/runtime/bot-cutover-state";
import { withDeploymentLock, withDeploymentLockAsync, ProcessLockBusyError } from "../../core/runtime/bot-cutover-lock";
import { BotStoreWriteError, writeTenantBotStoreModel, readBotStoreOverrideSha } from "../../core/runtime/bot-store-writes";
import { validateBotModelBinding } from "../../shared/bot-model-binding";
import { loadBotEntry } from "../../core/runtime/bot-registry";
import { resolveBotModel } from "../../core/runtime/bot-model";
import { computePolicyDigest, computeRoleExecutionContextDigest } from "../../core/runtime/bot-digest";
import { canonicalJson } from "../../core/runtime/assistant-harness-router";
import {
  appendBotMessages,
  getBotProposalById,
  getDispatchBotProposalByA2ATaskId,
  insertBotAuditLog,
  insertBotProposal,
  linkBotProposalA2ATask,
  markBotProposalStale,
  type BotProposalRow,
} from "../../core/db/bot-db";
import { getA2ATaskById, insertA2ATask, type A2ATaskRow } from "../../core/db/a2a-db";
import {
  markWaitingJobA2ATaskStaleFromAssetJob,
  resolveA2AParentDispatchContext,
  syncWaitingJobA2ATaskFromAssetJob,
  type A2ATaskSnapshotGuard,
  type A2ATaskSnapshotGuardResult,
} from "../../core/runtime/a2a-broker";
import type { A2ARecipientProposalSubmitter } from "../../core/runtime/a2a-worker";
import {
  applyBotProposal,
  BotProposalError,
  BotProposalNeedsReconcileError,
  computeBotProposalConfirmationDigest,
  type BotProposalExecutionSnapshot,
} from "../../core/runtime/bot-proposals";
import { isBotRouterEnabled, isA2AEnabled } from "../../shared/feature-flags";
import type { BotModelResolution } from "../../shared/bot-types";
import {
  BotRouterError,
  buildBotPurposeModelsView,
  buildBotRouterActor,
  buildHarnessBotView,
  readBotBudgetGuardState,
  resolveBotRouterTarget,
  roleIdProjectionForBot,
  type BotRouterActor,
  type BotRouterScopedRole,
} from "../../core/runtime/bot-router-context";
import { HarnessResponderError } from "../../core/runtime/harness-responder";
import type { HarnessV2BotView } from "../../shared/types";
import type { A2ADispatchPayload, A2APurpose, A2ARecipientSnapshot } from "../../shared/a2a-types";
import { validateA2ADispatchPayload, validateA2ADispatchTarget } from "../../core/runtime/a2a-contracts";
import {
  buildA2AExtensionFromProposalRow,
  computeA2ADispatchIdempotencyDigest,
  type A2AExtensionMaterial,
} from "../../core/runtime/a2a-digest";
import { normalizeModelBinding } from "../../shared/model-binding";
import { loadEffectivePipeline, loadEffectiveRoleProfile } from "../../core/engine/override-resolver";
import { CatalogDb, type AssetJobRecord } from "../../core/db/catalog-db";
import { resolveImageAdapter } from "../../adapters/image/resolver";
import { executeAssistantTool } from "../../core/runtime/assistant-tools";
import {
  AssetJobError,
  cancelAssetJob,
  createAssetGenerationJob,
  previewAssetGenerationPlan,
  ASSET_JOB_DEFAULT_COST_CAP_USD,
  ASSET_JOB_MAX_COST_CAP_USD,
  reconcileAssetJobWithGuards,
  resumeAssetJobAfterCutoverReconcile,
  runAssetGenerationJob,
  type AssetJobRouteBinding,
} from "../../core/runtime/asset-version-jobs";
import type { RenderAdapter } from "../../adapters/base";
import {
  AssistantHarnessRouterError,
  availableAssistantProfiles,
  loadAssistantHarnessRegistry,
  resolveAssistantHarnessRoute,
  type AssistantHarnessRegistry,
  type AssistantResolvedRoute,
  type AssistantRouterContext,
} from "../../core/runtime/assistant-harness-router";
import { resolveEffectiveHarness } from "../../core/runtime/harness-assembler";
import { sha256Text } from "../../core/runtime/yaml-guard";
import { unifiedDiff } from "../../core/runtime/unified-diff";
import type { CampaignState } from "../../core/engine/state-machine";
import type { ApiDeps } from "./deps";
import {
  apiError,
  isPlainObject,
  pickString,
  readJsonBody,
  requireString,
  sanitizeErrorMessage,
  stringArray,
  validateRoleRef,
  writeJsonAtomic,
  writeTextAtomic,
} from "./utils";
import {
  appendIntelBank,
  collectHardBoundaries,
  collectLockedTruths,
  safeSkillSlug,
  upsertRoleSkill,
} from "./harness-routes";
import {
  readTenantRoleModelState,
  updateTenantRoleModelBinding,
} from "./team-routes";

const MAX_PENDING_PROPOSALS = 500;
const MAX_PAYLOAD_JSON_CHARS = 200_000;
const MAX_SKILL_MD_CHARS = 64_000;
const MAX_COPY_CHARS = 100_000;

// ── scope facts（server 由磁碟收集；resolver 保持 pure）────────────────

function campaignDirOf(deps: ApiDeps, tenant: string, brand: string, campId: string): string {
  return path.join(deps.tenantsRoot, tenant, "campaigns", brand, campId);
}

function roleExists(deps: ApiDeps, tenantDir: string, roleId: string): boolean {
  try {
    loadEffectiveRoleProfile(deps.registryDir, roleId, tenantDir);
    return true;
  } catch {
    return false;
  }
}

function roleModelAlias(deps: ApiDeps, tenantDir: string, roleId: string | null): string | null {
  if (!roleId) return null;
  try {
    const profile = loadEffectiveRoleProfile(deps.registryDir, roleId, tenantDir).profile as unknown as Record<string, unknown>;
    const alias = pickString(profile.default_model_alias, profile.model_alias);
    return alias ?? null;
  } catch {
    return null;
  }
}

interface GatheredFacts extends HarnessScopeFacts {
  tenantDir?: string;
  campaignState?: CampaignState | null;
}

function gatherScopeFacts(deps: ApiDeps, input: HarnessScopeInput): GatheredFacts {
  const tenantDir = path.join(deps.tenantsRoot, input.tenant);
  const tenantExists = fs.existsSync(path.join(tenantDir, "tenant.yaml"));
  const brand = input.brand?.trim() ? input.brand.trim() : null;
  const brandExists = brand
    ? fs.existsSync(path.join(tenantDir, "brands", brand, "brand.yaml"))
    : false;
  const facts: GatheredFacts = { tenantExists, brandExists, tenantDir };
  if (!tenantExists) return facts;

  if (input.campaignId?.trim()) {
    if (brand) {
      const statePath = path.join(campaignDirOf(deps, input.tenant, brand, input.campaignId.trim()), "campaign_state.json");
      if (fs.existsSync(statePath)) {
        facts.campaignExists = true;
        facts.campaignState = JSON.parse(fs.readFileSync(statePath, "utf8")) as CampaignState;
        if (input.stageId?.trim()) {
          const stageId = input.stageId.trim();
          if (isCanonicalStageId(stageId)) {
            if (stageId === "S7") {
              // S7 是 pipeline 之後的虛擬節點（plan §1）：campaign 存在即可 resolve，
              // 無 pipeline stage 定義；actor virtual、advisory-only，不得默默 strategist。
              facts.stage = { id: "S7", role: null, modelAlias: null };
              try {
                const pipeline = loadEffectivePipeline(deps.registryDir, facts.campaignState.pipeline_id, tenantDir);
                facts.pipelineDefaultModelAlias = pickString(
                  (pipeline as unknown as Record<string, unknown>).default_model_alias,
                ) ?? null;
              } catch {
                // pipeline 預設別名缺失不阻擋 S7
              }
            } else {
              try {
                const pipeline = loadEffectivePipeline(deps.registryDir, facts.campaignState.pipeline_id, tenantDir);
                const def = pipeline.stages.find((s) => s.id === stageId);
                if (def) {
                  const defRaw = def as unknown as Record<string, unknown>;
                  facts.stage = {
                    id: def.id,
                    role: pickString(defRaw.role, defRaw.executor) ?? null,
                    modelAlias: pickString(defRaw.model_alias) ?? null,
                  };
                }
                facts.pipelineDefaultModelAlias = pickString(
                  (pipeline as unknown as Record<string, unknown>).default_model_alias,
                ) ?? null;
              } catch {
                // stage facts stay null → resolver 404
              }
            }
          }
        } else {
          try {
            const pipeline = loadEffectivePipeline(deps.registryDir, facts.campaignState.pipeline_id, tenantDir);
            facts.pipelineDefaultModelAlias = pickString(
              (pipeline as unknown as Record<string, unknown>).default_model_alias,
            ) ?? null;
          } catch {
            // ignore
          }
        }
      } else {
        facts.campaignExists = false;
      }
    } else {
      facts.campaignExists = false;
    }
  }

  // Target + pm-macro 的寫入能力屬於 S1A_PM_MACRO：campaignId 存在且未帶 stageId 時，
  // 由 server 注入 S1A 的 stage facts（canonical stage、role、model alias），
  // 讓 resolver 能明確解析（shared/harness-scope 的 target case 會取用）。
  if (
    input.campaignId?.trim() &&
    !input.stageId?.trim() &&
    facts.campaignState &&
    facts.stage == null
  ) {
    try {
      const pipeline = loadEffectivePipeline(deps.registryDir, facts.campaignState.pipeline_id, tenantDir);
      const def = pipeline.stages.find((s) => s.id === "S1A_PM_MACRO");
      if (def) {
        const defRaw = def as unknown as Record<string, unknown>;
        facts.stage = {
          id: def.id,
          role: pickString(defRaw.role, defRaw.executor) ?? null,
          modelAlias: pickString(defRaw.model_alias) ?? null,
        };
        facts.pipelineDefaultModelAlias =
          facts.pipelineDefaultModelAlias ??
          pickString((pipeline as unknown as Record<string, unknown>).default_model_alias) ??
          null;
      }
    } catch {
      // 保持 stage facts 為 null → target 維持 advisory-only
    }
  }

  const assetId = input.assetId?.trim();
  if (assetId) {
    const numericId = Number(assetId);
    if (!Number.isInteger(numericId) || numericId <= 0) {
      facts.asset = null;
    } else {
      let db: CatalogDb | null = null;
      try {
        db = CatalogDb.open(tenantDir);
        const asset = db.getAssetById(numericId);
        const currentVersion = asset ? db.getCurrentAssetVersion(asset.id) : null;
        facts.asset = asset
          ? {
              id: String(asset.id),
              tenant: asset.tenant_id,
              brand: asset.brand_id ?? null,
              campaignId: asset.campaign_id ?? null,
              sha256: currentVersion?.sha256 ?? asset.sha256,
              ...(currentVersion ? { versionId: currentVersion.version_id, versionNumber: currentVersion.version_number } : {}),
              visible: asset.tenant_id === input.tenant,
            }
          : null;
      } catch {
        facts.asset = null;
      } finally {
        db?.close();
      }
    }
  }
  if (input.writeTarget) {
    const wtTenant = input.writeTarget.tenant?.trim() || input.tenant;
    const wtBrand = input.writeTarget.brand?.trim() || "";
    const wtCampaign = input.writeTarget.campaignId?.trim() || "";
    const wtBrandDir = wtBrand ? path.join(tenantDir, "brands", wtBrand) : "";
    const wtTenantExists = fs.existsSync(path.join(tenantDir, "tenant.yaml"));
    const wtBrandExists = Boolean(wtBrandDir) && fs.existsSync(path.join(wtBrandDir, "brand.yaml"));
    const wtCampaignExists =
      Boolean(wtBrandDir) &&
      Boolean(wtCampaign) &&
      fs.existsSync(
        path.join(campaignDirOf(deps, wtTenant, wtBrand, wtCampaign), "campaign_state.json"),
      );
    facts.writeTarget = {
      tenant: wtTenant,
      brand: wtBrand,
      campaignId: wtCampaign,
      tenantExists: wtTenantExists,
      brandExists: wtBrandExists,
      campaignExists: wtCampaignExists,
      authorized: wtTenant === input.tenant,
    };
  }

  const workflowId = (input.workflowId ?? input.pipelineId)?.trim();
  if (workflowId) {
    const inOverride = fs.existsSync(path.join(tenantDir, "overrides", "pipelines", `${workflowId}.yaml`));
    const inRegistry = fs.existsSync(path.join(deps.registryDir, "pipelines", `${workflowId}.yaml`));
    facts.workflowExists = inOverride || inRegistry;
  }

  const roleIntent = input.roleIntent?.trim();
  if (roleIntent) {
    facts.roleIntentExists = roleExists(deps, tenantDir, roleIntent);
  }
  // requested alias：roleIntent 優先，其次 stage maker。
  const stageRole = facts.stage?.role ?? null;
  facts.roleModelAlias = roleModelAlias(deps, tenantDir, roleIntent ?? stageRole);
  return facts;
}

function configDefaultModelAlias(deps: ApiDeps): string | null {
  try {
    const config = loadMktConfig(deps.configPath);
    return pickString(config.defaults?.model_alias) ?? null;
  } catch {
    return null;
  }
}

let cachedHarnessRegistry: {
  registryDir: string;
  signature: string;
  registry: AssistantHarnessRegistry;
} | null = null;

function harnessRegistrySignature(registryDir: string): string {
  const root = path.join(registryDir, "harness-router");
  const entries: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        const stat = fs.statSync(abs);
        entries.push(`${path.relative(root, abs)}:${stat.mtimeMs}:${stat.size}`);
      }
    }
  };
  walk(root);
  return entries.join("|");
}

function assistantRegistryFor(deps: ApiDeps): AssistantHarnessRegistry {
  const signature = harnessRegistrySignature(deps.registryDir);
  if (
    cachedHarnessRegistry?.registryDir === deps.registryDir &&
    cachedHarnessRegistry.signature === signature
  ) {
    return cachedHarnessRegistry.registry;
  }
  const registry = loadAssistantHarnessRegistry(deps.registryDir);
  cachedHarnessRegistry = { registryDir: deps.registryDir, signature, registry };
  return registry;
}

function stableValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableValue(item)).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .filter((key) => obj[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableValue(obj[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function digestBrandFacts(
  registryDir: string,
  tenantDir: string,
  brandId: string | null | undefined,
): { digest: string; gates: { image_generation: boolean; vlm_visual_qa: boolean; step_budget_guard: boolean } | null } {
  const fail = {
    image_generation: false,
    vlm_visual_qa: false,
    step_budget_guard: false,
  };
  if (!brandId) return { digest: "missing-brand", gates: null };
  const brandDir = path.join(tenantDir, "brands", brandId);
  if (!fs.existsSync(path.join(brandDir, "brand.yaml"))) {
    return { digest: `missing:${brandId}`, gates: fail };
  }
  try {
    const files: Record<string, string | null> = {};
    for (const name of [
      "brand.yaml",
      "gate-rules.yaml",
      "strategy_weights.json",
      "design-tokens.json",
      "product-marketing.md",
    ]) {
      const file = path.join(brandDir, name);
      files[name] = fs.existsSync(file) ? sha256Text(fs.readFileSync(file, "utf8")) : null;
    }
    const effective = resolveEffectiveHarness(registryDir, tenantDir, brandDir);
    const gates = {
      image_generation: effective.capabilities.image_generation !== false,
      vlm_visual_qa: effective.capabilities.vlm_visual_qa !== false,
      step_budget_guard: effective.capabilities.step_budget_guard !== false,
    };
    return {
      digest: sha256Text(stableValue({ brandId, files, effective })),
      gates,
    };
  } catch {
    return { digest: `error:${brandId}`, gates: fail };
  }
}

function buildAssistantRouterContext(
  deps: ApiDeps,
  scope: ResolvedHarnessScope,
  facts: GatheredFacts,
  actor?: BotRouterActor | null,
): AssistantRouterContext {
  const assistantView = actor
    ? assistantModelViewFromResolution(actor.chat, botAuthoritySource(deps))
    : assistantModelViewFor(deps);
  const tenantDir = facts.tenantDir;
  let piBaseGates = { image_generation: false, vlm_visual_qa: false, step_budget_guard: false };
  let brandRulesDigest: string | null = null;
  if (tenantDir) {
    const source = digestBrandFacts(deps.registryDir, tenantDir, scope.brand);
    const targetBrand = scope.writeTarget?.brandId ?? null;
    const target = targetBrand
      ? digestBrandFacts(deps.registryDir, tenantDir, targetBrand)
      : null;
    // target-side gate 必須套用；source 與 target 取嚴（AND），任何缺失／解析失敗都 fail closed。
    const allBrandGates = [source, target].filter(
      (item): item is NonNullable<typeof item> => item !== null,
    );
    if (source.gates && allBrandGates.every((item) => item.gates)) {
      piBaseGates = {
        image_generation: allBrandGates.every((item) => item.gates!.image_generation),
        vlm_visual_qa: allBrandGates.every((item) => item.gates!.vlm_visual_qa),
        step_budget_guard: allBrandGates.every((item) => item.gates!.step_budget_guard),
      };
    } else {
      piBaseGates = { image_generation: false, vlm_visual_qa: false, step_budget_guard: false };
    }
    brandRulesDigest = sha256Text(
      stableValue({
        source: source.digest,
        target: target?.digest ?? null,
      }),
    );
  }

  let adapterId: string | null = null;
  let adapterOperationList: string[] = [];
  let adapterModel: string | null = null;
  try {
    if (deps.assetImageAdapter) {
      adapterId = deps.assetImageAdapter.name;
      adapterOperationList = Array.isArray(deps.assetImageAdapter.capabilities.operations)
        ? [...deps.assetImageAdapter.capabilities.operations]
        : ["text_to_image"];
    } else {
      const config = loadMktConfig(deps.configPath);
      adapterId = pickString((config as unknown as Record<string, unknown>).image_adapter) ?? null;
      adapterModel = pickString((config as unknown as Record<string, unknown>).image_model) ?? null;
      if (adapterId) {
        const adapter = resolveImageAdapter({ config, env: {} });
        adapterOperationList = Array.isArray(adapter.capabilities.operations)
          ? [...adapter.capabilities.operations]
          : ["text_to_image"];
      }
    }
  } catch {
    adapterId = null;
    adapterOperationList = [];
    adapterModel = null;
  }
  return {
    // Phase 2A（flag on）：vision gate 直接來自同一個 ResolvedBotModel(chat).capabilities。
    assistant_vision: actor
      ? actor.chat.available && actor.chat.model.capabilities.includes("vision")
      : assistantView.configured && assistantView.vision_ready === true,
    adapter_operations: adapterOperationList,
    pi_base_gates: piBaseGates,
    brand_rules_digest: brandRulesDigest,
    assistant_model_digest: actor
      ? actor.router_bot.resolved_model_digest.chat
      : assistantView.configured
        ? `${assistantView.provider}/${assistantView.model}/${assistantView.thinking ?? "off"}/${assistantView.vision_ready === true ? "vision" : "text"}`
        : null,
    adapter_id: adapterId,
    extra_facts_digest: sha256Text(
      stableValue({
        adapterId,
        adapterModel,
        adapterOperations: adapterOperationList,
      }),
    ),
  };
}

function readRequestedProfileId(source: Record<string, unknown>): string | null {
  return pickString(source.harnessProfileId, source.harness_profile_id, source.profileId) ?? null;
}

function resolveRouteForRequest(
  deps: ApiDeps,
  scope: ResolvedHarnessScope,
  facts: GatheredFacts,
  requestedProfileId: string | null,
  actor?: BotRouterActor | null,
): AssistantResolvedRoute {
  try {
    return resolveAssistantHarnessRoute({
      scope,
      registry: assistantRegistryFor(deps),
      requestedProfileId,
      context: buildAssistantRouterContext(deps, scope, facts, actor),
      ...(actor ? { bot: actor.router_bot } : {}),
    });
  } catch (error) {
    if (error instanceof AssistantHarnessRouterError) {
      throw apiError(error.statusCode, error.message, error.code);
    }
    throw error;
  }
}

function routeScopeView(
  scope: ResolvedHarnessScope,
  route: AssistantResolvedRoute,
): ResolvedHarnessScope {
  return {
    ...scope,
    allowedTools: route.tools,
    allowedProposalKinds: route.proposal_kinds,
    advisoryOnly: route.advisory_only,
  };
}

function profileSummaries(
  deps: ApiDeps,
  scope: ResolvedHarnessScope,
  actor?: BotRouterActor | null,
) {
  const enforceBot = Boolean(actor && actor.actor_class !== "legacy_workspace");
  const allAvailable = availableAssistantProfiles(scope, assistantRegistryFor(deps));
  // A15 / P1-5：bot profiles 保序，auto 選序與 available_profiles 都跟隨 bot 宣告順序。
  const ordered = enforceBot
    ? actor!.bot.config.profiles
        .map((id) => allAvailable.find((profile) => profile.id === id))
        .filter((profile): profile is NonNullable<typeof profile> => Boolean(profile))
    : allAvailable;
  return ordered.map((profile) => ({
    id: profile.id,
    name: profile.name,
    description: profile.description,
    profile_revision: profile.profile_revision,
    priority: profile.priority,
  }));
}

function resolveScopeForRequest(
  deps: ApiDeps,
  input: HarnessScopeInput,
  actorClass?: "orchestrator" | "role" | "workspace" | "workspace-assistant" | "legacy_workspace",
): { scope: ResolvedHarnessScope; facts: GatheredFacts } {
  const facts = gatherScopeFacts(deps, input);
  const roleRef = input.roleIntent?.trim() ?? facts.stage?.role ?? null;
  const scope = resolveHarnessScope(input, facts, {
    roleIsChecker: roleRef ? roleRef.startsWith("reviewers/") : false,
    configDefaultModelAlias: configDefaultModelAlias(deps),
    a2aEnabled: isA2AEnabled(deps),
    ...(actorClass ? { actorClass } : {}),
  });
  return { scope, facts };
}

function computeContextKey(scope: ResolvedHarnessScope, facts: GatheredFacts): string {
  const fingerprint = facts.campaignState?.updated_at ?? null;
  return sha256Text(buildContextKeyMaterial(scope, fingerprint));
}

// ── v2 snapshot ──────────────────────────────────────────────────────

const VIRTUAL_ROLE_NAMES: Record<string, string> = {
  "visual-production": "視覺渲染執行器",
  "asset-indexer": "素材入庫執行器",
};

/** 視覺工作區（SSOT §9.3）：助理需要看圖／檢視成品。 */
const VISUAL_SCOPE_STAGE_IDS = new Set(["S4_CREATIVE", "S5_PRODUCTION"]);
const VISUAL_SCOPE_ROLE_IDS = new Set([
  "art-director",
  "video-director",
  "visual-production",
  "asset-indexer",
]);

function isVisualScope(scope: ResolvedHarnessScope): boolean {
  return (
    (scope.stageId !== null && VISUAL_SCOPE_STAGE_IDS.has(scope.stageId)) ||
    (scope.roleId !== null && VISUAL_SCOPE_ROLE_IDS.has(scope.roleId))
  );
}

function providerCenterOptionsFor(deps: ApiDeps) {
  return {
    ...(deps.configPath ? { configPath: deps.configPath } : {}),
    ...(deps.credentialsPath ? { credentialsPath: deps.credentialsPath } : {}),
    ...(deps.modelCatalogCachePath
      ? { modelCatalogCachePath: deps.modelCatalogCachePath }
      : {}),
    ...(deps.providerCenterEnv ? { env: deps.providerCenterEnv } : {}),
  };
}

/** AI 工作區助理模型檢視（獨立全域 binding；SSOT §9.3）。 */
function assistantModelViewFor(deps: ApiDeps): HarnessAssistantModelView {
  let centerView: AssistantModelBindingView | undefined;
  try {
    centerView = buildProviderCenterSnapshot(providerCenterOptionsFor(deps)).assistant_model;
  } catch {
    centerView = undefined;
  }
  if (!centerView || !centerView.configured) {
    const peeked = (() => {
      try {
        return peekAssistantModelBinding(loadMktConfig(deps.configPath));
      } catch {
        return undefined;
      }
    })();
    return {
      provider: peeked?.provider ?? "",
      model: peeked?.model ?? "",
      thinking: peeked?.thinking ?? "off",
      configured: false,
      credential_ready: false,
      vision_ready: false,
      capabilities: [],
      missing_reason:
        "尚未設定 AI 工作區助理模型（assistant_model）；請至「設定 → 模型與供應商 → AI 工作區助理模型」選擇模型。",
      authority_source: "legacy_authority",
    };
  }
  const view: HarnessAssistantModelView = {
    provider: centerView.provider,
    model: centerView.model,
    thinking: centerView.thinking,
    configured: true,
    credential_ready: centerView.credential_ready,
    vision_ready: centerView.vision_ready,
    capabilities: centerView.capabilities,
    authority_source: "legacy_authority",
  };
  if (!centerView.credential_ready) {
    view.missing_reason = `助理模型 ${centerView.provider}/${centerView.model} 的 API 金鑰未就緒；請先於設定中心儲存金鑰。`;
  }
  return view;
}

/** Phase 2A（flag on）：把 ResolvedBotModel(chat) 投影到 legacy HarnessAssistantModelView（保留舊欄位）。 */
function botAuthoritySource(deps: ApiDeps): "legacy_authority" | "bot_store" {
  return isBotCutoverActive(deps.tenantsRoot) ? "bot_store" : "legacy_authority";
}

function assistantModelViewFromResolution(
  resolution: BotModelResolution,
  authoritySource: "legacy_authority" | "bot_store" = "legacy_authority",
): HarnessAssistantModelView {
  if (!resolution.available) {
    return {
      provider: "",
      model: "",
      thinking: "off",
      configured: false,
      credential_ready: false,
      vision_ready: false,
      capabilities: [],
      missing_reason: resolution.message,
      authority_source: authoritySource,
    };
  }
  const model = resolution.model;
  const view: HarnessAssistantModelView = {
    provider: model.provider,
    model: model.model,
    thinking: model.thinking,
    configured: true,
    credential_ready: model.credential_ready,
    vision_ready: model.capabilities.includes("vision"),
    capabilities: model.capabilities as unknown as HarnessAssistantModelView["capabilities"],
    bot_id: model.bot_id,
    purpose: "chat",
    model_source: model.model_source,
    resolved_model_digest: model.resolved_model_digest,
    authority_source: authoritySource,
  };
  if (!model.credential_ready) {
    view.missing_reason = `bot「${model.bot_id}」的模型 ${model.provider}/${model.model} 的 API 金鑰未就緒；請先於設定中心儲存金鑰。`;
  }
  return view;
}

/** 由 query 解析 HarnessScopeInput（context / capabilities 共用；保持舊 v2 query 別名）。 */
function parseScopeInputFromQuery(query: Record<string, string | undefined>): HarnessScopeInput {
  const input: HarnessScopeInput = {
    tenant: typeof query.tenant === "string" ? query.tenant : "",
    page: requireString(query.page, "page"),
  };
  const brand = pickString(query.brand);
  if (brand) input.brand = brand;
  const campaignId = pickString(query.campaignId, query.campId);
  if (campaignId) input.campaignId = campaignId;
  const stageId = pickString(query.stageId, query.stage_id);
  if (stageId) input.stageId = stageId;
  const roleIntent = pickString(query.roleIntent, query.role_id, query.roleId);
  if (roleIntent) input.roleIntent = roleIntent;
  const workflowId = pickString(query.workflowId, query.pipelineId);
  if (workflowId) input.workflowId = workflowId;
  const mode = pickString(query.mode);
  if (mode) input.mode = mode;
  const assetId = pickString(query.assetId, query.asset_id);
  if (assetId) input.assetId = assetId;
  const queryWriteTarget = readWriteTarget({
    tenant: pickString(query.writeTargetTenant, query.write_target_tenant),
    brand: pickString(query.writeTargetBrand, query.write_target_brand),
    campaignId: pickString(query.writeTargetCampaignId, query.write_target_campaign_id),
  });
  if (queryWriteTarget) input.writeTarget = queryWriteTarget;
  return input;
}

function botRouterApiError(error: BotRouterError): never {
  throw apiError(error.statusCode, error.message, error.code, {
    ...(error.detailCode ? { detail_code: error.detailCode } : {}),
  });
}

interface BotPresence {
  present: boolean;
  value: unknown;
}

/** 只有明確出現 botId 欄位才算 explicit bot-aware 路徑；欄位缺省 = legacy v2 映射。 */
function readBotIdPresence(source: Record<string, unknown> | Record<string, string | undefined>): BotPresence {
  const record = source as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(record, "botId")) {
    return { present: true, value: record.botId };
  }
  if (Object.prototype.hasOwnProperty.call(record, "bot_id")) {
    return { present: true, value: record.bot_id };
  }
  return { present: false, value: undefined };
}

/**
 * proposal §5.1(3)：新 bot API 的無 role_ref bot（workspace-assistant / orchestrator）
 * 只能在 Layer 0 允許 workspace actor 的頁面運作（deny-first allowlist）。
 * legacy_workspace 映射不套此限制（§5.1(6)，保留舊 v2 頁面資格）。
 */
const BOT_WORKSPACE_SINGLETON_ALLOWED_PAGES = new Set(["home", "workflow", "setup"]);

interface PreparedBotRouterRequest {
  scope: ResolvedHarnessScope;
  facts: GatheredFacts;
  actor: BotRouterActor;
}

/**
 * Phase 2A（flag on）請求前置：
 * 1. 解析 bot（explicit botId 或 legacy workspace-assistant 映射）；未知／不可用 fail closed。
 * 2. proposal §5.1：role bot 的 canonical role 由 server 從 bot 推導；client roleIntent 不一致 → 409。
 * 3. 解析 scope 後再檢查 stage role / singleton 頁面資格（BOT_ROLE_SCOPE_MISMATCH）。
 * 4. 以同一個 ResolvedBotModel 解析 chat/execute/review/a2a_summary 與 digests。
 */
function prepareBotRouterRequest(
  deps: ApiDeps,
  input: HarnessScopeInput,
  presence: BotPresence,
): PreparedBotRouterRequest {
  const explicit = presence.present;
  if (explicit) {
    if (typeof presence.value !== "string" || presence.value.trim() === "") {
      throw apiError(400, "bot-aware 路徑必須提供非空 botId", "INVALID_BOT_ID");
    }
  }
  const preFacts = gatherScopeFacts(deps, input);
  // setup 頁可無 tenant：tenant 為空字串時不得把 tenantsRoot 當成 tenantDir（否則會誤驗 projection / drift）。
  const tenantDir = input.tenant && input.tenant.trim() ? (preFacts.tenantDir ?? null) : null;
  let target;
  try {
    target = resolveBotRouterTarget({
      registryDir: deps.registryDir,
      tenantDir,
      botId: presence.value,
      legacy: !explicit,
      ...(deps.configPath ? { configPath: deps.configPath } : {}),
    });
  } catch (error) {
    if (error instanceof BotRouterError) botRouterApiError(error);
    throw error;
  }
  if (explicit) {
    const bot = target.bot;
    if (bot.kind === "role") {
      if (!bot.role_ref) {
        throw apiError(409, `bot「${bot.id}」缺少 canonical role_ref。`, "BOT_UNAVAILABLE");
      }
      if (input.roleIntent && input.roleIntent.trim() && input.roleIntent.trim() !== bot.role_ref) {
        throw apiError(
          409,
          `bot「${bot.id}」的 canonical role 是 ${bot.role_ref}，與 roleIntent=${input.roleIntent} 不一致（BOT_ROLE_SCOPE_MISMATCH）。`,
          "BOT_ROLE_SCOPE_MISMATCH",
        );
      }
      // server 由 bot 推導 canonical role intent；不使用 client 猜測。
      input.roleIntent = bot.role_ref;
    } else if (input.roleIntent && input.roleIntent.trim()) {
      throw apiError(
        409,
        `bot「${bot.id}」沒有 canonical role，不可帶 roleIntent=${input.roleIntent}（BOT_ROLE_SCOPE_MISMATCH）。`,
        "BOT_ROLE_SCOPE_MISMATCH",
      );
    }
  }
  let resolved: ReturnType<typeof resolveScopeForRequest>;
  try {
    resolved = resolveScopeForRequest(
      deps,
      input,
      target.bot.kind === "orchestrator" ? "orchestrator" : undefined,
    );
  } catch (error) {
    if (error instanceof ScopeResolutionError) {
      throw apiError(error.statusCode, error.message, error.code);
    }
    throw error;
  }
  const { scope, facts } = resolved;
  if (explicit) {
    const bot = target.bot;
    if (bot.kind === "role") {
      if (scope.stageId && facts.stage?.role && facts.stage.role !== bot.role_ref) {
        throw apiError(
          409,
          `stage ${scope.stageId} 的 role 是 ${facts.stage.role}，與 bot「${bot.id}」的 canonical role ${bot.role_ref} 不一致（BOT_ROLE_SCOPE_MISMATCH）。`,
          "BOT_ROLE_SCOPE_MISMATCH",
        );
      }
      if (scope.roleId && scope.roleId !== bot.role_ref) {
        throw apiError(
          409,
          `scope 解析出的角色 ${scope.roleId} 與 bot「${bot.id}」的 canonical role ${bot.role_ref} 不一致（BOT_ROLE_SCOPE_MISMATCH）。`,
          "BOT_ROLE_SCOPE_MISMATCH",
        );
      }
    } else {
      if (!BOT_WORKSPACE_SINGLETON_ALLOWED_PAGES.has(scope.page)) {
        throw apiError(
          409,
          `bot「${bot.id}」沒有 role_ref，只允許在 home / workflow / setup 運作（目前 page=${scope.page}；BOT_ROLE_SCOPE_MISMATCH）。`,
          "BOT_ROLE_SCOPE_MISMATCH",
        );
      }
      if (scope.actorType === "role") {
        throw apiError(
          409,
          `bot「${bot.id}」沒有 role_ref，但 scope 解析為角色 ${scope.roleId ?? "-"}（BOT_ROLE_SCOPE_MISMATCH）。`,
          "BOT_ROLE_SCOPE_MISMATCH",
        );
      }
    }
  }
  const providerSnapshot = buildProviderCenterSnapshot(providerCenterOptionsFor(deps));
  const budgetState = readBotBudgetGuardState({
    bot: target.bot,
    tenantDir: facts.tenantDir ?? null,
  });
  let actor: BotRouterActor;
  const scopeTenantDir = scope.tenant ? (facts.tenantDir ?? null) : null;
  try {
    actor = buildBotRouterActor({
      target,
      tenant: scope.tenant,
      tenantDir: scopeTenantDir,
      registryDir: deps.registryDir,
      scope: {
        tenant: scope.tenant,
        brand: scope.brand,
        campaignId: scope.campaignId,
        stageId: scope.stageId,
        roleId: scope.roleId,
        mode: scope.mode,
        page: scope.page,
        scopeKey: scope.scopeKey,
      },
      scopeActorType: scope.actorType,
      providerOptions: providerCenterOptionsFor(deps),
      providerSnapshot,
      budgetState,
    });
  } catch (error) {
    if (error instanceof BotRouterError) botRouterApiError(error);
    throw error;
  }
  return { scope, facts, actor };
}

function roleExecutionViewFromResolution(
  roleId: string | null,
  resolution: BotModelResolution,
  botId?: string,
  authoritySource: "legacy_authority" | "bot_store" = "legacy_authority",
): { execution: HarnessRoleExecutionModel; warnings: string[] } {
  if (resolution.available) {
    const model = resolution.model;
    return {
      execution: {
        role_id: roleId,
        provider: model.provider,
        model: model.model,
        thinking: model.thinking,
        resolved: `${model.provider}/${model.model}`,
        source: "role_binding",
        model_source: model.model_source,
        bot_id: model.bot_id,
        authority_source: authoritySource,
      },
      warnings: [],
    };
  }
  // proposal §12.1：unavailable 時 legacy 欄位保留目前選定 binding 的名義投影 + warning；
  // 實際執行（headless／responder）仍 fail closed，不得拿顯示投影去執行。
  if (resolution.nominal_binding) {
    const nominal = resolution.nominal_binding;
    return {
      execution: {
        role_id: roleId,
        provider: nominal.provider,
        model: nominal.model,
        thinking: nominal.thinking,
        resolved: `${nominal.provider}/${nominal.model}`,
        source: "role_binding",
        ...(resolution.model_source ? { model_source: resolution.model_source } : {}),
        ...(botId ? { bot_id: botId } : {}),
        authority_source: authoritySource,
      },
      warnings: [resolution.message],
    };
  }
  return {
    execution: {
      role_id: roleId,
      provider: null,
      model: null,
      resolved: null,
      source: "none",
      authority_source: authoritySource,
    },
    warnings: [resolution.message],
  };
}

/**
 * Phase 2A（flag on）的「角色執行模型」：
 * - explicit role bot：沿用同一個 actor 的 scoped execute/review ResolvedBotModel。
 * - legacy_workspace：actor 已解析 scope 對應 role bot 的 execute/review（proposal §12.1）。
 * - virtual executor：維持舊 alias fallback（不偽造 bot model binding，§4.2(5)）。
 */
function roleExecutionModelForBot(
  deps: ApiDeps,
  scope: ResolvedHarnessScope,
  facts: GatheredFacts,
  actor: BotRouterActor,
): { execution: HarnessRoleExecutionModel | null; warnings: string[] } {
  if (scope.actorType === "virtual") {
    return roleExecutionModelFor(deps, scope, facts);
  }
  if (scope.actorType !== "role" || !scope.roleId || !facts.tenantDir) {
    return { execution: null, warnings: [] };
  }
  const scoped: BotRouterScopedRole | null =
    actor.scoped_role && actor.scoped_role.role_ref === scope.roleId ? actor.scoped_role : null;
  if (!scoped) {
    return {
      execution: { role_id: scope.roleId, provider: null, model: null, resolved: null, source: "none" },
      warnings: [`角色執行模型：找不到 scope 角色 ${scope.roleId} 的 bot 執行綁定。`],
    };
  }
  const purpose = scope.roleId.startsWith("reviewers/") ? "review" : "execute";
  return roleExecutionViewFromResolution(
    scope.roleId,
    purpose === "review" ? scoped.review : scoped.execute,
    scoped.bot_id,
    botAuthoritySource(deps),
  );
}

/**
 * Phase 2A（flag on）harness v2 chat usage 歸屬：同一 ResolvedBotModel + bot digests。
 * 未知成本保持 NULL（cost_unknown=1），不寫 0。
 */
function recordHarnessChatUsage(
  deps: ApiDeps,
  actor: BotRouterActor,
  scope: ResolvedHarnessScope,
  usage: unknown,
): void {
  const model = actor.chat.available ? actor.chat.model : null;
  if (!model || !scope.tenant) return;
  const tenantDir = path.join(deps.tenantsRoot, scope.tenant);
  if (!fs.existsSync(path.join(tenantDir, "tenant.yaml"))) return;
  const readNumber = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  const record = isPlainObject(usage) ? usage : {};
  const estimatedUsd = readNumber(record.estimated_usd);
  const db = CatalogDb.open(tenantDir);
  try {
    db.recordUsage({
      timestamp: new Date().toISOString(),
      campaign_id: scope.campaignId,
      task_id: null,
      role_id: roleIdProjectionForBot(actor.bot),
      provider: model.provider,
      model: model.model,
      input_tokens: readNumber(record.input_tokens) ?? 0,
      cached_tokens: readNumber(record.cached_tokens) ?? 0,
      output_tokens: readNumber(record.output_tokens) ?? 0,
      media_units: readNumber(record.media_units) ?? 0,
      estimated_usd: estimatedUsd ?? null,
      cost_unknown: estimatedUsd === undefined,
      actor_type: actor.bot.kind === "orchestrator" ? "orchestrator" : "bot",
      actor_id: actor.bot_id,
      bot_id: actor.bot_id,
      bot_revision: actor.bot.bot_revision,
      effective_bot_digest: actor.bot.effective_bot_digest,
      resolved_model_digest: model.resolved_model_digest,
      project_config_digest: model.project_config_digest,
      role_execution_context_digest: actor.role_execution_context_digest,
      policy_digest: actor.policy_digest,
      purpose: "chat",
      model_source: model.model_source,
      conversation_id: null,
      request_id: null,
      call_index: 1,
    });
  } finally {
    db.close();
  }
}

/** 此 scope 的「角色執行模型」：角色 → 明確 model_binding；virtual → stage/pipeline alias fallback。 */
function roleExecutionModelFor(
  deps: ApiDeps,
  scope: ResolvedHarnessScope,
  facts: GatheredFacts,
): { execution: HarnessRoleExecutionModel | null; warnings: string[] } {
  const warnings: string[] = [];
  if (scope.actorType === "virtual") {
    const source: HarnessRoleExecutionModel["source"] =
      scope.model.source === "stage"
        ? "stage_alias"
        : scope.model.source === "pipeline"
          ? "pipeline_alias"
          : scope.model.source === "config"
            ? "config_alias"
            : "none";
    return {
      execution: {
        role_id: scope.roleId,
        provider: null,
        model: null,
        resolved:
          source === "none" ? null : `alias:${scope.model.resolved}`,
        source,
      },
      warnings,
    };
  }
  if (scope.actorType !== "role" || !scope.roleId || !facts.tenantDir) {
    return { execution: null, warnings };
  }
  let profile: Record<string, unknown> = {};
  try {
    profile = loadEffectiveRoleProfile(deps.registryDir, scope.roleId, facts.tenantDir)
      .profile as unknown as Record<string, unknown>;
  } catch {
    warnings.push(`角色執行模型：找不到角色 profile（${scope.roleId}）。`);
    return {
      execution: { role_id: scope.roleId, provider: null, model: null, resolved: null, source: "none" },
      warnings,
    };
  }
  const binding = normalizeModelBinding(profile.model_binding);
  if (!binding) {
    warnings.push(
      `角色「${scope.roleId}」尚未設定明確模型綁定（model_binding）；請至 Team 角色設定選擇模型（不再跟隨全域模型）。`,
    );
    return {
      execution: { role_id: scope.roleId, provider: null, model: null, resolved: null, source: "none" },
      warnings,
    };
  }
  return {
    execution: {
      role_id: scope.roleId,
      provider: binding.provider,
      model: binding.model,
      ...(binding.thinking ? { thinking: binding.thinking } : {}),
      resolved: `${binding.provider}/${binding.model}`,
      source: "role_binding",
      authority_source: "legacy_authority",
    },
    warnings,
  };
}

function buildV2Snapshot(
  deps: ApiDeps,
  scope: ResolvedHarnessScope,
  facts: GatheredFacts,
  route?: AssistantResolvedRoute,
  actor?: BotRouterActor | null,
): HarnessSnapshotV2 {
  const brandDir =
    scope.brand && facts.tenantDir
      ? path.join(facts.tenantDir, "brands", scope.brand)
      : null;
  let roleName = "工作區助理";
  let activeSkills: string[] = [];
  let profile: Record<string, unknown> = {};
  if (scope.actorType === "role" && scope.roleId && facts.tenantDir) {
    try {
      profile = loadEffectiveRoleProfile(deps.registryDir, scope.roleId, facts.tenantDir).profile as unknown as Record<string, unknown>;
      roleName = pickString(profile.display_name, profile.name, profile.id) ?? scope.roleId;
      activeSkills = stringArray(profile.skills);
    } catch {
      roleName = scope.roleId;
    }
  } else if (scope.actorType === "virtual") {
    roleName = scope.roleId ? (VIRTUAL_ROLE_NAMES[scope.roleId] ?? `虛擬執行器（${scope.roleId}）`) : "虛擬執行器";
  } else if (scope.page === "setup") {
    roleName = "系統設定助理";
  } else if (scope.page === "assets") {
    roleName = "素材庫助理";
  }
  const lockedTruths =
    brandDir && scope.brand
      ? collectLockedTruths(deps, { tenant: scope.tenant, brand: scope.brand, brandDir, campId: scope.campaignId ?? undefined })
      : [];
  const hardBoundaries = brandDir ? collectHardBoundaries(brandDir, profile) : ["不得捏造未查證事實或對外承諾"];
  let activeHarnessPreset: string | undefined;
  let harnessScope: "engine" | "tenant" | "brand" | "campaign" | undefined;
  let enabledCapabilities: string[] | undefined;
  if (brandDir) {
    try {
      const effective = resolveEffectiveHarness(deps.registryDir, facts.tenantDir!, brandDir);
      activeHarnessPreset = effective.preset_id;
      harnessScope = effective.source_scope;
      enabledCapabilities = Object.entries(effective.capabilities)
        .filter(([, enabled]) => enabled === true)
        .map(([id]) => id);
    } catch {
      // harness 設定無效時不阻擋 snapshot
    }
  }
  const roleExecution = actor
    ? roleExecutionModelForBot(deps, scope, facts, actor)
    : roleExecutionModelFor(deps, scope, facts);
  const assistantView = actor
    ? assistantModelViewFromResolution(actor.chat, botAuthoritySource(deps))
    : assistantModelViewFor(deps);
  const assistantWarnings: string[] = [];
  if (!assistantView.configured) {
    assistantWarnings.push(
      assistantView.missing_reason ??
        "尚未設定 AI 工作區助理模型（assistant_model）。",
    );
  } else if (!assistantView.credential_ready) {
    assistantWarnings.push(
      assistantView.missing_reason ?? "助理模型 API 金鑰未就緒。",
    );
  }
  if (
    isVisualScope(scope) &&
    assistantView.configured &&
    !assistantView.vision_ready
  ) {
    assistantWarnings.push(
      "目前助理模型不支援視覺，無法檢視圖片成品；請改用具 vision 能力的模型（SSOT §9.3）。",
    );
  }
  return {
    role_id: scope.roleId,
    role_name: roleName,
    actor_type: scope.actorType,
    page: scope.page,
    stage_id: scope.stageId,
    model: scope.model,
    role_execution_model: roleExecution.execution,
    assistant_model: assistantView,
    assistant_warnings: assistantWarnings,
    model_warnings: roleExecution.warnings,
    locked_truths: lockedTruths,
    hard_boundaries: hardBoundaries,
    active_skills: activeSkills,
    ...(activeHarnessPreset ? { active_harness_preset: activeHarnessPreset } : {}),
    ...(harnessScope ? { harness_scope: harnessScope } : {}),
    ...(enabledCapabilities ? { enabled_capabilities: enabledCapabilities } : {}),
    allowed_tools: route?.tools ?? scope.allowedTools,
    allowed_proposal_kinds: route?.proposal_kinds ?? scope.allowedProposalKinds,
    available_actions: route ? [...route.proposal_kinds] : scope.availableActions,
    advisory_only: route?.advisory_only ?? scope.advisoryOnly,
    quick_prompts: quickPromptsForScope({
      ...scope,
      allowedProposalKinds: route?.proposal_kinds ?? scope.allowedProposalKinds,
    }),
  };
}

// ── strict DTO ───────────────────────────────────────────────────────

function requireScopeVersion(body: Record<string, unknown>): void {
  if (body.scopeVersion !== 2) {
    throw apiError(400, "scopeVersion 必須為 2", "INVALID_BODY");
  }
}

function requireSourceScope(body: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainObject(body.sourceScope)) {
    throw apiError(400, "sourceScope 必填（物件）", "INVALID_BODY");
  }
  const sourceScope = body.sourceScope;
  if (typeof sourceScope.scopeKey !== "string" || !sourceScope.scopeKey) {
    throw apiError(400, "sourceScope.scopeKey 必填", "INVALID_BODY");
  }
  return sourceScope;
}

function readWriteTarget(raw: unknown): HarnessWriteTargetInput | undefined {
  if (!isPlainObject(raw)) return undefined;
  const tenant = pickString(raw.tenant, raw.tenantId, raw.tenant_id);
  const brand = pickString(raw.brand, raw.brandId, raw.brand_id);
  const campaignId = pickString(raw.campaignId, raw.campaign_id, raw.campId);
  if (!tenant && !brand && !campaignId) return undefined;
  return {
    ...(tenant ? { tenant } : {}),
    ...(brand ? { brand } : {}),
    ...(campaignId ? { campaignId } : {}),
  };
}

function readScopeInput(body: Record<string, unknown>): HarnessScopeInput {
  const input: HarnessScopeInput = {
    tenant: typeof body.tenant === "string" ? body.tenant : "",
    page: requireString(body.page, "page"),
  };
  const brand = pickString(body.brand);
  if (brand) input.brand = brand;
  const campaignId = pickString(body.campaignId, body.campId);
  if (campaignId) input.campaignId = campaignId;
  const stageId = pickString(body.stageId, body.stage_id);
  if (stageId) input.stageId = stageId;
  const roleIntent = pickString(body.roleIntent, body.role_id, body.roleId);
  if (roleIntent) input.roleIntent = roleIntent;
  const workflowId = pickString(body.workflowId, body.pipelineId);
  if (workflowId) input.workflowId = workflowId;
  const mode = pickString(body.mode);
  if (mode) input.mode = mode;
  const assetId = pickString(body.assetId, body.asset_id);
  if (assetId) input.assetId = assetId;
  const writeTarget = readWriteTarget(body.writeTarget);
  if (writeTarget) input.writeTarget = writeTarget;
  return input;
}

function assertScopeMatchesSource(
  scope: ResolvedHarnessScope,
  sourceScope: Record<string, unknown>,
): void {
  if (sourceScope.scopeKey !== scope.scopeKey) {
    throw apiError(409, "sourceScope 與 server 重新解析的 scope 不符", "SCOPE_MISMATCH");
  }
}

function assertContextKeyFresh(
  body: Record<string, unknown>,
  expectedKey: string,
): void {
  const provided = pickString(body.contextKey, body.context_key);
  if (provided && provided !== expectedKey) {
    throw apiError(409, "contextKey 已過期（stale context）", "STALE_CONTEXT");
  }
}

// ── per-kind payload schema（嚴格：unknown fields 拒絕）──────────────

const PAYLOAD_KEYS: Record<HarnessProposalKind, readonly string[]> = {
  backfill_market_gap: ["mental_gap"],
  backfill_pain_stakes: ["field", "entries"],
  backfill_objection: ["objection", "response"],
  normalize_creative_brief: ["creative_brief"],
  route_s3_traffic: ["hook", "reason"],
  update_s4_copy: ["path", "content", "expected_sha256"],
  run_stage_task: ["note"],
  install_skill: ["slug", "skill_md"],
  update_assistant_model: ["provider", "model", "thinking", "max_tokens", "expected_sha256"],
  update_role_model_binding: ["provider", "model", "thinking", "max_tokens", "expected_sha256"],
  dispatch_a2a_task: ["to_bot_id", "source_scope", "write_target", "handoff_brief", "requested_tools", "requested_proposal_kinds", "output_contract", "artifact_grants", "purpose", "budget", "ttl_sec", "parent_task_id", "expected_sha256"],
  revise_asset: ["asset_id", "version_id", "expected_sha256", "instructions", "width", "height", "cost_cap_usd", "currency"],
  regenerate_asset: ["asset_id", "version_id", "expected_sha256", "generator_spec", "width", "height", "variant_count", "max_generation_calls", "max_qa_calls", "cost_cap_usd", "currency"],
  create_asset_variant: ["asset_id", "version_id", "expected_sha256", "aspect_ratio", "width", "height", "instructions", "cost_cap_usd", "currency"],
  update_asset_metadata: ["asset_id", "version_id", "expected_sha256", "labels", "note", "links"],
};

const ASSET_PROPOSAL_KINDS = new Set<HarnessProposalKind>([
  "revise_asset",
  "regenerate_asset",
  "create_asset_variant",
  "update_asset_metadata",
]);

function isAssetProposalKind(kind: HarnessProposalKind): boolean {
  return ASSET_PROPOSAL_KINDS.has(kind);
}

function isAssetGenerationProposalKind(kind: HarnessProposalKind): boolean {
  return kind === "revise_asset" || kind === "regenerate_asset" || kind === "create_asset_variant";
}

/**
 * H1：付費資產提案的伺服器側成本上限（不信任模型自選）。
 * 未帶 cost_cap_usd 時補安全預設；任何提案不得超過伺服器硬上限。
 */
const ASSET_PROPOSAL_DEFAULT_COST_CAP_USD = ASSET_JOB_DEFAULT_COST_CAP_USD;
const ASSET_PROPOSAL_MAX_COST_CAP_USD = ASSET_JOB_MAX_COST_CAP_USD;

function sanitizeAssetMetadataText(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .trim();
}

function readA2ATaskMaxCostUsd(task: A2ATaskRow): number | null {
  try {
    const parsed = JSON.parse(task.budget_json) as Record<string, unknown>;
    const max = Number(parsed.max_cost_usd);
    return Number.isFinite(max) && max > 0 ? max : null;
  } catch {
    return null;
  }
}

/**
 * 資產 target 的 server-side 綁定：模型只能提議修改內容，asset／version／sha 必須由 canonical scope 核對。
 * 明確 scope 不一致一律 fail closed，不接受模型自選 asset identity。
 */
function fillAssetProposalPayload(
  scope: ResolvedHarnessScope,
  kind: HarnessProposalKind,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (!isAssetProposalKind(kind)) return payload;
  if (scope.page !== "assets") {
    throw apiError(409, "asset proposal 只能在 page=assets 使用", "INVALID_SCOPE");
  }
  const source = scope.sourceScope;
  if (!source?.assetId || !source.versionId || !source.sha256) {
    throw apiError(409, "asset scope 缺少 assetId／versionId／sha256，請先選取資產", "ASSET_TARGET_REQUIRED");
  }
  if (
    !scope.writeTarget ||
    scope.writeTarget.tenantId !== scope.tenant ||
    scope.writeTarget.brandId !== (scope.brand ?? "") ||
    scope.writeTarget.campaignId !== (scope.campaignId ?? "")
  ) {
    throw apiError(409, "asset write target 與 source asset scope 不一致", "CROSS_TARGET_UNSUPPORTED");
  }
  const suppliedAssetId =
    payload.asset_id === undefined || payload.asset_id === null ? null : String(payload.asset_id).trim();
  if (suppliedAssetId && suppliedAssetId !== source.assetId) {
    throw apiError(409, "proposal payload asset_id 與目前 scope asset 不一致", "ASSET_TARGET_MISMATCH");
  }
  const suppliedVersionId =
    payload.version_id === undefined || payload.version_id === null ? null : String(payload.version_id).trim();
  if (suppliedVersionId && suppliedVersionId !== source.versionId) {
    throw apiError(409, "proposal payload version_id 與目前 source version 不一致", "STALE_ASSET_VERSION");
  }
  const suppliedSha =
    payload.expected_sha256 === undefined || payload.expected_sha256 === null
      ? null
      : String(payload.expected_sha256).trim().toLowerCase();
  if (suppliedSha && suppliedSha !== source.sha256.toLowerCase()) {
    throw apiError(409, "proposal payload expected_sha256 與目前 source version 不一致", "STALE_ASSET_VERSION");
  }
  const next: Record<string, unknown> = {
    ...payload,
    asset_id: source.assetId,
    version_id: source.versionId,
    expected_sha256: source.sha256,
  };
  if (isAssetGenerationProposalKind(kind)) {
    const rawCap = next.cost_cap_usd;
    if (rawCap === undefined || rawCap === null || rawCap === "") {
      next.cost_cap_usd = ASSET_PROPOSAL_DEFAULT_COST_CAP_USD;
    }
  } else if (kind === "update_asset_metadata") {
    if (typeof next.note === "string") next.note = sanitizeAssetMetadataText(next.note);
    if (Array.isArray(next.labels)) {
      next.labels = next.labels.map((label) =>
        typeof label === "string" ? sanitizeAssetMetadataText(label) : label,
      );
    }
  }
  return next;
}

const ARTIFACT_BY_KIND: Partial<Record<HarnessProposalKind, readonly string[]>> = {
  backfill_market_gap: ["02a_macro_market.json"],
  backfill_pain_stakes: ["02b_positioning.json"],
  backfill_objection: ["02b_positioning.json"],
  normalize_creative_brief: ["03_campaign_plan.json"],
  route_s3_traffic: ["03_campaign_plan.json"],
  update_s4_copy: ["04_copy_bundle.json"],
};

function requirePayload(kind: HarnessProposalKind, payload: unknown): Record<string, unknown> {
  if (!isPlainObject(payload)) {
    throw apiError(400, `${kind} 需要 payload 物件`, "INVALID_BODY");
  }
  const allowed = PAYLOAD_KEYS[kind];
  if (!allowed) {
    throw apiError(400, `不支援的 proposal.kind：${kind}`, "INVALID_BODY");
  }
  for (const key of Object.keys(payload)) {
    if (!allowed.includes(key)) {
      throw apiError(400, `${kind} payload 含未知欄位：${key}`, "UNKNOWN_FIELD");
    }
  }
  const size = JSON.stringify(payload).length;
  if (size > MAX_PAYLOAD_JSON_CHARS) {
    throw apiError(400, `${kind} payload 超過大小上限`, "PAYLOAD_TOO_LARGE");
  }
  return payload;
}

function requireRelDraftPath(raw: unknown): string {
  const value = pickString(raw);
  if (!value) throw apiError(400, "update_s4_copy 需要 path（drafts/*.md）", "INVALID_BODY");
  const normalized = value.replace(/\\/g, "/");
  if (
    normalized.startsWith("/") ||
    normalized.includes("\u0000") ||
    normalized.split("/").some((seg) => seg === ".." || seg === ".") ||
    !normalized.startsWith("drafts/") ||
    !normalized.endsWith(".md")
  ) {
    throw apiError(400, `草稿路徑不合法：${value}`, "PATH_TRAVERSAL");
  }
  return normalized;
}

function validateAssetIdentityPayload(payload: Record<string, unknown>): void {
  const assetId = pickString(payload.asset_id);
  const versionId = pickString(payload.version_id);
  const sha = pickString(payload.expected_sha256);
  if (!assetId || !versionId) {
    throw apiError(400, "asset proposal 需要 asset_id 與 version_id", "INVALID_BODY");
  }
  if (!sha || !/^[0-9a-f]{64}$/i.test(sha)) {
    throw apiError(400, "asset proposal expected_sha256 必須是 64 位 hex", "INVALID_BODY");
  }
}

function validateAssetDimensionPayload(payload: Record<string, unknown>): void {
  for (const [key, label] of [["width", "width"], ["height", "height"]] as const) {
    const raw = payload[key];
    if (raw === undefined || raw === null || raw === "") continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 64 || n > 4096) {
      throw apiError(400, `${label} 需為 64–4096 整數`, "INVALID_BODY");
    }
  }
  const cost = Number(payload.cost_cap_usd);
  if (!Number.isFinite(cost) || cost <= 0) {
    throw apiError(400, "cost_cap_usd 需為正數", "INVALID_BODY");
  }
  if (cost > ASSET_PROPOSAL_MAX_COST_CAP_USD) {
    throw apiError(
      400,
      `cost_cap_usd 超過伺服器上限 ${ASSET_PROPOSAL_MAX_COST_CAP_USD}`,
      "ASSET_COST_CAP_EXCEEDS_SERVER_MAX",
    );
  }
  const currency = pickString(payload.currency);
  if (currency && !/^[A-Z]{3}$/.test(currency.toUpperCase())) {
    throw apiError(400, "currency 需為 3 碼幣別", "INVALID_BODY");
  }
}

function validateKindPayload(kind: HarnessProposalKind, payload: Record<string, unknown>): void {
  switch (kind) {
    case "backfill_market_gap": {
      const gap = payload.mental_gap;
      if (typeof gap !== "string" && !isPlainObject(gap)) {
        throw apiError(400, "backfill_market_gap 需要 mental_gap（字串或物件）", "INVALID_BODY");
      }
      if (typeof gap === "string" && (gap.trim().length === 0 || gap.length > 4000)) {
        throw apiError(400, "mental_gap 字串長度需為 1–4000", "INVALID_BODY");
      }
      return;
    }
    case "backfill_pain_stakes": {
      const field = pickString(payload.field);
      if (field !== "trigger_scenes" && field !== "cost_of_inaction" && field !== "top_objections") {
        throw apiError(400, "backfill_pain_stakes field 需為 trigger_scenes / cost_of_inaction / top_objections", "INVALID_BODY");
      }
      if (!Array.isArray(payload.entries) || payload.entries.length === 0 || payload.entries.length > 50) {
        throw apiError(400, "backfill_pain_stakes entries 需為 1–50 筆陣列", "INVALID_BODY");
      }
      for (const entry of payload.entries) {
        if (!isPlainObject(entry) && typeof entry !== "string") {
          throw apiError(400, "entries 項目需為物件或字串", "INVALID_BODY");
        }
      }
      return;
    }
    case "backfill_objection": {
      const objection = pickString(payload.objection);
      if (!objection) throw apiError(400, "backfill_objection 需要 objection 字串", "INVALID_BODY");
      if (objection.length > 4000) throw apiError(400, "objection 超過 4000 字元", "INVALID_BODY");
      const response = pickString(payload.response);
      if (response && response.length > 4000) throw apiError(400, "response 超過 4000 字元", "INVALID_BODY");
      return;
    }
    case "normalize_creative_brief": {
      if (!isPlainObject(payload.creative_brief)) {
        throw apiError(400, "normalize_creative_brief 需要 creative_brief 物件", "INVALID_BODY");
      }
      return;
    }
    case "route_s3_traffic": {
      const hook = pickString(payload.hook);
      if (!hook) throw apiError(400, "route_s3_traffic 需要 hook 字串", "INVALID_BODY");
      if (hook.length > 2000) throw apiError(400, "hook 超過 2000 字元", "INVALID_BODY");
      return;
    }
    case "update_s4_copy": {
      requireRelDraftPath(payload.path);
      if (typeof payload.content !== "string" || payload.content.length === 0 || payload.content.length > MAX_COPY_CHARS) {
        throw apiError(400, `update_s4_copy content 需為 1–${MAX_COPY_CHARS} 字元`, "INVALID_BODY");
      }
      const expected = pickString(payload.expected_sha256);
      if (expected && !/^[0-9a-f]{64}$/i.test(expected)) {
        throw apiError(400, "expected_sha256 需為 64 位 hex", "INVALID_BODY");
      }
      return;
    }
    case "run_stage_task": {
      if (payload.note !== undefined && payload.note !== null && typeof payload.note !== "string") {
        throw apiError(400, "note 必須是字串", "INVALID_BODY");
      }
      if (typeof payload.note === "string" && payload.note.length > 2000) {
        throw apiError(400, "note 超過 2000 字元", "INVALID_BODY");
      }
      return;
    }
    case "update_assistant_model":
    case "update_role_model_binding": {
      const binding = normalizeModelBinding({
        provider: payload.provider,
        model: payload.model,
        thinking: payload.thinking,
        max_tokens: payload.max_tokens,
      });
      if (!binding) throw apiError(400, `${kind} 需要非空 provider 與 model`, "INVALID_MODEL_BINDING");
      const expected = pickString(payload.expected_sha256);
      if (expected && !/^[0-9a-f]{64}$/i.test(expected)) {
        throw apiError(400, "expected_sha256 需為 64 位 hex", "INVALID_BODY");
      }
      return;
    }
    case "dispatch_a2a_task": {
      const contract = validateA2ADispatchPayload(payload);
      if (!contract.ok) {
        throw apiError(400, contract.issue.message, contract.issue.code);
      }
      return;
    }
    case "install_skill": {
      const slug = pickString(payload.slug);
      if (!slug) throw apiError(400, "install_skill 需要 slug", "INVALID_BODY");
      safeSkillSlug(slug);
      const md = pickString(payload.skill_md);
      if (!md) throw apiError(400, "install_skill 需要 skill_md", "INVALID_BODY");
      if (md.length > MAX_SKILL_MD_CHARS) {
        throw apiError(400, `skill_md 超過 ${MAX_SKILL_MD_CHARS} 字元`, "PAYLOAD_TOO_LARGE");
      }
      if (!/^---\s*\n[\s\S]*?^name\s*:/m.test(md)) {
        throw apiError(400, "skill_md 需含 frontmatter（---\\nname: ...）", "INVALID_BODY");
      }
      return;
    }
    case "revise_asset":
    case "regenerate_asset":
    case "create_asset_variant": {
      validateAssetIdentityPayload(payload);
      validateAssetDimensionPayload(payload);
      if (kind === "revise_asset" || kind === "create_asset_variant") {
        const instructions = pickString(payload.instructions);
        if (!instructions) {
          throw apiError(400, `${kind} 需要 instructions`, "INVALID_BODY");
        }
        if (instructions.length > 4000) {
          throw apiError(400, "instructions 超過 4000 字元", "INVALID_BODY");
        }
      }
      if (kind === "create_asset_variant") {
        const aspectRatio = pickString(payload.aspect_ratio);
        if (aspectRatio && aspectRatio.length > 32) {
          throw apiError(400, "aspect_ratio 過長", "INVALID_BODY");
        }
      }
      if (kind === "regenerate_asset") {
        if (payload.generator_spec !== undefined && payload.generator_spec !== null && !isPlainObject(payload.generator_spec)) {
          throw apiError(400, "generator_spec 必須是物件", "INVALID_BODY");
        }
        const variantCount = payload.variant_count;
        if (variantCount !== undefined && variantCount !== null && variantCount !== "") {
          const n = Number(variantCount);
          if (!Number.isInteger(n) || n < 1 || n > 4) {
            throw apiError(400, "variant_count 需為 1–4", "INVALID_BODY");
          }
        }
        const maxGen = payload.max_generation_calls;
        if (maxGen !== undefined && maxGen !== null && maxGen !== "") {
          const n = Number(maxGen);
          if (!Number.isInteger(n) || n < 1 || n > 6) {
            throw apiError(400, "max_generation_calls 需為 1–6", "INVALID_BODY");
          }
        }
        const maxQa = payload.max_qa_calls;
        if (maxQa !== undefined && maxQa !== null && maxQa !== "") {
          const n = Number(maxQa);
          if (!Number.isInteger(n) || n < 1 || n > 10) {
            throw apiError(400, "max_qa_calls 需為 1–10", "INVALID_BODY");
          }
        }
      }
      return;
    }
    case "update_asset_metadata": {
      validateAssetIdentityPayload(payload);
      if (payload.links !== undefined && payload.links !== null) {
        throw apiError(
          400,
          "update_asset_metadata 目前只支援 note／labels；links 尚未支援",
          "ASSET_METADATA_FIELD_UNSUPPORTED",
        );
      }
      const note = payload.note;
      if (note !== undefined && note !== null && typeof note !== "string") {
        throw apiError(400, "note 必須是字串", "INVALID_BODY");
      }
      if (typeof note === "string" && note.length > 4000) {
        throw apiError(400, "note 超過 4000 字元", "INVALID_BODY");
      }
      if (payload.labels !== undefined && payload.labels !== null) {
        if (
          !Array.isArray(payload.labels) ||
          payload.labels.length > 50 ||
          payload.labels.some((label) => typeof label !== "string" || label.length > 100)
        ) {
          throw apiError(400, "labels 需為最多 50 個、每個 100 字元內的字串", "INVALID_BODY");
        }
      }
      if (
        (note === undefined || note === null || note === "") &&
        (payload.labels === undefined || payload.labels === null || (Array.isArray(payload.labels) && payload.labels.length === 0))
      ) {
        throw apiError(400, "update_asset_metadata 需要 note 或 labels", "INVALID_BODY");
      }
      return;
    }
    default:
      throw apiError(400, `不支援的 proposal.kind：${kind}`, "INVALID_BODY");
  }
}

// ── target 建構與驗證 ────────────────────────────────────────────────

const CAMPAIGN_KINDS: readonly HarnessProposalKind[] = [
  "backfill_market_gap",
  "backfill_pain_stakes",
  "backfill_objection",
  "normalize_creative_brief",
  "route_s3_traffic",
  "update_s4_copy",
];

function buildTargetForScope(
  scope: ResolvedHarnessScope,
  kind: HarnessProposalKind,
  payload: Record<string, unknown>,
  actor?: BotRouterActor | null,
): HarnessProposalTargetV2 {
  if (kind === "dispatch_a2a_task") {
    if (!actor || actor.actor_class !== "orchestrator") {
      throw apiError(403, "dispatch_a2a_task 只能由 orchestrator 提出", "PROPOSAL_NOT_ALLOWED");
    }
    const toBotId = pickString(payload.to_bot_id);
    if (!toBotId) throw apiError(400, "dispatch_a2a_task 需要 to_bot_id", "INVALID_BODY");
    return {
      kind: "a2a_task",
      tenant: scope.tenant,
      fromBotId: "orchestrator",
      toBotId,
    };
  }
  if (isAssetProposalKind(kind)) {
    if (scope.page !== "assets" || scope.roleId !== "art-director" || scope.mode !== "collab") {
      throw apiError(403, "asset proposal 只允許 assets 頁 art-director／collab", "PROPOSAL_NOT_ALLOWED");
    }
    if (!scope.sourceScope?.assetId) {
      throw apiError(409, "asset proposal 需要已解析的 assetId", "ASSET_TARGET_REQUIRED");
    }
    const assetId = Number(scope.sourceScope.assetId);
    if (!Number.isInteger(assetId) || assetId <= 0) {
      throw apiError(400, "assetId 不合法", "INVALID_BODY");
    }
    if (
      !scope.writeTarget ||
      scope.writeTarget.tenantId !== scope.tenant ||
      scope.writeTarget.brandId !== (scope.brand ?? "") ||
      scope.writeTarget.campaignId !== (scope.campaignId ?? "")
    ) {
      throw apiError(409, "asset write target 與 source asset scope 不一致", "CROSS_TARGET_UNSUPPORTED");
    }
    return {
      kind: "asset_action",
      tenant: scope.tenant,
      brand: scope.brand ?? "",
      campaignId: scope.campaignId ?? null,
      assetId,
      roleId: scope.roleId,
      mode: scope.mode,
      proposalKind: kind as "revise_asset" | "regenerate_asset" | "create_asset_variant" | "update_asset_metadata",
      operation: kind,
    };
  }
  if (kind === "update_assistant_model") {
    return { kind: "assistant_model" };
  }
  if (kind === "update_role_model_binding") {
    if (!scope.roleId) {
      throw apiError(400, "update_role_model_binding 需要已解析角色（team 頁 + roleIntent）", "ROLE_REQUIRED");
    }
    return { kind: "tenant_role_model", tenant: scope.tenant, roleId: scope.roleId };
  }
  if (kind === "install_skill") {
    if (!scope.roleId) {
      throw apiError(400, "install_skill 需要已解析角色（team 頁 + roleIntent）", "ROLE_REQUIRED");
    }
    const slug = safeSkillSlug(pickString(payload.slug) ?? "scoped-ai-skill");
    return {
      kind: "tenant_role_skill",
      tenant: scope.tenant,
      roleId: scope.roleId,
      slug,
      skillPath: `overrides/skills/${slug}/SKILL.md`,
    };
  }
  if (kind === "run_stage_task") {
    if (scope.page !== "verify" && scope.page !== "campaign") {
      throw apiError(403, "run_stage_task 只允許在 Verify／專案關卡頁執行角色自己的關卡", "PROPOSAL_NOT_ALLOWED");
    }
    if (!scope.brand || !scope.campaignId || !scope.stageId || !scope.roleId) {
      throw apiError(409, "run_stage_task 需要 campaign-scoped context（campaignId + stage + role）", "CROSS_SCOPE");
    }
    if (!canRoleRunStageTask(scope.stageId, scope.roleId)) {
      throw apiError(409, "此角色不能在目前關卡執行任務", "STAGE_ROLE_MISMATCH");
    }
    return {
      kind: "campaign_stage",
      tenant: scope.tenant,
      brand: scope.brand,
      campaignId: scope.campaignId,
      stageId: scope.stageId,
      roleId: scope.roleId,
    };
  }
  if (!CAMPAIGN_KINDS.includes(kind)) {
    throw apiError(400, `不支援的 proposal.kind：${kind}`, "INVALID_BODY");
  }
  if (!scope.brand || !scope.campaignId || !scope.stageId || !scope.roleId) {
    throw apiError(409, `${kind} 需要 campaign-scoped context（campaignId + stage + role）`, "CROSS_SCOPE");
  }
  const artifacts = ARTIFACT_BY_KIND[kind];
  const target: HarnessProposalTargetV2 = {
    kind: "campaign_artifact",
    tenant: scope.tenant,
    brand: scope.brand,
    campaignId: scope.campaignId,
    stageId: scope.stageId,
    roleId: scope.roleId,
    artifact: kind === "update_s4_copy" ? "04_copy_bundle.json" : (artifacts?.[0] ?? ""),
  };
  if (kind === "update_s4_copy") {
    target.path = requireRelDraftPath(payload.path);
  }
  return target;
}

function roleExistsForTenant(deps: ApiDeps, tenant: string, roleId: string): boolean {
  const tenantDir = path.join(deps.tenantsRoot, tenant);
  return fs.existsSync(path.join(tenantDir, "tenant.yaml")) && roleExists(deps, tenantDir, roleId);
}

function validateTargetAgainstScope(
  deps: ApiDeps,
  scope: ResolvedHarnessScope,
  kind: HarnessProposalKind,
  target: Record<string, unknown>,
): HarnessProposalTargetV2 {
  if (target.kind === "asset_action") {
    if (!isAssetProposalKind(kind)) {
      throw apiError(400, "asset_action target 只適用於 asset proposal", "INVALID_BODY");
    }
    if (scope.page !== "assets" || scope.roleId !== "art-director" || scope.mode !== "collab") {
      throw apiError(403, "asset proposal 只允許 assets 頁 art-director／collab", "PROPOSAL_NOT_ALLOWED");
    }
    const scopeAssetId = Number(scope.sourceScope?.assetId ?? "");
    if (!Number.isInteger(scopeAssetId) || scopeAssetId <= 0) {
      throw apiError(409, "scope 缺少已解析 assetId", "ASSET_TARGET_REQUIRED");
    }
    const targetAssetId = Number(target.assetId);
    if (target.tenant !== scope.tenant) throw apiError(409, "target.tenant 與 scope 不符", "CROSS_SCOPE");
    if (target.brand !== (scope.brand ?? "")) throw apiError(409, "target.brand 與 scope 不符", "CROSS_SCOPE");
    if ((target.campaignId ?? null) !== (scope.campaignId ?? null)) {
      throw apiError(409, "target.campaignId 與 scope 不符", "CROSS_SCOPE");
    }
    if (targetAssetId !== scopeAssetId) {
      throw apiError(409, "target.assetId 與 scope asset 不符", "ASSET_TARGET_MISMATCH");
    }
    if (target.roleId !== scope.roleId || target.mode !== scope.mode) {
      throw apiError(409, "target role／mode 與 scope 不符", "CROSS_SCOPE");
    }
    if (target.proposalKind !== kind || target.operation !== kind) {
      throw apiError(400, "asset target proposalKind／operation 不合法", "INVALID_BODY");
    }
    if (
      !scope.writeTarget ||
      scope.writeTarget.tenantId !== scope.tenant ||
      scope.writeTarget.brandId !== (scope.brand ?? "") ||
      scope.writeTarget.campaignId !== (scope.campaignId ?? "")
    ) {
      throw apiError(409, "asset write target 與 source asset scope 不一致", "CROSS_TARGET_UNSUPPORTED");
    }
    return {
      kind: "asset_action",
      tenant: scope.tenant,
      brand: scope.brand ?? "",
      campaignId: scope.campaignId ?? null,
      assetId: scopeAssetId,
      roleId: scope.roleId,
      mode: scope.mode,
      proposalKind: kind as "revise_asset" | "regenerate_asset" | "create_asset_variant" | "update_asset_metadata",
      operation: kind,
    };
  }
  if (target.kind === "assistant_model") {
    if (kind !== "update_assistant_model") {
      throw apiError(400, "assistant_model target 只適用於 update_assistant_model", "INVALID_BODY");
    }
    return { kind: "assistant_model" };
  }
  if (target.kind === "tenant_role_model") {
    if (kind !== "update_role_model_binding") {
      throw apiError(400, "tenant_role_model target 只適用於 update_role_model_binding", "INVALID_BODY");
    }
    if (target.tenant !== scope.tenant) throw apiError(409, "target.tenant 與 scope 不符", "CROSS_SCOPE");
    if (target.roleId !== scope.roleId) throw apiError(409, "target.roleId 與 scope 角色不符", "CROSS_SCOPE");
    if (!scope.roleId || !roleExistsForTenant(deps, scope.tenant, scope.roleId)) {
      throw apiError(404, `找不到角色：${scope.roleId ?? ""}`, "NOT_FOUND");
    }
    return { kind: "tenant_role_model", tenant: scope.tenant, roleId: scope.roleId };
  }
  if (target.kind === "tenant_role_skill") {
    if (kind !== "install_skill") {
      throw apiError(400, "tenant_role_skill target 只適用於 install_skill", "INVALID_BODY");
    }
    if (target.tenant !== scope.tenant) throw apiError(409, "target.tenant 與 scope 不符", "CROSS_SCOPE");
    if (target.roleId !== scope.roleId) throw apiError(409, "target.roleId 與 scope 角色不符", "CROSS_SCOPE");
    const rawSlug = pickString(target.slug);
    if (!rawSlug) throw apiError(400, "target.slug 必填", "INVALID_BODY");
    const slug = safeSkillSlug(rawSlug);
    const expectedPath = `overrides/skills/${slug}/SKILL.md`;
    const skillPath = pickString(target.skillPath);
    if (!skillPath || skillPath.replace(/\\/g, "/") !== expectedPath) {
      throw apiError(400, `skillPath 不合法（需為 ${expectedPath}）`, "PATH_TRAVERSAL");
    }
    if (scope.roleId && !roleExistsForTenant(deps, scope.tenant, scope.roleId)) {
      throw apiError(404, `找不到角色：${scope.roleId}`, "NOT_FOUND");
    }
    return { kind: "tenant_role_skill", tenant: scope.tenant, roleId: scope.roleId ?? "", slug, skillPath: expectedPath };
  }
  if (target.kind === "campaign_stage") {
    if (kind !== "run_stage_task") {
      throw apiError(400, "campaign_stage target 只適用於 run_stage_task", "INVALID_BODY");
    }
    if (target.tenant !== scope.tenant) throw apiError(409, "target.tenant 與 scope 不符", "CROSS_SCOPE");
    if (target.brand !== scope.brand) throw apiError(409, "target.brand 與 scope 不符", "CROSS_SCOPE");
    if (target.campaignId !== scope.campaignId) throw apiError(409, "target.campaignId 與 scope 不符", "CROSS_SCOPE");
    if (target.stageId !== scope.stageId) throw apiError(409, "target.stageId 與 scope 不符", "CROSS_SCOPE");
    if (target.roleId !== scope.roleId) throw apiError(409, "target.roleId 與 scope 角色不符", "CROSS_SCOPE");
    if (!canRoleRunStageTask(scope.stageId, scope.roleId)) {
      throw apiError(409, "此角色不能在目前關卡執行任務", "STAGE_ROLE_MISMATCH");
    }
    if (!scope.roleId || !roleExistsForTenant(deps, scope.tenant, scope.roleId)) {
      throw apiError(404, `找不到角色：${scope.roleId ?? ""}`, "NOT_FOUND");
    }
    return {
      kind: "campaign_stage",
      tenant: scope.tenant,
      brand: scope.brand ?? "",
      campaignId: scope.campaignId ?? "",
      stageId: scope.stageId!,
      roleId: scope.roleId ?? "",
    };
  }
  if (target.kind === "campaign_artifact") {
    if (!CAMPAIGN_KINDS.includes(kind)) {
      throw apiError(400, "campaign_artifact target 不適用於 install_skill", "INVALID_BODY");
    }
    if (target.tenant !== scope.tenant) throw apiError(409, "target.tenant 與 scope 不符", "CROSS_SCOPE");
    if (target.brand !== scope.brand) throw apiError(409, "target.brand 與 scope 不符", "CROSS_SCOPE");
    if (target.campaignId !== scope.campaignId) throw apiError(409, "target.campaignId 與 scope 不符（跨 campaign 套用被拒）", "CROSS_SCOPE");
    if (target.stageId !== scope.stageId) throw apiError(409, "target.stageId 與 scope 不符", "CROSS_SCOPE");
    if (target.roleId !== scope.roleId) throw apiError(409, "target.roleId 與 scope 角色不符", "CROSS_SCOPE");
    const artifacts = ARTIFACT_BY_KIND[kind] ?? [];
    if (!artifacts.includes(String(target.artifact))) {
      throw apiError(400, `${kind} 的 artifact 必須為 ${artifacts.join(" / ")}`, "INVALID_BODY");
    }
    const result: HarnessProposalTargetV2 = {
      kind: "campaign_artifact",
      tenant: scope.tenant,
      brand: scope.brand ?? "",
      campaignId: scope.campaignId ?? "",
      stageId: scope.stageId!,
      roleId: scope.roleId ?? "",
      artifact: String(target.artifact),
    };
    if (kind === "update_s4_copy") {
      result.path = requireRelDraftPath(target.path);
    }
    return result;
  }
  throw apiError(400, "target.kind 必須為 tenant_role_skill 或 campaign_artifact", "INVALID_BODY");
}

// ── confirmation（人類確認完整內容/diff）───────────────────────────

function buildConfirmation(
  deps: ApiDeps,
  scope: ResolvedHarnessScope,
  kind: HarnessProposalKind,
  target: HarnessProposalTargetV2,
  payload: Record<string, unknown>,
  recipientSnapshot?: A2ARecipientSnapshot | null,
): HarnessProposalConfirmationV2 {
  if (target.kind === "assistant_model" || target.kind === "tenant_role_model") {
    const binding = normalizeModelBinding({
      provider: payload.provider,
      model: payload.model,
      thinking: payload.thinking,
      max_tokens: payload.max_tokens,
    });
    if (!binding) throw apiError(400, `${kind} 需要非空 provider 與 model`, "INVALID_MODEL_BINDING");
    const snapshot = buildProviderCenterSnapshot(providerCenterOptionsFor(deps));
    const enabled = snapshot.enabled_llm_models.some(
      (model) => model.provider === binding.provider && model.model === binding.model,
    );
    if (!enabled) {
      throw apiError(400, `模型尚未在供應商設定中啟用：${binding.provider}/${binding.model}`, "MODEL_NOT_ENABLED");
    }
    if (target.kind === "assistant_model") {
      let current = snapshot.assistant_model.configured
        ? {
            provider: snapshot.assistant_model.provider,
            model: snapshot.assistant_model.model,
            thinking: snapshot.assistant_model.thinking,
            ...(snapshot.assistant_model.max_tokens !== undefined
              ? { max_tokens: snapshot.assistant_model.max_tokens }
              : {}),
          }
        : null;
      if (isBotCutoverActive(deps.tenantsRoot)) {
        // Phase 2C cutover 後：before 值來自信任的 workspace-assistant bot store（不假裝舊 config 值）。
        const entry = loadBotEntry({
          registryDir: deps.registryDir,
          tenantDir: path.join(deps.tenantsRoot, scope.tenant),
          botId: "workspace-assistant",
        });
        const bindingNow = entry && entry.available ? entry.bot.config.model_binding : null;
        current = bindingNow
          ? {
              provider: bindingNow.provider,
              model: bindingNow.model,
              thinking: bindingNow.thinking ?? "off",
              ...(bindingNow.max_tokens !== undefined ? { max_tokens: bindingNow.max_tokens } : {}),
            }
          : null;
      }
      return {
        type: "json_preview",
        targetLabel: "AI 工作區助理模型",
        beforeJson: current,
        afterJson: binding,
      };
    }
    const state = readTenantRoleModelState(deps, target.tenant, target.roleId);
    return {
      type: "json_preview",
      targetLabel: `角色模型：${state.displayName}（tenant=${target.tenant} / role=${target.roleId}）`,
      beforeJson: state.binding ?? null,
      afterJson: binding,
    };
  }
  if (target.kind === "tenant_role_skill") {
    return {
      type: "full_content",
      targetLabel: `tenant=${target.tenant} / role=${target.roleId} / slug=${target.slug} → ${target.skillPath}`,
      after: pickString(payload.skill_md) ?? "",
    };
  }
  if (target.kind === "asset_action") {
    const previewTenantDir = path.join(deps.tenantsRoot, target.tenant);
    let asset: ReturnType<CatalogDb["getAssetById"]> = null;
    let currentVersion: ReturnType<CatalogDb["getCurrentAssetVersion"]> = null;
    const db = CatalogDb.open(previewTenantDir);
    try {
      asset = db.getAssetById(target.assetId);
      currentVersion = db.getCurrentAssetVersion(target.assetId);
    } finally {
      db.close();
    }
    if (!asset || !currentVersion) {
      throw apiError(404, `找不到或無權限的資產：${target.assetId}`, "NOT_FOUND");
    }
    const operationLabel =
      target.proposalKind === "revise_asset"
        ? "修改資產"
        : target.proposalKind === "regenerate_asset"
          ? "重新生成資產"
          : target.proposalKind === "create_asset_variant"
            ? "建立資產變體"
            : "更新資產資訊";
    const previewBody = buildAssetActionBodyFromProposal({
      tenant: target.tenant,
      sourceScope: scope.sourceScope as unknown as Record<string, unknown>,
      writeTarget: (scope.writeTarget ?? null) as Record<string, unknown> | null,
      target,
      payload,
    });
    const effectiveBody = withSavedRegenerateSpec(previewBody, {
      operation: target.operation,
      currentVersion,
    });
    const effectivePrompt =
      pickString(effectiveBody.prompt, effectiveBody.instructions) ?? null;
    const effectiveWidth = Number.isInteger(Number(effectiveBody.width))
      ? Number(effectiveBody.width)
      : currentVersion.width ?? 1024;
    const effectiveHeight = Number.isInteger(Number(effectiveBody.height))
      ? Number(effectiveBody.height)
      : currentVersion.height ?? 1024;
    const effectiveAspectRatio =
      pickString(effectiveBody.aspectRatio, effectiveBody.aspect_ratio) ??
      currentVersion.aspect_ratio ??
      null;
    const effectiveVariantCount = Math.max(1, Number(effectiveBody.variantCount ?? 1));
    const effectiveMaxGenerationCalls = Math.max(
      effectiveVariantCount,
      Number(effectiveBody.maxGenerationCalls ?? effectiveVariantCount),
    );
    const effectiveMaxQaCalls = Math.max(1, Number(effectiveBody.maxQaCalls ?? 1));
    let previewAdapterId: string | null = null;
    if (target.proposalKind !== "update_asset_metadata") {
      try {
        previewAdapterId = resolveAssetActionAdapter(deps).name;
      } catch {
        previewAdapterId = null;
      }
    }
    return {
      type: "json_preview",
      targetLabel: `${operationLabel}：${path.basename(asset.file_path)}`,
      beforeJson: {
        asset_id: asset.id,
        brand_id: asset.brand_id,
        campaign_id: asset.campaign_id,
        file_path: asset.file_path,
        media_type: asset.media_type,
        status: asset.status,
        current_version_id: currentVersion.version_id,
        current_version_number: currentVersion.version_number,
        current_sha256: currentVersion.sha256,
        width: currentVersion.width,
        height: currentVersion.height,
      },
      afterJson: {
        operation: target.operation,
        proposal_kind: target.proposalKind,
        asset_id: target.assetId,
        version_id: pickString(payload.version_id) ?? currentVersion.version_id,
        expected_sha256: pickString(payload.expected_sha256) ?? currentVersion.sha256,
        instructions: effectivePrompt,
        width: effectiveWidth,
        height: effectiveHeight,
        aspect_ratio: effectiveAspectRatio,
        variant_count: effectiveVariantCount,
        max_generation_calls: effectiveMaxGenerationCalls,
        max_qa_calls: effectiveMaxQaCalls,
        cost_cap_usd: effectiveBody.costCapUsd ?? null,
        currency: pickString(effectiveBody.currency) ?? "USD",
        note: payload.note ?? null,
        labels: payload.labels ?? null,
        adapter_id: previewAdapterId,
      },
    };
  }
  if (target.kind === "a2a_task") {
    let previewHop = 1;
    const previewTenantDir = path.join(deps.tenantsRoot, scope.tenant);
    const parentTaskId =
      typeof payload.parent_task_id === "string" && payload.parent_task_id.trim()
        ? payload.parent_task_id.trim()
        : null;
    let previewDb: CatalogDb | null = null;
    if (fs.existsSync(path.join(previewTenantDir, "assets", "catalog.db"))) {
      try {
        previewDb = CatalogDb.open(previewTenantDir);
      } catch {
        previewDb = null;
      }
    }
    let grants: Array<Record<string, unknown>> = [];
    try {
      if (parentTaskId && previewDb) {
        try {
          const parent = getA2ATaskById(previewDb.db, {
            taskId: parentTaskId,
            tenantId: scope.tenant,
          });
          if (parent) previewHop = parent.hop + 1;
        } catch {
          previewHop = 1;
        }
      }
      grants = Array.isArray(payload.artifact_grants)
        ? payload.artifact_grants.map((raw) => {
            const grant = isPlainObject(raw) ? raw : {};
            const kind = String(grant.kind ?? "artifact");
            const refId = String(grant.ref_id ?? "");
            let displayName = `${kind} ${refId}`.trim();
            let resolvedAsset: Record<string, unknown> | null = null;
            let previewNote =
              "無法在此預覽附件內容；確認即授權此 immutable ref 的版本與 hash（sha256 只作輔助）";
            if (kind === "asset_version" && previewDb && typeof grant.version_id === "string") {
              const assetRow = previewDb.db
                .prepare(
                  `SELECT v.version_id, v.asset_id, v.version_number, v.file_path, v.media_type,
                          v.width, v.height, v.sha256, v.status AS version_status,
                          a.brand_id, a.campaign_id, a.asset_type, a.status AS asset_status
                   FROM asset_versions v LEFT JOIN assets a ON a.id = v.asset_id
                   WHERE v.version_id = ?`,
                )
                .get(grant.version_id) as Record<string, unknown> | undefined;
              if (assetRow) {
                const assetId = String(assetRow.asset_id ?? "");
                const fileName = path.basename(String(assetRow.file_path ?? ""));
                const resolvedRefId = `asset:${assetId}`;
                const refMatches =
                  refId === resolvedRefId || refId === assetId;
                const shaMatches =
                  typeof grant.sha256 === "string" &&
                  String(assetRow.sha256 ?? "").toLowerCase() === grant.sha256.toLowerCase();
                resolvedAsset = {
                  asset_id: assetRow.asset_id ?? null,
                  asset_ref: resolvedRefId,
                  version_id: assetRow.version_id ?? null,
                  version_number: assetRow.version_number ?? null,
                  file_name: fileName || null,
                  media_type: assetRow.media_type ?? null,
                  width: assetRow.width ?? null,
                  height: assetRow.height ?? null,
                  brand_id: assetRow.brand_id ?? null,
                  campaign_id: assetRow.campaign_id ?? null,
                  asset_type: assetRow.asset_type ?? null,
                  asset_status: assetRow.asset_status ?? null,
                  version_status: assetRow.version_status ?? null,
                  sha256_matches: shaMatches,
                  ref_id_matches_asset: refMatches,
                };
                displayName = `資產版本 #${String(assetRow.version_number ?? "?")}：${fileName || resolvedRefId}（${resolvedRefId}）`;
                previewNote =
                  "已解析實際資產版本與檔名；內容仍需於 Assets 頁查看，確認即授權此 version_id 與 sha256。";
              } else {
                resolvedAsset = { resolution_error: "找不到此 asset version" };
                displayName = `找不到資產版本 ${String(grant.version_id)}`;
              }
            }
            return {
              ...grant,
              display_name: displayName,
              resolved_asset: resolvedAsset,
              content_preview_unavailable: true,
              content_preview_note: previewNote,
            };
          })
        : [];
    } finally {
      previewDb?.close();
    }
    return {
      type: "json_preview",
      targetLabel: `分派 A2A 任務：${target.fromBotId} → ${target.toBotId}`,
      afterJson: {
        from_bot_id: target.fromBotId,
        to_bot_id: target.toBotId,
        purpose: payload.purpose,
        source_scope: payload.source_scope ?? null,
        write_target: payload.write_target ?? null,
        handoff_brief: payload.handoff_brief,
        requested_tools: payload.requested_tools ?? [],
        requested_proposal_kinds: payload.requested_proposal_kinds ?? [],
        output_contract: payload.output_contract,
        artifact_grants: grants,
        artifact_grant_count: grants.length,
        budget: payload.budget ?? null,
        budget_enforcement_note:
          "budget.max_calls 由 server broker 強制上限；asset proposal job 另以 task budget.max_cost_usd 強制成本上限（其他非 asset A2A 任務 max_cost_usd 仍僅記錄與顯示）。",
        ttl_sec: payload.ttl_sec ?? null,
        parent_task_id: parentTaskId,
        hop: previewHop,
        recipient_snapshot: recipientSnapshot ?? null,
        grantor_note: "grantor 即此提案的確認者本人；不得由他人代理",
        grantor_grant_count: grants.length,
      },
    };
  }
  if (target.kind === "campaign_stage") {
    const campaignDir = campaignDirOf(deps, target.tenant, target.brand, target.campaignId);
    const statePath = path.join(campaignDir, "campaign_state.json");
    let stageStatus: string | null = null;
    try {
      const state = fs.existsSync(statePath)
        ? (JSON.parse(fs.readFileSync(statePath, "utf8")) as { stages?: Record<string, { status?: string }> })
        : null;
      stageStatus = state?.stages?.[target.stageId]?.status ?? null;
    } catch {
      stageStatus = null;
    }
    if (stageStatus === "approved" || stageStatus === "skipped") {
      throw apiError(409, `關卡 ${target.stageId} 已完成，無法再執行`, "STAGE_ALREADY_DONE");
    }
    if (stageStatus === "waiting_gate") {
      throw apiError(409, `關卡 ${target.stageId} 等待人工核准或退件，無法重跑`, "STAGE_WAITING_GATE");
    }
    return {
      type: "json_preview",
      targetLabel: `角色「${target.roleId}」執行關卡 ${target.stageId}`,
      beforeJson: stageStatus ? { stage_id: target.stageId, status: stageStatus } : null,
      afterJson: {
        action: "run_stage_task",
        stage_id: target.stageId,
        role_id: target.roleId,
        note: pickString(payload.note) ?? null,
      },
    };
  }
  const campaignDir = campaignDirOf(deps, target.tenant, target.brand, target.campaignId);
  const artifactPath = path.join(campaignDir, "artifacts", target.artifact);
  const readArtifact = (): Record<string, unknown> => {
    if (!fs.existsSync(artifactPath)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(artifactPath, "utf8")) as unknown;
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  const baseLabel = `campaign=${target.campaignId} / stage=${target.stageId} / role=${target.roleId} / ${target.artifact}`;
  switch (kind) {
    case "update_s4_copy": {
      const draftRel = (target as { path?: string }).path ?? "";
      const draftPath = path.join(campaignDir, draftRel);
      const before = fs.existsSync(draftPath) ? fs.readFileSync(draftPath, "utf8") : "";
      const after = String(payload.content ?? "");
      const diff = unifiedDiff(before, after) ?? `（diff 超出上限，顯示全文）\n${after}`;
      return {
        type: "unified_diff",
        targetLabel: `${baseLabel} / ${draftRel}`,
        before,
        after,
        diff,
      };
    }
    case "backfill_pain_stakes": {
      const artifact = readArtifact();
      const field = pickString(payload.field) ?? "";
      return {
        type: "entries",
        targetLabel: `${baseLabel} / ${field}`,
        entries: Array.isArray(payload.entries) ? payload.entries : [],
        beforeJson: artifact[field],
      };
    }
    case "backfill_objection": {
      const artifact = readArtifact();
      return {
        type: "entries",
        targetLabel: `${baseLabel} / top_objections`,
        entries: [
          {
            objection: pickString(payload.objection) ?? "",
            response: pickString(payload.response) ?? "",
            source: "harness",
          },
        ],
        beforeJson: artifact.top_objections,
      };
    }
    case "backfill_market_gap": {
      const artifact = readArtifact();
      return {
        type: "json_preview",
        targetLabel: `${baseLabel} / mental_gap`,
        beforeJson: artifact.mental_gap ?? null,
        afterJson: payload.mental_gap,
      };
    }
    case "normalize_creative_brief": {
      const artifact = readArtifact();
      const existing = artifact.creative_brief;
      const after = isPlainObject(existing)
        ? { ...existing, ...(payload.creative_brief as Record<string, unknown>) }
        : payload.creative_brief;
      return {
        type: "json_preview",
        targetLabel: `${baseLabel} / creative_brief`,
        beforeJson: existing ?? null,
        afterJson: after,
      };
    }
    case "route_s3_traffic":
    default: {
      const artifact = readArtifact();
      return {
        type: "json_preview",
        targetLabel: `${baseLabel} / hooks + S3 corrective ticket`,
        beforeJson: artifact.hooks ?? [],
        afterJson: {
          hook: pickString(payload.hook) ?? "",
          reason: pickString(payload.reason) ?? "",
        },
      };
    }
  }
}

// ── deterministic guard（v2；proposal 須過同一能力表）────────────────

function resolveDraftPathFromState(state: CampaignState | null | undefined): string {
  if (state) {
    const s3 = state.stages?.["S3_COPY"] as unknown as Record<string, unknown> | undefined;
    const outputs = Array.isArray(s3?.output_paths)
      ? (s3!.output_paths as unknown[]).filter(
          (item): item is string => typeof item === "string" && item.startsWith("drafts/") && item.endsWith(".md"),
        )
      : [];
    if (outputs.length === 1) return outputs[0];
  }
  return "drafts/copy_main.md";
}

interface GuardDecision {
  reply: string;
  guard?: boolean;
  kind?: HarnessProposalKind;
  payload?: Record<string, unknown>;
}

function deterministicGuardV2(
  message: string,
  scope: ResolvedHarnessScope,
  facts: GatheredFacts,
): GuardDecision | null {
  const trimmed = message.trim();
  if (!trimmed) return null;

  const imageEditRequest = /改圖|重畫|重做圖|換圖/.test(trimmed);
  const trafficWithVisual = /沒流量|沒有流量|流量.{0,4}(差|低|少|沒|不足)|沒曝光|沒有人看|無人看/.test(trimmed) && /畫|圖|素材|視覺/.test(trimmed);
  if (imageEditRequest || trafficWithVisual) {
    if (scope.page === "assets") {
      const canMutateAsset = scope.allowedProposalKinds.some(
        (kind) =>
          kind === "revise_asset" ||
          kind === "regenerate_asset" ||
          kind === "create_asset_variant",
      );
      if (canMutateAsset && !trafficWithVisual) {
        // Assets 的明確改圖需求交由 responder / Stage 4 執行流程處理，offline guard 不改寫成 S3。
        return null;
      }
      return {
        guard: true,
        reply:
          "目前這個 Assets scope 沒有可用的影像修改／生成能力（或缺少 image adapter / write target）。離線規則不會把改圖需求改寫成 S3 導流；請先確認資產、美術設計角色、協作模式與模型能力。",
      };
    }
    if (trafficWithVisual) {
      return {
        guard: true,
        reply:
          "先別急著重畫素材：若曝光或流量不足，問題多半在上游導流與受眾切角。已阻擋把問題錯怪到視覺下游，並提議回到 S3 補強導流切角。",
        kind: "route_s3_traffic",
        payload: {
          hook: `針對目前受眾重寫一組導流切角：${trimmed.slice(0, 80)}`,
          reason: trimmed,
        },
      };
    }
    return {
      guard: true,
      reply:
        "改圖需求應在 Assets + 美術設計的視覺資產工作區處理；目前這個工作範圍沒有影像修改工具，請切換到正確 scope，我不會把它改寫成 S3 導流。",
    };
  }
  if (/高級一點|質感好一點|高級感|更有質感|質感提升|大氣一點|再高級|高級|質感/.test(trimmed)) {
    return {
      guard: true,
      reply:
        "「高級一點」是模糊指令，已轉成可驗收的創意簡報：固定字數、留白比例、字體層級與定價質感規範，避免每人各自猜測。",
      kind: "normalize_creative_brief",
      payload: {
        creative_brief: {
          intent: "premium_quality",
          whitespace_ratio: ">= 35%",
          typography: {
            headline_px: "48-64",
            body_px: "18-22",
            hierarchy: "主標 / 副標 / 說明三層，最多兩種字重",
          },
          copy_length: { headline_chars: "10-16", body_chars: "80-160" },
          color_palette: "低飽和暖中性色，單一金屬色點綴",
          pricing_tone: "定價質感：價值錨定與材質證據優先，避免折扣感與促銷字眼",
          layout: "大留白、單一視覺焦點、清楚 CTA",
        },
      },
    };
  }
  if (/競品|聯名|99\s*元|99元|市場位移|市場缺口|對手/.test(trimmed)) {
    return {
      reply: "已辨識為競品／市場位移情報，建議回填 S1A 市場總監的競品心智空缺，供後續定位使用。",
      kind: "backfill_market_gap",
      payload: { mental_gap: trimmed },
    };
  }
  if (/買單觸發|觸發句|哪一句實話|點頭|決定試用/.test(trimmed)) {
    return {
      reply: "已辨識為買單觸發句情報，建議回填 S1B 定位的 top_objections（買單理由與抗拒拆彈）與情報庫。",
      kind: "backfill_pain_stakes",
      payload: {
        field: "top_objections",
        entries: [
          {
            objection: trimmed,
            response: "以此買單觸發句作為後續文案與銷售頁的具體對比素材。",
            source: "harness",
          },
        ],
      },
    };
  }
  if (/不解決|損失了什麼|機會成本|信任成本|真實代價|白白流失|流失了什麼/.test(trimmed)) {
    return {
      reply: "已辨識為不解決的代價情報，建議回填 S1B 定位的 cost_of_inaction 與情報庫。",
      kind: "backfill_pain_stakes",
      payload: {
        field: "cost_of_inaction",
        entries: [
          {
            loss_type: "機會與信任成本",
            what_user_loses: trimmed,
            concrete_consequence: trimmed,
            real_stakes_line: trimmed,
          },
        ],
      },
    };
  }
  if (/真實痛點場景|痛點瞬間|痛點場景|卡住|浪費時間|後悔|工作或生活瞬間/.test(trimmed)) {
    return {
      reply: "已辨識為真實痛點場景情報，建議回填 S1B 定位的 trigger_scenes 與情報庫。",
      kind: "backfill_pain_stakes",
      payload: {
        field: "trigger_scenes",
        entries: [
          {
            scene_id: `scene_${Date.now()}`,
            trigger_moment: trimmed,
            friction: trimmed,
            emotional_pain: trimmed,
            evidence_basis: "harness_intel",
          },
        ],
      },
    };
  }
  if (/抗拒|異議|阻力|太貴|不會用|不知道怎麼|私訊|擔心|不敢|疑慮/.test(trimmed)) {
    return {
      reply: "已辨識為客戶抗拒／私訊阻力，建議回填 S1B 抗拒點與拆彈邏輯。",
      kind: "backfill_objection",
      payload: {
        objection: trimmed,
        response: "在產品頁與文案前置具體拆彈證據，降低購買門檻。",
      },
    };
  }
  if (/技能|SKILL|skill/.test(trimmed)) {
    return {
      reply: "已辨識為建立技能指令，建議將此流程寫入租戶技能覆寫並掛載到角色。",
      kind: "install_skill",
      payload: {
        slug: "scoped-ai-skill",
        skill_md: `---\nname: scoped-ai-skill\ndescription: ${trimmed.slice(0, 120)}\n---\n\n# 租戶技能\n\n${trimmed}\n`,
      },
    };
  }
  if (/改寫|文案|改文案/.test(trimmed)) {
    const colonIndex = Math.max(trimmed.indexOf("："), trimmed.indexOf(":"));
    const content =
      colonIndex >= 0 && trimmed.slice(colonIndex + 1).trim()
        ? trimmed.slice(colonIndex + 1).trim()
        : trimmed;
    return {
      reply: "已辨識為文案改寫指令；送出前會先跑 Gate 1A，命中禁用詞或紅線就阻擋且不覆寫。",
      kind: "update_s4_copy",
      payload: {
        path: resolveDraftPathFromState(facts.campaignState),
        content,
      },
    };
  }
  return null;
}

/** 從 responder 回傳的 proposal（payload 或 v1 風格頂層欄位）萃取 per-kind payload。 */
export function normalizeResponderPayload(
  kind: HarnessProposalKind,
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const fromPayload = isPlainObject(raw.payload) ? raw.payload : {};
  const merged: Record<string, unknown> = { ...raw, ...fromPayload };
  const allowed = PAYLOAD_KEYS[kind] ?? [];
  const out: Record<string, unknown> = {};
  for (const key of allowed) {
    if (merged[key] !== undefined) out[key] = merged[key];
  }
  return out;
}

// ── pending proposals（in-process registry）──────────────────────────

interface PendingProposal {
  proposalId: string;
  createdAt: number;
  /** Phase 2C：核發時的 cutover epoch（cutover 前的 pending = null）；apply 時比對，舊 epoch → LEGACY_CUTOFF。 */
  cutoverEpoch: string | null;
  scopeKey: string;
  profileId: string;
  profileRevision: number;
  routeFingerprint: string;
  sourceScope: HarnessSourceScope;
  writeTarget?: HarnessWriteTarget;
  kind: HarnessProposalKind;
  target: HarnessProposalTargetV2;
  payload: Record<string, unknown>;
  confirmation: HarnessProposalConfirmationV2;
  requiresDurable?: boolean;
  result?: Record<string, unknown>;
}

const pendingProposals = new Map<string, PendingProposal>();

export function clearPendingProposalsForTests(): void {
  pendingProposals.clear();
}

/**
 * 測試注入點（僅測試使用；生產為 null）：apply 在 claim 完成、即將開始執行之前的觀測 hook，
 * 用於 deterministic 驗證「claim→執行」期間出現 freeze marker 時不會 mutation。
 */
type ApplyFreezeProbe = (info: { tenantsRoot: string; proposalId: string; kind: string }) => void;
let applyFreezeProbeForTests: ApplyFreezeProbe | null = null;
export function setApplyFreezeProbeForTests(probe: ApplyFreezeProbe | null): void {
  applyFreezeProbeForTests = probe;
}

/** 測試斷言用：確認 offline／fail closed 路徑沒有新增 pending proposal。 */
export function pendingProposalCountForTests(): number {
  return pendingProposals.size;
}

function storePendingProposal(entry: Omit<PendingProposal, "createdAt">, tenantsRoot: string): void {
  while (pendingProposals.size >= MAX_PENDING_PROPOSALS) {
    const oldest = pendingProposals.keys().next().value;
    if (oldest === undefined) break;
    pendingProposals.delete(oldest);
    unregisterLegacyPendingProposal(tenantsRoot, oldest);
  }
  pendingProposals.set(entry.proposalId, { ...entry, createdAt: Date.now() });
}

// ── proposal 執行（含 proposal_id 冪等去重）─────────────────────────

function readArtifactFile(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function intelBankHasProposalId(campaignDir: string, proposalId: string): boolean {
  const file = path.join(campaignDir, "intel_bank.json");
  if (!fs.existsSync(file)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    const entries = isPlainObject(parsed)
      ? Array.isArray(parsed.entries)
        ? parsed.entries
        : []
      : Array.isArray(parsed)
        ? parsed
        : [];
    return (entries as unknown[]).some(
      (entry) => isPlainObject(entry) && entry.proposal_id === proposalId,
    );
  } catch {
    return false;
  }
}

function artifactState(
  deps: ApiDeps,
  target: Extract<HarnessProposalTargetV2, { kind: "campaign_artifact" }>,
): Record<string, unknown> {
  const campaignDir = campaignDirOf(deps, target.tenant, target.brand, target.campaignId);
  return readArtifactFile(path.join(campaignDir, "artifacts", target.artifact));
}

function stageRunMessageText(
  stageId: string,
  roleId: string,
  outcome: "success" | "failed",
  stageStatus?: string | null,
  outputPaths?: string[],
): string {
  const statusLabel =
    stageStatus === "approved"
      ? "已完成"
      : stageStatus === "waiting_gate"
        ? "等待人工核准"
        : stageStatus === "revised"
          ? "待修訂"
          : stageStatus === "pending"
            ? "待執行"
            : stageStatus === "halted"
              ? "已停止"
              : stageStatus
                ? "已更新"
                : "狀態已更新";
  if (outcome === "failed") {
    return `關卡任務（${roleId}）執行失敗，請稍後在 Verify 頁查看執行紀錄或重試。`;
  }
  const files = (outputPaths ?? []).map((item) => path.basename(item));
  return `已執行關卡任務（${roleId}）。目前狀態：${statusLabel}。${files.length > 0 ? `產出：${files.join("、")}。` : ""}可在 Verify 頁查看結果。`;
}

export function appendStageRunResultMessage(
  deps: ApiDeps,
  proposalRow: BotProposalRow | null | undefined,
  target: { stageId: string; roleId: string },
  runId: string,
  outcome: "success" | "failed",
  stageStatus?: string | null,
  outputPaths?: string[],
): void {
  if (!proposalRow?.conversation_id) return;
  const tenantDir = path.join(deps.tenantsRoot, proposalRow.tenant_id);
  if (!fs.existsSync(path.join(tenantDir, "assets", "catalog.db"))) return;
  let db: CatalogDb | null = null;
  try {
    db = CatalogDb.open(tenantDir);
    const conversation = db.db
      .prepare(
        "SELECT status FROM bot_conversations WHERE conversation_id = ? AND tenant_id = ? AND bot_id = ?",
      )
      .get(proposalRow.conversation_id, proposalRow.tenant_id, proposalRow.bot_id) as
      | { status?: string }
      | undefined;
    if (!conversation || conversation.status !== "open") return;
    const contentText = stageRunMessageText(
      target.stageId,
      target.roleId,
      outcome,
      stageStatus,
      outputPaths,
    );
    appendBotMessages(db.db, proposalRow.conversation_id, [
      {
        request_id: `run:${runId}`,
        message_seq: 1,
        role: "assistant",
        content_text: contentText,
        content_json: JSON.stringify({
          type: "run_stage_task_result",
          run_id: runId,
          stage_id: target.stageId,
          role_id: target.roleId,
          outcome,
          status: stageStatus ?? null,
          artifacts: outputPaths ?? [],
        }),
        scope_key: proposalRow.scope_key,
        source_scope_json: proposalRow.source_scope_json,
        write_target_json: proposalRow.write_target_json,
        route_fingerprint: proposalRow.route_fingerprint,
        role_execution_context_digest: proposalRow.role_execution_context_digest,
        policy_digest: proposalRow.policy_digest,
        profile_id: proposalRow.profile_id,
        profile_revision: proposalRow.profile_revision,
        effective_bot_digest: proposalRow.effective_bot_digest,
        resolved_model_digest: proposalRow.resolved_model_digest,
        project_config_digest: proposalRow.project_config_digest,
        idempotency_digest: `stage-run-result:${proposalRow.proposal_id}:${runId}`,
        input_tokens: null,
        cached_tokens: null,
        output_tokens: null,
        estimated_usd: null,
        cost_unknown: true,
      },
    ]);
  } catch {
    // conversation summary 是回報輔助；失敗不得掩蓋 run 狀態。
  } finally {
    db?.close();
  }
}

async function executeRoleStageRun(
  deps: ApiDeps,
  pending: PendingProposal,
  target: Extract<HarnessProposalTargetV2, { kind: "campaign_stage" }>,
  proposalRow?: BotProposalRow | null,
): Promise<Record<string, unknown>> {
  if (proposalRow && proposalRow.kind !== "run_stage_task") {
    throw apiError(409, "關卡任務提案種類不符", "PROPOSAL_NOT_CONFIRMED");
  }
  if (proposalRow && proposalRow.tenant_id !== target.tenant) {
    throw apiError(404, "找不到 proposal", "PROPOSAL_NOT_FOUND");
  }
  if (!canRoleRunStageTask(target.stageId, target.roleId)) {
    throw apiError(409, "此角色不能在目前關卡執行任務", "STAGE_ROLE_MISMATCH");
  }
  let state: Awaited<ReturnType<ApiDeps["engine"]["getCampaignStatus"]>>;
  try {
    state = await deps.engine.getCampaignStatus(target.tenant, target.brand, target.campaignId);
  } catch (error) {
    throw apiError(404, error instanceof Error ? error.message : "找不到專案", "NOT_FOUND");
  }
  const stageState = state.stages[target.stageId];
  if (!stageState) throw apiError(404, `找不到關卡：${target.stageId}`, "STAGE_NOT_FOUND");
  if (stageState.status === "approved" || stageState.status === "skipped") {
    throw apiError(409, "關卡已完成，無法再執行。", "STAGE_ALREADY_DONE");
  }
  if (stageState.status === "waiting_gate") {
    throw apiError(409, "關卡正在等待人工核准或退件，無法重跑。", "STAGE_WAITING_GATE");
  }
  let run: Awaited<ReturnType<ApiDeps["runManager"]["startRun"]>>;
  try {
    run = await deps.runManager.startRun({
      tenantId: target.tenant,
      brandId: target.brand,
      campaignId: target.campaignId,
      action: "run_stage_task",
      stageId: target.stageId,
      fn: async ({ runId, emit, abortSignal }) => {
        const roleEventSink = (ev: { type: string; [key: string]: unknown }) => emit({ ...ev });
        let outcome: "success" | "failed" = "failed";
        let stageStatus: string | null = null;
        let outputPaths: string[] = [];
        try {
          const engine = await deps.runManager.createEngineForRun({
            runId,
            tenantId: target.tenant,
            brandId: target.brand,
            campaignId: target.campaignId,
            action: "run_stage_task",
            stageId: target.stageId,
            onEvent: roleEventSink as any,
            abortSignal,
          });
          const nextState = await engine.runStage(
            target.tenant,
            target.brand,
            target.campaignId,
            target.stageId,
            {
              onEvent: roleEventSink as any,
              abortSignal,
              expectedRoleId: target.roleId,
            },
          );
          const nextStage = nextState.stages[target.stageId];
          stageStatus = nextStage?.status ?? null;
          outputPaths = Array.isArray(nextStage?.output_paths)
            ? nextStage!.output_paths.filter((item): item is string => typeof item === "string")
            : [];
          outcome = "success";
        } finally {
          appendStageRunResultMessage(
            deps,
            proposalRow,
            target,
            runId,
            outcome,
            stageStatus,
            outputPaths,
          );
        }
      },
    });
  } catch (error) {
    const statusCode =
      error && typeof error === "object" && "statusCode" in error
        ? Number((error as { statusCode?: unknown }).statusCode)
        : undefined;
    if (statusCode === 409 || (error instanceof Error && /已有執行中的 Run|已有其他 Run/.test(error.message))) {
      throw apiError(409, "此專案已有執行中的關卡任務，請稍後再試。", "RUN_ALREADY_ACTIVE");
    }
    throw error;
  }
  return {
    run_id: run.run_id,
    campaign_id: target.campaignId,
    stage_id: target.stageId,
    role_id: target.roleId,
    status: "started",
    message: "已開始執行關卡任務；完成後會在對話中回報結果。",
  };
}

async function executeProposal(
  deps: ApiDeps,
  pending: PendingProposal,
  requestTenant: string,
  proposalRow?: BotProposalRow | null,
): Promise<{ result: Record<string, unknown> }> {
  const { kind, target, payload, proposalId } = pending;
  // High-3 縱深防線：claim→執行之間若出現 freeze marker（例如未走 deployment lock 的工具直寫），立即停寫。
  if (isBotCutoverWriteFrozen(deps.tenantsRoot)) {
    throw apiError(
      409,
      "bot authority cutover 進行中（preparing／reversing）：全域停寫，暫停套用 proposal。",
      "CUTOVER_FROZEN",
    );
  }
  const cutoverActive = isBotCutoverActive(deps.tenantsRoot);
  if (target.kind === "asset_action") {
    if (proposalRow && proposalRow.tenant_id !== requestTenant) {
      throw apiError(404, "找不到 proposal", "PROPOSAL_NOT_FOUND");
    }
    const result = await executeAssetProposalAction(deps, pending, requestTenant, proposalRow ?? null);
    return { result };
  }
  if (target.kind === "a2a_task") {
    if (!proposalRow || proposalRow.kind !== "dispatch_a2a_task") {
      throw apiError(409, "A2A 提案缺少 durable proposal row", "PROPOSAL_NOT_CONFIRMED");
    }
    if (proposalRow.tenant_id !== requestTenant) {
      throw apiError(404, "找不到 proposal", "PROPOSAL_NOT_FOUND");
    }
    return { result: enqueueA2ATaskFromProposal(deps, proposalRow) };
  }

  if (target.kind === "campaign_stage") {
    return { result: await executeRoleStageRun(deps, pending, target, proposalRow ?? null) };
  }

  if (target.kind === "assistant_model") {
    const binding = normalizeModelBinding({
      provider: payload.provider,
      model: payload.model,
      thinking: payload.thinking,
      max_tokens: payload.max_tokens,
    });
    if (!binding) throw apiError(400, "assistant_model 需要非空 provider 與 model", "INVALID_MODEL_BINDING");
    const expected = pickString(payload.expected_sha256);
    if (cutoverActive) {
      // Phase 2C：cutover 後舊 composer 寫入面一律委託 workspace-assistant bot store（單一可寫；不雙寫 config）。
      const strict = validateBotModelBinding(binding, { label: "model_binding" });
      if (!strict.ok) throw apiError(400, strict.message, "INVALID_MODEL_BINDING");
      const tenantDir = path.join(deps.tenantsRoot, requestTenant);
      const written = writeTenantBotStoreModel({
        registryDir: deps.registryDir,
        tenantDir,
        botId: "workspace-assistant",
        patch: { model_binding: strict.binding },
        ...(expected ? { expectedSha256: expected } : {}),
        providerSnapshot: buildProviderCenterSnapshot(providerCenterOptionsFor(deps)),
      });
      return Promise.resolve({
        result: {
          assistant_model: written.bot.config.model_binding,
          bot_id: "workspace-assistant",
          source: "bot_store",
          effective_bot_digest: written.bot.effective_bot_digest,
          override_sha256: written.override_sha256,
        },
      });
    }
    const updated = writeAssistantModelWithProjection({
      registryDir: deps.registryDir,
      tenantsRoot: deps.tenantsRoot,
      configPath: deps.configPath,
      fault: deps.botProjectionFault,
      writeAuthority: () =>
        updateModelSlots(
          {
            ...(expected ? { expected_sha256: expected } : {}),
            assistant_model: {
              provider: binding.provider,
              model: binding.model,
              ...(binding.thinking ? { thinking: binding.thinking } : {}),
              ...(binding.max_tokens !== undefined ? { max_tokens: binding.max_tokens } : {}),
            },
          },
          providerCenterOptionsFor(deps),
        ),
    });
    return Promise.resolve({
      result: {
        assistant_model: updated.snapshot.assistant_model,
        config_sha256: updated.config_sha256,
      },
    });
  }

  if (target.kind === "tenant_role_model") {
    const binding = normalizeModelBinding({
      provider: payload.provider,
      model: payload.model,
      thinking: payload.thinking,
      max_tokens: payload.max_tokens,
    });
    if (!binding) throw apiError(400, "role model_binding 需要非空 provider 與 model", "INVALID_MODEL_BINDING");
    if (cutoverActive) {
      // Phase 2C：cutover 後 role model 寫入委託 bot store（不雙寫舊 role YAML）。
      const strict = validateBotModelBinding(binding, { label: "model_binding" });
      if (!strict.ok) throw apiError(400, strict.message, "INVALID_MODEL_BINDING");
      const tenantDir = path.join(deps.tenantsRoot, target.tenant);
      const botId = `role:${target.roleId}`;
      const beforeEntry = loadBotEntry({ registryDir: deps.registryDir, tenantDir, botId });
      const before = beforeEntry && beforeEntry.available ? beforeEntry.bot.config.model_binding : null;
      try {
        const written = writeTenantBotStoreModel({
          registryDir: deps.registryDir,
          tenantDir,
          botId,
          patch: { model_binding: strict.binding },
          ...(pickString(payload.expected_sha256) ? { expectedSha256: pickString(payload.expected_sha256) } : {}),
          providerSnapshot: buildProviderCenterSnapshot(providerCenterOptionsFor(deps)),
        });
        return Promise.resolve({
          result: {
            role_id: target.roleId,
            before,
            model_binding: written.bot.config.model_binding,
            bot_id: botId,
            source: "bot_store",
            path: path.relative(tenantDir, written.override_path),
            effective_bot_digest: written.bot.effective_bot_digest,
          },
        });
      } catch (error) {
        if (error instanceof BotStoreWriteError) {
          throw apiError(error.statusCode, error.message, error.code);
        }
        throw error;
      }
    }
    const updated = updateTenantRoleModelBinding(
      deps,
      target.tenant,
      target.roleId,
      binding,
      pickString(payload.expected_sha256),
    );
    return Promise.resolve({
      result: {
        role_id: target.roleId,
        before: updated.before,
        model_binding: updated.after,
        path: updated.path,
      },
    });
  }

  if (target.kind === "tenant_role_skill") {
    const tenantDir = path.join(deps.tenantsRoot, target.tenant);
    const skillPath = path.join(tenantDir, target.skillPath);
    const content = `${String(payload.skill_md ?? "").replace(/\s+$/, "")}\n`;
    if (fs.existsSync(skillPath) && fs.readFileSync(skillPath, "utf8") === content) {
      return { result: { file: target.skillPath, slug: target.slug, already_applied: true } };
    }
    writeTextAtomic(skillPath, content);
    const result: Record<string, unknown> = { file: target.skillPath, slug: target.slug };
    const mounted = upsertRoleSkill(deps, tenantDir, validateRoleRef(target.roleId, "target.roleId"), target.slug);
    result.mounted_role = mounted.roleRef;
    result.role_profile = path.relative(tenantDir, mounted.target);
    return { result };
  }

  const campaignDir = campaignDirOf(deps, target.tenant, target.brand, target.campaignId);
  const artifactPath = path.join(campaignDir, "artifacts", target.artifact);
  const statePath = path.join(campaignDir, "campaign_state.json");
  const state = fs.existsSync(statePath)
    ? (JSON.parse(fs.readFileSync(statePath, "utf8")) as CampaignState)
    : null;

  switch (kind) {
    case "backfill_market_gap": {
      if (intelBankHasProposalId(campaignDir, proposalId)) {
        return { result: { file: target.artifact, artifact_state: artifactState(deps, target), already_applied: true } };
      }
      const artifact = readArtifactFile(artifactPath);
      const gap = payload.mental_gap;
      const existing = artifact.mental_gap;
      let nextGap: unknown;
      if (Array.isArray(existing)) {
        nextGap = existing.some((item) => JSON.stringify(item) === JSON.stringify(gap)) ? existing : [...existing, gap];
      } else if (isPlainObject(existing) && isPlainObject(gap)) {
        nextGap = { ...existing, ...gap };
      } else if (typeof existing === "string" && typeof gap === "string") {
        nextGap = existing.includes(gap) ? existing : `${existing}；${gap}`;
      } else {
        nextGap = gap;
      }
      artifact.mental_gap = nextGap;
      writeJsonAtomic(artifactPath, artifact);
      appendIntelBank(campaignDir, { kind: "market_gap", mental_gap: gap, artifact: `artifacts/${target.artifact}`, proposal_id: proposalId });
      return { result: { file: target.artifact, mental_gap: nextGap, intel_bank: "intel_bank.json" } };
    }
    case "backfill_pain_stakes": {
      if (intelBankHasProposalId(campaignDir, proposalId)) {
        return { result: { file: target.artifact, artifact_state: artifactState(deps, target), already_applied: true } };
      }
      const field = pickString(payload.field) as "trigger_scenes" | "cost_of_inaction" | "top_objections";
      const entries = (payload.entries as unknown[]) ?? [];
      const artifact = readArtifactFile(artifactPath);
      const existing = artifact[field];
      let next: unknown[];
      if (Array.isArray(existing)) next = [...existing];
      else if (isPlainObject(existing)) next = [existing];
      else if (typeof existing === "string" && existing.trim()) next = [existing];
      else next = [];
      const keyOf = (item: unknown): string =>
        isPlainObject(item) ? String(item.scene_id ?? item.loss_type ?? item.objection ?? JSON.stringify(item)) : String(item);
      const seen = new Set(next.map(keyOf));
      for (const entry of entries) {
        const key = keyOf(entry);
        if (!seen.has(key)) {
          next.push(entry);
          seen.add(key);
        }
      }
      artifact[field] = next;
      writeJsonAtomic(artifactPath, artifact);
      appendIntelBank(campaignDir, { kind: "pain_stakes", field, entries, artifact: `artifacts/${target.artifact}`, proposal_id: proposalId });
      return { result: { file: target.artifact, field, [field]: next, intel_bank: "intel_bank.json" } };
    }
    case "backfill_objection": {
      if (intelBankHasProposalId(campaignDir, proposalId)) {
        return { result: { file: target.artifact, artifact_state: artifactState(deps, target), already_applied: true } };
      }
      const artifact = readArtifactFile(artifactPath);
      const newItem = {
        objection: pickString(payload.objection) ?? "客戶抗拒點",
        response: pickString(payload.response) ?? "以具體證據與門檻拆解降低阻力。",
        source: "harness",
      };
      const existing = artifact.top_objections;
      let nextTop: unknown[];
      if (Array.isArray(existing)) nextTop = [...existing];
      else if (isPlainObject(existing)) nextTop = [existing];
      else if (typeof existing === "string" && existing.trim()) nextTop = [existing];
      else nextTop = [];
      const keyOf = (item: unknown): string =>
        isPlainObject(item) ? String(item.objection ?? item.point ?? JSON.stringify(item)) : String(item);
      if (!nextTop.map(keyOf).includes(keyOf(newItem))) nextTop.push(newItem);
      artifact.top_objections = nextTop;
      writeJsonAtomic(artifactPath, artifact);
      appendIntelBank(campaignDir, { kind: "objection", objection: newItem.objection, response: newItem.response, artifact: `artifacts/${target.artifact}`, proposal_id: proposalId });
      return { result: { file: target.artifact, top_objections: nextTop, intel_bank: "intel_bank.json" } };
    }
    case "normalize_creative_brief": {
      const artifact = readArtifactFile(artifactPath);
      const incoming = payload.creative_brief;
      const existing = artifact.creative_brief;
      artifact.creative_brief = isPlainObject(existing) ? { ...existing, ...(incoming as Record<string, unknown>) } : incoming;
      writeJsonAtomic(artifactPath, artifact);
      return { result: { file: target.artifact, creative_brief: artifact.creative_brief } };
    }
    case "route_s3_traffic": {
      const artifact = readArtifactFile(artifactPath);
      const hook = pickString(payload.hook) ?? "補強導流切角與受眾訊息";
      const existingHooks = Array.isArray(artifact.hooks) ? [...(artifact.hooks as unknown[])] : [];
      const alreadyHooked = existingHooks.some(
        (item) => isPlainObject(item) && item.proposal_id === proposalId,
      );
      let nextHooks = existingHooks;
      if (!alreadyHooked) {
        nextHooks = [...existingHooks, { angle: hook, source: "harness", proposal_id: proposalId, generated_at: new Date().toISOString() }];
        artifact.hooks = nextHooks;
        writeJsonAtomic(artifactPath, artifact);
      }
      let ticketStage: string | null = null;
      if (state) {
        const s3 = state.stages["S3_COPY"] as unknown as Record<string, unknown> | undefined;
        if (s3) {
          const tickets = Array.isArray(s3.corrective_tickets) ? [...(s3.corrective_tickets as unknown[])] : [];
          const hasTicket = tickets.some((item) => isPlainObject(item) && item.proposal_id === proposalId);
          if (!hasTicket) {
            tickets.push({
              ticket_id: `ticket-S3-${Date.now().toString(36)}`,
              stage_id: "S3_COPY",
              owner_stage: "S3_COPY",
              title: "導流補強切角",
              reason: pickString(payload.reason) ?? "流量不足需補強導流",
              action: hook,
              status: "open",
              proposal_id: proposalId,
              created_at: new Date().toISOString(),
            });
            s3.corrective_tickets = tickets;
            s3.needs_attention = true;
            s3.needs_processing = true;
            s3.needs_handling = true;
            state.updated_at = new Date().toISOString();
            writeJsonAtomic(statePath, state);
          }
          ticketStage = "S3_COPY";
        }
      }
      return { result: { file: target.artifact, hooks: nextHooks, ticket_stage: ticketStage, already_applied: alreadyHooked } };
    }
    case "update_s4_copy": {
      const draftPath = requireRelDraftPath(payload.path);
      const absolute = path.join(campaignDir, draftPath);
      const currentContent = fs.existsSync(absolute) ? fs.readFileSync(absolute, "utf8") : "";
      const expected = pickString(payload.expected_sha256);
      if (expected && expected !== sha256Text(currentContent)) {
        throw apiError(409, "copy 原稿已被修改（expected_sha256 stale），未覆寫", "STALE_CONTENT");
      }
      const written = await deps.engine.updateCopyDraft(
        target.tenant,
        target.brand,
        target.campaignId,
        draftPath,
        String(payload.content),
        expected,
      );
      return {
        result: {
          path: written.path,
          sha256: written.sha256,
          gate1a: written.gate1a,
        },
      };
    }
    default:
      throw apiError(400, `不支援的 proposal.kind：${kind}`, "INVALID_BODY");
  }
}

// ── routes ───────────────────────────────────────────────────────────

type AssetAction = "revise" | "regenerate" | "variant" | "metadata";

function assetActionSpec(action: string): {
  action: AssetAction;
  proposalKind:
    | "revise_asset"
    | "regenerate_asset"
    | "create_asset_variant"
    | "update_asset_metadata";
  operation: string;
} {
  if (action === "revise") {
    return { action: "revise", proposalKind: "revise_asset", operation: "revise_asset" };
  }
  if (action === "regenerate") {
    return { action: "regenerate", proposalKind: "regenerate_asset", operation: "regenerate_asset" };
  }
  if (action === "variant") {
    return { action: "variant", proposalKind: "create_asset_variant", operation: "create_asset_variant" };
  }
  if (action === "metadata") {
    return {
      action: "metadata",
      proposalKind: "update_asset_metadata",
      operation: "update_asset_metadata",
    };
  }
  throw apiError(400, `不支援的 asset action：${action}`, "INVALID_ASSET_ACTION");
}

function resolveAssetActionAdapter(deps: ApiDeps): RenderAdapter {
  if (deps.assetImageAdapter) return deps.assetImageAdapter;
  const config = loadMktConfig(deps.configPath);
  const configured = pickString((config as unknown as Record<string, unknown>).image_adapter);
  if (!configured) {
    throw apiError(
      409,
      "尚未設定 image_adapter；無法執行資產生成（mock 僅測試模式，不在正式路徑 fallback）",
      "IMAGE_ADAPTER_NOT_CONFIGURED",
    );
  }
  try {
    return resolveImageAdapter({
      config,
      ...(deps.configPath ? { configPath: deps.configPath } : {}),
      ...(deps.credentialsPath ? { credentialsPath: deps.credentialsPath } : {}),
    });
  } catch (error) {
    throw apiError(
      409,
      `無法初始化 image adapter：${error instanceof Error ? error.message : String(error)}`,
      "IMAGE_ADAPTER_UNAVAILABLE",
    );
  }
}

function assetActionInput(
  deps: ApiDeps,
  body: Record<string, unknown>,
  options?: { actorBotId?: string | null; requestedProfileId?: string | null },
): {
  scope: ResolvedHarnessScope;
  facts: GatheredFacts;
  route: import("../../core/runtime/assistant-harness-router").AssistantResolvedRoute;
  proposalKind:
    | "revise_asset"
    | "regenerate_asset"
    | "create_asset_variant"
    | "update_asset_metadata";
  operation: string;
  routeBinding: AssetJobRouteBinding;
  assetId: number;
  asset: ReturnType<CatalogDb["getAssetById"]>;
  currentVersion: ReturnType<CatalogDb["getCurrentAssetVersion"]>;
} {
  const action = pickString(body.action) ?? "";
  const spec = assetActionSpec(action);
  const input = readScopeInput(body);
  const requestedProfileId = options?.requestedProfileId ?? readRequestedProfileId(body);
  let resolved: ReturnType<typeof resolveScopeForRequest>;
  let actor: BotRouterActor | null = null;
  if (options?.actorBotId && isBotRouterActiveForDeps(deps)) {
    const prepared = prepareBotRouterRequest(deps, input, {
      present: true,
      value: options.actorBotId,
    });
    resolved = { scope: prepared.scope, facts: prepared.facts };
    actor = prepared.actor;
  } else {
    try {
      resolved = resolveScopeForRequest(deps, input);
    } catch (error) {
      if (error instanceof ScopeResolutionError) {
        throw apiError(error.statusCode, error.message, error.code);
      }
      throw error;
    }
  }
  const { scope, facts } = resolved;
  if (scope.page !== "assets") {
    throw apiError(400, "Asset action 只能在 page=/assets 使用", "INVALID_SCOPE");
  }
  const route = resolveRouteForRequest(deps, scope, facts, requestedProfileId, actor);
  if (!route.proposal_kinds.includes(spec.proposalKind)) {
    throw apiError(
      409,
      `目前 Harness route 不允許 ${spec.proposalKind}（route=${route.profile_id}）`,
      "ACTION_NOT_ALLOWED",
    );
  }
  if (!scope.sourceScope?.assetId || !scope.writeTarget) {
    throw apiError(400, "必須先選取 asset 並提供 write target", "ASSET_OR_TARGET_REQUIRED");
  }
  const assetId = Number(scope.sourceScope.assetId);
  if (!Number.isInteger(assetId) || assetId <= 0) {
    throw apiError(400, "assetId 不合法", "INVALID_BODY");
  }
  let db: CatalogDb | null = null;
  let asset: ReturnType<CatalogDb["getAssetById"]> = null;
  let currentVersion: ReturnType<CatalogDb["getCurrentAssetVersion"]> = null;
  try {
    db = CatalogDb.open(path.join(deps.tenantsRoot, scope.tenant));
    asset = db.getAssetById(assetId);
    if (!asset || asset.tenant_id !== scope.tenant) {
      throw apiError(404, `找不到或無權限的資產：${assetId}`, "NOT_FOUND");
    }
    currentVersion = db.getCurrentAssetVersion(asset.id);
    if (!currentVersion) {
      throw apiError(409, "資產沒有可用的 immutable version", "SOURCE_VERSION_NOT_FOUND");
    }
    const expectedVersionId = pickString(body.versionId, body.version_id);
    const expectedSha = pickString(body.expectedSha256, body.expected_sha256);
    if (expectedVersionId && expectedVersionId !== currentVersion.version_id) {
      throw apiError(409, "asset current version 已更新，請重新產生計畫", "STALE_ASSET_VERSION");
    }
    if (expectedSha && expectedSha !== currentVersion.sha256) {
      throw apiError(409, "asset current version hash 已更新，請重新產生計畫", "STALE_ASSET_VERSION");
    }
  } finally {
    db?.close();
  }
  const routeBinding: AssetJobRouteBinding = {
    profileId: route.profile_id,
    profileRevision: route.profile_revision,
    routeFingerprint: route.fingerprint,
    sourceScope: scope.sourceScope as unknown as Record<string, unknown>,
    writeTarget: scope.writeTarget as unknown as Record<string, unknown>,
  };
  return {
    scope,
    facts,
    route,
    proposalKind: spec.proposalKind,
    operation: spec.operation,
    routeBinding,
    assetId,
    asset,
    currentVersion,
  };
}

function withSavedRegenerateSpec(
  body: Record<string, unknown>,
  ctx: { operation: string; currentVersion: { generator_spec?: Record<string, unknown> } | null },
): Record<string, unknown> {
  if (ctx.operation !== "regenerate_asset" || !ctx.currentVersion) return body;
  const spec = ctx.currentVersion.generator_spec ?? {};
  const next: Record<string, unknown> = { ...body };
  if (!pickString(next.prompt, next.instructions)) {
    const savedPrompt = pickString(spec.prompt);
    if (savedPrompt) next.prompt = savedPrompt;
  }
  if (next.width === undefined || next.width === null || next.width === "") {
    if (typeof spec.width === "number") next.width = spec.width;
  }
  if (next.height === undefined || next.height === null || next.height === "") {
    if (typeof spec.height === "number") next.height = spec.height;
  }
  if (!pickString(next.aspectRatio, next.aspect_ratio)) {
    const savedAspect = pickString(spec.aspectRatio, spec.aspect_ratio);
    if (savedAspect) next.aspectRatio = savedAspect;
  }
  return next;
}

function readAssetGenerationParams(body: Record<string, unknown>): {
  prompt: string;
  width: number;
  height: number;
  aspectRatio: string | null;
  variantCount: number;
  maxGenerations: number;
  maxQaChecks: number;
  costLimitUsd: number | null;
  currency: string;
} {
  const prompt = pickString(body.prompt, body.instructions);
  if (!prompt) {
    throw apiError(
      400,
      "prompt／instructions 必填；regenerate 若未提供，來源版本必須有 generator_spec.prompt",
      "INVALID_BODY",
    );
  }
  if (prompt.length > 4000) throw apiError(400, "prompt 超過 4000 字元", "INVALID_BODY");
  const width = Number(body.width);
  const height = Number(body.height);
  if (!Number.isInteger(width) || width < 64 || width > 4096) {
    throw apiError(400, "width 需為 64–4096 整數", "INVALID_BODY");
  }
  if (!Number.isInteger(height) || height < 64 || height > 4096) {
    throw apiError(400, "height 需為 64–4096 整數", "INVALID_BODY");
  }
  const aspectRatio = pickString(body.aspectRatio, body.aspect_ratio) ?? null;
  const variantCount = Math.max(1, Math.floor(Number(body.variantCount ?? body.variant_count ?? 1)));
  if (variantCount < 1 || variantCount > 4) {
    throw apiError(400, "variantCount 需為 1–4", "INVALID_BODY");
  }
  const maxGenerations = Math.max(
    variantCount,
    Math.floor(Number(body.maxGenerationCalls ?? body.max_generations ?? variantCount)),
  );
  if (maxGenerations < 1 || maxGenerations > 6) {
    throw apiError(400, "maxGenerationCalls 需為 1–6", "INVALID_BODY");
  }
  const maxQaChecks = Math.max(1, Math.floor(Number(body.maxQaCalls ?? body.max_qa_checks ?? 1)));
  const rawCostCap = body.costCapUsd ?? body.cost_cap_usd ?? null;
  let costLimitUsd: number | null = null;
  if (rawCostCap !== null && rawCostCap !== undefined && rawCostCap !== "") {
    const num = Number(rawCostCap);
    if (!Number.isFinite(num) || num < 0) {
      throw apiError(400, "costCapUsd 需為非負數字", "INVALID_BODY");
    }
    if (num > ASSET_PROPOSAL_MAX_COST_CAP_USD) {
      throw apiError(
        400,
        `costCapUsd 超過伺服器上限 ${ASSET_PROPOSAL_MAX_COST_CAP_USD}`,
        "ASSET_COST_CAP_EXCEEDS_SERVER_MAX",
      );
    }
    costLimitUsd = num;
  }
  const currency = (pickString(body.currency) ?? "USD").toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw apiError(400, "currency 需為 3 碼幣別", "INVALID_BODY");
  return {
    prompt,
    width,
    height,
    aspectRatio,
    variantCount,
    maxGenerations,
    maxQaChecks,
    costLimitUsd,
    currency,
  };
}

type AssetActionProposalKind =
  | "revise_asset"
  | "regenerate_asset"
  | "create_asset_variant"
  | "update_asset_metadata";
type AssetActionTarget = Extract<HarnessProposalTargetV2, { kind: "asset_action" }>;

function buildAssetActionBodyFromProposal(params: {
  tenant: string;
  sourceScope: Record<string, unknown> | null;
  writeTarget: Record<string, unknown> | null;
  target: AssetActionTarget;
  payload: Record<string, unknown>;
}): Record<string, unknown> {
  const { tenant, sourceScope, writeTarget, target, payload } = params;
  const source = sourceScope ?? {};
  const brand =
    pickString(source.brandId, source.brand_id, source.brand) ?? target.brand;
  const campaignId =
    pickString(source.campaignId, source.campaign_id, source.campaign) ?? target.campaignId ?? undefined;
  const roleId =
    pickString(source.roleIntent, source.roleId, source.role_id, source.role_ref) ?? target.roleId;
  const mode = pickString(source.mode) ?? target.mode ?? "collab";
  const stageId = pickString(source.stageId, source.stage_id);
  const workflowId = pickString(source.workflowId, source.workflow_id);
  const action =
    target.proposalKind === "revise_asset"
      ? "revise"
      : target.proposalKind === "regenerate_asset"
        ? "regenerate"
        : target.proposalKind === "create_asset_variant"
          ? "variant"
          : target.proposalKind === "update_asset_metadata"
            ? "metadata"
            : undefined;
  const body: Record<string, unknown> = {
    tenant,
    page: "/assets",
    brand,
    ...(campaignId ? { campaignId } : {}),
    ...(stageId ? { stageId } : {}),
    ...(workflowId ? { workflowId } : {}),
    roleIntent: roleId,
    mode,
    assetId: String(target.assetId),
    ...(action ? { action } : {}),
    versionId: pickString(payload.version_id),
    expectedSha256: pickString(payload.expected_sha256),
    ...(pickString(payload.instructions) ? { instructions: pickString(payload.instructions) } : {}),
    ...(payload.width !== undefined ? { width: payload.width } : {}),
    ...(payload.height !== undefined ? { height: payload.height } : {}),
    ...(payload.aspect_ratio !== undefined ? { aspectRatio: payload.aspect_ratio } : {}),
    ...(payload.variant_count !== undefined ? { variantCount: payload.variant_count } : {}),
    ...(payload.max_generation_calls !== undefined
      ? { maxGenerationCalls: payload.max_generation_calls }
      : {}),
    ...(payload.max_qa_calls !== undefined ? { maxQaCalls: payload.max_qa_calls } : {}),
    ...(payload.cost_cap_usd !== undefined ? { costCapUsd: payload.cost_cap_usd } : {}),
    ...(pickString(payload.currency) ? { currency: pickString(payload.currency) } : {}),
    ...(writeTarget ? { writeTarget } : {}),
  };
  if (target.proposalKind === "regenerate_asset" && isPlainObject(payload.generator_spec)) {
    const spec = payload.generator_spec;
    if (pickString(spec.prompt) && !pickString(body.prompt)) body.prompt = pickString(spec.prompt);
    if (spec.width !== undefined && body.width === undefined) body.width = spec.width;
    if (spec.height !== undefined && body.height === undefined) body.height = spec.height;
    if (
      pickString(spec.aspectRatio, spec.aspect_ratio) &&
      !pickString(body.aspectRatio, body.aspect_ratio)
    ) {
      body.aspectRatio = pickString(spec.aspectRatio, spec.aspect_ratio);
    }
  }
  return body;
}

function finalizeAssetActionBody(
  body: Record<string, unknown>,
  ctx: ReturnType<typeof assetActionInput>,
): Record<string, unknown> {
  const withSpec = withSavedRegenerateSpec(body, ctx);
  const next: Record<string, unknown> = { ...withSpec };
  if (next.width === undefined || next.width === null || next.width === "") {
    next.width = ctx.currentVersion?.width ?? 1024;
  }
  if (next.height === undefined || next.height === null || next.height === "") {
    next.height = ctx.currentVersion?.height ?? 1024;
  }
  if (
    (next.aspectRatio === undefined || next.aspectRatio === null || next.aspectRatio === "") &&
    (next.aspect_ratio === undefined || next.aspect_ratio === null || next.aspect_ratio === "")
  ) {
    next.aspectRatio = ctx.currentVersion?.aspect_ratio ?? undefined;
  }
  return next;
}

async function executeAssetMetadataProposal(
  deps: ApiDeps,
  pending: PendingProposal,
  requestTenant: string,
  proposalRow: BotProposalRow | null,
): Promise<Record<string, unknown>> {
  const target = pending.target;
  if (target.kind !== "asset_action") {
    throw apiError(409, "proposal target 不是 asset_action", "ASSET_TARGET_MISMATCH");
  }
  if (target.tenant !== requestTenant) {
    throw apiError(404, "找不到 proposal", "PROPOSAL_NOT_FOUND");
  }
  if (
    pending.kind !== "update_asset_metadata" ||
    target.proposalKind !== "update_asset_metadata"
  ) {
    throw apiError(400, "asset metadata target 不合法", "INVALID_BODY");
  }
  const payload = pending.payload;
  const rawBody = buildAssetActionBodyFromProposal({
    tenant: target.tenant,
    sourceScope: pending.sourceScope as unknown as Record<string, unknown>,
    writeTarget: pending.writeTarget
      ? (pending.writeTarget as unknown as Record<string, unknown>)
      : null,
    target,
    payload,
  });
  const actorBotId = proposalRow?.bot_id ?? null;
  const requestedProfileId = proposalRow?.profile_id ?? pending.profileId;
  const ctx = assetActionInput(deps, rawBody, { actorBotId, requestedProfileId });
  if (ctx.assetId !== target.assetId) {
    throw apiError(409, "asset metadata 目標與 proposal target 不一致", "ASSET_TARGET_MISMATCH");
  }
  if (ctx.route.fingerprint !== pending.routeFingerprint) {
    throw apiError(409, "asset route 已變更", "ROUTE_STALE");
  }
  if (!ctx.route.proposal_kinds.includes("update_asset_metadata")) {
    throw apiError(409, "目前 Harness route 不允許 update_asset_metadata", "ACTION_NOT_ALLOWED");
  }
  if (!ctx.asset || !ctx.currentVersion) {
    throw apiError(404, `找不到或無權限的資產：${target.assetId}`, "NOT_FOUND");
  }
  if (
    ctx.asset.brand_id !== target.brand ||
    (ctx.asset.campaign_id ?? null) !== (target.campaignId ?? null)
  ) {
    throw apiError(409, "asset target 與實際資產 scope 不一致", "ASSET_TARGET_MISMATCH");
  }
  const tenantDir = path.join(deps.tenantsRoot, target.tenant);
  const db = CatalogDb.open(tenantDir);
  try {
    const patch: Record<string, unknown> = {};
    if (typeof payload.note === "string") {
      patch.human_notes = sanitizeAssetMetadataText(payload.note);
    }
    if (Array.isArray(payload.labels)) {
      patch.vlm_tags = payload.labels.map((label) => sanitizeAssetMetadataText(String(label)));
    }
    const updated = db.updateAssetMetadata(ctx.asset.id, patch);
    return {
      asset_id: updated.id,
      operation: "update_asset_metadata",
      note: updated.human_notes ?? null,
      labels: updated.vlm_tags ?? [],
    };
  } finally {
    db.close();
  }
}

function classifyTransientDirectAssetJobFailure(
  db: CatalogDb,
  tenantDir: string,
  jobId: string,
  code: string,
  message: string,
): void {
  if (code !== "CUTOVER_LOCK_BUSY" && code !== "A2A_PROPOSAL_IN_PROGRESS") return;
  const latest = db.getAssetJob(jobId);
  if (!latest) return;
  if (latest.status === "planned") return;
  if (
    latest.status === "generating" &&
    latest.actual_cost_usd === 0 &&
    !latest.actual_cost_unknown &&
    !latest.usage_recorded &&
    latest.staging_files.length === 0 &&
    latest.staging_manifest.length === 0
  ) {
    removeEmptyAttemptDir(tenantDir, latest.staging_dir);
    db.transitionAssetJob(jobId, ["generating"], "planned", {
      reconcile_from_status: null,
      error_code: null,
      error_message: null,
      staging_dir: null,
    });
    return;
  }
  if (latest.status === "generated" || latest.status === "qa") {
    // N22：已付費後的 QA/commit 階段沒有可再呼叫的付費 adapter；保持狀態讓同 idempotency key 重試完成。
    return;
  }
  if (latest.status === "needs_reconcile") return;
  if (["committed", "quarantined", "failed", "cancelled"].includes(latest.status)) return;
  db.markAssetJobNeedsReconcile(jobId, {
    fromStatuses: ["planned", "staged", "generating", "generated", "qa", "needs_reconcile"],
    errorCode: code,
    errorMessage: message,
    now: new Date().toISOString(),
  });
}

const activeAssetProposalJobs = new Set<string>();
const assetJobTransientRetryCounts = new Map<string, number>();

function removeEmptyAttemptDir(tenantDir: string, stagingDir: string | null | undefined): void {
  if (!stagingDir) return;
  try {
    const root = path.resolve(tenantDir);
    const abs = path.resolve(root, stagingDir);
    if (!abs.startsWith(`${root}${path.sep}`)) return;
    const stat = fs.lstatSync(abs);
    if (stat.isDirectory() && fs.readdirSync(abs).length === 0) {
      fs.rmdirSync(abs);
    }
  } catch {
    // 清理空目錄 best effort，失敗不阻擋狀態修復
  }
}

function scheduleTransientAssetJobRetry(
  deps: ApiDeps,
  tenantId: string,
  jobId: string,
): boolean {
  const key = `${tenantId}:${jobId}`;
  const count = (assetJobTransientRetryCounts.get(key) ?? 0) + 1;
  if (count > 10) return false;
  assetJobTransientRetryCounts.set(key, count);
  scheduleAssetProposalJobExecution(
    deps,
    tenantId,
    jobId,
    Math.min(30_000, 1000 * 2 ** (count - 1)),
  );
  return true;
}

function markTransientRetryExhausted(
  db: CatalogDb,
  jobId: string,
  status: "planned" | "generated" | "qa",
  message: string,
): void {
  db.transitionAssetJob(jobId, [status], status, {
    error_code: "TRANSIENT_RETRY_EXHAUSTED",
    error_message: message,
    updated_at: new Date().toISOString(),
  });
}

function isA2AAssetJobDriftCode(code: string): boolean {
  return (
    code === "A2A_TASK_STALE" ||
    code === "ROUTE_STALE" ||
    code === "STALE_ASSET_VERSION" ||
    code === "A2A_BUDGET_EXCEEDED" ||
    code === "A2A_BUDGET_UNKNOWN_COST"
  );
}

/**
 * 執行 proposal-backed asset job（A2A waiting_job 或 direct role-bot proposal）。
 * - 只在 job 還是 planned（或已付費後 generated／qa）時接手；generating 中斷不得自動重試付費。
 * - A2A job：refreshA2ATaskAuthorization 為同步，asset-version-jobs 會把它放進與 fence CAS 同一 lock。
 * - transient CUTOVER_LOCK_BUSY：planned job 留在 planned 並排程重試，不永久殺 job。
 * - drift／reconfirmation／非 planned 錯誤：needs_reconcile 並保留 reconcile_from_status。
 */
export async function runAssetProposalJobById(
  deps: ApiDeps,
  tenantId: string,
  jobId: string,
): Promise<void> {
  const tenantDir = path.join(deps.tenantsRoot, tenantId);
  if (!fs.existsSync(path.join(tenantDir, "assets", "catalog.db"))) return;
  const db = CatalogDb.open(tenantDir);
  try {
    const job = db.getAssetJob(jobId);
    if (!job || !["planned", "generated", "qa"].includes(job.status)) return;
    // N22：proposal runner 不接手 /assets/execute 的 direct job（沒有 proposal_id）。
    if (!job.proposal_id) return;
    const failJob = (code: string, message: string): void => {
      const latest = db.getAssetJob(jobId);
      if (!latest) return;
      const now = new Date().toISOString();
      const transient =
        code === "CUTOVER_LOCK_BUSY" || code === "A2A_PROPOSAL_IN_PROGRESS";
      if (transient && latest.status === "planned") {
        // H2：鎖忙碌／來源 proposal applying 是暫時性錯誤；保持 planned，下個 worker tick／重試排程可接手。
        if (scheduleTransientAssetJobRetry(deps, tenantId, jobId)) return;
        markTransientRetryExhausted(db, jobId, "planned", message);
        return;
      }
      if (transient && (latest.status === "generated" || latest.status === "qa")) {
        // N22：已付費後沒有 adapter 可呼叫；保持 generated／qa 重試 QA/commit，不轉 needs_reconcile。
        if (scheduleTransientAssetJobRetry(deps, tenantId, jobId)) return;
        markTransientRetryExhausted(db, jobId, latest.status, message);
        return;
      }
      if (
        (code === "CUTOVER_LOCK_BUSY" || code === "A2A_PROPOSAL_IN_PROGRESS") &&
        latest.status === "generating" &&
        latest.actual_cost_usd === 0 &&
        !latest.actual_cost_unknown &&
        !latest.usage_recorded &&
        latest.staging_files.length === 0 &&
        latest.staging_manifest.length === 0
      ) {
        // N2：第一次 claim 前的 lock busy（尚未有任何付費呼叫）→ 還原 planned 重試，不進 needs_reconcile。
        removeEmptyAttemptDir(tenantDir, latest.staging_dir);
        const restored = db.transitionAssetJob(jobId, ["generating"], "planned", {
          reconcile_from_status: null,
          error_code: null,
          error_message: null,
          staging_dir: null,
        });
        if (restored) {
          if (scheduleTransientAssetJobRetry(deps, tenantId, jobId)) return;
          markTransientRetryExhausted(db, jobId, "planned", message);
          return;
        }
      }
      assetJobTransientRetryCounts.delete(`${tenantId}:${jobId}`);
      const terminal = ["committed", "quarantined", "failed", "cancelled"];
      if (!terminal.includes(latest.status)) {
        const reconfirm =
          code === "RECONFIRMATION_REQUIRED" || code === "CONFIRMATION_REQUIRED";
        const drift = isA2AAssetJobDriftCode(code);
        if (reconfirm || drift || latest.status !== "planned") {
          db.markAssetJobNeedsReconcile(jobId, {
            fromStatuses: ["planned", "staged", "generating", "generated", "qa", "needs_reconcile"],
            errorCode: code,
            errorMessage: message,
            now,
          });
        } else {
          // planned 且非 drift／reconfirm：尚未付費，直接 failed（不留在無 recovery 的 needs_reconcile）。
          db.transitionAssetJob(jobId, ["planned"], "failed", {
            error_code: code,
            error_message: message,
            finished_at: now,
          });
        }
      }
      const after = db.getAssetJob(jobId);
      if (!after || !after.a2a_task_id) return;
      const drift = isA2AAssetJobDriftCode(code);
      if (drift && !(code === "RECONFIRMATION_REQUIRED" || code === "CONFIRMATION_REQUIRED")) {
        markWaitingJobA2ATaskStaleFromAssetJob(db.db, {
          tenantId: after.tenant_id,
          taskId: after.a2a_task_id,
          jobId,
          errorCode: code,
          now,
        });
      } else {
        try {
          syncWaitingJobA2ATaskFromAssetJob(db.db, {
            tenantId: after.tenant_id,
            taskId: after.a2a_task_id,
            jobId,
            jobStatus: after.status,
            errorCode: code,
            now,
          });
        } catch {
          // task sync 為觀測副作用
        }
      }
    };
    try {
      if (
        job.cost_limit_usd === null ||
        !Number.isFinite(job.cost_limit_usd) ||
        job.cost_limit_usd <= 0 ||
        job.cost_limit_usd > ASSET_PROPOSAL_MAX_COST_CAP_USD
      ) {
        throw new AssetJobError(
          "RECONFIRMATION_REQUIRED",
          `asset job 成本上限無效或超過伺服器上限 ${ASSET_PROPOSAL_MAX_COST_CAP_USD}`,
          409,
        );
      }
      if (!job.proposal_id) {
        throw apiError(409, "asset job 缺少 proposal_id", "PROPOSAL_NOT_FOUND");
      }
      const row = getBotProposalById(db.db, job.proposal_id);
      if (!row || row.tenant_id !== tenantId || row.status !== "applied") {
        // N24：proposal provenance 不存在／未 applied 不是這個 runner 的 job；不要翻成 needs_reconcile。
        return;
      }
      const target = JSON.parse(row.target_json) as HarnessProposalTargetV2;
      if (target.kind !== "asset_action" || row.kind !== target.proposalKind) {
        return;
      }
      if (target.proposalKind === "update_asset_metadata") return;
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      const sourceScope = JSON.parse(row.source_scope_json) as Record<string, unknown>;
      const writeTarget = row.write_target_json
        ? (JSON.parse(row.write_target_json) as Record<string, unknown>)
        : null;
      const rawBody = buildAssetActionBodyFromProposal({
        tenant: tenantId,
        sourceScope,
        writeTarget,
        target,
        payload,
      });
      const actorBotId = row.bot_id;
      const requestedProfileId = row.profile_id;
      const ctx = assetActionInput(deps, rawBody, { actorBotId, requestedProfileId });
      if (ctx.assetId !== target.assetId) {
        throw apiError(409, "asset job 目標與 proposal target 不一致", "ASSET_TARGET_MISMATCH");
      }
      if (
        ctx.route.fingerprint !== job.route_fingerprint ||
        ctx.route.profile_id !== job.profile_id ||
        ctx.route.profile_revision !== job.profile_revision
      ) {
        throw apiError(409, "asset route 已變更", "ROUTE_STALE");
      }
      const actionBody = finalizeAssetActionBody(rawBody, ctx);
      const adapter = resolveAssetActionAdapter(deps);
      const guard = job.a2a_task_id ? createA2ATaskSnapshotGuard(deps, db.db) : null;
      const taskId = job.a2a_task_id;
      const refreshA2ATaskAuthorization = (currentJob: AssetJobRecord) => {
        if (!taskId) return { ok: true as const };
        const task = getA2ATaskById(db.db, { taskId, tenantId });
        if (
          !task ||
          task.status !== "waiting_job" ||
          task.pending_job_id !== jobId
        ) {
          return {
            ok: false as const,
            code: "A2A_TASK_STALE",
            message: "A2A task 不在 waiting_job 或 pending_job_id 不符",
          };
        }
        const checked = guard!(task);
        if (!checked.ok) {
          return {
            ok: false as const,
            code: checked.code,
            message: checked.message,
            ...(checked.retryable ? { retryable: true } : {}),
          };
        }
        if (
          checked.executionDigest !== task.confirmation_digest ||
          checked.executionDigest !== task.execution_digest
        ) {
          return {
            ok: false as const,
            code: "A2A_TASK_STALE",
            message: "execution digest 不一致",
          };
        }
        // H1：A2A task 的 budget.max_cost_usd 也是付費 asset job 的伺服器側上限。
        const taskMaxCost = readA2ATaskMaxCostUsd(task);
        if (taskMaxCost === null) {
          return {
            ok: false as const,
            code: "A2A_BUDGET_EXCEEDED",
            message: "A2A task budget.max_cost_usd 無效，拒絕付費執行",
          };
        }
        if (currentJob.cost_limit_usd === null || currentJob.cost_limit_usd > taskMaxCost) {
          return {
            ok: false as const,
            code: "A2A_BUDGET_EXCEEDED",
            message: "asset job 成本上限超過 A2A task budget.max_cost_usd",
          };
        }
        if ((currentJob.estimated_cost_usd ?? 0) > taskMaxCost) {
          return {
            ok: false as const,
            code: "A2A_BUDGET_EXCEEDED",
            message: "asset job 估計成本超過 A2A task budget.max_cost_usd",
          };
        }
        if (currentJob.actual_cost_usd > taskMaxCost) {
          return {
            ok: false as const,
            code: "A2A_BUDGET_EXCEEDED",
            message: "asset job 已知成本超過 A2A task budget.max_cost_usd",
          };
        }
        if (currentJob.actual_cost_unknown) {
          return {
            ok: false as const,
            code: "A2A_BUDGET_UNKNOWN_COST",
            message: "asset job 成本未知，無法確認 A2A task budget；fail closed",
          };
        }
        return { ok: true as const };
      };
      const result = await runAssetGenerationJob({
        db,
        tenantDir,
        jobId,
        routeBinding: ctx.routeBinding,
        refreshRouteBinding: async () => {
          const current = assetActionInput(deps, actionBody, {
            actorBotId,
            requestedProfileId,
          });
          return current.routeBinding;
        },
        ...(job.a2a_task_id ? { refreshA2ATaskAuthorization } : {}),
        adapter,
        confirmed: true,
        ...(deps.assetJobQa ? { qa: deps.assetJobQa } : {}),
      });
      if (
        result.outcome === "reconfirmation_required" ||
        result.outcome === "confirmation_required"
      ) {
        failJob(
          "RECONFIRMATION_REQUIRED",
          result.message ?? "成本超過已確認上限，需重新確認",
        );
      } else {
        assetJobTransientRetryCounts.delete(`${tenantId}:${jobId}`);
      }
    } catch (error) {
      const maybeCode =
        error && typeof error === "object" && "code" in error
          ? (error as { code?: unknown }).code
          : undefined;
      const code =
        error instanceof AssetJobError
          ? error.code
          : typeof maybeCode === "string" && maybeCode
            ? maybeCode
            : "ASSET_JOB_RUN_FAILED";
      const message = error instanceof Error ? error.message : String(error);
      failJob(code, message);
    }
  } finally {
    db.close();
  }
}

export function kickAssetProposalJob(deps: ApiDeps, tenantId: string, jobId: string): void {
  const key = `${tenantId}:${jobId}`;
  if (activeAssetProposalJobs.has(key)) return;
  activeAssetProposalJobs.add(key);
  void runAssetProposalJobById(deps, tenantId, jobId)
    .catch(() => {
      // job／task 狀態由 runner 保存；背景錯誤不可覆蓋主要流程。
    })
    .finally(() => {
      activeAssetProposalJobs.delete(key);
    });
}

function scheduleAssetProposalJobExecution(
  deps: ApiDeps,
  tenantId: string,
  jobId: string,
  delayMs = 0,
): void {
  if (deps.assetJobAutoSchedule === false) return;
  const timer = setTimeout(() => {
    kickAssetProposalJob(deps, tenantId, jobId);
  }, delayMs);
  timer.unref?.();
}

function restoreWaitingJobTask(
  db: DatabaseSync,
  tenantId: string,
  taskId: string,
  jobId: string,
): boolean {
  const info = db
    .prepare(
      `UPDATE a2a_tasks
       SET status = 'waiting_job', error_code = NULL,
           lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE task_id = ? AND tenant_id = ? AND pending_job_id = ?
         AND status IN ('waiting_job', 'needs_reconcile')`,
    )
    .run(new Date().toISOString(), taskId, tenantId, jobId);
  return Number(info.changes) > 0;
}

async function executeAssetProposalAction(
  deps: ApiDeps,
  pending: PendingProposal,
  requestTenant: string,
  proposalRow: BotProposalRow | null,
): Promise<Record<string, unknown>> {
  const target = pending.target;
  if (target.kind !== "asset_action") {
    throw apiError(409, "proposal target 不是 asset_action", "ASSET_TARGET_MISMATCH");
  }
  if (target.tenant !== requestTenant) {
    throw apiError(404, "找不到 proposal", "PROPOSAL_NOT_FOUND");
  }
  if (target.proposalKind === "update_asset_metadata") {
    return executeAssetMetadataProposal(deps, pending, requestTenant, proposalRow);
  }
  const tenantDir = path.join(deps.tenantsRoot, target.tenant);
  const sourceScope = pending.sourceScope as unknown as Record<string, unknown>;
  const writeTarget = pending.writeTarget
    ? (pending.writeTarget as unknown as Record<string, unknown>)
    : null;
  const rawBody = buildAssetActionBodyFromProposal({
    tenant: target.tenant,
    sourceScope,
    writeTarget,
    target,
    payload: pending.payload,
  });
  const actorBotId = proposalRow?.bot_id ?? null;
  const requestedProfileId = proposalRow?.profile_id ?? pending.profileId;
  try {
    const ctx = assetActionInput(deps, rawBody, { actorBotId, requestedProfileId });
    if (ctx.assetId !== target.assetId) {
      throw apiError(409, "asset action 目標與 proposal target 不一致", "ASSET_TARGET_MISMATCH");
    }
    if (ctx.route.fingerprint !== pending.routeFingerprint) {
      throw apiError(409, "asset route 已變更", "ROUTE_STALE");
    }
    const actionBody = finalizeAssetActionBody(rawBody, ctx);
    const params = readAssetGenerationParams(actionBody);
    const adapter = resolveAssetActionAdapter(deps);
    const db = CatalogDb.open(tenantDir);
    try {
      const proposalId = proposalRow?.proposal_id ?? pending.proposalId;
      const a2aTaskId = proposalRow?.a2a_task_id ?? null;
      const created = createAssetGenerationJob({
        db,
        tenantDir,
        assetId: ctx.assetId,
        operation: ctx.operation,
        idempotencyKey: `asset-proposal:${proposalId}`,
        routeBinding: ctx.routeBinding,
        adapter,
        prompt: params.prompt,
        width: params.width,
        height: params.height,
        aspectRatio: params.aspectRatio ?? undefined,
        variantCount: params.variantCount,
        maxGenerations: params.maxGenerations,
        maxQaChecks: params.maxQaChecks,
        costLimitUsd: params.costLimitUsd,
        currency: params.currency,
        sourceVersionId: ctx.currentVersion!.version_id,
        proposalId,
        a2aTaskId,
      });
      // M2：apply handler 只建立 durable job，不在 deployment lock 內等待付費生成；
      // direct（非 A2A）與 A2A 都交由背景 runner 執行（dedup 由 activeAssetProposalJobs 處理）。
      scheduleAssetProposalJobExecution(deps, target.tenant, created.job.id);
      return {
        job_id: created.job.id,
        job_status: created.job.status,
        proposal_id: proposalId,
        reused: created.reused,
        scheduled: true,
      };
    } finally {
      db.close();
    }
  } catch (error) {
    if (error instanceof AssetJobError) {
      throw apiError(error.statusCode, error.message, error.code);
    }
    throw error;
  }
}

function handleAssetJobError(error: unknown): never {
  if (error instanceof AssetJobError) {
    throw apiError(error.statusCode, error.message, error.code);
  }
  throw error;
}

/** 從 responder 例外取得 provider 已呼叫部分的累積 usage（P1-7 多輪後例外）。 */
function readCarriedResponderUsage(error: unknown): unknown {
  if (error instanceof HarnessResponderError && error.usage) return error.usage;
  if (error && typeof error === "object" && "usage" in error) {
    const usage = (error as { usage?: unknown }).usage;
    if (isPlainObject(usage)) return usage;
  }
  return undefined;
}

/** Phase 2A（flag on）context 回應：bot-aware final route + legacy DTO 欄位相容。 */
function buildFlagOnContextResponse(
  deps: ApiDeps,
  query: Record<string, string | undefined>,
  presence: BotPresence,
): HarnessV2ContextResponse {
  const input = parseScopeInputFromQuery(query);
  const { scope, facts, actor } = prepareBotRouterRequest(deps, input, presence);
  // chat 模型不可用 → fail closed（零 provider 呼叫；不 fallback 到舊 assistant_model／角色模型）。
  // 例外：tenant-less setup 頁（舊 v2 client 可無 tenant 載入）沒有 tenant bot store 可解析；
  // 仍回 200 legacy DTO，assistant_model 明確 configured=false + warnings（不讀舊模型），chat/apply 仍 fail closed。
  const tenantlessSetupUnavailable = scope.page === "setup" && scope.tenant === "" && !actor.chat.available;
  if (!actor.chat.available && !tenantlessSetupUnavailable) {
    throw apiError(409, actor.chat.message, actor.chat.reason_code, {
      ...(actor.chat.detail_code ? { detail_code: actor.chat.detail_code } : {}),
    });
  }
  const route = resolveRouteForRequest(deps, scope, facts, readRequestedProfileId(query), actor);
  const routedScope = routeScopeView(scope, route);
  const snapshot = buildV2Snapshot(deps, routedScope, facts, route, actor);
  return {
    ok: true,
    scope: routedScope as unknown as HarnessScopeV2,
    snapshot,
    resolved_route: route as unknown as import("../../shared/types").AssistantRouteView,
    available_profiles: profileSummaries(deps, scope, actor),
    contextKey: computeContextKey(scope, facts),
    responderMode:
      deps.harnessResponder && actor.chat.available && actor.chat.model.credential_ready ? "model" : "offline_rules",
    bot: buildHarnessBotView(actor),
    internal_scope_key: actor.internal_scope_key,
  };
}

export interface BotAwareCapabilitiesResult {
  actor: BotRouterActor;
  scope: ResolvedHarnessScope;
  route: AssistantResolvedRoute;
  models: ReturnType<typeof buildBotPurposeModelsView>;
}

/**
 * Phase 2A（flag on）`GET /api/bots/:botId/capabilities` 的 bot-aware final route：
 * Layer 0 ∩ bot capabilities ∩ profile ∩ Layer 2（含 bot 無條件規則）∩ Pi base。
 * 需要 page 參數（不猜測）；bot／scope 不一致一律 fail closed。
 */
export function buildBotAwareCapabilities(input: {
  deps: ApiDeps;
  botId: string;
  tenant: string;
  query: Record<string, string | undefined>;
}): BotAwareCapabilitiesResult {
  const { deps, botId, tenant, query } = input;
  if (!pickString(query.page)) {
    throw apiError(400, "capabilities final route 必須提供 page 參數", "INVALID_PARAM");
  }
  const scopeInput = parseScopeInputFromQuery({ ...query, tenant });
  const prepared = prepareBotRouterRequest(deps, scopeInput, { present: true, value: botId });
  const route = resolveRouteForRequest(
    deps,
    prepared.scope,
    prepared.facts,
    readRequestedProfileId(query),
    prepared.actor,
  );
  return {
    actor: prepared.actor,
    scope: prepared.scope,
    route,
    models: buildBotPurposeModelsView(prepared.actor),
  };
}

export function resolveA2ARecipientSnapshot(input: {
  deps: ApiDeps;
  tenant: string;
  toBotId: string;
  purpose: A2APurpose;
  sourceScope: Record<string, unknown>;
  writeTarget?: Record<string, unknown> | null;
  fromBotId?: string | null;
}): A2ARecipientSnapshot {
  const { deps, tenant, toBotId, sourceScope, purpose } = input;
  if (input.fromBotId && input.fromBotId === toBotId) {
    throw apiError(409, "sender 不可分派給自己", "A2A_LOOP_DETECTED");
  }
  const page = pickString(sourceScope.page);
  if (!page) throw apiError(400, "source_scope.page 必填", "INVALID_BODY");
  const brand = pickString(sourceScope.brand, sourceScope.brandId, sourceScope.brand_id);
  const campaignId = pickString(
    sourceScope.campaignId,
    sourceScope.campaign_id,
    sourceScope.campaign,
  );
  const stageId = pickString(sourceScope.stageId, sourceScope.stage_id);
  const mode = pickString(sourceScope.mode);
  const workflowId = pickString(sourceScope.workflowId, sourceScope.workflow_id);
  const roleId = pickString(sourceScope.roleId, sourceScope.role_id, sourceScope.roleIntent);
  const assetId = pickString(sourceScope.assetId, sourceScope.asset_id);
  const writeTarget = input.writeTarget ?? null;
  const wtTenant = writeTarget
    ? pickString(writeTarget.tenantId, writeTarget.tenant_id, writeTarget.tenant)
    : null;
  const wtBrand = writeTarget
    ? pickString(writeTarget.brandId, writeTarget.brand_id, writeTarget.brand)
    : null;
  const wtCampaign = writeTarget
    ? pickString(writeTarget.campaignId, writeTarget.campaign_id, writeTarget.campaign)
    : null;
  const query: Record<string, string | undefined> = {
    tenant,
    page,
    ...(brand ? { brand } : {}),
    ...(campaignId ? { campaignId } : {}),
    ...(stageId ? { stageId } : {}),
    ...(mode ? { mode } : {}),
    ...(workflowId ? { workflowId } : {}),
    ...(roleId && assetId ? { roleIntent: roleId } : {}),
    ...(assetId ? { assetId } : {}),
    ...(writeTarget
      ? {
          ...(wtTenant ? { writeTargetTenant: wtTenant } : {}),
          ...(wtBrand ? { writeTargetBrand: wtBrand } : {}),
          ...(wtCampaign ? { writeTargetCampaignId: wtCampaign } : {}),
        }
      : {}),
  };
  try {
    const prepared = prepareBotRouterRequest(
      deps,
      parseScopeInputFromQuery(query),
      { present: true, value: toBotId },
    );
    const resolution =
      purpose === "a2a_summary"
        ? prepared.actor.a2a_summary
        : purpose === "execute"
          ? prepared.actor.execute
          : prepared.actor.review;
    if (!resolution || !resolution.available) {
      throw apiError(409, "recipient 的 purpose 模型不可用", "A2A_RECIPIENT_NOT_ALLOWED");
    }
    const route = resolveRouteForRequest(
      deps,
      prepared.scope,
      prepared.facts,
      null,
      prepared.actor,
    );
    return {
      to_bot_id: prepared.actor.bot_id,
      to_bot_digest: prepared.actor.bot.effective_bot_digest,
      to_resolved_model_digest: resolution.model.resolved_model_digest,
      recipient_route_fingerprint: route.fingerprint,
      recipient_policy_digest: prepared.actor.policy_digest,
      recipient_role_execution_context_digest: prepared.actor.role_execution_context_digest,
      recipient_profile_id: route.profile_id,
      recipient_profile_revision: route.profile_revision,
    };
  } catch (error) {
    if (error instanceof BotRouterError) botRouterApiError(error);
    throw error;
  }
}

export interface DurableDispatchTargetContext {
  payload: A2ADispatchPayload;
  target: Extract<ReturnType<typeof validateA2ADispatchTarget>, { ok: true }>;
  visitedBots: string[];
}

/** confirm／apply／guard／enqueue 共用：解析 payload、parent hop／visited 與 target validation。 */
export function resolveDurableDispatchTarget(
  deps: ApiDeps,
  row: BotProposalRow,
  db?: DatabaseSync,
): DurableDispatchTargetContext {
  let payloadRaw: unknown;
  try {
    payloadRaw = JSON.parse(row.payload_json) as unknown;
  } catch {
    throw apiError(409, "dispatch payload 不是合法 JSON", "A2A_INVALID_BODY");
  }
  const parsed = validateA2ADispatchPayload(payloadRaw);
  if (!parsed.ok) throw apiError(409, parsed.issue.message, parsed.issue.code);
  const payload = parsed.value;
  const tenantDir = path.join(deps.tenantsRoot, row.tenant_id);
  let parentContext: { parentHop: number; visitedBots: string[] } = { parentHop: 0, visitedBots: [] };
  if (payload.parent_task_id) {
    if (db) {
      const parent = resolveA2AParentDispatchContext(db, {
        tenantId: row.tenant_id,
        parentTaskId: payload.parent_task_id,
        senderBotId: row.bot_id,
      });
      if (!parent.ok) throw apiError(409, parent.message, parent.code);
      parentContext = { parentHop: parent.parentHop, visitedBots: parent.visitedBots };
    } else {
      throw apiError(
        409,
        "nested dispatch 需要 parent task 上下文；缺少資料庫連線",
        "A2A_PARENT_CONTEXT_REQUIRED",
      );
    }
  }
  const target = validateA2ADispatchTarget({
    payload,
    senderBotId: row.bot_id,
    tenant: row.tenant_id,
    registryDir: deps.registryDir,
    tenantDir,
    parentHop: parentContext.parentHop,
    visitedBots: parentContext.visitedBots,
  });
  if (!target.ok) throw apiError(409, target.issue.message, target.issue.code);
  const visitedBots = [...new Set([row.bot_id, ...target.visitedBots])];
  return { payload, target, visitedBots };
}

/** Apply 前以當下 sender/recipient 狀態重建 dispatch extension；任何 snapshot／allow-list 漂移在此 fail closed。 */
export function buildDurableDispatchExtension(
  deps: ApiDeps,
  row: BotProposalRow,
  db?: DatabaseSync,
): A2AExtensionMaterial {
  if (row.kind !== "dispatch_a2a_task") {
    throw apiError(409, "proposal 不是 dispatch_a2a_task", "A2A_INVALID_PROPOSAL");
  }
  const context = resolveDurableDispatchTarget(deps, row, db);
  const recipient = resolveA2ARecipientSnapshot({
    deps,
    tenant: row.tenant_id,
    toBotId: context.payload.to_bot_id,
    purpose: context.payload.purpose,
    sourceScope: context.payload.source_scope,
    writeTarget: context.payload.write_target ?? null,
    fromBotId: row.bot_id,
  });
  const extension = buildA2AExtensionFromProposalRow(row, {
    recipient,
    hop: context.target.hop,
    visited_bots: context.visitedBots,
  });
  if (!extension.ok) throw apiError(409, extension.issue.message, extension.issue.code);
  return extension.value;
}

/** Worker claim 前的 snapshot guard：重算 sender/recipient 現況，與 task 凍結欄位及 confirmation_digest 逐項比對。 */
export function createA2ATaskSnapshotGuard(
  deps: ApiDeps,
  db: DatabaseSync,
): A2ATaskSnapshotGuard {
  const fail = (code: string, message: string): A2ATaskSnapshotGuardResult => ({
    ok: false,
    code,
    message,
  });
  return (task: A2ATaskRow): A2ATaskSnapshotGuardResult => {
    try {
      const proposal = getDispatchBotProposalByA2ATaskId(db, {
        tenantId: task.tenant_id,
        taskId: task.task_id,
      });
      if (!proposal) {
        return fail("A2A_TASK_STALE", "找不到已套用的來源 dispatch proposal。");
      }
      if (proposal.status === "applying") {
        return {
          ok: false,
          code: "A2A_PROPOSAL_IN_PROGRESS",
          message: "來源 dispatch proposal 尚在套用中；稍後重試，不標 stale。",
          retryable: true,
        };
      }
      if (proposal.status !== "applied" || !proposal.confirmed_by) {
        return fail("A2A_TASK_STALE", "找不到已套用的來源 dispatch proposal。");
      }
      if (proposal.kind !== "dispatch_a2a_task") {
        return fail("A2A_TASK_STALE", "來源 proposal 不是 dispatch_a2a_task。");
      }
      if (task.execution_digest !== task.confirmation_digest) {
        return fail("A2A_TASK_STALE", "task 的 execution digest 與 confirmation digest 不一致。");
      }
      if (proposal.confirmation_digest !== task.confirmation_digest) {
        return fail("A2A_TASK_STALE", "proposal 與 task 的 confirmation digest 不一致。");
      }
      if (proposal.execution_digest !== task.execution_digest) {
        return fail("A2A_TASK_STALE", "proposal 與 task 的 execution digest 不一致。");
      }
      if (
        proposal.grantor_principal !== task.grantor_principal ||
        proposal.grantor_scope_json !== task.grantor_scope_json ||
        proposal.confirmed_by !== task.confirmed_by ||
        proposal.idempotency_digest !== task.idempotency_digest
      ) {
        return fail("A2A_TASK_STALE", "grantor、確認者或 idempotency digest 已改變。");
      }
      const snapshot = buildDurableProposalExecutionSnapshot(deps, proposal);
      if (!snapshot) {
        return fail("A2A_TASK_STALE", "目前 bot 或模型設定已改變，無法重算 sender snapshot。");
      }
      const extension = buildDurableDispatchExtension(deps, proposal, db);
      const checks: Array<[string, unknown, unknown]> = [
        ["from_bot_id", task.from_bot_id, proposal.bot_id],
        ["from_bot_digest", task.from_bot_digest, snapshot.effective_bot_digest],
        ["from_resolved_model_digest", task.from_resolved_model_digest, snapshot.resolved_model_digest],
        ["sender_route_fingerprint", task.sender_route_fingerprint, snapshot.route_fingerprint],
        ["sender_policy_digest", task.sender_policy_digest, snapshot.policy_digest],
        ["sender_role_execution_context_digest", task.sender_role_execution_context_digest, snapshot.role_execution_context_digest],
        ["to_bot_id", task.to_bot_id, extension.to_bot_id],
        ["to_bot_digest", task.to_bot_digest, extension.to_bot_digest],
        ["to_resolved_model_digest", task.to_resolved_model_digest, extension.to_resolved_model_digest],
        ["recipient_route_fingerprint", task.recipient_route_fingerprint, extension.recipient_route_fingerprint],
        ["recipient_policy_digest", task.recipient_policy_digest, extension.recipient_policy_digest],
        ["recipient_role_execution_context_digest", task.recipient_role_execution_context_digest, extension.recipient_role_execution_context_digest],
        ["recipient_profile_id", task.recipient_profile_id, extension.recipient_profile_id],
        ["recipient_profile_revision", task.recipient_profile_revision, extension.recipient_profile_revision],
        ["handoff_brief", task.handoff_brief, extension.handoff_brief],
        ["purpose", task.purpose, extension.purpose],
        ["max_calls", task.max_calls, extension.budget.max_calls],
        ["source_scope_json", canonicalJson(JSON.parse(task.source_scope_json)), canonicalJson(extension.source_scope)],
        [
          "write_target_json",
          task.write_target_json ? canonicalJson(JSON.parse(task.write_target_json)) : null,
          extension.write_target ? canonicalJson(extension.write_target) : null,
        ],
        ["requested_tools_json", canonicalJson(JSON.parse(task.requested_tools_json)), canonicalJson(extension.requested_tools)],
        ["requested_proposal_kinds_json", canonicalJson(JSON.parse(task.requested_proposal_kinds_json)), canonicalJson(extension.requested_proposal_kinds)],
        ["output_contract_json", canonicalJson(JSON.parse(task.output_contract_json)), canonicalJson(extension.output_contract)],
        ["artifact_grants_json", canonicalJson(JSON.parse(task.artifact_grants_json)), canonicalJson(extension.artifact_grants)],
        ["budget_json", canonicalJson(JSON.parse(task.budget_json)), canonicalJson(extension.budget)],
        ["grantor_grant_count", task.grantor_grant_count, proposal.grantor_grant_count],
        ["parent_task_id", task.parent_task_id, extension.parent_task_id],
        ["hop", task.hop, extension.hop],
        [
          "visited_bots_json",
          canonicalJson([...(JSON.parse(task.visited_bots_json) as string[])].sort()),
          canonicalJson(extension.visited_bots),
        ],
      ];
      for (const [label, frozen, current] of checks) {
        if (frozen !== current) {
          return fail("A2A_TASK_STALE", `${label} 自確認後已改變。`);
        }
      }
      const createdMs = Date.parse(task.created_at);
      const expiresMs = Date.parse(task.expires_at);
      if (
        !Number.isFinite(createdMs) ||
        !Number.isFinite(expiresMs) ||
        Math.abs(expiresMs - (createdMs + extension.ttl_sec * 1000)) > 2000
      ) {
        return fail("A2A_TASK_STALE", "expires_at 與凍結 TTL 不一致。");
      }
      const digest = computeBotProposalConfirmationDigest(
        proposal,
        proposal.confirmed_by,
        snapshot,
        extension,
      );
      if (digest !== task.confirmation_digest) {
        return fail("A2A_TASK_STALE", "重算 execution digest 與 confirmation digest 不一致。");
      }
      return { ok: true, executionDigest: digest };
    } catch (error) {
      return fail(
        "A2A_TASK_STALE",
        error instanceof Error ? error.message : "無法重算 A2A task snapshot。",
      );
    }
  };
}

/** Worker 的 recipient proposal submitter：重建 recipient route，驗 requested capability／payload，寫 bot_proposals 並把 task 轉 waiting_approval。 */
export function createA2ARecipientProposalSubmitter(deps: ApiDeps): A2ARecipientProposalSubmitter {
  return (db, input) => {
    try {
      if (!isPlainObject(input.proposal.payload)) {
        return { ok: false, code: "A2A_INVALID_BODY", message: "proposal payload 必須是物件" };
      }
      const kindRaw = pickString(input.proposal.kind);
      const kind = kindRaw as HarnessProposalKind | undefined;
      if (!kind || !Object.prototype.hasOwnProperty.call(PAYLOAD_KEYS, kind)) {
        return { ok: false, code: "A2A_INVALID_BODY", message: "proposal.kind 不在能力表" };
      }
      const source = input.payload.source_scope;
      const page = pickString(source.page);
      if (!page) return { ok: false, code: "A2A_INVALID_BODY", message: "source_scope.page 必填" };
      const brand = pickString(source.brand, source.brandId, source.brand_id);
      const campaignId = pickString(source.campaignId, source.campaign_id, source.campaign);
      const stageId = pickString(source.stageId, source.stage_id);
      const mode = pickString(source.mode);
      const workflowId = pickString(source.workflowId, source.workflow_id);
      const roleId = pickString(source.roleId, source.role_id, source.roleIntent);
      const assetId = pickString(source.assetId, source.asset_id);
      const writeTarget = input.payload.write_target ?? null;
      const wtTenant = writeTarget ? pickString(writeTarget.tenantId, writeTarget.tenant_id, writeTarget.tenant) : null;
      const wtBrand = writeTarget ? pickString(writeTarget.brandId, writeTarget.brand_id, writeTarget.brand) : null;
      const wtCampaign = writeTarget ? pickString(writeTarget.campaignId, writeTarget.campaign_id, writeTarget.campaign) : null;
      const query: Record<string, string | undefined> = {
        tenant: input.task.tenant_id,
        page,
        ...(brand ? { brand } : {}),
        ...(campaignId ? { campaignId } : {}),
        ...(stageId ? { stageId } : {}),
        ...(mode ? { mode } : {}),
        ...(workflowId ? { workflowId } : {}),
        ...(roleId && assetId ? { roleIntent: roleId } : {}),
        ...(assetId ? { assetId } : {}),
        ...(writeTarget
          ? {
              ...(wtTenant ? { writeTargetTenant: wtTenant } : {}),
              ...(wtBrand ? { writeTargetBrand: wtBrand } : {}),
              ...(wtCampaign ? { writeTargetCampaignId: wtCampaign } : {}),
            }
          : {}),
      };
      const prepared = prepareBotRouterRequest(
        deps,
        parseScopeInputFromQuery(query),
        { present: true, value: input.task.to_bot_id },
      );
      const route = resolveRouteForRequest(
        deps,
        prepared.scope,
        prepared.facts,
        input.task.recipient_profile_id || null,
        prepared.actor,
      );
      if (
        route.fingerprint !== input.task.recipient_route_fingerprint ||
        route.profile_id !== input.task.recipient_profile_id ||
        route.profile_revision !== input.task.recipient_profile_revision
      ) {
        return { ok: false, code: "A2A_TASK_STALE", message: "recipient route／profile 已改變" };
      }
      let requestedKinds: unknown;
      try {
        requestedKinds = JSON.parse(input.task.requested_proposal_kinds_json) as unknown;
      } catch {
        requestedKinds = [];
      }
      if (!Array.isArray(requestedKinds) || !requestedKinds.includes(kind)) {
        return {
          ok: false,
          code: "A2A_CAPABILITY_NOT_AVAILABLE",
          message: "requested_proposal_kinds 未包含此 proposal kind",
        };
      }
      if (!route.proposal_kinds.includes(kind)) {
        return {
          ok: false,
          code: "A2A_CAPABILITY_NOT_AVAILABLE",
          message: "recipient 目前 route 不含此 proposal kind",
        };
      }
      let normalizedPayload = normalizeResponderPayload(kind, input.proposal.payload);
      if (isAssetProposalKind(kind)) {
        normalizedPayload = fillAssetProposalPayload(prepared.scope, kind, normalizedPayload);
      }
      validateKindPayload(kind, normalizedPayload);
      if (isAssetGenerationProposalKind(kind)) {
        const taskMaxCost = readA2ATaskMaxCostUsd(input.task);
        if (taskMaxCost === null) {
          return {
            ok: false,
            code: "A2A_INVALID_BODY",
            message: "task budget.max_cost_usd 必須大於 0 才能提出付費資產提案",
          };
        }
        const requestedCap = Number(normalizedPayload.cost_cap_usd);
        if (requestedCap > taskMaxCost) {
          normalizedPayload.cost_cap_usd = taskMaxCost;
        }
      }
      const target = buildTargetForScope(prepared.scope, kind, normalizedPayload, prepared.actor);
      if (kind === "update_assistant_model") {
        normalizedPayload.expected_sha256 = isBotCutoverActive(deps.tenantsRoot)
          ? readBotStoreOverrideSha(path.join(deps.tenantsRoot, prepared.scope.tenant), "workspace-assistant")
          : buildProviderCenterSnapshot(providerCenterOptionsFor(deps)).config_sha256;
      }
      if (kind === "update_role_model_binding" && target.kind === "tenant_role_model") {
        normalizedPayload.expected_sha256 = readTenantRoleModelState(
          deps,
          target.tenant,
          target.roleId,
        ).sha256;
      }
      const confirmation = buildConfirmation(deps, prepared.scope, kind, target, normalizedPayload);
      const context = resolveDurableProposalContext(deps, prepared.scope, prepared.actor, "chat");
      if (!context || !context.resolvedModelDigest) {
        return { ok: false, code: "A2A_PROPOSAL_CONTEXT_UNAVAILABLE", message: "無法解析 recipient proposal context" };
      }
      const scope = prepared.scope;
      const durableSourceScope = {
        ...scope.sourceScope,
        page: scope.page,
        stage_id: scope.stageId,
        mode: scope.mode,
        role_id: scope.roleId,
        workflow_id: scope.workflowId,
        legacy_workspace: prepared.actor.actor_class === "legacy_workspace",
      };
      const idempotencyDigest = sha256Text(
        canonicalJson({
          digest_version: "idem-v1",
          tenant: scope.tenant,
          kind,
          bot_id: context.botId,
          scope_key: scope.scopeKey,
          target,
          payload: normalizedPayload,
          purpose: "chat",
        }),
      );
      const proposalId = `hpr_${crypto.randomUUID()}`;
      const nowMs = Date.parse(input.now);
      const expiresAt = new Date(
        (Number.isFinite(nowMs) ? nowMs : Date.now()) + 24 * 60 * 60 * 1000,
      ).toISOString();
      db.exec("BEGIN IMMEDIATE");
      try {
        insertBotProposal(db, {
          proposal_id: proposalId,
          tenant_id: scope.tenant,
          bot_id: context.botId,
          bot_revision: context.botRevision,
          effective_bot_digest: context.effectiveBotDigest,
          resolved_model_digest: context.resolvedModelDigest,
          project_config_digest: context.projectConfigDigest,
          role_execution_context_digest: context.roleExecutionContextDigest,
          policy_digest: context.policyDigest,
          conversation_id: input.task.recipient_conversation_id,
          a2a_task_id: input.task.task_id,
          kind,
          scope_key: scope.scopeKey,
          source_scope_json: JSON.stringify(durableSourceScope),
          write_target_json: scope.writeTarget ? JSON.stringify(scope.writeTarget) : null,
          profile_id: route.profile_id,
          profile_revision: route.profile_revision,
          route_fingerprint: route.fingerprint,
          target_json: JSON.stringify(target),
          payload_json: JSON.stringify(normalizedPayload),
          confirmation_json: JSON.stringify(confirmation),
          idempotency_digest: idempotencyDigest,
          idempotency_key: proposalId,
          expires_at: expiresAt,
        });
        const info = db
          .prepare(
            `UPDATE a2a_tasks
             SET status = 'waiting_approval', pending_proposal_id = ?, error_code = NULL,
                 lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
             WHERE task_id = ? AND tenant_id = ? AND status = 'running'
               AND fence_token = ? AND attempt_id = ?`,
          )
          .run(
            proposalId,
            input.now,
            input.task.task_id,
            input.task.tenant_id,
            input.fenceToken,
            input.attemptId,
          );
        if (Number(info.changes) === 0) {
          throw apiError(409, "A2A task 狀態或 fence 已改變", "A2A_TASK_FENCE_MISMATCH");
        }
        db.exec("COMMIT");
        return { ok: true, proposalId };
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // 交易已回滾
        }
        throw error;
      }
    } catch (error) {
      const maybe = error as { code?: unknown; message?: unknown };
      return {
        ok: false,
        code: typeof maybe?.code === "string" ? maybe.code : "A2A_PROPOSAL_INVALID",
        message: error instanceof Error ? error.message : "無法建立 recipient proposal",
      };
    }
  };
}

/** 已確認的 dispatch proposal → a2a_tasks(status=queued)；task 建檔、proposal 連結、audit 同一交易。 */
function enqueueA2ATaskFromProposal(deps: ApiDeps, row: BotProposalRow): Record<string, unknown> {
  if (!isA2AEnabled(deps)) {
    throw apiError(409, "A2A 尚未啟用", "A2A_DISABLED");
  }
  let payloadRaw: unknown;
  try {
    payloadRaw = JSON.parse(row.payload_json) as unknown;
  } catch {
    throw apiError(409, "dispatch payload 不是合法 JSON", "A2A_INVALID_BODY");
  }
  const parsed = validateA2ADispatchPayload(payloadRaw);
  if (!parsed.ok) throw apiError(409, parsed.issue.message, parsed.issue.code);
  const payload = parsed.value;
  if (
    !row.resolved_model_digest ||
    !row.to_bot_id ||
    !row.to_bot_digest ||
    !row.to_resolved_model_digest ||
    !row.recipient_route_fingerprint ||
    !row.recipient_policy_digest ||
    !row.recipient_role_execution_context_digest ||
    !row.recipient_profile_id ||
    row.recipient_profile_revision === null ||
    row.recipient_profile_revision < 1 ||
    !row.confirmation_digest ||
    !row.execution_digest ||
    !row.confirmed_by ||
    !row.confirmed_at ||
    !row.idempotency_digest ||
    !row.grantor_principal ||
    !row.grantor_scope_json
  ) {
    throw apiError(409, "A2A 提案缺少已凍結的 snapshot 或 grantor", "A2A_PROPOSAL_SNAPSHOT_MISSING");
  }
  const tenantDir = path.join(deps.tenantsRoot, row.tenant_id);
  const db = CatalogDb.open(tenantDir);
  try {
    const context = resolveDurableDispatchTarget(deps, row, db.db);
    const target = context.target;
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + payload.ttl_sec * 1000).toISOString();
    const visited = [...context.visitedBots].sort();
    db.db.exec("BEGIN IMMEDIATE");
    try {
      const taskId = insertA2ATask(db.db, {
        tenant_id: row.tenant_id,
        from_bot_id: row.bot_id,
        from_bot_digest: row.effective_bot_digest,
        from_resolved_model_digest: row.resolved_model_digest,
        to_bot_id: row.to_bot_id,
        to_bot_digest: row.to_bot_digest,
        to_resolved_model_digest: row.to_resolved_model_digest,
        grantor_principal: row.grantor_principal,
        grantor_scope_json: row.grantor_scope_json,
        grantor_route_fingerprint: row.grantor_route_fingerprint,
        grantor_grant_count: row.grantor_grant_count,
        sender_policy_digest: row.policy_digest,
        recipient_policy_digest: row.recipient_policy_digest,
        sender_role_execution_context_digest: row.role_execution_context_digest,
        recipient_role_execution_context_digest: row.recipient_role_execution_context_digest,
        parent_task_id: payload.parent_task_id ?? null,
        hop: target.hop,
        visited_bots_json: JSON.stringify(visited),
        origin_conversation_id: row.conversation_id,
        recipient_conversation_id: null,
        source_scope_json: JSON.stringify(payload.source_scope),
        write_target_json: payload.write_target ? JSON.stringify(payload.write_target) : null,
        handoff_brief: payload.handoff_brief,
        requested_tools_json: JSON.stringify(payload.requested_tools),
        requested_proposal_kinds_json: JSON.stringify(payload.requested_proposal_kinds),
        output_contract_json: JSON.stringify(payload.output_contract),
        artifact_grants_json: JSON.stringify(payload.artifact_grants),
        purpose: payload.purpose,
        budget_json: JSON.stringify(payload.budget),
        max_calls: payload.budget.max_calls,
        idempotency_digest: row.idempotency_digest,
        confirmation_digest: row.confirmation_digest,
        execution_digest: row.execution_digest,
        confirmed_by: row.confirmed_by,
        confirmed_at: row.confirmed_at,
        requires_human_confirm: 1,
        status: "queued",
        idempotency_key: row.idempotency_key,
        sender_route_fingerprint: row.route_fingerprint,
        recipient_route_fingerprint: row.recipient_route_fingerprint,
        recipient_profile_id: row.recipient_profile_id,
        recipient_profile_revision: row.recipient_profile_revision,
        expires_at: expiresAt,
        now,
      });
      if (
        !linkBotProposalA2ATask(db.db, {
          proposalId: row.proposal_id,
          tenantId: row.tenant_id,
          taskId,
          now,
        })
      ) {
        throw apiError(409, "無法連結 A2A 任務到提案", "PROPOSAL_CONFLICT");
      }
      insertBotAuditLog(db.db, {
        at: now,
        tenant_id: row.tenant_id,
        bot_id: row.bot_id,
        effective_bot_digest: row.effective_bot_digest,
        resolved_model_digest: row.resolved_model_digest,
        project_config_digest: row.project_config_digest,
        role_execution_context_digest: row.role_execution_context_digest,
        policy_digest: row.policy_digest,
        actor_type: "user",
        actor_id: row.confirmed_by,
        action: "a2a_task_queued",
        scope_key: row.scope_key,
        route_fingerprint: row.route_fingerprint,
        decision: "allow",
        detail_json: JSON.stringify({
          proposal_id: row.proposal_id,
          task_id: taskId,
          to_bot_id: payload.to_bot_id,
        }),
      });
      db.db.exec("COMMIT");
      return { task_id: taskId, a2a_task_id: taskId, status: "queued", to_bot_id: payload.to_bot_id };
    } catch (error) {
      try {
        db.db.exec("ROLLBACK");
      } catch {
        // 交易已回滾
      }
      throw error;
    }
  } finally {
    db.close();
  }
}

/** Worker 重驗 recipient final route：由 task 的 source_scope/write_target 重建 route，供 capability 檢查使用。 */
export function resolveA2ARecipientRouteForWorker(
  deps: ApiDeps,
  task: A2ATaskRow,
): { route: AssistantResolvedRoute; actor: BotRouterActor; scope: ResolvedHarnessScope } {
  const source = JSON.parse(task.source_scope_json) as Record<string, unknown>;
  const page = pickString(source.page);
  if (!page) throw apiError(400, "source_scope.page 必填", "INVALID_BODY");
  const brand = pickString(source.brand, source.brandId, source.brand_id);
  const campaignId = pickString(source.campaignId, source.campaign_id, source.campaign);
  const stageId = pickString(source.stageId, source.stage_id);
  const mode = pickString(source.mode);
  const workflowId = pickString(source.workflowId, source.workflow_id);
  const roleId = pickString(source.roleId, source.role_id, source.roleIntent);
  const assetId = pickString(source.assetId, source.asset_id);
  const writeTarget = task.write_target_json
    ? (JSON.parse(task.write_target_json) as Record<string, unknown>)
    : null;
  const wtTenant = writeTarget ? pickString(writeTarget.tenantId, writeTarget.tenant_id, writeTarget.tenant) : null;
  const wtBrand = writeTarget ? pickString(writeTarget.brandId, writeTarget.brand_id, writeTarget.brand) : null;
  const wtCampaign = writeTarget
    ? pickString(writeTarget.campaignId, writeTarget.campaign_id, writeTarget.campaign)
    : null;
  const query: Record<string, string | undefined> = {
    tenant: task.tenant_id,
    page,
    ...(brand ? { brand } : {}),
    ...(campaignId ? { campaignId } : {}),
    ...(stageId ? { stageId } : {}),
    ...(mode ? { mode } : {}),
    ...(workflowId ? { workflowId } : {}),
    ...(roleId && assetId ? { roleIntent: roleId } : {}),
    ...(assetId ? { assetId } : {}),
    ...(writeTarget
      ? {
          ...(wtTenant ? { writeTargetTenant: wtTenant } : {}),
          ...(wtBrand ? { writeTargetBrand: wtBrand } : {}),
          ...(wtCampaign ? { writeTargetCampaignId: wtCampaign } : {}),
        }
      : {}),
  };
  const prepared = prepareBotRouterRequest(
    deps,
    parseScopeInputFromQuery(query),
    { present: true, value: task.to_bot_id },
  );
  const route = resolveRouteForRequest(
    deps,
    prepared.scope,
    prepared.facts,
    task.recipient_profile_id || null,
    prepared.actor,
  );
  return { route, actor: prepared.actor, scope: prepared.scope };
}

export function registerHarnessV2Routes(app: Hono, deps: ApiDeps): void {
  // Phase 2C P1-1：cutover state 損壞 → 全部 harness v2 API fail closed（不得選舊或新權威）。
  app.use("/api/harness/v2/*", async (_c, next) => {
    if (isBotCutoverStateInvalid(deps.tenantsRoot)) {
      throw apiError(
        409,
        "bot authority cutover state 損壞（fail closed）；請人工修復 cutover state，不得以舊或新權威繼續。",
        "BOT_CUTOVER_STATE_INVALID",
      );
    }
    await next();
  });
  app.get("/api/harness/v2/context", (c) => {
    const query = c.req.query();
    if (isBotRouterActiveForDeps(deps)) {
      // flag on：query 有 botId → explicit bot-aware；沒有 → legacy v2 映射 workspace-assistant。
      return c.json(buildFlagOnContextResponse(deps, query, readBotIdPresence(query)));
    }
    // flag off（預設）：舊路徑完全保持。
    const input = parseScopeInputFromQuery(query);
    let resolved: ReturnType<typeof resolveScopeForRequest>;
    try {
      resolved = resolveScopeForRequest(deps, input);
    } catch (error) {
      if (error instanceof ScopeResolutionError) {
        throw apiError(error.statusCode, error.message, error.code);
      }
      throw error;
    }
    const { scope, facts } = resolved;
    const route = resolveRouteForRequest(deps, scope, facts, readRequestedProfileId(query));
    const routedScope = routeScopeView(scope, route);
    const snapshot = buildV2Snapshot(deps, routedScope, facts, route);
    const response: HarnessV2ContextResponse = {
      ok: true,
      scope: routedScope as unknown as HarnessScopeV2,
      snapshot,
      resolved_route: route as unknown as import("../../shared/types").AssistantRouteView,
      available_profiles: profileSummaries(deps, scope),
      contextKey: computeContextKey(scope, facts),
      responderMode: deps.harnessResponder ? "model" : "offline_rules",
    };
    return c.json(response);
  });

  // Phase 2A（flag on）：新 bot-aware context 端點；必須明確 botId（缺 → 400，不猜測）。
  app.get("/api/harness/v2/bot/context", (c) => {
    if (!isBotRouterActiveForDeps(deps)) {
      throw apiError(404, "找不到路徑或路徑不合法", "BOT_ROUTER_DISABLED");
    }
    const query = c.req.query();
    const presence = readBotIdPresence(query);
    if (!presence.present) {
      throw apiError(400, "bot-aware context 必須提供 botId", "INVALID_BOT_ID");
    }
    return c.json(buildFlagOnContextResponse(deps, query, presence));
  });

/** Phase 2A（flag on）harness v2 chat：同一 ResolvedBotModel(chat) 供 snapshot／vision／prompt／route／usage。 */
async function runFlagOnHarnessChatRequest(
  deps: ApiDeps,
  body: Record<string, unknown>,
  input: HarnessScopeInput,
  sourceScope: Record<string, unknown>,
  requestedProfileId: string | null,
  message: string,
): Promise<HarnessV2ChatResponse> {
  const { scope, facts, actor } = prepareBotRouterRequest(deps, input, readBotIdPresence(body));
  if (!actor.chat.available) {
    // fail closed：零 provider 呼叫；不 fallback 到舊 assistant_model 或角色模型。
    throw apiError(409, actor.chat.message, actor.chat.reason_code, {
      ...(actor.chat.detail_code ? { detail_code: actor.chat.detail_code } : {}),
    });
  }
  assertScopeMatchesSource(scope, sourceScope);
  const contextKey = computeContextKey(scope, facts);
  assertContextKeyFresh(body, contextKey);
  const route = resolveRouteForRequest(deps, scope, facts, requestedProfileId, actor);
  const routedScope = routeScopeView(scope, route);
  const snapshot = buildV2Snapshot(deps, routedScope, facts, route, actor);
  const chatModel = actor.chat.model;

  let reply = "";
  let guard = false;
  let proposal: HarnessProposalV2 | undefined;
  let responderMode: "model" | "offline_rules" = "offline_rules";
  let errorNote: string | undefined;
  let usageRecorded: boolean | undefined;

  const guardDecision = deterministicGuardV2(message, routedScope, facts);
  const runGuard = (): GuardDecision =>
    guardDecision ?? {
      reply: `已收到 ${snapshot.role_name}的訊息；目前沒有可執行提案，請補充具體目標或數據。`,
    };

  if (deps.harnessResponder && chatModel.credential_ready) {
    try {
      const availableModels = buildProviderCenterSnapshot(
        providerCenterOptionsFor(deps),
      ).enabled_llm_models.map((item) => ({
        provider: item.provider,
        model: item.model,
        label: item.label,
        capabilities: item.capabilities,
      }));
      const responded = await deps.harnessResponder({
        ...body,
        tenant: scope.tenant,
        brand: scope.brand,
        message,
        mode: scope.mode,
        scope: routedScope,
        harness_route: route,
        harness: snapshot,
        bot_id: actor.bot_id,
        resolved_bot_model: chatModel,
        current_assistant_model: snapshot.assistant_model ?? null,
        current_role_model: snapshot.role_execution_model ?? null,
        available_models: availableModels,
        history: body.history,
        tool_executor: async (call: { name: string; arguments: Record<string, unknown> }) => {
          const result = await executeAssistantTool({
            route,
            tool: call.name,
            args: call.arguments,
            tenantsRoot: deps.tenantsRoot,
          });
          return result.attachments
            ? { result: result.result, attachments: result.attachments }
            : result.result;
        },
      });
      const record = isPlainObject(responded) ? responded : {};
      const parsedReply = pickString(record.reply, record.message, record.text);
      if (!parsedReply) {
        throw new Error("harness responder 未回傳 reply 文字");
      }
      reply = parsedReply;
      if (record.guard === true) guard = true;
      responderMode = record.responderMode === "offline_rules" ? "offline_rules" : "model";
      // §4.5 / review P1-2：offline_rules（未呼叫模型）不得核發 mutation proposal。
      const rawProposal =
        responderMode === "model" && isPlainObject(record.proposal) ? record.proposal : undefined;
      if (rawProposal) {
        const built = tryBuildProposal(deps, routedScope, rawProposal, route, actor);
        if (built.ok) {
          proposal = built.proposal;
        } else {
          reply += `（提案已降級為文字建議：${built.reason}）`;
        }
      }
      if (typeof record.error === "string" && record.error) {
        errorNote = record.error;
      }
      if (responderMode === "model") {
        try {
          recordHarnessChatUsage(deps, actor, scope, record.usage);
          usageRecorded = true;
        } catch (usageError) {
          usageRecorded = false;
          const usageMessage = sanitizeErrorMessage(
            usageError instanceof Error ? usageError.message : String(usageError),
          );
          errorNote = errorNote ? `${errorNote}；usage 寫入失敗：${usageMessage}` : `usage 寫入失敗：${usageMessage}`;
        }
      }
    } catch (error) {
      // 模型失敗 → 明確繁中錯誤 + offline_rules fallback（與舊路徑相同）。
      // offline_rules 不得核發 proposal（review P1-2）；provider 已呼叫的部分若有累積 usage 仍須落帳。
      responderMode = "offline_rules";
      const errorMessage = error instanceof Error ? error.message : String(error);
      const guardFallback = runGuard();
      reply = guardFallback.guard ? guardFallback.reply : errorMessage;
      guard = guardFallback.guard === true;
      errorNote = errorMessage;
      const carriedUsage = readCarriedResponderUsage(error);
      if (carriedUsage !== undefined) {
        try {
          recordHarnessChatUsage(deps, actor, scope, carriedUsage);
          usageRecorded = true;
        } catch (usageError) {
          usageRecorded = false;
          const usageMessage = sanitizeErrorMessage(
            usageError instanceof Error ? usageError.message : String(usageError),
          );
          errorNote = `${errorNote}；usage 寫入失敗：${usageMessage}`;
        }
      }
    }
  } else {
    const decided = runGuard();
    reply = decided.reply;
    guard = decided.guard === true;
    // offline（無 responder 或 credential 未就緒）只回文字；不建立 proposal／不呼叫 tool。
    if (deps.harnessResponder && !chatModel.credential_ready) {
      // §4.5：chat 可降級 offline_rules，但必須據實回報 responderMode 與原因。
      errorNote = snapshot.assistant_model?.missing_reason ?? "bot 模型金鑰未就緒；未呼叫模型。";
    }
  }

  return {
    ok: true,
    scope: routedScope as unknown as HarnessScopeV2,
    resolved_route: route as unknown as import("../../shared/types").AssistantRouteView,
    contextKey,
    responderMode,
    reply,
    ...(guard ? { guard: true } : {}),
    ...(proposal ? { proposal } : {}),
    ...(errorNote ? { error: errorNote } : {}),
    bot: buildHarnessBotView(actor),
    internal_scope_key: actor.internal_scope_key,
    ...(usageRecorded !== undefined ? { usage_recorded: usageRecorded } : {}),
  };
}

  app.post("/api/harness/v2/chat", async (c) => {
    const body = await readJsonBody(c);
    requireScopeVersion(body);
    const sourceScope = requireSourceScope(body);
    const input = readScopeInput(body);
    const requestedProfileId = readRequestedProfileId(body);
    const message = requireString(body.message, "message");
    if (message.length > MAX_COPY_CHARS * 2) {
      throw apiError(400, "message 超過長度上限", "INVALID_BODY");
    }
    if (isBotRouterActiveForDeps(deps)) {
      return c.json(
        await runFlagOnHarnessChatRequest(deps, body, input, sourceScope, requestedProfileId, message),
      );
    }

    let resolved: ReturnType<typeof resolveScopeForRequest>;
    try {
      resolved = resolveScopeForRequest(deps, input);
    } catch (error) {
      if (error instanceof ScopeResolutionError) {
        throw apiError(error.statusCode, error.message, error.code);
      }
      throw error;
    }
    const { scope, facts } = resolved;
    assertScopeMatchesSource(scope, sourceScope);
    const contextKey = computeContextKey(scope, facts);
    assertContextKeyFresh(body, contextKey);

    // Phase 2C H9：cutoff 已公告（preparing marker）→ 舊路徑 chat 一律 409 LEGACY_CUTOFF，不再呼叫 responder／核發舊提案。
    // （已 cutover 時 isBotRouterActiveForDeps 會走 bot-aware 路徑，不在這裡。）
    const cutoverRead = readBotCutoverState(deps.tenantsRoot);
    const cutoffEpoch = readEffectiveCutoverEpoch(deps.tenantsRoot);
    if (cutoverRead.active || cutoffEpoch !== null) {
      throw apiError(
        409,
        "bot authority cutover 已公告 cutoff：舊 /api/harness/v2/chat 路徑不再處理對話或核發舊提案；請改用 cutover 後 bot-aware 路徑。",
        "LEGACY_CUTOFF",
        { authority_mode: cutoverRead.active ? "cutover" : "preparing", cutover_epoch: cutoffEpoch },
      );
    }

    const route = resolveRouteForRequest(deps, scope, facts, requestedProfileId);
    const routedScope = routeScopeView(scope, route);
    const snapshot = buildV2Snapshot(deps, routedScope, facts, route);
    let reply = "";
    let guard = false;
    let proposal: HarnessProposalV2 | undefined;
    let responderMode: "model" | "offline_rules" = deps.harnessResponder ? "model" : "offline_rules";
    let errorNote: string | undefined;

    const guardDecision = deterministicGuardV2(message, routedScope, facts);
    const runGuard = (): GuardDecision =>
      guardDecision ?? {
        reply: `已收到 ${snapshot.role_name}的訊息；目前沒有可執行提案，請補充具體目標或數據。`,
      };

    if (deps.harnessResponder) {
      try {
        const availableModels = buildProviderCenterSnapshot(
          providerCenterOptionsFor(deps),
        ).enabled_llm_models.map((item) => ({
          provider: item.provider,
          model: item.model,
          label: item.label,
          capabilities: item.capabilities,
        }));
        const responded = await deps.harnessResponder({
          ...body,
          tenant: scope.tenant,
          brand: scope.brand,
          message,
          mode: scope.mode,
          scope: routedScope,
          harness_route: route,
          harness: snapshot,
          current_assistant_model: snapshot.assistant_model ?? null,
          current_role_model: snapshot.role_execution_model ?? null,
          available_models: availableModels,
          history: body.history,
          tool_executor: async (call: { name: string; arguments: Record<string, unknown> }) => {
            const result = await executeAssistantTool({
              route,
              tool: call.name,
              args: call.arguments,
              tenantsRoot: deps.tenantsRoot,
            });
            return result.attachments
              ? { result: result.result, attachments: result.attachments }
              : result.result;
          },
        });
        const record = isPlainObject(responded) ? responded : {};
        const parsedReply = pickString(record.reply, record.message, record.text);
        if (!parsedReply) {
          throw new Error("harness responder 未回傳 reply 文字");
        }
        reply = parsedReply;
        if (record.guard === true) guard = true;
        const rawProposal = isPlainObject(record.proposal) ? record.proposal : undefined;
        if (rawProposal) {
          const built = tryBuildProposal(deps, routedScope, rawProposal, route);
          if (built.ok) {
            proposal = built.proposal;
          } else {
            reply += `（提案已降級為文字建議：${built.reason}）`;
          }
        }
        if (typeof record.error === "string" && record.error) {
          errorNote = record.error;
        }
      } catch (error) {
        // 無金鑰/模型失敗 → 明確繁中錯誤 + offline_rules fallback（plan §3）。
        responderMode = "offline_rules";
        const errorMessage = error instanceof Error ? error.message : String(error);
        const guardFallback = runGuard();
        reply = guardFallback.guard ? guardFallback.reply : errorMessage;
        guard = guardFallback.guard === true;
        if (guardFallback.kind && guardFallback.payload) {
          const built = tryBuildProposal(deps, routedScope, { kind: guardFallback.kind, payload: guardFallback.payload }, route);
          if (built.ok) proposal = built.proposal;
        }
        errorNote = errorMessage;
      }
    } else {
      const decided = runGuard();
      reply = decided.reply;
      guard = decided.guard === true;
      if (decided.kind && decided.payload) {
        const built = tryBuildProposal(deps, routedScope, { kind: decided.kind, payload: decided.payload }, route);
        if (built.ok) {
          proposal = built.proposal;
        } else {
          reply += `（提案已降級為文字建議：${built.reason}）`;
        }
      }
    }

    const response: HarnessV2ChatResponse = {
      ok: true,
      scope: routedScope as unknown as HarnessScopeV2,
      resolved_route: route as unknown as import("../../shared/types").AssistantRouteView,
      contextKey,
      responderMode,
      reply,
      ...(guard ? { guard: true } : {}),
      ...(proposal ? { proposal } : {}),
      ...(errorNote ? { error: errorNote } : {}),
    };
    return c.json(response);
  });

  app.post("/api/harness/v2/assets/plan", async (c) => {
    const body = await readJsonBody(c);
    try {
      const ctx = assetActionInput(deps, body);
      const actionBody = withSavedRegenerateSpec(body, ctx);
      const params = readAssetGenerationParams(actionBody);
      const adapter = resolveAssetActionAdapter(deps);
      const tenantDir = path.join(deps.tenantsRoot, ctx.scope.tenant);
      const db = CatalogDb.open(tenantDir);
      try {
        const plan = previewAssetGenerationPlan({
          db,
          tenantDir,
          assetId: ctx.assetId,
          operation: ctx.operation,
          routeBinding: ctx.routeBinding,
          adapter,
          prompt: params.prompt,
          width: params.width,
          height: params.height,
          aspectRatio: params.aspectRatio ?? undefined,
          variantCount: params.variantCount,
          maxGenerations: params.maxGenerations,
          maxQaChecks: params.maxQaChecks,
          costLimitUsd: params.costLimitUsd,
          currency: params.currency,
          sourceVersionId: ctx.currentVersion!.version_id,
        });
        return c.json({
          ok: true,
          planId: crypto.randomUUID(),
          plan,
          route: ctx.route,
          asset: {
            id: ctx.asset!.id,
            tenant_id: ctx.asset!.tenant_id,
            brand_id: ctx.asset!.brand_id,
            campaign_id: ctx.asset!.campaign_id,
            asset_type: ctx.asset!.asset_type,
            file_path: ctx.asset!.file_path,
          },
          current_version: ctx.currentVersion,
          requiresConfirmation: true,
        });
      } finally {
        db.close();
      }
    } catch (error) {
      handleAssetJobError(error);
    }
  });

  app.post("/api/harness/v2/assets/execute", async (c) => {
    const body = await readJsonBody(c);
    if (body.confirmed !== true) {
      throw apiError(400, "尚未確認執行付費生成", "CONFIRMATION_REQUIRED");
    }
    try {
      const ctx = assetActionInput(deps, body);
      const actionBody = withSavedRegenerateSpec(body, ctx);
      const params = readAssetGenerationParams(actionBody);
      const adapter = resolveAssetActionAdapter(deps);
      const tenantDir = path.join(deps.tenantsRoot, ctx.scope.tenant);
      const planId =
        pickString(body.planId, body.plan_id, body.idempotencyKey, body.idempotency_key) ??
        `asset-plan-${crypto.randomUUID()}`;
      const reconfirmRaw = body.reconfirmedCostLimitUsd ?? body.reconfirmed_cost_limit_usd;
      const reconfirmedCostLimitUsd =
        reconfirmRaw === undefined || reconfirmRaw === null || reconfirmRaw === ""
          ? undefined
          : Number(reconfirmRaw);
      if (
        reconfirmedCostLimitUsd !== undefined &&
        (!Number.isFinite(reconfirmedCostLimitUsd) || reconfirmedCostLimitUsd < 0)
      ) {
        throw apiError(400, "reconfirmedCostLimitUsd 不合法", "INVALID_BODY");
      }
      if (
        reconfirmedCostLimitUsd !== undefined &&
        reconfirmedCostLimitUsd > ASSET_PROPOSAL_MAX_COST_CAP_USD
      ) {
        throw apiError(
          400,
          `reconfirmedCostLimitUsd 超過伺服器上限 ${ASSET_PROPOSAL_MAX_COST_CAP_USD}`,
          "ASSET_COST_CAP_EXCEEDS_SERVER_MAX",
        );
      }
      const db = CatalogDb.open(tenantDir);
      try {
        const suppliedProposalId = pickString(body.proposalId, body.proposal_id) ?? null;
        if (suppliedProposalId) {
          const proposalRow = getBotProposalById(db.db, suppliedProposalId);
          if (!proposalRow || proposalRow.tenant_id !== ctx.scope.tenant) {
            throw apiError(404, "找不到 asset proposal", "PROPOSAL_NOT_FOUND");
          }
          if (proposalRow.status !== "applied") {
            throw apiError(409, "asset proposal 尚未套用", "PROPOSAL_NOT_APPLIED");
          }
          if (
            proposalRow.kind !== "revise_asset" &&
            proposalRow.kind !== "regenerate_asset" &&
            proposalRow.kind !== "create_asset_variant"
          ) {
            throw apiError(409, "proposal 不是可付費 asset 提案", "ASSET_TARGET_MISMATCH");
          }
        }
        const created = createAssetGenerationJob({
          db,
          tenantDir,
          assetId: ctx.assetId,
          operation: ctx.operation,
          idempotencyKey: planId,
          routeBinding: ctx.routeBinding,
          adapter,
          prompt: params.prompt,
          width: params.width,
          height: params.height,
          aspectRatio: params.aspectRatio ?? undefined,
          variantCount: params.variantCount,
          maxGenerations: params.maxGenerations,
          maxQaChecks: params.maxQaChecks,
          costLimitUsd: params.costLimitUsd,
          currency: params.currency,
          sourceVersionId: ctx.currentVersion!.version_id,
          proposalId: suppliedProposalId ?? undefined,
        });
        let result: Awaited<ReturnType<typeof runAssetGenerationJob>>;
        try {
          result = await runAssetGenerationJob({
            db,
            tenantDir,
            jobId: created.job.id,
            routeBinding: ctx.routeBinding,
            refreshRouteBinding: () => assetActionInput(deps, body).routeBinding,
            adapter,
            confirmed: true,
            ...(reconfirmedCostLimitUsd !== undefined ? { reconfirmedCostLimitUsd } : {}),
            ...(deps.assetJobQa ? { qa: deps.assetJobQa } : {}),
          });
        } catch (error) {
          if (
            error instanceof AssetJobError &&
            (error.code === "CUTOVER_LOCK_BUSY" ||
              error.code === "A2A_PROPOSAL_IN_PROGRESS")
          ) {
            classifyTransientDirectAssetJobFailure(
              db,
              tenantDir,
              created.job.id,
              error.code,
              error.message,
            );
          }
          throw error;
        }
        return c.json({
          ok: true,
          planId,
          created: !created.reused,
          job: result.job,
          outcome: result.outcome,
          versions: result.versions ?? [],
          ...(result.estimatedCostUsd !== undefined ? { estimatedCostUsd: result.estimatedCostUsd } : {}),
          ...(result.message ? { message: result.message } : {}),
        });
      } finally {
        db.close();
      }
    } catch (error) {
      handleAssetJobError(error);
    }
  });

  app.get("/api/harness/v2/assets/:tenant/:assetId/versions", (c) => {
    const tenant = requireString(c.req.param("tenant"), "tenant");
    const assetId = Number(c.req.param("assetId"));
    if (!Number.isInteger(assetId) || assetId <= 0) {
      throw apiError(400, "assetId 不合法", "INVALID_BODY");
    }
    const tenantDir = path.join(deps.tenantsRoot, tenant);
    if (!fs.existsSync(tenantDir)) throw apiError(404, "找不到 tenant", "NOT_FOUND");
    const db = CatalogDb.open(tenantDir);
    try {
      const asset = db.getAssetById(assetId);
      if (!asset || asset.tenant_id !== tenant) {
        throw apiError(404, `找不到資產：${assetId}`, "NOT_FOUND");
      }
      const versions = db.listAssetVersions(assetId).map((version) => ({
        ...version,
        file_url: `/files/${encodeURIComponent(tenant)}/${version.file_path
          .split("/")
          .map(encodeURIComponent)
          .join("/")}`,
      }));
      const current = db.getCurrentAssetVersion(assetId);
      const jobs = db.listAssetJobs(assetId).slice(-20);
      return c.json({
        ok: true,
        asset_id: assetId,
        current_version_id: current?.version_id ?? null,
        versions,
        jobs,
      });
    } finally {
      db.close();
    }
  });

  app.post("/api/harness/v2/assets/jobs/:jobId/cancel", async (c) => {
    const jobId = requireString(c.req.param("jobId"), "jobId");
    const body = await readJsonBody(c);
    const tenant = requireString(pickString(body.tenant, c.req.query("tenant")), "tenant");
    const tenantDir = path.join(deps.tenantsRoot, tenant);
    if (!fs.existsSync(tenantDir)) throw apiError(404, "找不到 tenant", "NOT_FOUND");
    const db = CatalogDb.open(tenantDir);
    try {
      const job = db.getAssetJob(jobId);
      if (!job || job.tenant_id !== tenant) {
        throw apiError(404, `找不到 asset job：${jobId}`, "NOT_FOUND");
      }
      const cancelled = cancelAssetJob(db, jobId);
      return c.json({ ok: true, job: cancelled });
    } catch (error) {
      handleAssetJobError(error);
    } finally {
      db.close();
    }
  });

  // H3 operator path：generating 中斷（付費結果未知）時人工觸發 staging 對帳；不呼叫 provider。
  // 有 staging → generated 並由背景 runner 續跑 QA/commit；無 staging → failed 並同步 task。
  app.post("/api/harness/v2/assets/jobs/:jobId/reconcile", async (c) => {
    const jobId = requireString(c.req.param("jobId"), "jobId");
    const body = await readJsonBody(c);
    const tenant = requireString(pickString(body.tenant, c.req.query("tenant")), "tenant");
    const tenantDir = path.join(deps.tenantsRoot, tenant);
    if (!fs.existsSync(tenantDir)) throw apiError(404, "找不到 tenant", "NOT_FOUND");
    const db = CatalogDb.open(tenantDir);
    try {
      const job = db.getAssetJob(jobId);
      if (!job || job.tenant_id !== tenant) {
        throw apiError(404, `找不到 asset job：${jobId}`, "NOT_FOUND");
      }
      const reconciled = reconcileAssetJobWithGuards({
        db,
        jobId,
        tenantDir,
        force: body.force === true,
      });
      if (job.a2a_task_id && ["planned", "generated", "qa"].includes(reconciled.status)) {
        restoreWaitingJobTask(db.db, tenant, job.a2a_task_id, jobId);
      }
      assetJobTransientRetryCounts.delete(`${tenant}:${jobId}`);
      const proposalBacked = reconciled.proposal_id
        ? (() => {
            const proposalRow = getBotProposalById(db.db, reconciled.proposal_id);
            return (
              proposalRow?.tenant_id === tenant &&
              proposalRow.status === "applied" &&
              (proposalRow.kind === "revise_asset" ||
                proposalRow.kind === "regenerate_asset" ||
                proposalRow.kind === "create_asset_variant")
            );
          })()
        : false;
      const costCapValid =
        reconciled.cost_limit_usd !== null &&
        Number.isFinite(reconciled.cost_limit_usd) &&
        reconciled.cost_limit_usd > 0 &&
        reconciled.cost_limit_usd <= ASSET_PROPOSAL_MAX_COST_CAP_USD;
      if (proposalBacked && costCapValid && ["planned", "generated", "qa"].includes(reconciled.status)) {
        scheduleAssetProposalJobExecution(deps, tenant, jobId);
      }
      return c.json({ ok: true, job: reconciled });
    } catch (error) {
      handleAssetJobError(error);
    } finally {
      db.close();
    }
  });

  // H2/H3 operator path：needs_reconcile job 以「當前」route／digest／成本／明確確認重驗後恢復；
  // 只供 proposal-backed asset job；A2A task 仍可等待（waiting_job 或 needs_reconcile 且 pending_job_id 對齊）。
  app.post("/api/harness/v2/assets/jobs/:jobId/resume", async (c) => {
    const jobId = requireString(c.req.param("jobId"), "jobId");
    const body = await readJsonBody(c);
    const tenant = requireString(pickString(body.tenant, c.req.query("tenant")), "tenant");
    const tenantDir = path.join(deps.tenantsRoot, tenant);
    if (!fs.existsSync(tenantDir)) throw apiError(404, "找不到 tenant", "NOT_FOUND");
    const db = CatalogDb.open(tenantDir);
    try {
      const job = db.getAssetJob(jobId);
      if (!job || job.tenant_id !== tenant) {
        throw apiError(404, `找不到 asset job：${jobId}`, "NOT_FOUND");
      }
      if (!job.proposal_id) {
        throw apiError(409, "asset job 缺少 proposal 來源，無法驗證目前 route", "PROPOSAL_NOT_FOUND");
      }
      const row = getBotProposalById(db.db, job.proposal_id);
      if (!row || row.tenant_id !== tenant) {
        throw apiError(404, "找不到 asset proposal", "PROPOSAL_NOT_FOUND");
      }
      if (row.status !== "applied") {
        throw apiError(409, "asset proposal 尚未套用", "PROPOSAL_NOT_APPLIED");
      }
      const target = JSON.parse(row.target_json) as HarnessProposalTargetV2;
      if (
        target.kind !== "asset_action" ||
        target.proposalKind === "update_asset_metadata" ||
        row.kind !== target.proposalKind
      ) {
        throw apiError(409, "asset job proposal 不是可付費 asset_action", "ASSET_TARGET_MISMATCH");
      }
      if (job.a2a_task_id) {
        const task = getA2ATaskById(db.db, { taskId: job.a2a_task_id, tenantId: tenant });
        const resumableTask =
          task &&
          task.pending_job_id === jobId &&
          (task.status === "waiting_job" || task.status === "needs_reconcile");
        if (!resumableTask) {
          throw apiError(
            409,
            "A2A task 不在 waiting_job／可恢復 needs_reconcile 或 pending_job_id 不符",
            "A2A_TASK_NOT_RECOVERABLE",
          );
        }
      }
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      const sourceScope = JSON.parse(row.source_scope_json) as Record<string, unknown>;
      const writeTarget = row.write_target_json
        ? (JSON.parse(row.write_target_json) as Record<string, unknown>)
        : null;
      const rawBody = buildAssetActionBodyFromProposal({
        tenant,
        sourceScope,
        writeTarget,
        target,
        payload,
      });
      const ctx = assetActionInput(deps, rawBody, {
        actorBotId: row.bot_id,
        requestedProfileId: row.profile_id,
      });
      if (ctx.assetId !== target.assetId) {
        throw apiError(409, "asset job 目標與 proposal target 不一致", "ASSET_TARGET_MISMATCH");
      }
      const rawLimit = body.reconfirmedCostLimitUsd ?? body.reconfirmed_cost_limit_usd;
      let reconfirmedCostLimitUsd: number | undefined;
      if (rawLimit !== undefined && rawLimit !== null && rawLimit !== "") {
        const parsedLimit = Number(rawLimit);
        if (!Number.isFinite(parsedLimit) || parsedLimit <= 0) {
          throw apiError(400, "reconfirmedCostLimitUsd 不合法", "INVALID_BODY");
        }
        if (parsedLimit > ASSET_PROPOSAL_MAX_COST_CAP_USD) {
          throw apiError(
            400,
            `reconfirmedCostLimitUsd 超過伺服器上限 ${ASSET_PROPOSAL_MAX_COST_CAP_USD}`,
            "ASSET_COST_CAP_EXCEEDS_SERVER_MAX",
          );
        }
        reconfirmedCostLimitUsd = parsedLimit;
      }
      const adapter = resolveAssetActionAdapter(deps);
      const resumed = resumeAssetJobAfterCutoverReconcile({
        db,
        tenantDir,
        jobId,
        currentRouteBinding: ctx.routeBinding,
        confirmed: body.confirmed === true,
        adapter,
        ...(reconfirmedCostLimitUsd !== undefined ? { reconfirmedCostLimitUsd } : {}),
      });
      if (job.a2a_task_id) {
        restoreWaitingJobTask(db.db, tenant, job.a2a_task_id, jobId);
      }
      assetJobTransientRetryCounts.delete(`${tenant}:${jobId}`);
      if (["planned", "generated", "qa"].includes(resumed.job.status)) {
        scheduleAssetProposalJobExecution(deps, tenant, jobId);
      }
      return c.json({
        ok: true,
        job: resumed.job,
        outcome: resumed.outcome,
        from_status: resumed.from_status,
        estimated_cost_usd: resumed.estimated_cost_usd,
      });
    } catch (error) {
      handleAssetJobError(error);
    } finally {
      db.close();
    }
  });

  app.post("/api/harness/v2/apply", async (c) => {
    const body = await readJsonBody(c);
    requireScopeVersion(body);
    const sourceScope = requireSourceScope(body);
    const proposalId = requireString(body.proposalId, "proposalId");
    if (!isPlainObject(body.target)) {
      throw apiError(400, "target 必填（discriminated union 物件）", "INVALID_BODY");
    }
    const input = readScopeInput(body);
    const requestedProfileId = readRequestedProfileId(body);

    let botActor: BotRouterActor | null = null;
    let resolved: ReturnType<typeof resolveScopeForRequest>;
    if (isBotRouterActiveForDeps(deps)) {
      // flag on：與 chat 同一 bot-aware route 解析（fingerprint 才對得上 pending proposal）。
      const prepared = prepareBotRouterRequest(deps, input, readBotIdPresence(body));
      if (!prepared.actor.chat.available) {
        throw apiError(409, prepared.actor.chat.message, prepared.actor.chat.reason_code, {
          ...(prepared.actor.chat.detail_code ? { detail_code: prepared.actor.chat.detail_code } : {}),
        });
      }
      resolved = { scope: prepared.scope, facts: prepared.facts };
      botActor = prepared.actor;
    } else {
      try {
        resolved = resolveScopeForRequest(deps, input);
      } catch (error) {
        if (error instanceof ScopeResolutionError) {
          throw apiError(error.statusCode, error.message, error.code);
        }
        throw error;
      }
    }
    const { scope, facts } = resolved;
    assertScopeMatchesSource(scope, sourceScope);
    let earlyResponse: ReturnType<typeof c.json> | null = null;
    let pendingRef: PendingProposal | null = null;
    let durableApply: {
      row: BotProposalRow;
      snapshot: BotProposalExecutionSnapshot;
      a2aExtension?: unknown;
    } | null = null;
    const execHolder: { promise: Promise<{ result: Record<string, unknown> }> | null } = { promise: null };
    const runApplyLocked = (): void => {
    const cutoverRead = readBotCutoverState(deps.tenantsRoot);
    // effective cutoff epoch：preparing marker 的 epoch（cutoff 已公告）或 state.cutover_epoch。
    const cutoverEpoch = readEffectiveCutoverEpoch(deps.tenantsRoot);
    const cutoverAnnounced = cutoverRead.active || cutoverEpoch !== null;
    const pending = pendingProposals.get(proposalId);
    pendingRef = pending ?? null;
    if (pending && pending.cutoverEpoch !== cutoverEpoch) {
      // Phase 2C cutoff：cutoff 前核發的舊 pending 一律 LEGACY_CUTOFF（不是 PROPOSAL_NOT_FOUND／ROUTE_STALE）。
      throw apiError(
        409,
        "proposal 於 bot authority cutover cutoff 前核發；舊路徑 pending 已失效，請以 cutover 後的 bot-aware 路徑重新產生提案。",
        "LEGACY_CUTOFF",
      );
    }
    if (isBotCutoverWriteFrozen(deps.tenantsRoot)) {
      if (!cutoverRead.active && cutoverEpoch !== null) {
        // H9：preparing（cutoff 已公告但尚未 cutover）→ 舊 apply 路徑一律 409 LEGACY_CUTOFF（含缺失 proposal）。
        throw apiError(
          409,
          "bot authority cutover 已公告 cutoff：舊 /api/harness/v2/apply 路徑不再處理舊提案；請改用 cutover 後 bot-aware 路徑。",
          "LEGACY_CUTOFF",
          { authority_mode: "preparing", cutover_epoch: cutoverEpoch },
        );
      }
      // cutover 後 reversing：全域停寫（含 apply 既有 bot-aware pending）。
      throw apiError(
        409,
        "bot authority cutover 進行中（preparing／reversing）：全域停寫，暫停套用 proposal。",
        "CUTOVER_FROZEN",
      );
    }
    if (!pending) {
      // contextKey freshness 只在「首次套用」前檢查；冪等重試（double click/retry）放行，
      // 因為資料指紋可能正是被上一次套用更新（如 route_s3 寫 campaign_state）。
      assertContextKeyFresh(body, computeContextKey(scope, facts));
      if (cutoverAnnounced) {
        // cutover／cutoff 後不再有「舊路徑 pending」語意：一律 LEGACY_CUTOFF（避免跨 process／restart 誤導成 NOT_FOUND）。
        throw apiError(
          409,
          "舊路徑 proposal 已於 bot authority cutover cutoff（不再核發舊提案）；請以 bot-aware 路徑重新產生提案。",
          "LEGACY_CUTOFF",
        );
      }
      throw apiError(404, `找不到 proposalId：${proposalId}（跨 process/restart 後請重新產生提案）`, "PROPOSAL_NOT_FOUND");
    }
    if (pending.scopeKey !== scope.scopeKey) {
      throw apiError(409, "proposal 屬於其他 scope，拒絕跨 scope 套用", "CROSS_SCOPE");
    }
    if (JSON.stringify(body.target) !== JSON.stringify(pending.target)) {
      throw apiError(409, "target 與 server 核發的提案不符（可能被竄改）", "TAMPERED_TARGET");
    }
    const durableTenantDir = path.join(deps.tenantsRoot, scope.tenant);
    const durableDbFile = path.join(durableTenantDir, "assets", "catalog.db");
    let durableRow: BotProposalRow | null = null;
    if (fs.existsSync(durableDbFile)) {
      const durableDb = CatalogDb.open(durableTenantDir);
      try {
        const row = getBotProposalById(durableDb.db, proposalId);
        if (row && row.tenant_id === scope.tenant) durableRow = row;
      } finally {
        durableDb.close();
      }
    }
    if (pending.requiresDurable && !durableRow) {
      throw apiError(409, "提案缺少 durable 狀態，請重新產生提案。", "PROPOSAL_DURABLE_MISSING");
    }
    const expectedDurableBotId = botActor?.bot_id ?? "workspace-assistant";
    const operatorForDurable = (): string => {
      const operator = pickString(body.operator, body.confirmed_by, body.actor);
      if (!operator) {
        throw apiError(403, "只有確認這個提案的人可以套用。", "CONFIRMATION_ACTOR_MISMATCH");
      }
      return operator;
    };
    const requireDurableOperator = (row: BotProposalRow): void => {
      if (!row.confirmed_by || row.confirmed_by !== operatorForDurable()) {
        throw apiError(403, "只有確認這個提案的人可以套用。", "CONFIRMATION_ACTOR_MISMATCH");
      }
    };
    const durableBlocked = (status: string): never => {
      const blocked: Record<string, { status: number; code: string; message: string }> = {
        pending: { status: 409, code: "PROPOSAL_NOT_CONFIRMED", message: "提案尚未確認；請先確認提案。" },
        rejected: { status: 409, code: "PROPOSAL_REJECTED", message: "提案已被拒絕，不可套用。" },
        expired: { status: 409, code: "PROPOSAL_EXPIRED", message: "提案已過期，請重新產生提案。" },
        stale: { status: 409, code: "PROPOSAL_STALE", message: "提案確認後設定已改變，請重新產生提案。" },
        applying: { status: 409, code: "PROPOSAL_IN_PROGRESS", message: "提案正在套用中。" },
        needs_reconcile: {
          status: 409,
          code: "PROPOSAL_NEEDS_RECONCILE",
          message: "提案需要人工對帳。",
        },
        failed: { status: 409, code: "PROPOSAL_FAILED", message: "提案套用失敗，請重新產生提案。" },
      };
      const entry = blocked[status] ?? {
        status: 409,
        code: "PROPOSAL_NOT_CONFIRMED",
        message: `proposal 狀態為 ${status}，不可套用。`,
      };
      throw apiError(entry.status, entry.message, entry.code);
    };

    // 冪等重試（double click/retry）：回放同結果，但 durable 提案仍要先驗 actor／狀態。
    if (pending.result) {
      if (durableRow) {
        if (durableRow.bot_id !== expectedDurableBotId) {
          throw apiError(404, "找不到 proposal。", "PROPOSAL_NOT_FOUND");
        }
        requireDurableOperator(durableRow);
        if (durableRow.status !== "applied" && durableRow.status !== "confirmed") {
          durableBlocked(durableRow.status);
        }
      }
      if (!markDurableProposalLegacyApplied(deps, scope.tenant, proposalId, pending.result)) {
        throw apiError(503, "無法同步提案狀態，請重試。", "DURABLE_SYNC_FAILED");
      }
      unregisterLegacyPendingProposal(deps.tenantsRoot, proposalId);
      const replay: HarnessV2ApplyResponse = {
        ok: true,
        proposalId,
        kind: pending.kind,
        applied: false,
        already_applied: true,
        result: pending.result,
      };
      earlyResponse = c.json(replay);
      return;
    }
    const route = resolveRouteForRequest(deps, scope, facts, requestedProfileId, botActor);
    if (pending.routeFingerprint !== route.fingerprint) {
      throw apiError(
        409,
        "proposal 綁定的 Harness route 已更新（profile/能力/上下文不同），請重新產生提案",
        "ROUTE_STALE",
      );
    }
    if (!route.proposal_kinds.includes(pending.kind)) {
      throw apiError(409, `此 route 不允許套用 kind=${pending.kind}`, "PROPOSAL_NOT_ALLOWED");
    }
    assertContextKeyFresh(body, computeContextKey(scope, facts));
    const target = validateTargetAgainstScope(deps, scope, pending.kind, body.target as Record<string, unknown>);
    const payload = requirePayload(pending.kind, pending.payload);
    validateKindPayload(pending.kind, payload);

    // Durable 提案（cutover／bot-aware 核發）必須經 durable confirm／operator／TTL／digest 驗證。
    if (durableRow) {
      if (durableRow.bot_id !== expectedDurableBotId) {
        throw apiError(404, "找不到 proposal。", "PROPOSAL_NOT_FOUND");
      }
      if (durableRow.status === "applied") {
        requireDurableOperator(durableRow);
        let rowResult: Record<string, unknown> = {};
        try {
          const parsed = durableRow.result_json ? JSON.parse(durableRow.result_json) : {};
          if (isPlainObject(parsed)) rowResult = parsed;
        } catch {
          rowResult = {};
        }
        unregisterLegacyPendingProposal(deps.tenantsRoot, proposalId);
        earlyResponse = c.json({
          ok: true,
          proposalId,
          kind: pending.kind,
          applied: false,
          already_applied: true,
          result: rowResult,
        });
        return;
      }
      if (durableRow.status !== "confirmed") {
        durableBlocked(durableRow.status);
      }
      requireDurableOperator(durableRow);
      if (durableRow.expires_at < new Date().toISOString()) {
        throw apiError(409, "提案已過期，請重新產生提案。", "PROPOSAL_EXPIRED");
      }
      const snapshot = buildDurableProposalExecutionSnapshot(deps, durableRow);
      let durableA2AExtension: unknown = undefined;
      if (durableRow.kind === "dispatch_a2a_task") {
        if (!isA2AEnabled(deps)) {
          throw apiError(409, "A2A 尚未啟用", "A2A_DISABLED");
        }
        const parentDb = CatalogDb.open(durableTenantDir);
        try {
          durableA2AExtension = buildDurableDispatchExtension(deps, durableRow, parentDb.db);
        } finally {
          parentDb.close();
        }
      }
      const expectedDigest = durableRow.confirmation_digest ?? "";
      const actualDigest =
        snapshot && durableRow.confirmed_by
          ? computeBotProposalConfirmationDigest(
              durableRow,
              durableRow.confirmed_by,
              snapshot,
              durableA2AExtension,
            )
          : "";
      if (!snapshot || !expectedDigest || actualDigest !== expectedDigest) {
        const staleDb = CatalogDb.open(durableTenantDir);
        try {
          markBotProposalStale(staleDb.db, {
            proposalId: durableRow.proposal_id,
            tenantId: durableRow.tenant_id,
            botId: durableRow.bot_id,
            errorCode: "PROPOSAL_STALE",
            now: new Date().toISOString(),
          });
        } finally {
          staleDb.close();
        }
        throw apiError(409, "提案確認後設定已改變，請重新產生提案。", "PROPOSAL_STALE");
      }
      durableApply = {
        row: durableRow,
        snapshot,
        ...(durableA2AExtension !== undefined ? { a2aExtension: durableA2AExtension } : {}),
      };
    }
    if (isBotCutoverWriteFrozen(deps.tenantsRoot)) {
      throw apiError(
        409,
        "bot authority cutover 進行中（preparing／reversing）：全域停寫，暫停套用 proposal。",
        "CUTOVER_FROZEN",
      );
    }
    // High-3 測試觀測點：claim 完成、即將開始執行（生產為 null 無副作用）。
    applyFreezeProbeForTests?.({ tenantsRoot: deps.tenantsRoot, proposalId, kind: pending.kind });
    if (durableApply) {
      const { row: rowForApply, snapshot, a2aExtension: durableA2AExtension } = durableApply;
      const operator = operatorForDurable();
      execHolder.promise = (async () => {
        const db = CatalogDb.open(durableTenantDir);
        try {
          const applied = await applyBotProposal(db.db, {
            proposalId: rowForApply.proposal_id,
            tenantId: scope.tenant,
            botId: rowForApply.bot_id,
            operator,
            execution: snapshot,
            attemptId: `att_${crypto.randomUUID()}`,
            leaseOwner: `legacy-apply:${process.pid}`,
            leaseExpiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
            ...(durableA2AExtension !== undefined ? { a2aExtension: durableA2AExtension } : {}),
            handler: async () => {
              if (isBotCutoverWriteFrozen(deps.tenantsRoot)) {
                throw apiError(
                  409,
                  "bot authority cutover 進行中（preparing／reversing）：全域停寫，暫停套用 proposal。",
                  "CUTOVER_FROZEN",
                );
              }
              const executed = await executeProposal(
                deps,
                { ...pending, target },
                scope.tenant,
                rowForApply,
              );
              return executed.result;
            },
          });
          let rowResult: Record<string, unknown> = {};
          try {
            const parsed = applied.proposal.result_json ? JSON.parse(applied.proposal.result_json) : {};
            if (isPlainObject(parsed)) rowResult = parsed;
          } catch {
            rowResult = {};
          }
          if (!applied.applied && applied.already_applied) {
            rowResult = { ...rowResult, already_applied: true };
          }
          return { result: rowResult };
        } catch (error) {
          if (error instanceof BotProposalError) {
            throw apiError(error.status, error.message, error.code);
          }
          if (error instanceof BotProposalNeedsReconcileError) {
            throw apiError(409, error.message, error.code);
          }
          throw error;
        } finally {
          db.close();
        }
      })();
    } else {
      execHolder.promise = executeProposal(deps, { ...pending, target }, scope.tenant);
    }
    };
    // High-3：claim→執行→結果登錄整段持同一 deployment lock（async 變體）。
    // freeze marker 的寫入（cutoff／preparing／reversing）全部需要同一把鎖，因此 freeze 只可能發生在
    // claim 之前（claim 檢查可見）或執行完畢之後，不可能穿插在執行期間（關閉跨 process TOCTOU）。
    let executed: { result: Record<string, unknown> } | null = null;
    try {
      await withDeploymentLockAsync(deps.tenantsRoot, async () => {
        runApplyLocked();
        if (earlyResponse) return;
        executed = await execHolder.promise!;
      }, { waitMs: 5_000 });
    } catch (error) {
      if (error instanceof ProcessLockBusyError) {
        throw apiError(409, "bot authority cutover 進行中：無法取得 deployment lock，暫停套用 proposal", "CUTOVER_LOCK_BUSY");
      }
      throw error;
    }
    if (earlyResponse) return earlyResponse;
    const { result } = executed!;
    const idempotent = result.already_applied === true;
    const finalResult = { ...result };
    delete finalResult.already_applied;
    if (!idempotent) {
      pendingRef!.result = finalResult;
      if (!markDurableProposalLegacyApplied(deps, scope.tenant, proposalId, finalResult)) {
        throw apiError(503, "無法同步提案狀態，請重試。", "DURABLE_SYNC_FAILED");
      }
    }
    unregisterLegacyPendingProposal(deps.tenantsRoot, proposalId);
    const response: HarnessV2ApplyResponse = {
      ok: true,
      proposalId,
      kind: pendingRef!.kind,
      applied: !idempotent,
      ...(idempotent ? { already_applied: true } : {}),
      result: finalResult,
    };
    return c.json(response);
  });
}

interface DurableProposalContext {
  botId: string;
  botRevision: number;
  effectiveBotDigest: string;
  resolvedModelDigest: string | null;
  projectConfigDigest: string | null;
  roleExecutionContextDigest: string;
  policyDigest: string;
}

function resolveDurableProposalContext(
  deps: ApiDeps,
  scope: ResolvedHarnessScope,
  actor?: BotRouterActor | null,
  purpose: "chat" | "execute" | "review" | "a2a_summary" = "chat",
): DurableProposalContext | null {
  try {
    const tenantDir = path.join(deps.tenantsRoot, scope.tenant);
    const botId = actor?.bot_id ?? (scope.roleId ? `role:${scope.roleId}` : "workspace-assistant");
    const entry = loadBotEntry({ registryDir: deps.registryDir, tenantDir, botId });
    if (!entry || !entry.available) return null;
    const resolution = resolveBotModel({
      tenant: scope.tenant,
      botId,
      purpose,
      registryDir: deps.registryDir,
      tenantDir,
      providerOptions: providerCenterOptionsFor(deps),
    });
    if (!resolution.available) return null;
    const policyDigest = computePolicyDigest({
      registryDir: deps.registryDir,
      tenantDir,
      ...(scope.brand ? { brand: scope.brand } : {}),
    });
    const roleExecutionContextDigest = computeRoleExecutionContextDigest({
      tenant: scope.tenant,
      bot_id: botId,
      role_ref: entry.bot.role_ref,
      purpose,
      scope: {
        brand: scope.brand,
        campaign: scope.campaignId,
        stage: scope.stageId,
        mode: scope.mode,
      },
      prompt_modules: entry.bot.config.prompt_modules,
      skills: entry.bot.config.skills,
      tenantDir,
      registryDir: deps.registryDir,
    });
    return {
      botId,
      botRevision: entry.bot.bot_revision,
      effectiveBotDigest: entry.bot.effective_bot_digest,
      resolvedModelDigest: resolution.model.resolved_model_digest,
      projectConfigDigest: resolution.model.project_config_digest,
      roleExecutionContextDigest,
      policyDigest,
    };
  } catch {
    return null;
  }
}

function persistDurableProposal(
  deps: ApiDeps,
  scope: ResolvedHarnessScope,
  route: AssistantResolvedRoute,
  proposal: HarnessProposalV2,
  actor?: BotRouterActor | null,
  recipientSnapshot?: A2ARecipientSnapshot,
): boolean {
  const purpose = proposal.kind === "dispatch_a2a_task" ? "a2a_summary" : "chat";
  const context = resolveDurableProposalContext(deps, scope, actor, purpose);
  if (!context) return false;
  const tenantDir = path.join(deps.tenantsRoot, scope.tenant);
  try {
    const db = CatalogDb.open(tenantDir);
    try {
      const durableSourceScope = {
        ...scope.sourceScope,
        page: scope.page,
        stage_id: scope.stageId,
        mode: scope.mode,
        role_id: scope.roleId,
        workflow_id: scope.workflowId,
        legacy_workspace: actor?.actor_class === "legacy_workspace",
      };
      const idempotencyDigest =
        proposal.kind === "dispatch_a2a_task"
          ? (() => {
              const contract = validateA2ADispatchPayload(proposal.payload);
              if (!contract.ok) throw new Error(contract.issue.message);
              return computeA2ADispatchIdempotencyDigest({
                tenant: scope.tenant,
                payload: contract.value,
              });
            })()
          : sha256Text(
              canonicalJson({
                digest_version: "idem-v1",
                tenant: scope.tenant,
                kind: proposal.kind,
                bot_id: context.botId,
                scope_key: scope.scopeKey,
                target: proposal.target,
                payload: proposal.payload,
                purpose: "chat",
              }),
            );
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      insertBotProposal(db.db, {
        proposal_id: proposal.proposalId,
        tenant_id: scope.tenant,
        bot_id: context.botId,
        bot_revision: context.botRevision,
        effective_bot_digest: context.effectiveBotDigest,
        resolved_model_digest: context.resolvedModelDigest,
        project_config_digest: context.projectConfigDigest,
        role_execution_context_digest: context.roleExecutionContextDigest,
        policy_digest: context.policyDigest,
        kind: proposal.kind,
        scope_key: scope.scopeKey,
        source_scope_json: JSON.stringify(durableSourceScope),
        write_target_json: scope.writeTarget ? JSON.stringify(scope.writeTarget) : null,
        profile_id: route.profile_id,
        profile_revision: route.profile_revision,
        route_fingerprint: route.fingerprint,
        target_json: JSON.stringify(proposal.target),
        payload_json: JSON.stringify(proposal.payload),
        confirmation_json: JSON.stringify(proposal.confirmation),
        idempotency_digest: idempotencyDigest,
        idempotency_key: proposal.proposalId,
        expires_at: expiresAt,
        ...(recipientSnapshot
          ? {
              to_bot_id: recipientSnapshot.to_bot_id,
              to_bot_digest: recipientSnapshot.to_bot_digest,
              to_resolved_model_digest: recipientSnapshot.to_resolved_model_digest,
              recipient_route_fingerprint: recipientSnapshot.recipient_route_fingerprint,
              recipient_policy_digest: recipientSnapshot.recipient_policy_digest,
              recipient_role_execution_context_digest:
                recipientSnapshot.recipient_role_execution_context_digest,
              recipient_profile_id: recipientSnapshot.recipient_profile_id,
              recipient_profile_revision: recipientSnapshot.recipient_profile_revision,
            }
          : {}),
      });
      return true;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}


function markDurableProposalLegacyApplied(
  deps: ApiDeps,
  tenant: string,
  proposalId: string,
  result: Record<string, unknown>,
): boolean {
  try {
    const tenantDir = path.join(deps.tenantsRoot, tenant);
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    if (!fs.existsSync(dbFile)) return true;
    const db = CatalogDb.open(tenantDir);
    try {
      const row = getBotProposalById(db.db, proposalId);
      if (!row || row.tenant_id !== tenant) return true;
      if (row.status === "applied") return true;
      if (row.status !== "pending" && row.status !== "confirmed") return false;
      const now = new Date().toISOString();
      const info = db.db
        .prepare(
          `UPDATE bot_proposals
           SET status = 'applied', result_json = ?, confirmed_by = COALESCE(confirmed_by, 'legacy-apply'),
               confirmed_at = COALESCE(confirmed_at, ?), updated_at = ?
           WHERE proposal_id = ? AND tenant_id = ? AND status IN ('pending','confirmed')`,
        )
        .run(JSON.stringify(result), now, now, proposalId, tenant);
      return Number(info.changes) > 0;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/**
 * 由 durable 列重建 execution snapshot（§7.1）：目前 bot／model／policy／role context 必須與確認時一致。
 */
export function buildDurableProposalExecutionSnapshot(
  deps: ApiDeps,
  row: BotProposalRow,
): BotProposalExecutionSnapshot | null {
  try {
    const tenantDir = path.join(deps.tenantsRoot, row.tenant_id);
    const entry = loadBotEntry({ registryDir: deps.registryDir, tenantDir, botId: row.bot_id });
    if (!entry || !entry.available) return null;
    const purpose = row.kind === "dispatch_a2a_task" ? "a2a_summary" : "chat";
    const resolution = resolveBotModel({
      tenant: row.tenant_id,
      botId: row.bot_id,
      purpose,
      registryDir: deps.registryDir,
      tenantDir,
      providerOptions: providerCenterOptionsFor(deps),
    });
    if (!resolution.available) return null;
    const sourceScope = JSON.parse(row.source_scope_json) as Record<string, unknown>;
    const brand = pickString(sourceScope.brandId, sourceScope.brand_id, sourceScope.brand);
    const campaign = pickString(sourceScope.campaignId, sourceScope.campaign_id, sourceScope.campaign);
    const stage = pickString(sourceScope.stage_id, sourceScope.stageId);
    const mode = pickString(sourceScope.mode);
    const roleIntent = pickString(sourceScope.role_id, sourceScope.roleId);
    const assetId = pickString(sourceScope.assetId, sourceScope.asset_id);
    const workflowId = pickString(sourceScope.workflow_id, sourceScope.workflowId);
    const pageKey = pickString(sourceScope.page);
    const pagePathByKey: Record<string, string> = {
      home: "/",
      team: "/team",
      target: "/target",
      workflow: "/workflow",
      verify: "/verify",
      campaign: "/campaigns",
      assets: "/assets",
      setup: "/setup",
    };
    const pagePath = pageKey ? pagePathByKey[pageKey] : undefined;
    if (!pagePath) return null;
    const writeTargetRaw = row.write_target_json
      ? (JSON.parse(row.write_target_json) as Record<string, unknown>)
      : null;
    const wtBrand = writeTargetRaw ? pickString(writeTargetRaw.brandId, writeTargetRaw.brand_id, writeTargetRaw.brand) : null;
    const wtCampaign = writeTargetRaw
      ? pickString(writeTargetRaw.campaignId, writeTargetRaw.campaign_id, writeTargetRaw.campaign)
      : null;
    const wtTenant = writeTargetRaw
      ? pickString(writeTargetRaw.tenantId, writeTargetRaw.tenant_id, writeTargetRaw.tenant)
      : null;
    const routeQuery = {
      page: pagePath,
      ...(brand ? { brand } : {}),
      ...(campaign ? { campaignId: campaign } : {}),
      ...(stage ? { stageId: stage } : {}),
      ...(mode ? { mode } : {}),
      ...(roleIntent ? { roleIntent } : {}),
      ...(assetId ? { assetId } : {}),
      ...(workflowId ? { workflowId } : {}),
      ...(writeTargetRaw
        ? {
            ...(wtTenant ? { writeTargetTenant: wtTenant } : {}),
            ...(wtBrand ? { writeTargetBrand: wtBrand } : {}),
            ...(wtCampaign ? { writeTargetCampaignId: wtCampaign } : {}),
          }
        : {}),
    };
    // legacy v2 的 workspace-assistant 提案可能帶 roleIntent；以相同 legacy 映射重建 route fingerprint。
    const legacyWorkspace =
      typeof sourceScope.legacy_workspace === "boolean"
        ? sourceScope.legacy_workspace
        : Boolean(roleIntent);
    const useLegacyMapping = row.bot_id === "workspace-assistant" && legacyWorkspace;
    const prepared = prepareBotRouterRequest(
      deps,
      parseScopeInputFromQuery({ ...routeQuery, tenant: row.tenant_id }),
      useLegacyMapping ? { present: false, value: undefined } : { present: true, value: row.bot_id },
    );
    const currentRoute = resolveRouteForRequest(
      deps,
      prepared.scope,
      prepared.facts,
      row.profile_id || null,
      prepared.actor,
    );
    const policyDigest = computePolicyDigest({
      registryDir: deps.registryDir,
      tenantDir,
      ...(brand ? { brand } : {}),
    });
    const roleExecutionContextDigest = computeRoleExecutionContextDigest({
      tenant: row.tenant_id,
      bot_id: row.bot_id,
      role_ref: entry.bot.role_ref,
      purpose,
      scope: { brand, campaign, stage, mode },
      prompt_modules: entry.bot.config.prompt_modules,
      skills: entry.bot.config.skills,
      tenantDir,
      registryDir: deps.registryDir,
    });
    return {
      effective_bot_digest: entry.bot.effective_bot_digest,
      resolved_model_digest: resolution.model.resolved_model_digest,
      project_config_digest: resolution.model.project_config_digest,
      role_execution_context_digest: roleExecutionContextDigest,
      policy_digest: policyDigest,
      route_fingerprint: currentRoute.fingerprint,
      scope_key: row.scope_key,
      source_scope: sourceScope,
      write_target: row.write_target_json ? JSON.parse(row.write_target_json) : null,
    };
  } catch {
    return null;
  }
}

export async function executeDurableBotProposal(
  deps: ApiDeps,
  row: BotProposalRow,
): Promise<Record<string, unknown>> {
  if (isBotCutoverWriteFrozen(deps.tenantsRoot)) {
    throw apiError(
      409,
      "bot authority cutover 進行中（preparing／reversing）：全域停寫，暫停套用 proposal。",
      "CUTOVER_FROZEN",
    );
  }
  const sourceScope = JSON.parse(row.source_scope_json) as HarnessSourceScope;
  const writeTarget = row.write_target_json
    ? (JSON.parse(row.write_target_json) as HarnessWriteTarget)
    : undefined;
  const pending: PendingProposal = {
    proposalId: row.proposal_id,
    createdAt: Date.now(),
    cutoverEpoch: readEffectiveCutoverEpoch(deps.tenantsRoot),
    scopeKey: row.scope_key,
    profileId: row.profile_id,
    profileRevision: row.profile_revision,
    routeFingerprint: row.route_fingerprint,
    sourceScope,
    ...(writeTarget ? { writeTarget } : {}),
    kind: row.kind as HarnessProposalKind,
    target: JSON.parse(row.target_json) as HarnessProposalTargetV2,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    confirmation: JSON.parse(row.confirmation_json) as HarnessProposalConfirmationV2,
  };
  const executed = await executeProposal(deps, pending, row.tenant_id, row);
  return executed.result;
}

function tryBuildProposalInner(
  deps: ApiDeps,
  scope: ResolvedHarnessScope,
  raw: Record<string, unknown>,
  route: AssistantResolvedRoute,
  actor?: BotRouterActor | null,
): { ok: true; proposal: HarnessProposalV2 } | { ok: false; reason: string } {
  const kind = pickString(raw.kind) as HarnessProposalKind | undefined;
  if (!kind || !(kind in PAYLOAD_KEYS)) {
    return { ok: false, reason: "proposal.kind 不在能力表" };
  }
  if (!route.proposal_kinds.includes(kind)) {
    return { ok: false, reason: `kind=${kind} 超出此 route 能力` };
  }
  // Phase 2C P0-2：preparing／reversing（cutover 進行中）停止核發新提案（跨 process 由共用 marker 判定）。
  if (isBotCutoverWriteFrozen(deps.tenantsRoot)) {
    return { ok: false, reason: "bot authority cutover 進行中（preparing／reversing）：停止核發新提案" };
  }
  let payload = normalizeResponderPayload(kind, raw);
  try {
    if (isAssetProposalKind(kind)) {
      payload = fillAssetProposalPayload(scope, kind, payload);
    }
    validateKindPayload(kind, payload);
    const target = buildTargetForScope(scope, kind, payload, actor);
    let recipientSnapshot: A2ARecipientSnapshot | undefined;
    if (kind === "dispatch_a2a_task") {
      const contract = validateA2ADispatchPayload(payload);
      if (!contract.ok) throw apiError(400, contract.issue.message, contract.issue.code);
      if (!actor || actor.actor_class !== "orchestrator") {
        throw apiError(403, "dispatch_a2a_task 只能由 orchestrator 提出", "PROPOSAL_NOT_ALLOWED");
      }
      const targetCheck = validateA2ADispatchTarget({
        payload: contract.value,
        senderBotId: actor.bot_id,
        tenant: scope.tenant,
        registryDir: deps.registryDir,
        tenantDir: path.join(deps.tenantsRoot, scope.tenant),
      });
      if (!targetCheck.ok) {
        throw apiError(409, targetCheck.issue.message, targetCheck.issue.code);
      }
      recipientSnapshot = resolveA2ARecipientSnapshot({
        deps,
        tenant: scope.tenant,
        toBotId: contract.value.to_bot_id,
        purpose: contract.value.purpose,
        sourceScope: contract.value.source_scope,
        writeTarget: contract.value.write_target,
        fromBotId: actor.bot_id,
      });
    }
    if (kind === "update_assistant_model") {
      payload.expected_sha256 = isBotCutoverActive(deps.tenantsRoot)
        ? readBotStoreOverrideSha(path.join(deps.tenantsRoot, scope.tenant), "workspace-assistant")
        : buildProviderCenterSnapshot(providerCenterOptionsFor(deps)).config_sha256;
    }
    if (kind === "update_role_model_binding" && target.kind === "tenant_role_model") {
      payload.expected_sha256 = readTenantRoleModelState(deps, target.tenant, target.roleId).sha256;
    }
    const confirmation = buildConfirmation(deps, scope, kind, target, payload, recipientSnapshot);
    const proposalId = `hpr_${crypto.randomUUID()}`;
    const proposal: HarnessProposalV2 = {
      proposalId,
      kind,
      profileId: route.profile_id,
      profileRevision: route.profile_revision,
      routeFingerprint: route.fingerprint,
      title: pickString(raw.title) ?? kind,
      description: pickString(raw.description) ?? "",
      sourceScope: scope as unknown as HarnessScopeV2,
      target,
      payload,
      confirmation,
    };
    // durable legacy-pending registry（跨 process／CLI 可見；cutoff 時封存 → 舊 pending 一律 LEGACY_CUTOFF）。
    registerLegacyPendingProposal(deps.tenantsRoot, proposalId, {
      kind,
      scope_key: scope.scopeKey,
      tenant: scope.tenant,
      page: scope.page,
    });
    storePendingProposal({
      proposalId,
      cutoverEpoch: readEffectiveCutoverEpoch(deps.tenantsRoot),
      scopeKey: scope.scopeKey,
      profileId: route.profile_id,
      profileRevision: route.profile_revision,
      routeFingerprint: route.fingerprint,
      sourceScope: scope.sourceScope,
      ...(scope.writeTarget ? { writeTarget: scope.writeTarget } : {}),
      kind,
      target,
      payload,
      confirmation,
      requiresDurable: Boolean(actor),
    }, deps.tenantsRoot);
    if (actor && !persistDurableProposal(deps, scope, route, proposal, actor, recipientSnapshot)) {
      pendingProposals.delete(proposalId);
      unregisterLegacyPendingProposal(deps.tenantsRoot, proposalId);
      return { ok: false, reason: "durable proposal 寫入失敗，請重試" };
    }
    return { ok: true, proposal };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

function tryBuildProposal(
  deps: ApiDeps,
  scope: ResolvedHarnessScope,
  raw: Record<string, unknown>,
  route: AssistantResolvedRoute,
  actor?: BotRouterActor | null,
): { ok: true; proposal: HarnessProposalV2 } | { ok: false; reason: string } {
  try {
    // P0-1 v2：提案核發（gate 檢查、effective epoch 快照、pending registry 寫入、store）全在 deployment lock 內。
    return withDeploymentLock(deps.tenantsRoot, () => tryBuildProposalInner(deps, scope, raw, route, actor), { waitMs: 5_000 });
  } catch (error) {
    if (error instanceof ProcessLockBusyError) {
      return { ok: false, reason: "bot authority cutover 進行中：無法取得 deployment lock，暫停核發提案" };
    }
    throw error;
  }
}
