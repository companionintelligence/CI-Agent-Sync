// The Specs view's lenses as the page runs them. The console's sources are bundled with esbuild,
// as `npm run build` bundles them, and loaded into a small stand-in for the browser: a document
// that builds, mounts and focuses elements, a window that carries frame messages, and a fetch
// that answers from each check's own payloads. They cover what only shows in the page: a note
// being edited keeps its text through redraws, a Specs render that a repository switch replaced
// acts on nothing, and the Source lens treats a CRLF spec as the text it is. The spec save that
// keeps a file's line endings runs against a scratch workspace.

import { build, buildSync } from "esbuild";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { saveSpec, specSource, specTextHash } from "./console-api.ts";
import { ROOT } from "./core.ts";
import { COMMENT_MESSAGE, type PrototypeNote } from "./prototype-notes.ts";
import { NOTES_SPEC } from "./spec-rule-edit.test.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// ── a stand-in DOM: enough of it for the Specs view ────────────────────────────────────────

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
  specsView(params: URLSearchParams): Promise<unknown>;
  hasSourceDraft(repo: string, file: string): boolean;
  chooseRepo(id: string): void;
  store: { repo: string; repos: unknown[] };
};

const ENTRY = [
  'export { specsView } from "./web/console/src/views/specs.ts";',
  'export { hasSourceDraft } from "./web/console/src/views/source-editor.ts";',
  'export { chooseRepo, store } from "./web/console/src/store.ts";',
].join("\n");

/**
 * The same bundle with the Prototypes lens's frame registry exported, so a check can count the
 * frames it keeps. The console's own sources are not changed.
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

/** The Specs view and the store, bundled for the browser as the console build bundles them. */
function bundleViews(dir: string): string {
  const result = buildSync({ stdin: { contents: ENTRY, resolveDir: ROOT, sourcefile: "spec-console-views-entry.ts", loader: "ts" }, bundle: true, format: "esm", platform: "browser", target: "es2022", write: false, logLevel: "silent" });
  const file = join(dir, "spec-console-views.mjs");
  writeFileSync(file, result.outputFiles[0].text);
  return file;
}

type Answer = { status?: number; body: unknown };
type Serve = (url: URL) => Answer | Promise<Answer>;
type Page = { document: FakeDocument; window: FakeWindow; requests: string[]; views: Views; close(): Promise<void> };

let pages = 0;

/** A page with its own document, window, storage and server, and its own copy of the console. */
async function openPage(bundle: string, serve: Serve): Promise<Page> {
  const document = new FakeDocument();
  const window = new FakeWindow();
  const requests: string[] = [];
  const items = new Map<string, string>();
  const fetch = async (input: string, init?: { method?: string }): Promise<Response> => {
    requests.push(`${init?.method ?? "GET"} ${input}`);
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
    return { document, window, requests, views, close: async () => { await settle(); restore(); } };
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
  const view = (await page.views.specsView(params)) as FakeElement;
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

/** The Prototypes lens's Comment mode toggle, focused and clicked. */
function toggleCommentMode(body: FakeElement): void {
  const mode = body.querySelector("button[aria-pressed]");
  assert(mode !== null, "the Prototypes lens has no Comment mode toggle");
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
  assert(frame instanceof FakeIFrame && frame.contentWindow !== null, "the Prototypes lens on the page has no frame");
  page.window.dispatch("message", { source: frame.contentWindow, origin: "null", data: { type: COMMENT_MESSAGE, selector, text: "Landing", x: 0.25, y: 0.4 } });
  return body.querySelector(".proto-composer")?.textContent.includes(`New note on ${selector}`) ?? false;
}

// ── the checks ─────────────────────────────────────────────────────────────────────────────

/** A note being edited keeps its text when the lens redraws or the view is drawn again. */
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
    const params = new URLSearchParams("lens=prototypes");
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

    // The lens redraws: another note is marked done, then comment mode goes on.
    press(item("n2"), "Mark done");
    await settle();
    assert(editor("n1")?.value === typed, `marking another note done put back the saved text of the note being edited: "${editor("n1")?.value}"`);
    toggleCommentMode(body);
    await settle();
    assert(editor("n1")?.value === typed, "turning comment mode on put back the saved text of the note being edited");

    // A point from the frame opens the composer, which keeps focus; the editor keeps its text.
    const frame = body.querySelector("iframe");
    assert(frame instanceof FakeIFrame, "the lens has no frame");
    frame.focus();
    assert(pointOpensComposer(page, "h1#hdr"), "a point from the frame did not open the composer");
    await settle();
    assert(editor("n1")?.value === typed, "a point from the frame put back the saved text of the note being edited");
    assert(page.document.activeElement === body.querySelector(".proto-composer textarea"), "the note's editor took focus from the new note's composer");

    // The view is drawn again (a check that starts or ends does that): the editor opens with the
    // text and, as it had focus, gets it back with the caret where it was.
    area = open("n1");
    area.focus();
    type(area, `${typed}!`);
    area.setSelectionRange(4, 9);
    await show(page, params);
    area = editor("n1");
    assert(area !== null && area.value === `${typed}!`, `drawing the view again closed the note's editor or lost its text: ${JSON.stringify(area?.value)}`);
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

/** A Specs render that a newer one replaced acts on no repository, and comment mode stays with the frame on screen. */
async function supersededRenderChecks(bundle: string): Promise<void> {
  // The Review lens: alpha's specs arrive after beta was picked and drawn.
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
      const params = new URLSearchParams("lens=review");
      page.views.store.repos = [repoRow("alpha"), repoRow("beta")];
      page.views.chooseRepo("alpha");
      const late = page.views.specsView(params);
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
      assert(line.includes("alpha-lock") && line.includes("sign-off of alpha") && !line.includes("beta"), `alpha's Review lens shows another repository's sign-off: ${line}`);
      assert(page.document.body.querySelector(".diff-line.add")?.textContent.includes("alpha now"), "alpha's Review lens shows another repository's diff");
    } finally {
      await page.close();
    }
  }

  // The Prototypes lens, held back first by the specs, then by the prototypes, then a render of
  // the same repository that finishes after a newer one: in each, the frame on screen keeps
  // comment mode.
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
      const params = new URLSearchParams("lens=prototypes");
      page.views.store.repos = [repoRow("alpha"), repoRow("beta")];
      page.views.chooseRepo(hold === "same repository" ? "beta" : "alpha");
      const late = page.views.specsView(params);
      if (hold !== "specs") await until(() => page.requests.some((line) => line.startsWith("GET /api/console/prototypes")), "the first render's prototype request");
      page.views.chooseRepo("beta");
      await show(page, params);
      held.release();
      await late;
      await settle();
      assert(pointOpensComposer(page, "h1#hdr"), `held back by ${hold}: comment mode in the frame on screen was taken by a lens that is not on the page`);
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

/** The Source lens on a CRLF spec: undoing an edit leaves no draft, so no change to the file looks like a conflict. */
/**
 * Moving between the Prototypes lens and another lens keeps only the frame on screen: a lens
 * left behind does not stay registered, with its frame and payload, until a message comes.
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
      await show(page, new URLSearchParams("lens=prototypes"));
      await show(page, new URLSearchParams("lens=review"));
    }
    await show(page, new URLSearchParams("lens=prototypes"));
    const onPage = [...frames].filter((item) => item.frame.isConnected).length;
    assert(onPage === 1, `the Prototypes lens on screen has ${onPage} registered frames on the page`);
    assert(frames.size === 1, `eleven visits to the Prototypes lens left ${frames.size} frames registered, ${frames.size - onPage} of them off the page`);
    assert(pointOpensComposer(page, "button.primary"), "the frame on screen lost comment mode after the lens was rebuilt");
  } finally {
    await page.close();
  }
}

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
    const params = new URLSearchParams({ spec: "spec/notes.md", lens: "source" });
    const editor = (): FakeTextArea => body.querySelector("textarea.source-editor") as FakeTextArea;
    const status = (): string => body.querySelector(".source-bar span")?.textContent ?? "";
    const drafted = (): boolean => page.views.hasSourceDraft("demo", "spec/notes.md");
    await show(page, params);

    let area = editor();
    type(area, `${area.value}x`);
    assert(drafted() && status().includes("unsaved changes"), `an edit of a CRLF spec made no draft: ${status()}`);
    type(area, area.value.slice(0, -1));
    assert(!drafted() && !status().includes("unsaved changes"), `undoing the only edit of a CRLF spec still reads as unsaved: ${status()}`);

    // A rule is saved from the Stories lens while an edit is open, and the edit is then undone:
    // the draft has no edits of its own, so drawing the lens again shows the file as it is now.
    type(area, `${area.value}x`);
    file = { content: first.replace("Keeps notes.", "Keeps every note."), base: "hash-2" };
    await show(page, params);
    assert(body.querySelector('.source-notice-slot [role="alert"]') !== null, "an edit made before the file changed shows no warning");
    area = editor();
    type(area, area.value.slice(0, -1));
    await show(page, params);
    area = editor();
    assert(body.querySelector('.source-notice-slot [role="alert"]') === null && !buttonIn(body, "Save spec").disabled, "an undone edit of a CRLF spec still blocks Save as if the file had changed under it");
    assert(area.value === file.content.replace(/\r\n/gu, "\n") && !drafted(), "the Source lens kept the old text of a CRLF spec instead of showing the file");
  } finally {
    await page.close();
  }
}

/** A Source save keeps the line endings the file has, whatever the editor's text uses. */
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
      // The Source lens sends the textarea's text: one edit, and LF line endings (or, from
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
    await frameRetentionChecks(await bundleViewsWithFrames(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
