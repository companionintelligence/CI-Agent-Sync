// The simulator dock on the States lens: step through a spec's state machine and watch the
// state, the invariants and the goals change. Quint does the work on the server, which keeps
// no session: the dock keeps the history and sends all of it with every request, so Back is
// the same history without its last step.

import { commandLine, h, mount, pill, type Child } from "../dom.ts";
import type { LiterateSpec } from "../api.ts";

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

type Dock = {
  history: Move[];
  result?: Simulation;
  /** The state before the last step, to mark what the step changed. */
  previous?: SimNode;
  error?: { message: string; detail?: string; retry: boolean };
  loading: boolean;
  /** How many steps the request in flight replays. */
  pending?: number;
  token: number;
  /** Branches of the state tree someone closed (or opened, past the default depth). */
  toggled: Set<string>;
  /** What to focus once the next answer is drawn. */
  focus?: string;
};

/** Each spec's dock, by repository and file, so a redraw of the view keeps the history. */
const docks = new Map<string, Dock>();

/** Lists, sets and maps show this many members before a count of the rest. */
const MEMBERS = 100;
/** Branches deeper than this start closed. */
const OPEN_DEPTH = 2;

function base64url(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

/** A GET like api.get, but the body of a refusal is kept: the dock shows its message and Quint's output. */
async function fetchSimulation(repo: string, spec: string, history: Move[]): Promise<{ status: number; body: Simulation }> {
  const query = new URLSearchParams({ repo, spec });
  if (history.length) query.set("history", base64url(JSON.stringify(history)));
  const response = await fetch(`/api/console/simulate?${query.toString()}`, { headers: { accept: "application/json" }, cache: "no-store" });
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) as Simulation };
  } catch {
    return { status: response.status, body: { status: "error", message: text.slice(0, 200) || response.statusText } };
  }
}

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
      return node.items.map((item, index) => ({ label: "•", node: item, path: `${path}{${JSON.stringify(item)}}` }));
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

type TreeContext = { dock: Dock; before?: Map<string, string>; budget: { left: number } };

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
  const open = depth < OPEN_DEPTH !== ctx.dock.toggled.has(path);
  const kids = children(node, path);
  const shown = kids.slice(0, MEMBERS);
  const details = h(
    "details",
    { class: "sim-branch", open },
    h("summary", { class: isChanged ? "sim-changed" : "" }, h("span", { class: "sim-key" }, label), " ", h("span", { class: "sim-type" }, summary(node)), isChanged ? changeMark() : null),
    h(
      "div",
      { class: "sim-children" },
      shown.map((child) => (ctx.budget.left > 0 ? treeNode(child.label, child.node, child.path, depth + 1, ctx) : null)),
      kids.length > shown.length || ctx.budget.left <= 0 ? h("p", { class: "muted small" }, `Not all of it is shown: ${kids.length} in all.`) : null,
    ),
  );
  details.addEventListener("toggle", () => {
    const wanted = depth < OPEN_DEPTH;
    if (details.open === wanted) ctx.dock.toggled.delete(path);
    else ctx.dock.toggled.add(path);
  });
  return details;
}

function stateTree(state: SimNode, dock: Dock): HTMLElement {
  const ctx: TreeContext = { dock, budget: { left: 600 }, ...(dock.previous ? { before: signatures(dock.previous) } : {}) };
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
function markGraph(frame: Element | null, dock: Dock): void {
  const graph = frame?.querySelector(".state-graph");
  if (!graph) return;
  const result = dock.result?.status === "ok" ? dock.result : undefined;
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

function headline(dock: Dock): string {
  const steps = dock.result?.steps ?? [];
  return steps.length ? `Step ${steps.length} · ${steps[steps.length - 1].label}` : "Initial state";
}

function statusLine(dock: Dock): Child[] {
  const pending = dock.pending ?? dock.history.length;
  if (dock.loading) return [h("span", { class: "sim-spinner", "aria-hidden": "true" }), pending ? `Replaying ${pending} step${pending === 1 ? "" : "s"} with Quint…` : "Evaluating the initial state with Quint…"];
  const result = dock.result;
  if (!result) return [];
  if (result.status === "unavailable" || result.machine === false) return [result.message ?? ""];
  const failing = (result.invariants ?? []).filter((item) => item.holds === false);
  const steps = result.steps?.length ?? 0;
  const ran = steps ? `Quint replayed ${steps} step${steps === 1 ? "" : "s"}${seconds(result.duration_ms)}.` : `Quint evaluated the initial state${seconds(result.duration_ms)}.`;
  if (failing.length) return [ran, " ", h("strong", null, `${failing.length} invariant${failing.length === 1 ? " fails" : "s fail"}: ${failing.map((item) => item.name).join(", ")}.`)];
  return [`${ran} ${(result.invariants ?? []).some((item) => item.holds === true) ? "Every invariant checked holds." : ""}`];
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
        item.ruleKey ? h("button", { class: "link-button", type: "button", title: "Open the rule", onclick: () => onPick(item.ruleKey!) }, item.name) : h("span", null, item.name),
        pill(label, tone, item.note),
        item.note && item.holds === null ? h("small", null, item.note) : null,
      );
    }),
  );
}

function eventList(dock: Dock, events: SimEvent[], apply: (move: Move, label: string) => void): HTMLElement {
  const full = dock.result?.max_steps !== undefined && dock.history.length >= dock.result.max_steps;
  if (!events.length) return h("p", { class: "muted small" }, "No events declared.");
  return h(
    "div",
    { class: "sim-events" },
    full ? h("p", { class: "muted small" }, `The simulator replays at most ${dock.result!.max_steps} steps; go back or reset to continue.`) : null,
    events.map((event) => {
      const signature = event.params.length ? `(${event.params.map((param) => `${param.name}: ${param.type}`).join(", ")})` : "";
      if (event.unsupported) return h("div", { class: "sim-event off" }, h("code", null, event.name, signature), h("small", null, `Not simulated: ${event.unsupported}.`));
      const enabled = event.enabled ?? [];
      const buttons = enabled.map((candidate) =>
        h("button", {
          class: "sim-fire",
          type: "button",
          "data-label": candidate.label,
          disabled: dock.loading || full,
          onclick: () => apply([event.name, ...candidate.args], candidate.label),
        }, candidate.label),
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

function historyList(dock: Dock, goTo: (length: number) => void): HTMLElement {
  const steps = dock.result?.steps ?? [];
  const rows: Child[] = [h("li", steps.length ? null : { "aria-current": "step" }, steps.length ? h("button", { class: "link-button", type: "button", disabled: dock.loading, onclick: () => goTo(0) }, "initial") : h("strong", null, "initial"))];
  steps.forEach((step, index) => {
    const current = index === steps.length - 1;
    rows.push(h("li", current ? { "aria-current": "step" } : null, current ? h("strong", null, step.label) : h("button", { class: "link-button", type: "button", title: `Go back to step ${index + 1}`, disabled: dock.loading, onclick: () => goTo(index + 1) }, step.label)));
  });
  return h("ol", { class: "sim-history", start: "0" }, rows);
}

function errorBox(dock: Dock, retry: () => void): HTMLElement | null {
  const error = dock.error;
  if (!error) return null;
  return h(
    "div",
    { class: "sim-error", role: "alert" },
    h("p", null, error.message),
    error.detail ? h("details", null, h("summary", null, "Quint's output"), h("pre", null, error.detail)) : null,
    error.retry ? h("button", { class: "secondary-button", type: "button", onclick: retry }, "Try again") : null,
  );
}

/**
 * The dock for one spec. It draws what it last knew at once, then asks the server for the
 * current history again, since the spec may have changed since.
 */
export function simulatorDock(repo: string, spec: LiterateSpec, frame: Element | null, onPick: (key: string) => void): HTMLElement {
  const key = `${repo}\n${spec.file}`;
  let dock = docks.get(key);
  if (!dock) {
    dock = { history: [], loading: false, token: 0, toggled: new Set() };
    docks.set(key, dock);
  }
  const state = dock;
  const titleId = `sim-title-${spec.moduleName}`;
  const host = h("aside", { class: "sim-dock", "aria-labelledby": titleId });

  const load = async (history: Move[], focus?: string): Promise<void> => {
    const token = ++state.token;
    const before = state.result?.status === "ok" ? state.result.state : undefined;
    const forward = history.length === state.history.length + 1;
    const same = JSON.stringify(history) === JSON.stringify(state.history);
    state.loading = true;
    state.pending = history.length;
    if (focus) state.focus = focus;
    draw();
    try {
      const { status, body } = await fetchSimulation(repo, spec.moduleName, history);
      if (token !== state.token) return;
      if (status === 200 && (body.status === "ok" || body.status === "unavailable")) {
        state.history = history;
        state.result = body;
        state.previous = forward ? before : same ? state.previous : undefined;
        state.error = undefined;
      } else {
        // A refused step leaves the history as it was; only a busy or failed server is worth a retry.
        state.error = { message: body.message ?? "The simulator did not answer.", ...(body.detail ? { detail: body.detail } : {}), retry: status === 429 || status >= 500 };
        if (focus) state.focus = "status";
      }
    } catch (error) {
      if (token !== state.token) return;
      state.error = { message: error instanceof Error ? error.message : String(error), retry: true };
    }
    state.loading = false;
    state.pending = undefined;
    draw();
  };

  const apply = (move: Move, label: string) => void load([...state.history, move], `fire:${label}`);
  const goTo = (length: number, focus = "status") => void load(state.history.slice(0, length), focus);

  function draw(): void {
    const result = state.result;
    const steps = state.history.length;
    const status = h("p", { class: "sim-status", role: "status", tabindex: "-1" }, statusLine(state));
    const back = h("button", { class: "secondary-button", type: "button", disabled: state.loading || steps === 0, title: "Undo the last step", onclick: () => goTo(steps - 1, "back") }, "Back");
    const reset = h("button", { class: "secondary-button", type: "button", disabled: state.loading || steps === 0, title: "Return to the initial state", onclick: () => goTo(0) }, "Reset");
    const sections: Child[] = [];
    if (result?.status === "unavailable" && result.quint?.install) sections.push(h("div", { class: "sim-install" }, h("p", { class: "small" }, "Install Quint in this repository:"), commandLine(result.quint.install)));
    // Until the server answers, the spec's own lists stand in, unchecked.
    const invariants = result?.invariants ?? spec.graph.invariants.map((item) => ({ name: item.name, kind: "always" as const, ruleKey: item.ruleKey, holds: null }));
    const goals = result?.goals ?? spec.graph.goals.map((item) => ({ name: item.name, kind: item.kind, ruleKey: item.ruleKey, holds: null }));
    if (result?.status === "ok" && result.machine !== false) {
      const events = result.events ?? [];
      sections.push(
        h(
          "div",
          { class: "sim-grid" },
          h(
            "div",
            { class: "sim-col" },
            h("section", { class: "sim-section", "aria-label": "Enabled events" }, h("h4", null, "Enabled events"), eventList(state, events, apply)),
            result.state ? h("section", { class: "sim-section", "aria-label": "Current state" }, h("h4", null, "State", result.stateType ? h("span", { class: "sim-type" }, ` : ${result.stateType}`) : null), stateTree(result.state, state)) : null,
          ),
          h(
            "div",
            { class: "sim-col" },
            h("section", { class: "sim-section", "aria-label": "Invariants" }, h("h4", null, "Invariants"), propertyList(invariants, false, onPick)),
            h("section", { class: "sim-section", "aria-label": "Goals" }, h("h4", null, "Goals"), propertyList(goals, true, onPick)),
            h("section", { class: "sim-section", "aria-label": "History" }, h("h4", null, "History"), historyList(state, goTo)),
          ),
        ),
      );
    } else {
      sections.push(h("div", { class: "sim-grid" }, h("section", { class: "sim-section", "aria-label": "Invariants" }, h("h4", null, "Invariants"), propertyList(invariants, false, onPick)), h("section", { class: "sim-section", "aria-label": "Goals" }, h("h4", null, "Goals"), propertyList(goals, true, onPick))));
    }
    host.setAttribute("aria-busy", state.loading ? "true" : "false");
    mount(
      host,
      h("header", { class: "sim-head" }, h("div", null, h("span", { class: "kicker" }, "Simulator"), h("h3", { id: titleId }, result?.status === "ok" ? headline(state) : "Step through the spec")), h("div", { class: "row" }, back, reset)),
      status,
      errorBox(state, () => void load(state.history)),
      sections,
    );
    markGraph(frame, state);
    const focus = state.focus;
    if (focus && !state.loading) {
      state.focus = undefined;
      const target = focus.startsWith("fire:") ? [...host.querySelectorAll<HTMLElement>("button.sim-fire")].find((button) => button.dataset.label === focus.slice(5)) : focus === "back" && !back.hasAttribute("disabled") ? back : undefined;
      (target ?? status).focus({ preventScroll: true });
    }
  }

  draw();
  void load(state.history);
  return host;
}
