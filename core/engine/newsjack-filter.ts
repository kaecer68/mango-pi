import crypto from "node:crypto";
import type {
  AntiFatigueSnapshotDto,
  EditorialPlanDto,
  NewsjackBriefDto,
  NewsjackCandidateDto,
  NewsjackEvaluationDto,
  PerspectiveLens,
} from "../../shared/types";
import { PERSPECTIVE_LENSES } from "./editorial-cadence";

export const BUILTIN_CRISIS_TERMS = [
  "天災",
  "地震",
  "地震傷亡",
  "空難",
  "墜機",
  "傷亡",
  "死亡",
  "死亡事故",
  "罹難",
  "罹難者",
  "重大火警",
  "火警",
  "火災",
  "恐攻",
  "恐怖攻擊",
  "醫療危機",
  "疫情",
  "洪水",
  "颱風災情",
  "土石流",
  "爆炸",
  "槍擊",
  "戰爭",
  "難民",
  "病逝",
  "猝逝",
  "意外身亡",
  "重大傷亡",
];

const LENS_LABELS: Record<PerspectiveLens, string> = {
  contrarian: "反直覺觀點",
  practitioner: "實戰一步解法",
  futurist: "趨勢預判",
  empathy: "人性共情故事",
  simplifier: "極簡圖解",
};

function normalize(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function candidateText(candidate: NewsjackCandidateDto): string {
  return [candidate.title, candidate.summary, candidate.source].filter(Boolean).join(" ").toLowerCase();
}

export function deriveNewsjackFingerprint(candidate: NewsjackCandidateDto): string {
  const provided = typeof candidate.fingerprint === "string" ? candidate.fingerprint.trim() : "";
  if (provided) return provided;
  const title = typeof candidate.title === "string" ? candidate.title.trim() : "";
  const digest = crypto.createHash("sha256").update(title).digest("hex").slice(0, 12);
  return `nj_${digest}`;
}

function chooseLens(snapshot: AntiFatigueSnapshotDto): PerspectiveLens {
  const recommended = snapshot.recommended_next_slot?.perspective_lens;
  if (
    recommended &&
    PERSPECTIVE_LENSES.includes(recommended) &&
    !snapshot.overused_lenses.includes(recommended)
  ) {
    return recommended;
  }
  const candidates = PERSPECTIVE_LENSES.filter(
    (lens) => !snapshot.overused_lenses.includes(lens),
  );
  const pool = candidates.length > 0 ? candidates : [...PERSPECTIVE_LENSES];
  return (
    [...pool].sort(
      (a, b) =>
        Number(snapshot.lens_counts[a] ?? 0) - Number(snapshot.lens_counts[b] ?? 0),
    )[0] ?? "practitioner"
  );
}

export function evaluateNewsjackCandidate(
  candidate: NewsjackCandidateDto,
  plan: EditorialPlanDto,
  snapshot: AntiFatigueSnapshotDto,
): NewsjackEvaluationDto {
  const title = typeof candidate.title === "string" ? candidate.title.trim() : "";
  const fingerprint = deriveNewsjackFingerprint({ ...candidate, title });
  const text = candidateText({ ...candidate, title });

  const forbidden = [
    ...new Set([
      ...(plan.newsjack_forbidden_topics ?? []).map((item) => item.trim()).filter(Boolean),
      ...BUILTIN_CRISIS_TERMS,
    ]),
  ];
  const crisisHits = forbidden.filter((term) => {
    const needle = term.toLowerCase();
    return needle.length > 0 && text.includes(needle);
  });
  if (crisisHits.length > 0) {
    return {
      status: "rejected_crisis",
      reason: `命中危機／悲劇禁蹭詞：${crisisHits.join("、")}`,
      candidate: { ...candidate, title },
      fingerprint,
      matched_forbidden: crisisHits,
      matched_crisis_term: crisisHits[0],
    };
  }

  const keywords = (plan.newsjack_keywords ?? []).map((item) => item.trim()).filter(Boolean);
  const matchedKeywords = keywords.filter((keyword) =>
    text.includes(keyword.toLowerCase()),
  );
  if (keywords.length > 0 && matchedKeywords.length === 0) {
    return {
      status: "rejected_low_relevance",
      reason: "未命中任何品牌時事關注關鍵字",
      candidate: { ...candidate, title },
      fingerprint,
      matched_keywords: [],
    };
  }

  const topicFingerprint = fingerprint.startsWith("nj_") ? fingerprint : `nj_${fingerprint}`;
  const blocked = new Set(
    (snapshot.blocked_fingerprints ?? []).map((item) => normalize(item)).filter(Boolean),
  );
  if (blocked.has(normalize(fingerprint)) || blocked.has(normalize(topicFingerprint))) {
    return {
      status: "rejected_cooldown",
      reason: `命中冷卻中指紋：${fingerprint}`,
      candidate: { ...candidate, title },
      fingerprint,
      matched_blocked_fingerprint: blocked.has(normalize(fingerprint))
        ? fingerprint
        : topicFingerprint,
    };
  }

  const lens = chooseLens(snapshot);
  const slot = snapshot.recommended_next_slot;
  const pillar =
    plan.pillars.find((item) => item.id === slot?.pillar_id) ?? plan.pillars[0]!;
  const brief: NewsjackBriefDto = {
    title: title || "時事借勢候選",
    angle: `以「${title || "今日熱點"}」作為前 3 秒停頓鉤子，用「${LENS_LABELS[lens]}」視角翻譯成對目標受眾明天生活的真實影響，連回「${pillar.name}」支柱；結尾只保留單一主 CTA。`,
    pillar_id: pillar.id,
    pillar_name: pillar.name,
    perspective_lens: lens,
    source_trigger: "newsjack",
    topic_fingerprint: topicFingerprint,
    suggested_carriers:
      Array.isArray(slot?.preferred_carriers) && slot.preferred_carriers.length > 0
        ? slot.preferred_carriers
        : ["social_post", "comic_4panel"],
    safety_note:
      "僅產出待人工確認的借勢母本提案，不自動對外發文；不得消費天災或人倫悲劇。",
    draft_only: true,
  };
  return {
    status: "approved_brief",
    reason:
      matchedKeywords.length > 0
        ? `符合關注關鍵字（${matchedKeywords.join("、")}）且未命中冷卻指紋`
        : "未設定關鍵字限制，且未命中冷卻指紋",
    candidate: { ...candidate, title },
    fingerprint,
    matched_keywords: matchedKeywords,
    newsjack_brief: brief,
  };
}

export function evaluateNewsjackCandidates(options: {
  plan: EditorialPlanDto;
  snapshot: AntiFatigueSnapshotDto;
  candidates: NewsjackCandidateDto[];
}): {
  results: NewsjackEvaluationDto[];
  approved_briefs: NewsjackBriefDto[];
  counts: Record<string, number>;
} {
  const results = options.candidates.map((candidate) =>
    evaluateNewsjackCandidate(candidate, options.plan, options.snapshot),
  );
  const approvedBriefs = results
    .map((result) => result.newsjack_brief)
    .filter((brief): brief is NewsjackBriefDto => Boolean(brief));
  const counts: Record<string, number> = {
    total: results.length,
    approved_brief: 0,
    rejected_crisis: 0,
    rejected_low_relevance: 0,
    rejected_cooldown: 0,
  };
  for (const result of results) {
    counts[result.status] = (counts[result.status] ?? 0) + 1;
  }
  return { results, approved_briefs: approvedBriefs, counts };
}
