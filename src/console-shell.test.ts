// The console shell as a browser runs it: web/console/console.js, the bundle the server sends,
// in a node:vm context with a small fake DOM, fake fetch, address and history, timers that only
// run when asked, and a fake EventSource the checks feed live check events through. The status
// and checklist answers are the golden payloads in src/fixtures/status, which the server's own
// tests derive. The checks follow keyboard focus, scrolling and the address through those
// events, and read what Home, Setup, the left column and the palette draw.

import "./run-state.test.ts";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { ROOT } from "./core.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// ---- a fake DOM: just what the shell and its screens use ----

class FakeEvent {
  readonly type: string;
  target: unknown = null;
  currentTarget: unknown = null;
  defaultPrevented = false;
  stopped = false;
  key = "";
  metaKey = false;
  ctrlKey = false;
  constructor(type: string, init: { key?: string; metaKey?: boolean; ctrlKey?: boolean } = {}) {
    this.type = type;
    Object.assign(this, init);
  }
  preventDefault(): void {
    this.defaultPrevented = true;
  }
  stopPropagation(): void {}
  stopImmediatePropagation(): void {
    this.stopped = true;
  }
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
    for (const handler of this.handlers.get(event.type) ?? []) {
      handler.call(this, event);
      if (event.stopped) break;
    }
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
  get parentElement(): FakeElement | null {
    return this.parentNode;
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
  /** An element's style object, which the console sets a style through. */
  readonly style: Record<string, string> = {};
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
  scrollIntoView(options?: { block?: string }): void {
    this.ownerDocument.scrolls.push({ id: this.id, connected: this.isConnected, block: options?.block });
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
  readonly scrolls: { id: string; connected: boolean; block?: string }[] = [];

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

// ---- the fake workspace and the answers ----

const REPO_KEY = "ci-agent-sync.console.repo";
const AT = "2026-12-03T10:00:00.000Z";
// The workspace folder has a space in its name, so a command that names a checkout has to quote
// it. (A repository's own folder cannot: the console names a repository by its folder, and
// refuses an id with a space.)
const ROOT_DISPLAY = "~/devel/my ci";

function repoRow(id: string, extra: Record<string, unknown> = {}) {
  return { id, name: id, display: `${ROOT_DISPLAY}/${id}`, self: false, specs: true, registry: false, x: false, lock: false, gen: false, ...extra } as Record<string, unknown> & { id: string; name: string; display: string };
}

const REPOS = [
  repoRow("self", { name: "CI-Agent-Sync", display: `${ROOT_DISPLAY}/CI-Agent-Sync`, self: true, registry: true }),
  repoRow("demo"),
  repoRow("other"),
  // The three the status fixtures are about.
  repoRow("demo-notes", { display: "~/devel/ci/demo-notes", registry: true, x: true, dot: "attention", dot_label: "Needs you" }),
  repoRow("demo-broken", { display: "~/devel/ci/demo-broken", registry: true, x: true, dot: "failing", dot_label: "Failing" }),
  repoRow("empty-app", { display: "~/devel/ci/empty-app", specs: false }),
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

const FIXTURES = join(ROOT, "src", "fixtures", "status");

function fixture(name: string): any {
  return JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8"));
}

/** A golden payload as another repository of this workspace would answer it. */
function asRepo(payload: any, id: string): any {
  const row = REPOS.find((item) => item.id === id) ?? repoRow(id);
  return { ...payload, repo: { id: row.id, name: row.name, display: row.display } };
}

function statusFor(id: string): any {
  if (id === "self") return fixture("status-self");
  if (id === "demo-notes") return fixture("status-demo-notes");
  if (id === "demo-broken") return fixture("status-demo-broken");
  if (id === "empty-app") return fixture("status-no-specs");
  return asRepo(fixture("status-never-checked"), id);
}

function setupFor(id: string): any {
  if (id === "self") return fixture("setup-self");
  return id === "demo-notes" ? fixture("setup-demo-notes") : asRepo(fixture("setup-demo-notes"), id);
}

function specsPayload(id: string): Record<string, unknown> {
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

/** The specs payload of a repository with one spec of one rule. */
function oneSpec(id: string): Record<string, unknown> {
  const key = "Story: Keep notes on this machine / The notebook never holds more than its limit";
  const rule = { story: "Story: Keep notes on this machine", heading: "The notebook never holds more than its limit", key, prose: "At most a hundred notes.", quintBlocks: [], declarations: [], line: 7 };
  const file = "spec/notes/index.md";
  const spec = { file, moduleName: "notes", title: "Notes", intro: "", stories: [{ title: "Story: Keep notes on this machine", text: "> As a writer", line: 5, rules: [rule] }], rules: [rule], graph: { moduleName: "notes", file, nodes: [], edges: [], invariants: [], goals: [] }, lines: 9 };
  return { ...specsPayload(id), specs: [spec] };
}

function linkPlan(status: "create" | "present"): unknown {
  return { kind: "skills-link", status: "ok", applied: false, agents: ["claude", "codex"], skills: ["spec-first"], ops: [{ kind: "link", path: ".claude/skills/spec-first", status, detail: "a link to this store" }] };
}

const worktree = (name: string, state: string, agent: string) => ({ name, where: name === "main" ? "." : `../${name}`, branch: `t/${name}`, head: "abc1234", base: "", base_commit: "", agent, why: agent ? "a test" : "", created_at: agent ? AT : "", state, current: name === "main" });

function worktrees(id: string, rows = [worktree("main", "main", "")]): unknown {
  return { status: "ok", repo: { id, name: id }, registry: { present: rows.length > 1, entries: rows.length - 1 }, summary: { main: 1, registered: 0, unregistered: 0, missing: rows.length - 1, orphaned: 0 }, worktrees: rows };
}

/** What the fake server answers unless a check says otherwise; undefined is a 404. */
function builtin(route: string, repo: string): unknown {
  switch (route) {
    case "/api/console/catalog":
      return CATALOG;
    case "/api/console/repos":
      return { status: "ok", root: ROOT_DISPLAY, repos: REPOS };
    case "/api/console/runtime":
      return { status: "ok", name: "CI Agent Sync", version: "0.0.0", node: "22.6.0", platform: "darwin", started_at: AT, desktop: false };
    case "/api/console/specs":
      return specsPayload(repo);
    case "/api/console/status":
      return statusFor(repo);
    case "/api/console/setup":
      return setupFor(repo);
    case "/api/console/prototypes":
      return { status: "ok", repo, folder: false, prototypes: [], skipped: 0, notes: [], base: "" };
    case "/api/console/skills-plan":
      return { status: "ok", rows: [] };
    case "/api/console/link-plan":
      return linkPlan("present");
    case "/api/console/toolchains":
      return { status: "ok", checks: [] };
    case "/api/console/worktrees":
      return worktrees(repo);
    default:
      return undefined;
  }
}

// ---- the console in a context of its own ----

type Stream = { url: string; closed: boolean; open(): void; fail(): void; send(type: string, data: unknown): void };
/** A fixed payload, or a function of the query and the posted body (it may return a promise). */
type Answer = unknown | ((query: URLSearchParams, body: any) => unknown);
type Answers = Record<string, Answer>;

/** An answer with an HTTP status of its own. */
class Refused {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    this.status = status;
    this.body = body;
  }
}
type Request = { readonly line: string; readonly body: any };

class ConsoleUnderTest {
  readonly document = new FakeDocument();
  /** Every fetch, as "METHOD path". */
  readonly requests: Request[] = [];
  /** The address bar's history: following a link adds an entry, replaceState does not. */
  readonly history: { state: unknown; length: number; replaceState(state: unknown, title: string, url: string): void };
  /** Every address replaceState wrote, in order. */
  readonly rewrites: string[] = [];
  readonly location: { hash: string; href: string };
  /** The pages the console sent the browser to (location.href). */
  readonly visited: string[] = [];
  readonly stored: Map<string, string>;
  private fragment: string;
  private readonly streams: Stream[] = [];
  private timers: (() => void)[] = [];
  private readonly windowEvents = new Emitter();

  constructor(hash: string, storage: Record<string, string>, answers: Answers) {
    const document = this.document;
    const app = document.createElement("div");
    app.id = "app";
    document.body.appendChild(app);
    const token = document.createElement("meta");
    token.setAttribute("name", "agent-atlas-token");
    token.setAttribute("content", "t".repeat(43));
    document.head.appendChild(token);
    this.fragment = hash;
    const windowEvents = this.windowEvents;
    const page = this;
    this.history = {
      state: null,
      length: 1,
      replaceState(state: unknown, _title: string, url: string) {
        assert(url.startsWith("#"), `replaceState was given ${url}, not a hash`);
        this.state = state;
        page.fragment = url;
        page.rewrites.push(url);
      },
    };
    this.location = {
      get hash(): string {
        return page.fragment === "#" ? "" : page.fragment;
      },
      set hash(value: string) {
        const next = value.startsWith("#") ? value : `#${value}`;
        if (next === page.fragment) return;
        page.fragment = next;
        page.history.length += 1;
        setImmediate(() => windowEvents.dispatchEvent(new FakeEvent("hashchange")));
      },
      get href(): string {
        return `http://127.0.0.1/${page.fragment}`;
      },
      set href(value: string) {
        page.visited.push(value);
      },
    };
    this.stored = new Map(Object.entries(storage));
    const stored = this.stored;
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
    const globals: Record<string, unknown> = {
      document,
      location: this.location,
      history: this.history,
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
      HTMLElement: FakeElement,
      EventSource,
      fetch: async (path: string, init: { method?: string; body?: string } = {}) => {
        const sent = init.body ? JSON.parse(init.body) : undefined;
        this.requests.push({ line: `${init.method ?? "GET"} ${path}`, body: sent });
        const [route, query = ""] = String(path).split("?");
        const params = new URLSearchParams(query);
        const given = answers[route];
        const answer = given === undefined ? builtin(route, params.get("repo") ?? "") : typeof given === "function" ? await given(params, sent) : given;
        const body = answer instanceof Refused ? answer.body : answer;
        const status = answer instanceof Refused ? answer.status : body === undefined ? 404 : 200;
        const text = JSON.stringify(body ?? { status: "error", message: `no answer for ${path}` });
        return { ok: status === 200, status, statusText: status === 200 ? "OK" : status === 503 ? "Service Unavailable" : "Not Found", text: async () => text };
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

  /** Follow a link: a new address in a new history entry, then hashchange, as a browser does. */
  async go(hash: string): Promise<void> {
    this.fragment = hash;
    this.history.length += 1;
    this.windowEvents.dispatchEvent(new FakeEvent("hashchange"));
    await settle();
  }

  async click(element: FakeElement | null | undefined): Promise<void> {
    assert(element, "there is nothing to click");
    assert(!element.disabled, `a click on a disabled control: ${describe(element)}`);
    element.dispatchEvent(new FakeEvent("click"));
    await settle();
  }

  /** A key pressed with nothing but the window listening for it. */
  async press(key: string, modifiers: { metaKey?: boolean; ctrlKey?: boolean } = {}): Promise<void> {
    this.windowEvents.dispatchEvent(new FakeEvent("keydown", { key, ...modifiers }));
    await settle();
  }

  /** The tab goes out of view, or comes back. */
  async visibility(hidden: boolean): Promise<void> {
    this.document.hidden = hidden;
    this.document.dispatchEvent(new FakeEvent("visibilitychange"));
    await settle();
  }

  async runTimers(): Promise<void> {
    const due = this.timers;
    this.timers = [];
    for (const callback of due) callback();
    await settle();
  }

  asked(line: string): number {
    return this.requests.filter((request) => request.line === line).length;
  }

  element(selector: string): FakeElement | null {
    return this.document.querySelector(selector);
  }

  focusKey(key: string): FakeElement | null {
    return this.document.querySelector(`[data-focus="${key}"]`);
  }

  content(): FakeElement {
    const content = this.document.getElementById("content");
    assert(content, "the console has no content element");
    return content;
  }

  /** The dialog on top, if one is open. */
  dialog(): FakeElement | null {
    return this.document.querySelectorAll(".dialog-backdrop").at(-1) ?? null;
  }
}

/** Let every fetch, await and redraw the last step started run to its end. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolveTurn) => setImmediate(resolveTurn));
}

async function openConsole(options: { hash?: string; repo?: string; answers?: Answers } = {}): Promise<ConsoleUnderTest> {
  const page = new ConsoleUnderTest(options.hash ?? "#/home", options.repo ? { [REPO_KEY]: options.repo } : {}, options.answers ?? {});
  await settle();
  page.stream().open();
  await settle();
  assert(page.element(".local-chip")?.textContent === "Loopback · Live", `the console did not come up live: ${page.element(".local-chip")?.textContent}`);
  return page;
}

function started(repo: string, run: string): Record<string, unknown> {
  return { type: "check.started", run, repo, at: AT, source: "cli" };
}

function finished(repo: string, run: string): Record<string, unknown> {
  return { type: "check.finished", run, repo, at: AT, source: "cli", status: "error", stages: [], duration_ms: 250 };
}

function describe(element: FakeElement | null): string {
  if (!element) return "nothing";
  const label = element.getAttribute("aria-label") ?? element.textContent.trim().slice(0, 40);
  return `<${element.tagName.toLowerCase()}${element.id ? ` id=${element.id}` : ""}${element.className ? ` class="${element.className}"` : ""}> ${JSON.stringify(label)}`;
}

function button(within: FakeElement | null | undefined, text: string): FakeElement | null {
  return within?.querySelectorAll("button").find((item) => item.textContent === text) ?? null;
}

function dialogTitle(page: ConsoleUnderTest): string | null {
  return page.dialog()?.querySelector("h2")?.textContent ?? null;
}

function footerButton(page: ConsoleUnderTest, text: string): FakeElement | null {
  return button(page.dialog()?.querySelector("footer"), text);
}

/** A hash as its screen and sorted parameters, so order does not matter. */
function address(hash: string): string {
  const [path, query = ""] = hash.replace(/^#\/?/u, "").split("?");
  const params = [...new URLSearchParams(query)].map(([name, value]) => `${name}=${value}`).sort();
  return `${path} ${JSON.stringify(params)}`;
}

// ---- the checks ----

/**
 * Live events (a check that starts or ends in a terminal, the stream dropping and coming back,
 * a repository's dot changing) repaint the left column in place: keyboard focus stays on the
 * same link. The top bar and the drawer redraw and keep focus on the same control.
 */
async function chromeFocusChecks(): Promise<void> {
  let otherDot = false;
  const repos = () => ({ status: "ok", root: ROOT_DISPLAY, repos: otherDot ? REPOS.map((repo) => (repo.id === "other" ? { ...repo, dot: "failing", dot_label: "Failing" } : repo)) : REPOS });
  const page = await openConsole({ answers: { "/api/console/repos": repos } });
  const { document } = page;
  const where = () => describe(document.activeElement);
  const activity = () => page.element('button[aria-controls="activity-drawer"]');

  const entry = page.element('a[data-repo="other"]');
  assert(entry, "the left column does not list the other repository");
  entry.focus();
  assert(document.activeElement === entry, "the fake DOM did not focus the repository's entry");
  const kept = (what: string) => assert(entry.isConnected && document.activeElement === entry, `${what} replaced the left column: the entry was ${entry.isConnected ? "kept" : "replaced"} and focus is on ${where()}`);
  page.stream().send("check.started", started("other", "run-1"));
  await settle();
  assert(activity()?.textContent === "Activity1", `the check that started in a terminal did not reach the top bar: ${activity()?.textContent}`);
  kept("a check that started in another repository");
  page.stream().send("check.finished", finished("other", "run-1"));
  await settle();
  kept("a check that ended in another repository");

  // The stream drops, waits and comes back: the chip says so each time, and nothing else moves.
  const chip = () => page.element(".local-chip")?.textContent;
  page.stream().fail();
  await settle();
  assert(chip() === "Loopback · Offline", `the chip does not say the stream dropped: ${chip()}`);
  kept("the stream dropping");
  await page.runTimers();
  assert(chip() === "Loopback · Connecting", `the chip does not say the stream is reconnecting: ${chip()}`);
  page.stream().open();
  await settle();
  assert(chip() === "Loopback · Live", `the chip does not say the stream is back: ${chip()}`);
  kept("the stream coming back");

  // The list now says the other repository fails: its dot repaints under the keyboard.
  otherDot = true;
  page.stream().send("check.finished", finished("other", "run-0"));
  await page.runTimers();
  assert(entry.querySelector(".dot")?.className.includes("tone-error"), `the other repository's dot did not repaint: ${entry.querySelector(".dot")?.className}`);
  kept("a dot repaint");

  // The top bar is drawn again; its Activity button keeps focus.
  activity()!.focus();
  page.stream().send("check.started", started("other", "run-2"));
  await settle();
  assert(document.activeElement.getAttribute("aria-controls") === "activity-drawer" && document.activeElement.isConnected, `a check that started in a terminal took focus from the Activity button; focus is on ${where()}`);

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

/** Home's primary button disables while a check of the repository runs: focus stays on the page. */
async function runningFocusChecks(): Promise<void> {
  let status = fixture("status-never-checked");
  const page = await openConsole({ repo: "demo-notes", answers: { "/api/console/status": () => status } });
  const next = page.focusKey("next");
  assert(next && next.tagName === "BUTTON" && !next.disabled, `Home has no enabled Run check button: ${describe(next)}`);
  next.focus();
  status = fixture("status-running");
  page.stream().send("check.started", started("demo-notes", "run-1"));
  await settle();
  const running = page.focusKey("next");
  assert(running?.disabled === true && running.textContent === "Checking…", `the primary button is not disabled while a check runs: ${describe(running)}`);
  assert(page.document.activeElement === page.content(), `focus fell from the disabled button to ${describe(page.document.activeElement)}, not to the page`);
  assert(page.element('a[data-repo="demo-notes"]')?.querySelector(".dot")?.className.includes("pulsing"), "the picked repository's dot does not show the running check");
  status = fixture("status-demo-notes");
  page.stream().send("check.finished", finished("demo-notes", "run-1"));
  await settle();
  assert(page.focusKey("next")?.textContent === "Review 9 changes", `Home did not draw the finished check: ${describe(page.focusKey("next"))}`);
}

/** A live event that redraws the open screen keeps focus on the same control inside it. */
async function viewFocusChecks(): Promise<void> {
  const page = await openConsole({ hash: "#/home?details=check" });
  const { document } = page;
  const label = "Copy agentctl spec check";
  const copyIn = () => page.content().querySelector(".check-details")?.querySelectorAll("button").find((item) => item.getAttribute("aria-label") === label) ?? null;
  const copy = copyIn();
  assert(copy, `Check details has no button labelled ${label}`);
  copy.focus();
  page.stream().send("check.started", started("self", "run-1"));
  await settle();
  assert(!copy.isConnected, "a check of the picked repository did not redraw Home");
  assert(document.activeElement === copyIn(), `a check of the picked repository that started in a terminal took focus from Check details' Copy button; focus is on ${describe(document.activeElement)}`);
  page.stream().send("check.finished", finished("self", "run-1"));
  await settle();
  assert(document.activeElement === copyIn(), `a check that ended in a terminal took focus from Check details' Copy button; focus is on ${describe(document.activeElement)}`);
}

/** A ?phase= link lands on its step once, when followed; live redraws leave the page where it is. */
async function phaseScrollChecks(): Promise<void> {
  /** The scrollIntoView calls since the last look, as ids, marked when the element was off the page. */
  const taken = (page: ConsoleUnderTest) => JSON.stringify(page.document.scrolls.splice(0).map((call) => (call.connected ? call.id : `${call.id} (off the page)`)));
  const page = await openConsole();

  await page.go("#/setup?section=workflows&phase=spec");
  const followed = taken(page);
  assert(followed === '["phase-spec"]', `following a link to the Spec phase did not scroll it into view: ${followed}`);
  const step = page.document.getElementById("phase-spec");
  assert(page.document.activeElement === step, `following a link to the Spec phase left focus on ${describe(page.document.activeElement)}`);
  const search = page.focusKey("nav:search");
  search!.focus();
  page.stream().send("check.started", started("self", "run-1"));
  await settle();
  page.stream().send("check.finished", finished("self", "run-1"));
  await settle();
  assert(step && !step.isConnected, "a check of the picked repository did not redraw the phases");
  assert(page.document.getElementById("phase-spec")?.className.includes("focused"), "the redrawn phases lost the focused step");
  const redrawn = taken(page);
  assert(redrawn === "[]", `a check that started and ended in a terminal scrolled back to the phase: ${redrawn}`);
  assert(page.document.activeElement === search, `a check that ran in a terminal took focus to ${describe(page.document.activeElement)}`);

  await page.go("#/setup?section=workflows&phase=build");
  const moved = taken(page);
  assert(moved === '["phase-build"]', `a link to another phase of the open section did not land on it: ${moved}`);
  assert(page.document.activeElement === page.document.getElementById("phase-build"), `a link to another phase left focus on ${describe(page.document.activeElement)}`);
  await page.go("#/home");
  await page.go("#/setup?section=workflows&phase=spec");
  const back = taken(page);
  assert(back === '["phase-spec"]', `coming back to the Spec phase did not land on it: ${back}`);

  // Opened at that address: it lands once the catalog has arrived.
  const direct = await openConsole({ hash: "#/setup?section=workflows&phase=verify" });
  const opened = taken(direct);
  assert(opened === '["phase-verify"]', `opening the Verify phase's address did not land on it: ${opened}`);
}

/** A missing worktree's command names the picked repository and clears git's record and the registry's. */
async function worktreeCommandChecks(): Promise<void> {
  const rows = [worktree("main", "main", ""), worktree("gone", "missing", ""), worktree("recorded", "missing", "tester")];
  const commands = (page: ConsoleUnderTest) => page.document.querySelectorAll("tr").filter((item) => item.className.split(" ").includes("worktree-fix")).map((item) => item.querySelector("code")?.textContent ?? "");
  const answers = { "/api/console/worktrees": (query: URLSearchParams) => worktrees(query.get("repo") ?? "", rows) };

  const demo = await openConsole({ hash: "#/setup?section=worktrees", repo: "demo", answers });
  const other = "git -C ~/'devel/my ci/demo' worktree prune && ./bin/agentctl worktrees prune --repo ~/'devel/my ci/demo'";
  const shown = commands(demo);
  assert(shown.length === 2 && shown.every((command) => command === other), `the missing worktrees of another repository offer ${JSON.stringify(shown)}, not ${other} for both`);

  const self = await openConsole({ hash: "#/setup?section=worktrees", answers });
  const own = "git worktree prune && ./bin/agentctl worktrees prune";
  const ownShown = commands(self);
  assert(ownShown.length === 2 && ownShown.every((command) => command === own), `the missing worktrees of this store offer ${JSON.stringify(ownShown)}, not ${own} for both`);
}

/** Every old address goes to its new one, in place: no history entry, and the screen drawn. */
async function redirectChecks(): Promise<void> {
  const rows = fixture("redirects") as { from: string; to: string }[];
  const titles: Record<string, string> = { home: "Home", spec: "Spec", setup: "Setup", new: "New app" };
  // Once in a repository without specs, and once in one with a spec, where the old lenses are
  // that spec's tabs and views.
  for (const spec of [false, true]) {
    const page = await openConsole(spec ? { repo: "demo-notes", answers: { "/api/console/specs": oneSpec("demo-notes") } } : {});
    for (const row of rows) {
      const before = page.history.length;
      const written = page.rewrites.length;
      await page.go(row.from);
      const redirect = page.rewrites[written];
      assert(redirect !== undefined && address(redirect) === address(row.to), `${JSON.stringify(row.from)} was redirected to ${redirect}, not ${row.to}`);
      assert(page.history.length === before + 1, `following ${JSON.stringify(row.from)} added ${page.history.length - before} history entries, not one: the redirect was not made in place`);
      const [screen, query = ""] = row.to.slice(2).split("?");
      const named = new URLSearchParams(query);
      const content = page.content();
      assert(!content.textContent.includes("could not load"), `${JSON.stringify(row.from)} drew: ${content.textContent.slice(0, 200)}`);
      // The Spec screen then writes the tab it chose into an address that names no tab, when it
      // draws tabs: Edit source needs a spec, and Review covers a repository without one.
      const view = named.get("view");
      const tabbed = screen === "spec" && !(view === "review" || (view && spec));
      let shown = row.to;
      if (tabbed && !named.has("tab")) {
        const tab = content.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute("data-focus")?.slice("tab:".length);
        assert(tab, `${JSON.stringify(row.from)} drew no selected tab: ${content.textContent.slice(0, 200)}`);
        shown = `${row.to}${query ? "&" : "?"}tab=${tab}`;
      }
      assert(address(page.location.hash) === address(shown), `${JSON.stringify(row.from)} went to ${page.location.hash}, not ${shown}`);
      if (screen === "spec") assert(Boolean(content.querySelector('[role="tablist"]')) === tabbed && content.querySelector(".view")?.className.includes("spec-screen"), `${JSON.stringify(row.from)} did not draw the Spec screen${tabbed ? "'s tabs" : ""}`);
      const crumb = page.element(".crumb-screen")?.textContent;
      // The Spec screen's crumb is its spec; Review of a repository with nothing waiting in a spec has none.
      const title = screen === "spec" && spec && !(view === "review" && !named.has("spec")) ? "Notes" : titles[screen];
      assert(crumb === title, `${JSON.stringify(row.from)} shows ${crumb}, not ${title}`);
      if (screen === "home") assert(content.querySelector(".view")?.className.includes("home"), `${JSON.stringify(row.from)} did not draw Home`);
      if (screen === "new") assert(content.querySelector("h1")?.textContent === "Start a privacy-first app", `${JSON.stringify(row.from)} did not draw New app`);
      if (screen === "setup") {
        const section = named.get("section");
        assert(content.querySelector(".view")?.className.includes("setup") && (!section || content.querySelector(`#setup-${section}`)), `${JSON.stringify(row.from)} did not draw Setup's ${section} section`);
      }
    }
  }
}

/**
 * A link can come from anywhere: a confirmation it opens starts on Cancel, so a stray Enter
 * writes nothing, and do= leaves the address so nothing repeats it.
 */
async function linkSafetyChecks(): Promise<void> {
  const writes = (page: ConsoleUnderTest) => page.requests.filter((request) => request.line.startsWith("POST ")).map((request) => request.line);
  const safe = (page: ConsoleUnderTest, title: string, hash: string) => {
    assert(dialogTitle(page) === title, `the address opened ${JSON.stringify(dialogTitle(page))}, not ${title}`);
    assert(page.document.activeElement === footerButton(page, "Cancel"), `the dialog ${title} that a link opened has focus on ${describe(page.document.activeElement)}, not on Cancel`);
    assert(page.location.hash === hash, `do= stayed in the address: ${page.location.hash}`);
  };

  const run = await openConsole({ hash: "#/home?do=run-check", repo: "demo-notes", answers: { "/api/console/status": fixture("status-never-checked") } });
  safe(run, "Run the check?", "#/home");
  await run.click(footerButton(run, "Cancel"));
  run.stream().send("check.started", started("demo-notes", "run-1"));
  run.stream().send("check.finished", finished("demo-notes", "run-1"));
  await settle();
  assert(!run.dialog() && writes(run).length === 0, `a redraw opened the dialog again, or wrote: ${dialogTitle(run)} ${writes(run).join(", ")}`);

  const link = await openConsole({ hash: "#/setup?section=agents&do=link", repo: "demo-notes", answers: { "/api/console/link-plan": linkPlan("create") } });
  safe(link, "Link skills into this repository?", "#/setup?section=agents");
  await link.click(footerButton(link, "Cancel"));
  assert(writes(link).length === 0, `Cancel wrote: ${writes(link).join(", ")}`);

  // Nothing to link, a check already running, or another screen: the address opens nothing.
  const linked = await openConsole({ hash: "#/setup?section=agents&do=link", repo: "demo-notes" });
  assert(!linked.dialog() && linked.location.hash === "#/setup?section=agents", `an address with nothing to link opened ${dialogTitle(linked)}`);
  const busy = await openConsole({ hash: "#/home?do=run-check", repo: "demo-notes", answers: { "/api/console/status": fixture("status-running") } });
  assert(!busy.dialog() && busy.location.hash === "#/home", `an address asked to run a check while one runs: ${dialogTitle(busy)}`);
  const elsewhere = await openConsole({ hash: "#/setup?do=run-check", repo: "demo-notes" });
  assert(!elsewhere.dialog() && elsewhere.location.hash === "#/setup", `Setup opened ${dialogTitle(elsewhere)} for do=run-check`);

  const spec = await openConsole({ repo: "empty-app" });
  await spec.go("#/home?do=new-spec");
  assert(dialogTitle(spec) === "New spec" && spec.location.hash === "#/home", `do=new-spec opened ${dialogTitle(spec)} at ${spec.location.hash}`);
  assert(spec.document.activeElement.getAttribute("aria-label") === "Spec area name", `the New spec dialog a link opened has focus on ${describe(spec.document.activeElement)}, not on the name`);
}

/** Home draws every status the server derives: its steps, one primary button, counts and specs. */
async function homeStateChecks(): Promise<void> {
  const names = readdirSync(FIXTURES).filter((file) => file.startsWith("status-") && file.endsWith(".json")).map((file) => file.slice(0, -5));
  assert(names.length >= 12, `only ${names.length} status fixtures`);
  for (const name of names) {
    const status = fixture(name);
    const page = await openConsole({ repo: status.repo.id, answers: { "/api/console/status": status } });
    const content = page.content();
    const view = content.querySelector(".view");
    assert(view && view.className.includes("home"), `${name}: Home was not drawn: ${content.textContent.slice(0, 200)}`);
    assert(view.querySelector("h1")?.textContent === status.repo.name, `${name}: Home does not head with ${status.repo.name}: ${view.querySelector("h1")?.textContent}`);

    const steps = view.querySelectorAll(".step");
    assert(steps.length === 3, `${name}: ${steps.length} steps, not 3`);
    status.steps.forEach((step: any, index: number) => {
      const shown = steps[index];
      assert(shown.querySelector("strong")?.textContent === step.label && shown.querySelector("small")?.textContent === step.detail && shown.className.split(" ").includes(`state-${step.state}`), `${name}: step ${step.id} reads ${shown.textContent} (${shown.className}), not ${step.label}: ${step.detail} (${step.state})`);
    });

    const { next, repo } = status;
    const primary = view.querySelectorAll(".primary-button");
    assert(primary.length === 1 && primary[0] === page.focusKey("next"), `${name}: Home has ${primary.length} primary buttons`);
    if (next.id === "running") assert(primary[0].tagName === "BUTTON" && primary[0].disabled && primary[0].textContent === "Checking…", `${name}: a running check shows ${describe(primary[0])}`);
    else if (next.action) assert(primary[0].tagName === "BUTTON" && !primary[0].disabled && primary[0].textContent === next.label, `${name}: the next step is ${describe(primary[0])}, not a ${next.label} button`);
    else assert(primary[0].tagName === "A" && primary[0].textContent === next.label && primary[0].getAttribute("href") === next.route, `${name}: the next step is ${describe(primary[0])} to ${primary[0].getAttribute("href")}, not ${next.label} to ${next.route}`);
    const shown = view.querySelector(".next")?.querySelector("code")?.textContent;
    const wanted = next.command && next.id !== "running" && status.state !== "no-specs" ? (repo.id === "self" ? next.command : `cd ${repo.display} && ${next.command}`) : undefined;
    assert(shown === wanted, `${name}: the next step's command is ${shown}, not ${wanted}`);

    for (const key of ["rules", "stories", "signoff", "notes"]) {
      const card = page.focusKey(`count:${key}`);
      const count = status.counts[key];
      assert(card, `${name}: Home has no ${key} count`);
      assert(card.querySelector("strong")?.textContent === count.label && card.querySelector("small")?.textContent === count.sub, `${name}: the ${key} count reads ${card.textContent}, not ${count.label} ${count.sub ?? ""}`);
    }

    const rows = view.querySelectorAll(".spec-row");
    assert(rows.length === status.specs.length, `${name}: ${rows.length} spec rows, not ${status.specs.length}`);
    status.specs.forEach((spec: any, index: number) => {
      const row = rows[index];
      assert(row.getAttribute("href") === spec.route && row.querySelector("strong")?.textContent === spec.title && row.querySelector(".spec-row-file")?.textContent === spec.file && row.querySelector(".spec-row-label")?.textContent === spec.label, `${name}: the row of ${spec.file} reads ${row.textContent} to ${row.getAttribute("href")}`);
    });

    if (next.action === "run-check" || next.action === "new-spec") {
      await page.click(page.focusKey("next"));
      const title = next.action === "run-check" ? "Run the check?" : "New spec";
      assert(dialogTitle(page) === title, `${name}: ${next.label} opened ${dialogTitle(page)}, not ${title}`);
      await page.click(footerButton(page, "Cancel"));
      assert(!page.dialog() && page.requests.every((request) => !request.line.startsWith("POST ")), `${name}: Cancel left the dialog or wrote`);
    }
  }

  // The counts link where the work is.
  const links = async (repo: string, expected: Record<string, string>) => {
    const page = await openConsole({ repo });
    for (const [key, href] of Object.entries(expected)) assert(page.focusKey(`count:${key}`)?.getAttribute("href") === href, `${repo}: ${key} links to ${page.focusKey(`count:${key}`)?.getAttribute("href")}, not ${href}`);
    return page;
  };
  const notes = "#/spec?spec=spec%2Fnotes%2Findex.md";
  await links("demo-notes", { rules: `${notes}&tab=rules`, stories: `${notes}&tab=coverage`, signoff: `${notes}&view=review`, notes: `${notes}&tab=coverage` });
  await links("demo-broken", { rules: `${notes}&tab=problems` });
  const empty = await links("empty-app", { rules: "#/spec?tab=rules", stories: "#/spec?tab=coverage", signoff: "#/spec?view=review", notes: "#/spec?tab=coverage" });
  const none = empty.content().querySelector(".home-specs");
  assert(none?.textContent.includes("No specs yet.") && none.querySelector("code")?.textContent === "cd ~/devel/ci/empty-app && agentctl spec new --name <area> --apply", `a repository without specs reads: ${none?.textContent}`);
  const store = await openConsole();
  assert(store.content().textContent.includes("No literate specs. Its registry checks are under Coverage.") && store.focusKey("open-coverage")?.getAttribute("href") === "#/spec?tab=coverage", "this store's Home does not point to its coverage");
}

/** The ten stages open from the Check step and from the last check line, in place. */
async function checkDetailsChecks(): Promise<void> {
  const at = (page: ConsoleUnderTest): string => page.location.hash;
  const page = await openConsole({ repo: "demo-notes", answers: { "/api/console/status": fixture("status-stale") } });
  assert(!page.content().querySelector(".check-details"), "Check details are open before they are asked for");
  assert(page.focusKey("step:check")?.getAttribute("href") === "#/home?details=check", `the Check step links to ${page.focusKey("step:check")?.getAttribute("href")}`);
  const before = page.history.length;
  await page.click(page.focusKey("details"));
  assert(at(page) === "#/home?details=check" && page.history.length === before, `opening the details went to ${at(page)} with ${page.history.length - before} history entries`);
  const details = page.content().querySelector(".check-details");
  assert(details, "Check details did not open");
  assert(details.querySelectorAll(".stage-row").length === STAGES.length, `${details.querySelectorAll(".stage-row").length} stage rows, not ${STAGES.length}`);
  assert(details.querySelector(".check-notice")?.textContent === "The specs changed since this check.", `a stale check says: ${details.querySelector(".check-notice")?.textContent}`);
  assert(details.querySelector(".test-lines")?.querySelector("h3")?.textContent.startsWith("Tests from the last terminal check"), "the terminal check's tests are not listed");
  assert(page.document.activeElement === page.focusKey("details") || page.document.activeElement === page.document.body, `opening the details moved focus to ${describe(page.document.activeElement)}`);
  await page.click(page.focusKey("details"));
  assert(at(page) === "#/home" && !page.content().querySelector(".check-details"), `Hide details left ${at(page)}`);
  await page.go("#/home?details=check");
  await page.click(page.focusKey("details-run"));
  assert(dialogTitle(page) === "Run the check?", `Check details' Run check opened ${dialogTitle(page)}`);
}

/** A check this tab runs: asked first, disabled at once, and the next status drawn. */
async function runCheckChecks(): Promise<void> {
  let status = fixture("status-never-checked");
  let release: (value: unknown) => void = () => undefined;
  const answer = new Promise((resolveAnswer) => {
    release = resolveAnswer;
  });
  const page = await openConsole({ repo: "demo-notes", answers: { "/api/console/status": () => status, "/api/action/spec-check": () => answer } });
  await page.click(page.focusKey("next"));
  assert(dialogTitle(page) === "Run the check?" && page.dialog()?.textContent.includes("No test is run."), `Run check asked: ${page.dialog()?.textContent}`);
  assert(page.asked("POST /api/action/spec-check") === 0, "the check ran before it was confirmed");
  await page.click(footerButton(page, "Run check"));
  const posted = page.requests.filter((request) => request.line === "POST /api/action/spec-check");
  assert(posted.length === 1 && posted[0].body.repo === "demo-notes" && posted[0].body.confirm === true && typeof posted[0].body.tab === "string", `the check was posted as ${JSON.stringify(posted)}`);
  assert(page.focusKey("next")?.disabled === true && page.focusKey("next")?.textContent === "Checking…", `while this tab checks, Home shows ${describe(page.focusKey("next"))}`);
  status = fixture("status-demo-notes");
  release({ kind: "spec-check", status: "ok", repo: "demo-notes", duration_ms: 12, stages: [], next: { action: "Sign off the changes" } });
  await settle();
  assert(page.focusKey("next")?.textContent === "Review 9 changes", `after the check, Home shows ${describe(page.focusKey("next"))}`);
  assert(page.document.getElementById("toasts")?.textContent.includes("Check finished: nothing failed"), "the finished check was not announced");
}

/** A terminal run that failed outside its stages is announced as failed, never by its stage counts. */
async function failedRunToastChecks(): Promise<void> {
  const page = await openConsole({ repo: "demo-notes" });
  const stages = [{ stage: "model", status: "ok", reason: "typechecked" }, { stage: "proof", status: "skipped", reason: "lsc not installed" }];
  page.stream().send("check.finished", { ...finished("demo-notes", "run-9"), stages });
  await settle();
  const said = page.document.getElementById("toasts")?.textContent ?? "";
  assert(said.includes("Check finished in a terminal: demo-notes - a check failed") && !said.includes("No failures"), `a terminal run that failed outside its stages is announced as: ${said}`);
}

/** The left column: repositories with their dots, the picked one's specs, and repo= once. */
async function sidebarChecks(): Promise<void> {
  const page = await openConsole({ repo: "demo-notes" });
  const listed = page.element(".repos")?.querySelectorAll("a").filter((item) => item.hasAttribute("data-repo")).map((item) => item.getAttribute("data-repo"));
  assert(JSON.stringify(listed) === JSON.stringify(["self", "demo", "other", "demo-notes", "demo-broken", "empty-app"]), `the left column lists ${JSON.stringify(listed)}`);
  assert(page.element(".others")?.querySelector("summary")?.textContent === "Other checkouts (1)" && page.element(".others")?.querySelector('a[data-repo="empty-app"]'), "a checkout without specs is not under Other checkouts");
  const picked = page.element('a[data-repo="demo-notes"]');
  assert(picked?.getAttribute("aria-current") === "true" && picked.querySelector(".dot")?.textContent === "!" && picked.querySelector(".dot-label")?.textContent === ", Needs you", `the picked repository reads ${picked?.textContent}`);
  const spec = page.element('a[data-spec="spec/notes/index.md"]');
  assert(spec?.getAttribute("href") === "#/spec?spec=spec%2Fnotes%2Findex.md" && spec.querySelector(".dot-label")?.textContent === ", Needs you", `the picked repository's spec reads ${spec?.textContent}`);
  assert(page.focusKey("new-spec")?.getAttribute("href") === "#/home?do=new-spec", "the left column has no New spec link");
  assert(page.element('a[data-repo="demo-broken"]')?.querySelector(".dot-label")?.textContent === ", Failing", "another repository's dot does not come from the list");

  const before = page.history.length;
  await page.go("#/home?repo=demo-broken");
  assert(page.location.hash === "#/home" && page.history.length === before + 1, `repo= stayed in the address: ${page.location.hash}`);
  assert(page.stored.get(REPO_KEY) === "demo-broken" && page.content().querySelector("h1")?.textContent === "demo-broken", `repo= did not pick demo-broken: ${page.content().querySelector("h1")?.textContent}`);
  assert(page.element('a[data-repo="demo-broken"]')?.getAttribute("aria-current") === "true", "the picked repository is not marked");
}

/** A finished check elsewhere repaints that repository's dot, asking the list once. */
async function dotRepaintChecks(): Promise<void> {
  let failing = false;
  const repos = () => ({ status: "ok", root: ROOT_DISPLAY, repos: failing ? REPOS.map((repo) => (repo.id === "other" ? { ...repo, dot: "failing", dot_label: "Failing" } : repo)) : REPOS });
  const page = await openConsole({ repo: "demo-notes", answers: { "/api/console/repos": repos } });
  const entry = page.element('a[data-repo="other"]');
  assert(entry, "the other repository is not listed");
  entry.focus();
  const dot = entry.querySelector(".dot");
  const label = entry.querySelector(".dot-label");
  assert(dot && label, "the entry has no dot and word");
  const reads = () => `${dot.className} ${dot.textContent}${label.textContent}`;
  assert(reads() === "dot glyph tone-muted ○, Status unavailable", `before: ${reads()}`);
  const listed = page.asked("GET /api/console/repos");
  failing = true;
  page.stream().send("check.finished", finished("other", "run-1"));
  page.stream().send("check.finished", finished("demo", "run-2"));
  await settle();
  assert(page.asked("GET /api/console/repos") === listed, "the list was asked before the events settled");
  await page.runTimers();
  assert(page.asked("GET /api/console/repos") === listed + 1, `two events asked the list ${page.asked("GET /api/console/repos") - listed} times`);
  assert(entry.isConnected && page.document.activeElement === entry, `the repaint replaced the entry; focus is on ${describe(page.document.activeElement)}`);
  assert(reads() === "dot glyph tone-error ✗, Failing", `after: ${reads()}`);
}

/** Setup: the checklist, its progress, one section at a time, and the tools checked again. */
async function setupChecks(): Promise<void> {
  const page = await openConsole({ hash: "#/setup", repo: "demo-notes" });
  const setup = fixture("setup-demo-notes");
  assert(page.element(".setup-progress")?.textContent === "2 of 3 done", `the progress reads ${page.element(".setup-progress")?.textContent}`);
  assert(page.element(".side-count")?.textContent === "2 of 3", `the left column reads ${page.element(".side-count")?.textContent}`);
  const rows = page.content().querySelectorAll(".setup-row");
  assert(rows.length === setup.steps.length, `${rows.length} checklist rows`);
  setup.steps.forEach((step: any, index: number) => {
    const row = rows[index];
    const link = page.focusKey(`setup:${step.id}`);
    assert(link, `the ${step.id} row has no link`);
    assert(row.className.split(" ").includes(`state-${step.state}`) && link.textContent === step.label && link.getAttribute("href") === step.route && row.textContent.includes(step.detail), `the ${step.id} row reads ${row.textContent}`);
  });
  const commands = rows.map((row) => row.querySelector("code")?.textContent);
  assert(JSON.stringify(commands) === JSON.stringify([undefined, "cd ~/devel/ci/demo-notes && agentctl skills link --repo . --apply", undefined]), `the checklist's commands are ${JSON.stringify(commands)}`);
  assert(page.focusKey("link-agents")?.getAttribute("href") === "#/setup?section=agents", "the agents row does not offer Link skills");
  assert(!page.content().querySelector(".setup-section"), "a section is open without section=");

  page.document.scrolls.length = 0;
  await page.go("#/setup?section=ci");
  assert(JSON.stringify(page.document.scrolls) === JSON.stringify([{ id: "setup-ci", connected: true, block: "start" }]), `the CI section was not landed on: ${JSON.stringify(page.document.scrolls)}`);
  assert(page.document.activeElement.id === "setup-ci-title", `landing on the CI section left focus on ${describe(page.document.activeElement)}`);
  assert(page.content().querySelector("#setup-ci")?.querySelector("h2")?.textContent === "CI check", "the CI section is not headed");
  page.document.scrolls.length = 0;
  await page.click(page.focusKey("check-tools"));
  assert(page.asked("GET /api/console/setup?repo=demo-notes&fresh=1") === 1, `Check again asked: ${page.requests.map((request) => request.line).filter((line) => line.includes("/setup")).join(", ")}`);
  assert(page.asked("GET /api/console/toolchains") === 0, "Check again probed the table, which is not shown");
  assert(page.document.scrolls.length === 0, "a redraw scrolled back to the section");
  await page.go("#/setup?section=tools");
  await page.click(page.focusKey("check-tools"));
  assert(page.asked("GET /api/console/setup?repo=demo-notes&fresh=1") === 2 && page.asked("GET /api/console/toolchains") === 1, "Check again did not probe the shown table too");

  // Every section opens, headed, with nothing failing to load.
  for (const section of ["tools", "agents", "skills", "harnesses", "ci", "workflows", "operate", "worktrees"]) {
    await page.go(`#/setup?section=${section}`);
    const shown = page.content().querySelector(`#setup-${section}`);
    assert(shown?.querySelector("h2")?.textContent && !shown.textContent.includes("could not load"), `Setup's ${section} section: ${shown?.textContent.slice(0, 200)}`);
  }
}

/**
 * The checklist's commands are run in a terminal: Setup asks for it again when the tab comes
 * back into view and when an address on Setup is followed.
 */
async function setupFreshnessChecks(): Promise<void> {
  const setup = fixture("setup-demo-notes");
  const page = await openConsole({ hash: "#/setup", repo: "demo-notes", answers: { "/api/console/setup": () => setup } });
  const linked = (done: boolean) => {
    setup.steps.find((step: any) => step.id === "agents").state = done ? "done" : "todo";
    setup.done = done ? 3 : 2;
    setup.label = `${setup.done} of 3`;
  };
  const reads = () => {
    const row = page.focusKey("setup:agents")?.closest(".setup-row");
    return [page.element(".setup-progress")?.textContent, page.element(".side-count")?.textContent, row?.className.split(" ").at(-1), row?.querySelector("code") ? "command" : "no command"].join(" | ");
  };
  const asked = () => page.asked("GET /api/console/setup?repo=demo-notes");
  const before = "2 of 3 done | 2 of 3 | state-todo | command";
  const after = "3 of 3 done | 3 of 3 | state-done | no command";
  assert(reads() === before, `Setup opened reading ${reads()}`);

  // The command is run in a terminal while the tab is out of view.
  const link = page.focusKey("setup:agents");
  link!.focus();
  await page.visibility(true);
  linked(true);
  let count = asked();
  await page.visibility(false);
  assert(asked() === count + 1, `coming back into view asked for the checklist ${asked() - count} times`);
  assert(reads() === after, `back in view, Setup reads ${reads()}`);
  assert(page.document.activeElement === page.focusKey("setup:agents"), `the redraw left focus on ${describe(page.document.activeElement)}`);

  // Entered again from Home, and from one of its sections to another.
  await page.go("#/home");
  linked(false);
  count = asked();
  await page.go("#/setup");
  assert(asked() === count + 1 && reads() === before, `entering Setup asked ${asked() - count} times and reads ${reads()}`);
  linked(true);
  count = asked();
  await page.go("#/setup?section=agents");
  assert(asked() === count + 1 && reads() === after, `opening a section asked ${asked() - count} times and reads ${reads()}`);

  // Away from Setup, coming back into view draws no Setup, and the left column is current.
  await page.go("#/home");
  linked(false);
  await page.visibility(true);
  await page.visibility(false);
  assert(!page.element(".setup-progress") && page.element(".side-count")?.textContent === "2 of 3", `on Home, the left column reads ${page.element(".side-count")?.textContent}`);
}

const PALETTE_FOOTER = "Enter to go, do or copy · Esc to close · actions ask before they write";

function paletteLabels(page: ConsoleUnderTest, kind?: string): string[] {
  const items = page.element(".palette-backdrop")?.querySelectorAll("li") ?? [];
  return items.filter((item) => !kind || item.querySelector(".palette-kind")?.textContent === kind).map((item) => item.querySelector(".palette-label")?.textContent ?? "");
}

function paletteItem(page: ConsoleUnderTest, kind: string, label: string): FakeElement | null {
  return page.element(".palette-backdrop")?.querySelectorAll("li").find((item) => item.querySelector(".palette-kind")?.textContent === kind && item.querySelector(".palette-label")?.textContent === label) ?? null;
}

/** The palette reaches every screen and action, and its actions ask as their buttons do. */
async function paletteChecks(): Promise<void> {
  const page = await openConsole({ repo: "demo-notes", hash: "#/home?details=check" });
  const search = page.focusKey("nav:search");
  search!.focus();
  await page.press("k", { metaKey: true });
  assert(page.element(".palette-backdrop"), "⌘K did not open the palette");
  assert(page.element(".palette-backdrop")?.querySelector("footer")?.textContent === PALETTE_FOOTER, `the palette's footer reads ${page.element(".palette-backdrop")?.querySelector("footer")?.textContent}`);
  const kinds = page.element(".palette-backdrop")!.querySelectorAll("li").map((item) => item.querySelector(".palette-kind")?.textContent ?? "");
  const order = ["Go to", "Do", "Copy"];
  assert(order.every((kind) => kinds.includes(kind)) && kinds.every((kind, index) => index === 0 || order.indexOf(kind) >= order.indexOf(kinds[index - 1])), `the palette's groups are out of order: ${[...new Set(kinds)].join(", ")}`);
  const go = paletteLabels(page, "Go to");
  for (const label of ["Home", "Check details", "Notes · spec/notes/index.md", "Problems", "Rules", "Coverage", "Prototype notes", "Edit source", "Side by side", "Review 9 changes", "Setup", "Install the verification tools", "Connect your agents", "Add the CI check", "Skills · 1", "Harnesses & MCP · 0 harnesses · 0 MCP servers", "Workflows · 0 packs", "Operate", "Worktrees", "New app · 0 blueprints", "Repository · demo-broken", "Portable config wizard"]) assert(go.includes(label), `the palette cannot go to ${label}`);
  const actions = paletteLabels(page, "Do");
  for (const label of ["Run check", "New spec", "Sign off", "Edit source", "Try it", "Link skills", "Check tools again", "Create app", "Generate portable config", "Create redacted backup", "Preview backup", "Run doctor", "Run fleet smoke", "Run marketplace audit", "Open activity", "Change theme"]) assert(actions.includes(label), `the palette cannot ${label}`);
  const copies = paletteLabels(page, "Copy");
  for (const label of ["Next step in a terminal", "cd ~/devel/ci/demo-notes && agentctl status", "cd ~/devel/ci/demo-notes && agentctl spec check", "Copy sync prompt", "Claude Code command", "Codex command", "./bin/agentctl doctor --json"]) assert(copies.includes(label), `the palette cannot copy ${label}`);

  await page.press("Escape");
  assert(!page.element(".palette-backdrop") && page.document.activeElement === search, `Esc left the palette, or focus on ${describe(page.document.activeElement)}`);
  await page.press("k", { ctrlKey: true });
  await page.press("k", { ctrlKey: true });
  assert(!page.element(".palette-backdrop"), "Ctrl K did not close the open palette");

  // A Do entry opens the very confirmation its button opens.
  await page.click(page.focusKey("details-run"));
  const asked = page.dialog()?.textContent;
  await page.click(footerButton(page, "Cancel"));
  await page.press("k", { metaKey: true });
  await page.click(paletteItem(page, "Do", "Run check"));
  assert(!page.element(".palette-backdrop") && page.dialog()?.textContent === asked, `the palette's Run check opened ${page.dialog()?.textContent}`);
  await page.press("Escape");
  assert(!page.dialog(), "Esc did not close the confirmation");

  // Typing narrows the list; Enter runs what is selected.
  await page.press("k", { metaKey: true });
  const input = page.element(".palette-backdrop")!.querySelector("input")!;
  input.value = "doctor";
  input.dispatchEvent(new FakeEvent("input"));
  assert(JSON.stringify(paletteLabels(page)) === JSON.stringify(["Run doctor", "./bin/agentctl doctor --json"]), `"doctor" lists ${JSON.stringify(paletteLabels(page))}`);
  input.dispatchEvent(new FakeEvent("keydown", { key: "Enter" }));
  await settle();
  assert(page.location.hash === "#/setup?section=operate" && page.asked("GET /api/check/doctor") === 1, `Run doctor went to ${page.location.hash} and asked ${page.asked("GET /api/check/doctor")} times`);
}

/**
 * Closing the palette gives the keyboard back to where it was, or to what a live redraw put in
 * its place meanwhile, never to the page's body.
 */
async function paletteFocusChecks(): Promise<void> {
  const page = await openConsole({ repo: "demo-notes" });
  const palette = () => page.press("k", { metaKey: true });
  const at = (what: string, expected: FakeElement | null) => assert(expected && page.document.activeElement === expected, `${what}: focus is on ${describe(page.document.activeElement)}`);

  await palette();
  await page.press("Escape");
  at("opened with nothing focused", page.content());

  // The top bar's Activity button, redrawn by a check that starts in a terminal.
  const activity = page.focusKey("activity")!;
  activity.focus();
  await palette();
  page.stream().send("check.started", started("demo-notes", "run-1"));
  await settle();
  assert(!activity.isConnected, "the top bar was not redrawn while the palette was open");
  await page.press("Escape");
  at("Esc after the top bar was redrawn", page.focusKey("activity"));

  // Home's next step, redrawn as the tab came back into view; the palette's own key closes it.
  page.stream().send("check.finished", finished("demo-notes", "run-1"));
  await settle();
  const next = page.focusKey("next")!;
  next.focus();
  await palette();
  await page.visibility(true);
  await page.visibility(false);
  assert(!next.isConnected, "Home was not redrawn while the palette was open");
  await palette();
  at("⌘K after Home was redrawn", page.focusKey("next"));

  // The next step is disabled by the redraw: the page around it takes the keyboard.
  await palette();
  page.stream().send("check.started", started("demo-notes", "run-2"));
  await settle();
  assert(page.focusKey("next")?.disabled, "the running check did not disable the next step");
  await page.press("Escape");
  at("Esc after the next step was disabled", page.content());
}

/**
 * A confirm gives the keyboard back as it closes, to what asked or to what replaced that, so a
 * cancelled or confirmed action never leaves it on the page's body.
 */
async function dialogFocusChecks(): Promise<void> {
  let release: (value: unknown) => void = () => undefined;
  const answer = new Promise((resolveAnswer) => {
    release = resolveAnswer;
  });
  const page = await openConsole({ repo: "demo-notes", hash: "#/home?details=check", answers: { "/api/action/spec-check": () => answer } });
  const at = (what: string, expected: FakeElement | null) => assert(expected && page.document.activeElement === expected, `${what}: focus is on ${describe(page.document.activeElement)}`);
  const run = () => page.focusKey("details-run")!;
  const ask = async () => {
    run().focus();
    await page.click(run());
    assert(dialogTitle(page) === "Run the check?", `Run check asked ${dialogTitle(page)}`);
  };

  await ask();
  await page.click(footerButton(page, "Cancel"));
  at("after Cancel", run());
  await ask();
  await page.press("Escape");
  at("after Esc", run());

  await ask();
  const before = run();
  await page.visibility(true);
  await page.visibility(false);
  assert(!before.isConnected, "Home was not redrawn while the confirm was open");
  await page.click(footerButton(page, "Cancel"));
  at("after a redraw", run());

  const search = page.focusKey("nav:search")!;
  search.focus();
  await page.press("k", { metaKey: true });
  await page.click(paletteItem(page, "Do", "Run check"));
  await page.click(footerButton(page, "Cancel"));
  at("asked from the palette", page.focusKey("nav:search"));

  // Confirmed: the check runs, and the keyboard stays on the page while its button waits.
  await ask();
  await page.click(footerButton(page, "Run check"));
  assert(page.document.activeElement !== page.document.body, "a confirmed check left focus on the page's body");
  release({ kind: "spec-check", status: "ok", repo: "demo-notes", duration_ms: 12, stages: [], next: { action: "Sign off the changes" } });
  await settle();
  assert(page.document.activeElement !== page.document.body, "the finished check left focus on the page's body");

  // A confirm that a link opened with the page starts on Cancel, and closes onto the page.
  const linked = await openConsole({ repo: "demo-notes", hash: "#/home?do=run-check" });
  assert(linked.document.activeElement === footerButton(linked, "Cancel"), `a link's confirm has focus on ${describe(linked.document.activeElement)}`);
  await linked.click(footerButton(linked, "Cancel"));
  assert(linked.document.activeElement === linked.content(), `closing a link's confirm left focus on ${describe(linked.document.activeElement)}`);
}

/**
 * The prototype notes share Coverage's address, so the palette lands on them itself: when it
 * goes there, and again on the page already open, which it does not draw anew.
 */
async function paletteNotesChecks(): Promise<void> {
  const prototypes = { status: "ok", repo: "demo-notes", folder: true, prototypes: [{ name: "home", file: "prototype/home.html", bytes: 2048, modified: AT, title: "Home" }], skipped: 0, notes: [], base: "b1" };
  const page = await openConsole({ repo: "demo-notes", answers: { "/api/console/specs": oneSpec("demo-notes"), "/api/console/prototypes": prototypes } });
  const choose = async (label: string) => {
    await page.press("k", { metaKey: true });
    page.document.scrolls.length = 0;
    await page.click(paletteItem(page, "Go to", label));
  };
  const landed = () => JSON.stringify(page.document.scrolls);
  const onNotes = JSON.stringify([{ id: "coverage-notes", connected: true, block: "start" }]);

  await choose("Coverage");
  const coverage = page.location.hash;
  assert(coverage.includes("tab=coverage") && landed() === "[]", `Coverage went to ${coverage} and landed ${landed()}`);

  await page.go("#/home");
  await choose("Prototype notes");
  assert(page.location.hash === coverage && landed() === onNotes, `from Home: ${page.location.hash} landed ${landed()}`);
  assert(page.document.activeElement.id === "notes-title", `from Home, focus is on ${describe(page.document.activeElement)}`);

  // Already there, also with a prototype named: the notes are scrolled to and the frame stays.
  for (const address of [coverage, `${coverage}&proto=home`]) {
    await page.go(address);
    const frame = page.content().querySelector("iframe");
    (page.focusKey("nav:search") as FakeElement).focus();
    await choose("Prototype notes");
    assert(page.location.hash === address && landed() === onNotes, `on ${address}: ${page.location.hash} landed ${landed()}`);
    assert(frame?.isConnected, `on ${address} the prototype was drawn anew`);
    assert(page.document.activeElement.id === "notes-title", `on ${address}, focus is on ${describe(page.document.activeElement)}`);
  }

  // From another tab of the spec, and then Coverage again, which asks for no landing.
  await page.go(coverage.replace("tab=coverage", "tab=rules"));
  await choose("Prototype notes");
  assert(page.location.hash === coverage && landed() === onNotes, `from Rules: ${page.location.hash} landed ${landed()}`);
  await page.go("#/home");
  await choose("Coverage");
  assert(landed() === "[]", `a later Coverage landed ${landed()}`);
}

/** The palette's Replay runs again on the address already open, as the rule's Replay link does. */
async function paletteReplayChecks(): Promise<void> {
  const page = await openConsole({ repo: "demo-broken", answers: { "/api/console/specs": oneSpec("demo-broken") } });
  const broken = fixture("status-demo-broken").problems.find((problem: any) => problem.kind === "rule" && problem.seed);
  const replays = () => page.requests.filter((request) => request.line.startsWith("GET /api/console/replay?")).length;
  await page.go(broken.route);
  assert(replays() === 1, `following the replay address asked ${replays()} times`);
  await page.press("k", { metaKey: true });
  await page.click(paletteItem(page, "Do", "Replay"));
  assert(address(page.location.hash) === address(broken.route) && replays() === 2, `the palette's Replay asked ${replays()} times at ${page.location.hash}`);
}

/**
 * A live event redraws what draws the status (Home, the workflow phases, the Problems tab),
 * never an editor, the review or the prototype frame. Coming back into view asks again.
 */
async function liveScopeChecks(): Promise<void> {
  const prototypes = { status: "ok", repo: "demo-notes", folder: true, prototypes: [{ name: "home", file: "prototype/home.html", bytes: 2048, modified: AT, title: "Home" }], skipped: 0, notes: [], base: "b1" };
  const page = await openConsole({ repo: "demo-notes", answers: { "/api/console/specs": oneSpec("demo-notes"), "/api/console/prototypes": prototypes } });
  let run = 0;
  const redrawn = async (hash: string, expected: boolean, selector = ".view") => {
    await page.go(hash);
    const shown = page.content().querySelector(selector);
    assert(shown, `${hash} shows no ${selector}: ${page.content().textContent.slice(0, 200)}`);
    const asked = page.asked("GET /api/console/status?repo=demo-notes");
    run += 1;
    page.stream().send("check.finished", finished("demo-notes", `live-${run}`));
    await settle();
    assert(page.asked("GET /api/console/status?repo=demo-notes") > asked, `${hash}: the status was not asked again`);
    assert(shown.isConnected !== expected, `${hash}: a finished check ${expected ? "did not redraw" : "redrew"} the ${selector}`);
  };
  await redrawn("#/home", true);
  await redrawn("#/setup?section=workflows", true);
  await redrawn("#/spec?tab=problems", true);
  await redrawn("#/spec?tab=coverage", false, "iframe");
  await redrawn("#/spec?tab=rules", false);
  await redrawn("#/spec?view=review", false);
  await redrawn("#/setup?section=tools", false);

  await page.go("#/home");
  const view = page.content().querySelector(".view");
  const asked = page.asked("GET /api/console/status?repo=demo-notes");
  await page.visibility(true);
  assert(view?.isConnected && page.asked("GET /api/console/status?repo=demo-notes") === asked, "going out of view redrew or asked");
  await page.visibility(false);
  assert(page.asked("GET /api/console/status?repo=demo-notes") === asked + 1 && !view?.isConnected, "coming back into view did not ask again and redraw Home");
}

/** A check that finds a problem answers 503 with its findings, which its card shows. */
async function operateCheckChecks(): Promise<void> {
  const findings = { kind: "fleet", status: "error", exit_code: 1, data: { summary: { ok: 1, warn: 0, error: 2 } } };
  const page = await openConsole({ hash: "#/setup?section=operate", answers: { "/api/check/fleet": new Refused(503, findings) } });
  await page.click(page.focusKey("run:fleet"));
  const card = page.document.querySelectorAll(".op-card").find((item) => item.querySelector('[data-focus="run:fleet"]'));
  assert(card?.textContent.includes("1 ok · 0 warn · 2 error"), `the fleet card does not show the findings: ${card?.textContent}`);
}

/** Preview backup lists each file of the plan and whether a backup would copy or skip it, with a count. */
async function operatePlanChecks(): Promise<void> {
  const plan = { kind: "backup-plan", status: "ok", data: { output: "local/backups/20261204000000", sources: [{ path: "hermes/config.yaml", status: "copy" }, { path: "openclaw/openclaw.json", status: "skip" }, { path: "claude/settings.json", status: "copy" }] } };
  const page = await openConsole({ hash: "#/setup?section=operate", answers: { "/api/check/backup-plan": plan } });
  await page.click(page.focusKey("run:backup-plan"));
  const card = page.document.querySelectorAll(".op-card").find((item) => item.querySelector('[data-focus="run:backup-plan"]'));
  assert(card, "there is no Preview backup card");
  assert(card.textContent.includes("3 files in the plan: 2 to copy, 1 skipped"), `the backup plan card does not count its files: ${card.textContent}`);
  const files = (card.querySelector(".plan-files")?.querySelectorAll("li") ?? []).map((item) => [item.querySelector(".pill")?.textContent, item.querySelector("code")?.textContent]);
  assert(JSON.stringify(files) === JSON.stringify([["copy", "hermes/config.yaml"], ["skip", "openclaw/openclaw.json"], ["copy", "claude/settings.json"]]), `the backup plan card lists ${JSON.stringify(files)}`);
}

/**
 * proto= lands at the top of the prototype notes. Saving the notes asks the status and the dots
 * again and repaints the counts, but does not draw the Spec screen again: the prototype in its
 * frame keeps its state.
 */
async function notesSaveChecks(): Promise<void> {
  const note = { id: "n1", prototype: "home", selector: "h1", text: "Notes", x: 0.5, y: 0.5, comment: "Make the heading larger", status: "open", created_at: AT };
  const prototypes = { status: "ok", repo: "demo-notes", folder: true, prototypes: [{ name: "home", file: "prototype/home.html", bytes: 2048, modified: AT, title: "Home" }], skipped: 0, notes: [note], base: "b1" };
  const status = fixture("status-demo-notes");
  status.counts.notes = { ...status.counts.notes, open: 1, done: 0 };
  const page = await openConsole({
    repo: "demo-notes",
    hash: "#/spec?tab=coverage&proto=home",
    answers: {
      "/api/console/specs": oneSpec("demo-notes"),
      "/api/console/prototypes": prototypes,
      "/api/console/status": () => status,
      "/api/action/prototype-notes": () => {
        status.counts.notes = { ...status.counts.notes, open: 0, done: 1 };
        return { kind: "prototype-notes", status: "ok", base: "b2", count: 1, message: "Saved 1 note" };
      },
    },
  });
  // The notes section is taller than the window, so proto= lands at its top.
  const landed = JSON.stringify(page.document.scrolls);
  assert(landed === JSON.stringify([{ id: "coverage-notes", connected: true, block: "start" }]), `proto= did not land at the top of the prototype notes: ${landed}`);
  const counts = () => page.content().querySelector("[data-notes-count]")?.textContent;
  const frame = page.content().querySelector("iframe");
  assert(frame && counts() === "1 open · 0 done", `Coverage did not show the prototype and its note: ${counts()}`);
  await page.click(button(page.content().querySelector('li[data-note="n1"]'), "Mark done"));
  const footer = () => page.content().querySelector(".proto-save");
  const saveNotes = button(footer(), "Save notes")!;
  saveNotes.focus();
  await page.click(saveNotes);
  assert(dialogTitle(page) === "Save the notes?", `saving the notes asked ${dialogTitle(page)}`);
  const dots = page.asked("GET /api/console/repos");
  await page.click(footerButton(page, "Save notes"));
  await page.runTimers();
  assert(page.asked("POST /api/action/prototype-notes") === 1, "the confirmed save wrote nothing");
  assert(frame.isConnected && page.content().querySelector("iframe") === frame, "saving the notes drew the screen again, which reloads the prototype");
  assert(counts() === "0 open · 1 done", `the note counts did not repaint after saving: ${counts()}`);
  assert(page.asked("GET /api/console/repos") === dots + 1, "saving the notes did not ask for the dots again");
  assert(page.document.scrolls.length === 1, `saving the notes scrolled again: ${JSON.stringify(page.document.scrolls)}`);
  assert(page.document.activeElement === footer(), `saved, with Save notes disabled, focus is on ${describe(page.document.activeElement)}`);
  await page.click(button(page.content().querySelector('li[data-note="n1"]'), "Reopen"));
  const discard = button(footer(), "Discard")!;
  discard.focus();
  await page.click(discard);
  await page.click(footerButton(page, "Discard"));
  assert(page.document.activeElement === footer(), `after discarding, focus is on ${describe(page.document.activeElement)}`);
}

/**
 * Review without spec= opens at the first spec with changes waiting, so the crumbs, the left
 * column and the palette name that spec, not the first one in the list.
 */
async function reviewSpecChecks(): Promise<void> {
  const second = "spec/tags/index.md";
  const status = fixture("status-demo-notes");
  const [first] = status.specs;
  status.specs = [{ ...first, waiting: 0 }, { ...first, file: second, module: "tags", title: "Tags", waiting: 1 }];
  const payload: any = oneSpec("demo-notes");
  payload.specs.push({ ...payload.specs[0], file: second, moduleName: "tags", title: "Tags" });
  payload.review = { lockPresent: false, findings: [{ kind: "new", specFile: second, key: "Story: Tag a note", detail: "a story with no sign-off" }] };
  const page = await openConsole({ repo: "demo-notes", answers: { "/api/console/status": () => status, "/api/console/specs": payload } });
  await page.go("#/spec?view=review");
  assert(page.element(".crumb-screen")?.textContent === "Tags", `Review without spec= crumbs ${page.element(".crumb-screen")?.textContent}, not the spec with changes waiting`);
  const marked = page.document.querySelectorAll("a[data-spec]").filter((link) => link.getAttribute("aria-current") === "page").map((link) => link.getAttribute("data-spec"));
  assert(JSON.stringify(marked) === JSON.stringify([second]), `the left column marks ${JSON.stringify(marked)}, not the spec Review opened`);
  await page.press("k", { metaKey: true });
  assert(paletteItem(page, "Do", "Edit source")?.querySelector("small")?.textContent === "Tags", `the palette's Edit source names ${paletteItem(page, "Do", "Edit source")?.querySelector("small")?.textContent}, not the spec on screen`);
  await page.press("k", { metaKey: true });
  // With only changes outside the specs, Review covers the repository and names no spec.
  payload.review = { lockPresent: false, findings: [{ kind: "new", key: "src/tags.ts", detail: "a contract with no sign-off" }] };
  status.specs = [{ ...first, waiting: 0 }, { ...status.specs[1], waiting: 0 }];
  page.stream().send("check.finished", finished("demo-notes", "run-1"));
  await settle();
  await page.go("#/home");
  await page.go("#/spec?view=review");
  assert(page.element(".crumb-screen")?.textContent === "Spec" && !page.document.querySelectorAll("a[data-spec]").some((link) => link.getAttribute("aria-current") === "page"), `Review of the repository's own changes names ${page.element(".crumb-screen")?.textContent} and marks a spec`);
}

/**
 * A repository the console cannot write into, as the Hub image's own copy of this store: no
 * control writes a spec, signs off or links there, and each place says why. A link that keeps
 * paths as they are is never announced as simply done.
 */
async function readOnlyConsoleChecks(): Promise<void> {
  const reason = "This copy of the store is read-only, so nothing in it can be written or signed off here. Pick another repository, or start one with New app.";
  const writable = fixture("status-self");
  const readOnly = { ...writable, read_only: reason, steps: [writable.steps[0], writable.steps[1], { ...writable.steps[2], state: "todo", detail: "1 change waiting · read-only here" }] };
  const payload: any = specsPayload("self");
  payload.review = { lockPresent: false, findings: [{ kind: "new", key: "src/path-containment.ts", detail: "a contract with no sign-off" }] };
  const answers = (held: boolean): Answers => ({ "/api/console/status": held ? readOnly : writable, "/api/console/specs": payload, "/api/console/link-plan": held ? { ...(linkPlan("create") as object), read_only: reason } : linkPlan("create") });

  // The control: a writable repository is offered each of these.
  const offered = await openConsole({ answers: answers(false) });
  assert(offered.focusKey("home-new-spec") && offered.focusKey("new-spec"), "a writable repository is offered no new spec, so the checks below prove nothing");
  await offered.press("k", { metaKey: true });
  const review = (page: ConsoleUnderTest) => paletteItem(page, "Go to", "Review 1 change")?.querySelector("small")?.textContent;
  assert(["New spec", "Sign off", "Link skills"].every((label) => paletteLabels(offered, "Do").includes(label)) && review(offered) === "Read each change, then sign off", `a writable repository's palette offers ${paletteLabels(offered, "Do").join(", ")}, and Review says ${review(offered)}`);
  await offered.press("k", { metaKey: true });
  await offered.go("#/spec?view=review");
  assert(offered.focusKey("sign-off") && !offered.focusKey("sign-off")!.disabled, "a writable repository cannot sign off");
  await offered.go("#/setup?section=agents");
  assert(offered.focusKey("link-skills") && !offered.focusKey("link-skills")!.disabled, "a writable repository cannot link");
  assert(offered.focusKey("link-agents"), "a writable repository's checklist offers no skill link");

  const page = await openConsole({ answers: answers(true) });
  const content = () => page.content().textContent;
  assert(page.content().querySelectorAll(".check-notice").some((notice) => notice.textContent === reason), `Home of a read-only repository does not say why: ${content().slice(0, 300)}`);
  assert(!page.focusKey("home-new-spec") && !page.focusKey("new-spec"), "a read-only repository is still offered a new spec");
  await page.press("k", { metaKey: true });
  const actions = paletteLabels(page, "Do");
  assert(actions.includes("Run check") && ["New spec", "Sign off", "Link skills"].every((label) => !actions.includes(label)) && review(page) === "Read each change", `a read-only repository's palette offers ${actions.join(", ")}, and Review says ${review(page)}`);
  await page.press("k", { metaKey: true });
  await page.go("#/home?do=new-spec");
  assert(!page.dialog() && page.document.getElementById("toasts")?.textContent.includes(reason), `do=new-spec on a read-only repository opened ${dialogTitle(page)}`);
  await page.go("#/spec?view=review&do=signoff");
  await page.runTimers();
  assert(page.focusKey("sign-off")?.disabled && !page.dialog() && content().includes(reason), `Review of a read-only repository offers ${describe(page.focusKey("sign-off"))}: ${content().slice(0, 300)}`);
  await page.go("#/spec?tab=rules");
  assert(content().includes("No literate specs yet") && content().includes(reason) && !page.content().querySelector('[data-focus="new-spec"]'), `the Rules tab of a read-only repository reads ${content().slice(0, 300)}`);
  await page.go("#/setup?section=agents&do=link");
  assert(page.focusKey("link-skills")?.disabled && !page.dialog() && page.content().querySelector("#setup-agents")?.textContent.includes(reason), `the agents section of a read-only repository offers ${describe(page.focusKey("link-skills"))}`);
  assert(page.focusKey("setup:agents") && !page.focusKey("link-agents"), `the checklist of a read-only repository offers ${describe(page.focusKey("link-agents"))}`);
  assert(page.requests.every((request) => !request.line.startsWith("POST ")), `a read-only repository was written: ${page.requests.map((request) => request.line).join(", ")}`);

  // A link that kept a path as it is says so, and not that the skills were linked.
  const keptLink = { kind: "skills-link", status: "warn", applied: true, agents: ["claude", "codex"], skills: ["spec-first"], ops: [{ kind: "link", path: ".claude/skills/spec-first", status: "kept", detail: "your own folder stays" }] };
  const linking = await openConsole({ hash: "#/setup?section=agents", repo: "demo-notes", answers: { "/api/console/link-plan": linkPlan("create"), "/api/action/skills-link": keptLink } });
  await linking.click(linking.focusKey("link-skills"));
  assert(linking.dialog()?.textContent.includes("The links are recorded in .agent-configs/managed.local.json, the rest in .agent-configs/managed.json."), `the question does not say where the links are recorded: ${linking.dialog()?.textContent}`);
  await linking.click(footerButton(linking, "Link skills"));
  const toasts = linking.document.querySelectorAll(".toast");
  assert(linking.asked("POST /api/action/skills-link") === 1 && toasts.some((toast) => toast.textContent === "Nothing new was linked: 1 path kept as it is" && toast.className.includes("tone-warn")) && !toasts.some((toast) => toast.textContent === "Skills linked"), `a link that kept every path announces ${toasts.map((toast) => `${toast.textContent} (${toast.className})`).join("; ")}`);
}

/**
 * A newer status repaints the Spec screen in place. A control it removes or hides hands the
 * keyboard to the part of the screen around it, never to the page.
 */
async function specRepaintFocusChecks(): Promise<void> {
  const key = "Story: Keep notes on this machine / The notebook never holds more than its limit";
  let status = fixture("status-demo-broken");
  let down = false;
  const page = await openConsole({ repo: "demo-broken", answers: { "/api/console/specs": oneSpec("demo-broken"), "/api/console/status": () => (down ? new Refused(500, { status: "error", message: "The status could not be read." }) : status) } });
  let run = 0;
  /** A check ends elsewhere, and the status it leaves behind repaints the screen. */
  const heard = async (change: () => void) => {
    change();
    run += 1;
    page.stream().send("check.finished", finished("demo-broken", `repaint-${run}`));
    await settle();
  };
  const focus = (element: FakeElement | null | undefined, what: string) => {
    assert(element, `there is no ${what}`);
    element.focus();
    assert(page.document.activeElement === element, `${what} did not take focus`);
  };
  const moved = (to: FakeElement | null, what: string) => assert(to && page.document.activeElement === to, `${what}: focus went to ${describe(page.document.activeElement)}`);
  const rule = () => status.specs[0].rule_status.find((item: any) => item.key === key);
  const card = () => page.document.getElementById(`rule-${encodeURIComponent(key)}`);

  for (const hash of ["#/spec?tab=rules", "#/spec?view=split"]) {
    await heard(() => (status = fixture("status-demo-broken")));
    await page.go(hash);
    focus(page.focusKey(`replay:${key}`), `${hash}: Replay`);
    await heard(() => Object.assign(rule(), { outcome: "holds", why: "", seed: undefined }));
    moved(card(), `${hash}: once the rule held, with its Replay gone`);
  }

  await heard(() => (status = fixture("status-demo-broken")));
  await page.go("#/spec?tab=rules");
  focus(page.focusKey("review"), "Review 9 changes");
  await heard(() => {
    status.counts.signoff.waiting = 0;
    status.specs[0].waiting = 0;
  });
  assert(page.focusKey("review")?.hidden, "Review is offered with nothing waiting");
  moved(page.element(".spec-head"), "once nothing waited, with Review hidden");

  await heard(() => {
    status = fixture("status-demo-broken");
    rule().cited_by = [];
  });
  await page.go("#/spec?tab=coverage");
  focus(page.element(".cite")?.querySelector("button"), "the citation's Copy");
  await heard(() => (rule().cited_by = ["test/notes.test.ts"]));
  moved(page.element(".coverage-stories"), "once a test cited the rule, with the citation gone");

  await heard(() => (down = true));
  await page.go("#/spec?tab=rules");
  focus(page.focusKey("load-again"), "Try again");
  await heard(() => (down = false));
  assert(!page.element(".load-failure"), "the status loaded, and the failure notice stayed");
  moved(page.element(".spec-screen"), "once the status loaded, with Try again gone");
}

/**
 * A followed address takes the keyboard where it scrolls: a Setup section's heading, Try it, a
 * rule's card, a change waiting for sign-off, the prototype notes. Picks on the screen, tab
 * switches and an open palette leave it where it is.
 */
async function landingFocusChecks(): Promise<void> {
  const at = (page: ConsoleUnderTest, what: string, expected: FakeElement | null | undefined) => assert(expected && page.document.activeElement === expected, `${what}: focus is on ${describe(page.document.activeElement)}`);

  const setup = await openConsole({ hash: "#/setup", repo: "demo-notes" });
  for (const [key, heading] of [["show-tools", "setup-tools-title"], ["link-agents", "setup-agents-title"]]) {
    await setup.go("#/setup");
    const link = setup.focusKey(key);
    assert(link, `the checklist has no ${key} link`);
    link.focus();
    await setup.go(link.getAttribute("href") ?? "");
    at(setup, `the checklist's ${link.textContent}`, setup.document.getElementById(heading));
  }
  await setup.go("#/home");
  await setup.press("k", { metaKey: true });
  const typing = setup.document.activeElement;
  await setup.go("#/setup?section=ci");
  at(setup, "a landing under the open palette", typing);

  const key = "Story: Keep notes on this machine / The notebook never holds more than its limit";
  const payload: any = oneSpec("demo-broken");
  payload.specs[0].graph.invariants = [{ name: "alwaysBounded", ruleKey: key }];
  payload.review = { lockPresent: false, findings: [{ kind: "new", specFile: "spec/notes/index.md", key, detail: "spec/notes/index.md: a rule with no sign-off" }] };
  const prototypes = { status: "ok", repo: "demo-broken", folder: true, prototypes: ["home", "settings"].map((name) => ({ name, file: `prototype/${name}.html`, bytes: 10, modified: AT, title: name })), skipped: 0, notes: [], base: "b1" };
  const page = await openConsole({ repo: "demo-broken", answers: { "/api/console/specs": payload, "/api/console/prototypes": prototypes } });
  const go = async (hash: string) => {
    await page.go(hash);
    await page.runTimers();
  };
  /** Follow a link of one address with the keyboard on it. */
  const follow = async (from: string, focus: string) => {
    await go(from);
    const link = page.focusKey(focus);
    assert(link, `${from} has no ${focus}`);
    link.focus();
    await go(link.getAttribute("href") ?? "");
  };
  const broken = fixture("status-demo-broken").problems.find((problem: any) => problem.kind === "rule" && problem.seed);
  const card = () => page.document.getElementById(`rule-${encodeURIComponent(key)}`);
  const trying = () => page.document.getElementById("try-title");

  await follow("#/spec?tab=problems", `replay:${broken.id}`);
  at(page, "Replay on Problems", trying());
  await follow("#/spec?tab=rules", `replay:${key}`);
  at(page, "Replay on the rule's card", trying());
  await follow("#/spec?tab=rules", `try:${key}`);
  at(page, "Try it on the rule's card", trying());
  await follow("#/spec?tab=problems", `open:${broken.id}`);
  at(page, "Open rule", card());
  await follow("#/spec?tab=problems", `waiting:spec/notes/index.md#${key}`);
  at(page, "a change waiting for sign-off", page.element(".finding.highlight"));

  await go("#/spec?tab=rules&try=1");
  const pick = page.focusKey("invariant:alwaysBounded");
  assert(pick, "Try it lists no invariant");
  pick.focus();
  page.document.scrolls.length = 0;
  await page.click(pick);
  await page.runTimers();
  assert(page.document.scrolls.some((call) => call.id === card()?.id), `the pick did not bring its rule into view: ${JSON.stringify(page.document.scrolls)}`);
  at(page, "a pick in Try it", page.focusKey("invariant:alwaysBounded"));
  await follow("#/spec?tab=rules", "tab:coverage");
  at(page, "a switch of tabs", page.focusKey("tab:coverage"));

  await go("#/spec?tab=coverage&proto=home");
  at(page, "a link to the prototype notes", page.document.getElementById("notes-title"));
  const chip = page.content().querySelectorAll("a.chip").find((link) => link.textContent === "settings");
  assert(chip, "the prototypes have no picker");
  chip.focus();
  await go(chip.getAttribute("href") ?? "");
  at(page, "a pick of another prototype", page.content().querySelectorAll("a.chip").find((link) => link.textContent === "settings"));
}

/** Before a repository's specs arrive, the Spec screen says it is loading, not the last screen. */
async function specLoadingChecks(): Promise<void> {
  let release: (value: unknown) => void = () => undefined;
  const held = new Promise((resolveAnswer) => {
    release = resolveAnswer;
  });
  const page = await openConsole({ answers: { "/api/console/specs": (query: URLSearchParams) => (query.get("repo") === "demo-notes" ? held : specsPayload(query.get("repo") ?? "")) } });
  await page.go("#/spec?repo=demo-notes");
  const screen = () => page.content().querySelector(".spec-screen");
  assert(screen()?.querySelector(".loading")?.textContent === "Loading…", `the Spec screen does not say it is loading: ${page.content().textContent.slice(0, 200)}`);
  release(oneSpec("demo-notes"));
  await settle();
  assert(screen()?.querySelector("h1")?.textContent === "Notes" && !page.content().querySelector(".loading"), `the Spec screen did not draw once the specs arrived: ${page.content().textContent.slice(0, 200)}`);
}

export async function consoleShellChecks(): Promise<void> {
  await chromeFocusChecks();
  await runningFocusChecks();
  await viewFocusChecks();
  await phaseScrollChecks();
  await worktreeCommandChecks();
  await redirectChecks();
  await linkSafetyChecks();
  await homeStateChecks();
  await checkDetailsChecks();
  await runCheckChecks();
  await failedRunToastChecks();
  await sidebarChecks();
  await dotRepaintChecks();
  await setupChecks();
  await setupFreshnessChecks();
  await paletteChecks();
  await paletteNotesChecks();
  await paletteFocusChecks();
  await dialogFocusChecks();
  await paletteReplayChecks();
  await operateCheckChecks();
  await operatePlanChecks();
  await liveScopeChecks();
  await notesSaveChecks();
  await reviewSpecChecks();
  await readOnlyConsoleChecks();
  await specRepaintFocusChecks();
  await landingFocusChecks();
  await specLoadingChecks();
}
