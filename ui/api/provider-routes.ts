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
  updateModelSlots,
  updateProviderConfig,
  type ProviderCenterOptions,
} from "../../core/runtime/model-catalog";
import {
  getProviderDefinition,
} from "../../core/runtime/provider-registry";
import { saveProviderCredential } from "../../core/runtime/credentials-store";
import { writeAssistantModelWithProjection } from "../../core/runtime/bot-projection";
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
    const expected = readExpectedSha256(c, body);
    const payload = {
      ...body,
      ...(expected !== undefined ? { expected_sha256: expected } : {}),
    } as any;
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
