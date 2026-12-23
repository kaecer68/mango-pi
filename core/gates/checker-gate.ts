import type { Model } from "@mariozechner/pi-ai";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import {
  createContractState,
  createContractTools,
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

  const availableFiles = listAvailableSandboxFiles(options.sandbox, 200);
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
    "硬性規則：所有當前階段草稿全文已附於下方；若仍需以 `read_input` 查閱其他檔案，僅可讀取上方列出的實際路徑，嚴禁猜測未列出的檔名。",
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
      ? ["", `## 圖片附件`, `已附上 ${options.attachments.length} 張圖片（見使用者訊息中的 image 附件），請直接檢視後審查。`]
      : []),
    "",
    "請依角色 overlay 進行審查，完成後呼叫 submit_contract 提交審查契約（verdict 只能是 PASS / REVISE / FAIL）。",
  ].join("\n");

  const run = await runIsolatedRole({
    roleId: options.roleId,
    model: options.model,
    tools: [bundle.submitContract, bundle.readInput],
    userPrompt,
    runtimeContract: CHECKER_RUNTIME_CONTRACT,
    brandNonNegotiables: options.brandNonNegotiables,
    roleOverlay: options.roleOverlay,
    externalSkillMethodology: options.skillMethodology,
    streamFn: options.streamFn,
    pricing: options.pricing,
    breakerConfig: options.breakerConfig,
    contractState,
    attachments: options.attachments,
    onEvent: options.onEvent,
    abortSignal: options.abortSignal,
    sessionId: `checker-${options.stageId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  });

  const contract = (run.contract?.data ?? null) as Record<string, unknown> | null;
  const verdictRaw = contract?.verdict;
  const verdict =
    verdictRaw === "PASS" || verdictRaw === "REVISE" || verdictRaw === "FAIL"
      ? verdictRaw
      : undefined;
  const issues = Array.isArray(contract?.issues)
    ? (contract?.issues as CheckerIssue[])
    : [];
  return {
    status: run.status,
    ...(verdict ? { verdict } : {}),
    ...(typeof contract?.summary === "string" ? { summary: contract.summary } : {}),
    issues,
    contract,
    run,
  };
}
