# M10A：Setup 模型供應商與金鑰管理中心實作計畫

> **狀態**：待派工實作（M10A）  
> **目標**：在既有 `Setup` 頁面的「模型與供應商」分頁中，建立一套基於 `@mariozechner/pi-ai` 與 `@mariozechner/pi-agent-core` 的模型供應商管理中心，讓使用者只需選擇供應商、貼上金鑰、點擊「刷新模型列表」、開關要顯示的模型，並直接綁定至 5 個 LLM 職能槽位與生圖引擎槽位。

> ⚠️ **2026-12-24 覆蓋註記**：本頁原有「全部內建供應商卡片 + 5 全域槽位 + 能力矩陣」介面已被 `docs/CONSTITUTION-SSOT.md` §9.5 的 DSH 式收斂取代：主畫面只顯示已加入供應商、新增供應商目錄／自訂 API、已挑選模型與獨立助理模型；不再於主流程顯示設定檔路徑、sha256、環境變數、全域槽位、完整能力標籤與 HF／Ollama 連結。
>
> ⚠️ **2026-12-23 SSOT 覆蓋註記**：本文原本的「角色只選 5 個全域模型槽位」設計已被 `docs/CONSTITUTION-SSOT.md` §九「模型綁定與路由 SSOT」取代。5 個全域槽位保留作**設定範本／新建角色初始值**，不是角色 runtime 的隱式繼承；每個角色（含 checker/reviewer）必須有自己的明確 `model_binding`；右側 AI 助理另有獨立 `assistant_model`。（2026-12-24 起：能力提示已簡化；HF／Ollama 連結移出主要流程，詳見 §9.5。）

---

## 一、設計依據與借鑑來源

本模組融合兩套開源 `pi` 生態架構的實戰模式（不引入重型依賴，維持 Local-First 單一進程）：

1. **Unified Snapshot + Row-to-Card + 唯寫憑證庫**（借鑑 `deepseek-harness` `dsh-client-ui-settings-models`）：
   - `GET /api/setup/providers` 一次回傳完整快照（內建／自訂供應商清單、憑證就緒狀態與遮罩提示、合併後模型列表與顯示開關、目前槽位綁定、`config_sha256`）。
   - 前端採「收合列 → 展開設定卡（Row-to-Card）」編輯體驗，支援「刷新模型列表」與「恢復預設」。
   - API 金鑰獨立存放於 gitignored 的 `.credentials.yaml`（`0o600` 權限、唯寫設計），任何 API 回應與錯誤訊息絕不回傳明文金鑰。
2. **職能模型槽位路由（Model Roles）**（借鑑 `oh-my-pi`）：
   - 將「供應商與模型目錄」與「角色職能槽位」解耦：`reasoning-high`、`creative-copy`、`balanced`、`fast-cheap`、`vision-qa` 以及生圖槽位（`image_adapter` + `image_model`）。
   - 槽位下拉選單只列出已啟用顯示的模型，並標註能力（文字／推理／視覺／生圖）與金鑰就緒狀態。
3. **直連 `pi` 底座**：
   - 使用 `@mariozechner/pi-ai` 的 `getProviders()`、`getModels(provider)`、`getModel(provider, id)`、`getEnvApiKey(provider)` 作為內建目錄基底。
   - 在 `@mariozechner/pi-agent-core` `createRoleAgent` 掛載 `getApiKey` callback，使 Setup UI 儲存於 `.credentials.yaml` 的金鑰在真實執行時即時生效。

> **範圍邊界**：本階段（M10A）專注於供應商、金鑰、模型列表刷新、顯示開關與職能槽位綁定。可插拔 Harness 裝配（類 Pi Roam Chord）保留至 M10B。  
> **安全與隔離原則**：所有程式碼、文件與測試均維持開源引擎純淨，不夾雜任何特定客戶資料、品牌名稱或私有網址；預設不啟用高失敗率的第三方聚合閘道作為預設供應商，改以直連官方供應商為主。

---

## 二、模組拆解與檔案清單

### 模組 1：內建供應商目錄與唯寫憑證庫

#### 1.1 `.gitignore`
新增兩行：
```gitignore
.credentials.yaml
.model-catalog.cache.json
```

#### 1.2 `core/runtime/credentials-store.ts`（新增）
- 預設憑證路徑：`<defaultMangoPiDir()>/.credentials.yaml`；若設定 `process.env.MKT_CREDENTIALS_PATH` 或函式參數 `credentialsPath` 則優先使用（供單元測試與 E2E 隔離）。
- 檔案格式（YAML）：
  ```yaml
  version: 1
  providers:
    deepseek:
      api_key: "..."
      updated_at: "2026-12-23T11:00:00.000Z"
  ```
- 核心函式：
  - `resolveCredentialsPath(customPath?: string): string`
  - `loadCredentials(customPath?: string): CredentialsFile`（檔案不存在回 `{ version: 1, providers: {} }`）
  - `saveProviderCredential(providerId: string, apiKey: string | null, customPath?: string): void`
    - `apiKey === null` 或空字串視為刪除該供應商的已存金鑰。
    - 使用原子寫入（寫入同目錄暫存檔後 `renameSync`）並強制 `chmodSync(..., 0o600)`。
  - `maskApiKey(apiKey: string): string`
    - 僅保留前 4 碼＋`...`＋後 4 碼（長度 ≤ 10 則只回 `***`），絕不洩漏完整金鑰。
  - `resolveProviderApiKey(providerId: string, options?: { credentialsPath?: string; env?: Record<string, string | undefined>; skipMmxConfig?: boolean }): ResolvedCredential`
    - 解析優先序：
      1. `.credentials.yaml` 中該供應商（針對 `image-minimax` 若自身無金鑰，可再查 `minimax-cn` 與 `minimax`）。
      2. 該供應商對應的環境變數清單（含相容映射：`kimi-coding` 查 `KIMI_API_KEY` → `KIMI_CODE_API_KEY`；`opencode-go` 查 `OPENCODE_API_KEY` → `OPENCODE_GO_API_KEY`；`image-minimax` 依 `region` 查 `MINIMAX_CN_API_KEY` / `MINIMAX_API_KEY`；`image-nanobanana` 查 `GEMINI_API_KEY`）。
      3. 若為 `minimax-cn` 或 `image-minimax`（且未傳入 `skipMmxConfig` 或隔離 `env`），回退讀取 `~/.mmx/config.json` 的 `api_key`。
      4. `@mariozechner/pi-ai` 的 `getEnvApiKey(providerId)`（排除隔離 `env` 時對 `process.env` 的意外讀取）。
    - 回傳 `{ apiKey?: string; source: "credentials" | "env" | "mmx_config" | "none"; envVar?: string; maskedHint?: string }`。
  - **硬安全約束**：任何暴露給 API 的結構只能使用 `toCredentialStatus(resolved)` 轉換，去掉 `apiKey` 明文欄位；所有拋出錯誤訊息必須通過 `sanitizeErrorMessage`。

#### 1.3 `core/runtime/provider-registry.ts`（新增）
定義內建供應商目錄常數與查詢函式：

- **LLM / VLM 內建供應商（`kind: "llm"`）**：
  | `id` | 顯示名稱 | 預設 `api` | 預設 `baseUrl` | 環境變數候選 | 刷新策略 |
  | --- | --- | --- | --- | --- | --- |
  | `deepseek` | DeepSeek | `openai-completions` | `https://api.deepseek.com` | `DEEPSEEK_API_KEY` | OpenAI `/models` |
  | `minimax-cn` | MiniMax（中國站） | `anthropic-messages` | `https://api.minimaxi.com/anthropic` | `MINIMAX_CN_API_KEY` | `pi-ai` 目錄回退 |
  | `minimax` | MiniMax（國際站） | `anthropic-messages` | `https://api.minimax.io/anthropic` | `MINIMAX_API_KEY` | `pi-ai` 目錄回退 |
  | `kimi-coding` | Kimi Coding | `anthropic-messages` | `https://api.kimi.com/coding` | `KIMI_API_KEY`, `KIMI_CODE_API_KEY` | `pi-ai` 目錄回退 |
  | `moonshotai-cn` | Moonshot（中國站） | `openai-completions` | `https://api.moonshot.cn/v1` | `MOONSHOT_API_KEY` | OpenAI `/v1/models` |
  | `opencode-go` | OpenCode Go | `openai-completions` | `https://opencode.ai/zen/go/v1` | `OPENCODE_API_KEY`, `OPENCODE_GO_API_KEY` | OpenAI `/models` |
  | `openai` | OpenAI | `openai-responses` | `https://api.openai.com/v1` | `OPENAI_API_KEY` | OpenAI `/models` |
  | `anthropic` | Anthropic | `anthropic-messages` | `https://api.anthropic.com` | `ANTHROPIC_API_KEY` | Anthropic `/v1/models` |
  | `google` | Google Gemini | `google-generative-ai` | `https://generativelanguage.googleapis.com/v1beta` | `GEMINI_API_KEY`, `GOOGLE_API_KEY` | Google `/models` |
  | `custom-openai` | 自訂 OpenAI 相容端點 | `openai-completions` | `http://127.0.0.1:8080/v1` | `CUSTOM_OPENAI_API_KEY` | OpenAI `/models` |

- **生圖引擎內建供應商（`kind: "image"`）**：
  | `id` | 顯示名稱 | 預設區域 | 內建預設模型 | 環境變數候選 | 備註 |
  | --- | --- | --- | --- | --- | --- |
  | `image-minimax` | MiniMax 生圖 | `cn` | `image-01`, `MiniMax-H3-Image` | `MINIMAX_CN_API_KEY`, `MINIMAX_API_KEY` | 支援 `cn`/`global` 區域切換；未單獨填寫金鑰時自動沿用 `minimax-cn`/`minimax` 憑證 |
  | `image-nanobanana` | Gemini 生圖（NanoBanana） | — | `gemini-2.5-flash-image-preview` | `GEMINI_API_KEY`, `GEMINI_IMAGE_MODEL` | — |
  | `image-comfyui` | ComfyUI 本地生圖 | — | `default-workflow` | `COMFYUI_BASE_URL` | 以 `baseUrl` 設定端點，不強制 API Key |
  | `image-mock` | 測試佔位底圖（Mock） | — | `mock-gradient` | 無 | 僅供管線測試，非真實生圖 |

---

### 模組 2：模型目錄刷新、顯示開關與 Runtime 接線

#### 2.1 `core/runtime/model-catalog.ts`（新增）
- 快取檔路徑：`<defaultMangoPiDir()>/.model-catalog.cache.json`（支援 `MKT_MODEL_CATALOG_CACHE_PATH` 或參數覆寫）。
- 使用者設定檔路徑：若傳入 `configPath` 則使用它；否則若設定 `MKT_CONFIG_PATH` 則使用它；否則寫入 `<defaultMangoPiDir()>/mkt.config.local.yaml`（**絕對不修改 git 追蹤的 `mkt.config.yaml`**；若 `mkt.config.local.yaml` 尚未存在，則讀取 `mkt.config.yaml` 內容作為初始化基底）。
- 3 層合併邏輯（`buildProviderCenterSnapshot`）：
  1. **內建目錄層**：LLM 呼叫 `@mariozechner/pi-ai` `getModels(providerId)`；生圖讀取 `provider-registry.ts` 預設模型。
  2. **線上刷新快取層**：讀取 `.model-catalog.cache.json` 中該供應商上次刷新的模型清單與 `last_refreshed_at`。
  3. **使用者覆寫層**：讀取 `mkt.config.local.yaml` 內 `providers.<id>`：
     - `enabled?: boolean`
     - `baseUrl?: string`
     - `api?: Api`
     - `region?: "cn" | "global"`
     - `visible_models?: string[]`（若設定，則僅清單內的模型預設為顯示）
     - `hidden_models?: string[]`（黑名單隱藏）
     - `custom_models?: Array<{ id: string; name?: string; vision?: boolean; reasoning?: boolean; image_gen?: boolean }>`
- 能力推斷函式 `inferCapabilities(providerId, rawModel)`：回傳 `{ text, reasoning, vision, image_gen }`，保留 `pi-ai` 的 `input: ["text", "image"]` 與 `reasoning` 資訊。
- `refreshProviderModels(providerId, options)`：
  - 支援注入 `fetcher?: typeof fetch` 以便單元測試模擬成功、404、網路錯誤等情境。
  - 若供應商支援 `/models` 端點且有金鑰（或 `custom-openai` 無金鑰本地端點）：
    - OpenAI 相容：`GET {baseUrl}/models`（帶 `Authorization: Bearer {key}`）
    - Anthropic：`GET {baseUrl}/v1/models`（帶 `x-api-key` + `anthropic-version: 2023-06-01`）
    - Google：`GET {baseUrl}/models?key={key}`
    - 若收到 HTTP `404` / `405` 或不支援 `/models` 的供應商：優雅回退至 `pi-ai` 內建目錄，回傳 `refresh_mode: "catalog_fallback"` 與繁體中文說明。
    - 若收到 `401` / `403`：回傳明確錯誤（經 `sanitizeErrorMessage` 清洗，絕不含金鑰）。
    - 成功解析後寫入 `.model-catalog.cache.json`（保留既有自訂模型與顯示設定）。
- YAML 寫入與樂觀鎖：
  - 一律透過 `core/runtime/yaml-guard.ts`（`parseDocument` 保留註解、`sha256Text` 校驗 `expected_sha256`、衝突丟出 `ConflictError` → API 回 `409`、原子寫入 `writeTextAtomic`）。
- 槽位同步函式 `updateModelSlots`：
  - 更新 5 個 canonical LLM 槽位：
    - `reasoning-high`
    - `creative-copy`
    - `balanced`（同步寫入 `general-balanced`）
    - `fast-cheap`（同步寫入 `fast-json`）
    - `vision-qa`（同步寫入 `vlm-qa`）
  - 同時可更新 `image_adapter` 與 `image_model`（以及 `defaults.model_alias` 若需要）。
  - 寫入 `mkt.config.local.yaml` 時自動保留 `# 註解` 與其他欄位。

#### 2.2 Runtime 接線
- **`core/runtime/agent-factory.ts`**：
  - 擴充 `MktConfig` 型別：加入 `image_model?: string`、`providers?: Record<string, ProviderUserConfig>`。
  - `providerDefaults` 補齊 `minimax-cn`（`https://api.minimaxi.com/anthropic`）、`moonshotai-cn`（`https://api.moonshot.cn/v1`）、`opencode-go`（`https://opencode.ai/zen/go/v1`）、`custom-openai`（`http://127.0.0.1:8080/v1`）。
  - `resolveModelAlias` 讀取 `config.providers?.[entry.provider]` 的 `baseUrl` / `api` 覆寫（當 `entry` 未明確指定時）。
  - `createRoleAgent` 設定 `getApiKey: (provider) => resolveProviderApiKey(provider).apiKey`（若呼叫端未自行覆寫），讓 Setup 寫入 `.credentials.yaml` 的金鑰能被真實 LLM 執行即時讀取，且不影響傳入 mock `streamFn` 的既有測試。
- **`adapters/image/resolver.ts`**：
  - 支援讀取 `config.image_model` 與 `config.providers?.["image-minimax"]` 的 `region`、`baseUrl`。
  - 當未傳入隔離 `options.env` 時，透過 `resolveProviderApiKey("image-minimax")` 解析 `.credentials.yaml` / env / `~/.mmx/config.json`（保留傳入 `options.env` 時的純環境變數隔離行為）。

---

### 模組 3：REST API 與共用 DTO

#### 3.1 `shared/types.ts`（擴充）
新增以下共用 DTO 型別：
- `ProviderKind = "llm" | "image"`
- `CredentialSource = "credentials" | "env" | "mmx_config" | "none"`
- `ProviderCredentialStatus`（不含任何明文 `api_key`）
- `ProviderModelCapability = "text" | "reasoning" | "vision" | "image_gen"`
- `ProviderModelView`（`id`, `name`, `source`, `capabilities`, `visible`, `context_window?`, `max_tokens?`）
- `ProviderSnapshotItem`（供應商中繼資訊、`credential`、`base_url`、`api`、`region`、`enabled`、`supports_refresh`、`models`、`last_refreshed_at`、`enabled_count`、`total_count`）
- `ModelSlotBinding`（`slot`, `label`, `description`, `provider`, `model`, `thinking`, `max_tokens?`, `compatible_aliases`, `credential_ready`, `vision_ready`）
- `ImageSlotBinding`（`adapter`, `model`, `provider_id`, `credential_ready`）
- `EnabledModelOption`（`provider`, `model`, `label`, `capabilities`, `credential_ready`, `region?`）
- `ProviderCenterSnapshot`（`config_path`, `config_sha256`, `credentials_path_hint`, `providers`, `llm_slots`, `image_slot`, `enabled_llm_models`, `enabled_image_models`）
- `ProviderUpdatePayload`（含 `expected_sha256?`, `api_key?`, `clear_api_key?`, `base_url?`, `api?`, `region?`, `enabled?`, `visible_models?`, `hidden_models?`, `custom_models?`）
- `ProviderRefreshResponse`（`provider_id`, `refresh_mode: "live_api" | "catalog_fallback"`, `message`, `added_count`, `models`, `snapshot`）
- `ModelSlotsUpdatePayload`（`expected_sha256?`, `llm_slots?`, `image_slot?`）

#### 3.2 `ui/api/deps.ts` 與 `ui/server.ts`
`ApiDeps` 與 `UiServerOptions` 新增可選欄位供測試隔離：
- `configPath?: string`
- `credentialsPath?: string`
- `modelCatalogCachePath?: string`
- `providerModelFetcher?: typeof fetch`

並在 `ui/server.ts` 掛載 `registerProviderRoutes(app, deps)`。

#### 3.3 `ui/api/provider-routes.ts`（新增）
| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| `GET` | `/api/setup/providers` | 回傳完整 `ProviderCenterSnapshot`（絕不含明文 API Key） |
| `PUT` | `/api/setup/providers/:id` | 儲存供應商設定與唯寫 `api_key`（或 `clear_api_key: true`）；帶 `expected_sha256` 樂觀鎖，衝突回 `409`；未知供應商回 `404` |
| `POST` | `/api/setup/providers/:id/refresh` | 刷新該供應商最新模型清單並更新快取；回傳 `ProviderRefreshResponse` |
| `POST` | `/api/setup/providers/:id/reset` | 恢復該供應商預設模型顯示與預設端點（保留已存金鑰，除非 body 明確帶 `clear_api_key: true`）；支援樂觀鎖 `409` |
| `PUT` | `/api/setup/model-slots` | 更新 5 個 LLM 槽位（自動同步相容別名）與 `image_adapter` / `image_model`；樂觀鎖衝突回 `409` |

---

### 模組 4：前端 UI

#### 4.1 `ui/web/src/api.ts`
新增 5 支 API 方法：`getSetupProviders`、`updateSetupProvider`、`refreshSetupProvider`、`resetSetupProvider`、`updateModelSlots`。

#### 4.2 `ui/web/src/SetupPage.tsx`
- 將 `"models"` 分頁標籤由 `全域模型金鑰` 更新為 **`模型與供應商`**（維持既有 4 分頁架構，不新增 Top Bar 選單）。
- 在 `"models"` 分頁內實作兩個核心區塊＋既有憑證命名空間表：
  1. **供應商管理（Row-to-Card 展開式編輯）**：
     - 分為兩組：`文字與視覺 LLM 供應商` 與 `生圖引擎供應商`。
     - 收合列顯示：供應商名稱、狀態燈膠囊（`已存金鑰` / `環境變數就緒` / `本機預設` / `未設定`）、遮罩 hint、`已啟用 X / Y 個模型`、展開箭頭。
     - 展開卡內含：
       - API 金鑰輸入框（`type="password"`、`placeholder="貼上新金鑰（留空代表不變更）"`）＋「儲存設定」＋「清除已存金鑰」。
       - 自動預填的 `Base URL` / `API 協定`（或生圖 `區域 cn/global`）微調欄。
       - 工具列：**【刷新模型列表】**、搜尋框、「全部顯示」、「全部隱藏」、**【恢復預設】**。
       - 模型清單：每個模型一列，顯示模型 ID、能力標籤（`文字` / `推理` / `視覺` / `生圖`）、來源標籤（`內建` / `線上` / `自訂`）、以及 **顯示／隱藏 Toggle 開關**。
       - 「新增自訂模型」簡易輸入（模型 ID + 勾選是否支援視覺／推理／生圖）。
  2. **職能模型槽位綁定**：
     - 5 個 LLM 槽位（策略推理主力 `reasoning-high`、創意文案主力 `creative-copy`、平衡通用 `balanced`、高速低價 `fast-cheap`、視覺品檢 `vision-qa`）：下拉選單只列出已啟用顯示的 LLM 模型，支援選擇 `thinking` 強度；`vision-qa` 會標示所選模型是否支援視覺輸入。
     - 生圖引擎槽位：選擇已啟用顯示的生圖供應商與模型（如 `MiniMax 生圖 / image-01`、`MiniMax-H3-Image` 等）。
     - 右下角「儲存槽位綁定」按鈕；遭遇 `409 Conflict` 時顯示明確警告並自動重載最新快照。
  3. 保留底部「客戶獨立憑證命名空間」唯讀表。

#### 4.3 `ui/web/src/TeamPage.tsx`
- 載入 `api.getSetupProviders()` 快照：
  - 在「2. 模型槽位」下拉選單中顯示每個槽位目前實際綁定的 `provider / model`（例如：`策略推理主力（reasoning-high）— deepseek / deepseek-v4-flash`）。
  - 附上「前往 Setup 設定供應商與模型」按鈕，方便操作者隨時跳轉調整。

---

### 模組 5：單元測試與 Playwright E2E 驗收

#### 5.1 `tests/m10a-provider-center.test.ts`（新增）
使用臨時目錄與隔離 `configPath` / `credentialsPath` / `modelCatalogCachePath` / mock `providerModelFetcher`，驗證以下 6 組案例：
1. **唯寫憑證安全**：PUT `api_key` 後檔案權限為 `0o600`（POSIX）、`GET /api/setup/providers` 與 `PUT` 回應皆不含明文金鑰、僅含 `masked_hint` 與 `source: "credentials"`；`clear_api_key: true` 可清除金鑰。
2. **模型列表刷新（Live `/models` 合併）**：Mock `fetch` 回傳最新 OpenAI `/models` 清單，確認合併 `pi-ai` 內建目錄並寫入快取、重複刷新不重複項；再驗證 `404` / 無 `/models` 供應商優雅回退至 `catalog_fallback`。
3. **顯示開關與註解保留 + 409 樂觀鎖**：關閉／開啟模型後寫入暫存 YAML，原檔 `# 註解` 完整保留；帶過期 `expected_sha256` 必回 `409 Conflict`。
4. **恢復預設**：`POST /api/setup/providers/:id/reset` 還原顯示設定與預設端點，且保留已存金鑰。
5. **槽位綁定與相容別名同步**：`PUT /api/setup/model-slots` 同步寫入 `balanced↔general-balanced`、`fast-cheap↔fast-json`、`vision-qa↔vlm-qa` 與 `image_adapter`/`image_model`；`409` 樂觀鎖有效。
6. **Runtime 接線**：驗證 `resolveProviderApiKey` 與 `resolveImageAdapter`（以及 `createRoleAgent` 的 `getApiKey`）能從隔離 `.credentials.yaml` 正確讀取金鑰並套用 `config.image_model`。

#### 5.2 `scripts/phase3-e2e.ts`（擴充）
- 為 `startUiServer` 傳入臨時隔離的 `configPath`、`credentialsPath`、`modelCatalogCachePath` 與 mock `providerModelFetcher`（確保 E2E 絕不碰觸使用者真實金鑰或本機 `mkt.config.local.yaml`）。
- 進入 `Setup` → 切換至 `模型與供應商` 分頁 → 驗證供應商列表渲染 → 展開 `DeepSeek` 卡片 → 點擊「刷新模型列表」 → 切換某個模型顯示開關 → 儲存職能槽位 → 截圖 `/tmp/mango-pi-phase3-shots/08-setup-providers.png`。
- 全程斷言零 `console.error`、零 `pageerror`。

---

## 三、驗收指令清單

實作完成後必須全數通過：

```bash
npm --prefix ui/web run typecheck && npm --prefix ui/web run build
npm run typecheck && npm run build
npm test
npx tsx scripts/phase3-e2e.ts
```

以及零污染檢查（確認輸出 `ZERO_POLLUTION_OK`）。

完成後請產出 `M10A_REPORT.md`（不 commit、不 push），並回報 `M10A done`。
