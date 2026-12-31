/**
 * W6：legacy `/api/harness/v2/*` 使用觀察（active-client 證據收集）。
 *
 * - 只記錄 method / path / status / tenant / 可選 client 提示與 UA 單向短 hash。
 * - 不記錄 request body、header 原值、query 全量或任何憑證。
 * - append-only JSONL，放在 tenantsRoot 根目錄 `.legacy-v2-usage.jsonl`；單檔超過 5MB 輪替。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface LegacyV2UsageRecord {
  at: string;
  method: string;
  path: string;
  status: number;
  tenant: string | null;
  client: string | null;
  user_agent_hash: string | null;
}

export interface LegacyV2UsageSummary {
  total: number;
  first_seen: string | null;
  last_seen: string | null;
  unique_clients: string[];
  by_path: Record<string, number>;
  by_tenant: Record<string, number>;
  by_status: Record<string, number>;
  by_day: Record<string, number>;
}

const MAX_LOG_BYTES = 5 * 1024 * 1024;

export function legacyV2UsagePath(tenantsRoot: string): string {
  return path.join(path.resolve(tenantsRoot), ".legacy-v2-usage.jsonl");
}

function safeClientLabel(value: string | undefined | null): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) return null;
  const cleaned = trimmed.replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 64);
  return cleaned || "unknown";
}

function uaHash(value: string | undefined | null): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) return null;
  return crypto.createHash("sha256").update(trimmed).digest("hex").slice(0, 12);
}

export function recordLegacyV2Usage(
  tenantsRoot: string,
  input: {
    method: string;
    path: string;
    status: number;
    tenant?: string | null;
    clientLabel?: string | null;
    userAgent?: string | null;
    now?: string;
  },
): void {
  try {
    const root = path.resolve(tenantsRoot);
    if (!fs.existsSync(root)) return;
    const file = legacyV2UsagePath(root);
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > MAX_LOG_BYTES) {
        fs.renameSync(file, `${file}.1`);
      }
    } catch {
      // 輪替失敗不阻擋啟動與 request
    }
    const normalizedPath = String(input.path || "").split("?")[0].slice(0, 240);
    const record: LegacyV2UsageRecord = {
      at: input.now ?? new Date().toISOString(),
      method: String(input.method || "GET").toUpperCase().slice(0, 16),
      path: normalizedPath,
      status: Number.isInteger(input.status) ? input.status : 0,
      tenant: typeof input.tenant === "string" && input.tenant.trim() ? input.tenant.trim().slice(0, 120) : null,
      client: safeClientLabel(input.clientLabel),
      user_agent_hash: uaHash(input.userAgent),
    };
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    // 觀察失敗不得影響 API。
  }
}

export function summarizeLegacyV2Usage(
  tenantsRoot: string,
  options: { now?: Date } = {},
): LegacyV2UsageSummary {
  const file = legacyV2UsagePath(tenantsRoot);
  const rows: LegacyV2UsageRecord[] = [];
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, "utf8");
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as LegacyV2UsageRecord;
        if (parsed && typeof parsed.path === "string" && typeof parsed.at === "string") {
          rows.push(parsed);
        }
      } catch {
        // 略過壞行，不讓單一壞 record 阻擋整個 summary
      }
    }
  }
  const byPath: Record<string, number> = {};
  const byTenant: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  const byDay: Record<string, number> = {};
  const clients = new Set<string>();
  let first: string | null = null;
  let last: string | null = null;
  for (const row of rows) {
    byPath[row.path] = (byPath[row.path] ?? 0) + 1;
    const tenant = row.tenant ?? "(unknown)";
    byTenant[tenant] = (byTenant[tenant] ?? 0) + 1;
    const status = String(row.status ?? 0);
    byStatus[status] = (byStatus[status] ?? 0) + 1;
    const day = row.at.slice(0, 10);
    byDay[day] = (byDay[day] ?? 0) + 1;
    if (row.client) clients.add(row.client);
    if (!first || row.at < first) first = row.at;
    if (!last || row.at > last) last = row.at;
  }
  return {
    total: rows.length,
    first_seen: first,
    last_seen: last,
    unique_clients: [...clients].sort(),
    by_path: byPath,
    by_tenant: byTenant,
    by_status: byStatus,
    by_day: byDay,
  };
}
