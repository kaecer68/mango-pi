# A2A Asset Proposal Executor / Waiting Job Design

狀態：2026-12-30 設計（業主需求：角色 bot 可透過設定的模型提出資產修改，經人確認後由設定的 image adapter／model 執行）。
範圍：A2A／角色 bot chat 的 asset proposal（`revise_asset`、`regenerate_asset`、`create_asset_variant`、`update_asset_metadata`）與 durable `asset_jobs`／`waiting_job` 接線。

## 1. 目標與非目標

- 角色 bot（Assets 頁、roleIntent=art-director、mode=collab）可用自己的 chat model 產生資產修改 proposal。
- A2A task 的 recipient bot 可在 `output_contract=kind proposal` 下提出 asset proposal；human confirm 後 apply 只建立 durable asset job，task 進 `waiting_job`。
- 付費生成由 server 既有 `assetActionInput` → `createAssetGenerationJob` → `runAssetGenerationJob` + 設定的 image adapter／model 執行；LLM 不直接呼叫 adapter 或改檔。
- 非目標：不繞過 confirm、不讓 orchestrator 直接 mutation、不把 asset target 變成跨 tenant／跨 asset／跨 write target。

## 2. 信任邊界與必要不變量

1. 只有 `page=assets`、`roleIntent=art-director`、`mode=collab`、已解析 asset、已解析 write target、route 含該 proposal kind 才能核發／執行 asset proposal。
2. `asset_id`、`version_id`、`expected_sha256` 必須由 server 用 canonical source scope／current asset 核對；payload 與 scope 不一致一律 `ASSET_TARGET_MISMATCH`／`STALE_ASSET_VERSION`，不得信任模型提供的 asset identity。
3. 寫入目標必須等於 source asset 的 tenant／brand／campaign（沿用 `assertJobWriteTarget`／`CROSS_TARGET_UNSUPPORTED`）；不支援跨 asset write target。
4. `update_asset_metadata` 只允許 DB whitelist（`human_notes`、`vlm_tags`）；禁止 status/license/hash/file/lineage/link 等欄位。
5. 付費動作只在 human confirm（durable proposal apply）後建立 job；apply handler 不得直接呼叫 adapter；adapter 僅由 durable job 執行器呼叫。
6. A2A linked proposal apply：
   - 建立 `asset_jobs(status=planned, proposal_id, a2a_task_id)`；
   - 同一 apply transaction 將 task `waiting_approval → waiting_job` 並寫 `pending_job_id`；
   - job terminal 由既有 `syncWaitingJobA2ATaskFromAssetJob` 回寫 completed/failed/needs_reconcile。
7. §7.6 每次付費步驟前除 route binding 外，重驗 A2A task snapshot（confirmation/execution digest、proposal applied、grantor、sender/recipient snapshot 與 route）；任漂移 → job `needs_reconcile`、task `stale`、零新付費、不自動重試。
8. Job idempotency key = `asset-proposal:<proposal_id>`；重試／crash 不建立第二個 job；`generating` 中斷不自動重跑付費。
9. 背景執行：apply 後可立即排程非阻塞執行；A2A worker 迴圈另掃 `planned` + `a2a_task_id` 的資產 job 作 crash recovery（以 deployment lock／job fence 防止重複付費）。
10. 任何 asset 能力錯誤回明確錯誤碼，不假裝成功；capability／adapter 缺失 fail closed。

## 3. 資料與 API 形狀

### 3.1 Target
新增 `HarnessTargetAssetAction`：
```json
{
  "kind": "asset_action",
  "tenant": "demo-tenant",
  "brand": "nordic-roast",
  "campaignId": "camp-1",
  "assetId": 123,
  "roleId": "art-director",
  "mode": "collab",
  "proposalKind": "revise_asset",
  "operation": "revise_asset"
}
```

### 3.2 Payload（strict whitelist；沿用現有 PAYLOAD_KEYS）
- `revise_asset`: `asset_id`, `version_id`, `expected_sha256`, `instructions`, `width`, `height`, `cost_cap_usd`, `currency`
- `regenerate_asset`: `asset_id`, `version_id`, `expected_sha256`, `generator_spec`, `width`, `height`, `variant_count`, `max_generation_calls`, `max_qa_calls`, `cost_cap_usd`, `currency`
- `create_asset_variant`: `asset_id`, `version_id`, `expected_sha256`, `aspect_ratio`, `width`, `height`, `instructions`, `cost_cap_usd`, `currency`
- `update_asset_metadata`: `asset_id`, `version_id`, `expected_sha256`, `labels`, `note`（`links` 仍拒絕，直到 DB whitelist 支援）
- 若 model 未帶 `asset_id/version_id/expected_sha256`，server 由 canonical source scope 補齊；若帶了但不符 scope，拒絕。

### 3.3 Execution
- Legacy／durable asset proposal apply：`executeProposal` → `executeAssetProposalAction`：
  - 建立 asset action body（`page=/assets`、canonical source scope／write target）後，以 `assetActionInput(deps, body, { actorBotId, requestedProfileId })` 重算 bot-aware route；action mapping 為 revise/regenerate/variant，取得 current routeBinding、asset、currentVersion。
  - 驗 target／scope／route fingerprint；route fingerprint 必須等於 proposal 綁定的 bot-aware route。
  - `revise/regenerate/variant` 建 durable job（adapter = `resolveAssetActionAdapter`；cost cap／QA 沿用既有 pipeline）；非 A2A direct proposal 可 await job，A2A proposal 只建立 job 並回 `{job_id}`。
- A2A asset job runner：
  - 由 `job_id` + `bot_proposals` 重建 asset action body；
  - 傳 `refreshRouteBinding`（重算 route binding、若 asset version 漂移拒絕）與 `refreshA2ATaskAuthorization`（重算 snapshot guard）；
  - 成功時 `runAssetGenerationJob` 既有 `syncWaitingJobA2ATaskFromAssetJob` 回寫 task；
  - A2A_TASK_STALE／ROUTE_STALE／STALE_ASSET_VERSION → job needs_reconcile、task stale（零 adapter 呼叫）。
  - 成本超過 proposal 的 `cost_cap_usd`（`reconfirmation_required`／`confirmation_required`）→ job needs_reconcile、task needs_reconcile、零 adapter 呼叫，不自動重試。

## 4. 測試最低集合

1. target／payload validation：跨 asset、跨 write target、缺 capability、未知欄位、metadata 非法欄位都拒絕。
2. direct asset proposal（role bot chat on `/assets`）：preview → confirm → apply → job committed → 新 asset version 建立。
3. A2A asset proposal：dispatch → worker proposal → confirm → apply → task waiting_job → job runner → task completed；job.proposal_id／a2a_task_id 正確。
4. A2A job crash recovery：planned job 在 worker tick 被接手；不重複建立 job。
5. §7.6 drift：task／route／asset version 改動後 job needs_reconcile 且 task stale，adapter 零呼叫。
6. adapter 不支援 operation、adapter 未設定、cost re-confirmation、QA block 等 fail closed。
7. metadata only：only human_notes／vlm_tags，非法欄位拒絕且無版本變動。

## 5. 相容性／部署

- 所有 asset proposal 能力維持 flag／route／scope 約束；未設定 image_adapter 時 fail closed。
- 不影響既有 Assets 面板 API（`/api/harness/v2/assets/plan|execute`）與既有 A2A v1 task 流程。
- 待 fresh review 後才可在 production 啟用 A2A asset mutation；預設仍需 MANGO_A2A=1 + 角色 capability。


## 6. M4 fresh review 後加固（2026-12-30）

- H1 成本上限 fail closed：asset proposal 未帶 `cost_cap_usd` 時 server 補預設 `0.5 USD`；任何 proposal 上限不得超過 server 上限 `1 USD`。A2A submitter 會把 cap 夾到 task `budget.max_cost_usd`；job 每次重驗（含 refine）檢查 `cost_limit_usd`、已估成本、已知實際成本與未知成本，超過 task budget 一律 `A2A_BUDGET_EXCEEDED`／`A2A_BUDGET_UNKNOWN_COST`，零 adapter 呼叫。
- H2 錯誤分類＋恢復路徑：`CUTOVER_LOCK_BUSY` 在 planned 階段保持 planned 並重試，不永久殺 job；drift／reconfirmation／非 planned 錯誤才進 `needs_reconcile`，且寫入 `reconcile_from_status`、遞增 fence_token，保留恢復所需資訊。新增 operator routes `POST /api/harness/v2/assets/jobs/:jobId/reconcile`（generating staging 對帳）與 `/resume`（以當前 route／明確 `confirmed=true`／可選新成本上限恢復 needs_reconcile）。
- H3 waiting_job sweep：worker reconcile 會同步 terminal／needs_reconcile job、偵測缺失或 pending_job_id 不符，並在 task TTL 到期時把非終態 job 轉 needs_reconcile（保留 reconcile_from_status）與同步 task；不再永久 waiting_job。
- M1 確認預覽：`regenerate_asset` 顯示實際 `generator_spec`／來源 version 的 prompt、effective width/height/aspect、variant/max 次數、cost cap 與 server 實際 image adapter；`adapter_id`/`model` 不再列為模型可填 payload 欄位。
- M2 direct apply 不再在 deployment lock 內等待付費生成：apply 只建立 durable job 並背景排程（與 A2A 相同），避免長時間鎖住其他 tenant／cutover。
- M3 A2A task snapshot 重驗移入與 fence CAS 同一個 deployment lock 臨界區，縮小付費前 TOCTOU 視窗。
- M4 crash recovery scan 以 JOIN `a2a_tasks` 要求 task `waiting_job` 且 `pending_job_id = job.id` 才接手 planned job，避免跨 process 在 apply 交易中途誤接手。
- M5 `generated` 加入 needs_reconcile from-list，pre-QA drift 不會讓已付費 staging 卡在 generated。
- Low：移除 dead helper／未用變數；asset job 驗證 proposal applied／kind／pending_job_id；背景 runner 共用 in-process dedup；asset job 只對 asset scope 才加 roleIntent（保留舊 A2A 在途 task fingerprint）；metadata 文字 sanitize 控制字元；metadata apply 自身重驗 route／capability；測試移除全域 setTimeout 覆寫、提高 timeout。


## 7. DSF r2 review 後加固（2026-12-30）

- N1：`/resume` 的 `reconfirmedCostLimitUsd` 必須 <= server max 1 USD；核心 `resumeAssetJobAfterCutoverReconcile` 拒絕空值／<=0／>1 USD 的成本上限；proposal runner 對 direct／A2A job 起始亦驗 `cost_limit_usd` 為有效且 <=1 USD。
- N2：`generating` 前（無付費／無 usage／無 staging）遇到 `CUTOVER_LOCK_BUSY` 還原 planned 重試；`reconcileAssetJob` 支援 `needs_reconcile` 且 `reconcile_from_status='generating'`：有 staging → `generated` 並由 `/reconcile` 恢復 task waiting_job、背景續跑 QA/commit；無 staging → `failed`（actual_cost_unknown，不重付費）。
- N3：waiting_job TTL sweep 只在 job UPDATE 真正成功（changes>0）時同步 task；job 近期（<5 分鐘）有 updated_at 更新則先不殺，避免錯殺 active generating；job 並行 committed 時不再誤寫 task。
- N4：worker recovery scan 擴充接手 direct（非 A2A）proposal-backed planned job（JOIN bot_proposals applied + asset proposal kind）。
- N5：`A2A_PROPOSAL_IN_PROGRESS`（guard retryable）保留 retryable 旗標，planned 階段不標 failed／stale，改為重試。
- N6：`/resume` 驗 proposal applied、kind 與 task `pending_job_id === jobId`（waiting_job／needs_reconcile 皆需）。
- N7：`/reconcile` 使用 guarded wrapper：cutover freeze gate＋deployment lock；generating 狀態需 `force:true` 且本 process active job 拒絕對帳。
- N8：preview width/height fallback 與執行一致（1024）；metadata preview 不顯示 adapter；preview 仍為顯示用途（confirmation digest 綁 target+payload）。
- N9：confirmation preview 的 budget note 更新為 asset job 會強制 task `budget.max_cost_usd`。
- N10：metadata sanitize 除控制字元外，將 `<`／`>` 轉為全角符號，避免 HTML markup 形式的 stored-XSS 表面。
- N11：非 asset 任務維持不帶 roleIntent（fail closed；PR#27 短窗建立的 task 會 stale，需重新 dispatch）。


## 8. DSF r3 review 後加固（2026-12-30）

- N12：`runAssetGenerationJobInner` 的 catch 不再把 `CUTOVER_LOCK_BUSY`／`A2A_PROPOSAL_IN_PROGRESS` 轉成 terminal failed；transient 錯誤 propagate 到 `runAssetProposalJobById` 的 failJob 分類（0 付費 generating 還原 planned 重試；已付費 generating 進 needs_reconcile，可由 `/reconcile` 回收 staging）。
- N13：`reconcileAssetJobWithGuards` 將 active／generating／force 判斷移入 deployment lock 內並重讀 job；`needs_reconcile(from generating)` 亦要求 `force=true`。`recordAssetJobCall` 加 status＋fence CAS：late adapter 結果若 job 狀態／fence 已變，只記成本不寫 staging patch。
- N14：reconcile staging 掃描只接受非空 image 檔（png/jpg/jpeg/webp/gif），避免 `.tmp`／partial／非 image 被當付費輸出。
- N15：補測 force gate、無 staging reconcile → failed/ORPHAN_RECONCILED、fresh updated_at 不殺、metadata preview adapter_id null 等。
- N16：`/assets/plan|execute` 的 `costLimitUsd`／`reconfirmedCostLimitUsd` 也套用 1 USD server max，收斂 pre-existing execute 路徑。
- N11 維持 fail-closed 文件說明。


## 9. DSF r4 review 後加固（2026-12-30）

- N17：`/assets/execute` 的 transient `CUTOVER_LOCK_BUSY`／`A2A_PROPOSAL_IN_PROGRESS` 也有對等的 direct classifier（與 proposal runner failJob 分類一致，程式各自實作）：planned 保持／0 付費 generating 還原 planned（可同 idempotency 重試）／已付費 generating → needs_reconcile，不再 stranded generating。
- N18：`/assets/execute` 先驗 `reconfirmedCostLimitUsd`（含 1 USD server max）再建立 job，失敗不留下 orphan planned job。
- N19：reconcile staging 只收 image 延伸檔＋非空＋magic header（PNG/JPEG/GIF/WebP）；`.gif` manifest mime 正確為 image/gif。
- N20：transient retry 指數 backoff（1s→30s，最多 10 次）；還原 planned 前會移除空 attempt staging 目錄。
- N21：`finishGenerating` 的 generating→generated 加入 fence CAS；新增 recordAssetJobCall guard CAS 測試。
- N17/N18/N19/N20/N21 均在 raw executor／提案 runner 共用防線；N11 fail-closed 相容說明不變。


## 10. DSF r5 review 後加固（2026-12-30）

- N22：`/reconcile` 只在 `reconciled.proposal_id` 存在時排程 proposal runner；無 `proposal_id` 的 direct `/assets/execute` job reconcile 後留在 `generated`（同 idempotency key 的 `/assets/execute` 重試可零付費完成 QA/commit）。proposal runner 對沒有 `proposal_id` 的 job 直接忽略（不再 throw／翻 needs_reconcile）。`generated`／`qa` 的 transient lock busy 不再轉 needs_reconcile：proposal runner 排程重試，direct classifier 保持原狀態由 client 重試。
- N23：transient retry 次數用完不再靜默停在 planned；設定可見 `error_code=TRANSIENT_RETRY_EXHAUSTED`（狀態保持 planned／generated／qa），成功或非 transient 時清 counter；backoff 為 per-runner-process（文件明示）。
- N15 補測：新增 direct（無 proposal_id）reconcile 後保持 generated 的回歸測試；N17/N18 等其餘 guard 路徑仍持續由 full suite 覆蓋。


## 11. DSF r6 APPROVE 後 Low／Info cleanup（2026-12-30）

- N24：`/assets/execute` 若帶 `proposalId`，先驗 proposal 存在、同 tenant、`status=applied`、kind 為可付費 asset proposal；失敗不建立 job。`/reconcile` 只在 job 有有效 proposal provenance（applied + 可付費 kind）且 `cost_limit_usd` 合法（>0 且 <=1 USD）時才排程 proposal runner；proposal runner 對缺失／未 applied／kind 不符的 row 直接忽略，不翻 needs_reconcile。
- N25：`createAssetGenerationJobInner` 對同 idempotency key、非 generating、非 planned 的已付費／post-paid job（generated/qa/needs_reconcile/committed 等）沿用既有 cost_limit，不再因 reconfirmed cap 不同拋 `IDEMPOTENCY_CONFLICT`；只剩 generating 中衝突。
- N26：`runAssetGenerationJobInner` 啟動時清除舊的 `TRANSIENT_RETRY_EXHAUSTED` error_code（成功或再次失敗會寫新的狀態）。
- N27：`/reconcile` 與 `/resume` 清除 transient retry counter；worker recovery scan 跳過 `error_code=TRANSIENT_RETRY_EXHAUSTED` 的 planned job，讓 max-10 真正有界；operator 或 client 重試可重新啟動。
