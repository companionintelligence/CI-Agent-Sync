// Review's findings and their diffs. Findings come from the specs payload, one entry per
// section (a spec file and key) with every kind the ledger reports for it: the selected spec's
// first, then links to the other specs with changes, then what no spec holds (`//@` contracts
// and spec files removed since sign-off), which a sign-off covers all the same. Each section's
// diff against the signed-off text comes from git (GET /api/console/review-diff, the commit that
// last changed spec/lock.json); Review draws without waiting and fills each diff in.

import { emptyState, h, mount, pill, type Child } from "../dom.ts";
import { get, type SpecsPayload } from "../api.ts";
import { diffView } from "../diff-view.ts";
import type { DiffLine } from "../../../../src/line-diff.ts";
import { groupFindings, sectionTitle, type FindingGroup } from "../../../../src/review-findings.ts";
import { specHref } from "./spec-common.ts";

type ReviewDiff = {
  spec?: string;
  key: string;
  path: string;
  section: "document" | "story" | "rule" | "contract";
  kinds: string[];
  lines: DiffLine[];
  added: number;
  removed: number;
  reason?: string;
  dependency?: { symbol: string; spec: string; key: string };
  compares?: "links";
  truncated?: boolean;
};
type ReviewDiffPayload = { status: string; repo: string; lock: { file: string; commit?: string; date?: string; subject?: string }; reason?: string; diffs: ReviewDiff[] };

/**
 * One request per spec payload, for the payload's own repository, so the answer kept for a
 * payload is always its repository's: a reload of the specs fetches the diffs again.
 */
const cache = new WeakMap<SpecsPayload, Promise<ReviewDiffPayload>>();

function reviewDiffs(payload: SpecsPayload): Promise<ReviewDiffPayload> {
  let pending = cache.get(payload);
  if (!pending) {
    pending = get<ReviewDiffPayload>(`/api/console/review-diff?repo=${encodeURIComponent(payload.repo.id)}`);
    cache.set(payload, pending);
    pending.catch(() => cache.delete(payload));
  }
  return pending;
}

function sourceLine(diffs: ReviewDiffPayload): HTMLElement {
  if (diffs.reason || !diffs.lock.commit) return h("span", null, diffs.reason ?? "The signed-off text is not available.");
  const date = diffs.lock.date ? new Date(diffs.lock.date) : undefined;
  return h(
    "span",
    null,
    "Each change is shown against ",
    h("code", null, diffs.lock.file),
    " as committed in ",
    h("code", null, diffs.lock.commit),
    date && !Number.isNaN(date.getTime()) ? ` on ${date.toLocaleDateString()}` : "",
    diffs.lock.subject ? ` (“${diffs.lock.subject}”)` : "",
    ".",
  );
}

/** Review on one spec, at one section. */
export function reviewHref(file: string, key?: string): string {
  return specHref({ spec: file, view: "review", rule: key });
}

function summaryText(diff: ReviewDiff): string {
  if (diff.compares === "links") return `Links since sign-off · ${diff.removed} removed, ${diff.added} added`;
  if (!diff.added && !diff.removed) return "Text since sign-off · no line differs";
  return `Changes since sign-off · ${diff.removed} removed, ${diff.added} added`;
}

function groupDiff(diffs: ReviewDiffPayload, group: FindingGroup, open: boolean, loaded: ReadonlySet<string>): HTMLElement | null {
  const diff = diffs.diffs.find((item) => item.key === group.key && item.spec === group.spec);
  if (!diff) return group.kinds.every((kind) => kind === "obsolete-exception") ? null : h("p", { class: "muted small" }, "There is no text to compare for this change.");
  const dependency = diff.dependency;
  // The rule a model changed through has its own diff: link to it when the payload has one.
  const dependencyLink = dependency && diffs.diffs.some((item) => item.spec === dependency.spec && item.key === dependency.key) && loaded.has(dependency.spec)
    ? h("p", { class: "small" }, "Its model changed through ", h("code", null, dependency.symbol), ": ", h("a", { href: reviewHref(dependency.spec, dependency.key) }, `see the diff of “${dependency.key}”`), ".")
    : null;
  return h(
    "details",
    { class: "finding-diff", open },
    h("summary", null, summaryText(diff)),
    diff.reason ? h("p", { class: "muted small" }, diff.reason) : null,
    dependencyLink,
    diffView(diff.lines, { removed: "signed off", added: "now" }, { empty: "No line of this section differs from the signed-off text.", unit: diff.compares === "links" ? "link" : "line" }),
    diff.truncated ? h("p", { class: "muted small" }, "Each side shows its first 1,000 lines.") : null,
  );
}

function findingItem(group: FindingGroup, slot: HTMLElement, loaded: boolean, here: boolean, highlight: string | null): HTMLElement {
  const details = group.details.map((detail) => (group.spec !== undefined && detail.startsWith(`${group.spec}: `) ? detail.slice(group.spec.length + 2) : detail));
  const marked = here && highlight === group.key;
  return h(
    "li",
    // The marked section takes the keyboard when its address is followed.
    { class: `finding${marked ? " highlight" : ""}`, ...(here ? { id: `rule-${encodeURIComponent(group.key)}` } : {}), ...(marked ? { tabindex: "-1" } : {}) },
    group.kinds.map((kind) => pill(kind, kind === "declassify" ? "error" : "warn")),
    h("strong", null, sectionTitle(group, loaded)),
    h("span", { class: "finding-details muted small" }, details.join("; ")),
    slot,
  );
}

/**
 * The findings part of Review for the payload's repository: `selected` is the spec on screen
 * (none when the repository has no spec left), `highlight` a section key to mark.
 */
export function reviewFindings(payload: SpecsPayload, selected: string | undefined, highlight: string | null): HTMLElement {
  const files = payload.specs.map((spec) => spec.file);
  const loaded = new Set(files);
  const { here, elsewhere, outside } = groupFindings(payload.review.findings, files, selected);
  const source = h("p", { class: "review-source muted small", "aria-live": "polite" });
  const slots: Array<[FindingGroup, HTMLElement]> = [];
  const list = (groups: FindingGroup[], mine: boolean): HTMLElement => h(
    "ul",
    { class: "finding-list" },
    groups.map((group) => {
      const slot = h("div", { class: "finding-diff-slot" });
      slots.push([group, slot]);
      return findingItem(group, slot, group.spec === undefined || loaded.has(group.spec), mine, highlight);
    }),
  );

  const parts: Child[] = [];
  const total = here.length + outside.length + elsewhere.length;
  if (!total) {
    // Without a lock nothing was ever signed off to match, and Review's head line says so.
    if (payload.review.lockPresent) parts.push(emptyState("Nothing to review", "Every story, rule and contract in this repository matches its signed-off fingerprint."));
  } else {
    parts.push(source);
    if (selected !== undefined) {
      parts.push(here.length
        ? list(here, true)
        : h("p", { class: "muted" }, "Nothing to review in this spec: every story and rule matches its signed-off fingerprint. The changes below are elsewhere in the repository."));
    }
    if (elsewhere.length) {
      parts.push(h(
        "p",
        { class: "review-elsewhere small" },
        selected === undefined ? "Specs with changes: " : "Other specs with changes: ",
        elsewhere.map((item, index) => [index ? ", " : "", h("a", { href: reviewHref(item.file) }, item.file), ` (${item.sections} section${item.sections === 1 ? "" : "s"})`]),
      ));
    }
    if (outside.length) {
      parts.push(h(
        "section",
        { class: "review-outside", "aria-label": "Changes outside the specs" },
        h("h3", null, selected === undefined ? "Changes in this repository" : "Outside this spec"),
        h("p", { class: "muted small" }, "These belong to no spec in the list: ", h("code", null, "//@"), " contracts in the source, spec files removed since the last sign-off and unproved exceptions that no longer apply. A sign-off covers them as well."),
        list(outside, false),
      ));
    }
  }

  if (slots.length) {
    source.textContent = "Reading the signed-off text from git…";
    const openAll = slots.length <= 3;
    reviewDiffs(payload).then(
      (diffs) => {
        mount(source, sourceLine(diffs));
        for (const [group, slot] of slots) mount(slot, groupDiff(diffs, group, openAll || (group.spec === selected && group.key === highlight), loaded));
      },
      (error: unknown) => {
        source.textContent = `The diffs could not load: ${error instanceof Error ? error.message : String(error)}`;
      },
    );
  }
  return h("div", { class: "review-findings" }, parts);
}
