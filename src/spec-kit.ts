// `agentctl spec` verbs for spec/**/*.md: the spec kit.
//
//   stories   parse and validate every spec, and cross-check its rules against the model
//
// The other verbs (gen, traces, index, model, always, sometimes, proof, verify, review,
// accept) build on the same loading and IR steps. Every verb prints the standard envelope
// with --json, and exits 1 when any check is an error.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadSpecs, type SpecDocument, type SpecIssue } from "./spec-format.ts";
import { QUINT_MISSING, QUINT_PINNED, loadModelIr, quintVersion, resolveQuint, sha256, type QuintRun } from "./quint-ir.ts";
import { HEADER_PREFIX, generate, type GenFile, type GenSources } from "./spec-gen.ts";
import { modelView, ruleChecks } from "./spec-rules.ts";
import { displayPath } from "./toolchains.ts";
import { listValue, report, resolveInsideRepo, type Check, type SpecArgs } from "./verification.ts";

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

// ── command ─────────────────────────────────────────────────────────────────────────

/** Run one kit verb. `args` are already checked against the verb's allowed flags. */
export async function kitCommand(subcommand: string, args: SpecArgs, options: { json: boolean; repo: string }): Promise<number> {
  const only = listValue(args, "--only");
  switch (subcommand) {
    case "stories": {
      const { checks, specs } = await storiesChecks({ repo: options.repo, only });
      return report(checks, { json: options.json, title: "Spec stories", extra: { specs } });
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
