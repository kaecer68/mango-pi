import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { AssistantMessage, ToolCall } from "@mariozechner/pi-ai";
import { createAssistantMessageEventStream } from "@mariozechner/pi-ai";

export interface MockCall {
  kind: "maker" | "checker" | "unknown";
  role?: string;
  stage?: string;
  task?: string;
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

const SAFE_GEO_COPY_V1 =
  "網站經營者可以用免費匿名體檢，以 AI 爬蟲視角抽樣檢查 6 個頁面與 3 個站點檔，查看 robots.txt、原始 HTML 與結構化資料是否讓 AI 讀得懂。每一項待修都附規則原文與頁面位置證據，方便自行核對。查看方式：https://acme-saas.example/#audit #GEO";

const SAFE_GEO_COPY_V2 =
  "此版本已依審查意見修訂。網站經營者可用免費匿名體檢，以 AI 爬蟲視角抽樣檢查 6 個頁面與 3 個站點檔，了解 robots.txt、原始 HTML 與結構化資料是否容易被 AI 讀懂。報告會附上規則原文與頁面位置證據，讓你能自行核對。下一步：https://acme-saas.example/#audit #GEO";

const SAFE_BETA_LINKEDIN =
  "Beta App把名片變成可搜尋、可回顧的人脈資產。拍下名片後補一句見面情境，需要時用一句話找到對的人。名片庫預設只有自己看得到，可匯出 vCard、CSV 或 JSON。免安裝，手機瀏覽器即可使用。了解流程：https://beta-app.example/register";

const SAFE_BETA_THREADS =
  "展會結束後，名片放進抽屜就沒有下文？Beta App讓你在需要時用產業、場景或需求找到對的人，見面前也能快速回想上次聊到哪裡。名片庫預設私人，可匯出也能刪除帳號。免安裝，手機瀏覽器即可使用：https://beta-app.example/register";

export function createMockLLM(options?: { s3CopyRevisions?: number }): MockLLM {
  const calls: MockCall[] = [];
  const checkerCounts: Record<string, number> = {};
  const s3CopyRevisions = options?.s3CopyRevisions ?? 1;
  let idCounter = 0;
  const nextId = (prefix: string): string => `${prefix}-${++idCounter}`;

  const streamFn: StreamFn = (model, context, streamOptions) => {
    const systemPrompt = context.systemPrompt ?? "";
    const allText = context.messages
      .map((m: any) => {
        if (typeof m.content === "string") return m.content;
        if (Array.isArray(m.content)) {
          return m.content
            .map((part: any) => (part?.type === "text" ? part.text : ""))
            .filter(Boolean)
            .join("\n");
        }
        return "";
      })
      .join("\n");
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
            ? SAFE_BETA_LINKEDIN.replace("了解流程：", "修訂版行動指引：")
            : SAFE_BETA_LINKEDIN;
          const draftCalls = [
            makeToolCall(nextId("call"), "write_draft", {
              relative_path: "drafts/copy_linkedin_01.md",
              content: linkContent,
            }),
            makeToolCall(nextId("call"), "write_draft", {
              relative_path: "drafts/copy_threads_01.md",
              content: SAFE_BETA_THREADS,
            }),
          ];
          const submitCalls = [
            makeToolCall(nextId("call"), "submit_contract", {
              product_id: "prod_smart_card",
              copy_items: [
                {
                  item_id: "linkedin_01",
                  channel: "linkedin",
                  content_path: "drafts/copy_linkedin_01.md",
                },
                {
                  item_id: "threads_01",
                  channel: "threads",
                  content_path: "drafts/copy_threads_01.md",
                },
              ],
            }),
          ];
          return finishToolCalls(draftCalls, submitCalls);
        }
        const draftCalls = [
          makeToolCall(nextId("call"), "write_draft", {
            relative_path: "drafts/copy_landing_01.md",
            content: SAFE_BETA_LINKEDIN,
          }),
        ];
        const submitCalls = [
          makeToolCall(nextId("call"), "submit_contract", {
            product_id: "prod_smart_card",
            copy_items: [
              {
                item_id: "landing_01",
                channel: "linkedin",
                content_path: "drafts/copy_landing_01.md",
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

    // Stage mode (acme-saas pipeline)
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
        "# 網站盤點\n\n抽樣 6 個頁面與 3 個站點檔。全站可辨識 2 個產品：免費匿名體檢、GEO 開箱包。",
      );
      submit({
        site_url: "https://acme-saas.example/",
        site_audit: {
          pages_sampled: 6,
          files_checked: ["robots.txt", "sitemap.xml", "llms.txt"],
          summary: "抽樣檢查完成，主要入口為免費匿名體檢。",
          issues: [],
        },
        products: [
          {
            product_id: "prod_starter_audit",
            name: "免費匿名網站體檢",
            category: "獲客工具",
            description: "抽樣檢查 AI 爬蟲可見性並提供附證據修法。",
            source_urls: ["https://acme-saas.example/#audit"],
          },
          {
            product_id: "prod_geo_kit",
            name: "GEO 開箱包",
            category: "內容資產",
            description: "llms.txt 與 robots.txt 範本。",
            source_urls: ["https://acme-saas.example/kit"],
          },
        ],
        selected_product_id: "prod_starter_audit",
        report_path: "drafts/00_site_audit.md",
      });
    } else if (stage === "S1A_PM_MACRO") {
      draft("drafts/02a_macro_market.md", "# 大 PM 市場調整\n\n市場、競品與 SWOT 摘要。");
      submit({
        market_summary: "台灣網站經營者開始關注 AI 搜尋可見度，但多數缺少可驗證的技術證據。",
        competitors: [
          { name: "既有網頁設計公司", note: "客戶現行做法，缺少 GEO 檢測工具。" },
          { name: "免費官方指南", note: "提供通則但缺少站點個別證據。" },
        ],
        swot: {
          strengths: ["附證據的抽樣報告"],
          weaknesses: ["品牌尚未建立"],
          opportunities: ["GEO 需求正在形成"],
          threats: ["免費工具替代"],
        },
        gaps: ["缺少可重複檢查的歷史紀錄"],
        report_path: "drafts/02a_macro_market.md",
      });
    } else if (stage === "S1B_PM_PRODUCT") {
      draft("drafts/02b_positioning.md", "# 小 PM 定位\n\n主軸：痛點焦慮；副軸：使用情境。");
      submit({
        product_id: "prod_starter_audit",
        primary_axis: "pain_anxiety",
        secondary_axis: "use_case",
        positioning_statement: "用 AI 爬蟲視角幫網站經營者找出讀不懂的原因，並給出附證據的修法。",
        target_segment: "台灣有官網的商家與網站經營者。",
        anti_persona: "只想買排名保證的客戶。",
        value_props: ["抽樣範圍明確", "每項附證據", "可複檢差異"],
        proof_points: ["抽樣 6 頁＋3 站點檔", "匿名報告保存 15 天"],
        cta_primary: "https://acme-saas.example/#audit",
        cta_secondary: "https://acme-saas.example/kit",
        report_path: "drafts/02b_positioning.md",
      });
    } else if (stage === "S2_STRATEGY") {
      draft("drafts/03_campaign_plan.md", "# 行銷路徑\n\nAARRR 路徑與渠道矩陣。");
      submit({
        product_id: "prod_starter_audit",
        primary_axis: "pain_anxiety",
        funnel_stages: ["Acquisition", "Activation"],
        channels: [{ channel: "threads", scene: "網站經營者滑到貼文時" }],
        assets: [{ type: "copy", channel: "threads" }],
        report_path: "drafts/03_campaign_plan.md",
      });
    } else if (stage === "S3_COPY") {
      const content = revised ? SAFE_GEO_COPY_V2 : SAFE_GEO_COPY_V1;
      draft("drafts/copy_threads_01.md", content);
      submit({
        product_id: "prod_starter_audit",
        copy_items: [
          {
            item_id: "threads_01",
            channel: "threads",
            content_path: "drafts/copy_threads_01.md",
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
