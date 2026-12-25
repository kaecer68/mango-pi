/**
 * 一次性 Bot Projection seed / migration CLI（Phase 1 pre-cutover；proposal §12.5）。
 *
 * 用法：
 *   npx tsx scripts/seed-bot-projections.ts [--tenants-root <dir>] [--registry-dir <dir>] [--config <path>] [--json]
 *
 * 行為（可重跑 idempotent）：
 *   1. 全域 roles → registry/bots 投影
 *   2. 每 tenant role override / custom role → tenant bot override 投影
 *   3. 每 tenant assistant_model → workspace-assistant 投影；orchestrator 留 unconfigured
 *   4. 產 inventory 報告（<tenantDir>/overrides/bots/inventory.json）
 *   5. 驗證 before/after effective execute/review 模型逐一相同；不一致回傳非 0 exit code
 * 不呼叫任何 provider API；不輸出任何金鑰（bot/role 設定本設計不含憑證）。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runBotProjectionSeed } from "../core/runtime/bot-projection";

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const args = process.argv.slice(2);
  const registryDir = path.resolve(argValue(args, "--registry-dir") ?? path.join(repoRoot, "registry"));
  const tenantsRoot = path.resolve(
    argValue(args, "--tenants-root") ??
      process.env.MANGO_TENANTS_ROOT ??
      path.resolve(repoRoot, "..", "tenants"),
  );
  const configPath = argValue(args, "--config") ?? process.env.MKT_CONFIG_PATH;
  const result = runBotProjectionSeed({
    registryDir,
    tenantsRoot,
    ...(configPath ? { configPath } : {}),
  });
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(
      [
        `registryDir=${registryDir}`,
        `tenantsRoot=${tenantsRoot}`,
        `base_written=${result.base_written.length}`,
        `tenant_written=${result.tenant_written.length}`,
        `removed=${result.removed.length}`,
        `verified=${result.verified}`,
        `mismatches=${result.mismatches.length}`,
        `pending_rebuild=${result.pending_rebuild.length}`,
        ...result.mismatches.map((m) => `MISMATCH ${m}`),
      ].join("\n") + "\n",
    );
  }
  if (!result.verified) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
