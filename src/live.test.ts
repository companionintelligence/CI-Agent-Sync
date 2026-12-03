// Live check events: the run log that `agentctl spec check` and the console append to
// (src/run-log.ts), the follower that reads it, and GET /api/console/events, which streams it
// to console tabs (src/run-events.ts).

import { spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { TOKEN_HEADER } from "./atlas-web.ts";
import { ROOT, runCommand } from "./core.ts";
import { EVENTS_PATH, MAX_EVENT_STREAMS, RunLogFollower, createEventHub, eventPayload, parseRecord } from "./run-events.ts";
import { MAX_RECORD_BYTES, RUN_LOG_FILE, appendRun, beginRun, readRuns, stateDir, type RunRecord } from "./run-log.ts";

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
  const made = cli(["spec", "new", "--repo", path, "--name", "notes"]);
  assert(made.status === 0, `spec new failed: ${made.stderr || made.stdout}`);
  const registry = cli(["spec", "init", "--repo", path, "--apply"]);
  assert(registry.status === 0, `spec init failed: ${registry.stderr || registry.stdout}`);
}

function startAtlas(env: Record<string, string>): { child: ChildProcess; port: Promise<number>; exited: Promise<number | null> } {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "atlas", "--port", "0"], {
    cwd: ROOT,
    env: { ...process.env, CI_AGENT_SYNC_DESKTOP: "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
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
      // And a run open for hours ended without saying so.
      follower.sweep(Date.now() + 3 * 60 * 60 * 1_000);
      assert(seen.at(-1)?.run === "oldLive001" && seen.at(-1)?.status === "stopped" && follower.openRuns().length === 0, "a run open for hours was kept");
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
    mkdirSync(workspace);
    mkdirSync(outside);
    specRepo(demo);
    const atlas = startAtlas({ CI_ROOT: workspace, CI_AGENT_SYNC_STATE: state });
    const streams: Stream[] = [];
    try {
      const port = await atlas.port;
      const first = await openStream(port);
      streams.push(first);
      assert(first.status === 200 && String(first.headers["content-type"]).startsWith("text/event-stream") && first.headers["cache-control"] === "no-store" && first.headers["x-frame-options"] === "DENY", `the events route answered ${first.status} ${first.headers["content-type"]}`);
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
        for (const path of privatePaths(dir, workspace, demo, outside, state)) assert(!text.includes(path), "the event stream carried a private folder");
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

export async function liveChecks(): Promise<void> {
  await runLogChecks();
  payloadChecks();
  await followerChecks();
  await hubChecks();
  await cliChecks();
  await endpointChecks();
}
