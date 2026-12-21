import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadEffectivePipeline,
  loadEffectiveRoleOverlay,
  loadEffectiveRoleProfile,
  resolveRolePaths,
} from "../core/engine/override-resolver";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

function setup(): { registryDir: string; tenantDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mkt-override-"));
  roots.push(root);
  const registryDir = path.join(root, "registry");
  const tenantDir = path.join(root, "tenants", "demo-tenant");
  writeFile(
    path.join(registryDir, "roles", "reviewers", "copy-auditor", "profile.yaml"),
    `id: reviewers/copy-auditor
name: Base Copy Auditor
stage: S3_COPY
description: base
skills:
  - base-a
  - base-b
output_rules:
  must_use_tools: [submit_contract]
  allowed_tools: [submit_contract, read_input]
  forbidden_tools: [write_draft, edit]
`,
  );
  writeFile(
    path.join(registryDir, "roles", "reviewers", "copy-auditor", "overlay.md"),
    "BASE OVERLAY",
  );
  writeFile(
    path.join(tenantDir, "overrides", "roles", "reviewers", "copy-auditor", "profile.override.yaml"),
    `name: Tenant Copy Auditor
description: tenant override
skills_remove: [base-b]
skills_add: [tenant-x, base-a]
output_rules:
  forbidden_tools: []
  must_use_tools: [write_draft, submit_contract]
  allowed_tools: [write_draft, submit_contract, read_input]
`,
  );
  writeFile(
    path.join(tenantDir, "overrides", "roles", "reviewers", "copy-auditor", "overlay.append.md"),
    "TENANT APPEND",
  );
  writeFile(
    path.join(registryDir, "pipelines", "full-launch.yaml"),
    `id: full-launch
mode: pro
stages:
  - id: BASE
    role: base
    skills: []
    requires_contracts: []
    provides: base@v1
    schema: base.schema.json
    artifact: base.json
`,
  );
  writeFile(
    path.join(tenantDir, "overrides", "pipelines", "full-launch.yaml"),
    `id: full-launch
mode: pro
stages:
  - id: TENANT_STAGE
    role: tenant-role
    skills: [tenant-x]
    requires_contracts: []
    provides: tenant@v1
    schema: base.schema.json
    artifact: tenant.json
`,
  );
  return { registryDir, tenantDir };
}

describe("override-resolver", () => {
  it("resolveRolePaths 回傳 base 與 override 路徑", () => {
    const { registryDir, tenantDir } = setup();
    const paths = resolveRolePaths(registryDir, "reviewers/copy-auditor", tenantDir);
    expect(paths.baseProfilePath).toContain(path.join("roles", "reviewers", "copy-auditor", "profile.yaml"));
    expect(paths.overrideProfilePath).toContain(
      path.join("overrides", "roles", "reviewers", "copy-auditor", "profile.override.yaml"),
    );
    expect(paths.overrideOverlayPath).toContain("overlay.append.md");
  });

  it("skills_remove / skills_add 採 patch 語意並去重，其他安全欄位覆寫", () => {
    const { registryDir, tenantDir } = setup();
    const result = loadEffectiveRoleProfile(registryDir, "reviewers/copy-auditor", tenantDir);
    expect(result.hasOverride).toBe(true);
    expect(result.profile.skills).toEqual(["base-a", "tenant-x"]);
    expect(result.profile.name).toBe("Tenant Copy Auditor");
    expect(result.baseProfile.skills).toEqual(["base-a", "base-b"]);
    expect(result.overriddenFields).toEqual(expect.arrayContaining(["name", "description", "skills", "output_rules"]));
  });

  it("forbidden_tools 為不可覆寫聯集，reviewer 無法用 override 取得 write_draft", () => {
    const { registryDir, tenantDir } = setup();
    const result = loadEffectiveRoleProfile(registryDir, "reviewers/copy-auditor", tenantDir);
    expect(result.forbiddenToolsLocked).toEqual(expect.arrayContaining(["write_draft", "edit"]));
    const rules = result.profile.output_rules as Record<string, unknown>;
    expect(rules.forbidden_tools).toEqual(expect.arrayContaining(["write_draft", "edit"]));
    expect(rules.must_use_tools).toEqual(["submit_contract"]);
    expect(rules.allowed_tools).toEqual(["submit_contract", "read_input"]);
  });

  it("overlay.append.md 以固定分隔註解尾部追加", () => {
    const { registryDir, tenantDir } = setup();
    const result = loadEffectiveRoleOverlay(registryDir, "reviewers/copy-auditor", tenantDir);
    expect(result.hasOverride).toBe(true);
    expect(result.baseOverlay).toBe("BASE OVERLAY");
    expect(result.appendContent).toBe("TENANT APPEND");
    expect(result.overlay).toBe(
      "BASE OVERLAY\n\n---\n\n<!-- TENANT OVERRIDE APPEND -->\n\nTENANT APPEND",
    );
  });

  it("tenant 的 pipeline override 優先於引擎 base pipeline", () => {
    const { registryDir, tenantDir } = setup();
    const base = loadEffectivePipeline(registryDir, "full-launch");
    expect(base.stages.map((stage) => stage.id)).toEqual(["BASE"]);
    const overridden = loadEffectivePipeline(registryDir, "full-launch", tenantDir);
    expect(overridden.stages.map((stage) => stage.id)).toEqual(["TENANT_STAGE"]);
    expect(overridden.stages[0]?.role).toBe("tenant-role");
  });
});
