import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { defaultMangoPiDir } from "../runtime/agent-factory";
import type { RiskAppetite } from "../../shared/types";

export type { RiskAppetite };

export interface BudgetConfig {
  max_turns?: number;
  max_tokens?: number;
  max_cost_usd?: number;
}

export interface TenantConfig {
  tenant_id: string;
  name?: string;
  credential_namespace: string;
  loops_enabled?: boolean;
  compliance_level?: string;
  default_budget?: BudgetConfig;
  allowed_adapters?: string[];
  allowed_models?: string[];
  [key: string]: unknown;
}

export interface EntityRules {
  organization_name?: string;
  alternate_name?: string;
  display_name?: string;
  disambiguated_name?: string;
  zero_tolerance_terms?: string[];
  forbidden_same_as?: string[];
  homepage_banned_words?: string[];
  [key: string]: unknown;
}

export interface BrandConfig {
  brand_id: string;
  tenant_id?: string;
  name: string;
  display_name?: string;
  domain?: string;
  base_url?: string;
  compliance_level?: string;
  risk_appetite?: RiskAppetite;
  planned_urls?: string[];
  public_contacts?: string[];
  entity_rules?: EntityRules;
  primary_cta?: string;
  secondary_cta?: string;
  [key: string]: unknown;
}

export interface GateRules {
  version?: number;
  brand_id?: string;
  source?: string;
  negation_exemption?: {
    enabled?: boolean;
    window?: number;
    words?: string[];
  };
  banned_words?: string[];
  additional_blocked_patterns?: string[];
  zero_tolerance_terms?: string[];
  undecided_claims?: Array<{ pattern?: string; severity?: string }>;
  tone?: Record<
    string,
    {
      pattern?: string;
      patterns?: string[];
      severity?: "BLOCK" | "WARN" | "INFO";
      hard_law?: boolean;
    }
  >;
  soft_style_terms?: string[];
  blocked_channels?: string[];
  channel_limits?: Record<string, { min?: number; max?: number }>;
  hashtag_limit?: number;
  cta?: {
    primary?: string;
    secondary?: string;
    forbidden_primary?: string[];
  };
  entity_rules?: EntityRules;
  [key: string]: unknown;
}

export class WorkspaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceError";
  }
}

export function defaultTenantsRoot(): string {
  return path.resolve(defaultMangoPiDir(), "..", "tenants");
}

export function defaultRegistryDir(): string {
  return path.join(defaultMangoPiDir(), "registry");
}

function readYamlFile<T>(filePath: string, label: string): T {
  if (!fs.existsSync(filePath)) {
    throw new WorkspaceError(`找不到${label}：${filePath}`);
  }
  const parsed = parseYaml(fs.readFileSync(filePath, "utf8"));
  if (!parsed || typeof parsed !== "object") {
    throw new WorkspaceError(`${label}格式錯誤：${filePath}`);
  }
  return parsed as T;
}

function validateSlug(value: string, label: string): string {
  const slug = value.trim();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    throw new WorkspaceError(`${label} 只允許小寫英數字與連字號：${value}`);
  }
  return slug;
}

export class Workspace {
  readonly tenantsRoot: string;
  readonly registryDir: string;

  constructor(tenantsRoot: string = defaultTenantsRoot(), registryDir: string = defaultRegistryDir()) {
    this.tenantsRoot = path.resolve(tenantsRoot);
    this.registryDir = path.resolve(registryDir);
  }

  tenantDir(tenantId: string): string {
    return path.join(this.tenantsRoot, tenantId);
  }

  brandDir(tenantId: string, brandId: string): string {
    return path.join(this.tenantDir(tenantId), "brands", brandId);
  }

  listTenantIds(): string[] {
    if (!fs.existsSync(this.tenantsRoot)) return [];
    return fs
      .readdirSync(this.tenantsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(this.tenantsRoot, entry.name, "tenant.yaml")))
      .map((entry) => entry.name)
      .sort();
  }

  listBrands(tenantId: string): string[] {
    const dir = path.join(this.tenantDir(tenantId), "brands");
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, "brand.yaml")))
      .map((entry) => entry.name)
      .sort();
  }

  loadTenant(tenantId: string): TenantConfig {
    const file = path.join(this.tenantDir(tenantId), "tenant.yaml");
    const cfg = readYamlFile<TenantConfig>(file, "租戶設定 tenant.yaml");
    if (!cfg.tenant_id) {
      throw new WorkspaceError(`tenant.yaml 缺少 tenant_id：${file}`);
    }
    if (!cfg.credential_namespace) {
      throw new WorkspaceError(`tenant.yaml 缺少 credential_namespace：${file}`);
    }
    return cfg;
  }

  loadBrand(tenantId: string, brandId: string): BrandConfig {
    const file = path.join(this.brandDir(tenantId, brandId), "brand.yaml");
    const cfg = readYamlFile<BrandConfig>(file, "品牌設定 brand.yaml");
    if (!cfg.brand_id) {
      throw new WorkspaceError(`brand.yaml 缺少 brand_id：${file}`);
    }
    return cfg;
  }

  loadGateRules(tenantId: string, brandId: string): GateRules {
    const file = path.join(this.brandDir(tenantId, brandId), "gate-rules.yaml");
    return readYamlFile<GateRules>(file, "Gate 規則 gate-rules.yaml");
  }

  loadDesignTokens(tenantId: string, brandId: string): Record<string, unknown> {
    const file = path.join(this.brandDir(tenantId, brandId), "design-tokens.json");
    if (!fs.existsSync(file)) {
      throw new WorkspaceError(`找不到 design-tokens.json：${file}`);
    }
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  }

  loadStrategyWeights(tenantId: string, brandId: string): Record<string, unknown> | null {
    const file = path.join(this.brandDir(tenantId, brandId), "strategy_weights.json");
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  }

  loadProductMarketing(tenantId: string, brandId: string): string {
    const file = path.join(this.brandDir(tenantId, brandId), "product-marketing.md");
    if (!fs.existsSync(file)) {
      throw new WorkspaceError(`找不到 product-marketing.md：${file}`);
    }
    return fs.readFileSync(file, "utf8");
  }

  loadProductSnapshot<T = Record<string, unknown>>(tenantId: string, brandId: string, productId: string): T {
    const file = path.join(this.brandDir(tenantId, brandId), "products", `${productId}.json`);
    if (!fs.existsSync(file)) {
      throw new WorkspaceError(`找不到產品快照：${file}`);
    }
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  }

  loadCatalog<T = Record<string, unknown>>(tenantId: string, brandId: string): T | null {
    const file = path.join(this.brandDir(tenantId, brandId), "products", "catalog.json");
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  }

  getStatus(tenantId: string): Record<string, unknown> {
    const tenant = this.loadTenant(tenantId);
    const brands = this.listBrands(tenantId).map((brandId) => {
      const brand = this.loadBrand(tenantId, brandId);
      const campaignsDir = path.join(this.tenantDir(tenantId), "campaigns", brandId);
      const tasksDir = path.join(this.tenantDir(tenantId), "tasks", brandId);
      const countDirs = (dir: string): number => {
        if (!fs.existsSync(dir)) return 0;
        return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
      };
      const productsDir = path.join(this.brandDir(tenantId, brandId), "products");
      const products = fs.existsSync(productsDir)
        ? fs
            .readdirSync(productsDir)
            .filter((f) => f.endsWith(".json") && f !== "catalog.json")
            .map((f) => f.replace(/\.json$/, ""))
        : [];
      return {
        brand_id: brandId,
        name: brand.name,
        compliance_level: brand.compliance_level,
        planned_urls: brand.planned_urls?.length ?? 0,
        public_contacts: brand.public_contacts?.length ?? 0,
        products,
        campaigns: countDirs(campaignsDir),
        tasks: countDirs(tasksDir),
      };
    });
    return {
      tenant_id: tenant.tenant_id,
      name: tenant.name,
      credential_namespace: tenant.credential_namespace,
      loops_enabled: tenant.loops_enabled,
      default_budget: tenant.default_budget,
      tenants_root: this.tenantsRoot,
      brands,
    };
  }
}

export interface InitTenantOptions {
  slug: string;
  tenantsRoot?: string;
  overwrite?: boolean;
}

export function initTenant(options: InitTenantOptions): { tenantDir: string; tenantFile: string } {
  const slug = validateSlug(options.slug, "tenant");
  const root = path.resolve(options.tenantsRoot ?? defaultTenantsRoot());
  const tenantDir = path.join(root, slug);
  const tenantFile = path.join(tenantDir, "tenant.yaml");
  if (fs.existsSync(tenantFile) && !options.overwrite) {
    throw new WorkspaceError(`租戶已存在：${tenantDir}`);
  }
  const credentialNamespace = `TENANT_${slug.toUpperCase().replace(/-/g, "_")}`;
  const content = `tenant_id: ${slug}
name: ${slug}
credential_namespace: ${credentialNamespace}
loops_enabled: false
compliance_level: standard
allowed_adapters:
  - probe
  - export-pack
default_budget:
  max_turns: 8
  max_tokens: 150000
  max_cost_usd: 0.50
notes: 外部服務憑證只允許讀取 ${credentialNamespace}_ 前綴。
`;
  fs.mkdirSync(tenantDir, { recursive: true });
  fs.writeFileSync(tenantFile, content, "utf8");
  for (const dir of [
    "brands",
    "campaigns",
    "tasks",
    "loops",
    "handoffs",
    "skills",
    "assets/inbox",
    "assets/approved",
    "assets/archive",
  ]) {
    fs.mkdirSync(path.join(tenantDir, dir), { recursive: true });
  }
  return { tenantDir, tenantFile };
}

export interface InitBrandOptions {
  tenant: string;
  brand: string;
  tenantsRoot?: string;
  overwrite?: boolean;
}

export function initBrand(options: InitBrandOptions): { brandDir: string; created: string[] } {
  const tenantId = validateSlug(options.tenant, "tenant");
  const brandId = validateSlug(options.brand, "brand");
  const root = path.resolve(options.tenantsRoot ?? defaultTenantsRoot());
  const tenantDir = path.join(root, tenantId);
  if (!fs.existsSync(path.join(tenantDir, "tenant.yaml"))) {
    throw new WorkspaceError(`找不到租戶：${tenantId}（先執行 mkt tenant init）`);
  }
  const brandDir = path.join(tenantDir, "brands", brandId);
  const brandFile = path.join(brandDir, "brand.yaml");
  if (fs.existsSync(brandFile) && !options.overwrite) {
    throw new WorkspaceError(`品牌已存在：${brandDir}`);
  }
  const created: string[] = [];
  fs.mkdirSync(path.join(brandDir, "products"), { recursive: true });

  const brandYaml = `tenant_id: ${tenantId}
brand_id: ${brandId}
name: ${brandId}
display_name: ${brandId}
domain: ${brandId}.example.com
base_url: https://${brandId}.example.com/
compliance_level: standard
planned_urls:
  - https://${brandId}.example.com/
public_contacts: []
entity_rules:
  organization_name: ${brandId}
  alternate_name: ${brandId}
  zero_tolerance_terms: []
primary_cta: https://${brandId}.example.com/
status: draft-needs-verification
`;
  fs.writeFileSync(brandFile, brandYaml, "utf8");
  created.push(brandFile);

  const productMarketing = `# Product Marketing Context — ${brandId}

**Document version:** v0.1-draft（由 mkt brand init 建立，需核實）
**Last updated:** ${new Date().toISOString().slice(0, 10)}

> 這份檔案是 agent 的背景輸入，不是對外成品。標「需核實」的內容在對外使用前必須回產品 repo 查證。

## Product Overview
- One-liner：待補（需核實）
- Product category：待補（需核實）

## Target Audience
- 主要受眾：待補（需核實）
- 不是誰：待補

## Problems
1. 待補（需核實）

## What it does
- 待補（需核實）

## Plans / Pricing
- 現行方案與價格：待補（需核實，不得自行編造）

## CTA
- 主 CTA：待補

## Proof Points
- 尚無可對外列名證據（不得編造案例或成效）

## Words to avoid
- 保證、第一名、立即見效、100%、絕對（通用）

## Sources
- 待補
`;
  const pmFile = path.join(brandDir, "product-marketing.md");
  fs.writeFileSync(pmFile, productMarketing, "utf8");
  created.push(pmFile);

  const designTokens = {
    brand_name: brandId,
    brand_domain: `${brandId}.example.com`,
    theme: {
      bg: "#ffffff",
      surface: "#f7f7f7",
      fg: "#111111",
      muted: "#666666",
      accent: "#0f766e",
      accent_fg: "#ffffff",
      font: "system-ui, sans-serif",
    },
    fonts: [{ family: "system-ui", license_type: "client_owned", commercial_cleared: false }],
    logo: { path: "", license_type: "client_owned", commercial_cleared: false },
    license_type: "client_owned",
    commercial_cleared: false,
  };
  const dtFile = path.join(brandDir, "design-tokens.json");
  fs.writeFileSync(dtFile, JSON.stringify(designTokens, null, 2) + "\n", "utf8");
  created.push(dtFile);

  const gateRules = `version: 1
brand_id: ${brandId}
negation_exemption:
  enabled: true
  window: 15
  words: [不, 沒, 非, 無, 不會, 沒有, 禁止, 避免]
banned_words: [保證, 第一名, 上首頁, 永久, 免費試用, 首創, 全網唯一, 成功案例, 立即見效]
additional_blocked_patterns: []
zero_tolerance_terms: []
tone:
  exclamation:
    patterns: ["！", "!"]
    severity: BLOCK
  superlatives:
    pattern: "最強|最好|第一|唯一|絕對|百分之百|100%|一定|必然"
    severity: BLOCK
  fear:
    pattern: "再不.{0,6}就|完蛋|倒閉|被淘汰|落後|危機"
    severity: BLOCK
blocked_channels: [short_video, paid_ads, email]
channel_limits:
  linkedin: {min: 150, max: 300}
  facebook: {min: 150, max: 300}
  threads: {max: 500}
  x: {max: 280}
hashtag_limit: 3
`;
  const gateFile = path.join(brandDir, "gate-rules.yaml");
  fs.writeFileSync(gateFile, gateRules, "utf8");
  created.push(gateFile);

  const catalog = {
    brand_id: brandId,
    site_url: `https://${brandId}.example.com/`,
    updated_at: new Date().toISOString().slice(0, 10),
    source: "mkt brand init",
    products: [],
  };
  const catalogFile = path.join(brandDir, "products", "catalog.json");
  fs.writeFileSync(catalogFile, JSON.stringify(catalog, null, 2) + "\n", "utf8");
  created.push(catalogFile);

  const weightsFile = path.join(brandDir, "strategy_weights.json");
  fs.writeFileSync(
    weightsFile,
    JSON.stringify(
      {
        brand_id: brandId,
        updated_at: new Date().toISOString().slice(0, 10),
        axes: { product_feature: 0.25, ideology: 0.25, use_case: 0.25, pain_anxiety: 0.25 },
        channels: {},
        note: "初始權重（未經成效驗證）",
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  created.push(weightsFile);

  return { brandDir, created };
}
