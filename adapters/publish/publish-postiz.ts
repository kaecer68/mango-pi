import { TraceLogger } from "../../core/engine/trace-logger";
import type { CatalogDb } from "../../core/db/catalog-db";
import type { TenantConfig } from "../../core/tenant/workspace";

export class CredentialIsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialIsolationError";
  }
}

export interface PostizFetcherResponse {
  status: number;
  json?: () => Promise<any>;
  text?: () => Promise<string>;
}

export type PostizFetcher = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<PostizFetcherResponse>;

export interface PostizAssetInput {
  id?: number;
  file_path?: string;
  status: string;
  commercial_cleared: boolean;
  [key: string]: unknown;
}

export interface PublishPostizOptions {
  tenant: TenantConfig;
  campaignId: string;
  content: string;
  assets: PostizAssetInput[];
  integrationId?: string;
  fetcher?: PostizFetcher;
  env?: Record<string, string | undefined>;
  baseUrl?: string;
  tracePath?: string;
  db?: CatalogDb;
}

export interface PublishPostizResult {
  ok: true;
  payload: Record<string, unknown>;
  response: unknown;
  draftId?: string;
  endpoint: string;
}

function defaultFetcher(): PostizFetcher {
  return async (url, init) => {
    const response = await fetch(url, init);
    return {
      status: response.status,
      json: () => response.json(),
      text: () => response.text(),
    };
  };
}

export async function publishPostizDraft(options: PublishPostizOptions): Promise<PublishPostizResult> {
  const namespace = options.tenant.credential_namespace?.trim();
  if (!namespace) {
    throw new CredentialIsolationError("租戶缺少 credential_namespace，拒絕讀取任何發文憑證");
  }
  const env = options.env ?? process.env;
  const envKey = `${namespace}_POSTIZ_API_KEY`;
  const apiKey = env[envKey]?.trim();
  if (!apiKey) {
    throw new CredentialIsolationError(
      `缺少租戶專屬 Postiz 憑證 ${envKey}；嚴禁 fallback 至全域 POSTIZ_API_KEY`,
    );
  }

  const invalid = options.assets.filter(
    (asset) => asset.status !== "approved" || asset.commercial_cleared !== true,
  );
  if (invalid.length > 0) {
    const ids = invalid.map((asset) => asset.id ?? asset.file_path ?? "unknown").join(", ");
    throw new Error(
      `Tier-2 安全護欄拒絕發送：下列素材未同時滿足 status=approved 與 commercial_cleared=true（asset IDs: ${ids}）`,
    );
  }

  const payload: Record<string, unknown> = {
    type: "draft",
    publishNow: false,
    integrationId: options.integrationId ?? "default",
    content: options.content,
    media: options.assets.map((asset) => ({
      assetId: asset.id ?? null,
      path: asset.file_path ?? null,
    })),
  };
  const endpoint = `${(options.baseUrl ?? "https://api.postiz.com").replace(/\/+$/, "")}/public/v1/posts`;
  const fetcher = options.fetcher ?? defaultFetcher();
  const response = await fetcher(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`Postiz API 建立草稿失敗：HTTP ${response.status}`);
  }
  let parsed: unknown = null;
  try {
    parsed = response.json ? await response.json() : response.text ? await response.text() : null;
  } catch {
    parsed = null;
  }
  const responseObj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  const draftId =
    typeof responseObj.id === "string"
      ? responseObj.id
      : typeof responseObj.draftId === "string"
        ? responseObj.draftId
        : undefined;

  if (options.tracePath) {
    new TraceLogger(options.tracePath).log({
      run_id: `publish-postiz:${options.campaignId}:${Date.now()}`,
      role_id: "publish-postiz",
      model: "postiz-draft-api",
      skill_hashes: {},
      input_hashes: {},
      turns: 0,
      input_tokens: 0,
      output_tokens: 0,
      estimated_usd: 0,
      status: "completed",
      output_hashes: {},
      warnings: [],
      campaign_id: options.campaignId,
      draft_id: draftId ?? null,
      asset_count: options.assets.length,
    });
  }
  options.db?.recordUsage({
    campaign_id: options.campaignId,
    role_id: "publish-postiz",
    provider: "postiz",
    model: "draft-api",
    media_units: options.assets.length,
    estimated_usd: 0,
  });
  return {
    ok: true,
    payload,
    response: parsed,
    ...(draftId ? { draftId } : {}),
    endpoint,
  };
}
