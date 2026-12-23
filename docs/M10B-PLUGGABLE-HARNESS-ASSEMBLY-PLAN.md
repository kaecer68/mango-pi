# M10B：可插拔 Pi 底座裝配與執行期韌性實作計畫

> **狀態**：待派工實作（M10B）  
> **目標**：借鑑 **Pi Roam**（`earendil-works/pi` `apps/roam`）的「可插拔底座裝配（Chord / Capabilities）」與「持久化執行（Pi Durable）」設計，讓 MANGO-PI 使用者能在 `Setup → Pi 底座裝配` 一鍵切換行銷底座範本、逐層開關能力模組，並在長流程（特別是 S5 多張生圖與 VLM 品檢）獲得逐項斷點續接快取，避免中斷或單卡重試時重複燒錢。

---

## 一、架構依據與核心原則

1. **Pi Roam 可插拔能力裝配**：
   - 把 MANGO-PI 執行底座拆解為 **5 層 16～20 個獨立能力模組**（`core` / `context` / `gates` / `tools` / `resilience`）。
   - 提供 **4 套一鍵底座範本**（全能行銷公司 / 極速社群貼文 / 高合規嚴格審查 / 純故事母本與文案工坊），不同客戶或品牌可各自覆寫，互不干擾。
   - **安全硬邊界（Immutable Invariants）**：`core` 層必備模組（`pi_agent_core`、`sandbox_fs`、`contract_validator`、`reviewer_tool_lock`）不可關閉，任何層級試圖關閉一律回 `400` 拒絕。
2. **Pi Durable 逐項檢查點與斷點續接**：
   - 在每個活動落盤原子化 `runs/checkpoints.json`。
   - S5 續跑或單卡失敗重跑時，只要某 `brief_id` 的輸入雜湊一致且成品圖檔完整存在，自動命中 `checkpoint_hit` 復用既有成果，不重複呼叫生圖與 VLM。
3. **3 層繼承鏈**：
   - `引擎預設 preset（registry/harnesses/）` → `客戶空間覆寫（tenants/{t}/overrides/harness.yaml）` → `品牌專屬覆寫（tenants/{t}/brands/{b}/harness.yaml）`。
   - 所有 YAML 寫回皆透過 `core/runtime/yaml-guard.ts`（保留 `# 註解` + 原子寫入 + `expected_sha256` 樂觀鎖 `409 Conflict`）。

> **零污染原則**：所有程式碼、範本、文件與測試皆保持開源引擎純淨，不夾雜任何特定客戶資料、品牌名稱或私有網址。

---

## 二、模組拆解與檔案清單

### 模組 1：可插拔能力目錄與 4 套內建底座範本

#### 1.1 `registry/harnesses/*.yaml`（新增 4 套預設範本）
1. `full-agency-studio.yaml` — **全能行銷公司模式**（預設）：全能力開啟，雙層品檢與斷點續接全開。
2. `fast-social-sprint.yaml` — **極速社群貼文模式**：關閉雙審自動重試與阻擋型 VLM（改為 `warn_only`），高速低成本產出。
3. `compliance-strict.yaml` — **高合規嚴格審查模式**：全閘門鎖定開啟、`vlm_min_score: 80`、`default_risk_appetite: safe`、`max_auto_revisions: 3`。
4. `copy-master-only.yaml` — **純故事母本與文案工坊**：關閉 `image_generation`、`playwright_layout`、`vlm_visual_qa`、`video_flow_bridge`，專注母本與多載體文案（零生圖費）。

#### 1.2 `core/runtime/harness-assembler.ts`（新增）
- 定義 `HARNESS_CAPABILITY_CATALOG`（5 層）：
  - **Core（`immutable: true`）**：`pi_agent_core`、`sandbox_fs`、`contract_validator`、`reviewer_tool_lock`
  - **Context**：`brand_non_negotiables`、`persuasion_engine`、`story_master_tree`、`anti_fatigue_memory`
  - **Gates**：`gate1a_deterministic`、`checker_dual_review`、`vlm_visual_qa`、`ogilvy_3tier_risk`
  - **Tools**：`site_probe`、`image_generation`、`playwright_layout`、`video_flow_bridge`、`always_on_newsjack`
  - **Resilience**：`durable_checkpoints`、`step_budget_guard`、`single_item_resilience`
- 每個能力定義含：`id`、`layer`、`name`、`description`、`immutable`、`depends_on`、`cost_hint`、`default_enabled`、`params_schema`。
- 核心函式：
  - `listHarnessPresets(registryDir: string): HarnessPresetSummary[]`
  - `loadHarnessPreset(registryDir: string, presetId: string): HarnessPresetFile`
  - `resolveEffectiveHarness(registryDir: string, tenantDir?: string, brandDir?: string): HarnessEffectiveConfig`
    - 回傳生效後的 `preset_id`、`preset_name`、`source_scope`（`"engine" | "tenant" | "brand"`）、`capabilities`（完整開關 map）、`params`（`vlm_min_score`、`vlm_mode`、`max_auto_revisions`、`default_risk_appetite`、`max_turns_override`、`max_cost_usd_override`）、`tenant_sha256`、`brand_sha256`、`tenant_override_exists`、`brand_override_exists`。
  - `validateHarnessConfig(capabilities, params): void`
    - 若關閉任何 `immutable: true` 能力，拋出 `ValidationError`（API 回 `400`）。
    - 依賴防呆：例如 `vlm_visual_qa` 開啟時必須開啟 `image_generation` 或 `playwright_layout`；違反時拋出清楚繁體中文 `ValidationError`。
  - `saveHarnessOverride(scopeDir, payload, expectedSha256?)`：透過 `yaml-guard` 保留註解原子寫入 `harness.yaml`。
  - `resetHarnessOverride(scopeDir, expectedSha256?)`：刪除該層覆寫檔，恢復上層預設。

---

### 模組 2：Pi Durable 逐項檢查點與執行期接線

#### 2.1 `core/runtime/durable-checkpoint.ts`（新增）
- 檔案路徑：`<campaignDir>/runs/checkpoints.json`。
- 資料結構：
  ```json
  {
    "version": 1,
    "updated_at": "2026-12-23T13:30:00.000Z",
    "stages": {
      "S5_PRODUCTION": {
        "items": {
          "AB-01": {
            "item_id": "AB-01",
            "input_hash": "...",
            "status": "completed",
            "artifact_paths": ["artifacts/visual/AB-01_background.png", "artifacts/visual/AB-01_final.png"],
            "manifest_item": { ... },
            "updated_at": "..."
          }
        }
      }
    }
  }
  ```
- 核心函式：
  - `computeCheckpointHash(value: unknown): string`（穩定序列化後計算 sha256）
  - `loadCheckpoints(campaignDir: string): DurableCheckpointsFile`
  - `getCompletedItemCheckpoint(campaignDir, stageId, itemId, inputHash): DurableCheckpointItem | null`
    - 檢查 `status === "completed"`、`input_hash` 一致、且所有 `artifact_paths` 均確實存在於磁碟。
  - `recordItemCheckpoint(campaignDir, stageId, item: DurableCheckpointItem): void`（原子寫入）
  - `clearCheckpoint(campaignDir, stageId, itemId): number`
  - `clearStageCheckpoints(campaignDir, stageId): number`
  - `summarizeCheckpoints(campaignDir): DurableCheckpointSummary[]`

#### 2.2 接線 `core/engine/visual-production.ts`
- `VisualProductionOptions` 新增可選：
  - `enableCheckpoints?: boolean`（預設 `true`）
  - `forceRegenerate?: boolean`（預設 `false`）
  - `skipVlm?: boolean`（預設 `false`）
  - `vlmMode?: "blocking" | "warn_only"`（預設 `"blocking"`）
  - `singleItemResilience?: boolean`（預設 `true`）
- 執行每張 `brief_id` 前：
  - 計算 `briefHash = computeCheckpointHash({ briefItem, designTokens, generator: runtime.imageAdapter.name, skipVlm, vlmMode })`。
  - 若 `enableCheckpoints && !forceRegenerate`，查詢 `getCompletedItemCheckpoint(options.campaignDir, "S5_PRODUCTION", briefId, briefHash)`；命中則直接復用 `manifest_item`，發出 SSE 工具事件 `checkpoint_hit`（`tool_start` / `tool_end`），不重複呼叫生圖與 VLM！
- 若 `skipVlm === true`：跳過 `runVlmQa`，將該卡記為 `vlm_verdict: "PASS"`、`vlm_tags: ["skipped_by_harness"]`、`vlm_summary: "已依目前 Pi 底座設定跳過 VLM 視覺品檢。"`。
- 每張 brief 完成後（含單卡 `FAIL` 紀錄）：呼叫 `recordItemCheckpoint` 原子落盤（僅 `completed` 供下次復用）。

#### 2.3 接線 `core/engine/state-machine.ts` 與 `ui/api/harness-routes.ts`
- `CampaignEngine` 執行各階段前讀取 `resolveEffectiveHarness(this.registryDir, tenantDir, brandDir)`：
  - `checker_dual_review === false`：跳過該階段 Checker 迴圈，直接進入人工審批（記錄 `skipped_by_harness` 於 `gate_history`）。
  - `gate1a_deterministic === false`：跳過 Gate 1A 阻擋並標記 `skipped_by_harness`（仍保留結構化 schema 驗證，因 `contract_validator` 為 immutable）。
  - `S5_PRODUCTION`：傳入 `enableCheckpoints`、`skipVlm: !harness.capabilities.vlm_visual_qa`、`vlmMode: harness.params.vlm_mode`、`singleItemResilience: harness.capabilities.single_item_resilience`。
  - `step_budget_guard`：套用 `max_turns_override` / `max_cost_usd_override`。
- `ui/api/harness-routes.ts` 的 `assembleHarnessSnapshot` 帶出 `active_harness_preset`、`harness_scope`、`enabled_capabilities`。

---

### 模組 3：REST API 與共用 DTO

#### 3.1 `shared/types.ts`（擴充）
新增：
- `HarnessLayer = "core" | "context" | "gates" | "tools" | "resilience"`
- `HarnessCapabilityDef`
- `HarnessParams`（`vlm_min_score`, `vlm_mode`, `max_auto_revisions`, `default_risk_appetite`, `max_turns_override?`, `max_cost_usd_override?`）
- `HarnessPresetSummary`
- `HarnessEffectiveConfig`
- `HarnessAssemblySnapshot`
- `HarnessAssemblyUpdatePayload`
- `DurableCheckpointItemSummary`
- `DurableCheckpointStageSummary`
- `DurableCheckpointsResponse`

#### 3.2 `ui/api/harness-assembly-routes.ts`（新增並掛載於 `ui/server.ts`）
| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| `GET` | `/api/setup/harness?tenant=&brand=` | 取得 4 套內建範本、5 層能力目錄、目前生效底座與覆寫來源／sha256 |
| `PUT` | `/api/setup/harness` | 寫入 `tenant` 或 `brand` 覆寫（套用 preset 或修改能力開關／參數）；immutable 紅線回 `400`、樂觀鎖衝突回 `409` |
| `POST` | `/api/setup/harness/reset` | 清除指定 `tenant` 或 `brand` 覆寫，恢復上層預設；樂觀鎖衝突回 `409` |
| `GET` | `/api/campaigns/:tenant/:brand/:campId/checkpoints` | 查詢活動各階段的 Durable Checkpoints 清單 |
| `DELETE` | `/api/campaigns/:tenant/:brand/:campId/checkpoints/:stageId` | 清除該階段（或 `?item_id=` 單項）檢查點，讓下次續跑重新生成 |

---

### 模組 4：前端 UI

#### 4.1 `ui/web/src/api.ts`
新增：`getHarnessAssembly`、`updateHarnessAssembly`、`resetHarnessAssembly`、`getCampaignCheckpoints`、`clearCampaignCheckpoints`。

#### 4.2 `ui/web/src/SetupPage.tsx`
- 新增第 5 個分頁 **`Pi 底座裝配`**（`id: "harness"`，支援 `/setup?tab=harness` 直達）。
- 頂部「作用範圍切換」：`目前客戶共用覆寫` vs `目前品牌專屬覆寫`（明確顯示繼承來源膠囊：`引擎預設` / `客戶覆寫` / `品牌覆寫`）。
- **4 張一鍵範本卡**：點擊即時套入草稿預覽並顯示差異提示。
- **5 層可插拔能力裝配矩陣**：Core 層帶鎖頭標籤禁止關閉；其餘 4 層提供清晰開關、相依提示與成本影響標籤。
- **進階參數區**：`VLM 最低合格分數`、`VLM 模式（blocking / warn_only）`、`自動退回上限`、`預設風險胃納（safe / bold / wild）`、`單步回合／費用上限覆寫`。
- 底部「儲存裝配」與「恢復上層預設」按鈕（處理 `400` 紅線錯誤與 `409` 衝突重載）。

#### 4.3 `ui/web/src/WorkflowPage.tsx`
- 頁面頂部顯示目前生效底座膠囊（例：`Pi 底座：全能行銷公司模式（引擎預設）`）＋「調整底座」按鈕直跳 `/setup?tab=harness`。

#### 4.4 `ui/web/src/VerifyPage.tsx`
- 在 `S5_PRODUCTION` 區塊載入 `getCampaignCheckpoints`：若有已完成快取項，顯示「斷點快取：已保存 N 項完成品（續跑自動跳過不重費）」橫幅與 **【清除快取重跑】** 按鈕。

---

### 模組 5：單元測試與 Playwright E2E 驗收

#### 5.1 `tests/m10b-pluggable-harness.test.ts`（新增）
完整驗證：
1. 4 套內建範本載入與 3 層繼承（`engine → tenant → brand`）。
2. 安全硬邊界：試圖關閉 `sandbox_fs` / `contract_validator` / `reviewer_tool_lock` 必回 `400`。
3. 依賴防呆：關閉 `image_generation` 與 `playwright_layout` 但保留 `vlm_visual_qa` 時回 `400`。
4. YAML 註解保留、過期 `expected_sha256` 回 `409`、`POST /reset` 恢復上層預設。
5. **Pi Durable Checkpoints**：第一次 S5 2 張 brief（第 1 張成功、第 2 張失敗）寫入 `runs/checkpoints.json`；第二次續跑時第 1 張命中 `checkpoint_hit`（生圖呼叫次數 = 0，只重跑第 2 張）；呼叫 `DELETE /checkpoints/S5_PRODUCTION` 後重新生成。
6. **Runtime 接線**：關閉 `vlm_visual_qa` 時 S5 跳過 VLM；關閉 `checker_dual_review` 時階段跳過 Checker 迴圈直接進審批。

#### 5.2 `scripts/phase3-e2e.ts`（擴充）
- 驗證 `/setup?tab=harness` 載入 4 張範本卡與 5 層能力開關、切換範本並儲存至隔離租戶、確認 `Workflow` 頁顯示新底座名稱。
- 輸出截圖：`/tmp/mango-pi-phase3-shots/09-setup-harness-assembly.png`。
- 全程零 console error / 零 pageerror。

---

## 三、驗收指令清單

```bash
npm --prefix ui/web run typecheck && npm --prefix ui/web run build
npm run typecheck && npm run build
npm test
npx tsx scripts/phase3-e2e.ts
```

以及零污染檢查（確認輸出 `ZERO_POLLUTION_OK`）。

完成後請產出 `M10B_REPORT.md`（不 commit、不 push），並以 `hc send t2f "M10B done"` 回報。
