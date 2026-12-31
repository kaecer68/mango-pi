/**
 * W3：真實 provider `/models` 唯讀 UAT 腳本（只 GET 模型清單，不呼叫 completion，不輸出金鑰）。
 *
 * 用法：
 *   npx tsx scripts/provider-models-readonly.ts --provider <providerId> [--json]
 *     [--config <path>] [--credentials <path>] [--model-cache <path>]
 *
 * 憑證只從 Setup 手動儲存的本機 credential store 讀取（env={}，不用程序環境變數）。
 * refresh_mode=live_api 表示實際 GET /models 成功；catalog_fallback 顯示唯讀端點不可用。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { refreshProviderModels, resolveCatalogConfigPath, resolveModelCatalogCachePath } from "../core/runtime/model-catalog";
import { resolveCredentialsPath } from "../core/runtime/credentials-store";
import { sanitizeErrorMessage } from "../core/runtime/error-sanitize";
import type { ProviderRefreshOptions } from "../core/runtime/model-catalog";

export interface ProviderModelsReadOnlyOptions extends ProviderRefreshOptions {
  providerId: string;
}

export interface ProviderModelsReadOnlyResult {
  provider_id: string;
  refresh_mode: "live_api" | "catalog_fallback";
  message: string;
  added_count: number;
  credential_ready: boolean;
  model_count: number;
  models: Array<{
    id: string;
    name: string;
    visible: boolean;
    capabilities: string[];
  }>;
}

export async function checkProviderModelsReadOnly(
  options: ProviderModelsReadOnlyOptions,
): Promise<ProviderModelsReadOnlyResult> {
  const providerId = options.providerId.trim();
  if (!providerId) throw new Error("缺少 providerId");
  const response = await refreshProviderModels(providerId, {
    configPath: options.configPath,
    credentialsPath: options.credentialsPath,
    modelCatalogCachePath: options.modelCatalogCachePath,
    providerModelFetcher: options.providerModelFetcher,
    env: {},
  });
  const provider = response.snapshot.providers.find((item) => item.id === providerId);
  const credentialReady =
    Boolean(provider?.credential.configured) || provider?.requires_api_key === false;
  return {
    provider_id: providerId,
    refresh_mode: response.refresh_mode,
    message: response.message,
    added_count: response.added_count,
    credential_ready: credentialReady,
    model_count: response.models.length,
    models: response.models.map((model) => ({
      id: model.id,
      name: model.name,
      visible: model.visible,
      capabilities: [...model.capabilities],
    })),
  };
}

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index >= 0 && index + 1 < args.length) return args[index + 1];
  return undefined;
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const args = process.argv.slice(2);
  const providerId = argValue(args, "--provider");
  if (!providerId) {
    process.stderr.write("需要 --provider <providerId>\n");
    process.exitCode = 1;
    return;
  }
  const result = await checkProviderModelsReadOnly({
    providerId,
    configPath: argValue(args, "--config") ?? resolveCatalogConfigPath(),
    credentialsPath: argValue(args, "--credentials") ?? resolveCredentialsPath(),
    modelCatalogCachePath:
      argValue(args, "--model-cache") ?? resolveModelCatalogCachePath(),
  });
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(
      [
        `Provider /models 唯讀檢查：${result.provider_id}`,
        `模式：${result.refresh_mode}`,
        `訊息：${result.message}`,
        `憑證：${result.credential_ready ? "ready" : "missing"}；模型數：${result.model_count}`,
        ...result.models.map(
          (model) =>
            `  - ${model.id}${model.visible ? "" : "（未啟用）"}${model.capabilities.length > 0 ? ` [${model.capabilities.join(",")}]` : ""}`,
        ),
      ].join("\n") + "\n",
    );
  }
  if (result.refresh_mode !== "live_api") process.exitCode = 2;
}

const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedFile && invokedFile === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    process.stderr.write(`${sanitizeErrorMessage(error instanceof Error ? error.message : String(error))}\n`);
    process.exitCode = 1;
  });
}
