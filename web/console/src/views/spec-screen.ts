// The Spec screen (#/spec): one literate spec with its problems, rules and coverage, its source
// editor and its review. In a repository without literate specs it shows the repository: its
// problems, its registry and its prototypes.
//
// Parameters: spec=FILE (else the first spec); tab=problems|rules|coverage (else the problems
// when the spec has any, else the rules; the choice is written into the address); rule=KEY;
// try=1; replay=SEED; proto=NAME; view=source|split|review; and do=edit|signoff, which is
// carried out once and then leaves the address.
//
// The screen draws from the specs payload and the repository status. A newer status repaints
// its counts, outcomes and citations in place (onStatus), so a live check never rebuilds an
// editor, the simulator, unsaved text or the prototype frame.

import { commandLine, confirmDialog, emptyState, h, keepFocus, mount, prose, pill, takeLanding, toast, type Child } from "../dom.ts";
import { ApiError, api, type SpecsPayload } from "../api.ts";
import { emit, loadSpecs, store, track } from "../store.ts";
import { restartHelp } from "../hub.ts";
import { forgetStatus, inRepo, loadStatus, onStatus, peekStatus, type RepoStatus } from "../status.ts";
import type { SpecState } from "../../../../src/status-contract.ts";
import { draftCount } from "./rule-editor.ts";
import { reviewFindings } from "./review-diff.ts";
import { hasSourceDraft, sourceLens } from "./source-editor.ts";
import { problemTotal, problemsTab } from "./spec-problems.ts";
import { graphWithLists, paintRules, pickRule, quintToggle, rulesTab, storyList } from "./spec-rules.ts";
import { coverageTab, paintCoverage } from "./spec-coverage.ts";
import { TABS, addressOf, byData, disclosure, loadFailure, plural, specHref, specStatusOf, visit, type Layout, type Screen, type SpecEntry, type Tab } from "./spec-common.ts";

const STATES: Record<SpecState, { glyph: string; tone: string }> = {
  ok: { glyph: "✓", tone: "ok" },
  failing: { glyph: "✗", tone: "error" },
  attention: { glyph: "!", tone: "warn" },
  unchecked: { glyph: "○", tone: "muted" },
};

/** The intros opened with More, by repository and file, so a redraw keeps them open. */
const openIntros = new Set<string>();
let watching = false;

/** A move to another address starts a new visit. Captured, so it runs before the shell redraws. */
function watchAddress(): void {
  if (watching) return;
  watching = true;
  window.addEventListener("hashchange", () => {
    visit.landed = undefined;
    visit.replayed = undefined;
    visit.acted = undefined;
  }, true);
}

/** An address of the old Specs view (`lens=`) as this screen reads it; its own parameters stay. */
export function fromLegacy(params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params);
  const lens = next.get("lens");
  if (lens === null) return next;
  next.delete("lens");
  const set = (key: string, value: string): void => {
    if (!next.has(key)) next.set(key, value);
  };
  if (lens === "stories") set("tab", "rules");
  else if (lens === "states") {
    set("tab", "rules");
    set("try", "1");
  } else if (lens === "split" || lens === "source" || lens === "review") set("view", lens);
  else if (lens === "prototypes") set("tab", "coverage");
  return next;
}

/** The specs the screen can show: those the status lists, then any only the specs payload has. */
function entriesOf(payload: SpecsPayload, status: RepoStatus | undefined): SpecEntry[] {
  const loaded = new Map(payload.specs.map((spec) => [spec.file, spec]));
  const listed: SpecEntry[] = (status?.specs ?? []).map((item) => ({ file: item.file, title: item.title || item.module, spec: loaded.get(item.file) }));
  const known = new Set(listed.map((item) => item.file));
  return [...listed, ...payload.specs.filter((spec) => !known.has(spec.file)).map((spec) => ({ file: spec.file, title: spec.title || spec.moduleName, spec }))];
}

function layoutOf(params: URLSearchParams, entry: SpecEntry | undefined): Layout | undefined {
  const view = params.get("view");
  // Sign off is a button of Review, which covers the repository even without a spec.
  if (view === "review" || params.get("do") === "signoff") return "review";
  return entry && (view === "source" || view === "split") ? view : undefined;
}

function tabOf(params: URLSearchParams, entry: SpecEntry | undefined, payload: SpecsPayload, status: RepoStatus | undefined): Tab {
  const wanted = params.get("tab") as Tab | null;
  if (wanted && TABS.includes(wanted)) return wanted;
  if (params.has("rule") || params.has("try") || params.has("replay") || params.get("do") === "edit") return "rules";
  if (params.has("proto")) return "coverage";
  const problems = status
    ? (entry ? specStatusOf(status, entry.file)?.problems ?? 0 : status.problems.filter((problem) => problem.spec === undefined).length)
    : payload.issues.filter((issue) => !entry || issue.file === entry.file).length;
  return problems ? "problems" : "rules";
}

/** Change the screen's address in place, without a new history entry. */
function rewriteAddress(change: (query: URLSearchParams) => void): void {
  const [path, query = ""] = window.location.hash.replace(/^#/u, "").split("?");
  if (!path.startsWith("/spec")) return;
  const params = new URLSearchParams(query);
  change(params);
  const text = params.toString();
  window.history.replaceState(null, "", `#${path}${text ? `?${text}` : ""}`);
}

// ── the header and the tabs ───────────────────────────────────────────────────────

type Painted = { root: HTMLElement; paint: () => void };

/** What Review has waiting: this spec's changes, or the repository's when this spec has none. */
function waitingCount(screen: Screen): number {
  const file = screen.entry?.file;
  const status = screen.status();
  if (status) return (file ? specStatusOf(status, file)?.waiting : 0) || status.counts.signoff.waiting;
  const findings = screen.payload.review.findings;
  return (file ? findings.filter((finding) => finding.specFile === file).length : 0) || findings.length;
}

/** Where the intro's first sentence ends, outside `code`, or -1 when it is all one sentence. */
function sentenceEnd(text: string): number {
  for (const match of text.matchAll(/[.!?](?=\s+\S)/gu)) {
    const end = (match.index ?? 0) + 1;
    if (text.slice(0, end).split("`").length % 2 === 1) return end;
  }
  return -1;
}

/** The spec's introduction: its first sentence, and the rest under More. */
function intro(key: string, text: string): HTMLElement {
  const end = sentenceEnd(text);
  if (end < 0) return h("p", { class: "intro" }, prose(text));
  return disclosure(
    { class: "intro spec-intro", focus: "intro", open: openIntros.has(key), toggled: (open) => void (open ? openIntros.add(key) : openIntros.delete(key)) },
    [h("span", null, prose(text.slice(0, end))), " ", h("span", { class: "more" }, "More")],
    h("p", null, prose(text.slice(end).trim())),
  );
}

function header(screen: Screen): Painted {
  const { entry, payload, repo } = screen;
  const spec = entry?.spec;
  const state = h("p", { class: "spec-state", "data-spec-state": "" });
  const review = h("a", { class: "secondary-button", href: specHref({ spec: entry?.file, view: "review" }), "data-focus": "review", "data-review-count": "" });
  const edit = entry ? h("a", { class: "secondary-button", href: specHref({ spec: entry.file, view: "source" }), "data-focus": "edit-source" }, hasSourceDraft(repo, entry.file) ? "Edit source · unsaved" : "Edit source") : null;
  const meta = entry ? [entry.file, spec ? plural(spec.lines, "line") : "", spec?.owner ? `owner ${spec.owner}` : ""].filter(Boolean).join(" · ") : "No literate specs yet";
  // The header takes focus when a repaint hides the control in it that had it.
  const root = h(
    "header",
    { class: "spec-head", tabindex: "-1" },
    h("h1", null, entry?.title ?? payload.repo.name),
    h("div", { class: "head-actions" }, edit, review),
    h("div", { class: "spec-summary" }, h("p", { class: entry ? "spec-meta muted" : "muted" }, meta), state, spec?.intro ? intro(`${repo}\n${spec.file}`, spec.intro) : null),
  );
  const paint = (): void => {
    const listed = entry ? specStatusOf(screen.status(), entry.file) : undefined;
    state.hidden = !listed;
    if (listed) {
      const shown = STATES[listed.state];
      state.className = `spec-state tone-${shown.tone}`;
      mount(state, h("span", { class: "state-glyph", "aria-hidden": "true" }, shown.glyph), h("span", null, listed.label));
    }
    const waiting = waitingCount(screen);
    review.hidden = !waiting;
    review.textContent = waiting ? `Review ${plural(waiting, "change")}` : "Review";
  };
  paint();
  return { root, paint };
}

function tabRow(screen: Screen, selected: Tab): Painted {
  const links = TABS.map((tab) => h("a", {
    id: `spec-tab-${tab}`,
    role: "tab",
    href: specHref({ spec: screen.entry?.file, tab }),
    "aria-selected": tab === selected ? "true" : "false",
    "aria-controls": "spec-panel",
    tabindex: tab === selected ? "0" : "-1",
    "data-focus": `tab:${tab}`,
  }));
  const list = h("div", { class: "spec-tablist", role: "tablist", "aria-label": "Spec" }, links);
  // Left and Right move among the tabs; Enter follows the one in focus, as any link.
  list.addEventListener("keydown", (event) => {
    const key = (event as KeyboardEvent).key;
    const at = links.findIndex((link) => link === document.activeElement);
    if (at < 0 || (key !== "ArrowLeft" && key !== "ArrowRight")) return;
    event.preventDefault();
    const next = links[(at + (key === "ArrowRight" ? 1 : links.length - 1)) % links.length];
    for (const link of links) link.setAttribute("tabindex", link === next ? "0" : "-1");
    next.focus();
  });
  const [problems, rules, coverage] = links;
  coverage.textContent = "Coverage";
  const paint = (): void => {
    const count = problemTotal(screen);
    mount(problems, "Problems", count ? [" ", h("span", { class: "tab-count" }, String(count))] : null);
    const drafted = screen.entry ? draftCount(screen.repo, screen.entry.file) : 0;
    rules.textContent = drafted ? `Rules · ${drafted} unsaved` : "Rules";
  };
  paint();
  return { root: h("div", { class: "spec-tabs" }, list, screen.entry ? quintToggle() : null), paint };
}

// ── Edit source and Review ─────────────────────────────────────────────────────────

function backLink(screen: Screen): HTMLElement {
  return h("a", { class: "back-link", href: specHref({ spec: screen.entry?.file }), "data-focus": "back" }, h("span", { "aria-hidden": "true" }, "← "), screen.entry?.title ?? screen.payload.repo.name);
}

/** The rules beside the graph: picking in either marks the rule among the others. */
function sideBySide(screen: Screen, rule: string | undefined): HTMLElement {
  const spec = screen.entry?.spec;
  if (!spec) return emptyState("This spec did not load", "Edit its source to fix what stops it loading.");
  const split = h("div", { class: "split" });
  const pick = (key: string): void => pickRule(screen, specHref({ spec: spec.file, view: "split", rule: key }), () => split, key);
  mount(split, storyList(screen, spec, rule, screen.arriving), graphWithLists(spec, pick));
  return split;
}

/** Edit source: the spec's Markdown (source-editor.ts), or its rules side by side with the graph. */
async function editView(screen: Screen, entry: SpecEntry, layout: "source" | "split"): Promise<Child[]> {
  const rule = screen.params.get("rule") ?? undefined;
  const choose = (view: "source" | "split", label: string): HTMLElement => h("button", {
    type: "button",
    "aria-pressed": layout === view ? "true" : "false",
    "data-focus": `layout:${view}`,
    onclick: () => {
      if (view !== layout) window.location.hash = specHref({ spec: entry.file, view, rule });
    },
  }, label);
  const bar = h("div", { class: "edit-bar" }, h("div", { class: "spec-switch", role: "group", "aria-label": "Editor layout" }, choose("source", "Source"), choose("split", "Side by side")), layout === "split" ? quintToggle() : null);
  const body = layout === "source"
    ? await sourceLens(screen.repo, { file: entry.file }).catch((error: unknown) => loadFailure("The spec did not load.", error, () => emit()))
    : sideBySide(screen, rule);
  return [backLink(screen), h("h2", { class: "sr-only" }, `Edit source: ${entry.title}`), bar, body];
}

/** A person's sign-off, after a confirm that says what it does and lists the changes. */
async function signOff(payload: SpecsPayload): Promise<void> {
  const repo = payload.repo.id;
  const all = payload.review.findings;
  const ok = await confirmDialog(
    "Sign off every pending change?",
    h("div", null,
      h("p", null, "Reruns the check and, if no stage fails, records the current specs in ", h("code", null, "spec/lock.json"), "; a skipped stage did not run. This is a person's sign-off; agents must not do it for you."),
      h("ul", { class: "finding-list compact" }, all.slice(0, 12).map((finding) => h("li", null, pill(finding.kind, "warn"), " ", finding.detail))),
      all.length > 12 ? h("p", { class: "muted" }, `and ${all.length - 12} more`) : null,
    ),
    "Sign off",
  );
  if (!ok) return;
  try {
    const result = await track("Sign off", () => api.specAccept(repo));
    toast(result.message ?? "Signed off", result.status === "ok" ? "ok" : "error");
    store.specs.delete(repo);
    forgetStatus(repo);
    emit();
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), "error");
  }
}

/** Every change waiting in the repository, this spec's first, and the primary Sign off. */
function reviewView(screen: Screen): Child[] {
  const { payload, entry, params } = screen;
  const all = payload.review.findings;
  const mine = entry ? all.filter((finding) => finding.specFile === entry.file).length : 0;
  // Grouped by section, with what no spec holds (contracts, removed spec files) and each diff.
  const findings = reviewFindings(payload, entry?.file, params.get("rule"));
  const marked = screen.arriving ? findings.querySelector(".finding.highlight") : null;
  marked?.setAttribute("data-scroll-target", "");
  marked?.setAttribute("data-landing", "");
  // With nothing waiting there is nothing to record, with a lock or without one; a read-only
  // repository takes no sign-off at all, and says why.
  const readOnly = screen.status()?.read_only;
  const sign = h("button", { class: "primary-button", type: "button", "data-focus": "sign-off", disabled: !all.length || readOnly !== undefined, onclick: () => void signOff(payload) }, "Sign off");
  const unsigned = readOnly ? "No spec/lock.json yet." : all.length ? "No spec/lock.json yet: the first sign-off creates it." : "Nothing to sign off yet.";
  return [
    backLink(screen),
    h("div", { class: "review-title" }, h("h2", null, all.length ? `Review ${plural(all.length, "change")}` : "Review"), sign),
    readOnly ? h("p", { class: "check-notice tone-warn" }, readOnly) : null,
    h("div", { class: "review" },
      h("p", { class: "review-count" }, payload.review.lockPresent ? `${plural(all.length, "change")} in this repository ${all.length === 1 ? "awaits" : "await"} sign-off${entry ? `; ${mine} in this spec` : ""}.` : unsigned),
      findings,
      h("div", { class: "review-terminal" }, h("p", { class: "muted small" }, "In a terminal:"), commandLine(inRepo(payload.repo, "agentctl review"))),
    ),
  ];
}

// ── after the screen reaches the page ─────────────────────────────────────────────

/** do=: open what it names, once. The confirm of a sign-off waits on Cancel, so a stray Enter writes nothing. */
function carryOut(root: HTMLElement, screen: Screen, action: string): void {
  if (action === "signoff") {
    const sign = root.querySelector<HTMLButtonElement>('[data-focus="sign-off"]');
    if (!sign || sign.disabled) return;
    sign.click();
    const cancels = document.body.querySelectorAll<HTMLElement>(".dialog footer .secondary-button");
    cancels[cancels.length - 1]?.focus();
  } else if (action === "edit") {
    const rule = screen.params.get("rule");
    if (rule) byData(root, "rule", rule)?.querySelector<HTMLButtonElement>(".rule-edit")?.click();
  }
}

/** Once the drawing is on the page: note the visit, go to Try it's panel, and carry out do=. */
function afterMount(root: HTMLElement, screen: Screen): void {
  window.setTimeout(() => {
    if (!root.isConnected) return;
    visit.landed = screen.address;
    if (visit.picked === screen.address) visit.picked = undefined;
    const start = root.querySelector<HTMLElement>("[data-scroll-start]");
    start?.scrollIntoView({ block: "start" });
    takeLanding(start);
    const action = screen.params.get("do");
    if ((action === "edit" || action === "signoff") && visit.acted !== screen.address) {
      visit.acted = screen.address;
      rewriteAddress((query) => query.delete("do"));
      carryOut(root, screen, action);
    }
  }, 0);
}

/** Repaint from each newer status of the repository, until one arrives after the screen has left the page. */
function listen(root: HTMLElement, repo: string, repaint: (status: RepoStatus) => void): void {
  // The shell mounts the screen just after it is built; until then it has not left the page.
  let mounting = true;
  window.setTimeout(() => {
    mounting = false;
  }, 0);
  const stop = onStatus((id, status) => {
    if (id !== repo) return;
    if (root.isConnected || mounting) repaint(status);
    else stop();
  });
}

const loading = (): HTMLElement => h("div", { class: "loading" }, "Loading…");

export async function specView(params: URLSearchParams): Promise<Child> {
  watchAddress();
  const repo = store.repo;
  const written = window.location.hash;
  const [specs, asked] = await Promise.allSettled([loadSpecs(), loadStatus(repo)]);
  // Another repository was picked while this one loaded: its own drawing is on the way and
  // replaces this one, so draw nothing that would act on one repository with another's specs.
  if (store.repo !== repo || (specs.status === "fulfilled" && specs.value.repo.id !== repo)) return loading();
  if (specs.status === "rejected") return h("div", { class: "view spec-screen" }, loadFailure("The specs of this repository did not load.", specs.reason, () => emit()));

  const payload = specs.value;
  let current = asked.status === "fulfilled" ? asked.value : undefined;
  const entries = entriesOf(payload, current);
  const named = entries.find((item) => item.file === params.get("spec")) ?? entries[0];
  const layout = layoutOf(params, named);
  // Without spec=, Review covers the repository: it opens at the first spec with changes
  // waiting, and at no spec when only changes outside the specs wait.
  const entry = layout === "review" && !params.has("spec") ? entries.find((item) => payload.review.findings.some((finding) => finding.specFile === item.file)) : named;
  const tab = layout ? undefined : tabOf(params, entry, payload, current);
  // The address names what the screen chose, so a later redraw does not move the reader.
  if (window.location.hash === written) {
    if (tab && params.get("tab") !== tab) rewriteAddress((query) => query.set("tab", tab));
    if (layout === "review" && params.get("view") !== "review") rewriteAddress((query) => query.set("view", "review"));
  }
  const text = (name: string): string | undefined => params.get(name) ?? undefined;
  const address = addressOf(repo, specHref({
    spec: entry?.file,
    view: layout,
    tab,
    proto: tab === "coverage" ? text("proto") : undefined,
    rule: tab === "problems" || tab === "coverage" ? undefined : text("rule"),
    replay: tab === "rules" ? text("replay") : undefined,
    try: tab === "rules" ? text("try") : undefined,
  }));
  const screen: Screen = { repo, payload, entry, params, status: () => current, address, arriving: visit.landed !== address };

  const failed = asked.status === "rejected"
    ? loadFailure(
      "The status of this repository did not load.",
      asked.reason,
      () => {
        forgetStatus(repo);
        emit();
      },
      asked.reason instanceof ApiError && asked.reason.status === 404 ? restartHelp() : null,
    )
    : null;
  // The screen takes focus when a repaint removes the control that had it (keepFocus).
  const root = h("div", { class: "view spec-screen", tabindex: "-1" });
  const painted: Painted[] = [];
  if (layout) {
    mount(root, failed, layout === "review" || !entry ? reviewView(screen) : await editView(screen, entry, layout));
  } else {
    // The tab is built before the header: the prototype notes, which wait on the server, come first.
    const panel = tab === "coverage" ? await coverageTab(screen) : tab === "problems" ? problemsTab(screen) : rulesTab(screen);
    const head = header(screen);
    const tabs = tabRow(screen, tab ?? "rules");
    painted.push(head, tabs);
    mount(root, failed, head.root, tabs.root, h("div", { id: "spec-panel", class: "spec-panel", role: "tabpanel", "aria-labelledby": `spec-tab-${tab}` }, panel));
  }
  if (store.repo !== repo) return loading();

  const repaint = (status: RepoStatus): void => {
    const first = !current;
    current = status;
    keepFocus(root, () => {
      failed?.remove();
      for (const part of painted) part.paint();
    });
    if (entry?.spec) paintRules(root, status, entry.file);
    paintCoverage(root, status, entry?.spec);
    // Problems drawn without a status could not name them: draw them now there is one.
    const panel = first && tab === "problems" ? root.querySelector<HTMLElement>("#spec-panel") : null;
    if (panel) keepFocus(panel, () => mount(panel, problemsTab(screen)));
  };
  listen(root, repo, repaint);
  // A status that arrived while the screen was being built.
  const latest = current && peekStatus(repo);
  if (latest && latest !== current) repaint(latest);
  afterMount(root, screen);
  return root;
}
