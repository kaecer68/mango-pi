import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  RenderAdapter,
  RenderCapabilities,
  RenderRequest,
  RenderResult,
} from "../base";
import { sanitizeErrorMessage } from "../../core/runtime/error-sanitize";

export interface MiniMaxFetchResponse {
  status: number;
  ok?: boolean;
  json?(): Promise<any>;
  text?(): Promise<string>;
  arrayBuffer?(): Promise<ArrayBuffer>;
}

export type MiniMaxFetcher = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<MiniMaxFetchResponse>;

export interface MiniMaxImageOptions {
  apiKey?: string;
  credentialNamespace?: string;
  endpoint?: string;
  region?: "cn" | "global" | string;
  model?: string;
  fetcher?: MiniMaxFetcher;
  sleepFn?: (ms: number) => Promise<void>;
  maxRetries?: number;
  baseDelayMs?: number;
  unitCostUsd?: number;
  configPath?: string;
  promptOptimizer?: boolean;
}

const CN_ENDPOINT = "https://api.minimaxi.com/v1/image_generation";
const GLOBAL_ENDPOINT = "https://api.minimax.io/v1/image_generation";
const DEFAULT_MODEL = "image-01";
const SUPPORTED_ASPECT_RATIOS = [
  "1:1",
  "16:9",
  "4:3",
  "3:2",
  "2:3",
  "3:4",
  "9:16",
  "21:9",
] as const;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultFetcher(): MiniMaxFetcher {
  return async (url, init) => {
    const response = await fetch(url, init);
    return {
      status: response.status,
      ok: response.ok,
      json: () => response.json(),
      text: () => response.text(),
      arrayBuffer: () => response.arrayBuffer(),
    };
  };
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function parseRatio(value: string): number | undefined {
  const match = value.trim().match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/);
  if (!match) return undefined;
  const w = Number(match[1]);
  const h = Number(match[2]);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return undefined;
  return w / h;
}

/** 將任意比例映射到 MiniMax 支援的原生 aspect_ratio（以對數距離找最接近者）。 */
export function mapMiniMaxAspectRatio(
  aspectRatio?: string,
  width?: number,
  height?: number,
): string {
  const normalized = (aspectRatio ?? "").trim();
  if ((SUPPORTED_ASPECT_RATIOS as readonly string[]).includes(normalized)) {
    return normalized;
  }
  let ratio = parseRatio(normalized);
  if (ratio === undefined && width && height && width > 0 && height > 0) {
    ratio = width / height;
  }
  if (ratio === undefined) return "1:1";
  let best: string = SUPPORTED_ASPECT_RATIOS[0];
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of SUPPORTED_ASPECT_RATIOS) {
    const candidateRatio = parseRatio(candidate)!;
    const distance = Math.abs(Math.log(ratio / candidateRatio));
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return best;
}

function readMmxConfigApiKey(configPath: string): string | undefined {
  try {
    if (!fs.existsSync(configPath) || !fs.statSync(configPath).isFile()) return undefined;
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    const key = parsed?.api_key;
    return typeof key === "string" && key.trim() ? key.trim() : undefined;
  } catch {
    return undefined;
  }
}

export class MiniMaxImageAdapter implements RenderAdapter {
  readonly name = "image-minimax";
  readonly capabilities: RenderCapabilities = {
    operations: ["text_to_image"],
    mediaTypes: ["image/png", "image/jpeg", "image/webp"],
    strategies: ["direct_image", "hybrid_bg_plus_layout", "ai_native_poster"],
    assetTypes: [
      "poster",
      "social_graphic",
      "blog_illustration",
      "product_mockup",
      "comic_4panel",
    ],
    zeroExternalDeps: false,
  };
  private readonly options: MiniMaxImageOptions;

  constructor(options: MiniMaxImageOptions = {}) {
    this.options = options;
  }

  private resolveKey(): { key: string; source: string; isCn: boolean } {
    const explicit = this.options.apiKey?.trim();
    if (explicit) return { key: explicit, source: "options", isCn: false };
    const ns = this.options.credentialNamespace?.trim();
    if (ns) {
      const cn = process.env[`${ns}_MINIMAX_CN_API_KEY`]?.trim();
      if (cn) return { key: cn, source: "namespaced_cn", isCn: true };
      const global = process.env[`${ns}_MINIMAX_API_KEY`]?.trim();
      if (global) return { key: global, source: "namespaced", isCn: false };
    }
    const envCn = process.env.MINIMAX_CN_API_KEY?.trim();
    if (envCn) return { key: envCn, source: "env_cn", isCn: true };
    const envGlobal = process.env.MINIMAX_API_KEY?.trim();
    if (envGlobal) return { key: envGlobal, source: "env", isCn: false };
    const configPath =
      this.options.configPath ?? path.join(os.homedir(), ".mmx", "config.json");
    const fromConfig = readMmxConfigApiKey(configPath);
    if (fromConfig) return { key: fromConfig, source: "mmx_config", isCn: false };
    throw new Error(
      "找不到 MiniMax API key（請設定 MINIMAX_CN_API_KEY／MINIMAX_API_KEY 或 ~/.mmx/config.json）",
    );
  }

  private resolveEndpoint(keyInfo: { isCn: boolean }): string {
    const explicit = this.options.endpoint?.trim() || process.env.MINIMAX_IMAGE_ENDPOINT?.trim();
    if (explicit) return explicit;
    if (this.options.region === "cn" || (this.options.region !== "global" && keyInfo.isCn)) {
      return CN_ENDPOINT;
    }
    return GLOBAL_ENDPOINT;
  }

  private resolveModel(): string {
    const model = this.options.model?.trim() || process.env.MINIMAX_IMAGE_MODEL?.trim();
    return model || DEFAULT_MODEL;
  }

  healthCheck(): { ok: boolean; detail?: string } {
    try {
      const keyInfo = this.resolveKey();
      return {
        ok: true,
        detail: `model=${this.resolveModel()} endpoint=${this.resolveEndpoint(keyInfo)} keySource=${keyInfo.source}`,
      };
    } catch (error) {
      return {
        ok: false,
        detail: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  estimateCost(_req: RenderRequest): number {
    return this.options.unitCostUsd ?? 0.04;
  }

  private writeImageBuffer(
    req: RenderRequest,
    buffer: Buffer,
    mimeType: string,
  ): { outPath: string; mimeType: string } {
    fs.mkdirSync(req.outputDir, { recursive: true });
    const outPath = path.join(req.outputDir, req.outputFileName);
    fs.writeFileSync(outPath, buffer);
    return { outPath, mimeType };
  }

  private async downloadUrl(
    url: string,
    req: RenderRequest,
    fetcher: MiniMaxFetcher,
  ): Promise<{ outPath: string; mimeType: string }> {
    const response = await fetcher(url, { method: "GET", headers: {} });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`MiniMax 圖片下載失敗：HTTP ${response.status}`);
    }
    let buffer: Buffer;
    if (response.arrayBuffer) {
      buffer = Buffer.from(await response.arrayBuffer());
    } else {
      const fallback = await fetch(url);
      if (!fallback.ok) throw new Error(`MiniMax 圖片下載失敗：HTTP ${fallback.status}`);
      buffer = Buffer.from(await fallback.arrayBuffer());
    }
    const mimeType = url.toLowerCase().endsWith(".webp")
      ? "image/webp"
      : url.toLowerCase().endsWith(".jpg") || url.toLowerCase().endsWith(".jpeg")
        ? "image/jpeg"
        : "image/png";
    return this.writeImageBuffer(req, buffer, mimeType);
  }

  async execute(req: RenderRequest): Promise<RenderResult> {
    try {
      const keyInfo = this.resolveKey();
      const endpoint = this.resolveEndpoint(keyInfo);
      const model = this.resolveModel();
      const fetcher = this.options.fetcher ?? defaultFetcher();
      const sleepFn = this.options.sleepFn ?? defaultSleep;
      const maxRetries = this.options.maxRetries ?? 3;
      const baseDelayMs = this.options.baseDelayMs ?? 500;
      const promptOptimizer = this.options.promptOptimizer === true;
      const aspectRatio = mapMiniMaxAspectRatio(
        req.aspectRatio,
        req.width,
        req.height,
      );
      let currentPrompt = req.prompt;
      let safetyRetried = false;
      let retries = 0;
      let payload: any = null;

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        const body = JSON.stringify({
          model,
          prompt: currentPrompt,
          aspect_ratio: aspectRatio,
          response_format: "base64",
          n: 1,
          prompt_optimizer: promptOptimizer,
        });
        let response: MiniMaxFetchResponse;
        try {
          response = await fetcher(endpoint, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${keyInfo.key}`,
            },
            body,
          });
        } catch (error) {
          const message = sanitizeErrorMessage(
            error instanceof Error ? error.message : String(error),
          );
          if (attempt < maxRetries) {
            retries += 1;
            await sleepFn(baseDelayMs * 2 ** attempt);
            continue;
          }
          throw new Error(`MiniMax 圖片生成失敗：連線錯誤（${message}）`);
        }

        if (response.status >= 200 && response.status < 300) {
          let parsed: any = {};
          try {
            parsed = (await response.json?.()) ?? {};
          } catch {
            parsed = {};
          }
          const baseResp = parsed?.base_resp ?? {};
          const statusCode = Number(baseResp?.status_code ?? 0);
          const statusMsg = String(baseResp?.status_msg ?? "");
          const baseSummary = `status_code=${Number.isFinite(statusCode) ? statusCode : 0}，status_msg=${statusMsg ? sanitizeErrorMessage(statusMsg) : "（無）"}`;
          const data = parsed?.data ?? {};
          const base64Raw = Array.isArray(data.image_base64)
            ? data.image_base64[0]
            : typeof data.image_base64 === "string"
              ? data.image_base64
              : undefined;
          const urlRaw = Array.isArray(data.image_urls)
            ? data.image_urls[0]
            : typeof data.image_urls === "string"
              ? data.image_urls
              : undefined;
          const hasImage =
            (typeof base64Raw === "string" && base64Raw.trim().length > 0) ||
            (typeof urlRaw === "string" && urlRaw.trim().length > 0);
          const authError = statusCode === 401 || statusCode === 1004;
          const safetyError =
            statusCode === 1026 ||
            statusCode === 1027 ||
            /sensitive|safety|policy/i.test(statusMsg);

          if (authError) {
            throw new Error(`MiniMax 圖片生成失敗：驗證錯誤（${baseSummary}）`);
          }
          if (safetyError) {
            if (!safetyRetried) {
              safetyRetried = true;
              currentPrompt =
                "Neutral professional editorial photograph, clean single scene, soft natural lighting, plain uncluttered background, no readable characters or symbols.";
              retries += 1;
              await sleepFn(baseDelayMs);
              attempt -= 1;
              continue;
            }
            throw new Error(`MiniMax 圖片生成失敗：內容安全限制（${baseSummary}）`);
          }
          const retryableBase = statusCode !== 0;
          if (hasImage && statusCode === 0) {
            payload = parsed;
            break;
          }
          if (retryableBase || !hasImage) {
            if (attempt < maxRetries) {
              retries += 1;
              await sleepFn(baseDelayMs * 2 ** attempt);
              continue;
            }
            throw new Error(
              `MiniMax 圖片生成失敗：${hasImage ? "供應商回應錯誤" : "回應缺少圖片資料"}（${baseSummary}）`,
            );
          }
          payload = parsed;
          break;
        }

        if (isRetryableStatus(response.status) && attempt < maxRetries) {
          retries += 1;
          await sleepFn(baseDelayMs * 2 ** attempt);
          continue;
        }
        let detail = "";
        try {
          detail = (await response.text?.()) ?? "";
        } catch {
          detail = "";
        }
        throw new Error(
          `MiniMax 圖片生成失敗：HTTP ${response.status}${detail ? `（${sanitizeErrorMessage(detail)}）` : ""}`,
        );
      }

      if (!payload) {
        throw new Error("MiniMax 圖片生成失敗：重試後仍無有效回應");
      }
      const data = payload?.data ?? {};
      const base64Raw = Array.isArray(data.image_base64)
        ? data.image_base64[0]
        : typeof data.image_base64 === "string"
          ? data.image_base64
          : undefined;
      const urlRaw = Array.isArray(data.image_urls)
        ? data.image_urls[0]
        : typeof data.image_urls === "string"
          ? data.image_urls
          : undefined;

      let written: { outPath: string; mimeType: string };
      if (typeof base64Raw === "string" && base64Raw.trim()) {
        const match = base64Raw.match(/^data:([^;]+);base64,(.*)$/s);
        const mimeType = match?.[1] ?? "image/png";
        const buffer = Buffer.from((match?.[2] ?? base64Raw).trim(), "base64");
        written = this.writeImageBuffer(req, buffer, mimeType);
      } else if (typeof urlRaw === "string" && urlRaw.trim()) {
        written = await this.downloadUrl(urlRaw.trim(), req, fetcher);
      } else {
        const baseResp = payload?.base_resp ?? {};
        const statusCode = Number(baseResp?.status_code ?? 0);
        const statusMsg = String(baseResp?.status_msg ?? "");
        throw new Error(
          `MiniMax 圖片生成失敗：回應缺少圖片資料（status_code=${Number.isFinite(statusCode) ? statusCode : 0}，status_msg=${statusMsg ? sanitizeErrorMessage(statusMsg) : "（無）"}）`,
        );
      }

      return {
        adapter: this.name,
        mediaUnits: 1,
        estimatedCostUsd: this.estimateCost(req),
        outputFiles: [
          {
            path: written.outPath,
            width: req.width,
            height: req.height,
            mimeType: written.mimeType,
          },
        ],
        metadata: {
          generator: "image-minimax",
          model,
          aspect_ratio: aspectRatio,
          mimeType: written.mimeType,
          retries,
          prompt: currentPrompt,
        },
      };
    } catch (error) {
      throw new Error(
        sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
      );
    }
  }
}
