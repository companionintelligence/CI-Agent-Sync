// Live check events: the run log that `agentctl spec check` and the console append to
// (src/run-log.ts), the follower that reads it, and GET /api/console/events, which streams it
// to console tabs (src/run-events.ts).

import "./run-state.test.ts";
import { spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { TOKEN_HEADER } from "./atlas-web.ts";
import { ROOT, runCommand } from "./core.ts";
import { EVENTS_PATH, MAX_EVENT_STREAMS, RunLogFollower, createEventHub, eventPayload, parseRecord } from "./run-events.ts";
import { MAX_RECORD_BYTES, RUN_LOG_FILE, appendRun, beginRun, readRuns, stateDir, type RunRecord } from "./run-log.ts";
import { pathScrubber, reducePaths } from "./scrub-paths.ts";
import { LiveLink, type Channel, type LiveState, type StreamEvent, type StreamHandlers } from "../web/console/src/live-link.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function withTemp(prefix: string, run: (dir: string) => Promise<void> | void): Promise<void> {
  // realpath: on macOS the temporary folder sits behind a symbolic link.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `agent-sync-${prefix}-`)));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

async function until(condition: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${ms} ms`);
    await sleep(20);
  }
}

/** The promise, or a failure naming `what` once `ms` pass; the timer never outlives it. */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Above the largest pid Linux or macOS hands out, so no process has it. */
const GONE_PID = 2_000_000_000;

function record(fields: Partial<RunRecord> & Pick<RunRecord, "type" | "run" | "repo">): RunRecord {
  return { v: 1, pid: process.pid, at: new Date().toISOString(), source: "cli", frozen: false, ...fields };
}

/** Absolute paths in a text: a slash-led path of two or more parts, or a drive letter. */
function absolutePaths(text: string): string[] {
  return [...text.matchAll(/(?:^|[\s"'`(=:,[])((?:\/[\w.~-]+){2,}|[A-Za-z]:\\[^\s"']*)/gu)].map((match) => match[1]);
}

/** The folders a test made, as they could appear in output: never in what the browser gets. */
function privatePaths(...folders: string[]): string[] {
  const home = homedir();
  return [...folders, tmpdir(), realpathSync(tmpdir()), ...(home.length > 1 ? [home] : [])].filter((path, index, all) => path.length > 1 && all.indexOf(path) === index);
}

type Stream = {
  status: number;
  headers: IncomingHttpHeaders;
  /** Everything received so far. */
  text(): string;
  /** Wait until the stream holds `pattern`; returns everything received so far. */
  waitFor(pattern: string | RegExp, ms?: number): Promise<string>;
  /** Settles when the response ends or its connection closes. */
  ended: Promise<void>;
  close(): void;
};

// node:http, not EventSource or fetch: a test must send any Host and Origin, and read a
// stream that never ends by itself.
function openStream(port: number, options: { headers?: Record<string, string>; method?: string } = {}): Promise<Stream> {
  return new Promise((resolveStream, reject) => {
    const sent = httpRequest(
      { host: "127.0.0.1", port, method: options.method ?? "GET", path: EVENTS_PATH, agent: false, headers: { host: `127.0.0.1:${port}`, accept: "text/event-stream", ...options.headers } },
      (response) => {
        let received = "";
        let over = false;
        const listeners = new Set<() => void>();
        const notify = () => {
          for (const listener of [...listeners]) listener();
        };
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          received += chunk;
          notify();
        });
        // A stream cut by either side may end with an error event; that is expected here.
        response.on("error", () => {});
        const ended = new Promise<void>((resolveEnd) => {
          const finish = () => {
            over = true;
            resolveEnd();
            notify();
          };
          response.once("end", finish);
          response.once("close", finish);
        });
        const has = (pattern: string | RegExp) => (typeof pattern === "string" ? received.includes(pattern) : pattern.test(received));
        resolveStream({
          status: response.statusCode ?? 0,
          headers: response.headers,
          text: () => received,
          ended,
          close: () => sent.destroy(),
          waitFor(pattern, ms = 8_000) {
            return new Promise((resolveWait, rejectWait) => {
              const stop = (error?: Error) => {
                listeners.delete(check);
                clearTimeout(timer);
                if (error) rejectWait(error);
                else resolveWait(received);
              };
              const check = () => {
                if (has(pattern)) stop();
                else if (over) stop(new Error(`the event stream ended before it showed ${pattern}; it held: ${received.slice(-1_500)}`));
              };
              const timer = setTimeout(() => stop(new Error(`the event stream did not show ${pattern} within ${ms} ms; it held: ${received.slice(-1_500)}`)), ms);
              listeners.add(check);
              check();
            });
          },
        });
      },
    );
    sent.on("error", reject);
    sent.end();
  });
}

/** The data of every event of one type in a stream's text. */
function events(text: string, type: string): any[] {
  const found: any[] = [];
  for (const block of text.split("\n\n")) {
    const lines = block.split("\n");
    if (!lines.includes(`event: ${type}`)) continue;
    const data = lines.find((line) => line.startsWith("data: "));
    if (data) found.push(JSON.parse(data.slice("data: ".length)));
  }
  return found;
}

function cli(args: string[], env: Record<string, string> = {}, cwd = ROOT): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), ...args], { cwd, env: { ...process.env, ...env }, encoding: "utf8", timeout: 120_000 });
}

/** A git repository with one literate spec, so `spec check` runs all ten stages. */
function specRepo(path: string): void {
  const init = runCommand("git", ["init", "-q", path]);
  assert(init.exitCode === 0, `git init failed: ${init.stderr}`);
  const made = cli(["spec", "new", "--repo", path, "--name", "notes", "--apply"]);
  assert(made.status === 0, `spec new failed: ${made.stderr || made.stdout}`);
  const registry = cli(["spec", "init", "--repo", path, "--apply"]);
  assert(registry.status === 0, `spec init failed: ${registry.stderr || registry.stdout}`);
}

function startAtlas(env: Record<string, string>, stdin: "ignore" | "pipe" = "ignore"): { child: ChildProcess; port: Promise<number>; exited: Promise<number | null> } {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "atlas", "--port", "0"], {
    cwd: ROOT,
    env: { ...process.env, CI_AGENT_SYNC_DESKTOP: "", CI_AGENT_SYNC_TUI: "", ...env },
    stdio: [stdin, "pipe", "pipe"],
  });
  let output = "";
  const exited = new Promise<number | null>((resolveExit) => child.once("exit", (code) => resolveExit(code)));
  const port = new Promise<number>((resolvePort, reject) => {
    const timer = setTimeout(() => reject(new Error(`the console server did not start within 10 seconds: ${output}`)), 10_000);
    child.stdout?.on("data", (chunk) => {
      output += String(chunk);
      const match = /http:\/\/127\.0\.0\.1:(\d+)/u.exec(output);
      if (match) {
        clearTimeout(timer);
        resolvePort(Number(match[1]));
      }
    });
    child.stderr?.on("data", (chunk) => {
      output += String(chunk);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`the console server exited (${code ?? signal}) before it listened: ${output}`));
    });
  });
  return { child, port, exited };
}

async function runLogChecks(): Promise<void> {
  assert(stateDir({ CI_AGENT_SYNC_STATE: "/srv/agent-state" }) === resolve("/srv/agent-state"), "CI_AGENT_SYNC_STATE does not pick the state folder");
  assert(stateDir({ XDG_STATE_HOME: "/xdg/state" }) === join("/xdg/state", "ci-agent-sync"), "XDG_STATE_HOME is not used");
  assert(stateDir({ XDG_STATE_HOME: "relative/state" }) === join(homedir(), ".local", "state", "ci-agent-sync"), "a relative XDG_STATE_HOME was used");
  assert(stateDir({}) === join(homedir(), ".local", "state", "ci-agent-sync"), "the default state folder moved");

  await withTemp("run-log", (dir) => {
    // A new state folder is private to the user: it names repository paths.
    const state = join(dir, "made", "state");
    const file = join(state, RUN_LOG_FILE);
    assert(appendRun(record({ type: "check.started", run: "first00001", repo: dir }), { dir: state }), "the first record was not written");
    if (process.platform !== "win32") {
      assert((statSync(state).mode & 0o777) === 0o700, `the state folder is ${(statSync(state).mode & 0o777).toString(8)}, not 700`);
      assert((statSync(file).mode & 0o777) === 0o600, `the run log is ${(statSync(file).mode & 0o777).toString(8)}, not 600`);
    }

    // One line per record, even when a field holds a newline.
    assert(appendRun(record({ type: "check.finished", run: "first00001", repo: dir, status: "error", stages: [{ stage: "model", status: "error", reason: "line one\nline two" }] }), { dir: state }), "the second record was not written");
    const text = readFileSync(file, "utf8");
    assert(text.split("\n").length === 3 && readRuns(file).length === 2 && readRuns(file)[1].stages?.[0].reason === "line one\nline two", `a record took more than one line: ${text}`);

    // A record over the limit is refused whole; nothing is written.
    const huge = record({ type: "check.finished", run: "huge000001", repo: dir, stages: [{ stage: "x", status: "error", reason: "z".repeat(MAX_RECORD_BYTES) }] });
    assert(!appendRun(huge, { dir: state }) && readFileSync(file, "utf8") === text, "an oversized record was written");

    // Past the cap the log moves to runs.jsonl.1, replacing the older one.
    const rotating = join(dir, "rotating");
    const current = join(rotating, RUN_LOG_FILE);
    const older = `${current}.1`;
    const runs = (path: string) => readRuns(path).map((item) => item.run).join();
    const add = (index: number) => assert(appendRun(record({ type: "check.started", run: `rot${String(index).padStart(7, "0")}`, repo: dir }), { dir: rotating, maxBytes: cap }), `rotation record ${index} was not written`);
    const size = Buffer.byteLength(`${JSON.stringify(record({ type: "check.started", run: "rot0000000", repo: dir }))}\n`);
    const cap = size * 3 + 10;
    for (let index = 0; index < 4; index += 1) add(index);
    assert(runs(older) === "rot0000000,rot0000001,rot0000002" && runs(current) === "rot0000003", `the first rotation kept ${runs(older)} | ${runs(current)}`);
    for (let index = 4; index < 7; index += 1) add(index);
    assert(runs(older) === "rot0000003,rot0000004,rot0000005" && runs(current) === "rot0000006", `the second rotation kept ${runs(older)} | ${runs(current)}`);
    if (process.platform !== "win32") assert((statSync(older).mode & 0o777) === 0o600, "the rotated log lost its 600 mode");
    // Another process rotating (its lock is fresh): append past the cap rather than rotate twice.
    const lock = `${current}.rotate`;
    writeFileSync(lock, "");
    for (let index = 7; index < 10; index += 1) add(index);
    assert(runs(current) === "rot0000006,rot0000007,rot0000008,rot0000009" && runs(older) === "rot0000003,rot0000004,rot0000005", "a log was rotated while another process held the rotation lock");
    // A lock left by a crash goes stale, and rotation resumes.
    const past = new Date(Date.now() - 60_000);
    utimesSync(lock, past, past);
    add(10);
    add(11);
    assert(!existsSync(lock) && runs(current).split(",").length < 3 && runs(older).includes("rot0000006"), `a stale rotation lock blocked rotation: ${runs(older)} | ${runs(current)}`);

    // Writing never throws: a state folder that cannot exist returns false.
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "");
    assert(appendRun(record({ type: "check.started", run: "blocked001", repo: dir }), { dir: join(blocker, "state") }) === false, "a record under a regular file was reported written");
    const unwritable = beginRun(dir, { source: "cli", dir: join(blocker, "state") });
    unwritable.finish({ status: "ok" });

    // beginRun: started and finished share the run id, finish writes once, and fields are bounded.
    const pairDir = join(dir, "pair");
    const run = beginRun(join(dir, "."), { source: "console", tab: "tab_0123456789", frozen: true, dir: pairDir });
    run.finish({
      status: "error",
      stages: Array.from({ length: 25 }, (_, index) => ({ stage: `s${index}`, status: "error", reason: "r".repeat(1_000) })),
      next: { stage: "s0", action: "a".repeat(5_000) },
    });
    run.finish({ status: "ok" });
    const pair = readRuns(join(pairDir, RUN_LOG_FILE));
    assert(pair.length === 2 && pair[0].type === "check.started" && pair[1].type === "check.finished" && pair[0].run === run.id && pair[1].run === run.id, `beginRun wrote ${JSON.stringify(pair.map((item) => item.type))}`);
    assert(pair[0].repo === dir && pair[0].source === "console" && pair[0].tab === "tab_0123456789" && pair[0].frozen === true && pair[0].pid === process.pid, `the started record is wrong: ${JSON.stringify(pair[0])}`);
    const done = pair[1];
    assert(done.status === "error" && done.stages?.length === 20 && done.stages.every((stage) => stage.reason.length <= 600) && (done.next?.action.length ?? 0) <= 2_000 && typeof done.duration_ms === "number" && done.duration_ms >= 0, "the finished record is not bounded");
    // A tab id that is not one of ours is left out.
    const odd = beginRun(dir, { source: "console", tab: "../not a tab", dir: join(dir, "odd") });
    odd.finish({ status: "ok" });
    assert(readRuns(join(dir, "odd", RUN_LOG_FILE)).every((item) => item.tab === undefined), "a malformed tab id was logged");
  });
}

function payloadChecks(): void {
  const repo = join(tmpdir(), "agent-sync-payload", "demo");
  const repoId = (path: string) => (path === repo ? "demo" : null);
  assert(parseRecord(JSON.stringify(record({ type: "check.started", run: "ok_run-01", repo }))) !== undefined, "a valid record was refused");
  for (const [name, line] of [
    ["a relative repository", JSON.stringify(record({ type: "check.started", run: "rel0000001", repo: "relative/demo" }))],
    ["a run id with a space", JSON.stringify(record({ type: "check.started", run: "a b", repo }))],
    ["another event type", JSON.stringify({ ...record({ type: "check.started", run: "typ0000001", repo }), type: "deploy.started" })],
    ["a line that is not JSON", "{not json"],
  ] as const) assert(parseRecord(line) === undefined, `${name} was read as a record`);

  const finished = record({
    type: "check.finished",
    run: "pay0000001",
    repo,
    tab: "tab_0123456789",
    status: "error",
    stages: Array.from({ length: 22 }, (_, index) => ({ stage: `s${index}`, status: "error", reason: `${repo}/spec/notes.md:${index} under ${homedir()}/notes` })),
    next: { stage: "s0", action: `cd ${repo} && ./bin/agentctl spec check --repo ${repo}` },
    duration_ms: 12.6,
  });
  const payload = eventPayload(finished, repoId) as any;
  const text = JSON.stringify(payload);
  assert(payload && payload.repo === "demo" && payload.tab === "tab_0123456789" && payload.duration_ms === 13 && payload.stages.length === 20 && !("pid" in payload), `the event payload is wrong: ${text}`);
  assert(payload.stages[0].reason.startsWith("./spec/notes.md:0 under ") && payload.next.action === "cd . && ./bin/agentctl spec check --repo .", `paths were not replaced: ${text}`);
  assert(absolutePaths(text).length === 0 && privatePaths(repo).every((path) => !text.includes(path)), `the event payload carries a path: ${absolutePaths(text).join(", ")}`);
  const started = eventPayload(record({ type: "check.started", run: "pay0000002", repo }), repoId) as any;
  assert(started && !("status" in started) && !("stages" in started) && started.frozen === false, "a started event carries an outcome");
  const odd = eventPayload({ ...finished, status: "maybe" as any, duration_ms: Number.NaN }, repoId) as any;
  assert(odd.status === "error" && odd.duration_ms === 0, "an unknown status or duration passed through");
  assert(eventPayload(record({ type: "check.started", run: "pay0000003", repo: join(tmpdir(), "elsewhere") }), repoId) === null, "a run outside the scan got a payload");
  // A line no CI Agent Sync process writes, with other values where text belongs. String() of
  // {"toString":1} throws, so each such field reads as empty instead.
  const junk = { toString: 1 };
  const junkRecord = parseRecord(JSON.stringify({ ...record({ type: "check.finished", run: "pay0000005", repo }), status: "error", stages: [{ stage: junk, status: [junk], reason: 7 }, null], next: { stage: junk, action: "Run the check again" } }));
  assert(junkRecord !== undefined, "a record with odd values in its stages was refused whole");
  let junkPayload: any;
  try {
    junkPayload = eventPayload(junkRecord, repoId);
  } catch (error) {
    throw new Error(`a record with an object where text belongs threw: ${(error as Error).message}`);
  }
  const blank = { stage: "", status: "", reason: "" };
  assert(JSON.stringify(junkPayload?.stages) === JSON.stringify([blank, blank]) && junkPayload.next.stage === "" && junkPayload.next.action === "Run the check again", `odd values reached the payload as: ${JSON.stringify(junkPayload)}`);

  // Paths the server knows nothing about: where a tool is installed, another process's
  // temporary folder, a Windows path, a file URL. Each is cut to its last part; a web
  // address, a path from the checkout and the short names stay as they are.
  const foreign = eventPayload(
    record({
      type: "check.finished",
      run: "pay0000004",
      repo,
      status: "error",
      stages: [
        { stage: "always", status: "ok", reason: "quint available (/opt/homebrew/bin/quint); no runnable state-machine invariants" },
        { stage: "model", status: "error", reason: "quint typecheck failed for spec/calc/index.md: error: unexpected token in /srv/agents/tmp-7/agent-sync-pipeline-Fo0LKs/calc/index.qnt:1:1" },
        { stage: "proof", status: "skipped", reason: "dafny at C:\\Users\\me\\tools\\dafny.exe and file:///usr/local/lib/x.dfy; see https://github.com/org/repo/blob/main/a.md" },
        { stage: "tests", status: "ok", reason: `${repo}-copy/spec/x.md beside ${repo}/spec/y.md, and ~/notes, a/b, N/A` },
      ],
      next: { action: "Run /usr/local/bin/agentctl spec check --repo /srv/other/checkout" },
    }),
    repoId,
  ) as any;
  const foreignText = JSON.stringify(foreign);
  const reasons = foreign.stages.map((stage: any) => stage.reason);
  assert(reasons[0] === "quint available (…/quint); no runnable state-machine invariants", `a tool's folder was sent: ${reasons[0]}`);
  assert(reasons[1].endsWith("unexpected token in …/index.qnt:1:1") && reasons[1].includes("spec/calc/index.md"), `another process's temporary folder was sent: ${reasons[1]}`);
  assert(reasons[2] === "dafny at …\\dafny.exe and …/x.dfy; see https://github.com/org/repo/blob/main/a.md", `a Windows path or file URL was sent: ${reasons[2]}`);
  // The checkout in this test lies in the temporary folder, so its sibling reads from there.
  assert(reasons[3] === "$TMPDIR/agent-sync-payload/demo-copy/spec/x.md beside ./spec/y.md, and ~/notes, a/b, N/A", `a sibling of the checkout was mistaken for it: ${reasons[3]}`);
  assert(foreign.next.action === "Run …/agentctl spec check --repo …/checkout", `a path in the next step was sent: ${foreign.next.action}`);
  assert(absolutePaths(foreignText).length === 0 && !/[A-Za-z]:\\\\|file:\/\//u.test(foreignText), `the event payload carries a path: ${foreignText}`);
  // The scrubber on its own: a lone folder name or a URL is not a path to hide.
  assert(reducePaths("/tmp and http://127.0.0.1:8799/api/console/events") === "/tmp and http://127.0.0.1:8799/api/console/events", "a lone folder or a URL was cut");
  assert(pathScrubber([["/ws/demo", "."]])("/ws/demo/a and /ws/demo-2/b and /x/ws/demo/c") === "./a and …/b and …/c", "a known folder was swapped inside another path");
}

/** A stage's reason names where quint was found (on PATH, or in node_modules/.bin), never its folder. */
async function toolPathChecks(): Promise<string[]> {
  if (process.platform === "win32") return ["the stage reasons with a quint on PATH (the stand-in quint is a shell script)"];
  await withTemp("run-tool-path", async (dir) => {
    // A stand-in quint whose every command passes, in a folder outside the repository.
    const bin = join(dir, "tools", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "quint"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    // Quint declarations but no state machine: always and sometimes have nothing to run.
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "spec", "calc"), { recursive: true });
    writeFileSync(join(repo, "spec", "calc", "index.md"), "# Calc\n\n## Story: Sums\n\n### Adds two numbers\n\n```quint\npure def add(a: int, b: int): int = a + b\n```\n");
    const saved = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${saved ?? ""}`;
    try {
      const { runSpecPipeline } = await import("./spec-pipeline.ts");
      const { stages } = await runSpecPipeline(repo);
      const reason = (name: string) => stages.find((stage) => stage.stage === name)?.reason;
      assert(stages.find((stage) => stage.stage === "model")?.status === "ok", `the stand-in quint was not used: ${JSON.stringify(stages)}`);
      assert(reason("always") === "no always* invariant a run can check (quint on PATH)" && reason("sometimes") === "no sometimes* goal a run can check (quint on PATH)", `the quint stages said: ${reason("always")} | ${reason("sometimes")}`);
      assert(stages.every((stage) => !stage.reason.includes(bin) && !stage.reason.includes(dir)), `a stage reason names a folder: ${JSON.stringify(stages)}`);
    } finally {
      if (saved === undefined) delete process.env.PATH;
      else process.env.PATH = saved;
    }
  });
  return [];
}

async function followerChecks(): Promise<void> {
  await withTemp("run-follow", async (dir) => {
    const file = join(dir, RUN_LOG_FILE);
    const seen: RunRecord[] = [];
    // A function, so TypeScript does not narrow the count across polls.
    const count = () => seen.length;
    // History before start is not news; it only says which runs are still going.
    appendRun(record({ type: "check.started", run: "oldDone001", repo: dir }), { dir });
    appendRun(record({ type: "check.finished", run: "oldDone001", repo: dir, status: "ok", stages: [] }), { dir });
    appendRun(record({ type: "check.started", run: "oldLive001", repo: dir }), { dir });
    appendRun(record({ type: "check.started", run: "oldGone001", repo: dir, pid: GONE_PID }), { dir });
    const follower = new RunLogFollower(file, { pollMs: 60_000, onRecord: (item) => seen.push(item) });
    follower.start();
    try {
      assert(count() === 0, "records written before the follower started were replayed");
      const openIds = () => follower.openRuns().map((item) => item.run).join();
      assert(openIds() === "oldLive001" && count() === 0, `the open runs at start are ${openIds()}`);

      // A line written in two parts, cut inside a multi-byte character, is read once and whole.
      const line = Buffer.from(`${JSON.stringify(record({ type: "check.finished", run: "split00001", repo: dir, status: "ok", stages: [{ stage: "model", status: "ok", reason: "naïve → fine" }] }))}\n`);
      const cut = line.indexOf(Buffer.from("→")) + 1;
      appendFileSync(file, line.subarray(0, cut));
      follower.poll();
      assert(count() === 0, "a partial line was read as a record");
      appendFileSync(file, line.subarray(cut));
      follower.poll();
      assert(count() === 1 && seen[0].run === "split00001" && seen[0].stages?.[0].reason === "naïve → fine", `a line written in two parts was misread: ${JSON.stringify(seen)}`);

      // Foreign and overlong lines are skipped, and the record after them is read.
      appendFileSync(file, `not json\n{"type":"other"}\n${"x".repeat(MAX_RECORD_BYTES + 10)}`);
      follower.poll();
      appendFileSync(file, `${"y".repeat(100)}\n${JSON.stringify(record({ type: "check.started", run: "afterJunk1", repo: dir }))}\n`);
      follower.poll();
      assert(count() === 2 && seen[1].run === "afterJunk1", `junk lines were not skipped: ${seen.map((item) => item.run).join()}`);

      // Rotated: what the old file got since the last look comes first, then the new file.
      appendRun(record({ type: "check.finished", run: "afterJunk1", repo: dir, status: "error", stages: [] }), { dir });
      renameSync(file, `${file}.1`);
      appendRun(record({ type: "check.started", run: "rotated001", repo: dir }), { dir });
      follower.poll();
      assert(seen.slice(2).map((item) => `${item.run}:${item.type}`).join() === "afterJunk1:check.finished,rotated001:check.started", `rotation lost or reordered records: ${seen.slice(2).map((item) => item.run).join()}`);

      // Truncated in place: read again from the top.
      writeFileSync(file, "");
      follower.poll();
      appendRun(record({ type: "check.finished", run: "rotated001", repo: dir, status: "ok", stages: [] }), { dir });
      follower.poll();
      assert(seen.at(-1)?.run === "rotated001" && seen.at(-1)?.type === "check.finished", "a record after truncation was missed");

      // A run whose process is gone ends as stopped, once.
      appendRun(record({ type: "check.started", run: "goneRun001", repo: dir, pid: GONE_PID }), { dir });
      follower.poll();
      const before = count();
      assert(!follower.openRuns().some((item) => item.run === "goneRun001"), "a run whose process is gone stayed open");
      const swept = seen.slice(before);
      assert(swept.length === 1 && swept[0].run === "goneRun001" && swept[0].type === "check.finished" && swept[0].status === "stopped", `a vanished run was not reported stopped: ${JSON.stringify(swept)}`);
      follower.openRuns();
      assert(count() === before + 1, "a stopped run was reported twice");
      // The stopped record holds only what a started record does: a next step, or any other
      // field the started line carried, is not passed on.
      appendFileSync(file, `${JSON.stringify({ ...record({ type: "check.started", run: "goneNext01", repo: dir, pid: GONE_PID, tab: "tab_0123456789" }), next: { stage: "model", action: "Fix the model" }, note: "not a field" })}\n`);
      follower.poll();
      follower.sweep();
      const stopped = seen.at(-1);
      assert(stopped?.run === "goneNext01" && stopped.status === "stopped" && stopped.tab === "tab_0123456789" && stopped.stages?.length === 0 && !("next" in stopped) && !("note" in stopped), `the stopped record kept what its started line carried: ${JSON.stringify(stopped)}`);
      // And a run open for hours ended without saying so.
      follower.sweep(Date.now() + 3 * 60 * 60 * 1_000);
      assert(seen.at(-1)?.run === "oldLive001" && seen.at(-1)?.status === "stopped" && follower.openRuns().length === 0, "a run open for hours was kept");
    } finally {
      follower.stop();
    }
  });

  // A callback that throws for a record costs that record only: the lines after it in the same
  // write are still read, and a sweep, which the keepalive timer runs, does not throw.
  await withTemp("run-follow-throw", async (dir) => {
    const file = join(dir, RUN_LOG_FILE);
    const kept: string[] = [];
    const follower = new RunLogFollower(file, {
      pollMs: 60_000,
      onRecord: (item) => {
        if (item.run.startsWith("refused")) throw new Error(`${item.run} cannot be sent`);
        kept.push(`${item.run}:${item.status ?? "running"}`);
      },
    });
    follower.start();
    try {
      const lines = [
        record({ type: "check.finished", run: "refusedFin", repo: dir, status: "ok", stages: [] }),
        record({ type: "check.started", run: "refusedRun", repo: dir, pid: GONE_PID }),
        record({ type: "check.started", run: "keptRun001", repo: dir, pid: GONE_PID }),
      ];
      appendFileSync(file, lines.map((item) => `${JSON.stringify(item)}\n`).join(""));
      follower.poll();
      assert(kept.join() === "keptRun001:running", `the records after one the callback refused were lost: ${kept.join()}`);
      let thrown: unknown;
      try {
        follower.sweep();
      } catch (error) {
        thrown = error;
      }
      assert(thrown === undefined && kept.join() === "keptRun001:running,keptRun001:stopped" && follower.openRuns().length === 0, `a sweep past a refused record ${thrown === undefined ? "" : `threw (${String(thrown)}) and `}reported ${kept.join()}`);
    } finally {
      follower.stop();
    }
  });
}

/** The hub alone, in this process: keepalive, its stream limit, GET only, and close. */
async function hubChecks(): Promise<void> {
  await withTemp("run-hub", async (dir) => {
    const hub = createEventHub({ file: join(dir, RUN_LOG_FILE), keepaliveMs: 50, pollMs: 50, maxStreams: 2, repoId: (path) => (path === dir ? "demo" : null) });
    const server = createServer((request, response) => {
      const answer = hub.serve(request, response);
      if (answer) {
        response.writeHead(answer.status, { "content-type": answer.type });
        response.end(answer.body);
      }
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    const port = (server.address() as AddressInfo).port;
    const opened: Stream[] = [];
    try {
      const one = await openStream(port);
      opened.push(one);
      assert(one.status === 200 && String(one.headers["content-type"]).startsWith("text/event-stream") && one.headers["cache-control"] === "no-store", "the hub did not answer with an event stream");
      await one.waitFor(": keepalive", 3_000);
      const two = await openStream(port);
      opened.push(two);
      await two.waitFor("event: ready");
      const three = await openStream(port);
      await three.ended;
      assert(three.status === 503 && JSON.parse(three.text()).message === "At most 2 live connections; close another console tab", `a stream past the limit got ${three.status}: ${three.text()}`);
      const posted = await openStream(port, { method: "POST" });
      await posted.ended;
      assert(posted.status === 405, `a POST got ${posted.status}`);
      appendRun(record({ type: "check.finished", run: "hub0000001", repo: dir, status: "ok", stages: [] }), { dir });
      await one.waitFor('"run":"hub0000001"');
      await two.waitFor('"run":"hub0000001"');
      // A closed tab frees its place.
      two.close();
      await until(() => hub.streams === 1, 3_000, "freeing a closed stream");

      // Lines no CI Agent Sync process writes, with {"toString":1} where text belongs, each
      // followed in the same write by a good record. The good records arrive, the forged run
      // (its process is gone) is reported stopped by a keepalive without the next step its
      // line carried, and the hub keeps serving.
      const junk = { toString: 1 };
      const append = (...items: object[]) => appendFileSync(join(dir, RUN_LOG_FILE), items.map((item) => `${JSON.stringify(item)}\n`).join(""));
      append({ ...record({ type: "check.finished", run: "junkDone01", repo: dir }), status: "error", stages: [{ stage: junk, status: "error", reason: "x" }] }, record({ type: "check.finished", run: "hub0000002", repo: dir, status: "ok", stages: [] }));
      await one.waitFor('"run":"hub0000002"');
      append({ ...record({ type: "check.started", run: "junkRun001", repo: dir, pid: GONE_PID }), next: { action: "x", stage: junk } }, record({ type: "check.finished", run: "hub0000003", repo: dir, status: "ok", stages: [] }));
      await one.waitFor('"run":"hub0000003"');
      const sweptEvent = /event: check\.finished\ndata: [^\n]*"run":"junkRun001"/u;
      const sweptAt = (await one.waitFor(sweptEvent)).search(sweptEvent);
      await until(() => (one.text().slice(sweptAt).match(/^: keepalive$/gmu)?.length ?? 0) >= 2, 3_000, "two keepalives after the forged run was swept");
      const later = await openStream(port);
      opened.push(later);
      await later.waitFor("event: ready");
      const junkDone = events(one.text(), "check.finished").find((item) => item.run === "junkDone01");
      assert(junkDone?.stages[0]?.stage === "" && junkDone.stages[0].reason === "x", `a finished record with an object for a stage name reached the stream as: ${JSON.stringify(junkDone)}`);
      const junkRun = events(one.text(), "check.finished").find((item) => item.run === "junkRun001");
      assert(junkRun?.status === "stopped" && junkRun.stages.length === 0 && !("next" in junkRun), `the forged run was reported as: ${JSON.stringify(junkRun)}`);
      later.close();
      await until(() => hub.streams === 1, 3_000, "freeing the stream opened after the sweep");
      hub.close();
      await one.ended;
      assert(hub.streams === 0, "close() left streams open");
    } finally {
      for (const stream of opened) stream.close();
      hub.close();
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
}

/** `agentctl spec check` writes started and finished around a real check, and never fails because of the log. */
async function cliChecks(): Promise<void> {
  await withTemp("run-cli", (dir) => {
    const repo = join(dir, "repo");
    specRepo(repo);
    const state = join(dir, "state");
    const log = join(state, RUN_LOG_FILE);
    const plain = cli(["spec", "check", "--repo", repo, "--json"], { CI_AGENT_SYNC_STATE: state });
    const records = readRuns(log);
    assert(records.length === 2, `spec check wrote ${records.length} run records, not 2: ${plain.stderr}`);
    const [started, finished] = records;
    assert(started.type === "check.started" && finished.type === "check.finished" && started.run === finished.run, "the records are not one run's started and finished");
    assert(started.repo === repo && started.pid === plain.pid && started.source === "cli" && started.frozen === false && finished.frozen === false, `the started record is wrong: ${JSON.stringify(started)}`);
    assert(finished.status === (plain.status === 0 ? "ok" : "error"), `the logged status ${finished.status} does not match exit ${plain.status}`);
    assert(finished.stages?.length === 10 && typeof finished.next?.action === "string" && typeof finished.duration_ms === "number" && finished.duration_ms >= 0 && Date.parse(started.at) <= Date.parse(finished.at), `the finished record is incomplete: ${JSON.stringify(finished)}`);
    assert(finished.modules?.["spec/notes/index.md"]?.length === 16, `spec check did not record what it judged: ${JSON.stringify(finished.modules)}`);
    const verdict = (output: string) => {
      const report = JSON.parse(output);
      return JSON.stringify([report.summary, report.checks.map((check: any) => `${check.id}:${check.status}`)]);
    };
    // The --json report on stdout stays valid JSON.
    verdict(plain.stdout);

    const frozen = cli(["spec", "check", "--repo", repo, "--frozen", "--json"], { CI_AGENT_SYNC_STATE: state });
    const more = readRuns(log).slice(2);
    assert(more.length === 2 && more.every((item) => item.frozen === true) && more[1].status === (frozen.status === 0 ? "ok" : "error"), `a --frozen check was not logged as frozen: ${JSON.stringify(more)}`);

    // A state folder that cannot be made changes nothing about the check.
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "");
    const blocked = cli(["spec", "check", "--repo", repo, "--json"], { CI_AGENT_SYNC_STATE: join(blocker, "state") });
    assert(blocked.status === plain.status && verdict(blocked.stdout) === verdict(plain.stdout), `an unwritable run log changed the check: exit ${blocked.status}, ${blocked.stderr}`);

    // XDG_STATE_HOME, when CI_AGENT_SYNC_STATE is unset.
    const xdg = join(dir, "xdg");
    cli(["spec", "check", "--repo", repo, "--json"], { CI_AGENT_SYNC_STATE: "", XDG_STATE_HOME: xdg });
    assert(readRuns(join(xdg, "ci-agent-sync", RUN_LOG_FILE)).length === 2, "spec check did not log under XDG_STATE_HOME");

    // A registry-only check (no literate specs) is logged too, without stages.
    const bare = join(dir, "bare");
    assert(runCommand("git", ["init", "-q", bare]).exitCode === 0, "git init failed");
    const registryOnly = cli(["spec", "check", "--repo", bare, "--json"], { CI_AGENT_SYNC_STATE: join(dir, "bare-state") });
    const bareRuns = readRuns(join(dir, "bare-state", RUN_LOG_FILE));
    assert(bareRuns.length === 2 && bareRuns[1].stages?.length === 0 && bareRuns[1].status === (registryOnly.status === 0 ? "ok" : "error"), `a registry-only check was not logged: ${JSON.stringify(bareRuns)}`);

    // A check that throws before it finishes is recorded as stopped when the process exits.
    const runLogUrl = JSON.stringify(pathToFileURL(join(ROOT, "src", "run-log.ts")).href);
    const thrown = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", `import { beginCliRun } from ${runLogUrl};\nbeginCliRun(${JSON.stringify(repo)});\nthrow new Error("the check broke");\n`], { cwd: ROOT, env: { ...process.env, CI_AGENT_SYNC_STATE: join(dir, "thrown") }, encoding: "utf8", timeout: 30_000 });
    const broke = readRuns(join(dir, "thrown", RUN_LOG_FILE));
    assert(thrown.status !== 0 && broke.length === 2 && broke[1].type === "check.finished" && broke[1].status === "stopped" && broke[1].run === broke[0].run, `a check that threw left its run open: exit ${thrown.status} ${JSON.stringify(broke)}`);

    // Ctrl-C or TERM during a check records it as stopped, and the process still ends by the signal.
    if (process.platform !== "win32") {
      const script = `import { beginCliRun } from ${runLogUrl};\nbeginCliRun(${JSON.stringify(repo)});\nprocess.kill(process.pid, "SIGTERM");\nsetTimeout(() => {}, 5000);\n`;
      const signalled = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script], { cwd: ROOT, env: { ...process.env, CI_AGENT_SYNC_STATE: join(dir, "signal") }, encoding: "utf8", timeout: 30_000 });
      const stopped = readRuns(join(dir, "signal", RUN_LOG_FILE));
      assert(signalled.signal === "SIGTERM" && stopped.length === 2 && stopped[1].status === "stopped" && stopped[1].run === stopped[0].run, `a signalled check was not logged as stopped: ${signalled.signal ?? signalled.status} ${JSON.stringify(stopped)}`);
    }
  });
}

/** GET /api/console/events on a real console server, fed by appends to its run log. */
async function endpointChecks(): Promise<void> {
  await withTemp("run-events", async (dir) => {
    const workspace = join(dir, "ws");
    const demo = join(workspace, "demo");
    const outside = join(dir, "elsewhere");
    const state = join(dir, "state");
    // The server's own temporary folder, apart from the one a terminal's check uses below, as
    // when an agent's sandbox sets TMPDIR: the server cannot know that folder.
    const serverTmp = join(dir, "server-tmp");
    const otherTmp = join(dir, "other-tmp");
    const fakeBin = join(dir, "fake-bin");
    for (const folder of [workspace, outside, serverTmp, otherTmp, fakeBin]) mkdirSync(folder);
    specRepo(demo);
    const atlas = startAtlas({ CI_ROOT: workspace, CI_AGENT_SYNC_STATE: state, TMPDIR: serverTmp });
    const streams: Stream[] = [];
    try {
      const port = await atlas.port;
      const first = await openStream(port);
      streams.push(first);
      assert(first.status === 200 && String(first.headers["content-type"]).startsWith("text/event-stream") && first.headers["cache-control"] === "no-store" && first.headers["x-frame-options"] === "DENY" && first.headers["content-security-policy"] === "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'", `the events route answered ${first.status} ${first.headers["content-type"]} ${first.headers["content-security-policy"]}`);
      await first.waitFor("event: ready");

      // A run outside the workspace scan is not streamed; one in a scanned repository is, by its scan id.
      appendRun(record({ type: "check.finished", run: "outside001", repo: outside, status: "error", stages: [{ stage: "model", status: "error", reason: `broke in ${outside}/spec/x.md` }] }), { dir: state });
      appendRun(
        record({
          type: "check.finished",
          run: "demoRun001",
          repo: demo,
          status: "ok",
          stages: [{ stage: "model", status: "ok", reason: `parsed ${demo}/spec/notes.md under ${homedir()}` }],
          next: { stage: "review", action: `cd ${demo} && ./bin/agentctl spec check --repo ${demo}` },
          duration_ms: 42,
        }),
        { dir: state },
      );
      await first.waitFor('"run":"demoRun001"');
      const delivered = events(first.text(), "check.finished").find((item) => item.run === "demoRun001");
      assert(delivered?.repo === "demo" && delivered.status === "ok" && delivered.stages.length === 1 && delivered.duration_ms === 42 && delivered.next.action === "cd . && ./bin/agentctl spec check --repo .", `the delivered event is wrong: ${JSON.stringify(delivered)}`);
      assert(!first.text().includes("outside001"), "a run outside the workspace scan was streamed");

      // A run still going reaches a tab that connects later, in its opening events.
      appendRun(record({ type: "check.started", run: "liveRun001", repo: demo, frozen: true }), { dir: state });
      await first.waitFor('"run":"liveRun001"');
      const second = await openStream(port);
      streams.push(second);
      const opening = await second.waitFor("event: ready");
      assert(events(opening, "check.started").some((item) => item.run === "liveRun001" && item.frozen === true) && events(opening, "ready")[0]?.open.includes("liveRun001"), `a running check was missing from the opening events: ${opening}`);

      // A run whose process is gone is reported stopped to the tabs that saw it start.
      appendRun(record({ type: "check.started", run: "deadRun001", repo: demo, pid: GONE_PID }), { dir: state });
      await second.waitFor('"run":"deadRun001"');
      const third = await openStream(port);
      streams.push(third);
      const thirdOpening = await third.waitFor("event: ready");
      assert(!thirdOpening.includes("deadRun001"), "a vanished run was offered to a new tab");
      await first.waitFor(/event: check\.finished\ndata: [^\n]*"run":"deadRun001"[^\n]*"status":"stopped"/u);

      // A check from the console page: logged with its tab, so that tab can tell it is its own.
      const page = await fetch(`http://127.0.0.1:${port}/`);
      const token = /<meta name="agent-atlas-token" content="([A-Za-z0-9_-]{43})" \/>/u.exec(await page.text())?.[1] ?? "";
      assert(token !== "", "the console page carries no token");
      const origin = `http://127.0.0.1:${port}`;
      const checked = await fetch(`${origin}/api/action/spec-check`, { method: "POST", headers: { "content-type": "application/json", origin, [TOKEN_HEADER]: token }, body: JSON.stringify({ repo: "demo", tab: "tab_fromTest01", confirm: true }) });
      const checkBody = (await checked.json()) as any;
      assert(checked.status === 200 && checkBody.kind === "spec-check" && checkBody.stages.length === 10, `the console check failed: ${checked.status} ${JSON.stringify(checkBody).slice(0, 300)}`);
      await first.waitFor(/event: check\.finished\ndata: [^\n]*"source":"console","tab":"tab_fromTest01"/u);
      const consoleRun = events(first.text(), "check.started").find((item) => item.tab === "tab_fromTest01");
      const consoleDone = events(first.text(), "check.finished").find((item) => item.tab === "tab_fromTest01");
      assert(consoleRun?.repo === "demo" && consoleDone?.run === consoleRun.run && consoleDone.stages.length === 10 && consoleDone.status === checkBody.status, `the console check's events are wrong: ${JSON.stringify(consoleDone)}`);
      const consoleRecord = readRuns(join(state, RUN_LOG_FILE)).find((item) => item.type === "check.finished" && item.run === consoleRun.run);
      assert(consoleRecord?.modules?.["spec/notes/index.md"]?.length === 16 && !("modules" in consoleDone), `the console check did not record what it judged: ${JSON.stringify(consoleRecord)}`);

      // A check from a terminal with its own TMPDIR and a quint that rejects the spec: quint's
      // error names the synthesized module in that temporary folder, and the stream cuts it
      // to the file's name. A TMPDIR under the home folder (~/tmp, or a sandbox's) reads from
      // `~` instead, as every path under the home folder does.
      if (process.platform !== "win32") {
        writeFileSync(join(fakeBin, "quint"), '#!/bin/sh\nif [ "$1" = typecheck ]; then echo "error: unexpected token in $2:1:1" >&2; exit 1; fi\nexit 0\n', { mode: 0o755 });
        const rejected = cli(["spec", "check", "--repo", demo, "--json"], { CI_AGENT_SYNC_STATE: state, TMPDIR: otherTmp, PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ""}` });
        await first.waitFor(/event: check\.finished\ndata: [^\n]*quint typecheck failed/u);
        const typecheck = events(first.text(), "check.finished").find((item) => item.stages?.some((stage: any) => stage.reason.includes("quint typecheck failed")));
        const model = typecheck?.stages.find((stage: any) => stage.stage === "model");
        const where = /unexpected token in (\S+)$/u.exec(model?.reason ?? "")?.[1] ?? "";
        const home = homedir().replace(/\/+$/u, "");
        const shown = home !== "" && otherTmp.startsWith(`${home}/`) ? where.startsWith(`~${otherTmp.slice(home.length)}/`) && where.endsWith("/index.qnt:1:1") : where === "…/index.qnt:1:1";
        assert(typecheck?.source === "cli" && rejected.status !== 0 && model?.status === "error" && shown, `the terminal's quint error reached the stream as: ${JSON.stringify(model)}`);
      }

      // The worktrees route answers for a scanned repository, by id and without a path.
      const worktrees = await fetch(`${origin}/api/console/worktrees?repo=demo`);
      const worktreesText = await worktrees.text();
      const worktreesBody = JSON.parse(worktreesText);
      assert(worktrees.status === 200 && worktreesBody.repo?.id === "demo" && worktreesBody.worktrees?.[0]?.state === "main" && worktreesBody.worktrees[0].where === ".", `the worktrees route answered ${worktrees.status}: ${worktreesText.slice(0, 300)}`);
      assert(absolutePaths(worktreesText).length === 0 && privatePaths(dir, workspace, demo).every((path) => !worktreesText.includes(path)), "the worktrees route sent a path");
      const unknown = await fetch(`${origin}/api/console/worktrees?repo=..%2Fescape`);
      await unknown.text();
      assert(unknown.status === 404, `an unknown repository got ${unknown.status}`);

      // Nothing in any stream names a path.
      for (const stream of streams) {
        const text = stream.text();
        assert(absolutePaths(text).length === 0, `the event stream carried a path: ${absolutePaths(text).join(", ")}`);
        for (const path of privatePaths(dir, workspace, demo, outside, state, serverTmp, otherTmp, fakeBin)) assert(!text.includes(path), "the event stream carried a private folder");
      }

      // The same request checks as the other console routes.
      for (const [name, headers] of [
        ["a cross-origin request", { origin: "http://attacker.test" }],
        ["a cross-site fetch", { "sec-fetch-site": "cross-site" }],
        ["a foreign Host", { host: `attacker.test:${port}` }],
      ] as const) {
        const refused = await openStream(port, { headers });
        await refused.ended;
        assert(refused.status === 403 && !refused.text().includes("event:"), `${name} got ${refused.status}`);
      }

      // Eight streams at most: the next gets 503 until one closes.
      while (streams.length < MAX_EVENT_STREAMS) {
        const more = await openStream(port);
        streams.push(more);
        assert(more.status === 200, `stream ${streams.length} got ${more.status}`);
        await more.waitFor("event: ready");
      }
      // With every stream open, the server still answers the console's other requests.
      const runtime = await fetch(`${origin}/api/console/runtime`);
      const runtimeText = await runtime.text();
      assert(runtime.status === 200 && JSON.parse(runtimeText).name === "CI Agent Sync", `with ${MAX_EVENT_STREAMS} streams open, /api/console/runtime answered ${runtime.status}`);
      const ninth = await openStream(port);
      await ninth.ended;
      assert(ninth.status === 503 && JSON.parse(ninth.text()).message.startsWith(`At most ${MAX_EVENT_STREAMS} live connections`), `stream ${MAX_EVENT_STREAMS + 1} got ${ninth.status}: ${ninth.text()}`);
      streams.pop()?.close();
      let replacement: Stream | undefined;
      const deadline = Date.now() + 3_000;
      while (!replacement) {
        const attempt = await openStream(port);
        if (attempt.status === 200) replacement = attempt;
        else {
          await attempt.ended;
          assert(Date.now() < deadline, "a closed stream did not free its place");
          await sleep(50);
        }
      }
      streams.push(replacement);
      await replacement.waitFor("event: ready");

      // Stopping the server ends every stream.
      atlas.child.kill("SIGTERM");
      await within(Promise.all(streams.map((stream) => stream.ended)), 5_000, "ending the event streams when the server stops");
      const code = await within(atlas.exited, 5_000, "stopping the console server");
      assert(code === 0, `the console server exited with ${code} after SIGTERM`);
    } finally {
      for (const stream of streams) stream.close();
      if (atlas.child.exitCode === null && atlas.child.signalCode === null) atlas.child.kill("SIGKILL");
    }
  });
}

/**
 * The browser's side, with fakes for its parts: a Web Lock granted to one tab at a time, in
 * the order asked; a BroadcastChannel that reaches every other tab; and event streams the
 * test opens, feeds and fails.
 */
export function browser() {
  const queue: Array<() => void> = [];
  let held = false;
  const grantNext = () => {
    const grant = queue.shift();
    held = grant !== undefined;
    if (grant) queueMicrotask(grant);
  };
  const lock = (hold: () => Promise<void>) =>
    new Promise<unknown>((done) => {
      queue.push(() => {
        void hold().then(() => {
          done(undefined);
          grantNext();
        });
      });
      if (!held) grantNext();
    });

  const members = new Set<(message: unknown) => void>();
  const channel = (): Channel => {
    let receive: (message: unknown) => void = () => {};
    const member = (message: unknown) => receive(message);
    members.add(member);
    return {
      post(message) {
        const copy = structuredClone(message);
        for (const other of members) if (other !== member) queueMicrotask(() => members.has(other) && other(copy));
      },
      listen(handler) {
        receive = handler;
      },
      close() {
        members.delete(member);
      },
    };
  };

  const streams: Array<{ tab: string; handlers: StreamHandlers; closed: boolean }> = [];
  const open = () => streams.filter((stream) => !stream.closed);
  const tab = (name: string, options: { shared?: boolean; lock?: (hold: () => Promise<void>) => Promise<unknown> } = {}) => {
    const seen: Array<{ type: StreamEvent; data: any }> = [];
    const states: LiveState[] = [];
    const link = new LiveLink({
      connect: (handlers) => {
        const stream = { tab: name, handlers, closed: false };
        streams.push(stream);
        return { close: () => void (stream.closed = true) };
      },
      ...(options.shared === false ? {} : { channel: channel(), lock: options.lock ?? lock }),
      onState: (state) => states.push(state),
      onEvent: (type, data) => seen.push({ type, data }),
      minDelayMs: 20,
      maxDelayMs: 40,
      random: () => 0,
    });
    return { name, link, seen, states };
  };
  return { tab, streams, open, lock, channel };
}

/** One stream per browser: the tab holding the lock streams for every tab and passes events on. */
async function linkChecks(): Promise<void> {
  // Lets every queued message, lock grant and reconnect step run.
  const settle = () => new Promise<void>((resolveSettle) => setImmediate(resolveSettle));
  const fake = browser();
  // Read through a function, so TypeScript does not narrow a role or state across steps.
  const roleOf = (item: { link: LiveLink }): string => item.link.role;
  const stateOf = (item: { link: LiveLink }): string => item.link.state;
  const tabs = ["a", "b", "c"].map((name) => fake.tab(name));
  const [a, b, c] = tabs;
  for (const item of tabs) item.link.start();
  await settle();
  assert(fake.open().length === 1 && fake.open()[0].tab === "a" && a.link.role === "leader" && b.link.role === "follower" && c.link.role === "follower", `three tabs opened ${fake.open().length} streams: ${tabs.map((item) => item.link.role).join()}`);
  const stream = () => fake.open()[0];

  // The stream opens: every tab reads Live.
  stream().handlers.open();
  await settle();
  assert(tabs.every((item) => item.link.state === "live"), `the tabs read ${tabs.map((item) => item.link.state).join()}`);

  // The server's opening events reach every tab once, in order.
  const startedEvent = { type: "check.started", run: "run0000001", repo: "demo", at: "2026-12-03T10:00:00.000Z", source: "cli", frozen: false };
  stream().handlers.event("check.started", startedEvent);
  stream().handlers.event("ready", { open: ["run0000001"] });
  await settle();
  const order = (item: { seen: Array<{ type: StreamEvent; data: any }> }) => item.seen.map(({ type, data }) => `${type}:${data.run ?? data.open.join("+")}`).join();
  for (const item of tabs) assert(order(item) === "check.started:run0000001,ready:run0000001", `tab ${item.name} saw ${order(item)}`);

  // A tab opened later learns the state and the runs going, without a stream of its own.
  const d = fake.tab("d");
  d.link.start();
  await settle();
  await settle();
  assert(fake.open().length === 1 && d.link.role === "follower" && d.link.state === "live", `a late tab opened a stream or missed the state: ${d.link.role} ${d.link.state}`);
  assert(d.seen.some(({ type, data }) => type === "check.started" && data.run === "run0000001") && d.seen.some(({ type, data }) => type === "ready" && data.open.includes("run0000001")), `a late tab missed the run going: ${order(d)}`);

  // The run ends: each tab hears it once. A hidden leader keeps streaming for the others.
  a.link.setHidden(true);
  stream().handlers.event("check.finished", { ...startedEvent, type: "check.finished", status: "ok", stages: [], duration_ms: 5 });
  await settle();
  for (const item of [a, b, c, d]) assert(item.seen.filter(({ type }) => type === "check.finished").length === 1, `tab ${item.name} heard the finished run ${item.seen.filter(({ type }) => type === "check.finished").length} times`);

  // The leader's tab closes: the next tab in line opens the one stream.
  a.link.stop();
  await settle();
  await settle();
  assert(fake.open().length === 1 && stream().tab === "b" && roleOf(b) === "leader" && fake.streams.length === 2, `after the leader closed: ${fake.open().map((item) => item.tab).join()} open, ${fake.streams.length} opened`);
  assert([b, c, d].every((item) => item.link.state === "connecting"), `after the handover the tabs read ${[b, c, d].map((item) => item.link.state).join()}`);

  // Until the new stream's own `ready`, a new tab hears the state but no list of runs: an
  // empty list would end the runs the other tabs show.
  const e = fake.tab("e");
  e.link.start();
  await settle();
  await settle();
  assert(e.link.state === "connecting" && !e.seen.some(({ type }) => type === "ready"), `a tab that opened during the handover was told ${order(e)}`);
  stream().handlers.open();
  stream().handlers.event("ready", { open: [] });
  await settle();
  assert([b, c, d, e].every((item) => item.link.state === "live" && item.seen.at(-1)?.type === "ready"), "the new stream's ready did not reach every tab");

  // The stream fails: every tab reads Offline; a follower's retry brings it back at once.
  stream().handlers.error();
  await settle();
  assert(fake.open().length === 0 && [b, c, d, e].every((item) => item.link.state === "offline"), `after an error: ${fake.open().length} open, ${[b, c, d, e].map((item) => item.link.state).join()}`);
  c.link.retryNow();
  await settle();
  assert(fake.open().length === 1 && stream().tab === "b" && [b, c, d, e].every((item) => item.link.state === "connecting"), "a follower's retry did not reconnect the leader");
  // Left alone, the leader comes back after its delay; a report from a dropped stream is ignored.
  const dropped = stream();
  dropped.handlers.error();
  dropped.handlers.open();
  assert(b.link.state === "offline", "a dropped stream's late report changed the state");
  await until(() => fake.open().length === 1, 2_000, "the leader reconnecting after its delay");
  for (const item of [b, c, d, e]) item.link.stop();
  await settle();
  assert(fake.open().length === 0, "a stopped tab kept its stream");

  // Without Web Locks or BroadcastChannel each tab streams alone, and lets go while hidden.
  const solo = fake.tab("solo", { shared: false });
  solo.link.start();
  assert(solo.link.role === "alone" && fake.open().length === 1 && stream().tab === "solo", "a tab without sharing did not stream alone");
  solo.link.setHidden(true);
  assert(fake.open().length === 0 && solo.link.state === "offline", "a hidden tab streaming alone kept its connection");
  solo.link.setHidden(false);
  assert(fake.open().length === 1 && stateOf(solo) === "connecting", "a tab streaming alone did not reconnect when shown");
  solo.link.stop();
  // A browser that refuses the lock leaves the tab streaming alone.
  const refused = fake.tab("refused", { lock: () => Promise.reject(new Error("The request is not allowed")) });
  refused.link.start();
  await settle();
  assert(refused.link.role === "alone" && fake.open().length === 1 && stream().tab === "refused", "a refused lock left the tab without a stream");
  refused.link.stop();
}

/**
 * The desktop app and the terminal console each start the console with a pipe on its stdin and
 * set their variable; when the pipe closes the console stops, and /api/console/runtime names the
 * shell. Started from a terminal for a browser, a closed stdin changes nothing.
 */
async function shellChecks(): Promise<void> {
  await withTemp("shell-stdin", async (dir) => {
    const env = { CI_ROOT: dir, CI_AGENT_SYNC_STATE: join(dir, "state") };
    for (const [variable, shell] of [["CI_AGENT_SYNC_TUI", "tui"], ["CI_AGENT_SYNC_DESKTOP", "desktop"], ["", "none"]] as const) {
      const atlas = startAtlas(variable ? { ...env, [variable]: "1" } : env, "pipe");
      try {
        const port = await atlas.port;
        const runtime = await (await fetch(`http://127.0.0.1:${port}/api/console/runtime`)).json();
        assert(runtime.shell === shell && runtime.desktop === (shell === "desktop"), `with ${variable || "no shell variable"} the runtime said shell ${runtime.shell}, desktop ${runtime.desktop}`);
        atlas.child.stdin?.end();
        if (shell === "none") {
          await sleep(500);
          assert(atlas.child.exitCode === null && atlas.child.signalCode === null, "a console no shell started stopped when its stdin closed");
          atlas.child.kill("SIGTERM");
        }
        const code = await within(atlas.exited, 5_000, `stopping the console started by the ${shell} shell`);
        assert(code === 0, `the console started by the ${shell} shell exited with ${code}`);
      } finally {
        if (atlas.child.exitCode === null && atlas.child.signalCode === null) atlas.child.kill("SIGKILL");
      }
    }
  });
}

/** Whether a process with this pid is still there. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A shell that goes away while its console checks: the console kills the tools and leaves at
 * once, so none is left behind, the run log shows the check as stopped rather than failed,
 * and the check's work folder goes. A tool asked for after that ends the process.
 */
async function shellGoneChecks(): Promise<void> {
  if (process.platform === "win32") return;
  await withTemp("shell-gone", async (dir) => {
    const workspace = join(dir, "ws");
    const state = join(dir, "state");
    const temporary = join(dir, "tmp");
    const pids = join(dir, "pids");
    const demo = join(workspace, "demo");
    mkdirSync(workspace);
    mkdirSync(temporary);
    specRepo(demo);
    // A tool that keeps going, with a child of its own, as a slow model check would.
    mkdirSync(join(demo, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(demo, "node_modules", ".bin", "quint"), `#!/bin/sh\n[ "$1" = "--version" ] && echo 0.34.0 && exit 0\nsleep 30 &\necho "$$ $!" >> '${pids}'\nwait\n`, { mode: 0o755 });
    const atlas = startAtlas({ CI_ROOT: workspace, CI_AGENT_SYNC_STATE: state, TMPDIR: temporary, CI_AGENT_SYNC_TUI: "1" }, "pipe");
    const tools: number[] = [];
    try {
      const port = await atlas.port;
      const origin = `http://127.0.0.1:${port}`;
      const token = /<meta name="agent-atlas-token" content="([A-Za-z0-9_-]{43})" \/>/u.exec(await (await fetch(`${origin}/`)).text())?.[1] ?? "";
      // The console leaves without answering.
      const checking = fetch(`${origin}/api/action/spec-check`, { method: "POST", headers: { "content-type": "application/json", origin, [TOKEN_HEADER]: token }, body: JSON.stringify({ repo: "demo", tab: "tab_fromTest01", confirm: true }) }).then((response) => response.status, () => "no answer");
      await until(() => existsSync(pids) && readFileSync(pids, "utf8").endsWith("\n"), 30_000, "the check's tool starting");
      tools.push(...readFileSync(pids, "utf8").trim().split(/\s+/u).map(Number));
      atlas.child.stdin?.end();
      const code = await within(atlas.exited, 3_000, "the console leaving while its check ran");
      assert(code === 0, `the console left with ${code}`);
      assert((await checking) === "no answer", "the console answered a check it stopped");
      await until(() => !tools.some(alive), 3_000, "the check's tools stopping");
      const runs = readRuns(join(state, RUN_LOG_FILE));
      assert(runs.filter((run) => run.type === "check.started").length === 1 && !runs.some((run) => run.type === "check.finished"), `the run log holds ${JSON.stringify(runs)}`);
      const left = readdirSync(temporary).filter((name) => name.startsWith("agent-sync-pipeline-"));
      assert(left.length === 0, `the check's work folder was left behind: ${left.join()}`);
    } finally {
      for (const pid of tools.filter(alive)) process.kill(pid, "SIGKILL");
      if (atlas.child.exitCode === null && atlas.child.signalCode === null) atlas.child.kill("SIGKILL");
    }
    const core = pathToFileURL(join(ROOT, "src", "core.ts")).href;
    const marker = join(dir, "ran");
    const script = `import { killCommandsForExit, runCommandAsync } from ${JSON.stringify(core)}; killCommandsForExit(); await runCommandAsync("touch", [${JSON.stringify(marker)}]); console.log("went on");`;
    const after = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script], { cwd: ROOT, encoding: "utf8", timeout: 30_000 });
    assert(after.status === 0 && after.stdout === "" && !existsSync(marker), `a command asked for after the shell left ran: ${after.status} ${after.stdout}${after.stderr}`);
  });
}

export async function liveChecks(): Promise<string[]> {
  await shellChecks();
  await shellGoneChecks();
  await runLogChecks();
  payloadChecks();
  const skipped = await toolPathChecks();
  await followerChecks();
  await hubChecks();
  await linkChecks();
  await cliChecks();
  await endpointChecks();
  return skipped;
}
