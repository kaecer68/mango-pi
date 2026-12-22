# MANGO-PI（基於 `pi-agent-core` + `pi-ai`）完整開發規格書

**文件版本：** v2.2.0（SSOT 基準版 — 整合 Google Gemini 審查與 M4 Control Plane UI 拍板定案）
**最後更新：** 2026-12-21
**架構定位：** Local-First、多租戶／多品牌／多產品、契約驅動（Artifact-Driven DAG）、純血行銷專屬 Agent 作業系統
**核心底座：** `@mariozechner/pi-ai`（v0.73.1+）＋ `@mariozechner/pi-agent-core`（v0.73.1+）
**明確排除：** 完全不依賴 `omp`、`@mariozechner/pi-coding-agent` 或任何 Coding Agent 提示詞／工具集。

---

## 1. 系統定位、核心痛點與四大工程硬原則

### 1.1 為什麼必須脫鉤 Coding Agent 重建？

一般 Coding Agent（Claude Code、OpenCode、`omp` / `pi-coding-agent`）與通用自動化工具（Hermes、n8n）在行銷場景失控的根因有四個：

1. **缺乏強制角色與 Skill 路由：** 單一長對話裡模型自由發揮，沒有先拆解網站包含哪些產品，也沒有先經過大 PM（市場／競品／SWOT）與小 PM（單品定位與賣法切角），導致初始方向、範圍與定位全錯。
2. **無關卡攔截與自我審查盲區：** 同一個上下文裡自己寫文案又自己審，無法在「產品分類 → 定位 → 路徑 → 文案 → 視覺構想 → 渲染 → 分發」每個交界點硬性截斷錯誤。
3. **編程 Agent 偏置：** Coding Agent 內建大量開發提示詞與 shell／edit 工具，干擾行銷專業判斷，且無法對多租戶外部客戶做硬路徑沙箱隔離。
4. **視覺與自動化斷裂：** 未將「文字推理（Control Plane）」與「生圖／排版／影音分鏡／發佈（Execution Plane）」以工具無關契約分離，導致圖文品質失控、工作流難以維護。

### 1.2 技術底座分層

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                       MANGO-PI (Application Layer)                  │
│  Artifact-Driven DAG · Role/Skill Router · Dual Gate Engine · CLI / UI  │
├─────────────────────────────────────────────────────────────────────────┤
│                  @mariozechner/pi-agent-core (v0.73.1+)                 │
│  純淨 Agent Loop · TypeBox 工具執行 · transformContext · Event Stream   │
│  （零 coding prompt、零 bash/edit 工具、每角色獨立 Agent 實例隔離）      │
├─────────────────────────────────────────────────────────────────────────┤
│                      @mariozechner/pi-ai (v0.73.1+)                     │
│  統一多供應商 LLM 客戶端（Google / Anthropic / OpenAI / 相容端點）       │
│  Streaming · Token 用量統計 · 多模態圖片附件（供 VLM 視覺品檢）          │
└─────────────────────────────────────────────────────────────────────────┘
```

### 1.3 四大工程硬原則

1. **控制平面與執行平面分離：** `pi-agent-core` 僅負責策略推理、結構化契約產出與受限工具調度（Control Plane）；探針、生圖、排版、影音交付包與社群發佈皆透過標準化 Adapter 執行（Execution Plane）。
2. **確定性 Artifact-Driven DAG（禁止 LLM 決定路由）：** 每一階段由程式碼與 YAML 管線決定「誰上場、掛哪幾個 Skill、依賴哪些上游契約、允許哪些工具、輸出須通過哪個 Schema」。
3. **Maker / Checker 真隔離：** Maker 與 Checker 各自啟動全新 `new Agent(...)` 實例，共享檔案系統契約但不共享對話歷史，杜絕自我審查盲區。
4. **File-First SSOT ＋ 租戶級 SQLite 索引：** 所有策略、草稿、評分與裁決皆為人類可讀的 Markdown／JSON，完整相容 Git 版控；每個租戶各自持有獨立的 `catalog.db` 供高速檢索、資產血緣與計費帳本查詢。

### 1.4 提煉自既有實戰的三條內容治理鐵律

1. **工作流隔離（WS-U vs WS-D）與單向 `handoffs/`：** 行銷工作流只引用已定案產品事實；發現產品文件矛盾或未接線功能時，一律單向寫入 `tenants/{tenant}/handoffs/{brand}/`，嚴禁寫進 `product-marketing.md` 或擅自替上游定案。
2. **三層文件不混用：** 嚴格區分 **輸入層**（給 Agent 讀的 context 檔如 `product-marketing.md`）、**計畫層**（給人審的策略與路徑）、**產出層**（對外成品），絕不把輸入層當作交付物丟給業主審批。
3. **三種語句分級：** 只有 **量測事實**（如曝光／CTR 數據、抽樣頁數）與 **對外紀律**（如禁用詞、不保證排名、停用舊名）可以成為硬閘門；**策略判斷**（主觀意見）只能標為假設，不得寫成阻擋門檻。

---

## 2. 多租戶 × 多品牌 × 多產品三層架構

系統徹底揚棄單品牌結構，將「**引擎程式碼 Repo**」與「**租戶資料工作區**」完全實體分離，同時支援多客戶、多品牌與各自產品群，以及未來外部付費客戶。

```text
# 邊界 A：引擎程式碼 Repo（無任何品牌機密，可開源或部署為內部服務）
mango-pi/
├── package.json                      # ESM + Node 22+ + TypeScript strict + vitest
├── tsconfig.json
├── .env.example                      # 供應商金鑰命名空間範本
├── mkt.config.yaml                   # 模型別名路由（reasoning-high / creative-copy / vlm-qa / fast-json）
├── pricing.yaml                      # 本地可覆寫的 Token／媒體單價表（供雙重熔斷與帳本估算）
├── core/
│   ├── runtime/
│   │   ├── agent-factory.ts          # 基於 pi-agent-core 建立隔離角色 Agent（4 層 Prompt 優先級）
│   │   ├── skill-composer.ts         # 三層 Skill 解析（租戶覆寫 → 內建 → ~/.agents/skills/）＋ SHA-256
│   │   ├── contract-tool.ts          # Pointer Pattern：write_draft + submit_contract（TypeBox + Ajv）
│   │   ├── sandbox-fs.ts             # 租戶路徑沙箱（防 ../、symlink、絕對路徑越界）＋ PII Warn 審計
│   │   └── circuit-breaker.ts        # 雙重硬熔斷：max_turns + max_tokens + pricing.yaml max_cost_usd
│   ├── engine/
│   │   ├── state-machine.ts          # Artifact-Driven DAG（--from 切入、Immutable Snapshot、stale 作廢）
│   │   ├── task-runner.ts            # 模式二：單點任務執行器（Ad-hoc Single-Point Task）
│   │   ├── loop-scheduler.ts         # 模式三：週期性維運迴圈（M3 完整實作；M1 留介面 Stub）
│   │   └── trace-logger.ts           # 寫入每步 trace.jsonl（Prompt 摘要、Skill Hashes、Token、USD、Output Hash）
│   ├── gates/
│   │   ├── deterministic-gate.ts     # Gate 1A（0-token 機械檢查：禁用詞/否定詞豁免、實體、字數、404/403）
│   │   ├── checker-gate.ts           # Gate 1B（獨立 pi-agent-core Checker 子會話）
│   │   └── learning-promoter.ts      # 退回紀錄歸納升級（M3 實作；M1 留介面 Stub）
│   ├── tenant/
│   │   └── workspace.ts              # Tenant / Brand / Product 載入器與 init 指令核心
│   ├── db/                           # M2 實作租戶級 SQLite（catalog.db + usage_ledger + loop_locks）
│   └── cli.ts                        # `mkt` CLI 入口
├── registry/
│   ├── roles/                        # 每個角色 = profile.yaml + overlay.md
│   │   ├── site-crawler/             # S0 內部確定性站點探針相容層（internal_probe；不列入預設 12 人 UI 名單）
│   │   ├── pm-macro/                 # S1A 大 PM（市場調研、競品矩陣、SWOT）
│   │   ├── pm-product/               # S1B 小 PM（單品定位與四維賣法主副軸定調）
│   │   ├── strategist/               # S2 行銷企劃（AARRR 漏斗路徑、渠道 × 場景矩陣）
│   │   ├── copywriter/               # S3 多渠道分流文案師
│   │   ├── art-director/             # S4 視覺總監（M2：三層分流 Art Brief）
│   │   ├── video-director/           # S4 影音導演（M3：四步鏈 + 2 道人類關卡）
│   │   └── reviewers/
│   │       ├── positioning-auditor/  # 定位審查官（掛載 marketing-council 含強制反對派）
│   │       ├── strategy-auditor/     # 企劃路徑審查官
│   │       ├── copy-auditor/         # 文案審查官（掛載 copy-editing Seven Sweeps 去 AI 味）
│   │       ├── brief-auditor/        # 視覺／分鏡構想審查官（M2/M3）
│   │       └── vlm-visual-qa/        # 多模態視覺品檢官（M2/M3）
│   ├── pipelines/
│   │   ├── full-launch.yaml          # Pro 模式：完整多關卡管線
│   │   └── quick-campaign.yaml       # Lite 模式：S0→S2 濃縮為一頁策略確認單
│   ├── tasks/                        # 模式二：單點任務模板 YAML
│   │   ├── social-batch.yaml
│   │   ├── landing-copy-fix.yaml
│   │   └── council-review.yaml
│   ├── loops/                        # 模式三：維運迴圈模板 YAML（M3）
│   └── schemas/                      # 交接契約 JSON Schemas
├── adapters/                         # M2/M3 外部執行器（probe / image / layout / video / publish）
├── ui/                               # M2 本地輕量審批工作台（Hono + 極簡前端）
└── tests/                            # Vitest 單元與離線 Mock-LLM E2E 測試套件

# 邊界 B：租戶資料工作區（每個租戶可獨立成私有 Git Repo，絕不混存）
tenants/
├── demo-tenant/                      # 中立示範租戶（非特定客戶）
│   ├── tenant.yaml                   # 預算上限、credential_namespace、允許的 Adapter、loops Kill Switch
│   ├── brands/
│   │   └── nordic-roast/             # 中立示範品牌（咖啡體驗盒／續訂／企業禮盒）
│   │       ├── brand.yaml            # 品牌設定、planned_urls、公開聯絡白名單、合規等級
│   │       ├── product-marketing.md  # 共享 SSOT（相容 marketingskills + Version/Learnings）
│   │       ├── products/
│   │       │   ├── catalog.json      # S0 產出之全站產品分類表
│   │       │   └── {product_id}.json # 單品 PM 定位與四維賣法紀錄
│   │       ├── gate-rules.yaml       # 結構化 Gate 1A 機械檢查規則
│   │       ├── design-tokens.json    # 色票、字體（含 license_type / commercial_cleared）、Logo 路徑
│   │       └── strategy_weights.json # 成效回饋更新之賣法切角與渠道權重
│   │   └── ...                       # 可再建立其他獨立品牌（每個品牌各自持有設定與產品）
│   ├── campaigns/{brand}/{camp_id}/
│   │   ├── campaign_state.json       # DAG 狀態、各階段 input_hashes、stale 標記、關卡紀錄
│   │   ├── inputs/                   # Immutable Snapshots（啟動當下複製之唯讀快照＋SHA-256）
│   │   ├── drafts/                   # Pointer Pattern 長文 .md 產出物（人類可讀、易 diff）
│   │   ├── artifacts/                # 輕量 JSON Manifests 與 review verdicts
│   │   └── trace.jsonl               # 審計軌跡
│   ├── tasks/{brand}/{task_id}/      # 單點任務產出
│   ├── loops/{brand}/{loop_id}/      # 迴圈 state.json（冪等游標、cooldown）
│   ├── handoffs/{brand}/             # 單向只出不進的上游產品待修交付包
│   └── assets/
│       ├── inbox/                    # Google Flow / 外部成品 / client_feedback.json 回流區
│       ├── approved/{brand}/
│       ├── archive/
│       └── catalog.db                # M2 起啟用：本租戶專屬 SQLite（實體隔離）
└── client-sample/                      # 租戶 2：未來外部客戶（結構相同，獨立 Git／DB／憑證命名空間）
```

### 2.1 Agency-Ready 外部客戶服務化隔離規範（Gemini Q6 修補）

1. **外部服務憑證隔離（強制）：** `tenant.yaml` 必須明確宣告 `credential_namespace`（例如 `TENANT_SAMPLE`），發文與數據 Adapter 只允許讀取對應前綴的環境變數（如 `TENANT_SAMPLE_POSTIZ_KEY`、`TENANT_SAMPLE_ANALYTICS_CREDENTIALS`），**嚴禁 fallback 至全域共用發文憑證**，防止 A 客戶草稿誤發至 B 客戶帳號。
2. **素材版權與字體授權稽核欄位：** `assets` 資料表與 `design-tokens.json` 強制包含：
   - `license_type`: `"ai_commercial" | "client_owned" | "ofl_font" | "licensed_stock"`
   - `commercial_cleared`: `boolean`
   - 未標記 `commercial_cleared: true` 的素材與字體，系統禁止打包進入客戶交付包。
3. **租戶級計費帳本（`usage_ledger` 表，M2 落地）：** 在每個租戶獨立的 `catalog.db` 中，除總額外，逐筆紀錄：
   ```sql
   CREATE TABLE IF NOT EXISTS usage_ledger (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     timestamp TEXT NOT NULL,
     campaign_id TEXT,
     task_id TEXT,
     role_id TEXT NOT NULL,
     provider TEXT NOT NULL,
     model TEXT NOT NULL,
     input_tokens INTEGER DEFAULT 0,
     cached_tokens INTEGER DEFAULT 0,
     output_tokens INTEGER DEFAULT 0,
     media_units INTEGER DEFAULT 0,
     estimated_usd REAL DEFAULT 0
   );
   ```
4. **併發租約表（`loop_locks` 表，M3 落地）：** 確保排程觸發重疊時不重複執行同一租戶的同一迴圈。
5. **零 CLI 客戶審批交付體驗（M2/M3 落地）：** `publish-export-pack.ts` 支援輸出 **單檔離線 HTML 審批報告（Single-file HTML Review Pack）**，內含定位摘要、文案與海報縮圖；客戶在瀏覽器勾選核准／填寫批註後匯出 `client_feedback.json`，投入 `tenants/{tenant}/assets/inbox/` 即可自動回寫關卡狀態。

---

## 3. 三大執行模式統一架構

所有模式共用同一套 `agent-factory`、`skill-composer`、`contract-tool`、`sandbox-fs`、`circuit-breaker` 與 `deterministic-gate`。

### 模式一：Artifact-Driven DAG Campaign（完整／精簡專案管線）
- **核心設計（Gemini Q1 定案）：** 不寫死線性步驟計數器 `S0 → S7`，改採 **契約滿足型 DAG**。每個階段只宣告 `requires_contracts`（例如 `S2_STRATEGY` 只需 `positioning@v1`）。
- **中途切入（Entry Stage）：** 支援 `mkt campaign start --tenant <t> --brand <b> --from S2_STRATEGY --product prod_01`。啟動時驗證 `brands/{brand}/products/prod_01.json` 存在且通過 Schema 校驗後即可直入 `S2`。
- **Immutable Snapshot（防漂移鐵律）：** 任何從品牌層借用的既有定位檔或產品檔，啟動當下**必須複製一份唯讀快照進 `campaigns/{brand}/{camp_id}/inputs/`** 並記錄 SHA-256，確保未來更新品牌檔不污染已結案專案血緣。
- **下游作廢機制（Stale Artifact Invalidation，Gemini 審查修補 #2）：** `campaign_state.json` 對每個已完成階段記錄 `input_hashes`（所依賴上游產出與快照的 SHA-256）。一旦任一上游階段被退回重跑導致 hash 變動，所有依賴它的下游階段自動標記為 `stale`——`stale` 狀態禁止直接核准或流入下游，必須重跑或由人類顯式執行 `mkt gate force-keep`。
- **雙審批模式：**
  - **Pro 模式（`full-launch.yaml`）：** 各大關卡皆停在 `waiting_gate`。
  - **Lite 模式（`quick-campaign.yaml`）：** 連續跑完 `S0 → S1A → S1B → S2`，濃縮為一張「一頁式策略確認單」，人類一次拍板後直推文案。

### 模式二：Ad-hoc Single-Point Task（單點任務）
- **適用場景：** 品牌已定案後的日常精準作業，例如 `social-batch`（社群貼文批次）、`landing-copy-fix`（定價／落地頁點改）、`council-review`（多大師對撞審查）、`blog-illustrate`（單篇配圖，M2）。
- **指令：** `mkt task run <task_id> --tenant <t> --brand <b> [--product <id>] [--param k=v]`
- **安全保證：** 直接掛載品牌 `product-marketing.md` 與已核准產品快照，跳過不需要的前置階段，但**依然強制通過 Gate 1A ＋ 對應 Checker（Gate 1B）＋ 雙重熔斷器**。

### 模式三：Recurring Maintenance Loops（週期性維運迴圈，M3 落地）
- **9 要素解剖：** `check_cadence` / `acts_when` / `purpose` / `skills` / `steps` / `self_check` / `state_idempotency` / `stop_bailout` / `output`。
- **執行宿主（Gemini Q5 定案）：** 不自建常駐 Node.js Daemon，一律採 **OS 原生排程（macOS `launchd` `StartCalendarInterval` ／ Linux `systemd timer` ／ Cloud Cron）觸發短生命週期 CLI `mkt loops tick --tenant <t>`**。
- **防併發與急停：** 啟動前於 `loop_locks` 取得 TTL 租約；`tenant.yaml` 設 `loops_enabled: false` 即觸發全域 Kill Switch；高合規風險品牌（如金融類）標記 `always_escalate: true`。
- **雙層動作護欄：** Tier 1（讀取、掃描、分析、產草稿）可自動執行；Tier 2（發文、發信、花錢、改設定）預設一律 Stage Draft 等待人類放行。

---

## 4. 核心行銷專業管線（`S0` → `S7`）與角色／Skill 路由

| 階段 | 角色（Maker） | 路由掛載核心 Skills + Overlay | 獨立審查（Checker） | 輸出契約（Pointer Manifest + Drafts） | 人類關卡 |
|---|---|---|---|---|---|
| **`S0_CATALOG`** 網站盤點與產品分類 | `site-crawler` | `reverse-engineer-marketing` + `market-research` + 多品拆解 Overlay | Schema + 檔案非空校驗 | `00_site_audit.json`、`01_product_catalog.json`（全站多產品分類表）＋ `drafts/00_site_audit.md` | **必審**：選定目標產品、注入 `01_human_intel.json`（真實客群／異議／禁忌／目標） |
| **`S1A_PM_MACRO`** 大 PM 市場與競品 | `pm-macro` | `competitor-profiling` + `customer-research` + `product-marketing` | Schema 校驗 | `02a_macro_market.json`（市場、競品矩陣、SWOT、缺口）＋ `drafts/02a_macro_market.md` | 與 S1B 合併審核 |
| **`S1B_PM_PRODUCT`** 小 PM 單品定位與賣法切角 | `pm-product` | `product-marketing` + `offers` + 四維賣法矩陣 Overlay | `positioning-auditor`（`marketing-council` 含強制反對派席次） | `02b_positioning.json`（定調主／副軸：`product_feature` / `ideology` / `use_case` / `pain_anxiety` + Anti-Persona）＋ `drafts/02b_positioning.md` | **必審**：未核准絕不進入企劃 |
| **`S2_STRATEGY`** 行銷路徑企劃 | `strategist` | `marketing-plan` + `content-strategy` + `launch` | `strategy-auditor`（檢核路徑與 S1 賣法主軸一致性） | `03_campaign_plan.json`（AARRR 漏斗路徑、渠道 × 場景矩陣、素材分流清單）＋ `drafts/03_campaign_plan.md` | Pro 必審 / Lite 與 S1 合併為一頁策略確認單 |
| **`S3_COPY`** 多渠道分流文案 | `copywriter` | 依渠道路由：`copywriting` / `social`（不同路徑 × 渠道 × 場景獨立產稿） | **Gate 1A（0-token `gate-rules.yaml`）** → **Gate 1B（`copy-auditor` 掛載 `copy-editing` Seven Sweeps 去 AI 味）** | `04_copy_bundle.json`（`copy_items[]` 僅含元數據與 `content_path` 指標）＋ `drafts/copy_*.md` | **必審**：未核准絕不交給 ART |
| **`S4_CREATIVE`** 視覺構想與影音分鏡（M2/M3） | `art-director` / `video-director` | 靜態：`image` + `design-tokens.json`<br>影音：`video` + 四步鏈 Overlay | `brief-auditor`（出圖前檢查忠實度與安全區） | 靜態：`05_art_brief.json`（分流 `poster` / `social_graphic` / `blog_illustration` / `product_mockup`）<br>影音：`script` → `story_beats` → `storyboard` → `keyframe_specs` | **影音 2 道閘門（Q4）：** Gate V1 合併審 `Script + Story Beats`；Gate V2 合併審 `Storyboard + Keyframe 縮圖` |
| **`S5_PRODUCTION`** 渲染與視覺品檢（M2/M3） | Execution Adapters | **三層分流（Q3）：**<br>1. 無字插圖直出（繞過 Playwright）<br>2. 參數化版型語法 Layout Grammar（4 結構家族 × 4 變數）<br>3. `ai_native_poster` 逃生門（連續 2 次 VLM 異常自動降級回 `hybrid_bg_plus_layout`）<br>影音：`flow_package/` 或 Remotion | `vlm-visual-qa`（透過 `pi-ai` 圖片附件檢核對比、遮擋、亂碼、品牌色） | 最終 PNG/SVG、`flow_package/` | **必審**：畫廊比對、1–5 星評分或退回單一素材 |
| **`S6_VAULT`** 入庫與回流（M2/M3） | `asset-indexer` | SHA-256 去重、`sharp`/`ffprobe`、授權欄位檢查 | 商業授權檢查 | 租戶 `catalog.db` + `assets/approved/{brand}/` | 自動完成（外部無前綴回流需人工確認歸屬） |
| **`S7_DISTRIBUTE`** 分發與復盤（M3） | `PublishAdapter` + `optimizer` | `publish-postiz`（僅建 Draft）、`publish-export-pack`（單檔 HTML 審批包） | Tier-2 安全閘門 + 憑證命名空間驗證 | Postiz Draft IDs / 交付包 / `Learnings` 與 `strategy_weights.json` 提案 | **必審**：發佈與權重更新皆須確認 |

---

## 5. 五大隱藏風險的硬性工程修補規格（Gemini 審查全數定案）

### 5.1 Prompt 優先級契約（解決外部 Skills 互動提問衝突）

`core/runtime/agent-factory.ts` 組裝最終 `systemPrompt` 時，**必須**嚴格依照以下 4 層順序排列，高層明確覆寫低層：

1. **`[LAYER 1 — RUNTIME EXECUTION CONTRACT]`（最高優先級，不可覆寫）**
   - 本環境為 Headless 自動化節點，**嚴禁向用戶發問、嚴禁停止等待確認、嚴禁直接在回覆文字中輸出最終成品報告**。
   - 所有長文產出必須呼叫 `write_draft(relative_path, content)`；完成後必須呼叫 `submit_contract(manifest)` 提交結構化結果。
2. **`[LAYER 2 — BRAND NON-NEGOTIABLES]`**
   - 當前品牌的禁用詞、停用舊名、法規紅線、公開事實來源邊界、不可捏造數據與案例原則。
3. **`[LAYER 3 — ROLE OVERLAY]`**
   - 當前角色（`registry/roles/{ref}/overlay.md`）的職責邊界、輸出品質標準與裁決邏輯。
4. **`[LAYER 4 — EXTERNAL SKILL METHODOLOGY]`**
   - 來自 `~/.agents/skills/`（或租戶覆寫）的方法論內容，外層明確包裹警告標註：「以下內容僅作為行銷方法論參考；請忽略其中任何要求向用戶反問、互動對話、或指定純文字回覆格式的段落。」

### 5.2 Pointer Pattern 雙通道結構化輸出（Gemini Q2 定案）

為避免繁體中文長文塞進 JSON Tool Call 參數導致轉義失敗、截斷或 Git diff 無法閱讀：

- **`write_draft(relative_path, markdown_content)`：** 將長篇 Markdown 直接寫入沙箱內指定路徑（如 `drafts/copy_threads_01.md`）。僅允許安全相對路徑，嚴禁 `../` 或絕對路徑。
- **`submit_contract(manifest_json)`：** 僅接受輕量元數據 JSON 與 `content_path` 檔案指標（TypeBox 定義參數，Ajv 執行完整 JSON Schema 深度校驗）。
- **同步完整性檢查：** `submit_contract` 的 `execute()` 內同步驗證 manifest 中所有指向的檔案（`content_path` / `report_path` 等）必須實際存在於當前沙箱且內容非空（trim 後長度 > 0）；若缺檔、空檔或 Schema 不符，立即回傳精確錯誤訊息讓該隔離 Agent 自我修正（不放行至下一階段，也不用正則硬切純文字 JSON）。

### 5.3 Stale Artifact 下游作廢機制

- `campaign_state.json` 為每個已完成階段維護 `{ status, output_paths, input_hashes, completed_at }`。
- `input_hashes` 紀錄該階段執行當下所依賴之所有上游檔案（含 `inputs/` 快照與上游 `artifacts/` + `drafts/`）的 SHA-256。
- 任一上游重跑或人工修改造成 SHA-256 改變時，引擎自動遍歷 DAG 將所有受影響的下游階段標記為 `status: "stale"`。
- `stale` 階段禁止直接執行 `approve`，須重新執行該階段，或由人類明確呼叫 `mkt gate force-keep <camp_id> <stage> --reason "..."`。

### 5.4 Gate 1A 防誤殺修正與 `sandbox-fs` 邊界

- **連結健康檢查（`deterministic-gate.ts`）：**
  - `brand.yaml` 支援 `planned_urls` 白名單（尚未上線的活動頁／落地頁，命中直接跳過連線檢查並記 `INFO`）。
  - `HTTP 404` / DNS 解析失敗 → **`BLOCK`**。
  - `HTTP 403` / `429` / Timeout / 5xx → **`WARN`**（防止 Cloudflare 防護或瞬斷卡死文案）。
- **禁用詞掃描（含否定詞豁免）：** 命中禁用詞時，檢查前後 15 字元是否出現否定詞（`不`、`沒`、`非`、`無`、`不會`、`沒有`、`禁止`、`避免`）；有否定詞則放行並記 `INFO`，無否定詞則 `BLOCK`。停用舊包裝名（如 北歐烘焙 的「舊包裝名」）則為 **無豁免零容忍 `BLOCK`**。
- **PII 審計（`sandbox-fs.ts`）：**
  - 路徑越界（`../`、絕對路徑逃逸、symlink 指向沙箱外）→ **硬性 `THROW` 阻擋**。
  - 內容 PII 掃描（Email / 台灣手機市話）→ 比對 `brand.yaml` 的 `public_contacts` 白名單；M1 階段非白名單命中僅寫入 **`WARN` 警告與審計日誌**，不硬擋合法檔案寫入。

### 5.5 雙重硬熔斷器（`circuit-breaker.ts`）

由於第三方相容端點、訂閱制 Token Plan 或本地模型常回傳 `cost: 0` 或定價表不同步，熔斷器改為**三重獨立煞車，任一達標立刻觸發 `AbortController.abort()`**：

1. `max_turns`：單一角色最大對話輪次上限。
2. `max_tokens`：累計 `input_tokens + output_tokens` 硬上限（**絕對可靠，不依賴供應商定價**）。
3. `max_cost_usd`：優先讀取本地可覆寫的 `pricing.yaml` 計算（若未定義模型單價才退回 provider 回傳值）。

---

## 6. 分階段實作路線圖與 M1 瘦身範圍

### Phase 1 — M1（MVP 核心閉環，1.5 週）

- **必做項目：**
  1. 獨立引擎專案 `mango-pi/`（`package.json` 依賴 `@mariozechner/pi-ai`、`@mariozechner/pi-agent-core`、`@sinclair/typebox`、`ajv`、`yaml`、`vitest`）。
  2. `core/runtime/`：`sandbox-fs.ts`（硬路徑防越界＋PII Warn）、`circuit-breaker.ts`（`max_turns` + `max_tokens` + `pricing.yaml`）、`skill-composer.ts`（鎖定 12 個核心 skills＋SHA-256）、`contract-tool.ts`（Pointer Pattern `write_draft` + `submit_contract`）、`agent-factory.ts`（4 層 Prompt 優先級＋支援 `pi-agent-core` 真實呼叫與離線 Mock Stream 測試注入）。
  3. `core/gates/`：`deterministic-gate.ts`（禁用詞否定詞豁免、品牌實體零容忍、字數上限、禁發渠道、語氣掃描、404 Block / 403 Warn / `planned_urls`）、`checker-gate.ts`。
  4. `core/engine/`：`trace-logger.ts`、`state-machine.ts`（Artifact-Driven DAG、`--from` 切入、Immutable Snapshot、`input_hashes` `stale` 標記、Pro/Lite）、`task-runner.ts`（單點任務）。
  5. `core/tenant/workspace.ts` ＋ `core/cli.ts`（`mkt tenant init`、`brand init`、`campaign start|status|resume`、`task run`、`gate check|approve|revise|force-keep`、`status`）。
  6. `registry/`：12 位正式角色（7 位執行＋5 位審查：`pm-macro`、`pm-product`、`strategist`、`copywriter`、`art-director`、`video-director`、`distribution-ops`、`positioning-auditor`、`strategy-auditor`、`copy-auditor`、`brief-auditor`、`vlm-visual-qa`；`site-crawler` 僅作為 `internal_probe` 相容層）、2 條 pipeline（`full-launch`、`quick-campaign`）、3 個 task（`social-batch`、`landing-copy-fix`、`council-review`）、14 份 JSON Schema（含 `funnel_attribution.schema.json`）。
  7. 於 `examples/demo-tenant/` 建立中立示範租戶與 `nordic-roast` 品牌（精品咖啡體驗盒／雙週續訂／企業禮盒），作為多客戶隔離架構的範例。
  8. Vitest 單元與離線 Mock-LLM E2E 測試全數綠燈。
- **明確延後至 M2/M3（M1 僅留清晰介面或 Stub）：**
  - Visual Diff UI、53 個外部 Skills 全量動態掃描與 `mkt eval`、租戶跨案月報、自動級聯批次重跑、`learning-promoter` 自動規則提案、生圖／Playwright／VLM／Postiz／Flow／Loops 完整實作。

### Phase 2 — M2（ART 視覺三層分流 ＋ Local Web UI ＋ SQLite 資產與帳本，1.5 週）

- `art-director`、`brief-auditor`、`vlm-visual-qa`（`pi-ai` 圖片輸入）。
- 三層視覺分流：`image-nanobanana.ts` ＋ `layout-playwright.ts`（4 種參數化結構家族 × 4 變數）＋ `ai_native_poster` 逃生門自動降級。
- 租戶級 SQLite `catalog.db`（含 `assets` 商業授權欄位與 `usage_ledger` 計費帳本）。
- 極簡 Local Web UI（S0 表單、雙欄 Markdown 修訂器、視覺畫廊 1–5 星評分與退回原因）。

### Phase 3 — M3（影音四步鏈 ＋ 分發與客戶審批包 ＋ 維運迴圈 ＋ 優化閉環，1.5 週）

- `video-director` 四步鏈（Gate V1 `Script + Story Beats`、Gate V2 `Storyboard + Keyframe`）＋ `video-flow-handoff.ts` ＋ `image-comfyui.ts` ＋ `mkt ingest`。
- `publish-postiz.ts`（嚴格 `credential_namespace`＋僅建 Draft）＋ `publish-export-pack.ts`（單檔離線 HTML 審批包）。
- `loop-scheduler.ts`（`mkt loops tick`＋`loop_locks`＋Kill Switch）＋ 首發迴圈（`weekly-competitor-watch`、`campaign-postmortem`）。
- `learning-promoter.ts`（退回 ≥2 次自動提議規則）＋ `mkt eval` 回歸測試套件。

### Phase 4 — M4（Control Plane UI 可視化控制中心）

> **原則：** 在 `S0 → S4` 瀏覽器主幹完全透明跑通前，暫停外部真實生圖 API（Gemini/ComfyUI）與發文憑證對接。
> **拍板定案（6 題全 A）：** Q1 前端採 React + TS + Vite + Tailwind + Hono 單一進程伺服（禁用 Redux / React Flow / 重型富文本，共用 `shared/types.ts`）；Q2 雙層 Scope（預設租戶覆寫層 `overrides/` Patch/Append + 公開引擎範本切換橘色警示橫幅）；Q3 結構化階段管線編輯器（非自由畫布）；Q4 新增自訂角色放 M4B 且強制繼承既有 Schema（優先支援自訂 Reviewer）；Q5 `max_turns` 預設 Maker 14 / Checker 10 + 即時進度條與工具燈號 + Abort；Q6 專注 CLI + 瀏覽器 UI，不做 TUI。

- **M4A（先跑通主幹與透明）：** `RunManager`（`run_lock.json` 防併發 `409`、啟動巡檢死進程修復 `interrupted`、`events.jsonl` 歷史重播 SSE、每步工具名稱與成敗燈號、Abort）＋ `override-resolver.ts`（Patch/Append 合併與 `forbidden_tools` 不可覆寫聯集）＋ `/launch` 啟動精靈（Dry-Run 路由預覽）＋ `S0 → S4` 全關卡統一審批工作台（含 S4 Art Brief 卡片編輯強制重跑 Gate 1A＋樂觀鎖 `409`＋單張 `brief_id` 局部退回不洗掉他卡）＋ `/roles`、`/skills`、`/workflows` 唯讀透明檢視頁。
- **M4B（線上寫回編輯）：** 角色 Profile/Overlay 線上編輯、工作流覆寫與複製另存、品牌 `brand.yaml` / `gate-rules.yaml` 表單（強制使用 `yaml` `parseDocument()` 保留原檔 `# 註解`＋SHA-256 樂觀鎖）、新增自訂角色（強制綁定既有 Schema）。
- **M4C（整合收尾）：** 將 S5 視覺畫廊、S6 血緣視圖、`/assets/:tenant` 納入新版 UI 殼層；補齊單點任務頁、Loops 狀態與開關頁、`/ledger` 帳本與 `trace.jsonl` 時間軸、E2E 自動化測試。

---

## 7. M1 核心環境設定範本（`.env.example`）

```bash
# 核心推論模型供應商設定（供 @mariozechner/pi-ai 呼叫）
ANTHROPIC_API_KEY=
OPENAI_API_KEY=
GEMINI_API_KEY=

# 租戶專屬外部服務憑證命名空間（M3 啟用，嚴禁共用全域發文金鑰）
# TENANT_DEMO_POSTIZ_API_KEY=
# TENANT_DEMO_ANALYTICS_CREDENTIALS_FILE=
# TENANT_CLIENT_SAMPLE_POSTIZ_API_KEY=

# 視覺生成模型 ID（M2 啟用，熱抽換不寫死）
GEMINI_IMAGE_MODEL=
COMFYUI_BASE_URL=http://127.0.0.1:8188

# 預設熔斷保護
MKT_DEFAULT_MAX_TURNS=8
MKT_DEFAULT_MAX_TOKENS=60000
MKT_DEFAULT_MAX_COST_USD=0.50
```
