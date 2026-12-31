# A2A 多角色協作產品決策（W4）

日期：2026-12-30
狀態：已決策（product decision）

## 決策

**A2A 多角色協作列為進階／opt-in 能力，不作為目前核心單角色行銷 bot 流程的 blocker。**

- 核心價值仍以「角色 bot 各自在固定 scope 內對話、提案、取得人工確認並執行角色關卡任務」為主。
- A2A（orchestrator dispatch → 人確認 → recipient task → waiting_approval／waiting_job）保留為跨角色協作的正式能力，但預設關閉（`MANGO_A2A=1` 才啟用）。
- A2A 關閉時不掛載 A2A API；Bot UI 對 orchestrator 顯示白話「多角色協作目前未啟用」，不發送會失敗的 API 請求。
- 目前 live server 預設未啟用 A2A；未啟用不代表核心多角色 bot 功能缺失，但啟用前不得宣稱已通過實機 UAT。

## 啟用前置條件（未滿足前保持 opt-in）

1. 實機 UAT 窗口：由業主指定 tenant、provider、時間與可用模型；不得自行呼叫真實付費 API 或讀出金鑰。
2. Provider／角色就緒：依 W3 `scripts/role-readiness.ts` 與 `scripts/provider-models-readonly.ts` 完成授權驗收；orchestrator 與 recipient 角色皆有明確 model binding。
3. 安全與流程回歸：跑 A2A 相關測試，確認 dispatch proposal 仍需人確認、cross-tenant／cross-scope 全禁、orchestrator 無 mutation、recipient 能力與 snapshot 每位重驗、artifact grant 與 waiting_job 狀態機正常。
4. 啟用方式（僅在授權環境）：
   - 本機 loopback：設定 `MANGO_A2A=1` 並提供 server 的 responder 設定；重啟 UI server。
   - 非 loopback（只在已同意時）：同時提供 `--allow-remote` 與 `--allow-remote-a2a`，理解單機 owner trust boundary，不是多使用者認證。
5. 實機流程驗收：orchestrator 提出 dispatch → 人確認 → recipient proposal → confirm／apply → waiting_job／completed（或明確 failed／reconcile）→ conversation 與 Orchestrator console 可見結果。

## 明確非目標／不要混淆

- A2A 啟用與否不是 tenant cutover、production 部署或備份工作的替代品。
- 不在 W4 文件工作裡自行更改 production server 的 `MANGO_A2A` 開關；需要業主明確指示與窗口。
- 不把 A2A 預設 opt-in 解讀為「多角色 bot 不能用」：12 位角色 bot 的單角色對話、提案與 W2 關卡任務仍可在核心流程使用。

## 驗收紀錄

- W4 文件決策完成：A2A = 進階／opt-in，不阻塞核心；關閉狀態 UI 與 API 行為已由 W1（PR #35）與 A2A 安全測試覆蓋。
- 待業主窗口：真實 A2A UAT；在此之前不作「A2A 已正式上線」宣稱。
