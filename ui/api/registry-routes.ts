import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Hono } from "hono";
import { parse as parseYaml } from "yaml";
import type { ApiDeps } from "./deps";
import {
  apiError,
  optionalTenantQuery,
  requireParam,
  requireRoleRef,
} from "./utils";
import {
  loadEffectivePipeline,
  loadEffectiveRoleOverlay,
  loadEffectiveRoleProfile,
  resolveEffectiveRoleProfilePath,
  tenantCustomRoleDir,
} from "../../core/engine/override-resolver";
import { ConflictError, sha256Text } from "../../core/runtime/yaml-guard";
import { loadTaskDefinition } from "../../core/engine/shared";
import { CatalogDb } from "../../core/db/catalog-db";
import { normalizeModelBinding } from "../../shared/model-binding";
import {
  isBotCutoverActive,
  isBotCutoverActiveForTenantDir,
} from "../../core/runtime/bot-cutover-state";
import { loadBotEntry } from "../../core/runtime/bot-registry";
import type {
  BrandDetail,
  BrandSummary,
  CampaignSummary,
  LoopFlowItem,
  ProductCatalogItem,
  RoleDetail,
  RoleSummary,
  SkillDetail,
  SkillSummary,
  StageStatus,
  TaskFlowItem,
  TenantSummary,
  UsageSummaryDto,
  WorkflowSummary,
  WorkflowsResponse,
} from "../../shared/types";

interface SkillFile {
  name: string;
  source: "home" | "registry";
  dir: string;
  file: string;
  content: string;
}

function resolveTenantDir(deps: ApiDeps, tenant: string | undefined): string | undefined {
  if (!tenant) return undefined;
  const dir = deps.workspace.tenantDir(tenant);
  if (!fs.existsSync(path.join(dir, "tenant.yaml"))) {
    throw apiError(404, `找不到租戶：${tenant}`, "NOT_FOUND");
  }
  return dir;
}

function scanRoleRefs(rolesDir: string, prefix = ""): string[] {
  if (!fs.existsSync(rolesDir)) return [];
  const refs: string[] = [];
  for (const entry of fs.readdirSync(rolesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(rolesDir, entry.name);
    if (fs.existsSync(path.join(abs, "profile.yaml"))) refs.push(rel);
    refs.push(...scanRoleRefs(abs, rel));
  }
  return refs.sort();
}

function scanTenantCustomRoleRefs(tenantDir: string | undefined, registryDir: string): string[] {
  if (!tenantDir) return [];
  const customRoot = path.join(tenantDir, "overrides", "roles");
  const refs: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      const hasCustomProfile = fs.existsSync(path.join(abs, "profile.yaml"));
      const hasBaseProfile = fs.existsSync(path.join(registryDir, "roles", rel, "profile.yaml"));
      if (hasCustomProfile && !hasBaseProfile) refs.push(rel);
      walk(abs, rel);
    }
  };
  walk(customRoot, "");
  return refs.sort();
}

function roleDiskSha256(registryDir: string, ref: string, tenantDir?: string): string | undefined {
  const file = resolveEffectiveRoleProfilePath(registryDir, ref, tenantDir);
  if (!file) return undefined;
  try {
    return sha256Text(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}


function projectRoleBotModel(
  deps: ApiDeps,
  roleRef: string,
  tenantDir: string | undefined,
  target: RoleSummary | RoleDetail,
): void {
  const cutover = tenantDir
    ? isBotCutoverActiveForTenantDir(tenantDir)
    : isBotCutoverActive(deps.tenantsRoot);
  if (!cutover) return;
  const entry = loadBotEntry({
    registryDir: deps.registryDir,
    ...(tenantDir ? { tenantDir } : { baseOnly: true, cutoverActive: true, ignorePending: true }),
    botId: `role:${roleRef}`,
  });
  const binding = entry && entry.available ? normalizeModelBinding(entry.bot.config.model_binding) : null;
  if (binding) target.model_binding = binding;
  else delete target.model_binding;
  if (entry && entry.available) target.disabled = entry.bot.config.status === "disabled";
  target.model_binding_source = "bot_store";
}

function loadProductCatalog(
  brandDir: string,
  brand: Record<string, unknown>,
): ProductCatalogItem[] {
  const productsDir = path.join(brandDir, "products");
  const byId = new Map<string, ProductCatalogItem>();
  if (fs.existsSync(productsDir)) {
    for (const file of fs.readdirSync(productsDir)) {
      if (!file.endsWith(".json") || file === "catalog.json") continue;
      try {
        const data = JSON.parse(
          fs.readFileSync(path.join(productsDir, file), "utf8"),
        ) as ProductCatalogItem;
        if (data && typeof data.product_id === "string") byId.set(data.product_id, data);
      } catch {
        // skip invalid product file
      }
    }
    const catalogFile = path.join(productsDir, "catalog.json");
    if (fs.existsSync(catalogFile)) {
      try {
        const raw = JSON.parse(fs.readFileSync(catalogFile, "utf8")) as unknown;
        const items = Array.isArray(raw)
          ? raw
          : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).products)
            ? ((raw as Record<string, unknown>).products as unknown[])
            : [];
        for (const item of items) {
          if (item && typeof item === "object") {
            const product = item as ProductCatalogItem;
            if (typeof product.product_id === "string" && !byId.has(product.product_id)) {
              byId.set(product.product_id, product);
            }
          }
        }
      } catch {
        // ignore broken catalog.json
      }
    }
  }
  if (Array.isArray(brand.products)) {
    for (const item of brand.products) {
      if (item && typeof item === "object") {
        const product = item as ProductCatalogItem;
        if (typeof product.product_id === "string" && !byId.has(product.product_id)) {
          byId.set(product.product_id, product);
        }
      }
    }
  }
  return [...byId.values()];
}

function parseSkillFrontmatter(content: string): Record<string, unknown> {
  if (!content.startsWith("---")) return {};
  const end = content.indexOf("\n---", 3);
  if (end < 0) return {};
  try {
    const raw = content.slice(3, end).trim();
    const parsed = parseYaml(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function extractSkillDescription(content: string, meta: Record<string, unknown>): string {
  if (typeof meta.description === "string" && meta.description.trim()) {
    return meta.description.trim().replace(/\s+/g, " ").slice(0, 240);
  }
  const body = content.replace(/^---[\s\S]*?---\s*/, "");
  const line = body
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("#") && !l.startsWith("```"));
  return (line ?? "").slice(0, 240);
}

function extractInteractionConflicts(content: string): string[] {
  const patterns = [
    /ask\s+(the\s+)?user/i,
    /clarifying\s+question/i,
    /wait\s+for\s+(the\s+)?user/i,
    /user\s+input/i,
    /interactive/i,
    /向用戶(提問|確認|詢問)/,
    /詢問(使用者|用戶)/,
    /等待.{0,8}(確認|回覆|輸入)/,
    /反問/,
  ];
  const hits: string[] = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (patterns.some((pattern) => pattern.test(trimmed))) {
      const summary = trimmed.replace(/\s+/g, " ").slice(0, 200);
      if (!hits.includes(summary)) hits.push(summary);
      if (hits.length >= 8) break;
    }
  }
  return hits;
}

function scanSkillDir(dir: string, source: "home" | "registry"): SkillFile[] {
  if (!fs.existsSync(dir)) return [];
  const out: SkillFile[] = [];
  const walk = (current: string, depth: number): void => {
    if (depth > 3) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const child = path.join(current, entry.name);
      const skillFile = path.join(child, "SKILL.md");
      if (fs.existsSync(skillFile)) {
        out.push({
          name: entry.name,
          source,
          dir: child,
          file: skillFile,
          content: fs.readFileSync(skillFile, "utf8"),
        });
      } else {
        walk(child, depth + 1);
      }
    }
  };
  walk(dir, 0);
  return out;
}

function listSkillFiles(deps: ApiDeps, tenantDir?: string): SkillFile[] {
  const homeSkillsDir =
    deps.homeSkillsDir ?? path.join(os.homedir(), ".agents", "skills");
  // API 掃描面固定涵蓋 homeSkillsDir 與 registry/skills（tenant 覆寫用於角色合併）。
  const files = [
    ...scanSkillDir(homeSkillsDir, "home"),
    ...scanSkillDir(path.join(deps.registryDir, "skills"), "registry"),
  ];
  const byKey = new Map<string, SkillFile>();
  for (const file of files) {
    const key = `${file.source}:${file.name}`;
    if (!byKey.has(key)) byKey.set(key, file);
  }
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function mountedRolesForSkill(
  deps: ApiDeps,
  tenantDir: string | undefined,
  skillName: string,
): string[] {
  const refs = scanRoleRefs(path.join(deps.registryDir, "roles"));
  const mounted: string[] = [];
  for (const ref of refs) {
    try {
      const result = loadEffectiveRoleProfile(deps.registryDir, ref, tenantDir);
      if ((result.profile.skills ?? []).includes(skillName)) mounted.push(ref);
    } catch {
      // skip broken role
    }
  }
  return mounted;
}

function buildSkillSummary(
  deps: ApiDeps,
  file: SkillFile,
  tenantDir: string | undefined,
): SkillSummary {
  const meta = parseSkillFrontmatter(file.content);
  return {
    name: file.name,
    source: file.source,
    path: file.file,
    description: extractSkillDescription(file.content, meta),
    interaction_conflicts: extractInteractionConflicts(file.content),
    interaction_warnings: extractInteractionConflicts(file.content),
    mounted_roles: mountedRolesForSkill(deps, tenantDir, file.name),
  };
}

function collectReferenceFiles(skillDir: string): string[] {
  const refsDir = path.join(skillDir, "references");
  if (!fs.existsSync(refsDir)) return [];
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) out.push(path.relative(skillDir, abs).split(path.sep).join("/"));
    }
  };
  walk(refsDir);
  return out.sort();
}


function summarizeCampaignState(
  state: Record<string, unknown>,
  tenantId: string,
  brandId: string,
): CampaignSummary | null {
  const campaignId = state.campaign_id;
  if (typeof campaignId !== "string") return null;
  const stages = (state.stages ?? {}) as Record<string, { status?: string }>;
  const entries = Object.entries(stages);
  const statuses = entries.map(([, st]) => String(st?.status ?? "pending"));
  let status = "in_progress";
  if (statuses.includes("halted")) status = "halted";
  else if (statuses.includes("waiting_gate")) status = "waiting_gate";
  else if (statuses.includes("interrupted")) status = "interrupted";
  else if (statuses.includes("revised")) status = "revised";
  else if (statuses.includes("stale")) status = "stale";
  else if (entries.length > 0 && statuses.every((s) => s === "approved" || s === "skipped")) {
    status = "completed";
  }
  const current = entries.find(([, st]) => st?.status !== "approved" && st?.status !== "skipped");
  const waiting = entries
    .filter(([, st]) => st?.status === "waiting_gate")
    .map(([id]) => id);
  return {
    campaign_id: campaignId,
    tenant_id: tenantId,
    brand_id: brandId,
    mode: state.mode === "lite" ? "lite" : "pro",
    pipeline_id: typeof state.pipeline_id === "string" ? state.pipeline_id : "full-launch",
    status,
    current_stage: current ? current[0] : null,
    created_at: typeof state.created_at === "string" ? state.created_at : undefined,
    updated_at: typeof state.updated_at === "string" ? state.updated_at : undefined,
    url: typeof state.url === "string" ? state.url : null,
    product_id: typeof state.product_id === "string" ? state.product_id : null,
    ...(typeof state.name === "string" ? { name: state.name } : {}),
    ...(typeof state.note === "string" ? { note: state.note } : {}),
    waiting_stages: waiting,
    stages: Object.fromEntries(
      entries.map(([id, st]) => [
        id,
        { status: String(st?.status ?? "pending") as StageStatus },
      ]),
    ),
  };
}

function scanTenantCampaigns(deps: ApiDeps, tenantId: string, brandFilter?: string): CampaignSummary[] {
  const out: CampaignSummary[] = [];
  const campaignsRoot = path.join(deps.tenantsRoot, tenantId, "campaigns");
  if (!fs.existsSync(campaignsRoot)) return out;
  const brandIds = fs.existsSync(campaignsRoot)
    ? fs
        .readdirSync(campaignsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => entry.name)
    : [];
  for (const brandId of brandIds) {
    if (brandFilter && brandFilter !== brandId) continue;
    const brandCampaignsDir = path.join(campaignsRoot, brandId);
    for (const entry of fs.readdirSync(brandCampaignsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const stateFile = path.join(brandCampaignsDir, entry.name, "campaign_state.json");
      if (!fs.existsSync(stateFile)) continue;
      try {
        const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, unknown>;
        const summary = summarizeCampaignState(state, tenantId, brandId);
        if (summary) out.push(summary);
      } catch {
        // skip corrupted campaign state
      }
    }
  }
  out.sort((a, b) => String(b.updated_at ?? b.created_at ?? "").localeCompare(String(a.updated_at ?? a.created_at ?? "")));
  return out;
}

function loadTenantUsage(deps: ApiDeps, tenantId: string): UsageSummaryDto | null {
  const dbFile = path.join(deps.tenantsRoot, tenantId, "assets", "catalog.db");
  if (!fs.existsSync(dbFile)) return null;
  let db: CatalogDb | null = null;
  try {
    db = CatalogDb.open(deps.workspace.tenantDir(tenantId));
    const summary = db.summarizeUsage();
    const byRole: NonNullable<UsageSummaryDto["by_role"]> = {};
    for (const [role, data] of Object.entries(summary.byRole ?? {})) {
      byRole[role] = data as NonNullable<UsageSummaryDto["by_role"]>[string];
    }
    return {
      input_tokens: summary.input_tokens,
      cached_tokens: summary.cached_tokens,
      output_tokens: summary.output_tokens,
      media_units: summary.media_units,
      estimated_usd: summary.estimated_usd,
      entries_count: sumEntriesCount(summary.byRole) || undefined,
      by_role: byRole,
    };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function sumEntriesCount(byRole: Record<string, unknown> | undefined): number {
  if (!byRole) return 0;
  let count = 0;
  for (const data of Object.values(byRole)) {
    if (data && typeof data === "object" && typeof (data as { calls?: unknown }).calls === "number") {
      count += (data as { calls: number }).calls;
    }
  }
  return count;
}

function scanRoleReferences(
  deps: ApiDeps,
  roleRef: string,
  tenantDir: string | undefined,
): string[] {
  const refs = new Set<string>();
  const pipelineIds = new Set<string>();
  const baseDir = path.join(deps.registryDir, "pipelines");
  if (fs.existsSync(baseDir)) {
    for (const file of fs.readdirSync(baseDir)) {
      if (file.endsWith(".yaml") || file.endsWith(".yml")) {
        pipelineIds.add(file.replace(/\.(yaml|yml)$/, ""));
      }
    }
  }
  if (tenantDir) {
    const overrideDir = path.join(tenantDir, "overrides", "pipelines");
    if (fs.existsSync(overrideDir)) {
      for (const file of fs.readdirSync(overrideDir)) {
        if (file.endsWith(".yaml") || file.endsWith(".yml")) {
          pipelineIds.add(file.replace(/\.(yaml|yml)$/, ""));
        }
      }
    }
  }
  for (const id of pipelineIds) {
    try {
      const pipeline = loadEffectivePipeline(deps.registryDir, id, tenantDir);
      for (const stage of pipeline.stages) {
        if (stage.role === roleRef) refs.add(`workflow:${pipeline.id ?? id}#${stage.id}`);
        if (stage.checker_role === roleRef) refs.add(`workflow:${pipeline.id ?? id}#${stage.id}:checker`);
      }
    } catch {
      // skip broken pipeline
    }
  }
  const tasksDir = path.join(deps.registryDir, "tasks");
  if (fs.existsSync(tasksDir)) {
    for (const file of fs.readdirSync(tasksDir)) {
      if (!file.endsWith(".yaml") && !file.endsWith(".yml")) continue;
      try {
        const task = loadTaskDefinition(deps.registryDir, file.replace(/\.(yaml|yml)$/, ""));
        if (task.role === roleRef) refs.add(`task:${task.id}`);
        if (task.checker_role === roleRef) refs.add(`task:${task.id}:checker`);
      } catch {
        // skip broken task
      }
    }
  }
  return [...refs].sort();
}

export function registerRegistryRoutes(app: Hono, deps: ApiDeps): void {
  app.get("/api/tenants", (c) => {
    const tenants: TenantSummary[] = [];
    for (const tenantId of deps.workspace.listTenantIds()) {
      let tenant: Record<string, unknown>;
      try {
        tenant = deps.workspace.loadTenant(tenantId) as unknown as Record<string, unknown>;
      } catch {
        continue;
      }
      const brands: BrandSummary[] = [];
      const campaigns = scanTenantCampaigns(deps, tenantId);
      for (const brandId of deps.workspace.listBrands(tenantId)) {
        try {
          const brand = deps.workspace.loadBrand(tenantId, brandId) as unknown as Record<
            string,
            unknown
          >;
          const products = loadProductCatalog(
            deps.workspace.brandDir(tenantId, brandId),
            brand,
          );
          brands.push({
            tenant_id: tenantId,
            brand_id: String(brand.brand_id ?? brandId),
            name: String(brand.name ?? brandId),
            display_name: typeof brand.display_name === "string" ? brand.display_name : undefined,
            domain: typeof brand.domain === "string" ? brand.domain : undefined,
            compliance_level:
              typeof brand.compliance_level === "string" ? brand.compliance_level : undefined,
            risk_appetite:
              brand.risk_appetite === "safe" || brand.risk_appetite === "bold" || brand.risk_appetite === "wild"
                ? brand.risk_appetite
                : undefined,
            product_count: products.length,
            campaigns: campaigns.filter((campaign) => campaign.brand_id === brandId),
          });
        } catch {
          brands.push({
            tenant_id: tenantId,
            brand_id: brandId,
            name: brandId,
            campaigns: campaigns.filter((campaign) => campaign.brand_id === brandId),
          });
        }
      }
      tenants.push({
        tenant_id: String(tenant.tenant_id ?? tenantId),
        name: typeof tenant.name === "string" ? tenant.name : undefined,
        credential_namespace:
          typeof tenant.credential_namespace === "string"
            ? tenant.credential_namespace
            : undefined,
        loops_enabled: typeof tenant.loops_enabled === "boolean" ? tenant.loops_enabled : undefined,
        compliance_level:
          typeof tenant.compliance_level === "string" ? tenant.compliance_level : undefined,
        default_budget:
          tenant.default_budget && typeof tenant.default_budget === "object"
            ? (tenant.default_budget as Record<string, unknown>)
            : undefined,
        brands,
        campaigns,
        usage: loadTenantUsage(deps, tenantId),
      });
    }
    return c.json({ ok: true, tenants });
  });

  app.get("/api/brands/:tenant/:brand", (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brandId = requireParam(c, "brand", "brand");
    if (!fs.existsSync(path.join(deps.workspace.tenantDir(tenant), "tenant.yaml"))) {
      throw apiError(404, `找不到租戶：${tenant}`, "NOT_FOUND");
    }
    const brandDir = deps.workspace.brandDir(tenant, brandId);
    if (!fs.existsSync(path.join(brandDir, "brand.yaml"))) {
      throw apiError(404, `找不到品牌：${tenant}/${brandId}`, "NOT_FOUND");
    }
    const brand = deps.workspace.loadBrand(tenant, brandId) as unknown as Record<string, unknown>;
    const products = loadProductCatalog(brandDir, brand);
    const detail: BrandDetail = {
      tenant_id: tenant,
      brand_id: String(brand.brand_id ?? brandId),
      name: String(brand.name ?? brandId),
      display_name: typeof brand.display_name === "string" ? brand.display_name : undefined,
      domain: typeof brand.domain === "string" ? brand.domain : undefined,
      compliance_level:
        typeof brand.compliance_level === "string" ? brand.compliance_level : undefined,
      risk_appetite:
        brand.risk_appetite === "safe" || brand.risk_appetite === "bold" || brand.risk_appetite === "wild"
          ? brand.risk_appetite
          : undefined,
      base_url: typeof brand.base_url === "string" ? brand.base_url : undefined,
      planned_urls: Array.isArray(brand.planned_urls)
        ? brand.planned_urls.filter((v): v is string => typeof v === "string")
        : undefined,
      public_contacts: Array.isArray(brand.public_contacts)
        ? brand.public_contacts.filter((v): v is string => typeof v === "string")
        : undefined,
      primary_cta: typeof brand.primary_cta === "string" ? brand.primary_cta : undefined,
      secondary_cta: typeof brand.secondary_cta === "string" ? brand.secondary_cta : undefined,
      entity_rules:
        brand.entity_rules && typeof brand.entity_rules === "object"
          ? (brand.entity_rules as Record<string, unknown>)
          : undefined,
      products_catalog: products,
      products,
      product_count: products.length,
      owner_scale_goal:
        typeof brand.owner_scale_goal === "string" ? brand.owner_scale_goal : undefined,
      mode: typeof brand.mode === "string" ? brand.mode : undefined,
      design_tokens: (() => {
        try {
          return deps.workspace.loadDesignTokens(tenant, brandId);
        } catch {
          return undefined;
        }
      })(),
      sha256: sha256Text(fs.readFileSync(path.join(brandDir, "brand.yaml"), "utf8")),
      gate_rules: (() => {
        try {
          return deps.workspace.loadGateRules(tenant, brandId) as unknown as Record<string, unknown>;
        } catch {
          return undefined;
        }
      })(),
    };
    return c.json({ ok: true, tenant_id: tenant, brand_id: detail.brand_id, brand: detail });
  });

  app.get("/api/roles", (c) => {
    const tenant = optionalTenantQuery(c);
    const tenantDir = resolveTenantDir(deps, tenant);
    const includeInternal =
      c.req.query("include_internal") === "1" ||
      c.req.query("include_internal") === "true" ||
      c.req.query("includeInternal") === "1" ||
      c.req.query("includeInternal") === "true";
    const includeDisabled =
      c.req.query("include_disabled") === "1" ||
      c.req.query("include_disabled") === "true" ||
      c.req.query("includeDisabled") === "1" ||
      c.req.query("includeDisabled") === "true";
    const refs = [
      ...scanRoleRefs(path.join(deps.registryDir, "roles")),
      ...scanTenantCustomRoleRefs(tenantDir, deps.registryDir),
    ]
      .filter((ref, index, all) => all.indexOf(ref) === index)
      .filter((ref) => {
        try {
          const result = loadEffectiveRoleProfile(deps.registryDir, ref, tenantDir);
          if (!includeInternal && result.profile.internal_probe === true) return false;
          if (!includeDisabled && (result.profile as Record<string, unknown>).disabled === true) {
            return false;
          }
          return true;
        } catch {
          return true;
        }
      });
    const roles: RoleSummary[] = refs.map((ref) => {
      const result = loadEffectiveRoleProfile(deps.registryDir, ref, tenantDir);
      const profile = result.profile;
      const sha256 = roleDiskSha256(deps.registryDir, ref, tenantDir);
      const summary: RoleSummary = {
        ref,
        role_ref: ref,
        id: String(profile.id ?? ref),
        name: typeof profile.name === "string" ? profile.name : undefined,
        display_name: typeof profile.display_name === "string" ? profile.display_name : undefined,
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
        ...(sha256 ? { sha256 } : {}),
      };
      projectRoleBotModel(deps, ref, tenantDir, summary);
      return summary;
    });
    return c.json({ ok: true, tenant: tenant ?? null, roles });
  });

  app.get("/api/roles/detail", (c) => {
    const ref = requireRoleRef(c);
    const tenant = optionalTenantQuery(c);
    const tenantDir = resolveTenantDir(deps, tenant);
    const profilePath = resolveEffectiveRoleProfilePath(deps.registryDir, ref, tenantDir);
    if (!profilePath) {
      throw apiError(404, `找不到角色：${ref}`, "NOT_FOUND");
    }
    const profileResult = loadEffectiveRoleProfile(deps.registryDir, ref, tenantDir);
    const overlayResult = loadEffectiveRoleOverlay(deps.registryDir, ref, tenantDir);
    const profile = profileResult.profile;
    const detail: RoleDetail = {
      ref,
      role_ref: ref,
      id: String(profile.id ?? ref),
      name: typeof profile.name === "string" ? profile.name : undefined,
      display_name: typeof profile.display_name === "string" ? profile.display_name : undefined,
      stage: typeof profile.stage === "string" ? profile.stage : undefined,
      description: typeof profile.description === "string" ? profile.description : undefined,
      skills: profile.skills ?? [],
      has_override: profileResult.hasOverride,
      default_model_alias:
        typeof profile.default_model_alias === "string" ? profile.default_model_alias : undefined,
      model_binding: normalizeModelBinding((profile as Record<string, unknown>).model_binding),
      default_max_turns:
        typeof profile.default_max_turns === "number" ? profile.default_max_turns : undefined,
      ref_vlm_optional: profile.ref_vlm_optional === true,
      internal_probe: profile.internal_probe === true,
      role_meta: profile.role_meta,
      disabled: (profile as Record<string, unknown>).disabled === true,
      sha256: sha256Text(fs.readFileSync(profilePath, "utf8")),
      profile: profile as unknown as Record<string, unknown>,
      base_profile: profileResult.baseProfile as unknown as Record<string, unknown>,
      overlay: overlayResult.overlay,
      base_overlay: overlayResult.baseOverlay,
      override_path: profileResult.overridePath,
      append_override_path: overlayResult.overridePath,
      overridden_fields: profileResult.overriddenFields,
      forbidden_tools_locked: profileResult.forbiddenToolsLocked,
      referenced_by: scanRoleReferences(deps, ref, tenantDir),
    };
    projectRoleBotModel(deps, ref, tenantDir, detail);
    return c.json({ ok: true, role: detail });
  });

  app.get("/api/skills", (c) => {
    const tenant = optionalTenantQuery(c);
    const tenantDir = resolveTenantDir(deps, tenant);
    const files = listSkillFiles(deps, tenantDir);
    const skills = files.map((file) => buildSkillSummary(deps, file, tenantDir));
    return c.json({ ok: true, tenant: tenant ?? null, skills });
  });

  app.get("/api/skills/:name", (c) => {
    const name = requireParam(c, "name", "skill");
    const tenant = optionalTenantQuery(c);
    const tenantDir = resolveTenantDir(deps, tenant);
    const files = listSkillFiles(deps, tenantDir);
    const file = files.find((item) => item.name === name);
    if (!file) throw apiError(404, `找不到 skill：${name}`, "NOT_FOUND");
    const meta = parseSkillFrontmatter(file.content);
    const base = buildSkillSummary(deps, file, tenantDir);
    const detail: SkillDetail = {
      ...base,
      content: file.content,
      references: collectReferenceFiles(file.dir),
      metadata: meta,
    };
    return c.json({ ok: true, skill: detail });
  });

  app.get("/api/workflows", (c) => {
    const tenant = optionalTenantQuery(c);
    const tenantDir = resolveTenantDir(deps, tenant);
    const pipelineIds = new Set<string>();
    const baseDir = path.join(deps.registryDir, "pipelines");
    if (fs.existsSync(baseDir)) {
      for (const file of fs.readdirSync(baseDir)) {
        if (file.endsWith(".yaml") || file.endsWith(".yml")) {
          pipelineIds.add(file.replace(/\.(yaml|yml)$/, ""));
        }
      }
    }
    if (tenantDir) {
      const overrideDir = path.join(tenantDir, "overrides", "pipelines");
      if (fs.existsSync(overrideDir)) {
        for (const file of fs.readdirSync(overrideDir)) {
          if (file.endsWith(".yaml") || file.endsWith(".yml")) {
            pipelineIds.add(file.replace(/\.(yaml|yml)$/, ""));
          }
        }
      }
    }
    const workflows: WorkflowSummary[] = [];
    for (const id of [...pipelineIds].sort()) {
      const pipeline = loadEffectivePipeline(deps.registryDir, id, tenantDir);
      const defaultAlias = pipeline.default_model_alias ?? "reasoning-high";
      workflows.push({
        id: pipeline.id ?? id,
        pipeline_id: pipeline.id ?? id,
        name: pipeline.name,
        mode: pipeline.mode,
        description: pipeline.description,
        default_model_alias: defaultAlias,
        max_auto_revisions: pipeline.max_auto_revisions,
        stage_count: pipeline.stages.length,
        stages: pipeline.stages.map((stage) => ({
          id: stage.id,
          name: stage.name,
          role: stage.role,
          executor: stage.executor,
          skills: stage.skills ?? [],
          requires_contracts: stage.requires_contracts ?? [],
          provides: stage.provides,
          human_gate: stage.human_gate,
          checker_role: stage.checker_role ?? null,
          checker_skills: stage.checker_skills ?? [],
          deterministic_gate: stage.deterministic_gate ?? false,
          schema: stage.schema,
          artifact: stage.artifact,
          model_alias: stage.model_alias ?? defaultAlias,
          max_auto_revisions: stage.max_auto_revisions,
          max_turns: stage.max_turns,
          checker_max_turns: stage.checker_max_turns,
          instructions: stage.instructions,
          gate_group: stage.gate_group,
        })),
      });
    }
    const tasks: TaskFlowItem[] = [];
    const tasksDir = path.join(deps.registryDir, "tasks");
    if (fs.existsSync(tasksDir)) {
      for (const file of fs.readdirSync(tasksDir).sort()) {
        if (!file.endsWith(".yaml") && !file.endsWith(".yml")) continue;
        const taskName = file.replace(/\.(yaml|yml)$/, "");
        try {
          const task = loadTaskDefinition(deps.registryDir, taskName);
          tasks.push({
            id: task.id ?? taskName,
            kind: "task",
            name: task.name,
            role: task.role,
            skills: task.skills ?? [],
            schema: task.schema,
            artifact: task.artifact,
            pointer_fields: task.pointer_fields,
            deterministic_gate: task.deterministic_gate ?? false,
            checker_role: task.checker_role ?? null,
            checker_skills: task.checker_skills ?? [],
            max_auto_revisions: task.max_auto_revisions,
            model_alias: task.model_alias ?? "reasoning-high",
            description: task.description,
            instructions: task.instructions,
          });
        } catch {
          // skip broken task definition
        }
      }
    }
    const loops: LoopFlowItem[] = [];
    const loopsDir = path.join(deps.registryDir, "loops");
    if (fs.existsSync(loopsDir)) {
      for (const file of fs.readdirSync(loopsDir).sort()) {
        if (!file.endsWith(".yaml") && !file.endsWith(".yml")) continue;
        try {
          const parsed = parseYaml(fs.readFileSync(path.join(loopsDir, file), "utf8")) as Record<
            string,
            unknown
          > | null;
          if (!parsed || typeof parsed !== "object") continue;
          const loopId = typeof parsed.id === "string" ? parsed.id : file.replace(/\.(yaml|yml)$/, "");
          loops.push({
            ...(parsed as LoopFlowItem),
            id: loopId,
            kind: "loop",
          });
        } catch {
          // skip broken loop definition
        }
      }
    }
    const response: WorkflowsResponse = {
      ok: true,
      tenant: tenant ?? null,
      workflows,
      tasks,
      loops,
    };
    return c.json(response);
  });
}
