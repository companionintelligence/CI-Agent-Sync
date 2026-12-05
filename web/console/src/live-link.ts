// One live event stream per browser, however many console tabs are open. A browser opens at
// most six HTTP/1.1 connections to one host, and an event stream holds one for as long as the
// tab is open: a stream in every tab would leave the sixth tab, and every request after it,
// waiting for a connection that never frees.
//
// So every tab asks for the same Web Lock. The tab that holds it opens the stream and passes
// each event, and whether the stream is live, to the other tabs over a BroadcastChannel; a
// tab that opens later says hello and gets the runs still going. When the holding tab closes,
// the browser hands the lock to the next tab, which opens the stream. Where either API is
// missing, each tab streams alone and closes its stream while it is hidden.
//
// This file uses no DOM or browser global, so the tests drive it with fakes; live.ts connects
// it to EventSource, BroadcastChannel and navigator.locks.

export type LiveState = "connecting" | "live" | "offline";
export type StreamEvent = "check.started" | "check.finished" | "ready";
export const STREAM_EVENTS: readonly StreamEvent[] = ["check.started", "check.finished", "ready"];

export type StreamHandlers = { open(): void; error(): void; event(type: StreamEvent, data: unknown): void };
export type Stream = { close(): void };
/** The tabs of this origin, minus this one: what one posts, the others receive. */
export type Channel = { post(message: unknown): void; listen(receive: (message: unknown) => void): void; close(): void };

export type LinkOptions = {
  /** Open the event stream and report on it; the link closes it when it is done with it. */
  connect(handlers: StreamHandlers): Stream;
  /** The other tabs. Without it, or without `lock`, this tab streams alone. */
  channel?: Channel;
  /** Run `hold` once this tab holds the browser-wide lock, which it keeps until `hold`'s promise settles. */
  lock?: (hold: () => Promise<void>) => Promise<unknown>;
  onState(state: LiveState): void;
  onEvent(type: StreamEvent, data: unknown): void;
  minDelayMs?: number;
  maxDelayMs?: number;
  /** 0 to 1, for the random part of a reconnect delay. */
  random?: () => number;
};

/** follower: another tab streams; leader: this tab streams for all; alone: no sharing here. */
export type Role = "follower" | "leader" | "alone";

type Message =
  | { kind: "event"; type: StreamEvent; data: unknown }
  | { kind: "state"; state: LiveState }
  | { kind: "hello" }
  | { kind: "retry" };

const STATES: readonly LiveState[] = ["connecting", "live", "offline"];
// The server keeps at most 64 runs open; a few more than that covers a reconnect.
const MAX_RUNNING = 80;

function asMessage(value: unknown): Message | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  if (item.kind === "hello" || item.kind === "retry") return { kind: item.kind };
  if (item.kind === "state" && STATES.includes(item.state as LiveState)) return { kind: "state", state: item.state as LiveState };
  if (item.kind === "event" && STREAM_EVENTS.includes(item.type as StreamEvent)) return { kind: "event", type: item.type as StreamEvent, data: item.data };
  return undefined;
}

function runOf(data: unknown): string | undefined {
  const run = data && typeof data === "object" ? (data as { run?: unknown }).run : undefined;
  return typeof run === "string" ? run : undefined;
}

export class LiveLink {
  role: Role = "follower";
  state: LiveState = "connecting";
  private readonly options: LinkOptions;
  private readonly minDelay: number;
  private readonly maxDelay: number;
  private delay: number;
  private stream: Stream | undefined;
  // Bumped whenever a stream is dropped, so a late report from it is ignored.
  private generation = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private release: (() => void) | undefined;
  // As the leader: the started event of each run still going, for tabs that open later.
  private readonly running = new Map<string, unknown>();
  // As the leader: the stream has sent `ready`, so `running` matches the server.
  private synced = false;
  private hidden = false;
  private stopped = false;

  constructor(options: LinkOptions) {
    this.options = options;
    this.minDelay = options.minDelayMs ?? 1_000;
    this.maxDelay = options.maxDelayMs ?? 30_000;
    this.delay = this.minDelay;
  }

  start(): void {
    const { channel, lock } = this.options;
    if (!channel || !lock) {
      this.alone();
      return;
    }
    channel.listen((value) => this.receive(value));
    const hold = () =>
      new Promise<void>((letGo) => {
        if (this.stopped || this.role === "alone") {
          letGo();
          return;
        }
        this.release = letGo;
        this.role = "leader";
        this.connect();
      });
    let asked: Promise<unknown>;
    try {
      asked = lock(hold);
    } catch (error) {
      asked = Promise.reject(error);
    }
    // A browser that refuses the lock leaves this tab to stream alone.
    asked.catch(() => {
      if (!this.stopped && this.role === "follower") this.alone();
    });
    channel.post({ kind: "hello" });
  }

  /** The network or the tab is back: try again now. A follower asks the tab that streams. */
  retryNow(): void {
    if (this.stopped) return;
    if (this.role === "follower") {
      this.options.channel?.post({ kind: "retry" });
      return;
    }
    if (this.state !== "offline" || this.hidden) return;
    this.delay = this.minDelay;
    this.connect();
  }

  /**
   * A tab that streams alone lets go of its connection while hidden and opens it again when
   * shown. The leader keeps its stream: the other tabs depend on it.
   */
  setHidden(hidden: boolean): void {
    if (this.stopped || this.role !== "alone" || hidden === this.hidden) return;
    this.hidden = hidden;
    if (hidden) {
      this.drop();
      this.setState("offline");
      return;
    }
    this.delay = this.minDelay;
    this.connect();
  }

  /** Close the stream, let go of the lock and leave the channel, for good. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.drop();
    this.release?.();
    this.release = undefined;
    this.options.channel?.close();
  }

  private alone(): void {
    this.role = "alone";
    this.connect();
  }

  private connect(): void {
    this.drop();
    this.setState("connecting");
    const generation = this.generation;
    const current = () => generation === this.generation && !this.stopped;
    this.stream = this.options.connect({
      open: () => {
        if (!current()) return;
        this.delay = this.minDelay;
        this.setState("live");
      },
      error: () => {
        if (!current()) return;
        // EventSource retries at its own fixed pace, and never after an HTTP error such as a
        // 503: drop it and come back after a growing delay instead.
        this.drop();
        this.setState("offline");
        const wait = this.delay + Math.floor((this.options.random ?? Math.random)() * 500);
        this.delay = Math.min(this.delay * 2, this.maxDelay);
        this.retry = setTimeout(() => {
          this.retry = undefined;
          if (!this.stopped) this.connect();
        }, wait);
      },
      event: (type, data) => {
        if (current()) this.deliver(type, data);
      },
    });
  }

  private drop(): void {
    this.generation += 1;
    if (this.retry !== undefined) clearTimeout(this.retry);
    this.retry = undefined;
    this.stream?.close();
    this.stream = undefined;
    this.synced = false;
  }

  private deliver(type: StreamEvent, data: unknown): void {
    if (this.role === "leader") {
      this.track(type, data);
      this.options.channel?.post({ kind: "event", type, data });
    }
    this.options.onEvent(type, data);
  }

  private track(type: StreamEvent, data: unknown): void {
    const run = runOf(data);
    if (type === "check.started" && run) {
      this.running.set(run, data);
      if (this.running.size > MAX_RUNNING) this.running.delete(this.running.keys().next().value as string);
    } else if (type === "check.finished" && run) {
      this.running.delete(run);
    } else if (type === "ready") {
      const listed = data && typeof data === "object" ? (data as { open?: unknown }).open : undefined;
      const open = new Set(Array.isArray(listed) ? listed.map(String) : []);
      for (const id of [...this.running.keys()]) if (!open.has(id)) this.running.delete(id);
      this.synced = true;
    }
  }

  private receive(value: unknown): void {
    const message = asMessage(value);
    if (!message || this.stopped) return;
    if (this.role === "leader") {
      if (message.kind === "hello") this.greet();
      else if (message.kind === "retry") this.retryNow();
      return;
    }
    if (this.role !== "follower") return;
    if (message.kind === "state") this.setState(message.state);
    else if (message.kind === "event") this.options.onEvent(message.type, message.data);
  }

  /**
   * A tab opened: tell it whether the stream is live and which runs are going. Until the
   * stream's own `ready` arrives the leader does not know the runs yet, and says nothing about
   * them: that `ready` reaches every tab anyway.
   */
  private greet(): void {
    const channel = this.options.channel;
    if (!channel) return;
    channel.post({ kind: "state", state: this.state });
    if (!this.synced) return;
    for (const data of this.running.values()) channel.post({ kind: "event", type: "check.started", data });
    channel.post({ kind: "event", type: "ready", data: { open: [...this.running.keys()] } });
  }

  private setState(state: LiveState): void {
    if (this.state === state) return;
    this.state = state;
    this.options.onState(state);
    if (this.role === "leader") this.options.channel?.post({ kind: "state", state });
  }
}
