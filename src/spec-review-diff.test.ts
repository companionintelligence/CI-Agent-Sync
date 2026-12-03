import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { commandPath, runCommand, runCommandAsync } from "./core.ts";
import { groupFindings, sectionTitle } from "./review-findings.ts";
import { writeLockFile } from "./spec-lock.ts";
import { dependencyOf, insideRelative, reviewDiffAt, type ReviewDiff, type ReviewDiffPayload } from "./spec-review-diff.ts";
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

/** The Review lens's grouping: one entry per section, and what no spec in the list holds. */
function groupingChecks(): void {
  const findings = [
    { kind: "prose-changed", specFile: "spec/a.md", key: "Story: A / Rule", detail: "spec/a.md: Story: A / Rule prose changed" },
    { kind: "transitive-changed", specFile: "spec/a.md", key: "Story: A / Rule", detail: "spec/a.md: Story: A / Rule model changed through x (Story: A / Other)" },
    { kind: "new", specFile: "spec/b.md", key: "## Story: B", detail: "spec/b.md: ## Story: B is new" },
    { kind: "contract-changed", key: "src/math.ts", detail: "contract src/math.ts is new or changed" },
    { kind: "removed", specFile: "spec/gone.md", key: "@document", detail: "spec/gone.md: removed spec pending acceptance" },
    { kind: "removed", key: "src/old.ts", detail: "contract src/old.ts removed" },
  ];
  const grouped = groupFindings(findings, ["spec/a.md", "spec/b.md"], "spec/a.md");
  assert(grouped.here.length === 1 && JSON.stringify(grouped.here[0].kinds) === JSON.stringify(["prose-changed", "transitive-changed"]) && grouped.here[0].details.length === 2, `two findings on one rule are not one section: ${JSON.stringify(grouped.here)}`);
  assert(JSON.stringify(grouped.elsewhere) === JSON.stringify([{ file: "spec/b.md", sections: 1 }]), `the other specs are wrong: ${JSON.stringify(grouped.elsewhere)}`);
  assert(JSON.stringify(grouped.outside.map((group) => [group.spec ?? null, group.key])) === JSON.stringify([[null, "src/math.ts"], ["spec/gone.md", "@document"], [null, "src/old.ts"]]), `contracts and removed specs are not listed outside the spec: ${JSON.stringify(grouped.outside)}`);
  const none = groupFindings(findings, [], undefined);
  assert(none.here.length === 0 && none.elsewhere.length === 0 && none.outside.length === 5, "without a spec on screen, a finding was lost");
  assert(sectionTitle({ spec: "spec/gone.md", key: "@document" }, false) === "spec/gone.md (the whole file)" && sectionTitle({ key: "src/math.ts" }, true) === "src/math.ts" && sectionTitle({ spec: "spec/b.md", key: "## Story: B" }, true) === "Story: B" && sectionTitle({ spec: "spec/a.md", key: "@document" }, true) === "Title, introduction and links", "a section is named wrongly");

  // The rule a transitive finding names, wherever it is.
  const specs = [{ file: "spec/a.md", rules: [{ key: "Story: A / Rule" }, { key: "Story: A / Other" }] }, { file: "spec/c.md", rules: [{ key: "Story: C / Base" }] }];
  assert(JSON.stringify(dependencyOf("spec/a.md: Story: A / Rule model changed through x (Story: A / Other)", "spec/a.md", "Story: A / Rule", specs)) === JSON.stringify({ symbol: "x", spec: "spec/a.md", key: "Story: A / Other" }), "a dependency in the same spec was misread");
  assert(JSON.stringify(dependencyOf("spec/a.md: Story: A / Rule model changed through Item (spec/c.md: Story: C / Base)", "spec/a.md", "Story: A / Rule", specs)) === JSON.stringify({ symbol: "Item", spec: "spec/c.md", key: "Story: C / Base" }), "a dependency in another spec was misread");
  assert(JSON.stringify(dependencyOf("spec/a.md: Story: A / Rule model changed through y (Story: A / Gone)", "spec/a.md", "Story: A / Rule", specs)) === JSON.stringify({ label: "y (Story: A / Gone)" }) && dependencyOf("spec/a.md: Story: A / Rule prose changed", "spec/a.md", "Story: A / Rule", specs) === undefined, "an unknown dependency or another finding was misread");
}

/** Sections the ledger lists although their own text is the same: the diff says why. */
async function unchangedSectionChecks(root: string): Promise<void> {
  const repo = join(root, "deps");
  mkdirSync(repo);
  const linked = NOTES_SPEC.replace("### The count is shown\n", "### The count is shown\n\nSee [the notes](./notes.md).\n");
  writeRel(repo, "spec/notes.md", linked);
  writeRel(repo, "spec/old.md", "# Old\n\nA spec that goes away.\n\n## Story: Old\n\n### Old rule\n\n```quint\npure val oldValue = 1\n```\n");
  git(repo, "init", "-q");
  assert(writeLockFile(repo).ok, "the linked spec could not be signed off");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--no-verify", "-m", "Sign off the linked spec");

  // The first rule's model changes, so every rule that uses its State changes through it; a
  // link in a rule changes too, which the document's fingerprint covers; a spec file goes.
  writeRel(repo, "spec/notes.md", linked.replace("s.count >= 0", "s.count >= 0 and s.count < 100").replace("](./notes.md)", "](./notes.md#top)"));
  rmSync(join(repo, "spec", "old.md"));
  const payload = (await reviewDiffAt(repo, "deps")).body;
  const ids = payload.diffs.map((diff) => `${diff.spec ?? ""} ${diff.key}`);
  assert(new Set(ids).size === ids.length, `a section has more than one diff: ${JSON.stringify(ids)}`);

  const base = find(payload, "spec/notes.md", "Story: Writing notes / Notes start empty");
  assert(JSON.stringify(changes(base)) === JSON.stringify(["-pure def alwaysNonNegative(s: State): bool = s.count >= 0", "+pure def alwaysNonNegative(s: State): bool = s.count >= 0 and s.count < 100"]), `the changed model's diff is wrong: ${JSON.stringify(changes(base))}`);
  const through = find(payload, "spec/notes.md", ADD_RULE);
  const dependency = { symbol: "State", spec: "spec/notes.md", key: "Story: Writing notes / Notes start empty" };
  assert(through && JSON.stringify(through.kinds) === JSON.stringify(["transitive-changed"]) && through.added === 0 && through.removed === 0 && JSON.stringify(through.dependency) === JSON.stringify(dependency), `a rule that changed through another rule is wrong: ${JSON.stringify(through)}`);
  assert(through.reason?.includes('Its model uses State from "Story: Writing notes / Notes start empty"') && !through.reason.includes("line endings"), `a rule that changed through another rule does not say so: ${JSON.stringify(through.reason)}`);
  const both = find(payload, "spec/notes.md", "Story: Reading notes / The count is shown");
  assert(both && JSON.stringify(both.kinds) === JSON.stringify(["prose-changed", "transitive-changed"]) && both.reason === undefined && JSON.stringify(changes(both)) === JSON.stringify(["-See [the notes](./notes.md).", "+See [the notes](./notes.md#top)."]), `a rule with two findings is not one diff of its text: ${JSON.stringify(both)}`);
  const document = find(payload, "spec/notes.md", "@document");
  assert(document?.compares === "links" && JSON.stringify(changes(document)) === JSON.stringify(["-[the notes](./notes.md)", "+[the notes](./notes.md#top)"]) && document.reason?.includes("links elsewhere in it changed") && !document.reason.includes("line endings"), `a link change does not show as one: ${JSON.stringify(document)}`);
  const gone = find(payload, "spec/old.md", "@document");
  assert(gone && JSON.stringify(gone.kinds) === JSON.stringify(["removed"]) && gone.added === 0 && changes(gone)[0] === "-# Old" && changes(gone).includes("-### Old rule"), `a removed spec file does not show its signed-off text: ${JSON.stringify(gone)}`);

  // Signed off, edited, then committed with the edit: the committed file is the one now, so no
  // line differs, and the reason says that plainly. A file signed off but never committed and
  // then removed has no text in git at all.
  const late = join(root, "late");
  mkdirSync(late);
  writeRel(late, "spec/notes.md", NOTES_SPEC);
  writeRel(late, "spec/draft.md", "# Draft\n\nNever committed.\n\n## Story: Draft\n\n### Draft rule\n\n```quint\npure val draftValue = 1\n```\n");
  git(late, "init", "-q");
  assert(writeLockFile(late).ok, "the late spec could not be signed off");
  writeRel(late, "spec/notes.md", NOTES_SPEC.replace("grows the count by one", "grows the count by two"));
  git(late, "add", "spec/notes.md", "spec/lock.json");
  git(late, "commit", "-q", "--no-verify", "-m", "Sign off, then edit before the commit");
  rmSync(join(late, "spec", "draft.md"));
  const lateBody = (await reviewDiffAt(late, "late")).body;
  const same = find(lateBody, "spec/notes.md", ADD_RULE);
  assert(same && same.added === 0 && same.removed === 0 && same.reason?.startsWith("No line of this section differs from spec/notes.md as committed in ") && !same.reason.includes("line endings"), `a section whose committed text is the current text is not explained: ${JSON.stringify(same)}`);
  const draft = find(lateBody, "spec/draft.md", "@document");
  assert(draft && draft.lines.length === 0 && draft.reason === "spec/draft.md is not in the sign-off commit either, so its signed-off text is not in git.", `a removed file that git never held is not explained: ${JSON.stringify(draft)}`);

  // A lock file that cannot be read: the payload says so without naming a path of this machine.
  if (process.getuid?.() === 0) {
    console.log("skipped: an unreadable lock file (running as root, which reads any file)");
    return;
  }
  const lockFile = join(late, "spec", "lock.json");
  chmodSync(lockFile, 0o000);
  try {
    const unreadable = (await reviewDiffAt(late, "late")).body;
    assert(unreadable.reason === "spec/lock.json cannot be read (EACCES), so the signed-off text is unknown." && !JSON.stringify(unreadable).includes(basename(root)), `an unreadable lock file was not reported plainly: ${JSON.stringify(unreadable.reason)}`);
  } finally {
    chmodSync(lockFile, 0o644);
  }
}

export async function reviewDiffChecks(): Promise<void> {
  for (const path of ["spec/a.md", "src/x.ts", "a/b/c.md"]) assert(insideRelative(path), `${path} was taken for a path outside the repo`);
  for (const path of ["", "/etc/passwd", "../x", "spec/../../x", "spec//a.md", "./spec/a.md", "C:/x", "a\\b", "spec/\u0000x", 7]) assert(!insideRelative(path), `${JSON.stringify(path)} was taken for a path inside the repo`);
  groupingChecks();

  // Command output is decoded whole: a character split across two chunks stays one character.
  const split = await runCommandAsync(process.execPath, ["-e", "process.stdout.write(Buffer.from([0xe2, 0x82])); setTimeout(() => process.stdout.write(Buffer.from([0xac, 0x0a])), 150);"], { timeoutMs: 10_000 });
  assert(split.exitCode === 0 && split.stdout === "€\n", `a character split across two chunks was not decoded whole: ${JSON.stringify(split.stdout)}`);
  const cut = await runCommandAsync(process.execPath, ["-e", "process.stdout.write(Buffer.from([0x61, 0xe2, 0x82]))"], { timeoutMs: 10_000 });
  assert(cut.stdout === "a\ufffd", `output that ends inside a character lost its last bytes: ${JSON.stringify(cut.stdout)}`);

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

    // A later commit changes the rule without a sign-off: the diff still compares against the
    // commit that last changed the lock, not HEAD.
    writeRel(repo, "spec/notes.md", NOTES_SPEC.replace("grows the count by one", "grows the count by two"));
    git(repo, "commit", "-q", "--no-verify", "-am", "Count by two without a sign-off");
    const later = git(repo, "rev-parse", "HEAD").trim();
    const afterSignOff = (await reviewDiffAt(repo, "app")).body;
    assert(later !== signedCommit && afterSignOff.reason === undefined && afterSignOff.lock.commit !== undefined && signedCommit.startsWith(afterSignOff.lock.commit) && !later.startsWith(afterSignOff.lock.commit), `the payload named HEAD, not the sign-off commit: ${JSON.stringify(afterSignOff.lock)}`);
    const committedRule = find(afterSignOff, "spec/notes.md", ADD_RULE);
    assert(JSON.stringify(changes(committedRule)) === JSON.stringify(["-Each add grows the count by one.", "+Each add grows the count by two."]) && committedRule?.reason === undefined, `a rule committed after the sign-off was not compared with the sign-off commit: ${JSON.stringify(changes(committedRule))}`);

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

    await unchangedSectionChecks(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
