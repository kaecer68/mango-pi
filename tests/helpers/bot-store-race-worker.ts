/** Phase 2C 測試 helper：跨 process bot store 樂觀鎖競態 worker（temp tenant only）。 */
import { writeTenantBotStoreModel } from "../../core/runtime/bot-store-writes";

interface Args {
  registryDir: string;
  tenantDir: string;
  botId: string;
  model: string;
  provider?: string;
  expectedSha256?: string;
}

const args = JSON.parse(process.argv[2] ?? "{}") as Args;
(async () => {
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.RACE_DELAY_MS ?? "0")));
  try {
    const result = writeTenantBotStoreModel({
      registryDir: args.registryDir,
      tenantDir: args.tenantDir,
      botId: args.botId,
      patch: {
        model_binding: { provider: args.provider ?? "custom-openai", model: args.model, thinking: "off" },
      },
      ...(args.expectedSha256 !== undefined ? { expectedSha256: args.expectedSha256 } : {}),
    });
    process.stdout.write(
      `${JSON.stringify({ ok: true, model: result.bot.config.model_binding?.model ?? null, override_sha256: result.override_sha256 })}\n`,
    );
  } catch (error) {
    const e = error as { code?: string; statusCode?: number; message?: string };
    process.stdout.write(
      `${JSON.stringify({ ok: false, code: e.code ?? null, statusCode: e.statusCode ?? null, message: e.message ?? String(error) })}\n`,
    );
  }
})();
