# MANGO-PI — 未完成工作與現況盤查（2026-12-30）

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
- 2026-12-26 Phase 4 Bot UI 第一／第二切片完成；**2026-12-30 W1 起 Bot UI 預設開啟**（`?botUi=0` 可回退 legacy）：per-bot roster、capability/模型來源、per-bot conversation、archived/reopen/delete UI、舊訊息分頁、chat 失敗重對帳；legacy fallback 維持零 `/api/bots` 請求；相關測試與 `scripts/bot-ui-e2e.ts` 已同步。
- 2026-12-27 UI 修正：AI 工作區助理模型改讀 workspace-assistant bot store（不再顯示 legacy config 舊值）；Team 角色讀取改由 bot store 投影 `model_binding`（切換後不再顯示「尚未設定模型」）；Team 移除全域模型範本與「讀參考圖時自動切換 VLM」。
- 2026-12-27 UI/UX 文案清掃：主導覽頁（Home/Team/Target/Workflow/Verify/Assets/Setup/AI 工作區）移除工程師註記、內部代碼、`sha256`／`Gate 1A`／`樂觀鎖`／`mutation`／`fallback`／`VLM` 等字樣；模型過濾改為「只列出多模態模型」；技術細節收進「技術資訊」。
- 2026-12-27 `bot_proposals` 整合：bot-aware／cutover 路徑核發 proposal 時寫入 durable `bot_proposals`（保留 legacy pending）；新增 `POST /api/bots/:botId/proposals/:proposalId/apply`（execution digest、actor check、CAS/lease/fence、handler 與 replayed apply）；legacy apply 成功後同步 durable row 狀態；新增 Phase 2C durable creation→confirm→apply 測試。
- 2026-12-27 Phase 4 UI proposal slice：BotChatRail 新增 durable 提案面板（清單、狀態、確認／拒絕／套用、失效原因提示、重新整理）；API client 接 list/confirm/reject/apply；assistant 模型權威改由 provider snapshot `assistant_model_authority` 判斷，legacy 模式不呼叫 `/api/bots`（維持 legacy zero /api/bots 契約）。

## 尚未完成／待驗收

### Setup、Provider Center、角色 UI
- 低優先：未掛在主導覽的舊 standalone 頁面（LaunchWizard、Dashboard、ReadOnly 頁面）尚未做同等的 UI/UX 文案清掃。
- Setup／Team 瀏覽器 smoke 已完成：`scripts/model-settings-e2e.ts` 通過；新增 `scripts/setup-manual-credentials-e2e.ts` 以 mock fetcher 驗證手動憑證、live fetch、Team 選單、logout 與底座重新加入；兩者零真實 API。
- 決定：Provider snapshot 保留 pi-ai 內建模型 metadata（source=builtin，預設 visible=false）供能力推斷；不作為可選清單，不再列為 blocker。
- Provider「刪除設定」已完成單元/整合測試與 Playwright 操作確認（`setup-manual-credentials-e2e.ts`）。
- 多供應商並存（minimax-cn + commandcode）與真實 provider `/models` 實測（不呼叫付費 completion）仍待實機 UAT；憑證失效重新驗證已有 mock 測試。

### Phase 3 A2A／Orchestrator
- PR #11–#23（main `6369a5c`）已完成：dispatch issuance／confirm grantor+recipient snapshot／apply queued task、broker claim/fence/journal/usage、messages/artifacts 儲存與唯讀 API、worker model responder／背景 loop、recipient proposal waiting_approval、asset job waiting_job 狀態回寫、capability/snapshot revalidation、artifact realpath／sha／scope／大小驗證、Orchestrator console UI。旗艦安全修補含 M4 review High H-1/H-2/H-3（path traversal、grantor scope、API caller 身分）。
- 本輪補 A2A Medium 修補：output artifact 存在／sha／scope／不得重用 input grant 驗證（scoped task 不得用 null brand/campaign 繞過）；confirmation 詳情單筆壞 artifact 回 `artifact_errors` 不 409；confirmation preview 解析實際 asset_version 名／檔名並拒絕 ref_id 與 asset 不一致；proposal↔task 同交易＋fence＋sweep＋cancel endpoint（cutover freeze／deployment lock／applying race 防護）；proposal applying 的 claim 改 retryable 不標 stale；nested dispatch parent hop／visited 進 digest 與 guard＋parent 參與者檢查；content_json 32KB／深度 8／正規化 denylist＋base64 value 檢查；ref 長度／不安全 scope 檢查；非 loopback A2A 路由需 --allow-remote-a2a；artifact hash 改串流；sweep 驗證 job_id 存在。
- **2026-12-30 已完成**：PR #27–#33 完成 asset proposal executor／`waiting_job` 全流程（角色 bot chat／A2A recipient asset_action proposal、durable asset job、A2A waiting_job 狀態回寫、§7.6 task/route/asset version 重驗、成本上限與 A2A task budget、operator reconcile／resume、direct background runner 與 worker recovery、metadata whitelist／sanitize、UI 中文標籤）；M4 fresh review → DSF r2–r5 逐輪 findings 修補 → DSF r6 **APPROVE**（0 Critical/High/Medium；報告 `/tmp/a2a-asset-proposal-review-dsf-r6.md`）。
- 2026-12-30 W4 產品決策：A2A 列為進階／opt-in，不阻塞核心單角色行銷 bot；預設 `MANGO_A2A=1` 關閉且 UI 顯示停用提示。真實 A2A UAT、feature flag／staging 演練與其他 tenant cutover 仍需業主窗口；多主機／多 worker drain 分散式鎖 scope 未拍板（見 `docs/A2A-MULTI-BOT-DECISION.md`）。

### Phase 4 Bot UI／Phase 5 退場
- Phase 4 已完成前三切片（含 durable proposal 面板／confirm／reject／apply）；尚未完成：復原已刪對話 UI（現行設計 deleted 不可復原，需先拍板）；orchestrator console 已於後續 Phase 3 完成並屬 A2A opt-in UI。已補 focus trap、跳至最新/對話搜尋、durable proposal panel、跨 bot 審批佇列、K3 capability final route、K4 切 bot 隔離、K1 剩餘矩陣（offline_rules／無 vision／無 writeTarget／專案覆寫 UI/API 對照）；`scripts/bot-ui-e2e.ts` 18 checks。
- D8：`/api/harness/v2/*` 退場需 active-client 證明、用量觀察、in-flight 遷移與 reverse recovery；Phase 5 未做。
- `bot_proposals`：durable 核心狀態機、list／get／confirm／reject／apply API、bot-aware／cutover 核發落地與 legacy apply 同步已完成（未 cutover 的 legacy 舊路徑維持不寫 durable）；apply execution snapshot 已重解析 current route fingerprint／bot／model／policy／role context，變更即 stale。security review 修補已含：legacy apply 查 durable 狀態與 operator/digest/TTL、durable row 缺失 fail closed、legacy replay 先驗 actor/狀態再補同步、durable issuance 寫入失敗 fail closed、durable apply／handler freeze 檢查；legacy durable 提案已改走同一個 applyBotProposal durable CAS／lease／fence；High 3 freeze 跨 process 已用 deployment lock async 變體包住 claim→執行（`withDeploymentLockAsync`）。High 2 已定案 A（單機 loopback 信任邊界）：預設只允許 loopback、非 loopback 需明確 --allow-remote、tenant/actor 視為單一 owner scope；apply 後置登錄仍在鎖外屬 replay 收斂備註。尚未做 A2A recipient extension、legacy apply 全流程改讀 durable。custom bot tombstone／lifecycle 已完成。

### Assets／成本／測試
- **已完成（commit `b5820e6`）**：`recordAssetJobCall` actor/journal/bot/usage 整合（`core/db/catalog-db.ts`、`core/runtime/asset-version-jobs.ts`、`tests/asset-job-call-journal.test.ts` 10 tests；相關 24 tests PASS）。限制：目前直接寫 finished journal（無 pre-call started）、executor 使用相容值 `actor_id=image-adapter`、`owner_attempt_id` 空時 fallback `attempt-default`。
- **2026-12-30 已完成**：角色 bot chat／A2A asset proposal kinds 已整合 durable asset job／waiting_job（PR #27–#33；DSF r6 APPROVE）；專用 Assets 面板 API 維持相容。
- D11：cost cap 是 best-effort；max_turns/task max_calls CAS hard 上限之外仍有部分成本護欄需補；usage 未知成本維持 NULL 且不可寫 0。2026-12-30 W5（PR #40）已補 asset job pre-call started journal、finished／unknown 補寫、crash reconcile 與 UI 成本語義註記；budget/UI 仍需持續驗證。
- 真實 cutover 後的實體營運：其他 tenant 未 cutover；真實 reverse 未演練／未執行；多主機／多 worker 真實 drain 仍未演練（目前僅單機與 temp process 測試）。
- 真實 provider 付費 smoke 僅既有一次授權的 MiniMax 影像 smoke；不可自行增加付費呼叫。
- `docs/ROLE-AGENT-BOT-REDESIGN-PROPOSAL.md` 早期 `PROVIDER_IN_USE` 阻擋條文已由 2026-12-26 業主修正（Setup 刪除改 logout／卸載語義；保留底座定義、不因角色引用阻擋）取代，文件頂端已加修正註記；不再作為現行實作依據。

## 驗證（2026-12-27）

- `npm run typecheck` PASS；`npm run typecheck:web` PASS；`npm run build:web` PASS。
- 全量 `npm test`：69 files / 763 tests PASS。
- 所有測試使用 temp/mock；未新增真實 provider 付費呼叫。

## 真實環境現況（2026-12-26）

- Tenant：`self-portfolio`（`/Users/kaecer/workspace-1/mango-pi-clients`）。
- 最新 commits：`b5820e6`（asset job call journal 整合）、`391e4e1`（UI/UX 文案清掃）、`be67ff8`（多模態標籤）、`ee19f71`（Team bot-store model reading）、`853a56e`（assistant selector）。
- Cutover：已完成、`status` mode=cutover valid=true；reverse 未執行。
- Setup 目前掛載：`minimax-cn`（credentials；MiniMax-M4、DeepSeek-Flash、MiniMax-M3.1-Flash）與 `commandcode`（credentials；7 個模型）；OpenAI／DeepSeek 先前由本工作階段誤加設定已移除，底座仍在新增目錄。
- 角色：由使用者人工選擇；目前已綁定 `art-director`、`copywriter`、`pm-macro`、`pm-product`、`strategist`、`video-director`；未綁定 `distribution-ops`、`reviewers/brief-auditor`、`reviewers/copy-auditor`、`reviewers/positioning-auditor`、`reviewers/strategy-auditor`、`reviewers/vlm-visual-qa`。
- 備份：`/tmp/mango-mpi-clients-backup-*`、`/tmp/mkt.config.local.*`；cutover backup 保留於 tenant `.bot-cutover/backups/`。
