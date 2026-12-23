import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type {
  DurableCheckpointItem,
  DurableCheckpointItemSummary,
  DurableCheckpointStageSummary,
  DurableCheckpointsFile,
  DurableCheckpointsResponse,
} from "../../shared/types";

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableSerialize(obj[key])}`).join(",")}}`;
}

export function computeCheckpointHash(value: unknown): string {
  return crypto.createHash("sha256").update(stableSerialize(value), "utf8").digest("hex");
}

export function checkpointFilePath(campaignDir: string): string {
  return path.join(campaignDir, "runs", "checkpoints.json");
}

function emptyFile(): DurableCheckpointsFile {
  return { version: 1, updated_at: "", stages: {} };
}

export function loadCheckpoints(campaignDir: string): DurableCheckpointsFile {
  const file = checkpointFilePath(campaignDir);
  if (!fs.existsSync(file)) return emptyFile();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<DurableCheckpointsFile> | null;
    if (!parsed || typeof parsed !== "object" || !parsed.stages || typeof parsed.stages !== "object") {
      return emptyFile();
    }
    return {
      version: 1,
      updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : "",
      stages: parsed.stages as DurableCheckpointsFile["stages"],
    };
  } catch {
    return emptyFile();
  }
}

function writeCheckpoints(campaignDir: string, data: DurableCheckpointsFile): void {
  const file = checkpointFilePath(campaignDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

export function getCompletedItemCheckpoint(
  campaignDir: string,
  stageId: string,
  itemId: string,
  inputHash: string,
): DurableCheckpointItem | null {
  const data = loadCheckpoints(campaignDir);
  const item = data.stages?.[stageId]?.items?.[itemId];
  if (!item) return null;
  if (item.status !== "completed" || item.input_hash !== inputHash) return null;
  const paths = Array.isArray(item.artifact_paths) ? item.artifact_paths : [];
  for (const rel of paths) {
    if (!rel) return null;
    const abs = path.resolve(campaignDir, rel);
    if (!fs.existsSync(abs)) return null;
  }
  return item;
}

export function recordItemCheckpoint(
  campaignDir: string,
  stageId: string,
  item: DurableCheckpointItem,
): void {
  const data = loadCheckpoints(campaignDir);
  const now = new Date().toISOString();
  if (!data.stages[stageId]) data.stages[stageId] = { items: {} };
  data.stages[stageId]!.items[item.item_id] = {
    ...item,
    updated_at: item.updated_at || now,
  };
  data.updated_at = now;
  writeCheckpoints(campaignDir, data);
}

export function clearCheckpoint(campaignDir: string, stageId: string, itemId: string): number {
  const data = loadCheckpoints(campaignDir);
  const stage = data.stages[stageId];
  if (!stage || !stage.items[itemId]) return 0;
  delete stage.items[itemId];
  if (Object.keys(stage.items).length === 0) delete data.stages[stageId];
  data.updated_at = new Date().toISOString();
  writeCheckpoints(campaignDir, data);
  return 1;
}

export function clearStageCheckpoints(campaignDir: string, stageId: string): number {
  const data = loadCheckpoints(campaignDir);
  const stage = data.stages[stageId];
  if (!stage) return 0;
  const count = Object.keys(stage.items ?? {}).length;
  delete data.stages[stageId];
  data.updated_at = new Date().toISOString();
  writeCheckpoints(campaignDir, data);
  return count;
}

export function summarizeCheckpoints(campaignDir: string): DurableCheckpointStageSummary[] {
  const data = loadCheckpoints(campaignDir);
  const stages: DurableCheckpointStageSummary[] = [];
  for (const [stageId, stage] of Object.entries(data.stages ?? {})) {
    const items: DurableCheckpointItemSummary[] = Object.values(stage.items ?? {})
      .map((item) => ({
        item_id: item.item_id,
        status: item.status,
        input_hash: item.input_hash,
        artifact_paths: Array.isArray(item.artifact_paths) ? item.artifact_paths : [],
        updated_at: item.updated_at,
      }))
      .sort((a, b) => a.item_id.localeCompare(b.item_id));
    stages.push({
      stage_id: stageId,
      completed_count: items.filter((item) => item.status === "completed").length,
      items,
    });
  }
  stages.sort((a, b) => a.stage_id.localeCompare(b.stage_id));
  return stages;
}

export function checkpointsResponse(campaignDir: string, campaignId?: string): DurableCheckpointsResponse {
  const stages = summarizeCheckpoints(campaignDir);
  return {
    ...(campaignId ? { campaign_id: campaignId } : {}),
    stages,
    total_completed: stages.reduce((sum, stage) => sum + stage.completed_count, 0),
  };
}
