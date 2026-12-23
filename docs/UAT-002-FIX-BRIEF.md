# UAT-002 修復規格書（UAT-002-FIX-BRIEF）

> 本文件供工程實作 pane 執行修復使用。
> **嚴格零污染原則**：本公開 Repo 內任何新增／修改檔案（程式碼、Skill、測試、文件與報告），嚴禁出現任何私有客戶名稱、私有站點網域、或非通用產品術語。所有測試與範例一律使用中性示範品牌 `nordic-roast` 與 `demo-tenant`。
> **流程限制**：禁止 `git commit`、禁止 `git push`、禁止呼叫真實付費 LLM API。

---

## 修復總覽（共 5 項：2 × P0、2 × P1、1 × P2）

| 編號 | 嚴重度 | 標題 | 主要涉及檔案 |
|---|---|---|---|
| `UAT-002-01` | P0 | 內建 `registry/skills/market-research/SKILL.md` 並抽象化缺檔錯誤 | `registry/skills/market-research/SKILL.md`、`core/runtime/skill-composer.ts`、`tests/registry-skills.test.ts` |
| `UAT-002-02` | P0 | S3 文案草稿儲存改為「先跑 Gate 1A，BLOCK 回 422 且不覆寫原稿」 | `core/engine/state-machine.ts`、`tests/control-plane-api.test.ts` |
| `UAT-002-03` | P1 | Run 失敗時自動回收 `running` 階段＋`VerifyPage` 明確呈現失敗橫幅 | `core/engine/state-machine.ts`、`core/runtime/run-manager.ts`、`ui/web/src/VerifyPage.tsx` |
| `UAT-002-04` | P1 | 共用 `sanitizeErrorMessage` 保護 `RunManager` 落盤訊息 | `core/runtime/error-sanitize.ts`、`ui/api/utils.ts`、`core/runtime/run-manager.ts`、`tests/run-manager.test.ts` |
| `UAT-002-05` | P2 | `VerifyPage` 進度軌納入 `S0 盤點`，讓 S0 狀態與錯誤可見可點 | `ui/web/src/VerifyPage.tsx`、`ui/web/src/stageMeta.ts`（視需要核對）、`scripts/phase3-e2e.ts`（視需要同步） |

---

## 1. `UAT-002-01`（P0）內建 `registry/skills/market-research/SKILL.md`

### 問題根因
`full-launch.yaml` 與 `quick-campaign.yaml` 的 `S0_CATALOG`（`site-crawler`）引用 `market-research`，但公開 Repo 缺少 `registry/skills/market-research/SKILL.md`，導致沒有本地外部 skill 時在建立模型前即失敗。同時 `skill-composer.ts` 的找不到 skill 錯誤訊息直接拼接本機絕對路徑。

### 修復要求
1. 新增 `/Users/kaecer/workspace-1/mango-pi/registry/skills/market-research/SKILL.md`：
   - 定位為通用、品牌中立、Headless 相容的「網站與商品結構盤點／市場初探方法論」。
   - 包含完整 Frontmatter（`name: market-research`、`description: ...`）。
   - 涵蓋產品結構拆解維度：
     - 核心商品與服務分類
     - 方案階層與打包結構
     - 定價與轉換訊號
     - 目標受眾與使用場景切角
     - 客觀證據與信任標誌（案例、數據、認證、常見問答、保固或退換條款）
   - 明確規範「資訊缺口標記原則」：區分頁面直接觀測到的事實與待驗證假設，嚴禁捏造未觀測到的規格、價格或數據。
   - 明確遵守 Headless 規範：禁止反問使用者、禁止輸出要求人工對話確認的中斷語句、不得覆蓋系統的工具呼叫與輸出格式契約。
2. 更新 `core/runtime/skill-composer.ts`：
   - 找不到 skill 時的錯誤訊息改用抽象查詢來源順序（例如 `tenant/skills → registry/skills → home/skills`），不再直接拼接伺服器本機絕對路徑。
   - 保留 `source: "tenant" | "registry" | "home"` 解析優先順序不變。
3. 新增測試 `tests/registry-skills.test.ts`：
   - 驗證在沒有 `homeSkillsDir`（傳入一個空暫存目錄，模擬乾淨 CI 環境）的情況下，`composeSkills({ registryDir, homeSkillsDir: emptyDir, names: ["market-research"] })` 可以 `source === "registry"` 成功載入。
   - 驗證 `registry/pipelines/full-launch.yaml` 與 `registry/pipelines/quick-campaign.yaml` 的 `S0_CATALOG` 階段所列技能皆可正確解析（其中 `market-research` 由 `registry` 解析，其他外部技能可搭配 `tests/fixtures/skills` 或現有 fixture 驗證；若有未覆蓋的 fixture，請使用最小中性內容，嚴禁引入客戶詞彙）。
   - 驗證缺少 skill 時的錯誤訊息不包含本機絕對路徑（例如 `/Users/` 或暫存目錄實體路徑）。

---

## 2. `UAT-002-02`（P0）S3 文案草稿儲存改為「先 Gate 1A，BLOCK 回 422 且不覆寫原稿」

### 問題根因
`core/engine/state-machine.ts` 的 `updateCopyDraft` 先呼叫 `sandbox.writeText` 覆寫磁碟草稿，才跑 Gate 1A；遇到 `verdict === "BLOCK"` 也沒有拋出 `ValidationError`，導致 API 回傳 HTTP `200` 且已把含禁用詞的內容寫入原稿。

### 修復要求
1. 修改 `core/engine/state-machine.ts` 的 `updateCopyDraft`（參考同檔 `updateArtBriefItem` 既有做法）：
   - 依序執行：
     1. `validateDraftRelPath` 與 `sandbox.resolve(normalized)`；
     2. 讀取 `currentContent` 並執行 `assertExpectedSha256(currentContent, expectedSha256, normalized)`（保留樂觀鎖 `409`）；
     3. 解析 `artifacts/04_copy_bundle.json` 判斷對應 `channel`（解析失敗仍執行無 `channel` 的 Gate 1A）；
     4. **在呼叫 `sandbox.writeText` 之前**，先對傳入的 `content` 執行 `runDeterministicGate({ rules, brand, documents: [{ path: normalized, content, channel }], fetcher: this.fetcher })`；
     5. 若 `gate1a.verdict === "BLOCK"`：
        - **嚴禁呼叫 `sandbox.writeText`**（保持磁碟原稿完好無損，也不更動 `st.output_paths` 與 `st.output_hashes`）；
        - 更新 `st.last_gate1a = { verdict: gate1a.verdict, blockingCount: gate1a.blockingCount, warnCount: gate1a.warnCount }`；
        - 在 `st.gate_history` 追加一筆：
          `{ at: nowIso(), action: "copy_draft_blocked", source: "human", actor: "human", verdict: "BLOCK", note: summarizeGateResult(gate1a), detail: { path: normalized, channel: channel ?? null, blocked: true } }`；
        - 呼叫 `this.saveCampaignState(sandbox, state)`（並視需要同步 catalog）；
        - 拋出 `new ValidationError(\`文案草稿 \${normalized} 觸發 Gate 1A 紅線阻擋：\${summarizeGateResult(gate1a)}\`, gate1a)`。
     6. 僅當 `gate1a.verdict !== "BLOCK"` 時，才執行 `sandbox.writeText(normalized, content)`、更新 `output_paths` / `output_hashes`、寫入 `copy_draft_update` 紀錄、執行 `refreshStale` / `markDownstreamStale`、`saveCampaignState` 與 catalog sync，最後回傳 `{ path: normalized, sha256: written.sha256, gate1a }`。
2. 確認 `ui/server.ts` 錯誤處理器已將 `ValidationError` 轉為 HTTP `422`，且回應格式為 `{ ok: false, error, code: "VALIDATION_ERROR", detail: gate1a }`（現有 `app.onError` 已具備，請確認不破壞其結構即可）。
3. 更新 `tests/control-plane-api.test.ts` 中 `S3 draft API：樂觀鎖 409、合法寫入重跑 Gate 1A、禁用詞回傳 BLOCK` 測試：
   - 將原本的 `expect(blockRes.status).toBe(200)` 改為：
     - `expect(blockRes.status).toBe(422)`
     - `expect(blockBody.ok).toBe(false)`
     - `expect(blockBody.code).toBe("VALIDATION_ERROR")`
     - 驗證 `blockBody.detail.verdict === "BLOCK"` 且錯誤訊息含阻擋說明
     - **明確斷言磁碟上的草稿檔內容仍維持 `新的安全文案內容，提供清楚步驟與可核對資訊。`，未被覆寫**
   - 確認 `ui/web/src/VerifyPage.tsx` 遇到 `422` 時會顯示紅框錯誤提示（`ApiError` 若已有 `message` 與 `detail`，可直接呈現明確原因）。

---

## 3. `UAT-002-03`（P1）Run 失敗時自動回收 `running` 階段＋`VerifyPage` 明確呈現失敗橫幅

### 問題根因
Run 在極短時間內失敗時，`campaign_state.json` 內該階段仍停在 `status: "running"`，且前端 `VerifyPage` 只抓 `status === "running"` 的 run，並停留在綠色的「已啟動續跑」＋「待命」，沒有任何失敗錯誤橫幅。

### 修復要求
1. 修改 `core/engine/state-machine.ts` 的 `executeStage`：
   - 在 `stageState.status = "running"` 與落盤之後，將階段執行本體包覆於 `try / catch` 中。
   - 若拋錯且非 abort 狀態（`!abortSignal?.aborted` 且 `(stageState.status as StageStatus) !== "interrupted"`）：
     - 先將錯誤訊息過 `sanitizeErrorMessage`；
     - 將 `stageState.status = "interrupted"`；
     - 設定 `stageState.last_error = sanitized`；
     - 在 `stageState.gate_history` 追加 `{ at: nowIso(), action: "failed", source: "engine", note: sanitized }`；
     - 呼叫 `this.saveCampaignState(sandbox, state)`，並嘗試同步 catalog（同步失敗不得蓋掉原始錯誤）；
     - 重新 `throw caught` 讓上層 `RunManager` 記錄失敗。
   - 若屬於 abort，維持既有 `markStageInterrupted` 行為。
2. 修改 `core/runtime/run-manager.ts`（`startRun` 的 `active.done`）：
   - 作為第二層安全網，當最終 `status === "failed"` 時：
     - 對 `error` 執行 `sanitizeErrorMessage`；
     - 檢查 `campaign_state.json` 是否存在；若存在，把任何仍為 `status === "running"` 的階段回收為 `status = "interrupted"`、填入 `last_error = sanitized`，並在 `gate_history` 追加一筆 `{ at: finishedAt, action: "failed", source: "run-manager", note: sanitized }`，原子寫回 `campaign_state.json`。
3. 修改 `ui/web/src/VerifyPage.tsx`：
   - 將 `runs` 依 `started_at` 降冪排序（防呆避免後端順序差異）。
   - 區分：
     - `activeRun`：第一個 `status === "running"` 的 run；
     - `latestFailedRun`：當目前沒有 `activeRun` 時，檢查最新一筆 run；若其 `status === "failed"`，且對應階段（`stage_id`，或無指定時當前頁籤/整體）尚未重新變成 `approved` / `waiting_gate` / `completed`，則認定為需要提示的失敗 run。
   - 在工作台頂部（進度條上方或緊接進度條）為 `latestFailedRun`（或當前選中 stage 的 `last_error`）渲染明顯的紅色錯誤橫幅：
     - 顯示失敗階段的白話名稱（透過 `stagePlainLabel`）
     - 顯示 sanitized 錯誤原因（`latestFailedRun.error` 或 `stageDetail.last_error`）
     - 提供「重試執行」按鈕（直接呼叫現有續跑動作）
   - 點擊「開始／續跑」取得 `run_id` 後，不要只停留在綠色「已啟動續跑」：
     - 立即針對該 `run_id` 做短時間狀態確認（例如輪詢 `api.getRun(run_id)` 幾次或透過 `EventSource` 等待 `run_end`）；
     - 若偵測到該 run 變成 `failed`，立刻清除綠色的 `actionNotice`（如 `"已啟動續跑"`），設置 `actionError`，並立即刷新 `runs` 與 `campaign` / `stage` 狀態，確保紅色失敗橫幅即時出現，絕不靜默退回「待命」。
   - `autoOpenedRef` 自動打開第一個缺口階段時，將 `"interrupted"` 也納入缺口狀態判斷清單（與 `"waiting_gate"`、`"revised"`、`"stale"` 並列）。

---

## 4. `UAT-002-04`（P1）共用 `sanitizeErrorMessage` 保護 `RunManager` 落盤訊息

### 問題根因
`sanitizeErrorMessage` 目前只存在於 `ui/api/utils.ts`，`core/runtime/run-manager.ts` 與 `core/engine/state-machine.ts` 寫入 `meta.json`、`events.jsonl` 與 `last_error` 時未經過 sanitize，導致本機絕對路徑外洩。

### 修復要求
1. 新增 `core/runtime/error-sanitize.ts`：
   - 將 `ui/api/utils.ts` 內的 `redactPathToken` 與 `sanitizeErrorMessage` 原樣移入 `core/runtime/error-sanitize.ts`（保持 `core/` 不依賴 `ui/`）。
   - 保留 URL 保護邏輯（避免誤傷 `https://host/path`）。
2. 更新 `ui/api/utils.ts`：
   - 改為 `export { sanitizeErrorMessage } from "../../core/runtime/error-sanitize";`（並確認檔內 `apiError` 正常引用）。
3. 更新 `core/runtime/run-manager.ts`：
   - 在 `startRun` 寫入 `active.meta.error`（`meta.json`）、`emit({ type: "run_end", status, error })`（`events.jsonl`）及失敗回收 `last_error` 前，全部統一呼叫 `sanitizeErrorMessage(...)`。
4. 更新 `tests/run-manager.test.ts`：
   - 新增測試案例：在暫存 campaign 的 `campaign_state.json` 預置 `S0_CATALOG.status = "running"`，模擬 `startRun` 的 `fn` 拋出含 `/Users/demo/secret/path/file.md` 的錯誤；斷言：
     - `meta.json` 的 `status === "failed"` 且 `error` 不含 `/Users/demo/secret/path`；
     - `events.jsonl` 的 `run_end` 事件 `error` 不含 `/Users/demo/secret/path`；
     - `campaign_state.json` 中 `S0_CATALOG.status === "interrupted"` 且 `last_error` 不含 `/Users/demo/secret/path`、有保留可讀錯誤摘要。

---

## 5. `UAT-002-05`（P2）`VerifyPage` 進度軌納入 `S0 盤點`

### 問題根因
`VerifyPage` 的 `TRACK` 陣列從 `S1` 開始，且 `autoOpenedRef` 把 `S0*` 強制重導至 `S1A_PM_MACRO`，導致 `S0_CATALOG` 執行中或失敗時操作者完全看不到、也點不開。

### 修復要求
1. 修改 `ui/web/src/VerifyPage.tsx`：
   - 在 `TRACK` 陣列最前方加入：
     `{ code: "S0", short: "盤點", stageId: "S0_CATALOG", label: "網站與商品結構盤點" }`
     （總共 8 個節點：S0 → S7）。
   - 確認 `trackForStage("S0_CATALOG")` 正確回傳 `S0` 節點。
   - 移除 `autoOpenedRef` 中 `if (first.startsWith("S0")) setSelectedStageId("S1A_PM_MACRO");` 這行強制重導，改成直接 `setSelectedStageId(first)`，讓 `S0_CATALOG` 缺口或 `interrupted` 時可以直接開啟檢視。
   - 確保選中 `S0_CATALOG` 時，進度軌按鈕與右側內容區塊能正常顯示狀態、產物／缺口、以及失敗錯誤橫幅與重試按鈕。
2. 檢查 `ui/web/src/stageMeta.ts`：
   - 確認 `stagePlainLabel("S0_CATALOG")` 回傳清楚白話繁體中文（例如 `"S0 網站與商品盤點"`）。
3. 檢查 `scripts/phase3-e2e.ts`：
   - 如既有 E2E 對 `VerifyPage` 進度軌文字或節點數有斷言，請視實際 UI 變更做最小對應調整，確保全流程真實瀏覽器 E2E 維持 PASS。

---

## 驗收指令（全部必須通過）

請在 `/Users/kaecer/workspace-1/mango-pi` 依序執行：

```bash
npm --prefix ui/web run typecheck && npm --prefix ui/web run build && npm run typecheck && npm run build && npm test && npx tsx scripts/phase3-e2e.ts
```

並自我檢查零污染（確認新增/修改檔案無任何私有客戶名稱）：
```bash
git status --short
```

完成後：
1. 撰寫簡短驗收報告至 `/Users/kaecer/workspace-1/mango-pi/UAT2_FIX_REPORT.md`（列出修改檔案清單、每項修復摘要與上述測試結果）。
2. **禁止** `git commit`、`git push`、或動用任何真實 LLM API。
3. 最後回報 `UAT-002-FIX done`。
