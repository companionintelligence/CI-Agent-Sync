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
 * A Hub mode page carries the server's stamp.
 */
function wizard(hub = false) {
  const html = read("web/index.html");
  const sent: Sent[] = [];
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
  const window = { confirm: dialog, alert: dialog, prompt: dialog, localStorage: { getItem: () => null, setItem() {} }, matchMedia: () => ({ matches: false, addEventListener() {} }), scrollTo() {}, setTimeout };
  const fetch = async (url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    sent.push({ url, method: options.method ?? "GET", headers: options.headers ?? {}, ...(options.body === undefined ? {} : { body: options.body }) });
    return { ok: true, status: 200, json: async () => (url === "/api/overview" ? { harnesses: [], profiles: [] } : { status: "ok" }) };
  };
  const query = (selector: string) => (selector === 'meta[name="agent-atlas-hub"]' && !hub ? null : element(selector));
  const document = { documentElement: element(":root"), querySelector: query, querySelectorAll: () => [], createElement: (tag: string) => fakeElement(tag) };
  runInNewContext(read("web/app.js"), { window, document, fetch, confirm: dialog, alert: dialog, prompt: dialog, setTimeout, console });
  return { element, sent, dialogs, focused: () => focused, posts: () => sent.filter((request) => request.method === "POST") };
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
}
