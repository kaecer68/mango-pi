import fs from "node:fs";
import path from "node:path";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, it } from "vitest";
import { runDeterministicGate } from "../core/gates/deterministic-gate";
import { CatalogDb } from "../core/db/catalog-db";
import { createUiApp } from "../ui/server";
import { makeTempTenantsCopy, repoRoot } from "./helpers/test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function readSchema(name: string): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(repoRoot(), "registry", "schemas", name), "utf8"),
  ) as Record<string, unknown>;
}

function seedCampaign(tenantsRoot: string, campId: string): string {
  const dir = path.join(tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", campId);
  fs.mkdirSync(path.join(dir, "inputs"), { recursive: true });
  fs.mkdirSync(path.join(dir, "drafts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "artifacts"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "drafts", "master_hero_safe.md"),
    "故事母本內容：把不同產區風味整理成可在家比較的體驗盒。",
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "drafts", "social_1.md"), "社群短貼文內容", "utf8");
  fs.writeFileSync(path.join(dir, "drafts", "comic_1.md"), "四格漫畫內容", "utf8");
  fs.writeFileSync(
    path.join(dir, "artifacts", "04_copy_bundle.json"),
    JSON.stringify(
      {
        product_id: "prod_starter_box",
        story_masters: [
          {
            master_id: "master_hero_safe",
            variant_group: "hero_story",
            spice_tier: "safe",
            content_path: "drafts/master_hero_safe.md",
            selling_axis: "use_case",
            target_scene_id: "S1",
            recommended_derivatives: ["social_post", "comic_4panel"],
            pillar: "實用",
            perspective_lens: "practitioner",
            source_trigger: "evergreen_scene",
            topic_fingerprint: "nordic-box-safe",
          },
        ],
        copy_items: [
          {
            item_id: "social_1",
            channel: "threads",
            carrier_type: "social_post",
            content_path: "drafts/social_1.md",
            derived_from_master_id: "master_hero_safe",
            spice_tier: "safe",
          },
          {
            item_id: "comic_1",
            channel: "instagram",
            carrier_type: "comic_4panel",
            content_path: "drafts/comic_1.md",
            derived_from_master_id: "master_hero_safe",
            panels: [
              { panel_no: 1, beat: "起", scene_visual: "展會後飯店", caption: "一疊名片", dialogue_or_vo: "今晚先整理" },
              { panel_no: 2, beat: "承", scene_visual: "手機通訊錄", caption: "名字想不起來", dialogue_or_vo: "我記得他懂風味" },
              { panel_no: 3, beat: "轉", scene_visual: "抽屜", caption: "機會流失", dialogue_or_vo: "那條線被別人先用掉" },
              { panel_no: 4, beat: "合", scene_visual: "體驗盒頁面", caption: "用一句話找回", dialogue_or_vo: "現在就試" },
            ],
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "campaign_state.json"),
    JSON.stringify(
      {
        schema_version: 1,
        campaign_id: campId,
        name: "M7A 測試專案",
        tenant_id: "demo-tenant",
        brand_id: "nordic-roast",
        mode: "pro",
        pipeline_id: "full-launch",
        created_at: "2026-12-23T00:00:00.000Z",
        updated_at: "2026-12-23T00:00:00.000Z",
        inputs_snapshot: [],
        seed_contracts: [],
        stages: {},
      },
      null,
      2,
    ),
    "utf8",
  );
  return dir;
}

describe("M7A 模組 1：copy_bundle schema 向後相容與 story_masters / comic_4panel", () => {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(readSchema("copy_bundle.schema.json"));

  const legacy = {
    product_id: "prod_starter_box",
    copy_items: [
      { item_id: "threads_01", channel: "threads", content_path: "drafts/copy_threads_01.md" },
    ],
  };
  const panels = [
    { panel_no: 1, beat: "起", scene_visual: "展會後飯店", caption: "一疊名片", dialogue_or_vo: "今晚先整理" },
    { panel_no: 2, beat: "承", scene_visual: "手機通訊錄", caption: "名字想不起來", dialogue_or_vo: "我記得他懂風味" },
    { panel_no: 3, beat: "轉", scene_visual: "抽屜", caption: "機會流失", dialogue_or_vo: "那條線被別人先用掉" },
    { panel_no: 4, beat: "合", scene_visual: "體驗盒頁面", caption: "用一句話找回", dialogue_or_vo: "現在就試" },
  ];
  const enhanced = {
    product_id: "prod_starter_box",
    story_masters: [
      {
        master_id: "master_hero_safe",
        variant_group: "hero_story",
        spice_tier: "safe",
        content_path: "drafts/master_hero_safe.md",
        selling_axis: "use_case",
        target_scene_id: "S1",
        recommended_derivatives: ["social_post", "comic_4panel"],
        pillar: "實用",
        perspective_lens: "practitioner",
        source_trigger: "evergreen_scene",
        topic_fingerprint: "nordic-box-safe",
      },
    ],
    copy_items: [
      {
        item_id: "social_1",
        channel: "threads",
        carrier_type: "social_post",
        content_path: "drafts/social_1.md",
        derived_from_master_id: "master_hero_safe",
      },
      {
        item_id: "comic_1",
        channel: "instagram",
        carrier_type: "comic_4panel",
        content_path: "drafts/comic_1.md",
        derived_from_master_id: "master_hero_safe",
        panels,
      },
    ],
  };

  it("舊格式通過；story_masters + comic_4panel 通過", () => {
    expect(validate(legacy)).toBe(true);
    expect(validate(enhanced)).toBe(true);
  });

  it("缺格／缺 content_path／無效 spice_tier 被拒絕", () => {
    expect(
      validate({
        ...enhanced,
        copy_items: [
          { ...enhanced.copy_items[1], panels: panels.slice(0, 3) },
        ],
      }),
    ).toBe(false);
    expect(
      validate({
        ...enhanced,
        story_masters: [{ master_id: "master_hero_safe" }],
      }),
    ).toBe(false);
    expect(
      validate({
        ...enhanced,
        story_masters: [{ ...enhanced.story_masters[0], spice_tier: "nuclear" }],
      }),
    ).toBe(false);
  });

  it("M8 預埋欄位合法值通過；非法 perspective_lens / source_trigger 失敗", () => {
    expect(validate(enhanced)).toBe(true);
    expect(
      validate({
        ...enhanced,
        story_masters: [{ ...enhanced.story_masters[0], perspective_lens: "alien" }],
      }),
    ).toBe(false);
    expect(
      validate({
        ...enhanced,
        story_masters: [{ ...enhanced.story_masters[0], source_trigger: "rumor" }],
      }),
    ).toBe(false);
  });
});

describe("M7A 模組 2：Gate 1A story_master / carrier 分流", () => {
  const brand: any = { brand_id: "nordic-roast", name: "Nordic Roast" };
  const rules: any = {
    banned_words: ["保證"],
    channel_limits: { threads: { max: 300 } },
    hashtag_limit: 3,
  };

  it("500 字 story_master 不被 channel_max_length:300 阻擋；同長 social_post 仍 BLOCK", async () => {
    const longText = "這是一段故事母本內容。".repeat(50);
    expect(Array.from(longText).length).toBeGreaterThan(300);
    const story = await runDeterministicGate({
      rules,
      brand,
      documents: [
        {
          path: "drafts/master.md",
          content: longText,
          channel: "threads",
          skipChannelLength: true,
          carrierKind: "story_master",
        },
      ],
    });
    expect(story.blockingCount).toBe(0);
    expect(story.checks.some((c) => c.id === "channel_max_length")).toBe(false);

    const social = await runDeterministicGate({
      rules,
      brand,
      documents: [{ path: "drafts/social.md", content: longText, channel: "threads" }],
    });
    expect(social.verdict).toBe("BLOCK");
    expect(social.checks.some((c) => c.id === "channel_max_length" && c.severity === "BLOCK")).toBe(true);
  });

  it("story_master 命中 L1 banned_words 仍 BLOCK；carrierKind=story_master 也略過長度", async () => {
    const banned = await runDeterministicGate({
      rules,
      brand,
      documents: [
        {
          path: "drafts/master.md",
          content: `保證有效 ${"故事".repeat(400)}`,
          channel: "threads",
          skipChannelLength: true,
          carrierKind: "story_master",
        },
      ],
    });
    expect(banned.verdict).toBe("BLOCK");
    expect(banned.checks.some((c) => c.id === "banned_word" && c.severity === "BLOCK")).toBe(true);

    const byKind = await runDeterministicGate({
      rules,
      brand,
      documents: [
        {
          path: "drafts/master2.md",
          content: "故事".repeat(400),
          channel: "threads",
          carrierKind: "story_master",
        },
      ],
    });
    expect(byKind.checks.some((c) => c.id === "channel_max_length")).toBe(false);
  });
});

describe("M7A 模組 4：GET /api/assets/:tenant/tree 血緣關聯", () => {
  it("回傳故事母本、派生 copy_items 與 catalog.db 視覺成品關聯", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const campId = "camp-m7a-tree";
    seedCampaign(temp.tenantsRoot, campId);
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const db = CatalogDb.open(tenantDir);
    try {
      db.insertAsset({
        sha256: "a".repeat(64),
        tenant_id: "demo-tenant",
        brand_id: "nordic-roast",
        campaign_id: campId,
        file_path: "assets/approved/nordic-roast/hero.png",
        media_type: "image/png",
        asset_type: "poster",
        status: "approved",
        license_type: "owned",
        commercial_cleared: 1,
        lineage_json: JSON.stringify({ master_id: "master_hero_safe", item_id: "social_1" }),
        created_at: "2026-12-23T00:00:00.000Z",
      });
    } finally {
      db.close();
    }
    const app = createUiApp({
      tenantsRoot: temp.tenantsRoot,
      registryDir: path.join(repoRoot(), "registry"),
      serveSpa: false,
    });
    const res = await app.request("/api/assets/demo-tenant/tree");
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.trees).toHaveLength(1);
    const master = body.trees[0];
    expect(master.master_id).toBe("master_hero_safe");
    expect(master.content).toContain("故事母本內容");
    expect(master.perspective_lens).toBe("practitioner");
    expect(master.derivatives.map((d: any) => d.item_id)).toEqual(["social_1", "comic_1"]);
    expect(master.derivatives[1].carrier_type).toBe("comic_4panel");
    expect(master.derivatives[1].panels).toHaveLength(4);
    expect(master.visual_assets).toHaveLength(1);
    expect(master.visual_assets[0].file_path).toBe("assets/approved/nordic-roast/hero.png");
    expect(body.campaigns[0].masters[0].master_id).toBe("master_hero_safe");
    expect(body.visual_assets).toHaveLength(1);

    // 既有 GET /api/assets/:tenant 仍正常
    const legacyRes = await app.request("/api/assets/demo-tenant");
    expect(legacyRes.status).toBe(200);
    const legacyBody = (await legacyRes.json()) as any;
    expect(legacyBody.ok).toBe(true);
    expect(Array.isArray(legacyBody.assets)).toBe(true);
  });
});
