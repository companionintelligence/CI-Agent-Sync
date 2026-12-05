// Checks for the simulator behind Try it on the console's Spec screen (src/spec-simulate.ts):
// the types, literals and candidates it derives from a spec, the module it generates, the
// history it accepts, how it reads Quint's trace and maps its errors back to the Markdown, and
// GET /api/console/simulate end to end. The checks that need Quint run when it is installed
// and are reported as skipped otherwise.

import "./run-state.test.ts";
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { TOKEN_HEADER } from "./atlas-web.ts";
import { ROOT, readYaml } from "./core.ts";
import { QUINT_PINNED } from "./quint-ir.ts";
import { loadLiterateSpecs } from "./spec-literate.ts";
import { paramDomainSet } from "./spec-pipeline.ts";
import {
  SIMULATION_LIMITS,
  TYPE_NODES,
  argumentJson,
  compareArgs,
  decodeHistory,
  describeQuintFailure,
  encodeHistory,
  parseQuintType,
  quintInstallCommand,
  quintLiteral,
  readSimulationTrace,
  simulate,
  simulationModel,
  simulatorQuint,
  stateTree,
  synthesizeSimulationModule,
  typeKey,
  valuesOfType,
  withoutPaths,
  type ModuleSource,
} from "./spec-simulate.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const NOTES_SPEC = join(ROOT, "blueprints", "local-first-app", "spec");

// A state with a list of records, a mode that carries a value, a map and a tuple.
const RICH = `# Rich

A state whose values the simulator's candidates come from.

## Story: Stash and drop items

> As a tester, I want events whose arguments come from the state.

### An item is stashed under a fresh positive id

\`\`\`quint
type Mode = Idle | Busy(int)
type Item = { id: int, label: str }
type State = { items: List[Item], mode: Mode, seen: str -> Set[int], last: (int, str) }

pure val initial: State = { items: [], mode: Idle, seen: Map(), last: (0, "none") }

pure def canStash(s: State, id: int, label: str): bool = id > 0 and not(s.items.indices().exists(i => s.items[i].id == id))
pure def stash(s: State, id: int, label: str): State = { ...s, items: s.items.append({ id: id, label: label }), mode: Busy(id), seen: s.seen.put(label, if (s.seen.keys().contains(label)) s.seen.get(label).union(Set(id)) else Set(id)), last: (id, label) }
\`\`\`

### Only an item in the list can be dropped

\`\`\`quint
pure def canDrop(s: State, entry: Item): bool = s.items.indices().exists(i => s.items[i] == entry)
pure def drop(s: State, entry: Item): State = { ...s, items: s.items.select(x => x != entry), mode: Idle }
\`\`\`

### Every id is positive

\`\`\`quint
pure def alwaysPositive(s: State): bool = s.items.indices().forall(i => s.items[i].id > 0)
\`\`\`

### Some run holds two items

\`\`\`quint
pure def sometimesTwo(s: State): bool = s.items.length() == 2
\`\`\`
`;

// A step that reads past the end of a list: Quint stops with a runtime error.
const CRASH = `# Crash

A step that fails at run time.

## Story: Fail on purpose

> As a tester, I want a runtime error from a step.

### Popping reads the first item even when there is none

\`\`\`quint
type State = { items: List[int] }

pure val initial: State = { items: [] }

pure def pop(s: State): State = { items: [s.items[0]] }
\`\`\`
`;

const PLAIN = `# Plain

Rules without a state machine.

## Story: Name things

> As a tester, I want a spec with nothing to step.

### A name is never empty

\`\`\`quint
pure def alwaysNamed(name: str): bool = name != ""
\`\`\`
`;

// Two names Quint does not know: the dock names the first, at its Markdown line and column.
const TYPO = `# Typo

Names nobody declared.

## Story: Misspell names

> As a tester, I want Quint to reject a spec.

### A bump adds a name nobody declared

\`\`\`quint
type State = { n: int }

pure val initial: State = { n: 0 }

pure def bump(s: State): State = { n: s.n + missing }
pure def other(s: State): State = { n: s.n + alsoMissing }
\`\`\`
`;

// A block whose first line is indented: trim() takes that indent, and columns must add it back.
const INDENTED = `# Indented

A block that starts indented.

## Story: Count

> As a tester, I want columns that survive indentation.

### A bump counts up

\`\`\`quint
    type State = { n: int }
    pure val initial: State = { n: 0 }
    pure def bump(s: State): State = { n: s.n + 1 }
\`\`\`
`;

// Aliases that double at each level: T24 holds 2^24 integers. Nothing may expand it.
const DOUBLING = `# Doubling

Aliases that double at each level.

## Story: Poke a huge value

> As a tester, I want a type too large to expand.

### A poke takes a value of the largest alias

\`\`\`quint
type T0 = int
${Array.from({ length: 24 }, (_, index) => `type T${index + 1} = (T${index}, T${index})`).join("\n")}
type State = { n: int, seen: List[T24] }

pure val initial: State = { n: 0, seen: [] }

pure def poke(s: State, v: T24): State = { ...s, n: s.n + 1 }
pure def bump(s: State): State = { ...s, n: s.n + 1 }
\`\`\`
`;

/** A checkout the workspace scan lists: a .git folder, the notes blueprint's spec and the fixtures. */
function fixtureRepo(root: string, name: string): string {
  const repo = join(root, name);
  mkdirSync(join(repo, ".git"), { recursive: true });
  cpSync(NOTES_SPEC, join(repo, "spec"), { recursive: true });
  for (const [file, text] of [["rich.md", RICH], ["crash.md", CRASH], ["plain.md", PLAIN], ["typo.md", TYPO], ["indented.md", INDENTED], ["doubling.md", DOUBLING]]) writeFileSync(join(repo, "spec", file), text);
  return repo;
}

/** A node_modules/.bin/quint in the checkout that only leaves a mark: the simulator must never run it. */
function plantQuint(repo: string, mark: string): void {
  const planted = join(repo, "node_modules", ".bin", "quint");
  mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
  writeFileSync(planted, `#!/bin/sh\necho ran > '${mark}'\nexit 1\n`);
  chmodSync(planted, 0o755);
}

function noPaths(text: string, what: string, paths: ReadonlyArray<string>): void {
  for (const path of paths) assert(!text.includes(path), `${what} names a path on this machine (${path}): ${text.slice(0, 300)}`);
}

function typeChecks(): void {
  const typeMap = new Map([
    ["Note", "{ id: int, archived: bool }"],
    ["Mode", "Idle | Busy(int)"],
    ["State", "{ notes: List[Note], nextId: int, mode: Mode, tags: str -> Set[int], pair: (int, str) }"],
  ]);
  const state = parseQuintType("State", typeMap);
  assert(typeKey(state) === "{ mode: sum Mode, nextId: int, notes: List[{ archived: bool, id: int }], pair: (int, str), tags: (str -> Set[int]) }", `the state type was parsed wrongly: ${typeKey(state)}`);
  assert(parseQuintType("int => bool", typeMap).kind === "opaque" && parseQuintType("a", typeMap).kind === "opaque", "an operator or a type variable was not opaque");
  const loop = parseQuintType("Loop", new Map([["Loop", "{ next: Loop }"]]));
  assert(loop.kind === "record" && loop.fields[0].type.kind === "opaque", "a recursive type was expanded");

  // The values the synthesized step picks a parameter from, compound types included: the
  // simulator offers these, so they must be the same sets the step explores.
  const domains = new Map([["Note", "{ id: int, archived: bool }"], ["Flag", "On | Off"], ["Mode", "Idle | Busy(int)"]]);
  const domain = (type: string) => paramDomainSet(type, domains, ["a", "b"]);
  for (const [type, set] of [
    ["{ id: int, archived: bool }", "tuples(Set(-1, 0, 1, 5), Set(false, true)).map(__d0 => { id: __d0._1, archived: __d0._2 })"],
    ["{ n: int }", "Set(-1, 0, 1, 5).map(__d0 => { n: __d0 })"],
    ["{ a: { b: int } }", "Set(-1, 0, 1, 5).map(__d1 => { b: __d1 }).map(__d0 => { a: __d0 })"],
    ["{}", "Set({})"],
    ["(int, str)", 'tuples(Set(-1, 0, 1, 5), Set("a", "b"))'],
    ["(int)", "Set(-1, 0, 1, 5)"],
    ["Note", "tuples(Set(-1, 0, 1, 5), Set(false, true)).map(__d0 => { id: __d0._1, archived: __d0._2 })"],
    ["(Note, Flag)", "tuples(tuples(Set(-1, 0, 1, 5), Set(false, true)).map(__d1 => { id: __d1._1, archived: __d1._2 }), Set(On, Off))"],
    ["Flag", "Set(On, Off)"],
    ["Set[str]", 'Set(Set(), Set("a"))'],
    ["List[int]", "Set(List())"],
  ] as const) assert(domain(type) === set, `the domain of ${type} is ${domain(type)}, not ${set}`);
  for (const type of ["Mode", "{ x: Missing }", "{ x }", "Missing"]) assert(domain(type) === undefined, `${type} has a domain: ${domain(type)}`);

  // Aliases that double at each level stop at a bound instead of expanding exponentially.
  const doubling = new Map<string, string>([["T0", "int"], ...Array.from({ length: 40 }, (_, index): [string, string] => [`T${index + 1}`, `(T${index}, T${index})`])]);
  const started = performance.now();
  assert(paramDomainSet("T4", doubling, ["a"])?.startsWith("tuples(tuples(") && paramDomainSet("T40", doubling, ["a"]) === undefined, "the domain of a doubling alias was not bounded");
  // Parsing T(n) takes 2^(n+2) - 2 steps: the largest that fits the budget is parsed, the next is opaque.
  const fits = Math.floor(Math.log2(TYPE_NODES + 2)) - 2;
  assert(parseQuintType(`T${fits}`, doubling).kind === "tuple" && parseQuintType(`T${fits + 1}`, doubling).kind === "opaque", `the type budget of ${TYPE_NODES} nodes was not applied at T${fits + 1}`);
  const huge = parseQuintType("{ big: T40, n: int }", doubling);
  assert(huge.kind === "opaque" && typeKey(huge) === "opaque { big: T40, n: int }" && valuesOfType("__s", huge, { kind: "int" }) === undefined, "a type past the budget was expanded");
  const elapsed = performance.now() - started;
  assert(elapsed < 2_000, `doubling aliases took ${Math.round(elapsed)} ms`);

  // Candidates in reading order: integers by value (10 after 5), records field by field,
  // variants in declared order, tuples member by member.
  const sorted = (values: unknown[], type: string) => JSON.stringify([...values].sort((a, b) => compareArgs(a, b, parseQuintType(type, typeMap))));
  for (const [values, type, order] of [
    [[0, 1, 10, 20, 5, 80, -3], "int", "[-3,0,1,5,10,20,80]"],
    [["1152921504606846976", "5", 7], "int", '["5",7,"1152921504606846976"]'],
    [["b", "a", "ab"], "str", '["a","ab","b"]'],
    [[{ id: 10, archived: false }, { id: 5, archived: true }, { id: 5, archived: false }], "Note", '[{"id":5,"archived":false},{"id":5,"archived":true},{"id":10,"archived":false}]'],
    [[{ tag: "Busy", value: 10 }, "Idle", { tag: "Busy", value: 2 }], "Mode", '["Idle",{"tag":"Busy","value":2},{"tag":"Busy","value":10}]'],
    [[[2, "b"], [10, "a"], [2, "a"]], "(int, str)", '[[2,"a"],[2,"b"],[10,"a"]]'],
    [[[3], [1, 2], [1]], "List[int]", "[[1],[1,2],[3]]"],
  ] as const) assert(sorted([...values], type) === order, `${type} candidates were ordered ${sorted([...values], type)}, not ${order}`);

  // Candidates from the state: every value of the parameter's type, wherever it sits.
  const ints = valuesOfType("__s", state, { kind: "int" });
  assert(
    ints === "__s.notes.foldl(Set(), (__a1, __v1) => __a1.union(Set(__v1.id))).union(Set(__s.nextId)).union((match __s.mode { | Idle => Set() | Busy(__v1) => Set(__v1) })).union(__s.tags.keys().fold(Set(), (__a1, __k1) => __a1.union(__s.tags.get(__k1).fold(Set(), (__a2, __v2) => __a2.union(Set(__v2)))))).union(Set(__s.pair._1))",
    `the ints of the state were collected wrongly: ${ints}`,
  );
  assert(valuesOfType("__s", state, { kind: "str" }) === "__s.tags.keys().fold(Set(), (__a1, __k1) => __a1.union(Set(__k1))).union(Set(__s.pair._2))", "the strings of the state were collected wrongly");
  assert(valuesOfType("__s", state, parseQuintType("Note", typeMap)) === "__s.notes.foldl(Set(), (__a1, __v1) => __a1.union(Set(__v1)))", "the records of the state were collected wrongly");
  assert(valuesOfType("__s", parseQuintType("{ n: int }", typeMap), { kind: "str" }) === undefined, "a state without strings offered some");

  // Literals: the only way a request reaches the generated module.
  const mode = parseQuintType("Mode", typeMap);
  const ok = (value: unknown, type: string, text: string) => {
    const literal = quintLiteral(value, parseQuintType(type, typeMap));
    assert(literal.ok && literal.text === text, `${JSON.stringify(value)} as ${type} gave ${JSON.stringify(literal)}, not ${text}`);
  };
  const refused = (value: unknown, type: string) => assert(!quintLiteral(value, parseQuintType(type, typeMap)).ok, `${JSON.stringify(value)} was accepted as ${type}`);
  ok(5, "int", "5");
  ok("-12", "int", "-12");
  ok("a\\b", "str", '"a\\b"');
  ok({ id: 1, archived: true }, "Note", "{ id: 1, archived: true }");
  ok("Idle", "Mode", "Idle");
  ok({ tag: "Busy", value: 3 }, "Mode", "Busy(3)");
  ok([1, 2], "List[int]", "[1, 2]");
  ok([1, 2], "Set[int]", "Set(1, 2)");
  ok([["a", [1]]], "str -> Set[int]", 'Map("a" -> Set(1))');
  ok([1, "x"], "(int, str)", '(1, "x")');
  for (const [value, type] of [[1.5, "int"], ["1e3", "int"], [true, "int"], ['say "hi"', "str"], ["line\nbreak", "str"], ["x".repeat(SIMULATION_LIMITS.stringChars + 1), "str"], [{ id: 1 }, "Note"], [{ id: 1, archived: true, extra: 1 }, "Note"], ["Busy", "Mode"], [{ tag: "Idle", value: 1 }, "Mode"], ["Gone", "Mode"], [[1, "x", 2], "(int, str)"], [new Array(SIMULATION_LIMITS.argItems + 1).fill(1), "List[int]"], [1, "a"]] as const) refused(value, type);
  let deep: unknown = 1;
  for (let index = 0; index < SIMULATION_LIMITS.argDepth + 2; index += 1) deep = [deep];
  assert(!quintLiteral(deep, parseQuintType("List[List[List[List[List[List[List[List[List[List[List[int]]]]]]]]]]]", typeMap)).ok, "an argument nested past the limit was accepted");

  // Arguments decoded from a trace come back as the JSON a request sends.
  assert(JSON.stringify(argumentJson({ tag: "Busy", value: 3n }, mode)) === '{"tag":"Busy","value":3}' && argumentJson({ tag: "Idle", value: [] }, mode) === "Idle", "a variant argument was decoded wrongly");
  assert(JSON.stringify(argumentJson(new Map([["a", new Set([2n ** 60n])]]), parseQuintType("str -> Set[int]", typeMap))) === '[["a",["1152921504606846976"]]]', "a large integer was rounded or a map was decoded wrongly");
  assert(argumentJson('say "hi"', { kind: "str" }) === undefined, "a string the simulator cannot write was offered as an argument");

  // The state as a tree: fields in declared order, integers as text, unit variants bare.
  const tree = stateTree({ pair: [1n, "x"], tags: new Map([["a", new Set([1n])]]), mode: { tag: "Idle", value: [] }, notes: [{ archived: false, id: 1n }], nextId: 2n }, state);
  assert(
    JSON.stringify(tree) === '{"kind":"record","fields":[["notes",{"kind":"list","items":[{"kind":"record","fields":[["id",{"kind":"int","value":"1"}],["archived",{"kind":"bool","value":false}]]}]}],["nextId",{"kind":"int","value":"2"}],["mode",{"kind":"variant","tag":"Idle"}],["tags",{"kind":"map","entries":[[{"kind":"str","value":"a"},{"kind":"set","items":[{"kind":"int","value":"1"}]}]]}],["pair",{"kind":"tuple","items":[{"kind":"int","value":"1"},{"kind":"str","value":"x"}]}]]}',
    `the state tree is wrong: ${JSON.stringify(tree)}`,
  );
  const record = stateTree({ tag: "x", value: 1n }, parseQuintType("{ tag: str, value: int }", typeMap));
  assert(record.kind === "record", "a record with tag and value fields was read as a variant");

  const home = homedir();
  assert(withoutPaths(`at ${home}/x/y.ts:3:4`, []) === "at …:3:4", "a home path survived");
  assert(withoutPaths(`${ROOT}/spec/a.md:1:2 and ${ROOT}`, [{ path: ROOT, as: "" }]) === "spec/a.md:1:2 and .", "a repository path was not made relative");
  assert(withoutPaths("a / b and spec/notes/index.md:3:1", []) === "a / b and spec/notes/index.md:3:1", "text without a path was changed");

  const install = quintInstallCommand();
  const pinned = readYaml<{ toolchains: Array<{ id: string; install?: Array<{ command?: string }> }> }>(join(ROOT, "integrations", "verification", "toolchains.yaml")).toolchains.find((item) => item.id === "quint")?.install?.find((item) => item.command)?.command;
  assert(install === pinned && install.includes(`@informalsystems/quint@${QUINT_PINNED}`), `the install command is not the pinned one: ${install}`);
}

function moduleChecks(): void {
  const notes = loadLiterateSpecs(join(ROOT, "blueprints", "local-first-app")).specs.find((spec) => spec.moduleName === "notes");
  assert(notes, "the local-first blueprint lost its notes spec");
  const model = simulationModel(notes);
  assert(model.machine && model.stateType === "State", "the notes spec is not a state machine");
  assert(model.events.map((event) => `${event.name}/${event.guard}/${event.params.map((param) => param.type).join(",")}`).join(" ") === "add/canAdd/ archive/canArchive/int", `the notes events are wrong: ${JSON.stringify(model.events)}`);
  assert(model.invariants.map((item) => `${item.name}:${item.call}`).join(" ") === "alwaysBounded:state alwaysIdsIssued:state" && model.goals.map((item) => `${item.name}:${item.call}`).join(" ") === "sometimesFull:state sometimesArchived:state", "the notes invariants or goals are wrong");
  assert(model.events.every((event) => event.ruleKey?.startsWith("Story: ")), "an event lost its rule");

  // The history a request carries: base64url JSON, bounded and checked against the spec.
  const history = (steps: unknown) => Buffer.from(JSON.stringify(steps), "utf8").toString("base64url");
  const decoded = decodeHistory(encodeHistory([["add"], ["add"], ["archive", 1]]), model);
  assert(decoded.ok && decoded.steps.map((step) => step.label).join(" ") === "add add archive(1)", "a valid history was refused");
  assert(decodeHistory("", model).ok && decodeHistory(undefined, model).ok, "an empty history was refused");
  const refusals: Array<[string, string]> = [
    ["A".repeat(SIMULATION_LIMITS.historyChars + 1), `longer than ${SIMULATION_LIMITS.historyChars}`],
    [history(new Array(SIMULATION_LIMITS.steps + 1).fill(["add"])), `at most ${SIMULATION_LIMITS.steps}`],
    ["not*base64", "not base64url"],
    [Buffer.from("not json").toString("base64url"), "not JSON"],
    [history({ steps: [] }), "must be a list"],
    [history([[5]]), "must be [event, ...arguments]"],
    [history([["nope"]]), "nope is not an event"],
    [history([["add", 1]]), "takes 0 arguments, not 1"],
    [history([["archive", "x"]]), "must be an integer"],
    [history([["archive", 1.5]]), "must be an integer"],
    [history([["archive"]]), "takes 1 argument, not 0"],
  ];
  for (const [raw, message] of refusals) {
    const result = decodeHistory(raw, model);
    assert(!result.ok && result.error.includes(message), `history ${raw.slice(0, 40)} gave ${JSON.stringify(result)}, not "${message}"`);
  }

  // The generated module replays the history from initial, step by step.
  const module = synthesizeSimulationModule(model, decoded.ok ? decoded.steps : []);
  const lines = module.code.split("\n");
  for (const line of [
    "module notes {",
    "  pure val initial: State = { notes: [], nextId: 1 }",
    "  pure def __sim_vals_0(__s: State): Set[int] = __s.notes.foldl(Set(), (__a1, __v1) => __a1.union(Set(__v1.id))).union(Set(__s.nextId))",
    "  pure def __sim_args_1(__s: State): Set[int] = Set(-1, 0, 1, 5).union(__sim_vals_0(__s))",
    "  pure val __sim_s0: State = initial",
    "  pure val __sim_g1: bool = if (__sim_c1) canAdd(__sim_s0) else false",
    "  pure val __sim_c3: bool = if (__sim_ok2) __sim_args_1(__sim_s2).contains(1) else false",
    "  pure val __sim_g3: bool = if (__sim_c3) canArchive(__sim_s2, 1) else false",
    "  pure val __sim_s3: State = if (__sim_ok3) archive(__sim_s2, 1) else __sim_s2",
    "    inv: [alwaysBounded(__sim_final), alwaysIdsIssued(__sim_final)],",
    "    goal: [sometimesFull(__sim_final), sometimesArchived(__sim_final)],",
    "    ev: { e0: canAdd(__sim_final), e1: { n: __sim_cands_e1.size(), en: __sim_cands_e1.filter(__x => canArchive(__sim_final, __x)) } },",
  ]) assert(lines.includes(line), `the simulation module lacks: ${line.trim()}\n${module.code}`);
  assert(lines.filter((line) => /^\s*var /u.test(line)).length === 1, "the simulation module declares state besides __sim");
  const firstCode = notes.rules.flatMap((rule) => rule.quintBlocks)[0].startLine;
  assert(module.sourceLines[1]?.line === firstCode && module.sourceLines[0] === undefined, "the module's lines do not map back to the spec");

  // Reading Quint's trace: the first refused step, or the report of the state reached.
  const trace = (sim: Record<string, unknown>) => JSON.stringify({ vars: ["__sim"], states: [{ "#meta": { index: 0 }, __sim: sim }] });
  const int = (value: number) => ({ "#bigint": String(value) });
  const state = { notes: [{ id: int(1), archived: true }, { id: int(2), archived: false }], nextId: int(3) };
  const base = { st: state, inv: [true, false], stp: [], goal: [false, true], ev: { e0: true, e1: { n: int(6), en: { "#set": [int(2)] } } } };
  const steps = decoded.ok ? decoded.steps : [];
  const offered = readSimulationTrace(trace({ ...base, cand: [true, true, false], grd: [true, true, false] }), module, model, steps);
  assert(!offered.ok && offered.step === 3 && offered.error.includes("archive(1), is not one of the events offered"), `a step outside the candidates was not refused: ${JSON.stringify(offered)}`);
  const guarded = readSimulationTrace(trace({ ...base, cand: [true, true, true], grd: [true, false, false] }), module, model, steps);
  assert(!guarded.ok && guarded.step === 2 && guarded.error.includes("is not enabled: canAdd is false"), `a disabled step was not refused: ${JSON.stringify(guarded)}`);
  const report = readSimulationTrace(trace({ ...base, cand: [true, true, true], grd: [true, true, true] }), module, model, steps);
  assert(report.ok, "a full trace was not read");
  assert(report.invariants.map((item) => `${item.name}=${item.holds}`).join(" ") === "alwaysBounded=true alwaysIdsIssued=false", "the invariants were read wrongly");
  assert(report.goals.map((item) => `${item.name}=${item.holds}`).join(" ") === "sometimesFull=false sometimesArchived=true", "the goals were read wrongly");
  assert(JSON.stringify(report.events.map((event) => [event.name, event.candidates, event.enabled?.map((candidate) => candidate.label)])) === '[["add",1,["add"]],["archive",6,["archive(2)"]]]', `the enabled events were read wrongly: ${JSON.stringify(report.events)}`);
  // Quint lists a set's members in its own order, where 10 comes before 5; the dock lists them
  // by value, and the first ones when there are more than it shows.
  const enabledIn = (members: number[]) => {
    const read = readSimulationTrace(trace({ ...base, cand: [true, true, true], grd: [true, true, true], ev: { e0: true, e1: { n: int(members.length), en: { "#set": members.map(int) } } } }), module, model, steps);
    assert(read.ok, "a trace with many candidates was not read");
    return read.events[1];
  };
  const ordered = enabledIn([10, 5, 2, 80, 1, 20, 0]);
  assert(JSON.stringify(ordered.enabled?.map((candidate) => candidate.label)) === '["archive(0)","archive(1)","archive(2)","archive(5)","archive(10)","archive(20)","archive(80)"]' && !ordered.more, `the enabled candidates are not in reading order: ${JSON.stringify(ordered.enabled)}`);
  const cap = SIMULATION_LIMITS.enabledPerEvent;
  const capped = enabledIn(Array.from({ length: cap + 5 }, (_, index) => cap + 4 - index));
  assert(capped.enabled?.length === cap && capped.enabled[0].label === "archive(0)" && capped.enabled[cap - 1].label === `archive(${cap - 1})` && capped.more === 5, `the first ${cap} candidates were not the ones listed: ${capped.enabled?.[0]?.label} … ${capped.enabled?.at(-1)?.label}, ${capped.more} more`);
  let broken = false;
  try {
    readSimulationTrace(trace({ ...base, cand: [true], grd: [true] }), module, model, steps);
  } catch {
    broken = true;
  }
  assert(broken, "a trace with the wrong number of steps was accepted");
}

/** Checks on the fixture checkout that need no Quint: candidates of compound types, errors mapped back, a type too large. */
async function fixtureChecks(repo: string): Promise<void> {
  const loaded = loadLiterateSpecs(repo);
  const spec = (name: string) => {
    const found = loaded.specs.find((item) => item.moduleName === name);
    assert(found, `the fixture lost its ${name} spec`);
    return found;
  };

  // A record parameter's candidates: its domain and the records of its type in the state.
  const rich = synthesizeSimulationModule(simulationModel(spec("rich")), []).code.split("\n");
  for (const line of [
    '  pure def __sim_args_0(__s: State): Set[(int, str)] = tuples(Set(-1, 0, 1, 5).union(__sim_vals_0(__s)), Set("a", "b", "none").union(__sim_vals_1(__s)))',
    '  pure def __sim_args_1(__s: State): Set[Item] = tuples(Set(-1, 0, 1, 5), Set("a", "b", "none")).map(__d0 => { id: __d0._1, label: __d0._2 }).union(__sim_vals_2(__s))',
  ]) assert(rich.includes(line), `the rich module lacks: ${line.trim()}`);

  // Quint's errors, mapped back: the first one is the message; every place, quoted line and
  // underline points at the Markdown, the indent trim() took from a block's first line included.
  const indented = spec("indented");
  const module = synthesizeSimulationModule(simulationModel(indented), []);
  const code = module.code.split("\n");
  const raw = indented.raw.split("\n");
  const source: ModuleSource = { place: "indented.qnt", spec: indented, lines: module.sourceLines, generated: "the generated simulator" };
  const placeOf = (token: string) => {
    const row = code.findIndex((line) => line.includes(token) && !line.includes("__sim"));
    const at = module.sourceLines[row];
    assert(at, `${token} has no spec line`);
    return { token, row: row + 1, column: code[row].indexOf(token) + 1, line: at.line, markdown: raw[at.line - 1].indexOf(token) + 1 };
  };
  const first = placeOf("State = {");
  const second = placeOf("initial");
  assert(first.markdown === 10 && second.markdown === 14 && first.column !== first.markdown && second.column !== second.markdown, `the fixture no longer moves columns: ${JSON.stringify([first, second])}`);
  const quote = (place: { token: string; row: number; column: number }) => [`  at /quint-work/indented.qnt:${place.row}:${place.column}`, `  ${place.row}: ${code[place.row - 1]}`, `${" ".repeat(`  ${place.row}: `.length + place.column - 1)}${"^".repeat(place.token.length)}`];
  const error = (name: string, place: { token: string; row: number; column: number }) => [` Error [QNT404]: Name '${name}' not found`, "", ...quote(place)];
  const failure = describeQuintFailure([...error("first", first), ...error("second", second), "error: parsing failed"].join("\n"), [{ path: "/quint-work", as: "" }], [source], "exit 1");
  assert(failure.message === `Quint rejected the spec or the simulator generated from it: Name 'first' not found (${indented.file}:${first.line}:${first.markdown})`, `the message is not the first error at its Markdown place: ${failure.message}`);
  const detail = failure.detail.split("\n");
  for (const place of [first, second]) {
    const label = `  ${place.line}: `;
    const quoted = detail.indexOf(`${label}${raw[place.line - 1]}`);
    assert(detail.includes(`  at ${indented.file}:${place.line}:${place.markdown}`) && quoted !== -1, `the place or the quoted line of ${place.token} is not the Markdown's: ${failure.detail}`);
    assert(detail[quoted + 1] === `${" ".repeat(label.length + place.markdown - 1)}${"^".repeat(place.token.length)}`, `the underline is not under ${place.token}: ${failure.detail}`);
  }
  const generatedRow = code.findIndex((line) => line.includes("__sim_s0")) + 1;
  const generated = describeQuintFailure(` Error [QNT000]: Broken\n  at /quint-work/indented.qnt:${generatedRow}:3\n  ${generatedRow}: ${code[generatedRow - 1]}\n    ^`, [{ path: "/quint-work", as: "" }], [source], "exit 1");
  assert(generated.message === "Quint rejected the spec or the simulator generated from it: Broken" && generated.detail.includes(`at the generated simulator (line ${generatedRow})`) && generated.detail.includes(code[generatedRow - 1]), `a place in the generated code was mapped wrongly: ${JSON.stringify(generated)}`);
  // Past 20 lines the detail keeps the start, where the first error is, not the end.
  const many = describeQuintFailure(Array.from({ length: 12 }, (_, index) => error(`n${index}`, second)).flat().join("\n"), [{ path: "/quint-work", as: "" }], [source], "exit 1");
  const manyLines = many.detail.split("\n");
  assert(many.message === `Quint failed: Name 'n0' not found (${indented.file}:${second.line}:${second.markdown})` && manyLines.length === 20 && manyLines[0] === " Error [QNT404]: Name 'n0' not found" && many.detail.includes("… 29 more lines"), `a long output lost its first error: ${JSON.stringify(many)}`);

  // A spec whose types double at each level: modelled at once, the event that takes one left unsupported.
  const started = performance.now();
  const big = simulationModel(spec("doubling"));
  const bigModule = synthesizeSimulationModule(big, []);
  const answer = await simulate(repo, "sim-fixture", "doubling", "", { quint: null });
  const elapsed = performance.now() - started;
  assert(elapsed < 3_000, `a spec of doubling aliases took ${Math.round(elapsed)} ms to model`);
  assert(big.events.find((event) => event.name === "poke")?.unsupported?.includes("has no domain to pick from") && big.events.find((event) => event.name === "bump")?.unsupported === undefined, `the doubling events are wrong: ${JSON.stringify(big.events)}`);
  assert(bigModule.code.length < 100_000 && answer.status === 200 && answer.body.status === "unavailable", `the doubling spec was not answered: ${answer.status} ${bigModule.code.length}`);
}

type Answer = { status: number; type: string; text: string; body: Record<string, any> };

function get(port: number, path: string, headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { text += chunk; });
      res.on("end", () => {
        let body: Record<string, any> = {};
        try {
          body = JSON.parse(text);
        } catch {
          body = {};
        }
        resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"] ?? ""), text, body });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

async function startAtlas(workspace: string): Promise<{ port: number; pid: number; stop: () => Promise<void> }> {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "atlas", "--port", "0"], { cwd: ROOT, env: { ...process.env, CI_ROOT: workspace }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the console did not start within 10 seconds: ${output}`)), 10_000);
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
      const match = /http:\/\/127\.0\.0\.1:(\d+)/u.exec(output);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.stderr.on("data", (chunk) => { output += String(chunk); });
    child.once("exit", () => { clearTimeout(timer); reject(new Error(`the console exited: ${output}`)); });
  });
  return {
    port,
    pid: child.pid ?? 0,
    stop: () => new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", () => resolve());
      child.kill("SIGTERM");
    }),
  };
}

/** The simulator's own checks; returns what it skipped. */
export async function specSimulateChecks(): Promise<string[]> {
  typeChecks();
  moduleChecks();
  const skipped: string[] = [];
  // The Quint the simulator runs: this store's own.
  const quint = simulatorQuint();
  // Temporary folders are named after the process that made them, so another process
  // simulating at the same time (a second test run, say) does not fail this check.
  const leftovers = () => new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("agent-sync-simulate-")));
  const before = leftovers();
  const ours = [process.pid];
  const workspace = mkdtempSync(join(tmpdir(), "spec-simulate-test-"));
  const paths = [ROOT, homedir(), tmpdir(), realpathSync(tmpdir()), workspace, realpathSync(workspace)];
  const history = (steps: unknown) => Buffer.from(JSON.stringify(steps), "utf8").toString("base64url");
  try {
    const repo = fixtureRepo(workspace, "sim-fixture");
    // A clone can carry a node_modules/.bin/quint of its own; opening its spec must not run it.
    const mark = join(workspace, "checkout-quint-ran");
    if (process.platform !== "win32") plantQuint(repo, mark);
    assert(quint !== join(repo, "node_modules", ".bin", "quint"), "the simulator would run the checkout's Quint");
    const notes = loadLiterateSpecs(repo).specs.find((spec) => spec.moduleName === "notes")!;
    const firstCode = notes.rules.flatMap((rule) => rule.quintBlocks)[0].startLine;
    const firstLine = notes.raw.split("\n")[firstCode - 1];
    await fixtureChecks(repo);

    // Without Quint the dock says so, with the pinned install command, and offers no event.
    const missing = await simulate(repo, "sim-fixture", "notes", "", { quint: null });
    assert(missing.status === 200 && missing.body.status === "unavailable" && (missing.body.quint as any)?.install === quintInstallCommand(), `missing Quint was not reported: ${JSON.stringify(missing.body)}`);
    assert((missing.body.events as any[]).every((event) => !("enabled" in event)), "events were offered without Quint");
    const plain = await simulate(repo, "sim-fixture", "plain", "", { quint: null });
    assert(plain.status === 200 && plain.body.machine === false && String(plain.body.message).includes("no state machine"), "a spec without a state machine was not explained");
    for (const id of ["nope", "spec/notes/index.md", "../notes", "", undefined]) {
      const answer = await simulate(repo, "sim-fixture", id, "", { quint: null });
      assert(answer.status === 404, `spec ${String(id)} answered ${answer.status}`);
    }

    if (process.platform !== "win32") {
      // Quint's output reaches the dock without a path on this machine, at the spec's own line.
      const fails = join(workspace, "quint-fails");
      writeFileSync(fails, '#!/bin/sh\nfor last; do :; done\necho "Error [QNT510]: Out of bounds at $last:2:3" >&2\necho "  at $PWD/x.js:1:1 and $HOME/elsewhere/y.ts:9:9" >&2\necho "error: Runtime error" >&2\nexit 1\n');
      chmodSync(fails, 0o755);
      const failed = await simulate(repo, "sim-fixture", "notes", history([["add"]]), { quint: fails });
      // Column 3 of the module's line 2 is the first character of the spec's first code line.
      const column = firstLine.length - firstLine.trimStart().length + 1;
      assert(failed.status === 422 && failed.body.message === `Quint stopped with a runtime error: Out of bounds at spec/notes/index.md:${firstCode}:${column}`, `Quint's error was not mapped to the spec: ${JSON.stringify(failed.body)}`);
      noPaths(JSON.stringify(failed.body), "a Quint error", paths);
      const slow = join(workspace, "quint-slow");
      writeFileSync(slow, "#!/bin/sh\nsleep 5\n");
      chmodSync(slow, 0o755);
      const first = simulate(repo, "sim-fixture", "notes", "", { quint: slow, timeoutMs: 1_500 });
      const second = simulate(repo, "sim-fixture", "notes", "", { quint: slow, timeoutMs: 1_500 });
      const third = await simulate(repo, "sim-fixture", "notes", "", { quint: slow, timeoutMs: 1_500 });
      assert(third.status === 429, `a third simulation at once answered ${third.status}`);
      const [one, two] = await Promise.all([first, second]);
      assert(one.status === 504 && two.status === 504 && String(one.body.message).includes("did not finish within 1.5 s"), `a slow Quint was not stopped: ${JSON.stringify(one.body)}`);
    }

    if (quint) {
      // The notes blueprint, step by step, with the spec's own Quint semantics.
      const run = async (spec: string, steps: unknown[]): Promise<{ status: number; body: Record<string, any> }> => simulate(repo, "sim-fixture", spec, history(steps));
      const holds = (body: Record<string, any>, list: "invariants" | "goals") => Object.fromEntries((body[list] as any[]).map((item) => [item.name, item.holds]));
      const enabled = (body: Record<string, any>) => Object.fromEntries((body.events as any[]).map((event) => [event.name, (event.enabled as any[]).map((candidate) => candidate.label)]));
      const three = await run("notes", [["add"], ["add"], ["archive", 1]]);
      assert(three.status === 200 && three.body.status === "ok", `add, add, archive(1) failed: ${JSON.stringify(three.body)}`);
      assert(Object.values(holds(three.body, "invariants")).every((value) => value === true), "an invariant failed after add, add, archive(1)");
      assert(holds(three.body, "goals").sometimesArchived === true && holds(three.body, "goals").sometimesFull === false, "the goals after add, add, archive(1) are wrong");
      assert(JSON.stringify(enabled(three.body)) === '{"add":["add"],"archive":["archive(2)"]}', `the enabled events after add, add, archive(1) are wrong: ${JSON.stringify(enabled(three.body))}`);
      assert(JSON.stringify(three.body.steps.map((step: any) => step.label)) === '["add","add","archive(1)"]' && three.body.state.kind === "record", "the steps or the state were not reported");
      const full = await run("notes", [["add"], ["add"], ["add"]]);
      assert(full.status === 200 && enabled(full.body).add.length === 0 && holds(full.body, "goals").sometimesFull === true, "add is still enabled at the cap");
      const over = await run("notes", [["add"], ["add"], ["add"], ["add"]]);
      assert(over.status === 400 && over.body.step === 4 && String(over.body.message).includes("is not enabled: canAdd is false"), `a disabled add was applied: ${JSON.stringify(over.body)}`);
      const twice = await run("notes", [["add"], ["archive", 1], ["archive", 1]]);
      assert(twice.status === 400 && twice.body.step === 3, "a note was archived twice");
      const stranger = await run("notes", [["archive", 7]]);
      assert(stranger.status === 400 && stranger.body.step === 1 && String(stranger.body.message).includes("not one of the events offered"), "an argument outside the candidates was applied");

      // Candidates from a list of records, a map, a tuple and a variant's value; an argument
      // the server offered is accepted back as it came.
      const stashed = await run("rich", [["stash", 5, "none"]]);
      assert(stashed.status === 200, `the rich spec failed: ${JSON.stringify(stashed.body)}`);
      const drop = (stashed.body.events as any[]).find((event) => event.name === "drop");
      assert(JSON.stringify(drop.enabled) === '[{"args":[{"id":5,"label":"none"}],"label":"drop({ id: 5, label: \\"none\\" })"}]', `the drop candidates are wrong: ${JSON.stringify(drop.enabled)}`);
      const mode = (stashed.body.state.fields as any[]).find(([name]) => name === "mode")[1];
      assert(mode.kind === "variant" && mode.tag === "Busy" && mode.value.value === "5", "the variant in the state was reported wrongly");
      const dropped = await run("rich", [["stash", 5, "none"], ["drop", ...drop.enabled[0].args]]);
      assert(dropped.status === 200 && (dropped.body.steps as any[])[1].label === 'drop({ id: 5, label: "none" })', "an offered argument was not accepted back");

      // A runtime error in a step comes back at the spec line, with no path on this machine.
      const crashed = await run("crash", [["pop"]]);
      const popLine = CRASH.split("\n").findIndex((line) => line.startsWith("pure def pop")) + 1;
      assert(crashed.status === 422 && new RegExp(`^Quint stopped with a runtime error: Out of bounds.* \\(spec/crash\\.md:${popLine}:\\d+\\)$`, "u").test(String(crashed.body.message)), `the runtime error was not reported at the spec line ${popLine}: ${JSON.stringify(crashed.body)}`);
      noPaths(JSON.stringify(crashed.body), "a runtime error", paths);
      // A spec Quint rejects: the first error, at the Markdown line and column of the name.
      const typo = await run("typo", []);
      const typoLines = TYPO.split("\n");
      const typoLine = typoLines.findIndex((line) => line.includes("+ missing }")) + 1;
      const typoColumn = typoLines[typoLine - 1].indexOf("missing") + 1;
      assert(typo.status === 422 && typo.body.message === `Quint rejected the spec or the simulator generated from it: Name 'missing' not found (spec/typo.md:${typoLine}:${typoColumn})`, `the first Quint error was not reported at its Markdown place: ${JSON.stringify(typo.body)}`);
      assert(String(typo.body.detail).split("\n")[0].includes("Name 'missing' not found") && String(typo.body.detail).includes(`  ${typoLine}: ${typoLines[typoLine - 1]}`), `the detail does not start with the first error at the Markdown line: ${typo.body.detail}`);
      noPaths(JSON.stringify(typo.body), "a Quint rejection", paths);
      const timedOut = await simulate(repo, "sim-fixture", "notes", "", { timeoutMs: 1 });
      assert(timedOut.status === 504, `a Quint run past its time limit answered ${timedOut.status}`);
    } else {
      skipped.push("the simulator against Quint (quint is not installed)");
    }

    // The route: read-only, behind the console's own checks and the page token, since it runs
    // Quint, and never a path in an answer.
    const atlas = await startAtlas(workspace);
    ours.push(atlas.pid);
    try {
      const page = await get(atlas.port, "/");
      const token = /<meta name="agent-atlas-token" content="([A-Za-z0-9_-]+)" \/>/u.exec(page.text)?.[1];
      assert(page.status === 200 && token, "the console page carries no token");
      const fromPage = { [TOKEN_HEADER]: token };
      const route = (query: string, headers: Record<string, string> = fromPage) => get(atlas.port, `/api/console/simulate?${query}`, headers);
      const answers: Answer[] = [];
      const expect = async (query: string, status: number, what: string, headers?: Record<string, string>): Promise<Answer> => {
        const answer = await route(query, headers);
        answers.push(answer);
        assert(answer.status === status, `${what} answered ${answer.status}, not ${status}: ${answer.text.slice(0, 200)}`);
        return answer;
      };
      await expect("repo=nope&spec=notes", 404, "an unknown repository");
      await expect("repo=sim-fixture&spec=nope", 404, "an unknown spec");
      await expect(`repo=sim-fixture&spec=${encodeURIComponent("spec/notes/index.md")}`, 404, "a spec named by its path");
      await expect(`repo=sim-fixture&spec=${encodeURIComponent("../../etc/passwd")}`, 404, "a spec named by a traversal");
      await expect("repo=self&spec=notes", 404, "a blueprint's spec through the store itself");
      await expect(`repo=sim-fixture&spec=notes&history=${"A".repeat(SIMULATION_LIMITS.historyChars + 1)}`, 400, "an oversized history");
      await expect("repo=sim-fixture&spec=notes&history=not*base64", 400, "a malformed history");
      await expect(`repo=sim-fixture&spec=notes&history=${history({ add: 1 })}`, 400, "a history that is not a list");
      await expect(`repo=sim-fixture&spec=notes&history=${history([["nope"]])}`, 400, "an unknown event");
      await expect("repo=sim-fixture&spec=plain", 200, "a spec without a state machine");
      await expect("repo=sim-fixture&spec=notes", 403, "a request without the page token", {});
      await expect("repo=sim-fixture&spec=notes", 403, "a request with another token", { [TOKEN_HEADER]: `${token}x` });
      await expect("repo=sim-fixture&spec=notes", 403, "a cross-site request", { ...fromPage, "sec-fetch-site": "cross-site" });
      if (quint) {
        const ok = await expect(`repo=sim-fixture&spec=notes&history=${history([["add"], ["add"], ["archive", 1]])}`, 200, "add, add, archive(1)");
        assert(ok.body.status === "ok" && ok.type.includes("application/json"), "the route did not simulate");
        const refused = await expect(`repo=sim-fixture&spec=notes&history=${history([["add"], ["add"], ["add"], ["add"]])}`, 400, "a disabled event");
        assert(String(refused.body.message).includes("not enabled"), "the refusal does not say why");
        await expect(`repo=sim-fixture&spec=crash&history=${history([["pop"]])}`, 422, "a runtime error");
      } else {
        const unavailable = await expect("repo=sim-fixture&spec=notes", 200, "a simulation without Quint");
        assert(unavailable.body.status === "unavailable", "the route did not report missing Quint");
      }
      for (const answer of answers) noPaths(answer.text, "a simulate answer", paths);
    } finally {
      await atlas.stop();
    }
    assert(!existsSync(mark), "the simulator ran the checkout's node_modules/.bin/quint");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
  const left = [...leftovers()].filter((name) => !before.has(name) && ours.some((pid) => name.startsWith(`agent-sync-simulate-${pid}-`)));
  assert(left.length === 0, `the simulator left temporary folders: ${left.join(", ")}`);
  return skipped;
}
