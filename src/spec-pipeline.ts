// 10-stage pipeline orchestrator (`model`, `always`, `sometimes`, `replay`, `types`,
// `proof`, `tests`, `traces`, `explore`, `review`), story/rule test citation audit,
// driver type-only `gen/` import audit, the form of recorded JSONL traces, and
// `.spec-cache/` fingerprinting.

import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix } from "node:path";
import { commandPath, makeWorkFolder, removeWorkFolder, runCommandAsync, safeDetail } from "./core.ts";
import { findDafny } from "./dafny.ts";
import { definitionNames, definitionTypes, loadModelIr, moduleDeclarations, QUINT_PINNED, SEED, quintEnv } from "./quint-ir.ts";
import { MISPLACED_WHY, misplaced } from "./repo-paths.ts";
import { quintExecution, quintResultLine, stepsTaken } from "./spec-kit.ts";
import { blankComments, isStepTransition, loadLiterateSpecs, loadXConfig, modelHelpers, sha256Hex, unreadDefinitions, writtenDefinition, type LiterateRule, type LiterateSpec, type QuintDecl, type QuintDefinition, type QuintRole, type UnreadDefinition, type XConfig } from "./spec-literate.ts";
import { ambiguityDetail, diffAgainstLock, readLockFile } from "./spec-lock.ts";
import { replaceFile, repoReadProblem, specTarget } from "./spec-paths.ts";
import { hideHome } from "./toolchains.ts";
import type { Check } from "./verification.ts";

export type StageName =
  | "model"
  | "always"
  | "sometimes"
  | "replay"
  | "types"
  | "proof"
  | "tests"
  | "traces"
  | "explore"
  | "review";

export const STAGES: ReadonlyArray<StageName> = [
  "model",
  "always",
  "sometimes",
  "replay",
  "types",
  "proof",
  "tests",
  "traces",
  "explore",
  "review",
];

export type StageOutcome = {
  readonly stage: StageName;
  readonly status: "ok" | "error" | "skipped" | "warn";
  readonly reason: string;
};

export type CitationIssue = {
  readonly file: string;
  readonly reason: string;
};

/** A tool for `repo`: its node_modules/.bin, then PATH. Dafny is not looked up here: findDafny in dafny.ts accepts only the pinned, recorded install. */
export function toolBin(repo: string, binName: string): string | undefined {
  const local = join(repo, "node_modules", ".bin", binName);
  if (existsSync(local)) return local;
  return commandPath(binName) || undefined;
}

/**
 * Where a tool was found, without its folder: stage reasons are shown in the console and sent
 * to every open tab, which must not learn where things are installed on this machine.
 */
function toolPlace(repo: string, bin: string): string {
  return bin.startsWith(join(repo, "node_modules", ".bin")) ? "in node_modules/.bin" : "on PATH";
}

function parseTypeDefinitions(allCode: string): Map<string, string> {
  const types = new Map<string, string>();
  const lines = allCode.split(/\r?\n/u).map((l) => l.replace(/\/\/.*$/u, ""));
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    const match = /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/u.exec(trimmed);
    if (!match) continue;
    const [, name, firstRhs] = match;
    let body = firstRhs.trim();
    let braceDepth = (body.match(/\{/gu) ?? []).length - (body.match(/\}/gu) ?? []).length;
    while (braceDepth > 0 && i + 1 < lines.length) {
      i += 1;
      const next = lines[i].trim();
      body += ` ${next}`;
      braceDepth += (next.match(/\{/gu) ?? []).length - (next.match(/\}/gu) ?? []).length;
    }
    types.set(name, body.trim());
  }
  return types;
}

function splitTopLevel(raw: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of raw) {
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    if (ch === sep && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/** How many of the spec's own strings the step picks a `str` from, besides "a" and "b". */
const SPEC_STRINGS = 10;

/**
 * The strings the step picks a `str` parameter from: "a" and "b", then the strings the spec
 * compares with `==` or `!=`, then the others it writes, such as the members of a set a guard
 * asks `contains` of. Strings in comments and the paths of imports are not values.
 */
function collectSpecStringLiterals(allCode: string): string[] {
  const code = blankComments(allCode).replace(/^[ \t]*(?:import|export)\b.*$/gmu, "");
  const strings = [...code.matchAll(/"([^"\n]*)"/gu)];
  // No escape reads the same in Quint and in JSON, so a string with a backslash is left out.
  const usable = (text: string): boolean => text.length >= 1 && text.length <= 40 && !/[\\\u0000-\u001f]/u.test(text);
  const compared = strings.filter((m) => /(?:==|!=)\s*$/u.test(code.slice(Math.max(0, m.index - 8), m.index))).map((m) => m[1]);
  const extras: string[] = [];
  const seen = new Set(["a", "b"]);
  for (const val of [...compared, ...strings.map((m) => m[1])]) {
    if (!usable(val)) continue;
    if (seen.has(val)) continue;
    seen.add(val);
    extras.push(val);
    if (extras.length >= SPEC_STRINGS) break;
  }
  return ["a", "b", ...extras];
}

// A type alias that doubles at each level, such as `type T2 = (T1, T1)`, makes a parameter's
// binding or domain grow exponentially, and the console synthesizes the step on a request. A
// parameter past either bound is left unbound, as if the step could not pick its type.
const MAX_BINDING_LINES = 256;
const MAX_DOMAIN_CHARS = 4_000;

/** Where one argument of a traced step comes from: a nondeterministic pick, or a value the step fixes. */
export type ArgSource =
  | { readonly pick: string }
  | { readonly fixed: "Set" | "List" | "Map" }
  | { readonly fields: ReadonlyArray<{ readonly name: string; readonly source: ArgSource }> }
  | { readonly items: ReadonlyArray<ArgSource> };

/** The lines that bind one parameter in the step, and where a trace finds its value. */
type ParamBinding = { readonly lines: string[]; readonly source: ArgSource };

/** The values the step picks a parameter of a base type from, or the one value it always uses. */
function baseParamDomain(t: string, strDomain: ReadonlyArray<string>): { readonly pick: string } | { readonly fixed: string } | undefined {
  if (t === "int") return { pick: "Set(-1, 0, 1, 5)" };
  if (t === "bool") return { pick: "Set(false, true)" };
  if (t === "str") return { pick: `Set(${strDomain.map((s) => JSON.stringify(s)).join(", ")})` };
  if (/^Set\s*\[\s*str\s*\]$/u.test(t)) return { pick: `Set(Set(), Set(${JSON.stringify(strDomain[0] ?? "a")}))` };
  if (/^Set\s*\[\s*int\s*\]$/u.test(t)) return { pick: "Set(Set(), Set(1))" };
  if (/^Set\s*\[/u.test(t)) return { fixed: "Set()" };
  if (/^List\s*\[/u.test(t)) return { fixed: "List()" };
  if (/^Map\s*\[/u.test(t)) return { fixed: "Map()" };
  return undefined;
}

function buildParamBinding(
  varName: string,
  rawType: string,
  typeMap: ReadonlyMap<string, string>,
  strDomain: ReadonlyArray<string>,
  visited = new Set<string>(),
): ParamBinding | undefined {
  const t = rawType.trim();
  const base = baseParamDomain(t, strDomain);
  if (base) {
    if ("pick" in base) return { lines: [`nondet ${varName} = oneOf(${base.pick})`], source: { pick: varName } };
    return { lines: [`val ${varName} = ${base.fixed}`], source: { fixed: base.fixed.slice(0, -"()".length) as "Set" | "List" | "Map" } };
  }

  // Inline record `{ f1: T1, ... }`
  if (t.startsWith("{") && t.endsWith("}")) {
    const inner = t.slice(1, -1).trim();
    if (!inner) return { lines: [`val ${varName} = {}`], source: { fields: [] } };
    const fields = splitTopLevel(inner, ",");
    const lines: string[] = [];
    const fieldAssigns: string[] = [];
    const sources: Array<{ name: string; source: ArgSource }> = [];
    for (let idx = 0; idx < fields.length; idx += 1) {
      const colon = fields[idx].indexOf(":");
      if (colon === -1) return undefined;
      const fname = fields[idx].slice(0, colon).trim();
      const ftype = fields[idx].slice(colon + 1).trim();
      const subVar = `${varName}_${idx}`;
      const sub = buildParamBinding(subVar, ftype, typeMap, strDomain, visited);
      if (!sub) return undefined;
      lines.push(...sub.lines);
      if (lines.length > MAX_BINDING_LINES) return undefined;
      fieldAssigns.push(`${fname}: ${subVar}`);
      sources.push({ name: fname, source: sub.source });
    }
    lines.push(`val ${varName} = { ${fieldAssigns.join(", ")} }`);
    return { lines, source: { fields: sources } };
  }

  // Inline tuple `(T1, T2, ...)`
  if (t.startsWith("(") && t.endsWith(")")) {
    const parts = splitTopLevel(t.slice(1, -1), ",");
    if (parts.length === 1) return buildParamBinding(varName, parts[0], typeMap, strDomain, visited);
    const lines: string[] = [];
    const elems: string[] = [];
    const items: ArgSource[] = [];
    for (let idx = 0; idx < parts.length; idx += 1) {
      const subVar = `${varName}_${idx}`;
      const sub = buildParamBinding(subVar, parts[idx], typeMap, strDomain, visited);
      if (!sub) return undefined;
      lines.push(...sub.lines);
      if (lines.length > MAX_BINDING_LINES) return undefined;
      elems.push(subVar);
      items.push(sub.source);
    }
    lines.push(`val ${varName} = (${elems.join(", ")})`);
    return { lines, source: { items } };
  }

  // Sum type or type alias defined in spec
  if (typeMap.has(t) && !visited.has(t)) {
    const def = typeMap.get(t)!;
    if (def.includes("|")) {
      const variants = def.split("|").map((v) => v.trim()).filter(Boolean);
      if (variants.length > 0 && variants.every((v) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(v))) {
        return { lines: [`nondet ${varName} = oneOf(Set(${variants.join(", ")}))`], source: { pick: varName } };
      }
      return undefined;
    }
    const nextVisited = new Set(visited);
    nextVisited.add(t);
    return buildParamBinding(varName, def, typeMap, strDomain, nextVisited);
  }

  return undefined;
}

/**
 * Every value the synthesized step tries for a parameter, as one Quint set expression: the
 * same values buildParamBinding picks from, so a simulator offers what simulation explores.
 * Undefined when the step cannot bind the type, as for buildParamBinding, or when the set
 * would be longer than MAX_DOMAIN_CHARS.
 */
export function paramDomainSet(
  rawType: string,
  typeMap: ReadonlyMap<string, string>,
  strDomain: ReadonlyArray<string>,
  visited: ReadonlySet<string> = new Set<string>(),
  depth = 0,
): string | undefined {
  const set = domainSet(rawType, typeMap, strDomain, visited, depth);
  return set !== undefined && set.length <= MAX_DOMAIN_CHARS ? set : undefined;
}

function domainSet(rawType: string, typeMap: ReadonlyMap<string, string>, strDomain: ReadonlyArray<string>, visited: ReadonlySet<string>, depth: number): string | undefined {
  const t = rawType.trim();
  const base = baseParamDomain(t, strDomain);
  if (base) return "pick" in base ? base.pick : `Set(${base.fixed})`;
  const sets = (types: ReadonlyArray<string>): string[] | undefined => {
    const out: string[] = [];
    let length = 0;
    for (const item of types) {
      const set = paramDomainSet(item, typeMap, strDomain, visited, depth + 1);
      if (set === undefined) return undefined;
      length += set.length;
      if (length > MAX_DOMAIN_CHARS) return undefined;
      out.push(set);
    }
    return out;
  };
  const bound = `__d${depth}`;
  if (t.startsWith("{") && t.endsWith("}")) {
    const inner = t.slice(1, -1).trim();
    if (!inner) return "Set({})";
    const fields = splitTopLevel(inner, ",").map((field) => ({ colon: field.indexOf(":"), field }));
    if (fields.some(({ colon }) => colon === -1)) return undefined;
    const names = fields.map(({ colon, field }) => field.slice(0, colon).trim());
    const domains = sets(fields.map(({ colon, field }) => field.slice(colon + 1).trim()));
    if (!domains) return undefined;
    if (domains.length === 1) return `${domains[0]}.map(${bound} => { ${names[0]}: ${bound} })`;
    return `tuples(${domains.join(", ")}).map(${bound} => { ${names.map((name, index) => `${name}: ${bound}._${index + 1}`).join(", ")} })`;
  }
  if (t.startsWith("(") && t.endsWith(")")) {
    const parts = splitTopLevel(t.slice(1, -1), ",");
    if (parts.length === 1) return paramDomainSet(parts[0], typeMap, strDomain, visited, depth);
    const domains = sets(parts);
    return domains ? `tuples(${domains.join(", ")})` : undefined;
  }
  if (typeMap.has(t) && !visited.has(t)) {
    const def = typeMap.get(t)!;
    if (def.includes("|")) {
      const variants = def.split("|").map((v) => v.trim()).filter(Boolean);
      return variants.length > 0 && variants.every((v) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(v)) ? `Set(${variants.join(", ")})` : undefined;
    }
    return paramDomainSet(def, typeMap, strDomain, new Set([...visited, t]), depth);
  }
  return undefined;
}

/** A transition the synthesized step takes: its parameters after the state, its guard and whether it returns effects. */
export type SynthesizedEvent = {
  readonly name: string;
  readonly params: ReadonlyArray<{ readonly name: string; readonly type: string }>;
  /** The guard the step checks, with the index in `params` behind each guard argument after the state. */
  readonly guard?: { readonly name: string; readonly args: ReadonlyArray<number> };
  /** The transition returns `{ state, out }`; the next state is its `.state`. */
  readonly effects: boolean;
  /** In a traceable module: the action `step` takes for this event, as a trace names it. */
  readonly action?: string;
  /** In a traceable module: where each parameter's value is in a trace's picks. */
  readonly sources?: ReadonlyArray<ArgSource>;
};

export type SynthesisOptions = {
  /**
   * Name the state plainly (a trace hides names that start with `__`) and give each event
   * its own action, so a trace says which event ran and with which picks (src/spec-replay.ts).
   */
  readonly traceable?: boolean;
};

export type SynthesizedModule = {
  readonly code: string;
  readonly hasMachine: boolean;
  readonly alwaysInvs: ReadonlyArray<{ readonly name: string; readonly invName: string }>;
  readonly sometimesInvs: ReadonlyArray<{ readonly name: string; readonly invName: string }>;
  /** What keeps a run from taking every transition of the model: the missing piece, or the transitions left out. */
  readonly gap?: string;
  readonly stateType?: string;
  /** The transitions in the step, in declaration order. */
  readonly events: ReadonlyArray<SynthesizedEvent>;
  /** The transitions the step leaves out, so no run takes them, and why. */
  readonly leftOut: ReadonlyArray<{ readonly name: string; readonly why: string }>;
  /** In a traceable module: the variable holding the events a run has taken. */
  readonly fired?: string;
  /** `type` definitions by name, and the strings a `str` parameter is picked from. */
  readonly typeMap: ReadonlyMap<string, string>;
  readonly strDomain: ReadonlyArray<string>;
  /** The spec's line behind each line of `code` that a rule block writes. */
  readonly specLines: ReadonlyArray<number | undefined>;
  /** Without a machine: the module that runs the invariants and goals over nothing. */
  readonly constants?: SynthesizedModule;
};

/**
 * Names for a traceable module that meet no name the spec uses, since Quint refuses a second
 * definition: the state and fired-events variables, each event's action and the prefix of its picks.
 */
function traceNames(allCode: string, moduleName: string): { readonly state: string; readonly fired: string; readonly pick: string; readonly action: (event: string) => string } {
  const used = new Set([...(allCode.match(/[A-Za-z_][A-Za-z0-9_]*/gu) ?? []), moduleName]);
  const fresh = (name: string): string => {
    let candidate = name;
    for (let n = 2; used.has(candidate); n += 1) candidate = `${name}${n}`;
    used.add(candidate);
    return candidate;
  };
  let pick = "pick";
  for (let n = 2; [...used].some((name) => name.startsWith(`${pick}_`)); n += 1) pick = `pick${n}`;
  return { state: fresh("traceState"), fired: fresh("traceFired"), pick, action: (event) => fresh(`take_${event}`) };
}

/** An `always*` or `sometimes*` over nothing: a constant, true or false without a step. */
export const isConstantRule = (decl: QuintDecl): boolean => (decl.role === "always" || decl.role === "sometimes") && decl.params.length === 0;

/** A module of a spec's rule blocks, ending in the lines a run needs. */
function moduleText(name: string, allCode: string, extra: ReadonlyArray<string>): string {
  const indented = (text: string): string => text.split(/\r?\n/u).map((line) => (line.length > 0 ? `  ${line}` : "")).join("\n");
  const parts = [...(allCode ? [indented(allCode)] : []), ...(extra.length ? [extra.map((line) => `  ${line}`).join("\n")] : [])];
  return `module ${name} {\n${parts.join("\n\n")}\n}\n`;
}

/** An `always*` or `sometimes*` over nothing or over the state: what a run of the model checks. */
export const checksState = (decl: QuintDecl, stateType: string | undefined): boolean =>
  (decl.role === "always" || decl.role === "sometimes") && (decl.params.length === 0 || (decl.params.length === 1 && (stateType === undefined || decl.params[0].type === stateType)));

/** The spec's state type: as it declares it, else the type of `initial` or of `parseState`. */
function stateTypeOf(spec: LiterateSpec): string | undefined {
  return spec.stateType ?? spec.declarations.find((d) => d.role === "initial")?.returnType ?? spec.declarations.find((d) => d.name === "parseState")?.returnType;
}

export function analyzeAndSynthesizeQuintModule(spec: LiterateSpec, options: SynthesisOptions = {}): SynthesizedModule {
  const blocks = spec.rules
    .flatMap((rule) => rule.quintBlocks)
    // Trimming drops the blank lines a block opens with.
    .map((block) => ({ text: block.code.trim(), line: block.startLine + block.code.slice(0, block.code.length - block.code.trimStart().length).split("\n").length - 1 }))
    .filter((block) => block.text);
  const allCode = blocks.map((block) => block.text).join("\n\n");
  // The module's first line opens it, and the blocks follow it one blank line apart.
  const specLines = [undefined, ...blocks.flatMap((block, index) => [...(index ? [undefined] : []), ...block.text.split(/\r?\n/u).map((_, offset) => block.line + offset)])];
  const initialDecl = spec.declarations.find((d) => d.role === "initial");
  const stateType = stateTypeOf(spec);

  const transitions = spec.declarations.filter((decl) => isStepTransition(decl, stateType));
  const guardsByTarget = new Map<string, QuintDecl>();
  for (const d of spec.declarations) {
    if (d.role === "guard" && d.target) guardsByTarget.set(d.target, d);
  }

  const typeMap = parseTypeDefinitions(allCode);
  const strDomain = collectSpecStringLiterals(allCode);
  const names = options.traceable ? traceNames(allCode, spec.moduleName) : undefined;
  const stateVar = names ? names.state : "__state";
  const stepArms: string[] = [];
  const actions: string[] = [];
  const events: SynthesizedEvent[] = [];
  const dropped: string[] = [];
  const leftOut: Array<{ name: string; why: string }> = [];

  if (initialDecl && stateType && transitions.length > 0) {
    for (const [position, t] of transitions.entries()) {
      const extraParams = t.params.slice(1);
      const bindingLines: string[] = [];
      const vars: string[] = [];
      const sources: ArgSource[] = [];
      const callArgs = [stateVar];
      let supported = true;

      for (let i = 0; i < extraParams.length; i += 1) {
        const varName = names ? `${names.pick}_${position}_${i + 1}` : `__p${i + 1}`;
        const binding = buildParamBinding(varName, extraParams[i].type, typeMap, strDomain);
        if (!binding) {
          dropped.push(`\`${extraParams[i].name}: ${extraParams[i].type}\` of \`${t.name}\``);
          leftOut.push({ name: t.name, why: `the step cannot pick its parameter \`${extraParams[i].name}: ${extraParams[i].type}\`` });
          supported = false;
          break;
        }
        bindingLines.push(...binding.lines);
        vars.push(varName);
        sources.push(binding.source);
        callArgs.push(varName);
      }
      if (!supported) continue;

      const capName = `can${t.name.charAt(0).toUpperCase()}${t.name.slice(1)}`;
      const guard = guardsByTarget.get(t.name) ?? spec.declarations.find((d) => d.role === "guard" && d.name === capName);
      let guardCall: string | undefined;
      const guardIndexes: number[] = [];

      if (guard && guard.params.length >= 1 && guard.params[0].type === stateType) {
        const guardArgs = [stateVar];
        let guardMatched = true;
        for (const gp of guard.params.slice(1)) {
          const matchIdx = extraParams.findIndex((ep) => ep.name === gp.name && ep.type === gp.type);
          const fallbackIdx = matchIdx !== -1 ? matchIdx : extraParams.findIndex((ep) => ep.name === gp.name);
          if (fallbackIdx === -1) {
            guardMatched = false;
            break;
          }
          guardArgs.push(vars[fallbackIdx]);
          guardIndexes.push(fallbackIdx);
        }
        if (guardMatched) {
          guardCall = `${guard.name}(${guardArgs.join(", ")})`;
        }
      }

      const isEffectsReturn = t.returnType !== stateType && (t.returnType ?? "").includes("state:");
      const action = names?.action(t.name);
      events.push({
        name: t.name,
        params: extraParams.map((param) => ({ name: param.name, type: param.type })),
        ...(guard && guardCall ? { guard: { name: guard.name, args: guardIndexes } } : {}),
        effects: isEffectsReturn,
        ...(action ? { action, sources } : {}),
      });
      const statements = [
        ...(guardCall ? [guardCall] : []),
        `${stateVar}' = ${t.name}(${callArgs.join(", ")})${isEffectsReturn ? ".state" : ""}`,
        ...(names ? [`${names.fired}' = ${names.fired}.union(Set(${JSON.stringify(t.name)}))`] : []),
      ];
      const lines = statements.length > 1 ? ["all {", ...statements.map((line) => `  ${line},`), "}"] : statements;
      const arm = bindingLines.length === 0 ? lines.join("\n    ") : `{\n${[...bindingLines, ...lines].map((l) => `      ${l}`).join("\n")}\n    }`;
      if (action) {
        // A named action, indented as a definition of the module rather than as an arm of step.
        actions.push(`action ${action} = ${arm.replaceAll("\n    ", "\n  ")}`);
        stepArms.push(`    ${action}`);
      } else {
        stepArms.push(`    ${arm}`);
      }
    }
  }

  const hasMachine = Boolean(initialDecl && stateType && stepArms.length > 0);
  const gap = !initialDecl ? "it has no `pure val initial`"
    : !stateType ? "its `pure val initial` names no state type"
    : transitions.length === 0 ? "no transition takes the state first and returns it"
    : dropped.length > 0 ? `the step cannot pick ${dropped.join(", ")}`
    : undefined;
  const alwaysInvs: Array<{ name: string; invName: string }> = [];
  const sometimesInvs: Array<{ name: string; invName: string }> = [];
  const extraLines: string[] = [];

  if (hasMachine && stateType) {
    extraLines.push(`var ${stateVar}: ${stateType}`);
    if (names) extraLines.push(`var ${names.fired}: Set[str]`);
    extraLines.push(names ? `action init = all { ${stateVar}' = ${initialDecl!.name}, ${names.fired}' = Set() }` : `action init = { ${stateVar}' = ${initialDecl!.name} }`);
    extraLines.push(...actions);
    extraLines.push(`action step = any {\n${stepArms.join(",\n")}\n  }`);

    for (const d of spec.declarations) {
      if (d.role === "always" && (d.params.length === 0 || (d.params.length === 1 && d.params[0].type === stateType))) {
        const invName = `__always_${d.name}`;
        const expr = d.params.length === 0 ? d.name : `${d.name}(${stateVar})`;
        extraLines.push(`val ${invName}: bool = ${expr}`);
        alwaysInvs.push({ name: d.name, invName });
      } else if (d.role === "sometimes" && (d.params.length === 0 || (d.params.length === 1 && d.params[0].type === stateType))) {
        const posName = `__sometimes_${d.name}`;
        const negName = `__not_sometimes_${d.name}`;
        const expr = d.params.length === 0 ? d.name : `${d.name}(${stateVar})`;
        extraLines.push(`val ${posName}: bool = ${expr}`);
        extraLines.push(`val ${negName}: bool = not(${expr})`);
        sometimesInvs.push({ name: d.name, invName: negName });
      }
    }
  }

  // Without a machine, the rules over nothing run in a module of their own that steps in place.
  const alone = hasMachine ? [] : spec.declarations.filter(isConstantRule);
  let constants: SynthesizedModule | undefined;
  if (alone.length) {
    const used = new Set(allCode.match(/[A-Za-z_][A-Za-z0-9_]*/gu));
    let still = "constantStill";
    for (let n = 2; used.has(still); n += 1) still = `constantStill${n}`;
    const always = alone.filter((decl) => decl.role === "always").map((decl) => ({ name: decl.name, invName: `__always_${decl.name}`, expr: decl.name }));
    const sometimes = alone.filter((decl) => decl.role === "sometimes").map((decl) => ({ name: decl.name, invName: `__not_sometimes_${decl.name}`, expr: `not(${decl.name})` }));
    const extra = [`var ${still}: bool`, `action init = { ${still}' = true }`, `action step = { ${still}' = ${still} }`, ...[...always, ...sometimes].map((rule) => `val ${rule.invName}: bool = ${rule.expr}`)];
    constants = {
      // No part of a spec's module name holds `_`, so no spec's module is named so.
      code: moduleText(`${spec.moduleName}_constants`, allCode, extra),
      hasMachine: false,
      alwaysInvs: always.map(({ name, invName }) => ({ name, invName })),
      sometimesInvs: sometimes.map(({ name, invName }) => ({ name, invName })),
      events: [],
      leftOut: [],
      typeMap,
      strDomain,
      specLines: [],
    };
  }

  const code = moduleText(spec.moduleName, allCode, extraLines);
  return { code, hasMachine, alwaysInvs, sometimesInvs, ...(gap ? { gap } : {}), ...(stateType ? { stateType } : {}), events, leftOut, ...(names && hasMachine ? { fired: names.fired } : {}), typeMap, strDomain, specLines, ...(constants ? { constants } : {}) };
}

/** Wrap a literate spec's Quint rule blocks into a runnable Quint module when it defines a state machine. */
export function synthesizeLiterateQuintModule(spec: LiterateSpec): string {
  return analyzeAndSynthesizeQuintModule(spec).code;
}

/** A spec with Quint for the check to run. */
export const hasQuint = (spec: LiterateSpec): boolean => spec.declarations.length > 0 || spec.rules.some((rule) => rule.quintBlocks.length > 0);

export type LaidOutModule = { readonly spec: LiterateSpec; readonly absQnt: string; readonly synth: SynthesizedModule };

/**
 * Each spec's traceable module under `dir`, laid out as its Markdown is under the spec folder,
 * so relative imports resolve. The check and a replay run these same files.
 */
export function layOutModules(specDir: string, specs: ReadonlyArray<LiterateSpec>, dir: string): LaidOutModule[] {
  return specs.map((spec) => {
    const synth = analyzeAndSynthesizeQuintModule(spec, { traceable: true });
    const relUnderSpec = posix.relative(specDir, spec.file);
    const relQnt = relUnderSpec.startsWith("..") ? `${spec.moduleName}.qnt` : relUnderSpec.replace(/\.md$/u, ".qnt");
    const absQnt = join(dir, relQnt);
    mkdirSync(dirname(absQnt), { recursive: true });
    writeFileSync(absQnt, synth.code, "utf8");
    if (synth.constants) writeFileSync(constantsPath(absQnt), synth.constants.code, "utf8");
    return { spec, absQnt, synth };
  });
}

/** Where the module of a spec's constant rules is laid out: beside its own, so imports resolve. */
const constantsPath = (absQnt: string): string => absQnt.replace(/\.qnt$/u, "_constants.qnt");

const SKIP_SCAN_DIRS = new Set(["node_modules", "dist", ".git", "gen"]);

function expandSubdirRoots(repo: string, parentRel: string, suffix?: string): string[] {
  const parentAbs = join(repo, parentRel);
  if (!existsSync(parentAbs)) return [];
  let entries;
  try {
    entries = readdirSync(parentAbs, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || SKIP_SCAN_DIRS.has(entry.name)) continue;
    out.push(suffix ? posix.join(parentRel, entry.name, suffix) : posix.join(parentRel, entry.name));
  }
  return out;
}

/** The subfolders of a folder of workspaces; one a link takes out of the repository or into .git is not even listed. */
const workspaceRoots = (repo: string, parent: string, suffix: string): string[] => (misplaced(repo, parent) ? [] : expandSubdirRoots(repo, parent, suffix));

/** A file the citation audit reads, from the repository root. A driver is checked for its gen/ imports only. */
export type TestFile = { readonly rel: string; readonly driver: boolean };

/** How many more directory entries a walk may read; `cut` once it had to stop. */
export type WalkBudget = { entries: number; cut?: boolean };

/**
 * The test and driver files of a repository: under test/ and tests/ first, then the workspace
 * test folders. A folder reached through a link that leads out of the repository or into .git
 * is not read.
 */
export function testFiles(repo: string, config: XConfig = loadXConfig(repo).config, walk: WalkBudget = { entries: Number.POSITIVE_INFINITY }): TestFile[] {
  const found: TestFile[] = [];
  const visitedFiles = new Set<string>();

  const scanDir = (relDir: string, mode: "top-test" | "workspace-test"): void => {
    const abs = join(repo, relDir);
    if (walk.cut || misplaced(repo, relDir)) return;
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (walk.entries <= 0) {
        walk.cut = true;
        return;
      }
      walk.entries -= 1;
      if (entry.name.startsWith(".") || SKIP_SCAN_DIRS.has(entry.name)) continue;
      const rel = posix.join(relDir, entry.name);
      if (entry.isDirectory()) {
        scanDir(rel, mode);
        continue;
      }
      if (!entry.isFile()) continue;
      const matches = mode === "top-test"
        ? /\.(?:ts|tsx|mts|cts|js|mjs)$/u.test(entry.name)
        : /\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/u.test(entry.name);
      if (!matches || visitedFiles.has(rel)) continue;
      visitedFiles.add(rel);
      found.push({ rel, driver: mode === "top-test" && (rel.includes("/drivers/") || rel.startsWith("test/drivers/")) });
    }
  };

  for (const root of ["test", "tests"]) if (!repoReadProblem(repo, root)) scanDir(root, "top-test");

  const extraRoots = new Set<string>();
  for (const ownerDir of Object.values(config.owners)) {
    extraRoots.add(posix.join(ownerDir, "test"));
    extraRoots.add(posix.join(ownerDir, "tests"));
    extraRoots.add(posix.join(ownerDir, "src"));
  }
  for (const dir of workspaceRoots(repo, "apps", "test")) extraRoots.add(dir);
  for (const dir of workspaceRoots(repo, "apps", "tests")) extraRoots.add(dir);
  for (const dir of workspaceRoots(repo, "packages", "src")) extraRoots.add(dir);
  for (const dir of workspaceRoots(repo, "backend/apps", "src")) extraRoots.add(dir);
  for (const dir of workspaceRoots(repo, "backend/packages", "src")) extraRoots.add(dir);
  for (const dir of workspaceRoots(repo, "styles", "src")) extraRoots.add(dir);
  extraRoots.add("scripts");

  for (const root of [...extraRoots].sort()) if (!repoReadProblem(repo, root)) scanDir(root, "workspace-test");
  return found;
}

/** What a test says it checks: the spec files it names, and its comment lines that may cite a rule. */
export function citationsIn(text: string): { readonly specs: string[]; readonly lines: string[] } {
  return {
    specs: [...text.matchAll(/spec\/[A-Za-z0-9_/-]+\.md/gu)].map((m) => m[0]),
    lines: text.split(/\r?\n/u).filter((line) => line.includes("//") && line.includes('.md, "')).map((line) => line.trim()),
  };
}

/** A comment citing a heading of a file, as `// <file>.md, "<heading>"`: the file, up to where the heading opens. */
const HEADING_CITATION = /\/\/[ \t]*(?:@spec[ \t]+)?([A-Za-z0-9_@./-]+\.md)[ \t]*,[ \t]*"/gu;
/** The same, as a rule's own citations are counted: `// <file>.md, "`. */
const RULE_CITATION = /\/\/ ([A-Za-z0-9_@./-]+\.md), "/gu;
/** What opens a further heading in the same citation: a comma, "and" or "&" after the last one. */
const FURTHER_HEADING = /^[ \t]*(?:,[ \t]*(?:(?:and|&)[ \t]*)?|and[ \t]*|&[ \t]*)"/u;
/**
 * What may follow the last heading of a citation: the end of the line, punctuation, or an aside
 * in brackets or after a dash. Before a word, the quotes were part of a sentence.
 */
const AFTER_HEADINGS = /^[ \t]*(?:$|[,.;:)\]([\u2013\u2014]|-{1,2}(?:[ \t]|$))/u;

/** A heading without markdown's closing hashes. */
const unclosed = (heading: string): string => heading.replace(/[ \t]+#+[ \t]*$/u, "");

/**
 * Every heading a test may cite in a spec: its title, its stories (with or without "Story:") and
 * rules as they are read, and each `#` heading of the file at any level, closing hashes or not.
 */
function citableHeadings(spec: LiterateSpec): string[] {
  const found = [spec.title, ...spec.stories.map((story) => story.title), ...spec.rules.map((rule) => rule.heading)];
  let fence: string | undefined;
  for (const line of spec.raw.split(/\r?\n/u)) {
    const mark = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence !== undefined) {
      if (mark?.startsWith(fence) && line.trim() === mark) fence = undefined;
    } else if (mark) {
      fence = mark;
    } else {
      const heading = /^ {0,3}#{1,6}[ \t]+(.*?)[ \t]*$/u.exec(line)?.[1];
      if (heading) found.push(heading);
    }
  }
  const all = found.flatMap((heading) => [heading, unclosed(heading)].flatMap((item) => [item, item.replace(/^Story:\s*/u, "")]));
  // The longest first, so a heading that holds quotes is tried before one it starts with.
  return [...new Set(all.filter(Boolean))].sort((a, b) => b.length - a.length);
}

type Cited = { readonly spec: string; readonly heading: string; readonly known: boolean };

/**
 * The headings a line's citation comments name: the one after each file, and each further one
 * quoted after it. A further one the spec does not have is named only where the quoted list
 * ends as a citation does; one that runs on into a sentence quotes words, not headings.
 */
function citedHeadings(line: string, headings: ReadonlyMap<string, ReadonlyArray<string>>, opener: RegExp = HEADING_CITATION): Cited[] {
  return [...line.matchAll(opener)].flatMap((match) => {
    const spec = match[1];
    const known = headings.get(spec);
    if (!known) return [];
    const cited: Cited[] = [];
    const unknown: Cited[] = [];
    let rest = line.slice(match.index + match[0].length);
    for (;;) {
      // A heading may hold quotes of its own, so each is tried as it is written.
      const heading = known.find((item) => rest.startsWith(`${item}"`));
      let after: string;
      if (heading !== undefined) {
        cited.push({ spec, heading, known: true });
        after = rest.slice(heading.length + 1);
      } else if (cited.length === 0) {
        const written = rest.trimEnd();
        const end = written.endsWith('"') && !written.includes('",') ? written.length - 1 : written.indexOf('"');
        cited.push({ spec, heading: end < 0 ? written : written.slice(0, end), known: false });
        if (end < 0) return cited;
        after = rest.slice(end + 1);
      } else {
        const end = rest.indexOf('"');
        // A quote left open runs to the end of the line, where a citation ends.
        if (end < 0) return [...cited, ...unknown];
        unknown.push({ spec, heading: rest.slice(0, end), known: false });
        after = rest.slice(end + 1);
      }
      const next = FURTHER_HEADING.exec(after);
      if (!next) return AFTER_HEADINGS.test(after) ? [...cited, ...unknown] : cited;
      rest = after.slice(next[0].length);
    }
  });
}

/** The headings a test's comments cite that the spec they name does not have. */
function missingHeadings(text: string, headings: ReadonlyMap<string, ReadonlyArray<string>>): Cited[] {
  return text.split(/\r?\n/u).flatMap((line) => citedHeadings(line, headings).filter((cited) => !cited.known));
}

/** A test file whose comments name a spec file but cite no rule or heading of it. */
export type FileOnlyCitation = { readonly file: string; readonly spec: string };

/** The spec files a test's comments name: after `//` or `/*`, or on a line a block comment goes on through. */
function namedInComments(text: string, specFiles: ReadonlySet<string>): string[] {
  const named = new Set<string>();
  for (const line of text.split(/\r?\n/u)) {
    for (const found of line.matchAll(/spec\/[A-Za-z0-9_/-]+\.md/gu)) {
      // A `//` in a URL follows a colon, and opens no comment.
      if (specFiles.has(found[0]) && /(?:^|[^:])\/\/|\/\*|^\s*\*/u.test(line.slice(0, found.index))) named.add(found[0]);
    }
  }
  return [...named];
}

/**
 * Audit test files and drivers for spec/story citations and type-only `gen/` imports in drivers.
 * A file cites a spec when a comment names one of its rules or headings after its file; one that
 * names the file alone cites nothing, and is listed in `fileOnly`.
 */
export function auditTestCitations(
  repo: string,
  specs: ReadonlyArray<LiterateSpec>,
): { checkedFiles: number; citedFiles: number; fileOnly: FileOnlyCitation[]; issues: CitationIssue[] } {
  const issues: CitationIssue[] = [];
  const fileOnly: FileOnlyCitation[] = [];
  const validSpecFiles = new Set(specs.map((s) => s.file));
  // A literate spec is cited by its headings.
  const headings = new Map(specs.map((spec) => [spec.file, citableHeadings(spec)]));
  let checkedFiles = 0;
  let citedFiles = 0;
  for (const { rel, driver } of testFiles(repo)) {
    const content = readFileSync(join(repo, rel), "utf8");
    if (driver) {
      // Drivers must import `gen/` as types only (`import type ... from ".../gen/..."`).
      for (const line of content.split(/\r?\n/u)) {
        if (/^\s*import\s+(?!type\b)/u.test(line) && /["'][^"']*\/gen\/[^"']+["']/u.test(line)) {
          issues.push({
            file: rel,
            reason: `driver must import gen/ as types only ("import type ..."), found runtime import`,
          });
        }
      }
      continue;
    }

    checkedFiles += 1;
    for (const ref of citationsIn(content).specs) {
      if (!validSpecFiles.has(ref) && !existsSync(join(repo, ref))) {
        issues.push({ file: rel, reason: `cites missing spec "${ref}"` });
      }
    }
    // A citation names a rule or heading after the file, as `// spec/foo.md, "Rule"`.
    const cited = content.split(/\r?\n/u).flatMap((line) => citedHeadings(line, headings));
    if (cited.some((item) => item.known)) citedFiles += 1;
    for (const spec of namedInComments(content, validSpecFiles)) {
      if (!cited.some((item) => item.spec === spec)) fileOnly.push({ file: rel, spec });
    }
    for (const missing of missingHeadings(content, headings)) {
      issues.push({ file: rel, reason: `cites "${missing.heading}", a heading ${missing.spec} does not have` });
    }
  }
  return { checkedFiles, citedFiles, fileOnly, issues };
}

// Bounds on reading test files for a rule's citations: the status asks on every request.
const CITATION_FILES = 20_000;
const CITATION_ENTRIES = 200_000;
const CITATION_BYTES = 256 * 1024;
const CITED_BY = 10;
// Room for the citation lines of several large repositories; past it the oldest entry goes.
const CITATION_CACHE = 100_000;
/** Each test file's citation lines, kept while its size and modification time stay the same. */
const citationLines = new Map<string, { readonly size: number; readonly mtimeMs: number; readonly lines: ReadonlyArray<string> }>();

function headOf(path: string, bytes: number): string {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    return buffer.subarray(0, readSync(fd, buffer, 0, bytes, 0)).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function citingLines(path: string): ReadonlyArray<string> {
  let info;
  try {
    info = statSync(path);
  } catch {
    return [];
  }
  const known = citationLines.get(path);
  if (known && known.size === info.size && known.mtimeMs === info.mtimeMs) return known.lines;
  let lines: string[];
  try {
    lines = citationsIn(headOf(path, Math.min(info.size, CITATION_BYTES))).lines;
  } catch {
    return [];
  }
  if (citationLines.size >= CITATION_CACHE) citationLines.delete(citationLines.keys().next().value!);
  citationLines.set(path, { size: info.size, mtimeMs: info.mtimeMs, lines });
  return lines;
}

/** `cut`, when some test files were left unread, is how many were read. */
export type Citations = { readonly cited: Map<LiterateRule, string[]>; readonly cut?: number };

/**
 * The test files, from the repository root, that cite each rule as
 * `// <spec file>, "<rule heading>"`, or as a further heading after that, at most 10 per rule.
 * Drivers are not tests. At most `limit` files are read, in the order testFiles lists them,
 * test/ and tests/ first, found in at most `entries` directory entries.
 */
export function ruleCitations(repo: string, specs: ReadonlyArray<LiterateSpec>, config?: XConfig, limit: number = CITATION_FILES, entries: number = CITATION_ENTRIES): Citations {
  const cited = new Map<LiterateRule, string[]>();
  const wanted = specs.flatMap((spec) => spec.rules.map((rule) => ({ rule, file: spec.file, names: [rule.heading, unclosed(rule.heading)] })));
  if (wanted.length === 0) return { cited };
  const headings = new Map(specs.map((spec) => [spec.file, citableHeadings(spec)]));
  const walk: WalkBudget = { entries };
  const listed = testFiles(repo, config, walk).filter((file) => !file.driver).map((file) => file.rel);
  const files = listed.slice(0, limit).sort();
  for (const rel of files) {
    const named = citingLines(join(repo, rel)).flatMap((line) => citedHeadings(line, headings, RULE_CITATION));
    if (named.length === 0) continue;
    for (const { rule, file, names } of wanted) {
      if (!named.some((item) => item.spec === file && names.includes(item.heading))) continue;
      const known = cited.get(rule) ?? [];
      if (known.length < CITED_BY) cited.set(rule, [...known, rel]);
    }
  }
  return { cited, ...(walk.cut || listed.length > files.length ? { cut: files.length } : {}) };
}

function detectExploreTargets(repo: string): string[] {
  const candidates = [
    "index.html",
    "src/index.html",
    "test/bombadil.ts",
    ...workspaceRoots(repo, "apps", "test/bombadil.ts"),
    ...workspaceRoots(repo, "apps", "index.html"),
    ...workspaceRoots(repo, "packages", "index.html"),
  ];
  return candidates.filter((rel) => !misplaced(repo, rel) && existsSync(join(repo, rel)));
}

/** A step of a trace: its line, and the event it names, as `"event": "<name>"` or `"event": { "type": "<name>", ... }`. */
export type TraceEvent = { readonly line: number; readonly name?: string };

/** Validate a `.jsonl` trace file (must have an initial `{state}` and valid step lines). */
export function validateJsonlTrace(
  traceText: string,
  file: string,
): { ok: boolean; steps: number; statesObserved: number; events: TraceEvent[]; error?: string } {
  const lines = traceText.split(/\r?\n/u).map((l, index) => ({ text: l.trim(), line: index + 1 })).filter((l) => l.text);
  const events: TraceEvent[] = [];
  if (lines.length === 0) return { ok: false, steps: 0, statesObserved: 0, events, error: `${file}: trace is empty` };
  let statesObserved = 0;
  let steps = 0;
  for (let i = 0; i < lines.length; i += 1) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(lines[i].text) as Record<string, unknown>;
    } catch (error) {
      return {
        ok: false,
        steps,
        statesObserved,
        events,
        error: `${file}:${i + 1}: invalid JSON (${error instanceof Error ? error.message : String(error)})`,
      };
    }
    if (i === 0) {
      if (!("state" in parsed)) {
        return { ok: false, steps, statesObserved, events, error: `${file}:1: initial trace line must contain "state"` };
      }
      statesObserved += 1;
    } else {
      if (!("event" in parsed)) {
        return { ok: false, steps, statesObserved, events, error: `${file}:${i + 1}: step line must contain "event"` };
      }
      steps += 1;
      if ("state" in parsed) statesObserved += 1;
      const event = parsed.event as unknown;
      const name = typeof event === "string" ? event : event !== null && typeof event === "object" && typeof (event as { type?: unknown }).type === "string" ? (event as { type: string }).type : undefined;
      events.push({ line: lines[i].line, ...(name === undefined ? {} : { name }) });
    }
  }
  if (statesObserved < 1) {
    return { ok: false, steps, statesObserved, events, error: `${file}: at least one state must be observed` };
  }
  return { ok: true, steps, statesObserved, events };
}

const COUNTEREXAMPLES_DIR = "test/counterexamples";

/**
 * Persist a shrunk counterexample under `test/counterexamples/<moduleName>/<hash>.json`, as
 * spec files are written (src/spec-paths.ts): only as a regular file whose path has no
 * symbolic link and no .git folder in it, by renaming a finished temporary file into place.
 */
export function saveCounterexample(
  repo: string,
  moduleName: string,
  payload: unknown,
): { ok: boolean; path?: string; error?: string } {
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const hash = createHash("sha256").update(serialized, "utf8").digest("hex").slice(0, 12);
  const rel = posix.join(COUNTEREXAMPLES_DIR, moduleName, `${hash}.json`);
  const target = specTarget(repo, COUNTEREXAMPLES_DIR, rel);
  if ("refused" in target) return { ok: false, error: target.refused };
  try {
    replaceFile(target, serialized);
  } catch (error) {
    return { ok: false, error: `${rel} could not be written (${(error as NodeJS.ErrnoException).code ?? "error"})` };
  }
  return { ok: true, path: rel };
}

/** Compute deterministic cache key for `.spec-cache/` from spec Quint contents without prose. */
export function computeSpecCacheKey(spec: LiterateSpec): string {
  const quintOnly = spec.rules.map((r) => r.quintBlocks.map((b) => b.code.trim()).join("\n")).join("\n");
  return sha256Hex(`${spec.moduleName}\n${quintOnly}`);
}

/**
 * A digest, per spec file, of what the check judges: its module's name and Quint, so words
 * alone keep its outcomes. A spec that imports another module depends on every spec's.
 */
export function judgedDigests(specs: ReadonlyArray<LiterateSpec>): Record<string, string> {
  const quint = (spec: LiterateSpec): string => `${spec.moduleName}\n${spec.rules.flatMap((rule) => rule.quintBlocks.map((block) => block.code.trim())).filter(Boolean).join("\n\n")}`;
  let every: string | undefined;
  return Object.fromEntries(specs.map((spec) => {
    const imports = spec.declarations.some((decl) => decl.role === "import");
    return [spec.file, sha256Hex(imports ? (every ??= specs.map(quint).join("\0")) : quint(spec)).slice(0, 16)];
  }));
}

/** How the check runs each runnable property: this many simulated runs of up to this many steps. */
export const CHECK_SAMPLES = 200;
export const CHECK_STEPS = 10;
const CHECK_RUN = ["run", `--max-samples=${CHECK_SAMPLES}`, `--max-steps=${CHECK_STEPS}`];

/** What the check found for one runnable `always*` or `sometimes*` declaration. */
export type PropertyOutcome = {
  /** The spec file. */
  readonly spec: string;
  readonly module: string;
  readonly decl: string;
  readonly kind: "always" | "sometimes";
  /**
   * at-start: a goal true in the initial state. no-step: every run stopped there. unknown: quint
   * ended without saying what it checked. no-value: a rule over nothing reads a `const` with no value.
   */
  readonly status: "holds" | "broken" | "at-start" | "unreached" | "no-step" | "unknown" | "no-value" | "timeout" | "error";
  /** A broken `always*` only: the seed Quint prints to run the breaking run again. */
  readonly seed?: string;
  readonly detail: string;
};

/**
 * The seed Quint prints to run a violation again, as in
 * `Use --seed=0x1f --backend=rust to reproduce.` It is not always the seed a run was given.
 */
export function reproducingSeed(output: string): string | undefined {
  const printed = /--seed=(\S+)[^\n]*to reproduce/u.exec(output.replace(/\u001b\[[0-9;]*m/gu, ""))?.[1];
  return printed !== undefined && SEED.test(printed) ? printed : undefined;
}

/** The result lines of a run that broke no invariant, the negated goal of a sometimes run included. */
const NO_VIOLATION = ["[ok]", "[warning] No violation found"];

/** How one property's run ended. A run that broke nothing counts only with that result line and a step taken. */
type PropertyRun =
  | { readonly found: "timeout" }
  | { readonly found: "violation"; readonly line: string }
  | { readonly found: "failed"; readonly line?: string }
  | { readonly found: "unknown"; readonly why: string }
  | { readonly found: "no-step" }
  | { readonly found: "passed"; readonly fewest: number };

function readRun(result: { readonly exitCode: number | null; readonly timedOut: boolean }, output: string): PropertyRun {
  if (result.timedOut) return { found: "timeout" };
  const line = quintResultLine(output);
  if (line?.startsWith("[violation]")) return { found: "violation", line };
  if (result.exitCode !== 0) return { found: "failed", line };
  if (line === undefined || !NO_VIOLATION.some((accepted) => line.startsWith(accepted))) return { found: "unknown", why: line === undefined ? "quint printed no result line" : `quint printed "${line}"` };
  const stepped = stepsTaken(output, CHECK_STEPS);
  if (stepped.coverage === "unknown") return { found: "unknown", why: `${line}, but quint printed no trace length statistics` };
  return stepped.coverage === "none" ? { found: "no-step" } : { found: "passed", fewest: stepped.taken.min };
}

/** The `--witnesses` expression of one event: some run took it. */
const watched = (fired: string, event: string): string => `${fired}.contains(${JSON.stringify(event)})`;

/** In how many runs each `--witnesses` expression held, as quint run prints it. */
function witnessCounts(output: string): Map<string, number> {
  return new Map([...output.matchAll(/^(.+?) was observed in (\d+) trace\(s\) out of \d+ explored/gmu)].map((match) => [match[1].trim(), Number(match[2])]));
}

/** The lines `--witnesses` adds to quint's output, left out of what a check quotes. */
const WITNESS_LINES = /^(?:Warning: --witnesses is deprecated.*|Observations:|.+ was observed in \d+ trace\(s\) out of .*)(?:\r?\n|$)/gmu;

/**
 * The events each module's runs took, whether a run that explored every sample was among
 * them, whether a passing run came without counts, and whether a run ended without a result.
 */
type Firing = Map<string, { readonly entry: LaidOutModule; readonly taken: Set<string>; explored: boolean; uncounted: boolean; unfinished: boolean }>;

/**
 * Simulate one property, counting the runs that took each event and keeping the variable that
 * records them out of printed states. A quint without these options runs the property alone,
 * and no event is counted.
 */
async function simulateProperty(quintBin: string, entry: LaidOutModule, args: ReadonlyArray<string>, firing: Firing): Promise<{ readonly run: PropertyRun; readonly output: string; readonly exitCode: number | null }> {
  const fired = entry.synth.fired;
  // These options take every argument after them, so the model comes first.
  const counting = fired ? ["--hide", fired, "--witnesses", ...entry.synth.events.map((event) => watched(fired, event.name))] : [];
  const simulate = async (options: ReadonlyArray<string>) => {
    const result = await runCommandAsync(quintBin, [...CHECK_RUN, ...args, entry.absQnt, ...options], { cwd: dirname(entry.absQnt), timeoutMs: 60_000, env: quintEnv() });
    return { result, output: [result.stdout, result.stderr].filter(Boolean).join("\n") };
  };
  let { result, output } = await simulate(counting);
  if (result.exitCode !== 0 && /Unknown arguments?: [^\n]*\b(?:witnesses|hide)\b/u.test(output)) ({ result, output } = await simulate([]));
  const run = readRun(result, output);
  const counts = witnessCounts(output);
  if (fired) {
    const module = firing.get(entry.absQnt) ?? { entry, taken: new Set<string>(), explored: false, uncounted: false, unfinished: false };
    for (const event of entry.synth.events) if ((counts.get(watched(fired, event.name)) ?? 0) > 0) module.taken.add(event.name);
    // A run that broke the property stopped early, so only one that passed shows what none takes.
    if (run.found === "passed" && counts.size) module.explored = true;
    else if (run.found === "passed" && entry.synth.events.length) module.uncounted = true;
    if (run.found !== "passed" && run.found !== "violation") module.unfinished = true;
    firing.set(entry.absQnt, module);
  }
  return { run, output: output.replace(WITNESS_LINES, ""), exitCode: result.exitCode };
}

/** The events no run took, in modules with a run that explored every sample. */
function neverFired(firing: Firing): ReadonlyArray<{ readonly module: string; readonly event: string }> {
  return [...firing.values()].filter((module) => module.explored).flatMap((module) => module.entry.synth.events.filter((event) => !module.taken.has(event.name)).map((event) => ({ module: module.entry.spec.moduleName, event: event.name })));
}

/** What a stage's reason adds when quint passed a run and counted no events in it. */
const UNCOUNTED = "events not counted: quint printed no witness counts";

/** Openings of stage reasons, which stageFix reads. */
const NEVER_FIRED = "no simulated run fired";
const LEFT_OUT = "left out of every run:";
const NO_STEP = "no step was taken";
const NO_RESULT = "no result from quint";
const NO_VALUE = "no value for a `const` read by";
const FALSE_ALONE = "false without a step:";
const AT_START = "holds in the initial state";

/** How a stage names the specs whose invariants or goals no run checks on the whole model. */
const CANNOT_STEP = "cannot step the model of";

/** What an event the step leaves out needs. */
const PICKABLE = "give each of its parameters a type the step can pick: int, bool, str, a record or tuple of those, or a sum type without payloads";

/** How the traces stage names the traces it did not read. */
const TRACES_UNREAD = "not read:";

/** How the traces stage names the events that are no transition of a spec. */
const UNKNOWN_EVENTS = "events no spec has as a transition:";

/** How the tests stage names the tests that name a spec file and none of its rules. */
const FILE_ONLY = "a spec named without a rule in";

/** How the model stage names a definition the check does not read. */
const UNREAD = "the check does not read";

/** Whether a stage's reason says no run could step the spec in `file`. */
export function namedUnstepped(reason: string, file: string): boolean {
  const at = reason.indexOf(CANNOT_STEP);
  return at >= 0 && reason.slice(at + CANNOT_STEP.length).includes(` ${file}: `);
}

/** How the model stage names a module Quint does not typecheck. */
const TYPECHECK_FAILED = "quint typecheck failed";

/**
 * The specs that declare invariants (or goals) a run cannot check on the whole model, and why.
 * A goal reached without some transition is still reached; an invariant held without it is not.
 * A constant needs no step, so it blocks none.
 */
function unstepped(entries: ReadonlyArray<LaidOutModule>, kind: "always" | "sometimes"): string | undefined {
  const blocked = entries.filter(({ spec, synth }) => synth.gap !== undefined && (kind === "always" || !synth.hasMachine) && spec.declarations.some((decl) => decl.role === kind && !isConstantRule(decl) && checksState(decl, synth.stateType)));
  return blocked.length ? `${CANNOT_STEP} ${blocked.map(({ spec, synth }) => `${spec.file}: ${synth.gap}`).join("; ")}` : undefined;
}

/** A property a run checks, on the spec's machine or, without one, on the module of its constants. */
type Target = LaidOutModule & { readonly name: string; readonly invName: string; readonly constant: boolean };

/** Whether a rule over nothing could not be evaluated for reading a `const` that has no value. */
const needsValue = (target: Target, run: PropertyRun, output: string): boolean => target.constant && run.found === "failed" && output.includes("[QNT500]");

/** What such a rule reads, naming the `const` Quint met first without a value. */
function readsNoValue(output: string): string {
  const name = /Uninitialized const ([A-Za-z_][A-Za-z0-9_]*)/u.exec(output)?.[1];
  return name === undefined ? "reads a `const` with no value" : `reads \`${name}\`, a \`const\` with no value`;
}

/** What the check runs for a spec's invariants or goals. */
function targetsOf(entry: LaidOutModule, kind: "alwaysInvs" | "sometimesInvs"): Target[] {
  if (entry.synth.hasMachine) return entry.synth[kind].map((inv) => ({ ...entry, ...inv, constant: false }));
  const constants = entry.synth.constants;
  return constants ? constants[kind].map((inv) => ({ spec: entry.spec, absQnt: constantsPath(entry.absQnt), synth: constants, ...inv, constant: true })) : [];
}

/** A declared rule no run checks, as a stage names it. */
export type NotRun = { readonly module: string; readonly decl: string; readonly kind: string };

/**
 * The declarations that state a rule no run here checks: every `step*`, `leadsTo*`, `law*` and
 * `refines*`, which the always stage lists, and an `always*` or `sometimes*` over more than the
 * state, which its own stage lists.
 */
function rulesNotRun(entries: ReadonlyArray<LaidOutModule>): { readonly always: NotRun[]; readonly sometimes: NotRun[] } {
  const found: { always: NotRun[]; sometimes: NotRun[] } = { always: [], sometimes: [] };
  for (const { spec, synth } of entries) {
    for (const decl of spec.declarations) {
      const rule = { module: spec.moduleName, decl: decl.name };
      if (decl.role === "step" || decl.role === "leadsTo" || decl.role === "law" || decl.role === "refines") found.always.push({ ...rule, kind: decl.role });
      else if ((decl.role === "always" || decl.role === "sometimes") && !checksState(decl, synth.stateType)) found[decl.role].push({ ...rule, kind: `${decl.role} over more than the state` });
    }
  }
  return found;
}

/**
 * The definitions the rule blocks write in a module, as Quint reads and types them, without
 * whether the model names them, and what each names in any module (definitionNames); undefined
 * when Quint wrote no types.
 */
async function quintDefinitions(quintBin: string, entry: LaidOutModule): Promise<{ readonly defined: ReadonlyArray<Omit<QuintDefinition, "named">>; readonly names: ReadonlyMap<string, ReadonlySet<string>> } | undefined> {
  const read = await loadModelIr(dirname(entry.absQnt), basename(entry.absQnt), { quint: quintBin, version: QUINT_PINNED, timeoutMs: 60_000 });
  if (!read.ok) return undefined;
  const module = read.ir.modules.find((item) => item.name === entry.spec.moduleName);
  if (!module) return undefined;
  const types = definitionTypes(read.ir, module);
  const lines = blankComments(entry.synth.code).split("\n");
  const written = moduleDeclarations(read.ir, module).flatMap((def) => {
    const at = def.kind === "def" && def.loc?.file === read.ir.source ? def.loc : undefined;
    const line = at ? entry.synth.specLines[at.line - 1] : undefined;
    const text = at && line !== undefined ? writtenDefinition(lines, at.line, at.col) : undefined;
    return line === undefined || text === undefined ? [] : [{ def, line, text }];
  });
  return { defined: written.map(({ def, line, text }) => ({ name: def.name, line, text, types: types(def) })), names: definitionNames(read.ir, written.map(({ def }) => def)) };
}

/** What a definition the check does not read is, in a check line. */
const UNREAD_AS: Partial<Record<QuintRole, string>> = { initial: "the initial state", transition: "an event", guard: "a guard", always: "an invariant", sometimes: "a goal", step: "a step property", leadsTo: "a liveness rule", law: "a law", refines: "a refinement" };
const unreadAs = (role: QuintRole): string => UNREAD_AS[role] ?? `a ${role} definition`;

/** How to write a definition so the check reads it as what it is; `effects` when it is an event returning the state beside `out`. */
function writeAs(name: string, role: QuintRole, state: string, effects: boolean): string {
  const start = "at the start of its line";
  const returned = effects ? `{ state: ${state}, out: ... }` : state;
  const taking = effects ? `taking \`${state}\` and returning \`${returned}\`` : `taking and returning \`${state}\``;
  if (role === "transition" && /^can[A-Z0-9_]/u.test(name)) return `\`can\` names a guard, so give the event another name and declare it with \`pure def\` ${start}, ${taking}`;
  if (role === "transition") return `declare it \`pure def ${name}(s: ${state}, ...): ${returned}\` ${start}`;
  if (role === "guard") return `declare it \`pure def ${name}(s: ${state}, ...): bool\` ${start}`;
  if (role === "initial") return `declare it \`pure val initial: ${state}\` ${start}`;
  if (role === "always" || role === "sometimes") return `declare it \`pure def ${name}(s: ${state}): bool\` or \`pure val ${name}: bool\` ${start}`;
  return `declare it with \`pure val\` or \`pure def\` ${start}, with its types written`;
}

/** How many rules not run a sentence names; the check lines name them all. */
export const NAMED_NOT_RUN = 4;

/** The first few of the rules not run, for a stage's reason or a sign-off. */
function namedNotRun(rules: ReadonlyArray<NotRun>): string | undefined {
  if (!rules.length) return undefined;
  const named = rules.slice(0, NAMED_NOT_RUN).map((rule) => `${rule.module}.${rule.decl} (${rule.kind})`);
  return `not run: ${named.join(", ")}${rules.length > named.length ? ` and ${rules.length - named.length} more` : ""}`;
}

// Run the 10-stage pipeline assessment on a repository with literate `spec/**/*.md` specs.
export async function runSpecPipeline(
  repo: string,
  options: { runTests?: boolean; runTypes?: boolean } = {},
): Promise<{ stages: StageOutcome[]; checks: Check[]; properties: PropertyOutcome[]; unrun: NotRun[]; typechecked: boolean; modules: Record<string, string> }> {
  const loaded = loadLiterateSpecs(repo);
  const stages: StageOutcome[] = [];
  const checks: Check[] = [];
  const properties: PropertyOutcome[] = [];
  /** The declared rules no run checked. */
  const unrun: NotRun[] = [];
  // Only Quint's own typecheck proves the model: without it the model stage is skipped.
  let typechecked = false;

  const quintBin = toolBin(repo, "quint");
  const lscBin = toolBin(repo, "lsc");
  const bombadilBin = toolBin(repo, "bombadil");
  const hasSpecs = loaded.specs.length > 0;

  // 1-4: model, always, sometimes, replay
  let modelValid = loaded.issues.length === 0;
  const specsWithQuint = loaded.specs.filter(hasQuint);
  let quintTmpDir: string | undefined;

  try {
    const synthesizedEntries: LaidOutModule[] = [];

    // 1. model
    if (!modelValid) {
      stages.push({
        stage: "model",
        status: "error",
        reason: `${loaded.issues.length} spec issue(s): ${loaded.issues[0].file}: ${loaded.issues[0].message}`,
      });
      for (const issue of loaded.issues) {
        checks.push({
          id: `model.${issue.file}${issue.line ? `:${issue.line}` : ""}`,
          status: "error",
          detail: issue.message,
        });
      }
    } else if (!hasSpecs) {
      stages.push({ stage: "model", status: "skipped", reason: `no literate specs in ${loaded.config.specDir}/` });
    } else if (quintBin && specsWithQuint.length > 0) {
      quintTmpDir = makeWorkFolder("agent-sync-pipeline-");
      // Traceable, so a seed recorded for a broken property replays on the same module.
      synthesizedEntries.push(...layOutModules(loaded.config.specDir, specsWithQuint, quintTmpDir));

      const typecheckFailures: Array<{ file: string; detail: string }> = [];
      /** Definitions Quint reads that this check does not, so it would run nothing for them. */
      const unread: Array<UnreadDefinition & { file: string; state: string }> = [];
      let uncompared = false;
      const typed: Array<{ readonly entry: LaidOutModule; readonly defined: ReadonlyArray<Omit<QuintDefinition, "named">> }> = [];
      /** What the definitions of every spec name, so a helper one spec writes and another's event calls is known as one. */
      const names = new Map<string, ReadonlySet<string>>();
      for (const entry of synthesizedEntries) {
        const res = await runCommandAsync(quintBin, ["typecheck", entry.absQnt], {
          cwd: dirname(entry.absQnt),
          timeoutMs: 60_000,
          env: quintEnv(),
        });
        if (res.exitCode !== 0 || res.timedOut) {
          const rawOut = [res.stdout, res.stderr].filter(Boolean).join("\n");
          const detail = res.timedOut
            ? "quint typecheck timed out"
            : hideHome(safeDetail(rawOut, 500)) || `exit ${res.exitCode}`;
          typecheckFailures.push({ file: entry.spec.file, detail });
          checks.push({ id: `model.${entry.spec.file}`, status: "error", detail });
          continue;
        }
        const read = await quintDefinitions(quintBin, entry);
        if (read === undefined) uncompared = true;
        else {
          typed.push({ entry, defined: read.defined });
          for (const [from, to] of read.names) names.set(from, to);
        }
      }
      const helpers = modelHelpers(typed.flatMap(({ entry, defined }) => defined.map((def) => ({ module: entry.spec.moduleName, def }))), names);
      for (const { entry, defined } of typed) {
        const asRead = defined.map((def) => ({ ...def, named: helpers.has(`${entry.spec.moduleName} ${def.name}`) }));
        unread.push(...unreadDefinitions(entry.spec, asRead).map((item) => ({ ...item, file: entry.spec.file, state: entry.synth.stateType ?? "State" })));
      }
      for (const item of unread) checks.push({ id: `model.${item.file}:${item.line}`, status: "error", detail: `\`${item.name}\` is ${unreadAs(item.role)} written in a form the check does not read, so the check would leave it out; ${writeAs(item.name, item.role, item.state, item.effects)}` });

      if (typecheckFailures.length > 0) {
        modelValid = false;
        stages.push({
          stage: "model",
          status: "error",
          reason: `${TYPECHECK_FAILED} for ${typecheckFailures.map((f) => f.file).join(", ")}: ${typecheckFailures[0].detail}`,
        });
      } else if (unread.length > 0) {
        modelValid = false;
        const [first] = unread;
        stages.push({ stage: "model", status: "error", reason: `${UNREAD} \`${first.name}\` (${unreadAs(first.role)}) in ${first.file}:${first.line}${unread.length > 1 ? ` and ${unread.length - 1} more` : ""}` });
      } else {
        typechecked = true;
        stages.push({
          stage: "model",
          status: "ok",
          reason: `${loaded.specs.length} spec module(s), ${loaded.specs.reduce((n, s) => n + s.rules.length, 0)} rule(s) parsed and typechecked${uncompared ? "; definitions not compared: quint wrote no types" : ""}`,
        });
      }
    } else {
      const parsed = `${loaded.specs.length} spec module(s), ${loaded.specs.reduce((n, s) => n + s.rules.length, 0)} rule(s) parsed`;
      // Only a spec with Quint needs the tool: without one, nothing waits for it.
      stages.push({ stage: "model", status: "skipped", reason: quintBin || specsWithQuint.length === 0 ? `no spec has Quint to typecheck (${parsed})` : `quint is not installed on PATH or node_modules/.bin (${parsed}, none typechecked)` });
    }

    // 2-4: always, sometimes, replay
    if (!modelValid || !hasSpecs) {
      const why = !modelValid ? "model stage failed" : "no literate specs";
      stages.push({ stage: "always", status: "skipped", reason: why });
      stages.push({ stage: "sometimes", status: "skipped", reason: why });
      stages.push({ stage: "replay", status: "skipped", reason: why });
    } else if (!quintBin) {
      const why = specsWithQuint.length > 0 ? "quint is not installed on PATH or node_modules/.bin" : "no spec has Quint to run";
      stages.push({ stage: "always", status: "skipped", reason: why });
      stages.push({ stage: "sometimes", status: "skipped", reason: why });
      stages.push({ stage: "replay", status: "skipped", reason: why });
    } else {
      const notRun = rulesNotRun(synthesizedEntries);
      unrun.push(...notRun.always, ...notRun.sometimes);
      for (const rule of unrun) checks.push({ id: `unrun.${rule.module}.${rule.decl}`, status: "skipped", detail: `not run by this check (${rule.kind})` });
      const firing: Firing = new Map();
      /** A stage's outcome, its reason ending in the rules of its kind that no run checks. */
      const outcome = (stage: "always" | "sometimes", status: StageOutcome["status"], reason: string): StageOutcome => ({ stage, status, reason: [reason, namedNotRun(notRun[stage])].filter(Boolean).join("; ") });

      // 2: always
      const alwaysTargets = synthesizedEntries.flatMap((entry) => targetsOf(entry, "alwaysInvs"));
      const alwaysBlocked = unstepped(synthesizedEntries, "always");
      if (alwaysTargets.length === 0) {
        stages.push(alwaysBlocked ? outcome("always", "warn", alwaysBlocked) : outcome("always", "skipped", `no always* invariant a run can check (quint ${toolPlace(repo, quintBin)})`));
      } else {
        const failedAlways: string[] = [];
        /** Invariants over nothing that are false: no run of a machine broke them. */
        const falseAlways: string[] = [];
        const unstarted: string[] = [];
        const silent: string[] = [];
        const valueless: string[] = [];
        /** The fewest steps a run took, when some stopped before CHECK_STEPS. */
        let fewest = CHECK_STEPS;
        for (const target of alwaysTargets) {
          const { run, output, exitCode } = await simulateProperty(quintBin, target, [`--invariant=${target.invName}`], firing);
          const label = `${target.spec.moduleName}.${target.name}`;
          // A constant breaks at once, with no run of the machine to replay.
          const seed = run.found === "violation" && !target.constant ? reproducingSeed(output) : undefined;
          const found = (status: PropertyOutcome["status"], detail: string) => properties.push({ spec: target.spec.file, module: target.spec.moduleName, decl: target.name, kind: "always", status, ...(seed ? { seed } : {}), detail });
          if (run.found === "passed") {
            found("holds", "held");
            fewest = Math.min(fewest, run.fewest);
          } else if (run.found === "no-step") {
            found("no-step", NO_STEP);
            unstarted.push(label);
            checks.push({ id: `always.${label}`, status: "error", detail: `${NO_STEP}: every run stopped in the initial state, so ${target.name} was checked on that state alone; check the guards of the events` });
          } else if (run.found === "unknown") {
            found("unknown", run.why);
            silent.push(label);
            checks.push({ id: `always.${label}`, status: "warn", detail: `${run.why}, so it is not known what ${target.name} was checked on` });
          } else if (needsValue(target, run, output)) {
            found("no-value", readsNoValue(output));
            valueless.push(label);
            checks.push({ id: `always.${label}`, status: "warn", detail: `${target.name} ${readsNoValue(output)}, so it is not known whether it holds` });
          } else {
            const line = run.found === "timeout" ? undefined : run.line;
            const alone = target.constant && run.found === "violation";
            found(run.found === "timeout" ? "timeout" : run.found === "violation" ? "broken" : "error", run.found === "timeout" ? "timed out after 60 s" : alone ? "false without a step" : (line ?? `exit ${exitCode}`));
            (alone ? falseAlways : failedAlways).push(label);
            const said = alone ? `invariant ${target.name} is false: it takes nothing, so it breaks without a step` : `${line ?? `exit ${exitCode}`}: ${hideHome(safeDetail(output, 500))}`;
            checks.push({ id: `always.${label}`, status: "error", detail: run.found === "timeout" ? `invariant ${target.name} timed out` : said });
          }
        }
        const errors = [failedAlways.length ? `invariant(s) failed: ${failedAlways.join(", ")}` : undefined, falseAlways.length ? `${FALSE_ALONE} ${falseAlways.join(", ")}` : undefined, unstarted.length ? `${NO_STEP} for ${unstarted.join(", ")}` : undefined].filter(Boolean);
        const warnings = [silent.length ? `${NO_RESULT} for ${silent.join(", ")}` : undefined, valueless.length ? `${NO_VALUE} ${valueless.join(", ")}` : undefined, alwaysBlocked].filter(Boolean);
        const stopped = fewest < CHECK_STEPS ? `; some runs stopped early, after as few as ${fewest} step(s)` : "";
        stages.push(
          errors.length
            ? outcome("always", "error", errors.join("; "))
            : warnings.length
              ? outcome("always", "warn", warnings.join("; "))
              : outcome("always", "ok", `${alwaysTargets.length} always invariant(s) held (${CHECK_SAMPLES} samples of up to ${CHECK_STEPS} steps)${stopped}`),
        );
      }

      // 3: sometimes
      const sometimesTargets = synthesizedEntries.flatMap((entry) => targetsOf(entry, "sometimesInvs"));
      const sometimesBlocked = unstepped(synthesizedEntries, "sometimes");
      if (sometimesTargets.length === 0) {
        stages.push(sometimesBlocked ? outcome("sometimes", "warn", sometimesBlocked) : outcome("sometimes", "skipped", `no sometimes* goal a run can check (quint ${toolPlace(repo, quintBin)})`));
      } else {
        const notReached: string[] = [];
        /** Goals over nothing that are false: no run could reach them. */
        const falseGoals: string[] = [];
        const sometimesErrors: string[] = [];
        const unstarted: string[] = [];
        const atStart: string[] = [];
        const silent: string[] = [];
        const valueless: string[] = [];
        /** A goal each module's runs reached. */
        const reached = new Map<string, (typeof sometimesTargets)[number]>();
        for (const target of sometimesTargets) {
          // Verbosity 3 prints the witness, whose length says whether any step reached it.
          const { run, output, exitCode } = await simulateProperty(quintBin, target, ["--verbosity=3", `--invariant=${target.invName}`], firing);
          const label = `${target.spec.moduleName}.${target.name}`;
          const found = (status: PropertyOutcome["status"], detail: string) => properties.push({ spec: target.spec.file, module: target.spec.moduleName, decl: target.name, kind: "sometimes", status, detail });
          const note = (status: "warn" | "error", detail: string) => checks.push({ id: `sometimes.${label}`, status, detail });
          if (run.found === "violation" && target.constant) {
            found("holds", "reached");
          } else if (run.found === "violation") {
            reached.set(target.absQnt, target);
            // Negated invariant violated => witness reached. A witness of one state took no step.
            if (quintExecution(output).length === 1) {
              found("at-start", AT_START);
              atStart.push(label);
              note("warn", `witness ${target.name} ${AT_START}, so reaching it takes no step and shows nothing about the events`);
            } else found("holds", "reached");
          } else if (run.found === "passed" && target.constant) {
            found("unreached", "false without a step");
            falseGoals.push(label);
            note("warn", `witness ${target.name} is false: it takes nothing, so no step reaches it`);
          } else if (run.found === "passed") {
            found("unreached", `not reached in ${CHECK_SAMPLES} samples`);
            notReached.push(target.name);
            note("warn", `witness ${target.name} not reached in ${CHECK_SAMPLES} samples`);
          } else if (run.found === "no-step") {
            found("no-step", NO_STEP);
            unstarted.push(label);
            note("error", `${NO_STEP}: every run stopped in the initial state, so ${target.name} was looked for there alone; check the guards of the events`);
          } else if (run.found === "unknown") {
            found("unknown", run.why);
            silent.push(label);
            note("warn", `${run.why}, so it is not known whether ${target.name} is reached`);
          } else if (needsValue(target, run, output)) {
            found("no-value", readsNoValue(output));
            valueless.push(label);
            note("warn", `${target.name} ${readsNoValue(output)}, so it is not known whether it is reached`);
          } else if (run.found === "timeout") {
            found("timeout", "timed out after 60 s");
            sometimesErrors.push(label);
            note("error", `witness ${target.name} timed out`);
          } else {
            found("error", run.line ?? `exit ${exitCode}`);
            sometimesErrors.push(label);
            note("error", `${run.line ?? `exit ${exitCode}`}: ${hideHome(safeDetail(output, 500))}`);
          }
        }
        // A run stops where it reaches its goal, so a module whose runs all did says nothing of the
        // events none takes, or whether it steps at all. One run with no goal explores every sample.
        for (const target of reached.values()) {
          const module = firing.get(target.absQnt);
          if (!module || module.explored || module.uncounted || module.unfinished) continue;
          const { run, output, exitCode } = await simulateProperty(quintBin, target, ["--invariant=true"], firing);
          const label = target.spec.moduleName;
          if (run.found === "no-step") {
            unstarted.push(label);
            checks.push({ id: `sometimes.${label}`, status: "error", detail: `${NO_STEP}: every run stopped in the initial state, so no event of ${label} was taken; check the guards of the events` });
          } else if (run.found !== "passed") {
            const why = run.found === "timeout" ? "timed out after 60 s" : run.found === "unknown" ? run.why : `${run.line ?? `exit ${exitCode}`}: ${hideHome(safeDetail(output, 500))}`;
            silent.push(label);
            checks.push({ id: `sometimes.${label}`, status: "warn", detail: `the run that counts events ${why}, so it is not known which events of ${label} are taken` });
          }
        }
        const errors = [sometimesErrors.length ? `sometimes check failed: ${sometimesErrors.join(", ")}` : undefined, unstarted.length ? `${NO_STEP} for ${unstarted.join(", ")}` : undefined].filter(Boolean);
        const warnings = [
          notReached.length ? `witness ${notReached.join(", ")} not reached` : undefined,
          falseGoals.length ? `${FALSE_ALONE} ${falseGoals.join(", ")}` : undefined,
          atStart.length ? `${AT_START}: ${atStart.join(", ")}` : undefined,
          silent.length ? `${NO_RESULT} for ${silent.join(", ")}` : undefined,
          valueless.length ? `${NO_VALUE} ${valueless.join(", ")}` : undefined,
          sometimesBlocked,
        ].filter(Boolean);
        stages.push(
          errors.length
            ? outcome("sometimes", "error", errors.join("; "))
            : warnings.length
              ? outcome("sometimes", "warn", warnings.join("; "))
              : outcome("sometimes", "ok", `${sometimesTargets.length} sometimes witness(es) reached`),
        );
      }

      // An event no run takes is checked against nothing; the stage whose runs counted it says so.
      const unfired = neverFired(firing);
      const at = stages.findIndex((item) => item.stage === (alwaysTargets.length ? "always" : "sometimes"));
      if ([...firing.values()].some((module) => module.uncounted && !module.explored)) stages[at] = { ...stages[at], reason: `${stages[at].reason}; ${UNCOUNTED}` };
      if (unfired.length) {
        for (const { module, event } of unfired) checks.push({ id: `event.${module}.${event}`, status: "warn", detail: `never fired: no simulated run took ${event}, so nothing was checked after it; check its guard and the values the step picks for it` });
        const stage = stages[at];
        const warning = `${NEVER_FIRED} ${unfired.map(({ module, event }) => `${module}.${event}`).join(", ")}`;
        stages[at] = stage.status === "ok" ? { ...stage, status: "warn", reason: `${warning}; ${stage.reason}` } : { ...stage, reason: `${stage.reason}; ${warning}` };
      }

      // An event the step leaves out is in no run, whatever rules its spec has: each is named, with
      // why. Where the model steps without it, the sometimes stage says its goals were sought
      // without it, unless the always stage names the spec as one no run steps whole.
      const leftOut = synthesizedEntries.flatMap((entry) => entry.synth.leftOut.map((event) => ({ entry, ...event })));
      for (const { entry, name, why } of leftOut) checks.push({ id: `event.${entry.spec.moduleName}.${name}`, status: "warn", detail: `${LEFT_OUT} ${why}, so no run takes ${name} and nothing is checked after it; ${PICKABLE}` });
      const goalsWithout = leftOut.filter(({ entry }) =>
        entry.synth.hasMachine
        && !(alwaysBlocked !== undefined && namedUnstepped(alwaysBlocked, entry.spec.file))
        && entry.spec.declarations.some((decl) => decl.role === "sometimes" && !isConstantRule(decl) && checksState(decl, entry.synth.stateType)));
      const goalsAt = stages.findIndex((item) => item.stage === "sometimes");
      if (goalsWithout.length > 0 && goalsAt >= 0) {
        const stage = stages[goalsAt];
        const warning = `${LEFT_OUT} ${goalsWithout.map(({ entry, name }) => `${entry.spec.moduleName}.${name}`).join(", ")}`;
        stages[goalsAt] = stage.status === "ok" ? { ...stage, status: "warn", reason: `${warning}; ${stage.reason}` } : { ...stage, reason: `${stage.reason}; ${warning}` };
      }

      // 4: replay
      stages.push({ stage: "replay", status: "skipped", reason: "this check replays no trace against the code" });
    }
  } finally {
    if (quintTmpDir !== undefined) removeWorkFolder(quintTmpDir);
  }

  // 5: types
  const hasSrcOrTest = existsSync(join(repo, "src")) || existsSync(join(repo, "test"));
  const hasTsconfig = existsSync(join(repo, "tsconfig.json"));
  if (!modelValid) {
    stages.push({ stage: "types", status: "skipped", reason: "model stage failed" });
  } else if (loaded.config.mode === "specs-only") {
    stages.push({ stage: "types", status: "skipped", reason: "mode is specs-only" });
  } else if (!hasTsconfig && !hasSrcOrTest) {
    stages.push({ stage: "types", status: "skipped", reason: "no tsconfig.json, src/, or test/" });
  } else if (options.runTypes && hasTsconfig) {
    const tscBin = toolBin(repo, "tsc");
    if (!tscBin) {
      stages.push({ stage: "types", status: "skipped", reason: "tsc not found" });
    } else {
      const res = await runCommandAsync(tscBin, ["--noEmit"], { cwd: repo, timeoutMs: 60_000 });
      stages.push({
        stage: "types",
        status: res.exitCode === 0 ? "ok" : "error",
        reason: res.exitCode === 0 ? "tsc --noEmit passed" : `tsc failed (exit ${res.exitCode})`,
      });
    }
  } else {
    stages.push({ stage: "types", status: "skipped", reason: hasTsconfig ? `this check does not run tsc (mode=${loaded.config.mode}; tsconfig.json present)` : "no tsconfig.json" });
  }

  // 6: proof
  const lock = readLockFile(repo);
  const unprovedCount = Object.keys(lock?.unproved ?? {}).length;
  if (!modelValid || !hasSpecs) {
    stages.push({ stage: "proof", status: "skipped", reason: !modelValid ? "model stage failed" : "no literate specs" });
  } else {
    // The console shows stage reasons, so this one names no folder of this machine.
    const dafny = findDafny({ hidePlaces: true });
    const missing = [lscBin ? undefined : "lsc not installed", "reason" in dafny ? dafny.reason : undefined].filter(Boolean).join("; ");
    stages.push({
      stage: "proof",
      status: "skipped",
      reason: `this check runs no proof (${missing || "lsc and the pinned Dafny are installed"})${unprovedCount > 0 ? `; ${unprovedCount} unproved exception(s) in lock` : ""}`,
    });
  }

  // 7: tests (citation & driver type-only check)
  if (!modelValid) {
    stages.push({ stage: "tests", status: "skipped", reason: "model stage failed" });
  } else {
    const audit = auditTestCitations(repo, loaded.specs);
    for (const item of audit.fileOnly) {
      checks.push({ id: `tests.${item.file}`, status: "warn", detail: `names ${item.spec} but no rule or heading in it, so it cites nothing; write the heading of the rule it checks after the file, as \`// ${item.spec}, "<rule heading>"\`` });
    }
    const fileOnly = audit.fileOnly.length > 0
      ? `${FILE_ONLY} ${audit.fileOnly.slice(0, 4).map((item) => `${item.file} (${item.spec})`).join(", ")}${audit.fileOnly.length > 4 ? ` and ${audit.fileOnly.length - 4} more` : ""}`
      : undefined;
    if (audit.issues.length > 0) {
      stages.push({
        stage: "tests",
        status: "error",
        reason: `${audit.issues[0].file}: ${audit.issues[0].reason}`,
      });
    } else if (audit.checkedFiles === 0) {
      stages.push({ stage: "tests", status: "skipped", reason: "no test files under test/, tests/, or workspace test directories" });
    } else if (loaded.specs.length > 0 && audit.citedFiles === 0) {
      stages.push({
        stage: "tests",
        status: "warn",
        reason: [fileOnly, `0 of ${audit.checkedFiles} test file(s) cite any spec rule`].filter(Boolean).join("; "),
      });
    } else {
      const audited = `${audit.checkedFiles} test file(s) audited (${audit.citedFiles} citing a spec rule)`;
      stages.push(fileOnly ? { stage: "tests", status: "warn", reason: `${fileOnly}; ${audited}` } : { stage: "tests", status: "ok", reason: audited });
    }
  }

  // 8: traces (JSONL files under test/traces/*.jsonl)
  if (!modelValid) {
    stages.push({ stage: "traces", status: "skipped", reason: "model stage failed" });
  } else {
    const tracesDir = join(repo, "test", "traces");
    // Neither the folder nor a trace in it is read through a link out of the repository or into .git.
    const folderAway = misplaced(repo, "test/traces");
    const jsonlFiles = !folderAway && existsSync(tracesDir)
      ? readdirSync(tracesDir).filter((f) => f.endsWith(".jsonl")).sort()
      : [];
    const unread = jsonlFiles.flatMap((file) => {
      const why = misplaced(repo, `test/traces/${file}`);
      return why ? [{ file, said: `test/traces/${file} ${MISPLACED_WHY[why]}` }] : [];
    });
    const readable = jsonlFiles.filter((file) => !unread.some((item) => item.file === file));
    const notRead = unread.length ? `${TRACES_UNREAD} ${unread.slice(0, 4).map((item) => item.said).join(", ")}${unread.length > 4 ? ` and ${unread.length - 4} more` : ""}` : undefined;
    if (folderAway) {
      stages.push({ stage: "traces", status: "skipped", reason: `test/traces ${MISPLACED_WHY[folderAway]}, so no trace is read` });
    } else if (jsonlFiles.length === 0) {
      stages.push({ stage: "traces", status: "skipped", reason: "no test/traces/*.jsonl files" });
    } else {
      let totalSteps = 0;
      let traceError: string | undefined;
      /** Traces of the initial state alone, which show no behaviour. */
      const idle: string[] = [];
      /** Events that name no transition of the specs, and events that name nothing. */
      const unknown: string[] = [];
      const unnamed: string[] = [];
      // An event is compared by name with the transitions of the specs; its state is not compared.
      const transitions = new Set(loaded.specs.flatMap((spec) => spec.declarations.filter((decl) => isStepTransition(decl, stateTypeOf(spec))).map((decl) => decl.name)));
      for (const file of readable) {
        const res = validateJsonlTrace(readFileSync(join(tracesDir, file), "utf8"), `test/traces/${file}`);
        if (!res.ok) {
          traceError = res.error;
          break;
        }
        if (res.steps === 0) idle.push(`test/traces/${file}`);
        totalSteps += res.steps;
        const strange = res.events.filter((event) => event.name !== undefined && !transitions.has(event.name));
        if (loaded.specs.length > 0 && strange.length > 0) {
          checks.push({ id: `traces.test/traces/${file}`, status: "warn", detail: `${UNKNOWN_EVENTS} ${strange.slice(0, 8).map((event) => `${event.name} (line ${event.line})`).join(", ")}${strange.length > 8 ? ` and ${strange.length - 8} more` : ""}` });
          unknown.push(...strange.map((event) => `${event.name} (test/traces/${file}:${event.line})`));
        }
        unnamed.push(...res.events.filter((event) => event.name === undefined).map((event) => `test/traces/${file}:${event.line}`));
      }
      const validated = `${readable.length} JSONL trace(s) validated (${totalSteps} step(s))`;
      const stepless = idle.length ? `no step after the initial state in ${idle.slice(0, 4).join(", ")}${idle.length > 4 ? ` and ${idle.length - 4} more` : ""}` : undefined;
      const strangers = unknown.length ? `${UNKNOWN_EVENTS} ${unknown.slice(0, 4).join(", ")}${unknown.length > 4 ? ` and ${unknown.length - 4} more` : ""}` : undefined;
      const uncompared = totalSteps === 0 ? undefined
        : loaded.specs.length === 0 ? "events not compared: no literate spec names a transition"
        : unnamed.length ? `${unnamed.length} event(s) not compared: no "type" names them, as at ${unnamed[0]}`
        : undefined;
      stages.push(
        traceError
          ? { stage: "traces", status: "error", reason: traceError }
          : notRead || strangers || stepless
            ? { stage: "traces", status: "warn", reason: [notRead, strangers, stepless, validated, uncompared].filter(Boolean).join("; ") }
            : { stage: "traces", status: "ok", reason: [validated, uncompared].filter(Boolean).join("; ") },
      );
    }
  }

  // 9: explore (Bombadil)
  const exploreTargets = detectExploreTargets(repo);
  if (!modelValid) {
    stages.push({ stage: "explore", status: "skipped", reason: "model stage failed" });
  } else if (exploreTargets.length === 0) {
    stages.push({ stage: "explore", status: "skipped", reason: "no index.html, src/index.html, or bombadil config" });
  } else {
    stages.push({ stage: "explore", status: "skipped", reason: `this check runs no exploration (bombadil ${bombadilBin ? "is" : "is not"} installed; targets: ${exploreTargets.join(", ")})` });
  }

  // 10: review (always runs, never skipped)
  const diff = diffAgainstLock(repo);
  if (loaded.specs.length === 0 && !diff.lockPresent) {
    stages.push({ stage: "review", status: "ok", reason: "no literate specs or lockfile" });
  } else if (diff.findings.length === 0) {
    stages.push({ stage: "review", status: "ok", reason: "all stories, rules, and contracts accepted in spec/lock.json" });
  } else {
    stages.push({
      stage: "review",
      status: "warn",
      reason: `${diff.findings.length} unaccepted change(s) since spec/lock.json; run \`agentctl spec accept --apply\``,
    });
  }
  // A name two definitions could stand for is counted from both; Quint reads it as a clash.
  for (const item of diff.ambiguous ?? []) checks.push({ id: `review.ambiguous.${item.specFile}.${item.symbol}`, status: "warn", detail: ambiguityDetail(item) });

  for (const s of stages) {
    checks.push({ id: `stage.${s.stage}`, status: s.status, detail: s.reason });
  }

  return { stages, checks, properties, unrun, typechecked, modules: judgedDigests(loaded.specs) };
}

// ── what to do next ─────────────────────────────────────────────────────────────────

/** The fix for each stage outcome, in the words an agent can act on (see skills/sync). */
export const STAGE_FIXES: Readonly<Record<StageName, { readonly error: string; readonly warn?: string }>> = {
  model: { error: "Fix the first spec issue: run `agentctl spec stories --repo .` and correct the heading, frontmatter or Quint it names." },
  always: { error: "An invariant broke on a simulated run. Read the counterexample: fix the transition, or, if the run is legal, add the behaviour as a rule (\"Discovered by simulation: ...\")." },
  sometimes: { error: "A goal was never reached, so its witness is vacuous. Loosen the guard that blocks it or correct the goal; never delete the witness." },
  replay: { error: "A seeded trace no longer replays against the core. Run `agentctl spec gen --repo .`; if it still fails, the core drifted from the model." },
  types: { error: "Fix the first type error (`npx tsc --noEmit`). Change the spec or the shell, never gen/ by hand." },
  proof: { error: "A `//@` contract did not prove. Add the missing precondition or split the function; record it with `agentctl spec accept --apply --unproved <file>#<function>=<reason>` only after review." },
  tests: { error: "Cite the rule each test checks, by its heading as the spec writes it (`// spec/<area>/index.md, \"<rule>\"`), and import gen/ as types only.", warn: "No test cites a spec rule yet. Add the citation comment to the tests that check spec behaviour." },
  traces: { error: "A recorded JSONL trace is not well formed. Rerun its driver: the first line holds the initial `state`, and each line after it an `event`.", warn: "A trace of the initial state alone shows no behaviour. Record the steps that follow it, or delete the file." },
  explore: { error: "Bombadil found a property violation. Reproduce it with the saved seed, then fix the UI path." },
  review: { error: "Unaccepted spec changes in a frozen check. Run `agentctl spec review --repo .`, then sign off with `agentctl spec accept --repo . --apply` and commit spec/lock.json.", warn: "Unaccepted spec changes. Run `agentctl spec review --repo .`, read each finding, then sign off with `agentctl spec accept --repo . --apply`." },
};

const UNSTEPPED_FIX = "No run checks these invariants or goals on the whole model. Declare `pure val initial: State = ...` and transitions that take the state first, and give every other transition parameter a type the step can pick: int, bool, str, a record or tuple of those, or a sum type without payloads.";

const NEVER_FIRED_FIX = `An event no run takes is checked against nothing. Loosen its guard, or add the events that reach the state it needs. The step picks each int from -1, 0, 1 and 5, and each str from "a", "b" and the first ${SPEC_STRINGS} other strings the spec writes, those it compares with == or != first.`;
const LEFT_OUT_FIX = `An event the step leaves out is taken by no run, so nothing is checked after it. To bring it in, ${PICKABLE}.`;
const NO_STEP_FIX = "No run took a step, so only the initial state was checked. Check the guards of the events: at least one has to be enabled in the initial state.";
const NO_RESULT_FIX = "Quint ended without saying what it checked. Compare its version with the pin (`agentctl spec toolchains`), then run the check again.";
const AT_START_FIX = "A goal that holds at the start is reached without a step, so it shows nothing about the events. Name a state that only the events reach.";
const NO_VALUE_FIX = "A rule that reads a `const` cannot run while the constant has no value in the spec's own module. Give the value with `pure val`, or state the rule in a spec that imports this one with a value.";
/** The fix for a rule over nothing that is false, which no transition can change. */
export const FALSE_ALONE_FIX = "A rule that takes nothing is false in every state, so no step can make it true. Correct its definition, or the definitions and values it reads.";
const TRACES_UNREAD_FIX = "A trace is not read through a link that leads out of the repository, into .git or nowhere. Keep the trace file itself in test/traces/, or delete the link.";
const UNKNOWN_EVENTS_FIX = "A trace records an event that no spec has as a transition, so the trace shows behaviour the model does not have. Name each event by the transition it takes, as `\"event\": { \"type\": \"<transition>\", ... }`, add the transition to the spec, or delete the trace.";
const FILE_ONLY_FIX = "A test that names a spec file but none of its rules cites nothing the check can follow. Write the heading of the rule it checks after the file, as `// spec/<area>/index.md, \"<rule heading>\"`.";
const UNREAD_FIX = "Declare each definition the model stage names as its check line says, with `pure val` or `pure def` at the start of its line and its types written: the check runs only what it reads.";
const TYPECHECK_FIX = "Correct the first type error the model stage names: `agentctl spec check --repo .` repeats it.";

/** How a frozen check's reason starts for a stage it fails because the stage's tool is missing. */
const FROZEN_UNRUN = "frozen: not run, ";
const FROZEN_UNRUN_FIX = "Install the pinned tool where this check runs: `agentctl spec toolchains` lists the pins, and the workflow `agentctl ci init` writes installs them. A frozen check fails a stage it could not run, since a run that checked nothing is not a pass.";

/** The fix a stage's failure or warning calls for. */
export function stageFix(stage: StageName, status: StageOutcome["status"], reason: string): string {
  if (status === "error" && reason.startsWith(FROZEN_UNRUN)) return FROZEN_UNRUN_FIX;
  if (status === "error" && reason.startsWith(UNREAD)) return UNREAD_FIX;
  if (status === "error" && stage === "model" && reason.startsWith(TYPECHECK_FAILED)) return TYPECHECK_FIX;
  if (status === "warn" && reason.startsWith(TRACES_UNREAD)) return TRACES_UNREAD_FIX;
  if (status === "warn" && reason.startsWith(UNKNOWN_EVENTS)) return UNKNOWN_EVENTS_FIX;
  if (status === "warn" && reason.startsWith(FILE_ONLY)) return FILE_ONLY_FIX;
  if (status === "warn" && reason.startsWith(CANNOT_STEP)) return UNSTEPPED_FIX;
  if (status === "error" && reason.startsWith(NO_STEP)) return NO_STEP_FIX;
  if (status === "warn" && reason.startsWith(NEVER_FIRED)) return NEVER_FIRED_FIX;
  if (status === "warn" && reason.startsWith(LEFT_OUT)) return LEFT_OUT_FIX;
  if (status === "warn" && reason.startsWith(NO_RESULT)) return NO_RESULT_FIX;
  if (status === "warn" && reason.startsWith(AT_START)) return AT_START_FIX;
  if (status === "warn" && reason.startsWith(NO_VALUE)) return NO_VALUE_FIX;
  if (reason.startsWith(FALSE_ALONE)) return FALSE_ALONE_FIX;
  const fixes = STAGE_FIXES[stage];
  return status === "warn" ? fixes.warn ?? fixes.error : fixes.error;
}

/**
 * In a frozen (CI) check, an unaccepted change fails the run instead of waiting for sign-off,
 * and so does a stage skipped because its tool is missing: a run that checked nothing is not a
 * pass. A stage this check never runs a tool for stays skipped.
 */
export function freezeStages(stages: ReadonlyArray<StageOutcome>): StageOutcome[] {
  return stages.map((stage) => {
    if (stage.stage === "review" && stage.status === "warn") return { ...stage, status: "error", reason: `frozen: ${stage.reason}` };
    if (skippedForTool(stage)) return { ...stage, status: "error", reason: `${FROZEN_UNRUN}${stage.reason}` };
    return stage;
  });
}

/** A stage skipped only because the tool it needs is not installed: installing it would run it. */
function skippedForTool(stage: StageOutcome): boolean {
  return stage.status === "skipped" && !NEVER_RUN.has(stage.stage) && /not installed|not found/u.test(stage.reason);
}

/**
 * What a sign-off must refuse to record: the stages a run skipped because their tool is
 * missing, which checked nothing it could sign off. Undefined when every such stage ran.
 */
export function unrunForTool(stages: ReadonlyArray<StageOutcome>): string | undefined {
  const unrun = stages.filter(skippedForTool);
  if (unrun.length === 0) return undefined;
  return `${unrun.map((stage) => stage.stage).join(", ")} did not run: ${unrun[0].reason}. Install the pinned tool (\`agentctl spec toolchains\` lists the pins), then sign off again: a sign-off records only what the check ran`;
}

const HARDENING_LOOP = "bug-review, make-it-secure, make-it-faster, make-it-better, make-it-complete";

/** Stages this check never runs a tool for: no install unskips them. */
const NEVER_RUN: ReadonlySet<StageName> = new Set(["replay", "proof", "explore"]);

/**
 * What a sign-off records without a pass: the stages its run skipped or warned about, review
 * aside, which the sign-off settles, and the rules it ran no check for. Nothing when every
 * other stage passed and every rule was run.
 */
export function notPassed(stages: ReadonlyArray<StageOutcome>, unrun: ReadonlyArray<NotRun> = []): string | undefined {
  const named = (status: StageOutcome["status"]) => stages.filter((stage) => stage.status === status && stage.stage !== "review").map((stage) => stage.stage).join(", ");
  const parts = [named("skipped") && `skipped ${named("skipped")}`, named("warn") && `warned ${named("warn")}`, unrun.length > 0 && `rules ${namedNotRun(unrun)}`].filter(Boolean);
  return parts.length ? `not passed in this run: ${parts.join("; ")}` : undefined;
}

/**
 * The one thing to do next: the first failing stage's fix, then the first warning's, then
 * the first stage skipped for a missing tool, then a first spec when there is none. A run
 * with skipped stages says so; only a run where all ten pass is called passing.
 */
export function nextStep(stages: ReadonlyArray<StageOutcome>): { stage?: StageName; action: string } {
  const failed = stages.find((stage) => stage.status === "error");
  if (failed) return { stage: failed.stage, action: stageFix(failed.stage, "error", failed.reason) };
  const warned = stages.find((stage) => stage.status === "warn");
  if (warned) return { stage: warned.stage, action: stageFix(warned.stage, "warn", warned.reason) };
  const missing = stages.find(skippedForTool);
  if (missing) return { stage: missing.stage, action: `Install the pinned tool to stop skipping ${missing.stage} (${missing.reason}); \`agentctl spec toolchains\` lists the pins. A skipped stage never counts as passed.` };
  const unspecified = stages.find((stage) => stage.status === "skipped" && /no literate specs/u.test(stage.reason));
  if (unspecified) return { stage: unspecified.stage, action: "Write the first literate spec with `agentctl spec new --repo . --name <area> --apply`, then run the check again. Until a spec exists the model, invariant, witness, replay and proof stages are skipped, and a skipped stage never counts as passed." };
  const skipped = stages.filter((stage) => stage.status === "skipped");
  if (skipped.length) return { action: `No stage failed; ${skipped.length} skipped (${skipped.map((stage) => stage.stage).join(", ")}), and a skipped stage never counts as passed. Each reason says why; then move on to the hardening loop: ${HARDENING_LOOP}.` };
  return { action: `All ten stages pass. Run the hardening loop: ${HARDENING_LOOP}.` };
}
