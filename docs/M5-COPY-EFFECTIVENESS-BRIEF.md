# M5 傳播有效性契約升級規格書（M5-COPY-EFFECTIVENESS-BRIEF）

> 本文件供工程實作 pane 執行使用。
> **嚴格零污染原則**：本公開 Repo 內任何新增／修改檔案（Schema、Overlay、Pipeline、測試、文件與報告），嚴禁出現任何私有客戶名稱、私有站點網域、或非通用產品術語。所有測試與範例一律使用中性示範品牌 `nordic-roast` 與 `demo-tenant`。
> **流程限制**：禁止 `git commit`、禁止 `git push`、禁止呼叫真實付費 LLM API。

---

## 核心目標

將「陌生冷讀者 3 秒看懂品類與目的」從口頭期望升級為 **S2 企劃 → S2 審查官 → S3 文案 → S3 審查官** 四層硬契約與獨立否決權，消除「合規沒錯但陌生人看不懂、塞滿多條連結與法務條文」的無效社交文案。

---

## 1. 升級契約 Schema（嚴格向後相容）

### 1.1 `registry/schemas/campaign_plan.schema.json`
- **保留**既有頂層 `required` 不變：`product_id`, `primary_axis`, `funnel_stages`, `channels`, `assets`, `report_path`。
- **保留**既有 `channels[].required` 不變：`channel`, `scene`。
- 在 `channels[].properties` 新增**可選**欄位（維持 `additionalProperties: false`）：
  - `platform`: `{ "type": "string", "minLength": 1, "description": "具體平台（如 threads / facebook / linkedin / instagram / blog_seo / landing_page / line_oa）" }`
  - `awareness_stage`: `{ "type": "string", "enum": ["cold_unaware", "cold_problem_aware", "warm_solution_aware", "hot_product_aware"] }`
  - `single_goal`: `{ "type": "string", "minLength": 1, "description": "此渠道核心唯一轉換目的" }`
  - `single_cta`: `{ "type": "string", "minLength": 1, "description": "最多 1 個行動呼籲或純互動方式" }`
- 在頂層 `properties` 新增**可選**欄位 `post_briefs`：
  ```json
  "post_briefs": {
    "type": "array",
    "description": "交給 S3 文案的單篇任務單（具體平台、認知溫層、品類白話定義、唯一目的與連結上限）",
    "items": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "brief_id",
        "platform",
        "carrier_type",
        "awareness_stage",
        "cold_category_line",
        "reader_pain_hook",
        "single_goal",
        "single_cta"
      ],
      "properties": {
        "brief_id": { "type": "string", "minLength": 1 },
        "platform": { "type": "string", "minLength": 1 },
        "carrier_type": {
          "type": "string",
          "enum": ["social_post", "poster_copy", "carousel_script", "short_video_script"]
        },
        "awareness_stage": {
          "type": "string",
          "enum": ["cold_unaware", "cold_problem_aware", "warm_solution_aware", "hot_product_aware"]
        },
        "cold_category_line": { "type": "string", "minLength": 1 },
        "reader_pain_hook": { "type": "string", "minLength": 1 },
        "single_goal": { "type": "string", "minLength": 1 },
        "single_cta": { "type": "string", "minLength": 1 },
        "max_links": { "type": "integer", "minimum": 0, "maximum": 2 },
        "forbidden_in_post": {
          "type": "array",
          "items": { "type": "string" }
        }
      }
    }
  }
  ```

### 1.2 `registry/schemas/copy_bundle.schema.json`
- **保留**既有 `required` 不變：`product_id`, `copy_items`，以及 `copy_items[].required`: `item_id`, `channel`, `content_path`。
- 在 `copy_items[].properties` 新增**可選**欄位（維持 `additionalProperties: false`）：
  - `platform`: `{ "type": "string", "minLength": 1 }`
  - `awareness_stage`: `{ "type": "string", "enum": ["cold_unaware", "cold_problem_aware", "warm_solution_aware", "hot_product_aware"] }`
  - `single_goal`: `{ "type": "string", "minLength": 1 }`
  - `cold_category_statement`: `{ "type": "string", "minLength": 1 }`
  - `cta_count`: `{ "type": "integer", "minimum": 0 }`

---

## 2. 升級 S2 行銷企劃與 S2 企劃審查官

### 2.1 `registry/roles/strategist/overlay.md`
加入明確的 **「4 條冷受眾落地與單篇單目的鐵律」**：
1. **具體平台必填**：禁止只寫「單一社群平台」這種模糊泛稱，必須明確點名具體平台（如 `threads`、`facebook`、`linkedin`、`instagram`、`blog_seo`、`landing_page`、`line_oa`）；若品牌尚未決定，從非禁發平台選出 1–2 個最貼合受眾的主戰場並標註假設。
2. **標註受眾認知溫層（`awareness_stage`）**：明確區分冷流量陌生人（`cold_unaware` / `cold_problem_aware`，從未聽過品牌、也沒在找這類工具）與溫／熱流量（`warm_solution_aware` / `hot_product_aware`，主動搜尋或比較中）。
3. **必填 `post_briefs[]`（單篇任務單）**：每則交給 S3 文案的社群貼文／圖卡／輪播／短影音，必須寫明 `brief_id`、`platform`、`carrier_type`、`awareness_stage`、`cold_category_line`（不靠任何背景知識就能看懂的品類白話定義）、`reader_pain_hook`、`single_goal`（唯一目的）、`single_cta`、`max_links` 與 `forbidden_in_post`。
4. **社群短貼文單目的＋零法務汙染紀律**：社群貼文（`social_post`）的 `max_links` 必須設為 **0 或 1**（最多 1 條連結，或純互動提問）；**嚴禁要求 S3 在社群貼文內附加隱私條文／法務連結或雙重 CTA**（隱私／條款／退款連結一律放在站內銷售頁頁尾與 FAQ，不塞進社群貼文）。

### 2.2 `registry/roles/reviewers/strategy-auditor/overlay.md`
- **置頂新增「冷受眾清晰度與下游可執行性否決權（Blocker）」**：
  1. 社群渠道若只寫「單一社群平台」而未指定具體平台與語境 → **Blocker / REVISE**。
  2. 缺少 `post_briefs[]`，或任何社群任務單缺少 `awareness_stage`、`cold_category_line`、`single_goal`、`single_cta` → **Blocker / REVISE**。
  3. 若企劃要求單則社群短貼文同時放 **2 條以上外部連結**（例如同時塞教學頁＋註冊頁＋法務頁），或要求在社群貼文加隱私條文／法務免責連結 → **Blocker / REVISE**。
- **加入「反過度防禦審查紀律」**：將非阻斷的指標分子分母細微措辭標為 `warn` 或 `info`（不要為枝微末節無限退回），把 `blocker` 集中在「方向錯、下游無法執行、陌生人看不懂、踩禁發渠道」。

---

## 3. 升級 S3 文案設計與 S3 文案審查官（Cold-Reader 3 秒盲測）

### 3.1 `registry/roles/copywriter/overlay.md`
加入明確的 **「陌生人 3 秒盲測寫作鐵律（Cold-Reader Rules）」**：
1. **禁止預設讀者認識品牌或背景**：面向冷流量的社群貼文，必須在 **前 3 行～中段** 用大白話直接交代「寫給誰的痛苦時刻」＋「這到底是什麼品類的工具／怎麼解決」（嚴禁沒交代品類就突兀寫「某品牌的做法是…」）。
2. **每則社群貼文只能有 1 個目的＋最多 1 個行動呼籲（`max_links <= 1`）**：
   - `social_post` 正文內**最多只能有 1 條外部 URL**（或 0 條純共鳴互動），嚴禁同時塞入教學連結＋註冊連結＋隱私條文連結；
   - **嚴禁在 `social_post` 尾端硬塞隱私政策／法務條文免責句**（法務連結只留在站內銷售頁與 FAQ）；
   - 若放單一連結，保持閱讀流暢，不讓多條超長裸 UTM 佔滿整篇貼文。
3. **冷流量社群貼文 4 步說服節奏**：
   - 第 1 步（1–2 行停頓鉤子）：具體生活／工作瞬間，讓目標讀者 2 秒對號入座；
   - 第 2 步（白話破題：這是什麼工具）：一句話交代品類與核心用途，零術語、零品牌先驗前提；
   - 第 3 步（具體「用前 vs 用後」畫面）：給 1 個有畫面的情境利益，而不是功能條列說明書；
   - 第 4 步（單一清晰收尾）：1 個明確目的（1 個 CTA 或 1 個自然留言提問），讀者一看就懂「接下來要做什麼」。
4. 在 `submit_contract` 的每個 `copy_items[]` 填寫 `platform`、`awareness_stage`、`single_goal`、`cold_category_statement`、`cta_count`。

### 3.2 `registry/roles/reviewers/copy-auditor/overlay.md`
升級為 **「雙軸阻擋審查（合規底線 ＋ 冷讀者傳播有效性）」**，新增 **4 條 Cold-Reader Blind Test 硬性 Blocker（任一不通過一律 `REVISE`）**：
1. **陌生人 3 秒看懂測試（品類清晰度 Blocker）**：遮掉所有上游資料與品牌先驗知識，只看草稿本身——完全沒聽過品牌的路人能否在 3 秒內答出「這篇在解決誰的什麼問題？這個產品到底是什麼東西？」若沒交代品類或預設讀者懂背景 → **Blocker / REVISE**。
2. **單篇唯一目的＋單一 CTA 測試（目的清晰度 Blocker）**：讀完能否一句話說清這篇目的？若任何 `social_post` 出現 **2 個以上不同目的地 URL**（例如同時塞教學頁＋註冊頁＋隱私頁） → **Blocker / REVISE**。
3. **去說明書／去防衛語氣測試（說服有效性 Blocker）**：若 `social_post` 尾端夾帶法務／隱私免責連結，或整篇像產品功能條列而缺乏「為什麼現在要在意」的停頓感與互動誘因 → **Blocker / REVISE**。
4. **載體與平台差異測試**：不同平台／不同貼文之間是否真正依平台語境與獨立場景改寫，而非同一段產品介紹換個第一句重複複製。

---

## 4. 同步對齊 Pipeline 指令

修改以下 2 檔中 `S2_STRATEGY` 與 `S3_COPY` 的 `instructions`：
- `registry/pipelines/full-launch.yaml`
- `registry/pipelines/quick-campaign.yaml`

要求重點：
- `S2_STRATEGY` 明確要求指定具體平台、標註 `awareness_stage`、產出 `post_briefs[]`（含 `cold_category_line`、`reader_pain_hook`、`single_goal`、`single_cta`、`max_links`），且社群貼文不得塞法務連結或雙重 CTA。
- `S3_COPY` 明確要求遵守 Cold-Reader 3 秒盲測、前 3 行～中段白話交代品類、每則社群貼文唯一目的＋最多 1 條連結、禁塞隱私法務連結，並填寫 `platform`、`awareness_stage`、`single_goal`、`cold_category_statement`、`cta_count`。

---

## 5. 測試與驗收要求

1. 新增測試檔 `tests/copy-effectiveness-contract.test.ts`：
   - 驗證 `campaign_plan.schema.json`：
     - 舊版最小合法 payload 仍通過（向後相容）；
     - 新版含 `channels[].{platform, awareness_stage, single_goal, single_cta}` 與 `post_briefs[]` 的合法 payload 通過；
     - 不合法 `awareness_stage` 或 `post_briefs[]` 缺少 `cold_category_line` 或 `max_links > 2` 皆被拒絕。
   - 驗證 `copy_bundle.schema.json`：
     - 舊版最小合法 payload 仍通過；
     - 新版含 `copy_items[].{platform, awareness_stage, single_goal, cold_category_statement, cta_count}` 通過；
     - 不合法 `awareness_stage` 或負數 `cta_count` 被拒絕。
   - 驗證 4 個 overlay（`strategist`、`strategy-auditor`、`copywriter`、`copy-auditor`）與 2 條 pipeline（`full-launch.yaml`、`quick-campaign.yaml`）皆包含：
     - `post_briefs` / `awareness_stage` / `cold_category_line` / `single_goal` / `single_cta`
     - Cold-Reader / 3 秒 / 陌生人 / 最多 1 條連結（或 `max_links`）/ 禁止隱私／法務連結塞入社群貼文
     - 反過度防禦紀律（於 `strategy-auditor`）
2. 依序執行以下驗收指令（全部必須通過）：
   ```bash
   npm --prefix ui/web run typecheck && npm --prefix ui/web run build && npm run typecheck && npm run build && npm test && npx tsx scripts/phase3-e2e.ts
   ```
3. 零污染自檢：確認 `git status --short` 及所有新增／修改檔案無任何私有客戶詞彙。
4. 撰寫簡短報告至 `/Users/kaecer/workspace-1/mango-pi/M5_REPORT.md`（修改檔案清單、摘要與測試結果）。
5. **嚴禁** `git commit`、`git push`、或呼叫任何真實付費 LLM API。
6. 完成後執行 `hc send t2f 'M5 done'` 回報。
