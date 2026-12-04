// Hub mode in the console page (the server side is src/hub-mode.ts): what the page does once its
// session has ended, and what it says when the CI Hub runs it instead of this machine. A loopback
// console never answers 401, and the rest changes nothing unless the page the Hub mode server
// served, or the runtime, says it is Hub mode.
//
// Only dom.ts is imported, and no browser global is touched when this file loads, so the tests
// bundle it and drive it with fakes. The console's fetches (api.ts, status.ts, the simulator),
// its live stream, shell, editors and prototype view call it.

import { h, toast } from "./dom.ts";

export const SIGN_IN_PATH = "/signin";
export const SIGN_OUT_PATH = "/signout";
const RUNTIME_PATH = "/api/console/runtime";
/**
 * Tells the server a request is the page's own, not activity (PROBE_HEADER in src/hub-mode.ts):
 * the probe of its session, and whatever it asks without a recent click or key press.
 */
export const PROBE_HEADER = "x-agent-sync-probe";
/** How long after a click, tap or key press what the page asks counts as the person's doing. */
export const ACTIVITY_MS = 5_000;
/** The meta tag the Hub mode server adds to the pages it serves (HUB_META in src/hub-mode.ts). */
export const HUB_STAMP = 'meta[name="agent-atlas-hub"]';
/** The sessionStorage key of the console address to return to after signing in. */
export const PLACE_KEY = "ci-agent-sync.console.place";
/** The BroadcastChannel of this console's tabs, and what a tab that stays says on it. */
const SESSION_CHANNEL = "ci-agent-sync.console.session";
const SESSION_ENDED = "session-ended";
// A console address is a short route; anything longer is not kept.
const MAX_PLACE = 2_000;
const PROBE_TIMEOUT_MS = 10_000;
/** How long after a first 401 the probe asks again, before the session counts as over. */
export const RECHECK_MS = 1_000;

/** Hub mode's words where the loopback console says it is local. */
export const HUB_PRIVACY_NOTE = "This console runs as a CI Hub app behind its own sign-in. It never shows credential values, and every write needs your confirmation and the page token.";
export const HUB_OFFLINE_HELP = "Check in the CI Hub that CI Agent Sync is running, then reload this page.";
/**
 * Leads into New app's next steps, which the console cannot run itself. The form of `docker exec`
 * it gives keeps the sign-in key out of that shell's environment; code the steps run there can
 * still read it from other processes in the container (docs/hub.md).
 */
export const HUB_NEXT_STEPS_LEAD = "Next, in a shell in the app's container (the console has none), opened with `docker exec -it -e CI_AGENT_SYNC_KEY= <container> sh` so that the sign-in key is not in its environment (see docs/hub.md):";
/** Where a loopback console says to restart it from a terminal. */
export const HUB_RESTART_HELP = "Restart CI Agent Sync in the CI Hub, then reload this page.";

/** What a person does on the page; a screen reader's activation arrives as a click alone. */
const INPUTS = ["pointerdown", "keydown", "click"] as const;
type Input = (typeof INPUTS)[number];

/** What one tab of this console posts, its other tabs receive. */
export type Tabs = { post(message: unknown): void; listen(receive: (message: unknown) => void): void };

/** The parts of the browser this file uses. */
export type HubPage = {
  location: { readonly hash: string; readonly origin: string; assign(url: string): void };
  history: { readonly state?: unknown; replaceState(data: unknown, unused: string, url: string): void };
  /** Reading it may throw where storage is blocked. */
  readonly sessionStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
  fetch(path: string, init: RequestInit): Promise<{ status: number }>;
  addEventListener(type: "pageshow" | "focus" | "beforeunload" | Input, listener: (event: { persisted?: boolean; isTrusted?: boolean; preventDefault?(): void }) => void, capture?: boolean): void;
  /** The console's other tabs; undefined where the browser has no way to reach them. */
  readonly tabs?: Tabs;
  /** Waits that many milliseconds; a timer when the page gives none. */
  pause?(ms: number): Promise<void>;
  /** Shows a failure to the person, such as a reload that did not happen. */
  say(message: string): void;
};

let sessionTabs: Tabs | undefined;

/** The console's other tabs, on a channel opened when first asked for. */
function otherTabs(): Tabs | undefined {
  if (!sessionTabs && typeof BroadcastChannel !== "undefined") {
    const channel = new BroadcastChannel(SESSION_CHANNEL);
    sessionTabs = {
      post: (message) => channel.postMessage(message),
      listen: (receive) => channel.addEventListener("message", (event) => receive(event.data)),
    };
  }
  return sessionTabs;
}

function browser(): HubPage {
  return {
    location: window.location,
    history: window.history,
    get sessionStorage() {
      return window.sessionStorage;
    },
    fetch: (path, init) => window.fetch(path, init),
    addEventListener: (type, listener, capture) => window.addEventListener(type, listener as EventListener, capture),
    get tabs() {
      return otherTabs();
    },
    say: (message) => toast(message, "error"),
  };
}

/** Whether this is Hub mode, once the page or the runtime has been asked. */
let hub: boolean | undefined;
/** This page is on its way to the sign-in page: signing out, or its session ended. */
let leaving = false;

export function isHub(runtime: unknown): boolean {
  return Boolean(runtime) && (runtime as { hub?: unknown }).hub === true;
}

/** Call as soon as /api/console/runtime answers. */
export function noteRuntime(runtime: unknown): boolean {
  if (isHub(runtime)) hub = true;
  return inHub();
}

/**
 * The page's stamp says so from the start, so the live stream is guarded and the chip and sign-out
 * are right even before the runtime answers, or when it never does.
 */
export function inHub(): boolean {
  hub ??= typeof document !== "undefined" && document.querySelector(HUB_STAMP) !== null;
  return hub;
}

/** When the person last clicked, tapped or pressed a key on this page. */
let acted = Number.NEGATIVE_INFINITY;

/**
 * The headers of one request of the page. In Hub mode a request with no click, tap or key press
 * just before it, such as a reload after a live event, a reconnect or the tab coming back into
 * view, is marked as the page's own, so it never keeps the session of an unattended tab alive.
 */
export function asRequest(headers: Record<string, string>, now: number = Date.now()): Record<string, string> {
  if (!inHub()) return headers;
  const since = now - acted;
  return since >= 0 && since < ACTIVITY_MS ? headers : { ...headers, [PROBE_HEADER]: "1" };
}

const isPlace = (value: string): boolean => value.startsWith("#/") && value.length > 2 && value.length <= MAX_PLACE;

/** Keep the open address for after the sign-in, or forget an earlier one. */
function keep(page: HubPage, hash: string): void {
  try {
    if (isPlace(hash)) page.sessionStorage.setItem(PLACE_KEY, hash);
    else page.sessionStorage.removeItem(PLACE_KEY);
  } catch {
    // Blocked storage: the sign-in lands on the console's first view.
  }
}

/** The kept address, which is used once. */
function take(page: HubPage): string | undefined {
  try {
    const place = page.sessionStorage.getItem(PLACE_KEY);
    page.sessionStorage.removeItem(PLACE_KEY);
    return place !== null && isPlace(place) ? place : undefined;
  } catch {
    return undefined;
  }
}

/** The editors' checks: true while one holds text that leaving the page would lose. */
const holders: Array<() => boolean> = [];

/**
 * Each editor calls this once. While one holds unsaved text, an ended session keeps the page and
 * says so, and in Hub mode the browser asks before the page is left.
 */
export function holdsUnsaved(check: () => boolean): void {
  holders.push(check);
}

const unsaved = (): boolean => holders.some((check) => check());

/**
 * A refusal in the words the page shows. A console the Hub restarted refuses the token of a page
 * loaded before with "Reload the console page and try again", and reloading drops what an editor
 * holds unsaved, so in Hub mode a page holding some is told to copy it first.
 */
export function refusalSaid(status: number, message: string): string {
  if (status !== 403 || !message.startsWith("Reload ") || !inHub() || !unsaved()) return message;
  return `Copy your unsaved text first: reloading drops it. ${message}`;
}

/** What stays on a page whose session ended while it holds unsaved text. */
let notice: HTMLElement | undefined;

function showEnded(): void {
  if (notice) return;
  let host = document.getElementById("toasts");
  if (!host) {
    host = h("div", { id: "toasts", class: "toasts", "aria-live": "polite" });
    document.body.appendChild(host);
  }
  notice = h(
    "div",
    { class: "toast tone-warn session-ended", role: "alert" },
    h("strong", null, "Your session ended. "),
    "Your unsaved text is still on this page. ",
    h("a", { href: SIGN_IN_PATH, target: "_blank", rel: "noopener" }, "Sign in in a new tab"),
    ", then come back and save. If the console has restarted, saving asks you to reload the page: copy your text first.",
  );
  host.appendChild(notice);
}

function clearEnded(): void {
  notice?.remove();
  notice = undefined;
}

/**
 * Keep the open console address and go to the sign-in page, once; true when the page leaves.
 * While an editor holds unsaved text it stays instead, with a note that offers the sign-in in
 * another tab: leaving would lose the text, and it is never parked in storage.
 */
export function leaveForSignIn(page: HubPage = browser()): boolean {
  if (leaving) return true;
  if (unsaved()) {
    showEnded();
    return false;
  }
  clearEnded();
  leaving = true;
  keep(page, page.location.hash);
  page.location.assign(SIGN_IN_PATH);
  return true;
}

/** For get() and act(): a 401 means the session is over. Leaves for the sign-in page, or says why not; true to stop there. */
export function signedOut(response: { status: number }, page?: HubPage): boolean {
  if (response.status !== 401) return false;
  leaveForSignIn(page);
  return true;
}

/**
 * What to say when an answer is not the console's JSON: its start. In Hub mode the way to the
 * console can answer for it, with the CI Hub's "starting" page while the app restarts or updates
 * or a proxy's error page, so markup or a gateway status becomes a sentence instead.
 */
export function strayAnswer(response: { status: number; statusText: string }, text: string): string {
  if (inHub() && ([502, 503, 504].includes(response.status) || text.trimStart().startsWith("<"))) return `The console did not answer (HTTP ${response.status}). The CI Hub may be restarting it; try again.`;
  return text.slice(0, 200) || response.statusText;
}

/**
 * Call once at start, before the console reads location.hash: back from signing in, it restores
 * the address the session ended on. A page brought back from the back-forward cache may leave
 * again. In Hub mode, leaving a page with unsaved text asks first, and a tab told that another
 * stayed after its session ended checks its own. It also notes the person's clicks and key
 * presses (asRequest).
 */
export function restoreAfterSignIn(page: HubPage = browser()): void {
  // Captured, so a handler that stops an event does not hide it; a script's own events are not the person's.
  for (const type of INPUTS) page.addEventListener(type, (event) => { if (event.isTrusted) acted = Date.now(); }, true);
  page.addEventListener("pageshow", (event) => {
    if (event.persisted) leaving = false;
  });
  // A tab that stays for its unsaved text says so (guardStream). The probe decides: an ended
  // session leaves, or keeps this page's own unsaved text.
  page.tabs?.listen((message) => {
    if (message !== SESSION_ENDED || !inHub()) return;
    void sessionEnded(page).then((ended) => {
      if (ended) leaveForSignIn(page);
    });
  });
  // Back from signing in in another tab: the note goes once the session works again.
  page.addEventListener("focus", () => {
    if (notice) void probe(page).then((status) => { if (status === 200) clearEnded(); });
  });
  page.addEventListener("beforeunload", (event) => {
    if (!inHub() || !unsaved()) return;
    event.preventDefault?.();
    // If the person stays, what asked to leave, such as Sign out, did not happen.
    setTimeout(() => { leaving = false; }, 0);
  });
  const place = take(page);
  if (place !== undefined && ["", "#", "#/"].includes(page.location.hash)) page.history.replaceState(page.history.state ?? null, "", place);
}

/** The status a probe of the runtime answers, or undefined when nothing answered. */
async function probe(page: HubPage): Promise<number | undefined> {
  try {
    const response = await page.fetch(RUNTIME_PATH, { headers: { accept: "application/json", [PROBE_HEADER]: "1" }, cache: "no-store", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    return response.status;
  } catch {
    return undefined;
  }
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * What a probe of the runtime answers, a first 401 asked about once more after a moment: signing
 * in again in another tab ends the old session, and its stream, before this browser holds the new
 * one's cookie, so a probe in between answers 401 once.
 */
async function confirmedProbe(page: HubPage): Promise<number | undefined> {
  const status = await probe(page);
  if (status !== 401) return status;
  await (page.pause ?? wait)(RECHECK_MS);
  return probe(page);
}

/** Whether the session is over: two probes of the runtime, a moment apart, answer 401. */
export async function sessionEnded(page: HubPage = browser()): Promise<boolean> {
  return (await confirmedProbe(page)) === 401;
}

/**
 * For the live link's `connect`. In Hub mode a failed event stream is closed, so the browser stops
 * retrying it, and the session is probed: an ended one leaves for sign-in; anything else, or a page
 * that stays for its unsaved text, reaches the link, which retries after its own delay. A page that
 * stays keeps the stream the console's other tabs share, so it tells them to check for themselves.
 * A stream that opens again takes the ended session's note away. On loopback an error passes
 * straight through.
 */
export function guardStream<T extends { open(): void; error(): void }>(connect: (handlers: T) => { close(): void }, page?: HubPage): (handlers: T) => { close(): void } {
  return (handlers) => {
    let closed = false;
    let probing = false;
    let stream: { close(): void } | undefined;
    stream = connect({
      ...handlers,
      open: () => {
        clearEnded();
        handlers.open();
      },
      error: () => {
        if (closed || probing) return;
        if (!inHub()) {
          handlers.error();
          return;
        }
        probing = true;
        stream?.close();
        const at = page ?? browser();
        void sessionEnded(at).then((ended) => {
          probing = false;
          if (ended) {
            if (leaveForSignIn(at)) return;
            // It stays and keeps the stream, so no other tab sees one fail: tell them.
            at.tabs?.post(SESSION_ENDED);
          }
          if (!closed) handlers.error();
        });
      },
    });
    return {
      close: () => {
        closed = true;
        stream?.close();
      },
    };
  };
}

/**
 * Loads a prototype's frame again. In Hub mode only once the console answers a probe: after the
 * session ended the frame would load the sign-in page, which refuses to be framed, and while the
 * app restarts or cannot be reached it would load an error page, and either stays in the frame
 * after the console is back. So the prototype on screen stays, and the page leaves for sign-in,
 * says why it stays, or says that the console did not answer.
 */
export function reloadFrame(load: () => void, page?: HubPage): void {
  if (!inHub()) {
    load();
    return;
  }
  const at = page ?? browser();
  void confirmedProbe(at).then((status) => {
    if (status === 200) load();
    else if (status === 401) leaveForSignIn(at);
    else at.say(`The prototype was not reloaded: the console did not answer${status === undefined ? "" : ` (HTTP ${status})`}. The CI Hub may be restarting it; try again.`);
  });
}

/** The live chip's place: "Hub" in Hub mode, else `place`. */
export function chipPlace(place: string): string {
  return inHub() ? "Hub" : place;
}

/** The first sentence of the live chip's title. */
export function chipLead(loopback: string): string {
  return inHub() ? "Signed in through the CI Hub." : loopback;
}

/** How to restart this console, shown when its answer looks like that of an older one. */
export function restartHelp(): HTMLElement {
  return inHub() ? h("p", null, HUB_RESTART_HELP) : h("p", null, "Restart the console: ", h("code", null, "./bin/agent-atlas --open"), ".");
}

/** In Hub mode, a "Sign out" button that posts to /signout; null on loopback. */
export function signOutControl(page?: HubPage): HTMLFormElement | null {
  if (!inHub()) return null;
  return h(
    "form",
    {
      method: "post",
      action: SIGN_OUT_PATH,
      class: "sign-out",
      onsubmit: () => {
        // The server ends the live stream before the browser arrives: that must not leave a
        // second time, and signing out keeps no address.
        leaving = true;
        keep(page ?? browser(), "");
      },
    },
    h("button", { type: "submit", class: "link-button", "data-focus": "sign-out" }, "Sign out"),
  );
}

/**
 * A prototype frame's address, naming this console's origin as the one its comment script posts
 * to. Hub mode uses it when it is one of the app's own origins; loopback ignores it.
 */
export function framedBy(src: string, page: { location: { readonly origin: string } } = browser()): string {
  return `${src}${src.includes("?") ? "&" : "?"}parent=${encodeURIComponent(page.location.origin)}`;
}
