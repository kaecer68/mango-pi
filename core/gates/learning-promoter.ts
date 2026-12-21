import fs from "node:fs";
import path from "node:path";
import type { CatalogDb, PerformanceMetricRow } from "../db/catalog-db";

export interface RejectionRecord {
  date: string;
  stage: string;
  reason: string;
  proposed_rule?: string;
  rule_key?: string;
  category?: string;
  evidence?: string;
}

export interface RuleProposal {
  rule_id: string;
  category: string;
  pattern: string;
  count: number;
  evidence: string[];
  yamlPatch: Record<string, unknown>;
}

export interface LearningPromoter {
  proposeRules(rejections: RejectionRecord[]): RuleProposal[];
}

export interface CollectedTenantRejections {
  tenantId: string;
  brandId: string;
  rejections: RejectionRecord[];
}

export interface RuleProposalFiles {
  jsonPath: string;
  mdPath: string;
  count: number;
}

export interface CsvImportOptions {
  brandId: string;
  csvContent: string;
}

export interface CsvImportResult {
  inserted: number;
  brand_id: string;
}

export interface StrategyWeightAxisProposal {
  selling_axis: string;
  impressions: number;
  clicks: number;
  conversions: number;
  ctr: number;
  conversion_rate: number;
  status: "active" | "watch";
  suggested_weight: number;
}

export interface StrategyWeightsProposal {
  min_impressions: number;
  generated_at: string;
  axes: StrategyWeightAxisProposal[];
  proposals: StrategyWeightAxisProposal[];
}

export interface StrategyMetricsInput {
  selling_axis?: string | null;
  impressions?: number;
  clicks?: number;
  conversions?: number;
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function slugify(text: string): string {
  const ascii = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (ascii) return ascii;
  let hash = 0;
  for (const ch of text) hash = (hash * 31 + ch.charCodeAt(0)) % 1_000_000_007;
  return `c${hash}`;
}

function inferTopic(record: RejectionRecord): { key: string; category: string; pattern: string } {
  if (record.rule_key || record.category) {
    const key = normalizeText(record.rule_key ?? record.category ?? "manual");
    const category = normalizeText(record.category ?? record.rule_key ?? "manual_review");
    return {
      key,
      category,
      pattern: record.proposed_rule?.trim() || normalizeText(record.reason),
    };
  }
  const reason = record.reason ?? "";
  if (/保證|排名|第一|最高|絕對|100%/.test(reason)) {
    return { key: "forbidden_claim", category: "forbidden_claim", pattern: "保證|排名|第一|最高|絕對|100%" };
  }
  if (/案例|見證|客戶說|已協助|成功案例/.test(reason)) {
    return { key: "undecided_claim", category: "undecided_claim", pattern: "案例|見證|客戶說|已協助|成功案例" };
  }
  if (/連結|網址|404|超連結|URL/i.test(reason)) {
    return { key: "link_health", category: "link_health", pattern: "https?://" };
  }
  if (/驚嘆|語氣|誇飾|最高級|感嘆/.test(reason)) {
    return { key: "tone", category: "tone", pattern: "[！!]|最強|最好|第一|唯一" };
  }
  if (/數字|數據|來源|出處/.test(reason)) {
    return { key: "unsourced_number", category: "unsourced_number", pattern: "\\d+" };
  }
  if (/字數|長度|hashtag|渠道|平台/.test(reason)) {
    return { key: "channel_format", category: "channel_format", pattern: "." };
  }
  const normalized = normalizeText(reason);
  return {
    key: `manual:${slugify(normalized)}`,
    category: "manual_review",
    pattern: record.proposed_rule?.trim() || normalized,
  };
}

export class DefaultLearningPromoter implements LearningPromoter {
  proposeRules(rejections: RejectionRecord[]): RuleProposal[] {
    const groups = new Map<
      string,
      { category: string; pattern: string; reasons: string[]; evidence: string[] }
    >();
    for (const rejection of rejections) {
      const topic = inferTopic(rejection);
      const group = groups.get(topic.key) ?? {
        category: topic.category,
        pattern: topic.pattern,
        reasons: [],
        evidence: [],
      };
      group.reasons.push(rejection.reason);
      group.evidence.push(
        rejection.evidence ??
          `${rejection.date} ${rejection.stage}：${normalizeText(rejection.reason)}`,
      );
      groups.set(topic.key, group);
    }
    const proposals: RuleProposal[] = [];
    for (const [key, group] of groups.entries()) {
      if (group.reasons.length < 2) continue;
      proposals.push({
        rule_id: `rule_${slugify(group.category)}_${slugify(key).slice(0, 24)}`,
        category: group.category,
        pattern: group.pattern,
        count: group.reasons.length,
        evidence: group.evidence,
        yamlPatch: {
          add_rule: {
            category: group.category,
            pattern: group.pattern,
            reason_sample: group.reasons[0],
          },
        },
      });
    }
    return proposals;
  }
}

export class StubLearningPromoter implements LearningPromoter {
  proposeRules(_rejections: RejectionRecord[]): RuleProposal[] {
    return [];
  }
}

export function collectRejectionsFromTenant(
  tenantsRoot: string,
  tenantId: string,
  brandId: string,
): RejectionRecord[] {
  const campaignsDir = path.join(tenantsRoot, tenantId, "campaigns", brandId);
  if (!fs.existsSync(campaignsDir)) return [];
  const records: RejectionRecord[] = [];
  const seen = new Set<string>();
  const campaignDirs = fs
    .readdirSync(campaignsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const campaignId of campaignDirs) {
    const stateFile = path.join(campaignsDir, campaignId, "campaign_state.json");
    if (!fs.existsSync(stateFile)) continue;
    let state: any;
    try {
      state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    } catch {
      continue;
    }
    const stages = state.stages && typeof state.stages === "object" ? state.stages : {};
    for (const [stageId, stage] of Object.entries<any>(stages)) {
      const gateHistory: any[] = Array.isArray(stage.gate_history) ? stage.gate_history : [];
      for (const entry of gateHistory) {
        if (entry?.action !== "revise") continue;
        const reason = normalizeText(String(entry.note ?? entry.reason ?? ""));
        if (!reason) continue;
        const key = `${stageId}:${reason}`;
        if (seen.has(key)) continue;
        seen.add(key);
        records.push({
          date: String(entry.at ?? state.updated_at ?? ""),
          stage: stageId,
          reason,
          ...(entry.proposed_rule ? { proposed_rule: String(entry.proposed_rule) } : {}),
          ...(entry.rule_key ? { rule_key: String(entry.rule_key) } : {}),
          ...(entry.category ? { category: String(entry.category) } : {}),
          ...(entry.evidence ? { evidence: String(entry.evidence) } : {}),
        });
      }
      const notes: any[] = Array.isArray(stage.revision_notes) ? stage.revision_notes : [];
      for (const note of notes) {
        if (note?.source !== "human") continue;
        const reason = normalizeText(String(note.note ?? note.reason ?? ""));
        if (!reason) continue;
        const key = `${stageId}:${reason}`;
        if (seen.has(key)) continue;
        seen.add(key);
        records.push({
          date: String(note.at ?? state.updated_at ?? ""),
          stage: stageId,
          reason,
        });
      }
    }
  }
  return records;
}

export function writeRuleProposalsFile(
  brandDir: string,
  proposals: RuleProposal[],
  timestamp: string = new Date().toISOString().replace(/[:.]/g, "-"),
): RuleProposalFiles {
  const dir = path.join(brandDir, "proposals");
  fs.mkdirSync(dir, { recursive: true });
  const jsonPath = path.join(dir, `gate-rules-proposal-${timestamp}.json`);
  const mdPath = path.join(dir, `gate-rules-proposal-${timestamp}.md`);
  fs.writeFileSync(
    jsonPath,
    JSON.stringify({ generated_at: new Date().toISOString(), proposals }, null, 2) + "\n",
    "utf8",
  );
  const lines = [
    "# Gate Rules 更新提案（人工審閱用，未自動套用）",
    "",
    ...proposals.flatMap((proposal) => [
      `## ${proposal.rule_id}（${proposal.category}，count=${proposal.count}）`,
      `- pattern: \`${proposal.pattern}\``,
      `- evidence:`,
      ...proposal.evidence.map((evidence) => `  - ${evidence}`),
      "",
    ]),
  ];
  fs.writeFileSync(mdPath, lines.join("\n") + "\n", "utf8");
  return { jsonPath, mdPath, count: proposals.length };
}

export function parseCsvRows(csvContent: string): string[][] {
  const text = csvContent.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.length > 0)) rows.push(row);
  }
  return rows;
}

export function importPerformanceCsv(
  db: CatalogDb,
  options: CsvImportOptions,
): CsvImportResult {
  const rows = parseCsvRows(options.csvContent);
  if (rows.length === 0) return { inserted: 0, brand_id: options.brandId };
  const header = (rows[0] ?? []).map((cell) => cell.trim());
  let inserted = 0;
  for (const row of rows.slice(1)) {
    if (row.length === 0) continue;
    const record: Record<string, string> = {};
    header.forEach((key, index) => {
      record[key] = (row[index] ?? "").trim();
    });
    const channel = record.channel;
    if (!channel) continue;
    const impressions = Number(record.impressions || 0) || 0;
    const clicks = Number(record.clicks || 0) || 0;
    const conversions = Number(record.conversions || 0) || 0;
    db.recordPerformanceMetric({
      asset_id: record.asset_id ? Number(record.asset_id) : null,
      campaign_id: record.campaign_id || null,
      brand_id: record.brand_id || options.brandId,
      channel,
      selling_axis: record.selling_axis || null,
      utm_campaign: record.utm_campaign || null,
      impressions,
      clicks,
      conversions,
      ctr: impressions > 0 ? clicks / impressions : 0,
      recorded_at: record.recorded_at || new Date().toISOString(),
    });
    inserted += 1;
  }
  return { inserted, brand_id: options.brandId };
}

export function proposeStrategyWeights(
  metrics: StrategyMetricsInput[],
  options: { minImpressions?: number } = {},
): StrategyWeightsProposal {
  const minImpressions = options.minImpressions ?? 100;
  const grouped = new Map<
    string,
    { impressions: number; clicks: number; conversions: number }
  >();
  for (const metric of metrics) {
    const axis = String(metric.selling_axis ?? "unspecified");
    const group = grouped.get(axis) ?? { impressions: 0, clicks: 0, conversions: 0 };
    group.impressions += Number(metric.impressions ?? 0);
    group.clicks += Number(metric.clicks ?? 0);
    group.conversions += Number(metric.conversions ?? 0);
    grouped.set(axis, group);
  }
  const rawAxes = [...grouped.entries()].map(([axis, totals]) => {
    const ctr = totals.impressions > 0 ? totals.clicks / totals.impressions : 0;
    const conversionRate = totals.clicks > 0 ? totals.conversions / totals.clicks : 0;
    const status: "active" | "watch" =
      totals.impressions < minImpressions ? "watch" : "active";
    const rawScore = status === "active" ? totals.conversions * 3 + totals.clicks + totals.impressions / 1000 : 0;
    return {
      selling_axis: axis,
      impressions: totals.impressions,
      clicks: totals.clicks,
      conversions: totals.conversions,
      ctr,
      conversion_rate: conversionRate,
      status,
      rawScore,
    };
  });
  const rawTotal = rawAxes.reduce((sum, axis) => sum + axis.rawScore, 0);
  const axes: StrategyWeightAxisProposal[] = rawAxes.map((axis) => ({
    selling_axis: axis.selling_axis,
    impressions: axis.impressions,
    clicks: axis.clicks,
    conversions: axis.conversions,
    ctr: axis.ctr,
    conversion_rate: axis.conversion_rate,
    status: axis.status,
    suggested_weight:
      axis.status === "active" && rawTotal > 0 ? axis.rawScore / rawTotal : 0,
  }));
  return {
    min_impressions: minImpressions,
    generated_at: new Date().toISOString(),
    axes,
    proposals: axes,
  };
}

export function metricsRowsToProposals(
  rows: PerformanceMetricRow[],
  options: { minImpressions?: number } = {},
): StrategyWeightsProposal {
  return proposeStrategyWeights(rows, options);
}
