import fs from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import type { ApiDeps } from "./deps";
import {
  apiError,
  readExpectedSha256,
  readJsonBody,
  requireParam,
} from "./utils";
import {
  buildProviderCenterSnapshot,
  createCustomProvider,
  probeProviderModels,
  providerExists,
  refreshProviderModels,
  resetProviderConfig,
  testProviderConnection,
  resolveCatalogConfigPath,
  updateModelSlots,
  updateProviderConfig,
  type ProviderCenterOptions,
} from "../../core/runtime/model-catalog";
import {
  getProviderDefinition,
} from "../../core/runtime/provider-registry";
import { saveProviderCredential } from "../../core/runtime/credentials-store";
import { writeAssistantModelWithProjection } from "../../core/runtime/bot-projection";
import { isBotCutoverActive } from "../../core/runtime/bot-cutover-state";
import { listCutoverTenants } from "../../core/runtime/bot-cutover";
import {
  BotStoreWriteError,
  writeTenantBotStoreModelBatch,
} from "../../core/runtime/bot-store-writes";
import { assertBotStoreWriteAllowed } from "../../core/runtime/bot-cutover-state";
import { withDeploymentLock, ProcessLockBusyError } from "../../core/runtime/bot-cutover-lock";
import crypto from "node:crypto";
import { validateBotModelBinding } from "../../shared/bot-model-binding";
import { findProviderReferences } from "../../core/runtime/provider-usage";

function centerOptions(deps: ApiDeps): ProviderCenterOptions {
  return {
    ...(deps.configPath ? { configPath: deps.configPath } : {}),
    ...(deps.credentialsPath ? { credentialsPath: deps.credentialsPath } : {}),
    ...(deps.modelCatalogCachePath
      ? { modelCatalogCachePath: deps.modelCatalogCachePath }
      : {}),
    ...(deps.providerCenterEnv ? { env: deps.providerCenterEnv } : {}),
  };
}


/** P1-3 v2：config rollback 必須原子＋驗證；不得吞失敗。 */
function restoreConfigRawStrict(file: string, raw: string | null): { ok: boolean; error?: string } {
  try {
    if (raw === null) {
      if (fs.existsSync(file)) fs.rmSync(file, { force: true });
      if (fs.existsSync(file)) return { ok: false, error: "還原後 config 仍存在（刪除失敗）" };
      return { ok: true };
    }
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.model-slots-rollback-${process.pid}-${crypto.randomUUID()}.tmp`);
    fs.writeFileSync(tmp, raw, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
    const after = fs.readFileSync(file, "utf8");
    if (after !== raw) return { ok: false, error: "還原後 config 內容與 before 不符" };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function requireKnownProvider(providerId: string, deps?: ApiDeps): void {
  if (
    !getProviderDefinition(providerId) &&
    !(deps && providerExists(providerId, centerOptions(deps)))
  ) {
    throw apiError(404, `找不到供應商：${providerId}`, "NOT_FOUND");
  }
}

export function guardProviderMutation(deps: ApiDeps, providerId: string, action: string): void {
  const scan = findProviderReferences(providerId, {
    registryDir: deps.registryDir,
    tenantsRoot: deps.tenantsRoot,
    ...(deps.configPath ? { configPath: deps.configPath } : {}),
  });
  if (scan.scan_errors.length > 0) {
    throw apiError(
      409,
      `供應商 ${providerId} 的模型引用掃描未完成（${scan.scan_errors.length} 個錯誤），無法${action}；請先修復設定檔後重試。`,
      "PROVIDER_REFERENCE_SCAN_FAILED",
      {
        provider_id: providerId,
        scan_error_count: scan.scan_errors.length,
        scan_errors: scan.scan_errors,
        reference_count: scan.references.length,
      },
    );
  }
  if (scan.references.length > 0) {
    throw apiError(
      409,
      `供應商 ${providerId} 仍被 ${scan.references.length} 處模型設定引用，無法${action}`,
      "PROVIDER_IN_USE",
      {
        provider_id: providerId,
        reference_count: scan.references.length,
        references: scan.references,
      },
    );
  }
}

export function registerProviderRoutes(app: Hono, deps: ApiDeps): void {
  app.get("/api/setup/providers", (c) => {
    const snapshot = buildProviderCenterSnapshot(centerOptions(deps));
    return c.json({ ok: true, ...snapshot, snapshot });
  });

  app.post("/api/setup/providers/probe", async (c) => {
    const body = await readJsonBody(c);
    const result = await probeProviderModels(body as any, {
      ...centerOptions(deps),
      ...(deps.providerModelFetcher ? { providerModelFetcher: deps.providerModelFetcher } : {}),
    });
    return c.json({ ok: true, ...result });
  });

  app.post("/api/setup/providers", async (c) => {
    const body = await readJsonBody(c);
    const result = createCustomProvider(body as any, centerOptions(deps));
    const apiKey = typeof body.api_key === "string" ? body.api_key.trim() : "";
    if (apiKey) {
      saveProviderCredential(result.provider_id, apiKey, deps.credentialsPath);
    }
    const snapshot = apiKey
      ? { ...buildProviderCenterSnapshot(centerOptions(deps)), config_sha256: result.config_sha256 }
      : result.snapshot;
    return c.json({ ok: true, provider_id: result.provider_id, config_sha256: result.config_sha256, snapshot });
  });

  app.put("/api/setup/providers/:id", async (c) => {
    const providerId = requireParam(c, "id", "providerId");
    requireKnownProvider(providerId, deps);
    const body = await readJsonBody(c);
    const expected = readExpectedSha256(c, body);
    if (body.clear_api_key === true) guardProviderMutation(deps, providerId, "清除金鑰");
    const result = updateProviderConfig(
      providerId,
      { ...body, ...(expected !== undefined ? { expected_sha256: expected } : {}) },
      centerOptions(deps),
    );
    const clearApiKey = body.clear_api_key === true;
    const hasNewApiKey = typeof body.api_key === "string" && body.api_key.trim().length > 0;
    if (clearApiKey) {
      saveProviderCredential(providerId, null, deps.credentialsPath);
    } else if (hasNewApiKey) {
      saveProviderCredential(providerId, (body.api_key as string).trim(), deps.credentialsPath);
    }
    const snapshot =
      clearApiKey || hasNewApiKey
        ? {
            ...buildProviderCenterSnapshot(centerOptions(deps)),
            config_sha256: result.config_sha256,
          }
        : result.snapshot;
    return c.json({ ok: true, config_sha256: result.config_sha256, snapshot });
  });

  app.post("/api/setup/providers/:id/refresh", async (c) => {
    const providerId = requireParam(c, "id", "providerId");
    requireKnownProvider(providerId, deps);
    const result = await refreshProviderModels(providerId, {
      ...centerOptions(deps),
      ...(deps.providerModelFetcher ? { providerModelFetcher: deps.providerModelFetcher } : {}),
    });
    return c.json({ ok: true, ...result });
  });

  app.post("/api/setup/providers/:id/test", async (c) => {
    const providerId = requireParam(c, "id", "providerId");
    requireKnownProvider(providerId, deps);
    const result = await testProviderConnection(providerId, {
      ...centerOptions(deps),
      ...(deps.providerModelFetcher ? { providerModelFetcher: deps.providerModelFetcher } : {}),
    });
    return c.json(result);
  });

  app.post("/api/setup/providers/:id/reset", async (c) => {
    const providerId = requireParam(c, "id", "providerId");
    requireKnownProvider(providerId, deps);
    const body = await readJsonBody(c).catch(() => ({} as Record<string, unknown>));
    const expected = readExpectedSha256(c, body);
    guardProviderMutation(deps, providerId, "重置");
    const result = resetProviderConfig(
      providerId,
      {
        ...(expected !== undefined ? { expected_sha256: expected } : {}),
        ...(body.clear_api_key === true ? { clear_api_key: true } : {}),
      },
      centerOptions(deps),
    );
    const clearApiKey = body.clear_api_key === true;
    if (clearApiKey) {
      saveProviderCredential(providerId, null, deps.credentialsPath);
    }
    const snapshot = clearApiKey
      ? {
          ...buildProviderCenterSnapshot(centerOptions(deps)),
          config_sha256: result.config_sha256,
        }
      : result.snapshot;
    return c.json({ ok: true, config_sha256: result.config_sha256, snapshot });
  });

  app.put("/api/setup/model-slots", async (c) => {
    const body = await readJsonBody(c);
    const assertAllowedApi = (): void => {
      try {
        assertBotStoreWriteAllowed(deps.tenantsRoot);
      } catch (error) {
        const e = error as { statusCode?: number; code?: string; message?: string };
        if (typeof e.statusCode === "number") throw apiError(e.statusCode, e.message ?? "bot store 停寫", e.code);
        throw error;
      }
    };
    assertAllowedApi();
    const expected = readExpectedSha256(c, body);
    const payload = {
      ...body,
      ...(expected !== undefined ? { expected_sha256: expected } : {}),
    } as any;
    if (body.assistant_model !== undefined && isBotCutoverActive(deps.tenantsRoot)) {
      // Phase 2C P1-4 + v2 P1-3：assistant model（cutover 後）委託 bot store，且「全 tenant + 其他 slots」
      // 全成或全敗；整個操作在 deployment lock 內，config path 與 backup／reverse 同一 resolver；
      // rollback 原子且驗證（失敗回 MODEL_SLOTS_ROLLBACK_FAILED，不得吞）。
      let responseBody: Record<string, unknown>;
      try {
        responseBody = withDeploymentLock(
          deps.tenantsRoot,
          (): Record<string, unknown> => {
            assertAllowedApi();
            const strict = validateBotModelBinding(body.assistant_model, { label: "assistant_model" });
            if (!strict.ok) throw apiError(400, strict.message, "INVALID_MODEL_BINDING");
            const before = buildProviderCenterSnapshot(centerOptions(deps));
            if (
              !before.enabled_llm_models.some(
                (m) => m.provider === strict.binding.provider && m.model === strict.binding.model,
              )
            ) {
              throw apiError(
                409,
                `模型 ${strict.binding.provider}/${strict.binding.model} 不在已啟用清單中（請先於供應商中心加入並勾選模型）。`,
                "MODEL_DISABLED",
              );
            }
            const tenants = listCutoverTenants(deps.tenantsRoot);
            if (tenants.length === 0) {
              throw apiError(409, "沒有 tenant 可寫入 workspace-assistant bot store。", "NO_TENANTS");
            }
            const rawExpectedShas =
              body.expected_bot_shas ?? body.expectedBotShas ?? body.expected_bot_sha256;
            let expectedBotShas: Record<string, string> | null = null;
            if (rawExpectedShas !== undefined) {
              if (
                typeof rawExpectedShas !== "object" ||
                rawExpectedShas === null ||
                Array.isArray(rawExpectedShas)
              ) {
                throw apiError(400, "expected_bot_shas 必須是 { tenant: sha256 } 物件", "INVALID_BODY");
              }
              for (const [key, value] of Object.entries(rawExpectedShas as Record<string, unknown>)) {
                if (!tenants.includes(key)) {
                  throw apiError(400, `expected_bot_shas 含未知 tenant：${key}`, "INVALID_BODY");
                }
                if (typeof value !== "string" || !/^[0-9a-f]{64}$/i.test(value)) {
                  throw apiError(
                    400,
                    `expected_bot_shas.${key} 必須是 64 位 hex sha256`,
                    "INVALID_BODY",
                  );
                }
              }
              expectedBotShas = rawExpectedShas as Record<string, string>;
            }
            const rest: Record<string, unknown> = { ...payload };
            delete rest.assistant_model;
            delete rest.expected_sha256;
            delete rest.expected_bot_shas;
            delete rest.expectedBotShas;
            delete rest.expected_bot_sha256;
            const nonAssistantKeys = Object.keys(rest).filter((key) => key !== "tenant");
            // 統一 resolver（deps.configPath → MKT_CONFIG_PATH → default），與 backup／reverse 相同。
            const configFile = resolveCatalogConfigPath(centerOptions(deps).configPath);
            let configStat: fs.Stats | null = null;
            try {
              configStat = fs.lstatSync(configFile);
            } catch (error) {
              if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
                throw apiError(409, `無法讀取 config：${error instanceof Error ? error.message : String(error)}`, "CONFIG_UNREADABLE");
              }
              configStat = null;
            }
            if (configStat?.isSymbolicLink() || (configStat && !configStat.isFile())) {
              throw apiError(409, "config 不是正規檔案（symlink／非檔案）", "CONFIG_PATH_UNSAFE");
            }
            const configBeforeRaw = configStat ? fs.readFileSync(configFile, "utf8") : null;
            if (nonAssistantKeys.length > 0) {
              updateModelSlots(rest as any, centerOptions(deps));
            }
            let written;
            try {
              written = writeTenantBotStoreModelBatch({
                registryDir: deps.registryDir,
                tenantsRoot: deps.tenantsRoot,
                providerSnapshot: before,
                writes: tenants.map((tenant) => ({
                  tenantDir: path.join(deps.tenantsRoot, tenant),
                  botId: "workspace-assistant",
                  patch: { model_binding: strict.binding },
                  ...(expectedBotShas && expectedBotShas[tenant]
                    ? { expectedSha256: expectedBotShas[tenant]! }
                    : {}),
                })),
              });
            } catch (error) {
              if (nonAssistantKeys.length > 0) {
                const rolledBack = restoreConfigRawStrict(configFile, configBeforeRaw);
                if (!rolledBack.ok) {
                  throw apiError(
                    500,
                    `bot 批次失敗後 config rollback 失敗（fail closed）：${rolledBack.error ?? "unknown"}；原始錯誤：${error instanceof Error ? error.message : String(error)}`,
                    "MODEL_SLOTS_ROLLBACK_FAILED",
                    { config_rolled_back: false },
                  );
                }
                if (error instanceof BotStoreWriteError) {
                  throw apiError(error.statusCode, error.message, error.code, {
                    ...(error.detail ?? {}),
                    config_rolled_back: true,
                  });
                }
                throw error;
              }
              if (error instanceof BotStoreWriteError) {
                throw apiError(error.statusCode, error.message, error.code, error.detail);
              }
              throw error;
            }
            const snapshot = buildProviderCenterSnapshot(centerOptions(deps));
            return {
              ok: true,
              authority: "bot_store",
              config_sha256: snapshot.config_sha256,
              // legacy snapshot.assistant_model 是 config 投影（cutover 後非現值）：明確標示唯讀投影。
              legacy_readonly_snapshot: true,
              snapshot,
              bots: written.map((res, index) => ({
                tenant: tenants[index]!,
                model_binding: res.bot.config.model_binding,
                override_sha256: res.override_sha256,
              })),
            };
          },
          { waitMs: 15_000 },
        );
      } catch (error) {
        if (error instanceof ProcessLockBusyError) {
          throw apiError(409, error.message, "CUTOVER_LOCK_BUSY");
        }
        throw error;
      }
      return c.json(responseBody);
    }

    const result =
      body.assistant_model !== undefined
        ? writeAssistantModelWithProjection({
            registryDir: deps.registryDir,
            tenantsRoot: deps.tenantsRoot,
            configPath: deps.configPath,
            fault: deps.botProjectionFault,
            writeAuthority: () => updateModelSlots(payload, centerOptions(deps)),
          })
        : updateModelSlots(payload, centerOptions(deps));
    return c.json({ ok: true, config_sha256: result.config_sha256, snapshot: result.snapshot });
  });
}
