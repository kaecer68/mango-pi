# M6 場景痛點與損失張力說服引擎規格書（M6-PERSUASION-ENGINE-BRIEF）

> 本文件供工程實作 pane 執行使用。
> **嚴格零污染原則**：本公開 Repo 內任何新增／修改檔案（Skill、Schema、Overlay、Pipeline、程式碼、測試、文件與報告），嚴禁出現任何私有客戶名稱、私有站點網域、或非通用產品術語。所有測試與範例一律使用中性示範品牌 `nordic-roast` 與 `demo-tenant`。
> **流程限制**：禁止 `git commit`、禁止 `git push`、禁止呼叫真實付費 LLM API。

---

## 核心目標

把系統從「只會把產品講清楚（60 分說明書）」升級為 **「有場景觸感、講得出不解決的真實代價、能依四維賣法切換敘事、且由程式硬門檻強制把關」** 的專業行銷說服引擎。

---

## 模組 1：掛載與內建 `marketing-psychology` 技能

1. **`core/runtime/skill-composer.ts`**：
   - 在 `CORE_SKILL_WHITELIST` 加入 `"marketing-psychology"`。
2. **新增內建中性技能 `registry/skills/marketing-psychology/SKILL.md`**：
   - Frontmatter：`name: marketing-psychology`、`description: ...`。
   - 品牌中立、Headless 相容（禁止反問用戶、不覆蓋工具輸出契約）。
   - 核心方法論涵蓋：
     - **損失厭惡（Loss Aversion / Cost of Inaction）**：人對「正在流失什麼」的敏感度高於抽象功能好處。
     - **情境觸發（Trigger Scenes）**：從「具體時機 → 現場卡點 → 情緒痛點」建立共鳴，讓平常無感的讀者立刻對號入座。
     - **反差框架（Contrast Framing）**：用「維持現狀的代價」對照「低門檻解決後的具體畫面」。
     - **認知負荷與決策門檻**：單篇唯一目的、降低理解與行動摩擦。
     - **明確倫理邊界**：**真實商業代價（Real Stakes / Cost of Inaction，鼓勵）** vs **虛假威脅恐嚇（Fear-Mongering，禁止）**。
3. **新增最小中性 fixture**：`tests/fixtures/skills/marketing-psychology/SKILL.md`。
4. **掛載進 6 個角色 `profile.yaml`**：
   - `registry/roles/pm-product/profile.yaml`
   - `registry/roles/strategist/profile.yaml`
   - `registry/roles/copywriter/profile.yaml`
   - `registry/roles/reviewers/positioning-auditor/profile.yaml`
   - `registry/roles/reviewers/strategy-auditor/profile.yaml`
   - `registry/roles/reviewers/copy-auditor/profile.yaml`
   （以上 6 檔的 `skills:` 皆加入 `marketing-psychology`）
5. **同步掛載進 2 條 pipeline**：
   - `registry/pipelines/full-launch.yaml`
   - `registry/pipelines/quick-campaign.yaml`
   （`S1B_PM_PRODUCT`、`S2_STRATEGY`、`S3_COPY` 的 `skills` 與 `checker_skills` 皆加入 `marketing-psychology`）

---

## 模組 2：向後相容升級 3 份核心契約 Schema

### 2.1 `registry/schemas/positioning.schema.json`
- 保留既有 `required` 不變。
- 新增以下**可選**頂層屬性（維持 `additionalProperties: false`）：
  - `trigger_scenes`（array of objects）：
    ```json
    "trigger_scenes": {
      "type": "array",
      "description": "具體觸發場景（時機 → 現場麻煩 → 情緒痛點）",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["scene_id", "trigger_moment", "friction", "emotional_pain"],
        "properties": {
          "scene_id": { "type": "string", "minLength": 1 },
          "trigger_moment": { "type": "string", "minLength": 1 },
          "friction": { "type": "string", "minLength": 1 },
          "emotional_pain": { "type": "string", "minLength": 1 },
          "evidence_basis": { "type": "string" }
        }
      }
    }
    ```
  - `cost_of_inaction`（array of objects）：
    ```json
    "cost_of_inaction": {
      "type": "array",
      "description": "不解決此問題的真實商業／時間／信任代價",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["loss_type", "what_user_loses", "concrete_consequence", "real_stakes_line"],
        "properties": {
          "loss_type": { "type": "string", "minLength": 1 },
          "what_user_loses": { "type": "string", "minLength": 1 },
          "concrete_consequence": { "type": "string", "minLength": 1 },
          "real_stakes_line": { "type": "string", "minLength": 1 }
        }
      }
    }
    ```
  - `axis_playbook`: `{ "type": ["string", "object"], "description": "說明為何不能只靠功能說明，必須以主副賣法軸搭配情境與損失張力切入" }`

### 2.2 `registry/schemas/campaign_plan.schema.json`
- 保留既有 `required` 不變。
- 在 `post_briefs[].properties` 新增**可選**欄位：
  - `selling_axis`: `{ "type": "string", "enum": ["product_feature", "ideology", "use_case", "pain_anxiety"] }`
  - `stakes_if_ignored`: `{ "type": "string", "minLength": 1, "description": "不解決這件事會白白失去什麼具體代價" }`
  - `emotional_shift`: `{ "type": "string", "minLength": 1, "description": "讀者看前狀態 → 看中刺痛警覺 → 看後行動衝動" }`

### 2.3 `registry/schemas/review_verdict.schema.json`
- 保留既有 `required` 不變。
- 新增**可選**頂層屬性 `persuasion_scorecard`：
  ```json
  "persuasion_scorecard": {
    "type": "object",
    "additionalProperties": false,
    "required": ["clarity", "scene_immersion", "stakes_tension", "action_drive"],
    "properties": {
      "clarity": { "type": "integer", "minimum": 1, "maximum": 5 },
      "scene_immersion": { "type": "integer", "minimum": 1, "maximum": 5 },
      "stakes_tension": { "type": "integer", "minimum": 1, "maximum": 5 },
      "action_drive": { "type": "integer", "minimum": 1, "maximum": 5 },
      "notes": { "type": "string" }
    }
  }
  ```

---

## 模組 3：程式化強制執行 4 軸說服力計分卡硬門檻（`core/gates/checker-gate.ts`）

修改 `core/gates/checker-gate.ts`：
1. 在 `runCheckerGate` 的 `userPrompt` 加上指示：
   - 請審查官務必填寫 `persuasion_scorecard`（`clarity` / `scene_immersion` / `stakes_tension` / `action_drive`，各 1–5 分；**任一軸 `< 4` 必須回傳 `REVISE`**，不得僅因合規沒錯就給 `PASS`）。
2. 在 `runCheckerGate` 解析回傳 `contract` 後，實作程式級硬門檻：
   - 若 `contract?.persuasion_scorecard` 為物件，檢查 4 個維度：`clarity`、`scene_immersion`、`stakes_tension`、`action_drive`。
   - 收集所有分數 `< 4` 的維度（例如 `stakes_tension=3`）。
   - 若有任何維度 `< 4` 且原 `verdict === "PASS"`：
     - **程式強制降級 `verdict = "REVISE"`**；
     - 自動附加一筆 issue：
       ```ts
       {
         severity: "blocker",
         category: "persuasion_scorecard_below_threshold",
         message: `說服力計分卡未達標（任一軸需 >= 4）：${below.join("、")}，已強制降級為 REVISE。`,
         suggestion: "請針對低分維度補強具體觸發場景、不解決的真實代價與行動動機，避免只做功能說明。",
       }
       ```
     - 同步更新回傳的 `contract.verdict = "REVISE"`、`contract.issues = issues`，確保寫入 `artifacts/reviews/*.json` 與回傳物件完全一致！

---

## 模組 4：升級 6 個角色 Overlays 與 2 條 Pipelines

### 統一原則（寫入 S1B / S2 / S3 與 3 位審查官）
明確切開 **「真實損失代價（Real Stakes / Cost of Inaction，鼓勵）」** 與 **「虛假威脅恐嚇（Fear-Mongering，禁止）」**：
- 禁止捏造不存在的災難、假倒數、假名額或誇大威脅；
- 鼓勵如實揭示「不解決這個具體麻煩時，使用者正在白白流失的時間、機會成本、專業信任折損或沉沒成本」——絕不可因過度自我審查而寫成毫無痛感的產品說明書。

### 各檔具體升級
1. **`registry/roles/pm-product/overlay.md`**：
   - 強制產出 `trigger_scenes[]`（至少 3 個具體觸發瞬間：時機、現場摩擦、情緒痛點）、`cost_of_inaction[]`（至少 2 條真實損失與後果）與 `axis_playbook`。
   - 不得只交功能清單充當 `use_case` 或 `pain_anxiety`。
2. **`registry/roles/strategist/overlay.md`**：
   - `post_briefs[]` 必須填入 `selling_axis`、`stakes_if_ignored`、`emotional_shift`，把上游痛點場景與真實損失代價精準分配給每則載體。
3. **`registry/roles/copywriter/overlay.md`**：
   - 新增 **「四維賣法寫作切換器（Axis-Specific Persuasion Formula）」**，明定「把產品講清楚只是 60 分底線，必須有場景觸感與損失代價才算及格」，並分別寫明 4 軸寫法：
     - `product_feature`（已明確想買→規格、低門檻體驗與具體差異）
     - `use_case`（平常無感→第 1 行直接丟進高共鳴現場畫面→放大卡點尷尬→第 2–3 行白話破題品類→用前 vs 用後對比）
     - `pain_anxiety`（功能品「不買好像也沒死」→點出「以為沒事的現狀」→撕開「不解決正在白白失去什麼」的真實代價與落差→給低門檻自救出口）
     - `ideology`（挑戰市場舊習慣／反直覺觀點→建立認同再帶出工具）
4. **`registry/roles/reviewers/positioning-auditor/overlay.md`、`strategy-auditor/overlay.md`、`copy-auditor/overlay.md`**：
   - 強制填寫 `persuasion_scorecard`（4 軸 1–5 分；任一 `< 4` 一律 `REVISE`）。
   - 將「只解釋功能／沒有場景觸感／沒有交代不解決會失去什麼」列為 **Blocker / REVISE**。
   - 同步寫明「真實損失代價 vs 虛假威脅恐嚇」邊界（不要把真實代價誤判為恐嚇而擋回）。
5. **同步更新 `registry/pipelines/full-launch.yaml` 與 `quick-campaign.yaml`** 的 `S1B_PM_PRODUCT`、`S2_STRATEGY`、`S3_COPY` instructions。

---

## 模組 5：分離 Gate 1A 機械重試與 Checker 自動修訂次數（`UAT-006-03`）

修改 `core/engine/state-machine.ts` 的 `executeStage` 主迴圈：
- 將原本混用的單一 `attempt` 上限，拆分為獨立計數：
  - `let gate1aBlocks = 0;`（`const maxGate1aRetries = 2;`）
  - `let checkerRevisions = 0;`（上限 `maxRevisions`）
  - 安全迴圈上限 `const maxTotalAttempts = maxRevisions + maxGate1aRetries + 1;`（仍受 `max_tokens` 與 `max_cost_usd` 嚴格保護）
- **Gate 1A `BLOCK` 分支**：
  - `gate1aBlocks += 1;`
  - 若 `gate1aBlocks <= maxGate1aRetries && attempt < maxTotalAttempts` → `continue;`
  - 否則設 `waiting_gate` 與明確訊息：`Gate 1A 阻擋且已達機械重試上限（${gate1aBlocks} 次），待人工裁決`
- **Checker `REVISE` / 非 `PASS` 分支**：
  - `checkerRevisions += 1;`
  - 若 `checkerRevisions <= maxRevisions && attempt < maxTotalAttempts` → `continue;`
  - 否則設 `waiting_gate` 與明確訊息：`Checker 未通過且已達自動修訂上限（已修訂 ${checkerRevisions} 次），待人工裁決`
- 確保：即使 Gate 1A 前期攔截過 1–2 次，進入 Gate 1B 後 Checker 若回 `REVISE`，Maker 仍擁有完整 `maxRevisions` 次自動修訂機會。

---

## 模組 6：右側 Harness 加入「真人痛點與代價採訪」快捷引導與回填

1. **`ui/web/src/HarnessChatRail.tsx`**：
   - 在 `intel` 模式的 `QUICK_CHIPS` 加入 3 顆中性高價值採訪快捷晶片（保留既有防呆晶片）：
     - `{ label: "真實痛點場景", message: "客戶最常在什麼真實工作或生活瞬間卡住、後悔或白白浪費時間？" }`
     - `{ label: "不解決的代價", message: "還沒用我們之前，客戶因為這個問題實際損失了什麼機會、時間或信任成本？" }`
     - `{ label: "買單觸發句", message: "過去哪一句實話或對比，曾讓客戶當場點頭決定試用？" }`
   - 在 `proposalTitle` 與 `proposalDesc` 支援 `backfill_pain_stakes`（回填痛點場景／不解決的代價至 S1B）。
2. **`ui/api/harness-routes.ts`**：
   - 讓情報分類器辨識「真實痛點場景／痛點瞬間／卡住／浪費時間」與「不解決的代價／損失了什麼／機會成本／信任成本」及「買單觸發句」類訊息，產出 `kind: "backfill_pain_stakes"` 結構化提案（並帶 `field: "trigger_scenes" | "cost_of_inaction" | "top_objections"` 與建議條目）。
   - 在 `apply` 端點支援 `backfill_pain_stakes`：真實寫入 `intel_bank.json`，並同步將條目附加至 `artifacts/02b_positioning.json` 的 `trigger_scenes`、`cost_of_inaction` 或 `top_objections`（若檔案不存在則安全建立／僅寫 `intel_bank.json` 並回傳明確提示）。

---

## 測試與驗收要求

1. **新增 `tests/m6-persuasion-engine.test.ts`**（全用中性 `nordic-roast` / `demo-tenant`，不連外網）：
   - 驗證 `marketing-psychology` 在空 `homeSkillsDir` 下可從 `registry/skills/marketing-psychology/SKILL.md` 載入（`source === "registry"`）。
   - 驗證 `positioning.schema.json`、`campaign_plan.schema.json`、`review_verdict.schema.json` 皆向後相容舊版最小 payload，且接受 M6 新欄位；拒絕非法評分（`stakes_tension: 6` 或 `0`）與缺少必要欄位的 `trigger_scenes` / `cost_of_inaction`。
   - 驗證 `runCheckerGate` 當模型回傳 `verdict: "PASS"` 但 `persuasion_scorecard.stakes_tension === 3` 時，程式強制降級為 `verdict: "REVISE"` 且 `contract.issues` 含 `persuasion_scorecard_below_threshold` blocker。
   - 驗證 `state-machine.ts` 在 Gate 1A 先 BLOCK 1 次、第 2 次通過但 Checker 回 `REVISE` 1 次後，仍能繼續自動修訂直到第 3 次 `PASS`（不被 Gate 1A 吃光 Checker 額度）。
   - 驗證 Harness chat 與 apply 能辨識並將痛點場景與不解決的代價回填至 `intel_bank.json` 與 `artifacts/02b_positioning.json`。
   - 驗證 6 個角色 `profile.yaml`、`overlay.md` 與 2 條 pipeline 皆包含 `marketing-psychology` 與真實代價／四維賣法切換／`persuasion_scorecard` 關鍵條款。
2. **依序執行以下驗收指令（全部必須通過）**：
   ```bash
   npm --prefix ui/web run typecheck && npm --prefix ui/web run build && npm run typecheck && npm run build && npm test && npx tsx scripts/phase3-e2e.ts
   ```
3. **零污染自檢**：確認 `git status --short` 及所有新增／修改檔案無任何私有客戶詞彙。
4. **輸出報告**：寫一份簡短報告至 `/Users/kaecer/workspace-1/mango-pi/M6_REPORT.md`（修改檔案清單、各模組摘要、測試結果）。
5. **嚴禁** `git commit`、`git push`、或呼叫任何真實付費 LLM API。
6. 完成後執行 `hc send t2f 'M6 done'` 回報。
