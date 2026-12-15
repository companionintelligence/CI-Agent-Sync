// The repository status (src/status-contract.ts): what GET /api/console/status and
// /api/console/setup answer, what `agentctl status` and `agentctl setup` print, and the dot
// beside each repository. It is derived from files: the literate specs, the review ledger, the
// run log, the test files, the prototypes and the registry. Nothing runs, except the version
// probes of the Setup checklist. Every label, detail and title is written once, here, so the
// console, the terminal UI and the CLI say the same thing.

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { CI_WAITS, ciWaitsFor, planCiInit } from "./ci-init.ts";
import { CHECK_STAGES, isRepoId, linkRefusal, readOnlyReason, repoPath, repoRef, toolchainProbe, workspaceRepos } from "./console-api.ts";
import { ROOT, labelFor, parseArgs } from "./core.ts";
import { isRefused, refusalOf } from "./managed-files.ts";
import { prototypesAt } from "./prototypes.ts";
import { SEED } from "./quint-ir.ts";
import { SPEC_CONFIG_FILES, unreadable } from "./repo-paths.ts";
import { parseRecord, scrubber } from "./run-events.ts";
import { MAX_RECORD_BYTES, canonicalRepo, processAlive, runLogPath, stateDir, type RunRecord, type RunRule } from "./run-log.ts";
import { planLinks } from "./skill-links.ts";
import { specFingerprint } from "./spec-fingerprint.ts";
import { findLiterateSpecFiles, loadLiterateSpecs, loadXConfig, type LiterateIssue, type LiterateRule, type LiterateSpec, type LoadedLiterateSpecs, type QuintRole, type XConfig } from "./spec-literate.ts";
import { specAcceptance, type UnacceptedSpec } from "./spec-kit.ts";
import { diffAgainstLock, lockFilePath, type ReviewFinding } from "./spec-lock.ts";
import { CHECK_SAMPLES, CHECK_STEPS, FALSE_ALONE_FIX, STAGES, STAGE_FIXES, analyzeAndSynthesizeQuintModule, checksState, isConstantRule, judgedDigests, namedUnstepped, nextStep, ruleCitations, stageFix, type StageName, type StageOutcome } from "./spec-pipeline.ts";
import { REGISTRY_FILE } from "./spec-registry.ts";
import { DOT_LABELS, STATUS_VERSION, dotOf } from "./status-contract.ts";
import type { CheckInfo, Counts, NextStep, Problem, RepoDot, RepoDotFields, RepoRef, RepoState, RepoStatus, RuleOutcome, RuleStatus, SetupStatus, SetupStep, SpecStatus, StageLine, StageStatus, StatusError, Step, StepState, StoryStatus, TestLine } from "./status-contract.ts";
import { hideHome } from "./toolchains.ts";
import { SETUP_SCRIPT_TOOLCHAINS, loadRegistry, type Check, type LoadedRegistry } from "./verification.ts";

export type StatusOptions = {
  /** The clock; the tests fix it. */
  readonly now?: Date;
  /** The run log's folder; by default stateDir(). */
  readonly stateDir?: string;
  /** How many test files a citation scan reads; the tests lower it. */
  readonly testFileLimit?: number;
};

export type SetupOptions = StatusOptions & {
  /** Probe this machine's tools; by default this store's, with the answer kept for 30 s. */
  readonly probe?: () => Promise<ReadonlyArray<Check>>;
  /** Probe again instead of using a kept answer. */
  readonly fresh?: boolean;
  /** This store's folder, which the install command names. */
  readonly store?: string;
};

const CHECK_ROUTE = "#/home?details=check";
const MAX_PROBLEMS = 50;
const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;
const sentence = (words: string): string => `${words.charAt(0).toUpperCase()}${words.slice(1)}.`;
/** A `#/spec` route; the parameters keep the order given. */
const specRoute = (params: Record<string, string>): string => `#/spec?${new URLSearchParams(params)}`;

// ── the run log ─────────────────────────────────────────────────────────────────────

// As the console's event server judges a run (MAX_OPEN_MS in run-events.ts): a started run is
// going while its process lives, and for at most two hours.
const OPEN_RUN_MS = 2 * 60 * 60 * 1000;

/** Every run record on this machine, by checked folder, oldest first: the rotated log, then the current one. */
function readRunLog(dir: string): Map<string, RunRecord[]> {
  const file = runLogPath(dir);
  const folders = new Map<string, string>();
  const byRepo = new Map<string, RunRecord[]>();
  for (const log of [`${file}.1`, file]) {
    let text = "";
    try {
      text = readFileSync(log, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      // As the event server reads it: a line too long to be a record, or not one, is passed over.
      const record = line && line.length <= MAX_RECORD_BYTES ? parseRecord(line) : undefined;
      if (!record) continue;
      let folder = folders.get(record.repo);
      if (folder === undefined) folders.set(record.repo, (folder = canonicalRepo(record.repo)));
      const known = byRepo.get(folder);
      if (known) known.push(record);
      else byRepo.set(folder, [record]);
    }
  }
  return byRepo;
}

type History = {
  readonly state: CheckInfo["state"];
  /** The newest finished run that says how the repository stood. */
  readonly last?: RunRecord;
  /** The newest terminal check of the whole registry, then each filtered one since, oldest first. */
  readonly registry: ReadonlyArray<RunRecord>;
  readonly running?: RunRecord;
  /** A run stopped or threw after the last complete one. */
  readonly stopped: boolean;
};

const sourceOf = (record: RunRecord): "cli" | "console" => (record.source === "console" ? "console" : "cli");

/**
 * What a finished record says. complete: it holds stages or a whole-registry check, or it is a
 * terminal check that failed without saying more. partial: a terminal check of part of the
 * registry in a repository without literate specs, which never replaces a complete one.
 * stopped: interrupted, or a console run that threw. silent: a pass with nothing to say.
 */
function ending(record: RunRecord): "complete" | "partial" | "stopped" | "silent" {
  if (record.status === "stopped") return "stopped";
  if ((Array.isArray(record.stages) && record.stages.length > 0) || Array.isArray(record.checks)) return "complete";
  if (Array.isArray(record.partial)) return "partial";
  if (record.status === "ok") return "silent";
  return sourceOf(record) === "console" ? "stopped" : "complete";
}

function runHistory(records: ReadonlyArray<RunRecord>, now: Date): History {
  const finished = new Set(records.filter((record) => record.type === "check.finished").map((record) => record.run));
  const ends: Array<{ readonly at: number; readonly kind: "complete" | "partial" | "stopped"; readonly record: RunRecord }> = [];
  const open: Array<{ readonly at: number; readonly record: RunRecord }> = [];
  for (const record of records) {
    const at = Date.parse(record.at) || 0;
    if (record.type === "check.finished") {
      const kind = ending(record);
      if (kind !== "silent") ends.push({ at, kind, record });
    } else if (!finished.has(record.run)) {
      if (processAlive(record.pid) && !(now.getTime() - at > OPEN_RUN_MS)) open.push({ at, record });
      // Its process ended without saying how, as after a kill.
      else ends.push({ at, kind: "stopped", record });
    }
  }
  // A stable sort: records of one moment keep their order in the log.
  ends.sort((a, b) => a.at - b.at);
  open.sort((a, b) => a.at - b.at);
  // A filtered check never stands for a whole one: it does not make up for one that stopped.
  const whole = ends.filter((end) => end.kind !== "partial").at(-1);
  const running = open.at(-1)?.record;
  const last = ends.filter((end) => end.kind === "complete").at(-1)?.record;
  const reports = ends.map((end) => end.record).filter((record) => Array.isArray(record.checks) || Array.isArray(record.partial));
  const registry = reports.slice(Math.max(0, reports.map((record) => Array.isArray(record.checks)).lastIndexOf(true)));
  const stopped = whole?.kind === "stopped";
  return {
    state: running ? "running" : stopped ? "stopped" : ends.length > 0 ? "done" : "never",
    ...(last ? { last } : {}),
    registry,
    ...(running ? { running } : {}),
    stopped,
  };
}

type Clean = (text: unknown, limit: number) => string;

const STAGE_TITLES = new Map<string, string>(CHECK_STAGES.map((stage) => [stage.id, stage.title]));
const stageStatus = (value: unknown): StageStatus => (value === "ok" || value === "warn" || value === "skipped" ? value : "error");

/** The stages a record holds, as it wrote them; a field that is not a stage is left out. */
function recordedStages(record: RunRecord | undefined): Array<{ readonly stage: StageName; readonly status: StageStatus; readonly reason: string }> {
  const entries = Array.isArray(record?.stages) ? record.stages : [];
  return entries.flatMap((entry) => (entry && STAGE_TITLES.has(entry.stage) ? [{ stage: entry.stage as StageName, status: stageStatus(entry.status), reason: String(entry.reason ?? "") }] : []));
}

/** All ten stages in pipeline order, for a finished record. */
function stageLines(record: RunRecord, clean: Clean): StageLine[] {
  const recorded = recordedStages(record);
  // A terminal run of a repository without literate specs records only registry results.
  const absent = recorded.length === 0 ? "No literate specs" : "Not run";
  return STAGES.map((stage) => {
    const found = recorded.find((entry) => entry.stage === stage);
    const title = STAGE_TITLES.get(stage) ?? stage;
    return found ? { stage, title, status: found.status, reason: clean(found.reason, 600) } : { stage, title, status: "skipped" as const, reason: absent };
  });
}

/** An entry that did not run (planned, or its tool missing) reads as skipped. */
const testStatus = (value: unknown): StageStatus => (value === "ok" || value === "warn" || value === "error" ? value : "skipped");
/** A registry result that did not pass: a failure, or an advisory entry that failed or did not run. */
const unpassedTest = (status: StageStatus): boolean => status === "error" || status === "warn";

/** A record's registry results, of a whole check or of a filtered one. */
function testLines(record: RunRecord, clean: Clean): TestLine[] {
  const checks = Array.isArray(record.checks) ? record.checks : Array.isArray(record.partial) ? record.partial : [];
  return checks.flatMap((check) => {
    if (!check || typeof check.id !== "string") return [];
    const gate = check.gate === "advisory" || check.gate === "required" ? { gate: check.gate as "advisory" | "required" } : {};
    return [{ id: clean(check.id, 120), status: testStatus(check.status), detail: clean(check.detail, 200), ...(typeof check.command === "string" && check.command ? { command: clean(check.command, 200) } : {}), ...gate }];
  });
}

/** How many registry results of a status the run had, or the lines kept when it kept them all. */
function testCount(record: RunRecord, lines: ReadonlyArray<TestLine>, status: StageStatus): number {
  const totals = record.check_totals;
  if (!totals || typeof totals !== "object") return lines.filter((line) => line.status === status).length;
  return Object.entries(totals).reduce((sum, [raw, count]) => sum + (testStatus(raw) === status && typeof count === "number" ? count : 0), 0);
}

/**
 * What counted, then what failed when nothing counted says so: a failed run never sums up as
 * passed. A registry result that warned is an advisory entry that did not pass.
 */
function summaryOf(count: (status: StageStatus) => number, unsaid?: "command" | "check", registry = false): string {
  const warned = registry ? "not passed (advisory)" : count("warn") === 1 ? "warning" : "warnings";
  const tallies = [[count("ok"), "passed"], [count("error"), "failed"], [count("warn"), warned], [count("skipped"), "skipped"]] as const;
  const parts = tallies.filter(([n]) => n > 0).map(([n, words]) => `${n} ${words}`);
  if (unsaid) parts.push(unsaid === "command" ? "the command failed" : "a check failed");
  const words = parts.join(" · ") || "Nothing ran";
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/**
 * How a failed run's failure shows when none of its stages or registry results does: "command"
 * for a filtered check, which failed on what it was asked, such as an --only that names nothing.
 */
function unsaidFailure(record: RunRecord, stages: ReadonlyArray<StageLine>, clean: Clean): "command" | "check" | undefined {
  if (record.status !== "error" || stages.some((line) => line.status === "error") || testCount(record, testLines(record, clean), "error") > 0) return undefined;
  return Array.isArray(record.partial) ? "command" : "check";
}

/** The lines about the registry and the toolchains file, which every terminal check reads again. */
const REGISTRY_LINE = /^(?:registry|toolchains)(?:\.|$)/u;

type Standing = {
  readonly info?: NonNullable<CheckInfo["tests"]>;
  /** The lines of checks that looked at the specs and the registry as they are now. */
  readonly current: ReadonlyArray<TestLine>;
  /** Failed results those checks counted but kept no line for. */
  readonly unlisted: number;
};

/**
 * The terminal's registry results as they stand: the newest check of the whole registry, overlaid
 * with each filtered one since, which replaces what it read again and keeps the rest.
 */
function standingTests(reports: ReadonlyArray<RunRecord>, changed: (record: RunRecord) => boolean, clean: Clean): Standing {
  let results: Array<{ readonly line: TestLine; readonly record: RunRecord }> = [];
  let unlisted = 0;
  for (const record of reports) {
    const lines = testLines(record, clean);
    // An entry that ran again replaces its result and its acceptance.
    const replaced = new Set(lines.flatMap((line) => (line.id.startsWith("spec.") ? [line.id, `acceptance.${line.id.slice("spec.".length)}`] : [line.id])));
    results = [...results.filter((result) => !replaced.has(result.line.id) && !REGISTRY_LINE.test(result.line.id)), ...lines.map((line) => ({ line, record }))];
    if (!changed(record)) unlisted += Math.max(0, testCount(record, lines, "error") + testCount(record, lines, "warn") - lines.filter((line) => unpassedTest(line.status)).length);
  }
  // Dated by the newest check that still shows, or by the whole one when nothing does.
  const newest = reports.filter((record, index) => (index === 0 && Array.isArray(record.checks)) || results.some((result) => result.record === record)).at(-1);
  const stale = results.length > 0 ? results.some((result) => changed(result.record)) : newest !== undefined && changed(newest);
  return {
    ...(newest ? { info: { at: clean(newest.at, 40), stale, lines: results.map((result) => result.line) } } : {}),
    current: results.filter((result) => !changed(result.record)).map((result) => result.line),
    unlisted,
  };
}

function typecheckedBy(record: RunRecord): boolean {
  if (typeof record.typechecked === "boolean") return record.typechecked;
  const model = recordedStages(record).find((stage) => stage.stage === "model");
  return model?.status === "ok" && model.reason.endsWith("and typechecked");
}

// ── rule outcomes ───────────────────────────────────────────────────────────────────

/** How the why of a rule that reads a `const` with no value ends, whichever constant it names. */
const NO_VALUE_WHY = "a `const` with no value.";

const WHY = {
  definition: "A definition: it typechecks.",
  never: "Not checked yet.",
  changed: "Changed since the last check.",
  skipped: "Skipped on the last check.",
  untyped: "Not checked: the model was not typechecked.",
  unrunnable: "The check could not run it.",
  unstarted: "Not checked: no run took a step, so only the initial state was seen.",
  stuck: "Not reached: no run took a step.",
  atStart: "Not checked: it holds in the initial state, so no event is needed to reach it.",
  silent: "Not checked: Quint ended without saying what it checked.",
  valueless: `Not checked: it reads ${NO_VALUE_WHY}`,
  unrun: "The check does not run this kind of rule yet.",
  unstepped: "Not run: the check cannot step this spec's model.",
  constant: "True without a step.",
  falsehood: "False without a step.",
  words: "Words only: nothing for the check to run.",
  again: "Run the check again to see which rule broke.",
  kept: "The run log keeps only some failures: agentctl spec check lists the rest.",
  timeout: "Timed out after 60 s.",
} as const;

/** Declarations that define the model: they hold once the model typechecks. */
const DEFINITIONS: ReadonlySet<QuintRole> = new Set(["type", "secret-type", "initial", "transition", "guard", "helper", "opaque", "values", "weight", "import"]);

type Evidence = {
  readonly record?: RunRecord;
  readonly stages: ReadonlyMap<StageName, StageStatus>;
  readonly reasons: ReadonlyMap<StageName, string>;
  readonly typechecked: boolean;
  /** The properties that did not hold; undefined for a record written before they were kept. */
  readonly failures?: ReadonlyMap<string, RunRule>;
  /** Some failures did not fit in the record. */
  readonly cut: boolean;
  /** Why the check cannot vouch for the spec being judged: it changed since, or the check never saw it. */
  readonly unjudged?: string;
  readonly samples: number;
  readonly steps: number;
};

const failureKey = (spec: string, kind: string, decl: string): string => `${spec}\0${kind}\0${decl}`;

function evidenceOf(record: RunRecord | undefined): Evidence {
  const failures = Array.isArray(record?.rules) ? new Map(record.rules.filter(Boolean).map((rule) => [failureKey(rule.spec, rule.kind, rule.decl), rule])) : undefined;
  return {
    ...(record ? { record } : {}),
    stages: new Map(recordedStages(record).map((stage) => [stage.stage, stage.status])),
    reasons: new Map(recordedStages(record).map((stage) => [stage.stage, stage.reason])),
    typechecked: record ? typecheckedBy(record) : false,
    ...(failures ? { failures } : {}),
    cut: record?.rules_cut === true,
    samples: typeof record?.samples === "number" ? record.samples : CHECK_SAMPLES,
    steps: typeof record?.steps === "number" ? record.steps : CHECK_STEPS,
  };
}

/** `fix`: what to do when the stage's own fix does not fit. */
type Judged = { readonly outcome: RuleOutcome; readonly why: string; readonly seed?: string; readonly fix?: string };
const unchecked = (why: string): Judged => ({ outcome: "unchecked", why });

/** Why a rule that reads a `const` with no value is not checked, naming the constant where the run log does. */
function valueless(detail: unknown): string {
  const name = typeof detail === "string" ? /^reads `([^`]+)`, a `const`/u.exec(detail)?.[1] : undefined;
  return name === undefined ? WHY.valueless : `Not checked: it reads \`${name}\`, ${NO_VALUE_WHY}`;
}

/**
 * Why the last check's silence about a spec proves nothing: its Quint changed since, or the
 * check never saw it. A record that keeps no digests is read as it stands.
 */
function unjudged(record: RunRecord | undefined, file: string, digest: string, moved: boolean): string | undefined {
  const judged = record?.modules;
  if (!judged || typeof judged !== "object") return undefined;
  if (!Object.hasOwn(judged, file)) return moved ? WHY.never : undefined;
  return judged[file] === digest ? undefined : WHY.changed;
}

function definitionOutcome(evidence: Evidence): Judged {
  if (!evidence.record) return unchecked(WHY.never);
  if (evidence.unjudged) return unchecked(evidence.unjudged);
  // Only a typecheck proves a definition.
  if (evidence.stages.get("model") !== "ok") return unchecked(WHY.skipped);
  return evidence.typechecked ? { outcome: "holds", why: WHY.definition } : unchecked(WHY.untyped);
}

function propertyOutcome(file: string, decl: string, kind: "always" | "sometimes", evidence: Evidence, model: Runnable): Judged {
  if (!evidence.record) return unchecked(WHY.never);
  const constant = model.constants.has(decl);
  // A goal reached without some transition is still reached; an invariant held without it is not.
  // A constant needs no step, so only a record that says its spec could not be stepped left it
  // out; beside rules of its kind over the state, which a run could not step, it still ran.
  const overState = [...model[kind]].some((name) => !model.constants.has(name));
  const gap = model.gap !== undefined && (constant ? namedUnstepped(evidence.reasons.get(kind) ?? "", file) && !overState : kind === "always" || !model.machine) ? model.gap : undefined;
  const failure = evidence.failures?.get(failureKey(file, kind, decl));
  const runs = `${evidence.samples} simulated runs of up to ${evidence.steps} steps.`;
  if (failure) {
    const outcome = kind === "always" ? "broken" : "unreached";
    // An invariant no step was taken against, or a run that said nothing, breaks no rule.
    if (failure.status === "unknown") return unchecked(WHY.silent);
    if (failure.status === "no-value") return unchecked(valueless(failure.detail));
    // A goal true before any event ran shows nothing about them.
    if (failure.status === "at-start") return unchecked(WHY.atStart);
    if (failure.status === "no-step") return kind === "always" ? unchecked(WHY.unstarted) : { outcome, why: WHY.stuck };
    if (failure.status === "timeout") return { outcome, why: WHY.timeout };
    if (failure.status === "error") return { outcome, why: WHY.unrunnable };
    if (constant && !model.machine) return { outcome, why: WHY.falsehood, fix: FALSE_ALONE_FIX };
    if (kind === "sometimes") return { outcome, why: model.gap === undefined ? `Not reached in ${runs}` : `Not reached in ${runs} ${sentence(model.gap)}` };
    const seed = typeof failure.seed === "string" && SEED.test(failure.seed) ? failure.seed : undefined;
    return { outcome, why: seed ? `Broke on a simulated run. Seed ${seed}.` : "Broke on a simulated run.", ...(seed ? { seed } : {}) };
  }
  // A recorded failure stands, as a stale problem; a silence about changed Quint does not.
  if (evidence.unjudged) return unchecked(evidence.unjudged);
  const stage = evidence.stages.get(kind);
  if (stage === undefined || stage === "skipped") return unchecked(WHY.skipped);
  if (gap !== undefined) return unchecked(`${WHY.unstepped} ${sentence(gap)}`);
  // A record that does not say which property failed proves one only when its stage passed.
  if (stage !== "ok" && evidence.cut) return unchecked(WHY.kept);
  if (stage !== "ok" && !evidence.failures) return unchecked(WHY.again);
  if (constant && !model.machine) return { outcome: "holds", why: WHY.constant };
  return { outcome: "holds", why: kind === "always" ? `Held on ${runs}` : "Reached on a simulated run." };
}

type Runnable = {
  readonly always: ReadonlySet<string>;
  readonly sometimes: ReadonlySet<string>;
  /** The synthesis has a machine to run, and what keeps a run from taking all of its transitions. */
  readonly machine: boolean;
  readonly gap?: string;
  /** Those over nothing. */
  readonly constants: ReadonlySet<string>;
};

/** The `always*` and `sometimes*` declarations over nothing or the state, which a run of the model checks. */
function runnableProperties(spec: LiterateSpec): Runnable {
  try {
    const synth = analyzeAndSynthesizeQuintModule(spec);
    const checked = (role: "always" | "sometimes") => new Set(spec.declarations.filter((decl) => decl.role === role && checksState(decl, synth.stateType)).map((decl) => decl.name));
    return { always: checked("always"), sometimes: checked("sometimes"), machine: synth.hasMachine, ...(synth.gap ? { gap: synth.gap } : {}), constants: new Set(spec.declarations.filter(isConstantRule).map((decl) => decl.name)) };
  } catch {
    return { always: new Set(), sometimes: new Set(), machine: false, constants: new Set() };
  }
}

/**
 * `named`: the stages whose failures this rule shows as its own problem. `silent`: those with a
 * recorded property that checked nothing, which only the stage's problem shows.
 */
type JudgedRule = { readonly status: Omit<RuleStatus, "cited_by">; readonly rule: LiterateRule; readonly byDefinition: boolean; readonly named: ReadonlyArray<"always" | "sometimes">; readonly silent: ReadonlyArray<"always" | "sometimes">; readonly fix?: string };

const WORST: Readonly<Record<RuleOutcome, number>> = { broken: 0, unreached: 1, unchecked: 2, holds: 3 };

/** A rule's outcome is its worst declaration's; among equals, a property speaks before a definition. */
function judgeRule(spec: LiterateSpec, rule: LiterateRule, runnable: Runnable, evidence: Evidence): JudgedRule {
  const judged = rule.declarations.map((decl) => {
    if (DEFINITIONS.has(decl.role)) return { decl: decl.name, kind: undefined, ...definitionOutcome(evidence) };
    const kind = decl.role === "always" && runnable.always.has(decl.name) ? ("always" as const) : decl.role === "sometimes" && runnable.sometimes.has(decl.name) ? ("sometimes" as const) : undefined;
    return kind ? { decl: decl.name, kind, ...propertyOutcome(spec.file, decl.name, kind, evidence, runnable) } : { decl: decl.name, kind, ...unchecked(WHY.unrun) };
  });
  judged.sort((a, b) => WORST[a.outcome] - WORST[b.outcome] || Number(Boolean(b.kind)) - Number(Boolean(a.kind)));
  const worst = judged[0] ?? { decl: "", ...unchecked(WHY.words) };
  const shows = (outcome: RuleOutcome): boolean => outcome === "broken" || outcome === "unreached";
  const recorded = judged.flatMap((item) => (item.kind && evidence.failures?.has(failureKey(spec.file, item.kind, item.decl)) ? [{ kind: item.kind, outcome: item.outcome }] : []));
  const failed = shows(worst.outcome);
  return {
    rule,
    byDefinition: worst.outcome === "holds" && rule.declarations.every((decl) => DEFINITIONS.has(decl.role)),
    named: recorded.filter((item) => shows(item.outcome)).map((item) => item.kind),
    silent: recorded.filter((item) => !shows(item.outcome)).map((item) => item.kind),
    ...(worst.fix ? { fix: worst.fix } : {}),
    status: {
      key: rule.key,
      heading: rule.heading,
      story: storyTitle(rule.story),
      line: rule.line,
      outcome: worst.outcome,
      why: worst.why,
      ...(failed ? { property: worst.decl } : {}),
      ...(worst.seed ? { seed: worst.seed } : {}),
    },
  };
}

const storyTitle = (heading: string): string => heading.replace(/^Story:\s*/u, "");

type JudgedSpec = { readonly spec: LiterateSpec; readonly rules: ReadonlyArray<JudgedRule>; readonly stories: ReadonlyArray<StoryStatus>; readonly cited: ReadonlyMap<LiterateRule, string[]> };

function judgeSpec(spec: LiterateSpec, evidence: Evidence, cited: ReadonlyMap<LiterateRule, string[]>): JudgedSpec {
  const runnable = runnableProperties(spec);
  return {
    spec,
    rules: spec.rules.map((rule) => judgeRule(spec, rule, runnable, evidence)),
    stories: spec.stories.map((story) => ({ title: storyTitle(story.title), line: story.line, rules: story.rules.length, tested: story.rules.length > 0 && story.rules.every((rule) => cited.has(rule)) })),
    cited,
  };
}

// ── counts ──────────────────────────────────────────────────────────────────────────

function ruleCounts(rules: ReadonlyArray<JudgedRule>, checked: boolean): Counts["rules"] {
  const count = (...outcomes: RuleOutcome[]): number => rules.filter((rule) => outcomes.includes(rule.status.outcome)).length;
  const total = rules.length;
  const hold = count("holds");
  const broken = count("broken", "unreached");
  const open = count("unchecked");
  const definitions = rules.filter((rule) => rule.byDefinition).length;
  const label = total === 0 ? "No rules yet" : checked ? `${hold} of ${total} hold` : `${plural(total, "rule")}, not checked yet`;
  const sub = [broken ? `${broken} broken` : "", checked && open ? `${open} not checked` : "", definitions ? `${definitions} by definition` : ""].filter(Boolean).join(" · ");
  return { label, ...(sub ? { sub } : {}), total, hold, broken, unchecked: open };
}

/** What a citation scan that left files unread says; the web and terminal consoles look for "only the first". */
const firstFilesRead = (files: number): string => `only the first ${files.toLocaleString("en-US")} test ${files === 1 ? "file was" : "files were"} read`;

function storyCounts(stories: ReadonlyArray<StoryStatus>, cut?: number): Counts["stories"] {
  const total = stories.length;
  const tested = stories.filter((story) => story.tested).length;
  const without = total - tested;
  const sub = without ? [`${plural(without, "story", "stories")} without a test`, ...(cut === undefined ? [] : [firstFilesRead(cut)])].join(" · ") : "";
  return { label: total === 0 ? "No stories yet" : `${tested} of ${total} tested`, ...(sub ? { sub } : {}), total, tested };
}

/**
 * The literate specs' sign-off, and the frontmatter specs' acceptances: a spec none covers as
 * it is keeps the repository from reading as signed off.
 */
function signoffCounts(waiting: number, lock: boolean, accepted = 0, unaccepted = 0): Counts["signoff"] {
  const specs = `${plural(unaccepted, "spec")} not accepted`;
  const label = waiting ? `${plural(waiting, "change")} waiting` : unaccepted ? specs : lock || accepted ? "Signed off" : "Nothing to sign off";
  const sub = waiting && !lock ? "Never signed off" : waiting && unaccepted ? specs : undefined;
  return { label, ...(sub ? { sub } : {}), waiting, lock, ...(accepted ? { accepted } : {}), ...(unaccepted ? { unaccepted } : {}) };
}

/** The notes on the prototypes the console lists, and the first prototype with an open one. */
function noteCounts(path: string, id: string): { readonly counts: Counts["notes"]; readonly first?: string } {
  const body = prototypesAt(path, id).body as { prototypes?: ReadonlyArray<{ name: string }>; notes?: ReadonlyArray<{ prototype: string; status: string }> };
  const names = (body.prototypes ?? []).map((prototype) => prototype.name);
  const notes = (body.notes ?? []).filter((note) => names.includes(note.prototype));
  const open = notes.filter((note) => note.status === "open");
  const done = notes.length - open.length;
  const label = names.length === 0 ? "No prototypes" : open.length === 0 ? "None open" : names.length === 1 ? `${open.length} open on the prototype` : `${open.length} open on ${names.length} prototypes`;
  const first = names.find((name) => open.some((note) => note.prototype === name));
  return { counts: { label, ...(done ? { sub: `${done} done` } : {}), open: open.length, done, prototypes: names.length }, ...(first ? { first } : {}) };
}

// ── what is read ────────────────────────────────────────────────────────────────────

/** The settings of a repository whose own settings file is not read. */
const UNREAD_SETTINGS: XConfig = { specDir: "spec", exclude: [], owners: {}, mode: "typescript", cacheDir: ".spec-cache", stages: {}, source: "default" };

type Sources = {
  readonly loaded: LoadedLiterateSpecs;
  readonly ledger: ReturnType<typeof diffAgainstLock>;
  readonly ledgerRead: boolean;
  readonly registry: LoadedRegistry;
};

/**
 * The literate specs, the sign-off ledger and the check registry of a repository. A file of
 * theirs that is outside the repository or in .git is not opened, and is listed as a problem.
 */
function readSources(path: string): Sources {
  const settings = unreadable(path, SPEC_CONFIG_FILES);
  const found: LoadedLiterateSpecs = settings ? { config: UNREAD_SETTINGS, specs: [], issues: [], files: [] } : loadLiterateSpecs(path);
  const lock = settings ?? unreadable(path, [lockFilePath(path, found.config)]);
  const checks = unreadable(path, [REGISTRY_FILE]);
  const unread = [
    ...(settings ? [{ ...settings, so: "no spec here is read" }] : lock ? [{ ...lock, so: "the sign-off is not read" }] : []),
    ...(checks ? [{ ...checks, so: "its checks are not read" }] : []),
  ].map((item): LiterateIssue => ({ file: item.file, path: "", message: `${item.reason}, so ${item.so}` }));
  return {
    loaded: { ...found, issues: [...found.issues, ...unread] },
    ledger: lock ? { lockPresent: false, findings: [] } : diffAgainstLock(path),
    ledgerRead: !lock,
    registry: checks ? { file: join(path, REGISTRY_FILE), missing: true } : loadRegistry(path),
  };
}

// ── problems ────────────────────────────────────────────────────────────────────────

const TEST_FIX = "Fix it, then run `agentctl spec check` in a terminal: the console's check does not run the registry's checks.";
/** An advisory entry's result never fails the check, so nothing else would say it did not pass. */
const ADVISORY_FIX = "Its gate is advisory, so it does not fail the check or CI, and it has not passed. Fix it, then run `agentctl spec check` in a terminal: the console's check does not run the registry's checks.";
/** The command a failing stage names; the other stages name none, and never `--unproved`. */
const STAGE_COMMANDS: Partial<Record<StageName, string>> = { model: "agentctl spec check --repo .", types: "npx tsc --noEmit", replay: "agentctl spec gen --repo ." };
/** What a spec that cannot be read as written names: it lists each such issue without running a check. */
const ISSUE_COMMAND = "agentctl spec stories --repo .";

function issueProblems(issues: ReadonlyArray<LiterateIssue>, listed: ReadonlySet<string>, clean: Clean): Problem[] {
  return issues.map((issue) => {
    const spec = listed.has(issue.file) ? issue.file : undefined;
    const file = clean(issue.file, 300);
    const where = issue.line === undefined ? `${file}.` : spec ? `Line ${issue.line}.` : `${file}, line ${issue.line}.`;
    return {
      id: `issue:${file}:${issue.line ?? 0}`,
      kind: "issue" as const,
      ...(spec ? { spec } : {}),
      title: clean(issue.message, 600),
      detail: where,
      fix: STAGE_FIXES.model.error,
      command: ISSUE_COMMAND,
      route: specRoute(spec ? { spec, tab: "problems" } : { tab: "problems" }),
      stale: false,
    };
  });
}

function propertyProblem(file: string, rule: JudgedRule, kind: "rule" | "goal", stale: boolean): Problem {
  const { key, heading, why, seed } = rule.status;
  return {
    id: `${kind}:${file}#${key}`,
    kind,
    spec: file,
    rule: key,
    title: heading,
    detail: why,
    fix: rule.fix ?? (kind === "rule" ? STAGE_FIXES.always.error : STAGE_FIXES.sometimes.error),
    ...(seed ? { seed } : {}),
    command: "agentctl spec check",
    route: specRoute({ spec: file, tab: "rules", rule: key, ...(kind === "rule" && seed ? { replay: seed } : { try: "1" }) }),
    stale,
  };
}

/** The stages of the last check that failed or warned and that no other problem or step covers. */
function stageProblems(lines: ReadonlyArray<StageLine>, covered: ReadonlySet<string>, stale: boolean): Problem[] {
  return lines.flatMap((line) => {
    const stage = line.stage as StageName;
    // Waiting changes belong to Sign off, and tests that cite nothing to the untested state.
    if ((line.status !== "error" && line.status !== "warn") || stage === "review" || (stage === "tests" && line.status === "warn") || covered.has(stage)) return [];
    const fix = stageFix(stage, line.status, line.reason);
    const command = STAGE_COMMANDS[stage];
    return [{ id: `stage:${stage}`, kind: "stage" as const, title: `${line.title} ${line.status === "error" ? "failed" : "needs a look"}`, detail: line.reason, fix, ...(command ? { command } : {}), route: CHECK_ROUTE, stale }];
  });
}

function testProblems(lines: ReadonlyArray<TestLine>): Problem[] {
  return lines.filter((line) => unpassedTest(line.status)).map((line) => {
    const advisory = line.status === "warn";
    const what = line.detail.startsWith("not run:") ? "did not run" : "failed";
    return { id: `test:${line.id}`, kind: "test" as const, title: `${line.id} ${what}${advisory ? " (advisory)" : ""}`, detail: line.detail.split("\n")[0], fix: advisory ? ADVISORY_FIX : TEST_FIX, command: "agentctl spec check", route: CHECK_ROUTE, stale: false };
  });
}

/** Ids stay unique when two problems share a line or a rule heading. */
function numbered(problems: ReadonlyArray<Problem>): Problem[] {
  const seen = new Map<string, number>();
  return problems.map((problem) => {
    const count = (seen.get(problem.id) ?? 0) + 1;
    seen.set(problem.id, count);
    return count === 1 ? problem : { ...problem, id: `${problem.id}:${count}` };
  });
}

// ── the state, the next step and the stepper ────────────────────────────────────────

type Facts = {
  readonly history: History;
  readonly stale: boolean;
  readonly noSpecs: boolean;
  /** No registry: the check reads it first and fails without it, so it comes before a spec. */
  readonly noRegistry: boolean;
  readonly issues: number;
  readonly specs: number;
  /** Some spec has Quint for the check to typecheck. */
  readonly typecheckable: boolean;
  readonly problems: ReadonlyArray<Problem>;
  /** Failed registry results the terminal's checks counted but had no line for. */
  readonly unlisted: number;
  /** The last check failed and nothing it recorded says how. */
  readonly unexplained: boolean;
  readonly counts: Counts;
  readonly stageLines: ReadonlyArray<StageLine>;
  readonly untestedSpec?: string;
  /** Some test files were not read, so a story without a citation may have one: how many were read. */
  readonly cut?: number;
  readonly waitingSpec?: string;
  readonly firstSpec?: string;
  readonly openPrototype?: string;
  /** The checkout takes no writes, its spec folder included (readOnlyReason). */
  readonly readOnly: boolean;
  /** Frontmatter specs no acceptance covers as they are, which the frozen check fails on. */
  readonly unaccepted: ReadonlyArray<UnacceptedSpec>;
};

type Row = { readonly state: RepoState; readonly next: NextStep; readonly check: { readonly state: StepState; readonly detail: string } };

/** The states, tried in order; the first that applies wins. */
function decide(facts: Facts): Row {
  const { history, counts, problems } = facts;
  const untested = counts.stories.total - counts.stories.tested;
  const runCheck = (detail: string): NextStep => ({ id: "check", label: "Run check", detail, route: CHECK_ROUTE, action: "run-check", command: "agentctl spec check" });
  // A problem in a spec opens that spec's Problems tab; a failed stage or test, Check details.
  const fix = (): Row => {
    const first = problems[0];
    const route = first.kind === "stage" || first.kind === "test" ? first.route : specRoute({ ...(first.spec ? { spec: first.spec } : {}), tab: "problems" });
    const all = problems.length + facts.unlisted;
    return {
      state: "failing",
      next: { id: "fix", label: `Fix ${plural(all, "problem")}`, detail: first.title, route, command: "agentctl spec check" },
      check: { state: "error", detail: plural(all, "problem") },
    };
  };
  const done = { state: "done" as const, detail: counts.rules.total ? `${counts.rules.hold} of ${counts.rules.total} rules hold` : "No failures" };
  const stoppedLast = "The last check stopped before it finished.";
  if (history.running) {
    return {
      state: "running",
      next: { id: "running", label: "Checking…", detail: sourceOf(history.running) === "console" ? "Started in the console." : "Started in a terminal.", route: CHECK_ROUTE },
      check: { state: "running", detail: "Checking now" },
    };
  }
  if (facts.noSpecs) {
    return {
      state: "no-specs",
      next: facts.readOnly
        ? { id: "write", label: "New app", detail: "No spec can be written here. Start a repository of your own from a blueprint.", route: "#/new" }
        : facts.noRegistry
          ? { id: "write", label: "Start the spec registry", detail: `The check reads ${REGISTRY_FILE} first, and fails until it is there. A spec comes next.`, route: specRoute({ tab: "coverage" }), command: "agentctl spec init --apply" }
          : { id: "write", label: "Write a spec", detail: "A spec holds the stories and rules the check tests.", route: "#/home", action: "new-spec", command: "agentctl spec new --name <area> --apply" },
      check: { state: "todo", detail: "Not checked yet" },
    };
  }
  if (facts.issues > 0) return fix();
  if (!history.last) {
    // A filtered check can fail before the repository was ever checked whole.
    if (problems.length > 0) return fix();
    return { state: "never-checked", next: runCheck(history.stopped ? stoppedLast : "This repository has not been checked yet."), check: { state: "todo", detail: history.stopped ? "The last check stopped" : "Not checked yet" } };
  }
  if (facts.stale) {
    return { state: "stale", next: runCheck(history.stopped ? stoppedLast : "The specs changed since the last check."), check: { state: "todo", detail: history.stopped ? "The last check stopped" : "Specs changed since the last check" } };
  }
  if (problems.length > 0) return fix();
  if (facts.unexplained) {
    return { state: "never-checked", next: runCheck("The last check failed without saying why."), check: { state: "todo", detail: "The last check failed" } };
  }
  // A machine without Quint parses the specs but runs nothing, which must never read as passing.
  if (facts.typecheckable && !typecheckedBy(history.last)) {
    return {
      state: "never-checked",
      next: { id: "check", label: "Set up tools", detail: "The last check could not run the model.", route: "#/setup?section=tools", command: "agentctl spec toolchains" },
      check: { state: "todo", detail: "Model not checked" },
    };
  }
  // A change waiting for sign-off fails the frozen check CI runs, so it comes before the stories
  // still to test. Nothing can be signed off or resolved in a repository the console cannot write into.
  const testing = untested > 0 && facts.cut === undefined ? { state: "current" as const, detail: `${counts.stories.tested} of ${counts.stories.total} stories tested` } : undefined;
  if (counts.signoff.waiting > 0 && !facts.readOnly) {
    return {
      state: "changes-waiting",
      next: { id: "review", label: `Review ${plural(counts.signoff.waiting, "change")}`, detail: "Read each change, then sign off.", route: specRoute({ ...(facts.waitingSpec ? { spec: facts.waitingSpec } : {}), view: "review" }), command: "agentctl review" },
      check: testing ?? done,
    };
  }
  // The console signs off literate specs only: a frontmatter spec is accepted in a terminal.
  const [unaccepted] = facts.unaccepted;
  if (unaccepted && !facts.readOnly) {
    return {
      state: "changes-waiting",
      next: { id: "review", label: `Accept ${plural(facts.unaccepted.length, "spec")}`, detail: `Spec ${unaccepted.id} ${unaccepted.detail}. Review it, then accept it in a terminal: \`agentctl spec accept --only ${unaccepted.id} --apply\`.`, route: CHECK_ROUTE, command: `agentctl spec review --only ${unaccepted.id}` },
      check: testing ?? done,
    };
  }
  // A story that reads as untested may be cited in a file the scan did not read.
  if (testing) {
    return {
      state: "untested",
      next: { id: "test", label: `Test ${plural(untested, "story", "stories")}`, detail: "Cite each rule in a test that checks it.", route: specRoute({ ...(facts.untestedSpec ? { spec: facts.untestedSpec } : {}), tab: "coverage" }) },
      check: testing,
    };
  }
  if (counts.notes.open > 0 && !facts.readOnly) {
    return {
      state: "notes-open",
      next: { id: "notes", label: `Resolve ${plural(counts.notes.open, "note")}`, detail: "Hand the open notes to an agent, then mark them done.", route: specRoute({ ...(facts.firstSpec ? { spec: facts.firstSpec } : {}), tab: "coverage", ...(facts.openPrototype ? { proto: facts.openPrototype } : {}) }) },
      check: done,
    };
  }
  // A skipped stage never counts as passed, and a run without stages passed none.
  const allPassed = facts.stageLines.length === STAGES.length && facts.stageLines.every((line) => line.status === "ok");
  const skipped = recordedStages(history.last).length === 0 ? 0 : facts.stageLines.filter((line) => line.status === "skipped").length;
  const unread = untested > 0 && facts.cut !== undefined ? ` ${sentence(firstFilesRead(facts.cut))}` : "";
  const held = [
    counts.signoff.waiting ? `${plural(counts.signoff.waiting, "change")} cannot be signed off` : "",
    counts.signoff.unaccepted ? `${plural(counts.signoff.unaccepted, "spec")} cannot be accepted` : "",
    counts.notes.open ? `${plural(counts.notes.open, "note")} cannot be resolved` : "",
  ].filter(Boolean);
  const lead = facts.readOnly && held.length ? `Read-only here: ${listOf(held)}.` : "Nothing to do.";
  return {
    state: "all-green",
    next: { id: "done", label: allPassed ? "All green" : "No failures", detail: `${lead}${skipped ? ` ${plural(skipped, "check")} skipped.` : ""}${unread}`, route: CHECK_ROUTE },
    check: done,
  };
}

function signoffStep(counts: Counts["signoff"], readOnly: boolean): Pick<Step, "state" | "detail"> {
  if (counts.waiting || counts.unaccepted) {
    const waiting = counts.waiting ? `${plural(counts.waiting, "change")} waiting` : `${plural(counts.unaccepted ?? 0, "spec")} not accepted`;
    return readOnly ? { state: "todo", detail: `${waiting} · read-only here` } : { state: "current", detail: waiting };
  }
  if (counts.lock || counts.accepted) return { state: "done", detail: "Signed off" };
  return { state: "todo", detail: readOnly ? "Read-only here" : "Nothing to sign off yet" };
}

function steps(facts: Facts, row: Row): RepoStatus["steps"] {
  const { counts } = facts;
  const write: Step = {
    id: "write",
    label: "Write",
    ...(facts.issues ? { state: "error" as const, detail: `${plural(facts.issues, "problem")} in the specs` }
      : facts.noSpecs ? { state: "todo" as const, detail: "No specs yet" }
      : facts.specs === 0 ? { state: "todo" as const, detail: "No literate specs" }
      : { state: "done" as const, detail: `${plural(facts.specs, "spec")}, ${plural(counts.rules.total, "rule")}` }),
  };
  const signoff: Step = { id: "signoff", label: "Sign off", ...signoffStep(counts.signoff, facts.readOnly) };
  return [write, { id: "check", label: "Check", ...row.check }, signoff];
}

// ── the status ──────────────────────────────────────────────────────────────────────

/** Where one checkout stands. `ref` names it as every payload does. */
export function repoStatus(path: string, ref: RepoRef, options: StatusOptions = {}): RepoStatus {
  return derive(path, ref, options.now ?? new Date(), readRunLog(options.stateDir ?? stateDir()), options.testFileLimit);
}

function derive(path: string, ref: RepoRef, now: Date, log: ReadonlyMap<string, ReadonlyArray<RunRecord>>, testFileLimit?: number): RepoStatus {
  const clean = scrubber(path);
  const { loaded, ledger, ledgerRead, registry } = readSources(path);
  const findings: ReadonlyArray<ReviewFinding> = ledger.findings;
  const history = runHistory(log.get(canonicalRepo(path)) ?? [], now);
  let fingerprint: string | undefined;
  const changedSince = (record: RunRecord | undefined): boolean => typeof record?.fingerprint === "string" && record.fingerprint !== (fingerprint ??= specFingerprint(path));
  const last = history.last;
  const stale = last !== undefined && (history.stopped || changedSince(last));

  const evidence = evidenceOf(last);
  const digests = judgedDigests(loaded.specs);
  const { cited, cut } = ruleCitations(path, loaded.specs, loaded.config, testFileLimit);
  const judged = loaded.specs.map((spec) => judgeSpec(spec, { ...evidence, unjudged: unjudged(last, spec.file, digests[spec.file], changedSince(last)) }, cited));
  const rules = judged.flatMap((item) => item.rules.map((rule) => ({ file: item.spec.file, rule })));
  const lines = last ? stageLines(last, clean) : [];
  const tests = standingTests(history.registry, changedSince, clean);
  const unsaid = last ? unsaidFailure(last, lines, clean) : undefined;

  const issues = issueProblems(loaded.issues, new Set(loaded.specs.map((spec) => spec.file)), clean);
  // A stage problem stays only when nothing above names what failed in it.
  const covered = new Set<string>(rules.flatMap((item) => item.rule.named));
  for (const kind of rules.flatMap((item) => item.rule.silent)) covered.delete(kind);
  if (issues.length > 0) covered.add("model");
  const problems = numbered([
    ...issues,
    ...rules.filter((item) => item.rule.status.outcome === "broken").map((item) => propertyProblem(item.file, item.rule, "rule", stale)),
    ...rules.filter((item) => item.rule.status.outcome === "unreached").map((item) => propertyProblem(item.file, item.rule, "goal", stale)),
    ...stageProblems(recordedStages(last).length ? lines : [], covered, stale),
    ...testProblems(tests.current),
  ]);

  const notes = noteCounts(path, ref.id);
  const acceptance = specAcceptance(path);
  const checked = last !== undefined;
  const counts: Counts = {
    rules: ruleCounts(rules.map((item) => item.rule), checked),
    stories: storyCounts(judged.flatMap((item) => item.stories), cut),
    signoff: ledgerRead ? signoffCounts(findings.length, ledger.lockPresent, acceptance.accepted, acceptance.unaccepted.length) : { label: "Not read", waiting: 0, lock: false },
    notes: notes.counts,
  };

  const specs: SpecStatus[] = judged.map((item) => {
    const file = item.spec.file;
    const specRules = ruleCounts(item.rules, checked);
    const stories = storyCounts(item.stories, cut);
    const waiting = findings.filter((finding) => finding.specFile === file).length;
    const mine = problems.filter((problem) => problem.spec === file).length;
    const unrun = item.rules.some((rule) => rule.status.why.startsWith(WHY.unstepped) || rule.status.why === WHY.unstarted || rule.status.why === WHY.atStart || rule.status.why === WHY.silent || rule.status.why.endsWith(NO_VALUE_WHY));
    const state = mine ? "failing" : !last || !typecheckedBy(last) ? "unchecked" : waiting || unrun || (stories.tested < stories.total && cut === undefined) || stale ? "attention" : "ok";
    return {
      file,
      title: item.spec.title,
      module: item.spec.moduleName,
      state,
      label: [mine ? plural(mine, "problem") : "", specRules.label, stories.label, waiting ? `${plural(waiting, "change")} waiting` : ""].filter(Boolean).join(" · "),
      rules: specRules,
      stories,
      waiting,
      problems: mine,
      route: specRoute({ spec: file, tab: mine ? "problems" : "rules" }),
      rule_status: item.rules.map((rule) => ({ ...rule.status, cited_by: item.cited.get(rule.rule) ?? [] })),
      story_status: item.stories,
    };
  });

  // A planned entry never runs, so a registry of plans alone, as spec init writes it, still waits for a spec.
  const entries = !("missing" in registry) && (!registry.decoded.ok || (registry.decoded.registry.spec ?? []).some((entry) => entry.status !== "planned"));
  const readOnly = readOnlyReason(path, loaded.config.specDir);
  const facts: Facts = {
    history,
    stale,
    noSpecs: loaded.specs.length === 0 && loaded.issues.length === 0 && findings.length === 0 && !entries,
    noRegistry: "missing" in registry,
    issues: issues.length,
    specs: loaded.specs.length,
    typecheckable: loaded.specs.some((spec) => spec.rules.some((rule) => rule.quintBlocks.length > 0)),
    problems,
    unlisted: tests.unlisted,
    unexplained: unsaid === "check",
    counts,
    stageLines: lines,
    untestedSpec: judged.find((item) => item.stories.some((story) => !story.tested))?.spec.file,
    ...(cut === undefined ? {} : { cut }),
    waitingSpec: specs.find((spec) => spec.waiting > 0)?.file,
    firstSpec: loaded.specs[0]?.file,
    openPrototype: notes.first,
    readOnly: readOnly !== undefined,
    unaccepted: acceptance.unaccepted,
  };
  const row = decide(facts);

  return {
    status: "ok",
    v: STATUS_VERSION,
    repo: ref,
    ...(readOnly ? { read_only: readOnly } : {}),
    generated_at: now.toISOString(),
    state: row.state,
    steps: steps(facts, row),
    counts,
    next: row.next,
    check: checkInfo(history, stale, lines, unsaid, tests.info, findings.length, clean),
    problems: problems.slice(0, MAX_PROBLEMS),
    specs,
    config: { spec_dir: loaded.config.specDir, mode: loaded.config.mode },
  };
}

/**
 * The pipeline's next step as the run recorded it. Signing off writes no record, so a step
 * that only asked for sign-off is taken again once nothing waits.
 */
function agentNext(record: RunRecord, waiting: number, clean: Clean): string | undefined {
  if (record.next?.stage === "review" && waiting === 0) {
    const stages: StageOutcome[] = recordedStages(record).map((stage) => (stage.stage === "review" ? { ...stage, status: "ok" } : stage));
    return clean(nextStep(stages).action, 2_000);
  }
  return typeof record.next?.action === "string" ? clean(record.next.action, 2_000) : undefined;
}

function checkInfo(history: History, stale: boolean, lines: ReadonlyArray<StageLine>, unsaid: "command" | "check" | undefined, tests: CheckInfo["tests"], waiting: number, clean: Clean): CheckInfo {
  const { last, running } = history;
  let finished: CheckInfo["last"];
  if (last) {
    const staged = recordedStages(last).length > 0;
    const registry = staged ? [] : testLines(last, clean);
    const next = agentNext(last, waiting, clean);
    finished = {
      run: clean(last.run, 64),
      at: clean(last.at, 40),
      source: sourceOf(last),
      frozen: last.frozen === true,
      status: last.status === "ok" ? "ok" : "error",
      duration_ms: typeof last.duration_ms === "number" && Number.isFinite(last.duration_ms) ? Math.max(0, Math.round(last.duration_ms)) : 0,
      stages: lines,
      summary: summaryOf((status) => (staged ? lines.filter((line) => line.status === status).length : testCount(last, registry, status)), unsaid, !staged),
      skipped: staged ? lines.filter((line) => line.status === "skipped").map((line) => line.title) : [],
      ...(next ? { agent_next: next } : {}),
    };
  }
  return {
    state: history.state,
    stale,
    ...(finished ? { last: finished } : {}),
    ...(running ? { running: { run: clean(running.run, 64), at: clean(running.at, 40), source: sourceOf(running) } } : {}),
    ...(tests ? { tests } : {}),
  };
}

// ── the dots ────────────────────────────────────────────────────────────────────────

/**
 * Each repository with its dot: dotOf its status for one with literate specs or a registry,
 * else none without deriving anything. One whose settings are not read keeps none.
 */
export async function repoDots<T extends { readonly id: string; readonly path: string }>(rows: ReadonlyArray<T>, options: StatusOptions = {}): Promise<Array<T & RepoDotFields>> {
  const now = options.now ?? new Date();
  const log = readRunLog(options.stateDir ?? stateDir());
  const results: Array<T & RepoDotFields> = [];
  for (const row of rows) {
    // A status can read a large checkout. Let requests through between repositories.
    await setImmediate();
    let dot: RepoDot = "none";
    try {
      if (!unreadable(row.path, SPEC_CONFIG_FILES) && (existsSync(join(row.path, REGISTRY_FILE)) || findLiterateSpecFiles(row.path).length > 0)) dot = dotOf(derive(row.path, repoRef(row.id, row.path), now, log).state);
    } catch {
      // A repository that cannot be read keeps an empty dot; opening it says why.
    }
    results.push({ ...row, dot, dot_label: DOT_LABELS[dot] });
  }
  return results;
}

// ── setup ───────────────────────────────────────────────────────────────────────────

const SETUP_TOOLS: ReadonlyArray<string> = ["node", ...SETUP_SCRIPT_TOOLCHAINS];
const TOOL_NAMES: Readonly<Record<string, string>> = { node: "Node", quint: "Quint", dafny: "Dafny", bombadil: "Bombadil" };
const AGENT_NAMES: Readonly<Record<string, string>> = { claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI", opencode: "OpenCode", cursor: "Cursor" };
const PROBE_KEPT_MS = 30_000;

type Probe = { readonly at: string; readonly checks: Promise<ReadonlyArray<Check>> };
let kept: (Probe & { readonly until: number }) | undefined;

/** This store's own tools, never a checkout's; one answer serves every repository for 30 s. */
function storeProbe(fresh: boolean): Probe {
  if (!fresh && kept && Date.now() < kept.until) return kept;
  const entry = { at: new Date().toISOString(), until: Date.now() + PROBE_KEPT_MS, checks: toolchainProbe(SETUP_TOOLS).then((payload) => payload.checks as Check[]) };
  entry.checks.catch(() => {
    if (kept === entry) kept = undefined;
  });
  kept = entry;
  return entry;
}

type StepResult = Pick<SetupStep, "state" | "detail">;

function toolsResult(checks: ReadonlyArray<Check>): StepResult {
  const found: string[] = [];
  const errors: string[] = [];
  const todo: string[] = [];
  for (const id of SETUP_TOOLS) {
    const name = TOOL_NAMES[id] ?? labelFor(id);
    const check = checks.find((item) => item.id === `toolchain.${id}`);
    const version = typeof check?.version === "string" ? check.version : undefined;
    if (check?.status === "ok") found.push(`${name} ${version ?? ""}`.trim());
    else if (check?.status === "not-installed") errors.push(`${name} is missing`);
    else if (check?.status === "warn" && version && typeof check.pinned === "string") todo.push(`${name} ${version} is not the pinned ${check.pinned}`);
    else if (check?.status === "warn" && version && typeof check.minimum === "string") todo.push(`${name} ${version} is older than ${check.minimum}`);
    else if (check?.status === "warn") todo.push(`${name} printed no version`);
    else errors.push(`${name} was not probed`);
  }
  // A problem with toolchains.yaml itself names no tool.
  errors.push(...checks.filter((check) => check.status === "error").map((check) => hideHome(check.detail)));
  if (errors.length || todo.length) return { state: errors.length ? "error" : "todo", detail: [...errors, ...todo].join("; ") };
  return { state: "done", detail: found.join(", ") };
}

const listOf = (names: ReadonlyArray<string>): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
const failure = (error: unknown): StepResult => ({ state: "error", detail: hideHome(error instanceof Error ? error.message : String(error)) });

function agentsResult(path: string): StepResult {
  try {
    const plan = planLinks(path, {});
    if (plan.problem) return failure(plan.problem);
    const names = listOf(plan.agents.map((agent) => AGENT_NAMES[agent] ?? labelFor(agent)));
    const pending = plan.ops.filter((op) => op.status === "create" || op.status === "upgrade");
    if (pending.length) {
      const skills = new Set(pending.filter((op) => op.kind === "link").map((op) => basename(op.path))).size;
      const words = skills ? `${plural(skills, "skill")} to link for ${names}` : `${plural(pending.length, "link file")} to update for ${names}`;
      const refused = linkRefusal(path, unreadable(path, SPEC_CONFIG_FILES) ? UNREAD_SETTINGS.specDir : loadXConfig(path).config.specDir);
      return { state: "todo", detail: refused ? `${words}, but ${refused.step}` : words };
    }
    // A link nothing would keep out of Git is not made: the skills are not linked.
    if (plan.blocked.length) {
      const skills = new Set(plan.blocked.map((rel) => basename(rel))).size;
      return { state: "todo", detail: `${plural(skills, "skill")} not linked for ${names}: .gitignore would not keep ${skills === 1 ? "its link" : "their links"} out of Git` };
    }
    // Your own file or link at a path stays: that is never an error.
    const keptPaths = plan.ops.filter((op) => op.status === "kept").length;
    return { state: "done", detail: `Skills are linked for ${names}${keptPaths ? `; ${keptPaths === 1 ? "1 path kept as it is" : `${keptPaths} paths kept as they are`}` : ""}` };
  } catch (error) {
    return failure(error);
  }
}

const CI_RESULTS = {
  present: { state: "done", detail: "The spec check workflow is up to date." },
  kept: { state: "done", detail: "The spec check workflow has local edits." },
  upgrade: { state: "todo", detail: "The spec check workflow is out of date." },
  create: { state: "todo", detail: "No spec check workflow yet." },
} as const;

const CI_COMMAND = "agentctl ci init --repo . --apply";

/**
 * The CI step, with the command that does it. While the check the workflow runs cannot pass
 * (no registry, or nothing to run), the step is neither recommended nor done: it says what
 * comes first instead, whether or not the workflow is already there.
 */
function ciResult(path: string): StepResult & { readonly command?: string } {
  try {
    const plan = planCiInit(path);
    const [op] = plan.ops;
    // A workflow whose place cannot be used has no local edits: nothing is there to keep.
    if (!plan.problem && isRefused(op)) return { ...failure(refusalOf(op)), command: CI_COMMAND };
    if (plan.problem) return { ...failure(plan.problem), command: CI_COMMAND };
    const waits = ciWaitsFor(path);
    if (waits) return { state: "todo", detail: `${op.status === "create" ? "Not yet:" : "The workflow is here, but"} ${CI_WAITS[waits].why}. ${CI_WAITS[waits].first}` };
    return { ...CI_RESULTS[op.status], command: CI_COMMAND };
  } catch (error) {
    return { ...failure(error), command: CI_COMMAND };
  }
}

/** A path as a shell reads it: plain when it can be, `~/` kept outside the quotes (as status.ts in the web console). */
function shellPath(display: string): string {
  const quoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;
  if (/^~?[A-Za-z0-9._/-]*$/u.test(display)) return display;
  return display.startsWith("~/") ? `"$HOME"/${quoted(display.slice(2))}` : quoted(display);
}

/** The Setup checklist for one checkout. Reads only; the one thing run is each tool's version probe. */
export async function setupStatus(path: string, ref: RepoRef, options: SetupOptions = {}): Promise<SetupStatus> {
  const probe = options.probe ? { at: (options.now ?? new Date()).toISOString(), checks: options.probe() } : storeProbe(options.fresh === true);
  const tools = toolsResult(await probe.checks);
  const store = repoRef("self", options.store ?? ROOT).display;
  const setup: SetupStatus["steps"] = [
    { id: "tools", label: "Install the verification tools", optional: false, scope: "machine", ...tools, command: `${shellPath(`${store}/scripts/setup-toolchains.sh`)} install --apply`, check: "agentctl spec toolchains", route: "#/setup?section=tools" },
    { id: "agents", label: "Connect your agents", optional: true, scope: "repository", ...agentsResult(path), command: "agentctl skills link --repo . --apply", check: "agentctl skills link --repo .", route: "#/setup?section=agents" },
    { id: "ci", label: "Add the CI check", optional: true, scope: "repository", ...ciResult(path), check: "agentctl ci init --repo .", route: "#/setup?section=ci" },
  ];
  const done = setup.filter((step) => step.state === "done").length;
  return { status: "ok", v: STATUS_VERSION, repo: ref, done, total: setup.length, label: `${done} of ${setup.length}`, steps: setup, probed_at: probe.at };
}

// ── the routes ──────────────────────────────────────────────────────────────────────

export type Refused = { readonly status: number; readonly body: StatusError };
export const refused = (status: number, message: string): Refused => ({ status, body: { status: "error", message } });

/** The checkout a request's repository id names, or the refusal to answer with. */
export function pickedRepo(id: string | null): { readonly path: string; readonly ref: RepoRef } | Refused {
  if (id && !isRepoId(id)) return refused(400, "A repository id is a folder name, with no path separator");
  const path = repoPath(id);
  return path ? { path, ref: repoRef(id, path) } : refused(404, "Pick a repository from the workspace list");
}

/** GET /api/console/status. */
export function statusRoute(id: string | null): { status: number; body: RepoStatus | StatusError } {
  const picked = pickedRepo(id);
  return "body" in picked ? picked : { status: 200, body: repoStatus(picked.path, picked.ref) };
}

/** GET /api/console/setup. */
export async function setupRoute(id: string | null, fresh: boolean): Promise<{ status: number; body: SetupStatus | StatusError }> {
  const picked = pickedRepo(id);
  return "body" in picked ? picked : { status: 200, body: await setupStatus(picked.path, picked.ref, { fresh }) };
}

// ── agentctl status and setup ───────────────────────────────────────────────────────

export type TextOptions = {
  /** The command runs inside the repository, so its next command needs no `cd`. */
  readonly here: boolean;
  /** By default when the status was derived. */
  readonly now?: Date;
  readonly colour?: boolean;
};

const GLYPHS: Readonly<Record<StepState, readonly [glyph: string, colour: string]>> = { done: ["✓", "32"], current: ["●", "33"], todo: ["○", "2"], error: ["✗", "31"], running: ["…", "2"] };

function painter(colour: boolean | undefined): (code: string, text: string) => string {
  return (code, text) => (colour ? `\u001b[${code}m${text}\u001b[0m` : text);
}

/** Text from the repository on one line, without the control characters a terminal would obey. */
const plain = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ");

const inRepo = (command: string, display: string, here: boolean): string => (here ? command : `cd ${shellPath(display)} && ${command}`);

/** A past moment in words, as the web console says it (web/console/src/status.ts). */
function ago(iso: string, now: Date): string {
  const seconds = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 1000));
  if (!Number.isFinite(seconds) || seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return plural(days, "day") + " ago";
}

/** `agentctl status`, as people read it. */
export function statusText(status: RepoStatus, options: TextOptions): string {
  const paint = painter(options.colour);
  const now = options.now ?? new Date(status.generated_at);
  const where = (source: "cli" | "console"): string => (source === "console" ? "in the console" : "in a terminal");
  const out = [`${plain(status.repo.name)}  ${plain(status.repo.display)}`, ...(status.read_only ? [`  ${plain(status.read_only)}`] : []), ""];
  for (const step of status.steps) out.push(`  ${paint(GLYPHS[step.state][1], GLYPHS[step.state][0])} ${step.label.padEnd(10)}${step.detail}`);
  out.push("");
  const { counts, check, next, problems } = status;
  for (const [name, count] of [["Rules", counts.rules], ["Stories", counts.stories], ["Sign-off", counts.signoff], ["Notes", counts.notes]] as const) {
    out.push(`  ${name.padEnd(10)}${count.label}${count.sub ? ` · ${count.sub}` : ""}`);
  }
  out.push("");
  if (problems.length) {
    out.push("  Problems");
    for (const problem of problems.slice(0, 5)) {
      out.push(`  ${problem.kind === "goal" ? paint("33", "!") : paint("31", "✗")} ${plain(problem.title)}`);
      out.push(`    ${problem.spec ? `${plain(problem.spec)} · ` : ""}${plain(problem.detail)}`);
    }
    if (problems.length > 5) out.push(`  and ${problems.length - 5} more: agentctl status --json`);
    out.push("");
  }
  if (check.running) out.push(`  Checking now, started ${ago(check.running.at, now)} ${where(check.running.source)}`);
  else if (check.last) out.push(`  Last check ${ago(check.last.at, now)} ${where(check.last.source)}: ${check.last.summary}${check.state === "stopped" ? " (a newer check stopped)" : check.stale ? " (the specs changed since)" : ""}`);
  else out.push(check.state === "stopped" ? "  The last check stopped before it finished" : "  Not checked yet");
  out.push("", `${paint("1", "Next:")} ${next.label}`, `  ${plain(next.detail)}`);
  if (next.command) out.push(`  ${inRepo(next.command, status.repo.display, options.here)}`);
  return `${out.join("\n")}\n`;
}

/** `agentctl setup`, as people read it. */
export function setupText(setup: SetupStatus, options: TextOptions): string {
  const paint = painter(options.colour);
  const out = [`Setup for ${plain(setup.repo.name)}: ${setup.label} done`, ""];
  for (const step of setup.steps) {
    const [glyph, colour] = GLYPHS[step.state];
    out.push(`  ${paint(colour, glyph)} ${`${step.label}${step.optional ? " (optional)" : ""}`.padEnd(42)}${step.scope === "machine" ? "this machine" : "this repository"}`);
    out.push(`    ${plain(step.detail)}`);
    if (step.state !== "done" && step.command) out.push(`    ${step.scope === "repository" ? inRepo(step.command, setup.repo.display, options.here) : step.command}`);
  }
  out.push("", "Nothing here writes. Run a step's command to do it.");
  return `${out.join("\n")}\n`;
}

/**
 * The checkout in a folder, with the console's id for it when the workspace scan lists it. A
 * symbolic link beside a checkout lists it twice: the entry asked about names it, else the one
 * with the folder's own name, else any that leads there.
 */
export function localRepo(dir: string): { readonly path: string; readonly ref: RepoRef } {
  const asked = resolve(dir);
  const wanted = canonicalRepo(dir);
  const same = workspaceRepos().repos.filter((repo) => canonicalRepo(repo.path) === wanted);
  const listed = same.find((repo) => resolve(repo.path) === asked) ?? same.find((repo) => repo.id === basename(wanted)) ?? same[0];
  const path = listed?.path ?? wanted;
  return { path, ref: repoRef(listed?.id ?? basename(wanted), path) };
}

type CommandRepo = { readonly path: string; readonly ref: RepoRef; readonly json: boolean; readonly here: boolean; readonly colour: boolean };

/** The arguments both commands take, `[--repo DIR] [--json]`, or the exit code to end with. */
function commandRepo(name: "status" | "setup", args: ReadonlyArray<string>): CommandRepo | number {
  const parsed = parseArgs([...args]);
  const repo = parsed.values.get("--repo");
  if (parsed.positional.length > 0 || [...parsed.flags].some((flag) => flag !== "--json") || [...parsed.values.keys()].some((key) => key !== "--repo") || repo === "") {
    console.error(`Usage: agentctl ${name} [--repo DIR] [--json]`);
    return 2;
  }
  const dir = resolve(repo ?? process.cwd());
  let folder = false;
  try {
    folder = statSync(dir).isDirectory();
  } catch {
    folder = false;
  }
  if (!folder) {
    console.error(`agentctl ${name}: no such folder: ${repo ?? dir}`);
    return 1;
  }
  const picked = localRepo(dir);
  const colour = process.stdout.isTTY === true && process.env.NO_COLOR === undefined && process.env.TERM !== "dumb";
  return { ...picked, json: parsed.flags.has("--json"), here: canonicalRepo(process.cwd()) === canonicalRepo(picked.path), colour };
}

/** `agentctl status [--repo DIR] [--json]`: exit 0 whatever the state is. */
export function statusCommand(args: ReadonlyArray<string>): number {
  const target = commandRepo("status", args);
  if (typeof target === "number") return target;
  let status: RepoStatus;
  try {
    status = repoStatus(target.path, target.ref);
  } catch (error) {
    console.error(`agentctl status: ${hideHome(error instanceof Error ? error.message : String(error))}`);
    return 1;
  }
  process.stdout.write(target.json ? `${JSON.stringify(status, null, 2)}\n` : statusText(status, { here: target.here, colour: target.colour }));
  return 0;
}

/** `agentctl setup [--repo DIR] [--json]`: the checklist, read only. */
export async function setupCommand(args: ReadonlyArray<string>): Promise<number> {
  const target = commandRepo("setup", args);
  if (typeof target === "number") return target;
  let setup: SetupStatus;
  try {
    setup = await setupStatus(target.path, target.ref);
  } catch (error) {
    console.error(`agentctl setup: ${hideHome(error instanceof Error ? error.message : String(error))}`);
    return 1;
  }
  process.stdout.write(target.json ? `${JSON.stringify(setup, null, 2)}\n` : setupText(setup, { here: target.here, colour: target.colour }));
  return 0;
}
