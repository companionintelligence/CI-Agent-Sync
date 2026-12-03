// Review diffs in the Review lens: for each finding, the text that was signed off against the
// text now. The server reads the signed-off side from git (the commit that last changed
// spec/lock.json); the lens draws without waiting and fills each diff in when it arrives.

import { h, mount } from "../dom.ts";
import { get, type ReviewFinding, type SpecsPayload } from "../api.ts";
import { diffView } from "../diff-view.ts";
import type { DiffLine } from "../../../../src/line-diff.ts";

type ReviewDiff = { spec?: string; key: string; path: string; section: "document" | "story" | "rule" | "contract"; lines: DiffLine[]; added: number; removed: number; reason?: string; truncated?: boolean };
type ReviewDiffPayload = { status: string; repo: string; lock: { file: string; commit?: string; date?: string; subject?: string }; reason?: string; diffs: ReviewDiff[] };

/** One request per spec payload: a reload of the specs fetches the diffs again. */
const cache = new WeakMap<SpecsPayload, Promise<ReviewDiffPayload>>();

function reviewDiffs(repo: string, payload: SpecsPayload): Promise<ReviewDiffPayload> {
  let pending = cache.get(payload);
  if (!pending) {
    pending = get<ReviewDiffPayload>(`/api/console/review-diff?repo=${encodeURIComponent(repo)}`);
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

function findingDiff(diffs: ReviewDiffPayload, finding: ReviewFinding, open: boolean): HTMLElement | null {
  const diff = diffs.diffs.find((item) => item.key === finding.key && item.spec === finding.specFile);
  if (!diff) return null;
  return h(
    "details",
    { class: "finding-diff", open },
    h("summary", null, "Changes since sign-off", h("span", { class: "muted" }, ` · ${diff.removed} removed, ${diff.added} added`)),
    diff.reason ? h("p", { class: "muted small" }, diff.reason) : null,
    diffView(diff.lines, { removed: "signed off", added: "now" }),
    diff.truncated ? h("p", { class: "muted small" }, "Each side shows its first 1,000 lines.") : null,
  );
}

/**
 * Fill `source` with where the signed-off text comes from, and each finding's slot with its
 * diff. The lens is already on screen; this only adds to it.
 */
export function showReviewDiffs(repo: string, payload: SpecsPayload, source: HTMLElement, slots: ReadonlyArray<readonly [ReviewFinding, HTMLElement]>): void {
  if (!slots.length) return;
  source.textContent = "Reading the signed-off text from git…";
  reviewDiffs(repo, payload).then(
    (diffs) => {
      mount(source, sourceLine(diffs));
      for (const [finding, slot] of slots) mount(slot, findingDiff(diffs, finding, slots.length <= 3));
    },
    (error: unknown) => {
      source.textContent = `The diffs could not load: ${error instanceof Error ? error.message : String(error)}`;
    },
  );
}
