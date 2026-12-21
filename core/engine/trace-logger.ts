import fs from "node:fs";
import path from "node:path";

export interface TraceEntry {
  timestamp: string;
  run_id: string;
  role_id: string;
  model: string;
  skill_hashes: Record<string, string>;
  input_hashes: Record<string, string>;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  estimated_usd: number;
  status: string;
  output_hashes: Record<string, string>;
  warnings: unknown[];
  [key: string]: unknown;
}

export type TraceLogInput = Omit<TraceEntry, "timestamp"> & { timestamp?: string };

export class TraceLogger {
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  log(entry: TraceLogInput): TraceEntry {
    const full = {
      ...entry,
      timestamp: entry.timestamp ?? new Date().toISOString(),
    } as TraceEntry;
    fs.appendFileSync(this.filePath, JSON.stringify(full) + "\n", "utf8");
    return full;
  }

  readAll(): TraceEntry[] {
    if (!fs.existsSync(this.filePath)) return [];
    const lines = fs
      .readFileSync(this.filePath, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    return lines.map((line) => JSON.parse(line) as TraceEntry);
  }
}

export function readTraceFile(filePath: string): TraceEntry[] {
  return new TraceLogger(filePath).readAll();
}
