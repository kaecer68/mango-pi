import { describe, expect, it } from "vitest";
import type { AssetTreeResponse, StoryMasterTreeDto, StoryMasterTreeVisualAssetDto } from "../shared/types";
import { collectUnboundVisualAssets } from "../ui/web/src/assetTree";

function makeTree(overrides: Partial<AssetTreeResponse> = {}): AssetTreeResponse {
  return {
    ok: true,
    tenant: "demo",
    trees: [],
    masters: [],
    story_masters: [],
    campaigns: [],
    visual_assets: [],
    ...overrides,
  };
}

function makeMaster(overrides: Partial<StoryMasterTreeDto> = {}): StoryMasterTreeDto {
  return {
    master_id: "master-1",
    content_path: "drafts/master.md",
    derivatives: [],
    perspective_lens: "contrarian",
    visual_assets: [],
    ...overrides,
  };
}

const linkedAsset: StoryMasterTreeVisualAssetDto = {
  id: 101,
  brief_id: "AB-01",
  file_path: "artifacts/ab01.png",
  asset_type: "image",
  status: "approved",
  human_score: 5,
  campaign_id: "camp-1",
  lineage: { master_id: "master-1" },
};

const ab05: StoryMasterTreeVisualAssetDto = {
  id: 105,
  brief_id: "AB-05",
  file_path: "artifacts/ab05.png",
  asset_type: "image",
  status: "approved",
  human_score: 4,
  campaign_id: "camp-1",
  lineage: {
    master_id: null,
    derived_from_master_id: null,
    item_id: null,
    source_item_id: null,
  },
};

describe("collectUnboundVisualAssets", () => {
  it("excludes assets attached to a master tree", () => {
    const master = makeMaster({ visual_assets: [linkedAsset] });
    const tree = makeTree({
      trees: [master],
      masters: [master],
      campaigns: [
        { campaign_id: "camp-1", brand_id: "brand-1", masters: [master], unlinked_copy_items: [], visual_assets: [linkedAsset] },
      ],
    });
    expect(collectUnboundVisualAssets(tree)).toEqual([]);
  });

  it("returns pending_candidate style assets whose lineage fields are all null", () => {
    const master = makeMaster({ visual_assets: [linkedAsset] });
    const tree = makeTree({
      trees: [master],
      campaigns: [
        {
          campaign_id: "camp-1",
          brand_id: "brand-1",
          masters: [master],
          unlinked_copy_items: [],
          visual_assets: [linkedAsset, ab05],
        },
      ],
    });
    const unbound = collectUnboundVisualAssets(tree);
    expect(unbound.map((a) => a.brief_id)).toEqual(["AB-05"]);
    expect(unbound[0].campaign_id).toBe("camp-1");
  });

  it("deduplicates assets with the same id across campaigns", () => {
    const first = makeTree({
      campaigns: [
        { campaign_id: "camp-1", brand_id: "brand-1", masters: [], unlinked_copy_items: [], visual_assets: [ab05, { ...ab05 }] },
      ],
    });
    expect(collectUnboundVisualAssets(first)).toHaveLength(1);

    const across = makeTree({
      campaigns: [
        { campaign_id: "camp-1", brand_id: "brand-1", masters: [], unlinked_copy_items: [], visual_assets: [ab05] },
        { campaign_id: "camp-2", brand_id: "brand-1", masters: [], unlinked_copy_items: [], visual_assets: [{ ...ab05, campaign_id: "camp-2" }] },
      ],
    });
    const unbound = collectUnboundVisualAssets(across);
    expect(unbound).toHaveLength(1);
    expect(unbound[0].campaign_id).toBe("camp-1");
  });

  it("keeps linked assets excluded even when they sit under filtered-out master lenses or carriers", () => {
    // Master lens "futurist" is not the active lens filter and the asset is only
    // reachable through a comic_4panel derivative; it is still master-linked.
    const comicDerivative = {
      item_id: "comic-1",
      carrier_type: "comic_4panel",
      content_path: "drafts/comic.md",
      derived_from_master_id: "master-2",
      visual_assets: [linkedAsset],
    };
    const master = makeMaster({
      master_id: "master-2",
      perspective_lens: "futurist",
      derivatives: [comicDerivative],
      visual_assets: [],
    });
    const tree = makeTree({
      trees: [master],
      campaigns: [
        {
          campaign_id: "camp-1",
          brand_id: "brand-1",
          masters: [master],
          unlinked_copy_items: [],
          visual_assets: [linkedAsset, ab05],
        },
      ],
    });
    const unbound = collectUnboundVisualAssets(tree);
    expect(unbound.map((a) => a.id)).toEqual([105]);
  });

  it("returns an empty list for null or missing trees", () => {
    expect(collectUnboundVisualAssets(null)).toEqual([]);
    expect(collectUnboundVisualAssets(undefined)).toEqual([]);
  });
});
