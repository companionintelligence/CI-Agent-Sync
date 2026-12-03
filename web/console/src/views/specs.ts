import { commandLine, confirmDialog, emptyState, h, mount, pill, prose, toast, type Child } from "../dom.ts";
import { api, type LiterateSpec, type Rule, type SpecsPayload } from "../api.ts";
import { currentRepo, emit, loadSpecs, store, track } from "../store.ts";
import { stateGraphSvg } from "../graph.ts";
import { draftCount, editableRule, strayDrafts } from "./rule-editor.ts";
import { showReviewDiffs } from "./review-diff.ts";
import { prototypesLens } from "./prototypes.ts";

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

const LENSES = ["stories", "states", "split", "source", "review", "prototypes"] as const;
type Lens = (typeof LENSES)[number];
const LENS_TITLES: Record<Lens, string> = { stories: "Stories", states: "States", split: "Split", source: "Source", review: "Review", prototypes: "Prototypes" };

let showQuint = localStorage.getItem("ci-agent-sync.console.quint") === "1";

function glyphs(rule: Rule): HTMLElement {
  const roles = new Set(rule.declarations.map((decl) => decl.role));
  const marks = ROLE_GLYPHS.filter(([role]) => roles.has(role));
  if (!rule.quintBlocks.length) return h("span", { class: "glyphs" }, h("span", { class: "glyph empty", title: "No Quint yet" }, "∅"));
  return h("span", { class: "glyphs" }, marks.map(([, glyph, label]) => h("span", { class: "glyph", title: label }, glyph)));
}

function specState(spec: LiterateSpec, payload: SpecsPayload): { tone: "ok" | "warn" | "error"; label: string } {
  if (payload.issues.some((issue) => issue.file === spec.file)) return { tone: "error", label: "has issues" };
  const pending = payload.review.findings.filter((finding) => finding.specFile === spec.file || finding.key.startsWith(spec.file)).length;
  if (!payload.review.lockPresent || pending) return { tone: "warn", label: pending ? `${pending} to review` : "not signed off" };
  return { tone: "ok", label: "signed off" };
}

function ruleCard(file: string, rule: Rule, highlight: string | null): HTMLElement {
  // The card's Edit control opens an editor of just this rule's section (rule-editor.ts).
  return editableRule(file, rule, {
    className: `rule${highlight === rule.key ? " highlight" : ""}`,
    id: `rule-${encodeURIComponent(rule.key)}`,
    header: [glyphs(rule), h("h4", null, rule.heading)],
    body: () => [
      rule.prose ? h("p", null, prose(rule.prose)) : null,
      showQuint ? rule.quintBlocks.map((block) => h("pre", { class: "quint" }, h("code", null, block.code))) : null,
      rule.declarations.length ? h("div", { class: "decls" }, rule.declarations.filter((decl) => decl.role !== "type").map((decl) => h("code", { title: decl.signature }, decl.name))) : null,
    ],
  });
}

function storiesLens(spec: LiterateSpec, highlight: string | null): HTMLElement {
  if (!spec.stories.length) return emptyState("No stories yet", "Add a `## Story:` heading with an \"As a …\" line, then a `###` rule under it.");
  return h(
    "div",
    { class: "stories" },
    strayDrafts(spec.file, spec.rules),
    spec.stories.map((story) =>
      h(
        "section",
        { class: "story" },
        h("header", null, h("span", { class: "kicker" }, "Story"), h("h3", null, story.title.replace(/^Story:\s*/iu, ""))),
        story.text ? h("blockquote", null, prose(story.text.replace(/^>\s?/gmu, "").trim())) : null,
        story.rules.map((rule) => ruleCard(spec.file, rule, highlight)),
      ),
    ),
  );
}

function statesLens(spec: LiterateSpec, onPick: (key: string) => void): HTMLElement {
  const graph = spec.graph;
  return h(
    "div",
    { class: "states" },
    h("div", { class: "graph-frame" }, stateGraphSvg(graph, onPick)),
    h(
      "div",
      { class: "graph-legend" },
      h("div", null, h("span", { class: "kicker" }, "Invariants"), graph.invariants.length ? h("ul", null, graph.invariants.map((item) => h("li", null, h("button", { class: "link-button", type: "button", onclick: () => onPick(item.ruleKey) }, "∀ ", item.name)))) : h("p", { class: "muted" }, "None declared")),
      h("div", null, h("span", { class: "kicker" }, "Goals"), graph.goals.length ? h("ul", null, graph.goals.map((item) => h("li", null, h("button", { class: "link-button", type: "button", onclick: () => onPick(item.ruleKey) }, item.kind === "sometimes" ? "⚑ " : "↝ ", item.name)))) : h("p", { class: "muted" }, "None declared")),
    ),
  );
}

/** Unsaved editor text by repo and file, so a redraw never loses what someone typed. */
const drafts = new Map<string, string>();

async function sourceLens(spec: LiterateSpec): Promise<HTMLElement> {
  const source = await api.specSource(store.repo, spec.file);
  const draftKey = `${store.repo}:${spec.file}`;
  const status = h("span", { class: "muted small" });
  const describe = () => {
    status.textContent = `${spec.file} · ${area.value.split("\n").length} lines${drafts.has(draftKey) ? " · unsaved changes" : ""}`;
  };
  const area = h("textarea", {
    class: "source-editor",
    spellcheck: "false",
    "aria-label": `Markdown of ${spec.file}`,
    oninput: () => {
      if (area.value === source.content) drafts.delete(draftKey);
      else drafts.set(draftKey, area.value);
      describe();
    },
  }, drafts.get(draftKey) ?? source.content) as HTMLTextAreaElement;
  describe();
  const save = h("button", {
    class: "primary-button",
    type: "button",
    onclick: async () => {
      if (area.value === source.content) return toast("No changes to save", "muted");
      const ok = await confirmDialog("Save this spec?", h("p", null, "Writes ", h("code", null, spec.file), " in ", h("strong", null, currentRepo()?.name ?? "the repository"), ". Changed rules show up in Review until someone signs off."), "Save spec");
      if (!ok) return;
      try {
        await track("Save spec", () => api.specSave(store.repo, spec.file, area.value));
        source.content = area.value;
        drafts.delete(draftKey);
        store.specs.delete(store.repo);
        toast(`Saved ${spec.file}`, "ok");
        emit();
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), "error");
      }
    },
  }, "Save spec");
  const discard = h("button", { class: "secondary-button", type: "button", onclick: () => { area.value = source.content; drafts.delete(draftKey); describe(); } }, "Discard");
  return h("div", { class: "source" }, h("div", { class: "source-bar" }, status, h("div", { class: "row" }, discard, save)), area);
}

function reviewLens(spec: LiterateSpec, payload: SpecsPayload): HTMLElement {
  const findings = payload.review.findings.filter((finding) => finding.specFile === spec.file || finding.key.startsWith(spec.file));
  // Each finding's diff against the signed-off text arrives from git after the lens is drawn.
  const source = h("p", { class: "review-source muted small", "aria-live": "polite" });
  const slots = findings.map((finding) => [finding, h("div", { class: "finding-diff-slot" })] as const);
  showReviewDiffs(store.repo, payload, source, slots);
  const all = payload.review.findings;
  const signOff = h("button", {
    class: "primary-button",
    type: "button",
    disabled: !all.length && payload.review.lockPresent,
    onclick: async () => {
      const ok = await confirmDialog(
        "Sign off every pending change?",
        h("div", null,
          h("p", null, "Reruns all ten stages and, if none fails, records the current specs in ", h("code", null, "spec/lock.json"), ". This is a person's sign-off; agents must not do it for you."),
          h("ul", { class: "finding-list compact" }, all.slice(0, 12).map((finding) => h("li", null, pill(finding.kind, "warn"), " ", finding.detail))),
          all.length > 12 ? h("p", { class: "muted" }, `and ${all.length - 12} more`) : null,
        ),
        "Sign off",
      );
      if (!ok) return;
      try {
        const result = await track("Sign off", () => api.specAccept(store.repo));
        toast(result.message ?? "Signed off", result.status === "ok" ? "ok" : "error");
        store.specs.delete(store.repo);
        emit();
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), "error");
      }
    },
  }, "Sign off");
  return h(
    "div",
    { class: "review" },
    h("div", { class: "review-head" }, h("p", null, payload.review.lockPresent ? `${all.length} change${all.length === 1 ? "" : "s"} in this repository await sign-off; ${findings.length} in this spec.` : "No spec/lock.json yet: the first sign-off creates it."), signOff),
    findings.length ? source : null,
    findings.length
      ? h("ul", { class: "finding-list" }, slots.map(([finding, slot]) => h("li", null, pill(finding.kind, finding.kind === "declassify" ? "error" : "warn"), h("span", null, finding.detail), slot)))
      : emptyState("Nothing to review here", "Every story, rule and contract in this spec matches its signed-off fingerprint."),
    commandLine("./bin/agentctl spec review --repo ."),
  );
}

async function newSpecButton(): Promise<void> {
  const input = h("input", { type: "text", placeholder: "notes or billing/refunds", "aria-label": "Spec area name", autocomplete: "off" }) as HTMLInputElement;
  const ok = await confirmDialog("New spec", h("div", null, h("p", null, "Writes a starter ", h("code", null, "spec/<area>/index.md"), " with one story and rule. It never overwrites a file with content."), input), "Create spec");
  if (!ok) return;
  try {
    const result = await track("New spec", () => api.specNew(store.repo, input.value.trim()));
    toast(result.message ?? "Created", result.status === "ok" ? "ok" : "error");
    store.specs.delete(store.repo);
    emit();
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), "error");
  }
}

export async function specsView(params: URLSearchParams): Promise<Child> {
  const payload = await loadSpecs();
  const repo = currentRepo();
  const head = h(
    "header",
    { class: "view-head" },
    h("div", null, h("span", { class: "kicker" }, "Specs"), h("h1", null, `${payload.specs.length} literate spec${payload.specs.length === 1 ? "" : "s"}`), h("p", { class: "lede" }, `${repo?.name ?? payload.repo.name} · ${payload.config.specDir}/ · mode ${payload.config.mode} (${payload.config.source})`)),
    h("div", { class: "head-actions" }, h("button", { class: "secondary-button", type: "button", onclick: () => void newSpecButton() }, "New spec")),
  );
  const lens = (LENSES as readonly string[]).includes(params.get("lens") ?? "") ? (params.get("lens") as Lens) : "stories";
  if (!payload.specs.length) {
    // Prototypes come before specs in the pipeline, so the lens works without any spec.
    if (lens === "prototypes") return h("div", { class: "view" }, head, h("section", { class: "spec-main" }, h("header", { class: "spec-title" }, h("h2", null, "Prototypes")), await prototypesLens(params)), registryPanel(payload));
    return h("div", { class: "view" }, head, emptyState("No literate specs in this repository", h("span", null, "Create one with New spec, or run ", h("code", null, "agentctl spec new --repo . --name <area>"), ". Pick another repository in the sidebar to browse its specs."), h("a", { class: "secondary-button", href: "#/specs?lens=prototypes" }, "Open prototypes")), registryPanel(payload));
  }
  const selected = payload.specs.find((spec) => spec.file === params.get("spec")) ?? payload.specs[0];
  let highlight = params.get("rule");
  const go = (next: Record<string, string>) => {
    const query = new URLSearchParams({ spec: selected.file, lens, ...(highlight ? { rule: highlight } : {}), ...next });
    window.location.hash = `/specs?${query.toString()}`;
  };
  const pick = (key: string) => go({ rule: key, lens: lens === "states" ? "split" : lens });

  const rail = h(
    "nav",
    { class: "spec-rail", "aria-label": "Specs" },
    payload.specs.map((spec) => {
      const state = specState(spec, payload);
      return h(
        "a",
        { href: `#/specs?spec=${encodeURIComponent(spec.file)}&lens=${lens}`, class: spec.file === selected.file ? "active" : "" },
        h("span", { class: `dot tone-${state.tone}`, title: state.label }),
        h("span", { class: "rail-title" }, spec.title || spec.moduleName),
        h("small", null, `${spec.rules.length} rule${spec.rules.length === 1 ? "" : "s"}`),
      );
    }),
  );

  const body = h("div", { class: "lens-body" });
  const tabs = h(
    "div",
    { class: "lens-tabs", role: "tablist" },
    LENSES.map((item) => {
      const drafted = item === "stories" ? draftCount(store.repo, selected.file) : 0;
      const label = item === "review" ? `Review${payload.review.findings.length ? ` ${payload.review.findings.length}` : ""}` : drafted ? `Stories · ${drafted} unsaved` : LENS_TITLES[item];
      return h("button", { type: "button", role: "tab", "aria-selected": item === lens ? "true" : "false", class: item === lens ? "active" : "", onclick: () => go({ lens: item }) }, label);
    }),
    h("label", { class: "toggle" }, h("input", { type: "checkbox", checked: showQuint, onchange: (event: Event) => { showQuint = (event.target as HTMLInputElement).checked; localStorage.setItem("ci-agent-sync.console.quint", showQuint ? "1" : "0"); emit(); } }), "Show Quint"),
  );

  if (lens === "stories") mount(body, storiesLens(selected, highlight));
  else if (lens === "states") mount(body, statesLens(selected, pick));
  else if (lens === "split") mount(body, h("div", { class: "split" }, storiesLens(selected, highlight), statesLens(selected, (key) => { highlight = key; pick(key); })));
  else if (lens === "source") mount(body, await sourceLens(selected));
  else if (lens === "prototypes") mount(body, await prototypesLens(params));
  else mount(body, reviewLens(selected, payload));

  if (highlight) queueMicrotask(() => document.getElementById(`rule-${encodeURIComponent(highlight!)}`)?.scrollIntoView({ block: "center", behavior: "smooth" }));

  const issues = payload.issues.filter((issue) => issue.file === selected.file);
  return h(
    "div",
    { class: "view" },
    head,
    h(
      "div",
      { class: "spec-layout" },
      rail,
      h(
        "section",
        { class: "spec-main" },
        h("header", { class: "spec-title" }, h("div", null, h("h2", null, selected.title || selected.moduleName), h("p", { class: "muted small" }, selected.file, selected.owner ? ` · owner ${selected.owner}` : "", ` · ${selected.lines} lines`)), (() => { const state = specState(selected, payload); return pill(state.label, state.tone); })()),
        selected.intro ? h("p", { class: "intro" }, prose(selected.intro)) : null,
        issues.length ? h("ul", { class: "issue-list" }, issues.map((issue) => h("li", null, pill("issue", "error"), ` ${issue.path ? `${issue.path}: ` : ""}${issue.message}${issue.line ? ` (line ${issue.line})` : ""}`))) : null,
        tabs,
        body,
      ),
    ),
    registryPanel(payload),
  );
}

function registryPanel(payload: SpecsPayload): HTMLElement {
  const registry = payload.registry;
  return h(
    "section",
    { class: "panel" },
    h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Registry"), h("h2", null, registry.present ? `.agent-configs/specs.toml · ${registry.entries.length} entr${registry.entries.length === 1 ? "y" : "ies"}` : "No spec registry")),
    registry.issues.length ? h("ul", { class: "issue-list" }, registry.issues.map((issue) => h("li", null, pill("error", "error"), ` ${issue}`))) : null,
    registry.present && registry.entries.length
      ? h("table", { class: "table" }, h("thead", null, h("tr", null, ["Id", "Kind", "Tool", "Status", "Gate"].map((label) => h("th", null, label)))), h("tbody", null, registry.entries.map((entry) => h("tr", null, h("td", null, h("strong", null, entry.id), h("small", null, entry.title)), h("td", null, entry.kind), h("td", null, entry.tool), h("td", null, pill(entry.status, entry.status === "checked" || entry.status === "conformance" ? "ok" : entry.status === "draft" ? "warn" : "info")), h("td", null, entry.gate)))))
      : h("div", null, h("p", { class: "muted" }, "A registry lists what the repository checks and which gate each entry holds."), commandLine("./bin/agentctl spec init --repo . --apply")),
  );
}
