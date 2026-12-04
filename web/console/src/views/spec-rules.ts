// The Spec screen's Rules tab: the spec's stories and rules in file order, each rule with its
// outcome on the last check, an inline editor (rule-editor.ts) and Try it, which opens the state
// graph and the simulator (simulator.ts) at the top and can replay a broken rule's run. The
// side-by-side editor view draws the same rules beside the graph.

import { emptyState, h, keepFocus, mount, prose, type Child } from "../dom.ts";
import { ApiError, type LiterateSpec, type Rule } from "../api.ts";
import { emit } from "../store.ts";
import { fetchReplay, type RepoStatus } from "../status.ts";
import { stateGraphSvg } from "../graph.ts";
import { inHub } from "../hub.ts";
import { editableRule, strayDrafts } from "./rule-editor.ts";
import { awaitSimulation, simulatorDock, startSimulation } from "./simulator.ts";
import { addressOf, byData, citationsCut, disclosure, followAgain, ruleStatusOf, specHref, specStatusOf, storyName, visit, type Screen } from "./spec-common.ts";
import type { RuleOutcome } from "../../../../src/status-contract.ts";

/** One glyph per rule role, so a rule's kind reads at a glance. */
const ROLE_GLYPHS: [string, string, string][] = [
  ["transition", "→", "transition"],
  ["guard", "?", "guard"],
  ["always", "∀", "invariant"],
  ["step", "⊢", "step rule"],
  ["sometimes", "⚑", "witness"],
  ["leadsTo", "↝", "liveness"],
  ["law", "≡", "law"],
  ["refines", "⊑", "refinement"],
  ["declassify", "⇥", "declassifies a secret"],
  ["helper", "◇", "helper"],
];

/** How a rule's outcome on the last check shows. */
const OUTCOMES: Record<RuleOutcome, { glyph: string; tone: string; label: string }> = {
  holds: { glyph: "✓", tone: "ok", label: "Holds" },
  broken: { glyph: "✗", tone: "error", label: "Broken" },
  unreached: { glyph: "!", tone: "warn", label: "Not reached" },
  unchecked: { glyph: "○", tone: "muted", label: "Not checked" },
};

const QUINT_KEY = "ci-agent-sync.console.quint";

function showsQuint(): boolean {
  return localStorage.getItem(QUINT_KEY) === "1";
}

/** The rules whose details were opened while Quint was hidden, and closed while it was shown, which opens them all. */
const opened = new Set<string>();
const closed = new Set<string>();

/** Show Quint: every rule's details open, with its Quint blocks. */
export function quintToggle(): HTMLElement {
  return h("label", { class: "toggle" }, h("input", {
    type: "checkbox",
    "data-focus": "quint",
    checked: showsQuint(),
    onchange: (event: Event) => {
      const on = (event.target as HTMLInputElement).checked;
      localStorage.setItem(QUINT_KEY, on ? "1" : "0");
      if (on) closed.clear();
      emit();
    },
  }), "Show Quint");
}

function glyphs(rule: Rule): HTMLElement {
  const roles = new Set(rule.declarations.map((decl) => decl.role));
  const marks = ROLE_GLYPHS.filter(([role]) => roles.has(role));
  if (!rule.quintBlocks.length) return h("span", { class: "glyphs" }, h("span", { class: "glyph empty", title: "No Quint yet" }, "∅"));
  return h("span", { class: "glyphs" }, marks.map(([, glyph, label]) => h("span", { class: "glyph", title: label }, glyph)));
}

// ── what a status says about a rule, painted in place when a newer one arrives ──────────

function paintOutcome(mark: HTMLElement, status: RepoStatus | undefined, file: string, key: string): void {
  const outcome = ruleStatusOf(status, file, key)?.outcome ?? "unchecked";
  if (mark.dataset.outcome === outcome) return;
  const shown = OUTCOMES[outcome];
  mark.dataset.outcome = outcome;
  mark.className = `rule-outcome tone-${shown.tone}`;
  mark.setAttribute("title", shown.label);
  mount(mark, h("span", { "aria-hidden": "true" }, shown.glyph), h("span", { class: "sr-only" }, shown.label));
}

function paintWhy(line: HTMLElement, status: RepoStatus | undefined, file: string, key: string): void {
  const rule = ruleStatusOf(status, file, key);
  const drawn = rule ? `${rule.why}\n${rule.seed ?? ""}` : "";
  line.hidden = !rule?.why;
  if (line.dataset.drawn === drawn) return;
  line.dataset.drawn = drawn;
  const href = rule?.seed ? specHref({ spec: file, tab: "rules", rule: key, replay: rule.seed }) : "";
  mount(line, rule ? [h("span", null, prose(rule.why)), href ? h("a", { class: "link-button", href, "data-focus": `replay:${key}`, onclick: (event: Event) => followAgain(href, event) }, "Replay") : null] : null);
}

function paintCited(line: HTMLElement, status: RepoStatus | undefined, file: string, key: string): void {
  const rule = ruleStatusOf(status, file, key);
  line.hidden = !rule;
  if (!rule) return;
  line.className = `rule-cited${rule.cited_by.length ? "" : " muted"}`;
  line.textContent = rule.cited_by.length ? `Tested in ${rule.cited_by.join(", ")}` : citationsCut(status, file) ? "No test file read cites this rule." : "No test cites this rule.";
}

function paintStory(mark: HTMLElement, status: RepoStatus | undefined, file: string, line: string): void {
  const story = specStatusOf(status, file)?.story_status.find((item) => String(item.line) === line);
  mark.hidden = !story;
  if (!story) return;
  mark.className = `story-tested${story.tested ? " tone-ok" : " tone-muted"}`;
  mark.textContent = story.tested ? "Tested" : citationsCut(status, file) ? "No test in the files read" : "Not tested yet";
}

/** The line over the rules while their outcomes come from a check before the specs changed. */
function paintStaleness(line: HTMLElement, status: RepoStatus | undefined): void {
  line.hidden = !(status?.check.stale && status.check.last);
}

/** Repaint every outcome, why line, citation, story mark and staleness line under `root` from a status. */
export function paintRules(root: HTMLElement, status: RepoStatus | undefined, file: string): void {
  keepFocus(root, () => {
    for (const mark of root.querySelectorAll<HTMLElement>("[data-outcome-for]")) paintOutcome(mark, status, file, mark.getAttribute("data-outcome-for") ?? "");
    for (const line of root.querySelectorAll<HTMLElement>("[data-why-for]")) paintWhy(line, status, file, line.getAttribute("data-why-for") ?? "");
    for (const line of root.querySelectorAll<HTMLElement>("[data-cited-for]")) paintCited(line, status, file, line.getAttribute("data-cited-for") ?? "");
    for (const mark of root.querySelectorAll<HTMLElement>("[data-story-tested]")) paintStory(mark, status, file, mark.getAttribute("data-story-tested") ?? "");
    for (const line of root.querySelectorAll<HTMLElement>("[data-rules-stale]")) paintStaleness(line, status);
  });
}

// ── a rule's card ──────────────────────────────────────────────────────────────────

/** The card below its heading: outcome line, citing tests, one line of the prose and the rest in Details. */
function ruleBody(screen: Screen, file: string, rule: Rule): Child[] {
  const why = h("p", { class: "rule-why", "data-why-for": rule.key });
  paintWhy(why, screen.status(), file, rule.key);
  const cited = h("p", { class: "rule-cited", "data-cited-for": rule.key });
  paintCited(cited, screen.status(), file, rule.key);
  const quint = showsQuint() ? rule.quintBlocks : [];
  const declarations = rule.declarations.filter((decl) => decl.role !== "type");
  const key = `${screen.repo}\n${file}\n${rule.key}`;
  const details = rule.prose || declarations.length || quint.length
    ? disclosure(
      {
        class: "rule-details",
        focus: `details:${rule.key}`,
        open: showsQuint() ? !closed.has(key) : opened.has(key),
        toggled: (open) => {
          if (showsQuint()) void (open ? closed.delete(key) : closed.add(key));
          else void (open ? opened.add(key) : opened.delete(key));
        },
      },
      "Details",
      rule.prose ? h("p", null, prose(rule.prose)) : null,
      declarations.length ? h("div", { class: "decls" }, declarations.map((decl) => h("code", { title: decl.signature }, decl.name))) : null,
      quint.map((block) => h("pre", { class: "quint" }, h("code", null, block.code))),
    )
    : null;
  return [why, cited, rule.prose ? h("p", { class: "rule-line" }, prose(rule.prose)) : null, details];
}

function ruleCard(screen: Screen, spec: LiterateSpec, rule: Rule, marked: string | undefined, land: boolean): HTMLElement {
  const href = specHref({ spec: spec.file, tab: "rules", rule: rule.key, try: "1" });
  const outcome = h("span", { class: "rule-outcome", "data-outcome-for": rule.key });
  paintOutcome(outcome, screen.status(), spec.file, rule.key);
  // The card's Edit control opens an editor of just this rule's section (rule-editor.ts).
  const card = editableRule(spec.file, rule, {
    className: `rule${marked === rule.key ? " highlight" : ""}`,
    id: `rule-${encodeURIComponent(rule.key)}`,
    header: [outcome, glyphs(rule), h("h4", null, rule.heading)],
    tools: [h("a", { class: "ghost-button rule-try", href, "aria-label": `Try it: ${rule.heading}`, "data-focus": `try:${rule.key}`, onclick: (event: Event) => followAgain(href, event) }, "Try it")],
    body: () => ruleBody(screen, spec.file, rule),
  });
  card.setAttribute("data-rule", rule.key);
  // The card takes focus when a repaint removes a control in it, such as Replay once the rule holds.
  card.setAttribute("tabindex", "-1");
  if (land && marked === rule.key) {
    card.setAttribute("data-scroll-target", "");
    // A rule picked on this screen comes into view, and the keyboard stays with the pick.
    if (visit.picked !== screen.address) card.setAttribute("data-landing", "");
  }
  return card;
}

/** The stories and rules in file order. `marked` is the rule the address names; `land` scrolls to it. */
export function storyList(screen: Screen, spec: LiterateSpec, marked: string | undefined, land: boolean): HTMLElement {
  const stray = strayDrafts(spec.file, spec.rules);
  if (!spec.stories.length) return h("div", { class: "stories" }, stray, emptyState("No stories yet", "Add a `## Story:` heading with an \"As a …\" line, then a `###` rule under it."));
  const stale = h("p", { class: "muted small", "data-rules-stale": "" }, "From a check before the specs changed.");
  paintStaleness(stale, screen.status());
  return h(
    "div",
    { class: "stories" },
    stray,
    stale,
    spec.stories.map((story) => {
      const tested = h("span", { class: "story-tested", "data-story-tested": String(story.line) });
      paintStory(tested, screen.status(), spec.file, String(story.line));
      return h(
        "section",
        { class: "story" },
        h("header", null, h("h3", null, storyName(story.title)), tested),
        story.text ? h("blockquote", null, prose(story.text.replace(/^>\s?/gmu, "").trim())) : null,
        story.rules.map((rule) => ruleCard(screen, spec, rule, marked, land)),
      );
    }),
  );
}

// ── Try it ─────────────────────────────────────────────────────────────────────────

/** The state graph with its invariants and goals listed below; picking one picks its rule. */
export function graphWithLists(spec: LiterateSpec, onPick: (key: string) => void): HTMLElement {
  const graph = spec.graph;
  const list = (title: string, items: Array<{ glyph: string; name: string; ruleKey: string; focus: string }>): HTMLElement => h(
    "div",
    null,
    h("span", { class: "kicker" }, title),
    items.length ? h("ul", null, items.map((item) => h("li", null, h("button", { class: "link-button", type: "button", "data-focus": item.focus, onclick: () => onPick(item.ruleKey) }, `${item.glyph} `, item.name)))) : h("p", { class: "muted" }, "None declared"),
  );
  return h(
    "div",
    { class: "states" },
    h("div", { class: "graph-frame" }, stateGraphSvg(graph, onPick)),
    h(
      "div",
      { class: "graph-legend" },
      list("Invariants", graph.invariants.map((item) => ({ glyph: "∀", name: item.name, ruleKey: item.ruleKey, focus: `invariant:${item.name}` }))),
      list("Goals", graph.goals.map((item) => ({ glyph: item.kind === "sometimes" ? "⚑" : "↝", name: item.name, ruleKey: item.ruleKey, focus: `goal:${item.name}` }))),
    ),
  );
}

/** Pick a rule: put it in the address, or bring it back into view when it is there already. */
export function pickRule(screen: Screen, href: string, within: () => Element | null, key: string): void {
  if (window.location.hash === href) {
    byData(within(), "rule", key)?.scrollIntoView({ block: "center", behavior: "smooth" });
    return;
  }
  visit.picked = addressOf(screen.repo, href);
  window.location.hash = href;
}

const NOT_BROKEN = "This rule is not broken on the last check, so there is nothing to replay.";
const needsNewerConsole = (seed: string): string => `Replay needs a newer console: ${inHub() ? "update CI Agent Sync in the CI Hub" : "restart it from an up-to-date checkout"}. Seed ${seed}.`;

/**
 * Replay the run that broke a rule, once per visit to the address. Only a broken rule has a run
 * to replay; without a status there is no telling whether it is, so the replay waits for one.
 */
function replayRun(screen: Screen, spec: LiterateSpec, key: string, seed: string): void {
  const status = screen.status();
  if (!status || visit.replayed === screen.address) return;
  visit.replayed = screen.address;
  const rule = ruleStatusOf(status, spec.file, key);
  if (rule?.outcome !== "broken") {
    startSimulation(screen.repo, spec, [], NOT_BROKEN);
    return;
  }
  const property = rule.property ?? spec.rules.find((item) => item.key === key)?.declarations.find((decl) => decl.role === "always")?.name ?? "";
  const ask = (): void => {
    const wait = awaitSimulation(screen.repo, spec, "Replaying the run with Quint…");
    fetchReplay(screen.repo, spec.moduleName, property, seed).then(
      (replay) => wait.start([...replay.history], `${replay.message} Seed ${replay.seed}.`, replay.reproduced ? replay.property : undefined),
      (error: unknown) => {
        // A console older than this page has no replay route: start from the initial state.
        if (error instanceof ApiError && error.status === 404) wait.start([], needsNewerConsole(seed));
        else wait.fail(error instanceof Error ? error.message : String(error), ask);
      },
    );
  };
  ask();
}

/** The state graph beside the simulator, at the top of the Rules tab. */
function tryPanel(screen: Screen, spec: LiterateSpec, rule: string | undefined, replay: string | undefined): HTMLElement {
  let panel: HTMLElement | null = null;
  const pick = (key: string): void => pickRule(screen, specHref({ spec: spec.file, tab: "rules", rule: key, try: "1" }), () => panel?.parentElement ?? null, key);
  const graph = graphWithLists(spec, pick);
  if (replay && rule) replayRun(screen, spec, rule, replay);
  panel = h("section", { class: "try-panel", "aria-labelledby": "try-title" }, h("h2", { id: "try-title", tabindex: "-1", "data-landing": "" }, "Try it"), graph, simulatorDock(screen.repo, spec, graph, pick));
  return panel;
}

export function rulesTab(screen: Screen): HTMLElement {
  const entry = screen.entry;
  if (!entry) {
    const readOnly = screen.status()?.read_only;
    return emptyState("No literate specs yet", readOnly ?? "A spec holds the stories and rules the check tests.", readOnly ? null : h("a", { class: "secondary-button", href: "#/home?do=new-spec", "data-focus": "new-spec" }, "New spec"));
  }
  const spec = entry.spec;
  if (!spec) return emptyState("This spec did not load", "Its problems say why.", h("a", { class: "secondary-button", href: specHref({ spec: entry.file, tab: "problems" }) }, "Open problems"));
  const rule = screen.params.get("rule") ?? undefined;
  const replay = screen.params.get("replay") ?? undefined;
  const trying = screen.params.get("try") === "1" || (replay !== undefined && rule !== undefined);
  // Try it arrives at its panel; a rule picked in the panel, and a rule alone, at the rule's card.
  const picked = visit.picked === screen.address;
  const panel = trying ? tryPanel(screen, spec, rule, replay) : null;
  if (panel && screen.arriving && !picked) panel.setAttribute("data-scroll-start", "");
  return h("div", { class: "rules" }, panel, storyList(screen, spec, rule, screen.arriving && (!trying || picked)));
}
