import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export const CORE_SKILL_WHITELIST = [
  "product-marketing",
  "competitor-profiling",
  "customer-research",
  "offers",
  "marketing-council",
  "marketing-plan",
  "content-strategy",
  "launch",
  "copywriting",
  "social",
  "copy-editing",
  "reverse-engineer-marketing",
  "market-research",
  "image",
  "video",
  "marketing-loops",
  "analytics",
  "ab-testing",
  "marketing-psychology",
] as const;

export type CoreSkillName = (typeof CORE_SKILL_WHITELIST)[number];

export class SkillCompositionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillCompositionError";
  }
}

export interface ComposedReference {
  path: string;
  absolutePath: string;
  content: string;
  sha256: string;
}

export interface ComposedSkill {
  name: string;
  source: "tenant" | "registry" | "home";
  dir: string;
  skillMdPath: string;
  content: string;
  sha256: string;
  references: ComposedReference[];
}

export interface ComposeSkillsOptions {
  tenantDir?: string;
  registryDir: string;
  homeSkillsDir?: string;
  names: string[];
  references?: Record<string, string[]>;
  allowNonWhitelist?: boolean;
}

export interface ComposedSkills {
  skills: ComposedSkill[];
  combinedContent: string;
  hashes: Record<string, string>;
}

function sha256(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function isPathInside(root: string, target: string): boolean {
  const absRoot = path.resolve(root);
  const absTarget = path.resolve(target);
  const prefix = absRoot.endsWith(path.sep) ? absRoot : absRoot + path.sep;
  return absTarget === absRoot || absTarget.startsWith(prefix);
}

function assertSafeReference(referencePath: string): string {
  if (!referencePath || referencePath.includes("\0")) {
    throw new SkillCompositionError("reference 路徑不可為空或含 NUL");
  }
  const normalized = referencePath.replace(/\\/g, "/");
  if (path.isAbsolute(normalized) || normalized.split("/").some((part) => part === "..")) {
    throw new SkillCompositionError(`reference 路徑逃逸：${referencePath}`);
  }
  return normalized;
}

function readReference(skillDir: string, referencePath: string): ComposedReference {
  const safe = assertSafeReference(referencePath);
  const abs = path.resolve(skillDir, safe);
  if (!isPathInside(skillDir, abs)) {
    throw new SkillCompositionError(`reference 路徑逃逸：${referencePath}`);
  }
  if (!fs.existsSync(abs)) {
    throw new SkillCompositionError(`找不到 reference：${referencePath}`);
  }
  const real = fs.realpathSync(abs);
  if (!isPathInside(fs.realpathSync(skillDir), real)) {
    throw new SkillCompositionError(`reference symlink 逃逸：${referencePath}`);
  }
  const content = fs.readFileSync(real, "utf8");
  return {
    path: safe,
    absolutePath: real,
    content,
    sha256: sha256(content),
  };
}

/** skill 名稱路徑安全：拒絕分隔符與穿越（tenant override 路徑隔離的前提）。 */
function assertSafeSkillName(name: string): void {
  if (
    !name ||
    name.includes("\0") ||
    name.includes("/") ||
    name.includes("\\") ||
    name.split(".").some((seg) => seg === "..") ||
    name.startsWith(".")
  ) {
    throw new SkillCompositionError(`skill 名稱不合法：${name}`);
  }
}

export function composeSkills(options: ComposeSkillsOptions): ComposedSkills {
  const whitelist = new Set<string>(CORE_SKILL_WHITELIST);
  const homeSkillsDir =
    options.homeSkillsDir ??
    process.env.MKT_SKILLS_DIR ??
    path.join(os.homedir(), ".agents", "skills");
  const skills: ComposedSkill[] = [];
  const hashes: Record<string, string> = {};

  for (const name of options.names) {
    if (!options.allowNonWhitelist && !whitelist.has(name)) {
      throw new SkillCompositionError(`skill 不在 M1 核心白名單：${name}`);
    }
    assertSafeSkillName(name);
    // 優先序：tenant overrides/skills（install_skill 寫入處）→ tenant/skills → registry → home。
    const candidates: Array<{ source: ComposedSkill["source"]; dir: string }> = [];
    if (options.tenantDir) {
      candidates.push({ source: "tenant", dir: path.join(options.tenantDir, "overrides", "skills", name) });
      candidates.push({ source: "tenant", dir: path.join(options.tenantDir, "skills", name) });
    }
    candidates.push({ source: "registry", dir: path.join(options.registryDir, "skills", name) });
    candidates.push({ source: "home", dir: path.join(homeSkillsDir, name) });

    let found: { source: ComposedSkill["source"]; dir: string; skillMd: string } | undefined;
    for (const candidate of candidates) {
      const skillMd = path.join(candidate.dir, "SKILL.md");
      if (fs.existsSync(skillMd) && fs.statSync(skillMd).isFile()) {
        found = { source: candidate.source, dir: candidate.dir, skillMd };
        break;
      }
    }
    if (!found) {
      const sourceOrder = candidates.map((c) => `${c.source}/skills`).join(" → ");
      throw new SkillCompositionError(`找不到 skill：${name}（已查詢 ${sourceOrder}）`);
    }
    const content = fs.readFileSync(found.skillMd, "utf8");
    const skillSha = sha256(content);
    hashes[`${name}/SKILL.md`] = skillSha;

    const refPaths = options.references?.[name] ?? [];
    const references = refPaths.map((ref) => {
      const composed = readReference(found.dir, ref);
      hashes[`${name}/${composed.path}`] = composed.sha256;
      return composed;
    });

    skills.push({
      name,
      source: found.source,
      dir: found.dir,
      skillMdPath: found.skillMd,
      content,
      sha256: skillSha,
      references,
    });
  }

  const combinedParts: string[] = [];
  for (const skill of skills) {
    combinedParts.push(`## SKILL: ${skill.name} (source=${skill.source})\n\n${skill.content.trim()}`);
    for (const ref of skill.references) {
      combinedParts.push(`### REFERENCE: ${skill.name}/${ref.path}\n\n${ref.content.trim()}`);
    }
  }

  return {
    skills,
    combinedContent: combinedParts.join("\n\n---\n\n"),
    hashes,
  };
}
