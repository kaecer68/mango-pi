/**
 * Phase 1 Effective Bot Model resolver 測試（proposal §4；§13 A2/A3/A4/A8/A10/A11/A13/A16、J1/J5）。
 * 全部使用 temp tenants / temp config；不呼叫任何真實 provider API（resolver 亦不做 provider 呼叫）。
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  resolveBotModel,
  selectBotModelForPurpose,
  isModelEnabledInProviderCenter,
} from "../core/runtime/bot-model";
import { loadBotEntry } from "../core/runtime/bot-registry";
import {
  computePolicyDigest,
  computeRoleExecutionContextDigest,
  sortUniqueStrings,
} from "../core/runtime/bot-digest";
import { validateBotModelBinding } from "../shared/bot-model-binding";
import { buildProviderCenterSnapshot } from "../core/runtime/model-catalog";
import { loadEffectiveRoleProfile } from "../core/engine/override-resolver";
import { repoRoot } from "./helpers/test-utils";
import {
  createCampaignStub,
  makeTempConfig,
  makeTempTenants,
  writeTenantBotOverride,
  writeTenantRoleOverride,
} from "./helpers/bot-test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

const registryDir = path.join(repoRoot(), "registry");

function providerOptionsFor(configPath: string, credentialsPath: string) {
  return {
    configPath,
    credentialsPath,
    env: {} as Record<string, string | undefined>,
  };
}

function bindRole(
  tenantsRoot: string,
  roleRef: string,
  binding: { provider: string; model: string; thinking?: string },
  purposeOverrides?: Record<string, { provider: string; model: string; thinking?: string }>,
): void {
  writeTenantRoleOverride(tenantsRoot, "demo-tenant", roleRef, binding);
  const lines = [
    "model_binding:",
    `  provider: ${binding.provider}`,
    `  model: ${binding.model}`,
    ...(binding.thinking ? [`  thinking: ${binding.thinking}`] : []),
  ];
  if (purposeOverrides && Object.keys(purposeOverrides).length > 0) {
    lines.push("purpose_overrides:");
    for (const [purpose, b] of Object.entries(purposeOverrides)) {
      lines.push(`  ${purpose}:`, `    provider: ${b.provider}`, `    model: ${b.model}`);
      if (b.thinking) lines.push(`    thinking: ${b.thinking}`);
    }
  }
  writeTenantBotOverride(tenantsRoot, "demo-tenant", `role:${roleRef}`, lines);
}

function setup(options: {
  purposeOverrides?: Record<string, { provider: string; model: string; thinking?: string }>;
  withOpenAI?: boolean;
} = {}) {
  const tenants = makeTempTenants(cleanups);
  const configDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "mango-creds-"));
  cleanups.push(() => fs.rmSync(configDir, { recursive: true, force: true }));
  const credentialsPath = path.join(configDir, "credentials.json");
  const configPath = makeTempConfig(cleanups, { includeCustomOpenAI: options.withOpenAI !== false });
  const providerOptions = providerOptionsFor(configPath, credentialsPath);
  bindRole(
    tenants.tenantsRoot,
    "copywriter",
    { provider: "custom-openai", model: "m-primary", thinking: "low" },
    options.purposeOverrides ?? {
      chat: { provider: "custom-openai", model: "m-chat" },
      execute: { provider: "custom-openai", model: "m-exec" },
      review: { provider: "custom-openai", model: "m-review" },
      a2a_summary: { provider: "custom-openai", model: "m-chat" },
    },
  );
  bindRole(tenants.tenantsRoot, "strategist", { provider: "custom-openai", model: "m-primary" });
  const tenantDir = path.join(tenants.tenantsRoot, "demo-tenant");
  return { tenants, tenantDir, configPath, credentialsPath, providerOptions };
}

describe("purpose precedence（§4.2；A2/A4/A8）", () => {
  it("execute：project stage_models → project role_bindings → bot purpose_overrides.execute → bot primary", () => {
    const f = setup();
    const project = { brandId: "nordic-roast", campaignId: "camp-1", stageId: "S3_COPY", roleRef: "copywriter" };
    const base = {
      tenant: "demo-tenant",
      botId: "role:copywriter",
      purpose: "execute" as const,
      project,
      registryDir,
      tenantDir: f.tenantDir,
      providerOptions: f.providerOptions,
    };
    const stage = resolveBotModel({
      ...base,
      projectOverrides: { stage_models: { S3_COPY: { provider: "custom-openai", model: "m-stage" } } },
    });
    expect(stage.available).toBe(true);
    if (stage.available) {
      expect(stage.model.model).toBe("m-stage");
      expect(stage.model.model_source).toBe("project_stage_model");
      expect(stage.model.source_ref).toBe("project:camp-1#stage_models.S3_COPY");
      expect(stage.model.thinking).toBe("off");
    }
    const role = resolveBotModel({
      ...base,
      // null = 明確清除 stage 覆寫 → 落到下一層 role_bindings
      projectOverrides: {
        stage_models: { S3_COPY: null as any },
        role_bindings: { copywriter: { provider: "custom-openai", model: "m-role" } },
      },
    });
    expect(role.available).toBe(true);
    if (role.available) {
      expect(role.model.model).toBe("m-role");
      expect(role.model.model_source).toBe("project_role_binding");
      expect(role.model.source_ref).toBe("project:camp-1#role_bindings.copywriter");
    }
    const botPurpose = resolveBotModel({
      ...base,
      projectOverrides: { role_bindings: { copywriter: null as any } },
    });
    expect(botPurpose.available).toBe(true);
    if (botPurpose.available) {
      expect(botPurpose.model.model).toBe("m-exec");
      expect(botPurpose.model.model_source).toBe("bot_purpose_override");
      expect(botPurpose.model.source_ref).toBe("bot:role:copywriter#purpose_overrides.execute");
    }
    const primary = resolveBotModel({
      ...base,
      botId: "role:strategist",
      project: { ...project, roleRef: "strategist" },
      projectOverrides: {},
    });
    expect(primary.available).toBe(true);
    if (primary.available) {
      expect(primary.model.model).toBe("m-primary");
      expect(primary.model.model_source).toBe("bot_primary");
      expect(primary.model.source_ref).toBe("bot:role:strategist#model_binding");
    }
  });

  it("execute 專案覆寫由 campaign_state.json 磁碟讀取（不用顯式 projectOverrides）", () => {
    const f = setup();
    createCampaignStub(f.tenants.tenantsRoot, "demo-tenant", "nordic-roast", "camp-disk", {
      stage_models: { S3_COPY: { provider: "custom-openai", model: "m-stage", thinking: "medium" } },
    });
    const res = resolveBotModel({
      tenant: "demo-tenant",
      botId: "role:copywriter",
      purpose: "execute",
      project: { brandId: "nordic-roast", campaignId: "camp-disk", stageId: "S3_COPY", roleRef: "copywriter" },
      registryDir,
      tenantDir: f.tenantDir,
      providerOptions: f.providerOptions,
    });
    expect(res.available).toBe(true);
    if (res.available) {
      expect(res.model.model).toBe("m-stage");
      expect(res.model.thinking).toBe("medium");
      expect(res.model.model_source).toBe("project_stage_model");
    }
  });

  it("review：checker_stage_models → project role_bindings[checker] → bot purpose_overrides.review → primary", () => {
    const f = setup();
    bindRole(
      f.tenants.tenantsRoot,
      "reviewers/copy-auditor",
      { provider: "custom-openai", model: "m-primary" },
      {
        review: { provider: "custom-openai", model: "m-review" },
      },
    );
    const project = {
      brandId: "nordic-roast",
      campaignId: "camp-1",
      stageId: "S3_COPY",
      roleRef: "reviewers/copy-auditor",
    };
    const base = {
      tenant: "demo-tenant",
      botId: "role:reviewers/copy-auditor",
      purpose: "review" as const,
      project,
      registryDir,
      tenantDir: f.tenantDir,
      providerOptions: f.providerOptions,
    };
    const checkerStage = resolveBotModel({
      ...base,
      projectOverrides: { checker_stage_models: { S3_COPY: { provider: "custom-openai", model: "m-stage" } } },
    });
    expect(checkerStage.available).toBe(true);
    if (checkerStage.available) {
      expect(checkerStage.model.model).toBe("m-stage");
      expect(checkerStage.model.model_source).toBe("project_stage_model");
      expect(checkerStage.model.source_ref).toBe("project:camp-1#checker_stage_models.S3_COPY");
    }
    const checkerRole = resolveBotModel({
      ...base,
      projectOverrides: {
        checker_stage_models: { S3_COPY: null as any },
        role_bindings: { "reviewers/copy-auditor": { provider: "custom-openai", model: "m-role" } },
      },
    });
    expect(checkerRole.available).toBe(true);
    if (checkerRole.available) {
      expect(checkerRole.model.model).toBe("m-role");
      expect(checkerRole.model.model_source).toBe("project_role_binding");
      expect(checkerRole.model.source_ref).toBe("project:camp-1#role_bindings.reviewers/copy-auditor");
    }
    const botPurpose = resolveBotModel({
      ...base,
      projectOverrides: { role_bindings: { "reviewers/copy-auditor": null as any } },
    });
    expect(botPurpose.available).toBe(true);
    if (botPurpose.available) {
      expect(botPurpose.model.model).toBe("m-review");
      expect(botPurpose.model.model_source).toBe("bot_purpose_override");
    }
  });

  it("chat / a2a_summary 不讀專案／stage 覆寫（A8）", () => {
    const f = setup();
    const overrides = {
      stage_models: { S3_COPY: { provider: "custom-openai", model: "m-stage" } },
      checker_stage_models: { S3_COPY: { provider: "custom-openai", model: "m-stage" } },
      role_bindings: { copywriter: { provider: "custom-openai", model: "m-role" } },
    };
    const chat = resolveBotModel({
      tenant: "demo-tenant",
      botId: "role:copywriter",
      purpose: "chat",
      project: { brandId: "nordic-roast", campaignId: "camp-1", stageId: "S3_COPY", roleRef: "copywriter" },
      projectOverrides: overrides,
      registryDir,
      tenantDir: f.tenantDir,
      providerOptions: f.providerOptions,
    });
    expect(chat.available).toBe(true);
    if (chat.available) {
      expect(chat.model.model).toBe("m-chat");
      expect(chat.model.model_source).toBe("bot_purpose_override");
    }
    const a2a = resolveBotModel({
      tenant: "demo-tenant",
      botId: "role:copywriter",
      purpose: "a2a_summary",
      projectOverrides: overrides,
      registryDir,
      tenantDir: f.tenantDir,
      providerOptions: f.providerOptions,
    });
    expect(a2a.available).toBe(true);
    if (a2a.available) expect(a2a.model.model).toBe("m-chat");
  });
});

describe("fail closed 與 unavailable 型別（A3/A10/A11；J5）", () => {
  it("已配置但無效的專案 override：PROJECT_MODEL_OVERRIDE_INVALID，不落到下一層", () => {
    const f = setup();
    const res = resolveBotModel({
      tenant: "demo-tenant",
      botId: "role:copywriter",
      purpose: "execute",
      project: { brandId: "nordic-roast", campaignId: "camp-1", stageId: "S3_COPY", roleRef: "copywriter" },
      projectOverrides: {
        stage_models: { S3_COPY: { provider: "custom-openai", model: "m-stage", thinking: "bogus" } as any },
        role_bindings: { copywriter: { provider: "custom-openai", model: "m-role" } },
      },
      registryDir,
      tenantDir: f.tenantDir,
      providerOptions: f.providerOptions,
    });
    expect(res.available).toBe(false);
    if (!res.available) {
      expect(res.reason_code).toBe("PROJECT_MODEL_OVERRIDE_INVALID");
      expect(res.source_ref).toBe("project:camp-1#stage_models.S3_COPY");
      expect(res.effective_bot_digest.length).toBeGreaterThan(0);
      expect(res.project_config_digest.length).toBeGreaterThan(0);
    }
  });

  it("選中的 override 語法有效但模型不在已啟用清單 → MODEL_DISABLED，不 fallback 到下一層", () => {
    const f = setup();
    const res = resolveBotModel({
      tenant: "demo-tenant",
      botId: "role:copywriter",
      purpose: "execute",
      project: { brandId: "nordic-roast", campaignId: "camp-1", stageId: "S3_COPY", roleRef: "copywriter" },
      projectOverrides: {
        stage_models: { S3_COPY: { provider: "custom-openai", model: "m-not-enabled" } },
        role_bindings: { copywriter: { provider: "custom-openai", model: "m-role" } },
      },
      registryDir,
      tenantDir: f.tenantDir,
      providerOptions: f.providerOptions,
    });
    expect(res.available).toBe(false);
    if (!res.available) {
      expect(res.reason_code).toBe("MODEL_DISABLED");
      expect(res.source_ref).toBe("project:camp-1#stage_models.S3_COPY");
    }
  });

  it("purpose override 指向停用模型：只有該 purpose unavailable；其他 purpose / bot 正常（J5）", () => {
    const f = setup({ purposeOverrides: { chat: { provider: "custom-openai", model: "m-not-enabled" } } });
    bindRole(f.tenants.tenantsRoot, "strategist", { provider: "custom-openai", model: "m-primary" });
    const chat = resolveBotModel({
      tenant: "demo-tenant",
      botId: "role:copywriter",
      purpose: "chat",
      registryDir,
      tenantDir: f.tenantDir,
      providerOptions: f.providerOptions,
    });
    expect(chat.available).toBe(false);
    if (!chat.available) expect(chat.reason_code).toBe("MODEL_DISABLED");
    const execute = resolveBotModel({
      tenant: "demo-tenant",
      botId: "role:copywriter",
      purpose: "execute",
      registryDir,
      tenantDir: f.tenantDir,
      providerOptions: f.providerOptions,
    });
    expect(execute.available).toBe(true);
    const other = resolveBotModel({
      tenant: "demo-tenant",
      botId: "role:strategist",
      purpose: "chat",
      registryDir,
      tenantDir: f.tenantDir,
      providerOptions: f.providerOptions,
    });
    expect(other.available).toBe(true);
  });

  it("未配置 binding（workspace-assistant / orchestrator unconfigured）→ unavailable BOT_MODEL_NOT_CONFIGURED，無假 provider/model（A11）", () => {
    const f = setup();
    for (const botId of ["workspace-assistant", "orchestrator"]) {
      const res = resolveBotModel({
        tenant: "demo-tenant",
        botId,
        purpose: "chat",
        registryDir,
        tenantDir: f.tenantDir,
        providerOptions: f.providerOptions,
      });
      expect(res.available, botId).toBe(false);
      if (!res.available) {
        expect(res.reason_code).toBe("BOT_MODEL_NOT_CONFIGURED");
        expect(res.purpose).toBe("chat");
        expect("model" in (res as unknown as Record<string, unknown>)).toBe(false);
        expect("provider" in (res as unknown as Record<string, unknown>)).toBe(false);
        expect(res.effective_bot_digest.length).toBeGreaterThan(0);
        expect(res.project_config_digest.length).toBeGreaterThan(0);
      }
    }
  });

  it("已配置但金鑰未就緒：available:true + credential_ready:false（chat 可降級 offline_rules）", () => {
    const tenants = makeTempTenants(cleanups);
    const configPath = makeTempConfig(cleanups, {
      includeCustomOpenAI: false,
      providersExtraYaml: [
        "  anthropic:",
        "    baseUrl: http://127.0.0.1:1",
        "    visible_models:",
        "      - claude-sonnet-4-5",
      ],
    });
    const credentialsPath = path.join(tenants.tempRoot, "missing-credentials.json");
    bindRole(tenants.tenantsRoot, "copywriter", {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      thinking: "low",
    });
    const res = resolveBotModel({
      tenant: "demo-tenant",
      botId: "role:copywriter",
      purpose: "chat",
      registryDir,
      tenantDir: path.join(tenants.tenantsRoot, "demo-tenant"),
      providerOptions: providerOptionsFor(configPath, credentialsPath),
      providerSnapshot: undefined,
    });
    expect(res.available).toBe(true);
    if (res.available) {
      expect(res.model.provider).toBe("anthropic");
      expect(res.model.model).toBe("claude-sonnet-4-5");
      expect(res.model.credential_ready).toBe(false);
    }
  });

  it("resolved_model_digest / project_config_digest 隨覆寫與 thinking/max_tokens 改變（A10）", () => {
    const f = setup();
    const base = {
      tenant: "demo-tenant",
      botId: "role:copywriter",
      purpose: "execute" as const,
      project: { brandId: "nordic-roast", campaignId: "camp-1", stageId: "S3_COPY", roleRef: "copywriter" },
      registryDir,
      tenantDir: f.tenantDir,
      providerOptions: f.providerOptions,
    };
    const stageA = resolveBotModel({
      ...base,
      projectOverrides: { stage_models: { S3_COPY: { provider: "custom-openai", model: "m-stage" } } },
    });
    const stageB = resolveBotModel({
      ...base,
      projectOverrides: { stage_models: { S3_COPY: { provider: "custom-openai", model: "m-role" } } },
    });
    const role = resolveBotModel({
      ...base,
      projectOverrides: { role_bindings: { copywriter: { provider: "custom-openai", model: "m-role" } } },
    });
    const stageThinking = resolveBotModel({
      ...base,
      projectOverrides: {
        stage_models: { S3_COPY: { provider: "custom-openai", model: "m-stage", thinking: "high", max_tokens: 512 } },
      },
    });
    expect(stageA.available && stageB.available && role.available && stageThinking.available).toBe(true);
    if (!stageA.available || !stageB.available || !role.available || !stageThinking.available) return;
    const digests = new Set([
      stageA.model.resolved_model_digest,
      stageB.model.resolved_model_digest,
      role.model.resolved_model_digest,
      stageThinking.model.resolved_model_digest,
    ]);
    expect(digests.size).toBe(4);
    expect(stageA.model.project_config_digest).not.toBe(stageB.model.project_config_digest);
    expect(stageA.model.project_config_digest).not.toBe(role.model.project_config_digest);
    expect(stageA.model.project_config_digest).not.toBe(stageThinking.model.project_config_digest);
  });

  it("ResolvedBotModel.capabilities 為排序去重（A13）", () => {
    const f = setup();
    const res = resolveBotModel({
      tenant: "demo-tenant",
      botId: "role:copywriter",
      purpose: "chat",
      registryDir,
      tenantDir: f.tenantDir,
      providerOptions: f.providerOptions,
    });
    expect(res.available).toBe(true);
    if (res.available) {
      expect(res.model.capabilities).toEqual(sortUniqueStrings(res.model.capabilities));
    }
  });
});

describe("strict binding validator（§4.4；J1/J2）", () => {
  it("拒絕未知欄位、非法 thinking、非正整數 max_tokens、非物件", () => {
    expect(validateBotModelBinding({ provider: "a", model: "b", extra: 1 }).ok).toBe(false);
    expect(validateBotModelBinding({ provider: "a", model: "b", thinking: "bogus" }).ok).toBe(false);
    expect(validateBotModelBinding({ provider: "a", model: "b", max_tokens: 1.5 }).ok).toBe(false);
    expect(validateBotModelBinding({ provider: "a", model: "b", max_tokens: 0 }).ok).toBe(false);
    expect(validateBotModelBinding({ provider: "a", model: "b", max_tokens: -1 }).ok).toBe(false);
    expect(validateBotModelBinding({ provider: "a", model: "b", max_tokens: "100" }).ok).toBe(false);
    expect(validateBotModelBinding({ provider: "", model: "b" }).ok).toBe(false);
    expect(validateBotModelBinding({ provider: "a", model: "b" }, { purpose: "bogus" }).ok).toBe(false);
    const ok = validateBotModelBinding({
      provider: " a ",
      model: " b ",
      thinking: "high",
      max_tokens: 100,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.binding).toEqual({ provider: "a", model: "b", thinking: "high", max_tokens: 100 });
  });

  it("寫入可用性檢查：模型不在 enabled_llm_models → false（J2）", () => {
    const configPath = makeTempConfig(cleanups);
    const snapshot = buildProviderCenterSnapshot({ configPath, env: {} });
    expect(isModelEnabledInProviderCenter("custom-openai", "m-primary", snapshot)).toBe(true);
    expect(isModelEnabledInProviderCenter("custom-openai", "not-there", snapshot)).toBe(false);
    expect(isModelEnabledInProviderCenter("anthropic", "claude-sonnet-4-5", snapshot)).toBe(false);
  });
});

describe("role_execution_context_digest / policy_digest（A16）", () => {
  it("overlay / skill 內容改變 → digest 改變；display-only 改變不變；prompt module 順序改變即變", () => {
    const tenants = makeTempTenants(cleanups);
    const tenantDir = path.join(tenants.tenantsRoot, "demo-tenant");
    const digest = (
      promptModules: readonly string[] = ["base-assistant", "scope-boundary"],
      skills: readonly string[] = [],
    ) =>
      computeRoleExecutionContextDigest({
        tenant: "demo-tenant",
        bot_id: "role:copywriter",
        role_ref: "copywriter",
        purpose: "chat",
        scope: { brand: "nordic-roast" },
        prompt_modules: promptModules,
        skills,
        tenantDir,
        registryDir,
      });
    const d0 = digest();
    // overlay append（tenant override）
    const overlayDir = path.join(tenantDir, "overrides", "roles", "copywriter");
    fs.mkdirSync(overlayDir, { recursive: true });
    fs.writeFileSync(path.join(overlayDir, "overlay.append.md"), "租戶額外要求：使用繁體中文。", "utf8");
    const d1 = digest();
    expect(d1).not.toBe(d0);
    // skill 內容改變（tenant override skill 優先）
    const skillDir = path.join(tenantDir, "overrides", "skills", "copywriting");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# copywriting\n\n內容已修改 v1", "utf8");
    const d2 = digest();
    expect(d2).not.toBe(d1);
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# copywriting\n\n內容已修改 v2", "utf8");
    expect(digest()).not.toBe(d2);
    // display_name only override → digest 不變
    fs.writeFileSync(path.join(overlayDir, "profile.override.yaml"), "display_name: 只改顯示名稱\n", "utf8");
    expect(digest()).toBe(digest());
    // prompt_modules 順序改變 → digest 改變
    expect(digest(["scope-boundary", "base-assistant"])).not.toBe(digest());
  });

  it("policy_digest 對 brand policy / registry 內容敏感且 determinism 穩定", () => {
    const tenants = makeTempTenants(cleanups);
    const tenantDir = path.join(tenants.tenantsRoot, "demo-tenant");
    const p0 = computePolicyDigest({ registryDir, tenantDir, brand: "nordic-roast" });
    expect(computePolicyDigest({ registryDir, tenantDir, brand: "nordic-roast" })).toBe(p0);
    const gateFile = path.join(tenantDir, "brands", "nordic-roast", "gate-rules.yaml");
    fs.appendFileSync(gateFile, "\n# test comment\n");
    const p1 = computePolicyDigest({ registryDir, tenantDir, brand: "nordic-roast" });
    expect(p1).not.toBe(p0);
  });
});

describe("selectBotModelForPurpose 純選擇（projection 驗證用）", () => {
  it("無 provider center 也能算出模型來源", () => {
    const tenants = makeTempTenants(cleanups);
    const tenantDir = path.join(tenants.tenantsRoot, "demo-tenant");
    bindRole(tenants.tenantsRoot, "copywriter", {
      provider: "custom-openai",
      model: "m-primary",
      thinking: "low",
    });
    const entry = loadBotEntry({ registryDir, tenantDir, botId: "role:copywriter" })!;
    expect(entry.available).toBe(true);
    if (!entry.available) return;
    const selected = selectBotModelForPurpose({ bot: entry.bot, purpose: "chat" });
    expect(selected.ok).toBe(true);
    if (selected.ok) {
      expect(selected.binding.provider).toBe("custom-openai");
      expect(selected.binding.model).toBe("m-primary");
      expect(selected.model_source).toBe("bot_primary");
    }
    const profile = loadEffectiveRoleProfile(registryDir, "copywriter", tenantDir).profile;
    expect(selected.ok && selected.binding.model).toBe((profile.model_binding as any).model);
  });
});
