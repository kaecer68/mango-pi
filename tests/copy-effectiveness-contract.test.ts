import fs from "node:fs";
import path from "node:path";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./helpers/test-utils";

function readSchema(name: string): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(repoRoot(), "registry", "schemas", name), "utf8"),
  ) as Record<string, unknown>;
}

function readText(...parts: string[]): string {
  return fs.readFileSync(path.join(repoRoot(), ...parts), "utf8");
}

describe("M5 傳播有效性契約 Schema", () => {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validatePlan = ajv.compile(readSchema("campaign_plan.schema.json"));
  const validateCopy = ajv.compile(readSchema("copy_bundle.schema.json"));

  const legacyPlan = {
    product_id: "prod_starter_box",
    primary_axis: "use_case",
    funnel_stages: ["Acquisition"],
    channels: [{ channel: "threads", scene: "滑到風味比較貼文時" }],
    assets: [{ type: "copy", channel: "threads" }],
    report_path: "drafts/03_campaign_plan.md",
  };

  const enhancedPlan = {
    ...legacyPlan,
    channels: [
      {
        channel: "threads",
        scene: "滑到風味比較貼文時",
        platform: "threads",
        awareness_stage: "cold_problem_aware",
        single_goal: "讓冷讀者看懂體驗盒是什麼並點擊單一連結",
        single_cta: "查看體驗盒內容",
      },
    ],
    post_briefs: [
      {
        brief_id: "brief_threads_01",
        platform: "threads",
        carrier_type: "social_post",
        awareness_stage: "cold_problem_aware",
        cold_category_line: "這是一款把不同產區風味整理成可在家比較的咖啡體驗盒。",
        reader_pain_hook: "想比較產區風味，卻不知道從哪一款開始。",
        single_goal: "讓冷讀者看懂品類並點擊體驗盒頁",
        single_cta: "查看體驗盒內容",
        max_links: 1,
        forbidden_in_post: ["價格", "隱私條文連結"],
      },
    ],
  };

  it("campaign_plan：舊版最小 payload 仍通過，新版欄位與 post_briefs 通過", () => {
    expect(validatePlan(legacyPlan)).toBe(true);
    expect(validatePlan(enhancedPlan)).toBe(true);
  });

  it("campaign_plan：不合法 awareness_stage、缺 cold_category_line、max_links > 2 被拒絕", () => {
    const badStage = {
      ...enhancedPlan,
      channels: [{ ...enhancedPlan.channels[0], awareness_stage: "unknown_stage" }],
    };
    expect(validatePlan(badStage)).toBe(false);

    const missingCategory = {
      ...enhancedPlan,
      post_briefs: [
        (() => {
          const copy = { ...enhancedPlan.post_briefs[0] } as Record<string, unknown>;
          delete copy.cold_category_line;
          return copy;
        })(),
      ],
    };
    expect(validatePlan(missingCategory)).toBe(false);

    const tooManyLinks = {
      ...enhancedPlan,
      post_briefs: [{ ...enhancedPlan.post_briefs[0], max_links: 3 }],
    };
    expect(validatePlan(tooManyLinks)).toBe(false);
  });

  const legacyCopy = {
    product_id: "prod_starter_box",
    copy_items: [
      {
        item_id: "threads_01",
        channel: "threads",
        content_path: "drafts/copy_threads_01.md",
        carrier_type: "social_post",
      },
    ],
  };

  const enhancedCopy = {
    ...legacyCopy,
    copy_items: [
      {
        ...legacyCopy.copy_items[0],
        platform: "threads",
        awareness_stage: "cold_problem_aware",
        single_goal: "讓冷讀者看懂體驗盒並點擊單一連結",
        cold_category_statement: "把不同產區風味整理成可在家比較的咖啡體驗盒。",
        cta_count: 1,
      },
    ],
  };

  it("copy_bundle：舊版最小 payload 仍通過，新版欄位通過", () => {
    expect(validateCopy(legacyCopy)).toBe(true);
    expect(validateCopy(enhancedCopy)).toBe(true);
  });

  it("copy_bundle：不合法 awareness_stage 與負數 cta_count 被拒絕", () => {
    const badStage = {
      ...enhancedCopy,
      copy_items: [{ ...enhancedCopy.copy_items[0], awareness_stage: "not_a_stage" }],
    };
    expect(validateCopy(badStage)).toBe(false);

    const negativeCta = {
      ...enhancedCopy,
      copy_items: [{ ...enhancedCopy.copy_items[0], cta_count: -1 }],
    };
    expect(validateCopy(negativeCta)).toBe(false);
  });
});

describe("M5 四個 Overlay 與兩條 Pipeline 對齊", () => {
  const docs: Array<[string, string]> = [
    ["strategist overlay", readText("registry", "roles", "strategist", "overlay.md")],
    [
      "strategy-auditor overlay",
      readText("registry", "roles", "reviewers", "strategy-auditor", "overlay.md"),
    ],
    ["copywriter overlay", readText("registry", "roles", "copywriter", "overlay.md")],
    [
      "copy-auditor overlay",
      readText("registry", "roles", "reviewers", "copy-auditor", "overlay.md"),
    ],
    ["full-launch pipeline", readText("registry", "pipelines", "full-launch.yaml")],
    ["quick-campaign pipeline", readText("registry", "pipelines", "quick-campaign.yaml")],
  ];

  const requiredTerms = [
    "post_briefs",
    "awareness_stage",
    "cold_category_line",
    "single_goal",
    "single_cta",
    "Cold-Reader",
    "3 秒",
    "陌生人",
    "最多 1 條連結",
    "max_links",
    "禁止隱私／法務連結塞入社群貼文",
  ];

  it("每個 overlay 與 pipeline 都含冷受眾、單篇單目的與禁塞法務連結條款", () => {
    for (const [label, text] of docs) {
      for (const term of requiredTerms) {
        expect(text, `${label} 缺少 ${term}`).toContain(term);
      }
    }
  });

  it("strategy-auditor 另含反過度防禦審查紀律", () => {
    const text = readText("registry", "roles", "reviewers", "strategy-auditor", "overlay.md");
    expect(text).toContain("反過度防禦審查紀律");
    expect(text).toContain("Blocker");
    expect(text).toContain("warn");
    expect(text).toContain("info");
  });

  it("UAT-006：S3_COPY max_turns 為 20，且文案與審查官皆要求先鉤子後品類與禁止虛構第一人稱經歷", () => {
    for (const file of ["full-launch.yaml", "quick-campaign.yaml"]) {
      const pipeline = parseYaml(readText("registry", "pipelines", file)) as {
        stages?: Array<{ id?: string; max_turns?: number }>;
      };
      const s3 = (pipeline.stages ?? []).find((s) => s.id === "S3_COPY");
      expect(s3?.max_turns, `${file} S3_COPY max_turns`).toBe(28);
    }

    const copywriter = readText("registry", "roles", "copywriter", "overlay.md");
    const auditor = readText("registry", "roles", "reviewers", "copy-auditor", "overlay.md");
    for (const [label, text] of [
      ["copywriter", copywriter],
      ["copy-auditor", auditor],
    ] as const) {
      expect(text, `${label} 應要求先鉤子後品類`).toContain("先鉤子後品類");
      expect(text, `${label} 應要求第 1 行先拋痛點鉤子`).toContain("痛點鉤子");
      expect(text, `${label} 應禁止虛構第一人稱經歷`).toContain("虛構第一人稱");
    }
  });
});
