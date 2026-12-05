// Live updates from /api/console/events. A check that starts anywhere on this machine (in a
// terminal with `agentctl spec check`, or in another console tab) marks its repository
// running, and when it ends a toast says where it ran. Either way the repository's status is
// asked again, the dots repaint, and the open view redraws only when it draws that status.
// This tab's own checks come back on the stream too, tagged with its TAB_ID, and are left to
// runChecks(). One tab per browser holds the stream and passes its events to the others
// (live-link.ts).

import { h, toast } from "./dom.ts";
import { TAB_ID, type CheckEvent } from "./api.ts";
import { chipLead, guardStream } from "./hub.ts";
import { LiveLink, STREAM_EVENTS, type Channel, type LiveState, type StreamEvent } from "./live-link.ts";
import { resolveHash } from "./routes.ts";
import { forgetSetup, forgetStatus, loadStatus } from "./status.ts";
import { addJob, emit, refreshDots, store, type Job } from "./store.ts";

export type { LiveState } from "./live-link.ts";

export const live = { state: "connecting" as LiveState };

const EVENTS_URL = "/api/console/events";
// One name for the lock and the channel: both are scoped to this console's origin.
const SHARE_NAME = "ci-agent-sync.console.live";
/** Runs started elsewhere that have not ended yet, by run id. */
const remote = new Map<string, { repo: string; job: Job }>();

/** Repaints the sidebar chip that is on the page, if one is. */
let repaintChip: (() => void) | undefined;

function setState(state: LiveState): void {
  if (live.state === state) return;
  live.state = state;
  // Only the chip shows the state. Repaint it in place: a stream that drops and retries, again
  // and again while the server is down, must not redraw the sidebar under the keyboard.
  repaintChip?.();
}

function repoName(id: string): string {
  return store.repos.find((repo) => repo.id === id)?.name ?? id;
}

function where(event: CheckEvent): string {
  return event.source === "console" ? "another console tab" : "a terminal";
}

/** The stages `agentctl spec check` runs on literate specs. */
const ALL_STAGES = 10;

/** Registry entries that failed or did not run without failing the run, as an advisory gate lets them. */
function advisoryFailed(event: Pick<CheckEvent, "advisory_failed">): number {
  const count = event.advisory_failed;
  return typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.round(count) : 0;
}

/** A finished run's verdict, as its toast says it: only ten passing stages are all green. */
function headline(event: Pick<CheckEvent, "status" | "stages" | "source" | "advisory_failed">): string {
  const stages = event.stages ?? [];
  const advisory = advisoryFailed(event);
  const unpassed = `${advisory} advisory ${advisory === 1 ? "check" : "checks"} did not pass`;
  if (event.status === "stopped") return "stopped before it finished";
  if (stages.length === 0) {
    if (event.source === "console") return "it could not run";
    // A registry run can skip a check, so it never reads as passed.
    if (event.status !== "ok") return "a registry check failed";
    return advisory ? unpassed : "no registry check failed";
  }
  const count = (status: string) => stages.filter((stage) => stage.status === status).length;
  const skipped = stages.filter((stage) => !["ok", "warn", "error"].includes(stage.status)).length;
  if (count("error")) return `${count("error")} failing`;
  // The run failed outside its stages, as when a registry check of a terminal run failed.
  if (event.status === "error") return "a check failed";
  if (advisory) return unpassed;
  if (count("warn")) return `${count("warn")} to review`;
  if (skipped) return `No failures · ${skipped} skipped`;
  return count("ok") === ALL_STAGES ? "All green" : "No failures";
}

/**
 * Whether the open view draws the check: Home, Setup's phase timeline and the Problems tab.
 * Every other view keeps its editors, drafts, simulator and prototype frame; the Spec screen
 * repaints in place from the new status (onStatus).
 */
function drawsStatus(): boolean {
  const { id, params } = resolveHash(window.location.hash);
  if (id === "home") return true;
  if (id === "setup") return params.get("section") === "workflows";
  return id === "spec" && !params.get("view") && params.get("tab") === "problems";
}

/** The picked repository's status again; once it answers, redraw what draws it. */
function refreshPicked(): void {
  const picked = store.repo;
  const redraw = () => {
    if (store.repo === picked) emit(drawsStatus() ? "view" : "chrome");
  };
  loadStatus(picked).then(redraw, redraw);
}

/** A repository's check began or ended: what was known about it is older than that. */
function changed(repo: string, ended: boolean): void {
  forgetStatus(repo);
  // A finished check changed what waits for sign-off, which the specs payload lists.
  if (ended) store.specs.delete(repo);
  refreshDots();
  emit("chrome");
  if (repo === store.repo) refreshPicked();
}

function started(event: CheckEvent): void {
  if (event.tab === TAB_ID || remote.has(event.run)) return;
  const job = addJob(`Check in ${where(event)}`, event.repo, event.at);
  remote.set(event.run, { repo: event.repo, job });
  store.running.add(event.repo);
  changed(event.repo, false);
}

function finished(event: CheckEvent): void {
  if (event.tab === TAB_ID) return;
  const known = remote.get(event.run);
  remote.delete(event.run);
  if (known) store.running.delete(event.repo);
  // A stopped run this tab never saw start is old news.
  else if (event.status === "stopped") return;
  const job = known?.job ?? addJob(`Check in ${where(event)}`, event.repo, event.at);
  const verdict = headline(event);
  // A run that passed with advisory entries that did not pass is not all good.
  const tone = event.status === "ok" ? (advisoryFailed(event) ? "warn" : "ok") : event.status === "stopped" ? "warn" : "error";
  job.status = tone;
  job.message = event.status === "stopped" ? "Stopped before it finished" : event.next?.action ?? verdict;
  job.finished = event.at;
  toast(
    event.status === "stopped" ? `Check stopped in ${where(event)} before it finished: ${repoName(event.repo)}` : `Check finished in ${where(event)}: ${repoName(event.repo)} - ${verdict}`,
    tone,
  );
  changed(event.repo, true);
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
  for (const repo of new Set(ended)) changed(repo, true);
}

function parse(message: Event): unknown {
  try {
    return JSON.parse(String((message as MessageEvent).data));
  } catch {
    return undefined;
  }
}

function isCheckEvent(value: any): value is CheckEvent {
  return Boolean(value) && typeof value.run === "string" && typeof value.repo === "string" && typeof value.at === "string";
}

/** An event from the stream, whether this tab holds it or another tab passed it on. */
function dispatch(type: StreamEvent, data: unknown): void {
  if (type === "ready") {
    const open = (data as { open?: unknown } | undefined)?.open;
    ready(Array.isArray(open) ? open.map(String) : []);
  } else if (isCheckEvent(data)) {
    if (type === "check.started") started(data);
    else finished(data);
  }
}

function openStream(handlers: { open(): void; error(): void; event(type: StreamEvent, data: unknown): void }): { close(): void } {
  const source = new EventSource(EVENTS_URL);
  source.onopen = () => handlers.open();
  source.onerror = () => handlers.error();
  for (const type of STREAM_EVENTS) source.addEventListener(type, (message) => handlers.event(type, parse(message)));
  return { close: () => source.close() };
}

/** The other console tabs of this origin, when the browser can share one stream between tabs. */
function sharing(): { channel: Channel; lock: (hold: () => Promise<void>) => Promise<unknown> } | undefined {
  if (typeof BroadcastChannel === "undefined" || typeof navigator === "undefined" || !navigator.locks) return undefined;
  const tabs = new BroadcastChannel(SHARE_NAME);
  return {
    channel: {
      post: (message) => tabs.postMessage(message),
      listen: (receive) => {
        tabs.onmessage = (message) => receive(message.data);
      },
      close: () => tabs.close(),
    },
    lock: (hold) => navigator.locks.request(SHARE_NAME, hold),
  };
}

let link: LiveLink | undefined;

function begin(): void {
  link?.stop();
  // Hub mode: a failed stream probes the session, and an ended one leaves for sign-in.
  link = new LiveLink({ connect: guardStream(openStream), ...sharing(), onState: setState, onEvent: dispatch });
  link.start();
  link.setHidden(document.hidden);
}

/** Back in view: anything may have happened meanwhile, so ask again. Drafts live elsewhere. */
function cameBack(): void {
  forgetStatus();
  forgetSetup();
  store.specs.clear();
  refreshDots();
  emit("chrome");
  refreshPicked();
  // Setup draws the checklist and reads its open section from disk, and a terminal may have
  // changed both.
  if (resolveHash(window.location.hash).id === "setup") emit("view");
}

/** Subscribe to the live check events, and come back when the network or the tab does. */
export function startLive(): void {
  document.addEventListener("visibilitychange", () => {
    link?.setHidden(document.hidden);
    if (document.hidden) return;
    link?.retryNow();
    cameBack();
  });
  if (typeof EventSource === "undefined") {
    setState("offline");
    return;
  }
  begin();
  window.addEventListener("online", () => link?.retryNow());
  // A page brought back from the back-forward cache lost its stream and its place in line.
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) begin();
  });
}

/** The sidebar chip: where this console answers, and whether live updates arrive. */
export function liveChip(place: string): HTMLElement {
  const label = h("span");
  const chip = h("span", null, h("span", { class: "status-dot", "aria-hidden": "true" }), label);
  const paint = () => {
    const word = live.state === "live" ? "Live" : live.state === "connecting" ? "Connecting" : "Offline";
    const detail = live.state === "live"
      ? "Checks started in a terminal or another tab show up here as they run."
      : live.state === "connecting"
        ? "Connecting to the live check events."
        : "Live updates stopped; retrying with a growing delay.";
    chip.className = `local-chip live-${live.state}`;
    chip.title = `${chipLead("This console answers on 127.0.0.1 only.")} ${detail}`;
    label.textContent = `${place} · ${word}`;
  };
  paint();
  repaintChip = paint;
  return chip;
}
