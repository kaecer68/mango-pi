/**
 * Phase 2C v2：跨 process 檔案鎖（deployment lock 與 bot store 樂觀鎖共用）。
 *
 * - 鎖檔以 `O_CREAT|O_EXCL` 建立（原子）；內容含 owner token／pid／host／created_at。
 * - stale 判定：同 host 只以「pid 是否仍活著」判定（避免長 backup／slow FS 被誤刪）；
 *   非同 host 或無法解讀才用 mtime 年齡（預設 30 分鐘）＋呼叫端可 touch() 續租。
 * - 同 process 內以 path-keyed reentrant map 支援巢狀（depth）；跨 process 以 lockfile 互斥。
 * - 等待以 Atomics.wait 同步小睡（呼叫端必須在同步臨界區使用，不可跨 await 持鎖）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class ProcessLockBusyError extends Error {
  readonly code = "CUTOVER_LOCK_BUSY" as const;
  readonly statusCode = 409;
  readonly detail?: Record<string, unknown>;
  constructor(message: string, detail?: Record<string, unknown>) {
    super(message);
    this.name = "ProcessLockBusyError";
    if (detail) this.detail = detail;
  }
}

export interface ProcessLockOptions {
  waitMs?: number;
  pollMs?: number;
  /** 非同 host／無法讀取 owner 時的 stale 年齡（預設 30 分鐘）。 */
  staleMs?: number;
  owner?: string;
}

export interface ProcessLockHandle {
  lockPath: string;
  token: string;
  /** 續租（更新 mtime）。 */
  touch(): void;
  release(): void;
}

interface LockFileInfo {
  owner?: string;
  token?: string;
  pid?: number;
  host?: string;
  created_at?: number;
}

const SLEEP = new Int32Array(new SharedArrayBuffer(4));
const held = new Map<string, { depth: number; token: string; handle: ProcessLockHandle }>();

function sleepMs(ms: number): void {
  Atomics.wait(SLEEP, 0, 0, ms);
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "EPERM") return true;
    return false;
  }
}

function readLockInfo(file: string): LockFileInfo | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as LockFileInfo;
  } catch {
    return null;
  }
}

function isStaleLock(file: string, staleMs: number): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return false; // 不見了：讓下輪重試
  }
  const info = readLockInfo(file);
  if (info && info.host === os.hostname() && typeof info.pid === "number") {
    // 同 host：pid 仍活著 → 絕不視為 stale（長操作不會被誤刪）。
    return !pidAlive(info.pid);
  }
  // 未知格式／跨 host：只有超過 staleMs 才視為 stale（呼叫端可用 touch 續租）。
  return Date.now() - stat.mtimeMs > staleMs;
}

function acquireNative(lockPath: string, options: ProcessLockOptions): ProcessLockHandle {
  const waitMs = options.waitMs ?? 15_000;
  const pollMs = options.pollMs ?? 5;
  const staleMs = options.staleMs ?? 30 * 60_000;
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeSync(
          fd,
          JSON.stringify({
            owner: options.owner ?? "process",
            pid: process.pid,
            host: os.hostname(),
            created_at: Date.now(),
            token,
          }),
        );
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      const handle: ProcessLockHandle = {
        lockPath,
        token,
        touch: () => {
          try {
            const now = new Date();
            fs.utimesSync(lockPath, now, now);
          } catch {
            // ignore（下輪 stale 判定會看 pid）
          }
        },
        release: () => {
          if (released) return;
          released = true;
          try {
            const current = readLockInfo(lockPath);
            if (!current || current.token === token) fs.unlinkSync(lockPath);
          } catch {
            // ignore
          }
        },
      };
      return handle;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        throw new ProcessLockBusyError(
          `無法取得 process 鎖：${error instanceof Error ? error.message : String(error)}`,
          { lock_path: path.basename(lockPath), reason: code ?? "unknown" },
        );
      }
      if (isStaleLock(lockPath, staleMs)) {
        try {
          const info = readLockInfo(lockPath);
          // 只在仍符合 stale 條件時移除（避免搶刪剛被別人拿到的鎖）
          if (!info || (info.host === os.hostname() && typeof info.pid === "number" ? !pidAlive(info.pid) : true)) {
            fs.unlinkSync(lockPath);
          }
        } catch {
          // 別人先清掉
        }
        continue;
      }
      if (Date.now() > deadline) {
        throw new ProcessLockBusyError(
          `process 鎖忙碌（等待 ${waitMs}ms 逾時）：${path.basename(lockPath)}`,
          { lock_path: path.basename(lockPath), timeout_ms: waitMs },
        );
      }
      sleepMs(pollMs);
    }
  }
}

export function isProcessLockHeldInThisProcess(lockPath: string): boolean {
  return held.has(path.resolve(lockPath));
}

/** 取得可重入的跨 process 鎖（同 process 巢狀同 lockPath 只遞增 depth）。 */
export function acquireProcessLock(lockPath: string, options: ProcessLockOptions = {}): ProcessLockHandle {
  const key = path.resolve(lockPath);
  const existing = held.get(key);
  if (existing) {
    existing.depth += 1;
    let localReleased = false;
    return {
      lockPath: key,
      token: existing.token,
      touch: () => existing.handle.touch(),
      release: () => {
        if (localReleased) return;
        localReleased = true;
        const current = held.get(key);
        if (!current) return;
        current.depth -= 1;
        if (current.depth <= 0) {
          held.delete(key);
          current.handle.release();
        }
      },
    };
  }
  const handle = acquireNative(key, options);
  held.set(key, { depth: 1, token: handle.token, handle });
  let released = false;
  return {
    lockPath: key,
    token: handle.token,
    touch: () => handle.touch(),
    release: () => {
      if (released) return;
      released = true;
      const current = held.get(key);
      if (!current) return;
      current.depth -= 1;
      if (current.depth <= 0) {
        held.delete(key);
        handle.release();
      }
    },
  };
}

export function withProcessLock<T>(
  lockPath: string,
  options: ProcessLockOptions,
  fn: (handle: ProcessLockHandle) => T,
): T {
  const handle = acquireProcessLock(lockPath, options);
  try {
    return fn(handle);
  } finally {
    handle.release();
  }
}
