# MANGO-PI v1.0 實作計畫（三階段執行藍圖）

> 本計畫嚴格依循 [CONSTITUTION-SSOT.md](CONSTITUTION-SSOT.md)（最高架構憲法）與 [mango-pi-mockup.html](../design/mango-pi-mockup.html)（定案互動原型）撰寫。
> 技術底座直連 `@mariozechner/pi-ai` + `@mariozechner/pi-agent-core`（零 Coding Agent 污染、客戶資料透過 `MKT_TENANTS_ROOT` 與開源引擎實體隔離）。

---

## 全域原則與硬邊界

- **零單一客戶污染**：本公開引擎 Repo、範例、測試、文件與介面內，不得混入任何特定客戶名稱、專案詞彙或單一產業偏見。
- **客戶資料隔離**：所有客戶專案一律存放在使用者 `Setup` 指定的獨立根目錄（例如 `~/Documents/MANGO-PI` 或本機獨立資料夾），禁止改動外部客戶資料夾。
- **分期驗收與控成本**：每一階段交由 `herdr pane t2g` 執行，完成後先不 `commit/push`，由主控代理驗收（測試、建置、污染掃描、視覺抽檢）通過後再推進下一階段。

---

## Phase 1｜引擎去污染、正名 `mango-pi`、對齊憲法 12 角色與契約底座

**目標**：清除所有舊有單一客戶／技術爬蟲殘留，將套件、文件、角色註冊表與契約 Schema 對齊 `CONSTITUTION-SSOT.md`，維持既有測試全綠並補強新角色與 Schema 測試。

1. **正名與文件清理**
   - `package.json`、`README.md`、`docs/PRD-Marketing-OS.md` 正名為 `mango-pi`（保留 `npm run mkt` 指令相容）。
   - 清除所有舊名稱、特定產業詞與「內部品牌」表述，統一採用平等的多客戶架構用語。
2. **清除 6 處歷史殘留污染**
   - `core/runtime/skill-composer.ts`：移除硬編碼特定技術檢核 skill，換成通用行銷核心技能清單。
   - `core/engine/loop-scheduler.ts` 與 `registry/loops/`：將技術爬蟲巡檢迴圈置換為通用競品與市場動態巡檢（`weekly-competitor-watch.yaml`）。
   - `registry/roles/site-crawler/`：降級為內部確定性探針（新增 `core/adapters/site-probe.ts`；舊 profile 若為相容性保留則標記 `internal_probe: true`，排除於預設 12 位 UI 團隊名單之外）。
   - `registry/pipelines/{full-launch,quick-campaign}.yaml`：移除硬編碼商品 ID 與技術檢核 skill，對齊通用多產品拆解與商業價值轉譯指示。
   - `examples/demo-tenant/`：改寫為中立示範品牌 `nordic-roast`（咖啡體驗盒／續訂／企業禮盒）。
   - `tests/`：更新 `mock-llm.ts`、`tests/fixtures/skills/` 與相關測試檔案至中立示範資料，確保測試覆蓋率不降低。
3. **對齊憲法 12 位角色註冊表（7 執行 ＋ 5 審查）**
   - 新增 `registry/roles/distribution-ops/{profile.yaml,overlay.md}`（第 7 位執行專家：授權總檢、UTM、安全草稿推送、漏斗數據與輿情回收；預設模型槽位 `fast-cheap`）。
   - 正名與補強既有角色（保留既有 repo slug `pm-macro` / `pm-product` 以維持相容，或於 `display_name` 明確正名）：
     - `pm-macro` → **市場總監**（管方向與戰場邊界、接收業主年度規模目標，不越權決定預算）。
     - `pm-product` → **產品經理**（四維賣法、證據鏈、SKU 門檻、Top 客戶抗拒點拆彈）。
     - `strategist` → **行銷企劃**（5 屏說服線框、無廢話載體執行簡報、統籌宣傳分發與反饋反應）。
     - `copywriter` → **文案設計**（80% 正向傳播彈藥優先、依載體輸出貼文／海報字案／輪播／短影音口播、後置機械紅線安檢）。
   - 所有 12 位角色 `profile.yaml` 補齊 `default_model_alias`、`default_max_turns`、`role_meta`（`owns`、`handoff`、`intel_type`、`stage_home`）。
   - 落實 **G13 模型槽位修正**：`art-director`、`video-director`、`brief-auditor` 預設綁文字槽位並標記可選 `ref_vlm: true`；僅 `vlm-visual-qa` 鎖定 `vision-qa`。
4. **契約 Schema 向後相容擴充**
   - 擴充 `macro_market`、`positioning`、`campaign_plan`、`copy_bundle`（皆採可選欄位向後相容）。
   - 新增 `registry/schemas/funnel_attribution.schema.json`（記錄曝光→CTR→跳出→捲動→加購→結帳與斷點責任歸因工單）。
5. **驗收門檻**
   - 零污染掃描 0 命中。
   - `npm run typecheck && npm run build && npm --prefix ui/web run typecheck && npm --prefix ui/web run build && npm test` 全綠。

---

## Phase 2｜控制面 API 與右側 AI Harness 參數回填後端

**目標**：補足定案原型所需的所有後端讀寫端點，確保前端「零假互動」、所有變更皆透過 Schema 校驗與樂觀鎖寫回磁碟。

1. **`Team` 角色與技能寫回 API**
   - `PATCH /api/roles/:id`、`POST /api/roles`、`DELETE /api/roles/:id`、`POST /api/roles/restore-defaults`。
   - 透過 `yaml-guard`（保留註解 AST）＋ SHA-256 `409` 樂觀鎖寫入租戶 `overrides/`（Patch/Append 語意，審查官 `forbidden_tools` 不可覆寫聯集）。
2. **`Target` 父子樹與品牌底座 API**
   - `POST /api/targets/probe`（呼叫 `core/adapters/site-probe.ts` 執行確定性網址拆品）。
   - 品牌固定規範（禁用詞、禁發渠道、色票、字體授權、白名單）、年度規模目標、主打產品與專案名稱 CRUD／複製檔期 API。
3. **下游退件權、漏斗歸因與三層進化 API**
   - `POST /api/campaigns/:t/:b/:c/stages/:s/reject-upstream`（標記上游 `warn` 並寫入退件理由）。
   - `POST /api/campaigns/:t/:b/:c/funnel/diagnose`（依真實漏斗斷點指認唯一主責關卡並產生修正工單）。
   - `GET/POST /api/tenants/:t/evolutions`（採納規則進化／技能進化／策略權重進化提案）。
4. **右側 AI Harness 對話與情報參數回填 API**
   - `POST /api/harness/chat`（`mode: "intel" | "collab"`，強制注入 Harness 邊界卡上下文，回傳結構化提煉／正規化提案或防呆攔截）。
   - `POST /api/harness/apply`（將使用者確認後的提案寫回對應關卡結構化參數、情報庫或租戶覆寫 `SKILL.md`）。
5. **`Setup` 儲存備份與 `Home` 角色績效 API**
   - 儲存根目錄檢視／切換、快照備份建立與還原 API。
   - `GET /api/tenants/:t/roles/metrics`（統計每位角色的待辦、一次通過率／攔截率、累計件數、平均花費與退回原因 Top 3）。

---

## Phase 3｜新版 React 三欄前端實作與實彈 E2E 驗收

**目標**：依照 `design/mango-pi-mockup.html` 重構 `ui/web/`（React 19 + TS + Vite + Tailwind v4），並以真實 LLM 跑完第一檔端對端實戰驗證。

1. **框架與視覺系統**：Lovable Dark Mode、頂部 6 格主導覽（`Home › Team › Target › Workflow › Verify › Assets` ＋ 右側 `⚙` / `💬`）、常駐 12 位角色左側欄（冷藍執行／暖橘審查、去雜訊、`Setup` 淡化）、右側常駐 Harness 控制台與情報回填分頁。
2. **頁面完整落地**：`Home`（全局＋角色績效＋進化提案）、`Team`（身分邊界／模型槽位／Skills 兩層策展抽屜／進階限額）、`Target`（父子樹階層＋非主責誠實邊界卡）、`Workflow`（7 關轉譯＋5 模式＋雙向點亮＋例行排程）、`Verify`（4 塊標準工作台＋退件權＋`S4` 正向彈藥與 4 載體分頁＋`S5A/S5B`＋`S6` 安全鎖＋`S7` 漏斗斷點歸因）、`Assets`（篩選＋可點擊血緣條＋授權標記）、`Setup`（儲存備份／全域模型／隔離熔斷／帳本）。
3. **驗證與上線**：Vitest 單元與 API 測試、Playwright E2E（含截圖視覺檢查）、GitHub Actions CI 全綠；最後以單一真實客戶專案跑通 `情報回填 S2 → S3 線框簡報 → S4 分流文案`，再決定是否交由高階模型做實彈 Trace 診斷。
