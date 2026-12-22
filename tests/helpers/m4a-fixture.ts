import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Workspace, initBrand, initTenant } from "../../core/tenant/workspace";

export interface DemoWorkspace {
  root: string;
  workspace: Workspace;
  tenantId: string;
  brandId: string;
  productId: string;
  cleanup: () => void;
}

export function createDemoWorkspace(prefix = "mkt-m4a-"): DemoWorkspace {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  initTenant({ slug: "demo-tenant", tenantsRoot: root });
  initBrand({ tenant: "demo-tenant", brand: "nordic-roast", tenantsRoot: root });
  const productId = "prod_demo";
  const product = {
    product_id: productId,
    product_name: "精品咖啡體驗盒",
    primary_axis: "pain_anxiety",
    secondary_axis: "use_case",
    positioning_statement: "用清楚步驟協助團隊檢查內容，並保留可核對證據。",
    target_segment: "需要整理內容流程的小型團隊。",
    anti_persona: "只想追求誇大承諾的對象。",
    value_props: ["步驟清楚", "可核對證據"],
    proof_points: ["提供抽樣檢查項目"],
    cta_primary: "https://nordic-roast.example/box",
    report_path: "drafts/02b_positioning.md",
    source: "fixture",
  };
  const brandDir = path.join(root, "demo-tenant", "brands", "nordic-roast");
  fs.writeFileSync(
    path.join(brandDir, "products", `${productId}.json`),
    `${JSON.stringify(product, null, 2)}\n`,
    "utf8",
  );
  const catalogPath = path.join(brandDir, "products", "catalog.json");
  if (fs.existsSync(catalogPath)) {
    const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8")) as Record<string, unknown>;
    catalog.products = [product];
    fs.writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`, "utf8");
  }
  const workspace = new Workspace(root, path.join(process.cwd(), "registry"));
  return {
    root,
    workspace,
    tenantId: "demo-tenant",
    brandId: "nordic-roast",
    productId,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}
