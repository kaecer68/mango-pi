import type { AgentTool, AgentToolResult } from "@mariozechner/pi-agent-core";
import { Type, type TSchema } from "@sinclair/typebox";
import Ajv, { type ErrorObject } from "ajv";
import addFormats from "ajv-formats";
import fs from "node:fs";
import path from "node:path";
import { SandboxFs, SandboxEscapeError } from "./sandbox-fs";
import { sanitizeErrorMessage } from "./error-sanitize";

export interface AcceptedContract<T = Record<string, unknown>> {
  data: T;
  acceptedAt: string;
  pointerCount: number;
}

export interface ContractState {
  accepted: AcceptedContract | null;
  errors: string[];
}

export interface CreateContractToolsOptions {
  sandbox: SandboxFs;
  schema: Record<string, unknown>;
  schemaName?: string;
  pointerFields?: string[];
  allowedDirs?: string[];
  state?: ContractState;
  ajv?: Ajv;
}

export interface ContractToolsBundle {
  tools: AgentTool<any>[];
  writeDraft: AgentTool<any>;
  submitContract: AgentTool<any>;
  readInput: AgentTool<any>;
  state: ContractState;
}

export const BINARY_MEDIA_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".ico",
  ".mp4",
  ".mov",
  ".webm",
  ".mp3",
  ".wav",
  ".pdf",
  ".zip",
  ".gz",
  ".sqlite",
  ".db",
  ".woff",
  ".woff2",
  ".ttf",
]);

export function isBinaryMediaPath(relativePath: string): boolean {
  return BINARY_MEDIA_EXTENSIONS.has(path.extname(relativePath.replace(/\\/g, "/")).toLowerCase());
}

const READ_INPUT_MAX_BYTES = 65536;

export function createContractState(): ContractState {
  return { accepted: null, errors: [] };
}

/** 列出沙箱內實際可讀檔案（inputs/artifacts/drafts；排除隱藏與暫存檔）。 */
export function listAvailableSandboxFiles(sandbox: SandboxFs, limit = 40): string[] {
  const found = new Set<string>();
  for (const dir of ["inputs", "artifacts", "drafts"]) {
    try {
      for (const rel of sandbox.listFiles(dir)) {
        const normalized = rel.replace(/\\/g, "/");
        const name = normalized.split("/").pop() ?? normalized;
        if (!name || name.startsWith(".")) continue;
        if (name.includes(".tmp-") || name.endsWith(".tmp") || name.endsWith("~")) continue;
        found.add(normalized);
      }
    } catch {
      // 目錄不存在或無法列舉時略過
    }
  }
  return [...found].sort().slice(0, Math.max(0, limit));
}

function okResult(text: string, details: Record<string, unknown>, terminate = false): AgentToolResult<any> {
  return {
    content: [{ type: "text", text }],
    details,
    ...(terminate ? { terminate: true } : {}),
  };
}

function textOfResult(result: AgentToolResult<any>): string {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

function formatAjvErrors(errors: ErrorObject[] | null | undefined): string {
  if (!errors || errors.length === 0) return "未知 schema 錯誤";
  return errors
    .map((err) => `${err.instancePath || "/"} ${err.message ?? "invalid"}`)
    .join("; ");
}

interface PointerValue {
  path: string;
  value: unknown;
  found: boolean;
}

function collectPointerValues(data: unknown, pointer: string): PointerValue[] {
  const segments = pointer.split(".").filter(Boolean);
  const out: PointerValue[] = [];
  const walk = (value: unknown, index: number, currentPath: string): void => {
    if (index >= segments.length) {
      out.push({ path: currentPath || pointer, value, found: true });
      return;
    }
    const rawSeg = segments[index] ?? "";
    const isArray = rawSeg.endsWith("[]");
    const key = isArray ? rawSeg.slice(0, -2) : rawSeg;
    const nextPath = currentPath ? `${currentPath}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value) && key in (value as Record<string, unknown>)) {
      const next = (value as Record<string, unknown>)[key];
      if (isArray) {
        if (Array.isArray(next)) {
          if (next.length === 0) {
            out.push({ path: `${nextPath}[]`, value: undefined, found: false });
          } else {
            next.forEach((item, i) => {
              walk(item, index + 1, `${nextPath}[${i}]`);
            });
          }
        } else {
          out.push({ path: nextPath, value: next, found: false });
        }
      } else {
        walk(next, index + 1, nextPath);
      }
    } else {
      out.push({ path: nextPath, value: undefined, found: false });
    }
  };
  walk(data, 0, "");
  return out;
}

function discoverPathFields(data: unknown): string[] {
  const fields = new Set<string>();
  const walk = (value: unknown, prefix: string): void => {
    if (Array.isArray(value)) {
      if (value.length > 0) walk(value[0], `${prefix}[]`);
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const next = prefix ? `${prefix}.${key}` : key;
      if (key.endsWith("_path")) {
        fields.add(next);
      } else {
        walk(child, next);
      }
    }
  };
  walk(data, "");
  return [...fields];
}

function normalizeAllowedDirs(allowedDirs: string[] | undefined): string[] {
  const dirs = allowedDirs && allowedDirs.length > 0 ? allowedDirs : ["drafts"];
  return dirs.map((dir) => dir.replace(/\\/g, "/").replace(/^\.?\//, "").replace(/\/+$/, ""));
}

function assertAllowedDraftPath(relativePath: string, allowedDirs: string[]): string {
  const normalized = relativePath.replace(/\\/g, "/");
  if (path.isAbsolute(normalized) || normalized.split("/").some((part) => part === "..")) {
    throw new SandboxEscapeError(`草稿路徑不可為絕對路徑或含 ..：${relativePath}`);
  }
  const clean = path.posix.normalize(normalized);
  const ok = allowedDirs.some((dir) => clean === dir || clean.startsWith(`${dir}/`));
  if (!ok) {
    throw new SandboxEscapeError(
      `write_draft 只能寫入允許的相對子目錄（${allowedDirs.join(", ")}）：${relativePath}`,
    );
  }
  return clean;
}

export function createContractTools(options: CreateContractToolsOptions): ContractToolsBundle {
  const { sandbox, schema, schemaName = "contract" } = options;
  const state = options.state ?? createContractState();
  const allowedDirs = normalizeAllowedDirs(options.allowedDirs);
  const ajv =
    options.ajv ??
    (() => {
      const instance = new Ajv({ allErrors: true, strict: false });
      addFormats(instance);
      return instance;
    })();
  const validate = ajv.compile(schema);
  const pointerFields = options.pointerFields;

  const writeDraft: AgentTool<any> = {
    name: "write_draft",
    label: "寫入長文草稿",
    description:
      "Pointer Pattern 通道：將長篇 Markdown 草稿寫入沙箱內的 drafts/ 相對路徑。請勿把長文塞進 submit_contract。",
    parameters: Type.Object(
      {
        relative_path: Type.String({ minLength: 1, description: "例如 drafts/copy_threads.md" }),
        content: Type.String({ minLength: 1, description: "完整 Markdown 內容" }),
      },
      { additionalProperties: false },
    ),
    executionMode: "sequential",
    async execute(_toolCallId, params: any): Promise<AgentToolResult<any>> {
      const rawPath = String(params?.relative_path ?? "");
      const content = String(params?.content ?? "");
      const clean = assertAllowedDraftPath(rawPath, allowedDirs);
      const written = sandbox.writeText(clean, content);
      return okResult(
        `DRAFT_WRITTEN: ${clean} (${written.bytes} bytes, sha256=${written.sha256})`,
        {
          ok: true,
          path: clean,
          bytes: written.bytes,
          sha256: written.sha256,
          warnings: written.warnings,
        },
      );
    },
  };

  const submitParameters = schema as unknown as TSchema;

  const submitContract: AgentTool<any> = {
    name: "submit_contract",
    label: "提交結構化契約",
    description:
      "提交符合當前階段 JSON Schema 的輕量 Manifest。content_path / report_path 等指標必須指向沙箱內已存在且非空的草稿。",
    parameters: submitParameters,
    executionMode: "sequential",
    async execute(_toolCallId, manifest: any): Promise<AgentToolResult<any>> {
      if (state.accepted) {
        return okResult(
          `CONTRACT_ALREADY_ACCEPTED: ${schemaName} 已鎖定，不重複覆寫。`,
          { ok: true, alreadyAccepted: true, acceptedAt: state.accepted.acceptedAt },
          true,
        );
      }
      const errors: string[] = [];
      const valid = validate(manifest);
      if (!valid) {
        errors.push(`Schema 驗證失敗（${schemaName}）：${formatAjvErrors(validate.errors)}`);
      } else if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
        errors.push(`Manifest 必須是 JSON 物件（${schemaName}）`);
      } else {
        const fields = pointerFields ?? discoverPathFields(manifest);
        let pointerCount = 0;
        for (const pointer of fields) {
          const values = collectPointerValues(manifest, pointer);
          if (values.length === 0) {
            errors.push(`指標欄位未找到：${pointer}`);
            continue;
          }
          for (const item of values) {
            if (!item.found || typeof item.value !== "string" || item.value.trim().length === 0) {
              errors.push(`指標 ${item.path} 必須是非空字串`);
              continue;
            }
            try {
              const relative = item.value.replace(/\\/g, "/");
              if (!sandbox.exists(relative)) {
                errors.push(`指標 ${item.path} 指向的檔案不存在：${item.value}`);
                continue;
              }
              const content = sandbox.readText(relative);
              if (content.trim().length === 0) {
                errors.push(`指標 ${item.path} 指向的檔案為空：${item.value}`);
                continue;
              }
              pointerCount += 1;
            } catch (error) {
              errors.push(
                `指標 ${item.path} 無效：${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
        }
        if (errors.length === 0) {
          state.accepted = {
            data: manifest as Record<string, unknown>,
            acceptedAt: new Date().toISOString(),
            pointerCount,
          };
          return okResult(
            `CONTRACT_ACCEPTED: ${schemaName}（已驗證 ${pointerCount} 個檔案指標）`,
            {
              ok: true,
              schemaName,
              pointerCount,
              acceptedAt: state.accepted.acceptedAt,
              data: manifest,
            },
            true,
          );
        }
      }
      const message = `CONTRACT_REJECTED: ${errors.join(" | ")}`;
      state.errors.push(message);
      return okResult(message, { ok: false, schemaName, errors });
    },
  };

  const readInput: AgentTool<any> = {
    name: "read_input",
    label: "讀取沙箱輸入／草稿",
    description: "唯讀工具：讀取沙箱內 inputs/、drafts/ 或 artifacts/ 的文字檔。",
    parameters: Type.Object(
      {
        relative_path: Type.String({ minLength: 1 }),
      },
      { additionalProperties: false },
    ),
    executionMode: "sequential",
    async execute(_toolCallId, params: any): Promise<AgentToolResult<any>> {
      try {
        const relative = String(params?.relative_path ?? "");
        const normalized = relative.replace(/\\/g, "/");
        if (!/^(inputs|drafts|artifacts)(\/|$)/.test(normalized)) {
          return okResult(`READ_INPUT_REJECTED: 僅允許讀取 inputs/、drafts/、artifacts/（${relative}）`, {
            ok: false,
          });
        }
        const absPath = sandbox.resolve(normalized);
        if (isBinaryMediaPath(normalized)) {
          return okResult(
            `READ_INPUT_REJECTED: 無法以文字模式讀取二進位／媒體檔（${normalized}）；若為視覺品檢請直接檢視訊息中附帶的圖片附件。`,
            { ok: false, path: normalized, rejected: "binary_extension" },
          );
        }
        const rawBuffer = fs.readFileSync(absPath);
        if (rawBuffer.includes(0)) {
          return okResult(
            `READ_INPUT_REJECTED: 無法以文字模式讀取二進位／媒體檔（${normalized}）；若為視覺品檢請直接檢視訊息中附帶的圖片附件。`,
            { ok: false, path: normalized, rejected: "binary_content" },
          );
        }
        const truncated = rawBuffer.length > READ_INPUT_MAX_BYTES;
        const content = truncated
          ? `${rawBuffer.subarray(0, READ_INPUT_MAX_BYTES).toString("utf8")}\n\n[READ_INPUT_TRUNCATED: 檔案超過 64 KB，僅顯示前 ${READ_INPUT_MAX_BYTES} bytes（原始大小 ${rawBuffer.length} bytes）]`
          : rawBuffer.toString("utf8");
        return okResult(content, {
          ok: true,
          path: normalized,
          bytes: Buffer.byteLength(content, "utf8"),
          original_bytes: rawBuffer.length,
          truncated,
          sha256: sandbox.sha256(content),
        });
      } catch (error) {
        const sanitized = sanitizeErrorMessage(
          error instanceof Error ? error.message : String(error),
        );
        const availableFiles = listAvailableSandboxFiles(sandbox);
        const availableText = availableFiles.length
          ? availableFiles.join("、")
          : "（目前無可用檔案）";
        return okResult(
          `READ_INPUT_ERROR: ${sanitized}\n目前可用檔案清單：${availableText}`,
          { ok: false, error: sanitized, available_files: availableFiles },
        );
      }
    },
  };

  return {
    tools: [writeDraft, submitContract, readInput],
    writeDraft,
    submitContract,
    readInput,
    state,
  };
}

export { textOfResult };
