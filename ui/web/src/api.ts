import type {
  ArtBriefItemDto,
  ArtBriefUpdateResponse,
  BrandDetail,
  CampaignDetail,
  CampaignSummary,
  DraftUpdateResponse,
  GateSummaryDto,
  LaunchPreviewRequest,
  LaunchPreviewResponse,
  LaunchRequest,
  LaunchResponse,
  ReviewVerdictDto,
  RoleDetail,
  RoleSummary,
  RunInfo,
  RunStatus,
  SkillDetail,
  SkillSummary,
  StageDetail,
  StalePreviewResponse,
  TenantSummary,
  WorkflowsResponse,
} from "../../../shared/types";

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly detail?: unknown;

  constructor(status: number, message: string, code?: string, detail?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

type Json = Record<string, unknown>;

async function request<T = Json>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      headers: {
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
    });
  } catch (error) {
    throw new ApiError(
      0,
      `無法連線到控制中心 API：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  const obj = (data && typeof data === "object" ? data : {}) as Json;
  if (!response.ok || obj.ok === false) {
    const message =
      typeof obj.error === "string"
        ? obj.error
        : `請求失敗（HTTP ${response.status}）`;
    throw new ApiError(
      response.status,
      message,
      typeof obj.code === "string" ? obj.code : undefined,
      obj.detail,
    );
  }
  return (data ?? {}) as T;
}

function qs(params: Record<string, string | number | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

const seg = encodeURIComponent;

export const api = {
  async getTenants(): Promise<TenantSummary[]> {
    const data = await request<{ tenants: TenantSummary[] }>("/api/tenants");
    return data.tenants ?? [];
  },

  async listCampaigns(filter?: {
    tenant?: string;
    brand?: string;
    status?: string;
  }): Promise<CampaignSummary[]> {
    const data = await request<{ campaigns: CampaignSummary[] }>(
      `/api/campaigns${qs({ tenant: filter?.tenant, brand: filter?.brand, status: filter?.status })}`,
    );
    return data.campaigns ?? [];
  },

  async getBrand(tenant: string, brand: string): Promise<BrandDetail> {
    const data = await request<{ brand: BrandDetail }>(
      `/api/brands/${seg(tenant)}/${seg(brand)}`,
    );
    return data.brand;
  },

  async previewLaunch(payload: LaunchPreviewRequest): Promise<LaunchPreviewResponse> {
    return request<LaunchPreviewResponse>("/api/launch/preview", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async launchCampaign(payload: LaunchRequest): Promise<LaunchResponse> {
    return request<LaunchResponse>("/api/campaigns/launch", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async listRuns(filter?: {
    tenant?: string;
    brand?: string;
    campaign?: string;
    status?: RunStatus | string;
    limit?: number;
  }): Promise<RunInfo[]> {
    const data = await request<{ runs: RunInfo[] }>(
      `/api/runs${qs({
        tenant: filter?.tenant,
        brand: filter?.brand,
        campaign: filter?.campaign,
        status: filter?.status,
        limit: filter?.limit,
      })}`,
    );
    return data.runs ?? [];
  },

  async getRun(runId: string): Promise<RunInfo> {
    const data = await request<{ run: RunInfo }>(`/api/runs/${seg(runId)}`);
    return data.run;
  },

  async abortRun(runId: string): Promise<void> {
    await request(`/api/runs/${seg(runId)}/abort`, { method: "POST" });
  },

  eventsUrl(runId: string): string {
    return `/api/runs/${seg(runId)}/events`;
  },

  async getCampaign(tenant: string, brand: string, campId: string): Promise<CampaignDetail> {
    const data = await request<{ campaign: CampaignDetail }>(
      `/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campId)}`,
    );
    return data.campaign;
  },

  async resumeCampaign(
    tenant: string,
    brand: string,
    campId: string,
  ): Promise<{ campaign_id: string; run_id: string }> {
    return request(
      `/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campId)}/resume`,
      { method: "POST", body: "{}" },
    );
  },

  async getStage(
    tenant: string,
    brand: string,
    campId: string,
    stageId: string,
  ): Promise<StageDetail> {
    const data = await request<{ stage: StageDetail }>(
      `/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campId)}/stages/${seg(stageId)}`,
    );
    return data.stage;
  },

  async approveStage(
    tenant: string,
    brand: string,
    campId: string,
    stageId: string,
    payload: { selected_product_id?: string; autoResume?: boolean } = {},
  ): Promise<{ campaign: CampaignDetail; run_id?: string }> {
    return request(
      `/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campId)}/stages/${seg(stageId)}/approve`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  },

  async stalePreview(
    tenant: string,
    brand: string,
    campId: string,
    stageId: string,
  ): Promise<StalePreviewResponse> {
    return request(
      `/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campId)}/stages/${seg(stageId)}/stale-preview`,
    );
  },

  async reviseStage(
    tenant: string,
    brand: string,
    campId: string,
    stageId: string,
    note: string,
  ): Promise<{ campaign: CampaignDetail }> {
    return request(
      `/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campId)}/stages/${seg(stageId)}/revise`,
      { method: "POST", body: JSON.stringify({ note }) },
    );
  },

  async forceKeepStage(
    tenant: string,
    brand: string,
    campId: string,
    stageId: string,
    reason: string,
  ): Promise<{ campaign: CampaignDetail }> {
    return request(
      `/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campId)}/stages/${seg(stageId)}/force-keep`,
      { method: "POST", body: JSON.stringify({ reason }) },
    );
  },

  async updateCopyDraft(
    tenant: string,
    brand: string,
    campId: string,
    path: string,
    content: string,
    expectedSha256?: string,
  ): Promise<DraftUpdateResponse> {
    return request<DraftUpdateResponse>(
      `/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campId)}/stages/S3_COPY/drafts`,
      {
        method: "PUT",
        body: JSON.stringify({ path, content, expectedSha256 }),
      },
    );
  },

  async updateArtBriefItem(
    tenant: string,
    brand: string,
    campId: string,
    briefId: string,
    patch: Partial<ArtBriefItemDto>,
    expectedSha256?: string,
  ): Promise<ArtBriefUpdateResponse> {
    return request<ArtBriefUpdateResponse>(
      `/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campId)}/stages/S4_CREATIVE/briefs/${seg(briefId)}`,
      {
        method: "PUT",
        body: JSON.stringify({ patch, expectedSha256 }),
      },
    );
  },

  async reviseArtBriefItem(
    tenant: string,
    brand: string,
    campId: string,
    briefId: string,
    note: string,
  ): Promise<{ run_id: string }> {
    return request<{ run_id: string }>(
      `/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campId)}/stages/S4_CREATIVE/briefs/${seg(briefId)}/revise`,
      {
        method: "POST",
        body: JSON.stringify({ note }),
      },
    );
  },

  async getRoles(tenant?: string): Promise<RoleSummary[]> {
    const data = await request<{ roles: RoleSummary[] }>(
      `/api/roles${qs({ tenant })}`,
    );
    return data.roles ?? [];
  },

  async getRoleDetail(ref: string, tenant?: string): Promise<RoleDetail> {
    const data = await request<{ role: RoleDetail }>(
      `/api/roles/detail${qs({ ref, tenant })}`,
    );
    return data.role;
  },

  async getSkills(tenant?: string): Promise<SkillSummary[]> {
    const data = await request<{ skills: SkillSummary[] }>(
      `/api/skills${qs({ tenant })}`,
    );
    return data.skills ?? [];
  },

  async getSkill(name: string, tenant?: string): Promise<SkillDetail> {
    const data = await request<{ skill: SkillDetail }>(
      `/api/skills/${seg(name)}${qs({ tenant })}`,
    );
    return data.skill;
  },

  async getWorkflows(tenant?: string): Promise<WorkflowsResponse> {
    return request<WorkflowsResponse>(`/api/workflows${qs({ tenant })}`);
  },
};

export function gateChecksOf(detail: unknown): Array<{
  severity?: string;
  message?: string;
  path?: string;
  evidence?: string;
}> {
  if (!detail || typeof detail !== "object") return [];
  const checks = (detail as { checks?: unknown }).checks;
  if (!Array.isArray(checks)) return [];
  return checks.filter((item): item is Record<string, unknown> =>
    Boolean(item && typeof item === "object"),
  ) as Array<Record<string, unknown>>;
}

export function gateVerdictOf(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const verdict = (value as { verdict?: unknown }).verdict;
  return typeof verdict === "string" ? verdict : undefined;
}

export function latestReviewOf(reviews: ReviewVerdictDto[] | undefined): ReviewVerdictDto | null {
  if (!reviews || reviews.length === 0) return null;
  return reviews[reviews.length - 1] ?? null;
}

export function isGateSummary(value: unknown): value is GateSummaryDto {
  return Boolean(value && typeof value === "object" && "verdict" in (value as object));
}
