import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import {
  DefaultLoopScheduler,
  validateLoopSpec,
} from "../core/engine/loop-scheduler";
import { CatalogDb } from "../core/db/catalog-db";
import { makeTempTenantsCopy, repoRoot } from "./helpers/test-utils";

const registryDir = path.join(repoRoot(), "registry");
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setLoopsEnabled(tenantYaml: string, enabled: boolean): void {
  const text = fs.readFileSync(tenantYaml, "utf8");
  const updated = /loops_enabled:\s*(true|false)/.test(text)
    ? text.replace(/loops_enabled:\s*(true|false)/, `loops_enabled: ${enabled}`)
    : `${text}\nloops_enabled: ${enabled}\n`;
  fs.writeFileSync(tenantYaml, updated, "utf8");
}

function setupTenant(): { temp: ReturnType<typeof makeTempTenantsCopy>; tenantYaml: string; brandYaml: string } {
  const temp = makeTempTenantsCopy();
  cleanups.push(temp.cleanup);
  return {
    temp,
    tenantYaml: path.join(temp.tenantsRoot, "demo-tenant", "tenant.yaml"),
    brandYaml: path.join(
      temp.tenantsRoot,
      "demo-tenant",
      "brands",
      "nordic-roast",
      "brand.yaml",
    ),
  };
}

describe("DefaultLoopScheduler 9 要素、Kill Switch、鎖與冪等", () => {
  it("9 要素缺漏（缺 stop_bailout）直接拋錯拒絕執行", async () => {
    const { temp } = setupTenant();
    const registry = tempDir("loops-broken-registry-");
    fs.mkdirSync(path.join(registry, "loops"), { recursive: true });
    fs.writeFileSync(
      path.join(registry, "loops", "broken-loop.yaml"),
      `id: broken-loop
name: broken
check_cadence: daily
acts_when: always
purpose: test
skills: [analytics]
steps: [step 1]
self_check: ok
state_idempotency: key
output: report.md
`,
      "utf8",
    );
    const scheduler = new DefaultLoopScheduler({ tenantsRoot: temp.tenantsRoot, registryDir: registry });
    await expect(
      scheduler.tick("demo-tenant", "nordic-roast", "broken-loop", { signals: [{ key: "s1" }] }),
    ).rejects.toThrow(/stop_bailout|9 要素/);
  });

  it("tenant.yaml loops_enabled=false 時回 skipped_disabled（Kill Switch）", async () => {
    const { temp } = setupTenant();
    const scheduler = new DefaultLoopScheduler({ tenantsRoot: temp.tenantsRoot, registryDir });
    const result = await scheduler.tick("demo-tenant", "nordic-roast", "weekly-competitor-watch", {
      probe: () => [{ key: "should-not-run" }],
    });
    expect(result.status).toBe("skipped_disabled");
  });

  it("loop_locks 併發鎖：未過期不可重入、過期可接管，scheduler 遇鎖回 locked", async () => {
    const { temp, tenantYaml } = setupTenant();
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const db = CatalogDb.open(tenantDir);
    try {
      const t0 = new Date("2026-12-21T00:00:00.000Z");
      expect(
        db.acquireLoopLock("demo-tenant", "nordic-roast", "weekly-competitor-watch", "owner-1", 300, t0),
      ).toBe(true);
      expect(
        db.acquireLoopLock("demo-tenant", "nordic-roast", "weekly-competitor-watch", "owner-2", 300, t0),
      ).toBe(false);
      const later = new Date(t0.getTime() + 301_000);
      expect(
        db.acquireLoopLock("demo-tenant", "nordic-roast", "weekly-competitor-watch", "owner-2", 300, later),
      ).toBe(true);
      db.releaseLoopLock("demo-tenant", "nordic-roast", "weekly-competitor-watch", "owner-1");
      const stillOwner2 = db.db
        .prepare("SELECT owner FROM loop_locks WHERE loop_id = ?")
        .get("weekly-competitor-watch") as any;
      expect(stillOwner2.owner).toBe("owner-2");
      db.releaseLoopLock("demo-tenant", "nordic-roast", "weekly-competitor-watch", "owner-2");
      expect(
        db.acquireLoopLock("demo-tenant", "nordic-roast", "weekly-competitor-watch", "owner-3", 300, later),
      ).toBe(true);
      db.releaseLoopLock("demo-tenant", "nordic-roast", "weekly-competitor-watch", "owner-3");

      setLoopsEnabled(tenantYaml, true);
      expect(
        db.acquireLoopLock("demo-tenant", "nordic-roast", "campaign-postmortem", "holder", 300),
      ).toBe(true);
      const scheduler = new DefaultLoopScheduler({ tenantsRoot: temp.tenantsRoot, registryDir, db });
      const locked = await scheduler.tick(
        "demo-tenant",
        "nordic-roast",
        "campaign-postmortem",
        { signals: [{ key: "should-be-locked" }] },
      );
      expect(locked.status).toBe("locked");
      db.releaseLoopLock("demo-tenant", "nordic-roast", "campaign-postmortem", "holder");
    } finally {
      db.close();
    }
  });

  it("同一異常訊號連跑：第一次 completed 產草稿，冷卻內 skipped_cooldown，冷卻後 skipped_noop 不重複產出", async () => {
    const { temp, tenantYaml } = setupTenant();
    setLoopsEnabled(tenantYaml, true);
    const scheduler = new DefaultLoopScheduler({ tenantsRoot: temp.tenantsRoot, registryDir });
    const t0 = new Date("2026-12-21T10:00:00.000Z");
    const signals = [{ key: "competitor-issue-1", severity: "warn" as const, message: "競品推出新的體驗盒方案" }];
    const first = await scheduler.tick(
      "demo-tenant",
      "nordic-roast",
      "weekly-competitor-watch",
      { signals, now: t0 },
    );
    expect(first.status).toBe("completed");
    expect(first.output_path).toBeTruthy();
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    expect(fs.existsSync(path.join(tenantDir, first.output_path!))).toBe(true);
    const runsDir = path.join(tenantDir, "loops", "nordic-roast", "weekly-competitor-watch", "runs");
    expect(fs.readdirSync(runsDir)).toHaveLength(1);

    const second = await scheduler.tick(
      "demo-tenant",
      "nordic-roast",
      "weekly-competitor-watch",
      { signals, now: new Date(t0.getTime() + 60_000) },
    );
    expect(second.status).toBe("skipped_cooldown");

    const third = await scheduler.tick(
      "demo-tenant",
      "nordic-roast",
      "weekly-competitor-watch",
      { signals, now: new Date(t0.getTime() + 7 * 3600 * 1000) },
    );
    expect(third.status).toBe("skipped_noop");
    expect(fs.readdirSync(runsDir)).toHaveLength(1);
    const state = JSON.parse(
      fs.readFileSync(path.join(tenantDir, "loops", "nordic-roast", "weekly-competitor-watch", "state.json"), "utf8"),
    );
    expect(state.handled_keys).toContain("competitor-issue-1");
  });

  it("compliance_level=strict_financial 強制回 escalated，僅寫入待人工確認報告", async () => {
    const { temp, tenantYaml, brandYaml } = setupTenant();
    setLoopsEnabled(tenantYaml, true);
    const brandText = fs.readFileSync(brandYaml, "utf8").replace(
      /compliance_level:\s*standard/,
      "compliance_level: strict_financial",
    );
    fs.writeFileSync(brandYaml, brandText, "utf8");
    const scheduler = new DefaultLoopScheduler({ tenantsRoot: temp.tenantsRoot, registryDir });
    const result = await scheduler.tick("demo-tenant", "nordic-roast", "weekly-competitor-watch", {
      signals: [{ key: "strict-1", severity: "critical", message: "需人工確認的金融合規異常" }],
      now: new Date("2026-12-21T11:00:00.000Z"),
    });
    expect(result.status).toBe("escalated");
    expect(result.output_path).toContain("_escalated.md");
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const content = fs.readFileSync(path.join(tenantDir, result.output_path!), "utf8");
    expect(content).toContain("高合規風險");
    expect(content).toContain("待人工確認");
  });

  it("2 個首發迴圈 YAML 通過 9 要素校驗；campaign-postmortem 可讀 metrics 產出提案且不覆寫原檔", async () => {
    for (const loopId of ["weekly-competitor-watch", "campaign-postmortem"]) {
      const spec = parseYaml(
        fs.readFileSync(path.join(registryDir, "loops", `${loopId}.yaml`), "utf8"),
      );
      expect(() => validateLoopSpec(spec, loopId)).not.toThrow();
    }
    const { temp, tenantYaml } = setupTenant();
    setLoopsEnabled(tenantYaml, true);
    const tenantDir = path.join(temp.tenantsRoot, "demo-tenant");
    const strategyFile = path.join(tenantDir, "brands", "nordic-roast", "strategy_weights.json");
    const originalStrategy = fs.readFileSync(strategyFile, "utf8");
    const db = CatalogDb.open(tenantDir);
    try {
      db.recordPerformanceMetric({
        brand_id: "nordic-roast",
        channel: "threads",
        selling_axis: "pain_anxiety",
        impressions: 120,
        clicks: 12,
        conversions: 2,
        recorded_at: "2026-12-20T00:00:00.000Z",
      });
      db.recordPerformanceMetric({
        brand_id: "nordic-roast",
        channel: "threads",
        selling_axis: "use_case",
        impressions: 30,
        clicks: 3,
        conversions: 0,
        recorded_at: "2026-12-20T00:00:00.000Z",
      });
      const scheduler = new DefaultLoopScheduler({ tenantsRoot: temp.tenantsRoot, registryDir, db });
      const result = await scheduler.tick("demo-tenant", "nordic-roast", "campaign-postmortem", {
        now: new Date("2026-12-21T12:00:00.000Z"),
      });
      expect(result.status).toBe("completed");
      expect(result.output_path).toBeTruthy();
      expect(result.proposal_path).toBeTruthy();
      const proposal = JSON.parse(
        fs.readFileSync(path.join(tenantDir, result.proposal_path!), "utf8"),
      );
      const axes = proposal.axes as any[];
      const pain = axes.find((a) => a.selling_axis === "pain_anxiety");
      const useCase = axes.find((a) => a.selling_axis === "use_case");
      expect(pain.status).toBe("active");
      expect(pain.ctr).toBeCloseTo(0.1, 6);
      expect(pain.suggested_weight).toBeGreaterThan(0);
      expect(useCase.status).toBe("watch");
      expect(useCase.suggested_weight).toBe(0);
      expect(fs.readFileSync(strategyFile, "utf8")).toBe(originalStrategy);
    } finally {
      db.close();
    }
  });
});
