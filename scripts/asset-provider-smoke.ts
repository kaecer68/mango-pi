/**
 * Stage 4B 隔離真實 provider 影像生成冒煙（非 CI、需明確同意付費）。
 *
 * 使用方式：
 *   MANGO_ASSET_SMOKE=1 npx tsx scripts/asset-provider-smoke.ts \
 *     --confirm-paid-call --config /path/to/config.json [--credentials /path/to/credentials.json]
 *
 * 安全：
 * - 預設拒絕；必須同時有 MANGO_ASSET_SMOKE=1 與 --confirm-paid-call。
 * - 不把 mock 當真實結果；config.image_adapter 未設定或為 mock 直接拒絕。
 * - 只輸出 adapter 名稱、估算成本、輸出檔案數、bytes、sha256 前綴；不印任何金鑰或憑證內容。
 * - 輸出寫到隔離 temp dir，結束即刪除（除 MANGO_ASSET_SMOKE_KEEP=1）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadMktConfig } from "../core/runtime/agent-factory";
import { resolveProviderApiKey } from "../core/runtime/credentials-store";
import { sanitizeErrorMessage } from "../core/runtime/error-sanitize";
import { resolveImageAdapter } from "../adapters/image/resolver";

function readFlag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  return process.argv[index + 1];
}

function fail(code: string, message: string, exitCode = 2): never {
  console.error(`${code}: ${message}`);
  process.exit(exitCode);
}

async function main(): Promise<void> {
  if (process.env.MANGO_ASSET_SMOKE !== "1") {
    fail(
      "REFUSED",
      "這會呼叫真實付費 provider。請先明確設定 MANGO_ASSET_SMOKE=1 並加 --confirm-paid-call。",
    );
  }
  if (!process.argv.includes("--confirm-paid-call")) {
    fail("REFUSED", "缺少 --confirm-paid-call；拒絕呼叫付費影像生成。");
  }
  const configPath = readFlag("--config") ?? process.env.MANGO_ASSET_SMOKE_CONFIG;
  if (!configPath) {
    fail("CONFIG_REQUIRED", "需要 --config <path> 或 MANGO_ASSET_SMOKE_CONFIG。");
  }
  const credentialsPath = readFlag("--credentials") ?? process.env.MANGO_ASSET_SMOKE_CREDENTIALS;
  const config = loadMktConfig(configPath);
  const configured = typeof config.image_adapter === "string" ? config.image_adapter.trim() : "";
  if (!configured) {
    fail("NO_REAL_IMAGE_ADAPTER", "config 未設定 image_adapter；不允許以 mock 冒充真實 provider。");
  }
  if (configured.toLowerCase() === "mock" || configured.toLowerCase() === "image-mock") {
    fail("NO_REAL_IMAGE_ADAPTER", "config.image_adapter 是 mock；真實冒煙拒絕執行。");
  }

  // 只檢查是否存在，不輸出任何金鑰內容。
  const probeNames = ["MINIMAX_CN_API_KEY", "MINIMAX_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY"];
  const envKeyNames = probeNames.filter((name) => Boolean(process.env[name]?.trim()));
  const credentialProbe = resolveProviderApiKey(configured, {
    ...(credentialsPath ? { credentialsPath } : {}),
  });
  const credentialSource = credentialProbe.source;

  const adapter = resolveImageAdapter({
    configPath,
    ...(credentialsPath ? { credentialsPath } : {}),
  });
  if (!adapter) fail("ADAPTER_RESOLVE_FAILED", "無法解析 image adapter。");
  if (!adapter.capabilities.operations.includes("text_to_image")) {
    fail("CAPABILITY_MISSING", `adapter ${adapter.name} 不支援 text_to_image。`);
  }

  const width = Number(process.env.MANGO_ASSET_SMOKE_WIDTH ?? 512);
  const height = Number(process.env.MANGO_ASSET_SMOKE_HEIGHT ?? 512);
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "mango-asset-smoke-"));
  const outputFileName = `stage4b-smoke-${Date.now()}.png`;
  const request = {
    prompt:
      process.env.MANGO_ASSET_SMOKE_PROMPT?.trim() ||
      "A minimal clean product poster of a single ripe mango on a light neutral background, no text.",
    width: Number.isFinite(width) && width > 0 ? Math.floor(width) : 512,
    height: Number.isFinite(height) && height > 0 ? Math.floor(height) : 512,
    aspectRatio: "1:1",
    outputDir,
    outputFileName,
    operation: "text_to_image" as const,
    idempotencyKey: `stage4b-smoke-${Date.now()}`,
  };
  const estimate = adapter.estimateCost(request);
  if (!Number.isFinite(estimate) || estimate < 0) {
    fail("COST_UNKNOWN", "adapter 無法提供可接受的估算成本；拒絕送出付費呼叫。", 3);
  }

  console.log(
    JSON.stringify({
      event: "asset_provider_smoke_start",
      adapter: adapter.name,
      configured_adapter: configured,
      operations: adapter.capabilities.operations,
      estimated_cost_usd: estimate,
      env_key_present: envKeyNames.length > 0,
      credential_source: credentialSource,
      width: request.width,
      height: request.height,
    }),
  );

  try {
    const health = await adapter.healthCheck();
    if (!health?.ok) {
      fail("HEALTH_CHECK_FAILED", `adapter healthCheck 失敗：${sanitizeErrorMessage(String(health?.detail ?? "unknown"))}`);
    }
    const result = await adapter.execute(request);
    const outputs = result.outputFiles.map((file) => {
      const exists = fs.existsSync(file.path);
      const bytes = exists ? fs.readFileSync(file.path) : Buffer.alloc(0);
      return {
        exists,
        bytes: bytes.length,
        sha256_prefix: bytes.length
          ? crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 12)
          : null,
        mime_type: file.mimeType ?? null,
      };
    });
    const ok = outputs.length > 0 && outputs.every((item) => item.exists && item.bytes > 0);
    console.log(
      JSON.stringify({
        event: "asset_provider_smoke_result",
        ok,
        adapter: result.adapter,
        media_units: result.mediaUnits,
        estimated_cost_usd: result.estimatedCostUsd,
        output_files: outputs.length,
        outputs,
      }),
    );
    if (!ok) fail("OUTPUT_MISSING", "adapter 回報成功但沒有可驗證的非空輸出檔。", 4);
  } catch (error) {
    const message = error instanceof Error ? sanitizeErrorMessage(error.message) : "unknown error";
    fail("SMOKE_FAILED", message, 1);
  } finally {
    if (process.env.MANGO_ASSET_SMOKE_KEEP === "1") {
      console.log(JSON.stringify({ event: "asset_provider_smoke_kept", output_dir: outputDir }));
    } else {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  }
}

void main();
