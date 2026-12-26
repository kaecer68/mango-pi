# MANGO-PI — Role Agent Bot Authority Cutover Runbook（Phase 2C）

> 狀態：**設計與實作已通過 fresh review（v4 APPROVE；H1/H9/CLI typecheck/runbook gates 已完成）。2026-12-26 已對真實 tenant `self-portfolio` 執行 cutover；reverse 尚未執行。**
> 本文件是操作程序。2026-12-26 已實際執行一次 cutover（詳見第 9 節實績），操作前仍必須完成第 2 節全部 gates 並取得業主明確批准。
> SSOT：`docs/CONSTITUTION-SSOT.md` §12、`docs/ROLE-AGENT-BOT-DECISIONS.md`、`docs/ROLE-AGENT-BOT-REDESIGN-PROPOSAL.md` §12。

---

## 0. 目的與安全鐵律

1. **cutover 是破壞性、需明確確認的操作**：舊權威（role YAML／tenant override `model_binding`／全域 `assistant_model`）切換為 **bot store 單一權威**；cutover 後舊 API 仍讀 bot store，不再讀舊模型。
2. **禁止 flag off 回讀舊模型**：cutover 後 `MANGO_BOT_ROUTER=0`／`botRouterEnabled=false` 只代表「不再啟用 flag 判斷」，不是 rollback；系統仍以 cutover state 走 bot-aware 路徑並讀 bot store（`authority_source=bot_store`）。cutover 後不得在任何路徑（含 headless、Team、proposer）讀回舊 `assistant_model` 或舊 role YAML。
   - flag off 只在 **pre-cutover** 是合法 rollback（舊權威未切換）。
   - cutover 後回滾唯一合法方式是第 8 節 **explicit reverse**（停寫→備份恢復→驗證→稽核）。
3. **不得自動 reverse、不得自動重試付費 job、不得手改 state／audit**。
4. 全程不得輸出 credentials／token／API key；本 runbook 所有指令不印出任何憑證。
5. 所有說明與操作必須區分「已實測（temp/staging）」與「真實 tenant 已執行／未執行」；目前真實 `self-portfolio` cutover 已執行（2026-12-26），reverse 未執行。

---

## 1. 固定參數（操作前寫下，禁止猜測）

請在維護窗口開始前由 operator 與 approver 共同固定並記錄：

| 參數 | 說明 |
|---|---|
| `TENANTS_ROOT` | 真實 tenant 根目錄（`<tenantsRoot>/<tenant>/tenant.yaml`）；禁止留空或使用相對路徑猜測 |
| `REGISTRY_DIR` | bot／role registry 根目錄（內含 `bots/*/bot.yaml` 等） |
| `CONFIG_PATH` | 設定檔路徑；若未設 `--config`，系統以 `MKT_CONFIG_PATH` 或 default resolver 解析。**操作前先解析並記錄實際路徑** |
| `OPERATOR` | 執行者身份（寫入 audit） |
| `APPROVER` | 業主／授權者批准紀錄（含時間、候選版本） |
| `CUTOVER_ID` | apply 後由系統產生的 cutover 識別（不可預先指定） |
| `MAINTENANCE_WINDOW` | 開始／結束時間、停止條件、通訊對象 |
| `CANDIDATE` | 通過驗收的工作樹候選識別（diff／commit／測試結果摘要） |

**環境變數**（兩段式破壞性閘門；兩者缺一不可）：

```bash
export TENANTS_ROOT="/abs/path/to/tenants"
export REGISTRY_DIR="/abs/path/to/registry"
export CONFIG_PATH="/abs/path/to/mkt.config.yaml"   # 先核對實際 resolver 結果
export OPERATOR="your-operator-name"
# 破壞性指令必須另行帶 --confirm-cutover / --confirm-reverse 與下列 env
export MANGO_BOT_CUTOVER_CONFIRM=1
```

> 正式 typecheck 已納入 `scripts/bot-cutover.ts`（`tsconfig.json` include）。CLI 不帶確認旗標時只做唯讀或拒絕，exit code 2。

---

## 2. Operator / 業主批准 Gates（全部通過才能進真實環境）

- [ ] **G1 候選凍結**：記錄通過驗收的 diff／候選識別；任何後續變更需重跑 typecheck／build／全量測試与 targeted tests。
- [ ] **G2 相容性證據**：H1 全頁舊 v2 client DTO fixture（Team/Setup/Verify/Campaign/Assets/home/target/workflow）通過；H9 多 process／多 app cutoff→drain 測試通過；H11/H12 legacy_workspace 能力矩陣無退化。
- [ ] **G3 同部署環境演練**：在與正式相同 OS／filesystem／process 架構（跨主機則含 NFS）完成 temp/staging 的 cutoff→drain→apply→reverse 演練，含 audit insert 失敗、audit.jsonl、preparing clear、state remove、慢 apply × cutoff 與 finalization 續行。
- [ ] **G4 唯讀 preflight 全綠**（第 3 節）且證據已附在批准單。
- [ ] **G5 參數與恢復計畫**：`TENANTS_ROOT`／`REGISTRY_DIR`／resolved config path／operator／窗口／停止條件／備份位置／reverse 決策人已固定；所有 app／worker 實例清單已知（H9 多 process 要求）。
- [ ] **G6 業主最終明確批准**（書面／可稽核紀錄）；未批准不得執行 cutoff／drain／apply／reverse。
- [ ] **G7 回滾計畫**：指定 reverse 觸發條件、候選備份、人工審查人與通知對象；確認不會自動 reverse。

---

## 3. 唯讀 Preflight（不改任何檔案，不呼叫 provider）

> preflight 只讀；不得寫入 `.bot-cutover`、tenant 檔或 DB。所有 DB 查詢使用唯讀方式或只在 temp；正式 preflight 若需 DB 統計，先由 operator 確認連線不會寫入。

### 3.1 CLI 唯讀狀態

```bash
npx tsx scripts/bot-cutover.ts status \
  --tenants-root "$TENANTS_ROOT" --registry-dir "$REGISTRY_DIR" --config "$CONFIG_PATH"

npx tsx scripts/bot-cutover.ts check \
  --tenants-root "$TENANTS_ROOT" --registry-dir "$REGISTRY_DIR" --config "$CONFIG_PATH" \
  --pending-proposals 0
```

確認：

- `status`：state 不存在（pre-cutover）或若曾部分執行，state／preparing 狀態明確且可解讀；authority_mode 必須是 `pre_cutover`（不得 `invalid`）。
- `check`：`ok:true`，blockers 為空：
  - `PENDING_LEGACY_PROPOSALS` = 0（所有 app／process 不再持有舊 pending；多 process 部署需逐實例確認並停止或重啟舊 app）
  - `IN_FLIGHT_ASSET_JOBS` = 0（所有非終態 `planned/staged/generating/generated/qa` 已對帳或為 0；或已排定 drain 處理）
  - `PROJECTION_DRIFT`／`PROJECTION_PENDING_REBUILD` = 0
  - `INVENTORY_MISSING`／`INVENTORY_INCOMPLETE` = 0
  - `ASSET_JOB_SCAN_FAILED` = 0（DB 可讀、表與欄位完整）
- 備份驗證（若已有預備備份）：`manifest_sha256` 與 digest 一致；備份不含 credentials。
- 目標目錄可寫、磁碟空間足夠（備份＋audit）；無 symlink 滲透（狀態目錄、備份、authority 路徑）。
- 所有 app／worker 實例共用**同一個** `TENANTS_ROOT`／state；無第二份 state 或不同 mount。
- Phase 1 acceptance／projection inventory 無 drift；舊 pending registry 目錄為空或不存在。
- 舊 config 的 `assistant_model` 與 role YAML 已由 owner 確認是最終要切的版本；此後在 cutover 前不得再改動。

### 3.2 記錄證據

- 保存 `status`／`check` 的完整 JSON 輸出（遮蔽任何敏感欄位）與時間戳、operator、候選識別。
- 保存 app／worker／process 清單與各自請求停止／重啟的紀錄（H9：cutoff 後舊 app 的舊 pending／chat／apply 必須 409 `LEGACY_CUTOFF`）。

---

## 4. Staging / Temp Rehearsal（真實前必做；不碰正式資料）

1. 建立 temp `tenantsRoot`／`registryDir`／config（placeholder 憑證，**不得使用真實 key**），seed 至少兩個 tenant 以驗證 per-tenant audit。
2. 跑完整排練：
   - `status` → `check` → `cutoff --confirm-cutover`（env `MANGO_BOT_CUTOVER_CONFIRM=1`）→ `check` → `drain`（若有非終態 job）→ `apply --confirm-cutover` → `status` → 驗證。
   - 以第二個 app instance／真正第二個 process 重跑舊 proposal apply／chat，確認 409 `LEGACY_CUTOFF`。
   - 注入故障（僅 temp）：tenant1／tenant2 audit insert 失敗、`audit.jsonl` 無法寫入、preparing clear 失敗、state remove 失敗、reverse restore／audit／preparing clear／state remove 失敗；確認 apply 完整撤銷或可重入續行、reverse rollback 完整且不殘留部分 audit。
   - 測試 `MANGO_BOT_ROUTER=0` 在 cutover 後仍讀 bot store（不讀舊模型）。
3. 建議指令（temp 路徑自行代入；**只對 temp 執行**）：

```bash
# 只讀
npx tsx scripts/bot-cutover.ts status --tenants-root "$TEMP_TENANTS" --registry-dir "$TEMP_REGISTRY" --config "$TEMP_CONFIG"
npx tsx scripts/bot-cutover.ts check  --tenants-root "$TEMP_TENANTS" --registry-dir "$TEMP_REGISTRY" --config "$TEMP_CONFIG" --pending-proposals 0

# 破壞性（temp only；兩道閘門）
MANGO_BOT_CUTOVER_CONFIRM=1 npx tsx scripts/bot-cutover.ts cutoff --tenants-root "$TEMP_TENANTS" --registry-dir "$TEMP_REGISTRY" --operator "rehearsal" --confirm-cutover
MANGO_BOT_CUTOVER_CONFIRM=1 npx tsx scripts/bot-cutover.ts drain  --tenants-root "$TEMP_TENANTS" --registry-dir "$TEMP_REGISTRY" --confirm-cutover
MANGO_BOT_CUTOVER_CONFIRM=1 npx tsx scripts/bot-cutover.ts apply  --tenants-root "$TEMP_TENANTS" --registry-dir "$TEMP_REGISTRY" --config "$TEMP_CONFIG" --confirm-cutover --operator "rehearsal"
```

4. 排練報告需附上：命令、exit code、state／backup／audit 路徑與摘要、故障注入結果、未解決風險；**不得宣稱正式 tenant 已切換**。

---

## 5. 真實操作：Cutoff → Drain → Apply

> 僅在 G1–G7 全通過、operator 與 approver 在場（或依批准窗口）後執行。以下路徑一律使用第 1 節固定變數。

### 5.1 Cutoff（公告 cutoff、全域停寫、封存舊 pending）

```bash
npx tsx scripts/bot-cutover.ts cutoff \
  --tenants-root "$TENANTS_ROOT" --registry-dir "$REGISTRY_DIR" \
  --operator "$OPERATOR" --confirm-cutover
```

- 需 `MANGO_BOT_CUTOVER_CONFIRM=1`；缺少時只做 dry-run（exit 2），零寫入。
- 成功條件：exit 0；輸出 `cutover_epoch`、`archived_pending`（所有舊 pending id）、`preparing` marker；寫入 `<TENANTS_ROOT>/.bot-cutover/preparing.json`；舊 pending registry 封存到 `legacy-pending-cutoff/`。
- 成功後立即檢查所有 app／worker 實例：
  - 舊路徑 `POST /api/harness/v2/chat` → **409 `LEGACY_CUTOFF`**（零 responder／模型呼叫、不核發舊提案）。
  - 舊 pending `POST /api/harness/v2/apply` → **409 `LEGACY_CUTOFF`**（不是 `PROPOSAL_NOT_FOUND`／`CUTOVER_FROZEN`）。
  - 舊 `GET /api/harness/v2/context` page 仍可讀（舊 DTO 欄位存在、authority 仍 legacy，供人工確認），但任何模型／設定寫入、asset job 建立／執行皆 `CUTOVER_FROZEN` 或 `needs_reconcile`。
- 多重實例：若仍有 app 持有 in-memory pending，必須停止／重啟該實例或確認其已失效；不得在 cutoff 後以任何 process 再核發舊提案。

### 5.2 再次檢查與前後確認

```bash
npx tsx scripts/bot-cutover.ts check \
  --tenants-root "$TENANTS_ROOT" --registry-dir "$REGISTRY_DIR" --config "$CONFIG_PATH" --pending-proposals 0
```

確認 pending = 0；若只剩 in-flight asset jobs 且決定繼續，下一步 drain。

### 5.3 Drain（非終態 asset job → needs_reconcile）

```bash
npx tsx scripts/bot-cutover.ts drain \
  --tenants-root "$TENANTS_ROOT" --registry-dir "$REGISTRY_DIR" --confirm-cutover
```

- 需 `MANGO_BOT_CUTOVER_CONFIRM=1`。
- 結果：所有非終態（`planned/staged/generating/generated/qa`）→ `needs_reconcile`（`reconcile_from_status` 保留原狀態、`fence_token` +1、`error_code=CUTOVER_NEEDS_RECONCILE`）；終態不變；adapter 控制器 best-effort abort；**不得呼叫任何付費 adapter**。
- 記錄輸出中所有 job id；之後每個 job 必須經人工對帳＋以當前 route/digest/cost 重新確認才能恢復（`resumeAssetJobAfterCutoverReconcile`）；`generating` 中斷者不得自動重扣，需人工對帳或另建 job（新 idempotency key）。
- Drain 是幂等的；重跑回 total=0（若無新 job）。

### 5.4 Apply（寫 state、備份、稽核、切換權威）

```bash
npx tsx scripts/bot-cutover.ts apply \
  --tenants-root "$TENANTS_ROOT" --registry-dir "$REGISTRY_DIR" --config "$CONFIG_PATH" \
  --operator "$OPERATOR" --confirm-cutover
```

- 需 `MANGO_BOT_CUTOVER_CONFIRM=1`；必須先有成功的 cutoff（preparing marker 同 epoch）；若決定在 apply 中一併 drain，可加 `--drain`，但建議先顯式執行第 5.3 步。
- Apply 流程（全部在同一 deployment lock 序列化）：precheck →（可選 drain）→ 完整備份（atomic，含 manifest sha）→ 備份後完整 recheck → 寫 cutover state（write-once CAS，沿用 preparing epoch）→ 讀回驗證 → finalization（`audit.jsonl`＋逐 tenant `bot_audit_log`＋clear preparing）。
- 成功 condition：exit 0；`state.status="cutover"`、`authority="bot_store"`、`legacy_authority="readonly_backup"`、`tenants` 完整、`backup_dir`／`manifest_sha256` 有效；preparing marker 已清除。
- 失敗語義（不得手改 state，照下表處理）：
  - `CUTOVER_PRECONDITION_FAILED`（409）：前置／drain 後／備份後 recheck 失敗 → 零 state；修正 blockers 後重跑 apply（preparing 保留）。
  - `CUTOVER_FINALIZATION_FAILED`（applied:false, rolled_back:true）：audit／preparing clear 失敗已完整撤銷 state／audit／tenant rows；preparing 保留 → 修正原因後重跑 apply。
  - `CUTOVER_FINALIZATION_ROLLBACK_FAILED`（applied:true, resumable:true 或 rollback_failed:true）：依 detail 判斷；若 `resumable:true` 且 state 有效＋preparing 同 epoch，修正原因後**重跑 apply 續行 finalization**（同 cutover_id、不重複 audit／backup）。若 state 已不存在但 rollback 不完整，修正後重跑 apply（新 cutover_id）並人工核對殘留 audit。
  - `CUTOVER_ALREADY_ACTIVE`（409）：已有有效 state；不得重複 apply；若正在 finalization 續行（有效 state＋preparing 同 epoch），apply 會自動續行；已完成則使用 reverse 協定。
  - `CUTOVER_LOCK_BUSY`（409）：另一 process 正在執行 deployment 操作 → 等待其結束再唯讀檢查，不得強刪 lock 檔。
  - `CUTOVER_AUDIT_FAILED`／`BOT_CUTOVER_STATE_INVALID` 等：fail closed，依 error code 與 audit 紀錄處理，不得繞過。

> 禁止：以 `MANGO_BOT_ROUTER=0` 重啟當作 rollback；手改 `.bot-cutover/state.json`；手刪 preparing／reversing marker；直接呼叫 provider 或重跑舊 job 繞過確認。

---

## 6. Cutover 後驗證清單

- [ ] `status`：`authority_mode=cutover_valid`、state valid、cutover_id／epoch／tenants／backup／manifest 符合。
- [ ] 備份：`verifyBotCutoverBackup(backup_dir, manifest_sha256)` 通過（manifest schema、每檔 sha、路徑 containment、無 credentials／無 symlink）。
- [ ] 稽核：
  - `<TENANTS_ROOT>/.bot-cutover/audit.jsonl` 有且只有一筆本次 `cutover_applied`（cutover_id 一致）。
  - 每個 tenant `assets/catalog.db` 的 `bot_audit_log` 有且只有一筆本次 `bot_cutover_applied`（row id 精確、多 tenant 皆一致）。
  - `preparing.json` 已移除；`deployment.lock` 已釋放（正常無殘留 lock）。
- [ ] 舊 v2 client（flag off）讀 path：
  - `GET /api/harness/v2/context` 回 200；`scopeVersion:2`、`HarnessScopeV2`、`assistant_model`、`role_execution_model`、`assistant_warnings`、`model_warnings` 等舊必填欄位仍在；`authority_source=bot_store`；新 `bot`／`internal_scope_key` 只 additive。
  - legacy DTO 值與 cutover 前一致（除 additive／authority_source）；`MANGO_BOT_ROUTER=0` 重啟後仍讀 bot store，**不得**讀回舊 config `assistant_model` 或舊 role YAML。
- [ ] 舊 pending／舊路徑 chat／apply 在 cutover 後仍 409 `LEGACY_CUTOFF`；新 bot-aware 寫入走 bot store（Team／model-slots／orchestrator／proposal），不雙寫舊 YAML／config。
- [ ] Asset jobs：所有原非終態 job 維持 `needs_reconcile`，無自動續跑、零未確認 adapter 呼叫；恢復需 `resumeAssetJobAfterCutoverReconcile` 以當前 route／digest／cost／確認重驗；`generating` 中斷需人工對帳或另建 job。
- [ ] **模型可用性（真實事故後補）**：
  - 查詢 `GET /api/bots/workspace-assistant?tenant=<tenant>` 必須 `models.chat.available: true`（不是 `MODEL_DISABLED`／`BOT_MODEL_NOT_CONFIGURED`），`credential_ready` 狀態符合預期。
  - 查詢 `GET /api/harness/v2/context?tenant=<tenant>&page=/&brand=<brand>` 與 `/setup` 必須回 200，不得回 409 `MODEL_DISABLED`。
  - 檢查 `GET /api/setup/providers` 的 `enabled_llm_models` 是否包含所有實際使用的 bot binding（至少 workspace-assistant）；舊 legacy assistant_model 路徑不檢查 enabled 清單，cutover 後才由 bot resolver 強制。
  - 若缺少 provider／visible model：以供應商中心設定（`PUT /api/setup/providers/:id`）明確加入並啟用；記錄設定變更，不要為此自動 reverse。`scripts/bot-cutover.ts check` 現已以 `WORKSPACE_ASSISTANT_MODEL_DISABLED` 阻擋未啟用的 workspace-assistant 模型。
- [ ] 無 in-flight 付費／未知成本；`usage_ledger` 觀測正常；provider／模型設定與 enabled model 政策一致（禁用模型寫入回 `MODEL_DISABLED`）。
- [ ] 通知 owner／approver；保存所有輸出與時間戳（遮蔽敏感資訊）。
- [ ] 未經批准不得反向遷移；未完成以上檢查不得宣告 cutover 完成。

---

## 7. Audit／備份／狀態位置（單一真相）

所有路徑相對於 `<tenantsRoot>`（除非另註）：

| 路徑 | 用途 |
|---|---|
| `.bot-cutover/state.json` | cutover state（write-once CAS；schema_version、status=`cutover`、cutover_id、cutover_at、cutover_epoch、tenants、authority、legacy_authority、backup_dir、manifest_sha256、decisions、operator） |
| `.bot-cutover/preparing.json` | cutoff 公告（preparing marker、cutover_epoch；apply 成功後移除） |
| `.bot-cutover/reversing.json` | reverse 停寫 marker（進行中；成功或 rollback 完整後移除） |
| `.bot-cutover/reverse-journal.json` | reverse 階段日誌（started／divergence_checked／rolled_back／restore_failed／rollback_failed） |
| `.bot-cutover/audit.jsonl` | cutover／cutoff／reverse／post-seed 失敗事件（append-only；0600；還原交易會還原到前後一致 bytes） |
| `.bot-cutover/backups/<cutover_id>/` | 正式備份：`manifest.json`＋`files/`（registry §bots／tenant.yaml／role/custom overrides／orchestrator／bot overrides；不含 credentials／secrets；0700／0600） |
| `.bot-cutover/legacy-pending/` | pre-cutover pending proposal durable registry（每個 proposal JSON；跨 process 可見） |
| `.bot-cutover/legacy-pending-cutoff/<stamp>-<epoch>/` | cutoff 封存的舊 pending registry（封存後舊 pending 一律 `LEGACY_CUTOFF`） |
| `.bot-cutover.lock` | deployment lock（sibling；O_CREAT\|O_EXCL；owner/pid/host/token；同 process reentrant；不應殘留） |
| `<tenant>/assets/catalog.db` → `bot_audit_log` | per-tenant cutover 稽核（action `bot_cutover_applied`／`bot_cutover_reversed`；含 detail_json） |
| `<tenant>/overrides/bots/` | tenant bot store／projection（cutover 後 workspace-assistant 等模型權威；`bot.override.yaml`） |
| `registry/bots/` | registry base bot（engine scope base bot 寫入在 cutover 後為權威） |
| `<tenant>/overrides/bots/inventory.json` | projection inventory（preflight 驗證） |

> v4 觀察：若多 process 競爭 apply，失敗 process 可能在備份階段留下未被正式 state 指向的備份目錄。操作前後應列出 `.bot-cutover/backups/*` 與 state 的 `backup_dir` 對帳；未被 state 指向者先標記（不要自行刪除，除非 approver 確認）。

---

## 8. Reverse 條件與指令（唯顯式、可稽核、不可自動）

### 8.1 何時允許 reverse

只有以下條件**全部成立**才由 approver 批准 reverse：

- [ ] cutover 後出現無法在 bot store 修正的嚴重問題（授權者可決定回舊權威），且 owner／approver 明確書面批准。
- [ ] 所有非終態付費 job 已對帳／取消；`reverse` 的 in-flight 掃描（含 `needs_reconcile`）必須為 0，否則 `REVERSE_BLOCKED_IN_FLIGHT_JOBS` 拒絕。
- [ ] 已閱讀 divergence 結果：cutover 後若 authority 檔案有 changed／new／removed／new tenant，預設 **fail closed `REVERSE_DIVERGED`**，不得默默覆蓋；只有明確決定丟棄 cutover 後變更才可加 `--discard-cutover-changes`（新 custom role 會遷移回 role profile，並在 reverse 成功後跑 pre-cutover seed）。
- [ ] 所有 app／worker 已停止或可接受 reverse 的停寫窗口（reverse 會先寫 reversing marker 全域凍結）。
- [ ] 備份可通過 strict 驗證；`tenantsRoot`／`registryDir`／config resolver 與 apply 相同。
- [ ] 不會把 reverse 當成「flag off rollback」；reverse 完成後才回 pre-cutover。

### 8.2 Reverse 指令

```bash
# 正常（預設 fail closed on divergence）
npx tsx scripts/bot-cutover.ts reverse \
  --tenants-root "$TENANTS_ROOT" --registry-dir "$REGISTRY_DIR" --config "$CONFIG_PATH" \
  --confirm-reverse --operator "$OPERATOR"

# 可選：明確指定備份目錄（必須在 backups 內且 manifest 驗證通過）
#   --backup-dir "$TENANTS_ROOT/.bot-cutover/backups/<cutover_id>"

# 僅在 approver 明確同意丟棄 cutover 後變更時（新 custom role 遷移回 role profile）
MANGO_BOT_CUTOVER_CONFIRM=1 npx tsx scripts/bot-cutover.ts reverse \
  --tenants-root "$TENANTS_ROOT" --registry-dir "$REGISTRY_DIR" --config "$CONFIG_PATH" \
  --confirm-reverse --discard-cutover-changes --operator "$OPERATOR"
```

- 需 `--confirm-reverse` 且 env `MANGO_BOT_CUTOVER_CONFIRM=1`（缺一 dry-run／exit 2）。
- 流程：驗 state → 寫 reversing marker／journal → 重掃 in-flight → strict 驗備份 → divergence 檢查（遇 symlink fail closed）→ branch：
  - 無 divergence：單一交易還原 manifest 檔案、assistant_model config（統一 resolver）、cutover audit.jsonl、tenant audit（每筆 row id 精確 undo）、cutover state 移除。
  - `--discard-cutover-changes`：另遷移新 custom role → role profile、刪除 cutover 後 derived bot override、移除 state、重跑 pre-cutover projection seed。
- 失敗語義：
  - `REVERSE_BLOCKED_IN_FLIGHT_JOBS`：先對帳／取消 jobs；不得強行。
  - `REVERSE_DIVERGED`：列出 changed／removed／new_files／new_tenants；由人決定是否 discard 或人工處理。
  - `REVERSE_PATH_UNSAFE`／`REVERSE_DIVERGENCE_SYMLINK`／`BACKUP_VERIFY_FAILED`：fail closed；修正檔案安全問題後再評估。
  - `CUTOVER_AUDIT_FAILED`／`REVERSE_FAILED`／`REVERSE_ROLLBACK_FAILED`：交易已嘗試完整 rollback（檔案／config／audit／state）；若 rollback 完整 → state 保留 active、reversing 解除，可修正後重試；若 rollback 不完整（`REVERSE_ROLLBACK_FAILED`）→ state 與 reversing 保留（fail closed），需人工依 journal／錯誤處理，不得強改。
  - `REVERSE_POST_SEED_FAILED`（CLI 印 `ok:false`、exit 1）：還原與 state 移除已 commit，但 pre-cutover seed 未通過；**不得視為 reverse 成功**；修正 seed 問題後手動重跑：
    ```bash
    npx tsx scripts/seed-bot-projections.ts --tenants-root "$TENANTS_ROOT" --registry-dir "$REGISTRY_DIR" --config "$CONFIG_PATH"
    ```
    並確認 exit 0、`verified:true`、inventory 無 drift。
- Reverse 後驗證：
  - `state.json` 已移除；`reversing.json`／`reverse-journal.json` 已清除（或成功後移除）；preparing marker 不存在（reverse 不留 preparing）。
  - 舊 role YAML／tenant override／`assistant_model` config 已還原（含 assistant_model 恢復值）。
  - `audit.jsonl` 有 `cutover_reversed`；各 tenant `bot_audit_log` 有 `bot_cutover_reversed`。
  - pre-cutover projection seed `verified:true`；舊 API 讀舊權威（`authority_source=legacy_authority`）。
  - 不得自動 restitch cutover；如要再次 cutover 必須重跑完整 gates。

---

## 9. 停止條件（任一發生即停止並回報 approver）

- preflight 有任何 blocker、未知 state／preparing／reversing marker、state invalid。
- 任何 process 仍持有舊 pending 或在 cutoff 後仍核發舊提案／呼叫 responder。
- backup manifest 驗證失敗、備份含 credentials、symlink／路徑逃逸。
- apply 回任何未列出或非預期 error code；`CUTOVER_FINALIZATION_ROLLBACK_FAILED` 且 non-resumable。
- tenant audit 部分寫入／部分失敗（正常應已完整 rollback）。
- 任何未經確認的付費 adapter 呼叫或成本異常。
- 任何需要 reverse 的情況未取得 approver 書面批准。

---

## 10. 快速參考（指令總表）

| 動作 | 指令（皆 temp／正式依參數） |
|---|---|
| 狀態 | `tsx scripts/bot-cutover.ts status --tenants-root ... --registry-dir ... [--config ...]` |
| 前置檢查 | `tsx scripts/bot-cutover.ts check --tenants-root ... --registry-dir ... [--config ...] [--pending-proposals N]` |
| 備份 | `tsx scripts/bot-cutover.ts backup --tenants-root ... --registry-dir ... [--config ...]` |
| Cutoff | `MANGO_BOT_CUTOVER_CONFIRM=1 tsx scripts/bot-cutover.ts cutoff --tenants-root ... --registry-dir ... --confirm-cutover [--operator ...]` |
| Drain | `MANGO_BOT_CUTOVER_CONFIRM=1 tsx scripts/bot-cutover.ts drain --tenants-root ... --registry-dir ... --confirm-cutover` |
| Apply | `MANGO_BOT_CUTOVER_CONFIRM=1 tsx scripts/bot-cutover.ts apply --tenants-root ... --registry-dir ... --config ... --confirm-cutover [--drain] [--operator ...]` |
| Reverse | `MANGO_BOT_CUTOVER_CONFIRM=1 tsx scripts/bot-cutover.ts reverse --tenants-root ... --registry-dir ... --config ... --confirm-reverse [--discard-cutover-changes] [--backup-dir ...] [--operator ...]` |
| Seed（reverse post-seed 失敗後人工重跑） | `tsx scripts/seed-bot-projections.ts --tenants-root ... --registry-dir ... --config ...` |

> 再次提醒：任何真實操作必須先通過第 2 節 gates 與業主明確批准；下方紀錄是已完成的一次歷史實績。

---

## 11. 執行實績（2026-12-26）

- Tenant：`self-portfolio`（`/Users/kaecer/workspace-1/mango-pi-clients`）
- 前置：已備份 clients 至 `/tmp/mango-mpi-clients-backup-*`；real derived projection seed `tenant_written=2, verified=true`；preflight `check ok:true`（15 bots、0 in-flight、0 needs_reconcile、0 legacy pending）。
- 候選程式碼：commit `9840f9a`（H1/H9/CLI typecheck/runbook；CI `51971382217` success）；staging 完整演練成功（cutoff→drain→apply→reverse）。
- Maintenance：先停止舊 UI server（舊 process 早於 Phase2C 程式碼）。
- cutover epoch：`ef4a7cce-c82d-422b-b60b-dc79da5b0cf8`
- drain：0 jobs
- apply：`cutover_2026-12-26t16-42-04-787z_bfbe69c5`
- 備份：`.bot-cutover/backups/cutover_2026-12-26t16-42-04-787z_bfbe69c5`
- manifest SHA256：`69b50cd02e1fd7337c3c6138a01f787c406873d5203efe60fa20785329670040`
- 稽核：`/Users/kaecer/workspace-1/mango-pi-clients/.bot-cutover/audit.jsonl`
- 驗證：`status` mode=`cutover`、valid=`true`；以候選程式碼重啟 UI server（127.0.0.1:4310），`GET /api/bots?tenant=self-portfolio` 回 15 bots；未呼叫 provider。
- reverse：**尚未執行**（僅保留 explicit reverse 能力）。
- **執行後審查發現並已糾正（2026-12-26）**：cutover 後第一次驗證只看 `/api/bots` 清單，沒有檢查 bot model availability；實際 `/api/harness/v2/context?page=/setup` 與 workspace-assistant 回 `MODEL_DISABLED`，因 `mkt.config.local.yaml` 沒有 provider center `providers` 設定（legacy assistant_model 路徑不檢查 enabled 清單）。已透過供應商中心 API 啟用 `minimax-cn/MiniMax-M2.7`、`openai/gpt-4.1`、`deepseek/deepseek-v4-flash`（設定備份 `/tmp/mkt.config.local.yaml.bak-*`），驗證 workspace-assistant `models.chat.available=true`、`/api/harness/v2/context` 首頁／setup 200。其他角色 bot 仍指向未配置的 anthropic/google provider（無憑證），屬既存配置缺口，已在後續項目追蹤；`scripts/bot-cutover.ts check` 已新增 `WORKSPACE_ASSISTANT_MODEL_DISABLED` gate。
- 過程檢討：real projection seed 在舊 UI server 仍運行時執行；之後才停止 server 做 cutoff。事後驗證一致，但正式 runbook 應先完成 maintenance stop 再對 tenant 做任何寫入（含 seed）；下次依此順序。
