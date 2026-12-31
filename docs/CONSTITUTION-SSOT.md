# MANGO-PI 核心憲法與單一真相來源（SSOT）

> **MANGO-PI** — *Marketing Agent Network for Growth & Operations*
> 本文件是本開源引擎的最高架構憲法。所有介面設計、角色配置、工作流契約、技能掛載與自動化進化機制，都必須對齊並強化本文件。**任何特定客戶或單一專案的資料與規則，不得寫入本開源工具本體。**

---

## 一、定位與為何選擇 `pi` 為底座

1. **一個彈性 Harness 底座，千人千面**
   - MANGO-PI 直接建構在 `@mariozechner/pi-ai` 與 `@mariozechner/pi-agent-core` 之上，與 Coding Agent（如 `pi-coding-agent`、Claude Code、Codex、OpenCode）**徹底脫鉤**。
   - **底座唯一、表現千變**：不同客戶、不同產業、不同營收規模，只需替換獨立客戶資料夾內的覆寫設定、品牌紅線與角色 Skills，即可讓同一套工具演化出截然不同的專屬行銷團隊。
2. **客戶資料實體隔離**
   - 任何專案（包含開發者自己的品牌）一律平等視為外部客戶，儲存於使用者在 `Setup` 指定的獨立資料夾中，不與開源引擎混雜。

---

## 二、人機共生黃金原則

行銷是高度依賴真實商業情境的工作，**沒有人不行，但也不能由著不懂行的人亂指揮 AI**。

| 參與者 | 核心職責 | 絕對邊界 |
|---|---|---|
| **人（操作者／業主）** | 定公司治理目標（年度規模、毛利與預算紅線）、注入真實成交與客訴情報、對關鍵關卡拍板與行使退件權、依據漏斗數據做經營決策。 | 不負責重複抄寫 Prompt、不靠感覺指責下游（例如零曝光卻怪美工）。 |
| **AI（受約束的專業角色）** | **① 專業轉譯器**：在上游核准參數與 Skills 內完成本關產出；**② 正規化器與防呆導師**：把人類模糊指令（如「畫高級一點」、「沒流量快改圖」）轉譯成可執行的具體參數或攔截錯誤歸因。 | 嚴禁跨角色越權改上游定案、嚴禁捏造數據與證據、嚴禁無約束自由發揮或在網站原文裡鬼打牆。 |

---

## 三、7 關商業價值轉譯與漏斗歸因閉環

> **公司治理輸入（業主提供，市場總監不越權決定預算）**：年度目標規模（例如同樣 NT$100 的商品，年做 **30 萬** 與年做 **1 億** 所選的市場戰場與人群邊界完全不同）、毛利與推廣預算紅線。

| 關卡 | 負責角色（執行） | 把關審查官 | 上游開工依據 | 本關核心交付物（給下一關） | 情報視角 | 事前驗收標準 | 事後漏斗歸因責任 |
|---|---|---|---|---|---|---|---|
| **S1 方向邊界** | **市場總監** | 定位審查官 | 標的網址／單品 ＋ 業主年度規模目標 | **《市場方向與戰場邊界書》**：戰場選擇、人群邊界（WHO）、排除人群、競品心智空缺、主打產品優先序 | 看「**面**」（市場天花板、賽道趨勢、心智佔位） | 戦場盤子裝得下業主目標規模；排除範圍清楚 | 零曝光（未規劃目標規模或預算方向）、選錯客群／偽需求 |
| **S2 產品價值** | **產品經理** | 定位審查官 | 《市場方向與戰場邊界書》 | **《產品價值與賣法定義書》**：主／副賣法軸（功能／理念／場景／焦慮）、核心承諾、證據鏈、SKU 門檻、**Top 客戶抗拒點與拆彈邏輯**、**`trigger_scenes`（觸發情境）、`cost_of_inaction`（不行動代價）與 `axis_playbook`（四維賣法切換劇本）** | 看「**點**」（為何掏錢、為何猶豫、對手哪裡難用、證據何在） | 不能只交規格表；每條賣點須有可驗證證據，且**須說清用戶不解決會失去什麼** | 看到底不加購（缺證據／價格無感）、加購不結帳（運費／金流體驗）、高退貨 |
| **S3 作戰企劃** | **行銷企劃** | 企劃審查官 | 《產品價值與賣法定義書》 | **《導流、說服架構與分發作戰藍圖》**：導流渠道、3–5 組切角（Hooks）、**5 屏銷售頁說服線框**、明確載體指令（Creative Brief）、**`post_briefs[]`（具象 `platform`、`awareness_stage`、`cold_category_line`、`single_goal`、`max_links <= 1`、`selling_axis`、`stakes_if_ignored`、`emotional_shift`）**、**宣傳分發排程** | 承上啟下，盯渠道動向、反饋與轉換效率 | 禁「要吸睛、要高級」等廢話；下游不需猜測溝通目標；社群貼文禁塞法務連結與雙重 CTA | 零曝光（沒規劃導流）、低 CTR（受眾／切角錯）、3 秒跳出（承諾與首屏不符） |
| **S4 分流文案** | **文案設計** | 文案審查官 | 《作戰藍圖＋線框＋載體指令》 | **《故事母本＋依載體派生文案與腳本》**：先產出故事母本（`story_masters[]`，`Safe / Bold / Wild` 三辣度情境敘事），再蒸餾派生各載體（精煉社群短貼文／四格漫畫兼短影音分鏡／海報極簡字案／短影音口播）；母本與派生資產統一入庫【Assets】並保留血緣追溯 | 以 **80% 正向傳播彈藥** 為主，紅線後置為機械安檢 | **冷讀者 3 秒盲測**（先拋情境／痛點鉤子，再帶出品類定位）、禁虛構第一人稱個人經歷、通過 **4 軸說服力評分卡 `persuasion_scorecard`**（任一軸 `< 4` 由程式強制降級為 `REVISE`）、母本僅檢 L1 硬死線，社群短貼文另須嚴守渠道字數上限 | 捲動深度低（滑不到一半就離開／自嗨講規格）、文字型廣告 CTR 低 |
| **S5 視覺影音** | **美術設計**／**影音導演** | 視覺構想審查官（出圖前）＋ 成品品檢官（出圖後） | 《載體指令》＋《定稿字案／腳本》 | **《銷售頁視覺稿、多尺寸素材包》** 與影音雙關卡（Gate V1 腳本＋故事、Gate V2 分鏡＋關鍵幀交付包） | 視覺層級與定價質感匹配、安全留白 | 1 秒主標→2 秒產品→3 秒 CTA；手機易讀；無繁中錯字遮擋 | 圖片／影片 CTR 低（無停頓感）、3 秒跳出（視覺廉價／手機排版崩壞） |
| **S6 授權分發** | **分發營運專員** | 人工發布總閘門 | 全部核准文案＋視覺／影音成品 | **《授權確認、UTM 追蹤與草稿發行包》**：商業授權清單、無死鏈確認、預設僅推送草稿、客戶離線審批包 | 嚴守安全邊界與發布紀律 | 商業授權 100% 清除；預設禁擅自公開發文 | 上檔遺漏、UTM 斷鏈導致無法歸因 |
| **S7 漏斗歸因** | **分發營運專員** ＋ **行銷企劃** | — | 上線後漏斗指標（曝光→CTR→3 秒跳出→捲動→加購→結帳）＋留言／客訴輿情 | **《漏斗斷點歸因報告＋上位修正工單》**：精準指認斷點對應的責任關卡並回灌修正 | 市場真實反饋回收樞紐 | 每個異常必指認單一主責關卡，禁止模糊甩鍋 | 驅動下一輪修正：方向錯→S1、賣法／結帳→S2、切角／導流→S3 |

---

## 四、Target 樹狀階層與角色邊界鐵律

```text
客戶（固定品牌規範：禁用詞紅線／禁發渠道／色票與字體授權／獨立憑證）
 └── 標的 Target（由「市場總監」建立：1 個網站網址 或 1 個單品 ＋ 業主年度目標規模）
      ├── 若輸入網站 → P0 探針先拆出「網站產品清單」，選定主打產品後再進 S1
      └── 專案名稱（作為保存後續各角色所有產出結果的獨立容器，可開多檔期）
```

- **誠實職能邊界**：非 `Target` 主責角色（如文案設計、美術設計、成品品檢官）在 `Target` 頁面被點選時，**禁止硬塞同一張 `Target` 表單**，必須直接說明其真正負責的關卡並提供跳轉至 `Verify`、`Workflow`、`Team` 的入口。

---

## 五、標準角色工作台 4 塊契約與「下游退件權」

每一關（`S1`–`S7`）的工作台固定包含 4 個區塊：
1. **上游鎖定交接參數（唯讀依據）＋ `[↩ 退件給上游補齊]`**：任何下游若發現上游帳沒算、證據缺漏或 Brief 模糊，有權退件給上游並註明缺口，不硬著頭皮往下產出垃圾。
2. **本關核心結構化交付參數**：僅顯示並編輯該角色負責的標準交付物。
3. **本關事前驗收清單 ＋ 審查官意見**：未通過檢核不建議放行至下一關。
4. **持續進化提案與事後歸因**：對應的 KPI 回流與規則／技能／權重升級提案。

> **破解「文案死局」原則**：`S4 文案設計` 必須優先接收從 `S1/S2/S3` 匯入的**正向傳播彈藥**（人群邊界、主賣法、證據點、抗拒點、單篇切角與載體規格）；品牌禁忌紅線採**後置機械安檢**，避免創作時用大量禁令把 AI 嚇到在網站原文裡打轉。

---

## 六、右側 AI Harness 與情報回填引擎

MANGO-PI 的右側 AI 欄不同於一般無邊界對話框：
1. **頂部常駐 Harness 邊界卡**：明示當前角色身分、鎖定讀取的真相文件、啟用中的 Skills 與禁止越界事項。
2. **情報消化流水線（取代複雜的 n8n 串接）**：
   `原始零散情報（新聞／競品／客訴／私訊／想法）` → **分類**（屬大 PM／小 PM／企劃） → **定義**（轉為標準結構欄位） → **篩選**（評定證據等級與剔除雜訊） → **保存並一鍵回填至中間欄參數**。
3. **專業正規化防護**：面對模糊或錯誤歸因指令時，AI 必須先提示風險並轉譯為符合專業標準的具體參數，再經由人類點擊確認後才寫入系統。

---

## 七、三層持續進化飛輪

1. **規則進化**：同類審查錯誤出現 `≥ 2` 次，主動提議升級為品牌自動安檢規則（需人工核准）。
2. **技能進化**：高分有效的方法論與流程規則，可直接沉澱為指定角色的專屬 `SKILL.md`（寫入客戶覆寫層，不污染公開引擎）。
3. **量化策略進化**：透過 `S7` 漏斗數據與輿情歸因，將真實勝出的切角與賣法權重回灌至下一檔專案基準。

---

## 八、行銷本質、4A 三層風險治理與結果導向驗收鐵律

行銷創作與程式開發屬於截然不同的問題空間，**禁止以寫程式的「零容忍二元硬規則」套用全部行銷語氣與創意決策**，以免把品牌與角色鎖死在「絕對合規、但完全無感」的死局。

### 8.1 行銷 ≠ 寫程式
- 程式重視確定性與零錯誤；行銷的最高準則則是商業說服與轉換結果（奧美經典原則：*"We sell, or else"* 與 *"You cannot bore people into buying your product"*）。
- **合規但無聊＝商業失敗**：一份沒有觸發情境、沒有損失張力、無法讓陌生讀者在 3 秒內停下來的文案，即使通過所有格式與禁詞檢查，依然是不合格的商業產出。

### 8.2 4A 三層風險治理模型
對齊台灣《公平交易法》第 21 條、美國 FTC 與英國 ASA 對「違法客觀不實宣稱」與「合法主觀修辭／商業吹噓（Puffery）」的法理區隔，並借鏡頂級 4A 廣告公司「法務與創意分軌（前置大框架、後置法務清關）」的做法，所有品牌規則統一拆為三層：

| 層級 | 定義 | 系統處置 | 範例 |
|---|---|---|---|
| **L1 法定硬死線（Hard Law）** | 涉及客觀不實宣稱、法律紅線與品牌實體底線，永不因風險胃納放寬。 | 確定性閘門 **`BLOCK`** | 捏造客觀統計／假見證／假案例、無來源數字、違法醫療或金融宣稱、未經證實的排他性第一宣稱、零容忍停用詞、`hard_law: true` 條款。 |
| **L2 風險胃納滑桿（`risk_appetite`）** | 依品牌商業階段與業主承受度動態調整：`safe`（穩健保守）／`bold`（進攻破圈，預設）／`wild`（破格高張力）。 | 注入 Prompt Layer 2 與動態閘門降級 | `bold`／`wild` 下允許強烈場景代入、**真實損失代價（Cost of Inaction）**與合法主觀修辭（Puffery）；**嚴禁把真實商業代價誤判為虛假威脅或恐嚇行銷**。 |
| **L3 軟性風格偏好（Soft Style）** | 非法務風險、屬於主觀語氣或用詞潔癖的團隊提醒。 | 確定性閘門 **`WARN`**（不阻擋交付，由業主決定） | `soft_style_terms`、在 `bold`／`wild` 胃納下非 `hard_law` 的語氣規則（如驚嘆號、主觀誇飾詞）。 |

### 8.3 一題三辣度平行提案（`Safe / Bold / Wild`）
- 面對關鍵主推貼文或核心創意切角，**與其讓模型和審核者在模糊的「多辣才不會過頭」裡內耗**，系統應比照頂級廣告代理商的提案習慣，於同一個 `variant_group` 平行產出三種明顯拉開梯度的版本：
  - **`safe`（穩健版）**：克制可信、低爭議，聚焦事實與專業感。
  - **`bold`（進攻版）**：銳利對比、明確寫出不行動的真實機會與時間代價。
  - **`wild`（破格版）**：高張力情緒與戲劇化隱喻，最大化資訊流停頓感。
- 三版一律嚴守 L1 法定硬死線，最終由業主依當時市場反應與檔期目標拍板，並將選擇結果回饋為後續風險胃納校準依據。

### 8.4 結果導向驗收鐵律
- **任何行銷能力升級，不得僅憑單元測試綠燈、JSON Schema 合法或格式合規就宣告完成。**
- 必須在真實端到端專案上產出 **Before / After 實際行銷產物對照**（含冷讀者 3 秒盲測、場景代入感、損失張力、渠道可發布性與 4 軸 `persuasion_scorecard`），並由業主從「這份東西到底能不能打動人、能不能賣出去」的結果視角拍板驗收。

### 8.5 故事母本 → 多載體派生資產樹（Story Master & Multi-Carrier Assets）
實戰經驗驗證：完整的「現場情境 → 需求痛點 → 不行動代價」敘事（約 400–600 字）極具情緒張力與分鏡價值，若直接硬塞成滑手機閱讀的社群短貼文，會造成字數爆表且閱讀節奏失衡；但若為了硬壓字數而砍掉場景鋪墊，又會退回乾癟的產品說明書。因此引擎確立**「母本與派生分離」**的雙層資產結構：

- **母本層（`Story Master`，約 400–600 字）**：
  - 承載完整「現場情境 → 需求痛點 → 不行動代價」敘事與 `Safe / Bold / Wild` 三辣度平行提案。
  - 專供人類總監在此進行方向微調與系統遞迴進化（人確認母本後再向下蒸餾，避免在所有派生貼文重複改稿）。
  - **閘門原則**：母本**僅受 L1 法定硬死線與品牌實體寫法約束，不套用 150–300 字社群短貼文上限**。
- **派生層（`Derived Carriers`，皆強制掛載 `derived_from_master_id`）**：
  1. **`social_post`（精煉社群短貼文）**：從核准母本蒸餾出的 150–300 字短平快貼文，嚴守各渠道字數與連結上限。
  2. **`comic_4panel`（四格漫畫兼短影音分鏡）**：固定結構「起（現場）／承（痛點卡點）／轉（不行動代價或轉折）／合（解方與 CTA）」，既可排版成社群輪播或四格漫畫圖，**同時直接複用為短影片 4 鏡 Storyboard 基底**。
  3. **`poster_copy`（海報極簡字案）**：提煉成單一鉤子主標、副標與 CTA 徽章，直接餵給 S4 Art Brief 與 S5 排版出圖。
  4. **`short_video_script`（短影音口播腳本）**：銜接影音鏈 Gate V1/V2 的旁白、鏡頭提示與節奏腳本。
- **【Assets】行銷資產庫的單一定義**：
  - Assets 不再只是「最後渲染完成的圖片資料夾」，而是完整收容 **`故事母本 → 派生文案／四格漫畫分鏡 → 渲染圖片／影片成品`** 的可追溯、可評分、可跨檔期複用的行銷資產樹。

### 8.6 Always-On 常態週期內容與時事借勢引擎（3H × 5 視角 × 反重複記憶庫 × Newsjacking）
單次專案能產出合格的內容，不代表高頻率日更或週更時依然有效。若系統只盯著同一份靜態定位檔反覆生成，數天內就會淪為換湯不換藥的「炒冷飯」，引發受眾疲勞。因此引擎於憲法層確立常態內容運行架構：

- **雙軌運行**：明確區分「**大檔期 Campaign（Hero）**」與「**常態週期維運（Always-On）**」，避免把日常內容永遠綁在一次性的新品推廣腳本上。
- **3H 內容金字塔與價值交換配比**：對齊奧美／4A 實務，依職能切分三層內容——**Hero**（大事件與重磅主打波段）、**Hub**（每週固定欄目，例如職場四格漫畫或案例拆解）、**Hygiene / Help**（解決陌生客群日常疑問的長青實用內容）；日常排程預設採 **70% 實用價值與情緒共鳴 ＋ 20% 時事觀點與互動 ＋ 10% 直接導購 CTA**，避免整版硬銷。
- **5 視角輪轉器（`perspective_lens`）**：同一個產品或痛點，嚴禁連續重複使用同一種敘事口吻，強制於 5 種視角間輪轉：
  1. **`contrarian`（反直覺觀點）**：打破多數人以為的理所當然。
  2. **`practitioner`（實戰一步解法）**：受眾明天上班就能立即執行的具體方法。
  3. **`futurist`（趨勢預判）**：指出這件事對未來 1–3 年的產業或個人影響。
  4. **`empathy`（人性共情故事）**：聚焦現象背後真實人的委屈、尷尬、掙扎或感動。
  5. **`simplifier`（極簡圖解／四格漫畫拆解）**：將複雜資訊壓縮成一眼看懂的步驟或四格分鏡。
- **反重複記憶庫（Anti-Fatigue Ledger）**：長在 **Assets** 資產樹上，記錄每份產出的 `pillar`、`target_scene_id`、`selling_axis`、`perspective_lens` 與 `topic_fingerprint`；後續週期產出前，系統自動將近 **14 天已使用題材**注入 Exclude List，硬性防止重複。
- **時事借勢（Newsjacking）原則**：對齊 David Meerman Scott 黃金窗口原則——**只在熱點起漲期切入，嚴禁消費天災或人倫悲劇**。熱點僅作為搶奪前 3 秒停頓感的鉤子，正文必須將新聞翻譯成「對目標受眾明天生活的真實影響或情緒共鳴」以贏得認同，並直接產出**「借勢版故事母本」**，無縫接軌 8.5 的多載體派生資產樹。

---

## 九、模型綁定與路由 SSOT（Model Binding & Routing）

> **2026-12-25 Phase 0 Role Agent Bot 定案（尚未實作；Phase 1 pre-cutover）**：業主已正式拍板 D1–D12，見 `docs/ROLE-AGENT-BOT-DECISIONS.md`。Phase 1 的執行權威仍是舊 role YAML／tenant role override 的 `model_binding` 與全域 `assistant_model`；bot store 只是 derived read-only projection，每次舊寫入都必須重建並驗證一致，`PUT /api/bots` 不可提前改寫 role model（`BOT_CUTOVER_REQUIRED`）。Phase 2 cutover 後，bot store 為唯一模型權威；每個角色 bot 有自己 primary binding 與 purpose overrides；`chat`／`a2a_summary` 只讀該 bot，`execute`／`review` 依 D10 專案覆寫 precedence。Phase 1 不得把本節目標狀態宣稱為已上線。

> 2026-12-23 業主定案：角色模型與 AI 工作區助理模型必須分離；每個角色一律使用自己的明確模型設定，不允許「跟隨全域模型」的隱式繼承。
>
> 2026-12-24 業主修正：模型管理介面改採 DSH 式三層收斂（供應商連線／該連線挑選的模型／角色與助理用途）。設定檔不再預先產生供應商卡片與過舊模型清單；主流程不顯示設定檔路徑、sha256、環境變數、全域槽位、17 類能力標籤與 HF／Ollama 連結。能力資料仍保留在後端，只作為必要時（例如 vision 必要角色）的簡潔提示。

### 9.1 角色模型（Role Model Binding）
- **每個可由 UI 選取的角色（含執行專家、審查官／Checker、自訂角色）都必須有自己的明確模型綁定**：
  - `provider`（供應商 id）
  - `model`（模型 id）
  - `thinking`（若供應商／模型支援）
  - `max_tokens`（選填）
- **禁止角色 Follow Global／Inherit Global 模式**：不得在角色 UI 提供「跟隨全域模型」選項，也不得在執行時因角色缺少設定而默默回退到全域模型槽位。角色設定沒有明確模型時，UI 必須阻止儲存或顯示明確錯誤，執行路徑不得猜測。
- 既有 5 個全域槽位（`reasoning-high`／`creative-copy`／`balanced`／`fast-cheap`／`vision-qa`）保留為 **設定範本（presets）**，可用於新建角色初始值或批次套用；套用後必須立即複製成該角色的明確 binding，之後與全域槽位**不再連動**。
- 既有角色升級時，必須以當時可解析的有效模型一次性 materialize 成明確 binding；不保留 runtime 的 alias 繼承。

### 9.2 單一模型解析器（Single Resolver）
- 角色執行（maker、checker/reviewer、task、video、eval 等所有以角色身分執行的路徑）必須收斂到**同一個 model resolver**：
  1. 讀取該角色 effective role profile 的明確 `model_binding`。
  2. 使用該 binding 呼叫模型；不再讓 pipeline/stage 的 `model_alias` 覆蓋角色明確設定。
  3. `pipeline/stage model_alias` 只作 **無角色 profile 的內部 virtual executor**（例如 visual-production／asset-indexer）的後備，不應用於 12 位 UI 角色。
  4. 若角色缺少 `model_binding`，回傳明確錯誤（例如 `ROLE_MODEL_NOT_CONFIGURED`），不默默使用全域 alias。
- **Checker/reviewer 使用自己的角色模型設定**，不得沿用 maker 模型；若 checker 角色未設定模型，阻止該 checker 執行並提示設定。
- 視覺硬限制：`vlm-visual-qa` 及任何需要看圖的角色只能選擇具備 `vision` 能力的模型；UI 必須過濾或阻止不具備該能力的選擇。
- 角色模型設定儲存於 tenant role override（保留 YAML 註解、樂觀鎖）；不得把 API key 寫入角色設定。

### 9.3 AI 工作區助理模型（Harness Assistant Model）
- 右側 AI 工作區必須有**獨立的全域 assistant model binding**（`assistant_model`），與所有角色執行模型完全分離。
- Harness chat／responder 只使用 assistant model；不得使用當前角色、stage、pipeline 或全域角色槽位的模型設定。
- 右側 Harness 卡必須清楚分別顯示：
  - `角色執行模型`（目前 scope 的 role/executor model，若該 scope 有角色）
  - `AI 助理模型`（assistant binding）
  - 助理模型設定入口：右側 AI 工作區底部 composer 的模型選擇器（模型／推理等級）
- 美術設計／影音導演等視覺工作區需要助理看圖或檢視成品時，若 assistant model 不具備 `vision` 能力，UI 必須顯示明確提示（例如「目前助理模型不支援視覺，無法檢視圖片成品，請改用具 vision 能力的模型」），不得假裝已看圖。
- assistant model 缺少設定或金鑰未就緒時，Harness 必須回傳明確繁中錯誤；不得偷偷改用角色模型。

### 9.4 模型能力與提示
- 能力資料（`text`／`reasoning`／`vision`／`image_gen`／`video_gen`／`audio`／`tool_calling`／`structured_output` 等）保留在後端與 API，作為必要規則（例如 `vlm-visual-qa` 必須具備 `vision`）與自訂模型提示的依據。
- 主要設定畫面不列出完整能力標籤矩陣、長篇能力解釋、Hugging Face／Ollama 連結或外部搜尋連結；這些內容不再作為模型管理流程的一部分。
- 模型選擇器只顯示足以避免錯誤的簡潔提示：必要能力（如視覺）、缺少必要能力時的明確阻擋訊息，以及金鑰／模型是否可用。
- 能力標籤仍是選擇提示，不代表評測保證；自訂模型可補 capability 標籤，但不允許偽造已完成能力驗證。

### 9.5 UI 操作面（2026-12-24 DSH 式收斂）
- **供應商 → 模型 → 用途** 三層分離：
  1. **供應商連線**：每張卡片只代表使用者已加入的供應商。未加入的內建供應商只作「新增供應商」目錄選項，不預先展開成卡片。
  2. **該連線挑選的模型**：使用者先輸入自己的 API Key；憑證驗證成功後，系統才向供應商取得最新模型清單（或由使用者手動新增模型），再勾選要開放的模型。只有已勾選模型會出現在角色與助理的選擇器。pi-ai 內建目錄只作能力 metadata，不自動 visible／enabled；未驗證憑證前不得出現可選模型清單。
  3. **用途**：Team 角色各自綁定模型；AI 工作區助理有獨立 assistant model。角色與助理都只能從已加入且已勾選的模型選擇。
- **Setup → 模型與供應商**：
  - 顯示精簡的供應商列（名稱、自訂標籤、就緒狀態、編輯／刪除）；新增與編輯以頁內卡片展開，一次只開一張卡，不使用置中設定表單；新增分第三方供應商目錄與自訂模型 API。
  - 供應商編輯：API Key 唯寫／遮蔽、取得可用模型、勾選／刪除模型、進階選項收合；顯示檔路徑、sha256、環境變數、重試錯誤碼與模型能力矩陣不得出現在主要流程。
  - 刪除供應商設定＝**logout／卸載**：只移除 setup 的 provider 設定、模型選擇與已存 API Key，供應商底座定義仍保留於新增目錄；不因角色或助理仍引用而阻止（引用者保留原 binding，只會變成不可用，需由使用者在 Team／助理自行改選）。
  - 五個全域槽位不再作為主要設定畫面；舊欄位只作相容儲存或遷移，不要求使用者在模型管理頁逐一維護。
  - **憑證政策（2026-12-26 定案）**：Setup／provider center 只接受 UI 手動儲存的憑證（credentials store）；env var／mmx config／pi-ai getEnvApiKey 預設不作為 provider 憑證（需明確 `allowEnv:true` opt-in）。未手動輸入憑證的供應商不應被當成已設定／可使用；模型清單也只能在憑證驗證後 live fetch 或手動新增。
  - 「AI 工作區助理模型」不放在 Setup；設定位置與 DeepSeek Harness 相同，位於右側 AI 工作區底部 composer 的模型選擇器。只使用已勾選模型；選擇模型或推理等級即儲存該助理 binding，並同步刷新工作區。
  - 重新整理必須刷新目前分頁全部資料，並有載入中、成功、失敗回饋；不得只重載部分資料或靜默無反應。
- **Team → 角色設定**：唯一管理「此角色用什麼模型」的地方；角色 registry 不硬寫預設 `model_binding`（初始未綁定），由使用者從 setup 已啟用模型清單人工選擇；不得出現「跟隨全域模型」或系統替使用者填憑證；能力提示只在必要時出現。未綁定角色仍可先儲存其他欄位（不強迫先選模型），但執行時若缺 binding 必須明確 fail closed。
- **右側 AI 工作區**：角色執行模型顯示於工作區資訊；AI 助理模型與推理等級直接位於底部 composer 的兩層選單（模型／推理等級），選擇後立即儲存並同步刷新工作區；若視覺工作缺少 vision 能力，顯示可行動提示。
- 設定檔僅作為底層儲存與相容遷移來源，不得再作為使用者介面的預設供應商／模型清單來源。
- 所有模型選擇器共用同一元件／資料契約，避免 Team、Setup、Harness 各寫一套能力標籤與 fallback 規則。

### 9.6 Phase 0 Role Agent Bot 模型權威（Phase 1 過渡／Phase 2 目標；2026-12-25）
- 正式決策見 `docs/ROLE-AGENT-BOT-DECISIONS.md` D1／D2／D10／D11。Phase 0 不改程式，下列為 Phase 1 pre-cutover 與 Phase 2 cutover 的 SSOT 契約：
  - **Phase 1 pre-cutover**：舊 role YAML（含 tenant override）的 `model_binding` 與全域 `assistant_model` 仍是唯一寫入／執行權威；bot store 是 derived read-only projection，每次舊寫入成功後重建並驗證一致；enabled 的 role bot model 寫入只能經舊 Team 入口或明確的 model-only orchestrator 例外；不得雙寫。
  - **Phase 2 cutover 後**：bot store 是唯一模型權威；`ResolvedBotModel` 是單一解析契約，包含 `tenant_id`、`bot_id`、`effective_bot_digest`、`purpose`、`provider`、`model`、`thinking`、`max_tokens`、`model_source`、`source_ref`、capabilities、credential readiness 與 `resolved_model_digest`；所有 snapshot／Router／responder／headless／A2A／usage／UI 必須使用同一個解析結果，禁止獨立讀取全域 `assistant_model`。
  - **purpose precedence（D10）**：
    - `chat`：bot `purpose_overrides.chat` → bot primary；不得讀 project／stage／global。
    - `a2a_summary`：發起 bot 的 `purpose_overrides.a2a_summary` → primary；orchestrator 只能用自己的 binding，不得借 recipient 或 workspace 模型。
    - `execute`：專案 `stage_models[stage]` → 專案 `role_bindings[role]` → bot `purpose_overrides.execute` → bot primary。
    - `review`：專案 `checker_stage_models[stage]` → 專案 `role_bindings[checker]` → bot `purpose_overrides.review` → bot primary。
  - 明確 override 存在但無效必須 fail closed（例如 `BOT_MODEL_NOT_CONFIGURED`／`BOT_MODEL_INVALID`）；只有 `null` 表示清除 override，才可落到下一層；不得靜默 fallback、不得借用其他 bot 模型、不得把未知成本寫 0。
  - 專案 `role_bindings`／`stage_models`／`checker_stage_models` 與 `project_config_digest`、role execution context digest 必須進入 proposal／job／usage／audit 綁定；舊 Team／composer／proposal 在 Phase 1 只能寫舊權威，在 Phase 2 一律委託 bot store。


---

## 十、行銷目標與專案名稱（Marketing Target & Project）

> 2026-12-25 業主定案：使用者介面不再以「客戶／品牌／自家產品」作為主要心智模型。MANGO-PI 是開源行銷工具，操作邏輯統一為「行銷目標 → 專案名稱」。

### 10.1 名詞與資料對應（UI → 引擎）
- **行銷目標（Marketing Target）**：使用者要推廣的網站、產品或服務。對應引擎的 `brand`（含網址／產品／客戶說明／計畫來源等設定）；`tenant` 是內部工作空間隔離單位，不作為主要 UI 選擇器。
- **專案名稱（Project）**：對一個行銷目標的單一執行配置與成果集合。對應引擎的 `campaign`。**同一個行銷目標可以建立多個專案**，每個專案各自保存：
  - 產品與目標設定
  - 工作流（pipeline）
  - 角色與技能配置
  - 模型與工具參數
  - 輸入、產出、關卡審核與版本
- **新建**：使用者建立新行銷目標或新專案時，不需理解 tenant／brand／campaign 的技術分層；由嚮導依序引導「行銷目標 → 專案」。

### 10.2 頂部列（Top Bar）
- 品牌區：Logo 圖示後顯示文字 `MANGO-PI`；左側收合按鈕使用「側欄」圖示（panel/sidebar），不使用三橫線漢堡圖示。
- **主要導覽（Home、Team、Target、Verify、Assets）不放在最上方 Top Bar**；它們與工作流選單一起放在中間欄自己的頂部 Top Bar（`.center-topbar`）。
- 右上工作區切換器只顯示：
  1. **行銷目標**（必須先建立才可選擇）
  2. **專案名稱**（依目前行銷目標列出；可建立多個）
  3. **＋ 新建**
- `tenant` 不出現在 Top Bar；若工作空間尚未有 tenant，第一次建立行銷目標時自動建立預設工作空間。

### 10.3 中間欄 Top Bar 與工作流選單
- 中間欄（center column）有自己的頂部 Top Bar：第一列是 Home／Team／Target／Verify／Assets 導覽，第二列是工作流選單。
- 最上方 Top Bar 只保留品牌（Logo + MANGO-PI、側欄收合）、右上工作區選擇（行銷目標／專案／＋新建）與系統工具（設定、AI 工作區）；不放頁面導覽。
- 選單顯示目前工作流名稱、關卡數與「查看流程」入口；切換工作流時更新目前工作流並進入 Workflow 頁。

### 10.4 新建嚮導（New Flow）
- Top Bar 的「＋ 新建」進入引導式新建流程：
  1. 選擇既有行銷目標，或建立新的行銷目標（可填名稱、網址、經營模式、年度目標、客戶說明、計畫來源）。
  2. 在選定行銷目標下建立專案：可建立新配置，或從既有專案複製配置後修改名稱／備註再利用。
- 建立成功後自動選取新專案；不需要使用者手動切回 Top Bar 找專案。
- 沒有 tenant 的全新工作空間也必須能由這個流程建立第一個行銷目標。

### 10.5 專案配置與「Team／平台為準」原則（2026-12-25 修正）
- **Team 與平台設定是活的權威來源**：角色 `model_binding`、角色技能與 Pi 底座（Team／Setup／行銷目標覆寫）修改後，**既有專案會直接套用新設定**。專案不凍結建立當下的角色模型或底座快照；舊的測試／開發專案只保留成果與資產（文案、圖片、artifact、assets 血緣），配置對齊目前正確流程。
- `campaign_state.project_config`（v2）保存專案自己的設定：
  - `workflow_id`／`workflow_mode`、`url`、`product_id`、`note`
  - 只有「匯入分享配置」或「每關卡模型覆寫」等明確操作才會寫入 `overrides`
- **執行解析順序（2026-12-25 Phase 0 D10 正式定案；Phase 2 目標）**：
  1. `execute`：專案 `overrides.stage_models[stage]` → 專案 `overrides.role_bindings[role]` → 角色 bot `purpose_overrides.execute` → 角色 bot primary binding。
  2. `review`：專案 `overrides.checker_stage_models[stage]` → 專案 `overrides.role_bindings[checker]` → 角色 bot `purpose_overrides.review` → 角色 bot primary binding。
  3. `chat`／`a2a_summary`：只讀該角色 bot 的 purpose override → primary；不得讀 project／stage／其他 bot 模型。
  4. 專案 role/stage skills 與 Pi 底座 overrides 仍依原規則解析；角色执行 context 與 policy digest 必須納入路由、proposal、task、job 與 usage。
  5. 以上模型 precedence 的專案覆寫、`project_config_digest`、`resolved_model_digest` 必須進 proposal／job／usage／audit；明確 override 存在但無效（或引用了不可用模型）必須 fail closed，不得靜默落到下一層；只有 `null` 表示清除覆寫。
  - **Phase 1 pre-cutover 例外**：實作前舊執行權威仍是既有角色 YAML `model_binding` 與專案設定；bot store 僅 derived read-only projection，不得提前把舊 role YAML 當備份或宣告已切換（見 §9.6）。
- **每關卡模型覆寫**：`overrides.stage_models`（maker）與 `overrides.checker_stage_models`（checker）；未設定時依上述 precedence 跟隨 Team／bot 設定。專案配置畫面可選模型，送 `PUT /api/campaigns/:tenant/:brand/:campId/config` 的 `stage_models`／`checker_stage_models`；`null` 清除覆寫。正式決策 D10 保留這些專案覆寫，不做隱性廢除。
- **工作流定義不凍結**：專案保存 `pipeline_id`，實際關卡讀目前 registry/tenant override；`resumeCampaign`／`getCampaignStatus` 會為新工作流補齊缺少的關卡 state，保留既有 artifacts 與 assets。已開始執行的專案不可直接切換工作流（409 `WORKFLOW_LOCKED`），可複製或匯入成新專案。
- **匯出／匯入分享配置**：
  - `GET /api/campaigns/:tenant/:brand/:campId/config/export` 產出 `mango-pi-project-config` v1 JSON：workflow、project（url/product/note）、目前有效的 harness、roles（模型+技能）、stage skills、stage model overrides。
  - `POST /api/campaigns/import-config` 可跨 tenant／工作空間（同或不同工作空間只要有目標 tenant/brand）用分享 JSON 建立新專案；匯入內容寫入專案的 `overrides` 並記錄 `imported_from`。
  - 專案配置可按「重設為 Team／平台目前設定」清除 `overrides`。
- 既有 v1 `project_config` 的頂層角色／底座欄位不再作為執行依據（自動忽略），以目前 Team／平台設定與 v2 `overrides` 為準。


---

## 十一、AI 助理 Harness Router（核心精髓）

> 2026-12-25 業主定案。AI 助理 Harness Router 是 MANGO-PI 區別於通用 coding-agent harness 的核心模組；不是透過 `AGENTS.md`／全域 skill 目錄掃描讓模型猜測，而是由 server 依明確的工作流、角色、模式、頁面與上下文，決定 AI 助理可使用的 harness、技能、工具與提案能力。
> 詳細架構見 `docs/HARNESS-ROUTER-ARCHITECTURE.md`（從屬規格）；本節為最高原則，兩者衝突以本節為準。

### 11.1 四層責任
1. **Layer 0 — Scope & Policy**
   - 現有 `shared/harness-scope.ts` 擴充，解析 tenant／行銷目標／專案／工作流／stage／role／mode／asset canonical scope；Phase 2 後 route 必須額外帶 `bot_id` 與該 bot 的 canonical role/scope 綁定（Phase 1 先以 derived projection 驗證，不得提前切換權威）。
   - 產生 `scopeKey`、`source_scope`、`write_target`、Layer 0 的 `allowedTools`、`allowedProposalKinds`、`advisoryOnly`。Bot 規則（role/scope 一致、orchestrator singleton、checker 無 mutation、A2A grant、模型能力）是不可由 profile 省略的硬規則；未知／不一致 bot fail closed。
   - 任何 Router profile 或 modifier 只能收窄，不可放大 Layer 0 權限；Layer 2 的 tools/proposals 必須是 Layer 0 上限的子集。
   - Assets canonical scope 必須有明確權限矩陣：read tools（`inspect_asset`、`compare_asset`）、analysis tool（`analyze_visual`）與 asset mutation proposals（`revise_asset`、`regenerate_asset`、`create_asset_variant`、`update_asset_metadata`）分別由 roleIntent／mode／asset／write_target 決定；checker/reviewer/virtual、intel mode、無 write_target、未知或無權 asset 一律不得取得 mutation。
   - `source_scope` 與 `write_target` 必須進入 scopeKey、route fingerprint、pending proposal、TaskPlan 與 durable job；mutation 使用 write_target 的品牌／Pi 規則，若 source 與 target 不同取 source∩target 較嚴規則；改變 write_target 必須使舊 proposal/plan/job stale（`ROUTE_STALE`）。不得用 Top Bar campaign 當隱式寫入目標。
2. **Layer 1 — Explicit Harness Profile Selection**
   - 使用者透過中間欄工作流、左側角色、右側模式與 AI 工作面工作模式選單，明確選擇 `AssistantHarnessProfile`。
   - 預設可自動選 profile；使用者可 pin；pin 是選擇意圖而非授權，失效時回 `PROFILE_NOT_ALLOWED`／`ROUTE_STALE`，不得靜默 fallback。
3. **Layer 2 — Deterministic Context Capability Composition**
   - 依 stage／campaign state／artifact／selected asset version／role kind／model 與 RenderAdapter capability／品牌紅線／effective Pi 底座 gates，以內建純函式規則組合能力。
   - 不可用 LLM 決定權限或工具；deny 優先；只能從 Layer 1 profile 宣告集合中選擇，最後與 Layer 0 取交集。
   - `scope.advisoryOnly` 與 `route.advisoryOnly` 分開；snapshot、prompt、UI、validator 必須全部使用同一最終 route。
4. **Layer 3 — Task Orchestrator**
   - 將使用者自然語言需求轉成嚴格 schema 的線性 `TaskPlan`，只能引用目前已解析 route 允許的工具與提案。
   - 第一版只做 plan preview；實際 mutation 仍逐一走 server proposal/apply；不新增第二條 `/plan/execute` 執行真相。
   - 不得把跨 scope 的 tools／proposals 取聯集；寫入另一個專案或角色必須切換 target scope 重新解析與確認。

### 11.2 Server 唯一權威與可追溯
- 前端只送 canonical scope inputs、`harnessProfileId`／pin 選擇意圖與 client contextKey；route、權限、工具與 plan 驗證一律由 server 重解析。
- Proposal／plan／job 必須綁定 `profile_id`、`profile_revision`、`route_fingerprint`、target asset／version／hash；chat、apply 與每一步執行都重驗最終 route。成功後的純冪等回放才可豁免重跑檢查。
- Tool、ProposalKind、ExecutionStep 分離；每個 tool 必須有 server-side manifest（handler、effects、scope requirements、confirmation、input schema、cost contract）。未知 tool／module／skill 一律 fail closed。
- Route fingerprint 以 canonical serialization 計算，覆蓋 profile/revision、Layer 2 rule versions、effective brand/project config、effective Pi 底座、model/adapter capability、selected asset/version/hash 等會改變結果的事實；Phase 2 後必須加入 `bot_id`、`effective_bot_digest`、`resolved_model_digest`、`project_config_digest`、`role_execution_context_digest`／`policy_digest`（依 proposal §4.1／§9.2 定義）並與舊 fingerprint domain version 分版；不得含隨機值或時間或 display-only metadata。
- Legacy harness v1 mutation 不得保留 client 直接送 proposal 繞過 Router 的路徑；必須關閉、降為唯讀或共用同一 server 守門。

### 11.3 Prompt 與 Responder
- 工具名稱放進 prompt 不會產生工具能力；必須有真正的 server-side tool executor / proposal handler。
- Assistant prompt 只消費最終編譯的 `CompiledPromptModules` + 最終 proposal/tool allowlist；不得與 headless role `active_skills` 隱式 union。
- Prompt 超限時先裁可選模組與 history；安全段、權限清單、輸出 schema 不得截斷，放不下 fail closed。
- Offline／deterministic guard 必須 scope-aware；不可把所有改圖或跨範圍請求一律改寫成 S3 導流。無 capability 時要明確說明不能執行。

### 11.4 Assets 與視覺工作（不是唯讀頁面）
- **Assets + 美術設計** 必須能：看圖、分析、修改、重新生成、建立新版本／新尺寸 variant、比較、正式視覺 QA、保存版本血緣與回溯。
- 原圖永不覆寫；新版本預設為 draft，不繼承 approved／commercial_cleared。Rollback 是從舊版另建新版本。
- 影像輸入只能由前端送 asset id/version，server 驗證歸屬後讀檔建立 image attachment；不得接受 client 的 file_path、base64 或任意 URL。
- 分清三種能力：
  1. Assistant vision（看圖、advisory 分析）
  2. RenderAdapter（text_to_image／image_edit／reference_image／mask；不支援的操作必須拒絕，不得偷換）
  3. Formal QA checker（自己的明確 model_binding + vision；assistant 看圖不算 Gate 通過）
- `revise`（edit 原圖）、`regenerate`（依 generator spec 重生）、`variant`（新尺寸／渠道衍生）語意不可混用。
- 付費生成前必須先落盤 durable job + idempotency key；未 commit 前不成為正式可見版本；取消是 best effort；實際成本、orphan 與 reconcile 必須可稽核。
- Asset 資料模型必須有 logical asset、immutable version、parent lineage、content hash/blob、operation、generator spec、QA report、proposal/task id；同 bytes 可共用 blob 但不可丟失版本 lineage。
- `update_asset_metadata` 只可改白名單標籤／備註／連結，不可改 status、license、commercial_cleared、file_path、hash 或 lineage。

### 11.5 Layer 2 / Registry 契約
- Profile registry 必須有嚴格 schema：`schema_version`、`profile_revision`、`id`、`pages`、`roles`、`modes`、`workflow_ids`、`modules`、`skills`、`tools`、`proposal_kinds`、`prompt_modules`、`constraints`、`layer2_rules`。
- 空陣列語意、未知欄位、無效 profile、缺失引用一律明確定義並 fail closed，不可靜默略過。
- Layer 2 只引用內建 rule ids，不接受 YAML 內程式碼、任意 prompt 或未知 tool。
- 第一版只落地必要 profiles（至少 `general-advisory`、`content-collab`、`config-assistant`、`visual-asset-workspace`、`visual-qa`），其餘延後。

### 11.6 Pi 底座、專案配置與命名
- 現有 `core/runtime/harness-assembler.ts` 是 **Pi 底座能力**；新模組是 **AI 助理 Harness Router**。兩者分開命名與 UI，不共用能力表。
- Pi 底座 effective config（含已選專案的 campaign override）是 AI 助理工具的 hard gate，必須納入 route gate 與 fingerprint。
- `config-assistant` 在 Setup 只協助供應商／模型設定；AI 助理模型仍在右側 composer（SSOT §9.5），不可搬回 Setup。
- 第一版不支援 `source: "project_default"`；如果未來加入專案預設 profile，必須明定與 explicit pin／auto 的優先序及 export/import/reset。

### 11.7 SSOT 同步紀律
- 任何 Harness Router 實作、權限調整、Asset 影像工作、Layer 3 plan、UI route 管理器的變更，必須與本節同步更新；不得只在程式裡長出第二套規則或先做再回填。


### 11.8 Stage 1 實作對應（2026-12-25）
- Layer 0：`shared/harness-scope.ts` 已新增 `allowedTools`、`sourceScope`、`writeTarget`、Assets canonical scope（`assetId`／`roleIntent`／write target 驗證）、`visual-work → collab` 正規化、Asset 權限矩陣與 `scopeKey` 的 source/write target 材料。
- Router Core：`core/runtime/assistant-harness-router.ts` 已實作嚴格 registry loader、profile matching、5 個第一版 profiles（`general-advisory`、`content-collab`、`config-assistant`、`visual-asset-workspace`、`visual-qa`）、內建 Layer 2 rules（`selected_asset_required`、`asset_capability_guard`、`pi_base_gate`、`checker_readonly`）、canonical fingerprint（SHA-256）與 explain/denied/warnings。
- Registry：`registry/harness-router/tools.yaml` 與 `registry/harness-router/profiles/*.yaml`；tool id 與 profile 引用不完整時 fail closed。
- API facts：`ui/api/harness-v2-routes.ts` 可由 `assetId` 解析 tenant 內資產成為 source scope，並由 server 驗證 `writeTarget` 事實；snapshot 帶 `allowed_tools`。
- 已完成安全：`revise_asset`／`regenerate_asset`／`create_asset_variant`／`update_asset_metadata` 於 PR #27–#40 已接上 durable asset job executor、成本上限、QA、版本血緣、operator reconcile／resume 與 pre-call started journal；未確認／未套用／無效 provenance 仍 fail closed，不得假裝成功。
- 測試：`tests/harness-router.test.ts`（Layer 0 Assets matrix、profile 選擇、Layer 2 capability/Pi gate、checker readonly、explicit profile fail closed、fingerprint canonical、property subset checks）；全量 50 files / 407 tests 通過。
- 下一階段：Stage 2 responder/tool executor/prompt/apply binding 與 legacy v1 守門。


### 11.9 Stage 2 實作對應（2026-12-25）
- Route 整合：`GET /api/harness/v2/context` 回傳 `resolved_route`、`available_profiles`；`/chat` 與 `/apply` 每次由 server 以同一 scope + `harnessProfileId` 選擇意圖重新解析 route，不信任前端 route。
- Snapshot 與 prompt 一律使用最終 route：`allowed_tools`／`allowed_proposal_kinds`／`advisory_only`／quick prompts 來自 resolved route；assistant prompt 只消費編譯後的 prompt modules、route skills、tools 與 proposal allowlist，不再隱式 union 角色 `active_skills`。
- Prompt 預算：安全段、route allowlist、硬邊界、輸出 schema 永不截斷；超限先減 history、再移除低優先 optional 模組；仍超限則 fail closed（`PROMPT_BUDGET_EXCEEDED`）。
- Proposal／pending 綁定：proposal 與 pending 保存 `profileId`、`profileRevision`、`routeFingerprint`、`sourceScope`、`writeTarget`；apply 前重解析並比對，route/profile/能力/上下文變更回 `ROUTE_STALE`；成功後純冪等回放才可豁免重跑。
- Server-side tool executor：`core/runtime/assistant-tools.ts` 只執行 route.tools 內的 tool；`inspect_asset`／`compare_asset` 由 server 讀 tenant CatalogDb、不暴露 file_path；`analyze_visual` 在 Stage 4 實作前明確回 `ASSISTANT_TOOL_NOT_IMPLEMENTED`（501），不得假裝看圖。
- Offline guard：`deterministicGuardV2` 已 scope-aware；Assets 明確改圖需求不再被劫持成 S3 導流；只有帶流量歸因證據且非 Assets scope 才做導流防呆。
- Legacy v1：`/api/harness/apply` 不接受 client 自行捏造未由 `/api/harness/chat` 在同一 scope 發出的 proposal kind（409 `LEGACY_PROPOSAL_NOT_ISSUED`）；正式安全保證仍以 v2 Router 為準。
- 測試：`tests/harness-router-stage2.test.ts` 覆蓋 tool executor、route-aware prompt、安全預算 fail closed、context route/available profiles、proposal binding/ROUTE_STALE、legacy guard；全量 51 files / 412 tests 通過。


### 11.10 Stage 3 實作對應：Harness UI 與第一版 Profiles（2026-12-25）
- 右側 AI 工作區新增 route bar：顯示 server 解析的 current profile、來源（自動／已指定）、角色、模式、模組、工具、warnings 與可展開的 proposal／skills／denied／route version 明細；UI 不自行推導權限或能力。
- Profile 選擇只由 server `available_profiles` 提供；可選「自動選擇」或明確 pin 一個相容 profile。Pin 只作為選擇意圖傳 `harnessProfileId`，server 仍每次重解析；pin 失效時顯示錯誤並提供「改用自動選擇」，不 silent fallback。
- 舊狀態隔離：換頁／換角色／換模式／換 asset 時清除舊 pin、attachments 與 loading 中請求；對話 bucket 加上 route tag（profile/revision/source），不共用上一個 route 的 response／proposal。
- Assets 頁納入 Harness scope：左側角色會帶入 `roleIntent`，資產卡可「指定給 AI 助理」帶入 `assetId`；切換 asset 會重新解析 route，route fingerprint 隨 asset/source scope 改變。
- 第一版五個 profiles 保持 registry-driven：`general-advisory`、`content-collab`、`config-assistant`、`visual-asset-workspace`、`visual-qa`；不提供管理員建立／編輯 profile UI。Assets 無 vision 能力時由 Layer 2 移除 `analyze_visual` 並在 route bar 顯示 warning；adapter 操作未落地前不假裝 mutation 能力。
- 測試：`scripts/harness-e2e.ts` 擴充 Playwright 驗收（Home/Team/Verify/Assets；route chip 與 server context 一致、pin／切頁／換 asset 後隔離、Assets 角色＋asset 流程、無 vision warning）；全量 51 files / 412 tests 通過。


### 11.11 Stage 4A 實作對應：Asset Version / Durable Job / RenderAdapter 基礎（2026-12-25）
- 版本模型：`asset_versions` 以 `version_id` 保存 immutable version（server 單調版本號、parent、sha256、file_path、operation、generator/QA spec、proposal/task id、draft 狀態）；`assets` row 仍為 logical asset identity。舊 DB 重開時自動 backfill 既有 assets 成 version 1，`insertAsset` 亦會建立 version 1。新版本預設 `draft`、`commercial_cleared=false`，不繼承原版核准；原版 row 與檔案永不覆寫。
- Blob dedupe：`asset_blobs` 以 sha256 保存內容位址路徑；相同 bytes 可共用 blob，但每次 commit 仍建立自己的 version row 與 parent/lineage。
- Metadata 白名單：`CatalogDb.updateAssetMetadata` 只接受 `human_notes`／`vlm_tags(_json)`；任何 `status`／`license_type`／`commercial_cleared`／`file_path`／`sha256`／`lineage_json` 變更一律 `AssetMetadataError`。
- RenderAdapter 契約：`RenderCapabilities.operations`、`supportsAbortSignal`、`supportsIdempotency`；`RenderRequest` 支援 operation、source image、mask、reference images、signal、idempotencyKey。舊 adapter 未宣告 operations 時視為只有 `text_to_image`；不支援 `image_edit` 時 `revise` 直接拒絕，不偷換成 text-to-image。
- Durable job：`asset_jobs`／`asset_job_events` 保存 idempotency key unique、狀態流 `planned → staged → generating → generated → qa → committed/quarantined/failed/cancelled`、預估／實際成本、成本上限、staging、committed version、QA report、`usage_recorded`。付費呼叫前先落盤 job；`createAssetGenerationJob` 先驗 capability／source version hash／成本估算，未知成本拒絕；`runAssetGenerationJob` 未確認不呼叫 adapter、超上限回 `reconfirmation_required`，重估後重新確認才執行。
- 唯一 staging／commit：adapter 輸出只進 `assets/staging/<jobId>/attempt-*`；QA 非 block/error 才 copy 至 content-addressed blob 並 commit draft version。QA block → quarantined、error → failed，皆不 commit。`recordAssetJobUsage` 以 job 為單位只記一次 usage/成本；`generating` 中斷重試回 `needs_reconcile` 不重呼叫 adapter；`reconcileAssetJob` 可依 staging 恢復或標 orphan；cancel 為 best effort 並嘗試 AbortController。
- Router context 已接上明確配置的 RenderAdapter capabilities（`image_adapter` 有設定才宣告 operations；未設定不假裝生成能力）。
- 測試：`tests/asset-version-jobs.test.ts` 7 tests（migration/backfill、immutable version/lineage、metadata 白名單、capability 拒絕、未確認／成本重確認、原圖不變、QA block/warn/error、blob dedupe、crash retry 不重複扣費、cancel）；全量 52 files / 419 tests 通過。


### 11.12 Stage 2–4A 驗收修正（k3.1-pro REVISE 處置，2026-12-25）
- Legacy v1：`/api/harness/apply` 只能套用 server 曾核發的同一份 canonical 完整 proposal（tenant/brand/camp + payload/role/slug/target 全部一致）；同 kind 竄改一律 409 `LEGACY_PROPOSAL_NOT_ISSUED`。修正 legacy 文案改寫的冒號切分取第一個冒號。
- Durable job 原子性：`commitAssetJobWithVersions` 單一 DB transaction 內只在 job.status='qa' 時建立全部 versions 並轉 committed；QA 中取消不得 commit；同 `task_id + variant_index` 重用既有 version（partial crash 不重複建 lineage）。每次 adapter resolve 後立即同一交易持久化 staging manifest + asset_job_usage + usage_ledger + cost/unknown；輸出驗證失敗仍保存 paid cost/usage；UsageLedgerRow `estimated_usd` nullable + `cost_unknown` flag，UsageSummary 加 `cost_unknown_entries`，未知成本不再偽裝 0。
- Route 重驗：asset job 綁 `profile_id/profile_revision/route_fingerprint/source_scope/write_target`；`runAssetGenerationJob` 必須提供 `refreshRouteBinding` callback（缺少回 `ROUTE_RESOLVER_REQUIRED`，不得退回靜態 snapshot），入口、每個付費呼叫前、QA 前、commit 前都重驗，變更回 `ROUTE_STALE`；只有 terminal committed 純冪等回放可豁免。`createAssetGenerationJob` 比對同一 idempotency key 的 asset/source/operation/prompt/size/adapter/route/proposal，不同回 `IDEMPOTENCY_CONFLICT`；variant provider idempotencyKey 加 variant index。
- Write target：Stage 4A 尚不支援跨 logical asset target；job creation 要求 verified `writeTarget` 必須等於 source asset 的 tenant/brand/campaign，不同直接 `CROSS_TARGET_UNSUPPORTED`，不暗中寫回 source。
- Router：Assets scope 讀 current immutable version（version id/number/sha 進 scope key/fingerprint）；write_target brand 的 effective Pi gate 與 source 取嚴、解析失敗 fail closed；brand digest 納入 brand/gate/design/strategy/product markdown 與 effective config，adapter/model/operations 進 extra facts digest；context/chat response scope 回傳最終 routed scope；registry cache 依檔案 mtime/size 失效。
- Prompt/tools：hard_boundaries 不截斷不截則，超限只移除 optional/history 或 fail closed；真正 provider tool loop（tools → toolCall → server executor → toolResult → final JSON）；inspect_asset 可用 scope assetId 預設並拒絕未知參數；executor 不信任 provider。
- Migration：schema 不再預先建立依賴 `variant_index` 的 index；由 `migrateStage4AColumns` 先補欄位再建 index，c73aae0 舊 DB 可升級。
- 測試：52 files / 429 tests 通過；新增 legacy 竄改、QA 取消、crash version 重用、empty/unknown operation、route stale each step、idempotency conflict、partial variant usage、unknown cost DTO、跨 target 拒絕、舊 schema 升級、prompt 安全段與 provider tool loop 測試。


### 11.13 Stage 4B 實作對應：Assets 影像工作路徑（第一版，2026-12-25）
- 後端 API：`POST /api/harness/v2/assets/plan`（server 重解析 Assets scope/route，檢查 asset current version、write target、adapter capability、估算成本；只回 plan，不呼叫 adapter）、`POST /api/harness/v2/assets/execute`（必須 confirmed=true；建立 durable job、以 refreshRouteBinding 每步重驗 route、跑 QA、commit draft version；未確認不生成、超成本回 reconfirmation_required）、`GET /api/harness/v2/assets/:tenant/:assetId/versions`（版本血緣／目前版本／jobs）、`POST /api/harness/v2/assets/jobs/:jobId/cancel`（best effort）。
- `ApiDeps` 可注入 `assetImageAdapter`／`assetJobQa`（測試用）；正式路徑要求 config 明確設定 `image_adapter`，不把 mock 當正式 fallback。
- Assets UI：選取 asset（美術設計 + collab + 同一 asset write target）後顯示 AI 影像工作面板；操作支援 revise／regenerate／variant；可設寬高、比例、variant 數、成本上限；先「預覽生成計畫」顯示來源版本/hash、adapter 能力、預估成本、取消/idempotency 限制，再按「確認並生成」；結果顯示 job 狀態／QA／converted versions；提供版本血緣列表與兩版本圖像比較。adapter 不支援的操作（例：沒有 image_edit 的 revise）由 server 明確拒絕，不偷換成 text-to-image。
- 右側 Harness route 與 Assets 面板共用同一 asset write target（UI 選 asset 會同步 scope writeTarget），避免 route 顯示唯讀而面板可 mutation 的不一致。
- 測試：`tests/asset-generation-api.test.ts` 覆蓋 plan 不呼叫 adapter、未確認不生成、成本重確認、commit draft version、原圖不變、lineage/versions API、舊 version stale、不支援 operation 拒絕；`scripts/harness-e2e.ts` Playwright 覆蓋 plan preview → 確認生成 → job committed → version lineage/compare UI；全量 53 files / 431 tests 通過。
- 新增 §11.14 `analyze_visual` 真正圖片附件：server 以目前 scope asset 的 current version 讀取 tenant 內圖片（realpath 邊界、MIME allowlist、6MB 上限、sha256 與版本紀錄一致才送出）；回傳 metadata + image attachment 給 responder tool result，provider vision 才能在下一輪真正看圖；不暴露 file_path。hash 不符回 `ASSET_HASH_MISMATCH`，不假裝分析。`harness-responder` 的 provider tool loop 會把 attachments 轉成 image content block。
- 尚未完成（需業主/環境）：隔離真實 provider 影像生成冒煙（不進 CI；需要實際 provider 設定與明確同意）、人工 Before/After UAT；asset chat proposal kinds 仍走專用 Assets 面板流程，未開放 legacy/v2 chat proposal 執行。


### 11.14 `analyze_visual` 圖片附件（2026-12-25）
- 執行條件：route.tools 必須含 `analyze_visual`（Layer2 已依 assistant vision capability 決定）；asset id 必填或取 route scope assetId，且必須與 scope 一致（否則 `ASSET_NOT_IN_SCOPE`）。
- server 只讀 CatalogDb current version 的圖片：tenant realpath 邊界、圖片 MIME allowlist（png/jpeg/webp/gif）、最大 6MB、讀出 bytes 後驗 sha256 等於版本紀錄；不符 fail closed（`ASSET_HASH_MISMATCH`）。
- 回傳 result metadata（asset/version/sha/media_type/width/height/bytes/question，不露 file_path）與 `attachments: [{ mimeType, data(base64) }]`；responder 的 toolResult content 加入 `type: "image"` block 給 provider vision 模型，不會被持久化為一般文字。
- 測試：`tests/harness-router-stage2.test.ts` 覆蓋成功附件、無檔 `ASSET_FILE_MISSING`、竄改 hash 拒絕；`tests/harness-responder.test.ts` 覆蓋 image block 進入下一輪 provider context。


### 11.15 真實 provider 冒煙與人工 UAT（非 CI，待業主執行）
- 冒煙腳本：`scripts/asset-provider-smoke.ts`。預設拒絕；必須 `MANGO_ASSET_SMOKE=1` 且加 `--confirm-paid-call`，並提供 `--config <path>`（可選 `--credentials <path>`）。
- 拒絕 mock：config 未設定 `image_adapter` 或為 mock 時直接失敗；不把 mock 結果當真實 provider。只輸出 adapter 名稱、operations、估算成本、credential source（不印任何金鑰）、輸出檔案 bytes 與 sha256 前綴；輸出寫隔離 temp dir，結束刪除（`MANGO_ASSET_SMOKE_KEEP=1` 可保留）。
- 指令：`MANGO_ASSET_SMOKE=1 npx tsx scripts/asset-provider-smoke.ts --confirm-paid-call --config <config.json> [--credentials <credentials.json>]`。
- 人工 Before/After UAT 清單（需人眼確認）：選 asset → 看目前版本 → 下 instruction revise → 預覽計畫/成本 → 確認生成 → 查看 Before/After 比較、版本血緣與 draft 狀態 → 測試 regenerate、variant 16:9 → 檢查繁體中文文字／手機易讀／紅線告警 → 驗證版本回溯與成本用量；全程不得覆寫原圖。
- 2026-12-25 15:27 UTC 業主明確同意後已執行一次真實冒煙：adapter `image-minimax`、估算成本 USD 0.04、media_units 1、輸出 1 個 PNG（106,798 bytes，sha256 前綴 `3ce7470faeeb`），`ok=true`；金鑰只回報來源 env，未輸出。人工 Before/After UAT 仍待業主。

### 11.16 regenerate 沿用來源 generator spec（2026-12-25）
- `action=regenerate` 未提供 prompt 時，server 讀 current version 的 `generator_spec.prompt`；寬/高/比例未提供時也從 generator_spec fallback。若來源沒有 saved prompt且呼叫端也沒提供，回 400，不猜測、不改用 revise。
- operation 仍是 `regenerate_asset`（render operation `text_to_image`），不會偷換成 `image_edit`；UI regenerate 提示欄改為選填，標示留空沿用來源 spec。
- 測試：`tests/asset-generation-api.test.ts` 覆蓋無 prompt/尺寸時沿用 saved spec 並 commit 新 draft version。

### 11.17 Phase 0：Role Agent Bot 接入 Router（2026-12-25 定案，尚未實作）
- 正式決策表：`docs/ROLE-AGENT-BOT-DECISIONS.md`；完整目標規格：`docs/ROLE-AGENT-BOT-REDESIGN-PROPOSAL.md`（k3.1-pro 第 7 輪 APPROVE；仍未實作）。
- **Bot 是身份，Router 是 policy engine**：Phase 2 後每次 context／chat／apply／a2a／asset job 都必須有 `bot_id`；server 從 bot 推導 canonical role/scope，`BOT_ROLE_SCOPE_MISMATCH` 等硬規則不可由 profile 省略。Router 仍以 Layer 0 ∩ bot 能力上限 ∩ profile template ∩ Layer 2 ∩ Pi base 取交集；不得聯集權限。
- **模型**：每個 bot 的唯一 `ResolvedBotModel` 必須同時供 context／snapshot／Router vision gate／responder／headless／A2A／usage／UI；禁止其他消費者獨立讀全域 `assistant_model`。Phase 1 pre-cutover 仍以舊 role YAML／assistant_model 為唯一寫入權威，bot store 是 derived read-only projection；Phase 2 才切 bot store 唯一權威（D2／D10，§9.6）。
- **Conversation**：固定 scope_kind（tenant/brand/campaign，tenant 非 wildcard）與建立後不可變；prompt history 只由 server 讀取，禁止 client history 合流；legacy history 隔離。A2A summary／handoff 不得全量搬運其他 bot 對話。
- **A2A**：只允許 `dispatch proposal → 人確認（confirmed_digest）→ apply`；v1 不提供公開 `POST /api/a2a/tasks`、claim／message／settle；worker 是 server 內部執行主體；`requires_human_confirm=1` 由 server 強制；orchestrator 無 mutation、不能冒充 recipient、無全域 artifact 讀權；artifact 需 grantor 三主體與明確 immutable grant。recipient 的 bot／route／policy／role context／resolved model／profile id+revision 必須在 dispatch 前固定，8 欄 NOT NULL；每個 side effect 前重驗，權限放大或縮小都 stale/zero side effect。
- **Durable**：chat request、proposal、A2A task、asset job 需 request／confirmation／execution digest、CAS、lease/fence、attempt、call journal、搶占與 crash reconcile；未知成本 NULL，不得寫 0；非終態 job 先 needs_reconcile。
- **分層**：herdr 僅 a2a transport/framework，第一版不接；pi 僅 runtime；bot registry／模型／政策／對話權威在 MANGO-PI server。legacy `/api/harness/v2/*` 只在 Phase 2 前後提供 column-level DTO projection 與 legacy_workspace adapter，證明無 active client 後才退場（D8）。

---

## 十二、角色 Agent Bot（Role Agent Bot）總則（2026-12-25 Phase 0 定案；尚未實作）

> 本節為角色 Agent Bot 重構的最高原則；正式 D1–D12 決策見 `docs/ROLE-AGENT-BOT-DECISIONS.md`，實作細節見 `docs/ROLE-AGENT-BOT-REDESIGN-PROPOSAL.md` 與 `docs/HARNESS-ROUTER-ARCHITECTURE.md`。本節所稱「Phase 2 後」是目標狀態，不得在 Phase 0／Phase 1 宣稱已上線。

### 12.1 產品模型
- **一個角色就是一個 agent bot**；bot 是身份、模型、對話、能力邊界、a2a inbox/outbox 與稽核歸屬的第一級物件。
- 每個角色 bot 有自己的 primary model binding、purpose overrides、prompt／skills、Harness capability policy、server-side conversation、inbox/outbox、usage 與 effective digest。
- Orchestrator 也是 bot，但只負責拆解、分派與彙整；**無 mutation 權限、不得冒充 recipient、無全域 artifact 讀權**。
- Harness Router 仍是 server 唯一 policy／capability engine；profile 是能力模板，不再是 AI 助理身份。使用者在 UI 切換的是角色 bot，右側應顯示實際 bot 名稱、模型、能力與限制；不再以單一全域 `assistant_model` 驅動所有角色。

### 12.2 權威與過渡
- **Phase 1（pre-cutover，唯一寫入權威＝舊）**：舊 role YAML／tenant override 的 `model_binding` 與全域 `assistant_model` 仍是執行權威；bot store 是 derived read-only projection，每次舊寫入後重建並驗證一致；`PUT /api/bots` 對 role model 回 `409 BOT_CUTOVER_REQUIRED`；舊 headless／responder 行為不變；先開放唯讀 bot API、server conversation、usage、audit，不得提前切換權威。
- **Phase 2（cutover 後，唯一寫入權威＝bot store）**：Team／bot 模型寫入只經 bot store；舊 role YAML 只作 migration input／備份；舊 Team／composer／proposal 必須委託同一個 bot store，不得雙寫；舊 API 保留文件化 projection 與讀取標示；bot 缺模型 fail closed，不 fallback、不借用他 bot 模型。
- **Phase 1 必須保留的過渡不變量**：全量測試、typecheck、舊 v2 client 相容；不得把 derived projection 當可寫真相；不得以 feature flag 回讀舊模型冒充新權威；任何 cutover 需 Phase 1 acceptance、drain、非終態 job reconcile 與 reverse recovery。

### 12.3 Conversation 與 A2A
- Conversation 依 `(tenant, bot, scope_kind, brand/campaign)` 固定；建立後不可變，tenant scope 不是 wildcard；history 只由 server 讀取；禁止 client history 與 DB 合流；legacy history 隔離。A2A handoff 不搬運完整對話、不繼承權限、不洩漏其他專案資料。
- A2A 只走「dispatch proposal → 人確認（confirmed_digest）→ apply」；server 強制 `requires_human_confirm=1`；v1 不提供公開 task 建立／claim／message／settle API；worker 只能在 server 內部執行；recipient proposal 與 task 雙向關聯；grantor／sender／recipient 的 scope、route、policy、role context、resolved model、profile id/revision 在 confirm 前固定並於每個 side effect 前重驗。
- Artifact 必須有 typed immutable reference、來源與目標 scope、明確 grant；同 tenant 跨專案預設拒絕；grant 不得以 `visibility` 或 sender 身分偷偷擴權；orchestrator 必須透過 grantor 才能讀取 role artifact。
- `herdr` 只作 a2a 協議／transport 框架，第一版不接；`pi` 或其他 runtime 只是執行層；bot registry／模型／政策／對話／grant 權威在 MANGO-PI server。

### 12.4 安全與交易不變量
- Layer 0 scope 只能收窄不能放大；profile、bot、Layer 2、Pi base 只能取交集；不得跨 scope 聯集工具／提案／記憶／對話。
- 每次 mutation、付費生成、QA、commit 前必須重驗 route／bot digest／model digest／project config digest／role execution context digest／policy digest；變更一律 stale 並要求重新確認；純冪等回放才可重放。
- Chat／proposal／A2A task／asset job 具 request／confirmation／execution digest、CAS、lease/fence、attempt、call journal、對帳與 crash reconcile；未知成本必須 NULL，不得寫 0；預算 cap 為 best-effort 呼叫前檢查，`max_turns`／task `max_calls` 為 CAS hard 上限；D11。
- 失敗路徑不得留下未授權資料、半寫 projection、重複扣費或重複 mutation；non-terminal job 先標 needs_reconcile，恢復前不得自動重呼叫 provider。
- 所有 route、proposal、job、usage、audit 需帶 `bot_id`／actor 歸屬與可追溯 digest；角色 bot 的模型／技能／project overrides 變更不得默默讓既有 proposal/task/job 用新權限完成。
- **本機 UI 信任邊界（2026-12-27 定案 A）**：MANGO-PI UI 預設只允許 loopback（127.0.0.1／localhost／::1）；tenant／actor 是單一 owner 的 scope 標籤，不是多使用者授權邊界；confirm／apply operator 只防誤操作與維持審計一致性。非 loopback 監聽必須 `--allow-remote` 明確 opt-in，且仍不提供登入／tenant membership；若需多人或遠端隔離，必須先另案實作 authenticated principal（方案 B）。

### 12.5 Phase Gate 與決策
- Phase 0：D1–D12 正式拍板、SSOT／架構文件同步（本節）；不修改程式。
- Phase 1：可開始實作；依 Phase 1 pre-cutover（舊權威＋derived read-only projection），先做 registry、唯讀 bot API、server conversation、usage、audit；不得提前切權威。
- Phase 2：cutover 需 D10／D11／D12 已拍板、Phase 1 acceptance、legacy projection／drain／reconcile／reverse recovery；bot store 才成為唯一權威。
- Phase 3：A2A 可獨立開 flag 延後；需 D6／D7／D10、D19–D23、grantor/artifact/waiting_job 驗收；herdr 第一版不接。
- Phase 5：legacy `/api/harness/v2/*` 退場需 D8 active-client 證明、usage 觀察、in-flight migration 與 reverse recovery。

### 12.6 Phase 1 實作對應（pre-cutover，2026-12-25）
- **實作範圍**：Bot Registry／derived read-only projection／`ResolvedBotModel`／bot-id／digest／Phase 1 DB tables＋`migrateBotColumns`／projection hooks（Team role PATCH、`updateTenantRoleModelBinding`、custom `POST /api/roles`、`PUT /api/setup/model-slots`、assistant model proposal）／seed projection CLI／Phase 1 bot API（read-only roster/detail/capabilities/usage/revisions、conversations CRUD＋server-only history chat、model-only workspace/orchestrator 設定）／`recordUsage` 未知成本 NULL。
- **權威仍為舊**：舊 role YAML／tenant override `model_binding` 與全域 `assistant_model` 仍是唯一寫入與執行權威；`registry/bots` 與 tenant projection 是 derived read-only projection；舊 headless／responder／Team／composer 行為不變。Phase 1 沒有切換 Router/responder 到 bot model。
- **Registry**：`registry/bots/*`（13 內建 role bots + `orchestrator` + `workspace-assistant`）；tenant override/projection；`requireBotId()` canonical grammar、percent-decoding 與 injective `safe_dir`；strict binding validator；單一 bot quarantine 與 pending_rebuild。
- **Digest/Resolver**：`effective_bot_digest` 只 hash 安全欄位、保序欄位不排序、真正 set 排序去重；display-only 改變不 stale；`resolved_model_digest`/`project_config_digest`/`role_execution_context_digest`/`policy_digest`；`ResolvedBotModel` available/unavailable；chat/a2a_summary 只讀 bot，execute/review 執行 precedence，但 Phase 1 舊執行路徑尚未切換到它。
- **Projection**：舊寫入成功後同步重建並驗證 projection；多檔備份＋atomic rename＋失敗還原，還原失敗標 `pending_rebuild`；seed 脚本逐 tenant 列舉（role override/custom/assistant_model；orchestrator unconfigured），產 inventory 並比對 before/after effective 模型；不投影專案 stage/role overrides。
- **Conversation/API**：fixed scope（tenant/brand/campaign；tenant 非 wildcard）、scope immutable、server-only history、client 非空 history `400 CLIENT_HISTORY_NOT_ALLOWED`、跨 bot/tenant 404、open/archived/deleted 狀態機、同 request user/tool/assistant 多訊息；Phase 1 不開 A2A endpoint。`PUT /api/bots/:botId` role model 回 409 `BOT_CUTOVER_REQUIRED`；`PUT /api/bots/:botId/model` workspace 只寫舊 `assistant_model` 再投影、orchestrator model-only。
- **Phase 1 尚未實作／Phase 2+**（歷史註記；Phase 1 已實作，Phase 2A/2B/2C 見下方）：Phase 2A bot-aware Router/responder read path 已在下一條以 flag 實作；Phase 2B headless（state-machine/task-runner/video/eval）、Phase 2C cutover、A2A Phase 3、UI Phase 4 尚未實作；custom bot tombstone（§12.9 完整 lifecycle）；`bot_proposals` API/state machine；`recordAssetJobCall` 完整 actor/journal/bot 整合；Phase 1 capabilities final route（於 Phase 2A flag on 才提供）；Phase 1 舊 Team PATCH 仍保留 legacy enabled-model 行為（只在新 bot/role custom 入口做 strict syntax/availability 檢查）。這些不得宣稱已完成。
- **驗證**：`npm run typecheck`、`npm --prefix ui/web run typecheck`、`npm run build`、`npm test`（59 files / 508 tests）、`model-settings-e2e`、`harness-e2e`、`phase3-e2e` 通過；全測試使用 temp tenant/mock，零真實 provider 呼叫。
- **Phase 2A 實作對應（2026-12-26；feature flag `MANGO_BOT_ROUTER`，預設關閉；非 cutover）**：bot-aware Router／responder **read path** 先以 flag 接入，權威仍是 Phase 1 pre-cutover（舊 role YAML／assistant_model；bot store 仍 derived read-only projection）。
  - Flag：`shared/feature-flags.ts`（env `MANGO_BOT_ROUTER=1` 或 `ApiDeps.botRouterEnabled`；未設定＝關閉）。flag off 時 `/api/harness/v2/*`、responder、route、capabilities 行為與舊 DTO 完全保持；不得在 flag off 偷切模型或 route。
  - Bot-aware route：flag on 時 `GET /api/harness/v2/context`（query `botId`）、新 `GET /api/harness/v2/bot/context`（必須明確 `botId`，缺 → 400 `INVALID_BOT_ID`）、`POST /api/harness/v2/chat|apply`（body `botId`）走 bot-aware route；無 `botId` 的 legacy v2 固定映射 `workspace-assistant`（`actor_class=legacy_workspace`）。server 由 bot 推導 canonical role/scope；role bot 與 client `roleIntent`／stage role 不一致、singleton 在 `team/verify/campaign` 或 `role` scope → 409 `BOT_ROLE_SCOPE_MISMATCH`（零 provider）。bot 不存在 404 `BOT_NOT_FOUND`；disabled／quarantine → 409 `BOT_UNAVAILABLE`；chat 模型不可用 → 409（`BOT_MODEL_NOT_CONFIGURED`／`MODEL_DISABLED`），零 provider、不 fallback。
  - Router：`assistant-harness-router.ts` 新增 bot 維度（`profile ⊆ bot.profiles` 與 §5.3 六條無條件規則固定順序／deny 優先；`explain[]` 留 rule_id 與 input_digest）。flag on 的 fingerprint domain 為 `bot-harness-route-v1`，內含 `bot_id`、`effective_bot_digest`、`resolved_model_digest.{chat,execute,review,a2a_summary}`、`project_config_digest`、`role_execution_context_digest`、`policy_digest`、`profile_id/revision`、`capabilities_digest`；對外 DTO 仍 `scopeVersion:2` 與舊 `scopeKey`（內部 `internal_scope_key` v3 另存），舊 client 不因 domain 升級 400。
  - Responder／chat：flag on 時以同一個 `ResolvedBotModel(..., "chat")` 供 snapshot（`assistant_model` additive `bot_id`／`resolved_model_digest`）、vision gate、prompt 模型顯示、route fingerprint 與 `usage_ledger`（`bot_id`／`actor_type`／digests／`purpose=chat`，未知成本 NULL）使用。credential 未就緒時 chat 據實降級 `offline_rules`（零 provider、無工具、無 proposal、無付費、不寫 usage）；不讀全域 `assistant_model`。provider 已回報的 `usage.cost.total`（含多輪 tool call 與例外路徑）不得降級成 unknown；任一完成回應缺 usage、或 provider 呼叫 throw（無法證明未送出）一律把聚合成本標為 unknown（先前已知回合僅保留 token／金額明細，不輸出 `estimated_usd`）；有明確 usage 的 `errorMessage` 保留已知成本；任一必要回合成本未知才寫 NULL。
  - Fresh review P1 修正（2026-12-26）：workspace-assistant 每次解析前以舊權威 `assistant_model` 驗證 derived projection（漂移／pending rebuild → 409 `BOT_UNAVAILABLE`，detail `WORKSPACE_PROJECTION_DRIFT`／`PROJECTION_PENDING_REBUILD`，重 seed 才恢復）；legacy_workspace 在 role scope 納入 scope role bot 的 execute/review 與 project digest 進 route fingerprint；unavailable（`MODEL_DISABLED`／`CREDENTIAL_NOT_READY`）保留名義 binding 顯示投影＋warning（實際執行仍 fail closed）；role profile／overlay／skill 缺失或損壞一律 fail closed（不再吞成 null）；`bot.profiles` 順序即 Layer 1 auto 選序與 `available_profiles` 順序；explicit singleton（workspace-assistant／orchestrator）只允許 `home`／`workflow`／`setup`（其餘頁面一律 409 `BOT_ROLE_SCOPE_MISMATCH`，legacy_workspace 例外保留）；`bot_budget_guard` 以唯讀 SQLite 讀 `usage_ledger`，歸屬口徑與 `summarizeBotUsage()` 一致（`bot_id = ? OR (bot_id IS NULL AND role_id = projection)`；role bot→`role_ref`、workspace-assistant／orchestrator→同名），當日 unknown 成本或 DB 故障一律保守封鎖付費提案（不得回 `budget_ok`）。
  - Capabilities：`GET /api/bots/:botId/capabilities` flag on 回 `source:"final_route"`（`allowed_tools`／`allowed_proposal_kinds`／`advisory_only`／`final_route`／`models`／`bot`）；flag off 維持 Phase 1 declared-only。
  - **Phase 2B 實作對應（2026-12-26；同在 `MANGO_BOT_ROUTER` flag 下，預設關閉；非 cutover）**：`core/runtime/bot-headless.ts` 提供唯一 headless role model resolver（先驗 role projection drift/pending fail closed → D10 precedence）；flag on 時 `state-machine.ts`（maker/checker、S4 revise、S5 VLM review）、`task-runner.ts`（task role execute 與 checker review 分開，checker 不得沿用 maker）、`video-pipeline.ts`、`visual-production.ts`、`eval-runner.ts` 全部走 bot resolver；`run-manager.ts`/`ui/server.ts`/`cli.ts` 注入 flag 與 provider-center 設定。usage/trace 帶 `bot_id`／purpose／model_source／effective/resolved/project/role_execution_context/policy digests，未知成本保持 NULL；virtual/deterministic executor（如 asset-indexer）維持 executor 行為；flag off 完全維持舊路徑。**尚未做 Phase 2C cutover**：舊 role YAML／assistant_model 仍唯一寫入權威、projection 仍寫、Team/composer 未切 bot store、禁止 flag 的 cutover 後邏輯未做。
  - **明確未含（Phase 2C／3／4）**：cutover／bot store 唯一權威、A2A、UI、`bot_proposals`/durable proposal 狀態機、cutover 後禁止 flag 的邏輯。flag 關閉僅作 cutover 前回滾手段。
- **Phase 2C 實作對應（2026-12-26；cutover 協定＋cutover 後單一權威；預設仍 pre-cutover；**2026-12-26 已對真實 tenant `self-portfolio` 執行 cutover**；reverse 未執行）**：
  - **Cutover 狀態與 gate**：`core/runtime/bot-cutover-state.ts`。狀態檔 `<tenantsRoot>/.bot-cutover/state.json`：不存在＝pre-cutover（預設不變；舊 role YAML／assistant_model 仍是執行權威、flag off 仍是合法回滾路徑）；存在且合法＝cutover 後（`authority:"bot_store"`、`legacy_authority:"readonly_backup"`、`cutover_epoch`、`backup_dir`、`manifest_sha256`、`decisions` gate D10/D11/D12）；存在但損壞＝fail closed（唯讀層不得退回舊權威）。`isBotRouterActiveForDeps`／`isHeadlessBotAuthorityActive`＝flag 開啟 **或** 已 cutover。
  - **協定／腳本**：`core/runtime/bot-cutover.ts` 與 `scripts/bot-cutover.ts`（`status`／`check`／`backup`／`drain`／`apply`／`reverse`；破壞性操作需 `--confirm-cutover`／`--confirm-reverse` **且** `MANGO_BOT_CUTOVER_CONFIRM=1`，否則只做唯讀／拒絕；不猜測路徑，必須給 `--tenants-root`／`--registry-dir`）。
    - `checkBotCutoverReadiness`（唯讀 SQLite、零副作用）：`PROJECTION_DRIFT`／`BOT_QUARANTINED`／`PROJECTION_PENDING_REBUILD`／`INVENTORY_MISSING`／`INVENTORY_INCOMPLETE`／`WORKSPACE_ASSISTANT_MODEL_DISABLED`（供應商中心未啟用 assistant 模型；cutover 後會變 `MODEL_DISABLED`）／`PROVIDER_CENTER_UNAVAILABLE`／`IN_FLIGHT_ASSET_JOBS`（planned/staged/generating/generated/qa）／`PENDING_LEGACY_PROPOSALS`／`BACKUP_VERIFY_FAILED`／`DECISION_GATE_NOT_SATISFIED` → fail closed。
    - 備份（`createBotCutoverBackup`／`verifyBotCutoverBackup`）：registry role base profile、registry bots base `bot.yaml`、每 tenant `overrides/roles/**`＋`overrides/bots/**`＋`tenant.yaml`、以及解析後的 `assistant_model` binding；**不含 credentials**（疑似憑證檔／憑證內容一律拒絕 `BACKUP_CONTAINS_SECRET`）；寫 `manifest.json`（逐檔 sha256），讀回驗 hash。
    - `drainBotCutoverInFlightJobs`：所有非終態 asset job（planned/staged/generated/qa，含 generating）→ `needs_reconcile`（記 `reconcile_from_status`、`error_code=CUTOVER_NEEDS_RECONCILE`）；終態（committed/quarantined/failed/cancelled）不變；冪等可重入。
    - `applyBotCutover`：必須 `confirm=true`；前置檢查（零副作用）→ 備份＋驗證 →（可選 `drain` 後重檢）→ 寫 state（marker + 新 epoch）→ 讀回驗證 → 稽核（`.bot-cutover/audit.jsonl` ＋ 每 tenant `bot_audit_log` `bot_cutover_applied`）。
    - `reverseBotCutover`：必須 `confirm=true`；cutover active 才可；in-flight 付費 job（含 `needs_reconcile`）阻擋 `REVERSE_BLOCKED_IN_FLIGHT_JOBS`；寫 `reversing.json` 停寫（寫入面 409 `BOT_CUTOVER_REVERSING`）→ 驗備份 → 還原檔案並逐檔驗 sha → 還原 `assistant_model` → 移除 state → 稽核 `bot_cutover_reversed`。不得自動回滾或以 flag off 偷回舊模型。
  - **Cutover 後單一可寫／可讀權威**：`core/runtime/bot-store-writes.ts`（tenant `bot.override.yaml` 單一寫入口；樂觀鎖＝override 檔 sha256；嚴格 binding 驗證＋loader 驗證＋atomic rename＋讀回驗證失敗還原）；`writeBaseBotStoreModel` 供 engine-scope base bot。Team PATCH role model、`update_role_model_binding`／`update_assistant_model` 舊 proposal、`/api/bots/:botId/model`、`/api/bots/:botId`（role bot 可寫，樂觀鎖；其他欄位仍 403 `BOT_NOT_OVERRIDABLE`；singleton 仍 403）、`/api/setup/model-slots` 的 `assistant_model`（寫所有 tenant 的 workspace-assistant）全部委託 bot store，**不雙寫**舊 role YAML／config。cutover 後舊投影／seed／restore／delete 交易一律拒絕（需顯式反向遷移）；`verifyRoleBotProjection`／`verifyWorkspaceAssistantProjection` 不再以舊權威比對 drift；loader 不再以 role profile 當 drift 基準；custom role 建立在 cutover 後把 binding 寫 bot store（role profile 不含 model_binding）。讀取面：cutover 後 `MANGO_BOT_ROUTER=0` 不讀舊 `assistant_model`／role YAML（H3）；legacy `/api/harness/v2/*` 仍讀 bot store、`scopeVersion:2` 與舊欄位保留，additive 標 `authority_source:"bot_store"`（pre-cutover 為 `legacy_authority`）；Team 角色列表／`readTenantRoleModelState` 讀 bot store 並標 `model_binding_source:"bot_store"`；缺 bot binding → 舊 API 也 fail closed；`GET /api/bots/:botId` 的 `projection` 為 `bot_store`。
  - **舊 pending／proposal cutoff（§12.3）**：pending proposal 記錄核發時 cutover epoch；cutover 後舊 epoch／找不到的舊 proposal 一律 409 **`LEGACY_CUTOFF`**（不是 `PROPOSAL_NOT_FOUND`）；cutover 後前端改走 bot-aware 路徑核發新提案。
  - **In-flight asset jobs（§12.3、H5–H7）**：`AssetJobStatus` 新增 `needs_reconcile` 與 `reconcile_from_status`（`migrateStage4AColumns` 先加欄再建 index）；`runAssetGenerationJob` 對 `needs_reconcile` 只回報、不呼叫 adapter／不 QA／不 commit；`resumeAssetJobAfterCutoverReconcile` 是人工恢復唯一入口：必須 `confirmed=true`、當前 route binding（含 fingerprint domain／digest）與 job 原綁定相同（不同 → `ROUTE_STALE`，須另建 job／新 idempotency key）、generating 中斷（付費未知）→ `NEEDS_MANUAL_STAGING_RECONCILE`、成本重估超限 → `RECONFIRMATION_REQUIRED`；恢復後仍由 `runAssetGenerationJob` 每步重驗 route。`cancelAssetJob` 可由 needs_reconcile 取消。
  - **Phase 2C fresh-review P0/P1 修正（2026-12-26，第二輪）**：
    - **P0-1 drain 立刻停止付費**：新增 deployment-wide **preparing／cutoff marker**（`.bot-cutover/preparing.json`，含新 `cutover_epoch`）；cutoff 後停止核發新提案、停全部 bot store／Team／model-slots／orchestrator 寫入、停 asset job 建立；`drainBotCutoverInFlightJobs` 在單一 `BEGIN IMMEDIATE` 交易內 SELECT＋UPDATE（`fence_token+1`、`reconcile_from_status`），先 DB 標記再 abort 同 process active controllers；`runAssetGenerationJob` 每個 variant 付費前先檢查 cutover gate／job 狀態／fence，並以 `claimAssetJobGenerationStep`（`UPDATE ... WHERE status='generating' AND fence_token=?`）CAS；adapter 回傳後立即重讀狀態，非 `generating`（含被 drain）即停，不再呼叫下一個 variant；QA 前／QA evaluator 前／QA 完成後（status 或 fence 變即停）／prepare blob 前／commit 前全部重驗。`createAssetGenerationJob`／`resumeAssetJobAfterCutoverReconcile` 在 frozen 回 409 `CUTOVER_FROZEN`、state 損壞回 `BOT_CUTOVER_STATE_INVALID`。
    - **P0-2 readiness fail closed＋實際 cutoff/recheck**：`scanAssetJobStatuses` 改回 discriminated result；catalog.db 打不開／非 SQLite／缺 `asset_jobs` 表缺欄／locked／權限錯誤 → `ASSET_JOB_SCAN_FAILED`（不當空集合；唯讀不改 DB bytes）。新增 **durable legacy pending registry**（`.bot-cutover/legacy-pending/<proposalId>.json`，核發時寫入、apply 成功移除）供 check／CLI／其他 process 實際讀取（不再只手填）。流程改為 `cutoff`（`cutoffLegacyProposalsForCutover`：寫 preparing marker 新 epoch＋封存 pending registry 至 `.bot-cutover/legacy-pending-cutoff/`）→ `check` →（`drain`）→ `apply`；`applyBotCutover` 必須已有 preparing marker（否則 `CUTOVER_PREPARING_REQUIRED`），check／drain 後 recheck／備份後 recheck 全部檢查結果且帶同一組條件（含 pending registry＋backup manifest 驗證）；任一階段插入新 job／pending → `CUTOVER_PRECONDITION_FAILED`、零 state；preparing／reversing 期間 apply／chat 提案一律 `CUTOVER_FROZEN`（舊 epoch pending 仍回 409 `LEGACY_CUTOFF`）。
    - **P1-1 state 損壞 fail closed**：`resolveBotAuthorityMode` 三態（`pre_cutover`／`cutover_valid`／`invalid`；`.bot-cutover` 或 state 為 symlink、JSON/schema/epoch 缺漏皆 invalid）；invalid 時 harness v2／bot API／Team／model-slots 回 409 `BOT_CUTOVER_STATE_INVALID`，`resolveBotModel` 回 unavailable（detail `BOT_CUTOVER_STATE_INVALID`），headless resolver throw `BOT_CUTOVER_STATE_INVALID`；CLI status 安全顯示 invalid。
    - **P1-2 engine-scope**：base bot 寫入改在取得 lock 後驗 expected SHA，`loadBotEntry` 新增明確 `cutoverActive` option（`baseOnly` base writer 傳 true），cutover 後不再以舊 role YAML 作 drift 基準；engine role summary 從 base bot store 投影（`model_binding_source:"bot_store"`）；engine PATCH 傳 expected SHA（錯誤 409）。
    - **P1-3 寫入面**：Team `disabled` 在 cutover 後同步寫 bot store `status`（寫後驗證，不再假成功；重新啟用同步）；`PUT /api/bots/:botId` 對任何非白名單欄位（含與 model 混合的 capabilities/status）整體 403 `BOT_NOT_OVERRIDABLE` 零寫入；enabled-model 驗證集中於 `writeTenantBotStoreModel`／`writeBaseBotStoreModel`／batch（`providerSnapshot` policy → 409 `MODEL_DISABLED`），舊 proposal 執行時也重驗；樂觀鎖改為跨 process 原子：lockfile（`O_CREAT|O_EXCL`，stale 30s）取得鎖後重讀重算 SHA 再寫，失敗還原（兩個 process 同 SHA 只有一個成功）。
    - **P1-4 model-slots**：cutover 後 `assistant_model` 改走 `writeTenantBotStoreModelBatch`（先全數 plan 驗證 → 全鎖 → 重讀驗 expected SHA → 全寫 → 全驗；任何失敗還原全部）；支援 `expected_bot_shas: {tenant: sha256}`；non-assistant slots 先寫、bot batch 失敗時以原 config bytes rollback；回應加 `legacy_readonly_snapshot:true`（不把 config snapshot 當現值）；orchestrator／base／asset job／proposal 全部受 preparing／reversing 停寫（`writeOrchestratorModelOverride`、`writeBaseBotStoreModel`、projection 交易、asset gate、harness 均檢 `isBotCutoverWriteFrozen`）。
    - **P1-5 reverse**：必須先寫 `reversing.json` 才重掃 in-flight 付費 job（含 `needs_reconcile`；scan 失敗亦阻擋）；新增 divergence inventory（changed／removed／new_files／new_tenants）——預設 409 `REVERSE_DIVERGED`（fail closed、不覆蓋）；只有明確 `discardCutoverChanges:true` 才還原備份（新 custom role 的 bot-only `model_binding` 遷移回 role profile、移除 new derived bot override，reverse 後在 pre-cutover 重跑 projection seed 並回報 `post_reverse_seed`）；restore 前完整預驗路徑／symlink、還原失敗 rollback 已寫檔；稽核在移除 state 前寫入（audit 失敗 → `CUTOVER_AUDIT_FAILED`、state 保留）；`reverse-journal.json` 記錄階段。
    - **P1-6 backup/restore**：authority 走訪遇 symlink（檔／目錄）→ `BACKUP_SYMLINK_NOT_ALLOWED`；realpath containment；config 無法解析／assistant_model 無效 → `BACKUP_CONFIG_INVALID`；`cutover_id` grammar 限制；先在 `.tmp-*` 完整寫入＋strict 自我驗證再 atomic rename（失敗清 temp，零 partial backup）；manifest strict schema（未知欄位／重複／非 canonical rel／absolute／`..`／symlink／sha／bytes／tenant 對齊）；還原目的地為 symlink → `REVERSE_PATH_UNSAFE`、零覆寫；state／preparing／reversing 檔案／目錄 symlink 檢查、目錄 0700 檔 0600。
  - **測試**：`tests/bot-phase2c-cutover.test.ts`（23 tests）＋`tests/bot-phase2c-cutover-hardening.test.ts`（46 tests：每個 P0/P1 反例＋v2 跨 process 序列化／I/O fail closed／reverse 全補償／model-slots 補償＋v3 audit 交易／可重入 finalization／精確 row id undo＋H9 多 process／多 app cutoff→drain；含 3-variant drain race、QA drain、preparing 全域停寫、corrupt/locked/缺欄 DB、各階段注入 job/pending、兩個 process pending registry、state 損壞與 symlink、engine PATCH、Team disabled、混合未知欄位、proposal disabled model、跨 process 樂觀鎖 worker、model-slots 第 N tenant 失敗 rollback、reversing 全域停寫、reverse divergence／新 custom role／新 tenant／audit 失敗／restore 故障 rollback、backup symlink／manifest 竄改／config 無效／fault cleanup、restore symlink 目的地、CLI temp 完整 cutoff→drain→apply→reverse）；此階段測試全部 temp tenants／mock，零真實 provider 呼叫。全量 `npx vitest run` 65 files / 718 tests 通過（當時）；`tsc --noEmit`、`npm run build`、`scripts/bot-cutover.ts` 獨立 strict tsc 皆通過。
  - **Fresh review v2 修正（2026-12-26）**：
    - **P0-1 跨 process 序列化**：新增 `core/runtime/process-lock.ts`（`O_CREAT|O_EXCL` cross-process lockfile；內容含 owner／pid／host／created_at／token；同 host 以 `process.kill(pid,0)` 判定存活，非同 host 用 30 分鐘 lease；同 process path-keyed reentrant）與 `core/runtime/bot-cutover-lock.ts`（deployment lock `<tenantsRoot>/.bot-cutover.lock`，sibling 檔案，pre-cutover 普通寫入不建立 `.bot-cutover` 目錄）。cutoff／drain／backup／apply／reverse、proposal 核發與 apply（precheck→execute）、asset job 建立／生成 claim CAS／QA transition／prepare+commit／resume、bot store 單筆／批次／base 寫入、舊投影交易全部在同一 deployment lock 內序列化；apply 最終 state 以 write-once CAS（同目錄 temp + `fs.linkSync`）寫入，第二個真正 process 依序失敗 `CUTOVER_ALREADY_ACTIVE`，不產生第二份 backup／audit／state。`drain` 直接 API 在 pre-cutover 且無 preparing marker → `CUTOVER_PREPARING_REQUIRED`（不再自動建立 marker）。
    - **P1-1 state I/O fail closed**：`safeLstat` 僅 ENOENT 視為不存在，其餘 I/O error 帶 error；dir/state lstat error、非目錄、非正規檔、symlink 一律 active+invalid；preparing／reversing marker unreadable 也視為凍結；`ensureBotCutoverDir`／清除 marker／list pending 遇 I/O error fail closed（`BOT_CUTOVER_STATE_INVALID`），不得 fail-open 回 `pre_cutover`。
    - **P1-2 reverse 單一補償交易**：遷移新 custom role、manifest restore、new-file 刪除、assistant_model config restore 先 snapshot；cutover `audit.jsonl`、cutover state 先 snapshot 並 push undo；tenant `bot_audit_log` 每成功插入一筆立即以實際 row id 註冊精確 undo（早於下一筆 mutation／讀回驗證）；任一階段（migration／restore／delete-new／config／audit／state remove）故障皆完整還原（含 config、被刪新檔、精確 row id）並解除 reversing；rollback 失敗回 `REVERSE_ROLLBACK_FAILED`（保留 state + reversing fail closed）。post-seed 失敗 throw `REVERSE_POST_SEED_FAILED`（CLI 印 `ok:false`、exit 1，不宣稱成功）；divergence 走訪遇 symlink fail closed `REVERSE_DIVERGENCE_SYMLINK`。
    - **P1-3 model-slots／統一 config resolver**：backup、reverse、model-slots cutover 分支統一使用 `resolveCatalogConfigPath`（`deps.configPath` → `MKT_CONFIG_PATH` → default），backup manifest 的 assistant_model 與 reverse 還原一致；model-slots 整段在 deployment lock 內，bot 批次失敗時原子 rollback config 並驗證 bytes（成功附 `config_rolled_back:true`；rollback 失敗 `MODEL_SLOTS_ROLLBACK_FAILED`）；bot store `restoreRawStrict` rollback 後驗證 bytes／刪除結果，失敗 `BOT_STORE_ROLLBACK_FAILED`（批次 rollback 不完整同）；batch 加 `fault(stage,index)` 測試 hook；舊 bot store lock 改用共用 process-lock 語意。
    - **測試**：`tests/bot-phase2c-cutover-hardening.test.ts` 新增 9 tests（共 35 tests）：兩個真正 CLI process 同時 apply 序列化、state 檔／目錄 chmod 000 fail closed、drain 直接 API 拒絕、reverse 七個故障階段完整補償（migration／restore／delete-new／assistant config／audit／before-state-remove／after-state-remove）、post-seed 失敗、MKT_CONFIG_PATH 統一 resolver（model-slots 補償＋backup/reverse）、batch rollback 與 rollback 失敗 `BOT_STORE_ROLLBACK_FAILED`、divergence symlink fail closed。全部 temp tenants／mock，零真實 provider 呼叫。
  - **Fresh review v3 修正（2026-12-26；per-tenant audit 交易／可重入 finalization）**：
    - **Apply finalization 交易**：`applyBotCutover` 在寫 state 前先 snapshot 並驗證 `audit.jsonl`（失敗零 state）；state 寫入（write-once CAS）後進行 audit（`audit.jsonl`＋逐 tenant `bot_audit_log`＋clear preparing），全部包在交易式 finalization：每成功插入 tenant audit 立即記錄實際 `row_id`；任一階段失敗（tenant1／tenant2 audit insert trigger、audit.jsonl append、preparing clear、其他 I/O）→ 完整撤銷本次 state、還原 `audit.jsonl` bytes、以 row id 精確刪除已插入 tenant audit、還原同 `cutover_epoch` 的 preparing marker，回明確 `CUTOVER_FINALIZATION_FAILED`（`applied:false, rolled_back:true`；不洩漏 raw SQLite error），修正後可重跑 apply。若 rollback 本身不完整（如 state remove 失敗）→ `CUTOVER_FINALIZATION_ROLLBACK_FAILED`（`applied:true, resumable:true`），保留有效 state＋preparing；重跑 apply 偵測同 epoch 並冪等續行 finalization（`cutover_applied` audit 同 cutover_id 不重複；tenant audit 以 action＋detail_json 去重；回傳既有 state／backup、不新增 backup；audit 事件標 `resumed:true`）。
    - **Reverse per-tenant audit undo**：`writeTenantAuditIncremental` 每成功插入一筆立即呼叫 `onInserted`，reverse 交易當下 push 以實際 row id 刪除的 undo（在下一 tenant mutation 前）；第二個 tenant insert 失敗時第一個 tenant 的 reversed row 必被精確刪除（只刪本次 row id，不用 LIKE 掃描）。DB／trigger 錯誤一律包成 `CUTOVER_AUDIT_FAILED`。
    - **其他**：已有有效 cutover state 時 `cutoffLegacyProposalsForCutover` 直接拒絕 `CUTOVER_ALREADY_ACTIVE`（不重新封存 pending／不覆寫 epoch）。
    - **測試**：hardening 新增 10 tests（共 45 tests）覆蓋：apply tenant1／tenant2 audit trigger、audit.jsonl 路徑無效（pre-state）與 append 失敗、preparing clear 前後失敗、apply rollback state remove 失敗與續行 finalization、reverse tenant1／tenant2 audit trigger（精確 row id undo）、有效 state 時 cutoff 拒絕。
  - **真實 cutover 前 gates（2026-12-26 v4 後補）**：
    - **H1 全頁舊 v2 DTO fixture**：`tests/fixtures/legacy-v2-full-page-dto.json`（home／team／target／workflow／verify／campaign／assets／setup without tenant）＋`tests/bot-phase2c-h1-legacy-dto.test.ts` 逐頁驗證 cutover 前後舊必填欄位（`scopeVersion:2`、`HarnessScopeV2`、`assistant_model`、`role_execution_model`、`assistant_warnings`／`model_warnings`、`locked_truths`、`hard_boundaries`、`active_skills`、allowed tools/kinds/actions、quick_prompts…）逐欄存在／型別正確；移除 additive（top-level `bot`／`internal_scope_key`、assistant_model／role_execution_model digests／authority_source、resolved_route `fingerprint_domain`／`bot_digests`／derived `fingerprint`／`route_id`）後舊 payload 完全一致；flag on legacy_workspace 能力矩陣與顯示不退化。tenant-less setup 在 bot-aware 路徑無 tenant bot store 可解析 → 仍回 200 legacy DTO，`assistant_model.configured=false` + 非空 warnings（不讀舊模型；chat/apply 仍 fail closed）。
    - **H9 多 process／多 app cutoff→drain**：`tests/bot-phase2c-cutover-hardening.test.ts` 新增 test：兩個獨立 app 實例共用 tenantsRoot/state＋真正獨立 CLI process 執行 cutoff／drain／apply；cutoff 後舊路徑 chat／apply（含舊 pending 與缺失 proposal）一律 409 `LEGACY_CUTOFF`（responder 零呼叫、pending registry 0）；page context 仍 200 且 legacy authority 欄位完整；preparing 期間 asset job 零 adapter 呼叫；drain 後非終態 job `needs_reconcile`（`reconcile_from_status` 保留）；apply 後 state valid／preparing cleared／`cutover_applied` 恰一筆；cutover 後舊 pending 仍 `LEGACY_CUTOFF`，app A/B page contextKey／bot digest／模型一致；舊 role YAML 不變。舊路徑 `POST /api/harness/v2/chat` 在 preparing cutoff 期間一律 409 `LEGACY_CUTOFF`（detail `authority_mode:"preparing"`）；preparing 期間 legacy apply 缺失 proposal 也回 `LEGACY_CUTOFF`（cutover 後 reversing 仍 `CUTOVER_FROZEN`）。
    - **正式 typecheck 納入 CLI**：`tsconfig.json` include 加入 `scripts/bot-cutover.ts`（不掃其他既有有錯 scripts，不影響 tsconfig.build／build）。
    - **操作手冊**：`docs/ROLE-AGENT-BOT-CUTOVER-RUNBOOK.md`（唯讀 preflight、staging/temp rehearsal、cutoff/drain/apply、驗證清單、reverse 條件與指令、operator/approval gates、禁止 flag off 回讀舊模型、audit／備份位置、停止條件）。
    - **測試**：新增 `tests/bot-phase2c-h1-legacy-dto.test.ts`（1 test）、H9 test（hardening 46 tests）與 workspace-assistant 模型啟用 gate test（hardening 47 tests）；全量 `npx vitest run` 65 files / 719 tests 通過。
  - **真實執行後模型可用性修正（2026-12-26）**：cutover 後驗證發現 workspace-assistant 因 `mkt.config.local.yaml` 無 provider center `providers` 設定（legacy assistant_model 不檢查 enabled 清單）回 `MODEL_DISABLED`；已以供應商中心 API 啟用 `minimax-cn/MiniMax-M2.7`、`openai/gpt-4.1`、`deepseek/deepseek-v4-flash`，並在 `checkBotCutoverReadiness` 新增 `WORKSPACE_ASSISTANT_MODEL_DISABLED`／`PROVIDER_CENTER_UNAVAILABLE` gate 與測試。其他角色 bot 仍指向未配置的 anthropic/google（無憑證），屬既存配置缺口。
- **明確未做／風險**：**2026-12-26 已對真實 tenant `self-portfolio` 執行 cutover（cutover_id `cutover_2026-12-26t16-42-04-787z_bfbe69c5`）；尚未執行 reverse；其他 tenant 未執行；測試仍全為 temp/mock**（real preflight 已綠、H1/H9/CLI typecheck/runbook gates 已完成；真實 reverse 仍需 fresh reviewer 與業主批准）；A2A Phase 3、UI Phase 4（per-bot UI）、hard cost cap、`bot_proposals` durable 狀態機、legacy v2 退場（D8）均未做；cutover 後 `PUT /api/setup/model-slots` 回應的 provider-center `snapshot.assistant_model` 仍由 config 投影（已標 `legacy_readonly_snapshot:true`，執行不使用）；cutover 後 Team `scope=engine` 的非模型欄位仍寫舊 base profile（模型走 base bot store）；`scripts/bot-cutover.ts` 已納入 `tsconfig.json` include（正式 typecheck；不影響 build）；multi-process drain 以共用 DB status/fence CAS 與 preparing marker 設計，測試以同 process 注入 drain 與跨 process 樂觀鎖 worker 覆蓋，尚未在真實多主機／多 worker 演練。
