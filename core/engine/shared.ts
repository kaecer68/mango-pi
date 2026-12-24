import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { BrandConfig, GateRules } from "../tenant/workspace";
import {
  loadEffectivePipeline,
  loadEffectiveRoleOverlay,
  loadEffectiveRoleProfile,
} from "./override-resolver";

export interface StageDefinition {
  id: string;
  name?: string;
  role: string;
  executor?: string;
  skills: string[];
  requires_contracts: string[];
  provides: string;
  schema: string;
  artifact: string;
  extra_artifacts?: Array<{ from_field: string; artifact: string }>;
  pointer_fields?: string[];
  checker_role?: string | null;
  checker_skills?: string[];
  deterministic_gate?: boolean;
  human_gate?: boolean;
  gate_group?: string;
  model_alias?: string;
  instructions?: string;
  max_auto_revisions?: number;
  max_turns?: number;
  checker_max_turns?: number;
}

export interface PipelineDefinition {
  id: string;
  name?: string;
  mode: "pro" | "lite";
  max_auto_revisions?: number;
  default_model_alias?: string;
  description?: string;
  stages: StageDefinition[];
}

export interface TaskDefinition {
  id: string;
  name?: string;
  role: string;
  skills: string[];
  schema: string;
  artifact: string;
  pointer_fields?: string[];
  deterministic_gate?: boolean;
  checker_role?: string | null;
  checker_skills?: string[];
  max_auto_revisions?: number;
  model_alias?: string;
  description?: string;
  instructions?: string;
}

export interface RoleProfile {
  id?: string;
  name?: string;
  display_name?: string;
  stage?: string;
  description?: string;
  skills?: string[];
  default_model_alias?: string;
  /** 明確模型綁定（SSOT §9.1）；runtime 角色執行唯一依據，缺則報 ROLE_MODEL_NOT_CONFIGURED。 */
  model_binding?: import("../../shared/types").ModelBinding;
  default_max_turns?: number;
  ref_vlm_optional?: boolean;
  ref_vlm?: boolean;
  internal_probe?: boolean;
  role_meta?: {
    stage_home?: string;
    owns?: string[];
    handoff?: string[];
    intel_type?: string;
    [key: string]: unknown;
  };
  output_rules?: Record<string, unknown>;
  [key: string]: unknown;
}

export function loadRoleOverlay(
  registryDir: string,
  roleRef: string,
  tenantDir?: string,
): string {
  return loadEffectiveRoleOverlay(registryDir, roleRef, tenantDir).overlay;
}

export function loadRoleProfile(
  registryDir: string,
  roleRef: string,
  tenantDir?: string,
): RoleProfile {
  return loadEffectiveRoleProfile(registryDir, roleRef, tenantDir).profile;
}

export function loadSchemaFile(registryDir: string, schemaName: string): Record<string, unknown> {
  const file = path.join(registryDir, "schemas", schemaName);
  if (!fs.existsSync(file)) {
    throw new Error(`找不到 JSON Schema：${file}`);
  }
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

export function loadPipeline(
  registryDir: string,
  pipelineId: string,
  tenantDir?: string,
): PipelineDefinition {
  return loadEffectivePipeline(registryDir, pipelineId, tenantDir);
}

export function loadTaskDefinition(registryDir: string, taskName: string): TaskDefinition {
  const file = path.join(registryDir, "tasks", `${taskName}.yaml`);
  if (!fs.existsSync(file)) {
    throw new Error(`找不到 task 定義：${file}`);
  }
  const parsed = parseYaml(fs.readFileSync(file, "utf8")) as TaskDefinition | null;
  if (!parsed || !parsed.role || !parsed.schema || !parsed.artifact) {
    throw new Error(`task 定義格式不完整：${file}`);
  }
  return parsed;
}

export function normalizeContractName(name: string): string {
  return name.split("@")[0] ?? name;
}

export function buildBrandNonNegotiables(brand: BrandConfig, rules: GateRules): string {
  const lines: string[] = [];
  lines.push(`品牌：${brand.display_name ?? brand.name}（${brand.brand_id}）`);
  if (brand.compliance_level) lines.push(`合規等級：${brand.compliance_level}`);
  const zeroTolerance = [
    ...(brand.entity_rules?.zero_tolerance_terms ?? []),
    ...(rules.zero_tolerance_terms ?? []),
  ];
  if (zeroTolerance.length > 0) {
    lines.push(`零容忍停用詞（任何位置都阻擋，無否定豁免）：${[...new Set(zeroTolerance)].join("、")}`);
  }
  const banned = rules.banned_words ?? [];
  if (banned.length > 0) {
    lines.push(`禁用詞（除有否定詞前後豁免外一律阻擋）：${banned.join("、")}`);
  }
  const blockedChannels = rules.blocked_channels ?? [];
  if (blockedChannels.length > 0) {
    lines.push(`本季禁發渠道：${blockedChannels.join("、")}`);
  }
  const channelLimitEntries = Object.entries(rules.channel_limits ?? {}).filter(
    ([, limit]) => limit?.min !== undefined || limit?.max !== undefined,
  );
  if (channelLimitEntries.length > 0) {
    const formatted = channelLimitEntries.map(([ch, limit]) => {
      if (limit.min !== undefined && limit.max !== undefined) {
        return `${ch} ${limit.min}–${limit.max} 字`;
      }
      if (limit.max !== undefined) {
        return `${ch} 最多 ${limit.max} 字`;
      }
      return `${ch} 至少 ${limit.min} 字`;
    });
    lines.push(`各渠道字數上限（Gate 1A 嚴格檢查）：${formatted.join("、")}`);
  }
  const displayName = brand.entity_rules?.display_name ?? brand.display_name ?? brand.name;
  const alternate = brand.entity_rules?.alternate_name;
  lines.push(`品牌實體寫法：${displayName}${alternate ? `（中文別名僅限「${alternate}」）` : ""}`);
  if (brand.entity_rules?.forbidden_same_as?.length) {
    lines.push(`不得把母公司帳號放進 sameAs：${brand.entity_rules.forbidden_same_as.join("、")}`);
  }
  if (brand.primary_cta) lines.push(`主 CTA：${brand.primary_cta}`);
  if (brand.secondary_cta) lines.push(`次 CTA：${brand.secondary_cta}`);
  if (brand.public_contacts?.length) {
    lines.push(`可公開聯絡白名單：${brand.public_contacts.join("、")}`);
  }
  lines.push("L1 法定硬死線（永不放寬）：禁止捏造客觀統計、假見證、假案例、違法醫療或金融宣稱、無來源數字與零容忍停用詞。");
  lines.push("不得捏造統計、案例、客戶見證、使用者數、營收或成效；無來源的數字不得寫入對外產出。");
  const appetite = brand.risk_appetite ?? "bold";
  if (appetite === "safe") {
    lines.push("L2 風險胃納（safe 穩健保守）：語氣克制審慎，避免驚嘆號、誇飾修辭與高張力焦慮語氣；以可信事實與低風險承諾為主。");
  } else if (appetite === "wild") {
    lines.push("L2 風險胃納（wild 破格高張力）：最大化停頓感與情緒爆發力；允許強焦慮張力、反直覺挑戰舊習慣、戲劇化比喻與驚嘆號；只嚴守 L1 法定硬死線，不得自我閹割成平淡說明書。");
  } else {
    lines.push("L2 風險胃納（bold 進攻破圈，預設）：允許強烈場景代入、真實損失代價（Cost of Inaction）、銳利對比與合理主觀修辭（合法商業吹噓 Puffery）；絕不把真實商業代價誤當成恐嚇。");
  }
  lines.push("語言：台灣繁體中文。");
  return lines.join("\n");
}

export function safeTimestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}
