import fs from "node:fs";
import path from "node:path";
import type {
  RenderAdapter,
  RenderCapabilities,
  RenderRequest,
  RenderResult,
} from "../base";

export interface NanoBananaFetchResponse {
  status: number;
  ok?: boolean;
  json(): Promise<any>;
  text?(): Promise<string>;
}

export type NanoBananaFetcher = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<NanoBananaFetchResponse>;

export interface NanoBananaOptions {
  apiKey?: string;
  model?: string;
  credentialNamespace?: string;
  endpoint?: string;
  fetcher?: NanoBananaFetcher;
  sleepFn?: (ms: number) => Promise<void>;
  maxRetries?: number;
  baseDelayMs?: number;
  unitCostUsd?: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultFetcher(): NanoBananaFetcher {
  return async (url, init) => {
    const response = await fetch(url, init);
    return {
      status: response.status,
      ok: response.ok,
      json: () => response.json(),
      text: () => response.text(),
    };
  };
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export class NanoBananaImageAdapter implements RenderAdapter {
  readonly name = "image-nanobanana";
  readonly capabilities: RenderCapabilities = {
    operations: ["text_to_image"],
    mediaTypes: ["image/png", "image/jpeg", "image/webp"],
    strategies: ["direct_image", "hybrid_bg_plus_layout", "ai_native_poster"],
    assetTypes: ["poster", "social_graphic", "blog_illustration", "product_mockup"],
  };
  private readonly options: NanoBananaOptions;

  constructor(options: NanoBananaOptions = {}) {
    this.options = options;
  }

  private resolveModel(): string {
    const model = this.options.model ?? process.env.GEMINI_IMAGE_MODEL;
    if (!model || model.trim().length === 0) {
      throw new Error("未設定 GEMINI_IMAGE_MODEL（禁止寫死模型 ID，請以環境變數熱抽換）");
    }
    return model.trim();
  }

  private resolveApiKey(): string {
    const ns = this.options.credentialNamespace;
    const namespaced = ns ? process.env[`${ns}_GEMINI_API_KEY`] : undefined;
    const key = this.options.apiKey || namespaced || process.env.GEMINI_API_KEY;
    if (!key || key.trim().length === 0) {
      throw new Error("找不到 Gemini API key（請設定 GEMINI_API_KEY 或租戶命名空間金鑰）");
    }
    return key.trim();
  }

  healthCheck(): { ok: boolean; detail?: string } {
    try {
      const model = this.resolveModel();
      this.resolveApiKey();
      return { ok: true, detail: `model=${model}` };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  estimateCost(_req: RenderRequest): number {
    return this.options.unitCostUsd ?? 0.04;
  }

  async execute(req: RenderRequest): Promise<RenderResult> {
    const model = this.resolveModel();
    const apiKey = this.resolveApiKey();
    const fetcher = this.options.fetcher ?? defaultFetcher();
    const sleepFn = this.options.sleepFn ?? defaultSleep;
    const maxRetries = this.options.maxRetries ?? 3;
    const baseDelayMs = this.options.baseDelayMs ?? 500;
    const endpoint =
      this.options.endpoint ?? "https://generativelanguage.googleapis.com/v1beta/models";
    const url = `${endpoint}/${encodeURIComponent(model)}:generateContent`;
    const body = JSON.stringify({
      contents: [{ parts: [{ text: req.prompt }] }],
      generationConfig: {
        responseModalities: ["TEXT", "IMAGE"],
      },
    });

    let response: NanoBananaFetchResponse | undefined;
    let retries = 0;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      response = await fetcher(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body,
      });
      if (response.status >= 200 && response.status < 300) break;
      if (isRetryableStatus(response.status) && attempt < maxRetries) {
        retries += 1;
        await sleepFn(baseDelayMs * 2 ** attempt);
        continue;
      }
      throw new Error(`Gemini 圖片生成失敗：HTTP ${response.status}（model=${model}）`);
    }
    if (!response || response.status < 200 || response.status >= 300) {
      throw new Error(`Gemini 圖片生成失敗（model=${model}）`);
    }
    const payload = await response.json();
    const candidates: any[] = Array.isArray(payload?.candidates) ? payload.candidates : [];
    let inlineData: any;
    for (const candidate of candidates) {
      const parts: any[] = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
      for (const part of parts) {
        if (part?.inlineData?.data) {
          inlineData = part.inlineData;
          break;
        }
        if (part?.inline_data?.data) {
          inlineData = part.inline_data;
          break;
        }
      }
      if (inlineData) break;
    }
    if (!inlineData?.data) {
      throw new Error("Gemini 回應中找不到 inlineData 圖片資料");
    }
    const mimeType = String(inlineData.mimeType ?? inlineData.mime_type ?? "image/png");
    const buffer = Buffer.from(String(inlineData.data), "base64");
    fs.mkdirSync(req.outputDir, { recursive: true });
    const outPath = path.join(req.outputDir, req.outputFileName);
    fs.writeFileSync(outPath, buffer);
    return {
      adapter: this.name,
      mediaUnits: 1,
      estimatedCostUsd: this.estimateCost(req),
      outputFiles: [{ path: outPath, width: req.width, height: req.height, mimeType }],
      metadata: {
        generator: "image-nanobanana",
        model,
        mimeType,
        retries,
        prompt: req.prompt,
      },
    };
  }
}
