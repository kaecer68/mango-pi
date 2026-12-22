import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type ToolCall,
} from "@mariozechner/pi-ai";
import { VideoPipelineEngine } from "../core/engine/video-pipeline";
import { MockImageAdapter, generateMockPng } from "../adapters/image/image-mock";
import { ComfyUiImageAdapter } from "../adapters/image/image-comfyui";
import { packageVideoFlow } from "../adapters/video/video-flow-handoff";
import { ingestInbox } from "../core/db/inbox-ingestor";
import { CatalogDb } from "../core/db/catalog-db";
import { parseImageDimensions } from "../core/db/asset-indexer";
import { parseCsvRows } from "../core/gates/learning-promoter";
import { TraceLogger } from "../core/engine/trace-logger";
import { makeTempTenantsCopy, mockModel, repoRoot } from "./helpers/test-utils";

const registryDir = path.join(repoRoot(), "registry");
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeMessage(toolCalls: ToolCall[]): AssistantMessage {
  return {
    role: "assistant",
    content: toolCalls,
    api: "faux",
    provider: "mock",
    model: "mock-model",
    usage: {
      input: 500,
      output: 200,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 700,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}

function streamOf(toolCalls: ToolCall[]) {
  const message = makeMessage(toolCalls);
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "done", reason: "toolUse", message });
  stream.end(message);
  return stream;
}

function extractLastUser(context: any): { text: string; images: number } {
  const users = context.messages.filter((m: any) => m.role === "user");
  const last = users[users.length - 1];
  if (!last) return { text: "", images: 0 };
  if (typeof last.content === "string") return { text: last.content, images: 0 };
  if (Array.isArray(last.content)) {
    return {
      text: last.content
        .filter((p: any) => p?.type === "text")
        .map((p: any) => p.text)
        .join("\n"),
      images: last.content.filter((p: any) => p?.type === "image").length,
    };
  }
  return { text: "", images: 0 };
}

describe("影音四步鏈 E2E 與 Flow 交付包", () => {
  it(
    "Gate V1（brief-auditor 無 write_draft）→ 核准 → Gate V2（VLM 真實 image 附件）→ 核准 → flow_package",
    async () => {
      const temp = makeTempTenantsCopy();
      cleanups.push(temp.cleanup);
      const campaignDir = path.join(
        temp.tenantsRoot,
        "demo-tenant",
        "campaigns",
        "nordic-roast",
        "camp-video",
      );
      fs.mkdirSync(path.join(campaignDir, "artifacts"), { recursive: true });
      fs.mkdirSync(path.join(campaignDir, "drafts"), { recursive: true });

      const captures: Array<{ kind: string; toolNames: string[]; images: number }> = [];
      const narrative = {
        storyboard_id: "sb_camp-video",
        report_path: "drafts/video_narrative.md",
        title: "北歐烘焙咖啡體驗盒 30 秒",
        target_duration_sec: 30,
        hook: "你的網站，AI 讀得懂嗎？",
        script_segments: [
          { id: "seg_1", timecode: "00:00-00:08", narration: "先看看這週的咖啡風味", subtitle: "這週喝什麼？", visual_cue: "手沖咖啡桌面" },
          { id: "seg_2", timecode: "00:08-00:30", narration: "每盒四款單品豆附風味卡與沖煮建議", subtitle: "附風味卡與沖煮建議", visual_cue: "咖啡豆與風味卡" },
        ],
        story_beats: [
          { beat_id: "beat_1", phase: "hook", emotion: "好奇", summary: "提出疑問" },
          { beat_id: "beat_2", phase: "solution", emotion: "安心", summary: "給出可驗證修法" },
        ],
      };
      const promptEnWithCommaQuoteNewline = 'A calm office desk, "AI report" on screen\nsoft morning light';
      const storyboard = {
        storyboard_id: "sb_camp-video",
        report_path: "drafts/video_storyboard.md",
        music_style: "calm minimal electronic, 90bpm",
        shots: [
          {
            shot_id: "shot_01",
            duration_sec: 12,
            shot_type: "medium",
            camera_movement: "slow push in",
            prompt_en: promptEnWithCommaQuoteNewline,
            prompt_zh: "冷靜辦公室桌面，螢幕顯示 AI 報告",
            transition: "cut",
            needs_end_keyframe: true,
            keyframe_prompt_start: "無任何文字，辦公室桌面，留白上方",
            keyframe_prompt_end: "結尾畫面，報告圖表，無任何文字",
            color_palette: ["#090a0e", "#52f0be"],
          },
          {
            shot_id: "shot_02",
            duration_sec: 18,
            shot_type: "wide",
            camera_movement: "static",
            prompt_en: "Website dashboard, clean, calm",
            prompt_zh: "網站儀表板，乾淨冷靜",
            transition: "fade",
            needs_end_keyframe: false,
            keyframe_prompt_start: "無任何文字，網站儀表板",
            color_palette: ["#101216", "#eec469"],
          },
        ],
      };

      const streamFn: StreamFn = (_model, context) => {
        const { text, images } = extractLastUser(context);
        const toolNames = (context.tools ?? []).map((tool: any) => tool.name);
        const hasWriteResult = context.messages.some(
          (message: any) => message.role === "toolResult" && message.toolName === "write_draft",
        );
        if (text.includes("[CHECKER_GATE] 階段：VIDEO_GATE_V1")) {
          captures.push({ kind: "v1-checker", toolNames, images });
          return streamOf([
            {
              type: "toolCall",
              id: "v1-review",
              name: "submit_contract",
              arguments: {
                verdict: "PASS",
                summary: "腳本與故事節拍一致，可進入 V1 人工作業關卡。",
                issues: [{ severity: "info", message: "節奏清楚。" }],
              },
            },
          ]);
        }
        if (text.includes("[CHECKER_GATE] 階段：VIDEO_GATE_V2")) {
          captures.push({ kind: "v2-checker", toolNames, images });
          return streamOf([
            {
              type: "toolCall",
              id: "v2-review",
              name: "submit_contract",
              arguments: {
                verdict: "PASS",
                summary: "分鏡與關鍵幀規格完整。",
                issues: [{ severity: "info", message: "鏡頭順序合理。" }],
              },
            },
          ]);
        }
        if (text.includes("[CHECKER_GATE] 階段：VIDEO_QA:")) {
          captures.push({ kind: "vlm-qa", toolNames, images });
          return streamOf([
            {
              type: "toolCall",
              id: `vlm-${captures.length}`,
              name: "submit_contract",
              arguments: {
                verdict: "PASS",
                score: 92,
                summary: "關鍵幀可用。",
                text_artifact_detected: false,
                contrast_ok: true,
                subject_occluded: false,
                vlm_tags: ["chinese_text_ok", "no_text"],
                issues: [],
              },
            },
          ]);
        }
        if (text.includes("[STAGE] VIDEO_GATE_V1")) {
          if (!hasWriteResult) {
            return streamOf([
              {
                type: "toolCall",
                id: "v1-draft",
                name: "write_draft",
                arguments: {
                  relative_path: "drafts/video_narrative.md",
                  content: "# Gate V1 Narrative\n\n腳本與故事節拍。",
                },
              },
            ]);
          }
          return streamOf([
            {
              type: "toolCall",
              id: "v1-submit",
              name: "submit_contract",
              arguments: narrative,
            },
          ]);
        }
        if (text.includes("[STAGE] VIDEO_GATE_V2")) {
          if (!hasWriteResult) {
            return streamOf([
              {
                type: "toolCall",
                id: "v2-draft",
                name: "write_draft",
                arguments: {
                  relative_path: "drafts/video_storyboard.md",
                  content: "# Gate V2 Storyboard\n\n逐鏡分鏡。",
                },
              },
            ]);
          }
          return streamOf([
            {
              type: "toolCall",
              id: "v2-submit",
              name: "submit_contract",
              arguments: storyboard,
            },
          ]);
        }
        throw new Error(`未預期 prompt：${text.slice(0, 200)}`);
      };

      const engine = new VideoPipelineEngine({
        tenantsRoot: temp.tenantsRoot,
        registryDir,
        model: mockModel(),
        streamFn,
        imageAdapter: new MockImageAdapter(),
        keyframeWidth: 270,
        keyframeHeight: 480,
      });

      let state = await engine.start({
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        campaignId: "camp-video",
        brief: "精品咖啡體驗盒",
      });
      expect(state.status).toBe("waiting_gate_v1");
      expect(fs.existsSync(path.join(campaignDir, "artifacts/video/video_narrative.json"))).toBe(true);
      const v1Checker = captures.find((c) => c.kind === "v1-checker");
      expect(v1Checker).toBeDefined();
      expect(v1Checker?.toolNames).not.toContain("write_draft");
      expect(v1Checker?.toolNames.sort()).toEqual(["read_input", "submit_contract"]);

      state = await engine.approveGate("demo-tenant", "nordic-roast", "camp-video", "v1");
      expect(state.status).toBe("v1_approved");
      state = await engine.resume("demo-tenant", "nordic-roast", "camp-video");
      expect(state.status).toBe("waiting_gate_v2");
      expect(state.keyframes).toHaveLength(3);
      const vlmCalls = captures.filter((c) => c.kind === "vlm-qa");
      expect(vlmCalls).toHaveLength(3);
      for (const call of vlmCalls) {
        expect(call.images).toBe(1);
        expect(call.toolNames).not.toContain("write_draft");
        expect(call.toolNames.sort()).toEqual(["read_input", "submit_contract"]);
      }
      for (const keyframe of state.keyframes) {
        const abs = path.join(campaignDir, keyframe.path);
        expect(fs.existsSync(abs)).toBe(true);
        const buf = fs.readFileSync(abs);
        expect([...buf.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
        expect(parseImageDimensions(buf)).toEqual({ width: 270, height: 480 });
      }

      state = await engine.approveGate("demo-tenant", "nordic-roast", "camp-video", "v2");
      expect(state.status).toBe("v2_approved");
      state = await engine.resume("demo-tenant", "nordic-roast", "camp-video");
      expect(state.status).toBe("packaged");
      expect(state.package_id).toBeTruthy();
      const packageDir = path.join(campaignDir, "flow_package", state.package_id!);
      expect(fs.existsSync(path.join(packageDir, "manifest.json"))).toBe(true);
      expect(fs.existsSync(path.join(packageDir, "README_FLOW_GUIDE.md"))).toBe(true);
      expect(fs.existsSync(path.join(packageDir, "storyboard_prompts.csv"))).toBe(true);
      for (const kf of state.keyframes) {
        expect(fs.existsSync(path.join(packageDir, "keyframes", `${kf.shot_id}_${kf.kind}.png`))).toBe(true);
      }
      const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, "manifest.json"), "utf8"));
      expect(manifest.expected_filename_prefix).toBe("camp-video__sb_camp-video__");
      expect(manifest.shots).toHaveLength(2);
      expect(manifest.keyframes).toHaveLength(3);
      const csvText = fs.readFileSync(path.join(packageDir, "storyboard_prompts.csv"), "utf8");
      expect(csvText).toContain('"A calm office desk, ""AI report"" on screen\nsoft morning light"');
      const parsedRows = parseCsvRows(csvText);
      const header = parsedRows[0]!;
      const promptIndex = header.indexOf("prompt_en");
      const shot1Row = parsedRows[1]!;
      expect(shot1Row[promptIndex]).toBe(promptEnWithCommaQuoteNewline);
      const readme = fs.readFileSync(path.join(packageDir, "README_FLOW_GUIDE.md"), "utf8");
      expect(readme).toContain("tenants/demo-tenant/assets/inbox/");
      expect(readme).toContain("calm minimal electronic, 90bpm");

      const trace = new TraceLogger(path.join(campaignDir, "trace.jsonl")).readAll();
      expect(trace.some((entry) => entry.role_id === "video-director")).toBe(true);
      expect(trace.some((entry) => entry.role_id === "reviewers/brief-auditor")).toBe(true);
      expect(trace.some((entry) => entry.role_id === "image-adapter")).toBe(true);
      expect(trace.some((entry) => entry.role_id === "reviewers/vlm-visual-qa")).toBe(true);
    },
    40000,
  );
});

describe("image-comfyui adapter（離線）", () => {
  it("/prompt → /history 輪詢 → /view 下載 PNG 並寫入 outputDir", async () => {
    const outDir = tempDir("comfy-test-");
    const png = generateMockPng(64, 48, ["#090a0e", "#52f0be"]);
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    let historyCalls = 0;
    const sleeps: number[] = [];
    const fetcher = async (url: string, init?: { method?: string; body?: string }) => {
      calls.push({ url, method: init?.method, body: init?.body });
      if (url.endsWith("/prompt")) {
        return { status: 200, json: async () => ({ prompt_id: "pid-123" }) };
      }
      if (url.includes("/history/pid-123")) {
        historyCalls += 1;
        if (historyCalls === 1) return { status: 200, json: async () => ({}) };
        return {
          status: 200,
          json: async () => ({
            "pid-123": {
              outputs: {
                "9": { images: [{ filename: "comfy_out.png", subfolder: "", type: "output" }] },
              },
            },
          }),
        };
      }
      if (url.includes("/view?")) {
        return {
          status: 200,
          arrayBuffer: async () => {
            const copy = new Uint8Array(png);
            return copy.buffer as ArrayBuffer;
          },
        };
      }
      return { status: 404 };
    };
    const adapter = new ComfyUiImageAdapter({
      baseUrl: "http://comfy.local:8188",
      fetcher,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      maxPolls: 5,
      pollIntervalMs: 10,
    });
    const result = await adapter.execute({
      prompt: "測試主視覺",
      width: 64,
      height: 48,
      outputDir: outDir,
      outputFileName: "comfy.png",
    });
    expect(result.adapter).toBe("image-comfyui");
    expect(result.mediaUnits).toBe(1);
    expect(historyCalls).toBe(2);
    expect(sleeps).toEqual([10]);
    expect(calls[0]?.url).toBe("http://comfy.local:8188/prompt");
    const body = JSON.parse(calls[0]?.body ?? "{}");
    expect(body.prompt["6"].inputs.text).toBe("測試主視覺");
    expect(body.prompt["5"].inputs.width).toBe(64);
    expect(body.prompt["5"].inputs.height).toBe(48);
    expect(calls[calls.length - 1]?.url).toContain("filename=comfy_out.png");
    const outFile = path.join(outDir, "comfy.png");
    expect(fs.existsSync(outFile)).toBe(true);
    expect(parseImageDimensions(fs.readFileSync(outFile))).toEqual({ width: 64, height: 48 });
  });
});

describe("mkt ingest：真實 ffmpeg/ffprobe 媒體回流與去重", () => {
  it(
    "以 ffmpeg 生成 1 秒 mp4 → ffprobe 解析 → flow_package 血緣 → approved 歸檔 → 重複 deduplicated",
    async () => {
      const temp = makeTempTenantsCopy();
      cleanups.push(temp.cleanup);
      const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
      const campaignDir = path.join(tenantDir, "campaigns", "nordic-roast", "camp-ingest");
      fs.mkdirSync(path.join(campaignDir, "artifacts"), { recursive: true });
      packageVideoFlow({
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        campaignId: "camp-ingest",
        campaignDir,
        narrative: { title: "ingest test" },
        storyboard: { storyboard_id: "story-01", music_style: "test", shots: [] },
        keyframes: [],
        packageId: "pkg_test",
      });
      const inboxDir = path.join(tenantDir, "assets", "inbox");
      fs.mkdirSync(inboxDir, { recursive: true });
      const videoName = "camp-ingest__story-01__v1.mp4";
      const videoPath = path.join(inboxDir, videoName);
      const ffmpegBin = fs.existsSync("/opt/homebrew/bin/ffmpeg")
        ? "/opt/homebrew/bin/ffmpeg"
        : "ffmpeg";
      execFileSync(ffmpegBin, [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x240:rate=30:duration=1",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-loglevel",
        "error",
        videoPath,
      ]);

      const first = await ingestInbox({
        tenantId: "demo-tenant",
        tenantsRoot: temp.tenantsRoot,
        registryDir,
      });
      expect(first.errors).toEqual([]);
      expect(first.processed_media).toHaveLength(1);
      const ingested = first.processed_media[0]!;
      expect(ingested.deduplicated).toBe(false);
      expect(ingested.brand_id).toBe("nordic-roast");
      expect(ingested.campaign_id).toBe("camp-ingest");
      expect(ingested.brief_id).toBe("story-01");
      expect(ingested.media_type).toBe("video/mp4");
      expect(ingested.width).toBe(320);
      expect(ingested.height).toBe(240);
      expect(ingested.duration_sec).toBeGreaterThan(0.5);
      expect(ingested.file_path).toMatch(/^assets\/approved\/nordic-roast\//);
      expect(fs.existsSync(path.join(tenantDir, ingested.file_path))).toBe(true);
      expect(fs.existsSync(path.join(inboxDir, "processed", videoName))).toBe(true);
      expect(fs.existsSync(videoPath)).toBe(false);

      const db = CatalogDb.open(tenantDir);
      try {
        const assets = db.queryAssets({ brandId: "nordic-roast", campaignId: "camp-ingest" });
        expect(assets).toHaveLength(1);
        const asset = assets[0]!;
        expect(asset.brief_id).toBe("story-01");
        expect(asset.aspect_ratio).toBe("4:3");
        expect(asset.lineage.flow_package_id).toBe("pkg_test");
        expect(asset.lineage.storyboard_id).toBe("story-01");
        expect(asset.lineage.expected_filename_prefix).toBe("camp-ingest__story-01__");
        expect(asset.lineage.needs_assignment).toBe(false);
      } finally {
        db.close();
      }

      const dupPath = path.join(inboxDir, "camp-ingest__story-01__v2.mp4");
      fs.copyFileSync(path.join(tenantDir, ingested.file_path), dupPath);
      const second = await ingestInbox({
        tenantId: "demo-tenant",
        tenantsRoot: temp.tenantsRoot,
        registryDir,
      });
      expect(second.errors).toEqual([]);
      expect(second.processed_media).toHaveLength(1);
      expect(second.processed_media[0]?.deduplicated).toBe(true);
      expect(second.processed_media[0]?.asset_id).toBe(ingested.asset_id);
      const db2 = CatalogDb.open(tenantDir);
      try {
        expect(db2.queryAssets({ campaignId: "camp-ingest" })).toHaveLength(1);
      } finally {
        db2.close();
      }
    },
    40000,
  );
});
