// `agentctl spec` verbs for spec/**/*.md: the spec kit.
//
//   stories   parse and validate every spec, and cross-check its rules against the model
//
// The other verbs (gen, traces, index, model, always, sometimes, proof, verify, review,
// accept) build on the same loading and IR steps. Every verb prints the standard envelope
// with --json, and exits 1 when any check is an error.

import { join } from "node:path";
import { editDistance } from "./spec-registry.ts";
import { loadSpecs, type SpecDocument, type SpecIssue, type SpecRule } from "./spec-format.ts";
import {
  QUINT_MISSING,
  QUINT_PINNED,
  definitionTraits,
  formatLoc,
  loadModelIr,
  mainModule,
  moduleDeclarations,
  quintVersion,
  resolveQuint,
  resultType,
  type DefTraits,
  type ModelDef,
  type ModelIr,
  type QType,
  type QuintRun,
} from "./quint-ir.ts";
import { displayPath } from "./toolchains.ts";
import { listValue, report, type Check, type SpecArgs } from "./verification.ts";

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

// ── rule shapes ─────────────────────────────────────────────────────────────────────

/** A Quint type, written the way Quint writes it. */
export function typeText(type: QType | undefined): string {
  if (type === undefined) return "an unknown type";
  switch (type.kind) {
    case "int":
    case "bool":
    case "str":
      return type.kind;
    case "const":
    case "var":
      return String(type.name);
    case "set":
      return `Set[${typeText(type.elem)}]`;
    case "list":
      return `List[${typeText(type.elem)}]`;
    case "fun":
      return `${typeText(type.arg)} -> ${typeText(type.res)}`;
    case "oper":
      return `(${(type.args ?? []).map(typeText).join(", ")}) => ${typeText(type.res)}`;
    case "tup":
      return `(${(type.fields?.fields ?? []).map((field: any) => typeText(field.fieldType)).join(", ")})`;
    case "rec":
      return `{ ${(type.fields?.fields ?? []).map((field: any) => `${field.fieldName}: ${typeText(field.fieldType)}`).join(", ")} }`;
    case "sum":
      return (type.fields?.fields ?? []).map((field: any) => field.fieldName).join(" | ");
    default:
      return type.kind;
  }
}

const RULE_HINT: Record<SpecRule["kind"], string> = {
  always: "an always rule names a boolean val, a parameterless def or an invariant over state",
  sometimes: "a sometimes rule names a boolean val, a parameterless def or an observation over state",
  step: "a step rule names a temporal action property such as always((next(x) >= x).orKeep(x))",
  leadsTo: "a leadsTo rule names a temporal definition",
  law: "a law names a pure def or pure val that returns a boolean",
};

/** Why `def` does not have the shape a rule of `kind` needs, or undefined when it does. */
export function ruleShapeProblem(kind: SpecRule["kind"], def: ModelDef, traits: DefTraits | undefined): string | undefined {
  const qualifier = def.qualifier ?? def.kind;
  const result = resultType(def);
  if (kind === "always" || kind === "sometimes") {
    if (qualifier === "action") return `is an action; ${RULE_HINT[kind]}`;
    if (qualifier === "temporal") return `is a temporal definition; use a step or leadsTo rule for it`;
    if (qualifier === "pureval" || qualifier === "puredef") return `is pure, so it says nothing about state; use a law rule for it`;
    if (kind === "always" && qualifier === "observation") return `is an observation; an always rule names an invariant or a val`;
    if (kind === "sometimes" && qualifier === "invariant") return `is an invariant; a sometimes rule names an observation or a val`;
    if (!["val", "def", "invariant", "observation"].includes(qualifier)) return `is a ${qualifier}; ${RULE_HINT[kind]}`;
    if (def.params.length > 0) return `takes parameters (${def.params.map((param) => param.name).join(", ")}); ${RULE_HINT[kind]}`;
    if (result?.kind !== "bool") return `has type ${typeText(result)}, not bool`;
    if (traits?.actionLevel || traits?.temporal) return `refers to the next state or to time; ${RULE_HINT[kind]}`;
    if (!traits?.readsState) return `reads no state variable; ${RULE_HINT[kind]}`;
    return undefined;
  }
  if (kind === "step" || kind === "leadsTo") {
    if (qualifier !== "temporal") return `is a ${qualifier}, not a temporal definition; ${RULE_HINT[kind]}`;
    if (kind === "step" && !traits?.actionLevel) return `never refers to the next state (next, orKeep or mustChange); use a leadsTo rule, or an always rule for a state property`;
    return undefined;
  }
  if (qualifier !== "puredef" && qualifier !== "pureval") return `is a ${qualifier}, not pure; ${RULE_HINT.law}`;
  if (result?.kind !== "bool") return `returns ${typeText(result)}, not bool`;
  return undefined;
}

function nearestName(name: string, names: Iterable<string>): string | undefined {
  let best: { name: string; distance: number } | undefined;
  for (const candidate of names) {
    const distance = editDistance(name.toLowerCase(), candidate.toLowerCase());
    if (distance <= 2 && (best === undefined || distance < best.distance)) best = { name: candidate, distance };
  }
  return best?.name;
}

export type ModelView = {
  readonly ir: ModelIr;
  readonly module: { readonly name: string };
  readonly defs: ReadonlyArray<ModelDef>;
  readonly traits: ReadonlyMap<string, DefTraits>;
};

/** The main module of an IR with its definitions and their traits. */
export function modelView(ir: ModelIr): ModelView | { error: string } {
  const module = mainModule(ir);
  if (module === undefined) return { error: `${ir.source} has ${ir.modules.length} modules and none is named like the file` };
  const defs = moduleDeclarations(ir, module);
  return { ir, module: { name: String(module.name) }, defs, traits: definitionTraits(ir, defs) };
}

/** Cross-check every rule of `spec` against the model, and warn about unnamed properties. */
export function ruleChecks(spec: SpecDocument, view: ModelView): Check[] {
  const checks: Check[] = [];
  const byName = new Map(view.defs.filter((def) => def.kind === "def").map((def) => [def.name, def]));
  spec.rules.forEach((rule, index) => {
    const at = `${spec.file}:${rule.line}`;
    const def = byName.get(rule.name);
    if (def === undefined) {
      const suggestion = nearestName(rule.name, byName.keys());
      checks.push({ id: at, status: "error", detail: `rules[${index}]: ${rule.kind} rule "${rule.name}" names nothing in ${spec.model}${suggestion ? ` (did you mean "${suggestion}"?)` : ""}`, file: spec.file, line: rule.line, path: `rules[${index}]` });
      return;
    }
    const problem = ruleShapeProblem(rule.kind, def, view.traits.get(def.name));
    if (problem !== undefined) {
      checks.push({ id: at, status: "error", detail: `rules[${index}]: ${rule.kind} rule "${rule.name}" ${problem} (${formatLoc(def.loc)})`, file: spec.file, line: rule.line, path: `rules[${index}]` });
      return;
    }
    checks.push({ id: `${spec.id}.rule.${rule.name}`, status: "ok", detail: `${rule.kind}: ${def.qualifier} ${def.name} at ${formatLoc(def.loc)}` });
  });
  const named = new Set(spec.rules.map((rule) => rule.name));
  for (const def of view.defs) {
    if ((def.qualifier === "invariant" || def.qualifier === "observation") && !named.has(def.name)) {
      checks.push({ id: `${spec.id}.model.${def.name}`, status: "warn", detail: `${def.qualifier} ${def.name} (${formatLoc(def.loc)}) is not named by any rule in ${spec.file}` });
    }
  }
  return checks;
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

// ── command ─────────────────────────────────────────────────────────────────────────

/** Run one kit verb. `args` are already checked against the verb's allowed flags. */
export async function kitCommand(subcommand: string, args: SpecArgs, options: { json: boolean; repo: string }): Promise<number> {
  const only = listValue(args, "--only");
  switch (subcommand) {
    case "stories": {
      const { checks, specs } = await storiesChecks({ repo: options.repo, only });
      return report(checks, { json: options.json, title: "Spec stories", extra: { specs } });
    }
    default:
      console.error(`unknown spec kit command: ${subcommand}`);
      return 2;
  }
}
