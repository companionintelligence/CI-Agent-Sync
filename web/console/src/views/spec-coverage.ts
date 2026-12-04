// The Spec screen's Coverage tab: the spec's stories against the tests that cite their rules,
// the checks in the repository's registry with their last results, and the prototype notes
// (prototypes.ts).

import { commandLine, h, keepFocus, mount, pill, statusTone, type Child } from "../dom.ts";
import type { LiterateSpec } from "../api.ts";
import { inRepo, type RepoStatus } from "../status.ts";
import { emit } from "../store.ts";
import { prototypesLens } from "./prototypes.ts";
import { citationsCut, loadFailure, plural, ruleStatusOf, specStatusOf, storyName, type Screen } from "./spec-common.ts";

// ── stories and tests ──────────────────────────────────────────────────────────────

/** The comment that cites a rule in a test, one line safe to paste: control characters but tabs (line breaks included), line and paragraph separators and bidi overrides become U+FFFD. A tab in the heading stays, as a citation is matched against the heading as written. */
function citation(file: string, heading: string): string {
  return `// ${file}, "${heading}"`.replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, "\ufffd");
}

/**
 * The rows, the count and, while a rule has no test, how to cite it. When test files were left
 * unread, no rule is said to have none: the note under the rows says how many were read.
 */
function paintStories(section: HTMLElement, status: RepoStatus | undefined, spec: LiterateSpec): void {
  const listed = specStatusOf(status, spec.file);
  const cut = citationsCut(status, spec.file);
  const count = section.querySelector<HTMLElement>("[data-tested-count]");
  if (count) count.textContent = listed ? `${listed.stories.tested} of ${listed.stories.total} tested` : "";
  const rows = section.querySelector<HTMLElement>(".story-rows");
  if (rows) {
    mount(rows, spec.stories.map((story) => {
      const tested = listed?.story_status.find((item) => item.line === story.line)?.tested === true;
      const files = [...new Set(story.rules.flatMap((rule) => ruleStatusOf(status, spec.file, rule.key)?.cited_by ?? []))];
      return h(
        "li",
        { class: `story-row tone-${tested ? "ok" : "muted"}`, "data-story-line": String(story.line) },
        h("span", { class: "story-mark", "aria-hidden": "true" }, tested ? "✓" : "○"),
        h("span", { class: "story-name" }, storyName(story.title), listed ? h("span", { class: "sr-only" }, tested ? " (tested)" : cut ? " (no test in the files read)" : " (not tested yet)") : null),
        h("span", { class: "muted" }, plural(story.rules.length, "rule")),
        h("span", { class: "story-tests" }, listed ? (files.length ? `cited by ${files.join(", ")}` : cut ? "no test in the files read" : "no test yet") : ""),
      );
    }));
  }
  const cite = section.querySelector<HTMLElement>("[data-cite]");
  const unread = cut ? listed?.stories.sub : undefined;
  const uncited = listed && !cut ? spec.rules.find((rule) => ruleStatusOf(status, spec.file, rule.key)?.cited_by.length === 0) : undefined;
  const drawn = unread ?? uncited?.heading ?? "";
  if (cite && cite.dataset.drawn !== drawn) {
    cite.dataset.drawn = drawn;
    cite.hidden = !drawn;
    mount(cite, unread ? h("p", { class: "muted small" }, unread) : uncited ? [h("p", { class: "muted small" }, "To cite a rule, put this comment in the test that checks it:"), commandLine(citation(spec.file, uncited.heading))] : null);
  }
}

function stories(screen: Screen, spec: LiterateSpec): HTMLElement {
  // The panel takes focus when a repaint removes a control in it, such as the citation's Copy.
  const section = h(
    "section",
    { class: "panel coverage-stories", tabindex: "-1" },
    h("header", { class: "coverage-head" }, h("h2", null, "Stories and tests"), h("span", { class: "muted small", "data-tested-count": "" })),
    spec.stories.length ? h("ul", { class: "story-rows" }) : h("p", { class: "muted" }, "No stories yet."),
    h("div", { class: "cite", "data-cite": "", "data-drawn": "none yet" }),
  );
  paintStories(section, screen.status(), spec);
  return section;
}

// ── the registry ───────────────────────────────────────────────────────────────────

function paintResults(section: HTMLElement, status: RepoStatus | undefined): void {
  const lines = status?.check.tests?.lines ?? [];
  for (const cell of section.querySelectorAll<HTMLElement>("[data-result-for]")) {
    const line = lines.find((item) => item.id === cell.getAttribute("data-result-for"));
    mount(cell, line ? [pill(line.status, statusTone(line.status)), line.detail ? h("small", null, line.detail) : null] : h("span", { class: "muted" }, "No result"));
  }
  const stale = section.querySelector<HTMLElement>("[data-results-stale]");
  if (stale) stale.hidden = !(lines.length && status?.check.tests?.stale);
}

function registry(screen: Screen): HTMLElement {
  const { registry, config, repo } = screen.payload;
  const entries: Child = registry.present && registry.entries.length
    ? h("div", { class: "table-wrap" }, h(
      "table",
      { class: "table" },
      h("thead", null, h("tr", null, ["Id", "Kind", "Tool", "Status", "Gate", "Last result"].map((label) => h("th", null, label)))),
      h("tbody", null, registry.entries.map((entry) => h(
        "tr",
        null,
        h("td", null, h("strong", null, entry.id), h("small", null, entry.title)),
        h("td", null, entry.kind),
        h("td", null, entry.tool),
        h("td", null, pill(entry.status, entry.status === "checked" || entry.status === "conformance" ? "ok" : entry.status === "draft" ? "warn" : "info")),
        h("td", null, entry.gate),
        h("td", { "data-result-for": `spec.${entry.id}` }),
      ))),
    ))
    : h("div", { class: "registry-empty" }, h("p", { class: "muted" }, "A registry lists what the repository checks and which gate each entry holds."), commandLine(inRepo(repo, "agentctl spec init --apply")));
  const section = h(
    "section",
    { class: "panel coverage-registry" },
    h("header", { class: "coverage-head" }, h("h2", null, "Checks in the registry"), h("span", { class: "muted small" }, registry.present ? `.agent-configs/specs.toml · ${plural(registry.entries.length, "entry", "entries")}` : "No spec registry")),
    h("p", { class: "muted small" }, `Specs in ${config.specDir}/ · mode ${config.mode} (${config.source})`),
    registry.issues.length ? h("ul", { class: "issue-list" }, registry.issues.map((issue) => h("li", null, pill("error", "error"), ` ${issue}`))) : null,
    entries,
    h("p", { class: "muted small", "data-results-stale": "" }, "The last results are from a run before the specs changed."),
  );
  paintResults(section, screen.status());
  return section;
}

// ── the tab ────────────────────────────────────────────────────────────────────────

function paintNotes(count: HTMLElement, status: RepoStatus | undefined): void {
  const notes = status?.counts.notes;
  count.textContent = notes ? `${notes.open} open · ${notes.done} done` : "";
}

/** Repaint the tested marks, the results and the note counts from a status. The prototype stays as it is. */
export function paintCoverage(root: HTMLElement, status: RepoStatus | undefined, spec: LiterateSpec | undefined): void {
  const section = root.querySelector<HTMLElement>(".coverage-stories");
  keepFocus(root, () => {
    if (section && spec) paintStories(section, status, spec);
    const results = root.querySelector<HTMLElement>(".coverage-registry");
    if (results) paintResults(results, status);
    const notes = root.querySelector<HTMLElement>("[data-notes-count]");
    if (notes) paintNotes(notes, status);
  });
}

/**
 * The Coverage tab. The prototype notes are built last, so that their frame is mounted in the
 * same run of microtasks that registers it (prototypes.ts, register).
 */
export async function coverageTab(screen: Screen): Promise<HTMLElement> {
  const spec = screen.entry?.spec;
  const count = h("span", { class: "muted small", "data-notes-count": "" });
  paintNotes(count, screen.status());
  const notes = h("section", { class: "panel coverage-notes", id: "coverage-notes", "aria-labelledby": "notes-title" }, h("header", { class: "coverage-head" }, h("h2", { id: "notes-title", tabindex: "-1", "data-landing": "" }, "Prototype notes"), count));
  const tab = h("div", { class: "coverage" }, spec ? stories(screen, spec) : null, registry(screen), notes);
  if (screen.arriving && screen.params.get("proto")) notes.setAttribute("data-scroll-target", "");
  notes.appendChild(await prototypesLens(screen.repo, screen.params).catch((error: unknown) => loadFailure("The prototypes did not load.", error, () => emit())));
  return tab;
}
