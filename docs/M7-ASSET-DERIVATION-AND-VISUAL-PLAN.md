# M7 實作規劃：故事母本 → 多載體派生資產鏈 ＆ 視覺出圖端到端（M7A / M7B）

> 對應憲法：[CONSTITUTION-SSOT.md](./CONSTITUTION-SSOT.md) 第三節 S4、第八節 8.5 與 8.6。
> 零污染原則：本規格僅定義開源引擎通用契約與範例（以虛構品牌 `nordic-roast` / `sample-brand` 為示意），不夾雜任何特定客戶或單一專案資訊。

---

## 背景與目標

真實實彈驗收揭露了一個結構性錯位：高張力的「現場情境 → 需求痛點 → 不行動代價」完整敘事（約 400–600 字）其實非常適合做短影音腳本與四格漫畫故事基底，卻不適合直接充當 150–300 字的社群短貼文。硬塞在一起會導致兩個後果：
1. 社群短貼文反覆撞到 `channel_max_length` Gate 1A 阻擋。
2. 為了遷就字數而把故事刪短，反而流失最珍貴的場景代入與損失張力。

M7 將把交付架構切分為兩段可獨立驗收的里程碑：
- **M7A**：打通「**故事母本（`story_masters[]`）→ 多載體派生（`social_post` / `comic_4panel` / `poster_copy` / `short_video_script`）**」資料契約、Gate 1A 分流、Prompt/Overlay 與 **Assets 血緣資產樹 UI**。
- **M7B**：打通 **S4 視覺構想（海報＋四格漫畫 2×2）→ S5 渲染出圖與 VLM 品檢**，並在真實測試網站完成 UI-Only 端到端出圖驗收。

---

## M7A：故事母本 → 多載體派生鏈 ＋ Assets 血緣樹

### 1. Schema 擴充（嚴格向後相容）

檔案：`registry/schemas/copy_bundle.schema.json`

1. 新增頂層可選陣列 `story_masters`（既有無 `story_masters` 的 `copy_bundle` 仍須通過驗證）：
   - `master_id`（必填，string，建議如 `master_hero_safe` / `master_hero_bold` / `master_hero_wild`）
   - `variant_group`（可選，string，例如 `hero_story`）
   - `spice_tier`（可選，enum：`safe` | `bold` | `wild`）
   - `content_path`（必填，string，指向 `drafts/*.md`）
   - `selling_axis`（可選，string，對應 S1B/S2 四維賣法）
   - `target_scene_id`（可選，string，對應 S1B `trigger_scenes[].scene_id`）
   - `recommended_derivatives`（可選，string[]，enum：`social_post` | `comic_4panel` | `poster_copy` | `short_video_script`）
   - **M8 反重複與常態週期預埋欄位（4 個皆可選，零破壞性，供未來 M8 直接消費、零返工）**：
     - `pillar`（可選，string，對應品牌內容支柱）
     - `perspective_lens`（可選，enum：`contrarian` | `practitioner` | `futurist` | `empathy` | `simplifier`）
     - `source_trigger`（可選，enum：`evergreen_scene` | `newsjack` | `audience_qa` | `product_launch`）
     - `topic_fingerprint`（可選，string，簡短去重指紋，供 M8 反重複記憶庫冷卻比對）
2. 擴充 `copy_items[]`：
   - `carrier_type` 枚舉新增 `"comic_4panel"`（同步更新頂層 `carrier_type` 枚舉）。
   - 新增可選 `derived_from_master_id`（string，指向 `story_masters[].master_id`）。
   - 新增可選 `panels`（陣列，4 格漫畫兼短影音分鏡基底；若提供則固定為 4 個元素 `minItems: 4, maxItems: 4`）：
     - `panel_no`（integer，1–4）
     - `beat`（string，起／承／轉／合，或 `setup` / `friction` / `stakes` / `resolution`）
     - `scene_visual`（string，畫面描述，供 S4 美術與影音導演直接轉譯）
     - `caption`（string，畫面字幕／短標）
     - `dialogue_or_vo`（string，對話氣泡或口播台詞）

### 2. Gate 1A 檢核分流

檔案：`core/gates/deterministic-gate.ts`、`core/engine/state-machine.ts`

1. 區分文件檢查模式：
   - **`story_masters` 文件**（如標記 `skipChannelLength: true` 或 `carrierKind: "story_master"`）：
     - **略過** `channel_max_length` 檢查（不拿 150–300 字社群上限卡死 400–600 字故事母本）。
     - **維持嚴格執行** L1 法定硬死線（`banned_words`、`zero_tolerance_terms`、品牌實體寫法、無來源數字提醒）。
     - L2/L3 語氣規則仍依 `risk_appetite`（`safe` / `bold` / `wild`）照常分層降級。
   - **派生 `social_post` 文件**：
     - 維持嚴格執行 `channel_max_length`、`hashtag_limit` 與 L1 法定硬死線。
   - **派生 `comic_4panel` / `poster_copy` / `short_video_script`**：
     - 僅依各載體合理規範檢核，不誤套 `social_post` 的短文上限；`comic_4panel` 另在 schema 層保證 4 格完整。
2. `state-machine.ts` 在 S3 呼叫 `runDeterministicGate` 與 `write_draft` 預檢時，能正確傳入該文件屬於 `story_master` 還是哪種派生載體，並保留 `story_masters[].content_path` 存在性與非空檢查。

### 3. Role Overlays & Pipelines 更新

檔案：
- `registry/roles/copywriter/overlay.md`
- `registry/roles/reviewers/copy-auditor/overlay.md`
- `registry/pipelines/full-launch.yaml`
- `registry/pipelines/quick-campaign.yaml`

規範要求：
- **文案設計（`copywriter`）**：
  1. **第一步先寫母本**：產出 `story_masters[]`（關鍵主題給齊 `Safe / Bold / Wild` 三辣度，約 400–600 字，專攻現場情境、需求痛點與不行動代價）。
  2. **第二步蒸餾派生**：從母本派生並標註 `derived_from_master_id`：
     - 精煉 `social_post`（150–300 字或嚴守 Layer 2 揭露的 `channel_limits`）
     - 至少 1 組 `comic_4panel`（起／承／轉／合 4 格，可兼作短影音分鏡）
     - 極簡 `poster_copy`（主標／副標／CTA，供 S4 Art Brief 直接接棒）
  3. 嚴禁在無脈絡下生硬貼產品規格表，亦嚴禁虛構第一人稱個人經歷。
- **文案審查官（`copy-auditor`）**：
  - 同時檢核母本的 4 軸說服力（`clarity`, `scene_immersion`, `stakes_tension`, `action_drive`）與派生一致性（派生短貼文／四格漫畫是否忠實保留母本鉤子與代價，有無失真或又退回功能說明書）。

### 4. UI 更新（Verify + Assets 血緣樹）

檔案：`ui/web/src/VerifyPage.tsx`、`ui/web/src/AssetsPage.tsx`、`ui/api/`（對應路由）、`shared/types.ts`

1. **`VerifyPage.tsx`（S3 區塊）**：
   - 分組顯示：
     - **上方區塊：「故事母本（Safe / Bold / Wild）」** — 卡片並列切換三辣度，標示 `selling_axis`、`target_scene_id`、推薦派生載體，若填有 `pillar`、`perspective_lens`、`source_trigger` 亦以精簡標籤呈現，並支援線上直接微調母本文字。
     - **母本修改提示**：儲存母本修改後，清楚提示哪些掛載該 `master_id` 的派生資產（短貼文／四格漫畫／海報字案）建議同步重新蒸餾或檢核。
     - **下方區塊：「多載體派生資產」** — 依 `derived_from_master_id` 標示來源母本與載體標籤（社群短貼文／四格漫畫兼分鏡／海報字案／短影音口播），`comic_4panel` 以 2×2 四格預覽卡呈現起承轉合。
2. **`AssetsPage.tsx` ＋ `ui/api/`（母本與派生資產樹）**：
   - 新增「**資產血緣樹（Story Master Tree）**」視圖切換：將已核准的 S3 故事母本作為樹根（若有填 `pillar`、`perspective_lens`、`source_trigger` 同步顯示標籤），底下展開對應的 `social_post`、`comic_4panel`（四格分鏡）、`poster_copy` 與後續 S5/S6 視覺渲染成品。
   - 支援依載體類型與 `perspective_lens`（5 視角）篩選、人類評分與標記狀態，讓「故事母本 → 派生文案／分鏡 → 圖片成品」在同一個 Assets 庫中一目了然、可跨檔期複用。
   - API 保持唯讀掃描與既有 `catalog.db` 向後相容，不破壞既有資產清單。

### 5. M7A 驗收標準
- 新增 `tests/m7a-asset-derivation.test.ts`，覆蓋：
  1. `copy_bundle.schema.json` 向後相容（舊格式 PASS、新 `story_masters` + `comic_4panel` PASS、缺格或無效 `spice_tier` FAIL）。
  2. M8 預埋欄位驗證：合法 `pillar` / `perspective_lens` / `source_trigger` / `topic_fingerprint` PASS；非法 `perspective_lens` 或 `source_trigger` FAIL。
  3. Gate 1A 分流：500 字 `story_master` 不被 `channel_max_length: 300` 阻擋；同長度的 `social_post` 仍被 `BLOCK`；`story_master` 命中 L1 `banned_words` 仍被 `BLOCK`。
  4. API 回傳母本與派生血緣關聯，前端 `ui/web` build 與 `tsc` 通過。
- 零污染檢查輸出 `ZERO_POLLUTION_OK`。
- `npm run typecheck && npm run build && npm test` 全數通過。
- `phase3-e2e` 腳本驗證 Verify S3 母本／派生分組與 Assets 血緣樹視圖正常渲染且無 console error。

---

## M7B：S4 視覺構想（海報＋四格漫畫）→ S5 渲染出圖與 VLM 品檢 ＋ 實彈端到端 UAT

### 1. Schema 擴充（`registry/schemas/art_brief.schema.json`）
- `asset_type` 枚舉新增 `"comic_4panel"`。
- `layout_grammar.family` 枚舉新增 `"comic_4panel_grid"`（2×2 四格漫畫排版，含格間距、角色一致性提示、繁中氣泡／字幕安全區與品牌角標）。

### 2. Playwright 排版引擎（`adapters/layout/layout-playwright.ts`）
- 實作 `comic_4panel_grid` 參數化 2×2 渲染模板（支援 1:1 `1080×1080` 與 4:5 `1080×1350`）。
- 複用既有品牌 `design-tokens.json` 色票、繁體中文字體與安全留白，避免文字遮擋主體或溢出框線。
- 保留每格插圖與文字層分離，降低 VLM 偵測繁中錯字風險。

### 3. 角色 Overlays 銜接（`art-director` / `brief-auditor`）
- 更新 `registry/roles/art-director/overlay.md` 與 `registry/roles/reviewers/brief-auditor/overlay.md`：
  - 支援直接消費 S3 `poster_copy` 產出單張海報 Brief，消費 `comic_4panel` 產出 `comic_4panel_grid` Brief。
  - 四格漫畫的 `panels[]` 同時輸出與 `video_storyboard.schema.json` 相容的銜接摘要，便於後續影音鏈零重複轉錄接軌。

### 4. Verify S4/S5 實圖預覽與 VLM 品檢燈號 ＋ 實彈 UAT
- `VerifyPage.tsx` 的 S4/S5 視圖串接已渲染 PNG 預覽、單張重畫／退回入口與 VLM 品檢燈號（字體畸形／遮擋／風格一致）。
- 以真實測試網站完成一次 **UI-Only S0 → S5 實彈驗收**：
  - 驗證 S3 產出 3 辣度故事母本 ＋ 精煉短貼文（通過渠道字數上限並拿到 S3 `persuasion_scorecard`）＋ 4 格漫畫腳本。
  - 驗證 S4 → S5 產出至少 **1 張單張海報 ＋ 1 組 2×2 四格漫畫 PNG**，全部通過 VLM 品檢並自動入庫 **Assets 血緣樹**。
  - 驗收成本、截圖、問題帳本落盤於獨立私有客戶目錄，公開 Repo 維持零污染。

### 5. M7B 驗收標準
- 新增對應 `comic_4panel_grid` Playwright 渲染測試與 `art_brief` Schema 測試。
- `npm run typecheck && npm run build && npm test` 全綠。
- 真實端到端產物（短貼文、海報 PNG、四格漫畫 PNG）經業主親眼確認可用後，才宣告 M7 結案。

---

## 後續銜接：M8（Always-On 常態週期內容與借勢引擎）定位摘要

M8 將直接建構在 M7A 的 **4 個預埋欄位** 與 **Assets 資產血緣樹** 之上（無需破壞性重構）：
1. **編輯日曆與內容支柱排班（Editorial Cadence）**：定義品牌 3–5 個內容支柱與週一至週日的 3H／70-20-10 配比，強制輪換 `perspective_lens`。
2. **14 天反重複記憶庫（Anti-Fatigue Ledger）**：於每次週期生成前自動查詢 Assets 血緣樹近 14 天的 `pillar`、`target_scene_id`、`selling_axis`、`perspective_lens` 與 `topic_fingerprint`，組裝成 Exclude List 注入 Prompt。
3. **每日／每週時事借勢雷達（`registry/loops/daily-trend-newsjack.yaml`）**：擷取產業與關鍵字熱點訊號，經相關度與危機禁蹭過濾後，指定單一 `perspective_lens` 產出「借勢版故事母本」（`source_trigger: "newsjack"`），無縫交給既有 S3→S5 派生管線。
