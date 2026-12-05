// The simulator behind Try it on the console's Spec screen: replay a history of events on one
// literate spec's state machine, then report the state it reaches, every invariant and goal in
// that state, and the events enabled next.
//
// The semantics are the spec's own Quint, through the synthesizer the 10-stage pipeline uses
// (analyzeAndSynthesizeQuintModule): the same transitions, guards and parameter domains.
// Nothing here interprets a spec. The server keeps no session: each request carries the whole
// history, and one bounded `quint run` evaluates it. The module generated for the request
// replays the history from `initial`, refusing a step whose arguments are not candidates of
// the state before it or whose guard is false. In the state reached it evaluates every
// invariant, every goal and the guard of every candidate event, and writes all of it as the
// first state of an ITF trace, which src/itf.ts decodes.
//
// A candidate argument is a value of the parameter's type that the synthesizer's domain holds
// or that the current state already contains, so archive(id) offers the ids of the notes that
// exist. The Quint that runs is this store's own (its node_modules/.bin, then PATH), never one
// from the checkout being simulated: a clone can carry a node_modules/.bin/quint of its own,
// and opening a spec must not run it. Quint runs with the TypeScript backend (it needs no
// download), in a fresh temporary folder that is always removed, with a time limit and bounded
// output. Nothing is written to the repository, and no response names a path on this machine.

import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { ROOT, makeWorkFolder, readYaml, removeWorkFolder, runCommandAsync, safeDetail } from "./core.ts";
import { parseItfTrace, type ItfValue } from "./itf.ts";
import { QUINT_PINNED, quintEnv } from "./quint-ir.ts";
import { SPEC_CONFIG_FILES, unreadable } from "./repo-paths.ts";
import { loadLiterateSpecs, type LiterateSpec, type LoadedLiterateSpecs, type QuintDecl } from "./spec-literate.ts";
import { analyzeAndSynthesizeQuintModule, paramDomainSet, toolBin, type SynthesizedModule } from "./spec-pipeline.ts";
import { hideHome } from "./toolchains.ts";

export const SIMULATION_LIMITS = {
  /** Characters of the base64url history in a request. */
  historyChars: 4096,
  steps: 50,
  /** Nesting, items and string length of one argument. */
  argDepth: 8,
  argItems: 64,
  stringChars: 128,
  timeoutMs: 20_000,
  /** Quint's console output, and the ITF trace it writes. */
  outputBytes: 256 * 1024,
  traceBytes: 4 * 1024 * 1024,
  /** Enabled candidates listed per event; the rest are counted. */
  enabledPerEvent: 200,
  /** Quint runs at once; another request waits for none and gets 429. */
  concurrent: 2,
} as const;

// ── Quint types ─────────────────────────────────────────────────────────────────────

/** A Quint type as the simulator needs it: enough to walk a state, read a trace and write a literal. */
export type QuintType =
  | { readonly kind: "int" | "bool" | "str" }
  | { readonly kind: "list" | "set"; readonly elem: QuintType }
  | { readonly kind: "map"; readonly key: QuintType; readonly value: QuintType }
  | { readonly kind: "tuple"; readonly items: ReadonlyArray<QuintType> }
  | { readonly kind: "record"; readonly fields: ReadonlyArray<{ readonly name: string; readonly type: QuintType }> }
  | { readonly kind: "sum"; readonly name: string; readonly variants: ReadonlyArray<{ readonly tag: string; readonly payload?: QuintType }> }
  | { readonly kind: "opaque"; readonly text: string };

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** Split at `sep` where no bracket is open. */
function splitTop(text: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    else if (depth === 0 && text.startsWith(sep, index)) {
      parts.push(text.slice(start, index).trim());
      start = index + sep.length;
      index += sep.length - 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

/** Whether the bracket that opens `text` is the one that closes it. */
function enclosed(text: string): boolean {
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0 && index < text.length - 1) return false;
    }
  }
  return depth === 0;
}

/**
 * Nodes a type may expand to. Aliases that double at each level (`type T2 = (T1, T1)`) would
 * otherwise expand exponentially, and every walk of the type with them, on the console's
 * request path. A larger type is opaque: the dock shows its values untyped and takes no
 * candidates from them.
 */
export const TYPE_NODES = 2_000;

/**
 * Parse a type as a spec writes it, resolving `type` aliases and sum types from `typeMap`.
 * Anything else (type variables, operators, a recursive reference) is opaque, and so is a
 * type that expands to more than TYPE_NODES nodes.
 */
export function parseQuintType(text: string, typeMap: ReadonlyMap<string, string>): QuintType {
  const budget = { left: TYPE_NODES };
  const type = parseWithin(text, typeMap, new Set(), budget);
  return budget.left < 0 ? { kind: "opaque", text: text.trim() } : type;
}

function parseWithin(text: string, typeMap: ReadonlyMap<string, string>, seen: ReadonlySet<string>, budget: { left: number }): QuintType {
  const t = text.trim();
  const opaque: QuintType = { kind: "opaque", text: t };
  budget.left -= 1;
  if (budget.left < 0) return opaque;
  const parse = (inner: string, within: ReadonlySet<string> = seen): QuintType => parseWithin(inner, typeMap, within, budget);
  if (!t || splitTop(t, "=>").length > 1) return opaque;
  const arrow = splitTop(t, "->");
  if (arrow.length > 1) return { kind: "map", key: parse(arrow[0]), value: parse(arrow.slice(1).join(" -> ")) };
  if (t === "int" || t === "bool" || t === "str") return { kind: t };
  const collection = /^(Set|List)\s*\[([\s\S]*)\]$/u.exec(t);
  if (collection && enclosed(t.slice(t.indexOf("[")))) return { kind: collection[1] === "Set" ? "set" : "list", elem: parse(collection[2]) };
  if (t.startsWith("(") && t.endsWith(")") && enclosed(t)) {
    const parts = splitTop(t.slice(1, -1), ",").filter(Boolean);
    if (parts.length === 1) return parse(parts[0]);
    return parts.length === 0 ? opaque : { kind: "tuple", items: parts.map((part) => parse(part)) };
  }
  if (t.startsWith("{") && t.endsWith("}") && enclosed(t)) {
    const inner = t.slice(1, -1).trim();
    if (splitTop(inner, "|").length > 1) return opaque;
    const fields: { name: string; type: QuintType }[] = [];
    for (const part of splitTop(inner, ",").filter(Boolean)) {
      const colon = part.indexOf(":");
      const name = colon === -1 ? "" : part.slice(0, colon).trim();
      if (!IDENT.test(name)) return opaque;
      fields.push({ name, type: parse(part.slice(colon + 1)) });
    }
    return { kind: "record", fields };
  }
  if (IDENT.test(t) && typeMap.has(t) && !seen.has(t)) {
    const def = typeMap.get(t)!.trim();
    const next = new Set(seen).add(t);
    const variants = splitTop(def, "|");
    if (variants.length > 1) {
      const parsed: { tag: string; payload?: QuintType }[] = [];
      for (const variant of variants.filter(Boolean)) {
        const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([\s\S]*)\))?$/u.exec(variant);
        if (!match) return opaque;
        parsed.push(match[2] === undefined ? { tag: match[1] } : { tag: match[1], payload: parse(`(${match[2]})`, next) });
      }
      return parsed.length ? { kind: "sum", name: t, variants: parsed } : opaque;
    }
    return parse(def, next);
  }
  return opaque;
}

const typeKeys = new WeakMap<QuintType, string>();

/** A canonical spelling: two types with the same key hold the same values. Sum types compare by name. */
export function typeKey(type: QuintType): string {
  let key = typeKeys.get(type);
  if (key === undefined) {
    key = spellType(type);
    typeKeys.set(type, key);
  }
  return key;
}

function spellType(type: QuintType): string {
  switch (type.kind) {
    case "int":
    case "bool":
    case "str":
      return type.kind;
    case "list":
      return `List[${typeKey(type.elem)}]`;
    case "set":
      return `Set[${typeKey(type.elem)}]`;
    case "map":
      return `(${typeKey(type.key)} -> ${typeKey(type.value)})`;
    case "tuple":
      return `(${type.items.map(typeKey).join(", ")})`;
    case "record":
      return `{ ${[...type.fields].sort((a, b) => a.name.localeCompare(b.name)).map((field) => `${field.name}: ${typeKey(field.type)}`).join(", ")} }`;
    case "sum":
      return `sum ${type.name}`;
    case "opaque":
      return `opaque ${type.text}`;
  }
}

/**
 * A Quint expression for the set of every value of type `target` inside `expr`, whose type is
 * `type`, or undefined when it holds none. This is how a candidate comes from the state.
 */
export function valuesOfType(expr: string, type: QuintType, target: QuintType, depth = 0): string | undefined {
  if (target.kind === "opaque" || type.kind === "opaque" || depth > SIMULATION_LIMITS.argDepth) return undefined;
  if (typeKey(type) === typeKey(target)) return `Set(${expr})`;
  const union = (parts: ReadonlyArray<string | undefined>): string | undefined => {
    const kept = parts.filter((part): part is string => part !== undefined);
    return kept.length ? kept.reduce((left, right) => `${left}.union(${right})`) : undefined;
  };
  const item = `__v${depth}`;
  const acc = `__a${depth}`;
  switch (type.kind) {
    case "record":
      return union(type.fields.map((field) => valuesOfType(`${expr}.${field.name}`, field.type, target, depth + 1)));
    case "tuple":
      return union(type.items.map((member, index) => valuesOfType(`${expr}._${index + 1}`, member, target, depth + 1)));
    case "list":
    case "set": {
      const inner = valuesOfType(item, type.elem, target, depth + 1);
      if (inner === undefined) return undefined;
      return `${expr}.${type.kind === "list" ? "foldl" : "fold"}(Set(), (${acc}, ${item}) => ${acc}.union(${inner}))`;
    }
    case "map": {
      const key = `__k${depth}`;
      const inner = union([valuesOfType(key, type.key, target, depth + 1), valuesOfType(`${expr}.get(${key})`, type.value, target, depth + 1)]);
      return inner === undefined ? undefined : `${expr}.keys().fold(Set(), (${acc}, ${key}) => ${acc}.union(${inner}))`;
    }
    case "sum": {
      const arms = type.variants.map((variant) => ({ variant, inner: variant.payload ? valuesOfType(item, variant.payload, target, depth + 1) : undefined }));
      if (!arms.some((arm) => arm.inner !== undefined)) return undefined;
      return `(match ${expr} { ${arms.map(({ variant, inner }) => `| ${variant.tag}${variant.payload ? `(${inner === undefined ? "_" : item})` : ""} => ${inner ?? "Set()"}`).join(" ")} })`;
    }
    default:
      return undefined;
  }
}

// ── values: literals, arguments and the state tree ──────────────────────────────────────

type Literal = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string };

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Set) && !(value instanceof Map);
const SAFE_STRING = /^[^"\u0000-\u001f\u007f]*$/u;

/**
 * The Quint literal for an argument given as JSON, checked against the parameter's type. This
 * is the only way a request reaches the generated module: a value that does not fit is refused.
 * JSON shapes: int a number or a string of digits, a list, set or tuple an array, a map an
 * array of [key, value] pairs, a record an object, a variant its tag or { tag, value }.
 */
export function quintLiteral(value: unknown, type: QuintType, depth = 0): Literal {
  const fail = (error: string): Literal => ({ ok: false, error });
  if (depth > SIMULATION_LIMITS.argDepth) return fail("is nested too deeply");
  const all = (values: ReadonlyArray<unknown>, types: (index: number) => QuintType): string[] | string => {
    const out: string[] = [];
    for (let index = 0; index < values.length; index += 1) {
      const literal = quintLiteral(values[index], types(index), depth + 1);
      if (!literal.ok) return literal.error;
      out.push(literal.text);
    }
    return out;
  };
  const items = (raw: unknown, what: string): unknown[] | Literal => (Array.isArray(raw) && raw.length <= SIMULATION_LIMITS.argItems ? raw : fail(`must be ${what} of at most ${SIMULATION_LIMITS.argItems} items`));
  switch (type.kind) {
    case "int":
      if (typeof value === "number" && Number.isSafeInteger(value)) return { ok: true, text: String(value) };
      if (typeof value === "string" && /^-?\d{1,40}$/u.test(value)) return { ok: true, text: BigInt(value).toString() };
      return fail("must be an integer");
    case "bool":
      return typeof value === "boolean" ? { ok: true, text: String(value) } : fail("must be true or false");
    case "str":
      return typeof value === "string" && value.length <= SIMULATION_LIMITS.stringChars && SAFE_STRING.test(value)
        ? { ok: true, text: `"${value}"` }
        : fail(`must be a string of at most ${SIMULATION_LIMITS.stringChars} characters, without quotes or control characters`);
    case "list":
    case "set": {
      const list = items(value, type.kind === "list" ? "a list" : "a set");
      if (!Array.isArray(list)) return list;
      const texts = all(list, () => type.elem);
      if (typeof texts === "string") return fail(texts);
      return { ok: true, text: type.kind === "list" ? `[${texts.join(", ")}]` : `Set(${texts.join(", ")})` };
    }
    case "map": {
      const pairs = items(value, "a list of [key, value] pairs");
      if (!Array.isArray(pairs)) return pairs;
      if (!pairs.every((pair) => Array.isArray(pair) && pair.length === 2)) return fail("must be a list of [key, value] pairs");
      const texts = all(pairs.flat(), (index) => (index % 2 === 0 ? type.key : type.value));
      if (typeof texts === "string") return fail(texts);
      return { ok: true, text: `Map(${pairs.map((_, index) => `${texts[2 * index]} -> ${texts[2 * index + 1]}`).join(", ")})` };
    }
    case "tuple": {
      if (!Array.isArray(value) || value.length !== type.items.length) return fail(`must be a tuple of ${type.items.length} values`);
      const texts = all(value, (index) => type.items[index]);
      return typeof texts === "string" ? fail(texts) : { ok: true, text: `(${texts.join(", ")})` };
    }
    case "record": {
      const names = type.fields.map((field) => field.name);
      if (!isPlainObject(value) || Object.keys(value).length !== names.length || !names.every((name) => Object.hasOwn(value, name))) return fail(`must be a record with the fields ${names.join(", ") || "(none)"}`);
      const texts = all(names.map((name) => value[name]), (index) => type.fields[index].type);
      return typeof texts === "string" ? fail(texts) : { ok: true, text: `{ ${names.map((name, index) => `${name}: ${texts[index]}`).join(", ")} }` };
    }
    case "sum": {
      const tag = typeof value === "string" ? value : isPlainObject(value) && typeof value.tag === "string" ? value.tag : undefined;
      const variant = type.variants.find((item) => item.tag === tag);
      if (!variant) return fail(`must be one of ${type.variants.map((item) => item.tag).join(", ")}`);
      if (!variant.payload) return typeof value === "string" ? { ok: true, text: variant.tag } : fail(`${variant.tag} carries no value`);
      if (!isPlainObject(value) || Object.keys(value).length !== 2 || !("value" in value)) return fail(`${variant.tag} needs { "tag", "value" }`);
      const payload = quintLiteral(value.value, variant.payload, depth + 1);
      return payload.ok ? { ok: true, text: `${variant.tag}(${payload.text})` } : payload;
    }
    case "opaque":
      return fail(`has the type ${type.text}, which the simulator cannot write`);
  }
}

/** An argument decoded from a trace, as the JSON a request sends back, or undefined when it cannot be written. */
export function argumentJson(value: ItfValue, type: QuintType): unknown {
  const each = (values: ReadonlyArray<ItfValue>, types: (index: number) => QuintType): unknown[] | undefined => {
    const out: unknown[] = [];
    for (let index = 0; index < values.length; index += 1) {
      const item = argumentJson(values[index], types(index));
      if (item === undefined) return undefined;
      out.push(item);
    }
    return out;
  };
  switch (type.kind) {
    case "int":
      if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
      return typeof value === "number" ? value : undefined;
    case "bool":
      return typeof value === "boolean" ? value : undefined;
    case "str":
      return typeof value === "string" && quintLiteral(value, type).ok ? value : undefined;
    case "list":
      return Array.isArray(value) && value.length <= SIMULATION_LIMITS.argItems ? each(value, () => type.elem) : undefined;
    case "set":
      return value instanceof Set && value.size <= SIMULATION_LIMITS.argItems ? each([...value], () => type.elem) : undefined;
    case "tuple":
      return Array.isArray(value) && value.length === type.items.length ? each(value, (index) => type.items[index]) : undefined;
    case "map": {
      if (!(value instanceof Map) || value.size > SIMULATION_LIMITS.argItems) return undefined;
      const flat = each([...value].flat(), (index) => (index % 2 === 0 ? type.key : type.value));
      return flat === undefined ? undefined : [...value].map((_, index) => [flat[2 * index], flat[2 * index + 1]]);
    }
    case "record": {
      if (!isPlainObject(value)) return undefined;
      const fields = each(type.fields.map((field) => value[field.name]), (index) => type.fields[index].type);
      return fields === undefined ? undefined : Object.fromEntries(type.fields.map((field, index) => [field.name, fields[index]]));
    }
    case "sum": {
      if (!isPlainObject(value) || typeof value.tag !== "string") return undefined;
      const variant = type.variants.find((item) => item.tag === value.tag);
      if (!variant) return undefined;
      if (!variant.payload) return variant.tag;
      const payload = argumentJson(value.value, variant.payload);
      return payload === undefined ? undefined : { tag: variant.tag, value: payload };
    }
    default:
      return undefined;
  }
}

/**
 * Order two arguments of one type, given as argumentJson returns them, the way a person reads
 * them: integers by value (Quint's trace lists a set's members in its own order, where 10
 * comes before 5), lists and tuples member by member, records field by field in declared
 * order, and variants in declared order.
 */
export function compareArgs(a: unknown, b: unknown, type: QuintType): number {
  const lists = (x: unknown, y: unknown, types: (index: number) => QuintType): number => {
    const left = Array.isArray(x) ? x : [];
    const right = Array.isArray(y) ? y : [];
    for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
      const order = compareArgs(left[index], right[index], types(index));
      if (order !== 0) return order;
    }
    return left.length - right.length;
  };
  switch (type.kind) {
    case "int": {
      const integer = (value: unknown): bigint => ((typeof value === "number" && Number.isInteger(value)) || (typeof value === "string" && /^-?\d+$/u.test(value)) ? BigInt(value) : 0n);
      const [x, y] = [integer(a), integer(b)];
      return x < y ? -1 : x > y ? 1 : 0;
    }
    case "bool":
      return Number(a === true) - Number(b === true);
    case "str":
      return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
    case "list":
    case "set":
      return lists(a, b, () => type.elem);
    case "tuple":
      return lists(a, b, (index) => type.items[index] ?? { kind: "opaque", text: "" });
    case "map":
      return lists(a, b, () => ({ kind: "tuple", items: [type.key, type.value] }));
    case "record":
      for (const field of type.fields) {
        const order = compareArgs(isPlainObject(a) ? a[field.name] : undefined, isPlainObject(b) ? b[field.name] : undefined, field.type);
        if (order !== 0) return order;
      }
      return 0;
    case "sum": {
      const tag = (value: unknown): unknown => (isPlainObject(value) ? value.tag : value);
      const [x, y] = [type.variants.findIndex((item) => item.tag === tag(a)), type.variants.findIndex((item) => item.tag === tag(b))];
      if (x !== y) return x - y;
      const payload = type.variants[x]?.payload;
      return payload && isPlainObject(a) && isPlainObject(b) ? compareArgs(a.value, b.value, payload) : 0;
    }
    default: {
      const [x, y] = [JSON.stringify(a) ?? "", JSON.stringify(b) ?? ""];
      return x < y ? -1 : x > y ? 1 : 0;
    }
  }
}

/** One node of the state as the dock shows it. Integers are decimal strings, so none is rounded. */
export type SimNode =
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "int" | "str"; readonly value: string }
  | { readonly kind: "list" | "set" | "tuple"; readonly items: ReadonlyArray<SimNode> }
  | { readonly kind: "map"; readonly entries: ReadonlyArray<readonly [SimNode, SimNode]> }
  | { readonly kind: "record"; readonly fields: ReadonlyArray<readonly [string, SimNode]> }
  | { readonly kind: "variant"; readonly tag: string; readonly value?: SimNode };

/** A decoded trace value as a tree, records in their declared field order when the type is known. */
export function stateTree(value: ItfValue, type?: QuintType): SimNode {
  if (typeof value === "boolean") return { kind: "bool", value };
  if (typeof value === "bigint" || typeof value === "number") return { kind: "int", value: String(value) };
  if (typeof value === "string") return { kind: "str", value };
  if (value instanceof Set) return { kind: "set", items: [...value].map((item) => stateTree(item, type?.kind === "set" ? type.elem : undefined)) };
  if (value instanceof Map) {
    const [key, item] = type?.kind === "map" ? [type.key, type.value] : [undefined, undefined];
    return { kind: "map", entries: [...value].map(([k, v]) => [stateTree(k, key), stateTree(v, item)] as const) };
  }
  if (Array.isArray(value)) {
    if (type?.kind === "tuple") return { kind: "tuple", items: value.map((item, index) => stateTree(item, type.items[index])) };
    return { kind: "list", items: value.map((item) => stateTree(item, type?.kind === "list" ? type.elem : undefined)) };
  }
  const keys = Object.keys(value);
  if (type?.kind !== "record" && typeof value.tag === "string" && keys.every((key) => key === "tag" || key === "value")) {
    const variant = type?.kind === "sum" ? type.variants.find((item) => item.tag === value.tag) : undefined;
    const payload = value.value;
    const unit = payload === undefined || (Array.isArray(payload) && payload.length === 0 && !variant?.payload);
    return unit ? { kind: "variant", tag: value.tag } : { kind: "variant", tag: value.tag, value: stateTree(payload, variant?.payload) };
  }
  const declared = type?.kind === "record" ? type.fields.filter((field) => Object.hasOwn(value, field.name)) : [];
  const rest = keys.filter((key) => !declared.some((field) => field.name === key)).sort();
  return { kind: "record", fields: [...declared.map((field) => [field.name, stateTree(value[field.name], field.type)] as const), ...rest.map((key) => [key, stateTree(value[key])] as const)] };
}

// ── the model a spec defines ────────────────────────────────────────────────────────

export type SimEvent = {
  readonly name: string;
  readonly params: ReadonlyArray<{ readonly name: string; readonly type: string }>;
  readonly guard?: string;
  /** The index in `params` behind each guard argument after the state. */
  readonly guardArgs: ReadonlyArray<number>;
  readonly effects: boolean;
  readonly ruleKey?: string;
  /** Why the step cannot take this event; absent when it can. */
  readonly unsupported?: string;
};

export type SimProperty = {
  readonly name: string;
  readonly kind: "always" | "step" | "sometimes" | "leadsTo";
  readonly ruleKey?: string;
  /** How the simulator calls it: on nothing, on the state, or on the last step's states; or why it does not. */
  readonly call?: "constant" | "state" | "transition";
  readonly note?: string;
};

export type SimModel = {
  readonly spec: LiterateSpec;
  readonly synth: SynthesizedModule;
  readonly machine: boolean;
  readonly stateType?: string;
  readonly events: ReadonlyArray<SimEvent>;
  readonly invariants: ReadonlyArray<SimProperty>;
  readonly goals: ReadonlyArray<SimProperty>;
};

/** What the dock can show of a spec without running anything. */
export function simulationModel(spec: LiterateSpec): SimModel {
  const synth = analyzeAndSynthesizeQuintModule(spec);
  const stateType = synth.stateType;
  const ruleOf = new Map<string, string>();
  for (const rule of spec.rules) for (const decl of rule.declarations) ruleOf.set(`${decl.name}:${decl.line}`, rule.key);
  const rule = (decl: QuintDecl) => ruleOf.get(`${decl.name}:${decl.line}`);
  const taken = new Map(synth.events.map((event) => [event.name, event]));
  const seen = new Set<string>();
  const events: SimEvent[] = [];
  for (const decl of spec.declarations) {
    if ((decl.role !== "transition" && !taken.has(decl.name)) || seen.has(decl.name)) continue;
    seen.add(decl.name);
    const event = taken.get(decl.name);
    const params = event?.params ?? decl.params.slice(1).map((param) => ({ name: param.name, type: param.type }));
    const ruleKey = rule(decl);
    // The step binds a parameter from its domain; one the simulator cannot list (past its
    // size bound) is not offered either.
    const missing = params.find((param) => paramDomainSet(param.type, synth.typeMap, synth.strDomain) === undefined);
    const why = missing ? `the parameter ${missing.name}: ${missing.type} has no domain to pick from` : event ? undefined : "the synthesized step does not take it";
    if (event) {
      events.push({ name: event.name, params: event.params, ...(event.guard ? { guard: event.guard.name } : {}), guardArgs: event.guard?.args ?? [], effects: event.effects, ...(ruleKey ? { ruleKey } : {}), ...(why ? { unsupported: why } : {}) });
      continue;
    }
    events.push({ name: decl.name, params, guardArgs: [], effects: false, ...(ruleKey ? { ruleKey } : {}), unsupported: why ?? "the synthesized step does not take it" });
  }
  const property = (decl: QuintDecl): SimProperty => {
    const kind = decl.role as SimProperty["kind"];
    const ruleKey = rule(decl);
    const base = { name: decl.name, kind, ...(ruleKey ? { ruleKey } : {}) };
    const onState = decl.params.every((param) => param.type === stateType);
    if (kind === "leadsTo") return { ...base, note: "A liveness goal spans whole runs; no single state decides it." };
    if (kind === "step") return decl.params.length === 2 && onState ? { ...base, call: "transition" } : { ...base, note: "Only a step rule over (before, after) states is checked on a step." };
    if (decl.params.length === 0) return { ...base, call: "constant" };
    return decl.params.length === 1 && onState ? { ...base, call: "state" } : { ...base, note: "It takes arguments besides the state." };
  };
  const invariants = spec.declarations.filter((decl) => decl.role === "always" || decl.role === "step").map(property);
  const goals = spec.declarations.filter((decl) => decl.role === "sometimes" || decl.role === "leadsTo").map(property);
  return { spec, synth, machine: synth.hasMachine, ...(stateType ? { stateType } : {}), events, invariants, goals };
}

// ── the history a request carries ───────────────────────────────────────────────────

export type SimStep = {
  readonly event: SimEvent;
  /** The arguments as the request sent them (JSON), and as Quint literals. */
  readonly args: ReadonlyArray<unknown>;
  readonly literals: ReadonlyArray<string>;
  readonly label: string;
};

export type HistoryResult = { readonly ok: true; readonly steps: SimStep[] } | { readonly ok: false; readonly error: string; readonly step?: number };

/** The label of an event with its argument literals, as the dock shows it: add, archive(1). */
export function stepLabel(name: string, literals: ReadonlyArray<string>): string {
  return literals.length ? `${name}(${literals.join(", ")})` : name;
}

/**
 * Decode a history: base64url of a JSON array of steps, each `[event, ...args]`. Every event
 * must be one the step takes and every argument must fit its parameter's type. Whether each
 * step is a candidate and enabled is for Quint to say.
 */
export function decodeHistory(raw: string | null | undefined, model: SimModel): HistoryResult {
  if (raw === undefined || raw === null || raw === "") return { ok: true, steps: [] };
  const limits = SIMULATION_LIMITS;
  if (raw.length > limits.historyChars) return { ok: false, error: `The history is longer than ${limits.historyChars} characters; go back or reset.` };
  if (!/^[A-Za-z0-9_-]+$/u.test(raw) || raw.length % 4 === 1) return { ok: false, error: "The history is not base64url." };
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return { ok: false, error: "The history is not JSON." };
  }
  if (!Array.isArray(parsed)) return { ok: false, error: "The history must be a list of steps." };
  if (parsed.length > limits.steps) return { ok: false, error: `The history has ${parsed.length} steps; the simulator replays at most ${limits.steps}.` };
  const steps: SimStep[] = [];
  for (let index = 0; index < parsed.length; index += 1) {
    const step = parsed[index];
    const at = `Step ${index + 1}`;
    if (!Array.isArray(step) || typeof step[0] !== "string") return { ok: false, step: index + 1, error: `${at} must be [event, ...arguments].` };
    const event = model.events.find((item) => item.name === step[0]);
    if (!event) return { ok: false, step: index + 1, error: `${at}: ${String(step[0]).slice(0, 64)} is not an event of this spec.` };
    if (event.unsupported) return { ok: false, step: index + 1, error: `${at}: ${event.name} is not simulated: ${event.unsupported}.` };
    const args = step.slice(1);
    if (args.length !== event.params.length) return { ok: false, step: index + 1, error: `${at}: ${event.name} takes ${event.params.length} argument${event.params.length === 1 ? "" : "s"}, not ${args.length}.` };
    const literals: string[] = [];
    for (let position = 0; position < args.length; position += 1) {
      const param = event.params[position];
      const literal = quintLiteral(args[position], parseQuintType(param.type, model.synth.typeMap));
      if (!literal.ok) return { ok: false, step: index + 1, error: `${at}: the argument ${param.name} of ${event.name} ${literal.error}.` };
      literals.push(literal.text);
    }
    steps.push({ event, args, literals, label: stepLabel(event.name, literals) });
  }
  return { ok: true, steps };
}

/** Encode a history as a request carries it. */
export function encodeHistory(steps: ReadonlyArray<readonly [string, ...unknown[]]>): string {
  return Buffer.from(JSON.stringify(steps), "utf8").toString("base64url");
}

// ── the module Quint runs ───────────────────────────────────────────────────────────

/** One enabled-events field of the generated module's output. */
type EventSlot = { readonly event: SimEvent; readonly field: string; readonly argTypes: ReadonlyArray<QuintType> };

/** The Markdown line behind a module line, and what to add to a module column to get the Markdown column. */
export type SourcePlace = { readonly line: number; readonly shift: number };

export type SimulationModule = {
  readonly code: string;
  readonly slots: ReadonlyArray<EventSlot>;
  readonly always: ReadonlyArray<SimProperty>;
  readonly step: ReadonlyArray<SimProperty>;
  readonly goals: ReadonlyArray<SimProperty>;
  /** The spec place behind each module line (index 0 is line 1), where there is one. */
  readonly sourceLines: ReadonlyArray<SourcePlace | undefined>;
};

/**
 * The spec's rule blocks as the pipeline joins them, indented by two spaces, with the spec place
 * behind each module line, so a Quint error can point at the Markdown. A block's first line
 * loses its leading whitespace to trim(), which its shift adds back.
 */
function specCodeLines(spec: LiterateSpec): { lines: string[]; places: (SourcePlace | undefined)[] } {
  const lines: string[] = [];
  const places: (SourcePlace | undefined)[] = [];
  for (const block of spec.rules.flatMap((rule) => rule.quintBlocks)) {
    const trimmed = block.code.trim();
    if (!trimmed) continue;
    if (lines.length) {
      lines.push("");
      places.push(undefined);
    }
    const leading = block.code.slice(0, block.code.length - block.code.trimStart().length);
    const lead = leading.split("\n").length - 1;
    const indent = leading.length - leading.lastIndexOf("\n") - 1;
    trimmed.split(/\r?\n/u).forEach((line, index) => {
      lines.push(line.length > 0 ? `  ${line}` : "");
      places.push({ line: block.startLine + lead + index, shift: (index === 0 ? indent : 0) - 2 });
    });
  }
  return { lines, places };
}

/** The module that replays `steps` and reports the state reached. Needs no Quint; tests read it. */
export function synthesizeSimulationModule(model: SimModel, steps: ReadonlyArray<SimStep>): SimulationModule {
  const { spec, synth } = model;
  const stateType = model.stateType;
  if (!model.machine || !stateType) throw new Error(`${spec.moduleName} has no state machine to simulate`);
  const typeMap = synth.typeMap;
  const stateT = parseQuintType(stateType, typeMap);
  const code = specCodeLines(spec);
  const out: string[] = [`module ${spec.moduleName} {`, ...code.lines, "", "  // Simulator: generated for one request and never saved."];
  const sourceLines: (SourcePlace | undefined)[] = [undefined, ...code.places];

  // Candidates: the synthesizer's domain of each parameter, and the values of its type in the state.
  const valueFns = new Map<string, string | null>();
  const valuesFor = (paramType: string): string | undefined => {
    const target = parseQuintType(paramType, typeMap);
    const key = typeKey(target);
    if (!valueFns.has(key)) {
      const body = valuesOfType("__s", stateT, target);
      const name = `__sim_vals_${valueFns.size}`;
      valueFns.set(key, body === undefined ? null : name);
      if (body !== undefined) out.push(`  pure def ${name}(__s: ${stateType}): Set[${paramType}] = ${body}`);
    }
    return valueFns.get(key) ?? undefined;
  };
  const slots: EventSlot[] = [];
  const argsFn = new Map<string, string>();
  model.events.filter((event) => !event.unsupported).forEach((event, index) => {
    slots.push({ event, field: `e${index}`, argTypes: event.params.map((param) => parseQuintType(param.type, typeMap)) });
    if (event.params.length === 0) return;
    const sets = event.params.map((param) => {
      const domain = paramDomainSet(param.type, typeMap, synth.strDomain);
      if (domain === undefined) throw new Error(`${event.name}: ${param.type} has no domain`);
      const values = valuesFor(param.type);
      return values ? `${domain}.union(${values}(__s))` : domain;
    });
    const name = `__sim_args_${index}`;
    argsFn.set(event.name, name);
    out.push(`  pure def ${name}(__s: ${stateType}): Set[${argTupleType(event)}] = ${sets.length === 1 ? sets[0] : `tuples(${sets.join(", ")})`}`);
  });

  // The history, from `initial`. A refused step leaves the state as it was, and so does every
  // step after it, so a guard or a transition is never evaluated where the spec does not allow it.
  out.push(`  pure val __sim_s0: ${stateType} = initial`, "  pure val __sim_ok0: bool = true");
  steps.forEach((step, index) => {
    const k = index + 1;
    const before = `__sim_s${index}`;
    const { event, literals } = step;
    const tuple = literals.length === 1 ? literals[0] : `(${literals.join(", ")})`;
    const member = literals.length === 0 ? `__sim_ok${index}` : `if (__sim_ok${index}) ${argsFn.get(event.name)}(${before}).contains(${tuple}) else false`;
    const guard = event.guard ? `if (__sim_c${k}) ${event.guard}(${[before, ...event.guardArgs.map((position) => literals[position])].join(", ")}) else false` : `__sim_c${k}`;
    out.push(
      `  // step ${k}`,
      `  pure val __sim_c${k}: bool = ${member}`,
      `  pure val __sim_g${k}: bool = ${guard}`,
      `  pure val __sim_ok${k}: bool = __sim_c${k} and __sim_g${k}`,
      `  pure val __sim_s${k}: ${stateType} = if (__sim_ok${k}) ${event.name}(${[before, ...literals].join(", ")})${event.effects ? ".state" : ""} else ${before}`,
    );
  });
  const n = steps.length;
  out.push(`  pure val __sim_final: ${stateType} = __sim_s${n}`);
  if (n > 0) out.push(`  pure val __sim_prev: ${stateType} = __sim_s${n - 1}`);

  const always = model.invariants.filter((item) => item.call === "constant" || item.call === "state");
  const stepRules = n > 0 ? model.invariants.filter((item) => item.call === "transition") : [];
  const goals = model.goals.filter((item) => item.call === "constant" || item.call === "state");
  const evaluate = (item: SimProperty): string => (item.call === "constant" ? item.name : item.call === "transition" ? `${item.name}(__sim_prev, __sim_final)` : `${item.name}(__sim_final)`);

  const fieldTypes: string[] = [];
  const fieldValues: string[] = [];
  for (const slot of slots) {
    const { event } = slot;
    if (event.params.length === 0) {
      fieldTypes.push(`${slot.field}: bool`);
      fieldValues.push(`${slot.field}: ${event.guard ? `${event.guard}(__sim_final)` : "true"}`);
      continue;
    }
    const cands = `__sim_cands_${slot.field}`;
    const pick = (position: number) => (event.params.length === 1 ? "__x" : `__x._${position + 1}`);
    out.push(`  pure val ${cands}: Set[${argTupleType(event)}] = ${argsFn.get(event.name)}(__sim_final)`);
    fieldTypes.push(`${slot.field}: { n: int, en: Set[${argTupleType(event)}] }`);
    const enabled = event.guard ? `${cands}.filter(__x => ${event.guard}(${["__sim_final", ...event.guardArgs.map(pick)].join(", ")}))` : cands;
    fieldValues.push(`${slot.field}: { n: ${cands}.size(), en: ${enabled} }`);
  }
  const list = (items: ReadonlyArray<string>) => `[${items.join(", ")}]`;
  out.push(
    `  var __sim: { st: ${stateType}, cand: List[bool], grd: List[bool], inv: List[bool], stp: List[bool], goal: List[bool], ev: { ${fieldTypes.join(", ")} } }`,
    "  action init = __sim' = {",
    "    st: __sim_final,",
    `    cand: ${list(steps.map((_, index) => `__sim_c${index + 1}`))},`,
    `    grd: ${list(steps.map((_, index) => `__sim_g${index + 1}`))},`,
    `    inv: ${list(always.map(evaluate))},`,
    `    stp: ${list(stepRules.map(evaluate))},`,
    `    goal: ${list(goals.map(evaluate))},`,
    `    ev: { ${fieldValues.join(", ")} },`,
    "  }",
    "  action step = __sim' = __sim",
    "}",
    "",
  );
  return { code: out.join("\n"), slots, always, step: stepRules, goals, sourceLines: [...sourceLines, ...new Array(out.length - sourceLines.length).fill(undefined)] };
}

function argTupleType(event: SimEvent): string {
  return event.params.length === 1 ? event.params[0].type : `(${event.params.map((param) => param.type).join(", ")})`;
}

// ── reading what Quint wrote ────────────────────────────────────────────────────────

export type SimCandidate = { readonly args: ReadonlyArray<unknown>; readonly label: string };

export type SimEventReport = {
  readonly name: string;
  readonly params: ReadonlyArray<{ readonly name: string; readonly type: string }>;
  readonly guard?: string;
  readonly ruleKey?: string;
  readonly unsupported?: string;
  /** Candidates tried in the current state, the enabled ones listed (up to the limit), and how many more are enabled. */
  readonly candidates?: number;
  readonly enabled?: ReadonlyArray<SimCandidate>;
  readonly more?: number;
};

export type SimPropertyReport = { readonly name: string; readonly kind: SimProperty["kind"]; readonly ruleKey?: string; readonly holds: boolean | null; readonly note?: string };

export type SimulationReport =
  | {
      readonly ok: true;
      readonly state: SimNode;
      readonly invariants: ReadonlyArray<SimPropertyReport>;
      readonly goals: ReadonlyArray<SimPropertyReport>;
      readonly events: ReadonlyArray<SimEventReport>;
    }
  | { readonly ok: false; readonly step: number; readonly error: string };

const asRecord = (value: unknown, what: string): Record<string, ItfValue> => {
  if (!isPlainObject(value)) throw new Error(`${what} is not a record`);
  return value as Record<string, ItfValue>;
};
const asBools = (value: unknown, length: number, what: string): boolean[] => {
  if (!Array.isArray(value) || value.length !== length || !value.every((item) => typeof item === "boolean")) throw new Error(`${what} is not ${length} booleans`);
  return value as boolean[];
};

/** Decode the trace the generated module wrote: the first refused step, or the report of the state reached. */
export function readSimulationTrace(text: string, module: SimulationModule, model: SimModel, steps: ReadonlyArray<SimStep>): SimulationReport {
  const trace = parseItfTrace(text);
  const sim = asRecord(trace.states[0]?.__sim, "the simulator's output");
  const cand = asBools(sim.cand, steps.length, "cand");
  const grd = asBools(sim.grd, steps.length, "grd");
  for (let index = 0; index < steps.length; index += 1) {
    if (cand[index] && grd[index]) continue;
    const step = steps[index];
    const why = !cand[index]
      ? `is not one of the events offered in the state before it (the arguments come from the parameter domains and the values already in the state)`
      : `is not enabled: ${step.event.guard} is false in the state before it`;
    return { ok: false, step: index + 1, error: `Step ${index + 1}, ${step.label}, ${why}.` };
  }
  const report = (items: ReadonlyArray<SimProperty>, values: boolean[], all: ReadonlyArray<SimProperty>): SimPropertyReport[] =>
    all.map((item) => {
      const position = items.indexOf(item);
      const base = { name: item.name, kind: item.kind, ...(item.ruleKey ? { ruleKey: item.ruleKey } : {}) };
      if (position !== -1) return { ...base, holds: values[position] };
      return { ...base, holds: null, note: item.note ?? (item.call === "transition" ? "Checked on each step; take a step first." : "Not evaluated.") };
    });
  const inv = asBools(sim.inv, module.always.length, "inv");
  const stp = asBools(sim.stp, module.step.length, "stp");
  const goal = asBools(sim.goal, module.goals.length, "goal");
  const invariantValues = new Map<SimProperty, boolean>([...module.always.map((item, index) => [item, inv[index]] as const), ...module.step.map((item, index) => [item, stp[index]] as const)]);
  const evaluatedInvariants = [...module.always, ...module.step];
  const invariants = report(evaluatedInvariants, evaluatedInvariants.map((item) => invariantValues.get(item)!), model.invariants);
  const goals = report(module.goals, goal, model.goals);

  const ev = asRecord(sim.ev, "ev");
  const slots = new Map(module.slots.map((slot) => [slot.event.name, slot]));
  const events = model.events.map((event): SimEventReport => {
    const base = { name: event.name, params: event.params, ...(event.guard ? { guard: event.guard } : {}), ...(event.ruleKey ? { ruleKey: event.ruleKey } : {}) };
    const slot = slots.get(event.name);
    if (event.unsupported || !slot) return { ...base, unsupported: event.unsupported ?? "not simulated" };
    const value = ev[slot.field];
    if (event.params.length === 0) {
      if (typeof value !== "boolean") throw new Error(`ev.${slot.field} is not a boolean`);
      return { ...base, candidates: 1, enabled: value ? [{ args: [], label: event.name }] : [], more: 0 };
    }
    const field = asRecord(value, `ev.${slot.field}`);
    if (!(field.en instanceof Set) || (typeof field.n !== "bigint" && typeof field.n !== "number")) throw new Error(`ev.${slot.field} is not { n, en }`);
    // Every enabled candidate the dock can send back, in reading order; the first ones are listed.
    const offered: { args: unknown[]; literals: string[] }[] = [];
    for (const item of field.en) {
      const values = event.params.length === 1 ? [item] : Array.isArray(item) ? item : [];
      const args = values.map((member, index) => argumentJson(member, slot.argTypes[index]));
      if (values.length !== event.params.length || args.some((arg) => arg === undefined)) continue;
      const literals = args.map((arg, index) => quintLiteral(arg, slot.argTypes[index]));
      if (literals.some((literal) => !literal.ok)) continue;
      offered.push({ args, literals: literals.map((literal) => (literal.ok ? literal.text : "")) });
    }
    offered.sort((x, y) => compareArgs(x.args, y.args, { kind: "tuple", items: slot.argTypes }));
    const enabled = offered.slice(0, SIMULATION_LIMITS.enabledPerEvent).map(({ args, literals }): SimCandidate => ({ args, label: stepLabel(event.name, literals) }));
    return { ...base, candidates: Number(field.n), enabled, more: offered.length - enabled.length };
  });
  const stateType = model.stateType ? parseQuintType(model.stateType, model.synth.typeMap) : undefined;
  return { ok: true, state: stateTree(sim.st, stateType), invariants, goals, events };
}

// ── running Quint ───────────────────────────────────────────────────────────────────

export type SimulationRun =
  | { readonly ok: true; readonly report: SimulationReport; readonly durationMs: number }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly detail?: string };

/** The pinned install command for Quint, from integrations/verification/toolchains.yaml. */
export function quintInstallCommand(): string {
  try {
    const file = readYaml<{ toolchains?: Array<{ id?: string; install?: Array<{ channel?: string; command?: string }> }> }>(join(ROOT, "integrations", "verification", "toolchains.yaml"));
    const command = file.toolchains?.find((item) => item.id === "quint")?.install?.find((channel) => typeof channel.command === "string")?.command;
    if (command) return command;
  } catch {
    // fall back to the pin this code was written against
  }
  return `npm install --save-dev --save-exact @informalsystems/quint@${QUINT_PINNED}`;
}

/**
 * Text for a response with no path on this machine in it: each of `roots` (and its real path)
 * removed, the home folder as ~, and then any absolute path left, such as one in a stack
 * trace, replaced with an ellipsis.
 */
export function withoutPaths(text: string, roots: ReadonlyArray<{ readonly path: string; readonly as: string }>): string {
  let out = text;
  const all: { path: string; as: string }[] = [];
  for (const root of roots) {
    all.push({ path: root.path, as: root.as });
    try {
      const real = realpathSync(root.path);
      if (real !== root.path) all.push({ path: real, as: root.as });
    } catch {
      // gone already: the path itself is enough
    }
  }
  for (const root of all.sort((a, b) => b.path.length - a.path.length)) {
    out = out.split(`${root.path}/`).join(root.as ? `${root.as}/` : "").split(root.path).join(root.as || ".");
  }
  return hideHome(out).replace(/(?:~|(?<![\w.~-])\/)[^\s/:'"()]*\/[^\s:'"()]*/gu, "…");
}

/** A module the simulator writes for Quint, and the spec place behind each of its lines. */
export type ModuleSource = {
  /** The file as Quint names it: relative to the temporary folder. */
  readonly place: string;
  readonly spec: LiterateSpec;
  readonly lines: ReadonlyArray<SourcePlace | undefined>;
  /** What to call a line that no spec line is behind. */
  readonly generated: string;
};

/**
 * Quint's output with each place in a module the simulator wrote turned into the Markdown line
 * and column it came from: in `at file:line:column`, and in the code Quint quotes under it,
 * whose line number and underline move with it.
 */
function mapQuintPlaces(text: string, sources: ReadonlyArray<ModuleSource>): string {
  if (!sources.length) return text;
  const byPlace = new Map(sources.map((source) => [source.place, { source, raw: source.spec.raw.split(/\r?\n/u) }]));
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  // A whole file name only: notes.qnt must not match inside sub/notes.qnt.
  const placeRe = new RegExp(`(?<![\\w./-])(${[...byPlace.keys()].sort((a, b) => b.length - a.length).map(escape).join("|")}):(\\d+):(\\d+)`, "gu");
  const named = (place: string, line: number, column: number): string => {
    const { source } = byPlace.get(place)!;
    const at = source.lines[line - 1];
    return at ? `${source.spec.file}:${at.line}:${Math.max(1, column + at.shift)}` : `${source.generated} (line ${line})`;
  };
  const out: string[] = [];
  // The module whose code Quint is quoting, and how far to move the underline of the code line just rewritten.
  let quoted: { source: ModuleSource; raw: string[] } | undefined;
  let underline: { by: number; min: number } | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const at = /^\s*at (\S+):\d+:\d+\s*$/u.exec(line);
    if (at) quoted = byPlace.get(at[1]);
    else if (/Error \[QNT\d+\]/u.test(line)) quoted = undefined;
    const code = quoted && !at ? /^(\s*)(\d+): (.*)$/u.exec(line) : null;
    const where = code ? quoted!.source.lines[Number(code[2]) - 1] : undefined;
    if (code && where) {
      const label = `${code[1]}${where.line}: `;
      out.push(`${label}${quoted!.raw[where.line - 1] ?? code[3]}`);
      underline = { by: label.length - (code[1].length + code[2].length + 2) + where.shift, min: label.length };
      continue;
    }
    const carets = underline ? /^(\s*)(\^+)\s*$/u.exec(line) : null;
    if (carets && underline) {
      const wanted = carets[1].length + underline.by;
      const start = Math.max(underline.min, wanted);
      out.push(`${" ".repeat(start)}${"^".repeat(Math.max(1, carets[2].length - (start - wanted)))}`);
      underline = undefined;
      continue;
    }
    underline = undefined;
    out.push(line.replace(placeRe, (_all, place: string, row: string, column: string) => named(place, Number(row), Number(column))));
  }
  return out.join("\n");
}

/**
 * Quint's failure for the dock, with no path on this machine and every place mapped back to the
 * Markdown. The message is the first error Quint reports, with its place: later errors usually
 * follow from it. The detail keeps the start of the output, where that error is.
 */
export function describeQuintFailure(
  output: string,
  roots: ReadonlyArray<{ readonly path: string; readonly as: string }>,
  sources: ReadonlyArray<ModuleSource>,
  exit: string,
): { readonly message: string; readonly detail: string } {
  const plain = output.replace(/\u001b\[[0-?]*[ -\/]*[@-~]/gu, "");
  const text = mapQuintPlaces(withoutPaths(plain, roots), sources);
  const error = /Error \[QNT\d+\]:[^\S\n]*([^\n]*)/u.exec(text);
  let first = text.split("\n").find((line) => line.trim())?.trim() ?? exit;
  if (error?.[1]?.trim()) {
    const rest = text.slice(error.index + error[0].length);
    const next = rest.search(/Error \[QNT\d+\]/u);
    const at = /^\s*at (\S+:\d+:\d+)\s*$/mu.exec(next === -1 ? rest : rest.slice(0, next));
    const message = error[1].trim();
    first = `${message}${at && !/:\d+:\d+/u.test(message) ? ` (${at[1]})` : ""}`;
  }
  const what = /typecheck|parsing failed|Couldn't unify|Error \[QNT0\d\d\]/u.test(plain)
    ? "Quint rejected the spec or the simulator generated from it"
    : /Runtime error/u.test(plain)
      ? "Quint stopped with a runtime error"
      : "Quint failed";
  // safeDetail keeps at most 20 lines, the last ones: cut to the first lines before it does.
  const lines = text.split("\n").filter((line) => line.trim());
  const head = lines.length > 20 ? [...lines.slice(0, 18), `… ${lines.length - 19} more lines`, lines[lines.length - 1]] : lines;
  return { message: `${what}: ${safeDetail(first, 400)}`, detail: safeDetail(head.join("\n"), 2_000) };
}

let running = 0;

/**
 * A place among the console's Quint runs, the simulator's and a replay's (src/spec-replay.ts),
 * as the function that gives it back; undefined when all are taken.
 */
export function takeQuintSlot(): (() => void) | undefined {
  if (running >= SIMULATION_LIMITS.concurrent) return undefined;
  running += 1;
  return () => {
    running -= 1;
  };
}

/** Replay `steps` with Quint. The caller has resolved `quint`; nothing is written outside a temporary folder. */
export async function runSimulation(
  model: SimModel,
  steps: ReadonlyArray<SimStep>,
  options: { quint: string; repo: string; loaded?: LoadedLiterateSpecs; timeoutMs?: number },
): Promise<SimulationRun> {
  const module = synthesizeSimulationModule(model, steps);
  const { spec } = model;
  const loaded = spec.imports.length ? options.loaded ?? loadLiterateSpecs(options.repo) : undefined;
  const specDir = loaded?.config.specDir ?? "spec";
  const placeOf = (item: LiterateSpec): string => {
    const rel = posix.relative(specDir, item.file);
    return rel.startsWith("..") ? `${item.moduleName}.qnt` : rel.replace(/\.md$/u, ".qnt");
  };
  const timeoutMs = options.timeoutMs ?? SIMULATION_LIMITS.timeoutMs;
  // The process id in the name lets a test tell its own folders from those of another
  // process that is simulating at the same time.
  const work = makeWorkFolder(`agent-sync-simulate-${process.pid}-`);
  const started = Date.now();
  try {
    // Relative imports resolve against the other specs' Quint, laid out as the pipeline lays it out.
    const sources: ModuleSource[] = [];
    for (const other of loaded?.specs ?? []) {
      if (other.file === spec.file) continue;
      const otherPlace = placeOf(other);
      const target = join(work, otherPlace);
      const code = specCodeLines(other);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `module ${other.moduleName} {\n${code.lines.join("\n")}\n}\n`, "utf8");
      sources.push({ place: otherPlace, spec: other, lines: [undefined, ...code.places], generated: `the module generated from ${other.file}` });
    }
    const place = loaded ? placeOf(spec) : `${spec.moduleName}.qnt`;
    sources.push({ place, spec, lines: module.sourceLines, generated: "the generated simulator" });
    const file = join(work, place);
    const tracePath = join(work, "simulation.itf.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, module.code, "utf8");
    const result = await runCommandAsync(
      options.quint,
      ["run", "--backend=typescript", "--max-samples=1", "--max-steps=0", "--no-invariant", "--verbosity=0", `--main=${spec.moduleName}`, `--out-itf=${tracePath}`, file],
      { cwd: work, timeoutMs, maxBuffer: SIMULATION_LIMITS.outputBytes, env: quintEnv() },
    );
    if (result.timedOut) return { ok: false, status: 504, error: `Quint did not finish within ${timeoutMs / 1000} s. Take fewer steps, or narrow the parameter domains.` };
    if (result.outputTruncated) return { ok: false, status: 422, error: `Quint printed more than ${SIMULATION_LIMITS.outputBytes / 1024} KB and was stopped.` };
    let size = -1;
    try {
      size = statSync(tracePath).size;
    } catch {
      // no trace: Quint stopped first
    }
    if (result.exitCode !== 0 || size < 0) {
      const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
      const failure = describeQuintFailure(output, [{ path: work, as: "" }, { path: options.repo, as: "" }], sources, `exit ${result.exitCode ?? result.errorCode ?? "unknown"}`);
      return { ok: false, status: 422, error: failure.message, detail: failure.detail };
    }
    if (size > SIMULATION_LIMITS.traceBytes) return { ok: false, status: 422, error: `The simulated state is larger than ${SIMULATION_LIMITS.traceBytes / 1024 / 1024} MB.` };
    try {
      const report = readSimulationTrace(readFileSync(tracePath, "utf8"), module, model, steps);
      return { ok: true, report, durationMs: Date.now() - started };
    } catch (error) {
      return { ok: false, status: 422, error: `Quint's trace could not be read: ${safeDetail(withoutPaths(error instanceof Error ? error.message : String(error), [{ path: work, as: "" }]), 300)}` };
    }
  } finally {
    removeWorkFolder(work);
  }
}

type Reply = { status: number; body: Record<string, unknown> };

const failure = (status: number, message: string, extra: Record<string, unknown> = {}): Reply => ({ status, body: { status: "error", message, ...extra } });

function modelSummary(model: SimModel): Record<string, unknown> {
  return {
    stateType: model.stateType ?? null,
    events: model.events.map((event) => ({ name: event.name, params: event.params, ...(event.guard ? { guard: event.guard } : {}), ...(event.ruleKey ? { ruleKey: event.ruleKey } : {}), ...(event.unsupported ? { unsupported: event.unsupported } : {}) })),
    invariants: model.invariants.map((item) => ({ name: item.name, kind: item.kind, ...(item.ruleKey ? { ruleKey: item.ruleKey } : {}), holds: null, ...(item.note ? { note: item.note } : {}) })),
    goals: model.goals.map((item) => ({ name: item.name, kind: item.kind, ...(item.ruleKey ? { ruleKey: item.ruleKey } : {}), holds: null, ...(item.note ? { note: item.note } : {}) })),
  };
}

/**
 * The Quint the simulator runs: this store's own, from its node_modules/.bin or PATH. Never the
 * checkout's: browsing a clone must not run a program the clone carries.
 */
export function simulatorQuint(): string | undefined {
  return toolBin(ROOT, "quint");
}

/**
 * GET /api/console/simulate: one spec of one repository, named by its module, and a history.
 * `quint` overrides simulatorQuint (null: as if Quint were missing); the route leaves it unset.
 */
export async function simulate(repo: string, repoId: string, specId: unknown, history: unknown, options: { quint?: string | null; timeoutMs?: number } = {}): Promise<Reply> {
  try {
    return await simulateOrThrow(repo, repoId, specId, history, options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failure(500, `The simulator failed: ${safeDetail(withoutPaths(message, [{ path: repo, as: "" }, { path: tmpdir(), as: "" }]), 300)}`);
  }
}

async function simulateOrThrow(repo: string, repoId: string, specId: unknown, history: unknown, options: { quint?: string | null; timeoutMs?: number }): Promise<Reply> {
  if (typeof specId !== "string" || !/^[A-Za-z0-9_.-]{1,120}$/u.test(specId)) return failure(404, "No such spec in this repository");
  if (history !== null && history !== undefined && typeof history !== "string") return failure(400, "The history must be base64url text.");
  if (typeof history === "string" && history.length > SIMULATION_LIMITS.historyChars) return failure(400, `The history is longer than ${SIMULATION_LIMITS.historyChars} characters; go back or reset.`);
  const settings = unreadable(repo, SPEC_CONFIG_FILES);
  if (settings) return failure(403, `${settings.reason}, so no spec here is read`);
  const loaded = loadLiterateSpecs(repo);
  const matches = loaded.specs.filter((item) => item.moduleName === specId);
  if (matches.length === 0) return failure(404, "No such spec in this repository");
  if (matches.length > 1) return failure(409, `Two specs define the module ${specId}; fix the spec issue first.`);
  const spec = matches[0];
  const model = simulationModel(spec);
  const head = { kind: "simulation", repo: repoId, spec: spec.moduleName, title: spec.title || spec.moduleName };
  if (!model.machine) {
    return { status: 200, body: { status: "ok", ...head, machine: false, message: `This spec has no state machine to simulate: ${model.synth.gap ?? "the step takes no transition"}.`, ...modelSummary(model) } };
  }
  const decoded = decodeHistory(typeof history === "string" ? history : undefined, model);
  if (!decoded.ok) return failure(400, decoded.error, decoded.step ? { step: decoded.step } : {});
  const steps = decoded.steps.map((step) => ({ event: step.event.name, args: step.args, label: step.label, ...(step.event.ruleKey ? { ruleKey: step.event.ruleKey } : {}) }));
  const quint = options.quint === undefined ? simulatorQuint() : options.quint ?? undefined;
  if (!quint) {
    return {
      status: 200,
      body: {
        status: "unavailable",
        ...head,
        machine: true,
        quint: { available: false, install: quintInstallCommand() },
        message: "Quint is not installed with CI Agent Sync (in its node_modules/.bin) or on PATH, so nothing can be simulated. Install the pinned version in the CI Agent Sync folder, then reload.",
        steps,
        ...modelSummary(model),
      },
    };
  }
  const release = takeQuintSlot();
  if (!release) return failure(429, "Other simulations are running; try again in a moment.");
  try {
    const run = await runSimulation(model, decoded.steps, { quint, repo, loaded, ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) });
    if (!run.ok) return failure(run.status, run.error, run.detail ? { detail: run.detail } : {});
    const report = run.report;
    if (!report.ok) return failure(400, report.error, { step: report.step });
    return {
      status: 200,
      body: {
        status: "ok",
        ...head,
        machine: true,
        quint: { available: true },
        max_steps: SIMULATION_LIMITS.steps,
        stateType: model.stateType ?? null,
        steps,
        state: report.state,
        invariants: report.invariants,
        goals: report.goals,
        events: report.events,
        duration_ms: run.durationMs,
      },
    };
  } finally {
    release();
  }
}
