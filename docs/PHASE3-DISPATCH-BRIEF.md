# Phase 3 派工簡報（執行者：`t2g`）

> 工作目錄限定：**`/Users/kaecer/workspace-1/mango-pi`**
> 禁止修改：`/Users/kaecer/workspace-1/pm-os-pi`、`/Users/kaecer/workspace-1/mango-pi-clients`
> 禁止動作：**不要執行 `git commit` 或 `git push`**（由主控代理驗收後處理）。

---

## 必讀文件（SSOT）

1. `/Users/kaecer/workspace-1/mango-pi/docs/CONSTITUTION-SSOT.md`（最高架構憲法）
2. `/Users/kaecer/workspace-1/mango-pi/design/mango-pi-mockup.html`（定案視覺與互動原型）
3. `/Users/kaecer/workspace-1/mango-pi/design/logo/mango-pi-mark.svg`（官方向量標誌）
4. `/Users/kaecer/workspace-1/mango-pi/shared/types.ts`（前後端共用 DTO，**禁止引入 Node 專屬模組**）
5. Phase 2 已完工後端路由：`ui/api/team-routes.ts`、`ui/api/target-routes.ts`、`ui/api/governance-routes.ts`、`ui/api/harness-routes.ts`、`ui/api/setup-routes.ts`

---

## 技術與視覺硬邊界

- **輕量架構**：維持 React 19 + TypeScript + Vite + Tailwind CSS v4。**禁止**安裝 Redux、React Flow 或重型富文本編輯器；DTO 直接 `import` 自 `../../../shared/types`。
- **完全對齊定案原型視覺**：
  - Lovable Dark Mode：`#0f0f11` 畫布、`#141418` 邊欄 chrome、`#1b1b20` 卡片、`#24242b` 浮起元件、細邊框 `rgba(255,255,255,0.085)`、招牌漸層 `#fe7b02 → #ff0105 → #ff66f4 → #4b73ff`。
  - 繁中可讀性：本文 `15px`、導覽／按鈕 `13.5–14px`、最小字級 `>= 12px`；**禁止 4 層重複標題頭**，每頁僅留單行 `page-bar`。
  - 執行專家（7 位）：冷藍 `#38bdf8` 人形圖示；把關審查官（5 位）：暖橘 `#fb923c` 人形護盾圖示。
  - **零開發者黑話**：使用白話繁中（如「受影響需重檢」「客戶獨立憑證」），無單一客戶污染字樣。

---

## 1. SPA 路由擴充（`ui/server.ts`）

- 在 SPA 路由清單加入：`/team`、`/target`、`/workflow`、`/verify`、`/assets`、`/setup`。
- **必須完全保留**既有路由：`/`、`/launch`、`/roles`、`/skills`、`/workflows`、`/campaigns/:tenant/:brand/:campId`、`/legacy`、`/static/*`、`/assets/:tenant` 以及 `/s0`、`/copy`、`/gallery`，確保 `tests/spa-server.test.ts` 與 `tests/ui-server.test.ts` 全綠。

---

## 2. 固定三欄框架與雙常駐側欄（`ui/web/src/`）

1. **Top Bar（`layout.tsx` / `TopBar.tsx`）**
   - 左：MANGO-PI SVG 標誌（點擊回 `Home`）＋ 左側欄收合純 Icon ＋ 客戶／專案切換膠囊（`[客戶 ▾] › [專案 ▾]`，`width: auto; max-width: 196px` 不裁字，串接真實 `/api/tenants` 與 `/api/campaigns`）。
   - 中：6 格核心主導覽（圖示＋文字）：**`Home › Team › Target › Workflow › Verify › Assets`**。
   - 右：純 Icon + Tooltip：**`⚙`**（`/setup` 系統設定與備份）、**`💬`**（開關右側 AI Harness 欄，`⌘J`）。
2. **左側常駐 12 位角色欄（`BotRail.tsx`）**
   - 從 `GET /api/roles?tenant=<t>` 讀取真實角色（已排除 `internal_probe` 與 `disabled`）。
   - 去雜訊：僅留「頭像（含狀態點）＋ 名稱」，僅在有待審缺口（`!`）、雙向點亮（`●`）或資產數量時顯示右側小徽章。
   - 支援 hover 顯示刪除 `×`（呼叫 `DELETE /api/roles/:id?tenant=<t>`）、底端 `＋ 新增角色`（Modal 呼叫 `POST /api/roles`）、再點一次已選角色取消選取（`Team` 頁除外）。
   - 在 `Setup` 頁自動淡化並顯示一行提示「系統設定為全域範圍；點角色會切至 Team」，點擊直接跳轉 `/team`。
   - 在 `Workflow` / `Verify` 頁與節點卡片雙向冷藍／暖橘點亮。
3. **右側 Scoped AI Harness 控制台（`HarnessChatRail.tsx`）**
   - **頂部常駐 Harness 邊界卡**：即時顯示當前 `{ role_name, model_alias, locked_truths[], active_skills[], hard_boundaries[] }`（每次 `POST /api/harness/chat` 自動更新）。
   - 兩個模式分頁：**`情報消化回填`**（`mode: "intel"`）與 **`協作修訂／建技能`**（`mode: "collab"`），附快捷情境膠囊按鈕（抗拒點私訊、競品動態、「高級一點」模糊指令、「沒流量重畫圖」錯誤歸因、建技能、改寫文案）。
   - AI 回覆若含 `proposal`，顯示卡片與 **`[✓ 回填至中間欄參數 / 套用到畫布]`** 按鈕，呼叫 `POST /api/harness/apply`：
     - 成功時顯示綠底已套用狀態並**自動刷新對應頁面資料**（例如 `S2` 抗拒點、`S1` 競品空缺、`S3` 創意簡報、`Team` 技能）。
     - 若回傳 `422`（Gate 1A 紅線攔截），清楚顯示紅框錯誤且不覆寫原稿。

---

## 3. 七個中央模組（全面串接真實 API，零假資料空殼）

1. **`HomePage.tsx`（`/`）**
   - 未選角色：MANGO-PI Hero（標誌＋`MANGO-PI`＋`Marketing Agent Network for Growth & Operations`）＋ 3 顆主行動鈕（`＋ 建立標的／開始新專案` → `/target`、`處理最急待審缺口 →` → `/verify`、`查看漏斗歸因診斷 →` → `/verify` `S7`）＋ 4 張 KPI 卡 ＋ `待你拍板與退件通知` ＋ **三層持續進化提案**（串接 `GET /api/tenants/:t/evolutions` 與 `POST .../adopt`，採納後即時更新狀態並同步紅線）。
   - 選中角色：角色績效 Dashboard（串接 `GET /api/tenants/:t/roles/metrics`）。
2. **`TeamPage.tsx`（`/team`）**
   - 進入自動選中第一位角色（**禁止重複畫 12 張大卡**）。
   - 4 塊標準區塊：① 身分、職責邊界、必須交接物與情報視角；② G13 模型槽位＋可選讀參考圖自動切 VLM 開關（`vlm-visual-qa` 鎖定 `vision-qa`）；③ 技能組合 Chips＋兩層策展抽屜（串接 `GET /api/skills`）；④ 進階控制（`max_turns`、費用上限、聯網／退回上限／VLM 門檻）與審查官不可覆寫硬鎖提示。
   - 儲存呼叫 `PATCH /api/roles/:id` 並帶 `expected_sha256`（處理 `409 Conflict` 提示與 `400` 審查官鎖定錯誤）；支援刪除與 `POST /api/roles/restore-defaults`。
3. **`TargetPage.tsx`（`/target`）**
   - **誠實職能邊界鐵律**：若選中非 `pm-macro`（市場總監）的任一角色，**禁止顯示 `Target` 表單**，改顯示清楚的職能邊界卡，附直達 `Verify`、`Workflow`、`Team` 按鈕。
   - 未選或選中 `pm-macro` 時，呈現真正父子樹狀階層：
     - 頂部常駐品牌固定規範條（禁用詞／禁發渠道／色票＋編輯 Modal，呼叫 `PUT /api/brands/:t/:b/redlines`）。
     - **父層標的卡**（業主年度規模目標 `300k/10m/100m`、`mode: url/product`、P0 網站探針掃描呼叫 `POST /api/targets/probe`、產品清單與設為主打呼叫 `PUT /api/brands/:t/:b/subject`）。
     - **子層專案名稱容器表**（搜尋、切換載入、新增專案呼叫 `POST /api/campaigns/launch`、複製檔期呼叫 `POST .../clone`、刪除呼叫 `DELETE ...` 並處理 `409` 執行中衝突）。
4. **`WorkflowPage.tsx`（`/workflow`）**
   - 串接 `GET /api/workflows`，顯示 `接棒流程` 與 `例行排程` 雙分頁。
   - 5 顆任務模式快速預設（完整 7 關 / 快閃 4 關 / 單點文案 / 純視覺補圖 / 影音專案）。
   - 節點卡片支援與左側角色欄冷藍／暖橘雙向點亮，底部提供 `確認並前往執行與驗收 →`。
5. **`VerifyPage.tsx`（`/verify`）**
   - 頂部執行控制列＋**既有 `RunProgressBar` 即時 SSE 進度條**（`GET /api/runs/:runId/events`、`POST .../abort`、`POST .../resume`）。
   - 精簡 7 關進度軌（`1440×900` 橫向不裁切），進入時自動打開第一個缺口／待審／需處理關卡，並支援從 URL 或左側角色跳轉。
   - **每關標準 4 塊契約**：
     - ① 上游鎖定交接依據 ＋ **`[↩ 退件給上游補齊]`** Modal（呼叫 `POST .../reject-upstream`）。
     - ② 本關交付物編輯／檢視區（真實串接後端：`S3_COPY` / 分流文案支援載體分頁、`422` Gate 1A 紅框、`409` 樂觀鎖；`S4_CREATIVE` / 視覺支援單卡微調與局部退回；`S7` 漏斗斷點歸因面板串接 `POST .../funnel/diagnose` 支援 6 指標輸入與情境 A/B/C 快速填入＋一鍵 `dispatch_ticket` 回灌）。
     - ③ 事前驗收清單與審查官裁決意見。
     - ④ 底部導覽列（上一關 / `通過此關 ✓` 呼叫 `POST .../approve` / `通過並交棒 →`）。
   - 若目前尚無選定 Campaign，顯示友善空狀態與直達 `/target` 建案按鈕（不得報錯或白屏）。
6. **`AssetsPage.tsx`（`/assets`）**
   - 串接 `GET /api/assets/:tenant` 與 `POST /api/assets/:tenant/:assetId/rate`（支援星等評分、類型與 5 星篩選、商業授權標記）。
   - 每張卡片附可點擊血緣圓點跳回 `/verify` 對應關卡；若選中角色在當前資產庫無產出，自動清回全部畫廊避免誤以為空白。
7. **`SetupPage.tsx`（`/setup`）**
   - 4 分頁全接真實 API：`儲存與備份`（`GET/PUT /api/setup/storage`、`POST /api/setup/backup`、`GET /api/setup/backups`、`POST /api/setup/restore`）、`全域模型金鑰`、`客戶隔離與熔斷`、`費用帳本`（讀取 `/api/tenants` 真實 `usage_ledger` 明細）。

---

## 4. 驗證要求（含真實 Chromium E2E）

1. **新增／執行 Playwright E2E 腳本或測試**（使用 `playwright-core` 與本機 Chromium `/Users/kaecer/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`，啟動真實 `startUiServer` 搭配暫存 demo-tenant 目錄）：
   - `1440×900` 視窗、**0 `console.error` / 0 `pageerror`、無橫向溢出**。
   - 驗證：Top Bar 6 格含 `Team`、左側 12 位角色自真實 `/api/roles` 渲染、`Home` 進化提案採納落地、`Target` 父子樹＋點 `copywriter` 出現誠實邊界卡（不顯示 Target 表單）、右側 Harness 卡＋情報回填真正寫入磁碟、Verify `S7` 漏斗診斷回灌工單、`Setup` 側欄淡化＋建立真實備份快照、以及直接重整 `/team`、`/target`、`/verify` 等 SPA 路由不 404。
   - 儲存 3 張驗收截圖至 `artifacts/phase3-e2e/` 或 report 中註明路徑（截圖請勿 commit 進 repo，或放於 `.gitignore` 目錄 / `/tmp/mango-pi-phase3-shots/`）。
2. **零污染掃描**：確認 `core/ registry/ ui/ shared/ examples/ tests/ docs/PRD-Marketing-OS.md docs/CONSTITUTION-SSOT.md README.md package.json` 0 命中。
3. **完整建置與測試**：
   ```bash
   npm --prefix ui/web run typecheck && npm --prefix ui/web run build && npm run typecheck && npm run build && npm test
   ```
4. **回報**：寫入 `/Users/kaecer/workspace-1/mango-pi/PHASE3_REPORT.md`（列出修改檔案、API 串接狀況、E2E 截圖路徑與驗證結果），終端回覆：
   `PHASE3 done: /Users/kaecer/workspace-1/mango-pi/PHASE3_REPORT.md`
