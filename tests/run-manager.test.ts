import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RunManager } from "../core/runtime/run-manager";
import { ConflictError } from "../core/runtime/yaml-guard";

function makeTempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mkt-runmgr-"));
}

function makeCampaignDir(root: string): string {
  const dir = path.join(root, "demo-tenant", "campaigns", "nordic-roast", "camp-1");
  fs.mkdirSync(path.join(dir, "artifacts"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "campaign_state.json"),
    JSON.stringify({
      schema_version: 1,
      campaign_id: "camp-1",
      tenant_id: "demo-tenant",
      brand_id: "nordic-roast",
      mode: "pro",
      pipeline_id: "full-launch",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      inputs_snapshot: [],
      seed_contracts: [],
      stages: {
        S1A_PM_MACRO: {
          status: "running",
          role: "pm-macro",
          schema: "macro_market.schema.json",
          artifact: "02a_macro_market.json",
          requires_contracts: [],
          provides: "macro_market@v1",
          input_hashes: {},
          output_paths: [],
          output_hashes: {},
          gate_history: [],
          revision_notes: [],
          revision_count: 0,
          attempts: 1,
        },
      },
    }),
    "utf8",
  );
  return dir;
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("RunManager", () => {
  it("同 Campaign 併發 startRun 拋出 409 ConflictError，且鎖與 meta/events 正確寫入與清除", async () => {
    const root = makeTempRoot();
    roots.push(root);
    const campaignDir = makeCampaignDir(root);
    const manager = new RunManager({
      tenantsRoot: root,
      registryDir: path.join(process.cwd(), "registry"),
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const info = await manager.startRun({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-1",
      action: "demo",
      fn: async ({ emit, abortSignal }) => {
        expect(abortSignal.aborted).toBe(false);
        await gate;
        emit({ type: "log", message: "working" });
      },
    });
    expect(info.status).toBe("running");
    const lockPath = path.join(campaignDir, "run_lock.json");
    expect(fs.existsSync(lockPath)).toBe(true);
    const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    expect(lock.run_id).toBe(info.run_id);
    expect(lock.pid).toBe(process.pid);
    expect(fs.existsSync(path.join(campaignDir, "runs", info.run_id, "meta.json"))).toBe(true);
    expect(fs.existsSync(path.join(campaignDir, "runs", info.run_id, "events.jsonl"))).toBe(true);

    await expect(
      manager.startRun({
        tenantId: "demo-tenant",
        brandId: "nordic-roast",
        campaignId: "camp-1",
        action: "duplicate",
        fn: async () => {},
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    const received: string[] = [];
    manager.subscribe(info.run_id, (event) => received.push(event.type));
    release();
    const done = await manager.waitForRun(info.run_id, 3000);
    expect(done?.status).toBe("completed");
    expect(fs.existsSync(lockPath)).toBe(false);
    const meta = JSON.parse(
      fs.readFileSync(path.join(campaignDir, "runs", info.run_id, "meta.json"), "utf8"),
    );
    expect(meta.status).toBe("completed");
    expect(meta.ended_at).toBeTruthy();
    const events = manager.readEvents(info.run_id);
    expect(events.map((e) => e.type)).toContain("run_start");
    expect(events.map((e) => e.type)).toContain("log");
    expect(events.map((e) => e.type)).toContain("run_end");
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(received).toContain("log");
    expect(received).toContain("run_end");
    expect(manager.listRuns({ tenantId: "demo-tenant" }).some((r) => r.run_id === info.run_id)).toBe(true);
  });

  it("reconcileStaleLocks 修復死 pid 的 running 階段與 meta，活 pid 不動", async () => {
    const root = makeTempRoot();
    roots.push(root);
    const campaignDir = makeCampaignDir(root);
    fs.mkdirSync(path.join(campaignDir, "runs", "run-dead"), { recursive: true });
    fs.writeFileSync(
      path.join(campaignDir, "runs", "run-dead", "meta.json"),
      JSON.stringify({
        run_id: "run-dead",
        tenant_id: "demo-tenant",
        brand_id: "nordic-roast",
        campaign_id: "camp-1",
        action: "demo",
        status: "running",
        pid: 999999,
        started_at: new Date().toISOString(),
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(campaignDir, "run_lock.json"),
      JSON.stringify({
        run_id: "run-dead",
        pid: 999999,
        stage_id: "S1A_PM_MACRO",
        started_at: new Date().toISOString(),
        action: "demo",
      }),
      "utf8",
    );
    const manager = new RunManager({
      tenantsRoot: root,
      registryDir: path.join(process.cwd(), "registry"),
    });
    const result = manager.reconcileStaleLocks();
    expect(result.repaired).toBe(1);
    expect(result.items[0]?.campaign_id).toBe("camp-1");
    expect(result.items[0]?.stages).toContain("S1A_PM_MACRO");
    expect(fs.existsSync(path.join(campaignDir, "run_lock.json"))).toBe(false);
    const state = JSON.parse(fs.readFileSync(path.join(campaignDir, "campaign_state.json"), "utf8"));
    expect(state.stages.S1A_PM_MACRO.status).toBe("interrupted");
    expect(state.stages.S1A_PM_MACRO.gate_history.at(-1).action).toBe("interrupted");
    const meta = JSON.parse(
      fs.readFileSync(path.join(campaignDir, "runs", "run-dead", "meta.json"), "utf8"),
    );
    expect(meta.status).toBe("interrupted");
    const deadRun = manager.getRun("run-dead");
    expect(deadRun?.status).toBe("interrupted");

    // 活 pid 的鎖不被移除
    fs.writeFileSync(
      path.join(campaignDir, "run_lock.json"),
      JSON.stringify({
        run_id: "run-alive",
        pid: process.pid,
        stage_id: null,
        started_at: new Date().toISOString(),
        action: "alive",
      }),
      "utf8",
    );
    expect(manager.reconcileStaleLocks().repaired).toBe(0);
    expect(fs.existsSync(path.join(campaignDir, "run_lock.json"))).toBe(true);
  });

  it("run 失敗時 sanitize error、events/meta 不含絕對路徑，並回收 running 階段", async () => {
    const root = makeTempRoot();
    roots.push(root);
    const campaignDir = makeCampaignDir(root);
    const statePath = path.join(campaignDir, "campaign_state.json");
    const seeded = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
      stages: Record<string, Record<string, unknown>>;
    };
    seeded.stages.S1A_PM_MACRO = { ...seeded.stages.S1A_PM_MACRO, status: "pending" };
    seeded.stages.S0_CATALOG = {
      ...seeded.stages.S1A_PM_MACRO,
      status: "running",
      role: "site-crawler",
      schema: "product_catalog.schema.json",
      artifact: "01_product_catalog.json",
      provides: "product_catalog@v1",
    };
    fs.writeFileSync(statePath, JSON.stringify(seeded, null, 2), "utf8");

    const manager = new RunManager({
      tenantsRoot: root,
      registryDir: path.join(process.cwd(), "registry"),
    });
    const info = await manager.startRun({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-1",
      action: "failure-demo",
      fn: async () => {
        throw new Error("找不到 skill：demo（/Users/demo/secret/path/file.md）");
      },
    });
    const done = await manager.waitForRun(info.run_id, 3000);
    expect(done?.status).toBe("failed");
    const meta = JSON.parse(
      fs.readFileSync(path.join(campaignDir, "runs", info.run_id, "meta.json"), "utf8"),
    ) as { status: string; error?: string };
    expect(meta.status).toBe("failed");
    expect(meta.error).toBeTruthy();
    expect(meta.error).not.toContain("/Users/demo/secret/path");
    expect(meta.error).toContain("file.md");

    const events = manager.readEvents(info.run_id);
    const runEnd = events.find((event) => event.type === "run_end") as
      | { error?: string; status?: string }
      | undefined;
    expect(runEnd?.status).toBe("failed");
    expect(runEnd?.error).toBeTruthy();
    expect(runEnd?.error).not.toContain("/Users/demo/secret/path");

    const after = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
      stages: Record<string, { status: string; last_error?: string; gate_history?: Array<{ action?: string; source?: string }> }>;
    };
    expect(after.stages.S0_CATALOG?.status).toBe("interrupted");
    expect(after.stages.S0_CATALOG?.last_error).toBeTruthy();
    expect(after.stages.S0_CATALOG?.last_error).not.toContain("/Users/demo/secret/path");
    expect(after.stages.S0_CATALOG?.last_error).toContain("file.md");
    expect(after.stages.S0_CATALOG?.gate_history?.at(-1)?.action).toBe("failed");
    expect(after.stages.S0_CATALOG?.gate_history?.at(-1)?.source).toBe("run-manager");
  });

  it("abort 會觸發 AbortSignal、最終狀態為 aborted、events 保存且鎖被清除", async () => {
    const root = makeTempRoot();
    roots.push(root);
    const campaignDir = makeCampaignDir(root);
    const manager = new RunManager({
      tenantsRoot: root,
      registryDir: path.join(process.cwd(), "registry"),
    });
    const info = await manager.startRun({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      campaignId: "camp-1",
      action: "long",
      fn: ({ abortSignal, emit }) =>
        new Promise<void>((resolve) => {
          abortSignal.addEventListener(
            "abort",
            () => {
              emit({ type: "log", message: "saw-abort" });
              resolve();
            },
            { once: true },
          );
        }),
    });
    expect(manager.abort(info.run_id)).toBe(true);
    const done = await manager.waitForRun(info.run_id, 3000);
    expect(done?.status).toBe("aborted");
    expect(fs.existsSync(path.join(campaignDir, "run_lock.json"))).toBe(false);
    const events = manager.readEvents(info.run_id);
    expect(events.map((e) => e.type)).toContain("abort_requested");
    expect(events.map((e) => e.type)).toContain("log");
    expect(events.at(-1)?.type).toBe("run_end");
    expect(manager.abort(info.run_id)).toBe(false);
  });
});
