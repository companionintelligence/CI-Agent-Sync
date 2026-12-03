// Checks for the simulator behind the console's States lens (src/spec-simulate.ts): the types,
// literals and candidates it derives from a spec, the module it generates, the history it
// accepts, how it reads Quint's trace, and GET /api/console/simulate end to end. The checks
// that need Quint run when it is installed and are reported as skipped otherwise.

import { spawn } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, readYaml } from "./core.ts";
import { QUINT_PINNED, resolveQuint } from "./quint-ir.ts";
import { loadLiterateSpecs } from "./spec-literate.ts";
import {
  SIMULATION_LIMITS,
  argumentJson,
  decodeHistory,
  encodeHistory,
  parseQuintType,
  quintInstallCommand,
  quintLiteral,
  readSimulationTrace,
  simulate,
  simulationModel,
  stateTree,
  synthesizeSimulationModule,
  typeKey,
  valuesOfType,
  withoutPaths,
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

/** A checkout the workspace scan lists: a .git folder, the notes blueprint's spec and the fixtures. */
function fixtureRepo(root: string, name: string, quint?: string): string {
  const repo = join(root, name);
  mkdirSync(join(repo, ".git"), { recursive: true });
  cpSync(NOTES_SPEC, join(repo, "spec"), { recursive: true });
  writeFileSync(join(repo, "spec", "rich.md"), RICH);
  writeFileSync(join(repo, "spec", "crash.md"), CRASH);
  writeFileSync(join(repo, "spec", "plain.md"), PLAIN);
  if (quint) {
    mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
    symlinkSync(quint, join(repo, "node_modules", ".bin", "quint"));
  }
  return repo;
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
  assert(module.sourceLines[1] === firstCode && module.sourceLines[0] === undefined, "the module's lines do not map back to the spec");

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
  let broken = false;
  try {
    readSimulationTrace(trace({ ...base, cand: [true], grd: [true] }), module, model, steps);
  } catch {
    broken = true;
  }
  assert(broken, "a trace with the wrong number of steps was accepted");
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
  const quint = resolveQuint(ROOT);
  // Temporary folders are named after the process that made them, so another process
  // simulating at the same time (a second test run, say) does not fail this check.
  const leftovers = () => new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("agent-sync-simulate-")));
  const before = leftovers();
  const ours = [process.pid];
  const workspace = mkdtempSync(join(tmpdir(), "spec-simulate-test-"));
  const paths = [ROOT, homedir(), tmpdir(), realpathSync(tmpdir()), workspace, realpathSync(workspace)];
  const history = (steps: unknown) => Buffer.from(JSON.stringify(steps), "utf8").toString("base64url");
  try {
    const repo = fixtureRepo(workspace, "sim-fixture", quint);
    const notes = loadLiterateSpecs(repo).specs.find((spec) => spec.moduleName === "notes")!;
    const firstCode = notes.rules.flatMap((rule) => rule.quintBlocks)[0].startLine;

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
      assert(failed.status === 422 && failed.body.message === `Quint stopped with a runtime error: Out of bounds at spec/notes/index.md:${firstCode}:3`, `Quint's error was not mapped to the spec: ${JSON.stringify(failed.body)}`);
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
      const timedOut = await simulate(repo, "sim-fixture", "notes", "", { timeoutMs: 1 });
      assert(timedOut.status === 504, `a Quint run past its time limit answered ${timedOut.status}`);
    } else {
      skipped.push("the simulator against Quint (quint is not installed)");
    }

    // The route: read-only, behind the console's own checks, and never a path in an answer.
    const atlas = await startAtlas(workspace);
    ours.push(atlas.pid);
    try {
      const route = (query: string, headers?: Record<string, string>) => get(atlas.port, `/api/console/simulate?${query}`, headers);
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
      await expect("repo=sim-fixture&spec=notes", 403, "a cross-site request", { "sec-fetch-site": "cross-site" });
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
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
  const left = [...leftovers()].filter((name) => !before.has(name) && ours.some((pid) => name.startsWith(`agent-sync-simulate-${pid}-`)));
  assert(left.length === 0, `the simulator left temporary folders: ${left.join(", ")}`);
  return skipped;
}
