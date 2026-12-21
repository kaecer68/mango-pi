import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export class SandboxEscapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxEscapeError";
  }
}

export type PiiType = "email" | "phone_mobile" | "phone_landline";

export interface PiiWarning {
  type: PiiType;
  path?: string;
  valueMasked: string;
  message: string;
}

export interface SandboxFsOptions {
  publicContacts?: string[];
  onWarning?: (warning: PiiWarning) => void;
}

export interface WriteResult {
  path: string;
  absolutePath: string;
  bytes: number;
  sha256: string;
  warnings: PiiWarning[];
}

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const MOBILE_RE = /(?:\+886[-\s]?9\d{2}[-\s]?\d{3}[-\s]?\d{3}|09\d{2}[-\s]?\d{3}[-\s]?\d{3})/g;
const LANDLINE_RE = /(?:\(0\d{1,2}\)[-\s]?\d{3,4}[-\s]?\d{3,4}|0\d{1,2}-\d{3,4}-\d{3,4})/g;

function isWithin(root: string, target: string): boolean {
  if (target === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return target.startsWith(prefix);
}

function maskEmail(value: string): string {
  const [local = "", domain = ""] = value.split("@");
  return `${local.slice(0, 2)}***@${domain}`;
}

function maskPhone(value: string): string {
  const digits = value.replace(/\D/g, "");
  return `${digits.slice(0, 4)}***${digits.slice(-2)}`;
}

export class SandboxFs {
  readonly rootAbs: string;
  readonly rootReal: string;
  readonly publicContacts: string[];
  readonly warnings: PiiWarning[] = [];
  private readonly onWarning?: (warning: PiiWarning) => void;

  constructor(rootDir: string, opts: SandboxFsOptions = {}) {
    this.rootAbs = path.resolve(rootDir);
    fs.mkdirSync(this.rootAbs, { recursive: true });
    this.rootReal = fs.realpathSync(this.rootAbs);
    this.publicContacts = (opts.publicContacts ?? []).map((v) => v.trim().toLowerCase()).filter(Boolean);
    this.onWarning = opts.onWarning;
  }

  /** 將相對路徑解析為沙箱絕對路徑；任何逃逸（../、絕對路徑、symlink 指向沙箱外）一律 throw。 */
  resolve(relativePath: string): string {
    if (typeof relativePath !== "string" || relativePath.trim().length === 0) {
      throw new SandboxEscapeError("路徑不可為空");
    }
    if (relativePath.includes("\0")) {
      throw new SandboxEscapeError("路徑不可含 NUL 位元");
    }
    const normalizedInput = relativePath.replace(/\\/g, "/");
    if (path.isAbsolute(normalizedInput) || /^[A-Za-z]:\//.test(normalizedInput)) {
      throw new SandboxEscapeError(`禁止絕對路徑：${relativePath}`);
    }
    const abs = path.resolve(this.rootAbs, normalizedInput);
    if (!isWithin(this.rootAbs, abs)) {
      throw new SandboxEscapeError(`路徑逃逸沙箱：${relativePath}`);
    }
    this.assertRealPathWithin(abs, relativePath);
    return abs;
  }

  /** 回傳相對於沙箱根的路徑（POSIX 斜線）。 */
  relative(absolutePath: string): string {
    const rel = path.relative(this.rootAbs, absolutePath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new SandboxEscapeError(`路徑不在沙箱內：${absolutePath}`);
    }
    return rel.split(path.sep).join("/");
  }

  private assertRealPathWithin(absPath: string, original: string): void {
    let cursor = absPath;
    while (true) {
      let st: fs.Stats | undefined;
      try {
        st = fs.lstatSync(cursor);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          const parent = path.dirname(cursor);
          if (cursor === parent || cursor === this.rootAbs) {
            return;
          }
          cursor = parent;
          // 若 cursor 超出 rootAbs 代表父層在沙箱外（理論上已被 lexical check 擋住）
          if (!isWithin(this.rootAbs, cursor) && cursor !== this.rootAbs) {
            throw new SandboxEscapeError(`路徑逃逸沙箱：${original}`);
          }
          continue;
        }
        throw error;
      }
      if (st.isSymbolicLink()) {
        let realTarget: string;
        try {
          realTarget = fs.realpathSync(cursor);
        } catch {
          const link = fs.readlinkSync(cursor);
          realTarget = path.resolve(path.dirname(cursor), link);
        }
        if (!isWithin(this.rootReal, realTarget)) {
          throw new SandboxEscapeError(`symlink 指向沙箱外：${original}`);
        }
        return;
      }
      const real = fs.realpathSync(cursor);
      if (!isWithin(this.rootReal, real)) {
        throw new SandboxEscapeError(`路徑經 symlink 逃逸沙箱：${original}`);
      }
      return;
    }
  }

  exists(relativePath: string): boolean {
    const abs = this.resolve(relativePath);
    try {
      fs.lstatSync(abs);
      return true;
    } catch {
      return false;
    }
  }

  readText(relativePath: string): string {
    const abs = this.resolve(relativePath);
    return fs.readFileSync(abs, "utf8");
  }

  readJson<T = unknown>(relativePath: string): T {
    return JSON.parse(this.readText(relativePath)) as T;
  }

  writeText(relativePath: string, content: string): WriteResult {
    const abs = this.resolve(relativePath);
    const warnings = this.scanPii(content, relativePath);
    const dir = path.dirname(abs);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(
      dir,
      `.${path.basename(abs)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    const buffer = Buffer.from(content, "utf8");
    try {
      fs.writeFileSync(tmp, buffer);
      fs.renameSync(tmp, abs);
    } catch (error) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup error
      }
      throw error;
    }
    return {
      path: relativePath,
      absolutePath: abs,
      bytes: buffer.byteLength,
      sha256: this.sha256(content),
      warnings,
    };
  }

  writeJson(relativePath: string, value: unknown): WriteResult {
    return this.writeText(relativePath, JSON.stringify(value, null, 2) + "\n");
  }

  listFiles(relativeDir: string): string[] {
    const abs = this.resolve(relativeDir);
    if (!fs.existsSync(abs)) return [];
    const stat = fs.statSync(abs);
    if (!stat.isDirectory()) return [this.relative(abs)];
    const out: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          out.push(this.relative(full));
        }
      }
    };
    walk(abs);
    return out.sort();
  }

  scanPii(content: string, relativePath?: string): PiiWarning[] {
    const found: PiiWarning[] = [];
    const whitelist = new Set(this.publicContacts);
    const add = (type: PiiType, matched: string): void => {
      const normalized = matched.trim().toLowerCase();
      if (whitelist.has(normalized)) return;
      const warning: PiiWarning = {
        type,
        path: relativePath,
        valueMasked: type === "email" ? maskEmail(matched) : maskPhone(matched),
        message:
          type === "email"
            ? "寫入內容命中非白名單 Email（PII 警告，M1 不阻擋）"
            : "寫入內容命中非白名單電話號碼（PII 警告，M1 不阻擋）",
      };
      found.push(warning);
      this.warnings.push(warning);
      this.onWarning?.(warning);
    };
    for (const match of content.matchAll(EMAIL_RE)) {
      add("email", match[0]);
    }
    for (const match of content.matchAll(MOBILE_RE)) {
      add("phone_mobile", match[0]);
    }
    // 避免 landline regex 重複匹配已命中的 mobile 片段
    const stripped = content.replace(MOBILE_RE, " ");
    for (const match of stripped.matchAll(LANDLINE_RE)) {
      add("phone_landline", match[0]);
    }
    return found;
  }

  sha256(content: string | Buffer): string {
    return crypto.createHash("sha256").update(content).digest("hex");
  }
}
