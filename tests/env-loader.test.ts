import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadLocalEnv, parseEnvContent } from "../core/runtime/env-loader";

describe("env-loader（零依賴 .env 自動載入）", () => {
  it("正確解析註解、空行、export 前綴與成對引號", () => {
    const parsed = parseEnvContent(`
# comment
DEEPSEEK_API_KEY="sk-test-123"
GEMINI_API_KEY='gm-abc'
export MKT_DEFAULT_MAX_TURNS=12
EMPTY_VAL=
INVALID LINE
`);
    expect(parsed).toEqual({
      DEEPSEEK_API_KEY: "sk-test-123",
      GEMINI_API_KEY: "gm-abc",
      MKT_DEFAULT_MAX_TURNS: "12",
      EMPTY_VAL: "",
    });
  });

  it("不覆蓋外部已 export 的環境變數，且前檔優先於後檔", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mkt-env-"));
    try {
      const first = path.join(dir, "first.env");
      const second = path.join(dir, "second.env");
      fs.writeFileSync(first, "FOO=from_first\nBAR=from_first\n", "utf8");
      fs.writeFileSync(second, "FOO=from_second\nBAZ=from_second\n", "utf8");
      const target: Record<string, string | undefined> = { BAR: "from_shell" };
      const loaded = loadLocalEnv([first, second, path.join(dir, "missing.env")], target);
      expect(loaded).toEqual([first, second]);
      expect(target.FOO).toBe("from_first");
      expect(target.BAR).toBe("from_shell");
      expect(target.BAZ).toBe("from_second");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
