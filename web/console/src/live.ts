// Live updates: one EventSource per tab on /api/console/events. A check that starts anywhere
// on this machine (in a terminal with `agentctl spec check`, or in another console tab) marks
// its repository running; when it ends, the stored run, the top bar and the Activity drawer
// update, and a toast says where it ran. This tab's own checks come back on the stream too,
// tagged with its TAB_ID, and are left to runChecks().

import { h, toast } from "./dom.ts";
import { TAB_ID, type CheckEvent } from "./api.ts";
import { addJob, emit, saveRun, store, type Job } from "./store.ts";

export type LiveState = "connecting" | "live" | "offline";

export const live = { state: "connecting" as LiveState };

const MAX_DELAY_MS = 30_000;
/** Runs started elsewhere that have not ended yet, by run id. */
const remote = new Map<string, { repo: string; job: Job }>();
let source: EventSource | undefined;
let delay = 1_000;
let retry: number | undefined;

function setState(state: LiveState): void {
  if (live.state === state) return;
  live.state = state;
  emit("chrome");
}

function repoName(id: string): string {
  return store.repos.find((repo) => repo.id === id)?.name ?? id;
}

function where(event: CheckEvent): string {
  return event.source === "console" ? "another console tab" : "a terminal";
}

/** The verdict the pipeline pill gives a finished run: only ten passing stages are all green. */
export function headline(event: Pick<CheckEvent, "status" | "stages" | "source">): string {
  const stages = event.stages ?? [];
  if (event.status === "stopped") return "stopped before it finished";
  if (stages.length === 0) {
    if (event.source === "console") return "it could not run";
    return event.status === "ok" ? "registry checks passed" : "a registry check failed";
  }
  const count = (status: string) => stages.filter((stage) => stage.status === status).length;
  const skipped = stages.filter((stage) => !["ok", "warn", "error"].includes(stage.status)).length;
  return count("error") ? `${count("error")} failing` : count("warn") ? `${count("warn")} to review` : skipped ? `No failures · ${skipped} skipped` : "All green";
}

/** Redraw the open view only when it draws this repository's run; other views keep their state. */
function scope(repos: string[]): "view" | "chrome" {
  const route = window.location.hash.replace(/^#\/?/u, "").split("?")[0] || "overview";
  return repos.includes(store.repo) && (route === "overview" || route === "pipeline") ? "view" : "chrome";
}

function started(event: CheckEvent): void {
  if (event.tab === TAB_ID || remote.has(event.run)) return;
  const job = addJob(`10-stage check in ${where(event)}`, event.repo, event.at);
  remote.set(event.run, { repo: event.repo, job });
  store.running.add(event.repo);
  emit(scope([event.repo]));
}

function finished(event: CheckEvent): void {
  if (event.tab === TAB_ID) return;
  const known = remote.get(event.run);
  remote.delete(event.run);
  if (known) store.running.delete(event.repo);
  // A stopped run this tab never saw start is old news.
  else if (event.status === "stopped") return;
  const job = known?.job ?? addJob(`10-stage check in ${where(event)}`, event.repo, event.at);
  const verdict = headline(event);
  job.status = event.status === "ok" ? "ok" : event.status === "stopped" ? "warn" : "error";
  job.message = event.status === "stopped" ? "Stopped before it finished" : event.next?.action ?? verdict;
  job.finished = event.at;
  if (event.stages?.length) {
    saveRun(event.repo, { kind: "spec-check", status: event.status ?? "error", repo: event.repo, duration_ms: event.duration_ms ?? 0, stages: event.stages, next: event.next, at: event.at });
  }
  toast(
    event.status === "stopped" ? `Check stopped in ${where(event)} before it finished: ${repoName(event.repo)}` : `Check finished in ${where(event)}: ${repoName(event.repo)} - ${verdict}`,
    event.status === "ok" ? "ok" : event.status === "stopped" ? "warn" : "error",
  );
  emit(scope([event.repo]));
}

/** After (re)connecting: any run this tab still shows running that the server no longer has ended meanwhile. */
function ready(open: string[]): void {
  const still = new Set(open);
  const ended: string[] = [];
  for (const [run, item] of remote) {
    if (still.has(run)) continue;
    remote.delete(run);
    store.running.delete(item.repo);
    item.job.status = "warn";
    item.job.message = "Ended while this tab was offline; run the check again to see the outcome.";
    item.job.finished = new Date().toISOString();
    ended.push(item.repo);
  }
  if (ended.length) emit(scope(ended));
}

function parse(message: Event): any {
  try {
    return JSON.parse(String((message as MessageEvent).data));
  } catch {
    return undefined;
  }
}

function isCheckEvent(value: any): value is CheckEvent {
  return Boolean(value) && typeof value.run === "string" && typeof value.repo === "string" && typeof value.at === "string";
}

function connect(): void {
  window.clearTimeout(retry);
  retry = undefined;
  source?.close();
  setState("connecting");
  const events = new EventSource("/api/console/events");
  source = events;
  events.onopen = () => {
    delay = 1_000;
    setState("live");
  };
  events.addEventListener("check.started", (message) => {
    const event = parse(message);
    if (isCheckEvent(event)) started(event);
  });
  events.addEventListener("check.finished", (message) => {
    const event = parse(message);
    if (isCheckEvent(event)) finished(event);
  });
  events.addEventListener("ready", (message) => {
    const data = parse(message);
    ready(Array.isArray(data?.open) ? data.open.map(String) : []);
  });
  events.onerror = () => {
    // The browser retries at a fixed pace, and never after an HTTP error such as 503. Close
    // it and retry with a growing delay instead.
    events.close();
    if (source !== events) return;
    source = undefined;
    setState("offline");
    retry = window.setTimeout(connect, delay + Math.floor(Math.random() * 500));
    delay = Math.min(delay * 2, MAX_DELAY_MS);
  };
}

/** Subscribe to the live check events, and come back when the network or the tab does. */
export function startLive(): void {
  if (typeof EventSource === "undefined") {
    setState("offline");
    return;
  }
  connect();
  const soon = () => {
    if (live.state !== "offline") return;
    delay = 1_000;
    connect();
  };
  window.addEventListener("online", soon);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) soon();
  });
}

/** The sidebar chip: where this console answers, and whether live updates arrive. */
export function liveChip(place: string): HTMLElement {
  const word = live.state === "live" ? "Live" : live.state === "connecting" ? "Connecting" : "Offline";
  const detail = live.state === "live"
    ? "Checks started in a terminal or another tab show up here as they run."
    : live.state === "connecting"
      ? "Connecting to the live check events."
      : "Live updates stopped; retrying with a growing delay.";
  return h(
    "span",
    { class: `local-chip live-${live.state}`, title: `This console answers on 127.0.0.1 only. ${detail}` },
    h("span", { class: "status-dot", "aria-hidden": "true" }),
    `${place} · ${word}`,
  );
}
