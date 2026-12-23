# UAT-003 修復規格書（UAT-003-FIX-BRIEF）

> 本文件供工程實作 pane 執行修復使用。
> **嚴格零污染原則**：本公開 Repo 內任何新增／修改檔案（程式碼、Skill、Prompt、測試、文件與報告），嚴禁出現任何私有客戶名稱、私有站點網域、或非通用產品術語。所有測試與範例一律使用中性示範品牌 `nordic-roast` 與 `demo-tenant`。
> **流程限制**：禁止 `git commit`、禁止 `git push`、禁止呼叫真實付費 LLM API。

---

## 修復總覽（4 大模組：涵蓋 `UAT-003-01` / `02` / `03`）

| 模組 | 對應問題 | 嚴重度 | 核心目標 |
|---|---|---|---|
| **修復 A** | `UAT-003-01` | P0 | 站點探針以後端為單一真相快取至 `brands/{brand}/site_probe.json`，建案時不可變快照進 `inputs/site_probe.json`（無探針或失敗時優雅降級 `available: false`，絕不硬擋） |
| **修復 B** | `UAT-003-01` | P0 | 全階段 Prompt 注入沙箱實際存在檔案清單 ＋ `read_input` 缺檔／錯誤自癒回傳可用清單，消除盲猜檔名迴圈 |
| **修復 C** | `UAT-003-03` | P2 | `agent-factory.ts` 工具事件全面套用 `sanitizeErrorMessage` 消除 `/Users/...` 外洩，並修正 `toolOk` 準確標記失敗紅燈 |
| **修復 D** | `UAT-003-02` | P1 | `halted` 階段在 `VerifyPage` 比照失敗呈現紅色橫幅、軌道警示符號、自動跳轉該階段與「重試執行」按鈕 |

---

## 修復 A：站點探針後端可信快取與建案不可變快照 `inputs/site_probe.json`

### 原則
以後端為單一真相（**不信任前端回傳的探針內容**）。

### 修復要求
1. **`ui/api/target-routes.ts`（`POST /api/targets/probe`）**：
   - 接受可選參數 `tenant_id` / `tenant` 與 `brand_id` / `brand`。
   - 若兩者皆提供且對應品牌目錄存在（通過 `assertSafeSlug` 並確認目錄存在），在 `probeSite(...)` 完成後，將可信探針結果（附 `probed_at: new Date().toISOString()` 與 `available: result.ok === true`）原子寫入品牌目錄快取 `brands/{brand}/site_probe.json`。
2. **`ui/web/src/TargetPage.tsx`（及 `ui/web/src/api.ts` 如需要）**：
   - 呼叫 `POST /api/targets/probe` 時一併帶上目前選中的 `tenant_id` 與 `brand_id`，讓探針結果自動落盤品牌快取。
3. **`core/engine/state-machine.ts`（`CreateCampaignOptions` 與 `createCampaign`）**：
   - `CreateCampaignOptions` 新增可選欄位 `siteProbe?: Record<string, unknown>`。
   - 建立 campaign `inputs/` 快照時，依下列優先序寫入 `inputs/site_probe.json`（並納入初始 `input_hashes` 血緣）：
     1. 若傳入後端產生的 `opts.siteProbe`，寫入該物件；
     2. 否則若品牌目錄存在 `brands/{brand}/site_probe.json`（若 `targetUrl` 存在，優先確認 URL origin 或主網域相符；無 `targetUrl` 或相符時採用），複製為不可變快照進 `inputs/site_probe.json`；
     3. 否則寫入標準降級結構：
        ```json
        {
          "available": false,
          "url": "<targetUrl 或 null>",
          "reason": "尚未取得站點探針結果或此專案為純產品描述模式，請依 inputs/product-marketing.md 與 inputs/products/selected_product.json 完成盤點，未確認站點細節標記為待確認"
        }
        ```
        **絕不硬擋建案或 S0 執行。**
4. **`ui/api/campaign-routes.ts`（建案／launch 路由）**：
   - 若品牌目錄尚無 `brands/{brand}/site_probe.json` 且有有效 `http/https` 目標網址，且符合 `(Boolean(deps.siteProbeFetcher) || !process.env.VITEST)`（確保單元測試不打外網）：
     - 後端於建案前自動呼叫 `probeSite(targetUrl, { fetcher: deps.siteProbeFetcher, timeoutMs: 6000 })`。
     - 若成功，將結果（附 `probed_at` 與 `available: result.ok === true`）原子寫入 `brands/{brand}/site_probe.json` 並傳入 `createCampaign({ ..., siteProbe })`。
     - 若失敗，優雅降級為 `{ available: false, url: targetUrl, reason: sanitizeErrorMessage(...) }`（不中斷建案），並傳入 `createCampaign`。

---

## 修復 B：全階段 Prompt 注入真實檔案清單 ＋ `read_input` 缺檔自癒引導

### 修復要求
1. **`core/engine/state-machine.ts`（`buildStageUserPrompt`）**：
   - 傳入 `sandbox`（或掃描完成的檔案清單），遞迴列出當前 campaign 沙箱內 `inputs/`（以及已存在的 `artifacts/`、`drafts/`）**所有實際存在的相對檔案路徑**（排除隱藏檔與暫存檔，按字典序排序）。
   - 在 `## 品牌上下文快照` 區段明確列出這份實際檔案清單，並加上硬指令：
     > 僅可讀取上方列出的實際存在檔案路徑，嚴禁猜測未列出的檔名。若清單中沒有 `inputs/products/<id>.json`，請改讀 `inputs/products/selected_product.json` 與 `inputs/products/catalog.json`；若 `inputs/site_probe.json` 的 `available` 為 `false`，請依既有上下文完成盤點並於報告將站點細節標記為「待確認」。
2. **微調 S0 指令文字（清楚指向真實檔案路徑）**：
   - 檢視並更新以下 3 檔的 S0 描述：
     - `registry/roles/site-crawler/overlay.md`
     - `registry/pipelines/full-launch.yaml`
     - `registry/pipelines/quick-campaign.yaml`
   - 明確指向實際存在的 `inputs/product-marketing.md`、`inputs/site_probe.json`、`inputs/products/catalog.json`、`inputs/products/selected_product.json`（並說明若 `inputs/site_probe.json` 的 `available` 為 `false`，則依既有上下文盤點並將站點細節標記為「待確認」），消除模糊描述。
3. **`core/runtime/contract-tool.ts`（`read_input` 工具）**：
   - 新增輔助函式列出目前 `sandbox` 內 `inputs/`（以及 `artifacts/`、`drafts/`）的實際相對路徑清單（排除隱藏檔與暫存檔，排序，上限 40 筆）。
   - 當 `read_input` 遇到路徑不存在、目錄（`EISDIR`）或其他讀取錯誤時：
     1. 錯誤訊息先經 `sanitizeErrorMessage(...)`（**絕對不可外洩伺服器本機絕對路徑**）；
     2. 回傳文字尾端主動附上 `\n目前可用檔案清單：...`（若清單為空則明確註明 `（目前無可用檔案）`），讓模型下一輪立即讀對檔案；
     3. 回傳 `details: { ok: false, error: sanitized, available_files }`。

---

## 修復 C：`agent-factory.ts` 工具事件脫敏與 `toolOk` 紅燈修正

### 修復要求
修改 `core/runtime/agent-factory.ts` 的 `tool_execution_end` 處理：
1. 引入 `sanitizeErrorMessage`（來自 `./error-sanitize`）。
2. 讀取 `detailsOk = (event.result as { details?: { ok?: unknown } } | null)?.details?.ok`。
3. `toolOk` 改為：
   ```ts
   const toolOk = !(
     event.isError === true ||
     detailsOk === false ||
     rawText.includes("CONTRACT_REJECTED") ||
     rawText.includes("READ_INPUT_ERROR") ||
     rawText.includes("READ_INPUT_REJECTED")
   );
   ```
   讓 `read_input` 失敗在 `events.jsonl` 與前端 `RunProgressBar` 正確標示為紅燈（`toolOk: false`）。
4. `toolSummary` 改為：
   ```ts
   toolSummary: sanitizeErrorMessage(rawText).replace(/\s+/g, " ").trim().slice(0, 160),
   ```
   確保 `events.jsonl` 與 UI 皆不再洩漏 `/Users/...` 本機絕對路徑。

---

## 修復 D：`VerifyPage` 將 `halted` 階段比照失敗呈現

### 修復要求
修改 `ui/web/src/VerifyPage.tsx`：
1. **`autoOpenedRef` 自動開啟缺口**：
   - 將 `"halted"` 納入異常狀態清單；
   - 優先順序：異常狀態 `["halted", "interrupted"]` **優先於** 一般缺口 `["waiting_gate", "revised", "stale"]`，確保若 `S0_CATALOG` 處於 `halted`，進入 Verify 頁會立即自動開啟 `S0_CATALOG`（不再停在 S3）。
2. **軌道節點警示狀態（`trackStatus` / 樣式與符號）**：
   - 將 `"halted"` 與 `"interrupted"` 都標示為明確異常警示狀態（紅／警告色與驚嘆號或錯誤符號，絕不可顯示空白 `○`）。
3. **頂部紅色錯誤橫幅（`data-testid="run-failed-banner"`）**：
   - 觸發條件擴充為：目前無 `activeRun` 時，只要存在 `latestFailedRun` **或任一階段處於 `halted` / `interrupted` 狀態**，即顯示紅色錯誤橫幅。
   - 內容包含：異常階段白話名稱（`stagePlainLabel`）、`last_error`（或 `latestFailedRun.error`）、以及「重試執行」按鈕。
4. **啟動／續跑後的短輪詢確認（`resume()`）**：
   - 當輪詢到 `run.status === "completed"` 時，重新拉取 campaign state 後也檢查是否有階段變成 `halted`；若有，立刻清除綠色 `"已啟動續跑"` 提示並設置 `actionError` 顯示失敗原因，絕不靜默退回「待命」。

---

## 測試與驗收要求

1. **新增／更新測試**（全部使用中性 `nordic-roast` / `demo-tenant`，不可連外網）：
   - 新增 `tests/contract-tool-and-prompt.test.ts`（或擴充既有測試檔）：
     - 驗證 `read_input` 讀不存在檔案與目錄時，回傳訊息不含本機絕對路徑、帶有「目前可用檔案清單」、且 `details.ok === false`；
     - 驗證 `runIsolatedRole` 的 `tool_end` 事件在 `read_input` 失敗時 `toolOk === false` 且 `toolSummary` 不含本機絕對路徑；
     - 驗證 `createCampaign` 會把品牌 `site_probe.json` 不可變快照進 `inputs/site_probe.json`，且無探針時寫入 `{ available: false, ... }` 降級快照；
     - 驗證 `buildStageUserPrompt`（或 S0 mock run 收到的 `userPrompt`）明確列出 `inputs/` 實際存在的檔案清單（含 `inputs/site_probe.json`、`inputs/products/selected_product.json`）。
   - 更新 `tests/phase2-team-target-api.test.ts`（或 `tests/site-probe.test.ts`）：
     - 驗證 `POST /api/targets/probe` 帶 `tenant_id` ＋ `brand_id` 時會將探針結果寫入 `brands/{brand}/site_probe.json`。
2. **依序執行以下驗收指令（全部必須通過）**：
   ```bash
   npm --prefix ui/web run typecheck && npm --prefix ui/web run build && npm run typecheck && npm run build && npm test && npx tsx scripts/phase3-e2e.ts
   ```
3. **零污染自檢**：確認 `git status --short` 及新增／修改檔案無任何私有客戶詞彙。
4. **輸出報告**：寫一份簡短報告至 `/Users/kaecer/workspace-1/mango-pi/UAT3_FIX_REPORT.md`（修改檔案清單、各模組摘要、測試結果）。
5. **嚴禁** `git commit`、`git push`、或呼叫任何真實付費 LLM API。
6. 完成後執行 `hc send t2f 'UAT-003-FIX done'` 回報。
