import fs from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import { parse as parseYaml } from "yaml";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import type { ApiDeps } from "./deps";
import {
  apiError,
  assertSafeSlug,
  isPlainObject,
  optionalStringArray,
  pickString,
  readJsonBody,
  requireParam,
  requireString,
  requireTenantDir,
  stringArray,
  validateRoleRef,
  writeJsonAtomic,
  writeTextAtomic,
} from "./utils";
import { loadEffectivePipeline, loadEffectiveRoleProfile, resolveRolePaths } from "../../core/engine/override-resolver";
import { sha256Text, updateYamlPreservingComments } from "../../core/runtime/yaml-guard";
import type { CampaignState, StageState } from "../../core/engine/state-machine";
import type {
  CorrectiveTicket,
  EvolutionAdoptResponse,
  EvolutionProposal,
  EvolutionsResponse,
  FunnelAttributionReport,
  FunnelBreakpoint,
  FunnelDiagnoseResponse,
} from "../../shared/types";

const STAGE_OWNER_MAP: Record<string, string[]> = {
  S1: ["S1A_PM_MACRO", "S1B_PM_PRODUCT"],
  S2: ["S2_STRATEGY"],
  S3: ["S3_COPY"],
  S4: ["S4_CREATIVE"],
  S5: ["S5_PRODUCTION"],
  S6: ["S6_VAULT"],
};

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

function saveState(deps: ApiDeps, tenant: string, brandId: string, campId: string, state: CampaignState): void {
  state.updated_at = new Date().toISOString();
  writeJsonAtomic(statePathOf(deps, tenant, brandId, campId), state);
}

function parseMetricNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const cleaned = value.replace(/[%,\s]/g, "");
    const n = Number(cleaned);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function percentMetric(value: number | undefined, mode: "ctr" | "bounce" | "scroll" | "add" | "checkout"): number | undefined {
  if (value === undefined) return undefined;
  if (mode === "ctr") return value <= 0.2 ? value * 100 : value;
  if (mode === "bounce") return value <= 1 ? value * 100 : value;
  if (mode === "scroll") return value <= 1 ? value * 100 : value;
  if (mode === "add") return value <= 0.2 ? value * 100 : value;
  return value <= 1 ? value * 100 : value;
}

function normalizeMetrics(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  for (const key of ["impressions", "ctr", "bounce_3s", "scroll_depth", "add_to_cart", "checkout"]) {
    if (raw[key] !== undefined) {
      const n = parseMetricNumber(raw[key]);
      if (n !== undefined) out[key] = n;
    }
  }
  return out;
}

function validateReport(deps: ApiDeps, report: FunnelAttributionReport): void {
  const schemaPath = path.join(deps.registryDir, "schemas", "funnel_attribution.schema.json");
  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as Record<string, unknown>;
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  if (!validate(report)) {
    const errors = (validate.errors ?? [])
      .map((error) => `${error.instancePath || "/"} ${error.message ?? "invalid"}`)
      .join("; ");
    throw apiError(500, `funnel_attribution schema 驗證失敗：${errors}`, "SCHEMA_VALIDATION_FAILED");
  }
}

function tenantBrands(deps: ApiDeps, tenantDir: string): string[] {
  const brandsDir = path.join(tenantDir, "brands");
  if (!fs.existsSync(brandsDir)) return [];
  return fs
    .readdirSync(brandsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(brandsDir, entry.name, "brand.yaml")))
    .map((entry) => entry.name)
    .sort();
}

function evolutionFile(tenantDir: string): string {
  return path.join(tenantDir, "evolutions.json");
}

function normalizeProposal(item: Record<string, unknown>, index: number): EvolutionProposal {
  const nested = [item.payload, item.proposal, item.data].filter(isPlainObject);
  const id =
    pickString(
      item.id,
      item.proposal_id,
      item.evolution_id,
      ...nested.flatMap((obj) => [obj.id, obj.proposal_id, obj.evolution_id]),
    ) ?? `evo-${index + 1}`;
  const layer =
    pickString(
      item.layer,
      item.type,
      item.kind,
      item.category,
      ...nested.flatMap((obj) => [obj.layer, obj.type, obj.kind, obj.category]),
    ) ?? "rule";
  const status =
    pickString(item.status, ...nested.map((obj) => obj.status)) ??
    ((item.adopted_at || item.applied_at) ? "adopted" : "proposed");
  return { ...item, id, layer, status } as EvolutionProposal;
}

function extractProposals(raw: unknown): { proposals: EvolutionProposal[]; container: "array" | "object" } {
  if (Array.isArray(raw)) {
    return {
      proposals: raw
        .filter((item): item is Record<string, unknown> => isPlainObject(item))
        .map((item, index) => normalizeProposal(item, index)),
      container: "array",
    };
  }
  if (isPlainObject(raw)) {
    const list = Array.isArray(raw.evolutions)
      ? raw.evolutions
      : Array.isArray(raw.proposals)
        ? raw.proposals
        : Array.isArray(raw.items)
          ? raw.items
          : [];
    return {
      proposals: list
        .filter((item): item is Record<string, unknown> => isPlainObject(item))
        .map((item, index) => normalizeProposal(item, index)),
      container: "object",
    };
  }
  return { proposals: [], container: "object" };
}

function defaultEvolutions(deps: ApiDeps, tenant: string, tenantDir: string): EvolutionProposal[] {
  const brand = tenantBrands(deps, tenantDir)[0] ?? "default-brand";
  const proposals: EvolutionProposal[] = [
    {
      id: "evo-rule-001",
      layer: "rule",
      title: "補強品牌禁用詞紅線",
      description: "依品牌審查退回紀錄補強高風險承諾用語。",
      tenant_id: tenant,
      brand_id: brand,
      status: "proposed",
      banned_words: ["絕對最低價", "零風險保證"],
    },
    {
      id: "evo-skill-001",
      layer: "skill",
      title: "建立漏斗斷點診斷技能",
      description: "將漏斗斷點歸因流程沉澱為租戶技能。",
      tenant_id: tenant,
      status: "proposed",
      slug: "funnel-breakpoint-audit",
      skill_md:
        "---\nname: funnel-breakpoint-audit\ndescription: 依曝光、CTR、跳出、捲動、加購與結帳數據定位主責關卡。\n---\n\n# 漏斗斷點診斷\n\n先定位最上游異常，再提出對應關卡修正工單，不得錯怪無關下游。\n",
    },
    {
      id: "evo-strategy-001",
      layer: "strategy_weight",
      title: "調整賣法軸權重",
      description: "依近期市場反應提高痛點軸權重。",
      tenant_id: tenant,
      brand_id: brand,
      status: "proposed",
      axes: { pain_anxiety: 0.35, use_case: 0.3 },
    },
  ];
  // 若既有 campaign 有退件原因，額外推導一個 rule 提案，避免只有固定預設。
  const campaignsRoot = path.join(tenantDir, "campaigns");
  const reasons: string[] = [];
  if (fs.existsSync(campaignsRoot)) {
    for (const brandEntry of fs.readdirSync(campaignsRoot, { withFileTypes: true })) {
      if (!brandEntry.isDirectory()) continue;
      const bDir = path.join(campaignsRoot, brandEntry.name);
      for (const campEntry of fs.readdirSync(bDir, { withFileTypes: true })) {
        if (!campEntry.isDirectory()) continue;
        const sf = path.join(bDir, campEntry.name, "campaign_state.json");
        if (!fs.existsSync(sf)) continue;
        try {
          const st = JSON.parse(fs.readFileSync(sf, "utf8")) as CampaignState;
          for (const stage of Object.values(st.stages ?? {})) {
            if (typeof (stage as unknown as Record<string, unknown>).rejection_reason === "string") {
              reasons.push(String((stage as unknown as Record<string, unknown>).rejection_reason));
            }
          }
        } catch {
          // ignore
        }
      }
    }
  }
  const uniqueReasons = [...new Set(reasons.map((r) => r.trim()).filter(Boolean))].slice(0, 3);
  if (uniqueReasons.length > 0) {
    proposals.push({
      id: "evo-rule-derived-001",
      layer: "rule",
      title: "由退回紀錄推導禁用詞",
      description: "依既有退件原因自動推導。",
      tenant_id: tenant,
      brand_id: brand,
      status: "proposed",
      banned_words: uniqueReasons,
    });
  }
  return proposals;
}

function loadEvolutionState(
  deps: ApiDeps,
  tenant: string,
  tenantDir: string,
): { proposals: EvolutionProposal[]; raw: unknown; initialized: boolean; container: "array" | "object" } {
  const file = evolutionFile(tenantDir);
  if (fs.existsSync(file)) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      const extracted = extractProposals(raw);
      if (extracted.proposals.length > 0) {
        return {
          proposals: extracted.proposals,
          raw,
          initialized: false,
          container: extracted.container,
        };
      }
    } catch {
      // corrupted; re-initialize below
    }
  }
  const proposals = defaultEvolutions(deps, tenant, tenantDir);
  const raw = { tenant_id: tenant, updated_at: new Date().toISOString(), evolutions: proposals };
  writeJsonAtomic(file, raw);
  return { proposals, raw, initialized: true, container: "object" };
}

function saveEvolutions(
  tenantDir: string,
  tenant: string,
  container: "array" | "object",
  originalRaw: unknown,
  proposals: EvolutionProposal[],
): void {
  const file = evolutionFile(tenantDir);
  if (container === "array") {
    writeJsonAtomic(file, proposals);
    return;
  }
  const base = isPlainObject(originalRaw) ? { ...originalRaw } : {};
  base.tenant_id = base.tenant_id ?? tenant;
  base.updated_at = new Date().toISOString();
  base.evolutions = proposals;
  if ("proposals" in base) base.proposals = proposals;
  writeJsonAtomic(file, base);
}

function actualStageFor(deps: ApiDeps, state: CampaignState, tenantDir: string, owner: string): string | null {
  const keys = Object.keys(state.stages ?? {});
  const exact = keys.find((key) => key === owner || key.startsWith(`${owner}_`));
  if (exact) return exact;
  const preferred = STAGE_OWNER_MAP[owner] ?? [];
  for (const candidate of preferred) {
    if (keys.includes(candidate)) return candidate;
  }
  try {
    const pipeline = loadEffectivePipeline(deps.registryDir, state.pipeline_id, tenantDir);
    const stage = pipeline.stages.find((s) => s.id === owner || s.id.startsWith(`${owner}_`));
    if (stage && keys.includes(stage.id)) return stage.id;
  } catch {
    // ignore
  }
  return null;
}

export function registerGovernanceRoutes(app: Hono, deps: ApiDeps): void {
  app.post("/api/campaigns/:tenant/:brand/:campId/stages/:stageId/reject-upstream", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brandId = requireParam(c, "brand", "brand");
    const campId = requireParam(c, "campId", "campId");
    const stageId = requireParam(c, "stageId", "stageId");
    const tenantDir = requireTenantDir(deps, tenant);
    const state = readState(deps, tenant, brandId, campId);
    const body = await readJsonBody(c);
    const targetStageId = requireString(
      pickString(body.target_stage_id, body.targetStageId),
      "target_stage_id",
    );
    const safeTarget = assertSafeSlug(targetStageId, "target_stage_id");
    const reason = requireString(body.reason, "reason");
    if (safeTarget === stageId) {
      throw apiError(400, "不可退件給目前關卡本身", "INVALID_BODY");
    }
    if (!state.stages[stageId]) {
      throw apiError(404, `找不到關卡：${stageId}`, "NOT_FOUND");
    }
    if (!state.stages[safeTarget]) {
      throw apiError(404, `找不到目標關卡：${safeTarget}`, "NOT_FOUND");
    }

    let orderIds = Object.keys(state.stages);
    try {
      const pipeline = loadEffectivePipeline(deps.registryDir, state.pipeline_id, tenantDir);
      orderIds = pipeline.stages.map((s) => s.id).filter((id) => state.stages[id]);
    } catch {
      // fallback to state ordering
    }
    const targetIndex = orderIds.indexOf(safeTarget);
    const downstreamIds = targetIndex >= 0 ? orderIds.slice(targetIndex + 1) : [];

    const targetStage = state.stages[safeTarget] as unknown as StageState & Record<string, unknown>;
    const now = new Date().toISOString();
    targetStage.status = "revised";
    targetStage.rejection_reason = reason;
    targetStage.rejected_from = stageId;
    targetStage.rejected_at = now;
    targetStage.gate_history = Array.isArray(targetStage.gate_history) ? targetStage.gate_history : [];
    targetStage.gate_history.push({
      at: now,
      action: "reject_upstream",
      source: "human",
      actor: stageId,
      note: reason,
    });
    const staleStages: string[] = [];
    for (const downstreamId of downstreamIds) {
      const st = state.stages[downstreamId];
      if (!st) continue;
      if (st.status === "pending" || st.status === "skipped" || st.status === "stale") continue;
      st.status = "stale";
      staleStages.push(downstreamId);
    }
    saveState(deps, tenant, brandId, campId, state);
    return c.json({
      ok: true,
      target_stage_id: safeTarget,
      revised_stages: [safeTarget],
      stale_stages: staleStages,
      campaign: state,
      state,
    });
  });

  app.post("/api/campaigns/:tenant/:brand/:campId/funnel/diagnose", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brandId = requireParam(c, "brand", "brand");
    const campId = requireParam(c, "campId", "campId");
    requireTenantDir(deps, tenant);
    const state = readState(deps, tenant, brandId, campId);
    const body = await readJsonBody(c);
    if (!isPlainObject(body.funnel_metrics)) {
      throw apiError(400, "funnel_metrics 必須為物件", "INVALID_BODY");
    }
    const rawMetrics = body.funnel_metrics;
    const metrics = normalizeMetrics(rawMetrics);
    const impressions = parseMetricNumber(rawMetrics.impressions);
    const ctr = percentMetric(parseMetricNumber(rawMetrics.ctr), "ctr");
    const bounce = percentMetric(parseMetricNumber(rawMetrics.bounce_3s), "bounce");
    const scroll = percentMetric(parseMetricNumber(rawMetrics.scroll_depth), "scroll");
    const addToCart = percentMetric(parseMetricNumber(rawMetrics.add_to_cart), "add");
    const checkout = percentMetric(parseMetricNumber(rawMetrics.checkout), "checkout");
    const feedback = pickString(body.feedback_notes);

    const breakpoints: FunnelBreakpoint[] = [];
    const push = (
      metric: string,
      value: number,
      threshold: string,
      owner_stage: FunnelBreakpoint["owner_stage"],
      reason: string,
      recommended_action: string,
    ) => {
      breakpoints.push({ metric, value, threshold, owner_stage, reason, recommended_action });
    };
    if (impressions !== undefined && impressions < 500) {
      push(
        "impressions",
        impressions,
        "< 500",
        "S3",
        "曝光量不足，問題在上游導流與受眾切角，不是素材或轉換關卡。",
        "回到 S3 補強導流切角、受眾與渠道分發，不得先要求重畫素材。",
      );
    }
    if (ctr !== undefined && ctr < 0.8) {
      push(
        "ctr",
        ctr,
        "< 0.8%",
        "S3",
        "點擊率過低，表示受眾／切角與承諾不匹配。",
        "由 S3 重寫 hooks 與分眾訊息，先驗證點擊率再往下游修正。",
      );
    }
    if (bounce !== undefined && bounce > 70) {
      push(
        "bounce_3s",
        bounce,
        "> 70%",
        "S5",
        "3 秒跳出率過高，首屏視覺質感或承諾一致性不足。",
        "先檢查 S5 首屏視覺與 S3 圖文承諾是否一致，製作具體首屏修正 brief。",
      );
    }
    if (scroll !== undefined && scroll < 40) {
      push(
        "scroll_depth",
        scroll,
        "< 40%",
        "S4",
        "捲動深度過低，文案結構與說服節奏未留住讀者。",
        "由 S4 調整開頭鉤子、段落層次與 CTA 節奏。",
      );
    }
    if (addToCart !== undefined && addToCart < 2) {
      push(
        "add_to_cart",
        addToCart,
        "< 2%",
        "S2",
        "加購率過低，產品價值、證據或價格門檻說服不足。",
        "由 S2 補強價值主張、proof_chain 與 SKU 門檻拆解。",
      );
    }
    if (checkout !== undefined && checkout < 30) {
      push(
        "checkout",
        checkout,
        "< 30%",
        "S2",
        "高加購低結帳，運費門檻或結帳體驗造成流失。",
        "由 S2 檢視運費門檻、付款方式與結帳步驟阻礙。",
      );
    }
    const primaryOwner = breakpoints[0]?.owner_stage ?? "S3";
    const now = new Date().toISOString();
    const tickets: CorrectiveTicket[] = breakpoints.map((bp, index) => ({
      ticket_id: `ticket-${bp.owner_stage}-${Date.now().toString(36)}-${index + 1}`,
      stage_id: bp.owner_stage,
      owner_stage: bp.owner_stage,
      metric: bp.metric,
      title: `修正 ${bp.metric} 斷點`,
      reason: bp.reason,
      action: bp.recommended_action,
      status: "open",
      created_at: now,
    }));
    const report: FunnelAttributionReport = {
      report_path: "artifacts/07_funnel_attribution.json",
      generated_at: now,
      summary:
        breakpoints.length > 0
          ? `主要斷點歸因於 ${primaryOwner}：${breakpoints[0].reason}`
          : "未偵測到明顯漏斗斷點，維持目前策略並持續觀察。",
      funnel_metrics: metrics,
      breakpoints,
      primary_owner_stage: primaryOwner,
      corrective_tickets: tickets,
      ...(feedback ? { evidence: [feedback] } : {}),
    };
    validateReport(deps, report);
    const campaignDir = campaignDirOf(deps, tenant, brandId, campId);
    const reportJson = `${JSON.stringify(report, null, 2)}\n`;
    const artifactRel = "artifacts/07_funnel_attribution.json";
    const artifactPath = path.join(campaignDir, artifactRel);
    writeTextAtomic(artifactPath, reportJson);
    // 為相容直接檔名查詢，同步寫入 campaign 根目錄同名檔。
    writeTextAtomic(path.join(campaignDir, "07_funnel_attribution.json"), reportJson);

    const dispatched = body.dispatch_ticket === true || body.dispatch_ticket === "true";
    if (dispatched) {
      const tenantDir = requireTenantDir(deps, tenant);
      for (const ticket of tickets) {
        const actualStage = actualStageFor(deps, state, tenantDir, ticket.owner_stage);
        if (!actualStage) continue;
        const st = state.stages[actualStage] as unknown as StageState & Record<string, unknown>;
        const existing = Array.isArray(st.corrective_tickets)
          ? (st.corrective_tickets as CorrectiveTicket[])
          : [];
        st.corrective_tickets = [...existing, ticket];
        st.needs_attention = true;
        st.needs_processing = true;
        st.needs_handling = true;
      }
      saveState(deps, tenant, brandId, campId, state);
    }
    const response: FunnelDiagnoseResponse = {
      ok: true,
      report,
      artifact_path: artifactRel,
      primary_owner_stage: primaryOwner,
      dispatched,
    };
    return c.json(response);
  });

  app.get("/api/tenants/:tenant/evolutions", (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const tenantDir = requireTenantDir(deps, tenant);
    const loaded = loadEvolutionState(deps, tenant, tenantDir);
    const response: EvolutionsResponse = {
      ok: true,
      tenant,
      evolutions: loaded.proposals,
      proposals: loaded.proposals,
      ...(loaded.initialized ? { initialized: true } : {}),
    };
    return c.json(response);
  });

  app.post("/api/tenants/:tenant/evolutions/:id/adopt", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const id = requireParam(c, "id", "evolution id");
    const tenantDir = requireTenantDir(deps, tenant);
    const loaded = loadEvolutionState(deps, tenant, tenantDir);
    const proposal = loaded.proposals.find((item) => item.id === id);
    if (!proposal) throw apiError(404, `找不到進化提案：${id}`, "NOT_FOUND");
    if (proposal.status === "adopted" || proposal.adopted_at || proposal.applied_at) {
      const response: EvolutionAdoptResponse = {
        ok: true,
        already_applied: true,
        evolution: proposal,
        proposal,
      };
      return c.json(response);
    }
    const payload: Record<string, unknown> = {
      ...proposal,
      ...(isPlainObject(proposal.payload) ? proposal.payload : {}),
      ...(isPlainObject(proposal.proposal) ? proposal.proposal : {}),
      ...(isPlainObject(proposal.data) ? proposal.data : {}),
    };
    const layerRaw = pickString(proposal.layer, payload.layer, payload.type, payload.kind) ?? "";
    const layer = layerRaw === "strategy" || layerRaw === "weight" ? "strategy_weight" : layerRaw;
    const brands = tenantBrands(deps, tenantDir);
    const brandId = pickString(payload.brand_id, payload.brand, proposal.brand_id) ?? brands[0] ?? "";
    const applied: Record<string, unknown> = {};

    if (layer === "rule") {
      if (!brandId) throw apiError(400, "找不到可套用規則的品牌", "INVALID_BODY");
      const brandDir = path.join(tenantDir, "brands", brandId);
      if (!fs.existsSync(path.join(brandDir, "brand.yaml"))) {
        throw apiError(404, `找不到品牌：${brandId}`, "NOT_FOUND");
      }
      const rulePayload = isPlainObject(payload.rule) ? payload.rule : {};
      const words = [
        ...stringArray(payload.banned_words),
        ...stringArray(payload.add_banned_words),
        ...stringArray(payload.words),
        ...stringArray(payload.terms),
        ...stringArray(rulePayload.banned_words),
        ...stringArray(rulePayload.add_banned_words),
        ...stringArray(rulePayload.words),
      ];
      const blocked = [
        ...stringArray(payload.blocked_channels),
        ...stringArray(payload.add_blocked_channels),
        ...stringArray(rulePayload.blocked_channels),
      ];
      if (words.length === 0 && blocked.length === 0) {
        throw apiError(400, "rule 提案未提供 banned_words 或 blocked_channels", "INVALID_BODY");
      }
      const gatePath = path.join(brandDir, "gate-rules.yaml");
      const rawGate = fs.existsSync(gatePath) ? fs.readFileSync(gatePath, "utf8") : "# 品牌紅線\n";
      const parsed = parseYaml(rawGate) as Record<string, unknown> | null;
      const currentWords = isPlainObject(parsed) ? stringArray(parsed.banned_words) : [];
      const currentBlocked = isPlainObject(parsed) ? stringArray(parsed.blocked_channels) : [];
      const mergedWords = [...new Set([...currentWords, ...words])];
      const mergedBlocked = [...new Set([...currentBlocked, ...blocked])];
      const nextRaw = updateYamlPreservingComments(rawGate, (doc) => {
        if (words.length > 0) doc.set("banned_words", mergedWords);
        if (blocked.length > 0) doc.set("blocked_channels", mergedBlocked);
      });
      writeTextAtomic(gatePath, nextRaw);
      applied.file = `brands/${brandId}/gate-rules.yaml`;
      applied.brand_id = brandId;
      applied.added_words = words;
      applied.added_blocked_channels = blocked;
      applied.sha256 = sha256Text(nextRaw);
    } else if (layer === "skill") {
      const rawSlug = pickString(payload.slug, payload.skill_slug, payload.name, payload.title) ?? proposal.id;
      const slug = rawSlug
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "");
      if (!slug || slug.includes("..")) {
        throw apiError(400, `skill slug 不合法：${rawSlug}`, "INVALID_PARAM");
      }
      const content =
        pickString(payload.skill_md, payload.content, payload.markdown, payload.body) ??
        `---\nname: ${slug}\ndescription: ${pickString(payload.description, payload.title) ?? slug}\n---\n\n# ${pickString(payload.title, payload.name) ?? slug}\n\n依租戶進化提案建立。\n`;
      const skillDir = path.join(tenantDir, "overrides", "skills", slug);
      const skillFile = path.join(skillDir, "SKILL.md");
      writeTextAtomic(skillFile, `${content.replace(/\s+$/, "")}\n`);
      applied.file = `overrides/skills/${slug}/SKILL.md`;
      applied.slug = slug;
      const roleRaw = pickString(
        payload.role_id,
        payload.role_ref,
        payload.role,
        payload.mount_role,
        payload.mount_to_role,
        payload.mount_to,
        payload.mount,
      );
      if (roleRaw) {
        const roleRef = validateRoleRef(roleRaw, "role_id");
        const profileInfo = (() => {
          try {
            loadEffectiveRoleProfile(deps.registryDir, roleRef, tenantDir);
            return true;
          } catch {
            throw apiError(404, `找不到角色：${roleRef}`, "NOT_FOUND");
          }
        })();
        if (profileInfo) {
          const paths = resolveRolePaths(deps.registryDir, roleRef, tenantDir);
          const baseExists = fs.existsSync(paths.baseProfilePath);
          const customProfile = paths.overrideRoleDir
            ? path.join(paths.overrideRoleDir, "profile.yaml")
            : null;
          const target = !baseExists && customProfile && fs.existsSync(customProfile)
            ? customProfile
            : paths.overrideProfilePath!;
          const rawProfile = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : `# 租戶角色覆寫（${roleRef}）\n`;
          const parsedProfile = parseYaml(rawProfile) as Record<string, unknown> | null;
          const existingAdd = isPlainObject(parsedProfile) ? stringArray(parsedProfile.skills_add) : [];
          const nextAdd = [...new Set([...existingAdd, slug])];
          const nextRaw = updateYamlPreservingComments(rawProfile, (doc) => {
            doc.set("skills_add", nextAdd);
          });
          writeTextAtomic(target, nextRaw);
          applied.mounted_role = roleRef;
          applied.role_profile = path.relative(tenantDir, target);
        }
      }
    } else if (layer === "strategy_weight" || layer === "strategy") {
      if (!brandId) throw apiError(400, "找不到可套用權重的品牌", "INVALID_BODY");
      const brandDir = path.join(tenantDir, "brands", brandId);
      if (!fs.existsSync(path.join(brandDir, "brand.yaml"))) {
        throw apiError(404, `找不到品牌：${brandId}`, "NOT_FOUND");
      }
      const weightPath = path.join(brandDir, "strategy_weights.json");
      let current: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(fs.readFileSync(weightPath, "utf8")) as unknown;
        if (isPlainObject(parsed)) current = parsed;
      } catch {
        current = {};
      }
      const axes: Record<string, number> = isPlainObject(current.axes)
        ? { ...(current.axes as Record<string, number>) }
        : {};
      const channels: Record<string, unknown> = isPlainObject(current.channels)
        ? { ...(current.channels as Record<string, unknown>) }
        : {};
      const patchAxes = (obj: unknown): void => {
        if (!isPlainObject(obj)) return;
        for (const [key, value] of Object.entries(obj)) {
          const n = typeof value === "number" ? value : Number(value);
          if (Number.isFinite(n)) axes[key] = n;
        }
      };
      patchAxes(payload.axes);
      patchAxes(payload.weights);
      patchAxes(payload.strategy_weights);
      if (isPlainObject(payload.weights) && isPlainObject(payload.weights.axes)) {
        patchAxes(payload.weights.axes);
      }
      if (isPlainObject(payload.strategy_weight) && isPlainObject(payload.strategy_weight.axes)) {
        patchAxes(payload.strategy_weight.axes);
      }
      if (isPlainObject(payload.strategy_weight)) {
        if (typeof payload.strategy_weight.axis === "string") {
          const n = Number(payload.strategy_weight.weight ?? payload.strategy_weight.value);
          if (Number.isFinite(n)) axes[payload.strategy_weight.axis] = n;
        } else {
          patchAxes(payload.strategy_weight);
        }
      }
      if (typeof payload.axis === "string") {
        const n = Number(payload.weight ?? payload.value);
        if (Number.isFinite(n)) axes[payload.axis] = n;
      }
      if (isPlainObject(payload.delta)) {
        for (const [key, value] of Object.entries(payload.delta)) {
          const n = Number(value);
          if (Number.isFinite(n)) axes[key] = Math.round(((axes[key] ?? 0) + n) * 10000) / 10000;
        }
      }
      if (isPlainObject(payload.channels)) {
        Object.assign(channels, payload.channels);
      }
      const next = {
        ...current,
        brand_id: current.brand_id ?? brandId,
        updated_at: new Date().toISOString().slice(0, 10),
        axes,
        channels,
      };
      writeJsonAtomic(weightPath, next);
      applied.file = `brands/${brandId}/strategy_weights.json`;
      applied.brand_id = brandId;
      applied.axes = axes;
    } else {
      throw apiError(400, `不支援的進化層級：${layerRaw}`, "INVALID_BODY");
    }

    const now = new Date().toISOString();
    proposal.status = "adopted";
    proposal.adopted_at = now;
    proposal.applied = applied;
    saveEvolutions(tenantDir, tenant, loaded.container, loaded.raw, loaded.proposals);
    const response: EvolutionAdoptResponse = {
      ok: true,
      already_applied: false,
      evolution: proposal,
      proposal,
      applied,
    };
    return c.json(response);
  });
}
