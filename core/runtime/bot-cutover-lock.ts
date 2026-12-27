/**
 * Phase 2C v2：deployment-level operation lock（跨 process 序列化 cutoff／drain／apply／reverse／
 * proposal 註冊／asset job gate／bot store 寫入／舊投影交易）。
 *
 * lock 檔：`<tenantsRoot>/.bot-cutover.lock`（sibling；pre-cutover 普通寫入不建立 `.bot-cutover` 目錄）。
 * 若 tenantsRoot 不安全（非目錄／無法讀取）→ fail closed。
 * 同一 process 內可重入（巢狀 depth）；所有臨界區必須是同步程式碼（不可跨 await 持鎖）。
 */
import path from "node:path";
import {
  acquireProcessLock,
  withProcessLock,
  ProcessLockBusyError,
  type ProcessLockHandle,
  type ProcessLockOptions,
} from "./process-lock";
import fs from "node:fs";

export { ProcessLockBusyError };

export function deploymentLockPath(tenantsRoot: string): string {
  return path.join(path.resolve(tenantsRoot), ".bot-cutover.lock");
}

function resolveLockPath(tenantsRoot: string): string {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(tenantsRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      fs.mkdirSync(tenantsRoot, { recursive: true });
      stat = fs.statSync(tenantsRoot);
    } else {
      throw error;
    }
  }
  if (!stat.isDirectory()) {
    throw new Error(`tenantsRoot 不是目錄，無法取得 deployment lock：${tenantsRoot}`);
  }
  return deploymentLockPath(tenantsRoot);
}

export function acquireDeploymentLock(
  tenantsRoot: string,
  options: ProcessLockOptions = {},
): ProcessLockHandle {
  return acquireProcessLock(resolveLockPath(tenantsRoot), { owner: "bot-cutover", ...options });
}

export function withDeploymentLock<T>(
  tenantsRoot: string,
  fn: (handle: ProcessLockHandle) => T,
  options: ProcessLockOptions = {},
): T {
  const lockPath = resolveLockPath(tenantsRoot);
  return withProcessLock(lockPath, { owner: "bot-cutover", ...options }, fn);
}

/**
 * Async 變體：用於「claim → async 執行」視窗（proposal apply）必須與 cutoff／preparing／reversing
 * 互斥、但臨界區必然跨 await 的場景。
 *
 * - 取得／釋放與同步版同一 lockfile（同 process 可重入；跨 process 互斥）；釋放保證在 finally。
 * - 崩潰安全：鎖檔含 pid／host，同 host pid 死亡 → 下一位取得者依 stale 判定清除（見 process-lock）。
 * - ⛔ 僅供 apply 類「短臨界區＋必要 await」使用；cutover 操作（cutoff／apply／reverse）仍必須用同步版，
 *   不得在此持鎖呼叫它們（雙 process 互相等待會 deadlock）。
 * - 持鎖期間所有 freeze marker 寫入（preparing／reversing）都會被擋在鎖外：freeze 只可能發生在
 *   claim 之前（claim 檢查可見）或執行完畢之後，不可能穿插在執行期間。
 * - 取捨：執行時間過長會讓 cutover 等待逾時（CUTOVER_LOCK_BUSY），這是刻意的安全順序（先完成在途 apply，
 *   再 cutover），由呼叫端以適當 waitMs 控制。
 */
export async function withDeploymentLockAsync<T>(
  tenantsRoot: string,
  fn: (handle: ProcessLockHandle) => Promise<T>,
  options: ProcessLockOptions = {},
): Promise<T> {
  const handle = acquireDeploymentLock(tenantsRoot, options);
  try {
    return await fn(handle);
  } finally {
    handle.release();
  }
}
