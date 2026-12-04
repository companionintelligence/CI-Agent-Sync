// Hub mode in the console page (the server side is src/hub-mode.ts): what the page does once its
// session has ended, and what it says when the CI Hub runs it instead of this machine. A loopback
// console never answers 401, and the rest changes nothing unless the page the Hub mode server
// served, or the runtime, says it is Hub mode.
//
// Only dom.ts is imported, and no browser global is touched when this file loads, so the tests
// bundle it and drive it with fakes. api.ts, live.ts, main.ts and the prototype view call it.

import { h } from "./dom.ts";

export const SIGN_IN_PATH = "/signin";
export const SIGN_OUT_PATH = "/signout";
const RUNTIME_PATH = "/api/console/runtime";
/** Tells the server the probe is the page's own, not activity (PROBE_HEADER in src/hub-mode.ts). */
export const PROBE_HEADER = "x-agent-sync-probe";
/** The meta tag the Hub mode server adds to the pages it serves (HUB_META in src/hub-mode.ts). */
export const HUB_STAMP = 'meta[name="agent-atlas-hub"]';
/** The sessionStorage key of the console address to return to after signing in. */
export const PLACE_KEY = "ci-agent-sync.console.place";
// A console address is a short route; anything longer is not kept.
const MAX_PLACE = 2_000;
const PROBE_TIMEOUT_MS = 10_000;

/** Hub mode's words where the loopback console says it is local. */
export const HUB_PRIVACY_NOTE = "This console runs as a CI Hub app behind its own sign-in. It never shows credential values, and every write needs your confirmation and the page token.";
export const HUB_OFFLINE_HELP = "Check in the CI Hub that CI Agent Sync is running, then reload this page.";
/** Leads into New app's next steps, which the console cannot run itself. */
export const HUB_NEXT_STEPS_LEAD = "Next, in a shell in the app's container (the console has none):";

/** The parts of the browser this file uses. */
export type HubPage = {
  location: { readonly hash: string; readonly origin: string; assign(url: string): void };
  history: { readonly state?: unknown; replaceState(data: unknown, unused: string, url: string): void };
  /** Reading it may throw where storage is blocked. */
  readonly sessionStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
  fetch(path: string, init: RequestInit): Promise<{ status: number }>;
  addEventListener(type: "pageshow" | "focus" | "beforeunload", listener: (event: { persisted?: boolean; preventDefault?(): void }) => void): void;
};

function browser(): HubPage {
  return {
    location: window.location,
    history: window.history,
    get sessionStorage() {
      return window.sessionStorage;
    },
    fetch: (path, init) => window.fetch(path, init),
    addEventListener: (type, listener) => window.addEventListener(type, listener as EventListener),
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
 * Call once at start, before the console reads location.hash: back from signing in, it restores
 * the address the session ended on. A page brought back from the back-forward cache may leave
 * again. In Hub mode, leaving a page with unsaved text asks first.
 */
export function restoreAfterSignIn(page: HubPage = browser()): void {
  page.addEventListener("pageshow", (event) => {
    if (event.persisted) leaving = false;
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

/** Whether the session is over: a probe of the runtime answers 401. */
export async function sessionEnded(page: HubPage = browser()): Promise<boolean> {
  return (await probe(page)) === 401;
}

/**
 * For the live link's `connect`. In Hub mode a failed event stream is closed, so the browser stops
 * retrying it, and the session is probed: an ended one leaves for sign-in; anything else, or a page
 * that stays for its unsaved text, reaches the link, which retries after its own delay. A stream
 * that opens again takes the ended session's note away. On loopback an error passes straight through.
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
          if (ended && leaveForSignIn(at)) return;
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

/** The live chip's place: "Hub" in Hub mode, else `place`. */
export function chipPlace(place: string): string {
  return inHub() ? "Hub" : place;
}

/** The first sentence of the live chip's title. */
export function chipLead(loopback: string): string {
  return inHub() ? "Signed in through the CI Hub." : loopback;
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
