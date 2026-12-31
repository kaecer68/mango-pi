/**
 * Harness Chat Rail scope SSOT（v3 規劃 §1）。
 *
 * runtime-neutral pure module：不得 import node / hono / fs 等 runtime 相依，
 * server（ui/api/harness-v2-routes.ts）與 shared tests 共用。
 *
 * 設計原則：
 * - server resolver 是唯一權威；前端只送 pathname + 明確 intent。
 * - contextKey 只是 stale detector，不是授權（授權永遠由 server 重解析 scope）。
 * - 無效 tenant/brand/camp/stage/role → ScopeResolutionError（400/404），
 *   不得 catch 後默默回 strategist。
 * - 商業別名（S1/S2/S3…）一律換算為 canonical stage id，不得混用。
 */

export const HARNESS_SCOPE_VERSION = 2 as const;

export const CANONICAL_STAGE_IDS = [
  "S0_CATALOG",
  "S1A_PM_MACRO",
  "S1B_PM_PRODUCT",
  "S2_STRATEGY",
  "S3_COPY",
  "S4_CREATIVE",
  "S5_PRODUCTION",
  "S6_VAULT",
  "S7",
] as const;

export type CanonicalStageId = (typeof CANONICAL_STAGE_IDS)[number];

export function isCanonicalStageId(value: string): value is CanonicalStageId {
  return (CANONICAL_STAGE_IDS as readonly string[]).includes(value);
}

/** S5/S6/S7 無一般 role profile：明確 virtual actor，advisory-only。 */
export const VIRTUAL_ACTOR_STAGE_IDS: readonly CanonicalStageId[] = [
  "S5_PRODUCTION",
  "S6_VAULT",
  "S7",
];

/** pipeline stage 定義中以 executor 身分執行、無角色 profile 的 virtual actor。 */
export const VIRTUAL_ACTOR_ROLE_IDS: readonly string[] = [
  "visual-production",
  "asset-indexer",
];

export type HarnessProposalKind =
  | "backfill_market_gap"
  | "backfill_pain_stakes"
  | "backfill_objection"
  | "normalize_creative_brief"
  | "route_s3_traffic"
  | "update_s4_copy"
  | "run_stage_task"
  | "install_skill"
  | "update_assistant_model"
  | "update_role_model_binding"
  | "dispatch_a2a_task"
  | "revise_asset"
  | "regenerate_asset"
  | "create_asset_variant"
  | "update_asset_metadata";

export const HARNESS_PROPOSAL_KINDS: readonly HarnessProposalKind[] = [
  "backfill_market_gap",
  "backfill_pain_stakes",
  "backfill_objection",
  "normalize_creative_brief",
  "route_s3_traffic",
  "update_s4_copy",
  "run_stage_task",
  "install_skill",
  "update_assistant_model",
  "update_role_model_binding",
  "dispatch_a2a_task",
  "revise_asset",
  "regenerate_asset",
  "create_asset_variant",
  "update_asset_metadata",
];

export const HARNESS_TOOL_IDS = [
  "inspect_asset",
  "compare_asset",
  "analyze_visual",
  "read_campaign_context",
] as const;

export type HarnessToolId = (typeof HARNESS_TOOL_IDS)[number];

export const HARNESS_ASSET_PROPOSAL_KINDS: readonly HarnessProposalKind[] = [
  "revise_asset",
  "regenerate_asset",
  "create_asset_variant",
  "update_asset_metadata",
];

/** canonical assistant mode：visual-work 正規化為 collab（在 scopeKey/fingerprint 之前）。 */
export function normalizeHarnessMode(value: string | undefined | null): string {
  const normalized = typeof value === "string" && value.trim() ? value.trim() : "intel";
  return normalized === "visual-work" ? "collab" : normalized;
}

export type HarnessPageKey =
  | "home"
  | "team"
  | "target"
  | "workflow"
  | "verify"
  | "campaign"
  | "assets"
  | "setup";

/** 路由別名 → page key（前端只送 pathname，server 換算）。 */
const ROUTE_PAGE_ALIASES: Record<string, HarnessPageKey> = {
  "/": "home",
  "/home": "home",
  "/team": "team",
  "/roles": "team",
  "/skills": "team",
  "/target": "target",
  "/launch": "target",
  "/workflow": "workflow",
  "/workflows": "workflow",
  "/verify": "verify",
  "/assets": "assets",
  "/setup": "setup",
  "/new": "target",
};

/** 以 pathname 換算 page key；無法對應回 null（server 轉 400）。 */
export function resolvePageKeyFromPathname(pathname: string): HarnessPageKey | null {
  if (typeof pathname !== "string") return null;
  const cleaned = pathname.split("?")[0]?.split("#")[0] ?? "";
  const normalized = cleaned.length > 1 ? cleaned.replace(/\/+$/, "") : cleaned;
  if (normalized === "" ) return "home";
  const direct = ROUTE_PAGE_ALIASES[normalized];
  if (direct) return direct;
  if (normalized === "/campaigns" || normalized.startsWith("/campaigns/")) return "campaign";
  return null;
}

export class ScopeResolutionError extends Error {
  readonly statusCode: 400 | 404;
  readonly code: string;
  constructor(statusCode: 400 | 404, message: string, code: string) {
    super(message);
    this.name = "ScopeResolutionError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface HarnessScopeInput {
  tenant: string;
  brand?: string | undefined;
  /** 原始 pathname（含別名），由 server 換算 page key。 */
  page: string;
  campaignId?: string | undefined;
  /** canonical stage id（不得使用 S1/S2/S3 商業別名）。 */
  stageId?: string | undefined;
  /** 使用者明確選取的角色 intent（不是全域殘留）。 */
  roleIntent?: string | undefined;
  workflowId?: string | undefined;
  pipelineId?: string | undefined;
  mode?: string | undefined;
  /** Assets 頁選取的資產 id（server 由 asset id 補齊 source scope）。 */
  assetId?: string | undefined;
  /** Assets mutation 的寫入目標；未指定時 mutation 不開放。 */
  writeTarget?: HarnessWriteTargetInput | undefined;
}

export interface HarnessWriteTargetInput {
  tenant?: string | undefined;
  brand?: string | undefined;
  campaignId?: string | undefined;
}

export interface HarnessAssetScopeFact {
  id: string;
  tenant: string;
  brand: string | null;
  campaignId: string | null;
  versionId?: string | undefined;
  versionNumber?: number | undefined;
  sha256?: string | null;
  visible: boolean;
}

export interface HarnessWriteTargetFact {
  tenant: string;
  brand: string;
  campaignId: string;
  tenantExists: boolean;
  brandExists: boolean;
  campaignExists: boolean;
  authorized: boolean;
}

export interface HarnessSourceScope {
  tenantId: string;
  brandId?: string | undefined;
  campaignId?: string | undefined;
  assetId?: string | undefined;
  versionId?: string | undefined;
  versionNumber?: number | undefined;
  sha256?: string | null;
}

export interface HarnessWriteTarget {
  tenantId: string;
  brandId: string;
  campaignId: string;
}

/** server 由磁碟狀態收集的事實（resolver 不自己讀檔）。 */
export interface HarnessScopeFacts {
  tenantExists: boolean;
  /** page 需要的 brand 是否存在；setup 允許缺 tenant/brand，assets 只需 tenant。 */
  brandExists: boolean;
  /** campaignId 有傳時必須為 true。 */
  campaignExists?: boolean;
  /** stageId 有傳時提供 pipeline stage 定義（canonical id 必須存在）。 */
  stage?: { id: string; role: string | null; modelAlias?: string | null } | null;
  pipelineDefaultModelAlias?: string | null;
  /** roleIntent 有傳時必須為 true。 */
  roleIntentExists?: boolean;
  /** workflowId 有傳時必須為 true（workflowId = pipeline id）。 */
  workflowExists?: boolean;
  /** role profile 自訂的 model alias（requested 顯示用）。 */
  roleModelAlias?: string | null;
  /** Assets：由 assetId 解析的資產事實（不可見／不存在由 resolver 拒絕）。 */
  asset?: HarnessAssetScopeFact | null;
  /** Assets mutation 的 write_target 事實（由 server 驗證是否存在與授權）。 */
  writeTarget?: HarnessWriteTargetFact | null;
}

export type HarnessActorType = "workspace" | "role" | "virtual";

export type ModelAliasSource = "stage" | "pipeline" | "role" | "config" | "default";

export interface ResolvedHarnessScope {
  scopeVersion: typeof HARNESS_SCOPE_VERSION;
  scopeKey: string;
  tenant: string;
  brand: string | null;
  page: HarnessPageKey;
  campaignId: string | null;
  stageId: CanonicalStageId | null;
  roleId: string | null;
  actorType: HarnessActorType;
  mode: string;
  workflowId: string | null;
  /** 唯讀來源範圍（asset 已解析時含 asset/version/hash）。 */
  sourceScope: HarnessSourceScope;
  /** mutation 寫入目標；未指定時 undefined（mutation 不得開放）。 */
  writeTarget?: HarnessWriteTarget;
  /** 此 scope 允許的 tools 上限（Layer 0；Router 只能收窄）。 */
  allowedTools: HarnessToolId[];
  /** 此 scope 允許的 proposal kinds（advisory-only → []）。server 唯一能力表。 */
  allowedProposalKinds: HarnessProposalKind[];
  /** UI 可用動作（與 active_skills 分離，不得混稱 tools）。 */
  availableActions: string[];
  advisoryOnly: boolean;
  model: {
    /** 角色 profile 自訂 alias（顯示用）。 */
    requested: string | null;
    /** 解析結果。優先序：stage → pipeline → role → config → "balanced"。 */
    resolved: string;
    source: ModelAliasSource;
  };
}

/** 需要 brand 的頁面；assets 只需 tenant；setup 可完全沒有 tenant/brand。 */
const BRAND_REQUIRED_PAGES: readonly HarnessPageKey[] = [
  "home",
  "team",
  "target",
  "workflow",
  "verify",
  "campaign",
];

function fail(statusCode: 400 | 404, message: string, code: string): never {
  throw new ScopeResolutionError(statusCode, message, code);
}

/**
 * W2：角色 bot 可執行「自己的」單一 pipeline 關卡。
 * 僅限真正由角色 profile 執行、非 virtual/deterministic 的關卡；後端仍需以 pipeline stageDef 再驗 role。
 */
export const RUN_STAGE_TASK_ROLE_BY_STAGE: Readonly<Record<string, string>> = {
  S1A_PM_MACRO: "pm-macro",
  S1B_PM_PRODUCT: "pm-product",
  S2_STRATEGY: "strategist",
  S3_COPY: "copywriter",
};

export function canRoleRunStageTask(stageId: string | null | undefined, roleId: string | null | undefined): boolean {
  return Boolean(stageId && roleId && RUN_STAGE_TASK_ROLE_BY_STAGE[stageId] === roleId);
}

/** 能力矩陣（page + canonical stage + resolved role + mode）——server 唯一表（§1）。 */
export function resolveAllowedProposalKinds(input: {
  page: HarnessPageKey;
  stageId: CanonicalStageId | null;
  roleId: string | null;
  mode: string;
  roleIsChecker: boolean;
  campaignId?: string | null;
  assetResolved?: boolean;
  writeTargetResolved?: boolean;
  actorClass?: "orchestrator" | "role" | "workspace" | "workspace-assistant" | "legacy_workspace";
  a2aEnabled?: boolean;
}): HarnessProposalKind[] {
  const { page, stageId, roleId, mode, roleIsChecker } = input;
  const campaignId = input.campaignId ?? null;
  const configKinds: HarnessProposalKind[] = [];
  if (input.actorClass === "orchestrator") {
    return input.a2aEnabled === true &&
      (page === "home" || page === "workflow") &&
      mode === "collab" &&
      roleId === null &&
      !roleIsChecker
      ? ["dispatch_a2a_task"]
      : [];
  }
  if (page === "setup") configKinds.push("update_assistant_model");
  if (page === "team" && roleId) configKinds.push("update_role_model_binding");
  if (roleIsChecker) return configKinds;
  if (page === "team") {
    return roleId && mode === "collab"
      ? [...configKinds, "install_skill"]
      : configKinds;
  }
  if (page === "setup") return configKinds;
  if (page === "assets") {
    if (
      roleIsChecker ||
      !input.assetResolved ||
      !input.writeTargetResolved ||
      roleId !== "art-director" ||
      mode !== "collab"
    ) {
      return [];
    }
    return [...HARNESS_ASSET_PROPOSAL_KINDS];
  }
  if (page === "target") {
    // 需有 campaign（apply target 需要 campaignId）且 stage 解析為 S1A_PM_MACRO；
    // 非 pm-macro 一律 []（honest boundary）。
    return roleId === "pm-macro" && campaignId === null
      ? []
      : roleId === "pm-macro" && stageId === "S1A_PM_MACRO"
        ? ["backfill_market_gap"]
        : [];
  }
  if (page === "verify" || page === "campaign") {
    if (!stageId || !roleId) return [];
    const taskKinds: HarnessProposalKind[] =
      mode === "collab" && canRoleRunStageTask(stageId, roleId) ? ["run_stage_task"] : [];
    if (stageId === "S1A_PM_MACRO" && roleId === "pm-macro") {
      return ["backfill_market_gap", ...taskKinds];
    }
    if (stageId === "S1B_PM_PRODUCT" && roleId === "pm-product") {
      return ["backfill_pain_stakes", "backfill_objection", ...taskKinds];
    }
    if (stageId === "S2_STRATEGY" && roleId === "strategist") {
      return ["normalize_creative_brief", "route_s3_traffic", ...taskKinds];
    }
    if (stageId === "S3_COPY" && roleId === "copywriter") {
      return ["update_s4_copy", ...taskKinds];
    }
    return taskKinds;
  }
  // workflow（第一版 advisory-only）/ home / assets / setup → []
  return [];
}

export function resolveAllowedTools(input: {
  page: HarnessPageKey;
  roleId: string | null;
  mode: string;
  roleIsChecker: boolean;
  assetResolved?: boolean;
  writeTargetResolved?: boolean;
}): HarnessToolId[] {
  if ((input.page === "verify" || input.page === "campaign") && input.roleId) {
    return ["read_campaign_context"];
  }
  if (input.page !== "assets" || !input.assetResolved) return [];
  const tools: HarnessToolId[] = ["inspect_asset", "compare_asset"];
  if (input.roleId === "art-director" || input.roleId === "reviewers/vlm-visual-qa") {
    tools.push("analyze_visual");
  }
  return tools;
}

export interface ResolveScopeOptions {
  roleIsChecker?: boolean;
  /** config 預設 model alias（mkt.config defaults.model_alias）。 */
  configDefaultModelAlias?: string | null;
  actorClass?: "orchestrator" | "role" | "workspace" | "workspace-assistant" | "legacy_workspace";
  a2aEnabled?: boolean;
}

/**
 * 由 input + server 提供的事實解析唯一權威 scope。
 * 任何無效輸入直接 throw ScopeResolutionError，沒有默默 fallback。
 */
export function resolveHarnessScope(
  input: HarnessScopeInput,
  facts: HarnessScopeFacts,
  options: ResolveScopeOptions = {},
): ResolvedHarnessScope {
  const mode = normalizeHarnessMode(input.mode);
  const page = resolvePageKeyFromPathname(input.page);
  if (!page) {
    fail(400, `無法由 pathname 判定工作範圍：${String(input.page)}`, "INVALID_PAGE");
  }
  // setup 是系統設定助理：無 tenant/brand 也可載入（plan §1）；tenant 以空字串表示。
  if (page !== "setup" && (typeof input.tenant !== "string" || input.tenant.trim() === "")) {
    fail(400, "tenant 必填", "INVALID_PARAM");
  }
  const tenant = typeof input.tenant === "string" ? input.tenant.trim() : "";
  if (page !== "setup" && !facts.tenantExists) {
    fail(404, `找不到租戶：${tenant}`, "NOT_FOUND");
  }

  let brand = typeof input.brand === "string" && input.brand.trim() ? input.brand.trim() : null;
  const brandNeeded = BRAND_REQUIRED_PAGES.includes(page);
  if (brandNeeded && !brand) {
    fail(400, `頁面 ${page} 需要 brand`, "BRAND_REQUIRED");
  }
  if ((brandNeeded || brand) && !facts.brandExists) {
    fail(404, `找不到品牌：${tenant}/${brand ?? ""}`, "NOT_FOUND");
  }

  // Assets canonical scope：server 用 assetId 解析 source scope；不可見／不存在一律 fail closed。
  let assetFact: HarnessAssetScopeFact | null = null;
  if (page === "assets" && input.assetId?.trim()) {
    const requestedAssetId = input.assetId.trim();
    const fact = facts.asset;
    if (
      !fact ||
      fact.id !== requestedAssetId ||
      !fact.visible ||
      fact.tenant !== tenant
    ) {
      fail(404, `找不到或無權限的資產：${requestedAssetId}`, "NOT_FOUND");
    }
    assetFact = fact;
  }

  // write_target 是 mutation 授權的一部分：未指定時允許唯讀，mutation 在 Layer 0 直接不開放。
  let writeTarget: HarnessWriteTarget | undefined;
  const rawWriteTarget = input.writeTarget;
  if (
    rawWriteTarget &&
    (rawWriteTarget.tenant?.trim() ||
      rawWriteTarget.brand?.trim() ||
      rawWriteTarget.campaignId?.trim())
  ) {
    const wtTenant = rawWriteTarget.tenant?.trim() || tenant;
    const wtBrand = rawWriteTarget.brand?.trim() || "";
    const wtCampaign = rawWriteTarget.campaignId?.trim() || "";
    const fact = facts.writeTarget;
    if (
      wtTenant !== tenant ||
      !wtBrand ||
      !wtCampaign ||
      !fact ||
      fact.tenant !== wtTenant ||
      fact.brand !== wtBrand ||
      fact.campaignId !== wtCampaign ||
      !fact.tenantExists ||
      !fact.brandExists ||
      !fact.campaignExists ||
      !fact.authorized
    ) {
      fail(404, "找不到或無權限的寫入目標", "WRITE_TARGET_NOT_FOUND");
    }
    writeTarget = { tenantId: wtTenant, brandId: wtBrand, campaignId: wtCampaign };
  }

  let campaignId =
    typeof input.campaignId === "string" && input.campaignId.trim() ? input.campaignId.trim() : null;
  if (page === "assets" && assetFact) {
    // Assets 的 source scope 由 asset 決定；不得用 Top Bar campaign 代替。
    brand = assetFact.brand;
    campaignId = assetFact.campaignId;
  }
  if (page !== "assets" && campaignId && facts.campaignExists === false) {
    fail(404, `找不到 campaign：${tenant}/${brand ?? "-"}/${campaignId}`, "NOT_FOUND");
  }

  let stageId: CanonicalStageId | null = null;
  if (input.stageId !== undefined && input.stageId !== null && input.stageId !== "") {
    if (!isCanonicalStageId(input.stageId)) {
      fail(400, `stageId 必須為 canonical stage id（收到：${input.stageId}）`, "INVALID_STAGE");
    }
    if (facts.stage == null) {
      fail(404, `campaign 中找不到 stage：${input.stageId}`, "NOT_FOUND");
    }
    stageId = input.stageId;
  }

  const workflowId =
    input.workflowId ?? input.pipelineId ?? null;
  const normalizedWorkflowId =
    typeof workflowId === "string" && workflowId.trim() ? workflowId.trim() : null;
  if (page === "workflow" && !normalizedWorkflowId) {
    fail(400, "workflow 頁必須提供 workflowId（pipeline id）", "WORKFLOW_REQUIRED");
  }
  if (normalizedWorkflowId && facts.workflowExists === false) {
    fail(404, `找不到 workflow：${normalizedWorkflowId}`, "NOT_FOUND");
  }

  const roleIntent =
    typeof input.roleIntent === "string" && input.roleIntent.trim() ? input.roleIntent.trim() : null;
  if (roleIntent && facts.roleIntentExists === false) {
    fail(404, `找不到角色：${roleIntent}`, "NOT_FOUND");
  }
  if (page === "assets" && roleIntent && VIRTUAL_ACTOR_ROLE_IDS.includes(roleIntent)) {
    fail(400, "Assets 不接受 virtual executor 作為 roleIntent", "INVALID_ROLE");
  }

  // ── page 規則（§1）：resolve actor ──────────────────────────────
  let roleId: string | null = null;
  let resolvedStageId = stageId;
  switch (page) {
    case "home":
      roleId = roleIntent;
      break;
    case "team":
      if (!roleIntent) fail(400, "team 頁必須明確選擇角色（roleIntent）", "ROLE_REQUIRED");
      roleId = roleIntent;
      break;
    case "target": {
      // 明確 page 規則：Target 的 maker 是 pm-macro（非 catch fallback）。
      roleId = roleIntent ?? "pm-macro";
      // Target 的寫入能力屬於 S1A_PM_MACRO 市場缺口回填：
      // 有 campaignId 時由 server 注入 S1A facts 並明確解析 canonical stage；
      // 無 campaignId 時維持 advisory-only（不得產生可套用提案）。
      if (roleId === "pm-macro" && campaignId && resolvedStageId === null) {
        if (facts.stage && facts.stage.id === "S1A_PM_MACRO") {
          resolvedStageId = "S1A_PM_MACRO";
        }
      }
      break;
    }
    case "workflow":
      roleId = null;
      break;
    case "verify":
    case "campaign": {
      if (page === "verify" && !resolvedStageId) {
        fail(400, "verify 頁必須提供 active canonical stageId", "STAGE_REQUIRED");
      }
      if (resolvedStageId) {
        const stageRole = facts.stage?.role ?? null;
        roleId = roleIntent ?? stageRole;
      } else {
        roleId = roleIntent;
      }
      break;
    }
    case "assets":
      roleId = roleIntent;
      break;
    case "setup":
      roleId = null;
      break;
  }

  const roleIsChecker = Boolean(options.roleIsChecker);
  const isVirtualStage =
    resolvedStageId !== null &&
    (VIRTUAL_ACTOR_STAGE_IDS.includes(resolvedStageId) ||
      (roleId !== null && VIRTUAL_ACTOR_ROLE_IDS.includes(roleId)));
  const actorType: HarnessActorType =
    isVirtualStage ? "virtual" : roleId === null ? "workspace" : "role";

  const allowedTools = resolveAllowedTools({
    page,
    roleId,
    mode,
    roleIsChecker,
    assetResolved: assetFact !== null,
    writeTargetResolved: Boolean(writeTarget),
  });
  const allowedProposalKinds = resolveAllowedProposalKinds({
    page,
    stageId: resolvedStageId,
    roleId,
    mode,
    roleIsChecker,
    campaignId,
    assetResolved: assetFact !== null,
    writeTargetResolved: Boolean(writeTarget),
    ...(options.actorClass ? { actorClass: options.actorClass } : {}),
    ...(options.a2aEnabled !== undefined ? { a2aEnabled: options.a2aEnabled } : {}),
  });
  const advisoryOnly = allowedProposalKinds.length === 0;

  const sourceScope: HarnessSourceScope = {
    tenantId: tenant,
    ...(brand ? { brandId: brand } : {}),
    ...(campaignId ? { campaignId } : {}),
    ...(assetFact
      ? {
          assetId: assetFact.id,
          ...(assetFact.versionId ? { versionId: assetFact.versionId } : {}),
          ...(assetFact.versionNumber !== undefined
            ? { versionNumber: assetFact.versionNumber }
            : {}),
          ...(assetFact.sha256 !== undefined ? { sha256: assetFact.sha256 } : {}),
        }
      : {}),
  };

  const stageAlias = resolvedStageId ? (facts.stage?.modelAlias ?? null) : null;
  const pipelineAlias = facts.pipelineDefaultModelAlias ?? null;
  const roleAlias = facts.roleModelAlias ?? null;
  const configAlias = options.configDefaultModelAlias ?? null;
  const resolved =
    stageAlias ?? pipelineAlias ?? roleAlias ?? configAlias ?? "balanced";
  const source: ModelAliasSource = stageAlias
    ? "stage"
    : pipelineAlias
      ? "pipeline"
      : roleAlias
        ? "role"
        : configAlias
          ? "config"
          : "default";

  const scopeParts = [
    tenant,
    brand ?? "-",
    page,
    campaignId ?? "-",
    resolvedStageId ?? "-",
    roleId ?? "-",
    normalizedWorkflowId ?? "-",
    mode,
  ];
  if (page === "assets") {
    scopeParts.push(
      `src:${sourceScope.tenantId}:${sourceScope.brandId ?? "-"}:${sourceScope.campaignId ?? "-"}:${sourceScope.assetId ?? "-"}:${sourceScope.versionId ?? "-"}:${sourceScope.sha256 ?? "-"}`,
      `wr:${writeTarget ? `${writeTarget.tenantId}:${writeTarget.brandId}:${writeTarget.campaignId}` : "-"}`,
    );
  }
  const scopeKey = scopeParts.join("|");

  return {
    scopeVersion: HARNESS_SCOPE_VERSION,
    scopeKey,
    tenant,
    brand,
    page,
    campaignId,
    stageId: resolvedStageId,
    roleId,
    actorType,
    mode,
    workflowId: normalizedWorkflowId,
    sourceScope,
    ...(writeTarget ? { writeTarget } : {}),
    allowedTools,
    allowedProposalKinds,
    availableActions: [...allowedProposalKinds],
    advisoryOnly,
    model: { requested: roleAlias, resolved, source },
  };
}

/**
 * contextKey 的純材料：server 以 sha256(material) 作為 contextKey。
 * 材料含 scope 與資料指紋（campaign updated_at），client 偽造或資料過期都會 stale。
 */
export function buildContextKeyMaterial(
  scope: Pick<ResolvedHarnessScope, "scopeKey">,
  dataFingerprint?: string | null,
): string {
  return JSON.stringify({ v: HARNESS_SCOPE_VERSION, scope: scope.scopeKey, fp: dataFingerprint ?? null });
}

/** 依 scope 提供 context-specific quick prompts（前端 chips 不得全域共用）。 */
export function quickPromptsForScope(
  scope: Pick<ResolvedHarnessScope, "page" | "stageId" | "roleId" | "allowedProposalKinds">,
): string[] {
  const kinds = new Set(scope.allowedProposalKinds);
  const prompts: string[] = [];
  if (scope.page === "target" && kinds.has("backfill_market_gap")) {
    prompts.push("競品動向與市場缺口情報", "觀察到競品降價 displacement");
  }
  if (kinds.has("backfill_pain_stakes")) {
    prompts.push("客戶真實痛點場景", "不解決會白白損失什麼");
  }
  if (kinds.has("backfill_objection")) {
    prompts.push("客戶抗拒點私訊");
  }
  if (kinds.has("normalize_creative_brief")) {
    prompts.push("把「質感好一點」變成可驗收簡報");
  }
  if (kinds.has("route_s3_traffic")) {
    prompts.push("流量不足，先補導流切角");
  }
  if (kinds.has("update_s4_copy")) {
    prompts.push("改寫文案：");
  }
  if (scope.page === "team" && kinds.has("install_skill")) {
    prompts.push("建立角色技能");
  }
  if (kinds.has("update_assistant_model")) {
    prompts.push("幫我選適合的 AI 助理模型");
  }
  if (kinds.has("update_role_model_binding")) {
    prompts.push("幫我選這個角色的模型");
  }
  if (prompts.length === 0) {
    prompts.push("你可以幫我做什麼？");
  }
  return prompts;
}
