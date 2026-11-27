// The spec kit's generator: from a Quint model's JSON IR to TypeScript.
//
// Quint 0.34.0 has no TypeScript code generator, so this is ours. It accepts one machine
// profile (docs/spec-gen.md) and refuses anything outside it with an error that names
// the construct and its source position; when anything is refused, nothing is written.
// The outputs are deterministic: no timestamps, stable order, and a header that names
// the sources, their sha256 and the generator version.
//
//   <gen_dir>/<id>.ts           the core: State, Event, initial, one function per event,
//                               step, invariants and witnesses, in LemmaScript's subset
//   <gen_dir>/<id>.effect.ts    an Effect 4 service over a Ref of State
//   <gen_dir>/<id>.react.ts     a use<Name>() hook built on useReducer
//   <gen_dir>/<id>.replay.ts    replay(trace, impl?) over ITF traces from quint run --mbt
//   <gen_dir>/itf.ts            a copy of CI-Agent-Sync's ITF decoder, shared
//   <gen_dir>/<id>.effect.vibe  experimental, only with --vibe

import { readText } from "./core.ts";
import { formatLoc, locOf, sha256, walkExpr, type ModelDef, type ModelIr, type QNode, type QType } from "./quint-ir.ts";
import type { SpecDocument } from "./spec-format.ts";
import { modelView, ruleChecks, typeText, type ModelView } from "./spec-rules.ts";

export const SPEC_GEN_VERSION = "0.1.0";
export const ITF_TEMPLATE = "integrations/verification/spec-gen/itf.ts";
export const GENERATED_MARK = "generated, do not edit";

export type GenFile = { readonly path: string; readonly content: string; readonly kind: "core" | "effect" | "react" | "replay" | "itf" | "vibe" };
export type GenError = { readonly message: string; readonly at?: string };
export type GenResult = { readonly ok: true; readonly files: ReadonlyArray<GenFile> } | { readonly ok: false; readonly errors: ReadonlyArray<GenError> };

class ProfileError extends Error {
  readonly nodeId: number | undefined;

  constructor(nodeId: number | undefined, message: string) {
    super(message);
    this.name = "ProfileError";
    this.nodeId = nodeId;
  }
}

// ── names ───────────────────────────────────────────────────────────────────────────

const RESERVED = new Set([
  "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for",
  "function", "if", "import", "in", "instanceof", "new", "null", "return", "super", "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while",
  "with", "as", "implements", "interface", "let", "package", "private", "protected", "public", "static", "yield", "any", "boolean", "constructor", "declare",
  "get", "module", "require", "number", "set", "string", "symbol", "type", "from", "of", "async", "await", "never", "unknown", "object", "undefined", "NaN",
  "Infinity", "eval", "arguments", "Math", "Map", "Set", "Object", "Number", "Error", "JSON", "Array", "String", "Boolean", "Record", "Promise", "Symbol",
]);
/** Names the generated files define themselves. A Quint definition may not take one. */
const GENERATED_NAMES = new Set([
  "State", "Event", "initial", "step", "invariants", "witnesses", "initialHolds", "state", "event",
  "setUnion", "setIntersect", "setExclude", "setSubset", "setMap", "setFilter", "setSome", "setEvery", "setRange", "setEqual", "mapKeys", "mapBy", "mapSetBy", "mapEqual",
]);

/**
 * Names the replay file defines or imports. Its decoders never take one, and a model type
 * may not have one, because the replay imports the model's types by name.
 */
const REPLAY_NAMES = new Set([
  "itfAction", "itfPicks", "parseItfTrace", "ItfState", "ItfTrace", "ItfValue", "initial", "step", "Event", "State", "Adapter", "AsyncAdapter", "core",
  "ReplayFailure", "ReplayResult", "ReplayError", "decodeInt", "decodeBool", "decodeStr", "fields", "variantTag", "pick", "decodeState", "decodeEvent",
  "sameValue", "firstDifference", "readTrace", "compare", "replay", "replayAsync",
]);
/** Class names the Effect and React adapters cannot take: <Name> is the service class, and use<Name> the hook. */
const ADAPTER_NAMES = new Set(["Context", "Data", "Effect", "Layer", "Ref", "Rejected", "Event", "State", "Reducer"]);

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/u;

function tsName(name: string): string {
  return RESERVED.has(name) ? `${name}_` : name;
}

/** `door-lock` to `DoorLock`. */
export function pascalCase(id: string): string {
  return id.split(/[-_.]/u).filter(Boolean).map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join("");
}

// ── types ───────────────────────────────────────────────────────────────────────────

type TypeInfo =
  | { readonly kind: "int" | "bool" | "str" | "unit" }
  | { readonly kind: "set"; readonly elem: TypeInfo }
  | { readonly kind: "map"; readonly key: TypeInfo; readonly value: TypeInfo }
  | { readonly kind: "tuple"; readonly items: ReadonlyArray<TypeInfo> }
  | { readonly kind: "record"; readonly fields: ReadonlyArray<{ readonly name: string; readonly type: TypeInfo }>; readonly alias?: string }
  | { readonly kind: "enum"; readonly alias: string; readonly tags: ReadonlyArray<string> }
  | { readonly kind: "union"; readonly alias: string; readonly variants: ReadonlyArray<{ readonly tag: string; readonly payload?: TypeInfo }> };

type Typedef = { readonly name: string; readonly ts: string; readonly def: ModelDef; info?: TypeInfo };

function rowFields(row: any): Array<{ fieldName: string; fieldType: QType }> {
  return Array.isArray(row?.fields) ? row.fields : [];
}

function isKeyType(info: TypeInfo): boolean {
  return info.kind === "int" || info.kind === "bool" || info.kind === "str" || info.kind === "enum";
}

function sameTypeInfo(left: TypeInfo, right: TypeInfo): boolean {
  return typeKey(left) === typeKey(right);
}

/** A canonical text for a type, used to share equality and decoder helpers. */
function typeKey(info: TypeInfo): string {
  switch (info.kind) {
    case "set":
      return `Set[${typeKey(info.elem)}]`;
    case "map":
      return `${typeKey(info.key)}->${typeKey(info.value)}`;
    case "tuple":
      return `(${info.items.map(typeKey).join(",")})`;
    case "record":
      return info.alias ?? `{${info.fields.map((field) => `${field.name}:${typeKey(field.type)}`).join(",")}}`;
    case "enum":
    case "union":
      return info.alias;
    default:
      return info.kind;
  }
}

// ── the machine ─────────────────────────────────────────────────────────────────────

type Param = { readonly id: number; readonly name: string; readonly ts: string; readonly type: TypeInfo };
type EventInfo = { readonly name: string; readonly ts: string; readonly def: ModelDef; readonly params: ReadonlyArray<Param>; readonly picks: ReadonlyArray<string> };
type Emitted = { readonly name: string; readonly code: string };

type Machine = {
  readonly id: string;
  readonly pascal: string;
  readonly spec: SpecDocument;
  readonly ir: ModelIr;
  readonly view: ModelView;
  readonly proof: boolean;
  readonly typedefs: ReadonlyArray<Typedef>;
  readonly vars: ReadonlyArray<{ readonly name: string; readonly type: TypeInfo }>;
  readonly events: ReadonlyArray<EventInfo>;
  readonly invariants: ReadonlyArray<string>;
  readonly witnesses: ReadonlyArray<string>;
  readonly laws: ReadonlyArray<string>;
  /** Top-level definitions in dependency order, then helpers. */
  readonly definitions: ReadonlyArray<Emitted>;
  readonly initial: string;
  readonly eventFunctions: ReadonlyArray<Emitted>;
  readonly helpers: ReadonlyArray<Emitted>;
};

type Ctx = {
  readonly state: string | undefined;
  readonly locals: Map<number, string>;
  readonly used: Set<string>;
  readonly where: string;
};

const PROOF_HINT = "set proof: false, or write it another way";

class Builder {
  readonly ir: ModelIr;
  readonly view: ModelView;
  readonly spec: SpecDocument;
  readonly proof: boolean;
  readonly errors: GenError[] = [];
  readonly typedefs = new Map<string, Typedef>();
  readonly defsByName = new Map<string, ModelDef>();
  readonly defsById = new Map<number, ModelDef>();
  readonly varNames = new Set<string>();
  /** Top-level definitions that the outputs need, by name. */
  readonly needed = new Set<string>();
  readonly emitted = new Map<string, Emitted>();
  readonly dependencies = new Map<string, Set<string>>();
  readonly helperCode = new Map<string, string>();
  readonly lawNames = new Set<string>();
  private currentDeps: Set<string> | undefined;
  private equalityNames = new Map<string, string>();
  private counter = 0;
  /** The core's top-level names: the model's definitions, the generated ones and the helpers given out. */
  private readonly topNames = new Set<string>(GENERATED_NAMES);
  /** Every local name given out, so that no helper is shadowed where it is called. */
  private readonly localNames = new Set<string>();

  constructor(spec: SpecDocument, view: ModelView, proof: boolean) {
    this.spec = spec;
    this.view = view;
    this.ir = view.ir;
    this.proof = proof;
    for (const def of view.defs) {
      this.defsById.set(def.id, def);
      if (def.kind === "def" || def.kind === "var") this.defsByName.set(def.name, def);
      if (def.kind === "var") this.varNames.add(def.name);
      if (def.kind === "def") this.topNames.add(tsName(def.name));
    }
  }

  /** A name for a generated helper that no definition, local or other helper of the core has. */
  helperName(base: string): string {
    let name = base;
    for (let index = 2; this.topNames.has(name) || this.localNames.has(name) || this.helperCode.has(name); index += 1) name = `${base}_${index}`;
    this.topNames.add(name);
    return name;
  }

  fail(nodeId: number | undefined, message: string): never {
    throw new ProfileError(nodeId, message);
  }

  record(error: unknown, fallbackId?: number): void {
    if (error instanceof ProfileError) {
      const loc = locOf(this.ir, error.nodeId ?? fallbackId);
      this.errors.push({ message: error.message, ...(loc ? { at: formatLoc(loc) } : {}) });
    } else throw error;
  }

  typeOf(node: QNode): QType | undefined {
    return this.ir.types[String(node.id)];
  }

  // ── types ──

  typedefFor(type: QType, at: number | undefined): Typedef {
    if (type.kind === "const") {
      const found = this.typedefs.get(String(type.name));
      if (!found) this.fail(at, `type ${type.name} is not a type alias of this module`);
      return found;
    }
    // A structural sum type: find the alias with the same labels.
    const labels = rowFields(type.fields).map((field) => field.fieldName).sort().join("|");
    for (const typedef of this.typedefs.values()) {
      const target = typedef.def.node.type;
      if (target?.kind === "sum" && rowFields(target.fields).map((field: any) => field.fieldName).sort().join("|") === labels) return typedef;
    }
    return this.fail(at, `a sum type with variants ${labels.replaceAll("|", ", ")} must be declared with type Name = ...`);
  }

  info(type: QType | undefined, at: number | undefined): TypeInfo {
    if (type === undefined) return this.fail(at, "Quint recorded no type for this expression");
    switch (type.kind) {
      case "int":
      case "bool":
      case "str":
        return { kind: type.kind };
      case "set": {
        const elem = this.info(type.elem, at);
        if (!isKeyType(elem)) this.fail(at, `Set[${typeText(type.elem)}] is outside the profile: set elements must be int, bool, str or a sum type without payloads, because JavaScript's Set compares objects by identity`);
        return { kind: "set", elem };
      }
      case "fun": {
        const key = this.info(type.arg, at);
        if (!isKeyType(key)) this.fail(at, `${typeText(type)} is outside the profile: map keys must be int, bool, str or a sum type without payloads, because JavaScript's Map compares objects by identity`);
        return { kind: "map", key, value: this.info(type.res, at) };
      }
      case "tup": {
        const fields = rowFields(type.fields);
        if (type.fields?.other?.kind === "var") this.fail(at, `a tuple with an open row is outside the profile`);
        if (fields.length === 0) return { kind: "unit" };
        const items = fields.map((field) => this.info(field.fieldType, at));
        if (this.proof && items.length > 1 && items.every((item) => sameTypeInfo(item, items[0]))) {
          this.fail(at, `the tuple ${typeText(type)} is outside the proof subset (proof: true): LemmaScript 0.6.14 models a tuple whose items share a type as a sequence, so its indexes cannot be proved; ${PROOF_HINT}, such as a record`);
        }
        return { kind: "tuple", items };
      }
      case "rec": {
        if (type.fields?.other?.kind === "var") this.fail(at, `a record with an open row is outside the profile`);
        return { kind: "record", fields: rowFields(type.fields).map((field) => ({ name: field.fieldName, type: this.info(field.fieldType, at) })) };
      }
      case "const":
      case "sum": {
        const typedef = this.typedefFor(type, at);
        if (typedef.info === undefined) this.fail(at, `type ${typedef.name} is used before it is declared`);
        return typedef.info;
      }
      case "list":
        return this.fail(at, `List[${typeText(type.elem)}] is outside the profile; use a Set or a map from int`);
      case "var":
        return this.fail(at, `a polymorphic type (${type.name}) is outside the profile; give the definition a concrete type`);
      default:
        return this.fail(at, `the type ${typeText(type)} is outside the profile`);
    }
  }

  ts(info: TypeInfo): string {
    switch (info.kind) {
      case "int":
        return "number";
      case "bool":
        return "boolean";
      case "str":
        return "string";
      case "unit":
        return "[]";
      case "set":
        return `Set<${this.ts(info.elem)}>`;
      case "map":
        return `Map<${this.ts(info.key)}, ${this.ts(info.value)}>`;
      case "tuple":
        return `[${info.items.map((item) => this.ts(item)).join(", ")}]`;
      case "record":
        return info.alias !== undefined ? this.typedefs.get(info.alias)!.ts : `{ ${info.fields.map((field) => `${field.name}: ${this.ts(field.type)}`).join("; ")} }`;
      case "enum":
      case "union":
        return this.typedefs.get(info.alias)!.ts;
    }
  }

  declareTypedefs(): void {
    for (const def of this.view.defs) {
      if (def.kind !== "typedef") continue;
      try {
        if (def.node.params !== undefined && def.node.params.length > 0) this.fail(def.id, `the type ${def.name}[${def.node.params.join(", ")}] has parameters, which is outside the profile`);
        if (def.node.type === undefined) this.fail(def.id, `the abstract type ${def.name} is outside the profile`);
        if (def.name === "State" || def.name === "Event") this.fail(def.id, `rename the type ${def.name}: the generated core defines ${def.name}`);
        const typedef: Typedef = { name: def.name, ts: RESERVED.has(def.name) ? `${def.name}_` : def.name, def };
        if (REPLAY_NAMES.has(typedef.ts)) this.fail(def.id, `rename the type ${def.name}: the generated replay file defines or imports ${typedef.ts}, and it imports the model's types by name`);
        this.typedefs.set(def.name, typedef);
        const target: QType = def.node.type;
        if (target.kind === "sum") {
          const variants = rowFields(target.fields).map((field) => {
            const payload = this.info(field.fieldType, def.id);
            return payload.kind === "unit" ? { tag: field.fieldName } : { tag: field.fieldName, payload };
          });
          typedef.info = variants.every((variant) => variant.payload === undefined) ? { kind: "enum", alias: def.name, tags: variants.map((variant) => variant.tag) } : { kind: "union", alias: def.name, variants };
        } else {
          const info = this.info(target, def.id);
          typedef.info = info.kind === "record" ? { ...info, alias: def.name } : info;
        }
      } catch (error) {
        this.record(error, def.id);
      }
    }
  }

  typedefCode(typedef: Typedef): string {
    const info = typedef.info!;
    if (info.kind === "enum") return `export type ${typedef.ts} = ${info.tags.map((tag) => JSON.stringify(tag)).join(" | ")};`;
    if (info.kind === "union") {
      const variants = info.variants.map((variant) => (variant.payload === undefined ? `{ tag: ${JSON.stringify(variant.tag)} }` : `{ tag: ${JSON.stringify(variant.tag)}; value: ${this.ts(variant.payload)} }`));
      return `export type ${typedef.ts} =\n${variants.map((variant) => `  | ${variant}`).join("\n")};`;
    }
    if (info.kind === "record") return `export type ${typedef.ts} = { ${info.fields.map((field) => `${field.name}: ${this.ts(field.type)}`).join("; ")} };`;
    return `export type ${typedef.ts} = ${this.ts(info)};`;
  }

  // ── helpers ──

  helper(name: string, code: string, nodeId: number | undefined, construct: string): string {
    if (this.proof) this.fail(nodeId, `${construct} is outside the proof subset (proof: true): LemmaScript 0.6.14 has no pure form of it in code; ${PROOF_HINT}`);
    if (!this.helperCode.has(name)) this.helperCode.set(name, code);
    return name;
  }

  /** The TypeScript for `a == b` at type `info`. */
  equal(info: TypeInfo, a: string, b: string, nodeId: number | undefined): string {
    if (isKeyType(info)) return `(${a} === ${b})`;
    return `${this.equalityFunction(info, nodeId)}(${a}, ${b})`;
  }

  equalityFunction(info: TypeInfo, nodeId: number | undefined): string {
    const key = typeKey(info);
    const known = this.equalityNames.get(key);
    if (known) return known;
    if (info.kind === "set") {
      this.helper("setSubset", HELPERS.setSubset, nodeId, "Comparing sets");
      return this.helper("setEqual", HELPERS.setEqual, nodeId, "Comparing sets");
    }
    const alias = info.kind === "record" || info.kind === "enum" || info.kind === "union" ? (info as { alias?: string }).alias : undefined;
    this.counter += 1;
    const name = this.helperName(alias !== undefined ? `equal${pascalCase(alias)}` : `equalValue${this.counter}`);
    this.equalityNames.set(key, name);
    const ts = this.ts(info);
    const verify = this.proof ? "  //@ verify\n" : "";
    let body: string;
    if (info.kind === "record") {
      body = `  return ${info.fields.map((field) => this.equal(field.type, `a.${field.name}`, `b.${field.name}`, nodeId)).join(" && ") || "true"};`;
    } else if (info.kind === "tuple") {
      body = `  return ${info.items.map((item, index) => this.equal(item, `a[${index}]`, `b[${index}]`, nodeId)).join(" && ")};`;
    } else if (info.kind === "union") {
      const cases = info.variants.map((variant) => variant.payload === undefined
        ? `    case ${JSON.stringify(variant.tag)}:\n      return b.tag === ${JSON.stringify(variant.tag)};`
        : `    case ${JSON.stringify(variant.tag)}:\n      return b.tag === ${JSON.stringify(variant.tag)} && ${this.equal(variant.payload, "a.value", "b.value", nodeId)};`);
      body = `  switch (a.tag) {\n${cases.join("\n")}\n  }`;
    } else if (info.kind === "map") {
      this.helper("mapEqual", HELPERS.mapEqual, nodeId, "Comparing maps");
      body = `  return mapEqual(a, b, (x, y) => ${this.equal(info.value, "x", "y", nodeId)});`;
    } else {
      return this.fail(nodeId, `comparing values of type ${key} is outside the profile`);
    }
    this.helperCode.set(name, `function ${name}(a: ${ts}, b: ${ts}): boolean {\n${verify}${body}\n}`);
    return name;
  }

  // ── names and scopes ──

  local(ctx: Ctx, wanted: string): string {
    let name = IDENTIFIER.test(wanted) && wanted !== "_" ? tsName(wanted) : "value";
    const taken = (candidate: string) => ctx.used.has(candidate) || this.defsByName.has(candidate) || this.topNames.has(candidate) || this.typedefs.has(candidate);
    if (taken(name)) {
      let index = 2;
      while (taken(`${name}${index}`)) index += 1;
      name = `${name}${index}`;
    }
    ctx.used.add(name);
    this.localNames.add(name);
    return name;
  }

  reference(name: string): void {
    this.needed.add(name);
    this.currentDeps?.add(name);
  }

  /** A top-level definition, as the TypeScript that refers to it. */
  defReference(def: ModelDef, ctx: Ctx, nodeId: number): string {
    const constructor = this.constructorOf(def);
    if (constructor !== undefined) {
      if (constructor.payload) this.fail(nodeId, `the constructor ${def.name} needs its payload`);
      return this.variantValue(constructor.typedef, def.name, undefined, nodeId);
    }
    const qualifier = def.qualifier ?? "";
    if (qualifier === "action" || qualifier === "temporal" || qualifier === "run" || qualifier === "nondet") this.fail(nodeId, `${qualifier} ${def.name} cannot be used as a value here`);
    this.reference(def.name);
    if (this.isPureConstant(def)) return tsName(def.name);
    if (this.view.traits.get(def.name)?.readsState) {
      if (ctx.state === undefined) this.fail(nodeId, `${def.name} reads state, which ${ctx.where} cannot`);
      return `${tsName(def.name)}(${ctx.state})`;
    }
    return `${tsName(def.name)}()`;
  }

  isPureConstant(def: ModelDef): boolean {
    return def.kind === "def" && def.params.length === 0 && def.node.expr?.kind !== "lambda" && !this.view.traits.get(def.name)?.readsState && !this.lawNames.has(def.name);
  }

  constructorOf(def: ModelDef): { typedef: Typedef; payload: boolean } | undefined {
    const body = def.node.expr?.kind === "lambda" ? def.node.expr.expr : def.node.expr;
    if (body?.kind !== "app" || body.opcode !== "variant") return undefined;
    const tag = body.args?.[0]?.value;
    for (const typedef of this.typedefs.values()) {
      const info = typedef.info;
      if (info?.kind === "enum" && info.tags.includes(tag)) return { typedef, payload: false };
      if (info?.kind === "union" && info.variants.some((variant) => variant.tag === tag)) return { typedef, payload: info.variants.find((variant) => variant.tag === tag)!.payload !== undefined };
    }
    return undefined;
  }

  /** The tag when `node` names a payload-free constructor of a sum type that has payloads. */
  unitVariantTag(node: QNode | undefined): string | undefined {
    if (node?.kind !== "name") return undefined;
    const entry = this.ir.table[String(node.id)];
    const def = entry ? this.defsById.get(entry.id) : undefined;
    if (def === undefined) return undefined;
    const constructor = this.constructorOf(def);
    return constructor !== undefined && !constructor.payload && constructor.typedef.info?.kind === "union" ? def.name : undefined;
  }

  variantValue(typedef: Typedef, tag: string, payload: string | undefined, nodeId: number): string {
    const info = typedef.info;
    if (info?.kind === "enum") return JSON.stringify(tag);
    if (info?.kind !== "union") return this.fail(nodeId, `${tag} is not a variant of ${typedef.name}`);
    return payload === undefined ? `{ tag: ${JSON.stringify(tag)} }` : `{ tag: ${JSON.stringify(tag)}, value: ${payload} }`;
  }

  // ── expressions ──

  ex(node: QNode, ctx: Ctx): string {
    switch (node.kind) {
      case "int": {
        if (typeof node.value !== "number" || !Number.isSafeInteger(node.value)) this.fail(node.id, `the integer ${node.value} is outside JavaScript's safe range`);
        return node.value < 0 ? `(${node.value})` : String(node.value);
      }
      case "bool":
        return node.value ? "true" : "false";
      case "str":
        return JSON.stringify(node.value);
      case "name":
        return this.name(node, ctx);
      case "app":
        return this.app(node, ctx);
      case "let":
        return this.letExpression(node, ctx);
      case "lambda":
        return this.fail(node.id, "a lambda is allowed only as the argument of a set or map operator");
      default:
        return this.fail(node.id, `a ${node.kind} expression is outside the profile`);
    }
  }

  name(node: QNode, ctx: Ctx): string {
    const entry = this.ir.table[String(node.id)];
    if (entry === undefined) return this.fail(node.id, `the name ${node.name} is not resolved`);
    if (entry.kind === "var") {
      if (ctx.state === undefined) this.fail(node.id, `${ctx.where} cannot read the state variable ${node.name}`);
      return `${ctx.state}.${node.name}`;
    }
    const local = ctx.locals.get(entry.id);
    if (local !== undefined) return local;
    const def = this.defsById.get(entry.id);
    if (def !== undefined) return this.defReference(def, ctx, node.id);
    return this.fail(node.id, `the name ${node.name} is out of scope here`);
  }

  lambda(node: QNode, ctx: Ctx, arity: number): { params: string[]; body: (inner: Ctx) => string } {
    if (node.kind !== "lambda") this.fail(node.id, "expected an operator such as x => ... here");
    if ((node.params ?? []).length !== arity) this.fail(node.id, `expected an operator with ${arity} parameter(s)`);
    const params: string[] = [];
    const locals = new Map(ctx.locals);
    for (const param of node.params) {
      const name = this.local(ctx, String(param.name));
      locals.set(Number(param.id), name);
      params.push(name);
    }
    return { params, body: (inner) => this.ex(node.expr, { ...inner, locals }) };
  }

  arrow(node: QNode, ctx: Ctx, arity = 1): string {
    const { params, body } = this.lambda(node, ctx, arity);
    return `(${params.join(", ")}) => ${arrowBody(body(ctx))}`;
  }

  letExpression(node: QNode, ctx: Ctx): string {
    const opdef = node.opdef;
    if (opdef?.qualifier !== "val" && opdef?.qualifier !== "pureval") this.fail(node.id, `a local ${opdef?.qualifier ?? "definition"} is outside the profile; use val`);
    if (opdef.expr?.kind === "lambda") this.fail(node.id, "a local def with parameters is outside the profile");
    if (this.proof) this.fail(node.id, `a val inside an expression is outside the proof subset (proof: true): LemmaScript 0.6.14 has no let expression; move the val to the top of the definition`);
    const value = this.ex(opdef.expr, ctx);
    const name = this.local(ctx, String(opdef.name));
    const type = this.ts(this.info(this.typeOf(opdef.expr) ?? this.typeOf(opdef), opdef.id));
    const locals = new Map(ctx.locals);
    locals.set(Number(opdef.id), name);
    const body = this.ex(node.expr, { ...ctx, locals });
    return `((${name}: ${type}) => ${arrowBody(body)})(${stripParens(value)})`;
  }

  app(node: QNode, ctx: Ctx): string {
    const entry = this.ir.table[String(node.id)];
    if (entry !== undefined) return this.call(node, entry.id, ctx);
    const args: QNode[] = node.args ?? [];
    const x = (index: number) => this.ex(args[index], ctx);
    const binary = (operator: string) => `(${x(0)} ${operator} ${x(1)})`;
    const op = String(node.opcode);
    switch (op) {
      case "iadd":
        return binary("+");
      case "isub":
        return binary("-");
      case "imul":
        return binary("*");
      case "idiv":
        return `Math.trunc(${x(0)} / ${x(1)})`;
      case "imod":
        return binary("%");
      case "iuminus":
        return `(-${x(0)})`;
      case "ipow":
        if (this.proof) this.fail(node.id, `^ is outside the proof subset (proof: true): LemmaScript 0.6.14 has no lowering for **; ${PROOF_HINT}`);
        return binary("**");
      case "ilt":
        return binary("<");
      case "ilte":
        return binary("<=");
      case "igt":
        return binary(">");
      case "igte":
        return binary(">=");
      case "eq":
      case "neq": {
        // Against a constructor without payload, compare the tag: x.tag === "Closed".
        for (const [side, other] of [[0, 1], [1, 0]] as const) {
          const tag = this.unitVariantTag(args[side]);
          if (tag !== undefined) return `(${x(other)}.tag ${op === "eq" ? "===" : "!=="} ${JSON.stringify(tag)})`;
        }
        const info = this.info(this.typeOf(args[0]) ?? this.typeOf(args[1]), node.id);
        const equal = this.equal(info, x(0), x(1), node.id);
        return op === "eq" ? equal : `(!${equal})`;
      }
      case "and":
        return args.length === 0 ? "true" : `(${args.map((_, index) => x(index)).join(" && ")})`;
      case "or":
        return args.length === 0 ? "false" : `(${args.map((_, index) => x(index)).join(" || ")})`;
      case "not":
        return `(!${x(0)})`;
      case "implies":
        return `(!${x(0)} || ${x(1)})`;
      case "iff":
        return binary("===");
      case "ite":
        return `(${x(0)} ? ${x(1)} : ${x(2)})`;
      case "Rec": {
        const fields: string[] = [];
        for (let index = 0; index < args.length; index += 2) fields.push(`${args[index].value}: ${stripParens(x(index + 1))}`);
        return `{ ${fields.join(", ")} }`;
      }
      case "field":
        return `${x(0)}.${args[1].value}`;
      case "with": {
        const fields: string[] = [];
        let base: QNode = node;
        while (base.kind === "app" && base.opcode === "with" && this.ir.table[String(base.id)] === undefined) {
          fields.unshift(`${base.args[1].value}: ${stripParens(this.ex(base.args[2], ctx))}`);
          base = base.args[0];
        }
        return `{ ...${this.ex(base, ctx)}, ${fields.join(", ")} }`;
      }
      case "Tup":
        if (args.length === 0) this.fail(node.id, "the unit value () is allowed only as a variant payload");
        return `[${args.map((_, index) => stripParens(x(index))).join(", ")}]`;
      case "item": {
        const index = args[1];
        if (index?.kind !== "int") this.fail(node.id, "a tuple item needs a literal index such as t._1");
        return `${x(0)}[${Number(index.value) - 1}]`;
      }
      case "variant": {
        const info = this.info(this.typeOf(node), node.id);
        if (info.kind !== "enum" && info.kind !== "union") this.fail(node.id, "a variant outside a declared sum type is outside the profile");
        const tag = String(args[0].value);
        const payload = args[1]?.kind === "app" && args[1].opcode === "Tup" && (args[1].args ?? []).length === 0 ? undefined : x(1);
        return this.variantValue(this.typedefs.get(info.alias)!, tag, payload, node.id);
      }
      case "matchVariant":
        return this.match(node, ctx);
      case "Set": {
        const info = this.info(this.typeOf(node), node.id);
        const elem = info.kind === "set" ? this.ts(info.elem) : "never";
        return args.length === 0 ? `new Set<${elem}>()` : `new Set<${elem}>([${args.map((_, index) => stripParens(x(index))).join(", ")}])`;
      }
      case "Map": {
        const info = this.info(this.typeOf(node), node.id);
        const types = info.kind === "map" ? `${this.ts(info.key)}, ${this.ts(info.value)}` : "never, never";
        const pairs = args.map((pair) => {
          if (pair.kind !== "app" || pair.opcode !== "Tup" || pair.args.length !== 2) this.fail(pair.id, "a Map entry is written key -> value");
          return `[${stripParens(this.ex(pair.args[0], ctx))}, ${stripParens(this.ex(pair.args[1], ctx))}]`;
        });
        return pairs.length === 0 ? `new Map<${types}>()` : `new Map<${types}>([${pairs.join(", ")}])`;
      }
      case "contains":
      case "in": {
        const [set, element] = op === "contains" ? [args[0], args[1]] : [args[1], args[0]];
        return this.membership(set, element, ctx);
      }
      case "size": {
        const target = args[0];
        if (target.kind === "app" && target.opcode === "keys" && this.ir.table[String(target.id)] === undefined) return `${this.ex(target.args[0], ctx)}.size`;
        return `${x(0)}.size`;
      }
      case "union":
        return `${this.helper("setUnion", HELPERS.setUnion, node.id, "Set union")}(${x(0)}, ${x(1)})`;
      case "intersect":
        return `${this.helper("setIntersect", HELPERS.setIntersect, node.id, "Set intersect")}(${x(0)}, ${x(1)})`;
      case "exclude":
        return `${this.helper("setExclude", HELPERS.setExclude, node.id, "Set exclude")}(${x(0)}, ${x(1)})`;
      case "subseteq":
        return `${this.helper("setSubset", HELPERS.setSubset, node.id, "Set subseteq")}(${x(0)}, ${x(1)})`;
      case "map":
        return `${this.helper("setMap", HELPERS.setMap, node.id, "Set map")}(${x(0)}, ${this.arrow(args[1], ctx)})`;
      case "filter":
        return `${this.helper("setFilter", HELPERS.setFilter, node.id, "Set filter")}(${x(0)}, ${this.arrow(args[1], ctx)})`;
      case "exists":
        return `${this.helper("setSome", HELPERS.setSome, node.id, "Set exists")}(${x(0)}, ${this.arrow(args[1], ctx)})`;
      case "forall":
        return `${this.helper("setEvery", HELPERS.setEvery, node.id, "Set forall")}(${x(0)}, ${this.arrow(args[1], ctx)})`;
      case "to":
        return `${this.helper("setRange", HELPERS.setRange, node.id, "A range a.to(b) outside contains")}(${x(0)}, ${x(1)})`;
      case "keys":
        return `${this.helper("mapKeys", HELPERS.mapKeys, node.id, "Map keys outside contains and size")}(${x(0)})`;
      case "mapBy":
        return `${this.helper("mapBy", HELPERS.mapBy, node.id, "Map construction with mapBy")}(${x(0)}, ${this.arrow(args[1], ctx)})`;
      case "get":
        return `${x(0)}.get(${stripParens(x(1))})!`;
      case "put":
      case "set":
        return `new Map(${stripParens(x(0))}).set(${stripParens(x(1))}, ${stripParens(x(2))})`;
      case "setBy":
        return `${this.helper("mapSetBy", HELPERS.mapSetBy, node.id, "Map setBy")}(${x(0)}, ${stripParens(x(1))}, ${this.arrow(args[2], ctx)})`;
      case "assign":
        return this.fail(node.id, "an assignment belongs directly in all { } of an action");
      case "actionAll":
      case "actionAny":
        return this.fail(node.id, `${op === "actionAll" ? "all" : "any"} { } is allowed only as the body of an action`);
      case "oneOf":
        return this.fail(node.id, "oneOf is allowed only in the step action's nondet bindings");
      default:
        return this.fail(node.id, `${op} is outside the machine profile`);
    }
  }

  membership(set: QNode, element: QNode, ctx: Ctx): string {
    if (set.kind === "app" && this.ir.table[String(set.id)] === undefined) {
      if (set.opcode === "keys") return `${this.ex(set.args[0], ctx)}.has(${stripParens(this.ex(element, ctx))})`;
      if (set.opcode === "to") {
        const value = this.ex(element, ctx);
        return `(${this.ex(set.args[0], ctx)} <= ${value} && ${value} <= ${this.ex(set.args[1], ctx)})`;
      }
    }
    return `${this.ex(set, ctx)}.has(${stripParens(this.ex(element, ctx))})`;
  }

  call(node: QNode, defId: number, ctx: Ctx): string {
    const def = this.defsById.get(defId);
    if (def === undefined) return this.fail(node.id, `${node.opcode} is not a definition of this module`);
    const args: QNode[] = node.args ?? [];
    const constructor = this.constructorOf(def);
    if (constructor !== undefined) {
      if (!constructor.payload) this.fail(node.id, `the constructor ${def.name} takes no payload`);
      return this.variantValue(constructor.typedef, def.name, stripParens(this.ex(args[0], ctx)), node.id);
    }
    const qualifier = def.qualifier ?? "";
    if (qualifier === "action") this.fail(node.id, `the action ${def.name} can be called only from step`);
    if (qualifier === "temporal" || qualifier === "run") this.fail(node.id, `${qualifier} ${def.name} cannot be called here`);
    this.reference(def.name);
    const values = args.map((arg) => {
      if (arg.kind === "lambda") this.fail(arg.id, `passing an operator to ${def.name} is outside the profile`);
      return stripParens(this.ex(arg, ctx));
    });
    if (this.view.traits.get(def.name)?.readsState) {
      if (ctx.state === undefined) this.fail(node.id, `${def.name} reads state, which ${ctx.where} cannot`);
      values.unshift(ctx.state);
    }
    return `${tsName(def.name)}(${values.join(", ")})`;
  }

  match(node: QNode, ctx: Ctx): string {
    const args: QNode[] = node.args ?? [];
    const scrutineeNode = args[0];
    const info = this.info(this.typeOf(scrutineeNode), node.id);
    if (info.kind !== "enum" && info.kind !== "union") return this.fail(node.id, "match needs a value of a declared sum type");
    const arms: Array<{ tag: string; lambda: QNode }> = [];
    let fallback: QNode | undefined;
    for (let index = 1; index < args.length; index += 2) {
      const tag = String(args[index].value);
      if (tag === "_") fallback = args[index + 1];
      else arms.push({ tag, lambda: args[index + 1] });
    }
    const tags = info.kind === "enum" ? info.tags : info.variants.map((variant) => variant.tag);
    const scrutinee = this.ex(scrutineeNode, ctx);
    const build = (subject: string, inner: Ctx): string => {
      const arm = (lambda: QNode, tag: string | undefined): string => {
        if (lambda.kind !== "lambda" || (lambda.params ?? []).length !== 1) this.fail(lambda.id, "a match arm binds one name");
        const param = lambda.params[0];
        const locals = new Map(inner.locals);
        const payload = tag === undefined || info.kind === "enum" ? undefined : info.variants.find((variant) => variant.tag === tag)?.payload;
        if (payload !== undefined && param.name !== "_") locals.set(Number(param.id), `${subject}.value`);
        return this.ex(lambda.expr, { ...inner, locals });
      };
      const test = (tag: string) => (info.kind === "enum" ? `${subject} === ${JSON.stringify(tag)}` : `${subject}.tag === ${JSON.stringify(tag)}`);
      const covered = new Set(arms.map((item) => item.tag));
      const missing = tags.filter((tag) => !covered.has(tag));
      if (fallback === undefined && missing.length > 0) this.fail(node.id, `match does not cover ${missing.join(", ")}`);
      let out = fallback === undefined ? arm(arms[arms.length - 1].lambda, arms[arms.length - 1].tag) : arm(fallback, undefined);
      const tested = fallback === undefined ? arms.slice(0, -1) : arms;
      for (let index = tested.length - 1; index >= 0; index -= 1) out = `(${test(tested[index].tag)} ? ${arm(tested[index].lambda, tested[index].tag)} : ${out})`;
      return out;
    };
    const path = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/u.test(scrutinee);
    if (path || info.kind === "enum") return build(scrutinee, ctx);
    if (this.proof) this.fail(node.id, `match on a computed value is outside the proof subset (proof: true): LemmaScript narrows only names and fields; bind the value with a val at the top of the definition first`);
    const subject = this.local(ctx, "subject");
    return `((${subject}: ${this.ts(info)}) => ${arrowBody(build(subject, ctx))})(${stripParens(scrutinee)})`;
  }

  // ── statement-level bodies ──

  /** `val` bindings at the top of a body become const lines; the rest is the expression. */
  body(node: QNode, ctx: Ctx, lines: string[]): QNode {
    let current = node;
    while (current.kind === "let" && (current.opdef?.qualifier === "val" || current.opdef?.qualifier === "pureval") && current.opdef?.expr?.kind !== "lambda") {
      const opdef = current.opdef;
      const value = this.ex(opdef.expr, ctx);
      const name = this.local(ctx, String(opdef.name));
      ctx.locals.set(Number(opdef.id), name);
      lines.push(`const ${name}: ${this.ts(this.info(this.typeOf(opdef.expr) ?? this.typeOf(opdef), opdef.id))} = ${stripParens(value)};`);
      current = current.expr;
    }
    return current;
  }

  // ── definitions ──

  emitDefinition(def: ModelDef): void {
    if (this.emitted.has(def.name)) return;
    const deps = new Set<string>();
    const previous = this.currentDeps;
    this.currentDeps = deps;
    try {
      const code = this.definitionCode(def);
      this.emitted.set(def.name, { name: def.name, code });
      this.dependencies.set(def.name, deps);
    } finally {
      this.currentDeps = previous;
    }
  }

  definitionCode(def: ModelDef): string {
    if (GENERATED_NAMES.has(def.name)) this.fail(def.id, `rename ${def.name}: the generated core defines ${def.name}`);
    const name = tsName(def.name);
    const readsState = this.view.traits.get(def.name)?.readsState ?? false;
    const lambda = def.node.expr?.kind === "lambda" ? def.node.expr : undefined;
    const ctx: Ctx = { state: readsState ? "state" : undefined, locals: new Map(), used: new Set(readsState ? ["state"] : []), where: `the pure definition ${def.name}` };
    const verify = this.proof ? "  //@ verify\n" : "";
    if (this.isPureConstant(def)) {
      const type = this.ts(this.info(this.typeOf(def.node.expr) ?? def.type, def.id));
      return `export const ${name}: ${type} = ${stripParens(this.ex(def.node.expr, ctx))};`;
    }
    const params: string[] = readsState ? ["state: State"] : [];
    for (const param of lambda?.params ?? []) {
      const local = this.local(ctx, String(param.name));
      ctx.locals.set(Number(param.id), local);
      params.push(`${local}: ${this.ts(this.info(this.ir.types[String(param.id)], param.id))}`);
    }
    const resultInfo = this.info(def.type?.kind === "oper" ? def.type.res : this.typeOf(lambda?.expr ?? def.node.expr) ?? def.type, def.id);
    const lines: string[] = [];
    const expr = this.body(lambda?.expr ?? def.node.expr, ctx, lines);
    lines.push(`return ${stripParens(this.ex(expr, ctx))};`);
    const contract = this.proof && this.lawNames.has(def.name) ? "  //@ ensures \\result\n" : "";
    const doc = typeof def.node.doc === "string" && def.node.doc.trim() !== "" ? `/** ${def.node.doc.trim().replace(/\*\//gu, "*\\/").replace(/\s*\n\s*/gu, " ")} */\n` : "";
    return `${doc}export function ${name}(${params.join(", ")}): ${this.ts(resultInfo)} {\n${verify}${contract}${lines.map((line) => `  ${line}`).join("\n")}\n}`;
  }
}

/** An arrow function body: an object literal needs parentheses there. */
function arrowBody(code: string): string {
  const body = stripParens(code);
  return body.startsWith("{") ? `(${body})` : body;
}

/** Remove one pair of parentheses around a whole expression, when they match each other. */
function stripParens(code: string): string {
  if (!code.startsWith("(") || !code.endsWith(")")) return code;
  let depth = 0;
  for (let index = 0; index < code.length; index += 1) {
    const char = code[index];
    if (char === "\"") {
      index += 1;
      while (index < code.length && code[index] !== "\"") index += code[index] === "\\" ? 2 : 1;
      continue;
    }
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0 && index < code.length - 1) return code;
    }
  }
  return code.slice(1, -1);
}

const HELPERS = {
  setUnion: `function setUnion<T>(a: Set<T>, b: Set<T>): Set<T> {\n  const out = new Set<T>(a);\n  for (const x of b) out.add(x);\n  return out;\n}`,
  setIntersect: `function setIntersect<T>(a: Set<T>, b: Set<T>): Set<T> {\n  const out = new Set<T>();\n  for (const x of a) if (b.has(x)) out.add(x);\n  return out;\n}`,
  setExclude: `function setExclude<T>(a: Set<T>, b: Set<T>): Set<T> {\n  const out = new Set<T>();\n  for (const x of a) if (!b.has(x)) out.add(x);\n  return out;\n}`,
  setSubset: `function setSubset<T>(a: Set<T>, b: Set<T>): boolean {\n  for (const x of a) if (!b.has(x)) return false;\n  return true;\n}`,
  setMap: `function setMap<T, U>(a: Set<T>, f: (x: T) => U): Set<U> {\n  const out = new Set<U>();\n  for (const x of a) out.add(f(x));\n  return out;\n}`,
  setFilter: `function setFilter<T>(a: Set<T>, f: (x: T) => boolean): Set<T> {\n  const out = new Set<T>();\n  for (const x of a) if (f(x)) out.add(x);\n  return out;\n}`,
  setSome: `function setSome<T>(a: Set<T>, f: (x: T) => boolean): boolean {\n  for (const x of a) if (f(x)) return true;\n  return false;\n}`,
  setEvery: `function setEvery<T>(a: Set<T>, f: (x: T) => boolean): boolean {\n  for (const x of a) if (!f(x)) return false;\n  return true;\n}`,
  setRange: `function setRange(low: number, high: number): Set<number> {\n  const out = new Set<number>();\n  for (let x = low; x <= high; x += 1) out.add(x);\n  return out;\n}`,
  setEqual: `function setEqual<T>(a: Set<T>, b: Set<T>): boolean {\n  return a.size === b.size && setSubset(a, b);\n}`,
  mapKeys: `function mapKeys<K, V>(m: Map<K, V>): Set<K> {\n  return new Set<K>(m.keys());\n}`,
  mapBy: `function mapBy<K, V>(keys: Set<K>, f: (key: K) => V): Map<K, V> {\n  const out = new Map<K, V>();\n  for (const key of keys) out.set(key, f(key));\n  return out;\n}`,
  mapSetBy: `function mapSetBy<K, V>(m: Map<K, V>, key: K, f: (value: V) => V): Map<K, V> {\n  return new Map<K, V>(m).set(key, f(m.get(key)!));\n}`,
  mapEqual: `function mapEqual<K, V>(a: Map<K, V>, b: Map<K, V>, equal: (x: V, y: V) => boolean): boolean {\n  if (a.size !== b.size) return false;\n  for (const [key, value] of a) if (!b.has(key) || !equal(value, b.get(key)!)) return false;\n  return true;\n}`,
} as const;

// ── reading the machine ─────────────────────────────────────────────────────────────

const OUTSIDE_DECLARATION: Record<string, string> = {
  const: "const declarations need an instance, which is outside the profile; use pure val",
  assume: "assume is outside the profile",
  import: "imports are outside the profile: the model must be one module",
  export: "exports are outside the profile: the model must be one module",
  instance: "instances are outside the profile: the model must be one module",
};

function actionBody(def: ModelDef): QNode {
  return def.node.expr?.kind === "lambda" ? def.node.expr.expr : def.node.expr;
}

type Items = { assignments: Map<string, { node: QNode }>; lines: string[] };

function readMachine(builder: Builder, spec: SpecDocument): Machine | undefined {
  const { view, ir } = builder;
  const module = view.ir.modules.find((candidate) => candidate.name === view.module.name)!;
  if (ir.modules.length !== 1) builder.errors.push({ message: `the model has ${ir.modules.length} modules; the profile takes one`, ...(locOf(ir, ir.modules[1]?.id) ? { at: formatLoc(locOf(ir, ir.modules[1]?.id)) } : {}) });
  for (const declaration of module.declarations ?? []) {
    const why = OUTSIDE_DECLARATION[String(declaration.kind)];
    if (why !== undefined) builder.errors.push({ message: `${declaration.kind} ${declaration.name ?? declaration.protoName ?? ""}: ${why}`.replace(/ +:/u, ":"), ...(locOf(ir, declaration.id) ? { at: formatLoc(locOf(ir, declaration.id)) } : {}) });
  }
  builder.declareTypedefs();
  const vars: Array<{ name: string; type: TypeInfo }> = [];
  for (const def of view.defs.filter((candidate) => candidate.kind === "var")) {
    try {
      vars.push({ name: def.name, type: builder.info(def.node.typeAnnotation ?? def.type, def.id) });
    } catch (error) {
      builder.record(error, def.id);
    }
  }
  if (vars.length === 0) builder.errors.push({ message: "the model declares no var; the profile needs state" });

  const rules = (kind: string) => spec.rules.filter((rule) => rule.kind === kind).map((rule) => rule.name);
  const ordered = (names: Set<string>) => view.defs.filter((def) => names.has(def.name)).map((def) => def.name);
  const invariants = ordered(new Set([...rules("always"), ...view.defs.filter((def) => def.qualifier === "invariant").map((def) => def.name)]));
  const witnesses = ordered(new Set([...rules("sometimes"), ...view.defs.filter((def) => def.qualifier === "observation").map((def) => def.name)]));
  const laws = ordered(new Set(rules("law")));
  for (const law of laws) builder.lawNames.add(law);

  const init = builder.defsByName.get("init");
  const stepDef = builder.defsByName.get("step");
  if (init?.qualifier !== "action") builder.errors.push({ message: "the model has no action init" });
  if (stepDef?.qualifier !== "action") builder.errors.push({ message: "the model has no action step" });

  // step: any { E1, nondet x = S.oneOf() E2(x), ... }
  const calls: Array<{ def: ModelDef; picks: string[]; nodeId: number }> = [];
  if (stepDef?.qualifier === "action") {
    const visit = (node: QNode, nondets: Map<number, string>): void => {
      if (node.kind === "app" && node.opcode === "actionAny" && ir.table[String(node.id)] === undefined) {
        for (const arg of node.args ?? []) visit(arg, nondets);
        return;
      }
      if (node.kind === "let" && node.opdef?.qualifier === "nondet") {
        const value = node.opdef.expr;
        if (value?.kind !== "app" || value.opcode !== "oneOf") builder.fail(node.opdef.id, "a nondet binding in step is written nondet x = S.oneOf()");
        const next = new Map(nondets);
        next.set(Number(node.opdef.id), String(node.opdef.name));
        visit(node.expr, next);
        return;
      }
      const entry = node.kind === "name" || node.kind === "app" ? ir.table[String(node.id)] : undefined;
      const def = entry ? builder.defsById.get(entry.id) : undefined;
      if (def?.qualifier === "action") {
        const picks = (node.kind === "app" ? node.args ?? [] : []).map((arg: QNode) => {
          const argEntry = arg.kind === "name" ? ir.table[String(arg.id)] : undefined;
          const pick = argEntry ? nondets.get(argEntry.id) : undefined;
          if (pick === undefined) builder.fail(arg.id, `step passes ${def.name} a value that is not a nondet binding; the profile passes events only nondet values`);
          return pick;
        });
        calls.push({ def, picks, nodeId: node.id });
        return;
      }
      builder.fail(node.id, "step is any { ... } of event actions, with nondet bindings; this part is outside the profile");
    };
    try {
      visit(actionBody(stepDef), new Map());
    } catch (error) {
      builder.record(error, stepDef.id);
    }
  }
  const events: EventInfo[] = [];
  const seen = new Set<string>();
  for (const call of calls) {
    if (seen.has(call.def.name)) {
      builder.errors.push({ message: `step calls ${call.def.name} more than once; the profile maps each event to one call, so traces can name its parameters`, ...(locOf(ir, call.nodeId) ? { at: formatLoc(locOf(ir, call.nodeId)) } : {}) });
      continue;
    }
    seen.add(call.def.name);
    try {
      if (GENERATED_NAMES.has(call.def.name)) builder.fail(call.def.id, `rename the action ${call.def.name}: the generated core defines ${call.def.name}`);
      const lambda = call.def.node.expr?.kind === "lambda" ? call.def.node.expr : undefined;
      const params: Param[] = (lambda?.params ?? []).map((param: any) => {
        if (param.name === "type") builder.fail(param.id, `the parameter type of ${call.def.name} clashes with the Event field type; rename it`);
        return { id: Number(param.id), name: String(param.name), ts: tsName(String(param.name)), type: builder.info(ir.types[String(param.id)], param.id) };
      });
      if (params.length !== call.picks.length) builder.fail(call.nodeId, `step passes ${call.picks.length} values to ${call.def.name}, which takes ${params.length}`);
      events.push({ name: call.def.name, ts: tsName(call.def.name), def: call.def, params, picks: call.picks });
    } catch (error) {
      builder.record(error, call.def.id);
    }
  }
  if (stepDef?.qualifier === "action" && events.length === 0 && builder.errors.length === 0) builder.errors.push({ message: "step calls no event action" });

  const varNames = vars.map((item) => item.name);
  const readItems = (node: QNode, ctx: Ctx, items: Items, allowGuards: boolean): void => {
    if (node.kind === "app" && node.opcode === "actionAll" && ir.table[String(node.id)] === undefined) {
      for (const arg of node.args ?? []) readItems(arg, ctx, items, allowGuards);
      return;
    }
    if (node.kind === "let" && (node.opdef?.qualifier === "val" || node.opdef?.qualifier === "pureval")) {
      const rest = builder.body(node, ctx, items.lines);
      readItems(rest, ctx, items, allowGuards);
      return;
    }
    if (node.kind === "app" && node.opcode === "assign" && ir.table[String(node.id)] === undefined) {
      const target = node.args?.[0];
      const name = String(target?.name ?? "");
      if (target?.kind !== "name" || !builder.varNames.has(name)) builder.fail(node.id, "an assignment target must be a state variable");
      if (items.assignments.has(name)) builder.fail(node.id, `${name} is assigned twice`);
      items.assignments.set(name, { node: node.args[1] });
      // Translate now, in order, so a let above it is in scope.
      items.lines.push(`\u0000assign:${name}:${stripParens(builder.ex(node.args[1], ctx))}`);
      return;
    }
    let containsAssign = false;
    walkExpr(node, (inner) => {
      if (inner.kind === "app" && ["assign", "actionAll", "actionAny"].includes(inner.opcode)) containsAssign = true;
    });
    if (containsAssign) builder.fail(node.id, "an assignment must be a direct item of all { }; one inside or, if, implies or any is outside the profile");
    if (!allowGuards) builder.fail(node.id, "init only assigns; a condition in init is outside the profile");
    items.lines.push(`if (!${parenthesize(builder.ex(node, ctx))}) return undefined;`);
  };
  const finishItems = (items: Items, owner: string, ownerId: number): string[] => {
    const missing = varNames.filter((name) => !items.assignments.has(name));
    if (missing.length > 0) builder.fail(ownerId, `${owner} does not assign ${missing.join(", ")}`);
    const assigned = new Map<string, string>();
    const lines: string[] = [];
    for (const line of items.lines) {
      if (line.startsWith("\u0000assign:")) {
        const [, name, ...rest] = line.split(":");
        assigned.set(name, rest.join(":"));
      } else lines.push(line);
    }
    lines.push(`return { ${varNames.map((name) => `${name}: ${assigned.get(name)}`).join(", ")} };`);
    return lines;
  };

  let initialCode = "";
  if (init?.qualifier === "action") {
    try {
      if (init.node.expr?.kind === "lambda") builder.fail(init.id, "init takes no parameters in the profile");
      const ctx: Ctx = { state: undefined, locals: new Map(), used: new Set(), where: "init" };
      const items: Items = { assignments: new Map(), lines: [] };
      readItems(actionBody(init), ctx, items, false);
      const lines = finishItems(items, "init", init.id);
      initialCode = lines.length === 1
        ? `export const initial: State = ${lines[0].slice("return ".length, -1)};`
        : `export const initial: State = ((): State => {\n${lines.map((line) => `  ${line}`).join("\n")}\n})();`;
      if (lines.length > 1 && builder.proof) builder.fail(init.id, "a val in init is outside the proof subset (proof: true); write the initial values directly");
    } catch (error) {
      builder.record(error, init.id);
    }
  }

  const invariantCalls = (subject: string) => invariants.map((name) => `${tsName(name)}(${subject})`);
  const contract = (requiresSubject: string): string[] => {
    if (!builder.proof) return [];
    const lines = ["//@ verify"];
    for (const call of invariantCalls(requiresSubject)) lines.push(`//@ requires ${call}`);
    if (invariants.length > 0) lines.push(`//@ ensures \\result === undefined || ${invariants.length === 1 ? invariantCalls("\\result")[0] : `(${invariantCalls("\\result").join(" && ")})`}`);
    return lines;
  };
  const eventFunctions: Emitted[] = [];
  for (const event of events) {
    try {
      const ctx: Ctx = { state: "state", locals: new Map(), used: new Set(["state"]), where: `the action ${event.name}` };
      const params = event.params.map((param) => {
        const local = builder.local(ctx, param.name);
        ctx.locals.set(param.id, local);
        return `${local}: ${builder.ts(param.type)}`;
      });
      const items: Items = { assignments: new Map(), lines: [] };
      readItems(actionBody(event.def), ctx, items, true);
      const lines = [...contract("state"), ...finishItems(items, `the action ${event.name}`, event.def.id)];
      const doc = typeof event.def.node.doc === "string" && event.def.node.doc.trim() !== "" ? `/** ${event.def.node.doc.trim().replace(/\s*\n\s*/gu, " ")} */\n` : "";
      eventFunctions.push({ name: event.name, code: `${doc}export function ${event.ts}(${["state: State", ...params].join(", ")}): State | undefined {\n${lines.map((line) => `  ${line}`).join("\n")}\n}` });
    } catch (error) {
      builder.record(error, event.def.id);
    }
  }
  for (const name of [...invariants, ...witnesses, ...laws]) builder.reference(name);

  // Translate every needed definition, following references until nothing new appears.
  const done = new Set<string>();
  let progress = true;
  while (progress) {
    progress = false;
    for (const name of [...builder.needed]) {
      if (done.has(name)) continue;
      done.add(name);
      progress = true;
      const def = builder.defsByName.get(name);
      if (def === undefined || def.kind !== "def") continue;
      try {
        builder.emitDefinition(def);
      } catch (error) {
        builder.record(error, def.id);
      }
    }
  }
  for (const name of [...invariants, ...witnesses]) {
    const def = builder.defsByName.get(name);
    if (def !== undefined && !(builder.view.traits.get(name)?.readsState)) builder.errors.push({ message: `${name} reads no state, so it cannot be an invariant or a witness`, ...(def.loc ? { at: formatLoc(def.loc) } : {}) });
  }
  if (builder.errors.length > 0) return undefined;

  // Dependency order: each definition after the ones it uses, in source order otherwise.
  const order: Emitted[] = [];
  const placed = new Set<string>();
  const place = (name: string) => {
    if (placed.has(name) || !builder.emitted.has(name)) return;
    placed.add(name);
    for (const dep of [...(builder.dependencies.get(name) ?? [])].sort((a, b) => sourceIndex(builder, a) - sourceIndex(builder, b))) place(dep);
    order.push(builder.emitted.get(name)!);
  };
  for (const def of view.defs) place(def.name);
  const helpers = [...builder.helperCode.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([name, code]) => ({ name, code }));
  return {
    id: spec.id,
    pascal: pascalCase(spec.id),
    spec,
    ir,
    view,
    proof: builder.proof,
    typedefs: [...builder.typedefs.values()],
    vars,
    events,
    invariants,
    witnesses,
    laws,
    definitions: order,
    initial: initialCode,
    eventFunctions,
    helpers,
  };
}

function sourceIndex(builder: Builder, name: string): number {
  const def = builder.defsByName.get(name);
  return def === undefined ? Number.MAX_SAFE_INTEGER : builder.view.defs.indexOf(def);
}

function parenthesize(code: string): string {
  return code.startsWith("(") && stripParens(code) !== code ? code : `(${code})`;
}

// ── outputs ─────────────────────────────────────────────────────────────────────────

export type GenSources = { readonly spec: { readonly path: string; readonly sha256: string }; readonly model: { readonly path: string; readonly sha256: string } };

export const HEADER_PREFIX = "// Generated by agentctl spec gen ";

function header(sources: GenSources, extra: string[] = []): string {
  return [
    `${HEADER_PREFIX}${SPEC_GEN_VERSION} (CI-Agent-Sync): ${GENERATED_MARK}.`,
    "// Sources:",
    `//   ${sources.spec.path} sha256 ${sources.spec.sha256}`,
    `//   ${sources.model.path} sha256 ${sources.model.sha256}`,
    ...extra.map((line) => `// ${line}`),
    "",
  ].join("\n");
}

function coreFile(machine: Machine, builder: Builder, sources: GenSources): string {
  const out: string[] = [header(sources, [
    "The core: State, Event, initial, one function per event (undefined when a guard fails),",
    "step, invariants and witnesses. It imports nothing and stays in LemmaScript's subset.",
    ...(machine.proof ? ["proof: true: agentctl spec proof checks the //@ contracts with lsc check."] : []),
  ])];
  for (const typedef of machine.typedefs) out.push(builder.typedefCode(typedef), "");
  out.push(`export type State = { ${machine.vars.map((item) => `${item.name}: ${builder.ts(item.type)}`).join("; ")} };`, "");
  const variants = machine.events.map((event) => `{ type: ${JSON.stringify(event.name)}${event.params.map((param) => `; ${param.name}: ${builder.ts(param.type)}`).join("")} }`);
  out.push(`export type Event =\n${variants.map((variant) => `  | ${variant}`).join("\n")};`, "");
  for (const definition of machine.definitions) out.push(definition.code, "");
  out.push(machine.initial, "");
  for (const event of machine.eventFunctions) out.push(event.code, "");
  const stepLines: string[] = [];
  if (machine.proof) {
    stepLines.push("//@ verify");
    for (const name of machine.invariants) stepLines.push(`//@ requires ${tsName(name)}(state)`);
    if (machine.invariants.length > 0) {
      const calls = machine.invariants.map((name) => `${tsName(name)}(\\result)`);
      stepLines.push(`//@ ensures \\result === undefined || ${calls.length === 1 ? calls[0] : `(${calls.join(" && ")})`}`);
    }
  }
  stepLines.push("switch (event.type) {");
  for (const event of machine.events) {
    stepLines.push(`  case ${JSON.stringify(event.name)}:`, `    return ${event.ts}(${["state", ...event.params.map((param) => `event.${param.name}`)].join(", ")});`);
  }
  stepLines.push("}");
  out.push(`/** Apply one event; undefined when its guards refuse it in this state. */\nexport function step(state: State, event: Event): State | undefined {\n${stepLines.map((line) => `  ${line}`).join("\n")}\n}`, "");
  if (machine.proof && machine.invariants.length > 0) {
    out.push(`/** The base case of the invariants: the initial state satisfies them. */\nexport function initialHolds(): boolean {\n  //@ verify\n  //@ ensures \\result\n  return ${machine.invariants.map((name) => `${tsName(name)}(initial)`).join(" && ")};\n}`, "");
  }
  const record = (name: string, names: ReadonlyArray<string>, doc: string) => {
    const skip = machine.proof ? "//@ skip\n" : "";
    return `/** ${doc} */\n${skip}export const ${name}: { readonly [name: string]: (state: State) => boolean } = {${names.length === 0 ? "" : ` ${names.map(tsName).join(", ")} `}};`;
  };
  out.push(record("invariants", machine.invariants, "Properties every reachable state satisfies (always rules and invariant definitions)."), "");
  out.push(record("witnesses", machine.witnesses, "Properties some run reaches (sometimes rules and observation definitions)."), "");
  for (const helper of machine.helpers) out.push(helper.code, "");
  return `${out.join("\n").replace(/\n{3,}/gu, "\n\n").trimEnd()}\n`;
}

function effectFile(machine: Machine, sources: GenSources): string {
  const name = machine.pascal;
  return `${header(sources, ["An Effect 4 adapter: a service over a Ref of State. Imports use effect 4.1.6 subpaths."])}
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { initial, step, type Event, type State } from "./${machine.id}.ts";

/** An event the model's guards refuse in the current state. */
export class Rejected extends Data.TaggedError("${name}Rejected")<{ readonly event: Event; readonly state: State }> {}

/** The ${machine.id} machine as an Effect service. */
export class ${name} extends Context.Service<${name}, {
  /** Apply one event atomically: the next state, or Rejected with the state unchanged. */
  readonly dispatch: (event: Event) => Effect.Effect<State, Rejected>;
  readonly get: Effect.Effect<State>;
}>()("spec-gen/${machine.id}/${name}") {}

/** Build the service over a fresh Ref holding \`start\`. */
export const make = (start: State = initial): Effect.Effect<${name}["Service"]> =>
  Effect.map(Ref.make(start), (ref) =>
    ${name}.of({
      dispatch: (event) =>
        Effect.flatMap(
          Ref.modify(ref, (state): [{ readonly next: State | undefined; readonly state: State }, State] => {
            const next = step(state, event);
            return [{ next, state }, next ?? state];
          }),
          (result) => (result.next === undefined ? Effect.fail(new Rejected({ event, state: result.state })) : Effect.succeed(result.next)),
        ),
      get: Ref.get(ref),
    }),
  );

/** A layer that provides the service, starting from \`start\`. */
export const layer = (start: State = initial): Layer.Layer<${name}> => Layer.effect(${name}, make(start));
`;
}

function reactFile(machine: Machine, sources: GenSources): string {
  const name = machine.pascal;
  return `${header(sources, ["A React hook over the core, built on useReducer."])}
import { useReducer } from "react";
import { initial, step, type Event, type State } from "./${machine.id}.ts";

export type ${name}Hook = {
  readonly state: State;
  /** Apply one event; a refused event leaves the state and counts as rejected. */
  readonly dispatch: (event: Event) => void;
  /** How many events the guards refused. */
  readonly rejected: number;
};

type Store = { readonly state: State; readonly rejected: number };

function reduce(store: Store, event: Event): Store {
  const next = step(store.state, event);
  return next === undefined ? { state: store.state, rejected: store.rejected + 1 } : { state: next, rejected: store.rejected };
}

export function use${name}(start: State = initial): ${name}Hook {
  const [store, dispatch] = useReducer(reduce, { state: start, rejected: 0 });
  return { state: store.state, dispatch, rejected: store.rejected };
}
`;
}

class Decoders {
  readonly builder: Builder;
  readonly functions = new Map<string, string>();
  readonly aliases = new Set<string>();
  private names = new Map<string, string>();
  private counter = 0;
  private readonly taken = new Set<string>(REPLAY_NAMES);

  constructor(builder: Builder) {
    this.builder = builder;
  }

  /** The TypeScript that decodes `value` (an ItfValue) at `path` into `info`. */
  call(info: TypeInfo, value: string, path: string): string {
    switch (info.kind) {
      case "int":
        return `decodeInt(${value}, ${path})`;
      case "bool":
        return `decodeBool(${value}, ${path})`;
      case "str":
        return `decodeStr(${value}, ${path})`;
      default:
        return `${this.function(info)}(${value}, ${path})`;
    }
  }

  function(info: TypeInfo): string {
    const key = typeKey(info);
    const known = this.names.get(key);
    if (known) return known;
    this.counter += 1;
    const alias = (info as { alias?: string }).alias;
    // A decoder never takes a name the replay file has, such as decodeStr for a type Str.
    const base = alias !== undefined ? `decode${pascalCase(alias)}` : `decodeValue${this.counter}`;
    let name = base;
    for (let index = 2; this.taken.has(name); index += 1) name = `${base}_${index}`;
    this.taken.add(name);
    this.names.set(key, name);
    collectAliases(info, this.aliases);
    const ts = this.builder.ts(info);
    let body: string;
    switch (info.kind) {
      case "set":
        body = `  if (!(value instanceof Set)) throw new ReplayError(path, "expected a set");\n  return new Set([...value].map((item, index) => ${this.call(info.elem, "item", "`${path}[${index}]`")}));`;
        break;
      case "map":
        body = `  if (!(value instanceof Map)) throw new ReplayError(path, "expected a map");\n  return new Map([...value].map(([key, item], index) => [${this.call(info.key, "key", "`${path}[${index}].key`")}, ${this.call(info.value, "item", "`${path}[${index}].value`")}]));`;
        break;
      case "tuple":
        body = `  if (!Array.isArray(value) || value.length !== ${info.items.length}) throw new ReplayError(path, "expected a tuple of ${info.items.length}");\n  return [${info.items.map((item, index) => this.call(item, `value[${index}]`, `\`\${path}._${index + 1}\``)).join(", ")}];`;
        break;
      case "record":
        body = `  const record = fields(value, path);\n  return { ${info.fields.map((field) => `${field.name}: ${this.call(field.type, `record.${field.name}`, `\`\${path}.${field.name}\``)}`).join(", ")} };`;
        break;
      case "enum":
        body = `  const tag = variantTag(value, path);\n  switch (tag) {\n${info.tags.map((tag) => `    case ${JSON.stringify(tag)}:`).join("\n")}\n      return tag;\n  }\n  throw new ReplayError(path, \`\${tag} is not a variant of ${info.alias}\`);`;
        break;
      case "union":
        body = `  const tag = variantTag(value, path);\n  const payload = (value as { value?: ItfValue }).value;\n  switch (tag) {\n${info.variants.map((variant) => `    case ${JSON.stringify(variant.tag)}:\n      return ${variant.payload === undefined ? `{ tag: ${JSON.stringify(variant.tag)} }` : `{ tag: ${JSON.stringify(variant.tag)}, value: ${this.call(variant.payload, "payload", `\`\${path}.value\``)} }`};`).join("\n")}\n  }\n  throw new ReplayError(path, \`\${tag} is not a variant of ${info.alias}\`);`;
        break;
      default:
        body = `  throw new ReplayError(path, "unsupported");`;
    }
    this.functions.set(name, `function ${name}(value: ItfValue | undefined, path: string): ${ts} {\n${body}\n}`);
    return name;
  }
}

function collectAliases(info: TypeInfo, out: Set<string>): void {
  switch (info.kind) {
    case "set":
      collectAliases(info.elem, out);
      return;
    case "map":
      collectAliases(info.key, out);
      collectAliases(info.value, out);
      return;
    case "tuple":
      for (const item of info.items) collectAliases(item, out);
      return;
    case "record":
      if (info.alias !== undefined) out.add(info.alias);
      for (const field of info.fields) collectAliases(field.type, out);
      return;
    case "enum":
      out.add(info.alias);
      return;
    case "union":
      out.add(info.alias);
      for (const variant of info.variants) if (variant.payload !== undefined) collectAliases(variant.payload, out);
      return;
    default:
      return;
  }
}

function replayFile(machine: Machine, builder: Builder, sources: GenSources): string {
  const decoders = new Decoders(builder);
  const stateFields = machine.vars.map((item) => `${item.name}: ${decoders.call(item.type, `itf[${JSON.stringify(item.name)}]`, JSON.stringify(item.name))}`);
  const eventCases = machine.events.map((event) => {
    const fieldsCode = event.params.map((param, index) => `, ${param.name}: ${decoders.call(param.type, `pick(picks, ${JSON.stringify(event.picks[index])}, index)`, JSON.stringify(`mbt::nondetPicks.${event.picks[index]}`))}`).join("");
    return `    case ${JSON.stringify(event.name)}:\n      return { type: ${JSON.stringify(event.name)}${fieldsCode} };`;
  });
  const typeImports = ["Event", "State", ...machine.typedefs.filter((typedef) => decoders.aliases.has(typedef.name)).map((typedef) => typedef.ts)];
  const body = `${header(sources, [
    "Replays ITF traces from quint run --mbt against the core, or against an implementation adapter.",
    "It imports no test framework, so any runner can call it.",
  ])}
import { itfAction, itfPicks, parseItfTrace, type ItfState, type ItfTrace, type ItfValue } from "./itf.ts";
import { initial, step, ${typeImports.map((name) => `type ${name}`).join(", ")} } from "./${machine.id}.ts";

/** How replay drives an implementation: start it, apply one event, project its state onto State. */
export type Adapter<S> = {
  readonly init: () => S;
  /** The next state, or undefined when the implementation refuses the event. */
  readonly apply: (state: S, event: Event) => S | undefined;
  readonly project: (state: S) => State;
};

export type AsyncAdapter<S> = {
  readonly init: () => S | Promise<S>;
  readonly apply: (state: S, event: Event) => S | undefined | Promise<S | undefined>;
  readonly project: (state: S) => State | Promise<State>;
};

/** The generated core as an adapter. Replaying it checks the generated code against the model. */
export const core: Adapter<State> = { init: () => initial, apply: step, project: (state) => state };

export type ReplayFailure = {
  /** The index of the trace state that did not match, or could not be reached. */
  readonly index: number;
  readonly action: string;
  readonly reason: string;
  readonly event?: Event;
  readonly expected?: State;
  readonly actual?: State;
  /** The first state variable that differs. */
  readonly field?: string;
};

export type ReplayResult = { readonly ok: true; readonly steps: number } | { readonly ok: false; readonly steps: number; readonly failure: ReplayFailure };

class ReplayError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(\`\${path}: \${message}\`);
    this.name = "ReplayError";
    this.path = path;
  }
}

function decodeInt(value: ItfValue | undefined, path: string): number {
  if (typeof value === "bigint") {
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) throw new ReplayError(path, \`\${value} is outside JavaScript's safe integers\`);
    return Number(value);
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  throw new ReplayError(path, "expected an integer");
}

function decodeBool(value: ItfValue | undefined, path: string): boolean {
  if (typeof value !== "boolean") throw new ReplayError(path, "expected a boolean");
  return value;
}

function decodeStr(value: ItfValue | undefined, path: string): string {
  if (typeof value !== "string") throw new ReplayError(path, "expected a string");
  return value;
}

function fields(value: ItfValue | undefined, path: string): { readonly [field: string]: ItfValue } {
  if (typeof value !== "object" || value === null || Array.isArray(value) || value instanceof Set || value instanceof Map) throw new ReplayError(path, "expected a record");
  return value as { readonly [field: string]: ItfValue };
}

function variantTag(value: ItfValue | undefined, path: string): string {
  const tag = fields(value, path).tag;
  if (typeof tag !== "string") throw new ReplayError(path, "expected a variant { tag, value }");
  return tag;
}

function pick(picks: Record<string, ItfValue | undefined>, name: string, index: number): ItfValue {
  const value = picks[name];
  if (value === undefined) throw new ReplayError(\`states[\${index}].mbt::nondetPicks.\${name}\`, "the trace picked no value");
  return value;
}

${[...decoders.functions.values()].join("\n\n")}

/** The model's state in an ITF state, as the core's State. */
export function decodeState(itf: ItfState): State {
  return { ${stateFields.join(", ")} };
}

/** The event an ITF state was reached by, from mbt::actionTaken and mbt::nondetPicks. */
export function decodeEvent(itf: ItfState, index: number): Event {
  const action = itfAction(itf);
  const picks = itfPicks(itf);
  switch (action) {
${eventCases.join("\n")}
  }
  throw new ReplayError(\`states[\${index}].mbt::actionTaken\`, \`\${action ?? "nothing"} is not an event of ${machine.id}\`);
}

/** Structural equality over State values: sets and maps compare by content. */
export function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left instanceof Set && right instanceof Set) return left.size === right.size && [...left].every((item) => right.has(item));
  if (left instanceof Map && right instanceof Map) return left.size === right.size && [...left].every(([key, item]) => right.has(key) && sameValue(item, right.get(key)));
  if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length && left.every((item, index) => sameValue(item, right[index]));
  if (typeof left === "object" && typeof right === "object" && left !== null && right !== null && !Array.isArray(left) && !Array.isArray(right)) {
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every((key) => key in right && sameValue((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
  }
  return false;
}

function firstDifference(expected: State, actual: State): string | undefined {
  return ([${machine.vars.map((item) => JSON.stringify(item.name)).join(", ")}] as const).find((name) => !sameValue(expected[name], actual[name]));
}

function readTrace(input: ItfTrace | string | unknown): ItfTrace | ReplayResult {
  try {
    // A trace parseItfTrace already decoded has meta; raw ITF JSON has #meta.
    const decoded = typeof input === "object" && input !== null && "meta" in input && "states" in input;
    return decoded ? (input as ItfTrace) : parseItfTrace(input);
  } catch (error) {
    return { ok: false, steps: 0, failure: { index: 0, action: "", reason: \`not an ITF trace: \${error instanceof Error ? error.message : String(error)}\` } };
  }
}

function compare(index: number, action: string, expectedState: ItfState, actual: State, event?: Event): ReplayFailure | undefined {
  let expected: State;
  try {
    expected = decodeState(expectedState);
  } catch (error) {
    return { index, action, reason: \`the trace state does not decode: \${error instanceof Error ? error.message : String(error)}\` };
  }
  const field = firstDifference(expected, actual);
  return field === undefined ? undefined : { index, action, reason: \`\${field} differs after \${action}\`, expected, actual, field, ...(event !== undefined ? { event } : {}) };
}

/**
 * Walk an ITF trace: start the implementation, then apply each state's mbt::actionTaken
 * with its mbt::nondetPicks, and compare the projected state after every step. The
 * default implementation is the generated core.
 */
export function replay<S = State>(input: ItfTrace | string | unknown, impl?: Adapter<S>): ReplayResult {
  const adapter = (impl ?? core) as Adapter<S>;
  const trace = readTrace(input);
  if ("ok" in trace) return trace;
  if (trace.states.length === 0) return { ok: false, steps: 0, failure: { index: 0, action: "", reason: "the trace has no states" } };
  let current: S;
  try {
    current = adapter.init();
  } catch (error) {
    return { ok: false, steps: 0, failure: { index: 0, action: "init", reason: \`init threw: \${error instanceof Error ? error.message : String(error)}\` } };
  }
  const first = compare(0, "init", trace.states[0], adapter.project(current));
  if (first !== undefined) return { ok: false, steps: 0, failure: first };
  for (let index = 1; index < trace.states.length; index += 1) {
    const state = trace.states[index];
    const action = itfAction(state) ?? "";
    let event: Event;
    try {
      event = decodeEvent(state, index);
    } catch (error) {
      return { ok: false, steps: index - 1, failure: { index, action, reason: error instanceof Error ? error.message : String(error) } };
    }
    let next: S | undefined;
    try {
      next = adapter.apply(current, event);
    } catch (error) {
      return { ok: false, steps: index - 1, failure: { index, action, event, reason: \`apply threw: \${error instanceof Error ? error.message : String(error)}\` } };
    }
    if (next === undefined) return { ok: false, steps: index - 1, failure: { index, action, event, reason: \`the implementation refused \${action}, which the model took\` } };
    const failure = compare(index, action, state, adapter.project(next), event);
    if (failure !== undefined) return { ok: false, steps: index - 1, failure };
    current = next;
  }
  return { ok: true, steps: trace.states.length - 1 };
}

/** replay for an implementation whose steps are asynchronous, such as one behind a service. */
export async function replayAsync<S>(input: ItfTrace | string | unknown, impl: AsyncAdapter<S>): Promise<ReplayResult> {
  const trace = readTrace(input);
  if ("ok" in trace) return trace;
  if (trace.states.length === 0) return { ok: false, steps: 0, failure: { index: 0, action: "", reason: "the trace has no states" } };
  let current: S;
  try {
    current = await impl.init();
  } catch (error) {
    return { ok: false, steps: 0, failure: { index: 0, action: "init", reason: \`init threw: \${error instanceof Error ? error.message : String(error)}\` } };
  }
  const first = compare(0, "init", trace.states[0], await impl.project(current));
  if (first !== undefined) return { ok: false, steps: 0, failure: first };
  for (let index = 1; index < trace.states.length; index += 1) {
    const state = trace.states[index];
    const action = itfAction(state) ?? "";
    let event: Event;
    try {
      event = decodeEvent(state, index);
    } catch (error) {
      return { ok: false, steps: index - 1, failure: { index, action, reason: error instanceof Error ? error.message : String(error) } };
    }
    let next: S | undefined;
    try {
      next = await impl.apply(current, event);
    } catch (error) {
      return { ok: false, steps: index - 1, failure: { index, action, event, reason: \`apply threw: \${error instanceof Error ? error.message : String(error)}\` } };
    }
    if (next === undefined) return { ok: false, steps: index - 1, failure: { index, action, event, reason: \`the implementation refused \${action}, which the model took\` } };
    const failure = compare(index, action, state, await impl.project(next), event);
    if (failure !== undefined) return { ok: false, steps: index - 1, failure };
    current = next;
  }
  return { ok: true, steps: trace.states.length - 1 };
}
`;
  return body;
}

function vibeFile(machine: Machine, sources: GenSources): string {
  const name = machine.pascal;
  return `${header(sources, [
    "EXPERIMENTAL: VibeLang 0.0.13 (on hold in toolchains.yaml). Generated only with --vibe.",
    "The adapter of the .effect.ts file as a VibeLang service: one atomic Ref.modify per event.",
    "VibeLang 0.0.13 pins effect 4.1.1 exactly; CI-Agent-Sync pins 4.1.6.",
  ])}
import { initial, step, type Event, type State } from "./${machine.id}.ts"

export error ${name}Rejected { event: Event; state: State }

export service ${name}Machine {
  dispatch(event: Event): State!${name}Rejected!
  get(): State!!
}

export effect function make${name}(start: State) {
  const ref = try Ref.make(start)
  return ${name}Machine.of({
    effect dispatch(event: Event) {
      const result = try Ref.modify(ref, (state: State): [{ readonly next: State | undefined; readonly state: State }, State] => {
        const next = step(state, event)
        return [{ next, state }, next ?? state]
      })
      if (result.next === undefined) throw new ${name}Rejected({ event, state: result.state })
      return result.next
    },
    effect get() {
      return try Ref.get(ref)
    }
  })
}

export const ${name}Live = Layer.effect(${name}Machine, make${name}(initial))
`;
}

/** The ITF decoder that the replay files import, from the template that ships with CI-Agent-Sync. */
export function itfTemplate(): string {
  return readText(ITF_TEMPLATE);
}

function itfFile(): string {
  const template = itfTemplate();
  return `${HEADER_PREFIX}${SPEC_GEN_VERSION} (CI-Agent-Sync): ${GENERATED_MARK}.\n// Sources:\n//   CI-Agent-Sync src/itf.ts sha256 ${sha256(template)}\n// Shared by the replay files in this directory.\n\n${template}`;
}

export type GenerateOptions = { readonly vibe?: boolean; readonly sources: GenSources };

/** Generate every output of `spec` from its model's IR. Nothing is returned when anything is refused. */
export function generate(spec: SpecDocument, ir: ModelIr, options: GenerateOptions): GenResult {
  const view = modelView(ir);
  if ("error" in view) return { ok: false, errors: [{ message: view.error }] };
  const ruleErrors = ruleChecks(spec, view).filter((check) => check.status === "error");
  if (ruleErrors.length > 0) return { ok: false, errors: ruleErrors.map((check) => ({ message: `${check.id}: ${check.detail}` })) };
  // The adapters name a class <Name> and a hook use<Name> after the id.
  const pascal = pascalCase(spec.id);
  if (!/^[A-Za-z]/u.test(pascal)) return { ok: false, errors: [{ at: spec.file, message: `frontmatter.id: the id ${spec.id} gives the TypeScript name ${pascal}, which cannot start with a digit; start the id with a letter` }] };
  if (ADAPTER_NAMES.has(pascal)) return { ok: false, errors: [{ at: spec.file, message: `frontmatter.id: the id ${spec.id} gives the class name ${pascal}, which the generated adapters already use; choose another id` }] };
  const builder = new Builder(spec, view, spec.proof);
  const machine = readMachine(builder, spec);
  if (machine === undefined || builder.errors.length > 0) return { ok: false, errors: dedupe(builder.errors) };
  const dir = spec.genDir;
  const files: GenFile[] = [];
  let core: string;
  let replay: string;
  try {
    core = coreFile(machine, builder, options.sources);
    replay = replayFile(machine, builder, options.sources);
  } catch (error) {
    builder.record(error);
    return { ok: false, errors: dedupe(builder.errors) };
  }
  files.push({ path: `${dir}/${spec.id}.ts`, content: core, kind: "core" });
  if (spec.gen.includes("effect")) files.push({ path: `${dir}/${spec.id}.effect.ts`, content: effectFile(machine, options.sources), kind: "effect" });
  if (spec.gen.includes("react")) files.push({ path: `${dir}/${spec.id}.react.ts`, content: reactFile(machine, options.sources), kind: "react" });
  files.push({ path: `${dir}/${spec.id}.replay.ts`, content: replay, kind: "replay" });
  files.push({ path: `${dir}/itf.ts`, content: itfFile(), kind: "itf" });
  if (options.vibe === true && spec.gen.includes("vibe")) files.push({ path: `${dir}/${spec.id}.effect.vibe`, content: vibeFile(machine, options.sources), kind: "vibe" });
  return { ok: true, files };
}

function dedupe(errors: ReadonlyArray<GenError>): GenError[] {
  const seen = new Set<string>();
  return errors.filter((error) => {
    const key = `${error.at ?? ""}\u0000${error.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The outputs a spec would have, without generating them: for the registry index. */
export function plannedOutputs(spec: SpecDocument): string[] {
  const dir = spec.genDir;
  return [
    `${dir}/${spec.id}.ts`,
    ...(spec.gen.includes("effect") ? [`${dir}/${spec.id}.effect.ts`] : []),
    ...(spec.gen.includes("react") ? [`${dir}/${spec.id}.react.ts`] : []),
    `${dir}/${spec.id}.replay.ts`,
    `${dir}/itf.ts`,
  ];
}

