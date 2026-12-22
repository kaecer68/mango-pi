# MANGO-PI（基於 `pi-agent-core` + `pi-ai`）

**MANGO-PI — Marketing Agent Network for Growth & Operations。**

**Local-First、多客戶獨立隔離、契約驅動（Artifact-Driven DAG）的行銷 Agent 作業系統。**

- **引擎底座：** `@mariozechner/pi-ai` + `@mariozechner/pi-agent-core`（完全脫鉤 `omp` / `pi-coding-agent`）
- **規格正本：** `docs/` 內的完整開發規格書（PRD）與核心憲法 `docs/CONSTITUTION-SSOT.md`
- **資料隔離：** 引擎程式碼 Repo 與客戶資料工作區實體分離；所有客戶專案一律存放於使用者於 Setup 指定的獨立根目錄（`MKT_TENANTS_ROOT`），不與開源引擎混雜。

---

## 快速開始（Quickstart）

```bash
git clone https://github.com/kaecer68/mango-pi.git
cd mango-pi
npm install

# 1. 安裝外部行銷 Skills（正式運行時會從 ~/.agents/skills 讀取方法論）
npx skills add coreyhaines31/marketingskills -g --all

# 2. 若需渲染繁中海報（Hybrid Layout Grammar），安裝 Playwright Chromium
npx playwright-core install chromium

# 3. 選配：若需影音回流元數據解析，請安裝 ffmpeg / ffprobe（macOS: brew install ffmpeg）

# 4. 建立本機環境變數檔
cp .env.example .env   # 填入對應供應商 API key（CLI 會自動載入，不覆蓋已 export 變數）
```

使用內建示範租戶（`./examples/demo-tenant`）立即體驗：

```bash
npm run mkt -- status --tenant demo-tenant --root ./examples
npm run mkt -- gate check --tenant demo-tenant --brand nordic-roast --file ./examples/demo-tenant/brands/nordic-roast/product-marketing.md --root ./examples
npm run mkt -- ui --port 4310 --root ./examples
```

正式管理多個品牌或外部客戶時，建議另建私有資料 Repo（與本引擎 Repo 實體分離），並在 `.env` 設定：

```bash
MKT_TENANTS_ROOT=/path/to/your-private-tenants
```

> 預設模型別名定義於 [mkt.config.yaml](./mkt.config.yaml)（`reasoning-high` / `general-balanced` / `creative-copy` / `fast-json` / `vlm-qa`），本地單價表位於 [pricing.yaml](./pricing.yaml)。
>
> 本地可建立 gitignored 的 `mkt.config.local.yaml` 或設定 `MKT_CONFIG_PATH` 覆寫模型路由（不會改動公開 repo 的 `mkt.config.yaml`）。

---

## 核心架構能力

1. **三種執行模式共用同一套安全與閘門：**
   - **Campaign Pipeline（`S0 → S6`）：** Artifact-Driven DAG，支援 Pro / Lite 模式、`--from <stage> --product <id>` 中途切入＋Immutable Snapshot，以及上游異動自動標記下游 `stale`。
   - **單點任務（Ad-hoc Task）：** `social-batch`、`landing-copy-fix`、`council-review`，直接掛載品牌 context 並強制過 Gate 1A/1B。
   - **週期性維運迴圈（Loops）：** 9 要素強制校驗、Kill Switch（`loops_enabled`）、SQLite `loop_locks` TTL 併發鎖、冪等 `state.json` 與高合規風險強制升級。
2. **純血角色與 4 層 Prompt 優先級契約：**
   - **12 位正式角色：** 執行（7）市場總監（`pm-macro`）、產品經理（`pm-product`）、行銷企劃（`strategist`）、文案設計（`copywriter`）、美術設計（`art-director`）、影音導演（`video-director`）、分發營運專員（`distribution-ops`）；審查（5）定位審查官、企劃審查官、文案審查官、視覺構想審查官、成品品檢官。S0 站點探針為內部確定性相容層（`internal_probe: true`），不列入預設 12 人 UI 名單。
   - Pointer Pattern 雙通道輸出（`write_draft` 長文 `.md` + `submit_contract` 輕量 JSON Manifest），三重硬熔斷（`max_turns` + `max_tokens` + `max_cost_usd`）。
3. **視覺三層分流與影音四步鏈：**
   - 無字插圖直出（繞過 Playwright）／Hybrid 繁中海報（4 結構家族 × 4 變數 Layout Grammar）／`ai_native_poster` 逃生門（連續 2 次 VLM 文字異常自動降級回 Hybrid）。
   - 影音四步鏈：Gate V1（`Script + Story Beats`）→ Gate V2（`Storyboard + Keyframes + VLM QA`）→ Google Flow 導演交付包 → `mkt ingest`（`ffprobe` 回流與 SHA-256 去重）。
4. **外部客戶服務化隔離（Agency-Ready）：**
   - `publish-postiz` 強制要求租戶專屬 `${credential_namespace}_POSTIZ_API_KEY`（禁 fallback 全域金鑰）且只建 Draft。
   - `publish-export-pack` 產出零 CDN 單檔離線 HTML 審批包並攔截未授權商業素材；匯出之 `client_feedback.json` 經 `mkt ingest` 防跨租戶驗證後自動推進關卡。

---

## CLI 指令速查

```bash
# 租戶與品牌
npm run mkt -- tenant init <slug>
npm run mkt -- brand init <brand> --tenant <tenant>
npm run mkt -- status --tenant <tenant>

# Campaign 管線
npm run mkt -- campaign start --tenant <t> --brand <b> --mode lite|pro [--url <url>] [--from S2_STRATEGY --product <id>]
npm run mkt -- campaign status <campId> --tenant <t> --brand <b>
npm run mkt -- campaign resume <campId> --tenant <t> --brand <b>

# 單點任務
npm run mkt -- task run social-batch --tenant <t> --brand <b> [--product <id>] [--param topic=...]

# 品質閘門
npm run mkt -- gate check --tenant <t> --brand <b> --file <path> [--channel threads]
npm run mkt -- gate approve <campId> <stage> --tenant <t> --brand <b>
npm run mkt -- gate revise <campId> <stage> --tenant <t> --brand <b> --note "退回原因"
npm run mkt -- gate force-keep <campId> <stage> --tenant <t> --brand <b> --reason "保留理由"

# 影音四步鏈與回流
npm run mkt -- video start --tenant <t> --brand <b> --campaign <campId>
npm run mkt -- video approve <v1|v2> --tenant <t> --brand <b> --campaign <campId>
npm run mkt -- video resume --tenant <t> --brand <b> --campaign <campId>
npm run mkt -- ingest --tenant <t> [--brand <b>] [--campaign <campId>]

# 資產、帳本與本地審批 UI
npm run mkt -- ui [--port 4310]
npm run mkt -- assets search --tenant <t> [--brand <b>] [--axis <a>] [--ratio <r>] [--status <s>] [--commercial-only]
npm run mkt -- assets rate <assetId> --tenant <t> --score <1-5> [--status approved|rejected] [--note "..."]
npm run mkt -- ledger --tenant <t> [--campaign <campId>]

# 分發與客戶審批包
npm run mkt -- publish postiz-draft --tenant <t> --brand <b> --campaign <campId>
npm run mkt -- publish export-pack --tenant <t> --brand <b> --campaign <campId> [--out <path>]

# 維運迴圈、自我進化與評測
npm run mkt -- loops tick --tenant <t> [--brand <b>] [--loop <loopId>]
npm run mkt -- loops halt --tenant <t>
npm run mkt -- optimize --tenant <t> --brand <b> [--metrics-csv <path>]
npm run mkt -- eval --role <roleId> --eval-file <path>
```

---

## macOS `launchd` 週期排程範本

不需常駐 Daemon；將短生命週期 CLI `mkt loops tick` 交給 `launchd`（`~/Library/LaunchAgents/com.mango-pi.loops.plist`）每週觸發即可（伺服器遷移改用 `systemd timer` / Cron）：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.mango-pi.loops</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/zsh</string>
    <string>-lc</string>
    <string>cd /path/to/mango-pi &amp;&amp; npm run mkt -- loops tick --tenant demo-tenant</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Weekday</key><integer>1</integer>
    <key>Hour</key><integer>9</integer>
    <key>Minute</key><integer>0</integer>
  </dict>
</dict>
</plist>
```

---

## 開發驗證

```bash
npm run typecheck
npm run build
npm test
```

## 擴充指南（免改核心程式碼）

- **新增客戶／品牌：** `mkt tenant init <client>` → `mkt brand init <brand> --tenant <client>`
- **新增專業角色：** 於 `registry/roles/<role>/` 新增 `profile.yaml` + `overlay.md`
- **新增管線／任務／迴圈：** 於 `registry/pipelines/`、`tasks/`、`loops/` 新增宣告式 YAML
- **新增執行器：** 實作 `adapters/base.ts` 的 `RenderAdapter` 並於 `adapters/registry.ts` 註冊
