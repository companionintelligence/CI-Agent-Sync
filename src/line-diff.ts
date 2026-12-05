// A line diff for review screens: Myers' O(ND) algorithm over whole lines. It has no imports,
// so the console bundles it for the browser and the server uses the same code. Line endings
// are normalised first, so a CRLF file and its LF copy compare equal, and a final line break
// ends the last line rather than starting a new one.

export type DiffOp = " " | "+" | "-";

/** One line of a diff. `a` is its 1-based line in the old text, `b` in the new one. */
export type DiffLine = { readonly op: DiffOp; readonly text: string; readonly a?: number; readonly b?: number };

/** A run of changes with up to `context` unchanged lines on each side. */
export type DiffHunk = { readonly lines: ReadonlyArray<DiffLine>; readonly skippedBefore: number };

/**
 * Past this many edits the exact search stops and the changed middle is shown as removed then
 * added. It bounds time and memory (about the square of this many numbers) on huge inputs.
 */
export const MAX_EXACT_EDITS = 1_500;

export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** The shortest edit script between two middles, or null when it needs more than `limit` edits. */
function myers(a: ReadonlyArray<string>, b: ReadonlyArray<string>, limit: number): DiffOp[] | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, limit);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  // trace[d] holds v[-d..d] as it stood before round d, which is all backtracking reads.
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d += 1) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(trace, n, m);
    }
  }
  return null;
}

function backtrack(trace: Int32Array[], n: number, m: number): DiffOp[] {
  const ops: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d -= 1) {
    const row = trace[d];
    const at = (k: number): number => row[k + d];
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : at(prevK);
    const prevY = d === 0 ? 0 : prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push(" ");
      x -= 1;
      y -= 1;
    }
    if (d > 0) ops.push(down ? "+" : "-");
    x = prevX;
    y = prevY;
  }
  return ops.reverse();
}

/** The lines of `before` and `after` as kept (" "), removed ("-") and added ("+"). */
export function lineDiff(before: string | ReadonlyArray<string>, after: string | ReadonlyArray<string>, limit = MAX_EXACT_EDITS): DiffLine[] {
  const a = typeof before === "string" ? splitLines(before) : before;
  const b = typeof after === "string" ? splitLines(after) : after;
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const middleA = a.slice(start, endA);
  const middleB = b.slice(start, endB);
  const middle = myers(middleA, middleB, limit) ?? [...middleA.map((): DiffOp => "-"), ...middleB.map((): DiffOp => "+")];

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  for (; i < start; i += 1, j += 1) out.push({ op: " ", text: a[i], a: i + 1, b: j + 1 });
  for (const op of middle) {
    if (op === " ") {
      out.push({ op, text: a[i], a: i + 1, b: j + 1 });
      i += 1;
      j += 1;
    } else if (op === "-") {
      out.push({ op, text: a[i], a: i + 1 });
      i += 1;
    } else {
      out.push({ op, text: b[j], b: j + 1 });
      j += 1;
    }
  }
  for (; i < a.length; i += 1, j += 1) out.push({ op: " ", text: a[i], a: i + 1, b: j + 1 });
  return out;
}

export function diffStats(lines: ReadonlyArray<DiffLine>): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.op === "+") added += 1;
    else if (line.op === "-") removed += 1;
  }
  return { added, removed };
}

/**
 * Group a diff into hunks: each change with up to `context` unchanged lines around it. An
 * unchanged stretch longer than that is left out and counted in the next hunk's
 * `skippedBefore`; unchanged lines after the last hunk are not counted.
 */
export function diffHunks(lines: ReadonlyArray<DiffLine>, context = 3): DiffHunk[] {
  const changed: number[] = [];
  lines.forEach((line, index) => {
    if (line.op !== " ") changed.push(index);
  });
  if (changed.length === 0) return [];
  const hunks: DiffHunk[] = [];
  let from = Math.max(0, changed[0] - context);
  let to = Math.min(lines.length, changed[0] + context + 1);
  let previousEnd = 0;
  for (const index of changed.slice(1)) {
    if (index - context <= to) {
      to = Math.min(lines.length, index + context + 1);
      continue;
    }
    hunks.push({ lines: lines.slice(from, to), skippedBefore: from - previousEnd });
    previousEnd = to;
    from = index - context;
    to = Math.min(lines.length, index + context + 1);
  }
  hunks.push({ lines: lines.slice(from, to), skippedBefore: from - previousEnd });
  return hunks;
}
