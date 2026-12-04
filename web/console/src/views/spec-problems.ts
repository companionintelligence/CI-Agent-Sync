// The Spec screen's Problems tab: a card for each of the spec's problems, then one for each
// problem no spec holds, then the changes waiting for sign-off, which are not problems. The
// problems come from the repository status; without it, the specs payload's load issues show
// and the rest reads as unknown.

import { commandLine, h, pill, prose, type Child } from "../dom.ts";
import { ago, inRepo, type RepoStatus } from "../status.ts";
import type { Problem, ProblemKind } from "../../../../src/status-contract.ts";
import { groupFindings, sectionTitle } from "../../../../src/review-findings.ts";
import { disclosure, followAgain, plural, specHref, specStatusOf, type Screen } from "./spec-common.ts";

const KINDS: Record<ProblemKind, string> = { issue: "Spec", rule: "Rule", goal: "Goal", stage: "Check", test: "Test" };

/** The "How to fix" disclosures open, by repository and problem, so a redraw keeps them. */
const openFixes = new Set<string>();

/** The spec's problems and those that belong to no spec. */
function problemsOf(screen: Screen): { mine: Problem[]; shared: Problem[] } {
  const file = screen.entry?.file;
  const status = screen.status();
  if (status) {
    return { mine: status.problems.filter((problem) => file !== undefined && problem.spec === file), shared: status.problems.filter((problem) => problem.spec === undefined) };
  }
  const specs = new Set(screen.payload.specs.map((spec) => spec.file));
  const issues = screen.payload.issues.map((issue, index): Problem => ({
    id: `issue:${issue.file}:${issue.line ?? index}`,
    kind: "issue",
    ...(specs.has(issue.file) ? { spec: issue.file } : {}),
    title: issue.message,
    detail: [specs.has(issue.file) ? issue.path : `${issue.file}${issue.path ? ` ${issue.path}` : ""}`, issue.line ? `Line ${issue.line}.` : ""].filter(Boolean).join(" · "),
    fix: "",
    route: "",
    stale: false,
  }));
  return { mine: issues.filter((problem) => file !== undefined && problem.spec === file), shared: issues.filter((problem) => problem.spec === undefined) };
}

/** How many problem cards the tab shows: what its label counts. */
export function problemTotal(screen: Screen): number {
  const { mine, shared } = problemsOf(screen);
  return mine.length + shared.length;
}

function actions(problem: Problem): Child[] {
  const link = (label: string, href: string, focus: string): HTMLElement => h("a", { class: "secondary-button", href, "data-focus": `${focus}:${problem.id}`, onclick: (event: Event) => followAgain(href, event) }, label);
  const { spec, rule, seed } = problem;
  if ((problem.kind === "rule" || problem.kind === "goal") && spec && rule) {
    const open = link("Open rule", specHref({ spec, tab: "rules", rule }), "open");
    if (problem.kind === "goal") return [link("Try it", specHref({ spec, tab: "rules", rule, try: "1" }), "try"), open];
    return [seed ? link("Replay", specHref({ spec, tab: "rules", rule, replay: seed }), "replay") : null, open];
  }
  if (problem.kind === "issue" && spec) return [link("Edit source", specHref({ spec, view: "source" }), "edit")];
  if (problem.kind === "stage" || problem.kind === "test") return [link("Check details", "#/home?details=check", "details")];
  return [];
}

function problemCard(screen: Screen, problem: Problem): HTMLElement {
  const goal = problem.kind === "goal";
  const key = `${screen.repo}\n${problem.id}`;
  const buttons = actions(problem).filter(Boolean);
  const fix = problem.fix
    ? disclosure({ class: "how-to-fix", focus: `fix:${problem.id}`, open: openFixes.has(key), toggled: (open) => void (open ? openFixes.add(key) : openFixes.delete(key)) }, "How to fix", h("p", null, prose(problem.fix)))
    : null;
  return h(
    "article",
    { class: `problem tone-${goal ? "warn" : "error"}`, "data-problem": problem.id },
    h("header", null, h("span", { class: "problem-glyph", "aria-hidden": "true" }, goal ? "!" : "✗"), h("h3", null, problem.title), h("span", { class: "problem-kind" }, KINDS[problem.kind])),
    problem.detail ? h("p", null, prose(problem.detail)) : null,
    problem.stale ? h("p", { class: "muted small" }, "From a check before the specs changed.") : null,
    buttons.length || fix ? h("div", { class: "problem-actions" }, buttons, fix) : null,
    problem.command ? commandLine(inRepo(screen.payload.repo, problem.command)) : null,
  );
}

/** When there is nothing to fix: what the last check found, or the way to run one. */
function lastCheck(screen: Screen, status: RepoStatus): HTMLElement {
  const check = status.check;
  if (check.state === "running") return h("p", { class: "muted" }, "Checking…");
  if (!check.last) return h("div", { class: "row wrap" }, h("span", { class: "muted" }, "Not checked yet."), h("a", { class: "secondary-button", href: "#/home?do=run-check", "data-focus": "run-check" }, "Run check"));
  const rules = screen.entry ? specStatusOf(status, screen.entry.file)?.rules : undefined;
  const held = rules?.total ? `: ${rules.hold} of ${rules.total} ${rules.total === 1 ? "rule holds" : "rules hold"}` : "";
  return h("p", { class: "muted" }, `Checked ${ago(check.last.at)}${held}.`, check.stale ? " From a check before the specs changed." : "");
}

/**
 * The review findings of this spec and of no spec, one row per section, linking to its diff in
 * Review. The count is of changes, as Review and the header count them.
 */
function waiting(screen: Screen): HTMLElement | null {
  const files = screen.payload.specs.map((spec) => spec.file);
  const loaded = new Set(files);
  const selected = screen.entry?.file;
  const findings = screen.payload.review.findings;
  const { here, outside } = groupFindings(findings, files, selected);
  const groups = [...here, ...outside];
  if (!groups.length) return null;
  const changes = findings.filter((finding) => finding.specFile === undefined || finding.specFile === selected || !loaded.has(finding.specFile)).length;
  return h(
    "section",
    { class: "waiting", "aria-labelledby": "waiting-title" },
    h("header", null, h("h2", { id: "waiting-title" }, "Waiting for sign-off"), h("span", { class: "muted small" }, plural(changes, "change"))),
    h(
      "ul",
      { class: "waiting-list" },
      groups.map((group) => {
        const href = specHref({ spec: selected, view: "review", rule: group.key });
        return h(
          "li",
          null,
          h("span", { class: "waiting-kinds" }, group.kinds.map((kind) => pill(kind, kind === "declassify" ? "error" : "warn"))),
          h("a", { href, "data-focus": `waiting:${group.spec ?? ""}#${group.key}` }, sectionTitle(group, group.spec === undefined || loaded.has(group.spec))),
        );
      }),
    ),
  );
}

export function problemsTab(screen: Screen): HTMLElement {
  const { mine, shared } = problemsOf(screen);
  const status = screen.status();
  const parts: Child[] = [];
  if (!status) parts.push(h("p", { class: "muted problems-unknown" }, `${mine.length || shared.length ? "Other problems" : "Problems"} are unknown until the status loads.`));
  else if (screen.entry ? !mine.length : !shared.length) parts.push(h("p", { class: "problems-none" }, screen.entry ? "Nothing to fix in this spec." : "Nothing to fix in this repository."));
  if (!mine.length && !shared.length && status) parts.push(lastCheck(screen, status));
  parts.push(mine.map((problem) => problemCard(screen, problem)));
  if (shared.length) {
    const cards = shared.map((problem) => problemCard(screen, problem));
    parts.push(screen.entry ? h("section", { class: "problems-shared" }, h("h2", null, "For the whole repository"), cards) : cards);
  }
  parts.push(waiting(screen));
  return h("div", { class: "problems" }, parts);
}
