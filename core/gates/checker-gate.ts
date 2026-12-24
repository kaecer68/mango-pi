import type { Model } from "@mariozechner/pi-ai";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import {
  createContractState,
  createContractTools,
  isBinaryMediaPath,
  listAvailableSandboxFiles,
} from "../runtime/contract-tool";
import {
  runIsolatedRole,
  type ImageAttachment,
  type RoleExecutionEvent,
  type RoleRunResult,
  type RoleRunStatus,
} from "../runtime/agent-factory";
import type { PricingTable, CircuitBreakerConfig } from "../runtime/circuit-breaker";
import { SandboxFs } from "../runtime/sandbox-fs";

export interface CheckerDraft {
  path: string;
  content: string;
}

export interface CheckerGateOptions {
  sandbox: SandboxFs;
  roleId: string;
  stageId: string;
  roleOverlay: string;
  skillMethodology: string;
  brandNonNegotiables: string;
  model: Model<any>;
  /** checker 角色自己的 model_binding thinking（SSOT §9.2；缺省 off）。 */
  thinkingLevel?: import("@mariozechner/pi-agent-core").ThinkingLevel;
  schema: Record<string, unknown>;
  upstreamContracts: Record<string, unknown>;
  currentContract: Record<string, unknown>;
  drafts: CheckerDraft[];
  gate1aSummary?: string;
  streamFn?: StreamFn;
  pricing?: PricingTable;
  breakerConfig?: CircuitBreakerConfig;
  modelLabel?: string;
  attachments?: ImageAttachment[];
  schemaName?: string;
  onEvent?: (ev: RoleExecutionEvent) => void;
  abortSignal?: AbortSignal;
}

export interface CheckerIssue {
  severity: "info" | "warn" | "blocker";
  category?: string;
  location?: string;
  message: string;
  suggestion?: string;
}

export interface CheckerGateResult {
  status: RoleRunStatus;
  verdict?: "PASS" | "REVISE" | "FAIL";
  summary?: string;
  issues: CheckerIssue[];
  contract: Record<string, unknown> | null;
  run: RoleRunResult;
}

export const CHECKER_RUNTIME_CONTRACT = `本環境為 Headless 自動化節點，禁止向用戶發問、禁止停止等待確認、禁止直接在回覆文字中輸出最終成品報告。
你是獨立 Checker：只能使用 read_input 與 submit_contract 這兩個工具；不得建立、修改或刪除任何檔案。
完成審查後必須呼叫 submit_contract 提交符合 review_verdict.schema.json 的裁決；若被 CONTRACT_REJECTED，請依錯誤訊息修正後重新提交。
不可要求人類即時輸入，也不得嘗試執行 shell 或編輯沙箱外檔案。`;

export async function runCheckerGate(options: CheckerGateOptions): Promise<CheckerGateResult> {
  const contractState = createContractState();
  const bundle = createContractTools({
    sandbox: options.sandbox,
    schema: options.schema,
    schemaName: options.schemaName ?? "review_verdict.schema.json",
    pointerFields: [],
    allowedDirs: ["drafts"],
    state: contractState,
  });

  const schemaHasScorecard = JSON.stringify(options.schema).includes("persuasion_scorecard");
  const isVisualQaSchema = options.schemaName === "visual_qa_verdict.schema.json";
  const visualMode =
    isVisualQaSchema || ((options.attachments?.length ?? 0) > 0 && !schemaHasScorecard);
  const availableFiles = listAvailableSandboxFiles(options.sandbox, 200).filter(
    (file) => !visualMode || !isBinaryMediaPath(file),
  );
  const fileListText = availableFiles.length
    ? availableFiles.map((file) => `- ${file}`).join("\n")
    : "- （目前無可用檔案）";

  const userPrompt = [
    `[CHECKER_GATE] 階段：${options.stageId}`,
    `執行角色：${options.roleId}`,
    "",
    "你是獨立審查者（Checker）。以下只包含上游核准契約、當前產出契約、實際草稿內容與 Gate 1A 摘要；你不會看到 Maker 的對話歷史。",
    "",
    "## 沙箱實際存在檔案（僅可讀取以下路徑）",
    fileListText,
    "",
    visualMode
      ? "硬性規則：視覺品檢模式下，圖片已直接附於本訊息中，嚴禁對 `.png`/`.jpg` 呼叫 `read_input`；不得嘗試讀取二進位／媒體檔。"
      : "硬性規則：所有當前階段草稿全文已附於下方；若仍需以 `read_input` 查閱其他檔案，僅可讀取上方列出的實際路徑，嚴禁猜測未列出的檔名。",
    "",
    "## 上游核准契約",
    JSON.stringify(options.upstreamContracts, null, 2),
    "",
    "## 當前產出契約",
    JSON.stringify(options.currentContract, null, 2),
    "",
    "## 實際草稿內容",
    ...options.drafts.map((draft) => `### ${draft.path}\n${draft.content}`),
    "",
    "## Gate 1A 機械檢查摘要",
    options.gate1aSummary ?? "（此階段無 Gate 1A 結果）",
    ...(options.attachments && options.attachments.length > 0
      ? [
          "",
          `## 圖片附件`,
          `已附上 ${options.attachments.length} 張圖片（見使用者訊息中的 image 附件）。圖片已直接附於本訊息中，嚴禁對 \`.png\`/\`.jpg\` 呼叫 \`read_input\`，請直接檢視後審查。`,
        ]
      : []),
    ...(visualMode
      ? []
      : [
          "",
          "## 說服力計分卡（必填）",
          "請審查官務必填寫 `persuasion_scorecard`（`clarity` / `scene_immersion` / `stakes_tension` / `action_drive`，各 1–5 分；任一軸 `< 4` 必須回傳 `REVISE`，不得僅因合規沒錯就給 `PASS`）。",
        ]),
    "",
    "請依角色 overlay 進行審查，完成後呼叫 submit_contract 提交審查契約（verdict 只能是 PASS / REVISE / FAIL）。",
  ].join("\n");

  const run = await runIsolatedRole({
    roleId: options.roleId,
    model: options.model,
    tools: isVisualQaSchema ? [bundle.submitContract] : [bundle.submitContract, bundle.readInput],
    userPrompt,
    runtimeContract: CHECKER_RUNTIME_CONTRACT,
    brandNonNegotiables: options.brandNonNegotiables,
    roleOverlay: options.roleOverlay,
    externalSkillMethodology: options.skillMethodology,
    streamFn: options.streamFn,
    pricing: options.pricing,
    breakerConfig: options.breakerConfig,
    contractState,
    thinkingLevel: options.thinkingLevel,
    attachments: options.attachments,
    onEvent: options.onEvent,
    abortSignal: options.abortSignal,
    sessionId: `checker-${options.stageId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  });

  const contract = (run.contract?.data ?? null) as Record<string, unknown> | null;
  const verdictRaw = contract?.verdict;
  let verdict: "PASS" | "REVISE" | "FAIL" | undefined =
    verdictRaw === "PASS" || verdictRaw === "REVISE" || verdictRaw === "FAIL"
      ? verdictRaw
      : undefined;
  const issues = Array.isArray(contract?.issues)
    ? (contract?.issues as CheckerIssue[])
    : [];

  const scorecard = contract?.persuasion_scorecard;
  if (
    contract &&
    scorecard &&
    typeof scorecard === "object" &&
    !Array.isArray(scorecard) &&
    verdict === "PASS"
  ) {
    const dimensions = ["clarity", "scene_immersion", "stakes_tension", "action_drive"] as const;
    const below: string[] = [];
    for (const dimension of dimensions) {
      const rawScore = (scorecard as Record<string, unknown>)[dimension];
      const score = typeof rawScore === "number" ? rawScore : Number(rawScore);
      if (!Number.isFinite(score) || score < 4) {
        below.push(`${dimension}=${rawScore === undefined ? "missing" : String(rawScore)}`);
      }
    }
    if (below.length > 0) {
      verdict = "REVISE";
      issues.push({
        severity: "blocker",
        category: "persuasion_scorecard_below_threshold",
        message: `說服力計分卡未達標（任一軸需 >= 4）：${below.join("、")}，已強制降級為 REVISE。`,
        suggestion: "請針對低分維度補強具體觸發場景、不解決的真實代價與行動動機，避免只做功能說明。",
      });
      contract.verdict = "REVISE";
      contract.issues = issues;
    }
  }
  return {
    status: run.status,
    ...(verdict ? { verdict } : {}),
    ...(typeof contract?.summary === "string" ? { summary: contract.summary } : {}),
    issues,
    contract,
    run,
  };
}
