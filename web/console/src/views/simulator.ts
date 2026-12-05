// The simulator dock of Try it, on the Spec screen's Rules tab: step through a spec's state
// machine and watch the state, the invariants and the goals change. Quint does the work on the
// server, which keeps no session: the dock keeps the history and sends all of it with every
// request, so Back is the same history without its last step.
//
// The Spec screen builds a new dock whenever it redraws. The history, the last answer and the
// request in flight belong to the spec, not to one dock, so a redraw never loses a step: the
// answer is drawn into every dock of that spec still on the page. A run known already, such as
// a replayed one, starts the simulation anew (startSimulation), and while one is fetched the
// docks wait for it (awaitSimulation).
//
// For keyboard and screen-reader use, a dock keeps its heading and its status line, a live
// region that reports each answer, for as long as it lives, and changes only their text. While
// a request runs, its controls stay where they are, marked aria-disabled, so focus stays put.
// When the answer redraws them, focus goes back to the same control, or to the status line when
// that control is gone.

import { commandLine, h, mount, pill, type Child } from "../dom.ts";
import { TOKEN, type LiterateSpec } from "../api.ts";
import { asRequest, refusalSaid, signedOut, strayAnswer } from "../hub.ts";

type SimNode =
  | { kind: "bool"; value: boolean }
  | { kind: "int" | "str"; value: string }
  | { kind: "list" | "set" | "tuple"; items: SimNode[] }
  | { kind: "map"; entries: [SimNode, SimNode][] }
  | { kind: "record"; fields: [string, SimNode][] }
  | { kind: "variant"; tag: string; value?: SimNode };

type SimCandidate = { args: unknown[]; label: string };
type SimEvent = {
  name: string;
  params: { name: string; type: string }[];
  guard?: string;
  ruleKey?: string;
  unsupported?: string;
  candidates?: number;
  enabled?: SimCandidate[];
  more?: number;
};
type SimProperty = { name: string; kind: "always" | "step" | "sometimes" | "leadsTo"; ruleKey?: string; holds: boolean | null; note?: string };
type SimStep = { event: string; args: unknown[]; label: string; ruleKey?: string };
type Simulation = {
  status: "ok" | "unavailable" | "error";
  message?: string;
  detail?: string;
  step?: number;
  machine?: boolean;
  quint?: { available: boolean; install?: string };
  max_steps?: number;
  stateType?: string | null;
  steps?: SimStep[];
  state?: SimNode;
  invariants?: SimProperty[];
  goals?: SimProperty[];
  events?: SimEvent[];
  duration_ms?: number;
};

/** A step as the request carries it: the event, then its arguments. */
type Move = [string, ...unknown[]];

/** One dock on the page. */
type View = {
  readonly host: HTMLElement;
  /** Rebuild everything from the spec's simulation. */
  readonly draw: () => void;
  /** Mark the controls busy or idle and update the status line, rebuilding nothing. */
  readonly busy: () => void;
};

/** One spec's simulation, shared by every dock that shows it. */
type SpecSimulation = {
  /** The spec's module, as the last dock built for it names it. */
  module: string;
  history: Move[];
  result?: Simulation;
  /** The state before the last step, to mark what the step changed. */
  previous?: SimNode;
  /** The last request's failure, with the history it asked for; `again` retries something else, such as a replay. */
  error?: { message: string; detail?: string; attempt: Move[]; retry: boolean; again?: () => void };
  /** The history the request in flight replays. */
  inflight?: Move[];
  /** Raised each time the simulation starts anew, so what answers an earlier start is dropped. */
  turn: number;
  /** The turn the last request began in. */
  asked?: number;
  /** What a run from elsewhere says in the status line while the dock shows that run; `broke` names the property it broke. */
  note?: { text: string; history: Move[]; broke?: string };
  /** The status line while a run is fetched for the docks, which start no request meanwhile. */
  waiting?: string;
  /** A dock was built while a request ran: ask again once it lands, as the spec may have changed. */
  stale: boolean;
  /** Branches of the state tree someone closed (or opened, past the default depth). */
  toggled: Set<string>;
  views: View[];
};

/** Each spec's simulation, by repository and file, so a redraw of the view keeps the history. */
const simulations = new Map<string, SpecSimulation>();
let dockIds = 0;

/** Lists, sets and maps show this many members before a count of the rest. */
const MEMBERS = 100;
/** Branches deeper than this start closed. */
const OPEN_DEPTH = 2;

function base64url(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

/**
 * A GET like api.get, but the body of a refusal is kept: the dock shows its message and Quint's
 * output. The route runs Quint, so it needs the page token, as a local action does.
 */
async function fetchSimulation(repo: string, spec: string, history: Move[]): Promise<{ status: number; body: Simulation }> {
  const query = new URLSearchParams({ repo, spec });
  if (history.length) query.set("history", base64url(JSON.stringify(history)));
  const response = await fetch(`/api/console/simulate?${query.toString()}`, { headers: asRequest({ accept: "application/json", "x-agent-atlas-token": TOKEN }), cache: "no-store" });
  // Hub mode: an ended session leaves for sign-in.
  if (signedOut(response)) return { status: response.status, body: { status: "error", message: "Sign in required" } };
  const text = await response.text();
  try {
    const body = JSON.parse(text) as Simulation;
    if (body.message) body.message = refusalSaid(response.status, body.message);
    return { status: response.status, body };
  } catch {
    return { status: response.status, body: { status: "error", message: strayAnswer(response, text) } };
  }
}

const sameHistory = (a: Move[] | undefined, b: Move[] | undefined): boolean => a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b);

// ── the state tree ──────────────────────────────────────────────────────────────────

function scalar(node: SimNode): string | undefined {
  if (node.kind === "bool") return String(node.value);
  if (node.kind === "int") return node.value;
  if (node.kind === "str") return JSON.stringify(node.value);
  if (node.kind === "variant" && node.value === undefined) return node.tag;
  return undefined;
}

/** A value on one line when it is short, such as { id: 1, archived: true }; otherwise undefined. */
function inline(node: SimNode, budget = 64): string | undefined {
  const plain = scalar(node);
  if (plain !== undefined) return plain.length <= budget ? plain : undefined;
  const join = (parts: (string | undefined)[], open: string, close: string): string | undefined => {
    if (parts.some((part) => part === undefined)) return undefined;
    const text = `${open}${parts.join(", ")}${close}`;
    return text.length <= budget ? text : undefined;
  };
  switch (node.kind) {
    case "list":
      return node.items.length > 8 ? undefined : join(node.items.map((item) => inline(item, budget)), "[", "]");
    case "set":
      return node.items.length > 8 ? undefined : join(node.items.map((item) => inline(item, budget)), "Set(", ")");
    case "tuple":
      return join(node.items.map((item) => inline(item, budget)), "(", ")");
    case "map":
      return node.entries.length > 6 ? undefined : join(node.entries.map(([key, value]) => { const k = inline(key, budget); const v = inline(value, budget); return k === undefined || v === undefined ? undefined : `${k} -> ${v}`; }), "Map(", ")");
    case "record":
      return node.fields.length > 6 ? undefined : join(node.fields.map(([name, value]) => { const v = inline(value, budget); return v === undefined ? undefined : `${name}: ${v}`; }), "{ ", " }");
    case "variant":
      return node.value === undefined ? node.tag : join([inline(node.value, budget)], `${node.tag}(`, ")");
    default:
      return undefined;
  }
}

function summary(node: SimNode): string {
  switch (node.kind) {
    case "list":
      return `List · ${node.items.length} item${node.items.length === 1 ? "" : "s"}`;
    case "set":
      return `Set · ${node.items.length} member${node.items.length === 1 ? "" : "s"}`;
    case "tuple":
      return `Tuple · ${node.items.length}`;
    case "map":
      return `Map · ${node.entries.length} entr${node.entries.length === 1 ? "y" : "ies"}`;
    case "record":
      return `Record · ${node.fields.length} field${node.fields.length === 1 ? "" : "s"}`;
    case "variant":
      return node.tag;
    default:
      return node.kind;
  }
}

function children(node: SimNode, path: string): { label: string; node: SimNode; path: string }[] {
  switch (node.kind) {
    case "record":
      return node.fields.map(([name, value]) => ({ label: name, node: value, path: `${path}.${name}` }));
    case "list":
    case "tuple":
      return node.items.map((item, index) => ({ label: `[${index}]`, node: item, path: `${path}[${index}]` }));
    case "set":
      return node.items.map((item) => ({ label: "•", node: item, path: `${path}{${JSON.stringify(item)}}` }));
    case "map":
      return node.entries.map(([key, value]) => ({ label: `${inline(key, 40) ?? summary(key)} ->`, node: value, path: `${path}<${JSON.stringify(key)}>` }));
    case "variant":
      return node.value === undefined ? [] : [{ label: node.tag, node: node.value, path: `${path}(${node.tag})` }];
    default:
      return [];
  }
}

/** Every path of a tree with the value there, to compare two states. */
function signatures(node: SimNode, path = "", out = new Map<string, string>()): Map<string, string> {
  out.set(path, JSON.stringify(node));
  for (const child of children(node, path)) signatures(child.node, child.path, out);
  return out;
}

type TreeContext = { sim: SpecSimulation; before?: Map<string, string>; budget: { left: number } };

function changed(ctx: TreeContext, path: string, node: SimNode): boolean {
  return ctx.before !== undefined && ctx.before.get(path) !== JSON.stringify(node);
}

function changeMark(): HTMLElement {
  return h("span", { class: "sim-sr" }, " (changed by the last step)");
}

function treeNode(label: string, node: SimNode, path: string, depth: number, ctx: TreeContext): HTMLElement {
  ctx.budget.left -= 1;
  const isChanged = changed(ctx, path, node);
  const text = inline(node);
  if (text !== undefined) {
    return h("div", { class: `sim-leaf${isChanged ? " sim-changed" : ""}` }, h("span", { class: "sim-key" }, label), " ", h("code", { class: `sim-value kind-${node.kind}` }, text), isChanged ? changeMark() : null);
  }
  const open = depth < OPEN_DEPTH !== ctx.sim.toggled.has(path);
  const kids = children(node, path);
  const shown = kids.slice(0, MEMBERS);
  const details = h(
    "details",
    { class: "sim-branch", open },
    h("summary", { class: isChanged ? "sim-changed" : "", "data-focus": `branch:${path}` }, h("span", { class: "sim-key" }, label), " ", h("span", { class: "sim-type" }, summary(node)), isChanged ? changeMark() : null),
    h(
      "div",
      { class: "sim-children" },
      shown.map((child) => (ctx.budget.left > 0 ? treeNode(child.label, child.node, child.path, depth + 1, ctx) : null)),
      kids.length > shown.length || ctx.budget.left <= 0 ? h("p", { class: "muted small" }, `Not all of it is shown: ${kids.length} in all.`) : null,
    ),
  );
  details.addEventListener("toggle", () => {
    const wanted = depth < OPEN_DEPTH;
    if (details.open === wanted) ctx.sim.toggled.delete(path);
    else ctx.sim.toggled.add(path);
  });
  return details;
}

function stateTree(state: SimNode, sim: SpecSimulation): HTMLElement {
  const ctx: TreeContext = { sim, budget: { left: 600 }, ...(sim.previous ? { before: signatures(sim.previous) } : {}) };
  const top = state.kind === "record" ? state.fields.map(([name, value]) => treeNode(name, value, `.${name}`, 0, ctx)) : [treeNode("state", state, "", 0, ctx)];
  return h("div", { class: "sim-tree" }, top);
}

/** Every variant tag in the state: the modes the graph can mark. */
function tags(node: SimNode, out = new Set<string>()): Set<string> {
  if (node.kind === "variant") out.add(node.tag);
  for (const child of children(node, "")) tags(child.node, out);
  return out;
}

// ── the dock ────────────────────────────────────────────────────────────────────────

/** Mark the last step's event, the modes in the state and the goals reached on the graph. */
function markGraph(frame: Element | null, sim: SpecSimulation): void {
  const graph = frame?.querySelector(".state-graph");
  if (!graph) return;
  const result = sim.result?.status === "ok" ? sim.result : undefined;
  const last = result?.steps?.at(-1)?.event;
  const modes = result?.state ? tags(result.state) : new Set<string>();
  const reached = new Set((result?.goals ?? []).filter((goal) => goal.holds === true).map((goal) => goal.name));
  for (const item of graph.querySelectorAll<SVGElement>("[data-event]")) {
    const on = item.dataset.event === last;
    item.classList.toggle("sim-last", on);
    if (on) item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
  }
  for (const item of graph.querySelectorAll<SVGElement>("[data-mode]")) item.classList.toggle("sim-current", modes.has(item.dataset.mode ?? ""));
  for (const item of graph.querySelectorAll<SVGElement>("[data-goal]")) item.classList.toggle("sim-reached", reached.has(item.dataset.goal ?? ""));
}

function seconds(ms: number | undefined): string {
  return ms === undefined ? "" : ` in ${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

function headline(sim: SpecSimulation): string {
  if (sim.result?.status !== "ok") return "Step through the spec";
  const steps = sim.result.steps ?? [];
  return steps.length ? `Step ${steps.length} · ${steps[steps.length - 1].label}` : "Initial state";
}

const spinner = (): HTMLElement => h("span", { class: "sim-spinner", "aria-hidden": "true" });

/**
 * What the status line says: the run being fetched, the request in flight, the last failure, or
 * the last answer, with the note of a run from elsewhere while the dock shows that run.
 */
function statusLine(sim: SpecSimulation): Child[] {
  if (sim.waiting !== undefined) return [spinner(), sim.waiting];
  const note = sim.note && sameHistory(sim.inflight ?? sim.history, sim.note.history) ? `${sim.note.text} ` : "";
  if (sim.inflight) {
    const pending = sim.inflight.length;
    return [note, spinner(), pending ? `Replaying ${pending} step${pending === 1 ? "" : "s"} with Quint…` : "Evaluating the initial state with Quint…"];
  }
  const result = sim.result;
  if (sim.error) return [note, h("strong", null, sim.error.message), result?.status === "ok" ? " The state below is the one before that request." : ""];
  if (!result) return [note];
  if (result.status === "unavailable" || result.machine === false) return [note, result.message ?? ""];
  const failing = (result.invariants ?? []).filter((item) => item.holds === false);
  const steps = result.steps?.length ?? 0;
  const ran = steps ? `Quint replayed ${steps} step${steps === 1 ? "" : "s"}${seconds(result.duration_ms)}.` : `Quint evaluated the initial state${seconds(result.duration_ms)}.`;
  if (failing.length) return [note, ran, " ", h("strong", null, `${failing.length} invariant${failing.length === 1 ? " fails" : "s fail"}: ${failing.map((item) => item.name).join(", ")}.`)];
  return [note, `${ran} ${(result.invariants ?? []).some((item) => item.holds === true) ? "Every invariant checked holds." : ""}`];
}

function propertyList(items: SimProperty[], goals: boolean, onPick: (key: string) => void): HTMLElement {
  if (!items.length) return h("p", { class: "muted small" }, "None declared.");
  return h(
    "ul",
    { class: "sim-checks" },
    items.map((item) => {
      const tone = item.holds === null ? "muted" : item.holds ? "ok" : goals ? "muted" : "error";
      const label = item.holds === null ? (item.kind === "leadsTo" ? "whole runs" : "not checked") : goals ? (item.holds ? "reached" : "not yet") : item.holds ? "holds" : "fails";
      const glyph = goals ? (item.kind === "leadsTo" ? "↝" : "⚑") : item.holds === false ? "✗" : item.holds ? "✓" : "∀";
      return h(
        "li",
        { class: `sim-check tone-${tone}` },
        h("span", { class: "sim-glyph", "aria-hidden": "true" }, glyph),
        item.ruleKey ? h("button", { class: "link-button", type: "button", title: "Open the rule", "data-focus": `rule:${item.name}`, onclick: () => onPick(item.ruleKey!) }, item.name) : h("span", null, item.name),
        pill(label, tone, item.note),
        item.note && item.holds === null ? h("small", null, item.note) : null,
      );
    }),
  );
}

/** A control that starts a request. While one runs, it stays focusable, marked aria-disabled, and does nothing. */
function actionButton(props: Record<string, unknown>, ...content: Child[]): HTMLButtonElement {
  return h("button", { type: "button", "data-sim-action": "", ...props }, ...content);
}

function eventList(sim: SpecSimulation, events: SimEvent[], apply: (move: Move) => void): HTMLElement {
  const full = sim.result?.max_steps !== undefined && sim.history.length >= sim.result.max_steps;
  if (!events.length) return h("p", { class: "muted small" }, "No events declared.");
  return h(
    "div",
    { class: "sim-events" },
    full ? h("p", { class: "muted small" }, `The simulator replays at most ${sim.result!.max_steps} steps; go back or reset to continue.`) : null,
    events.map((event) => {
      const signature = event.params.length ? `(${event.params.map((param) => `${param.name}: ${param.type}`).join(", ")})` : "";
      if (event.unsupported) return h("div", { class: "sim-event off" }, h("code", null, event.name, signature), h("small", null, `Not simulated: ${event.unsupported}.`));
      const enabled = event.enabled ?? [];
      const buttons = enabled.map((candidate) =>
        actionButton({ class: "sim-fire", "data-focus": `fire:${candidate.label}`, disabled: full, onclick: () => apply([event.name, ...candidate.args]) }, candidate.label),
      );
      const why = event.guard ? `${event.guard} is false${event.params.length ? ` for every candidate (${event.candidates ?? 0} tried)` : ""}` : "no candidate";
      return h(
        "div",
        { class: `sim-event${enabled.length ? "" : " off"}` },
        event.params.length || !enabled.length ? h("code", null, event.name, signature) : null,
        enabled.length ? h("div", { class: "sim-fires" }, buttons) : h("small", null, `Not enabled: ${why}.`),
        event.more ? h("small", null, `and ${event.more} more enabled`) : null,
      );
    }),
  );
}

function historyList(sim: SpecSimulation, goTo: (length: number) => void): HTMLElement {
  const steps = sim.result?.steps ?? [];
  const rows: Child[] = [h("li", steps.length ? null : { "aria-current": "step" }, steps.length ? actionButton({ class: "link-button", "data-focus": "history:0", onclick: () => goTo(0) }, "initial") : h("strong", null, "initial"))];
  steps.forEach((step, index) => {
    const current = index === steps.length - 1;
    rows.push(h("li", current ? { "aria-current": "step" } : null, current ? h("strong", null, step.label) : actionButton({ class: "link-button", title: `Go back to step ${index + 1}`, "data-focus": `history:${index + 1}`, onclick: () => goTo(index + 1) }, step.label)));
  });
  return h("ol", { class: "sim-history", start: "0" }, rows);
}

/** Quint's output and a retry, under the status line that names the failure. */
function errorBox(sim: SpecSimulation, retry: () => void): HTMLElement | null {
  const error = sim.error;
  if (!error || (!error.detail && !error.retry)) return null;
  return h(
    "div",
    { class: "sim-error" },
    error.detail ? h("details", null, h("summary", { "data-focus": "detail" }, "Quint's output"), h("pre", null, error.detail)) : null,
    error.retry ? actionButton({ class: "secondary-button", "data-focus": "retry", onclick: retry }, "Try again") : null,
  );
}

/** Which control of a dock has focus, so a redraw can focus the same one. */
function focusKey(host: HTMLElement): string | undefined {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !host.contains(active)) return undefined;
  return active.closest<HTMLElement>("[data-focus]")?.dataset.focus ?? "status";
}

/** Focus the control a key names, or the status line when that control is gone or disabled. */
function restoreFocus(host: HTMLElement, key: string, status: HTMLElement): void {
  const marked = [...host.querySelectorAll<HTMLElement>("[data-focus]")].find((item) => item.dataset.focus === key);
  const target = marked?.matches("button, summary, [tabindex]") ? marked : marked?.querySelector<HTMLElement>("button, summary, [tabindex]");
  target?.focus({ preventScroll: true });
  if (!target || document.activeElement !== target) status.focus({ preventScroll: true });
}

/** Draw into every dock of a spec that is on the page, and into the newest, which the view is about to mount. */
function render(sim: SpecSimulation, full: boolean): void {
  sim.views = sim.views.filter((view, index) => view.host.isConnected || index === sim.views.length - 1);
  for (const view of sim.views) (full ? view.draw : view.busy)();
}

async function load(sim: SpecSimulation, repo: string, history: Move[]): Promise<void> {
  const before = sim.result?.status === "ok" ? sim.result.state : undefined;
  const forward = history.length === sim.history.length + 1;
  const same = sameHistory(history, sim.history);
  const turn = sim.turn;
  sim.asked = turn;
  sim.inflight = history;
  sim.stale = false;
  render(sim, false);
  // A replay that failed stays on show while the state it left is asked for again.
  const replayFailed = (): boolean => same && sim.error?.again !== undefined;
  try {
    const { status, body } = await fetchSimulation(repo, sim.module, history);
    if (sim.turn !== turn) return;
    // A replayed run's claim goes once the same steps hold its property, or are refused: the spec or Quint changed since.
    const broke = sim.note?.broke;
    if (broke && sameHistory(sim.note?.history, history) && (status === 400 || (status === 200 && body.invariants?.some((item) => item.name === broke && item.holds === true)))) sim.note = undefined;
    if (status === 200 && (body.status === "ok" || body.status === "unavailable")) {
      // A fresh answer for the same history keeps the failure of a step someone just tried.
      if (!replayFailed() && (!same || sameHistory(sim.error?.attempt, history))) sim.error = undefined;
      if (sim.note && !sameHistory(sim.note.history, history)) sim.note = undefined;
      sim.history = history;
      sim.result = body;
      sim.previous = forward ? before : same ? sim.previous : undefined;
    } else if (!replayFailed()) {
      // A refused step leaves the history as it was; only a busy or failed server is worth a retry.
      sim.error = { message: body.message ?? "The simulator did not answer.", ...(body.detail ? { detail: body.detail } : {}), attempt: history, retry: status === 429 || status >= 500 };
    }
  } catch (error) {
    if (sim.turn !== turn) return;
    if (!replayFailed()) sim.error = { message: error instanceof Error ? error.message : String(error), attempt: history, retry: true };
  }
  sim.inflight = undefined;
  render(sim, true);
  if (sim.stale) void load(sim, repo, sim.history);
}

/** Run `then` once `host` is on the page: the Spec screen mounts a dock just after building it. */
function whenShown(host: HTMLElement, then: () => void, frames = 30): void {
  if (host.isConnected) then();
  else if (frames > 0) requestAnimationFrame(() => whenShown(host, then, frames - 1));
}

/** A spec's simulation, created on first use, with the module the spec names now. */
function simulationFor(repo: string, spec: LiterateSpec): SpecSimulation {
  const key = `${repo}\n${spec.file}`;
  let sim = simulations.get(key);
  if (!sim) {
    sim = { module: spec.moduleName, history: [], stale: false, toggled: new Set(), views: [], turn: 0 };
    simulations.set(key, sim);
  }
  sim.module = spec.moduleName;
  return sim;
}

/** Drop what a simulation was doing, so a run from elsewhere can take its place. */
function startAnew(sim: SpecSimulation): void {
  sim.turn += 1;
  sim.inflight = undefined;
  sim.waiting = undefined;
  sim.stale = false;
  sim.result = undefined;
  sim.previous = undefined;
  sim.error = undefined;
  sim.note = undefined;
}

/** Ask for the current history once the newest dock is on the page, unless one asked meanwhile. */
function loadWhenShown(sim: SpecSimulation, repo: string): void {
  const turn = sim.turn;
  queueMicrotask(() => {
    const newest = sim.views.at(-1);
    if (newest) whenShown(newest.host, () => {
      if (sim.turn === turn && sim.asked !== turn) void load(sim, repo, sim.history);
    });
  });
}

/**
 * Start a spec's simulation from a run known already, such as a replayed one: every dock of the
 * spec shows it, and `note` stays in the status line while a dock shows that run. `broke` names
 * the property the run breaks; the note also goes once the same steps no longer break it.
 */
export function startSimulation(repo: string, spec: LiterateSpec, history: Move[], note: string, broke?: string): void {
  const sim = simulationFor(repo, spec);
  startAnew(sim);
  sim.history = history;
  sim.note = { text: note, history, ...(broke ? { broke } : {}) };
  render(sim, true);
  loadWhenShown(sim, repo);
}

/**
 * Have a spec's docks wait while a run is fetched for them: they say `line` and start no
 * request of their own until `start` gives them the run, or `fail` says why there is none and
 * offers to try `again`. A later start or wait takes over, and an earlier one then does nothing.
 */
export function awaitSimulation(repo: string, spec: LiterateSpec, line: string): { start(history: Move[], note: string, broke?: string): void; fail(message: string, again: () => void): void } {
  const sim = simulationFor(repo, spec);
  startAnew(sim);
  sim.waiting = line;
  const turn = sim.turn;
  render(sim, true);
  return {
    start(history, note, broke) {
      if (sim.turn === turn) startSimulation(repo, spec, history, note, broke);
    },
    fail(message, again) {
      if (sim.turn !== turn) return;
      sim.waiting = undefined;
      sim.error = { message, attempt: sim.history, retry: true, again };
      render(sim, true);
      loadWhenShown(sim, repo);
    },
  };
}

/**
 * The dock for one spec. It draws what it last knew at once, then asks the server for the
 * current history again, since the spec may have changed since. While a request is in flight
 * it waits for that one instead, and asks again once it lands; while a run is fetched for the
 * spec, it waits for that run.
 */
export function simulatorDock(repo: string, spec: LiterateSpec, frame: Element | null, onPick: (key: string) => void): HTMLElement {
  const sim = simulationFor(repo, spec);
  // Focus in a dock that this one replaces moves to the same control here.
  const carried = sim.views.map((view) => focusKey(view.host)).find((item) => item !== undefined);

  const busyNow = (): boolean => sim.inflight !== undefined || sim.waiting !== undefined;
  const run = (history: Move[]): void => {
    if (!busyNow()) void load(sim, repo, history);
  };
  const apply = (move: Move): void => run([...sim.history, move]);
  const goTo = (length: number): void => run(sim.history.slice(0, length));
  const retry = (): void => {
    const error = sim.error;
    if (!error?.retry || busyNow()) return;
    if (error.again) error.again();
    else run(error.attempt);
  };

  const titleId = `sim-title-${++dockIds}`;
  const title = h("h3", { id: titleId });
  const back = actionButton({ class: "secondary-button", title: "Undo the last step", "data-focus": "back", onclick: () => goTo(sim.history.length - 1) }, "Back");
  const reset = actionButton({ class: "secondary-button", title: "Return to the initial state", "data-focus": "reset", onclick: () => goTo(0) }, "Reset");
  const status = h("p", { class: "sim-status", role: "status", tabindex: "-1", "data-focus": "status" });
  const body = h("div", { class: "sim-body" });
  const host = h(
    "aside",
    { class: "sim-dock", "aria-labelledby": titleId },
    h("header", { class: "sim-head" }, h("div", null, h("span", { class: "kicker" }, "Simulator"), title), h("div", { class: "row" }, back, reset)),
    status,
    body,
  );

  const busy = (): void => {
    const running = busyNow();
    host.classList.toggle("is-busy", running);
    body.setAttribute("aria-busy", running ? "true" : "false");
    for (const control of host.querySelectorAll<HTMLElement>("[data-sim-action]")) {
      if (running) control.setAttribute("aria-disabled", "true");
      else control.removeAttribute("aria-disabled");
    }
    status.classList.toggle("is-error", !running && sim.error !== undefined);
    // Only a change of text is announced, so the same line is not read out twice.
    const line = h("span", null, statusLine(sim));
    if (line.textContent !== status.textContent || !status.firstChild) mount(status, [...line.childNodes]);
  };

  const draw = (): void => {
    const keep = focusKey(host);
    const result = sim.result;
    title.textContent = headline(sim);
    back.disabled = sim.history.length === 0;
    reset.disabled = sim.history.length === 0;
    const sections: Child[] = [errorBox(sim, retry)];
    if (result?.status === "unavailable" && result.quint?.install) sections.push(h("div", { class: "sim-install", "data-focus": "install" }, h("p", { class: "small" }, "Install Quint in the CI Agent Sync folder, then reload:"), commandLine(result.quint.install)));
    // Until the server answers, the spec's own lists stand in, unchecked.
    const invariants = result?.invariants ?? spec.graph.invariants.map((item) => ({ name: item.name, kind: "always" as const, ruleKey: item.ruleKey, holds: null }));
    const goals = result?.goals ?? spec.graph.goals.map((item) => ({ name: item.name, kind: item.kind, ruleKey: item.ruleKey, holds: null }));
    const checks = [
      h("section", { class: "sim-section", "aria-label": "Invariants" }, h("h4", null, "Invariants"), propertyList(invariants, false, onPick)),
      h("section", { class: "sim-section", "aria-label": "Goals" }, h("h4", null, "Goals"), propertyList(goals, true, onPick)),
    ];
    if (result?.status === "ok" && result.machine !== false) {
      sections.push(
        h(
          "div",
          { class: "sim-grid" },
          h(
            "div",
            { class: "sim-col" },
            h("section", { class: "sim-section", "aria-label": "Enabled events" }, h("h4", null, "Enabled events"), eventList(sim, result.events ?? [], apply)),
            result.state ? h("section", { class: "sim-section", "aria-label": "Current state" }, h("h4", null, "State", result.stateType ? h("span", { class: "sim-type" }, ` : ${result.stateType}`) : null), stateTree(result.state, sim)) : null,
          ),
          h("div", { class: "sim-col" }, checks, h("section", { class: "sim-section", "aria-label": "History" }, h("h4", null, "History"), historyList(sim, goTo))),
        ),
      );
    } else {
      sections.push(h("div", { class: "sim-grid" }, checks));
    }
    mount(body, sections);
    busy();
    markGraph(frame, sim);
    if (keep) restoreFocus(host, keep, status);
  };

  // While a request runs, a click on a control that would start another does nothing, and the control keeps focus.
  host.addEventListener("click", (event) => {
    if (busyNow() && (event.target as Element | null)?.closest("[data-sim-action]")) event.stopImmediatePropagation();
  }, true);

  sim.views.push({ host, draw, busy });
  draw();
  if (sim.inflight) sim.stale = true;
  else if (sim.waiting === undefined) void load(sim, repo, sim.history);
  if (carried) {
    whenShown(host, () => {
      if (document.activeElement === null || document.activeElement === document.body) restoreFocus(host, carried, status);
    });
  }
  return host;
}
