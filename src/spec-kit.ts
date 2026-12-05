// `agentctl spec` verbs for spec/**/*.md: the spec kit (docs/spec-format.md).
//
//   stories    parse and validate every spec, and check its rules against the model
//   gen        write the generated files, or with --check compare them (src/spec-gen.ts)
//   traces     write seeded ITF traces from quint run --mbt, with a manifest
//   index      write one registry entry per spec into a marked region of specs.toml
//   model      typecheck each model
//   always     quint run per always rule, TLC per step and leadsTo rule
//   sometimes  quint run --observation per sometimes rule
//   proof      lsc check over the generated core of each spec with proof: true
//   verify     all of the checks above; the default registry check of a spec
//   review     what changed since the last acceptance
//   accept     record an acceptance (src/spec-acceptance.ts)
//
// Every verb prints the standard envelope with --json, and exits 1 when any check is an
// error. Quint, TLC and lsc run with stdin closed, bounded, in temporary directories.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { commandPath, runCommand, runCommandAsync, safeDetail } from "./core.ts";
import { ACCEPTANCE_SCHEMA_VERSION, acceptanceFile, describeStaleness, fileHashes, isStale, readAcceptance, staleness } from "./spec-acceptance.ts";
import { parseItfTrace } from "./itf.ts";
import { findSpecFiles, loadSpecs, type SpecDocument, type SpecIssue } from "./spec-format.ts";
import { isFrontmatterSpec, loadLiterateSpecs, loadXConfig, type LiterateSpec } from "./spec-literate.ts";
import { ambiguityDetail, computeSpecSnapshot, diffAgainstLock, exceptionEnded, exceptionRefusal, readLockFile, writeLockFile } from "./spec-lock.ts";
import { notPassed, runSpecPipeline, unrunForTool } from "./spec-pipeline.ts";
import { QUINT_MISSING, QUINT_PINNED, SEED, loadModelIr, quintEnv, quintVersion, resolveQuint, sha256, type QuintRun } from "./quint-ir.ts";
import { HEADER_PREFIX, SPEC_GEN_VERSION, generate, plannedOutputs, type GenFile, type GenSources } from "./spec-gen.ts";
import { DEFAULT_QUINT_SEED, DEFAULT_QUINT_STEPS, DEFAULT_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS, REGISTRY_FILE, parseRegistry } from "./spec-registry.ts";
import { modelView, ruleChecks } from "./spec-rules.ts";
import { replaceFile, specTarget } from "./spec-paths.ts";
import { displayPath, hideHome, resolveProbeCommand, toolchainEnvironment, type Toolchain } from "./toolchains.ts";
import { findDafny, type DafnyLookup } from "./dafny.ts";
import { checkEntries, envelope, lastValue, listValue, loadToolchains, report, resolveInsideRepo, type Check, type SpecArgs } from "./verification.ts";

/** Gives the IR of a spec's model. The default runs Quint; tests load committed fixtures. */
export type IrProvider = (spec: SpecDocument) => Promise<QuintRun>;

export type KitOptions = {
  readonly repo: string;
  /** Spec ids to work on; all when empty. */
  readonly only?: ReadonlyArray<string>;
  readonly irProvider?: IrProvider;
};

type QuintTool = { readonly bin: string; readonly version: string } | { readonly error: string };

const quintTools = new Map<string, Promise<QuintTool>>();

/** The repository's quint and its version, probed once per repository. */
export function quintTool(repo: string): Promise<QuintTool> {
  let found = quintTools.get(repo);
  if (found === undefined) {
    found = (async () => {
      const bin = resolveQuint(repo);
      if (bin === undefined) return { error: QUINT_MISSING };
      const version = await quintVersion(bin, repo);
      if (version === undefined) return { error: `${displayPath(bin)} --version printed no version` };
      return { bin, version };
    })();
    quintTools.set(repo, found);
  }
  return found;
}

/** The default IR provider: quint typecheck and quint parse, from the repository. */
export function quintIrProvider(repo: string): IrProvider {
  return async (spec) => {
    if (spec.model === undefined) return { ok: false, error: `${spec.file} names no model` };
    const tool = await quintTool(repo);
    if ("error" in tool) return { ok: false, error: tool.error };
    return loadModelIr(repo, spec.model, { quint: tool.bin, version: tool.version });
  };
}

function issueCheck(issue: SpecIssue): Check {
  return { id: `${issue.file}${issue.line === undefined ? "" : `:${issue.line}`}`, status: "error", detail: `${issue.path ? `${issue.path}: ` : ""}${issue.message}`, file: issue.file, ...(issue.line !== undefined ? { line: issue.line } : {}), path: issue.path };
}

function isLiterateFile(repo: string, file: string, hasXOrLock: boolean): boolean {
  try {
    const content = readFileSync(join(repo, file), "utf8");
    if (isFrontmatterSpec(content)) return false;
    if (hasXOrLock) return true;
    return /(?:^|\n)##\s+/u.test(content) || /```quint/u.test(content) || file === "spec/index.md" || file.endsWith("/index.md");
  } catch {
    return false;
  }
}

/** The frontmatter (v1) specs: every spec file that is neither literate nor excluded. */
function frontmatterSpecs(repo: string): ReturnType<typeof loadSpecs> {
  const { config } = loadXConfig(repo);
  const hasXOrLock = config.source !== "default" || existsSync(join(repo, "spec/lock.json"));
  const allFiles = findSpecFiles(repo).filter((file) => {
    const under = posix.relative(config.specDir, file);
    if (!under.startsWith("..") && config.exclude.some((ex) => under === ex || under.startsWith(`${ex}/`))) return false;
    return !isLiterateFile(repo, file, hasXOrLock);
  });
  return loadSpecs(repo, allFiles);
}

/** Load and select v1 frontmatter specs, filtering out v2 literate specs and `spec.exclude`. */
export function selectSpecs(repo: string, only: ReadonlyArray<string> = []): { specs: SpecDocument[]; checks: Check[] } {
  const loaded = frontmatterSpecs(repo);
  const lit = loadLiterateSpecs(repo);
  const checks = loaded.issues.map(issueCheck);
  if (loaded.files.length === 0 && lit.specs.length === 0) checks.push({ id: "specs", status: "info", detail: "no spec/**/*.md files" });
  for (const id of only) {
    if (!loaded.specs.some((spec) => spec.id === id) && !lit.specs.some((spec) => spec.moduleName === id) && !loaded.issues.some((issue) => issue.path === "frontmatter.id")) {
      checks.push({ id: `selection.only.${id}`, status: "error", detail: "no spec has this id" });
    }
  }
  return { specs: loaded.specs.filter((spec) => only.length === 0 || only.includes(spec.id)), checks };
}

export type StoriesResult = { readonly checks: Check[]; readonly specs: ReadonlyArray<Record<string, unknown>> };

/** `agentctl spec stories`: the format, then the rules against each model (both v1 and v2 literate). */
export async function storiesChecks(options: KitOptions): Promise<StoriesResult> {
  const { specs, checks } = selectSpecs(options.repo, options.only);
  const lit = loadLiterateSpecs(options.repo);
  const only = options.only ?? [];
  const selectedLit = lit.specs.filter((s) => only.length === 0 || only.includes(s.moduleName));
  const provider = options.irProvider ?? quintIrProvider(options.repo);
  const summaries: Array<Record<string, unknown>> = [];
  for (const spec of specs) {
    const summary = { id: spec.id, file: spec.file, title: spec.frontmatter.title, status: spec.frontmatter.status, model: spec.model ?? null, stories: spec.stories.map((story) => ({ id: story.id, text: story.text })), rules: spec.rules.map((rule) => ({ kind: rule.kind, name: rule.name, text: rule.text })) };
    summaries.push(summary);
    if (spec.model === undefined) {
      checks.push({ id: `spec.${spec.id}`, status: "info", detail: `${spec.file}: planned, with ${spec.stories.length} stories and no model yet` });
      continue;
    }
    const run = await provider(spec);
    if (!run.ok) {
      checks.push({ id: `spec.${spec.id}`, status: "error", detail: run.error });
      continue;
    }
    const view = modelView(run.ir);
    if ("error" in view) {
      checks.push({ id: `spec.${spec.id}`, status: "error", detail: view.error });
      continue;
    }
    const rules = ruleChecks(spec, view);
    const failed = rules.some((check) => check.status === "error");
    checks.push({ id: `spec.${spec.id}`, status: failed ? "error" : "ok", detail: `${spec.file}: ${spec.stories.length} stories, ${spec.rules.length} rules, model ${spec.model} (quint ${run.ir.quint})${failed ? "; a rule does not match the model" : ""}` });
    if (run.ir.quint !== QUINT_PINNED) checks.push({ id: `spec.${spec.id}.quint`, status: "warn", detail: `quint ${run.ir.quint}; pinned ${QUINT_PINNED}` });
    checks.push(...rules);
  }
  for (const issue of lit.issues) {
    checks.push({ id: `literate.${issue.file}${issue.line === undefined ? "" : `:${issue.line}`}`, status: "error", detail: `${issue.path ? `${issue.path}: ` : ""}${issue.message}`, file: issue.file, ...(issue.line !== undefined ? { line: issue.line } : {}) });
  }
  for (const lspec of selectedLit) {
    summaries.push({
      id: lspec.moduleName,
      file: lspec.file,
      title: lspec.title,
      owner: lspec.owner ?? null,
      stories: lspec.stories.map((s) => ({ title: s.title, text: s.text })),
      rules: lspec.rules.map((r) => ({ key: r.key, declarations: r.declarations.map((d) => ({ name: d.name, role: d.role })) })),
    });
    checks.push({
      id: `literate.${lspec.moduleName}`,
      status: "ok",
      detail: `${lspec.file}: ${lspec.stories.length} stories, ${lspec.rules.length} rules, ${lspec.declarations.length} Quint declarations`,
    });
  }
  return { checks, specs: summaries };
}

export function specFile(repo: string, spec: SpecDocument): string {
  return join(repo, spec.file);
}

// ── gen ─────────────────────────────────────────────────────────────────────────────

/** The sha256 of a spec's .md and .qnt, as the generated headers name them. */
export function specSources(repo: string, spec: SpecDocument): GenSources {
  const read = (path: string) => readFileSync(join(repo, path));
  return { spec: { path: spec.file, sha256: sha256(read(spec.file)) }, model: { path: spec.model ?? "", sha256: sha256(read(spec.model ?? spec.file)) } };
}

export type GeneratedSpec = { readonly spec: SpecDocument; readonly files: ReadonlyArray<GenFile> };

/** Generate the outputs of the selected specs in memory. Errors are checks; nothing is written. */
export async function generateSpecs(options: KitOptions & { vibe?: boolean }): Promise<{ checks: Check[]; generated: GeneratedSpec[] }> {
  const { specs, checks } = selectSpecs(options.repo, options.only);
  const provider = options.irProvider ?? quintIrProvider(options.repo);
  const generated: GeneratedSpec[] = [];
  for (const spec of specs) {
    if (spec.model === undefined) {
      checks.push({ id: `gen.${spec.id}`, status: "skipped", detail: "planned: no model yet" });
      continue;
    }
    const run = await provider(spec);
    if (!run.ok) {
      checks.push({ id: `gen.${spec.id}`, status: "error", detail: run.error });
      continue;
    }
    let sources: GenSources;
    try {
      sources = specSources(options.repo, spec);
    } catch (error) {
      checks.push({ id: `gen.${spec.id}`, status: "error", detail: `could not read the sources: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    if (run.ir.source_sha256 !== sources.model.sha256) {
      checks.push({ id: `gen.${spec.id}`, status: "error", detail: `the IR is for another version of ${spec.model}` });
      continue;
    }
    const result = generate(spec, run.ir, { vibe: options.vibe === true, sources });
    if (!result.ok) {
      checks.push({ id: `gen.${spec.id}`, status: "error", detail: `refused: ${result.errors.length} construct${result.errors.length === 1 ? "" : "s"} outside the profile; nothing was generated` });
      result.errors.forEach((error, index) => checks.push({ id: `gen.${spec.id}.${index + 1}`, status: "error", detail: error.at === undefined ? error.message : `${error.at}: ${error.message}` }));
      continue;
    }
    if (spec.gen.includes("vibe") && options.vibe !== true) checks.push({ id: `gen.${spec.id}.vibe`, status: "info", detail: "vibe is listed but experimental; pass --vibe to generate it" });
    generated.push({ spec, files: result.files });
  }
  return { checks, generated };
}

/** A file that the generator may replace: absent, or carrying the generated header. */
function isGenerated(text: string): boolean {
  return text.startsWith(HEADER_PREFIX);
}

/**
 * `agentctl spec gen`: write the outputs, or with --check compare them and write nothing.
 * A spec's outputs are written all or none: every target is checked first (inside the
 * repository, absent or carrying the generated header), then all are staged under
 * temporary names and renamed into place, so one target that cannot be written leaves
 * the spec's other files as they were.
 */
export async function genChecks(options: KitOptions & { check?: boolean; vibe?: boolean }): Promise<{ checks: Check[]; files: string[] }> {
  const { checks, generated } = await generateSpecs(options);
  const planned = new Map<string, string>();
  /**
   * What happened to a path so far. A later spec that shares it (itf.ts) skips an "ok"
   * path, and fails without a second report on a "refused" one. A path that was only
   * held back because its spec failed is neither, so a later spec may write it.
   */
  const outcome = new Map<string, "ok" | "refused">();
  const paths: string[] = [];
  for (const { spec, files } of generated) {
    let failed = false;
    const writes: Array<{ path: string; target: string; text: string; detail: string }> = [];
    const results: Check[] = [];
    const refuse = (path: string, detail: string) => {
      failed = true;
      outcome.set(path, "refused");
      results.push({ id: `gen.${path}`, status: "error", detail });
    };
    for (const file of files) {
      const earlier = planned.get(file.path);
      if (earlier !== undefined && earlier !== file.content) {
        refuse(file.path, "two specs generate different contents for this path");
        continue;
      }
      if (earlier === undefined) paths.push(file.path);
      planned.set(file.path, file.content);
      const known = outcome.get(file.path);
      if (known === "ok") continue;
      if (known === "refused") {
        failed = true;
        continue;
      }
      const where = resolveInsideRepo(options.repo, file.path);
      if ("error" in where) {
        refuse(file.path, where.error);
        continue;
      }
      const current = where.exists ? readFileSync(where.real, "utf8") : undefined;
      if (current === file.content) {
        outcome.set(file.path, "ok");
        results.push({ id: `gen.${file.path}`, status: "ok", detail: options.check === true ? "matches the generator output" : "up to date" });
        continue;
      }
      if (options.check === true) {
        refuse(file.path, current === undefined ? `missing; run agentctl spec gen --only ${spec.id}` : `differs from the generator output; run agentctl spec gen --only ${spec.id}`);
        continue;
      }
      if (current !== undefined && !isGenerated(current)) {
        refuse(file.path, "exists without the generated header; it was not overwritten");
        continue;
      }
      writes.push({ path: file.path, target: where.real, text: file.content, detail: current === undefined ? "written" : "updated" });
    }
    if (writes.length > 0) {
      if (failed) {
        for (const write of writes) results.push({ id: `gen.${write.path}`, status: "skipped", detail: `not written: another output of ${spec.id} cannot be written, and a spec's outputs are written together` });
      } else {
        const problem = writeAll(writes.map((write) => ({ target: write.target, text: write.text })));
        if (problem !== undefined) {
          failed = true;
          results.push({ id: `gen.${spec.id}.write`, status: "error", detail: `could not write: ${problem.error}; none of the spec's files were replaced` });
        } else {
          for (const write of writes) {
            outcome.set(write.path, "ok");
            results.push({ id: `gen.${write.path}`, status: "ok", detail: write.detail });
          }
        }
      }
    }
    checks.push(...results);
    checks.push({ id: `gen.${spec.id}`, status: failed ? "error" : "ok", detail: `${files.length} files from ${spec.model}${spec.proof ? " (proof: true)" : ""}${options.check === true ? (failed ? ": drift" : ": no drift") : failed ? ": nothing written" : ""}` });
  }
  return { checks, files: paths };
}

// ── traces ──────────────────────────────────────────────────────────────────────────

export const TRACES_MANIFEST = "manifest.json";
const DROPPED_META = ["timestamp", "description"] as const;
export { SEED };

/** A fresh seed, written the way Quint prints one. */
export function freshSeed(): string {
  return `0x${randomBytes(4).toString("hex")}`;
}

const RESULT_LINE = /^\[(ok|warning|violation|observed|not observed|error)\]/u;

/** Quint's result line, without the timing in parentheses, or undefined when it printed none. */
export function quintResultLine(output: string): string | undefined {
  const line = output.split(/\r?\n/u).map((item) => item.trim()).find((item) => RESULT_LINE.test(item));
  return line?.replace(/\s*\([^()]*\)\.?\s*$/u, "");
}

/** Trace lengths in states (the initial state counts), as quint run prints them at --verbosity 3. */
export type TraceStats = { readonly max: number; readonly min: number; readonly average: number };

export function quintTraceStats(output: string): TraceStats | undefined {
  const match = /Trace length statistics: max=(\d+), min=(\d+), average=(\d+(?:\.\d+)?)/u.exec(output);
  return match === null ? undefined : { max: Number(match[1]), min: Number(match[2]), average: Number(match[3]) };
}

/**
 * What the trace lengths of a passing quint run of up to `steps` steps say it took. "unknown":
 * it printed no statistics. "none": every run stopped in the initial state, so only that state
 * was checked. "early": some runs stopped before `steps`. "full": every run took them all.
 */
export type StepsTaken = { readonly coverage: "unknown" } | { readonly coverage: "none" | "early" | "full"; readonly taken: TraceStats };

export function stepsTaken(output: string, steps: number): StepsTaken {
  const stats = quintTraceStats(output);
  if (stats === undefined) return { coverage: "unknown" };
  // In steps: a trace of one state took none.
  const taken = { min: stats.min - 1, max: stats.max - 1, average: Math.round((stats.average - 1) * 100) / 100 };
  return { coverage: taken.max <= 0 ? "none" : taken.min < steps ? "early" : "full", taken };
}

/**
 * The execution quint run prints at --verbosity 3 before its result line, one string per
 * state: the counterexample of a violation, the witness of an observation, or an example.
 */
export function quintExecution(output: string): string[] {
  const lines = output.split(/\r?\n/u);
  const start = lines.findIndex((line) => line.trim() === "An example execution:");
  const states: string[] = [];
  if (start === -1) return states;
  for (const line of lines.slice(start + 1)) {
    if (RESULT_LINE.test(line.trim())) break;
    if (/^\[State \d+\]/u.test(line)) states.push(line.trimEnd());
    else if (states.length > 0 && line.trim() !== "") states[states.length - 1] += `\n${line.trimEnd()}`;
  }
  return states;
}

/** TLC's state count and search depth, as quint verify --backend tlc prints them at --verbosity 3. */
export function tlcStats(output: string): { readonly distinct: number; readonly depth: number } | undefined {
  const distinct = [...output.matchAll(/(\d+) distinct states found/gu)].at(-1);
  const depth = /The depth of the complete state graph search is (\d+)/u.exec(output);
  return distinct === undefined || depth === null ? undefined : { distinct: Number(distinct[1]), depth: Number(depth[1]) };
}

/** TLC's counterexample at --verbosity 3, one string per state, without the TLA+ line numbers. */
export function tlcCounterexample(output: string): string[] {
  const lines = output.split(/\r?\n/u);
  const start = lines.findIndex((line) => /^Error: The (following behavior constitutes a counter-example|behavior up to this point is):/u.test(line.trim()));
  const states: string[] = [];
  if (start === -1) return states;
  for (const line of lines.slice(start + 1)) {
    const state = /^State (\d+): (.*)$/u.exec(line.trim());
    if (state !== null) {
      // "<open line 133, col 3 to line 136, col 32 of module door>" names the action and
      // a position in the generated TLA+, which says nothing about the .qnt.
      const action = /^<(.*?)(?: line \d+, col \d+ to line \d+, col \d+ of module \S+)?>$/u.exec(state[2]);
      states.push(`State ${state[1]}: ${action === null ? state[2] : action[1] === "Initial predicate" ? "init" : action[1]}`);
    } else if (line.trim().startsWith("/\\") && states.length > 0) states[states.length - 1] += `\n${line.trim()}`;
    else if (line.trim() !== "") break;
  }
  return states;
}

/** A trace for a check: its step count and an excerpt, the first state and then the last ones that fit. */
export type TraceExcerpt = { readonly steps: number; readonly states: ReadonlyArray<string>; readonly omitted: number };

export function traceExcerpt(states: ReadonlyArray<string>, limit = 4_000): TraceExcerpt {
  const clean = states.map((state) => state.split("\n").map((line) => (line.trim() === "" ? line : hideHome(safeDetail(line, 1_000)))).join("\n"));
  const total = clean.reduce((sum, state) => sum + state.length + 1, 0);
  if (total <= limit || clean.length <= 1) return { steps: Math.max(0, states.length - 1), states: clean.map((state) => state.slice(0, limit)), omitted: 0 };
  const tail: string[] = [];
  let size = clean[0].length + 40;
  for (let index = clean.length - 1; index > 0; index -= 1) {
    if (size + clean[index].length + 1 > limit && tail.length > 0) break;
    tail.unshift(clean[index].slice(0, limit));
    size += clean[index].length + 1;
  }
  return { steps: states.length - 1, states: [clean[0].slice(0, limit), ...tail], omitted: clean.length - 1 - tail.length };
}

/** An excerpt as text: the first state, a line for the omitted ones, then the rest. */
export function renderExcerpt(excerpt: TraceExcerpt): string {
  const [first, ...rest] = excerpt.states;
  return [first, ...(excerpt.omitted > 0 ? [`(${excerpt.omitted} state${excerpt.omitted === 1 ? "" : "s"} omitted)`] : []), ...rest].filter((item) => item !== undefined).join("\n");
}

/** Write files through temporary names and renames: none is replaced until all are written, and a rename replaces a symlink rather than writing through it. */
type Staged = { readonly temporary: string; readonly target: string };

function stageFile(target: string, text: string): Staged {
  mkdirSync(dirname(target), { recursive: true });
  const temporary = join(dirname(target), `.${basename(target)}.${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(temporary, text, { flag: "wx" });
  return { temporary, target };
}

function commitStaged(staged: ReadonlyArray<Staged>): void {
  for (const item of staged) renameSync(item.temporary, item.target);
}

function discardStaged(staged: ReadonlyArray<Staged>): void {
  for (const item of staged) rmSync(item.temporary, { force: true });
}

/** Stage every file, then rename them all into place; on a failure nothing is replaced. */
function writeAll(files: ReadonlyArray<{ readonly target: string; readonly text: string }>): { error: string } | undefined {
  const staged: Staged[] = [];
  try {
    for (const file of files) staged.push(stageFile(file.target, file.text));
    commitStaged(staged);
    return undefined;
  } catch (error) {
    discardStaged(staged);
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export type TracesOptions = { readonly repo: string; readonly id: string; readonly n?: number; readonly steps?: number; readonly seed?: string; readonly samples?: number; readonly timeoutMs?: number };

/**
 * `agentctl spec traces`: run quint run --mbt with an explicit --max-samples, and write the
 * ITF traces and a manifest (command, seed, Quint version) to the spec's traces folder.
 */
export async function tracesChecks(options: TracesOptions): Promise<{ checks: Check[]; manifest?: Record<string, unknown> }> {
  const { specs, checks } = selectSpecs(options.repo, [options.id]);
  const spec = specs.find((item) => item.id === options.id);
  if (spec === undefined) return { checks };
  if (spec.model === undefined) return { checks: [...checks, { id: `traces.${spec.id}`, status: "error", detail: "the spec has no model yet" }] };
  const n = options.n ?? 3;
  const steps = options.steps ?? 20;
  const samples = Math.max(n, options.samples ?? n);
  const seed = options.seed ?? freshSeed();
  if (!SEED.test(seed)) return { checks: [...checks, { id: `traces.${spec.id}`, status: "error", detail: `--seed ${seed} is not a decimal or 0x hex number` }] };
  const refuse = (detail: string) => ({ checks: [...checks, { id: `traces.${spec.id}`, status: "error" as const, detail }] });
  const destination = resolveInsideRepo(options.repo, spec.tracesDir);
  if ("error" in destination) return refuse(destination.error);
  // Every file this command writes is resolved before Quint runs, so a symlink that takes
  // one of them out of the repository is refused before anything is written.
  const names = Array.from({ length: n }, (_, index) => `trace-${index}.itf.json`);
  for (const name of [...names, TRACES_MANIFEST]) {
    const where = resolveInsideRepo(options.repo, `${spec.tracesDir}/${name}`);
    if ("error" in where) return refuse(`${where.error}; no traces were written`);
  }
  const tool = await quintTool(options.repo);
  if ("error" in tool) return refuse(tool.error);
  const modelDir = posix.dirname(spec.model);
  const args = ["run", basename(spec.model), "--mbt", "--out-itf", "", "--n-traces", String(n), "--max-samples", String(samples), "--max-steps", String(steps), "--seed", seed, "--verbosity", "1"];
  const work = mkdtempSync(join(tmpdir(), "agent-sync-traces-"));
  try {
    const runArgs = [...args];
    runArgs[4] = join(work, "trace-{seq}.itf.json");
    const timeoutMs = options.timeoutMs ?? 300_000;
    const result = await runCommandAsync(tool.bin, runArgs, { cwd: resolve(options.repo, modelDir), timeoutMs, maxBuffer: 16 * 1024 * 1024, env: quintEnv() });
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
    const line = quintResultLine(output);
    // "[warning] No violation found, but no trace reached X": no invariant failed, and one of
    // the module's observations was not reached in these samples. The traces are still valid.
    if (result.exitCode !== 0 || line === undefined || !(line.startsWith("[ok]") || line.startsWith("[warning] No violation found"))) {
      const why = result.timedOut ? `timed out after ${timeoutMs / 1000} s` : line === undefined ? "printed no result line" : line;
      return refuse(`quint run --mbt ${why}; no traces were written\n${hideHome(safeDetail(output, 2_000))}`);
    }
    const contents = new Map<string, string>();
    const lengths: number[] = [];
    for (const name of names) {
      const file = join(work, name);
      if (!existsSync(file)) return refuse(`quint wrote no ${name}; no traces were written`);
      let text = readFileSync(file, "utf8");
      try {
        const trace = parseItfTrace(text);
        if (!trace.vars.includes("mbt::actionTaken")) throw new Error("it has no mbt::actionTaken");
        lengths.push(trace.states.length);
        // Quint stamps #meta with the wall-clock time and the local time zone. Drop both, so
        // a trace depends only on the model, the seed and the Quint version.
        const raw = JSON.parse(text);
        if (raw["#meta"] && typeof raw["#meta"] === "object") {
          for (const key of DROPPED_META) delete raw["#meta"][key];
        }
        text = `${JSON.stringify(raw)}\n`;
      } catch (error) {
        return refuse(`${name} is not an MBT trace: ${error instanceof Error ? error.message : String(error)}`);
      }
      contents.set(name, text);
    }
    // A trace of the initial state alone replays without applying one event, so it tests nothing.
    const stuck = names.filter((_, index) => lengths[index] <= 1);
    if (stuck.length > 0) {
      const which = n === 1 ? "the trace holds" : stuck.length === n ? `all ${n} traces hold` : `${stuck.join(", ")} ${stuck.length === 1 ? "holds" : "hold"}`;
      return refuse(`no step was taken: ${which} the initial state alone, so replay would apply no event. No event is enabled in the initial state; check the guards of the event actions. No traces were written`);
    }
    const manifestFile = join(destination.real, TRACES_MANIFEST);
    const stale: string[] = [];
    if (existsSync(manifestFile)) {
      // Remove the traces the previous run wrote, and only those, after the new ones are in place.
      try {
        const previous = JSON.parse(readFileSync(manifestFile, "utf8"));
        for (const item of Array.isArray(previous.traces) ? previous.traces : []) {
          const name = typeof item === "string" ? item : item?.file;
          if (typeof name === "string" && /^trace-\d+\.itf\.json$/u.test(name) && !contents.has(name)) stale.push(name);
        }
      } catch {
        return refuse(`${spec.tracesDir}/${TRACES_MANIFEST} is not a manifest this command wrote; it was left alone`);
      }
    }
    const manifest = {
      schema_version: 1,
      generated_by: `agentctl spec traces ${SPEC_GEN_VERSION} (CI-Agent-Sync)`,
      spec: spec.id,
      spec_file: spec.file,
      model: spec.model,
      model_sha256: sha256(readFileSync(join(options.repo, spec.model))),
      quint: tool.version,
      cwd: modelDir,
      command: ["quint", ...args.map((arg, index) => (index === 4 ? "trace-{seq}.itf.json" : arg))],
      seed,
      n,
      steps,
      samples,
      result: line,
      dropped_meta: DROPPED_META,
      traces: names.map((name, index) => ({ file: name, states: lengths[index], sha256: sha256(contents.get(name)!) })),
    };
    const written = writeAll([
      ...[...contents].map(([name, text]) => ({ target: join(destination.real, name), text })),
      { target: manifestFile, text: `${JSON.stringify(manifest, null, 2)}\n` },
    ]);
    if (written !== undefined) return refuse(`could not write the traces: ${written.error}; nothing was replaced`);
    for (const name of stale) rmSync(join(destination.real, name), { force: true });
    const shortest = Math.min(...lengths) - 1;
    const longest = Math.max(...lengths) - 1;
    checks.push({ id: `traces.${spec.id}`, status: "ok", detail: `wrote ${n} trace${n === 1 ? "" : "s"} of ${shortest === longest ? longest : `${shortest} to ${longest}`} steps to ${spec.tracesDir} (seed ${seed}, ${samples} samples, quint ${tool.version})`, seed, samples, steps, steps_per_trace: lengths.map((length) => length - 1) });
    const short = lengths.filter((length) => length < steps + 1).length;
    if (short > 0) checks.push({ id: `traces.${spec.id}.length`, status: "warn", detail: `${short} of ${n} traces stop before ${steps} steps: a trace ends in a state where no event is enabled (a deadlock), so replay covers less than --steps asks` });
    if (line.startsWith("[warning]")) checks.push({ id: `traces.${spec.id}.observation`, status: "warn", detail: `${line}: the traces are valid, but none of the ${samples} sampled runs reached that observation; pass a larger --samples or --steps to cover it` });
    if (tool.version !== QUINT_PINNED) checks.push({ id: `traces.${spec.id}.quint`, status: "warn", detail: `quint ${tool.version}; pinned ${QUINT_PINNED}, and seeds differ between versions` });
    return { checks, manifest };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * The committed traces of each spec against its model now: a manifest written for another
 * version of the model, another Quint, or a trace changed since are stale. Stale traces
 * are an error for a required entry and a warning otherwise.
 */
export function tracesFreshnessChecks(options: KitOptions): Check[] {
  const { specs, checks } = selectSpecs(options.repo, options.only);
  for (const spec of specs) {
    if (spec.model === undefined) continue;
    const id = `traces.${spec.id}`;
    const failing = isRequired(spec) ? "error" : "warn";
    const manifestPath = `${spec.tracesDir}/${TRACES_MANIFEST}`;
    const where = resolveInsideRepo(options.repo, manifestPath);
    if ("error" in where) {
      checks.push({ id, status: failing, detail: where.error });
      continue;
    }
    if (!where.exists) {
      checks.push({ id, status: "info", detail: `no ${manifestPath}; agentctl spec traces --id ${spec.id} writes traces for replay` });
      continue;
    }
    let manifest: any;
    try {
      manifest = JSON.parse(readFileSync(where.real, "utf8"));
    } catch (error) {
      checks.push({ id, status: failing, detail: `${manifestPath} does not parse: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    const problems: string[] = [];
    let model: string | undefined;
    try {
      model = sha256(readFileSync(join(options.repo, spec.model)));
    } catch {
      problems.push(`${spec.model} could not be read`);
    }
    if (model !== undefined && manifest?.model_sha256 !== model) problems.push(`they were written for another version of ${spec.model}`);
    const traces: unknown[] = Array.isArray(manifest?.traces) ? manifest.traces : [];
    if (traces.length === 0) problems.push("the manifest lists no traces");
    for (const item of traces) {
      const file = typeof item === "string" ? item : (item as { file?: unknown })?.file;
      const recorded = typeof item === "object" && item !== null ? (item as { sha256?: unknown }).sha256 : undefined;
      if (typeof file !== "string" || !/^trace-\d+\.itf\.json$/u.test(file)) {
        problems.push(`the manifest lists ${JSON.stringify(file)}, which is not a trace name`);
        continue;
      }
      const trace = resolveInsideRepo(options.repo, `${spec.tracesDir}/${file}`);
      if ("error" in trace || !trace.exists) {
        problems.push(`${file} is ${"error" in trace ? trace.error : "missing"}`);
        continue;
      }
      if (typeof recorded !== "string") problems.push(`the manifest records no sha256 for ${file}`);
      else if (sha256(readFileSync(trace.real)) !== recorded) problems.push(`${file} changed since agentctl spec traces wrote it`);
      else if (typeof (item as { states?: unknown }).states === "number" && ((item as { states: number }).states) <= 1) problems.push(`${file} holds the initial state alone, so replaying it applies no event`);
    }
    const rerun = `run agentctl spec traces --id ${spec.id}${typeof manifest?.seed === "string" ? ` --seed ${manifest.seed}` : ""}${Number.isInteger(manifest?.n) ? ` --n ${manifest.n}` : ""}${Number.isInteger(manifest?.steps) ? ` --steps ${manifest.steps}` : ""}`;
    if (problems.length > 0) {
      checks.push({ id, status: failing, detail: `stale traces in ${spec.tracesDir}: ${problems.join("; ")}; ${rerun}` });
      continue;
    }
    checks.push({ id, status: "ok", detail: `${traces.length} trace${traces.length === 1 ? "" : "s"} in ${spec.tracesDir} match ${spec.model} (quint ${manifest.quint}, seed ${manifest.seed})`, ...(typeof manifest.seed === "string" ? { seed: manifest.seed } : {}), ...(Number.isInteger(manifest.steps) ? { steps: manifest.steps } : {}), ...(Number.isInteger(manifest.samples) ? { samples: manifest.samples } : {}) });
    if (manifest.quint !== QUINT_PINNED) checks.push({ id: `${id}.quint`, status: "warn", detail: `the traces were written by quint ${manifest.quint}; pinned ${QUINT_PINNED}. ${rerun} with quint ${QUINT_PINNED}` });
  }
  return checks;
}

/** A required entry: gate required, with a status that may gate. */
export function isRequired(spec: SpecDocument): boolean {
  return spec.frontmatter.gate === "required" && (spec.frontmatter.status === "checked" || spec.frontmatter.status === "conformance");
}

// ── index ───────────────────────────────────────────────────────────────────────────

export const INDEX_BEGIN = "# agent-sync:spec-index:begin";
export const INDEX_END = "# agent-sync:spec-index:end";
export const GENERATED_NOTE = "Generated by agentctl spec index from";

/** The registry check a spec runs when its frontmatter names none. */
export function defaultCheck(id: string): string[] {
  return ["agentctl", "spec", "verify", "--only", id];
}

/** The toolchains a spec's check needs: Quint always, Java for TLC, LemmaScript and Dafny for proofs. */
export function specRequires(spec: SpecDocument): string[] {
  const requires = ["node", "quint"];
  if (spec.rules.some((rule) => rule.kind === "step" || rule.kind === "leadsTo")) requires.push("java");
  if (spec.proof) requires.push("lemmascript", "dafny");
  return requires;
}

/**
 * The registry timeout of a spec's check: the frontmatter's timeout_seconds, or for the
 * default check a budget that covers verify's own limits (120 s per TLC rule, 600 s for
 * the proof) on top of the registry default, so verify reports its own timeouts.
 */
export function specTimeoutSeconds(spec: SpecDocument): number | undefined {
  if (spec.frontmatter.timeout_seconds !== undefined) return spec.frontmatter.timeout_seconds;
  if (spec.frontmatter.check !== undefined) return undefined;
  const tlc = spec.rules.filter((rule) => rule.kind === "step" || rule.kind === "leadsTo").length;
  const budget = DEFAULT_TIMEOUT_SECONDS + tlc * (DEFAULT_TLC_TIMEOUT_MS / 1000) + (spec.proof ? DEFAULT_PROOF_TIMEOUT_MS / 1000 : 0);
  return budget > DEFAULT_TIMEOUT_SECONDS ? Math.min(budget, MAX_TIMEOUT_SECONDS) : undefined;
}

/** The artefacts of a spec's registry entry: the .md, the .qnt and the generated files. */
export function specArtefacts(spec: SpecDocument): string[] {
  if (spec.model === undefined) return [spec.file];
  return [spec.file, spec.model, ...plannedOutputs(spec)];
}

const toml = (value: string) => JSON.stringify(value);
const tomlList = (values: ReadonlyArray<string>) => `[${values.map(toml).join(", ")}]`;

/** One generated registry entry, as TOML. JSON string escapes are valid TOML basic strings. */
export function indexEntry(spec: SpecDocument): string {
  const fm = spec.frontmatter;
  const planned = fm.status === "planned";
  const lines = [
    "[[spec]]",
    `id = ${toml(spec.id)}`,
    `title = ${toml(fm.title)}`,
    `kind = ${toml(fm.kind)}`,
    `tool = "quint"`,
    `status = ${toml(fm.status)}`,
    ...(fm.gate !== undefined ? [`gate = ${toml(fm.gate)}`] : []),
    `artefacts = ${tomlList(specArtefacts(spec))}`,
    ...(fm.covers !== undefined && fm.covers.length > 0 ? [`covers = ${tomlList(fm.covers)}`] : []),
    ...(fm.docs !== undefined && fm.docs.length > 0 ? [`docs = ${tomlList(fm.docs)}`] : []),
    `requires = ${tomlList(specRequires(spec))}`,
    ...(planned ? [] : [`check = ${tomlList(fm.check ?? defaultCheck(spec.id))}`]),
    ...(planned || specTimeoutSeconds(spec) === undefined ? [] : [`timeout_seconds = ${specTimeoutSeconds(spec)}`]),
    ...(fm.max_steps !== undefined || (fm.gate === "required" && (fm.status === "checked" || fm.status === "conformance")) ? [`max_steps = ${fm.max_steps ?? DEFAULT_QUINT_STEPS}`] : []),
    ...(fm.seed !== undefined || (fm.gate === "required" && (fm.status === "checked" || fm.status === "conformance")) ? [`seed = ${toml(fm.seed ?? DEFAULT_QUINT_SEED)}`] : []),
    ...(spec.rules.length > 0 ? [`properties = ${tomlList(spec.rules.map((rule) => rule.name))}`] : []),
    ...(fm.target !== undefined ? [`target = ${toml(fm.target)}`] : []),
    ...(fm.owner !== undefined ? [`owner = ${toml(fm.owner)}`] : []),
    `notes = ${toml(`${GENERATED_NOTE} ${spec.file}; edit the spec, not this entry.${fm.notes !== undefined ? ` ${fm.notes}` : ""}`)}`,
  ];
  return lines.join("\n");
}

/** The managed region of the registry, markers included. */
export function renderIndex(specs: ReadonlyArray<SpecDocument>): string {
  return [
    INDEX_BEGIN,
    "# Generated by agentctl spec index from spec/**/*.md. Edit the specs, then run agentctl spec index --apply.",
    ...specs.flatMap((spec) => ["", indexEntry(spec)]),
    INDEX_END,
  ].join("\n");
}

/** Put the region into the registry text: replace the marked region, or append one. */
export function applyIndex(current: string, region: string): { text: string } | { error: string } {
  const begins = current.split(INDEX_BEGIN).length - 1;
  const ends = current.split(INDEX_END).length - 1;
  if (begins === 0 && ends === 0) return { text: `${current}${current.endsWith("\n") ? "" : "\n"}\n${region}\n` };
  const start = current.indexOf(INDEX_BEGIN);
  const end = current.indexOf(INDEX_END);
  if (begins !== 1 || ends !== 1 || end < start) return { error: `found ${begins} begin and ${ends} end markers in ${REGISTRY_FILE}; fix them by hand` };
  return { text: `${current.slice(0, start)}${region}${current.slice(end + INDEX_END.length)}` };
}

/** `agentctl spec index`: print, check or apply the generated registry entries. */
export function indexChecks(repo: string, mode: "print" | "check" | "apply"): { checks: Check[]; region?: string } {
  const { specs, checks } = selectSpecs(repo);
  if (checks.some((check) => check.status === "error")) return { checks: [...checks, { id: "index", status: "error", detail: "fix the spec files first; the registry was not changed" }] };
  const region = renderIndex(specs);
  const where = resolveInsideRepo(repo, REGISTRY_FILE);
  if ("error" in where) return { checks: [...checks, { id: "index", status: "error", detail: where.error }], region };
  if (!where.exists) {
    const detail = `no ${REGISTRY_FILE}; run agentctl spec init --repo ${displayPath(repo)} --apply first`;
    return { checks: [...checks, { id: "index", status: mode === "print" ? "info" : "error", detail }], region };
  }
  const current = readFileSync(where.real, "utf8");
  const next = applyIndex(current, region);
  if ("error" in next) return { checks: [...checks, { id: "index", status: "error", detail: next.error }], region };
  const decoded = parseRegistry(next.text);
  if (!decoded.ok) {
    return { checks: [...checks, ...decoded.issues.map((issue) => ({ id: `index.registry.${issue.path || "file"}`, status: "error" as const, detail: issue.message })), { id: "index", status: "error", detail: `the registry with these entries would not decode; ${REGISTRY_FILE} was not changed` }], region };
  }
  const changed = next.text !== current;
  const summary = `${specs.length} generated ${specs.length === 1 ? "entry" : "entries"} from spec/**/*.md`;
  if (mode === "check") return { checks: [...checks, { id: "index", status: changed ? "error" : "ok", detail: changed ? `${REGISTRY_FILE} is out of date; run agentctl spec index --apply` : `${REGISTRY_FILE} is up to date: ${summary}` }], region };
  if (mode === "print") return { checks: [...checks, { id: "index", status: "info", detail: changed ? `${summary}; pass --apply to write ${REGISTRY_FILE}` : `${REGISTRY_FILE} is up to date: ${summary}` }], region };
  if (!changed) return { checks: [...checks, { id: "index", status: "ok", detail: `already up to date: ${summary}` }], region };
  const problem = writeConfigFile(repo, REGISTRY_FILE, next.text);
  if (problem !== undefined) return { checks: [...checks, { id: "index", status: "error", detail: `could not write ${REGISTRY_FILE}: ${problem}` }], region };
  return { checks: [...checks, { id: "index", status: "ok", detail: `wrote ${summary} into ${REGISTRY_FILE}` }], region };
}

/**
 * Put `text` at `file`, a path from the repository root inside .agent-configs/, as spec files
 * are written (src/spec-paths.ts): only a regular file whose path has no symbolic link and no
 * .git folder in it is replaced, by renaming a finished temporary file over it. Returns why
 * nothing was written, or undefined.
 */
function writeConfigFile(repo: string, file: string, text: string): string | undefined {
  const target = specTarget(repo, posix.dirname(REGISTRY_FILE), file);
  if ("refused" in target) return target.refused;
  try {
    replaceFile(target, text);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

// ── model, always, sometimes ────────────────────────────────────────────────────────

export type RunOptions = KitOptions & { readonly samples?: number; readonly steps?: number; readonly seed?: string; readonly timeoutMs?: number };

const DEFAULT_SAMPLES = 10_000;
const DEFAULT_STEPS = 20;
/** TLC never stops on an infinite state space, so its runs get a shorter limit than simulation. */
const DEFAULT_TLC_TIMEOUT_MS = 120_000;
const DEFAULT_PROOF_TIMEOUT_MS = 600_000;

/** An IR provider that runs Quint once per spec, however many verbs ask. */
export function cachedProvider(provider: IrProvider): IrProvider {
  const cache = new Map<string, Promise<QuintRun>>();
  return (spec) => {
    let found = cache.get(spec.id);
    if (found === undefined) {
      found = provider(spec);
      cache.set(spec.id, found);
    }
    return found;
  };
}

/** What a verb for frontmatter specs says of a literate one: it runs nothing of it. */
const LITERATE_UNRUN = "a literate spec, which `agentctl spec check` runs";

function literateSkips(options: KitOptions, verb: "model" | "always" | "sometimes"): Check[] {
  const only = options.only ?? [];
  return loadLiterateSpecs(options.repo).specs
    .filter((spec) => only.length === 0 || only.includes(spec.moduleName))
    .map((spec) => ({ id: `${verb}.${spec.moduleName}`, status: "skipped", detail: `${spec.file}: ${LITERATE_UNRUN}` }));
}

/** `agentctl spec model`: each selected model typechecks. */
export async function modelChecks(options: KitOptions): Promise<Check[]> {
  const { specs, checks } = selectSpecs(options.repo, options.only);
  const provider = options.irProvider ?? quintIrProvider(options.repo);
  for (const spec of specs) {
    if (spec.model === undefined) {
      checks.push({ id: `model.${spec.id}`, status: "skipped", detail: "planned: no model yet" });
      continue;
    }
    const run = await provider(spec);
    checks.push(run.ok ? { id: `model.${spec.id}`, status: "ok", detail: `${spec.model} typechecks (quint ${run.ir.quint})` } : { id: `model.${spec.id}`, status: "error", detail: run.error });
  }
  return [...checks, ...literateSkips(options, "model")];
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

type QuintOutcome = {
  readonly status: "ok" | "error";
  readonly detail: string;
  readonly line?: string;
  readonly command: string[];
  readonly durationMs: number;
  readonly exitCode: number | null;
  /** Everything quint printed, for the callers that read statistics or a trace from it. */
  readonly output: string;
};

/** The lines that say what failed and how to reproduce it: the violated properties, the seed, the error. */
function quintFailureLines(output: string): string[] {
  return output.split(/\r?\n/u).map((item) => item.trim()).filter((item) => /^❌ |^Use --seed=|^error: |^Error: (?!The (?:following behavior|behavior up to))/u.test(item)).map((item) => hideHome(safeDetail(item, 500)));
}

/**
 * Run one quint command with stdin closed, in a temporary directory, and judge it by its
 * result line. Exit 0 without the expected line is a failure: Quint has exit-0 paths that
 * check nothing.
 */
async function runQuint(bin: string, args: string[], expected: ReadonlyArray<string>, timeoutMs: number, model?: { readonly absolute: string; readonly path: string }): Promise<QuintOutcome> {
  const work = mkdtempSync(join(tmpdir(), "agent-sync-quint-run-"));
  try {
    const result = await runCommandAsync(bin, args, { cwd: work, timeoutMs, maxBuffer: 16 * 1024 * 1024, env: quintEnv() });
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
    const line = quintResultLine(output);
    // The command as a reader repeats it from the repository root, so a record names no local path.
    const shown = ["quint", ...args.map((arg) => (model !== undefined && arg === model.absolute ? model.path : hideHome(arg)))];
    const base = { command: shown, durationMs: result.durationMs ?? 0, exitCode: result.exitCode, output, ...(line !== undefined ? { line } : {}) };
    if (result.timedOut) return { ...base, status: "error", detail: `timed out after ${timeoutMs / 1000} s` };
    if (line === undefined) return { ...base, status: "error", detail: `printed no result line (exit ${result.exitCode ?? result.errorCode ?? "none"}), so nothing is known\n${hideHome(safeDetail(output, 1_500))}` };
    const passed = expected.some((prefix) => line.startsWith(prefix));
    if (passed && result.exitCode !== 0) return { ...base, status: "error", detail: `${line}, but quint exited ${result.exitCode}` };
    if (!passed) {
      const why = quintFailureLines(output);
      return { ...base, status: "error", detail: [`${line}${result.exitCode === 0 ? " (and quint exited 0)" : ""}`, ...(why.length > 0 ? why : [hideHome(safeDetail(output, 1_500))])].join("\n") };
    }
    return { ...base, status: "ok", detail: line };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function seconds(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** A failed run's detail with its counterexample, and the counterexample for --json. */
function withCounterexample(detail: string, states: ReadonlyArray<string>): { detail: string; counterexample?: TraceExcerpt } {
  if (states.length === 0) return { detail };
  const excerpt = traceExcerpt(states);
  return { detail: `${detail}\nCounterexample, ${excerpt.steps} step${excerpt.steps === 1 ? "" : "s"}:\n${renderExcerpt(excerpt)}`, counterexample: excerpt };
}

const stepCount = (count: number) => `${count} step${count === 1 ? "" : "s"}`;

/**
 * `agentctl spec always`: a seeded quint run per always rule (and per law without
 * parameters) with an explicit --max-samples, and TLC per step and leadsTo rule. A pass
 * must have taken steps: quint run at --verbosity 3 prints the trace lengths and TLC the
 * depth of its search, and a run that never left the initial state is an error, because
 * it checked the rule on the initial state alone. A violation carries its counterexample.
 */
export async function alwaysChecks(options: RunOptions): Promise<Check[]> {
  const { specs, checks } = selectSpecs(options.repo, options.only);
  const samples = options.samples ?? DEFAULT_SAMPLES;
  const steps = options.steps ?? DEFAULT_STEPS;
  const timeoutMs = options.timeoutMs ?? 300_000;
  const tool = await quintTool(options.repo);
  for (const spec of specs) {
    if (spec.model === undefined) {
      checks.push({ id: `always.${spec.id}`, status: "skipped", detail: "planned: no model yet" });
      continue;
    }
    if ("error" in tool) {
      checks.push({ id: `always.${spec.id}`, status: "error", detail: tool.error });
      continue;
    }
    const model = resolve(options.repo, spec.model);
    const seed = options.seed ?? freshSeed();
    const params = new Map<string, number>();
    if (spec.rules.some((rule) => rule.kind === "law")) {
      const run = await (options.irProvider ?? quintIrProvider(options.repo))(spec);
      const view = run.ok ? modelView(run.ir) : undefined;
      if (view !== undefined && !("error" in view)) for (const def of view.defs) params.set(def.name, def.params.length);
    }
    for (const rule of spec.rules) {
      const id = `${spec.id}.${rule.kind}.${rule.name}`;
      if (rule.kind === "always" || (rule.kind === "law" && params.get(rule.name) === 0)) {
        const args = ["run", model, "--invariant", rule.name, "--max-samples", String(samples), "--max-steps", String(steps), "--seed", seed, "--verbosity", "3"];
        const outcome = await runQuint(tool.bin, args, ["[ok]", "[warning] No violation found"], timeoutMs, { absolute: model, path: spec.model });
        const evidence = { command: outcome.command, seed, samples, steps, duration_ms: outcome.durationMs };
        const run = `seed ${seed}, quint ${tool.version}, ${seconds(outcome.durationMs)}`;
        if (outcome.status !== "ok") {
          checks.push({ id, status: "error", ...withCounterexample(outcome.detail, outcome.line?.startsWith("[violation]") ? quintExecution(outcome.output) : []), ...evidence });
          continue;
        }
        // A law without parameters is pure: one state checks it as well as many.
        if (rule.kind === "law") {
          checks.push({ id, status: "ok", detail: `holds (${run})`, ...evidence });
          continue;
        }
        const stepped = stepsTaken(outcome.output, steps);
        if (stepped.coverage === "unknown") {
          checks.push({ id, status: "error", detail: `${outcome.line}, but quint printed no trace length statistics, so it is not known whether any step was taken (${run})`, ...evidence });
          continue;
        }
        const { coverage, taken } = stepped;
        if (coverage === "none") {
          checks.push({ id, status: "error", detail: `no step was taken in ${samples} samples: every run stopped in the initial state, so ${rule.name} was checked on the initial state alone. No event is enabled there; check the guards of the event actions (${run})`, trace_steps: taken, ...evidence });
        } else if (coverage === "early") {
          checks.push({ id, status: "warn", detail: `holds in ${samples} samples, but some runs stopped early: they took ${taken.min} to ${taken.max} steps (average ${taken.average}) of ${steps}. A run stops in a state where no event is enabled (a deadlock), so what it would have reached next was not checked (${run})`, trace_steps: taken, ...evidence });
        } else {
          checks.push({ id, status: "ok", detail: `holds in ${samples} samples of ${stepCount(steps)} each (${run})`, trace_steps: taken, ...evidence });
        }
      } else if (rule.kind === "step" || rule.kind === "leadsTo") {
        if (commandPath("java") === null) {
          checks.push({ id, status: "error", detail: "not run: java was not found on PATH; TLC needs Java 21 or later" });
          continue;
        }
        const port = await freePort();
        const tlcTimeoutMs = options.timeoutMs ?? DEFAULT_TLC_TIMEOUT_MS;
        const args = ["verify", model, "--backend", "tlc", "--temporal", rule.name, "--no-invariant", "--server-endpoint", `localhost:${port}`, "--verbosity", "3"];
        const outcome = await runQuint(tool.bin, args, ["[ok]"], tlcTimeoutMs, { absolute: model, path: spec.model });
        const evidence = { command: outcome.command, duration_ms: outcome.durationMs };
        if (outcome.status !== "ok") {
          const detail = outcome.detail.startsWith("timed out")
            ? `TLC did not finish in ${tlcTimeoutMs / 1000} s. It explores every reachable state, so the model needs a finite state space: bound counters and collections with constants. --timeout raises the limit.`
            : outcome.detail;
          checks.push({ id, status: "error", ...withCounterexample(detail, outcome.line?.startsWith("[violation]") ? tlcCounterexample(outcome.output) : []), ...evidence });
          continue;
        }
        const stats = tlcStats(outcome.output);
        const run = `quint ${tool.version}, ${seconds(outcome.durationMs)}`;
        if (stats === undefined) checks.push({ id, status: "error", detail: `${outcome.line}, but TLC printed no state count, so it is not known whether any step was explored (${run})`, ...evidence });
        else if (stats.depth <= 1) checks.push({ id, status: "error", detail: `TLC found the initial state${stats.distinct === 1 ? "" : "s"} alone (${stats.distinct} distinct, depth ${stats.depth}): no event is ever enabled, so ${rule.name} holds without one step being checked; check the guards of the event actions (${run})`, tlc_states: stats.distinct, tlc_depth: stats.depth, ...evidence });
        else checks.push({ id, status: "ok", detail: `holds under TLC over all ${stats.distinct} reachable states, depth ${stats.depth} (${run})`, tlc_states: stats.distinct, tlc_depth: stats.depth, ...evidence });
      } else if (rule.kind === "law") {
        checks.push(spec.proof
          ? { id, status: "info", detail: "takes parameters, so quint does not run it; agentctl spec proof proves it for all inputs" }
          : { id, status: "warn", detail: "takes parameters, so quint does not run it, and proof is false; cover it with a property test" });
      }
    }
    if (spec.rules.some((rule) => rule.kind === "always" || rule.kind === "step" || rule.kind === "leadsTo")) {
      checks.push({ id: `${spec.id}.deadlock`, status: "info", detail: "deadlocks are sampled, not checked: a quint run that stops before --steps makes its always rule a warning, and TLC runs with -deadlock, so it reports none; add a leadsTo rule if progress matters" });
    }
  }
  return [...checks, ...literateSkips(options, "always")];
}

/**
 * `agentctl spec sometimes`: each sometimes rule is reached by some seeded run. The run's
 * witness is kept for --json, and a witness that is the initial state alone is a warning,
 * because reaching it takes no step.
 */
export async function sometimesChecks(options: RunOptions): Promise<Check[]> {
  const { specs, checks } = selectSpecs(options.repo, options.only);
  const samples = options.samples ?? DEFAULT_SAMPLES;
  const steps = options.steps ?? DEFAULT_STEPS;
  const timeoutMs = options.timeoutMs ?? 300_000;
  const tool = await quintTool(options.repo);
  for (const spec of specs) {
    if (spec.model === undefined) {
      checks.push({ id: `sometimes.${spec.id}`, status: "skipped", detail: "planned: no model yet" });
      continue;
    }
    if ("error" in tool) {
      checks.push({ id: `sometimes.${spec.id}`, status: "error", detail: tool.error });
      continue;
    }
    const seed = options.seed ?? freshSeed();
    for (const rule of spec.rules.filter((item) => item.kind === "sometimes")) {
      const id = `${spec.id}.sometimes.${rule.name}`;
      const model = resolve(options.repo, spec.model);
      const args = ["run", model, "--observation", rule.name, "--no-invariant", "--max-samples", String(samples), "--max-steps", String(steps), "--seed", seed, "--verbosity", "3"];
      const outcome = await runQuint(tool.bin, args, ["[observed]"], timeoutMs, { absolute: model, path: spec.model });
      const evidence = { command: outcome.command, seed, samples, steps, duration_ms: outcome.durationMs };
      if (outcome.status !== "ok") {
        checks.push({ id, status: "error", detail: outcome.detail, ...evidence });
        continue;
      }
      const witness = traceExcerpt(quintExecution(outcome.output));
      const run = `seed ${seed}, quint ${tool.version}`;
      if (witness.states.length === 0) checks.push({ id, status: "ok", detail: `reached within ${samples} samples of up to ${stepCount(steps)}; quint printed no witness, so its length is not known (${run})`, ...evidence });
      else if (witness.steps === 0) checks.push({ id, status: "warn", detail: `holds in the initial state, so reaching it takes no step and shows nothing about the events; name a state that only steps reach (${run})`, witness, ...evidence });
      else checks.push({ id, status: "ok", detail: `reached after ${stepCount(witness.steps)}, within ${samples} samples of up to ${stepCount(steps)} (${run})`, witness, ...evidence });
    }
  }
  return [...checks, ...literateSkips(options, "sometimes")];
}

// ── proof ───────────────────────────────────────────────────────────────────────────

export const LEMMASCRIPT_CONFIG = { "unread-annotations": "error", "run-log": false } as const;

/** The verifier's summary line: N verified, M errors. */
export function dafnySummary(output: string): { verified: number; errors: number } | undefined {
  const matches = [...output.matchAll(/Dafny program verifier finished with (\d+) verified, (\d+) errors?/gu)];
  const last = matches.at(-1);
  return last === undefined ? undefined : { verified: Number(last[1]), errors: Number(last[2]) };
}

/** Lines of `dfy` that `gen` does not have: what a hand edit added. */
function addedLines(gen: string, dfy: string): string[] {
  const generated = new Set(gen.split("\n"));
  return dfy.split("\n").filter((line) => line.trim() !== "" && !generated.has(line));
}

/**
 * `agentctl spec proof`: prove <gen_dir>/<id>.ts of every selected spec with proof: true.
 * The core must be the generator's output and import nothing. It is proved from scratch
 * in a temporary directory with unread-annotations set to error, no LemmaScript-files.txt
 * (so no flags column) and no hand-written .dfy (so no added include or lemma).
 */
export async function proofChecks(options: KitOptions & { readonly timeoutMs?: number }): Promise<Check[]> {
  const { checks: generationChecks, generated } = await generateSpecs({ ...options, irProvider: options.irProvider ?? quintIrProvider(options.repo) });
  const checks: Check[] = generationChecks.filter((check) => check.status === "error" || check.id.startsWith("selection"));
  const selected = selectSpecs(options.repo, options.only).specs.filter((spec) => spec.proof);
  if (selected.length === 0) checks.push({ id: "proof", status: "info", detail: "no selected spec has proof: true" });
  const lsc = resolveProbeCommand(["lsc"], options.repo);
  const toolchains = loadToolchains().toolchains;
  let found: DafnyLookup | undefined;
  for (const spec of selected) {
    const id = `proof.${spec.id}`;
    const core = generated.find((item) => item.spec.id === spec.id)?.files.find((file) => file.kind === "core");
    if (core === undefined) {
      checks.push({ id, status: "error", detail: "not run: the core could not be generated; see the gen checks" });
      continue;
    }
    const where = resolveInsideRepo(options.repo, core.path);
    if ("error" in where) {
      checks.push({ id, status: "error", detail: where.error });
      continue;
    }
    const current = where.exists ? readFileSync(where.real, "utf8") : undefined;
    if (current !== core.content) {
      checks.push({ id, status: "error", detail: `not run: ${core.path} ${current === undefined ? "is missing" : "differs from the generator output"}; run agentctl spec gen --only ${spec.id}` });
      continue;
    }
    if (/^\s*import\s/mu.test(current)) {
      checks.push({ id, status: "error", detail: `not run: ${core.path} imports a module, and LemmaScript would trust a callee outside the proof as an axiom` });
      continue;
    }
    // Without a contract the verifier proves only that the code is well formed, which says
    // nothing about the rules.
    const contracts = (current.match(/^\s*\/\/@ ensures /gmu) ?? []).length;
    if (contracts === 0) {
      checks.push({ id, status: isRequired(spec) ? "error" : "warn", detail: `proof is true, but ${core.path} carries no //@ ensures contract: the spec has no always rule, invariant or law, so there is nothing to prove. Add one, or set proof: false` });
      continue;
    }
    const filesList = join(options.repo, "LemmaScript-files.txt");
    if (existsSync(filesList)) {
      const flagged = readFileSync(filesList, "utf8").split(/\r?\n/u).map((line) => line.trim().split(/\s+/u)).filter((parts) => parts[0] === core.path && parts.length > 2);
      if (flagged.length > 0) {
        checks.push({ id, status: "error", detail: `LemmaScript-files.txt passes flags to ${core.path} (${flagged[0].slice(2).join(" ")}); the kit proves the core with none` });
        continue;
      }
    }
    if (lsc === undefined) {
      checks.push({ id, status: "error", detail: "not run: lsc was not found in node_modules/.bin or on PATH; install it with npm install --save-dev --save-exact --ignore-scripts lemmascript@0.6.14" });
      continue;
    }
    const dafny = (found ??= findDafny());
    if ("reason" in dafny) {
      checks.push({ id, status: "error", detail: `not run: ${dafny.reason}` });
      continue;
    }
    const work = mkdtempSync(join(tmpdir(), "agent-sync-proof-"));
    try {
      const name = basename(core.path);
      writeFileSync(join(work, name), current);
      writeFileSync(join(work, "lemmascript.json"), `${JSON.stringify(LEMMASCRIPT_CONFIG, null, 2)}\n`);
      const timeoutMs = options.timeoutMs ?? DEFAULT_PROOF_TIMEOUT_MS;
      const env = { ...toolchainEnvironment(toolchains.filter((toolchain) => toolchain.id === "dafny" || toolchain.id === "lemmascript")), PATH: `${dirname(dafny.path)}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}` };
      const result = await runCommandAsync(lsc, ["check", "--backend=dafny", name], { cwd: work, timeoutMs, maxBuffer: 16 * 1024 * 1024, env });
      const output = [result.stdout, result.stderr].filter(Boolean).join("\n").split(realpathSync(work)).join("<tmp>").split(work).join("<tmp>");
      const summary = dafnySummary(output);
      const base = { command: ["lsc", "check", "--backend=dafny", core.path], duration_ms: result.durationMs ?? 0, exit_code: result.exitCode };
      if (result.timedOut) {
        checks.push({ id, status: "error", detail: `lsc check timed out after ${timeoutMs / 1000} s`, ...base });
        continue;
      }
      if (result.exitCode !== 0 || summary === undefined || summary.errors > 0) {
        checks.push({ id, status: "error", detail: `${summary === undefined ? "lsc check printed no verifier summary" : `${summary.verified} verified, ${summary.errors} errors`}\n${hideHome(safeDetail(output, 2_500))}`, ...base });
        continue;
      }
      if (summary.verified === 0 || summary.verified < contracts) {
        checks.push({ id, status: "error", detail: `only ${summary.verified} verified for ${contracts} ensures contracts; a contract that produces no verification condition proves nothing`, ...base });
        continue;
      }
      const generatedDfy = join(work, name.replace(/\.ts$/u, ".dfy.gen"));
      const sideDfy = join(dirname(where.real), name.replace(/\.ts$/u, ".dfy"));
      if (existsSync(sideDfy) && existsSync(generatedDfy)) {
        const extra = addedLines(readFileSync(generatedDfy, "utf8"), readFileSync(sideDfy, "utf8"));
        if (extra.length > 0) {
          checks.push({ id, status: "error", detail: `${core.path.replace(/\.ts$/u, ".dfy")} adds ${extra.length} line(s) to the generated Dafny, such as ${JSON.stringify(extra[0].trim())}${extra.some((line) => /^\s*include\b/u.test(line)) ? ", including an include" : ""}; a generated core is proved as generated, so remove the file`, ...base });
          continue;
        }
      }
      checks.push({ id, status: "ok", detail: `${summary.verified} verified, 0 errors for ${contracts} ensures contracts (${seconds(result.durationMs ?? 0)}, unread-annotations error, no includes, no flags)`, ...base });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  return checks;
}

// ── verify ──────────────────────────────────────────────────────────────────────────

/**
 * `agentctl spec verify`: every check the kit has for the selected specs, in order:
 * stories, gen --check, the committed traces against the model, model, always, sometimes
 * and proof. It is the default registry check of a generated entry.
 */
export async function verifyChecks(options: RunOptions): Promise<Check[]> {
  const irProvider = cachedProvider(options.irProvider ?? quintIrProvider(options.repo));
  const shared = { ...options, irProvider };
  const stories = await storiesChecks(shared);
  const gen = await genChecks({ ...shared, check: true });
  const traces = tracesFreshnessChecks(shared);
  const model = await modelChecks(shared);
  const always = await alwaysChecks(shared);
  const sometimes = await sometimesChecks(shared);
  const proof = await proofChecks(shared);
  // The format checks appear once, from stories.
  const formatIds = new Set(stories.checks.filter((check) => check.id.startsWith("spec/") || check.id === "specs" || check.id.startsWith("selection.")).map((check) => check.id));
  const rest = [...gen.checks, ...traces, ...model, ...always, ...sometimes, ...proof].filter((check) => !formatIds.has(check.id) && !String(check.detail).endsWith(LITERATE_UNRUN));
  // Nothing here runs a literate spec, so its parse alone passes nothing.
  const parsed = stories.checks.map((check) => (check.id.startsWith("literate.") && check.status === "ok" ? { ...check, status: "skipped" as const, detail: `${check.detail}, parsed only; run \`agentctl spec check\` to typecheck and run it` } : check));
  return [...parsed, ...rest];
}

// ── review and accept ───────────────────────────────────────────────────────────────

function git(repo: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const result = runCommand("git", ["-C", repo, ...args], { env: { GIT_OPTIONAL_LOCKS: "0" }, timeoutMs: 30_000, maxBuffer: 64 * 1024 * 1024 });
  return { ok: result.exitCode === 0, stdout: result.stdout, stderr: result.stderr };
}

/** What an acceptance covers: the entry's artefacts, and the traces manifest when there is one (it holds each trace's sha256). */
export function acceptedFiles(repo: string, spec: SpecDocument): string[] {
  const files = specArtefacts(spec);
  if (spec.model === undefined) return files;
  const manifest = `${spec.tracesDir}/${TRACES_MANIFEST}`;
  return existsSync(join(repo, manifest)) ? [...files, manifest] : files;
}

/** The fields of a kit check that say how to repeat the run. */
const RUN_FIELDS = ["seed", "samples", "steps", "trace_steps", "tlc_states", "tlc_depth", "command", "duration_ms"] as const;

/**
 * The kit runs behind a passing entry check, from the reports that AGENT_SYNC_SPEC_REPORTS
 * asked its verbs to write: each rule run with its seed, samples and steps, the traces and
 * the proof summary. Undefined when the check ran no kit verb.
 */
function acceptedRuns(dir: string, id: string): Array<Record<string, unknown>> | undefined {
  const ours = (check: Check) => (check.id.startsWith(`${id}.`) && /^(always|sometimes|step|leadsTo|law)\./u.test(check.id.slice(id.length + 1))) || check.id === `proof.${id}` || check.id === `traces.${id}`;
  const runs = new Map<string, Record<string, unknown>>();
  let reports = 0;
  for (const name of readdirSync(dir).filter((item) => item.endsWith(".json")).sort()) {
    let payload: any;
    try {
      payload = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch {
      continue;
    }
    if (!Array.isArray(payload?.checks)) continue;
    reports += 1;
    for (const check of payload.checks as Check[]) {
      if (typeof check?.id !== "string" || !ours(check)) continue;
      runs.set(check.id, {
        id: check.id,
        status: check.status,
        detail: String(check.detail ?? "").split("\n", 1)[0].slice(0, 400),
        ...Object.fromEntries(RUN_FIELDS.filter((field) => check[field] !== undefined).map((field) => [field, check[field]])),
      });
    }
  }
  return reports === 0 ? undefined : [...runs.values()];
}

/** A frontmatter spec that no acceptance covers as it is now. */
export type UnacceptedSpec = { readonly id: string; readonly file: string; readonly detail: string };

/**
 * The frontmatter specs an acceptance covers as they are, and those none does: never accepted,
 * with a record that cannot be read, or with files changed since. A planned spec has nothing
 * to accept, so it is in neither.
 */
export function specAcceptance(repo: string): { readonly accepted: number; readonly unaccepted: ReadonlyArray<UnacceptedSpec> } {
  let accepted = 0;
  const unaccepted = frontmatterSpecs(repo).specs.flatMap((spec): UnacceptedSpec[] => {
    if (spec.frontmatter.status === "planned") return [];
    const read = readAcceptance(repo, spec.id);
    if (read === undefined) return [{ id: spec.id, file: spec.file, detail: "was never accepted" }];
    if ("error" in read) return [{ id: spec.id, file: spec.file, detail: `has an acceptance that cannot be read: ${read.error}` }];
    const found = staleness(repo, read.record, acceptedFiles(repo, spec));
    if (isStale(found)) return [{ id: spec.id, file: spec.file, detail: `changed since its acceptance (${describeStaleness(found)})` }];
    accepted += 1;
    return [];
  });
  return { accepted, unaccepted };
}

/** A line for each frontmatter spec the lock leaves out, which only `accept --only ID` records. */
function unacceptedLines(repo: string): Check[] {
  return specAcceptance(repo).unaccepted.map((spec) => ({
    id: `accept.${spec.id}`,
    status: "warn",
    detail: `spec ${spec.id} (${spec.file}) ${spec.detail}, and spec/lock.json does not cover it: run \`agentctl spec review --only ${spec.id}\`, then \`agentctl spec accept --only ${spec.id} --apply\``,
  }));
}

export type ReviewResult = { readonly checks: Check[]; readonly diffs: ReadonlyArray<{ readonly id: string; readonly file: string; readonly diff: string }> };

/** `agentctl spec review`: what changed in each spec's files since its last acceptance. */
export function reviewChecks(options: KitOptions): ReviewResult {
  const { specs, checks } = selectSpecs(options.repo, options.only);
  const diffs: Array<{ id: string; file: string; diff: string }> = [];
  for (const spec of specs) {
    const files = acceptedFiles(options.repo, spec);
    const read = readAcceptance(options.repo, spec.id);
    const required = isRequired(spec);
    if (read === undefined) {
      checks.push({ id: `review.${spec.id}`, status: "info", detail: `never accepted; ${files.length} files to review: ${files.join(", ")}` });
      continue;
    }
    if ("error" in read) {
      checks.push({ id: `review.${spec.id}`, status: required ? "error" : "warn", detail: read.error });
      continue;
    }
    const found = staleness(options.repo, read.record, files);
    const accepted = `accepted at ${read.record.commit.slice(0, 12)} by ${read.record.accepted_by} on ${read.record.accepted_at}`;
    if (!isStale(found)) {
      checks.push({ id: `review.${spec.id}`, status: "ok", detail: `${accepted}; nothing changed since` });
      continue;
    }
    checks.push({ id: `review.${spec.id}`, status: required ? "error" : "warn", detail: `stale: ${accepted}; since then ${describeStaleness(found)}` });
    const known = git(options.repo, ["cat-file", "-e", `${read.record.commit}^{commit}`]).ok;
    for (const file of [...found.changed, ...found.missing, ...found.added]) {
      if (!known) {
        diffs.push({ id: spec.id, file, diff: `(commit ${read.record.commit.slice(0, 12)} is not in this clone, so only the hash change is known)` });
        continue;
      }
      // The working tree against the accepted commit, so uncommitted edits show too.
      const diff = git(options.repo, ["diff", "--no-color", "--no-ext-diff", read.record.commit, "--", file]);
      const added = found.added.includes(file) && diff.stdout === "" ? git(options.repo, ["diff", "--no-color", "--no-index", "--", "/dev/null", file]) : undefined;
      const text = (added?.stdout || diff.stdout || diff.stderr || "(no textual difference)").split("\n").slice(0, 400).join("\n");
      diffs.push({ id: spec.id, file, diff: hideHome(text) });
    }
  }
  // The ledger covers literate specs, `//@` contracts and spec files removed since sign-off, so
  // a repository that holds only contracts reports them here, as the console's Review does.
  const lit = loadLiterateSpecs(options.repo);
  const lockDiff = diffAgainstLock(options.repo);
  if (lit.specs.length > 0 || readLockFile(options.repo) !== undefined || lockDiff.findings.length > 0) {
    if (lockDiff.findings.length === 0) {
      checks.push({ id: "review.lock", status: "ok", detail: "spec/lock.json matches all literate specs and contracts" });
    } else {
      for (const finding of lockDiff.findings) {
        checks.push({ id: `review.lock.${finding.kind}`, status: "warn", detail: finding.detail });
      }
    }
    for (const item of lockDiff.ambiguous ?? []) checks.push({ id: "review.lock.ambiguous", status: "warn", detail: ambiguityDetail(item) });
  }
  return { checks, diffs };
}

export type AcceptOptions = KitOptions & {
  readonly apply: boolean;
  /** Unproved exceptions to record, each a `//@` contract unit and the reason it stays unproved. */
  readonly unproved?: Readonly<Record<string, string>>;
  readonly now?: () => Date;
  /** Override the toolchains the entry's check probes (tests use this). */
  readonly toolchains?: ReadonlyArray<Toolchain>;
};

/**
 * `agentctl spec accept`: record that a reviewer accepted the current version of a spec.
 * Supports both v1 per-spec `.agent-configs/acceptance/<id>.json` (with `--only ID`)
 * and v2 literate `spec/lock.json`.
 */
export async function acceptChecks(options: AcceptOptions): Promise<{ checks: Check[]; records: Record<string, unknown>[] }> {
  const only = options.only ?? [];
  const records: Record<string, unknown>[] = [];
  const unproved = options.unproved ?? {};
  const exceptions = Object.keys(unproved).length > 0;
  const lit = loadLiterateSpecs(options.repo);
  // The ledger path: literate specs, or changes the ledger holds in a repository without
  // frontmatter specs, such as `//@` contracts alone, which the console signs off the same way.
  const ledgerOnly = (): boolean => {
    if (!exceptions && diffAgainstLock(options.repo).findings.length === 0) return false;
    const frontmatter = selectSpecs(options.repo);
    return frontmatter.specs.length === 0 && !frontmatter.checks.some((check) => check.status === "error");
  };
  const ledger = (): boolean => lit.specs.length > 0 || lit.issues.length > 0 || ledgerOnly();
  // An unproved exception is kept in spec/lock.json, which only the ledger path writes, and whole.
  if (exceptions && !ledger()) {
    return { checks: [{ id: "accept.unproved", status: "error", detail: "--unproved records an exception in spec/lock.json, and accept writes no spec/lock.json in a repository whose specs have frontmatter; accept each of them with --only ID, without --unproved" }], records };
  }
  if (exceptions && only.length > 0) {
    return { checks: [{ id: "accept.unproved", status: "error", detail: "an unproved exception is recorded in spec/lock.json, which --only does not write; run accept without --only" }], records };
  }
  if (only.length === 0 && ledger()) {
    if (lit.issues.length > 0) {
      return { checks: lit.issues.map((i) => ({ id: `accept.${i.file}`, status: "error", detail: i.message })), records };
    }
    const pipeline = await runSpecPipeline(options.repo);
    const failed = pipeline.stages.filter((s) => s.status === "error");
    if (failed.length > 0) {
      return { checks: pipeline.checks, records };
    }
    // A stage its tool's absence skipped checked nothing a sign-off could record.
    const unrun = unrunForTool(pipeline.stages);
    if (unrun) return { checks: [{ id: "accept.lock", status: "error", detail: `not signed off: ${unrun}` }], records };
    const recorded = lit.specs.length > 0 ? `${lit.specs.length} spec(s)` : "the repository's contracts and removals";
    const unpassed = notPassed(pipeline.stages, pipeline.unrun);
    const also = unpassed ? `; ${unpassed}` : "";
    // Every rule no run checked, a line each: the sentence names only the first few.
    const notRun = pipeline.checks.filter((check) => check.id.startsWith("unrun."));
    const refused = exceptionRefusal(options.repo, unproved);
    if (refused) return { checks: [...notRun, { id: "accept.unproved", status: "error", detail: `${refused}; nothing was written` }], records };
    if (!options.apply) {
      const diff = diffAgainstLock(options.repo);
      const lock = readLockFile(options.repo);
      const { contracts } = computeSpecSnapshot(options.repo).lock;
      const ending = Object.keys(lock?.unproved ?? {}).flatMap((unit) => {
        const why = Object.hasOwn(unproved, unit) ? undefined : exceptionEnded(options.repo, unit, contracts);
        return why ? [{ id: `accept.unproved.${unit}`, status: "info" as const, detail: `would clear the unproved exception: it ${why}` }] : [];
      });
      const adding = Object.entries(unproved).map(([unit, reason]) => ({ id: `accept.unproved.${unit}`, status: "info" as const, detail: `would record an unproved exception: ${reason}` }));
      return {
        checks: [...notRun, ...adding, ...ending, { id: "accept.lock", status: "info", detail: `would record ${recorded} into spec/lock.json (${diff.findings.length} pending item(s)); pass --apply to write${also}` }, ...unacceptedLines(options.repo)],
        records,
      };
    }
    const saved = writeLockFile(options.repo, { unprovedUnits: unproved });
    if (!saved.ok) {
      return { checks: [...notRun, { id: "accept.lock", status: "error", detail: saved.error ?? "failed to write spec/lock.json" }], records };
    }
    if (saved.lock) records.push(saved.lock as unknown as Record<string, unknown>);
    const exceptions: Check[] = [
      ...Object.entries(unproved).map(([unit, reason]) => ({ id: `accept.unproved.${unit}`, status: "ok" as const, detail: `recorded an unproved exception: ${reason}` })),
      ...(saved.cleared ?? []).map(({ unit, why }) => ({ id: `accept.unproved.${unit}`, status: "info" as const, detail: `cleared the unproved exception: it ${why}` })),
    ];
    return {
      checks: [...notRun, ...exceptions, { id: "accept.lock", status: "ok", detail: `wrote ${saved.path} for ${recorded}${also}` }, ...unacceptedLines(options.repo)],
      records,
    };
  }
  if (only.length === 0) {
    // No spec of either kind, and nothing in the ledger (ledgerOnly said so): there is nothing to name.
    const frontmatter = selectSpecs(options.repo);
    if (frontmatter.specs.length === 0 && !frontmatter.checks.some((check) => check.status === "error")) {
      const first = existsSync(join(options.repo, REGISTRY_FILE)) ? "Write a spec with" : "Start the registry with `agentctl spec init --repo . --apply`, then write a spec with";
      return { checks: [{ id: "accept", status: "error", detail: `nothing to sign off yet: there is no spec file and no change waiting. ${first} \`agentctl spec new --repo . --name <area> --apply\`, and check it with \`agentctl spec check --repo .\` before you sign it off` }], records };
    }
    const left = specAcceptance(options.repo).unaccepted.map((spec) => spec.id);
    const named = left.length === 0 ? "" : `; not accepted: ${left.join(", ")}`;
    return { checks: [{ id: "accept", status: "error", detail: `name the spec to accept with --only ID${named}` }], records };
  }
  const { specs, checks } = selectSpecs(options.repo, only);
  if (checks.some((check) => check.status === "error")) return { checks: [...checks, { id: "accept", status: "error", detail: "fix the spec files first; nothing was accepted" }], records };
  const head = git(options.repo, ["rev-parse", "HEAD"]);
  if (!head.ok) return { checks: [...checks, { id: "accept", status: "error", detail: `not a git checkout with a commit: ${safeDetail(head.stderr, 300)}` }], records };
  const status = git(options.repo, ["status", "--porcelain", "--untracked-files=normal"]);
  const dirty = status.stdout.split("\n").filter(Boolean);
  if (!status.ok || dirty.length > 0) {
    return { checks: [...checks, { id: "accept", status: "error", detail: `the tree is not clean (${dirty.length} change${dirty.length === 1 ? "" : "s"}, such as ${JSON.stringify(dirty[0]?.slice(3) ?? "")}); commit first, so the acceptance names exactly what was checked` }], records };
  }
  const name = git(options.repo, ["config", "user.name"]).stdout.trim();
  if (name === "") return { checks: [...checks, { id: "accept", status: "error", detail: "git config user.name is empty; accepted_by records it" }], records };
  if (name.includes("@")) return { checks: [...checks, { id: "accept", status: "error", detail: "git config user.name looks like an email address; accepted_by records a name, never an email" }], records };
  const index = indexChecks(options.repo, "check");
  const stale = index.checks.find((check) => check.id === "index" && check.status !== "ok");
  if (stale !== undefined) return { checks: [...checks, { id: "accept", status: "error", detail: `the registry is not ready: ${stale.detail}` }], records };
  for (const spec of specs) {
    const id = `accept.${spec.id}`;
    if (spec.frontmatter.status === "planned") {
      checks.push({ id, status: "error", detail: "a planned spec has no check to pass" });
      continue;
    }
    // The check runs with AGENT_SYNC_SPEC_REPORTS, so a kit check (the default, agentctl spec
    // verify) leaves its runs behind: the record keeps their seeds, samples and steps.
    const reportDir = mkdtempSync(join(tmpdir(), "agent-sync-accept-"));
    let run: Awaited<ReturnType<typeof checkEntries>>;
    let runs: Array<Record<string, unknown>> | undefined;
    try {
      run = await checkEntries({ repo: options.repo, only: [spec.id], env: { [REPORT_ENV]: reportDir }, ...(options.toolchains ? { toolchains: options.toolchains } : {}) });
      runs = acceptedRuns(reportDir, spec.id);
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
    const entryCheck = run.checks.find((check) => check.id === `spec.${spec.id}`);
    if (entryCheck === undefined || entryCheck.status !== "ok") {
      checks.push({ id, status: "error", detail: `agentctl spec check --only ${spec.id} did not pass at HEAD: ${entryCheck === undefined ? "no registry entry ran" : `${entryCheck.status}: ${entryCheck.detail}`}` });
      continue;
    }
    const files = fileHashes(options.repo, acceptedFiles(options.repo, spec));
    const missing = Object.entries(files).filter(([, hash]) => hash === null).map(([path]) => path);
    if (missing.length > 0) {
      checks.push({ id, status: "error", detail: `missing files: ${missing.join(", ")}; run agentctl spec gen --only ${spec.id}` });
      continue;
    }
    const record = {
      schema_version: ACCEPTANCE_SCHEMA_VERSION,
      id: spec.id,
      spec: spec.file,
      files: files as Record<string, string>,
      commit: head.stdout.trim(),
      checks: run.checks.filter((check) => check.id === `spec.${spec.id}` || check.id.startsWith("toolchain.")).map((check) => ({ id: check.id, status: check.status, detail: check.detail, ...(check.command ? { command: check.command } : {}), ...(check.duration_ms !== undefined ? { duration_ms: check.duration_ms } : {}) })),
      ...(runs !== undefined ? { runs } : {}),
      accepted_by: name,
      accepted_at: (options.now ?? (() => new Date()))().toISOString(),
    };
    records.push(record);
    if (!options.apply) {
      checks.push({ id, status: "info", detail: `would record ${Object.keys(files).length} files at ${record.commit.slice(0, 12)} as accepted by ${name}${runs === undefined ? "; the check wrote no kit report, so only its result is kept" : `, with ${runs.length} kit runs`}; pass --apply to write ${acceptanceFile(spec.id)}` });
      continue;
    }
    const problem = writeConfigFile(options.repo, acceptanceFile(spec.id), `${JSON.stringify(record, null, 2)}\n`);
    if (problem !== undefined) {
      checks.push({ id, status: "error", detail: `could not write ${acceptanceFile(spec.id)}: ${problem}` });
      continue;
    }
    checks.push({ id, status: "ok", detail: `wrote ${acceptanceFile(spec.id)}: ${Object.keys(files).length} files at ${record.commit.slice(0, 12)}, accepted by ${name}${runs === undefined ? "; the check wrote no kit report, so only its result is kept" : `, with ${runs.length} kit runs and their seeds`}; commit it` });
  }
  return { checks, records };
}


/** A positive integer option, or an error message. */
export function intOption(args: SpecArgs, key: string, maximum: number): number | undefined | { error: string } {
  const value = lastValue(args, key);
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > maximum) return { error: `${key} needs a whole number from 1 to ${maximum}` };
  return number;
}

// ── command ─────────────────────────────────────────────────────────────────────────

/**
 * When this names a directory, each kit verb also writes its JSON envelope to a new file
 * in it, so a check that chains several verbs leaves one report per verb. accept sets it
 * for the entry's check, so the record keeps the seeds and bounds of the runs it accepted.
 */
export const REPORT_ENV = "AGENT_SYNC_SPEC_REPORTS";

function kitReport(subcommand: string, checks: ReadonlyArray<Check>, options: { json: boolean; title: string; extra?: Record<string, unknown> }): number {
  const dir = process.env[REPORT_ENV];
  if (dir !== undefined && dir !== "") {
    try {
      if (!isAbsolute(dir)) throw new Error("it is not an absolute path");
      // "wx": always a new file, never one that exists or a symlink.
      writeFileSync(join(dir, `${subcommand}-${process.pid}-${randomBytes(4).toString("hex")}.json`), `${JSON.stringify(envelope(checks, options.extra))}\n`, { flag: "wx" });
    } catch (error) {
      console.error(`${REPORT_ENV}: the report was not written: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return report(checks, options);
}

/** Run one kit verb. `args` are already checked against the verb's allowed flags. */
export async function kitCommand(subcommand: string, args: SpecArgs, options: { json: boolean; repo: string }): Promise<number> {
  const only = listValue(args, "--only");
  switch (subcommand) {
    case "stories": {
      const { checks, specs } = await storiesChecks({ repo: options.repo, only });
      return kitReport(subcommand, checks, { json: options.json, title: "Spec stories", extra: { specs } });
    }
    case "traces": {
      const id = lastValue(args, "--id");
      if (id === undefined) {
        console.error("spec traces needs --id ID");
        return 2;
      }
      const n = intOption(args, "--n", 1000);
      const steps = intOption(args, "--steps", 10_000);
      const samples = intOption(args, "--samples", 10_000_000);
      for (const value of [n, steps, samples]) {
        if (typeof value === "object") {
          console.error(value.error);
          return 2;
        }
      }
      const { checks, manifest } = await tracesChecks({ repo: options.repo, id, n: n as number | undefined, steps: steps as number | undefined, samples: samples as number | undefined, seed: lastValue(args, "--seed") });
      return kitReport(subcommand, checks, { json: options.json, title: "Spec traces", extra: manifest === undefined ? {} : { manifest } });
    }
    case "index": {
      const mode = args.flags.has("--check") ? "check" : args.flags.has("--apply") ? "apply" : "print";
      const { checks, region } = indexChecks(options.repo, mode);
      if (!options.json && mode === "print" && region !== undefined && !checks.some((check) => check.status === "error")) {
        process.stdout.write(`${region}\n`);
        for (const check of checks) console.error(`${check.id}: ${check.detail}`);
        return 0;
      }
      return kitReport(subcommand, checks, { json: options.json, title: "Spec index", extra: region === undefined ? {} : { region } });
    }
    case "model":
      return kitReport(subcommand, await modelChecks({ repo: options.repo, only }), { json: options.json, title: "Spec model" });
    case "always":
    case "sometimes":
    case "verify": {
      const samples = intOption(args, "--samples", 10_000_000);
      const steps = intOption(args, "--steps", 10_000);
      const timeout = intOption(args, "--timeout", 86_400);
      for (const value of [samples, steps, timeout]) {
        if (typeof value === "object") {
          console.error(value.error);
          return 2;
        }
      }
      const seed = lastValue(args, "--seed");
      if (seed !== undefined && !SEED.test(seed)) {
        console.error(`--seed ${seed} is not a decimal or 0x hex number`);
        return 2;
      }
      const run: RunOptions = { repo: options.repo, only, ...(samples !== undefined ? { samples: samples as number } : {}), ...(steps !== undefined ? { steps: steps as number } : {}), ...(seed !== undefined ? { seed } : {}), ...(timeout !== undefined ? { timeoutMs: (timeout as number) * 1000 } : {}) };
      const checks = subcommand === "always" ? await alwaysChecks(run) : subcommand === "sometimes" ? await sometimesChecks(run) : await verifyChecks(run);
      return kitReport(subcommand, checks, { json: options.json, title: `Spec ${subcommand}` });
    }
    case "proof": {
      const timeout = intOption(args, "--timeout", 86_400);
      if (typeof timeout === "object") {
        console.error(timeout.error);
        return 2;
      }
      return kitReport(subcommand, await proofChecks({ repo: options.repo, only, ...(timeout !== undefined ? { timeoutMs: timeout * 1000 } : {}) }), { json: options.json, title: "Spec proof" });
    }
    case "review": {
      const { checks, diffs } = reviewChecks({ repo: options.repo, only });
      if (!options.json) {
        for (const item of diffs) console.log(`── ${item.id}: ${item.file}\n${item.diff}`);
      }
      return kitReport(subcommand, checks, { json: options.json, title: "Spec review", extra: { diffs } });
    }
    case "accept": {
      // Each `--unproved UNIT=REASON` records an exception; the reason runs to the end of the value.
      const unproved: Record<string, string> = {};
      for (const value of args.values.get("--unproved") ?? []) {
        const equals = value.indexOf("=");
        const unit = equals === -1 ? "" : value.slice(0, equals).trim();
        const reason = equals === -1 ? "" : value.slice(equals + 1).trim();
        if (unit === "" || reason === "") {
          console.error(`--unproved ${value} is not UNIT=REASON, as --unproved "src/pay.ts#refund=the total is checked where it is read"`);
          return 2;
        }
        unproved[unit] = reason;
      }
      const { checks, records } = await acceptChecks({ repo: options.repo, only, apply: args.flags.has("--apply"), unproved });
      return kitReport(subcommand, checks, { json: options.json, title: args.flags.has("--apply") ? "Spec accept" : "Spec accept (dry run)", extra: { records } });
    }
    case "gen": {
      const { checks, files } = await genChecks({ repo: options.repo, only, check: args.flags.has("--check"), vibe: args.flags.has("--vibe") });
      return kitReport(subcommand, checks, { json: options.json, title: args.flags.has("--check") ? "Spec gen --check" : "Spec gen", extra: { files } });
    }
    default:
      console.error(`unknown spec kit command: ${subcommand}`);
      return 2;
  }
}
