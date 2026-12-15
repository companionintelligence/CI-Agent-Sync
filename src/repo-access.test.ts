// Which files of a repository the status, setup, review, simulator, rule editor, link planner,
// workflow plan, `agentctl review` and `agentctl accept` use: none through a symbolic link that
// leads outside the repository or into .git, and the answer says which was left unused.

import "./run-state.test.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { applyCiInit, planCiInit } from "./ci-init.ts";
import { ROOT } from "./core.ts";
import { LINK_RECORD_FILE } from "./link-record.ts";
import { repoDots, repoStatus, setupStatus } from "./repo-status.ts";
import { misplaced, staysIn } from "./repo-paths.ts";
import { specFingerprint } from "./spec-fingerprint.ts";
import { runSpecPipeline, stageFix } from "./spec-pipeline.ts";
import { writeLockFile } from "./spec-lock.ts";
import { replay } from "./spec-replay.ts";
import { checkedReviewDiff } from "./spec-review-diff.ts";
import { ruleSourceAt, saveRuleAt } from "./spec-rule-edit.ts";
import { ADD_RULE, NOTES_SPEC } from "./spec-rule-edit.test.ts";
import { firstPartySkillIds, planLinks } from "./skill-links.ts";
import { simulate } from "./spec-simulate.ts";
import type { RepoStatus } from "./status-contract.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Move `repo/rel` to `to` and leave a link to it in its place. */
function linkAway(repo: string, rel: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  renameSync(join(repo, rel), to);
  symlinkSync(to, join(repo, rel));
}

function notesRepo(dir: string): string {
  mkdirSync(join(dir, ".git"), { recursive: true });
  write(join(dir, "spec", "notes.md"), NOTES_SPEC);
  return dir;
}

function pathChecks(root: string): void {
  const repo = notesRepo(join(root, "paths"));
  write(join(root, "elsewhere", "file"), "x\n");
  write(join(repo, "docs", "file"), "x\n");
  symlinkSync("docs", join(repo, "inner"));
  symlinkSync(join(root, "elsewhere"), join(repo, "outer"));
  symlinkSync(".git", join(repo, "history"));
  symlinkSync(join(root, "nowhere"), join(repo, "gone"));
  for (const [rel, why] of [["docs/file", undefined], ["inner/file", undefined], ["inner/new/file", undefined], ["new/file", undefined], ["outer/file", "outside"], ["../file", "outside"], ["history/config", "git"], [".git/config", "git"], ["gone/file", "dangling"]] as const) {
    assert(misplaced(repo, rel) === why, `${rel} is taken as ${misplaced(repo, rel)}, not ${why}`);
  }
  assert(staysIn(repo, "spec", "spec/lock.json") && staysIn(repo, "missing", "missing/file") && !staysIn(repo, "spec", "inner/file"), "a path is not placed in its folder");
}

async function readChecks(root: string): Promise<void> {
  const away = join(root, "away");
  const stateDir = join(root, "state");
  const now = new Date("2026-12-03T12:00:00.000Z");
  const status = (repo: string): RepoStatus => repoStatus(repo, { id: "r", name: "r", display: "~/r" }, { stateDir, now });
  const titles = (repo: string): string[] => status(repo).problems.map((problem) => problem.title);

  // Settings that lead out of the repository, or into .git: no spec is read through them.
  const outer = notesRepo(join(root, "outer-settings"));
  write(join(outer, "x.json"), `${JSON.stringify({ spec: { dir: "spec" } })}\n`);
  linkAway(outer, "x.json", join(away, "x.json"));
  const inner = notesRepo(join(root, "git-settings"));
  write(join(inner, "package.json"), "{}\n");
  linkAway(inner, "package.json", join(inner, ".git", "package.json"));
  for (const [repo, reason] of [[outer, "x.json leads outside the repository"], [inner, "package.json leads into .git"]] as const) {
    const seen = status(repo);
    assert(seen.specs.length === 0 && seen.state === "failing" && seen.counts.signoff.label === "Not read" && titles(repo).includes(`${reason}, so no spec here is read`), `the status reads through the settings: ${JSON.stringify([seen.specs.length, titles(repo)])}`);
    const [row] = await repoDots([{ id: "r", path: repo }], { stateDir, now });
    const dot = row.dot;
    assert(dot === "none", `the dot reads through the settings: ${dot}`);
    const setup = await setupStatus(repo, { id: "r", name: "r", display: "~/r" }, { probe: () => Promise.resolve([]) });
    assert(setup.steps.length === 3, "the setup checklist did not answer");
    const answers = [
      await ruleSourceAt(repo, "spec/notes.md", ADD_RULE),
      await saveRuleAt(repo, "spec/notes.md", ADD_RULE, "0", "x"),
      await simulate(repo, "r", "notes", null),
      await replay(repo, "notes", "alwaysNonNegative", "0x1"),
      await checkedReviewDiff(repo),
    ];
    for (const answer of answers) assert(answer.status === 403 && JSON.stringify(answer.body).includes(reason), `a route reads through the settings: ${answer.status} ${JSON.stringify(answer.body).slice(0, 200)}`);
  }
  const before = specFingerprint(outer);
  write(join(away, "x.json"), `${JSON.stringify({ mode: "specs-only" })}\n`);
  assert(specFingerprint(outer) === before, "the fingerprint reads through the settings");

  // A ledger and a registry that lead out of the repository.
  const ledger = notesRepo(join(root, "outer-ledger"));
  assert(writeLockFile(ledger).ok, "the notes could not be signed off");
  linkAway(ledger, "spec/lock.json", join(away, "lock.json"));
  write(join(ledger, ".agent-configs", "specs.toml"), "version = 1\n");
  linkAway(ledger, ".agent-configs/specs.toml", join(away, "specs.toml"));
  const read = status(ledger);
  const listed = titles(ledger);
  assert(read.specs.length === 1 && read.counts.signoff.label === "Not read", `the ledger was read: ${JSON.stringify(read.counts.signoff)}`);
  assert(listed.includes("spec/lock.json leads outside the repository, so the sign-off is not read") && listed.includes(".agent-configs/specs.toml leads outside the repository, so its checks are not read"), `the unread files are not listed: ${JSON.stringify(listed)}`);
  const review = await checkedReviewDiff(ledger);
  assert(review.status === 403 && JSON.stringify(review.body).includes("spec/lock.json leads outside the repository"), `the review reads through the ledger: ${review.status}`);
  assert((await ruleSourceAt(ledger, "spec/notes.md", ADD_RULE)).status === 200, "a rule of a repository whose ledger is not read cannot be opened");

  // A key of the ledger never makes the review read a file in .git.
  const keyed = notesRepo(join(root, "keyed"));
  write(join(keyed, ".git", "hidden.ts"), "//@ requires hidden\nexport const hidden = 1;\n");
  assert(writeLockFile(keyed).ok, "the keyed notes could not be signed off");
  const lock = JSON.parse(readFileSync(join(keyed, "spec", "lock.json"), "utf8")) as { contracts: Record<string, string> };
  lock.contracts[".git/hidden.ts"] = "0".repeat(64);
  write(join(keyed, "spec", "lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
  const diffs = await checkedReviewDiff(keyed);
  assert(diffs.status === 200 && !JSON.stringify(diffs.body).includes("requires hidden"), `the review read a file in .git: ${JSON.stringify(diffs.body).slice(0, 300)}`);
}

function linkChecks(root: string): void {
  const repo = join(root, "linking");
  const away = join(root, "away-links");
  const history = join(repo, ".git", "links");
  mkdirSync(history, { recursive: true });
  mkdirSync(join(away, "skills"), { recursive: true });
  symlinkSync(away, join(repo, "outer"));
  symlinkSync(join(".git", "links"), join(repo, "history"));
  symlinkSync(away, join(repo, ".gemini"));
  const skill = firstPartySkillIds()[0];
  const target = join(ROOT, "skills", skill);
  for (const folder of [away, join(away, "skills"), history]) symlinkSync(target, join(folder, skill), "dir");
  const links = Object.fromEntries([`outer/${skill}`, `history/${skill}`].map((path) => [path, { skill, target }]));
  write(join(repo, LINK_RECORD_FILE), `${JSON.stringify({ schema_version: 1, links })}\n`);
  // Nothing is looked at through them: neither a recorded link, nor an agent folder's.
  const plan = planLinks(repo, { agents: [] });
  for (const [path, where] of [[`outer/${skill}`, "out of the repository"], [`history/${skill}`, "into .git"]] as const) {
    const said = plan.ops.find((op) => op.path === path);
    assert(said?.status === "skip" && said.detail === `${path} is under a symlinked folder that leads ${where}; left alone`, `a recorded link behind a linked folder was looked at: ${JSON.stringify(said)}`);
  }
  assert(!plan.steps.some((step) => step.path.startsWith(".gemini/")), `a linked agent folder was looked into: ${JSON.stringify(plan.steps)}`);

  // A managed file is not written into .git either.
  const workflow = join(root, "workflow");
  mkdirSync(join(workflow, ".git", "hooks"), { recursive: true });
  symlinkSync(join(".git", "hooks"), join(workflow, ".github"));
  const planned = planCiInit(workflow);
  assert(planned.ops[0].status === "kept" && planned.ops[0].detail.includes("leads into .git"), `a workflow folder in .git was planned: ${JSON.stringify(planned.ops[0])}`);
  applyCiInit(planned);
  assert(readdirSync(join(workflow, ".git", "hooks")).length === 0, "a workflow was written into .git");
}

/** `agentctl review` and `agentctl accept` do nothing where a file of theirs is not in its place. */
function shortVerbChecks(root: string): void {
  const away = join(root, "away-verbs");
  const ran = (repo: string, ...args: string[]) => spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), ...args, "--repo", repo], { encoding: "utf8", timeout: 120_000 });
  const refuses = (repo: string, why: string, ...args: string[]) => {
    const result = ran(repo, ...args);
    assert(result.status === 1 && result.stdout.includes(`${why}, so nothing was done`), `agentctl ${args.join(" ")} answered ${result.status}: ${result.stdout}${result.stderr}`);
  };

  const ledger = notesRepo(join(root, "verbs-ledger"));
  assert(writeLockFile(ledger).ok, "the notes could not be signed off");
  linkAway(ledger, "spec/lock.json", join(away, "lock.json"));
  const signed = readFileSync(join(away, "lock.json"), "utf8");
  for (const args of [["review"], ["accept"], ["accept", "--apply"]]) refuses(ledger, "spec/lock.json leads outside the repository", ...args);
  assert(readFileSync(join(away, "lock.json"), "utf8") === signed, "a ledger outside the repository was written");

  const moved = notesRepo(join(root, "verbs-folder"));
  write(join(moved, "docs", "lock.json"), "{}\n");
  symlinkSync(join("..", "docs", "lock.json"), join(moved, "spec", "lock.json"));
  refuses(moved, "spec/lock.json leads out of spec/", "accept", "--apply");
  assert(readFileSync(join(moved, "docs", "lock.json"), "utf8") === "{}\n", "the ledger was written outside the spec folder");

  const framed = join(root, "verbs-record");
  mkdirSync(join(framed, ".git"), { recursive: true });
  write(join(framed, "spec", "later.md"), "---\nid: later\ntitle: Later\nkind: protocol\nstatus: planned\n---\n## Stories\n- **S1** Some day.\n");
  write(join(away, "listed.txt"), "kept\n");
  symlinkSync(join(away, "listed.txt"), join(framed, "listed.txt"));
  const record = { schema_version: 1, id: "later", files: { "listed.txt": "0".repeat(64) }, commit: "0".repeat(40), checks: [], accepted_by: "A Reviewer", accepted_at: "2026-01-01T00:00:00.000Z" };
  write(join(framed, ".agent-configs", "acceptance", "later.json"), `${JSON.stringify(record)}\n`);
  refuses(framed, "listed.txt leads outside the repository", "review", "--json");
}

/** The check reads no recorded trace, and lists no page, through a link out of the repository or into .git. */
async function traceChecks(root: string): Promise<void> {
  const away = join(root, "away-traces");
  const repo = notesRepo(join(root, "traced"));
  write(join(away, "outside.jsonl"), '{"state":{}}\n{"event":"e","state":{}}\n');
  mkdirSync(join(repo, "test", "traces"), { recursive: true });
  symlinkSync(join(away, "outside.jsonl"), join(repo, "test", "traces", "a.jsonl"));
  write(join(repo, ".git", "kept.jsonl"), "kept-in-git\n");
  symlinkSync(join("..", "..", ".git", "kept.jsonl"), join(repo, "test", "traces", "b.jsonl"));
  symlinkSync(join(away, "gone.jsonl"), join(repo, "test", "traces", "c.jsonl"));
  write(join(away, "apps", "elsewhere-app", "index.html"), "<p></p>\n");
  symlinkSync(join(away, "apps"), join(repo, "apps"));
  write(join(away, "page.html"), "<p></p>\n");
  symlinkSync(join(away, "page.html"), join(repo, "index.html"));
  const read = async (): Promise<{ traces: string; status: string; fix: string; all: string }> => {
    const pipeline = await runSpecPipeline(repo);
    const stage = pipeline.stages.find((item) => item.stage === "traces")!;
    return { traces: stage.reason, status: stage.status, fix: stageFix("traces", stage.status, stage.reason), all: JSON.stringify(pipeline) };
  };
  const files = await read();
  assert(files.status === "warn" && files.traces === "not read: test/traces/a.jsonl leads outside the repository, test/traces/b.jsonl leads into .git, test/traces/c.jsonl goes through a link that leads nowhere; 0 JSONL trace(s) validated (0 step(s))" && files.fix.startsWith("A trace is not read through a link"), `linked traces read ${files.status}: ${files.traces} / ${files.fix}`);
  assert(!files.all.includes("kept-in-git") && !files.all.includes("elsewhere-app") && !/targets: [^"]*index\.html/u.test(files.all), `the check read or listed through a link: ${files.all.slice(0, 2000)}`);
  rmSync(join(repo, "test", "traces"), { recursive: true });
  symlinkSync(away, join(repo, "test", "traces"));
  const folder = await read();
  assert(folder.status === "skipped" && folder.traces === "test/traces leads outside the repository, so no trace is read", `a linked trace folder reads ${folder.status}: ${folder.traces}`);
}

export async function repoAccessChecks(): Promise<string[]> {
  if (process.platform === "win32") return ["symbolic links out of a repository (Windows needs a privilege to make them)"];
  const root = mkdtempSync(join(tmpdir(), "agent-sync-access-"));
  try {
    pathChecks(root);
    await readChecks(root);
    linkChecks(root);
    shortVerbChecks(root);
    await traceChecks(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return [];
}
