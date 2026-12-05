// The Spec screen as the page runs it. The console's sources are bundled with esbuild, as
// `npm run build` bundles them, and loaded into a small stand-in for the browser: a document
// that builds, mounts and focuses elements, a window that carries frame messages, and a fetch
// that answers from each check's own payloads. They cover what only shows in the page: a note
// being edited keeps its text through redraws, a drawing that a repository switch replaced acts
// on nothing, and the source editor treats a CRLF spec as the text it is. The spec save that
// keeps a file's line endings runs against a scratch workspace. The screen's tabs, Problems,
// Rules, replay, in-place repaints and sign-off draw from the shared status fixtures
// (src/fixtures/status/), as the console's server answers them.

import "./run-state.test.ts";
import { build, buildSync } from "esbuild";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { saveSpec, specSource, specTextHash } from "./console-api.ts";
import { ROOT } from "./core.ts";
import { COMMENT_MESSAGE, type PrototypeNote } from "./prototype-notes.ts";
import { NOTES_SPEC } from "./spec-rule-edit.test.ts";
import type { ReplayPayload, RepoStatus, RuleOutcome, SpecStatus } from "./status-contract.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// ── a stand-in DOM: enough of it for the Spec screen ───────────────────────────────────────

type Listener = (event: FakeEvent) => void;

class FakeEvent {
  readonly type: string;
  target: FakeNode | null = null;
  currentTarget: FakeNode | null = null;
  defaultPrevented = false;
  stopped = false;
  stoppedHere = false;
  detail = 0;
  key = "";
  metaKey = false;
  ctrlKey = false;
  constructor(type: string, detail = 0) {
    this.type = type;
    this.detail = detail;
  }
  preventDefault(): void {
    this.defaultPrevented = true;
  }
  stopPropagation(): void {
    this.stopped = true;
  }
  stopImmediatePropagation(): void {
    this.stopped = true;
    this.stoppedHere = true;
  }
}

class FakeNode {
  parentNode: FakeNode | null = null;
  readonly childNodes: FakeNode[] = [];
  readonly #listeners = new Map<string, Array<{ listener: Listener; capture: boolean }>>();

  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get isConnected(): boolean {
    let node: FakeNode = this;
    while (node.parentNode) node = node.parentNode;
    return node instanceof FakeDocument;
  }
  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(value: string) {
    this.replaceChildren(...(value === "" ? [] : [new FakeText(value)]));
  }
  appendChild<T extends FakeNode>(child: T): T {
    child.remove();
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  remove(): void {
    const parent = this.parentNode;
    if (!parent) return;
    parent.childNodes.splice(parent.childNodes.indexOf(this), 1);
    this.parentNode = null;
  }
  replaceChildren(...nodes: Array<FakeNode | string>): void {
    for (const child of [...this.childNodes]) child.remove();
    for (const node of nodes) this.appendChild(typeof node === "string" ? new FakeText(node) : node);
  }
  contains(node: FakeNode | null): boolean {
    for (let at = node; at; at = at.parentNode) if (at === this) return true;
    return false;
  }
  addEventListener(type: string, listener: Listener, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === "boolean" ? options : options?.capture === true;
    const list = this.#listeners.get(type) ?? [];
    list.push({ listener, capture });
    this.#listeners.set(type, list);
  }
  removeEventListener(type: string, listener: Listener): void {
    this.#listeners.set(type, (this.#listeners.get(type) ?? []).filter((item) => item.listener !== listener));
  }
  /** Capture from the root down, the target itself, then bubble back up. */
  dispatchEvent(event: FakeEvent): boolean {
    event.target = this;
    const path: FakeNode[] = [];
    for (let at: FakeNode | null = this; at; at = at.parentNode) path.push(at);
    const phases: Array<[FakeNode, boolean | null]> = [
      ...path.slice(1).reverse().map((node): [FakeNode, boolean | null] => [node, true]),
      [this, null],
      ...path.slice(1).map((node): [FakeNode, boolean | null] => [node, false]),
    ];
    for (const [node, capture] of phases) {
      if (event.stopped) break;
      event.currentTarget = node;
      for (const item of [...(node.#listeners.get(event.type) ?? [])]) {
        if (capture !== null && item.capture !== capture) continue;
        item.listener(event);
        if (event.stoppedHere) break;
      }
    }
    return !event.defaultPrevented;
  }
}

class FakeText extends FakeNode {
  data: string;
  constructor(data: string) {
    super();
    this.data = data;
  }
  get textContent(): string {
    return this.data;
  }
  set textContent(value: string) {
    this.data = value;
  }
}

type Compound = { tag?: string; id?: string; classes: string[]; attributes: Array<[string, string | undefined]> };

/** Split at a separator outside brackets and quotes. */
function splitOutside(text: string, separator: RegExp): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let current = "";
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = "";
      current += char;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === "[") depth += 1;
    else if (char === "]") depth -= 1;
    if (depth === 0 && !quote && separator.test(char)) {
      if (current) parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current) parts.push(current);
  return parts;
}

/** A compound selector: a tag, `#id`, `.class`, `[attr]` and `[attr="value"]`. */
function parseCompound(text: string): Compound {
  const compound: Compound = { classes: [], attributes: [] };
  const pattern = /([A-Za-z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:=(?:"((?:[^"\\]|\\.)*)"|([\w-]+)))?\]/uy;
  while (pattern.lastIndex < text.length) {
    const at = pattern.lastIndex;
    const match = pattern.exec(text);
    if (!match) throw new Error(`the stand-in DOM cannot read the selector "${text}" at ${at}`);
    if (match[1] !== undefined) compound.tag = match[1].toUpperCase();
    else if (match[2] !== undefined) compound.id = match[2];
    else if (match[3] !== undefined) compound.classes.push(match[3]);
    else compound.attributes.push([match[4].toLowerCase(), match[5] !== undefined ? match[5].replace(/\\(.)/gu, "$1") : match[6]]);
  }
  return compound;
}

function matchesCompound(element: FakeElement, compound: Compound): boolean {
  if (compound.tag !== undefined && element.tagName !== compound.tag) return false;
  if (compound.id !== undefined && element.getAttribute("id") !== compound.id) return false;
  if (compound.classes.some((name) => !element.classList.contains(name))) return false;
  return compound.attributes.every(([name, value]) => {
    const actual = element.getAttribute(name);
    return actual !== null && (value === undefined || actual === value);
  });
}

/** Selector lists of descendant chains, which is all the console asks for. */
function matchesSelector(element: FakeElement, selector: string): boolean {
  return splitOutside(selector, /,/u).some((alternative) => {
    const chain = splitOutside(alternative.trim(), /\s/u).map(parseCompound);
    if (!matchesCompound(element, chain[chain.length - 1])) return false;
    let index = chain.length - 2;
    for (let at = element.parentElement; at && index >= 0; at = at.parentElement) if (matchesCompound(at, chain[index])) index -= 1;
    return index < 0;
  });
}

function descendants(node: FakeNode): FakeElement[] {
  const found: FakeElement[] = [];
  const walk = (at: FakeNode): void => {
    for (const child of at.childNodes) {
      if (!(child instanceof FakeElement)) continue;
      found.push(child);
      walk(child);
    }
  };
  walk(node);
  return found;
}

const kebab = (name: string): string => name.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);

class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly ownerDocument: FakeDocument;
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string | undefined>;
  readonly classList: { contains(name: string): boolean; add(...names: string[]): void; remove(...names: string[]): void; toggle(name: string, force?: boolean): boolean };

  constructor(document: FakeDocument, tag: string) {
    super();
    this.ownerDocument = document;
    this.tagName = tag.toUpperCase();
    const element = this;
    this.dataset = new Proxy({} as Record<string, string | undefined>, {
      get: (_target, key) => (typeof key === "string" ? element.getAttribute(`data-${kebab(key)}`) ?? undefined : undefined),
      set: (_target, key, value) => {
        element.setAttribute(`data-${kebab(String(key))}`, String(value));
        return true;
      },
    });
    const names = (): string[] => element.className.split(/\s+/u).filter(Boolean);
    this.classList = {
      contains: (name) => names().includes(name),
      add: (...added) => { element.className = [...new Set([...names(), ...added])].join(" "); },
      remove: (...removed) => { element.className = names().filter((name) => !removed.includes(name)).join(" "); },
      toggle: (name, force) => {
        const on = force ?? !names().includes(name);
        if (on) element.classList.add(name);
        else element.classList.remove(name);
        return on;
      },
    };
  }

  get id(): string {
    return this.getAttribute("id") ?? "";
  }
  get className(): string {
    return this.getAttribute("class") ?? "";
  }
  set className(value: string) {
    this.setAttribute("class", value);
  }
  get children(): FakeElement[] {
    return this.childNodes.filter((child): child is FakeElement => child instanceof FakeElement);
  }
  get innerText(): string {
    return this.textContent;
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name.toLowerCase(), String(value));
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name.toLowerCase());
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name.toLowerCase());
  }
  #flag(name: string, on: boolean): void {
    if (on) this.setAttribute(name, "");
    else this.removeAttribute(name);
  }
  get disabled(): boolean {
    return this.hasAttribute("disabled");
  }
  set disabled(on: boolean) {
    this.#flag("disabled", on);
  }
  /** A meta element's value, as the console reads its page token. */
  get content(): string | undefined {
    return this.getAttribute("content") ?? undefined;
  }
  get hidden(): boolean {
    return this.hasAttribute("hidden");
  }
  set hidden(on: boolean) {
    this.#flag("hidden", on);
  }
  get checked(): boolean {
    return this.hasAttribute("checked");
  }
  set checked(on: boolean) {
    this.#flag("checked", on);
  }
  /** Like a browser: only an element on the page takes focus. */
  focus(): void {
    if (this.isConnected) this.ownerDocument.focused = this;
  }
  blur(): void {
    if (this.ownerDocument.focused === this) this.ownerDocument.focused = null;
  }
  /** A disabled button takes no click, as in a browser. */
  click(): void {
    if (this.tagName === "BUTTON" && this.disabled) return;
    this.dispatchEvent(new FakeEvent("click", 1));
  }
  scrollIntoView(): void {}
  getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  matches(selector: string): boolean {
    return matchesSelector(this, selector);
  }
  closest(selector: string): FakeElement | null {
    for (let at: FakeElement | null = this; at; at = at.parentElement) if (matchesSelector(at, selector)) return at;
    return null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    return descendants(this).filter((element) => matchesSelector(element, selector));
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

/** A textarea's value reads with LF line endings, whatever its text holds, as in a browser. */
class FakeTextArea extends FakeElement {
  #raw: string | null = null;
  selectionStart = 0;
  selectionEnd = 0;
  get defaultValue(): string {
    return this.textContent;
  }
  get value(): string {
    return (this.#raw ?? this.textContent).replace(/\r\n?/gu, "\n");
  }
  set value(text: string) {
    this.#raw = String(text);
    this.selectionStart = this.selectionEnd = this.value.length;
  }
  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
}

/** A frame's window: the same object for the frame's life, there only while the frame is on the page. */
class FakeFrameWindow {
  readonly posted: unknown[] = [];
  postMessage(data: unknown): void {
    this.posted.push(data);
  }
}

class FakeIFrame extends FakeElement {
  readonly frameWindow = new FakeFrameWindow();
  get contentWindow(): FakeFrameWindow | null {
    return this.isConnected ? this.frameWindow : null;
  }
  get src(): string {
    return this.getAttribute("src") ?? "";
  }
  set src(value: string) {
    this.setAttribute("src", value);
  }
}

class FakeDocument extends FakeNode {
  focused: FakeElement | null = null;
  readonly documentElement: FakeElement;
  readonly head: FakeElement;
  readonly body: FakeElement;
  constructor() {
    super();
    this.documentElement = this.appendChild(new FakeElement(this, "html"));
    this.head = this.documentElement.appendChild(new FakeElement(this, "head"));
    this.body = this.documentElement.appendChild(new FakeElement(this, "body"));
  }
  /** The focused element while it is on the page, else the body. */
  get activeElement(): FakeElement {
    return this.focused?.isConnected ? this.focused : this.body;
  }
  createElement(tag: string): FakeElement {
    const name = tag.toLowerCase();
    return name === "textarea" ? new FakeTextArea(this, name) : name === "iframe" ? new FakeIFrame(this, name) : new FakeElement(this, name);
  }
  createElementNS(_namespace: string, tag: string): FakeElement {
    return new FakeElement(this, tag);
  }
  createTextNode(text: string): FakeText {
    return new FakeText(text);
  }
  getElementById(id: string): FakeElement | null {
    return descendants(this).find((element) => element.getAttribute("id") === id) ?? null;
  }
  querySelector(selector: string): FakeElement | null {
    return descendants(this).find((element) => matchesSelector(element, selector)) ?? null;
  }
}

class FakeWindow {
  readonly #listeners = new Map<string, Set<(event: unknown) => void>>();
  readonly location = { hash: "" };
  /** The addresses written in place, which add no history entry and fire no hashchange. */
  readonly replaced: string[] = [];
  readonly history = {
    replaceState: (_state: unknown, _title: string, url: string): void => {
      this.replaced.push(url);
      this.location.hash = url;
    },
  };
  addEventListener(type: string, listener: (event: unknown) => void): void {
    const set = this.#listeners.get(type) ?? new Set();
    set.add(listener);
    this.#listeners.set(type, set);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.#listeners.get(type)?.delete(listener);
  }
  dispatch(type: string, event: unknown): void {
    for (const listener of [...(this.#listeners.get(type) ?? [])]) listener(event);
  }
  setTimeout(callback: () => void, ms = 0): ReturnType<typeof setTimeout> {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return timer;
  }
  clearTimeout(timer: ReturnType<typeof setTimeout>): void {
    clearTimeout(timer);
  }
  scrollTo(): void {}
  matchMedia(): { matches: boolean; addEventListener(): void } {
    return { matches: false, addEventListener() {} };
  }
}

/** Set globals for a page and return what puts the old ones back. */
function install(values: Record<string, unknown>): () => void {
  const target = globalThis as unknown as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries(values)) {
    saved.set(name, Object.getOwnPropertyDescriptor(target, name));
    Object.defineProperty(target, name, { value, configurable: true, writable: true, enumerable: true });
  }
  return () => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(target, name, descriptor);
      else delete target[name];
    }
  };
}

// ── the console, bundled and loaded into a page ────────────────────────────────────────────

/** What the checks use of the bundled console. */
type Views = {
  specView(params: URLSearchParams): Promise<unknown>;
  fromLegacy(params: URLSearchParams): URLSearchParams;
  hasSourceDraft(repo: string, file: string): boolean;
  chooseRepo(id: string): void;
  store: { repo: string; repos: unknown[] };
  loadStatus(repo: string): Promise<unknown>;
  forgetStatus(repo?: string): void;
  keepFocus(container: unknown, redraw: () => void): void;
  mount(container: unknown, ...children: unknown[]): void;
};

const ENTRY = [
  'export { fromLegacy, specView } from "./web/console/src/views/spec-screen.ts";',
  'export { hasSourceDraft } from "./web/console/src/views/source-editor.ts";',
  'export { chooseRepo, store } from "./web/console/src/store.ts";',
  'export { forgetStatus, loadStatus } from "./web/console/src/status.ts";',
  'export { keepFocus, mount } from "./web/console/src/dom.ts";',
].join("\n");

/**
 * The same bundle with the frame registry of the prototype notes exported, so a check can count
 * the frames it keeps. The console's own sources are not changed.
 */
async function bundleViewsWithFrames(dir: string): Promise<string> {
  const result = await build({
    stdin: { contents: `${ENTRY}\nexport { __frames } from "./web/console/src/views/prototypes.ts";`, resolveDir: ROOT, sourcefile: "spec-console-views-frames-entry.ts", loader: "ts" },
    bundle: true, format: "esm", platform: "browser", target: "es2022", write: false, logLevel: "silent",
    plugins: [{ name: "export-frames", setup(builder) {
      builder.onLoad({ filter: /views[\\/]prototypes\.ts$/ }, (args) => ({ contents: `${readFileSync(args.path, "utf8")}\nexport const __frames = frames;\n`, loader: "ts" }));
    } }],
  });
  const file = join(dir, "spec-console-views-frames.mjs");
  writeFileSync(file, result.outputFiles[0].text);
  return file;
}

/** The Spec screen and the store, bundled for the browser as the console build bundles them. */
function bundleViews(dir: string): string {
  const result = buildSync({ stdin: { contents: ENTRY, resolveDir: ROOT, sourcefile: "spec-console-views-entry.ts", loader: "ts" }, bundle: true, format: "esm", platform: "browser", target: "es2022", write: false, logLevel: "silent" });
  const file = join(dir, "spec-console-views.mjs");
  writeFileSync(file, result.outputFiles[0].text);
  return file;
}

type Answer = { status?: number; body: unknown };
type Serve = (url: URL) => Answer | Promise<Answer>;
type Sent = { url: string; headers: Record<string, string> };
type Page = { document: FakeDocument; window: FakeWindow; requests: string[]; sent: Sent[]; views: Views; close(): Promise<void> };

let pages = 0;

/** A page with its own document, window, storage and server, and its own copy of the console. */
async function openPage(bundle: string, serve: Serve, token?: string): Promise<Page> {
  const document = new FakeDocument();
  const window = new FakeWindow();
  const requests: string[] = [];
  const sent: Sent[] = [];
  if (token) {
    const meta = document.head.appendChild(document.createElement("meta"));
    meta.setAttribute("name", "agent-atlas-token");
    meta.setAttribute("content", token);
  }
  const items = new Map<string, string>();
  const fetch = async (input: string, init?: { method?: string; headers?: Record<string, string> }): Promise<Response> => {
    requests.push(`${init?.method ?? "GET"} ${input}`);
    sent.push({ url: input, headers: init?.headers ?? {} });
    const answer = await serve(new URL(input, "http://127.0.0.1"));
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { "content-type": "application/json" } });
  };
  const restore = install({
    document,
    window,
    fetch,
    localStorage: { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, String(value)), removeItem: (key: string) => void items.delete(key) },
    CSS: { escape: (text: string) => text.replace(/[^\w-]/gu, (char) => `\\${char}`) },
    requestAnimationFrame: (callback: (time: number) => void) => window.setTimeout(() => callback(0), 0),
    HTMLElement: FakeElement,
  });
  try {
    // A query makes a new module, so each page starts with the console's state fresh.
    const views = (await import(`${pathToFileURL(bundle).href}?page=${++pages}`)) as Views;
    return { document, window, requests, sent, views, close: async () => { await settle(); restore(); } };
  } catch (error) {
    restore();
    throw error;
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolvePause) => setTimeout(resolvePause, ms));

/** Let fetches answer, promises settle and timers of a few milliseconds fire. */
async function settle(): Promise<void> {
  for (let round = 0; round < 4; round += 1) await pause(2);
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let round = 0; round < 400; round += 1) {
    if (condition()) return;
    await pause(5);
  }
  throw new Error(`${what} did not happen within 2 seconds`);
}

/** A promise the check releases when it chooses, to hold one answer back. */
function gate(): { promise: Promise<void>; release: () => void } {
  let release = (): void => {};
  const promise = new Promise<void>((done) => { release = done; });
  return { promise, release };
}

function buttonIn(root: FakeNode, label: string): FakeElement {
  const found = descendants(root).find((element) => element.tagName === "BUTTON" && element.textContent === label);
  if (!found) throw new Error(`there is no "${label}" button`);
  return found;
}

/** Focus a button and click it, as a person does. */
function press(root: FakeNode | null, label: string): void {
  assert(root !== null, `there is nothing to find the "${label}" button in`);
  const target = buttonIn(root, label);
  target.focus();
  target.click();
}

/** Replace a textarea's text and tell the page, as typing does. */
function type(area: FakeTextArea, text: string): void {
  area.value = text;
  area.dispatchEvent(new FakeEvent("input"));
}

async function show(page: Page, params: URLSearchParams): Promise<FakeElement> {
  const view = (await page.views.specView(params)) as FakeElement;
  page.document.body.replaceChildren(view);
  await settle();
  return view;
}

// ── payloads the stand-in server answers with ──────────────────────────────────────────────

const NOW = "2026-01-02T03:04:05.000Z";
const RULE_KEY = "Story: Writing notes / Adding a note";

function repoRow(id: string): Record<string, unknown> {
  return { id, name: id, display: `~/devel/ci/${id}`, self: false, specs: true, registry: false, x: false, lock: true, gen: false };
}

function specsPayload(repo: string, withSpec: boolean): Record<string, unknown> {
  const rule = { story: "Story: Writing notes", heading: "Adding a note", key: RULE_KEY, prose: `Adding a note in ${repo} counts it.`, quintBlocks: [], declarations: [], line: 7 };
  const spec = { file: "spec/notes.md", moduleName: "notes", title: "Notes", intro: "", stories: [{ title: "Story: Writing notes", text: "> As a writer", line: 5, rules: [rule] }], rules: [rule], graph: { moduleName: "notes", file: "spec/notes.md", nodes: [], edges: [], invariants: [], goals: [] }, lines: 9 };
  return {
    status: "ok",
    repo: { id: repo, name: repo, display: `~/devel/ci/${repo}` },
    config: { specDir: "spec", mode: "advisory", source: "default", exclude: [], owners: {} },
    specs: withSpec ? [spec] : [],
    issues: [],
    review: { lockPresent: true, findings: withSpec ? [{ kind: "prose-changed", specFile: "spec/notes.md", key: RULE_KEY, detail: `spec/notes.md: ${RULE_KEY} changed` }] : [] },
    registry: { present: false, entries: [], issues: [] },
  };
}

function reviewDiffPayload(repo: string): Record<string, unknown> {
  return {
    status: "ok",
    repo,
    lock: { file: "spec/lock.json", commit: `${repo}-lock`, date: NOW, subject: `sign-off of ${repo}` },
    diffs: [{ spec: "spec/notes.md", key: RULE_KEY, path: "spec/notes.md", section: "rule", kinds: ["prose-changed"], lines: [{ op: "-", text: `${repo} before`, a: 1 }, { op: "+", text: `${repo} now`, b: 1 }], added: 1, removed: 1 }],
  };
}

function note(id: string, comment: string): PrototypeNote {
  return { id, prototype: "landing", selector: "button.primary", text: "Save", x: 0.5, y: 0.5, comment, status: "open", created_at: NOW };
}

function prototypesPayload(repo: string, notes: PrototypeNote[]): Record<string, unknown> {
  return { status: "ok", repo, folder: true, prototypes: [{ name: "landing", file: "prototype/landing.html", bytes: 2048, modified: NOW, title: `Landing of ${repo}` }], skipped: 0, notes, base: `notes-${repo}-${notes.length}` };
}

function missing(url: URL): Answer {
  return { status: 404, body: { status: "error", message: `the stand-in server has no ${url.pathname}` } };
}

/** The Comment mode toggle of the prototype notes, focused and clicked. */
function toggleCommentMode(body: FakeElement): void {
  const mode = body.querySelector("button[aria-pressed]");
  assert(mode !== null, "the prototype notes have no Comment mode toggle");
  mode.focus();
  mode.click();
}

/**
 * Turn comment mode on in the view on the page and post a point from its frame. True when the
 * new-note composer opened for that point.
 */
function pointOpensComposer(page: Page, selector: string): boolean {
  const body = page.document.body;
  if (body.querySelector("button[aria-pressed]")?.getAttribute("aria-pressed") !== "true") toggleCommentMode(body);
  const frame = body.querySelector("iframe");
  assert(frame instanceof FakeIFrame && frame.contentWindow !== null, "the prototype notes on the page have no frame");
  page.window.dispatch("message", { source: frame.contentWindow, origin: "null", data: { type: COMMENT_MESSAGE, selector, text: "Landing", x: 0.25, y: 0.4 } });
  return body.querySelector(".proto-composer")?.textContent.includes(`New note on ${selector}`) ?? false;
}

// ── the checks ─────────────────────────────────────────────────────────────────────────────

/** A note being edited keeps its text when the notes redraw or the screen is drawn again. */
async function noteEditChecks(bundle: string): Promise<void> {
  const notes = [note("n1", "Make the button bigger"), note("n2", "Use the product name in the heading")];
  let fileNotes = notes;
  const page = await openPage(bundle, (url) => {
    const repo = url.searchParams.get("repo") ?? "";
    if (url.pathname === "/api/console/specs") return { body: specsPayload(repo, false) };
    if (url.pathname === "/api/console/prototypes") return { body: prototypesPayload(repo, fileNotes) };
    return missing(url);
  });
  try {
    const body = page.document.body;
    page.views.store.repos = [repoRow("demo")];
    page.views.chooseRepo("demo");
    const params = new URLSearchParams("tab=coverage");
    const item = (id: string): FakeElement | null => body.querySelector(`li[data-note="${id}"]`);
    const editor = (id: string): FakeTextArea | null => body.querySelector(`li[data-note="${id}"] textarea`) as FakeTextArea | null;
    const open = (id: string): FakeTextArea => {
      const area = editor(id);
      assert(area !== null, `note ${id} has no editor open`);
      return area;
    };
    await show(page, params);

    press(item("n1"), "Edit");
    await settle();
    let area = editor("n1");
    assert(area !== null && area.value === "Make the button bigger" && page.document.activeElement === area, "Edit did not open the note's editor with its comment and focus it");
    const typed = "Make the button bigger and green, with a 44px target";
    type(area, typed);

    // The notes redraw: another note is marked done, then comment mode goes on.
    press(item("n2"), "Mark done");
    await settle();
    assert(editor("n1")?.value === typed, `marking another note done put back the saved text of the note being edited: "${editor("n1")?.value}"`);
    toggleCommentMode(body);
    await settle();
    assert(editor("n1")?.value === typed, "turning comment mode on put back the saved text of the note being edited");

    // A point from the frame opens the composer, which keeps focus; the editor keeps its text.
    const frame = body.querySelector("iframe");
    assert(frame instanceof FakeIFrame, "the notes have no frame");
    frame.focus();
    assert(pointOpensComposer(page, "h1#hdr"), "a point from the frame did not open the composer");
    await settle();
    assert(editor("n1")?.value === typed, "a point from the frame put back the saved text of the note being edited");
    assert(page.document.activeElement === body.querySelector(".proto-composer textarea"), "the note's editor took focus from the new note's composer");
    // The markers are placed through their style objects: the page's policy refuses a style attribute.
    const markers = body.querySelectorAll(".proto-marker");
    const placed = markers.map((marker) => [marker.getAttribute("style"), marker.style.cssText]);
    assert(markers.length === 3 && markers.some((marker) => marker.className.includes("new")) && placed.every(([attribute, text]) => attribute === null && /^left: \d+\.\d\d%; top: \d+\.\d\d%$/u.test(text ?? "")), `the note markers are not placed through their style objects: ${JSON.stringify(placed)}`);

    // The screen is drawn again (a write from this tab does that): the editor opens with the text
    // and, as it had focus, gets it back with the caret where it was.
    area = open("n1");
    area.focus();
    type(area, `${typed}!`);
    area.setSelectionRange(4, 9);
    await show(page, params);
    area = editor("n1");
    assert(area !== null && area.value === `${typed}!`, `drawing the screen again closed the note's editor or lost its text: ${JSON.stringify(area?.value)}`);
    assert(page.document.activeElement === area && area.selectionStart === 4 && area.selectionEnd === 9, "the reopened editor did not get focus back with the caret where it was");

    // Done writes the text into the note; Cancel drops a draft; Discard drops the open editor.
    press(item("n1"), "Done");
    await settle();
    assert(editor("n1") === null && item("n1")?.textContent.includes(`${typed}!`), "Done did not put the typed text into the note");
    press(item("n1"), "Edit");
    await settle();
    type(open("n1"), "thrown away");
    press(item("n1"), "Cancel");
    await settle();
    press(item("n1"), "Edit");
    await settle();
    assert(editor("n1")?.value === `${typed}!`, `Cancel kept the dropped text for the next editor: ${JSON.stringify(editor("n1")?.value)}`);
    type(open("n1"), "also thrown away");
    press(body.querySelector(".proto-save"), "Discard");
    await settle();
    press(body.querySelector(".dialog-backdrop"), "Discard");
    await settle();
    await show(page, params);
    assert(editor("n1") === null && item("n1")?.textContent.includes("Make the button bigger") && !item("n1")?.textContent.includes("thrown away"), "Discard left the note's editor or its text behind");

    // An editor goes with its note when the note leaves the file.
    press(item("n1"), "Edit");
    await settle();
    type(open("n1"), "for a note an agent deletes");
    fileNotes = [notes[1]];
    await show(page, params);
    assert(item("n1") === null, "a note removed from the file is still listed");
    fileNotes = notes;
    await show(page, params);
    assert(item("n1") !== null && editor("n1") === null, "the editor of a note removed from the file came back with the note");
  } finally {
    await page.close();
  }
}

/** A drawing of the Spec screen that a newer one replaced acts on no repository, and comment mode stays with the frame on screen. */
async function supersededRenderChecks(bundle: string): Promise<void> {
  // Review: alpha's specs arrive after beta was picked and drawn.
  {
    const alphaSpecs = gate();
    const page = await openPage(bundle, async (url) => {
      const repo = url.searchParams.get("repo") ?? "";
      if (url.pathname === "/api/console/specs") {
        if (repo === "alpha") await alphaSpecs.promise;
        return { body: specsPayload(repo, true) };
      }
      if (url.pathname === "/api/console/review-diff") return { body: reviewDiffPayload(repo) };
      return missing(url);
    });
    try {
      const params = new URLSearchParams("view=review");
      page.views.store.repos = [repoRow("alpha"), repoRow("beta")];
      page.views.chooseRepo("alpha");
      const late = page.views.specView(params);
      page.views.chooseRepo("beta");
      await show(page, params);
      alphaSpecs.release();
      await late;
      await settle();
      const diffs = page.requests.filter((line) => line.includes("/api/console/review-diff"));
      assert(JSON.stringify(diffs) === JSON.stringify(["GET /api/console/review-diff?repo=beta"]), `a render replaced by another repository's asked for review diffs: ${JSON.stringify(diffs)}`);
      page.views.chooseRepo("alpha");
      await show(page, params);
      const line = page.document.body.querySelector(".review-source")?.textContent ?? "";
      assert(line.includes("alpha-lock") && line.includes("sign-off of alpha") && !line.includes("beta"), `alpha's Review shows another repository's sign-off: ${line}`);
      assert(page.document.body.querySelector(".diff-line.add")?.textContent.includes("alpha now"), "alpha's Review shows another repository's diff");
    } finally {
      await page.close();
    }
  }

  // Coverage, held back first by the specs, then by the prototypes, then a drawing of the same
  // repository that finishes after a newer one: in each, the frame on screen keeps comment mode.
  for (const hold of ["specs", "prototypes", "same repository"] as const) {
    const held = gate();
    let first = true;
    const page = await openPage(bundle, async (url) => {
      const repo = url.searchParams.get("repo") ?? "";
      if (url.pathname === "/api/console/specs") {
        if (hold === "specs" && repo === "alpha") await held.promise;
        return { body: specsPayload(repo, true) };
      }
      if (url.pathname === "/api/console/prototypes") {
        const wait = hold === "prototypes" ? repo === "alpha" : hold === "same repository" && first;
        first = false;
        if (wait) await held.promise;
        return { body: prototypesPayload(repo, []) };
      }
      return missing(url);
    });
    try {
      const params = new URLSearchParams("tab=coverage");
      page.views.store.repos = [repoRow("alpha"), repoRow("beta")];
      page.views.chooseRepo(hold === "same repository" ? "beta" : "alpha");
      const late = page.views.specView(params);
      if (hold !== "specs") await until(() => page.requests.some((line) => line.startsWith("GET /api/console/prototypes")), "the first render's prototype request");
      page.views.chooseRepo("beta");
      await show(page, params);
      held.release();
      await late;
      await settle();
      assert(pointOpensComposer(page, "h1#hdr"), `held back by ${hold}: comment mode in the frame on screen was taken by a drawing that is not on the page`);
      if (hold === "specs") {
        const listed = page.requests.filter((line) => line.startsWith("GET /api/console/prototypes"));
        assert(JSON.stringify(listed) === JSON.stringify(["GET /api/console/prototypes?repo=beta"]), `a render replaced by another repository's fetched prototypes: ${JSON.stringify(listed)}`);
      }
      // A well-formed point from any window but the frame's still counts for nothing.
      page.window.dispatch("message", { source: new FakeFrameWindow(), origin: "null", data: { type: COMMENT_MESSAGE, selector: "main#other", text: "", x: 0.1, y: 0.1 } });
      assert(!page.document.body.querySelector(".proto-composer")?.textContent.includes("main#other"), "a point from a window that is not the frame on screen was taken");
    } finally {
      await page.close();
    }
  }
}

/**
 * Moving between Coverage and Review keeps only the frame on screen: notes left behind do not
 * stay registered, with their frame and payload, until a message comes.
 */
async function frameRetentionChecks(bundle: string): Promise<void> {
  const page = await openPage(bundle, (url) => {
    const repo = url.searchParams.get("repo") ?? "";
    if (url.pathname === "/api/console/specs") return { body: specsPayload(repo, true) };
    if (url.pathname === "/api/console/review-diff") return { body: reviewDiffPayload(repo) };
    if (url.pathname === "/api/console/prototypes") return { body: prototypesPayload(repo, [note("n1", "Grey it out")]) };
    return missing(url);
  });
  try {
    const frames = (page.views as unknown as { __frames: Set<{ frame: FakeElement }> }).__frames;
    page.views.store.repos = [repoRow("alpha")];
    page.views.chooseRepo("alpha");
    for (let round = 0; round < 10; round += 1) {
      await show(page, new URLSearchParams("tab=coverage"));
      await show(page, new URLSearchParams("view=review"));
    }
    await show(page, new URLSearchParams("tab=coverage"));
    const onPage = [...frames].filter((item) => item.frame.isConnected).length;
    assert(onPage === 1, `the prototype notes on screen have ${onPage} registered frames on the page`);
    assert(frames.size === 1, `eleven visits to Coverage left ${frames.size} frames registered, ${frames.size - onPage} of them off the page`);
    assert(pointOpensComposer(page, "button.primary"), "the frame on screen lost comment mode after the notes were rebuilt");
  } finally {
    await page.close();
  }
}

/** The source editor on a CRLF spec: undoing an edit leaves no draft, so no change to the file looks like a conflict. */
async function crlfSourceLensChecks(bundle: string): Promise<void> {
  const first = "# Notes\r\n\r\nKeeps notes.\r\n\r\n## Story: Writing notes\r\n\r\n> As a writer\r\n";
  let file = { content: first, base: "hash-1" };
  const page = await openPage(bundle, (url) => {
    const repo = url.searchParams.get("repo") ?? "";
    if (url.pathname === "/api/console/specs") return { body: specsPayload(repo, true) };
    if (url.pathname === "/api/console/spec-source") return { body: { status: "ok", file: "spec/notes.md", ...file } };
    return missing(url);
  });
  try {
    const body = page.document.body;
    page.views.store.repos = [repoRow("demo")];
    page.views.chooseRepo("demo");
    const params = new URLSearchParams({ spec: "spec/notes.md", view: "source" });
    const editor = (): FakeTextArea => body.querySelector("textarea.source-editor") as FakeTextArea;
    const status = (): string => body.querySelector(".source-bar span")?.textContent ?? "";
    const drafted = (): boolean => page.views.hasSourceDraft("demo", "spec/notes.md");
    await show(page, params);

    let area = editor();
    type(area, `${area.value}x`);
    assert(drafted() && status().includes("unsaved changes"), `an edit of a CRLF spec made no draft: ${status()}`);
    type(area, area.value.slice(0, -1));
    assert(!drafted() && !status().includes("unsaved changes"), `undoing the only edit of a CRLF spec still reads as unsaved: ${status()}`);

    // A rule is saved on the Rules tab while an edit is open, and the edit is then undone: the
    // draft has no edits of its own, so drawing the editor again shows the file as it is now.
    type(area, `${area.value}x`);
    file = { content: first.replace("Keeps notes.", "Keeps every note."), base: "hash-2" };
    await show(page, params);
    assert(body.querySelector('.source-notice-slot [role="alert"]') !== null, "an edit made before the file changed shows no warning");
    area = editor();
    type(area, area.value.slice(0, -1));
    await show(page, params);
    area = editor();
    assert(body.querySelector('.source-notice-slot [role="alert"]') === null && !buttonIn(body, "Save spec").disabled, "an undone edit of a CRLF spec still blocks Save as if the file had changed under it");
    assert(area.value === file.content.replace(/\r\n/gu, "\n") && !drafted(), "the source editor kept the old text of a CRLF spec instead of showing the file");

    // Taking the file's version drops the notice with the button that asked: the editor takes
    // the keyboard.
    type(area, `${area.value}y`);
    file = { content: first.replace("Keeps notes.", "Keeps all notes."), base: "hash-3" };
    await show(page, params);
    press(body.querySelector(".source-notice-slot"), "Take the file's version");
    press(body.querySelector(".dialog footer"), "Take the file's version");
    await settle();
    assert(!drafted() && page.document.activeElement === editor(), `taking the file's version left focus on ${page.document.activeElement.tagName} ${page.document.activeElement.textContent.slice(0, 60)}`);
  } finally {
    await page.close();
  }
}

// ── the Spec screen against the shared status fixtures ─────────────────────────────────────

const SPEC = "spec/notes/index.md";
const PAGE_TOKEN = "page-token";

/** A fixture as a check may change it before the stand-in server answers with it. */
type Mutable<T> = { -readonly [Key in keyof T]: Mutable<T[Key]> };

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(ROOT, "src", "fixtures", "status", name), "utf8")) as T;
}

/** The declarations the demo's rules make, by heading: what the role glyphs and the graph draw. */
const DECLARED: Record<string, Array<[string, string]>> = {
  "A note can be added while the notebook has room": [["canAdd", "guard"], ["add", "transition"]],
  "The notebook never holds more than its limit": [["alwaysBounded", "always"]],
  "Every note has an id below the next id": [["alwaysIdsBelowNext", "always"]],
  "Only a live note can be archived": [["canArchive", "guard"]],
  "Some run fills the notebook": [["sometimesFull", "sometimes"]],
  "Some run archives a note": [["sometimesArchived", "sometimes"]],
};

/** One change per section of the demo's spec, nine in all, as its status counts them waiting. */
function demoFindings(status: RepoStatus): Array<Record<string, string>> {
  const spec = status.specs[0];
  const keys = ["@document", ...spec.story_status.flatMap((story) => [`## Story: ${story.title}`, ...spec.rule_status.filter((rule) => rule.story === story.title).map((rule) => rule.key)])];
  return keys.map((key) => ({ kind: "new", specFile: spec.file, key, detail: `${spec.file}: ${key} is new` }));
}

/** The specs payload that goes with a demo status: its stories and rules, under the same keys and lines. */
function demoPayload(status: RepoStatus): Record<string, unknown> {
  const specs = status.specs.map((item: SpecStatus) => {
    const rules = item.rule_status.map((rule) => {
      const declarations = (DECLARED[rule.heading] ?? []).map(([name, role]) => ({ name, role, signature: `val ${name}: bool` }));
      return { story: `Story: ${rule.story}`, heading: rule.heading, key: rule.key, prose: `${rule.heading}: a note is a short \`text\`.`, quintBlocks: [{ code: `val ${declarations[0]?.name ?? "held"} = true`, startLine: rule.line + 2 }], declarations, line: rule.line };
    });
    const stories = item.story_status.map((story) => ({ title: `Story: ${story.title}`, text: "> As a writer", line: story.line, rules: rules.filter((rule) => rule.story === `Story: ${story.title}`) }));
    const declared = (role: string) => rules.flatMap((rule) => rule.declarations.filter((decl) => decl.role === role).map((decl) => ({ name: decl.name, ruleKey: rule.key })));
    const graph = { moduleName: item.module, file: item.file, nodes: [], edges: [], invariants: declared("always"), goals: declared("sometimes").map((goal) => ({ ...goal, kind: "sometimes" })) };
    return { file: item.file, moduleName: item.module, title: item.title, intro: "A notebook kept on this machine. Notes are archived, never lost.", stories, rules, graph, lines: 61 };
  });
  const entry = { id: "notes", title: "Notes", kind: "executable", tool: "npm", status: "checked", gate: "required", covers: [], check: ["npm", "test"] };
  return {
    status: "ok",
    repo: status.repo,
    config: { specDir: "spec", mode: "typescript", source: "tsconfig.json", exclude: [], owners: {} },
    specs,
    issues: [],
    review: { lockPresent: false, findings: status.specs.length ? demoFindings(status) : [] },
    registry: { present: true, entries: [entry], issues: [] },
  };
}

/** The simulator's answer: the run replayed as asked, each step by its event's name. */
function simulation(url: URL): Answer {
  const history = url.searchParams.get("history");
  const moves = history ? (JSON.parse(Buffer.from(history, "base64url").toString("utf8")) as Array<[string]>) : [];
  return { body: { status: "ok", step: moves.length, machine: true, steps: moves.map(([event]) => ({ event, args: [], label: event })), state: { kind: "int", value: String(moves.length) }, invariants: [], goals: [], events: [], duration_ms: 12 } };
}

type Demo = {
  status: () => RepoStatus;
  replay?: () => Answer;
  review?: { lockPresent: boolean; findings: Array<Record<string, string>> };
  /** A check's own answer, ahead of the demo's. */
  answers?: (url: URL) => Answer | undefined;
};

function demoServe(demo: Demo): Serve {
  return (url) => {
    const own = demo.answers?.(url);
    if (own) return own;
    const repo = url.searchParams.get("repo") ?? "";
    const status = demo.status();
    if (url.pathname === "/api/console/specs") return { body: { ...demoPayload(status), ...(demo.review ? { review: demo.review } : {}) } };
    if (url.pathname === "/api/console/status") return repo === status.repo.id ? { body: status } : { body: { ...fixture<RepoStatus>("status-untested.json"), repo: { id: repo, name: repo, display: `~/devel/ci/${repo}` } } };
    if (url.pathname === "/api/console/simulate") return simulation(url);
    if (url.pathname === "/api/console/replay") return demo.replay?.() ?? missing(url);
    if (url.pathname === "/api/console/review-diff") return { body: { status: "ok", repo, lock: { file: "spec/lock.json" }, diffs: [], reason: "There is no spec/lock.json yet." } };
    if (url.pathname === "/api/console/prototypes") return { body: prototypesPayload(repo, [note("n1", "Grey it out")]) };
    if (url.pathname === "/api/console/spec-rule") return { body: { status: "ok", file: SPEC, rule: url.searchParams.get("rule"), line: 25, base: "rule-hash", content: "### A rule\n\nIts text.\n", eol: "lf" } };
    return missing(url);
  };
}

async function openDemo(bundle: string, demo: Demo): Promise<Page> {
  const page = await openPage(bundle, demoServe(demo), PAGE_TOKEN);
  const repo = demo.status().repo.id;
  page.views.store.repos = [repoRow(repo)];
  page.views.chooseRepo(repo);
  return page;
}

/** Draw the address on the page again, as the shell does after a change. */
function redraw(page: Page): Promise<FakeElement> {
  return show(page, new URLSearchParams(page.window.location.hash.split("?")[1] ?? ""));
}

/** Go to an address of the screen as following a link does: the hash changes, the browser says so, and the screen is drawn. */
function follow(page: Page, href: string): Promise<FakeElement> {
  page.window.location.hash = href;
  page.window.dispatch("hashchange", {});
  return redraw(page);
}

function address(query: Record<string, string>): string {
  return `#/spec?${new URLSearchParams(query).toString()}`;
}

/** The parameters of a link or address, for comparing them whatever their order. */
function queryOf(href: string | null | undefined): Record<string, string> {
  return Object.fromEntries(new URLSearchParams((href ?? "").split("?")[1] ?? ""));
}

function withAttribute(root: FakeNode, name: string, value: string): FakeElement {
  const found = descendants(root).find((element) => element.getAttribute(name) === value);
  if (!found) throw new Error(`there is no element with ${name}="${value}"`);
  return found;
}

function textOf(root: FakeElement, selector: string): string {
  const found = root.querySelector(selector);
  if (!found) throw new Error(`there is no ${selector}`);
  return found.textContent;
}

const tabsOf = (body: FakeElement): FakeElement[] => body.querySelectorAll('[role="tab"]');
const tabLabels = (body: FakeElement): string[] => tabsOf(body).map((tab) => tab.textContent);

function keyDown(target: FakeElement, name: string): void {
  const event = new FakeEvent("keydown");
  event.key = name;
  target.dispatchEvent(event);
}

/** Hand the screen a newer status, as a live event does: forget the old one and load again. */
async function hear(page: Page, repo: string): Promise<void> {
  page.views.forgetStatus(repo);
  await page.views.loadStatus(repo);
  await settle();
}

/** The tab chosen when the address names none, the labels with their counts and unsaved marks, and the keyboard. */
async function specTabChecks(bundle: string): Promise<void> {
  const broken = fixture<RepoStatus>("status-demo-broken.json");
  const page = await openDemo(bundle, { status: () => broken });
  try {
    const body = page.document.body;
    await follow(page, address({ spec: SPEC }));
    assert(queryOf(page.window.location.hash).tab === "problems" && page.window.replaced.length === 1, `a spec with problems did not open on Problems and name it in the address: ${page.window.location.hash}`);
    assert(JSON.stringify(tabLabels(body)) === JSON.stringify(["Problems 2", "Rules", "Coverage"]), `the tabs read ${JSON.stringify(tabLabels(body))}`);
    assert(JSON.stringify(tabsOf(body).map((tab) => tab.getAttribute("aria-selected"))) === JSON.stringify(["true", "false", "false"]), "Problems is not the selected tab");
    assert(queryOf(tabsOf(body)[1].getAttribute("href")).tab === "rules" && tabsOf(body)[1].getAttribute("data-focus") === "tab:rules", "the Rules tab does not link to tab=rules with its focus key");
    assert(textOf(body, "h1") === "Notes" && textOf(body, ".spec-meta") === "spec/notes/index.md · 61 lines", `the header names ${textOf(body, "h1")}: ${textOf(body, ".spec-meta")}`);
    assert(textOf(body, "[data-spec-state]").endsWith(broken.specs[0].label), `the header's state line is ${textOf(body, "[data-spec-state]")}`);
    assert(textOf(body, "[data-review-count]") === "Review 9 changes" && queryOf(body.querySelector("[data-review-count]")?.getAttribute("href")).view === "review", "the header does not offer Review 9 changes");

    // Left and Right move focus among the tabs; Enter would follow the link in focus.
    const [problems, rules, coverage] = tabsOf(body);
    problems.focus();
    keyDown(problems, "ArrowRight");
    assert(page.document.activeElement === rules && rules.getAttribute("tabindex") === "0" && problems.getAttribute("tabindex") === "-1", "Right did not move focus to Rules");
    keyDown(rules, "ArrowLeft");
    keyDown(problems, "ArrowLeft");
    assert(page.document.activeElement === coverage, "Left from the first tab did not wrap to the last");

    // A tab keeps focus through the redraw its link brings, as the shell redraws a view.
    const content = page.document.createElement("main");
    page.document.body.replaceChildren(content);
    page.views.mount(content, await page.views.specView(new URLSearchParams({ spec: SPEC, tab: "problems" })));
    await settle();
    const before = tabsOf(page.document.body)[1];
    before.focus();
    page.window.location.hash = before.getAttribute("href") ?? "";
    page.window.dispatch("hashchange", {});
    const next = await page.views.specView(new URLSearchParams(page.window.location.hash.split("?")[1] ?? ""));
    page.views.keepFocus(content, () => page.views.mount(content, next));
    const after = tabsOf(page.document.body)[1];
    assert(after !== before && page.document.activeElement === after && after.getAttribute("aria-selected") === "true", "following the Rules tab did not keep focus on it");
    await settle();

    // An open rule editor with changes marks the Rules tab, whichever tab is drawn.
    await follow(page, address({ spec: SPEC, tab: "rules" }));
    const rule = broken.specs[0].rule_status[1];
    press(withAttribute(page.document.body, "data-rule", rule.key), "Edit");
    await until(() => page.document.body.querySelector("textarea.rule-source") !== null, "the rule editor");
    type(page.document.body.querySelector("textarea.rule-source") as FakeTextArea, "### A rule\n\nMore text.\n");
    await follow(page, address({ spec: SPEC, tab: "coverage" }));
    assert(tabLabels(page.document.body)[1] === "Rules · 1 unsaved", `the Rules tab does not mark the unsaved rule: ${tabLabels(page.document.body)[1]}`);
  } finally {
    await page.close();
  }

  // A spec without problems opens on its rules, and the Problems tab carries no count.
  const notes = fixture<RepoStatus>("status-demo-notes.json");
  const quiet = await openDemo(bundle, { status: () => notes });
  try {
    await follow(quiet, "#/spec");
    assert(queryOf(quiet.window.location.hash).tab === "rules", `a spec without problems did not open on Rules: ${quiet.window.location.hash}`);
    assert(JSON.stringify(tabLabels(quiet.document.body)) === JSON.stringify(["Problems", "Rules", "Coverage"]), `the tabs read ${JSON.stringify(tabLabels(quiet.document.body))}`);
  } finally {
    await quiet.close();
  }
}

/** A card for each problem, with its actions, what to do when there is none, and the whole repository's problems. */
async function specProblemChecks(bundle: string): Promise<void> {
  const broken = fixture<RepoStatus>("status-demo-broken.json");
  const page = await openDemo(bundle, { status: () => broken });
  try {
    await follow(page, address({ spec: SPEC, tab: "problems" }));
    const cards = page.document.body.querySelectorAll("article.problem");
    assert(cards.length === 2, `demo-broken shows ${cards.length} problem cards`);
    const [rule, goal] = cards;
    const [first, second] = broken.problems;
    assert(textOf(rule, ".problem-glyph") === "✗" && textOf(rule, ".problem-kind") === "Rule" && textOf(rule, "h3") === first.title && rule.textContent.includes(first.detail), `the broken rule's card reads ${rule.textContent}`);
    const ruleActions = rule.querySelectorAll(".problem-actions a");
    assert(JSON.stringify(ruleActions.map((link) => link.textContent)) === JSON.stringify(["Replay", "Open rule"]), `the broken rule offers ${ruleActions.map((link) => link.textContent).join(", ")}`);
    assert(JSON.stringify(queryOf(ruleActions[0].getAttribute("href"))) === JSON.stringify({ spec: SPEC, tab: "rules", rule: first.rule, replay: first.seed }), `Replay leads to ${ruleActions[0].getAttribute("href")}`);
    assert(JSON.stringify(queryOf(ruleActions[1].getAttribute("href"))) === JSON.stringify({ spec: SPEC, tab: "rules", rule: first.rule }), `Open rule leads to ${ruleActions[1].getAttribute("href")}`);
    assert(textOf(rule, ".how-to-fix summary") === "How to fix" && textOf(rule, ".how-to-fix").includes("counterexample"), "the broken rule's card does not say how to fix it");
    assert(textOf(rule, ".command-line code") === "cd ~/devel/ci/demo-broken && agentctl spec check", `the card's command is ${textOf(rule, ".command-line code")}`);
    assert(textOf(goal, ".problem-glyph") === "!" && textOf(goal, ".problem-kind") === "Goal" && textOf(goal, "h3") === second.title, `the goal's card reads ${goal.textContent}`);
    const goalActions = goal.querySelectorAll(".problem-actions a");
    assert(JSON.stringify(goalActions.map((link) => link.textContent)) === JSON.stringify(["Try it", "Open rule"]) && queryOf(goalActions[0].getAttribute("href")).try === "1", `the goal offers ${goalActions.map((link) => link.textContent).join(", ")}`);
  } finally {
    await page.close();
  }

  const notes = fixture<RepoStatus>("status-demo-notes.json");
  const quiet = await openDemo(bundle, { status: () => notes });
  try {
    await follow(quiet, address({ spec: SPEC, tab: "problems" }));
    const body = quiet.document.body;
    assert(body.querySelectorAll("article.problem").length === 0 && textOf(body, ".problems-none") === "Nothing to fix in this spec.", `demo-notes' Problems reads ${textOf(body, ".problems")}`);
    assert(/Checked [^:]+: 6 of 6 rules hold\./u.test(textOf(body, ".problems")), `demo-notes' Problems does not say what the last check found: ${textOf(body, ".problems")}`);
    assert(!textOf(body, ".problems").includes("before the specs changed"), `a check of the specs as they are reads as old: ${textOf(body, ".problems")}`);

    // Waiting for sign-off: demo-notes' nine sections, each linking to its diff in Review; they are
    // not problems, so the tab carries no count.
    const waiting = body.querySelector(".waiting") as FakeElement;
    assert(textOf(waiting, "h2") === "Waiting for sign-off" && textOf(waiting, "header span") === "9 changes", `the waiting list is headed ${textOf(waiting, "header")}`);
    const rows = waiting.querySelectorAll("li");
    assert(rows.length === 9 && rows.every((row) => textOf(row, ".pill") === "new"), `the waiting list has ${rows.length} rows`);
    const titles = rows.map((row) => textOf(row, "a"));
    assert(titles[0] === "Title, introduction and links" && titles[1] === "Story: Keep notes on this machine" && titles.includes(notes.specs[0].rule_status[1].key), `the waiting sections are ${titles.join(" | ")}`);
    assert(JSON.stringify(queryOf(rows[0].querySelector("a")?.getAttribute("href"))) === JSON.stringify({ spec: SPEC, view: "review", rule: "@document" }), `a waiting row leads to ${rows[0].querySelector("a")?.getAttribute("href")}`);
    assert(tabLabels(body)[0] === "Problems", `waiting changes count as problems: ${tabLabels(body)[0]}`);
  } finally {
    await quiet.close();
  }

  // With nothing to fix, what the last check found: never run, run before the specs changed,
  // or running now.
  const old = "From a check before the specs changed.";
  for (const [name, wanted, unwanted] of [
    ["status-never-checked.json", [/Not checked yet\./u], [/Checked /u, /before the specs changed/u]],
    ["status-stale.json", [/Checked [^:]+: 6 of 6 rules hold\. From a check before the specs changed\./u], [/Not checked yet/u]],
    ["status-running.json", [/Checking…/u], [/Not checked yet/u, /Checked /u]],
  ] as const) {
    const status = fixture<RepoStatus>(name);
    const nothing = await openDemo(bundle, { status: () => status });
    try {
      await follow(nothing, address({ spec: SPEC, tab: "problems" }));
      const text = textOf(nothing.document.body, ".problems");
      assert(textOf(nothing.document.body, ".problems-none") === "Nothing to fix in this spec." && wanted.every((pattern) => pattern.test(text)) && unwanted.every((pattern) => !pattern.test(text)), `${name}: Problems reads ${text}`);
      if (name === "status-never-checked.json") {
        const run = withAttribute(nothing.document.body, "data-focus", "run-check");
        assert(run.textContent === "Run check" && run.getAttribute("href") === "#/home?do=run-check", `a spec never checked offers ${run.textContent} at ${run.getAttribute("href")}`);
      }
    } finally {
      await nothing.close();
    }
  }
  // A problem from a check before the specs changed says so on its card.
  const aged = structuredClone(broken) as Mutable<RepoStatus>;
  aged.problems[0].stale = true;
  const older = await openDemo(bundle, { status: () => aged });
  try {
    await follow(older, address({ spec: SPEC, tab: "problems" }));
    const [first, second] = older.document.body.querySelectorAll("article.problem");
    assert(first.textContent.includes(old) && !second.textContent.includes(old), `the cards read ${first.textContent} | ${second.textContent}`);
  } finally {
    await older.close();
  }

  // A problem no spec holds is listed for the whole repository, and counted.
  const failed = fixture<RepoStatus>("status-test-failed.json");
  const other = await openDemo(bundle, { status: () => failed });
  try {
    await follow(other, address({ spec: SPEC, tab: "problems" }));
    const shared = other.document.body.querySelector(".problems-shared") as FakeElement;
    assert(textOf(shared, "h2") === "For the whole repository" && textOf(shared, ".problem-kind") === "Test" && textOf(shared, "h3") === "spec.notes failed", `the repository's problems read ${shared.textContent}`);
    assert(shared.querySelector(".problem-actions a")?.getAttribute("href") === "#/home?details=check", "a failed test does not lead to Check details");
    assert(tabLabels(other.document.body)[0] === "Problems 1", `the tab does not count the repository's problem: ${tabLabels(other.document.body)[0]}`);
  } finally {
    await other.close();
  }
}

const GLYPHS: Record<RuleOutcome, string> = { holds: "✓", broken: "✗", unreached: "!", unchecked: "○" };

/** The comment that cites a rule is one line safe to paste, whatever its heading holds: controls, line separators and bidi overrides are replaced, tabs kept. */
async function specCitationChecks(bundle: string): Promise<void> {
  const hostile = structuredClone(fixture<RepoStatus>("status-demo-broken.json")) as Mutable<RepoStatus>;
  const rule = hostile.specs[0].rule_status[0];
  rule.heading += " \u001b[2J\r\u2028\u009b\u202e\tend";
  rule.cited_by = [];
  const page = await openDemo(bundle, { status: () => hostile });
  try {
    await follow(page, address({ spec: SPEC, tab: "coverage" }));
    const comment = textOf(page.document.body, "[data-cite] code");
    assert(comment.startsWith(`// ${SPEC}, "`) && comment.endsWith(" \ufffd[2J\ufffd\ufffd\ufffd\ufffd\tend\""), `the citation to copy is ${JSON.stringify(comment)}`);
  } finally {
    await page.close();
  }
}

/** Each rule card shows the last check's outcome, why, who cites it, and a rule= address lands once. */
async function specRuleChecks(bundle: string): Promise<void> {
  const broken = fixture<RepoStatus>("status-demo-broken.json");
  const uncited = structuredClone(broken) as Mutable<RepoStatus>;
  uncited.specs[0].rule_status[0].cited_by = [];
  let status = uncited;
  const page = await openDemo(bundle, { status: () => status });
  const scrolled: FakeElement[] = [];
  const scroll = FakeElement.prototype.scrollIntoView;
  FakeElement.prototype.scrollIntoView = function (this: FakeElement) { scrolled.push(this); };
  try {
    const body = page.document.body;
    const target = broken.specs[0].rule_status[1];
    await follow(page, address({ spec: SPEC, tab: "rules", rule: target.key }));
    for (const rule of uncited.specs[0].rule_status) {
      const mark = withAttribute(body, "data-outcome-for", rule.key);
      assert(mark.getAttribute("data-outcome") === rule.outcome && mark.textContent.startsWith(GLYPHS[rule.outcome]), `${rule.heading} shows ${mark.textContent}, not ${rule.outcome}`);
      const why = withAttribute(body, "data-why-for", rule.key);
      assert(why.textContent.startsWith(rule.why), `${rule.heading} says ${why.textContent}`);
      const replay = why.querySelector("a");
      assert(rule.seed ? queryOf(replay?.getAttribute("href")).replay === rule.seed : replay === null, `${rule.heading} offers a replay without a seed, or none with one`);
      const cited = withAttribute(body, "data-cited-for", rule.key).textContent;
      assert(cited === (rule.cited_by.length ? "Tested in test/notes.test.ts" : "No test cites this rule."), `${rule.heading} is cited as ${cited}`);
    }
    const card = withAttribute(body, "data-rule", target.key);
    assert(card.querySelector(".glyph")?.getAttribute("title") === "invariant", "the broken rule's card lost its role glyph");
    assert(textOf(card, ".rule-line").startsWith(target.heading) && textOf(card, ".rule-details summary") === "Details", "a rule card does not show one line of its prose and Details");
    assert(card.querySelector(".rule-details .decls code")?.getAttribute("title") === "val alwaysBounded: bool", "Details does not list the rule's declarations");
    assert(JSON.stringify(body.querySelectorAll("[data-story-tested]").map((mark) => mark.textContent)) === JSON.stringify(["Tested", "Tested"]), "the stories do not say they are tested");

    // rule= lands once: the first drawing marks the card; repaints and redraws of the address do not.
    assert(card.getAttribute("data-scroll-target") !== null && body.querySelectorAll("[data-scroll-target]").length === 1, "the rule the address names is not marked to scroll to");
    assert(card.getAttribute("data-landing") !== null && card.getAttribute("tabindex") === "-1", "the rule the address names does not take the keyboard");
    for (let round = 0; round < 2; round += 1) {
      status = structuredClone(status);
      status.specs[0].rule_status[1].why = `Broke again, round ${round}.`;
      await hear(page, "demo-broken");
      assert(withAttribute(body, "data-rule", target.key) === card && withAttribute(body, "data-why-for", target.key).textContent.startsWith(`Broke again, round ${round}.`), "a live repaint rebuilt the rule card or did not repaint its why line");
    }
    await redraw(page);
    assert(page.document.body.querySelectorAll("[data-scroll-target]").length === 0, "a redraw of the address marks the rule to scroll to again");
    assert(scrolled.length === 0, `the screen scrolled by itself ${scrolled.length} times`);

    // do=edit opens the rule's editor once, and leaves the address.
    await follow(page, address({ spec: SPEC, tab: "rules", rule: target.key, do: "edit" }));
    await until(() => page.document.body.querySelector("textarea.rule-source") !== null, "do=edit's editor");
    assert(withAttribute(page.document.body, "data-rule", target.key).querySelector("textarea.rule-source") !== null && !("do" in queryOf(page.window.location.hash)), `do=edit opened the wrong card or stayed in the address: ${page.window.location.hash}`);
    const loads = page.requests.filter((line) => line.startsWith("GET /api/console/spec-rule")).length;
    await redraw(page);
    assert(page.requests.filter((line) => line.startsWith("GET /api/console/spec-rule")).length === loads, "do=edit was carried out again");
  } finally {
    FakeElement.prototype.scrollIntoView = scroll;
    await page.close();
  }
}

/** A citation scan that left test files unread: no rule or story is said to have no test, and none is asked to be cited. */
async function specCitationCutChecks(bundle: string): Promise<void> {
  const cut = structuredClone(fixture<RepoStatus>("status-demo-notes.json")) as Mutable<RepoStatus>;
  const spec = cut.specs[0];
  const archive = spec.story_status[1];
  const unread = spec.rule_status.filter((rule) => rule.story === archive.title);
  for (const rule of unread) rule.cited_by = [];
  archive.tested = false;
  spec.stories = { label: "1 of 2 tested", sub: "1 story without a test · only the first 20,000 test files were read", total: 2, tested: 1 };
  const page = await openDemo(bundle, { status: () => cut });
  try {
    await follow(page, address({ spec: SPEC, tab: "rules" }));
    const cited = withAttribute(page.document.body, "data-cited-for", unread[0].key).textContent;
    assert(cited === "No test file read cites this rule.", `a rule of a cut scan reads: ${cited}`);
    const marks = page.document.body.querySelectorAll("[data-story-tested]").map((mark) => mark.textContent);
    assert(JSON.stringify(marks) === JSON.stringify(["Tested", "No test in the files read"]), `the stories of a cut scan read ${JSON.stringify(marks)}`);
    await follow(page, address({ spec: SPEC, tab: "coverage" }));
    const rows = page.document.body.querySelectorAll(".story-tests").map((item) => item.textContent);
    assert(JSON.stringify(rows) === JSON.stringify(["cited by test/notes.test.ts", "no test in the files read"]), `the story rows of a cut scan read ${JSON.stringify(rows)}`);
    const cite = textOf(page.document.body, "[data-cite]");
    assert(cite === spec.stories.sub, `a cut scan asks for a citation: ${cite}`);
  } finally {
    await page.close();
  }
}

/** The rules, and side by side, say when their outcomes come from a check before the specs changed, and stop once they do not. */
async function specStaleRulesChecks(bundle: string): Promise<void> {
  const fresh = fixture<RepoStatus>("status-demo-notes.json");
  const stale = structuredClone(fresh) as Mutable<RepoStatus>;
  stale.check.stale = true;
  let status: RepoStatus = stale;
  const page = await openDemo(bundle, { status: () => status });
  try {
    const places: Array<Record<string, string>> = [{ spec: SPEC, tab: "rules" }, { spec: SPEC, view: "split" }];
    for (const query of places) {
      status = stale;
      await hear(page, fresh.repo.id);
      await follow(page, address(query));
      const line = page.document.body.querySelector("[data-rules-stale]");
      assert(line && !line.hidden && line.textContent === "From a check before the specs changed.", `${JSON.stringify(query)} does not say its outcomes are old`);
      status = fresh;
      await hear(page, fresh.repo.id);
      assert(line.hidden, `${JSON.stringify(query)} still says its outcomes are old after a current check`);
    }
  } finally {
    await page.close();
  }
}

/** A replay address runs the broken rule's run in the simulator, once per visit, and says when it cannot. */
async function specReplayChecks(bundle: string): Promise<void> {
  const broken = fixture<RepoStatus>("status-demo-broken.json");
  const replay = fixture<ReplayPayload>("replay-demo-broken.json");
  const rule = broken.specs[0].rule_status[1];
  const replayAddress = address({ spec: SPEC, tab: "rules", rule: rule.key, replay: replay.seed });
  const replays = (page: Page) => page.sent.filter((item) => item.url.startsWith("/api/console/replay?"));
  const histories = (page: Page) => page.sent.filter((item) => item.url.startsWith("/api/console/simulate?")).map((item) => new URL(item.url, "http://127.0.0.1").searchParams.get("history"));
  const line = (page: Page) => page.document.body.querySelector(".sim-status")?.textContent ?? "";

  // After the rule is fixed, the simulator answers the same steps with the property held.
  let fixedRule = false;
  const replayHeld = (url: URL): Answer => ({ body: { ...(simulation(url).body as Record<string, unknown>), invariants: [{ name: replay.property, kind: "always", holds: true }] } });
  const page = await openDemo(bundle, { status: () => broken, replay: () => ({ body: replay }), answers: (url) => (fixedRule && url.pathname === "/api/console/simulate" ? replayHeld(url) : undefined) });
  try {
    await follow(page, replayAddress);
    await until(() => line(page).includes(replay.message), "the replayed run's status line");
    assert(replays(page).length === 1 && replays(page)[0].headers["x-agent-atlas-token"] === PAGE_TOKEN, `replay was asked ${replays(page).length} times, or without the page token`);
    assert(JSON.stringify(queryOf(replays(page)[0].url)) === JSON.stringify({ repo: "demo-broken", spec: "notes", property: "alwaysBounded", seed: replay.seed }), `replay asked ${replays(page)[0].url}`);
    const asked = histories(page);
    assert(asked.length === 1 && Buffer.from(asked[0] ?? "", "base64url").toString("utf8") === JSON.stringify(replay.history), `the simulator did not start from the replayed run: ${JSON.stringify(asked)}`);
    assert(line(page).startsWith(`${replay.message} Seed ${replay.seed}.`) && textOf(page.document.body, ".sim-history").includes("add"), `the status line reads ${line(page)}`);
    assert(page.document.body.querySelector(".try-panel")?.getAttribute("data-scroll-start") !== null, "a replay address does not arrive at Try it");
    assert(page.document.activeElement.id === "try-title", `a replay address left focus on ${page.document.activeElement.textContent.slice(0, 80)}`);
    await redraw(page);
    await redraw(page);
    assert(replays(page).length === 1 && line(page).startsWith(replay.message), `redraws of the address asked for the replay again (${replays(page).length}) or lost it: ${line(page)}`);
    await until(() => line(page).includes("Quint replayed 3 steps"), "the replayed steps' answer");
    fixedRule = true;
    await redraw(page);
    await until(() => line(page).includes("Every invariant checked holds."), "the run once the rule is fixed");
    assert(!line(page).includes(replay.message), `the replay's claim stayed after the steps held: ${line(page)}`);
  } finally {
    await page.close();
  }

  // Steps the changed spec refuses take the replay's claim with them too.
  let refusing = false;
  const changed = await openDemo(bundle, { status: () => broken, replay: () => ({ body: replay }), answers: (url) => (refusing && url.pathname === "/api/console/simulate" ? { status: 400, body: { status: "error", message: "Step 3, add, is not enabled: canAdd is false in the state before it.", step: 3 } } : undefined) });
  try {
    await follow(changed, replayAddress);
    await until(() => line(changed).includes("Quint replayed 3 steps"), "the replayed steps' answer");
    assert(line(changed).startsWith(replay.message), `the replayed run's status line reads ${line(changed)}`);
    refusing = true;
    await redraw(changed);
    await until(() => line(changed).includes("is not enabled"), "the refused step");
    assert(!line(changed).includes(replay.message), `the replay's claim stayed after the steps were refused: ${line(changed)}`);
  } finally {
    await changed.close();
  }

  // A console without the replay route: Try it opens at the initial state and says why.
  const old = await openDemo(bundle, { status: () => broken });
  try {
    await follow(old, replayAddress);
    const fallback = `Replay needs a newer console: restart it from an up-to-date checkout. Seed ${replay.seed}.`;
    await until(() => line(old).startsWith(fallback), "the fallback line");
    assert(histories(old).every((history) => history === null), `the fallback did not open the initial state: ${JSON.stringify(histories(old))}`);
  } finally {
    await old.close();
  }

  // Any other refusal shows its message with Try again, which asks again.
  let answers = 0;
  const failing = await openDemo(bundle, { status: () => broken, replay: () => (++answers === 1 ? { status: 500, body: { status: "error", message: "Quint stopped before the run ended." } } : { body: replay }) });
  try {
    await follow(failing, replayAddress);
    await until(() => line(failing).includes("Quint stopped before the run ended."), "the replay's error");
    press(failing.document.body.querySelector(".sim-dock"), "Try again");
    await until(() => line(failing).startsWith(replay.message), "the replay asked again");
    assert(replays(failing).length === 2, `Try again asked ${replays(failing).length} times in all`);
  } finally {
    await failing.close();
  }

  // An old address of a rule that holds now: nothing to replay, and nothing asked.
  const held = await openDemo(bundle, { status: () => broken, replay: () => ({ body: replay }) });
  try {
    await follow(held, address({ spec: SPEC, tab: "rules", rule: broken.specs[0].rule_status[2].key, replay: replay.seed }));
    await until(() => line(held).startsWith("This rule is not broken on the last check, so there is nothing to replay."), "the not-broken line");
    assert(replays(held).length === 0, "a rule that holds was replayed");
  } finally {
    await held.close();
  }
}

/** A newer status repaints counts, outcomes and tested marks without replacing the cards, an editor or the frame. */
async function specRepaintChecks(bundle: string): Promise<void> {
  const broken = fixture<RepoStatus>("status-demo-broken.json");
  const fixed = structuredClone(broken) as Mutable<RepoStatus>;
  const spec = fixed.specs[0];
  spec.rule_status[1] = { ...spec.rule_status[1], outcome: "holds", why: "Held on 200 simulated runs of up to 10 steps.", seed: undefined };
  spec.problems = 1;
  spec.waiting = 3;
  spec.label = "1 problem · 5 of 6 hold";
  spec.story_status[0].tested = false;
  spec.stories = { ...spec.stories, tested: 1 };
  fixed.problems = fixed.problems.slice(1);
  fixed.counts.notes = { ...fixed.counts.notes, open: 0, done: 2 };

  let status = broken;
  const page = await openDemo(bundle, { status: () => status });
  try {
    const body = page.document.body;
    const key = broken.specs[0].rule_status[1].key;
    await follow(page, address({ spec: SPEC, tab: "rules" }));
    press(withAttribute(body, "data-rule", key), "Edit");
    await until(() => body.querySelector("textarea.rule-source") !== null, "the rule editor");
    const area = body.querySelector("textarea.rule-source") as FakeTextArea;
    type(area, "### A rule\n\nTyped text.\n");
    area.focus();
    const cards = body.querySelectorAll("[data-rule]");
    // A status of another repository changes nothing here.
    await hear(page, "elsewhere");
    assert(withAttribute(body, "data-outcome-for", key).getAttribute("data-outcome") === "broken" && textOf(body, "[data-review-count]") === "Review 9 changes", "another repository's status repainted this screen");
    status = fixed;
    await hear(page, "demo-broken");
    assert(withAttribute(body, "data-outcome-for", cards[0].getAttribute("data-rule") ?? "").getAttribute("data-outcome") === "holds", "an outcome was not repainted");
    assert(tabLabels(body)[0] === "Problems 1" && tabLabels(body)[1] === "Rules · 1 unsaved" && textOf(body, "[data-review-count]") === "Review 3 changes" && textOf(body, "[data-spec-state]").endsWith("1 problem · 5 of 6 hold"), `the counts were not repainted: ${tabLabels(body).join(", ")}, ${textOf(body, "[data-review-count]")}, ${textOf(body, "[data-spec-state]")}`);
    assert(JSON.stringify(body.querySelectorAll("[data-rule]").map((card) => cards.indexOf(card))) === JSON.stringify(cards.map((_, index) => index)), "a live repaint replaced the rule cards");
    assert(body.querySelector("textarea.rule-source") === area && area.value === "### A rule\n\nTyped text.\n" && page.document.activeElement === area, "a live repaint replaced the open rule editor, lost its text or took its focus");

    // Coverage: tested marks and note counts change; the prototype's frame stays the same element.
    status = broken;
    page.views.forgetStatus("demo-broken");
    await follow(page, address({ spec: SPEC, tab: "coverage" }));
    const frame = body.querySelector("iframe");
    const rows = () => body.querySelectorAll(".story-row").map((row) => textOf(row, ".story-mark"));
    assert(JSON.stringify(rows()) === JSON.stringify(["✓", "✓"]) && textOf(body, "[data-tested-count]") === "2 of 2 tested", `Coverage reads ${rows().join(" ")}`);
    assert(textOf(body, '[data-result-for="spec.notes"]').includes("passed in 220 ms") && textOf(body, "[data-notes-count]") === "1 open · 1 done", "Coverage lost a test result or the note counts");
    press(body.querySelector('li[data-note="n1"]'), "Edit");
    await settle();
    const draft = body.querySelector('li[data-note="n1"] textarea') as FakeTextArea;
    type(draft, "Grey it out, then say why");
    draft.focus();
    status = fixed;
    await hear(page, "demo-broken");
    assert(JSON.stringify(rows()) === JSON.stringify(["○", "✓"]) && textOf(body, "[data-tested-count]") === "1 of 2 tested" && textOf(body, "[data-notes-count]") === "0 open · 2 done", `Coverage was not repainted: ${rows().join(" ")}, ${textOf(body, "[data-notes-count]")}`);
    assert(body.querySelector('li[data-note="n1"] textarea') === draft && draft.value === "Grey it out, then say why" && page.document.activeElement === draft, "a live repaint replaced the note being edited, lost its text or took its focus");
    assert(frame !== null && body.querySelector("iframe") === frame && frame.isConnected, "a live repaint replaced the prototype's frame");
    assert(page.requests.filter((request) => request.startsWith("GET /api/console/prototypes")).length === 1, "a live repaint fetched the prototypes again");
  } finally {
    await page.close();
  }
}

/** do=signoff opens the unchanged confirm once, with Cancel focused, so a stray Enter writes nothing. */
async function specSignOffChecks(bundle: string): Promise<void> {
  const notes = fixture<RepoStatus>("status-demo-notes.json");
  const page = await openDemo(bundle, { status: () => notes });
  try {
    const body = page.document.body;
    await follow(page, "#/spec?do=signoff");
    await until(() => body.querySelector(".dialog-backdrop") !== null, "the sign-off confirm");
    const dialog = body.querySelector(".dialog-backdrop") as FakeElement;
    assert(textOf(dialog, "h2") === "Sign off every pending change?" && dialog.querySelectorAll(".finding-list li").length === 9, `the confirm reads ${dialog.textContent}`);
    const buttons = dialog.querySelectorAll("footer button");
    assert(JSON.stringify(buttons.map((button) => button.textContent)) === JSON.stringify(["Cancel", "Sign off"]) && page.document.activeElement === buttons[0], `the confirm's focus is on ${page.document.activeElement.textContent}`);
    assert(JSON.stringify(queryOf(page.window.location.hash)) === JSON.stringify({ view: "review" }), `do=signoff left the address as ${page.window.location.hash}`);
    assert(textOf(body, ".review-title h2") === "Review 9 changes" && textOf(body, ".review-count") === "No spec/lock.json yet: the first sign-off creates it.", "Review's heading changed");
    assert(textOf(body, ".review-terminal .command-line code") === "cd ~/devel/ci/demo-notes && agentctl review", `Review's command is ${textOf(body, ".review-terminal code")}`);
    press(dialog, "Cancel");
    await settle();
    await redraw(page);
    assert(page.document.body.querySelector(".dialog-backdrop") === null && !page.requests.some((line) => line.startsWith("POST")), "the confirm opened again, or something was written");
  } finally {
    await page.close();
  }
}

/** With no lock and nothing waiting there is nothing to sign: Sign off is off, and its link opens nothing. */
async function specNothingToSignChecks(bundle: string): Promise<void> {
  const none = fixture<RepoStatus>("status-no-specs.json");
  const page = await openDemo(bundle, { status: () => none });
  try {
    const body = page.document.body;
    await follow(page, "#/spec?do=signoff");
    await settle();
    assert(JSON.stringify(queryOf(page.window.location.hash)) === JSON.stringify({ view: "review" }), `do=signoff was not carried out: ${page.window.location.hash}`);
    assert(buttonIn(body, "Sign off").disabled, "Sign off is offered with nothing waiting");
    assert(textOf(body, ".review-count") === "Nothing to sign off yet." && !body.textContent.includes("signed-off fingerprint") && !body.textContent.includes("first sign-off"), `a repository with nothing to sign reads ${textOf(body, ".review")}`);
    assert(body.querySelector(".dialog-backdrop") === null && !page.requests.some((line) => line.startsWith("POST")), "a confirm opened, or something was written");
  } finally {
    await page.close();
  }
}

/** Without spec=, Review covers the repository: no spec is named unless one has changes waiting. */
async function specReviewScopeChecks(bundle: string): Promise<void> {
  const notes = fixture<RepoStatus>("status-demo-notes.json");
  const read = async (findings: Array<Record<string, string>>, check: (body: FakeElement) => void): Promise<void> => {
    const page = await openDemo(bundle, { status: () => notes, review: { lockPresent: true, findings } });
    try {
      await follow(page, "#/spec?view=review");
      check(page.document.body);
    } finally {
      await page.close();
    }
  };
  const contract = { kind: "changed", key: "src/core.ts#add", detail: "src/core.ts#add changed since sign-off" };
  await read([contract], (body) => {
    assert(textOf(body, ".review-title h2") === "Review 1 change" && textOf(body, ".review-count") === "1 change in this repository awaits sign-off.", `a change outside the specs reads ${textOf(body, ".review-count")}`);
    assert(textOf(body, ".review-outside h3") === "Changes in this repository" && textOf(body, ".back-link").endsWith(notes.repo.name), `Review of the repository is headed ${textOf(body, ".review-outside h3")}, back to ${textOf(body, ".back-link")}`);
  });
  await read([contract, { kind: "changed", specFile: SPEC, key: "@document", detail: `${SPEC}: @document changed` }], (body) => {
    assert(textOf(body, ".review-count") === "2 changes in this repository await sign-off; 1 in this spec." && textOf(body, ".back-link").endsWith(notes.specs[0].title), `a waiting spec change reads ${textOf(body, ".review-count")}, back to ${textOf(body, ".back-link")}`);
  });
}

/** A repository without literate specs shows itself, and New spec where the rules would be. */
async function specRepositoryChecks(bundle: string): Promise<void> {
  const none = fixture<RepoStatus>("status-no-specs.json");
  const page = await openDemo(bundle, { status: () => none });
  try {
    await follow(page, "#/spec?tab=rules");
    const body = page.document.body;
    assert(textOf(body, "h1") === none.repo.name && textOf(body, ".spec-summary p") === "No literate specs yet", `a repository without specs is headed ${textOf(body, ".spec-head")}`);
    assert(JSON.stringify(tabLabels(body)) === JSON.stringify(["Problems", "Rules", "Coverage"]), `the tabs read ${JSON.stringify(tabLabels(body))}`);
    assert(body.querySelector('[data-focus="new-spec"]')?.getAttribute("href") === "#/home?do=new-spec", "the Rules tab does not lead to New spec");
    assert(body.querySelector("[data-review-count]")?.hidden === true && body.querySelector('[data-focus="edit-source"]') === null, "there is something to review or edit in a repository without specs");
  } finally {
    await page.close();
  }
}

/** A status or specs payload that does not load says so; the rules and Review still draw from the specs. */
async function specLoadFailureChecks(bundle: string): Promise<void> {
  const broken = fixture<RepoStatus>("status-demo-broken.json");
  const noStatus = await openDemo(bundle, { status: () => broken, answers: (url) => (url.pathname === "/api/console/status" ? missing(url) : undefined) });
  try {
    await follow(noStatus, address({ spec: SPEC, tab: "rules" }));
    const body = noStatus.document.body;
    const failure = textOf(body, ".load-failure");
    assert(failure.includes("The status of this repository did not load.") && failure.includes("./bin/agent-atlas --open") && failure.includes("Try again"), `a status that does not load reads ${failure}`);
    const marks = body.querySelectorAll("[data-outcome-for]");
    assert(marks.length === 6 && marks.every((mark) => mark.getAttribute("data-outcome") === "unchecked") && body.querySelectorAll("[data-why-for]").every((why) => why.hidden), "the rules claim outcomes without a status");
    await follow(noStatus, address({ spec: SPEC, view: "review" }));
    assert(textOf(noStatus.document.body, ".review-title h2") === "Review 9 changes", "Review does not draw without a status");
  } finally {
    await noStatus.close();
  }

  // Without a status the problems are unknown: the specs' load issues still show, nothing
  // claims there is nothing to fix, and a status that arrives later draws the tab again.
  let answering = false;
  const issue = { file: SPEC, path: "", message: "A rule has no Quint block.", line: 31 };
  const unknown = await openDemo(bundle, { status: () => broken, answers: (url) => (url.pathname === "/api/console/status" && !answering ? missing(url) : url.pathname === "/api/console/specs" ? { body: { ...demoPayload(broken), issues: [issue] } } : undefined) });
  try {
    const body = unknown.document.body;
    await follow(unknown, address({ spec: SPEC, tab: "problems" }));
    const text = textOf(body, ".problems");
    assert(text.includes("Other problems are unknown until the status loads.") && text.includes("A rule has no Quint block.") && !text.includes("Nothing to fix"), `Problems without a status reads ${text}`);
    answering = true;
    await unknown.views.loadStatus("demo-broken");
    await settle();
    const known = textOf(body, ".problems");
    assert(!known.includes("unknown until") && body.querySelectorAll("article.problem").length === broken.problems.length, `Problems did not draw again from the status: ${known}`);
  } finally {
    await unknown.close();
  }
  const clean = fixture<RepoStatus>("status-demo-notes.json");
  const silent = await openDemo(bundle, { status: () => clean, answers: (url) => (url.pathname === "/api/console/status" ? missing(url) : undefined) });
  try {
    await follow(silent, address({ spec: SPEC, tab: "problems" }));
    const text = textOf(silent.document.body, ".problems");
    assert(text.includes("Problems are unknown until the status loads.") && !text.includes("Nothing to fix") && !text.includes("Other problems"), `Problems without a status reads ${text}`);
  } finally {
    await silent.close();
  }

  const noSpecs = await openDemo(bundle, { status: () => broken, answers: (url) => (url.pathname === "/api/console/specs" ? { status: 500, body: { status: "error", message: "The specs could not be read." } } : undefined) });
  try {
    await follow(noSpecs, address({ spec: SPEC }));
    const failure = textOf(noSpecs.document.body, ".load-failure");
    assert(failure.includes("The specs of this repository did not load.") && failure.includes("The specs could not be read.") && failure.includes("Try again"), `specs that do not load read ${failure}`);
  } finally {
    await noSpecs.close();
  }
}

/** Every old Specs address reads as the Spec screen's: its lens as a tab or a view. */
async function specLegacyChecks(bundle: string): Promise<void> {
  const rows = fixture<Array<{ from: string; to: string }>>("redirects.json").filter((row) => row.from.startsWith("#/specs"));
  assert(rows.length >= 8, `redirects.json holds ${rows.length} old Specs addresses`);
  const page = await openDemo(bundle, { status: () => fixture<RepoStatus>("status-demo-notes.json") });
  try {
    const sorted = (params: URLSearchParams) => JSON.stringify([...params].sort(([a], [b]) => a.localeCompare(b)));
    for (const row of rows) {
      const read = page.views.fromLegacy(new URLSearchParams(row.from.split("?")[1] ?? ""));
      const expected = new URLSearchParams(row.to.split("?")[1] ?? "");
      assert(sorted(read) === sorted(expected), `${row.from} reads as ${read.toString()}, not ${expected.toString()}`);
    }
  } finally {
    await page.close();
  }
}

/** A save from the source editor keeps the line endings the file has, whatever the editor's text uses. */
async function specSaveLineEndingChecks(): Promise<void> {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "ci-spec-save-")));
  const saved = process.env.CI_ROOT;
  process.env.CI_ROOT = workspace;
  try {
    for (const [repo, eol, sent] of [["crlfdemo", "\r\n", "\n"], ["lfdemo", "\n", "\r\n"]] as const) {
      mkdirSync(join(workspace, repo, ".git"), { recursive: true });
      mkdirSync(join(workspace, repo, "spec"));
      const path = join(workspace, repo, "spec", "notes.md");
      writeFileSync(path, NOTES_SPEC.replace(/\n/gu, eol));
      const source = await specSource(repo, "spec/notes.md");
      assert(source.status === 200 && source.body.content === NOTES_SPEC.replace(/\n/gu, eol), `${repo}: the spec source is not the file`);
      // The source editor sends the textarea's text: one edit, and LF line endings (or, from
      // another client, CRLF ones).
      const edited = NOTES_SPEC.replace("grows the count by one", "grows the count by exactly one");
      assert(edited !== NOTES_SPEC, "the sample spec lost the line the edit changes");
      const answer = await saveSpec(repo, "spec/notes.md", edited.replace(/\n/gu, sent), source.body.base);
      const after = readFileSync(path, "utf8");
      assert(answer.status === 200 && after === edited.replace(/\n/gu, eol), `${repo}: a save changed the file's line endings or more than the edit: ${JSON.stringify(after.slice(0, 60))}`);
      const reread = await specSource(repo, "spec/notes.md");
      assert(answer.body.base === specTextHash(after) && reread.body.base === answer.body.base, `${repo}: the saved spec's hash is not the hash of the file`);
    }
  } finally {
    if (saved === undefined) delete process.env.CI_ROOT;
    else process.env.CI_ROOT = saved;
    rmSync(workspace, { recursive: true, force: true });
  }
}

export async function specConsoleViewChecks(): Promise<void> {
  await specSaveLineEndingChecks();
  const dir = mkdtempSync(join(tmpdir(), "ci-console-views-"));
  try {
    const bundle = bundleViews(dir);
    await noteEditChecks(bundle);
    await supersededRenderChecks(bundle);
    await crlfSourceLensChecks(bundle);
    await specTabChecks(bundle);
    await specProblemChecks(bundle);
    await specRuleChecks(bundle);
    await specCitationCutChecks(bundle);
    await specStaleRulesChecks(bundle);
    await specCitationChecks(bundle);
    await specReplayChecks(bundle);
    await specRepaintChecks(bundle);
    await specSignOffChecks(bundle);
    await specNothingToSignChecks(bundle);
    await specReviewScopeChecks(bundle);
    await specRepositoryChecks(bundle);
    await specLoadFailureChecks(bundle);
    await specLegacyChecks(bundle);
    await frameRetentionChecks(await bundleViewsWithFrames(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
