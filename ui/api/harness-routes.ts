import fs from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import { parse as parseYaml } from "yaml";
import type { ApiDeps, HarnessResponder } from "./deps";
import {
  apiError,
  isPlainObject,
  pickString,
  readJsonBody,
  requireBrandDir,
  requireString,
  requireTenantDir,
  stringArray,
  validateRoleRef,
  writeJsonAtomic,
  writeTextAtomic,
} from "./utils";
import {
  loadEffectivePipeline,
  loadEffectiveRoleOverlay,
  loadEffectiveRoleProfile,
  resolveRolePaths,
} from "../../core/engine/override-resolver";
import { ConflictError, updateYamlPreservingComments } from "../../core/runtime/yaml-guard";
import { resolveEffectiveHarness } from "../../core/runtime/harness-assembler";
import { runDeterministicGate, type GateResult } from "../../core/gates/deterministic-gate";
import type { CampaignState } from "../../core/engine/state-machine";
import type {
  HarnessApplyResponse,
  HarnessChatResponse,
  HarnessProposal,
  HarnessSnapshot,
} from "../../shared/types";

export type { HarnessResponder } from "./deps";

// Legacy v1 guard：/api/harness/chat 回應過的 proposal 才可由 /api/harness/apply 套用；
// client 不能自行捏造 proposal 繞過 v2 Router。v2+Router 是安全保證的唯一路徑。
const issuedLegacyProposals = new Set<string>();

function stableLegacyValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stableLegacyValue(item));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const next = value[key];
      if (next !== undefined) out[key] = stableLegacyValue(next);
    }
    return out;
  }
  return value;
}

function legacyProposalKey(
  tenant: string,
  brand: string,
  campId: string | null,
  proposal: unknown,
): string {
  // 必須是 server 曾核發的同一份 canonical proposal（含 payload／role／target），不可只比 kind。
  const canonical = stableLegacyValue(proposal);
  return `${tenant}|${brand}|${campId ?? "-"}|${JSON.stringify(canonical)}`;
}

function rememberLegacyProposal(
  tenant: string,
  brand: string,
  campId: string | null,
  proposal: unknown,
): void {
  if (!isPlainObject(proposal)) return;
  issuedLegacyProposals.add(legacyProposalKey(tenant, brand, campId, proposal));
}

function requireLegacyProposalIssued(
  tenant: string,
  brand: string,
  campId: string | null,
  proposal: unknown,
): void {
  if (!issuedLegacyProposals.has(legacyProposalKey(tenant, brand, campId, proposal))) {
    throw apiError(
      409,
      "legacy v1 不再接受 client 直接送 proposal；請先呼叫 /api/harness/chat 取得 proposal，或改用 v2 Router",
      "LEGACY_PROPOSAL_NOT_ISSUED",
    );
  }
}

function campaignDirOf(deps: ApiDeps, tenant: string, brandId: string, campId: string): string {
  return path.join(deps.tenantsRoot, tenant, "campaigns", brandId, campId);
}

function campaignStatePath(deps: ApiDeps, tenant: string, brandId: string, campId: string): string {
  return path.join(campaignDirOf(deps, tenant, brandId, campId), "campaign_state.json");
}

function readCampaignState(deps: ApiDeps, tenant: string, brandId: string, campId: string): CampaignState {
  const file = campaignStatePath(deps, tenant, brandId, campId);
  if (!fs.existsSync(file)) {
    throw apiError(404, `找不到 campaign：${tenant}/${brandId}/${campId}`, "NOT_FOUND");
  }
  return JSON.parse(fs.readFileSync(file, "utf8")) as CampaignState;
}

function saveCampaignState(
  deps: ApiDeps,
  tenant: string,
  brandId: string,
  campId: string,
  state: CampaignState,
): void {
  state.updated_at = new Date().toISOString();
  writeJsonAtomic(campaignStatePath(deps, tenant, brandId, campId), state);
}

function readJsonIfExists(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readYamlIfExists(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = parseYaml(fs.readFileSync(filePath, "utf8")) as unknown;
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** 品牌鎖定事實（brand.yaml + campaign artifacts），v1/v2 snapshot 共用。 */
export function collectLockedTruths(
  deps: ApiDeps,
  input: { tenant: string; brand: string; brandDir: string; campId?: string },
): string[] {
  const brand = readYamlIfExists(path.join(input.brandDir, "brand.yaml"));
  const lockedTruths: string[] = [];
  const pushTruth = (value: string | undefined) => {
    if (!value) return;
    const text = value
      .replace(/\*\*/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) return;
    if (text === "{}" || text === "[]" || text === "null" || text === "undefined") return;
    if (/^[^：:]+[:：]\s*(?:\{\}|\[\]|null|undefined)$/.test(text)) return;
    if (!lockedTruths.includes(text)) lockedTruths.push(text);
  };
  pushTruth(`品牌：${pickString(brand.display_name, brand.name, input.brand) ?? input.brand}`);
  pushTruth(brand.base_url ? `官網：${String(brand.base_url)}` : undefined);
  if (brand.owner_scale_goal) pushTruth(`規模目標：${String(brand.owner_scale_goal)}`);
  if (brand.mode) pushTruth(`品牌模式：${String(brand.mode)}`);
  if (brand.entity_rules && isPlainObject(brand.entity_rules)) {
    const canonical = pickString(
      brand.entity_rules.canonical_zh,
      brand.entity_rules.canonical_en,
      brand.entity_rules.display_name,
      brand.entity_rules.organization_name,
    );
    if (canonical) pushTruth(`品牌正式名稱：${canonical}`);
  }
  if (input.campId) {
    try {
      const campaignDir = campaignDirOf(deps, input.tenant, input.brand, input.campId);
      const positioning = readJsonIfExists(path.join(campaignDir, "artifacts", "02b_positioning.json"));
      pushTruth(pickString(positioning.target_segment) ? `目標客群：${String(positioning.target_segment)}` : undefined);
      pushTruth(
        pickString(positioning.positioning_statement)
          ? `定位主張：${String(positioning.positioning_statement)}`
          : undefined,
      );
      if (Array.isArray(positioning.top_objections)) {
        for (const item of positioning.top_objections.slice(0, 5)) {
          if (isPlainObject(item)) {
            pushTruth(pickString(item.objection) ? `已知抗拒點：${String(item.objection)}` : undefined);
          } else if (typeof item === "string") {
            pushTruth(`已知抗拒點：${item}`);
          }
        }
      } else if (typeof positioning.top_objections === "string") {
        pushTruth(`已知抗拒點：${positioning.top_objections}`);
      }
      const macro = readJsonIfExists(path.join(campaignDir, "artifacts", "02a_macro_market.json"));
      if (macro.mental_gap !== undefined) {
        const gapText =
          typeof macro.mental_gap === "string" ? macro.mental_gap : JSON.stringify(macro.mental_gap);
        if (gapText && gapText !== "{}" && gapText !== "[]") {
          pushTruth(`競品心智空缺：${gapText}`);
        }
      }
      const plan = readJsonIfExists(path.join(campaignDir, "artifacts", "03_campaign_plan.json"));
      if (plan.creative_brief !== undefined) {
        const briefText =
          typeof plan.creative_brief === "string"
            ? plan.creative_brief
            : JSON.stringify(plan.creative_brief);
        if (briefText && briefText !== "{}" && briefText !== "[]") {
          pushTruth(`既有創意簡報：${briefText}`);
        }
      }
    } catch {
      // ignore missing campaign artifacts
    }
  }
  if (lockedTruths.length === 0) {
    pushTruth(`租戶：${input.tenant}`);
    pushTruth(`品牌：${input.brand}`);
  }
  return lockedTruths;
}

/** 硬邊界（gate-rules + 角色 output_rules），v1/v2 snapshot 共用。 */
export function collectHardBoundaries(
  brandDir: string,
  profile: Record<string, unknown>,
): string[] {
  const gateRules = readYamlIfExists(path.join(brandDir, "gate-rules.yaml"));
  const brand = readYamlIfExists(path.join(brandDir, "brand.yaml"));
  const hardBoundaries: string[] = [];
  const banned = stringArray(gateRules.banned_words);
  if (banned.length > 0) hardBoundaries.push(`禁用詞：${banned.join("、")}`);
  const zeroTolerance = [
    ...stringArray(gateRules.zero_tolerance_terms),
    ...(isPlainObject(brand.entity_rules) ? stringArray(brand.entity_rules.zero_tolerance_terms) : []),
  ];
  if (zeroTolerance.length > 0) hardBoundaries.push(`零容忍詞：${[...new Set(zeroTolerance)].join("、")}`);
  const blockedChannels = stringArray(gateRules.blocked_channels);
  if (blockedChannels.length > 0) hardBoundaries.push(`禁發渠道：${blockedChannels.join("、")}`);
  const outputRules = isPlainObject(profile.output_rules) ? profile.output_rules : {};
  const forbiddenTools = stringArray(outputRules.forbidden_tools);
  if (forbiddenTools.length > 0) hardBoundaries.push(`禁止工具：${forbiddenTools.join("、")}`);
  if (hardBoundaries.length === 0) hardBoundaries.push("不得捏造未查證事實或對外承諾");
  return hardBoundaries;
}

function resolveHarnessRole(
  deps: ApiDeps,
  tenantDir: string,
  input: {
    roleId?: string;
    campId?: string;
    stageId?: string;
    tenant: string;
    brand: string;
  },
): string {
  if (input.roleId) return validateRoleRef(input.roleId, "roleId");
  if (input.campId) {
    try {
      const state = readCampaignState(deps, input.tenant, input.brand, input.campId);
      if (input.stageId && state.stages?.[input.stageId]?.role) {
        return String((state.stages[input.stageId] as unknown as Record<string, unknown>).role);
      }
      if (input.stageId) {
        const pipeline = loadEffectivePipeline(deps.registryDir, state.pipeline_id, tenantDir);
        const def = pipeline.stages.find((s) => s.id === input.stageId);
        if (def?.role) return def.role;
      }
    } catch {
      // fall through to default
    }
  }
  return "strategist";
}

export function assembleHarnessSnapshot(
  deps: ApiDeps,
  input: {
    tenant: string;
    brand: string;
    campId?: string;
    stageId?: string;
    roleId?: string;
  },
): HarnessSnapshot {
  const tenantDir = requireTenantDir(deps, input.tenant);
  const brandDir = requireBrandDir(deps, input.tenant, input.brand);
  const roleId = resolveHarnessRole(deps, tenantDir, input);
  let profile: Record<string, unknown> = {};
  try {
    const result = loadEffectiveRoleProfile(deps.registryDir, roleId, tenantDir);
    profile = result.profile as unknown as Record<string, unknown>;
  } catch {
    // fallback minimal role snapshot if role unavailable
  }
  const roleName =
    pickString(profile.display_name, profile.name, profile.id) ?? roleId;
  const modelAlias = pickString(profile.default_model_alias, profile.model_alias) ?? "balanced";
  const activeSkills = stringArray(profile.skills);
  const lockedTruths = collectLockedTruths(deps, {
    tenant: input.tenant,
    brand: input.brand,
    brandDir,
    campId: input.campId,
  });
  {
    const overlay = (() => {
      try {
        return loadEffectiveRoleOverlay(deps.registryDir, roleId, tenantDir).overlay;
      } catch {
        return "";
      }
    })();
    if (overlay) {
      const firstMeaningful = overlay
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line && !line.startsWith("#") && !line.startsWith("---"));
      if (firstMeaningful && !lockedTruths.includes(`角色準則：${firstMeaningful.slice(0, 160)}`)) {
        lockedTruths.push(`角色準則：${firstMeaningful.slice(0, 160)}`);
      }
    }
  }
  const hardBoundaries = collectHardBoundaries(brandDir, profile);

  let activeHarnessPreset = "full-agency-studio";
  let harnessScope: "engine" | "tenant" | "brand" | "campaign" = "engine";
  let enabledCapabilities: string[] = [];
  try {
    const effective = resolveEffectiveHarness(deps.registryDir, tenantDir, brandDir);
    activeHarnessPreset = effective.preset_id;
    harnessScope = effective.source_scope;
    enabledCapabilities = Object.entries(effective.capabilities)
      .filter(([, enabled]) => enabled === true)
      .map(([id]) => id);
  } catch {
    // harness 設定無效時不阻擋既有 harness 快照
  }
  return {
    role_id: roleId,
    role_name: roleName,
    model_alias: modelAlias,
    locked_truths: lockedTruths,
    active_skills: activeSkills,
    hard_boundaries: hardBoundaries,
    active_harness_preset: activeHarnessPreset,
    harness_scope: harnessScope,
    enabled_capabilities: enabledCapabilities,
  };
}

function guardProposal(
  deps: ApiDeps,
  tenant: string,
  brand: string,
  input: {
    message: string;
    harness: HarnessSnapshot;
    campId?: string;
    stageId?: string;
    roleId?: string;
  },
): { reply: string; guard?: boolean; proposal?: HarnessProposal } {
  const message = input.message;
  const trimmed = message.trim();

  if (/改圖|重畫|重做圖|換圖/.test(trimmed) || (/沒流量|沒有流量|流量.{0,4}(差|低|少|沒|不足)|沒曝光|沒有人看|無人看/.test(trimmed) && /畫|圖|素材|視覺/.test(trimmed))) {
    return {
      guard: true,
      reply:
        "先別急著重畫素材：若曝光或流量不足，問題多半在上游導流與受眾切角。已阻擋把問題錯怪到視覺下游，並提議回到 S3 補強導流切角。",
      proposal: {
        kind: "route_s3_traffic",
        title: "S3 導流補強",
        description: "流量不足時先補強上游受眾與切角，不得以重畫素材替代導流。",
        stage_id: "S3",
        hook: `針對目前受眾重寫一組導流切角：${trimmed.slice(0, 80)}`,
        reason: trimmed,
      },
    };
  }
  if (/高級一點|質感好一點|高級感|更有質感|質感提升|大氣一點|再高級|高級|質感/.test(trimmed)) {
    return {
      guard: true,
      reply:
        "「高級一點」是模糊指令，已轉成可驗收的創意簡報：固定字數、留白比例、字體層級與定價質感規範，避免每人各自猜測。",
      proposal: {
        kind: "normalize_creative_brief",
        title: "正規化創意簡報",
        description: "將模糊的質感要求轉為具體可驗收規範。",
        stage_id: "S2",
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
        normalized_brief: {
          whitespace: ">= 35%",
          headline_chars: "10-16",
          body_chars: "80-160",
          pricing_tone: "定價質感：價值錨定、避免折扣感",
        },
      },
    };
  }
  if (/競品|聯名|99\s*元|99元|市場位移|市場缺口|對手/.test(trimmed)) {
    return {
      reply: "已辨識為競品／市場位移情報，建議回填 S1 市場總監的競品心智空缺，供後續定位使用。",
      proposal: {
        kind: "backfill_market_gap",
        title: "回填競品心智空缺",
        description: trimmed.slice(0, 200),
        stage_id: "S1",
        mental_gap: trimmed,
      },
    };
  }
  if (/買單觸發|觸發句|哪一句實話|點頭|決定試用/.test(trimmed)) {
    return {
      reply: "已辨識為買單觸發句情報，建議回填 S1B 定位的 top_objections（買單理由與抗拒拆彈）與情報庫。",
      proposal: {
        kind: "backfill_pain_stakes",
        title: "回填買單觸發句至 S1B",
        description: trimmed.slice(0, 200),
        stage_id: "S1B",
        field: "top_objections",
        top_objections: [
          {
            objection: trimmed,
            response: "以此買單觸發句作為後續文案與銷售頁的具體對比素材。",
            source: "harness",
          },
        ],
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
    const entry = {
      loss_type: "機會與信任成本",
      what_user_loses: trimmed,
      concrete_consequence: trimmed,
      real_stakes_line: trimmed,
    };
    return {
      reply: "已辨識為不解決的代價情報，建議回填 S1B 定位的 cost_of_inaction 與情報庫。",
      proposal: {
        kind: "backfill_pain_stakes",
        title: "回填不解決的代價至 S1B",
        description: trimmed.slice(0, 200),
        stage_id: "S1B",
        field: "cost_of_inaction",
        cost_of_inaction: [entry],
        entries: [entry],
      },
    };
  }
  if (/真實痛點場景|痛點瞬間|痛點場景|卡住|浪費時間|後悔|工作或生活瞬間/.test(trimmed)) {
    const entry = {
      scene_id: `scene_${Date.now()}`,
      trigger_moment: trimmed,
      friction: trimmed,
      emotional_pain: trimmed,
      evidence_basis: "harness_intel",
    };
    return {
      reply: "已辨識為真實痛點場景情報，建議回填 S1B 定位的 trigger_scenes 與情報庫。",
      proposal: {
        kind: "backfill_pain_stakes",
        title: "回填真實痛點場景至 S1B",
        description: trimmed.slice(0, 200),
        stage_id: "S1B",
        field: "trigger_scenes",
        trigger_scenes: [entry],
        entries: [entry],
      },
    };
  }
  if (/抗拒|異議|阻力|太貴|不會用|不知道怎麼|私訊|擔心|不敢|疑慮/.test(trimmed)) {
    return {
      reply: "已辨識為客戶抗拒／私訊阻力，建議回填 S2 抗拒點與拆彈邏輯。",
      proposal: {
        kind: "backfill_objection",
        title: "回填客戶抗拒點",
        description: trimmed.slice(0, 200),
        stage_id: "S2",
        objection: trimmed,
        response: "在產品頁與文案前置具體拆彈證據，降低購買門檻。",
      },
    };
  }
  if (/技能|SKILL|skill/.test(trimmed)) {
    return {
      reply: "已辨識為建立技能指令，建議將此流程寫入租戶技能覆寫並掛載到角色。",
      proposal: {
        kind: "install_skill",
        title: "建立租戶技能",
        description: trimmed.slice(0, 200),
        slug: "scoped-ai-skill",
        role_id: input.harness.role_id,
        skill_md: `---\nname: scoped-ai-skill\ndescription: ${trimmed.slice(0, 120)}\n---\n\n# 租戶技能\n\n${trimmed}\n`,
      },
    };
  }
  if (/改寫|文案|改文案/.test(trimmed)) {
    const colonIndexes = [trimmed.indexOf("："), trimmed.indexOf(":")].filter((idx) => idx >= 0);
    const colonIndex = colonIndexes.length > 0 ? Math.min(...colonIndexes) : -1;
    const content =
      colonIndex >= 0 && trimmed.slice(colonIndex + 1).trim()
        ? trimmed.slice(colonIndex + 1).trim()
        : trimmed;
    let draftPath = "drafts/copy_main.md";
    if (input.campId) {
      try {
        const state = readCampaignState(deps, tenant, brand, input.campId);
        const s3 = state.stages?.["S3_COPY"] as unknown as Record<string, unknown> | undefined;
        const outputs = Array.isArray(s3?.output_paths)
          ? (s3!.output_paths as unknown[]).filter(
              (item): item is string => typeof item === "string" && item.startsWith("drafts/") && item.endsWith(".md"),
            )
          : [];
        if (outputs.length === 1) draftPath = outputs[0];
      } catch {
        // keep default
      }
    }
    return {
      reply: "已辨識為文案改寫指令；送出前會先跑 Gate 1A，命中禁用詞或紅線就阻擋且不覆寫。",
      proposal: {
        kind: "update_s4_copy",
        title: "更新文案草稿",
        description: trimmed.slice(0, 200),
        stage_id: "S3",
        draft_path: draftPath,
        content,
      },
    };
  }
  return {
    reply: `已收到 ${input.harness.role_name}（${input.harness.role_id}）的 ${input.message.length > 0 ? "需求" : "訊息"}；目前沒有可執行提案，請補充具體目標或數據。`,
  };
}


export function appendIntelBank(
  campaignDir: string,
  entry: Record<string, unknown>,
): void {
  const file = path.join(campaignDir, "intel_bank.json");
  let data: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      if (isPlainObject(raw)) data = raw;
      else if (Array.isArray(raw)) data = { entries: raw };
    } catch {
      data = {};
    }
  }
  const entries = Array.isArray(data.entries) ? [...(data.entries as unknown[])] : [];
  entries.push({ ...entry, added_at: new Date().toISOString(), source: "harness" });
  writeJsonAtomic(file, {
    ...data,
    updated_at: new Date().toISOString(),
    entries,
  });
}

export function upsertRoleSkill(
  deps: ApiDeps,
  tenantDir: string,
  roleRaw: string,
  skillSlug: string,
): { roleRef: string; target: string } {
  const roleRef = validateRoleRef(roleRaw, "role_id");
  try {
    loadEffectiveRoleProfile(deps.registryDir, roleRef, tenantDir);
  } catch {
    throw apiError(404, `找不到角色：${roleRef}`, "NOT_FOUND");
  }
  const paths = resolveRolePaths(deps.registryDir, roleRef, tenantDir);
  const baseExists = fs.existsSync(paths.baseProfilePath);
  const customProfile = paths.overrideRoleDir ? path.join(paths.overrideRoleDir, "profile.yaml") : null;
  const target =
    !baseExists && customProfile && fs.existsSync(customProfile)
      ? customProfile
      : paths.overrideProfilePath!;
  const raw = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : `# 租戶角色覆寫（${roleRef}）\n`;
  const parsed = parseYaml(raw) as Record<string, unknown> | null;
  const currentAdd = isPlainObject(parsed) ? stringArray(parsed.skills_add) : [];
  const nextAdd = [...new Set([...currentAdd, skillSlug])];
  const nextRaw = updateYamlPreservingComments(raw, (doc) => {
    doc.set("skills_add", nextAdd);
  });
  writeTextAtomic(target, nextRaw);
  return { roleRef, target };
}

export function safeSkillSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug || slug.includes("..")) {
    throw apiError(400, `skill slug 不合法：${raw}`, "INVALID_PARAM");
  }
  return slug;
}

export function registerHarnessRoutes(app: Hono, deps: ApiDeps): void {
  app.post("/api/harness/chat", async (c) => {
    const body = await readJsonBody(c);
    const tenant = requireString(body.tenant, "tenant");
    const brand = requireString(body.brand, "brand");
    const mode = pickString(body.mode) ?? "intel";
    const message = requireString(body.message, "message");
    const campId = pickString(body.campId, body.campaignId);
    const stageId = pickString(body.stageId, body.stage_id);
    const roleId = pickString(body.roleId, body.role_id);
    requireTenantDir(deps, tenant);
    requireBrandDir(deps, tenant, brand);
    if (campId) {
      readCampaignState(deps, tenant, brand, campId);
    }
    const harness = assembleHarnessSnapshot(deps, {
      tenant,
      brand,
      campId,
      stageId,
      roleId,
    });

    if (deps.harnessResponder) {
      const responderInput = {
        ...body,
        tenant,
        tenantId: tenant,
        brand,
        brandId: brand,
        campId,
        campaignId: campId,
        stageId,
        stage_id: stageId,
        roleId: harness.role_id,
        role_id: harness.role_id,
        mode,
        message,
        harness,
      };
      const responded = await deps.harnessResponder(responderInput);
      if (typeof responded === "string") {
        return c.json({ ok: true, harness, reply: responded });
      }
      const record = isPlainObject(responded) ? responded : {};
      const response: HarnessChatResponse = {
        ...record,
        ok: record.ok === undefined ? true : Boolean(record.ok),
        harness: isPlainObject(record.harness)
          ? ({ ...harness, ...record.harness } as HarnessSnapshot)
          : harness,
        reply:
          pickString(record.reply, record.message, record.text) ??
          "（harness responder 未回傳文字）",
      };
      if (isPlainObject(response.proposal)) {
        rememberLegacyProposal(tenant, brand, campId ?? null, response.proposal);
      }
      return c.json(response);
    }

    const decided = guardProposal(deps, tenant, brand, {
      message,
      harness,
      campId,
      stageId,
      roleId,
    });
    const response: HarnessChatResponse = {
      ok: true,
      harness,
      reply: decided.reply,
      ...(decided.guard ? { guard: true } : {}),
      ...(decided.proposal ? { proposal: decided.proposal } : {}),
    };
    if (decided.proposal) {
      rememberLegacyProposal(tenant, brand, campId ?? null, decided.proposal);
    }
    return c.json(response);
  });

  app.post("/api/harness/apply", async (c) => {
    const body = await readJsonBody(c);
    const tenant = requireString(body.tenant, "tenant");
    const brand = requireString(body.brand, "brand");
    const campId = pickString(body.campId, body.campaignId);
    if (!isPlainObject(body.proposal)) {
      throw apiError(400, "proposal 必須為物件", "INVALID_BODY");
    }
    const proposal = body.proposal as HarnessProposal;
    const kind = requireString(proposal.kind, "proposal.kind");
    const tenantDir = requireTenantDir(deps, tenant);
    requireBrandDir(deps, tenant, brand);
    requireLegacyProposalIssued(tenant, brand, campId ?? null, proposal);
    const brandDir = path.join(tenantDir, "brands", brand);
    let campaignDir: string | null = null;
    let state: CampaignState | null = null;
    if (campId) {
      campaignDir = campaignDirOf(deps, tenant, brand, campId);
      state = readCampaignState(deps, tenant, brand, campId);
    }
    const requireCampaign = (): { campaignDir: string; state: CampaignState; campId: string } => {
      if (!campId || !campaignDir || !state) {
        throw apiError(400, "此 proposal 需要 campId", "INVALID_BODY");
      }
      return { campaignDir, state, campId };
    };

    if (kind === "backfill_pain_stakes") {
      const ctx = requireCampaign();
      const rawField = pickString(proposal.field, proposal.target_field) ?? "";
      const allowedFields = ["trigger_scenes", "cost_of_inaction", "top_objections"] as const;
      if (!allowedFields.includes(rawField as (typeof allowedFields)[number])) {
        throw apiError(400, "backfill_pain_stakes 需要 field：trigger_scenes / cost_of_inaction / top_objections", "INVALID_BODY");
      }
      const field = rawField as (typeof allowedFields)[number];
      const rawPayload = proposal[field] ?? proposal.entries ?? proposal.items ?? proposal.entry;
      const entries: unknown[] = Array.isArray(rawPayload)
        ? rawPayload.filter((item) => isPlainObject(item) || typeof item === "string")
        : isPlainObject(rawPayload) || typeof rawPayload === "string"
          ? [rawPayload]
          : [];
      if (entries.length === 0) {
        throw apiError(400, `缺少 ${field} 條目`, "INVALID_BODY");
      }
      const artPath = path.join(ctx.campaignDir, "artifacts", "02b_positioning.json");
      const artifactExists = fs.existsSync(artPath);
      const artifact = readJsonIfExists(artPath);
      const existing = artifact[field];
      let next: unknown[];
      if (Array.isArray(existing)) {
        next = [...existing];
      } else if (isPlainObject(existing)) {
        next = [existing];
      } else if (typeof existing === "string" && existing.trim()) {
        next = [existing];
      } else {
        next = [];
      }
      const keyOf = (item: unknown): string =>
        isPlainObject(item)
          ? String(item.scene_id ?? item.loss_type ?? item.objection ?? JSON.stringify(item))
          : String(item);
      const seen = new Set(next.map(keyOf));
      for (const entry of entries) {
        const key = keyOf(entry);
        if (!seen.has(key)) {
          next.push(entry);
          seen.add(key);
        }
      }
      if (!artifactExists) {
        fs.mkdirSync(path.dirname(artPath), { recursive: true });
      }
      artifact[field] = next;
      writeJsonAtomic(artPath, artifact);
      appendIntelBank(ctx.campaignDir, {
        kind: "pain_stakes",
        field,
        entries,
        artifact: "artifacts/02b_positioning.json",
      });
      const response: HarnessApplyResponse = {
        ok: true,
        kind,
        applied: true,
        result: {
          file: "artifacts/02b_positioning.json",
          ...(artifactExists ? {} : { artifact_created: true, note: "02b_positioning.json 原先不存在，已安全建立並寫入條目" }),
          field,
          [field]: next,
          intel_bank: "intel_bank.json",
        },
      };
      return c.json(response);
    }

    if (kind === "backfill_objection") {
      const ctx = requireCampaign();
      const artPath = path.join(ctx.campaignDir, "artifacts", "02b_positioning.json");
      const artifact = readJsonIfExists(artPath);
      const objectionText =
        pickString(
          proposal.objection,
          proposal.customer_objection,
          proposal.text,
          proposal.message,
          proposal.description,
        ) ?? "客戶抗拒點";
      const responseText =
        pickString(proposal.response, proposal.rebuttal, proposal.answer, proposal.logic) ??
        "以具體證據與門檻拆解降低阻力。";
      const newItems = Array.isArray(proposal.top_objections)
        ? (proposal.top_objections as unknown[]).filter((item) => isPlainObject(item) || typeof item === "string")
        : [{ objection: objectionText, response: responseText, source: "harness" }];
      const existing = artifact.top_objections;
      let nextTop: unknown[];
      if (Array.isArray(existing)) {
        nextTop = [...existing];
      } else if (isPlainObject(existing)) {
        nextTop = [existing];
      } else if (typeof existing === "string" && existing.trim()) {
        nextTop = [existing];
      } else {
        nextTop = [];
      }
      const keyOf = (item: unknown): string =>
        isPlainObject(item)
          ? String(item.objection ?? item.point ?? JSON.stringify(item))
          : String(item);
      const existingKeys = new Set(nextTop.map(keyOf));
      for (const item of newItems) {
        if (!existingKeys.has(keyOf(item))) {
          nextTop.push(item);
          existingKeys.add(keyOf(item));
        }
      }
      artifact.top_objections = nextTop;
      writeJsonAtomic(artPath, artifact);
      appendIntelBank(ctx.campaignDir, {
        kind: "objection",
        objection: objectionText,
        response: responseText,
        artifact: "artifacts/02b_positioning.json",
      });
      const response: HarnessApplyResponse = {
        ok: true,
        kind,
        applied: true,
        result: {
          file: "artifacts/02b_positioning.json",
          top_objections: nextTop,
          intel_bank: "intel_bank.json",
        },
      };
      return c.json(response);
    }

    if (kind === "backfill_market_gap") {
      const ctx = requireCampaign();
      const artPath = path.join(ctx.campaignDir, "artifacts", "02a_macro_market.json");
      const artifact = readJsonIfExists(artPath);
      const gap =
        proposal.mental_gap ?? proposal.gap ?? proposal.content ?? proposal.text ?? proposal.message ?? proposal.description;
      if (gap === undefined) throw apiError(400, "缺少 mental_gap", "INVALID_BODY");
      const existing = artifact.mental_gap;
      let nextGap: unknown;
      if (Array.isArray(existing)) {
        nextGap = existing.some((item) => JSON.stringify(item) === JSON.stringify(gap))
          ? existing
          : [...existing, gap];
      } else if (isPlainObject(existing) && isPlainObject(gap)) {
        nextGap = { ...existing, ...gap };
      } else if (typeof existing === "string" && typeof gap === "string") {
        nextGap = existing.includes(gap) ? existing : `${existing}；${gap}`;
      } else {
        nextGap = gap;
      }
      artifact.mental_gap = nextGap;
      writeJsonAtomic(artPath, artifact);
      appendIntelBank(ctx.campaignDir, {
        kind: "market_gap",
        mental_gap: gap,
        artifact: "artifacts/02a_macro_market.json",
      });
      const response: HarnessApplyResponse = {
        ok: true,
        kind,
        applied: true,
        result: {
          file: "artifacts/02a_macro_market.json",
          mental_gap: nextGap,
          intel_bank: "intel_bank.json",
        },
      };
      return c.json(response);
    }

    if (kind === "normalize_creative_brief") {
      const ctx = requireCampaign();
      const artPath = path.join(ctx.campaignDir, "artifacts", "03_campaign_plan.json");
      const artifact = readJsonIfExists(artPath);
      const incoming =
        proposal.creative_brief ?? proposal.normalized_brief ?? proposal.plan ?? proposal.patch;
      const existing = artifact.creative_brief;
      let nextBrief: unknown;
      if (isPlainObject(incoming)) {
        nextBrief = isPlainObject(existing) ? { ...existing, ...incoming } : incoming;
      } else if (incoming !== undefined) {
        nextBrief = incoming;
      } else if (isPlainObject(existing)) {
        nextBrief = existing;
      } else {
        nextBrief = {
          whitespace: ">= 35%",
          headline_chars: "10-16",
          body_chars: "80-160",
          pricing_tone: "定價質感：價值錨定、避免折扣感",
        };
      }
      artifact.creative_brief = nextBrief;
      writeJsonAtomic(artPath, artifact);
      const response: HarnessApplyResponse = {
        ok: true,
        kind,
        applied: true,
        result: {
          file: "artifacts/03_campaign_plan.json",
          creative_brief: nextBrief,
        },
      };
      return c.json(response);
    }

    if (kind === "route_s3_traffic") {
      const ctx = requireCampaign();
      const artPath = path.join(ctx.campaignDir, "artifacts", "03_campaign_plan.json");
      const artifact = readJsonIfExists(artPath);
      const hook =
        pickString(
          proposal.hook,
          proposal.hook_text,
          proposal.angle,
          proposal.title,
          proposal.content,
          proposal.description,
          proposal.reason,
        ) ?? "補強導流切角與受眾訊息";
      const existingHooks = artifact.hooks;
      let nextHooks: unknown[];
      if (Array.isArray(existingHooks)) nextHooks = [...existingHooks];
      else if (isPlainObject(existingHooks)) nextHooks = [existingHooks];
      else if (typeof existingHooks === "string" && existingHooks.trim()) nextHooks = [existingHooks];
      else nextHooks = [];
      nextHooks.push({ angle: hook, source: "harness", generated_at: new Date().toISOString() });
      artifact.hooks = nextHooks;
      writeJsonAtomic(artPath, artifact);
      const s3 = ctx.state.stages["S3_COPY"] as unknown as (Record<string, unknown> & { stage?: string }) | undefined;
      if (s3) {
        const tickets = Array.isArray(s3.corrective_tickets) ? [...(s3.corrective_tickets as unknown[])] : [];
        tickets.push({
          ticket_id: `ticket-S3-${Date.now().toString(36)}`,
          stage_id: "S3",
          owner_stage: "S3",
          title: "導流補強切角",
          reason: pickString(proposal.reason, proposal.description) ?? "流量不足需補強導流",
          action: hook,
          status: "open",
          created_at: new Date().toISOString(),
        });
        s3.corrective_tickets = tickets;
        s3.needs_attention = true;
        s3.needs_processing = true;
        s3.needs_handling = true;
        saveCampaignState(deps, tenant, brand, ctx.campId, ctx.state);
      }
      const response: HarnessApplyResponse = {
        ok: true,
        kind,
        applied: true,
        result: {
          file: "artifacts/03_campaign_plan.json",
          hooks: nextHooks,
          ticket_stage: "S3_COPY",
        },
      };
      return c.json(response);
    }

    if (kind === "install_skill") {
      const rawSlug = pickString(proposal.slug, proposal.name, proposal.title, proposal.skill_slug) ?? "scoped-ai-skill";
      const slug = safeSkillSlug(rawSlug);
      const content =
        pickString(proposal.skill_md, proposal.content, proposal.markdown, proposal.body) ??
        `---\nname: ${slug}\ndescription: ${pickString(proposal.description, proposal.title) ?? slug}\n---\n\n# ${pickString(proposal.title, proposal.name) ?? slug}\n\n由 Scoped Harness 建立。\n`;
      const skillPath = path.join(tenantDir, "overrides", "skills", slug, "SKILL.md");
      writeTextAtomic(skillPath, `${content.replace(/\s+$/, "")}\n`);
      const result: Record<string, unknown> = {
        file: `overrides/skills/${slug}/SKILL.md`,
        slug,
      };
      const roleRaw = pickString(
        proposal.role_id,
        proposal.roleId,
        proposal.role_ref,
        proposal.role,
        proposal.mount_role,
      );
      if (roleRaw) {
        const mounted = upsertRoleSkill(deps, tenantDir, roleRaw, slug);
        result.mounted_role = mounted.roleRef;
        result.role_profile = path.relative(tenantDir, mounted.target);
      }
      const response: HarnessApplyResponse = { ok: true, kind, applied: true, result };
      return c.json(response);
    }

    if (kind === "update_s4_copy") {
      const ctx = requireCampaign();
      let draftPath = pickString(
        proposal.draft_path,
        proposal.draftPath,
        proposal.path,
        proposal.draft,
        proposal.file,
        proposal.content_path,
      );
      if (!draftPath) {
        const s3 = ctx.state.stages["S3_COPY"] as unknown as Record<string, unknown> | undefined;
        const outputs = Array.isArray(s3?.output_paths)
          ? (s3!.output_paths as unknown[]).filter(
              (item): item is string => typeof item === "string" && item.startsWith("drafts/") && item.endsWith(".md"),
            )
          : [];
        draftPath = outputs.length === 1 ? outputs[0] : "drafts/copy_main.md";
      }
      const normalizedDraft = draftPath.replace(/\\/g, "/");
      if (
        normalizedDraft.startsWith("/") ||
        normalizedDraft.includes("\u0000") ||
        normalizedDraft.split("/").some((seg) => seg === ".." || seg === ".") ||
        !normalizedDraft.startsWith("drafts/") ||
        !normalizedDraft.endsWith(".md")
      ) {
        throw apiError(400, `草稿路徑不合法：${draftPath}`, "PATH_TRAVERSAL");
      }
      const rawContent = [
        proposal.content,
        proposal.draft_content,
        proposal.new_content,
        proposal.text,
        proposal.markdown,
      ].find((value): value is string => typeof value === "string" && value.length > 0);
      if (rawContent === undefined) {
        throw apiError(400, "update_s4_copy 需要 content 字串", "INVALID_BODY");
      }
      const content = rawContent;
      const brandConfig = deps.workspace.loadBrand(tenant, brand);
      const gateRules = deps.workspace.loadGateRules(tenant, brand);
      let channel: string | undefined;
      const copyBundlePath = path.join(ctx.campaignDir, "artifacts", "04_copy_bundle.json");
      if (fs.existsSync(copyBundlePath)) {
        try {
          const bundle = JSON.parse(fs.readFileSync(copyBundlePath, "utf8")) as Record<string, unknown>;
          const items = Array.isArray(bundle.copy_items)
            ? (bundle.copy_items as Array<Record<string, unknown>>)
            : [];
          const found = items.find((item) => {
            const candidate =
              typeof item.content_path === "string"
                ? item.content_path.replace(/^\.\//, "")
                : "";
            return candidate === normalizedDraft;
          });
          if (found && typeof found.channel === "string") channel = found.channel;
        } catch {
          // ignore malformed copy bundle
        }
      }
      const gate: GateResult = await runDeterministicGate({
        rules: gateRules,
        brand: brandConfig,
        documents: [{ path: normalizedDraft, content, channel }],
        fetcher: deps.fetcher,
      });
      if (gate.verdict === "BLOCK") {
        throw apiError(
          422,
          "Gate 1A 攔截：草稿命中禁用詞或品牌紅線，未覆寫原稿",
          "GATE1A_BLOCK",
          { gate1a: gate },
        );
      }
      const expectedRaw = pickString(body.expected_sha256, proposal.expected_sha256);
      const written = await deps.engine.updateCopyDraft(
        tenant,
        brand,
        ctx.campId,
        normalizedDraft,
        content,
        expectedRaw,
      );
      const response: HarnessApplyResponse = {
        ok: true,
        kind,
        applied: true,
        path: written.path,
        sha256: written.sha256,
        gate1a: written.gate1a as unknown as Record<string, unknown>,
        result: {
          path: written.path,
          sha256: written.sha256,
          gate1a: written.gate1a,
        },
      };
      return c.json(response);
    }

    throw apiError(400, `不支援的 proposal.kind：${kind}`, "INVALID_BODY");
  });
}
