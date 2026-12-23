import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { Workspace } from "../tenant/workspace";
import type {
  EditorialMixRatioDto,
  EditorialPillarDto,
  EditorialPlanDto,
  EditorialTier,
  EditorialWeeklySlotDto,
  PerspectiveLens,
  SourceTrigger,
} from "../../shared/types";
import {
  ConflictError,
  ValidationError,
  sha256Text,
  updateYamlPreservingComments,
} from "../runtime/yaml-guard";

export const EDITORIAL_PLAN_FILENAME = "editorial-plan.yaml";
export const EDITORIAL_DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export const EDITORIAL_TIERS: EditorialTier[] = ["hero", "hub", "hygiene"];
export const PERSPECTIVE_LENSES: PerspectiveLens[] = [
  "contrarian",
  "practitioner",
  "futurist",
  "empathy",
  "simplifier",
];
export const SOURCE_TRIGGERS: SourceTrigger[] = [
  "evergreen_scene",
  "newsjack",
  "audience_qa",
  "product_launch",
];

export function defaultEditorialPlan(): EditorialPlanDto {
  return {
    version: 1,
    pillars: [
      {
        id: "practical_value",
        name: "實用指南",
        description: "解決目標受眾日常疑問的長青實用內容與一步解法。",
        target_ratio_pct: 40,
      },
      {
        id: "scene_story",
        name: "情境故事",
        description: "以真實工作或生活場景帶出痛點、情緒與轉折。",
        target_ratio_pct: 30,
      },
      {
        id: "trend_view",
        name: "趨勢觀點",
        description: "解讀產業變化與時事，提供可採用的觀點與互動。",
        target_ratio_pct: 20,
      },
      {
        id: "offer_cta",
        name: "方案導購",
        description: "在合適時機以單一 CTA 說明方案與下一步。",
        target_ratio_pct: 10,
      },
    ],
    mix_ratio: {
      value_empathy_pct: 70,
      trend_interact_pct: 20,
      direct_offer_pct: 10,
    },
    weekly_slots: [
      {
        day: "mon",
        tier: "hub",
        pillar_id: "practical_value",
        preferred_lens: "practitioner",
        preferred_carriers: ["social_post", "comic_4panel"],
        source_trigger: "evergreen_scene",
      },
      {
        day: "tue",
        tier: "hygiene",
        pillar_id: "practical_value",
        preferred_lens: "simplifier",
        preferred_carriers: ["social_post"],
        source_trigger: "evergreen_scene",
      },
      {
        day: "wed",
        tier: "hub",
        pillar_id: "trend_view",
        preferred_lens: "futurist",
        preferred_carriers: ["social_post"],
        source_trigger: "newsjack",
      },
      {
        day: "thu",
        tier: "hygiene",
        pillar_id: "scene_story",
        preferred_lens: "empathy",
        preferred_carriers: ["social_post"],
        source_trigger: "evergreen_scene",
      },
      {
        day: "fri",
        tier: "hero",
        pillar_id: "offer_cta",
        preferred_lens: "contrarian",
        preferred_carriers: ["poster_copy", "social_post"],
        source_trigger: "product_launch",
      },
      {
        day: "sat",
        tier: "hygiene",
        pillar_id: "practical_value",
        preferred_lens: "simplifier",
        preferred_carriers: ["comic_4panel"],
        source_trigger: "evergreen_scene",
      },
      {
        day: "sun",
        tier: "hub",
        pillar_id: "scene_story",
        preferred_lens: "empathy",
        preferred_carriers: ["social_post", "short_video_script"],
        source_trigger: "evergreen_scene",
      },
    ],
    cooldown_days: 14,
    newsjack_keywords: ["產業趨勢", "新品發表", "市場變化"],
    newsjack_forbidden_topics: [],
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ValidationError(`${label} 必須為非空字串`);
  }
  return value.trim();
}

function requireNumber(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new ValidationError(`${label} 必須為 ${min}–${max} 的數字`);
  }
  return value;
}

function requireStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new ValidationError(`${label} 必須為字串陣列`);
  }
  return value.map((item) => item.trim()).filter(Boolean);
}

export function validateEditorialPlan(input: unknown): EditorialPlanDto {
  if (!isPlainObject(input)) throw new ValidationError("editorial plan 必須為物件");
  const pillarsRaw = input.pillars;
  if (!Array.isArray(pillarsRaw) || pillarsRaw.length < 3 || pillarsRaw.length > 5) {
    throw new ValidationError("pillars 必須為 3–5 個內容支柱");
  }
  const pillars: EditorialPillarDto[] = pillarsRaw.map((raw, index) => {
    if (!isPlainObject(raw)) throw new ValidationError(`pillars[${index}] 必須為物件`);
    return {
      id: requireText(raw.id, `pillars[${index}].id`),
      name: requireText(raw.name, `pillars[${index}].name`),
      description: requireText(raw.description, `pillars[${index}].description`),
      target_ratio_pct: requireNumber(raw.target_ratio_pct, `pillars[${index}].target_ratio_pct`, 0, 100),
    };
  });
  const pillarIds = new Set(pillars.map((pillar) => pillar.id));
  if (pillarIds.size !== pillars.length) throw new ValidationError("pillars[].id 不可重複");

  const mixRaw = input.mix_ratio;
  if (!isPlainObject(mixRaw)) throw new ValidationError("mix_ratio 必須為物件");
  const mixRatio: EditorialMixRatioDto = {
    value_empathy_pct: requireNumber(mixRaw.value_empathy_pct, "mix_ratio.value_empathy_pct", 0, 100),
    trend_interact_pct: requireNumber(mixRaw.trend_interact_pct, "mix_ratio.trend_interact_pct", 0, 100),
    direct_offer_pct: requireNumber(mixRaw.direct_offer_pct, "mix_ratio.direct_offer_pct", 0, 100),
  };
  const mixSum =
    mixRatio.value_empathy_pct + mixRatio.trend_interact_pct + mixRatio.direct_offer_pct;
  if (Math.abs(mixSum - 100) > 0.01) {
    throw new ValidationError("mix_ratio 三項比例合計必須為 100");
  }

  const slotsRaw = input.weekly_slots;
  if (!Array.isArray(slotsRaw) || slotsRaw.length !== 7) {
    throw new ValidationError("weekly_slots 必須為週一至週日共 7 個排班");
  }
  const weeklySlots: EditorialWeeklySlotDto[] = slotsRaw.map((raw, index) => {
    if (!isPlainObject(raw)) throw new ValidationError(`weekly_slots[${index}] 必須為物件`);
    const day = requireText(raw.day, `weekly_slots[${index}].day`);
    if (!(EDITORIAL_DAYS as readonly string[]).includes(day)) {
      throw new ValidationError(`weekly_slots[${index}].day 不合法：${day}`);
    }
    const tier = requireText(raw.tier, `weekly_slots[${index}].tier`);
    if (!(EDITORIAL_TIERS as string[]).includes(tier)) {
      throw new ValidationError(`weekly_slots[${index}].tier 不合法：${tier}`);
    }
    const pillarId = requireText(raw.pillar_id, `weekly_slots[${index}].pillar_id`);
    if (!pillarIds.has(pillarId)) {
      throw new ValidationError(`weekly_slots[${index}].pillar_id 不存在：${pillarId}`);
    }
    const lens = requireText(raw.preferred_lens, `weekly_slots[${index}].preferred_lens`);
    if (!(PERSPECTIVE_LENSES as string[]).includes(lens)) {
      throw new ValidationError(`weekly_slots[${index}].preferred_lens 不合法：${lens}`);
    }
    const trigger = requireText(raw.source_trigger, `weekly_slots[${index}].source_trigger`);
    if (!(SOURCE_TRIGGERS as string[]).includes(trigger)) {
      throw new ValidationError(`weekly_slots[${index}].source_trigger 不合法：${trigger}`);
    }
    return {
      day: day as EditorialWeeklySlotDto["day"],
      tier: tier as EditorialTier,
      pillar_id: pillarId,
      preferred_lens: lens as PerspectiveLens,
      preferred_carriers: requireStringArray(
        raw.preferred_carriers,
        `weekly_slots[${index}].preferred_carriers`,
      ),
      source_trigger: trigger as SourceTrigger,
    };
  });
  const days = new Set(weeklySlots.map((slot) => slot.day));
  if (days.size !== 7 || EDITORIAL_DAYS.some((day) => !days.has(day))) {
    throw new ValidationError("weekly_slots 必須涵蓋 mon..sun 且每日唯一");
  }

  const cooldownDays = input.cooldown_days;
  if (
    typeof cooldownDays !== "number" ||
    !Number.isInteger(cooldownDays) ||
    cooldownDays < 1 ||
    cooldownDays > 365
  ) {
    throw new ValidationError("cooldown_days 必須為 1–365 的整數");
  }
  return {
    ...(typeof input.version === "number" ? { version: input.version } : {}),
    pillars,
    mix_ratio: mixRatio,
    weekly_slots: weeklySlots,
    cooldown_days: cooldownDays,
    newsjack_keywords: requireStringArray(input.newsjack_keywords, "newsjack_keywords"),
    newsjack_forbidden_topics: requireStringArray(
      input.newsjack_forbidden_topics,
      "newsjack_forbidden_topics",
    ),
  };
}

function resolveBrandDir(
  workspaceOrBrandDir: Workspace | string,
  tenantId?: string,
  brandId?: string,
): string {
  if (typeof workspaceOrBrandDir === "string") return workspaceOrBrandDir;
  if (!tenantId || !brandId) throw new ValidationError("需要 tenantId 與 brandId");
  return workspaceOrBrandDir.brandDir(tenantId, brandId);
}

export function editorialPlanFilePath(
  workspaceOrBrandDir: Workspace | string,
  tenantId?: string,
  brandId?: string,
): string {
  return path.join(resolveBrandDir(workspaceOrBrandDir, tenantId, brandId), EDITORIAL_PLAN_FILENAME);
}

function defaultSerialized(): string {
  return stringifyYaml(defaultEditorialPlan());
}

export interface LoadedEditorialPlan {
  plan: EditorialPlanDto;
  sha256: string;
  is_default: boolean;
  path: string;
}

export function loadEditorialPlan(
  workspaceOrBrandDir: Workspace | string,
  tenantId?: string,
  brandId?: string,
): LoadedEditorialPlan {
  const file = editorialPlanFilePath(workspaceOrBrandDir, tenantId, brandId);
  if (!fs.existsSync(file)) {
    const raw = defaultSerialized();
    return {
      plan: defaultEditorialPlan(),
      sha256: sha256Text(raw),
      is_default: true,
      path: file,
    };
  }
  const raw = fs.readFileSync(file, "utf8");
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (error) {
    throw new ValidationError(
      `editorial-plan.yaml 無法解析：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const plan = validateEditorialPlan(parsed);
  return { plan, sha256: sha256Text(raw), is_default: false, path: file };
}

function writeTextAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

export function saveEditorialPlan(
  workspaceOrBrandDir: Workspace | string,
  tenantId: string | undefined,
  brandId: string | undefined,
  input: unknown,
  expectedSha256?: string,
): LoadedEditorialPlan {
  const file = editorialPlanFilePath(workspaceOrBrandDir, tenantId, brandId);
  const plan = validateEditorialPlan(input);
  const exists = fs.existsSync(file);
  const currentRaw = exists ? fs.readFileSync(file, "utf8") : defaultSerialized();
  const currentSha = sha256Text(currentRaw);
  if (expectedSha256 !== undefined && expectedSha256 !== currentSha) {
    throw new ConflictError("editorial-plan.yaml 已被其他操作修改（sha256 不符）");
  }
  if (exists && expectedSha256 === undefined) {
    throw new ConflictError("editorial-plan.yaml 已存在，必須提供 expected_sha256 樂觀鎖");
  }
  let nextRaw: string;
  if (exists) {
    nextRaw = updateYamlPreservingComments(currentRaw, (doc) => {
      doc.set("version", plan.version ?? 1);
      doc.set("pillars", plan.pillars);
      doc.set("mix_ratio", plan.mix_ratio);
      doc.set("weekly_slots", plan.weekly_slots);
      doc.set("cooldown_days", plan.cooldown_days);
      doc.set("newsjack_keywords", plan.newsjack_keywords);
      doc.set("newsjack_forbidden_topics", plan.newsjack_forbidden_topics);
    });
  } else {
    nextRaw = stringifyYaml({ version: plan.version ?? 1, ...plan });
  }
  if (!nextRaw.endsWith("\n")) nextRaw += "\n";
  writeTextAtomic(file, nextRaw);
  return { plan, sha256: sha256Text(nextRaw), is_default: false, path: file };
}

/** 便利函式：回傳 GET API 所需的完整欄位。 */
export function getEditorialPlanResponse(
  workspaceOrBrandDir: Workspace | string,
  tenantId?: string,
  brandId?: string,
): {
  plan: EditorialPlanDto;
  sha256: string;
  is_default: boolean;
  defaults: EditorialPlanDto;
  path: string;
} {
  const loaded = loadEditorialPlan(workspaceOrBrandDir, tenantId, brandId);
  return {
    plan: loaded.plan,
    sha256: loaded.sha256,
    is_default: loaded.is_default,
    defaults: defaultEditorialPlan(),
    path: loaded.path,
  };
}
