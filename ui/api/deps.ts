import type { Fetcher } from "../../core/gates/deterministic-gate";
import type { CampaignEngine } from "../../core/engine/state-machine";
import type { RunManager } from "../../core/runtime/run-manager";
import type { Workspace } from "../../core/tenant/workspace";

export interface ApiDeps {
  tenantsRoot: string;
  registryDir: string;
  workspace: Workspace;
  engine: CampaignEngine;
  runManager: RunManager;
  fetcher?: Fetcher;
  homeSkillsDir?: string;
}
