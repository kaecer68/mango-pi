/**
 * High-3 測試 worker：嘗試取指定 process lock（waitMs 由參數控制），回報是否取得。
 * 用於驗證 withDeploymentLockAsync 在 await 期間仍持有跨 process 鎖。
 */
import { acquireProcessLock } from "../../core/runtime/process-lock";

interface Args {
  lockPath: string;
  waitMs: number;
}

const args = JSON.parse(process.argv[2] ?? "{}") as Args;
let locked = false;
try {
  const handle = acquireProcessLock(args.lockPath, { waitMs: args.waitMs ?? 0 });
  handle.release();
  locked = true;
} catch {
  locked = false;
}
process.stdout.write(`${JSON.stringify({ ok: true, locked })}\n`);
