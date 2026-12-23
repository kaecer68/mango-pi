/** 極簡 line-based unified diff（人類確認 UI 用）；行數超過上限時回 null 由 caller 改顯示全文。 */

const MAX_LINES = 2000;

interface DiffLine {
  type: " " | "+" | "-";
  text: string;
}

function lcsTable(a: string[], b: string[]): number[][] {
  const m = a.length;
  const n = b.length;
  const table: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  return table;
}

/** 產生 unified diff（含 @@ hunk headers）；before/after 任一超過 MAX_LINES 回 null。 */
export function unifiedDiff(before: string, after: string, context = 3): string | null {
  const aLines = before === "" ? [] : before.replace(/\r\n/g, "\n").split("\n");
  const bLines = after === "" ? [] : after.replace(/\r\n/g, "\n").split("\n");
  if (aLines.length > MAX_LINES || bLines.length > MAX_LINES) return null;

  const table = lcsTable(aLines, bLines);
  const ops: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < aLines.length && j < bLines.length) {
    if (aLines[i] === bLines[j]) {
      ops.push({ type: " ", text: aLines[i] });
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      ops.push({ type: "-", text: aLines[i] });
      i++;
    } else {
      ops.push({ type: "+", text: bLines[j] });
      j++;
    }
  }
  while (i < aLines.length) ops.push({ type: "-", text: aLines[i++] });
  while (j < bLines.length) ops.push({ type: "+", text: bLines[j++] });

  // 包 hunk：把變動位置 ± context 分組（先算 range，再輸出）。
  const changed: number[] = [];
  for (let k = 0; k < ops.length; k++) {
    if (ops[k].type !== " ") changed.push(k);
  }
  if (changed.length === 0) return "";

  const ranges: Array<[number, number]> = [];
  for (const idx of changed) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length - 1, idx + context);
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1] + 1) {
      last[1] = Math.max(last[1], end);
    } else {
      ranges.push([start, end]);
    }
  }
  return ranges.map(([start, end]) => buildHunk(ops, start, end)).join("\n");
}

function buildHunk(ops: DiffLine[], start: number, end: number): string {
  let aStart = 0;
  let bStart = 0;
  for (let k = 0; k < start; k++) {
    if (ops[k].type !== "+") aStart++;
    if (ops[k].type !== "-") bStart++;
  }
  let aCount = 0;
  let bCount = 0;
  const body: string[] = [];
  for (let k = start; k <= end; k++) {
    const op = ops[k];
    body.push(`${op.type}${op.text}`);
    if (op.type !== "+") aCount++;
    if (op.type !== "-") bCount++;
  }
  return `@@ -${aCount === 0 ? aStart : aStart + 1},${aCount} +${bCount === 0 ? bStart : bStart + 1},${bCount} @@\n${body.join("\n")}`;
}
