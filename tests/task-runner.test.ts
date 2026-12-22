import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TaskRunner } from "../core/engine/task-runner";
import { TraceLogger } from "../core/engine/trace-logger";
import { createMockLLM } from "./helpers/mock-llm";
import { makeTempTenantsCopy, mockModel, repoRoot } from "./helpers/test-utils";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

describe("TaskRunner 單點任務（Mode 2）", () => {
  it("demo-tenant / nordic-roast 執行 social-batch：Maker → Gate 1A → Gate 1B，產出 drafts/artifacts/trace", async () => {
    const temp = makeTempTenantsCopy();
    cleanups.push(temp.cleanup);
    const mock = createMockLLM();
    const runner = new TaskRunner({
      tenantsRoot: temp.tenantsRoot,
      registryDir: path.join(repoRoot(), "registry"),
      model: mockModel(),
      streamFn: mock.streamFn,
    });

    const result = await runner.runTask({
      tenantId: "demo-tenant",
      brandId: "nordic-roast",
      taskName: "social-batch",
      params: { platforms: "linkedin,threads" },
      taskId: "task-social-1",
    });

    expect(result.state.status).toBe("completed");
    expect(result.state.attempts).toBe(1);
    expect(result.state.gate1a?.verdict).toBe("PASS");
    expect((result.state.review as any)?.verdict).toBe("PASS");

    const taskDir = path.join(
      temp.tenantsRoot,
      "demo-tenant",
      "tasks",
      "nordic-roast",
      "task-social-1",
    );
    expect(result.taskDir).toBe(taskDir);
    expect(fs.existsSync(path.join(taskDir, "drafts", "copy_linkedin_01.md"))).toBe(true);
    expect(fs.existsSync(path.join(taskDir, "drafts", "copy_threads_01.md"))).toBe(true);
    expect(fs.existsSync(path.join(taskDir, "artifacts", "copy_bundle.json"))).toBe(true);
    expect(fs.existsSync(path.join(taskDir, "artifacts", "reviews", "task-social-1_attempt1.json"))).toBe(true);
    expect(fs.existsSync(path.join(taskDir, "inputs", "product-marketing.md"))).toBe(true);
    expect(fs.existsSync(path.join(taskDir, "task_state.json"))).toBe(true);
    expect(fs.existsSync(path.join(taskDir, "trace.jsonl"))).toBe(true);

    const traces = new TraceLogger(path.join(taskDir, "trace.jsonl")).readAll();
    expect(traces.some((entry) => entry.role_id === "copywriter")).toBe(true);
    expect(traces.some((entry) => entry.role_id === "deterministic-gate")).toBe(true);
    expect(traces.some((entry) => entry.role_id === "reviewers/copy-auditor")).toBe(true);
    expect(traces.every((entry) => Array.isArray(entry.warnings))).toBe(true);

    // Maker 成功紀錄的 output_hashes 必須非空並匹配實際產出檔 SHA-256
    const sha256File = (rel: string): string =>
      crypto.createHash("sha256").update(fs.readFileSync(path.join(taskDir, rel))).digest("hex");
    const makerTrace = traces.find(
      (entry) => entry.role_id === "copywriter" && entry.status === "completed",
    );
    expect(makerTrace).toBeDefined();
    expect(Object.keys(makerTrace?.output_hashes ?? {}).length).toBeGreaterThan(0);
    expect(makerTrace?.output_hashes["artifacts/copy_bundle.json"]).toBe(
      sha256File("artifacts/copy_bundle.json"),
    );
    expect(makerTrace?.output_hashes["drafts/copy_linkedin_01.md"]).toBe(
      sha256File("drafts/copy_linkedin_01.md"),
    );
    expect(makerTrace?.output_hashes["drafts/copy_threads_01.md"]).toBe(
      sha256File("drafts/copy_threads_01.md"),
    );

    const checkerCalls = mock.calls.filter((call) => call.kind === "checker");
    expect(checkerCalls).toHaveLength(1);
    expect(checkerCalls[0]?.messageCount).toBe(1);
    expect(checkerCalls[0]?.userPrompt).not.toContain("DRAFT_WRITTEN");
    expect(checkerCalls[0]?.toolNames).not.toContain("write_draft");
    expect(checkerCalls[0]?.toolNames.sort()).toEqual(["read_input", "submit_contract"]);
    expect(checkerCalls[0]?.systemPrompt).not.toContain("write_draft");
  });
});
