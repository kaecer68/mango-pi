import fs from "node:fs";
import path from "node:path";

export interface VideoKeyframeFile {
  shot_id: string;
  kind: "start" | "end";
  sourcePath: string;
}

export interface FlowPackageOptions {
  tenantId: string;
  brandId: string;
  campaignId: string;
  campaignDir: string;
  narrative: Record<string, any>;
  storyboard: Record<string, any>;
  keyframes: VideoKeyframeFile[];
  packageId?: string;
  createdAt?: string;
}

export interface FlowPackageResult {
  packageId: string;
  packageDir: string;
  manifestPath: string;
  readmePath: string;
  csvPath: string;
  keyframesDir: string;
  manifest: Record<string, unknown>;
}

export function escapeCsvField(value: unknown): string {
  const text = value === undefined || value === null ? "" : String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function buildCsv(rows: string[][]): string {
  return rows.map((row) => row.map(escapeCsvField).join(",")).join("\r\n") + "\r\n";
}

function safeSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned : "item";
}

export function packageVideoFlow(options: FlowPackageOptions): FlowPackageResult {
  const createdAt = options.createdAt ?? new Date().toISOString();
  const storyboardId = String(options.storyboard.storyboard_id ?? "storyboard");
  const packageId =
    options.packageId ??
    `pkg_${safeSegment(storyboardId)}_${createdAt.replace(/[:.]/g, "-")}`;
  const packageDir = path.join(options.campaignDir, "flow_package", packageId);
  const keyframesDir = path.join(packageDir, "keyframes");
  fs.mkdirSync(keyframesDir, { recursive: true });

  const shots: Array<Record<string, any>> = Array.isArray(options.storyboard.shots)
    ? options.storyboard.shots
    : [];
  const keyframes: Array<Record<string, unknown>> = [];
  for (const keyframe of options.keyframes) {
    if (!fs.existsSync(keyframe.sourcePath)) {
      throw new Error(`找不到關鍵幀檔案：${keyframe.sourcePath}`);
    }
    const fileName = `${safeSegment(keyframe.shot_id)}_${keyframe.kind}.png`;
    const dest = path.join(keyframesDir, fileName);
    fs.copyFileSync(keyframe.sourcePath, dest);
    keyframes.push({
      shot_id: keyframe.shot_id,
      kind: keyframe.kind,
      file: `keyframes/${fileName}`,
      sha256: null,
    });
  }

  const expectedFilenamePrefix = `${options.campaignId}__${storyboardId}__`;
  const manifest: Record<string, unknown> = {
    tenant_id: options.tenantId,
    brand_id: options.brandId,
    campaign_id: options.campaignId,
    storyboard_id: storyboardId,
    package_id: packageId,
    expected_filename_prefix: expectedFilenamePrefix,
    shots: shots.map((shot) => ({
      shot_id: shot.shot_id,
      duration_sec: shot.duration_sec,
      shot_type: shot.shot_type,
      camera_movement: shot.camera_movement,
      transition: shot.transition,
      needs_end_keyframe: Boolean(shot.needs_end_keyframe),
      prompt_en: shot.prompt_en,
      prompt_zh: shot.prompt_zh,
      keyframe_prompt_start: shot.keyframe_prompt_start,
      ...(shot.keyframe_prompt_end ? { keyframe_prompt_end: shot.keyframe_prompt_end } : {}),
    })),
    keyframes,
    music_style: options.storyboard.music_style ?? "",
    title: options.narrative.title ?? "",
    created_at: createdAt,
  };

  const manifestPath = path.join(packageDir, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  const csvHeader = [
    "shot_id",
    "duration_sec",
    "shot_type",
    "camera_movement",
    "transition",
    "prompt_en",
    "prompt_zh",
    "keyframe_prompt_start",
    "keyframe_prompt_end",
  ];
  const csvRows: string[][] = [csvHeader];
  for (const shot of shots) {
    csvRows.push([
      String(shot.shot_id ?? ""),
      String(shot.duration_sec ?? ""),
      String(shot.shot_type ?? ""),
      String(shot.camera_movement ?? ""),
      String(shot.transition ?? ""),
      String(shot.prompt_en ?? ""),
      String(shot.prompt_zh ?? ""),
      String(shot.keyframe_prompt_start ?? ""),
      String(shot.keyframe_prompt_end ?? ""),
    ]);
  }
  const csvPath = path.join(packageDir, "storyboard_prompts.csv");
  fs.writeFileSync(csvPath, buildCsv(csvRows), "utf8");

  const readmePath = path.join(packageDir, "README_FLOW_GUIDE.md");
  const readme = `# Flow 影音交付包操作指南 — ${options.campaignId}

**套件 ID：** ${packageId}
**故事板 ID：** ${storyboardId}
**配樂風格：** ${String(options.storyboard.music_style ?? "")}
**建議檔名前綴：** \`${expectedFilenamePrefix}<rest>\`

## 鏡頭順序與運鏡
${shots
  .map(
    (shot, index) =>
      `${index + 1}. \`${shot.shot_id}\` — ${shot.duration_sec}s｜${shot.shot_type}｜運鏡：${shot.camera_movement}｜轉場：${shot.transition}`,
  )
  .join("\n")}

## 關鍵幀
- 先使用 \`keyframes/<shot_id>_start.png\` 作為每個鏡頭的起始關鍵幀。
- 若 manifest 標記 \`needs_end_keyframe: true\`，一併使用 \`keyframes/<shot_id>_end.png\`。

## 匯出後回流流程
1. 在 Flow 完成生成並匯出影片（mp4）或關鍵幀 PNG。
2. 依前綴命名，例如 \`${expectedFilenamePrefix}v1.mp4\`。
3. 將檔案拖入 \`tenants/${options.tenantId}/assets/inbox/\`。
4. 執行 \`mkt ingest --tenant ${options.tenantId}\` 讓系統自動比對 flow_package 血緣、ffprobe 解析與入庫。
`;
  fs.writeFileSync(readmePath, readme, "utf8");

  return {
    packageId,
    packageDir,
    manifestPath,
    readmePath,
    csvPath,
    keyframesDir,
    manifest,
  };
}
