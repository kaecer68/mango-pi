/**
 * High-3 測試 worker：等待 signal file 出現後，嘗試取 deployment lock 並寫 reversing marker。
 * 修正後的預期行為：apply 全程持鎖 → worker 取鎖逾時 → marker 寫不進去
 * （freeze 不可能穿插在 claim→執行 期間，跨 process TOCTOU 關閉）。
 */
import fs from "node:fs";
import { withDeploymentLock } from "../../core/runtime/bot-cutover-lock";
import { writeBotCutoverReversing } from "../../core/runtime/bot-cutover-state";

interface Args {
  tenantsRoot: string;
  signalFile: string;
  waitMs: number;
  deadlineMs?: number;
}

const args = JSON.parse(process.argv[2] ?? "{}") as Args;
const sab = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms: number): void => {
  Atomics.wait(sab, 0, 0, ms);
};

const deadline = Date.now() + (args.deadlineMs ?? 20_000);
while (!fs.existsSync(args.signalFile) && Date.now() < deadline) sleep(2);
if (!fs.existsSync(args.signalFile)) {
  process.stdout.write(`${JSON.stringify({ ok: true, saw_signal: false, marker_written: false })}\n`);
  process.exit(0);
}
let markerWritten = false;
try {
  withDeploymentLock(
    args.tenantsRoot,
    () => {
      writeBotCutoverReversing(args.tenantsRoot, { cutover_id: "freeze-race-worker" });
      markerWritten = true;
    },
    { waitMs: args.waitMs ?? 800 },
  );
} catch {
  markerWritten = false;
}
process.stdout.write(`${JSON.stringify({ ok: true, saw_signal: true, marker_written: markerWritten })}\n`);
