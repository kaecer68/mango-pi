import { createHash } from "node:crypto";
import { parseDocument, type Document } from "yaml";

export function sha256Text(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export class ConflictError extends Error {
  readonly statusCode = 409;
  readonly code = "CONFLICT";
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

export class ValidationError extends Error {
  readonly statusCode = 422;
  readonly code = "VALIDATION_ERROR";
  readonly detail?: unknown;
  constructor(message: string, detail?: unknown) {
    super(message);
    this.name = "ValidationError";
    this.detail = detail;
  }
}

export function assertExpectedSha256(
  actualContent: string,
  expectedSha256: string | undefined,
  label: string,
): string {
  const actual = sha256Text(actualContent);
  if (expectedSha256 !== undefined && expectedSha256 !== actual) {
    throw new ConflictError(`${label} 已被其他操作修改（sha256 不符）`);
  }
  return actual;
}

export function updateYamlPreservingComments(
  raw: string,
  mutate: (doc: Document) => void,
): string {
  const doc = parseDocument(raw);
  mutate(doc);
  return doc.toString();
}
