import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { parse as parseYaml } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type ToolCall,
} from "@mariozechner/pi-ai";
import { composeSkills } from "../core/runtime/skill-composer";
import { runCheckerGate } from "../core/gates/checker-gate";
import { SandboxFs } from "../core/runtime/sandbox-fs";
import { CampaignEngine } from "../core/engine/state-machine";
import { createUiApp } from "../ui/server";
import { createMockLLM } from "./helpers/mock-llm";
import { makeTempTenantsCopy, mockModel, repoRoot } from "./helpers/test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readSchema(name: string): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(repoRoot(), "registry", "schemas", name), "utf8"),
  ) as Record<string, unknown>;
}

function lastUserText(messages: Array<{ role: string; content: unknown }>): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message || message.role !== "user") continue;
    if (typeof message.content === "string") return message.content;
    if (Array.isArray(message.content)) {
      return message.content
        .map((part: any) => (part?.type === "text" ? part.text : ""))
        .filter(Boolean)
        .join("\n");
    }
  }
  return "";
}

function makeToolStream(content: ToolCall[]) {
  const message: AssistantMessage = {
    role: "assistant",
    content,
    api: "faux",
    provider: "mock",
    model: "mock-model",
    usage: {
      input: 50,
      output: 30,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 80,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "done", reason: "toolUse", message });
  stream.end(message);
  return stream;
}

function cleanupsWithCampaign(campId: string) {
  const temp = makeTempTenantsCopy();
  cleanups.push(temp.cleanup);
  const campDir = path.join(temp.tenantsRoot, "demo-tenant", "campaigns", "nordic-roast", campId);
  fs.mkdirSync(path.join(campDir, "inputs"), { recursive: true });
  fs.mkdirSync(path.join(campDir, "drafts"), { recursive: true });
  fs.mkdirSync(path.join(campDir, "artifacts"), { recursive: true });
  fs.writeFileSync(
    path.join(campDir, "campaign_state.json"),
    JSON.stringify(
      {
        schema_version: 1,
        campaign_id: campId,
        tenant_id: "demo-tenant",
        brand_id: "nordic-roast",
        mode: "pro",
        pipeline_id: "full-launch",
        created_at: "2026-12-23T00:00:00.000Z",
        updated_at: "2026-12-23T00:00:00.000Z",
        inputs_snapshot: [],
        seed_contracts: [],
        stages: {},
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(campDir, "artifacts", "02b_positioning.json"),
    JSON.stringify(
      {
        product_id: "prod_starter_box",
        primary_axis: "use_case",
        secondary_axis: "pain_anxiety",
        positioning_statement: "北歐烘焙體驗盒讓人在家比較不同產區風味。",
        target_segment: "在家手沖愛好者",
        anti_persona: "只買即溶咖啡者",
        value_props: ["4 款單品豆"],
        proof_points: ["20g 單品豆"],
        cta_primary: "https://nordic-roast.example/box",
        report_path: "drafts/02b_positioning.md",
        trigger_scenes: [],
        cost_of_inaction: [],
        top_objections: [],
      },
      null,
      2,
    ),
  );
  return { temp, campDir, campId };
}

describe("M6 模組 1：marketing-psychology 技能掛載", () => {
  it("空 homeSkillsDir 下可從 registry/skills/marketing-psychology 載入", () => {
    const emptyHome = tempDir("mkt-empty-home-");
    const result = composeSkills({
      registryDir: path.join(repoRoot(), "registry"),
      homeSkillsDir: emptyHome,
      names: ["marketing-psychology"],
    });
    expect(result.skills).toHaveLength(1);
    const skill = result.skills[0]!;
    expect(skill.name).toBe("marketing-psychology");
    expect(skill.source).toBe("registry");
    expect(skill.content).toContain("Loss Aversion");
    expect(skill.content).toContain("Cost of Inaction");
    expect(skill.content).toContain("Trigger Scenes");
    expect(skill.content).toContain("Contrast Framing");
    expect(skill.content).toContain("Fear-Mongering");
    expect(
      fs.existsSync(
        path.join(repoRoot(), "tests", "fixtures", "skills", "marketing-psychology", "SKILL.md"),
      ),
    ).toBe(true);
  });
});

describe("M6 模組 2：核心契約 Schema 向後相容升級", () => {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validatePositioning = ajv.compile(readSchema("positioning.schema.json"));
  const validatePlan = ajv.compile(readSchema("campaign_plan.schema.json"));
  const validateReview = ajv.compile(readSchema("review_verdict.schema.json"));

  const positioningBase = {
    product_id: "prod_starter_box",
    primary_axis: "use_case",
    secondary_axis: "pain_anxiety",
    positioning_statement: "把不同產區的精品咖啡整理成體驗盒。",
    target_segment: "在家手沖愛好者",
    anti_persona: "只想買即溶咖啡者",
    value_props: ["4 款單品豆"],
    proof_points: ["20g 單品豆"],
    cta_primary: "https://nordic-roast.example/box",
    report_path: "drafts/02b.md",
  };

  it("positioning：舊版通過、M6 新欄位通過、缺欄位被拒絕", () => {
    expect(validatePositioning(positioningBase)).toBe(true);
    expect(
      validatePositioning({
        ...positioningBase,
        trigger_scenes: [
          {
            scene_id: "scene_1",
            trigger_moment: "朋友送了一盒豆子想自己沖",
            friction: "不知道從哪一款開始",
            emotional_pain: "怕浪費好豆子",
            evidence_basis: "客戶訪談",
          },
        ],
        cost_of_inaction: [
          {
            loss_type: "機會成本",
            what_user_loses: "一直買同款豆子",
            concrete_consequence: "錯過比較產區風味的機會",
            real_stakes_line: "不試，你永遠不知道自己喜歡哪個產區。",
          },
        ],
        axis_playbook: { use_case: "先寫情境再寫機制" },
      }),
    ).toBe(true);
    expect(
      validatePositioning({
        ...positioningBase,
        trigger_scenes: [{ scene_id: "scene_1", trigger_moment: "a", friction: "b" }],
      }),
    ).toBe(false);
    expect(
      validatePositioning({
        ...positioningBase,
        cost_of_inaction: [{ loss_type: "x", what_user_loses: "y", concrete_consequence: "z" }],
      }),
    ).toBe(false);
  });

  const planBase = {
    product_id: "prod_starter_box",
    primary_axis: "use_case",
    funnel_stages: ["Acquisition"],
    channels: [{ channel: "threads", scene: "滑到風味比較貼文時" }],
    assets: [{ type: "copy", channel: "threads" }],
    report_path: "drafts/03.md",
  };

  it("campaign_plan：M6 post_briefs 欄位通過", () => {
    expect(validatePlan(planBase)).toBe(true);
    expect(
      validatePlan({
        ...planBase,
        post_briefs: [
          {
            brief_id: "PB-1",
            platform: "threads",
            carrier_type: "social_post",
            awareness_stage: "cold_problem_aware",
            cold_category_line: "這是一盒可以比較產區風味的咖啡體驗盒。",
            reader_pain_hook: "想比較產區卻不知道從哪開始。",
            single_goal: "讓冷讀者看懂體驗盒",
            single_cta: "查看體驗盒",
            selling_axis: "pain_anxiety",
            stakes_if_ignored: "一直買到不喜歡的豆子，浪費錢與時間。",
            emotional_shift: "無感 → 發現自己一直在浪費 → 想試一次",
          },
        ],
      }),
    ).toBe(true);
  });

  it("review_verdict：persuasion_scorecard 舊版通過、新版通過、非法分數被拒絕", () => {
    const reviewBase = { verdict: "PASS", summary: "通過", issues: [] };
    expect(validateReview(reviewBase)).toBe(true);
    expect(
      validateReview({
        ...reviewBase,
        persuasion_scorecard: {
          clarity: 5,
          scene_immersion: 4,
          stakes_tension: 4,
          action_drive: 4,
          notes: "四軸達標",
        },
      }),
    ).toBe(true);
    for (const bad of [6, 0]) {
      expect(
        validateReview({
          ...reviewBase,
          persuasion_scorecard: {
            clarity: 5,
            scene_immersion: 4,
            stakes_tension: bad,
            action_drive: 4,
          },
        }),
      ).toBe(false);
    }
  });
});

describe("M6 模組 3：Checker Gate 說服力計分卡硬門檻", () => {
  it("verdict=PASS 但 stakes_tension=3 會被程式強制降級 REVISE 並附加 blocker", async () => {
    const dir = tempDir("mkt-m6-checker-");
    const sandbox = new SandboxFs(dir);
    sandbox.writeText("drafts/03_campaign_plan.md", "# 企劃草稿");
    let capturedPrompt = "";
    const streamFn: StreamFn = (_model, context) => {
      capturedPrompt = lastUserText(context.messages as any[]);
      const hasToolResult = context.messages.some((message) => message.role === "toolResult");
      if (hasToolResult) {
        const message: AssistantMessage = {
          role: "assistant",
          content: [],
          api: "faux",
          provider: "mock",
          model: "mock-model",
          usage: {
            input: 10,
            output: 10,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 20,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: Date.now(),
        };
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
        return stream;
      }
      return makeToolStream([
        {
          type: "toolCall",
          id: "call-score",
          name: "submit_contract",
          arguments: {
            verdict: "PASS",
            summary: "合規通過",
            issues: [],
            persuasion_scorecard: {
              clarity: 5,
              scene_immersion: 4,
              stakes_tension: 3,
              action_drive: 4,
            },
          },
        },
      ]);
    };
    const result = await runCheckerGate({
      sandbox,
      roleId: "reviewers/strategy-auditor",
      stageId: "S2_STRATEGY",
      roleOverlay: "企劃審查官規則",
      skillMethodology: "方法論",
      brandNonNegotiables: "品牌規則",
      model: mockModel(),
      schema: readSchema("review_verdict.schema.json"),
      upstreamContracts: {},
      currentContract: { report_path: "drafts/03_campaign_plan.md" },
      drafts: [{ path: "drafts/03_campaign_plan.md", content: "# 企劃草稿" }],
      streamFn,
      breakerConfig: { maxTurns: 3, maxTokens: 100000, maxCostUsd: 1 },
    });
    expect(capturedPrompt).toContain("persuasion_scorecard");
    expect(result.verdict).toBe("REVISE");
    expect(result.contract?.verdict).toBe("REVISE");
    expect(result.issues.some((issue) => issue.category === "persuasion_scorecard_below_threshold")).toBe(true);
    expect(
      (result.contract?.issues as Array<Record<string, unknown>>).some(
        (issue) => issue.category === "persuasion_scorecard_below_threshold",
      ),
    ).toBe(true);
  });
});

describe("M6 模組 5：Gate 1A 攔截不吃光 Checker 自動修訂次數", () => {
  it("Gate1A BLOCK 一次 + Checker REVISE 一次後，仍能自動修訂至第三次 PASS", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const tempRegistry = tempDir("mkt-m6-registry-");
    fs.cpSync(path.join(repoRoot(), "registry"), tempRegistry, { recursive: true });
    const fullPipeline = path.join(tempRegistry, "pipelines", "full-launch.yaml");
    fs.writeFileSync(
      fullPipeline,
      fs.readFileSync(fullPipeline, "utf8").replace("max_auto_revisions: 2", "max_auto_revisions: 1"),
    );

    const mock = createMockLLM({ s3CopyRevisions: 1 });
    let badPhase = 0;
    const streamFn: StreamFn = (model, context, options) => {
      const userText = lastUserText(context.messages as any[]);
      const isChecker = userText.includes("[CHECKER_GATE]");
      const stage = userText.match(/\[STAGE\]\s+(\S+)/)?.[1];
      if (!isChecker && stage === "S3_COPY" && badPhase < 2) {
        const hasWriteResult = context.messages.some(
          (message: any) => message.role === "toolResult" && message.toolName === "write_draft",
        );
        if (!hasWriteResult) {
          badPhase = 1;
          return makeToolStream([
            {
              type: "toolCall",
              id: "bad-write",
              name: "write_draft",
              arguments: {
                relative_path: "drafts/copy_threads_01.md",
                content: "保證有效 北歐烘焙體驗盒 https://nordic-roast.example/box",
              },
            },
          ]);
        }
        badPhase = 2;
        return makeToolStream([
          {
            type: "toolCall",
            id: "bad-submit",
            name: "submit_contract",
            arguments: {
              product_id: "prod_starter_box",
              carrier_type: "social_post",
              copy_items: [
                {
                  item_id: "threads_01",
                  channel: "threads",
                  content_path: "drafts/copy_threads_01.md",
                  carrier_type: "social_post",
                },
              ],
            },
          },
        ]);
      }
      return mock.streamFn(model, context, options);
    };

    const engine = new CampaignEngine({
      tenantsRoot: temp.tenantsRoot,
      registryDir: tempRegistry,
      model: mockModel(),
      streamFn,
    });
    const campId = "camp-m6-gate-revisions";
    await engine.createCampaign({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      mode: "pro",
      url: "https://nordic-roast.example/",
      campaignId: campId,
    });
    let state = await engine.resumeCampaign("demo-tenant", "nordic-roast", campId);
    expect(state.stages.S0_CATALOG?.status).toBe("waiting_gate");
    await engine.approveStage("demo-tenant", "nordic-roast", campId, "S0_CATALOG");
    state = await engine.resumeCampaign("demo-tenant", "nordic-roast", campId);
    expect(state.stages.S1B_PM_PRODUCT?.status).toBe("waiting_gate");
    await engine.approveStage("demo-tenant", "nordic-roast", campId, "S1B_PM_PRODUCT");
    state = await engine.resumeCampaign("demo-tenant", "nordic-roast", campId);
    expect(state.stages.S2_STRATEGY?.status).toBe("waiting_gate");
    await engine.approveStage("demo-tenant", "nordic-roast", campId, "S2_STRATEGY");
    state = await engine.resumeCampaign("demo-tenant", "nordic-roast", campId);
    expect(state.stages.S3_COPY?.status).toBe("waiting_gate");
    expect(state.stages.S3_COPY?.attempts).toBe(3);
    const gateHistory = state.stages.S3_COPY?.gate_history ?? [];
    expect(gateHistory.some((g) => g.action === "gate1a_block")).toBe(true);
    expect(gateHistory.filter((g) => g.action === "checker_review").map((g) => g.verdict)).toEqual([
      "REVISE",
      "PASS",
    ]);
    expect(mock.checkerCounts["S3_COPY:reviewers/copy-auditor"]).toBe(2);
  });
});

describe("M6 模組 6：Harness 痛點／代價訪談回填", () => {
  it("chat 辨識痛點場景與不解決代價，apply 寫入 intel_bank 與 positioning", async () => {
    const { temp, campId } = cleanupsWithCampaign("camp-m6-harness");
    const app = createUiApp({
      tenantsRoot: temp.tenantsRoot,
      registryDir: path.join(repoRoot(), "registry"),
      serveSpa: false,
    });
    const chatRequest = async (message: string) => {
      const res = await app.request("/api/harness/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tenant: "demo-tenant",
          brand: "nordic-roast",
          campId,
          mode: "intel",
          message,
        }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as any;
    };
    const applyProposal = async (proposal: Record<string, unknown>) => {
      const res = await app.request("/api/harness/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tenant: "demo-tenant",
          brand: "nordic-roast",
          campId,
          proposal,
        }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as any;
    };

    const sceneChat = await chatRequest(
      "客戶最常在什麼真實工作或生活瞬間卡住、後悔或白白浪費時間？",
    );
    expect(sceneChat.proposal.kind).toBe("backfill_pain_stakes");
    expect(sceneChat.proposal.field).toBe("trigger_scenes");
    expect(Array.isArray(sceneChat.proposal.trigger_scenes)).toBe(true);
    await applyProposal(sceneChat.proposal);

    const stakeChat = await chatRequest(
      "還沒用我們之前，客戶因為這個問題實際損失了什麼機會、時間或信任成本？",
    );
    expect(stakeChat.proposal.kind).toBe("backfill_pain_stakes");
    expect(stakeChat.proposal.field).toBe("cost_of_inaction");
    await applyProposal(stakeChat.proposal);

    const campDir = path.join(
      temp.tenantsRoot,
      "demo-tenant",
      "campaigns",
      "nordic-roast",
      campId,
    );
    const positioning = JSON.parse(
      fs.readFileSync(path.join(campDir, "artifacts", "02b_positioning.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(Array.isArray(positioning.trigger_scenes)).toBe(true);
    expect((positioning.trigger_scenes as unknown[]).length).toBe(1);
    expect(Array.isArray(positioning.cost_of_inaction)).toBe(true);
    expect((positioning.cost_of_inaction as unknown[]).length).toBe(1);
    const intel = JSON.parse(
      fs.readFileSync(path.join(campDir, "intel_bank.json"), "utf8"),
    ) as { entries: Array<Record<string, unknown>> };
    expect(intel.entries.some((e) => e.kind === "pain_stakes" && e.field === "trigger_scenes")).toBe(true);
    expect(intel.entries.some((e) => e.kind === "pain_stakes" && e.field === "cost_of_inaction")).toBe(true);
  });
});

describe("M6 模組 4：角色 Profile / Overlay / Pipeline 條款", () => {
  const profiles = [
    "registry/roles/pm-product/profile.yaml",
    "registry/roles/strategist/profile.yaml",
    "registry/roles/copywriter/profile.yaml",
    "registry/roles/reviewers/positioning-auditor/profile.yaml",
    "registry/roles/reviewers/strategy-auditor/profile.yaml",
    "registry/roles/reviewers/copy-auditor/profile.yaml",
  ];
  const overlays = [
    "registry/roles/pm-product/overlay.md",
    "registry/roles/strategist/overlay.md",
    "registry/roles/copywriter/overlay.md",
    "registry/roles/reviewers/positioning-auditor/overlay.md",
    "registry/roles/reviewers/strategy-auditor/overlay.md",
    "registry/roles/reviewers/copy-auditor/overlay.md",
  ];
  const pipelines = [
    "registry/pipelines/full-launch.yaml",
    "registry/pipelines/quick-campaign.yaml",
  ];

  it("6 個角色 profile 皆掛載 marketing-psychology", () => {
    for (const rel of profiles) {
      const parsed = parseYaml(
        fs.readFileSync(path.join(repoRoot(), rel), "utf8"),
      ) as { skills?: string[] };
      expect(parsed.skills, rel).toContain("marketing-psychology");
    }
  });

  it("6 個 overlay 與 2 條 pipeline 皆含真實代價、四維賣法切換與 persuasion_scorecard", () => {
    const terms = [
      "marketing-psychology",
      "真實代價",
      "四維賣法切換",
      "persuasion_scorecard",
      "Fear-Mongering",
      "Real Stakes",
    ];
    for (const rel of [...overlays, ...pipelines]) {
      const text = fs.readFileSync(path.join(repoRoot(), rel), "utf8");
      for (const term of terms) {
        expect(text, `${rel} 缺少 ${term}`).toContain(term);
      }
    }
  });

  it("pipeline 的 S1B/S2/S3 與 checker_skills 皆掛載 marketing-psychology", () => {
    for (const rel of pipelines) {
      const parsed = parseYaml(fs.readFileSync(path.join(repoRoot(), rel), "utf8")) as {
        stages?: Array<{ id?: string; skills?: string[]; checker_skills?: string[] }>;
      };
      for (const id of ["S1B_PM_PRODUCT", "S2_STRATEGY", "S3_COPY"]) {
        const stage = parsed.stages?.find((s) => s.id === id);
        expect(stage, `${rel} ${id}`).toBeTruthy();
        expect(stage?.skills, `${rel} ${id} skills`).toContain("marketing-psychology");
        expect(stage?.checker_skills, `${rel} ${id} checker_skills`).toContain("marketing-psychology");
      }
    }
  });
});
