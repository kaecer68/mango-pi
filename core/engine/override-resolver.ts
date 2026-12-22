import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { PipelineDefinition, RoleProfile } from "./shared";

export interface RolePaths {
  roleRef: string;
  baseRoleDir: string;
  baseProfilePath: string;
  baseOverlayPath: string;
  overrideRoleDir: string | null;
  overrideProfilePath: string | null;
  overrideOverlayPath: string | null;
  baseDir: string;
  baseProfile: string;
  baseOverlay: string;
  overrideDir: string | null;
  overrideProfile: string | null;
  overrideOverlay: string | null;
}

export interface EffectiveRoleProfileResult {
  profile: RoleProfile;
  baseProfile: RoleProfile;
  hasOverride: boolean;
  overridePath: string | null;
  overriddenFields: string[];
  forbiddenToolsLocked: string[];
}

export interface EffectiveRoleOverlayResult {
  overlay: string;
  baseOverlay: string;
  appendContent: string | null;
  hasOverride: boolean;
  overridePath: string | null;
}

const CONTROL_FIELDS = new Set(["skills", "skills_add", "skills_remove", "output_rules"]);

function uniqueStrings(values: unknown[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (typeof value === "string" && value.length > 0 && !out.includes(value)) out.push(value);
  }
  return out;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export function resolveRolePaths(
  registryDir: string,
  roleRef: string,
  tenantDir?: string,
): RolePaths {
  const baseRoleDir = path.join(registryDir, "roles", roleRef);
  const baseProfilePath = path.join(baseRoleDir, "profile.yaml");
  const baseOverlayPath = path.join(baseRoleDir, "overlay.md");
  const overrideRoleDir = tenantDir
    ? path.join(tenantDir, "overrides", "roles", roleRef)
    : null;
  const overrideProfilePath = overrideRoleDir
    ? path.join(overrideRoleDir, "profile.override.yaml")
    : null;
  const overrideOverlayPath = overrideRoleDir
    ? path.join(overrideRoleDir, "overlay.append.md")
    : null;
  return {
    roleRef,
    baseRoleDir,
    baseProfilePath,
    baseOverlayPath,
    overrideRoleDir,
    overrideProfilePath,
    overrideOverlayPath,
    baseDir: baseRoleDir,
    baseProfile: baseProfilePath,
    baseOverlay: baseOverlayPath,
    overrideDir: overrideRoleDir,
    overrideProfile: overrideProfilePath,
    overrideOverlay: overrideOverlayPath,
  };
}

export function tenantCustomRoleDir(tenantDir: string, roleRef: string): string {
  return path.join(tenantDir, "overrides", "roles", roleRef);
}

export function resolveEffectiveRoleProfilePath(
  registryDir: string,
  roleRef: string,
  tenantDir?: string,
): string | null {
  const paths = resolveRolePaths(registryDir, roleRef, tenantDir);
  if (paths.overrideProfilePath && fs.existsSync(paths.overrideProfilePath)) {
    return paths.overrideProfilePath;
  }
  if (tenantDir) {
    const customProfile = path.join(tenantCustomRoleDir(tenantDir, roleRef), "profile.yaml");
    if (fs.existsSync(customProfile)) return customProfile;
  }
  if (fs.existsSync(paths.baseProfilePath)) return paths.baseProfilePath;
  return null;
}

export function resolveEffectiveRoleOverlayPath(
  registryDir: string,
  roleRef: string,
  tenantDir?: string,
): string | null {
  const paths = resolveRolePaths(registryDir, roleRef, tenantDir);
  if (fs.existsSync(paths.baseOverlayPath)) return paths.baseOverlayPath;
  if (tenantDir) {
    const customOverlay = path.join(tenantCustomRoleDir(tenantDir, roleRef), "overlay.md");
    if (fs.existsSync(customOverlay)) return customOverlay;
  }
  return null;
}

export function loadEffectiveRoleProfile(
  registryDir: string,
  roleRef: string,
  tenantDir?: string,
): EffectiveRoleProfileResult {
  const paths = resolveRolePaths(registryDir, roleRef, tenantDir);
  let baseProfilePath = paths.baseProfilePath;
  if (!fs.existsSync(baseProfilePath) && tenantDir) {
    const customProfilePath = path.join(tenantCustomRoleDir(tenantDir, roleRef), "profile.yaml");
    if (fs.existsSync(customProfilePath)) baseProfilePath = customProfilePath;
  }
  if (!fs.existsSync(baseProfilePath)) {
    throw new Error(`找不到角色 profile（${roleRef}）：${baseProfilePath}`);
  }
  const baseProfile = (parseYaml(fs.readFileSync(baseProfilePath, "utf8")) ?? {}) as RoleProfile;

  let overrideProfile: RoleProfile | null = null;
  const hasOverride = Boolean(paths.overrideProfilePath && fs.existsSync(paths.overrideProfilePath));
  if (hasOverride && paths.overrideProfilePath) {
    overrideProfile = (parseYaml(fs.readFileSync(paths.overrideProfilePath, "utf8")) ?? {}) as RoleProfile;
  }

  const overriddenFields: string[] = [];
  const profile: RoleProfile = { ...baseProfile };

  if (overrideProfile) {
    for (const [key, value] of Object.entries(overrideProfile)) {
      if (value === undefined) continue;
      if (CONTROL_FIELDS.has(key)) continue;
      (profile as Record<string, unknown>)[key] = value;
      overriddenFields.push(key);
    }

    const baseSkills = stringArray(baseProfile.skills);
    const removeSet = new Set(stringArray(overrideProfile.skills_remove));
    const skills = baseSkills.filter((skill) => !removeSet.has(skill));
    for (const skill of stringArray(overrideProfile.skills_add)) {
      if (!skills.includes(skill)) skills.push(skill);
    }
    if (Array.isArray(overrideProfile.skills) && overrideProfile.skills.length > 0) {
      for (const skill of stringArray(overrideProfile.skills)) {
        if (!skills.includes(skill)) skills.push(skill);
      }
    }
    profile.skills = skills;
    if (
      Array.isArray(overrideProfile.skills_add) ||
      Array.isArray(overrideProfile.skills_remove) ||
      Array.isArray(overrideProfile.skills)
    ) {
      overriddenFields.push("skills");
    }
  } else {
    profile.skills = stringArray(baseProfile.skills);
  }

  const baseOutputRules =
    baseProfile.output_rules && typeof baseProfile.output_rules === "object"
      ? (baseProfile.output_rules as Record<string, unknown>)
      : {};
  const overrideOutputRules =
    overrideProfile?.output_rules && typeof overrideProfile.output_rules === "object"
      ? (overrideProfile.output_rules as Record<string, unknown>)
      : null;
  const mergedOutputRules: Record<string, unknown> = {
    ...baseOutputRules,
    ...(overrideOutputRules ?? {}),
  };

  const baseForbidden = stringArray(baseOutputRules.forbidden_tools);
  const overrideForbidden = stringArray(overrideOutputRules?.forbidden_tools);
  const forbiddenToolsLocked = uniqueStrings([...baseForbidden, ...overrideForbidden]);
  const forbiddenSet = new Set(forbiddenToolsLocked);
  mergedOutputRules.forbidden_tools = forbiddenToolsLocked;

  for (const key of [
    "must_use_tools",
    "allowed_tools",
    "tools",
    "required_tools",
    "optional_tools",
  ]) {
    if (Array.isArray(mergedOutputRules[key])) {
      mergedOutputRules[key] = stringArray(mergedOutputRules[key]).filter(
        (tool) => !forbiddenSet.has(tool),
      );
    }
  }
  profile.output_rules = mergedOutputRules;
  if (overrideOutputRules) overriddenFields.push("output_rules");

  // 若 profile 頂層也有工具白名單或 forbidden_tools，同樣套用不可覆寫聯集。
  const topForbidden = uniqueStrings([
    ...stringArray((baseProfile as Record<string, unknown>).forbidden_tools),
    ...stringArray((overrideProfile as Record<string, unknown> | null)?.forbidden_tools),
  ]);
  if (topForbidden.length > 0) {
    const topSet = new Set([...forbiddenSet, ...topForbidden]);
    (profile as Record<string, unknown>).forbidden_tools = [...topSet];
    for (const key of ["tools", "allowed_tools", "must_use_tools"]) {
      if (Array.isArray((profile as Record<string, unknown>)[key])) {
        (profile as Record<string, unknown>)[key] = stringArray(
          (profile as Record<string, unknown>)[key],
        ).filter((tool) => !topSet.has(tool));
      }
    }
  }

  return {
    profile,
    baseProfile,
    hasOverride,
    overridePath: hasOverride ? paths.overrideProfilePath : null,
    overriddenFields: [...new Set(overriddenFields)],
    forbiddenToolsLocked,
  };
}

export function loadEffectiveRoleOverlay(
  registryDir: string,
  roleRef: string,
  tenantDir?: string,
): EffectiveRoleOverlayResult {
  const paths = resolveRolePaths(registryDir, roleRef, tenantDir);
  let baseOverlayPath = paths.baseOverlayPath;
  if (!fs.existsSync(baseOverlayPath) && tenantDir) {
    const customOverlayPath = path.join(tenantCustomRoleDir(tenantDir, roleRef), "overlay.md");
    if (fs.existsSync(customOverlayPath)) baseOverlayPath = customOverlayPath;
  }
  if (!fs.existsSync(baseOverlayPath)) {
    throw new Error(`找不到角色 overlay（${roleRef}）：${baseOverlayPath}`);
  }
  let baseOverlay = fs.readFileSync(baseOverlayPath, "utf8");
  const baseOverlayIsCustom = baseOverlayPath !== paths.baseOverlayPath;
  if (baseOverlayIsCustom) {
    // 自訂租戶角色：overlay.md 即為有效 overlay，不再附加 TENANT OVERRIDE 區段。
    const hasAppend = Boolean(paths.overrideOverlayPath && fs.existsSync(paths.overrideOverlayPath));
    if (!hasAppend || !paths.overrideOverlayPath) {
      return {
        overlay: baseOverlay,
        baseOverlay,
        appendContent: null,
        hasOverride: false,
        overridePath: null,
      };
    }
    const appendContent = fs.readFileSync(paths.overrideOverlayPath, "utf8");
    return {
      overlay: `${baseOverlay}\n\n---\n\n<!-- TENANT OVERRIDE APPEND -->\n\n${appendContent}`,
      baseOverlay,
      appendContent,
      hasOverride: true,
      overridePath: paths.overrideOverlayPath,
    };
  }
  const hasOverride = Boolean(paths.overrideOverlayPath && fs.existsSync(paths.overrideOverlayPath));
  if (!hasOverride || !paths.overrideOverlayPath) {
    return {
      overlay: baseOverlay,
      baseOverlay,
      appendContent: null,
      hasOverride: false,
      overridePath: null,
    };
  }
  const appendContent = fs.readFileSync(paths.overrideOverlayPath, "utf8");
  const overlay = `${baseOverlay}\n\n---\n\n<!-- TENANT OVERRIDE APPEND -->\n\n${appendContent}`;
  return {
    overlay,
    baseOverlay,
    appendContent,
    hasOverride: true,
    overridePath: paths.overrideOverlayPath,
  };
}

export function loadEffectivePipeline(
  registryDir: string,
  pipelineId: string,
  tenantDir?: string,
): PipelineDefinition {
  const overridePath = tenantDir
    ? path.join(tenantDir, "overrides", "pipelines", `${pipelineId}.yaml`)
    : null;
  const basePath = path.join(registryDir, "pipelines", `${pipelineId}.yaml`);
  const file = overridePath && fs.existsSync(overridePath) ? overridePath : basePath;
  if (!fs.existsSync(file)) {
    throw new Error(`找不到 pipeline 定義：${file}`);
  }
  const parsed = parseYaml(fs.readFileSync(file, "utf8")) as PipelineDefinition | null;
  if (!parsed || !Array.isArray(parsed.stages) || parsed.stages.length === 0) {
    throw new Error(`pipeline 定義缺少 stages：${file}`);
  }
  return parsed;
}
