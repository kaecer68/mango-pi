/**
 * Provider reference scan（proposal §3.6 / §13 J9；v2 fail-closed）：
 * 掃描 base bots、tenant bot override、role profile（global/tenant）、全域 assistant_model、
 * 以及 tenant 專案 overrides（role_bindings/stage_models/checker_stage_models）。
 *
 * 安全規則：
 * - 任何讀取/解析/列舉/symlink escape 錯誤 → scan_errors（僅安全 code + 相對 label，不含絕對路徑或 parser 原文）
 * - 呼叫端看到 scan_errors 必須阻止 provider reset（PROVIDER_REFERENCE_SCAN_FAILED）
 * - configPath 缺省時使用與 buildProviderCenterSnapshot() 相同的 config 解析（MKT_CONFIG_PATH → mkt.config.local.yaml
 *   → 不存在時 fallback baseline mkt.config.yaml）
 */
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { botIdFromSafeDir } from "./bot-id";
import { resolveCatalogConfigPath } from "./model-catalog";

export type ProviderReferenceKind =
  | "base_bot"
  | "tenant_bot"
  | "role_profile"
  | "tenant_role_profile"
  | "assistant_model"
  | "project_overrides";

export interface ProviderReference {
  kind: ProviderReferenceKind;
  ref: string;
  field: string;
}

export interface ProviderReferenceScanResult {
  references: ProviderReference[];
  /** 僅安全 code + 相對 label；不得含絕對路徑或 parser 原文。 */
  scan_errors: string[];
}

export interface ProviderReferenceScanOptions {
  registryDir: string;
  tenantsRoot: string;
  configPath?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function realOrNull(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const rel = path.relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function safeRel(base: string, abs: string): string {
  return path.relative(base, abs).split(path.sep).join("/");
}

function readYamlFile(file: string, label: string, scanErrors: string[]): unknown {
  try {
    return parseYaml(fs.readFileSync(file, "utf8"));
  } catch {
    scanErrors.push(`yaml_read_or_parse_failed:${label}`);
    return undefined;
  }
}

function readJsonFile(file: string, label: string, scanErrors: string[]): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    scanErrors.push(`json_read_or_parse_failed:${label}`);
    return undefined;
  }
}

function walkBindings(
  value: unknown,
  fieldPath: string,
  providerId: string,
  emit: (field: string) => void,
  depth = 0,
): void {
  if (depth > 12 || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkBindings(item, `${fieldPath}[${index}]`, providerId, emit, depth + 1));
    return;
  }
  if (!isRecord(value)) return;
  if (typeof value.provider === "string" && value.provider.trim() === providerId) {
    emit(fieldPath);
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === "provider") continue;
    walkBindings(child, fieldPath ? `${fieldPath}.${key}` : key, providerId, emit, depth + 1);
  }
}

interface WalkContext {
  scanErrors: string[];
}

function listDirsSafe(
  rootDir: string,
  labelRoot: string,
  ctx: WalkContext,
): Array<{ name: string; abs: string; real: string }> {
  if (!fs.existsSync(rootDir)) return [];
  const rootReal = realOrNull(rootDir);
  if (!rootReal) {
    ctx.scanErrors.push(`root_unresolvable:${labelRoot}`);
    return [];
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    ctx.scanErrors.push(`dir_read_failed:${labelRoot}`);
    return [];
  }
  const out: Array<{ name: string; abs: string; real: string }> = [];
  for (const entry of entries) {
    if (!entry.name || entry.name.startsWith(".")) continue;
    const abs = path.join(rootDir, entry.name);
    const label = `${labelRoot}/${entry.name}`;
    let real: string | null = null;
    if (entry.isSymbolicLink()) {
      real = realOrNull(abs);
      if (!real) {
        ctx.scanErrors.push(`broken_symlink:${label}`);
        continue;
      }
      if (!isInsideRoot(rootReal, real)) {
        ctx.scanErrors.push(`symlink_escape:${label}`);
        continue;
      }
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      ctx.scanErrors.push(`stat_failed:${label}`);
      continue;
    }
    if (!stat.isDirectory()) continue;
    out.push({ name: entry.name, abs, real: real ?? abs });
  }
  return out;
}

function listFilesRecursiveSafe(
  rootDir: string,
  labelRoot: string,
  filter: (name: string) => boolean,
  ctx: WalkContext,
): Array<{ abs: string; rel: string }> {
  if (!fs.existsSync(rootDir)) return [];
  const rootReal = realOrNull(rootDir);
  if (!rootReal) {
    ctx.scanErrors.push(`root_unresolvable:${labelRoot}`);
    return [];
  }
  const out: Array<{ abs: string; rel: string }> = [];
  const walk = (dir: string, dirReal: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      ctx.scanErrors.push(`dir_read_failed:${labelRoot}${prefix ? `/${prefix}` : ""}`);
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const abs = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const label = `${labelRoot}/${rel}`;
      let real: string | null = null;
      if (entry.isSymbolicLink()) {
        real = realOrNull(abs);
        if (!real) {
          ctx.scanErrors.push(`broken_symlink:${label}`);
          continue;
        }
        if (!isInsideRoot(rootReal, real)) {
          ctx.scanErrors.push(`symlink_escape:${label}`);
          continue;
        }
      }
      let stat: fs.Stats;
      try {
        stat = fs.statSync(abs);
      } catch {
        ctx.scanErrors.push(`stat_failed:${label}`);
        continue;
      }
      if (stat.isDirectory()) {
        walk(abs, real ?? dirReal, rel);
      } else if (stat.isFile() && filter(entry.name)) {
        out.push({ abs, rel });
      }
    }
  };
  walk(rootDir, rootReal, "");
  return out;
}

function resolveEffectiveConfigFiles(configPath?: string): string[] {
  const primary = resolveCatalogConfigPath(configPath);
  if (fs.existsSync(primary)) return [primary];
  // buildProviderCenterSnapshot(): 指定/預設 config 不存在時 fallback baseline mkt.config.yaml。
  const defaultDir = path.dirname(resolveCatalogConfigPath(undefined));
  const baseline = path.join(defaultDir, "mkt.config.yaml");
  if (fs.existsSync(baseline)) return [baseline];
  return [];
}

export function findProviderReferences(
  providerId: string,
  options: ProviderReferenceScanOptions,
): ProviderReferenceScanResult {
  const references: ProviderReference[] = [];
  const ctx: WalkContext = { scanErrors: [] };
  const emitFor = (kind: ProviderReferenceKind, ref: string) => (field: string) => {
    references.push({ kind, ref, field });
  };

  // 1. base bots
  const baseBotsDir = path.join(options.registryDir, "bots");
  for (const dir of listDirsSafe(baseBotsDir, "registry/bots", ctx)) {
    const file = path.join(dir.abs, "bot.yaml");
    if (!fs.existsSync(file)) continue;
    const fileReal = realOrNull(file);
    const rootReal = realOrNull(baseBotsDir);
    if (!rootReal || !fileReal || !isInsideRoot(rootReal, fileReal)) {
      ctx.scanErrors.push(`symlink_escape:registry/bots/${dir.name}/bot.yaml`);
      continue;
    }
    const parsed = readYamlFile(file, `registry/bots/${dir.name}/bot.yaml`, ctx.scanErrors);
    if (parsed === undefined) continue;
    const canonicalId = isRecord(parsed) && typeof parsed.id === "string" && parsed.id ? parsed.id : dir.name;
    walkBindings(parsed, "", providerId, emitFor("base_bot", `base:${canonicalId}`));
  }

  // 2. role profiles（global）
  const globalRoles = path.join(options.registryDir, "roles");
  for (const file of listFilesRecursiveSafe(
    globalRoles,
    "registry/roles",
    (name) => name.endsWith(".yaml") || name.endsWith(".yml"),
    ctx,
  )) {
    const parsed = readYamlFile(file.abs, `registry/roles/${file.rel}`, ctx.scanErrors);
    if (parsed === undefined) continue;
    walkBindings(parsed, "", providerId, emitFor("role_profile", `role:${file.rel}`));
  }

  // 3. 全域 assistant_model（與 provider center 相同的 config 解析）
  for (const configFile of resolveEffectiveConfigFiles(options.configPath)) {
    const parsed = readYamlFile(configFile, "config", ctx.scanErrors);
    if (parsed === undefined) continue;
    walkBindings(parsed, "", providerId, emitFor("assistant_model", "config:assistant_model"));
  }

  // 4. tenants：bot overrides、role overrides、專案 overrides
  for (const tenant of listDirsSafe(options.tenantsRoot, "tenants", ctx)) {
    const tenantLabel = `tenant:${tenant.name}`;
    const botOverrides = path.join(tenant.abs, "overrides", "bots");
    for (const file of listFilesRecursiveSafe(
      botOverrides,
      `${tenantLabel}/overrides/bots`,
      (name) => name.endsWith(".yaml") || name.endsWith(".yml"),
      ctx,
    )) {
      const parsed = readYamlFile(file.abs, `${tenantLabel}/overrides/bots/${file.rel}`, ctx.scanErrors);
      if (parsed === undefined) continue;
      const slotDir = path.basename(path.dirname(file.abs));
      const canonicalId =
        isRecord(parsed) && typeof parsed.id === "string" && parsed.id
          ? parsed.id
          : (botIdFromSafeDir(slotDir) ?? slotDir);
      walkBindings(parsed, "", providerId, emitFor("tenant_bot", `tenant:${tenant.name}:bot:${canonicalId}`));
    }
    const roleOverrides = path.join(tenant.abs, "overrides", "roles");
    for (const file of listFilesRecursiveSafe(
      roleOverrides,
      `${tenantLabel}/overrides/roles`,
      (name) => name.endsWith(".yaml") || name.endsWith(".yml"),
      ctx,
    )) {
      const parsed = readYamlFile(file.abs, `${tenantLabel}/overrides/roles/${file.rel}`, ctx.scanErrors);
      if (parsed === undefined) continue;
      walkBindings(
        parsed,
        "",
        providerId,
        emitFor("tenant_role_profile", `tenant:${tenant.name}:role:${file.rel}`),
      );
    }
    const campaigns = path.join(tenant.abs, "campaigns");
    for (const file of listFilesRecursiveSafe(
      campaigns,
      `${tenantLabel}/campaigns`,
      (name) => name === "campaign_state.json",
      ctx,
    )) {
      const parsed = readJsonFile(file.abs, `${tenantLabel}/campaigns/${file.rel}`, ctx.scanErrors);
      if (parsed === undefined) continue;
      const state = isRecord(parsed) ? parsed : {};
      const projectConfig = isRecord(state.project_config) ? state.project_config : null;
      const overrides = projectConfig && isRecord(projectConfig.overrides) ? projectConfig.overrides : null;
      if (!overrides) continue;
      walkBindings(
        overrides,
        "",
        providerId,
        emitFor("project_overrides", `tenant:${tenant.name}:project:${file.rel}`),
      );
    }
  }

  return { references, scan_errors: ctx.scanErrors };
}

export function hasProviderReference(providerId: string, options: ProviderReferenceScanOptions): boolean {
  return findProviderReferences(providerId, options).references.length > 0;
}
