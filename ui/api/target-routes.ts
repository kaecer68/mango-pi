import fs from "node:fs";
import path from "node:path";
import type { Context, Hono } from "hono";
import { parse as parseYaml } from "yaml";
import type { ApiDeps } from "./deps";
import {
  apiError,
  assertFileSha,
  assertSafeSlug,
  isPlainObject,
  optionalStringArray,
  pickString,
  readExpectedSha256,
  readJsonBody,
  requireBrandDir,
  requireParam,
  requireString,
  requireTenantDir,
  writeJsonAtomic,
  writeTextAtomic,
} from "./utils";
import { probeSite } from "../../core/adapters/site-probe";
import { initBrand, initTenant } from "../../core/tenant/workspace";
import {
  ConflictError,
  sha256Text,
  updateYamlPreservingComments,
} from "../../core/runtime/yaml-guard";
import type { CampaignState } from "../../core/engine/state-machine";
import type { ProductCatalogItem } from "../../shared/types";

function campaignPaths(
  deps: ApiDeps,
  tenant: string,
  brandId: string,
  campId: string,
): { dir: string; stateFile: string; stateDir: string } {
  const stateDir = path.join(deps.tenantsRoot, tenant, "campaigns", brandId);
  const dir = path.join(stateDir, campId);
  return { dir, stateFile: path.join(dir, "campaign_state.json"), stateDir };
}

function readCampaignState(deps: ApiDeps, tenant: string, brandId: string, campId: string): CampaignState {
  const { stateFile } = campaignPaths(deps, tenant, brandId, campId);
  if (!fs.existsSync(stateFile)) {
    throw apiError(404, `找不到 campaign：${tenant}/${brandId}/${campId}`, "NOT_FOUND");
  }
  return JSON.parse(fs.readFileSync(stateFile, "utf8")) as CampaignState;
}

function parseJsonObjectFile(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function cloneCampaignId(): string {
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 6);
  return `camp-${stamp}-${rand}`;
}

function ensureUrlLike(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw apiError(400, "base_url 不可為空", "INVALID_BODY");
  return trimmed;
}

function parseRiskAppetite(value: unknown): "safe" | "bold" | "wild" | undefined {
  if (value === undefined) return undefined;
  if (value === "safe" || value === "bold" || value === "wild") return value;
  throw apiError(400, "risk_appetite 只能是 safe、bold 或 wild", "INVALID_BODY");
}

export function registerTargetRoutes(app: Hono, deps: ApiDeps): void {
  async function createBrandForTenant(
  deps: ApiDeps,
  tenant: string,
  body: Record<string, any>,
): Promise<Record<string, unknown>> {
  const tenantDir = requireTenantDir(deps, tenant);
    const rawBrandId = pickString(body.brand_id, body.brandId, body.id, body.slug);
    if (!rawBrandId) {
      throw apiError(400, "brand_id 必須為非空字串", "INVALID_BODY");
    }
    const brandId = assertSafeSlug(rawBrandId, "brand_id");
    const name = pickString(body.name, body.display_name, body.title) ?? brandId;
    const displayName = pickString(body.display_name, body.name) ?? name;
    let baseUrl = pickString(body.base_url, body.baseUrl, body.url);
    if (baseUrl) {
      try {
        const parsed = new URL(baseUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("protocol");
      } catch {
        throw apiError(400, "base_url 必須為有效的 http/https URL", "INVALID_BODY");
      }
    }
    const suppliedDomain = pickString(body.domain);
    const domain = suppliedDomain ?? (baseUrl ? new URL(baseUrl).hostname : undefined);
    const complianceLevel = pickString(body.compliance_level) ?? "standard";
    let ownerScale = pickString(body.owner_scale_goal);
    if (ownerScale && ownerScale !== "300k" && ownerScale !== "10m" && ownerScale !== "100m") {
      throw apiError(400, "owner_scale_goal 只能是 300k、10m 或 100m", "INVALID_BODY");
    }
    let mode = pickString(body.mode);
    if (mode && mode !== "url" && mode !== "product") {
      throw apiError(400, "mode 只能是 url 或 product", "INVALID_BODY");
    }
    const riskAppetite = parseRiskAppetite(body.risk_appetite);
    const description = pickString(body.description, body.note);
    const planSource = pickString(body.plan_source, body.source);
    const brandDir = path.join(tenantDir, "brands", brandId);
    if (fs.existsSync(brandDir) || fs.existsSync(path.join(brandDir, "brand.yaml"))) {
      throw apiError(409, `品牌已存在：${brandId}`, "CONFLICT");
    }

    let created = false;
    try {
      initBrand({ tenant, brand: brandId, tenantsRoot: deps.tenantsRoot });
      created = true;
      const brandPath = path.join(brandDir, "brand.yaml");
      const brandRaw = fs.readFileSync(brandPath, "utf8");
      const nextBrandRaw = updateYamlPreservingComments(brandRaw, (doc) => {
        doc.set("tenant_id", tenant);
        doc.set("brand_id", brandId);
        doc.set("name", name);
        doc.set("display_name", displayName);
        if (domain) doc.set("domain", domain);
        if (baseUrl) {
          doc.set("base_url", baseUrl);
          doc.set("primary_cta", baseUrl);
        }
        doc.set("compliance_level", complianceLevel);
        doc.set("owner_scale_goal", ownerScale ?? "300k");
        doc.set("mode", mode ?? "url");
        if (riskAppetite !== undefined) doc.set("risk_appetite", riskAppetite);
        if (description) doc.set("description", description);
        if (planSource) doc.set("source", planSource);
        doc.set("status", "draft-needs-verification");
      });
      writeTextAtomic(brandPath, nextBrandRaw);

      const catalogPath = path.join(brandDir, "products", "catalog.json");
      const catalog = parseJsonObjectFile(catalogPath);
      writeJsonAtomic(catalogPath, {
        ...catalog,
        brand_id: brandId,
        ...(baseUrl ? { site_url: baseUrl } : {}),
        updated_at: new Date().toISOString(),
        source: catalog.source ?? "brands created via UI",
        products: Array.isArray(catalog.products) ? catalog.products : [],
      });

      const tokensPath = path.join(brandDir, "design-tokens.json");
      const tokens = parseJsonObjectFile(tokensPath);
      writeJsonAtomic(tokensPath, {
        ...tokens,
        brand_name: displayName,
        ...(domain ? { brand_domain: domain } : {}),
        updated_at: new Date().toISOString(),
      });

      const brand = parseYaml(nextBrandRaw) as Record<string, unknown>;
      const products = Array.isArray(catalog.products)
        ? (catalog.products as ProductCatalogItem[])
        : [];
      const detail = {
        tenant_id: tenant,
        brand_id: brandId,
        name: String(brand.name ?? name),
        display_name: String(brand.display_name ?? displayName),
        domain: typeof brand.domain === "string" ? brand.domain : domain,
        compliance_level:
          typeof brand.compliance_level === "string" ? brand.compliance_level : complianceLevel,
        base_url:
          typeof brand.base_url === "string" ? brand.base_url : baseUrl,
        owner_scale_goal:
          typeof brand.owner_scale_goal === "string" ? brand.owner_scale_goal : ownerScale ?? "300k",
        mode: typeof brand.mode === "string" ? brand.mode : mode ?? "url",
        ...(typeof brand.risk_appetite === "string" ? { risk_appetite: brand.risk_appetite } : {}),
        ...(typeof brand.description === "string" ? { description: brand.description } : {}),
        ...(typeof brand.source === "string" ? { source: brand.source } : {}),
        products_catalog: products,
        products,
        product_count: products.length,
        gate_rules: (() => {
          try {
            return deps.workspace.loadGateRules(tenant, brandId) as unknown as Record<string, unknown>;
          } catch {
            return {};
          }
        })(),
        design_tokens: (() => {
          try {
            return deps.workspace.loadDesignTokens(tenant, brandId);
          } catch {
            return {};
          }
        })(),
        sha256: sha256Text(nextBrandRaw),
      };
      return {
        ok: true,
        tenant_id: tenant,
        brand_id: brandId,
        created: true,
        ...(typeof detail.risk_appetite === "string"
          ? { risk_appetite: detail.risk_appetite }
          : {}),
        brand: detail,
      };
    } catch (error) {
      if (created) {
        try {
          fs.rmSync(brandDir, { recursive: true, force: true });
        } catch {
          // rollback 失敗保留原始錯誤
        }
      }
      throw error;
    }
}

  app.post("/api/tenants/:tenant/brands", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const body = await readJsonBody(c);
    const result = await createBrandForTenant(deps, tenant, body);
    return c.json(result, 201);
  });

  app.post("/api/marketing-targets", async (c) => {
    const body = await readJsonBody(c);
    const existing = deps.workspace.listTenantIds();
    let tenant = pickString(body.tenant, body.tenant_id, body.tenantId) || existing[0] || "main";
    tenant = assertSafeSlug(tenant, "tenant");
    if (!fs.existsSync(path.join(deps.tenantsRoot, tenant, "tenant.yaml"))) {
      initTenant({ slug: tenant, tenantsRoot: deps.tenantsRoot });
    }
    const result = await createBrandForTenant(deps, tenant, body);
    return c.json(result, 201);
  });

  app.post("/api/targets/probe", async (c) => {
    const body = await readJsonBody(c);
    const url = requireString(body.url, "url").trim();
    const rawTenant = pickString(body.tenant_id, body.tenantId, body.tenant);
    const rawBrand = pickString(body.brand_id, body.brandId, body.brand);
    let cacheBrandDir: string | null = null;
    if (rawTenant && rawBrand) {
      const tenantId = assertSafeSlug(rawTenant, "tenant_id");
      const brandId = assertSafeSlug(rawBrand, "brand_id");
      const candidate = path.join(deps.tenantsRoot, tenantId, "brands", brandId);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        cacheBrandDir = candidate;
      }
    }
    let maxLinks: number | undefined;
    if (body.maxLinks !== undefined) {
      const value = Number(body.maxLinks);
      if (!Number.isFinite(value) || value < 0) {
        throw apiError(400, "maxLinks 必須為非負數", "INVALID_BODY");
      }
      maxLinks = Math.floor(value);
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("protocol");
      }
    } catch {
      throw apiError(400, "url 必須為有效的 http/https URL", "INVALID_BODY");
    }
    const result = await probeSite(parsed.toString(), {
      ...(maxLinks !== undefined ? { maxLinks } : {}),
      ...(deps.siteProbeFetcher ? { fetcher: deps.siteProbeFetcher } : {}),
    });
    if (cacheBrandDir) {
      writeJsonAtomic(path.join(cacheBrandDir, "site_probe.json"), {
        ...result,
        probed_at: new Date().toISOString(),
        available: result.ok === true,
      });
    }
    return c.json({ ...result, probe: result, result });
  });

  app.put("/api/brands/:tenant/:brand/subject", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brandId = requireParam(c, "brand", "brand");
    const brandDir = requireBrandDir(deps, tenant, brandId);
    const brandPath = path.join(brandDir, "brand.yaml");
    const rawBrand = fs.readFileSync(brandPath, "utf8");
    const body = await readJsonBody(c);
    const expected = readExpectedSha256(c, body);
    assertFileSha(rawBrand, expected, "brand.yaml");

    let ownerScaleGoal: string | undefined;
    if (body.owner_scale_goal !== undefined) {
      if (
        body.owner_scale_goal !== "300k" &&
        body.owner_scale_goal !== "10m" &&
        body.owner_scale_goal !== "100m"
      ) {
        throw apiError(400, "owner_scale_goal 只能是 300k、10m 或 100m", "INVALID_BODY");
      }
      ownerScaleGoal = body.owner_scale_goal;
    }
    let mode: string | undefined;
    if (body.mode !== undefined) {
      if (body.mode !== "url" && body.mode !== "product") {
        throw apiError(400, "mode 只能是 url 或 product", "INVALID_BODY");
      }
      mode = body.mode;
    }
    const baseUrl =
      body.base_url === undefined ? undefined : ensureUrlLike(requireString(body.base_url, "base_url"));
    const riskAppetite = parseRiskAppetite(body.risk_appetite);

    const nextBrandRaw = updateYamlPreservingComments(rawBrand, (doc) => {
      if (ownerScaleGoal !== undefined) doc.set("owner_scale_goal", ownerScaleGoal);
      if (mode !== undefined) doc.set("mode", mode);
      if (baseUrl !== undefined) doc.set("base_url", baseUrl);
      if (riskAppetite !== undefined) doc.set("risk_appetite", riskAppetite);
    });

    let products: ProductCatalogItem[] | undefined;
    let catalogSha: string | undefined;
    let catalogPath: string | null = null;
    if (body.products !== undefined) {
      if (!Array.isArray(body.products)) {
        throw apiError(400, "products 必須為陣列", "INVALID_BODY");
      }
      const items: ProductCatalogItem[] = [];
      for (const item of body.products) {
        if (!isPlainObject(item)) {
          throw apiError(400, "products 內每項必須為物件", "INVALID_BODY");
        }
        const productId = pickString(item.product_id);
        if (!productId) throw apiError(400, "每個產品必須有 product_id", "INVALID_BODY");
        items.push({ ...(item as ProductCatalogItem), product_id: productId });
      }
      products = items;
      catalogPath = path.join(brandDir, "products", "catalog.json");
      let catalogNext: unknown;
      if (fs.existsSync(catalogPath)) {
        try {
          const current = JSON.parse(fs.readFileSync(catalogPath, "utf8")) as unknown;
          if (Array.isArray(current)) {
            catalogNext = items;
          } else if (isPlainObject(current)) {
            catalogNext = { ...current, products: items };
          } else {
            catalogNext = { products: items };
          }
        } catch {
          catalogNext = { products: items };
        }
      } else {
        catalogNext = { products: items };
      }
      const catalogContent = `${JSON.stringify(catalogNext, null, 2)}\n`;
      writeTextAtomic(catalogPath, catalogContent);
      catalogSha = sha256Text(catalogContent);
    }

    writeTextAtomic(brandPath, nextBrandRaw);
    const brandSha = sha256Text(nextBrandRaw);
    const brand = parseYaml(nextBrandRaw) as Record<string, unknown> | null;
    return c.json({
      ok: true,
      tenant_id: tenant,
      brand_id: brandId,
      sha256: brandSha,
      brand_sha256: brandSha,
      ...(catalogSha ? { catalog_sha256: catalogSha } : {}),
      brand: isPlainObject(brand) ? brand : {},
      ...(riskAppetite !== undefined
        ? { risk_appetite: riskAppetite }
        : isPlainObject(brand) && typeof brand.risk_appetite === "string"
          ? { risk_appetite: brand.risk_appetite }
          : {}),
      products: products ?? [],
    });
  });

  app.put("/api/brands/:tenant/:brand/redlines", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brandId = requireParam(c, "brand", "brand");
    const brandDir = requireBrandDir(deps, tenant, brandId);
    const body = await readJsonBody(c);
    const gatePath = path.join(brandDir, "gate-rules.yaml");
    const brandPath = path.join(brandDir, "brand.yaml");
    const tokensPath = path.join(brandDir, "design-tokens.json");
    const rawGate = fs.existsSync(gatePath) ? fs.readFileSync(gatePath, "utf8") : "";
    const rawBrand = fs.readFileSync(brandPath, "utf8");
    const rawTokens = fs.existsSync(tokensPath) ? fs.readFileSync(tokensPath, "utf8") : "{}";
    const expected = readExpectedSha256(c, body);
    if (expected !== undefined) {
      const candidates = [
        sha256Text(rawGate),
        sha256Text(rawBrand),
        sha256Text(rawTokens),
      ];
      if (!candidates.includes(expected)) {
        throw new ConflictError("紅線設定已被其他操作修改（sha256 不符）");
      }
    }

    const bannedWords = optionalStringArray(body.banned_words, "banned_words");
    const softStyleTerms = optionalStringArray(body.soft_style_terms, "soft_style_terms");
    const blockedChannels = optionalStringArray(body.blocked_channels, "blocked_channels");
    const contacts = optionalStringArray(body.public_contacts, "public_contacts");
    const colors = optionalStringArray(body.colors, "colors");
    const fontNote =
      body.font_note === undefined ? undefined : requireString(body.font_note, "font_note");
    let tone: string | Record<string, unknown> | undefined;
    if (body.tone !== undefined) {
      if (typeof body.tone === "string") tone = requireString(body.tone, "tone");
      else if (isPlainObject(body.tone)) tone = body.tone;
      else throw apiError(400, "tone 必須為字串或物件", "INVALID_BODY");
    }

    const gateBase = rawGate || "# 租戶品牌紅線（gate-rules）\n";
    const nextGateRaw = updateYamlPreservingComments(gateBase, (doc) => {
      if (bannedWords !== undefined) doc.set("banned_words", bannedWords);
      if (softStyleTerms !== undefined) doc.set("soft_style_terms", softStyleTerms);
      if (blockedChannels !== undefined) doc.set("blocked_channels", blockedChannels);
      if (tone !== undefined) doc.set("tone", tone);
      if (fontNote !== undefined) doc.set("font_note", fontNote);
    });
    writeTextAtomic(gatePath, nextGateRaw);

    let nextBrandRaw = rawBrand;
    if (contacts !== undefined) {
      nextBrandRaw = updateYamlPreservingComments(rawBrand, (doc) => {
        doc.set("public_contacts", contacts);
      });
      writeTextAtomic(brandPath, nextBrandRaw);
    }

    let nextTokensRaw = rawTokens;
    if (colors !== undefined || fontNote !== undefined) {
      let tokens: Record<string, unknown> = parseJsonObjectFile(tokensPath);
      tokens = { ...tokens };
      if (colors !== undefined) {
        tokens.colors = colors;
        tokens.color_palette = colors;
      }
      if (fontNote !== undefined) tokens.font_note = fontNote;
      tokens.updated_at = new Date().toISOString();
      nextTokensRaw = `${JSON.stringify(tokens, null, 2)}\n`;
      writeTextAtomic(tokensPath, nextTokensRaw);
    }

    const gateSha = sha256Text(nextGateRaw);
    return c.json({
      ok: true,
      tenant_id: tenant,
      brand_id: brandId,
      sha256: gateSha,
      gate_rules_sha256: gateSha,
      brand_sha256: sha256Text(nextBrandRaw),
      design_tokens_sha256: sha256Text(nextTokensRaw),
    });
  });

  app.post("/api/campaigns/:tenant/:brand/:campId/clone", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brandId = requireParam(c, "brand", "brand");
    const campId = requireParam(c, "campId", "campId");
    requireTenantDir(deps, tenant);
    requireBrandDir(deps, tenant, brandId);
    const source = readCampaignState(deps, tenant, brandId, campId);
    const body = await readJsonBody(c);
    const name = pickString(body.name);
    const note = pickString(body.note);
    const productId =
      body.product_id === undefined ? source.product_id : pickString(body.product_id);
    if (body.product_id !== undefined && !productId) {
      throw apiError(400, "product_id 不合法", "INVALID_BODY");
    }

    let newCampaignId = cloneCampaignId();
    let dest = campaignPaths(deps, tenant, brandId, newCampaignId);
    for (let attempt = 0; fs.existsSync(dest.dir) && attempt < 5; attempt += 1) {
      newCampaignId = cloneCampaignId();
      dest = campaignPaths(deps, tenant, brandId, newCampaignId);
    }
    if (fs.existsSync(dest.dir)) {
      throw new ConflictError("無法配置不重複的 clone campaign id");
    }

    const sourceDir = campaignPaths(deps, tenant, brandId, campId).dir;
    fs.mkdirSync(path.join(dest.dir, "inputs"), { recursive: true });
    fs.mkdirSync(path.join(dest.dir, "drafts"), { recursive: true });
    fs.mkdirSync(path.join(dest.dir, "artifacts"), { recursive: true });
    const sourceInputs = path.join(sourceDir, "inputs");
    if (fs.existsSync(sourceInputs)) {
      fs.cpSync(sourceInputs, path.join(dest.dir, "inputs"), {
        recursive: true,
        filter: (src) => {
          try {
            return !fs.lstatSync(src).isSymbolicLink();
          } catch {
            return false;
          }
        },
      });
    }

    const now = new Date().toISOString();
    const cloned = JSON.parse(JSON.stringify(source)) as CampaignState & Record<string, unknown>;
    cloned.campaign_id = newCampaignId;
    cloned.created_at = now;
    cloned.updated_at = now;
    if (name) {
      cloned.name = name;
      cloned.campaign_name = name;
    }
    if (note) cloned.note = note;
    if (productId !== undefined) cloned.product_id = productId;
    if (cloned.project_config && typeof cloned.project_config === "object") {
      const cfg = cloned.project_config as unknown as Record<string, unknown>;
      if (productId !== undefined) cfg.product_id = productId;
      if (cloned.url) cfg.url = cloned.url;
      if (cloned.pipeline_id) cfg.workflow_id = cloned.pipeline_id;
      if (cloned.mode) cfg.workflow_mode = cloned.mode;
    }
    cloned.source_campaign_id = campId;
    const freshStages: CampaignState["stages"] = {};
    for (const [stageId, st] of Object.entries(source.stages ?? {})) {
      const fresh = { ...st, status: "pending" as const, attempts: 0, revision_count: 0 };
      fresh.input_hashes = {};
      fresh.output_hashes = {};
      fresh.output_paths = [];
      fresh.gate_history = [];
      fresh.revision_notes = [];
      delete (fresh as Record<string, unknown>).last_gate1a;
      delete (fresh as Record<string, unknown>).last_review;
      delete (fresh as Record<string, unknown>).started_at;
      delete (fresh as Record<string, unknown>).completed_at;
      delete (fresh as Record<string, unknown>).approved_at;
      delete (fresh as Record<string, unknown>).last_error;
      delete (fresh as Record<string, unknown>).forced_keep;
      delete (fresh as Record<string, unknown>).forced_keep_reason;
      delete (fresh as Record<string, unknown>).rejection_reason;
      delete (fresh as Record<string, unknown>).rejected_from;
      delete (fresh as Record<string, unknown>).rejected_at;
      freshStages[stageId] = fresh;
    }
    cloned.stages = freshStages;
    writeJsonAtomic(dest.stateFile, cloned);

    const stagesSummary = Object.fromEntries(
      Object.entries(freshStages).map(([id, st]) => [id, { status: st.status }]),
    );
    const campaign = {
      campaign_id: newCampaignId,
      tenant_id: tenant,
      brand_id: brandId,
      mode: cloned.mode,
      pipeline_id: cloned.pipeline_id,
      status: "in_progress",
      current_stage: Object.keys(freshStages)[0] ?? null,
      created_at: now,
      updated_at: now,
      url: cloned.url ?? null,
      product_id: cloned.product_id ?? null,
      ...(name ? { name } : {}),
      ...(note ? { note } : {}),
      source_campaign_id: campId,
      stages: stagesSummary,
    };
    return c.json({
      ok: true,
      campaign_id: newCampaignId,
      new_campaign_id: newCampaignId,
      source_campaign_id: campId,
      tenant_id: tenant,
      brand_id: brandId,
      mode: cloned.mode,
      pipeline_id: cloned.pipeline_id,
      status: "in_progress",
      ...(name ? { name } : {}),
      ...(note ? { note } : {}),
      product_id: cloned.product_id ?? null,
      campaign,
    });
  });

  app.delete("/api/campaigns/:tenant/:brand/:campId", (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brandId = requireParam(c, "brand", "brand");
    const campId = requireParam(c, "campId", "campId");
    const { dir, stateFile } = campaignPaths(deps, tenant, brandId, campId);
    if (!fs.existsSync(stateFile)) {
      throw apiError(404, `找不到 campaign：${tenant}/${brandId}/${campId}`, "NOT_FOUND");
    }
    deps.runManager.assertCampaignIdle(tenant, brandId, campId);
    fs.rmSync(dir, { recursive: true, force: true });
    return c.json({ ok: true, deleted: true, tenant_id: tenant, brand_id: brandId, campaign_id: campId });
  });
}
