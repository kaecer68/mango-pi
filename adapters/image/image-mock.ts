import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type {
  RenderAdapter,
  RenderCapabilities,
  RenderRequest,
  RenderResult,
} from "../base";

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i]!;
    for (let j = 0; j < 8; j += 1) {
      const mask = -(crc & 1);
      crc = (crc >>> 1) ^ (0xedb88320 & mask);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crcBuf]);
}

function parseHexColor(input: string | undefined, fallback: [number, number, number]): [number, number, number] {
  if (!input) return fallback;
  const m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(input.trim());
  if (!m) return fallback;
  let hex = m[1]!;
  if (hex.length === 3) hex = hex.split("").map((c) => c + c).join("");
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
}

/** 產生合法 RGB PNG（zlib deflate + CRC32），含方向性漸層與幾何色塊。 */
export function generateMockPng(
  width: number,
  height: number,
  colorPalette: string[] = [],
): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error("width / height 必須是正整數");
  }
  const c1 = parseHexColor(colorPalette[0], [9, 10, 14]);
  const c2 = parseHexColor(colorPalette[1] ?? colorPalette[0], [82, 240, 190]);
  const accent = parseHexColor(colorPalette[2] ?? colorPalette[1], [238, 196, 105]);
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter none
    const ty = y / Math.max(1, height - 1);
    for (let x = 0; x < width; x += 1) {
      const tx = x / Math.max(1, width - 1);
      const t = Math.min(1, Math.max(0, tx * 0.45 + ty * 0.55));
      let r = Math.round(c1[0] + (c2[0] - c1[0]) * t);
      let g = Math.round(c1[1] + (c2[1] - c1[1]) * t);
      let b = Math.round(c1[2] + (c2[2] - c1[2]) * t);
      // 幾何色塊：右上與左下兩個半透明圓/方塊
      const cx = width * 0.78;
      const cy = height * 0.24;
      const radius = Math.min(width, height) * 0.22;
      const dist2 = (x - cx) ** 2 + (y - cy) ** 2;
      if (dist2 < radius * radius) {
        r = Math.round(r * 0.45 + accent[0] * 0.55);
        g = Math.round(g * 0.45 + accent[1] * 0.55);
        b = Math.round(b * 0.45 + accent[2] * 0.55);
      }
      if (x > width * 0.08 && x < width * 0.34 && y > height * 0.62 && y < height * 0.82) {
        r = Math.round(r * 0.55 + c2[0] * 0.45);
        g = Math.round(g * 0.55 + c2[1] * 0.45);
        b = Math.round(b * 0.55 + c2[2] * 0.45);
      }
      const idx = rowStart + 1 + x * 3;
      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export class MockImageAdapter implements RenderAdapter {
  readonly name = "image-mock";
  readonly capabilities: RenderCapabilities = {
    operations: ["text_to_image"],
    mediaTypes: ["image/png"],
    strategies: ["direct_image", "hybrid_bg_plus_layout", "ai_native_poster"],
    assetTypes: ["poster", "social_graphic", "blog_illustration", "product_mockup"],
    zeroExternalDeps: true,
    supportsAbortSignal: true,
    supportsIdempotency: true,
  };
  readonly unitCostUsd: number;

  constructor(options: { unitCostUsd?: number } = {}) {
    this.unitCostUsd = options.unitCostUsd ?? 0.02;
  }

  healthCheck(): { ok: boolean; detail?: string } {
    return { ok: true, detail: "image-mock 為純 Node PNG 產生器" };
  }

  estimateCost(_req: RenderRequest): number {
    return this.unitCostUsd;
  }

  async execute(req: RenderRequest): Promise<RenderResult> {
    if (req.signal?.aborted) throw new Error("渲染已取消");
    fs.mkdirSync(req.outputDir, { recursive: true });
    const outPath = path.join(req.outputDir, req.outputFileName);
    const png = generateMockPng(req.width, req.height, req.colorPalette);
    fs.writeFileSync(outPath, png);
    return {
      adapter: this.name,
      mediaUnits: 1,
      estimatedCostUsd: this.estimateCost(req),
      outputFiles: [
        { path: outPath, width: req.width, height: req.height, mimeType: "image/png" },
      ],
      metadata: { generator: "image-mock", prompt: req.prompt, bytes: png.length },
    };
  }
}
