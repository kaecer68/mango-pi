import type {
  ArtBriefItemDto,
  ArtBriefUpdateResponse,
  BrandDetail,
  BrandCreateRequest,
  BrandCreateResponse,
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
  BrandSubjectUpdateResponse,
  BrandRedlinesUpdateResponse,
  CampaignCloneRequest,
  CampaignCloneResponse,
  CampaignConfigExportResponse,
  CampaignConfigImportRequest,
  CampaignConfigResponse,
  CampaignConfigUpdateRequest,
  CampaignConfigUpdateResponse,
  FunnelAttributionReport,
  FunnelDiagnoseRequest,
  FunnelDiagnoseResponse,
  EvolutionAdoptResponse,
  EvolutionsResponse,
  HarnessApplyRequest,
  HarnessApplyResponse,
  HarnessChatRequest,
  HarnessChatResponse,
  HarnessV2ApplyRequest,
  HarnessV2ApplyResponse,
  HarnessV2ChatRequest,
  HarnessV2ChatResponse,
  HarnessV2ContextResponse,
  RoleMetricsResponse,
  RoleUpdateRequest,
  RoleWriteResponse,
  RoleWriteScope,
  RejectUpstreamResponse,
  SetupStorageInfo,
  BackupCreateResponse,
  BackupListResponse,
  RestoreBackupResponse,
  TargetProbeRequest,
  TargetProbeResponse,
  CustomRoleCreateRequest,
  RolePatchFields,
  AssetTreeResponse,
  EditorialPlanDto,
  EditorialPlanResponse,
  AntiFatigueResponse,
  NewsjackCandidateDto,
  NewsjackEvaluateResponse,
  ProviderCenterSnapshot,
  ProviderUpdatePayload,
  ProviderUpdateResponse,
  ProviderRefreshResponse,
  ProviderTestResponse,
  ModelSlotsUpdatePayload,
  ModelSlotsUpdateResponse,
  HarnessAssemblySnapshot,
  HarnessAssemblyUpdatePayload,
  HarnessAssemblyUpdateResponse,
  DurableCheckpointsResponse,
  DurableCheckpointsClearResponse,
} from "../../../shared/types";
import type {
  BotChatResponseDto,
  BotConversationDto,
  BotCapabilitiesResponseDto,
  BotProposalDto,
  BotMessageDto,
  BotSnapshotView,
} from "../../../shared/bot-types";
import type {
  A2ATaskDetailResponse,
  A2ATaskListResponse,
} from "../../../shared/a2a-types";

export interface AssetDto {
  id: number;
  sha256: string;
  tenant_id: string;
  brand_id: string;
  campaign_id?: string | null;
  brief_id?: string | null;
  file_path: string;
  media_type: string;
  asset_type?: string | null;
  aspect_ratio?: string | null;
  width?: number | null;
  height?: number | null;
  duration_sec?: number | null;
  generator_adapter?: string | null;
  render_strategy?: string | null;
  selling_axis?: string | null;
  status: string;
  human_score?: number | null;
  human_notes?: string | null;
  license_type: string;
  commercial_cleared: boolean;
  vlm_tags?: string[];
  lineage?: Record<string, unknown>;
  created_at?: string;
  [key: string]: unknown;
}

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
        : typeof obj.message === "string"
          ? obj.message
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

function qs(params: Record<string, string | number | boolean | undefined | null>): string {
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

  async createBrand(tenant: string, payload: BrandCreateRequest): Promise<BrandCreateResponse> {
    return request<BrandCreateResponse>(`/api/tenants/${seg(tenant)}/brands`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async createMarketingTarget(
    payload: BrandCreateRequest & { tenant?: string },
  ): Promise<BrandCreateResponse & { tenant_id: string }> {
    return request<BrandCreateResponse & { tenant_id: string }>("/api/marketing-targets", {
      method: "POST",
      body: JSON.stringify(payload),
    });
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

  // ── Phase 4 bot roster / conversations（新 bot API；legacy v2 仍保留） ──

  async getBots(tenant: string): Promise<BotSnapshotView[]> {
    const data = await request<{ bots: BotSnapshotView[] }>(`/api/bots${qs({ tenant })}`);
    return data.bots ?? [];
  },

  async getBotCapabilities(
    botId: string,
    tenant: string,
    query: {
      page: string;
      brand?: string | null;
      campaignId?: string | null;
      stageId?: string | null;
      mode?: string | null;
      assetId?: string | null;
      writeTarget?: { tenant?: string; brand?: string; campaignId?: string } | null;
    },
  ): Promise<BotCapabilitiesResponseDto> {
    return request<BotCapabilitiesResponseDto>(
      `/api/bots/${seg(botId)}/capabilities${qs({
        tenant,
        brand: query.brand ?? undefined,
        campaignId: query.campaignId ?? undefined,
        stageId: query.stageId ?? undefined,
        mode: query.mode ?? undefined,
        assetId: query.assetId ?? undefined,
        writeTargetTenant: query.writeTarget?.tenant,
        writeTargetBrand: query.writeTarget?.brand,
        writeTargetCampaignId: query.writeTarget?.campaignId,
        page: query.page,
      })}`,
    );
  },

  async listBotConversations(botId: string, tenant: string): Promise<BotConversationDto[]> {
    const data = await request<{ conversations: BotConversationDto[] }>(
      `/api/bots/${seg(botId)}/conversations${qs({ tenant })}`,
    );
    return data.conversations ?? [];
  },

  async createBotConversation(
    botId: string,
    payload: {
      tenant: string;
      scope_kind: "tenant" | "brand" | "campaign";
      brand_id?: string;
      campaign_id?: string;
      title?: string;
    },
  ): Promise<BotConversationDto> {
    const data = await request<{ conversation: BotConversationDto }>(
      `/api/bots/${seg(botId)}/conversations`,
      { method: "POST", body: JSON.stringify(payload) },
    );
    return data.conversation;
  },

  async getBotConversationMessages(
    botId: string,
    conversationId: string,
    tenant: string,
    options: { limit?: number; beforeSeq?: number } = {},
  ): Promise<{ status: string; messages: BotMessageDto[] }> {
    return request<{ status: string; messages: BotMessageDto[] }>(
      `/api/bots/${seg(botId)}/conversations/${seg(conversationId)}/messages${qs({
        tenant,
        limit: options.limit,
        beforeSeq: options.beforeSeq,
      })}`,
    );
  },

  async updateBotConversationStatus(
    botId: string,
    conversationId: string,
    payload: { tenant: string; status: "open" | "archived" | "deleted" },
  ): Promise<BotConversationDto> {
    const data = await request<{ conversation: BotConversationDto }>(
      `/api/bots/${seg(botId)}/conversations/${seg(conversationId)}`,
      { method: "PATCH", body: JSON.stringify(payload) },
    );
    return data.conversation;
  },

  async deleteBotConversation(
    botId: string,
    conversationId: string,
    tenant: string,
  ): Promise<{ deleted: boolean; conversation: BotConversationDto }> {
    return request<{ deleted: boolean; conversation: BotConversationDto }>(
      `/api/bots/${seg(botId)}/conversations/${seg(conversationId)}${qs({ tenant })}`,
      { method: "DELETE" },
    );
  },

  async botChat(
    botId: string,
    payload: {
      tenant: string;
      conversation_id: string;
      message: string;
      idempotency_key: string;
      brand?: string;
      campaign?: string;
      stageId?: string;
      mode?: string;
      page?: string;
    },
  ): Promise<BotChatResponseDto> {
    return request<BotChatResponseDto>(`/api/bots/${seg(botId)}/chat`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async listBotProposals(
    botId: string,
    tenant: string,
    options: { status?: string } = {},
  ): Promise<BotProposalDto[]> {
    const data = await request<{ proposals: BotProposalDto[] }>(
      `/api/bots/${seg(botId)}/proposals${qs({ tenant, status: options.status })}`,
    );
    return data.proposals ?? [];
  },

  async listTenantBotProposals(
    tenant: string,
    options: { status?: string } = {},
  ): Promise<BotProposalDto[]> {
    const data = await request<{ proposals: BotProposalDto[] }>(
      `/api/bot-proposals${qs({ tenant, status: options.status })}`,
    );
    return data.proposals ?? [];
  },

  async confirmBotProposal(
    botId: string,
    proposalId: string,
    payload: { tenant: string; confirmed_by: string },
  ): Promise<BotProposalDto> {
    const data = await request<{ proposal: BotProposalDto }>(
      `/api/bots/${seg(botId)}/proposals/${seg(proposalId)}/confirm`,
      { method: "POST", body: JSON.stringify(payload) },
    );
    return data.proposal;
  },

  async rejectBotProposal(
    botId: string,
    proposalId: string,
    payload: { tenant: string; rejected_by: string; reason?: string },
  ): Promise<BotProposalDto> {
    const data = await request<{ proposal: BotProposalDto }>(
      `/api/bots/${seg(botId)}/proposals/${seg(proposalId)}/reject`,
      { method: "POST", body: JSON.stringify(payload) },
    );
    return data.proposal;
  },

  async applyBotProposal(
    botId: string,
    proposalId: string,
    payload: { tenant: string; operator: string },
  ): Promise<{ applied: boolean; already_applied: boolean; proposal: BotProposalDto }> {
    return request<{ applied: boolean; already_applied: boolean; proposal: BotProposalDto }>(
      `/api/bots/${seg(botId)}/proposals/${seg(proposalId)}/apply`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  },

  async listA2ATasks(
    tenant: string,
    options: { botId?: string; status?: string; limit?: number } = {},
  ): Promise<A2ATaskListResponse> {
    return request<A2ATaskListResponse>(
      `/api/a2a/tasks${qs({ tenant, bot_id: options.botId, status: options.status, limit: options.limit })}`,
    );
  },

  async getA2ATask(
    tenant: string,
    taskId: string,
    options: { botId?: string } = {},
  ): Promise<A2ATaskDetailResponse> {
    return request<A2ATaskDetailResponse>(
      `/api/a2a/tasks/${seg(taskId)}${qs({ tenant, bot_id: options.botId })}`,
    );
  },

  async getSkill(name: string, tenant?: string): Promise<SkillDetail> {
    const data = await request<{ skill: SkillDetail }>(
      `/api/skills/${seg(name)}${qs({ tenant })}`,
    );
    return data.skill;
  },

  async getEditorialPlan(tenant: string, brand: string): Promise<EditorialPlanResponse> {
    return request<EditorialPlanResponse>(
      `/api/brands/${seg(tenant)}/${seg(brand)}/editorial-plan`,
    );
  },

  async saveEditorialPlan(
    tenant: string,
    brand: string,
    plan: EditorialPlanDto,
    expectedSha256?: string,
  ): Promise<EditorialPlanResponse> {
    return request<EditorialPlanResponse>(
      `/api/brands/${seg(tenant)}/${seg(brand)}/editorial-plan`,
      {
        method: "PUT",
        headers: expectedSha256 ? { "If-Match": expectedSha256 } : {},
        body: JSON.stringify({ plan, ...(expectedSha256 ? { expected_sha256: expectedSha256 } : {}) }),
      },
    );
  },

  async getAntiFatigue(tenant: string, brand: string): Promise<AntiFatigueResponse> {
    return request<AntiFatigueResponse>(
      `/api/brands/${seg(tenant)}/${seg(brand)}/anti-fatigue`,
    );
  },

  async evaluateNewsjack(
    tenant: string,
    brand: string,
    candidates: NewsjackCandidateDto[],
  ): Promise<NewsjackEvaluateResponse> {
    return request<NewsjackEvaluateResponse>(
      `/api/brands/${seg(tenant)}/${seg(brand)}/newsjack/evaluate`,
      {
        method: "POST",
        body: JSON.stringify({ candidates }),
      },
    );
  },

  async getSetupProviders(): Promise<ProviderCenterSnapshot> {
    return request<ProviderCenterSnapshot>("/api/setup/providers");
  },

  async updateSetupProvider(
    providerId: string,
    payload: ProviderUpdatePayload,
  ): Promise<ProviderUpdateResponse> {
    return request<ProviderUpdateResponse>(
      `/api/setup/providers/${seg(providerId)}`,
      {
        method: "PUT",
        ...(payload.expected_sha256
          ? { headers: { "If-Match": payload.expected_sha256 } }
          : {}),
        body: JSON.stringify(payload),
      },
    );
  },

  async probeSetupProviderModels(payload: {
    provider_id?: string;
    api?: string;
    base_url?: string;
    api_key?: string;
    kind?: "llm" | "image";
  }): Promise<{
    ok: boolean;
    refresh_mode: "live_api" | "catalog_fallback";
    message: string;
    models: Array<{ id: string; name?: string }>;
  }> {
    return request("/api/setup/providers/probe", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async createCustomSetupProvider(payload: {
    id?: string;
    display_name: string;
    api?: string;
    base_url: string;
    api_key?: string;
    requires_api_key?: boolean;
    models: Array<{ id: string; name?: string; vision?: boolean; reasoning?: boolean }>;
    expected_sha256?: string;
  }): Promise<ProviderUpdateResponse & { provider_id: string }> {
    return request<ProviderUpdateResponse & { provider_id: string }>("/api/setup/providers", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async refreshSetupProvider(providerId: string): Promise<ProviderRefreshResponse> {
    return request<ProviderRefreshResponse>(
      `/api/setup/providers/${seg(providerId)}/refresh`,
      { method: "POST", body: JSON.stringify({}) },
    );
  },

  async testSetupProvider(providerId: string): Promise<ProviderTestResponse> {
    let response: Response;
    try {
      response = await fetch(`/api/setup/providers/${seg(providerId)}/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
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
    const obj = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
    if (
      response.ok &&
      typeof obj.ok === "boolean" &&
      typeof obj.message === "string"
    ) {
      return obj as unknown as ProviderTestResponse;
    }
    if (!response.ok) {
      const message =
        typeof obj.error === "string"
          ? obj.error
          : typeof obj.message === "string"
            ? obj.message
            : `請求失敗（HTTP ${response.status}）`;
      throw new ApiError(
        response.status,
        message,
        typeof obj.code === "string" ? obj.code : undefined,
        obj.detail,
      );
    }
    throw new ApiError(
      response.status,
      typeof obj.message === "string"
        ? obj.message
        : `測試連線回應格式不正確（HTTP ${response.status}）`,
    );
  },

  async resetSetupProvider(
    providerId: string,
    payload: { expected_sha256?: string; clear_api_key?: boolean } = {},
  ): Promise<ProviderUpdateResponse> {
    return request<ProviderUpdateResponse>(
      `/api/setup/providers/${seg(providerId)}/reset`,
      {
        method: "POST",
        ...(payload.expected_sha256
          ? { headers: { "If-Match": payload.expected_sha256 } }
          : {}),
        body: JSON.stringify(payload),
      },
    );
  },

  async updateModelSlots(payload: ModelSlotsUpdatePayload): Promise<ModelSlotsUpdateResponse> {
    return request<ModelSlotsUpdateResponse>("/api/setup/model-slots", {
      method: "PUT",
      ...(payload.expected_sha256
        ? { headers: { "If-Match": payload.expected_sha256 } }
        : {}),
      body: JSON.stringify(payload),
    });
  },

  async getHarnessAssembly(
    tenant?: string,
    brand?: string,
  ): Promise<HarnessAssemblySnapshot> {
    return request<HarnessAssemblySnapshot>(
      `/api/setup/harness${qs({ tenant, brand })}`,
    );
  },

  async updateHarnessAssembly(
    payload: HarnessAssemblyUpdatePayload,
  ): Promise<HarnessAssemblyUpdateResponse> {
    return request<HarnessAssemblyUpdateResponse>("/api/setup/harness", {
      method: "PUT",
      ...(payload.expected_sha256
        ? { headers: { "If-Match": payload.expected_sha256 } }
        : {}),
      body: JSON.stringify(payload),
    });
  },

  async resetHarnessAssembly(payload: {
    tenant: string;
    brand?: string;
    scope: "tenant" | "brand";
    expected_sha256?: string;
  }): Promise<HarnessAssemblyUpdateResponse> {
    return request<HarnessAssemblyUpdateResponse>("/api/setup/harness/reset", {
      method: "POST",
      ...(payload.expected_sha256
        ? { headers: { "If-Match": payload.expected_sha256 } }
        : {}),
      body: JSON.stringify(payload),
    });
  },

  async getCampaignCheckpoints(
    tenant: string,
    brand: string,
    campaign: string,
  ): Promise<DurableCheckpointsResponse> {
    return request<DurableCheckpointsResponse>(
      `/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campaign)}/checkpoints`,
    );
  },

  async clearCampaignCheckpoints(
    tenant: string,
    brand: string,
    campaign: string,
    stageId: string,
    itemId?: string,
  ): Promise<DurableCheckpointsClearResponse> {
    return request<DurableCheckpointsClearResponse>(
      `/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campaign)}/checkpoints/${seg(stageId)}${qs({ item_id: itemId })}`,
      { method: "DELETE" },
    );
  },

  async getWorkflows(tenant?: string): Promise<WorkflowsResponse> {
    return request<WorkflowsResponse>(`/api/workflows${qs({ tenant })}`);
  },

  async getRoleMetrics(tenant: string): Promise<RoleMetricsResponse> {
    return request<RoleMetricsResponse>(`/api/tenants/${seg(tenant)}/roles/metrics`);
  },

  async updateRole(
    roleId: string,
    tenant: string,
    patch: RolePatchFields,
    options: { expectedSha256?: string; scope?: RoleWriteScope; confirmEngineEdit?: boolean } = {},
  ): Promise<RoleWriteResponse> {
    const body: RoleUpdateRequest = {
      tenant,
      scope: options.scope ?? "tenant",
      patch,
      ...(options.expectedSha256 ? { expected_sha256: options.expectedSha256 } : {}),
      ...(options.confirmEngineEdit ? { confirm_engine_edit: true } : {}),
    };
    return request<RoleWriteResponse>(`/api/roles/${seg(roleId)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  async createRole(payload: CustomRoleCreateRequest): Promise<RoleWriteResponse> {
    return request<RoleWriteResponse>("/api/roles", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async deleteRole(roleId: string, tenant: string): Promise<{ ok: true; deleted?: boolean; disabled?: boolean }> {
    return request(`/api/roles/${seg(roleId)}${qs({ tenant })}`, { method: "DELETE" });
  },

  async restoreRoleDefaults(
    tenant: string,
    clearCustom = false,
  ): Promise<{ ok: true; roles: RoleSummary[] }> {
    return request(`/api/roles/restore-defaults`, {
      method: "POST",
      body: JSON.stringify({ tenant, clear_custom: clearCustom }),
    });
  },

  async probeTarget(payload: TargetProbeRequest): Promise<TargetProbeResponse> {
    return request<TargetProbeResponse>("/api/targets/probe", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async updateBrandSubject(
    tenant: string,
    brand: string,
    payload: {
      owner_scale_goal?: string;
      risk_appetite?: string;
      mode?: string;
      base_url?: string;
      products?: Array<Record<string, unknown>>;
      expected_sha256?: string;
    },
  ): Promise<BrandSubjectUpdateResponse> {
    return request<BrandSubjectUpdateResponse>(
      `/api/brands/${seg(tenant)}/${seg(brand)}/subject`,
      { method: "PUT", body: JSON.stringify(payload) },
    );
  },

  async updateBrandRedlines(
    tenant: string,
    brand: string,
    payload: {
      banned_words?: string[];
      soft_style_terms?: string[];
      blocked_channels?: string[];
      tone?: string;
      public_contacts?: string[];
      colors?: string[];
      font_note?: string;
      expected_sha256?: string;
    },
  ): Promise<BrandRedlinesUpdateResponse> {
    return request<BrandRedlinesUpdateResponse>(
      `/api/brands/${seg(tenant)}/${seg(brand)}/redlines`,
      { method: "PUT", body: JSON.stringify(payload) },
    );
  },

  async cloneCampaign(
    tenant: string,
    brand: string,
    campId: string,
    payload: CampaignCloneRequest = {},
  ): Promise<CampaignCloneResponse> {
    return request<CampaignCloneResponse>(
      `/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campId)}/clone`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  },

  async getCampaignConfig(
    tenant: string,
    brand: string,
    campId: string,
  ): Promise<CampaignConfigResponse> {
    return request<CampaignConfigResponse>(
      `/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campId)}/config`,
    );
  },

  async updateCampaignConfig(
    tenant: string,
    brand: string,
    campId: string,
    payload: CampaignConfigUpdateRequest,
  ): Promise<CampaignConfigUpdateResponse> {
    return request<CampaignConfigUpdateResponse>(
      `/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campId)}/config`,
      { method: "PUT", body: JSON.stringify(payload) },
    );
  },

  async exportCampaignConfig(
    tenant: string,
    brand: string,
    campId: string,
  ): Promise<CampaignConfigExportResponse> {
    return request<CampaignConfigExportResponse>(
      `/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campId)}/config/export`,
    );
  },

  async importCampaignConfig(
    payload: CampaignConfigImportRequest,
  ): Promise<LaunchResponse & { source?: Record<string, unknown> }> {
    return request<LaunchResponse & { source?: Record<string, unknown> }>(
      "/api/campaigns/import-config",
      { method: "POST", body: JSON.stringify(payload) },
    );
  },

  async deleteCampaign(tenant: string, brand: string, campId: string): Promise<{ ok: true }> {
    return request(`/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campId)}`, {
      method: "DELETE",
    });
  },

  async rejectUpstream(
    tenant: string,
    brand: string,
    campId: string,
    stageId: string,
    targetStageId: string,
    reason: string,
  ): Promise<RejectUpstreamResponse> {
    return request<RejectUpstreamResponse>(
      `/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campId)}/stages/${seg(stageId)}/reject-upstream`,
      { method: "POST", body: JSON.stringify({ target_stage_id: targetStageId, reason }) },
    );
  },

  async diagnoseFunnel(
    tenant: string,
    brand: string,
    campId: string,
    payload: FunnelDiagnoseRequest,
  ): Promise<FunnelDiagnoseResponse> {
    return request<FunnelDiagnoseResponse>(
      `/api/campaigns/${seg(tenant)}/${seg(brand)}/${seg(campId)}/funnel/diagnose`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  },

  async getEvolutions(tenant: string): Promise<EvolutionsResponse> {
    return request<EvolutionsResponse>(`/api/tenants/${seg(tenant)}/evolutions`);
  },

  async adoptEvolution(tenant: string, id: string): Promise<EvolutionAdoptResponse> {
    return request<EvolutionAdoptResponse>(`/api/tenants/${seg(tenant)}/evolutions/${seg(id)}/adopt`, {
      method: "POST",
      body: "{}",
    });
  },

  async harnessChat(payload: HarnessChatRequest): Promise<HarnessChatResponse> {
    return request<HarnessChatResponse>("/api/harness/chat", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async harnessApply(payload: HarnessApplyRequest): Promise<HarnessApplyResponse> {
    return request<HarnessApplyResponse>("/api/harness/apply", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  /** Harness v2：scoped context（server 唯一權威解析 scope）。 */
  async getHarnessV2Context(
    query: {
      /** setup 可不帶 tenant。 */
      tenant?: string;
      brand?: string;
      page: string;
      campaignId?: string;
      stageId?: string;
      roleIntent?: string;
      workflowId?: string;
      mode?: string;
      assetId?: string;
      writeTarget?: { tenant?: string; brand?: string; campaignId?: string };
      harnessProfileId?: string;
    },
    signal?: AbortSignal,
  ): Promise<HarnessV2ContextResponse> {
    return request<HarnessV2ContextResponse>(
      `/api/harness/v2/context${qs({
        tenant: query.tenant,
        brand: query.brand,
        page: query.page,
        campaignId: query.campaignId,
        stageId: query.stageId,
        roleIntent: query.roleIntent,
        workflowId: query.workflowId,
        mode: query.mode,
        assetId: query.assetId,
        writeTargetTenant: query.writeTarget?.tenant,
        writeTargetBrand: query.writeTarget?.brand,
        writeTargetCampaignId: query.writeTarget?.campaignId,
        harnessProfileId: query.harnessProfileId,
      })}`,
      signal ? { signal } : undefined,
    );
  },

  async harnessV2Chat(payload: HarnessV2ChatRequest): Promise<HarnessV2ChatResponse> {
    return request<HarnessV2ChatResponse>("/api/harness/v2/chat", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async planAssetGeneration(payload: Record<string, unknown>): Promise<Record<string, any>> {
    return request<Record<string, any>>("/api/harness/v2/assets/plan", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async executeAssetGeneration(payload: Record<string, unknown>): Promise<Record<string, any>> {
    return request<Record<string, any>>("/api/harness/v2/assets/execute", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async getAssetVersions(
    tenant: string,
    assetId: number | string,
  ): Promise<{
    current_version_id: string | null;
    versions: Array<Record<string, any>>;
    jobs: Array<Record<string, any>>;
  }> {
    return request(`/api/harness/v2/assets/${seg(tenant)}/${seg(String(assetId))}/versions`);
  },

  async cancelAssetJob(tenant: string, jobId: string): Promise<{ job: Record<string, any> }> {
    return request(`/api/harness/v2/assets/jobs/${seg(jobId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({ tenant }),
    });
  },

  async harnessV2Apply(payload: HarnessV2ApplyRequest): Promise<HarnessV2ApplyResponse> {
    return request<HarnessV2ApplyResponse>("/api/harness/v2/apply", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async getSetupStorage(): Promise<SetupStorageInfo & { ok: true }> {
    return request(`/api/setup/storage`);
  },

  async getRoleReadiness(tenant: string): Promise<{
    ok: true;
    tenant: string;
    generated_at: string;
    summary: { total: number; ready: number; blocked: number; by_status: Record<string, number> };
    providers: Array<{
      id: string;
      configured: boolean;
      credential_ready: boolean;
      enabled_llm_model_count: number;
    }>;
    roles: Array<{
      role_ref: string;
      bot_id: string;
      display_name: string;
      status: string;
      bot_available: boolean;
      reason_code: string | null;
      model_binding: { provider: string; model: string; thinking?: string } | null;
      model_enabled: boolean;
      credential_ready: boolean;
      capabilities: string[];
      vision_required: boolean;
      warnings: string[];
      next_step: string;
    }>;
  }> {
    return request(`/api/setup/role-readiness?tenant=${encodeURIComponent(tenant)}`);
  },

  async updateSetupStorage(tenantsRoot: string): Promise<SetupStorageInfo & { ok: true }> {
    return request(`/api/setup/storage`, {
      method: "PUT",
      body: JSON.stringify({ tenantsRoot }),
    });
  },

  async createBackup(payload: { tenant?: string; note?: string } = {}): Promise<BackupCreateResponse> {
    return request<BackupCreateResponse>("/api/setup/backup", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async listBackups(): Promise<BackupListResponse> {
    return request<BackupListResponse>("/api/setup/backups");
  },

  async restoreBackup(backupId: string): Promise<RestoreBackupResponse> {
    return request<RestoreBackupResponse>("/api/setup/restore", {
      method: "POST",
      body: JSON.stringify({ backup_id: backupId }),
    });
  },

  async getAssets(
    tenant: string,
    query: {
      brand?: string;
      axis?: string;
      ratio?: string;
      status?: string;
      minScore?: number;
      commercialOnly?: boolean;
    } = {},
  ): Promise<AssetDto[]> {
    const data = await request<{ assets: AssetDto[] }>(
      `/api/assets/${seg(tenant)}${qs(query)}`,
    );
    return data.assets ?? [];
  },

  async getAssetTree(tenant: string): Promise<AssetTreeResponse> {
    return request<AssetTreeResponse>(`/api/assets/${seg(tenant)}/tree`);
  },

  async rateAsset(
    tenant: string,
    assetId: number,
    payload: { score?: number; notes?: string; status?: string },
  ): Promise<{ asset: AssetDto }> {
    return request(`/api/assets/${seg(tenant)}/${assetId}/rate`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  assetFileUrl(tenant: string, filePath: string): string {
    return `/files/${seg(tenant)}/${filePath.split("/").map(seg).join("/")}`;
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
