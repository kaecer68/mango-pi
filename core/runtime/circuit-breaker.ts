import fs from "node:fs";
import { parse as parseYaml } from "yaml";

export interface ModelPrice {
  input: number;
  cached: number;
  output: number;
}

export interface PricingTable {
  models: Record<string, ModelPrice>;
}

export interface UsageLike {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cached?: number;
  cost?: { total?: number } | number;
}

export interface UsageRecord {
  timestamp: string;
  roleId?: string;
  provider: string;
  model: string;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  mediaUnits: number;
  estimatedUsd: number;
  providerReportedUsd?: number;
  raw?: UsageLike;
}

export interface CircuitBreakerConfig {
  maxTurns?: number;
  maxTokens?: number;
  maxCostUsd?: number;
}

export interface CircuitBreakerOptions extends CircuitBreakerConfig {
  pricing?: PricingTable;
}

export type CircuitBreakerReason = "max_turns" | "max_tokens" | "max_cost_usd";

export interface CircuitBreakerTrip {
  tripped: boolean;
  reason?: CircuitBreakerReason;
  detail?: string;
}

export interface CircuitBreakerSummary {
  turns: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedUsd: number;
  limits: { maxTurns: number; maxTokens: number; maxCostUsd: number };
  usageRecords: UsageRecord[];
}

export function loadPricingTable(filePath: string): PricingTable {
  const raw = parseYaml(fs.readFileSync(filePath, "utf8")) as Partial<PricingTable> | null;
  if (!raw || typeof raw !== "object" || !raw.models) {
    return { models: {} };
  }
  const models: Record<string, ModelPrice> = {};
  for (const [key, value] of Object.entries(raw.models)) {
    if (!value || typeof value !== "object") continue;
    const v = value as unknown as Record<string, unknown>;
    models[key] = {
      input: Number(v.input ?? 0),
      cached: Number(v.cached ?? v.cacheRead ?? 0),
      output: Number(v.output ?? 0),
    };
  }
  return { models };
}

export class CircuitBreaker {
  readonly maxTurns: number;
  readonly maxTokens: number;
  readonly maxCostUsd: number;
  readonly pricing?: PricingTable;
  private turns = 0;
  private inputTokens = 0;
  private cachedTokens = 0;
  private outputTokens = 0;
  private costUsd = 0;
  private readonly usageRecords: UsageRecord[] = [];
  private trippedState: CircuitBreakerTrip = { tripped: false };

  constructor(options: CircuitBreakerOptions = {}) {
    this.maxTurns = options.maxTurns ?? Number(process.env.MKT_DEFAULT_MAX_TURNS ?? 8);
    this.maxTokens = options.maxTokens ?? Number(process.env.MKT_DEFAULT_MAX_TOKENS ?? 150000);
    this.maxCostUsd = options.maxCostUsd ?? Number(process.env.MKT_DEFAULT_MAX_COST_USD ?? 0.5);
    this.pricing = options.pricing;
  }

  recordTurn(usage: UsageLike | undefined, provider: string, model: string, roleId?: string): void {
    this.turns += 1;
    const u = usage ?? {};
    const input = Number(u.input ?? 0) || 0;
    const output = Number(u.output ?? 0) || 0;
    const cacheRead = Number(u.cacheRead ?? u.cached ?? 0) || 0;
    const cacheWrite = Number(u.cacheWrite ?? 0) || 0;
    const providerReported =
      typeof u.cost === "number" ? u.cost : Number(u.cost?.total ?? 0) || 0;

    this.inputTokens += input;
    this.outputTokens += output;
    this.cachedTokens += cacheRead;

    const explicitPrice = this.findPrice(provider, model);
    const defaultPrice = this.pricing?.models?.default;
    const price =
      explicitPrice ?? (providerReported > 0 ? undefined : defaultPrice);
    let turnUsd: number;
    if (price) {
      turnUsd =
        (input * price.input +
          cacheRead * price.cached +
          cacheWrite * price.input +
          output * price.output) /
        1_000_000;
    } else {
      turnUsd = providerReported;
    }
    this.costUsd += turnUsd;

    this.usageRecords.push({
      timestamp: new Date().toISOString(),
      roleId,
      provider,
      model,
      inputTokens: input,
      cachedTokens: cacheRead,
      outputTokens: output,
      mediaUnits: 0,
      estimatedUsd: turnUsd,
      providerReportedUsd: providerReported,
      raw: usage,
    });
    this.trippedState = this.computeTrip();
  }

  private findPrice(provider: string, model: string): ModelPrice | undefined {
    if (!this.pricing?.models) return undefined;
    const models = this.pricing.models;
    const candidates = [`${provider}/${model}`, model];
    // 允許 provider 為別名或以 / 分隔的情況
    if (provider.includes("/")) candidates.push(`${provider}/${model}`);
    for (const key of candidates) {
      if (models[key]) return models[key];
    }
    return undefined;
  }

  private computeTrip(): CircuitBreakerTrip {
    const totalTokens = this.inputTokens + this.outputTokens;
    if (this.turns >= this.maxTurns) {
      return {
        tripped: true,
        reason: "max_turns",
        detail: `已達 max_turns 上限（${this.turns}/${this.maxTurns} 回合）`,
      };
    }
    if (totalTokens >= this.maxTokens) {
      return {
        tripped: true,
        reason: "max_tokens",
        detail: `已達 max_tokens 上限（${totalTokens}/${this.maxTokens} tokens）`,
      };
    }
    if (this.costUsd >= this.maxCostUsd) {
      return {
        tripped: true,
        reason: "max_cost_usd",
        detail: `已達 max_cost_usd 上限（US$${this.costUsd.toFixed(6)}/US$${this.maxCostUsd}）`,
      };
    }
    return { tripped: false };
  }

  check(): CircuitBreakerTrip {
    const current = this.computeTrip();
    this.trippedState = current;
    return current;
  }

  getSummary(): CircuitBreakerSummary {
    return {
      turns: this.turns,
      inputTokens: this.inputTokens,
      cachedTokens: this.cachedTokens,
      outputTokens: this.outputTokens,
      totalTokens: this.inputTokens + this.outputTokens,
      estimatedUsd: this.costUsd,
      limits: {
        maxTurns: this.maxTurns,
        maxTokens: this.maxTokens,
        maxCostUsd: this.maxCostUsd,
      },
      usageRecords: [...this.usageRecords],
    };
  }

  getLastTrip(): CircuitBreakerTrip {
    return this.trippedState;
  }
}
