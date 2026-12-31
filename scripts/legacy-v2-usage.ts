/**
 * W6：legacy `/api/harness/v2/*` 使用觀察摘要。
 *
 * 用法：npx tsx scripts/legacy-v2-usage.ts --root <tenantsRoot> [--json]
 * 只讀 `.legacy-v2-usage.jsonl`，不呼叫 API、不改 tenant 設定。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { legacyV2UsagePath, summarizeLegacyV2Usage } from "../core/runtime/legacy-v2-usage";

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index >= 0 && index + 1 < args.length) return args[index + 1];
  return undefined;
}

function main(): void {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const args = process.argv.slice(2);
  const root = path.resolve(
    argValue(args, "--root") ??
      process.env.MKT_TENANTS_ROOT ??
      path.resolve(repoRoot, "..", "tenants"),
  );
  const summary = summarizeLegacyV2Usage(root);
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ log: legacyV2UsagePath(root), ...summary }, null, 2)}\n`);
    return;
  }
  const lines = [
    `Legacy v2 使用觀察：root=${root}`,
    `log=${legacyV2UsagePath(root)}`,
    `total=${summary.total} first_seen=${summary.first_seen ?? "—"} last_seen=${summary.last_seen ?? "—"}`,
    `unique_clients=${summary.unique_clients.length ? summary.unique_clients.join(",") : "—"}`,
    "by_path:",
    ...(Object.keys(summary.by_path).length
      ? Object.entries(summary.by_path).map(([key, count]) => `  - ${key}: ${count}`)
      : ["  - （尚無呼叫證據）"]),
    "by_tenant:",
    ...(Object.keys(summary.by_tenant).length
      ? Object.entries(summary.by_tenant).map(([key, count]) => `  - ${key}: ${count}`)
      : ["  - （尚無資料）"]),
    "by_day:",
    ...(Object.keys(summary.by_day).length
      ? Object.entries(summary.by_day).sort().map(([key, count]) => `  - ${key}: ${count}`)
      : ["  - （尚無資料）"]),
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
