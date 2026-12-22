import fs from "node:fs";
import path from "node:path";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./helpers/test-utils";

function readProfiles(): Array<{ ref: string; profile: Record<string, any> }> {
  const rolesDir = path.join(repoRoot(), "registry", "roles");
  const out: Array<{ ref: string; profile: Record<string, any> }> = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const abs = path.join(dir, entry.name);
      const ref = prefix ? `${prefix}/${entry.name}` : entry.name;
      const file = path.join(abs, "profile.yaml");
      if (fs.existsSync(file)) {
        out.push({ ref, profile: parseYaml(fs.readFileSync(file, "utf8")) as Record<string, any> });
      } else {
        walk(abs, ref);
      }
    }
  };
  walk(rolesDir, "");
  return out;
}

function readSchema(name: string): Record<string, any> {
  return JSON.parse(
    fs.readFileSync(path.join(repoRoot(), "registry", "schemas", name), "utf8"),
  ) as Record<string, any>;
}

describe("CONSTITUTION-SSOT 角色註冊表與 G13 模型槽位", () => {
  const all = readProfiles();
  const official = all.filter((item) => item.profile.internal_probe !== true);

  it("預設 12 位正式角色（7 執行 + 5 審查），internal_probe 不混入", () => {
    expect(official).toHaveLength(12);
    const execRefs = official.filter((item) => !item.ref.startsWith("reviewers/")).map((item) => item.ref);
    const reviewerRefs = official.filter((item) => item.ref.startsWith("reviewers/")).map((item) => item.ref);
    expect(execRefs.sort()).toEqual(
      ["art-director", "copywriter", "distribution-ops", "pm-macro", "pm-product", "strategist", "video-director"].sort(),
    );
    expect(reviewerRefs.sort()).toEqual(
      [
        "reviewers/brief-auditor",
        "reviewers/copy-auditor",
        "reviewers/positioning-auditor",
        "reviewers/strategy-auditor",
        "reviewers/vlm-visual-qa",
      ].sort(),
    );
    const probe = all.find((item) => item.ref === "site-crawler");
    expect(probe?.profile.internal_probe).toBe(true);
  });

  it("全部角色補齊 display_name / default_model_alias / default_max_turns / role_meta", () => {
    for (const { ref, profile } of all) {
      expect(typeof profile.display_name, `${ref} display_name`).toBe("string");
      expect(typeof profile.default_model_alias, `${ref} default_model_alias`).toBe("string");
      expect(typeof profile.default_max_turns, `${ref} default_max_turns`).toBe("number");
      expect(profile.role_meta, `${ref} role_meta`).toBeTruthy();
      expect(profile.role_meta.stage_home, `${ref} stage_home`).toBeTruthy();
      expect(profile.role_meta.owns, `${ref} owns`).toBeTruthy();
      expect(profile.role_meta.handoff, `${ref} handoff`).toBeTruthy();
      expect(profile.role_meta.intel_type, `${ref} intel_type`).toBeTruthy();
    }
    const expectedTurns: Record<string, number> = {
      "distribution-ops": 12,
      "reviewers/brief-auditor": 10,
      "reviewers/copy-auditor": 10,
      "reviewers/positioning-auditor": 10,
      "reviewers/strategy-auditor": 10,
      "reviewers/vlm-visual-qa": 10,
    };
    for (const { ref, profile } of official) {
      expect(profile.default_max_turns, ref).toBe(expectedTurns[ref] ?? 14);
    }
  });

  it("role_meta.handoff 方向正確：交付下一關的交接物而非上游依據", () => {
    const byRef = new Map(official.map((item) => [item.ref, item.profile]));
    expect(byRef.get("pm-macro")?.role_meta?.handoff).toEqual([
      "《市場方向與戰場邊界書》（交給產品經理：鎖定戰場、人群與排除邊界、競品心智空缺、主打產品優先序）",
    ]);
    expect(byRef.get("art-director")?.role_meta?.handoff).toEqual([
      "《銷售頁視覺稿與多尺寸素材包》（交給分發營運專員）",
      "Art Brief（送審視覺構想審查官）",
    ]);
    expect(byRef.get("distribution-ops")?.role_meta?.handoff).toEqual([
      "《授權確認與安全草稿發行包》（含客戶離線審批包）",
      "《漏斗斷點歸因報告與上位修正工單》（回灌對應責任關卡）",
    ]);
  });

  it("正名對齊憲法：市場總監／產品經理／行銷企劃／文案設計／美術設計／影音導演／分發營運專員等", () => {
    const byRef = new Map(official.map((item) => [item.ref, item.profile]));
    expect(byRef.get("pm-macro")?.display_name).toBe("市場總監");
    expect(byRef.get("pm-product")?.display_name).toBe("產品經理");
    expect(byRef.get("strategist")?.display_name).toBe("行銷企劃");
    expect(byRef.get("copywriter")?.display_name).toBe("文案設計");
    expect(byRef.get("art-director")?.display_name).toBe("美術設計");
    expect(byRef.get("video-director")?.display_name).toBe("影音導演");
    expect(byRef.get("distribution-ops")?.display_name).toBe("分發營運專員");
    expect(byRef.get("reviewers/positioning-auditor")?.display_name).toBe("定位審查官");
    expect(byRef.get("reviewers/strategy-auditor")?.display_name).toBe("企劃審查官");
    expect(byRef.get("reviewers/copy-auditor")?.display_name).toBe("文案審查官");
    expect(byRef.get("reviewers/brief-auditor")?.display_name).toBe("視覺構想審查官");
    expect(byRef.get("reviewers/vlm-visual-qa")?.display_name).toBe("成品品檢官");
  });

  it("G13：只有 vlm-visual-qa 鎖定 vision-qa；視覺類角色可用文字槽位＋ref_vlm_optional", () => {
    const byRef = new Map(all.map((item) => [item.ref, item.profile]));
    expect(byRef.get("reviewers/vlm-visual-qa")?.default_model_alias).toBe("vision-qa");
    for (const { ref, profile } of all) {
      if (ref === "reviewers/vlm-visual-qa") continue;
      expect(profile.default_model_alias, ref).not.toBe("vision-qa");
    }
    for (const ref of ["art-director", "video-director", "reviewers/brief-auditor"]) {
      expect(["balanced", "reasoning-high"]).toContain(byRef.get(ref)?.default_model_alias);
      expect(byRef.get(ref)?.ref_vlm_optional).toBe(true);
    }
    const distribution = byRef.get("distribution-ops");
    expect(distribution?.default_model_alias).toBe("fast-cheap");
    expect(distribution?.default_model_alias).not.toBe("vision-qa");
    expect(distribution?.output_rules?.forbidden_tools).toEqual(
      expect.arrayContaining(["bash", "edit"]),
    );
    const overlay = fs.readFileSync(
      path.join(repoRoot(), "registry", "roles", "distribution-ops", "overlay.md"),
      "utf8",
    );
    expect(overlay).toContain("預設僅建立草稿");
    expect(overlay).toContain("未授權的公開發文");
  });
});

describe("Schema 向後相容擴充與 funnel_attribution.schema.json", () => {
  it("macro_market / positioning / campaign_plan / copy_bundle 可接受新增可選欄位，且舊必需欄位不變", () => {
    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);
    const macro = ajv.compile(readSchema("macro_market.schema.json"));
    expect(
      macro({
        market_summary: "市場摘要",
        competitors: [{ name: "競品", note: "說明" }],
        swot: { strengths: ["a"], weaknesses: ["b"], opportunities: ["c"], threats: ["d"] },
        gaps: ["缺口"],
        report_path: "drafts/02a.md",
        owner_scale_goal: { annual_revenue_goal: 3000000, currency: "TWD" },
        battlefield_boundary: { geography: "台灣", channels: ["threads"] },
        excluded_segments: ["不喝咖啡者"],
        mental_gap: "缺少可比較產區的體驗盒",
      }),
    ).toBe(true);

    const positioning = ajv.compile(readSchema("positioning.schema.json"));
    expect(
      positioning({
        product_id: "prod_starter_box",
        primary_axis: "use_case",
        secondary_axis: "product_feature",
        positioning_statement: "把不同產區的精品咖啡整理成體驗盒。",
        target_segment: "在家手沖愛好者",
        anti_persona: "只想買即溶咖啡者",
        value_props: ["4 款單品豆"],
        proof_points: ["20g 單品豆"],
        cta_primary: "https://nordic-roast.example/box",
        report_path: "drafts/02b.md",
        proof_chain: [{ claim: "4 款單品豆", evidence: "產品規格" }],
        sku_structure: { entry: "prod_starter_box", subscription: "prod_subscription" },
        top_objections: [{ objection: "怕不新鮮", response: "標示烘焙日" }],
      }),
    ).toBe(true);

    const plan = ajv.compile(readSchema("campaign_plan.schema.json"));
    expect(
      plan({
        product_id: "prod_starter_box",
        primary_axis: "use_case",
        funnel_stages: ["Acquisition"],
        channels: [{ channel: "threads", scene: "滑到風味貼文時" }],
        assets: [{ type: "copy", channel: "threads" }],
        report_path: "drafts/03.md",
        landing_wireframe: [{ screen: 1, purpose: "承諾" }],
        hooks: ["想比較產區風味"],
        creative_brief: { channel: "threads", goal: "查看體驗盒" },
        distribution_schedule: [{ day: "D1", channel: "threads" }],
      }),
    ).toBe(true);

    const copy = ajv.compile(readSchema("copy_bundle.schema.json"));
    expect(
      copy({
        product_id: "prod_starter_box",
        carrier_type: "social_post",
        copy_items: [
          {
            item_id: "threads_01",
            channel: "threads",
            content_path: "drafts/copy_threads_01.md",
            carrier_type: "social_post",
          },
        ],
      }),
    ).toBe(true);
  });

  it("funnel_attribution schema：合法樣本通過；S7 主責關卡與缺必需欄位被拒絕", () => {
    const schema = readSchema("funnel_attribution.schema.json");
    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    const valid = {
      report_path: "drafts/07_funnel_attribution.md",
      period: { from: "2026-12-01", to: "2026-12-07" },
      funnel_metrics: {
        impressions: 12000,
        ctr: 0.021,
        bounce_3s: 0.42,
        scroll_depth: 0.58,
        add_to_cart: 120,
        checkout: 24,
      },
      breakpoints: [{ stage: "S3", metric: "ctr", note: "首屏承諾與切角不一致" }],
      primary_owner_stage: "S3",
      corrective_tickets: [{ owner_stage: "S3", action: "重寫切角與首屏承諾" }],
    };
    expect(validate(valid), JSON.stringify(validate.errors)).toBe(true);
    expect(schema.required).toEqual([
      "funnel_metrics",
      "breakpoints",
      "primary_owner_stage",
      "corrective_tickets",
    ]);
    expect(validate({ ...valid, primary_owner_stage: "S7" })).toBe(false);
    expect(validate({ ...valid, primary_owner_stage: "S0" })).toBe(false);
    for (const field of ["funnel_metrics", "breakpoints", "primary_owner_stage", "corrective_tickets"]) {
      const missing = { ...valid } as Record<string, unknown>;
      delete missing[field];
      expect(validate(missing), `missing ${field}`).toBe(false);
    }
    // 多頭別名不再被接受（單一標準契約）
    const aliases: Record<string, Record<string, unknown>> = {
      metrics: { ...valid, funnel_metrics: undefined, metrics: valid.funnel_metrics },
      owner_stage: { ...valid, primary_owner_stage: "S3", owner_stage: "S3" },
      anomalies: { ...valid, anomalies: valid.breakpoints },
      tickets: { ...valid, tickets: valid.corrective_tickets },
    };
    for (const [label, sample] of Object.entries(aliases)) {
      expect(validate(sample), `alias ${label}`).toBe(false);
    }
  });
});
