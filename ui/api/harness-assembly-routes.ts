import fs from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import type { ApiDeps } from "./deps";
import {
  apiError,
  assertSafeSlug,
  readExpectedSha256,
  readJsonBody,
  requireBrandDir,
  requireParam,
  requireTenantDir,
} from "./utils";
import {
  HARNESS_CAPABILITY_CATALOG,
  listHarnessPresets,
  resetHarnessOverride,
  resolveEffectiveHarness,
  saveHarnessOverride,
} from "../../core/runtime/harness-assembler";
import { ConflictError, ValidationError } from "../../core/runtime/yaml-guard";
import {
  checkpointsResponse,
  clearCheckpoint,
  clearStageCheckpoints,
} from "../../core/runtime/durable-checkpoint";
import type {
  HarnessAssemblySnapshot,
  HarnessAssemblyUpdatePayload,
  HarnessAssemblyUpdateResponse,
} from "../../shared/types";

function mapHarnessError(error: unknown): never {
  if (error instanceof ValidationError) {
    throw apiError(400, error.message, "VALIDATION_ERROR", error.detail);
  }
  if (error instanceof ConflictError) {
    throw apiError(409, error.message, "CONFLICT");
  }
  throw error;
}

export function buildHarnessAssemblySnapshot(
  deps: ApiDeps,
  input: { tenant: string; brand?: string },
): HarnessAssemblySnapshot {
  const tenantDir = requireTenantDir(deps, input.tenant);
  const brandDir = input.brand ? requireBrandDir(deps, input.tenant, input.brand) : undefined;
  const effective = resolveEffectiveHarness(deps.registryDir, tenantDir, brandDir);
  return {
    presets: listHarnessPresets(deps.registryDir),
    catalog: HARNESS_CAPABILITY_CATALOG,
    effective,
  };
}

function campaignDirOf(deps: ApiDeps, tenant: string, brand: string, campId: string): string {
  return path.join(deps.tenantsRoot, tenant, "campaigns", brand, campId);
}

function requireCampaignDir(deps: ApiDeps, tenant: string, brand: string, campId: string): string {
  const dir = campaignDirOf(deps, tenant, brand, campId);
  if (!fs.existsSync(path.join(dir, "campaign_state.json"))) {
    throw apiError(404, `找不到 campaign：${tenant}/${brand}/${campId}`, "NOT_FOUND");
  }
  return dir;
}

export function registerHarnessAssemblyRoutes(app: Hono, deps: ApiDeps): void {
  app.get("/api/setup/harness", (c) => {
    const tenantRaw = c.req.query("tenant");
    if (!tenantRaw) throw apiError(400, "缺少 tenant 參數", "INVALID_PARAM");
    const tenant = assertSafeSlug(tenantRaw, "tenant");
    const brandRaw = c.req.query("brand");
    const brand = brandRaw ? assertSafeSlug(brandRaw, "brand") : undefined;
    try {
      const snapshot = buildHarnessAssemblySnapshot(deps, { tenant, ...(brand ? { brand } : {}) });
      return c.json({ ok: true, ...snapshot, snapshot });
    } catch (error) {
      return mapHarnessError(error);
    }
  });

  app.put("/api/setup/harness", async (c) => {
    const body = await readJsonBody(c);
    const tenantRaw = typeof body.tenant === "string" ? body.tenant.trim() : "";
    if (!tenantRaw) throw apiError(400, "缺少 tenant", "INVALID_PARAM");
    const tenant = assertSafeSlug(tenantRaw, "tenant");
    const scope = body.scope === "brand" ? "brand" : body.scope === "tenant" ? "tenant" : null;
    if (!scope) throw apiError(400, "scope 必須為 tenant 或 brand", "INVALID_PARAM");
    const brandRaw = typeof body.brand === "string" ? body.brand.trim() : "";
    const brand = brandRaw ? assertSafeSlug(brandRaw, "brand") : undefined;
    if (scope === "brand" && !brand) {
      throw apiError(400, "品牌覆寫需要 brand", "INVALID_PARAM");
    }
    const expected = readExpectedSha256(c, body);
    try {
      const tenantDir = requireTenantDir(deps, tenant);
      const brandDir = brand ? requireBrandDir(deps, tenant, brand) : undefined;
      const scopeDir = scope === "brand" ? brandDir! : path.join(tenantDir, "overrides");
      const payload: HarnessAssemblyUpdatePayload = {
        tenant,
        ...(brand ? { brand } : {}),
        scope,
        ...(typeof body.preset_id === "string" ? { preset_id: body.preset_id } : {}),
        ...(body.capabilities && typeof body.capabilities === "object" && !Array.isArray(body.capabilities)
          ? { capabilities: body.capabilities as Record<string, boolean> }
          : {}),
        ...(body.params && typeof body.params === "object" && !Array.isArray(body.params)
          ? { params: body.params as Record<string, unknown> }
          : {}),
        ...(expected !== undefined ? { expected_sha256: expected } : {}),
      };
      const saved = saveHarnessOverride(
        scopeDir,
        {
          ...(payload.preset_id ? { preset_id: payload.preset_id } : {}),
          ...(payload.capabilities ? { capabilities: payload.capabilities } : {}),
          ...(payload.params ? { params: payload.params } : {}),
        },
        expected,
        deps.registryDir,
      );
      const snapshot = buildHarnessAssemblySnapshot(deps, { tenant, ...(brand ? { brand } : {}) });
      const response: HarnessAssemblyUpdateResponse = {
        ok: true,
        config_sha256: saved.config_sha256,
        snapshot,
      };
      return c.json(response);
    } catch (error) {
      return mapHarnessError(error);
    }
  });

  app.post("/api/setup/harness/reset", async (c) => {
    const body = await readJsonBody(c);
    const tenantRaw = typeof body.tenant === "string" ? body.tenant.trim() : "";
    if (!tenantRaw) throw apiError(400, "缺少 tenant", "INVALID_PARAM");
    const tenant = assertSafeSlug(tenantRaw, "tenant");
    const scope = body.scope === "brand" ? "brand" : body.scope === "tenant" ? "tenant" : null;
    if (!scope) throw apiError(400, "scope 必須為 tenant 或 brand", "INVALID_PARAM");
    const brandRaw = typeof body.brand === "string" ? body.brand.trim() : "";
    const brand = brandRaw ? assertSafeSlug(brandRaw, "brand") : undefined;
    if (scope === "brand" && !brand) throw apiError(400, "品牌覆寫需要 brand", "INVALID_PARAM");
    const expected = readExpectedSha256(c, body);
    try {
      const tenantDir = requireTenantDir(deps, tenant);
      const brandDir = brand ? requireBrandDir(deps, tenant, brand) : undefined;
      const scopeDir = scope === "brand" ? brandDir! : path.join(tenantDir, "overrides");
      resetHarnessOverride(scopeDir, expected);
      const snapshot = buildHarnessAssemblySnapshot(deps, { tenant, ...(brand ? { brand } : {}) });
      const response: HarnessAssemblyUpdateResponse = {
        ok: true,
        config_sha256:
          scope === "brand"
            ? snapshot.effective.brand_sha256 ?? ""
            : snapshot.effective.tenant_sha256 ?? "",
        snapshot,
      };
      return c.json(response);
    } catch (error) {
      return mapHarnessError(error);
    }
  });

  app.get("/api/campaigns/:tenant/:brand/:campId/checkpoints", (c) => {
    const tenant = requireParam(c, "tenant", "tenantId");
    const brand = requireParam(c, "brand", "brandId");
    const campId = requireParam(c, "campId", "campaignId");
    const campaignDir = requireCampaignDir(deps, tenant, brand, campId);
    const data = checkpointsResponse(campaignDir, campId);
    return c.json({ ok: true, ...data });
  });

  app.delete("/api/campaigns/:tenant/:brand/:campId/checkpoints/:stageId", (c) => {
    const tenant = requireParam(c, "tenant", "tenantId");
    const brand = requireParam(c, "brand", "brandId");
    const campId = requireParam(c, "campId", "campaignId");
    const stageId = requireParam(c, "stageId", "stageId");
    const itemId = c.req.query("item_id");
    const campaignDir = requireCampaignDir(deps, tenant, brand, campId);
    const cleared = itemId
      ? clearCheckpoint(campaignDir, stageId, assertSafeSlug(itemId, "item_id"))
      : clearStageCheckpoints(campaignDir, stageId);
    const data = checkpointsResponse(campaignDir, campId);
    return c.json({ ok: true, cleared, stages: data.stages, total_completed: data.total_completed });
  });
}
