# UAT-001 問題修復派工簡報（執行者：`t2g`）

> 工作目錄限定：**`/Users/kaecer/workspace-1/mango-pi`**
> 禁止修改：外部客戶資料目錄或任何其他專案目錄
> 禁止動作：**不要執行 `git commit` 或 `git push`**（由主控代理驗收後處理）。
> 零污染紅線：本開源 Repo 內任何新增程式、測試與文件皆不得包含任何真實客戶品牌或網域字樣。

---

## 本批修復目標（共 10 項，依 P0 → P3 一次修清）

### 1. [P0] 新增「品牌切換」與「UI 新增品牌」入口（`UAT-001-01`）
- **`TopBar.tsx` + `WorkspaceContext.tsx`**：
  - 頂欄情境膠囊升級為 **`[客戶 ▾] › [品牌 ▾] › [專案 ▾]`**（同客戶下有多品牌時可自由切換，切換後自動同步更新專案清單、網址與狀態）。
  - 注意寬度自適應，避免繁中品牌名／專案名截斷或擠爆 `1440×900` 導覽列。
- **`ui/api/target-routes.ts`**：
  - 新增 `POST /api/tenants/:tenant/brands`（建立標準品牌目錄骨架：`brand.yaml`、`gate-rules.yaml`、`design-tokens.json`、`product-marketing.md`、`strategy_weights.json`、`products/catalog.json`；驗證 `brand_id` slug 合法且防路徑穿越，重複回 `409`）。
- **`TargetPage.tsx`**：
  - 提供品牌切換顯示與 **`＋ 新增品牌`** Modal，讓新客戶網站能 100% 純靠 UI 建檔。

### 2. [P0] 修正新產品建案 500 阻斷（`UAT-001-02`）
- **`core/engine/state-machine.ts::createCampaign`**：
  - **僅當跳過上游階段**（例如 `fromStage` 位於需要 `product_positioning@v1` 的階段，如 `S2_STRATEGY` 及之後）時，才強制要求存在 `products/{productId}.json` 定位檔。
  - 正常從頭開案（未指定 `fromStage` 或從 `S0_CATALOG` / `S1A_PM_MACRO` 起步）時，若 `products/{productId}.json` 尚未建立，**應允許使用 `products/catalog.json` 內的產品條目順利建案**，並將 `selected_product_id` 記錄於專案初始狀態與快照，讓後續產品經理關卡正式產出定位檔。
  - 若確實為跳過上游卻缺少定位檔，請拋出具明確錯誤碼的結構化錯誤（API 回 **`400 Bad Request`**，**禁止回 `500`**）。

### 3. [P1] 建案前置驗證與失敗回滾（`UAT-001-03`）
- **`core/engine/state-machine.ts::createCampaign`**：
  - 將所有前置檢核（pipeline、product 定位檔需求、brand 目錄存在性等）**移到 `fs.mkdirSync` 建立 campaign 目錄之前**。
  - 若建立過程中發生任何例外，於 `catch` 清除本次新建的空殼目錄（僅限本次新建的目錄，絕不誤刪既有目錄）。

### 4. [P1] 持久化並全站顯示人類可讀「專案名稱」與備註（`UAT-001-04`）
- 擴充 `shared/types.ts`、`createCampaign`、`POST /api/campaigns/launch`、`GET /api/campaigns` 與 `campaign_state.json`：正式接收並持久化可選欄位 `name`、`note`。
- `TargetPage.tsx` 新增專案時確實將使用者輸入的 `name`／`note` 送給後端。
- `TopBar.tsx`、`HomePage.tsx`、`TargetPage.tsx`、`VerifyPage.tsx` 一律優先顯示 `name`（若無則回退顯示 `campaign_id`）。

### 5. [P1] 模型別名相容回退（避免本機舊別名設定炸掉）
- **`core/runtime/model-config.ts::resolveModelAlias`**：
  - 補齊標準雙向回退映射（僅當精確 alias 不存在於 `model_aliases` 時觸發）：
    - `balanced` ↔ `general-balanced`
    - `fast-cheap` ↔ `fast-json`
    - `vision-qa` ↔ `vlm-qa`
    - `creative-copy` ↔ `balanced` ↔ `general-balanced`
  - 若仍找不到，最後回退至 `config.defaults.model_alias`（保留清楚 log/警示），避免本機舊版 `mkt.config.local.yaml` 在進 LLM 實彈時報錯中斷。

### 6. [P2] API 錯誤訊息去路徑化與白話指引（`UAT-001-05`）
- 在 `ui/api/campaign-routes.ts`、`ui/api/target-routes.ts` 與 `ui/api/utils.ts` 確保錯誤訊息**不直接暴露伺服器本機絕對路徑（如 `/Users/...`）**。
- `TargetPage.tsx` 建案錯誤框顯示白話繁中說明與建議動作（例如「此產品尚未建立基準定位，若要跳過上游請先從頭執行完整流程」）。

### 7. [P2] 消除不存在 Campaign URL 的重複 404 報錯（`UAT-001-06`）
- **`WorkspaceContext.tsx` / `VerifyPage.tsx`**：
  - 當 URL 帶入的 `campId` 不存在於已載入的 campaign 清單時，不盲目連打 `/stages/:stageId` 製造多筆 `404` console error，改為直接顯示友善空狀態與「前往 Target 建立／切換專案 →」按鈕。

### 8. [P2] 右側 `Harness` 快捷情境改為品牌中立（`UAT-001-08`）
- **`ui/web/src/HarnessChatRail.tsx`**：
  - 將寫死於程式碼中的咖啡示範文字（如「沒磨豆機」「99 元超商聯名」）替換為通用且品牌中立的行銷情境膠囊（或動態代入當前品牌名稱，例如「客戶私訊反映的購買阻力」、「競品推出低價方案搶市」、「幫我把視覺調高級一點」、「現在沒流量，叫美工重畫圖」）。

### 9. [P3] `Workflow` 按鈕關數與實際節點數一致（`UAT-001-07`）
- **`ui/web/src/WorkflowPage.tsx`**：
  - 動態計算並顯示各模式預設的實際節點數（避免按鈕寫「完整 7 關 / 快閃 4 關」但畫面渲染 8 / 5 關造成操作者猶豫）。

### 10. [P3] `Team` 與 `Verify S7` 技術代碼轉白話繁中（`UAT-001-09`）
- **`ui/web/src/TeamPage.tsx`**：將 `主場 S3_COPY` 等內部代碼轉為白話階段名（如 `主場：依載體定稿文案與腳本`）。
- **`ui/web/src/VerifyPage.tsx`**：將 `S7` 漏斗診斷中的英文指標 key（`impressions`、`ctr`、`bounce_3s`、`scroll_depth`、`add_to_cart`、`checkout`）、`主責 S3`、`CONSTITUTION-SSOT` 等字樣轉為白話繁中標籤（如 `曝光量`、`點擊率`、`負責關卡：行銷企劃`、`核心歸因準則`）。

---

## 測試補強與必跑驗收

### 必補單元／API 測試
1. `POST /api/tenants/:tenant/brands`（建立成功、重複 `409`、非法 slug `400`）。
2. `createCampaign`：① 無 `products/{id}.json` 但從頭開案（`S0`/`S1`）成功；② 跳過上游（`fromStage: S2_STRATEGY`）缺少定位檔回 `400` 且**不殘留空殼目錄**、錯誤訊息不含本機絕對路徑；③ `name` 與 `note` 正確持久化並出現在 `GET /api/campaigns`。
3. `resolveModelAlias` 雙向回退映射（`balanced ↔ general-balanced`、`fast-cheap ↔ fast-json`、`vision-qa ↔ vlm-qa`）。
4. 更新 `scripts/phase3-e2e.ts` 驗證頂欄存在「品牌切換」選單、`Harness` 快捷無舊咖啡示範文案。

### 必跑驗收指令
1. 零污染掃描：`core/ registry/ ui/api/ ui/web/src/ ui/server.ts shared/ examples/ tests/ docs/PRD-Marketing-OS.md docs/CONSTITUTION-SSOT.md README.md package.json` 確認 0 命中。
2. 完整建置與測試：
   ```bash
   npm --prefix ui/web run typecheck && npm --prefix ui/web run build && npm run typecheck && npm run build && npm test && npx tsx scripts/phase3-e2e.ts
   ```

### 完成回報
1. 寫入 `/Users/kaecer/workspace-1/mango-pi/UAT_FIX_REPORT.md`（簡列 10 項修復對照、修改檔案、測試通過數與 E2E 結果）。
2. 終端回覆：`UAT-001-FIX done: /Users/kaecer/workspace-1/mango-pi/UAT_FIX_REPORT.md`
