// A broken rule's run, again: GET /api/console/replay. The store's own Quint runs the seed
// the check recorded, for one sample, on the traceable module the check ran
// (src/spec-pipeline.ts), and the trace's actions and picks become a history the console's
// simulator accepts. Reads only: Quint runs in a temporary folder.

import { readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeWorkFolder, removeWorkFolder, runCommandAsync, safeDetail } from "./core.ts";
import { itfAction, itfPicks, parseItfTrace, type ItfState, type ItfValue } from "./itf.ts";
import { SEED, quintEnv } from "./quint-ir.ts";
import { pickedRepo, refused } from "./repo-status.ts";
import { SPEC_CONFIG_FILES, unreadable } from "./repo-paths.ts";
import { loadLiterateSpecs } from "./spec-literate.ts";
import { CHECK_STEPS, analyzeAndSynthesizeQuintModule, hasQuint, layOutModules, type ArgSource, type SynthesizedModule } from "./spec-pipeline.ts";
import { SIMULATION_LIMITS, argumentJson, decodeHistory, describeQuintFailure, encodeHistory, parseQuintType, quintInstallCommand, runSimulation, simulationModel, simulatorQuint, takeQuintSlot, withoutPaths } from "./spec-simulate.ts";
import type { Move, ReplayPayload, StatusError } from "./status-contract.ts";

type Reply = { status: number; body: ReplayPayload | StatusError };

/** `quint` overrides simulatorQuint (null: as if Quint were missing); the route leaves it unset. */
export type ReplayOptions = { quint?: string | null; timeoutMs?: number };

const MODULE = /^[A-Za-z0-9_.-]{1,120}$/u;

/** The value a trace holds for one parameter, found where the step bound it. */
function bound(source: ArgSource, picks: Record<string, ItfValue | undefined>): ItfValue | undefined {
  if ("pick" in source) return picks[source.pick];
  if ("fixed" in source) return source.fixed === "Set" ? new Set<ItfValue>() : source.fixed === "List" ? [] : new Map<ItfValue, ItfValue>();
  const all = (sources: ReadonlyArray<ArgSource>): ItfValue[] | undefined => {
    const values = sources.map((item) => bound(item, picks));
    return values.every((value) => value !== undefined) ? (values as ItfValue[]) : undefined;
  };
  if ("items" in source) return all(source.items);
  const values = all(source.fields.map((field) => field.source));
  return values && Object.fromEntries(source.fields.map((field, index) => [field.name, values[index]]));
}

/** The events of a trace after its initial state, each with its arguments as the simulator takes them. */
export function traceHistory(states: ReadonlyArray<ItfState>, synth: SynthesizedModule): Move[] {
  return states.slice(1).map((state, index) => {
    const action = itfAction(state);
    const event = synth.events.find((item) => item.action !== undefined && item.action === action);
    if (!event) throw new Error(`step ${index + 1} takes ${action ?? "no action"}, which the step does not offer`);
    const picks = itfPicks(state);
    const args = event.params.map((param, position) => {
      const value = bound(event.sources![position], picks);
      const json = value === undefined ? undefined : argumentJson(value, parseQuintType(param.type, synth.typeMap));
      if (json === undefined) throw new Error(`step ${index + 1}: the trace holds no ${param.name} the simulator can take`);
      return json;
    });
    return [event.name, ...args];
  });
}

function summary(steps: number, reproduced: boolean): string {
  if (!reproduced) return "The run no longer breaks the rule: the spec or Quint changed since the check.";
  if (steps === 0) return "The initial state breaks the rule.";
  return steps === 1 ? "1 step from the initial state breaks the rule." : `${steps} steps from the initial state break the rule.`;
}

/** Run `seed` again on the module `specId`, and say whether `property` still breaks. */
export async function replay(repo: string, specId: unknown, property: unknown, seed: unknown, options: ReplayOptions = {}): Promise<Reply> {
  try {
    return await replayOrThrow(repo, specId, property, seed, options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return refused(500, `The replay failed: ${safeDetail(withoutPaths(message, [{ path: repo, as: "" }, { path: tmpdir(), as: "" }]), 300)}`);
  }
}

async function replayOrThrow(repo: string, specId: unknown, property: unknown, seed: unknown, options: ReplayOptions): Promise<Reply> {
  const settings = unreadable(repo, SPEC_CONFIG_FILES);
  if (settings) return refused(403, `${settings.reason}, so no spec here is read`);
  const loaded = loadLiterateSpecs(repo);
  const matches = typeof specId === "string" && MODULE.test(specId) ? loaded.specs.filter((item) => item.moduleName === specId) : [];
  if (matches.length === 0) return refused(404, "No such spec in this repository");
  if (matches.length > 1) return refused(409, `Two specs define the module ${specId}; fix the spec issue first.`);
  const spec = matches[0];
  const traced = analyzeAndSynthesizeQuintModule(spec, { traceable: true });
  const invariant = traced.hasMachine ? traced.alwaysInvs.find((item) => item.name === property) : undefined;
  if (!invariant) return refused(400, "Only a broken rule has a run to replay: name an always rule of this spec that the check runs.");
  if (typeof seed !== "string" || !SEED.test(seed)) return refused(400, "A seed is 0x and up to 16 hex digits, or up to 19 decimal digits.");
  const quint = options.quint === undefined ? simulatorQuint() : options.quint ?? undefined;
  if (!quint) return refused(500, `Quint is not installed with CI Agent Sync or on PATH, so the run cannot be replayed. Install it in the CI Agent Sync folder with ${quintInstallCommand()}`);
  const release = takeQuintSlot();
  if (!release) return refused(429, "Other simulations are running; try again in a moment.");
  const timeoutMs = options.timeoutMs ?? SIMULATION_LIMITS.timeoutMs;
  const work = makeWorkFolder(`agent-sync-replay-${process.pid}-`);
  try {
    const module = layOutModules(loaded.config.specDir, loaded.specs.filter(hasQuint), work).find((item) => item.spec.file === spec.file)!;
    const tracePath = join(work, "replay.itf.json");
    // The default backend, as the check runs: the seed reproduces its run there.
    const result = await runCommandAsync(
      quint,
      ["run", `--seed=${seed}`, "--max-samples=1", `--max-steps=${CHECK_STEPS}`, `--invariant=${invariant.invName}`, "--mbt", `--out-itf=${tracePath}`, "--verbosity=0", module.absQnt],
      { cwd: dirname(module.absQnt), timeoutMs, maxBuffer: SIMULATION_LIMITS.outputBytes, env: quintEnv() },
    );
    if (result.timedOut) return refused(504, `Quint did not finish within ${timeoutMs / 1000} s.`);
    if (result.outputTruncated) return refused(422, `Quint printed more than ${SIMULATION_LIMITS.outputBytes / 1024} KB and was stopped.`);
    let size = -1;
    try {
      size = statSync(tracePath).size;
    } catch {
      // no trace: Quint stopped first
    }
    if (size < 0) {
      const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
      return refused(422, describeQuintFailure(output, [{ path: work, as: "" }, { path: repo, as: "" }], [], `exit ${result.exitCode ?? result.errorCode ?? "unknown"}`).message);
    }
    if (size > SIMULATION_LIMITS.traceBytes) return refused(422, `The traced run is larger than ${SIMULATION_LIMITS.traceBytes / 1024 / 1024} MB.`);
    const history = traceHistory(parseItfTrace(readFileSync(tracePath, "utf8")).states, module.synth);

    // Broken again only when the simulator, stepping the history, finds the rule false.
    const model = simulationModel(spec);
    const decoded = decodeHistory(encodeHistory(history), model);
    if (!decoded.ok) return refused(422, `The simulator cannot take this run: ${decoded.error}`);
    const stepped = await runSimulation(model, decoded.steps, { quint, repo, loaded, timeoutMs });
    if (!stepped.ok) return refused(stepped.status, stepped.error);
    const reproduced = stepped.report.ok && stepped.report.invariants.some((item) => item.name === invariant.name && item.holds === false);
    const rule = spec.rules.find((item) => item.declarations.some((decl) => decl.name === invariant.name && decl.role === "always"));
    return { status: 200, body: { status: "ok", spec: spec.moduleName, rule: rule?.key ?? invariant.name, property: invariant.name, seed, history, reproduced, message: summary(history.length, reproduced) } };
  } finally {
    removeWorkFolder(work);
    release();
  }
}

/** GET /api/console/replay. */
export async function replayRoute(id: string | null, spec: string | null, property: string | null, seed: string | null): Promise<Reply> {
  const picked = pickedRepo(id);
  return "body" in picked ? picked : replay(picked.path, spec, property, seed);
}
