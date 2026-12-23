import fs from "node:fs";
import path from "node:path";
import type { Workspace } from "../tenant/workspace";
import type {
  AntiFatigueRecentItemDto,
  AntiFatigueSnapshotDto,
  EditorialPlanDto,
  RecommendedNextSlotDto,
} from "../../shared/types";
import {
  PERSPECTIVE_LENSES,
  defaultEditorialPlan,
  loadEditorialPlan,
} from "./editorial-cadence";

export interface BuildAntiFatigueOptions {
  workspace: Workspace;
  tenantId: string;
  brandId: string;
  now?: Date | string;
  excludeCampaignId?: string;
  plan?: EditorialPlanDto;
  planIsDefault?: boolean;
}

function parseDate(value: unknown): Date | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value;
  if (typeof value === "string" && value.trim()) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return undefined;
}

function safeFileDate(filePath: string): Date | undefined {
  try {
    const stat = fs.statSync(filePath);
    return new Date(stat.mtimeMs);
  } catch {
    return undefined;
  }
}

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore unreadable file
  }
  return undefined;
}

function asText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function toRecentItem(
  raw: Record<string, unknown>,
  context: {
    campaignId?: string;
    date?: string;
    source: "campaign" | "loop";
    masterId?: string;
  },
): AntiFatigueRecentItemDto {
  return {
    ...(context.campaignId ? { campaign_id: context.campaignId } : {}),
    ...(context.masterId ? { master_id: context.masterId } : {}),
    date: context.date ?? null,
    pillar: asText(raw.pillar) ?? null,
    target_scene_id: asText(raw.target_scene_id) ?? null,
    selling_axis: asText(raw.selling_axis) ?? null,
    perspective_lens: asText(raw.perspective_lens) ?? null,
    source_trigger: asText(raw.source_trigger) ?? null,
    topic_fingerprint: asText(raw.topic_fingerprint) ?? null,
    source: context.source,
  };
}

function extractLoopItems(
  brandLoopsDir: string,
  windowStart: Date,
  now: Date,
): AntiFatigueRecentItemDto[] {
  const items: AntiFatigueRecentItemDto[] = [];
  if (!fs.existsSync(brandLoopsDir)) return items;
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "runs" || !entry.name.startsWith(".")) walk(full);
        continue;
      }
      if (!entry.name.endsWith(".json") && !entry.name.endsWith(".md")) continue;
      if (!full.includes(`${path.sep}runs${path.sep}`)) continue;
      const json = entry.name.endsWith(".json") ? readJsonObject(full) : undefined;
      const fileNameDate = entry.name.match(/\d{4}-\d{2}-\d{2}T\d{2}[-:]\d{2}/)?.[0]
        ? parseDate(entry.name.match(/\d{4}-\d{2}-\d{2}/)?.[0] + "T00:00:00.000Z")
        : undefined;
      const date =
        parseDate(json?.generated_at) ??
        parseDate(json?.date) ??
        parseDate(json?.created_at) ??
        fileNameDate ??
        safeFileDate(full) ??
        now;
      if (date.getTime() < windowStart.getTime() || date.getTime() > now.getTime() + 86400000) continue;
      const dateIso = date.toISOString();
      if (json) {
        const results = Array.isArray(json.results)
          ? (json.results as unknown[])
          : Array.isArray(json.evaluations)
            ? (json.evaluations as unknown[])
            : [];
        for (const result of results) {
          if (!result || typeof result !== "object" || Array.isArray(result)) continue;
          const obj = result as Record<string, unknown>;
          if (asText(obj.status) && asText(obj.status) !== "approved_brief") continue;
          const brief =
            obj.newsjack_brief && typeof obj.newsjack_brief === "object" && !Array.isArray(obj.newsjack_brief)
              ? (obj.newsjack_brief as Record<string, unknown>)
              : obj;
          items.push(
            toRecentItem(brief, {
              date: dateIso,
              source: "loop",
            }),
          );
        }
        if (results.length === 0) {
          const brief =
            json.newsjack_brief && typeof json.newsjack_brief === "object" && !Array.isArray(json.newsjack_brief)
              ? (json.newsjack_brief as Record<string, unknown>)
              : json;
          if (asText(brief.topic_fingerprint)) {
            items.push(toRecentItem(brief, { date: dateIso, source: "loop" }));
          }
        }
      } else {
        const text = fs.readFileSync(full, "utf8");
        const fingerprint = text.match(/(?:topic_fingerprint|主題指紋|指紋)[：:]\s*`?([A-Za-z0-9._:-]+)`?/)?.[1];
        if (fingerprint) {
          const lens = text.match(/(?:perspective_lens|視角)[：:]\s*`?([a-z_]+)`?/)?.[1];
          const pillar = text.match(/(?:pillar|支柱)[：:]\s*`?([^`\n]+)`?/)?.[1]?.trim();
          items.push(
            toRecentItem(
              {
                topic_fingerprint: fingerprint,
                perspective_lens: lens,
                pillar,
                source_trigger: "newsjack",
              },
              { date: dateIso, source: "loop" },
            ),
          );
        }
      }
    }
  };
  walk(brandLoopsDir);
  return items;
}

function dayKey(date: Date): "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun" {
  return (["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const)[date.getDay()]!;
}

export function buildAntiFatigueSnapshot(options: BuildAntiFatigueOptions): AntiFatigueSnapshotDto {
  const { workspace, tenantId, brandId } = options;
  const tenantDir = workspace.tenantDir(tenantId);
  const brandDir = workspace.brandDir(tenantId, brandId);
  const now = parseDate(options.now) ?? new Date();
  let plan = options.plan;
  let planIsDefault = options.planIsDefault;
  if (!plan) {
    const loaded = loadEditorialPlan(brandDir);
    plan = loaded.plan;
    planIsDefault = loaded.is_default;
  }
  if (planIsDefault === undefined) planIsDefault = true;
  const cooldownDays = Math.max(1, Math.round(Number(plan.cooldown_days ?? 14)));
  const windowStart = new Date(now.getTime() - cooldownDays * 86400000);
  const recentItems: AntiFatigueRecentItemDto[] = [];
  let scannedCampaigns = 0;

  const campaignsDir = path.join(tenantDir, "campaigns", brandId);
  if (fs.existsSync(campaignsDir)) {
    for (const entry of fs.readdirSync(campaignsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (options.excludeCampaignId && entry.name === options.excludeCampaignId) continue;
      const campDir = path.join(campaignsDir, entry.name);
      const bundlePath = path.join(campDir, "artifacts", "04_copy_bundle.json");
      if (!fs.existsSync(bundlePath)) continue;
      const state = readJsonObject(path.join(campDir, "campaign_state.json"));
      const date =
        parseDate(state?.updated_at) ??
        parseDate(state?.completed_at) ??
        parseDate(state?.created_at) ??
        safeFileDate(bundlePath) ??
        now;
      if (date.getTime() < windowStart.getTime() || date.getTime() > now.getTime() + 86400000) continue;
      scannedCampaigns += 1;
      const bundle = readJsonObject(bundlePath);
      const masters = Array.isArray(bundle?.story_masters)
        ? (bundle!.story_masters as unknown[])
        : [];
      for (const master of masters) {
        if (!master || typeof master !== "object" || Array.isArray(master)) continue;
        const obj = master as Record<string, unknown>;
        recentItems.push(
          toRecentItem(obj, {
            campaignId: entry.name,
            date: date.toISOString(),
            source: "campaign",
            masterId: asText(obj.master_id),
          }),
        );
      }
    }
  }

  recentItems.push(
    ...extractLoopItems(path.join(tenantDir, "loops", brandId), windowStart, now),
  );
  recentItems.sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")));

  const blockedFingerprints = [
    ...new Set(
      recentItems
        .map((item) => (typeof item.topic_fingerprint === "string" ? item.topic_fingerprint.trim() : ""))
        .filter(Boolean),
    ),
  ];

  const lensCounts: Record<string, number> = Object.fromEntries(
    PERSPECTIVE_LENSES.map((lens) => [lens, 0]),
  );
  for (const item of recentItems) {
    const lens = typeof item.perspective_lens === "string" ? item.perspective_lens : "";
    if (lens in lensCounts) lensCounts[lens] = (lensCounts[lens] ?? 0) + 1;
  }
  const overusedLenses = PERSPECTIVE_LENSES.filter((lens) => (lensCounts[lens] ?? 0) >= 2);

  const today = dayKey(now);
  const slot = plan.weekly_slots.find((item) => item.day === today) ?? plan.weekly_slots[0]!;
  const pillar = plan.pillars.find((item) => item.id === slot.pillar_id) ?? plan.pillars[0]!;
  let lens = slot.preferred_lens;
  let lensReason = "今日排班首選視角尚未過熱";
  if (overusedLenses.includes(lens)) {
    const candidates = PERSPECTIVE_LENSES.filter((item) => !overusedLenses.includes(item));
    const pool = candidates.length > 0 ? candidates : [...PERSPECTIVE_LENSES];
    lens = [...pool].sort((a, b) => (lensCounts[a] ?? 0) - (lensCounts[b] ?? 0))[0] ?? lens;
    lensReason = `今日排班首選視角已過熱，輪換至使用次數最低的視角`;
  }
  const recommendedNextSlot: RecommendedNextSlotDto = {
    day: today,
    tier: slot.tier,
    pillar_id: pillar.id,
    pillar_name: pillar.name,
    perspective_lens: lens,
    preferred_carriers: slot.preferred_carriers,
    source_trigger: slot.source_trigger,
    reason: lensReason,
  };

  let excludePromptBlock = "";
  if (recentItems.length > 0 || !planIsDefault) {
    const lines = [
      `近 ${cooldownDays} 天反重複排除清單（冷卻窗自 ${windowStart.toISOString()} 起算）：`,
      "以下主題指紋／場景／賣法／視角在冷卻期內已使用，禁止重複相同題材；若必須使用相近主題，請更換場景、賣法或視角。",
    ];
    for (const item of recentItems.slice(0, 40)) {
      lines.push(
        `- 指紋：${item.topic_fingerprint ?? "（未填）"}（支柱：${item.pillar ?? "—"}；場景：${item.target_scene_id ?? "—"}；賣法：${item.selling_axis ?? "—"}；視角：${item.perspective_lens ?? "—"}；來源：${item.source_trigger ?? "—"}；日期：${item.date ?? "—"}）`,
      );
    }
    if (blockedFingerprints.length > 0) {
      lines.push(`禁止重用指紋：${blockedFingerprints.join("、")}`);
    }
    if (overusedLenses.length > 0) {
      lines.push(`近期過熱視角：${overusedLenses.join("、")}；本次請優先輪換未過熱視角。`);
    }
    if (!planIsDefault) {
      lines.push(
        `自訂編輯日曆：內容支柱 ${plan.pillars.map((item) => `${item.name}(${item.id})`).join("、")}；今日建議視角 ${lens}；今日建議支柱 ${pillar.name}(${pillar.id})。`,
      );
    }
    excludePromptBlock = lines.join("\n");
  }

  return {
    brand_id: brandId,
    cooldown_days: cooldownDays,
    window_start: windowStart.toISOString(),
    scanned_campaigns: scannedCampaigns,
    recent_items: recentItems,
    blocked_fingerprints: blockedFingerprints,
    lens_counts: lensCounts,
    overused_lenses: overusedLenses,
    recommended_next_slot: recommendedNextSlot,
    exclude_prompt_block: excludePromptBlock,
    generated_at: now.toISOString(),
  };
}

export function getAntiFatigueSnapshot(
  workspace: Workspace,
  tenantId: string,
  brandId: string,
  options: Omit<BuildAntiFatigueOptions, "workspace" | "tenantId" | "brandId"> = {},
): AntiFatigueSnapshotDto {
  return buildAntiFatigueSnapshot({ workspace, tenantId, brandId, ...options });
}

/** 供 state-machine 直接使用：無歷史且預設 plan 時回傳空字串。 */
export function antiFatiguePromptBlock(
  workspace: Workspace,
  tenantId: string,
  brandId: string,
  options: { now?: Date | string; excludeCampaignId?: string } = {},
): string {
  const loaded = loadEditorialPlan(workspace.brandDir(tenantId, brandId));
  const snapshot = buildAntiFatigueSnapshot({
    workspace,
    tenantId,
    brandId,
    now: options.now,
    excludeCampaignId: options.excludeCampaignId,
    plan: loaded.plan,
    planIsDefault: loaded.is_default,
  });
  return snapshot.exclude_prompt_block;
}
