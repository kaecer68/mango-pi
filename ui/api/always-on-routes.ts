import type { Hono } from "hono";
import type { ApiDeps } from "./deps";
import {
  apiError,
  isPlainObject,
  readExpectedSha256,
  readJsonBody,
  requireBrandDir,
  requireParam,
  requireTenantDir,
} from "./utils";
import {
  defaultEditorialPlan,
  loadEditorialPlan,
  saveEditorialPlan,
} from "../../core/engine/editorial-cadence";
import { buildAntiFatigueSnapshot } from "../../core/engine/anti-fatigue";
import { evaluateNewsjackCandidates } from "../../core/engine/newsjack-filter";
import type { NewsjackCandidateDto } from "../../shared/types";

function editorialResponse(loaded: ReturnType<typeof loadEditorialPlan>) {
  return {
    ok: true as const,
    plan: loaded.plan,
    pillars: loaded.plan.pillars,
    mix_ratio: loaded.plan.mix_ratio,
    weekly_slots: loaded.plan.weekly_slots,
    cooldown_days: loaded.plan.cooldown_days,
    newsjack_keywords: loaded.plan.newsjack_keywords,
    newsjack_forbidden_topics: loaded.plan.newsjack_forbidden_topics,
    sha256: loaded.sha256,
    is_default: loaded.is_default,
    defaults: defaultEditorialPlan(),
  };
}

function parseOptionalNow(value: unknown): Date | string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  return undefined;
}

export function registerAlwaysOnRoutes(app: Hono, deps: ApiDeps): void {
  app.get("/api/brands/:tenant/:brand/editorial-plan", (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brand = requireParam(c, "brand", "brand");
    requireTenantDir(deps, tenant);
    requireBrandDir(deps, tenant, brand);
    const loaded = loadEditorialPlan(deps.workspace, tenant, brand);
    return c.json(editorialResponse(loaded));
  });

  app.put("/api/brands/:tenant/:brand/editorial-plan", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brand = requireParam(c, "brand", "brand");
    requireTenantDir(deps, tenant);
    requireBrandDir(deps, tenant, brand);
    const body = await readJsonBody(c);
    const expected = readExpectedSha256(c, body);
    let planInput: unknown = body.plan;
    if (!isPlainObject(planInput)) {
      const rest: Record<string, unknown> = { ...body };
      delete rest.expected_sha256;
      delete rest.expectedSha256;
      delete rest.plan;
      planInput = rest;
    }
    const saved = saveEditorialPlan(deps.workspace, tenant, brand, planInput, expected);
    return c.json(editorialResponse(saved));
  });

  app.get("/api/brands/:tenant/:brand/anti-fatigue", (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brand = requireParam(c, "brand", "brand");
    requireTenantDir(deps, tenant);
    requireBrandDir(deps, tenant, brand);
    const loaded = loadEditorialPlan(deps.workspace, tenant, brand);
    const snapshot = buildAntiFatigueSnapshot({
      workspace: deps.workspace,
      tenantId: tenant,
      brandId: brand,
      now: parseOptionalNow(c.req.query("now")),
      plan: loaded.plan,
      planIsDefault: loaded.is_default,
    });
    return c.json({ ok: true, ...snapshot, snapshot });
  });

  app.post("/api/brands/:tenant/:brand/newsjack/evaluate", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brand = requireParam(c, "brand", "brand");
    requireTenantDir(deps, tenant);
    requireBrandDir(deps, tenant, brand);
    const body = await readJsonBody(c);
    const rawCandidates = Array.isArray(body.candidates)
      ? body.candidates
      : Array.isArray(body.items)
        ? body.items
        : isPlainObject(body.candidate)
          ? [body.candidate]
          : undefined;
    if (!rawCandidates) {
      throw apiError(400, "candidates 必須為候選熱點陣列", "INVALID_BODY");
    }
    if (rawCandidates.some((item) => !isPlainObject(item))) {
      throw apiError(400, "candidates[] 每筆必須為物件", "INVALID_BODY");
    }
    const candidates = rawCandidates.map((item) => {
      const obj = item as Record<string, unknown>;
      if (typeof obj.title !== "string" || !obj.title.trim()) {
        throw apiError(400, "candidates[].title 必須為非空字串", "INVALID_BODY");
      }
      return {
        ...obj,
        title: obj.title.trim(),
      } as NewsjackCandidateDto;
    });
    const loaded = loadEditorialPlan(deps.workspace, tenant, brand);
    const snapshot = buildAntiFatigueSnapshot({
      workspace: deps.workspace,
      tenantId: tenant,
      brandId: brand,
      now: parseOptionalNow(body.now ?? c.req.query("now")),
      plan: loaded.plan,
      planIsDefault: loaded.is_default,
    });
    const evaluation = evaluateNewsjackCandidates({
      plan: loaded.plan,
      snapshot,
      candidates,
    });
    return c.json({
      ok: true,
      results: evaluation.results,
      evaluations: evaluation.results,
      approved_briefs: evaluation.approved_briefs,
      counts: evaluation.counts,
    });
  });
}
