# MANGO-PI — 未完成工作與現況盤查（2026-12-26）

> 本文件整理目前仍存在的缺口、已修正項目與後續優先序；與 `docs/CONSTITUTION-SSOT.md` 衝突時以 SSOT 為準。
> 所有未標示「已完成」的項目都不得當成已上線。

## 已完成／已修正（本輪）

- Phase 2C 真實 cutover：`self-portfolio` 已執行（cutover_id `cutover_2026-12-26t16-42-04-787z_bfbe69c5`；reverse 未執行）。
- H1 全頁 legacy v2 DTO fixture、H9 多 process／多 app cutoff→drain、`scripts/bot-cutover.ts` 正式 typecheck、runbook 已補。
- Cutover readiness 新增 `WORKSPACE_ASSISTANT_MODEL_DISABLED`／`PROVIDER_CENTER_UNAVAILABLE` gate。
- 2026-12-26 業主修正：角色 registry 不再硬寫預設 `model_binding`（初始未綁定）；角色選單只能從 setup 已啟用模型人工選擇；未綁定角色允許先儲存其他欄位（執行時 fail closed）。
- 2026-12-26 業主修正：setup 的「刪除設定」採 logout／卸載語義（移除 provider 設定、模型選擇與已存 API Key；保留底座定義；不因角色引用阻擋）。`reset` 同時移除該供應商 live model cache。
- pi-ai 內建目錄只作能力 metadata；不再自動 visible／enabled；使用者輸入憑證並 live fetch 後才出現/勾選模型；UI 新增憑證驗證取得模型流程。
- 真實 tenant 的 derived projection role default bindings 清理；未授權的 OpenAI／DeepSeek provider 設定已還原（保留原 assistant 使用的 minimax-cn 設定）。
- 2026-12-26 業主定案：credential policy 改為 manual-only；process.env／mmx／pi-ai env fallback 不再自動採用（呼叫端明確注入或 `allowEnv:true` 才可用）；Setup 只接受 UI 手動儲存的憑證。
- 2026-12-26 業主定案：未綁定角色可先儲存其他欄位；Team UI 與 API 皆允許，執行時缺 binding 仍 fail closed。
- 2026-12-26 Setup 手動憑證流程隔離 E2E 完成：`scripts/setup-manual-credentials-e2e.ts`（11 checks）新增／編輯／Team 選單／logout／自訂供應商；`scripts/model-settings-e2e.ts` 維持通過。
- 2026-12-26 custom bot tombstone／生命週期完成（§12.9）：`core/runtime/bot-tombstone.ts`、registry tombstone loader、delete/rollback/audit、bot API 拒絕修改 deleted、同 slug 重建清除 marker；`tests/bot-tombstone.test.ts`。
- 2026-12-26 Phase 4 Bot UI 第一切片完成（flag `?botUi=1` 預設關）：`ui/web/src/botUi.ts`、`BotChatRail.tsx`、BotRail per-bot roster、既有 bot conversation API、server-only history；legacy v2 預設不變；`tests/bot-ui-slice.test.ts` 13 tests。

## 尚未完成／待驗收

### Setup、Provider Center、角色 UI
- Setup／Team 瀏覽器 smoke 已完成：`scripts/model-settings-e2e.ts` 通過；新增 `scripts/setup-manual-credentials-e2e.ts` 以 mock fetcher 驗證手動憑證、live fetch、Team 選單、logout 與底座重新加入；兩者零真實 API。
- 決定：Provider snapshot 保留 pi-ai 內建模型 metadata（source=builtin，預設 visible=false）供能力推斷；不作為可選清單，不再列為 blocker。
- Provider「刪除設定」已完成單元/整合測試與 Playwright 操作確認（`setup-manual-credentials-e2e.ts`）。
- 多供應商並存（minimax-cn + commandcode）與真實 provider `/models` 實測（不呼叫付費 completion）仍待實機 UAT；憑證失效重新驗證已有 mock 測試。

### Phase 3 A2A／Orchestrator
- A2A `inbox/outbox`、orchestrator dispatch→人工確認→apply、grantor/recipient digest、durable lease/fence/journal/reconcile、server worker 與 formal grant flow 尚未實作（D4/D6/D7；herdr 第一版不接）。
- A2A 需獨立 feature flag 與新一輪 staging／fresh review；不得在真實 cutover 後直接混入。

### Phase 4 Bot UI／Phase 5 退場
- Phase 4 已完成第一切片（BotRail per-bot roster、capability/模型來源、per-bot conversation、flag `?botUi=1` 預設關）；尚未完成：proposal card/apply、orchestrator console、審批佇列、封存/刪除對話 UI、較舊訊息分頁、chat 失敗重抓 server history、Playwright K1–K5 視覺/API 對照。
- D8：`/api/harness/v2/*` 退場需 active-client 證明、用量觀察、in-flight 遷移與 reverse recovery；Phase 5 未做。
- `bot_proposals` durable API／狀態機、`recordAssetJobCall` 完整 actor/journal/bot 整合仍未完成；custom bot tombstone／lifecycle 已完成。

### Assets／成本／測試
- Asset chat proposal kinds 仍回 501（目前走專用 Assets 面板 API）；需整合或明確認可維持獨立路徑。
- D11：cost cap 是 best-effort；max_turns/task max_calls CAS hard 上限之外仍有部分成本護欄需補；usage 未知成本維持 NULL 但 budget/UI 設計需持續驗證。
- 真實 cutover 後的實體營運：其他 tenant 未 cutover；真實 reverse 未演練／未執行；多主機／多 worker 真實 drain 仍未演練（目前僅單機與 temp process 測試）。
- 真實 provider 付費 smoke 僅既有一次授權的 MiniMax 影像 smoke；不可自行增加付費呼叫。
- `docs/ROLE-AGENT-BOT-REDESIGN-PROPOSAL.md` 部分早期條文仍保留舊 PROVIDER_IN_USE 設計（已於文件頂端加 2026-12-26 業主修正註記；後續可整理合併）。

## 驗證（2026-12-26）

- `npm run typecheck` PASS；`npm run typecheck:web` PASS；`npm run build:web` PASS。
- 全量 `npm test`：67 files / 737 tests PASS。
- 所有測試使用 temp/mock；未新增真實 provider 付費呼叫。

## 真實環境現況（2026-12-26）

- Tenant：`self-portfolio`（`/Users/kaecer/workspace-1/mango-pi-clients`）。
- Cutover：已完成、`status` mode=cutover valid=true；reverse 未執行。
- Setup 目前掛載：`minimax-cn`（credentials；MiniMax-M4、DeepSeek-Flash、MiniMax-M3.1-Flash）與 `commandcode`（credentials；7 個模型）；OpenAI／DeepSeek 先前由本工作階段誤加設定已移除，底座仍在新增目錄。
- 角色：所有 role bots 初始 model_binding 未設定；由使用者在 Team 人工選擇。
- 備份：`/tmp/mango-mpi-clients-backup-*`、`/tmp/mkt.config.local.*`；cutover backup 保留於 tenant `.bot-cutover/backups/`。
