#!/usr/bin/env tsx
/**
 * Phase 2C：bot authority cutover CLI（proposal §12.2 / §12.3 / §12.6）。
 *
 * 安全預設：
 * - 不帶確認旗標時只做唯讀（status/check）或不執行；破壞性操作（drain/apply/reverse）一律拒絕。
 * - 破壞性操作需要兩個獨立旗標：
 *     apply   → --confirm-cutover + env MANGO_BOT_CUTOVER_CONFIRM=1（可加 --drain）
 *     drain   → --confirm-cutover + env MANGO_BOT_CUTOVER_CONFIRM=1
 *     reverse → --confirm-reverse + env MANGO_BOT_CUTOVER_CONFIRM=1
 * - 不呼叫任何 provider、不輸出任何憑證；destructive 範圍由 --tenants-root / --registry-dir 決定。
 * - 測試只用 temp dir；真實執行必須依 docs/ROLE-AGENT-BOT-CUTOVER-RUNBOOK.md 的 gates 與明確批准（2026-12-26 已對 self-portfolio 執行一次 cutover）。
 *
 * 用法：
 *   tsx scripts/bot-cutover.ts status  --tenants-root <dir> --registry-dir <dir> [--config <file>]
 *   tsx scripts/bot-cutover.ts check   --tenants-root <dir> --registry-dir <dir> [--config <file>] [--pending-proposals N]
 *   tsx scripts/bot-cutover.ts cutoff  --tenants-root <dir> --registry-dir <dir> [--confirm-cutover] [--operator <name>]
 *   tsx scripts/bot-cutover.ts backup  --tenants-root <dir> --registry-dir <dir> [--config <file>]
 *   tsx scripts/bot-cutover.ts drain   --tenants-root <dir> --registry-dir <dir> [--confirm-cutover]
 *   tsx scripts/bot-cutover.ts apply   --tenants-root <dir> --registry-dir <dir> [--config <file>] [--confirm-cutover] [--drain] [--operator <name>]
 *   tsx scripts/bot-cutover.ts reverse --tenants-root <dir> --registry-dir <dir> [--config <file>] [--confirm-reverse] [--backup-dir <dir>] [--operator <name>]
 */
import process from "node:process";
import {
  BotCutoverError,
  applyBotCutover,
  checkBotCutoverReadiness,
  createBotCutoverBackup,
  cutoffLegacyProposalsForCutover,
  drainBotCutoverInFlightJobs,
  reverseBotCutover,
} from "../core/runtime/bot-cutover";
import {
  listLegacyPendingProposals,
  readBotCutoverPreparing,
  readBotCutoverState,
  resolveBotAuthorityMode,
} from "../core/runtime/bot-cutover-state";

interface Args {
  command: string;
  tenantsRoot?: string;
  registryDir?: string;
  configPath?: string;
  operator?: string;
  backupDir?: string;
  pendingProposals: number;
  confirmCutover: boolean;
  confirmReverse: boolean;
  drain: boolean;
  discardCutoverChanges: boolean;
}

function parseArgs(argv: string[]): Args {
  const [command = "status", ...rest] = argv;
  const args: Args = {
    command,
    pendingProposals: 0,
    confirmCutover: false,
    confirmReverse: false,
    drain: false,
    discardCutoverChanges: false,
  };
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    const next = (): string => {
      const value = rest[i + 1];
      if (!value || value.startsWith("--")) throw new Error(`缺少 ${token} 的值`);
      i += 1;
      return value;
    };
    switch (token) {
      case "--tenants-root":
        args.tenantsRoot = next();
        break;
      case "--registry-dir":
        args.registryDir = next();
        break;
      case "--config":
        args.configPath = next();
        break;
      case "--operator":
        args.operator = next();
        break;
      case "--backup-dir":
        args.backupDir = next();
        break;
      case "--pending-proposals":
        args.pendingProposals = Number(next());
        break;
      case "--confirm-cutover":
        args.confirmCutover = true;
        break;
      case "--confirm-reverse":
        args.confirmReverse = true;
        break;
      case "--drain":
        args.drain = true;
        break;
      case "--discard-cutover-changes":
        args.discardCutoverChanges = true;
        break;
      case "--help":
      case "-h":
        args.command = "help";
        break;
      default:
        throw new Error(`未知參數：${token}`);
    }
  }
  return args;
}

const USAGE = `bot-cutover <status|check|cutoff|backup|drain|apply|reverse> --tenants-root <dir> --registry-dir <dir> [options]`;

function requirePaths(args: Args): { tenantsRoot: string; registryDir: string } {
  if (!args.tenantsRoot || !args.registryDir) {
    throw new Error(`必須提供 --tenants-root 與 --registry-dir（不猜測路徑，避免誤觸真實 tenant）。\n${USAGE}`);
  }
  return { tenantsRoot: args.tenantsRoot, registryDir: args.registryDir };
}

function print(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

function exitCode(code: number): void {
  process.exitCode = code;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === "help" || args.command === "--help") {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const { tenantsRoot, registryDir } = requirePaths(args);
  const envConfirm = process.env.MANGO_BOT_CUTOVER_CONFIRM === "1";

  switch (args.command) {
    case "status": {
      const read = readBotCutoverState(tenantsRoot);
      const mode = resolveBotAuthorityMode(tenantsRoot);
      const preparing = readBotCutoverPreparing(tenantsRoot);
      const pendingRegistry = listLegacyPendingProposals(tenantsRoot);
      print({
        mode: mode === "cutover_valid" ? "cutover" : mode === "invalid" ? "invalid" : "pre-cutover",
        valid: read.valid,
        preparing: preparing ? { cutover_id: preparing.cutover_id, started_at: preparing.started_at } : null,
        legacy_pending: pendingRegistry.count,
        state: read.state
          ? {
              cutover_id: read.state.cutover_id,
              cutover_at: read.state.cutover_at,
              cutover_epoch: read.state.cutover_epoch,
              tenants: read.state.tenants,
              backup_dir: read.state.backup_dir,
              manifest_sha256: read.state.manifest_sha256,
              decisions: read.state.decisions,
            }
          : null,
        ...(read.error ? { error: read.error } : {}),
      });
      return;
    }
    case "check": {
      const result = checkBotCutoverReadiness({
        registryDir,
        tenantsRoot,
        ...(args.configPath ? { configPath: args.configPath } : {}),
        pendingLegacyProposals: args.pendingProposals,
      });
      print(result);
      exitCode(result.ok ? 0 : 1);
      return;
    }
    case "cutoff": {
      if (!args.confirmCutover || !envConfirm) {
        print({
          dry_run: true,
          action: "cutoff",
          message:
            "cutoff（全域停寫＋封存舊 pending）被拒絕：需要 --confirm-cutover 且環境變數 MANGO_BOT_CUTOVER_CONFIRM=1。",
          legacy_pending: listLegacyPendingProposals(tenantsRoot).ids,
        });
        exitCode(2);
        return;
      }
      try {
        const result = cutoffLegacyProposalsForCutover({
          tenantsRoot,
          ...(args.operator ? { operator: args.operator } : {}),
        });
        print({
          ok: true,
          cutover_epoch: result.cutover_epoch,
          archived_pending: result.archived_pending,
          archive_dir: result.archive_dir,
          preparing: result.preparing,
        });
      } catch (error) {
        const e = error as { statusCode?: number; code?: string; message?: string };
        if (typeof e.statusCode === "number") {
          print({ ok: false, code: e.code ?? "CUTOFF_FAILED", message: e.message });
          exitCode(1);
          return;
        }
        throw error;
      }
      return;
    }
    case "backup": {
      const result = createBotCutoverBackup({
        registryDir,
        tenantsRoot,
        ...(args.configPath ? { configPath: args.configPath } : {}),
      });
      print({
        cutover_id: result.cutover_id,
        backup_dir: result.backup_dir_rel,
        manifest_sha256: result.manifest_sha256,
        files: result.manifest.files.length,
        assistant_model: result.manifest.assistant_model,
        excluded: result.manifest.excluded,
      });
      return;
    }
    case "drain": {
      if (!args.confirmCutover || !envConfirm) {
        print({
          dry_run: true,
          action: "drain",
          message:
            "破壞性操作被拒絕：需要 --confirm-cutover 且環境變數 MANGO_BOT_CUTOVER_CONFIRM=1（不自動對任何 tenant 執行）。",
        });
        exitCode(2);
        return;
      }
      if (!readBotCutoverPreparing(tenantsRoot)) {
        print({ ok: false, code: "CUTOVER_PREPARING_REQUIRED", message: "drain 前必須先執行 cutoff（寫入 preparing marker）；未執行任何變更。" });
        exitCode(1);
        return;
      }
      const result = drainBotCutoverInFlightJobs({ tenantsRoot });
      print(result);
      return;
    }
    case "apply": {
      if (!args.confirmCutover || !envConfirm) {
        const check = checkBotCutoverReadiness({
          registryDir,
          tenantsRoot,
          ...(args.configPath ? { configPath: args.configPath } : {}),
          pendingLegacyProposals: args.pendingProposals,
        });
        print({
          dry_run: true,
          action: "apply",
          message:
            "破壞性操作被拒絕：需要 --confirm-cutover 且環境變數 MANGO_BOT_CUTOVER_CONFIRM=1；以下為唯讀前置檢查結果。",
          check,
        });
        exitCode(check.ok ? 2 : 1);
        return;
      }
      try {
        const result = applyBotCutover({
          registryDir,
          tenantsRoot,
          ...(args.configPath ? { configPath: args.configPath } : {}),
          confirm: true,
          ...(args.operator ? { operator: args.operator } : {}),
          drain: args.drain,
          pendingLegacyProposals: args.pendingProposals,
        });
        print({
          ok: true,
          cutover_id: result.state.cutover_id,
          cutover_epoch: result.state.cutover_epoch,
          tenants: result.state.tenants,
          backup_dir: result.state.backup_dir,
          manifest_sha256: result.state.manifest_sha256,
          drained_jobs: result.drain.total,
          audit_file: result.audit_file,
        });
      } catch (error) {
        if (error instanceof BotCutoverError) {
          print({ ok: false, code: error.code, message: error.message, blockers: error.blockers ?? [] });
          exitCode(1);
          return;
        }
        throw error;
      }
      return;
    }
    case "reverse": {
      if (!args.confirmReverse || !envConfirm) {
        print({
          dry_run: true,
          action: "reverse",
          message:
            "反向遷移被拒絕：需要 --confirm-reverse 且環境變數 MANGO_BOT_CUTOVER_CONFIRM=1（不得自動回滾）。",
        });
        exitCode(2);
        return;
      }
      try {
        const result = reverseBotCutover({
          registryDir,
          tenantsRoot,
          ...(args.configPath ? { configPath: args.configPath } : {}),
          confirm: true,
          ...(args.operator ? { operator: args.operator } : {}),
          ...(args.backupDir ? { backupDir: args.backupDir } : {}),
          ...(args.discardCutoverChanges ? { discardCutoverChanges: true } : {}),
        });
        const ok = result.post_reverse_seed === null || result.post_reverse_seed.verified === true;
        print({ ok, ...result });
        if (!ok) exitCode(1);
      } catch (error) {
        if (error instanceof BotCutoverError) {
          print({ ok: false, code: error.code, message: error.message });
          exitCode(1);
          return;
        }
        throw error;
      }
      return;
    }
    default:
      throw new Error(`未知指令：${args.command}\n${USAGE}`);
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
