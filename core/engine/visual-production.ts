import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { Model } from "@mariozechner/pi-ai";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { CatalogDb } from "../db/catalog-db";
import { CatalogDb as CatalogDbClass } from "../db/catalog-db";
import { SandboxFs } from "../runtime/sandbox-fs";
import { composeSkills } from "../runtime/skill-composer";
import { sanitizeErrorMessage } from "../runtime/error-sanitize";
import type { RoleExecutionEvent } from "../runtime/agent-factory";
import {
  computeCheckpointHash,
  getCompletedItemCheckpoint,
  recordItemCheckpoint,
} from "../runtime/durable-checkpoint";
import type { PricingTable, CircuitBreakerConfig } from "../runtime/circuit-breaker";
import {
  HeadlessBotModelError,
  headlessTraceCostFields,
  headlessTraceFields,
  headlessUsageFields,
  type HeadlessResolvedRoleModel,
} from "../runtime/bot-headless";
import { runCheckerGate } from "../gates/checker-gate";
import { loadRoleOverlay, loadRoleProfile, loadSchemaFile } from "./shared";
import { TraceLogger } from "./trace-logger";
import { MockImageAdapter } from "../../adapters/image/image-mock";
import type { RenderAdapter, RenderRequest, RenderResult } from "../../adapters/base";
import {
  PlaywrightLayoutRenderer,
  type LayoutBriefItem,
  type LayoutRenderer,
  type LayoutRenderResult,
} from "../../adapters/layout/layout-playwright";

export interface VisualQaContract {
  verdict: "PASS" | "REVISE" | "FAIL";
  score: number;
  summary: string;
  text_artifact_detected: boolean;
  contrast_ok: boolean;
  subject_occluded: boolean;
  vlm_tags: string[];
  issues: Array<{
    severity: "info" | "warn" | "blocker";
    location?: string;
    message: string;
    suggestion?: string;
  }>;
}

export interface VisualProductionOptions {
  tenantId: string;
  brandId: string;
  campaignId: string;
  campaignDir: string;
  tenantDir?: string;
  positioning?: Record<string, unknown>;
  brief: Record<string, unknown>;
  designTokens?: Record<string, unknown>;
  imageAdapter?: RenderAdapter;
  layoutRenderer?: LayoutRenderer;
  model: Model<any>;
  /** Phase 2B（flag on）：reviewers/vlm-visual-qa 的 ResolvedBotModel(review)；未提供時沿用 model（虛擬 executor legacy）。 */
  vlmRoleModel?: HeadlessResolvedRoleModel;
  /** Phase 2B（flag on）：與 model resolver 使用同一份 effective VLM context（overlay/skills 已 compose）。 */
  vlmContext?: {
    roleOverlay: string;
    skillMethodology: string;
    skillHashes: Record<string, string>;
  };
  streamFn?: StreamFn;
  pricing?: PricingTable;
  breakerConfig?: CircuitBreakerConfig;
  brandNonNegotiables: string;
  registryDir: string;
  homeSkillsDir?: string;
  db?: CatalogDb | null;
  recordToCatalog?: boolean;
  onEvent?: (ev: RoleExecutionEvent) => void;
  abortSignal?: AbortSignal;
  enableCheckpoints?: boolean;
  forceRegenerate?: boolean;
  skipVlm?: boolean;
  vlmMode?: "blocking" | "warn_only";
  singleItemResilience?: boolean;
}

export interface ProductionManifestItem {
  brief_id: string;
  asset_type: string;
  master_id?: string;
  item_id?: string;
  derived_from_master_id?: string;
  source_item_id?: string;
  initial_strategy: string;
  final_strategy: string;
  generator_adapter: string;
  background_path?: string;
  panel_paths?: string[];
  is_mock_placeholder?: boolean;
  final_path: string;
  width: number;
  height: number;
  aspect_ratio: string;
  fallback_triggered: boolean;
  fallback_reason?: string;
  vlm_verdict: string;
  vlm_tags: string[];
  vlm_summary?: string;
  vlm_score?: number;
  vlm_issues?: VisualQaContract["issues"];
  vlm_flags?: {
    text_artifact_detected: boolean;
    contrast_ok: boolean;
    subject_occluded: boolean;
  };
  attempts: number;
  media_units: number;
  estimated_usd: number;
}

export interface ProductionManifest {
  campaign_id: string;
  generated_at: string;
  items: ProductionManifestItem[];
  [key: string]: unknown;
}

function sha256Buffer(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function toPosixRelative(baseDir: string, target: string): string {
  return path.relative(baseDir, target).split(path.sep).join("/");
}

function safeId(value: unknown): string {
  const raw = typeof value === "string" ? value : "brief";
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned : "brief";
}

const PROMPT_TRIGGER_RE =
  /[2２]\s*[×xX]\s*[2２]|四格漫畫|四格|多格|九宮格|圖組|敘事圖組|敘事圖|連環畫|條漫|漫畫|分鏡|格線|框線|對話氣泡|氣泡|字幕|看板|大字|大標|主標題|副標題|標題|文案|字句|標語|口號|文字|字元|字母|漢字|海報/g;

const DIRECTIVE_HINT_RE = /Playwright|疊字|AI\s*生成|禁止\s*AI|字級|同句/i;
const QUOTED_SPAN_RE =
  /(?:(?:大字|大標|主標題|副標題|標題|字幕|字句|文案|標語|口號|slogan)\s*)?[「『“"][^」』”"]*[」』”"]的?/gi;
const ARROW_SEPARATOR_RE = /\s*(?:→|➜|➡|⇒|->|=>)\s*/;

function stripTextRenderDirectives(value: string): string {
  let out = value.replace(/[（(][^（）()]*[）)]/g, (match) =>
    DIRECTIVE_HINT_RE.test(match) ? "" : match,
  );
  if (DIRECTIVE_HINT_RE.test(out)) {
    out = out
      .split(/[；;。]/)
      .map((chunk) => chunk.trim())
      .filter((chunk) => chunk.length > 0 && !DIRECTIVE_HINT_RE.test(chunk))
      .join("；");
  }
  return out;
}

function tidyPromptFragment(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .replace(/\s*([，。；、：:])\s*/g, "$1")
    .replace(/^[，,。；;、：:]+/, "")
    .replace(/^為主體[，,；;。]?/, "")
    .replace(/[（(]\s*[）)]/g, "")
    .replace(/([，,；;、]){2,}/g, "$1")
    .replace(/[，,；;、]+(?=。)/g, "")
    .replace(/[；;、]+$/, "")
    .trim();
}

function sanitizePromptFragment(value: unknown): string {
  const out = String(value ?? "")
    .replace(QUOTED_SPAN_RE, "")
    .replace(PROMPT_TRIGGER_RE, "");
  return tidyPromptFragment(stripTextRenderDirectives(out));
}

function pickSingleScene(value: unknown, index: number): string {
  const cleaned = sanitizePromptFragment(value);
  if (!ARROW_SEPARATOR_RE.test(cleaned)) return cleaned;
  const parts = cleaned
    .split(ARROW_SEPARATOR_RE)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length <= 1) return cleaned;
  return parts[Math.min(Math.max(index, 0), parts.length - 1)] ?? "";
}

function sanitizeSubjectAnchor(value: unknown): string {
  const cleaned = sanitizePromptFragment(value);
  if (!ARROW_SEPARATOR_RE.test(cleaned)) return cleaned;
  const head = cleaned.split(ARROW_SEPARATOR_RE)[0]?.trim() ?? "";
  return head.match(/^([^：:]{1,30})[：:]/)?.[1]?.trim() ?? "";
}

export function resolveImagePrompt(
  briefItem: Record<string, any>,
  mode: "direct" | "hybrid_bg" | "ai_native",
): string {
  const concept = briefItem.visual_concept ?? {};
  const subject = sanitizeSubjectAnchor(concept.subject) || "品牌主視覺";
  const mood = sanitizePromptFragment(concept.mood) || "專業、冷靜";
  const palette = Array.isArray(concept.color_palette) ? concept.color_palette.join(", ") : "";
  const baseParts = [`主體：${subject}`, `氛圍：${mood}`];
  if (palette) baseParts.push(`色票：${palette}`);
  if (mode === "hybrid_bg" || mode === "direct") {
    return `單一完整視覺畫面，${baseParts.join("；")}。構圖純淨，主體清楚，四周保留乾淨留白安全區；柔和自然光影、乾淨背景、高品質攝影質感。全幅僅有純視覺攝影畫面，背景純淨素雅，無任何雜訊與額外裝飾。`;
  }
  const overlay = briefItem.typography_overlay ?? {};
  return `完整主視覺構圖，${baseParts.join("；")}。主標題：「${String(overlay.headline ?? concept.subject ?? "品牌主視覺")}」，副標題：「${String(overlay.subheadline ?? "")}」。構圖純淨，主體清楚，四周保留乾淨留白安全區；柔和自然光影、乾淨背景、高品質攝影質感。`;
}

export function resolveComicPanelPrompt(
  briefItem: Record<string, any>,
  panel: Record<string, any>,
  index: number,
): string {
  const concept = briefItem.visual_concept ?? {};
  const subject = sanitizeSubjectAnchor(concept.subject) || "品牌視覺主角";
  const mood = sanitizePromptFragment(concept.mood) || "溫暖、真實、克制";
  const palette = Array.isArray(concept.color_palette) ? concept.color_palette.join(", ") : "";
  const scene = pickSingleScene(panel.scene_visual, index) || `第 ${index + 1} 個情境畫面`;
  return `單一完整插畫畫面，全幅無邊框純視覺敘事，乾淨單一獨立場景。統一畫風與主角一致性錨點：主體：${subject}；氛圍：${mood}${palette ? `；色票：${palette}` : ""}。單一情境：${scene}。構圖：人物與關鍵主體置於畫面中央，四周保留乾淨留白；柔和自然光影、乾淨背景、細膩插畫質感。全幅僅呈現這一個獨立場景，表面素淨無多餘標記。`;
}

interface VisualProductionRuntime {
  db: CatalogDb | null;
  sandbox: SandboxFs;
  trace: TraceLogger;
  imageAdapter: RenderAdapter;
  layoutRenderer: LayoutRenderer;
  campaignDir: string;
  outputDir: string;
  ollama?: never;
  totalMediaUnits: number;
  totalCostUsd: number;
  vlmRoleOverlay: string;
  vlmSkillMethodology: string;
  vlmSkillHashes: Record<string, string>;
  vlmSchema: Record<string, unknown>;
}

const FATAL_VLM_ERROR_RE =
  /\b(401|402|403|404)\b|incorrect api key|more credits|no longer available|unauthorized|forbidden/i;

function throwIfAborted(options: VisualProductionOptions): void {
  if (options.abortSignal?.aborted) {
    throw new Error("視覺生產已中止");
  }
}

function emitToolStart(
  options: VisualProductionOptions,
  roleId: string,
  toolName: string,
  toolSummary: string,
): void {
  options.onEvent?.({ type: "tool_start", roleId, toolName, toolSummary });
}

function emitToolEnd(
  options: VisualProductionOptions,
  roleId: string,
  toolName: string,
  toolOk: boolean,
  toolSummary: string,
): void {
  options.onEvent?.({ type: "tool_end", roleId, toolName, toolOk, toolSummary });
}

function formatFatalVlmErrorMessage(detail: string): string {
  const statusMatch = detail.match(/\b(401|402|403|404)\b/);
  const status = statusMatch?.[1];
  if (status === "401" || status === "403") {
    return sanitizeErrorMessage(
      `VLM 視覺品檢失敗：金鑰無效或已過期（HTTP ${status}），請前往「Setup → 模型與供應商」更新金鑰並按「測試連線」後重試`,
    );
  }
  if (status === "402") {
    return sanitizeErrorMessage(
      "VLM 視覺品檢失敗：額度不足或請求超限（HTTP 402），請前往「Setup → 模型與供應商」檢查供應商額度後重試",
    );
  }
  if (status === "404") {
    return sanitizeErrorMessage(
      "VLM 視覺品檢失敗：找不到可用模型（HTTP 404），請前往「Setup → 模型與供應商」確認模型設定後重試",
    );
  }
  return sanitizeErrorMessage(
    `VLM 視覺品檢失敗：${detail}。請前往「Setup → 模型與供應商」按「測試連線」確認設定後重試`,
  );
}

function skippedVlmQa(): VisualQaContract {
  return {
    verdict: "PASS",
    score: 100,
    summary: "已依目前 Pi 底座設定跳過 VLM 視覺品檢。",
    text_artifact_detected: false,
    contrast_ok: true,
    subject_occluded: false,
    vlm_tags: ["skipped_by_harness"],
    issues: [],
  };
}

async function runVlmQaMaybe(
  runtime: VisualProductionRuntime,
  options: VisualProductionOptions,
  briefItem: Record<string, any>,
  briefId: string,
  imagePath: string,
  label: string,
): Promise<{ qa: VisualQaContract; relativePath: string }> {
  if (options.skipVlm === true) {
    return {
      qa: skippedVlmQa(),
      relativePath: toPosixRelative(options.campaignDir, imagePath),
    };
  }
  return runVlmQa(runtime, options, briefItem, briefId, imagePath, label);
}

async function runVlmQa(
  runtime: VisualProductionRuntime,
  options: VisualProductionOptions,
  briefItem: Record<string, any>,
  briefId: string,
  imagePath: string,
  label: string,
): Promise<{ qa: VisualQaContract; relativePath: string }> {
  const buffer = fs.readFileSync(imagePath);
  const dataBase64 = buffer.toString("base64");
  const relativePath = toPosixRelative(options.campaignDir, imagePath);
  const imageHash = sha256Buffer(buffer);
  const vlmBreakerConfig = {
    maxTurns: Math.min(options.breakerConfig?.maxTurns ?? 4, 4),
    maxTokens: Math.min(options.breakerConfig?.maxTokens ?? 40000, 40000),
    maxCostUsd: Math.min(options.breakerConfig?.maxCostUsd ?? 0.15, 0.15),
  };
  const vlmRole = options.vlmRoleModel;
  const vlmModel = vlmRole?.model ?? options.model;
  const vlmLabel = vlmRole?.label ?? `${vlmModel.provider}/${vlmModel.id}`;

  const attemptOnce = async (attemptNo: number) => {
    throwIfAborted(options);
    const summary = `${briefId} · ${label}`;
    emitToolStart(options, "reviewers/vlm-visual-qa", "vlm_qa", summary);
    let checkerResult: Awaited<ReturnType<typeof runCheckerGate>>;
    try {
      checkerResult = await runCheckerGate({
        sandbox: runtime.sandbox,
        roleId: "reviewers/vlm-visual-qa",
        stageId: `VISUAL_QA:${briefId}:${label}`,
        roleOverlay: runtime.vlmRoleOverlay,
        skillMethodology: runtime.vlmSkillMethodology,
        brandNonNegotiables: options.brandNonNegotiables,
        model: vlmModel,
        ...(vlmRole ? { thinkingLevel: vlmRole.thinking } : {}),
        schema: runtime.vlmSchema,
        schemaName: "visual_qa_verdict.schema.json",
        upstreamContracts: { art_brief_item: briefItem },
        currentContract: { brief_id: briefId, image_path: relativePath },
        drafts: [],
        gate1aSummary: "視覺品檢：以下為實際渲染圖片附件。",
        attachments: [{ mimeType: "image/png", dataBase64 }],
        streamFn: options.streamFn,
        pricing: options.pricing,
        breakerConfig: vlmBreakerConfig,
      });
    } catch (error) {
      emitToolEnd(
        options,
        "reviewers/vlm-visual-qa",
        "vlm_qa",
        false,
        `${summary} · ${sanitizeErrorMessage(error instanceof Error ? error.message : String(error))}`,
      );
      throw error;
    }
    emitToolEnd(
      options,
      "reviewers/vlm-visual-qa",
      "vlm_qa",
      checkerResult.status === "completed",
      `${summary} · ${checkerResult.status}`,
    );
    runtime.trace.log({
      run_id: `${options.campaignId}:visual-qa:${briefId}:${label}:${Date.now()}:a${attemptNo}`,
      role_id: "reviewers/vlm-visual-qa",
      model: vlmLabel,
      ...headlessTraceFields(vlmRole),
      skill_hashes: runtime.vlmSkillHashes,
      input_hashes: { [relativePath]: imageHash },
      turns: checkerResult.run.turns,
      input_tokens: checkerResult.run.circuit.inputTokens,
      output_tokens: checkerResult.run.circuit.outputTokens,
      estimated_usd: checkerResult.run.circuit.estimatedUsd,
      ...headlessTraceCostFields(vlmRole, checkerResult.run, options.pricing),
      status:
        checkerResult.status === "completed"
          ? `checker_${checkerResult.verdict ?? "UNKNOWN"}`
          : checkerResult.status,
      output_hashes: {},
      warnings: [],
      brief_id: briefId,
      view: label,
      attachments: 1,
    });
    runtime.db?.recordUsage({
      campaign_id: options.campaignId,
      role_id: "reviewers/vlm-visual-qa",
      provider: vlmModel.provider,
      model: vlmModel.id,
      input_tokens: checkerResult.run.circuit.inputTokens,
      cached_tokens: checkerResult.run.circuit.cachedTokens,
      output_tokens: checkerResult.run.circuit.outputTokens,
      media_units: 0,
      estimated_usd: checkerResult.run.circuit.estimatedUsd,
      ...(vlmRole ? headlessUsageFields(vlmRole, checkerResult.run, options.pricing) : {}),
    });
    return checkerResult;
  };

  const makeFallbackQa = (message: string): VisualQaContract => ({
    verdict: "FAIL",
    score: 0,
    summary: `VLM 品檢異常（已保留渲染成品供人工檢視或單張重試）：${message}`,
    text_artifact_detected: false,
    contrast_ok: true,
    subject_occluded: false,
    vlm_tags: ["vlm_runtime_error"],
    issues: [
      {
        location: "vlm_runtime",
        severity: "warn",
        message: `VLM 品檢重試後仍失敗：${message}`,
        suggestion: "可於 S5 先檢視成品圖，或單張退回 S4／重試品檢。",
      },
    ],
  });

  let lastMessage = "";
  for (let attemptNo = 1; attemptNo <= 2; attemptNo += 1) {
    const checkerResult = await attemptOnce(attemptNo);
    if (checkerResult.status === "completed" && checkerResult.contract) {
      return { qa: checkerResult.contract as unknown as VisualQaContract, relativePath };
    }
    const rawDetail = `${checkerResult.status}${checkerResult.run.error ? `（${checkerResult.run.error}）` : ""}`;
    lastMessage = sanitizeErrorMessage(rawDetail);
    if (
      checkerResult.status === "halted_tokens" ||
      checkerResult.status === "halted_budget"
    ) {
      return { qa: makeFallbackQa(lastMessage), relativePath };
    }
    if (FATAL_VLM_ERROR_RE.test(lastMessage)) {
      const message = formatFatalVlmErrorMessage(lastMessage);
      if (options.vlmMode === "warn_only") {
        return { qa: makeFallbackQa(message), relativePath };
      }
      throw new Error(message);
    }
    if (attemptNo < 2) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  return { qa: makeFallbackQa(lastMessage), relativePath };
}

async function runImageAdapter(
  runtime: VisualProductionRuntime,
  options: VisualProductionOptions,
  briefItem: Record<string, any>,
  briefId: string,
  mode: "direct" | "hybrid_bg" | "ai_native",
  viewLabel: string,
  width: number,
  height: number,
  outputFileName: string,
  promptOverride?: string,
): Promise<{ render: RenderResult; absPath: string; relativePath: string }> {
  const req: RenderRequest = {
    prompt: promptOverride ?? resolveImagePrompt(briefItem, mode),
    width,
    height,
    aspectRatio: String(briefItem.aspect_ratio ?? ""),
    outputDir: runtime.outputDir,
    outputFileName,
    assetType: String(briefItem.asset_type ?? ""),
    renderStrategy: String(briefItem.render_strategy ?? ""),
    colorPalette: Array.isArray(briefItem.visual_concept?.color_palette)
      ? briefItem.visual_concept.color_palette.map(String)
      : undefined,
    metadata: { brief_id: briefId, mode, view: viewLabel },
  };
  throwIfAborted(options);
  const summary = `${briefId} · ${mode} · ${viewLabel}`;
  emitToolStart(options, "image-adapter", "image_generate", summary);
  let render: RenderResult;
  try {
    render = await runtime.imageAdapter.execute(req);
  } catch (error) {
    emitToolEnd(
      options,
      "image-adapter",
      "image_generate",
      false,
      `${summary} · ${sanitizeErrorMessage(error instanceof Error ? error.message : String(error))}`,
    );
    throw error;
  }
  const firstFile = render.outputFiles[0];
  const absPath = firstFile?.path ?? path.join(runtime.outputDir, outputFileName);
  if (!fs.existsSync(absPath)) {
    const message = `Image adapter 未產生輸出檔：${absPath}`;
    emitToolEnd(options, "image-adapter", "image_generate", false, `${summary} · ${message}`);
    throw new Error(message);
  }
  const relativePath = toPosixRelative(options.campaignDir, absPath);
  const hash = sha256Buffer(fs.readFileSync(absPath));
  runtime.trace.log({
    run_id: `${options.campaignId}:image:${briefId}:${viewLabel}:${Date.now()}`,
    role_id: "image-adapter",
    model: runtime.imageAdapter.name,
    skill_hashes: {},
    input_hashes: { brief_id: briefId, mode },
    turns: 0,
    input_tokens: 0,
    output_tokens: 0,
    estimated_usd: render.estimatedCostUsd,
    status: "completed",
    output_hashes: { [relativePath]: hash },
    warnings: [],
    brief_id: briefId,
    media_units: render.mediaUnits,
    prompt: req.prompt,
  });
  runtime.db?.recordUsage({
    campaign_id: options.campaignId,
    role_id: "image-adapter",
    provider: "adapter",
    model: runtime.imageAdapter.name,
    input_tokens: 0,
    cached_tokens: 0,
    output_tokens: 0,
    media_units: render.mediaUnits,
    estimated_usd: render.estimatedCostUsd,
  });
  runtime.totalMediaUnits += render.mediaUnits;
  runtime.totalCostUsd += render.estimatedCostUsd;
  emitToolEnd(options, "image-adapter", "image_generate", true, summary);
  return { render, absPath, relativePath };
}

async function runLayout(
  runtime: VisualProductionRuntime,
  options: VisualProductionOptions,
  briefItem: Record<string, any>,
  briefId: string,
  backgroundAbsPath: string | undefined,
  width: number,
  height: number,
  outputFileName: string,
  panelImagePaths?: string[],
): Promise<{ result: LayoutRenderResult; absPath: string; relativePath: string }> {
  const outputPath = path.join(runtime.outputDir, outputFileName);
  const layoutInput = {
    item: briefItem as LayoutBriefItem,
    designTokens: options.designTokens ?? {},
    ...(backgroundAbsPath ? { backgroundPath: backgroundAbsPath } : {}),
    ...(panelImagePaths && panelImagePaths.length > 0 ? { panelImagePaths } : {}),
    outputPath,
    width,
    height,
    aspectRatio: String(briefItem.aspect_ratio ?? ""),
  };
  throwIfAborted(options);
  const summary = `${briefId} · ${String(briefItem.layout_grammar?.family ?? "layout")}`;
  emitToolStart(options, "layout-playwright", "layout_render", summary);
  let result: LayoutRenderResult;
  try {
    result = await runtime.layoutRenderer.render(layoutInput);
  } catch (error) {
    emitToolEnd(
      options,
      "layout-playwright",
      "layout_render",
      false,
      `${summary} · ${sanitizeErrorMessage(error instanceof Error ? error.message : String(error))}`,
    );
    throw error;
  }
  const absPath = result.outputPath ?? outputPath;
  if (!fs.existsSync(absPath)) {
    const message = `Layout renderer 未產生輸出檔：${absPath}`;
    emitToolEnd(options, "layout-playwright", "layout_render", false, `${summary} · ${message}`);
    throw new Error(message);
  }
  const relativePath = toPosixRelative(options.campaignDir, absPath);
  const outputHash = sha256Buffer(fs.readFileSync(absPath));
  const inputHashes: Record<string, string> = {};
  if (backgroundAbsPath) {
    inputHashes[toPosixRelative(options.campaignDir, backgroundAbsPath)] = sha256Buffer(
      fs.readFileSync(backgroundAbsPath),
    );
  }
  for (const panelPath of panelImagePaths ?? []) {
    if (fs.existsSync(panelPath)) {
      inputHashes[toPosixRelative(options.campaignDir, panelPath)] = sha256Buffer(
        fs.readFileSync(panelPath),
      );
    }
  }
  runtime.trace.log({
    run_id: `${options.campaignId}:layout:${briefId}:${Date.now()}`,
    role_id: "layout-playwright",
    model: "layout-playwright",
    skill_hashes: {},
    input_hashes: inputHashes,
    turns: 0,
    input_tokens: 0,
    output_tokens: 0,
    estimated_usd: 0,
    status: "completed",
    output_hashes: { [relativePath]: outputHash },
    warnings: [],
    brief_id: briefId,
    family: result.family,
  });
  runtime.db?.recordUsage({
    campaign_id: options.campaignId,
    role_id: "layout-playwright",
    provider: "adapter",
    model: "layout-playwright",
    input_tokens: 0,
    cached_tokens: 0,
    output_tokens: 0,
    media_units: 0,
    estimated_usd: 0,
  });
  emitToolEnd(options, "layout-playwright", "layout_render", true, summary);
  return { result, absPath, relativePath };
}

function buildItemManifest(params: {
  briefItem: Record<string, any>;
  briefId: string;
  initialStrategy: string;
  finalStrategy: string;
  generatorAdapter: string;
  backgroundPath?: string;
  panelPaths?: string[];
  finalPath: string;
  width: number;
  height: number;
  aspectRatio: string;
  fallbackTriggered: boolean;
  fallbackReason?: string;
  qa: VisualQaContract;
  attempts: number;
  mediaUnits: number;
  estimatedUsd: number;
}): ProductionManifestItem {
  const derivedFromMasterId =
    typeof params.briefItem.derived_from_master_id === "string" && params.briefItem.derived_from_master_id.trim()
      ? params.briefItem.derived_from_master_id.trim()
      : undefined;
  const sourceItemId =
    typeof params.briefItem.source_item_id === "string" && params.briefItem.source_item_id.trim()
      ? params.briefItem.source_item_id.trim()
      : undefined;
  return {
    brief_id: params.briefId,
    asset_type: String(params.briefItem.asset_type ?? ""),
    ...(derivedFromMasterId
      ? { master_id: derivedFromMasterId, derived_from_master_id: derivedFromMasterId }
      : {}),
    ...(sourceItemId ? { item_id: sourceItemId, source_item_id: sourceItemId } : {}),
    initial_strategy: params.initialStrategy,
    final_strategy: params.finalStrategy,
    generator_adapter: params.generatorAdapter,
    is_mock_placeholder: params.generatorAdapter.includes("image-mock"),
    ...(params.backgroundPath ? { background_path: params.backgroundPath } : {}),
    ...(params.panelPaths && params.panelPaths.length > 0 ? { panel_paths: params.panelPaths } : {}),
    final_path: params.finalPath,
    width: params.width,
    height: params.height,
    aspect_ratio: params.aspectRatio,
    fallback_triggered: params.fallbackTriggered,
    ...(params.fallbackReason ? { fallback_reason: params.fallbackReason } : {}),
    vlm_verdict: params.qa.verdict,
    vlm_tags: params.qa.vlm_tags,
    vlm_summary: params.qa.summary,
    vlm_score: params.qa.score,
    vlm_issues: params.qa.issues,
    vlm_flags: {
      text_artifact_detected: params.qa.text_artifact_detected,
      contrast_ok: params.qa.contrast_ok,
      subject_occluded: params.qa.subject_occluded,
    },
    attempts: params.attempts,
    media_units: params.mediaUnits,
    estimated_usd: params.estimatedUsd,
  };
}

export async function runVisualProduction(
  options: VisualProductionOptions,
): Promise<{ manifest: ProductionManifest; tracePath: string }> {
  if (
    options.vlmRoleModel &&
    !options.vlmRoleModel.resolved.capabilities.includes("vision")
  ) {
    throw new HeadlessBotModelError({
      code: "MODEL_CAPABILITY_MISSING",
      detailCode: "missing:vision",
      purpose: "review",
      sourceRef: options.vlmRoleModel.resolved.source_ref,
      message: `VLM QA 模型 ${options.vlmRoleModel.resolved.provider}/${options.vlmRoleModel.resolved.model} 缺少必要能力 vision（fail closed，未呼叫模型）。`,
    });
  }
  const campaignDir = path.resolve(options.campaignDir);
  const outputDir = path.join(campaignDir, "artifacts", "visual");
  fs.mkdirSync(outputDir, { recursive: true });
  const tenantDir = options.tenantDir ?? path.resolve(campaignDir, "..", "..", "..");
  let ownedDb: CatalogDb | null = null;
  let db: CatalogDb | null = options.db ?? null;
  if (!db && options.recordToCatalog !== false) {
    ownedDb = CatalogDbClass.open(tenantDir);
    db = ownedDb;
  }
  const tracePath = path.join(campaignDir, "trace.jsonl");
  try {
    let vlmRoleOverlay: string;
    let vlmSkillMethodology: string;
    let vlmSkillHashes: Record<string, string>;
    if (options.vlmContext) {
      // flag on：state-machine 已用同一份 effective context 做 digest 與 prompt，不在此重猜。
      vlmRoleOverlay = options.vlmContext.roleOverlay;
      vlmSkillMethodology = options.vlmContext.skillMethodology;
      vlmSkillHashes = options.vlmContext.skillHashes;
    } else {
      const roleProfile = loadRoleProfile(options.registryDir, "reviewers/vlm-visual-qa");
      const skills = roleProfile.skills?.length ? roleProfile.skills : ["image"];
      const composed = composeSkills({
        tenantDir,
        registryDir: options.registryDir,
        homeSkillsDir: options.homeSkillsDir,
        names: skills,
      });
      vlmRoleOverlay = loadRoleOverlay(options.registryDir, "reviewers/vlm-visual-qa");
      vlmSkillMethodology = composed.combinedContent;
      vlmSkillHashes = composed.hashes;
    }
    const runtime: VisualProductionRuntime = {
      db,
      sandbox: new SandboxFs(campaignDir),
      trace: new TraceLogger(tracePath),
      imageAdapter: options.imageAdapter ?? new MockImageAdapter({ unitCostUsd: 0 }),
      layoutRenderer: options.layoutRenderer ?? new PlaywrightLayoutRenderer(),
      campaignDir,
      outputDir,
      totalMediaUnits: 0,
      totalCostUsd: 0,
      vlmRoleOverlay,
      vlmSkillMethodology,
      vlmSkillHashes,
      vlmSchema: loadSchemaFile(options.registryDir, "visual_qa_verdict.schema.json"),
    };

    const briefItems = Array.isArray(options.brief.brief_items)
      ? (options.brief.brief_items as Array<Record<string, any>>)
      : [];
    if (briefItems.length === 0) throw new Error("art_brief 沒有 brief_items");
    const manifestItems: ProductionManifestItem[] = [];

    for (const briefItem of briefItems) {
      const briefId = String(briefItem.brief_id ?? `brief_${manifestItems.length + 1}`);
      const safe = safeId(briefId);
      const width = Number(briefItem.dimensions?.width ?? 0);
      const height = Number(briefItem.dimensions?.height ?? 0);
      if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        throw new Error(`brief ${briefId} 的 dimensions 不合法`);
      }
      const aspectRatio = String(briefItem.aspect_ratio ?? `${width}:${height}`);
      const isComic =
        briefItem.asset_type === "comic_4panel" ||
        briefItem.layout_grammar?.family === "comic_4panel_grid";
      const comicPanels =
        isComic && Array.isArray(briefItem.comic_panels)
          ? (briefItem.comic_panels as Array<Record<string, any>>)
          : [];
      const initialStrategy = isComic
        ? "hybrid_bg_plus_layout"
        : String(briefItem.render_strategy ?? "direct_image");
      const attemptsBefore = runtime.trace.readAll().length; // 不直接用於計算，保留除錯

      let itemMediaUnits = 0;
      let itemCostUsd = 0;
      const briefHash = computeCheckpointHash({
        briefItem,
        designTokens: options.designTokens ?? {},
        generator: runtime.imageAdapter.name,
        skipVlm: options.skipVlm === true,
        vlmMode: options.vlmMode ?? "blocking",
      });
      const checkpointEnabled = options.enableCheckpoints !== false;
      const recordCheckpoint = (
        item: ProductionManifestItem,
        status: "completed" | "failed",
        artifactPaths: string[],
      ): void => {
        if (!checkpointEnabled) return;
        recordItemCheckpoint(options.campaignDir, "S5_PRODUCTION", {
          item_id: briefId,
          input_hash: briefHash,
          status,
          artifact_paths: artifactPaths,
          manifest_item: item as unknown as Record<string, unknown>,
          updated_at: new Date().toISOString(),
        });
      };
      const recordCompleted = (item: ProductionManifestItem): void => {
        const paths = [
          item.final_path,
          item.background_path,
          ...(item.panel_paths ?? []),
        ].filter((value): value is string => typeof value === "string" && value.length > 0);
        recordCheckpoint(item, "completed", paths);
      };
      if (checkpointEnabled && !options.forceRegenerate) {
        const hit = getCompletedItemCheckpoint(
          options.campaignDir,
          "S5_PRODUCTION",
          briefId,
          briefHash,
        );
        if (hit?.manifest_item) {
          const summary = `${briefId} · 斷點快取命中`;
          emitToolStart(options, "visual-production", "checkpoint_hit", summary);
          manifestItems.push(hit.manifest_item as unknown as ProductionManifestItem);
          emitToolEnd(options, "visual-production", "checkpoint_hit", true, summary);
          continue;
        }
      }
      try {
      const addCost = (units: number, cost: number): void => {
        itemMediaUnits += units;
        itemCostUsd += cost;
      };

      const bypassPlaywright =
        !isComic &&
        (briefItem.asset_type === "blog_illustration" ||
          initialStrategy === "direct_image" ||
          briefItem.typography_overlay?.enabled === false);

      if (bypassPlaywright) {
        const imageFile = `${safe}_final.png`;
        const imageResult = await runImageAdapter(
          runtime,
          options,
          briefItem,
          briefId,
          "direct",
          "direct_final",
          width,
          height,
          imageFile,
        );
        addCost(imageResult.render.mediaUnits, imageResult.render.estimatedCostUsd);
        const qaResult = await runVlmQaMaybe(
          runtime,
          options,
          briefItem,
          briefId,
          imageResult.absPath,
          "direct_final",
        );
        const directItem = buildItemManifest({
          briefItem,
          briefId,
          initialStrategy,
          finalStrategy: "direct_image",
          generatorAdapter: runtime.imageAdapter.name,
          finalPath: imageResult.relativePath,
          width,
          height,
          aspectRatio,
          fallbackTriggered: false,
          qa: qaResult.qa,
          attempts: 1,
          mediaUnits: itemMediaUnits,
          estimatedUsd: itemCostUsd,
        });
        manifestItems.push(directItem);
        recordCompleted(directItem);
        continue;
      }

      const runHybrid = async (params: {
        initialStrategy: string;
        fallbackTriggered: boolean;
        fallbackReason?: string;
        attempts: number;
        baseMediaUnits: number;
        baseCostUsd: number;
        filePrefix: string;
      }): Promise<void> => {
        const finalFile = `${params.filePrefix}_final.png`;
        let backgroundAbsPath: string | undefined;
        let backgroundRelativePath: string | undefined;
        let panelAbsPaths: string[] | undefined;
        let panelRelativePaths: string[] | undefined;
        let addedUnits = 0;
        let addedCost = 0;

        if (comicPanels.length === 4) {
          const panelWidth = Math.max(1, Math.round(width / 2));
          const panelHeight = Math.max(1, Math.round(height / 2));
          const absPaths: string[] = [];
          const relPaths: string[] = [];
          for (let idx = 0; idx < comicPanels.length; idx += 1) {
            const panel = comicPanels[idx]!;
            const panelFile = `${params.filePrefix}_panel_${idx + 1}.png`;
            const panelResult = await runImageAdapter(
              runtime,
              options,
              briefItem,
              briefId,
              "hybrid_bg",
              `${params.filePrefix}_panel_${idx + 1}`,
              panelWidth,
              panelHeight,
              panelFile,
              resolveComicPanelPrompt(briefItem, panel, idx),
            );
            absPaths.push(panelResult.absPath);
            relPaths.push(panelResult.relativePath);
            addedUnits += panelResult.render.mediaUnits;
            addedCost += panelResult.render.estimatedCostUsd;
          }
          panelAbsPaths = absPaths;
          panelRelativePaths = relPaths;
        } else {
          const bgFile = `${params.filePrefix}_background.png`;
          const bgResult = await runImageAdapter(
            runtime,
            options,
            briefItem,
            briefId,
            "hybrid_bg",
            `${params.filePrefix}_bg`,
            width,
            height,
            bgFile,
          );
          backgroundAbsPath = bgResult.absPath;
          backgroundRelativePath = bgResult.relativePath;
          addedUnits += bgResult.render.mediaUnits;
          addedCost += bgResult.render.estimatedCostUsd;
        }

        const layoutResult = await runLayout(
          runtime,
          options,
          briefItem,
          briefId,
          backgroundAbsPath,
          width,
          height,
          finalFile,
          panelAbsPaths,
        );
        const qaResult = await runVlmQaMaybe(
          runtime,
          options,
          briefItem,
          briefId,
          layoutResult.absPath,
          `${params.filePrefix}_hybrid_qa`,
        );
        const totalUnits = params.baseMediaUnits + addedUnits;
        const totalUsd = params.baseCostUsd + addedCost;
        addCost(addedUnits, addedCost);
        const hybridItem = buildItemManifest({
          briefItem,
          briefId,
          initialStrategy: params.initialStrategy,
          finalStrategy: "hybrid_bg_plus_layout",
          generatorAdapter: `${runtime.imageAdapter.name}+layout-playwright`,
          ...(backgroundRelativePath ? { backgroundPath: backgroundRelativePath } : {}),
          ...(panelRelativePaths ? { panelPaths: panelRelativePaths } : {}),
          finalPath: layoutResult.relativePath,
          width,
          height,
          aspectRatio,
          fallbackTriggered: params.fallbackTriggered,
          ...(params.fallbackReason ? { fallbackReason: params.fallbackReason } : {}),
          qa: qaResult.qa,
          attempts: params.attempts,
          mediaUnits: totalUnits,
          estimatedUsd: totalUsd,
        });
        manifestItems.push(hybridItem);
        recordCompleted(hybridItem);
      };

      if (initialStrategy === "hybrid_bg_plus_layout") {
        await runHybrid({
          initialStrategy,
          fallbackTriggered: false,
          attempts: 1,
          baseMediaUnits: 0,
          baseCostUsd: 0,
          filePrefix: safe,
        });
        continue;
      }

      // ai_native_poster 逃生門：最多 2 次嘗試，連續 2 次 text_artifact_detected 自動降級。
      let fallbackNeeded = false;
      let consecutiveTextArtifacts = 0;
      let nativeAttempts = 0;
      let nativeBaseUnits = 0;
      let nativeBaseCost = 0;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        nativeAttempts = attempt;
        const file = `${safe}_ai_native_attempt${attempt}.png`;
        const imageResult = await runImageAdapter(
          runtime,
          options,
          briefItem,
          briefId,
          "ai_native",
          `ai_native_attempt_${attempt}`,
          width,
          height,
          file,
        );
        nativeBaseUnits += imageResult.render.mediaUnits;
        nativeBaseCost += imageResult.render.estimatedCostUsd;
        const qaResult = await runVlmQaMaybe(
          runtime,
          options,
          briefItem,
          briefId,
          imageResult.absPath,
          `ai_native_attempt_${attempt}`,
        );
        if (qaResult.qa.text_artifact_detected) {
          consecutiveTextArtifacts += 1;
          if (consecutiveTextArtifacts >= 2) {
            fallbackNeeded = true;
            break;
          }
        } else {
          addCost(imageResult.render.mediaUnits, imageResult.render.estimatedCostUsd);
          const nativeItem = buildItemManifest({
            briefItem,
            briefId,
            initialStrategy,
            finalStrategy: "ai_native_poster",
            generatorAdapter: runtime.imageAdapter.name,
            finalPath: imageResult.relativePath,
            width,
            height,
            aspectRatio,
            fallbackTriggered: false,
            qa: qaResult.qa,
            attempts: nativeAttempts,
            mediaUnits: nativeBaseUnits,
            estimatedUsd: nativeBaseCost,
          });
          manifestItems.push(nativeItem);
          recordCompleted(nativeItem);
          fallbackNeeded = false;
          // 已完成，跳出 attempt 迴圈
          consecutiveTextArtifacts = 0;
          nativeAttempts = -1;
          break;
        }
        addCost(imageResult.render.mediaUnits, imageResult.render.estimatedCostUsd);
      }
      if (nativeAttempts === -1) continue;
      if (fallbackNeeded) {
        const fallbackReason = "連續 2 次 VLM 回報 text_artifact_detected=true，自動降級為 hybrid_bg_plus_layout";
        runtime.trace.log({
          run_id: `${options.campaignId}:fallback-guard:${briefId}:${Date.now()}`,
          role_id: "visual-production",
          model: "fallback-guard",
          skill_hashes: {},
          input_hashes: { brief_id: briefId },
          turns: 0,
          input_tokens: 0,
          output_tokens: 0,
          estimated_usd: 0,
          status: "fallback_triggered",
          output_hashes: {},
          warnings: [],
          brief_id: briefId,
          initial_strategy: initialStrategy,
          final_strategy: "hybrid_bg_plus_layout",
          fallback_triggered: true,
          fallback_reason: fallbackReason,
        });
        await runHybrid({
          initialStrategy,
          fallbackTriggered: true,
          fallbackReason,
          attempts: 3,
          baseMediaUnits: nativeBaseUnits,
          baseCostUsd: nativeBaseCost,
          filePrefix: `${safe}_fallback`,
        });
        continue;
      }
      // 未知策略 fallback 以 direct 處理
      const unknownFile = `${safe}_final.png`;
      const unknownResult = await runImageAdapter(
        runtime,
        options,
        briefItem,
        briefId,
        "direct",
        "fallback_direct",
        width,
        height,
        unknownFile,
      );
      addCost(unknownResult.render.mediaUnits, unknownResult.render.estimatedCostUsd);
      const unknownQa = await runVlmQaMaybe(
        runtime,
        options,
        briefItem,
        briefId,
        unknownResult.absPath,
        "fallback_direct",
      );
      const unknownItem = buildItemManifest({
        briefItem,
        briefId,
        initialStrategy,
        finalStrategy: "direct_image",
        generatorAdapter: runtime.imageAdapter.name,
        finalPath: unknownResult.relativePath,
        width,
        height,
        aspectRatio,
        fallbackTriggered: false,
        qa: unknownQa.qa,
        attempts: 1,
        mediaUnits: itemMediaUnits,
        estimatedUsd: itemCostUsd,
      });
      manifestItems.push(unknownItem);
      recordCompleted(unknownItem);
      void attemptsBefore;
      } catch (error) {
        if (options.abortSignal?.aborted) throw error;
        const message = sanitizeErrorMessage(
          error instanceof Error ? error.message : String(error),
        );
        if (/\b(401|403)\b|api[ _-]?key|金鑰|unauthorized|forbidden|視覺生產已中止/i.test(message)) {
          throw error;
        }
        if (options.singleItemResilience === false) {
          throw error;
        }
        const fallbackReason = `生圖失敗：${message}`;
        runtime.trace.log({
          run_id: `${options.campaignId}:failure-guard:${briefId}:${Date.now()}`,
          role_id: "visual-production",
          model: "failure-guard",
          skill_hashes: {},
          input_hashes: { brief_id: briefId },
          turns: 0,
          input_tokens: 0,
          output_tokens: 0,
          estimated_usd: 0,
          status: "image_failed",
          output_hashes: {},
          warnings: [],
          brief_id: briefId,
          error: message,
        });
        const validStrategies = ["direct_image", "hybrid_bg_plus_layout", "ai_native_poster"];
        const initialForManifest = validStrategies.includes(initialStrategy)
          ? initialStrategy
          : "direct_image";
        const finalForManifest =
          isComic || initialForManifest === "hybrid_bg_plus_layout" || initialForManifest === "ai_native_poster"
            ? "hybrid_bg_plus_layout"
            : "direct_image";
        const assetType = ["poster", "social_graphic", "blog_illustration", "product_mockup", "comic_4panel"].includes(
          String(briefItem.asset_type),
        )
          ? String(briefItem.asset_type)
          : "poster";
        const failureQa: VisualQaContract = {
          verdict: "FAIL",
          score: 0,
          summary: fallbackReason,
          text_artifact_detected: false,
          contrast_ok: true,
          subject_occluded: false,
          vlm_tags: ["image_generation_failed"],
          issues: [
            {
              severity: "blocker",
              location: "image_generation",
              message: fallbackReason,
            },
          ],
        };
        const expectedFinalPath = toPosixRelative(
          options.campaignDir,
          path.join(outputDir, `${safe}_final.png`),
        );
        const failureItem = buildItemManifest({
          briefItem: { ...briefItem, asset_type: assetType },
          briefId,
          initialStrategy: initialForManifest,
          finalStrategy: finalForManifest,
          generatorAdapter: runtime.imageAdapter.name,
          finalPath: expectedFinalPath,
          width,
          height,
          aspectRatio,
          fallbackTriggered: true,
          fallbackReason,
          qa: failureQa,
          attempts: 1,
          mediaUnits: itemMediaUnits,
          estimatedUsd: itemCostUsd,
        });
        manifestItems.push(failureItem);
        recordCheckpoint(failureItem, "failed", []);
      }
    }

    const manifest: ProductionManifest = {
      campaign_id: options.campaignId,
      generated_at: new Date().toISOString(),
      items: manifestItems,
    };
    return { manifest, tracePath };
  } finally {
    ownedDb?.close();
  }
}
