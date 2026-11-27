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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { commandPath, runCommand, runCommandAsync, safeDetail } from "./core.ts";
import { ACCEPTANCE_SCHEMA_VERSION, acceptanceFile, describeStaleness, fileHashes, isStale, readAcceptance, staleness } from "./spec-acceptance.ts";
import { parseItfTrace } from "./itf.ts";
import { loadSpecs, type SpecDocument, type SpecIssue } from "./spec-format.ts";
import { QUINT_MISSING, QUINT_PINNED, loadModelIr, quintEnv, quintVersion, resolveQuint, sha256, type QuintRun } from "./quint-ir.ts";
import { HEADER_PREFIX, SPEC_GEN_VERSION, generate, plannedOutputs, type GenFile, type GenSources } from "./spec-gen.ts";
import { REGISTRY_FILE, parseRegistry } from "./spec-registry.ts";
import { modelView, ruleChecks } from "./spec-rules.ts";
import { displayPath, hideHome, resolveProbeCommand, toolchainEnvironment, type Toolchain } from "./toolchains.ts";
import { checkEntries, lastValue, listValue, loadToolchains, report, resolveInsideRepo, type Check, type SpecArgs } from "./verification.ts";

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

/** Load and select the specs, with one error check per format problem. */
export function selectSpecs(repo: string, only: ReadonlyArray<string> = []): { specs: SpecDocument[]; checks: Check[] } {
  const loaded = loadSpecs(repo);
  const checks = loaded.issues.map(issueCheck);
  if (loaded.files.length === 0) checks.push({ id: "specs", status: "info", detail: "no spec/**/*.md files" });
  for (const id of only) {
    if (!loaded.specs.some((spec) => spec.id === id) && !loaded.issues.some((issue) => issue.path === "frontmatter.id")) checks.push({ id: `selection.only.${id}`, status: "error", detail: "no spec has this id" });
  }
  return { specs: loaded.specs.filter((spec) => only.length === 0 || only.includes(spec.id)), checks };
}

export type StoriesResult = { readonly checks: Check[]; readonly specs: ReadonlyArray<Record<string, unknown>> };

/** `agentctl spec stories`: the format, then the rules against each model. */
export async function storiesChecks(options: KitOptions): Promise<StoriesResult> {
  const { specs, checks } = selectSpecs(options.repo, options.only);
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

/** `agentctl spec gen`: write the outputs, or with --check compare them and write nothing. */
export async function genChecks(options: KitOptions & { check?: boolean; vibe?: boolean }): Promise<{ checks: Check[]; files: string[] }> {
  const { checks, generated } = await generateSpecs(options);
  const written = new Map<string, string>();
  const paths: string[] = [];
  for (const { spec, files } of generated) {
    let failed = false;
    for (const file of files) {
      const earlier = written.get(file.path);
      if (earlier !== undefined) {
        if (earlier !== file.content) checks.push({ id: `gen.${file.path}`, status: "error", detail: "two specs generate different contents for this path" });
        continue;
      }
      written.set(file.path, file.content);
      paths.push(file.path);
      const where = resolveInsideRepo(options.repo, file.path);
      if ("error" in where) {
        checks.push({ id: `gen.${file.path}`, status: "error", detail: where.error });
        failed = true;
        continue;
      }
      const current = where.exists ? readFileSync(where.real, "utf8") : undefined;
      if (options.check === true) {
        if (current === file.content) checks.push({ id: `gen.${file.path}`, status: "ok", detail: "matches the generator output" });
        else {
          failed = true;
          checks.push({ id: `gen.${file.path}`, status: "error", detail: current === undefined ? `missing; run agentctl spec gen --only ${spec.id}` : `differs from the generator output; run agentctl spec gen --only ${spec.id}` });
        }
        continue;
      }
      if (current === file.content) {
        checks.push({ id: `gen.${file.path}`, status: "ok", detail: "up to date" });
        continue;
      }
      if (current !== undefined && !isGenerated(current)) {
        failed = true;
        checks.push({ id: `gen.${file.path}`, status: "error", detail: "exists without the generated header; it was not overwritten" });
        continue;
      }
      try {
        mkdirSync(dirname(where.real), { recursive: true });
        writeFileSync(where.real, file.content, current === undefined ? { flag: "wx" } : {});
        checks.push({ id: `gen.${file.path}`, status: "ok", detail: current === undefined ? "written" : "updated" });
      } catch (error) {
        failed = true;
        checks.push({ id: `gen.${file.path}`, status: "error", detail: `could not write: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
    checks.push({ id: `gen.${spec.id}`, status: failed ? "error" : "ok", detail: `${files.length} files from ${spec.model}${spec.proof ? " (proof: true)" : ""}${options.check === true ? (failed ? ": drift" : ": no drift") : ""}` });
  }
  return { checks, files: paths };
}

// ── traces ──────────────────────────────────────────────────────────────────────────

export const TRACES_MANIFEST = "manifest.json";
const DROPPED_META = ["timestamp", "description"] as const;
const SEED = /^(?:0x[0-9a-fA-F]{1,16}|\d{1,19})$/u;

/** A fresh seed, written the way Quint prints one. */
export function freshSeed(): string {
  return `0x${randomBytes(4).toString("hex")}`;
}

/** Quint's result line, without the timing in parentheses, or undefined when it printed none. */
export function quintResultLine(output: string): string | undefined {
  const line = output.split(/\r?\n/u).map((item) => item.trim()).find((item) => /^\[(ok|warning|violation|observed|not observed|error)\]/u.test(item));
  return line?.replace(/\s*\([^()]*\)\.?\s*$/u, "");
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
  const tool = await quintTool(options.repo);
  if ("error" in tool) return { checks: [...checks, { id: `traces.${spec.id}`, status: "error", detail: tool.error }] };
  const destination = resolveInsideRepo(options.repo, spec.tracesDir);
  if ("error" in destination) return { checks: [...checks, { id: `traces.${spec.id}`, status: "error", detail: destination.error }] };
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
    if (result.exitCode !== 0 || line === undefined || !line.startsWith("[ok]")) {
      const why = result.timedOut ? `timed out after ${timeoutMs / 1000} s` : line === undefined ? "printed no result line" : line;
      return { checks: [...checks, { id: `traces.${spec.id}`, status: "error", detail: `quint run --mbt ${why}; no traces were written\n${hideHome(safeDetail(output, 2_000))}` }] };
    }
    const names = Array.from({ length: n }, (_, index) => `trace-${index}.itf.json`);
    const contents = new Map<string, string>();
    for (const name of names) {
      const file = join(work, name);
      if (!existsSync(file)) return { checks: [...checks, { id: `traces.${spec.id}`, status: "error", detail: `quint wrote no ${name}; no traces were written` }] };
      let text = readFileSync(file, "utf8");
      try {
        const trace = parseItfTrace(text);
        if (!trace.vars.includes("mbt::actionTaken")) throw new Error("it has no mbt::actionTaken");
        // Quint stamps #meta with the wall-clock time and the local time zone. Drop both, so
        // a trace depends only on the model, the seed and the Quint version.
        const raw = JSON.parse(text);
        if (raw["#meta"] && typeof raw["#meta"] === "object") {
          for (const key of DROPPED_META) delete raw["#meta"][key];
        }
        text = `${JSON.stringify(raw)}\n`;
      } catch (error) {
        return { checks: [...checks, { id: `traces.${spec.id}`, status: "error", detail: `${name} is not an MBT trace: ${error instanceof Error ? error.message : String(error)}` }] };
      }
      contents.set(name, text);
    }
    mkdirSync(destination.real, { recursive: true });
    const manifestFile = join(destination.real, TRACES_MANIFEST);
    if (existsSync(manifestFile)) {
      // Remove the traces the previous run wrote, and only those.
      try {
        const previous = JSON.parse(readFileSync(manifestFile, "utf8"));
        for (const name of Array.isArray(previous.traces) ? previous.traces : []) {
          if (typeof name === "string" && /^trace-\d+\.itf\.json$/u.test(name) && !contents.has(name)) rmSync(join(destination.real, name), { force: true });
        }
      } catch {
        return { checks: [...checks, { id: `traces.${spec.id}`, status: "error", detail: `${spec.tracesDir}/${TRACES_MANIFEST} is not a manifest this command wrote; it was left alone` }] };
      }
    }
    for (const [name, text] of contents) writeFileSync(join(destination.real, name), text);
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
      traces: names,
    };
    writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    checks.push({ id: `traces.${spec.id}`, status: "ok", detail: `wrote ${n} trace${n === 1 ? "" : "s"} of up to ${steps} steps to ${spec.tracesDir} (seed ${seed}, ${samples} samples, quint ${tool.version})` });
    if (tool.version !== QUINT_PINNED) checks.push({ id: `traces.${spec.id}.quint`, status: "warn", detail: `quint ${tool.version}; pinned ${QUINT_PINNED}, and seeds differ between versions` });
    return { checks, manifest };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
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
  try {
    writeFileSync(where.real, next.text);
  } catch (error) {
    return { checks: [...checks, { id: "index", status: "error", detail: `could not write ${REGISTRY_FILE}: ${error instanceof Error ? error.message : String(error)}` }], region };
  }
  return { checks: [...checks, { id: "index", status: "ok", detail: `wrote ${summary} into ${REGISTRY_FILE}` }], region };
}

// ── model, always, sometimes ────────────────────────────────────────────────────────

export type RunOptions = KitOptions & { readonly samples?: number; readonly steps?: number; readonly seed?: string; readonly timeoutMs?: number };

const DEFAULT_SAMPLES = 10_000;
const DEFAULT_STEPS = 20;
/** TLC never stops on an infinite state space, so its runs get a shorter limit than simulation. */
const DEFAULT_TLC_TIMEOUT_MS = 120_000;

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
  return checks;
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

type QuintOutcome = { readonly status: "ok" | "error"; readonly detail: string; readonly line?: string; readonly command: string[]; readonly durationMs: number; readonly exitCode: number | null };

/**
 * Run one quint command with stdin closed, in a temporary directory, and judge it by its
 * result line. Exit 0 without the expected line is a failure: Quint has exit-0 paths that
 * check nothing.
 */
async function runQuint(bin: string, args: string[], expected: ReadonlyArray<string>, timeoutMs: number): Promise<QuintOutcome> {
  const work = mkdtempSync(join(tmpdir(), "agent-sync-quint-run-"));
  try {
    const result = await runCommandAsync(bin, args, { cwd: work, timeoutMs, maxBuffer: 16 * 1024 * 1024, env: quintEnv() });
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
    const line = quintResultLine(output);
    const shown = ["quint", ...args.map((arg) => hideHome(arg))];
    const base = { command: shown, durationMs: result.durationMs ?? 0, exitCode: result.exitCode, ...(line !== undefined ? { line } : {}) };
    if (result.timedOut) return { ...base, status: "error", detail: `timed out after ${timeoutMs / 1000} s` };
    if (line === undefined) return { ...base, status: "error", detail: `printed no result line (exit ${result.exitCode ?? result.errorCode ?? "none"}), so nothing is known\n${hideHome(safeDetail(output, 1_500))}` };
    const passed = expected.some((prefix) => line.startsWith(prefix));
    if (passed && result.exitCode !== 0) return { ...base, status: "error", detail: `${line}, but quint exited ${result.exitCode}` };
    if (!passed) return { ...base, status: "error", detail: `${line}${result.exitCode === 0 ? " (and quint exited 0)" : ""}\n${hideHome(safeDetail(output, 1_500))}` };
    return { ...base, status: "ok", detail: line };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function seconds(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/**
 * `agentctl spec always`: a seeded quint run per always rule (and per law without
 * parameters) with an explicit --max-samples, and TLC per step and leadsTo rule.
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
        const args = ["run", model, "--invariant", rule.name, "--max-samples", String(samples), "--max-steps", String(steps), "--seed", seed, "--verbosity", "1"];
        const outcome = await runQuint(tool.bin, args, ["[ok]", "[warning] No violation found"], timeoutMs);
        checks.push({ id, status: outcome.status, detail: outcome.status === "ok" ? `holds in ${samples} samples of up to ${steps} steps (seed ${seed}, quint ${tool.version}, ${seconds(outcome.durationMs)})` : outcome.detail, command: outcome.command, seed, samples, steps, duration_ms: outcome.durationMs });
      } else if (rule.kind === "step" || rule.kind === "leadsTo") {
        if (commandPath("java") === null) {
          checks.push({ id, status: "error", detail: "not run: java was not found on PATH; TLC needs Java 21 or later" });
          continue;
        }
        const port = await freePort();
        const tlcTimeoutMs = options.timeoutMs ?? DEFAULT_TLC_TIMEOUT_MS;
        const args = ["verify", model, "--backend", "tlc", "--temporal", rule.name, "--no-invariant", "--server-endpoint", `localhost:${port}`, "--verbosity", "1"];
        const outcome = await runQuint(tool.bin, args, ["[ok]"], tlcTimeoutMs);
        const detail = outcome.status === "ok"
          ? `holds under TLC over every reachable state (quint ${tool.version}, ${seconds(outcome.durationMs)})`
          : outcome.detail.startsWith("timed out")
            ? `TLC did not finish in ${tlcTimeoutMs / 1000} s. It explores every reachable state, so the model needs a finite state space: bound counters and collections with constants. --timeout raises the limit.`
            : outcome.detail;
        checks.push({ id, status: outcome.status, detail, command: outcome.command, duration_ms: outcome.durationMs });
      } else if (rule.kind === "law") {
        checks.push(spec.proof
          ? { id, status: "info", detail: "takes parameters, so quint does not run it; agentctl spec proof proves it for all inputs" }
          : { id, status: "warn", detail: "takes parameters, so quint does not run it, and proof is false; cover it with a property test" });
      }
    }
    if (spec.rules.some((rule) => rule.kind === "step" || rule.kind === "leadsTo")) {
      checks.push({ id: `${spec.id}.deadlock`, status: "info", detail: "deadlocks are not checked: quint run ends a stuck trace silently and TLC runs with -deadlock; add a liveness rule if progress matters" });
    }
  }
  return checks;
}

/** `agentctl spec sometimes`: each sometimes rule is reached by some seeded run. */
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
      const args = ["run", resolve(options.repo, spec.model), "--observation", rule.name, "--no-invariant", "--max-samples", String(samples), "--max-steps", String(steps), "--seed", seed, "--verbosity", "1"];
      const outcome = await runQuint(tool.bin, args, ["[observed]"], timeoutMs);
      checks.push({ id: `${spec.id}.sometimes.${rule.name}`, status: outcome.status, detail: outcome.status === "ok" ? `reached within ${samples} samples of up to ${steps} steps (seed ${seed}, quint ${tool.version})` : outcome.detail, command: outcome.command, seed, samples, steps, duration_ms: outcome.durationMs });
    }
  }
  return checks;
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
  const dafnyToolchain = toolchains.find((toolchain) => toolchain.id === "dafny");
  const dafnyCandidates = dafnyToolchain?.probe?.kind === "command" ? dafnyToolchain.probe.commands : ["dafny"];
  const dafny = resolveProbeCommand(dafnyCandidates, options.repo);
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
    if (dafny === undefined) {
      checks.push({ id, status: "error", detail: "not run: dafny was not found on PATH; install Dafny 4.11.0 from its release zip" });
      continue;
    }
    const work = mkdtempSync(join(tmpdir(), "agent-sync-proof-"));
    try {
      const name = basename(core.path);
      writeFileSync(join(work, name), current);
      writeFileSync(join(work, "lemmascript.json"), `${JSON.stringify(LEMMASCRIPT_CONFIG, null, 2)}\n`);
      const timeoutMs = options.timeoutMs ?? 600_000;
      const env = { ...toolchainEnvironment(toolchains.filter((toolchain) => toolchain.id === "dafny" || toolchain.id === "lemmascript")), PATH: `${dirname(dafny)}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}` };
      const result = await runCommandAsync(lsc, ["check", "--backend=dafny", name], { cwd: work, timeoutMs, maxBuffer: 16 * 1024 * 1024, env });
      const output = [result.stdout, result.stderr].filter(Boolean).join("\n").split(realpathSync(work)).join("<tmp>").split(work).join("<tmp>");
      const summary = dafnySummary(output);
      const contracts = (current.match(/^\s*\/\/@ ensures /gmu) ?? []).length;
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
 * stories, gen --check, model, always, sometimes and proof. It is the default registry
 * check of a generated entry.
 */
export async function verifyChecks(options: RunOptions): Promise<Check[]> {
  const irProvider = cachedProvider(options.irProvider ?? quintIrProvider(options.repo));
  const shared = { ...options, irProvider };
  const stories = await storiesChecks(shared);
  const gen = await genChecks({ ...shared, check: true });
  const model = await modelChecks(shared);
  const always = await alwaysChecks(shared);
  const sometimes = await sometimesChecks(shared);
  const proof = await proofChecks(shared);
  // The format checks appear once, from stories.
  const formatIds = new Set(stories.checks.filter((check) => check.id.startsWith("spec/") || check.id === "specs" || check.id.startsWith("selection.")).map((check) => check.id));
  const rest = [...gen.checks, ...model, ...always, ...sometimes, ...proof].filter((check) => !formatIds.has(check.id));
  return [...stories.checks, ...rest];
}

// ── review and accept ───────────────────────────────────────────────────────────────

function git(repo: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const result = runCommand("git", ["-C", repo, ...args], { env: { GIT_OPTIONAL_LOCKS: "0" }, timeoutMs: 30_000, maxBuffer: 64 * 1024 * 1024 });
  return { ok: result.exitCode === 0, stdout: result.stdout, stderr: result.stderr };
}

export type ReviewResult = { readonly checks: Check[]; readonly diffs: ReadonlyArray<{ readonly id: string; readonly file: string; readonly diff: string }> };

/** `agentctl spec review`: what changed in each spec's files since its last acceptance. */
export function reviewChecks(options: KitOptions): ReviewResult {
  const { specs, checks } = selectSpecs(options.repo, options.only);
  const diffs: Array<{ id: string; file: string; diff: string }> = [];
  for (const spec of specs) {
    const files = specArtefacts(spec);
    const read = readAcceptance(options.repo, spec.id);
    const required = spec.frontmatter.gate === "required" && (spec.frontmatter.status === "checked" || spec.frontmatter.status === "conformance");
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
  return { checks, diffs };
}

export type AcceptOptions = KitOptions & {
  readonly apply: boolean;
  readonly now?: () => Date;
  /** Override the toolchains the entry's check probes (tests use this). */
  readonly toolchains?: ReadonlyArray<Toolchain>;
};

/**
 * `agentctl spec accept`: record that a reviewer accepted the current version of a spec.
 * With --apply it needs a clean tree, an up-to-date registry and the entry's check passing
 * at HEAD, then writes .agent-configs/acceptance/<id>.json.
 */
export async function acceptChecks(options: AcceptOptions): Promise<{ checks: Check[]; records: Record<string, unknown>[] }> {
  const only = options.only ?? [];
  const records: Record<string, unknown>[] = [];
  if (only.length === 0) return { checks: [{ id: "accept", status: "error", detail: "name the spec to accept with --only ID" }], records };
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
    const run = await checkEntries({ repo: options.repo, only: [spec.id], ...(options.toolchains ? { toolchains: options.toolchains } : {}) });
    const entryCheck = run.checks.find((check) => check.id === `spec.${spec.id}`);
    if (entryCheck === undefined || entryCheck.status !== "ok") {
      checks.push({ id, status: "error", detail: `agentctl spec check --only ${spec.id} did not pass at HEAD: ${entryCheck === undefined ? "no registry entry ran" : `${entryCheck.status}: ${entryCheck.detail}`}` });
      continue;
    }
    const files = fileHashes(options.repo, specArtefacts(spec));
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
      accepted_by: name,
      accepted_at: (options.now ?? (() => new Date()))().toISOString(),
    };
    records.push(record);
    if (!options.apply) {
      checks.push({ id, status: "info", detail: `would record ${Object.keys(files).length} files at ${record.commit.slice(0, 12)} as accepted by ${name}; pass --apply to write ${acceptanceFile(spec.id)}` });
      continue;
    }
    const where = resolveInsideRepo(options.repo, acceptanceFile(spec.id));
    if ("error" in where) {
      checks.push({ id, status: "error", detail: where.error });
      continue;
    }
    try {
      mkdirSync(dirname(where.real), { recursive: true });
      writeFileSync(where.real, `${JSON.stringify(record, null, 2)}\n`);
      checks.push({ id, status: "ok", detail: `wrote ${acceptanceFile(spec.id)}: ${Object.keys(files).length} files at ${record.commit.slice(0, 12)}, accepted by ${name}; commit it` });
    } catch (error) {
      checks.push({ id, status: "error", detail: `could not write ${acceptanceFile(spec.id)}: ${error instanceof Error ? error.message : String(error)}` });
    }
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

/** Run one kit verb. `args` are already checked against the verb's allowed flags. */
export async function kitCommand(subcommand: string, args: SpecArgs, options: { json: boolean; repo: string }): Promise<number> {
  const only = listValue(args, "--only");
  switch (subcommand) {
    case "stories": {
      const { checks, specs } = await storiesChecks({ repo: options.repo, only });
      return report(checks, { json: options.json, title: "Spec stories", extra: { specs } });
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
      return report(checks, { json: options.json, title: "Spec traces", extra: manifest === undefined ? {} : { manifest } });
    }
    case "index": {
      const mode = args.flags.has("--check") ? "check" : args.flags.has("--apply") ? "apply" : "print";
      const { checks, region } = indexChecks(options.repo, mode);
      if (!options.json && mode === "print" && region !== undefined && !checks.some((check) => check.status === "error")) {
        process.stdout.write(`${region}\n`);
        for (const check of checks) console.error(`${check.id}: ${check.detail}`);
        return 0;
      }
      return report(checks, { json: options.json, title: "Spec index", extra: region === undefined ? {} : { region } });
    }
    case "model":
      return report(await modelChecks({ repo: options.repo, only }), { json: options.json, title: "Spec model" });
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
      return report(checks, { json: options.json, title: `Spec ${subcommand}` });
    }
    case "proof": {
      const timeout = intOption(args, "--timeout", 86_400);
      if (typeof timeout === "object") {
        console.error(timeout.error);
        return 2;
      }
      return report(await proofChecks({ repo: options.repo, only, ...(timeout !== undefined ? { timeoutMs: timeout * 1000 } : {}) }), { json: options.json, title: "Spec proof" });
    }
    case "review": {
      const { checks, diffs } = reviewChecks({ repo: options.repo, only });
      if (!options.json) {
        for (const item of diffs) console.log(`── ${item.id}: ${item.file}\n${item.diff}`);
      }
      return report(checks, { json: options.json, title: "Spec review", extra: { diffs } });
    }
    case "accept": {
      const { checks, records } = await acceptChecks({ repo: options.repo, only, apply: args.flags.has("--apply") });
      return report(checks, { json: options.json, title: args.flags.has("--apply") ? "Spec accept" : "Spec accept (dry run)", extra: { records } });
    }
    case "gen": {
      const { checks, files } = await genChecks({ repo: options.repo, only, check: args.flags.has("--check"), vibe: args.flags.has("--vibe") });
      return report(checks, { json: options.json, title: args.flags.has("--check") ? "Spec gen --check" : "Spec gen", extra: { files } });
    }
    default:
      console.error(`unknown spec kit command: ${subcommand}`);
      return 2;
  }
}
