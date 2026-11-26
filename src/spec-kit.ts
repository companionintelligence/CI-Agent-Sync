// `agentctl spec` verbs for spec/**/*.md: the spec kit.
//
//   stories   parse and validate every spec, and cross-check its rules against the model
//
// The other verbs (gen, traces, index, model, always, sometimes, proof, verify, review,
// accept) build on the same loading and IR steps. Every verb prints the standard envelope
// with --json, and exits 1 when any check is an error.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { runCommandAsync, safeDetail } from "./core.ts";
import { parseItfTrace } from "./itf.ts";
import { loadSpecs, type SpecDocument, type SpecIssue } from "./spec-format.ts";
import { QUINT_MISSING, QUINT_PINNED, loadModelIr, quintEnv, quintVersion, resolveQuint, sha256, type QuintRun } from "./quint-ir.ts";
import { HEADER_PREFIX, SPEC_GEN_VERSION, generate, plannedOutputs, type GenFile, type GenSources } from "./spec-gen.ts";
import { REGISTRY_FILE, parseRegistry } from "./spec-registry.ts";
import { modelView, ruleChecks } from "./spec-rules.ts";
import { displayPath, hideHome } from "./toolchains.ts";
import { lastValue, listValue, report, resolveInsideRepo, type Check, type SpecArgs } from "./verification.ts";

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
    case "gen": {
      const { checks, files } = await genChecks({ repo: options.repo, only, check: args.flags.has("--check"), vibe: args.flags.has("--vibe") });
      return report(checks, { json: options.json, title: args.flags.has("--check") ? "Spec gen --check" : "Spec gen", extra: { files } });
    }
    default:
      console.error(`unknown spec kit command: ${subcommand}`);
      return 2;
  }
}
