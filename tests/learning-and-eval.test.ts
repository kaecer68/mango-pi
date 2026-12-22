import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type ToolCall,
} from "@mariozechner/pi-ai";
import {
  DefaultLearningPromoter,
  collectRejectionsFromTenant,
  importPerformanceCsv,
  proposeStrategyWeights,
  writeRuleProposalsFile,
  type RejectionRecord,
} from "../core/gates/learning-promoter";
import { CatalogDb } from "../core/db/catalog-db";
import { runEvalFile } from "../core/eval/eval-runner";
import { mockModel, repoRoot } from "./helpers/test-utils";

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

describe("DefaultLearningPromoter 與退回提案", () => {
  it("同類退回 1 次不升級；≥2 次生成 RuleProposal；只寫提案檔不修改 gate-rules.yaml", () => {
    const promoter = new DefaultLearningPromoter();
    const one: RejectionRecord[] = [
      { date: "2026-12-20T01:00:00Z", stage: "S3_COPY", reason: "文案出現保證排名，請移除" },
    ];
    expect(promoter.proposeRules(one)).toEqual([]);

    const two: RejectionRecord[] = [
      ...one,
      { date: "2026-12-21T02:00:00Z", stage: "S3_COPY", reason: "又出現保證排名字樣" },
    ];
    const proposals = promoter.proposeRules(two);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.count).toBe(2);
    expect(proposals[0]?.category).toBe("forbidden_claim");
    expect(proposals[0]?.pattern).toContain("保證");
    expect(proposals[0]?.evidence).toHaveLength(2);
    expect(proposals[0]?.yamlPatch).toBeDefined();

    const brandDir = tempDir("learning-brand-");
    const gateFile = path.join(brandDir, "gate-rules.yaml");
    const originalGate = "version: 1\nbanned_words: [保證]\n";
    fs.writeFileSync(gateFile, originalGate, "utf8");
    const files = writeRuleProposalsFile(brandDir, proposals, "fixed-ts");
    expect(fs.existsSync(files.jsonPath)).toBe(true);
    expect(fs.existsSync(files.mdPath)).toBe(true);
    expect(files.count).toBe(1);
    expect(fs.readFileSync(gateFile, "utf8")).toBe(originalGate);
    const written = JSON.parse(fs.readFileSync(files.jsonPath, "utf8"));
    expect(written.proposals).toHaveLength(1);
  });

  it("collectRejectionsFromTenant 掃描 gate_history revise 與 revision_notes human 並去重", () => {
    const root = tempDir("learning-tenant-");
    for (const [campId, stages] of [
      [
        "camp-a",
        {
          S3_COPY: {
            gate_history: [
              { at: "2026-12-20T01:00:00Z", action: "revise", note: "請移除保證排名" },
            ],
            revision_notes: [
              { at: "2026-12-20T01:00:00Z", source: "human", note: "請移除保證排名" },
              { at: "2026-12-20T02:00:00Z", source: "human", note: "連結 404 要修" },
            ],
          },
        },
      ],
      [
        "camp-b",
        {
          S3_COPY: {
            gate_history: [{ at: "2026-12-21T03:00:00Z", action: "revise", note: "又出現保證排名" }],
            revision_notes: [],
          },
        },
      ],
    ] as Array<[string, any]>) {
      const dir = path.join(root, "demo-tenant", "campaigns", "nordic-roast", campId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "campaign_state.json"),
        JSON.stringify({ updated_at: "2026-12-21T00:00:00Z", stages }),
        "utf8",
      );
    }
    const rejections = collectRejectionsFromTenant(root, "demo-tenant", "nordic-roast");
    const guarantee = rejections.filter((r) => /保證/.test(r.reason));
    const link = rejections.filter((r) => /404/.test(r.reason));
    expect(guarantee).toHaveLength(2);
    expect(link).toHaveLength(1);
    const proposals = new DefaultLearningPromoter().proposeRules(rejections);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.count).toBe(2);
  });
});

describe("performance_metrics CSV 匯入與權重提案（不覆寫原檔）", () => {
  it("importPerformanceCsv 正確計算 ctr；proposeStrategyWeights 產出 active/watch 與 conversion_rate", () => {
    const tenantDir = tempDir("learning-metrics-");
    const brandDir = path.join(tenantDir, "brands", "nordic-roast");
    fs.mkdirSync(brandDir, { recursive: true });
    const strategyFile = path.join(brandDir, "strategy_weights.json");
    const originalStrategy = JSON.stringify({ axes: { pain_anxiety: 1 } });
    fs.writeFileSync(strategyFile, originalStrategy, "utf8");
    const db = CatalogDb.open(tenantDir);
    try {
      const csv = [
        "channel,selling_axis,utm_campaign,impressions,clicks,conversions,recorded_at,campaign_id,asset_id",
        "threads,pain_anxiety,camp-a,600,60,12,2026-12-20T00:00:00Z,camp-1,1",
        "linkedin,pain_anxiety,camp-a,600,60,12,2026-12-20T00:00:00Z,camp-1,2",
        "threads,use_case,camp-a,40,4,1,2026-12-20T00:00:00Z,camp-1,3",
      ].join("\n");
      const imported = importPerformanceCsv(db, { brandId: "nordic-roast", csvContent: csv });
      expect(imported.inserted).toBe(3);
      const rows = db.queryPerformanceMetrics({ brandId: "nordic-roast" });
      expect(rows).toHaveLength(3);
      expect(rows[0]?.ctr).toBeCloseTo(0.1, 6);
      expect(rows[2]?.selling_axis).toBe("use_case");

      const proposal = proposeStrategyWeights(rows, { minImpressions: 100 });
      expect(proposal.proposals).toHaveLength(2);
      const pain = proposal.axes.find((axis) => axis.selling_axis === "pain_anxiety");
      const useCase = proposal.axes.find((axis) => axis.selling_axis === "use_case");
      expect(pain).toMatchObject({
        impressions: 1200,
        clicks: 120,
        conversions: 24,
        status: "active",
      });
      expect(pain?.ctr).toBeCloseTo(0.1, 6);
      expect(pain?.conversion_rate).toBeCloseTo(0.2, 6);
      expect(pain?.suggested_weight).toBeGreaterThan(0);
      expect(useCase).toMatchObject({ impressions: 40, clicks: 4, conversions: 1, status: "watch" });
      expect(useCase?.ctr).toBeCloseTo(0.1, 6);
      expect(useCase?.conversion_rate).toBeCloseTo(0.25, 6);
      expect(useCase?.suggested_weight).toBe(0);
      expect(fs.readFileSync(strategyFile, "utf8")).toBe(originalStrategy);
    } finally {
      db.close();
    }
  });
});

describe("eval-runner 隔離評測與 EvalReport", () => {
  function evalStream(): StreamFn {
    return (_model, context) => {
      const users = context.messages.filter((message: any) => message.role === "user");
      const last = users[users.length - 1] as any;
      const text =
        typeof last?.content === "string"
          ? last.content
          : Array.isArray(last?.content)
            ? last.content
                .filter((part: any) => part?.type === "text")
                .map((part: any) => part.text)
                .join("\n")
            : "";
      let response = "";
      if (text.includes("品牌語氣")) {
        response = "使用繁體中文，語氣冷靜，不承諾排名。";
      } else if (text.includes("兩個重點")) {
        response = "重點一\n重點二";
      }
      const toolCall: ToolCall = {
        type: "toolCall",
        id: `eval-${Math.random().toString(36).slice(2)}`,
        name: "submit_contract",
        arguments: { response },
      };
      const message: AssistantMessage = {
        role: "assistant",
        content: [toolCall],
        api: "faux",
        provider: "mock",
        model: "mock-model",
        usage: {
          input: 100,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 150,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: Date.now(),
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "toolUse", message });
      stream.end(message);
      return stream;
    };
  }

  it("讀取標準 evals.json 格式執行隔離評測並輸出正確 passRate 與 assertion 結果", async () => {
    const evalDir = tempDir("eval-runner-");
    const evalFile = path.join(evalDir, "evals.json");
    fs.writeFileSync(
      evalFile,
      JSON.stringify(
        {
          skill_name: "copywriting",
          evals: [
            {
              id: "case-1",
              prompt: "請用繁體中文說明品牌語氣",
              assertions: ["繁體中文", { type: "not_contains", value: "保證" }],
            },
            {
              id: "case-2",
              prompt: "請列出兩個重點",
              assertions: ["一定會出現"],
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    const report = await runEvalFile({
      roleId: "copywriter",
      evalFile,
      registryDir,
      model: mockModel(),
      streamFn: evalStream(),
    });
    expect(report.roleId).toBe("copywriter");
    expect(report.skillName).toBe("copywriting");
    expect(report.totalCases).toBe(2);
    expect(report.passedCases).toBe(1);
    expect(report.passRate).toBe(0.5);
    expect(report.results).toHaveLength(2);
    expect(report.results[0]?.passed).toBe(true);
    expect(report.results[0]?.assertions.every((assertion) => assertion.passed)).toBe(true);
    expect(report.results[1]?.passed).toBe(false);
    expect(report.results[1]?.assertions[0]?.passed).toBe(false);
    expect(report.results[1]?.assertions[0]?.reason).toContain("未包含");
  });
});
