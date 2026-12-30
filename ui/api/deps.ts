import type { Fetcher } from "../../core/gates/deterministic-gate";
import type { CampaignEngine } from "../../core/engine/state-machine";
import type { RunManager } from "../../core/runtime/run-manager";
import type { Workspace } from "../../core/tenant/workspace";
import type { SiteProbeFetcher } from "../../core/adapters/site-probe";
import type { HarnessChatResponse, HarnessSnapshot, HarnessSnapshotV2 } from "../../shared/types";
import type { RenderAdapter } from "../../adapters/base";
import type { AssetJobQaEvaluator } from "../../core/runtime/asset-version-jobs";
import type { BotChatResponder } from "../../core/runtime/bot-chat";
import type { A2ATaskResponder } from "../../core/runtime/a2a-worker";
import type { ProjectionFaultHook } from "../../core/runtime/bot-projection";

export interface HarnessResponderInput {
  tenant: string;
  brand?: string | null;
  campId?: string;
  stageId?: string;
  roleId?: string;
  mode: string;
  message: string;
  harness: HarnessSnapshot | HarnessSnapshotV2;
  [key: string]: unknown;
}

export type HarnessResponder = (
  input: HarnessResponderInput,
) => Promise<HarnessChatResponse | Record<string, unknown>> | HarnessChatResponse | Record<string, unknown>;

export interface ApiDeps {
  tenantsRoot: string;
  registryDir: string;
  workspace: Workspace;
  engine: CampaignEngine;
  runManager: RunManager;
  fetcher?: Fetcher;
  homeSkillsDir?: string;
  siteProbeFetcher?: SiteProbeFetcher;
  harnessResponder?: HarnessResponder;
  getTenantsRoot?: () => string;
  setTenantsRoot?: (root: string) => void;
  configPath?: string;
  credentialsPath?: string;
  modelCatalogCachePath?: string;
  providerModelFetcher?: typeof fetch;
  providerCenterEnv?: Record<string, string | undefined>;
  /** Stage 4B：測試可注入 render adapter；正式環境由 config 解析。 */
  assetImageAdapter?: RenderAdapter;
  /** Stage 4B：QA evaluator 注入；未設定時 job 會以 QA_NOT_CONFIGURED quarantine。 */
  assetJobQa?: AssetJobQaEvaluator;
  /** apply 後是否自動排程 asset job（預設 true；false 供背景 worker／測試接手 planned job）。 */
  assetJobAutoSchedule?: boolean;
  /** Phase 1 bot chat：測試可注入 mock responder；未注入時只回 offline_rules（零 provider 呼叫）。 */
  botChatResponder?: BotChatResponder;
  /** Phase 3 A2A：server 內部 worker 測試／執行注入 responder。 */
  a2aTaskResponder?: A2ATaskResponder;
  /** Phase 1 projection：測試可注入 fault（write_projection / verify / restore 等）。 */
  botProjectionFault?: ProjectionFaultHook;
  /**
   * Phase 2A feature flag `MANGO_BOT_ROUTER`（預設關閉）：true 才啟用 bot-aware Router /
   * responder read path；未設定時讀環境變數 MANGO_BOT_ROUTER=1。
   */
  botRouterEnabled?: boolean;
  a2aEnabled?: boolean;
}
