import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import type {
  HarnessCapabilityDef,
  HarnessEffectiveConfig,
  HarnessParams,
  HarnessPresetSummary,
} from "../../shared/types";
import {
  assertExpectedSha256,
  ConflictError,
  sha256Text,
  updateYamlPreservingComments,
  ValidationError,
} from "./yaml-guard";

export interface HarnessPresetFile extends HarnessPresetSummary {}

export interface HarnessOverridePayload {
  preset_id?: string;
  capabilities?: Record<string, boolean>;
  params?: Partial<HarnessParams>;
  [key: string]: unknown;
}

export const DEFAULT_HARNESS_PRESET_ID = "full-agency-studio";

export const HARNESS_CAPABILITY_CATALOG: HarnessCapabilityDef[] = [
  // Core (immutable invariants)
  {
    id: "pi_agent_core",
    layer: "core",
    name: "Pi Agent Core",
    description: "角色隔離與工具呼叫核心迴圈。",
    immutable: true,
    depends_on: [],
    cost_hint: "核心不可關閉",
    default_enabled: true,
    params_schema: {},
  },
  {
    id: "sandbox_fs",
    layer: "core",
    name: "Sandbox FS",
    description: "沙箱檔案邊界與路徑安全。",
    immutable: true,
    depends_on: [],
    cost_hint: "核心不可關閉",
    default_enabled: true,
    params_schema: {},
  },
  {
    id: "contract_validator",
    layer: "core",
    name: "Contract Validator",
    description: "結構化契約 schema 驗證。",
    immutable: true,
    depends_on: [],
    cost_hint: "核心不可關閉",
    default_enabled: true,
    params_schema: {},
  },
  {
    id: "reviewer_tool_lock",
    layer: "core",
    name: "Reviewer Tool Lock",
    description: "審查角色僅能使用受限工具，禁止寫入。",
    immutable: true,
    depends_on: [],
    cost_hint: "核心不可關閉",
    default_enabled: true,
    params_schema: {},
  },
  // Context
  {
    id: "brand_non_negotiables",
    layer: "context",
    name: "品牌非協商條款",
    description: "品牌紅線與零容忍詞注入所有角色。",
    immutable: false,
    depends_on: [],
    cost_hint: "0 token（prompt 前綴）",
    default_enabled: true,
    params_schema: {},
  },
  {
    id: "persuasion_engine",
    layer: "context",
    name: "說服力引擎",
    description: "四維賣法軸、真實代價與說服力計分卡。",
    immutable: false,
    depends_on: [],
    cost_hint: "低（prompt 長度增加）",
    default_enabled: true,
    params_schema: {},
  },
  {
    id: "story_master_tree",
    layer: "context",
    name: "故事母本血緣樹",
    description: "故事母本→多載體派生與資產血緣追蹤。",
    immutable: false,
    depends_on: [],
    cost_hint: "低",
    default_enabled: true,
    params_schema: {},
  },
  {
    id: "anti_fatigue_memory",
    layer: "context",
    name: "抗疲勞記憶",
    description: "近期主題／視角指紋與冷卻去重。",
    immutable: false,
    depends_on: [],
    cost_hint: "低",
    default_enabled: true,
    params_schema: {},
  },
  // Gates
  {
    id: "gate1a_deterministic",
    layer: "gates",
    name: "Gate 1A 機械檢查",
    description: "0-token 長度、紅線與結構化阻擋。",
    immutable: false,
    depends_on: [],
    cost_hint: "0 token",
    default_enabled: true,
    params_schema: {},
  },
  {
    id: "checker_dual_review",
    layer: "gates",
    name: "雙層品檢（Checker）",
    description: "獨立 Checker 子會話自動審查與修訂。",
    immutable: false,
    depends_on: ["reviewer_tool_lock"],
    cost_hint: "中（額外 LLM 呼叫）",
    default_enabled: true,
    params_schema: {},
  },
  {
    id: "vlm_visual_qa",
    layer: "gates",
    name: "VLM 視覺品檢",
    description: "S5 以多模態模型看圖評分。",
    immutable: false,
    depends_on: ["image_generation", "playwright_layout"],
    cost_hint: "高（每次看圖計費）",
    default_enabled: true,
    params_schema: { vlm_min_score: { type: "number" }, vlm_mode: { enum: ["blocking", "warn_only"] } },
  },
  {
    id: "ogilvy_3tier_risk",
    layer: "gates",
    name: "Ogilvy 三層風險治理",
    description: "L1 法務紅線、L2 風險胃納、L3 軟性警示。",
    immutable: false,
    depends_on: ["persuasion_engine"],
    cost_hint: "低",
    default_enabled: true,
    params_schema: { default_risk_appetite: { enum: ["safe", "bold", "wild"] } },
  },
  // Tools
  {
    id: "site_probe",
    layer: "tools",
    name: "網站盤點探針",
    description: "S0 站點探測與快照快取。",
    immutable: false,
    depends_on: [],
    cost_hint: "低",
    default_enabled: true,
    params_schema: {},
  },
  {
    id: "image_generation",
    layer: "tools",
    name: "生圖引擎",
    description: "MiniMax 等生圖 adapter。",
    immutable: false,
    depends_on: [],
    cost_hint: "高（每張圖計費）",
    default_enabled: true,
    params_schema: {},
  },
  {
    id: "playwright_layout",
    layer: "tools",
    name: "Playwright 排版",
    description: "HTML/CSS 排版與 2×2 四格合成。",
    immutable: false,
    depends_on: [],
    cost_hint: "0 token（本機 CPU）",
    default_enabled: true,
    params_schema: {},
  },
  {
    id: "video_flow_bridge",
    layer: "tools",
    name: "影音流程橋接",
    description: "影音腳本、分鏡關鍵幀與交付包。",
    immutable: false,
    depends_on: [],
    cost_hint: "中",
    default_enabled: true,
    params_schema: {},
  },
  {
    id: "always_on_newsjack",
    layer: "tools",
    name: "Always-On 時事借勢",
    description: "編輯日曆、抗疲勞與時事篩選。",
    immutable: false,
    depends_on: [],
    cost_hint: "低",
    default_enabled: true,
    params_schema: {},
  },
  // Resilience
  {
    id: "durable_checkpoints",
    layer: "resilience",
    name: "Durable Checkpoints",
    description: "S5 逐項斷點落盤與續跑快取。",
    immutable: false,
    depends_on: [],
    cost_hint: "0 token（本機檔案）",
    default_enabled: true,
    params_schema: {},
  },
  {
    id: "step_budget_guard",
    layer: "resilience",
    name: "單步預算護欄",
    description: "以 max_turns / max_cost_usd 覆寫限制單步消耗。",
    immutable: false,
    depends_on: [],
    cost_hint: "0 token",
    default_enabled: true,
    params_schema: {},
  },
  {
    id: "single_item_resilience",
    layer: "resilience",
    name: "單卡容錯",
    description: "S5 單張非驗證失敗不中斷整批。",
    immutable: false,
    depends_on: [],
    cost_hint: "0 token",
    default_enabled: true,
    params_schema: {},
  },
];

const CATALOG_BY_ID = new Map(HARNESS_CAPABILITY_CATALOG.map((cap) => [cap.id, cap]));

function defaultParams(): HarnessParams {
  return {
    vlm_min_score: 60,
    vlm_mode: "blocking",
    max_auto_revisions: 2,
    default_risk_appetite: "bold",
    max_turns_override: null,
    max_cost_usd_override: null,
  };
}

function normalizeCapabilities(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  for (const cap of HARNESS_CAPABILITY_CATALOG) {
    out[cap.id] = typeof source[cap.id] === "boolean" ? (source[cap.id] as boolean) : cap.default_enabled;
  }
  return out;
}

function normalizeParams(raw: unknown, fallback: HarnessParams = defaultParams()): HarnessParams {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const vlmMin = typeof source.vlm_min_score === "number" ? source.vlm_min_score : fallback.vlm_min_score;
  const vlmModeRaw = source.vlm_mode;
  const vlmMode =
    vlmModeRaw === "blocking" || vlmModeRaw === "warn_only" ? vlmModeRaw : fallback.vlm_mode;
  const revisionsRaw = source.max_auto_revisions;
  const revisions =
    typeof revisionsRaw === "number" ? revisionsRaw : fallback.max_auto_revisions;
  const riskRaw = source.default_risk_appetite;
  const risk =
    riskRaw === "safe" || riskRaw === "bold" || riskRaw === "wild"
      ? riskRaw
      : fallback.default_risk_appetite;
  const turns = source.max_turns_override;
  const cost = source.max_cost_usd_override;
  return {
    vlm_min_score: vlmMin,
    vlm_mode: vlmMode,
    max_auto_revisions: revisions,
    default_risk_appetite: risk,
    max_turns_override:
      turns === null
        ? null
        : turns === undefined
          ? fallback.max_turns_override ?? null
          : typeof turns === "number"
            ? turns
            : fallback.max_turns_override ?? null,
    max_cost_usd_override:
      cost === null
        ? null
        : cost === undefined
          ? fallback.max_cost_usd_override ?? null
          : typeof cost === "number"
            ? cost
            : fallback.max_cost_usd_override ?? null,
  };
}

function presetPath(registryDir: string, presetId: string): string {
  const safe = presetId.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safe || safe !== presetId) throw new ValidationError(`底座範本 ID 不合法：${presetId}`);
  return path.join(registryDir, "harnesses", `${safe}.yaml`);
}

export function loadHarnessPreset(registryDir: string, presetId: string): HarnessPresetFile {
  const file = presetPath(registryDir, presetId);
  if (!fs.existsSync(file)) throw new ValidationError(`找不到底座範本：${presetId}`);
  let raw: unknown;
  try {
    raw = parseYaml(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new ValidationError(`底座範本 YAML 解析失敗：${presetId}（${error instanceof Error ? error.message : String(error)}）`);
  }
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    id: typeof obj.id === "string" && obj.id ? obj.id : presetId,
    name: typeof obj.name === "string" && obj.name ? obj.name : presetId,
    description: typeof obj.description === "string" ? obj.description : "",
    is_default: presetId === DEFAULT_HARNESS_PRESET_ID,
    capabilities: normalizeCapabilities(obj.capabilities),
    params: normalizeParams(obj.params),
  };
}

export function listHarnessPresets(registryDir: string): HarnessPresetSummary[] {
  const dir = path.join(registryDir, "harnesses");
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((name) => name.endsWith(".yaml")).sort();
  const presets: HarnessPresetSummary[] = [];
  for (const file of files) {
    const id = file.slice(0, -".yaml".length);
    try {
      const preset = loadHarnessPreset(registryDir, id);
      presets.push({ ...preset, is_default: id === DEFAULT_HARNESS_PRESET_ID });
    } catch {
      // ignore malformed preset file in listing
    }
  }
  // 預設範本排最前面，其餘依名稱排序
  return presets.sort((a, b) => {
    if (a.is_default && !b.is_default) return -1;
    if (!a.is_default && b.is_default) return 1;
    return a.name.localeCompare(b.name, "zh-Hant");
  });
}

function readOverrideFile(filePath: string): { exists: boolean; raw: string; parsed: Record<string, unknown>; sha256: string | null } {
  if (!fs.existsSync(filePath)) return { exists: false, raw: "", parsed: {}, sha256: null };
  const raw = fs.readFileSync(filePath, "utf8");
  let parsed: Record<string, unknown> = {};
  try {
    const value = parseYaml(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  return { exists: true, raw, parsed, sha256: sha256Text(raw) };
}

export function tenantHarnessOverridePath(tenantDir: string): string {
  return path.join(tenantDir, "overrides", "harness.yaml");
}

export function brandHarnessOverridePath(brandDir: string): string {
  return path.join(brandDir, "harness.yaml");
}

export function validateHarnessConfig(
  capabilities: Record<string, boolean>,
  params: Partial<HarnessParams>,
): void {
  const normalizedCaps = normalizeCapabilities(capabilities);
  for (const cap of HARNESS_CAPABILITY_CATALOG) {
    if (cap.immutable && normalizedCaps[cap.id] !== true) {
      throw new ValidationError(
        `安全硬邊界：核心能力 ${cap.id}（${cap.name}）為 immutable，不可關閉。`,
        { capability: cap.id, immutable: true },
      );
    }
  }
  for (const cap of HARNESS_CAPABILITY_CATALOG) {
    if (!normalizedCaps[cap.id]) continue;
    const deps = cap.depends_on ?? [];
    if (deps.length === 0) continue;
    if (cap.id === "vlm_visual_qa") {
      const anyEnabled = deps.some((dep) => normalizedCaps[dep] === true);
      if (!anyEnabled) {
        throw new ValidationError(
          `依賴矛盾：啟用 vlm_visual_qa 時，必須至少開啟 image_generation 或 playwright_layout 其中之一。`,
          { capability: cap.id, depends_on: deps },
        );
      }
      continue;
    }
    const missing = deps.filter((dep) => normalizedCaps[dep] !== true);
    if (missing.length > 0) {
      throw new ValidationError(
        `依賴矛盾：啟用 ${cap.id} 時，必須同時開啟 ${missing.join("、")}。`,
        { capability: cap.id, missing },
      );
    }
  }
  const mergedParams = normalizeParams(params);
  if (!Number.isFinite(mergedParams.vlm_min_score) || mergedParams.vlm_min_score < 0 || mergedParams.vlm_min_score > 100) {
    throw new ValidationError("vlm_min_score 必須為 0–100 的數字。");
  }
  if (!["blocking", "warn_only"].includes(mergedParams.vlm_mode)) {
    throw new ValidationError("vlm_mode 必須為 blocking 或 warn_only。");
  }
  if (!Number.isInteger(mergedParams.max_auto_revisions) || mergedParams.max_auto_revisions < 0) {
    throw new ValidationError("max_auto_revisions 必須為非負整數。");
  }
  if (!["safe", "bold", "wild"].includes(mergedParams.default_risk_appetite)) {
    throw new ValidationError("default_risk_appetite 必須為 safe / bold / wild。");
  }
  if (mergedParams.max_turns_override !== null && mergedParams.max_turns_override !== undefined) {
    if (!Number.isInteger(mergedParams.max_turns_override) || mergedParams.max_turns_override < 1) {
      throw new ValidationError("max_turns_override 必須為正整數或 null。");
    }
  }
  if (mergedParams.max_cost_usd_override !== null && mergedParams.max_cost_usd_override !== undefined) {
    if (!Number.isFinite(mergedParams.max_cost_usd_override) || mergedParams.max_cost_usd_override < 0) {
      throw new ValidationError("max_cost_usd_override 必須為非負數字或 null。");
    }
  }
}

function applyOverrideToState(
  registryDir: string,
  currentState: {
    presetId: string;
    presetName: string;
    capabilities: Record<string, boolean>;
    params: HarnessParams;
  },
  override: Record<string, unknown>,
): { presetId: string; capabilities: Record<string, boolean>; params: HarnessParams; presetName: string } {
  const requestedPreset =
    typeof override.preset_id === "string" && override.preset_id.trim()
      ? override.preset_id.trim()
      : undefined;
  const switchingPreset = Boolean(requestedPreset && requestedPreset !== currentState.presetId);
  const presetId = switchingPreset ? requestedPreset! : currentState.presetId;
  let presetName = currentState.presetName;
  let caps: Record<string, boolean>;
  let baseParams: HarnessParams;
  if (switchingPreset) {
    const preset = loadHarnessPreset(registryDir, presetId);
    presetName = preset.name;
    caps = normalizeCapabilities(preset.capabilities);
    baseParams = normalizeParams(preset.params);
  } else {
    caps = { ...currentState.capabilities };
    baseParams = { ...currentState.params };
  }
  const rawCaps = override.capabilities;
  if (rawCaps && typeof rawCaps === "object" && !Array.isArray(rawCaps)) {
    for (const cap of HARNESS_CAPABILITY_CATALOG) {
      const val = (rawCaps as Record<string, unknown>)[cap.id];
      if (typeof val === "boolean") caps[cap.id] = val;
    }
  }
  const params = normalizeParams(override.params, baseParams);
  return { presetId, capabilities: caps, params, presetName };
}

export function resolveEffectiveHarness(
  registryDir: string,
  tenantDir?: string,
  brandDir?: string,
): HarnessEffectiveConfig {
  const defaultPreset = loadHarnessPreset(registryDir, DEFAULT_HARNESS_PRESET_ID);
  let state = {
    presetId: DEFAULT_HARNESS_PRESET_ID,
    presetName: defaultPreset.name,
    capabilities: normalizeCapabilities(defaultPreset.capabilities),
    params: normalizeParams(defaultPreset.params),
  };
  let tenantOverrideExists = false;
  let brandOverrideExists = false;
  let tenantSha: string | null = null;
  let brandSha: string | null = null;

  if (tenantDir) {
    const tenantFile = readOverrideFile(tenantHarnessOverridePath(tenantDir));
    if (tenantFile.exists) {
      tenantOverrideExists = true;
      tenantSha = tenantFile.sha256;
      state = applyOverrideToState(registryDir, state, tenantFile.parsed);
    }
  }
  if (brandDir) {
    const brandFile = readOverrideFile(brandHarnessOverridePath(brandDir));
    if (brandFile.exists) {
      brandOverrideExists = true;
      brandSha = brandFile.sha256;
      state = applyOverrideToState(registryDir, state, brandFile.parsed);
    }
  }
  validateHarnessConfig(state.capabilities, state.params);
  const source_scope: HarnessEffectiveConfig["source_scope"] = brandOverrideExists
    ? "brand"
    : tenantOverrideExists
      ? "tenant"
      : "engine";
  return {
    preset_id: state.presetId,
    preset_name: state.presetName,
    source_scope,
    capabilities: state.capabilities,
    params: state.params,
    tenant_sha256: tenantSha,
    brand_sha256: brandSha,
    tenant_override_exists: tenantOverrideExists,
    brand_override_exists: brandOverrideExists,
  };
}

function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

function defaultRegistryDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..", "registry");
}

export function saveHarnessOverride(
  scopeDir: string,
  payload: HarnessOverridePayload,
  expectedSha256?: string,
  registryDir: string = defaultRegistryDir(),
): { config_sha256: string; path: string; preset_id: string } {
  const file = path.join(scopeDir, "harness.yaml");
  const existing = readOverrideFile(file);
  assertExpectedSha256(existing.raw, expectedSha256, "Pi 底座覆寫");

  const existingObj = existing.parsed;
  const requestedPreset =
    typeof payload.preset_id === "string" && payload.preset_id.trim()
      ? payload.preset_id.trim()
      : typeof existingObj.preset_id === "string" && existingObj.preset_id.trim()
        ? existingObj.preset_id.trim()
        : DEFAULT_HARNESS_PRESET_ID;
  const preset = loadHarnessPreset(registryDir, requestedPreset);
  const caps = normalizeCapabilities(preset.capabilities);
  let params = normalizeParams(preset.params);
  // 若沿用同一 preset，先套用既有覆寫（支援部分更新）
  if (
    existing.exists &&
    (payload.preset_id === undefined ||
      (typeof existingObj.preset_id === "string" && existingObj.preset_id === requestedPreset))
  ) {
    if (existingObj.capabilities && typeof existingObj.capabilities === "object" && !Array.isArray(existingObj.capabilities)) {
      for (const cap of HARNESS_CAPABILITY_CATALOG) {
        const val = (existingObj.capabilities as Record<string, unknown>)[cap.id];
        if (typeof val === "boolean") caps[cap.id] = val;
      }
    }
    params = normalizeParams(existingObj.params, params);
  }
  if (payload.capabilities && typeof payload.capabilities === "object" && !Array.isArray(payload.capabilities)) {
    for (const cap of HARNESS_CAPABILITY_CATALOG) {
      const val = (payload.capabilities as Record<string, unknown>)[cap.id];
      if (typeof val === "boolean") caps[cap.id] = val;
    }
  }
  if (payload.params && typeof payload.params === "object" && !Array.isArray(payload.params)) {
    params = normalizeParams({ ...params, ...(payload.params as Record<string, unknown>) }, params);
  }
  validateHarnessConfig(caps, params);

  const baseRaw = existing.exists
    ? existing.raw
    : "# Pi 底座覆寫（由 Setup 產生；保留註解）\n";
  const rawAfter = updateYamlPreservingComments(baseRaw, (doc) => {
    doc.set("preset_id", requestedPreset);
    doc.set("capabilities", caps);
    doc.set("params", params);
  });
  const normalized = rawAfter.endsWith("\n") ? rawAfter : `${rawAfter}\n`;
  writeFileAtomic(file, normalized);
  return { config_sha256: sha256Text(normalized), path: file, preset_id: requestedPreset };
}

export function resetHarnessOverride(
  scopeDir: string,
  expectedSha256?: string,
): { removed: boolean; path: string } {
  const file = path.join(scopeDir, "harness.yaml");
  if (!fs.existsSync(file)) return { removed: false, path: file };
  const raw = fs.readFileSync(file, "utf8");
  assertExpectedSha256(raw, expectedSha256, "Pi 底座覆寫");
  fs.rmSync(file, { force: true });
  return { removed: true, path: file };
}

export function getHarnessCapabilityDef(id: string): HarnessCapabilityDef | undefined {
  return CATALOG_BY_ID.get(id);
}

export { ConflictError };
