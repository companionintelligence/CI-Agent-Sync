import { diffHunks, diffStats, lineDiff, splitLines, type DiffLine } from "./line-diff.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

/** The length of the longest common subsequence, by the textbook table: the reference for minimality. */
function lcsLength(a: string[], b: string[]): number {
  const row = new Array<number>(b.length + 1).fill(0);
  for (const left of a) {
    let diagonal = 0;
    for (let j = 1; j <= b.length; j += 1) {
      const above = row[j];
      row[j] = left === b[j - 1] ? diagonal + 1 : Math.max(row[j], row[j - 1]);
      diagonal = above;
    }
  }
  return row[b.length];
}

/** A diff must rebuild both sides, number its lines in order and, when exact, be as short as possible. */
function checkDiff(before: string[], after: string[], lines: DiffLine[], exact = true): void {
  const rebuiltBefore = lines.filter((line) => line.op !== "+").map((line) => line.text);
  const rebuiltAfter = lines.filter((line) => line.op !== "-").map((line) => line.text);
  assert(JSON.stringify(rebuiltBefore) === JSON.stringify(before), `a diff does not rebuild the old text: ${JSON.stringify({ before, after, lines })}`);
  assert(JSON.stringify(rebuiltAfter) === JSON.stringify(after), `a diff does not rebuild the new text: ${JSON.stringify({ before, after, lines })}`);
  const numbersA = lines.filter((line) => line.op !== "+").map((line) => line.a);
  const numbersB = lines.filter((line) => line.op !== "-").map((line) => line.b);
  assert(numbersA.every((value, index) => value === index + 1) && numbersB.every((value, index) => value === index + 1), "diff line numbers are not 1, 2, 3 … on each side");
  assert(lines.every((line) => (line.op === "+" ? line.a === undefined : true) && (line.op === "-" ? line.b === undefined : true)), "an added line has an old number, or a removed line a new one");
  if (exact) {
    const { added, removed } = diffStats(lines);
    const common = lcsLength(before, after);
    assert(added === after.length - common && removed === before.length - common, `the diff is not minimal: ${added}+ ${removed}- for an LCS of ${common}`);
  }
}

export async function lineDiffChecks(): Promise<void> {
  assert(lineDiff("", "").length === 0, "two empty texts differ");
  assert(JSON.stringify(lineDiff("", "a\nb\n")) === JSON.stringify([{ op: "+", text: "a", b: 1 }, { op: "+", text: "b", b: 2 }]), "an empty old text is not all added");
  assert(JSON.stringify(lineDiff("a\nb", "")) === JSON.stringify([{ op: "-", text: "a", a: 1 }, { op: "-", text: "b", a: 2 }]), "an empty new text is not all removed");
  const same = lineDiff("one\ntwo\nthree\n", "one\ntwo\nthree\n");
  assert(same.length === 3 && same.every((line) => line.op === " ") && diffHunks(same).length === 0, "identical texts show a change");
  assert(lineDiff("a\r\nb\r\n", "a\nb").every((line) => line.op === " "), "line endings or a final line break count as a change");
  assert(JSON.stringify(splitLines("a\n\nb\n")) === JSON.stringify(["a", "", "b"]) && splitLines("\n").length === 1 && splitLines("").length === 0, "splitLines keeps or drops the wrong lines");

  const fullyDifferent = lineDiff("a\nb\nc", "x\ny");
  assert(diffStats(fullyDifferent).removed === 3 && diffStats(fullyDifferent).added === 2 && fullyDifferent.every((line) => line.op !== " "), "fully different texts share a line");
  checkDiff(["a", "b", "c"], ["x", "y"], fullyDifferent);

  const edited = lineDiff("### Rule\n\nOld prose.\n\n```quint\npure val x = 1\n```\n", "### Rule\n\nNew prose.\n\n```quint\npure val x = 1\n```\n");
  assert(JSON.stringify(edited.filter((line) => line.op !== " ").map((line) => `${line.op}${line.text}`)) === JSON.stringify(["-Old prose.", "+New prose."]), "a one-line edit is not one removed and one added line");

  // Random inputs over a small alphabet, so lines repeat and the shortest edit is not obvious.
  const random = seededRandom(20_261_203);
  for (let round = 0; round < 400; round += 1) {
    const make = () => Array.from({ length: Math.floor(random() * 14) }, () => "abcde"[Math.floor(random() * 5)]);
    const before = make();
    const after = round % 3 === 0 ? [...before.slice(0, 3), ...make(), ...before.slice(3)] : make();
    checkDiff(before, after, lineDiff(before, after));
  }

  // Past the edit limit the diff stays correct, though no longer minimal, and returns quickly.
  const big = Array.from({ length: 3_000 }, (_, index) => `old ${index}`);
  const other = Array.from({ length: 3_000 }, (_, index) => `new ${index}`);
  const started = Date.now();
  const fallback = lineDiff(big, other, 50);
  checkDiff(big, other, fallback, false);
  assert(Date.now() - started < 2_000, "a diff past the edit limit took too long");
  checkDiff(["k", ...big.slice(0, 200)], [...big.slice(0, 200), "k"], lineDiff(["k", ...big.slice(0, 200)], [...big.slice(0, 200), "k"]));

  const long = Array.from({ length: 40 }, (_, index) => `line ${index}`);
  const changed = long.map((line, index) => (index === 5 || index === 30 ? `${line} changed` : line));
  const hunks = diffHunks(lineDiff(long, changed), 2);
  assert(hunks.length === 2, `two far-apart changes make ${hunks.length} hunks, not 2`);
  assert(hunks[0].skippedBefore === 3 && hunks[0].lines.length === 6 && hunks[1].skippedBefore === 20, `hunk context is wrong: ${JSON.stringify(hunks.map((hunk) => [hunk.skippedBefore, hunk.lines.length]))}`);
  const near = long.map((line, index) => (index === 5 || index === 8 ? `${line} changed` : line));
  assert(diffHunks(lineDiff(long, near), 2).length === 1, "changes within the context of each other were split");
}
