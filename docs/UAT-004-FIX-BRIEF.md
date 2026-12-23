# UAT-004 修復規格書（UAT-004-FIX-BRIEF）

> 本文件供工程實作 pane 執行修復使用。
> **嚴格零污染原則**：本公開 Repo 內任何新增／修改檔案（程式碼、Prompt、測試、文件與報告），嚴禁出現任何私有客戶名稱、私有站點網域、或非通用產品術語。所有測試與範例一律使用中性示範品牌 `nordic-roast` 與 `demo-tenant`。
> **流程限制**：禁止 `git commit`、禁止 `git push`、禁止呼叫真實付費 LLM API。

---

## 修復總覽（4 大模組：涵蓋 `UAT-004-01/02`、`03`、`04`、`05`）

| 模組 | 對應問題 | 嚴重度 | 核心目標 |
|---|---|---|---|
| **修復 A** | `UAT-004-01` / `02` | P0 | Layer 1 與 `buildStageUserPrompt` 加入草稿篇幅與修訂紀律；將公開引擎預設 `max_tokens` 由 `60000` 校準為 `150000`（維持 `max_cost_usd: 0.50` 硬上限） |
| **修復 B** | `UAT-004-03` | P1 | `VerifyPage` 自動開啟異常階段（僅在 URL `?stage=` deep-link 或 `S7` 時跳過），且紅色橫幅直接讀取精確 `last_error` |
| **修復 C** | `UAT-004-04` | P2 | `sanitizeErrorMessage` 限縮只遮罩真實 OS 絕對路徑根目錄前綴，不再誤傷 `/pricing`、`/register` 等網站相對路徑 |
| **修復 D** | `UAT-004-05` | P2 | `VerifyPage` 顯示紅色失敗橫幅或存在 `actionError` 時強制清空綠色 `actionNotice`，禁止紅綠橫幅共存 |

---

## 修復 A：草稿篇幅紀律 ＋ 階段 `max_tokens` 預設校準為 `150000`

### 問題根因
模型在 S1A 首次與 S1B 修訂時撰寫 27 KB 萬字長文，導致單次 `write_draft` 撞到模型 8,192 output token 上限而被截斷重寫，進而耗盡過緊的 `60000` 階段 token 預算。

### 修復要求
1. **`core/runtime/agent-factory.ts`（`DEFAULT_RUNTIME_CONTRACT`，Layer 1）**：
   - 新增明確草稿篇幅與修訂紀律：
     - 單次 `write_draft` 呼叫的 Markdown 內文請精煉控制在 **1,500–3,000 中文字（約 4–8 KB）以內**，優先採用高密度條列與表格呈現核心論點，嚴禁單次輸出超過 4,000 中文字導致工具呼叫被模型單次輸出上限截斷。
     - 若為審查退回修訂（有修訂意見），只針對審查指出的具體缺口精準修正，維持精煉篇幅並優先呼叫 `submit_contract` 完成交付，不得重寫成萬字長篇。
2. **`core/engine/state-machine.ts`（`buildStageUserPrompt`）**：
   - 在 `## 輸出方式` 補強同一篇幅紀律（提醒單份草稿精煉控制在 1,500–3,000 中文字，採高密度條列／表格）。
   - 若 `revisionNotes.length > 0`，額外明確提示：「目前為審查修訂回合：請只針對上方修訂要求指出的缺口精準修改，維持精煉篇幅並立刻呼叫 `submit_contract`。」
3. **將公開引擎各處預設 `max_tokens` 由 `60000` 校準為 `150000`**（保留 `max_cost_usd: 0.50` 硬上限保護成本）：
   - `core/runtime/circuit-breaker.ts`（`MKT_DEFAULT_MAX_TOKENS ?? 150000`）
   - `core/tenant/workspace.ts`（`max_tokens: 150000`）
   - `core/engine/video-pipeline.ts`（兩處 `?? 150000`）
   - `core/eval/eval-runner.ts`（`maxTokens: 150000`）
   - `ui/api/campaign-routes.ts`（`budget.max_tokens ?? 150000`）
   - `ui/web/src/LaunchWizardPage.tsx`（`budget?.max_tokens ?? 150000`）
   - `examples/demo-tenant/tenant.yaml`（`max_tokens: 150000`）

---

## 修復 B：`VerifyPage` 自動開啟異常階段 ＋ 紅橫幅直讀精確 `last_error`

### 問題根因
- `VerifyPage` 自動開啟 effect 寫了 `if (selectedStageId && selectedStageId !== "S3_COPY") return;`，導致當停在非 `S3_COPY` 時不會自動跳轉至 `halted` 的 `S1A`/`S1B`。
- `failureError` 只在 `failedStageId === activeStageId` 時讀取 `stageDetail?.last_error`，導致橫幅退回通用文案。

### 修復要求
修改 `ui/web/src/VerifyPage.tsx`（及 `shared/types.ts`／API 若尚未透傳 `last_error`）：
1. 新增 `deepLinkedRef = useRef(false)`，在解析 URL `?stage=` query 時設為 `deepLinkedRef.current = Boolean(stage)`。
2. 修正 `autoOpenedRef` effect：移除 `if (selectedStageId && selectedStageId !== "S3_COPY") return;` 這行過窄守衛；改為僅在 `deepLinkedRef.current` 為 true 或 `selectedStageId === "S7"` 時才跳過自動開啟。只要尚未為此 campaign 執行過自動開啟，優先選中 `abnormal[0]`（`["halted", "interrupted"]`），其次選中 `gaps[0]`（`["waiting_gate", "revised", "stale"]`）。
3. 修正 `failureError` 取值順序：
   ```ts
   const failureError =
     latestFailedRun?.error ||
     campaignDetail?.stages?.[failedStageId]?.last_error ||
     selectedCampaign?.stages?.[failedStageId]?.last_error ||
     (failedStageId === activeStageId ? stageDetail?.last_error : undefined) ||
     "階段執行未完成，請檢查設定後重試。";
   ```
   並確認 `shared/types.ts` 與後端 campaign 摘要 DTO 皆已透傳各 stage 的 `last_error`（若缺則補上）。

---

## 修復 C：`sanitizeErrorMessage` 限縮只遮罩真實 OS 絕對路徑

### 問題根因
目前正則 `/(?<![\w:/])\/[^\s"'`，。；：,;)]+/g` 過寬，把正常網站相對路徑 `/register`、`/pricing` 誤遮為 `（本機路徑已隱藏：...）`。

### 修復要求
修改 `core/runtime/error-sanitize.ts`：
1. 將寬鬆的 POSIX 路徑正則改為只匹配真實作業系統根目錄前綴：
   ```ts
   /(?<![\w:/])\/(?:Users|home|var|tmp|private|opt|etc|Volumes|root|usr|Library|Applications|mnt|srv)\/[^\s"'`，。；：,;)]+/g
   ```
2. 保留 Windows 磁碟路徑 `[A-Za-z]:\\[^\s"'`，。；：,;)]+` 與 `https?://...` URL 保護。
3. 確保 `/Users/demo/secret/file.md`、`/tmp/foo/bar`、`/private/var/...`、`C:\Users\demo\file.md` 仍 100% 被遮罩，但網站相對路徑 `/pricing`、`/register`、`/guide/start`、`/api/v1` 完全不被誤遮。

---

## 修復 D：`VerifyPage` 禁止紅綠橫幅共存

### 問題根因
`S1B` 重試後以 `halted` 結束時，畫面同時存在紅色 `run-failed-banner` 與綠色「已啟動續跑」提示。

### 修復要求
修改 `ui/web/src/VerifyPage.tsx`：
- 新增 effect 或於相關狀態更新處確保：只要 `showFailureBanner` 為 true 或 `actionError` 非空，立即呼叫 `setActionNotice(null)`，絕不讓綠色「已啟動續跑」與紅色「執行失敗」橫幅同時出現。

---

## 測試與驗收要求

1. **新增／更新單元測試**（全用中性資料）：
   - 在 `tests/run-manager.test.ts` 或 `tests/contract-tool-and-prompt.test.ts` 補充 `sanitizeErrorMessage` 測試：
     - 斷言 `/Users/demo/project/file.md`、`/tmp/test/a.json`、`C:\Users\demo\x.txt` 皆被遮罩（含 `本機路徑已隱藏` 且不含原路徑）；
     - 斷言 `主 CTA 為 /register 與 /pricing，詳見 https://nordic-roast.example/pricing` **完全不被誤遮**（不含 `本機路徑已隱藏`）。
   - 在 `tests/contract-tool-and-prompt.test.ts` 驗證：
     - `buildSystemPrompt` 與 `buildStageUserPrompt`（含 `revisionNotes.length > 0` 情境）包含草稿篇幅紀律；
     - `CircuitBreaker` 預設 `maxTokens === 150000`。
2. **依序執行以下驗收指令（全部必須通過）**：
   ```bash
   npm --prefix ui/web run typecheck && npm --prefix ui/web run build && npm run typecheck && npm run build && npm test && npx tsx scripts/phase3-e2e.ts
   ```
3. **零污染自檢**：確認 `git status --short` 及新增／修改檔案無任何私有客戶詞彙。
4. **輸出報告**：寫一份簡短報告至 `/Users/kaecer/workspace-1/mango-pi/UAT4_FIX_REPORT.md`（修改檔案清單、各模組摘要、測試結果）。
5. **嚴禁** `git commit`、`git push`、或呼叫任何真實付費 LLM API。
6. 完成後執行 `hc send t2f 'UAT-004-FIX done'` 回報。
