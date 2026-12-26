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
