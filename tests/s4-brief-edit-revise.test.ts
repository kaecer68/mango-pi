import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { AssistantMessage, ToolCall } from "@mariozechner/pi-ai";
import { createAssistantMessageEventStream } from "@mariozechner/pi-ai";
import { CampaignEngine, type CampaignState } from "../core/engine/state-machine";
import { ConflictError, ValidationError, sha256Text } from "../core/runtime/yaml-guard";
import { createDemoWorkspace, type DemoWorkspace } from "./helpers/m4a-fixture";
import { writeLegacyTestRoleBindings } from "./helpers/test-utils";

const fixtures: DemoWorkspace[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

function makeToolCall(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { type: "toolCall", id, name, arguments: args };
}

function makeAssistantMessage(content: ToolCall[]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "faux",
    provider: "mock",
    model: "mock-model",
    usage: {
      input: 1000,
      output: 200,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1200,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
    timestamp: Date.now(),
  };
}

function buildStream(message: AssistantMessage) {
  const stream = createAssistantMessageEventStream();
  stream.push({
    type: "done",
    reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
    message,
  });
  stream.end(message);
  return stream;
}

function userText(messages: Array<{ role: string; content: unknown }>): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return m.content
        .map((part: any) => (part?.type === "text" ? part.text : ""))
        .filter(Boolean)
        .join("\n");
    }
  }
  return "";
}

function makeBriefArtifact(): Record<string, unknown> {
  return {
    report_path: "drafts/05_art_brief.md",
    brief_items: [
      {
        brief_id: "card_a",
        source_copy_ref: "threads_01",
        asset_type: "social_graphic",
        render_strategy: "direct_image",
        aspect_ratio: "4:5",
        dimensions: { width: 1080, height: 1350 },
        visual_concept: {
          subject: "合成產品示意",
          mood: "明亮",
          color_palette: ["#ffffff", "#111111"],
          negative_constraints: ["不捏造"],
        },
        selling_axis: "use_case",
      },
      {
        brief_id: "card_b",
        source_copy_ref: "threads_02",
        asset_type: "poster",
        render_strategy: "hybrid_bg_plus_layout",
        aspect_ratio: "1:1",
        dimensions: { width: 1080, height: 1080 },
        layout_grammar: {
          family: "floating_card",
          alignment: "left",
          surface_style: "light_clean",
          accent_variant: "primary",
          badge_position: "top_left",
        },
        visual_concept: {
          subject: "原始示意圖",
          mood: "沉穩",
          color_palette: ["#f5f5f5"],
          negative_constraints: ["不捏造"],
        },
        typography_overlay: {
          enabled: true,
          headline: "原卡片標題",
          subheadline: "原副標",
          cta_badge: "查看",
        },
        selling_axis: "product_feature",
      },
    ],
  };
}

async function setupCampaign(streamFn?: StreamFn) {
  const fixture = createDemoWorkspace("mkt-s4-");
  fixtures.push(fixture);
  writeLegacyTestRoleBindings(fixture.root, fixture.tenantId);
  const engine = new CampaignEngine({
    tenantsRoot: fixture.root,
    registryDir: path.join(process.cwd(), "registry"),
    streamFn,
    recordToCatalog: false,
  });
  const created = await engine.createCampaign({
    tenantId: fixture.tenantId,
    brandId: fixture.brandId,
    mode: "pro",
    productId: fixture.productId,
    campaignId: "camp-s4",
  });
  const campaignDir = created.campaignDir;
  const brief = makeBriefArtifact();
  fs.mkdirSync(path.join(campaignDir, "artifacts"), { recursive: true });
  fs.mkdirSync(path.join(campaignDir, "drafts"), { recursive: true });
  const artifactRel = "artifacts/05_art_brief.json";
  const draftRel = "drafts/05_art_brief.md";
  const briefRaw = `${JSON.stringify(brief, null, 2)}\n`;
  fs.writeFileSync(path.join(campaignDir, artifactRel), briefRaw, "utf8");
  fs.writeFileSync(path.join(campaignDir, draftRel), "初始視覺簡報草稿", "utf8");
  const statePath = path.join(campaignDir, "campaign_state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as CampaignState;
  state.stages.S0_CATALOG!.status = "approved";
  state.stages.S1A_PM_MACRO!.status = "approved";
  state.stages.S1B_PM_PRODUCT!.status = "approved";
  state.stages.S2_STRATEGY!.status = "approved";
  state.stages.S3_COPY!.status = "approved";
  const s4 = state.stages.S4_CREATIVE!;
  s4.status = "waiting_gate";
  s4.attempts = 1;
  s4.output_paths = [artifactRel, draftRel];
  s4.output_hashes = {
    [artifactRel]: sha256Text(briefRaw),
    [draftRel]: sha256Text("初始視覺簡報草稿"),
  };
  const s5 = state.stages.S5_PRODUCTION!;
  s5.status = "approved";
  s5.input_hashes = { [artifactRel]: sha256Text(briefRaw) };
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  return { fixture, engine, campaignDir, brief, briefRaw, artifactRel, draftRel };
}

describe("S4 Art Brief 卡片微調與局部退回", () => {
  it("樂觀鎖 expectedSha256 不符時拋 ConflictError(409) 且不寫入", async () => {
    const { engine, fixture, campaignDir, artifactRel, briefRaw } = await setupCampaign();
    await expect(
      engine.updateArtBriefItem(
        fixture.tenantId,
        fixture.brandId,
        "camp-s4",
        "card_b",
        { selling_axis: "pain_anxiety" },
        "0".repeat(64),
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      engine.updateArtBriefItem(
        fixture.tenantId,
        fixture.brandId,
        "camp-s4",
        "card_b",
        { selling_axis: "pain_anxiety" },
        sha256Text(briefRaw),
      ),
    ).resolves.toBeTruthy();
    expect(fs.readFileSync(path.join(campaignDir, artifactRel), "utf8")).not.toBe(briefRaw);
  });

  it("typography_overlay 含禁用詞時 Gate 1A BLOCK -> ValidationError(422) 拒絕寫入", async () => {
    const { engine, fixture, campaignDir, artifactRel, briefRaw } = await setupCampaign();
    const error = await engine
      .updateArtBriefItem(
        fixture.tenantId,
        fixture.brandId,
        "camp-s4",
        "card_b",
        { typography_overlay: { headline: "保證第一名" } },
        sha256Text(briefRaw),
      )
      .then(
        () => null,
        (caught) => caught as ValidationError,
      );
    expect(error).toBeInstanceOf(ValidationError);
    expect(error?.statusCode).toBe(422);
    expect((error?.detail as { verdict?: string })?.verdict).toBe("BLOCK");
    expect(fs.readFileSync(path.join(campaignDir, artifactRel), "utf8")).toBe(briefRaw);
  });

  it("合法修改通過並更新 hash、Gate 1A、output_hashes 與下游 stale", async () => {
    const { engine, fixture, campaignDir, artifactRel, briefRaw } = await setupCampaign();
    const result = await engine.updateArtBriefItem(
      fixture.tenantId,
      fixture.brandId,
      "camp-s4",
      "card_b",
      {
        typography_overlay: {
          enabled: true,
          headline: "安全標題",
          subheadline: "清楚副標",
          cta_badge: "開始查看",
        },
        selling_axis: "pain_anxiety",
      },
      sha256Text(briefRaw),
    );
    expect(result.sha256).not.toBe(sha256Text(briefRaw));
    expect(result.brief_item.typography_overlay).toMatchObject({
      headline: "安全標題",
      subheadline: "清楚副標",
      cta_badge: "開始查看",
    });
    expect(result.gate1a?.verdict).not.toBe("BLOCK");
    const writtenRaw = fs.readFileSync(path.join(campaignDir, artifactRel), "utf8");
    expect(sha256Text(writtenRaw)).toBe(result.sha256);
    const state = engine.loadCampaignState(fixture.tenantId, fixture.brandId, "camp-s4");
    expect(state.stages.S4_CREATIVE?.output_hashes[artifactRel]).toBe(result.sha256);
    expect(state.stages.S5_PRODUCTION?.status).toBe("stale");
  });

  it("reviseArtBriefItem 只重寫目標卡片；Maker 試圖刪改他卡時程式層原封保留", async () => {
    const calls: string[] = [];
    const revisedTarget = {
      ...(makeBriefArtifact().brief_items as Array<Record<string, unknown>>)[0]!,
      typography_overlay: {
        enabled: true,
        headline: "新修正標題",
        subheadline: "修正副標",
        cta_badge: "查看",
      },
    };
    const streamFn: StreamFn = (_model, context) => {
      const prompt = userText(context.messages as any[]);
      if (prompt.includes("[CHECKER_GATE]")) {
        calls.push("checker");
        return buildStream(
          makeAssistantMessage([
            makeToolCall("call-checker", "submit_contract", {
              verdict: "PASS",
              summary: "局部修訂通過，鎖定卡片未被更動。",
              issues: [],
            }),
          ]),
        );
      }
      calls.push("maker");
      const hasWrite = context.messages.some(
        (m: any) => m.role === "toolResult" && m.toolName === "write_draft",
      );
      if (!hasWrite) {
        return buildStream(
          makeAssistantMessage([
            makeToolCall("call-write", "write_draft", {
              relative_path: "drafts/05_art_brief.md",
              content: "更新後視覺簡報草稿",
            }),
          ]),
        );
      }
      // 故意只提交目標卡片（刪除 card_b）並放入一個外來卡片，企圖篡改鎖定內容。
      return buildStream(
        makeAssistantMessage([
          makeToolCall("call-submit", "submit_contract", {
            report_path: "drafts/05_art_brief.md",
            brief_items: [
              revisedTarget,
              { ...revisedTarget, brief_id: "card_b", selling_axis: "tampered" },
              { ...revisedTarget, brief_id: "intruder" },
            ],
          }),
        ]),
      );
    };
    const { engine, fixture, campaignDir, brief, artifactRel } = await setupCampaign(streamFn);
    const originalCardB = (brief.brief_items as Array<Record<string, unknown>>)[1]!;
    const state = await engine.reviseArtBriefItem(
      fixture.tenantId,
      fixture.brandId,
      "camp-s4",
      "card_a",
      "請增強主視覺的層次與可讀性",
    );
    expect(calls).toContain("maker");
    expect(calls).toContain("checker");
    const updated = JSON.parse(
      fs.readFileSync(path.join(campaignDir, artifactRel), "utf8"),
    ) as { brief_items: Array<Record<string, unknown>> };
    expect(updated.brief_items).toHaveLength(2);
    const updatedB = updated.brief_items.find((item) => item.brief_id === "card_b");
    expect(updatedB).toEqual(originalCardB);
    const updatedA = updated.brief_items.find((item) => item.brief_id === "card_a");
    expect((updatedA?.typography_overlay as Record<string, unknown>)?.headline).toBe("新修正標題");
    expect(state.stages.S4_CREATIVE?.status).toBe("waiting_gate");
    const history = state.stages.S4_CREATIVE?.gate_history ?? [];
    expect(history.some((entry: any) => entry.action === "art_brief_revise_gate1a")).toBe(true);
    expect(history.some((entry: any) => entry.action === "checker_review")).toBe(true);
    expect(state.stages.S5_PRODUCTION?.status).toBe("stale");
    const trace = fs.readFileSync(path.join(campaignDir, "trace.jsonl"), "utf8");
    expect(trace).toContain("revise-maker");
    expect(trace).toContain("revise-checker");
  });
});
