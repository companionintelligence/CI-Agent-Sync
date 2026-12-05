// The run log: one JSON line per check event, shared by every CI Agent Sync process on
// this machine. `agentctl spec check` and the console's Run check button append a
// check.started line before a check runs and a check.finished line when it ends, and the
// console's server follows the file (src/run-events.ts), so a check started in a terminal
// shows up in an open console.
//
// The log lives in the state folder: $CI_AGENT_SYNC_STATE, else $XDG_STATE_HOME/ci-agent-sync,
// else ~/.local/state/ci-agent-sync. The folder is created 0700 and the file 0600, because
// a record names the repository's absolute path. Each record is written with one append,
// and past MAX_RUN_LOG_BYTES the file moves to runs.jsonl.1. Writing the log never fails a
// check: every write problem is swallowed and reported as `false`.

import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export const RUN_LOG_FILE = "runs.jsonl";
/** Past this size the log moves to runs.jsonl.1, replacing the older one, and starts again. */
export const MAX_RUN_LOG_BYTES = 2 * 1024 * 1024;
/** No record is longer than this; the server ignores a longer line. */
export const MAX_RECORD_BYTES = 32 * 1024;
const MAX_REASON = 600;
const MAX_ACTION = 2_000;
const MAX_STAGES = 20;
/** More than fit in one line: fitRecord keeps as many failed properties as the line holds. */
const MAX_RULES = 500;
/** More than fit in one line, as MAX_RULES. */
const MAX_CHECKS = 500;
const MAX_MODULES = 500;
// A rotation lock older than this was left by a process that died while rotating.
const ROTATE_LOCK_STALE_MS = 5_000;

export type RunEventType = "check.started" | "check.finished";
/** How a check ended. `stopped` means it was interrupted before it finished. */
export type RunStatus = "ok" | "error" | "stopped";
export type RunStage = { stage: string; status: string; reason: string };
export type RunNext = { stage?: string; action: string };
/** A property that did not hold (src/spec-pipeline.ts), with the seed that runs a broken one again. */
export type RunRule = { spec: string; decl: string; kind: string; status: string; seed?: string; detail: string };
/**
 * A registry result of a terminal check (src/verification.ts). An entry's own result names its
 * gate: an advisory entry that failed or did not run is `warn`, which does not fail the check.
 */
export type RunCheck = { id: string; status: string; detail: string; command?: string; gate?: string };

export type RunRecord = {
  v: 1;
  type: RunEventType;
  /** Shared by a run's started and finished records. */
  run: string;
  pid: number;
  at: string;
  /** The checked repository's absolute path, symbolic links resolved. */
  repo: string;
  source: "cli" | "console";
  /** The console tab that started the run, so that tab can tell its own run apart. */
  tab?: string;
  frozen?: boolean;
  status?: RunStatus;
  stages?: RunStage[];
  next?: RunNext;
  duration_ms?: number;
  // What the repository status reads (src/repo-status.ts). Records written before it have none.
  /** The properties that did not hold, in the order they ran. */
  rules?: RunRule[];
  /** Some failed properties are missing from `rules`: it held no more. */
  rules_cut?: boolean;
  checks?: RunCheck[];
  /**
   * In place of `checks` for a check of part of the registry (--only, --tool or --changed-from):
   * the results of the entries it ran, and every other registry, acceptance or toolchain line
   * that failed.
   */
  partial?: RunCheck[];
  /** How many registry results the run had, by status, when `checks` or `partial` holds only some. */
  check_totals?: Record<string, number>;
  /** The model stage ran Quint's typecheck and it passed. */
  typechecked?: boolean;
  /** src/spec-fingerprint.ts: what the check looked at. */
  fingerprint?: string;
  /**
   * Each spec file's digest as the check judged it (judgedDigests in src/spec-pipeline.ts). It
   * stays, emptied if it must, so an entry left out never reads as judged.
   */
  modules?: Record<string, string>;
  samples?: number;
  steps?: number;
};

/** The folder that holds the run log. */
export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CI_AGENT_SYNC_STATE) return resolve(env.CI_AGENT_SYNC_STATE);
  // The XDG spec ignores a relative XDG_STATE_HOME.
  if (env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME)) return join(env.XDG_STATE_HOME, "ci-agent-sync");
  return join(homedir(), ".local", "state", "ci-agent-sync");
}

export function runLogPath(dir: string = stateDir()): string {
  return join(dir, RUN_LOG_FILE);
}

/** Whether a process with this id runs. EPERM means it runs as another user. */
export function processAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The path with symbolic links resolved, or the absolute path when it cannot be resolved. */
export function canonicalRepo(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function clip(text: unknown, limit: number): string {
  const value = String(text ?? "");
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

/** Stages as the log keeps them: three short strings each, at most MAX_STAGES. */
export function logStages(stages: ReadonlyArray<{ stage: string; status: string; reason: string }>): RunStage[] {
  return stages.slice(0, MAX_STAGES).map((stage) => ({ stage: clip(stage.stage, 40), status: clip(stage.status, 20), reason: clip(stage.reason, MAX_REASON) }));
}

export function logNext(next: { stage?: string; action: string } | undefined): RunNext | undefined {
  if (!next || typeof next.action !== "string") return undefined;
  return { ...(next.stage ? { stage: clip(next.stage, 40) } : {}), action: clip(next.action, MAX_ACTION) };
}

/** The failures among a check's properties, as the log keeps them, and whether some did not fit. */
function logRules(properties: ReadonlyArray<RunRule>): { rules: RunRule[]; rules_cut?: boolean } {
  const failed = properties.filter((property) => property.status !== "holds");
  const rules = failed.slice(0, MAX_RULES).map((rule) => ({ spec: clip(rule.spec, 200), decl: clip(rule.decl, 120), kind: clip(rule.kind, 20), status: clip(rule.status, 20), ...(rule.seed ? { seed: clip(rule.seed, 40) } : {}), detail: clip(rule.detail, 200) }));
  return { rules, ...(failed.length > rules.length ? { rules_cut: true } : {}) };
}

function totalsOf(checks: ReadonlyArray<RunCheck>): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const check of checks) {
    const status = clip(check.status, 20);
    totals[status] = (totals[status] ?? 0) + 1;
  }
  return totals;
}

/** Results that did not pass: failures, and entries whose advisory gate let them fail or go unrun. */
const unpassed = (check: RunCheck): boolean => check.status === "error" || check.status === "warn";

/** Registry results as the log keeps them: errors, then warnings, first, one line of each detail, and the totals when not all are kept. */
function logChecks(checks: ReadonlyArray<RunCheck>): { checks: RunCheck[]; check_totals?: Record<string, number> } {
  const ordered = [...checks.filter((check) => check.status === "error"), ...checks.filter((check) => check.status === "warn"), ...checks.filter((check) => !unpassed(check))];
  const kept = ordered.slice(0, MAX_CHECKS).map((check) => ({ id: clip(check.id, 120), status: clip(check.status, 20), detail: clip(String(check.detail ?? "").split("\n")[0], 200), ...(check.command ? { command: clip(check.command, 200) } : {}), ...(check.gate ? { gate: clip(check.gate, 20) } : {}) }));
  return { checks: kept, ...(kept.length < ordered.length ? { check_totals: totalsOf(ordered) } : {}) };
}

/** The results of a check of part of the registry, kept as logChecks keeps a whole one's. */
function logPartial(results: ReadonlyArray<RunCheck>): { partial: RunCheck[]; check_totals?: Record<string, number> } {
  const { checks: partial, ...totals } = logChecks(results);
  return { partial, ...totals };
}

const logModules = (modules: Readonly<Record<string, string>>): Record<string, string> => Object.fromEntries(Object.entries(modules).slice(0, MAX_MODULES).map(([file, digest]) => [clip(file, 200), clip(digest, 40)]));

const recordBytes = (record: RunRecord): number => Buffer.byteLength(`${JSON.stringify(record)}\n`, "utf8");

/**
 * A finished record that fits in one line (MAX_RECORD_BYTES). The status counts every failed
 * property by its spec, declaration, kind and status, so, each from the end: property details
 * go first, then the words of passing registry results, then those of unpassed ones, then the
 * seeds, then whole registry results (their totals stay), then spec digests, and only then
 * whole properties. What is left, the base record, is always written; only text no check
 * writes could still make it too long, and then its words are cut shorter.
 */
export function fitRecord(record: RunRecord, limit: number = MAX_RECORD_BYTES): RunRecord {
  const copied = (checks: RunCheck[]): RunCheck[] => checks.map((check) => ({ ...check }));
  const fitted: RunRecord = { ...record, ...(record.checks ? { checks: copied(record.checks) } : {}), ...(record.partial ? { partial: copied(record.partial) } : {}), ...(record.rules ? { rules: record.rules.map((rule) => ({ ...rule })) } : {}), ...(record.modules ? { modules: { ...record.modules } } : {}) };
  const rules = fitted.rules ?? [];
  // A record holds the results of a whole-registry check or of a filtered one, never both.
  const checks = fitted.checks ?? fitted.partial ?? [];
  const shed = <T>(items: T[], trim: (item: T) => void): void => {
    for (let at = items.length - 1; at >= 0 && recordBytes(fitted) > limit; at -= 1) trim(items[at]);
  };
  shed(rules, (rule) => {
    rule.detail = "";
  });
  shed(checks, (check) => {
    if (unpassed(check)) return;
    check.detail = "";
    delete check.command;
  });
  shed(checks, (check) => {
    check.detail = clip(check.detail, 60);
    delete check.command;
  });
  shed(rules, (rule) => {
    delete rule.seed;
  });
  while (recordBytes(fitted) > limit && checks.length) {
    fitted.check_totals ??= totalsOf(checks);
    checks.pop();
  }
  const files = Object.keys(fitted.modules ?? {});
  while (recordBytes(fitted) > limit && files.length) delete fitted.modules![files.pop()!];
  while (recordBytes(fitted) > limit && rules.length) {
    rules.pop();
    fitted.rules_cut = true;
  }
  for (const words of [200, 60, 10]) {
    if (recordBytes(fitted) <= limit) break;
    if (fitted.stages) fitted.stages = fitted.stages.map((stage) => ({ ...stage, reason: clip(stage.reason, words) }));
    if (fitted.next) fitted.next = { ...fitted.next, action: clip(fitted.next.action, words) };
  }
  return fitted;
}

/**
 * Move a full log aside. One process rotates at a time, under an exclusive lock file; a
 * process that finds the lock taken appends without rotating, so the file can pass the cap
 * by a few records, but a second rotation never moves the fresh file over the rotated one.
 */
function rotateIfFull(file: string, incoming: number, maxBytes: number): void {
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return;
  }
  if (size + incoming <= maxBytes) return;
  const lock = `${file}.rotate`;
  let fd: number;
  try {
    fd = openSync(lock, "wx", 0o600);
  } catch {
    try {
      if (Date.now() - statSync(lock).mtimeMs > ROTATE_LOCK_STALE_MS) unlinkSync(lock);
    } catch {
      // The lock went away on its own.
    }
    return;
  }
  try {
    closeSync(fd);
    // Another process may have rotated between the first look and the lock.
    if (statSync(file).size + incoming > maxBytes) renameSync(file, `${file}.1`);
  } catch {
    // The log vanished or could not move; append to whatever is there.
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      // Already gone.
    }
  }
}

/**
 * Append one record as one line, with one write. Returns false, and never throws, when the
 * record cannot be written: a check must not fail because its log could not be kept.
 */
export function appendRun(record: RunRecord, options: { dir?: string; maxBytes?: number } = {}): boolean {
  try {
    const dir = options.dir ?? stateDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, RUN_LOG_FILE);
    // JSON.stringify escapes every newline inside a string, so the record is one line.
    const bytes = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
    if (bytes.length > MAX_RECORD_BYTES) return false;
    rotateIfFull(file, bytes.length, options.maxBytes ?? MAX_RUN_LOG_BYTES);
    const fd = openSync(file, "a", 0o600);
    try {
      return writeSync(fd, bytes) === bytes.length;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** Every record in a log file that parses, oldest first. */
export function readRuns(file: string): RunRecord[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const records: RunRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line) as RunRecord);
    } catch {
      // A torn or foreign line; skip it.
    }
  }
  return records;
}

export type RunOutcome = {
  status: RunStatus;
  stages?: ReadonlyArray<{ stage: string; status: string; reason: string }>;
  next?: { stage?: string; action: string };
  /** What the check found for each property; the log keeps those that did not hold. */
  rules?: ReadonlyArray<RunRule>;
  checks?: ReadonlyArray<RunCheck>;
  partial?: ReadonlyArray<RunCheck>;
  typechecked?: boolean;
  fingerprint?: string;
  modules?: Readonly<Record<string, string>>;
  samples?: number;
  steps?: number;
};
export type RunHandle = { readonly id: string; finish(outcome: RunOutcome): void };

const TAB_ID = /^[A-Za-z0-9_-]{8,64}$/u;

/**
 * Record that a check of `repo` starts, and return the handle that records how it ended.
 * finish() writes once; a second call does nothing.
 */
export function beginRun(repo: string, options: { source: "cli" | "console"; tab?: string; frozen?: boolean; dir?: string }): RunHandle {
  const id = randomBytes(9).toString("base64url");
  const started = Date.now();
  const base = {
    v: 1 as const,
    run: id,
    pid: process.pid,
    repo: canonicalRepo(repo),
    source: options.source,
    ...(options.tab && TAB_ID.test(options.tab) ? { tab: options.tab } : {}),
    frozen: options.frozen === true,
  };
  appendRun({ ...base, type: "check.started", at: new Date(started).toISOString() }, { dir: options.dir });
  let finished = false;
  return {
    id,
    finish(outcome: RunOutcome): void {
      if (finished) return;
      finished = true;
      const next = logNext(outcome.next);
      const record: RunRecord = {
        ...base,
        type: "check.finished",
        at: new Date().toISOString(),
        status: outcome.status,
        stages: logStages(outcome.stages ?? []),
        ...(next ? { next } : {}),
        duration_ms: Date.now() - started,
        ...(outcome.rules ? logRules(outcome.rules) : {}),
        ...(outcome.checks ? logChecks(outcome.checks) : {}),
        ...(outcome.partial ? logPartial(outcome.partial) : {}),
        ...(outcome.typechecked !== undefined ? { typechecked: outcome.typechecked } : {}),
        ...(outcome.fingerprint ? { fingerprint: outcome.fingerprint } : {}),
        ...(outcome.modules ? { modules: logModules(outcome.modules) } : {}),
        ...(outcome.samples !== undefined ? { samples: outcome.samples } : {}),
        ...(outcome.steps !== undefined ? { steps: outcome.steps } : {}),
      };
      appendRun(fitRecord(record), { dir: options.dir });
    },
  };
}

/**
 * beginRun for a check run from the command line. Ctrl-C or a TERM signal records the run
 * as stopped, then ends the process as the signal would have, and so does a process that
 * exits before finish(), as when the check throws. finish() records the outcome and removes
 * those handlers.
 */
export function beginCliRun(repo: string, options: { frozen?: boolean; dir?: string } = {}): RunHandle {
  const run = beginRun(repo, { source: "cli", ...options });
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
  const release = (): void => {
    for (const signal of signals) process.off(signal, stop);
    process.off("exit", exited);
  };
  function stop(signal: NodeJS.Signals): void {
    release();
    run.finish({ status: "stopped" });
    // With no handler left, the signal ends the process the usual way.
    process.kill(process.pid, signal);
  }
  // appendRun writes synchronously, so it still runs inside an exit handler.
  function exited(): void {
    run.finish({ status: "stopped" });
  }
  for (const signal of signals) process.on(signal, stop);
  process.once("exit", exited);
  return {
    id: run.id,
    finish(outcome: RunOutcome): void {
      release();
      run.finish(outcome);
    },
  };
}
