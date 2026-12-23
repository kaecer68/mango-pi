import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { runDeterministicGate, type Fetcher } from "../core/gates/deterministic-gate";
import { Workspace } from "../core/tenant/workspace";
import { repoRoot } from "./helpers/test-utils";

let workspace: Workspace;
let rules: any;
let brand: any;

beforeAll(() => {
  workspace = new Workspace(path.join(repoRoot(), "examples"), path.join(repoRoot(), "registry"));
  rules = workspace.loadGateRules("demo-tenant", "nordic-roast");
  brand = workspace.loadBrand("demo-tenant", "nordic-roast");
});

async function run(content: string, channel?: string, fetcher?: Fetcher) {
  return runDeterministicGate({
    rules,
    brand,
    documents: [{ path: "drafts/test.md", content, channel }],
    channel,
    ...(fetcher ? { fetcher } : {}),
  });
}

describe("Gate 1A 真實 nordic-roast gate-rules", () => {
  it("否定詞豁免：「我們不保證排名」通過並記 INFO", async () => {
    const result = await run("我們不保證排名，只提供可驗證的技術證據。");
    expect(result.blockingCount).toBe(0);
    expect(result.verdict).not.toBe("BLOCK");
    const exempt = result.checks.find((c) => c.id === "banned_word_negation_exempt");
    expect(exempt).toBeDefined();
    expect(exempt?.severity).toBe("INFO");
  });

  it("「保證排名第一」無否定詞 → BLOCK", async () => {
    const result = await run("保證排名第一，現在就開始。");
    expect(result.verdict).toBe("BLOCK");
    const blocked = result.checks.find((c) => c.id === "banned_word" && c.severity === "BLOCK");
    expect(blocked).toBeDefined();
  });

  it("「舊包裝名」即使加否定詞仍零容忍 BLOCK", async () => {
    const result = await run("這不是舊包裝名，而是新的品牌名稱。");
    expect(result.verdict).toBe("BLOCK");
    const zero = result.checks.find((c) => c.id === "zero_tolerance_term");
    expect(zero).toBeDefined();
    expect(zero?.severity).toBe("BLOCK");
  });

  it("命中 planned_urls 白名單直接放行且不打網路", async () => {
    let called = 0;
    const fetcher: Fetcher = () => {
      called += 1;
      return { status: 500 };
    };
    const result = await run("查看 北歐烘焙體驗盒範本：https://nordic-roast.example/box", undefined, fetcher);
    expect(called).toBe(0);
    expect(result.verdict).toBe("PASS");
    expect(result.checks.some((c) => c.id === "link_planned_url" && c.severity === "INFO")).toBe(true);
  });

  it("404 與 DNS 解析失敗 → BLOCK", async () => {
    const r404 = await run("更多說明：https://example.com/missing-page", undefined, () => ({ status: 404 }));
    expect(r404.verdict).toBe("BLOCK");
    expect(r404.checks.some((c) => c.id === "link_404")).toBe(true);

    const dnsError = Object.assign(new Error("getaddrinfo ENOTFOUND bad.example"), { code: "ENOTFOUND" });
    const rDns = await run("更多說明：https://bad.example/page", undefined, () => {
      throw dnsError;
    });
    expect(rDns.verdict).toBe("BLOCK");
    expect(rDns.checks.some((c) => c.id === "link_dns_error")).toBe(true);
  });

  it("403 / 429 / timeout → WARN 不阻擋", async () => {
    const r403 = await run("更多說明：https://example.com/a", undefined, () => ({ status: 403 }));
    expect(r403.verdict).toBe("WARN");
    expect(r403.blockingCount).toBe(0);
    expect(r403.warnCount).toBeGreaterThan(0);

    const r429 = await run("更多說明：https://example.com/b", undefined, () => ({ status: 429 }));
    expect(r429.verdict).toBe("WARN");
    expect(r429.blockingCount).toBe(0);

    const timeoutError = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
    const rTimeout = await run("更多說明：https://example.com/c", undefined, () => {
      throw timeoutError;
    });
    expect(rTimeout.verdict).toBe("WARN");
    expect(rTimeout.blockingCount).toBe(0);
    expect(rTimeout.checks.some((c) => c.id === "link_timeout")).toBe(true);
  });

  it("禁發渠道 short_video 與超過字數上限皆 BLOCK", async () => {
    const rChannel = await run("提供可驗證的技術證據。", "short_video");
    expect(rChannel.verdict).toBe("BLOCK");
    expect(rChannel.checks.some((c) => c.id === "blocked_channel")).toBe(true);

    const longContent = "技術證據".repeat(100);
    const rLength = await run(longContent, "x");
    expect(rLength.verdict).toBe("BLOCK");
    expect(rLength.checks.some((c) => c.id === "channel_max_length")).toBe(true);
  });

  it("evidence 片段在禁用詞緊鄰 URL 時保留完整 URL 不從中間截斷", async () => {
    const result = await run(
      "方案與價格：https://nordic-roast.example/pricing 保證第一名",
      undefined,
      () => ({ status: 200 }),
    );
    expect(result.verdict).toBe("BLOCK");
    const blocked = result.checks.find((c) => c.id === "banned_word" && c.severity === "BLOCK");
    expect(blocked).toBeDefined();
    expect(blocked?.evidence).toContain("https://nordic-roast.example/pricing");
    expect(blocked?.evidence).toContain("保證第一名");
  });
});
