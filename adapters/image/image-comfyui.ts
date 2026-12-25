import fs from "node:fs";
import path from "node:path";
import type {
  RenderAdapter,
  RenderCapabilities,
  RenderRequest,
  RenderResult,
} from "../base";

export interface ComfyFetchResponse {
  status: number;
  ok?: boolean;
  json?: () => Promise<any>;
  arrayBuffer?: () => Promise<ArrayBuffer>;
  text?: () => Promise<string>;
}

export type ComfyFetcher = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<ComfyFetchResponse>;

export interface ComfyUiOptions {
  baseUrl?: string;
  fetcher?: ComfyFetcher;
  sleepFn?: (ms: number) => Promise<void>;
  maxPolls?: number;
  pollIntervalMs?: number;
  unitCostUsd?: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultFetcher(): ComfyFetcher {
  return async (url, init) => {
    const response = await fetch(url, init);
    return {
      status: response.status,
      ok: response.ok,
      json: () => response.json(),
      arrayBuffer: () => response.arrayBuffer(),
      text: () => response.text(),
    };
  };
}

export function buildComfyWorkflow(req: RenderRequest): Record<string, unknown> {
  const seedRaw = Number(req.metadata?.seed);
  const seed = Number.isFinite(seedRaw) && seedRaw > 0
    ? Math.floor(seedRaw)
    : Math.abs(req.prompt.split("").reduce((sum, ch) => sum + ch.charCodeAt(0), 0)) % 2147483647 || 12345;
  const negative =
    typeof req.metadata?.negativePrompt === "string"
      ? req.metadata.negativePrompt
      : "text, watermark, logo, blurry, low quality, deformed";
  return {
    "3": {
      class_type: "KSampler",
      inputs: {
        seed,
        steps: 20,
        cfg: 7,
        sampler_name: "euler",
        scheduler: "normal",
        denoise: 1,
        model: ["4", 0],
        positive: ["6", 0],
        negative: ["7", 0],
        latent_image: ["5", 0],
      },
    },
    "4": {
      class_type: "CheckpointLoaderSimple",
      inputs: { ckpt_name: "model.safetensors" },
    },
    "5": {
      class_type: "EmptyLatentImage",
      inputs: { width: req.width, height: req.height, batch_size: 1 },
    },
    "6": {
      class_type: "CLIPTextEncode",
      inputs: { text: req.prompt, clip: ["4", 1] },
    },
    "7": {
      class_type: "CLIPTextEncode",
      inputs: { text: negative, clip: ["4", 1] },
    },
    "8": {
      class_type: "VAEDecode",
      inputs: { samples: ["3", 0], vae: ["4", 2] },
    },
    "9": {
      class_type: "SaveImage",
      inputs: { images: ["8", 0], filename_prefix: "mango-pi" },
    },
  };
}

function extractOutputFilename(historyPayload: any, promptId: string): string | undefined {
  if (!historyPayload || typeof historyPayload !== "object") return undefined;
  const entry = historyPayload[promptId] ?? historyPayload;
  const outputs = entry?.outputs;
  if (!outputs || typeof outputs !== "object") return undefined;
  for (const node of Object.values(outputs) as any[]) {
    if (Array.isArray(node?.images) && node.images.length > 0) {
      const image = node.images[0];
      if (image?.filename) {
        const subfolder = image.subfolder ? `&subfolder=${encodeURIComponent(String(image.subfolder))}` : "";
        const type = image.type ? `&type=${encodeURIComponent(String(image.type))}` : "";
        return `?filename=${encodeURIComponent(String(image.filename))}${subfolder}${type}`;
      }
    }
  }
  return undefined;
}

export class ComfyUiImageAdapter implements RenderAdapter {
  readonly name = "image-comfyui";
  readonly capabilities: RenderCapabilities = {
    operations: ["text_to_image"],
    mediaTypes: ["image/png"],
    strategies: ["direct_image", "hybrid_bg_plus_layout", "ai_native_poster"],
    assetTypes: ["poster", "social_graphic", "blog_illustration", "product_mockup"],
    zeroExternalDeps: false,
  };
  private readonly options: ComfyUiOptions;

  constructor(options: ComfyUiOptions = {}) {
    this.options = options;
  }

  private baseUrl(): string {
    const raw = this.options.baseUrl ?? process.env.COMFYUI_BASE_URL ?? "http://127.0.0.1:8188";
    return raw.replace(/\/+$/, "");
  }

  healthCheck(): { ok: boolean; detail?: string } {
    return { ok: true, detail: `ComfyUI baseUrl=${this.baseUrl()}` };
  }

  estimateCost(_req: RenderRequest): number {
    return this.options.unitCostUsd ?? 0;
  }

  async execute(req: RenderRequest): Promise<RenderResult> {
    const fetcher = this.options.fetcher ?? defaultFetcher();
    const sleepFn = this.options.sleepFn ?? defaultSleep;
    const maxPolls = this.options.maxPolls ?? 30;
    const pollIntervalMs = this.options.pollIntervalMs ?? 500;
    const base = this.baseUrl();
    const workflow = buildComfyWorkflow(req);
    const promptResponse = await fetcher(`${base}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: workflow, client_id: "mango-pi" }),
    });
    if (promptResponse.status < 200 || promptResponse.status >= 300) {
      throw new Error(`ComfyUI /prompt 失敗：HTTP ${promptResponse.status}`);
    }
    const promptPayload = (await promptResponse.json?.()) ?? {};
    const promptId = String(promptPayload.prompt_id ?? "");
    if (!promptId) throw new Error("ComfyUI /prompt 回應缺少 prompt_id");

    let viewQuery: string | undefined;
    for (let poll = 0; poll < maxPolls; poll += 1) {
      const historyResponse = await fetcher(`${base}/history/${encodeURIComponent(promptId)}`);
      if (historyResponse.status >= 200 && historyResponse.status < 300) {
        const historyPayload = (await historyResponse.json?.()) ?? {};
        viewQuery = extractOutputFilename(historyPayload, promptId);
        if (viewQuery) break;
      }
      if (poll < maxPolls - 1) await sleepFn(pollIntervalMs);
    }
    if (!viewQuery) throw new Error(`ComfyUI 輪詢逾時（prompt_id=${promptId}）`);

    const viewResponse = await fetcher(`${base}/view${viewQuery}`);
    if (viewResponse.status < 200 || viewResponse.status >= 300) {
      throw new Error(`ComfyUI /view 失敗：HTTP ${viewResponse.status}`);
    }
    if (!viewResponse.arrayBuffer) throw new Error("ComfyUI /view 回應不支援 arrayBuffer");
    const buffer = Buffer.from(await viewResponse.arrayBuffer());
    fs.mkdirSync(req.outputDir, { recursive: true });
    const outPath = path.join(req.outputDir, req.outputFileName);
    fs.writeFileSync(outPath, buffer);
    return {
      adapter: this.name,
      mediaUnits: 1,
      estimatedCostUsd: this.estimateCost(req),
      outputFiles: [{ path: outPath, width: req.width, height: req.height, mimeType: "image/png" }],
      metadata: { prompt_id: promptId, filenameQuery: viewQuery },
    };
  }
}
