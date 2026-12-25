export type RenderOperation =
  | "text_to_image"
  | "image_edit"
  | "reference_image"
  | "mask"
  | "variant";

export interface RenderCapabilities {
  mediaTypes: string[];
  strategies: string[];
  assetTypes?: string[];
  zeroExternalDeps?: boolean;
  /** 宣稱支援的生成操作；舊 adapter 未宣告時視為只有 text_to_image。 */
  operations?: RenderOperation[];
  supportsAbortSignal?: boolean;
  supportsIdempotency?: boolean;
}

export interface RenderRequest {
  prompt: string;
  width: number;
  height: number;
  aspectRatio?: string;
  outputDir: string;
  outputFileName: string;
  assetType?: string;
  renderStrategy?: string;
  colorPalette?: string[];
  metadata?: Record<string, unknown>;
  operation?: RenderOperation;
  sourceImagePath?: string;
  maskPath?: string;
  referenceImagePaths?: string[];
  signal?: AbortSignal;
  idempotencyKey?: string;
}

export interface RenderOutputFile {
  path: string;
  width?: number;
  height?: number;
  mimeType?: string;
}

export interface RenderResult {
  adapter: string;
  mediaUnits: number;
  estimatedCostUsd: number;
  outputFiles: RenderOutputFile[];
  metadata?: Record<string, unknown>;
}

export interface RenderAdapter {
  name: string;
  capabilities: RenderCapabilities;
  healthCheck(): Promise<{ ok: boolean; detail?: string }> | { ok: boolean; detail?: string };
  estimateCost(req: RenderRequest): number;
  execute(req: RenderRequest): Promise<RenderResult>;
}

export class AdapterRegistry {
  private readonly adapters = new Map<string, RenderAdapter>();

  register(adapter: RenderAdapter): void {
    this.adapters.set(adapter.name, adapter);
  }

  get(name: string): RenderAdapter | undefined {
    return this.adapters.get(name);
  }

  require(name: string): RenderAdapter {
    const adapter = this.adapters.get(name);
    if (!adapter) throw new Error(`找不到渲染 adapter：${name}`);
    return adapter;
  }

  list(): RenderAdapter[] {
    return [...this.adapters.values()];
  }
}
