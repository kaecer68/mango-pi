# Provider／角色就緒驗收 Runbook（W3）

本文件是 Manifest W3 的執行與驗收步驟。範圍只包含 mango-pi 產品本身；tenant cutover、production 部署、備份清理與單一客戶內容不在本文件內。

> 任何檢查都不得在輸出、log、截圖或報告顯示 API key、token、cookie 或完整憑證檔。只使用 configured / credential_ready 布林值或遮蔽提示。

## 1. 角色模型就緒檢查（不呼叫 provider）

```bash
npx tsx scripts/role-readiness.ts --root <tenantsDir> --tenant <tenant> --json
```

可選參數：`--registry-dir`、`--config`、`--credentials`、`--model-cache`。

也可在 Setup → 模型與供應商 →「角色模型就緒」面板查看同一份狀態（`GET /api/setup/role-readiness?tenant=<tenant>`）。CLI 與 UI 都只輸出 configured / credential_ready 布林值，不顯示金鑰。

檢查 12 位正式角色（7 位執行＋5 位審查）的：

- bot projection 是否可用（不是 quarantined）。
- 是否有明確 `model_binding`；不得以隱式 fallback 代替。
- provider 憑證是否就緒（只看手動儲存的 credential store，不讀 process.env 金鑰）。
- 模型是否在 Setup 已啟用。
- vision 能力缺口：`reviewers/vlm-visual-qa` 為必要；`art-director`、`video-director`、`reviewers/brief-auditor` 為可選提示。

退出碼：`0` 全部就緒；`2` 有角色需處理；`1` 檢查無法執行。

### 處理方式

- `missing_model_binding`：到 Team 為角色選擇明確模型，再到 Setup 確認供應商與模型已啟用。
- `credential_missing`：到 Setup 手動輸入該供應商金鑰並驗證；不要用環境變數繞過手動政策。
- `model_disabled`：到 Setup 勾選模型，或到 Team 改選已啟用模型。
- `capability_gap`：`reviewers/vlm-visual-qa` 改選具 vision 能力的模型。
- `bot_unavailable`：先修正 role YAML／bot override，並重建 bot projection。

## 2. 真實 provider `/models` 唯讀 UAT（不呼叫 completion）

只有在業主提供憑證與窗口時執行；此腳本只做 GET `/models`，不呼叫生成、chat 或付費 completion。

```bash
npx tsx scripts/provider-models-readonly.ts --provider <providerId> --json
```

可選參數：`--config`、`--credentials`、`--model-cache`。

驗收重點：

- `refresh_mode` 為 `live_api`；`catalog_fallback` 表示端點不可用或憑證無效，需記錄後再處理。
- `credential_ready` 為 true；輸出不得含金鑰。
- `models` 清單可供 Setup 勾選；模型能力（例如 vision）可被角色選用。
- 不在同一流程呼叫任何 completion／圖片生成；如另需付費 smoke，必須取得業主明確同意與預算上限。

## 3. 授權 tenant 的端到端驗收（業主窗口）

需要業主指定一個授權 tenant、一個品牌／行銷目標與 provider 窗口。流程：

1. 用 `role-readiness.ts` 確認 12 位角色均為 `ready`（或記錄明確可接受的 optional warning）。
2. 在 Setup 確認 provider 憑證與模型已啟用；在 Team 確認角色模型綁定。
3. 從 Target 選擇／建立行銷目標與專案。
4. 以一位角色 bot 完成一次實際對話 → 提案 → 人工確認 → 套用；W2 的 `run_stage_task` 可被用來跑單一關卡，確認結果會回報到 conversation。
5. 在 Verify 檢視關卡狀態／artifact；需要時到 Assets 產生或檢視素材版本。
6. 記錄：tenant、品牌、專案、角色、run_id、proposal_id、artifact 路徑／版本、耗用與截圖；不得記錄任何金鑰。

## 4. W3 完成判準與目前狀態

- 工具就緒：`scripts/role-readiness.ts`、`scripts/provider-models-readonly.ts` 與本 runbook 已提交並有離線測試。
- 最終驗收：真實 `/models` 與授權 tenant 端到端流程仍等待業主窗口；在執行前 Manifest W3 保持 `BLOCKED_OWNER`，執行後才更新為 `DONE`。
