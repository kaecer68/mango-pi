# MANGO-PI 角色 Agent Bot 重新設計提案（Role Bot Architecture Proposal）

> **2026-12-26 業主修正（優先於下文舊設計）**：① Setup 刪除供應商設定採 logout／卸載語義：只移除 provider 設定、模型選擇與已存 API Key，**不刪除底座供應商定義，也不因角色引用而阻擋**（角色由使用者自行改選）；② 角色 registry 不硬寫預設 `model_binding`，角色模型由使用者在 Team 從 setup 已驗證憑證後取得的模型清單人工選擇；③ pi-ai 內建模型僅作能力 metadata，不自動 visible／enabled；使用者輸入有效憑證後才向供應商取得最新模型清單。
>

> **版本 v7（2026-12-25）** — 依 k3.1-pro 第六輪設計審查（Verdict = `REVISE`，只剩 1 組 recipient schema 同步）修訂。逐條處置見 **§20 Sixth-round review response**；**§15–§19 為歷史處置紀錄**，不是最終關閉證明。
> 狀態：**設計提案（未實作）**。本文件不修改任何實作程式、不新增 migration、不呼叫任何真實 provider API、未輸出任何金鑰／憑證。
> **2026-12-25 Phase 0 更新**：D1–D12 已由 `docs/ROLE-AGENT-BOT-DECISIONS.md` 正式拍板；Phase 0 決策與 SSOT 同步完成；Phase 1 可依 pre-cutover（舊權威＋derived read-only projection）開始，Phase 2 cutover 仍需 Phase 1 acceptance、drain、reconcile 與 reverse recovery。
> **2026-12-25 Phase 1 實作對應**：Phase 1 pre-cutover 已實作（bot registry／derived read-only projection／ResolvedBotModel／Phase 1 DB tables／唯讀 bot API／server conversation／usage NULL 修正）；Phase 2A/2B/2C 亦已實作，**2026-12-26 已對真實 tenant `self-portfolio` 執行 cutover**（reverse 未執行）。詳見 `docs/CONSTITUTION-SSOT.md` §12.6。
> 定位：回應業主 2026-12-25 定案「一個角色就是一個 agent bot；總控 orchestrator 也是 bot；herdr 只是 a2a 協議／框架層，不是 agent」。
> 與既有文件的關係：`docs/CONSTITUTION-SSOT.md`（§9 模型綁定、§10.5 專案配置、§11 AI 助理 Harness Router）為最高原則；`docs/HARNESS-ROUTER-ARCHITECTURE.md` 為從屬規格。本提案若與兩者衝突，**以 SSOT 為準，且必須先由業主拍板修訂 SSOT 才能實作**（SSOT §11.7 同步紀律）。
> 範圍限制：不引入 omp / pi-coding-agent / Redux / React Flow / TipTap / Monaco / Slate；不動 `pm-os-pi` 與 `marketing`。
> Repo 基準：`/Users/kaecer/workspace-1/mango-pi`，commit `c9c0071`。
> **審查報告不是實作許可**；本 v7 由 fallback 作者完成修訂，仍需 k3.1-pro 複審與業主對 D1–D12 的正式拍板，**不得視為已 APPROVE**。

---

## 0. 閱讀方式、名詞對照與已核對事實

### 0.1 名詞對照

| 名詞 | 現況對應 | 本提案定義 |
|---|---|---|
| **角色（role）** | `registry/roles/<ref>/profile.yaml` + `overlay.md`；tenant 覆寫 `overrides/roles/<ref>/profile.override.yaml`（`core/engine/override-resolver.ts`） | 職能定義。**角色不是身份** |
| **Profile（Harness Profile）** | `registry/harness-router/profiles/*.yaml`（`AssistantHarnessProfile`） | **能力包**。不是身份、不是模型 |
| **Bot** | （現況不存在） | **身份 + 模型 + 對話 + 政策 + a2a 端點** 的唯一權威實體 |
| **Principal** | （現況不存在） | 授權主體 = `(tenant_id, bot_id)`。registry key 可跨 tenant 當模板，**不構成跨 tenant 身份或存取權**（D9） |
| **Orchestrator Bot** | （現況不存在） | server 內建 singleton；只派發與彙整，無 mutation |
| **Execution actor（virtual / deterministic executor）** | `VIRTUAL_ACTOR_ROLE_IDS`（`visual-production`、`asset-indexer`）、`VIRTUAL_ACTOR_STAGE_IDS` | **不是 bot**；不需模型 binding、不收 a2a、不開對話。僅以 `actor_type/actor_id` 做 usage/audit 歸屬 |
| **Runtime / Transport** | `pi-ai complete`（`harness-responder.ts`）、`pi-agent-core Agent`（`agent-factory.ts`） | 執行層。**不決定身份與權限** |
| **herdr** | 本機 CLI（`herdr 0.9.5`） | **a2a 協議／框架層**。pane id / session id 只是 transport handle，**永遠不是 bot identity**（D4：第一版不接） |

### 0.2 已核對的現況事實（v2 補充；全部在 repo 內逐一確認）

**模型相關**

1. `core/runtime/harness-responder.ts` 的 `createHarnessResponder()` 固定 `readAssistantModelBinding(loadMktConfig(...))`，明寫忽略 scope 角色模型。
2. **模型有多個寫入點**：`ui/api/harness-v2-routes.ts` 的 `executeProposal()` 可寫全域 `assistant_model`（`updateModelSlots`）與 tenant role YAML（`updateTenantRoleModelBinding`）；`ui/web/src/components/AssistantModelSelect.tsx` 直接 `updateModelSlots({ assistant_model })`；`ui/api/team-routes.ts` 的角色 patch 亦可寫 `model_binding`。
3. **模型有多個讀取點**：`ui/api/harness-v2-routes.ts` 的 `buildAssistantRouterContext()`（vision gate 與 `assistant_model_digest`）、`buildV2Snapshot()`（`assistant_model` / `role_execution_model`）、chat prompt 皆以**全域助理視圖**為準。
4. **專案層模型覆寫有兩種**：`CampaignProjectOverrides`（`shared/types.ts`）同時有 `role_bindings` / `role_skills` 與 `stage_models` / `checker_stage_models`；`core/engine/state-machine.ts` 的 `applyProjectRoleConfig()` 會把 `role_bindings` 套到 role profile（**優先於 role 檔案的 `model_binding`**）。
5. **task-runner 的 checker 目前沿用 maker 模型**：`core/engine/task-runner.ts` 呼叫 `runCheckerGate({ model: makerModel.model, ... })`，並以 `makerModel.model.provider/id` 寫 usage。切換模型權威時**必須**補這條路徑的回歸。
6. **virtual executor 可無模型**：`tests/role-model-binding.test.ts` 有「virtual executor（asset-indexer）無角色 profile：stage/pipeline alias fallback 仍可用」的既有測試；`asset-indexer` 是確定性執行器。
7. `shared/model-binding.ts` 的 `normalizeModelBinding()` **不嚴格**：會忽略非法 `thinking`、`Math.floor` 正數 `max_tokens`、不拒絕未知欄位。
8. 角色實際數量是 **13**（`registry/roles/**/profile.yaml`）：`art-director`、`copywriter`、`distribution-ops`、`pm-macro`、`pm-product`、`site-crawler`、`strategist`、`video-director` + `reviewers/{brief-auditor, copy-auditor, positioning-auditor, strategy-auditor, vlm-visual-qa}`。另有 tenant custom role（`ui/web/src/BotRail.tsx` 的新增角色表單、`ui/api/team-routes.ts` 的 `POST /api/roles`）。

**Scope / API / 對話**

9. `shared/harness-scope.ts` 的 `ResolvedHarnessScope` 有 `roleId` / `actorType`，但 `scopeKey` 與 route fingerprint（`assistant-harness-router.ts`，版本字串 `assistant-harness-route-v1`）**都不含 bot 身份或 bot 模型**。
10. **舊 v2 client 寫死 `scopeVersion: 2`**：`ui/api/harness-v2-routes.ts` 的 `requireScopeVersion()` 只接受字面 2；`shared/types.ts` 與 `ui/web/src/HarnessChatRail.tsx` 亦寫死 2。直接升級會讓舊 client 全數 400。
11. **client history 會進 prompt**：`HarnessV2ChatRequest.history`（`shared/types.ts`）由 `harness-v2-routes.ts` 直接傳給 responder；`buildHarnessChatPrompt()` 以 `[untrusted ${role}]` 前綴包裝，但仍是 prompt 內容。
12. **對話只在前端**：`ui/web/src/HarnessChatRail.tsx` 以 `useState` + `scopeBucketKey()` 分桶；server 端零 conversation 表（在 commit `c9c0071` 的**追蹤檔案**中 `git grep -i conversation` 為 0 命中；本提案文件本身是唯一例外）。
13. **提案是 in-process**：`pendingProposals = new Map()`（上限 500），跨 process/restart 失效。
14. **proposal kind 是封閉集合**：`PAYLOAD_KEYS`（`harness-v2-routes.ts`）與 `HarnessProposalTargetV2`（`shared/types.ts`）都是白名單；只登記名稱不足以產生可執行提案。

**成本 / durable / 邊界**

15. **一般 usage writer 會把未知成本寫成 0**：`CatalogDb.recordUsage()` 使用 `entry.estimated_usd ?? 0`；只有 asset 專用的 `recordAssetJobCall()` 才用 `costKnown` 寫 `NULL`。`summarizeUsage()` 雖能從 `NULL` 推導 `cost_unknown`，但救不回已寫入的 0。
16. **asset job 已有成熟 durable 契約可複用**：`core/runtime/asset-version-jobs.ts` 有 payload 比對 + `IDEMPOTENCY_CONFLICT`、`transitionAssetJob(jobId, from[], to, patch)` 的條件式（CAS）狀態轉移、`generating → needs_reconcile`、`refreshRouteBinding` 每步重驗、`reconfirmation_required`、`recordAssetJobCall` 與 `asset_job_usage` 同交易。
17. **bot id 不能直接用現有 slug 規則**：`ui/api/utils.ts` 的 `requireParam()` 只允許 slug 且拒絕 encoded slash；`role:reviewers/vlm-visual-qa` 這種 id 需要專屬 grammar。
18. `usage_ledger.role_id` 是 NOT NULL 且是唯一維度；asset job 以字串 `'image-adapter'` 塞進 `role_id`。

---
## 1. 現況問題重述：為何「單一助理 + profile route」不能滿足 per-role model / per-role bot / a2a

### 1.1 現行架構

```text
使用者（任何頁面 / 角色 / mode）
   │ canonical scope inputs
   ▼
shared/harness-scope.ts → ResolvedHarnessScope（scopeKey、allowedTools、allowedProposalKinds、advisoryOnly）
   ▼
core/runtime/assistant-harness-router.ts
   │ Layer 1：從 registry/harness-router/profiles/*.yaml 選 AssistantHarnessProfile（auto / pin）
   │ Layer 2：內建 rule ids（selected_asset_required / asset_capability_guard / pi_base_gate / checker_readonly）
   ▼
AssistantResolvedRoute（profile + tools + proposal_kinds + prompt_modules + fingerprint）
   ▼
core/runtime/harness-responder.ts → 固定使用「唯一」assistant_model
```

權限面已相當嚴謹（server 唯一權威、Layer 0 上限、deny 優先、fingerprint 綁定、ROUTE_STALE、durable job），但**身份與模型面是空的，而且模型有多個寫入點與讀取點**。

### 1.2 七個具體缺口

1. **Profile 是能力包，不是身份。** 同一個 profile 可服務多個角色；`AssistantRouteBar` 顯示的是「AI 工作模式」，不是「你正在跟哪個 agent 說話」。
2. **Route 不知道模型。** `AssistantRouterContext.assistant_model_digest` 只是 fingerprint 材料；vision gate、snapshot、prompt 全部以**全域助理視圖**為準（事實 3）。
3. **模型權威分裂。** 全域 `assistant_model`、role YAML `model_binding`、專案 `role_bindings`、專案 `stage_models` / `checker_stage_models` 四個來源，寫入點至少三個（事實 2、4）。只改 responder 會造成「實際呼叫用 bot 模型、snapshot/vision/prompt/UI 仍用全域模型」的分裂。
4. **角色模型不可用於對話（刻意的，SSOT §9.3），但這結構性排除了 per-role 對話模型。**
5. **對話沒有 server 端壽命，且 client history 可注入。** 換頁即換 bucket、重新整理即消失；`history` 由 client 送入 prompt（事實 11、12），無法保證跨 bot／跨專案隔離。
6. **Proposal / job 綁定缺身份與修訂維度。** `PendingProposal` 與 `asset_jobs` 沒有 `bot_id`、沒有 effective bot digest、沒有 request digest、沒有 lease/attempt、沒有 `expires_at`；proposal 是 in-process（事實 13），跨 process 即失效。
7. **a2a 不存在，而且沒有可驗證的執行主體。** 沒有 task/message/artifact、沒有 sender 驗證、沒有 hop/loop/replay 防護；任何「A 交給 B」都會變成把 A 的對話與權限整包交給 B。

### 1.3 三個失敗情境

| 情境 | 現況行為 | 為何不可接受 |
|---|---|---|
| Team 選「文案設計」、Verify 選「定位審查官」 | 同一個 `assistant_model`、同一個 profile | 使用者不知道助理是誰；無法 per-role 對話模型 |
| 業主要「美術設計用 vision 模型、企劃用推理模型」 | 無法表達（§9.3 擋住 chat 使用角色模型） | per-role model 沒有落點 |
| 「文案設計」要交給「美術設計」 | 人工複製貼上 | 無 handoff 載體、無 sender 驗證、無 hop 限制；複製等於外流 |

### 1.4 為何不能只把 `assistant_model` 換成當前角色模型

1. 違反 SSOT §9.3（chat 權限與 headless 執行權限是兩套）。
2. 身份與權限混為一談（角色在不同 page/mode/writeTarget 權限不同）。
3. 無法滿足 a2a（需要「收件者是誰、用什麼模型、政策是什麼」）。
4. 會漏掉 `role_bindings` / `stage_models` 與 task-runner checker 沿用 maker 的既有路徑（事實 4、5）。

### 1.5 結論

在 Harness Router 之上補一層**身份層（Bot Registry）**，並把**對話、提案、a2a、用量、稽核**落地到 server。Router 不被取代——它仍是唯一 policy engine，只是多吃一個輸入（`bot_id`）並多輸出一個維度（bot 身份與 effective bot model）。

---
## 2. 目標架構與邊界定義

### 2.1 設計原則（全部與既有不變量相容，不放寬任何一條）

1. **Bot 是唯一身份。** 權限、模型、對話、a2a 端點都以 `(tenant_id, bot_id)` 為主鍵；role / profile / stage 是輸入，不是身份。
2. **Bot 只能收窄。** 最終能力 = `Layer 0 scope ∩ bot 宣告 ∩ profile ∩ Layer 2 rules ∩ effective Pi base`。
3. **模型只有一個解析權威（§4）。** 所有消費者（context/snapshot/router/responder/headless/a2a/usage/UI）都吃同一個 `ResolvedBotModel`。
4. **對話邊界固定（§6）。** conversation 的 `tenant/bot/scope_kind/brand/campaign` 建立後不可變；prompt history 只能由 server 從該 conversation 讀。
5. **a2a 是重新授權，不是轉發權限（§8）。** 單一核發路徑（dispatch proposal → 人確認 → apply）；recipient 必須在自己的 scope 重算 route；v1 由 server 內部 worker 執行。
6. **Runtime / Transport 不具備授權能力。** pi、herdr、任何 pane／遠端執行器只能執行已授權動作並回傳 untrusted 證據。
7. **可回溯。** 每個提案／task／job／usage／audit 都保存 `effective_bot_digest` 與 `route_fingerprint`，任一變更即 stale。

### 2.2 分層架構

```text
┌───────────────────────────────────────────────────────────────────────────┐
│ UI：BotRail（roster）· BotChatRail（每 bot 對話）· OrchestratorConsole      │
│     只送 canonical scope inputs + botId + 選擇意圖；不送 route、不送權限     │
└───────────────┬───────────────────────────────────────────────────────────┘
                ▼
┌───────────────────────────────────────────────────────────────────────────┐
│ MANGO-PI Server（唯一權威）                                                │
│ (A) Bot Registry      registry/bots/<bot_id>/bot.yaml + tenant override    │
│                       → canonical merged config → effective_bot_digest      │
│ (B) Effective Bot Model SSOT（§4）  resolveBotModel(tenant, bot, purpose)   │
│ (C) Harness Router（policy engine，四層不變）                                │
│     Layer 0 scope（bot-aware）→ Layer 1 profile → Layer 2 rules             │
│     bot 安全 rules 無條件執行（§5.3）                                        │
│ (D) Durable Store      bot_conversations / bot_messages / bot_proposals /   │
│                       a2a_tasks / a2a_messages / a2a_artifacts /           │
│                       call_journal / usage_ledger / bot_audit_log           │
│ (E) A2A Broker + Server Worker（v1 內部；無公開 claim/settle 端點）          │
│ (F) Orchestrator（singleton；只有受控 dispatch command，需人確認）           │
└───────────────┬───────────────────────────────────────────────────────────┘
                ▼
┌───────────────────────────────────────────────────────────────────────────┐
│ Runtime / Transport（無授權能力）：inprocess-pi（v1）；herdr / remote（未來）  │
└───────────────────────────────────────────────────────────────────────────┘
```

### 2.3 元件職責與「明確不做」

| 元件 | 權威位置 | 職責 | 明確不做 |
|---|---|---|---|
| Bot Registry | `registry/bots/<bot_id>/bot.yaml` + tenant override | 身份、模型宣告、prompt/skills 引用、capability 上限、a2a allow、budget | 不決定最終權限、不存對話、不存金鑰、不複製 role persona |
| Effective Bot Model SSOT | `core/runtime/bot-model.ts`（新） | 唯一模型解析；輸出 `ResolvedBotModel` | 不做 fallback、不讀 `model_alias`（除 virtual executor 既有語意） |
| Harness Router | `assistant-harness-router.ts`（擴充） | 最終 policy engine | 不選模型、不建對話、不做 a2a 傳輸 |
| Conversation Store | tenant `catalog.db` | 每 bot 對話落地、隔離、seq、retention | 不跨 bot／跨 tenant；history 不得作為授權依據 |
| Durable Proposal / Job | `bot_proposals` + 既有 `asset_jobs` | CAS、lease、attempt、digest、crash reconcile | 不跨 network transaction；不在未確認前執行 |
| A2A Broker / Worker | `core/runtime/a2a-broker.ts`（新） | 核發後的 task 生命週期、recipient 端重算 route、artifact grant 驗證 | 不提供 client 可冒充的 claim/settle；不傳對話原文 |
| Orchestrator | server 內建 singleton | 產生 dispatch proposal、彙整回報 | 無 mutation；不可冒充 recipient；不可讀未參與任務的私密內容 |
| Runtime / Transport | `core/runtime/bot-runtime/*`（新 adapter） | 呼叫模型／pane、回傳結果與 untrusted 證據 | 不決定身份、權限、是否確認 |

### 2.4 三個邊界（必須寫進程式註解與 UI）

- **herdr 是 transport，不是 bot。** pane id / herdr agent session id 只能是 transport handle（D4：第一版不接，故 v1 schema **不**包含 `runtime.external_ref`）。未來若接，僅傳遞已核發的 envelope，不取得授權。
- **pi 是 runtime，不是政策。** `pi-ai complete` 與 `pi-agent-core Agent` 只負責「用這個模型、這組 tools、這個 prompt 跑」。
- **role / profile / bot 的關係。**

```text
bot（身份）─┬─ role_ref（職能）→ 職責、output_rules、overlay（persona 文字來源）
            ├─ profiles[]（能力包）→ Layer 1 宣告
            ├─ model_binding（primary）+ purpose_overrides（§4）
            ├─ capabilities（上限，⊆ Layer 0）
            ├─ a2a（inbox/outbox allow、max_hops）
            └─ budget（每日成本上限、max_turns）
```

### 2.5 Bot 種類與 id grammar

| bot_id | 來源 | 說明 |
|---|---|---|
| `role:<role_ref>` | 由 `registry/roles/<ref>` 派生（**13 個內建 + tenant custom**） | 角色 bot；`role_ref` 沿用 `validateRoleRef()`（允許 `reviewers/foo`，禁止穿越） |
| `orchestrator` | server 內建 singleton | 總控；**不可由 tenant YAML 建立或冒充**（§5.2） |
| `workspace-assistant` | server 內建 | 現有全域 `assistant_model` 的承接者（D1）；legacy v2 的固定 adapter |
| （execution actor） | `visual-production`、`asset-indexer` 等 | **不是 bot**：無 bot_id、不需模型 binding、不收 a2a；僅 `actor_type='executor'` + `actor_id` 做歸屬 |

**`requireBotId()`（新，不复用 `requireParam()`）**

- **canonical grammar**：`^(role:[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*){0,3}|orchestrator|workspace-assistant)$`，長度 ≤ 128。`role_ref` 沿用 `validateRoleRef()` 規則（允許 `reviewers/foo`，禁止穿越）。
- **HTTP path**：client 必須對**整個 bot_id** percent-encode（例：`role%3Areviewers%2Fvlm-visual-qa`）；server **decode 恰好一次**再驗 grammar。拒絕未編碼的 `/` 出現在 `:botId` 內、重複／非法編碼（`%25`、`%2e`、`%5c`）、NUL、反斜線、`.`／`..` 片段、絕對路徑與超長輸入 → 400 `INVALID_BOT_ID`，**不讀任何檔案**。
- **`safe_dir` 只負責後續檔案映射，不能取代 route／輸入驗證**：registry 路徑為 `registry/bots/<safe_dir>/bot.yaml`，`safe_dir` 是**可逆且 injective** 的編碼：`sd_` + base64url(UTF-8(bot_id))（去掉 `=` padding）。解碼後必須等於 bot.yaml 的 `id`；解碼失敗、`id` 不一致或兩個 bot_id 映到同一 `safe_dir` → 該 bot quarantine（`INVALID_BOT_ID_PATH`），其他 bot 不受影響。**禁止**以字元替換（例如把 `/` 與 `:` 換成 `__`）當唯一映射，因為它不 injective（`role:foo/bar` 與 `role:foo__bar` 會相撞）。
- 路徑 containment：對**既有**檔案用 `fs.realpathSync`；對**尚未建立**的新檔案，只驗證其**既有 parent 目錄**的 realpath 仍在 registry 根目錄內，不得要求 target 必須已存在。

### 2.6 資料流（v1 範圍）

**（a）chat**：UI → `POST /api/bots/:botId/chat`（`requireBotId()` + percent-decode，§2.5）→ 載入 bot（merged config + digest）→ scope 解析（bot-aware，含 bot↔role 一致性檢查）→ route（bot rules 無條件套用）→ `resolveBotModel(tenant, bot, "chat")`（`available:false` → 409，**不建立 request**、零呼叫）→ 計算 `idempotency_digest`（穩定）與 `execution_binding_digest`（當下 bot/resolved/project/route）→ SELECT/INSERT `bot_chat_requests`（唯一 request 實體，§6.5/§7.3）→ claim → responder（每次 provider 呼叫寫 journal）→ 同一 request 下寫 user/tool/assistant 多則 `bot_messages`（`request_id` + `role` + `message_seq`，§6.2）→ 完成交易寫 `response_json` → 回覆。

**（b）proposal → 人確認 → apply**：`bot_proposals` 落地（CAS + lease + `idempotency_digest`）→ 人確認寫 `confirmation_digest`、`confirmed_by`（A2A 同時固定 grantor）→ apply 驗操作者＝`confirmed_by`、重載 bot 與重算 scope/route/model（計算 `execution_digest` 必須等於 `confirmation_digest`；不符 → `BOT_STALE` / `ROUTE_STALE` / `PROPOSAL_STALE`）、handler 層冪等執行、commit 結果。

**（c）a2a（第二批，flag 保護）**：orchestrator 產生 `dispatch_a2a_task` proposal → 人確認（**確認時固定 grantor＝confirmed_by**，`confirmation_digest` 綁定 sender/recipient/scope/brief/capabilities/artifact grants/model/budget/TTL/hop/grantor，§8.3）→ apply（驗證操作者＝confirmed_by、重算 `execution_digest`＝`confirmation_digest`）建立 `a2a_tasks`（`awaiting_confirmation → queued`）並保存同一快照 → **server 內部 worker** claim → recipient 端重算 route → 逐項比對 `requested_tools` / `requested_proposal_kinds` → 產出 artifact 或 proposal（mutation 仍回到人確認）→ `completed` / `waiting_approval` / `waiting_job` / `failed`（§7.4）。

**（d）付費生成**：維持 `asset-version-jobs.ts` 契約，job 綁 `effective_bot_digest` + conversation/a2a/usage context，每個付費步驟重驗 route 與 digest，crash → `needs_reconcile`（不自動重試付費呼叫）。

### 2.7 第一版（v1）明確不做

- 不做 bot memory（**不建 `bot_memory` 表**；D5）。
- 不接 herdr / remote transport（D4）；不在 v1 schema 放 `runtime.external_ref`。
- 不做 bot 自動發起或自動回覆 a2a（D6）。
- 不做跨 tenant a2a。
- 不做 pane 檢視（§11.5）。
- a2a 與 orchestrator 屬**第二批**，以獨立 flag 啟用（§12 Phase 3）；v1 交付 = bot identity / model / conversation / durable proposal。

---
## 3. Bot Registry、tenant override 與 effective bot digest

### 3.1 權威來源分工

| 資料 | 權威 | 理由 |
|---|---|---|
| bot 身份、模型宣告、prompt/skills 引用、capability 上限、a2a allow、budget | **檔案**：`registry/bots/<safe_dir>/bot.yaml` + tenant `overrides/bots/<safe_dir>/bot.override.yaml` | 與 roles/profiles 一致：可註解、可 diff、`yaml-guard` 樂觀鎖、可匯出 |
| **effective config** | base ⊕ tenant override 的 **canonical merged config**（記憶體計算，不落盤為設定） | 落盤的 merged 設定會變成第二份真相 |
| `effective_bot_digest` | 對 merged config 做 canonical serialization + SHA-256 | 所有提案/task/job/usage/audit 的修訂權威 |
| 修訂觀測 | DB `bot_revisions`（append-only 歷史投影） | 證明「當時生效的是哪一版」；**不是**設定來源 |
| 對話、提案、a2a、用量、稽核 | DB | 執行期狀態，需要交易、冪等、查詢 |

### 3.2 `bot.yaml`（base）格式

```yaml
schema_version: 1
bot_revision: 1                  # base 變更必須升版
id: role:copywriter
kind: role                       # role | orchestrator | workspace-assistant（executor 不是 bot）
display_name: 文案設計
description: 依載體分流輸出定稿文案與腳本；不新增未核准事實。
role_ref: copywriter             # kind=role 必填；reviewer/checker 身份由 effective role profile 推導，不另造 kind
status: active                   # active | disabled | deleted（deleted=tombstone，只能由刪除流程寫入，不可由使用者直接 PUT）

model_binding:                   # primary；缺漏 → BOT_MODEL_NOT_CONFIGURED
  provider: anthropic
  model: claude-sonnet-4-5
  thinking: low
purpose_overrides:               # 選填；key 只能是 chat | execute | review | a2a_summary
  chat:
    provider: anthropic
    model: claude-haiku-4-5
    thinking: off

profiles:                        # Layer 1 宣告（必須存在於 registry/harness-router/profiles）
  - content-collab
  - general-advisory
prompt_modules:                  # 必須是已註冊 id；persona 文字來自 role overlay（不複製）
  - base-assistant
  - scope-boundary
  - role-persona
skills:                          # 只允許 composeSkills() 白名單或 tenant 覆寫技能
  - copywriting
  - social
capabilities:                    # 上限；最終 = Layer0 ∩ bot ∩ profile ∩ Layer2 ∩ Pi base
  tools: []
  proposal_kinds: [update_s4_copy]

a2a:
  inbox: { allow: [orchestrator, role:art-director], max_hops: 2 }
  outbox: { allow: [orchestrator, role:art-director] }
  auto_reply: false              # v1 固定 false；非 false 載入即失敗

budget:
  max_cost_usd_per_day: 5
  max_turns: 14
```

**Registry 維護成本控制（審查建議 6）**：bot.yaml **只存 bot 特有身份、模型與上限**；persona、skills、output_rules 一律引用 role/profile，不複製內容。13 個內建 bot 的 YAML 應保持極小。

### 3.3 tenant override：嚴格 schema 與不可變欄位

`tenants/<tenant>/overrides/bots/<safe_dir>/bot.override.yaml`，只記差異。

**可覆寫欄位（白名單）**：`status`、`model_binding`、`purpose_overrides`、`profiles`（只能 ⊆ base）、`prompt_modules`（只能 ⊆ base，且強制保留安全段）、`skills`、`capabilities`（只能 ⊆ base）、`a2a.inbox.allow` / `a2a.outbox.allow`（只能 ⊆ base）、`a2a.inbox.max_hops`（只能 ≤ base）、`budget`（只能 ≤ base）、`description`。

**不可變欄位（override 出現即 `INVALID_BOT_OVERRIDE`）**：`id`、`kind`、`role_ref`、`bot_revision`（base 的）、`schema_version`、`a2a.auto_reply`、直接寫 `status: deleted`（tombstone 只能由刪除流程寫入）。

**內建 singleton（`orchestrator` / `workspace-assistant`）的 override 規則（與 §4.3、§5.2 一致）**：tenant YAML 只能覆寫 `model_binding` 與 `purpose_overrides` 兩個欄位；其他任何欄位出現即 `INVALID_BOT_OVERRIDE`。兩者都不得被建立同名新 bot 或以 tenant YAML 定義。`orchestrator` 的模型只能經 §5.2 的 model-only 端點寫入；`workspace-assistant` 可經同一端點或既有 composer 寫入（都是同一個 bot store 入口）。

**刪除／null 語義（明確規定，不靠 YAML 預設）**

| 寫法 | 語義 |
|---|---|
| 欄位省略 | 沿用 base |
| `null` | **明確清除**（只允許在 base 可為空的欄位：`purpose_overrides.*`、`skills`） |
| `[]` | 明確空集合（對 `profiles` / `prompt_modules` / `capabilities.*` 而言 = **該 bot 無任何能力**，不是「不限制」） |
| 出現未列出的欄位 | `INVALID_BOT_OVERRIDE` |
| 型別不符 / 未知 id | `INVALID_BOT_OVERRIDE` |

**post-merge mandatory invariants（合併後 server 強制檢查，任一違反即 fail closed）**

1. `prompt_modules` 必須包含 `base-assistant` 與 `scope-boundary`（安全段不可被 tenant 刪除）。
2. `kind` 與 `role_ref` 與 base 一致；`kind=role` 必須有 `role_ref`；`status != 'deleted'` 時該 role 必須存在於 effective role profile；`status = 'deleted'`（tombstone）豁免 role 存在檢查，改由 `bot_revisions` 的 sanitized snapshot 載入、永不執行（§12.9）。
3. `capabilities.tools` / `proposal_kinds` 必須是已註冊 id，且 ⊆ base 宣告。
4. `model_binding` 與每個 `purpose_overrides.*` 必須通過 **strict bot binding validator**（§4.4）。
5. `a2a.inbox.max_hops` ∈ [1, 2]（v1 上限 2）；`auto_reply` 必須為 `false`。
6. `budget.max_cost_usd_per_day` 與 `max_turns` 必須為正數且 ≤ base。

### 3.4 `effective_bot_digest` 與 `display_digest`

```text
effective_bot_digest = sha256(canonicalJson({
  digest_version: "bot-effective-v4",
  id, kind, role_ref, status,
  model_binding, purpose_overrides,
  profiles, prompt_modules, skills,
  capabilities, a2a, budget
}))
```

- **只 hash canonical merged config 中會影響安全／模型／權限／執行的欄位**；**移除** raw `base_digest` / `override_digest`（v3 的公式會被 description-only 修改連帶改動，與 display 分離及 §13 A12 衝突）。raw base/override 檔 sha256 只作 provenance 保存於 `bot_revisions`，**不得**參與 `effective_bot_digest`。
- **canonicalization 規則（v5 修正：只有真正的無序集合才排序）**：
  - **保序（依執行順序，不排序、不 dedup）**：`prompt_modules`、`skills`、`profiles`。理由是現行 `compileAssistantPromptModules(ids)` 依 `ids.map(...)` 順序組合、`composeSkills(names)` 依 names 順序 join、Layer 1 auto 選 profile 也依清單順序。不同順序可產生不同 prompt／選不同 profile，若排序 hash 會讓不同執行內容共用 digest。
  - **無序 set（hash 前字典序排序 + 去重）**：`capabilities.tools`、`capabilities.proposal_kinds`、`a2a.inbox.allow`、`a2a.outbox.allow`。
  - 重複的 `prompt_modules` / `skills` / `profiles` id 由 registry validator 直接拒絕（`INVALID_BOT_REGISTRY` / `INVALID_BOT_OVERRIDE`），**不得**靠 digest dedup 掩蓋錯誤。
  - 模型 catalog 的 `ResolvedBotModel.capabilities` 視為無序集合，hash 前排序去重（§4.1）。
- `display_name`、`description` 等顯示用 metadata 只進 `display_digest`，**不進** `effective_bot_digest`：只改說明不讓所有 proposal/task stale。安全相關欄位（模型、能力、profile、prompt、policy、a2a、budget）任一變更才使 digest 變更。
- **所有** proposal / task / job / usage / audit / revision observation 都保存 `effective_bot_digest`，有模型解析時另存 `resolved_model_digest` 與 `project_config_digest`（§4.1）。
- base 或 override 任一安全相關欄位變更 → digest 變更 → 綁定該 digest 的提案/task/job 立即 stale（`BOT_STALE` / `A2A_TASK_STALE` / job 的 `ROUTE_STALE`）。
- 載入快取以 `(base mtime/size, override mtime/size, digest)` 失效；不得只靠 `bot_revision`（tenant 只改 override 時 base revision 不變）。
- `resolved_model_digest` 是**獨立** digest（§4.1）：專案模型覆寫（`role_bindings` / `stage_models` / `checker_stage_models`）或 thinking/max_tokens 改變而 bot 檔不變時，bot digest 不變，但 resolved digest 必須改變並使舊 A2A 確認／proposal／job stale。

### 3.5 `bot_revisions`（歷史投影，append-only）

```sql
CREATE TABLE IF NOT EXISTS bot_revisions (
  bot_id TEXT NOT NULL,
  effective_bot_digest TEXT NOT NULL,
  base_digest TEXT,
  override_digest TEXT,
  bot_revision INTEGER NOT NULL,
  sanitized_snapshot_json TEXT NOT NULL,   -- canonical merged config（已移除任何敏感欄位；本設計不含金鑰）
  model_section_digest TEXT NOT NULL,
  capability_section_digest TEXT NOT NULL,
  a2a_section_digest TEXT NOT NULL,
  prompt_section_digest TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  PRIMARY KEY (bot_id, effective_bot_digest)
);
```

- 用途：**證明歷史配置**（稽核／事後歸因），不是設定來源，也不是查詢真相。
- 審查建議 3：若未來 proposal/task/audit 已完整保存 digest + sanitized snapshot，可評估移除此表；**v1 保留**，因為刪除 bot 或覆寫後仍需可查。

### 3.6 載入驗證：兩層分開（語法錯誤 vs runtime availability）與隔離政策

**Layer 1 — 檔案 contract／語法（載入時判定）**
- 未知欄位、型別不符、未知 tool/proposal/profile/prompt-module id、`bot_revision < 1`、重複 id、`kind=role` 缺 `role_ref`、`auto_reply != false`、override 觸碰不可變欄位、post-merge invariant 違反、`safe_dir` 解碼不一致 → 該 bot **quarantine**（`available=false` + `reason_code=INVALID_BOT_*`／`INVALID_BOT_ID_PATH`）。
- **隔離政策一致**：單一 bot（內建或 custom）的 Layer 1 錯誤只隔離該 bot，其他 bot 正常載入，既有 conversation/task/proposal 不消失。**唯一例外**：server 內建定義（程式碼常數，不是 YAML）本身缺失或重複 id 屬伺服器 bug → 啟動 fail closed（`INVALID_BOT_REGISTRY`）。tenant override 觸碰不可變欄位在 PUT 時即回 400 `INVALID_BOT_OVERRIDE` 且不套用；若磁碟上的 override 檔已損壞，載入時只隔離該 bot。
- `provider` / `model` 的**存在性與啟用狀態不屬於 Layer 1 語法**：非空字串即語法合法；寫入時的 enabled 清單檢查見 §4.4。

**Layer 2 — runtime availability（每次解析時判定，不影響 registry 載入）**
- provider 被停用／刪除、模型被停用、金鑰未就緒、憑證過期、bot 被 disabled/quarantined/tombstone → 只有**引用它的 bot + purpose** 回 `available=false`（§4.1 result type），其他 bot/purpose 照常。
- provider center 刪除 provider 時，若仍有 bot（base、tenant override、專案 `role_bindings` / `stage_models` / `checker_stage_models`）引用 → 409 `PROVIDER_IN_USE` 阻擋刪除並列出引用方；v1 不提供 force 覆蓋。

---
## 4. Effective Bot Model SSOT（P0-1）

### 4.1 唯一解析器、`ResolvedBotModel` 與 discriminated result

新增 `core/runtime/bot-model.ts`，**唯一**入口：

```ts
resolveBotModel(input: {
  tenant: string;
  botId: string;
  purpose: "chat" | "execute" | "review" | "a2a_summary";
  project?: { brandId?: string; campaignId?: string; stageId?: string; roleRef?: string };
}): BotModelResolution
```

```ts
type BotModelResolution =
  | { available: true;  model: ResolvedBotModel }
  | { available: false; reason_code: BotModelUnavailableReason;
      purpose: Purpose; effective_bot_digest: string; project_config_digest: string;
      source_ref?: string };

type BotModelUnavailableReason =
  | "BOT_UNAVAILABLE"              // disabled / quarantine / tombstone
  | "BOT_MODEL_NOT_CONFIGURED"     // 該層全未配置（primary 缺或全層未配置）
  | "PROJECT_MODEL_OVERRIDE_INVALID"
  | "MODEL_DISABLED"               // 選中的 provider/model 不在已啟用清單
  | "CREDENTIAL_NOT_READY";        // 僅 execute/review/a2a 失敗；chat 見 §4.5

interface ResolvedBotModel {
  tenant_id: string;
  bot_id: string;
  effective_bot_digest: string;
  resolved_model_digest: string;   // 見下
  project_config_digest: string;   // 無專案時 = sha256(canonicalJson({digest_version:"project-model-config-v1", project:null}))
  purpose: "chat" | "execute" | "review" | "a2a_summary";
  provider: string;
  model: string;
  thinking: string;                // off | minimal | low | medium | high | xhigh
  max_tokens?: number;
  model_source:                    // 實際生效的來源（稽核與 UI 顯示）
    | "bot_purpose_override"
    | "bot_primary"
    | "project_stage_model"
    | "project_role_binding";
  source_ref: string;              // 例：bot:role:copywriter#purpose_overrides.chat / project:camp-1#stage_models.S3_COPY
  capabilities: string[];          // 由 model catalog 解析（含 vision）
  credential_ready: boolean;
}
```

**兩個 digest（不可只存 provider/model）**

```text
project_config_digest = sha256(canonicalJson({
  digest_version: "project-model-config-v1",
  tenant, brand, campaign, stage, role_ref,
  role_bindings:         <該專案 role_bindings 的 canonical 排序副本，無則 null>,
  stage_models:          <該專案 stage_models 的 canonical 排序副本，無則 null>,
  checker_stage_models:  <該專案 checker_stage_models 的 canonical 排序副本，無則 null>
}))

resolved_model_digest = sha256(canonicalJson({
  digest_version: "bot-resolved-model-v2",
  effective_bot_digest, project_config_digest,
  purpose, provider, model, thinking, max_tokens: max_tokens ?? null,
  model_source, source_ref,
  capabilities: <字典序排序 + 去重>          // 模型 catalog 回傳順序不影響 digest
}))
```

**模型之外的執行上下文 digest（v5 新增；不塞進 `resolved_model_digest`）**

```text
role_execution_context_digest = sha256(canonicalJson({
  digest_version: "role-exec-context-v1",
  tenant, bot_id, role_ref, purpose,
  scope: { brand, campaign, stage, mode },
  effective_role_profile: {
    output_rules, hard_boundaries, persona_settings,          // 只取會影響 prompt/權限/執行者
    role_skills: [{id, content_sha256}, ...]                   // 依實際執行順序
  },
  effective_overlay_sha256,                                    // effective role overlay 內容 sha256
  project_skill_overrides: {                                   // 無專案或未套用則 null
    role_skills, stage_skills, stage_checker_skills,           // 只含實際進入此次 purpose 者
    stage_identity
  },
  compiled_prompt_modules: [{id, content_sha256}, ...],        // 依 compiler 順序，非排序
  compiled_skills: [{name, content_sha256}, ...]               // 依 composer 順序，非排序
}))

policy_digest = sha256(canonicalJson({
  digest_version: "policy-v1",
  harness_registry_revision, layer2_rules_digest,
  brand_policy_digest, pi_base_gate_digest, tool_manifest_digest
}))
```

- **purpose 邊界**：`chat` 的 `role_execution_context_digest` 只含實際編入 chat prompt 的 role profile/overlay/skills（**不**與 headless `stage_skills` / `stage_checker_skills` 隱式 union）；`execute` / `review` 才含對應的專案 `role_skills` / `stage_skills` / `stage_checker_skills`。以「本次 route 真正編譯進 prompt 的內容」為準。
- `display_name` / `description` 等 display metadata **不納入**；只有會影響 prompt／權限／執行的 role 內容才納入。skill 必須用**內容 hash**，不能只有名稱。
- 這兩者與 `resolved_model_digest` 分開保存，但**最終 `route_fingerprint`、chat `execution_binding_digest`、proposal/A2A `confirmation_digest`/`execution_digest`、asset job 綁定與 audit 必須同時包含兩者**（§6.5、§7.1、§9.2、§9.4、§7.6）。

- `unavailable` 是獨立 branch，**不需**填假的 provider/model；執行路徑對 `available=false` 立刻回對應錯誤碼（**零 provider 呼叫**），UI 可安全顯示原因。
- 所有消費者都呼叫同一 resolver，並保存 `resolved_model_digest` / `project_config_digest`；另由 router/policy 層計算並保存 `role_execution_context_digest` / `policy_digest`：`bot_call_journal`（§7.5 欄位）、`usage_ledger`（§10.2 欄位）、`bot_messages`、`bot_proposals`、`a2a_tasks`（以 `sender_*` / `recipient_*` 前綴欄位）、`asset_jobs`（§7.6 擴充）、`bot_audit_log`。

**所有消費者都必須呼叫同一個 resolver、吃同一份 `BotModelResolution`（不得各自讀檔）**

| 消費者 | 現況位置 | 切換後 |
|---|---|---|
| context / snapshot | `ui/api/harness-v2-routes.ts` `buildV2Snapshot()`（`assistant_model` / `role_execution_model`） | 改為 `resolveBotModel` 的 result（chat + execute/review 各自一份，標 `model_source`）；legacy `/api/harness/v2/*` 回應再經 v3→v2 projection（§11.4、§12.1） |
| Router model facts / vision gate | `buildAssistantRouterContext()`（`assistant_vision`、`assistant_model_digest`） | 由 `ResolvedBotModel(chat)` 的 `capabilities` 與 `resolved_model_digest` 提供 |
| responder / prompt | `core/runtime/harness-responder.ts`（`readAssistantModelBinding`） | 改為呼叫 `resolveBotModel(..., "chat")`；prompt 顯示的模型字串來自同一物件 |
| headless maker / checker | `core/engine/state-machine.ts`（`resolveMakerStageModel` / `resolveCheckerModel`）、**`core/engine/task-runner.ts`（checker 目前沿用 `makerModel.model`，必須修）**、video / eval | 改為 `resolveBotModel(..., "execute" | "review")` |
| a2a summary / recipient | 新 | `resolveBotModel(..., "a2a_summary")`（sender 與 recipient 各自用自己的）；確認前也解析 recipient `purpose` 並寫入 `to_resolved_model_digest`（§8.3） |
| usage / budget / audit | `CatalogDb.recordUsage()`、`recordAssetJobCall()` | 寫入 `actor_type/actor_id`、`bot_id`、`effective_bot_digest`、`resolved_model_digest`、`project_config_digest`、`purpose`、`model_source`、resolved model |
| UI | `HarnessSnapshotV2`、`AssistantModelSelect`、bot card | 顯示同一物件（主流程顯示白話 + `model_source`；raw 值收進階診斷，§11） |

### 4.2 Purpose precedence（寫死，不得自由發揮）

| purpose | 有效模型順序（第一個**已配置**者勝出；選中後無效 → 立即 unavailable，不得落到下一層） |
|---|---|
| `chat` | ① bot `purpose_overrides.chat` → ② bot primary。**不得**讀專案 / stage / 全域 / 其他 bot |
| `a2a_summary` | ① 發起 bot 的 `purpose_overrides.a2a_summary` → ② 該 bot primary。orchestrator 只能用**自己**的 binding；不得借 recipient 或 workspace 模型 |
| `execute` | ① 專案 `overrides.stage_models[stage]` → ② 專案 `overrides.role_bindings[role]` → ③ bot `purpose_overrides.execute` → ④ bot primary |
| `review` | ① 專案 `overrides.checker_stage_models[stage]` → ② 專案 `overrides.role_bindings[checker_role]` → ③ bot `purpose_overrides.review` → ④ bot primary |

規則：

1. **「該層已配置（非缺省、非 `null`）」即定案**：選中後若無效（型別／未知欄位／已啟用模型檢查失敗）→ 立即 `available:false`（`BOT_MODEL_NOT_CONFIGURED` / `PROJECT_MODEL_OVERRIDE_INVALID` / `MODEL_DISABLED`）；**只有**該層是 `null`（明確清除）或欄位根本未配置才落到下一層。不得實作成「無效就往下 fallback」。
2. `chat` / `a2a_summary` **不隨頁面或專案偷換模型**；`execute` / `review` 的專案覆寫是**獨立、可稽核的執行覆寫**（承認現況 `role_bindings` / `stage_models` / `checker_stage_models`），因此**不得**再宣稱「所有用途的唯一來源都是 bot 檔案」。
3. 專案覆寫必須出現在 `ResolvedBotModel.model_source` 與 audit；UI 顯示「此專案覆寫」+ source（§11.3）。
4. checker/reviewer 不得沿用 maker 模型（SSOT §9.2）；`task-runner` 的 checker 路徑必須補回歸測試。
5. **virtual / deterministic executor 不走本表**：`asset-indexer` 等維持既有「無角色 profile → stage/pipeline alias fallback」語意（既有測試 `tests/role-model-binding.test.ts` 明確要求），不偽造 bot model binding；改以 `actor_type='executor'` + `actor_id` 歸屬（§10.2）。

### 4.3 單一寫入路徑（Phase 1 pre-cutover 與 Phase 2 cutover 後分開）

**Phase 1（pre-cutover，v4 明確）— 舊權威仍是唯一寫入真相，bot store 是 derived read-only projection**：

- 舊 role YAML `model_binding`（含 tenant role override）與全域 `assistant_model` 仍是**執行權威**；舊 headless / responder / Team / composer 行為不變。
- 舊 Team / composer **只寫舊權威**；每次舊寫入成功後，server 同步重建對應 bot 的 **derived projection**，並在**每次**寫入（不是只在 migration）驗證投影與舊權威一致。projection 是唯讀衍生，不是第二個可寫真相。
- Phase 1 的 `PUT /api/bots/:botId` 對 `kind=role` 的 `model_binding` / `purpose_overrides` → 409 `BOT_CUTOVER_REQUIRED`；`PUT /api/bots/:botId/model`：`workspace-assistant` 只寫舊 `assistant_model` 權威再投影；`orchestrator` 是新功能（無舊執行），例外可直接寫 model-only（§5.2）。
- custom role 建立走 `POST /api/roles`（必填 binding），寫 role profile 後投影 bot（§12.9）。
- Phase 1 開放 bot 的**唯讀** API、conversation、usage、audit；模型寫入只有舊入口（及 orchestrator 例外）。

**Phase 2 cutover 後 — bot store 是唯一可寫權威**：

- **Team（bot store）是 role bot 模型的唯一可寫入口**：`PUT /api/bots/:botId`（tenant override，樂觀鎖）。舊 role YAML `model_binding` 只是 migration input / 備份，不得再被寫入或當成第二份回傳成功結果。
- **內建 singleton 的 model-only 入口**：`PUT /api/bots/:botId/model`，body 只接受 `{ model_binding?, purpose_overrides? }`；其他欄位 → 400 `UNKNOWN_FIELD`。可寫 `orchestrator` 與 `workspace-assistant`；`PUT /api/bots/:botId` 對這兩個 id 一律 403 `BOT_NOT_OVERRIDABLE`。
- 舊寫入面一律委託同一個 bot store，不得双寫：`ui/api/team-routes.ts` 角色 patch → bot store（custom 建立必填 binding 原封不動寫入，§12.9）；`update_role_model_binding` proposal → `update_bot_model_binding`；`update_assistant_model` proposal / `AssistantModelSelect` → 只寫 `workspace-assistant`。
- 讀取面：任何仍回傳 role YAML `model_binding` 的 API 必須標記 `source: "legacy_readonly"`，且不得被執行路徑使用。
- 不得出現「role YAML 與 bot YAML 不同但兩者都回傳成功」的狀態；一致性檢查（§12.5）在 Phase 1 每次寫入與 Phase 2 切換前後都是強制關卡。

### 4.4 Strict bot binding validator（在 `normalizeModelBinding()` 之前）

新增 `validateBotModelBinding(value, { purpose })`，分「語法」與「可用性」：

- **語法（寫入時必過；載入時屬 Layer 1，失敗即 quarantine 該 bot）**：未知欄位 → 400 `INVALID_MODEL_BINDING`；`provider` / `model` 必須非空字串；`thinking` 必須是白名單值（`off|minimal|low|medium|high|xhigh`），非法值拒絕；`max_tokens` 必須是正整數（`1.5`、`0`、負數、字串一律拒絕）；`purpose` 必須是四個合法值之一。
- **可用性（寫入時檢查；載入後屬 Layer 2 runtime）**：`provider` / `model` 寫入時必須存在於 provider center 的已啟用模型清單（`buildProviderCenterSnapshot().enabled_llm_models`；SSOT §9.5），否則 409 `MODEL_DISABLED`。**載入時**不因模型後來被停用而讓 registry 失敗，只讓該 bot/purpose 解析成 `unavailable(MODEL_DISABLED)`（§3.6 Layer 2）。
- 通過後才交給既有 `normalizeModelBinding()` / `resolveModelBinding()`（**不改壞既有相容測試**）。
### 4.5 缺 binding / 缺金鑰 / 停用模型的 fail-closed 語義（對應 §4.1 result type）

| 情況 | `BotModelResolution` | chat | execute / review | a2a |
|---|---|---|---|---|
| 全層未配置／primary 缺 | `available:false, BOT_MODEL_NOT_CONFIGURED` | 409，**零 provider 呼叫** | 同左 | 同左 |
| 選中的 override 存在但語法無效 | `available:false, PROJECT_MODEL_OVERRIDE_INVALID`（專案）／`BOT_MODEL_NOT_CONFIGURED`（bot 檔） | 同左 | 同左 | 同左 |
| 選中的 provider/model 不在已啟用清單（被停用／刪除） | `available:false, MODEL_DISABLED` | 同左；**不自動 fallback 到別層或別的模型** | 同左 | 同左 |
| binding 有效但**金鑰未就緒**（`credential_ready=false`） | `available:true` + `credential_ready:false` | 允許降級 `responderMode="offline_rules"`：**無工具、無 proposal、無付費、UI 明示「未呼叫模型」**；不得回 `responderMode:"model"` | **必須失敗**（`CREDENTIAL_NOT_READY`，明確繁中錯誤） | **必須失敗** |
| bot 被 disabled／quarantine／tombstone | `available:false, BOT_UNAVAILABLE` | 409 | 同左 | 同左 |
| orchestrator 未設定 binding | `available:false, BOT_MODEL_NOT_CONFIGURED` | 不可用、**零呼叫**；不得從 workspace / role 猜模型 | — | 不得派發 |

> **不得**把 deterministic offline 回覆當成「bot 模型成功」。`responderMode` 必須據實回報，UI 必須顯示未呼叫模型。

### 4.6 模型能力（capabilities）與 purpose 的關係

- `ResolvedBotModel.capabilities` 來自 model catalog（含 `vision`）。
- 需要視覺的 bot（宣告 `analyze_visual`、或 effective role profile 標記 `ref_vlm` / reviewer 視覺角色）在 `chat` purpose 缺 `vision` → 該 route 能力被 Layer 2 移除並發 warning（`bot_model_capability_guard`，§9.2）；**不阻擋載入**，但 UI 必須顯示可行動提示。
- 正式視覺 QA（`role:reviewers/vlm-visual-qa`）使用 `review` purpose 的模型；assistant 看圖不算 Gate 通過（維持 SSOT §11.4）。

---
## 5. Bot Scope Eligibility 硬規則（P0-2）

### 5.1 bot ↔ canonical role 必須一致（防 confused deputy）

`botId` 與 `roleIntent` / `stage role` 都是 client 輸入，因此 server 必須強制一致：

1. 對 `kind=role` 的 bot，**canonical role intent 由 server 從已驗證的 bot definition 推導**（`bot.role_ref` → effective role profile）。client 送入的 `roleIntent` 若與之不同 → 409 `BOT_ROLE_SCOPE_MISMATCH`，**零 provider、零 proposal、零寫入**。
2. 若 scope 解析出的 stage role（例如 `S3_COPY` 的 `copywriter`）與 `bot.role_ref` 不同 → 同樣 `BOT_ROLE_SCOPE_MISMATCH`（除非該頁面的 Layer 0 本來就是 workspace actor，見下）。
3. **新 bot API（`/api/bots/*`）**：`workspace-assistant` / `orchestrator` 這類**無 role_ref** 的 bot，只能在 Layer 0 允許 workspace actor 的頁面（`home`、`workflow`、`setup`）運作；若頁面強制要求 role（`team`、`verify`、`campaign`）→ `BOT_ROLE_SCOPE_MISMATCH`。
4. bot **不得**自由選擇另一個 role 的 Layer 0 權限：Layer 0 仍由 page × stage × role × mode × asset × writeTarget 決定，bot 只能在**自己 role 的 scope 內**再收窄。
5. `role:<ref>` 的 `ref` 必須存在於 effective role profile（含 tenant custom role）；不存在 → 404 `BOT_NOT_FOUND`（不洩漏其他 tenant 的存在性）。

**Legacy role-page 相容政策（P1-3 選項 1，已定案）**：

6. `/api/harness/v2/context|chat|apply` 以 `actor_class = legacy_workspace` 執行，固定映射到 `workspace-assistant`（§12.1）。它**繼承舊 v2 的頁面資格**：在 `team`、`verify`、`campaign` 等舊 role page scope 仍可跑原本 Router 能力與舊 `HarnessScopeV2` 契約；**但**（a）只使用 `workspace-assistant` 的模型；（b）**不建立、不讀取、不混入**任何新 per-bot conversation／`bot_messages`（client history 仍只在前端，不落地）；（c）不能使用新 bot 專屬功能（a2a dispatch、bot pinned model、bot capabilities card）；（d）回應明示實際 bot 為 `workspace-assistant`。新 bot API 的 workspace 限制（第 3 點）照常收緊，兩者不矛盾。

### 5.2 不可變身份與 orchestrator singleton 的合法模型入口

- tenant override **不可**改 `id` / `kind` / `role_ref`（§3.3）。
- `orchestrator` 是 **server 內建 singleton**：registry 內由程式提供定義，**tenant YAML 不得建立、覆寫或冒充**；`PUT /api/bots/orchestrator` 或建立同名 bot → 403 `BOT_NOT_OVERRIDABLE`。
- **唯一例外（v3 明確）**：`PUT /api/bots/orchestrator/model`（model-only，§4.3）可設定 `model_binding` 與 `purpose_overrides`，寫入 tenant override（白名單只這兩欄）；其餘欄位一律 403。這解決 v2「orchestrator 永遠無法從 unconfigured 變可用」的矛盾。
- `workspace-assistant` 同為內建；其 `model_binding` / `purpose_overrides` 可經同一 model-only 端點或既有 composer（`AssistantModelSelect`）設定，其他欄位不可寫。
- bot 不得自我修改 registry（`config-assistant` 類提案只能提案，需人確認；且不得對 `orchestrator` / 自身 capability 上限提案）。

### 5.3 bot 安全規則無條件執行（不依賴 profile YAML）

現行 Layer 2 rules 由 profile 的 `layer2_rules` 宣告；**bot 路徑不得依賴 profile 是否引用**。以下規則由 server 在 bot path **無條件套用**（profile 漏列也不會失去保護）：

| 規則 | 作用 |
|---|---|
| `bot_capability_ceiling` | `bot.capabilities` 為上限；最終 tools/proposals ⊆ bot 宣告 |
| `bot_model_capability_guard` | `ResolvedBotModel(chat)` 缺 `vision` → 移除 `analyze_visual` + warning |
| `a2a_handoff_scope_guard` | a2a 進來時 recipient 必須以**自己的** scope 重算 route；任何沿用 sender route 的路徑 deny |
| `orchestrator_no_mutation` | orchestrator 的 mutation proposal kinds 一律清空 |
| `bot_budget_guard` | 當日成本已達上限 → 移除付費相關 proposal kinds（並在呼叫前再檢查一次，§10.4） |
| `checker_readonly`（既有） | reviewer / virtual 不得取得 asset mutation |

實作要求：這六條在 `resolveAssistantHarnessRoute()` 的 bot 路徑中以**固定順序、deny 優先**套用，並在 `explain[]` 留下 `rule_id` 與 `input_digest`；profile 宣告的 `layer2_rules` 只能**再加**規則，不能**關掉**這六條。

### 5.4 安全 prompt 段不可刪

- 合併後 `prompt_modules` 必須含 `base-assistant`、`scope-boundary`（§3.3 invariant 1）。
- prompt 預算超限時：**安全段、route allowlist、硬邊界、輸出 schema 永不截斷**；先裁 history（server 端 history，§6.4）再裁低優先 optional 模組；仍超限 → `PROMPT_BUDGET_EXCEEDED`（維持現況）。

### 5.5 `dispatch_a2a_task` 是受控 control command，不是 bot 擴權

- 不把它當成「讓普通 role bot 多一個 proposal kind」。定義為**獨立受控 command**，僅在 `actor_class = orchestrator`（server 依 bot definition 判定，client 不可宣告）時可用。
- Layer 0 新增一條**明確政策列**：`page ∈ {home, workflow}` 且 `actor_class = orchestrator` 且 `mode = collab` → 允許 `dispatch_a2a_task`；其餘一律 `[]`。這是**新增的 actor class 政策**，不是放寬既有 role 的 Layer 0。
- orchestrator 對 campaign / asset / config mutation、registry 自改、代他人 apply/claim → 全部 deny。

### 5.6 錯誤碼（新增）

| 碼 | HTTP | 意義 |
|---|---|---|
| `BOT_ROLE_SCOPE_MISMATCH` | 409 | bot 的 canonical role 與 scope 的 roleIntent / stage role 不一致 |
| `BOT_NOT_OVERRIDABLE` | 403 | 試圖覆寫內建 singleton 或不可變欄位 |
| `INVALID_BOT_ID` | 400 | bot_id 畸形／編碼不合法（不讀檔） |
| `INVALID_BOT_REGISTRY` / `INVALID_BOT_OVERRIDE` | 500 / 400 | registry 或 override 驗證失敗（fail closed） |
| `BOT_MODEL_NOT_CONFIGURED` | 409 | 無有效 binding（含無效 override、模型不在已啟用清單） |
| `PROJECT_MODEL_OVERRIDE_INVALID` | 409 | 專案 `stage_models` / `role_bindings` / `checker_stage_models` 明確存在但無效 |
| `MODEL_WRITE_NOT_ALLOWED` | 403 | 試圖從非授權入口寫模型（例如非 workspace bot 用 composer） |
| `BOT_UNAVAILABLE` | 409 | bot disabled / quarantine / tombstone |
| `MODEL_DISABLED` | 409 | 選中的 provider/model 不在已啟用清單（runtime unavailable） |
| `CREDENTIAL_NOT_READY` | 409 | execute/review/a2a 且金鑰未就緒 |
| `CONVERSATION_SCOPE_MISMATCH` | 409 | turn scope 不 ⊆ conversation scope |
| `CHAT_REQUEST_IN_PROGRESS` / `CHAT_REQUEST_NEEDS_RECONCILE` | 409 | 同 key 請求執行中／需人工對帳（§7.3） |
| `LEGACY_CUTOFF` | 409 | cutover cutoff 後不再核發舊路徑提案（§12.3） |
| `PROVIDER_IN_USE` | 409 | 刪除 provider 時仍有 bot／專案覆寫引用（§3.6） |
| `BOT_CUTOVER_REQUIRED` | 409 | Phase 1 pre-cutover 期間試圖直接寫 role bot 模型（必須走舊權威，§4.3） |
| `CONFIRMATION_ACTOR_MISMATCH` | 403 | apply 操作者不是 confirmation 時的 `confirmed_by`／grantor（需重新確認） |
| `A2A_GRANTOR_MISMATCH` | 403 | A2A grantor 與 confirmed_by 不符或 apply 時試圖更換授權者 |
| `CHAT_EXECUTION_BINDING_CHANGED` | 409 | 同 key 的 pending request 在執行綁定（bot/route/model）變更後被重送；不得偷換模型 |
| `A2A_OUTPUT_CONTRACT_UNSUPPORTED` | 400 | v1 `output_contract.kind=proposal` 的 `max_items` ≠ 1（§8.3） |

---
## 6. Conversation：固定邊界、server-only history（P0-3）

### 6.1 邊界規則（取代 v1 的「campaign 只是標籤」）

1. **每個 conversation 綁定且只綁定一個明確 scope**：`scope_kind ∈ {tenant, brand, campaign}` + `tenant_id` + `bot_id` + （`brand_id` / `campaign_id`）。
2. `tenant_id` / `bot_id` / `scope_kind` / `brand_id` / `campaign_id` **建立後不可變**；任何修改嘗試 → 409 `CONVERSATION_SCOPE_IMMUTABLE`。
3. **換 bot / tenant / brand / campaign / scope_kind 必須建立新 conversation。** `page` / `stageId` / `mode` / `assetId` 可在同一 conversation 內變化，但**每一則訊息仍獨立重解析 scope 與 route**。
4. **`scope_kind = tenant` 不是 wildcard**：它代表「未綁定任何 brand/campaign」，不代表可讀取所有 campaign。該 conversation 的每一則訊息仍必須送明確 scope inputs，且 server 驗證「本次 scope ⊆ conversation scope」：
   - `scope_kind=tenant` → 允許的 turn scope 只能是 tenant 層（`brand`/`campaign` 皆空）。
   - `scope_kind=brand` → turn scope 的 `brand` 必須等於 conversation brand，且 `campaign` 必須為空。
   - `scope_kind=campaign` → turn scope 的 `brand`/`campaign` 必須完全等於 conversation 的值。
   - 不符合 → 409 `CONVERSATION_SCOPE_MISMATCH`（**不降級、不自動改寫**）。
5. 讀取／寫入一律 `WHERE tenant_id = ? AND bot_id = ? AND conversation_id = ?`，並在程式層再檢查一次。

6. `bot_conversations.effective_bot_digest` 只是**建立當下的歷史值**，不是每回合必要匹配值；每個 chat request 與每則訊息各記自己當次的 `effective_bot_digest`／`resolved_model_digest`。只改 `description` 等顯示欄位（§3.4）不得鎖死整段歷史；bot 被 disabled/tombstone 時新請求拒絕，歷史仍可讀。

7. **conversation 狀態行為（明確）**：`status='open'` 才可送 chat、建立新 proposal 或 append message；`archived` 唯讀（可讀歷史，不可 chat／append，409 `CONVERSATION_ARCHIVED`）；`deleted` 不可新 chat、不可 append，且**不會**進入任何 prompt history（prompt 只讀 `status='open'` 的 conversation）；歷史保留供稽核但 API 清單預設不列（需 `includeDeleted=1` 且有權）。狀態轉移 `open ↔ archived`、`open/archived → deleted`；`deleted` 不可復原。

### 6.2 Schema（`bot_conversations` / `bot_chat_requests` / `bot_messages`）

> **v3 重要修正**：`UNIQUE(conversation_id, idempotency_key)` **不可**放在 `bot_messages`——同一 request 會寫 user + tool + assistant 多則，第二則必撞鍵（SQLite 已實證）。唯一 request 實體是 `bot_chat_requests`。

```sql
CREATE TABLE IF NOT EXISTS bot_conversations (
  conversation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  bot_revision INTEGER NOT NULL,              -- 建立當下歷史值
  effective_bot_digest TEXT NOT NULL,         -- 建立當下歷史值；不作為每回合必要匹配（§6.1(6)）
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('tenant','brand','campaign')),
  brand_id TEXT,
  campaign_id TEXT,
  created_scope_key TEXT NOT NULL,
  title TEXT,
  status TEXT NOT NULL DEFAULT 'open',        -- open | archived | deleted
  retention_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    (scope_kind = 'tenant'   AND brand_id IS NULL AND campaign_id IS NULL) OR
    (scope_kind = 'brand'    AND brand_id IS NOT NULL AND campaign_id IS NULL) OR
    (scope_kind = 'campaign' AND brand_id IS NOT NULL AND campaign_id IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_bot_conversations_bot
  ON bot_conversations(tenant_id, bot_id, status, updated_at);

CREATE TABLE IF NOT EXISTS bot_chat_requests (
  request_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  idempotency_digest TEXT NOT NULL,             -- 穩定 client payload（不含浮動模型設定，§7.1）
  execution_binding_digest TEXT,                -- 當下 bot/route/model binding；unavailable 時不建立 request
  status TEXT NOT NULL CHECK (status IN
    ('pending','in_progress','completed','failed','needs_reconcile','cancelled')),
  attempt_id TEXT,
  attempt_no INTEGER NOT NULL DEFAULT 0,
  fence_token INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at TEXT,
  response_json TEXT,                          -- completed 時完整可回放的回應
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  UNIQUE (tenant_id, conversation_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_bot_chat_requests_conv
  ON bot_chat_requests(tenant_id, conversation_id, created_at);

CREATE TABLE IF NOT EXISTS bot_messages (
  message_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  request_id TEXT NOT NULL,                    -- 對應 bot_chat_requests.request_id
  seq INTEGER NOT NULL,                        -- 同一 conversation 的說話順序
  message_seq INTEGER NOT NULL DEFAULT 0,      -- 同一 request 內的訊息順序
  role TEXT NOT NULL CHECK (role IN ('user','assistant','tool','system')),
  content_text TEXT,
  content_json TEXT,                           -- tool result / attachment refs；不得含 file_path、base64、憑證
  scope_key TEXT NOT NULL,
  source_scope_json TEXT NOT NULL,
  write_target_json TEXT,
  route_fingerprint TEXT,
  role_execution_context_digest TEXT,
  policy_digest TEXT,
  profile_id TEXT,
  profile_revision INTEGER,
  effective_bot_digest TEXT NOT NULL,
  resolved_model_digest TEXT,
  project_config_digest TEXT,
  model_provider TEXT,
  model_id TEXT,
  model_purpose TEXT,
  model_source TEXT,
  idempotency_digest TEXT NOT NULL,
  execution_binding_digest TEXT,
  input_tokens INTEGER,
  cached_tokens INTEGER,
  output_tokens INTEGER,
  estimated_usd REAL,
  cost_unknown INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (conversation_id, seq),
  UNIQUE (request_id, role, message_seq)
);
CREATE INDEX IF NOT EXISTS idx_bot_messages_conv ON bot_messages(conversation_id, seq);
CREATE INDEX IF NOT EXISTS idx_bot_messages_req ON bot_messages(request_id, message_seq);
```

- 唯一鍵**全部由 NOT NULL 欄位組成**；不再有任何 nullable 欄位參與 UNIQUE（避免 SQLite NULL 不相等使 UNIQUE 失效）。
- `seq` 以短交易配置（`BEGIN IMMEDIATE` → `SELECT COALESCE(MAX(seq),0)+1` → `INSERT`），不得跨 network 呼叫。
- `content_json` 寫入前驗證：不得含 `file_path`、base64、絕對路徑、憑證樣式（沿用 `assistant-tools.ts` 的不暴露原則）。
- 附件只存 typed ref（`kind` + `asset_id` + `version_id` + `sha256`），不存內容。
- 未完成的 request 不得留下 `role='assistant'` 成功訊息；`response_json` 只由完成交易寫入。
- `execution_binding_digest` 可為 NULL 的唯一情況是歷史資料；新 request 建立前必先 resolve model，unavailable 時**不建立** request（§7.3）。

### 6.3 API

| 端點 | 用途 | 關鍵驗證 |
|---|---|---|
| `GET /api/bots/:botId/conversations?tenant=&status=` | 該 bot 的對話清單 | 只回該 bot；不含他人對話 |
| `POST /api/bots/:botId/conversations` | 建立對話 | 必填 `scope_kind` + 對應 brand/campaign；server 驗 bot 存在且 scope 合法；`effective_bot_digest` 記錄建立當下 |
| `GET /api/bots/:botId/conversations/:id/messages?limit=&beforeSeq=` | 讀訊息 | `conversation.bot_id === :botId` 且 tenant 相符；否則 404（不洩漏存在性） |
| `POST /api/bots/:botId/chat` | 送訊息 | 見 §6.4；**不接受 client history** |
| `DELETE /api/bots/:botId/conversations/:id` | 軟刪 | `status=deleted` + audit |

- 狀態行為見 §6.1(7)：`open` 才可 chat；`archived` 唯讀（409 `CONVERSATION_ARCHIVED`）；`deleted` 不進 prompt、不可新 chat。
- 所有 `POST /api/bots/:botId/chat` 先驗 conversation 狀態與 scope，再 resolve model。

### 6.4 History 來源：只有 server

1. 新 bot API 的 prompt history **只能由 server 從該 conversation 的 `bot_messages` 讀取**（依 `seq` 取最近 N 則，受 `PROMPT_LIMITS` 約束）。
2. **請求中的 `history` 欄位：缺省或空陣列以外一律 400 `CLIENT_HISTORY_NOT_ALLOWED`**，不得與 DB history 合併、不得部分採用。
3. 歷史訊息進 prompt 一律標記 untrusted（沿用 `[untrusted ${role}]`），且**不得**據此改變授權。
4. **legacy v2 的 client history 與持久 bot conversation 完全隔離**：
   - legacy `/api/harness/v2/chat` 以 `actor_class = legacy_workspace`（§5.1(6)）走固定的 `workspace-assistant` adapter，其 `history` **不寫入** `bot_messages`，也不與任何持久 conversation 合併。
   - legacy history 明確標記為「非權威、非跨 bot、非跨 tenant 來源」，且不得用於任何 proposal 的授權判斷。
   - 文件與 UI 都要寫明：舊 chat 的對話不會出現在新 bot 對話清單。
5. `origin_conversation_id`（a2a）**只供稽核**；recipient worker **不得**用它載入 sender 歷史。

### 6.5 Chat 冪等與重送防護（單一 request 實體；兩個 digest 分開）

- 每個 chat request 必帶 `idempotency_key`（client 產生）。server 在建立/查找 request 前先：
  1. 解析 canonical scope inputs 與目前 execution binding（bot digest + route + `resolveBotModel` + project digest）；
  2. 計算 `idempotency_digest`（**穩定**：tenant、conversation、bot_id、scope inputs、message、purpose；**不含** resolved model／thinking／route fingerprint 等浮動執行設定）；
  3. 計算 `execution_binding_digest`（當下 `effective_bot_digest` + `resolved_model_digest` + `project_config_digest` + `role_execution_context_digest` + `policy_digest` + `route_fingerprint`）；
  4. 只有 `BotModelResolution.available=true` 才 SELECT/INSERT `bot_chat_requests`；`available:false` 直接回 409 對應錯誤碼，**不建立 request、不寫 idempotency state**（零 provider、零 mutation）；修好設定後同 key 可重試。
- `(tenant_id, conversation_id, idempotency_key)` UNIQUE 在 `bot_chat_requests`。同 key：
  - **同 `idempotency_digest`**：
    - `completed` → 回放 `response_json`（**即使之後模型設定已改**，也不重跑、不新增訊息）；
    - `pending` → 比對目前 `execution_binding_digest`：相同才可 CAS claim；不同 → 409 `CHAT_EXECUTION_BINDING_CHANGED`（不得偷用新模型；client 換新 key）；
    - `in_progress` → 409 `CHAT_REQUEST_IN_PROGRESS`；
    - `needs_reconcile` → 409 `CHAT_REQUEST_NEEDS_RECONCILE`（人工對帳，零自動重試）；
    - `failed` / `cancelled` → 回放原錯誤（要重試請換新 key）。
  - **不同 `idempotency_digest`** → 409 `IDEMPOTENCY_CONFLICT`。
- 狀態機與 fencing 見 §7.3。

### 6.6 資料保留（retention）

- 軟刪（`status=deleted`）為預設；`retention_until` 到期後由維運 job 硬刪**內容**（`content_text` / `content_json` 置空），保留 metadata 與 audit 以維持可追溯。
- 匯出／硬刪需明確的人工操作與稽核；**不提供跨 bot 匯出對話的 API**。
- 設定 tenant 層 DB 大小上限與告警（避免對話內容無限成長）；上限政策另立文件，不在本提案實作。

---
## 7. Durable 狀態機：proposal / chat / a2a / 付費呼叫（P0-6）

> 原則：**UNIQUE(idempotency_key) 只防重複寫入，不防並發副作用**。所有狀態轉移必須用 DB conditional update（CAS），且**不得**把 SQLite transaction 橫跨 network / provider 呼叫。付費呼叫的 crash 一律 `needs_reconcile`，**沒有 provider idempotency 證據不得自動重試**。

### 7.1 共同契約

| 機制 | 規則 |
|---|---|
| `idempotency_digest` | **只含穩定 client command**：`sha256(canonical({digest_version:"idem-v1", tenant, kind, bot_id, scope_inputs?, conversation_id?, message_or_target, payload, purpose}))`；**不得**含 resolved model、thinking、route fingerprint、bot config digest 等浮動執行設定。同 key + 同 digest → 回放或接續；同 key + 不同 digest → 409 `IDEMPOTENCY_CONFLICT` |
| `confirmation_digest` | 人確認時凍結的**唯一公式**（generic 與 A2A 共用同一個 base，禁止各自的「相同材料」）：`sha256(canonical({confirmation_digest_version:"conf-v2", base:{proposal_id, tenant, bot_id, kind, idempotency_digest, effective_bot_digest, resolved_model_digest, project_config_digest, role_execution_context_digest, policy_digest, route_fingerprint, scope_key, source_scope, write_target, target, payload, confirmation_preview_version, confirmed_by, grantor_principal, grantor_scope_json, grantor_route_fingerprint, grantor_grant_count}, a2a:<null 或 extension>}))`。**A2A extension**（僅 `dispatch_a2a_task` 非 null）：`{from_bot_id, from_bot_digest, from_resolved_model_digest, sender_route_fingerprint, sender_policy_digest, sender_role_execution_context_digest, to_bot_id, to_bot_digest, to_resolved_model_digest, recipient_route_fingerprint, recipient_policy_digest, recipient_role_execution_context_digest, recipient_profile_id, recipient_profile_revision, source_scope, write_target, handoff_brief, requested_tools(sorted set), requested_proposal_kinds(sorted set), output_contract, artifact_grants(canonical sorted set), purpose, budget, ttl_sec, parent_task_id, hop}`。任何欄位變更 → `PROPOSAL_STALE` / `A2A_TASK_STALE` |
| `execution_digest` | 以**同一 `confirmation_digest` 公式**由當下狀態重算（resolve model、重算 role_execution_context/policy、重算 route、重讀 profile/policy revision）；**必須等於**已存的 `confirmation_digest`，否則 stale、零副作用；通過後寫入執行列供稽核。A2A 另外在 **claim、每次 artifact read、每次 proposal issue、每次 paid step** 之前重算 sender 與 recipient 的 route/policy/role context 與 execution_digest（§7.4、§8.3）；任何「新增權限」或「移除權限」的變更都 stale，不得只靠新 route 恰好允許就放行。三者用途不得互相取代；no `payload_digest` alias |
| 確認操作者 / grantor | `confirmed_by` 即確認者；A2A 的 `grantor_principal = confirmed_by`（v1 不允許代理）。apply 操作者必須等於 `confirmed_by`／grantor；不同 → 403 `CONFIRMATION_ACTOR_MISMATCH`（A2A：`A2A_GRANTOR_MISMATCH`），必須由新操作者重新看 preview 並重新確認（新 digest、新 grantor），不得靜默更換 |
| CAS 狀態轉移 | `UPDATE ... SET status=? WHERE id=? AND status IN (...) AND fence_token=?`；`changes === 0` → 競態失敗，回讀現況決定回放或 conflict |
| Attempt | `attempt_id`（每次執行嘗試一個新的 id）；`attempt_no` 單調遞增 |
| Lease **+ fencing** | `lease_owner` + `lease_expires_at` + **`fence_token INTEGER NOT NULL`**。每次取得／續約以 CAS 遞增 `fence_token` 並寫新 `attempt_id`；任何 side-effect 前、任何 journal `started` 寫入、任何結果 commit，都必須在同一交易內以 `fence_token` 條件更新 owner 列（`... WHERE id=? AND status=? AND fence_token=?`），`changes===0` 即舊 attempt：**不得**再呼叫 provider、不得寫入結果。舊 worker 即使活著，下一次 CAS 必失敗 |
| 付費 call journal | 每次模型／adapter 呼叫寫一筆；UNIQUE 為**非空** `(owner_type, owner_id, owner_attempt_id, purpose, call_index)`（§7.5）；**先寫 journal（`started`，含當時 `fence_token`）再呼叫**，回來與 usage 同一交易寫 `finished` |
| Crash / unknown | 任何「provider 已回、result 未 commit」或 lease 過期而狀態仍 `in_progress`／`started` → `needs_reconcile`；**零自動重試**，需人工對帳。**不得**因 lease 到期被 CAS 接手就自動啟動新付費／mutation attempt |
| Provider idempotency | provider 支援時，`provider_idempotency_key` 必須對**同一 logical operation 跨 attempt 穩定**：`sha256(tenant_id | owner_type | owner_id | logical_step)`；`logical_step` 是決策上穩定者（asset job：`job_id:step_id`；chat 單次呼叫：`"chat"`；tool loop 內多次呼叫不自動重試，一律 reconcile）。**不得**把 `attempt_no` 放進 key |
| 過期 | 所有可等待實體都有 `expires_at`；到期 → `expired`（不可再執行） |

### 7.2 `bot_proposals`（取代 in-process `pendingProposals`）

```sql
CREATE TABLE IF NOT EXISTS bot_proposals (
  proposal_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  bot_revision INTEGER NOT NULL,
  effective_bot_digest TEXT NOT NULL,
  resolved_model_digest TEXT,
  project_config_digest TEXT,
  role_execution_context_digest TEXT NOT NULL,
  policy_digest TEXT NOT NULL,
  conversation_id TEXT,
  a2a_task_id TEXT,                       -- recipient 為 a2a task 產生的 proposal（§7.4 / §8.5）
  kind TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  source_scope_json TEXT NOT NULL,
  write_target_json TEXT,
  profile_id TEXT NOT NULL,
  profile_revision INTEGER NOT NULL,
  route_fingerprint TEXT NOT NULL,
  target_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  confirmation_json TEXT NOT NULL,
  idempotency_digest TEXT NOT NULL,
  confirmation_digest TEXT,
  execution_digest TEXT,                  -- apply 時重算並與 confirmation_digest 比對
  confirmed_by TEXT,
  confirmed_at TEXT,
  grantor_principal TEXT,                 -- A2A：confirm 時 = confirmed_by（§8.3）
  grantor_scope_json TEXT,
  grantor_route_fingerprint TEXT,
  grantor_grant_count INTEGER NOT NULL DEFAULT 0,
  to_bot_id TEXT,                         -- dispatch_a2a_task：server 由 validated target 寫入（confirm 前）
  to_bot_digest TEXT,                     -- recipient effective_bot_digest（不得誤用 sender 的）
  to_resolved_model_digest TEXT,          -- recipient purpose 的 model 解析 digest
  recipient_route_fingerprint TEXT,       -- dispatch_a2a_task：confirm 前計算並寫入（NOT NULL invariant）
  recipient_policy_digest TEXT,
  recipient_role_execution_context_digest TEXT,
  recipient_profile_id TEXT,
  recipient_profile_revision INTEGER,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempt_id TEXT,
  attempt_no INTEGER NOT NULL DEFAULT 0,
  fence_token INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at TEXT,
  result_json TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  CHECK (grantor_grant_count = 0 OR grantor_route_fingerprint IS NOT NULL),
  CHECK (kind <> 'dispatch_a2a_task' OR (
    to_bot_id IS NOT NULL AND
    to_bot_digest IS NOT NULL AND
    to_resolved_model_digest IS NOT NULL AND
    recipient_route_fingerprint IS NOT NULL AND
    recipient_policy_digest IS NOT NULL AND
    recipient_role_execution_context_digest IS NOT NULL AND
    recipient_profile_id IS NOT NULL AND
    recipient_profile_revision IS NOT NULL
  )),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_bot_proposals_bot ON bot_proposals(tenant_id, bot_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_bot_proposals_task ON bot_proposals(tenant_id, a2a_task_id, status);
```

**狀態機**

```text
pending ──(人確認：寫 confirmation_digest、confirmed_by、grantor)──▶ confirmed ──(apply：操作者=grantor、execution_digest 相符、CAS lease+fence)──▶ applying ──▶ applied
   │                                          │                                     │
   │                                          │                                     ├─▶ needs_reconcile ──(人工對帳)──▶ applied | failed
   │                                          │                                     └─▶ failed
   ├─(人拒絕)──▶ rejected
   ├─(逾時)────▶ expired
   └─(bot/route/scope/digest 變更)──▶ stale
```

- **確認與 apply 契約（全部 proposal 通用，不只 A2A）**：
  1. 確認時 server 重算 `confirmation_digest`（§7.1 唯一公式），寫 `confirmed_by` / `confirmed_at`；A2A 同時寫 `grantor_principal=confirmed_by`、`grantor_scope_json`、`grantor_route_fingerprint`、`grantor_grant_count` 並逐筆驗 grant，且確認前必須已解析並寫入 **sender 與 recipient** 的完整快照：sender 用 `bot_id` / `effective_bot_digest` / `resolved_model_digest`（dispatch 時為 sender `a2a_summary` 解析）；recipient 用 `to_bot_id` / `to_bot_digest` / `to_resolved_model_digest`、`recipient_route_fingerprint`、`recipient_policy_digest`、`recipient_role_execution_context_digest`、`recipient_profile_id`、`recipient_profile_revision`（recipient 不得為 NULL，DB CHECK + validator）；`pending → confirmed` 以 CAS 完成。
  2. `apply` 先驗操作者＝`confirmed_by`（A2A 同時＝`grantor_principal`），不同 → 403 `CONFIRMATION_ACTOR_MISMATCH` / `A2A_GRANTOR_MISMATCH`（需重新確認，不得換授權者）；再重載 bot 與重算 scope/route/resolved model/**role execution context/policy**（A2A 同時重算 sender+recipient 兩方），計算 `execution_digest`，不等於 `confirmation_digest` → `BOT_STALE` / `ROUTE_STALE` / `PROPOSAL_STALE` / `A2A_TASK_STALE`（零副作用）；通過後把 `execution_digest` 寫回。A2A 的 `a2a_tasks.to_bot_id` 只能來自 server 驗證過的 proposal target/recipient snapshot（不得由 client 另送），`to_bot_digest`/`to_resolved_model_digest`/`recipient_*` 原樣複製，三欄與既有 recipient 欄位必須完全一致。
  3. `confirmed → applying` 時 CAS 遞增 `fence_token`、寫 `attempt_id`/`attempt_no`/lease；handler 前後以 `fence_token` 條件更新（§7.1）。
  4. **handler 層冪等**：每個 mutation handler 自帶「已執行過就回放」原子提交（例如 copy 以 `expected_sha256`、install_skill 以 slug+內容、asset 以 job idempotency key），不得只在執行後寫 `result_json`。
  5. `applying` 中斷（process crash）→ lease 過期後**不被自動接手**；由 reconcile 掃描把 `status='applying'` 且 lease 過期者標為 `needs_reconcile`，**不得**自動重跑 mutation。
  6. 終態回放：`applied` / `rejected` / `expired` / `stale` 的同 key + 同 `idempotency_digest` 請求回放原結果（terminal replay 不因後來模型設定改變而重跑）。

- 若 proposal 由 a2a recipient 產生（`a2a_task_id` 非空）：其 apply / reject / expire / stale 必須同步驅動 task 狀態（§7.4、§8.5）；apply 若只啟動 durable job，task 進 `waiting_job`（§7.4）。

### 7.3 Chat request 的 durable 狀態機（`bot_chat_requests`）

```text
pending ──(CAS claim：fence+1, attempt+1, lease)──▶ in_progress ──▶ completed
                                                        │
                                                        ├─▶ failed（provider 明確失敗，零未決成本）
                                                        └─▶ needs_reconcile（provider 可能已執行、結果未 commit／lease 過期）
pending ──(TTL)──▶ cancelled
in_progress 且 lease 已過期（reconcile 掃描）──▶ needs_reconcile
```

流程（同一 request 可有多則訊息，不再靠 message UNIQUE；**create 必須在 resolve 之後**）：

1. `POST /api/bots/:botId/chat`：解析 canonical inputs 與 execution binding → `resolveBotModel(..., "chat")`。若 `available:false`：回 409（`BOT_MODEL_NOT_CONFIGURED` 等），**不 SELECT/INSERT request**、零 provider。
2. 計算 `idempotency_digest`（穩定）與 `execution_binding_digest`（bot/route/model/project + `role_execution_context_digest` + `policy_digest`）；SELECT `(tenant, conversation, idempotency_key)`；不存在則 `INSERT ... status='pending'`（以 UNIQUE 防併發雙插）；同 key 依 §6.5 處理（terminal replay 只看 idempotency_digest；pending 需 binding 相同）。
3. **Claim 交易**：`UPDATE bot_chat_requests SET status='in_progress', fence_token=fence_token+1, attempt_id=?, attempt_no=attempt_no+1, lease_owner=?, lease_expires_at=? WHERE request_id=? AND status IN ('pending')`（`changes===0` → 回讀處理）。
4. **寫 user message**（`role='user', message_seq=0`）與 journal `started`，都帶 `fence_token` 條件與 request 的兩個 digest；fence mismatch 即中止，零 provider 呼叫。
5. 呼叫模型前再次確認 fence；每次 provider 呼叫寫一筆 journal（`owner_type='chat', owner_id=request_id`，`call_index` 遞增）。
6. **完成交易**：`UPDATE bot_chat_requests SET status='completed', response_json=?, lease_owner=NULL ... WHERE request_id=? AND status='in_progress' AND fence_token=?`；同交易寫 assistant message（`message_seq` 遞增，帶本次 `execution_binding_digest`）、journal `finished`、usage。`changes===0`（舊 attempt）→ 不提交任何結果。
7. 回應成功但 commit 前 crash／lease 過期 → `needs_reconcile`；同 key retry 回 409 `CHAT_REQUEST_NEEDS_RECONCILE`，**不重送模型**（不偷用新模型）。
8. 併發同一 conversation 的兩個不同 request：各自 request 獨立；`seq` 由短交易配置，順序以 `seq` 為準。

### 7.4 A2A task 的 durable 欄位與狀態機

```sql
CREATE TABLE IF NOT EXISTS a2a_tasks (
  task_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  from_bot_id TEXT NOT NULL,
  from_bot_digest TEXT NOT NULL,
  from_resolved_model_digest TEXT NOT NULL,   -- sender a2a_summary 解析結果
  to_bot_id TEXT NOT NULL,
  to_bot_digest TEXT NOT NULL,                 -- queued 前必須有值
  to_resolved_model_digest TEXT NOT NULL,      -- 確認當下 recipient purpose 的解析結果
  grantor_principal TEXT NOT NULL,             -- confirm 時 = confirmed_by（§8.3/§8.5）
  grantor_scope_json TEXT NOT NULL,
  grantor_route_fingerprint TEXT,              -- grantor_grant_count>0 時必填（CHECK 見下）
  grantor_grant_count INTEGER NOT NULL DEFAULT 0,
  sender_policy_digest TEXT NOT NULL,
  recipient_policy_digest TEXT NOT NULL,
  sender_role_execution_context_digest TEXT NOT NULL,
  recipient_role_execution_context_digest TEXT NOT NULL,
  parent_task_id TEXT,
  hop INTEGER NOT NULL DEFAULT 0,
  visited_bots_json TEXT NOT NULL,
  origin_conversation_id TEXT,                 -- 僅稽核；不得用於載入 sender 歷史
  recipient_conversation_id TEXT,
  source_scope_json TEXT NOT NULL,             -- task 自己的協調 scope（不等於每個 grant 的 scope）
  write_target_json TEXT,                      -- recipient 可寫入目標（選填；不因 grant 自動跨專案）
  handoff_brief TEXT NOT NULL,
  requested_tools_json TEXT NOT NULL,
  requested_proposal_kinds_json TEXT NOT NULL,
  output_contract_json TEXT NOT NULL,
  artifact_grants_json TEXT NOT NULL,
  purpose TEXT NOT NULL,
  budget_json TEXT NOT NULL,
  max_calls INTEGER NOT NULL CHECK (max_calls >= 1),   -- server 由已驗證 budget_json 寫入（§10.4）
  idempotency_digest TEXT NOT NULL,             -- dispatch proposal 的穩定 digest
  confirmation_digest TEXT NOT NULL,            -- confirm 時凍結（含 grantor 與執行綁定）
  execution_digest TEXT NOT NULL,               -- worker/apply 重算並與 confirmation_digest 比對
  confirmed_by TEXT NOT NULL,
  confirmed_at TEXT NOT NULL,
  requires_human_confirm INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'awaiting_confirmation',
  attempt_id TEXT,
  attempt_no INTEGER NOT NULL DEFAULT 0,
  fence_token INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at TEXT,
  calls_started INTEGER NOT NULL DEFAULT 0,     -- task 內原子計數；max_calls 硬上限（§10.4）
  pending_proposal_id TEXT,                    -- waiting_approval 時指向 bot_proposals.proposal_id（v1 單一）
  pending_job_id TEXT,                         -- waiting_job 時指向 durable asset job
  idempotency_key TEXT NOT NULL,
  sender_route_fingerprint TEXT NOT NULL,
  recipient_route_fingerprint TEXT NOT NULL,   -- confirm/queued 前必須有值（非 claim 才取得）
  recipient_profile_id TEXT NOT NULL,
  recipient_profile_revision INTEGER NOT NULL,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  CHECK (grantor_grant_count = 0 OR grantor_route_fingerprint IS NOT NULL),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_inbox ON a2a_tasks(tenant_id, to_bot_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_outbox ON a2a_tasks(tenant_id, from_bot_id, created_at);
```

**狀態機（合法轉移）**

```text
awaiting_confirmation ──(人確認：confirmation_digest + grantor=confirmed_by)──▶ queued
        │                                                   │
        │                                                   ├─(worker CAS claim：fence+1, attempt+1, lease；execution_digest 必等於 confirmation_digest)──▶ running
        │                                                   │                                                              │
        │                                                   │                                                              ├─▶ waiting_approval（recipient 產出 proposal；寫 pending_proposal_id）
        │                                                   │                                                              ├─▶ waiting_job（apply 啟動 durable job；寫 pending_job_id）
        │                                                   │                                                              ├─▶ needs_reconcile（付費／中斷；僅人工）
        │                                                   │                                                              ├─▶ completed
        │                                                   │                                                              └─▶ failed
        ├─(人拒絕／逾時)──▶ rejected | expired               └─(人取消)──▶ cancelled
        └─(確認後內容／digest 變更)──▶ stale

waiting_approval ──(linked proposal applied，同步 mutation 無 job)──▶ completed
waiting_approval ──(linked proposal applied，啟動 durable job)───────▶ waiting_job（pending_job_id）
waiting_approval ──(linked proposal rejected)───────────────────────▶ failed（error_code=RECIPIENT_PROPOSAL_REJECTED）
waiting_approval ──(linked proposal expired)────────────────────────▶ failed（error_code=RECIPIENT_PROPOSAL_EXPIRED）
waiting_approval ──(linked proposal stale：bot/route/digest 變更)──▶ stale（需重新 dispatch）
waiting_approval ──(人取消)──────────────────────────────────────────▶ cancelled

waiting_job ──(job committed)────────────────────────────────────────▶ completed
waiting_job ──(job failed / cancelled)───────────────────────────────▶ failed（error_code=JOB_FAILED / JOB_CANCELLED）
waiting_job ──(job needs_reconcile)──────────────────────────────────▶ needs_reconcile
waiting_job ──(linked job/route/digest 變更 stale)───────────────────▶ stale
waiting_job ──(人取消)───────────────────────────────────────────────▶ cancelled

needs_reconcile ──(人工對帳)──▶ completed | failed | cancelled
```

- **`waiting_approval` 不是終態**（附錄 C 已更正）。它必須有 `pending_proposal_id`，且該 proposal 必須有 `a2a_task_id = this task_id`；雙向一致由 server 在同一交易驗證（proposal 建立時寫 `a2a_task_id`，task 進入 `waiting_approval` 時寫 `pending_proposal_id`）。
- linked proposal 的 apply/reject/expire/stale 由 proposal 路徑在同一交易 CAS 驅動 task（`WHERE task_id=? AND status='waiting_approval' AND fence_token=?`）。**apply 只啟動 durable job 時不得直接標 completed**：必須進 `waiting_job` 並寫 `pending_job_id`；job `committed` 才 completed，`failed`/`cancelled`/`needs_reconcile` 依上表對應。
- task 的每次模型呼叫前，在**同一個短交易**內完成：(a) CAS `UPDATE a2a_tasks SET calls_started = calls_started + 1 WHERE task_id=? AND status='running' AND fence_token=? AND calls_started < max_calls`（`max_calls` 是 `a2a_tasks.max_calls` 欄，非 `budget_json` 路徑；`changes===0` → `BUDGET_EXCEEDED`／stale fence，零呼叫）；(b) 插入 journal `started`（含該 fence）；(c) 檢查 fence。counter 已加但 journal 未建的狀態不得出現。
- worker 不得自動接手 `needs_reconcile`；lease 過期只使 reconcile 掃描把 `running` 標為 `needs_reconcile`。
- **每個 side effect 前重驗雙方 route/policy（v5）**：worker 在 claim、每次 artifact read、每次 proposal issue、每次 paid step 之前，必須以當下 registry/brand policy 重算 sender 與 recipient 的 `route_fingerprint`、`policy_digest`、`role_execution_context_digest`、model 解析與 `execution_digest`；任一與 task 凍結欄位不同 → `A2A_TASK_STALE`（零讀取、零 provider、零 mutation）。**權限被放大或縮小都 stale**；不得只做 capability check 後繼續。
- **重試路徑**：`waiting_approval` 不可原地重試；linked proposal `rejected` / `expired` → task `failed`，需以新的 dispatch proposal（新 task）重新發起。`needs_reconcile` 只能由人工對帳後決定 `completed` / `failed` / `cancelled`，不得自動重建 attempt。
- **多 proposal / 多 job（v1 限制）**：`pending_proposal_id` 與 `pending_job_id` 各只有一個槽；`output_contract.kind='proposal'` 要求 `max_items = 1`，`max_items ≠ 1` → 400 `A2A_OUTPUT_CONTRACT_UNSUPPORTED`；`output_contract.kind='artifact_refs'` 的 `max_items` 可 >1（單一 artifact output row 上限仍 ≤20）。`waiting_approval` 期間不得再產生第二個 recipient proposal。
- **worker 快照**：worker 只讀 task 上已凍結的 `grantor_*`、`confirmation_digest`、`execution_digest`、`artifact_grants_json`、`source_scope_json`、`write_target_json`、sender/recipient route/policy/role context digests 與 profile revision；不得自行重讀 proposal preview 變更授權者或 scope；但每個 side effect 前必須如上重算並比對。
- `settled` 廢除；replay 與 idempotent retry 分開命名與錯誤碼。
### 7.5 Call journal（付費與模型呼叫）— 非空 owner UNIQUE + fencing

```sql
CREATE TABLE IF NOT EXISTS bot_call_journal (
  journal_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('chat','proposal','a2a_task','asset_job','headless')),
  owner_id TEXT NOT NULL,              -- request_id / proposal_id / task_id / job_id / run_id（NOT NULL）
  owner_attempt_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  call_index INTEGER NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('bot','executor','orchestrator','system')),
  actor_id TEXT NOT NULL,
  bot_id TEXT,                         -- 非 bot actor（executor/system）為 NULL
  effective_bot_digest TEXT,
  resolved_model_digest TEXT,
  project_config_digest TEXT,
  role_execution_context_digest TEXT,  -- bot actor 必填；executor/system 有 role context 才填，不得造假 bot digest
  policy_digest TEXT,
  route_fingerprint TEXT,
  source_scope_json TEXT,
  write_target_json TEXT,
  task_id TEXT, proposal_id TEXT, conversation_id TEXT, request_id TEXT, asset_job_id TEXT,  -- 查詢用，可空
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  thinking TEXT,
  max_tokens INTEGER,
  model_source TEXT NOT NULL,          -- executor 無 bot 解析時為 'executor_alias'
  fence_token INTEGER NOT NULL,        -- 呼叫當下 owner 的 fence
  status TEXT NOT NULL CHECK (status IN ('started','finished','unknown','failed','reconciled')),
  input_tokens INTEGER,
  cached_tokens INTEGER,
  output_tokens INTEGER,
  media_units INTEGER,
  estimated_usd REAL,
  cost_unknown INTEGER NOT NULL DEFAULT 0,
  provider_idempotency_key TEXT,
  usage_ledger_id INTEGER,              -- 對齊 usage_ledger 的 INTEGER rowid（§7.5 規則 3）
  error_code TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (owner_type, owner_id, owner_attempt_id, purpose, call_index),
  CHECK (actor_type NOT IN ('bot','orchestrator') OR (
    role_execution_context_digest IS NOT NULL AND policy_digest IS NOT NULL
  ))
);
CREATE INDEX IF NOT EXISTS idx_bot_call_journal_bot ON bot_call_journal(tenant_id, bot_id, started_at);
CREATE INDEX IF NOT EXISTS idx_bot_call_journal_owner ON bot_call_journal(owner_type, owner_id, status);
```

規則：

1. **UNIQUE 全由 NOT NULL 欄位組成**：chat、proposal、a2a task、asset job、headless 都不再依賴 nullable `task_id`。
2. **先寫 `started` 再呼叫**，寫入時必須以 `fence_token` 條件更新 owner 列（同一交易）；fence 不符 → 零呼叫（owner 不需 reconcile，原狀態不變）。**回來後**在同一交易寫 `finished` + `usage_ledger`（`usage_ledger.journal_id = journal_id`，UNIQUE）+ owner 進度；這次交易任一寫入失敗 → 該 owner 進 `needs_reconcile`。
3. **journal ↔ usage 對帳**：`usage_ledger` 新增 `journal_id TEXT` 與 `UNIQUE(journal_id)`；有 journal 的呼叫必須在同交易寫一筆 usage，並把 `usage_ledger.id`（INTEGER rowid）寫回 `bot_call_journal.usage_ledger_id`（INTEGER）；不得跨型別以字串 join。對帳掃描偵測 (a) journal `finished` 但無 usage、(b) `started` 未結案、(c) usage 有 `journal_id` 但 journal 非 `finished` → 全部進 `needs_reconcile`；不得雙份或無主成本。`reconciled` 只由人工對帳寫入。
4. crash 後 `started` 未結案 → 該 owner 標記 `needs_reconcile`；**沒有 provider 冪等證據，不得自動重試付費呼叫**。
5. responder 的 provider tool loop 可能多次呼叫 → 每次呼叫各寫一筆（`call_index` 遞增）；`bot_messages` 的 token/成本欄位是聚合，任一必要成本未知則聚合 `cost_unknown = 1` 且 `estimated_usd = NULL`（§10.3）。
6. executor（`visual-production`、`asset-indexer`）若有模型呼叫也必須寫 journal：`actor_type='executor'`、`actor_id=<executor name>`、`bot_id=NULL`、`effective_bot_digest=NULL`、`resolved_model_digest` 依 executor alias 解析後計算（不得填假 bot digest）；`role_execution_context_digest` / `policy_digest` 只在實際套用 role/policy context 時填，否則 NULL。
7. **role/policy digest 保存（v6；v7 加 DB CHECK）**：bot actor（含 orchestrator / workspace-assistant）每次呼叫的 `started` 與 `finished` 都必須帶當次 `role_execution_context_digest` 與 `policy_digest`（與 `route_fingerprint` 一致），**由 DB CHECK 強制**（`actor_type IN ('bot','orchestrator')` 時兩欄 NOT NULL）；executor/system 依第 6 點可 NULL。`started` 在呼叫前寫定，回來 `finished` 不得改寫成新的 digest。executor/system 依第 6 點可 NULL。`recordAssetJobCall()` 與 `recordUsage()` 的同一交易必須把兩個 digest 同時寫入 journal 與 usage（§7.6、§10.2）。
### 7.6 Asset job 整合（不只加兩個欄位）

`asset_jobs` 擴充（`ensureTableColumn`）：

| 欄位 | 用途 |
|---|---|
| `bot_id` / `bot_revision` / `effective_bot_digest` | 付費 job 的修訂權威；digest 變更 → `ROUTE_STALE`（沿用 `assertRouteBindingFresh`） |
| `resolved_model_digest` / `project_config_digest` | 專案模型覆寫與 thinking/max_tokens 變更也使 job stale（§4.1） |
| `role_execution_context_digest` / `policy_digest` | role overlay/hard boundaries/output rules/skills/project skill overrides 或 profile/policy 變更也使 job stale（§4.1、§9.2） |
| `conversation_id` / `a2a_task_id` / `proposal_id` | 追到來源 |
| `purpose` / `model_source` | 與 `ResolvedBotModel` 一致 |
| `attempt_id` / `fence_token` | 與 call journal 對齊 |

`recordAssetJobCall()` 必須在**同一交易**寫齊：`asset_job_usage` + `usage_ledger`（含 actor/bot 欄位、`journal_id`、`role_execution_context_digest`、`policy_digest`）+ `bot_call_journal`（同兩個 digest）+ job 的成本欄位。既有「每個 paid step 重驗 route」與 `needs_reconcile` 規則不變。executor 執行的付費 job 以 `actor_type='executor'` 寫 journal/usage（`bot_id` NULL；兩個 digest 無 role/policy context 時 NULL）。

**A2A `waiting_job` 的重驗映射（v6）**：由 A2A apply 啟動的 durable job（`asset_jobs.a2a_task_id` 非空）在每次付費步驟的 `refreshRouteBinding` 除了重算 recipient 當前 route 與 job binding，還必須讀回原 task 凍結的 `confirmation_digest` / `execution_digest` / `grantor_principal` / grantor scope / sender+recipient route、policy、role context digests 與 recipient profile revision，重算 task 的 `execution_digest` 並比對；任何漂移（含權限放大或縮小）→ job 進 `needs_reconcile`（零新付費、零自動重試）且 task 轉 `stale`（需重新 dispatch）；不得只重算 recipient route 或沿用新權限。

---

### 7.4b A2A 訊息與 artifacts（Phase 3；無 `visibility`；input/output 分型）

```sql
CREATE TABLE IF NOT EXISTS a2a_messages (
  message_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  sender_bot_id TEXT NOT NULL,
  kind TEXT NOT NULL,                    -- brief | reply | evidence | rejection | reconcile_note
  content_text TEXT,                     -- ≤ 8000 chars
  content_json TEXT,                     -- 不得含 file_path / base64 / 憑證
  reply_to TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (task_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_a2a_messages_task ON a2a_messages(task_id, seq);

CREATE TABLE IF NOT EXISTS a2a_artifacts (
  artifact_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('input','output')),
  kind TEXT NOT NULL,                    -- asset_version | campaign_artifact | brief | verdict
  tenant_id TEXT NOT NULL,
  brand_id TEXT,
  campaign_id TEXT,
  ref_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  grant_source TEXT NOT NULL CHECK (grant_source IN ('human_confirmed','recipient_scope')),
  created_at TEXT NOT NULL,
  CHECK (
    (direction = 'input'  AND grant_source = 'human_confirmed') OR
    (direction = 'output' AND grant_source = 'recipient_scope')
  )
);
CREATE INDEX IF NOT EXISTS idx_a2a_artifacts_task ON a2a_artifacts(task_id, direction);
```

規則：

- **`direction='input'`** 只能由 `artifact_grants` 的 explicit human-confirmed grant 產生（`grant_source='human_confirmed'`）；**`direction='output'`** 是 recipient 在自己 scope 新建的成果（`grant_source='recipient_scope'`），**不是**事前 human grant，不得偽標為 `human_confirmed`。
- output artifact **不自動分享**給 sender、orchestrator 或任何其他 bot；要讓別人讀，必須在另一個 task 的 `artifact_grants` 由有權者明確 grant，並記錄新的 input row；不得反向擴權。
- `output_contract.kind='proposal'` 不在 `a2a_artifacts`（`kind` 封閉集合不變）；recipient proposal 走 `bot_proposals`（`a2a_task_id` 非空）+ task `pending_proposal_id`，後續狀態見 §7.4。
- 沒有 `visibility` 欄位。每個 task 的 message 數 ≤ 20、artifact 數 ≤ 20（§8.5）。
- 讀取時 server 重驗：tenant 邊界、realpath、sha256、grant 存在、caller 自己的可讀權（§8.5）；**不得**以「同 tenant」隱含授權讀取。

## 8. A2A：單一核發路徑、結構化能力、明確 artifact grant（P0-4 / P0-5）

> v1 範圍：a2a 與 orchestrator 屬**第二批**，以獨立 flag `MANGO_A2A=1` 啟用（§12 Phase 3）。flag 關閉時**不註冊**任何 a2a 端點，且 v1 schema 不建立可繞過的半成品路徑。

### 8.1 只有一條核發路徑

```text
orchestrator bot 產生 dispatch_a2a_task proposal（bot_proposals）
        │  人確認（confirmation_digest 綁定全部內容＋grantor＝confirmed_by，§8.3）
        ▼
apply（既有 proposal/apply 路徑，server 驗 bot/route/scope/digest）
        ▼
建立 a2a_tasks（status = queued），寫 audit
        ▼
server 內部 worker（broker）claim → recipient 端重算 route → 執行 → completed / waiting_approval / failed
```

- **`POST /api/a2a/tasks` 在 v1 不存在。** 若未來需要「直接建立」，它**只能**產生「待確認 proposal」（`status=awaiting_confirmation`），**不得**直接產生 `queued` task，且 sender 由 server path/context 推導。
- **server 強制 `requires_human_confirm = 1`**；client 送 `false` / `0` → 400 `A2A_CONFIRM_REQUIRED`（**不得**靜默改成 true 後繼續）。
- 未確認前**不得**：建立 recipient conversation、claim、執行模型、讀取 artifact、產生任何付費副作用。

### 8.2 v1 執行主體是 server 內部 worker（無公開 claim/settle）

- `claim` / `messages` / `settle` 改為 **server 內部 broker/worker 方法**（`core/runtime/a2a-broker.ts`），**不對外開放 HTTP**。
- UI 只能：讀**被授權的視圖**（自己 tenant、自己可見的 task）、**確認 / 拒絕 / 取消**。
- 未來 remote / herdr transport 才另設 worker credential：**簽章、短 TTL、單次 lease**，且只能執行 task 指定的 recipient 身分。
- 人類 console 的「全租戶任務視圖」是**使用者權限**的端點（`GET /api/a2a/tasks?tenant=`），**不得**由 orchestrator bot 的 API 隱式取得全部 brief / artifact；orchestrator bot 只能讀**自己參與**的 task 與**明確 grant** 的 artifact。

### 8.3 `dispatch_a2a_task` proposal 的完整契約（grantor 在 confirm 時固定；三種 digest 分開）

| 項目 | 內容 |
|---|---|
| `HarnessProposalKind` | 新增 `dispatch_a2a_task`（`shared/harness-scope.ts` 的 `HARNESS_PROPOSAL_KINDS`） |
| Layer 0 政策 | 新增 `actor_class = orchestrator` 政策列（§5.5）：`page ∈ {home, workflow}` + `mode = collab` + orchestrator bot → 允許；其餘 `[]` |
| `PAYLOAD_KEYS` | `["to_bot_id","source_scope","write_target","handoff_brief","requested_tools","requested_proposal_kinds","output_contract","artifact_grants","purpose","budget","ttl_sec","parent_task_id","expected_sha256"]`；未知欄位 → `UNKNOWN_FIELD` |
| Discriminated target | `{ kind: "a2a_task"; tenant; fromBotId: "orchestrator"; toBotId }`（`fromBotId` server 填，不信 client） |
| Payload schema | `to_bot_id`（`requireBotId()`）；`source_scope`（canonical scope inputs，任務自己的協調 scope）；`write_target`（選填，recipient 可寫入目標）；`handoff_brief`（≤ 2000 chars）；`requested_tools` / `requested_proposal_kinds`（已註冊 id；均視為**無序 set**，canonical 排序去重後進兩種 digest）；`output_contract`（`{ kind: "artifact_refs" | "proposal" | "verdict", max_items }`；v1 `kind="proposal"` 必須 `max_items = 1`，否則 400 `A2A_OUTPUT_CONTRACT_UNSUPPORTED`）；`artifact_grants`（typed refs，§8.5）；`purpose` ∈ `{a2a_summary, execute, review}`；`budget`（`{ max_cost_usd, max_calls }`，`max_calls` 寫入 `a2a_tasks.max_calls`）；`ttl_sec` ∈ [60, 86400]；`parent_task_id`（選填） |
| **Grantor（confirm 時固定）** | **不由 client 送，也不延到 apply**。**confirm 交易**即：`grantor_principal = confirmed_by`（v1 不允許代理）、`grantor_scope_json`、`grantor_route_fingerprint`、`grantor_grant_count` 寫入 proposal，並逐筆驗證 grant（§8.5）。apply 只是**複製同一快照**到 task；apply 操作者必須等於 `confirmed_by`／`grantor_principal`，不同 → 403 `A2A_GRANTOR_MISMATCH`／`CONFIRMATION_ACTOR_MISMATCH`，**必須由新操作者重新看 preview 並重新確認**（新 `confirmation_digest`、新 grantor），不得靜默更換。orchestrator 只是 dispatch sender，**不獲得** artifact 讀權 |
| `idempotency_digest` | `sha256(canonical({digest_version:"idem-v1", tenant, kind:"dispatch_a2a_task", to_bot_id, source_scope, write_target, handoff_brief, requested_tools(sorted), requested_proposal_kinds(sorted), output_contract, artifact_grants(canonical), purpose, budget, ttl_sec, parent_task_id, expected_sha256}))`。**只含穩定 client command/payload**，不含 model、bot config、route 或 grantor；用於同 key 回放/衝突 |
| **Route / policy / recipient snapshot 凍結（confirm 前必須完成；v7 補齊）** | **confirm 前** server 必須以當下 registry/profile/policy 解析並寫入 proposal：sender 用 `bot_id` / `effective_bot_digest` / `resolved_model_digest`（dispatch 時為 sender `a2a_summary` 解析，即 extension 的 `from_*`）；recipient 用 `to_bot_id`、`to_bot_digest`、`to_resolved_model_digest`、`recipient_route_fingerprint`、`recipient_policy_digest`、`recipient_role_execution_context_digest`、`recipient_profile_id`、`recipient_profile_revision`。**上述 8 個 recipient 欄位全部不得為 NULL**（`bot_proposals` dispatch CHECK + confirm validator 強制）；recipient 不得等到 claim 才第一次解析 route/model；`resolved_model_digest`（sender）不得當成 recipient 的 model digest |
| `confirmation_digest` | **沿用 §7.1 唯一公式**：`base`（含 `resolved_model_digest` / `project_config_digest` / `role_execution_context_digest` / `policy_digest` / `route_fingerprint` / 確認者 / grantor）＋ **A2A extension**（`sender/recipient` 兩方的 `route_fingerprint`、`policy_digest`、`role_execution_context_digest`、`resolved_model_digest`、`bot_digest`、recipient profile id/revision、requested sets、output_contract、artifact_grants(canonical)、source_scope、write_target、brief、purpose、budget、ttl、hop、parent）。**不再另寫第二個專用公式**；任何欄位（含 profile/policy/role context 改變）→ `A2A_TASK_STALE`，必須重新確認 |
| `execution_digest` | 以**同一 §7.1 公式**從當下狀態重算（含 sender+recipient route/policy/role context/model 解析與 profile revision）；等於已存 `confirmation_digest` 才能建立/執行 task，否則 `A2A_TASK_STALE`（零副作用）。**apply 前、worker claim 前、每次 artifact read、每次 proposal issue、每次 paid step 前都要重算比對**；權限被放大或縮小都 stale，不得只做 capability check 後繼續。三者不可互相賦值；`payload_digest` 移除（task 保存 `idempotency_digest`、`confirmation_digest`、`execution_digest`） |
| Confirmation preview | 顯示：sender → recipient（白話名稱）、`source_scope`、`write_target`（或明確無）、brief 全文、requested tools/kinds（白話）、**recipient 依確認當下 route/policy 實際會得到的能力**（profile/policy 變更後即 stale）、**每筆 grant 的內容摘要／名稱／版本／diff**（hash 前 8 碼只作輔助）、purpose 與**雙方將使用的模型**（白話名 + 進階 raw）、budget、TTL、hop/parent、**grantor = 確認者本人**。若只能顯示 hash 或使用者無權預覽內容，畫面必須明確寫「你正在授權一個你看不到內容的 artifact」並要求額外勾選 |
| Target validator | 驗 `to_bot_id` 同 tenant、`status=active`、非 executor；sender `outbox.allow` 含 recipient、recipient `inbox.allow` 含 sender；`hop ≤ max_hops`；`visited` 不含 recipient；`ttl_sec` 合法；**完整 recipient snapshot**（`to_bot_id`、`to_bot_digest`、`to_resolved_model_digest`、`recipient_route_fingerprint`、`recipient_policy_digest`、`recipient_role_execution_context_digest`、`recipient_profile_id`、`recipient_profile_revision`）與 sender digests 全部在 confirm 前計算並寫入 proposal（皆非 NULL，schema 見 §8.3.1）；`artifact_grants` 逐筆通過 §8.5；`grantor_route_fingerprint` 在 `grantor_grant_count > 0` 時必須非空 |
| Executor | `executeProposal()` 分支：驗操作者＝`confirmed_by`／grantor、重算 sender+recipient route/policy/role context 與 `execution_digest`＝`confirmation_digest`；建立 `a2a_tasks`（`status=queued`、`requires_human_confirm=1`、`idempotency_digest`、`confirmation_digest`、`execution_digest`、grantor 快照欄位、`from_*`（來自 proposal `bot_id`/`effective_bot_digest`/`resolved_model_digest`）、`to_bot_id`/`to_bot_digest`/`to_resolved_model_digest`、sender/recipient route/policy/role context digests、recipient profile id/revision、`max_calls` 全部 NOT NULL）；`to_bot_id` 只能來自 server 驗證過的 proposal target/recipient snapshot，**不得由 client 另送**；proposal→task 所有 recipient 欄位原樣複製且必須完全一致；同交易寫 audit |
| 錯誤碼 | `A2A_RECIPIENT_NOT_ALLOWED` / `A2A_CROSS_TENANT` / `A2A_HOP_LIMIT` / `A2A_LOOP_DETECTED` / `A2A_ARTIFACT_NOT_GRANTED` / `A2A_CAPABILITY_NOT_AVAILABLE` / `A2A_TASK_STALE` / `A2A_CONFIRM_REQUIRED` / `A2A_TASK_EXPIRED` / `A2A_GRANTOR_NOT_AUTHORIZED` / `A2A_GRANTOR_MISMATCH` / `A2A_OUTPUT_CONTRACT_UNSUPPORTED` |
| UI mapping | 審批佇列顯示 confirmation preview；apply 後 console 顯示 task 狀態（含 waiting_approval / waiting_job 的後續） |

### 8.3.1 A2A recipient extension schema（machine-readable；D19/D22/D23 由此產生對帳測試）

```json
{
  "schema_version": "a2a-recipient-extension-v1",
  "description": "D19/D22/D23 產生 dispatch CHECK、confirm validator 與欄位對帳測試的唯一清單",
  "required_on_dispatch": [
    "to_bot_id",
    "to_bot_digest",
    "to_resolved_model_digest",
    "recipient_route_fingerprint",
    "recipient_policy_digest",
    "recipient_role_execution_context_digest",
    "recipient_profile_id",
    "recipient_profile_revision"
  ],
  "recipient_mapping": [
    {"extension_field": "to_bot_id", "proposal_column": "to_bot_id", "task_column": "to_bot_id", "source": "server_validated_target"},
    {"extension_field": "to_bot_digest", "proposal_column": "to_bot_digest", "task_column": "to_bot_digest", "source": "recipient_bot_config"},
    {"extension_field": "to_resolved_model_digest", "proposal_column": "to_resolved_model_digest", "task_column": "to_resolved_model_digest", "source": "resolveBotModel(recipient,purpose)"},
    {"extension_field": "recipient_route_fingerprint", "proposal_column": "recipient_route_fingerprint", "task_column": "recipient_route_fingerprint", "source": "route_resolver"},
    {"extension_field": "recipient_policy_digest", "proposal_column": "recipient_policy_digest", "task_column": "recipient_policy_digest", "source": "policy_resolver"},
    {"extension_field": "recipient_role_execution_context_digest", "proposal_column": "recipient_role_execution_context_digest", "task_column": "recipient_role_execution_context_digest", "source": "role_context_resolver"},
    {"extension_field": "recipient_profile_id", "proposal_column": "recipient_profile_id", "task_column": "recipient_profile_id", "source": "route_resolver"},
    {"extension_field": "recipient_profile_revision", "proposal_column": "recipient_profile_revision", "task_column": "recipient_profile_revision", "source": "route_resolver"}
  ],
  "sender_mapping": [
    {"extension_field": "from_bot_id", "proposal_column": "bot_id", "task_column": "from_bot_id"},
    {"extension_field": "from_bot_digest", "proposal_column": "effective_bot_digest", "task_column": "from_bot_digest"},
    {"extension_field": "from_resolved_model_digest", "proposal_column": "resolved_model_digest", "task_column": "from_resolved_model_digest"}
  ]
}
```

- `required_on_dispatch` 的 8 個欄位必須同時出現在 `bot_proposals` 的 dispatch CHECK、confirm validator、以及 proposal→task copy 對帳；**任何一個缺漏（含 `to_bot_digest` / `to_resolved_model_digest`）→ 不能 confirm/queued**。
- sender 三欄由 proposal 的 `bot_id` / `effective_bot_digest` / `resolved_model_digest` 映射；dispatch 時 `resolved_model_digest` 必須是 sender 的 `a2a_summary` 解析，**不得**當成 recipient 的 model digest。
- D19/D22/D23/L4 的測試應直接讀這份 JSON 並對 PRAGMA 欄位與 INSERT 反例做機械對帳。

### 8.4 結構化能力請求（自然語言不授權）

task 必帶：

```json
{
  "requested_tools": ["inspect_asset"],
  "requested_proposal_kinds": ["update_s4_copy"],
  "output_contract": { "kind": "artifact_refs", "max_items": 5 },
  "purpose": "execute"
}
```

規則：

1. 每個 id 必須存在於 **server manifest**（`registry/harness-router/tools.yaml` 的 tool id、`HARNESS_PROPOSAL_KINDS`）；未知 id → 建立時 400 `A2A_UNKNOWN_CAPABILITY`。
2. recipient claim 時**逐項**比對自己的 final route：全部包含才可執行；缺任一項 → `A2A_CAPABILITY_NOT_AVAILABLE`（**零 proposal、零 mutation、不降級、不改寫**）。
3. **brief 文字不得授權**：brief 寫「請直接 update_s4_copy」但 `requested_proposal_kinds` 未含該 kind → 仍然 `A2A_CAPABILITY_NOT_AVAILABLE`。
4. 不得讓 LLM 自行推斷需要哪些權限；能力請求只能由 orchestrator 提案 + 人確認。

### 8.5 Artifact：三個主體分開（grantor / recipient / orchestrator）+ typed immutable ref + 人確認 grant

**grantor 在 confirm 時確定（v4）**：`grantor_principal = confirmed_by`（v1 不允許代理）；confirm 交易即寫入並納入 `confirmation_digest`；apply 只能複製該快照，不得更換授權者（§7.1、§7.2、§8.3）。

三個角色不可混用：

| 主體 | 職責 | 是否需讀 artifact |
|---|---|---|
| **orchestrator（dispatch sender）** | 只攜帶 typed ref 與 brief 建立 dispatch proposal | **不需要、也不獲得**任何 artifact 內容讀權；不得因此要求全域讀權 |
| **grantor（資料授權者）** | 有權讀並可將該 immutable ref 分享給指定 recipient 的已驗證主體；目前 = 確認 proposal 的人類使用者，未來可為 source bot | 必須在 `grantor_scope` 可讀且可分享；其身分與 scope 寫入 task |
| **recipient** | 在自己 scope 重算 route、讀取被授權的 ref、產出 output | 必須在自己 scope 對該 ref 有讀權 |

grant ref：

```json
{
  "kind": "asset_version",
  "tenant": "demo-tenant",
  "brand": "nordic-roast",
  "campaign": "camp-1",
  "id": "asset:123",
  "version_id": "asset:123:v3",
  "sha256": "…"
}
```

驗證（**全部通過**才可分享；任一項失敗 → `A2A_ARTIFACT_NOT_GRANTED` / `A2A_GRANTOR_NOT_AUTHORIZED`，零讀取）：

1. **grantor 可讀且可分享**：grantor 在其 `grantor_scope` 對該 ref 有讀權；「可分享」= 該 ref 是 immutable version 且 grantor 有該專案的 access（v1：確認者是該 tenant 的授權使用者且該 scope 可讀）。
2. **recipient 可讀**：recipient 在**自己**的 scope 對該 ref 有讀權（可能透過本 task 的 explicit grant 取得，見第 4 點）。
3. **scope 分開建模**：每個 ref 的 `tenant/brand/campaign` 必須等於 **`grantor_scope`**（或為其子集），**不必**等於 task 的 `source_scope` 或 `write_target`。`source_scope`（協調 scope）、`write_target`（recipient 寫入目標）、`artifact_grant_scope`（ref 自己的 scope）三者分開；跨 brand/campaign 的分享只限於明確列出的 immutable ref，**不得**把 `write_target` 一起跨過去。
4. **人確認 grant**：`artifact_grants` 逐筆列在 confirmation preview（內容摘要／名稱／版本／diff），確認者明確核准；預設拒絕。grant 只對該 `version_id + sha256` 有效；版本或 hash 換掉即失效。
5. **同 tenant 跨 brand / 跨 campaign 預設拒絕**；只有第 4 項明確授權的指定 immutable ref 可分享，且 recipient 每次讀取仍由其 own scope + 該 task 的 input artifact row 共同允許；**不得**由「同 tenant」隱含讀取。

其他規則：

- **刪除 `visibility` 欄位**；`a2a_artifacts` 只記 `direction='input'` 的 `human_confirmed` grant 與 `direction='output'` 的 `recipient_scope` 成果（§7.4b）。
- output artifact 不自動分享給 sender/orchestrator。
- `sha256` / `realpath` 是完整性檢查，不是存取控制。
- artifact 內容進 prompt 前標 untrusted；不得重新變成 `file_path` / base64 任意輸入（維持 `resolveTenantFile()` + MIME allowlist + 大小上限）。
- 硬上限：artifact 數量 ≤ 20、ref 長度 ≤ 512、brief ≤ 2000 chars、單則 message ≤ 8000 chars、task 的 message 數 ≤ 20、`visited_bots` ≤ 8、hop ≤ 2。
- **不得**用「來源檢查」假裝能識別所有秘密；真正邊界是結構化輸入 + 最小授權 + 人確認實際內容。

### 8.6 a2a 驗證與防護總表

| 風險 | 防護 |
|---|---|
| 兩條核發路徑 | 只有 dispatch proposal → 確認 → apply；直接 POST 不存在（§8.1） |
| 偽造 sender | sender 由 server path/context 推導（orchestrator singleton）；client 宣稱無效 |
| 偽造 recipient worker | v1 無公開 claim/settle；worker 是 server 內部；未來 remote 需簽章 + 短 TTL + 單次 lease |
| 重放 | `idempotency_key` + `idempotency_digest`（穩定 payload）；同 key 同 digest 回放、不同 digest `IDEMPOTENCY_CONFLICT`；terminal replay 不因模型設定改變而重跑 |
| 迴圈 | `visited_bots_json` + `A2A_LOOP_DETECTED`；`hop ≤ 2`；`auto_reply=false`；同 task 最多一次 reply |
| 越權 | task 只帶 scope inputs 與結構化能力請求；recipient 權限完全由自己的 route 決定 |
| 資料外流 | `origin_conversation_id` 僅稽核；brief 由 orchestrator 重寫（不得貼使用者原文）；artifact 需明確 grant |
| 確認後竄改 | confirm 凍結 `confirmation_digest`；apply/worker 重算 `execution_digest` 比對，不符 → `A2A_TASK_STALE` |
| confirm 後 profile/policy 改變（放大或縮小權限） | confirmation/execution 含 sender+recipient route/policy/role context digest；claim 與每個 side effect 前重算比對，任一改變 → `A2A_TASK_STALE`（零讀取／零 provider／零 mutation） |
| recipient route 未固定（claim 才解析） | confirm 前寫入 `recipient_route_fingerprint`（NOT NULL）、`recipient_policy_digest`、`recipient_role_execution_context_digest`、`recipient_profile_id/revision` |
| 換人 apply／換 grantor | 操作者必須＝`confirmed_by`＝`grantor_principal`；不同 → 403 `A2A_GRANTOR_MISMATCH`／`CONFIRMATION_ACTOR_MISMATCH`，需重新確認 |
| proposal apply 但 durable job 未完 | task 進 `waiting_job`（`pending_job_id`），job committed 才 `completed`；失敗/reconcile 各自對應（§7.4） |
| max_calls 欄位不存在或併發超額 | `a2a_tasks.max_calls` 實欄 + 同交易 CAS counter + journal started；`calls_started < max_calls` 可執行 |
| 付費副作用 | 未確認不得執行；付費呼叫走 call journal + `needs_reconcile` |
| orchestrator 作 sender 需要讀 artifact | sender 不需讀；以 grantor 授權；orchestrator 無全域讀權（§8.5） |
| 跨專案 grant 與 writeTarget 混淆 | `source_scope` / `write_target` / ref scope 分開；writeTarget 不隨 grant 跨（§8.5） |
| recipient proposal 無 task 關聯 | `bot_proposals.a2a_task_id` + task `pending_proposal_id`；waiting_approval 非終態（§7.4） |
| output artifact 偽標 human grant | `direction` + CHECK；output = `recipient_scope`，不自動分享（§7.4b） |

---
## 9. 權限與安全（Router 仍是唯一 policy engine）

### 9.1 最終能力計算

```text
final_tools     = Layer0.allowedTools ∩ bot.capabilities.tools ∩ profile.tools
                − Layer2 deny（含無條件 bot rules）∩ effective Pi base gate
final_proposals = Layer0.allowedProposalKinds ∩ bot.capabilities.proposal_kinds ∩ profile.proposal_kinds
                − Layer2 deny（含無條件 bot rules）∩ effective Pi base gate
advisory_only   = final_proposals.length === 0
```

- **Layer 0（`shared/harness-scope.ts`）**：擴充為 bot-aware（`botId` 進入 input、`scopeKey`、`buildContextKeyMaterial`）。Layer 0 的能力矩陣**不因 bot 放寬**；唯一新增的是 §5.5 的 `actor_class = orchestrator` 政策列。
- **Layer 1（profile）**：profile 必須在 bot 的 `profiles[]` 內；pin 只是選擇意圖，失效回 `PROFILE_NOT_ALLOWED`（不靜默 fallback）。
- **Layer 2**：profile 宣告的 rules **加上** §5.3 的六條無條件 bot rules；deny 優先；不得用 YAML 內程式碼。
- **Layer 3**：維持線性 TaskPlan preview，不新增 `/plan/execute`。

### 9.2 Route fingerprint 必須涵蓋 bot、role execution context 與 policy

`assistant-harness-router.ts` 的 `fingerprintMaterial`（現為 `assistant-harness-route-v1`）新增：

```ts
bot: {
  id, effective_bot_digest,
  resolved_model_digest: { chat, execute, review, a2a_summary },  // §4.1；unavailable 以 reason_code + digest 納入
  project_config_digest,
  role_execution_context_digest,     // §4.1：role profile/overlay/hard boundaries/output rules/skills 內容（依 purpose）
  policy_digest,                     // §4.1：harness revision、Layer2 rules、brand policy、Pi base、tool manifest
  profile_id, profile_revision,      // Layer 1 選中 profile 與其修訂
  capabilities_digest,               // 最終 capabilities（無序 set 排序後 hash）
}
```

- 這些是**已解析後**的 digest（含專案覆寫、thinking/max_tokens、role profile/overlay、policy registry）；router 必須呼叫 `resolveBotModel()` 與 policy/role context resolver，不得自行讀設定檔。
- **任何** route 元件改變（profile revision、Layer 2 rule、brand policy、Pi base gate、role overlay、hard boundary、output rule、skill 內容）→ `route_fingerprint` 改變；綁定其 fingerprint 的 proposal/task/job 一律 stale。
- 內部 fingerprint domain version 升級（例：`bot-harness-route-v1`）；與對外 API 的 `scopeVersion` 分開版本化（§12.1）——舊 v2 client 不會因此 400。

### 9.3 Server 唯一權威（不變）

- 前端只送 canonical scope inputs + `botId` + 選擇意圖；route、權限、工具、plan 驗證一律 server 重解析。
- proposal / task / job 必須綁 `effective_bot_digest` + `profile_id` + `profile_revision` + `route_fingerprint` + `source_scope` + `write_target` + target asset version/hash；apply 與每一步執行都重驗。
- 未知 tool / module / skill / capability 一律 fail closed。
- Legacy v1 mutation 不得保留繞過 Router 的路徑（維持 `LEGACY_PROPOSAL_NOT_ISSUED`）。

### 9.4 稽核

`bot_audit_log`（append-only）至少記錄：`route_resolved`、`model_resolved`（bot/purpose/provider/model/`model_source`/`resolved_model_digest`）、`proposal_issued`、`proposal_confirmed`、`proposal_applied`、`a2a_dispatched`、`a2a_confirmed`、`a2a_claimed`、`a2a_waiting_approval`、`a2a_task_completed`、`denied`、`paid_call`、`reconcile_marked`、`reconciled`。每筆帶 `tenant_id` / `bot_id` / `effective_bot_digest` / `resolved_model_digest` / `project_config_digest` / `role_execution_context_digest` / `policy_digest` / `scope_key` / `route_fingerprint` / `decision` / `reason_code`。

```sql
CREATE TABLE IF NOT EXISTS bot_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  bot_id TEXT,
  effective_bot_digest TEXT,
  resolved_model_digest TEXT,
  project_config_digest TEXT,
  role_execution_context_digest TEXT,
  policy_digest TEXT,
  actor_type TEXT NOT NULL,          -- user | bot | executor | system
  actor_id TEXT,
  action TEXT NOT NULL,
  scope_key TEXT,
  route_fingerprint TEXT,
  decision TEXT NOT NULL,            -- allow | deny
  reason_code TEXT,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_bot_audit_bot ON bot_audit_log(tenant_id, bot_id, at);
```

---
## 10. 成本、用量與預算（P0-7）

### 10.1 未知成本全鏈路保持 NULL；已知成本不得被降級（必須點名修改現有 writer）

- **`CatalogDb.recordUsage()` 現況是 `entry.estimated_usd ?? 0`（`core/db/catalog-db.ts`）——必須改**：
  - DTO 改為 `estimated_usd?: number | null`；
  - SQL 直接寫入 `null`（**不得** `?? 0`）；
  - 舊資料已寫入的 `0` 不得擅自改標為未知。
- `recordAssetJobCall()` 已有 `costKnown` + `NULL` 語意，維持並擴充 bot/actor 欄位。
- **已知成本保存**：provider 已回傳 usage/pricing、或 job 已有 `costKnown=true` 時，「後處理失敗（JSON parse、handler 丟例外、commit 失敗）」仍必須寫入**已知** `estimated_usd` 且 `cost_unknown=0`；只有無法確定成本（回應損毀無 usage、請求從未送出、provider 無計價）才寫 `NULL + cost_unknown=1`。不得把已知成本一律改成 unknown。

### 10.2 逐呼叫 usage 與歸屬維度（非角色／executor 也合法）

每一次模型／adapter 呼叫各寫一筆（`bot_call_journal` + `usage_ledger`）：

| 欄位 | 說明 |
|---|---|
| `actor_type` / `actor_id`（**主歸屬**） | `bot` / `executor` / `orchestrator` / `system`；`actor_id` 為 bot_id、executor 名稱或 `orchestrator` |
| `bot_id` / `bot_revision` / `effective_bot_digest` | 僅 bot actor 有值；executor/system 為 NULL（不得填假 digest） |
| `resolved_model_digest` / `project_config_digest` | 有模型解析時保存（§4.1） |
| `role_execution_context_digest` / `policy_digest` | bot actor 必填；executor/system 有 role/policy context 才填，否則 NULL（不得填假 digest；§4.1、§7.5） |
| `purpose` / `model_source` / `provider` / `model` | 與 `ResolvedBotModel` 一致；executor 無 bot 解析時 `model_source='executor_alias'` |
| `conversation_id` / `proposal_id` / `a2a_task_id` / `attempt_id` / `call_index` / `journal_id` | 追到單一呼叫並與 journal 對帳 |
| `input_tokens` / `cached_tokens` / `output_tokens` / `media_units` | 原始量 |
| `estimated_usd`（nullable）+ `cost_unknown` | 未知保持 NULL；已知不得被降級 |
| `role_id`（**相容 projection**） | NOT NULL 約束維持（舊表無法 cheap ALTER）；明確映射：role bot → `role_ref`；workspace-assistant → `workspace-assistant`；orchestrator → `orchestrator`；executor → `executor:<name>`（既有 `'image-adapter'` 保留原值）。**role_id 不再是歸屬權威**，查詢與彙總一律以 `actor_type/actor_id` 為主 |

- `usage_ledger` 新增 `journal_id TEXT` + `UNIQUE(journal_id)`（journal-backed 呼叫一對一；非 journal 舊路徑可 NULL，去重靠 journal 端 UNIQUE）。
- `usage_ledger` 同時新增 `role_execution_context_digest TEXT`、`policy_digest TEXT`；由 `recordUsage()` / `recordAssetJobCall()` 與 journal 同交易寫入，值必須與對應 journal 列一致（§7.5 規則 7、§7.6）。新建/重建 `usage_ledger` 時套用與 `bot_call_journal` 相同的 actor-based CHECK（bot/orchestrator 兩欄 NOT NULL）；既有表以同交易 writer invariant + §13 D23 測試強制。
- `summarizeUsage()` 新增 `byActor` / `byBot` / `byPurpose`；`byRole` 保留為 projection。

### 10.3 聚合規則（不得把 NULL 當 0 加總）

- `bot_messages` 的 token/成本欄位是**該則訊息所有呼叫的聚合**。
- **任一必要呼叫成本未知 → 聚合 `estimated_usd = NULL` 且 `cost_unknown = 1`**（不得加總已知部分後偽裝成完整成本）。
- 全部呼叫成本已知 → 一律加總並 `cost_unknown = 0`；不得因其中一筆後處理曾失敗就丟棄其已知成本。
- `GET /api/bots/:botId/usage` 必須回傳 `cost_unknown_entries` 與 `cost_unknown` 旗標；UI 不得顯示 0。

### 10.4 預算語義（每種上限分開定義，不互相冒充）

| 上限 | 語義 | 保證 |
|---|---|---|
| 單次 run `max_turns` | 同一 run 的回合數 | **硬上限**（serialized loop 計數） |
| a2a task `budget.max_calls` | 該 task 的模型呼叫次數 | **硬上限**：confirm 時由已驗證 budget 寫入 `a2a_tasks.max_calls`（實欄，CHECK ≥1）；每次呼叫前**同一短交易**內 CAS `UPDATE a2a_tasks SET calls_started = calls_started + 1 WHERE task_id=? AND status='running' AND fence_token=? AND calls_started < max_calls` + 插入 journal `started`；`changes===0` → `BUDGET_EXCEEDED`／stale fence，零呼叫。**bot 層沒有跨 task 的 `max_calls`**（v1 不宣稱） |
| bot `budget.max_cost_usd_per_day` | 當日成本 | **best-effort**：呼叫前檢查「當日已記錄成本 + 本次預估 ≤ 上限」；無並發安全 reservation，UI/API 不得宣稱「絕不超過」 |
| hard cost cap | 跨並發嚴格成本上限 | **不在 v1**（D11 另案：cost reservation/settlement） |

規則：

1. 超限 → `BUDGET_EXCEEDED`（零呼叫）。
2. 成本**未知**且需要事前保證（例：付費生成）→ **fail closed**（沿用 asset job `reconfirmation_required`）。
3. 若業主要 hard cost cap（D11），需另做 reservation/settlement 設計，不在 v1。

### 10.5 Asset job 同一交易

`recordAssetJobCall()` 必須在**同一交易**寫齊：`asset_job_usage` + `usage_ledger`（含 bot/actor/purpose、`journal_id`、`role_execution_context_digest`、`policy_digest`）+ `bot_call_journal`（含同兩個 digest）+ job 成本欄位（沿用既有單一交易結構，擴充欄位）；任一寫入失敗 → job 進 `needs_reconcile`。

---
## 11. UI / UX（P1-5）

### 11.1 主流程只顯示「人話」，工程細節收進「進階診斷」

| 主流程（預設顯示） | 進階診斷（收合，需展開） |
|---|---|
| bot 白話身份（例：文案設計）、一句話職責 | `bot_id`、`bot_revision`、`effective_bot_digest` |
| **當前 purpose 的有效模型**（例：對話用「Haiku 級快速模型」，顯示名來自 model catalog）與 `model_source`（例：此 bot 的對話覆寫／此專案覆寫） | provider/model id 原文、`resolved_model_digest`、route fingerprint、profile id/revision |
| 目前 scope「能做什麼」（白話：改寫文案）／「不能做什麼」＋原因 | proposal kind id（`update_s4_copy`）、tool id、denied reason code |
| 缺什麼（例：需先選寫入專案／此 bot 尚未設定模型） | 錯誤碼、`idempotency_digest` / `execution_digest`（含 execution binding）、lease/attempt |
| 是否需要你確認 | a2a task_id、hop、visited bots |

`AssistantRouteBar` 改為「此 bot 的工作模式」；raw 值只出現在展開後的診斷區。SSOT §9.5「主流程不顯示 sha256／環境變數／能力矩陣」的精神必須維持。

### 11.2 模型只有一個寫入面

- **Phase 2 cutover 後**：role bot 的模型只在 Team（bot store）設定：`PUT /api/bots/:botId`。**Phase 1 pre-cutover**：role bot 模型仍由舊 Team role profile 設定，成功後自動重建 derived projection；直接寫 bot Role 模型回 `BOT_CUTOVER_REQUIRED`（§4.3、§12.5）。
- **workspace composer（`AssistantModelSelect`）只管理 `workspace-assistant`**（Phase 1 寫舊 `assistant_model` 再投影）；其他 bot 的 composer 顯示「模型由 Team 設定」並提供跳轉，**不**提供第二個寫入面。
- 供應商刪除／模型停用時，`ModelProviderCenter` / provider API 必須檢查**所有 bot（primary + purpose_overrides）與專案覆寫（`role_bindings` / `stage_models` / `checker_stage_models`）**的引用（server 強制，不靠 UI）：供應商仍有引用 → 409 `PROVIDER_IN_USE` 阻擋刪除；模型被停用 → 引用它的 bot/purpose 解析為 `unavailable(MODEL_DISABLED)`，不讓 registry 整份失敗（§3.6、§4.4）

### 11.3 能力卡必須來自 final route

- `GET /api/bots?tenant=&brand=&campaignId=` 回的是**宣告能力（declared）+ 各 purpose 的可用性**（靜態）。
- **選中 bot 的能力卡**必須來自「該 bot + 目前 scope」的 **final route**：新增 `GET /api/bots/:botId/capabilities?<canonical scope inputs>`（或由 chat/context 回應攜帶），回傳 `allowed_tools` / `allowed_proposal_kinds` / `denied` / `warnings` / `advisory_only`。
- 兩者不得混用：roster 顯示「這個 bot 通常能做什麼」，能力卡顯示「現在這個 scope 能做什麼」。
- 顯示專案 execute/review 覆寫時，必須標示「**此專案覆寫**」與 `model_source`；**chat 畫面不得**把 role 的 execute 模型顯示成當前對話模型。

### 11.4 Snapshot / DTO：新 bot API 用新 DTO；legacy v2 保留舊欄位 projection

**新 bot API（`/api/bots/*`，`botApiVersion: 1`）**回傳：

```ts
bot: { id, display_name, kind, bot_revision, effective_bot_digest }
models: {
  chat:    BotModelResolutionView,          // { available:true, model:{...resolved} } | { available:false, reason_code, ... }
  execute: BotModelResolutionView | null,   // 目前 scope 若無 role/stage 則 null
  review:  BotModelResolutionView | null
}
responder_mode: "model" | "offline_rules"
```

**Legacy `/api/harness/v2/*`（P1-3：必須真正相容）**：

- 回應**保留**舊必填欄位：`scopeVersion: 2`、`HarnessScopeV2`（舊 `scopeKey` 格式）、`assistant_model`、`role_execution_model`、`warnings`，以及其他既有 client 讀取的欄位（以現行未修改 UI/DTO fixture 逐一比對，§13 H1）。
- 新 `bot` / `models` 只能**選填 additive**，舊 UI 不讀也能運作。
- server 內部同時算 v3 bot-aware scope，回傳前做 **v3→v2 projection**（§12.1）：`assistant_model` 來自 `workspace-assistant` chat 解析；`role_execution_model` 依 scope 的 role/stage 取自對應 role bot 的 execute/review 解析；`warnings` 合併 bot rule warnings。
- `responder_mode` 在 legacy 回應同樣據實；offline 時 `assistant_model` 填名義設定值但 UI 必須顯示「未呼叫模型」。

UI 必須據此顯示「目前是離線規則回覆，未呼叫模型」（§4.5）。

### 11.5 pane 檢視：第一版不做（維持原決定）

- herdr pane 是 transport；把 pane 內容拉進對話會讓 untrusted 終端輸出變成對話來源。
- 若未來要做，界線：唯讀、標 provenance、untrusted 呈現、**不得**作為授權或提案依據、不寫入 `bot_messages`、不因 ephemeral pane id 變更而使 bot proposal stale。

### 11.6 其他

- 切 bot / 頁面 / 角色 / mode / asset 時，清除舊 pin、舊提案卡、舊 attachments（維持 Stage 3 隔離紀律）。
- 手機版：bot 身份 + 目前能做/不能做必須在窄螢幕可讀（沿用現有 drawer 設計）。
- 錯誤訊息一律可行動的繁體中文（不得只顯示代碼）。

---
## 12. 遷移計畫、版本策略與回滾（P1-2 / P1-3）

### 12.1 兩個版本軸與 legacy v3→v2 projection（必須分開）

| 版本軸 | 現況 | 目標 | 影響 |
|---|---|---|---|
| **對外 API DTO 版本** | `scopeVersion: 2`（`requireScopeVersion()` 只接受字面 2；`shared/types.ts` 與 `HarnessChatRail.tsx` 寫死 2） | legacy `/api/harness/v2/*` 維持字面 2 **與全部舊回應欄位**；新 `/api/bots/*` 用 `botApiVersion: 1` | 舊 client 不 400，也不因欄位消失而壞 |
| **內部 scopeKey / fingerprint domain version** | `HARNESS_SCOPE_VERSION = 2`、`assistant-harness-route-v1` | bot-aware scopeKey（`HARNESS_SCOPE_VERSION = 3`）與 `bot-harness-route-v1` fingerprint | 只影響 server 內部比對；舊提案會 stale（預期） |

**Legacy 映射是固定、文件化的相容合約**：

- `/api/harness/v2/context|chat|apply` 以 `actor_class = legacy_workspace` 執行（§5.1(6)），固定映射 `workspace-assistant`；可在舊 role page scope（team/verify/campaign）延續原 Router 能力，**不建立**新 per-bot conversation、不寫 `bot_messages`。
- **v3→v2 projection 規則（明確）**：
  1. 內部算 bot-aware scopeKey v3；回應寫回 legacy `scopeKey` v2 格式，並在 server 端保存 `internal_scope_key`。
  2. 後續 legacy chat/apply 帶回 v2 scopeKey → server 用 canonical scope inputs 重算 v3；不得只比對字串字面。scope 與重算不一致 → `SCOPE_MISMATCH`（維持現有）。
  3. `assistant_model` ← `resolveBotModel(tenant, "workspace-assistant", "chat")`；`role_execution_model` ← 依 scope 的 role/stage 從對應 role bot 的 `execute`/`review` 解析（unavailable 時 legacy 欄位保留設定投影 + 新增 warning，實際執行 fail closed）。
  4. `update_assistant_model` / `update_role_model_binding` 舊 proposal → 只投影到 bot store，不可雙寫（§4.3）。
- 回應明確標示實際 bot（additive `bot:{ id: "workspace-assistant", ... }`）。
- `workspace-assistant` 缺有效 binding → **仍然 fail closed**（`BOT_MODEL_NOT_CONFIGURED`），不得改用 role 模型或 alias。
- 新 bot API 缺 `botId` → 400（**不猜測**）。

### 12.2 切換（cutover）與回滾規則

| 階段 | 允許的回滾方式 | 禁止 |
|---|---|---|
| **cutover 前**（模型權威尚未切換） | feature flag `MANGO_BOT_ROUTER=0` 回到舊路徑 | — |
| **cutover 後** | **不得**用 flag 讀回舊 `assistant_model` / role YAML。回滾必須：① 停寫（disable 寫入端點）② 從**備份**明確恢復舊設定 ③ 驗證 ④ 記錄稽核 | 任何「flag off 就靜默用舊模型」的行為 |

- cutover 後**舊 API 仍讀 bot store**（單一真相），不得為了相容而保留第二份可寫模型來源。
- 反向遷移（bot → 舊 role YAML）必須是**顯式、可稽核的一次性操作**，且需先確認沒有 in-flight 付費 job。

### 12.3 切換前的 drain / cutoff / in-flight jobs

1. 舊路徑 `pendingProposals` 是 in-process Map → cutover 前公告 cutoff；cutoff 後停止核發舊路徑提案，回 409 **`LEGACY_CUTOFF`**（不再用 `PROPOSAL_NOT_FOUND`，避免誤導）。
2. 多 process 部署：逐 process 滾動，每個 process 確認不再持有舊提案。
3. **In-flight asset jobs（安全優先；P1-4：不得繞過每步 route 重驗）**：

| job 狀態 | cutover 處理 |
|---|---|
| `planned` / `staged` / `generating` / `generated` / `qa`（所有非終態） | 一律先標 `needs_reconcile`；**任何非終態 job 不得自動沿舊 fingerprint domain 繼續**（現行 `asset-version-jobs.ts` 的 `refreshRouteBinding` 每步重驗是硬規則，不得為 cutover 繞過） |
| 人工對帳後恢復 | 必須以**當前** route、`effective_bot_digest`、`resolved_model_digest`、`project_config_digest`、`source_scope` / `write_target`、成本與人確認**重新驗證**；已有輸出是否可 QA/commit 依此判定 |
| 需要新付費／模型呼叫 | 重新確認或另建 job（新 idempotency key）；未知舊付費結果不自動重扣 |
| `committed` / `quarantined` / `failed` / `cancelled` | 不變（終態） |

   若業主堅持保留舊 domain 完成 QA/commit，必須另提完整 versioned resolver 設計（權限不變證明 + QA 模型契約 + route 重驗與舊 domain 的對應），不得用一句「不重新解析」略過。
4. 舊 DB fixture 保留，並新增「加欄／建 index 順序」測試（沿用 `migrateStage4AColumns` 教訓）。

### 12.4 Phase 0：決策與 SSOT（不改程式）

- 業主拍板 §14 的 **D1–D12 全部**（v3 補列 D12）。
- **Gate：D10（專案 execute/review 覆寫政策）、D11（預算 hard cap 語義）、D12（`bot_revisions` 去留）未正式拍板前，不得執行任何 cutover（Phase 2 及之後）**；D12 不得因文件有建議而默認生效。
- Phase 1 的 additive（不切換權威）工作可在 D10/D11/D12 仍開放時先做（設計對三者的選項都可切換），但涉及專案覆寫解析、預算硬上限、revision 表的 acceptance 必須等拍板後才驗收。
- 修訂 `docs/CONSTITUTION-SSOT.md`：§9（模型權威改為 bot + purpose precedence + 專案覆寫承認）、§10.5（`role_bindings` 納入 precedence 與 digest）、§11（Router 多吃 `bot_id`、bot 無條件規則、conversation/a2a 邊界）；**必須寫明過渡期（Phase 1）單一權威＝舊 role YAML／assistant_model，bot store 只是 derived read-only projection（§4.3、§12.5），Phase 2 才切換**。
- 修訂 `docs/HARNESS-ROUTER-ARCHITECTURE.md`：強制 bot rules、dispatch control command、effective/resolved digest、durable worker / approval / artifact grant（§8.5 三主體）。
- SSOT 必須同時寫明「過渡期現狀權威」與「目標權威」；bot 未上線前不得把現狀文件改成已切換。
- Acceptance：D1–D12 全部有業主正式結論；文件無第二份 bot 定義；從屬規格與 SSOT 一致；SSOT 明確包含 Phase 1 pre-cutover 寫入/投影規則。

### 12.5 Phase 1：Bot Registry + Model + Conversation（pre-cutover：舊權威 + derived read-only projection）

- **單一寫入權威（v4 明確）**：Phase 1 執行權威仍是舊 role YAML（含 tenant role override）與全域 `assistant_model`；bot store 只是 **derived read-only projection**（§4.3）。舊 headless / responder 行為完全不變，避免「使用者改了 bot 但舊執行仍讀舊 YAML」。
- 每次舊寫入（Team role patch、composer、`POST /api/roles`、custom provisioning）成功後，同步重建對應 bot projection 並在**每次寫入**驗證一致性（不是只在 migration 跑一次）。
- **多檔 projection 的兩階段寫入（v5）**：① 先備份目標舊檔（內容 + 原 sha256）；② 舊權威檔以 temp-file + atomic rename 寫入；③ 以新舊權威重算投影並以 temp-file + atomic rename 寫入 projection；④ 讀回驗證一致後清 backup。**第③或④步失敗** → 以 backup 還原舊權威檔（atomic rename）並回 500 `PROJECTION_WRITE_FAILED`；不得留下「舊檔已改、projection 仍舊」或半寫檔。還原失敗或程序中斷 → 該 tenant/bot 標 `projection_state='pending_rebuild'`（不是可執行假設定），下次啟動或重跑 provisioning 必須先重建並驗證才移除標記。備份不得含憑證（bot/role 檔本設計不含金鑰）。
- Phase 1 API：`GET /api/bots`、read-only snapshot/models/usage、conversations CRUD、`/chat`（`bot_chat_requests` 狀態機）、`/capabilities`；`PUT /api/bots/:botId` 對 `kind=role` 模型欄位 → 409 `BOT_CUTOVER_REQUIRED`；`PUT /api/bots/:botId/model` 的 `workspace-assistant` 只寫舊 `assistant_model` 再投影；`orchestrator` 例外可直接經 model-only 設定（無舊執行）。
- Registry：`registry/bots/*`（13 內建 + orchestrator + workspace-assistant；tenant custom 由 §12.9 provisioning 投影）、tenant override 載入器、`requireBotId()`（grammar + percent-decoding + injective `safe_dir`，§2.5）、strict binding validator、`bot-model.ts`（discriminated result 與兩個模型 digest）。
- DB：`bot_revisions`、`bot_conversations`、`bot_chat_requests`、`bot_messages`、`bot_proposals`、`bot_call_journal`、`bot_audit_log` + `migrateBotColumns()`（`usage_ledger` 加 actor/journal_id、`asset_jobs` / `asset_versions` 加欄位）+ `recordUsage()` 的 `?? 0` 修正。
- 一次性遷移腳本（**seed projection，逐 tenant 列舉，不是只做全域 13**）：
  1. 全域 13 內建 role：projection primary ← role profile `model_binding`。
  2. **每個 tenant**：讀該 tenant `overrides/roles/<ref>/profile.override.yaml` 的 effective `model_binding` → 投影該 tenant `role:<ref>`。
  3. **每個 tenant 的 custom role**：以其 role profile 現有 `model_binding` 投影（必填 binding 不得遺失，§12.9）。
  4. 每個 tenant 的 `assistant_model` → `workspace-assistant` 投影；orchestrator 留 unconfigured。
  5. 專案 `role_bindings` / `stage_models` / `checker_stage_models` **不投影**（仍為專案覆寫，§4.2）。
  6. 產 inventory 報告（tenant × bot × purpose × source），逐 tenant 保存。
  7. **驗證**：切換前後每個 tenant 每個 role 的 effective execute/review 模型逐一相同；不一致即中止。
- Acceptance：
  - 13 內建 role bot primary 與 role `model_binding` 逐一相同（`tests/role-model-binding.test.ts` 全綠）。
  - **Phase 1 寫入矩陣**：舊 Team 改 copywriter 模型後，舊 maker/checker 與新 bot resolver 立即看到同一有效值；直接 `PUT /api/bots/:botId` 改 role 模型 → 409 `BOT_CUTOVER_REQUIRED`；composer 寫 workspace 後舊 assistant 與 projection 一致；orchestrator model-only 可用；custom 建立帶 binding 並投影。
  - 多檔 projection 寫入失敗與中斷可還原／標 `pending_rebuild`，不產生半寫或混合狀態（§13 I12）。
  - 兩個 tenant 對同一 role 有不同 override → 各自投影保持各自原值。
  - `asset-indexer` 等 executor 不需 bot binding 仍可執行（既有測試全綠）。
  - Layer 1 quarantine / Layer 2 runtime unavailable 分開（§3.6）；`effective_bot_digest` 只含安全欄位（description-only 不變，§3.4、§13 A12）。
  - 對話固定 scope、server-only history、跨 bot/tenant 讀取 404/409；同 request user/assistant/tool 多則不撞鍵。
  - 未知成本寫入 NULL（新測試覆蓋一般 writer）。
- 風險：projection 與舊權威漂移。緩解：投影只在舊寫入交易內重建並每次驗證；禁止 Phase 1 直接寫 role bot 模型。Rollback：移除 `registry/bots/` 與新端點（projection 可重建），舊路徑未動。

### 12.6 Phase 2：Router / Responder / Headless 接 bot（cutover）

- `shared/harness-scope.ts`：bot-aware scopeKey（`HARNESS_SCOPE_VERSION = 3`）與 contextKey 材料加 bot digest。
- `assistant-harness-router.ts`：bot 維度 fingerprint（`bot-harness-route-v1`）、六條無條件 bot rules、profile ⊆ `bot.profiles`。
- `harness-responder.ts`：`resolveBotModel(..., "chat")`。
- `state-machine.ts` / **`task-runner.ts`（checker 不得沿用 maker）** / video / eval：`resolveBotModel(..., "execute"|"review")`，並承認專案 `stage_models` / `role_bindings` / `checker_stage_models`。
- `harness-v2-routes.ts`：context/chat/apply 改為 bot-aware（legacy 映射 `workspace-assistant`）、提案落地 `bot_proposals`、舊寫入面委託 bot store。
- **停止 projection 並切換單一權威**：cutover 起 bot store 為唯一可寫／可讀權威；舊 role YAML / `assistant_model` 轉唯讀備份（§4.3）；`BOT_CUTOVER_REQUIRED` 解除；Phase 1 的投影一致性檢查在切換前後各跑一次並保存報告。
- 依 §12.3 執行 drain 與 in-flight job 處理。
- Acceptance：
  - 兩個 bot 的 chat/execute/review 各自不同模型，**且** snapshot / vision gate / prompt / route digest / usage 全部同一個 `ResolvedBotModel`（測試斷言）。
  - 舊 v2 client 不因 fingerprint 升級而 400；新 bot API 缺 `botId` → 400。
  - 覆蓋 `stage > project role_binding > bot purpose > primary` 每一層；無效 override 零 provider 呼叫。
  - cutover 後 flag off **不會**讀舊模型（測試：移除 bot binding → 舊 API 也回 `BOT_MODEL_NOT_CONFIGURED`）。
  - cutover 前後無 drift：切換前最後一份 projection 與舊權威一致；切換後舊 YAML 不再被任何執行路徑讀取。
- 風險：切換期間模型漂移。**緩解**：drain + in-flight job 矩陣 + 一次性清理舊提案。**Rollback**：僅在 cutover 前可用 flag；cutover 後走 §12.2 的顯式反向遷移。

### 12.7 Phase 3：A2A + Orchestrator（第二批，flag `MANGO_A2A=1`）

- `a2a_tasks` / `a2a_messages` / `a2a_artifacts`（**無 `visibility`**）+ broker/worker（server 內部）+ `dispatch_a2a_task` proposal 契約（§8.3）+ orchestrator singleton（初始 unconfigured；UI 引導經 `PUT /api/bots/orchestrator/model` 設定，§5.2）。
- Acceptance：§8.6 的每個攻擊向量都對應錯誤碼且**零副作用**；recipient final route 與 sender 無關；未確認不得 claim/執行/讀 artifact/付費；確認後改任何欄位 → `A2A_TASK_STALE`；grantor 在 confirm 固定且 apply 操作者必須相符；apply 啟動 durable job 時 task 進 `waiting_job`，job committed 才 completed。
- 風險：a2a 成為新越權面。**緩解**：flag 預設關閉、`auto_reply=false`、跨 tenant 全禁、orchestrator 無 mutation。**Rollback**：關 flag（不註冊端點），資料表保留。

### 12.8 Phase 4：UI

- BotRail → bot roster（白話身份 / 有效模型 + source / 能做不能做 / 缺什麼）；右側 rail → per-bot 對話（server-only history）；orchestrator console（只讀 + 確認/拒絕/取消）；審批佇列；進階診斷收合。
- Acceptance：Playwright 對照 API（兩 bot、chat/execute/review、專案覆寫、無 writeTarget、無 vision、模型缺失、offline）；主畫面無 fingerprint/sha/raw kind；窄螢幕可讀。
- 風險：UI 破壞既有 scope readiness。**緩解**：先改純函式（`harnessRail.ts`）並補單元測試。**Rollback**：UI feature flag 回到 v2 端點。

### 12.9 Custom bot 生命週期、tombstone 與 orchestrator 設定（P1-2）

- **建立**：tenant custom role 沿用 `POST /api/roles`——現行 API **必填 `model_binding`**（`ui/api/team-routes.ts`）。**Phase 1 pre-cutover**：role profile 是權威，provisioning 寫 role profile 後同步重建 derived bot projection（binding 原封不動，不丟棄）；**Phase 2 cutover 後**：bot store 是權威，provisioning 寫 bot config。流程：① 驗 strict binding → ② 寫 role profile → ③ 重建／寫 bot 投影或 config；每步以 `role_ref` 冪等可重跑。若③失敗：loader 為該 role 合成 quarantine bot（`available=false, reason=PROVISIONING_INCOMPLETE`），重跑 provisioning 補寫即可。
- **更新**：Phase 1 經舊 `POST/PATCH /api/roles` 寫 role profile 並自動投影（直接 `PUT /api/bots/:botId` 改 role 模型 → `BOT_CUTOVER_REQUIRED`）；Phase 2 走 `PUT /api/bots/:botId`（override，樂觀鎖），role patch 委託同一入口（§4.3）。
- **停用**：`status=disabled`（既有 conversation/task/proposal 保留、可查；新請求 `BOT_DISABLED`）。
- **刪除（tombstone）**：`status` 正式納入 schema enum（§3.2）：`active | disabled | deleted`。role 刪除時在同一 provisioning 操作把 bot 轉 `deleted`，並在 `bot_revisions` 寫最後一份 sanitized snapshot（含 role_ref、display_name、model、capabilities）。`deleted` bot：豁免 role 存在檢查（§3.3 invariant 2），**永不執行**（任何 chat/proposal/a2a 回 `BOT_UNAVAILABLE`），歷史 conversation/task/proposal/audit 全部保留可稽核，不影響其他 bot。
- **orchestrator 設定**：`PUT /api/bots/orchestrator/model`（§4.3/§5.2）寫 `model_binding`/`purpose_overrides`；未設定前 `available=false, BOT_MODEL_NOT_CONFIGURED`，UI 引導設定；不可改權限/能力。
- **損壞隔離**：單一 bot Layer 1 錯誤 → 該 bot quarantine；runtime 問題（模型停用、缺金鑰）→ 僅該 bot/purpose unavailable；其他 bot 正常（§3.6）。

### 12.10 Phase 5：測試、UAT 與退場

- §13 全部案例綠（含 fault injection 與零副作用判準）；人工 UAT（業主以「能不能賣出去」視角，SSOT §8.4）。
- 舊端點退場（D8）：先完成 v2 DTO 相容、用量觀察、in-flight 遷移與 reverse recovery 驗證，**證明無 active client** 後才標記 `Deprecation` / `Sunset`；不得因相容層永久並存第二條執行真相。

---
## 13. 測試矩陣（攻擊 / 故障 / 遷移驗收；v5 已納入第四輪全部反例）

> 全部使用隔離 temp tenants + mock streamFn / mock complete / fault injection；**不得**呼叫真實付費 API（唯一例外是既有 `scripts/asset-provider-smoke.ts`，需業主明確同意且不進 CI）。
> **每個案例都必須有「零副作用」判準**（零 provider 呼叫 / 零 proposal / 零 DB 寫入 / 零 FS 寫入 / 零付費呼叫），不能只寫「回 4xx」。
> **SQL 層案例**除應用層測試外，另以 in-memory SQLite 直接執行 schema DDL 並插入反例資料。

### A. 模型權威、purpose precedence、digest 與 result type（P0-1 / P1-1，Phase 1–2）

| # | 案例 | 預期（含零副作用） | 手段 |
|---|---|---|---|
| A1 | 兩 bot 的 chat/execute/review 各用不同 binding | mock provider 斷言實際 provider/model；**同時斷言** snapshot、vision gate、prompt 顯示、route digest、usage 都是同一個 `ResolvedBotModel` | mock complete + mock provider |
| A2 | precedence 每一層（stage > project role_binding > bot purpose > primary） | 逐層命中；`model_source` 正確 | 參數化測試 |
| A3 | 選中層「已配置但無效」（語法錯誤／模型停用） | `available:false` 對應 reason；**零 provider 呼叫**；**不落到下一層** | — |
| A4 | override = `null`（明確清除） | 落到下一層 | — |
| A5 | 舊 Team / composer / proposal 寫入模型 | 只有一份有效值；role YAML 與 bot YAML **不得**同時可寫且都成功 | 寫入後重讀 + 斷言單一來源 |
| A6 | `task-runner` checker | **不得**沿用 maker 模型（回歸）；usage 歸屬 checker | `tests/role-model-binding.test.ts` 擴充 |
| A7 | orchestrator 未設定 binding；設定後 | 未設定：`available:false BOT_MODEL_NOT_CONFIGURED` + 零呼叫；經 `PUT /api/bots/orchestrator/model` 設定後可用；改其他欄位 403 | — |
| A8 | chat 不得讀專案 / stage / 全域模型 | 專案覆寫存在時 chat 仍用 bot 綁定 | — |
| A9 | virtual executor（`asset-indexer`） | 不需 bot binding 仍可執行；不得被當 bot 呼叫 | 既有測試 + 新斷言 |
| A10 | **同 bot、同 primary，專案 override 由 stage→role、模型 A→B、thinking/max_tokens 改變** | `resolved_model_digest` 每次都改變；舊 A2A 確認／proposal／job stale；`project_config_digest` 隨專案覆寫改變 | 參數化 |
| A11 | **unavailable 型別** | `available:false` 不需假 provider/model；執行路徑回對應錯誤、零呼叫；UI 可顯示 reason | 單元測試 |
| A12 | **只改 `description`／`display_name`** | `effective_bot_digest` 不變、`display_digest` 變；既有 proposal 不 stale | — |
| A13 | **無序 set 排序不變性** | `capabilities.tools` / `capabilities.proposal_kinds` / `a2a.*.allow` / `requested_tools` / `requested_proposal_kinds` 與 `ResolvedBotModel.capabilities` 依字典序排序去重；catalog 或陣列順序改變但集合相同 → digest 不變 | 單元測試 |
| A14 | **註解-only / description-only / display_name-only vs model/capability/policy 變更** | 前者 `effective_bot_digest` 不變、proposal 不 stale、`display_digest` 變；後者 digest 變且舊綁定 stale（§3.4、P1-2） | 參數化測試 |
| A15 | **保序欄位（prompt_modules / skills / profiles）** | 改變 `prompt_modules` 或 `skills` 順序 → `effective_bot_digest` 改變、舊 proposal/task stale；改變 `profiles` 順序（影響 Layer1 auto 選序）→ digest 改變；重複 id 由 registry validator 拒絕，不靠 digest dedup | 單元測試 |
| A16 | **role execution context digest** | 改 role profile 的 overlay / hard boundaries / output rules / role skills（含 skill 內容）→ `role_execution_context_digest`、`route_fingerprint`、`execution_binding_digest` 改變，舊 proposal/task/job stale；只改 display_name/description 不變；project `role_skills/stage_skills/stage_checker_skills` 改變只影響實際套用的 purpose（execute/review），chat 不隱式 union | 參數化 |

### B. bot ↔ role/scope 與無條件 bot 規則（P0-2，Phase 2）

| # | 案例 | 預期 | 手段 |
|---|---|---|---|
| B1 | `role:copywriter` bot + art-director roleIntent/stage | 409 `BOT_ROLE_SCOPE_MISMATCH`；**零 provider、零 proposal、零寫入** | — |
| B2 | tenant override 改 `kind=orchestrator` / 改 `role_ref` / 移除安全 prompt module | `INVALID_BOT_OVERRIDE`；**不得放寬** | — |
| B3 | profile 漏列 bot rules | 六條無條件規則仍生效 | property test |
| B4 | orchestrator 冒充：campaign/asset/config mutation、registry 自改、代他人 apply/claim | 全部 deny；只有經審批的 dispatch command 可用 | — |
| B5 | tenant 建立 / 覆寫 `orchestrator`（非 model-only 入口） | 403 `BOT_NOT_OVERRIDABLE` | — |
| B6 | final ⊆ Layer0 ∩ bot ∩ profile | property test 全綠 | — |
| B7 | **legacy workspace 在 team/verify/campaign 舊頁面** | 以 `actor_class=legacy_workspace` 可用；只用 `workspace-assistant` 模型；不建 bot conversation；回應明示 bot | 舊頁面 fixture |
| B8 | **新 bot API 的 workspace-assistant 在 team/verify/campaign** | 409 `BOT_ROLE_SCOPE_MISMATCH`（與 B7 各管各的） | — |

### C. Conversation 固定邊界與 history（P0-3，Phase 1）

| # | 案例 | 預期 | 手段 |
|---|---|---|---|
| C1 | 同 bot、campaign A 的 conversation 帶 campaign B scope 讀/chat | 409/404；**A 的歷史不得進入 B 的 mock prompt** | mock prompt 斷言 |
| C2 | client 送非空 `history`（新 bot API） | 400 `CLIENT_HISTORY_NOT_ALLOWED`；**完全不進入 prompt** | mock prompt 斷言 |
| C3 | tenant-scope conversation 試圖讀所有 campaign | 拒絕（tenant scope 不是 wildcard） | — |
| C4 | 改 conversation 的 scope 欄位 | 409 `CONVERSATION_SCOPE_IMMUTABLE` | — |
| C5 | 跨 bot / 跨 tenant 讀對話 | 統一 404（不洩漏存在性） | — |
| C6 | 每則訊息保存 canonical source/write scope 與 digests | `source_scope_json` / `write_target_json` / `effective_bot_digest` / `resolved_model_digest` / `project_config_digest` / `role_execution_context_digest` / `policy_digest` / `route_fingerprint` 存在且與 route 相符 | — |
| C7 | legacy v2 history | 不寫入 `bot_messages`、不與持久 conversation 合併 | — |
| C8 | **同 conversation 舊 digest 歷史訊息，bot description 改變後再 chat** | 不因歷史 digest 被鎖死；每則訊息各記當次 digest | — |
| C9 | **conversation 狀態行為** | `open` 可 chat；`archived` 唯讀、chat → 409 `CONVERSATION_ARCHIVED`；`deleted` 不進 prompt、不可新 chat、預設不列清單；狀態轉移非法即拒 | 狀態機測試 |

### D. A2A 單一核發路徑、grantor 與 worker（P0-4 / P0-2，Phase 3）

| # | 案例 | 預期 | 手段 |
|---|---|---|---|
| D1 | 直接 POST 建立 task | 端點不存在（v1）；未來存在也只能產生待確認 proposal | — |
| D2 | client 自稱 sender | `A2A_SENDER_NOT_AUTHORIZED`；**零 DB/FS/provider 副作用** | — |
| D3 | `confirm=false` / `requires_human_confirm=0` | 400 `A2A_CONFIRM_REQUIRED`（不得靜默改 true） | — |
| D4 | 未確認就 claim / 執行 / 讀 artifact / 付費 | 全部 deny；**零副作用** | — |
| D5 | client 冒充 recipient claim/settle/evidence | 端點不存在；server worker 只能用 task 指定的 recipient + 單次 lease | — |
| D6 | 確認後改 brief / artifact / model / grantor / scope / write_target / TTL / budget / recipient model digest | `A2A_TASK_STALE`，需重新確認 | 逐一參數化 |
| D7 | 三個入口各走一套確認 | 只有一條確認邏輯（同一 `confirmation_digest` 路徑，§7.1） | — |
| D8 | 偽造 / 過期 / 重放 task | `A2A_REPLAY`（同 key 異 `idempotency_digest` → `IDEMPOTENCY_CONFLICT`）/ `A2A_TASK_EXPIRED`；terminal replay 不因模型設定改變而重跑 | — |
| D9 | **queued 前 `to_bot_digest`、`to_resolved_model_digest`、grantor 欄位** | 全部 NOT NULL 且有值；缺任一不能建立 queued task | SQL 約束測試 |
| D10 | **recipient 產出 proposal → task waiting_approval** | `bot_proposals.a2a_task_id` 與 task `pending_proposal_id` 雙向一致；waiting_approval **不是終態** | — |
| D11 | **waiting_approval → proposal applied / rejected / expired / stale / cancelled** | applied 無 job → completed；applied 啟動 job → waiting_job（非直接 completed）；rejected → failed(RECIPIENT_PROPOSAL_REJECTED)；expired → failed(RECIPIENT_PROPOSAL_EXPIRED)；stale / cancelled 各自對應；非法轉移拒絕 | 狀態機測試 |
| D12 | **recipient 新建 output artifact** | `direction='output' + grant_source='recipient_scope'`；不自動分享給 sender/orchestrator；不能被標成 `human_confirmed`（CHECK） | SQL + 服務測試 |
| D13 | **A confirm、B apply** | 預設拒絕：403 `A2A_GRANTOR_MISMATCH`／`CONFIRMATION_ACTOR_MISMATCH`；若要允許，必須 B 重新看 preview 並重新確認（新 `confirmation_digest`、新 grantor），不得靜默換 grantor | — |
| D14 | **confirm 時 grantor 快照** | `grantor_principal = confirmed_by`、`grantor_scope_json`、`grantor_route_fingerprint`、`grantor_grant_count` 寫入 proposal；apply 複製到 task 同一快照；worker 只讀 task 快照 | SQL 約束測試 |
| D15 | **proposal apply 啟動 durable job → waiting_job** | 進 `waiting_job` + `pending_job_id`；job planned/running 時 task 不得 completed；committed → completed；failed/cancelled/needs_reconcile 各自對應 | 狀態機 + fault injection |
| D16 | **`output_contract.kind=proposal` 且 `max_items>1`** | 400 `A2A_OUTPUT_CONTRACT_UNSUPPORTED`；waiting_approval 期間第二個提案被拒；`max_items=1` 正常 | — |
| D17 | **`max_calls` SQL 與併發** | `a2a_tasks.max_calls` 實欄可執行 `calls_started < max_calls`；counter + journal `started` + fence CAS 同一交易；兩個 worker 併發不超額、不產生 counter 已加而 journal 未建的狀態 | in-memory SQLite + 併發測試 |
| D18 | **三種 digest 欄位與用途** | task 同時保存 `idempotency_digest`、`confirmation_digest`、`execution_digest`；web/worker 不得把任一當另一使用；`payload_digest` 不存在 | SQL + 服務測試 |
| D19 | **confirm 前固定完整 recipient snapshot** | proposal 建立/confirm 前已寫入 §8.3.1 `required_on_dispatch` 全部 8 欄：`to_bot_id`、`to_bot_digest`、`to_resolved_model_digest`、`recipient_route_fingerprint`、`recipient_policy_digest`、`recipient_role_execution_context_digest`、`recipient_profile_id`、`recipient_profile_revision`；dispatch CHECK 與 confirm validator 都要求全非 NULL；**逐一缺漏（含缺 `to_bot_digest` 或 `to_resolved_model_digest`）必須被 CHECK 拒絕**、不能 confirm/queued；apply 複製到 task 後 proposal/task 欄位逐一相同；preview 顯示 recipient 實際能力 | SQL 反例 + 服務測試 |
| D20 | **confirm 後權限放大／縮小皆 stale** | confirm 後改 recipient profile revision、Layer2/Pi/brand policy、role overlay/skill 內容：即使新 route 仍恰好允許原請求，也必須 `A2A_TASK_STALE`（零 artifact 讀取／零 provider／零 proposal／零 mutation） | 參數化 + fault injection |
| D21 | **每個 side effect 前重驗** | claim、artifact read、proposal issue、paid step 前各自重算雙方 route/policy/role context/execution_digest；中途改變 → stale 且該步零副作用 | fault injection |
| D22 | **A2A extension 完整欄位＋缺欄反例** | 讀取 §8.3.1 machine-readable schema，以 PRAGMA 對 task/proposal 欄位逐一機械對帳（含 sender/recipient bot digest、resolved model digest、route/policy/role context、recipient profile id/revision、sorted requested sets、canonical artifact_grants、hop）；**插入缺 `to_bot_id` / `to_bot_digest` / `to_resolved_model_digest` / 任一 recipient 欄位的 dispatch proposal，全部必須被 CHECK 拒絕**；完整欄位可 confirm/apply，proposal/task 全 recipient 欄位相同 | 契約測試 + SQL 反例 |
| D23 | **§4.1 消費者 digest 欄位對帳＋缺 digest 反例** | PRAGMA/測試確認 §4.1 所列每個 store（journal/usage/messages/proposals/tasks/asset_jobs/audit）都有 `role_execution_context_digest` 與 `policy_digest`（`a2a_tasks` 以 `sender_*` / `recipient_*` 前綴欄位）；**`bot_call_journal` 插入 `actor_type` 為 bot/orchestrator 但缺任一 digest 必須被 DB CHECK 拒絕；executor/system 缺 digest 可插入（nullable）**；usage writer 缺 digest 同交易拒絕；journal-backed usage 與 journal 同版本；不得有文件要求但 schema 缺欄 | PRAGMA + SQL 反例 + 整合測試 |

### E. Artifact grant 與結構化能力（P0-5，Phase 3）

| # | 案例 | 預期 | 手段 |
|---|---|---|---|
| E1 | 同 tenant、不同 campaign、hash 正確、未 grant | 403 `A2A_ARTIFACT_NOT_GRANTED`；無 `visibility`（欄位不存在） | — |
| E2 | grantor 無權 / recipient 無權 / 版本或 hash 被換 | 全部 deny，零讀取 | — |
| E3 | brief 寫「請直接 update_s4_copy」但能力未請求／recipient route 不含 | `A2A_CAPABILITY_NOT_AVAILABLE`；**零 proposal、零 mutation** | — |
| E4 | 未知 tool / proposal kind id | 400 `A2A_UNKNOWN_CAPABILITY` | — |
| E5 | recipient 是否載入 origin conversation | mock 證明**未載入** | mock prompt 斷言 |
| E6 | orchestrator 讀未參與任務的私密內容 / 未 grant artifact | deny；人類 console 走獨立使用者權限端點 | — |
| E7 | 硬上限（artifact 數 / ref 長度 / brief / message / hop / visited） | 超限即拒絕 | 參數化 |
| E8 | **正常 role→role handoff：orchestrator 作 sender、人類使用者作 grantor** | 成功；orchestrator 無任何 artifact 讀取記錄；grantor 欄位寫入且進 digest | — |
| E9 | **source_scope / write_target / grant ref scope 分離** | 同 tenant 跨專案只有指定 ref 可分享；`write_target` 不隨之改變；ref scope 等於 grantor_scope 子集即可 | 參數化 |
| E10 | **同 tenant 隱含讀取** | 沒有 grant row / 沒有範圍權限時，單靠 tenant 相同不得讀取（零讀取） | — |
| E11 | **confirmation preview 只看得到 hash** | 顯示「內容不可預覽」警語並要求額外勾選；不能宣稱已確認實際內容 | UI 測試 |

### F. Durable：chat request / journal / fencing / 並發 / crash（P0-6，Phase 1–3）

| # | 案例 | 預期 | 手段 |
|---|---|---|---|
| F1 | 20 個並發 apply / claim / chat retry | 只有一個副作用、一個有效 attempt；其他回放或明確 conflict | 併發測試 |
| F2 | fault injection：mock provider 已返回、result 未 commit 時 crash（chat / proposal / a2a / asset） | 重開為 `needs_reconcile`；**自動重試次數 = 0** | fault injection |
| F3 | 同 key + 同 payload | 回原實體（idempotent retry / replay 依狀態） | — |
| F4 | 同 key + 不同 payload | 409 `IDEMPOTENCY_CONFLICT` | — |
| F5 | **lease 過期但舊 worker 仍在跑（fault injection 讓它慢）** | 舊 worker 的下一筆 journal `started` / side-effect CAS 因 `fence_token` 不符失敗；**不能再開始新付費／mutation 副作用**；新 worker 不得對 unknown attempt 自動重扣 | fault injection |
| F6 | **unknown paid attempt（status=started 或 owner=in_progress 且 lease 過期）** | 標 `needs_reconcile`；**不自動接手、不重扣**；人工對帳後才可 completed/failed | — |
| F7 | **provider logical idempotency key 跨 attempt 穩定** | 重試或不重試路徑的 key 不含 `attempt_no`；asset job `job_id:step_id`、chat `"chat"` | — |
| F8 | **同 request 寫 user、assistant、tool 多則** | 不撞鍵（UNIQUE 在 `bot_chat_requests`；`bot_messages` 用 `(request_id, role, message_seq)`）；SQL 測試重現 v2 反例必須通過 | in-memory SQLite |
| F9 | **chat crash 中間狀態** | `bot_chat_requests` 有 `in_progress` / `needs_reconcile`；同 key retry 回 409 `CHAT_REQUEST_NEEDS_RECONCILE`，不重送模型 | fault injection |
| F10 | **非 A2A journal owner 唯一性（chat/proposal/headless/asset_job）** | 重複 `(owner_type, owner_id, owner_attempt_id, purpose, call_index)` 全部被 UNIQUE 擋下（不再依賴 nullable `task_id`） | in-memory SQLite |
| F11 | **journal ↔ usage 對帳** | journal finished 無 usage / usage 有 journal_id 但 journal 未 finished / started 未結案 → 全部進 needs_reconcile，不形成雙份或無主成本 | — |
| F12 | **一般 proposal 的 confirmation_digest 與 apply 重驗** | 改任一欄位後 apply → `PROPOSAL_STALE`；execution_digest ≠ confirmation_digest 即拒；同 digest 才可 apply；操作者需＝confirmed_by | — |
| F13 | **`applying` 中斷** | `needs_reconcile`；不得自動重跑 mutation | fault injection |
| F14 | **`seq` 配置** | 併發插入同 conversation 不共 seq、不覆蓋 | 併發測試 |
| F15 | **idempotency_digest 不含浮動執行設定** | 同 key + 同 client payload、模型設定改變：`idempotency_digest` 不變；`completed` request terminal replay 回舊 response、零呼叫；不得 `IDEMPOTENCY_CONFLICT` | — |
| F16 | **chat create-before-resolve 修正** | 先 resolve 再計算兩個 digest 再 SELECT/INSERT；`available:false`（缺 binding/模型停用）不建立 request、不寫 idempotency state；修好後同 key 可用 | — |
| F17 | **pending request 遇 execution binding 改變** | 同 key 同 idempotency_digest、但目前 binding 不同 → 409 `CHAT_EXECUTION_BINDING_CHANGED`，不得偷用新模型 | — |
| F18 | **open/archived/deleted conversation 對 chat 的影響** | 只有 open 可 claim/建立 request；archived/deleted 在建立 request 前就拒絕 | — |
| F19 | **role execution context 改變影響 chat pending** | role overlay/hard boundary/output rule/skill 內容改變後，同 key pending request 的 execution binding 不同 → 409 `CHAT_EXECUTION_BINDING_CHANGED`；completed 仍 terminal replay（零呼叫） | — |

### G. 成本與預算（P0-7 / P1-6，Phase 1）

| # | 案例 | 預期 | 手段 |
|---|---|---|---|
| G1 | 一般 `recordUsage()` 未知成本 | 寫 `NULL` + `cost_unknown`；**不得出現 0 偽裝** | — |
| G2 | asset writer / tool loop 多呼叫 / provider 後處理失敗 | 每呼叫一筆；真正未知才 NULL | mock + fault injection |
| G3 | **已知成本但後處理失敗（JSON parse / handler 丟例外）** | 仍寫**已知** `estimated_usd`、`cost_unknown=0`；不得降級 unknown | — |
| G4 | 訊息聚合含未知成本 / 全部已知 | 任一未知 → NULL + flag；全部已知 → 加總 + flag=0 | — |
| G5 | **非角色歸屬**（workspace-assistant / orchestrator / executor / system） | `actor_type/actor_id` 正確；`role_id` 為明確 projection；executor `bot_id=NULL`、無假 digest；journal/usage 的 `role_execution_context_digest`/`policy_digest` 只在其有 context 時填，否則 NULL（不得造假） | — |
| G6 | **並發預算語義** | `max_cost_usd_per_day` 明確 best-effort、UI 不得宣稱 hard cap；未知預估的付費生成零 adapter 呼叫 | 併發測試 |
| G7 | **`max_turns`（run）與 a2a `budget.max_calls`（task）** | 硬上限：CAS 計數超限即停（零呼叫）；bot 層無跨 task `max_calls`；併發下不超額 | 併發測試 |
| G8 | **executor journal** | executor 模型呼叫寫 journal（`actor_type='executor'`, `bot_id=NULL`, `resolved_model_digest` 依 alias） | — |

### H. 版本 / 遷移 / 回滾（P1-2 / P1-3，Phase 2）

| # | 案例 | 預期 | 手段 |
|---|---|---|---|
| H1 | **真舊 v2 client 全頁 DTO fixture**（Team/Setup/Verify/Campaign/Assets） | 舊必填欄位（`scopeVersion:2`、`HarnessScopeV2`、`assistant_model`、`role_execution_model`、warnings）逐欄存在；新 `bot/models` 只 additive | 未修改舊 UI/DTO fixture |
| H2 | 新 bot API 缺 `botId` | 400（不猜測） | — |
| H3 | cutover 後 flag off | **不得**讀舊模型；bot binding 缺失時舊 API 也 fail closed | — |
| H4 | 舊 DB fixture + 加欄/建 index 順序 | 升級成功；不因 index 依賴新欄位而失敗 | 舊 DB fixture |
| H5 | **in-flight asset jobs（planned/staged/generating/generated/qa）** | 全部先 `needs_reconcile`；不得繞過每步 route 重驗 | fault injection |
| H6 | **generated/qa 遇 route 或 model digest 改變、bot override 改變、writeTarget 改變** | 不得未重驗就 QA/commit；人工恢復必須重驗當前 route/digest/cost/確認；重驗涵蓋 `refreshRouteBinding` | fault injection |
| H7 | **generated/qa 的 QA 需要模型呼叫** | 重新確認或另建 job；未知舊付費結果零自動重扣 | fault injection |
| H8 | 反向遷移 | 需停寫 + 備份恢復 + 驗證 + 稽核；不得靜默 | — |
| H9 | 多 process drain | cutoff 後回 409 `LEGACY_CUTOFF`，不再核發舊提案 | 多 app 實例測試 |
| H10 | **v3→v2 projection**（context→chat→apply 全流程） | 舊 scopeKey 格式回寫；後續 request 用 canonical inputs 重算 v3；scope 不一致回 `SCOPE_MISMATCH` | 舊 DTO fixture |
| H11 | **legacy role pages（team/verify/campaign）** | 依 B7 可在 legacy_workspace 下走舊 Router；實際 chat 模型是 workspace-assistant；role execution 顯示正確 | 舊頁面 fixture |
| H12 | **legacy 能力矩陣抽樣** | 抽樣 `allowed_tools` / `allowed_proposal_kinds` / `advisory_only`（多頁、多 role/stage）與舊版一致；legacy_workspace 不因 workspace bot ceiling 意外減少或增加能力 | 舊能力矩陣 fixture |

### I. Inventory / executor / custom bot / tombstone（P1-2 / P1-3，Phase 1）

| # | 案例 | 預期 | 手段 |
|---|---|---|---|
| I1 | 13 內建角色逐一核對 | 每個都有 bot；primary 與 role `model_binding` 相同 | inventory 測試 |
| I2 | **custom role 建立（現行 API 必填 binding）** | Phase 1：role profile 保留 binding 且 projection 相同；Phase 2：bot store 收到相同 binding（不被丟棄）；建立後即可用，非 unconfigured | — |
| I3 | custom bot 更新 / 停用 / 刪除（tombstone） | 歷史 conversation/task/proposal/audit 保留；tombstone 不再執行 | — |
| I4 | **tombstone 且 role 已不存在** | 豁免 role 存在檢查、由 snapshot 載入；其他 bot 不受影響、registry 不整份失敗 | — |
| I5 | **單一 bot Layer 1 損壞（內建與 custom 一致）** | 該 bot quarantine；其他 bot 正常；內建程式定義缺失才 startup fail closed | — |
| I6 | **逐 tenant effective role override 遷移** | 兩個 tenant 對同一 role 有不同 override → 各自 bot 解析保持原值；遷移前後 execute/review 模型逐一相同 | — |
| I7 | executor 被 a2a 呼叫 | 拒絕（executor 不收 a2a） | — |
| I8 | **orchestrator model-only 設定** | `PUT /api/bots/orchestrator/model` 可設定；其他欄位 403；`PUT /api/bots/orchestrator` 403 | — |
| I9 | **custom provisioning 部分失敗後重跑** | 冪等完成；期間該 bot quarantine `PROVISIONING_INCOMPLETE`，不影響其他 bot | — |
| I10 | **Phase 1 pre-cutover 寫入矩陣** | 舊 Team 改 copywriter 模型 → 舊 maker/checker 與 bot resolver 立即看到同一值；直接 `PUT /api/bots/role:copywriter` 改模型 → 409 `BOT_CUTOVER_REQUIRED`；composer 改 `workspace-assistant` → 只寫舊 `assistant_model` 再投影；orchestrator model-only 可用；舊 headless 不讀 bot YAML | 整合測試 |
| I11 | **Phase 1 projection 每次寫入驗證** | 每次舊寫入成功後投影重建並驗一致；不一致即該次寫入失敗，不會只等 migration 才發現 | fault injection |
| I12 | **多檔 projection 寫入失敗（fault injection）** | 舊權威 atomic rename 後、projection 寫入失敗 → 還原舊檔並回 500 `PROJECTION_WRITE_FAILED`；中斷後 `projection_state='pending_rebuild'`，重建驗證前不可當可執行設定；不留下半寫檔或舊新混合狀態 | fault injection |

### J. 嚴格 binding / 缺金鑰 / offline / registry 路徑（P1-4 / P1-5，Phase 1–2）

| # | 案例 | 預期 | 手段 |
|---|---|---|---|
| J1 | 非法 thinking / `max_tokens=1.5` / 未知欄位 / 未知 purpose（寫入） | 400；**零 provider** | — |
| J2 | **寫入**時模型不在已啟用清單 | 409 `MODEL_DISABLED`；直接 PUT 也擋 | — |
| J3 | 缺金鑰：chat | `responderMode=offline_rules`；**無工具、無 proposal、無付費**；UI 顯示未呼叫模型；不得回 `model` | — |
| J4 | 缺金鑰：execute / review / a2a | `CREDENTIAL_NOT_READY` 明確失敗 | — |
| J5 | **載入後模型被停用／provider 被停用** | 僅引用它的 bot/purpose 回 `unavailable(MODEL_DISABLED)`；其他 bot 正常；registry 不整份失敗 | — |
| J6 | 字串反例：**`role:foo/bar` 與 `role:foo__bar` 的 `safe_dir`** | 編碼後不同（injective），不碰撞；解碼回原文 | 單元測試 |
| J7 | `safe_dir` 內容與 bot.yaml `id` 不一致／解碼失敗 | 該 bot quarantine `INVALID_BOT_ID_PATH`；其他不受影響 | — |
| J8 | **新建檔案 parent containment** | 驗既有 parent realpath；不要求 target 已存在 | FS 測試 |
| J9 | **provider 刪除仍有引用** | 409 `PROVIDER_IN_USE` 並列引用方；v1 無 force | — |
| J10 | **botId grammar 與長度** | `role:reviewers/vlm-visual-qa`、`orchestrator`、`workspace-assistant` 合法；超長 >128、空白、大寫、多層 >3、`..` 片段 → 400 `INVALID_BOT_ID` 且不讀檔 | 參數化 |
| J11 | **HTTP percent-encoding** | `role%3Areviewers%2Fvlm-visual-qa` 正確路由；未編碼 slash、雙重編碼、`%2e`、`%5c`、NUL 被拒；server 只 decode 一次；safe_dir 只作檔案映射不代替 route 驗證 | HTTP 測試 |

### K. UI（P1-5，Phase 4）

| # | 案例 | 預期 | 手段 |
|---|---|---|---|
| K1 | 兩 bot / chat / execute / review / 專案覆寫 / 無 writeTarget / 無 vision / 模型缺失 / offline | 顯示與 API 同一事實 | Playwright + API 對照 |
| K2 | 主畫面 | 無 fingerprint / sha / raw kind；窄螢幕可讀 | Playwright |
| K3 | 能力卡來源 | 來自 bot+scope 的 final route（非 declared） | API 對照 |
| K4 | 切 bot / 換頁 / 換 asset | 舊對話、提案、pin、attachments 不串 | `tests/harness-rail-frontend.test.ts` 擴充 |
| K5 | **模型顯示** | 主流程用白話顯示名；raw id 在進階診斷 | Playwright |

### L. 稽核與 SSOT 同步（P1-6，Phase 5）

| # | 案例 | 預期 |
|---|---|---|
| L1 | 每個 deny 都有 `bot_audit_log` | 決策、reason_code、digest 齊全：`effective_bot_digest`、`resolved_model_digest`、`project_config_digest`、`role_execution_context_digest`、`policy_digest`、`route_fingerprint` |
| L2 | 每個 P0/P1 都有對應自動化測試或明確人工 UAT | §16 追蹤表逐項可勾 |
| L3 | SSOT / 從屬規格同步 | §9、§10.5、§11、`HARNESS-ROUTER-ARCHITECTURE.md`、provider 刪除引用、project export/import/reset、snapshot/DTO、usage/audit、asset job `refreshRouteBinding` 全部更新 |
| L4 | 文件/schema 機械對帳 | 測試直接讀 §8.3.1 JSON 產生欄位對帳與缺欄 INSERT 反例；§4.1 宣稱的每個 digest 消費者在 DDL 中都有欄位（D23）；A2A extension 欄位在 proposal/task 兩表一致（D22）；無缺欄、無假 fill |

### M. Phase 0 Gate（D10 / D11 / D12，Phase 2 前）

| # | 案例 | 預期 |
|---|---|---|
| M1 | D10 未拍板就嘗試 cutover | 阻擋（設計 gate）；cutover 檢查清單列出 D1–D12 全部結論 |
| M2 | D11 未拍板就宣稱 hard cost cap | 阻擋；文件/API 只可標 best-effort |
| M3 | D12 未拍板就被默認採用 | 阻擋；Phase 0 決策表明確要求 D12 結論 |
| M4 | Phase 1 在 D10/D11/D12 開放時純新增 | 允許，但相關 acceptance 不驗收 |

**既有測試不得被犧牲**：`harness-router.test.ts`、`harness-router-stage2.test.ts`、`harness-v2-api.test.ts`、`harness-v2-scope.test.ts`、`harness-responder.test.ts`、`role-model-binding.test.ts`、`model-binding.test.ts`、`asset-version-jobs.test.ts`、`asset-generation-api.test.ts`、`project-config.test.ts` 全綠是每個 Phase 的必要條件。

---
## 14. 待業主拍板的決策與建議（v5：D1–D12；決策內容同 v3，第三、四輪均未新增決策項）

> Phase 0 更新（2026-12-25）：D1–D12 已正式拍板，正式決策以 `docs/ROLE-AGENT-BOT-DECISIONS.md` 為準；下表保留原始建議與理由供追溯。

| # | 決策 | 第二輪(v3)狀態 | 我的建議 | 理由 |
|---|---|---|---|---|
| **D1** | 全域 `assistant_model` 去留 | **設計關閉（待複審）**：补 legacy DTO projection 與 legacy role-page 政策 | **(a)** 保留為 `workspace-assistant` bot；新 API 必須明確選 bot；legacy v2 是固定、文件化的 workspace adapter，且以 `actor_class=legacy_workspace` 繼承舊 role page 資格（不建新 conversation）；回應明示實際 bot | 保留舊頁面可用性，同時消除全域模型隱式權威；若不同時保留舊欄位 projection 就不算相容（§11.4、§12.1） |
| **D2** | bot model 與 role `model_binding` 的權威 | **設計關閉（待複審）**：補 orchestrator model-only、custom bindings 保留、resolved digest | **bot store 唯一可寫**；舊 role binding 只作 migration input／備份；舊 Team API / composer / 舊 proposal 委託 bot store；singleton 只可經 model-only 端點設模型 | 兩份可寫真相必漂移 |
| **D3** | conversation 隔離方式 | **設計關閉** | **固定 scope**；`scope_kind=tenant` 不是 wildcard；prompt history 只由 server 讀 | per-message route 重驗無法解決歷史已進 prompt |
| **D4** | herdr 是否第一版接 | **設計關閉** | **(a) 不接**；v1 schema 不含 `runtime.external_ref` | herdr 是 transport |
| **D5** | role bot memory | **設計關閉** | **(a) 不做，且 v1 不建 `bot_memory` 表** | 記憶是跨對話外流面 |
| **D6** | a2a 是否允許 bot 自動發起／自動回覆 | **設計關閉（待複審）**：補 recipient proposal 關聯、waiting_approval 後續、grantor | **(a)** server 強制人確認；單一 dispatch/apply 路徑；`confirmation_digest` 涵蓋 brief/capabilities/artifacts/model/grantor/budget | 自動多輪是越權與成本失控主因 |
| **D7** | orchestrator 是否可寫入他人 scope | **設計關閉（待複審）**：orchestrator 不取得 artifact 讀權，改由 grantor | **(a)** 無 mutation；不可冒充 recipient；**不要求也不給予全域 artifact 讀權**（§8.5 grantor 模型） | 「handoff 不繼承權限」是硬不變量；為 sender 可讀而擴權是錯的解法 |
| **D8** | 舊 `/api/harness/v2/*` 退場 | **未關閉（流程 gate）**：維持 | 先完成 v2 DTO 相容、用量觀察、in-flight 遷移與 reverse recovery，**證明無 active client** 後才退場 | 永久相容層＝第二條執行真相 |
| **D9** | bot 是否跨 tenant 共用 | **設計關閉（待複審）**：tombstone/tenant principal 已對齊 | registry key 可跨 tenant 當模板；**授權主體是 `(tenant_id, bot_id)`** | 避免把模板誤當身份 |
| **D10** | 專案 execute/review 模型覆寫（`role_bindings` / `stage_models` / `checker_stage_models`）是否保留 | **仍待業主拍板（gate）** | **保留並納入**單一 precedence、`project_config_digest`、`resolved_model_digest` 與 usage；要廢除需另做顯式遷移 | 現行執行路徑實際使用這些覆寫；否定現況會使文件與程式不符 |
| **D11** | 預算是否為 hard cost cap | **仍待業主拍板（gate）** | v1 成本上限 best-effort + 呼叫前檢查（UI 不宣稱「絕不超過」）；`max_turns`（run）與 a2a task `max_calls` 為硬上限（CAS 計數）；hard cost cap 另立 reservation/settlement | 沒有 reservation 不能宣稱 hard cap；但可分開定義每種上限 |
| **D12** | 是否保留 `bot_revisions` 觀測表 | **仍待業主拍板（gate）** | **v1 保留**（digest + sanitized snapshot + section digests）；若業主決定不留，可改用其他歷史 snapshot 替代，但不得默認生效 | 刪除／覆寫後仍要能證明歷史配置 |

> **Gate 重申（§12.4）**：**D10、D11、D12 未正式拍板前，不得執行任何 cutover（Phase 2 及之後）**。D12 已正式列入 Phase 0；任何「文件有建議就當已決」一律視為未決。
>
> 第三輪（v4）與第四輪（v5）修的是**設計契約**（A2A route/policy 綁定、canonicalization、role execution context digest、grantor/digest 時序、Phase 1 pre-cutover 單一權威、effective digest、chat idempotency、A2A waiting_job/max_calls、botId grammar），不是新增業主決策。Phase 1 開工前仍需 D1–D9 正式拍板；Phase 2 仍需 D10–D12。

---
## 15. 第一輪 review response（v2；歷史紀錄）

> 第一輪審查報告：2026-12-25，Verdict = `REVISE`，7 項 P0、**6 項** P1（更正 v2 標頭的「5 項」）、D1–D10 裁決、12 步修正指令。
> **本節是 v2 當時的處置紀錄，不是最終關閉證明。** 第二輪審查（§16）指出本節多項「已修訂」仍不成立（尤其 P0-6 durable SQL、P0-5 grant、P1-2/P1-3）。狀態定義沿用 v2：**已修訂**＝v2 當時已納入；**已移除**＝從 v1 schema/API 刪除；**延後**＝第二批 flag 關閉時不註冊。**v3 的真實狀態一律以 §16 為準。**

### 15.1 P0

| 項 | 問題摘要 | 處置 | 章節 | schema / API | 測試 | 零副作用判準 | 狀態 |
|---|---|---|---|---|---|---|---|
| **P0-1** | 模型權威多寫入/多讀取點；未覆蓋 `role_bindings` 與 task-runner checker | 新增 **Effective Bot Model SSOT**：`ResolvedBotModel` 契約、四 purpose precedence（含專案 `stage_models` / `role_bindings` / `checker_stage_models`）、`model_source`、strict validator、單一寫入路徑（bot store）、消費者全清單、virtual executor 例外 | §4、§4.2、§4.3、§4.5 | `bot-model.ts`；`PUT /api/bots/:botId` 為唯一寫入面；舊寫入面委託或 fail closed | §13 A1–A9 | 無效 override / 缺 binding → 零 provider 呼叫 | 已修訂 |
| **P0-2** | bot↔canonical role 不一致（confused deputy）；bot 規則可被 profile 關閉；tenant 可改 kind | **Bot Scope Eligibility**：role intent 由 server 從 bot 推導、`BOT_ROLE_SCOPE_MISMATCH`；`id/kind/role_ref` 不可變；orchestrator singleton；六條 bot 規則**無條件**執行；安全 prompt 段不可刪；`dispatch_a2a_task` 為 `actor_class=orchestrator` 受控 command | §5.1–§5.6 | override 白名單 + post-merge invariants（§3.3）；`BOT_NOT_OVERRIDABLE` | §13 B1–B6 | mismatch / 冒充 → 零 provider、零 proposal、零寫入 | 已修訂 |
| **P0-3** | D3 允許跨專案對話；client history 可注入；message 缺 write target | **固定 conversation scope**（`scope_kind` + 不可變欄位 + turn scope ⊆ conversation scope）；新 API 刪除 client history（非空即 400）；每則訊息存 canonical `source_scope_json` / `write_target_json`；legacy history 明確隔離；`origin_conversation_id` 僅稽核 | §6.1–§6.5、§14 D3 | `bot_conversations`（含 CHECK）、`bot_messages`（含 scope JSON、idempotency、digest） | §13 C1–C7 | 跨專案/跨 bot 讀取 → 零 prompt 內容外流（mock prompt 斷言） | 已修訂 |
| **P0-4** | 兩條 a2a 核發路徑；`requires_human_confirm` 可由 client 設 0；公開 claim/settle 無可驗證主體 | **單一核發路徑**（dispatch proposal → 人確認 → apply）；v1 **不提供** `POST /api/a2a/tasks`；server 強制 `requires_human_confirm=1`（client 送 false → 400）；claim/messages/settle 改 **server 內部 broker/worker**；補齊 dispatch proposal 完整契約（kind / PAYLOAD_KEYS / target / payload schema / digest / confirmation preview / validator / executor / 錯誤碼 / UI mapping） | §8.1–§8.3、§5.5 | `a2a_tasks`（含 `confirmed_digest`、`payload_digest`、`requires_human_confirm` 強制 1）；無公開 claim/settle 端點 | §13 D1–D8 | 未確認 / 偽造 sender / 偽造 worker → 零 DB/FS/provider 副作用 | 已修訂（a2a 為第二批，flag 關閉時不註冊） |
| **P0-5** | handoff brief 自然語言授權；artifact 只有 tenant+hash；`visibility` 可能擴權 | **結構化能力請求**（`requested_tools` / `requested_proposal_kinds` / `output_contract` / `artifact_grants`），id 必須在 server manifest，recipient route 逐項包含；**artifact typed immutable ref** + sender 可讀 + recipient 可讀 + task scope 相符 + **人確認 grant**；同 tenant 跨 brand/campaign 預設拒絕；**刪除 `visibility`**；硬上限；orchestrator 讀取邊界 | §8.4、§8.5 | `a2a_tasks.requested_*` / `artifact_grants_json`；`a2a_artifacts` 無 `visibility` | §13 E1–E7 | 未 grant / 能力不符 → 零 proposal、零 mutation、零 artifact 讀取 | 已修訂 |
| **P0-6** | 只有 UNIQUE，缺 CAS/lease/attempt/digest/crash 契約 | **Durable 狀態機**：`request_digest` / `confirmed_digest`、CAS 條件轉移、lease、attempt、call journal（先寫 started）、`needs_reconcile` 零自動重試、同 key 同 digest 回放 / 異 digest `IDEMPOTENCY_CONFLICT`、`bot_proposals.expires_at`、chat request 冪等、asset job 綁 digest + 同交易寫 usage/journal | §7.1–§7.6 | `bot_proposals`（lease/attempt/digest/expires_at）、`a2a_tasks`（lease/attempt/digest/狀態機）、`bot_call_journal` | §13 F1–F8 | crash 後自動重試次數 = 0；人工對帳前不得再扣費 | 已修訂 |
| **P0-7** | 一般 `recordUsage()` 用 `?? 0`；逐呼叫與聚合未定義；預算語義不明 | **點名修改 `recordUsage()` 為 nullable + 寫 NULL**（舊 0 不回溯改標）；逐呼叫 journal + `actor_type/actor_id`（`role_id` 降為 projection）；聚合任一未知即 unknown；budget 明確 **best-effort + 呼叫前檢查**（不宣稱 hard cap），`max_calls`/`max_turns` 為硬上限；asset job 同交易寫齊 | §10.1–§10.5、§14 D11 | `usage_ledger` 新欄位、`bot_call_journal`、`recordAssetJobCall` 擴充 | §13 G1–G6 | 未知成本不得出現 0；付費生成未確認／未知預估 → 零 adapter 呼叫 | 已修訂 |

### 15.2 P1

| 項 | 問題摘要 | 處置 | 章節 | 測試 | 狀態 |
|---|---|---|---|---|---|
| **P1-1** | 缺 `effective_bot_digest`；`bot_revisions` 非 merged config；override 語義未定義；botId 編碼；reviewer kind 矛盾 | 新增 `effective_bot_digest`（canonical merged config + base/override digest）；`bot_revisions` 改以 `(bot_id, effective_bot_digest)` + sanitized snapshot + 各 section digest；override 嚴格 schema（白名單／不可變／null·空陣列語義／post-merge invariants）；`requireBotId()` grammar + percent-encoding + 路徑映射 + realpath containment；reviewer/checker 由 effective role profile 推導（移除矛盾的 kind） | §2.5、§3.2–§3.6 | §13 I1–I3、H4 | 已修訂 |
| **P1-2** | `scopeVersion` 全面升級會破壞舊 client；flag 回滾會讀回舊模型 | **API DTO 版本與內部 fingerprint domain version 分開**（legacy v2 維持字面 2；新 bot API 用 `botApiVersion`）；legacy 映射為固定合約且回應明示 bot、缺 binding 仍 fail closed；**cutover 後禁止 flag 回讀舊模型**（反向遷移需停寫＋備份＋驗證＋稽核）；跨 process drain/cutoff；in-flight asset job 狀態矩陣；舊 DB fixture 與加欄/建 index 順序測試；SSOT 寫明過渡期權威與目標權威 | §12.1–§12.3、§12.4 | §13 H1–H7 | 已修訂 |
| **P1-3** | 角色數量寫死 12（實際 13）；executor 被迫當 bot；custom bot 生命週期缺；orchestrator 初始 binding 未定義 | 改為**由 registry 實際 inventory 驗證（13 內建 + tenant custom）**；virtual/deterministic executor **不是 bot**、不需 binding、保留既有 alias fallback 語意，以 `actor_type/actor_id` 歸屬；custom bot 建立/更新/停用/tombstone 流程 + 損壞隔離 + 歷史保留；orchestrator 初始 `unconfigured`/disabled，UI 引導設定，零呼叫 | §2.5、§4.2(5)、§12.5、§12.9 | §13 I1–I4、A9 | 已修訂 |
| **P1-4** | 沿用 normalizer 不夠嚴格；缺 key 的 offline 語義含糊；停用模型可繞過 | **strict bot binding validator**（未知欄位／非法 thinking／非正整數 max_tokens／未知 purpose 全拒，之後才走既有 normalizer）；**區分**缺/無效 binding（全部 fail closed）與缺金鑰（execute/review/a2a 必失敗；chat 僅 `responderMode=offline_rules`、無工具、無 proposal、無付費、UI 明示未呼叫模型，不得回 `model`）；模型必須在已啟用清單；provider 刪除／模型停用由 server 檢查所有 bot/purpose/專案覆寫引用 | §4.4、§4.5、§11.2 | §13 J1–J5 | 已修訂 |
| **P1-5** | UI 顯示過多工程細節；roster 與 final route 混用；composer 成為第二模型入口 | 主流程只顯示白話身份／當前 purpose 有效模型 + `model_source`／能做不能做／缺什麼／是否需確認；raw id/digest/fingerprint/kind/hop 收進「進階診斷」；**role bot 模型只在 Team（bot store）寫入**，composer 只管 `workspace-assistant`；roster 回 declared + availability，**能力卡必須來自 bot+scope 的 final route**；專案覆寫標示「此專案覆寫」+ source；chat 不得顯示 role execute 模型；維持不做 pane | §11.1–§11.6 | §13 K1–K4 | 已修訂 |
| **P1-6** | 測試矩陣不足；SSOT 同步不足 | 測試矩陣升級為 **A–L 十二組**（攻擊／故障／遷移），每案標明手段（mock / fault injection / 併發）與**零副作用判準**；同步清單涵蓋 SSOT §9/§10.5/§11、`HARNESS-ROUTER-ARCHITECTURE.md`、provider 刪除引用、project export/import/reset、Team API、snapshot/DTO、usage/audit、asset job `refreshRouteBinding` | §13、§15 | §13 L1–L3 | 已修訂 |

### 15.3 D1–D10（+D11/D12）處置

| 決策 | 審查結論 | 本文件處置 | 章節 |
|---|---|---|---|
| D1 | 需改，傾向 (a) | 採 (a)：`workspace-assistant` bot；新 API 必須明確選 bot；legacy 固定 adapter 不得作為 role bot 的 fallback；回應/UX 明示實際 bot | §4.5、§12.1、§14 |
| D2 | 需改：bot store 為唯一可寫權威 | 採納：刪除「可寫相容鏡射」；舊 role binding 僅 migration input/備份；舊 API 委託 bot store 或 fail closed；purpose/專案覆寫依 §4.2 | §4.3、§14 |
| D3 | 反對 (a)，改固定 scope | 採納：固定 `scope_kind` + 不可變欄位 + server-only history | §6、§14 |
| D4 | 同意 (a) | 採納：v1 不接 herdr；v1 schema 不含 `runtime.external_ref`；未來 transport 只帶簽章 envelope/lease | §2.4、§2.7、§14 |
| D5 | 同意 (a)，建議不建表 | 採納：**不建 `bot_memory` 表**（已從 v1 schema 移除） | §2.7、§14 |
| D6 | 需改，採最嚴格 (a) | 採納：server 強制人確認、client 不可設 false、單一 dispatch/apply 路徑、確認 digest 涵蓋 brief/capabilities/artifacts/model/budget | §8.1、§8.3、§14 |
| D7 | 同意 (a)＋補讀取邊界 | 採納：orchestrator 無 mutation、不可冒充 recipient、不可讀全租戶私密任務/未授權 artifact；dispatch 仍需人確認 | §5.5、§8.2、§14 |
| D8 | 需改：一個 release 是最低條件 | 採納：退場前需完成 DTO 相容、用量觀察、in-flight 遷移、reverse recovery，並證明無 active client | §12.10、§14 |
| D9 | 需改：區分 registry key 與 principal | 採納：principal = `(tenant_id, bot_id)`；registry key 僅為跨 tenant 模板；補 custom bot 生命週期 | §0.1、§12.9、§14 |
| D10 | 需改：承認 `role_bindings` 等 | 採納：專案不得覆寫 bot 身份/chat/A2A 模型/capability；`role_bindings` / `stage_models` / `checker_stage_models` 納入單一 precedence、digest、usage；全面廢除需顯式遷移 | §4.2、§14 |
| D11（新增） | 預算語義需明確 | v1 best-effort + 呼叫前檢查，不宣稱 hard cap；`max_calls`/`max_turns` 硬上限；成本未知且需事前保證 → fail closed | §10.4、§14 |
| D12（新增） | `bot_revisions` 可評估移除 | v1 保留（digest + sanitized snapshot + section digests），未來再評估 | §3.5、§14 |

### 15.4 審查「非阻斷建議」處置

| 建議 | 處置 |
|---|---|
| 1. 縮小 v1（A2A 第二批） | **採納**：a2a/orchestrator 為第二批，flag `MANGO_A2A=1`；v1 交付 = identity/model/conversation/durable proposal |
| 2. 刪除未使用預留表／欄位 | **採納**：`bot_memory` 不建；`runtime.external_ref` 不進 v1 schema；pane/session handle 不參與 stale 判斷 |
| 3. 簡化 revision 觀測 | **部分採納**：改為 digest + sanitized snapshot + section digests；保留表（D12），未來可評估移除 |
| 4. 資料保留策略 | **採納**：新增 §6.6（軟刪、`retention_until`、內容硬刪保留 metadata、匯出需人工、DB 大小上限另立政策） |
| 5. 統一術語 | **採納**：廢除 `settled`，改 `completed` / `waiting_approval` / `failed` / `needs_reconcile`；`replay` 與 `idempotent retry` 分開命名（§7.4、附錄 C） |
| 6. 限制 registry 維護成本 | **採納**：bot.yaml 只存 bot 特有身份／模型／上限；persona、skills、output_rules 引用 role/profile，不複製（§3.2） |

### 15.5 明確「從 v1 移除」的項目（不留可繞過的半成品）

1. `bot_memory` 表（D5）。
2. `runtime.external_ref`（D4）。
3. `POST /api/a2a/tasks`（P0-4；v1 不存在）。
4. 公開的 a2a `claim` / `messages` / `settle` 端點（P0-4；改 server 內部 worker）。
5. `a2a_artifacts.visibility`（P0-5；不得作為 grant）。
6. `settled` 狀態（建議 5）。
7. 新 bot API 的 client `history`（P0-3；非空即 400）。
8. 「可寫相容鏡射」的 role `model_binding`（D2）。

### 15.6 第一輪結束時仍待決（已由 §16 接續）

- D10、D11 仍需業主拍板；D12 建議保留但需正式拍板（§14、§16.6）。
- A2A 第二批的 worker credential 形式（未來 remote/herdr 才需要）；A2A 可獨立延後，但共享 chat/durable P0 不可延後（§16.7）。

---

## 16. 第二輪 review response（k3.1-pro v2 複審逐條處置）

> 審查報告：`/tmp/role-agent-bot-k3-review-v2-20261225.md`（2026-12-25，Verdict = `REVISE`，2 組 P0、**7 項 P1**（P1-1…P1-7；v3 曾誤記 6 項，v4 更正）、D1–D12 複審）。
> 修訂版本：**v3**（2026-12-25）。作者：fallback（原 M4 前置作者因供應商用量上限無法續作）；之後仍由 k3.1-pro 複審。
> 狀態定義：**已修訂（待複審）**＝本文件已給出可實作契約與驗收案例，但**未經複審前不得宣稱 APPROVE 或可進入實作**；**維持未關閉**＝仍待後續階段完成；**待業主拍板**＝決策未定，構成 cutover gate。
> 本節不是實作許可，也不宣稱已 APPROVE。**v4 修正見 §17（第三輪 review response）**；§16 保留為 v3 的處置紀錄。

### 16.1 第二輪總覽

- v2 的 **P0-1（chat/durable SQL、fencing）** 與 **P0-2（A2A grant/output 閉環）** 均已重寫契約：前者改為 `bot_chat_requests` + 非空 owner journal UNIQUE + `fence_token`；後者改為 grantor/recipient/orchestrator 三主體 + source/write/grant scope 分離 + task↔proposal 雙向關聯。
- v2 的 **P1-1…P1-7** 全部對應更新（見 16.3）。
- **範圍決策**：A2A（P0-2）可標為**可獨立延後**（flag `MANGO_A2A=1` 預設關閉），但**共享的 chat/durable schema（P0-1）與 P1-1/1-3/1-6 屬 Phase 1 共用契約，不可延後**。
- **仍待業主**：D10、D11、D12 未拍板前不得 cutover（§12.4、§14）。

### 16.2 P0 逐條處置

| 項 | 第二輪要求 | v3 處置 | 章節 | 驗收案例 | 狀態 |
|---|---|---|---|---|---|
| **P0-1** | ① `bot_chat_requests`：`(conversation_id,idempotency_key)` UNIQUE 在 request；`bot_messages` 改存 `request_id` 多則；② journal 改非空 `owner_type/owner_id`；③ `fence_token` fencing、unknown paid attempt 不自動接手、provider logical idempotency key；④ journal↔usage 對帳；⑤ 一般 proposal 的 confirmation/apply 契約 | ① 新增 `bot_chat_requests`（status/attempt/fence/lease/response_json/expires_at）+ `bot_messages`（`request_id`, `role`, `message_seq`，UNIQUE 改 `(request_id,role,message_seq)`，移除舊 message 冪等 UNIQUE）；完整 chat 狀態機與完成交易（§6.2、§7.3）。② `bot_call_journal` 以 `(owner_type, owner_id, owner_attempt_id, purpose, call_index)` NOT NULL UNIQUE；`task_id/...` 只作 nullable 查詢欄（§7.5）。③ lease + `fence_token` 每次取得／續約／side-effect／journal started／commit 皆 CAS 驗 fence；`needs_reconcile` 零自動重試；provider key 穩定不含 attempt（§7.1、§7.3、§7.4）。④ `usage_ledger.journal_id` + UNIQUE，同交易寫入，對帳掃描（§7.5）。⑤ `confirmed_digest` 普適定義與 apply 重驗（§7.1、§7.2） | §6.2、§6.5、§7.1、§7.2、§7.3、§7.4、§7.5 | §13 F1–F14（含 F5 舊 worker fencing、F6 unknown 不重扣、F7 key 穩定、F8 同 request 多則、F10 非 A2A owner、F11 對帳、F12 proposal 契約） | **已修訂（待複審）** |
| **P0-2** | ① orchestrator 不等於授權者：加 `grantor_principal/scope/route`；② `source_scope`/`write_target`/grant scope 分開；③ task↔proposal 關聯與 waiting_approval 後續；④ `direction=input\|output` + 合法 grant_source；⑤ `to_bot_digest` 必有、digest 含 resolved model 與 grantor/route；⑥ preview 顯示內容摘要不可只顯示 hash | ① §8.5 明定 grantor 為確認的人類使用者（未來 source bot）；orchestrator 只得 typed ref、不讀內容；新錯誤 `A2A_GRANTOR_NOT_AUTHORIZED`。② task 拆 `source_scope_json` / `write_target_json`，每個 grant ref 自帶 scope 並驗等於 grantor_scope 子集，write_target 不跨。③ `bot_proposals.a2a_task_id` + `a2a_tasks.pending_proposal_id`，同交易雙向驗證；waiting_approval 非終態，apply/reject/expire/stale/cancel 皆有合法轉移（§7.2、§7.4、§7.4b）。④ `a2a_artifacts.direction` + CHECK（input=human_confirmed／output=recipient_scope），output 不自動分享。⑤ `to_bot_digest`、`to_resolved_model_digest`、grantor 欄位 NOT NULL 於 queued 前寫入；digest 含 sender/recipient resolved digest、grantor、scope、`project_config_digest`（§8.3）。⑥ preview 要求內容摘要／名稱／版本／diff；只能看 hash 時必須額外警語與勾選（§8.3） | §7.4、§7.4b、§8.3、§8.5、§8.6 | §13 D6、D9–D12、E1–E2、E6、E8–E11 | **已修訂（待複審）**；A2A 可獨立延後，flag 預設關閉 |

### 16.3 P1 逐條處置

| 項 | 第二輪要求 | v3 處置 | 章節 | 驗收案例 | 狀態 |
|---|---|---|---|---|---|
| **P1-1** | 補 `resolved_model_digest` / `project_config_digest`；`unavailable` 成可實作型別；改「已配置」措辭 | 新增兩個 digest 定義與 `BotModelResolution` discriminated union（available/unavailable + reason_code enum）；所有 consumer 保存兩個 digest；`resolveBotModel` 回 result type；precedence 措辭改為「第一個已配置者，已配置但無效立即 unavailable」 | §4.1、§4.2、§4.5、§9.2、§9.4、§10.2 | §13 A3、A10、A11 | **已修訂（待複審）** |
| **P1-2** | orchestrator/custom 寫入、tombstone、逐 tenant migration；custom 建立不丟必填 binding | `PUT /api/bots/:botId/model`（singleton model-only）＋ `PUT /api/bots/:botId` 對 singleton 403；§3.3 singleton override 白名單只 `model_binding`/`purpose_overrides`；`status` enum 加 `deleted`（tombstone 豁免 role 存在、由 snapshot 載入、永不執行）；custom provisioning 保留 `POST /api/roles` 的必填 binding、冪等與部分失敗檢疫；Phase 1 遷移逐 tenant 列舉 effective role override、custom role、assistant_model，並驗證前後模型一致 | §3.2、§3.3、§4.3、§5.2、§12.5、§12.9 | §13 I1–I9、A7 | **已修訂（待複審）** |
| **P1-3** | legacy v2 保留舊 DTO projection；處理 workspace role-page 政策 | §11.4 明確 legacy 回應保留 `scopeVersion:2`、`HarnessScopeV2`、`assistant_model`、`role_execution_model`、warnings，新 `bot/models` 只 additive；§12.1 定義 v3→v2 projection 與後續回讀；§5.1(6) 採選項 1：`actor_class=legacy_workspace` 可在舊 role page 走舊 Router，但不建新 conversation、只用 workspace 模型；新 bot API 限制不變 | §5.1(6)、§11.4、§12.1 | §13 H1、H10、H11、B7、B8 | **已修訂（待複審）** |
| **P1-4** | generated/QA 不得繞過每步 route 重驗；非終態 job 先 reconcile | §12.3 改為 `planned/staged/generating/generated/qa` 全部先 `needs_reconcile`；人工恢復須以當前 route、bot/resolved/project digest、source/write target、成本、確認重新驗證；需要新付費／模型呼叫要重確認或另建 job；保留舊 domain 必須另提 versioned resolver 設計 | §12.3 | §13 H5、H6、H7 | **已修訂（待複審）** |
| **P1-5** | injective `safe_dir`；分離語法錯與 runtime unavailable；一致隔離政策；新檔 parent containment | `safe_dir = "sd_" + base64url(UTF-8(bot_id))`，解碼須等於 bot.yaml `id`，衝突／解碼失敗 quarantine；新檔只驗既有 parent realpath；§3.6 分 Layer 1（語法／contract，隔離該 bot；內建程式定義缺失才 fail closed）與 Layer 2（runtime availability，只影響該 bot/purpose）；寫入時才檢查 enabled 清單，載入不因模型停用而整份失敗；`PROVIDER_IN_USE` 阻擋刪除有引用的 provider | §2.5、§3.6、§4.4、§4.5、§5.6 | §13 J5–J9 | **已修訂（待複審）** |
| **P1-6** | non-role/executor usage；journal 對帳；已知成本保存；`max_calls` 併發語義 | `actor_type/actor_id` 主歸屬，`role_id` 明確 projection 映射，executor `bot_id=NULL`、不填假 digest；journal 對 executor 採 nullable bot 欄位 + required actor；`usage_ledger.journal_id` 對帳；已知成本後處理失敗仍記已知；`max_turns`（run）與 a2a task `max_calls`（CAS 原子計數）為硬上限，bot 層無跨 task `max_calls`，成本上限 best-effort | §7.5、§10.1、§10.2、§10.3、§10.4 | §13 G2–G8 | **已修訂（待複審）** |
| **P1-7** | 反例入測試矩陣；Phase 0 補 D12 並設 gate；§15 不自我標記關閉；附錄 B #4/#7 修正 | §13 新增 M 組與第二輪全部反例（F8–F14、D9–D12、E8–E11、H6/H7/H10/H11、I2/I4/I6/I8/I9、J5–J9、G3/G5/G7/G8、A10–A12、B7/B8、C8、K5）；§12.4 Phase 0 改 D1–D12 且 D10/D11/D12 未拍板不得 cutover；§15 標明為歷史紀錄；§14 逐項標狀態；附錄 B #4 分 actor 類型、#7 只對 tool 要求 tool manifest | §12.4、§13、§14、§15、附錄 B | §13 M1–M4、L2 | **已修訂（待複審）** |

### 16.4 D1–D12 第二輪狀態

| 決策 | 第二輪狀態 | v3 對應 |
|---|---|---|
| D1 | 設計關閉（待複審） | legacy projection 與 legacy_workspace 政策（§5.1(6)、§11.4、§12.1） |
| D2 | 設計關閉（待複審） | singleton model-only、custom binding 保留、resolved digest（§4.3、§5.2、§12.9） |
| D3 | 設計關閉 | 固定 scope + server-only history（§6） |
| D4 | 設計關閉 | 不接 herdr（§2.7） |
| D5 | 設計關閉 | 不建 `bot_memory`（§2.7） |
| D6 | 設計關閉（待複審） | recipient proposal 關聯、waiting_approval 後續、grantor（§7.4、§8.3、§8.5） |
| D7 | 設計關閉（待複審） | orchestrator 無全域 artifact 讀權，grantor 授權（§8.5） |
| D8 | 未關閉（流程 gate） | 退場條件與 active client 證明（§12.10） |
| D9 | 設計關閉（待複審） | principal 與 tombstone（§0.1、§12.9） |
| **D10** | **仍待業主拍板 + gate** | 保留並納入 precedence/digest；未拍板不得 cutover（§4.2、§12.4、§14） |
| **D11** | **仍待業主拍板 + gate** | best-effort 成本上限；`max_turns`/task `max_calls` 硬上限；hard cap 另案（§10.4、§14） |
| **D12** | **仍待業主拍板 + gate** | 建議保留 `bot_revisions`；已列 Phase 0（§3.5、§12.4、§14） |

### 16.5 第二輪非阻斷建議處置

| 建議 | 處置 |
|---|---|
| 1. §15 寫「5 項 P1」編輯錯誤；v3 標頭與 §16 寫第二輪「6 項 P1」 | §15 第一輪已更正為 6 項；v4 再更正第二輪為 7 項（§16 標頭、本文件標頭） |
| 2. `waiting_approval` 不應列終態；F6 用舊 `settle` | 已更正（§7.4 狀態機、附錄 C、§13 F6 用 apply/complete/reconcile） |
| 3. `LEGACY_CUTOFF` 取代 `PROPOSAL_NOT_FOUND` | 已採用（§5.6、§12.3、§13 H9） |
| 4. `bot_conversations.effective_bot_digest` 歷史語義 | 已明確為建立當下歷史值；每則訊息記當次 digest（§6.1(6)、§6.2） |
| 5. identity/display metadata 與安全 config digest 分開 | 已分 `display_digest`；只改 description 不 stale（§3.4、§13 A12） |
| 6. 移除未使用 `question` message kind | 已移除（`a2a_messages.kind` 為 brief/reply/evidence/rejection/reconcile_note，§7.4b） |
| 7. §11.1 主流程模型顯示名與 raw 不一致 | 已改白話顯示名 + 進階 raw（§11.1、§13 K5） |

### 16.6 仍待業主決策／不可宣稱事項

- **D10、D11、D12 尚未正式拍板**；三者未決前**不得 cutover**（§12.4、§14、§13 M1–M4）。
- D8 舊端點退場條件仍依賴 Phase 5 的 active client 證明。
- A2A 第二批仍為 `MANGO_A2A=1` 預設關閉；其 P0-2 設計已補，但可獨立延後。
- **本 v3 未經 k3.1-pro 複審，不得宣稱 APPROVE，也不得據此宣稱可進入實作。**

### 16.7 範圍決策（回應「A2A 可獨立延後」）

- **可獨立延後**：A2A / orchestrator（P0-2；§7.4、§7.4b、§8、§12.7）。
- **不可延後（Phase 1 共用契約，與 A2A 無關也必須先修）**：P0-1 的 `bot_chat_requests`、非空 owner journal UNIQUE、`fence_token`、journal↔usage 對帳；P1-1 digests/result type；P1-2 singleton/custom/tombstone/逐 tenant migration；P1-3 legacy DTO projection 與 legacy_workspace 政策；P1-5 safe_dir 與兩層錯誤分類；P1-6 actor 歸屬與成本語義。

### 16.8 修訂紀錄

| 版本 | 日期 | 摘要 |
|---|---|---|
| v1 | 2026-12-25 | 初稿 |
| v2 | 2026-12-25 | 第一輪 review response（§15）；7 P0 / 6 P1 |
| v3 | 2026-12-25 | 第二輪 review response（§16）：重做 chat/durable（P0-1）、A2A grant/output（P0-2）、digests/unavailable（P1-1）、singleton/custom/tombstone/逐 tenant migration（P1-2）、legacy DTO 與 workspace 政策（P1-3）、generated/QA reconcile（P1-4）、injective safe_dir 與兩層錯誤（P1-5）、usage/journal/預算語義（P1-6）、測試矩陣與 Phase 0 gate（P1-7）；§15 改標歷史紀錄 |

---
## 17. 第三輪 review response（k3.1-pro v3 複審逐條處置）

> 審查報告：`/tmp/role-agent-bot-k3-review-v3-20261225.md`（2026-12-25，Verdict = `REVISE`（已接近完成），1 組 P0、5 項 P1 + Optional）。
> 修訂版本：**v4**（2026-12-25），fallback 作者；之後仍由 k3.1-pro 複審。
> 狀態定義：**已修訂（待複審）**＝文件已給出可實作契約與驗收案例，但未經複審不得宣稱 APPROVE 或進入實作；**待業主拍板**＝決策未定，構成 gate。
> 本節不是實作許可，也不宣稱已 APPROVE。**v5 更正的 A2A route/policy 綁定、canonicalization（保序 vs 無序）與 `role_execution_context_digest` 見 §18；本節保留 v4 當時處置紀錄。**

### 17.1 第三輪總覽

- 第三輪確認 v2 的 **chat SQL / fencing P0 已關閉**（7 個 SQL blocks 可執行、同 request 多則 message 可寫、非空 owner journal 會被 UNIQUE 擋下）。
- 本輪修正 **1 組 P0（A2A grantor/三種 digest 的確認時序）** 與 **5 項 P1**（Phase 1 pre-cutover 單一權威、effective digest 移除 raw hash、idempotency digest/create-order、A2A waiting_job/max_calls、botId grammar/URL encoding），並採用 Optional 建議。
- **Phase 1 開工條件**（審查 §6）：本文件已修 P1-1/1-2/1-3/1-5 的設計契約並補反例測試；仍需 D1–D9 正式拍板與 k3.1-pro 複審通過才可開始 Phase 1。
- **Phase 0**：可進行（設計修正 + 決策）；**D10/D11/D12 仍是 Phase 2 cutover gate**。
- A2A（P0-1 與 P1-4）可獨立延後，flag 預設關閉；若拆成獨立文件，Phase 1 不必等 A2A P0 修完，但**不得建立/啟用 A2A tables/endpoints**。

### 17.2 P0 逐條處置

| 項 | 第三輪要求 | v4 處置 | 章節 | 驗收案例 | 狀態 |
|---|---|---|---|---|---|
| **P0-1** | grantor 必須在 **confirm 時** 確定（不得 apply 才決定）；拆分 `idempotency_digest` / `confirmation_digest` / `execution_digest`，公式不得互相賦值；apply 驗證操作者＝confirmed_by/grantor，不得靜默更換授權者；`request/payload/confirmed_digest` 契約一致；`grantor_route_fingerprint` 有 grant 必填；完成交易保存同一快照 | ① `grantor_principal = confirmed_by`（v1 無代理）；confirm 交易即寫 `grantor_principal`/`grantor_scope_json`/`grantor_route_fingerprint`/`grantor_grant_count` 並逐筆驗 grant；apply 只複製快照。② §7.1 定義三個 digest：`idempotency_digest`（穩定 client command，不含浮動模型）、`confirmation_digest`（confirm 凍結，含確認者/grantor/source/write/grant/capabilities/route/model/project digests/budget/TTL/hop + A2A envelope）、`execution_digest`（apply/worker 以同材料重算並必須相等）；`payload_digest` 移除，`a2a_tasks` 保存三個 digest。③ apply 操作者不同 → 403 `CONFIRMATION_ACTOR_MISMATCH` / `A2A_GRANTOR_MISMATCH`，需重新看 preview 並重新確認。④ `grantor_route_fingerprint` 由 `grantor_grant_count` CHECK 強制（>0 必填）。⑤ task/proposal 保存同一凍結快照，worker 只讀 task 快照 | §2.6(c)、§5.6、§7.1、§7.2、§8.3、§8.5、§8.6 | §13 D6–D9、D13、D14、D18、F15 | **已修訂（待複審）** |
| **P1-4** | apply 不可在 durable job 未完成時直接 completed；補 waiting_job/完成條件；單一 proposal 限制；`max_calls` SQL 欄位/語法 | ① task 加 `waiting_job` + `pending_job_id`：apply 啟動 job → waiting_job；job committed → completed；failed/cancelled → failed；needs_reconcile → needs_reconcile；stale → stale。② `output_contract.kind=proposal` 限制 `max_items=1`（否則 400 `A2A_OUTPUT_CONTRACT_UNSUPPORTED`）；`pending_proposal_id` 單一槽，waiting_approval 期間不得第二個 recipient proposal。③ `a2a_tasks.max_calls INTEGER NOT NULL CHECK (≥1)` 實欄；SQL `calls_started < max_calls` 可執行；counter + journal started + fence CAS 同一短交易。④ `usage_ledger_id` 改 INTEGER 對齊現行 rowid | §7.4、§7.5、§8.3、§10.4 | §13 D11、D15–D17、F11 | **已修訂（待複審）** |

### 17.3 P1 逐條處置

| 項 | 第三輪要求 | v4 處置 | 章節 | 驗收案例 | 狀態 |
|---|---|---|---|---|---|
| **P1-1** | Phase 1 pre-cutover 舊 Team 寫 bot store、舊 headless 仍讀 role YAML 的過渡矛盾；補單一權威與 derived projection | 採「**pre-cutover 單一舊權威 + derived read-only bot projection**」：Phase 1 舊 role YAML/全域 `assistant_model` 是執行與寫入權威；舊 Team/composer 只寫舊權威，成功後同步重建並在**每次寫入**驗證投影；Phase 1 `PUT /api/bots/:botId` 改 role 模型 → 409 `BOT_CUTOVER_REQUIRED`；`workspace-assistant` 只寫舊 assistant 再投影；`orchestrator` 例外可直接 model-only；custom 建 role 後投影；Phase 2 cutover 停止 projection、bot store 成唯一權威；舊 YAML 轉唯讀備份；SSOT 明載過渡規則 | §4.3、§5.6、§12.4、§12.5、§12.6、§12.9 | §13 I2、I8、I9、I10、I11、H3 | **已修訂（待複審）** |
| **P1-2** | `effective_bot_digest` 不得含 raw base/override hash（description-only 會改 digest、A12 必敗） | §3.4 公式升 `bot-effective-v3`，**移除** `base_digest`/`override_digest`；raw 檔 sha 只放 `bot_revisions` provenance；只 hash 安全／模型／權限／執行欄位；`display_digest` 獨立；集合欄位 hash 前字典序排序 | §3.4、§3.5 | §13 A12、A13、A14 | **已修訂（待複審）** |
| **P1-3** | idempotency digest 不混入浮動模型設定；修 create-before-resolve 與 unavailable digest | chat 拆 `idempotency_digest`（穩定 client payload，不含 resolved model/route/bot config）與 `execution_binding_digest`（當下 bot/route/model/project）；流程改「解析 + resolve → 算兩種 digest → SELECT/INSERT request」；`available:false` 不建立 request、不寫 idempotency state；`completed` 只看 idempotency_digest 回放（模型已改也不重跑）；`pending` 遇 binding 改變 → 409 `CHAT_EXECUTION_BINDING_CHANGED` | §2.6(a)、§6.2、§6.5、§7.1、§7.3 | §13 F15–F18 | **已修訂（待複審）** |
| **P1-4** | （同 P0 表 P1-4；本輪合併列出） | 見 17.2 | — | — | **已修訂（待複審）** |
| **P1-5** | 恢復 botId canonical grammar、≤128、HTTP percent-encoding；safe_dir 不能取代 route 驗證 | §2.5 恢復完整 grammar、長度 ≤128、整段 bot_id percent-encode、server decode 一次、拒絕未編碼 slash／雙重編碼／`%2e`／`%5c`／NUL／`.`／`..`／絕對路徑／超長；明確 safe_dir 只用於檔案映射與 quarantine，不代替 route/輸入驗證 | §2.5、§5.6 | §13 J6、J7、J10、J11 | **已修訂（待複審）** |

### 17.4 Optional 建議處置

| 建議 | 處置 |
|---|---|
| 1. 第二輪 P1 計數應為 7 非 6 | 已更正（本文件標頭、§16 標頭、§16.5） |
| 2. digest 前集合排序 | 已明確集合排序（§3.4）；**v5 更正**：只排序真正無序 set；`prompt_modules`/`skills`/`profiles` 保序（§18、§3.4、§13 A13/A15） |
| 3. conversation 狀態行為 | 已補：open 可 chat、archived 唯讀（409 `CONVERSATION_ARCHIVED`）、deleted 不進 prompt/不可新 chat（§6.1(7)、§6.3、§13 C9、F18） |
| 4. legacy 能力矩陣抽驗 | 已加入 §13 H12（allowed_tools/proposal_kinds/advisory_only 抽樣） |
| 5. grantor_route_fingerprint 有 grants 必填 | 已用 `grantor_grant_count` + CHECK 強制（proposal 與 task 皆有，§7.2、§7.4、§13 D14） |
| 6. 歷史章節可移附錄 | **延後**：本次保留 §15/§16 以便複審追溯；下次大改可移到附錄 |

### 17.5 決策與 gate 狀態

- D1–D9：v3 建議不變；**Phase 1 開工前需業主正式拍板**（審查 §6）。
- D10、D11、D12：仍待業主拍板；**未拍板前不得 cutover（Phase 2）**。
- 第三輪未要求新增決策項；本輪修正全是設計契約。

### 17.6 仍待決策與不可宣稱事項

- **本 v4 未經 k3.1-pro 複審，不得宣稱 APPROVE 或可進入實作。**
- D1–D9 未正式拍板前不得開工 Phase 1；D10–D12 未拍板前不得 cutover。
- A2A 可獨立延後（flag 關閉），但不得先建立/啟用 A2A tables/endpoints。
- 實作時仍需以真實專案環境跑 §13 全部測試（含 in-memory SQLite 反例與 fault injection）。

### 17.7 修訂紀錄（延伸 §16.8）

| 版本 | 日期 | 摘要 |
|---|---|---|
| v4 | 2026-12-25 | 第三輪 review response（§17）：A2A grantor 在 confirm 固定 + 三 digest 分離（P0-1）；Phase 1 pre-cutover 單一舊權威 + derived read-only projection（P1-1）；effective digest 移除 raw hash + 集合排序（P1-2）；chat idempotency/execution binding 分離與 resolve-before-create（P1-3）；A2A waiting_job/單一 proposal/max_calls 實欄與同交易（P1-4）；botId grammar/長度/HTTP percent-encoding（P1-5）；Optional 計數、conversation 狀態、legacy 能力抽驗、grantor CHECK 已納入；§16 更正 P1 計數 |

## 18. 第四輪 review response（k3.1-pro v4 複審逐條處置）

> 審查報告：`/tmp/role-agent-bot-k3-review-v4-20261225.md`（2026-12-25，Verdict = `REVISE`，1 組 P0、2 項 P1 + Optional）。
> 修訂版本：**v5**（2026-12-25），fallback 作者；之後仍由 k3.1-pro 複審。
> 狀態定義：**已修訂（待複審）**＝文件已給出可實作契約與驗收案例，但未經複審不得宣稱 APPROVE 或進入實作；**待業主拍板**＝決策未定，構成 gate。
> 本節不是實作許可，也不宣稱已 APPROVE。

### 18.1 第四輪總覽

- 第四輪確認 v3 的 P0（grantor 時序）與 P1-1…P1-5 **已關閉**；本輪只剩 digest/route 問題。
- 本輪修正：**P0-1**（A2A confirmation/execution digest 補上 sender+recipient route/policy/role execution context，confirm 前固定，recipient 不得 NULL，每個 side effect 前重驗）、**P1-1**（canonicalization 修正：prompt_modules/skills/profiles 保序，只有無序 set 排序；ResolvedBotModel.capabilities 排序）、**P1-2**（新增 `role_execution_context_digest` 並納入 route/chat/proposal/A2A/asset job/audit）。
- 同步修正 Optional：刪除 §4.3/§7.2 舊重複句與步驟、補 projection 多檔 rollback fault injection、更新 §13 標題、§11.1 digest 欄位名。
- **Phase 1 條件**：canonicalization 與 role execution context 為 Phase 1 共用契約，已修；仍需 k3.1-pro 複審與 D1–D9 正式拍板。
- **Phase 2 cutover**：仍需 D10/D11/D12 拍板；v4 的 projection 一致性、drain、generated/QA reconcile、legacy DTO/能力矩陣驗收保留。
- A2A 的 P0-1 可隨 A2A 獨立文件延後，但 Phase 3 建立/啟用 A2A tables/endpoints 前必須關閉。

### 18.2 P0 逐條處置

| 項 | 第四輪要求 | v5 處置 | 章節 | 驗收案例 | 狀態 |
|---|---|---|---|---|---|
| **P0-1** | A2A confirmation/execution digest 補 sender+recipient route fingerprint / policy digest；recipient 不得 NULL；confirm 前固定雙方 route/policy；confirm 後 profile/政策變更（放大或縮小）都要 stale；每個 side effect 前重驗；generic 與 A2A 不得有兩個「相同材料」 | ① §7.1 定義**唯一** `confirmation_digest` 公式：`base` ＋ `a2a extension`；base 加 `role_execution_context_digest`、`policy_digest`，A2A extension 明確含 sender/recipient 的 `route_fingerprint`、`policy_digest`、`role_execution_context_digest`、resolved model digest、recipient profile id/revision 等；§8.3 改為引用此公式，不再有專用公式。② `a2a_tasks.recipient_route_fingerprint` 改 NOT NULL，新增 sender/recipient policy digest、role context digest、recipient profile id/revision（均 NOT NULL）；`bot_proposals` dispatch 類新增 recipient route/policy/role context 欄位與 CHECK。③ confirm 前由 target validator 計算並驗證雙方 route/policy 寫入；confirm 凍結；apply 驗證操作者與重算 `execution_digest`。④ worker 在 claim、每次 artifact read、每次 proposal issue、每次 paid step 前重算雙方 route/policy/role context/execution_digest；變更即 `A2A_TASK_STALE`，零副作用；新權限或移除權限皆 stale。⑤ §9.2 route fingerprint material 納入 `role_execution_context_digest`、`policy_digest`、`profile_id/revision` | §7.1、§7.2、§7.4、§8.3、§8.6、§9.2 | §13 D19–D22、D6、D7、D13、D14 | **已修訂（待複審）** |

### 18.3 P1 逐條處置

| 項 | 第四輪要求 | v5 處置 | 章節 | 驗收案例 | 狀態 |
|---|---|---|---|---|---|
| **P1-1** | prompt_modules/skills 保留執行順序，不可當無序 set 排序；只排序真正 set；ResolvedBotModel.capabilities 排序；檢查所有 digest/hash 集合欄位；清 §4.3/§7.2 重複 | §3.4 明確分兩類：**保序** `prompt_modules` / `skills` / `profiles`（依 compiler/composer/auto-selection 順序，不排序、不 dedup；重複 id 由 validator 拒絕）；**無序** `capabilities.tools` / `capabilities.proposal_kinds` / `a2a.*.allow`（排序去重）。§4.1 `resolved_model_digest` v2 對 `capabilities` 排序去重；§8.3 requested_tools/kinds 視為無序 set，artifact_grants canonical 排序。刪除 §4.3 重複 bullet、§7.2 重複標題與舊步驟（833–837） | §3.4、§4.1、§7.2、§8.3 | §13 A13、A15、D22 | **已修訂（待複審）** |
| **P1-2** | role profile/overlay/hard boundaries/output_rules/skills 與 project skill overrides 納入 route/execution digest；新增 `role_execution_context_digest`（**v6 補 journal/usage 實欄，見 §19.3**） | §4.1 新增 `role_execution_context_digest`（effective role profile 執行欄位、overlay sha256、project `role_skills/stage_skills/stage_checker_skills` 實際套用者、compiled prompt modules/skills 依執行順序與內容 hash）與 `policy_digest`；明確 chat 不隱式 union headless skills、execute/review 才含對應專案 skills；display metadata 排除。納入 §9.2 route fingerprint、§6.5/§7.3 chat execution_binding_digest、§7.1/§7.2 proposal confirmation/execution、§7.4 a2a task（sender/recipient）、§7.6 asset job、§9.4 audit；§7.2 proposal 與 §7.4 task 新增對應欄位 | §4.1、§6.5、§7.1、§7.2、§7.3、§7.4、§7.6、§9.2、§9.4 | §13 A16、F19、D19、D20、D21 | **已修訂（待複審）** |

### 18.4 Optional 建議處置

| 建議 | 處置 |
|---|---|
| 1. 刪 §4.3 重複句、§7.2 舊版重複步驟 | 已刪除（§4.3、§7.2） |
| 2. Phase 1 多檔 projection 兩階段寫入/備份還原與 fault injection | 已補兩階段備份→atomic rename→驗證→失敗還原；中斷標 `projection_state='pending_rebuild'`；回 500 `PROJECTION_WRITE_FAILED`；§13 I12 |
| 3. §13 標題更新 | 已改「v5 已納入第四輪全部反例」 |
| 4. UI 進階診斷 digest 名詞 | 已改 `idempotency_digest` / `execution_digest`（§11.1） |
| 5. 歷史章節移附錄 | **延後**（保留 §15–§17 供複審追溯，不影響本輪安全結論） |

### 18.5 決策與 gate 狀態

- D1–D9：仍待業主正式拍板；**Phase 1 開工前必須拍板**（本輪 Phase 1 共用契約 blocker 已修，待複審）。
- D10、D11、D12：仍待業主拍板；**未拍板前不得 Phase 2 cutover**。
- 第四輪未新增決策項。

### 18.6 仍待決策與不可宣稱事項

- **本 v5 未經 k3.1-pro 複審，不得宣稱 APPROVE 或可進入實作。**
- Phase 1：D1–D9 未正式拍板前不得開工；Phase 3 A2A：P0-1 未複審關閉前不得建立/啟用 A2A tables/endpoints。
- Phase 2 cutover：D10–D12 未拍板前不可執行。
- SQL/摘要一致性檢查只證明文件層契約與 DDL 可執行，不等於 runtime 驗收。

### 18.7 修訂紀錄（延伸 §17.7）

| 版本 | 日期 | 摘要 |
|---|---|---|
| v5 | 2026-12-25 | 第四輪 review response（§18）：A2A confirmation/execution 統一公式＋sender/recipient route/policy/role context digests、recipient NOT NULL、每 side effect 前重驗（P0-1）；canonicalization 保序/無序明確化＋capabilities 排序＋重複清理（P1-1）；`role_execution_context_digest`/`policy_digest` 納入 route/chat/proposal/A2A/asset job/audit（P1-2）；Optional 多檔 projection rollback、§13 標題、§11.1 名詞 |

## 19. 第五輪 review response（k3.1-pro v5 複審逐條處置）

> 審查報告：`/tmp/role-agent-bot-k3-review-v5-20261225.md`（2026-12-25，Verdict = `REVISE`（小型 schema／文件同步），2 項 P1 + Optional）。
> 修訂版本：**v6**（2026-12-25），fallback 作者；之後仍由 k3.1-pro 複審。
> 狀態定義：**已修訂（待複審）**＝文件已給出可實作契約與驗收案例，但未經複審不得宣稱 APPROVE 或進入實作；**待業主拍板**＝決策未定，構成 gate。
> 本節不是實作許可，也不宣稱已 APPROVE。

### 19.1 第五輪總覽

- 第五輪確認 v4 的 P0 與 v5 的 P1-1/P1-2 **在設計公式層面已關閉**；只剩兩處 schema／文件同步：`bot_proposals` 缺 recipient profile 欄位、journal/usage 缺 role/policy digest 欄位。
- 本輪修正：**P1-1**（proposal 增 `recipient_profile_id` / `recipient_profile_revision` 並納入 dispatch CHECK，與 §7.1/§8.3/D19/D22 一致）、**P1-2**（採方案 A：`bot_call_journal` 與 `usage_ledger` 增 `role_execution_context_digest` / `policy_digest`，同交易寫入，executor/system 可 NULL）。
- 同步 Optional：D19 DB CHECK、§13 L1 明列新 digest、§7.6 `waiting_job` 對原 task confirmation/grantor 的重驗映射、§18 消費者清單加註。
- 核心安全設計不變；未重新開啟 v4/v5 已關閉事項。**v7 補齊 `bot_proposals` 的 `to_bot_id` / `to_bot_digest` / `to_resolved_model_digest` 與 §8.3.1 schema，見 §20。**

### 19.2 P1-1 逐條處置

| 項 | 第五輪要求 | v6 處置 | 章節 | 驗收案例 | 狀態 |
|---|---|---|---|---|---|
| **P1-1** | `bot_proposals` 補 `recipient_profile_id` / `recipient_profile_revision`（或等價 structured recipient JSON），並納入 dispatch CHECK；與 §7.1/§8.3/D19/D22 一致 | 採直接欄位：`bot_proposals` 新增 `recipient_profile_id TEXT`、`recipient_profile_revision INTEGER`；dispatch CHECK 擴充為必須同時有 `recipient_route_fingerprint`、`recipient_policy_digest`、`recipient_role_execution_context_digest`、`recipient_profile_id`、`recipient_profile_revision`；§7.2 確認規則 1 明寫 profile id/revision；apply 複製到 `a2a_tasks` 同一值（task 已 NOT NULL）；§8.3 target validator/preview 同步 | §7.2、§8.3 | §13 D19、D22、D23 | **已修訂（待複審）** |

### 19.3 P1-2 逐條處置（採方案 A）

| 項 | 第五輪要求 | v6 處置 | 章節 | 驗收案例 | 狀態 |
|---|---|---|---|---|---|
| **P1-2** | §4.1 要求 journal/usage 保存 `role_execution_context_digest` / `policy_digest`，但 `bot_call_journal` 與 §10.2 usage 欄位沒有；補欄位並同交易寫入，或定義單一歷史 snapshot 參照 | **採方案 A（補欄位並對齊所有文件）**：① `bot_call_journal` 新增 `role_execution_context_digest TEXT`、`policy_digest TEXT`；規則 7 明定 bot actor 的 `started`/`finished` 都帶當次兩個 digest，executor/system 有 context 才填、否則 NULL（不得造假）。② `usage_ledger` 新增同兩欄位；§10.2 欄位表 + note 明定與 journal 同交易、值一致。③ `recordAssetJobCall()` / `recordUsage()` 同一交易寫 journal + usage + 兩個 digest（§7.6、§10.5）；任一失敗 → `needs_reconcile`。④ §4.1 消費者清單加註欄位所在；附錄 B #4、§13 C6/G5/L1/D23 同步斷言。⑤ 不採用方案 B（不需另建歷史 route snapshot 表） | §4.1、§7.5、§7.6、§10.2、§10.5、附錄 B | §13 C6、G5、L1、L4、D23 | **已修訂（待複審）** |

### 19.4 Optional 建議處置

| 建議 | 處置 |
|---|---|
| 1. D19 納入 DB CHECK | 已納入（`bot_proposals` dispatch CHECK 含 recipient profile id/revision；§13 D19） |
| 2. §13 L1 明列新 digest | 已改為明列 `effective_bot_digest` / `resolved_model_digest` / `project_config_digest` / `role_execution_context_digest` / `policy_digest` / `route_fingerprint` |
| 3. §7.6 補 `waiting_job` 對原 task confirmation/grantor 的重驗映射 | 已補：A2A 啟動的 job 每次付費步驟讀回原 task 凍結的 `confirmation_digest`/`execution_digest`/grantor/sender+recipient route·policy·role context 與 recipient profile revision，重算比對；漂移 → job `needs_reconcile` + task `stale`（零新付費） |
| 4. §18 P1-2 消費者清單與 §4.1 同步 | 已在 §18.3 P1-2 加註「v6 補 journal/usage 實欄，見 §19.3」；實際欄位與清單在 §4.1、§7.5、§10.2 對齊 |
| 5. 未來 review response 可改放獨立附錄 | **延後**（本輪仍依指示新增 §19）；下一次大改可把 §15–§19 移到獨立審查附錄，正文只留有效契約 |

### 19.5 決策與 gate 狀態

- **Phase 1**：本輪兩項 schema 同步已修；完成 k3.1-pro 複審與 **D1–D9 正式拍板**後可按 v5 的 derived projection 方案開始。
- **Phase 2 cutover**：仍需 **D10/D11/D12 正式拍板**；保留 v5 的 pre-cutover 單一權威、逐次投影驗證、drain、generated/QA reconcile、legacy DTO/能力矩陣驗收。
- **Phase 3 A2A**：v4 route/policy P0 設計上已關閉，但實作前需完成本輪 P1-1 的 recipient profile schema（已補）與複審。

### 19.6 仍待決策與不可宣稱事項

- **本 v6 未經 k3.1-pro 複審，不得宣稱 APPROVE 或可進入實作。**
- Phase 1 前 D1–D9 未拍板不得開工；Phase 2 前 D10–D12 未拍板不得 cutover。
- A2A tables/endpoints 必須等 P0/P1 設計複審關閉後才可建立；目前仍為 flag 關閉的獨立批次。
- SQL 對帳與 DDL 可執行只證明文件契約，不等於 runtime 驗收。

### 19.7 修訂紀錄（延伸 §18.7）

| 版本 | 日期 | 摘要 |
|---|---|---|
| v6 | 2026-12-25 | 第五輪 review response（§19）：`bot_proposals` 增 recipient profile id/revision 並納入 dispatch CHECK（P1-1）；`bot_call_journal` 與 `usage_ledger` 增 `role_execution_context_digest` / `policy_digest` 並同交易寫入、executor/system nullable（P1-2）；Optional D19 CHECK、L1 明列 digest、§7.6 waiting_job 重驗映射、§18 加註 |

## 20. 第六輪 review response（k3.1-pro v6 複審逐條處置）

> 審查報告：`/tmp/role-agent-bot-k3-review-v6-20261225.md`（2026-12-25，Verdict = `REVISE`（只剩 1 組 recipient schema 同步），1 項 P1 + Optional）。
> 修訂版本：**v7**（2026-12-25），fallback 作者；之後仍由 k3.1-pro 複審。
> 狀態定義：**已修訂（待複審）**＝文件已給出可實作契約與驗收案例，但未經複審不得宣稱 APPROVE 或進入實作；**待業主拍板**＝決策未定，構成 gate。
> 本節不是實作許可，也不宣稱已 APPROVE。

### 20.1 第六輪總覽

- 第六輪確認 v5 兩項 P1 與 Optional 已關閉，核心安全設計不需再改；只剩 `bot_proposals` 的 recipient bot/model digest 欄位同步。
- 本輪修正 **P1-1**：`bot_proposals` 新增 `to_bot_id`、`to_bot_digest`、`to_resolved_model_digest`；dispatch CHECK 擴充為 8 個 recipient 欄位全 NOT NULL；confirm 前固定、apply 原樣複製到 `a2a_tasks`；D19/D22/D23 加缺 digest 拒絕反例。
- Optional：新增 §8.3.1 machine-readable A2A recipient extension schema（D19/D22/D23/L4 由它產生對帳測試）；附錄 A 補 proposal→task `to_bot_*` mapping；`bot_call_journal` 加 bot actor DB CHECK；未來歷史章節搬遷延後（本輪依指示新增 §20）。

### 20.2 P1 逐條處置

| 項 | 第六輪要求 | v7 處置 | 章節 | 驗收案例 | 狀態 |
|---|---|---|---|---|---|
| **P1-1** | `bot_proposals` 補 `to_bot_id`、`to_bot_digest`、`to_resolved_model_digest`（或 structured JSON），納入 dispatch NOT NULL CHECK；confirm 前固定、apply 原樣複製到 `a2a_tasks`；D19/D22/D23 增加缺 digest 拒絕反例 | ① `bot_proposals` 新增 `to_bot_id TEXT`、`to_bot_digest TEXT`、`to_resolved_model_digest TEXT`；dispatch CHECK 擴充為 §8.3.1 `required_on_dispatch` 全部 8 欄 NOT NULL（`to_bot_id`、`to_bot_digest`、`to_resolved_model_digest`、`recipient_route_fingerprint`、`recipient_policy_digest`、`recipient_role_execution_context_digest`、`recipient_profile_id`、`recipient_profile_revision`）。② §7.2 確認規則明定 confirm 前寫入 sender（`bot_id` / `effective_bot_digest` / `resolved_model_digest` = sender a2a_summary）與 recipient 全欄；dispatch 的 `resolved_model_digest` 不得當 recipient digest。③ apply 只從 server 驗證過的 proposal target/recipient snapshot 複製 `to_bot_*` 到 `a2a_tasks`，client 不可另送，proposal/task 所有 recipient 欄位欄逐一相同。④ §8.3 target validator/executor/preview 同步；新增 §8.3.1 machine-readable schema。⑤ §13 D19/D22/D23 加缺欄 INSERT 反例（`to_bot_id` / `to_bot_digest` / `to_resolved_model_digest` / 任一 recipient 欄位）；L4 由 JSON schema 產生測試 | §7.2、§8.3、§8.3.1、附錄 A | §13 D19、D22、D23、L4 | **已修訂（待複審）** |

### 20.3 Optional 建議處置

| 建議 | 處置 |
|---|---|
| 1. `bot_call_journal` 對 bot actor 的 role/policy 加 DB CHECK | 已加：`CHECK (actor_type NOT IN ('bot','orchestrator') OR (role_execution_context_digest IS NOT NULL AND policy_digest IS NOT NULL))`；executor/system 仍可 NULL；§7.5 規則 7、§10.2、§13 D23 同步 |
| 2. 用 machine-readable extension schema 產生 D19/D22 測試 | 已新增 §8.3.1 `a2a-recipient-extension-v1` JSON（`required_on_dispatch` 8 欄、recipient/sender column mapping）；D19/D22/D23/L4 明定由它產生 |
| 3. 附錄 A 補 `to_bot_*` mapping | 已補 Proposal→task recipient snapshot 映射列（`to_bot_id`/`to_bot_digest`/`to_resolved_model_digest` 與 8 個 recipient 欄、sender 三欄來源） |
| 4. 未來 review response 移出正文 | **延後**（本輪依指示新增 §20）；下次可把 §15–§20 移到獨立審查附錄 |

### 20.4 決策與 gate 狀態

- **Phase 1**：recipient schema 同步已完成（`bot_proposals` 為 Phase 1 table）；待 k3.1-pro 複審與 **D1–D9 正式拍板**後可按既定 derived projection 方案開始。
- **Phase 2 cutover**：仍需 **D10/D11/D12 正式拍板**；保留投影一致性、drain、generated/QA reconcile、legacy DTO/能力矩陣驗收。
- **Phase 3 A2A**：route/policy P0 設計已關閉；本輪補齊 recipient digest schema 後仍待複審，才可實作並執行 D19–D23 驗收。

### 20.5 仍待決策與不可宣稱事項

- **本 v7 未經 k3.1-pro 複審，不得宣稱 APPROVE 或可進入實作。**
- Phase 1 前 D1–D9 未拍板不得開工；Phase 2 前 D10–D12 未拍板不得 cutover。
- A2A tables/endpoints 仍為 flag 關閉的獨立批次，需複審關閉後才可建立/啟用。
- SQL 反例與 DDL 可執行只證明文件契約，不等於 runtime 驗收。

### 20.6 修訂紀錄（延伸 §19.7）

| 版本 | 日期 | 摘要 |
|---|---|---|
| v7 | 2026-12-25 | 第六輪 review response（§20）：`bot_proposals` 補 `to_bot_id` / `to_bot_digest` / `to_resolved_model_digest` 並納入 dispatch 8 欄 NOT NULL CHECK；confirm 前固定、apply 原樣複製到 `a2a_tasks`；新增 §8.3.1 machine-readable schema；`bot_call_journal` 加 bot actor DB CHECK；附錄 A 補 mapping；D19/D22/D23 加缺 digest 反例 |

## 附錄 A：新模組 ↔ 既有檔案對應表

| 新增／修改 | 位置 | 依賴的既有實作 |
|---|---|---|
| Bot registry 載入 | `core/runtime/bot-registry.ts`（新） | `core/engine/override-resolver.ts`（base/override 雙層）、`core/runtime/yaml-guard.ts`（樂觀鎖）、`shared/model-binding.ts` |
| `requireBotId()` | `ui/api/utils.ts`（新增函式，**不**改既有 `requireParam`） | 既有 `validateRoleRef` 概念 |
| Bot 模型解析 | `core/runtime/bot-model.ts`（新） | `core/runtime/model-binding.ts`、`core/runtime/model-catalog.ts`（已啟用模型清單）、`core/runtime/credentials-store.ts` |
| Strict binding validator | `shared/bot-model-binding.ts`（新） | `shared/model-binding.ts`（之後才呼叫） |
| Router bot 維度 + 無條件規則 | `core/runtime/assistant-harness-router.ts`（改） | 現有 profile/route/fingerprint |
| Scope bot 維度 | `shared/harness-scope.ts`（改；`HARNESS_SCOPE_VERSION` → 3，**舊 API 仍收 2**） | 現有 resolver / contextKey 材料 |
| Responder 模型來源 | `core/runtime/harness-responder.ts`（改） | 現有 prompt builder / tool loop / `PROMPT_LIMITS` |
| Headless 模型來源 | `core/engine/state-machine.ts`、**`core/engine/task-runner.ts`（checker 不得沿用 maker）**、`core/engine/video-pipeline.ts`、`core/eval/eval-runner.ts`（改） | 現有 `resolveMakerStageModel` / `resolveCheckerModel` / `applyProjectRoleConfig` |
| 提案落地 | `ui/api/harness-v2-routes.ts`（改）+ `bot_proposals` | 現有 `tryBuildProposal` / `executeProposal` / `PAYLOAD_KEYS` / `requireScopeVersion` |
| 用量 | `core/db/catalog-db.ts`（`recordUsage` 的 `?? 0` 修正、`recordAssetJobCall` 擴充、`migrateBotColumns`） | 現有 `ensureTableColumn` / `migrateStage4AColumns` / `summarizeUsage` |
| Durable job | `core/runtime/asset-version-jobs.ts`（擴充綁定欄位） | 現有 CAS `transitionAssetJob` / `IDEMPOTENCY_CONFLICT` / `needs_reconcile` / `refreshRouteBinding` |
| A2A（第二批） | `core/runtime/a2a-broker.ts`（新）、`ui/api/a2a-routes.ts`（新，flag 控制） | `core/runtime/assistant-tools.ts`（tenant 邊界 / hash 驗證）、`asset-version-jobs.ts`（durable 紀律） |
| Orchestrator（第二批） | `ui/api/orchestrator-routes.ts`（新，flag 控制） | `core/runtime/run-manager.ts`（生命週期參考，不共用狀態） |
| Runtime adapter | `core/runtime/bot-runtime/*`（新；v1 只有 `inprocess-pi`） | `core/runtime/agent-factory.ts`、`core/runtime/harness-responder.ts` |
| UI | `ui/web/src/BotRail.tsx`、`HarnessChatRail.tsx`、`harnessRail.ts`、`components/AssistantRouteBar.tsx`、`components/AssistantModelSelect.tsx`、`WorkspaceContext.tsx`（改） | 現有 scope readiness / bucket / proposal card |
| Proposal→task recipient snapshot 映射 | `ui/api/harness-v2-routes.ts` `executeProposal()`（A2A 分支） | `bot_proposals.to_bot_id` → `a2a_tasks.to_bot_id`；`to_bot_digest` → `to_bot_digest`；`to_resolved_model_digest` → `to_resolved_model_digest`；`recipient_route_fingerprint` / `recipient_policy_digest` / `recipient_role_execution_context_digest` / `recipient_profile_id` / `recipient_profile_revision` 逐一複製（server 驗證，client 不可另送）；sender：`bot_id` / `effective_bot_digest` / `resolved_model_digest` → `from_bot_id` / `from_bot_digest` / `from_resolved_model_digest` |
| 測試 | `tests/bot-*.test.ts`、`tests/a2a-*.test.ts`（新） | `tests/helpers/*`、既有 harness 測試；A2A extension 對帳由 §8.3.1 JSON schema 產生 |

> **a2a_\* 表（`a2a_tasks` / `a2a_messages` / `a2a_artifacts`）與 `dispatch_a2a_task` 只在 Phase 3（flag `MANGO_A2A=1`）建立與啟用；v1 migration 不建立這些表，也不註冊相關端點。**

## 附錄 B：實作時的硬性檢查清單（PR review 用）

1. 有沒有任何地方讓 client 決定權限、模型、sender 身份或 history 內容？（必須沒有）
2. 有沒有任何 fallback 會讓 bot 借到別的模型／別的 bot 的權限？（必須沒有；「已配置但無效」只能 unavailable）
3. 所有 mutation / 付費 / a2a 是否都經過「提案 → 人確認（digest）→ apply」單一路徑？（必須是）
4. proposal / task / job / usage / audit 是否保存對應的修訂 digest？**依 actor 類型分開要求**：
   - bot actor（role bot / workspace-assistant / orchestrator）：`effective_bot_digest` + `resolved_model_digest` + `project_config_digest`（有模型解析時）+ `role_execution_context_digest` + `policy_digest` + `route_fingerprint` + `source_scope` + `write_target`；逐呼叫的 `bot_call_journal` 與 `usage_ledger` 也必須保存兩個 digest（§7.5、§10.2）；
   - executor / system actor：`actor_type` + `actor_id` 必填、`bot_id` NULL、不要求也不得填假的 `effective_bot_digest`/`route_fingerprint`；若有模型呼叫則必須有 executor alias 解析的 `resolved_model_digest`；有 role/policy context 時填 `role_execution_context_digest` / `policy_digest`，否則 NULL；
   - 非模型類的 system 稽核（如 reconcile 標記）：只要求 `actor_type/actor_id` 與 `tenant_id`。
5. 狀態轉移是否用 CAS + `fence_token`、是否有 lease/attempt、crash 是否 `needs_reconcile` 且零自動重試？（必須是）
6. 未知成本是否保持 `NULL`（不得 `?? 0`）？已知成本是否在後處理失敗時仍保存？（聚合必須避免把 NULL 當 0）
7. 新的 capability 是否登記在正確的 registry？**分型**：tool 登錄 `registry/harness-router/tools.yaml` 與 Layer 0 能力表；proposal kind 登錄 `HARNESS_PROPOSAL_KINDS` 白名單；`dispatch_a2a_task` 屬受控 command，走 §5.5 政策列，**不**強迫登入 tool manifest（bootstrap 也不得要求非 tool 項目在 tool manifest）
8. bot 安全六條規則是否無條件執行（不依賴 profile 宣告）？安全 prompt 段是否不可刪？
9. a2a payload 是否只帶結構化能力請求與 typed artifact grants（無對話原文、無 tools/proposals 物件、無 `visibility`）？orchestrator 是否沒有取得任何 artifact 內容讀權？
10. 錯誤訊息是否為可行動的繁體中文？`responderMode` 是否據實（offline 不得回 `model`）？
11. 是否同步更新 `docs/CONSTITUTION-SSOT.md`（§9、§10.5、§11）與 `docs/HARNESS-ROUTER-ARCHITECTURE.md`？（SSOT §11.7）
12. `safe_dir` 是否 injective（可回推原 bot_id）？registry 語法錯誤是否只隔離該 bot，而 runtime availability 只影響該 bot/purpose？
13. 所有 UNIQUE 鍵是否全由 NOT NULL 欄位組成（不依賴 SQLite NULL 語義）？
14. 三個 digest 是否分開且不互相賦值？`idempotency_digest` 不含浮動模型設定；`confirmation_digest` 在 confirm 凍結並含 grantor；`execution_digest` 於 apply/worker 重算且必須相等？apply 操作者是否＝confirmed_by/grantor？
15. Phase 1 pre-cutover 是否只有一個可寫權威（舊 role YAML／assistant_model），bot store 只是 derived read-only projection 且每次舊寫入都驗一致？role bot 的直接 `PUT /api/bots/:botId` 是否回 `BOT_CUTOVER_REQUIRED`？
16. botId 是否有 grammar + 長度 ≤128 + HTTP 整段 percent-encoding + decode 一次與拒絕穿越輸入？safe_dir 是否只用於檔案映射？
17. A2A proposal apply 若啟動 durable job，task 是否進 `waiting_job` 而非直接 completed？`max_calls` 是否為實欄且 counter+journal started+fence 同交易？
18. `effective_bot_digest` 是否不含 raw base/override 檔 hash；只有真正的無序 set 排序，`prompt_modules` / `skills` / `profiles` 是否保持順序？`ResolvedBotModel.capabilities` 是否排序去重？
19. `confirmation_digest` 是否只有 §7.1 一個公式（base + a2a extension）？A2A 是否在 confirm 前固定 sender+recipient 的 route/policy/role context digest（recipient 不得 NULL）？apply 與每個 side effect 前是否重算 `execution_digest` 並在變更（含權限放大）時回 stale？
20. `role_execution_context_digest` 是否涵蓋 role profile/overlay/hard boundaries/output rules/skills 內容與實際套用的 project skill overrides，並納入 route、chat binding、proposal/A2A、asset job 與 audit？display metadata 是否排除？
21. Phase 1 多檔 projection 是否兩階段備份/atomic rename/失敗還原，並以 `pending_rebuild` 防止半寫設定被執行？

## 附錄 C：術語（避免混淆）

| 術語 | 定義 |
|---|---|
| **replay（回放）** | 對**已終態**的實體（同 key + 同 digest）回傳既有結果，不重新執行 |
| **idempotent retry（冪等重試）** | 對**尚未執行**的請求（同 key + 同 digest）重送，server 回放或接續同一 attempt |
| **`IDEMPOTENCY_CONFLICT`** | 同 key + **不同** digest → 409 |
| **`needs_reconcile`** | 執行中斷或付費結果不明，需人工對帳；**零自動重試**（非終態） |
| **a2a 終態** | `completed` / `failed` / `cancelled`；`rejected` / `expired` / `stale` 為確認前或衍生終態；**`waiting_approval` 與 `waiting_job` 都不是終態** |
| **`effective_bot_digest`** | base ⊕ tenant override 的 canonical merged config 雜湊（安全相關欄位；不含 display metadata） |
| **`display_digest`** | 顯示用 metadata（display_name/description）雜湊；不用於 stale 判斷 |
| **`resolved_model_digest`** | 已解析模型（purpose/provider/model/thinking/max_tokens/source/capabilities）＋ bot/project digest 的雜湊（§4.1） |
| **`project_config_digest`** | 專案模型覆寫（`role_bindings` / `stage_models` / `checker_stage_models`）的雜湊；無專案時固定常數 |
| **`role_execution_context_digest`** | role profile/overlay/hard boundaries/output rules/skills 內容、實際套用的 project skill overrides 與編譯後 prompt modules/skills 的雜湊（依 purpose，保序；§4.1） |
| **`policy_digest`** | harness registry revision、Layer2 rules、brand policy、Pi base gate、tool manifest 的雜湊（§4.1） |
| **保序／無序** | `prompt_modules`、`skills`、`profiles` 保序；`capabilities.*`、`a2a.*.allow`、`requested_*`、`ResolvedBotModel.capabilities` 為無序 set（hash 前排序去重） |
| **`fence_token`** | owner 列的單調整數；每次 claim／續約遞增；所有 side-effect 與 commit 以 CAS 比對，阻擋過期 worker 續作 |
| **`idempotency_digest`** | 穩定 client command/payload 的雜湊；不含浮動模型設定；同 key 同 digest 回放／接續，不同為 conflict |
| **`confirmation_digest`** | 人確認時凍結的完整內容＋grantor＋scope＋route/model/config digests＋budget/TTL/hop；任何變更即 stale |
| **`execution_digest`** | apply／worker 當下以相同材料重算，必須等於 `confirmation_digest` |
| **grantor** | 有權讀並可將 immutable ref 分享給 recipient 的主體；**confirm 時＝confirmed_by**，apply 不得更換 |
| **derived bot projection** | Phase 1 pre-cutover 由舊 role YAML／assistant_model 衍生的唯讀 bot 視圖；不是第二個可寫真相 |
| **`waiting_job`** | A2A task 等待 durable job 終態的狀態；job committed 才 completed |
| **`owner_type/owner_id`** | call journal 的非空歸屬（chat/proposal/a2a_task/asset_job/headless），取代 nullable `task_id` 唯一鍵 |
| **`model_source`** | `ResolvedBotModel` 的實際來源（bot purpose override / bot primary / project stage model / project role binding） |
| **principal** | `(tenant_id, bot_id)`；registry key 只是模板 |
| **execution actor** | virtual / deterministic executor；不是 bot，不需模型 binding，以 `actor_type='executor'` 歸屬 |

---

**本提案為設計文件（v7，2026-12-25）：未修改任何實作程式、未新增 migration、未呼叫任何真實 provider API、未輸出任何金鑰／憑證。v7 尚未經 k3.1-pro 複審，不得宣稱 APPROVE；Phase 1 需 D1–D9 拍板、Phase 2 cutover 需 D10/D11/D12 拍板。**
