import fs from "node:fs";
import path from "node:path";
import type { Context, Hono } from "hono";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { ApiDeps } from "./deps";
import {
  apiError,
  assertSafeSlug,
  isPlainObject,
  optionalTenantQuery,
  pickString,
  readExpectedSha256,
  readJsonBody,
  requireParam,
  requireString,
  requireTenantDir,
  stringArray,
  validateRoleRef,
  writeTextAtomic,
} from "./utils";
import {
  loadEffectiveRoleOverlay,
  loadEffectiveRoleProfile,
  resolveEffectiveRoleProfilePath,
  resolveRolePaths,
  tenantCustomRoleDir,
} from "../../core/engine/override-resolver";
import {
  ConflictError,
  sha256Text,
  updateYamlPreservingComments,
} from "../../core/runtime/yaml-guard";
import { CatalogDb } from "../../core/db/catalog-db";
import { loadEffectivePipeline } from "../../core/engine/override-resolver";
import type {
  ModelBinding,
  RoleMetricsEntry,
  RoleMetricsResponse,
  RoleSummary,
} from "../../shared/types";
import { normalizeModelBinding } from "../../shared/model-binding";
import { validateBotModelBinding } from "../../shared/bot-model-binding";
import { botIdSafeDir, isValidBotId } from "../../core/runtime/bot-id";
import { isModelEnabledInProviderCenter } from "../../core/runtime/bot-model";
import { buildProviderCenterSnapshot } from "../../core/runtime/model-catalog";
import {
  deleteCustomRoleWithProjection,
  restoreTenantRoleDefaultsWithProjection,
  writeCustomRoleWithProjection,
  writeEngineRoleWithProjection,
  writeTenantRoleWithProjection,
} from "../../core/runtime/bot-projection";
import {
  isBotCutoverActive,
  isBotCutoverActiveForTenantDir,
  isBotCutoverStateInvalid,
  assertBotStoreWriteAllowed,
} from "../../core/runtime/bot-cutover-state";
import {
  BotStoreWriteError,
  readBotStoreOverrideSha,
  writeBaseBotStoreModel,
  writeTenantBotStoreModel,
} from "../../core/runtime/bot-store-writes";
import { loadBotEntry } from "../../core/runtime/bot-registry";
import { clearTombstoneMarker } from "../../core/runtime/bot-tombstone";

const REVIEWER_LOCKED = ["write_draft", "bash", "edit"];
const RESERVED_ROLE_SLUGS = new Set(["orchestrator", "workspace-assistant"]);

function providerCenterSnapshotForTeam(deps: ApiDeps) {
  return buildProviderCenterSnapshot({
    ...(deps.configPath ? { configPath: deps.configPath } : {}),
    ...(deps.credentialsPath ? { credentialsPath: deps.credentialsPath } : {}),
    ...(deps.modelCatalogCachePath ? { modelCatalogCachePath: deps.modelCatalogCachePath } : {}),
    ...(deps.providerCenterEnv ? { env: deps.providerCenterEnv } : {}),
  });
}

function roleParam(c: Context): string {
  const direct = c.req.param("roleId");
  if (direct !== undefined) {
    let decoded = direct;
    try {
      decoded = decodeURIComponent(direct);
    } catch {
      // validateRoleRef handles bad encoding below
    }
    return validateRoleRef(decoded, "roleId");
  }
  const sub = c.req.param("subRole");
  if (sub !== undefined) return validateRoleRef(`reviewers/${sub}`, "roleId");
  throw apiError(400, "缺少 roleId", "INVALID_PARAM");
}

function roleExistingInfo(deps: ApiDeps, roleRef: string, tenantDir?: string) {
  const paths = resolveRolePaths(deps.registryDir, roleRef, tenantDir);
  const baseExists = fs.existsSync(paths.baseProfilePath);
  const customDir = tenantDir ? tenantCustomRoleDir(tenantDir, roleRef) : null;
  const customProfilePath = customDir ? path.join(customDir, "profile.yaml") : null;
  const customExists = Boolean(customProfilePath && fs.existsSync(customProfilePath));
  const overrideExists = Boolean(paths.overrideProfilePath && fs.existsSync(paths.overrideProfilePath));
  return { paths, baseExists, customDir, customProfilePath, customExists, overrideExists };
}

function effectiveProfilePath(deps: ApiDeps, roleRef: string, tenantDir?: string): string | null {
  return resolveEffectiveRoleProfilePath(deps.registryDir, roleRef, tenantDir);
}

function roleSummaryFromDisk(
  deps: ApiDeps,
  roleRef: string,
  tenantDir?: string,
): RoleSummary & { sha256: string } {
  const result = loadEffectiveRoleProfile(deps.registryDir, roleRef, tenantDir);
  const profile = result.profile;
  const file = effectiveProfilePath(deps, roleRef, tenantDir);
  if (!file) throw apiError(404, `找不到角色：${roleRef}`, "NOT_FOUND");
  const sha256 = sha256Text(fs.readFileSync(file, "utf8"));
  const summary: RoleSummary & { sha256: string } = {
    ref: roleRef,
    role_ref: roleRef,
    id: String(profile.id ?? roleRef),
    name: typeof profile.name === "string" ? profile.name : undefined,
    display_name:
      typeof profile.display_name === "string"
        ? profile.display_name
        : typeof profile.name === "string"
          ? profile.name
          : undefined,
    stage: typeof profile.stage === "string" ? profile.stage : undefined,
    description: typeof profile.description === "string" ? profile.description : undefined,
    skills: profile.skills ?? [],
    has_override: result.hasOverride,
    default_model_alias:
      typeof profile.default_model_alias === "string" ? profile.default_model_alias : undefined,
    model_binding: normalizeModelBinding((profile as Record<string, unknown>).model_binding),
    default_max_turns:
      typeof profile.default_max_turns === "number" ? profile.default_max_turns : undefined,
    ref_vlm_optional: profile.ref_vlm_optional === true,
    internal_probe: profile.internal_probe === true,
    role_meta: profile.role_meta,
    disabled: (profile as Record<string, unknown>).disabled === true,
    sha256,
  };
  if (tenantDir && isBotCutoverActiveForTenantDir(tenantDir)) {
    // Phase 2C cutover 後：角色模型權威是 bot store；舊 role YAML 的 model_binding 不得當成現值回傳。
    const entry = loadBotEntry({
      registryDir: deps.registryDir,
      tenantDir,
      botId: `role:${roleRef}`,
    });
    const binding = entry && entry.available ? normalizeModelBinding(entry.bot.config.model_binding) : null;
    if (binding) summary.model_binding = binding;
    else delete summary.model_binding;
    if (entry && entry.available) summary.disabled = entry.bot.config.status === "disabled";
    summary.model_binding_source = "bot_store";
  } else if (!tenantDir && isBotCutoverActive(deps.tenantsRoot)) {
    // P1-2：engine scope 回應也必須從 base bot store 投影（不再呈現舊 role YAML binding）。
    const entry = loadBotEntry({
      registryDir: deps.registryDir,
      botId: `role:${roleRef}`,
      baseOnly: true,
      cutoverActive: true,
      ignorePending: true,
    });
    const binding = entry && entry.available ? normalizeModelBinding(entry.bot.config.model_binding) : null;
    if (binding) summary.model_binding = binding;
    else delete summary.model_binding;
    if (entry && entry.available) summary.disabled = entry.bot.config.status === "disabled";
    summary.model_binding_source = "bot_store";
  } else {
    summary.model_binding_source = "legacy_role_profile";
  }
  return summary;
}

function scanRoleRefs(dir: string, prefix = ""): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(dir, entry.name);
    if (fs.existsSync(path.join(abs, "profile.yaml"))) out.push(rel);
    out.push(...scanRoleRefs(abs, rel));
  }
  return out.sort();
}

function isReviewerRole(roleRef: string, profile: Record<string, unknown>): boolean {
  if (roleRef.startsWith("reviewers/")) return true;
  if (profile.kind === "review" || profile.is_reviewer === true) return true;
  if (typeof profile.stage === "string" && /^CHECKER/i.test(profile.stage)) return true;
  return false;
}

function checkReviewerUnlockRequest(
  isReviewer: boolean,
  patch: Record<string, unknown>,
): void {
  if (!isReviewer) return;
  const forbiddenCandidates: unknown[] = [];
  if (patch.forbidden_tools !== undefined) forbiddenCandidates.push(patch.forbidden_tools);
  if (isPlainObject(patch.output_rules) && patch.output_rules.forbidden_tools !== undefined) {
    forbiddenCandidates.push(patch.output_rules.forbidden_tools);
  }
  for (const candidate of forbiddenCandidates) {
    if (!Array.isArray(candidate)) {
      throw apiError(400, "審查官 forbidden_tools 不可被覆寫為非陣列", "REVIEWER_LOCKED");
    }
    const values = stringArray(candidate);
    if (!REVIEWER_LOCKED.every((tool) => values.includes(tool))) {
      throw apiError(
        400,
        "審查官角色的 write_draft / bash / edit 屬強制不可覆寫聯集，不可移除",
        "REVIEWER_LOCKED",
      );
    }
  }
  const allowedCandidates: unknown[] = [];
  for (const key of ["allowed_tools", "must_use_tools", "tools"]) {
    if (patch[key] !== undefined) allowedCandidates.push(patch[key]);
  }
  if (isPlainObject(patch.output_rules)) {
    for (const key of ["allowed_tools", "must_use_tools", "tools"]) {
      if (patch.output_rules[key] !== undefined) allowedCandidates.push(patch.output_rules[key]);
    }
  }
  for (const candidate of allowedCandidates) {
    if (!Array.isArray(candidate)) continue;
    const values = stringArray(candidate);
    const unlocked = REVIEWER_LOCKED.find((tool) => values.includes(tool));
    if (unlocked) {
      throw apiError(
        400,
        `審查官角色不可透過 allowed_tools 解鎖 ${unlocked}`,
        "REVIEWER_LOCKED",
      );
    }
  }
}

function applyProfilePatchToYaml(
  raw: string,
  patch: Record<string, unknown>,
  options: { baseRoleMeta?: Record<string, unknown> } = {},
): string {
  return updateYamlPreservingComments(raw, (doc) => {
    const currentMeta = isPlainObject(options.baseRoleMeta) ? options.baseRoleMeta : {};
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      if (key === "overlay_append" || key === "expected_sha256" || key === "expectedSha256") {
        continue;
      }
      if (key === "forbidden_tools") {
        const tools = stringArray(value);
        doc.setIn(["output_rules", "forbidden_tools"], tools);
        continue;
      }
      if (key === "allowed_tools" || key === "must_use_tools" || key === "tools") {
        doc.setIn(["output_rules", key], stringArray(value));
        continue;
      }
      if (key === "output_rules") {
        if (!isPlainObject(value)) continue;
        for (const [nestedKey, nestedValue] of Object.entries(value)) {
          if (nestedValue === undefined) continue;
          if (nestedKey === "forbidden_tools") {
            doc.setIn(["output_rules", "forbidden_tools"], stringArray(nestedValue));
          } else if (
            nestedKey === "allowed_tools" ||
            nestedKey === "must_use_tools" ||
            nestedKey === "tools"
          ) {
            doc.setIn(["output_rules", nestedKey], stringArray(nestedValue));
          } else {
            doc.setIn(["output_rules", nestedKey], nestedValue);
          }
        }
        continue;
      }
      if (key === "role_meta") {
        if (!isPlainObject(value)) continue;
        doc.set("role_meta", { ...currentMeta, ...value });
        continue;
      }
      if (key === "skills_add" || key === "skills_remove") {
        const list = Array.isArray(value)
          ? [...new Set(stringArray(value))]
          : [];
        doc.set(key, list);
        continue;
      }
      doc.set(key, value);
    }
  });
}

function appendOverlayFile(overlayPath: string | null, content: string): void {
  if (!overlayPath) return;
  const existing = fs.existsSync(overlayPath) ? fs.readFileSync(overlayPath, "utf8") : "";
  const next = existing.trim().length > 0 ? `${existing.replace(/\s+$/, "")}\n\n${content}\n` : `${content}\n`;
  writeTextAtomic(overlayPath, next);
}

function tenantFromBody(c: Context, body: Record<string, unknown>): string {
  const raw = pickString(body.tenant, body.tenant_id, body.tenantId, c.req.query("tenant"));
  if (!raw) throw apiError(400, "缺少 tenant", "INVALID_BODY");
  return assertSafeSlug(raw, "tenant");
}

function readYamlObject(raw: string): Record<string, unknown> {
  const parsed = parseYaml(raw);
  return isPlainObject(parsed) ? parsed : {};
}

function numericRate(value: number, total: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.round((value / total) * 10000) / 10000;
}

function zeroMetrics(roleId: string): RoleMetricsEntry {
  return {
    role_id: roleId,
    active_count: 0,
    total_count: 0,
    pass_rate: 0,
    intercept_rate: 0,
    avg_cost_usd: 0,
    total_cost_usd: 0,
    top_rejection_reasons: [],
  };
}

export interface TenantRoleModelState {
  binding: ModelBinding | null;
  sha256: string;
  displayName: string;
}

function tenantRolePatchTarget(deps: ApiDeps, roleRef: string, tenantDir: string): {
  targetPath: string;
  lockRaw: string;
  transformRaw: string;
} {
  const info = roleExistingInfo(deps, roleRef, tenantDir);
  if (!info.baseExists && !info.customExists) {
    throw apiError(404, `找不到角色：${roleRef}`, "NOT_FOUND");
  }
  if (info.overrideExists && info.paths.overrideProfilePath) {
    const lockRaw = fs.readFileSync(info.paths.overrideProfilePath, "utf8");
    return { targetPath: info.paths.overrideProfilePath, lockRaw, transformRaw: lockRaw };
  }
  if (info.customExists && info.customProfilePath) {
    const lockRaw = fs.readFileSync(info.customProfilePath, "utf8");
    return { targetPath: info.customProfilePath, lockRaw, transformRaw: lockRaw };
  }
  if (info.baseExists) {
    const lockRaw = fs.readFileSync(info.paths.baseProfilePath, "utf8");
    return {
      targetPath: info.paths.overrideProfilePath!,
      lockRaw,
      transformRaw: `# 租戶角色覆寫（${roleRef}）— 只記錄差異\n`,
    };
  }
  throw apiError(404, `找不到角色：${roleRef}`, "NOT_FOUND");
}

export function readTenantRoleModelState(
  deps: ApiDeps,
  tenant: string,
  roleRef: string,
): TenantRoleModelState {
  const tenantDir = requireTenantDir(deps, tenant);
  const effective = loadEffectiveRoleProfile(deps.registryDir, roleRef, tenantDir);
  const profile = effective.profile as unknown as Record<string, unknown>;
  const displayName =
    (typeof profile.display_name === "string" && profile.display_name) ||
    (typeof profile.name === "string" && profile.name) ||
    roleRef;
  if (isBotCutoverActiveForTenantDir(tenantDir)) {
    // Phase 2C cutover 後：角色模型現值與樂觀鎖基準都是 bot store（不是舊 role YAML）。
    const botId = `role:${roleRef}`;
    const entry = loadBotEntry({ registryDir: deps.registryDir, tenantDir, botId });
    return {
      binding:
        entry && entry.available ? normalizeModelBinding(entry.bot.config.model_binding) ?? null : null,
      sha256: readBotStoreOverrideSha(tenantDir, botId),
      displayName,
    };
  }
  const target = tenantRolePatchTarget(deps, roleRef, tenantDir);
  return {
    binding: normalizeModelBinding(profile.model_binding) ?? null,
    sha256: sha256Text(target.lockRaw),
    displayName,
  };
}

export function updateTenantRoleModelBinding(
  deps: ApiDeps,
  tenant: string,
  roleRef: string,
  binding: ModelBinding,
  expectedSha256?: string,
): { before: ModelBinding | null; after: ModelBinding; path: string } {
  const tenantDir = requireTenantDir(deps, tenant);
  if (isBotCutoverActiveForTenantDir(tenantDir)) {
    // Phase 2C cutover 後：委託 bot store 單一寫入口（不寫、不雙寫舊 role YAML）。
    const botId = `role:${roleRef}`;
    const entryBefore = loadBotEntry({ registryDir: deps.registryDir, tenantDir, botId });
    const before =
      entryBefore && entryBefore.available
        ? normalizeModelBinding(entryBefore.bot.config.model_binding) ?? null
        : null;
    const strict = validateBotModelBinding(binding, { label: "model_binding" });
    if (!strict.ok) throw apiError(400, strict.message, "INVALID_MODEL_BINDING");
    try {
      const written = writeTenantBotStoreModel({
        registryDir: deps.registryDir,
        tenantDir,
        botId,
        patch: { model_binding: strict.binding },
        ...(expectedSha256 ? { expectedSha256 } : {}),
        providerSnapshot: providerCenterSnapshotForTeam(deps),
      });
      return {
        before,
        after: normalizeModelBinding(written.bot.config.model_binding)!,
        path: path.relative(tenantDir, written.override_path),
      };
    } catch (error) {
      if (error instanceof BotStoreWriteError) throw apiError(error.statusCode, error.message, error.code);
      throw error;
    }
  }
  const target = tenantRolePatchTarget(deps, roleRef, tenantDir);
  const lockSha = sha256Text(target.lockRaw);
  if (expectedSha256 && expectedSha256 !== lockSha) {
    throw new ConflictError(`${roleRef} profile 已被其他操作修改（sha256 不符）`);
  }
  const effective = loadEffectiveRoleProfile(deps.registryDir, roleRef, tenantDir);
  const profile = effective.profile as unknown as Record<string, unknown>;
  const before = normalizeModelBinding(profile.model_binding) ?? null;
  const normalized = normalizeModelBinding(binding);
  if (!normalized) {
    throw apiError(400, "model_binding 需要非空 provider 與 model", "INVALID_MODEL_BINDING");
  }
  const nextRaw = applyProfilePatchToYaml(
    target.transformRaw,
    { model_binding: normalized },
    { baseRoleMeta: profile.role_meta as Record<string, unknown> | undefined },
  );
  writeTenantRoleWithProjection({
    registryDir: deps.registryDir,
    tenantsRoot: deps.tenantsRoot,
    tenant,
    roleRef,
    authorityPath: target.targetPath,
    writeAuthority: () => writeTextAtomic(target.targetPath, nextRaw),
    fault: deps.botProjectionFault,
    configPath: deps.configPath,
  });
  return {
    before,
    after: normalized,
    path: path.relative(tenantDir, target.targetPath),
  };
}

export function registerTeamRoutes(app: Hono, deps: ApiDeps): void {
  // Phase 2C P1-1：cutover state 損壞 → Team API fail closed。
  for (const path of ["/api/roles", "/api/roles/*"]) {
    app.use(path, async (_c, next) => {
      if (isBotCutoverStateInvalid(deps.tenantsRoot)) {
        throw apiError(
          409,
          "bot authority cutover state 損壞（fail closed）；請人工修復 cutover state，不得以舊或新權威繼續。",
          "BOT_CUTOVER_STATE_INVALID",
        );
      }
      await next();
    });
  }
  const handlePatchRole = async (c: Context) => {
    const roleRef = roleParam(c);
    const body = await readJsonBody(c);
    const scopeRaw = pickString(body.scope) ?? "tenant";
    if (scopeRaw !== "tenant" && scopeRaw !== "engine") {
      throw apiError(400, "scope 只能是 tenant 或 engine", "INVALID_BODY");
    }
    const tenantDir =
      scopeRaw === "tenant"
        ? (() => {
            const tenant = tenantFromBody(c, body);
            return requireTenantDir(deps, tenant);
          })()
        : undefined;
    if (scopeRaw === "engine" && body.confirm_engine_edit !== true) {
      throw apiError(
        400,
        "修改 engine 角色必須明確帶 confirm_engine_edit: true",
        "CONFIRM_ENGINE_EDIT_REQUIRED",
      );
    }
    // P1-4：preparing／reversing（cutover 進行中）全域停寫；state 損壞 → BOT_CUTOVER_STATE_INVALID。
    assertBotStoreWriteAllowed(deps.tenantsRoot);
    const rawPatch = isPlainObject(body.patch) ? body.patch : body;
    const patch: Record<string, unknown> = { ...rawPatch };
    delete patch.scope;
    delete patch.tenant;
    delete patch.expected_sha256;
    delete patch.expectedSha256;
    delete patch.confirm_engine_edit;
    delete patch.patch;

    const info = roleExistingInfo(deps, roleRef, tenantDir);
    if (!info.baseExists && !info.customExists) {
      throw apiError(404, `找不到角色：${roleRef}`, "NOT_FOUND");
    }
    if (patch.model_binding !== undefined) {
      if (patch.model_binding === null) {
        throw apiError(
          400,
          "角色必須有明確 model_binding，不可清除（SSOT §9.1）",
          "MODEL_BINDING_REQUIRED",
        );
      }
      if (!normalizeModelBinding(patch.model_binding)) {
        throw apiError(
          400,
          "model_binding 需要非空 provider 與 model（thinking/max_tokens 選填）",
          "INVALID_MODEL_BINDING",
        );
      }
    }
    const effectiveBefore = loadEffectiveRoleProfile(deps.registryDir, roleRef, tenantDir);
    const effectiveProfile = effectiveBefore.profile as unknown as Record<string, unknown>;
    const reviewer = isReviewerRole(roleRef, effectiveProfile);
    checkReviewerUnlockRequest(reviewer, patch);

    let targetPath: string;
    let lockRaw: string;
    let transformRaw: string;
    if (scopeRaw === "engine") {
      if (!info.baseExists) throw apiError(404, `找不到引擎角色：${roleRef}`, "NOT_FOUND");
      targetPath = info.paths.baseProfilePath;
      lockRaw = fs.readFileSync(targetPath, "utf8");
      transformRaw = lockRaw;
    } else if (info.overrideExists && info.paths.overrideProfilePath) {
      targetPath = info.paths.overrideProfilePath;
      lockRaw = fs.readFileSync(targetPath, "utf8");
      transformRaw = lockRaw;
    } else if (info.customExists && info.customProfilePath) {
      targetPath = info.customProfilePath;
      lockRaw = fs.readFileSync(targetPath, "utf8");
      transformRaw = lockRaw;
    } else if (info.baseExists) {
      targetPath = info.paths.overrideProfilePath!;
      lockRaw = fs.readFileSync(info.paths.baseProfilePath, "utf8");
      // 租戶 override 只寫差異，不整份拷貝公開引擎範本。
      transformRaw = `# 租戶角色覆寫（${roleRef}）— 只記錄差異\n`;
    } else {
      throw apiError(404, `找不到角色：${roleRef}`, "NOT_FOUND");
    }

    const expectedSha = readExpectedSha256(c, body);
    const cutoverTenantActive = scopeRaw === "tenant" && isBotCutoverActiveForTenantDir(tenantDir);
    const cutoverEngineActive = scopeRaw === "engine" && isBotCutoverActive(deps.tenantsRoot);
    const cutoverActive = cutoverTenantActive || cutoverEngineActive;
    const botModelLockSha =
      cutoverTenantActive && tenantDir
        ? readBotStoreOverrideSha(tenantDir, `role:${roleRef}`)
        : cutoverEngineActive
          ? (() => {
              const file = path.join(deps.registryDir, "bots", botIdSafeDir(`role:${roleRef}`), "bot.yaml");
              return fs.existsSync(file) ? sha256Text(fs.readFileSync(file, "utf8")) : "";
            })()
          : null;
    if (
      expectedSha !== undefined &&
      expectedSha !== sha256Text(lockRaw) &&
      !(cutoverActive && botModelLockSha !== null && expectedSha === botModelLockSha)
    ) {
      throw new ConflictError(`${roleRef} profile 已被其他操作修改（sha256 不符）`);
    }
    if (cutoverActive) {
      // Phase 2C cutover 後：舊 role YAML 不再寫 model_binding（模型權威唯一在 bot store）。
      // - model_binding／disabled（lifecycle）→ bot store（同一鎖內一次寫入；不假成功）。
      // - 其他非模型欄位 → 舊 role YAML 仍可寫（純檔案輸入，不重建/不覆寫 bot store 投影）。
      const { model_binding: modelPatch, ...yamlPatch } = patch as Record<string, unknown>;
      const disabledPatch = typeof yamlPatch.disabled === "boolean" ? yamlPatch.disabled : undefined;
      let modelWriteInfo: Record<string, unknown> | null = null;
      const snapshot = providerCenterSnapshotForTeam(deps);
      const botPatch: {
        model_binding?: ReturnType<typeof validateBotModelBinding> extends { ok: true; binding: infer B } ? B : never;
        status?: "active" | "disabled";
      } = {};
      if (modelPatch !== undefined) {
        const strict = validateBotModelBinding(modelPatch, { label: "model_binding" });
        if (!strict.ok) throw apiError(400, strict.message, "INVALID_MODEL_BINDING");
        if (!isModelEnabledInProviderCenter(strict.binding.provider, strict.binding.model, snapshot)) {
          throw apiError(
            409,
            `模型 ${strict.binding.provider}/${strict.binding.model} 不在已啟用清單中（請先於供應商中心加入並勾選模型）。`,
            "MODEL_DISABLED",
          );
        }
        botPatch.model_binding = strict.binding as any;
      }
      if (disabledPatch !== undefined) {
        botPatch.status = disabledPatch ? "disabled" : "active";
      }
      if (botPatch.model_binding !== undefined || botPatch.status !== undefined) {
        try {
          if (cutoverTenantActive && tenantDir) {
            const currentSha = readBotStoreOverrideSha(tenantDir, `role:${roleRef}`);
            const written = writeTenantBotStoreModel({
              registryDir: deps.registryDir,
              tenantDir,
              botId: `role:${roleRef}`,
              patch: botPatch,
              ...(expectedSha !== undefined && expectedSha === currentSha ? { expectedSha256: expectedSha } : {}),
              providerSnapshot: snapshot,
            });
            modelWriteInfo = {
              source: "bot_store",
              bot_id: `role:${roleRef}`,
              model_binding: written.bot.config.model_binding,
              status: written.bot.config.status,
              override_sha256: written.override_sha256,
              effective_bot_digest: written.bot.effective_bot_digest,
            };
          } else {
            const baseFile = path.join(deps.registryDir, "bots", botIdSafeDir(`role:${roleRef}`), "bot.yaml");
            const currentSha = fs.existsSync(baseFile) ? sha256Text(fs.readFileSync(baseFile, "utf8")) : "";
            const written = writeBaseBotStoreModel({
              registryDir: deps.registryDir,
              tenantsRoot: deps.tenantsRoot,
              botId: `role:${roleRef}`,
              patch: botPatch,
              ...(expectedSha !== undefined && expectedSha === currentSha ? { expectedSha256: expectedSha } : {}),
              providerSnapshot: snapshot,
            });
            modelWriteInfo = {
              source: "bot_store",
              bot_id: `role:${roleRef}`,
              scope: "engine",
              model_binding: written.bot.config.model_binding,
              status: written.bot.config.status,
              override_sha256: written.override_sha256,
              effective_bot_digest: written.bot.effective_bot_digest,
            };
          }
        } catch (error) {
          if (error instanceof BotStoreWriteError) throw apiError(error.statusCode, error.message, error.code);
          throw error;
        }
      }
      const yamlKeys = Object.keys(yamlPatch).filter(
        (key) => !["overlay_append", "expected_sha256", "expectedSha256"].includes(key),
      );
      if (yamlKeys.length > 0) {
        const nextYaml = applyProfilePatchToYaml(transformRaw, yamlPatch, {
          baseRoleMeta: effectiveProfile.role_meta as Record<string, unknown> | undefined,
        });
        // 不再走舊投影交易：cutover 後 bot store 是權威，舊 role YAML 只作設定輸入。
        writeTextAtomic(targetPath, nextYaml);
      }
      let cutoverOverlay: string | null = null;
      const overlayAppendCutover = patch.overlay_append;
      if (typeof overlayAppendCutover === "string" && overlayAppendCutover.trim().length > 0) {
        if (scopeRaw === "engine") {
          appendOverlayFile(info.paths.baseOverlayPath, overlayAppendCutover);
          cutoverOverlay = info.paths.baseOverlayPath;
        } else {
          appendOverlayFile(info.paths.overrideOverlayPath, overlayAppendCutover);
          cutoverOverlay = info.paths.overrideOverlayPath;
        }
      }
      const roleCutover = roleSummaryFromDisk(deps, roleRef, tenantDir);
      return c.json({
        ok: true,
        role: roleCutover,
        path: path.relative(
          scopeRaw === "engine" ? path.dirname(deps.registryDir) : tenantDir!,
          targetPath,
        ),
        appended_overlay: cutoverOverlay,
        ...(modelWriteInfo ? { model_authority: modelWriteInfo } : {}),
      });
    }
    const nextRaw = applyProfilePatchToYaml(transformRaw, patch, {
      baseRoleMeta: effectiveProfile.role_meta as Record<string, unknown> | undefined,
    });
    if (scopeRaw === "tenant") {
      writeTenantRoleWithProjection({
        registryDir: deps.registryDir,
        tenantsRoot: deps.tenantsRoot,
        tenant: tenantFromBody(c, body),
        roleRef,
        authorityPath: targetPath,
        writeAuthority: () => writeTextAtomic(targetPath, nextRaw),
        fault: deps.botProjectionFault,
        configPath: deps.configPath,
      });
    } else {
      writeEngineRoleWithProjection({
        registryDir: deps.registryDir,
        tenantsRoot: deps.tenantsRoot,
        roleRef,
        authorityPath: targetPath,
        writeAuthority: () => writeTextAtomic(targetPath, nextRaw),
        fault: deps.botProjectionFault,
        configPath: deps.configPath,
      });
    }

    let appendedOverlay: string | null = null;
    const overlayAppend = patch.overlay_append;
    if (typeof overlayAppend === "string" && overlayAppend.trim().length > 0) {
      if (scopeRaw === "engine") {
        const baseOverlay = info.paths.baseOverlayPath;
        appendOverlayFile(baseOverlay, overlayAppend);
        appendedOverlay = baseOverlay;
      } else {
        const overlayPath = info.paths.overrideOverlayPath;
        appendOverlayFile(overlayPath, overlayAppend);
        appendedOverlay = overlayPath;
      }
    }
    const role = roleSummaryFromDisk(deps, roleRef, tenantDir);
    return c.json({
      ok: true,
      role,
      path: path.relative(
        scopeRaw === "engine" ? path.dirname(deps.registryDir) : tenantDir!,
        targetPath,
      ),
      appended_overlay: appendedOverlay,
    });
  };

  app.patch("/api/roles/:roleId", handlePatchRole);
  app.patch("/api/roles/reviewers/:subRole", handlePatchRole);

  app.post("/api/roles", async (c) => {
    const body = await readJsonBody(c);
    const tenant = tenantFromBody(c, body);
    const tenantDir = requireTenantDir(deps, tenant);
    assertBotStoreWriteAllowed(deps.tenantsRoot);
    const slugRaw = pickString(body.slug, body.id, body.role_id, body.roleId);
    if (!slugRaw) throw apiError(400, "缺少 slug", "INVALID_BODY");
    if (
      slugRaw.includes("..") ||
      RESERVED_ROLE_SLUGS.has(slugRaw) ||
      !isValidBotId(`role:${slugRaw}`)
    ) {
      throw apiError(
        400,
        `slug 不合法（僅允許小寫字母、數字與 . _ -，且不可為保留字）：${slugRaw}`,
        "INVALID_PARAM",
      );
    }
    const slug = slugRaw;
    const kindReview =
      body.kind === "review" ||
      body.kind === "reviewer" ||
      body.role_type === "review" ||
      body.is_reviewer === true;
    const baseProfilePath = path.join(deps.registryDir, "roles", slug, "profile.yaml");
    const customDir = tenantCustomRoleDir(tenantDir, slug);
    if (fs.existsSync(baseProfilePath) || fs.existsSync(customDir)) {
      throw new ConflictError(`角色 slug 已存在：${slug}`);
    }
    let schemaName = pickString(body.schema);
    if (kindReview) schemaName = "review_verdict.schema.json";
    if (!schemaName) throw apiError(400, "缺少 schema", "INVALID_BODY");
    if (
      schemaName.includes("/") ||
      schemaName.includes("\\") ||
      schemaName.includes("..") ||
      !schemaName.endsWith(".json")
    ) {
      throw apiError(400, "schema 必須為單一 schema 檔名", "INVALID_BODY");
    }
    if (!fs.existsSync(path.join(deps.registryDir, "schemas", schemaName))) {
      throw apiError(400, `找不到 schema：${schemaName}`, "SCHEMA_NOT_FOUND");
    }
    if (body.model_binding === undefined || body.model_binding === null) {
      throw apiError(
        400,
        "建立角色需要明確 model_binding（provider/model；thinking/max_tokens 選填）；角色不跟隨全域模型（SSOT §9.1）",
        "MODEL_BINDING_REQUIRED",
      );
    }
    const strictBinding = validateBotModelBinding(body.model_binding, { label: "model_binding" });
    if (!strictBinding.ok) {
      throw apiError(400, strictBinding.message, "INVALID_MODEL_BINDING");
    }
    const modelBinding = strictBinding.binding;
    if (
      !isModelEnabledInProviderCenter(
        modelBinding.provider,
        modelBinding.model,
        providerCenterSnapshotForTeam(deps),
      )
    ) {
      throw apiError(
        409,
        `模型 ${modelBinding.provider}/${modelBinding.model} 不在已啟用清單中（請先於供應商中心加入並勾選模型）。`,
        "MODEL_DISABLED",
      );
    }
    const displayName = pickString(body.display_name, body.name) ?? slug;
    const allowed = Array.isArray(body.allowed_tools) ? stringArray(body.allowed_tools) : [];
    const mustUse = Array.isArray(body.must_use_tools)
      ? stringArray(body.must_use_tools)
      : [];
    const requestedForbidden = Array.isArray(body.forbidden_tools)
      ? stringArray(body.forbidden_tools)
      : [];
    if (kindReview) {
      for (const tool of REVIEWER_LOCKED) {
        if (allowed.includes(tool) || mustUse.includes(tool)) {
          throw apiError(
            400,
            `審查官角色不可允許或要求 ${tool}`,
            "REVIEWER_LOCKED",
          );
        }
      }
    }
    const forbidden = kindReview
      ? [...new Set([...REVIEWER_LOCKED, ...requestedForbidden])]
      : requestedForbidden;
    const outputRules: Record<string, unknown> = {};
    if (forbidden.length > 0) outputRules.forbidden_tools = forbidden;
    if (allowed.length > 0) outputRules.allowed_tools = allowed;
    if (mustUse.length > 0) outputRules.must_use_tools = mustUse;
    if (kindReview) {
      outputRules.must_use_tools = ["submit_contract", "read_input"];
      outputRules.forbidden_tools = [...new Set([...REVIEWER_LOCKED, ...forbidden])];
    }
    const skills = stringArray(body.skills ?? body.skills_add);
    const customCutoverActive = isBotCutoverActiveForTenantDir(tenantDir);
    const profile: Record<string, unknown> = {
      id: slug,
      name: displayName,
      display_name: displayName,
      stage: pickString(body.stage) ?? (kindReview ? "CHECKER_REVIEW" : "CUSTOM"),
      description: pickString(body.description) ?? "",
      kind: kindReview ? "review" : pickString(body.kind) ?? "exec",
      schema: schemaName,
      skills,
      default_model_alias: pickString(body.default_model_alias) ?? "balanced",
      // Phase 2C cutover 後：模型權威在 bot store（tenant bot.override.yaml）；舊 role YAML 不再寫 model_binding。
      ...(customCutoverActive ? {} : { model_binding: modelBinding }),
      default_max_turns:
        typeof body.default_max_turns === "number" && Number.isFinite(body.default_max_turns)
          ? body.default_max_turns
          : kindReview
            ? 8
            : 10,
      output_rules: outputRules,
    };
    if (kindReview) {
      profile.forbidden_tools = outputRules.forbidden_tools;
    }
    if (isPlainObject(body.role_meta)) profile.role_meta = body.role_meta;
    if (typeof body.ref_vlm_optional === "boolean") {
      profile.ref_vlm_optional = body.ref_vlm_optional;
    }
    for (const key of ["description", "language", "model_alias"]) {
      if (typeof body[key] === "string" && !(key in profile)) profile[key] = body[key];
    }
    const profileYaml = `# 租戶自訂角色（${slug}）— 由 Team API 建立\n${stringifyYaml(profile)}`;
    const overlayContent =
      pickString(body.overlay, body.overlay_md) ??
      `# ${displayName}\n\n此為租戶自訂角色，請依綁定的 schema 契約交付輸出。\n`;
    const profilePath = path.join(customDir, "profile.yaml");
    const overlayPath = path.join(customDir, "overlay.md");
    if (customCutoverActive) {
      // Phase 2C cutover 後：role profile（不含 model_binding）＋ tenant bot store（binding）為權威；
      // 失敗時還原檔案，不留下半建立狀態。
      const profileBefore = fs.existsSync(profilePath) ? fs.readFileSync(profilePath, "utf8") : null;
      const overlayBefore = fs.existsSync(overlayPath) ? fs.readFileSync(overlayPath, "utf8") : null;
      writeTextAtomic(profilePath, profileYaml);
      writeTextAtomic(overlayPath, overlayContent);
      try {
        writeTenantBotStoreModel({
          registryDir: deps.registryDir,
          tenantDir,
          botId: `role:${slug}`,
          patch: { model_binding: modelBinding },
          providerSnapshot: providerCenterSnapshotForTeam(deps),
        });
        // 同一 slug 重建：清除舊 tombstone marker，bot 回到 active。
        clearTombstoneMarker(tenantDir, `role:${slug}`);
      } catch (error) {
        try {
          if (profileBefore === null) fs.rmSync(profilePath, { force: true });
          else writeTextAtomic(profilePath, profileBefore);
          if (overlayBefore === null) fs.rmSync(overlayPath, { force: true });
          else writeTextAtomic(overlayPath, overlayBefore);
        } catch {
          // ignore：原錯誤優先
        }
        if (error instanceof BotStoreWriteError) throw apiError(error.statusCode, error.message, error.code);
        throw error;
      }
    } else {
      writeCustomRoleWithProjection({
        registryDir: deps.registryDir,
        tenantsRoot: deps.tenantsRoot,
        tenant,
        roleRef: slug,
        profilePath,
        profileContent: profileYaml,
        overlayPath,
        overlayContent,
        fault: deps.botProjectionFault,
      });
    }
    const role = roleSummaryFromDisk(deps, slug, tenantDir);
    return c.json({
      ok: true,
      slug,
      role,
      path: `${slug}/profile.yaml`,
    });
  });

  app.delete("/api/roles/:roleId", async (c) => {
    const roleRef = roleParam(c);
    const tenant = optionalTenantQuery(c) ?? pickString(c.req.query("tenant"));
    if (!tenant) throw apiError(400, "缺少 tenant 參數", "INVALID_PARAM");
    const safeTenant = assertSafeSlug(tenant, "tenant");
    const tenantDir = requireTenantDir(deps, safeTenant);
    assertBotStoreWriteAllowed(deps.tenantsRoot);
    const info = roleExistingInfo(deps, roleRef, tenantDir);
    const cutoverNow = isBotCutoverActiveForTenantDir(tenantDir);
    if (info.baseExists) {
      const overridePath = info.paths.overrideProfilePath!;
      const existing = fs.existsSync(overridePath) ? fs.readFileSync(overridePath, "utf8") : "";
      const next = updateYamlPreservingComments(existing, (doc) => {
        doc.set("disabled", true);
      });
      if (cutoverNow) {
        // cutover 後：lifecycle 同步 bot store（status=disabled）；不跑舊投影交易。
        writeTenantBotStoreModel({
          registryDir: deps.registryDir,
          tenantDir,
          botId: `role:${roleRef}`,
          patch: { status: "disabled" },
          providerSnapshot: providerCenterSnapshotForTeam(deps),
        });
        writeTextAtomic(overridePath, next);
        const role = roleSummaryFromDisk(deps, roleRef, tenantDir);
        return c.json({ ok: true, deleted: false, disabled: true, role, authority: "bot_store" });
      }
      writeTenantRoleWithProjection({
        registryDir: deps.registryDir,
        tenantsRoot: deps.tenantsRoot,
        tenant: safeTenant,
        roleRef,
        authorityPath: overridePath,
        writeAuthority: () => writeTextAtomic(overridePath, next),
        fault: deps.botProjectionFault,
        configPath: deps.configPath,
      });
      const role = roleSummaryFromDisk(deps, roleRef, tenantDir);
      return c.json({ ok: true, deleted: false, disabled: true, role });
    }
    if (info.customDir && fs.existsSync(info.customDir)) {
      if (cutoverNow) {
        // cutover 後：移除 custom role 並把 bot 轉 tombstone（status=deleted；snapshot/audit 保留）。
        deleteCustomRoleWithProjection({
          registryDir: deps.registryDir,
          tenantsRoot: deps.tenantsRoot,
          tenant: safeTenant,
          roleRef,
          customDir: info.customDir,
          fault: deps.botProjectionFault,
          allowCutover: true,
        });
        return c.json({ ok: true, deleted: true, disabled: false, custom: true, role_id: roleRef, authority: "bot_store" });
      }
      deleteCustomRoleWithProjection({
        registryDir: deps.registryDir,
        tenantsRoot: deps.tenantsRoot,
        tenant: safeTenant,
        roleRef,
        customDir: info.customDir,
        fault: deps.botProjectionFault,
      });
      return c.json({ ok: true, deleted: true, disabled: false, custom: true, role_id: roleRef });
    }
    throw apiError(404, `找不到角色：${roleRef}`, "NOT_FOUND");
  });

  app.delete("/api/roles/reviewers/:subRole", async (c) => {
    const roleRef = roleParam(c);
    const tenant = assertSafeSlug(c.req.query("tenant") ?? "", "tenant");
    const tenantDir = requireTenantDir(deps, tenant);
    assertBotStoreWriteAllowed(deps.tenantsRoot);
    const info = roleExistingInfo(deps, roleRef, tenantDir);
    const cutoverNow = isBotCutoverActiveForTenantDir(tenantDir);
    if (info.baseExists) {
      const overridePath = info.paths.overrideProfilePath!;
      const existing = fs.existsSync(overridePath) ? fs.readFileSync(overridePath, "utf8") : "";
      const next = updateYamlPreservingComments(existing, (doc) => {
        doc.set("disabled", true);
      });
      if (cutoverNow) {
        writeTenantBotStoreModel({
          registryDir: deps.registryDir,
          tenantDir,
          botId: `role:${roleRef}`,
          patch: { status: "disabled" },
          providerSnapshot: providerCenterSnapshotForTeam(deps),
        });
        writeTextAtomic(overridePath, next);
        return c.json({
          ok: true,
          deleted: false,
          disabled: true,
          role: roleSummaryFromDisk(deps, roleRef, tenantDir),
          authority: "bot_store",
        });
      }
      writeTenantRoleWithProjection({
        registryDir: deps.registryDir,
        tenantsRoot: deps.tenantsRoot,
        tenant,
        roleRef,
        authorityPath: overridePath,
        writeAuthority: () => writeTextAtomic(overridePath, next),
        fault: deps.botProjectionFault,
        configPath: deps.configPath,
      });
      return c.json({
        ok: true,
        deleted: false,
        disabled: true,
        role: roleSummaryFromDisk(deps, roleRef, tenantDir),
      });
    }
    if (info.customDir && fs.existsSync(info.customDir)) {
      if (cutoverNow) {
        deleteCustomRoleWithProjection({
          registryDir: deps.registryDir,
          tenantsRoot: deps.tenantsRoot,
          tenant,
          roleRef,
          customDir: info.customDir,
          fault: deps.botProjectionFault,
          allowCutover: true,
        });
        return c.json({ ok: true, deleted: true, disabled: false, custom: true, role_id: roleRef, authority: "bot_store" });
      }
      deleteCustomRoleWithProjection({
        registryDir: deps.registryDir,
        tenantsRoot: deps.tenantsRoot,
        tenant,
        roleRef,
        customDir: info.customDir,
        fault: deps.botProjectionFault,
      });
      return c.json({ ok: true, deleted: true, disabled: false, custom: true, role_id: roleRef });
    }
    throw apiError(404, `找不到角色：${roleRef}`, "NOT_FOUND");
  });

  app.post("/api/roles/restore-defaults", async (c) => {
    const body = await readJsonBody(c);
    const tenant = tenantFromBody(c, body);
    const tenantDir = requireTenantDir(deps, tenant);
    assertBotStoreWriteAllowed(deps.tenantsRoot);
    if (isBotCutoverActiveForTenantDir(tenantDir)) {
      throw apiError(
        409,
        "cutover 後 bot store 是唯一權威：restore-defaults 不可覆寫 tenant bot override（需明確 bot store lifecycle 或反向遷移）。",
        "BOT_CUTOVER_REQUIRED",
      );
    }
    const clearCustom =
      body.clear_custom === true ||
      body.clearCustom === true ||
      body.remove_custom === true ||
      body.removeCustom === true ||
      body.purge_custom === true ||
      body.purgeCustom === true;
    const overridesRoot = path.join(tenantDir, "overrides", "roles");
    const { restored, customRemoved } = restoreTenantRoleDefaultsWithProjection({
      registryDir: deps.registryDir,
      tenantsRoot: deps.tenantsRoot,
      tenant,
      clearCustom,
      fault: deps.botProjectionFault,
    });
    const refs = [
      ...scanRoleRefs(path.join(deps.registryDir, "roles")),
      ...scanRoleRefs(path.join(overridesRoot)),
    ].filter((ref, index, all) => all.indexOf(ref) === index);
    const roles: RoleSummary[] = [];
    for (const ref of refs) {
      try {
        const result = loadEffectiveRoleProfile(deps.registryDir, ref, tenantDir);
        if (result.profile.internal_probe === true) continue;
        if ((result.profile as Record<string, unknown>).disabled === true) continue;
        roles.push(roleSummaryFromDisk(deps, ref, tenantDir));
      } catch {
        // skip broken roles
      }
    }
    return c.json({ ok: true, tenant, restored, custom_removed: customRemoved, roles });
  });

  app.get("/api/tenants/:tenant/roles/metrics", (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const tenantDir = requireTenantDir(deps, tenant);
    const metrics = new Map<string, RoleMetricsEntry>();
    const ensure = (roleId: string): RoleMetricsEntry => {
      let entry = metrics.get(roleId);
      if (!entry) {
        entry = zeroMetrics(roleId);
        metrics.set(roleId, entry);
      }
      return entry;
    };

    const baseRefs = scanRoleRefs(path.join(deps.registryDir, "roles"));
    for (const ref of baseRefs) {
      try {
        const eff = loadEffectiveRoleProfile(deps.registryDir, ref, tenantDir);
        if (eff.profile.internal_probe === true) continue;
        if ((eff.profile as Record<string, unknown>).disabled === true) continue;
        ensure(ref);
      } catch {
        // skip
      }
    }
    if (fs.existsSync(path.join(tenantDir, "overrides", "roles"))) {
      for (const ref of scanRoleRefs(path.join(tenantDir, "overrides", "roles"))) {
        if (!metrics.has(ref)) ensure(ref);
      }
    }

    const stageStats = new Map<
      string,
      { total: number; active: number; passed: number; intercepted: number; reasons: Map<string, number> }
    >();
    const statsFor = (roleId: string) => {
      let stat = stageStats.get(roleId);
      if (!stat) {
        stat = { total: 0, active: 0, passed: 0, intercepted: 0, reasons: new Map() };
        stageStats.set(roleId, stat);
      }
      return stat;
    };
    const addReason = (map: Map<string, number>, raw: unknown): void => {
      if (typeof raw !== "string") return;
      const reason = raw.trim().replace(/\s+/g, " ").slice(0, 160);
      if (!reason) return;
      map.set(reason, (map.get(reason) ?? 0) + 1);
    };

    // 1) 掃描 campaign_state.json
    const campaignsRoot = path.join(tenantDir, "campaigns");
    if (fs.existsSync(campaignsRoot)) {
      for (const brandEntry of fs.readdirSync(campaignsRoot, { withFileTypes: true })) {
        if (!brandEntry.isDirectory() || brandEntry.name.startsWith(".")) continue;
        const brandCampaignsDir = path.join(campaignsRoot, brandEntry.name);
        for (const campEntry of fs.readdirSync(brandCampaignsDir, { withFileTypes: true })) {
          if (!campEntry.isDirectory() || campEntry.name.startsWith(".")) continue;
          const campaignDir = path.join(brandCampaignsDir, campEntry.name);
          const stateFile = path.join(campaignDir, "campaign_state.json");
          if (!fs.existsSync(stateFile)) continue;
          let state: Record<string, unknown>;
          try {
            state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, unknown>;
          } catch {
            continue;
          }
          const stages = isPlainObject(state.stages)
            ? (state.stages as Record<string, Record<string, unknown>>)
            : {};
          let pipelineStages: Array<Record<string, unknown>> = [];
          const pipelineId =
            typeof state.pipeline_id === "string" ? state.pipeline_id : "full-launch";
          try {
            pipelineStages = loadEffectivePipeline(deps.registryDir, pipelineId, tenantDir)
              .stages as unknown as Array<Record<string, unknown>>;
          } catch {
            pipelineStages = [];
          }
          const stageByRoleDef = new Map<string, Record<string, unknown>>();
          for (const def of pipelineStages) {
            if (typeof def.id === "string") stageByRoleDef.set(def.id, def);
          }
          for (const [stageId, st] of Object.entries(stages)) {
            if (!isPlainObject(st)) continue;
            const def = stageByRoleDef.get(stageId);
            const roleId =
              pickString(st.role, st.role_id, def?.role) ?? stageId;
            const status = String(st.status ?? "pending");
            const stat = statsFor(roleId);
            const entry = ensure(roleId);
            stat.total += 1;
            entry.total_count += 1;
            if (["running", "waiting_gate", "revised", "interrupted"].includes(status)) {
              stat.active += 1;
              entry.active_count += 1;
            }
            if (status === "approved") {
              stat.passed += 1;
            } else if (["revised", "halted", "interrupted"].includes(status)) {
              stat.intercepted += 1;
            }
            if (typeof st.rejection_reason === "string") addReason(stat.reasons, st.rejection_reason);
            if (Array.isArray(st.revision_notes)) {
              for (const note of st.revision_notes) {
                if (isPlainObject(note)) addReason(stat.reasons, note.note ?? note.reason);
                else if (typeof note === "string") addReason(stat.reasons, note);
              }
            }
            if (Array.isArray(st.gate_history)) {
              for (const item of st.gate_history) {
                if (isPlainObject(item) && typeof item.action === "string") {
                  if (/reject|revise|block|gate/i.test(item.action)) {
                    addReason(stat.reasons, item.note ?? item.action);
                  }
                }
              }
            }
          }

          // 審查裁決檔
          const reviewsDir = path.join(campaignDir, "artifacts", "reviews");
          const stateStageIds = Object.keys(stages).sort((a, b) => b.length - a.length);
          if (fs.existsSync(reviewsDir)) {
            for (const file of fs.readdirSync(reviewsDir).sort()) {
              if (!file.endsWith(".json")) continue;
              let review: Record<string, unknown>;
              try {
                review = JSON.parse(fs.readFileSync(path.join(reviewsDir, file), "utf8")) as Record<
                  string,
                  unknown
                >;
              } catch {
                continue;
              }
              const matchedStageId =
                stateStageIds.find((id) => file.startsWith(`${id}_`)) ??
                stateStageIds.find((id) => file.startsWith(id)) ??
                (typeof review.stage_id === "string" ? review.stage_id : undefined);
              const def = matchedStageId ? stageByRoleDef.get(matchedStageId) : undefined;
              const checkerRole =
                pickString(
                  review.checker_role,
                  review.role_id,
                  def?.checker_role,
                  matchedStageId ? stages[matchedStageId]?.checker_role : undefined,
                ) ??
                (matchedStageId ? stages[matchedStageId]?.role : undefined) ??
                "reviewer";
              const reviewerId = String(checkerRole);
              const rEntry = ensure(reviewerId);
              const rStat = statsFor(reviewerId);
              const verdict = String(review.verdict ?? "").toUpperCase();
              if (verdict === "PASS" || verdict === "REVISE" || verdict === "FAIL") {
                rStat.total += 1;
                rEntry.total_count += 1;
                if (verdict === "PASS") rStat.passed += 1;
                else rStat.intercepted += 1;
                if (Array.isArray(review.issues)) {
                  for (const issue of review.issues) {
                    if (isPlainObject(issue)) {
                      const category = pickString(issue.category);
                      const message = pickString(issue.message);
                      addReason(
                        rStat.reasons,
                        category && message ? `${category}：${message}` : message ?? category,
                      );
                    }
                  }
                }
                if (typeof review.summary === "string" && verdict !== "PASS") {
                  addReason(rStat.reasons, review.summary);
                }
              }
            }
          }
        }
      }
    }

    // 2) usage_ledger（catalog.db）
    const dbFile = path.join(tenantDir, "assets", "catalog.db");
    if (fs.existsSync(dbFile)) {
      let db: CatalogDb | null = null;
      try {
        db = CatalogDb.open(tenantDir);
        const summary = db.summarizeUsage();
        for (const [roleId, usage] of Object.entries(summary.byRole ?? {})) {
          const entry = ensure(roleId);
          entry.total_cost_usd = Math.round(Number(usage.estimated_usd ?? 0) * 1e6) / 1e6;
          const calls = Math.max(1, Number(usage.entries ?? 0));
          entry.avg_cost_usd = Math.round((entry.total_cost_usd / calls) * 1e6) / 1e6;
        }
      } catch {
        // 無資料庫或尚未建立表時回安全零值
      } finally {
        db?.close();
      }
    }

    // 3) 合併統計
    for (const [roleId, stat] of stageStats) {
      const entry = ensure(roleId);
      entry.pass_rate = numericRate(stat.passed, stat.total);
      entry.intercept_rate = numericRate(stat.intercepted, stat.total);
      entry.top_rejection_reasons = [...stat.reasons.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 3)
        .map(([reason, count]) => ({ reason, count }));
    }

    const entries = [...metrics.values()].sort((a, b) => a.role_id.localeCompare(b.role_id));
    const totals = entries.reduce(
      (acc, item) => ({
        active_count: acc.active_count + item.active_count,
        total_count: acc.total_count + item.total_count,
        total_cost_usd: acc.total_cost_usd + item.total_cost_usd,
      }),
      { active_count: 0, total_count: 0, total_cost_usd: 0 },
    );
    const roleMap = Object.fromEntries(entries.map((entry) => [entry.role_id, entry]));
    const response: RoleMetricsResponse & {
      metrics: Record<string, RoleMetricsEntry>;
      role_metrics: Record<string, RoleMetricsEntry>;
    } = {
      ok: true,
      tenant,
      roles: roleMap,
      metrics: roleMap,
      role_metrics: roleMap,
      entries,
      totals,
    };
    return c.json(response);
  });
}
