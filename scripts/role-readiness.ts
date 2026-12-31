/**
 * W3：角色模型就緒檢查（不呼叫 provider completion、不輸出任何金鑰）。
 *
 * 用法：
 *   npx tsx scripts/role-readiness.ts --root <tenantsDir> --tenant <tenant> [--json]
 *     [--registry-dir <dir>] [--config <path>] [--credentials <path>] [--model-cache <path>]
 *
 * 檢查 12 位正式角色 bot 的模型綁定、provider 憑證、模型啟用與 vision 能力缺口；
 * 所有憑證資訊只輸出 configured / credential_ready 布林值。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildProviderCenterSnapshot, resolveCatalogConfigPath, resolveModelCatalogCachePath } from "../core/runtime/model-catalog";
import { resolveCredentialsPath } from "../core/runtime/credentials-store";
import { findBotEntry, loadBotRegistry } from "../core/runtime/bot-registry";
import type { BotEntry } from "../shared/bot-types";
import type { ProviderCenterSnapshot, ProviderModelCapability } from "../shared/types";

export const OFFICIAL_ROLE_REFS = [
  "pm-macro",
  "pm-product",
  "strategist",
  "copywriter",
  "art-director",
  "video-director",
  "distribution-ops",
  "reviewers/positioning-auditor",
  "reviewers/strategy-auditor",
  "reviewers/copy-auditor",
  "reviewers/brief-auditor",
  "reviewers/vlm-visual-qa",
] as const;

const VISION_REQUIRED_ROLES = new Set<string>(["reviewers/vlm-visual-qa"]);
const VISION_OPTIONAL_ROLES = new Set<string>([
  "art-director",
  "video-director",
  "reviewers/brief-auditor",
]);

export type RoleReadinessStatus =
  | "ready"
  | "bot_unavailable"
  | "missing_model_binding"
  | "model_disabled"
  | "credential_missing"
  | "capability_gap";

export interface RoleReadinessItem {
  role_ref: string;
  bot_id: string;
  display_name: string;
  status: RoleReadinessStatus;
  bot_available: boolean;
  reason_code: string | null;
  model_binding: { provider: string; model: string; thinking?: string } | null;
  model_enabled: boolean;
  credential_ready: boolean;
  capabilities: ProviderModelCapability[];
  vision_required: boolean;
  warnings: string[];
  next_step: string;
}

export interface RoleReadinessReport {
  tenant: string;
  generated_at: string;
  summary: {
    total: number;
    ready: number;
    blocked: number;
    by_status: Record<string, number>;
  };
  providers: Array<{
    id: string;
    configured: boolean;
    credential_ready: boolean;
    enabled_llm_model_count: number;
  }>;
  roles: RoleReadinessItem[];
}

export interface BuildRoleReadinessOptions {
  tenant: string;
  tenantsRoot: string;
  registryDir: string;
  configPath?: string;
  credentialsPath?: string;
  modelCatalogCachePath?: string;
}

function providerCredentialReady(snapshot: ProviderCenterSnapshot, providerId: string): boolean {
  const provider = snapshot.providers.find((item) => item.id === providerId);
  if (!provider) return false;
  return provider.credential.configured || provider.requires_api_key === false;
}

function buildItem(
  roleRef: string,
  entry: BotEntry | undefined,
  snapshot: ProviderCenterSnapshot,
): RoleReadinessItem {
  const botId = `role:${roleRef}`;
  const visionRequired = VISION_REQUIRED_ROLES.has(roleRef);
  const visionOptional = VISION_OPTIONAL_ROLES.has(roleRef);
  if (!entry) {
    return {
      role_ref: roleRef,
      bot_id: botId,
      display_name: roleRef,
      status: "bot_unavailable",
      bot_available: false,
      reason_code: "BOT_NOT_FOUND",
      model_binding: null,
      model_enabled: false,
      credential_ready: false,
      capabilities: [],
      vision_required: visionRequired,
      warnings: [],
      next_step: "重新產生角色 bot projection，或確認角色 registry 是否完整。",
    };
  }
  if (!entry.available) {
    return {
      role_ref: roleRef,
      bot_id: botId,
      display_name: roleRef,
      status: "bot_unavailable",
      bot_available: false,
      reason_code: entry.reason_code,
      model_binding: null,
      model_enabled: false,
      credential_ready: false,
      capabilities: [],
      vision_required: visionRequired,
      warnings: [],
      next_step: "修正 role YAML／bot override 設定後重建投影；設定解除前此角色不會執行。",
    };
  }
  const displayName = entry.bot.display_name || roleRef;
  const binding = entry.bot.config.model_binding;
  if (!binding) {
    return {
      role_ref: roleRef,
      bot_id: botId,
      display_name: displayName,
      status: "missing_model_binding",
      bot_available: true,
      reason_code: "BOT_MODEL_NOT_CONFIGURED",
      model_binding: null,
      model_enabled: false,
      credential_ready: false,
      capabilities: [],
      vision_required: visionRequired,
      warnings: [],
      next_step: "到 Team 為此角色選擇模型，並在 Setup 啟用該供應商與模型。",
    };
  }
  const modelBinding = {
    provider: binding.provider,
    model: binding.model,
    ...(binding.thinking ? { thinking: binding.thinking } : {}),
  };
  const enabled = snapshot.enabled_llm_models.find(
    (item) => item.provider === binding.provider && item.model === binding.model,
  );
  const credentialReady = enabled
    ? enabled.credential_ready
    : providerCredentialReady(snapshot, binding.provider);
  if (!enabled) {
    const status: RoleReadinessStatus = credentialReady ? "model_disabled" : "credential_missing";
    return {
      role_ref: roleRef,
      bot_id: botId,
      display_name: displayName,
      status,
      bot_available: true,
      reason_code: credentialReady ? "MODEL_DISABLED" : "CREDENTIAL_NOT_READY",
      model_binding: modelBinding,
      model_enabled: false,
      credential_ready: credentialReady,
      capabilities: [],
      vision_required: visionRequired,
      warnings: [],
      next_step: credentialReady
        ? "此模型尚未在 Setup 啟用或已停用；到 Setup 勾選模型，或到 Team 改選已啟用模型。"
        : "此供應商金鑰尚未就緒；到 Setup 手動輸入並驗證供應商憑證。",
    };
  }
  if (!credentialReady) {
    return {
      role_ref: roleRef,
      bot_id: botId,
      display_name: displayName,
      status: "credential_missing",
      bot_available: true,
      reason_code: "CREDENTIAL_NOT_READY",
      model_binding: modelBinding,
      model_enabled: true,
      credential_ready: false,
      capabilities: [...enabled.capabilities],
      vision_required: visionRequired,
      warnings: [],
      next_step: "此供應商金鑰尚未就緒；到 Setup 手動輸入並驗證供應商憑證。",
    };
  }
  const capabilities = [...enabled.capabilities];
  const warnings: string[] = [];
  if (visionRequired && !capabilities.includes("vision")) {
    return {
      role_ref: roleRef,
      bot_id: botId,
      display_name: displayName,
      status: "capability_gap",
      bot_available: true,
      reason_code: "VISION_REQUIRED",
      model_binding: modelBinding,
      model_enabled: true,
      credential_ready: true,
      capabilities,
      vision_required: true,
      warnings: ["此角色需要看圖能力（vision）；目前模型不支援。"],
      next_step: "到 Team 改選具 vision 能力的模型，並確認 Setup 已啟用該模型。",
    };
  }
  if (visionOptional && !capabilities.includes("vision")) {
    warnings.push("目前模型不支援看圖；此角色仍可執行文字工作，但不能做參考圖分析。");
  }
  return {
    role_ref: roleRef,
    bot_id: botId,
    display_name: displayName,
    status: "ready",
    bot_available: true,
    reason_code: null,
    model_binding: modelBinding,
    model_enabled: true,
    credential_ready: true,
    capabilities,
    vision_required: visionRequired,
    warnings,
    next_step: "已就緒。",
  };
}

export function buildRoleReadinessReport(options: BuildRoleReadinessOptions): RoleReadinessReport {
  const tenantDir = path.join(options.tenantsRoot, options.tenant);
  if (!fs.existsSync(path.join(tenantDir, "tenant.yaml"))) {
    throw new Error(`找不到 tenant：${options.tenant}`);
  }
  const snapshot = buildProviderCenterSnapshot({
    configPath: options.configPath,
    credentialsPath: options.credentialsPath,
    modelCatalogCachePath: options.modelCatalogCachePath,
    env: {},
  });
  const entries = loadBotRegistry({
    registryDir: options.registryDir,
    tenantDir,
    tenantId: options.tenant,
  });
  const roles = OFFICIAL_ROLE_REFS.map((roleRef) =>
    buildItem(roleRef, findBotEntry(entries, `role:${roleRef}`), snapshot),
  );
  const by_status: Record<string, number> = {};
  for (const item of roles) {
    by_status[item.status] = (by_status[item.status] ?? 0) + 1;
  }
  const ready = roles.filter((item) => item.status === "ready").length;
  return {
    tenant: options.tenant,
    generated_at: new Date().toISOString(),
    summary: {
      total: roles.length,
      ready,
      blocked: roles.length - ready,
      by_status,
    },
    providers: snapshot.providers
      .filter((provider) => provider.configured)
      .map((provider) => ({
        id: provider.id,
        configured: true,
        credential_ready:
          provider.credential.configured || provider.requires_api_key === false,
        enabled_llm_model_count: provider.enabled_count,
      })),
    roles,
  };
}

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index >= 0 && index + 1 < args.length) return args[index + 1];
  return undefined;
}

function printHumanReport(report: RoleReadinessReport): void {
  const lines = [
    `角色模型就緒檢查：tenant=${report.tenant}`,
    `就緒 ${report.summary.ready}/${report.summary.total}；待處理 ${report.summary.blocked}`,
    "供應商（不顯示金鑰）：",
    ...(report.providers.length > 0
      ? report.providers.map(
          (provider) =>
            `  - ${provider.id}: selected=${
              provider.credential_ready ? "ready" : "missing_credential"
            } models=${provider.enabled_llm_model_count}`,
        )
      : ["  - （尚未設定供應商）"]),
    "角色：",
    ...report.roles.map((role) => {
      const mark = role.status === "ready" ? "✓" : "!";
      const binding = role.model_binding
        ? `${role.model_binding.provider}/${role.model_binding.model}`
        : "未綁定";
      return `  ${mark} ${role.role_ref}（${role.display_name}）｜${role.status}｜${binding}｜下一步：${role.next_step}${
        role.warnings.length > 0 ? `｜注意：${role.warnings.join(" ")}` : ""
      }`;
    }),
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

function main(): void {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const args = process.argv.slice(2);
  const tenant = argValue(args, "--tenant");
  if (!tenant) {
    process.stderr.write("需要 --tenant <slug>\n");
    process.exitCode = 1;
    return;
  }
  const tenantsRoot = path.resolve(
    argValue(args, "--root") ??
      process.env.MKT_TENANTS_ROOT ??
      path.resolve(repoRoot, "..", "tenants"),
  );
  const registryDir = path.resolve(
    argValue(args, "--registry-dir") ?? path.join(repoRoot, "registry"),
  );
  const configPath = argValue(args, "--config") ?? resolveCatalogConfigPath();
  const credentialsPath = argValue(args, "--credentials") ?? resolveCredentialsPath();
  const modelCatalogCachePath =
    argValue(args, "--model-cache") ?? resolveModelCatalogCachePath();
  const report = buildRoleReadinessReport({
    tenant,
    tenantsRoot,
    registryDir,
    configPath,
    credentialsPath,
    modelCatalogCachePath,
  });
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    printHumanReport(report);
  }
  if (report.summary.blocked > 0) process.exitCode = 2;
}

const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedFile && invokedFile === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
