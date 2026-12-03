import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { commandPath, runCommand } from "./core.ts";
import { writeLockFile } from "./spec-lock.ts";
import { insideRelative, reviewDiffAt, type ReviewDiff, type ReviewDiffPayload } from "./spec-review-diff.ts";
import { ADD_RULE, NOTES_SPEC } from "./spec-rule-edit.test.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function writeRel(root: string, rel: string, text: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

const CONTRACT = "// A pure helper with a proved contract.\n//@ requires n >= 0\nexport function half(n: number): number {\n  return n / 2;\n}\n";

/** git with no hooks, signing or user config of the machine getting in the way. */
function git(repo: string, ...args: string[]): string {
  const result = runCommand("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-c", "user.name=Review Test", "-c", "user.email=review@example.invalid", ...args], { cwd: repo, timeoutMs: 20_000 });
  assert(result.exitCode === 0, `git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

function changes(diff: ReviewDiff | undefined): string[] {
  return (diff?.lines ?? []).filter((line) => line.op !== " ").map((line) => `${line.op}${line.text}`);
}

function find(payload: ReviewDiffPayload, spec: string | undefined, key: string): ReviewDiff | undefined {
  return payload.diffs.find((diff) => diff.spec === spec && diff.key === key);
}

export async function reviewDiffChecks(): Promise<void> {
  for (const path of ["spec/a.md", "src/x.ts", "a/b/c.md"]) assert(insideRelative(path), `${path} was taken for a path outside the repo`);
  for (const path of ["", "/etc/passwd", "../x", "spec/../../x", "spec//a.md", "./spec/a.md", "C:/x", "a\\b", "spec/\u0000x", 7]) assert(!insideRelative(path), `${JSON.stringify(path)} was taken for a path inside the repo`);
  if (!commandPath("git")) {
    console.log("skipped: review diffs against git history (git is not installed)");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "spec-review-diff-"));
  try {
    const repo = join(root, "app");
    mkdirSync(repo);
    // No lock file yet: everything is new, and the payload says why.
    writeRel(repo, "spec/notes.md", NOTES_SPEC);
    writeRel(repo, "src/math.ts", CONTRACT);
    const unsigned = (await reviewDiffAt(repo, "app")).body;
    assert(unsigned.reason?.includes("no spec/lock.json yet") && unsigned.diffs.length > 0 && unsigned.diffs.every((diff) => diff.removed === 0), `an unsigned repo did not show its text as new: ${JSON.stringify(unsigned.reason)}`);

    // Not a git checkout: the lock exists, but there is no history to read.
    const locked = writeLockFile(repo);
    assert(locked.ok, `the sample spec could not be signed off: ${locked.error}`);
    writeRel(repo, "spec/notes.md", NOTES_SPEC.replace("grows the count by one", "grows the count by two"));
    const plain = (await reviewDiffAt(repo, "app")).body;
    assert(plain.reason?.includes("not a git repository") && changes(find(plain, "spec/notes.md", ADD_RULE)).every((line) => line.startsWith("+")), `a folder without git did not say so: ${JSON.stringify(plain.reason)}`);

    // A git checkout whose lock file was never committed.
    writeRel(repo, "spec/notes.md", NOTES_SPEC);
    git(repo, "init", "-q");
    git(repo, "add", "spec/notes.md", "src/math.ts");
    git(repo, "commit", "-q", "--no-verify", "-m", "Draft the notes spec");
    writeRel(repo, "spec/notes.md", NOTES_SPEC.replace("grows the count by one", "grows the count by two"));
    const untracked = (await reviewDiffAt(repo, "app")).body;
    assert(untracked.reason?.includes("never been committed"), `an uncommitted lock file was not reported: ${JSON.stringify(untracked.reason)}`);

    // Sign off and commit, then change a rule, a story, a contract, and add a rule and a file.
    writeRel(repo, "spec/notes.md", NOTES_SPEC);
    assert(writeLockFile(repo).ok, "the sample spec could not be signed off again");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "--no-verify", "-m", "Sign off the notes spec");
    const signedCommit = git(repo, "rev-parse", "HEAD").trim();
    const changed = NOTES_SPEC
      .replace("grows the count by one", "grows the count by exactly one")
      .replace("> As a writer, I want my notes kept.", "> As a writer, I want every note kept.")
      .replace("### The count is shown\n", "### The count is shown\n\nThe reader sees the number.\n")
      .concat("\n### Counts never wrap\n\n```quint\npure def alwaysSmall(s: State): bool = s.count < 1000000\n```\n");
    writeRel(repo, "spec/notes.md", changed);
    writeRel(repo, "src/math.ts", CONTRACT.replace("n >= 0", "n > 0"));
    writeRel(repo, "spec/extra.md", "# Extra\n\n## Story: More\n\n### One more rule\n\n```quint\npure val extraValue = 1\n```\n");
    const payload = (await reviewDiffAt(repo, "app")).body;
    assert(payload.status === "ok" && payload.reason === undefined && payload.lock.file === "spec/lock.json" && signedCommit.startsWith(payload.lock.commit ?? "-") && payload.lock.subject === "Sign off the notes spec", `the payload did not name the sign-off commit: ${JSON.stringify(payload.lock)}`);
    const rule = find(payload, "spec/notes.md", ADD_RULE);
    assert(rule?.section === "rule" && rule.reason === undefined && JSON.stringify(changes(rule)) === JSON.stringify(["-Each add grows the count by one.", "+Each add grows the count by exactly one."]), `the changed rule's diff is wrong: ${JSON.stringify(changes(rule))}`);
    assert(rule.lines.some((line) => line.op === " " && line.text === "### Adding a note counts it") && rule.lines.every((line) => !line.text.startsWith("## Story")), "the rule diff is not cut down to the rule");
    const story = find(payload, "spec/notes.md", "## Story: Writing notes");
    assert(story?.section === "story" && JSON.stringify(changes(story)) === JSON.stringify(["-> As a writer, I want my notes kept.", "+> As a writer, I want every note kept."]), `the changed story's diff is wrong: ${JSON.stringify(changes(story))}`);
    const prose = find(payload, "spec/notes.md", "Story: Reading notes / The count is shown");
    assert(prose && changes(prose).includes("+The reader sees the number.") && prose.removed === 0, `a prose-only change is missing: ${JSON.stringify(changes(prose))}`);
    const added = find(payload, "spec/notes.md", "Story: Reading notes / Counts never wrap");
    assert(added && added.removed === 0 && added.added > 0 && added.reason === undefined && changes(added)[0] === "+### Counts never wrap", `a new rule does not show as added: ${JSON.stringify(added)}`);
    const contract = find(payload, undefined, "src/math.ts");
    assert(contract?.section === "contract" && JSON.stringify(changes(contract)) === JSON.stringify(["-//@ requires n >= 0", "+//@ requires n > 0"]) && contract.lines.some((line) => line.text.startsWith("export function half")), `the contract diff is wrong: ${JSON.stringify(contract)}`);
    const newFile = payload.diffs.filter((diff) => diff.spec === "spec/extra.md");
    assert(newFile.length > 0 && newFile.every((diff) => diff.removed === 0 && diff.reason?.includes("not in the sign-off commit")), `a file added after sign-off was not explained: ${JSON.stringify(newFile)}`);
    assert(payload.diffs.every((diff) => insideRelative(diff.path) && !JSON.stringify(diff).includes(root)), "the payload names a path outside the repo");

    // A removed rule shows its signed-off text as removed.
    writeRel(repo, "spec/notes.md", NOTES_SPEC.replace(/### Adding a note counts it[\s\S]*?(?=## Story: Reading)/u, ""));
    const removed = find((await reviewDiffAt(repo, "app")).body, "spec/notes.md", ADD_RULE);
    assert(removed && removed.added === 0 && removed.removed > 0 && changes(removed)[0] === "-### Adding a note counts it", `a removed rule does not show as removed: ${JSON.stringify(removed)}`);

    // A sign-off that is not committed yet: git does not hold the text it signs off.
    writeRel(repo, "spec/notes.md", NOTES_SPEC);
    rmSync(join(repo, "spec", "extra.md"));
    writeRel(repo, "src/math.ts", CONTRACT);
    writeRel(repo, "spec/notes.md", NOTES_SPEC.replace("The list is empty at first.", "The list starts empty."));
    assert(writeLockFile(repo).ok, "re-signing failed");
    writeRel(repo, "spec/notes.md", NOTES_SPEC.replace("The list is empty at first.", "The list starts out empty."));
    const dirty = (await reviewDiffAt(repo, "app")).body;
    assert(dirty.reason?.includes("not committed") && dirty.diffs.length > 0 && dirty.diffs.every((diff) => diff.removed === 0), `an uncommitted sign-off was not reported: ${JSON.stringify(dirty.reason)}`);

    // A lock file is data: a key that leaves the repo is never read or sent.
    git(repo, "checkout", "-q", "--", "spec/lock.json");
    const lock = JSON.parse(readFileSync(join(repo, "spec", "lock.json"), "utf8"));
    lock.contracts["../outside.ts"] = "0".repeat(64);
    lock.specs["../escape.md"] = { "@document": "0".repeat(64) };
    writeRel(repo, "spec/lock.json", `${JSON.stringify(lock, null, 2)}\n`);
    writeRel(root, "outside.ts", "//@ requires secret\nexport const secret = 1;\n");
    git(repo, "add", "spec/lock.json");
    git(repo, "commit", "-q", "--no-verify", "-m", "Tamper with the lock");
    const tampered = (await reviewDiffAt(repo, "app")).body;
    assert(tampered.diffs.every((diff) => !diff.key.includes("..") && !diff.lines.some((line) => line.text.includes("secret"))), "a lock key outside the repo was read");

    // The same checkout copied without .git: the payload says so instead of guessing.
    const copy = join(root, "copy");
    cpSync(repo, copy, { recursive: true, filter: (source) => !source.split(/[\\/]/u).includes(".git") });
    writeRel(copy, "spec/notes.md", NOTES_SPEC.replace("grows the count by one", "grows the count by three"));
    const copied = (await reviewDiffAt(copy, "copy")).body;
    assert(copied.reason?.includes("not a git repository") || copied.reason?.includes("never been committed"), `a copy without .git did not explain the missing history: ${JSON.stringify(copied.reason)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
