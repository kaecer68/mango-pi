import type { Fetcher } from "../../core/gates/deterministic-gate";
import type { CampaignEngine } from "../../core/engine/state-machine";
import type { RunManager } from "../../core/runtime/run-manager";
import type { Workspace } from "../../core/tenant/workspace";
import type { SiteProbeFetcher } from "../../core/adapters/site-probe";
import type { HarnessChatResponse, HarnessSnapshot, HarnessSnapshotV2 } from "../../shared/types";
import type { RenderAdapter } from "../../adapters/base";
import type { AssetJobQaEvaluator } from "../../core/runtime/asset-version-jobs";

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
}
