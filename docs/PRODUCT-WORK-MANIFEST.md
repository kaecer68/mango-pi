# MANGO-PI 產品工作 Manifest（2026-12-30）

## 核心目標

把 mango-pi 打磨成「專門解決行銷相關工作的多角色 bot 工具」：使用者以客戶／品牌／行銷目標／專案為範圍，選擇角色 bot 進行對話、分析與任務執行；所有付費、寫入與跨角色動作都經過明確範圍、角色權限、人類確認、成本護欄與可稽核紀錄。

本 Manifest 只追蹤 **mango-pi 產品本身** 的實作與驗收。單一客戶資料、tenant cutover／reverse、production 部署、備份清理、真實金鑰填寫與 UAT 窗口安排，不列為產品功能缺口；需要業主窗口的驗收會標示 `BLOCKED_OWNER`。

## 狀態定義

- `NOT_STARTED`：尚未開始。
- `IN_PROGRESS`：已開始實作或驗收。
- `DONE`：實作、測試與驗收證據已記錄，且已合併 main。
- `BLOCKED_OWNER`：實作可先做，但最後驗收需要業主提供 provider／tenant／時間窗口或產品決策。
- `OPTIONAL`：不阻塞核心目標，延後處理。

## 工作順序

### W1 — Bot UI 成為預設主體驗（P0，DONE）

**目標**：使用者開啟 mango-pi 即進入 per-bot roster／per-bot conversation／durable proposal 的 Bot UI，不再需要 `?botUi=1`；明確提供 legacy 回退路徑。

**實作項目**
- `ui/web/src/botUi.ts`：Bot UI 預設開啟；`?botUi=0`／storage 明確值可回退 legacy；更新註解與本地儲存邏輯。
- `ui/web/src/WorkspaceContext.tsx`：預設讀取新行為；legacy fallback 仍維持零 `/api/bots` 契約。
- 更新 `tests/bot-ui-slice.test.ts` 與 `scripts/bot-ui-e2e.ts`：驗收預設進入 Bot UI、legacy `?botUi=0`、roster／對話／proposal／A2A console 顯示路徑。
- 更新 `docs/PENDING-WORK-INVENTORY.md` 與相關 UI 註解，避免文件仍寫「預設關閉」。

**驗收標準**
- `npm run typecheck`、`npm run typecheck:web`、`npm run build` 通過。
- `tests/bot-ui-slice.test.ts`、`tests/bot-phase2c-h1-legacy-dto.test.ts`、相關 legacy contract 測試通過。
- `npx tsx scripts/bot-ui-e2e.ts`（或 CI 等價 browser 驗收）通過：預設顯示 Bot UI；`?botUi=0` 顯示 legacy rail 且零 `/api/bots`；主流程無 raw provider／digest／內部代碼。
- 記錄證據（PR、commit、測試輸出）。

### W2 — 角色 bot 執行邊界：從提案者到任務執行者（P0，DONE）

**問題**：目前 bot chat 工具只有 `inspect_asset`、`compare_asset`、`analyze_visual`；bot 主要提出有限編輯與設定提案，不能直接承接完整行銷關卡任務。

**決策**：採「受範圍約束的任務執行者＋人類確認」，不是無限制自主 agent；任何付費／寫入仍走既有 proposal／confirm／apply 與 durable job。

**實作項目**
- 先寫規格：角色 bot 在目前 scope 內可讀取哪些 artifacts／contracts／draft／funnel data；可提出哪些 task 啟動／續跑／修訂；哪些需要人確認。
- 實作最小可行流程：至少一個角色 bot 可在對話中提出「執行目前角色關卡任務」的提案；確認後建立可追蹤的 campaign/task run；完成後把結果摘要與 artifact 連結回 conversation。
- 補權限與範圍測試：不得跨 tenant／brand／campaign；不得繞過 Gate 1B／人類 gate；不得直接呼叫付費 adapter；失敗可重試／可稽核。
- 更新角色能力卡與 cheat-sheet，明確顯示「能執行／只能提案／不能做」。

**驗收標準**
- 單元／API 測試覆蓋範圍拒絕、人工確認、run 狀態、失敗與重試、conversation 回報。
- 一個角色的完整 demo 流程：對話 → 確認 → run → 產出／狀態回報。
- 與 W1 的 Bot UI 整合（不新增另一套 UI）。

**實作結果（2026-12-30）**
- 新增 `run_stage_task` proposal kind／`campaign_stage` target；僅在 Verify／專案關卡頁、`mode=collab`、且角色與關卡配對（S1A pm-macro、S1B pm-product、S2 strategist、S3 copywriter）開放；checker／virtual／跨角色／intel／非對應頁一律拒絕。
- 確認 preview 檢查關卡狀態（已完成／等待人工核准不可重跑）；apply 重驗 scope 與 role-stage 後，只以 `RunManager` 啟動指定單一關卡 run，不自動推進下游；`CampaignEngine.runStage` 再驗上游關卡 approved/skipped、pipeline stageDef.role 與目前狀態。
- run 成功／失敗後，若為 durable proposal 且有 open conversation，追加 assistant 摘要與產出檔名；legacy 無 durable row 路徑仍可啟動 run。UI 顯示「執行目前關卡任務」白話標籤與目標。
- 更新 `content-collab` profile、registry bot projection 與相關能力表；新增 scope／engine／API／完整對話→確認→run 整合測試。
- W2 延伸（PR #43）：新增 `read_campaign_context` 唯讀工具，角色 bot 在 Verify／專案關卡頁可讀取同 campaign scope 的 `artifacts/`（JSON）與 `drafts/`（md/txt），限制檔名／路徑 traversal／大小（2MB 上限、12k 截斷）；不提供 mutation；已更新 content-collab profile、bot projection 與 Bot UI 白話工具標籤。

### W3 — 真實 Provider／角色就緒驗收（P0，BLOCKED_OWNER）

**目標**：確認不是只在 mock／測試資料可用，而是使用者在實際設定下能完成一輪行銷工作。

**實作項目**
- 準備並提交「角色模型就緒檢查」：列出 12 位正式角色的模型綁定、provider 憑證、能力缺口與可行下一步；不顯示金鑰。
- 真實 provider `/models` 唯讀 UAT 腳本／runbook（只列模型，不呼叫付費 completion）；憑證必須遮蔽。
- 以一個授權 tenant＋一個行銷目標完成一次端到端驗收：Target／brand → 角色選擇 → bot 對話／提案 → 工作流程關卡 → 資產或審批包輸出。
- 不把其他 tenant cutover／reverse 當成本項產品 blocker；另列營運待辦。

**驗收標準**
- 12 位角色的模型狀態可讀、缺 binding 時 fail closed 且有清楚指示。
- hashes／tokens 不出現於 UI 或測試輸出。
- 端到端驗收有 run／proposal／artifact／截圖與結果紀錄（由業主窗口執行）。

**實作結果（2026-12-30，工具就緒；最終 UAT 待業主窗口）**
- 新增 `scripts/role-readiness.ts`：列出 12 位正式角色的 bot 可用性、明確 model binding、provider 憑證（只輸出布林值）、模型啟用狀態、vision 必要／可選缺口與下一步；只讀手動 credential store（env={}），不輸出金鑰；退出碼區分 all ready／has blocked／檢查失敗。
- 新增 `scripts/provider-models-readonly.ts`：僅以 GET `/models` 做唯讀 provider 檢查（不呼叫 completion），只從手動 credential store 讀憑證；輸出 provider 的 `refresh_mode`、`credential_ready`、模型數量與安全欄位；不輸出 snapshot 或金鑰。
- 新增 `docs/PROVIDER-ROLE-READINESS-RUNBOOK.md`：包含角色就緒檢查、唯讀 `/models` UAT、授權 tenant 端到端驗收前置與證據要求；最終 UAT 仍需業主指定 tenant／provider／窗口。
- 新增 `tests/role-readiness.test.ts`：覆蓋 12 位角色狀態（ready／missing_model_binding／credential_missing 或 model_disabled／capability_gap）、報告不含金鑰、mock `/models` live_api 只發 GET 且不呼叫 completion。
- W3 Setup UI 延伸（PR #44）：新增 `GET /api/setup/role-readiness?tenant=` 與 Setup → 模型與供應商「角色模型就緒」面板，直接列出 12 位角色就緒狀態／模型綁定／下一步；不顯示金鑰；核心 readiness 邏輯移到 `core/runtime/role-readiness.ts` 供 CLI 與 API 共用。
- 2026-12-30 已對 live tenant 呼叫 Setup readiness API（零外部 provider 呼叫、零 tenant 寫入、不輸出金鑰）：12 位正式角色中 6 位 ready、6 位 `missing_model_binding`（`distribution-ops` 與 5 位 reviewer）；缺 binding 可由 CLI／UI 明確列出，需業主在 Team 補齊後才可進行最終真實 UAT。
- 2026-12-30 以 Playwright 實際開啟 live Setup「模型與供應商」頁驗證「角色模型就緒」面板：畫面顯示就緒 6／待處理 6、各角色模型 binding、缺 binding 角色的下一步；畫面未出現金鑰、hash 或 token。最終端到端 UAT 仍依 Manifest 由業主窗口執行。
- 2026-12-30 已執行真實 provider `/models` 唯讀 UAT（`provider-models-readonly.ts`，`env={}`，不呼叫 completion、不輸出金鑰）：`commandcode` 回 `live_api`、121 個模型（新增 112，credential_ready=true）；`minimax-cn` 回 `catalog_fallback`（供應商不支援線上模型列表），credential_ready=true、5 個模型；全程零付費 completion。

### W4 — A2A 多角色協作核心化決策（P1，DONE）

**現況**：A2A 後端、安全邊界、orchestrator console 已實作，但 `MANGO_A2A=1` 預設關閉，live server 未掛載，尚未實機 UAT。

**工作**
- 產品決策：A2A 是核心功能或選配；若核心，補正式啟用路徑（設定／UI 指示／runbook）與瀏覽器＋provider UAT。
- 若核心：確認 Bot UI 預設下 orchestrator console 可用、A2A flag 關閉時有清楚降級訊息。
- 若選配：文件標明，不阻塞核心里程碑。

**驗收標準**
- 產品決策紀錄；若啟用，完成 A2A dispatch → 確認 → recipient → waiting_approval／waiting_job → 完成 的實機路徑與安全回歸測試。
- 若維持選配，manifest 與 README 不再讓人誤以為預設已啟用。

**實作結果（2026-12-30）**
- 已決策：A2A 多角色協作列為進階／opt-in，不阻塞核心單角色行銷 bot 流程；預設 `MANGO_A2A=1` 關閉、未啟用時 UI 顯示白話停用提示，不發失敗請求。
- 新增 `docs/A2A-MULTI-BOT-DECISION.md`：決策、啟用前置（tenant/provider 窗口、W3 readiness、安全回歸、loopback／remote opt-in）、實機驗收流程與非目標；不會自行變更 production flag。

### W5 — 付費素材 job 成本證據（P1，DONE）

**問題**：目前成本上限為 best-effort；call journal 以完成後記錄為主，crash 可能留下未知成本缺口。

**工作**
- 評估並實作呼叫前 started／request 記錄與完成／失敗補寫，或等價可對帳設計；crash recovery 能標示未知成本。
- 補 UI／API 的未知成本與 budget 說明；維持未知不得寫 0。
- 補 crash／逾時／重試測試，不新增真實付費呼叫。

**驗收標準**
- job 中斷後可從 journal 分辨未呼叫／已呼叫但未知／已知成本。
- 回歸測試覆蓋 crash 與 reconcile；成本語義不在 UI 過度宣稱硬上限。

**實作結果（2026-12-30）**
- 新增 `CatalogDb.beginAssetJobCall`：adapter 呼叫前先寫 `bot_call_journal.status='started'`（無 usage/ledger，成本未知）；同 owner/attempt/purpose/call_index 不可重複 begin，fail closed 不重複付費。
- 新增 `finishAssetJobCall`：adapter 完成後才補 `finished`、asset_job_usage、usage_ledger 與 job 成本欄位，保留 started_at 與 finished_at；`markAssetJobCallUnknown`：adapter 失敗時將 started 標 `unknown`、寫 cost_unknown usage ledger，不假裝 0。
- `CampaignEngine`／`runAssetGenerationJob` 生成前自動設新 `attempt_id`；runAssetGenerationJob 改用 begin→finish；adapter throw 時 mark unknown。
- `reconcileAssetJob` 對 generating 中斷（有 staging → generated、無 staging → failed/ORPHAN_RECONCILED）呼叫 `reconcileAssetJobCallJournals`，把遺留 started 標 unknown（`ASSET_JOB_CALL_INTERRUPTED`）並補未知成本 usage，零重複 adapter 呼叫。
- AssetGenerationPanel 新增成本白話註記：成本上限是事前估算與伺服器檢查，實際扣費依供應商回報，未知成本標示待對帳；不宣稱硬上限。
- 測試覆蓋：begin/finished 生命週期、重複 begin null、adapter unknown、crash orphan reconcile、partial failure 已知+未知 usage、UI/API 既有未知成本測試。

### W6 — Legacy 退場與產品文件整理（P2，OPTIONAL；文件整理已完成）

**工作**
- 收集 active-client／API 使用證據，再規劃 `/api/harness/v2/*` Phase 5 退場與 reverse recovery；不在 W1 之前先拆。
- 清理舊 standalone 頁面文案與過時文件段落（含仍標示 asset executor 501 的舊描述）。
- 已刪對話復原 UI 留在產品決策清單；除非業主改變「deleted 不可復原」規則，不實作。

**驗收標準**
- 有 usage／migration 證據才移除 legacy；文件與實際 flag 行為一致。

**實作結果（2026-12-30，文件整理＋使用觀察機制）**
- 已校正舊文件 501／PROVIDER_IN_USE／D11 段落（PR #41）。
- 新增 `core/runtime/legacy-v2-usage.ts` 與 `scripts/legacy-v2-usage.ts`：在 `/api/harness/v2/*` middleware 以 append-only JSONL 記錄安全欄位（method/path/status/tenant、可選 client hint、UA 單向短 hash；不記 body、原始 UA 或憑證），檔案 `.legacy-v2-usage.jsonl`，5MB 輪替；`--root` 可輸出摘要。
- Legacy `/api/harness/v2/*` 仍不移除；需收集實際使用觀察證據、in-flight 遷移與 reverse recovery 後才規劃 Phase 5 退場。

## 非產品工作邊界

以下不列入本 Manifest 的產品完成度，也不應用來判斷 mango-pi 核心目標是否達成：

- 單一 tenant 的內容維護、cutover／reverse 執行與備份。
- production server 重啟、連接埠、排程與內部報告檔。
- 真實業主金鑰填入、付費 API 呼叫與 UAT 時間窗口安排（只作為 W3 的驗收前置）。
- 多主機／多 worker drain：除非產品改為多使用者 SaaS 部署，屬部署擴充工作。

## 驗收紀錄

| 工作 | 狀態 | PR／commit | 驗證證據 | 備註 |
|---|---|---|---|---|
| W1 | DONE | PR #35（merge `659a93c`） | `typecheck`／`typecheck:web`／`build` PASS；`bot-ui-slice` 27＋`bot-phase2a-router`＋`bot-phase2c-h1-legacy-dto`＋`a2a-issuance` 共 94 tests PASS；`scripts/bot-ui-e2e.ts` 19 checks PASS（預設 Bot UI、`?botUi=0` legacy 零 `/api/bots`、A2A 關閉不發失敗請求）；CI verify pass 6m16s | Bot UI 預設開啟；`?botUi=0` 回退 legacy；A2A console 依 capabilities `a2a_enabled` 避免未啟用時失敗請求；live UI 重建並重啟（bots 15／roles 12） |
| W2 | DONE | PR #37、#43 | PR #37：scope／engine／API／conversation／完整 run 測試 PASS；PR #43：`read_campaign_context` 測試（success／traversal／scope／tool not allowed）＋scope/router tests PASS；`typecheck`／`typecheck:web`／`build` PASS；CI 見 PR | 新增 `run_stage_task`／`campaign_stage` 與單一關卡 run；conversation 回報；`read_campaign_context` 唯讀 artifacts／drafts 工具；profile／bot projection／UI 更新 |
| W3 | BLOCKED_OWNER（工具就緒；live readiness／Setup UI／真實 `/models` 唯讀 UAT 已檢查） | PR #38、#44、#45、#46、#47 | `role-readiness` 3 tests PASS（含 Setup API）；typecheck／web／build PASS；live readiness：6 ready／6 missing_model_binding；Playwright 實機驗證 Setup 面板且無金鑰；真實 `/models` 唯讀 UAT：commandcode live_api 121、minimax-cn catalog_fallback，credential_ready=true，零 completion；CI 見 PR #47 | 角色 readiness CLI＋Setup UI／API＋`/models` 唯讀 UAT 腳本＋runbook；最終真實 provider／授權 tenant 端到端 UAT 待業主補齊角色與窗口 |
| W4 | DONE | PR #39 | 決策文件完成；A2A disabled UI 已由 W1 E2E 覆蓋；現有 A2A 安全／issuance 測試作為前置（CI 見 PR #39） | A2A = 進階／opt-in，不阻塞核心；真實 A2A UAT 待業主窗口 |
| W5 | DONE | PR #40 | `asset-job-call-journal` 13 tests＋`asset-version-jobs` 17 tests＋`asset-generation-api` 4 tests PASS（含 W5 started/unknown/crash reconcile）；`typecheck`／`typecheck:web`／`build` PASS；CI 見 PR #40 | pre-call started journal、finish/unknown、reconcile orphan、UI 成本語義註記 |
| W6 | OPTIONAL（文件整理＋使用觀察機制完成；legacy 退場延後） | PR #41、#42 | 文件校正＋`legacy-v2-usage` 2 tests PASS（安全欄位、middleware 記錄）；legacy `/api/harness/v2/*` 尚未移除，需實際 usage 證據；CI 見 PR #42 | 更新 CONSTITUTION／HARNESS-ROUTER／PENDING 過時 501 與 PROVIDER_IN_USE 描述；新增 legacy v2 使用觀察與摘要 CLI；deleted conversation restore 仍留決策清單 |
