// Rule shapes: what each kind of spec rule must name in the Quint model.
//
// Shared by `agentctl spec stories` (src/spec-kit.ts) and the generator (src/spec-gen.ts),
// which refuses to generate from a spec whose rules do not match its model.

import { editDistance } from "./spec-registry.ts";
import type { SpecDocument, SpecRule } from "./spec-format.ts";
import { definitionTraits, formatLoc, mainModule, moduleDeclarations, resultType, type DefTraits, type ModelDef, type ModelIr, type QType } from "./quint-ir.ts";
import type { Check } from "./verification.ts";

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

