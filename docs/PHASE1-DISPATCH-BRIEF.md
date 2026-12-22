# Phase 1 派工簡報（執行者：`t2g`）

> 工作目錄限定：**`/Users/kaecer/workspace-1/mango-pi`**
> 禁止修改：`/Users/kaecer/workspace-1/pm-os-pi`、`/Users/kaecer/workspace-1/mango-pi-clients`
> 禁止動作：**不要執行 `git commit` 或 `git push`**（由主控代理驗收後處理）。

---

## 必讀文件（動手前先讀完）

1. `/Users/kaecer/workspace-1/mango-pi/docs/CONSTITUTION-SSOT.md`
2. `/Users/kaecer/workspace-1/mango-pi/docs/IMPLEMENTATION-PLAN-V1.md`

---

## 執行任務清單（依序完成）

### 1. 正名 `mango-pi`（保留 `mkt` 指令相容）
- 更新 `package.json` 的 `name`（`mango-pi`）與 `description`（繁中說明，對齊 `MANGO-PI — Marketing Agent Network for Growth & Operations`），保留 `"mkt": "tsx core/cli.ts"` 等既有 scripts。
- 更新 `README.md` 與 `docs/PRD-Marketing-OS.md`：將 repo 名稱/路徑範例改為 `mango-pi`，並移除任何將內部品牌混入公開工具的敘述（統一改寫為「多客戶獨立隔離架構」）。

### 2. 清除歷史殘留污染（6 個區塊全清）
請先用 grep 盤點再逐一清理，目標是**完全消除特定技術爬蟲／單一專案殘留**：
1. `core/runtime/skill-composer.ts`：
   - 從 `CORE_SKILL_WHITELIST` 移除技術檢核專用技能（保留通用行銷核心 skills，並可視需要補充通用研究技能）。
2. `core/engine/loop-scheduler.ts` 與 `registry/loops/`：
   - 將 `weekly-seo-ai-check.yaml` 替換為通用巡檢 `weekly-competitor-watch.yaml`（移除爬蟲規則與相關腳本預設路徑，改寫為中立競品與市場動態巡檢訊號）。
   - 若既有測試引用舊 loop id，同步更新測試至新 loop id。
3. `registry/roles/site-crawler/` 與探針下沉：
   - 新增輕量確定性探針模組 `core/adapters/site-probe.ts`（接受 URL、回傳基本站點中繼資訊／標題／連結摘要供後續拆品使用；具備離線注入 fetcher 介面以便單元測試）。
   - `registry/roles/site-crawler/profile.yaml` 移除技術爬蟲技能殘留，並加上 `internal_probe: true`（標記為內部工具相容層，不列入預設 12 人 UI 團隊名單）。
4. `registry/pipelines/full-launch.yaml` 與 `registry/pipelines/quick-campaign.yaml`：
   - 移除硬編碼特定商品 ID 與舊技術技能引用，改為通用「依網站或輸入證據拆解多產品並鎖定目標產品」指示。
5. `examples/demo-tenant/`：
   - 將範例品牌改寫為完全中立的示範品牌 **`nordic-roast`**（精品咖啡體驗盒／雙週續訂／企業禮盒，與 `design/mango-pi-mockup.html` 一致）。
   - 替換舊 `prod_starter_audit.json` 為 `prod_starter_box.json` 並更新 `catalog.json` 與相關範例檔。
6. `tests/`：
   - 替換 `tests/fixtures/skills/ai-seo/` 為中立測試 fixture（如 `reverse-engineer-marketing` 或 `market-research`）。
   - 更新 `tests/helpers/mock-llm.ts`、`tests/state-machine-dag.test.ts`、`tests/loops-scheduler.test.ts`、`tests/ui-server.test.ts`、`tests/deterministic-gate.test.ts` 等所有包含舊殘留詞或舊商品 ID 的測試與假資料，統一改用 `nordic-roast` 中立示範資料。

### 3. 對齊憲法 12 位角色註冊表（7 執行 ＋ 5 審查）
在 `registry/roles/` 補齊並標準化所有 12 位預設角色（**保留既有 slug `pm-macro` / `pm-product` 避免破壞狀態機相容性**）：
- **新增第 7 位執行專家**：`registry/roles/distribution-ops/{profile.yaml,overlay.md}`
  - 顯示名稱：`分發營運專員`
  - 核心職責：授權總檢、UTM 追蹤、安全草稿推送、漏斗數據與輿情回收
  - `default_model_alias: fast-cheap`、`default_max_turns: 12`、`forbidden_tools: [bash, edit]`（另於 `overlay.md` 明定預設僅建立草稿、禁止未授權公開發文）
- **更新全部 12 位角色 `profile.yaml`**，補齊以下可選標準欄位（不破壞現有讀取器）：
  - `display_name`（對齊憲法正名：`市場總監`、`產品經理`、`行銷企劃`、`文案設計`、`美術設計`、`影音導演`、`分發營運專員`、`定位審查官`、`企劃審查官`、`文案審查官`、`視覺構想審查官`、`成品品檢官`）
  - `default_model_alias`（落實 G13：`art-director`、`video-director`、`brief-auditor` 預設用文字槽位 `balanced` / `reasoning-high`，並設 `ref_vlm_optional: true`；只有 `vlm-visual-qa` 設 `vision-qa`）
  - `default_max_turns`（執行 14 / 分發 12 / 審查 10）
  - `role_meta`: `stage_home`, `owns`, `handoff`, `intel_type`
- 同步補強 `pm-macro/overlay.md`（強調：接收業主年度規模目標、管方向與邊界、不越權決定預算）、`pm-product/overlay.md`（四維賣法、證據鏈、SKU 門檻、抗拒點）、`strategist/overlay.md`（5 屏說服線框、無廢話載體簡報、統籌分發與市場反應）、`copywriter/overlay.md`（80% 正向傳播彈藥優先、依載體分流輸出、後置紅線安檢）。
- 更新 `shared/types.ts`（僅擴充可選欄位，保持既有 DTO 完全相容）與角色讀取器（若 `ui/api/registry-routes.ts` 有硬編碼清單，排除 `internal_probe: true` 於預設 12 人 UI 列表但保留內部相容查詢）。

### 4. Schema 向後相容擴充 ＋ 新增漏斗歸因 Schema
- 向後相容擴充（新欄位均不得放入 `required`，避免破壞既有驗證測試）：
  - `registry/schemas/macro_market.schema.json`：加可選 `owner_scale_goal`、`battlefield_boundary`、`excluded_segments`、`mental_gap`
  - `registry/schemas/positioning.schema.json`：加可選 `proof_chain`、`sku_structure`、`top_objections`
  - `registry/schemas/campaign_plan.schema.json`：加可選 `landing_wireframe`、`hooks`、`creative_brief`、`distribution_schedule`
  - `registry/schemas/copy_bundle.schema.json`：加可選 `carrier_type`（`social_post` / `poster_copy` / `carousel_script` / `short_video_script`）
- 新增 `registry/schemas/funnel_attribution.schema.json`（記錄 6 階段漏斗指標、異常斷點、唯一主責關卡 `S1`–`S6` 與修正工單內容）。

---

## 新增／補強測試建議

- `tests/site-probe.test.ts`：測試 `core/adapters/site-probe.ts` 離線注入 fetcher 拆解標題、連結與錯誤處理。
- `tests/constitution-registry.test.ts`：驗證預設 12 位角色（7 執行 + 5 審查、`internal_probe` 不混入）、G13 模型槽位正確性（僅 `vlm-visual-qa` 強制 `vision-qa`）、以及新 `funnel_attribution.schema.json` 合法／非法樣本校驗。

---

## 必跑驗收指令

完成後請在 `/Users/kaecer/workspace-1/mango-pi` 執行並確認全部通過：

1. **零污染掃描**（應回傳空結果 / exit 1；排除 `node_modules`、`dist`、`.git`）：
   確認 `core/ registry/ examples/ tests/ docs/PRD-Marketing-OS.md docs/CONSTITUTION-SSOT.md README.md package.json` 內**無任何舊客戶名稱、舊專案詞、技術爬蟲設定檔名、舊商品 ID、或舊 repo 名稱殘留**（`grep` 掃描應為 **0 命中**）。
2. **完整建置與測試**：
   ```bash
   npm run typecheck && npm run build && npm --prefix ui/web run typecheck && npm --prefix ui/web run build && npm test
   ```

---

## 完成回報格式

1. 寫入 `/Users/kaecer/workspace-1/mango-pi/PHASE1_REPORT.md`（簡列修改檔案清單、角色與 Schema 變更摘要、污染掃描結果、測試檔案數與通過數）。
2. 在終端回覆簡短完成通知：`PHASE1 done: /Users/kaecer/workspace-1/mango-pi/PHASE1_REPORT.md`。
