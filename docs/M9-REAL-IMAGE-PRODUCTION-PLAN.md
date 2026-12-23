# M9 實作規劃：真實生圖管線（MiniMax Adapter ＋ 四格逐格獨立插畫 ＋ Adapter Resolver）

> 對應教訓：UAT-008 實測證實，`MockImageAdapter` 純漸層底圖只驗證了文字框沒有破版，**沒有任何真實插畫、攝影或視覺設計**，四格漫畫內部也完全空白。M9 旨在徹底終結空底圖，正式接通真實 AI 生圖管線，並在 UI 誠實區分「真實生圖」與「測試佔位底圖」。
> 零污染原則：本規格僅定義開源引擎通用模組與中性範例（如 `nordic-roast` / `sample-brand`），不得夾雜任何特定客戶或單一專案資料。

---

## 模組 1：MiniMax 真實生圖 Adapter（`adapters/image/image-minimax.ts`）

實作 `RenderAdapter`（`name = "image-minimax"`）：
- **支援能力**：`assetTypes: ["poster", "social_graphic", "blog_illustration", "product_mockup", "comic_4panel"]`、`strategies: ["direct_image", "hybrid_bg_plus_layout", "ai_native_poster"]`、`mediaTypes: ["image/png", "image/jpeg", "image/webp"]`。
- **金鑰解析優先序**（禁止把任何真實金鑰寫死或印出至 log）：
  1. `options.apiKey`
  2. 租戶命名空間 `${ns}_MINIMAX_CN_API_KEY` / `${ns}_MINIMAX_API_KEY`
  3. `process.env.MINIMAX_CN_API_KEY` / `process.env.MINIMAX_API_KEY`
  4. 可選讀取 `~/.mmx/config.json`（僅在本地 CLI 設定檔存在且含有效 `api_key` 時讀取）
- **端點自動對應**：
  - 顯式 `options.endpoint` 或 `process.env.MINIMAX_IMAGE_ENDPOINT` 優先。
  - 若 `options.region === "cn"` 或使用 `MINIMAX_CN_API_KEY` → `https://api.minimaxi.com/v1/image_generation`。
  - 否則 → `https://api.minimax.io/v1/image_generation`。
- **模型熱抽換**：預設 `image-01`（可透過 `options.model` 或 `process.env.MINIMAX_IMAGE_MODEL` 覆寫為 `MiniMax-H3-Image` 等）。
- **比例自動映射**：對齊 MiniMax 支援的 `aspect_ratio`（`1:1`、`16:9`、`4:3`、`3:2`、`2:3`、`3:4`、`9:16`、`21:9`）。若傳入 `4:5` 等非原生比例，自動映射到最接近比例（如 `3:4`），再由 Playwright 排版階段 `background-size: cover` 精準裁切至目標像素尺寸（如 `1080×1350`）。
- **回應處理與容錯**：
  - 預設請求 `response_format: "base64"`，同時支援解析 `data.image_base64[]` 與 `data.image_urls[]`（URL 自動下載並寫檔）。
  - 支援 HTTP `429` / `5xx` 指數退避重試（預設最多 3 次）。
  - 所有例外錯誤訊息一律經過 `sanitizeErrorMessage()` 脫敏。

---

## 模組 2：統一 Image Adapter Resolver 與 `KIMI_CODE_API_KEY` 相容

1. **新增 `adapters/image/resolver.ts`**：匯出 `resolveImageAdapter(options)`：
   - **第一優先（顯式指定）**：環境變數 `MKT_IMAGE_ADAPTER` 或 `mkt.config.local.yaml` / `mkt.config.yaml` 的 `image_adapter`（接受 `minimax` | `nanobanana` | `comfyui` | `mock`）。
   - **第二優先（自動偵測已就緒的真實憑證）**：
     1. MiniMax（`MINIMAX_CN_API_KEY` / `MINIMAX_API_KEY` / `~/.mmx/config.json` 有效）
     2. NanoBanana（`GEMINI_API_KEY` 且 `GEMINI_IMAGE_MODEL` 已設定）
     3. ComfyUI（`COMFYUI_BASE_URL` 已設定）
   - **第三優先（安全 Fallback）**：以上皆未設定時，回傳 `new MockImageAdapter({ unitCostUsd: 0 })`，供離線測試使用。
2. **接通執行入口**：
   - 在 `core/runtime/run-manager.ts`（`createEngineForRun`）與 `core/cli.ts` 建立 `CampaignEngine` 時，若未顯式傳入 `imageAdapter`，自動掛載 `resolveImageAdapter()`（不干擾單元測試顯式注入的 Mock Adapter）。
3. **Kimi 多模態金鑰環境相容**：
   - `@mariozechner/pi-ai` 預設讀取 `KIMI_API_KEY`，但實務環境常見 `KIMI_CODE_API_KEY`。
   - 於 `core/runtime/env-loader.ts`（或 `agent-factory.ts`）載入環境時：若 `KIMI_API_KEY` 未設定且 `KIMI_CODE_API_KEY` 已設定，安全映射至執行期 `process.env.KIMI_API_KEY`，讓 `kimi-coding / kimi-for-coding`（原生支援 `text+image`）開箱即用。

---

## 模組 3：四格漫畫「4 格逐格獨立插畫 ＋ 2×2 專業排版」

徹底終結過去「4 格共用一張底圖裁切 / 空白漸層框」的瑕疵：
1. **`core/engine/visual-production.ts`**：
   - 當 `brief_item` 為 `comic_4panel` 或 `layout_grammar.family === "comic_4panel_grid"` 且具備 4 格 `comic_panels[]` 時：
     - **逐格呼叫 `imageAdapter.execute()` 生成 4 張獨立插畫**（`${filePrefix}_panel_1.png` ～ `${filePrefix}_panel_4.png`）。
     - 每格 Prompt 自動融合：統一畫風與角色外觀一致性錨點（來自 `visual_concept.subject` / `mood` / `color_palette`）＋ 該格專屬 `scene_visual` ＋ 嚴格無字約束（禁止任何文字、對話氣泡、看板字、浮水印）。
     - 將 4 張路徑以 `panelImagePaths` 傳入 `layoutRenderer.render()` 合成 2×2 成品。
     - 於 `production_manifest` 寫入 `panel_paths: string[]`。
2. **`adapters/layout/layout-playwright.ts`**：
   - `LayoutRenderInput` 新增可選 `panelImagePaths?: string[]`（向後相容單張 `backgroundPath`）。
   - `comic_4panel_grid` 收到 4 張 `panelImagePaths` 時，每格獨立渲染專屬插畫（`background-size: cover; background-position: center;`），並調整字幕與氣泡位置避免遮擋畫面中央主體；同時移除底部多餘重複的 `subheadline` 分鏡台詞文字。
   - 同步修正 `typographic_hero` 與 `editorial_split` 淺色畫布對比度：品牌字色在淺底時確保高對比深色，插畫預覽框具清楚邊框與立體陰影。

---

## 模組 4：S5 UI 誠實標註「真實生圖 vs 測試佔位底圖」

1. **`shared/types.ts` ＆ `core/engine/visual-production.ts` ＆ `registry/schemas/production_manifest.schema.json`**：
   - `ProductionManifestItem` 新增可選 `is_mock_placeholder?: boolean` 與 `panel_paths?: string[]`。
   - 當 `generator_adapter` 使用 `image-mock` 時，自動寫入 `is_mock_placeholder: true`；使用真實生圖 adapter（如 `image-minimax` / `image-nanobanana` / `image-comfyui`）時寫入 `is_mock_placeholder: false`。
2. **`ui/web/src/VerifyPage.tsx`**：
   - S5 成品卡清楚呈現來源徽章：
     - `is_mock_placeholder === true` 或 `generator_adapter` 含 `image-mock` → 顯示橘色警示徽章 **「測試佔位底圖（非真實生圖）」**，提醒不得作為正式視覺設計驗收。
     - 真實生圖 → 顯示綠色徽章 **「真實生圖（如 MiniMax）＋排版」**。
   - 若成品具備 `panel_paths[]`（4 格原始插圖），在卡片上提供「`第 1 格` / `第 2 格` / `第 3 格` / `第 4 格`」獨立檢視連結。

---

## 模組 5：驗收標準

1. 新增 `tests/m9-real-image-adapter.test.ts`，覆蓋：
   - `MiniMaxImageAdapter` Mock HTTP 測試（`base64` 回應、`url` 下載回應、CN/Global 端點自動選擇、`4:5 → 3:4` 比例映射、`429` 重試、`sanitizeErrorMessage` 錯誤脫敏）。
   - `resolveImageAdapter` 優先序（顯式設定 > 自動偵測憑證 > Mock fallback）。
   - `KIMI_CODE_API_KEY` → `KIMI_API_KEY` 環境相容映射（不覆寫既有的 `KIMI_API_KEY`）。
   - `visual-production` 四格漫畫逐格生圖 4 次（產出 `panel_1..4.png` 並寫入 `panel_paths`、`is_mock_placeholder` 正確標註）。
   - `comic_4panel_grid` 傳入 4 張獨立 `panelImagePaths` 經真實 Chromium 渲染輸出 PNG（確認每格各自使用不同圖檔）。
2. 更新 `scripts/phase3-e2e.ts` 驗證 Verify S5 誠實徽章（`測試佔位底圖` / `真實生圖`）與 `panel_paths` 連結渲染正常且無 console error。
3. 零污染 grep（掃 `core/ ui/api/ ui/web/src/ ui/server.ts adapters/ registry/ tests/ scripts/ examples/ docs/M9-REAL-IMAGE-PRODUCTION-PLAN.md`）輸出 `ZERO_POLLUTION_OK`。
4. `npm --prefix ui/web run typecheck && npm --prefix ui/web run build && npm run typecheck && npm run build && npm test && npx tsx scripts/phase3-e2e.ts` 全綠。
5. **本階段單元測試不呼叫付費 API、不修改私有客戶目錄**；等 M9 驗收通過後，再另行以真實 `minimax.cn` + `kimi-coding` 產出有真實插畫的海報與四格漫畫並開箱驗收。
