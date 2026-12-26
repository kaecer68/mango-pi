/**
 * 多 process / crash 反例測試 worker：直接呼叫 executeBotChat（mock responder，不連網）。
 * 參數以 JSON 傳入 argv[2]；stdout 最後一行輸出 JSON 結果。
 */
import fs from "node:fs";
import { executeBotChat, type BotChatResponder } from "../../core/runtime/bot-chat";

interface WorkerArgs {
  tenant: string;
  botId: string;
  conversationId: string;
  message: string;
  idempotencyKey: string;
  registryDir: string;
  tenantsRoot: string;
  configPath: string;
  credentialsPath: string;
  counterFile: string;
  delayMs?: number;
  crash?: boolean;
  leaseTtlMs?: number;
}

async function main(): Promise<void> {
  const args = JSON.parse(process.argv[2] ?? "{}") as WorkerArgs;
  const responder: BotChatResponder = async (input) => {
    fs.appendFileSync(args.counterFile, `${process.pid}:${input.request_id}\n`, "utf8");
    if (args.crash) {
      // 真 subprocess crash：provider 呼叫已發生／journal 已 started，尚未 commit。
      process.exit(97);
    }
    await new Promise((resolve) => setTimeout(resolve, args.delayMs ?? 300));
    return {
      text: `ok:${input.message}`,
      responder_mode: "model",
      usage: { input_tokens: 2, cached_tokens: 0, output_tokens: 1, estimated_usd: 0.01 },
    };
  };
  try {
    const result = await executeBotChat({
      tenant: args.tenant,
      botId: args.botId,
      conversationId: args.conversationId,
      message: args.message,
      idempotencyKey: args.idempotencyKey,
      ...(args.leaseTtlMs !== undefined ? { leaseTtlMs: args.leaseTtlMs } : {}),
      registryDir: args.registryDir,
      tenantsRoot: args.tenantsRoot,
      configPath: args.configPath,
      providerOptions: {
        configPath: args.configPath,
        credentialsPath: args.credentialsPath,
        env: {},
      },
      responder,
    });
    process.stdout.write(`${JSON.stringify({ ok: true, status: result.status, body: result.body })}\n`);
  } catch (error) {
    const httpError = error as { statusCode?: number; code?: string; message?: string };
    process.stdout.write(
      `${JSON.stringify({
        ok: false,
        status: httpError.statusCode ?? 500,
        code: httpError.code ?? null,
        error: httpError.message ?? String(error),
      })}\n`,
    );
  }
}

void main();
