// Live check events for the console. The server follows the run log (src/run-log.ts) and
// streams each check.started and check.finished to the open console tabs as server-sent
// events on GET /api/console/events. A repository is named by its workspace scan id only: a
// run in a folder the scan does not list is not streamed, and no record's path is sent.

import { closeSync, mkdirSync, openSync, readSync, statSync, watch, type FSWatcher, type Stats } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { workspaceRepos } from "./console-api.ts";
import { MAX_RECORD_BYTES, RUN_LOG_FILE, canonicalRepo, processAlive, runLogPath, type RunRecord } from "./run-log.ts";
import { pathScrubber } from "./scrub-paths.ts";

export const EVENTS_PATH = "/api/console/events";
/** The console pages' policy, without the frames a stream has no use for. */
export const EVENTS_POLICY = "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
/** Streams open at once; the next request gets 503. */
export const MAX_EVENT_STREAMS = 8;
/** A comment line this often keeps proxies and idle timers from closing a quiet stream. */
export const KEEPALIVE_MS = 15_000;
/** How often the log is read when no file-system event arrives. */
export const POLL_MS = 2_000;
// Tail read at start to learn which runs are still going.
const SEED_BYTES = 256 * 1024;
// A run with no finished record after this long ended without saying so.
const MAX_OPEN_MS = 2 * 60 * 60 * 1000;
const MAX_OPEN_RUNS = 64;
// A tab that stops reading is dropped before its buffer grows past this.
const MAX_BUFFERED = 256 * 1024;
const RUN_ID = /^[A-Za-z0-9_-]{1,64}$/u;
const TAB_ID = /^[A-Za-z0-9_-]{8,64}$/u;

function statOf(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

/** A log line as a record, or undefined when it is not one of ours. */
export function parseRecord(line: string): RunRecord | undefined {
  let value: any;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  if (value.type !== "check.started" && value.type !== "check.finished") return undefined;
  if (typeof value.run !== "string" || !RUN_ID.test(value.run)) return undefined;
  if (typeof value.repo !== "string" || !isAbsolute(value.repo)) return undefined;
  if (typeof value.at !== "string") return undefined;
  return value as RunRecord;
}

export type FollowerOptions = { pollMs?: number; onRecord: (record: RunRecord) => void };

/**
 * Follow the run log: read only the bytes appended since the last look, keep a partial
 * last line until its newline arrives, and when the file is rotated finish the old one
 * (now runs.jsonl.1) before starting the new one. fs.watch on the folder says when to look;
 * a timer looks anyway, for file systems that send no events.
 */
export class RunLogFollower {
  readonly file: string;
  private readonly pollMs: number;
  private readonly onRecord: (record: RunRecord) => void;
  private readonly open = new Map<string, RunRecord>();
  private offset = 0;
  private ino: number | undefined;
  private partial = "";
  private discarding = false;
  private decoder = new StringDecoder("utf8");
  private timer: NodeJS.Timeout | undefined;
  private soon: NodeJS.Timeout | undefined;
  private watcher: FSWatcher | undefined;
  private watchRetryAt = 0;

  constructor(file: string, options: FollowerOptions) {
    this.file = file;
    this.pollMs = options.pollMs ?? POLL_MS;
    this.onRecord = options.onRecord;
  }

  /** Records appended from now on are news. The tail says which runs are still going. */
  start(): void {
    const info = statOf(this.file);
    if (info) {
      this.ino = info.ino;
      this.offset = info.size;
      this.seed(info.size);
    }
    this.watchFolder();
    this.timer = setInterval(() => this.poll(), this.pollMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.soon) clearTimeout(this.soon);
    this.timer = undefined;
    this.soon = undefined;
    this.watcher?.close();
    this.watcher = undefined;
  }

  /** Read whatever was appended since the last look. */
  poll(): void {
    if (!this.watcher && Date.now() >= this.watchRetryAt) this.watchFolder();
    const info = statOf(this.file);
    if (this.ino !== undefined && info?.ino !== this.ino) {
      // Rotated (moved to runs.jsonl.1) or removed: finish what the old file got since the
      // last look, then read the new one from its first byte.
      const old = statOf(`${this.file}.1`);
      if (old && old.ino === this.ino && old.size > this.offset) this.read(`${this.file}.1`, old.size);
      this.reset(undefined);
    }
    if (!info) return;
    if (this.ino === undefined) this.ino = info.ino;
    // Truncated in place: start again from the top.
    if (info.size < this.offset) this.reset(info.ino);
    if (info.size > this.offset) this.read(this.file, info.size);
  }

  /** Runs that started and have not finished, after dropping those that ended silently. */
  openRuns(): RunRecord[] {
    this.sweep();
    return [...this.open.values()];
  }

  /**
   * A run whose process is gone, or that started too long ago, ended without a record (a
   * crash or a kill): report it as stopped, so no tab shows it running for ever. The stopped
   * record holds only the fields a started record has, whatever else its line carried.
   */
  sweep(now: number = Date.now()): void {
    for (const [id, record] of [...this.open]) {
      const age = now - Date.parse(record.at);
      if (processAlive(record.pid) && !(age > MAX_OPEN_MS)) continue;
      this.open.delete(id);
      const { run, pid, repo, source, tab, frozen } = record;
      this.deliver({ v: 1, type: "check.finished", run, pid, at: new Date(now).toISOString(), repo, source, ...(tab === undefined ? {} : { tab }), frozen, status: "stopped", stages: [], duration_ms: Number.isFinite(age) ? Math.max(0, age) : 0 });
    }
  }

  private seed(size: number): void {
    const start = Math.max(0, size - SEED_BYTES);
    let text = "";
    try {
      const fd = openSync(this.file, "r");
      try {
        const buffer = Buffer.alloc(size - start);
        const count = readSync(fd, buffer, 0, buffer.length, start);
        text = buffer.subarray(0, count).toString("utf8");
      } finally {
        closeSync(fd);
      }
    } catch {
      return;
    }
    const lines = text.split("\n");
    // A read that starts mid-file starts mid-line.
    if (start > 0) lines.shift();
    for (const line of lines) {
      const record = line && line.length <= MAX_RECORD_BYTES ? parseRecord(line) : undefined;
      if (record) this.track(record);
    }
    // Runs that ended silently before this server looked are old news: drop them quietly.
    const now = Date.now();
    for (const [id, record] of [...this.open]) if (!processAlive(record.pid) || now - Date.parse(record.at) > MAX_OPEN_MS) this.open.delete(id);
  }

  /**
   * Hand one record on. A callback that throws costs that record only: the lines after it in
   * the same read are still read, and a sweep from a timer never throws.
   */
  private deliver(record: RunRecord): void {
    try {
      this.onRecord(record);
    } catch {
      // Only this record is lost; the open runs already reflect it.
    }
  }

  private track(record: RunRecord): void {
    if (record.type === "check.finished") {
      this.open.delete(record.run);
      return;
    }
    this.open.set(record.run, record);
    if (this.open.size > MAX_OPEN_RUNS) this.open.delete(this.open.keys().next().value as string);
  }

  private reset(ino: number | undefined): void {
    this.ino = ino;
    this.offset = 0;
    this.partial = "";
    this.discarding = false;
    this.decoder = new StringDecoder("utf8");
  }

  private read(path: string, end: number): void {
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      return;
    }
    try {
      const buffer = Buffer.alloc(64 * 1024);
      while (this.offset < end) {
        const count = readSync(fd, buffer, 0, Math.min(buffer.length, end - this.offset), this.offset);
        if (count <= 0) break;
        this.offset += count;
        this.consume(this.decoder.write(buffer.subarray(0, count)));
      }
    } catch {
      // A read failed before the offset moved past it: stop here, and the next look resumes
      // from the same offset. A record that cannot be sent never ends up here (deliver()).
    } finally {
      closeSync(fd);
    }
  }

  private consume(text: string): void {
    let rest = text;
    if (this.discarding) {
      const newline = rest.indexOf("\n");
      if (newline === -1) return;
      rest = rest.slice(newline + 1);
      this.discarding = false;
    }
    const lines = `${this.partial}${rest}`.split("\n");
    this.partial = lines.pop() ?? "";
    // A line this long is not a record: skip it up to its newline.
    if (this.partial.length > MAX_RECORD_BYTES) {
      this.partial = "";
      this.discarding = true;
    }
    for (const line of lines) {
      const record = line && line.length <= MAX_RECORD_BYTES ? parseRecord(line) : undefined;
      if (!record) continue;
      this.track(record);
      this.deliver(record);
    }
  }

  private watchFolder(): void {
    this.watchRetryAt = Date.now() + 30_000;
    try {
      const folder = dirname(this.file);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const watcher = watch(folder, { persistent: false });
      watcher.on("change", (_event, name) => {
        if (!name || String(name).startsWith(RUN_LOG_FILE)) this.pollSoon();
      });
      watcher.on("error", () => {
        watcher.close();
        if (this.watcher === watcher) this.watcher = undefined;
      });
      this.watcher = watcher;
    } catch {
      // No events here; the timer keeps reading.
      this.watcher = undefined;
    }
  }

  private pollSoon(): void {
    if (this.soon) return;
    this.soon = setTimeout(() => {
      this.soon = undefined;
      this.poll();
    }, 25);
    this.soon.unref();
  }
}

/** The workspace scan id of a checked folder, or null; the scan is reused for a few seconds. */
export function repoIdResolver(ttlMs = 3_000, scan: () => { path: string; id: string }[] = () => workspaceRepos().repos): (path: string) => string | null {
  let built = -Infinity;
  let index = new Map<string, string>();
  return (path: string) => {
    if (Date.now() - built > ttlMs) {
      index = new Map();
      for (const repo of scan()) index.set(canonicalRepo(repo.path), repo.id);
      built = Date.now();
    }
    return index.get(canonicalRepo(path)) ?? null;
  };
}

/**
 * Text from a record with the repository's path shown as `.`, this server's temporary folder
 * as `$TMPDIR` and the home folder as `~`, so a path under the home folder reads `~/…` in
 * full; any other absolute path, such as where a tool is installed or another process's
 * temporary folder outside the home folder, is cut to its last part (`…/quint`). A field
 * that is not a string reads as empty: the log is read as untrusted input, and String() of
 * an object such as {"toString":1} throws.
 */
export function scrubber(repo: string): (text: unknown, limit: number) => string {
  // The longest folder is swapped first, so a repository under the home folder becomes `.`.
  const scrub = pathScrubber([
    [repo, "."],
    [canonicalRepo(repo), "."],
    [canonicalRepo(tmpdir()), "$TMPDIR"],
    [tmpdir(), "$TMPDIR"],
    [homedir(), "~"],
  ]);
  return (text, limit) => {
    const value = scrub(typeof text === "string" ? text : "");
    return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
  };
}

/**
 * How many registry results of a finished record did not pass without failing the check: the
 * entries whose advisory gate let them fail or go unrun (`warn`), counted from the totals when
 * the log kept only some of them.
 */
function advisoryFailures(record: RunRecord): number {
  const totals = record.check_totals;
  if (totals && typeof totals === "object") return typeof totals.warn === "number" && Number.isFinite(totals.warn) ? Math.max(0, Math.round(totals.warn)) : 0;
  const checks = Array.isArray(record.checks) ? record.checks : Array.isArray(record.partial) ? record.partial : [];
  return checks.filter((check) => check?.status === "warn").length;
}

/**
 * The browser's copy of a record: the repository's scan id instead of its path, and only
 * the fields the console reads, each bounded. Null when the scan does not list the folder.
 */
export function eventPayload(record: RunRecord, repoId: (path: string) => string | null): Record<string, unknown> | null {
  const repo = repoId(record.repo);
  if (!repo) return null;
  const clean = scrubber(record.repo);
  const base = {
    type: record.type,
    run: record.run,
    repo,
    at: clean(record.at, 40),
    source: record.source === "console" ? "console" : "cli",
    ...(typeof record.tab === "string" && TAB_ID.test(record.tab) ? { tab: record.tab } : {}),
    frozen: record.frozen === true,
  };
  if (record.type === "check.started") return base;
  const stages = Array.isArray(record.stages) ? record.stages.slice(0, 20) : [];
  const advisory = advisoryFailures(record);
  return {
    ...base,
    status: record.status === "ok" || record.status === "stopped" ? record.status : "error",
    stages: stages.map((stage) => ({ stage: clean(stage?.stage, 40), status: clean(stage?.status, 20), reason: clean(stage?.reason, 600) })),
    ...(record.next && typeof record.next.action === "string" ? { next: { ...(record.next.stage ? { stage: clean(record.next.stage, 40) } : {}), action: clean(record.next.action, 2_000) } } : {}),
    duration_ms: typeof record.duration_ms === "number" && Number.isFinite(record.duration_ms) ? Math.max(0, Math.round(record.duration_ms)) : 0,
    ...(advisory > 0 ? { advisory_failed: advisory } : {}),
  };
}

function eventText(record: RunRecord, repoId: (path: string) => string | null): string | null {
  const payload = eventPayload(record, repoId);
  return payload ? `event: ${record.type}\ndata: ${JSON.stringify(payload)}\n\n` : null;
}

type Answer = { status: number; type: string; body: string };

export type EventHub = {
  /** Take over the response as an event stream, or return the refusal to send instead. */
  serve(request: IncomingMessage, response: ServerResponse): Answer | null;
  /** End every stream and stop following the log. */
  close(): void;
  readonly streams: number;
};

const JSON_TYPE = "application/json; charset=utf-8";

/**
 * The live event streams of one server. The log is followed only while a stream is open:
 * the first stream starts the follower and the keepalive timer, the last one to close
 * stops them.
 */
export function createEventHub(options: { file?: string; pollMs?: number; keepaliveMs?: number; maxStreams?: number; repoId?: (path: string) => string | null } = {}): EventHub {
  const streams = new Set<ServerResponse>();
  const repoId = options.repoId ?? repoIdResolver();
  const maxStreams = options.maxStreams ?? MAX_EVENT_STREAMS;
  let follower: RunLogFollower | undefined;
  let keepalive: NodeJS.Timeout | undefined;

  const write = (stream: ServerResponse, text: string): void => {
    if (stream.writableLength > MAX_BUFFERED) stream.destroy();
    else stream.write(text);
  };
  const broadcast = (record: RunRecord): void => {
    if (streams.size === 0) return;
    const text = eventText(record, repoId);
    if (text) for (const stream of streams) write(stream, text);
  };
  const begin = (): RunLogFollower => {
    if (follower) return follower;
    follower = new RunLogFollower(options.file ?? runLogPath(), { pollMs: options.pollMs, onRecord: broadcast });
    follower.start();
    keepalive = setInterval(() => {
      follower?.sweep();
      for (const stream of streams) write(stream, ": keepalive\n\n");
    }, options.keepaliveMs ?? KEEPALIVE_MS);
    keepalive.unref();
    return follower;
  };
  const end = (): void => {
    if (keepalive) clearInterval(keepalive);
    keepalive = undefined;
    follower?.stop();
    follower = undefined;
  };

  return {
    get streams() {
      return streams.size;
    },
    serve(request, response) {
      if (request.method !== "GET") return { status: 405, type: JSON_TYPE, body: JSON.stringify({ status: "error", message: "The live event stream answers GET only" }) };
      if (streams.size >= maxStreams) return { status: 503, type: JSON_TYPE, body: JSON.stringify({ status: "error", message: `At most ${maxStreams} live connections; close another console tab` }) };
      const current = begin();
      // Before this stream joins, so a run swept as stopped here reaches only the tabs that
      // saw it start.
      const running = current.openRuns();
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": EVENTS_POLICY,
      });
      request.socket.setNoDelay(true);
      response.on("error", () => response.destroy());
      response.on("close", () => {
        streams.delete(response);
        if (streams.size === 0) end();
      });
      streams.add(response);
      // The runs still going, then `ready` with their ids: a tab that reconnects drops the
      // runs that ended while it was away.
      let opening = "retry: 5000\n\n";
      const open: string[] = [];
      for (const record of running) {
        const text = eventText(record, repoId);
        if (!text) continue;
        opening += text;
        open.push(record.run);
      }
      write(response, `${opening}event: ready\ndata: ${JSON.stringify({ open })}\n\n`);
      return null;
    },
    close() {
      for (const stream of streams) stream.end();
      streams.clear();
      end();
    },
  };
}
