/**
 * Bot digests（proposal §3.4 / §4.1 / §9.2）。
 *
 * - effective_bot_digest：只 hash 會影響安全／模型／權限／執行的 canonical merged config。
 *   不含 description / display_name / 原始 base/override 檔 sha256。
 * - display_digest：顯示 metadata（display_name / description）。
 * - 保序：profiles / prompt_modules / skills（不排序、不去重）。
 * - 無序 set：capabilities.tools / proposal_kinds / a2a.*.allow（排序 + 去重）。
 * - role_execution_context_digest / policy_digest：Phase 1 chat 與 audit 用；只 hash 內容與
 *   會影響執行的事實（不含 display-only metadata）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { CampaignProjectOverrides, ModelBinding } from "../../shared/types";
import type { BotA2AConfig, BotBudget, BotCapabilities, BotMergedConfig, BotPurpose } from "../../shared/bot-types";
import { canonicalJson } from "./assistant-harness-router";
import {
  ASSISTANT_LAYER2_RULE_IDS,
  ASSISTANT_PROMPT_MODULE_IDS,
  ASSISTANT_PROMPT_MODULE_TEXT,
  BOT_UNCONDITIONAL_RULE_IDS,
} from "./assistant-harness-router";
export { BOT_UNCONDITIONAL_RULE_IDS } from "./assistant-harness-router";
import { sha256Text } from "./yaml-guard";
import { loadEffectiveRoleOverlay, loadEffectiveRoleProfile } from "../engine/override-resolver";
import { resolveEffectiveHarness } from "./harness-assembler";

export const BOT_EFFECTIVE_DIGEST_VERSION = "bot-effective-v4" as const;
export const BOT_DISPLAY_DIGEST_VERSION = "bot-display-v1" as const;
export const PROJECT_CONFIG_DIGEST_VERSION = "project-model-config-v1" as const;
export const BOT_RESOLVED_MODEL_DIGEST_VERSION = "bot-resolved-model-v2" as const;
export const ROLE_EXEC_CONTEXT_DIGEST_VERSION = "role-exec-context-v1" as const;
export const POLICY_DIGEST_VERSION = "policy-v1" as const;

export interface NormalizedBinding {
  provider: string;
  model: string;
  thinking: string;
  max_tokens?: number;
}

export function normalizeBindingForDigest(binding: ModelBinding | null | undefined): NormalizedBinding | null {
  if (!binding) return null;
  const out: NormalizedBinding = {
    provider: binding.provider,
    model: binding.model,
    thinking: binding.thinking ?? "off",
  };
  if (binding.max_tokens !== undefined) out.max_tokens = binding.max_tokens;
  return out;
}

function normalizedPurposeOverrides(
  overrides: Partial<Record<BotPurpose, ModelBinding>> | undefined,
): Record<string, NormalizedBinding> {
  const out: Record<string, NormalizedBinding> = {};
  if (!overrides) return out;
  for (const key of Object.keys(overrides).sort()) {
    const binding = overrides[key as BotPurpose];
    if (!binding) continue;
    out[key] = normalizeBindingForDigest(binding)!;
  }
  return out;
}

export function sortUniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function normalizeCapabilitiesForDigest(caps: BotCapabilities): { tools: string[]; proposal_kinds: string[] } {
  return {
    tools: sortUniqueStrings(caps.tools ?? []),
    proposal_kinds: sortUniqueStrings(caps.proposal_kinds ?? []),
  };
}

export function normalizeA2AForDigest(a2a: BotA2AConfig): {
  inbox: { allow: string[]; max_hops: number };
  outbox: { allow: string[] };
  auto_reply: false;
} {
  return {
    inbox: { allow: sortUniqueStrings(a2a.inbox?.allow ?? []), max_hops: a2a.inbox?.max_hops ?? 1 },
    outbox: { allow: sortUniqueStrings(a2a.outbox?.allow ?? []) },
    auto_reply: false,
  };
}

export function normalizeBudgetForDigest(budget: BotBudget | null | undefined): {
  max_cost_usd_per_day: number | null;
  max_turns: number | null;
} {
  return {
    max_cost_usd_per_day: budget?.max_cost_usd_per_day ?? null,
    max_turns: budget?.max_turns ?? null,
  };
}

/** §3.4 canonical effective digest 材料（只含安全／模型／權限／執行欄位）。 */
export function effectiveBotDigestMaterial(config: BotMergedConfig): Record<string, unknown> {
  return {
    digest_version: BOT_EFFECTIVE_DIGEST_VERSION,
    id: config.id,
    kind: config.kind,
    role_ref: config.role_ref,
    status: config.status,
    model_binding: normalizeBindingForDigest(config.model_binding),
    purpose_overrides: normalizedPurposeOverrides(config.purpose_overrides),
    // 保序欄位：不排序、不 dedup（duplicate 由 registry validator 拒絕）
    profiles: [...config.profiles],
    prompt_modules: [...config.prompt_modules],
    skills: [...config.skills],
    capabilities: normalizeCapabilitiesForDigest(config.capabilities),
    a2a: normalizeA2AForDigest(config.a2a),
    budget: normalizeBudgetForDigest(config.budget),
  };
}

export function computeEffectiveBotDigest(config: BotMergedConfig): string {
  return sha256Text(canonicalJson(effectiveBotDigestMaterial(config)));
}

export function computeDisplayDigest(input: {
  id: string;
  display_name: string;
  description: string;
}): string {
  return sha256Text(
    canonicalJson({
      digest_version: BOT_DISPLAY_DIGEST_VERSION,
      id: input.id,
      display_name: input.display_name,
      description: input.description,
    }),
  );
}

export function computeBotSectionDigests(config: BotMergedConfig): {
  model_section_digest: string;
  capability_section_digest: string;
  a2a_section_digest: string;
  prompt_section_digest: string;
} {
  return {
    model_section_digest: sha256Text(
      canonicalJson({
        digest_version: "bot-section-model-v1",
        model_binding: normalizeBindingForDigest(config.model_binding),
        purpose_overrides: normalizedPurposeOverrides(config.purpose_overrides),
      }),
    ),
    capability_section_digest: sha256Text(
      canonicalJson({
        digest_version: "bot-section-capability-v1",
        capabilities: normalizeCapabilitiesForDigest(config.capabilities),
      }),
    ),
    a2a_section_digest: sha256Text(
      canonicalJson({
        digest_version: "bot-section-a2a-v1",
        a2a: normalizeA2AForDigest(config.a2a),
      }),
    ),
    prompt_section_digest: sha256Text(
      canonicalJson({
        digest_version: "bot-section-prompt-v1",
        profiles: [...config.profiles],
        prompt_modules: [...config.prompt_modules],
        skills: [...config.skills],
      }),
    ),
  };
}

/** 無專案時的固定 project_config_digest（§4.1）。 */
export const EMPTY_PROJECT_CONFIG_DIGEST = sha256Text(
  canonicalJson({ digest_version: PROJECT_CONFIG_DIGEST_VERSION, project: null }),
);

function canonicalRecord<T>(record: Record<string, T> | undefined | null): Record<string, T> | null {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  const keys = Object.keys(record).sort();
  if (keys.length === 0) return {};
  const out: Record<string, T> = {};
  for (const key of keys) out[key] = record[key]!;
  return out;
}

export interface ProjectConfigDigestInput {
  tenant: string;
  brandId?: string | null;
  campaignId?: string | null;
  stageId?: string | null;
  roleRef?: string | null;
  overrides?: CampaignProjectOverrides | null;
}

export function computeProjectConfigDigest(input: ProjectConfigDigestInput): string {
  const hasProject = Boolean(input.brandId && input.campaignId);
  if (!hasProject) return EMPTY_PROJECT_CONFIG_DIGEST;
  const overrides = input.overrides ?? null;
  return sha256Text(
    canonicalJson({
      digest_version: PROJECT_CONFIG_DIGEST_VERSION,
      tenant: input.tenant,
      brand: input.brandId ?? null,
      campaign: input.campaignId ?? null,
      stage: input.stageId ?? null,
      role_ref: input.roleRef ?? null,
      role_bindings: canonicalRecord(overrides?.role_bindings),
      stage_models: canonicalRecord(overrides?.stage_models),
      checker_stage_models: canonicalRecord(overrides?.checker_stage_models),
    }),
  );
}

export interface ResolvedModelDigestInput {
  effective_bot_digest: string;
  project_config_digest: string;
  purpose: BotPurpose;
  provider: string;
  model: string;
  thinking: string;
  max_tokens?: number;
  model_source: string;
  source_ref: string;
  capabilities: readonly string[];
}

export function computeResolvedModelDigest(input: ResolvedModelDigestInput): string {
  return sha256Text(
    canonicalJson({
      digest_version: BOT_RESOLVED_MODEL_DIGEST_VERSION,
      effective_bot_digest: input.effective_bot_digest,
      project_config_digest: input.project_config_digest,
      purpose: input.purpose,
      provider: input.provider,
      model: input.model,
      thinking: input.thinking,
      max_tokens: input.max_tokens ?? null,
      model_source: input.model_source,
      source_ref: input.source_ref,
      capabilities: sortUniqueStrings(input.capabilities),
    }),
  );
}

// ── role execution context digest / policy digest（Phase 1 chat + audit）────────

function skillContentSha256(
  name: string,
  opts: { tenantDir?: string | null; registryDir?: string | null; homeSkillsDir?: string | null },
): string {
  const candidates: string[] = [];
  if (opts.tenantDir) {
    candidates.push(path.join(opts.tenantDir, "overrides", "skills", name, "SKILL.md"));
    candidates.push(path.join(opts.tenantDir, "skills", name, "SKILL.md"));
  }
  if (opts.registryDir) {
    candidates.push(path.join(opts.registryDir, "skills", name, "SKILL.md"));
  }
  // 與 composeSkills 相同的候選順序：explicit homeSkillsDir 優先於環境／預設 home。
  if (opts.homeSkillsDir) {
    candidates.push(path.join(opts.homeSkillsDir, name, "SKILL.md"));
  }
  const homeDirs = [
    process.env.MKT_SKILLS_DIR,
    path.join(os.homedir(), ".agents", "skills"),
  ].filter((dir): dir is string => Boolean(dir));
  if (!opts.homeSkillsDir) {
    for (const dir of homeDirs) candidates.push(path.join(dir, name, "SKILL.md"));
  }
  for (const file of candidates) {
    try {
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        return sha256Text(fs.readFileSync(file, "utf8"));
      }
    } catch {
      // continue
    }
  }
  // 缺內容不得當正常配置（fail closed）；不得用合成的 missing hash 掩蓋。
  throw new Error(`SKILL_CONTENT_MISSING：找不到 skill「${name}」的 SKILL.md，無法計算 role execution context digest`);
}

export interface RoleExecutionContextDigestInput {
  tenant: string;
  bot_id: string;
  role_ref: string | null;
  purpose: BotPurpose;
  scope?: {
    brand?: string | null;
    campaign?: string | null;
    stage?: string | null;
    mode?: string | null;
  };
  prompt_modules: readonly string[];
  skills: readonly string[];
  tenantDir?: string | null;
  registryDir?: string | null;
  project_skill_overrides?: Record<string, unknown> | null;
  /**
   * Phase 2B headless：caller 直接傳入實際編譯進 prompt 的內容，避免 resolver 另路重猜。
   * 未提供時維持 Phase 1／2A 的舊載入語義。
   */
  role_overlay_text?: string;
  role_profile_record?: Record<string, unknown> | null;
  /** 實際 composed skills（依 composeSkills 輸出順序，含內容 sha256）。 */
  compiled_skills?: ReadonlyArray<{ name: string; content_sha256: string }>;
  /** 實際編譯的 prompt modules（headless 通常為空陣列）。 */
  compiled_prompt_modules?: ReadonlyArray<{ id: string; content_sha256: string }>;
  /** composeSkills 使用的 homeSkillsDir（與實際 compose 候選順序一致）。 */
  home_skills_dir?: string | null;
}

export function computeRoleExecutionContextDigest(input: RoleExecutionContextDigestInput): string {
  let effectiveRoleProfile: Record<string, unknown> | null = null;
  let overlaySha: string | null = null;
  const compiledSkillHashes = input.compiled_skills
    ? new Map(input.compiled_skills.map((item) => [item.name, item.content_sha256]))
    : null;
  const roleSkillHash = (id: string): string =>
    compiledSkillHashes?.get(id) ??
    skillContentSha256(id, {
      tenantDir: input.tenantDir,
      registryDir: input.registryDir,
      homeSkillsDir: input.home_skills_dir,
    });

  const buildEffectiveRoleProfile = (profile: Record<string, unknown>): Record<string, unknown> => {
    const profileSkills = Array.isArray(profile.skills)
      ? (profile.skills as unknown[]).filter((s): s is string => typeof s === "string")
      : [];
    // headless caller 已傳入實際 compose 的 skills → role_skills 直接反映實際執行順序與內容，
    // 不另外重讀 profile 上未被本次 prompt 使用的 skill（避免 digest 與實際 prompt 脫鉤）。
    const roleSkills =
      input.compiled_skills !== undefined
        ? input.compiled_skills.map((item) => ({
            id: item.name,
            content_sha256: item.content_sha256,
          }))
        : profileSkills.map((id) => ({ id, content_sha256: roleSkillHash(id) }));
    return {
      output_rules: profile.output_rules ?? null,
      hard_boundaries: profile.hard_boundaries ?? null,
      persona_settings: profile.persona_settings ?? null,
      role_skills: roleSkills,
    };
  };

  if (input.role_profile_record !== undefined) {
    effectiveRoleProfile = input.role_profile_record
      ? buildEffectiveRoleProfile(input.role_profile_record)
      : null;
  } else if (input.role_ref && input.registryDir) {
    // fail closed：role profile／role skill 內容／overlay 缺失或無法解析一律抛錯，
    // 不得吞成 null 讓 route 以空 digest 通過（proposal §4.1；review P1-4）。
    const loaded = loadEffectiveRoleProfile(input.registryDir, input.role_ref, input.tenantDir ?? undefined);
    effectiveRoleProfile = buildEffectiveRoleProfile(loaded.profile as unknown as Record<string, unknown>);
  }
  if (input.role_overlay_text !== undefined) {
    overlaySha = sha256Text(input.role_overlay_text);
  } else if (input.role_ref && input.registryDir) {
    const overlay = loadEffectiveRoleOverlay(input.registryDir, input.role_ref, input.tenantDir ?? undefined);
    overlaySha = sha256Text(overlay.overlay);
  }
  const knownModules = new Set<string>(ASSISTANT_PROMPT_MODULE_IDS);
  const compiledPromptModules =
    input.compiled_prompt_modules !== undefined
      ? input.compiled_prompt_modules.map((item) => ({
          id: item.id,
          content_sha256: item.content_sha256,
        }))
      : input.prompt_modules
          .filter((id) => knownModules.has(id))
          .map((id) => ({
            id,
            content_sha256: sha256Text(
              ASSISTANT_PROMPT_MODULE_TEXT[id as keyof typeof ASSISTANT_PROMPT_MODULE_TEXT],
            ),
          }));
  const compiledSkills =
    input.compiled_skills !== undefined
      ? input.compiled_skills.map((item) => ({
          name: item.name,
          content_sha256: item.content_sha256,
        }))
      : input.skills.map((name) => ({
          name,
          content_sha256: skillContentSha256(name, {
            tenantDir: input.tenantDir,
            registryDir: input.registryDir,
            homeSkillsDir: input.home_skills_dir,
          }),
        }));
  return sha256Text(
    canonicalJson({
      digest_version: ROLE_EXEC_CONTEXT_DIGEST_VERSION,
      tenant: input.tenant,
      bot_id: input.bot_id,
      role_ref: input.role_ref,
      purpose: input.purpose,
      scope: {
        brand: input.scope?.brand ?? null,
        campaign: input.scope?.campaign ?? null,
        stage: input.scope?.stage ?? null,
        mode: input.scope?.mode ?? null,
      },
      effective_role_profile: effectiveRoleProfile,
      effective_overlay_sha256: overlaySha,
      project_skill_overrides: input.project_skill_overrides ?? null,
      compiled_prompt_modules: compiledPromptModules,
      compiled_skills: compiledSkills,
    }),
  );
}

export interface PolicyDigestInput {
  registryDir: string;
  tenantDir?: string | null;
  brand?: string | null;
}

export function computePolicyDigest(input: PolicyDigestInput): string {
  const profilesDir = path.join(input.registryDir, "harness-router", "profiles");
  const profiles: Array<{ id: string; profile_revision: number }> = [];
  try {
    if (fs.existsSync(profilesDir)) {
      for (const entry of fs.readdirSync(profilesDir)) {
        if (!entry.endsWith(".yaml") && !entry.endsWith(".yml")) continue;
        try {
          const parsed = parseYaml(fs.readFileSync(path.join(profilesDir, entry), "utf8")) as Record<string, unknown> | null;
          if (!parsed) continue;
          profiles.push({
            id: String(parsed.id ?? entry.replace(/\.ya?ml$/, "")),
            profile_revision: Number(parsed.profile_revision ?? 1),
          });
        } catch {
          // ignore individual profile
        }
      }
    }
  } catch {
    // ignore
  }
  profiles.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let toolsSha: string | null = null;
  try {
    const toolsFile = path.join(input.registryDir, "harness-router", "tools.yaml");
    if (fs.existsSync(toolsFile)) toolsSha = sha256Text(fs.readFileSync(toolsFile, "utf8"));
  } catch {
    toolsSha = null;
  }
  const harnessRegistryRevision = sha256Text(
    canonicalJson({ digest_version: "harness-registry-v1", profiles, tools_sha256: toolsSha }),
  );
  const ruleVersions: Record<string, number> = {};
  for (const id of [...ASSISTANT_LAYER2_RULE_IDS, ...BOT_UNCONDITIONAL_RULE_IDS]) ruleVersions[id] = 1;
  const layer2RulesDigest = sha256Text(
    canonicalJson({ digest_version: "layer2-rules-v1", rule_versions: ruleVersions }),
  );
  let brandPolicyDigest: string | null = null;
  if (input.tenantDir && input.brand) {
    const brandDir = path.join(input.tenantDir, "brands", input.brand);
    const fileSha = (file: string): string | null => {
      try {
        return fs.existsSync(file) ? sha256Text(fs.readFileSync(file, "utf8")) : null;
      } catch {
        return null;
      }
    };
    brandPolicyDigest = sha256Text(
      canonicalJson({
        digest_version: "brand-policy-v1",
        brand_sha256: fileSha(path.join(brandDir, "brand.yaml")),
        gate_rules_sha256: fileSha(path.join(brandDir, "gate-rules.yaml")),
      }),
    );
  }
  let piBaseGateDigest: string | null = null;
  if (input.tenantDir) {
    try {
      const brandDir = input.brand ? path.join(input.tenantDir, "brands", input.brand) : undefined;
      const effective = resolveEffectiveHarness(input.registryDir, input.tenantDir, brandDir);
      piBaseGateDigest = sha256Text(canonicalJson({ digest_version: "pi-base-gate-v1", effective }));
    } catch {
      piBaseGateDigest = null;
    }
  }
  return sha256Text(
    canonicalJson({
      digest_version: POLICY_DIGEST_VERSION,
      harness_registry_revision: harnessRegistryRevision,
      layer2_rules_digest: layer2RulesDigest,
      brand_policy_digest: brandPolicyDigest,
      pi_base_gate_digest: piBaseGateDigest,
      tool_manifest_digest: toolsSha,
    }),
  );
}
