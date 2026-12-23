import type { AssetTreeResponse, StoryMasterTreeVisualAssetDto } from "../../../shared/types";

export interface UnboundVisualAsset extends StoryMasterTreeVisualAssetDto {
  campaign_id: string | null;
}

function visualAssetKey(asset: { id?: unknown; file_path?: unknown }): string | null {
  if (typeof asset.id === "number" && Number.isFinite(asset.id)) return `id:${asset.id}`;
  if (typeof asset.id === "string" && asset.id) return `id:${asset.id}`;
  if (typeof asset.file_path === "string" && asset.file_path) return `path:${asset.file_path}`;
  return null;
}

function addAssetKeys(target: Set<string>, list: unknown): void {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const key = visualAssetKey(item as StoryMasterTreeVisualAssetDto);
    if (key) target.add(key);
  }
}

function collectLinkedVisualAssetKeys(tree: AssetTreeResponse | null | undefined): Set<string> {
  const linked = new Set<string>();
  const masters = tree?.trees?.length ? tree.trees : (tree?.masters ?? []);
  for (const master of masters) {
    addAssetKeys(linked, master.visual_assets);
    addAssetKeys(linked, (master as Record<string, unknown>).assets);
    for (const derivative of master.derivatives ?? []) {
      addAssetKeys(linked, (derivative as Record<string, unknown>).visual_assets);
      addAssetKeys(linked, (derivative as Record<string, unknown>).assets);
    }
  }
  return linked;
}

// Visual assets present on a campaign but not attached to any master tree node.
// Linked keys come from the unfiltered trees/masters payload so lens or carrier
// filtering in the UI can never turn a linked asset into an "unbound" one.
export function collectUnboundVisualAssets(
  tree: AssetTreeResponse | null | undefined,
): UnboundVisualAsset[] {
  if (!tree) return [];
  const linked = collectLinkedVisualAssetKeys(tree);
  const seen = new Set<string>();
  const result: UnboundVisualAsset[] = [];
  for (const campaign of tree.campaigns ?? []) {
    const campaignId = typeof campaign.campaign_id === "string" ? campaign.campaign_id : null;
    for (const raw of campaign.visual_assets ?? []) {
      if (!raw || typeof raw !== "object") continue;
      const key = visualAssetKey(raw);
      if (!key) continue;
      if (linked.has(key) || seen.has(key)) continue;
      seen.add(key);
      result.push({
        ...raw,
        campaign_id: (typeof raw.campaign_id === "string" && raw.campaign_id) || campaignId,
      });
    }
  }
  return result;
}
