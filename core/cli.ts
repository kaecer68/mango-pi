#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { Command } from "commander";
import {
  Workspace,
  defaultTenantsRoot,
  initBrand,
  initTenant,
} from "./tenant/workspace";
import {
  CampaignEngine,
  type CampaignState,
} from "./engine/state-machine";
import { TaskRunner } from "./engine/task-runner";
import { runDeterministicGate } from "./gates/deterministic-gate";
import { defaultRegistryDir } from "./tenant/workspace";
import { CatalogDb } from "./db/catalog-db";
import { rateAsset, searchAssets } from "./db/asset-indexer";
import { startUiServer } from "../ui/server";
import { RunManager } from "./runtime/run-manager";
import { VideoPipelineEngine } from "./engine/video-pipeline";
import { ingestInbox } from "./db/inbox-ingestor";
import { publishPostizDraft } from "../adapters/publish/publish-postiz";
import { publishExportPack } from "../adapters/publish/publish-export-pack";
import { DefaultLoopScheduler } from "./engine/loop-scheduler";
import {
  DefaultLearningPromoter,
  collectRejectionsFromTenant,
  importPerformanceCsv,
  proposeStrategyWeights,
  writeRuleProposalsFile,
} from "./gates/learning-promoter";
import { runEvalFile } from "./eval/eval-runner";
import { isHeadlessBotRouterEnabled } from "./runtime/bot-headless";
import { loadLocalEnv } from "./runtime/env-loader";
import { resolveImageAdapter } from "../adapters/image/resolver";
import { defaultMangoPiDir } from "./runtime/agent-factory";
import { createHarnessResponder } from "./runtime/harness-responder";
import { createA2ATaskModelResponder } from "./runtime/a2a-model-responder";

function tenantsRoot(opts: { root?: string }): string {
  return opts.root ?? process.env.MKT_TENANTS_ROOT ?? defaultTenantsRoot();
}

function printJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

function summarizeCampaign(state: CampaignState): Record<string, unknown> {
  return {
    campaign_id: state.campaign_id,
    tenant_id: state.tenant_id,
    brand_id: state.brand_id,
    mode: state.mode,
    pipeline_id: state.pipeline_id,
    product_id: state.product_id ?? null,
    url: state.url ?? null,
    stages: Object.fromEntries(
      Object.entries(state.stages).map(([id, st]) => [
        id,
        {
          status: st.status,
          attempts: st.attempts,
          revision_count: st.revision_count,
          output_paths: st.output_paths,
          last_error: st.last_error ?? null,
        },
      ]),
    ),
  };
}

function parseParams(list: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of list ?? []) {
    const idx = item.indexOf("=");
    if (idx <= 0) {
      out[item] = "true";
    } else {
      out[item.slice(0, idx)] = item.slice(idx + 1);
    }
  }
  return out;
}

async function main(): Promise<void> {
  loadLocalEnv([
    path.join(defaultMangoPiDir(), ".env"),
    path.join(process.cwd(), ".env"),
  ]);
  const program = new Command();
  program
    .name("mkt")
    .description("MANGO-PI CLI（pi-agent-core + pi-ai 多客戶隔離行銷作業系統）")
    .version("1.0.0");

  const tenantCmd = program.command("tenant").description("租戶管理");
  tenantCmd
    .command("init <slug>")
    .description("建立新租戶工作區")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .option("--overwrite", "覆寫既有 tenant.yaml", false)
    .action((slug: string, opts: { root?: string; overwrite?: boolean }) => {
      const result = initTenant({
        slug,
        tenantsRoot: tenantsRoot(opts),
        overwrite: opts.overwrite,
      });
      printJson({ ok: true, tenant_dir: result.tenantDir, tenant_file: result.tenantFile });
    });

  const brandCmd = program.command("brand").description("品牌管理");
  brandCmd
    .command("init <brand>")
    .description("建立新品牌骨架（brand.yaml、gate-rules、design-tokens 等）")
    .requiredOption("--tenant <tenant>", "所屬租戶")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .option("--overwrite", "覆寫既有檔案", false)
    .action((brand: string, opts: { tenant: string; root?: string; overwrite?: boolean }) => {
      const result = initBrand({
        tenant: opts.tenant,
        brand,
        tenantsRoot: tenantsRoot(opts),
        overwrite: opts.overwrite,
      });
      printJson({ ok: true, brand_dir: result.brandDir, created: result.created });
    });

  program
    .command("status")
    .description("顯示租戶與品牌狀態")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action((opts: { tenant: string; root?: string }) => {
      const workspace = new Workspace(tenantsRoot(opts));
      printJson(workspace.getStatus(opts.tenant));
    });

  const campaignCmd = program.command("campaign").description("Artifact-Driven DAG 專案管線");
  campaignCmd
    .command("start")
    .description("啟動 campaign（會執行直至等待人類關卡）")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .requiredOption("--brand <brand>", "品牌 ID")
    .requiredOption("--mode <mode>", "pro 或 lite")
    .option("--url <url>", "網站 URL")
    .option("--from <stage>", "從指定階段切入（需滿足 requires_contracts）")
    .option("--product <productId>", "產品 ID（可作為 --from 的 seed 快照）")
    .option("--campaign-id <id>", "指定 campaign_id")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action(async (opts: {
      tenant: string;
      brand: string;
      mode: string;
      url?: string;
      from?: string;
      product?: string;
      campaignId?: string;
      root?: string;
    }) => {
      if (opts.mode !== "pro" && opts.mode !== "lite") {
        throw new Error(`--mode 只接受 pro 或 lite：${opts.mode}`);
      }
      const engine = new CampaignEngine({ tenantsRoot: tenantsRoot(opts), registryDir: defaultRegistryDir(), imageAdapter: resolveImageAdapter() });
      const result = await engine.startCampaign({
        tenantId: opts.tenant,
        brandId: opts.brand,
        mode: opts.mode,
        url: opts.url,
        from: opts.from,
        productId: opts.product,
        campaignId: opts.campaignId,
      });
      printJson({ ok: true, campaign_dir: result.campaignDir, state: summarizeCampaign(result.state) });
    });

  campaignCmd
    .command("status <campId>")
    .description("查詢 campaign 狀態")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .requiredOption("--brand <brand>", "品牌 ID")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action(async (campId: string, opts: { tenant: string; brand: string; root?: string }) => {
      const engine = new CampaignEngine({ tenantsRoot: tenantsRoot(opts), registryDir: defaultRegistryDir(), imageAdapter: resolveImageAdapter() });
      const state = await engine.getCampaignStatus(opts.tenant, opts.brand, campId);
      printJson(summarizeCampaign(state));
    });

  campaignCmd
    .command("resume <campId>")
    .description("從目前關卡續跑 campaign")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .requiredOption("--brand <brand>", "品牌 ID")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action(async (campId: string, opts: { tenant: string; brand: string; root?: string }) => {
      const engine = new CampaignEngine({ tenantsRoot: tenantsRoot(opts), registryDir: defaultRegistryDir(), imageAdapter: resolveImageAdapter() });
      const state = await engine.resumeCampaign(opts.tenant, opts.brand, campId);
      printJson(summarizeCampaign(state));
    });

  const taskCmd = program.command("task").description("單點任務");
  taskCmd
    .command("run <taskName>")
    .description("執行單點任務（Maker → Gate 1A → Checker）")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .requiredOption("--brand <brand>", "品牌 ID")
    .option("--product <productId>", "產品 ID")
    .option("--param <k=v>", "任務參數，可重複", (value: string, previous: string[]) => [...previous, value], [] as string[])
    .option("--task-id <id>", "指定 task_id")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action(async (taskName: string, opts: {
      tenant: string;
      brand: string;
      product?: string;
      param: string[];
      taskId?: string;
      root?: string;
    }) => {
      const runner = new TaskRunner({ tenantsRoot: tenantsRoot(opts), registryDir: defaultRegistryDir() });
      const result = await runner.runTask({
        tenantId: opts.tenant,
        brandId: opts.brand,
        taskName,
        productId: opts.product,
        params: parseParams(opts.param),
        taskId: opts.taskId,
      });
      printJson({
        ok: result.state.status === "completed",
        task_id: result.taskId,
        task_dir: result.taskDir,
        state: {
          status: result.state.status,
          attempts: result.state.attempts,
          output_paths: result.state.output_paths,
          gate1a: result.state.gate1a ?? null,
          review: result.state.review ?? null,
          error: result.state.error ?? null,
        },
      });
    });

  const gateCmd = program.command("gate").description("關卡操作");
  gateCmd
    .command("check")
    .description("立即執行 Gate 1A 機械檢查")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .requiredOption("--brand <brand>", "品牌 ID")
    .requiredOption("--file <path>", "要檢查的檔案路徑")
    .option("--channel <channel>", "渠道（linkedin / threads / x 等）")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action(async (opts: { tenant: string; brand: string; file: string; channel?: string; root?: string }) => {
      const workspace = new Workspace(tenantsRoot(opts), defaultRegistryDir());
      const brand = workspace.loadBrand(opts.tenant, opts.brand);
      const rules = workspace.loadGateRules(opts.tenant, opts.brand);
      if (!fs.existsSync(opts.file)) throw new Error(`找不到檔案：${opts.file}`);
      const content = fs.readFileSync(opts.file, "utf8");
      const result = await runDeterministicGate({
        rules,
        brand,
        documents: [{ path: opts.file, content, channel: opts.channel }],
        channel: opts.channel,
      });
      printJson(result);
    });

  gateCmd
    .command("approve <campId> <stage>")
    .description("核准指定階段")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .requiredOption("--brand <brand>", "品牌 ID")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action(async (campId: string, stage: string, opts: { tenant: string; brand: string; root?: string }) => {
      const engine = new CampaignEngine({ tenantsRoot: tenantsRoot(opts), registryDir: defaultRegistryDir(), imageAdapter: resolveImageAdapter() });
      const state = await engine.approveStage(opts.tenant, opts.brand, campId, stage);
      printJson(summarizeCampaign(state));
    });

  gateCmd
    .command("revise <campId> <stage>")
    .description("退回指定階段並記錄原因")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .requiredOption("--brand <brand>", "品牌 ID")
    .requiredOption("--note <text>", "退回原因與修改指示")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action(async (campId: string, stage: string, opts: { tenant: string; brand: string; note: string; root?: string }) => {
      const engine = new CampaignEngine({ tenantsRoot: tenantsRoot(opts), registryDir: defaultRegistryDir(), imageAdapter: resolveImageAdapter() });
      const state = await engine.reviseStage(opts.tenant, opts.brand, campId, stage, opts.note);
      printJson(summarizeCampaign(state));
    });

  gateCmd
    .command("force-keep <campId> <stage>")
    .description("對 stale 階段由人類明確 force-keep")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .requiredOption("--brand <brand>", "品牌 ID")
    .requiredOption("--reason <text>", "強制保留原因")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action(async (campId: string, stage: string, opts: { tenant: string; brand: string; reason: string; root?: string }) => {
      const engine = new CampaignEngine({ tenantsRoot: tenantsRoot(opts), registryDir: defaultRegistryDir(), imageAdapter: resolveImageAdapter() });
      const state = await engine.forceKeepStage(opts.tenant, opts.brand, campId, stage, opts.reason);
      printJson(summarizeCampaign(state));
    });

  program
    .command("ui")
    .description("啟動本地輕量審批工作台")
    .option("--port <port>", "監聽埠", "4310")
    .option("--host <host>", "監聽主機", "127.0.0.1")
    .option("--allow-remote", "允許非 loopback 監聽（單機 owner 信任邊界，不提供多使用者認證）", false)
    .option("--allow-remote-a2a", "非 loopback 監聽時明確允許 A2A 路由（預設關閉）", false)
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action(async (opts: { port: string; host: string; root?: string; allowRemote?: boolean; allowRemoteA2A?: boolean }) => {
      const rootDir = tenantsRoot(opts);
      const registryDir = defaultRegistryDir();
      const runManager = new RunManager({ tenantsRoot: rootDir, registryDir });
      const reconciled = runManager.reconcileStaleLocks();
      if (reconciled.repaired > 0) {
        console.log(`[run-manager] 已修復 stale run locks：${reconciled.repaired} 筆`);
      }
      // 生產入口：只有 core/cli.ts ui 明確建立並注入真 responder；
      // startUiServer/createUiApp 預設仍為 offline deterministic（P0 隔離）。
      // 金鑰缺失/模型失敗時 responder 呼叫期才拋錯，server 降級 offline_rules。
      let harnessResponder;
      try {
        harnessResponder = createHarnessResponder({
          configPath: path.join(defaultMangoPiDir(), "mkt.config.yaml"),
        }).responder;
      } catch {
        harnessResponder = undefined;
      }
      let a2aTaskResponder;
      if (process.env.MANGO_A2A === "1") {
        try {
          a2aTaskResponder = createA2ATaskModelResponder({
            configPath: path.join(defaultMangoPiDir(), "mkt.config.yaml"),
          });
        } catch {
          a2aTaskResponder = undefined;
        }
      }
      const handle = await startUiServer({
        tenantsRoot: rootDir,
        registryDir,
        port: Number(opts.port),
        hostname: opts.host,
        ...(opts.allowRemote ? { allowRemote: true } : {}),
        ...(opts.allowRemoteA2A ? { allowRemoteA2A: true } : {}),
        runManager,
        harnessResponder,
        ...(a2aTaskResponder
          ? { a2aTaskResponder, a2aWorkerLoop: true }
          : {}),
      });
      printJson({ ok: true, url: handle.url, port: handle.port });
    });

  const assetsCmd = program.command("assets").description("租戶素材庫操作");
  assetsCmd
    .command("search")
    .description("搜尋租戶素材庫")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .option("--brand <brand>", "品牌 ID")
    .option("--axis <axis>", "賣法軸")
    .option("--ratio <ratio>", "比例（如 4:5）")
    .option("--status <status>", "狀態")
    .option("--min-score <n>", "最低評分")
    .option("--commercial-only", "僅列出已商業授權素材", false)
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action((opts: {
      tenant: string;
      brand?: string;
      axis?: string;
      ratio?: string;
      status?: string;
      minScore?: string;
      commercialOnly?: boolean;
      root?: string;
    }) => {
      const workspace = new Workspace(tenantsRoot(opts), defaultRegistryDir());
      workspace.loadTenant(opts.tenant);
      const db = CatalogDb.open(workspace.tenantDir(opts.tenant));
      try {
        const filter = {
          ...(opts.brand ? { brandId: opts.brand } : {}),
          ...(opts.axis ? { axis: opts.axis } : {}),
          ...(opts.ratio ? { ratio: opts.ratio } : {}),
          ...(opts.status ? { status: opts.status } : {}),
          ...(opts.minScore !== undefined ? { minScore: Number(opts.minScore) } : {}),
          ...(opts.commercialOnly ? { commercialClearedOnly: true } : {}),
        };
        const assets = searchAssets(db, filter);
        printJson({ ok: true, tenant: opts.tenant, filters: filter, assets });
      } finally {
        db.close();
      }
    });

  assetsCmd
    .command("rate <assetId>")
    .description("為素材評分與更新狀態")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .option("--score <1-5>", "評分 1–5")
    .option("--status <status>", "狀態（approved / rejected）")
    .option("--note <text>", "評語")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action((assetIdRaw: string, opts: {
      tenant: string;
      score?: string;
      status?: string;
      note?: string;
      root?: string;
    }) => {
      const workspace = new Workspace(tenantsRoot(opts), defaultRegistryDir());
      workspace.loadTenant(opts.tenant);
      if (!/^\d+$/.test(assetIdRaw)) throw new Error(`assetId 必須是整數：${assetIdRaw}`);
      const db = CatalogDb.open(workspace.tenantDir(opts.tenant));
      try {
        const asset = rateAsset({
          db,
          tenantDir: workspace.tenantDir(opts.tenant),
          assetId: Number(assetIdRaw),
          ...(opts.score !== undefined ? { score: Number(opts.score) } : {}),
          ...(opts.note !== undefined ? { notes: opts.note } : {}),
          ...(opts.status !== undefined
            ? { status: opts.status as "draft" | "approved" | "rejected" | "archived" }
            : {}),
        });
        printJson({ ok: true, asset });
      } finally {
        db.close();
      }
    });

  program
    .command("ledger")
    .description("查詢租戶 usage_ledger 費用彙總")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .option("--campaign <campaignId>", "只看指定 campaign")
    .option("--role <roleId>", "只看指定 role")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action((opts: { tenant: string; campaign?: string; role?: string; root?: string }) => {
      const workspace = new Workspace(tenantsRoot(opts), defaultRegistryDir());
      workspace.loadTenant(opts.tenant);
      const db = CatalogDb.open(workspace.tenantDir(opts.tenant));
      try {
        const summary = db.summarizeUsage({
          ...(opts.campaign ? { campaignId: opts.campaign } : {}),
          ...(opts.role ? { roleId: opts.role } : {}),
        });
        printJson({ ok: true, tenant: opts.tenant, ...summary });
      } finally {
        db.close();
      }
    });

  // ===== M3 commands =====
  const videoCmd = program.command("video").description("影音四步鏈（Gate V1 / V2）");
  videoCmd
    .command("start")
    .description("啟動影音四步鏈並執行 Gate V1")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .requiredOption("--brand <brand>", "品牌 ID")
    .requiredOption("--campaign <campaignId>", "Campaign ID")
    .option("--brief <topic>", "影音主題簡述")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action(async (opts: { tenant: string; brand: string; campaign: string; brief?: string; root?: string }) => {
      const engine = new VideoPipelineEngine({
        tenantsRoot: tenantsRoot(opts),
        registryDir: defaultRegistryDir(),
      });
      const state = await engine.start({
        tenantId: opts.tenant,
        brandId: opts.brand,
        campaignId: opts.campaign,
        brief: opts.brief,
      });
      printJson({ ok: true, state });
    });

  videoCmd
    .command("approve <gate>")
    .description("核准影音關卡（v1 或 v2）")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .requiredOption("--brand <brand>", "品牌 ID")
    .requiredOption("--campaign <campaignId>", "Campaign ID")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action(async (gate: string, opts: { tenant: string; brand: string; campaign: string; root?: string }) => {
      if (gate !== "v1" && gate !== "v2") throw new Error("gate 只接受 v1 或 v2");
      const engine = new VideoPipelineEngine({
        tenantsRoot: tenantsRoot(opts),
        registryDir: defaultRegistryDir(),
      });
      const state = await engine.approveGate(opts.tenant, opts.brand, opts.campaign, gate);
      printJson({ ok: true, state });
    });

  videoCmd
    .command("resume")
    .description("依 video_state 續跑影音四步鏈")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .requiredOption("--brand <brand>", "品牌 ID")
    .requiredOption("--campaign <campaignId>", "Campaign ID")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action(async (opts: { tenant: string; brand: string; campaign: string; root?: string }) => {
      const engine = new VideoPipelineEngine({
        tenantsRoot: tenantsRoot(opts),
        registryDir: defaultRegistryDir(),
      });
      const state = await engine.resume(opts.tenant, opts.brand, opts.campaign);
      printJson({ ok: true, state });
    });

  program
    .command("ingest")
    .description("掃描 assets/inbox 並回流媒體與 client_feedback")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .option("--brand <brand>", "預設品牌 ID")
    .option("--campaign <campaignId>", "預設 Campaign ID")
    .option("--status <status>", "入庫狀態 draft / approved")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action(async (opts: {
      tenant: string;
      brand?: string;
      campaign?: string;
      status?: string;
      root?: string;
    }) => {
      const result = await ingestInbox({
        tenantId: opts.tenant,
        brandId: opts.brand,
        campaignId: opts.campaign,
        status: opts.status as "draft" | "approved" | undefined,
        tenantsRoot: tenantsRoot(opts),
        registryDir: defaultRegistryDir(),
      });
      printJson({ ok: true, ...result });
    });

  const publishCmd = program.command("publish").description("分發與客戶審批交付");
  publishCmd
    .command("postiz-draft")
    .description("建立 Postiz Draft（嚴格租戶憑證命名空間隔離）")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .requiredOption("--brand <brand>", "品牌 ID")
    .requiredOption("--campaign <campaignId>", "Campaign ID")
    .option("--integration-id <id>", "Postiz integration ID")
    .option("--content <text>", "貼文內容")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action(async (opts: {
      tenant: string;
      brand: string;
      campaign: string;
      integrationId?: string;
      content?: string;
      root?: string;
    }) => {
      const workspace = new Workspace(tenantsRoot(opts), defaultRegistryDir());
      const tenant = workspace.loadTenant(opts.tenant);
      const campaignDir = path.join(
        workspace.tenantDir(opts.tenant),
        "campaigns",
        opts.brand,
        opts.campaign,
      );
      let content = opts.content;
      if (!content) {
        const draftsDir = path.join(campaignDir, "drafts");
        if (fs.existsSync(draftsDir)) {
          const files = fs.readdirSync(draftsDir).filter((f) => f.endsWith(".md")).sort();
          content = files
            .map((f) => fs.readFileSync(path.join(draftsDir, f), "utf8"))
            .join("\n\n");
        }
      }
      const db = CatalogDb.open(workspace.tenantDir(opts.tenant));
      try {
        const assets = db.queryAssets({ brandId: opts.brand, campaignId: opts.campaign });
        const result = await publishPostizDraft({
          tenant,
          campaignId: opts.campaign,
          content: content ?? "",
          assets,
          integrationId: opts.integrationId,
          tracePath: path.join(campaignDir, "trace.jsonl"),
          db,
        });
        printJson(result);
      } finally {
        db.close();
      }
    });

  publishCmd
    .command("export-pack")
    .description("產出單檔離線 HTML 客戶審批包")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .requiredOption("--brand <brand>", "品牌 ID")
    .requiredOption("--campaign <campaignId>", "Campaign ID")
    .option("--out <path>", "輸出路徑")
    .option("--allow-uncleared-internal", "允許未商業授權素材（內部預覽）", false)
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action((opts: {
      tenant: string;
      brand: string;
      campaign: string;
      out?: string;
      allowUnclearedInternal?: boolean;
      root?: string;
    }) => {
      const workspace = new Workspace(tenantsRoot(opts), defaultRegistryDir());
      const brandCfg = workspace.loadBrand(opts.tenant, opts.brand);
      const tenantDir = workspace.tenantDir(opts.tenant);
      const campaignDir = path.join(tenantDir, "campaigns", opts.brand, opts.campaign);
      const draftsDir = path.join(campaignDir, "drafts");
      let copyDrafts: Array<{ path: string; title?: string; content: string }> = [];
      if (fs.existsSync(draftsDir)) {
        copyDrafts = fs
          .readdirSync(draftsDir)
          .filter((f) => f.endsWith(".md"))
          .sort()
          .map((f) => ({
            path: `drafts/${f}`,
            content: fs.readFileSync(path.join(draftsDir, f), "utf8"),
          }));
      }
      let positioningSummary = "";
      const positioningFile = path.join(campaignDir, "artifacts", "02b_positioning.json");
      if (fs.existsSync(positioningFile)) {
        try {
          const positioning = JSON.parse(fs.readFileSync(positioningFile, "utf8")) as any;
          positioningSummary = String(positioning.positioning_statement ?? "");
        } catch {
          positioningSummary = "";
        }
      }
      let assets: Array<any> = [];
      const dbFile = path.join(tenantDir, "assets", "catalog.db");
      if (fs.existsSync(dbFile)) {
        const db = CatalogDb.open(tenantDir);
        try {
          assets = db.queryAssets({ brandId: opts.brand, campaignId: opts.campaign });
        } finally {
          db.close();
        }
      }
      const outPath =
        opts.out ?? path.join(campaignDir, "review_pack.html");
      const result = publishExportPack({
        tenantId: opts.tenant,
        brandId: opts.brand,
        campaignId: opts.campaign,
        brandName: brandCfg.name,
        positioningSummary,
        copyDrafts,
        assets,
        tenantDir,
        allowUnclearedInternal: opts.allowUnclearedInternal === true,
        outPath,
      });
      printJson({
        ok: true,
        outPath: result.outPath,
        includedAssets: result.includedAssets,
        internalPreview: result.internalPreview,
        htmlBytes: Buffer.byteLength(result.html, "utf8"),
      });
    });

  const loopsCmd = program.command("loops").description("週期性維運迴圈");
  loopsCmd
    .command("tick")
    .description("由 OS 排程觸發的短生命週期迴圈 tick")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .option("--brand <brand>", "品牌 ID")
    .option("--loop <loopId>", "指定迴圈 ID")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action(async (opts: { tenant: string; brand?: string; loop?: string; root?: string }) => {
      const workspace = new Workspace(tenantsRoot(opts), defaultRegistryDir());
      const tenant = workspace.loadTenant(opts.tenant);
      const loopsDir = path.join(defaultRegistryDir(), "loops");
      const allLoopIds = fs
        .readdirSync(loopsDir)
        .filter((f) => f.endsWith(".yaml"))
        .map((f) => f.replace(/\.yaml$/, ""))
        .sort();
      if (tenant.loops_enabled !== true) {
        printJson({
          ok: true,
          tenant_id: opts.tenant,
          status: "skipped_disabled",
          results: [
            {
              loop_id: opts.loop ?? "all",
              tenant_id: opts.tenant,
              brand_id: opts.brand ?? null,
              status: "skipped_disabled",
              detail: "tenant.yaml loops_enabled 非 true（Kill Switch 生效）",
            },
          ],
        });
        return;
      }
      const scheduler = new DefaultLoopScheduler({
        workspace,
        registryDir: defaultRegistryDir(),
      });
      const loopIds = opts.loop ? [opts.loop] : allLoopIds;
      const brands = opts.brand ? [opts.brand] : workspace.listBrands(opts.tenant);
      const results = [];
      for (const brandId of brands) {
        for (const loopId of loopIds) {
          results.push(await scheduler.tick(opts.tenant, brandId, loopId));
        }
      }
      printJson({ ok: true, tenant_id: opts.tenant, results });
    });

  loopsCmd
    .command("halt")
    .description("緊急停止租戶所有迴圈（tenant.yaml loops_enabled=false）")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action((opts: { tenant: string; root?: string }) => {
      const workspace = new Workspace(tenantsRoot(opts), defaultRegistryDir());
      const tenantDir = workspace.tenantDir(opts.tenant);
      const file = path.join(tenantDir, "tenant.yaml");
      if (!fs.existsSync(file)) throw new Error(`找不到 tenant.yaml：${file}`);
      const parsed = (parseYaml(fs.readFileSync(file, "utf8")) ?? {}) as Record<string, unknown>;
      parsed.loops_enabled = false;
      fs.writeFileSync(file, stringifyYaml(parsed), "utf8");
      printJson({ ok: true, tenant_id: opts.tenant, loops_enabled: false });
    });

  program
    .command("optimize")
    .description("成效復盤與自我進化提案（不覆寫原設定檔）")
    .requiredOption("--tenant <tenant>", "租戶 ID")
    .requiredOption("--brand <brand>", "品牌 ID")
    .option("--metrics-csv <path>", "成效 CSV 路徑")
    .option("--min-impressions <n>", "最低曝光門檻", "100")
    .option("--root <tenantsDir>", "租戶資料根目錄")
    .action((opts: {
      tenant: string;
      brand: string;
      metricsCsv?: string;
      minImpressions?: string;
      root?: string;
    }) => {
      const workspace = new Workspace(tenantsRoot(opts), defaultRegistryDir());
      workspace.loadTenant(opts.tenant);
      const brandDir = workspace.brandDir(opts.tenant, opts.brand);
      const tenantDir = workspace.tenantDir(opts.tenant);
      const db = CatalogDb.open(tenantDir);
      try {
        let imported: Record<string, unknown> | null = null;
        if (opts.metricsCsv) {
          if (!fs.existsSync(opts.metricsCsv)) throw new Error(`找不到 metrics CSV：${opts.metricsCsv}`);
          imported = {
            ...importPerformanceCsv(db, {
              brandId: opts.brand,
              csvContent: fs.readFileSync(opts.metricsCsv, "utf8"),
            }),
          } as Record<string, unknown>;
        }
        const metrics = db.queryPerformanceMetrics({ brandId: opts.brand });
        const weightProposal = proposeStrategyWeights(metrics, {
          minImpressions: Number(opts.minImpressions ?? 100),
        });
        const proposalsDir = path.join(brandDir, "proposals");
        fs.mkdirSync(proposalsDir, { recursive: true });
        const ts = new Date().toISOString().replace(/[:.]/g, "-");
        const weightProposalPath = path.join(
          proposalsDir,
          `strategy_weights-proposal-${ts}.json`,
        );
        fs.writeFileSync(
          weightProposalPath,
          JSON.stringify(weightProposal, null, 2) + "\n",
          "utf8",
        );
        const rejections = collectRejectionsFromTenant(
          workspace.tenantsRoot,
          opts.tenant,
          opts.brand,
        );
        const ruleProposals = new DefaultLearningPromoter().proposeRules(rejections);
        const ruleFiles = writeRuleProposalsFile(brandDir, ruleProposals, ts);
        printJson({
          ok: true,
          tenant_id: opts.tenant,
          brand_id: opts.brand,
          imported_metrics: imported,
          metrics_count: metrics.length,
          strategy_weights_proposal_path: weightProposalPath,
          strategy_weights_proposal: weightProposal,
          rejections_collected: rejections.length,
          rule_proposals: ruleProposals,
          rule_proposal_files: ruleFiles,
          note: "僅產出提案檔，未覆寫 strategy_weights.json 或 gate-rules.yaml",
        });
      } finally {
        db.close();
      }
    });

  program
    .command("eval")
    .description("執行角色離線回歸評測（相容 ~/.agents/skills/*/evals/evals.json）")
    .requiredOption("--role <roleId>", "角色 ID")
    .requiredOption("--eval-file <path>", "evals.json 路徑")
    .option("--tenant <tenant>", "租戶 ID")
    .option("--brand <brand>", "品牌 ID")
    .option("--out <path>", "可選：寫出 EvalReport JSON")
    .action(async (opts: { role: string; evalFile: string; tenant?: string; brand?: string; out?: string }) => {
      // Phase 2B（flag on）：eval bot resolver 需要 tenant context；flag off 時不改變舊行為。
      const headlessTenantContext =
        opts.tenant && isHeadlessBotRouterEnabled({})
          ? {
              tenantId: opts.tenant,
              tenantDir: path.join(tenantsRoot({}), opts.tenant),
            }
          : {};
      const report = await runEvalFile({
        roleId: opts.role,
        evalFile: opts.evalFile,
        registryDir: defaultRegistryDir(),
        ...headlessTenantContext,
      });
      if (opts.out) {
        fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
        fs.writeFileSync(opts.out, JSON.stringify(report, null, 2) + "\n", "utf8");
      }
      printJson(report);
    });

  await program.parseAsync(process.argv);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`錯誤：${message}\n`);
  process.exitCode = 1;
});
