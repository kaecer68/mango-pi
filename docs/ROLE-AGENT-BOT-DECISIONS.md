# MANGO-PI 角色 Agent Bot 正式決策表（Phase 0）

- 狀態：**Phase 0 正式決策，已拍板（2026-12-25）**
- 決策者：業主（透過本次 Phase 0 指示）
- 對應設計文件：`docs/ROLE-AGENT-BOT-REDESIGN-PROPOSAL.md`（v7，2336 行，sha256 `ae2c96783a2455bbff5912c39ac3fd4273324e0cf819573340813cb669f67a80`）
- 對應審查：`kimi-coding/k3.1-pro` 第 7 輪 **APPROVE（設計文件核准；非實作或 cutover 許可）**
- 權威順序：`docs/CONSTITUTION-SSOT.md`（最高原則）→ 本決策表 → `docs/ROLE-AGENT-BOT-REDESIGN-PROPOSAL.md`（從屬設計規格）/ `docs/HARNESS-ROUTER-ARCHITECTURE.md`
- 範圍：Phase 0 決策與文件同步。**本表不代表任何實作、migration 或 cutover 已完成。**

## 1. 正式決策 D1–D12

| ID | 決策主題 | 正式決策 | 相位／執行注意 |
|---|---|---|---|
| **D1** | 全域 `assistant_model` 去留 | 保留為 **明確的 `workspace-assistant` bot／legacy workspace adapter**，不再作為所有角色 bot 的模型權威。新 API 必須明確指定 `bot_id`；legacy `/api/harness/v2/*` 只以固定的 workspace adapter 投影回應，並標示實際 bot。 | Phase 1 仍以舊 `assistant_model` 為寫入權威，bot store 為 derived read-only projection；Phase 2 cutover 後舊 composer/proposal 只能委託 `workspace-assistant` bot，不得再讀成全域所有角色模型。 |
| **D2** | Bot model 與 Team 角色 `model_binding` 的權威 | 目標為 **bot store 單一可寫**；Team 角色模型、composer、舊 proposal 必須收斂到同一個 bot model 契約；`orchestrator` 與 singleton 只可經 model-only 端點設定；custom 角色建立必須帶必填 binding；舊 role YAML `model_binding` 只作 migration input／備份；不得雙寫兩份 YAML。 | **Phase 1 pre-cutover 例外**：舊 role YAML（含 tenant role override）與全域 `assistant_model` 仍是唯一寫入／執行權威；每次舊寫入成功後同步重建並驗證 derived read-only bot projection；`PUT /api/bots` 對 role model 回 `409 BOT_CUTOVER_REQUIRED`。Phase 2 才切到 bot store 唯一權威。 |
| **D3** | Conversation 隔離方式 | 採 **固定 conversation scope**：`scope_kind` 限 tenant/brand/campaign，建立後不可變；tenant scope 不是 wildcard；每則訊息保存 canonical source／write scope；prompt history 只由 server 讀取，**禁止 client history 與 DB history 合流**；legacy history 隔離。 | Phase 1 先建 server-side conversation 儲存與固定 scope；不得用 client 傳入歷史繞過 scope。 |
| **D4** | `herdr` 是否第一版接 | **第一版不接 herdr**。herdr 只定位為 a2a transport/framework，不是 agent；v1 schema 不放 `runtime.external_ref`；未來若接，透過獨立 adapter，不能讓 herdr 成為 bot/model/policy 權威。 | 可獨立延後；不阻塞 Phase 1 共用 bot registry/model/conversation。 |
| **D5** | Role bot memory | **v1 不做 role bot memory，也不建 `bot_memory` 表**；v1 只保留明確 conversation 與 a2a task/artifact 記錄，避免跨對話外流面。 | 若未來要 memory，需另做權限、隔離與 SSOT 設計，不得默認啟用。 |
| **D6** | A2A 是否允許 bot 自動發起／自動回覆 | **不允許繞過人確認**。A2A 只能走 `dispatch proposal → 人確認（confirmed_digest）→ apply`；v1 不提供公開 `POST /api/a2a/tasks`、claim/message/settle；worker 為 server 內部執行主體；server 強制 `requires_human_confirm=1`；recipient proposal 必須關聯 task，`waiting_approval` 後須完整處理 apply／reject／expire／stale／cancel 與 `waiting_job` 完成路徑。 | A2A Phase 3 可獨立開 flag 延後；共用 chat/durable P0 不可延後。Phase 3 啟用前必跑 D19–D23、grantor/artifact/waiting_job 驗收。 |
| **D7** | Orchestrator 是否可寫入他人 scope | **Orchestrator 無 mutation 權限**，不得冒充 recipient，也不取得全域 artifact 讀權。跨角色／跨專案一律走 grantor 三主體模型（orchestrator／grantor／recipient）與明確 artifact grant；source scope、write target 與 grant scope 分離。 | 任何 handoff 不繼承權限；沒有 grant 不得讀 artifact；禁止用 sender 身分偷偷擴權。 |
| **D8** | 舊 `/api/harness/v2/*` 退場 | 先保留一個相容期並提供舊 DTO projection／legacy workspace adapter；必須完成用量觀察、in-flight 遷移與 reverse recovery，**證明沒有 active client** 後才退場，不做永久相容層。 | Phase 2 前後都必須可回退；D8 不是 Phase 1 開工 blocker，但 Phase 5 cutover 驗收需有證據。 |
| **D9** | Bot 是否跨 tenant 共用 | Registry bot 定義可跨 tenant 當模板，但**授權主體是 `(tenant_id, bot_id)`**；tenant override 是實際設定；tenant 不可改 kind 或冒充 orchestrator；自訂 bot 需完整 lifecycle 與 tombstone。 | 不得用共享 registry 模板跨越 tenant 權限；所有 API/route/usage/audit 必須帶 tenant + bot 身分。 |
| **D10** | 專案 execute/review 模型覆寫是否保留 | **保留** `role_bindings`、`stage_models`、`checker_stage_models`（以及專案 role/stage skills 進入 role execution context）；納入單一 precedence、`project_config_digest`、`resolved_model_digest` 與 usage。 | 正式 precedence：execute = 專案 `stage_models[stage]` → 專案 `role_bindings[role]` → bot `purpose_overrides.execute` → bot primary；review = 專案 `checker_stage_models[stage]` → 專案 `role_bindings[checker]` → bot `purpose_overrides.review` → bot primary。明確 override 存在但無效必須 fail closed，不得靜默落到下一層；要廢除需另做顯式遷移。 |
| **D11** | 預算是否為 hard cost cap | v1 成本上限採 **best-effort + 呼叫前檢查**，UI 不宣稱「絕不超過」；`max_turns`（run）與 a2a task `max_calls` 是 hard 上限並以 CAS 計數；hard cost cap 需另立 reservation/settlement 設計。 | 成本未知必須保持 NULL，不得寫 0；付費呼叫前落盤 durable job/journal；任何預算語義不得誤導使用者。 |
| **D12** | 是否保留 `bot_revisions` 觀測表 | **v1 保留** `bot_revisions`（digest + sanitized snapshot + section digests）；不得默認刪除或省略；若未來廢除需顯式遷移與歷史保留方案。 | Phase 0 已納入；Phase 2 cutover 前必須能證明歷史配置可追溯。 |

## 2. Phase 0 已完成項目

- D1–D12 已形成本正式決策表。
- 已同步更新 `docs/CONSTITUTION-SSOT.md`：
  - §9 模型權威與 Phase 1 pre-cutover／Phase 2 cutover 區分、bot purpose precedence、專案 execute/review 覆寫承認。
  - §10.5 `role_bindings`、`stage_models`、`checker_stage_models` 與 digest 的正式地位。
  - §11 Router 的 `bot_id` 維度、bot 無條件安全規則、固定 conversation scope、A2A 單一核發與 grantor/recipient 邊界。
  - 新增 §十二「角色 Agent Bot（Role Agent Bot）」總則。
- 已同步更新 `docs/HARNESS-ROUTER-ARCHITECTURE.md` 的 Phase 0 接入與 bot 邊界。
- 未修改實作程式、未新增 migration、未執行 provider 呼叫或 cutover。

## 3. Phase gates

| Gate | 狀態 | 條件 |
|---|---|---|
| Phase 0 | **完成** | 本決策表、SSOT／架構文件同步；無程式變更 |
| Phase 1 | **可開始實作** | 依 Phase 1 pre-cutover 規則：舊 role YAML／assistant_model 為唯一寫入權威；bot store 為 derived read-only projection；先做 registry、唯讀 bot API、conversation/usage/audit；每次舊寫入重建並驗證 projection；不得提前切換權威 |
| Phase 2 cutover | 需要 Phase 1 acceptance | D10/D11/D12 已拍板；仍需 Phase 1 acceptance、非終態 job reconcile、legacy v2 DTO/projection、drain 與 reverse recovery |
| Phase 3 A2A | 可獨立延後／需 flag | D6/D7/D10 已拍板；仍需 D19–D23、grantor/artifact/waiting_job 驗收；不得繞過人確認；herdr 仍不接入 v1 |
| Phase 5 legacy v2 退場 | 需要證據 | 完成 D8 active-client 證明、usage 觀察、in-flight 遷移與 reverse recovery |

> 本決策表不自動授權 Phase 1 以外的實作；任何實作變更仍須依 proposal 的 Phase acceptance 與 SSOT 同步紀律逐步驗收。
