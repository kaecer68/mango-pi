import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SandboxFs } from "../core/runtime/sandbox-fs";
import { createContractTools, createContractState } from "../core/runtime/contract-tool";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-tool-test-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["title", "report_path"],
  properties: {
    title: { type: "string", minLength: 1 },
    report_path: { type: "string", minLength: 1 },
  },
};

function text(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((part) => part.text ?? "").join("\n");
}

describe("ContractTool Pointer Pattern 雙通道", () => {
  it("write_draft 寫檔後 submit_contract 通過並鎖定 acceptedContract", async () => {
    const sandbox = new SandboxFs(tempDir());
    const bundle = createContractTools({
      sandbox,
      schema,
      schemaName: "demo.schema.json",
      pointerFields: ["report_path"],
      allowedDirs: ["drafts"],
    });
    const writeResult = await bundle.writeDraft.execute(
      "call-1",
      { relative_path: "drafts/report.md", content: "# 報告\n內容" },
      undefined,
      undefined,
    );
    expect(text(writeResult)).toContain("DRAFT_WRITTEN");
    expect(sandbox.exists("drafts/report.md")).toBe(true);

    const submitResult = await bundle.submitContract.execute(
      "call-2",
      { title: "Demo", report_path: "drafts/report.md" },
      undefined,
      undefined,
    );
    expect(text(submitResult)).toContain("CONTRACT_ACCEPTED");
    expect(bundle.state.accepted?.data).toEqual({ title: "Demo", report_path: "drafts/report.md" });
    expect(submitResult.terminate).toBe(true);
  });

  it("缺檔時 submit_contract 回錯誤訊息而不拋異常", async () => {
    const sandbox = new SandboxFs(tempDir());
    const bundle = createContractTools({
      sandbox,
      schema,
      pointerFields: ["report_path"],
    });
    const result = await bundle.submitContract.execute(
      "call-1",
      { title: "Demo", report_path: "drafts/missing.md" },
      undefined,
      undefined,
    );
    expect(text(result)).toContain("CONTRACT_REJECTED");
    expect(text(result)).toContain("不存在");
    expect(bundle.state.accepted).toBeNull();
    expect(result.terminate).toBeUndefined();
  });

  it("空檔（trim 後為空）也失敗", async () => {
    const sandbox = new SandboxFs(tempDir());
    sandbox.writeText("drafts/empty.md", "   \n  ");
    const bundle = createContractTools({
      sandbox,
      schema,
      pointerFields: ["report_path"],
    });
    const result = await bundle.submitContract.execute(
      "call-1",
      { title: "Demo", report_path: "drafts/empty.md" },
      undefined,
      undefined,
    );
    expect(text(result)).toContain("CONTRACT_REJECTED");
    expect(text(result)).toContain("為空");
    expect(bundle.state.accepted).toBeNull();
  });

  it("Schema 錯欄位／缺必填時失敗並回精確錯誤", async () => {
    const sandbox = new SandboxFs(tempDir());
    const state = createContractState();
    const bundle = createContractTools({
      sandbox,
      schema,
      pointerFields: ["report_path"],
      state,
    });
    const result = await bundle.submitContract.execute(
      "call-1",
      { title: 123, extra: true },
      undefined,
      undefined,
    );
    expect(text(result)).toContain("CONTRACT_REJECTED");
    expect(text(result)).toContain("Schema 驗證失敗");
    expect(state.accepted).toBeNull();
    expect(state.errors.length).toBe(1);
  });

  it("write_draft 禁止超出 drafts/ 目錄與 ../ 逃逸", async () => {
    const sandbox = new SandboxFs(tempDir());
    const bundle = createContractTools({ sandbox, schema, pointerFields: ["report_path"] });
    await expect(
      bundle.writeDraft.execute(
        "call-1",
        { relative_path: "../escape.md", content: "x" },
        undefined,
        undefined,
      ),
    ).rejects.toThrow();
    await expect(
      bundle.writeDraft.execute(
        "call-2",
        { relative_path: "artifacts/evil.md", content: "x" },
        undefined,
        undefined,
      ),
    ).rejects.toThrow();
  });
});


describe("UAT-009B-FIX read_input 二進位拒絕與 64KB 截斷", () => {
  it("拒絕 .png 與含 NUL 的檔案，不輸出原始內容", async () => {
    const sandbox = new SandboxFs(tempDir());
    fs.mkdirSync(path.join(sandbox.rootAbs, "artifacts"), { recursive: true });
    fs.writeFileSync(path.join(sandbox.rootAbs, "artifacts", "preview.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x41]));
    fs.writeFileSync(path.join(sandbox.rootAbs, "artifacts", "binary.txt"), Buffer.from("SECRET\0DATA", "utf8"));
    const bundle = createContractTools({ sandbox, schema, pointerFields: ["report_path"] });
    const pngResult = await bundle.readInput.execute("r1", { relative_path: "artifacts/preview.png" }, undefined, undefined);
    const pngText = text(pngResult);
    expect(pngText).toContain("READ_INPUT_REJECTED");
    expect(pngText).toContain("無法以文字模式讀取二進位／媒體檔（artifacts/preview.png）");
    expect(pngText).not.toContain("PNG");
    expect(pngResult.details?.rejected).toBe("binary_extension");

    const nulResult = await bundle.readInput.execute("r2", { relative_path: "artifacts/binary.txt" }, undefined, undefined);
    const nulText = text(nulResult);
    expect(nulText).toContain("READ_INPUT_REJECTED");
    expect(nulText).not.toContain("SECRET");
    expect(nulResult.details?.rejected).toBe("binary_content");
  });

  it("文字檔超過 64KB 會截斷並附提示", async () => {
    const dir = tempDir();
    const sandbox = new SandboxFs(dir);
    fs.mkdirSync(path.join(dir, "drafts"), { recursive: true });
    fs.writeFileSync(path.join(dir, "drafts", "long.txt"), "a".repeat(70000));
    const bundle = createContractTools({ sandbox, schema, pointerFields: ["report_path"] });
    const result = await bundle.readInput.execute("r3", { relative_path: "drafts/long.txt" }, undefined, undefined);
    const out = text(result);
    expect(out).toContain("READ_INPUT_TRUNCATED");
    expect(out).toContain("64 KB");
    expect(out.length).toBeLessThan(70000);
    expect(result.details?.truncated).toBe(true);
    expect(result.details?.original_bytes).toBe(70000);
  });
});
