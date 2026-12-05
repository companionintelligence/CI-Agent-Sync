// A line diff as the console shows it: every changed line carries a visible + or - and a
// spoken label, so the change reads without colour. The diff itself comes from
// src/line-diff.ts, the same code the server uses.

import { h } from "./dom.ts";
import { diffHunks, diffStats, type DiffLine } from "../../../src/line-diff.ts";

export type DiffLabels = { removed: string; added: string };

export type DiffOptions = {
  /** Unchanged lines kept around each change. */
  context?: number;
  /** What to say when no line differs. */
  empty?: string;
  /** What the lines are, for the counts: "line" unless given. */
  unit?: string;
};

const DEFAULT_LABELS: DiffLabels = { removed: "before", added: "after" };

function unchanged(count: number): HTMLElement {
  return h("div", { class: "diff-skip" }, `⋯ ${count} unchanged line${count === 1 ? "" : "s"}`);
}

function lineRow(line: DiffLine): HTMLElement {
  const kind = line.op === "+" ? "add" : line.op === "-" ? "del" : "ctx";
  return h(
    "div",
    { class: `diff-line ${kind}` },
    h("span", { class: "diff-num", "aria-hidden": "true" }, line.a === undefined ? "" : String(line.a)),
    h("span", { class: "diff-num", "aria-hidden": "true" }, line.b === undefined ? "" : String(line.b)),
    h("span", { class: "diff-mark", "aria-hidden": "true" }, line.op === " " ? "" : line.op),
    h("span", { class: "diff-text" }, line.op === "+" ? h("span", { class: "sr-only" }, "Added: ") : line.op === "-" ? h("span", { class: "sr-only" }, "Removed: ") : null, line.text || " "),
  );
}

/** A diff with its legend and change counts; unchanged stretches fold to a count. */
export function diffView(lines: ReadonlyArray<DiffLine>, labels: DiffLabels = DEFAULT_LABELS, options: DiffOptions = {}): HTMLElement {
  const { added, removed } = diffStats(lines);
  const unit = options.unit ?? "line";
  const legend = h(
    "div",
    { class: "diff-legend" },
    h("span", { class: "diff-key del" }, h("span", { class: "diff-mark", "aria-hidden": "true" }, "-"), ` ${labels.removed}`),
    h("span", { class: "diff-key add" }, h("span", { class: "diff-mark", "aria-hidden": "true" }, "+"), ` ${labels.added}`),
    h("span", { class: "diff-count" }, `${removed} ${unit}${removed === 1 ? "" : "s"} removed, ${added} added`),
  );
  if (!added && !removed) return h("div", { class: "diff" }, legend, h("p", { class: "diff-same muted small" }, options.empty ?? "No line differs: only line endings or the final line break changed."));
  const hunks = diffHunks(lines, options.context ?? 3);
  const body = h("div", { class: "diff-body", role: "group", "aria-label": `Changes: ${removed} removed, ${added} added` });
  let shown = 0;
  for (const hunk of hunks) {
    if (hunk.skippedBefore) body.appendChild(unchanged(hunk.skippedBefore));
    for (const line of hunk.lines) body.appendChild(lineRow(line));
    shown += hunk.skippedBefore + hunk.lines.length;
  }
  if (lines.length > shown) body.appendChild(unchanged(lines.length - shown));
  return h("div", { class: "diff" }, legend, body);
}
