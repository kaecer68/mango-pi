import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Model } from "@mariozechner/pi-ai";
import { loadMktConfig, defaultMangoPiDir, type MktConfig } from "../runtime/agent-factory";
import { resolveBindingThinking, resolveRoleModelBinding } from "../runtime/model-binding";
import {
  HeadlessBotModelError,
  buildHeadlessExecutionContext,
  headlessProviderOptions,
  isHeadlessBotAuthorityActive,
  isHeadlessBotRouterEnabled,
  resolveHeadlessRoleModel,
  type HeadlessBotRouterConfig,
  type HeadlessResolvedRoleModel,
} from "../runtime/bot-headless";
import { SandboxFs } from "../runtime/sandbox-fs";
import { createContractState, createContractTools } from "../runtime/contract-tool";
import { runIsolatedRole } from "../runtime/agent-factory";
import { loadRoleOverlay, loadRoleProfile } from "../engine/shared";
import { composeSkills } from "../runtime/skill-composer";
import { loadPricingTable, type PricingTable } from "../runtime/circuit-breaker";
import { defaultRegistryDir } from "../tenant/workspace";

export interface EvalAssertionObject {
  type?: string;
  kind?: string;
  value?: unknown;
  pattern?: string;
  field?: string;
  expected?: unknown;
  min?: number;
  description?: string;
  [key: string]: unknown;
}

export type EvalAssertion = string | EvalAssertionObject;

export interface EvalCase {
  id: string;
  prompt: string;
  expected_output?: unknown;
  assertions: EvalAssertion[];
}

export interface EvalFile {
  skill_name?: string;
  evals: EvalCase[];
}

export interface EvalAssertionResult {
  assertion: EvalAssertion;
  passed: boolean;
  reason?: string;
}

export interface EvalCaseResult {
  id: string;
  prompt: string;
  passed: boolean;
  status: string;
  outputText: string;
  contract: Record<string, unknown> | null;
  assertions: EvalAssertionResult[];
}

export interface EvalReport {
  roleId: string;
  evalFile: string;
  skillName?: string;
  totalCases: number;
  passedCases: number;
  passRate: number;
  results: EvalCaseResult[];
  /** Phase 2B（flag MANGO_BOT_ROUTER=1）additive：實際執行的 ResolvedBotModel 與 digests。 */
  model?: string;
  bot_id?: string;
  purpose?: string;
  model_source?: string;
  effective_bot_digest?: string;
  resolved_model_digest?: string;
  project_config_digest?: string;
  role_execution_context_digest?: string;
  policy_digest?: string;
}

export type AssertionJudge = (
  assertion: EvalAssertion,
  context: { outputText: string; contract: Record<string, unknown> | null; evalCase: EvalCase },
) => boolean | Promise<boolean>;

export interface EvalRunnerOptions {
  roleId: string;
  evalFile: string;
  model?: Model<any>;
  streamFn?: StreamFn;
  registryDir?: string;
  homeSkillsDir?: string;
  mktConfig?: MktConfig;
  pricing?: PricingTable;
  assertionJudge?: AssertionJudge;
  timeoutMs?: number;
  /** 租戶目錄（讀 effective role profile 的 tenant override 用；選填）。 */
  tenantDir?: string;
  /** Phase 2B（flag on）：bot resolver 的 tenant（省略時由 tenantDir 推導）。 */
  tenantId?: string;
  /** Phase 2B（flag MANGO_BOT_ROUTER）：headless bot-aware model resolver；flag off 行為完全不變。 */
  botRouterEnabled?: boolean;
  configPath?: string;
  credentialsPath?: string;
  modelCatalogCachePath?: string;
  providerCenterEnv?: Record<string, string | undefined>;
}

const EVAL_CONTRACT_SCHEMA = {
  type: "object",
  additionalProperties: true,
  properties: {
    response: { type: "string" },
  },
};

function loadEvalFile(filePath: string): { evalFile: EvalFile; raw: any } {
  if (!fs.existsSync(filePath)) throw new Error(`找不到 eval 檔案：${filePath}`);
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as any;
  const evals = Array.isArray(raw) ? raw : Array.isArray(raw?.evals) ? raw.evals : null;
  if (!evals) throw new Error(`eval 檔案格式不符（缺少 evals 陣列）：${filePath}`);
  const normalized: EvalCase[] = evals.map((item: any, index: number) => ({
    id: String(item?.id ?? `case_${index + 1}`),
    prompt: String(item?.prompt ?? ""),
    ...(item?.expected_output !== undefined ? { expected_output: item.expected_output } : {}),
    assertions: Array.isArray(item?.assertions) ? item.assertions : [],
  }));
  return {
    evalFile: {
      ...(raw?.skill_name ? { skill_name: String(raw.skill_name) } : {}),
      evals: normalized,
    },
    raw,
  };
}

function lastAssistantText(messages: Array<any>): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== "assistant") continue;
    if (Array.isArray(message.content)) {
      const text = message.content
        .map((part: any) => (part?.type === "text" ? String(part.text ?? "") : ""))
        .filter(Boolean)
        .join("\n");
      if (text) return text;
    }
  }
  return "";
}

function getContractField(contract: Record<string, unknown> | null, field: string): unknown {
  if (!contract) return undefined;
  const parts = field.split(".");
  let current: any = contract;
  for (const part of parts) {
    if (current && typeof current === "object" && part in current) current = current[part];
    else return undefined;
  }
  return current;
}

async function checkAssertion(
  assertion: EvalAssertion,
  context: { outputText: string; contract: Record<string, unknown> | null; evalCase: EvalCase },
  judge?: AssertionJudge,
): Promise<EvalAssertionResult> {
  if (judge) {
    try {
      const passed = Boolean(await judge(assertion, context));
      return { assertion, passed, ...(passed ? {} : { reason: "assertionJudge 回傳 false" }) };
    } catch (error) {
      return {
        assertion,
        passed: false,
        reason: `assertionJudge 拋錯：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  const output = context.outputText;
  if (typeof assertion === "string") {
    const trimmed = assertion.trim();
    if (/^not[:_ ]contains[:_ ]/i.test(trimmed)) {
      const needle = trimmed.replace(/^not[:_ ]contains[:_ ]/i, "");
      return { assertion, passed: !output.includes(needle), ...(output.includes(needle) ? { reason: `不應包含「${needle}」` } : {}) };
    }
    if (/^not[:_ ]/i.test(trimmed)) {
      const needle = trimmed.replace(/^not[:_ ]/i, "");
      return { assertion, passed: !output.includes(needle), ...(output.includes(needle) ? { reason: `不應包含「${needle}」` } : {}) };
    }
    if (/^regex[:_ ]/i.test(trimmed)) {
      const pattern = trimmed.replace(/^regex[:_ ]/i, "");
      try {
        const passed = new RegExp(pattern).test(output);
        return { assertion, passed, ...(passed ? {} : { reason: `未命中 regex：${pattern}` }) };
      } catch (error) {
        return { assertion, passed: false, reason: `regex 無效：${String(error)}` };
      }
    }
    if (/^equals[:_ ]/i.test(trimmed)) {
      const expected = trimmed.replace(/^equals[:_ ]/i, "");
      const passed = output.trim() === expected.trim();
      return { assertion, passed, ...(passed ? {} : { reason: `輸出不等於「${expected}」` }) };
    }
    const passed = output.includes(trimmed);
    return { assertion, passed, ...(passed ? {} : { reason: `輸出未包含「${trimmed}」` }) };
  }
  const type = String(assertion.type ?? assertion.kind ?? "").toLowerCase();
  const value = assertion.value ?? assertion.expected ?? assertion.text;
  if (type === "contains") {
    const needle = String(value ?? "");
    const passed = output.includes(needle);
    return { assertion, passed, ...(passed ? {} : { reason: `輸出未包含「${needle}」` }) };
  }
  if (type === "not_contains") {
    const needle = String(value ?? "");
    const passed = !output.includes(needle);
    return { assertion, passed, ...(passed ? {} : { reason: `輸出不應包含「${needle}」` }) };
  }
  if (type === "regex") {
    const pattern = String(assertion.pattern ?? value ?? "");
    try {
      const passed = new RegExp(pattern).test(output);
      return { assertion, passed, ...(passed ? {} : { reason: `未命中 regex：${pattern}` }) };
    } catch (error) {
      return { assertion, passed: false, reason: `regex 無效：${String(error)}` };
    }
  }
  if (type === "equals") {
    const expected = String(value ?? "");
    const passed = output.trim() === expected.trim();
    return { assertion, passed, ...(passed ? {} : { reason: `輸出不等於「${expected}」` }) };
  }
  if (type === "min_length") {
    const min = Number(assertion.min ?? value ?? 0);
    const passed = output.length >= min;
    return { assertion, passed, ...(passed ? {} : { reason: `輸出長度 ${output.length} < ${min}` }) };
  }
  if (type === "contract_field") {
    const field = String(assertion.field ?? "");
    const actual = getContractField(context.contract, field);
    if (actual === undefined) return { assertion, passed: false, reason: `契約缺少欄位 ${field}` };
    if (value === undefined) return { assertion, passed: true };
    const passed =
      typeof value === "object" && value !== null
        ? JSON.stringify(actual) === JSON.stringify(value)
        : String(actual) === String(value);
    return { assertion, passed, ...(passed ? {} : { reason: `欄位 ${field} 值不符` }) };
  }
  if (typeof value === "string") {
    const passed = output.includes(value);
    return { assertion, passed, ...(passed ? {} : { reason: `輸出未包含「${value}」` }) };
  }
  return { assertion, passed: false, reason: `無法識別的 assertion 類型：${type || "unknown"}` };
}

export async function runEvalFile(options: EvalRunnerOptions): Promise<EvalReport> {
  const registryDir = options.registryDir ?? defaultRegistryDir();
  const mktConfig = options.mktConfig ?? loadMktConfig();
  const botRouterConfig: HeadlessBotRouterConfig = {
    ...(options.botRouterEnabled !== undefined ? { botRouterEnabled: options.botRouterEnabled } : {}),
    ...(options.configPath ? { configPath: options.configPath } : {}),
    ...(options.credentialsPath ? { credentialsPath: options.credentialsPath } : {}),
    ...(options.modelCatalogCachePath ? { modelCatalogCachePath: options.modelCatalogCachePath } : {}),
    ...(options.providerCenterEnv ? { providerCenterEnv: options.providerCenterEnv } : {}),
  };
  const headlessMode = isHeadlessBotAuthorityActive(botRouterConfig, options.tenantDir ?? null);
  let model = options.model;
  let thinking: ReturnType<typeof resolveBindingThinking> = "off";
  let headlessInfo: HeadlessResolvedRoleModel | null = null;
  let roleOverlay = `# Role Overlay — Eval Role\n\n角色：${options.roleId}\n請專業地完成評測題目。`;
  let skillMethodology = "（未掛載 skill）";
  if (headlessMode) {
    // Phase 2B（flag on）：eval 以角色身分執行 → 同一個 bot resolver（execute/review），
    // 不讀全域 alias；projection drift／pending_rebuild／無效 override 一律 fail closed。
    const tenantDir = options.tenantDir;
    const tenantId =
      options.tenantId ?? (tenantDir ? path.basename(path.resolve(tenantDir)) : undefined);
    const purpose = options.roleId.startsWith("reviewers/") ? "review" : "execute";
    if (!tenantDir || !tenantId) {
      throw new HeadlessBotModelError({
        code: "BOT_UNAVAILABLE",
        detailCode: "TENANT_CONTEXT_REQUIRED",
        purpose,
        message:
          "eval headless bot resolver 需要 tenantDir 與 tenantId（MANGO_BOT_ROUTER=1）；未呼叫模型。",
      });
    }
    const profileForModel = loadRoleProfile(registryDir, options.roleId, tenantDir);
    const skills = profileForModel.skills?.length ? profileForModel.skills : [];
    const overlayForModel = loadRoleOverlay(registryDir, options.roleId, tenantDir);
    // flag on 必須先成功 compose（缺 skill／非 whitelist 不得吞掉）；實際 prompt 與 digest 用同一份。
    const composedSkills = composeSkills({
      tenantDir,
      registryDir,
      homeSkillsDir: options.homeSkillsDir,
      names: skills,
    });
    const executionContext = buildHeadlessExecutionContext({
      roleOverlayText: overlayForModel,
      roleProfile: profileForModel as unknown as Record<string, unknown>,
      composedSkills: composedSkills.skills,
      homeSkillsDir: options.homeSkillsDir,
    });
    const resolved = resolveHeadlessRoleModel({
      tenantId,
      roleRef: options.roleId,
      purpose,
      registryDir,
      tenantDir,
      mktConfig,
      execution_context: executionContext,
      providerOptions: headlessProviderOptions(botRouterConfig),
    });
    headlessInfo = resolved;
    model = resolved.model;
    thinking = resolved.thinking;
    roleOverlay = overlayForModel;
    skillMethodology = composedSkills.combinedContent || "（未掛載 skill）";
  } else if (!model) {
    // eval 以角色身分執行：一律走角色自己的明確 model_binding（SSOT §9.2）。
    const profile = loadRoleProfile(registryDir, options.roleId, options.tenantDir);
    const resolved = resolveRoleModelBinding(options.roleId, profile, mktConfig);
    model = resolved.model;
    thinking = resolved.thinking;
  }
  let pricing = options.pricing;
  if (pricing === undefined) {
    const pricingPath = path.join(defaultMangoPiDir(), "pricing.yaml");
    if (fs.existsSync(pricingPath)) pricing = loadPricingTable(pricingPath);
  }
  const { evalFile } = loadEvalFile(options.evalFile);

  if (!headlessMode) {
    // flag off：完全維持既有行為（舊 role profile／overlay／skill fallback）。
    try {
      roleOverlay = loadRoleOverlay(registryDir, options.roleId);
    } catch {
      // fallback overlay
    }
    try {
      const profile = loadRoleProfile(registryDir, options.roleId);
      const names = profile.skills?.length ? profile.skills : [];
      if (names.length > 0) {
        const composed = composeSkills({
          registryDir,
          homeSkillsDir: options.homeSkillsDir,
          names,
        });
        skillMethodology = composed.combinedContent;
      }
    } catch {
      // keep fallback
    }
  }

  const results: EvalCaseResult[] = [];
  for (const evalCase of evalFile.evals) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mkt-eval-"));
    try {
      const sandbox = new SandboxFs(tempDir);
      const contractState = createContractState();
      const bundle = createContractTools({
        sandbox,
        schema: EVAL_CONTRACT_SCHEMA,
        schemaName: "eval_response.schema.json",
        pointerFields: [],
        allowedDirs: ["drafts"],
        state: contractState,
      });
      const run = await runIsolatedRole({
        roleId: options.roleId,
        model,
        tools: [bundle.submitContract, bundle.readInput],
        userPrompt: [
          "以下是一題能力評測。請直接完成題目；完成後呼叫 submit_contract 提交結果（建議欄位：{ \"response\": \"完整回答\" }）。",
          "",
          evalCase.prompt,
          ...(evalCase.expected_output !== undefined
            ? ["", `參考期望（僅供對照，不要直接照抄）：${JSON.stringify(evalCase.expected_output)}`]
            : []),
        ].join("\n"),
        brandNonNegotiables: "評測環境：遵守繁體中文與事實邊界。",
        roleOverlay,
        externalSkillMethodology: skillMethodology,
        streamFn: options.streamFn,
        pricing,
        breakerConfig: {
          maxTurns: 4,
          maxTokens: 150000,
          maxCostUsd: 0.5,
        },
        contractState,
        thinkingLevel: thinking,
      });
      const contract = (run.contract?.data ?? null) as Record<string, unknown> | null;
      const assistantText = lastAssistantText(run.messages as any[]);
      const contractText = contract ? JSON.stringify(contract) : "";
      const outputText = [contractText, assistantText].filter(Boolean).join("\n").trim();
      const assertionResults: EvalAssertionResult[] = [];
      for (const assertion of evalCase.assertions) {
        assertionResults.push(
          await checkAssertion(
            assertion,
            { outputText, contract, evalCase },
            options.assertionJudge,
          ),
        );
      }
      const passed =
        assertionResults.length > 0
          ? assertionResults.every((result) => result.passed)
          : run.status === "completed" || outputText.length > 0;
      results.push({
        id: evalCase.id,
        prompt: evalCase.prompt,
        passed,
        status: run.status,
        outputText,
        contract,
        assertions: assertionResults,
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
  const passedCases = results.filter((result) => result.passed).length;
  const totalCases = results.length;
  return {
    roleId: options.roleId,
    evalFile: options.evalFile,
    ...(evalFile.skill_name ? { skillName: evalFile.skill_name } : {}),
    totalCases,
    passedCases,
    passRate: totalCases > 0 ? passedCases / totalCases : 0,
    results,
    ...(headlessInfo
      ? {
          model: headlessInfo.label,
          bot_id: headlessInfo.resolved.bot_id,
          purpose: headlessInfo.resolved.purpose,
          model_source: headlessInfo.resolved.model_source,
          effective_bot_digest: headlessInfo.resolved.effective_bot_digest,
          resolved_model_digest: headlessInfo.resolved.resolved_model_digest,
          project_config_digest: headlessInfo.resolved.project_config_digest,
          role_execution_context_digest: headlessInfo.usage.role_execution_context_digest,
          policy_digest: headlessInfo.usage.policy_digest,
        }
      : {}),
  };
}

export function writeEvalReport(report: EvalReport, outPath: string): void {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
}
