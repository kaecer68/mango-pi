# Phase 2 派工簡報（執行者：`t2g`）

> 工作目錄限定：**`/Users/kaecer/workspace-1/mango-pi`**
> 禁止修改：`/Users/kaecer/workspace-1/pm-os-pi`、`/Users/kaecer/workspace-1/mango-pi-clients`
> 禁止動作：**不要執行 `git commit` 或 `git push`**（由主控代理驗收後處理）。

---

## 必讀文件

1. `/Users/kaecer/workspace-1/mango-pi/docs/CONSTITUTION-SSOT.md`
2. `/Users/kaecer/workspace-1/mango-pi/docs/IMPLEMENTATION-PLAN-V1.md`
3. `/Users/kaecer/workspace-1/mango-pi/shared/types.ts`
4. `/Users/kaecer/workspace-1/mango-pi/core/runtime/yaml-guard.ts`
5. `/Users/kaecer/workspace-1/mango-pi/core/engine/override-resolver.ts`
6. `/Users/kaecer/workspace-1/mango-pi/registry/schemas/funnel_attribution.schema.json`

---

## 架構與相容性約束

- **完全向後相容**：保留所有既有 REST / SSE / 舊 SSR 路由，確保既有 **24 test files / 112 tests** 全數維持通過。
- **模組化掛載**：在 `ui/api/` 新增下列 5 支模組化路由檔，於 `ui/server.ts` 掛載並擴充 `UiServerOptions`（支援測試注入）。
- **共用 DTO 乾淨**：新增 DTO 型別放在 `shared/types.ts`，**禁止在 `shared/types.ts` import 任何 Node 專屬模組**。
- **安全與資料完整性鐵律**：
  1. 所有 YAML 寫回必須使用既有 `yaml-guard`（AST 保留註解）＋ SHA-256 樂觀鎖（支援 `expected_sha256` 或 HTTP `If-Match`，不符回 `409 Conflict`）。
  2. 所有租戶路徑與備份檔名嚴格防路徑穿越（禁止 `..`、絕對路徑逃逸、symlink 越界）。
  3. 審查官角色（reviewer）之 `forbidden_tools` 不可覆寫聯集必須強制包含 `["write_draft", "bash", "edit"]`，任何嘗試移除上述工具的請求一律回 `400 Bad Request`。

---

## 模組 1｜`Team` 角色寫入與績效統計 API（`ui/api/team-routes.ts`）

1. `PATCH /api/roles/:roleId`
   - Body 支援：`scope?: "tenant" | "engine"`（預設 `"tenant"`）、`tenant?: string`、`expected_sha256?: string`、`confirm_engine_edit?: boolean`、`patch`（如 `display_name`、`description`、`default_model_alias`、`default_max_turns`、`ref_vlm_optional`、`skills_add`、`skills_remove`、`role_meta`、`forbidden_tools`、`overlay_append`、`disabled` 等）。
   - `scope: "tenant"`：以 Patch/Append 寫入 `tenants/{t}/overrides/roles/{roleId}/profile.override.yaml` 與 `overlay.append.md`（不整份拷貝公開引擎範本）。
   - `scope: "engine"`：必須明確帶 `confirm_engine_edit: true`，否則回 `400`；帶確認時以 `yaml-guard` 寫入 `registry/roles/...`。
   - 審查官角色若嘗試解鎖 `write_draft` / `bash` / `edit`（透過 `allowed_tools` 或移除/覆寫 `forbidden_tools`），一律回 `400`。
   - 若提供 `expected_sha256` 或 `If-Match` 且與當前磁碟檔案 SHA-256 不符，回 `409`。
2. `POST /api/roles`
   - 在 `tenants/{t}/overrides/roles/{slug}/` 建立自訂角色（含 `profile.yaml` 與 `overlay.md`），必須綁定 `registry/schemas/` 內**已存在**的 Schema 檔名（`schema` 欄位；不存在回 `400`）。
   - 若 `kind === "review"`（或審查角色），預設強制綁定 `review_verdict.schema.json` 並硬鎖 `forbidden_tools: ["write_draft", "bash", "edit"]`。
   - slug 衝突回 `409`。
3. `DELETE /api/roles/:roleId?tenant=<slug>`
   - 自訂租戶角色：刪除 `tenants/{t}/overrides/roles/{roleId}/`。
   - 內建角色：**絕不刪除公開 `registry/` 檔案**，僅在該租戶 override 寫入 `disabled: true`。
4. `POST /api/roles/restore-defaults`
   - Body：`{ tenant }`。清除該租戶內建角色的 `disabled` 標記／重設 built-in override（可保留或依參數選擇清除自訂角色），回傳還原後的角色清單。
5. `GET /api/tenants/:tenant/roles/metrics`
   - 彙整每位角色的 `active_count`、`total_count`、`pass_rate` / `intercept_rate`、`avg_cost_usd`、`total_cost_usd`、`top_rejection_reasons`（Top 3）。
   - 資料來源優先讀取該租戶的 `catalog.db`（`usage_ledger`）、各 campaign `campaign_state.json` 與審查裁決檔；無歷史資料時回傳安全的零值結構（不得拋錯）。

*(同步確認 `GET /api/roles` 預設排除 `internal_probe: true` 與租戶層 `disabled: true` 的角色，並回傳合併租戶覆寫後的 `display_name`、`default_model_alias`、`role_meta`、`sha256`。)*

---

## 模組 2｜`Target` 父子樹與品牌底座 API（`ui/api/target-routes.ts`）

1. `POST /api/targets/probe`
   - Body：`{ url, maxLinks? }`，呼叫 `core/adapters/site-probe.ts`。
   - 在 `UiServerOptions` 新增可選 `siteProbeFetcher?: SiteProbeFetcher` 供離線單元測試注入，避免 CI 連外網。
2. `PUT /api/brands/:tenant/:brand/subject`
   - Body：`{ owner_scale_goal?: "300k" | "10m" | "100m", mode?: "url" | "product", base_url?: string, products?: ProductCatalogItem[], expected_sha256?: string }`。
   - 以 `yaml-guard` ＋ SHA-256 樂觀鎖更新 `brand.yaml`（`owner_scale_goal`、`mode`、`base_url`）與 `products/catalog.json`；回傳最新檔案 `sha256`。
3. `PUT /api/brands/:tenant/:brand/redlines`
   - Body：`{ banned_words?: string[], blocked_channels?: string[], tone?: string, public_contacts?: string[], colors?: string[], font_note?: string, expected_sha256?: string }`。
   - 以 `yaml-guard` ＋ SHA-256 樂觀鎖更新 `gate-rules.yaml`、`design-tokens.json`、`brand.yaml`；若 `expected_sha256` / `If-Match` 不符回 `409`。
4. `POST /api/campaigns/:tenant/:brand/:campId/clone`
   - 建立新專案容器（支援可選 `{ name?, product_id?, note? }`），複製原專案 `inputs/` 快照與設定（**不得修改來源專案**），回傳新專案摘要。
5. `DELETE /api/campaigns/:tenant/:brand/:campId`
   - 若 `RunManager` 偵測到該專案仍有活躍執行中的 Run，回 `409 Conflict`；否則安全刪除專案目錄。

---

## 模組 3｜下游退件權、S7 漏斗歸因與三層進化 API（`ui/api/governance-routes.ts`）

1. `POST /api/campaigns/:tenant/:brand/:campId/stages/:stageId/reject-upstream`
   - Body：`{ target_stage_id, reason }`。
   - 驗證目標關卡確實存在；將 `target_stage_id` 狀態設為 `revised`（並保存 `rejection_reason`、`rejected_from: stageId`、`rejected_at` 於 `campaign_state.json`），並將受影響的下游關卡標記為 `stale`。
2. `POST /api/campaigns/:tenant/:brand/:campId/funnel/diagnose`
   - Body：`{ funnel_metrics, feedback_notes?, dispatch_ticket?: boolean }`。
   - 實作 `CONSTITUTION-SSOT.md` 的確定性斷點歸因規則（絕不錯怪無關下游）：
     - 低曝光（如 `impressions < 500`）→ 主責 **`S3`**（行銷企劃＋市場總監確認方向）
     - 低點擊率 CTR（如 `< 0.8%`）→ 主責 **`S3`**（受眾／切角）
     - 高 3 秒跳出率（如 `> 70%`）→ 主責 **`S5`**（視覺質感／首屏）或 `S3`（圖文承諾不符）
     - 低捲動深度（如 `< 40%`）→ 主責 **`S4`**（文案設計）
     - 低加購率（如 `< 2%`）→ 主責 **`S2`**（產品價值／證據／價格）
     - 高加購低結帳（如 `< 30%`）→ 主責 **`S2`**（運費門檻與結帳體驗）
   - 輸出必須嚴格通過 `registry/schemas/funnel_attribution.schema.json`（單一標準 required：`["funnel_metrics", "breakpoints", "primary_owner_stage", "corrective_tickets"]`，`primary_owner_stage` 為 `S1`–`S6`）。
   - 落盤 `07_funnel_attribution.json`；若 `dispatch_ticket: true`，同步於對應主責關卡寫入修正工單紀錄並標記需處理狀態。
3. `GET /api/tenants/:tenant/evolutions` & `POST /api/tenants/:tenant/evolutions/:id/adopt`
   - 儲存／讀取 `tenants/{t}/evolutions.json`（涵蓋三層：`rule` / `skill` / `strategy_weight`；若檔案尚未存在，可從預設或既有退回紀錄自動推導初始化提案，避免空陣列）。
   - 採納 `rule`：安全追加禁用詞至指定品牌 `gate-rules.yaml`（使用 `yaml-guard`）。
   - 採納 `skill`：寫入 `tenants/{t}/overrides/skills/{slug}/SKILL.md` 並可選擇掛載至指定角色 `skills_add`。
   - 採納 `strategy_weight`：更新品牌 `strategy_weights.json`。
   - 已採納提案再次採納時回傳 idempotent `200` 或清楚 `already_applied: true`。

---

## 模組 4｜右側 Scoped Harness AI 與參數回填 API（`ui/api/harness-routes.ts`）

1. `POST /api/harness/chat`
   - Body：`{ tenant, brand, campId?, stageId?, roleId?, mode: "intel" | "collab", message }`。
   - **從磁碟真實組裝 Harness 邊界卡快照** `harness`: `{ role_id, role_name, model_alias, locked_truths[], active_skills[], hard_boundaries[] }`。
   - 支援在 `UiServerOptions` 注入 `harnessResponder`（供測試／未來接 `pi-ai` 真實呼叫）；預設內建**離線確定性情報分類與防呆正規化引擎**（無需連網、零 Token 消耗）：
     - 客戶抗拒／私訊阻力（如「沒磨豆機」「怕買大包」）→ 提議 `backfill_objection`（回填 `S2` 抗拒點）。
     - 競品動態／市場位移（如「競品」「聯名」「99 元」）→ 提議 `backfill_market_gap`（回填 `S1` 競品空缺）。
     - 模糊指令（如「高級一點」「質感好一點」）→ 回傳 `guard: true` 防呆提示＋提議 `normalize_creative_brief`（正規化為具體字數／留白／定價質感規範）。
     - 錯誤歸因（如「沒流量…重畫」「改圖」）→ 回傳 `guard: true` 漏斗防呆＋駁回改圖、導向 `S3` 導流補強提案。
     - 建技能指令（含「技能」「SKILL」）→ 提議 `install_skill`。
     - 改文案指令（含「改寫」「文案」）→ 提議 `update_s4_copy`。
   - 回傳 `{ harness, reply, guard?, proposal? }`。
2. `POST /api/harness/apply`
   - Body：`{ tenant, brand, campId?, proposal }`。
   - 依 `proposal.kind` 驗證並真正寫入磁碟：
     - `backfill_objection` → 更新 `positioning` 產物 `top_objections` 並附加至 `intel_bank.json`。
     - `backfill_market_gap` → 更新 `macro_market` 產物 `mental_gap` 並附加至 `intel_bank.json`。
     - `normalize_creative_brief` → 更新 `campaign_plan` 產物 `creative_brief`。
     - `route_s3_traffic` → 在 `campaign_plan` 新增導流補強切角並標記 `S3` 修正工單。
     - `install_skill` → 寫入 `tenants/{t}/overrides/skills/{slug}/SKILL.md` 並在角色 override 追加 `skills_add`。
     - `update_s4_copy` → 寫入對應草稿檔並立即跑 **Gate 1A** 檢查；若命中禁用詞等 BLOCK 錯誤，回傳 **`422 Unprocessable Entity`**（不覆寫合格稿件）。

---

## 模組 5｜`Setup` 儲存根目錄與快照備份還原 API（`ui/api/setup-routes.ts`）

1. `GET /api/setup/storage` & `PUT /api/setup/storage`
   - 檢視／安全更新執行期 `tenantsRoot`（驗證路徑非空、可解析，並在 `GET` 回傳當前路徑與存在狀態）。
2. `POST /api/setup/backup`
   - 在 `<tenantsRoot>/_backups/` 建立帶時間戳的 JSON 快照（備份指定租戶或全部租戶的配置／紅線／overrides／evolutions／intel_bank 索引）。
3. `GET /api/setup/backups`
   - 列出 `<tenantsRoot>/_backups/` 下可用快照（id、created_at、size_bytes、note、tenant_count）。
4. `POST /api/setup/restore`
   - Body：`{ backup_id }`。嚴格防路徑穿越（拒絕 `/`、`..`、不存在的 snapshot），還原快照內容並回傳還原統計。

---

## 測試與驗收要求

### 新增測試檔
1. `tests/phase2-team-target-api.test.ts`
   - `Team`：租戶 Patch/Append 寫入保留 YAML 註解、樂觀鎖 `409`、未帶 `confirm_engine_edit` 寫 engine 回 `400`、審查官解鎖 `write_draft` 回 `400`、建立自訂角色／刪除（不刪公開 `registry/`）／還原預設、role metrics 零值與真實彙整。
   - `Target`：`/api/targets/probe` 離線注入 fetcher、subject/redlines 更新與 `409` 衝突、campaign clone 不改動來源、active run 刪除回 `409`。
2. `tests/phase2-governance-harness-setup-api.test.ts`
   - 下游退件權 `reject-upstream`（目標 `revised`、下游 `stale`）。
   - `funnel/diagnose` 情境 A/B/C 歸因正確性＋嚴格通過 `funnel_attribution.schema.json`＋工單寫入。
   - `evolutions` 讀取與三層採納（Rule 更新 `gate-rules.yaml`、Skill 寫入 `SKILL.md`、Strategy 更新 `strategy_weights.json`）與 idempotent 行為。
   - `harness/chat` 與 `harness/apply`：抗拒點回填 S2、`高級一點` 防呆正規化、`沒流量重畫圖` 駁回、`update_s4_copy` 命中禁用詞回 `422`、`install_skill` 落地。
   - `setup` 儲存路徑檢視、建立快照、列舉、還原、防路徑穿越 `400/404`。

### 必跑驗收指令
1. 零污染掃描（確認 `core/ registry/ ui/api/ shared/ examples/ tests/ docs/PRD-Marketing-OS.md docs/CONSTITUTION-SSOT.md README.md package.json` 0 命中）。
2. 完整建置與測試：
   ```bash
   npm run typecheck && npm run build && npm --prefix ui/web run typecheck && npm --prefix ui/web run build && npm test
   ```

### 完成回報
1. 寫入 `/Users/kaecer/workspace-1/mango-pi/PHASE2_REPORT.md`（新增端點清單、測試數、驗收結果）。
2. 終端回覆：`PHASE2 done: /Users/kaecer/workspace-1/mango-pi/PHASE2_REPORT.md`。
