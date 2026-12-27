/**
 * Bot Registry（proposal §3）：base `registry/bots/<safe_dir>/bot.yaml` ⊕ tenant
 * `overrides/bots/<safe_dir>/bot.override.yaml` → canonical merged config → digests。
 *
 * Phase 1（pre-cutover）：
 * - bot 設定是 derived read-only projection；舊 role YAML／assistant_model 仍是權威。
 * - Layer 1 語法錯誤只隔離該 bot（quarantine），其他 bot 不受影響。
 * - server 內建 singleton（orchestrator / workspace-assistant）定義缺失或重複 → fail closed。
 * - 不 store 任何金鑰；provider/model 的存在性與啟用狀態屬 Layer 2（bot-model resolver）。
 */
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { ModelBinding } from "../../shared/types";
import {
  BOT_PURPOSES,
  type BotA2AConfig,
  type BotBudget,
  type BotCapabilities,
  type BotEntry,
  type BotKind,
  type BotMergedConfig,
  type BotPurpose,
  type BotQuarantineReasonCode,
  type BotStatus,
  type LoadedBot,
} from "../../shared/bot-types";
import { validateBotModelBinding, validateBotPurposeOverrides } from "../../shared/bot-model-binding";
import { isValidBotId } from "./bot-id";
import { botIdFromSafeDir, botIdSafeDir, ORCHESTRATOR_BOT_ID, WORKSPACE_ASSISTANT_BOT_ID } from "./bot-id";
import {
  computeBotSectionDigests,
  computeDisplayDigest,
  computeEffectiveBotDigest,
  normalizeBindingForDigest,
} from "./bot-digest";
import { HARNESS_PROPOSAL_KINDS, HARNESS_TOOL_IDS } from "../../shared/harness-scope";
import { ASSISTANT_PROMPT_MODULE_IDS } from "./assistant-harness-router";
import { CORE_SKILL_WHITELIST } from "./skill-composer";
import { sha256Text } from "./yaml-guard";
import { loadEffectiveRoleProfile } from "../engine/override-resolver";
import { isBotCutoverActiveForTenantDir } from "./bot-cutover-state";
import {
  BOT_TOMBSTONE_FILENAME,
  loadTombstoneBotFromRevisions,
  readTombstoneMarker,
} from "./bot-tombstone";

export class BotRegistryFatalError extends Error {
  readonly code = "INVALID_BOT_REGISTRY" as const;
  constructor(message: string) {
    super(message);
    this.name = "BotRegistryFatalError";
  }
}

const SAFE_PROMPT_MODULES = ["base-assistant", "scope-boundary"] as const;
const PROMPT_MODULE_SET = new Set<string>(ASSISTANT_PROMPT_MODULE_IDS);
const TOOL_ID_SET = new Set<string>(HARNESS_TOOL_IDS);
const PROPOSAL_KIND_SET = new Set<string>(HARNESS_PROPOSAL_KINDS);
const ROLE_REF_RE = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*){0,3}$/;
const SKILL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

const BASE_ALLOWED_KEYS = new Set([
  "schema_version",
  "bot_revision",
  "id",
  "kind",
  "display_name",
  "description",
  "role_ref",
  "status",
  "model_binding",
  "purpose_overrides",
  "profiles",
  "prompt_modules",
  "skills",
  "capabilities",
  "a2a",
  "budget",
]);

const OVERRIDE_ALLOWED_KEYS = new Set([
  "status",
  "model_binding",
  "purpose_overrides",
  "profiles",
  "prompt_modules",
  "skills",
  "capabilities",
  "a2a",
  "budget",
  "description",
]);

const SINGLETON_OVERRIDE_ALLOWED_KEYS = new Set(["model_binding", "purpose_overrides"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

class ValidationFailure extends Error {
  readonly reasonCode: BotQuarantineReasonCode;
  constructor(reasonCode: BotQuarantineReasonCode, message: string) {
    super(message);
    this.reasonCode = reasonCode;
  }
}

function failBase(message: string): never {
  throw new ValidationFailure("INVALID_BOT_REGISTRY", message);
}

function failOverride(message: string): never {
  throw new ValidationFailure("INVALID_BOT_OVERRIDE", message);
}

function realPathInside(rootDir: string, targetPath: string): boolean {
  try {
    if (!fs.existsSync(targetPath)) return false;
    const rootReal = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir);
    const targetReal = fs.realpathSync(targetPath);
    return targetReal === rootReal || targetReal.startsWith(rootReal + path.sep);
  } catch {
    return false;
  }
}

function availableProfileIds(registryDir: string): Set<string> {
  const ids = new Set<string>();
  const dir = path.join(registryDir, "harness-router", "profiles");
  try {
    if (fs.existsSync(dir)) {
      for (const entry of fs.readdirSync(dir)) {
        if (!entry.endsWith(".yaml") && !entry.endsWith(".yml")) continue;
        const file = path.join(dir, entry);
        try {
          const parsed = parseYaml(fs.readFileSync(file, "utf8")) as Record<string, unknown> | null;
          ids.add(typeof parsed?.id === "string" ? parsed.id : entry.replace(/\.ya?ml$/, ""));
        } catch {
          ids.add(entry.replace(/\.ya?ml$/, ""));
        }
      }
    }
  } catch {
    // ignore: 空集合代表所有 profile 無效（fail closed）
  }
  return ids;
}

export interface SkillValidationContext {
  registryDir: string;
  tenantDir?: string;
  requireKnown: boolean;
}

function skillExists(name: string, ctx: SkillValidationContext): boolean {
  if ((CORE_SKILL_WHITELIST as readonly string[]).includes(name)) return true;
  const candidates: string[] = [];
  if (ctx.tenantDir) {
    candidates.push(path.join(ctx.tenantDir, "overrides", "skills", name, "SKILL.md"));
    candidates.push(path.join(ctx.tenantDir, "skills", name, "SKILL.md"));
  }
  candidates.push(path.join(ctx.registryDir, "skills", name, "SKILL.md"));
  for (const file of candidates) {
    try {
      if (fs.existsSync(file) && fs.statSync(file).isFile()) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

function validateSkillList(
  value: unknown,
  fail: (message: string) => never,
  label: string,
  ctx: SkillValidationContext,
): string[] {
  if (!isStringArray(value)) fail(`${label} 必須是字串陣列`);
  const out: string[] = [];
  for (const raw of value as string[]) {
    const name = raw.trim();
    if (
      !name ||
      name.length > 128 ||
      !SKILL_NAME_RE.test(name) ||
      name.includes("..") ||
      name.startsWith(".")
    ) {
      fail(`${label} 含不合法 skill 名稱：${raw}`);
    }
    if (out.includes(name)) fail(`${label} 含重複 skill：${name}`);
    if (ctx.requireKnown && !skillExists(name, ctx)) {
      fail(`${label} 含未知或缺少內容的 skill：${name}`);
    }
    out.push(name);
  }
  return out;
}

function validateStringListNoDup(
  value: unknown,
  fail: (message: string) => never,
  label: string,
  isValid: (id: string) => boolean,
): string[] {
  if (!isStringArray(value)) fail(`${label} 必須是字串陣列`);
  const out: string[] = [];
  for (const raw of value as string[]) {
    if (!isValid(raw)) fail(`${label} 含未知或不合法 id：${raw}`);
    if (out.includes(raw)) fail(`${label} 含重複 id：${raw}`);
    out.push(raw);
  }
  return out;
}

function validateCapabilitiesBase(
  value: unknown,
  fail: (message: string) => never,
  label: string,
): BotCapabilities {
  if (!isRecord(value)) fail(`${label} 必須是物件`);
  for (const key of Object.keys(value)) {
    if (key !== "tools" && key !== "proposal_kinds") fail(`${label} 含未知欄位：${key}`);
  }
  const parseSet = (raw: unknown, field: "tools" | "proposal_kinds"): string[] => {
    if (raw === undefined) return [];
    if (!isStringArray(raw)) fail(`${label}.${field} 必須是字串陣列`);
    const registrySet = field === "tools" ? TOOL_ID_SET : PROPOSAL_KIND_SET;
    const out: string[] = [];
    for (const id of raw as string[]) {
      if (!registrySet.has(id)) fail(`${label}.${field} 含未註冊 id：${id}`);
      if (!out.includes(id)) out.push(id);
    }
    return out;
  };
  return {
    tools: parseSet(value.tools, "tools"),
    proposal_kinds: parseSet(value.proposal_kinds, "proposal_kinds"),
  };
}

type CapabilitiesPatch = { tools?: string[]; proposal_kinds?: string[] };

/** override：只回傳有出現的巢狀欄位（省略就繼承 base，不得變成 []）。 */
function validateCapabilitiesPatch(
  value: unknown,
  fail: (message: string) => never,
  label: string,
  baseCapabilities: BotCapabilities,
): CapabilitiesPatch {
  if (!isRecord(value)) fail(`${label} 必須是物件`);
  for (const key of Object.keys(value)) {
    if (key !== "tools" && key !== "proposal_kinds") fail(`${label} 含未知欄位：${key}`);
  }
  const out: CapabilitiesPatch = {};
  for (const field of ["tools", "proposal_kinds"] as const) {
    if (!Object.prototype.hasOwnProperty.call(value, field)) continue;
    const raw = value[field];
    if (!isStringArray(raw)) fail(`${label}.${field} 必須是字串陣列`);
    const registrySet = field === "tools" ? TOOL_ID_SET : PROPOSAL_KIND_SET;
    const baseSet = new Set(baseCapabilities[field]);
    const parsed: string[] = [];
    for (const id of raw as string[]) {
      if (!registrySet.has(id)) fail(`${label}.${field} 含未註冊 id：${id}`);
      if (!baseSet.has(id)) fail(`${label}.${field} 不得超出 base 宣告：${id}`);
      if (!parsed.includes(id)) parsed.push(id);
    }
    out[field] = parsed;
  }
  return out;
}

function validateA2ABase(
  value: unknown,
  fail: (message: string) => never,
  label: string,
): BotA2AConfig {
  if (!isRecord(value)) fail(`${label} 必須是物件`);
  for (const key of Object.keys(value)) {
    if (key !== "inbox" && key !== "outbox" && key !== "auto_reply") {
      fail(`${label} 含未知欄位：${key}`);
    }
  }
  if (value.auto_reply !== undefined && value.auto_reply !== false) {
    fail(`${label}.auto_reply 必須為 false（v1 固定 false）`);
  }
  if (!isRecord(value.inbox)) fail(`${label}.inbox 必須是物件`);
  if (!isRecord(value.outbox)) fail(`${label}.outbox 必須是物件`);
  const inboxRaw = value.inbox as Record<string, unknown>;
  const outboxRaw = value.outbox as Record<string, unknown>;
  for (const key of Object.keys(inboxRaw)) {
    if (key !== "allow" && key !== "max_hops") fail(`${label}.inbox 含未知欄位：${key}`);
  }
  for (const key of Object.keys(outboxRaw)) {
    if (key !== "allow") fail(`${label}.outbox 含未知欄位：${key}`);
  }
  const parseAllow = (raw: unknown, field: string): string[] => {
    if (raw === undefined) return [];
    if (!isStringArray(raw)) fail(`${label}.${field} 必須是字串陣列`);
    const out: string[] = [];
    for (const id of raw as string[]) {
      if (!isValidBotId(id)) fail(`${label}.${field} 含不合法 bot id：${id}`);
      if (!out.includes(id)) out.push(id);
    }
    return out;
  };
  let maxHops = 1;
  if (inboxRaw.max_hops !== undefined) {
    if (typeof inboxRaw.max_hops !== "number" || !Number.isInteger(inboxRaw.max_hops)) {
      fail(`${label}.inbox.max_hops 必須是整數`);
    }
    maxHops = inboxRaw.max_hops as number;
    if (maxHops < 1 || maxHops > 2) fail(`${label}.inbox.max_hops 必須在 1..2`);
  }
  return {
    inbox: { allow: parseAllow(inboxRaw.allow, "inbox.allow"), max_hops: maxHops },
    outbox: { allow: parseAllow(outboxRaw.allow, "outbox.allow") },
    auto_reply: false,
  };
}

interface A2APatch {
  inbox?: { allow?: string[]; max_hops?: number };
  outbox?: { allow?: string[] };
}

/** override：只回傳有出現的巢狀欄位（省略就繼承 base）。 */
function validateA2APatch(
  value: unknown,
  fail: (message: string) => never,
  label: string,
  baseA2A: BotA2AConfig,
): A2APatch {
  if (!isRecord(value)) fail(`${label} 必須是物件`);
  for (const key of Object.keys(value)) {
    if (key !== "inbox" && key !== "outbox") fail(`${label} 含未知欄位：${key}`);
  }
  const out: A2APatch = {};
  if (Object.prototype.hasOwnProperty.call(value, "inbox")) {
    const inbox = value.inbox;
    if (!isRecord(inbox)) fail(`${label}.inbox 必須是物件`);
    for (const key of Object.keys(inbox)) {
      if (key !== "allow" && key !== "max_hops") fail(`${label}.inbox 含未知欄位：${key}`);
    }
    const inboxOut: { allow?: string[]; max_hops?: number } = {};
    if (Object.prototype.hasOwnProperty.call(inbox, "allow")) {
      if (!isStringArray(inbox.allow)) fail(`${label}.inbox.allow 必須是字串陣列`);
      const baseSet = new Set(baseA2A.inbox.allow);
      const list: string[] = [];
      for (const id of inbox.allow as string[]) {
        if (!isValidBotId(id)) fail(`${label}.inbox.allow 含不合法 bot id：${id}`);
        if (!baseSet.has(id)) fail(`${label}.inbox.allow 不得超出 base：${id}`);
        if (!list.includes(id)) list.push(id);
      }
      inboxOut.allow = list;
    }
    if (Object.prototype.hasOwnProperty.call(inbox, "max_hops")) {
      const hops = inbox.max_hops;
      if (typeof hops !== "number" || !Number.isInteger(hops)) {
        fail(`${label}.inbox.max_hops 必須是整數`);
      }
      if ((hops as number) < 1 || (hops as number) > 2) {
        fail(`${label}.inbox.max_hops 必須在 1..2`);
      }
      if ((hops as number) > baseA2A.inbox.max_hops) {
        fail(`${label}.inbox.max_hops 不得大於 base`);
      }
      inboxOut.max_hops = hops as number;
    }
    out.inbox = inboxOut;
  }
  if (Object.prototype.hasOwnProperty.call(value, "outbox")) {
    const outbox = value.outbox;
    if (!isRecord(outbox)) fail(`${label}.outbox 必須是物件`);
    for (const key of Object.keys(outbox)) {
      if (key !== "allow") fail(`${label}.outbox 含未知欄位：${key}`);
    }
    if (Object.prototype.hasOwnProperty.call(outbox, "allow")) {
      if (!isStringArray(outbox.allow)) fail(`${label}.outbox.allow 必須是字串陣列`);
      const baseSet = new Set(baseA2A.outbox.allow);
      const list: string[] = [];
      for (const id of outbox.allow as string[]) {
        if (!isValidBotId(id)) fail(`${label}.outbox.allow 含不合法 bot id：${id}`);
        if (!baseSet.has(id)) fail(`${label}.outbox.allow 不得超出 base：${id}`);
        if (!list.includes(id)) list.push(id);
      }
      out.outbox = { allow: list };
    } else {
      out.outbox = {};
    }
  }
  return out;
}

function validateBudget(
  value: unknown,
  fail: (message: string) => never,
  label: string,
  baseBudget?: BotBudget,
): BotBudget {
  if (!isRecord(value)) fail(`${label} 必須是物件`);
  for (const key of Object.keys(value)) {
    if (key !== "max_cost_usd_per_day" && key !== "max_turns") {
      fail(`${label} 含未知欄位：${key}`);
    }
  }
  const out: BotBudget = {};
  if (value.max_cost_usd_per_day !== undefined) {
    const v = value.max_cost_usd_per_day;
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
      fail(`${label}.max_cost_usd_per_day 必須為正數`);
    }
    if (baseBudget && (baseBudget.max_cost_usd_per_day === undefined || v > baseBudget.max_cost_usd_per_day)) {
      fail(`${label}.max_cost_usd_per_day 不得大於 base`);
    }
    out.max_cost_usd_per_day = v as number;
  }
  if (value.max_turns !== undefined) {
    const v = value.max_turns;
    if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
      fail(`${label}.max_turns 必須為正整數`);
    }
    if (baseBudget && (baseBudget.max_turns === undefined || v > baseBudget.max_turns)) {
      fail(`${label}.max_turns 不得大於 base`);
    }
    out.max_turns = v as number;
  }
  return out;
}

interface ParsedBase {
  id: string;
  kind: BotKind;
  role_ref: string | null;
  display_name: string;
  description: string;
  status: BotStatus;
  model_binding: ModelBinding | null;
  purpose_overrides: Partial<Record<BotPurpose, ModelBinding>>;
  profiles: string[];
  prompt_modules: string[];
  skills: string[];
  capabilities: BotCapabilities;
  a2a: BotA2AConfig;
  budget: BotBudget;
  bot_revision: number;
}

interface ParsedOverride {
  status?: BotStatus;
  model_binding?: ModelBinding;
  purpose_overrides?: Partial<Record<BotPurpose, ModelBinding | null>>;
  profiles?: string[];
  prompt_modules?: string[];
  skills?: string[]; // null-yaml → []
  capabilities?: CapabilitiesPatch;
  a2a?: A2APatch;
  budget?: BotBudget;
  description?: string;
}

function parseBaseBot(
  raw: unknown,
  context: {
    decodedId: string;
    safeDir: string;
    profileIds: Set<string>;
    registryDir: string;
    tenantDir?: string;
  },
): ParsedBase {
  if (!isRecord(raw)) failBase("bot.yaml 必須是物件");
  for (const key of Object.keys(raw)) {
    if (!BASE_ALLOWED_KEYS.has(key)) failBase(`bot.yaml 含未知欄位：${key}`);
  }
  if (raw.schema_version !== 1) failBase("schema_version 必須為 1");
  if (typeof raw.bot_revision !== "number" || !Number.isInteger(raw.bot_revision) || raw.bot_revision < 1) {
    failBase("bot_revision 必須為 >=1 的整數");
  }
  if (raw.id !== context.decodedId) {
    throw new ValidationFailure("INVALID_BOT_ID_PATH", "safe_dir 解碼後與 bot.yaml id 不一致");
  }
  const id = raw.id as string;
  if (!isValidBotId(id)) failBase("id 不是合法 bot_id");
  if (botIdSafeDir(id) !== context.safeDir) {
    throw new ValidationFailure("INVALID_BOT_ID_PATH", "safe_dir 不是 canonical 編碼");
  }
  const kind = raw.kind;
  if (kind !== "role" && kind !== "orchestrator" && kind !== "workspace-assistant") {
    failBase("kind 必須為 role | orchestrator | workspace-assistant");
  }
  let roleRef: string | null = null;
  if (kind === "role") {
    if (typeof raw.role_ref !== "string" || !ROLE_REF_RE.test(raw.role_ref)) {
      failBase("kind=role 必須有合法 role_ref");
    }
    roleRef = raw.role_ref;
    if (id !== `role:${roleRef}`) {
      failBase(`kind=role 的 id 必須等於 role:<role_ref>（收到 id=${id}, role_ref=${roleRef}）`);
    }
  } else {
    if (raw.role_ref !== undefined && raw.role_ref !== null) {
      failBase(`${kind} 不得有 role_ref`);
    }
    if (id !== kind) {
      failBase(`kind=${kind} 的 id 必須為 ${kind}（收到 ${id}）`);
    }
  }
  const status = raw.status;
  if (status !== "active" && status !== "disabled" && status !== "deleted") {
    failBase("status 必須為 active | disabled | deleted");
  }
  if (typeof raw.display_name !== "string" || !raw.display_name.trim()) {
    failBase("display_name 必須為非空字串");
  }
  if (raw.description !== undefined && typeof raw.description !== "string") {
    failBase("description 必須是字串");
  }
  let modelBinding: ModelBinding | null = null;
  if (raw.model_binding !== undefined && raw.model_binding !== null) {
    const validated = validateBotModelBinding(raw.model_binding, { label: "model_binding" });
    if (!validated.ok) failBase(validated.message);
    modelBinding = validated.binding;
  }
  const purposeOverrides: Partial<Record<BotPurpose, ModelBinding>> = {};
  if (raw.purpose_overrides !== undefined && raw.purpose_overrides !== null) {
    const validated = validateBotPurposeOverrides(raw.purpose_overrides, {
      label: "purpose_overrides",
      allowNull: true,
    });
    if (!validated.ok) failBase(validated.message);
    for (const [key, binding] of Object.entries(validated.overrides)) {
      if (binding) purposeOverrides[key as BotPurpose] = binding;
    }
  }
  if (!isStringArray(raw.profiles)) failBase("profiles 必須是字串陣列");
  const profiles = validateStringListNoDup(raw.profiles, failBase, "profiles", (id) =>
    context.profileIds.has(id),
  );
  if (!isStringArray(raw.prompt_modules)) failBase("prompt_modules 必須是字串陣列");
  const promptModules = validateStringListNoDup(raw.prompt_modules, failBase, "prompt_modules", (id) =>
    PROMPT_MODULE_SET.has(id),
  );
  for (const required of SAFE_PROMPT_MODULES) {
    if (!promptModules.includes(required)) failBase(`prompt_modules 必須包含安全段 ${required}`);
  }
  const skills = validateSkillList(raw.skills ?? [], failBase, "skills", {
    registryDir: context.registryDir,
    tenantDir: context.tenantDir,
    requireKnown: true,
  });
  const capabilities = validateCapabilitiesBase(raw.capabilities ?? { tools: [], proposal_kinds: [] }, failBase, "capabilities");
  if (raw.a2a === undefined) failBase("a2a 必須存在");
  const a2a = validateA2ABase(raw.a2a, failBase, "a2a");
  if (a2a.inbox.max_hops < 1 || a2a.inbox.max_hops > 2) failBase("a2a.inbox.max_hops 必須在 1..2");
  const budget = raw.budget === undefined || raw.budget === null ? {} : validateBudget(raw.budget, failBase, "budget");
  return {
    id,
    kind,
    role_ref: roleRef,
    display_name: raw.display_name,
    description: typeof raw.description === "string" ? raw.description : "",
    status,
    model_binding: modelBinding,
    purpose_overrides: purposeOverrides,
    profiles,
    prompt_modules: promptModules,
    skills,
    capabilities,
    a2a,
    budget,
    bot_revision: raw.bot_revision as number,
  };
}

function parseTenantOverride(
  raw: unknown,
  base: ParsedBase,
  context: { profileIds: Set<string>; registryDir: string; tenantDir?: string },
): ParsedOverride {
  if (!isRecord(raw)) failOverride("bot.override.yaml 必須是物件");
  const singleton = base.kind === "orchestrator" || base.kind === "workspace-assistant";
  const allowed = singleton ? SINGLETON_OVERRIDE_ALLOWED_KEYS : OVERRIDE_ALLOWED_KEYS;
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) failOverride(`bot.override.yaml 含不可覆寫或不合法欄位：${key}`);
  }
  const out: ParsedOverride = {};
  if (raw.status !== undefined) {
    if (raw.status !== "active" && raw.status !== "disabled") {
      failOverride("override.status 只能是 active 或 disabled（tombstone 只能由刪除流程寫入）");
    }
    out.status = raw.status;
  }
  if (raw.description !== undefined) {
    if (raw.description === null) out.description = "";
    else if (typeof raw.description === "string") out.description = raw.description;
    else failOverride("override.description 必須是字串");
  }
  if (raw.model_binding !== undefined) {
    if (raw.model_binding === null) failOverride("override.model_binding 不可為 null（明確清除不適用）");
    const validated = validateBotModelBinding(raw.model_binding, { label: "override.model_binding" });
    if (!validated.ok) failOverride(validated.message);
    out.model_binding = validated.binding;
  }
  if (raw.purpose_overrides !== undefined) {
    const validated = validateBotPurposeOverrides(raw.purpose_overrides, {
      label: "override.purpose_overrides",
      allowNull: true,
    });
    if (!validated.ok) failOverride(validated.message);
    out.purpose_overrides = validated.overrides;
  }
  if (raw.profiles !== undefined) {
    if (!isStringArray(raw.profiles)) failOverride("override.profiles 必須是字串陣列");
    const profiles = validateStringListNoDup(raw.profiles, failOverride, "override.profiles", (id) =>
      context.profileIds.has(id),
    );
    const baseSet = new Set(base.profiles);
    for (const id of profiles) {
      if (!baseSet.has(id)) failOverride(`override.profiles 只能是 base 的子集：${id}`);
    }
    out.profiles = profiles;
  }
  if (raw.prompt_modules !== undefined) {
    if (!isStringArray(raw.prompt_modules)) failOverride("override.prompt_modules 必須是字串陣列");
    const modules = validateStringListNoDup(raw.prompt_modules, failOverride, "override.prompt_modules", (id) =>
      PROMPT_MODULE_SET.has(id),
    );
    const baseSet = new Set(base.prompt_modules);
    for (const id of modules) {
      if (!baseSet.has(id)) failOverride(`override.prompt_modules 只能是 base 的子集：${id}`);
    }
    out.prompt_modules = modules;
  }
  if (raw.skills !== undefined) {
    if (raw.skills === null) out.skills = [];
    else {
      out.skills = validateSkillList(raw.skills, failOverride, "override.skills", {
        registryDir: context.registryDir,
        tenantDir: context.tenantDir,
        requireKnown: true,
      });
    }
  }
  if (raw.capabilities !== undefined) {
    out.capabilities = validateCapabilitiesPatch(
      raw.capabilities,
      failOverride,
      "override.capabilities",
      base.capabilities,
    );
  }
  if (raw.a2a !== undefined) {
    if (!isRecord(raw.a2a)) failOverride("override.a2a 必須是物件");
    if (Object.prototype.hasOwnProperty.call(raw.a2a, "auto_reply")) {
      failOverride("override.a2a.auto_reply 是不可變欄位");
    }
    out.a2a = validateA2APatch(raw.a2a, failOverride, "override.a2a", base.a2a);
  }
  if (raw.budget !== undefined) {
    out.budget = validateBudget(raw.budget, failOverride, "override.budget", base.budget);
  }
  return out;
}

function mergeBotConfig(base: ParsedBase, override: ParsedOverride | null): BotMergedConfig {
  const mergedOverrides: Partial<Record<BotPurpose, ModelBinding>> = { ...base.purpose_overrides };
  if (override?.purpose_overrides) {
    for (const [key, value] of Object.entries(override.purpose_overrides)) {
      if (value === null) delete mergedOverrides[key as BotPurpose];
      else if (value) mergedOverrides[key as BotPurpose] = value;
    }
  }
  const capabilities: BotCapabilities = {
    tools: override?.capabilities?.tools ?? base.capabilities.tools,
    proposal_kinds: override?.capabilities?.proposal_kinds ?? base.capabilities.proposal_kinds,
  };
  const a2a: BotA2AConfig = {
    inbox: {
      allow: override?.a2a?.inbox?.allow ?? base.a2a.inbox.allow,
      max_hops: override?.a2a?.inbox?.max_hops ?? base.a2a.inbox.max_hops,
    },
    outbox: { allow: override?.a2a?.outbox?.allow ?? base.a2a.outbox.allow },
    auto_reply: false,
  };
  const budget: BotBudget = {
    ...base.budget,
    ...(override?.budget ?? {}),
  };
  return {
    id: base.id,
    kind: base.kind,
    role_ref: base.role_ref,
    status: override?.status ?? base.status,
    model_binding: override?.model_binding ?? base.model_binding,
    purpose_overrides: mergedOverrides,
    profiles: override?.profiles ?? base.profiles,
    prompt_modules: override?.prompt_modules ?? base.prompt_modules,
    skills: override?.skills ?? base.skills,
    capabilities: {
      tools: [...capabilities.tools],
      proposal_kinds: [...capabilities.proposal_kinds],
    },
    a2a,
    budget,
  };
}

function postMergeInvariants(
  config: BotMergedConfig,
  base: ParsedBase,
  registryDir: string,
  tenantDir: string | undefined,
): { effectiveRoleBinding: ModelBinding | null; roleProfile: Record<string, unknown> | null } {
  // 1. 安全 prompt 段不可被 tenant 刪除
  for (const required of SAFE_PROMPT_MODULES) {
    if (!config.prompt_modules.includes(required)) {
      failOverride(`合併後 prompt_modules 必須包含安全段 ${required}（不得由 tenant 刪除）`);
    }
  }
  // 2. kind/role_ref 與 base 一致；role bot 必須有有效 role profile
  if (config.kind !== base.kind) failOverride("kind 與 base 不一致");
  if (config.role_ref !== base.role_ref) failOverride("role_ref 與 base 不一致");
  let roleProfile: Record<string, unknown> | null = null;
  let effectiveRoleBinding: ModelBinding | null = null;
  if (config.kind === "role") {
    if (!config.role_ref) failOverride("kind=role 必須有 role_ref");
    if (config.status !== "deleted") {
      try {
        const loaded = loadEffectiveRoleProfile(registryDir, config.role_ref, tenantDir);
        roleProfile = loaded.profile as unknown as Record<string, unknown>;
      } catch (error) {
        failOverride(
          `role profile 不存在（${config.role_ref}）：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const rawBinding = roleProfile?.model_binding;
      if (rawBinding !== undefined && rawBinding !== null) {
        const validated = validateBotModelBinding(rawBinding, { label: `${config.role_ref}.model_binding` });
        if (validated.ok) effectiveRoleBinding = validated.binding;
      }
    }
  }
  // 3. capabilities 已驗證 ⊆ base；再做一次保險
  const baseTools = new Set(base.capabilities.tools);
  const baseKinds = new Set(base.capabilities.proposal_kinds);
  for (const tool of config.capabilities.tools) {
    if (!baseTools.has(tool)) failOverride(`capabilities.tools 超出 base：${tool}`);
  }
  for (const kind of config.capabilities.proposal_kinds) {
    if (!baseKinds.has(kind)) failOverride(`capabilities.proposal_kinds 超出 base：${kind}`);
  }
  // 4. bindings strict（合併後）
  if (config.model_binding) {
    const validated = validateBotModelBinding(config.model_binding, { label: "model_binding" });
    if (!validated.ok) failOverride(validated.message);
  }
  for (const [purpose, binding] of Object.entries(config.purpose_overrides)) {
    if (!binding) continue;
    const validated = validateBotModelBinding(binding, { purpose, label: `purpose_overrides.${purpose}` });
    if (!validated.ok) failOverride(validated.message);
  }
  // 5. a2a
  if (config.a2a.inbox.max_hops < 1 || config.a2a.inbox.max_hops > 2) {
    failOverride("a2a.inbox.max_hops 必須在 1..2");
  }
  if ((config.a2a as { auto_reply?: unknown }).auto_reply !== false) {
    failOverride("a2a.auto_reply 必須為 false");
  }
  // 6. budget
  if (config.budget.max_cost_usd_per_day !== undefined) {
    if (typeof config.budget.max_cost_usd_per_day !== "number" || config.budget.max_cost_usd_per_day <= 0) {
      failOverride("budget.max_cost_usd_per_day 必須為正數");
    }
  }
  if (config.budget.max_turns !== undefined) {
    if (!Number.isInteger(config.budget.max_turns) || config.budget.max_turns <= 0) {
      failOverride("budget.max_turns 必須為正整數");
    }
  }
  return { effectiveRoleBinding, roleProfile };
}

export interface BotLoadContext {
  registryDir: string;
  tenantDir?: string;
  tenantId?: string;
}

function readPendingMarker(dir: string): "pending_rebuild" | null {
  const marker = path.join(dir, "projection_state.json");
  if (!fs.existsSync(marker)) return null;
  if (!realPathInside(dir, marker)) return "pending_rebuild";
  try {
    const parsed = JSON.parse(fs.readFileSync(marker, "utf8")) as Record<string, unknown>;
    if (parsed.state === "pending_rebuild") return "pending_rebuild";
    return null;
  } catch {
    // 損壞的 marker 視為 pending_rebuild（fail closed）
    return "pending_rebuild";
  }
}

function buildLoadedBot(params: {
  base: ParsedBase;
  baseDigest: string;
  basePath: string;
  overridePath: string | null;
  overrideDigest: string | null;
  displayName?: string;
  description?: string;
  config: BotMergedConfig;
  botRevision: number;
  custom?: boolean;
}): LoadedBot {
  const displayName = params.displayName ?? params.base.display_name;
  const description = params.description ?? params.base.description;
  return {
    id: params.config.id,
    kind: params.config.kind,
    role_ref: params.config.role_ref,
    display_name: displayName,
    description,
    status: params.config.status,
    bot_revision: params.botRevision,
    base_digest: params.baseDigest,
    override_digest: params.overrideDigest,
    effective_bot_digest: computeEffectiveBotDigest(params.config),
    display_digest: computeDisplayDigest({
      id: params.config.id,
      display_name: displayName,
      description,
    }),
    section_digests: computeBotSectionDigests(params.config),
    config: params.config,
    base_path: params.basePath,
    override_path: params.overridePath,
    custom: Boolean(params.custom),
    projection_state: null,
  };
}

function bindingsEqual(a: ModelBinding | null, b: ModelBinding | null): boolean {
  return JSON.stringify(normalizeBindingForDigest(a)) === JSON.stringify(normalizeBindingForDigest(b));
}

function resolveSafeDirForBot(botId: string): string {
  return botIdSafeDir(botId);
}

function tenantOverridePath(tenantDir: string, safeDir: string): string {
  return path.join(tenantDir, "overrides", "bots", safeDir, "bot.override.yaml");
}

function tenantBotDir(tenantDir: string, safeDir: string): string {
  return path.join(tenantDir, "overrides", "bots", safeDir);
}

function listTenantCustomRoleRefs(registryDir: string, tenantDir: string): string[] {
  const out: string[] = [];
  const root = path.join(tenantDir, "overrides", "roles");
  const walk = (dir: string, prefix: string): void => {
    if (!fs.existsSync(dir)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      // 無法列舉的單一目錄不拖垮整份 registry；該角色不會被視為可用。
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      try {
        if (fs.existsSync(path.join(abs, "profile.yaml"))) {
          const baseProfile = path.join(registryDir, "roles", rel, "profile.yaml");
          if (!fs.existsSync(baseProfile)) out.push(rel);
        }
      } catch {
        // 單一角色檔案錯誤由後續 per-role boundary quarantine。
      }
      walk(abs, rel);
    }
  };
  walk(root, "");
  return out.sort();
}

function synthesizeCustomBase(
  registryDir: string,
  tenantDir: string,
  roleRef: string,
  profileIds: Set<string>,
  options: { cutoverActive?: boolean } = {},
): ParsedBase {
  const loaded = loadEffectiveRoleProfile(registryDir, roleRef, tenantDir);
  const profile = loaded.profile as unknown as Record<string, unknown>;
  const cutoverActive = options.cutoverActive === true;
  const modelBinding = (() => {
    const raw = profile.model_binding;
    if (raw === undefined || raw === null) {
      // Phase 2C cutover 後：bot store（tenant bot.override.yaml）才是模型權威；
      // 舊 role YAML 的 model_binding 只作 migration input，缺少時由 override 提供。
      if (cutoverActive) return null;
      throw new ValidationFailure("PROVISIONING_INCOMPLETE", `自訂角色 ${roleRef} 缺少 model_binding`);
    }
    const validated = validateBotModelBinding(raw, { label: `${roleRef}.model_binding` });
    if (!validated.ok) {
      if (cutoverActive) return null;
      throw new ValidationFailure("PROVISIONING_INCOMPLETE", validated.message);
    }
    return validated.binding;
  })();
  const isReviewer =
    roleRef.startsWith("reviewers/") ||
    profile.kind === "review" ||
    profile.is_reviewer === true ||
    (typeof profile.stage === "string" && /^CHECKER/i.test(profile.stage));
  const profiles: string[] = [];
  for (const id of isReviewer ? ["visual-qa", "general-advisory"] : ["content-collab", "general-advisory"]) {
    if (profileIds.has(id)) profiles.push(id);
  }
  if (profiles.length === 0) profiles.push("general-advisory");
  const displayName =
    (typeof profile.display_name === "string" && profile.display_name) ||
    (typeof profile.name === "string" && profile.name) ||
    roleRef;
  const description = typeof profile.description === "string" ? profile.description : "";
  const disabled = profile.disabled === true;
  return {
    id: `role:${roleRef}`,
    kind: "role",
    role_ref: roleRef,
    display_name: displayName,
    description,
    status: disabled ? "disabled" : "active",
    model_binding: modelBinding,
    purpose_overrides: {},
    profiles,
    prompt_modules: ["base-assistant", "scope-boundary"],
    skills: [],
    capabilities: { tools: [], proposal_kinds: [] },
    a2a: {
      inbox: { allow: [ORCHESTRATOR_BOT_ID], max_hops: 2 },
      outbox: { allow: [ORCHESTRATOR_BOT_ID] },
      auto_reply: false,
    },
    budget: {},
    bot_revision: 1,
  };
}

function tryLoadBaseBot(
  registryDir: string,
  safeDir: string,
  profileIds: Set<string>,
  basePath: string,
  tenantDir?: string,
): { entry: BotEntry; parsed?: ParsedBase; baseDigest?: string } {
  const botsRoot = path.join(registryDir, "bots");
  if (!realPathInside(botsRoot, basePath)) {
    const decodedGuess = botIdFromSafeDir(safeDir) ?? safeDir;
    return {
      entry: {
        bot_id: decodedGuess,
        available: false,
        reason_code: "INVALID_BOT_REGISTRY",
        message: "bot.yaml 路徑逃出 registry/bots 邊界（symlink/realpath containment 失敗）",
        projection_state: null,
        base_path: basePath,
      },
    };
  }
  let raw: unknown;
  try {
    raw = parseYaml(fs.readFileSync(basePath, "utf8"));
  } catch (error) {
    return {
      entry: {
        bot_id: safeDir,
        available: false,
        reason_code: "INVALID_BOT_REGISTRY",
        message: `bot.yaml 無法解析：${error instanceof Error ? error.message : String(error)}`,
        projection_state: null,
        base_path: basePath,
      },
    };
  }
  const decoded = botIdFromSafeDir(safeDir);
  if (decoded === null) {
    const rawId = isRecord(raw) && typeof raw.id === "string" ? raw.id : safeDir;
    return {
      entry: {
        bot_id: rawId,
        available: false,
        reason_code: "INVALID_BOT_ID_PATH",
        message: "safe_dir 無法解碼或非 canonical 編碼",
        projection_state: null,
        base_path: basePath,
      },
    };
  }
  try {
    const parsed = parseBaseBot(raw, { decodedId: decoded, safeDir, profileIds, registryDir, tenantDir });
    const baseDigest = sha256Text(fs.readFileSync(basePath, "utf8"));
    // 完整流程（含 override/verify）由呼叫端跑；先回暫存 parsed。
    return { entry: null as unknown as BotEntry, parsed, baseDigest };
  } catch (error) {
    const code = error instanceof ValidationFailure ? error.reasonCode : "INVALID_BOT_REGISTRY";
    return {
      entry: {
        bot_id: decoded,
        available: false,
        reason_code: code,
        message: error instanceof Error ? error.message : String(error),
        projection_state: null,
        base_path: basePath,
      },
    };
  }
}

function finalizeBaseBot(params: {
  registryDir: string;
  tenantDir?: string;
  base: ParsedBase;
  baseDigest: string;
  basePath: string;
  overridePath: string | null;
  overrideRaw?: string | null;
  overrideDigest: string | null;
  custom?: boolean;
  ignorePending?: boolean;
  cutoverActive?: boolean;
}): BotEntry {
  const { base, tenantDir, registryDir } = params;
  const safeDir = resolveSafeDirForBot(base.id);
  if (tenantDir && params.ignorePending !== true) {
    const pendingTenant = readPendingMarker(tenantBotDir(tenantDir, safeDir));
    if (pendingTenant === "pending_rebuild") {
      return {
        bot_id: base.id,
        available: false,
        reason_code: "PROJECTION_PENDING_REBUILD",
        message: "此 tenant/bot 的投影標記為 pending_rebuild；請重跑 projection 重建並驗證。",
        projection_state: "pending_rebuild",
        base_path: params.basePath,
        override_path: params.overridePath,
      };
    }
  }
  const pendingBase = params.ignorePending === true ? null : readPendingMarker(path.dirname(params.basePath));
  if (pendingBase === "pending_rebuild") {
    return {
      bot_id: base.id,
      available: false,
      reason_code: "PROJECTION_PENDING_REBUILD",
      message: "此 bot 的投影標記為 pending_rebuild；請重跑 projection 重建並驗證。",
      projection_state: "pending_rebuild",
      base_path: params.basePath,
      override_path: params.overridePath,
    };
  }
  let parsedOverride: ParsedOverride | null = null;
  const profileIds = availableProfileIds(registryDir);
  if (params.overrideRaw !== undefined && params.overrideRaw !== null) {
    try {
      const raw = parseYaml(params.overrideRaw);
      if (raw === null || raw === undefined) {
        parsedOverride = null;
      } else {
        parsedOverride = parseTenantOverride(raw, base, { profileIds, registryDir, tenantDir });
      }
    } catch (error) {
      const code = error instanceof ValidationFailure ? error.reasonCode : "INVALID_BOT_OVERRIDE";
      return {
        bot_id: base.id,
        available: false,
        reason_code: code,
        message: error instanceof Error ? error.message : String(error),
        projection_state: null,
        base_path: params.basePath,
        override_path: params.overridePath,
      };
    }
  }
  let config: BotMergedConfig;
  let effectiveRoleBinding: ModelBinding | null = null;
  try {
    config = mergeBotConfig(base, parsedOverride);
    const invariants = postMergeInvariants(config, base, registryDir, tenantDir);
    effectiveRoleBinding = invariants.effectiveRoleBinding;
  } catch (error) {
    const code = error instanceof ValidationFailure ? error.reasonCode : "INVALID_BOT_OVERRIDE";
    return {
      bot_id: base.id,
      available: false,
      reason_code: code,
      message: error instanceof Error ? error.message : String(error),
      projection_state: null,
      base_path: params.basePath,
      override_path: params.overridePath,
    };
  }
  // derived projection consistency（Phase 1 pre-cutover 強制）：
  // cutover 後 bot store 是唯一權威，舊 role YAML 僅 migration input／備份，不再作為 drift 基準。
  const cutoverActive =
    params.cutoverActive === true || (Boolean(tenantDir) && isBotCutoverActiveForTenantDir(tenantDir));
  if (!cutoverActive && config.kind === "role" && config.status !== "deleted") {
    if (!bindingsEqual(config.model_binding, effectiveRoleBinding)) {
      return {
        bot_id: base.id,
        available: false,
        reason_code: "INVALID_BOT_OVERRIDE",
        message:
          "bot 投影與舊 role profile 權威不一致（PROJECTION_DRIFT）；請重跑 projection 重建並驗證。",
        projection_state: null,
        base_path: params.basePath,
        override_path: params.overridePath,
      };
    }
  }
  const loaded = buildLoadedBot({
    base,
    baseDigest: params.baseDigest,
    basePath: params.basePath,
    overridePath: params.overridePath,
    overrideDigest: params.overrideDigest,
    displayName: base.display_name,
    description: parsedOverride?.description ?? base.description,
    config,
    botRevision: base.bot_revision,
    custom: params.custom,
  });
  return { bot_id: loaded.id, available: true, bot: loaded };
}

export interface LoadBotRegistryOptions {
  registryDir: string;
  tenantDir?: string;
  tenantId?: string;
  /** 不掃 tenant custom role（只用於 base 列表）。 */
  baseOnly?: boolean;
  /** projection 交易進行中（marker 仍存在）：驗證時暫時忽略 pending marker，驗完才清。 */
  ignorePending?: boolean;
  /**
   * Phase 2C：明確 deployment cutover context（baseOnly load 必須由呼叫端提供，不可從 client 偽造）。
   * cutover 後不以舊 role YAML 作為 drift 基準。
   */
  cutoverActive?: boolean;
}

/** 載入 base registry + 可選 tenant override。singleton 缺失／重複 → throw（fail closed）。 */
export function loadBotRegistry(options: LoadBotRegistryOptions): BotEntry[] {
  const registryDir = path.resolve(options.registryDir);
  const botsDir = path.join(registryDir, "bots");
  const profileIds = availableProfileIds(registryDir);
  const entries: BotEntry[] = [];
  const seenIds = new Map<string, number>();
  const basePrepared: Array<{
    base: ParsedBase;
    baseDigest: string;
    basePath: string;
    safeDir: string;
    duplicate: boolean;
  }> = [];

  const dirs = fs.existsSync(botsDir)
    ? fs
        .readdirSync(botsDir, { withFileTypes: true })
        .filter((d) => (d.isDirectory() || d.isSymbolicLink()) && !d.name.startsWith("."))
    : [];
  for (const dir of dirs) {
    const basePath = path.join(botsDir, dir.name, "bot.yaml");
    let basePathExists = false;
    try {
      basePathExists = fs.existsSync(basePath);
    } catch {
      basePathExists = false;
    }
    if (!basePathExists) continue;
    const attempt = tryLoadBaseBot(registryDir, dir.name, profileIds, basePath, options.tenantDir);
    if (attempt.entry) {
      entries.push(attempt.entry);
      continue;
    }
    const base = attempt.parsed!;
    seenIds.set(base.id, (seenIds.get(base.id) ?? 0) + 1);
    basePrepared.push({
      base,
      baseDigest: attempt.baseDigest!,
      basePath,
      safeDir: dir.name,
      duplicate: false,
    });
  }
  // duplicate id：singleton → fatal；其他 → quarantine 全部重複者
  for (const prepared of basePrepared) {
    if ((seenIds.get(prepared.base.id) ?? 0) > 1) {
      prepared.duplicate = true;
    }
  }
  for (const singletonId of [ORCHESTRATOR_BOT_ID, WORKSPACE_ASSISTANT_BOT_ID]) {
    const count = seenIds.get(singletonId) ?? 0;
    if (count === 0) {
      throw new BotRegistryFatalError(`server 內建 singleton 定義缺失：${singletonId}`);
    }
    if (count > 1) {
      throw new BotRegistryFatalError(`server 內建 singleton 定義重複：${singletonId}`);
    }
  }
  for (const prepared of basePrepared) {
    if (prepared.duplicate) {
      entries.push({
        bot_id: prepared.base.id,
        available: false,
        reason_code: "INVALID_BOT_ID_PATH",
        message: `多個 safe_dir 映射到同一 bot_id：${prepared.base.id}`,
        projection_state: null,
        base_path: prepared.basePath,
      });
      continue;
    }
    const tenantDir = options.tenantDir;
    let overridePath: string | null = null;
    let overrideRaw: string | null = null;
    let overrideDigest: string | null = null;
    if (tenantDir) {
      const candidate = tenantOverridePath(tenantDir, prepared.safeDir);
      if (fs.existsSync(candidate)) {
        const overridesRoot = path.join(tenantDir, "overrides", "bots");
        if (!realPathInside(overridesRoot, candidate)) {
          entries.push({
            bot_id: prepared.base.id,
            available: false,
            reason_code: "INVALID_BOT_OVERRIDE",
            message: "bot.override.yaml 路徑逃出 tenant overrides/bots 邊界（symlink/realpath containment 失敗）",
            projection_state: null,
            base_path: prepared.basePath,
            override_path: candidate,
          });
          continue;
        }
        overridePath = candidate;
        overrideRaw = fs.readFileSync(candidate, "utf8");
        overrideDigest = sha256Text(overrideRaw);
      }
    }
    entries.push(
      finalizeBaseBot({
        registryDir,
        tenantDir,
        base: prepared.base,
        baseDigest: prepared.baseDigest,
        basePath: prepared.basePath,
        overridePath,
        overrideRaw,
        overrideDigest,
        ignorePending: options.ignorePending,
        ...(options.cutoverActive === true ? { cutoverActive: true } : {}),
      }),
    );
  }
  if (!options.baseOnly && options.tenantDir) {
    const tenantDir = options.tenantDir;
    const knownIds = new Set(entries.map((entry) => entry.bot_id));
    for (const roleRef of listTenantCustomRoleRefs(registryDir, tenantDir)) {
      const botId = `role:${roleRef}`;
      if (knownIds.has(botId)) continue;
      let safeDir: string;
      try {
        safeDir = botIdSafeDir(botId);
      } catch {
        // 舊資料／手動編輯留下的非法 custom role id：只隔離該角色，不得拋出拖垮其他 bots。
        entries.push({
          bot_id: botId,
          available: false,
          reason_code: "INVALID_BOT_ID_PATH",
          message: "自訂角色 id 不符合 bot grammar（已隔離，不影響其他 bot）",
          projection_state: null,
          override_path: null,
        });
        continue;
      }
      try {
        const overridePath = tenantOverridePath(tenantDir, safeDir);
        const hasProjection = fs.existsSync(overridePath);
        if (hasProjection && !realPathInside(path.join(tenantDir, "overrides", "bots"), overridePath)) {
          entries.push({
            bot_id: botId,
            available: false,
            reason_code: "INVALID_BOT_OVERRIDE",
            message: "自訂角色投影路徑逃出 tenant overrides/bots 邊界",
            projection_state: null,
            override_path: overridePath,
          });
          continue;
        }
        const pending =
          options.ignorePending === true ? null : readPendingMarker(tenantBotDir(tenantDir, safeDir));
        if (pending === "pending_rebuild") {
          entries.push({
            bot_id: botId,
            available: false,
            reason_code: "PROJECTION_PENDING_REBUILD",
            message: "自訂角色 bot 投影標記為 pending_rebuild；請重跑 provisioning。",
            projection_state: "pending_rebuild",
            override_path: overridePath,
          });
          continue;
        }
        if (!hasProjection) {
          entries.push({
            bot_id: botId,
            available: false,
            reason_code: "PROVISIONING_INCOMPLETE",
            message: "自訂角色尚無 bot 投影；請重跑 provisioning（POST /api/roles 的 projection 步驟）。",
            projection_state: null,
            override_path: null,
          });
          continue;
        }
        let base: ParsedBase;
        try {
          base = synthesizeCustomBase(registryDir, tenantDir, roleRef, profileIds, {
            cutoverActive: isBotCutoverActiveForTenantDir(tenantDir),
          });
        } catch (error) {
          const code = error instanceof ValidationFailure ? error.reasonCode : "PROVISIONING_INCOMPLETE";
          entries.push({
            bot_id: botId,
            available: false,
            reason_code: code,
            message: error instanceof Error ? error.message : String(error),
            projection_state: null,
            override_path: overridePath,
          });
          continue;
        }
        const basePath = path.join(tenantBotDir(tenantDir, safeDir), "bot.base.synthetic");
        const overrideRaw = fs.readFileSync(overridePath, "utf8");
        entries.push(
          finalizeBaseBot({
            registryDir,
            tenantDir,
            base,
            baseDigest: sha256Text(
              JSON.stringify({
                synthetic_custom_role: roleRef,
                model_binding: normalizeBindingForDigest(base.model_binding),
              }),
            ),
            basePath,
            overridePath,
            overrideRaw,
            overrideDigest: sha256Text(overrideRaw),
            custom: true,
            ignorePending: options.ignorePending,
            ...(options.cutoverActive === true ? { cutoverActive: true } : {}),
          }),
        );
      } catch (error) {
        entries.push({
          bot_id: botId,
          available: false,
          reason_code: error instanceof ValidationFailure ? error.reasonCode : "INVALID_BOT_OVERRIDE",
          message: error instanceof Error ? error.message : String(error),
          projection_state: null,
          override_path: null,
        });
      }
    }
    // tenant 投影檔指向不存在的 base bot（自訂但 role 已無 profile）→ 隔離該 bot，不影響其他；
    // 若為刪除流程寫入的 tombstone marker → 由 bot_revisions 的 deleted sanitized snapshot 載入
    // status=deleted（永不執行，歷史保留；§12.9）。
    const overridesDir = path.join(tenantDir, "overrides", "bots");
    if (fs.existsSync(overridesDir)) {
      for (const dir of fs.readdirSync(overridesDir, { withFileTypes: true })) {
        if ((!dir.isDirectory() && !dir.isSymbolicLink()) || dir.name.startsWith(".")) continue;
        const candidate = path.join(overridesDir, dir.name, "bot.override.yaml");
        const tombstoneMarkerPath = path.join(overridesDir, dir.name, BOT_TOMBSTONE_FILENAME);
        let candidateExists = false;
        let tombstoneExists = false;
        try {
          candidateExists = fs.existsSync(candidate);
          tombstoneExists = fs.existsSync(tombstoneMarkerPath);
        } catch {
          candidateExists = false;
          tombstoneExists = false;
        }
        if (!candidateExists && !tombstoneExists) continue;
        const decoded = botIdFromSafeDir(dir.name);
        if (decoded === null || knownIds.has(decoded)) continue;
        if (entries.some((entry) => entry.bot_id === decoded)) continue;
        if (tombstoneExists) {
          if (!realPathInside(overridesDir, tombstoneMarkerPath)) {
            entries.push({
              bot_id: decoded,
              available: false,
              reason_code: "INVALID_BOT_OVERRIDE",
              message: "tenant bot tombstone marker 路徑逃出 overrides/bots 邊界",
              projection_state: null,
              override_path: null,
            });
            continue;
          }
          const marker = readTombstoneMarker(tenantDir, decoded);
          if (!marker) {
            entries.push({
              bot_id: decoded,
              available: false,
              reason_code: "INVALID_BOT_OVERRIDE",
              message: "tenant bot tombstone marker 損壞或 bot_id 不一致",
              projection_state: null,
              override_path: null,
            });
            continue;
          }
          const tombstone = loadTombstoneBotFromRevisions(tenantDir, decoded);
          if (tombstone) {
            entries.push({ bot_id: decoded, available: true, bot: tombstone });
          } else {
            entries.push({
              bot_id: decoded,
              available: false,
              reason_code: "BOT_NOT_FOUND",
              message: "bot 已 tombstone 但 bot_revisions 缺少 deleted sanitized snapshot",
              projection_state: null,
              override_path: null,
            });
          }
          continue;
        }
        if (!candidateExists) continue;
        if (!realPathInside(overridesDir, candidate)) {
          entries.push({
            bot_id: decoded,
            available: false,
            reason_code: "INVALID_BOT_OVERRIDE",
            message: "tenant bot override 路徑逃出 overrides/bots 邊界",
            projection_state: null,
            override_path: candidate,
          });
          continue;
        }
        const pending = options.ignorePending === true ? null : readPendingMarker(path.join(overridesDir, dir.name));
        entries.push({
          bot_id: decoded,
          available: false,
          reason_code: pending === "pending_rebuild" ? "PROJECTION_PENDING_REBUILD" : "BOT_NOT_FOUND",
          message:
            pending === "pending_rebuild"
              ? "投影標記為 pending_rebuild；請重跑 projection。"
              : "tenant override 指向不存在的 bot base 定義",
          projection_state: pending,
          override_path: candidate,
        });
      }
    }
  }
  entries.sort((a, b) => (a.bot_id < b.bot_id ? -1 : a.bot_id > b.bot_id ? 1 : 0));
  return entries;
}

export function findBotEntry(entries: BotEntry[], botId: string): BotEntry | undefined {
  return entries.find((entry) => entry.bot_id === botId);
}

export function loadBotEntry(options: LoadBotRegistryOptions & { botId: string }): BotEntry | undefined {
  const entries = loadBotRegistry(options);
  return findBotEntry(entries, options.botId);
}

/** 驗證 tenant override 檔案內容（供 projection/寫入端在落盤前檢查）。 */
export function validateTenantBotOverrideForWrite(params: {
  registryDir: string;
  tenantDir: string;
  botId: string;
  override: Record<string, unknown>;
}): void {
  const basePath = path.join(params.registryDir, "bots", botIdSafeDir(params.botId), "bot.yaml");
  const profileIds = availableProfileIds(params.registryDir);
  const safeDir = botIdSafeDir(params.botId);
  let base: ParsedBase;
  if (fs.existsSync(basePath)) {
    const attempt = tryLoadBaseBot(
      params.registryDir,
      safeDir,
      profileIds,
      basePath,
      params.tenantDir,
    );
    if (!attempt.parsed) {
      throw new ValidationFailure(
        "INVALID_BOT_REGISTRY",
        attempt.entry && !attempt.entry.available ? attempt.entry.message : "找不到 base bot",
      );
    }
    base = attempt.parsed;
  } else if (params.botId.startsWith("role:")) {
    base = synthesizeCustomBase(params.registryDir, params.tenantDir, params.botId.slice(5), profileIds, {
      cutoverActive: isBotCutoverActiveForTenantDir(params.tenantDir),
    });
  } else {
    throw new ValidationFailure("BOT_NOT_FOUND", `找不到 bot base：${params.botId}`);
  }
  const parsed = parseTenantOverride(params.override, base, {
    profileIds,
    registryDir: params.registryDir,
    tenantDir: params.tenantDir,
  });
  const config = mergeBotConfig(base, parsed);
  postMergeInvariants(config, base, params.registryDir, params.tenantDir);
}

/** 給 projection 用：base 定義解析（找不到回 null）。 */
export function readBaseBotDefinition(
  registryDir: string,
  botId: string,
): { parsed: ParsedBase; basePath: string; baseDigest: string } | null {
  const safeDir = botIdSafeDir(botId);
  const basePath = path.join(registryDir, "bots", safeDir, "bot.yaml");
  if (!fs.existsSync(basePath)) return null;
  const profileIds = availableProfileIds(registryDir);
  const attempt = tryLoadBaseBot(registryDir, safeDir, profileIds, basePath);
  if (!attempt.parsed) return null;
  return { parsed: attempt.parsed, basePath, baseDigest: attempt.baseDigest! };
}
