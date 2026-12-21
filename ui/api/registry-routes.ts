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
} from "../../core/engine/override-resolver";
import type {
  BrandDetail,
  BrandSummary,
  ProductCatalogItem,
  RoleDetail,
  RoleSummary,
  SkillDetail,
  SkillSummary,
  TenantSummary,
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
            product_count: products.length,
          });
        } catch {
          brands.push({ tenant_id: tenantId, brand_id: brandId, name: brandId });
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
    };
    return c.json({ ok: true, tenant_id: tenant, brand_id: detail.brand_id, brand: detail });
  });

  app.get("/api/roles", (c) => {
    const tenant = optionalTenantQuery(c);
    const tenantDir = resolveTenantDir(deps, tenant);
    const refs = scanRoleRefs(path.join(deps.registryDir, "roles"));
    const roles: RoleSummary[] = refs.map((ref) => {
      const result = loadEffectiveRoleProfile(deps.registryDir, ref, tenantDir);
      const profile = result.profile;
      return {
        ref,
        role_ref: ref,
        id: String(profile.id ?? ref),
        name: typeof profile.name === "string" ? profile.name : undefined,
        stage: typeof profile.stage === "string" ? profile.stage : undefined,
        description: typeof profile.description === "string" ? profile.description : undefined,
        skills: profile.skills ?? [],
        has_override: result.hasOverride,
      };
    });
    return c.json({ ok: true, tenant: tenant ?? null, roles });
  });

  app.get("/api/roles/detail", (c) => {
    const ref = requireRoleRef(c);
    const tenant = optionalTenantQuery(c);
    const tenantDir = resolveTenantDir(deps, tenant);
    const profilePath = path.join(deps.registryDir, "roles", ref, "profile.yaml");
    if (!fs.existsSync(profilePath)) {
      throw apiError(404, `找不到角色：${ref}`, "NOT_FOUND");
    }
    const profileResult = loadEffectiveRoleProfile(deps.registryDir, ref, tenantDir);
    const overlayResult = loadEffectiveRoleOverlay(deps.registryDir, ref, tenantDir);
    const profile = profileResult.profile;
    const detail: RoleDetail = {
      ref,
      id: String(profile.id ?? ref),
      name: typeof profile.name === "string" ? profile.name : undefined,
      stage: typeof profile.stage === "string" ? profile.stage : undefined,
      description: typeof profile.description === "string" ? profile.description : undefined,
      skills: profile.skills ?? [],
      has_override: profileResult.hasOverride,
      profile: profile as unknown as Record<string, unknown>,
      base_profile: profileResult.baseProfile as unknown as Record<string, unknown>,
      overlay: overlayResult.overlay,
      base_overlay: overlayResult.baseOverlay,
      override_path: profileResult.overridePath,
      append_override_path: overlayResult.overridePath,
      overridden_fields: profileResult.overriddenFields,
      forbidden_tools_locked: profileResult.forbiddenToolsLocked,
    };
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
      workflows.push({
        id: pipeline.id ?? id,
        pipeline_id: pipeline.id ?? id,
        name: pipeline.name,
        mode: pipeline.mode,
        description: pipeline.description,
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
          max_turns: stage.max_turns,
          checker_max_turns: stage.checker_max_turns,
        })),
      });
    }
    const response: WorkflowsResponse = {
      ok: true,
      tenant: tenant ?? null,
      workflows,
    };
    return c.json(response);
  });
}
