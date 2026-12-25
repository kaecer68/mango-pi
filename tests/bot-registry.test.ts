/**
 * Phase 1 Bot Registry / digest / bot_id grammar 測試（proposal §2.5 / §3 / §13 A12–A15、I1、I5、J6、J10、J11）。
 * 全部使用 temp tenants / temp registry；不呼叫任何 provider API。
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  botIdFromSafeDir,
  botIdSafeDir,
  parseBotId,
} from "../core/runtime/bot-id";
import {
  BotRegistryFatalError,
  findBotEntry,
  loadBotEntry,
  loadBotRegistry,
} from "../core/runtime/bot-registry";
import { normalizeBindingForDigest } from "../core/runtime/bot-digest";
import { normalizeModelBinding } from "../shared/model-binding";
import { loadEffectiveRoleProfile } from "../core/engine/override-resolver";
import { createUiApp } from "../ui/server";
import { repoRoot } from "./helpers/test-utils";
import {
  json,
  makeTempRegistryCopy,
  makeTempTenants,
  writeTenantBotOverride,
  writeTenantRoleOverride,
} from "./helpers/bot-test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

const ROLES = [
  "art-director",
  "copywriter",
  "distribution-ops",
  "pm-macro",
  "pm-product",
  "site-crawler",
  "strategist",
  "video-director",
  "reviewers/brief-auditor",
  "reviewers/copy-auditor",
  "reviewers/positioning-auditor",
  "reviewers/strategy-auditor",
  "reviewers/vlm-visual-qa",
];

function editBotYaml(registryDir: string, botId: string, mutate: (doc: Record<string, any>) => void): void {
  const file = path.join(registryDir, "bots", botIdSafeDir(botId), "bot.yaml");
  const doc = parseYaml(fs.readFileSync(file, "utf8")) as Record<string, any>;
  mutate(doc);
  fs.writeFileSync(file, stringifyYaml(doc), "utf8");
}

describe("bot_id grammar / injective safe_dir（§2.5、J6、J10）", () => {
  it("合法 bot_id：role 內建、reviewers、orchestrator、workspace-assistant", () => {
    for (const id of [
      "role:copywriter",
      "role:reviewers/vlm-visual-qa",
      "role:foo.bar_baz-1",
      "orchestrator",
      "workspace-assistant",
    ]) {
      expect(parseBotId(id)).toBe(id);
    }
  });

  it("不合法 bot_id：超長、空白、大寫、多層 >3、..、穿越、未解碼 %", () => {
    const bad = [
      "",
      "role:",
      "role:Copywriter",
      "role:../etc",
      "role:foo/../bar",
      "role:a/b/c/d/e",
      "role: foo",
      "role:foo bar",
      "Role:copywriter",
      "copywriter",
      "orchestrator/x",
      `role:${"a".repeat(130)}`,
      "role:foo%2Fbar",
      "role:foo\\bar",
      "role:foo\u0000bar",
      "/role:copywriter",
    ];
    for (const id of bad) {
      expect(() => parseBotId(id), id).toThrow();
    }
  });

  it("safe_dir 是 injective 且可逆：role:foo/bar 與 role:foo__bar 不碰撞", () => {
    const a = botIdSafeDir("role:foo/bar");
    const b = botIdSafeDir("role:foo__bar");
    expect(a).not.toBe(b);
    expect(a.startsWith("sd_")).toBe(true);
    expect(botIdFromSafeDir(a)).toBe("role:foo/bar");
    expect(botIdFromSafeDir(b)).toBe("role:foo__bar");
    expect(botIdFromSafeDir("sd_!!!")).toBeNull();
    expect(botIdFromSafeDir("not-a-safe-dir")).toBeNull();
    expect(botIdSafeDir("role:reviewers/vlm-visual-qa")).toMatch(/^sd_[A-Za-z0-9_-]+$/);
  });
});

describe("registry：13 內建 role bot 與 role model_binding 逐一相同（I1）", () => {
  it("base registry 有 13 role bots + orchestrator + workspace-assistant；primary 與 role profile 相同", () => {
    const regDir = makeTempRegistryCopy(cleanups);
    const entries = loadBotRegistry({ registryDir: regDir, baseOnly: true });
    const roleEntries = entries.filter((entry) => entry.bot_id.startsWith("role:"));
    expect(roleEntries).toHaveLength(13);
    expect(entries.some((entry) => entry.bot_id === "orchestrator")).toBe(true);
    expect(entries.some((entry) => entry.bot_id === "workspace-assistant")).toBe(true);
    for (const ref of ROLES) {
      const entry = findBotEntry(entries, `role:${ref}`)!;
      expect(entry.available, `${ref} 應可用：${entry.available ? "" : entry.message}`).toBe(true);
      if (!entry.available) continue;
      const profile = loadEffectiveRoleProfile(regDir, ref).profile;
      const expected = normalizeModelBinding(profile.model_binding);
      expect(normalizeBindingForDigest(entry.bot.config.model_binding)).toEqual(
        normalizeBindingForDigest(expected),
      );
    }
  });

  it("orchestrator 未設定 model_binding（unconfigured）；workspace-assistant 也未設定", () => {
    const regDir = makeTempRegistryCopy(cleanups);
    const orche = loadBotEntry({ registryDir: regDir, botId: "orchestrator", baseOnly: true })!;
    const ws = loadBotEntry({ registryDir: regDir, botId: "workspace-assistant", baseOnly: true })!;
    expect(orche.available && orche.bot.config.model_binding).toBeNull();
    expect(ws.available && ws.bot.config.model_binding).toBeNull();
  });
});

describe("effective_bot_digest（§3.4、A12、A13、A14、A15）", () => {
  it("display_name / description-only 修改：effective_bot_digest 不變、display_digest 變（A12/A14）", () => {
    const regDir = makeTempRegistryCopy(cleanups);
    const before = loadBotEntry({ registryDir: regDir, botId: "role:copywriter", baseOnly: true })!;
    expect(before.available).toBe(true);
    if (!before.available) return;
    editBotYaml(regDir, "role:copywriter", (doc) => {
      doc.display_name = "文案設計（顯示改名）";
      doc.description = "只改說明，不影響安全欄位";
    });
    const after = loadBotEntry({ registryDir: regDir, botId: "role:copywriter", baseOnly: true })!;
    expect(after.available).toBe(true);
    if (!after.available) return;
    expect(after.bot.effective_bot_digest).toBe(before.bot.effective_bot_digest);
    expect(after.bot.display_digest).not.toBe(before.bot.display_digest);
  });

  it("模型欄位變更 → effective_bot_digest 改變（A14）", () => {
    const regDir = makeTempRegistryCopy(cleanups);
    const tenants = makeTempTenants(cleanups);
    const before = loadBotEntry({ registryDir: regDir, botId: "role:copywriter", tenantDir: path.join(tenants.tenantsRoot, "demo-tenant") })!;
    expect(before.available).toBe(true);
    if (!before.available) return;
    writeTenantRoleOverride(tenants.tenantsRoot, "demo-tenant", "copywriter", {
      provider: "custom-openai",
      model: "m-primary",
      thinking: "low",
    });
    writeTenantBotOverride(tenants.tenantsRoot, "demo-tenant", "role:copywriter", [
      "model_binding:",
      "  provider: custom-openai",
      "  model: m-primary",
      "  thinking: low",
    ]);
    const after = loadBotEntry({ registryDir: regDir, botId: "role:copywriter", tenantDir: path.join(tenants.tenantsRoot, "demo-tenant") })!;
    expect(after.available).toBe(true);
    if (!after.available) return;
    expect(after.bot.effective_bot_digest).not.toBe(before.bot.effective_bot_digest);
  });

  it("無序 set 順序不變（capabilities.tools / a2a.allow）；保序欄位（prompt_modules / profiles）順序改變即變 digest（A13/A15）", () => {
    const regDir = makeTempRegistryCopy(cleanups);
    const before = loadBotEntry({ registryDir: regDir, botId: "role:art-director", baseOnly: true })!;
    expect(before.available).toBe(true);
    if (!before.available) return;
    editBotYaml(regDir, "role:art-director", (doc) => {
      doc.capabilities.tools = [...doc.capabilities.tools].reverse();
    });
    const reorderedSets = loadBotEntry({ registryDir: regDir, botId: "role:art-director", baseOnly: true })!;
    expect(reorderedSets.available).toBe(true);
    if (!reorderedSets.available) return;
    expect(reorderedSets.bot.effective_bot_digest).toBe(before.bot.effective_bot_digest);

    editBotYaml(regDir, "role:art-director", (doc) => {
      doc.prompt_modules = [...doc.prompt_modules].reverse();
    });
    const reorderedPrompt = loadBotEntry({ registryDir: regDir, botId: "role:art-director", baseOnly: true })!;
    expect(reorderedPrompt.available).toBe(true);
    if (!reorderedPrompt.available) return;
    expect(reorderedPrompt.bot.effective_bot_digest).not.toBe(reorderedSets.bot.effective_bot_digest);

    // profiles 順序（Layer 1 auto 選序）也是保序
    const copyBefore = loadBotEntry({ registryDir: regDir, botId: "role:copywriter", baseOnly: true })!;
    expect(copyBefore.available).toBe(true);
    editBotYaml(regDir, "role:copywriter", (doc) => {
      doc.profiles = [...doc.profiles].reverse();
    });
    const copyAfter = loadBotEntry({ registryDir: regDir, botId: "role:copywriter", baseOnly: true })!;
    expect(copyAfter.available).toBe(true);
    if (!copyBefore.available || !copyAfter.available) return;
    expect(copyAfter.bot.effective_bot_digest).not.toBe(copyBefore.bot.effective_bot_digest);
  });

  it("重複 prompt_modules / skills 由 validator 拒絕（不靠 digest dedup）（A15）", () => {
    const regDir = makeTempRegistryCopy(cleanups);
    editBotYaml(regDir, "role:copywriter", (doc) => {
      doc.prompt_modules = ["base-assistant", "scope-boundary", "base-assistant"];
    });
    const entry = loadBotEntry({ registryDir: regDir, botId: "role:copywriter", baseOnly: true })!;
    expect(entry.available).toBe(false);
    if (entry.available) return;
    expect(entry.reason_code).toBe("INVALID_BOT_REGISTRY");
  });
});

describe("tenant override 嚴格 schema 與隔離（§3.3、§3.6、I5）", () => {
  it("不可變欄位 / 未知欄位 / 超集 / 移除安全 prompt 段 → INVALID_BOT_OVERRIDE，只隔離該 bot", () => {
    const regDir = makeTempRegistryCopy(cleanups);
    const tenants = makeTempTenants(cleanups);
    const tenantDir = path.join(tenants.tenantsRoot, "demo-tenant");

    writeTenantBotOverride(tenants.tenantsRoot, "demo-tenant", "role:copywriter", [
      "id: role:evil",
      "model_binding:",
      "  provider: custom-openai",
      "  model: m-primary",
    ]);
    const immutable = loadBotEntry({ registryDir: regDir, tenantDir, botId: "role:copywriter" })!;
    expect(immutable.available).toBe(false);
    if (!immutable.available) expect(immutable.reason_code).toBe("INVALID_BOT_OVERRIDE");
    // 其他 bot 不受影響
    const other = loadBotEntry({ registryDir: regDir, tenantDir, botId: "role:strategist" })!;
    expect(other.available).toBe(true);

    writeTenantBotOverride(tenants.tenantsRoot, "demo-tenant", "role:copywriter", [
      "model_binding:",
      "  provider: custom-openai",
      "  model: m-primary",
      "prompt_modules:",
      "  - base-assistant",
      "  - scope-boundary",
      "  - asset-workspace-system",
    ]);
    const superset = loadBotEntry({ registryDir: regDir, tenantDir, botId: "role:copywriter" })!;
    expect(superset.available).toBe(false);
    if (!superset.available) expect(superset.reason_code).toBe("INVALID_BOT_OVERRIDE");

    writeTenantBotOverride(tenants.tenantsRoot, "demo-tenant", "role:copywriter", [
      "model_binding:",
      "  provider: custom-openai",
      "  model: m-primary",
      "prompt_modules:",
      "  - base-assistant",
    ]);
    const missingSafety = loadBotEntry({ registryDir: regDir, tenantDir, botId: "role:copywriter" })!;
    expect(missingSafety.available).toBe(false);
    if (!missingSafety.available) expect(missingSafety.reason_code).toBe("INVALID_BOT_OVERRIDE");
  });

  it("singleton 只能覆寫 model_binding / purpose_overrides；status → INVALID_BOT_OVERRIDE", () => {
    const regDir = makeTempRegistryCopy(cleanups);
    const tenants = makeTempTenants(cleanups);
    const tenantDir = path.join(tenants.tenantsRoot, "demo-tenant");
    writeTenantBotOverride(tenants.tenantsRoot, "demo-tenant", "orchestrator", [
      "status: disabled",
      "model_binding:",
      "  provider: custom-openai",
      "  model: m-primary",
    ]);
    const bad = loadBotEntry({ registryDir: regDir, tenantDir, botId: "orchestrator" })!;
    expect(bad.available).toBe(false);
    if (!bad.available) expect(bad.reason_code).toBe("INVALID_BOT_OVERRIDE");

    writeTenantBotOverride(tenants.tenantsRoot, "demo-tenant", "orchestrator", [
      "model_binding:",
      "  provider: custom-openai",
      "  model: m-primary",
    ]);
    const ok = loadBotEntry({ registryDir: regDir, tenantDir, botId: "orchestrator" })!;
    expect(ok.available).toBe(true);
    if (ok.available) {
      expect(ok.bot.config.model_binding?.provider).toBe("custom-openai");
      expect(ok.bot.config.model_binding?.model).toBe("m-primary");
    }
  });

  it("單一 bot Layer 1 損壞只隔離該 bot；singleton 定義缺失 → fatal fail closed（I5）", () => {
    const regDir = makeTempRegistryCopy(cleanups);
    const copywriterFile = path.join(regDir, "bots", botIdSafeDir("role:copywriter"), "bot.yaml");
    fs.writeFileSync(copywriterFile, "schema_version: 1\nid: role:copywriter\nunknown_field: true\n", "utf8");
    const entries = loadBotRegistry({ registryDir: regDir, baseOnly: true });
    const copy = findBotEntry(entries, "role:copywriter")!;
    expect(copy.available).toBe(false);
    if (!copy.available) expect(copy.reason_code).toBe("INVALID_BOT_REGISTRY");
    expect(findBotEntry(entries, "role:strategist")!.available).toBe(true);

    fs.rmSync(path.join(regDir, "bots", botIdSafeDir("orchestrator")), { recursive: true, force: true });
    expect(() => loadBotRegistry({ registryDir: regDir, baseOnly: true })).toThrow(BotRegistryFatalError);
  });

  it("safe_dir 解碼不一致 → INVALID_BOT_ID_PATH", () => {
    const regDir = makeTempRegistryCopy(cleanups);
    // 把 copywriter 的 bot.yaml 放進 art-director 的 safe_dir（id 不一致）
    const src = path.join(regDir, "bots", botIdSafeDir("role:copywriter"), "bot.yaml");
    const dstDir = path.join(regDir, "bots", botIdSafeDir("role:art-director"));
    fs.copyFileSync(src, path.join(dstDir, "bot.yaml"));
    const entries = loadBotRegistry({ registryDir: regDir, baseOnly: true });
    const art = findBotEntry(entries, "role:art-director")!;
    expect(art.available).toBe(false);
    if (!art.available) expect(art.reason_code).toBe("INVALID_BOT_ID_PATH");
  });

  it("pending_rebuild marker → 該 bot quarantine，不可當可執行設定", () => {
    const regDir = makeTempRegistryCopy(cleanups);
    const tenants = makeTempTenants(cleanups);
    const tenantDir = path.join(tenants.tenantsRoot, "demo-tenant");
    const botDir = path.join(tenantDir, "overrides", "bots", botIdSafeDir("role:copywriter"));
    fs.mkdirSync(botDir, { recursive: true });
    fs.writeFileSync(
      path.join(botDir, "projection_state.json"),
      JSON.stringify({ state: "pending_rebuild", bot_id: "role:copywriter" }),
      "utf8",
    );
    const entry = loadBotEntry({ registryDir: regDir, tenantDir, botId: "role:copywriter" })!;
    expect(entry.available).toBe(false);
    if (!entry.available) {
      expect(entry.reason_code).toBe("PROJECTION_PENDING_REBUILD");
      expect(entry.projection_state).toBe("pending_rebuild");
    }
  });

  it("兩個 tenant 對同一 role 有不同 override → 各自投影保持各自原值（I6）", () => {
    const regDir = makeTempRegistryCopy(cleanups);
    const tenants = makeTempTenants(cleanups);
    const two = path.join(tenants.tempRoot, "tenants");
    // 建立第二個 tenant
    fs.cpSync(path.join(tenants.tenantsRoot, "demo-tenant"), path.join(two, "tenant-b"), { recursive: true });
    const tenantYaml = path.join(two, "tenant-b", "tenant.yaml");
    fs.writeFileSync(
      tenantYaml,
      fs.readFileSync(tenantYaml, "utf8").replace(/tenant_id:\s*\S+/, "tenant_id: tenant-b"),
      "utf8",
    );
    fs.rmSync(path.join(two, "tenant-b", "overrides"), { recursive: true, force: true });
    fs.rmSync(path.join(two, "tenant-b", "assets", "catalog.db"), { force: true });
    writeTenantRoleOverride(two, "demo-tenant", "copywriter", { provider: "custom-openai", model: "m-primary" });
    writeTenantBotOverride(two, "demo-tenant", "role:copywriter", [
      "model_binding:",
      "  provider: custom-openai",
      "  model: m-primary",
    ]);
    writeTenantRoleOverride(two, "tenant-b", "copywriter", { provider: "custom-openai", model: "m-custom" });
    writeTenantBotOverride(two, "tenant-b", "role:copywriter", [
      "model_binding:",
      "  provider: custom-openai",
      "  model: m-custom",
    ]);
    const a = loadBotEntry({ registryDir: regDir, tenantDir: path.join(two, "demo-tenant"), botId: "role:copywriter" })!;
    const b = loadBotEntry({ registryDir: regDir, tenantDir: path.join(two, "tenant-b"), botId: "role:copywriter" })!;
    expect(a.available && b.available).toBe(true);
    if (!a.available || !b.available) return;
    expect(a.bot.config.model_binding?.model).toBe("m-primary");
    expect(b.bot.config.model_binding?.model).toBe("m-custom");
    expect(a.bot.effective_bot_digest).not.toBe(b.bot.effective_bot_digest);
  });
});

describe("HTTP botId percent-encoding（J11）", () => {
  it("encoded reviewers id 正確路由；雙重編碼 / encoded dot / 反斜線 / NUL / 未編碼 slash 皆 400 且不讀檔", async () => {
    const tenants = makeTempTenants(cleanups);
    const app = createUiApp({
      tenantsRoot: tenants.tenantsRoot,
      registryDir: path.join(repoRoot(), "registry"),
      serveSpa: false,
    });
    const ok = await app.request("/api/bots/role%3Areviewers%2Fvlm-visual-qa?tenant=demo-tenant");
    expect(ok.status).toBe(200);
    expect((await json(ok)).bot.id).toBe("role:reviewers/vlm-visual-qa");

    for (const pathPart of [
      "role%253Acopywriter",
      "role%3Afoo%2ebar",
      "role%3Afoo%5cbar",
      "role%3Afoo%00bar",
      "role%3A..%2F..%2Fetc",
      `role%3A${"a".repeat(140)}`,
    ]) {
      const res = await app.request(`/api/bots/${pathPart}?tenant=demo-tenant`);
      expect(res.status, pathPart).toBe(400);
    }
    const slash = await app.request("/api/bots/role:reviewers/vlm-visual-qa?tenant=demo-tenant");
    expect(slash.status).toBe(400);
    const missingTenant = await app.request("/api/bots/role%3Acopywriter");
    expect(missingTenant.status).toBe(400);
    const unknown = await app.request("/api/bots/role%3Aghost-role?tenant=demo-tenant");
    expect(unknown.status).toBe(404);
  });
});
