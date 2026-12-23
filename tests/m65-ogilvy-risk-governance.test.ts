import fs from "node:fs";
import path from "node:path";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { parse as parseYaml } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { buildBrandNonNegotiables } from "../core/engine/shared";
import { runDeterministicGate } from "../core/gates/deterministic-gate";
import { createUiApp } from "../ui/server";
import { makeTempTenantsCopy, repoRoot } from "./helpers/test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function readJson(rel: string): any {
  return JSON.parse(fs.readFileSync(path.join(repoRoot(), rel), "utf8"));
}

function readText(rel: string): string {
  return fs.readFileSync(path.join(repoRoot(), rel), "utf8");
}

describe("M6.5 模組 1：risk_appetite 與 buildBrandNonNegotiables", () => {
  const rules = { banned_words: ["保證"], zero_tolerance_terms: ["舊包裝名"] };

  it("safe / bold / wild 產生不同尺度，且 bold / wild 不再含舊手銬句", () => {
    const safe = buildBrandNonNegotiables(
      { brand_id: "nordic-roast", name: "Nordic Roast", risk_appetite: "safe" },
      rules,
    );
    const bold = buildBrandNonNegotiables(
      { brand_id: "nordic-roast", name: "Nordic Roast", risk_appetite: "bold" },
      rules,
    );
    const wild = buildBrandNonNegotiables(
      { brand_id: "nordic-roast", name: "Nordic Roast", risk_appetite: "wild" },
      rules,
    );
    const missing = buildBrandNonNegotiables(
      { brand_id: "nordic-roast", name: "Nordic Roast" },
      rules,
    );
    expect(safe).toContain("穩健保守");
    expect(bold).toContain("進攻破圈");
    expect(wild).toContain("破格高張力");
    expect(bold).toContain("Cost of Inaction");
    expect(bold).toContain("Puffery");
    expect(wild).toContain("L1 法定硬死線");
    for (const text of [safe, bold, wild, missing]) {
      expect(text).toContain("L1 法定硬死線");
      expect(text).toContain("語言：台灣繁體中文。");
    }
    expect(bold).not.toContain("不用誇飾、驚嘆號或恐嚇行銷");
    expect(wild).not.toContain("不用誇飾、驚嘆號或恐嚇行銷");
    expect(missing).toContain("進攻破圈");
  });

  it("channel_limits 存在時會注入 Layer 2 品牌不可妥協清單（Gate 1A 前置揭露）", () => {
    const text = buildBrandNonNegotiables(
      { brand_id: "nordic-roast", name: "Nordic Roast", risk_appetite: "bold" },
      {
        ...rules,
        channel_limits: {
          linkedin: { min: 150, max: 300 },
          threads: { max: 500 },
          newsletter: { min: 400 },
        },
      },
    );
    expect(text).toContain("各渠道字數上限（Gate 1A 嚴格檢查）：");
    expect(text).toContain("linkedin 150–300 字");
    expect(text).toContain("threads 最多 500 字");
    expect(text).toContain("newsletter 至少 400 字");
  });
});

describe("M6.5 模組 2：Gate 1A L1 BLOCK vs L3 WARN", () => {
  const baseRules: any = {
    banned_words: ["保證"],
    zero_tolerance_terms: ["舊包裝名"],
    soft_style_terms: ["高CP值"],
    tone: {
      exclamation: { patterns: ["！"], severity: "BLOCK" },
      superlatives: { patterns: ["最強"], severity: "BLOCK", hard_law: true },
    },
  };
  const brandBase: any = { brand_id: "nordic-roast", name: "Nordic Roast" };

  it("soft_style_terms 一律 WARN，不擋稿", async () => {
    const result = await runDeterministicGate({
      rules: baseRules,
      brand: brandBase,
      documents: [{ path: "drafts/test.md", content: "這款高CP值，適合日常沖煮。" }],
    });
    expect(result.blockingCount).toBe(0);
    expect(result.checks.some((c) => c.id === "soft_style_term" && c.severity === "WARN")).toBe(true);
    expect(result.checks.some((c) => c.id === "soft_style_term" && c.severity === "BLOCK")).toBe(false);
  });

  it("risk_appetite=wild 時非 hard_law 的 tone 降為 WARN，但 L1 banner/zero tolerance 仍 BLOCK", async () => {
    const wild = { ...brandBase, risk_appetite: "wild" as const };
    const tone = await runDeterministicGate({
      rules: baseRules,
      brand: wild,
      documents: [{ path: "drafts/test.md", content: "這杯真的太棒了！" }],
    });
    expect(tone.blockingCount).toBe(0);
    const toneCheck = tone.checks.find((c) => c.id === "tone_exclamation");
    expect(toneCheck?.severity).toBe("WARN");

    const l1 = await runDeterministicGate({
      rules: baseRules,
      brand: wild,
      documents: [{ path: "drafts/test.md", content: "保證有效，舊包裝名。" }],
    });
    expect(l1.verdict).toBe("BLOCK");
    expect(l1.checks.some((c) => c.id === "banned_word" && c.severity === "BLOCK")).toBe(true);
    expect(l1.checks.some((c) => c.id === "zero_tolerance_term" && c.severity === "BLOCK")).toBe(true);
  });

  it("safe 或未設定維持原 BLOCK；hard_law=true 在 wild 仍 BLOCK", async () => {
    for (const brand of [brandBase, { ...brandBase, risk_appetite: "safe" as const }]) {
      const result = await runDeterministicGate({
        rules: baseRules,
        brand,
        documents: [{ path: "drafts/test.md", content: "這杯真的太棒了！" }],
      });
      expect(result.verdict).toBe("BLOCK");
      expect(result.checks.find((c) => c.id === "tone_exclamation")?.severity).toBe("BLOCK");
    }
    const hardLaw = await runDeterministicGate({
      rules: baseRules,
      brand: { ...brandBase, risk_appetite: "wild" as const },
      documents: [{ path: "drafts/test.md", content: "最強體驗。" }],
    });
    expect(hardLaw.verdict).toBe("BLOCK");
    expect(hardLaw.checks.find((c) => c.id === "tone_superlatives")?.severity).toBe("BLOCK");
  });
});

describe("M6.5 模組 3：copy_bundle spice_tier / variant_group", () => {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(readJson("registry/schemas/copy_bundle.schema.json"));
  const base = {
    product_id: "prod_starter_box",
    copy_items: [
      {
        item_id: "hero_safe",
        channel: "threads",
        content_path: "drafts/copy_hero_safe.md",
        carrier_type: "social_post",
        spice_tier: "safe",
        variant_group: "hero_post",
      },
    ],
  };

  it("接受 safe / bold / wild 與 variant_group，拒絕無效 spice_tier", () => {
    for (const spice_tier of ["safe", "bold", "wild"]) {
      expect(
        validate({
          ...base,
          copy_items: [{ ...base.copy_items[0], spice_tier }],
        }),
      ).toBe(true);
    }
    expect(
      validate({
        ...base,
        copy_items: [{ ...base.copy_items[0], spice_tier: "nuclear" }],
      }),
    ).toBe(false);
  });
});

describe("M6.5 模組 1/2 API：risk_appetite 與 soft_style_terms 讀寫", () => {
  it("PUT subject 可寫入 risk_appetite、非法值 400；PUT redlines 可寫入 soft_style_terms", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const app = createUiApp({
      tenantsRoot: temp.tenantsRoot,
      registryDir: path.join(repoRoot(), "registry"),
      serveSpa: false,
    });
    const getBrand = async () => {
      const res = await app.request("/api/brands/demo-tenant/nordic-roast");
      expect(res.status).toBe(200);
      return (await res.json()) as any;
    };
    const before = await getBrand();
    const brandSha = before.brand.sha256 as string;

    const putSubject = await app.request("/api/brands/demo-tenant/nordic-roast/subject", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ risk_appetite: "wild", expected_sha256: brandSha }),
    });
    expect(putSubject.status).toBe(200);
    const subjectBody = (await putSubject.json()) as any;
    expect(subjectBody.brand.risk_appetite).toBe("wild");
    const brandYaml = parseYaml(
      fs.readFileSync(
        path.join(temp.tenantsRoot, "demo-tenant", "brands", "nordic-roast", "brand.yaml"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(brandYaml.risk_appetite).toBe("wild");

    const bad = await app.request("/api/brands/demo-tenant/nordic-roast/subject", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ risk_appetite: "extreme" }),
    });
    expect(bad.status).toBe(400);

    const afterSubject = await getBrand();
    const redlines = await app.request("/api/brands/demo-tenant/nordic-roast/redlines", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        soft_style_terms: ["高CP值", "超划算"],
        expected_sha256: afterSubject.brand.sha256,
      }),
    });
    expect(redlines.status).toBe(200);
    const afterRedlines = await getBrand();
    expect(afterRedlines.brand.gate_rules?.soft_style_terms).toEqual(["高CP值", "超划算"]);
  });
});

describe("M6.5 模組 3/4：Overlay 與 Pipeline 三辣度條款", () => {
  const docs = [
    "registry/roles/copywriter/overlay.md",
    "registry/roles/reviewers/copy-auditor/overlay.md",
    "registry/pipelines/full-launch.yaml",
    "registry/pipelines/quick-campaign.yaml",
  ];

  it("四個文件皆包含一題三辣度、Safe / Bold / Wild、Puffery 與 L1 硬死線", () => {
    for (const rel of docs) {
      const text = readText(rel);
      expect(text, rel).toContain("一題三辣度");
      expect(text, rel).toContain("Safe / Bold / Wild");
      expect(text, rel).toContain("Puffery");
      expect(text, rel).toContain("L1");
    }
  });
});
