// The setup wizard (web/app.ts, committed as web/app.js): Render and Back up ask in the page
// before they post, because the desktop app's web view shows no window.confirm. The committed
// bundle is run against a fake page.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { ROOT } from "./core.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const read = (file: string): string => readFileSync(join(ROOT, file), "utf8");
const TOKEN = "wizard-page-token";

type Sent = { url: string; method: string; headers: Record<string, string>; body?: string };

/**
 * Runs web/app.js on a page with one fake element per selector; each id must be in index.html.
 * A Hub mode page carries the server's stamp; `answers` gives a request another status, or a
 * status and body.
 */
function wizard(hub = false, answers: (url: string) => number | { status: number; body: string } = () => 200) {
  const html = read("web/index.html");
  const sent: Sent[] = [];
  const assigned: string[] = [];
  const dialogs: string[] = [];
  let focused = "";
  const elements = new Map<string, ReturnType<typeof fakeElement>>();
  function fakeElement(selector: string) {
    const listeners: Record<string, Array<(event: unknown) => void>> = {};
    const id = /^#([\w-]+)$/u.exec(selector)?.[1];
    assert(id === undefined || html.includes(`id="${id}"`), `web/app.js asks for ${selector}, which web/index.html lacks`);
    return {
      hidden: id !== undefined && new RegExp(`id="${id}"[^>]*\\shidden[\\s/>]`, "u").test(html),
      disabled: false,
      textContent: "",
      style: {} as Record<string, string>,
      dataset: {} as Record<string, string>,
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {},
      getAttribute: (name: string) => (name === "content" ? TOKEN : null),
      addEventListener(type: string, listener: (event: unknown) => void) { (listeners[type] ??= []).push(listener); },
      fire(type: string, event: unknown = {}) { for (const listener of listeners[type] ?? []) listener(event); },
      focus() { focused = selector; },
      append() {},
      replaceChildren() {},
      querySelectorAll: () => [],
    };
  }
  const element = (selector: string) => {
    let found = elements.get(selector);
    if (!found) elements.set(selector, found = fakeElement(selector));
    return found;
  };
  const dialog = (message: string) => { dialogs.push(String(message)); return false; };
  const location = { origin: "https://console.example.test", assign: (url: string) => void assigned.push(url) };
  const window = { confirm: dialog, alert: dialog, prompt: dialog, location, localStorage: { getItem: () => null, setItem() {} }, matchMedia: () => ({ matches: false, addEventListener() {} }), scrollTo() {}, setTimeout };
  const fetch = async (url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    sent.push({ url, method: options.method ?? "GET", headers: options.headers ?? {}, ...(options.body === undefined ? {} : { body: options.body }) });
    const answer = answers(url);
    const status = typeof answer === "number" ? answer : answer.status;
    // Hub mode's 401 for a request of the wizard (src/hub-mode.ts).
    const body = typeof answer !== "number" ? answer.body : JSON.stringify(status === 401 ? { error: "Sign in required", signIn: "/signin" } : url === "/api/overview" ? { harnesses: [], profiles: [] } : { status: "ok" });
    return { ok: status >= 200 && status < 300, status, text: async () => body, json: async () => JSON.parse(body) };
  };
  const query = (selector: string) => (selector === 'meta[name="agent-atlas-hub"]' && !hub ? null : element(selector));
  const document = { documentElement: element(":root"), querySelector: query, querySelectorAll: () => [], createElement: (tag: string) => fakeElement(tag) };
  runInNewContext(read("web/app.js"), { window, document, fetch, confirm: dialog, alert: dialog, prompt: dialog, setTimeout, console });
  return { element, sent, assigned, dialogs, focused: () => focused, posts: () => sent.filter((request) => request.method === "POST") };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

export async function setupWizardChecks(): Promise<void> {
  // The desktop app's web view answers window.confirm, alert and prompt without showing them.
  for (const file of ["web/app.ts", "web/app.js"]) assert(!/\b(?:confirm|alert|prompt)\s*\(/u.test(read(file)), `${file} opens a browser dialog, which the desktop app does not show`);

  const page = wizard();
  await settle();
  for (const name of ["render", "backup"]) {
    const [button, question, status] = [page.element(`#${name}-button`), page.element(`#${name}-confirm`), page.element(`#${name}-status`)];
    const before = page.posts().length;
    const asked = () => !question.hidden && page.focused() === `#${name}-confirm-yes` && page.posts().length === before;
    const refused = () => question.hidden && status.textContent === "Nothing was written." && page.focused() === `#${name}-button` && page.posts().length === before;
    assert(question.hidden, `the ${name} question shows before it is asked`);
    button.fire("click");
    await settle();
    assert(asked(), `${name}: a first click posted ${page.posts().length - before} times or asked nothing (focus on ${page.focused()})`);
    page.element(`#${name}-confirm-no`).fire("click");
    await settle();
    assert(refused(), `${name}: Cancel posted, or left "${status.textContent}" with focus on ${page.focused()}`);
    button.fire("click");
    question.fire("keydown", { key: "Tab" });
    assert(asked(), `${name}: Tab closed the question`);
    question.fire("keydown", { key: "Escape" });
    await settle();
    assert(refused(), `${name}: Escape posted, or left "${status.textContent}" with focus on ${page.focused()}`);
    button.fire("click");
    page.element(`#${name}-confirm-yes`).fire("click");
    await settle();
    const posted = page.posts().slice(before);
    assert(posted.length === 1 && posted[0].url === `/api/action/${name}` && posted[0].body === '{"confirm":true}' && posted[0].headers["X-Agent-Atlas-Token"] === TOKEN, `${name}: Confirm sent ${JSON.stringify(posted)}`);
    assert(question.hidden && !button.disabled && page.focused() === `#${name}-button`, `${name}: after Confirm the question is ${question.hidden ? "gone" : "shown"} and focus is on ${page.focused()}`);
  }
  assert(page.dialogs.length === 0, `the wizard opened a browser dialog: ${page.dialogs.join()}`);

  // The header says LOCAL, except on a page the Hub mode server stamped.
  assert(read("web/index.html").includes('<span id="place-label">LOCAL</span>'), "the wizard's header does not say LOCAL");
  const onHub = wizard(true);
  await settle();
  assert(onHub.element("#place-label").textContent === "HUB" && page.element("#place-label").textContent === "", `the header says "${onHub.element("#place-label").textContent}" in Hub mode and was rewritten to "${page.element("#place-label").textContent}" on loopback`);
  // The finish step names the command on loopback and the page's address in Hub mode.
  assert(read("web/index.html").includes('<code id="reopen-command">./bin/agent-atlas --open</code>'), "the finish step does not name the loopback command");
  assert(onHub.element("#reopen-command").textContent === "https://console.example.test/setup" && page.element("#reopen-command").textContent === "", `the finish step says "${onHub.element("#reopen-command").textContent}" in Hub mode`);

  // A session that ended sends the wizard to sign in, on loading and on a confirmed action.
  const ended = wizard(true, () => 401);
  await settle();
  assert(ended.assigned.join() === "/signin" && ended.element("#loading-banner").textContent.includes("Sign in required"), `a 401 on loading went to "${ended.assigned.join()}", saying "${ended.element("#loading-banner").textContent}"`);
  for (const name of ["render", "backup"]) {
    const lapsed = wizard(true, (url) => (url.startsWith("/api/action/") ? 401 : 200));
    await settle();
    lapsed.element(`#${name}-button`).fire("click");
    lapsed.element(`#${name}-confirm-yes`).fire("click");
    await settle();
    assert(lapsed.assigned.join() === "/signin" && lapsed.element(`#${name}-status`).textContent === "Sign in required", `${name}: a 401 went to "${lapsed.assigned.join()}", saying "${lapsed.element(`#${name}-status`).textContent}"`);
  }
  const preview = wizard(true, (url) => (url.startsWith("/api/check/") ? 401 : 200));
  await settle();
  preview.element("#backup-plan-button").fire("click");
  await settle();
  assert(preview.assigned.join() === "/signin", `a 401 on the backup preview went to "${preview.assigned.join()}"`);
  assert(page.assigned.length === 0 && onHub.assigned.length === 0, "a working page went to sign in");

  // Behind the Hub, its "starting" page can answer while the app restarts: the wizard says so.
  const starting = { status: 503, body: "<!doctype html>\n<html><head><title>CI Hub</title></head><body>Starting</body></html>" };
  const sentence = "The console did not answer (HTTP 503). The CI Hub may be restarting it; try again.";
  const loading = wizard(true, () => starting);
  await settle();
  assert(loading.element("#loading-banner").textContent === `Could not read the store: ${sentence}`, `the wizard says "${loading.element("#loading-banner").textContent}" while the app starts`);
  const waiting = wizard(true, (url) => (url === "/api/overview" ? 200 : starting));
  await settle();
  waiting.element("#backup-plan-button").fire("click");
  waiting.element("#render-button").fire("click");
  waiting.element("#render-confirm-yes").fire("click");
  await settle();
  assert(waiting.element("#backup-plan").textContent === sentence && waiting.element("#render-status").textContent === sentence, `the wizard says "${waiting.element("#backup-plan").textContent}" and "${waiting.element("#render-status").textContent}" while the app starts`);
  const failing = wizard(true, (url) => (url === "/api/overview" ? { status: 503, body: '{"status":"error","message":"the store is missing"}' } : 200));
  await settle();
  assert(failing.element("#loading-banner").textContent === "Could not read the store: the store is missing", `a server error reads "${failing.element("#loading-banner").textContent}"`);
  // Loopback reads every answer as it did.
  const local = wizard(false, () => starting);
  await settle();
  assert(/^Could not read the store: Unexpected token/u.test(local.element("#loading-banner").textContent), `loopback says "${local.element("#loading-banner").textContent}"`);
}
