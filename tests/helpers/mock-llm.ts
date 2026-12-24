import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { AssistantMessage, ToolCall } from "@mariozechner/pi-ai";
import { createAssistantMessageEventStream } from "@mariozechner/pi-ai";

export interface MockCall {
  kind: "maker" | "checker" | "unknown";
  role?: string;
  stage?: string;
  task?: string;
  /** 實際送出的模型（provider/model）；SSOT §9.2 maker/checker 各自 binding 驗證用。 */
  modelProvider?: string;
  modelId?: string;
  userPrompt: string;
  systemPrompt: string;
  messageCount: number;
  toolNames: string[];
}

export interface MockLLM {
  streamFn: StreamFn;
  calls: MockCall[];
  checkerCounts: Record<string, number>;
  /** 強制某次 S3 copy-auditor 先 REVISE 幾次再 PASS */
  s3CopyRevisions: number;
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

const SAFE_NORDIC_COPY_V1 =
  "想在家有系統地比較不同產區的風味，可以從北歐烘焙的精品咖啡體驗盒開始。每盒 4 款 20g 單品咖啡豆，附風味卡與建議沖煮參數，慢慢找出自己喜歡的產區與處理法。查看內容：https://nordic-roast.example/box #咖啡體驗盒";

const SAFE_NORDIC_COPY_V2 =
  "此版本已依審查意見修訂。想在家有系統地比較不同產區的風味，可以從北歐烘焙的精品咖啡體驗盒開始。每盒 4 款 20g 單品咖啡豆，附風味卡與建議沖煮參數，慢慢找出自己喜歡的產區與處理法。下一步：https://nordic-roast.example/box #咖啡體驗盒";

const SAFE_NORDIC_LINKEDIN =
  "北歐烘焙把不同產區的精品咖啡整理成雙週體驗盒，每盒 4 款 20g 單品咖啡豆，附風味卡與建議沖煮參數。想在家慢慢比較風味時，可以先從體驗盒開始；之後想固定收到喜歡的產區，也能依偏好調整或暫停雙週續訂。了解方案與內容：https://nordic-roast.example/box #咖啡體驗盒";

const SAFE_NORDIC_THREADS =
  "想在家慢慢比較不同產區的風味？北歐烘焙體驗盒每盒 4 款 20g 單品咖啡豆，附風味卡與建議沖煮參數。喜歡的產區也能透過雙週續訂繼續收到，可依偏好調整或暫停。查看內容：https://nordic-roast.example/box #咖啡體驗盒";

export function createMockLLM(options?: { s3CopyRevisions?: number }): MockLLM {
  const calls: MockCall[] = [];
  const checkerCounts: Record<string, number> = {};
  const s3CopyRevisions = options?.s3CopyRevisions ?? 1;
  let idCounter = 0;
  const nextId = (prefix: string): string => `${prefix}-${++idCounter}`;

  const streamFn: StreamFn = (model, context, streamOptions) => {
    const systemPrompt = context.systemPrompt ?? "";
    const modelProvider = (model as { provider?: string } | undefined)?.provider;
    const modelId = (model as { id?: string } | undefined)?.id;
    const userPrompt = lastUserText(context.messages as any[]);
    const isChecker = userPrompt.includes("[CHECKER_GATE]");
    const stageMatch =
      userPrompt.match(/\[STAGE\]\s+(\S+)/) ?? userPrompt.match(/\[CHECKER_GATE\]\s+階段：(\S+)/);
    const taskMatch = userPrompt.match(/\[TASK\]\s+(\S+)/);
    const roleMatch = userPrompt.match(/執行角色：([^\n]+)/);
    const role = roleMatch?.[1]?.trim();
    const stage = stageMatch?.[1]?.trim();
    const task = taskMatch?.[1]?.trim();
    const kind: MockCall["kind"] = isChecker ? "checker" : role ? "maker" : "unknown";
    calls.push({
      kind,
      role,
      stage,
      task,
      modelProvider,
      modelId,
      userPrompt,
      systemPrompt,
      messageCount: context.messages.length,
      toolNames: (context.tools ?? []).map((tool) => tool.name),
    });

    const toolResults = context.messages.filter((m: any) => m.role === "toolResult") as any[];
    const hasWriteResult = toolResults.some((m) => m.toolName === "write_draft");
    const finishToolCalls = (draftCalls: ToolCall[], submitCalls: ToolCall[]) => {
      const chosen = hasWriteResult
        ? submitCalls
        : draftCalls.length > 0
          ? draftCalls
          : submitCalls;
      return buildStream(makeAssistantMessage(chosen));
    };

    if (isChecker) {
      const key = `${task ?? stage ?? "unknown"}:${role ?? "checker"}`;
      checkerCounts[key] = (checkerCounts[key] ?? 0) + 1;
      const callIndex = checkerCounts[key];
      let verdict: "PASS" | "REVISE" = "PASS";
      let summary = "審查通過，未發現阻擋問題。";
      let issues: Array<Record<string, unknown>> = [
        { severity: "info", category: "clarity", message: "已逐項檢查，無阻擋項目。" },
      ];
      if (!task && stage === "S3_COPY" && (role ?? "").includes("copy-auditor") && callIndex <= s3CopyRevisions) {
        verdict = "REVISE";
        summary = "主 CTA 需要更明確的一行行動指引，且請維持繁體中文可掃讀。";
        issues = [
          {
            severity: "warn",
            category: "structure",
            location: "copy_items",
            message: "主 CTA 沒有獨立成句，請把行動指引寫清楚。",
            suggestion: "在文案結尾加入獨立一行 CTA，並保留品牌指定連結。",
          },
        ];
      }
      const toolCall = makeToolCall(nextId("call"), "submit_contract", {
        verdict,
        summary,
        issues,
      });
      return buildStream(makeAssistantMessage([toolCall]));
    }

    // Task mode
    if (task) {
      if (task === "social-batch" || task === "landing-copy-fix") {
        const revised = /修訂要求（若有）\n(?!無)/.test(userPrompt);
        if (task === "social-batch") {
          const linkContent = revised
            ? SAFE_NORDIC_LINKEDIN.replace("了解方案與內容：", "修訂版行動指引：")
            : SAFE_NORDIC_LINKEDIN;
          const draftCalls = [
            makeToolCall(nextId("call"), "write_draft", {
              relative_path: "drafts/copy_linkedin_01.md",
              content: linkContent,
            }),
            makeToolCall(nextId("call"), "write_draft", {
              relative_path: "drafts/copy_threads_01.md",
              content: SAFE_NORDIC_THREADS,
            }),
          ];
          const submitCalls = [
            makeToolCall(nextId("call"), "submit_contract", {
              product_id: "prod_starter_box",
              carrier_type: "social_post",
              copy_items: [
                {
                  item_id: "linkedin_01",
                  channel: "linkedin",
                  content_path: "drafts/copy_linkedin_01.md",
                  carrier_type: "social_post",
                },
                {
                  item_id: "threads_01",
                  channel: "threads",
                  content_path: "drafts/copy_threads_01.md",
                  carrier_type: "social_post",
                },
              ],
            }),
          ];
          return finishToolCalls(draftCalls, submitCalls);
        }
        const draftCalls = [
          makeToolCall(nextId("call"), "write_draft", {
            relative_path: "drafts/copy_landing_01.md",
            content: SAFE_NORDIC_LINKEDIN,
          }),
        ];
        const submitCalls = [
          makeToolCall(nextId("call"), "submit_contract", {
            product_id: "prod_starter_box",
            carrier_type: "social_post",
            copy_items: [
              {
                item_id: "landing_01",
                channel: "linkedin",
                content_path: "drafts/copy_landing_01.md",
                carrier_type: "social_post",
              },
            ],
          }),
        ];
        return finishToolCalls(draftCalls, submitCalls);
      }
      // council-review fallback
      const verdict = makeToolCall(nextId("call"), "submit_contract", {
        verdict: "PASS",
        summary: "顧問對撞後形成共識與分歧紀錄。",
        issues: [{ severity: "info", category: "council", message: "保留反對派風險提醒。" }],
      });
      return buildStream(makeAssistantMessage([verdict]));
    }

    // Stage mode (nordic-roast pipeline)
    const revised = /修訂要求（若有）\n(?!無)/.test(userPrompt);
    const draftCalls: ToolCall[] = [];
    const submitCalls: ToolCall[] = [];
    const draft = (relative_path: string, content: string) =>
      draftCalls.push(makeToolCall(nextId("call"), "write_draft", { relative_path, content }));
    const submit = (manifest: Record<string, unknown>) =>
      submitCalls.push(makeToolCall(nextId("call"), "submit_contract", manifest));

    if (stage === "S0_CATALOG") {
      draft(
        "drafts/00_site_audit.md",
        "# 站點盤點\n\n抽樣首頁、產品頁與訂購條款。全站可辨識 2 個產品：精品咖啡體驗盒、企業禮盒。",
      );
      submit({
        site_url: "https://nordic-roast.example/",
        site_audit: {
          pages_sampled: 6,
          files_checked: ["首頁", "產品頁", "訂購條款"],
          summary: "抽樣檢查完成，主要入口為精品咖啡體驗盒。",
          issues: [],
        },
        products: [
          {
            product_id: "prod_starter_box",
            name: "精品咖啡體驗盒",
            category: "咖啡體驗盒",
            description: "4 款單品咖啡豆，附風味卡與沖煮建議。",
            source_urls: ["https://nordic-roast.example/box"],
          },
          {
            product_id: "prod_corporate_gift",
            name: "企業禮盒",
            category: "企業贈禮",
            description: "可搭配品牌卡片與客製化說明卡的咖啡禮盒。",
            source_urls: ["https://nordic-roast.example/corporate"],
          },
        ],
        selected_product_id: "prod_starter_box",
        report_path: "drafts/00_site_audit.md",
      });
    } else if (stage === "S1A_PM_MACRO") {
      draft("drafts/02a_macro_market.md", "# 市場總監\n\n市場、競品與 SWOT 摘要。");
      submit({
        market_summary: "台灣咖啡愛好者開始關注可在家比較產區風味的體驗盒，但多數通路缺少清楚的沖煮參數與風味說明。",
        competitors: [
          { name: "既有咖啡禮盒品牌", note: "客戶現行做法，品項多但缺少風味卡與沖煮建議。" },
          { name: "訂閱制咖啡服務", note: "提供定期配送，但較少一次比較多產區的體驗盒。" },
        ],
        swot: {
          strengths: ["附風味卡與沖煮建議", "可切換續訂或單次體驗"],
          weaknesses: ["品牌尚未建立"],
          opportunities: ["在家手沖社群持續成長"],
          threats: ["低價即溶咖啡替代"],
        },
        gaps: ["缺少可重複比較產區風味的入門體驗"],
        report_path: "drafts/02a_macro_market.md",
      });
    } else if (stage === "S1B_PM_PRODUCT") {
      draft("drafts/02b_positioning.md", "# 產品經理定位\n\n主軸：痛點焦慮；副軸：使用情境。");
      submit({
        product_id: "prod_starter_box",
        primary_axis: "pain_anxiety",
        secondary_axis: "use_case",
        positioning_statement: "把不同產區的精品咖啡整理成可在家慢慢比較的體驗盒，附沖煮建議與風味卡。",
        target_segment: "喜歡在家手沖、想有系統嘗試不同產區的咖啡愛好者。",
        anti_persona: "只想買即溶咖啡或追求低價大量囤貨的消費者。",
        value_props: ["每盒 4 款 20g 單品咖啡豆", "風味卡標示產區與處理法", "附建議沖煮參數"],
        proof_points: ["每盒 4 款 20g 單品咖啡豆", "附風味卡與建議沖煮參數"],
        cta_primary: "https://nordic-roast.example/box",
        cta_secondary: "https://nordic-roast.example/subscription",
        report_path: "drafts/02b_positioning.md",
      });
    } else if (stage === "S2_STRATEGY") {
      draft("drafts/03_campaign_plan.md", "# 行銷企劃\n\nAARRR 路徑、5 屏線框與渠道矩陣。");
      submit({
        product_id: "prod_starter_box",
        primary_axis: "pain_anxiety",
        funnel_stages: ["Acquisition", "Activation", "Retention"],
        channels: [{ channel: "threads", scene: "咖啡愛好者滑到風味比較貼文時" }],
        assets: [{ type: "copy", channel: "threads" }],
        landing_wireframe: [
          { screen: 1, purpose: "首屏承諾", content: "在家比較不同產區風味" },
          { screen: 2, purpose: "問題情境", content: "想嘗試卻不知道從哪開始" },
          { screen: 3, purpose: "證據與機制", content: "4 款 20g 單品豆與風味卡" },
          { screen: 4, purpose: "方案比較", content: "單次體驗盒或雙週續訂" },
          { screen: 5, purpose: "CTA", content: "查看體驗盒內容" },
        ],
        hooks: ["想在家比較產區風味", "不知道怎麼挑單品豆", "續訂可調整或暫停"],
        creative_brief: {
          channel: "threads",
          format: "social_post",
          goal: "引導讀者查看體驗盒內容",
          message: "每盒 4 款 20g 單品咖啡豆，附風味卡與沖煮建議。",
        },
        distribution_schedule: [
          { day: "D1", channel: "threads", action: "發佈體驗盒介紹", approval: "人類審核後推送草稿" },
        ],
        report_path: "drafts/03_campaign_plan.md",
      });
    } else if (stage === "S3_COPY") {
      const content = revised ? SAFE_NORDIC_COPY_V2 : SAFE_NORDIC_COPY_V1;
      draft("drafts/copy_threads_01.md", content);
      submit({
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
      });
    } else {
      // unknown stage fallback: submit review_verdict
      submit({
        verdict: "PASS",
        summary: "未知階段，回傳通用裁決。",
        issues: [],
      });
    }
    return finishToolCalls(draftCalls, submitCalls);
  };

  return { streamFn, calls, checkerCounts, s3CopyRevisions };
}
