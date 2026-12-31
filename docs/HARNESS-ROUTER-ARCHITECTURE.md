# MANGO-PI AI 助理 Harness Router 架構設計（v1.1，經 k3.1-pro 審查修訂）

> 狀態：Stage 0 設計定案（2026-12-25，v1.2；k3.1-pro 第三輪 verdict = APPROVE）；Stage 1 純 Router Core 已實作；Stage 2 responder/tool executor/apply binding 已實作；Stage 3 Harness UI 與五個 profiles 已實作；Stage 4A Asset Version／Durable Job／RenderAdapter 基礎已實作並完成 k3.1-pro 驗收修正；Stage 4B Assets 影像工作路徑第一版（mock/API/UI/lineage/compare）已實作（2026-12-25；真實 provider 冒煙腳本已備（scripts/asset-provider-smoke.ts，需業主憑證與明確同意）；人工 UAT 待業主）；Phase 2A/2B bot-aware read path 與 headless resolver（flag 預設關閉）、Phase 2C bot authority cutover 協定與 cutover 後單一權威實作已落地；**2026-12-26 已對真實 tenant `self-portfolio` 執行 cutover（reverse 未執行）**
> 核心定位：AI 助理 Harness Router 是 MANGO-PI 的差異化核心，不是通用 coding-agent 的 AGENTS.md／skill 自動掃描，也不是一般設定頁。
> 審查紀錄：`kimi-coding/k3.1-pro` 第一輪 = **REVISE**；第二輪剩 Layer 0 權限上限與 write_target 綁定兩點，已於 v1.2 補齊；第三輪 verdict = **APPROVE**。可進 Stage 1。
> 實作要求：每個階段的實作與權限變更，必須在同一變更同步更新 `docs/CONSTITUTION-SSOT.md`，不可先做再回填。
> **2026-12-25 Phase 0 角色 Agent Bot 定案**：角色 Agent Bot 重構設計（`docs/ROLE-AGENT-BOT-REDESIGN-PROPOSAL.md` v7，k3.1-pro 第 7 輪 APPROVE）與 D1–D12 正式決策（`docs/ROLE-AGENT-BOT-DECISIONS.md`）已拍板；本 Router 架構將在 Phase 2 後以 `bot_id` 作為身份輸入，profile 只作能力模板。
> **2026-12-25 Phase 1 pre-cutover 已實作**：bot registry／derived read-only projection／ResolvedBotModel／bot DB tables／Phase 1 唯讀 bot API／server conversation／usage NULL 修正已完成；**舊 role YAML／assistant_model 仍是唯一寫入與執行權威，Router/responder/headless 尚未切成 bot-aware（Phase 2），不得宣稱 cutover 完成。** 詳見 SSOT §12.6。
> **2026-12-26 Phase 2A/2B 已實作（flag `MANGO_BOT_ROUTER` 預設關閉，非 cutover）**：2A bot-aware context/chat/apply/capabilities read path；2B headless resolver 收斂（state-machine/task-runner/video/visual-production/eval；checker 分離、D10 precedence、projection drift fail closed、usage/digests）。
> **2026-12-26 Phase 2C 已實作（cutover 協定＋cutover 後單一權威；預設仍 pre-cutover；2026-12-26 已對真實 tenant `self-portfolio` 執行 cutover，reverse 未執行）**：明確 cutover state（`<tenantsRoot>/.bot-cutover/state.json`）、前置檢查／備份／drain／apply／reverse 協定（`core/runtime/bot-cutover{,-state}.ts`、`scripts/bot-cutover.ts` 安全預設拒絕破壞性操作）、cutover 後 Team／composer／proposal 寫入委託 bot store（`core/runtime/bot-store-writes.ts`）、舊 pending／舊提案 409 `LEGACY_CUTOFF`、非終態 asset job 標 `needs_reconcile`（不得沿舊 fingerprint 續跑；恢復須重驗當前 route／digest／成本／確認）、cutover 後 flag off 不讀舊模型（legacy API 仍讀 bot store 並標 `authority_source=bot_store`）。詳見 SSOT §12.6。
> **2026-12-26 Phase 2C fresh-review v2 修正**：加入 deployment lock（`core/runtime/process-lock.ts` + `bot-cutover-lock.ts`）序列化 cutoff／drain／apply／reverse／proposal／asset job／bot store／舊投影交易；state I/O 錯誤 fail closed；reverse 全交易補償與 post-seed 失敗明確失敗；另五處 review 反例與回歸測試已補（詳見 SSOT §12.6）。
> **2026-12-26 Phase 2C fresh-review v3 修正**：apply finalization（audit.jsonl＋per-tenant bot_audit_log＋clear preparing）改為交易式：失敗完整撤銷 state／audit／精確 row id 並還原 preparing，回 `CUTOVER_FINALIZATION_FAILED`；rollback 不完整（如 state remove 失敗）回 `CUTOVER_FINALIZATION_ROLLBACK_FAILED`（applied:true）且重跑 apply 可冪等續行 finalization；reverse tenant audit 以實際 row id 即時註冊 undo。
> **2026-12-26 Phase 2C 真實 cutover 前 gates（v4 後補）**：H1 全頁舊 v2 DTO fixture（9 pages；cutover 前後舊必填欄位逐欄存在、bot/models additive only、legacy_workspace 能力矩陣不退化；tenant-less setup 誠實 unavailable 不讀舊模型）、H9 多 process／多 app cutoff→drain（舊 pending/chat/apply 409 `LEGACY_CUTOFF`、page/asset job/state 一致）、`scripts/bot-cutover.ts` 納入正式 typecheck、`docs/ROLE-AGENT-BOT-CUTOVER-RUNBOOK.md`。仍未對真實 tenant 執行 cutover。

---

## 0. 決策摘要（v1.1）

1. 建立獨立的 **Assistant Harness Router**（型別命名用 `AssistantHarnessProfile` / `AssistantResolvedRoute` / `AssistantRouteLayer`），避免與 Pi 底座的 `HarnessEffectiveConfig` 混淆；UI 可稱「AI 助理工作模式」，Pi 設定仍稱「Pi 底座」。
2. 四層責任：Layer 0 Scope/Policy → Layer 1 明確 profile 選擇 → Layer 2 deterministic capability overlay → Layer 3 線性 TaskPlan（第一版不做獨立 `/plan/execute` 或 DAG 引擎）。
3. 第一版只落地 **5 個 profile**，避免假能力：
   - `general-advisory`
   - `content-collab`（承接現有文字／情報／回填提案）
   - `config-assistant`（Setup／Team／專案配置提案；助理模型位置仍依 SSOT §9.5）
   - `visual-asset-workspace`（Assets + 美術設計／視覺工作）
   - `visual-qa`（正式視覺品檢）
4. Assets 頁不是唯讀：**Assets + 美術設計** 可以看圖、分析、修改、重生、建立新版本、比較、QA 與保存血緣；但所有修改都必須經 proposal、確認、不可變版本與 durable job。
5. 生成與取消的語意改為誠實契約：付費呼叫前先落盤 durable job，未 commit 前不能成為正式可見版本；取消只承諾 best effort，所有成本與孤兒輸出可稽核。
6. 跨工作／跨 scope 不得取權限聯集後執行：第一版只能做授權過濾後的唯讀 evidence aggregation 或 handoff；寫入另一個專案／角色必須切換到該 scope 重新解析與確認。
7. 本文件與 `docs/CONSTITUTION-SSOT.md` §十一必須同時為最終真相；本文件是從屬規格，SSOT 是最高原則。

### 0.1 Phase 0 Role Agent Bot 接入（2026-12-25 定案；Phase 1 尚未實作）

- **Bot 是身份**：Phase 2 後每個 role bot 有自己的 `bot_id`、`ResolvedBotModel`、prompt/skills、capability policy、fixed-scope conversation、A2A inbox/outbox、usage 與 audit；profile 只是能力模板，不再是助理身份。Phase 1 先建 derived read-only projection，舊 role YAML／assistant_model 仍是唯一寫入權威。
- **Router 輸入與規則**：route 必須帶 `bot_id`，server 從 bot 推導 canonical role/scope；bot 無條件規則（role/scope 一致、orchestrator singleton、checker 無 mutation、模型能力、A2A grant、budget）不可由 profile 省略；最終權限仍是 Layer 0 ∩ bot 上限 ∩ profile template ∩ Layer 2 ∩ Pi base，只能收窄不能放大。
- **Digest**：route fingerprint／confirmation／execution／job／usage 必須包含 `effective_bot_digest`、`resolved_model_digest`、`project_config_digest`、`role_execution_context_digest`、`policy_digest`（依 proposal §4.1／§9.2 定義）；舊 fingerprint domain version 與新的 bot domain version 分版，display-only metadata 不進安全 digest。
- **Conversation**：固定 scope_kind（tenant/brand/campaign，tenant 不是 wildcard），建立後不可變；history 只由 server 讀取，禁止 client history 合流；A2A handoff 只傳 task／artifact ref，不全量搬運對話或跨專案資料。
- **A2A**：只走 `dispatch proposal → 人確認（confirmed_digest）→ apply`；v1 不提供公開 task 建立、claim、message、settle endpoint，worker 限 server 內部；recipient 的 bot/route/policy/role-context/resolved-model/profile id+revision 8 欄必須 dispatch 前固定（NOT NULL）；等待 approval 後有完整 apply/reject/expire/stale/cancel 與 waiting_job 狀態機（waiting_approval／proposal sweep 由 A2A worker loop 的 reconcile tick 執行；需 `MANGO_A2A=1` 且 server 有注入 responder；非 loopback 監聽除 `--allow-remote` 外仍須明確 `--allow-remote-a2a` 才掛載 A2A 路由）（`waiting_job` 已由 asset proposal executor 生產可達：PR #27–#40 完成 durable asset job、A2A task 狀態回寫、operator reconcile／resume 與 pre-call started journal；A2A 由 W4 決策列為 opt-in／進階能力，預設 `MANGO_A2A=1` 關閉、不阻塞核心單角色行銷 bot，見 `docs/A2A-MULTI-BOT-DECISION.md`）；orchestrator 無 mutation、不得冒充 recipient、無全域 artifact 讀權；artifact 需 grantor 三主體與明確 grant。
- **Durable 與成本**：chat request、proposal、task、job 使用 request/confirmation/execution digest、CAS、lease/fence、attempt、call journal、crash reconcile；unknown 成本保持 NULL 不可寫 0；非終態 job 先 needs_reconcile；max_turns/task max_calls 為 CAS hard 上限；cost cap 是 best-effort（D11）。
- **分層**：herdr 僅 a2a transport/framework，第一版不接；pi 或其他 runtime 只是執行層；bot registry／模型／政策／對話／grant 權威在 MANGO-PI server。Phase 3 A2A 可獨立 flag 延後；Phase 2 cutover 需 Phase 1 acceptance、drain、reconcile 與 reverse recovery；D8 舊 v2 退場需 active-client 證明。
- **Phase 2A（2026-12-26；flag `MANGO_BOT_ROUTER`，預設關閉；非 cutover）**：bot-aware Router／responder read path 以 flag 接入（`shared/feature-flags.ts`、`core/runtime/bot-router-context.ts`）。flag on 的 context／chat／apply 走 `bot-harness-route-v1` fingerprint domain（含 bot digests、legacy scoped role execute/review 與 project digest）、套用 `profile ⊆ bot.profiles`（依 bot.profiles 順序 auto 選序）與 §5.3 六條無條件 bot rules；legacy `/api/harness/v2/*` 無 `botId` 固定映射 `workspace-assistant`（`actor_class=legacy_workspace`，保留舊能力矩陣；workspace projection drift／pending rebuild fail closed）；`/api/bots/:botId/capabilities` 回 `final_route`。`offline_rules` 不得核發 proposal；role profile／overlay／skill 損壞 fail closed；budget guard 以唯讀查詢且 unknown／DB 故障保守封鎖；provider 已知成本（含多輪例外）不得降級。flag off 舊行為與舊 DTO 不變；cutover／headless／A2A／UI 仍不在範圍。
- **Phase 2C（2026-12-26；cutover 協定已實作，預設 pre-cutover；已對真實 tenant `self-portfolio` 執行 cutover，reverse 未執行）**：`core/runtime/bot-cutover-state.ts` 定義 deployment cutover state（檔案不存在＝pre-cutover；存在且合法＝bot store 唯一權威；損壞 fail closed）；`core/runtime/bot-cutover.ts` 提供 `checkBotCutoverReadiness`（drift／pending_rebuild／inventory／in-flight 付費 job／舊 pending／備份驗證／決策 gate；唯讀零副作用）、`createBotCutoverBackup`（舊 role base／tenant role override／bot store／assistant_model；不含 credentials；manifest sha256）、`drainBotCutoverInFlightJobs`（非終態 asset job → `needs_reconcile`，終態不變，冪等）、`applyBotCutover`（必須 confirm；檢查→備份→驗證→marker+epoch→讀回驗→稽核）、`reverseBotCutover`（必須 confirm；in-flight 付費 job 阻擋含 `needs_reconcile`；停寫→備份恢復→驗證→移除 state→稽核）。cutover 後：`isBotRouterActiveForDeps` 強制 bot-aware read path（flag off 不再讀舊 `assistant_model`／role YAML，H3）；Team PATCH role model／`update_role_model_binding`／`update_assistant_model`／model-slots／`PUT /api/bots/:botId`（樂觀鎖）／`PUT /api/bots/:botId/model` 一律委託 bot store（不雙寫舊 YAML／config）；`PUT /api/bots/:botId/model` 對 workspace-assistant 開放 `purpose_overrides`；舊 role YAML／assistant_model 的投影／seed 交易一律拒絕（需顯式 reverse）；`verify*Projection` 在 cutover 後不再以舊權威比對 drift；legacy `/api/harness/v2/*` DTO 保留並以 bot store 投影（`authority_source`、`model_binding_source` 標示）；舊 in-process pending proposal 以 cutover epoch 判定 → 409 `LEGACY_CUTOFF`；asset job 新增 `needs_reconcile` 狀態、`reconcile_from_status` 與 `resumeAssetJobAfterCutoverReconcile`（route binding 不同 → ROUTE_STALE；generating 中斷 → 需人工對帳或另建 job；成本重估 → 重確認）。A2A Phase 3、UI Phase 4、hard cost cap 未做。 **Fresh-review P0/P1 修正（2026-12-26 第二輪）**：cutoff／preparing marker（`.bot-cutover/preparing.json`）全域停寫＋durable legacy pending registry（`.bot-cutover/legacy-pending/`）取代手填；`applyBotCutover` 需先 cutoff，所有 recheck 檢查結果與 pending/backup manifest；DB 掃描失敗 `ASSET_JOB_SCAN_FAILED`；asset job drain 單交易＋`fence_token` CAS、每 variant／QA／commit 前重驗狀態（drain 後不再付費／commit）；state 損壞一律 `BOT_CUTOVER_STATE_INVALID` fail closed；engine base bot 寫入帶 `cutoverActive` context 與 expected SHA；Team disabled 同步 bot store `status`、混合未知欄位整體拒絕、enabled-model 集中寫入 policy、跨 process lockfile 樂觀鎖；model-slots 多 tenant 全成或全敗＋`expected_bot_shas`；reverse 先停寫再掃 in-flight、divergence 預設 `REVERSE_DIVERGED`（需明確 `discardCutoverChanges`）、新 custom role 遷移回 role profile＋post-reverse seed、audit 失敗保留 state；backup atomic（temp→rename）＋strict manifest＋symlink／path containment／config 解析 fail closed。詳見 SSOT §12.6。

---

## 1. 問題陳述

### 1.1 為什麼不能照搬通用 Agent Harness

通用 coding agent 常見做法：

1. 讀取 `AGENTS.md`／專案文件
2. 掃描 global／project skill directories
3. 由模型自行判斷要載入哪个 skill／tool
4. 在不確定的開發工作裡靠上下文搜尋補足

這適合任務內容本身不確定的軟體開發，但不適合行銷工作：

- 行銷任務需要高度個性化、差異化的角色、技能、工具與路由
- 同一「美術設計」在 S4、Assets 改圖、資產品檢時需要不同能力
- 同一「文案設計」在情報消化與協作修訂時可用動作不同
- 錯用工具或越權寫入會直接影響專案成果與品牌安全
- 使用者要清楚知道 AI 助理現在用哪套 harness、為什麼能用這些工具
- 專案配置要可複製、分享、重設，而不是模型每次重新猜

### 1.2 現況能力與缺口

已有三塊基礎：

- `shared/harness-scope.ts`：context／permission scope resolver（page、workflow/stage、role、mode → scopeKey、allowedProposalKinds、availableActions、model metadata）。
- `core/runtime/harness-responder.ts`：AI 助理 responder；目前 prompt 只有文字 context，沒有真實 server-side tool executor。
- `core/runtime/harness-assembler.ts`：Pi 底座 preset／capabilities／params（安全、gate、VLM、budget）。

缺少：

- AI 助理專用 Harness Router 與 Profile registry
- Layer 2 確定性能力組合與 Tool manifest / executor 邊界
- Assets canonical scope 與 roleIntent 支援
- 真正的 server-side 工具呼叫與 image attachment 鏈
- 可恢復的付費生成交易、Asset Version 與 migration
- Layer 3 線性 TaskPlan 與確認／驗證流程

---

## 2. 不可違反的原則（Invariants）

1. **Server 唯一權威**：前端只送 canonical scope inputs + 明確選擇意圖；route、權限、工具與 plan 驗證一律 server 重解析。
2. **Router 只能收窄**：final tools／proposal kinds 必須是 `Layer0 scope ∩ Layer1 profile ∩ Layer2 rules ∩ effective Pi base gate` 的子集，任何 profile/modifier 都不能放大 scope 權限。
3. **工具、提案、執行步驟分離**：
   - `ToolName`：server 執行的唯讀或準備動作，例如 `inspect_asset`、`compare_asset`
   - `ProposalKind`：需要使用者確認的 mutation，例如 `revise_asset`、`regenerate_asset`
   - `ExecutionStep`：內部 commit／render／QA 步驟，不直接暴露給模型任意呼叫
4. **明確選擇不可靜默降級**：`pinnedRouteId` 只能是選擇意圖與 stale detector；若指定 profile 已失效或不在此 scope，回 `PROFILE_NOT_ALLOWED`／`ROUTE_STALE`，不得默默改選 auto／general。只有未指定 profile 時才可自動選 default。
5. **權限與狀態綁定**：proposal／plan／job 必須保存 `profile_id`、`profile_revision`、`route_fingerprint`、target asset／version／hash；chat、apply 與每一步執行都要重驗最終 route。只有成功後的純冪等回放可豁免重跑檢查。
6. **Prompt 能力與真實工具分離**：工具名稱放進 prompt 不會產生工具能力；必須有真正的 server-side tool executor / proposal handler。
7. **不靜默改變語意**：
   - `revise` = 用原圖的 edit
   - `regenerate` = 依已保存 generator spec 重新生成
   - `variant` = 新尺寸／渠道衍生
   - Adapter 不支援的操作必須拒絕，不可偷換成 text-to-image 仍宣稱編輯。
8. **Pi 底座與 AI Harness 分離但互相尊重**：Pi 底座 effective config（含專案 override）作為助理工具的 hard gate 之一，並納入 fingerprint；但兩者不共用同一份 capability 表或 UI 設定。
9. **不可變資產與誠實交易**：原圖永不覆寫；失敗或取消不留下可見正式版本；成本與孤兒輸出可稽核。
10. **可解釋、可測試、可回溯**：route fingerprint 以 canonical serialization 計算；同一有效輸入得到同一 fingerprint；explain 不回傳完整 system prompt、私密品牌資料、絕對路徑或憑證。

---

## 3. 四層架構

```text
使用者操作 / 自然語言需求
          │
          ▼
Layer 0：Scope & Policy（現有 harness-scope 擴充）
  tenant / target / project / workflow / stage / role（含 Assets roleIntent）/ asset
  產生 scopeKey、scope-level allowedProposalKinds、advisoryOnly
          │
          ▼
Layer 1：Explicit Harness Profile Selection
  workflow + role + mode + AI 工作面 profile 選單（可 pin）
  → AssistantHarnessProfile
          │
          ▼
Layer 2：Deterministic Context Capability Composition
  stage / campaign state / artifact / selected asset version / role kind / model & adapter caps / brand rules / effective Pi base
  → 內建純函式 rule ids，deny 優先，只做減法與 profile 內宣告集合的選擇
          │
          ▼
Layer 3：Task Orchestrator（線性 TaskPlan preview）
  自然語言需求 → 嚴格 schema TaskPlan → 逐項既有 proposal/apply
```

### 3.1 Layer 0：Scope & Policy 修正

**Layer 0 輸出（必須含 tools 上限與 write_target）**：

- 輸入：tenant／brand／campaign／page／workflowId／stageId／roleIntent／mode／assetId（Assets）
- 輸出：
  - `scopeKey`（canonical material 必須含 `source_scope` 與 `write_target`）
  - `source_scope`（唯讀來源資產／專案）
  - `write_target`（mutation 要寫入的 tenant／brand／campaign；可為空）
  - `allowedTools[]`（Layer 0 上限；供 Router 取交集）
  - `allowedProposalKinds[]`（Layer 0 mutation 上限）
  - `advisoryOnly`、actorType、model metadata
- 不新增另一套權限表；Router 只消費 Layer 0；**Layer 2 的 tools/proposals 必須是 Layer 0 上限的子集**

**Assets canonical scope**：

- Assets 不再強制 `roleId = null`，而是接受可驗證的 `roleIntent`。
- 新增可選 `assetId`；server 必須用 asset id 補齊 tenant／brand／campaign、目前版本與 content hash。
- 素材庫可能跨專案瀏覽：必須分開定義 `source_scope`（唯讀觀看）與 `write_target`（新版本寫入哪個專案）；不得暗中套用 Top Bar 的 campaign。
- 若使用者要建立新版本而未指定 write target，AI 必須先要求確認，不自動挑。

**advisoryOnly**：

- `scope.advisoryOnly` 保留為 Layer 0 結果。
- 另設 `resolved_route.advisoryOnly`，由最終 route 的 proposal kinds 是否為空推導。
- snapshot、prompt、UI、validator 必須全部使用同一個最終 route，不可有的看 scope、有的看 profile。

**Legacy v1 安全**：

- 舊 `/api/harness/chat`／`/api/harness/apply` 不得保留「client 直接送 proposal 可繞過 Router」的路徑。
- Stage 2 起 legacy v1 mutation 必須關閉、降為唯讀，或共用同一 server-side 守門；安全保證只以 v2+Router 為準。

#### 3.1.1 Layer 0 Asset 權限矩陣（權限 SSOT）

第一版只認以下 canonical facts：
- `page === "assets"`
- `assetId` 已由 server 解析到可見資產，且得到 `source_scope`（tenant/brand/campaign）
- `roleIntent` 已解析到有效角色（不可為 virtual executor）
- `mode`：`intel` 唯讀；`collab` 允許 mutation（`visual-work` 若未來加入，Stage 1 先正規化為 `collab`）
- `write_target`：mutation 必須已解析的 tenant/brand/campaign；未指定時 mutation 不得打開

| 能力 | 類型 | Layer 0 允許條件 | 備註 |
|---|---|---|---|
| `inspect_asset` | read tool | Assets 頁且有已解析的可見 asset | 不需 write_target |
| `compare_asset` | read tool | 同上；可比較同 tenant 可見版本 | 唯讀 |
| `analyze_visual` | analysis tool | roleIntent ∈ `art-director`、`reviewers/vlm-visual-qa`（或其他明確視覺角色）且 asset 已解析 | 仍需 Layer 2 assistant/adapter vision 能力；無 vision 只回 advisory 限制 |
| `revise_asset` | proposal | `roleIntent === "art-director"`、mode=`collab`、asset 已解析、write_target 已解析、非 checker/virtual | Adapter 必須支援 image edit；否則 Layer 2/執行器拒絕 |
| `regenerate_asset` | proposal | 同 `revise_asset` | 依保存的 generator spec；不可偷換成 edit |
| `create_asset_variant` | proposal | 同 `revise_asset` | 新尺寸／渠道衍生；新版本 draft |
| `update_asset_metadata` | proposal | 同 `revise_asset`（僅白名單 metadata） | 不可改 status/license/commercial_cleared/file_path/hash/lineage |

**拒絕規則（Layer 0 直接 `[]`）**：
- `roleIntent` 是 checker／reviewer／virtual executor：不得取得 asset mutation proposals
- `mode === "intel"`：只允許 read/analysis tools，`allowedProposalKinds = []`
- 沒有 `write_target`：不得取得 mutation proposals（只能看圖／分析，並提示先選擇要寫入的專案）
- 未知 asset／無權限 asset／跨 tenant 資產：fail closed
- `page !== "assets"`：不授予 asset tools/proposals；其他頁面的能力另依相同方式列表，不可用 profile 自行補上未授權能力

#### 3.1.2 `source_scope` 與 `write_target` 不可變綁定

- `source_scope` 是唯讀來源（例如從素材庫查看的 asset 所屬 tenant/brand/campaign）；`write_target` 是 mutation 將寫入的位置。
- 兩者必須明文進入：
  1. `scopeKey` 的 canonical material
  2. `resolved_route.fingerprint`
  3. pending proposal / TaskPlan / durable job 的綁定欄位
- 規則：
  - 讀取／分析使用 `source_scope` 的品牌與 effective Pi 規則
  - mutation 使用 `write_target` 的品牌與 effective Pi 規則；若 source 與 target 不同，套用 **source_gate ∩ target_gate（取嚴）**
  - 若使用者改變 `write_target`，原 proposal / plan / job 立即 stale（`ROUTE_STALE`），必須重新解析與重新確認
  - 若 source 與 target 不同，必須由使用者明確選擇 target；不得沿用 Top Bar 的 campaign 作隱式寫入目標
  - 跨 tenant／無權限 target 直接拒絕

### 3.2 Layer 1：Explicit Profile Selection

第一層輸入：

- 中間欄選定的工作流
- 左側選定的角色
- 右側模式（情報消化回填／協作修訂／視覺工作）
- AI 工作面目前工作模式選單（可 pin）

第一版 profile：

1. `general-advisory`：無可用 action 或一般查詢，唯讀顧問
2. `content-collab`：文字、情報回填、文案修訂與既有 v2 proposals
3. `config-assistant`：Setup／Team／專案配置提案；不把 assistant model 選擇器搬回 Setup
4. `visual-asset-workspace`：Assets + 美術設計／視覺工作，包含影像理解、修改、重生、variant、版本與 QA
5. `visual-qa`：正式視覺品檢，使用 checker 的明確 vision model binding；assistant 只作 advisory analysis，不自動核准

### 3.3 Layer 2：確定性 Capability Composition

Layer 2 輸入 facts 由 server 收集：

- stage / campaign state / waiting gate / approved artifacts
- selected asset id/version/hash、brief、copy、product
- role kind（maker / checker / reviewer / virtual executor）
- mode（intel / collab / visual-work）
- assistant model capability（只決定它能不能看圖／做 analysis）
- RenderAdapter 的能力（text_to_image / image_edit / reference_image / mask…）
- 品牌紅線與渠道限制
- effective Pi base gates（image_generation / vlm_visual_qa / step_budget_guard 等）

**規則形式**：

- 第一版只用內建純函式 rule ids，不接受 YAML 內的程式碼、任意 prompt 或未知 tool。
- 規則有固定順序，deny 優先於 allow。
- rules 只能在 profile 已宣告的 modules/skills/tools/proposal kinds 內選擇，最後再取交集。
- 型別明確：
  - `layer2.allowed_proposal_kinds`
  - `layer2.allowed_tools`
  - 最終 `route.proposal_kinds`／`route.tools` 為交集結果

**Assets + 美術設計（修正版）**：

- Layer 1 profile = `visual-asset-workspace`
- Layer 2 facts：目前 asset/version、所屬專案、品牌規範、assistant vision、RenderAdapter image edit/generation 能力、Pi 底座 gate
- 可用 tools：`inspect_asset`、`compare_asset`、`analyze_visual`（advisory）
- 可用 proposals：`revise_asset`、`regenerate_asset`、`create_asset_variant`、`update_asset_metadata`
- 不允許：直接覆寫原檔、未確認生成、adapter 不支援 image edit 時假裝 revise、無 vision 時假裝看圖

### 3.4 Layer 3：Task Orchestrator（第一版收窄）

第一版規則：

- 只讓 responder 產生**嚴格 schema 的線性 TaskPlan preview**。
- 實際 mutation 仍逐一走既有 server proposal/apply，不新增 `/plan/execute` 第二條執行路。
- TaskPlan 是 untrusted model output：限制步數、工具/參數 schema、route fingerprint、確認節點、最大成本與 TTL。
- 每步執行前重驗 route；plan 過期或 route 變更需重新產生／重新確認。
- 第一版不做獨立 DAG、自動平行、自主重試、跨 scope 原子交易。

TaskPlan 範例（Assets + 美術設計）：

1. `inspect_asset`（唯讀）讀目前 asset/version/hash
2. `analyze_visual`（assistant advisory，需 vision；缺 capability 明確說明）
3. 若缺少目標尺寸／風格／修改範圍，先詢問
4. 產生 `revise_asset` / `regenerate_asset` proposal，列明 source hash、operation、adapter/model、尺寸、variant 數、最大生成/QA 次數、成本上限與幣別
5. 使用者確認；apply 時重估成本，超出上限重新確認
6. 建立 durable job（先落盤再付費呼叫）
7. staging 輸出 → QA → commit 為新 immutable version（draft），原版本不變
8. 回傳比較、QA、lineage 與成本

---

## 4. 資料模型與 Registry 契約

### 4.1 命名

```ts
AssistantHarnessProfile
AssistantResolvedRoute
AssistantRouteLayer
AssistantToolManifest
AssistantHarnessRule
```

避免與 Pi 底座：`HarnessEffectiveConfig`、`HarnessPresetFile` 混淆。

### 4.2 Registry 位置與結構

```text
registry/harness-router/
  profiles/
    general-advisory.yaml
    content-collab.yaml
    config-assistant.yaml
    visual-asset-workspace.yaml
    visual-qa.yaml
```

YAML 嚴格 schema：

- `schema_version: 1`
- `profile_revision: 1`（修改 profile 必須升版）
- `id` / `name` / `description`
- `pages` / `roles` / `modes` / `workflow_ids`：空陣列語意明確定義為「不匹配」，不是 all
- `modules`、`skills`、`tools`、`proposal_kinds`、`prompt_modules`：
  - 必須引用存在的 registry id，否則載入失敗 fail closed
  - `modules` 與 `prompt_modules` 關係：modules 是能力包，prompt_modules 是其中可編譯的 prompt 片段
- `constraints`：`max_prompt_tokens`、`require_confirmation_for_mutation`、`no_destructive_overwrite`
- `layer2_rules`：只放 rule id 清單，規則實作在 code

### 4.3 Resolved Assistant Route

```ts
interface AssistantResolvedRoute {
  route_id: string;
  profile_id: string;
  profile_revision: number;
  profile_name: string;
  source: "auto" | "user_selected";
  scope_key: string;
  source_scope: { tenant_id: string; brand_id?: string; campaign_id?: string };
  write_target?: { tenant_id: string; brand_id: string; campaign_id: string };
  layers: Array<"scope" | "profile" | "context" | "pi_base">;
  advisory_only: boolean;
  modules: AssistantModuleRef[];
  skills: AssistantSkillRef[];
  tools: AssistantToolRef[];
  proposal_kinds: ProposalKind[];
  prompt_bundle: CompiledPromptModules;
  explain: Array<{ layer: string; rule_id: string; result: string; input_digest: string }>;
  warnings: Array<{ code: string; message: string; severity: "info" | "warn" | "block" }>;
  denied: Array<{ capability: string; reason: string }>;
  fingerprint: string;
}
```

`fingerprint` 必須以 canonical serialization 計算，涵蓋：

- profile id/revision、registry revision
- Layer 2 rule ids／版本
- source_scope、write_target
- effective brand/project config、effective Pi base（mutation 使用 source∩target 取嚴）
- assistant model capability、RenderAdapter capability
- selected asset id/version/hash、operation
- 所有會改變結果的 facts

不得包含隨機 route_id 或時間戳。任何有效輸入改變都要使舊 fingerprint stale。

### 4.4 Tool Manifest

每個 tool 必須有 server-side manifest：

```ts
interface AssistantToolManifest {
  id: string;
  read_only: boolean;
  effects: "none" | "local_write" | "paid_external" | "asset_commit";
  scope_requirements: string[];
  proposal_kind?: ProposalKind;
  requires_confirmation: boolean;
  input_schema: JSONSchema;
  handler: string;
  cost_contract?: CostContract;
}
```

- 未知 tool／module／skill 一律 fail closed。
- `inspect_asset` 是唯讀 tool，不是 proposal。
- `save_asset_version` 是內部 commit 步驟，不是模型可直接呼叫的能力。

---

## 5. API、Responder、Prompt 與 Apply 整合

### 5.1 Context / Chat

- `GET /api/harness/v2/context`：回傳 scope、snapshot、`resolved_route`、`available_profiles`、explain/warnings。
- `POST /api/harness/v2/chat` 與 `/apply`：server 重新解析 route；前端只送 canonical scope inputs、`harnessProfileId`/`pinnedRouteId` 選擇意圖、client contextKey/fingerprint。不得信前端送完整 route。

### 5.2 Proposal / Job 綁定

- pending proposal 必須保存：`profile_id`、`profile_revision`、`route_fingerprint`、`source_scope`、`write_target`、target asset/version/hash，以及原 scopeKey。
- apply 與每個 job step 重驗 route；若使用者在同 scope 改選較窄 profile，舊 proposal 必須失效（例如 `ROUTE_STALE`／`PROFILE_NOT_ALLOWED`）。
- 只有成功後的純冪等回放（同 proposal id / idempotency key）可豁免重跑檢查。

### 5.3 Prompt Builder

- Assistant prompt 只消費最終 `CompiledPromptModules` + final proposal/tool allowlist；不得再把 role `active_skills` 與 profile skills 隱式 union。
- Role／headless pipeline 仍走原本 skill composition，兩者分開。
- 超長時先裁可選模組與 history；**安全段、權限清單、輸出 schema 不得截斷**；放不下 fail closed。
- 統一 prompt token/char 預算單位與超限行為。

### 5.4 Offline Guard

- `deterministicGuardV2` 必須 scope-aware。
- 只有帶流量歸因證據的請求才可導向 S3 補導流；不可把所有「改圖」在 offline 時劫持成 `route_s3_traffic`。
- 無 image capability 時應明確說不能執行，並分類「可唯讀」「不可生成」「需要重新設定／重新確認」。

---

## 6. Assets 影像能力與版本模型

### 6.1 真正 Image Input

- 前端只送 asset id/version，不送 file_path、base64 或任意 URL。
- Server 驗證 tenant／brand／campaign／ownership 後讀檔、檢查 MIME/大小，建立真正 image attachment 給模型。
- Attachments 必須隨 scope/route 清除或重驗，不能沿用全域 `attachedAssets`。
- Assistant vision 與 RenderAdapter 生成能力分開：
  - Assistant vision：看圖、分析、建議（advisory）
  - RenderAdapter：text_to_image / image_edit / reference_image / mask
  - Formal QA checker：使用自己的明確 model_binding + vision，不是 assistant 看圖即算通過

### 6.2 RenderAdapter 契約

- `RenderRequest` 需擴充支援 source image / mask / edit operation / reference images；adapter 必須聲明支援 operations。
- Adapter 不支援 image edit 時必須拒絕 `revise_asset`，不可偷改成 text-to-image。
- `runVisualProduction` 的固定輸出路徑、checkpoint/forceRegenerate 與 MockImageAdapter 不可原樣重用；新路徑需明確 production adapter、unique staging/version 路徑、mock 僅測試模式。

### 6.3 Asset Version 模型

現有 `assets` 只有 content row 且 `sha256` UNIQUE，沒有 logical asset／version／parent；同內容會 dedup 而丟新 lineage。需新增最小版本模型：

- logical asset id
- immutable version id / version number（server 單調配置 + 並發唯一約束）
- parent version
- content hash / blob（相同 bytes 可共用 blob，但不可共用版本紀錄或丟 lineage）
- operation、generator spec、QA report、proposal/task id
- draft / approved / commercial_cleared 狀態分開；新版本預設只能是 draft，不可繼承核准狀態
- 原檔永不覆寫；rollback 是從舊版另建新版本
- `update_asset_metadata` 只能改白名單標籤／備註／連結，不可改 status、license、commercial_cleared、file_path、hash、lineage

### 6.4 付費生成交易與成本

- 付費呼叫前先落盤 durable job + idempotency key；已完成狀態持久化。
- 狀態流：`planned → staged → generating → generated → qa → committed → quarantined/failed/cancelled`。
- 未成功 commit 前不成為可見正式版本；staging 輸出隔離保存供對帳。
- 取消是 best effort，不承諾遠端停止；記錄實際成本、orphan/reconcile。
- Proposal 綁定 source hash、operation、prompt/edit spec、adapter/model、尺寸、variant 數、最大生成/QA 次數、成本上限、幣別；未知成本不得顯示 0；apply 時重估，超上限重新確認。
- RenderAdapter 若無 AbortSignal／idempotency 能力，必須在 UI 與 API 明示只能事後對帳。

---

## 7. 配置協助（Setup / Team / Target）

- `config-assistant` profile 依 scope 提供：
  - Setup：供應商／模型設定；assistant model 仍在右側 composer（SSOT §9.5）
  - Team：角色模型、技能、角色設定
  - Target：專案配置、工作流、分享配置
- 全部沿用 action proposal、sha256 樂觀鎖、預覽、確認、驗證；不跨 scope。
- 第一版不支援 `source: "project_default"`；專案配置分享可帶 profile 的規劃延後，若未來加入需定義 `explicit pin > auto` 優先序與 export/import/reset。
- Pi 底座 effective config（含 campaign override 若已選專案）作為 assistant 工具的 hard gate，納入 fingerprint；不得只在 UI 顯示卻不生效。

---

## 8. 跨工作／跨 Scope

- 第一版不把多個 scope 的 tools/proposals 取聯集。
- 可做經授權過濾後的唯讀 evidence/context aggregation，或產生 handoff。
- 若要寫入另一專案／角色，必須切換到該 target scope，重新解析 route 並另行確認。
- 切頁／換角色／換 mode／換 asset 時，舊 response、pin、attachments、pending proposal 不得落入新 route。

---

## 9. Stage 與驗收程序

### Stage 0：設計與審查（本文件）

- 交付：v1.1 設計文件 + k3.1-pro 審查處置摘要。
- 驗收：must-fix 全部有明確處置；通過後才進 Stage 1。

### Stage 1：Layer 0 Assets Scope + 純 Router Core

**k3.1-pro 進 Stage 1 注意點（2026-12-25）**：
1. `visual-work → collab` 必須在建立 scopeKey／fingerprint 前完成正規化，避免同一權限產生不同 route identity。
2. `compare_asset` 要逐個 asset/version 驗證可見性；write_target 也要獨立驗證目標授權，不能只在 tenant 層通過後全放行。
3. 舊 v2 請求未帶新欄位時，使用 canonical null／文件預設並保持既有能力，避免升級後全量 stale 或暗中改變權限。

- 先修正 Assets canonical scope、roleIntent、asset id/version facts、advisoryOnly 分離、legacy v1 政策。
- 新增 profile registry 嚴格 schema、純 resolver、Layer 2 rules、tool manifest schema、fingerprint。
- 測試：resolver 矩陣 + property tests（final tools/proposals 不超各上限、unknown fail closed、失效 pin 不 silent fallback、fingerprint canonical）。

### Stage 2：Responder / Server Tools / Prompt / Apply Binding

- 真正 server-side tool executor、prompt 只吃 final compiled modules + allowlist、超限不截安全段。
- proposal/plan/job 綁 profile/revision/fingerprint/target hash；apply/step 重驗。
- legacy v1 mutation 關閉或共用守門。
- 測試：偽造 route/profile/tools/target/asset id/file path、同 scope 換 profile 套舊 proposal、TOCTOU、legacy 繞道、provider 實際收到圖片附件、無 capability 付費函式零呼叫。

### Stage 3：Harness UI 與第一版 Profiles

- 右側 AI 工作面顯示 current route、角色、mode、可用 modules/tools/warnings；可切換/pin profile。
- 第一版 5 profiles；不做管理員建立/編輯 UI。
- 測試：Playwright 切換頁／角色／mode／asset、route chip 與 server 一致、舊狀態不串。

### Stage 4A：Asset Version / Durable Job / Render Adapter 基礎

- 新增 logical asset / immutable version / lineage / draft 狀態、並發版本、dedupe blob 不丟 lineage、migration 相容。
- RenderAdapter 能力契約、unique staging/commit、AbortSignal/idempotency（或明示限制).
- Durable job 狀態流、崩潰恢復、取消/重試/對帳、usage ledger。
- 測試：原圖 hash 不變、並發 version、舊版另建新版、metadata 白名單、未確認不呼叫生成、超成本重確認、崩潰重試不重複扣費、QA blocking/warn/error。

### Stage 4B：Assets 影像工作路徑 UI

- 選取 asset → plan preview → proposal → confirm → generate → QA → commit draft version → compare/lineage。
- 支援 revise / regenerate / variant；不支援 operation 時明確拒絕。
- 測試：mock E2E + 至少一次隔離真實 provider 冒煙（非 CI）與人工 Before/After UAT（看圖、修改、重生、16:9、比較、繁中文字/手機易讀/紅線/告、版本回溯、成本）。

### Stage 5：配置型 Profiles 與分享

- Setup／Team／Target 配置 proposals；SSOT §9.5 對齊。
- 匯入分享配置不帶未定義 profile；若未來支援再定清晰 storage/優先序。

### Stage 6：整體矩陣與 UAT + SSOT 收斂

- 全 route 矩陣、權限攻擊、瀏覽器 E2E、prompt 預算、延遲與人工 UAT。
- **同步更新 SSOT**，以 SSOT 為最高真相。

---

## 附錄：k3.1-pro 審查處置對照

| 審查 must-fix | 本文件處置 |
|---|---|
| Assets Layer 0 強制 roleId=null、advisoryOnly；需 canonical asset scope | §3.1／§3.1.1 已定義 asset canonical scope、roleIntent、Layer 0 tools/proposals 權限矩陣、scope vs route advisoryOnly |
| 權限交集缺 tools；proposal 需綁 route/revision/fingerprint/asset | §2、§3.1.2、§4.4、§5.2 已定義 source_scope/write_target、tool manifest、route binding、失效 pin 規則、legacy 政策 |
| Responder 沒有 tools；prompt 兩套 skill 與截斷風險；offline guard 劫持 | §5.1–§5.4 已改為真實 tool executor、單一 compiled prompt、安全段不可截斷、scope-aware guard |
| Assets 影像鏈缺 image input、adapter operation、QA 模型分離 | §6.1–§6.2 已定義 server asset id attachment、三種能力分離、adapter capabilities |
| Asset Version 與 migration 缺失 | §6.3 已定義 logical asset/immutable version/lineage/draft/cross-project 規則 |
| 付費生成取消語意與 durable job | §6.4 已改為誠實交易契約與 durable job/idempotency |
| Layer 2/Registry 契約不明確、fingerprint 與 plan API 矛盾 | §4.2–§4.3、§5.1 已明定規則型別、schema_version/profile_revision、canonical fingerprint、plan 只收選擇意圖 |
| Layer 3 過大；跨 scope 不可聯集 | §3.4、§8 已收窄為線性 TaskPlan preview 與授權過濾唯讀/handoff |
| Pi 底座／專案配置／SSOT 責任要對齊 | §2.8、§7、§9、SSOT 同步要求；移除 project_default v1；config-assistant 對齊 §9.5 |
| 第二輪：Layer 0 缺 allowedTools／asset 權限矩陣 | §3.1、§3.1.1 已補完整 Layer 0 tools/proposals 矩陣與 checker/intel/no-target 拒絕規則 |
| 第二輪：source_scope／write_target 未成授權綁定 | §3.1.2、§4.3、§5.2 已納入 scopeKey/fingerprint/proposal/job；mutation 用 target gate（或 source∩target 取嚴），改 target 即 ROUTE_STALE |
