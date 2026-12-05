// Quint's JSON IR, as the spec kit reads it.
//
// Quint 0.34.0 has no TypeScript code generator. It writes its intermediate
// representation as JSON: `quint typecheck --out FILE` gives the modules, the name table
// (which definition each name refers to) and the inferred type of every expression, and
// `quint parse --source-map FILE` gives the source position of every IR id. This module
// runs both, joins them and keeps a reduced copy (the effects and the bulky table bodies
// are dropped), so the generator and the rule cross-check work from one value that tests
// can also load from a committed fixture.
//
// Quint is resolved from the repository's node_modules/.bin, then PATH. Runs are bounded,
// read no stdin, and work in a temporary directory, so they write nothing into the repo.

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { runCommandAsync, safeDetail } from "./core.ts";
import { hideHome, resolveProbeCommand } from "./toolchains.ts";

export const QUINT_PINNED = "0.34.0";
export const IR_SCHEMA_VERSION = 1;
/** A seed as Quint reads and prints one: `0x` and up to 16 hex digits, or up to 19 decimal digits. */
export const SEED = /^(?:0x[0-9a-fA-F]{1,16}|\d{1,19})$/u;

/** A Quint IR expression or declaration, as Quint writes it. Fields are checked where used. */
export type QNode = { readonly id: number; readonly kind: string; readonly [field: string]: any };
export type QType = { readonly kind: string; readonly [field: string]: any };
export type TableEntry = { readonly id: number; readonly kind: string; readonly name: string; readonly qualifier?: string };

export type ModelIr = {
  readonly schema_version: number;
  readonly quint: string;
  /** The .qnt file, relative to the repository root. */
  readonly source: string;
  readonly source_sha256: string;
  readonly modules: ReadonlyArray<QNode>;
  /** Expression id to the definition a name or a user operator refers to. */
  readonly table: Readonly<Record<string, TableEntry>>;
  /** Expression or definition id to its inferred type. */
  readonly types: Readonly<Record<string, QType>>;
  /** Source files, relative to the repository root when inside it. */
  readonly files: ReadonlyArray<string>;
  /** IR id to [file index, line, column], 1-based. */
  readonly locs: Readonly<Record<string, readonly [number, number, number]>>;
};

export type SourceLoc = { readonly file: string; readonly line: number; readonly col: number };

export function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Where an IR id is in the source, when Quint recorded it. */
export function locOf(ir: ModelIr, id: number | undefined): SourceLoc | undefined {
  if (id === undefined) return undefined;
  const loc = ir.locs[String(id)];
  return loc === undefined ? undefined : { file: ir.files[loc[0]] ?? ir.source, line: loc[1], col: loc[2] };
}

export function formatLoc(loc: SourceLoc | undefined): string {
  return loc === undefined ? "(no source position)" : `${loc.file}:${loc.line}:${loc.col}`;
}

/**
 * Parse Quint's JSON. Integers past the safe range keep their exact digits as a string,
 * so a literal such as 2^60 is reported rather than silently rounded.
 */
export function parseQuintJson(text: string): any {
  return JSON.parse(text, function (_key, value, context?: { source?: string }) {
    return typeof value === "number" && !Number.isSafeInteger(value) && context?.source !== undefined ? context.source : value;
  });
}

/** The main module: the one named like the file, or the only one. */
export function mainModule(ir: ModelIr): QNode | undefined {
  const base = ir.source.split("/").at(-1)?.replace(/\.qnt$/u, "");
  return ir.modules.find((module) => module.name === base) ?? (ir.modules.length === 1 ? ir.modules[0] : undefined);
}

/**
 * Join a typecheck output and a source map into a ModelIr. `repo` turns the absolute
 * paths Quint records into repo-relative ones; a path outside it keeps only its name.
 */
export function buildModelIr(input: { typecheck: any; sourceMap: any; source: string; sourceText: string; quint: string; repo: string }): ModelIr {
  const typecheck = input.typecheck;
  if (!typecheck || !Array.isArray(typecheck.modules)) throw new Error("quint typecheck --out wrote no modules");
  const table: Record<string, TableEntry> = {};
  for (const [id, entry] of Object.entries<any>(typecheck.table ?? {})) {
    if (entry && typeof entry === "object") {
      table[id] = { id: Number(entry.id), kind: String(entry.kind), name: String(entry.name), ...(typeof entry.qualifier === "string" ? { qualifier: entry.qualifier } : {}) };
    }
  }
  const types: Record<string, QType> = {};
  for (const [id, scheme] of Object.entries<any>(typecheck.types ?? {})) {
    if (scheme && typeof scheme === "object" && scheme.type) types[id] = scheme.type;
  }
  let root: string;
  try {
    root = realpathSync(input.repo);
  } catch {
    root = input.repo;
  }
  const files: string[] = [];
  const fileIndex = new Map<string, number>();
  const sourceIndex: Record<string, string> = input.sourceMap?.sourceIndex ?? {};
  const toRepoPath = (path: string): string => {
    let real = path;
    try {
      real = realpathSync(path);
    } catch {
      // keep the path as Quint wrote it
    }
    const inside = relative(root, real);
    return inside !== "" && !inside.startsWith("..") && !isAbsolute(inside) ? inside.split(sep).join("/") : real.split(/[\\/]/u).at(-1) ?? real;
  };
  const locs: Record<string, readonly [number, number, number]> = {};
  for (const [id, entry] of Object.entries<any>(input.sourceMap?.map ?? {})) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const path = sourceIndex[String(entry[0])];
    if (path === undefined) continue;
    let index = fileIndex.get(path);
    if (index === undefined) {
      index = files.length;
      files.push(toRepoPath(path));
      fileIndex.set(path, index);
    }
    locs[id] = [index, Number(entry[1].line) + 1, Number(entry[1].col) + 1];
  }
  return {
    schema_version: IR_SCHEMA_VERSION,
    quint: input.quint,
    source: input.source,
    source_sha256: sha256(input.sourceText),
    modules: typecheck.modules,
    table,
    types,
    files,
    locs,
  };
}

export type QuintRun = { readonly ok: true; readonly ir: ModelIr } | { readonly ok: false; readonly error: string };

/** The quint binary for `repo`: its node_modules/.bin first, then PATH. */
export function resolveQuint(repo: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return resolveProbeCommand(["quint"], repo, env);
}

export const QUINT_MISSING = `quint was not found in the repository's node_modules/.bin or on PATH; install it with npm install --save-dev --save-exact @informalsystems/quint@${QUINT_PINNED}`;

/** `quint --version`, or undefined when it prints none. */
export async function quintVersion(quint: string, repo: string): Promise<string | undefined> {
  const result = await runCommandAsync(quint, ["--version"], { cwd: repo, timeoutMs: 30_000, maxBuffer: 64 * 1024 });
  return /(\d+\.\d+\.\d+)/u.exec(result.stdout)?.[1];
}

/** The environment for every Quint run: QUINT_HOME is passed through when set. */
export function quintEnv(): NodeJS.ProcessEnv {
  return process.env.QUINT_HOME ? { QUINT_HOME: process.env.QUINT_HOME } : {};
}

/**
 * Run `quint typecheck` and `quint parse --source-map` on `model` (repo-relative) and join
 * the results. A typecheck failure is returned with Quint's message, home paths hidden.
 */
export async function loadModelIr(repo: string, model: string, options: { quint: string; version: string; timeoutMs?: number }): Promise<QuintRun> {
  const absolute = resolve(repo, model);
  let sourceText: string;
  try {
    sourceText = readFileSync(absolute, "utf8");
  } catch (error) {
    return { ok: false, error: `could not read ${model}: ${error instanceof Error ? error.message : String(error)}` };
  }
  const work = mkdtempSync(join(tmpdir(), "agent-sync-quint-"));
  try {
    const timeoutMs = options.timeoutMs ?? 120_000;
    const typecheckFile = join(work, "typecheck.json");
    const typecheck = await runCommandAsync(options.quint, ["typecheck", absolute, "--out", typecheckFile], { cwd: work, timeoutMs, maxBuffer: 16 * 1024 * 1024, env: quintEnv() });
    if (typecheck.exitCode !== 0) {
      let detail = [typecheck.stdout, typecheck.stderr].filter(Boolean).join("\n");
      try {
        const written = parseQuintJson(readFileSync(typecheckFile, "utf8"));
        if (Array.isArray(written.errors) && written.errors.length > 0) {
          detail = written.errors.map((error: any) => {
            const loc = error.locs?.[0];
            const where = loc ? `${model}:${Number(loc.start?.line ?? 0) + 1}:${Number(loc.start?.col ?? 0) + 1}: ` : "";
            return `${where}${String(error.explanation ?? "").split("\n", 1)[0]}`;
          }).join("\n");
        }
      } catch {
        // keep the console output
      }
      const why = typecheck.timedOut ? `timed out after ${timeoutMs / 1000} s` : `failed (exit ${typecheck.exitCode ?? typecheck.errorCode ?? "none"})`;
      return { ok: false, error: `quint typecheck ${model} ${why}: ${hideHome(safeDetail(detail, 2_000)) || "no output"}` };
    }
    const parseFile = join(work, "parse.json");
    const mapFile = join(work, "map.json");
    const parsed = await runCommandAsync(options.quint, ["parse", absolute, "--out", parseFile, "--source-map", mapFile], { cwd: work, timeoutMs, maxBuffer: 16 * 1024 * 1024, env: quintEnv() });
    if (parsed.exitCode !== 0) return { ok: false, error: `quint parse ${model} failed: ${hideHome(safeDetail([parsed.stdout, parsed.stderr].join("\n"), 2_000))}` };
    const ir = buildModelIr({
      typecheck: parseQuintJson(readFileSync(typecheckFile, "utf8")),
      sourceMap: parseQuintJson(readFileSync(mapFile, "utf8")),
      source: model,
      sourceText,
      quint: options.version,
      repo,
    });
    return { ok: true, ir };
  } catch (error) {
    return { ok: false, error: `could not read Quint's output for ${model}: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ── reading the IR ──────────────────────────────────────────────────────────────────

/** Call `visit` on `node` and every expression below it. */
export function walkExpr(node: QNode | undefined, visit: (node: QNode) => void): void {
  if (node === undefined || node === null) return;
  visit(node);
  if (node.kind === "app") for (const arg of node.args ?? []) walkExpr(arg, visit);
  else if (node.kind === "lambda") walkExpr(node.expr, visit);
  else if (node.kind === "let") {
    walkExpr(node.opdef?.expr, visit);
    walkExpr(node.expr, visit);
  }
}

export type ModelDef = {
  readonly name: string;
  readonly kind: string;
  readonly qualifier?: string;
  readonly id: number;
  readonly node: QNode;
  /** Parameters of a parameterised definition. */
  readonly params: ReadonlyArray<{ readonly id: number; readonly name: string }>;
  readonly type?: QType;
  readonly loc?: SourceLoc;
};

/** The main module's declarations, in source order. */
export function moduleDeclarations(ir: ModelIr, module: QNode): ModelDef[] {
  const declarations: QNode[] = [...(module.declarations ?? [])];
  const position = (node: QNode) => {
    const loc = ir.locs[String(node.id)];
    return loc === undefined ? Number.MAX_SAFE_INTEGER : loc[1] * 100_000 + loc[2];
  };
  declarations.sort((left, right) => position(left) - position(right) || left.id - right.id);
  return declarations.map((node) => {
    const lambda = node.kind === "def" && node.expr?.kind === "lambda" ? node.expr : undefined;
    return {
      name: String(node.name ?? ""),
      kind: String(node.kind),
      ...(typeof node.qualifier === "string" ? { qualifier: node.qualifier } : {}),
      id: node.id,
      node,
      params: lambda ? (lambda.params ?? []).map((param: any) => ({ id: Number(param.id), name: String(param.name) })) : [],
      ...(ir.types[String(node.id)] !== undefined ? { type: ir.types[String(node.id)] } : node.typeAnnotation ? { type: node.typeAnnotation } : {}),
      ...(locOf(ir, node.id) !== undefined ? { loc: locOf(ir, node.id) } : {}),
    };
  });
}

const ACTION_LEVEL = new Set(["next", "orKeep", "mustChange", "enabled"]);
const TEMPORAL = new Set(["always", "eventually", "leadsTo", "weakFair", "strongFair"]);

/**
 * What a definition touches, transitively through the definitions it names (actions
 * excepted): state variables, the next state (next, orKeep, mustChange, enabled) and
 * temporal operators.
 */
export type DefTraits = { readonly readsState: boolean; readonly actionLevel: boolean; readonly temporal: boolean };

/** Traits of every top-level definition, by name. */
export function definitionTraits(ir: ModelIr, defs: ReadonlyArray<ModelDef>): Map<string, DefTraits> {
  const byId = new Map(defs.map((def) => [def.id, def]));
  const traits = new Map<string, DefTraits>();
  const visiting = new Set<string>();
  const of = (def: ModelDef): DefTraits => {
    const known = traits.get(def.name);
    if (known) return known;
    if (def.kind === "var") return { readsState: true, actionLevel: false, temporal: false };
    if (visiting.has(def.name)) return { readsState: false, actionLevel: false, temporal: false };
    visiting.add(def.name);
    let readsState = false;
    let actionLevel = false;
    let temporal = false;
    walkExpr(def.node.expr, (node) => {
      if (node.kind === "app") {
        if (ACTION_LEVEL.has(node.opcode)) actionLevel = true;
        if (TEMPORAL.has(node.opcode)) temporal = true;
      }
      if (node.kind === "name" || node.kind === "app") {
        const entry = ir.table[String(node.id)];
        if (entry === undefined) return;
        if (entry.kind === "var") readsState = true;
        const target = byId.get(entry.id);
        // An action named inside a formula (weakFair(step, vars)) is not an action property.
        if (target !== undefined && target.kind === "def" && target.qualifier !== "action") {
          const inner = of(target);
          readsState ||= inner.readsState;
          actionLevel ||= inner.actionLevel;
          temporal ||= inner.temporal;
        }
      }
    });
    visiting.delete(def.name);
    const result = { readsState, actionLevel, temporal };
    traits.set(def.name, result);
    return result;
  };
  for (const def of defs) if (def.kind === "def") of(def);
  return traits;
}

/** The result type of a definition: its type, or the result of its operator type. */
export function resultType(def: ModelDef): QType | undefined {
  if (def.type === undefined) return undefined;
  return def.type.kind === "oper" ? def.type.res : def.type;
}

// ── what a definition does with the state ───────────────────────────────────────────

/** What a definition is by its types: as written where its types are written, and else as Quint infers them. */
export type DefinitionTypes = {
  /** A truth value, or a function to one. */
  readonly truth: boolean;
  /** It takes the state first and returns `bool`. */
  readonly asksState: boolean;
  /** It takes the state first and returns it, alone or as the `state` beside `out`. */
  readonly movesState: boolean;
  /** It moves the state and returns it as the `state` beside `out`, not alone. */
  readonly effects: boolean;
  /** Its types are written, not inferred. */
  readonly written: boolean;
};

/**
 * For each of `from`, some of `ir`'s definitions, the top-level definitions of `ir`'s modules it
 * names other than itself: in a call, or as a value passed on. Each as its module's name and its
 * own, with a space between.
 */
export function definitionNames(ir: ModelIr, from: ReadonlyArray<ModelDef>): Map<string, Set<string>> {
  const owners = new Map<number, string>(ir.modules.flatMap((module) => (module.declarations ?? []).map((decl: QNode) => [decl.id, `${module.name} ${decl.name}`] as const)));
  const names = new Map<string, Set<string>>();
  for (const def of from) {
    const own = owners.get(def.id);
    if (own === undefined) continue;
    const named = new Set<string>();
    walkExpr(def.node.expr, (node) => {
      if (node.kind !== "name" && node.kind !== "app") return;
      const target = ir.table[String(node.id)]?.id;
      const owner = target === undefined || target === def.id ? undefined : owners.get(target);
      if (owner !== undefined) named.add(owner);
    });
    names.set(own, named);
  }
  return names;
}

/** The fields of a record, tuple or sum row, and the variable that stands for any others. */
function rowFields(row: any, bound: ReadonlyMap<string, QType>): { readonly fields: Map<string, QType>; readonly rest?: string } {
  const fields = new Map<string, QType>();
  let at = row;
  for (;;) {
    if (at?.kind === "row") {
      for (const field of at.fields ?? []) fields.set(String(field.fieldName), field.fieldType);
      at = at.other;
    } else if (at?.kind === "var" && bound.has(`row ${at.name}`)) {
      at = bound.get(`row ${at.name}`);
    } else {
      return { fields, ...(at?.kind === "var" ? { rest: String(at.name) } : {}) };
    }
  }
}

/**
 * What each definition of `module` is by its types, with the state as its `initial` declares it.
 * Without a declared state type no definition asks or moves it.
 */
export function definitionTypes(ir: ModelIr, module: QNode): (def: ModelDef) => DefinitionTypes {
  const typedefs = new Map<number, QType>(ir.modules.flatMap((each) => [...(each.declarations ?? [])].filter((decl: QNode) => decl.kind === "typedef" && decl.type).map((decl: QNode) => [decl.id, decl.type as QType] as const)));
  /** `type` followed through the names typedefs give it, with the last name met. */
  const follow = (type: QType | undefined): { readonly type?: QType; readonly name?: string } => {
    let at = type;
    let name: string | undefined;
    const seen = new Set<number>();
    while (at?.kind === "const") {
      const entry = ir.table[String(at.id)];
      const next = entry === undefined || seen.has(entry.id) ? undefined : typedefs.get(entry.id);
      if (next === undefined) return { type: at, name: String(entry?.name ?? at.name) };
      seen.add(entry.id);
      name = entry.name;
      at = next;
    }
    return { type: at, name };
  };
  /** Whether `type` can be `target`, a type without variables, binding the variables of `type` in `bound`. */
  const fits = (type: QType, target: QType, bound: Map<string, QType>): boolean => {
    const left = follow(type).type;
    const right = follow(target).type;
    if (!left || !right) return false;
    if (left.kind === "var") {
      const was = bound.get(String(left.name));
      if (was) return fits(was, right, bound);
      bound.set(String(left.name), right);
      return true;
    }
    if (left.kind !== right.kind) return false;
    if (left.kind === "const") return left.name === right.name;
    if (left.kind === "set" || left.kind === "list") return fits(left.elem, right.elem, bound);
    if (left.kind === "fun") return fits(left.arg, right.arg, bound) && fits(left.res, right.res, bound);
    if (left.kind !== "rec" && left.kind !== "tup" && left.kind !== "sum") return true;
    const mine = rowFields(left.fields, bound);
    const theirs = rowFields(right.fields, bound);
    for (const [name, field] of mine.fields) {
      const other = theirs.fields.get(name);
      if (!other || !fits(field, other, bound)) return false;
    }
    const others = [...theirs.fields].filter(([name]) => !mine.fields.has(name));
    if (mine.rest === undefined) return others.length === 0;
    bound.set(`row ${mine.rest}`, { kind: "row", fields: others.map(([fieldName, fieldType]) => ({ fieldName, fieldType })), other: { kind: "empty" } });
    return true;
  };
  const declared: QType | undefined = (module.declarations ?? []).find((decl: QNode) => decl.kind === "def" && decl.name === "initial")?.typeAnnotation;
  const state = follow(declared);
  const shape = (type: QType | undefined): string => JSON.stringify(follow(type).type, (key, value) => (key === "id" ? undefined : value));
  /** Whether a written type names the state: by its typedef's name, or spelt out as `initial` spells it. */
  const isState = (type: QType | undefined): boolean => declared !== undefined && type !== undefined && (state.name === undefined ? follow(type).name === undefined && shape(type) === shape(declared) : follow(type).name === state.name);
  /** Whether a written result is the state, or `{ state, out }` over it. */
  const returnsState = (type: QType | undefined): boolean => {
    if (isState(type)) return true;
    const result = follow(type).type;
    if (result?.kind !== "rec") return false;
    const { fields } = rowFields(result.fields, new Map());
    return fields.has("out") && isState(fields.get("state"));
  };
  return (def) => {
    const written: any = def.node.typeAnnotation;
    const inferred: any = ir.types[String(def.id)];
    const found = follow(written ?? inferred).type;
    const truth = (found?.kind === "oper" ? follow(found.res).type : found)?.kind === "bool";
    if (found?.kind !== "oper" || declared === undefined || !found.args?.length) return { truth, asksState: false, movesState: false, effects: false, written: written !== undefined };
    const [first] = found.args;
    if (written !== undefined) {
      const movesState = isState(first) && returnsState(found.res);
      return { truth, asksState: truth && isState(first), movesState, effects: movesState && !isState(found.res), written: true };
    }
    // Inferred: the first argument can be the state, and so can what comes back, when it is more
    // than a variable. Only a state of its own shape tells an event from a helper over its type.
    const target = state.type!;
    const shaped = target.kind === "rec" || target.kind === "tup" || target.kind === "sum";
    const moves = (result: QType | undefined): boolean => {
      const bound = new Map<string, QType>();
      return shaped && result !== undefined && result.kind !== "var" && fits(first, target, bound) && fits(result, target, bound);
    };
    const result = follow(found.res).type;
    const beside = result?.kind === "rec" ? rowFields(result.fields, new Map()).fields : undefined;
    const effects = !moves(found.res) && Boolean(beside?.has("out") && moves(beside.get("state")));
    return { truth, asksState: truth && fits(first, target, new Map()), movesState: moves(found.res) || effects, effects, written: false };
  };
}
