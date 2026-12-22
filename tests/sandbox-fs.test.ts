import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SandboxEscapeError, SandboxFs } from "../core/runtime/sandbox-fs";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-fs-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("SandboxFs 硬路徑防越界與 PII 警告", () => {
  it("../ 逃逸與絕對路徑逃逸皆 throw SandboxEscapeError", () => {
    const root = tempDir();
    const sandbox = new SandboxFs(root);
    expect(() => sandbox.resolve("../outside.txt")).toThrow(SandboxEscapeError);
    expect(() => sandbox.resolve("drafts/../../outside.txt")).toThrow(SandboxEscapeError);
    expect(() => sandbox.resolve("/etc/passwd")).toThrow(SandboxEscapeError);
  });

  it("symlink 指向沙箱外時 throw SandboxEscapeError", () => {
    const root = tempDir();
    const outside = tempDir();
    fs.writeFileSync(path.join(outside, "secret.txt"), "top secret", "utf8");
    fs.symlinkSync(outside, path.join(root, "link-dir"));
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link-file.md"));
    const sandbox = new SandboxFs(root);
    expect(() => sandbox.readText("link-dir/secret.txt")).toThrow(SandboxEscapeError);
    expect(() => sandbox.writeText("link-file.md", "changed")).toThrow(SandboxEscapeError);
  });

  it("寫入合法相對路徑可建立檔案並回傳 sha256", () => {
    const root = tempDir();
    const sandbox = new SandboxFs(root);
    const result = sandbox.writeText("drafts/a.md", "內容");
    expect(result.bytes).toBeGreaterThan(0);
    expect(result.sha256).toBe(sandbox.sha256("內容"));
    expect(fs.readFileSync(path.join(root, "drafts/a.md"), "utf8")).toBe("內容");
  });

  it("非白名單 Email／手機寫入成功，但產生 PII WARN 與 callback", () => {
    const root = tempDir();
    const warnings: unknown[] = [];
    const sandbox = new SandboxFs(root, {
      publicContacts: ["service@nordic-roast.example"],
      onWarning: (w) => warnings.push(w),
    });
    const result = sandbox.writeText(
      "drafts/contact.md",
      "聯絡 test@example.com 或 0912-345-678，也歡迎寄到 service@nordic-roast.example。",
    );
    expect(fs.existsSync(path.join(root, "drafts/contact.md"))).toBe(true);
    expect(result.warnings.length).toBe(2);
    expect(result.warnings.map((w) => w.type).sort()).toEqual(["email", "phone_mobile"]);
    expect(result.warnings.some((w) => w.valueMasked.includes("test@example.com"))).toBe(false);
    expect(warnings.length).toBe(2);
    expect(sandbox.warnings.length).toBe(2);
  });

  it("publicContacts 白名單放行且無警告", () => {
    const root = tempDir();
    const sandbox = new SandboxFs(root, { publicContacts: ["service@nordic-roast.example"] });
    const result = sandbox.writeText("drafts/ok.md", "客服信箱：service@nordic-roast.example");
    expect(result.warnings).toEqual([]);
    expect(sandbox.warnings).toEqual([]);
  });
});
