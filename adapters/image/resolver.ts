import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RenderAdapter } from "../base";
import { MiniMaxImageAdapter } from "./image-minimax";
import { NanoBananaImageAdapter } from "./image-nanobanana";
import { ComfyUiImageAdapter } from "./image-comfyui";
import { MockImageAdapter } from "./image-mock";
import { loadMktConfig, type MktConfig } from "../../core/runtime/agent-factory";

export type ImageAdapterKind = "minimax" | "nanobanana" | "comfyui" | "mock";

export interface ResolveImageAdapterOptions {
  env?: Record<string, string | undefined>;
  config?: MktConfig;
  configPath?: string;
  credentialNamespace?: string;
}

function envReader(options: ResolveImageAdapterOptions): (name: string) => string | undefined {
  if (options.env) return (name) => options.env?.[name];
  return (name) => process.env[name];
}

function readMmxConfigKey(): string | undefined {
  try {
    const file = path.join(os.homedir(), ".mmx", "config.json");
    if (!fs.existsSync(file)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const key = parsed?.api_key;
    return typeof key === "string" && key.trim() ? key.trim() : undefined;
  } catch {
    return undefined;
  }
}

function normalizeKind(value: unknown): ImageAdapterKind | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "minimax" || normalized === "image-minimax" || normalized === "minimax-cn") {
    return "minimax";
  }
  if (
    normalized === "nanobanana" ||
    normalized === "image-nanobanana" ||
    normalized === "nano-banana" ||
    normalized === "gemini"
  ) {
    return "nanobanana";
  }
  if (normalized === "comfyui" || normalized === "image-comfyui" || normalized === "comfy") {
    return "comfyui";
  }
  if (normalized === "mock" || normalized === "image-mock") return "mock";
  return undefined;
}

function buildAdapter(
  kind: ImageAdapterKind,
  options: ResolveImageAdapterOptions,
  env: (name: string) => string | undefined,
): RenderAdapter {
  if (kind === "minimax") {
    return new MiniMaxImageAdapter({
      ...(options.credentialNamespace ? { credentialNamespace: options.credentialNamespace } : {}),
      ...(options.env
        ? {
            // 測試隔離：以 options.env 驅動 key/endpoint 解析時，透過 apiKey 與 endpoint 注入；
            // 若未提供 apiKey，仍交給 adapter 的環境／config 解析。
            ...(env("MINIMAX_CN_API_KEY")
              ? { apiKey: env("MINIMAX_CN_API_KEY")!, region: "cn" as const }
              : env("MINIMAX_API_KEY")
                ? { apiKey: env("MINIMAX_API_KEY")! }
                : {}),
            ...(env("MINIMAX_IMAGE_ENDPOINT")
              ? { endpoint: env("MINIMAX_IMAGE_ENDPOINT")! }
              : {}),
            ...(env("MINIMAX_IMAGE_MODEL")
              ? { model: env("MINIMAX_IMAGE_MODEL")! }
              : {}),
          }
        : {}),
    });
  }
  if (kind === "nanobanana") return new NanoBananaImageAdapter();
  if (kind === "comfyui") return new ComfyUiImageAdapter();
  return new MockImageAdapter({ unitCostUsd: 0 });
}

export function resolveImageAdapter(options: ResolveImageAdapterOptions = {}): RenderAdapter {
  const env = envReader(options);
  const config =
    options.config ??
    (() => {
      try {
        return loadMktConfig(options.configPath);
      } catch {
        return {};
      }
    })();
  const explicitRaw =
    env("MKT_IMAGE_ADAPTER") ??
    (typeof config?.image_adapter === "string" ? config.image_adapter : undefined);
  const explicitKind = normalizeKind(explicitRaw);
  if (explicitRaw && explicitRaw.trim()) {
    if (!explicitKind) {
      throw new Error(`不支援的 image_adapter：${explicitRaw}`);
    }
    return buildAdapter(explicitKind, options, env);
  }

  const ns = options.credentialNamespace?.trim();
  const minimaxKey =
    (ns ? env(`${ns}_MINIMAX_CN_API_KEY`) : undefined) ??
    (ns ? env(`${ns}_MINIMAX_API_KEY`) : undefined) ??
    env("MINIMAX_CN_API_KEY") ??
    env("MINIMAX_API_KEY") ??
    (options.env ? undefined : readMmxConfigKey());
  if (minimaxKey) return buildAdapter("minimax", options, env);

  if (env("GEMINI_API_KEY") && env("GEMINI_IMAGE_MODEL")) {
    return new NanoBananaImageAdapter();
  }
  if (env("COMFYUI_BASE_URL")) {
    return new ComfyUiImageAdapter();
  }
  return new MockImageAdapter({ unitCostUsd: 0 });
}
