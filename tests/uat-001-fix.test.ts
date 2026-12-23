import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CampaignEngine } from "../core/engine/state-machine";
import { RunManager } from "../core/runtime/run-manager";
import { resolveModelAlias, type MktConfig } from "../core/runtime/agent-factory";
import { initBrand, initTenant } from "../core/tenant/workspace";
import { createUiApp } from "../ui/server";
import { createDemoWorkspace } from "./helpers/m4a-fixture";

const REGISTRY_DIR = path.join(process.cwd(), "registry");
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function tempTenantRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mkt-uat-fix-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function seedCatalogOnlyBrand(root: string): string {
  initTenant({ slug: "demo-tenant", tenantsRoot: root });
  initBrand({ tenant: "demo-tenant", brand: "nordic-roast", tenantsRoot: root });
  const brandDir = path.join(root, "demo-tenant", "brands", "nordic-roast");
  const catalogPath = path.join(brandDir, "products", "catalog.json");
  const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8")) as Record<string, unknown>;
  catalog.products = [
    {
      product_id: "prod_catalog_only",
      name: "Catalog Only Experience",
      description: "只存在於 catalog，尚未有定位檔的產品。",
    },
  ];
  fs.writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`, "utf8");
  return brandDir;
}

describe("UAT-001 fix: 品牌建立 API", () => {
  it("POST /api/tenants/:tenant/brands 建立標準骨架、重複 409、非法 slug 400", async () => {
    const fixture = createDemoWorkspace("mkt-brand-");
    cleanups.push(fixture.cleanup);
    const app = createUiApp({
      tenantsRoot: fixture.root,
      registryDir: REGISTRY_DIR,
      serveSpa: false,
    });

    const createRes = await app.request("/api/tenants/demo-tenant/brands", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        brand_id: "brand-two",
        name: "北歐第二品牌",
        base_url: "https://brand-two.example/",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    expect(created.ok).toBe(true);
    expect(created.brand_id).toBe("brand-two");
    expect(created.brand.name).toBe("北歐第二品牌");
    expect(created.brand.base_url).toBe("https://brand-two.example/");

    const brandDir = path.join(fixture.root, "demo-tenant", "brands", "brand-two");
    for (const rel of [
      "brand.yaml",
      "gate-rules.yaml",
      "design-tokens.json",
      "product-marketing.md",
      "strategy_weights.json",
      "products/catalog.json",
    ]) {
      expect(fs.existsSync(path.join(brandDir, rel))).toBe(true);
    }

    const duplicateRes = await app.request("/api/tenants/demo-tenant/brands", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brand_id: "brand-two" }),
    });
    expect(duplicateRes.status).toBe(409);

    const invalidRes = await app.request("/api/tenants/demo-tenant/brands", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brand_id: "../escape" }),
    });
    expect(invalidRes.status).toBe(400);
    expect(fs.existsSync(path.join(fixture.root, "demo-tenant", "brands", "escape"))).toBe(false);
  });
});

describe("UAT-001 fix: createCampaign 產品定位與回滾", () => {
  it("無 products/{id}.json 但從頭開案可成功，並記錄 selected_product_id 與快照", async () => {
    const root = tempTenantRoot();
    seedCatalogOnlyBrand(root);
    const engine = new CampaignEngine({
      tenantsRoot: root,
      registryDir: REGISTRY_DIR,
      recordToCatalog: false,
    });
    const created = await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      productId: "prod_catalog_only",
      campaignId: "camp-catalog-only",
      name: "春季 Catalog 專案",
      note: "尚未有基準定位檔，先從頭開案",
    });
    expect(created.state.product_id).toBe("prod_catalog_only");
    expect(created.state.selected_product_id).toBe("prod_catalog_only");
    expect(created.state.name).toBe("春季 Catalog 專案");
    expect(created.state.note).toBe("尚未有基準定位檔，先從頭開案");
    expect(created.state.seed_contracts.some((c) => c.name === "positioning@v1")).toBe(false);
    expect(fs.existsSync(path.join(created.campaignDir, "inputs", "products", "selected_product.json"))).toBe(true);

    const app = createUiApp({
      tenantsRoot: root,
      registryDir: REGISTRY_DIR,
      serveSpa: false,
    });
    const listRes = await app.request("/api/campaigns?tenant=demo-tenant&brand=nordic-roast");
    expect(listRes.status).toBe(200);
    const list = await listRes.json();
    const row = list.campaigns.find((c: { campaign_id: string }) => c.campaign_id === "camp-catalog-only");
    expect(row?.name).toBe("春季 Catalog 專案");
    expect(row?.note).toBe("尚未有基準定位檔，先從頭開案");
  });

  it("跳過上游且缺定位檔回結構化 400、不洩漏絕對路徑、不殘留空殼目錄", async () => {
    const root = tempTenantRoot();
    seedCatalogOnlyBrand(root);
    const engine = new CampaignEngine({
      tenantsRoot: root,
      registryDir: REGISTRY_DIR,
      recordToCatalog: false,
    });
    const campaignId = "camp-needs-positioning";
    let caught: (Error & { statusCode?: number; code?: string }) | undefined;
    try {
      await engine.createCampaign({
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        mode: "pro",
        fromStage: "S2_STRATEGY",
        productId: "prod_catalog_only",
        campaignId,
      });
    } catch (error) {
      caught = error as Error & { statusCode?: number; code?: string };
    }
    expect(caught).toBeDefined();
    expect(caught?.statusCode).toBe(400);
    expect(caught?.code).toBe("PRODUCT_POSITIONING_REQUIRED");
    expect(caught?.message).not.toContain(root);
    expect(caught?.message).not.toContain(os.tmpdir());
    expect(caught?.message).not.toMatch(/\/Users\/|\/tmp\/|\/var\//);
    expect(
      fs.existsSync(path.join(root, "demo-tenant", "campaigns", "nordic-roast", campaignId)),
    ).toBe(false);
  });

  it("POST /api/campaigns/launch 跳過上游缺定位檔回 400，訊息不含絕對路徑且不留空殼", async () => {
    const root = tempTenantRoot();
    seedCatalogOnlyBrand(root);
    const app = createUiApp({
      tenantsRoot: root,
      registryDir: REGISTRY_DIR,
      serveSpa: false,
    });
    const campaignId = "camp-api-needs-positioning";
    const res = await app.request("/api/campaigns/launch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        mode: "pro",
        fromStage: "S2_STRATEGY",
        productId: "prod_catalog_only",
        campaignId,
      }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("PRODUCT_POSITIONING_REQUIRED");
    expect(body.error).not.toContain(root);
    expect(body.error).not.toMatch(/\/Users\/|\/tmp\/|\/var\//);
    expect(
      fs.existsSync(path.join(root, "demo-tenant", "campaigns", "nordic-roast", campaignId)),
    ).toBe(false);
  });

  it("POST /api/campaigns/launch 接收並持久化 name／note，GET /api/campaigns 可讀", async () => {
    const root = tempTenantRoot();
    seedCatalogOnlyBrand(root);
    const engine = new CampaignEngine({
      tenantsRoot: root,
      registryDir: REGISTRY_DIR,
      recordToCatalog: false,
    });
    const runManager = new RunManager({
      tenantsRoot: root,
      registryDir: REGISTRY_DIR,
      engineFactory: () =>
        ({
          resumeCampaign: async () => ({}),
        }) as unknown as CampaignEngine,
    });
    const app = createUiApp({
      tenantsRoot: root,
      registryDir: REGISTRY_DIR,
      engine,
      runManager,
      serveSpa: false,
    });
    const res = await app.request("/api/campaigns/launch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        mode: "pro",
        productId: "prod_catalog_only",
        campaignId: "camp-api-name",
        name: "API 命名專案",
        note: "API 備註內容",
      }),
    });
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.name).toBe("API 命名專案");
    expect(body.note).toBe("API 備註內容");

    const listRes = await app.request("/api/campaigns?tenant=demo-tenant&brand=nordic-roast");
    const list = await listRes.json();
    const row = list.campaigns.find((c: { campaign_id: string }) => c.campaign_id === "camp-api-name");
    expect(row?.name).toBe("API 命名專案");
    expect(row?.note).toBe("API 備註內容");
    const state = JSON.parse(
      fs.readFileSync(
        path.join(root, "demo-tenant", "campaigns", "nordic-roast", "camp-api-name", "campaign_state.json"),
        "utf8",
      ),
    ) as { name?: string; note?: string };
    expect(state.name).toBe("API 命名專案");
    expect(state.note).toBe("API 備註內容");
  });
});

describe("UAT-001 fix: resolveModelAlias 雙向相容回退", () => {
  const aliases = {
    balanced: { provider: "deepseek", model: "model-balanced" },
    "fast-json": { provider: "deepseek", model: "model-fast" },
    "vlm-qa": { provider: "deepseek", model: "model-vision" },
  };

  it("balanced ↔ general-balanced", () => {
    const cfg: MktConfig = { model_aliases: aliases };
    expect(resolveModelAlias("balanced", cfg).id).toBe("model-balanced");
    expect(resolveModelAlias("general-balanced", cfg).id).toBe("model-balanced");

    const reverse: MktConfig = {
      model_aliases: { "general-balanced": { provider: "deepseek", model: "model-general" } },
    };
    expect(resolveModelAlias("balanced", reverse).id).toBe("model-general");
  });

  it("fast-cheap ↔ fast-json、vision-qa ↔ vlm-qa", () => {
    const cfg: MktConfig = { model_aliases: aliases };
    expect(resolveModelAlias("fast-cheap", cfg).id).toBe("model-fast");
    expect(resolveModelAlias("fast-json", cfg).id).toBe("model-fast");
    expect(resolveModelAlias("vision-qa", cfg).id).toBe("model-vision");
    expect(resolveModelAlias("vlm-qa", cfg).id).toBe("model-vision");

    const reverse: MktConfig = {
      model_aliases: { "fast-cheap": { provider: "deepseek", model: "model-cheap" } },
    };
    expect(resolveModelAlias("fast-json", reverse).id).toBe("model-cheap");
  });

  it("creative-copy ↔ balanced ↔ general-balanced 與 default 最後回退", () => {
    const cfg: MktConfig = { model_aliases: aliases };
    expect(resolveModelAlias("creative-copy", cfg).id).toBe("model-balanced");
    expect(resolveModelAlias("creative-copy", { model_aliases: { "general-balanced": { provider: "deepseek", model: "model-general" } } }).id).toBe("model-general");
    expect(
      resolveModelAlias("unknown-alias", {
        defaults: { model_alias: "balanced" },
        model_aliases: aliases,
      }).id,
    ).toBe("model-balanced");
  });
});
