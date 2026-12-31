import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hono, type Context } from "hono";
import { serve } from "@hono/node-server";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import {
  Workspace,
  defaultRegistryDir,
  defaultTenantsRoot,
} from "../core/tenant/workspace";
import { CampaignEngine, type CampaignState } from "../core/engine/state-machine";
import type { RenderAdapter } from "../adapters/base";
import type { AssetJobQaEvaluator } from "../core/runtime/asset-version-jobs";
import { SandboxFs, SandboxEscapeError } from "../core/runtime/sandbox-fs";
import { recordLegacyV2Usage } from "../core/runtime/legacy-v2-usage";
import { RunManager, type RunEngineFactory } from "../core/runtime/run-manager";
import { ConflictError, ValidationError } from "../core/runtime/yaml-guard";
import { registerRegistryRoutes } from "./api/registry-routes";
import { registerCampaignRoutes } from "./api/campaign-routes";
import { registerRunRoutes } from "./api/run-routes";
import { registerTeamRoutes } from "./api/team-routes";
import { registerTargetRoutes } from "./api/target-routes";
import { registerGovernanceRoutes } from "./api/governance-routes";
import { registerHarnessRoutes } from "./api/harness-routes";
import { registerHarnessV2Routes } from "./api/harness-v2-routes";
import { registerSetupRoutes } from "./api/setup-routes";
import { registerAlwaysOnRoutes } from "./api/always-on-routes";
import { registerProviderRoutes } from "./api/provider-routes";
import { registerHarnessAssemblyRoutes } from "./api/harness-assembly-routes";
import { registerBotRoutes } from "./api/bot-routes";
import { registerA2ARoutes } from "./api/a2a-routes";
import { createA2AWorkerRuntimeLoop } from "./api/a2a-worker-runtime";
import type { A2AWorkerLoopHandle } from "../core/runtime/a2a-worker-loop";
import { sweepTenantBotChatState } from "../core/runtime/bot-chat";
import { sanitizeErrorMessage } from "./api/utils";
import type { ApiDeps, HarnessResponder } from "./api/deps";
import type { SiteProbeFetcher } from "../core/adapters/site-probe";
import {
  runDeterministicGate,
  type Fetcher,
  type GateResult,
} from "../core/gates/deterministic-gate";
import { CatalogDb, type AssetQueryFilter, type AssetRecord } from "../core/db/catalog-db";
import { rateAsset } from "../core/db/asset-indexer";

export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return char;
    }
  });
}

function htmlPage(title: string, content: string): string {
  return `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  :root { --bg:#090a0e; --surface:#101216; --surface2:#181b1f; --fg:#f2f6f4; --muted:#9aa6a1; --accent:#52f0be; --accent-fg:#06281d; --gold:#eec469; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: -apple-system, "Noto Sans TC", "PingFang TC", "Heiti TC", sans-serif; background:var(--bg); color:var(--fg); line-height:1.55; }
  header { padding:18px 28px; border-bottom:1px solid #262b31; display:flex; gap:16px; align-items:center; justify-content:space-between; }
  header h1 { font-size:18px; margin:0; }
  header a { color:var(--accent); text-decoration:none; }
  main { padding:24px 28px 48px; max-width:1400px; margin:0 auto; }
  h2 { font-size:19px; margin:28px 0 12px; }
  h3 { font-size:16px; margin:18px 0 8px; }
  .card { background:var(--surface); border:1px solid #262b31; border-radius:12px; padding:16px; margin:12px 0; }
  .muted { color:var(--muted); font-size:13px; }
  .pill { display:inline-block; padding:2px 10px; border-radius:999px; font-size:12px; background:var(--surface2); border:1px solid #303740; margin-right:6px; }
  .pill.wait { border-color:var(--gold); color:var(--gold); }
  .pill.ok { border-color:var(--accent); color:var(--accent); }
  .pill.stale { border-color:#ff7b72; color:#ff7b72; }
  a.btn, button { background:var(--accent); color:var(--accent-fg); border:0; border-radius:8px; padding:9px 14px; font-weight:700; cursor:pointer; text-decoration:none; display:inline-block; }
  button.secondary { background:var(--surface2); color:var(--fg); border:1px solid #303740; }
  button.warn { background:#3a1d1d; color:#ffb4ae; border:1px solid #7b2e2a; }
  input, select, textarea { background:#0c0e12; color:var(--fg); border:1px solid #303740; border-radius:8px; padding:8px 10px; font:inherit; width:100%; }
  textarea { min-height:220px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:13px; }
  label { display:block; font-size:13px; color:var(--muted); margin:10px 0 4px; }
  .grid2 { display:grid; grid-template-columns: 1fr 1fr; gap:18px; }
  .assets-grid { display:grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap:16px; }
  .asset-card img { width:100%; border-radius:10px; border:1px solid #262b31; background:#000; }
  .compare { display:grid; grid-template-columns: 1fr 1fr; gap:12px; }
  .compare figure { margin:0; }
  .compare img { width:100%; border-radius:10px; border:1px solid #262b31; background:#000; }
  pre { background:#0c0e12; border:1px solid #262b31; border-radius:8px; padding:12px; overflow:auto; font-size:12px; white-space:pre-wrap; }
  .row { display:flex; gap:10px; align-items:center; flex-wrap:wrap; }
</style>
</head>
<body>
<header><h1>MANGO-PI 審批工作台</h1><nav><a href="/">總覽</a></nav></header>
<main>${content}</main>
</body>
</html>`;
}

export interface UiServerOptions {
  tenantsRoot?: string;
  registryDir?: string;
  fetcher?: Fetcher;
  engine?: CampaignEngine;
  runManager?: RunManager;
  engineFactory?: RunEngineFactory;
  homeSkillsDir?: string;
  serveSpa?: boolean;
  spaDistDir?: string;
  siteProbeFetcher?: SiteProbeFetcher;
  harnessResponder?: HarnessResponder;
  configPath?: string;
  credentialsPath?: string;
  modelCatalogCachePath?: string;
  providerModelFetcher?: typeof fetch;
  providerCenterEnv?: Record<string, string | undefined>;
  assetImageAdapter?: RenderAdapter;
  assetJobQa?: AssetJobQaEvaluator;
  assetJobAutoSchedule?: boolean;
  /** Phase 1 bot chat：測試可注入 mock responder（未注入時 offline_rules、零 provider 呼叫）。 */
  botChatResponder?: ApiDeps["botChatResponder"];
  /** Phase 1 projection：測試可注入 fault hook。 */
  botProjectionFault?: ApiDeps["botProjectionFault"];
  /** Phase 2A feature flag `MANGO_BOT_ROUTER`（預設關閉；見 shared/feature-flags.ts）。 */
  botRouterEnabled?: boolean;
  /** Phase 3 A2A feature flag `MANGO_A2A`（預設關閉）。 */
  a2aEnabled?: boolean;
  /** 非 loopback 監聽時，是否明確允許掛載 A2A 路由（預設 false；需 --allow-remote-a2a）。 */
  allowRemoteA2A?: boolean;
  /** server 實際監聽 hostname（供 A2A remote 判定；createUiApp 預設 loopback）。 */
  hostname?: string;
  /** Phase 3 A2A 內部 worker 注入 responder（測試用）。 */
  a2aTaskResponder?: ApiDeps["a2aTaskResponder"];
  /** Phase 3 A2A：啟動 server 內部背景 worker loop（需同時有 a2aTaskResponder 與 flag on）。 */
  a2aWorkerLoop?: boolean;
  a2aWorkerIntervalMs?: number;
}

interface StartUiServerOptions extends UiServerOptions {
  port?: number;
  hostname?: string;
  /** 非 loopback 監聽需明確 opt-in；單機 owner 信任邊界，不提供多使用者認證。 */
  allowRemote?: boolean;
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true;
  if (/^::ffff:127(?:\.\d{1,3}){3}$/.test(host)) return true;
  return false;
}

export interface UiServerHandle {
  app: Hono;
  port: number;
  url: string;
  close: () => Promise<void>;
}

class HttpError extends Error {
  readonly status: 400 | 403 | 404 | 422;
  constructor(status: 400 | 403 | 404 | 422, message: string) {
    super(message);
    this.status = status;
  }
}

function assertSlug(value: string | undefined, label: string): string {
  if (!value || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value) || value.includes("..")) {
    throw new HttpError(400, `${label} 不合法：${String(value ?? "")}`);
  }
  return value;
}

function requireParam(c: Context, name: string, label: string): string {
  return assertSlug(c.req.param(name), label);
}

function parseQueryList(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  const raw = String(value);
  return raw
    .split(/[\r\n]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

async function readBody(c: Context): Promise<Record<string, any>> {
  const contentType = c.req.header("content-type") ?? "";
  if (contentType.includes("application/json")) {
    return (await c.req.json()) as Record<string, any>;
  }
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const text = await c.req.text();
    const params = new URLSearchParams(text);
    const out: Record<string, any> = {};
    for (const [key, value] of params.entries()) {
      if (key.endsWith("[]")) {
        const k = key.slice(0, -2);
        if (!Array.isArray(out[k])) out[k] = [];
        out[k].push(value);
      } else if (key in out) {
        out[key] = Array.isArray(out[key]) ? [...out[key], value] : [out[key], value];
      } else {
        out[key] = value;
      }
    }
    return out;
  }
  if (contentType.includes("multipart/form-data")) {
    const form = await c.req.formData();
    const out: Record<string, any> = {};
    for (const [key, value] of form.entries()) {
      out[key] = typeof value === "string" ? value : value.name;
    }
    return out;
  }
  try {
    const text = await c.req.text();
    if (!text) return {};
    return JSON.parse(text) as Record<string, any>;
  } catch {
    return {};
  }
}

function validateJson(schemaName: string, value: unknown, registryDir: string): void {
  const file = path.join(registryDir, "schemas", schemaName);
  const schema = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  if (!validate(value)) {
    const errors = (validate.errors ?? [])
      .map((error) => `${error.instancePath || "/"} ${error.message ?? "invalid"}`)
      .join("; ");
    throw new HttpError(400, `${schemaName} 驗證失敗：${errors}`);
  }
}

function summarizeAssetForHtml(asset: AssetRecord): string {
  return `
    <div class="asset-card card">
      <img src="/files/${encodeURIComponent(asset.tenant_id)}/${asset.file_path.split("/").map(encodeURIComponent).join("/")}" alt="${escapeHtml(asset.brief_id ?? asset.sha256.slice(0, 8))}" />
      <div class="row" style="margin-top:10px">
        <span class="pill">${escapeHtml(asset.status)}</span>
        <span class="pill">${escapeHtml(asset.aspect_ratio ?? "unknown")}</span>
        <span class="pill">${escapeHtml(asset.asset_type ?? "-")}</span>
      </div>
      <div class="muted" style="margin-top:8px">brand=${escapeHtml(asset.brand_id)} · axis=${escapeHtml(asset.selling_axis ?? "-")} · score=${escapeHtml(asset.human_score ?? "-")}</div>
      <div class="muted">license=${escapeHtml(asset.license_type)} · cleared=${asset.commercial_cleared ? "true" : "false"}</div>
      <div class="muted">strategy=${escapeHtml(asset.render_strategy ?? "-")} · adapter=${escapeHtml(asset.generator_adapter ?? "-")}</div>
      <div class="muted" style="word-break:break-all">sha256=${escapeHtml(asset.sha256.slice(0, 16))}…</div>
      <div class="muted" style="word-break:break-all">path=${escapeHtml(asset.file_path)}</div>
      <div class="row" style="margin-top:10px">
        ${[1, 2, 3, 4, 5]
          .map(
            (score) =>
              `<button class="secondary rate-btn" data-score="${score}" data-asset="${asset.id}">${score}★</button>`,
          )
          .join("")}
        <button class="secondary rate-btn" data-status="approved" data-asset="${asset.id}">核准</button>
        <button class="warn rate-btn" data-status="rejected" data-asset="${asset.id}">退回</button>
      </div>
    </div>`;
}

function assetFilterFromQuery(query: Record<string, string | undefined>): AssetQueryFilter {
  const filter: AssetQueryFilter = {};
  if (query.brand) filter.brandId = query.brand;
  if (query.axis) filter.axis = query.axis;
  if (query.ratio) filter.ratio = query.ratio;
  if (query.status) filter.status = query.status;
  if (query.minScore !== undefined && query.minScore !== "") {
    const n = Number(query.minScore);
    if (Number.isFinite(n)) filter.minScore = n;
  }
  if (query.commercialOnly === "1" || query.commercialOnly === "true") {
    filter.commercialClearedOnly = true;
  }
  return filter;
}

function defaultSpaDistDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "web", "dist"),
    path.resolve(process.cwd(), "ui", "web", "dist"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "index.html"))) return candidate;
  }
  return candidates[0]!;
}

const STATIC_CONTENT_TYPES: Record<string, string> = {
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
};

export function createUiApp(options: UiServerOptions = {}): Hono {
  let tenantsRoot = path.resolve(options.tenantsRoot ?? defaultTenantsRoot());
  const registryDir = options.registryDir ?? defaultRegistryDir();
  const workspace = new Workspace(tenantsRoot, registryDir);
  const engine =
    options.engine ??
    new CampaignEngine({
      tenantsRoot,
      registryDir,
      recordToCatalog: true,
      ...(options.botRouterEnabled !== undefined ? { botRouterEnabled: options.botRouterEnabled } : {}),
      ...(options.configPath ? { configPath: options.configPath } : {}),
      ...(options.credentialsPath ? { credentialsPath: options.credentialsPath } : {}),
      ...(options.modelCatalogCachePath ? { modelCatalogCachePath: options.modelCatalogCachePath } : {}),
      ...(options.providerCenterEnv ? { providerCenterEnv: options.providerCenterEnv } : {}),
    });
  const runManager =
    options.runManager ??
    new RunManager({
      tenantsRoot,
      registryDir,
      engineFactory: options.engineFactory,
      homeSkillsDir: options.homeSkillsDir,
      ...(options.botRouterEnabled !== undefined ? { botRouterEnabled: options.botRouterEnabled } : {}),
      ...(options.configPath ? { configPath: options.configPath } : {}),
      ...(options.credentialsPath ? { credentialsPath: options.credentialsPath } : {}),
      ...(options.modelCatalogCachePath ? { modelCatalogCachePath: options.modelCatalogCachePath } : {}),
      ...(options.providerCenterEnv ? { providerCenterEnv: options.providerCenterEnv } : {}),
    });
  const apiDeps: ApiDeps = {
    get tenantsRoot() {
      return tenantsRoot;
    },
    registryDir,
    workspace,
    engine,
    runManager,
    fetcher: options.fetcher,
    homeSkillsDir: options.homeSkillsDir,
    siteProbeFetcher: options.siteProbeFetcher,
    harnessResponder: options.harnessResponder,
    assetImageAdapter: options.assetImageAdapter,
    assetJobQa: options.assetJobQa,
    assetJobAutoSchedule: options.assetJobAutoSchedule,
    botChatResponder: options.botChatResponder,
    botProjectionFault: options.botProjectionFault,
    botRouterEnabled: options.botRouterEnabled,
    a2aEnabled: options.a2aEnabled,
    a2aTaskResponder: options.a2aTaskResponder,
    configPath: options.configPath,
    credentialsPath: options.credentialsPath,
    modelCatalogCachePath: options.modelCatalogCachePath,
    providerModelFetcher: options.providerModelFetcher,
    providerCenterEnv: options.providerCenterEnv,
    getTenantsRoot: () => tenantsRoot,
    setTenantsRoot: (next: string) => {
      tenantsRoot = path.resolve(next);
      (workspace as unknown as { tenantsRoot: string }).tenantsRoot = tenantsRoot;
      (engine.workspace as unknown as { tenantsRoot: string }).tenantsRoot = tenantsRoot;
      (runManager as unknown as { tenantsRoot: string }).tenantsRoot = tenantsRoot;
    },
  };
  const app = new Hono();
  // W6 active-client evidence：legacy v2 呼叫只記安全欄位（route/status/tenant/client hint），不記 body 或憑證。
  app.use("/api/harness/v2/*", async (c, next) => {
    await next();
    recordLegacyV2Usage(tenantsRoot, {
      method: c.req.method,
      path: c.req.path,
      status: c.res?.status ?? 0,
      tenant: c.req.query("tenant") ?? null,
      clientLabel: c.req.header("x-mango-client") ?? null,
      userAgent: c.req.header("user-agent") ?? null,
    });
  });
  const spaDistDir = path.resolve(options.spaDistDir ?? defaultSpaDistDir());
  const spaEnabled =
    options.serveSpa !== false && fs.existsSync(path.join(spaDistDir, "index.html"));
  const staticRootDir = path.join(spaDistDir, "static");

  const serveSpaIndex = (c: Context) => {
    const indexFile = path.join(spaDistDir, "index.html");
    if (!spaEnabled || !fs.existsSync(indexFile)) {
      return c.json({ ok: false, error: "控制中心前端尚未建置" }, 404);
    }
    const html = fs.readFileSync(indexFile, "utf8");
    return c.html(html, 200, { "Cache-Control": "no-cache" });
  };

  app.get("/favicon.ico", (c) => c.body(null, 204));

  app.get("/static/*", (c) => {
    const rawUrl = new URL(c.req.url).pathname;
    const prefix = "/static/";
    if (!rawUrl.startsWith(prefix)) return c.json({ ok: false, error: "路徑不合法" }, 400);
    const rawRel = rawUrl.slice(prefix.length);
    if (!rawRel) return c.json({ ok: false, error: "缺少靜態檔案路徑" }, 400);
    if (/%2e|%2f|%5c/i.test(rawRel)) {
      return c.json({ ok: false, error: "禁止 encoded 路徑穿越" }, 403);
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawRel);
    } catch {
      return c.json({ ok: false, error: "URL 編碼不合法" }, 400);
    }
    if (
      decoded.startsWith("/") ||
      decoded.includes("\\") ||
      decoded.includes("\u0000") ||
      decoded.split("/").some((part) => part === ".." || part === ".")
    ) {
      return c.json({ ok: false, error: "路徑穿越被拒絕" }, 403);
    }
    if (!fs.existsSync(staticRootDir)) {
      return c.json({ ok: false, error: "找不到靜態檔案" }, 404);
    }
    const staticRootAbs = path.resolve(staticRootDir);
    const abs = path.resolve(staticRootAbs, decoded);
    if (abs !== staticRootAbs && !abs.startsWith(staticRootAbs + path.sep)) {
      return c.json({ ok: false, error: "路徑穿越被拒絕" }, 403);
    }
    try {
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        return c.json({ ok: false, error: "找不到靜態檔案" }, 404);
      }
      const realRoot = fs.realpathSync(staticRootAbs);
      const realFile = fs.realpathSync(abs);
      if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) {
        return c.json({ ok: false, error: "路徑穿越被拒絕" }, 403);
      }
      const ext = path.extname(realFile).toLowerCase();
      const contentType = STATIC_CONTENT_TYPES[ext] ?? "application/octet-stream";
      const data = fs.readFileSync(realFile);
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: {
          "Content-Type": contentType,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "public, max-age=3600",
        },
      });
    } catch {
      return c.json({ ok: false, error: "讀取靜態檔案失敗" }, 400);
    }
  });

  const campaignDirOf = (tenant: string, brand: string, campId: string): string =>
    path.join(tenantsRoot, tenant, "campaigns", brand, campId);

  const loadState = (tenant: string, brand: string, campId: string): CampaignState => {
    const file = path.join(campaignDirOf(tenant, brand, campId), "campaign_state.json");
    if (!fs.existsSync(file)) throw new HttpError(404, `找不到 campaign：${tenant}/${brand}/${campId}`);
    return JSON.parse(fs.readFileSync(file, "utf8")) as CampaignState;
  };

  const openDbIfExists = (tenant: string): CatalogDb | null => {
    const dbFile = path.join(tenantsRoot, tenant, "assets", "catalog.db");
    if (!fs.existsSync(dbFile)) return null;
    return CatalogDb.open(path.join(tenantsRoot, tenant));
  };

  app.notFound((c) => {
    // 無法對應路由時統一回 400；可避免被正規化後的路徑穿越探測落入 404。
    return c.json({ ok: false, error: "找不到路徑或路徑不合法" }, 400);
  });

  app.onError((error, c) => {
    if (error instanceof HttpError) {
      return c.json({ ok: false, error: sanitizeErrorMessage(error.message) }, error.status);
    }
    if (error instanceof ConflictError) {
      return c.json({ ok: false, error: sanitizeErrorMessage(error.message), code: "CONFLICT" }, 409);
    }
    if (error instanceof ValidationError) {
      return c.json(
        {
          ok: false,
          error: sanitizeErrorMessage(error.message),
          code: "VALIDATION_ERROR",
          ...(error.detail !== undefined ? { detail: error.detail } : {}),
        },
        422,
      );
    }
    if (error instanceof SandboxEscapeError) {
      return c.json(
        { ok: false, error: "路徑不合法或跨越沙箱邊界", code: "PATH_TRAVERSAL" },
        403,
      );
    }
    const maybeHttp = error as Error & {
      statusCode?: number;
      code?: string;
      detail?: unknown;
    };
    if (typeof maybeHttp.statusCode === "number") {
      return c.json(
        {
          ok: false,
          error: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
          ...(maybeHttp.code ? { code: maybeHttp.code } : {}),
          ...(maybeHttp.detail !== undefined ? { detail: maybeHttp.detail } : {}),
        },
        maybeHttp.statusCode as any,
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ ok: false, error: sanitizeErrorMessage(message) }, 500);
  });

  // Phase 1：server startup 掃描過期 chat lease / pending TTL / journal↔usage 對帳（零自動重試）
  try {
    sweepTenantBotChatState(tenantsRoot);
  } catch {
    // 個別 tenant DB 失敗不阻擋啟動；下一次 chat 入口與維運會重跑
  }
  registerRegistryRoutes(app, apiDeps);
  registerCampaignRoutes(app, apiDeps);
  registerRunRoutes(app, apiDeps);
  registerTeamRoutes(app, apiDeps);
  registerTargetRoutes(app, apiDeps);
  registerGovernanceRoutes(app, apiDeps);
  registerHarnessRoutes(app, apiDeps);
  registerHarnessV2Routes(app, apiDeps);
  registerSetupRoutes(app, apiDeps);
  registerAlwaysOnRoutes(app, apiDeps);
  registerProviderRoutes(app, apiDeps);
  registerHarnessAssemblyRoutes(app, apiDeps);
  registerBotRoutes(app, apiDeps);
  const a2aRemoteAllowed =
    isLoopbackHostname(options.hostname ?? "127.0.0.1") || options.allowRemoteA2A === true;
  registerA2ARoutes(app, apiDeps, { allowRemote: a2aRemoteAllowed });
  let a2aWorkerLoopHandle: A2AWorkerLoopHandle | null = null;
  if (options.a2aWorkerLoop === true && apiDeps.a2aTaskResponder) {
    try {
      a2aWorkerLoopHandle = createA2AWorkerRuntimeLoop(apiDeps, {
        ...(options.a2aWorkerIntervalMs !== undefined
          ? { intervalMs: options.a2aWorkerIntervalMs }
          : {}),
      });
    } catch {
      a2aWorkerLoopHandle = null;
    }
  }
  (app as unknown as { __stopA2AWorkerLoop?: () => void }).__stopA2AWorkerLoop = () => {
    a2aWorkerLoopHandle?.stop();
  };

  const renderLegacyHome = (c: Context) => {
    const tenantIds = workspace.listTenantIds();
    let body = `<h2>租戶總覽</h2>`;
    if (tenantIds.length === 0) {
      body += `<div class="card muted">目前沒有任何租戶（tenantsRoot=${escapeHtml(tenantsRoot)}）。</div>`;
    }
    for (const tid of tenantIds) {
      let tenant: any;
      try {
        tenant = workspace.loadTenant(tid);
      } catch {
        continue;
      }
      const brands = workspace.listBrands(tid);
      const brandRows: string[] = [];
      const campaignCards: string[] = [];
      for (const brandId of brands) {
        let brand: any;
        try {
          brand = workspace.loadBrand(tid, brandId);
        } catch {
          brand = { name: brandId };
        }
        brandRows.push(
          `<div class="row"><span class="pill">${escapeHtml(brandId)}</span><span>${escapeHtml(brand.name ?? brandId)}</span></div>`,
        );
        const campaignsDir = path.join(tenantsRoot, tid, "campaigns", brandId);
        if (fs.existsSync(campaignsDir)) {
          for (const entry of fs.readdirSync(campaignsDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const stateFile = path.join(campaignsDir, entry.name, "campaign_state.json");
            if (!fs.existsSync(stateFile)) continue;
            const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as CampaignState;
            const waiting = Object.entries(state.stages)
              .filter(([, st]) => st.status === "waiting_gate")
              .map(([id]) => id);
            const staged = Object.entries(state.stages)
              .map(
                ([id, st]) =>
                  `<span class="pill ${st.status === "waiting_gate" ? "wait" : st.status === "approved" ? "ok" : st.status === "stale" ? "stale" : ""}">${escapeHtml(id)}:${escapeHtml(st.status)}</span>`,
              )
              .join("");
            campaignCards.push(
              `<div class="card">
                <div class="row"><strong>${escapeHtml(state.campaign_id)}</strong><span class="pill">${escapeHtml(state.mode)}</span>
                  <a class="btn" href="/campaigns/${encodeURIComponent(tid)}/${encodeURIComponent(brandId)}/${encodeURIComponent(state.campaign_id)}/copy">文案審批</a>
                  <a class="btn secondary" href="/campaigns/${encodeURIComponent(tid)}/${encodeURIComponent(brandId)}/${encodeURIComponent(state.campaign_id)}/gallery">視覺畫廊</a>
                </div>
                <div class="muted">等待關卡：${waiting.length ? escapeHtml(waiting.join("、")) : "無"}</div>
                <div style="margin-top:8px">${staged}</div>
              </div>`,
            );
          }
        }
      }
      let usageLine = `<div class="muted">usage_ledger：尚無資料庫</div>`;
      const dbFile = path.join(tenantsRoot, tid, "assets", "catalog.db");
      if (fs.existsSync(dbFile)) {
        const db = CatalogDb.open(path.join(tenantsRoot, tid));
        try {
          const summary = db.summarizeUsage();
          usageLine = `<div class="muted">usage_ledger：US$${summary.estimated_usd.toFixed(4)} · input ${summary.input_tokens} / output ${summary.output_tokens} / media ${summary.media_units}</div>`;
        } finally {
          db.close();
        }
      }
      body += `<section class="card">
        <h2>${escapeHtml(tenant.name ?? tid)} <span class="pill">${escapeHtml(tid)}</span></h2>
        <div class="muted">credential_namespace=${escapeHtml(tenant.credential_namespace)} · loops_enabled=${tenant.loops_enabled === true ? "true" : "false"}</div>
        <div style="margin-top:10px">${brandRows.join("")}</div>
        ${usageLine}
        <div class="row" style="margin-top:12px">
          <a class="btn secondary" href="/assets/${encodeURIComponent(tid)}">素材庫</a>
        </div>
        ${campaignCards.join("") || '<div class="muted" style="margin-top:10px">尚無 campaign</div>'}
      </section>`;
    }
    return c.html(htmlPage("MANGO-PI 總覽", body));
  };

  app.get("/legacy", renderLegacyHome);
  app.get("/", (c) => {
    if (spaEnabled) return serveSpaIndex(c);
    return renderLegacyHome(c);
  });
  if (spaEnabled) {
    for (const spaPath of [
      "/launch",
      "/roles",
      "/skills",
      "/workflows",
      "/team",
      "/target",
      "/workflow",
      "/verify",
      "/assets",
      "/new",
      "/setup",
      "/campaigns/:tenant/:brand/:campId",
    ]) {
      app.get(spaPath, (c) => serveSpaIndex(c));
    }
  }

  app.get("/campaigns/:tenant/:brand/:campId/s0", (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brand = requireParam(c, "brand", "brand");
    const campId = requireParam(c, "campId", "campaignId");
    const state = loadState(tenant, brand, campId);
    const campaignDir = campaignDirOf(tenant, brand, campId);
    let catalog: any = null;
    const catalogFile = path.join(tenantsRoot, tenant, "brands", brand, "products", "catalog.json");
    if (fs.existsSync(catalogFile)) {
      try {
        catalog = JSON.parse(fs.readFileSync(catalogFile, "utf8"));
      } catch {
        catalog = null;
      }
    }
    let intel: any = {};
    const intelFile = path.join(campaignDir, "inputs", "01_human_intel.json");
    if (fs.existsSync(intelFile)) {
      try {
        intel = JSON.parse(fs.readFileSync(intelFile, "utf8"));
      } catch {
        intel = {};
      }
    }
    const products: any[] = Array.isArray(catalog?.products) ? catalog.products : [];
    const productOptions = products
      .map(
        (product) =>
          `<option value="${escapeHtml(product.product_id)}" ${state.product_id === product.product_id ? "selected" : ""}>${escapeHtml(product.name ?? product.product_id)}</option>`,
      )
      .join("");
    const body = `<h2>S0 產品選擇與人工情報 — ${escapeHtml(state.campaign_id)}</h2>
      <div class="card">
        <form id="s0-form">
          <label>目標產品</label>
          <select name="selected_product_id">${productOptions || '<option value="">（品牌無 catalog 產品）</option>'}</select>
          <label>目標客群（target_audience）</label>
          <textarea name="target_audience" style="min-height:80px">${escapeHtml(intel.target_audience ?? "")}</textarea>
          <label>常見異議（每行一項）</label>
          <textarea name="objections" style="min-height:80px">${escapeHtml((intel.objections ?? []).join("\\n"))}</textarea>
          <label>禁忌（每行一項）</label>
          <textarea name="taboos" style="min-height:80px">${escapeHtml((intel.taboos ?? []).join("\\n"))}</textarea>
          <label>目標（每行一項）</label>
          <textarea name="goals" style="min-height:80px">${escapeHtml((intel.goals ?? []).join("\\n"))}</textarea>
          <label>備註</label>
          <textarea name="notes" style="min-height:60px">${escapeHtml(intel.notes ?? "")}</textarea>
          <div class="row" style="margin-top:12px">
            <button type="submit">寫入 01_human_intel.json</button>
            <button type="button" class="secondary" id="save-approve">寫入並核准 S0</button>
          </div>
          <pre id="s0-result" style="margin-top:12px"></pre>
        </form>
      </div>
      <script>
        async function submitS0(approve) {
          const form = document.getElementById('s0-form');
          const fd = new FormData(form);
          const payload = {
            selected_product_id: fd.get('selected_product_id'),
            target_audience: fd.get('target_audience'),
            objections: String(fd.get('objections') || '').split('\\n').map(s => s.trim()).filter(Boolean),
            taboos: String(fd.get('taboos') || '').split('\\n').map(s => s.trim()).filter(Boolean),
            goals: String(fd.get('goals') || '').split('\\n').map(s => s.trim()).filter(Boolean),
            notes: fd.get('notes'),
            approve,
          };
          const res = await fetch(window.location.pathname.replace('/campaigns/', '/api/campaigns/'), {
            method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload)
          });
          document.getElementById('s0-result').textContent = await res.text();
        }
        document.getElementById('s0-form').addEventListener('submit', (e) => { e.preventDefault(); void submitS0(false); });
        document.getElementById('save-approve').addEventListener('click', () => void submitS0(true));
      </script>`;
    return c.html(htmlPage("S0 情報表單", body));
  });

  app.post("/api/campaigns/:tenant/:brand/:campId/s0", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brand = requireParam(c, "brand", "brand");
    const campId = requireParam(c, "campId", "campaignId");
    loadState(tenant, brand, campId);
    const payload = await readBody(c);
    const humanIntel: Record<string, unknown> = {
      target_audience: String(payload.target_audience ?? "").trim(),
      objections: parseQueryList(payload.objections),
      taboos: parseQueryList(payload.taboos),
      goals: parseQueryList(payload.goals),
    };
    if (payload.notes !== undefined && String(payload.notes).trim().length > 0) {
      humanIntel.notes = String(payload.notes).trim();
    }
    validateJson("human_intel.schema.json", humanIntel, registryDir);
    const campaignDir = campaignDirOf(tenant, brand, campId);
    const sandbox = new SandboxFs(campaignDir);
    sandbox.writeJson("inputs/01_human_intel.json", humanIntel);
    let approved = false;
    if (payload.approve === true || payload.approve === "true" || payload.approve === "1") {
      await engine.approveStage(tenant, brand, campId, "S0_CATALOG");
      approved = true;
    }
    return c.json({ ok: true, path: "inputs/01_human_intel.json", human_intel: humanIntel, approved });
  });

  app.get("/campaigns/:tenant/:brand/:campId/copy", (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brand = requireParam(c, "brand", "brand");
    const campId = requireParam(c, "campId", "campaignId");
    const state = loadState(tenant, brand, campId);
    const campaignDir = campaignDirOf(tenant, brand, campId);
    const sandbox = new SandboxFs(campaignDir);
    const reviseUrl = `/api/campaigns/${encodeURIComponent(tenant)}/${encodeURIComponent(brand)}/${encodeURIComponent(campId)}/revise`;
    const drafts = sandbox.listFiles("drafts").filter((file) => file.endsWith(".md"));
    let review: any = null;
    const reviewsDir = path.join(campaignDir, "artifacts", "reviews");
    if (fs.existsSync(reviewsDir)) {
      const files = fs
        .readdirSync(reviewsDir)
        .filter((name) => name.startsWith("S3_COPY_attempt") && name.endsWith(".json"))
        .sort();
      const latest = files[files.length - 1];
      if (latest) {
        try {
          review = JSON.parse(fs.readFileSync(path.join(reviewsDir, latest), "utf8"));
        } catch {
          review = null;
        }
      }
    }
    const gate1a = state.stages.S3_COPY?.last_gate1a ?? null;
    const draftFields = drafts
      .map(
        (file) => `<label>${escapeHtml(file)}</label><textarea data-draft-path="${escapeHtml(file)}">${escapeHtml(sandbox.readText(file))}</textarea>`,
      )
      .join("");
    const reviewHtml = review
      ? `<pre>${escapeHtml(JSON.stringify(review, null, 2))}</pre>`
      : `<div class="muted">尚無 Checker review_verdict。</div>`;
    const gateHtml = gate1a
      ? `<pre>${escapeHtml(JSON.stringify(gate1a, null, 2))}</pre>`
      : `<div class="muted">尚無 Gate 1A 結果。</div>`;
    const body = `<h2>文案雙欄修訂器 — ${escapeHtml(state.campaign_id)}</h2>
      <div class="row" style="margin-bottom:12px"><span class="pill">S3_COPY：${escapeHtml(state.stages.S3_COPY?.status ?? "未建立")}</span></div>
      <div class="grid2">
        <section class="card">
          <h3>Gate 1A 結果</h3>${gateHtml}
          <h3>Checker review_verdict</h3>${reviewHtml}
        </section>
        <section class="card">
          <h3>草稿內容（drafts/*.md）</h3>
          <div id="draft-editor">${draftFields || '<div class="muted">目前沒有草稿檔案。</div>'}</div>
          <div class="row" style="margin-top:12px">
            <button id="save-approve">儲存並核准 S3_COPY</button>
          </div>
          <label>退回原因（gate revise）</label>
          <textarea id="revise-note" style="min-height:70px"></textarea>
          <div class="row" style="margin-top:8px"><button class="warn" id="revise-btn">退回 S3_COPY</button></div>
          <pre id="copy-result" style="margin-top:12px"></pre>
        </section>
      </div>
      <script>
        async function collectDrafts() {
          const drafts = {};
          document.querySelectorAll('[data-draft-path]').forEach(el => { drafts[el.dataset.draftPath] = el.value; });
          return drafts;
        }
        document.getElementById('save-approve').addEventListener('click', async () => {
          const res = await fetch(window.location.pathname.replace('/campaigns/', '/api/campaigns/') + '/save-approve', {
            method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ drafts: await collectDrafts() })
          });
          document.getElementById('copy-result').textContent = await res.text();
        });
        document.getElementById('revise-btn').addEventListener('click', async () => {
          const res = await fetch(${JSON.stringify(reviseUrl)}, {
            method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ stage: 'S3_COPY', note: document.getElementById('revise-note').value })
          });
          document.getElementById('copy-result').textContent = await res.text();
        });
      </script>`;
    return c.html(htmlPage("文案審批", body));
  });

  app.post("/api/campaigns/:tenant/:brand/:campId/copy/save-approve", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brand = requireParam(c, "brand", "brand");
    const campId = requireParam(c, "campId", "campaignId");
    const state = loadState(tenant, brand, campId);
    const payload = await readBody(c);
    const draftsInput: Record<string, unknown> = {};
    if (payload.drafts && typeof payload.drafts === "object" && !Array.isArray(payload.drafts)) {
      Object.assign(draftsInput, payload.drafts as Record<string, unknown>);
    } else if (Array.isArray(payload.drafts)) {
      for (const item of payload.drafts as Array<Record<string, unknown>>) {
        if (typeof item.path === "string") draftsInput[item.path] = item.content;
      }
    } else if (typeof payload.path === "string" && typeof payload.content === "string") {
      draftsInput[payload.path] = payload.content;
    }
    if (Object.keys(draftsInput).length === 0) {
      return c.json({ ok: false, error: "沒有要儲存的草稿（drafts）" }, 400);
    }
    const campaignDir = campaignDirOf(tenant, brand, campId);
    const sandbox = new SandboxFs(campaignDir);
    const saved: string[] = [];
    for (const [rawPath, rawContent] of Object.entries(draftsInput)) {
      const normalized = rawPath.replace(/\\/g, "/");
      if (
        path.isAbsolute(normalized) ||
        !normalized.startsWith("drafts/") ||
        normalized.split("/").some((part) => part === ".." || part === "")
      ) {
        return c.json({ ok: false, error: `僅允許寫入 drafts/ 內的相對路徑：${rawPath}` }, 403);
      }
      sandbox.writeText(normalized, String(rawContent ?? ""));
      saved.push(normalized);
    }
    const stageState = state.stages.S3_COPY;
    if (!stageState) return c.json({ ok: false, error: "找不到 S3_COPY 階段" }, 400);
    const channelByPath = new Map<string, string>();
    const bundleFile = path.join(campaignDir, "artifacts", "04_copy_bundle.json");
    if (fs.existsSync(bundleFile)) {
      try {
        const bundle = JSON.parse(fs.readFileSync(bundleFile, "utf8")) as Record<string, any>;
        if (Array.isArray(bundle.copy_items)) {
          for (const item of bundle.copy_items) {
            if (typeof item.content_path === "string" && typeof item.channel === "string") {
              channelByPath.set(item.content_path, item.channel);
            }
          }
        }
      } catch {
        // ignore
      }
    }
    const draftPaths = new Set<string>(saved);
    for (const p of stageState.output_paths) if (p.startsWith("drafts/")) draftPaths.add(p);
    if (fs.existsSync(path.join(campaignDir, "drafts"))) {
      for (const rel of sandbox.listFiles("drafts")) if (rel.endsWith(".md")) draftPaths.add(rel);
    }
    const documents = [...draftPaths]
      .filter((rel) => sandbox.exists(rel))
      .map((rel) => ({
        path: rel,
        content: sandbox.readText(rel),
        channel: channelByPath.get(rel),
      }));
    const brandCfg = workspace.loadBrand(tenant, brand);
    const rules = workspace.loadGateRules(tenant, brand);
    const gateResult = await runDeterministicGate({
      rules,
      brand: brandCfg,
      documents,
      fetcher: options.fetcher,
    });
    const force = payload.force === true || payload.force === "true" || payload.force === "1";
    if (gateResult.verdict === "BLOCK" && !force) {
      return c.json({ ok: false, verdict: "BLOCK", gate1a: gateResult }, 422);
    }
    const outputPaths = [...new Set([...stageState.output_paths, ...saved])];
    const hashes: Record<string, string> = {};
    for (const rel of outputPaths) {
      if (sandbox.exists(rel)) hashes[rel] = sandbox.sha256(sandbox.readText(rel));
    }
    stageState.output_paths = outputPaths;
    stageState.output_hashes = hashes;
    stageState.last_gate1a = {
      verdict: gateResult.verdict,
      blockingCount: gateResult.blockingCount,
      warnCount: gateResult.warnCount,
    };
    stageState.gate_history.push({
      at: new Date().toISOString(),
      action: "copy_save_approve",
      source: "ui",
      actor: "human",
      verdict: gateResult.verdict,
      detail: { saved, forced: force },
    });
    state.updated_at = new Date().toISOString();
    sandbox.writeJson("campaign_state.json", state);
    let approved = false;
    try {
      await engine.approveStage(tenant, brand, campId, "S3_COPY");
      approved = true;
    } catch (error) {
      return c.json(
        {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          verdict: gateResult.verdict,
          gate1a: gateResult,
        },
        400,
      );
    }
    return c.json({
      ok: true,
      approved,
      verdict: gateResult.verdict,
      saved,
      output_hashes: hashes,
      gate1a: gateResult,
    });
  });

  app.post("/api/campaigns/:tenant/:brand/:campId/revise", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brand = requireParam(c, "brand", "brand");
    const campId = requireParam(c, "campId", "campaignId");
    loadState(tenant, brand, campId);
    const payload = await readBody(c);
    const stage = String(payload.stage ?? "");
    const note = String(payload.note ?? "").trim();
    if (!stage || !note) return c.json({ ok: false, error: "需要 stage 與 note" }, 400);
    const state = await engine.reviseStage(tenant, brand, campId, stage, note);
    return c.json({
      ok: true,
      stages: Object.fromEntries(Object.entries(state.stages).map(([id, st]) => [id, st.status])),
    });
  });

  app.get("/campaigns/:tenant/:brand/:campId/gallery", (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const brand = requireParam(c, "brand", "brand");
    const campId = requireParam(c, "campId", "campaignId");
    const state = loadState(tenant, brand, campId);
    const campaignDir = campaignDirOf(tenant, brand, campId);
    const manifestFile = path.join(campaignDir, "artifacts", "05_production_manifest.json");
    if (!fs.existsSync(manifestFile)) {
      return c.html(
        htmlPage(
          "視覺畫廊",
          `<h2>視覺畫廊 — ${escapeHtml(state.campaign_id)}</h2><div class="card muted">尚未產出 production manifest（S5_PRODUCTION）。</div>`,
        ),
      );
    }
    const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as Record<string, any>;
    const briefFile = path.join(campaignDir, "artifacts", "05_art_brief.json");
    const briefMap = new Map<string, any>();
    if (fs.existsSync(briefFile)) {
      try {
        const brief = JSON.parse(fs.readFileSync(briefFile, "utf8")) as Record<string, any>;
        for (const item of brief.brief_items ?? []) briefMap.set(String(item.brief_id), item);
      } catch {
        // ignore
      }
    }
    let assetsByBrief = new Map<string, AssetRecord>();
    const db = openDbIfExists(tenant);
    if (db) {
      try {
        for (const asset of db.queryAssets({ brandId: brand, campaignId: campId })) {
          if (asset.brief_id) assetsByBrief.set(asset.brief_id, asset);
        }
      } finally {
        db.close();
      }
    }
    const fileUrl = (rel: string): string =>
      `/files/${encodeURIComponent(tenant)}/${rel.split("/").map(encodeURIComponent).join("/")}`;
    const items: any[] = Array.isArray(manifest.items) ? manifest.items : [];
    const cards = items
      .map((item) => {
        const brief = briefMap.get(String(item.brief_id)) ?? {};
        const grammar = brief.layout_grammar ?? {};
        const backgroundRel = item.background_path
          ? `campaigns/${brand}/${campId}/${item.background_path}`
          : null;
        const finalRel = `campaigns/${brand}/${campId}/${item.final_path}`;
        const asset = assetsByBrief.get(String(item.brief_id));
        const ratingButtons = asset
          ? `<div class="row" style="margin-top:8px">${[1, 2, 3, 4, 5]
              .map(
                (score) =>
                  `<button class="secondary rate-btn" data-score="${score}" data-asset="${asset.id}">${score}★</button>`,
              )
              .join("")}<button class="secondary rate-btn" data-status="approved" data-asset="${asset.id}">核准</button><button class="warn rate-btn" data-status="rejected" data-asset="${asset.id}">退回</button></div>`
          : `<div class="muted" style="margin-top:8px">尚未入庫（S6）；授權狀態依 design-tokens。</div>`;
        return `<div class="card">
          <div class="row"><strong>${escapeHtml(item.brief_id)}</strong>
            <span class="pill">${escapeHtml(item.asset_type)}</span>
            <span class="pill">${escapeHtml(item.final_strategy)}</span>
            ${item.fallback_triggered ? `<span class="pill stale">fallback: ${escapeHtml(item.fallback_reason ?? "已降級")}</span>` : ""}
            <span class="pill ${item.vlm_verdict === "PASS" ? "ok" : "wait"}">VLM ${escapeHtml(item.vlm_verdict)}</span>
          </div>
          <div class="compare" style="margin-top:10px">
            <figure><div class="muted">底圖 background_path</div>${backgroundRel ? `<img src="${fileUrl(backgroundRel)}" alt="background" />` : '<div class="muted">無底圖（直接生成）</div>'}</figure>
            <figure><div class="muted">最終成品 final_path</div><img src="${fileUrl(finalRel)}" alt="final" /></figure>
          </div>
          <div class="muted" style="margin-top:8px">Layout Grammar：family=${escapeHtml(grammar.family ?? "-")} · alignment=${escapeHtml(grammar.alignment ?? "-")} · surface=${escapeHtml(grammar.surface_style ?? "-")} · accent=${escapeHtml(grammar.accent_variant ?? "-")} · badge=${escapeHtml(grammar.badge_position ?? "-")}</div>
          <div class="muted">VLM tags：${escapeHtml((item.vlm_tags ?? []).join(", "))}</div>
          <div class="muted">商業授權：${asset ? `${escapeHtml(asset.license_type)} · cleared=${asset.commercial_cleared ? "true" : "false"} · status=${escapeHtml(asset.status)} · score=${escapeHtml(asset.human_score ?? "-")}` : "尚未入庫"}</div>
          ${ratingButtons}
        </div>`;
      })
      .join("");
    const body = `<h2>視覺畫廊 — ${escapeHtml(state.campaign_id)}</h2>
      ${cards || '<div class="card muted">production manifest 沒有 items。</div>'}
      <script>
        document.querySelectorAll('.rate-btn').forEach(btn => btn.addEventListener('click', async () => {
          const payload = {};
          if (btn.dataset.score) payload.score = Number(btn.dataset.score);
          if (btn.dataset.status) payload.status = btn.dataset.status;
          const res = await fetch('/api/assets/${encodeURIComponent(tenant)}/' + btn.dataset.asset + '/rate', {
            method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(payload)
          });
          if (res.ok) window.location.reload(); else alert(await res.text());
        }));
      </script>`;
    return c.html(htmlPage("視覺畫廊", body));
  });

  const queryAssets = (tenant: string, query: Record<string, string | undefined>) => {
    const filters = assetFilterFromQuery(query);
    const db = openDbIfExists(tenant);
    if (!db) return { filters, assets: [] as AssetRecord[] };
    try {
      return { filters, assets: db.queryAssets(filters) };
    } finally {
      db.close();
    }
  };

  app.get("/assets/:tenant", (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const query = c.req.query();
    const { assets } = queryAssets(tenant, query);
    const brands = workspace.listBrands(tenant);
    const brandOptions = brands
      .map(
        (b) => `<option value="${escapeHtml(b)}" ${query.brand === b ? "selected" : ""}>${escapeHtml(b)}</option>`,
      )
      .join("");
    const statuses = ["draft", "approved", "rejected", "archived"];
    const statusOptions = statuses
      .map(
        (s) => `<option value="${s}" ${query.status === s ? "selected" : ""}>${s}</option>`,
      )
      .join("");
    const body = `<h2>素材庫 — ${escapeHtml(tenant)}</h2>
      <form class="card" method="get" action="/assets/${encodeURIComponent(tenant)}">
        <div class="row">
          <div style="min-width:140px"><label>品牌</label><select name="brand"><option value="">全部</option>${brandOptions}</select></div>
          <div style="min-width:140px"><label>比例</label><input name="ratio" value="${escapeHtml(query.ratio ?? "")}" placeholder="4:5" /></div>
          <div style="min-width:140px"><label>賣法軸</label><input name="axis" value="${escapeHtml(query.axis ?? "")}" placeholder="pain_anxiety" /></div>
          <div style="min-width:140px"><label>狀態</label><select name="status"><option value="">全部</option>${statusOptions}</select></div>
          <div style="min-width:120px"><label>最低分</label><input name="minScore" value="${escapeHtml(query.minScore ?? "")}" /></div>
          <div style="min-width:120px"><label>商業授權</label><select name="commercialOnly"><option value="">不限</option><option value="1" ${query.commercialOnly === "1" ? "selected" : ""}>僅已授權</option></select></div>
          <div style="align-self:flex-end"><button type="submit">篩選</button></div>
        </div>
      </form>
      <div class="row" style="margin:12px 0"><span class="pill">${assets.length} 筆素材</span></div>
      <div class="assets-grid">${assets.map(summarizeAssetForHtml).join("") || '<div class="card muted">沒有符合條件的素材。</div>'}</div>
      <script>
        document.querySelectorAll('.rate-btn').forEach(btn => btn.addEventListener('click', async () => {
          const payload = {};
          if (btn.dataset.score) payload.score = Number(btn.dataset.score);
          if (btn.dataset.status) payload.status = btn.dataset.status;
          const res = await fetch('/api/assets/${encodeURIComponent(tenant)}/' + btn.dataset.asset + '/rate', {
            method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(payload)
          });
          if (res.ok) window.location.reload(); else alert(await res.text());
        }));
      </script>`;
    return c.html(htmlPage(`素材庫 ${tenant}`, body));
  });

  app.get("/api/assets/:tenant", (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const query = c.req.query();
    const { filters, assets } = queryAssets(tenant, query);
    return c.json({ ok: true, tenant, filters, assets });
  });

  app.get("/api/assets/:tenant/tree", (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const tenantDir = path.join(tenantsRoot, tenant);
    if (!fs.existsSync(path.join(tenantDir, "tenant.yaml"))) {
      return c.json({ ok: false, error: `找不到租戶：${tenant}` }, 404);
    }
    const allAssets = queryAssets(tenant, {}).assets;
    const trees: Array<Record<string, unknown>> = [];
    const campaigns: Array<Record<string, unknown>> = [];
    const campaignsRoot = path.join(tenantDir, "campaigns");
    const readDraftText = (campDir: string, rel: unknown): string | undefined => {
      if (typeof rel !== "string" || !rel.trim()) return undefined;
      const normalized = rel.replace(/^\.\//, "");
      if (path.isAbsolute(normalized) || normalized.includes("\0")) return undefined;
      const abs = path.resolve(campDir, normalized);
      const root = path.resolve(campDir);
      if (!abs.startsWith(root + path.sep)) return undefined;
      try {
        return fs.existsSync(abs) && fs.statSync(abs).isFile()
          ? fs.readFileSync(abs, "utf8")
          : undefined;
      } catch {
        return undefined;
      }
    };
    if (fs.existsSync(campaignsRoot)) {
      for (const brandEntry of fs.readdirSync(campaignsRoot, { withFileTypes: true })) {
        if (!brandEntry.isDirectory() || brandEntry.name.startsWith(".")) continue;
        const brandId = brandEntry.name;
        const brandCampaignsDir = path.join(campaignsRoot, brandId);
        for (const campEntry of fs.readdirSync(brandCampaignsDir, { withFileTypes: true })) {
          if (!campEntry.isDirectory() || campEntry.name.startsWith(".")) continue;
          const campaignId = campEntry.name;
          const campDir = path.join(brandCampaignsDir, campaignId);
          const bundlePath = path.join(campDir, "artifacts", "04_copy_bundle.json");
          if (!fs.existsSync(bundlePath)) continue;
          let bundle: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(fs.readFileSync(bundlePath, "utf8")) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              bundle = parsed as Record<string, unknown>;
            }
          } catch {
            bundle = {};
          }
          let campaignName: string | undefined;
          try {
            const statePath = path.join(campDir, "campaign_state.json");
            if (fs.existsSync(statePath)) {
              const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as Record<string, unknown>;
              if (typeof state.name === "string") campaignName = state.name;
            }
          } catch {
            // campaign name is optional
          }
          const mastersRaw = Array.isArray(bundle.story_masters)
            ? (bundle.story_masters as Array<Record<string, unknown>>)
            : [];
          const copyItemsRaw = Array.isArray(bundle.copy_items)
            ? (bundle.copy_items as Array<Record<string, unknown>>)
            : [];
          const campAssets = allAssets.filter(
            (asset) => asset.campaign_id === campaignId && asset.brand_id === brandId,
          );
          const assetMatchesItem = (asset: AssetRecord, itemId: string): boolean => {
            const lineage = (asset.lineage ?? {}) as Record<string, unknown>;
            return (
              lineage.item_id === itemId ||
              lineage.copy_item_id === itemId ||
              asset.brief_id === itemId
            );
          };
          const assetMatchesMaster = (asset: AssetRecord, masterId: string): boolean => {
            const lineage = (asset.lineage ?? {}) as Record<string, unknown>;
            return (
              lineage.master_id === masterId ||
              lineage.derived_from_master_id === masterId ||
              lineage.story_master_id === masterId
            );
          };
          const buildDerivative = (item: Record<string, unknown>) => {
            const itemId = typeof item.item_id === "string" ? item.item_id : "";
            const itemAssets = itemId
              ? campAssets.filter((asset) => assetMatchesItem(asset, itemId))
              : [];
            return {
              ...item,
              ...(readDraftText(campDir, item.content_path) !== undefined
                ? { content: readDraftText(campDir, item.content_path) }
                : {}),
              tenant_id: tenant,
              brand_id: brandId,
              campaign_id: campaignId,
              visual_assets: itemAssets,
              assets: itemAssets,
            };
          };
          const masterIds = new Set(
            mastersRaw
              .map((master) => (typeof master.master_id === "string" ? master.master_id : ""))
              .filter(Boolean),
          );
          const masterTrees = mastersRaw.map((master) => {
            const masterId = typeof master.master_id === "string" ? master.master_id : "";
            const derivatives = copyItemsRaw
              .filter((item) => item.derived_from_master_id === masterId)
              .map((item) => buildDerivative(item));
            const derivativeIds = new Set(
              copyItemsRaw
                .filter((item) => item.derived_from_master_id === masterId)
                .map((item) => (typeof item.item_id === "string" ? item.item_id : ""))
                .filter(Boolean),
            );
            const masterAssets = campAssets.filter(
              (asset) =>
                assetMatchesMaster(asset, masterId) ||
                [...derivativeIds].some((itemId) => assetMatchesItem(asset, itemId)),
            );
            return {
              ...master,
              ...(readDraftText(campDir, master.content_path) !== undefined
                ? { content: readDraftText(campDir, master.content_path) }
                : {}),
              tenant_id: tenant,
              brand_id: brandId,
              campaign_id: campaignId,
              ...(campaignName ? { campaign_name: campaignName } : {}),
              derivatives,
              visual_assets: masterAssets,
              assets: masterAssets,
            };
          });
          const unlinked = copyItemsRaw
            .filter((item) => {
              const linked = typeof item.derived_from_master_id === "string" ? item.derived_from_master_id : "";
              return !linked || !masterIds.has(linked);
            })
            .map((item) => buildDerivative(item));
          trees.push(...masterTrees);
          campaigns.push({
            campaign_id: campaignId,
            brand_id: brandId,
            ...(campaignName ? { campaign_name: campaignName } : {}),
            masters: masterTrees,
            unlinked_copy_items: unlinked,
            visual_assets: campAssets,
            assets: campAssets,
          });
        }
      }
    }
    return c.json({
      ok: true,
      tenant,
      trees,
      tree: trees,
      masters: trees,
      story_masters: trees,
      campaigns,
      visual_assets: allAssets,
      assets: allAssets,
    });
  });

  app.post("/api/assets/:tenant/:assetId/rate", async (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const assetIdRaw = c.req.param("assetId") ?? "";
    if (!/^\d+$/.test(assetIdRaw)) return c.json({ ok: false, error: "assetId 必須是整數" }, 400);
    const assetId = Number(assetIdRaw);
    const payload = await readBody(c);
    const tenantDir = path.join(tenantsRoot, tenant);
    if (!fs.existsSync(path.join(tenantDir, "tenant.yaml"))) {
      return c.json({ ok: false, error: `找不到租戶：${tenant}` }, 404);
    }
    const db = CatalogDb.open(tenantDir);
    try {
      let score: number | undefined;
      if (payload.score !== undefined && payload.score !== null && String(payload.score).trim() !== "") {
        const n = Number(payload.score);
        if (!Number.isInteger(n)) return c.json({ ok: false, error: "分數必須是 1 到 5 的整數" }, 400);
        score = n;
      }
      const notes = payload.notes !== undefined ? String(payload.notes) : payload.note !== undefined ? String(payload.note) : undefined;
      const status =
        payload.status !== undefined && String(payload.status).trim() !== ""
          ? (String(payload.status) as "draft" | "approved" | "rejected" | "archived")
          : undefined;
      const asset = rateAsset({ db, tenantDir, assetId, score, notes, status });
      return c.json({ ok: true, asset });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message.includes("找不到 asset") ? 404 : 400;
      return c.json({ ok: false, error: message }, status);
    } finally {
      db.close();
    }
  });

  const MEDIA_TYPES: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".avif": "image/avif",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
  };

  app.get("/files/:tenant/*", (c) => {
    const tenant = requireParam(c, "tenant", "tenant");
    const tenantDir = path.join(tenantsRoot, tenant);
    if (!fs.existsSync(path.join(tenantDir, "tenant.yaml"))) {
      return c.json({ ok: false, error: "找不到租戶" }, 404);
    }
    const rawUrl = new URL(c.req.url).pathname;
    const prefix = `/files/${tenant}/`;
    if (!rawUrl.startsWith(prefix)) return c.json({ ok: false, error: "路徑不合法" }, 400);
    const rawRel = rawUrl.slice(prefix.length);
    if (!rawRel) return c.json({ ok: false, error: "缺少檔案路徑" }, 400);
    if (/%2e|%2f|%5c/i.test(rawRel)) {
      return c.json({ ok: false, error: "禁止 encoded 路徑穿越" }, 403);
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawRel);
    } catch {
      return c.json({ ok: false, error: "URL 編碼不合法" }, 400);
    }
    if (
      decoded.startsWith("/") ||
      decoded.includes("\\") ||
      decoded.includes("\u0000") ||
      decoded.split("/").some((part) => part === "..")
    ) {
      return c.json({ ok: false, error: "路徑穿越被拒絕" }, 403);
    }
    const ext = path.extname(decoded).toLowerCase();
    const contentType = MEDIA_TYPES[ext];
    if (!contentType) {
      return c.json({ ok: false, error: "不允許的媒體副檔名" }, 403);
    }
    try {
      const sandbox = new SandboxFs(tenantDir);
      const abs = sandbox.resolve(decoded);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        return c.json({ ok: false, error: "找不到檔案" }, 404);
      }
      const data = fs.readFileSync(abs);
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: {
          "Content-Type": contentType,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        },
      });
    } catch (error) {
      if (error instanceof SandboxEscapeError) {
        return c.json({ ok: false, error: "路徑跨越沙箱邊界" }, 403);
      }
      return c.json({ ok: false, error: "讀取檔案失敗" }, 400);
    }
  });

  return app;
}

export async function startUiServer(options: StartUiServerOptions = {}): Promise<UiServerHandle> {
  const hostname = options.hostname ?? "127.0.0.1";
  if (!isLoopbackHostname(hostname) && options.allowRemote !== true) {
    throw new Error(
      `mango-pi UI 預設只允許 loopback（127.0.0.1／localhost）；非 loopback 監聽（${hostname}）必須明確加 --allow-remote，且此模式仍是單機 owner 信任邊界，不提供多使用者認證。`,
    );
  }
  const app = createUiApp(options);
  const port = options.port ?? 4310;
  const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const s = serve({ fetch: app.fetch, port, hostname }, (info) => {
      resolve(s);
    });
    s.on("error", (error) => reject(error));
  });
  const address = server.address();
  const actualPort =
    address && typeof address === "object" && "port" in address ? Number(address.port) : port;
  return {
    app,
    port: actualPort,
    url: `http://${hostname}:${actualPort}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        (app as unknown as { __stopA2AWorkerLoop?: () => void }).__stopA2AWorkerLoop?.();
        (server as any).close((error?: Error) => (error ? reject(error) : resolve()));
      }),
  };
}
