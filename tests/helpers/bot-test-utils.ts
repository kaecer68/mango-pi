/**
 * Phase 1 bot 測試共用 helper：全部使用隔離 temp tenants / temp registry / temp config；
 * 不呼叫任何真實 provider API。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { repoRoot, makeTempTenantsCopy } from "./test-utils";
import { botIdSafeDir } from "../../core/runtime/bot-id";

export async function json(res: Response): Promise<any> {
  return (await res.json()) as any;
}

export interface TempCleanup {
  cleanups: Array<() => void>;
}

export function makeTempRegistryCopy(cleanups: Array<() => void>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mango-bot-registry-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(path.join(repoRoot(), "registry"), dir, { recursive: true });
  return dir;
}

export const CUSTOM_PROVIDER_MODELS = [
  "m-primary",
  "m-chat",
  "m-exec",
  "m-review",
  "m-stage",
  "m-role",
  "m-custom",
];

export function makeTempConfig(
  cleanups: Array<() => void>,
  options: {
    models?: string[];
    assistant_model?: { provider: string; model: string; thinking?: string };
    providersExtraYaml?: string[];
    includeCustomOpenAI?: boolean;
  } = {},
): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mango-bot-config-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "mkt.config.yaml");
  const models = options.models ?? CUSTOM_PROVIDER_MODELS;
  const lines: string[] = ["version: 1"];
  const hasCustom = options.includeCustomOpenAI !== false;
  if (hasCustom || options.providersExtraYaml?.length) {
    lines.push("providers:");
    if (hasCustom) {
      lines.push("  custom-openai:", "    baseUrl: http://127.0.0.1:1/v1", "    custom_models:");
      for (const id of models) lines.push(`      - id: ${id}`);
    }
    if (options.providersExtraYaml) lines.push(...options.providersExtraYaml);
  }
  if (options.assistant_model) {
    lines.push(
      "assistant_model:",
      `  provider: ${options.assistant_model.provider}`,
      `  model: ${options.assistant_model.model}`,
      ...(options.assistant_model.thinking ? [`  thinking: ${options.assistant_model.thinking}`] : []),
    );
  }
  fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
  return file;
}

export function writeTenantRoleOverride(
  tenantsRoot: string,
  tenant: string,
  roleRef: string,
  binding: Record<string, unknown> | null,
  extraYaml: string[] = [],
): string {
  const dir = path.join(tenantsRoot, tenant, "overrides", "roles", roleRef);
  fs.mkdirSync(dir, { recursive: true });
  const lines = [`# test tenant role override (${roleRef})`];
  if (binding) {
    lines.push("model_binding:", `  provider: ${binding.provider}`, `  model: ${binding.model}`);
    if (binding.thinking) lines.push(`  thinking: ${binding.thinking}`);
    if (binding.max_tokens !== undefined) lines.push(`  max_tokens: ${binding.max_tokens}`);
  }
  lines.push(...extraYaml, "");
  const file = path.join(dir, "profile.override.yaml");
  fs.writeFileSync(file, lines.join("\n"), "utf8");
  return file;
}

export function writeTenantBotOverride(
  tenantsRoot: string,
  tenant: string,
  botId: string,
  yamlLines: string[],
): string {
  const dir = path.join(tenantsRoot, tenant, "overrides", "bots", botIdSafeDir(botId));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "bot.override.yaml");
  fs.writeFileSync(file, yamlLines.join("\n") + "\n", "utf8");
  return file;
}

export function makeTempTenants(cleanups: Array<() => void>) {
  const temp = makeTempTenantsCopy();
  cleanups.push(temp.cleanup);
  return temp;
}

export function createCampaignStub(
  tenantsRoot: string,
  tenant: string,
  brandId: string,
  campaignId: string,
  overrides?: Record<string, unknown>,
): string {
  const dir = path.join(tenantsRoot, tenant, "campaigns", brandId, campaignId);
  fs.mkdirSync(dir, { recursive: true });
  const state: Record<string, unknown> = {
    campaign_id: campaignId,
    brand_id: brandId,
    stages: {},
    updated_at: new Date().toISOString(),
  };
  if (overrides) {
    state.project_config = {
      version: 2,
      workflow_id: "full-launch",
      workflow_mode: "pro",
      overrides,
      updated_at: new Date().toISOString(),
    };
  }
  const file = path.join(dir, "campaign_state.json");
  fs.writeFileSync(file, JSON.stringify(state, null, 2), "utf8");
  return file;
}

export function makeSecondTenantCopy(tenantsRoot: string, tenantId: string): string {
  const src = path.join(tenantsRoot, "demo-tenant");
  const dst = path.join(tenantsRoot, tenantId);
  fs.cpSync(src, dst, { recursive: true });
  const tenantYaml = path.join(dst, "tenant.yaml");
  if (fs.existsSync(tenantYaml)) {
    const raw = fs.readFileSync(tenantYaml, "utf8").replace(/tenant_id:\s*\S+/, `tenant_id: ${tenantId}`);
    fs.writeFileSync(tenantYaml, raw, "utf8");
  }
  // 清除複製過來的 tenants/campaigns 狀態避免跨 tenant 假資料（保留 brands）
  for (const sub of ["overrides", "campaigns", "assets"]) {
    const target = path.join(dst, sub);
    if (fs.existsSync(target)) {
      if (sub === "assets") {
        fs.rmSync(path.join(target, "catalog.db"), { force: true });
      } else {
        fs.rmSync(target, { recursive: true, force: true });
      }
    }
  }
  return dst;
}
