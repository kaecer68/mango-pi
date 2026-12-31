/**
 * W3：角色模型就緒檢查 CLI（不呼叫 provider completion、不輸出任何金鑰）。
 *
 * 用法：
 *   npx tsx scripts/role-readiness.ts --root <tenantsDir> --tenant <tenant> [--json]
 *     [--registry-dir <dir>] [--config <path>] [--credentials <path>] [--model-cache <path>]
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCatalogConfigPath, resolveModelCatalogCachePath } from "../core/runtime/model-catalog";
import { resolveCredentialsPath } from "../core/runtime/credentials-store";
import {
  buildRoleReadinessReport,
  OFFICIAL_ROLE_REFS,
  type BuildRoleReadinessOptions,
  type RoleReadinessItem,
  type RoleReadinessReport,
  type RoleReadinessStatus,
} from "../core/runtime/role-readiness";

export * from "../core/runtime/role-readiness";

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index >= 0 && index + 1 < args.length) return args[index + 1];
  return undefined;
}

function printHumanReport(report: RoleReadinessReport): void {
  const lines = [
    `角色模型就緒檢查：tenant=${report.tenant}`,
    `就緒 ${report.summary.ready}/${report.summary.total}；待處理 ${report.summary.blocked}`,
    "供應商（不顯示金鑰）：",
    ...(report.providers.length > 0
      ? report.providers.map(
          (provider) =>
            `  - ${provider.id}: selected=${
              provider.credential_ready ? "ready" : "missing_credential"
            } models=${provider.enabled_llm_model_count}`,
        )
      : ["  - （尚未設定供應商）"]),
    "角色：",
    ...report.roles.map((role) => {
      const mark = role.status === "ready" ? "✓" : "!";
      const binding = role.model_binding
        ? `${role.model_binding.provider}/${role.model_binding.model}`
        : "未綁定";
      return `  ${mark} ${role.role_ref}（${role.display_name}）｜${role.status}｜${binding}｜下一步：${role.next_step}${
        role.warnings.length > 0 ? `｜注意：${role.warnings.join(" ")}` : ""
      }`;
    }),
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

function main(): void {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const args = process.argv.slice(2);
  const tenant = argValue(args, "--tenant");
  if (!tenant) {
    process.stderr.write("需要 --tenant <slug>\n");
    process.exitCode = 1;
    return;
  }
  const tenantsRoot = path.resolve(
    argValue(args, "--root") ??
      process.env.MKT_TENANTS_ROOT ??
      path.resolve(repoRoot, "..", "tenants"),
  );
  const registryDir = path.resolve(
    argValue(args, "--registry-dir") ?? path.join(repoRoot, "registry"),
  );
  const report = buildRoleReadinessReport({
    tenant,
    tenantsRoot,
    registryDir,
    configPath: argValue(args, "--config") ?? resolveCatalogConfigPath(),
    credentialsPath: argValue(args, "--credentials") ?? resolveCredentialsPath(),
    modelCatalogCachePath:
      argValue(args, "--model-cache") ?? resolveModelCatalogCachePath(),
  });
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    printHumanReport(report);
  }
  if (report.summary.blocked > 0) process.exitCode = 2;
}

const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedFile && invokedFile === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
