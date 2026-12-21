import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { BrandConfig, GateRules } from "../tenant/workspace";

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
  stage?: string;
  description?: string;
  skills?: string[];
  output_rules?: Record<string, unknown>;
  [key: string]: unknown;
}

export function loadRoleOverlay(registryDir: string, roleRef: string): string {
  const file = path.join(registryDir, "roles", roleRef, "overlay.md");
  if (!fs.existsSync(file)) {
    throw new Error(`找不到角色 overlay（${roleRef}）：${file}`);
  }
  return fs.readFileSync(file, "utf8");
}

export function loadRoleProfile(registryDir: string, roleRef: string): RoleProfile {
  const file = path.join(registryDir, "roles", roleRef, "profile.yaml");
  if (!fs.existsSync(file)) {
    throw new Error(`找不到角色 profile（${roleRef}）：${file}`);
  }
  return (parseYaml(fs.readFileSync(file, "utf8")) ?? {}) as RoleProfile;
}

export function loadSchemaFile(registryDir: string, schemaName: string): Record<string, unknown> {
  const file = path.join(registryDir, "schemas", schemaName);
  if (!fs.existsSync(file)) {
    throw new Error(`找不到 JSON Schema：${file}`);
  }
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

export function loadPipeline(registryDir: string, pipelineId: string): PipelineDefinition {
  const file = path.join(registryDir, "pipelines", `${pipelineId}.yaml`);
  if (!fs.existsSync(file)) {
    throw new Error(`找不到 pipeline 定義：${file}`);
  }
  const parsed = parseYaml(fs.readFileSync(file, "utf8")) as PipelineDefinition | null;
  if (!parsed || !Array.isArray(parsed.stages) || parsed.stages.length === 0) {
    throw new Error(`pipeline 定義缺少 stages：${file}`);
  }
  return parsed;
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
  lines.push("不得捏造統計、案例、客戶見證、使用者數、營收或成效；無來源的數字不得寫入對外產出。");
  lines.push("台灣繁體中文；不用誇飾、驚嘆號或恐嚇行銷。");
  return lines.join("\n");
}

export function safeTimestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}
