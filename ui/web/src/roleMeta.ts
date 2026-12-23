import type { RoleSummary } from "../../../shared/types";

export function roleKind(role?: RoleSummary | null): "exec" | "review" {
  if (!role) return "exec";
  if ((role.ref ?? "").startsWith("reviewers/")) return "review";
  if (role.stage && /^CHECKER/i.test(role.stage)) return "review";
  return "exec";
}

export function roleLabel(role?: RoleSummary | null): string {
  if (!role) return "";
  return role.display_name || role.name || role.id || role.ref || "";
}

export function roleStageId(role?: RoleSummary | null): string | null {
  if (!role) return null;
  const ref = role.ref ?? role.id;
  const byRef: Record<string, string> = {
    "pm-macro": "S1A_PM_MACRO",
    "pm-product": "S1B_PM_PRODUCT",
    strategist: "S2_STRATEGY",
    copywriter: "S3_COPY",
    "art-director": "S4_CREATIVE",
    "video-director": "S5_PRODUCTION",
    "visual-production": "S5_PRODUCTION",
    "distribution-ops": "S6_VAULT",
    "asset-indexer": "S6_VAULT",
    "reviewers/positioning-auditor": "S1B_PM_PRODUCT",
    "reviewers/strategy-auditor": "S2_STRATEGY",
    "reviewers/copy-auditor": "S3_COPY",
    "reviewers/brief-auditor": "S4_CREATIVE",
    "reviewers/vlm-visual-qa": "S5_PRODUCTION",
  };
  if (byRef[ref] !== undefined) return byRef[ref];
  if (role.stage && role.stage.startsWith("S")) return role.stage;
  return null;
}

export function roleStageNumber(role?: RoleSummary | null): string {
  const stageId = roleStageId(role);
  if (!stageId) return roleKind(role) === "review" ? "S5" : "S3";
  if (stageId.startsWith("S1")) return "S1";
  if (stageId.startsWith("S2")) return "S2";
  if (stageId.startsWith("S3")) return "S3";
  if (stageId.startsWith("S4")) return "S4";
  if (stageId.startsWith("S5")) return "S5";
  if (stageId.startsWith("S6")) return "S6";
  return "S3";
}

export const MODEL_SLOTS = [
  { alias: "reasoning-high", label: "策略推理主力" },
  { alias: "creative-copy", label: "創意文案主力" },
  { alias: "balanced", label: "平衡通用" },
  { alias: "fast-cheap", label: "高速低價" },
  { alias: "vision-qa", label: "視覺品檢 (VLM)" },
];

export function skillLabel(name: string): string {
  const clean = name.replace(/^.*\//, "").replace(/[-_]/g, " ");
  return clean.replace(/\b\w/g, (c) => c.toUpperCase());
}

const EXEC_ORDER = [
  "pm-macro",
  "pm-product",
  "strategist",
  "copywriter",
  "art-director",
  "video-director",
  "distribution-ops",
];

const REVIEW_ORDER = [
  "reviewers/positioning-auditor",
  "reviewers/strategy-auditor",
  "reviewers/copy-auditor",
  "reviewers/brief-auditor",
  "reviewers/vlm-visual-qa",
];

export function sortRolesForRail<T extends { ref?: string; id?: string }>(roles: T[]): T[] {
  const sortList = (list: T[], order: string[]): T[] =>
    [...list].sort((a, b) => {
      const ar = a.ref ?? a.id ?? "";
      const br = b.ref ?? b.id ?? "";
      const ai = order.indexOf(ar);
      const bi = order.indexOf(br);
      if (ai !== -1 || bi !== -1) {
        if (ai === -1) return 1;
        if (bi === -1) return -1;
        return ai - bi;
      }
      return ar.localeCompare(br);
    });
  const exec = roles.filter((r) => roleKind(r as never) === "exec");
  const review = roles.filter((r) => roleKind(r as never) === "review");
  return [...sortList(exec, EXEC_ORDER), ...sortList(review, REVIEW_ORDER)];
}
