// The console shell as a browser runs it: web/console/console.js, the bundle the server sends,
// in a node:vm context with a small fake DOM, fake fetch, timers that only run when asked, and
// a fake EventSource the checks feed live check events through. The checks follow keyboard
// focus and scrolling through those events, and read the commands the Worktrees view offers.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { ROOT } from "./core.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// ---- a fake DOM: just what the shell and the Overview, Pipeline and Worktrees views use ----

class FakeEvent {
  readonly type: string;
  target: unknown = null;
  currentTarget: unknown = null;
  defaultPrevented = false;
  constructor(type: string) {
    this.type = type;
  }
  preventDefault(): void {
    this.defaultPrevented = true;
  }
  stopPropagation(): void {}
  stopImmediatePropagation(): void {}
}

type Handler = (event: any) => unknown;

class Emitter {
  private readonly handlers = new Map<string, Handler[]>();
  addEventListener(type: string, handler: Handler): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]);
  }
  removeEventListener(type: string, handler: Handler): void {
    this.handlers.set(type, (this.handlers.get(type) ?? []).filter((item) => item !== handler));
  }
  dispatchEvent(event: FakeEvent): boolean {
    if (event.target === null) event.target = this;
    event.currentTarget = this;
    for (const handler of this.handlers.get(event.type) ?? []) handler.call(this, event);
    return !event.defaultPrevented;
  }
}

class FakeNode extends Emitter {
  parentNode: FakeElement | null = null;
  readonly ownerDocument: FakeDocument;
  constructor(document: FakeDocument) {
    super();
    this.ownerDocument = document;
  }
  get isConnected(): boolean {
    let node: FakeNode = this;
    while (node.parentNode) node = node.parentNode;
    return node === this.ownerDocument.documentElement;
  }
  get textContent(): string {
    return "";
  }
  remove(): void {
    this.parentNode?.removeChild(this);
  }
}

class FakeText extends FakeNode {
  data: string;
  constructor(document: FakeDocument, data: string) {
    super(document);
    this.data = data;
  }
  override get textContent(): string {
    return this.data;
  }
}

type Test = (element: FakeElement) => boolean;

/** Selector lists of compound selectors (tag, #id, .class, [attr], [attr="value"]); no combinators. */
function selectorTests(selector: string): Test[] {
  return selector.split(",").map((part) => {
    let rest = part.trim();
    const tests: Test[] = [];
    const tag = /^([a-zA-Z][\w-]*|\*)/u.exec(rest);
    if (tag) {
      const name = tag[1].toUpperCase();
      tests.push((element) => name === "*" || element.tagName.toUpperCase() === name);
      rest = rest.slice(tag[0].length);
    }
    while (rest) {
      const id = /^#([\w-]+)/u.exec(rest);
      const kind = /^\.([\w-]+)/u.exec(rest);
      const attribute = /^\[([\w-]+)(?:="([^"]*)")?\]/u.exec(rest);
      const found = id ?? kind ?? attribute;
      if (!found) throw new Error(`the fake DOM cannot match the selector ${JSON.stringify(selector)}`);
      if (id) tests.push((element) => element.id === id[1]);
      else if (kind) tests.push((element) => element.className.split(/\s+/u).includes(kind[1]));
      else if (attribute) tests.push((element) => (attribute[2] === undefined ? element.hasAttribute(attribute[1]) : element.getAttribute(attribute[1]) === attribute[2]));
      rest = rest.slice(found[0].length);
    }
    if (!tests.length) throw new Error(`the fake DOM cannot match the selector ${JSON.stringify(selector)}`);
    return (element: FakeElement) => tests.every((test) => test(element));
  });
}

const FOCUSABLE = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY"]);

class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly childNodes: FakeNode[] = [];
  readonly dataset: Record<string, string | undefined>;
  readonly classList: { add(name: string): void; remove(name: string): void; toggle(name: string, force?: boolean): boolean; contains(name: string): boolean };
  private readonly attributes = new Map<string, string>();

  constructor(document: FakeDocument, tagName: string) {
    super(document);
    this.tagName = tagName;
    const attribute = (key: string) => `data-${key.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`)}`;
    this.dataset = new Proxy({} as Record<string, string | undefined>, {
      get: (_target, key) => (typeof key === "string" ? this.getAttribute(attribute(key)) ?? undefined : undefined),
      set: (_target, key, value) => {
        if (typeof key === "string") this.setAttribute(attribute(key), String(value));
        return true;
      },
    });
    const names = () => this.className.split(/\s+/u).filter(Boolean);
    const set = (name: string, on: boolean) => {
      this.className = [...names().filter((item) => item !== name), ...(on ? [name] : [])].join(" ");
      return on;
    };
    this.classList = {
      add: (name) => void set(name, true),
      remove: (name) => void set(name, false),
      toggle: (name, force) => set(name, force ?? !names().includes(name)),
      contains: (name) => names().includes(name),
    };
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }
  setAttribute(name: string, value: unknown): void {
    this.attributes.set(name.toLowerCase(), String(value));
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name.toLowerCase());
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name.toLowerCase());
  }
  get id(): string {
    return this.getAttribute("id") ?? "";
  }
  set id(value: string) {
    this.setAttribute("id", value);
  }
  get className(): string {
    return this.getAttribute("class") ?? "";
  }
  set className(value: string) {
    this.setAttribute("class", value);
  }
  get title(): string {
    return this.getAttribute("title") ?? "";
  }
  set title(value: string) {
    this.setAttribute("title", value);
  }
  get hidden(): boolean {
    return this.hasAttribute("hidden");
  }
  set hidden(value: boolean) {
    if (value) this.setAttribute("hidden", "");
    else this.removeAttribute("hidden");
  }
  get disabled(): boolean {
    return this.hasAttribute("disabled");
  }
  set disabled(value: boolean) {
    if (value) this.setAttribute("disabled", "");
    else this.removeAttribute("disabled");
  }
  get value(): string {
    if (this.tagName !== "SELECT") return this.getAttribute("value") ?? "";
    const options = this.querySelectorAll("option");
    return (options.find((option) => option.hasAttribute("selected")) ?? options[0])?.getAttribute("value") ?? "";
  }
  set value(value: string) {
    this.setAttribute("value", value);
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((node): node is FakeElement => node instanceof FakeElement);
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  override get textContent(): string {
    return this.childNodes.map((node) => node.textContent).join("");
  }
  override set textContent(value: string) {
    this.replaceChildren(new FakeText(this.ownerDocument, String(value ?? "")));
  }
  appendChild<T extends FakeNode>(node: T): T {
    node.remove();
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  append(...nodes: (FakeNode | string)[]): void {
    for (const node of nodes) this.appendChild(typeof node === "string" ? new FakeText(this.ownerDocument, node) : node);
  }
  removeChild<T extends FakeNode>(node: T): T {
    const index = this.childNodes.indexOf(node);
    if (index < 0) throw new Error("removeChild: not a child of this element");
    this.childNodes.splice(index, 1);
    node.parentNode = null;
    this.ownerDocument.lost(node);
    return node;
  }
  replaceChildren(...nodes: (FakeNode | string)[]): void {
    for (const node of [...this.childNodes]) this.removeChild(node);
    this.append(...nodes);
  }

  /** Like a browser: only a connected, shown, enabled control or an element with tabindex takes focus. */
  focus(): void {
    if (!this.isConnected || this.disabled) return;
    if (!this.hasAttribute("tabindex") && !(FOCUSABLE.has(this.tagName) && (this.tagName !== "A" || this.hasAttribute("href")))) return;
    for (let node: FakeElement | null = this; node; node = node.parentNode) if (node.hidden) return;
    this.ownerDocument.focused = this;
  }
  blur(): void {
    if (this.ownerDocument.focused === this) this.ownerDocument.focused = null;
  }
  contains(node: FakeNode | null): boolean {
    for (let current: FakeNode | null = node; current; current = current.parentNode) if (current === this) return true;
    return false;
  }
  matches(selector: string): boolean {
    return selectorTests(selector).some((test) => test(this));
  }
  closest(selector: string): FakeElement | null {
    const tests = selectorTests(selector);
    for (let node: FakeElement | null = this; node; node = node.parentNode) if (tests.some((test) => test(node!))) return node;
    return null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    const tests = selectorTests(selector);
    const found: FakeElement[] = [];
    const walk = (element: FakeElement) => {
      for (const child of element.children) {
        if (tests.some((test) => test(child))) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  scrollIntoView(options?: unknown): void {
    this.ownerDocument.scrolls.push({ id: this.id, connected: this.isConnected, options });
  }
}

class FakeDocument extends Emitter {
  readonly documentElement: FakeElement;
  readonly head: FakeElement;
  readonly body: FakeElement;
  focused: FakeElement | null = null;
  title = "";
  hidden = false;
  /** Every scrollIntoView call: the element's id, and whether it was on the page then. */
  readonly scrolls: { id: string; connected: boolean; options: unknown }[] = [];

  constructor() {
    super();
    this.documentElement = new FakeElement(this, "HTML");
    this.head = this.documentElement.appendChild(new FakeElement(this, "HEAD"));
    this.body = this.documentElement.appendChild(new FakeElement(this, "BODY"));
  }
  /** A browser moves focus to the body when the focused element leaves the page. */
  get activeElement(): FakeElement {
    return this.focused?.isConnected ? this.focused : this.body;
  }
  lost(node: FakeNode): void {
    if (this.focused && (node === this.focused || (node instanceof FakeElement && node.contains(this.focused)))) this.focused = null;
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(this, tag.toUpperCase());
  }
  createElementNS(_namespace: string, tag: string): FakeElement {
    return new FakeElement(this, tag);
  }
  createTextNode(text: string): FakeText {
    return new FakeText(this, text);
  }
  getElementById(id: string): FakeElement | null {
    return this.documentElement.querySelectorAll("*").find((element) => element.id === id) ?? null;
  }
  querySelector(selector: string): FakeElement | null {
    return this.documentElement.querySelector(selector);
  }
  querySelectorAll(selector: string): FakeElement[] {
    return this.documentElement.querySelectorAll(selector);
  }
}

// ---- the console in a context of its own ----

type Stream = { url: string; closed: boolean; open(): void; fail(): void; send(type: string, data: unknown): void };
type Answers = Record<string, unknown>;

const REPO_KEY = "ci-agent-sync.console.repo";
const AT = "2026-12-03T10:00:00.000Z";
// The workspace folder has a space in its name, so a command that names a checkout has to quote
// it. (A repository's own folder cannot: the console names a repository by its folder, and
// refuses an id with a space.)
const ROOT_DISPLAY = "~/devel/my ci";
const REPOS = [
  { id: "self", name: "CI-Agent-Sync", display: `${ROOT_DISPLAY}/CI-Agent-Sync`, self: true, specs: true, registry: true, x: false, lock: false, gen: false },
  { id: "demo", name: "demo", display: `${ROOT_DISPLAY}/demo`, self: false, specs: true, registry: false, x: false, lock: false, gen: false },
  { id: "other", name: "other", display: `${ROOT_DISPLAY}/other`, self: false, specs: false, registry: false, x: false, lock: false, gen: false },
];
const PHASES = ["idea", "spec", "verify", "generate", "build", "review", "accept", "ship"];
const STAGES = ["model", "always", "sometimes", "replay", "types", "proof", "tests", "traces", "explore", "review"];
const CATALOG = {
  schema_version: 1,
  app: { name: "CI Agent Sync", version: "0.0.0", tagline: "", safety: "" },
  generated_at: AT,
  counts: { skills: 1, toolchains: 0, blueprints: 0, harnesses: 0, mcp_servers: 0, workflows: 0 },
  stages: STAGES.map((id) => ({ id, title: id, tool: `${id}-tool`, detail: `The ${id} stage.` })),
  phases: PHASES.map((id) => ({ id, title: id, command: `agentctl spec ${id}`, gate: `${id} gate`, output: `${id} output`, skills: ["spec-first"] })),
  skills: { policy: {}, source: "", license: "", first_party: [{ id: "spec-first", name: "Spec first", path: "", purpose: "", load_when: "", lines: 1, installs: {} }], defaults: [], packs: [] },
  toolchains: [],
  workflows: [],
  blueprints: [],
  harnesses: [],
  providers: [],
  bundles: [],
  profiles: [],
  mcp_servers: [],
};

function specsPayload(id: string): unknown {
  const repo = REPOS.find((item) => item.id === id) ?? REPOS[0];
  return {
    status: "ok",
    repo: { id: repo.id, name: repo.name, display: repo.display },
    config: { specDir: "spec", mode: "typescript", source: "src", exclude: [], owners: {} },
    specs: [],
    issues: [],
    review: { lockPresent: false, findings: [] },
    registry: { present: false, entries: [], issues: [] },
  };
}

class ConsoleUnderTest {
  readonly document = new FakeDocument();
  private readonly streams: Stream[] = [];
  private timers: (() => void)[] = [];
  private readonly windowEvents = new Emitter();
  private readonly location: { hash: string };

  constructor(hash: string, storage: Record<string, string>, answers: Answers) {
    const document = this.document;
    const app = document.createElement("div");
    app.id = "app";
    document.body.appendChild(app);
    const token = document.createElement("meta");
    token.setAttribute("name", "agent-atlas-token");
    token.setAttribute("content", "t".repeat(43));
    document.head.appendChild(token);
    this.location = { hash };
    const stored = new Map(Object.entries(storage));
    const streams = this.streams;
    class EventSource {
      readonly url: string;
      closed = false;
      onopen: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      private readonly listeners = new Map<string, ((event: { data: string }) => void)[]>();
      constructor(url: string) {
        this.url = url;
        streams.push(this);
      }
      addEventListener(type: string, listener: (event: { data: string }) => void): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
      }
      close(): void {
        this.closed = true;
      }
      open(): void {
        this.onopen?.({});
      }
      fail(): void {
        this.onerror?.({});
      }
      send(type: string, data: unknown): void {
        for (const listener of this.listeners.get(type) ?? []) listener({ data: JSON.stringify(data) });
      }
    }
    const answer = (path: string): unknown => {
      const [route, query = ""] = path.split("?");
      const repo = new URLSearchParams(query).get("repo") ?? "";
      if (route === "/api/console/catalog") return CATALOG;
      if (route === "/api/console/repos") return { status: "ok", root: ROOT_DISPLAY, repos: REPOS };
      if (route === "/api/console/runtime") return { status: "ok", name: "CI Agent Sync", version: "0.0.0", node: "22.6.0", platform: "darwin", started_at: AT, desktop: false };
      if (route === "/api/console/specs") return specsPayload(repo);
      return answers[route];
    };
    const windowEvents = this.windowEvents;
    const globals: Record<string, unknown> = {
      document,
      location: this.location,
      navigator: { platform: "MacIntel", clipboard: { writeText: async () => undefined } },
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => void stored.set(key, String(value)),
        removeItem: (key: string) => void stored.delete(key),
      },
      addEventListener: (type: string, handler: Handler) => windowEvents.addEventListener(type, handler),
      removeEventListener: (type: string, handler: Handler) => windowEvents.removeEventListener(type, handler),
      dispatchEvent: (event: FakeEvent) => windowEvents.dispatchEvent(event),
      matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }),
      scrollTo: () => undefined,
      // Timers run only when a check asks (runTimers), so no toast or retry fires on its own.
      setTimeout: (callback: () => void) => this.timers.push(callback),
      clearTimeout: () => undefined,
      requestAnimationFrame: (callback: () => void) => this.timers.push(callback),
      queueMicrotask,
      console,
      crypto: globalThis.crypto,
      URLSearchParams,
      TextEncoder,
      HashChangeEvent: FakeEvent,
      EventSource,
      fetch: async (path: string) => {
        const body = answer(String(path));
        const status = body === undefined ? 404 : 200;
        const text = JSON.stringify(body ?? { status: "error", message: `no answer for ${path}` });
        return { ok: status === 200, status, statusText: status === 200 ? "OK" : "Not Found", text: async () => text };
      },
    };
    globals.window = globals;
    runInContext(readFileSync(join(ROOT, "web", "console", "console.js"), "utf8"), createContext(globals), { filename: "web/console/console.js" });
  }

  /** The event stream the console has open. */
  stream(): Stream {
    const open = this.streams.filter((stream) => !stream.closed);
    assert(open.length === 1, `the console has ${open.length} open event streams, not 1`);
    return open[0];
  }

  /** Follow a link: a new address, then hashchange, as a browser does. */
  async go(hash: string): Promise<void> {
    this.location.hash = hash;
    this.windowEvents.dispatchEvent(new FakeEvent("hashchange"));
    await settle();
  }

  async click(element: FakeElement | null): Promise<void> {
    assert(element, "there is nothing to click");
    element.dispatchEvent(new FakeEvent("click"));
    await settle();
  }

  async runTimers(): Promise<void> {
    const due = this.timers;
    this.timers = [];
    for (const callback of due) callback();
    await settle();
  }
}

/** Let every fetch, await and redraw the last step started run to its end. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolveTurn) => setImmediate(resolveTurn));
}

async function openConsole(options: { hash?: string; repo?: string; answers?: Answers } = {}): Promise<ConsoleUnderTest> {
  const page = new ConsoleUnderTest(options.hash ?? "#/overview", options.repo ? { [REPO_KEY]: options.repo } : {}, options.answers ?? {});
  await settle();
  page.stream().open();
  await settle();
  assert(page.document.querySelector(".local-chip")?.textContent === "Loopback · Live", `the console did not come up live: ${page.document.querySelector(".local-chip")?.textContent}`);
  return page;
}

function started(repo: string, run: string): Record<string, unknown> {
  return { type: "check.started", run, repo, at: AT, source: "cli" };
}

function finished(repo: string, run: string): Record<string, unknown> {
  return { type: "check.finished", run, repo, at: AT, source: "cli", status: "error", stages: [], duration_ms: 250 };
}

function describe(element: FakeElement): string {
  const label = element.getAttribute("aria-label") ?? element.textContent.trim().slice(0, 40);
  return `<${element.tagName.toLowerCase()}${element.id ? ` id=${element.id}` : ""}${element.className ? ` class="${element.className}"` : ""}> ${JSON.stringify(label)}`;
}

function button(within: FakeElement | null, text: string): FakeElement | null {
  return within?.querySelectorAll("button").find((item) => item.textContent === text) ?? null;
}

// ---- the checks ----

/**
 * Live events (a check that starts or ends in a terminal, the stream dropping and coming back)
 * redraw the top bar and the drawer, never the sidebar, and keyboard focus stays where it was.
 */
async function chromeFocusChecks(): Promise<void> {
  const page = await openConsole();
  const { document } = page;
  const where = () => describe(document.activeElement);
  const activity = () => document.querySelector('button[aria-controls="activity-drawer"]');

  const picker = document.getElementById("repo-picker");
  assert(picker, "the sidebar has no repository picker");
  picker.focus();
  assert(document.activeElement === picker, "the fake DOM did not focus the repository picker");
  page.stream().send("check.started", started("other", "run-1"));
  await settle();
  assert(activity()?.textContent === "Activity1", `the check that started in a terminal did not reach the top bar: ${activity()?.textContent}`);
  assert(document.activeElement === picker && picker.isConnected, `a check that started in another repository redrew the sidebar: the repository picker was ${picker.isConnected ? "kept" : "replaced (an open list closes)"} and focus is on ${where()}`);
  page.stream().send("check.finished", finished("other", "run-1"));
  await settle();
  assert(document.activeElement === picker && picker.isConnected, `a check that ended in another repository took focus from the repository picker; focus is on ${where()}`);

  // The stream drops, waits and comes back: the chip says so each time, and nothing else moves.
  const chip = () => document.querySelector(".local-chip")?.textContent;
  page.stream().fail();
  await settle();
  assert(chip() === "Loopback · Offline", `the chip does not say the stream dropped: ${chip()}`);
  assert(document.activeElement === picker && picker.isConnected, `the stream dropping redrew the sidebar; focus is on ${where()}`);
  await page.runTimers();
  assert(chip() === "Loopback · Connecting", `the chip does not say the stream is reconnecting: ${chip()}`);
  page.stream().open();
  await settle();
  assert(chip() === "Loopback · Live", `the chip does not say the stream is back: ${chip()}`);
  assert(document.activeElement === picker && picker.isConnected, `the stream coming back redrew the sidebar; focus is on ${where()}`);

  // The top bar is drawn again; its Activity button keeps focus.
  activity()!.focus();
  page.stream().send("check.started", started("other", "run-2"));
  await settle();
  assert(document.activeElement.getAttribute("aria-controls") === "activity-drawer" && document.activeElement.isConnected, `a check that started in a terminal took focus from the Activity button; focus is on ${where()}`);

  // The Run button is disabled while a check of the picked repository runs: the top bar takes focus, not the page.
  const topbar = document.querySelector(".topbar");
  const run = topbar?.querySelector(".primary-button") ?? null;
  assert(run && !run.disabled, "the top bar has no enabled Run button");
  run.focus();
  page.stream().send("check.started", started("self", "run-3"));
  await settle();
  assert(topbar?.querySelector(".primary-button")?.disabled === true, "the Run button is not disabled while a check of the picked repository runs");
  assert(document.activeElement === topbar, `focus fell from the disabled Run button to ${where()}, not to the top bar`);
  page.stream().send("check.finished", finished("self", "run-3"));
  await settle();

  // The drawer is drawn again; its controls keep focus too.
  await page.click(activity());
  const drawer = document.getElementById("activity-drawer");
  assert(drawer && !drawer.hidden, "the Activity button did not open the drawer");
  const prompt = button(drawer, "Copy sync prompt");
  assert(prompt, "the drawer has no Copy sync prompt button");
  prompt.focus();
  page.stream().send("check.finished", finished("other", "run-2"));
  await settle();
  assert(document.activeElement.textContent === "Copy sync prompt" && drawer.contains(document.activeElement), `a check that ended in a terminal took focus from the drawer's Copy sync prompt button; focus is on ${where()}`);
  // Copy flashes "Copied" for a moment; a redraw then still finds the button.
  const copyFor = (label: string) => drawer.querySelectorAll("div").find((head) => head.className === "command-head" && head.firstChild?.textContent === label)?.querySelector("button") ?? null;
  const claude = copyFor("Claude Code");
  assert(claude, "the drawer has no Claude Code command");
  claude.focus();
  await page.click(claude);
  assert(claude.textContent === "Copied", `the Copy button did not flash: ${claude.textContent}`);
  page.stream().send("check.started", started("other", "run-4"));
  await settle();
  assert(!claude.isConnected && document.activeElement === copyFor("Claude Code"), `a check that started in a terminal took focus from the Claude Code command's Copy button while it read Copied; focus is on ${where()}`);
  page.stream().send("check.finished", finished("other", "run-4"));
  await settle();

  // Clear goes away once it has cleared: the drawer keeps focus.
  const clear = button(drawer, "Clear");
  assert(clear, "the drawer has no Clear button after finished checks");
  clear.focus();
  await page.click(clear);
  assert(!button(drawer, "Clear"), "Clear did not clear the finished checks");
  assert(document.activeElement === drawer, `focus fell from the Clear button to ${where()}, not to the drawer`);

  // Closing the drawer from inside it gives focus back to the Activity button.
  const close = drawer.querySelector('button[aria-label="Close activity"]');
  assert(close, "the drawer has no Close button");
  close.focus();
  await page.click(close);
  assert(drawer.hidden, "Close did not close the drawer");
  assert(document.activeElement === activity(), `closing the drawer left focus on ${where()}, not on the Activity button`);
}

/** A live event that redraws the open view keeps focus on the same control inside it. */
async function viewFocusChecks(): Promise<void> {
  const page = await openConsole({ hash: "#/pipeline" });
  const { document } = page;
  const content = document.getElementById("content");
  const label = "Copy ./bin/agentctl spec verify";
  const copy = content?.querySelectorAll("button").find((item) => item.getAttribute("aria-label") === label);
  assert(content && copy, `the Pipeline has no button labelled ${label}`);
  copy.focus();
  page.stream().send("check.started", started("self", "run-1"));
  await settle();
  assert(!copy.isConnected, "a check of the picked repository did not redraw the Pipeline");
  assert(document.activeElement.getAttribute("aria-label") === label && content.contains(document.activeElement), `a check of the picked repository that started in a terminal took focus from the Pipeline's Copy button; focus is on ${describe(document.activeElement)}`);
  page.stream().send("check.finished", finished("self", "run-1"));
  await settle();
  assert(document.activeElement.getAttribute("aria-label") === label && content.contains(document.activeElement), `a check that ended in a terminal took focus from the Pipeline's Copy button; focus is on ${describe(document.activeElement)}`);
}

/** A ?phase= link lands on its step once, when followed; live redraws leave the page where it is. */
async function phaseScrollChecks(): Promise<void> {
  /** The scrollIntoView calls since the last look, as ids, marked when the element was off the page. */
  const taken = (page: ConsoleUnderTest) => JSON.stringify(page.document.scrolls.splice(0).map((call) => (call.connected ? call.id : `${call.id} (off the page)`)));
  const page = await openConsole();

  await page.go("#/pipeline?phase=spec");
  const followed = taken(page);
  assert(followed === '["phase-spec"]', `following a link to #/pipeline?phase=spec did not scroll the Spec step on the page into view: ${followed}`);
  page.stream().send("check.started", started("self", "run-1"));
  await settle();
  page.stream().send("check.finished", finished("self", "run-1"));
  await settle();
  assert(page.document.getElementById("phase-spec")?.className.includes("focused"), "the redrawn Pipeline lost its focused step");
  const redrawn = taken(page);
  assert(redrawn === "[]", `a check that started and ended in a terminal scrolled the Pipeline back to its ?phase= step: ${redrawn}`);

  await page.go("#/pipeline?phase=build");
  const moved = taken(page);
  assert(moved === '["phase-build"]', `a link to another step of the open Pipeline did not land on it: ${moved}`);
  await page.go("#/overview");
  await page.go("#/pipeline?phase=spec");
  const back = taken(page);
  assert(back === '["phase-spec"]', `coming back to #/pipeline?phase=spec did not land on the Spec step: ${back}`);

  // Opened at that address: it lands once the catalog has arrived.
  const direct = await openConsole({ hash: "#/pipeline?phase=verify" });
  const opened = taken(direct);
  assert(opened === '["phase-verify"]', `opening #/pipeline?phase=verify did not land on the Verify step: ${opened}`);
}

/** A missing worktree's command names the picked repository and clears git's record and the registry's. */
async function worktreeCommandChecks(): Promise<void> {
  const row = (name: string, state: string, agent: string) => ({ name, where: name === "main" ? "." : `../${name}`, branch: `t/${name}`, head: "abc1234", base: "", base_commit: "", agent, why: agent ? "a test" : "", created_at: agent ? AT : "", state, current: name === "main" });
  const payload = (id: string) => ({
    status: "ok",
    repo: { id, name: id },
    registry: { present: true, entries: 1 },
    summary: { main: 1, registered: 0, unregistered: 0, missing: 2, orphaned: 0 },
    worktrees: [row("main", "main", ""), row("gone", "missing", ""), row("recorded", "missing", "tester")],
  });
  const commands = (page: ConsoleUnderTest) => page.document.querySelectorAll("tr").filter((item) => item.className.split(" ").includes("worktree-fix")).map((item) => item.querySelector("code")?.textContent ?? "");

  const demo = await openConsole({ hash: "#/worktrees", repo: "demo", answers: { "/api/console/worktrees": payload("demo") } });
  const other = "git -C ~/'devel/my ci/demo' worktree prune && ./bin/agentctl worktrees prune --repo ~/'devel/my ci/demo'";
  const shown = commands(demo);
  assert(shown.length === 2 && shown.every((command) => command === other), `the missing worktrees of another repository offer ${JSON.stringify(shown)}, not ${other} for both`);

  const self = await openConsole({ hash: "#/worktrees", answers: { "/api/console/worktrees": payload("self") } });
  const own = "git worktree prune && ./bin/agentctl worktrees prune";
  const ownShown = commands(self);
  assert(ownShown.length === 2 && ownShown.every((command) => command === own), `the missing worktrees of this store offer ${JSON.stringify(ownShown)}, not ${own} for both`);
}

export async function consoleShellChecks(): Promise<void> {
  await chromeFocusChecks();
  await viewFocusChecks();
  await phaseScrollChecks();
  await worktreeCommandChecks();
}
