import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CircuitBreaker,
  loadPricingTable,
} from "../core/runtime/circuit-breaker";
import { repoRoot } from "./helpers/test-utils";

describe("CircuitBreaker 三重獨立煞車", () => {
  it("供應商回報 cost: 0 時，maxTokens 仍可強制熔斷", () => {
    const breaker = new CircuitBreaker({
      maxTurns: 10,
      maxTokens: 1000,
      maxCostUsd: 100,
      pricing: { models: {} },
    });
    breaker.recordTurn(
      { input: 600, output: 500, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      "custom",
      "any-model",
    );
    const trip = breaker.check();
    expect(trip.tripped).toBe(true);
    expect(trip.reason).toBe("max_tokens");
    expect(breaker.getSummary().totalTokens).toBe(1100);
  });

  it("pricing.yaml USD 換算會觸發 max_cost_usd（即使 provider 回傳 0）", () => {
    const breaker = new CircuitBreaker({
      maxTurns: 10,
      maxTokens: 1_000_000,
      maxCostUsd: 0.5,
      pricing: {
        models: {
          "mock/priced-model": { input: 1000, cached: 0, output: 0 },
        },
      },
    });
    breaker.recordTurn(
      { input: 1000, output: 0, cost: { total: 0 } },
      "mock",
      "priced-model",
    );
    const trip = breaker.check();
    expect(trip.tripped).toBe(true);
    expect(trip.reason).toBe("max_cost_usd");
    expect(breaker.getSummary().estimatedUsd).toBeCloseTo(1.0, 5);
  });

  it("max_turns 熔斷", () => {
    const breaker = new CircuitBreaker({ maxTurns: 2, maxTokens: 1_000_000, maxCostUsd: 100 });
    breaker.recordTurn({ input: 10, output: 10 }, "p", "m");
    expect(breaker.check().tripped).toBe(false);
    breaker.recordTurn({ input: 10, output: 10 }, "p", "m");
    const trip = breaker.check();
    expect(trip.tripped).toBe(true);
    expect(trip.reason).toBe("max_turns");
  });

  it("未知模型 + providerReported=0 + default 單價表 → 套用 default 單價估算", () => {
    const breaker = new CircuitBreaker({
      maxTurns: 10,
      maxTokens: 1_000_000,
      maxCostUsd: 100,
      pricing: {
        models: {
          default: { input: 1000, cached: 100, output: 2000 },
        },
      },
    });
    breaker.recordTurn(
      { input: 1000, output: 500, cacheRead: 0, cost: { total: 0 } },
      "unknown-provider",
      "unknown-model",
    );
    // 1000/1e6*1000 + 500/1e6*2000 = 1 + 1 = 2 USD
    expect(breaker.getSummary().estimatedUsd).toBeCloseTo(2.0, 6);
  });

  it("未知模型 + providerReported>0 時優先採 provider 回報，不套 default", () => {
    const breaker = new CircuitBreaker({
      maxTurns: 10,
      maxTokens: 1_000_000,
      maxCostUsd: 100,
      pricing: { models: { default: { input: 1000, cached: 0, output: 2000 } } },
    });
    breaker.recordTurn(
      { input: 1000, output: 500, cost: { total: 0.75 } },
      "unknown-provider",
      "unknown-model",
    );
    expect(breaker.getSummary().estimatedUsd).toBeCloseTo(0.75, 6);
  });

  it("pricing.models 為空物件時未知模型 providerReported=0 維持 0", () => {
    const breaker = new CircuitBreaker({
      maxTurns: 10,
      maxTokens: 1_000_000,
      maxCostUsd: 100,
      pricing: { models: {} },
    });
    breaker.recordTurn(
      { input: 1000, output: 500, cost: { total: 0 } },
      "unknown-provider",
      "unknown-model",
    );
    expect(breaker.getSummary().estimatedUsd).toBe(0);
  });

  it("pricing.yaml 可載入且含 default 與常見模型", () => {
    const table = loadPricingTable(path.join(repoRoot(), "pricing.yaml"));
    expect(table.models.default).toBeDefined();
    expect(table.models["anthropic/claude-sonnet-4-5"]).toBeDefined();
    expect(table.models["mock/mock-model"]).toBeDefined();
  });

  it("usageRecords 記錄 provider/model/token 欄位供 trace 與 M2 ledger", () => {
    const breaker = new CircuitBreaker({ maxTurns: 5, maxTokens: 10000, maxCostUsd: 10 });
    breaker.recordTurn({ input: 100, output: 20, cacheRead: 5, cost: { total: 0 } }, "p", "m", "role-x");
    const summary = breaker.getSummary();
    expect(summary.usageRecords).toHaveLength(1);
    expect(summary.usageRecords[0]).toMatchObject({
      roleId: "role-x",
      provider: "p",
      model: "m",
      inputTokens: 100,
      outputTokens: 20,
      cachedTokens: 5,
      mediaUnits: 0,
    });
  });
});
