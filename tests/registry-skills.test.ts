import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { composeSkills, SkillCompositionError } from "../core/runtime/skill-composer";

const registryDir = path.join(process.cwd(), "registry");
const fixtureSkillsDir = path.join(process.cwd(), "tests", "fixtures", "skills");
const tempDirs: string[] = [];

function emptyHomeDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mkt-empty-home-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("registry skills：market-research 內建技能", () => {
  it("沒有 home skills 時可由 registry 載入 market-research", () => {
    const home = emptyHomeDir();
    const result = composeSkills({
      registryDir,
      homeSkillsDir: home,
      names: ["market-research"],
    });
    expect(result.skills).toHaveLength(1);
    const skill = result.skills[0]!;
    expect(skill.name).toBe("market-research");
    expect(skill.source).toBe("registry");
    expect(skill.content).toContain("name: market-research");
    expect(skill.content).toContain("資訊缺口標記原則");
    expect(skill.content).toContain("Headless 執行規範");
  });

  it("full-launch 與 quick-campaign 的 S0_CATALOG 技能皆可解析", () => {
    const home = emptyHomeDir();
    for (const pipelineFile of ["full-launch.yaml", "quick-campaign.yaml"]) {
      const file = path.join(registryDir, "pipelines", pipelineFile);
      const parsed = parseYaml(fs.readFileSync(file, "utf8")) as {
        stages?: Array<{ id?: string; skills?: string[] }>;
      };
      const s0 = parsed.stages?.find((stage) => stage.id === "S0_CATALOG");
      expect(s0).toBeTruthy();
      const names = s0?.skills ?? [];
      expect(names).toContain("market-research");
      const result = composeSkills({
        registryDir,
        homeSkillsDir: fixtureSkillsDir,
        names,
      });
      const byName = new Map(result.skills.map((skill) => [skill.name, skill]));
      expect(byName.get("market-research")?.source).toBe("registry");
      if (names.includes("reverse-engineer-marketing")) {
        expect(byName.get("reverse-engineer-marketing")?.source).toBe("home");
      }
    }
  });

  it("缺少 skill 的錯誤訊息為抽象來源順序，不包含本機絕對路徑", () => {
    const home = emptyHomeDir();
    let caught: Error | undefined;
    try {
      composeSkills({
        registryDir,
        homeSkillsDir: home,
        names: ["analytics"],
      });
    } catch (error) {
      caught = error as Error;
    }
    expect(caught).toBeInstanceOf(SkillCompositionError);
    const message = caught?.message ?? "";
    expect(message).toContain("registry/skills");
    expect(message).toContain("home/skills");
    expect(message).not.toContain(home);
    expect(message).not.toContain(registryDir);
    expect(message).not.toMatch(/\/Users\/|\/tmp\/|\/var\/|C:\\\\/);
  });
});
