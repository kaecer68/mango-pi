import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { getEnvApiKey } from "@mariozechner/pi-ai";
import type {
  CredentialSource,
  ProviderCredentialStatus,
} from "../../shared/types";
import { getProviderDefinition } from "./provider-registry";
import { sanitizeErrorMessage } from "./error-sanitize";

export interface StoredProviderCredential {
  api_key: string;
  updated_at: string;
}

export interface CredentialsFile {
  version: number;
  providers: Record<string, StoredProviderCredential>;
}

export interface ResolvedCredential {
  apiKey?: string;
  source: CredentialSource;
  envVar?: string;
  maskedHint?: string;
}

export interface ResolveProviderApiKeyOptions {
  credentialsPath?: string;
  env?: Record<string, string | undefined>;
  skipMmxConfig?: boolean;
  region?: "cn" | "global" | string;
  /** 預設 false（manual-only）：只接受 UI／credentials store 的憑證；true 才允許 env／mmx fallback。 */
  allowEnv?: boolean;
}

function defaultMangoPiDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..");
}

export function resolveCredentialsPath(customPath?: string): string {
  const explicit = customPath?.trim() || process.env.MKT_CREDENTIALS_PATH?.trim();
  if (explicit) return path.resolve(explicit);
  return path.join(defaultMangoPiDir(), ".credentials.yaml");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function loadCredentials(customPath?: string): CredentialsFile {
  const file = resolveCredentialsPath(customPath);
  if (!fs.existsSync(file)) return { version: 1, providers: {} };
  try {
    const parsed = parseYaml(fs.readFileSync(file, "utf8")) as unknown;
    if (!isPlainObject(parsed)) return { version: 1, providers: {} };
    const providersRaw = isPlainObject(parsed.providers) ? parsed.providers : {};
    const providers: Record<string, StoredProviderCredential> = {};
    for (const [id, raw] of Object.entries(providersRaw)) {
      if (!isPlainObject(raw)) continue;
      const key = typeof raw.api_key === "string" ? raw.api_key : "";
      if (!key) continue;
      providers[id] = {
        api_key: key,
        updated_at:
          typeof raw.updated_at === "string" ? raw.updated_at : new Date(0).toISOString(),
      };
    }
    return { version: 1, providers };
  } catch {
    return { version: 1, providers: {} };
  }
}

function writeCredentialsAtomic(file: string, data: CredentialsFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const raw = stringifyYaml({ version: 1, providers: data.providers });
  try {
    fs.writeFileSync(tmp, raw.endsWith("\n") ? raw : `${raw}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // chmod may be unavailable on some platforms
    }
    fs.renameSync(tmp, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // chmod may be unavailable on some platforms
    }
  } catch (error) {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw new Error(
      sanitizeErrorMessage(
        `無法寫入憑證檔：${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
}

export function saveProviderCredential(
  providerId: string,
  apiKey: string | null,
  customPath?: string,
): void {
  const id = providerId.trim();
  if (!id) throw new Error("providerId 不可為空");
  const file = resolveCredentialsPath(customPath);
  const data = loadCredentials(file);
  const trimmed = typeof apiKey === "string" ? apiKey.trim() : "";
  if (apiKey === null || trimmed.length === 0) {
    delete data.providers[id];
  } else {
    data.providers[id] = {
      api_key: trimmed,
      updated_at: new Date().toISOString(),
    };
  }
  writeCredentialsAtomic(file, data);
}

export function maskApiKey(apiKey: string): string {
  const value = String(apiKey ?? "");
  if (!value) return "***";
  if (value.length <= 10) return "***";
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

function envValue(
  env: Record<string, string | undefined>,
  name: string,
): string | undefined {
  const value = env[name];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function keyEnvVarsForProvider(providerId: string, region?: string): string[] {
  if (providerId === "image-minimax") {
    return region === "global"
      ? ["MINIMAX_API_KEY", "MINIMAX_CN_API_KEY"]
      : ["MINIMAX_CN_API_KEY", "MINIMAX_API_KEY"];
  }
  if (providerId === "image-nanobanana") return ["GEMINI_API_KEY"];
  if (providerId === "image-comfyui" || providerId === "image-mock") return [];
  if (providerId === "kimi-coding") return ["KIMI_API_KEY", "KIMI_CODE_API_KEY"];
  if (providerId === "opencode-go") return ["OPENCODE_API_KEY", "OPENCODE_GO_API_KEY"];
  const definition = getProviderDefinition(providerId);
  if (!definition) return [];
  return definition.envVars.filter((name) =>
    /(?:API_KEY|TOKEN|SECRET)$/.test(name),
  );
}

function readMmxConfigKey(): string | undefined {
  try {
    const file = path.join(os.homedir(), ".mmx", "config.json");
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return undefined;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const key = parsed?.api_key;
    return typeof key === "string" && key.trim() ? key.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function resolveProviderApiKey(
  providerId: string,
  options: ResolveProviderApiKeyOptions = {},
): ResolvedCredential {
  const id = providerId.trim();
  const env = options.env ?? process.env;
  const fromCredentials = loadCredentials(options.credentialsPath).providers;

  const credCandidates = [id];
  if (id === "image-minimax") credCandidates.push("minimax-cn", "minimax");
  for (const candidate of credCandidates) {
    const stored = fromCredentials[candidate];
    if (stored?.api_key) {
      return { apiKey: stored.api_key, source: "credentials" };
    }
  }

  // 2026-12-26 業主 credential policy：production 只接受 UI 手動輸入（credentials store）；
  // process.env 不自動採用。呼叫端若明確注入 options.env（測試／sandbox），才讀該注入表。
  if (options.allowEnv !== true && options.env === undefined) {
    return { source: "none" };
  }

  for (const envVar of keyEnvVarsForProvider(id, options.region)) {
    const value = envValue(env, envVar);
    if (value) {
      return { apiKey: value, source: "env", envVar };
    }
  }

  if (
    (id === "minimax-cn" || id === "image-minimax") &&
    !options.skipMmxConfig &&
    !options.env
  ) {
    const key = readMmxConfigKey();
    if (key) return { apiKey: key, source: "mmx_config" };
  }

  if (!options.env) {
    try {
      const key = getEnvApiKey(id as any);
      if (typeof key === "string" && key.trim()) {
        return { apiKey: key.trim(), source: "env" };
      }
    } catch {
      // ignore pi-ai unknown provider
    }
  }

  return { source: "none" };
}

export function toCredentialStatus(resolved: ResolvedCredential): ProviderCredentialStatus {
  const apiKey = resolved.apiKey?.trim();
  return {
    configured: Boolean(apiKey),
    source: resolved.source,
    env_var: resolved.envVar ?? null,
    masked_hint: apiKey ? maskApiKey(apiKey) : null,
  };
}
