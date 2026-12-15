// Checks for the repository status (src/repo-status.ts): every example payload in
// src/fixtures/status/ derived from a workspace this file builds, the outcome of each kind of
// rule, what a check writes to the run log, the routes that serve it, and the CLI: what
// `agentctl status` and `agentctl setup` print and the other commands the redesign added.

import "./run-state.test.ts";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { TOKEN_HEADER } from "./atlas-web.ts";
import { applyScaffold, planScaffold } from "./blueprints.ts";
import { applyCiInit, planCiInit } from "./ci-init.ts";
import { repoRef } from "./console-api.ts";
import { ROOT, commandPath } from "./core.ts";
import { cliCommands } from "./docs-check.ts";
import { QUINT_PINNED, quintVersion } from "./quint-ir.ts";
import { repoStatus, setupStatus, setupText, statusText } from "./repo-status.ts";
import { eventPayload } from "./run-events.ts";
import { MAX_RECORD_BYTES, appendRun, beginRun, fitRecord, readRuns, runLogPath, type RunCheck, type RunRecord, type RunRule } from "./run-log.ts";
import { fileHashes } from "./spec-acceptance.ts";
import { specFingerprint } from "./spec-fingerprint.ts";
import { acceptedFiles, selectSpecs } from "./spec-kit.ts";
import { loadLiterateSpecs, scaffoldNewSpec } from "./spec-literate.ts";
import { diffAgainstLock, writeLockFile } from "./spec-lock.ts";
import { FALSE_ALONE_FIX, judgedDigests, nextStep, reproducingSeed, ruleCitations, runSpecPipeline, testFiles, type StageOutcome } from "./spec-pipeline.ts";
import { replay } from "./spec-replay.ts";
import { simulate, simulatorQuint } from "./spec-simulate.ts";
import type { ReplayPayload, RepoRef, RepoStatus, RuleStatus, SetupStatus, StatusError } from "./status-contract.ts";
import { checkEntries, initRegistry, type Check } from "./verification.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const NOW = new Date("2026-12-03T21:58:00.000Z");
const FILE = "spec/notes/index.md";
const SEED = "0xfc1365de0dbd668d";

const PROTOTYPE = `<!doctype html>
<html lang="en">
<head><!-- Is the add button easy to find on the first screen? --><meta charset="utf-8"><title>Notes home</title></head>
<body><h1>My notes</h1><button class="primary">Add note</button><footer><small>3 of 3 notes used</small></footer></body>
</html>
`;

const BROKEN_SPEC = `# Broken

### A rule outside a story

\`\`\`quint
pure def alwaysY(s: int): bool = true
\`\`\`
`;

const CONTRACT = `//@ ensures \\result >= 0
export function size(n: number): number { return n < 0 ? 0 : n; }
`;

const REGISTRY = `version = 1
repo = "CI-Agent-Sync"

[[spec]]
id = "size"
title = "Sizes are never negative"
kind = "data-contract"
tool = "node-test"
status = "checked"
gate = "required"
artefacts = ["src/size.ts"]
covers = ["src/size.ts"]
requires = ["node"]
check = ["node", "--test"]
`;

const ROLES = `# Roles

## Story: Every kind of rule

> As a tester, I want a rule of each kind.

### The state is typed

\`\`\`quint
type State = { n: int }
pure val initial: State = { n: 0 }
\`\`\`

### Counting goes up

\`\`\`quint
pure def canUp(s: State): bool = s.n < 3
pure def up(s: State): State = { n: s.n + 1 }
\`\`\`

### The count stays small

\`\`\`quint
pure def alwaysSmall(s: State): bool = s.n <= 3
\`\`\`

### The count reaches three

\`\`\`quint
pure def sometimesThree(s: State): bool = s.n == 3
\`\`\`

### Every count is eventually three

\`\`\`quint
pure def leadsToThree(s: State): bool = s.n == 3
\`\`\`

### Each step goes up

\`\`\`quint
pure def stepUp(before: State, after: State): bool = after.n >= before.n
\`\`\`

### Two counts agree

\`\`\`quint
pure def alwaysAgree(a: State, b: State): bool = a.n == b.n
\`\`\`

### The count is never negative

\`\`\`quint
pure def alwaysNatural(s: State): bool = s.n >= 0
pure def lawOrdered(n: int): bool = n <= n + 1
\`\`\`

### Words alone

People read the count.
`;

// ── the workspace ───────────────────────────────────────────────────────────────────

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function edit(path: string, from: string, to: string): void {
  const text = readFileSync(path, "utf8");
  assert(text.includes(from), `${path} has no ${JSON.stringify(from)}`);
  writeFileSync(path, text.replace(from, to));
}

function notes(dir: string, statuses: ReadonlyArray<"open" | "done">): void {
  const entries = statuses.map((status, index) => ({ id: `n${index + 1}`, prototype: "home", selector: index ? "footer > small" : "button.primary", text: "Add note", x: 0.1, y: 0.2, comment: "Make the add button larger.", status, created_at: `2026-12-03T12:0${index}:00.000Z` }));
  write(join(dir, "prototype", "notes.json"), `${JSON.stringify({ schema_version: 1, notes: entries }, null, 2)}\n`);
}

/** demo-notes: the local-first-app blueprint with a home prototype, one note open and one done. */
function demoNotes(dir: string): string {
  const plan = planScaffold("local-first-app", dir);
  assert(!plan.problem, plan.problem ?? "");
  applyScaffold(plan);
  mkdirSync(join(dir, ".git"), { recursive: true });
  write(join(dir, "prototype", "home.html"), PROTOTYPE);
  notes(dir, ["open", "done"]);
  return dir;
}

/** demo-broken: one rule tightened until it breaks, and one witness no run reaches. */
function breakRules(dir: string): string {
  edit(join(dir, FILE), "pure def alwaysBounded(s: State): bool = s.notes.length() <= MAX_NOTES", "pure def alwaysBounded(s: State): bool = s.notes.length() <= 2");
  edit(join(dir, FILE), "pure def sometimesArchived(s: State): bool = s.notes.indices().exists(i => s.notes[i].archived)", "pure def sometimesArchived(s: State): bool = s.notes.length() > 5");
  return dir;
}

/** A folder shaped like this store: a registry, one `//@` contract and no literate spec. */
function storeShaped(dir: string): string {
  mkdirSync(join(dir, ".git"), { recursive: true });
  write(join(dir, ".agent-configs", "specs.toml"), REGISTRY);
  write(join(dir, "src", "size.ts"), CONTRACT);
  return dir;
}

const ref = (name: string): RepoRef => ({ id: name, name, display: `~/devel/ci/${name}` });
const STORE: RepoRef = { id: "self", name: "CI-Agent-Sync", display: "~/devel/ci/CI-Agent-Sync" };

/** The spec kit's worked example: frontmatter specs with their models and generated files. */
const KIT = join(ROOT, "src", "fixtures", "spec-kit");

// ── run records ─────────────────────────────────────────────────────────────────────

type Line = { readonly stage: string; readonly status: string; readonly reason: string };

const STAGES_OK: ReadonlyArray<Line> = [
  { stage: "model", status: "ok", reason: "1 spec module(s), 6 rule(s) parsed and typechecked" },
  { stage: "always", status: "ok", reason: "2 always invariant(s) held (200 samples of up to 10 steps); some runs stopped early, after as few as 4 step(s)" },
  { stage: "sometimes", status: "ok", reason: "2 sometimes witness(es) reached" },
  { stage: "replay", status: "skipped", reason: "this check replays no trace against the code" },
  { stage: "types", status: "skipped", reason: "this check does not run tsc (mode=typescript; tsconfig.json present)" },
  { stage: "proof", status: "skipped", reason: "this check runs no proof (lsc not installed)" },
  { stage: "tests", status: "ok", reason: "1 test file(s) audited (1 citing specs)" },
  { stage: "traces", status: "skipped", reason: "no test/traces/*.jsonl files" },
  { stage: "explore", status: "skipped", reason: "no index.html, src/index.html, or bombadil config" },
  { stage: "review", status: "warn", reason: "9 unaccepted change(s) since spec/lock.json; run `agentctl spec accept --apply`" },
];
const REVIEW_OK: Line = { stage: "review", status: "ok", reason: "all stories, rules, and contracts accepted in spec/lock.json" };
/** What the signed demo check recorded as the next step. */
const SIGNED_NEXT = "No stage failed; 5 skipped (replay, types, proof, traces, explore), and a skipped stage never counts as passed. Each reason says why; then move on to the hardening loop: bug-review, make-it-secure, make-it-faster, make-it-better, make-it-complete.";

const stagesWith = (...changes: Line[]): Line[] => STAGES_OK.map((line) => changes.find((change) => change.stage === line.stage) ?? line);

const testsPassed = (ms: number): RunCheck[] => [{ id: "spec.notes", status: "ok", detail: `passed in ${ms} ms`, command: "npm test" }];

type Recorded = {
  readonly run: string;
  readonly at: string;
  readonly duration_ms?: number;
  readonly status?: "ok" | "error" | "stopped";
  readonly source?: "cli" | "console";
  readonly stages?: ReadonlyArray<Line>;
  readonly next?: { stage?: string; action: string };
  readonly extra?: Partial<RunRecord>;
};

/** Append a check of `repo`, started and finished, as the CLI or the console writes it. */
function record(dir: string, repo: string, check: Recorded): void {
  const stages = [...(check.stages ?? STAGES_OK)];
  const base = { v: 1 as const, run: check.run, pid: process.pid, repo, source: check.source ?? ("cli" as const), frozen: false };
  const finished: RunRecord = {
    ...base,
    type: "check.finished",
    at: check.at,
    status: check.status ?? (stages.some((line) => line.status === "error") ? "error" : "ok"),
    stages,
    ...(stages.length ? { next: check.next ?? nextStep(stages as StageOutcome[]), rules: [], typechecked: stages[0].status === "ok", samples: 200, steps: 10 } : {}),
    duration_ms: check.duration_ms ?? 1000,
    fingerprint: specFingerprint(repo),
    ...check.extra,
  };
  assert(appendRun({ ...base, type: "check.started", at: check.at }, { dir }) && appendRun(finished, { dir }), "a run record was not written");
}

const DEMO_CHECK: Recorded = { run: "nbnKfmimjXDX", at: "2026-12-03T21:44:59.049Z", duration_ms: 2195, extra: { checks: testsPassed(237) } };

const BROKEN_CHECK: Recorded = {
  run: "2f6Y37tybpQA",
  at: "2026-12-03T21:53:05.649Z",
  duration_ms: 2076,
  stages: stagesWith({ stage: "always", status: "error", reason: "invariant(s) failed: notes.alwaysBounded" }, { stage: "sometimes", status: "warn", reason: "witness sometimesArchived not reached" }),
  extra: {
    rules: [
      { spec: FILE, decl: "alwaysBounded", kind: "always", status: "broken", seed: SEED, detail: "[violation] Found an issue" },
      { spec: FILE, decl: "sometimesArchived", kind: "sometimes", status: "unreached", detail: "not reached in 200 samples" },
    ],
    checks: testsPassed(220),
  },
};

// ── the fixtures ────────────────────────────────────────────────────────────────────

const fixture = <T>(name: string): T => JSON.parse(readFileSync(join(ROOT, "src", "fixtures", "status", `${name}.json`), "utf8")) as T;

/** A payload without what differs between machines and moments: generated_at, every `at` and the display path. */
function settled(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(settled);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => (key === "at" || key === "generated_at" || key === "display" ? [] : [[key, settled(item)]])));
}

function difference(actual: unknown, expected: unknown, path = "$"): string | undefined {
  if (isDeepStrictEqual(actual, expected)) return undefined;
  if (actual && expected && typeof actual === "object" && typeof expected === "object" && Array.isArray(actual) === Array.isArray(expected)) {
    for (const key of new Set([...Object.keys(actual), ...Object.keys(expected)])) {
      const found = difference((actual as Record<string, unknown>)[key], (expected as Record<string, unknown>)[key], `${path}.${key}`);
      if (found) return found;
    }
  }
  return `${path} is ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`;
}

function same(actual: unknown, name: string): void {
  const found = difference(settled(JSON.parse(JSON.stringify(actual))), settled(fixture(name)));
  assert(found === undefined, `${name}: ${found}`);
}

function fixtureChecks(ws: string): void {
  const state = (name: string): string => join(ws, "state", name);
  const derive = (repo: string, name: string, as: RepoRef = ref("demo-notes")): RepoStatus => repoStatus(repo, as, { stateDir: state(name), now: NOW });
  const notesRepo = demoNotes(join(ws, "demo-notes"));
  const copy = (name: string): string => {
    const dir = join(ws, name, "demo-notes");
    cpSync(notesRepo, dir, { recursive: true });
    return dir;
  };

  same(derive(notesRepo, "never"), "status-never-checked");

  record(state("notes"), notesRepo, DEMO_CHECK);
  same(derive(notesRepo, "notes"), "status-demo-notes");

  record(state("running"), notesRepo, DEMO_CHECK);
  assert(appendRun({ v: 1, type: "check.started", run: "Q2w8ZrTt0aXn", pid: process.pid, repo: notesRepo, source: "cli", at: "2026-12-03T21:57:40.000Z", frozen: false }, { dir: state("running") }), "the open run was not written");
  same(derive(notesRepo, "running"), "status-running");

  // Specs that changed since the check: the record's fingerprint no longer matches.
  record(state("stale"), notesRepo, { ...DEMO_CHECK, extra: { ...DEMO_CHECK.extra, fingerprint: "0000000000000000" } });
  same(derive(notesRepo, "stale"), "status-stale");

  // Changes waiting for sign-off come before stories still to test: the frozen check CI runs fails on them.
  const both = copy("both");
  record(state("both"), both, DEMO_CHECK);
  edit(join(both, "test", "notes.test.ts"), `// spec/notes/index.md, "Some run archives a note"\n`, "");
  const waitingFirst = derive(both, "both");
  const checkStep = waitingFirst.steps.find((step) => step.id === "check");
  assert(waitingFirst.state === "changes-waiting" && waitingFirst.next.label === "Review 9 changes" && checkStep?.state === "current" && checkStep.detail === "1 of 2 stories tested", `untested stories came before waiting changes: ${waitingFirst.state} ${JSON.stringify(checkStep)}`);

  const untested = copy("untested");
  assert(writeLockFile(untested).ok, "the untested demo spec was not signed off");
  record(state("untested"), untested, DEMO_CHECK);
  edit(join(untested, "test", "notes.test.ts"), `// spec/notes/index.md, "Some run archives a note"\n`, "");
  same(derive(untested, "untested"), "status-untested");

  const broken = breakRules(copy("broken"));
  record(state("broken"), broken, BROKEN_CHECK);
  same(derive(broken, "broken", ref("demo-broken")), "status-demo-broken");

  const issue = copy("issue");
  write(join(issue, "spec", "broken.md"), BROKEN_SPEC);
  const modelFailed = "model stage failed";
  record(state("issue"), issue, {
    run: "Bk3nQ8sVwX2a",
    at: "2026-12-03T21:55:00.000Z",
    duration_ms: 912,
    stages: [
      { stage: "model", status: "error", reason: `2 spec issue(s): spec/broken.md: rule "### A rule outside a story" must be under a ## story heading` },
      ...["always", "sometimes", "replay", "types", "proof", "tests", "traces", "explore"].map((stage) => ({ stage, status: "skipped", reason: modelFailed })),
      { stage: "review", status: "warn", reason: "10 unaccepted change(s) since spec/lock.json; run `agentctl spec accept --apply`" },
    ],
    extra: { typechecked: false, checks: testsPassed(192) },
  });
  same(derive(issue, "issue"), "status-spec-issue");

  record(state("test-failed"), notesRepo, { run: "Tf7pQz1LmN0d", at: "2026-12-03T21:56:00.000Z", status: "error", duration_ms: 2195, next: { action: "failed with exit 1" }, extra: { checks: [{ id: "spec.notes", status: "error", detail: "failed with exit 1", command: "npm test" }] } });
  same(derive(notesRepo, "test-failed"), "status-test-failed");

  const signed = copy("signed");
  assert(writeLockFile(signed).ok, "the demo spec was not signed off");
  record(state("signed"), signed, { run: "Hc0n3bQpU7aL", at: "2026-12-03T22:05:12.000Z", duration_ms: 2310, stages: stagesWith(REVIEW_OK), next: { action: SIGNED_NEXT }, extra: { checks: testsPassed(231) } });
  same(derive(signed, "signed"), "status-notes-open");
  notes(signed, ["done", "done"]);
  same(derive(signed, "signed"), "status-all-green");

  // A frontmatter spec no acceptance covers keeps a signed-off repository from reading as signed
  // off, as the frozen check CI runs fails on it. Only a terminal accepts one.
  const accepting = copy("accepting");
  assert(writeLockFile(accepting).ok, "the demo spec was not signed off");
  notes(accepting, ["done", "done"]);
  for (const file of ["spec/door.md", "spec/door.qnt"]) cpSync(join(KIT, file), join(accepting, file));
  const recheck = (run: string): RepoStatus => {
    record(state(run), accepting, { run, at: "2026-12-03T22:06:00.000Z", duration_ms: 2310, stages: stagesWith(REVIEW_OK), next: { action: SIGNED_NEXT }, extra: { checks: testsPassed(231) } });
    return derive(accepting, run);
  };
  const signoffOf = (status: RepoStatus) => status.steps.find((item) => item.id === "signoff");
  const never = recheck("Accept0Run01");
  assert(never.state === "changes-waiting" && never.next.label === "Accept 1 spec" && never.next.command === "agentctl spec review --only door" && never.next.detail === "Spec door was never accepted. Review it, then accept it in a terminal: `agentctl spec accept --only door --apply`.", `a spec never accepted reads ${never.state}: ${JSON.stringify(never.next)}`);
  assert(never.counts.signoff.label === "1 spec not accepted" && never.counts.signoff.unaccepted === 1 && signoffOf(never)?.state === "current" && signoffOf(never)?.detail === "1 spec not accepted", `a spec never accepted counts as ${JSON.stringify([never.counts.signoff, signoffOf(never)])}`);
  // The record spec accept writes, with the hash of every file it covers: signed off.
  const [door] = selectSpecs(accepting, ["door"]).specs;
  const doorFiles = acceptedFiles(accepting, door);
  for (const file of doorFiles) if (!existsSync(join(accepting, file))) write(join(accepting, file), `// ${file}\n`);
  write(join(accepting, ".agent-configs", "acceptance", "door.json"), JSON.stringify({ schema_version: 1, id: "door", spec: door.file, files: fileHashes(accepting, doorFiles), commit: "0".repeat(40), checks: [], accepted_by: "Test Person", accepted_at: "2026-12-03T22:05:30.000Z" }));
  const accepted = recheck("Accept0Run02");
  assert(accepted.state === "all-green" && accepted.counts.signoff.label === "Signed off" && accepted.counts.signoff.accepted === 1 && accepted.counts.signoff.unaccepted === undefined && signoffOf(accepted)?.state === "done", `an accepted spec reads ${accepted.state}: ${JSON.stringify(accepted.counts.signoff)}`);
  edit(join(accepting, "spec", "door.md"), "- **S2** As a resident, I can close an open door.", "- **S2** As a resident, I can close an open door quietly.");
  const changed = recheck("Accept0Run03");
  assert(changed.next.label === "Accept 1 spec" && changed.next.detail.startsWith("Spec door changed since its acceptance (changed: spec/door.md)."), `a spec changed since its acceptance reads ${JSON.stringify(changed.next)}`);

  // Signing off writes no record, so the step that asked for it is taken again.
  const later = copy("later");
  record(state("later"), later, DEMO_CHECK);
  assert(writeLockFile(later).ok, "the demo spec was not signed off");
  const afterSignoff = derive(later, "later");
  assert(afterSignoff.check.last?.agent_next === nextStep(stagesWith(REVIEW_OK) as StageOutcome[]).action, `the agent's next step still asks for sign-off: ${afterSignoff.check.last?.agent_next}`);
  edit(join(later, FILE), "## Story: Archive what is done", "A note about notes.\n\n## Story: Archive what is done");
  const edited = derive(later, "later");
  assert(edited.state === "stale" && edited.check.stale && edited.next.detail === "The specs changed since the last check.", `an edited spec did not make the check stale: ${edited.state}`);

  // The check reads the registry first, so a folder without one starts there; a registry of
  // planned entries alone, as spec init writes it, then waits for a spec.
  const empty = join(ws, "empty-app");
  mkdirSync(join(empty, ".git"), { recursive: true });
  same(derive(empty, "empty", ref("empty-app")), "status-no-registry");
  assert(initRegistry(empty, { apply: true }).checks[0].status === "ok", "spec init did not write the registry");
  same(derive(empty, "empty", ref("empty-app")), "status-no-specs");

  const self = storeShaped(join(ws, "store", "CI-Agent-Sync"));
  same(derive(self, "self", STORE), "status-self");

  // No fixture: states a repository reaches without a complete, current, typechecked check.
  record(state("untyped"), notesRepo, { run: "Untyped0Run0", at: "2026-12-03T21:50:00.000Z", stages: stagesWith({ stage: "model", status: "ok", reason: "1 spec module(s), 6 rule(s) parsed" }), extra: { typechecked: false } });
  const untyped = derive(notesRepo, "untyped");
  assert(untyped.state === "never-checked" && untyped.next.label === "Set up tools" && untyped.next.detail === "The last check could not run the model." && untyped.next.route === "#/setup?section=tools" && untyped.next.command === "agentctl spec toolchains" && !untyped.next.action, `a check without Quint reads ${untyped.state}: ${JSON.stringify(untyped.next)}`);
  assert(untyped.steps[1].state === "todo" && untyped.steps[1].detail === "Model not checked" && untyped.specs[0].state === "unchecked", `a check without Quint shows ${JSON.stringify(untyped.steps[1])}`);

  record(state("threw"), notesRepo, { run: "Threw0Run000", at: "2026-12-03T21:51:00.000Z", source: "console", status: "error", stages: [], extra: { fingerprint: undefined } });
  const threw = derive(notesRepo, "threw");
  assert(threw.state === "never-checked" && threw.check.state === "stopped" && threw.next.detail === "The last check stopped before it finished." && threw.steps[1].detail === "The last check stopped" && !threw.check.last, `a console run that threw reads ${threw.state}/${threw.check.state}`);
  record(state("threw-after"), notesRepo, DEMO_CHECK);
  record(state("threw-after"), notesRepo, { run: "Threw0Run001", at: "2026-12-03T21:51:00.000Z", source: "console", status: "error", stages: [], extra: { fingerprint: undefined } });
  const threwAfter = derive(notesRepo, "threw-after");
  assert(threwAfter.state === "stale" && threwAfter.check.state === "stopped" && threwAfter.check.last?.run === DEMO_CHECK.run, `a run that stopped after a check reads ${threwAfter.state}`);

  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  assert(appendRun({ v: 1, type: "check.started", run: "Dead0Run0000", pid: dead, repo: notesRepo, source: "cli", at: "2026-12-03T21:57:00.000Z" }, { dir: state("dead") }), "the dead run was not written");
  const killed = derive(notesRepo, "dead");
  assert(killed.check.state === "stopped" && killed.state === "never-checked" && !killed.check.running, `a run whose process ended reads ${killed.check.state}`);

  // A failed model stage is run again with the check: `spec stories` neither typechecks nor reads it.
  record(state("model-failed"), notesRepo, { run: "Model0Failed", at: "2026-12-03T21:51:30.000Z", stages: stagesWith({ stage: "model", status: "error", reason: "quint typecheck failed for spec/notes/index.md: error" }, ...["always", "sometimes"].map((stage) => ({ stage, status: "skipped", reason: "model stage failed" }))), extra: { typechecked: false } });
  const modelStage = derive(notesRepo, "model-failed").problems.find((problem) => problem.id === "stage:model");
  assert(modelStage?.command === "agentctl spec check --repo ." && modelStage.fix.includes("agentctl spec check --repo ."), `a failed model stage names ${JSON.stringify(modelStage)}`);

  // A terminal check of a repository without literate specs records only the registry's results.
  record(state("registry"), self, { run: "Registry0000", at: "2026-12-03T21:52:00.000Z", stages: [], extra: { checks: [{ id: "spec.size", status: "ok", detail: "passed in 12 ms", command: "node --test" }] } });
  const registry = derive(self, "registry", STORE);
  assert(registry.check.state === "done" && registry.state === "changes-waiting" && registry.next.label === "Review 1 change" && registry.next.route === "#/spec?view=review", `a registry-only check reads ${registry.state}: ${JSON.stringify(registry.next)}`);
  assert(registry.check.last?.summary === "1 passed" && registry.check.last.skipped.length === 0 && registry.check.last.stages.length === 10 && registry.check.last.stages.every((line) => line.status === "skipped" && line.reason === "No literate specs"), `a record without stages reads ${JSON.stringify(registry.check.last)}`);
  assert(writeLockFile(self).ok, "the contract was not signed off");
  record(state("registry"), self, { run: "Registry0001", at: "2026-12-03T21:53:00.000Z", stages: [], extra: { checks: [{ id: "spec.size", status: "ok", detail: "passed in 11 ms" }] } });
  const green = derive(self, "registry", STORE);
  assert(green.state === "all-green" && green.next.label === "No failures" && green.next.detail === "Nothing to do." && green.steps[2].detail === "Signed off", `a signed registry-only repository reads ${green.state}: ${JSON.stringify(green.next)}`);
}

/**
 * A folder with nothing in it yet: status names the first step `spec check` names, and each
 * command status names, run as it says, leads to the next step: the registry, a spec, a check.
 */
async function firstStepChecks(ws: string): Promise<void> {
  const fresh = join(ws, "fresh-app");
  mkdirSync(join(fresh, ".git"), { recursive: true });
  const next = () => repoStatus(fresh, ref("fresh-app"), { stateDir: join(ws, "state", "fresh"), now: NOW }).next;
  const run = (command: string | undefined): void => {
    assert(command !== undefined && command.startsWith("agentctl "), `the next step names no command: ${command}`);
    const done = agentctl(command.replace("<area>", "notes").split(" ").slice(1), fresh, {});
    assert(done.code === 0, `${command}, as status says, failed: ${done.out}${done.err}`);
  };
  const registry = next();
  const said = (await checkEntries({ repo: fresh })).checks.find((check) => check.id === "registry" && check.status === "error")?.detail.match(/run (agentctl spec \S+)/u)?.[1];
  assert(said !== undefined && registry.command?.startsWith(`${said} `) && registry.label === "Start the spec registry" && !registry.action, `status says ${JSON.stringify(registry)}, while spec check says ${said}`);
  run(registry.command);
  const spec = next();
  assert(spec.label === "Write a spec" && spec.action === "new-spec" && spec.command === "agentctl spec new --name <area> --apply", `after spec init, status says ${JSON.stringify(spec)}`);
  run(spec.command);
  const check = next();
  assert(check.action === "run-check" && existsSync(join(fresh, "spec", "notes", "index.md")), `after spec new, status says ${JSON.stringify(check)}`);
}

// ── setup ───────────────────────────────────────────────────────────────────────────

const PROBED: ReadonlyArray<Check> = [
  { id: "toolchain.node", status: "ok", detail: "", version: "22.22.3", minimum: "22.6.0" },
  { id: "toolchain.quint", status: "ok", detail: "", version: "0.34.0", pinned: "0.34.0" },
  { id: "toolchain.dafny", status: "ok", detail: "", version: "4.11.0", pinned: "4.11.0" },
  { id: "toolchain.bombadil", status: "ok", detail: "", version: "0.8.0", pinned: "0.8.0" },
];

async function setupChecks(ws: string): Promise<void> {
  const store = join(homedir(), "devel", "ci", "CI-Agent-Sync");
  const setup = (repo: string, as: RepoRef, checks: ReadonlyArray<Check> = PROBED): Promise<SetupStatus> => setupStatus(repo, as, { now: NOW, store, probe: async () => checks });
  same(await setup(join(ws, "demo-notes"), ref("demo-notes")), "setup-demo-notes");
  same(await setup(join(ws, "store", "CI-Agent-Sync"), STORE), "setup-self");

  const tools = async (change: Check[]): Promise<{ state: string; detail: string }> => (await setup(join(ws, "empty-app"), ref("empty-app"), PROBED.map((check) => change.find((item) => item.id === check.id) ?? check))).steps[0];
  const missing = await tools([{ id: "toolchain.quint", status: "not-installed", detail: "not installed", pinned: "0.34.0" }, { id: "toolchain.dafny", status: "warn", detail: "", version: "4.9.0", pinned: "4.11.0" }]);
  assert(missing.state === "error" && missing.detail === "Quint is missing; Dafny 4.9.0 is not the pinned 4.11.0", `a missing tool reads ${JSON.stringify(missing)}`);
  const old = await tools([{ id: "toolchain.node", status: "warn", detail: "", version: "20.1.0", minimum: "22.6.0" }, { id: "toolchain.bombadil", status: "warn", detail: "timed out", pinned: "0.8.0" }]);
  assert(old.state === "todo" && old.detail === "Node 20.1.0 is older than 22.6.0; Bombadil printed no version", `an old tool reads ${JSON.stringify(old)}`);

  // The CI step is neither recommended nor done while the check it runs cannot pass: it says
  // what comes first, a registry and then a spec, even once the workflow is there.
  const adopter = join(ws, "adopter");
  mkdirSync(join(adopter, ".git"), { recursive: true });
  const ci = async (): Promise<{ readonly step: SetupStatus["steps"][2]; readonly setup: SetupStatus }> => {
    const answer = await setup(adopter, ref("adopter"));
    assert(answer.done === answer.steps.filter((step) => step.state === "done").length && answer.label === `${answer.done} of 3`, `the checklist counts ${answer.label}`);
    return { step: answer.steps[2], setup: answer };
  };
  const fresh = (await ci()).step;
  assert(fresh.state === "todo" && fresh.command === undefined && fresh.detail.startsWith("Not yet: the spec check fails on every run") && fresh.detail.includes("`agentctl spec init --repo . --apply`, then `agentctl spec new --repo . --name <area> --apply`"), `before a registry, the CI step reads ${JSON.stringify(fresh)}`);
  assert(!applyCiInit(planCiInit(adopter)).problem, "ci init did not write the workflow");
  const early = await ci();
  assert(early.step.state === "todo" && early.step.command === undefined && early.step.detail.startsWith("The workflow is here, but the spec check fails on every run") && early.setup.done === 1, `a workflow written before the registry reads ${JSON.stringify(early.step)}, ${early.setup.label}`);
  assert(initRegistry(adopter, { apply: true }).checks[0].status === "ok", "spec init did not write the registry");
  const planned = (await ci()).step;
  assert(planned.state === "todo" && planned.command === undefined && planned.detail.includes("has nothing to run") && planned.detail.includes("`agentctl spec new --repo . --name <area> --apply`") && !planned.detail.includes("spec init"), `with planned entries alone, the CI step reads ${JSON.stringify(planned)}`);
  assert(scaffoldNewSpec(adopter, "notes", { apply: true }).ok, "spec new did not write the spec");
  const ready = await ci();
  assert(ready.step.state === "done" && ready.step.command === "agentctl ci init --repo . --apply" && ready.setup.done === 2, `with a registry and a spec, the CI step reads ${JSON.stringify(ready.step)}, ${ready.setup.label}`);
}

// ── rule outcomes ───────────────────────────────────────────────────────────────────

function outcomeChecks(ws: string): void {
  const repo = join(ws, "roles");
  write(join(repo, "spec", "roles.md"), ROLES);
  const outcomes = (name: string, check?: Recorded): Record<string, RuleStatus> => {
    const dir = join(ws, "state", `roles-${name}`);
    if (check) record(dir, repo, check);
    const status = repoStatus(repo, ref("roles"), { stateDir: dir, now: NOW });
    return Object.fromEntries(status.specs[0].rule_status.map((rule) => [rule.heading, rule]));
  };
  const expect = (rules: Record<string, RuleStatus>, heading: string, outcome: string, why: string, property?: string, seed?: string): void => {
    const rule = rules[heading];
    assert(rule && rule.outcome === outcome && rule.why === why && rule.property === property && rule.seed === seed, `${heading}: ${JSON.stringify(rule)}, not ${outcome} "${why}" ${property ?? ""} ${seed ?? ""}`);
  };
  const UNRUN = "The check does not run this kind of rule yet.";
  const always = "The count stays small";
  const reach = "The count reaches three";

  const never = outcomes("never");
  expect(never, "The state is typed", "unchecked", "Not checked yet.");
  expect(never, always, "unchecked", "Not checked yet.");
  expect(never, reach, "unchecked", "Not checked yet.");
  for (const heading of ["Every count is eventually three", "Each step goes up", "Two counts agree"]) expect(never, heading, "unchecked", UNRUN);
  expect(never, "Words alone", "unchecked", "Words only: nothing for the check to run.");

  const failed = (status: "broken" | "timeout" | "error" | "unreached", decl: string, kind: string, seed?: string): RunRule => ({ spec: "spec/roles.md", decl, kind, status, ...(seed ? { seed } : {}), detail: "" });
  const both = stagesWith({ stage: "always", status: "error", reason: "invariant(s) failed" }, { stage: "sometimes", status: "warn", reason: "witness not reached" });
  const broke = outcomes("broke", { run: "Roles0Run000", at: "2026-12-03T21:00:00.000Z", stages: both, extra: { rules: [failed("broken", "alwaysSmall", "always", "0x1f"), failed("unreached", "sometimesThree", "sometimes")] } });
  expect(broke, "The state is typed", "holds", "A definition: it typechecks.");
  expect(broke, "Counting goes up", "holds", "A definition: it typechecks.");
  expect(broke, always, "broken", "Broke on a simulated run. Seed 0x1f.", "alwaysSmall", "0x1f");
  expect(broke, reach, "unreached", "Not reached in 200 simulated runs of up to 10 steps.", "sometimesThree");
  // A property that held beside a law the check does not run: the rule is not proven.
  expect(broke, "The count is never negative", "unchecked", UNRUN);
  const natural = outcomes("natural", { run: "Roles0Run001", at: "2026-12-03T21:00:00.000Z", stages: both, extra: { rules: [failed("broken", "alwaysNatural", "always", "0x2")] } });
  expect(natural, "The count is never negative", "broken", "Broke on a simulated run. Seed 0x2.", "alwaysNatural", "0x2");
  expect(natural, always, "holds", "Held on 200 simulated runs of up to 10 steps.");
  expect(natural, reach, "holds", "Reached on a simulated run.");

  const tool = outcomes("tool", { run: "Roles0Run002", at: "2026-12-03T21:00:00.000Z", stages: both, extra: { rules: [failed("timeout", "alwaysSmall", "always", "0x3"), failed("error", "sometimesThree", "sometimes")] } });
  expect(tool, always, "broken", "Timed out after 60 s.", "alwaysSmall");
  expect(tool, reach, "unreached", "The check could not run it.", "sometimesThree");

  const quintless = stagesWith({ stage: "model", status: "ok", reason: "1 spec module(s), 9 rule(s) parsed" }, ...["always", "sometimes"].map((stage) => ({ stage, status: "skipped", reason: "quint is not installed" })));
  const untyped = outcomes("untyped", { run: "Roles0Run003", at: "2026-12-03T21:00:00.000Z", stages: quintless, extra: { typechecked: false } });
  expect(untyped, "The state is typed", "unchecked", "Not checked: the model was not typechecked.");
  expect(untyped, always, "unchecked", "Skipped on the last check.");

  const modelBroke = outcomes("model", { run: "Roles0Run004", at: "2026-12-03T21:00:00.000Z", stages: stagesWith({ stage: "model", status: "error", reason: "quint typecheck failed" }, ...["always", "sometimes"].map((stage) => ({ stage, status: "skipped", reason: "model stage failed" }))), extra: { typechecked: false } });
  for (const heading of ["The state is typed", always, reach]) expect(modelBroke, heading, "unchecked", "Skipped on the last check.");

  // Records written before the log kept which property failed.
  const before = { rules: undefined, typechecked: undefined, samples: undefined, steps: undefined };
  const old = outcomes("old", { run: "Roles0Run005", at: "2026-12-03T21:00:00.000Z", stages: stagesWith({ stage: "sometimes", status: "warn", reason: "witness not reached" }), extra: before });
  expect(old, "The state is typed", "holds", "A definition: it typechecks.");
  expect(old, always, "holds", "Held on 200 simulated runs of up to 10 steps.");
  expect(old, reach, "unchecked", "Run the check again to see which rule broke.");
  const oldError = outcomes("old-error", { run: "Roles0Run006", at: "2026-12-03T21:00:00.000Z", stages: both, extra: before });
  expect(oldError, always, "unchecked", "Run the check again to see which rule broke.");

  const cut = outcomes("cut", { run: "Roles0Run007", at: "2026-12-03T21:00:00.000Z", stages: stagesWith({ stage: "always", status: "error", reason: "invariant(s) failed" }), extra: { rules: [], rules_cut: true, samples: 50, steps: 4 } });
  expect(cut, always, "unchecked", "The run log keeps only some failures: agentctl spec check lists the rest.");
  expect(cut, reach, "holds", "Reached on a simulated run.");
  const bounds = outcomes("bounds", { run: "Roles0Run008", at: "2026-12-03T21:00:00.000Z", extra: { samples: 50, steps: 4 } });
  expect(bounds, always, "holds", "Held on 50 simulated runs of up to 4 steps.");
}

// ── the run log ─────────────────────────────────────────────────────────────────────

function recordSizeChecks(ws: string): void {
  const dir = join(ws, "state", "big");
  const long = (text: string, n: number): string => text.repeat(n);
  const run = beginRun(join(ws, "demo-notes"), { source: "cli", dir });
  run.finish({
    status: "error",
    stages: STAGES_OK.map((line) => ({ ...line, reason: long("é", 700) })),
    next: { stage: "always", action: long("é", 3_000) },
    rules: Array.from({ length: 60 }, (_, index) => ({ spec: `spec/${long("é", 250)}.md`, decl: `alwaysRule${index}${long("é", 150)}`, kind: "always", status: "broken", seed: "0x1", detail: long("é", 400) })),
    checks: Array.from({ length: 40 }, (_, index) => ({ id: `spec.entry-${index}-${long("é", 150)}`, status: index % 2 ? "error" : "ok", detail: long("é", 400), command: long("é", 300) })),
    typechecked: true,
    fingerprint: "0123456789abcdef",
    samples: 200,
    steps: 10,
  });
  const lines = readFileSync(runLogPath(dir), "utf8").split("\n").filter(Boolean);
  assert(lines.length === 2 && lines.every((line) => Buffer.byteLength(`${line}\n`) <= MAX_RECORD_BYTES), `a long record was not kept in one line: ${lines.map((line) => Buffer.byteLength(line)).join(", ")}`);
  const kept = JSON.parse(lines[1]) as RunRecord;
  assert(kept.status === "error" && kept.stages?.length === 10 && kept.next?.stage === "always" && kept.typechecked === true && kept.fingerprint === "0123456789abcdef" && kept.samples === 200, "a long record lost its base fields");
  const rules = kept.rules ?? [];
  assert(rules.length >= 20 && rules.length < 60 && kept.rules_cut === true && (kept.checks?.length ?? 0) < 40, `a long record kept ${rules.length} rules and ${kept.checks?.length} checks`);
  assert(rules.every((rule) => rule.spec && rule.decl && rule.kind === "always" && rule.status === "broken" && rule.detail === "" && !rule.seed), "a long record dropped rules before their details and seeds");
  assert(kept.check_totals?.ok === 20 && kept.check_totals?.error === 20, `a long record lost its registry totals: ${JSON.stringify(kept.check_totals)}`);
  manyFailures(ws);
  manyRegistryResults(ws);
}

/** Registry results are all counted, kept as lines or not. */
function manyRegistryResults(ws: string): void {
  for (const [passed, failed, kept] of [[25, 25, 25], [300, 300, 50]] as const) {
    const repo = storeShaped(join(ws, `registry-${failed}`));
    const dir = join(ws, "state", `registry-${failed}`);
    const checks = Array.from({ length: passed + failed }, (_, index) => ({ id: `spec.entry-${index}`, status: index < failed ? "error" : "ok", detail: "failed with exit 1: ".repeat(4), command: "npm test -- --run entry" }));
    beginRun(repo, { source: "cli", dir }).finish({ status: "error", checks, fingerprint: specFingerprint(repo) });
    const status = repoStatus(repo, ref("registry"), { stateDir: dir, now: NOW });
    assert(status.check.last?.summary === `${passed} passed · ${failed} failed`, `the registry summary reads ${status.check.last?.summary}`);
    assert(status.next.label === `Fix ${failed} problems` && status.problems.length === kept && status.steps[1].detail === `${failed} problems`, `${failed} failed entries read ${status.next.label}, ${status.problems.length} listed, ${status.steps[1].detail}`);
    assert(readFileSync(runLogPath(dir), "utf8").split("\n").every((line) => Buffer.byteLength(`${line}\n`) <= MAX_RECORD_BYTES), "a registry record is longer than a line may be");

    // A filtered check's results are fitted and counted the same way.
    const filtered = join(ws, "state", `registry-filtered-${failed}`);
    beginRun(repo, { source: "cli", dir: filtered }).finish({ status: "error", partial: checks, fingerprint: specFingerprint(repo) });
    const part = repoStatus(repo, ref("registry"), { stateDir: filtered, now: NOW });
    assert(part.next.label === `Fix ${failed} problems` && part.problems.length === kept, `${failed} entries failed by a filtered check read ${part.next.label}, ${part.problems.length} listed`);
    assert(readFileSync(runLogPath(filtered), "utf8").split("\n").every((line) => Buffer.byteLength(`${line}\n`) <= MAX_RECORD_BYTES), "a filtered record is longer than a line may be");
  }
}

/** One story of `count` rules, each an invariant. */
const manyRules = (count: number): string => [
  "# Many\n\n## Story: Many rules\n\n> As a tester, I want many rules.\n",
  "### The state is typed\n\n```quint\ntype State = { n: int }\npure val initial: State = { n: 0 }\npure def canUp(s: State): bool = s.n < 3\npure def up(s: State): State = { n: s.n + 1 }\n```\n",
  ...Array.from({ length: count }, (_, index) => `### Rule ${index}\n\n\`\`\`quint\npure def alwaysRule${index}(s: State): bool = s.n >= 0\n\`\`\`\n`),
].join("\n");

/** Every failed property of a check is counted, however many there are. */
function manyFailures(ws: string): void {
  for (const count of [35, 150]) {
    const repo = join(ws, `many-rules-${count}`);
    write(join(repo, "spec", "many", "index.md"), manyRules(count));
    const dir = join(ws, "state", `many-rules-${count}`);
    const rules = Array.from({ length: count }, (_, index) => ({ spec: "spec/many/index.md", decl: `alwaysRule${index}`, kind: "always", status: "broken", seed: SEED, detail: "[violation] Found an issue ".repeat(8) }));
    beginRun(repo, { source: "cli", dir }).finish({ status: "error", stages: stagesWith({ stage: "always", status: "error", reason: "invariant(s) failed" }), rules, typechecked: true, fingerprint: specFingerprint(repo), samples: 200, steps: 10 });
    const status = repoStatus(repo, ref(`many-rules-${count}`), { stateDir: dir, now: NOW });
    const seeded = status.specs[0].rule_status.filter((rule) => rule.seed === SEED).length;
    assert(status.counts.rules.broken === count && seeded === count, `${count} failed invariants count ${status.counts.rules.broken} broken, ${seeded} with a seed`);
  }
}

const FAKE_QUINT = `#!/bin/sh
case "$1" in
  --version) echo 0.34.0 ;;
  typecheck) ;;
  run)
    case "$*" in
      *alwaysBounded*) printf '%s\\n' '[violation] Found an issue (5ms at 100 traces/second).' 'Use --seed=${SEED} --backend=rust to reproduce.'; exit 1 ;;
      *sometimesFull*) printf '%s\\n' '[violation] Found an issue (5ms).' 'Use --seed=0x2a --backend=rust to reproduce.'; exit 1 ;;
      *) printf '%s\\n' '[ok] No violation found (5ms).' 'Trace length statistics: max=11, min=11, average=11.00' 'Use --seed=0x1f --backend=rust to reproduce.' ;;
    esac ;;
esac
`;

/** A broken invariant keeps the seed Quint prints for it; a run that holds, or a witness, keeps none. */
async function seedChecks(ws: string): Promise<string[]> {
  assert(reproducingSeed(`\u001b[31m[violation]\u001b[0m Found an issue\nUse --seed=${SEED} --backend=rust to reproduce.`) === SEED, "the printed seed was not read");
  assert(reproducingSeed("[violation] Found an issue") === undefined && reproducingSeed("Use --seed=banana --backend=rust to reproduce.") === undefined && reproducingSeed(`--seed=${SEED}`) === undefined, "a seed was read from text that prints none");
  if (process.platform === "win32") return ["the check of the recorded seed needs a shell script, so it did not run on Windows"];
  const repo = breakRules(demoNotes(join(ws, "seeded")));
  const fake = join(repo, "node_modules", ".bin", "quint");
  write(fake, FAKE_QUINT);
  chmodSync(fake, 0o755);
  const result = await runSpecPipeline(repo);
  const found = Object.fromEntries(result.properties.map((property) => [property.decl, property]));
  assert(result.typechecked, "a passing typecheck was not recorded");
  assert(found.alwaysBounded?.status === "broken" && found.alwaysBounded.seed === SEED && found.alwaysBounded.spec === FILE, `the broken invariant reads ${JSON.stringify(found.alwaysBounded)}`);
  assert(found.alwaysIdsIssued?.status === "holds" && found.alwaysIdsIssued.seed === undefined, `a held invariant kept a seed: ${JSON.stringify(found.alwaysIdsIssued)}`);
  assert(found.sometimesFull?.status === "holds" && found.sometimesFull.seed === undefined && found.sometimesArchived?.status === "unreached", `the witnesses read ${JSON.stringify([found.sometimesFull, found.sometimesArchived])}`);
  return [];
}

// ── replay ──────────────────────────────────────────────────────────────────────────

/** Refusals need no Quint; with it, the seed a real check records replays to the same violation. */
async function replayChecks(ws: string): Promise<string[]> {
  const repo = breakRules(demoNotes(join(ws, "replayed")));
  const refusal = async (expected: number, ...args: Parameters<typeof replay>): Promise<void> => {
    const reply = await replay(...args);
    assert(reply.status === expected && reply.body.status === "error" && (reply.body as StatusError).message.length > 0, `replay ${JSON.stringify(args.slice(1))} answers ${reply.status} ${JSON.stringify(reply.body)}`);
  };
  await refusal(404, repo, "nothing", "alwaysBounded", SEED);
  await refusal(404, repo, "../notes", "alwaysBounded", SEED);
  await refusal(404, repo, null, "alwaysBounded", SEED);
  // Only an invariant the check runs has a run to replay.
  for (const property of ["sometimesFull", "canAdd", "add", "alwaysNothing", null]) await refusal(400, repo, "notes", property, SEED);
  for (const seed of ["", "banana", "0x", "0x12345678901234567", "1".repeat(20), null]) await refusal(400, repo, "notes", "alwaysBounded", seed);
  await refusal(500, repo, "notes", "alwaysBounded", SEED, { quint: null });
  // A repository that cannot be read answers 500 with no path of this machine.
  const unreadable = join(ws, "unreadable");
  mkdirSync(join(unreadable, "spec", "notes.md"), { recursive: true });
  const broken = await replay(unreadable, "notes", "alwaysBounded", SEED, { quint: null });
  assert((broken.status === 404 || broken.status === 500) && !JSON.stringify(broken.body).includes(unreadable), `an unreadable spec answers ${broken.status} ${JSON.stringify(broken.body)}`);

  const quint = simulatorQuint();
  if (!quint) return ["replaying a broken run needs Quint, so it did not run"];
  const checked = await runSpecPipeline(repo);
  const found = checked.properties.find((property) => property.decl === "alwaysBounded");
  assert(found?.status === "broken" && found.seed, `the real check did not break alwaysBounded with a seed: ${JSON.stringify(found)}`);
  const reply = await replay(repo, "notes", "alwaysBounded", found.seed);
  const body = reply.body as ReplayPayload;
  assert(reply.status === 200 && body.reproduced, `the recorded seed did not break the rule again: ${JSON.stringify(reply.body)}`);
  // Only the spec's events, and three adds: no fewer notes break `<= 2`.
  assert(body.history.every(([event]) => event === "add" || event === "archive") && body.history.filter(([event]) => event === "add").length === 3, `the replayed history reads ${JSON.stringify(body.history)}`);
  assert(body.message === `${body.history.length} steps from the initial state break the rule.` && body.rule.endsWith("The notebook never holds more than its limit"), `the replay reads ${JSON.stringify(body)}`);
  const held = await replay(repo, "notes", "alwaysIdsIssued", found.seed);
  assert(held.status === 200 && !(held.body as ReplayPayload).reproduced && (held.body as ReplayPayload).message === "The run no longer breaks the rule: the spec or Quint changed since the check.", `a rule that holds replays as ${JSON.stringify(held.body)}`);
  if ((await quintVersion(quint, repo)) !== QUINT_PINNED) return [`the replay example was recorded with Quint ${QUINT_PINNED}, so it was not compared with another version's`];
  same((await replay(repo, "notes", "alwaysBounded", SEED)).body, "replay-demo-broken");
  return [];
}

// ── the routes ──────────────────────────────────────────────────────────────────────

const STRIP = ["--experimental-strip-types", "--no-warnings"];

type Answer = { readonly status: number; readonly text: string; readonly body: any };

// node:http, not fetch: a test must be able to send any Host, Origin and Sec-Fetch-Site.
function get(port: number, path: string, headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolveAnswer, reject) => {
    const sent = httpRequest({ host: "127.0.0.1", port, path, headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          body = undefined;
        }
        resolveAnswer({ status: response.statusCode ?? 0, text, body });
      });
      response.on("error", reject);
    });
    sent.on("error", reject);
    sent.end();
  });
}

function startConsole(env: Record<string, string>, command: ReadonlyArray<string> = ["atlas", "--bind", "127.0.0.1", "--port", "0"]): Promise<{ port: number; stop: () => void }> {
  const child = spawn(process.execPath, [...STRIP, join(ROOT, "src", "cli.ts"), ...command], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const stop = (): void => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  };
  return new Promise((resolveStart, reject) => {
    let output = "";
    const timer = setTimeout(() => {
      stop();
      reject(new Error(`the console did not start within 20 seconds: ${output}`));
    }, 20_000);
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
      const match = /http:\/\/127\.0\.0\.1:(\d+)/u.exec(output);
      if (match) {
        clearTimeout(timer);
        resolveStart({ port: Number(match[1]), stop });
      }
    });
    child.stderr.on("data", (chunk) => {
      output += String(chunk);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** A workspace with demo-notes and demo-broken, each checked once, and the log that says so. */
function consoleWorkspace(ws: string): { readonly root: string; readonly state: string } {
  const root = join(ws, "console");
  const state = join(ws, "state", "console");
  const notesRepo = demoNotes(join(root, "demo-notes"));
  const broken = join(root, "demo-broken");
  cpSync(notesRepo, broken, { recursive: true });
  breakRules(broken);
  record(state, notesRepo, DEMO_CHECK);
  record(state, broken, BROKEN_CHECK);
  return { root, state };
}

async function routeChecks(ws: string, workspace: { readonly root: string; readonly state: string }): Promise<void> {
  const server = await startConsole({ CI_ROOT: workspace.root, CI_AGENT_SYNC_STATE: workspace.state });
  try {
    const { port } = server;
    const token = /<meta name="agent-atlas-token" content="([A-Za-z0-9_-]{43})" \/>/u.exec((await get(port, "/")).text)?.[1] ?? "";
    assert(token !== "", "the console page carries no token");

    // The dots are those of each repository's status.
    const repos = await get(port, "/api/console/repos");
    const withoutRoot = ({ root: _root, ...rest }: Record<string, unknown>): unknown => settled(rest);
    const dots = difference(withoutRoot(repos.body), withoutRoot(fixture("repos-dots")));
    assert(repos.status === 200 && dots === undefined, `repos-dots: ${dots}`);
    const inventory = await get(port, "/api/console/repos?dots=0");
    const withDots = repos.body.repos as Array<Record<string, unknown>>;
    const withoutDots = withDots.map(({ dot: _dot, dot_label: _label, ...row }) => row);
    const inventoryDifference = difference(inventory.body.repos, withoutDots);
    assert(inventory.status === 200 && inventoryDifference === undefined, `lightweight inventory: ${inventoryDifference}`);

    const status = await get(port, "/api/console/status?repo=demo-notes");
    assert(status.status === 200, `the status route answers ${status.status}: ${status.text.slice(0, 300)}`);
    same(status.body, "status-demo-notes");
    same((await get(port, "/api/console/status?repo=demo-broken")).body, "status-demo-broken");

    const setup = await get(port, "/api/console/setup?repo=demo-notes");
    const read = setup.body as SetupStatus;
    assert(setup.status === 200 && read.steps.map((step) => step.id).join() === "tools,agents,ci" && read.steps[1].detail === "24 skills to link for Claude Code, Codex and Cursor" && read.steps[2].state === "done" && read.label === `${read.done} of 3`, `the setup route answers ${setup.status}: ${setup.text.slice(0, 400)}`);
    const fresh = (await get(port, "/api/console/setup?repo=demo-notes&fresh=1")).body as SetupStatus;
    const kept = (await get(port, "/api/console/setup?repo=demo-notes")).body as SetupStatus;
    assert(fresh.probed_at !== read.probed_at && kept.probed_at === fresh.probed_at, `the tool probe is not kept until it is asked again: ${read.probed_at}, ${fresh.probed_at}, ${kept.probed_at}`);

    // Reads of this page only: status and setup need no token, replay does, as the simulator.
    const replayPath = `/api/console/replay?repo=demo-broken&spec=notes&property=alwaysBounded&seed=${SEED}`;
    const own: Record<string, string> = { "x-agent-atlas-token": token };
    const foreign: ReadonlyArray<Record<string, string>> = [{ host: `attacker.test:${port}` }, { origin: "http://attacker.test" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }];
    for (const path of ["/api/console/status?repo=demo-notes", "/api/console/setup?repo=demo-notes", replayPath]) {
      for (const headers of foreign) {
        const answer = await get(port, path, { ...own, ...headers });
        assert(answer.status === 403, `${path} answers ${answer.status} to ${JSON.stringify(headers)}`);
      }
    }
    const strangers: ReadonlyArray<Record<string, string>> = [{}, { "x-agent-atlas-token": `${token}x` }];
    for (const headers of strangers) assert((await get(port, replayPath, headers)).status === 403, "replay runs without the page's token");

    const refusals: ReadonlyArray<readonly [string, number, string?]> = [
      ["/api/console/status?repo=nope", 404, "Pick a repository from the workspace list"],
      ["/api/console/setup?repo=nope", 404, "Pick a repository from the workspace list"],
      ["/api/console/status?repo=a%20b", 404, "Pick a repository from the workspace list"],
      ["/api/console/status?repo=a%2Fb", 400],
      ["/api/console/status?repo=a%5Cb", 400],
      ["/api/console/status?repo=a%0Ab", 400],
      [`/api/console/status?repo=${"a".repeat(256)}`, 400],
      ["/api/console/setup?repo=%2Fetc", 400],
      ["/api/console/specs?repo=..%2Fdemo-notes", 404],
      ["/api/console/replay?repo=nope&spec=notes&property=alwaysBounded&seed=0x1", 404],
      ["/api/console/replay?repo=demo-broken&spec=nope&property=alwaysBounded&seed=0x1", 404],
      ["/api/console/replay?repo=demo-broken&spec=notes&property=sometimesFull&seed=0x1", 400],
      ["/api/console/replay?repo=demo-broken&spec=notes&property=alwaysBounded&seed=banana", 400],
    ];
    for (const [path, expected, message] of refusals) {
      const answer = await get(port, path, own);
      assert(answer.status === expected && answer.body?.status === "error" && typeof answer.body.message === "string" && (!message || answer.body.message === message), `${path} answers ${answer.status} ${answer.text.slice(0, 200)}`);
    }

    // Every folder the scan lists is read, whatever its name's spaces or script.
    for (const name of ["my notes", "ci-r\u00e9pertoire-\u65e5\u672c\u8a9e-\u00fcn\u00efcode-\u{1f9ea}"]) {
      mkdirSync(join(workspace.root, name, ".git"), { recursive: true });
      const listed = ((await get(port, "/api/console/repos")).body.repos as Array<{ id: string }>).map((repo) => repo.id);
      const answered = await get(port, `/api/console/status?repo=${encodeURIComponent(name)}`);
      assert(listed.includes(name) && answered.status === 200 && (answered.body as RepoStatus).repo.id === name, `the folder ${name} is listed (${listed.includes(name)}) but its status answers ${answered.status} ${answered.text.slice(0, 200)}`);
      const specs = await get(port, `/api/console/specs?repo=${encodeURIComponent(name)}`);
      assert(specs.status === 200, `the folder ${name} answers ${specs.status} to specs`);
    }

    // A repository whose registry cannot be read: 500, with no path of this machine.
    mkdirSync(join(workspace.root, "unreadable", ".git"), { recursive: true });
    mkdirSync(join(workspace.root, "unreadable", ".agent-configs", "specs.toml"), { recursive: true });
    const failed = await get(port, "/api/console/status?repo=unreadable");
    assert(failed.status === 500 && failed.body?.status === "error" && !failed.text.includes(ws) && !failed.text.includes(homedir()), `an unreadable registry answers ${failed.status} ${failed.text.slice(0, 300)}`);
    const listed = ((await get(port, "/api/console/repos")).body.repos as Array<{ id: string; dot: string }>).find((repo) => repo.id === "unreadable");
    assert(listed?.dot === "none", `a repository that cannot be read shows ${JSON.stringify(listed)}`);

    if (simulatorQuint()) {
      const replayed = await get(port, replayPath, own);
      assert(replayed.status === 200 && (replayed.body as ReplayPayload).reproduced, `the replay route answers ${replayed.status} ${replayed.text.slice(0, 300)}`);
    }
    await jsonChecks(port, workspace);
  } finally {
    server.stop();
  }
}

// ── the CLI's text ──────────────────────────────────────────────────────────────────

const NOTES_TEXT = `demo-notes  ~/devel/ci/demo-notes

  ✓ Write     1 spec, 6 rules
  ✓ Check     6 of 6 rules hold
  ● Sign off  9 changes waiting

  Rules     6 of 6 hold · 2 by definition
  Stories   2 of 2 tested
  Sign-off  9 changes waiting · Never signed off
  Notes     1 open on the prototype · 1 done

  Last check 4 min ago in the console: 4 passed · 1 warning · 5 skipped

Next: Review 9 changes
  Read each change, then sign off.
  agentctl review
`;

const BROKEN_TEXT = `demo-broken  ~/devel/ci/demo-broken

  ✓ Write     1 spec, 6 rules
  ✗ Check     2 problems
  ● Sign off  9 changes waiting

  Rules     4 of 6 hold · 2 broken · 2 by definition
  Stories   2 of 2 tested
  Sign-off  9 changes waiting · Never signed off
  Notes     1 open on the prototype · 1 done

  Problems
  ✗ The notebook never holds more than its limit
    spec/notes/index.md · Broke on a simulated run. Seed 0xfc1365de0dbd668d.
  ! Some run archives a note
    spec/notes/index.md · Not reached in 200 simulated runs of up to 10 steps.

  Last check 2 min ago in a terminal: 2 passed · 1 failed · 2 warnings · 5 skipped

Next: Fix 2 problems
  The notebook never holds more than its limit
  cd ~/devel/ci/demo-broken && agentctl spec check
`;

const EMPTY_TEXT = `empty-app  ~/devel/ci/empty-app

  ○ Write     No specs yet
  ○ Check     Not checked yet
  ○ Sign off  Nothing to sign off yet

  Rules     No rules yet
  Stories   No stories yet
  Sign-off  Nothing to sign off
  Notes     No prototypes

  Not checked yet

Next: Write a spec
  A spec holds the stories and rules the check tests.
  agentctl spec new --name <area> --apply
`;

const SETUP_TEXT = `Setup for demo-notes: 2 of 3 done

  ✓ Install the verification tools            this machine
    Node 22.22.3, Quint 0.34.0, Dafny 4.11.0, Bombadil 0.8.0
  ○ Connect your agents (optional)            this repository
    24 skills to link for Claude Code, Codex and Cursor
    agentctl skills link --repo . --apply
  ✓ Add the CI check (optional)               this repository
    The spec check workflow is up to date.

Nothing here writes. Run a step's command to do it.
`;

function textChecks(): void {
  const equal = (actual: string, expected: string, name: string): void => {
    const lines = actual.split("\n");
    const at = expected.split("\n").findIndex((line, index) => line !== lines[index]);
    assert(actual === expected, `${name}: line ${at + 1} is ${JSON.stringify(lines[at])}\n${actual}`);
  };
  const after = (status: RepoStatus, minutes: number): Date => new Date(Date.parse(status.check.last!.at) + minutes * 60_000);
  const notesStatus = fixture<RepoStatus>("status-demo-notes");
  const inConsole: RepoStatus = { ...notesStatus, check: { ...notesStatus.check, last: { ...notesStatus.check.last!, source: "console" } } };
  equal(statusText(inConsole, { here: true, now: after(inConsole, 4) }), NOTES_TEXT, "demo-notes");
  // The sample in the docs runs the command from this checkout, so its next command goes there first.
  const guide = readFileSync(join(ROOT, "docs", "verification.md"), "utf8").replace(/\r\n/gu, "\n");
  const sample = /```sh\n\.\/bin\/agentctl status --repo \.\.\/demo-notes\n```\n\n```text\n([\s\S]*?)```/u.exec(guide)?.[1] ?? "";
  equal(statusText(inConsole, { here: false, now: after(inConsole, 4) }), sample, "the sample in docs/verification.md");
  const brokenStatus = fixture<RepoStatus>("status-demo-broken");
  equal(statusText(brokenStatus, { here: false, now: after(brokenStatus, 2) }), BROKEN_TEXT, "demo-broken");
  equal(statusText(fixture<RepoStatus>("status-no-specs"), { here: true }), EMPTY_TEXT, "a folder with no specs");
  equal(setupText(fixture<SetupStatus>("setup-demo-notes"), { here: true }), SETUP_TEXT, "setup");

  const line = (name: string): string => statusText(fixture<RepoStatus>(name), { here: true }).split("\n").find((text) => /^ {2}(?:Last check|Checking|Not checked|The last check)/u.test(text)) ?? "";
  assert(line("status-running") === "  Checking now, started just now in a terminal", `a running check prints ${line("status-running")}`);
  assert(line("status-stale") === "  Last check 13 min ago in a terminal: 4 passed · 1 warning · 5 skipped (the specs changed since)", `a stale check prints ${line("status-stale")}`);
  const stopped = statusText({ ...notesStatus, check: { ...notesStatus.check, state: "stopped", stale: true } }, { here: true });
  assert(stopped.includes("5 skipped (a newer check stopped)"), "a stopped check is not said so");
  assert(statusText({ ...fixture<RepoStatus>("status-never-checked"), check: { state: "stopped", stale: false } }, { here: true }).includes("  The last check stopped before it finished\n"), "a run that only stopped is not said so");
  const away = setupText(fixture<SetupStatus>("setup-demo-notes"), { here: false });
  assert(away.includes("    cd ~/devel/ci/demo-notes && agentctl skills link --repo . --apply\n"), "a setup command run elsewhere names no folder");
  const many: RepoStatus = { ...brokenStatus, problems: Array.from({ length: 8 }, (_, index) => ({ ...brokenStatus.problems[0], id: `p${index}`, title: `Problem\u001b[2J ${index}` })) };
  const capped = statusText(many, { here: true });
  assert(capped.includes("  and 3 more: agentctl status --json\n") && !capped.includes("\u001b"), "the problem list is not capped, or text from the repository reaches the terminal as it is");
  assert(statusText(brokenStatus, { here: true, colour: true }).includes("\u001b[31m✗\u001b[0m"), "colour does not colour");
  const spaced: RepoStatus = { ...brokenStatus, repo: { id: "x", name: "my app", display: "~/devel/ci/my app" } };
  assert(statusText(spaced, { here: false }).includes(`  cd "$HOME"/'devel/ci/my app' && agentctl spec check\n`), "a folder with a space is not quoted for the shell");
}

// ── the CLI ─────────────────────────────────────────────────────────────────────────

type Ran = { readonly code: number | null; readonly out: string; readonly err: string };

/** A command run as a person runs it, from `cwd`. */
function ran(command: string, args: ReadonlyArray<string>, cwd: string, env: Record<string, string>): Ran {
  const done = spawnSync(command, args, { cwd, env: { ...process.env, ...env }, encoding: "utf8", timeout: 60_000 });
  return { code: done.status, out: done.stdout ?? "", err: done.stderr ?? "" };
}

/** `agentctl`, as bin/agentctl starts it. */
const agentctl = (args: ReadonlyArray<string>, cwd: string, env: Record<string, string>): Ran => ran(process.execPath, [...STRIP, join(ROOT, "src", "cli.ts"), "agentctl", ...args], cwd, env);

/** `agent-sync`, as the npm package starts it. */
const agentSync = (args: ReadonlyArray<string>, cwd: string, env: Record<string, string>): Ran => ran(process.execPath, [...STRIP, join(ROOT, "src", "agent-sync-bin.ts"), ...args], cwd, env);

const consoleEnv = (workspace: { readonly root: string; readonly state: string }): Record<string, string> => ({ CI_ROOT: workspace.root, CI_AGENT_SYNC_STATE: workspace.state });

/** `--json` prints what the route answers, indented by 2. */
async function jsonChecks(port: number, workspace: { readonly root: string; readonly state: string }): Promise<void> {
  const unstamped = ({ generated_at: _generated, probed_at: _probed, ...rest }: Record<string, unknown>): unknown => rest;
  for (const [command, repo] of [["status", "demo-notes"], ["status", "demo-broken"], ["setup", "demo-notes"]] as const) {
    const printed = agentctl([command, "--repo", join(workspace.root, repo), "--json"], workspace.root, consoleEnv(workspace));
    assert(printed.code === 0, `agentctl ${command} --json exits ${printed.code}: ${printed.err}`);
    const value = JSON.parse(printed.out) as Record<string, unknown>;
    assert(printed.out === `${JSON.stringify(value, null, 2)}\n`, `agentctl ${command} --json is not indented by 2 with a final newline`);
    const served = (await get(port, `/api/console/${command}?repo=${repo}`)).body as Record<string, unknown>;
    const found = difference(unstamped(value), unstamped(served));
    assert(found === undefined, `agentctl ${command} --json and the route differ for ${repo}: ${found}`);
  }
}

const USAGE = `Usage:
  agentctl change [--repo DIR] [--github] [--json] worktree, pull request and checks
  agentctl status [--repo DIR] [--json]           where the repository stands, and the next step
  agentctl setup [--repo DIR] [--json]            the setup checklist (read-only)
  agentctl review [--repo DIR] [--only IDS] [--json]
  agentctl accept [--repo DIR] [--only IDS] [--apply] [--unproved UNIT=REASON] [--json]
  agentctl open [--bind ADDRESS] [--port PORT]    the console in a browser
`;

/** The verbs, their exit codes, `agent-sync` and sign-off from the CLI. */
function cliChecks(ws: string, workspace: { readonly root: string; readonly state: string }): string[] {
  const env = consoleEnv(workspace);
  const notesRepo = join(workspace.root, "demo-notes");

  const known = cliCommands(readFileSync(join(ROOT, "src", "cli.ts"), "utf8"));
  const unknown = ["change", "status", "setup", "review", "accept", "open"].filter((command) => !known.has(command));
  assert(unknown.length === 0, `the docs check does not know ${unknown.join(", ")}`);

  const bare = agentctl([], notesRepo, env);
  assert(bare.code === 0 && bare.out.includes(USAGE), `agentctl without arguments exits ${bare.code} and prints ${bare.out.slice(0, 600)}`);

  // agent-sync alone shows where this folder stands; with arguments it is agentctl.
  const shows = (what: string, result: Ran): void => assert(result.code === 0 && result.out.startsWith("demo-notes  ") && result.out.includes("\nNext: Review 9 changes\n"), `${what} exits ${result.code}: ${result.out}${result.err}`);
  shows("agent-sync", agentSync([], notesRepo, env));
  shows("agentctl status", agentctl(["status"], notesRepo, env));
  assert(agentSync(["help"], notesRepo, env).out.includes(USAGE), "agent-sync help does not print the usage");
  const bins = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { bin: Record<string, string> }).bin;
  assert(bins["agent-sync"] === "dist/agent-sync-bin.js" && bins.agentctl === "dist/cli.js" && bins["agent-atlas"] === "dist/atlas-bin.js", `package.json bins are ${JSON.stringify(bins)}`);

  // A symbolic link beside a checkout, listed first, does not give it the link's name.
  if (process.platform !== "win32") {
    const root = join(ws, "linked");
    mkdirSync(join(root, "r-params", ".git"), { recursive: true });
    symlinkSync("r-params", join(root, "a-link"));
    const linked = { CI_ROOT: root, CI_AGENT_SYNC_STATE: join(ws, "state", "linked") };
    const named = (args: ReadonlyArray<string>, cwd: string): string => (JSON.parse(agentctl(["status", ...args, "--json"], cwd, linked).out) as RepoStatus).repo.id;
    const inside = named([], join(root, "r-params"));
    const asked = named(["--repo", join(root, "r-params")], ws);
    const link = named(["--repo", join(root, "a-link")], ws);
    assert(inside === "r-params" && asked === "r-params" && link === "a-link", `a checkout with a sibling link is named ${inside}, ${asked} and, through the link, ${link}`);
  }

  // Exit codes: 0 whatever the state is, 1 without the folder, 2 for a bad argument.
  assert(agentctl(["status", "--repo", join(workspace.root, "demo-broken")], ws, env).code === 0, "a failing repository does not exit 0");
  for (const folder of [join(ws, "nowhere"), join(notesRepo, FILE)]) {
    const missing = agentctl(["status", "--repo", folder], ws, env);
    assert(missing.code === 1 && missing.err === `agentctl status: no such folder: ${folder}\n` && missing.out === "", `status of ${folder} exits ${missing.code}: ${missing.out}${missing.err}`);
  }
  for (const [command, ...args] of [["status", "--bogus"], ["status", "--repo"], ["setup", "extra"], ["setup", "--only", "tools"]]) {
    const refused = agentctl([command, ...args], notesRepo, env);
    assert(refused.code === 2 && refused.err === `Usage: agentctl ${command} [--repo DIR] [--json]\n`, `agentctl ${command} ${args.join(" ")} exits ${refused.code}: ${refused.err}`);
  }

  // open starts the loopback console and asks to open it; the loopback rule holds.
  const exposed = agentctl(["open", "--bind", "0.0.0.0", "--port", "0"], ws, env);
  assert(exposed.code === 2 && exposed.err.includes("Refusing non-loopback bind"), `agentctl open binds beyond loopback: ${exposed.code} ${exposed.out}${exposed.err}`);

  // A repository with only a //@ contract is reviewed and signed off, as in the console.
  const contracts = storeShaped(join(ws, "cli", "store"));
  const lock = join(contracts, "spec", "lock.json");
  const cliEnv = { CI_ROOT: join(ws, "cli"), CI_AGENT_SYNC_STATE: join(ws, "state", "cli") };
  const sign = (...args: string[]): Ran => agentctl([...args, "--repo", contracts], ws, cliEnv);
  const reviewed = sign("review");
  assert(reviewed.code === 0 && reviewed.out.includes("review.lock.contract-changed: contract src/size.ts is new"), `review of a contract-only repository: ${reviewed.code} ${reviewed.out}${reviewed.err}`);
  const planned = sign("accept");
  assert(planned.code === 0 && planned.out.includes("would record the repository's contracts and removals into spec/lock.json (1 pending item(s)); pass --apply to write; not passed in this run: skipped model, ") && !existsSync(lock), `accept without --apply: ${planned.code} ${planned.out}${planned.err}`);
  const accepted = sign("accept", "--apply");
  assert(accepted.code === 0 && accepted.out.includes("for the repository's contracts and removals; not passed in this run: skipped model, ") && existsSync(lock), `accept --apply: ${accepted.code} ${accepted.out}${accepted.err}`);
  assert(sign("review").out.includes("spec/lock.json matches all literate specs and contracts"), "the signed contract still waits");
  write(join(contracts, "src", "size.ts"), CONTRACT.slice(CONTRACT.indexOf("export")));
  assert(sign("review").out.includes("review.lock.removed: contract src/size.ts removed"), "a removed contract is not reported");
  const removal = sign("accept", "--apply");
  assert(removal.code === 0 && sign("review").out.includes("spec/lock.json matches"), `a removed contract is not signed off: ${removal.code} ${removal.out}${removal.err}`);

  // A repository with frontmatter specs still names the spec to accept.
  const framed = join(ws, "cli", "framed");
  write(join(framed, "spec", "later.md"), "---\nid: later\ntitle: Later\nkind: protocol\nstatus: planned\n---\n## Stories\n- **S1** Some day.\n");
  write(join(framed, "src", "size.ts"), CONTRACT);
  const unnamed = agentctl(["accept", "--repo", framed, "--apply"], ws, cliEnv);
  assert(unnamed.code === 1 && unnamed.out.includes("name the spec to accept with --only ID") && !existsSync(join(framed, "spec", "lock.json")), `accept without --only on frontmatter specs: ${unnamed.code} ${unnamed.out}${unnamed.err}`);

  // The checkout's own bin/agent-sync, and the store behind both.
  if (process.platform === "win32" || !commandPath("zsh")) return ["bin/agent-sync and `agent-sync store` (they need zsh)"];
  const onPath = { ...env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}` };
  shows("bin/agent-sync", ran(join(ROOT, "bin", "agent-sync"), [], notesRepo, onPath));
  for (const [what, result] of [["agent-sync", agentSync(["store", "list"], notesRepo, env)], ["bin/agent-sync", ran(join(ROOT, "bin", "agent-sync"), ["store", "list"], notesRepo, onPath)]] as const) {
    assert(result.out.includes("agent-store — local agent config and credential helper") && !result.out.includes("agentctl status"), `${what} store list does not reach the store: ${result.code} ${result.out}${result.err}`);
  }
  return [];
}

/** `agentctl open` hands the console's address to the system's opener, here a stand-in. */
async function openChecks(ws: string, workspace: { readonly root: string; readonly state: string }): Promise<string[]> {
  if (process.platform === "win32") return ["`agentctl open` against a stand-in browser opener (Windows opens through cmd.exe)"];
  const bin = join(ws, "opener");
  const opened = join(ws, "opened.txt");
  for (const name of ["open", "xdg-open"]) {
    write(join(bin, name), `#!/bin/sh\nprintf '%s' "$1" > '${opened}'\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const server = await startConsole({ ...consoleEnv(workspace), PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` }, ["agentctl", "open", "--port", "0"]);
  try {
    const wanted = `http://127.0.0.1:${server.port}/`;
    const read = (): string => (existsSync(opened) ? readFileSync(opened, "utf8") : "");
    for (let waited = 0; waited < 10_000 && read() !== wanted; waited += 50) await delay(50);
    assert(read() === wanted, `agentctl open asked to open ${JSON.stringify(read())}, not ${wanted}`);
  } finally {
    server.stop();
  }
  return [];
}

// ── since the check ─────────────────────────────────────────────────────────────────

const IMPORTER = `# Limits

## Story: Share the limit

> As a writer, I want one limit.

### The limit is the notes limit

\`\`\`quint
import notes.* from "../notes/index"
pure val limit: int = MAX_NOTES
\`\`\`
`;

const added = (heading: string, quint: string): string => `\n### ${heading}\n\n\`\`\`quint\n${quint}\n\`\`\`\n`;

/** A rule the last check did not judge as it now reads never holds. */
function unjudgedChecks(ws: string): string[] {
  const home = join(ws, "since");
  const state = join(ws, "state", "since");
  const base = demoNotes(join(home, "base", "demo-notes"));
  let copies = 0;
  /** The status after `change`, of a copy of the demo checked as it stood before. */
  const after = (change: (repo: string) => void, prepare: (repo: string) => void = () => {}, check: Recorded = DEMO_CHECK): RepoStatus => {
    const repo = join(home, `copy-${(copies += 1)}`, "demo-notes");
    cpSync(base, repo, { recursive: true });
    prepare(repo);
    record(state, repo, { ...check, extra: { ...check.extra, modules: judgedDigests(loadLiterateSpecs(repo).specs) } });
    change(repo);
    return repoStatus(repo, ref("demo-notes"), { stateDir: state, now: NOW });
  };
  const rulesOf = (status: RepoStatus, file: string): ReadonlyArray<RuleStatus> => status.specs.find((spec) => spec.file === file)?.rule_status ?? [];
  const reads = (rules: ReadonlyArray<RuleStatus>, why: string): boolean => rules.length > 0 && rules.every((rule) => rule.outcome === "unchecked" && (rule.why === why || rule.why === "The check does not run this kind of rule yet."));

  const prose = after((repo) => edit(join(repo, FILE), "## Story: Archive what is done", "A note about notes.\n\n## Story: Archive what is done"));
  assert(prose.check.stale && prose.counts.rules.hold === 6, `words alone changed the outcomes: ${prose.counts.rules.label}`);

  const more = after((repo) => writeFileSync(join(repo, FILE), added("Nothing to fix", "pure def alwaysImpossible(s: State): bool = false"), { flag: "a" }));
  assert(more.counts.rules.hold === 0 && more.counts.rules.total === 7 && reads(rulesOf(more, FILE), "Changed since the last check."), `a rule added after the check reads ${JSON.stringify(rulesOf(more, FILE).at(-1))}`);

  const typed = after((repo) => writeFileSync(join(repo, FILE), added("A total", `pure val total: int = "not a number"`), { flag: "a" }));
  const total = rulesOf(typed, FILE).find((rule) => rule.heading === "A total");
  assert(total?.outcome === "unchecked" && total.why === "Changed since the last check.", `an ill-typed definition added after the check reads ${JSON.stringify(total)}`);

  const edited = after((repo) => edit(join(repo, FILE), "pure def alwaysBounded(s: State): bool = s.notes.length() <= MAX_NOTES", "pure def alwaysBounded(s: State): bool = s.notes.length() <= 99"));
  assert(edited.counts.rules.hold === 0 && reads(rulesOf(edited, FILE), "Changed since the last check."), `an edited rule reads ${edited.counts.rules.label}`);

  const created = after((repo) => write(join(repo, "spec", "tags", "index.md"), IMPORTER.replace("import notes.* from \"../notes/index\"\npure val limit: int = MAX_NOTES", "pure val limit: int = 3")));
  assert(created.counts.rules.hold === 6 && reads(rulesOf(created, "spec/tags/index.md"), "Not checked yet."), `a spec created after the check reads ${created.counts.rules.label}`);

  const renamed = after((repo) => renameSync(join(repo, "spec", "notes"), join(repo, "spec", "memo")));
  assert(renamed.counts.rules.hold === 0 && reads(rulesOf(renamed, "spec/memo/index.md"), "Not checked yet."), `a renamed spec reads ${renamed.counts.rules.label}`);

  const imported = after(
    (repo) => edit(join(repo, FILE), "pure val MAX_NOTES: int = 3", "pure val MAX_NOTES: int = 4"),
    (repo) => write(join(repo, "spec", "limits", "index.md"), IMPORTER),
  );
  assert(reads(rulesOf(imported, "spec/limits/index.md"), "Changed since the last check."), `a spec whose import changed reads ${JSON.stringify(rulesOf(imported, "spec/limits/index.md"))}`);

  // A recorded failure stands as a stale problem; the rest of the changed spec is unchecked.
  const broken = after((repo) => writeFileSync(join(repo, FILE), added("Words and more", "pure val more: int = 1"), { flag: "a" }), breakRules, BROKEN_CHECK);
  const bounded = broken.problems.find((problem) => problem.kind === "rule");
  assert(bounded?.stale && bounded.seed === SEED && broken.counts.rules.hold === 0, `a recorded failure of a changed spec reads ${JSON.stringify(bounded)} with ${broken.counts.rules.label}`);

  // Digests dropped to fit the line never turn back into holds.
  const full = demoNotes(join(home, "full", "demo-notes"));
  const fakes = Object.fromEntries(Array.from({ length: 2_000 }, (_, index) => [`spec/area-${index}/index.md`, "0123456789abcdef"]));
  const fitted = fitRecord({ v: 1, type: "check.finished", run: "FullRun00000", pid: process.pid, repo: full, source: "cli", at: "2026-12-03T21:00:00.000Z", status: "ok", stages: [...STAGES_OK], rules: [], typechecked: true, fingerprint: specFingerprint(full), modules: { ...fakes, ...judgedDigests(loadLiterateSpecs(full).specs) } });
  assert(fitted.modules && !Object.hasOwn(fitted.modules, FILE) && appendRun(fitted, { dir: state }), "the long record did not drop digests to fit");
  edit(join(full, FILE), "pure val MAX_NOTES: int = 3", "pure val MAX_NOTES: int = 4");
  assert(repoStatus(full, ref("demo-notes"), { stateDir: state, now: NOW }).counts.rules.hold === 0, "a digest dropped to fit reads as holding");

  if (process.platform === "win32") return ["the check of what a terminal run judged needs a shell script, so it did not run on Windows"];
  const real = demoNotes(join(home, "real", "demo-notes"));
  const fake = join(real, "node_modules", ".bin", "quint");
  write(fake, FAKE_QUINT);
  chmodSync(fake, 0o755);
  rmSync(join(real, ".agent-configs"), { recursive: true });
  const env = { CI_AGENT_SYNC_STATE: join(ws, "state", "since-real"), CI_ROOT: join(home, "real") };
  const checked = agentctl(["spec", "check"], real, env);
  edit(join(real, FILE), "pure val MAX_NOTES: int = 3", "pure val MAX_NOTES: int = 4");
  const status = repoStatus(real, ref("demo-notes"), { stateDir: env.CI_AGENT_SYNC_STATE });
  // The stand-in Quint breaks one invariant and misses one witness: those stand.
  const unfailed = rulesOf(status, FILE).filter((rule) => rule.outcome !== "broken" && rule.outcome !== "unreached");
  assert(unfailed.length === 4 && reads(unfailed, "Changed since the last check."), `after a terminal check and an edit the rules read ${JSON.stringify(unfailed)}: ${checked.out.slice(-600)}${checked.err}`);
  return [];
}

// ── filtered checks ─────────────────────────────────────────────────────────────────

/** Two required entries; `notes` fails while FAILME is set. */
const FLAKY_REGISTRY = `version = 1
repo = "flaky"

[[spec]]
id = "notes"
title = "Notes pass their test"
kind = "data-contract"
tool = "other"
notes = "A script stands in for a test."
status = "checked"
gate = "required"
artefacts = ["src/notes.ts"]
requires = ["node"]
check = ["node", "-e", "process.exit(process.env.FAILME ? 1 : 0)"]

[[spec]]
id = "other"
title = "The other check passes"
kind = "data-contract"
tool = "other"
notes = "A script stands in for a test."
status = "checked"
gate = "required"
artefacts = ["src/notes.ts"]
requires = ["node"]
check = ["node", "-e", "0"]
`;

/** A stand-in Quint that holds every invariant and reaches every witness. */
const GREEN_QUINT = `#!/bin/sh
case "$1" in
  --version) echo 0.34.0 ;;
  typecheck) ;;
  run)
    counting=
    for arg in "$@"; do
      [ -n "$counting" ] && printf '%s was observed in 200 trace(s) out of 200 explored\\n' "$arg"
      [ "$arg" = --witnesses ] && counting=1
    done
    case "$*" in
      *sometimes*) printf '%s\\n' '[violation] Found an issue (5ms).' 'Use --seed=0x2a --backend=rust to reproduce.'; exit 1 ;;
      *) printf '%s\\n' '[ok] No violation found (5ms).' 'Trace length statistics: max=11, min=11, average=11.00' 'Use --seed=0x1f --backend=rust to reproduce.' ;;
    esac ;;
esac
`;

/** A check of part of the registry says how what it ran stands, until a whole one runs again. */
function filteredChecks(ws: string): string[] {
  const home = join(ws, "filtered");
  const check = (repo: string, dir: string, args: ReadonlyArray<string>, fail = false): Ran => agentctl(["spec", "check", ...args], repo, { CI_ROOT: home, CI_AGENT_SYNC_STATE: dir, FAILME: fail ? "1" : "" });
  const exits = (result: Ran, code: number): void => assert(result.code === code, `a check exited ${result.code}: ${result.out.slice(-800)}${result.err}`);
  const failures = (status: RepoStatus): string[] => status.problems.filter((problem) => problem.kind === "test").map((problem) => problem.id);
  const line = (status: RepoStatus, id: string): string | undefined => status.check.tests?.lines.find((item) => item.id === id)?.status;
  const failed = JSON.stringify(["test:spec.notes"]);

  // A repository without literate specs.
  const repo = storeShaped(join(home, "flaky"));
  write(join(repo, ".agent-configs", "specs.toml"), FLAKY_REGISTRY);
  write(join(repo, "src", "notes.ts"), "export const notes = [];\n");
  const log = join(ws, "state", "filtered");
  const read = (): RepoStatus => repoStatus(repo, ref("flaky"), { stateDir: log });

  exits(check(repo, log, ["--only", "notes"], true), 1);
  const alone = read();
  assert(alone.state === "failing" && alone.next.label === "Fix 1 problem" && alone.check.state === "done" && !alone.check.last && line(alone, "spec.notes") === "error", `a failing --only before any whole check reads ${alone.state}/${alone.check.state}: ${JSON.stringify(alone.next)}`);
  exits(check(repo, log, ["--only", "other"]), 0);
  assert(JSON.stringify(failures(read())) === failed, "a passing --only of another entry cleared the failure");
  exits(check(repo, log, ["--only", "notes"]), 0);
  assert(failures(read()).length === 0, "a passing --only did not clear the failure");

  exits(check(repo, log, []), 0);
  const whole = read();
  exits(check(repo, log, ["--tool", "other"], true), 1);
  const after = read();
  assert(after.state === "failing" && JSON.stringify(failures(after)) === failed && after.check.last?.run === whole.check.last?.run && after.check.last?.summary === "2 passed" && line(after, "spec.notes") === "error" && line(after, "spec.other") === "ok", `a failing --tool after a whole check reads ${after.state}: ${JSON.stringify(after.check)}`);
  exits(check(repo, log, ["--only", "nope"]), 1);
  assert(JSON.stringify(failures(read())) === failed && read().check.state === "done", "a mistyped --only changed what stands");
  exits(check(repo, log, ["--only", "notes"]), 0);
  exits(check(repo, log, ["--only", "nope"]), 1);
  const mistyped = read();
  assert(mistyped.problems.length === 0 && mistyped.state !== "failing" && mistyped.check.state === "done" && line(mistyped, "spec.notes") === "ok", `a mistyped --only reads ${mistyped.state}/${mistyped.check.state}: ${JSON.stringify(mistyped.problems)}`);

  // A failed terminal check from before results were kept finished: it says it failed.
  const old = join(ws, "state", "filtered-old");
  record(old, repo, { run: "Old0Fail0000", at: "2026-12-03T21:00:00.000Z", status: "error", stages: [], extra: { fingerprint: undefined } });
  const before = repoStatus(repo, ref("flaky"), { stateDir: old, now: NOW });
  assert(before.check.state === "done" && before.state === "never-checked" && before.next.detail === "The last check failed without saying why." && before.check.last?.summary === "A check failed", `a failed run with no results reads ${before.state}/${before.check.state}: ${before.check.last?.summary}`);

  if (process.platform === "win32") return ["filtered checks of literate specs need a shell script, so they did not run on Windows"];
  const literate = demoNotes(join(home, "literate", "demo-notes"));
  write(join(literate, ".agent-configs", "specs.toml"), FLAKY_REGISTRY);
  const fake = join(literate, "node_modules", ".bin", "quint");
  write(fake, GREEN_QUINT);
  chmodSync(fake, 0o755);
  const specs = join(ws, "state", "filtered-literate");
  const now = (): RepoStatus => repoStatus(literate, ref("demo-notes"), { stateDir: specs });

  exits(check(literate, specs, []), 0);
  assert(failures(now()).length === 0, "the literate repository's whole check reads as failing");
  exits(check(literate, specs, ["--only", "notes"], true), 1);
  const broken = now();
  assert(broken.state === "failing" && broken.next.detail === "spec.notes failed" && JSON.stringify(failures(broken)) === failed && broken.check.last?.status === "error" && line(broken, "spec.notes") === "error" && line(broken, "spec.other") === "ok", `a failing --only of a literate repository reads ${broken.state}: ${JSON.stringify(broken.check)}`);
  // The console runs no registry entry: its check keeps the terminal's failure.
  beginRun(literate, { source: "console", dir: specs }).finish({ status: "ok", stages: [...STAGES_OK], typechecked: true, fingerprint: specFingerprint(literate), modules: judgedDigests(loadLiterateSpecs(literate).specs) });
  const consoled = now();
  assert(consoled.check.last?.source === "console" && consoled.state === "failing" && JSON.stringify(failures(consoled)) === failed, `a console check after a failing --only reads ${consoled.state}`);
  exits(check(literate, specs, ["--only", "nope"]), 1);
  const typo = now();
  assert(JSON.stringify(failures(typo)) === failed && typo.check.last?.summary.endsWith(" · the command failed"), `a mistyped --only after a failure reads ${typo.check.last?.summary}`);
  exits(check(literate, specs, ["--only", "notes"]), 0);
  assert(failures(now()).length === 0, "a passing --only did not clear a literate repository's failure");
  exits(check(literate, specs, ["--changed-from", "no-such-ref"]), 1);
  const refused = now();
  assert(failures(refused).length === 0 && refused.state !== "failing" && refused.check.state === "done" && refused.check.last?.summary.endsWith(" · the command failed"), `a check from a ref git does not know reads ${refused.state}: ${refused.check.last?.summary}`);

  // A failed check from before results were kept never reads as passed.
  const unkept = join(ws, "state", "filtered-unkept");
  record(unkept, literate, { run: "Old0Fail0001", at: "2026-12-03T21:00:00.000Z", status: "error", extra: { modules: judgedDigests(loadLiterateSpecs(literate).specs) } });
  const seen = repoStatus(literate, ref("demo-notes"), { stateDir: unkept, now: NOW });
  assert(seen.state === "never-checked" && seen.check.last?.summary === "4 passed · 1 warning · 5 skipped · a check failed", `a failed literate run with no results reads ${seen.state}: ${seen.check.last?.summary}`);
  return [];
}

// ── advisory entries ────────────────────────────────────────────────────────────────

/** FLAKY_REGISTRY with advisory gates: `notes` fails while FAILME is set, and the check still exits 0. */
const ADVISORY_REGISTRY = FLAKY_REGISTRY.replaceAll('gate = "required"', 'gate = "advisory"').replace('repo = "flaky"', 'repo = "advisory"');

/** An advisory entry that fails or does not run never fails the check, and never reads as passed. */
function advisoryChecks(ws: string): string[] {
  const home = join(ws, "advisory");
  const repo = storeShaped(join(home, "advisory"));
  write(join(repo, ".agent-configs", "specs.toml"), ADVISORY_REGISTRY);
  write(join(repo, "src", "notes.ts"), "export const notes = [];\n");
  const log = join(ws, "state", "advisory");
  const check = (fail: boolean, json = false): Ran => agentctl(["spec", "check", ...(json ? ["--json"] : [])], repo, { CI_ROOT: home, CI_AGENT_SYNC_STATE: log, FAILME: fail ? "1" : "" });
  const read = (): RepoStatus => repoStatus(repo, ref("advisory"), { stateDir: log });

  const failing = check(true);
  assert(failing.code === 0, `an advisory entry that failed failed the check: exit ${failing.code} ${failing.out.slice(-600)}${failing.err}`);
  assert(/^next: spec\.notes: failed with exit 1\. Its gate is advisory, so the check does not fail, but the entry has not passed/mu.test(failing.out), `the check did not name the advisory entry that failed: ${failing.out.slice(-600)}`);
  const status = read();
  const problem = status.problems.find((item) => item.id === "test:spec.notes");
  assert(status.state === "failing" && status.next.label === "Fix 1 problem" && status.next.detail === "spec.notes failed (advisory)", `a failed advisory entry reads ${status.state}: ${JSON.stringify(status.next)}`);
  assert(problem?.kind === "test" && problem.fix.startsWith("Its gate is advisory, so it does not fail the check or CI, and it has not passed."), `the advisory problem says ${JSON.stringify(problem)}`);
  assert(status.check.last?.summary === "1 passed · 1 not passed (advisory)", `the run sums up as ${status.check.last?.summary}`);
  const lines = status.check.tests?.lines ?? [];
  assert(lines.find((line) => line.id === "spec.notes")?.gate === "advisory" && lines.find((line) => line.id === "spec.other")?.status === "ok", `the registry lines lost their gates: ${JSON.stringify(lines)}`);
  const run = readRuns(runLogPath(log)).at(-1);
  const payload = run ? (eventPayload(run, () => "advisory") as Record<string, unknown> | null) : null;
  assert(payload?.status === "ok" && payload.advisory_failed === 1, `the live event of a run with a failed advisory entry is ${JSON.stringify(payload)}`);

  const json = JSON.parse(check(true, true).out);
  assert(typeof json.next?.action === "string" && json.next.action.startsWith("spec.notes: failed with exit 1."), `the JSON report has no next step for the advisory entry: ${JSON.stringify(json.next)}`);

  const passing = check(false);
  const cleared = read();
  assert(passing.code === 0 && !/^next:/mu.test(passing.out) && cleared.problems.length === 0 && cleared.state !== "failing", `a passing advisory entry still reads ${cleared.state}: ${JSON.stringify(cleared.problems)}`);
  const quiet = readRuns(runLogPath(log)).at(-1);
  assert(quiet && !("advisory_failed" in (eventPayload(quiet, () => "advisory") ?? {})), "a run whose entries all passed counts advisory failures");

  // An entry that did not run, as one whose toolchain is missing, says so.
  const unrun = join(ws, "state", "advisory-unrun");
  record(unrun, repo, { run: "Unrun0000001", at: "2026-12-03T21:00:00.000Z", stages: [], extra: { checks: [{ id: "spec.notes", status: "warn", detail: "not run: missing toolchain node (not found)", command: "node -e 0", gate: "advisory" }] } });
  const missing = repoStatus(repo, ref("advisory"), { stateDir: unrun, now: NOW });
  assert(missing.problems[0]?.title === "spec.notes did not run (advisory)" && missing.state === "failing", `an advisory entry that did not run reads ${JSON.stringify(missing.problems)}`);

  // A run log line too long to keep every detail keeps those of the entries that did not pass.
  const many: RunCheck[] = [...Array.from({ length: 400 }, (_, index) => ({ id: `spec.ok${index}`, status: "ok", detail: "passed in 5 ms ".repeat(10), command: "npm test", gate: "advisory" })), { id: "spec.late", status: "warn", detail: "failed with exit 2", command: "npm test", gate: "advisory" }];
  const full = join(ws, "state", "advisory-full");
  beginRun(repo, { source: "cli", dir: full }).finish({ status: "ok", checks: many });
  const kept = readRuns(runLogPath(full)).at(-1)?.checks ?? [];
  assert(kept[0]?.id === "spec.late" && kept[0].detail === "failed with exit 2" && kept[0].gate === "advisory" && kept.some((item) => item.status === "ok" && item.detail === ""), `a full record did not keep the advisory failure first with its words: ${JSON.stringify(kept.slice(0, 2))}`);
  return [];
}

// ── frontmatter specs ───────────────────────────────────────────────────────────────

/** A frontmatter spec nobody accepted, or changed since its acceptance, fails the frozen check CI runs. */
function frozenAcceptanceChecks(ws: string): string[] {
  const home = join(ws, "frozen-acceptance");
  const repo = join(home, "kit");
  cpSync(KIT, repo, { recursive: true });
  mkdirSync(join(repo, ".git"), { recursive: true });
  // One spec, with no step rule and no proof: its check needs Quint alone, so no Java is probed.
  rmSync(join(repo, "spec", "door.md"));
  rmSync(join(repo, "spec", "door.qnt"));
  edit(join(repo, "spec", "jobs.md"), "- **step** `doneOnlyByFinishOrReset`: Each step only adds to the finished set or only removes from it.\n", "");
  edit(join(repo, "spec", "jobs.md"), "\n---\n", `\ncheck: [${JSON.stringify(process.execPath)}, -e, "process.exit(0)"]\n---\n`);
  const env = { CI_ROOT: home, CI_AGENT_SYNC_STATE: join(ws, "state", "frozen-acceptance") };
  const run = (...args: string[]): Ran => agentctl(args, repo, env);
  const lines = (done: Ran): Check[] => JSON.parse(done.out).checks;
  const acceptance = (done: Ran): Check | undefined => lines(done).find((check) => check.id === "acceptance.jobs");
  assert(run("spec", "index", "--apply").code === 0, "the kit's registry was not indexed");

  const never = run("spec", "check", "--frozen", "--json");
  assert(never.code === 1 && acceptance(never)?.status === "error" && acceptance(never)?.detail === "frozen: spec jobs (spec/jobs.md) was never accepted; run `agentctl spec review --only jobs`, then `agentctl spec accept --only jobs --apply`", `a frozen check passed a spec never accepted: exit ${never.code} ${never.out.slice(-800)}${never.err}`);
  const plain = run("spec", "check", "--json");
  assert(plain.code === 0 && acceptance(plain) === undefined, `a check that is not frozen failed on a spec never accepted: exit ${plain.code} ${plain.out.slice(-800)}`);
  const unnamed = run("spec", "accept");
  assert(unnamed.code === 1 && unnamed.out.includes("name the spec to accept with --only ID; not accepted: jobs"), `accept without --only did not name the spec to accept: ${unnamed.out}${unnamed.err}`);
  // spec/lock.json keeps unproved exceptions, and accept writes none here: neither run sends the person to the other.
  for (const args of [["--unproved", "spec/jobs.md=checked by hand"], ["--only", "jobs", "--unproved", "spec/jobs.md=checked by hand"]]) {
    const exception = run("spec", "accept", ...args);
    assert(exception.code === 1 && exception.out.includes("accept writes no spec/lock.json in a repository whose specs have frontmatter; accept each of them with --only ID, without --unproved"), `accept ${args.join(" ")} in a repository of frontmatter specs said: exit ${exception.code} ${exception.out}${exception.err}`);
  }

  // The record spec accept writes: the frozen check passes.
  const [jobs] = selectSpecs(repo, ["jobs"]).specs;
  write(join(repo, ".agent-configs", "acceptance", "jobs.json"), JSON.stringify({ schema_version: 1, id: "jobs", spec: jobs.file, files: fileHashes(repo, acceptedFiles(repo, jobs)), commit: "0".repeat(40), checks: [], accepted_by: "Test Person", accepted_at: "2026-12-03T22:05:30.000Z" }));
  const accepted = run("spec", "check", "--frozen", "--json");
  assert(accepted.code === 0 && acceptance(accepted)?.status === "ok", `a frozen check failed an accepted spec: exit ${accepted.code} ${accepted.out.slice(-800)}`);

  // Changed since: the warning of an advisory entry fails a frozen check.
  edit(join(repo, "spec", "jobs.md"), "- **J3** As anyone, I can reset a finished job to idle.", "- **J3** As anyone, I can reset a finished job to idle again.");
  const changed = run("spec", "check", "--frozen", "--json");
  assert(changed.code === 1 && acceptance(changed)?.status === "error" && acceptance(changed)?.detail.startsWith("frozen: stale: accepted at 000000000000 by Test Person, since then changed: spec/jobs.md"), `a frozen check passed a spec changed since its acceptance: exit ${changed.code} ${JSON.stringify(acceptance(changed))}`);
  const warned = run("spec", "check", "--json");
  assert(warned.code === 0 && acceptance(warned)?.status === "warn", `a check that is not frozen failed an advisory spec changed since its acceptance: exit ${warned.code} ${JSON.stringify(acceptance(warned))}`);
  return [];
}

// ── models no run can step ──────────────────────────────────────────────────────────

const counterSpec = (rules: ReadonlyArray<readonly [string, string]>): string =>
  `# Counter\n\n## Story: Count\n\n> As a tester, I want a count.\n${rules.map(([heading, quint]) => added(heading, quint)).join("")}`;

const SUM_STATE = "type State = { n: int }\ntype Op = Add(int) | Clear\npure val initial: State = { n: 0 }\npure def perform(s: State, op: Op): State =\n  match op {\n    | Add(k) => { n: s.n + k }\n    | Clear => { n: 0 }\n  }";

/** A spec whose invariants or goals no run can check on the whole model never reads all green. */
async function unsteppedChecks(ws: string): Promise<string[]> {
  if (process.platform === "win32") return ["checks of models no run can step need a shell script, so they did not run on Windows"];
  const home = join(ws, "unstepped");
  const checked = (name: string, rules: ReadonlyArray<readonly [string, string]>): { readonly repo: string; readonly out: string; readonly status: RepoStatus } => {
    const repo = join(home, name);
    mkdirSync(join(repo, ".git"), { recursive: true });
    write(join(repo, ".agent-configs", "specs.toml"), `version = 1\nrepo = "${name}"\n`);
    write(join(repo, "spec", "counter", "index.md"), counterSpec(rules));
    write(join(repo, "test", "counter.test.ts"), rules.map(([heading]) => `// spec/counter/index.md, "${heading}"\n`).join(""));
    assert(writeLockFile(repo).ok, `the ${name} spec was not signed off`);
    const fake = join(repo, "node_modules", ".bin", "quint");
    write(fake, GREEN_QUINT);
    chmodSync(fake, 0o755);
    const env = { CI_ROOT: home, CI_AGENT_SYNC_STATE: join(ws, "state", `unstepped-${name}`) };
    const run = agentctl(["spec", "check"], repo, env);
    return { repo, out: `${run.out}${run.err}`, status: repoStatus(repo, ref(name), { stateDir: env.CI_AGENT_SYNC_STATE }) };
  };
  const rule = (status: RepoStatus, heading: string): RuleStatus | undefined => status.specs[0].rule_status.find((item) => item.heading === heading);
  const blocked = (name: string, run: ReturnType<typeof checked>, stages: ReadonlyArray<string>, gap: string, rules: ReadonlyArray<string>, holds: number): void => {
    const { status, out } = run;
    assert(status.state === "failing" && JSON.stringify(status.problems.map((problem) => problem.id)) === JSON.stringify(stages.map((stage) => `stage:${stage}`)), `${name} reads ${status.state}: ${JSON.stringify(status.problems)} ${out.slice(-800)}`);
    const problem = status.problems[0];
    assert(problem.title === "Always needs a look" || problem.title === "Sometimes needs a look", `${name} titles its problem ${problem.title}`);
    assert(problem.detail === `cannot step the model of spec/counter/index.md: ${gap}` && problem.fix.startsWith("No run checks these invariants or goals"), `${name} explains it as ${problem.detail} / ${problem.fix}`);
    assert(out.includes("next: No run checks these invariants or goals"), `${name}'s check asks next: ${out.slice(-600)}`);
    const why = `Not run: the check cannot step this spec's model. ${gap.charAt(0).toUpperCase()}${gap.slice(1)}.`;
    assert(rules.every((heading) => rule(status, heading)?.outcome === "unchecked" && rule(status, heading)?.why === why), `${name} judges ${JSON.stringify(status.specs[0].rule_status)}`);
    assert(status.counts.rules.hold === holds && status.specs[0].state === "attention", `${name} counts ${status.counts.rules.label} and its spec reads ${status.specs[0].state}`);
  };

  const noInitial = checked("start", [
    ["The state is typed", "type State = { n: int }\npure val start: State = { n: 0 }\npure def up(s: State): State = { n: s.n + 1 }"],
    ["The count stays small", "pure def alwaysSmall(s: State): bool = s.n < 3"],
    ["The count reaches two", "pure def sometimesTwo(s: State): bool = s.n == 2"],
  ]);
  blocked("a model without `initial`", noInitial, ["always", "sometimes"], "it has no `pure val initial`", ["The count stays small", "The count reaches two"], 1);

  const sum = checked("sum", [["The state is typed", SUM_STATE], ["The count is negative", "pure def alwaysNegative(s: State): bool = s.n < 0"]]);
  blocked("a model whose only transition takes a payload", sum, ["always"], "the step cannot pick `op: Op` of `perform`", ["The count is negative"], 1);

  const partly = checked("partly", [
    ["The state is typed", `${SUM_STATE}\npure def reset(s: State): State = { n: 0 }`],
    ["The count stays small", "pure def alwaysSmall(s: State): bool = s.n < 3"],
    ["The count reaches zero", "pure def sometimesZero(s: State): bool = s.n == 0"],
  ]);
  blocked("a model with a transition the step leaves out", partly, ["always"], "the step cannot pick `op: Op` of `perform`", ["The count stays small"], 2);
  assert(rule(partly.status, "The count reaches zero")?.outcome === "holds", "a goal reached without the left-out transition does not count");

  for (const [name, run, machine] of [["start", noInitial, false], ["sum", sum, false], ["partly", partly, true]] as const) {
    const reply = await simulate(run.repo, name, "counter", null, { quint: null });
    assert(reply.body.machine === machine && (machine || String(reply.body.message) === `This spec has no state machine to simulate: ${run.status.problems[0].detail.slice("cannot step the model of spec/counter/index.md: ".length)}.`), `the simulator says of ${name}: ${JSON.stringify(reply.body.message)}`);
  }

  // A run that took no step, or said nothing, checked no rule: its stage speaks, none breaks.
  const idle = (name: string, statistics: string, status: "error" | "warn", opening: string, why: string): void => {
    const repo = join(home, name);
    mkdirSync(join(repo, ".git"), { recursive: true });
    write(join(repo, ".agent-configs", "specs.toml"), `version = 1\nrepo = "${name}"\n`);
    const rules = [["The state is typed", "type State = { n: int }\npure val initial: State = { n: 0 }\npure def up(s: State): State = { n: s.n + 1 }"], ["The count stays small", "pure def alwaysSmall(s: State): bool = s.n < 3"]] as const;
    write(join(repo, "spec", "counter", "index.md"), counterSpec(rules));
    write(join(repo, "test", "counter.test.ts"), rules.map(([heading]) => `// spec/counter/index.md, "${heading}"\n`).join(""));
    assert(writeLockFile(repo).ok, `the ${name} spec was not signed off`);
    const fake = join(repo, "node_modules", ".bin", "quint");
    write(fake, `#!/bin/sh\n[ "$1" = run ] || exit 0\nprintf '%s\\n' ${statistics}\n`);
    chmodSync(fake, 0o755);
    const env = { CI_ROOT: home, CI_AGENT_SYNC_STATE: join(ws, "state", `unstepped-${name}`) };
    const run = agentctl(["spec", "check", "--frozen"], repo, env);
    const seen = repoStatus(repo, ref(name), { stateDir: env.CI_AGENT_SYNC_STATE });
    const problem = seen.problems.find((item) => item.id === "stage:always");
    assert(run.code === (status === "error" ? 1 : 0) && seen.state === "failing" && seen.problems.length === 1 && problem?.detail.startsWith(opening), `${name} exits ${run.code} and reads ${seen.state}: ${JSON.stringify(seen.problems)} ${run.out.slice(-800)}`);
    assert(rule(seen, "The count stays small")?.outcome === "unchecked" && rule(seen, "The count stays small")?.why === why && seen.counts.rules.broken === 0 && seen.specs[0].state === "attention", `${name} judges ${JSON.stringify(seen.specs[0])}`);
  };
  idle("stuck", "'[ok] No violation found (5ms).' 'Trace length statistics: max=1, min=1, average=1.00'", "error", "no step was taken for counter.alwaysSmall", "Not checked: no run took a step, so only the initial state was seen.");
  idle("mute", "'done'", "warn", "no result from quint for counter.alwaysSmall", "Not checked: Quint ended without saying what it checked.");
  idle("countless", "'[ok] No violation found (5ms).'", "warn", "no result from quint for counter.alwaysSmall", "Not checked: Quint ended without saying what it checked.");

  // A goal true in the initial state shows nothing: its rule is not checked, and its stage speaks beside an unreached goal.
  const early = join(home, "early");
  mkdirSync(join(early, ".git"), { recursive: true });
  write(join(early, ".agent-configs", "specs.toml"), `version = 1\nrepo = "early"\n`);
  const goals = [["The state is typed", "type State = { n: int }\npure val initial: State = { n: 0 }\npure def up(s: State): State = { n: s.n + 1 }"], ["The count starts at zero", "pure def sometimesZero(s: State): bool = s.n == 0"], ["The count goes below zero", "pure def sometimesNegative(s: State): bool = s.n < 0"]] as const;
  write(join(early, "spec", "counter", "index.md"), counterSpec(goals));
  write(join(early, "test", "counter.test.ts"), goals.map(([heading]) => `// spec/counter/index.md, "${heading}"\n`).join(""));
  assert(writeLockFile(early).ok, "the early spec was not signed off");
  const answering = join(early, "node_modules", ".bin", "quint");
  write(answering, `#!/bin/sh\n[ "$1" = run ] || exit 0\ncase "$*" in\n  *__not_sometimes_sometimesZero*) printf '%s\\n' 'An example execution:' '[State 0] { n: 0 }' '[violation] Found an issue (5ms).' 'Use --seed=0x2a --backend=rust to reproduce.'; exit 1 ;;\n  *) printf '%s\\n' '[ok] No violation found (5ms).' 'Trace length statistics: max=11, min=11, average=11.00' ;;\nesac\n`);
  chmodSync(answering, 0o755);
  const earlyEnv = { CI_ROOT: home, CI_AGENT_SYNC_STATE: join(ws, "state", "unstepped-early") };
  const earlyRun = agentctl(["spec", "check"], early, earlyEnv);
  const seen = repoStatus(early, ref("early"), { stateDir: earlyEnv.CI_AGENT_SYNC_STATE });
  assert(rule(seen, "The count starts at zero")?.outcome === "unchecked" && rule(seen, "The count starts at zero")?.why === "Not checked: it holds in the initial state, so no event is needed to reach it." && rule(seen, "The count goes below zero")?.outcome === "unreached", `a goal true at the start judges ${JSON.stringify(seen.specs[0].rule_status)} ${earlyRun.out.slice(-800)}`);
  assert(JSON.stringify(seen.problems.map((problem) => problem.id)) === JSON.stringify(["goal:spec/counter/index.md#Story: Count / The count goes below zero", "stage:sometimes"]) && seen.problems[1].detail.includes("holds in the initial state: counter.sometimesZero") && seen.counts.rules.hold === 1, `a goal true at the start reports ${JSON.stringify(seen.problems)}`);

  // A quint without --witnesses runs each property alone, and passes what it would have.
  const older = join(home, "older");
  write(join(older, "spec", "counter", "index.md"), counterSpec([["The state is typed", "type State = { n: int }\npure val initial: State = { n: 0 }\npure def up(s: State): State = { n: s.n + 1 }\npure def alwaysSmall(s: State): bool = s.n < 30"]]));
  const stub = join(older, "node_modules", ".bin", "quint");
  write(stub, "#!/bin/sh\n[ \"$1\" = run ] || exit 0\ncase \"$*\" in *--witnesses*) echo 'Unknown arguments: hide, witnesses' >&2; exit 1 ;; esac\nprintf '%s\\n' '[ok] No violation found (5ms).' 'Trace length statistics: max=11, min=11, average=11.00'\n");
  chmodSync(stub, 0o755);
  const alone = await runSpecPipeline(older);
  const counted = alone.stages.find((line) => line.stage === "always");
  assert(counted?.status === "ok" && counted.reason.endsWith("; events not counted: quint printed no witness counts") && !alone.checks.some((check) => check.id.startsWith("event.")), `a quint without --witnesses reads ${JSON.stringify(alone.stages)}`);

  // Laws, step and liveness rules never run here: alone they ask for no model, and none passes.
  const laws = checked("laws", [["Counts are ordered", "pure def lawOrdered(n: int): bool = n <= n + 1"]]);
  const unrun = laws.status.check.last?.stages.find((line) => line.stage === "always");
  assert(laws.status.problems.length === 0 && unrun?.status === "skipped" && unrun.reason.endsWith("not run: counter.lawOrdered (law)") && rule(laws.status, "Counts are ordered")?.outcome === "unchecked", `a spec with laws alone reads ${laws.status.state}: ${JSON.stringify([unrun, laws.status.problems])}`);
  return [];
}

/** Without a machine, a rule over nothing is judged by its own truth. */
function constantChecks(ws: string): string[] {
  if (!commandPath("quint")) return ["rules over nothing without a machine need Quint, so they did not run"];
  const repo = join(ws, "constant", "sums");
  mkdirSync(join(repo, ".git"), { recursive: true });
  write(join(repo, ".agent-configs", "specs.toml"), `version = 1\nrepo = "sums"\n`);
  const rules = [["Doubling holds", "pure val alwaysDoubles: bool = 2 * 2 == 4"], ["Halving fails", "pure val alwaysHalves: bool = 4 / 2 == 3"], ["Five never comes", "pure val sometimesFive: bool = 2 * 2 == 5"]] as const;
  write(join(repo, "spec", "counter", "index.md"), counterSpec(rules));
  write(join(repo, "test", "counter.test.ts"), rules.map(([heading]) => `// spec/counter/index.md, "${heading}"\n`).join(""));
  assert(writeLockFile(repo).ok, "the spec of constants was not signed off");
  const env = { CI_ROOT: join(ws, "constant"), CI_AGENT_SYNC_STATE: join(ws, "state", "constant") };
  const run = agentctl(["spec", "check"], repo, env);
  const seen = repoStatus(repo, ref("sums"), { stateDir: env.CI_AGENT_SYNC_STATE });
  const judged = seen.specs[0].rule_status.map((item) => `${item.heading}: ${item.outcome}, ${item.why}`);
  assert(JSON.stringify(judged) === JSON.stringify(["Doubling holds: holds, True without a step.", "Halving fails: broken, False without a step.", "Five never comes: unreached, False without a step."]), `rules over nothing are judged ${JSON.stringify(judged)} ${run.out.slice(-800)}`);
  // No transition can change a rule over nothing, so the fix is to its definition.
  const fixes = seen.problems.filter((problem) => problem.kind === "rule" || problem.kind === "goal").map((problem) => problem.fix);
  assert(fixes.length === 2 && fixes.every((fix) => fix === FALSE_ALONE_FIX) && run.out.includes(`next: ${FALSE_ALONE_FIX}`), `a false rule over nothing is told ${JSON.stringify(fixes)} ${run.out.slice(-400)}`);

  // Beside an invariant over the state that no run can step, a rule over nothing still runs; one
  // that reads a `const` with no value names it.
  const mixed = join(ws, "constant", "mixed");
  mkdirSync(join(mixed, ".git"), { recursive: true });
  write(join(mixed, ".agent-configs", "specs.toml"), `version = 1\nrepo = "mixed"\n`);
  const beside = [["Sums hold", "type State = { count: int }\npure val alwaysSums: bool = 1 + 1 == 2"], ["Never negative", "pure def alwaysNotNegative(s: State): bool = s.count >= 0"], ["Bounded", "const limit: int\npure val sometimesBounded: bool = limit > 0"]] as const;
  write(join(mixed, "spec", "counter", "index.md"), counterSpec(beside));
  write(join(mixed, "test", "counter.test.ts"), beside.map(([heading]) => `// spec/counter/index.md, "${heading}"\n`).join(""));
  assert(writeLockFile(mixed).ok, "the mixed spec was not signed off");
  const mixedEnv = { CI_ROOT: join(ws, "constant"), CI_AGENT_SYNC_STATE: join(ws, "state", "constant-mixed") };
  const mixedRun = agentctl(["spec", "check"], mixed, mixedEnv);
  const mixedSeen = repoStatus(mixed, ref("mixed"), { stateDir: mixedEnv.CI_AGENT_SYNC_STATE });
  const mixedJudged = mixedSeen.specs[0].rule_status.map((item) => `${item.heading}: ${item.outcome}, ${item.why}`);
  assert(JSON.stringify(mixedJudged) === JSON.stringify(["Sums hold: holds, True without a step.", "Never negative: unchecked, Not run: the check cannot step this spec's model. It has no `pure val initial`.", "Bounded: unchecked, Not checked: it reads `limit`, a `const` with no value."]), `rules over nothing beside the state are judged ${JSON.stringify(mixedJudged)} ${mixedRun.out.slice(-800)}`);
  return [];
}

// ── citations ───────────────────────────────────────────────────────────────────────

/** test/ is read first, and a scan that leaves files unread asks for no missing citation. */
function citationScanChecks(ws: string): void {
  const repo = demoNotes(join(ws, "citations", "demo-notes"));
  for (let index = 0; index < 2_000; index += 1) write(join(repo, "packages", "lib", "src", `case-${index}.test.ts`), `export const value = ${index};\n`);
  const options = { stateDir: join(ws, "state", "citations"), now: NOW };
  record(options.stateDir, repo, DEMO_CHECK);
  const status = (testFileLimit?: number): RepoStatus => repoStatus(repo, ref("demo-notes"), { ...options, testFileLimit });
  const many = status();
  assert(many.counts.stories.tested === 2 && many.next.id !== "test", `2000 test files in a package hid the ones in test/: ${many.counts.stories.label}`);

  edit(join(repo, "test", "notes.test.ts"), `// ${FILE}, "Some run archives a note"\n`, "");
  write(join(repo, "packages", "lib", "src", "archive.test.ts"), `// ${FILE}, "Some run archives a note"\n`);
  assert(status().counts.stories.tested === 2, "the citation in a package was not read");
  const cut = status(1);
  const note = "1 story without a test · only the first 1 test file was read";
  assert(cut.counts.stories.tested === 1 && cut.counts.stories.sub === note && cut.specs[0].stories.sub === note, `a cut scan counts ${JSON.stringify(cut.counts.stories)}`);
  assert(cut.state === "changes-waiting" && cut.next.id === "review", `a cut scan asks for tests: ${JSON.stringify(cut.next)}`);

  assert(writeLockFile(repo).ok, "the demo spec was not signed off");
  notes(repo, ["done", "done"]);
  record(options.stateDir, repo, { run: "Cit0DoneRun0", at: "2026-12-03T21:55:00.000Z", stages: stagesWith(REVIEW_OK), next: { action: SIGNED_NEXT } });
  const done = status(1);
  assert(done.state === "all-green" && done.next.detail === "Nothing to do. 5 checks skipped. Only the first 1 test file was read." && done.specs[0].state === "ok", `a cut scan with nothing left reads ${done.state}/${done.specs[0].state}: ${done.next.detail}`);
}

// ── outside the repository ──────────────────────────────────────────────────────────

const AWAY_CITATION = `// ${FILE}, "The notebook never holds more than its limit"\n`;

/** The status reads nothing outside the repository: a path that leaves it is refused, and a folder linked out of it is not read. */
function outsideChecks(ws: string): string[] {
  const home = join(ws, "leaving");
  const away = join(home, "away");
  write(join(away, "test", "away.test.ts"), AWAY_CITATION);
  write(join(away, "src", "away.test.ts"), AWAY_CITATION);
  write(join(away, "src", "away.ts"), CONTRACT);
  const read = (repo: string): { status: RepoStatus; cited: string[]; contracts: string[] } => {
    const status = repoStatus(repo, ref("demo-notes"), { stateDir: join(ws, "state", "leaving"), now: NOW });
    const cited = status.specs.flatMap((spec) => spec.rule_status.flatMap((rule) => rule.cited_by));
    return { status, cited, contracts: diffAgainstLock(repo).findings.filter((finding) => finding.specFile === undefined).map((finding) => finding.key) };
  };

  const named = demoNotes(join(home, "named", "demo-notes"));
  write(join(named, "x.json"), `${JSON.stringify({ mode: "typescript", spec: { dir: "../../away", owners: { notes: "../../away" } } })}\n`);
  const manifest = JSON.parse(readFileSync(join(named, "package.json"), "utf8")) as Record<string, unknown>;
  write(join(named, "package.json"), `${JSON.stringify({ ...manifest, specOwners: { app: "apps/../../../away" } })}\n`);
  const refused = read(named);
  assert(refused.status.config.spec_dir === "spec" && refused.status.specs.some((spec) => spec.file === FILE), `an escaping spec.dir is read: ${refused.status.config.spec_dir}`);
  assert(refused.cited.every((file) => file === "test/notes.test.ts") && !refused.contracts.some((key) => key.includes("..")), `a path outside the repository is read: ${JSON.stringify([refused.cited, refused.contracts])}`);
  const titles = refused.status.problems.map((problem) => problem.title);
  assert(refused.status.state === "failing" && titles.includes('spec.dir "../../away" and spec.owners.notes "../../away" leave the repository and are ignored') && titles.includes('specOwners.app "apps/../../../away" leaves the repository and is ignored'), `escaping paths are not reported: ${JSON.stringify(titles)}`);

  const hidden = demoNotes(join(home, "hidden", "demo-notes"));
  write(join(hidden, "x.json"), `${JSON.stringify({ mode: "typescript", spec: { dir: ".git/spec", owners: { notes: ".git/notes" } } })}\n`);
  const inside = read(hidden);
  assert(inside.status.config.spec_dir === "spec" && inside.status.problems.some((problem) => problem.title === 'spec.dir ".git/spec" and spec.owners.notes ".git/notes" are inside .git and are ignored'), `paths inside .git are not left out: ${JSON.stringify(inside.status.problems.map((problem) => problem.title))}`);

  // Past the walk's budget the scan says it was cut.
  const budget = demoNotes(join(home, "budget", "demo-notes"));
  write(join(budget, "packages", "lib", "src", "extra.test.ts"), AWAY_CITATION);
  const loaded = loadLiterateSpecs(budget);
  assert(testFiles(budget, loaded.config).length === 2 && ruleCitations(budget, loaded.specs, loaded.config, undefined, 1).cut === 1, "a walk over its budget is not cut");

  if (process.platform === "win32") return ["symbolic links that lead out of a repository (Windows needs a privilege to make them)"];
  const linked = demoNotes(join(home, "linked", "demo-notes"));
  for (const folder of ["test", "src"]) {
    rmSync(join(linked, folder), { recursive: true });
    symlinkSync(join(away, folder), join(linked, folder), "dir");
  }
  // A link that stays inside the repository is read as before.
  write(join(linked, "checks", "inside.test.ts"), `// ${FILE}, "Some run archives a note"\n`);
  symlinkSync("checks", join(linked, "tests"), "dir");
  const through = read(linked);
  assert(JSON.stringify([...new Set(through.cited)]) === JSON.stringify(["tests/inside.test.ts"]) && through.contracts.length === 0, `a folder linked out of the repository is read: ${JSON.stringify([through.cited, through.contracts])}`);

  // spec.dir and an owner that reach outside through a link in the repository are left out.
  write(join(away, "elsewhere", "notes", "index.md"), readFileSync(join(linked, FILE), "utf8"));
  const via = demoNotes(join(home, "via", "demo-notes"));
  symlinkSync(away, join(via, "via"), "dir");
  write(join(via, "x.json"), `${JSON.stringify({ mode: "typescript", spec: { dir: "via/elsewhere", owners: { notes: "via" } } })}\n`);
  const around = read(via);
  const aroundTitles = around.status.problems.map((problem) => problem.title);
  assert(around.status.config.spec_dir === "spec" && around.status.specs.every((spec) => !spec.file.startsWith("via/")), `a spec.dir through a link out of the repository is read: ${JSON.stringify(around.status.specs.map((spec) => spec.file))}`);
  assert(around.cited.every((file) => file === "test/notes.test.ts") && !around.contracts.some((key) => key.startsWith("via/")), `an owner through a link out of the repository is read: ${JSON.stringify([around.cited, around.contracts])}`);
  assert(aroundTitles.includes('spec.dir "via/elsewhere" and spec.owners.notes "via" leave the repository and are ignored'), `paths through a link are not reported: ${JSON.stringify(aroundTitles)}`);

  // test/ and src/ linked into .git, and apps/ linked out of the repository, are not read.
  const tucked = demoNotes(join(home, "tucked", "demo-notes"));
  for (const folder of ["test", "src"]) {
    rmSync(join(tucked, folder), { recursive: true });
    cpSync(join(away, folder), join(tucked, ".git", folder), { recursive: true });
    symlinkSync(join(".git", folder), join(tucked, folder), "dir");
  }
  const apps = join(home, "away-apps");
  write(join(apps, "web", "test", "away.test.ts"), AWAY_CITATION);
  write(join(apps, "web", "src", "away.ts"), CONTRACT);
  symlinkSync(apps, join(tucked, "apps"), "dir");
  const kept = read(tucked);
  assert(kept.cited.length === 0 && kept.contracts.length === 0, `a folder linked into .git or out of the repository is read: ${JSON.stringify([kept.cited, kept.contracts])}`);
  return [];
}

// ── read-only repositories ──────────────────────────────────────────────────────────

/** Take every write permission under `dir`, or give the owner's back. */
function setWritable(dir: string, writable: boolean): void {
  for (const entry of [".", ...(readdirSync(dir, { recursive: true }) as string[])]) {
    const stat = lstatSync(join(dir, entry));
    if (!stat.isSymbolicLink()) chmodSync(join(dir, entry), writable ? stat.mode | 0o200 : stat.mode & ~0o222);
  }
}

/** Every path under `dir`, with each file's text. */
const tree = (dir: string): string => (readdirSync(dir, { recursive: true }) as string[]).sort().map((entry) => `${entry}${lstatSync(join(dir, entry)).isFile() ? `\n${readFileSync(join(dir, entry), "utf8")}` : ""}`).join("\n");

const READ_ONLY = "This repository is read-only to CI Agent Sync, so nothing in it can be written or signed off here.";
const TOP_SHUT = "The top folder of this repository takes no writes, so skills cannot be linked into it.";

/**
 * A repository the console cannot write into, as one bound read-only in the Hub image: no step
 * asks to sign off, resolve or write, and each write the console offers is refused in words.
 */
async function readOnlyChecks(ws: string): Promise<string[]> {
  if (process.platform === "win32" || process.getuid?.() === 0) return ["read-only repositories (needs a user whose writes a chmod refuses)"];
  const root = join(ws, "readonly");
  const state = join(ws, "state", "readonly");
  const repo = demoNotes(join(root, "demo-notes"));
  const empty = join(root, "empty-app");
  mkdirSync(join(empty, ".git"), { recursive: true });
  record(state, repo, DEMO_CHECK);
  const options = { stateDir: state, now: NOW };
  const writable = repoStatus(repo, ref("demo-notes"), options);
  assert(!("read_only" in writable) && writable.state === "changes-waiting", `a writable repository reads as ${writable.state}: ${writable.read_only}`);
  // One folder shut within a writable checkout does not make it read-only.
  setWritable(join(repo, "spec"), false);
  const partly = repoStatus(repo, ref("demo-notes"), options);
  setWritable(join(repo, "spec"), true);
  assert(!("read_only" in partly), `a checkout with only spec/ shut reads as read-only: ${partly.read_only}`);
  const topShut = join(root, "top-shut");
  cpSync(repo, topShut, { recursive: true });
  for (const dir of [repo, empty]) setWritable(dir, false);
  chmodSync(topShut, lstatSync(topShut).mode & ~0o222);
  try {
    const before = tree(root);
    const status = repoStatus(repo, ref("demo-notes"), options);
    assert(status.read_only === READ_ONLY && status.state === "all-green" && status.next.id === "done" && status.next.detail === "Read-only here: 9 changes cannot be signed off and 1 note cannot be resolved. 5 checks skipped.", `a read-only repository asks to ${status.next.label}: ${JSON.stringify([status.read_only, status.state, status.next])}`);
    assert(status.steps[2].state === "todo" && status.steps[2].detail === "9 changes waiting · read-only here", `its sign-off step is ${JSON.stringify(status.steps[2])}`);
    assert(statusText(status, { here: true }).split("\n")[1] === `  ${READ_ONLY}`, `agentctl status does not say so: ${statusText(status, { here: true })}`);
    const bare = repoStatus(empty, ref("empty-app"), options);
    assert(bare.read_only === READ_ONLY && bare.next.label === "New app" && bare.next.route === "#/new" && !bare.next.action && !bare.next.command && bare.steps[2].detail === "Read-only here", `a read-only repository without specs asks ${JSON.stringify([bare.next, bare.steps[2]])}`);
    const agents = (await setupStatus(repo, ref("demo-notes"), { ...options, probe: async () => [] })).steps[1];
    assert(agents.state === "todo" && agents.detail === "24 skills to link for Claude Code, Codex and Cursor, but this repository is read-only here", `the agents step says ${agents.detail}`);
    // With only its top folder shut, a checkout is not read-only: linking, which starts there, is
    // refused in words about linking, and nothing says the rest cannot be written.
    assert(!("read_only" in repoStatus(topShut, ref("top-shut"), options)), "a checkout with only its top folder shut reads as read-only");
    const linking = (await setupStatus(topShut, ref("top-shut"), { ...options, probe: async () => [] })).steps[1];
    assert(linking.state === "todo" && linking.detail === "24 skills to link for Claude Code, Codex and Cursor, but the top folder of this repository takes no writes", `the agents step of a checkout with only its top folder shut says ${linking.detail}`);

    const server = await startConsole({ CI_ROOT: root, CI_AGENT_SYNC_STATE: state });
    try {
      const { port } = server;
      const token = /<meta name="agent-atlas-token" content="([A-Za-z0-9_-]{43})" \/>/u.exec((await get(port, "/")).text)?.[1] ?? "";
      const read = async (path: string): Promise<Record<string, any>> => (await get(port, path)).body as Record<string, any>;
      const refused = async (name: string, body: Record<string, unknown>, code: number, message: string): Promise<void> => {
        const answer = await fetch(`http://127.0.0.1:${port}/api/action/${name}`, { method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${port}`, [TOKEN_HEADER]: token }, body: JSON.stringify({ ...body, confirm: true }) });
        const said = (await answer.json()) as { kind?: string; status?: string; message?: string };
        assert(answer.status === code && said.kind === name && said.status === "error" && said.message === message, `${name} on ${String(body.repo)} answered ${answer.status} ${JSON.stringify(said)}`);
      };
      const topPlan = await read("/api/console/link-plan?repo=top-shut&agents=claude");
      assert(topPlan.read_only === TOP_SHUT && topPlan.status === "ok", `the link plan of a checkout with only its top folder shut says ${JSON.stringify([topPlan.read_only, topPlan.status])}`);
      await refused("skills-link", { repo: "top-shut", agents: ["claude"] }, 409, TOP_SHUT);
      const plan = await read("/api/console/link-plan?repo=demo-notes&agents=claude");
      assert(plan.read_only === READ_ONLY && plan.status === "ok", `the link plan says ${JSON.stringify([plan.read_only, plan.status])}`);
      const file = encodeURIComponent(FILE);
      const source = await read(`/api/console/spec-source?repo=demo-notes&file=${file}`);
      const key = status.specs[0].rule_status[0].key;
      const rule = await read(`/api/console/spec-rule?repo=demo-notes&file=${file}&rule=${encodeURIComponent(key)}`);
      const prototypes = await read("/api/console/prototypes?repo=demo-notes");
      // A save refuses with 403, since a 409 there means the file changed since it was loaded.
      for (const [name, body, code] of [
        ["spec-accept", { repo: "demo-notes" }, 409],
        ["spec-new", { repo: "demo-notes", name: "probe" }, 409],
        ["spec-new", { repo: "empty-app", name: "probe" }, 409],
        ["skills-link", { repo: "demo-notes", agents: ["claude"] }, 409],
        ["spec-save", { repo: "demo-notes", file: FILE, content: `${source.content}\n`, base: source.base }, 403],
        ["spec-rule-save", { repo: "demo-notes", file: FILE, rule: key, content: `${rule.content}\n`, base: rule.base }, 403],
        ["prototype-notes", { repo: "demo-notes", notes: [], base: prototypes.base }, 403],
      ] as const) await refused(name, body, code, READ_ONLY);
    } finally {
      server.stop();
    }
    assert(tree(root) === before, "a refused write changed a read-only repository");
  } finally {
    for (const dir of [repo, empty]) setWritable(dir, true);
    chmodSync(topShut, lstatSync(topShut).mode | 0o200);
  }
  return [];
}

// ── speed ───────────────────────────────────────────────────────────────────────────

/** A repository with 2000 test files answers within 300 ms once their citations are cached. */
function speedChecks(ws: string): void {
  const repo = demoNotes(join(ws, "many", "demo-notes"));
  for (let index = 0; index < 1_999; index += 1) write(join(repo, "test", "zz", `${Math.floor(index / 100)}`, `case-${index}.test.ts`), `// ${FILE}, "Nothing"\nexport const value = ${index};\n`);
  const options = { stateDir: join(ws, "state", "many"), now: NOW };
  record(options.stateDir, repo, DEMO_CHECK);
  repoStatus(repo, ref("demo-notes"), options);
  let best = Number.POSITIVE_INFINITY;
  let status: RepoStatus | undefined;
  for (let round = 0; round < 3; round += 1) {
    const started = performance.now();
    status = repoStatus(repo, ref("demo-notes"), options);
    best = Math.min(best, performance.now() - started);
  }
  assert(status?.counts.stories.tested === 2, "the citations of 2000 test files lost the real one");
  assert(best < 300, `the status of a repository with 2000 test files took ${Math.round(best)} ms`);
}

export async function repoStatusChecks(): Promise<string[]> {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "repo-status-test-")));
  const skipped: string[] = [];
  try {
    fixtureChecks(ws);
    await firstStepChecks(ws);
    await setupChecks(ws);
    outcomeChecks(ws);
    recordSizeChecks(ws);
    skipped.push(...(await seedChecks(ws)));
    skipped.push(...(await replayChecks(ws)));
    const workspace = consoleWorkspace(ws);
    await routeChecks(ws, workspace);
    skipped.push(...cliChecks(ws, workspace));
    skipped.push(...(await openChecks(ws, workspace)));
    textChecks();
    citationScanChecks(ws);
    skipped.push(...outsideChecks(ws));
    skipped.push(...unjudgedChecks(ws));
    skipped.push(...filteredChecks(ws));
    skipped.push(...advisoryChecks(ws));
    skipped.push(...frozenAcceptanceChecks(ws));
    skipped.push(...(await unsteppedChecks(ws)));
    skipped.push(...constantChecks(ws));
    skipped.push(...(await readOnlyChecks(ws)));
    speedChecks(ws);
    assert(repoRef(null, ROOT).id === "self" && repoRef("self", ROOT).name === "CI-Agent-Sync", "the store is not named as the console names it");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
  return skipped;
}
