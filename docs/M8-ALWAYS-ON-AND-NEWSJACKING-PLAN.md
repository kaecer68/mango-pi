# M8 實作規劃：Always-On 常態週期內容與時事借勢引擎

> 對應憲法：[CONSTITUTION-SSOT.md](./CONSTITUTION-SSOT.md) 第八節 8.5 與 8.6。
> 零污染原則：本規格僅定義開源引擎通用模組與中性範例（如 `nordic-roast` / `sample-brand`），不得夾雜任何特定客戶或單一專案資料。
> 視覺品質硬備忘：**後續任何 S5 視覺驗收必須接通真實生圖模型／插畫底圖**；`MockImageAdapter` 僅供單元測試與管線驗證，**嚴禁**再拿純漸層空底圖宣稱視覺設計稿或四格漫畫成品過關。

---

## 目標

在 M7A（故事母本＋4 個 M8 預埋欄位＋Assets 血緣樹）與 M7B（四格漫畫 2×2 排版與 S5 視覺品檢 UI）的基礎上，補齊 MANGO-PI 最後一塊核心拼圖——讓行銷從「單次活動做完就停」，升級為「**每日／每週穩定產出新鮮、不重複、能借勢又不踩紅線的常態內容系統**」。

---

## 模組 1：品牌編輯日曆與內容支柱（`core/engine/editorial-cadence.ts`）

- **設定檔位置**：`tenants/{tenant}/brands/{brand}/editorial-plan.yaml`（**可選、向後相容**；若不存在則回傳安全預設結構，不破壞既有品牌）。
- **寫回安全**：透過既有 `core/runtime/yaml-guard.ts` 保留 `# 註解` 寫回，並支援樂觀鎖（`expected_sha256` / `If-Match`，衝突回 `409 Conflict`）。
- **核心欄位**：
  - `pillars[]`：3–5 個內容支柱，含 `id`, `name`, `description`, `target_ratio_pct`
  - `mix_ratio`：預設 **`70 / 20 / 10`**
    - `value_empathy_pct`（預設 70）：實用價值與情緒共鳴
    - `trend_interact_pct`（預設 20）：時事觀點與互動
    - `direct_offer_pct`（預設 10）：直接導購 CTA
  - `weekly_slots[]`：週一～週日排班表（`day: mon..sun`, `tier: hero | hub | hygiene`, `pillar_id`, `preferred_lens`, `preferred_carriers[]`, `source_trigger`）
  - `cooldown_days`：反重複冷卻天數（預設 **`14`**）
  - `newsjack_keywords[]`：時事借勢關注關鍵字
  - `newsjack_forbidden_topics[]`：品牌額外禁蹭主題（與內建危機／悲劇硬濾網取聯集）

---

## 模組 2：14 天反重複記憶庫（`core/engine/anti-fatigue.ts` ＋ `core/engine/state-machine.ts`）

- **資料來源**：唯讀掃描該品牌近 `cooldown_days` 天內所有 campaign 的 `artifacts/04_copy_bundle.json`（特別是 `story_masters[]` 的 `pillar`, `target_scene_id`, `selling_axis`, `perspective_lens`, `source_trigger`, `topic_fingerprint`）與近期 Loops 產出紀錄。
- **輸出 `AntiFatigueSnapshot`**：
  - `cooldown_days`、`window_start`、`scanned_campaigns`
  - `recent_items[]`（近期已產出題材清單與日期）
  - `blocked_fingerprints[]`（冷卻中禁止重複的主題指紋）
  - `lens_counts` 與 `overused_lenses[]`（統計 5 視角出現次數，標記過熱視角）
  - `recommended_next_slot`（依今日星期／排班表與未過熱視角推薦下一篇組合）
  - `exclude_prompt_block`（可直接注入 Prompt 的繁體中文反重複禁用區塊）
- **引擎自動注入**：
  - 在 `core/engine/state-machine.ts` 執行 `S2_STRATEGY` 與 `S3_COPY` 時，若 `exclude_prompt_block` 非空（即該品牌已有近期歷史題材或自訂 `editorial-plan.yaml`），自動將其附掛至 Prompt 上下文中。
  - 若無歷史題材且無自訂 `editorial-plan.yaml`，則維持空字串、零干擾既有測試與冷啟動專案。

---

## 模組 3：每日／每週時事借勢雷達 Loop（`registry/loops/daily-trend-newsjack.yaml`、`core/engine/newsjack-filter.ts`、`core/engine/loop-scheduler.ts`）

- **`registry/loops/daily-trend-newsjack.yaml`**：完整滿足 9 要素（`check_cadence: daily`, `cooldown_sec: 21600`, `probe: trend-newsjack`, `handler: daily-trend-newsjack`）。
- **兩道 0-token 機械過濾（`core/engine/newsjack-filter.ts`）**：
  1. **危機／悲劇禁蹭濾網（Hard Safety Filter）**：
     - 內建高風險災難詞庫（天災、空難、地震傷亡、死亡事故、重大火警、恐攻、醫療危機等）∪ 品牌 `newsjack_forbidden_topics`。
     - 命中一律標記 `status: "rejected_crisis"` 並寫明原因，絕不放行。
  2. **相關度 ＋ 反重複冷卻濾網**：
     - 比對 `newsjack_keywords`（相關度判定）與 `AntiFatigueSnapshot.blocked_fingerprints`（冷卻去重，命中標記 `status: "rejected_cooldown"`）。
     - 通過的候選熱點（`status: "approved_brief"`）自動配對未過熱的 `perspective_lens` 與對應 `pillar`，輸出 `newsjack_brief`（固定標記 `source_trigger: "newsjack"`、建議 `topic_fingerprint` 與切入角度提示），**僅產出待人工確認的借勢草稿／母本提案，絕不自動對外發文**。
- **`loop-scheduler.ts` 整合**：支援 `daily-trend-newsjack` handler 與預設 `trend-newsjack` probe（無外部訊號源時安全回報 `skipped_noop`）。

---

## 模組 4：REST API（`ui/api/always-on-routes.ts`、`ui/server.ts`、`shared/types.ts`、`ui/web/src/api.ts`）

1. `GET /api/brands/:tenant/:brand/editorial-plan` — 回傳現行設定、`sha256`、`is_default` 與預設推薦值。
2. `PUT /api/brands/:tenant/:brand/editorial-plan` — 經欄位驗證與 `yaml-guard` 保留註解原子寫回；強制樂觀鎖（`If-Match` 或 body `expected_sha256`），衝突回 `409`。
3. `GET /api/brands/:tenant/:brand/anti-fatigue` — 回傳該品牌近 `cooldown_days` 天的 `AntiFatigueSnapshot`。
4. `POST /api/brands/:tenant/:brand/newsjack/evaluate` — 輸入候選熱點陣列（`title`, `summary?`, `source?`, `url?`, `published_at?`, `fingerprint?`），即時回傳每筆的過濾判定（`approved_brief` / `rejected_crisis` / `rejected_cooldown` / `rejected_low_relevance`）與配對好的借勢母本建議。

---

## 模組 5：前端 UI（`ui/web/src/WorkflowPage.tsx`「例行排程」分頁升級）

全部採用**繁體中文行銷操作語言**（禁露出 raw 英文 enum）：
1. **品牌編輯日曆與內容支柱**：編輯 3–5 個內容支柱、70/20/10 配比、週一～週日 3H 排班表（`Hero 大檔期 / Hub 固定欄目 / Hygiene 長青痛點`）、反重複冷卻天數、時事關注關鍵字與禁蹭主題，帶樂觀鎖儲存與衝突提示。
2. **近 14 天反重複記憶庫**：顯示冷卻中指紋清單、5 視角使用次數分布與「今日建議輪換組合」（視角／支柱／載體）。
3. **時事借勢雷達工作匣**：列出 `daily-trend-newsjack` 等例行排程卡片，並提供「**輸入今日熱點試算借勢切角**」表單 → 即時顯示通過／危機攔截／冷卻去重燈號、原因與建議的借勢切角。

---

## 驗收標準

1. 新增 `tests/m8-always-on-engine.test.ts`，完整覆蓋：
   - 編輯日曆預設讀取、寫回保留註解、樂觀鎖 `409` 衝突。
   - 14 天反重複記憶庫掃描（含過期排除、視角過熱統計、`exclude_prompt_block` 組裝）。
   - 兩道 0-token 借勢濾網（危機悲劇攔截、品牌禁蹭攔截、冷卻指紋攔截、低相關攔截、通過配對未過熱視角）。
   - `daily-trend-newsjack` loop tick 驗證（9 要素合法、無訊號 `skipped_noop`、有訊號產報告草稿）。
   - 4 個 REST API 端點驗證。
2. 擴充 `scripts/phase3-e2e.ts`：驗證 Workflow「例行排程」分頁渲染編輯日曆、反重複記憶庫與時事借勢試算並輸出截圖 `07-workflow-always-on.png`（無 console error）。
3. 零污染 grep（掃 `core/ ui/api/ ui/web/src/ ui/server.ts adapters/ registry/ tests/ scripts/ examples/ docs/M8-ALWAYS-ON-AND-NEWSJACKING-PLAN.md`）輸出 `ZERO_POLLUTION_OK`。
4. `npm --prefix ui/web run typecheck && npm --prefix ui/web run build && npm run typecheck && npm run build && npm test && npx tsx scripts/phase3-e2e.ts` 全綠。
5. **不呼叫付費 LLM／生圖 API，不使用 OpenRouter，不修改私有客戶目錄**。
