// Shared by the Spec screen's modules (views/spec-screen.ts, spec-problems.ts, spec-rules.ts
// and spec-coverage.ts) and by the views it holds: its addresses, what each tab is given, what
// one visit to an address has done, and the words and controls the tabs have in common.

import { h, type Child } from "../dom.ts";
import { emit } from "../store.ts";
import type { LiterateSpec, SpecsPayload } from "../api.ts";
import type { RepoStatus } from "../status.ts";
import type { RuleStatus, SpecStatus } from "../../../../src/status-contract.ts";

export const TABS = ["problems", "rules", "coverage"] as const;
export type Tab = (typeof TABS)[number];
/** The views that take the whole screen: Edit source (as text or side by side) and Review. */
export type Layout = "source" | "split" | "review";

/** One spec the screen can show: what the specs payload and the repository status say about it. */
export type SpecEntry = { readonly file: string; readonly title: string; readonly spec?: LiterateSpec; readonly status?: SpecStatus };

/** What each tab and view draws from. */
export type Screen = {
  /** The repository every control on the screen acts on, whatever is picked later. */
  readonly repo: string;
  readonly payload: SpecsPayload;
  /** The spec on screen; none in a repository without literate specs. */
  readonly entry?: SpecEntry;
  readonly params: URLSearchParams;
  /** The status the screen draws from: the one it loaded with, or a newer one heard since. */
  readonly status: () => RepoStatus | undefined;
  /** The address as drawn, in one spelling, with its repository. */
  readonly address: string;
  /** The first drawing of this address, which goes to the place the address names. */
  readonly arriving: boolean;
};

const ORDER = ["spec", "view", "tab", "proto", "rule", "replay", "try", "do"] as const;

/** A Spec screen address, its parameters in one order, so equal addresses read the same. */
export function specHref(query: Partial<Record<(typeof ORDER)[number], string>>): string {
  const params = new URLSearchParams();
  for (const key of ORDER) {
    const value = query[key];
    if (value) params.set(key, value);
  }
  const text = params.toString();
  return text ? `#/spec?${text}` : "#/spec";
}

/** An address as `Screen.address` spells it. */
export function addressOf(repo: string, href: string): string {
  return `${repo}\n${href}`;
}

/**
 * What a drawing of an address has done, which a redraw of it must not repeat: where it
 * arrived, the replay it asked for and the do= it carried out; and the rule picked on screen
 * that led here. A move to another address, or back to this one, starts a new visit.
 */
export const visit: { landed?: string; replayed?: string; acted?: string; picked?: string } = {};

/**
 * Following a link to the address on screen changes nothing for the browser: visit it anew.
 * The palette, which has no link to stop, calls it without an event.
 */
export function followAgain(href: string, event?: Event): void {
  if (window.location.hash !== href) return;
  event?.preventDefault();
  visit.landed = undefined;
  visit.replayed = undefined;
  visit.acted = undefined;
  emit();
}

export function specStatusOf(status: RepoStatus | undefined, file: string): SpecStatus | undefined {
  return status?.specs.find((spec) => spec.file === file);
}

export function ruleStatusOf(status: RepoStatus | undefined, file: string, key: string): RuleStatus | undefined {
  return specStatusOf(status, file)?.rule_status.find((rule) => rule.key === key);
}

/** The citation scan behind a spec's status left test files unread, so a missing citation proves nothing. */
export function citationsCut(status: RepoStatus | undefined, file: string): boolean {
  return specStatusOf(status, file)?.stories.sub?.includes("only the first ") === true;
}

/** "1 change", "9 changes". */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** A story's title as the screen shows it. */
export function storyName(title: string): string {
  return title.replace(/^Story:\s*/iu, "");
}

/** The element under `root` whose data attribute `name` holds `value`: rule keys do not fit a selector. */
export function byData(root: Element | null, name: string, value: string): HTMLElement | undefined {
  const attribute = `data-${name}`;
  return [...(root?.querySelectorAll<HTMLElement>(`[${attribute}]`) ?? [])].find((item) => item.getAttribute(attribute) === value);
}

/** A disclosure whose open state its owner keeps, so a redraw does not close it. */
export function disclosure(options: { class: string; focus: string; open: boolean; toggled: (open: boolean) => void }, summary: Child, ...body: Child[]): HTMLElement {
  const details = h("details", { class: options.class, open: options.open }, h("summary", { "data-focus": options.focus }, summary), body);
  details.addEventListener("toggle", () => options.toggled(details.hasAttribute("open")));
  return details;
}

/** A part of the screen that did not load, with the message and a way to ask again. */
export function loadFailure(heading: string, error: unknown, retry: () => void, ...more: Child[]): HTMLElement {
  return h(
    "div",
    { class: "empty error load-failure", role: "alert" },
    h("strong", null, heading),
    h("p", null, error instanceof Error ? error.message : String(error)),
    more,
    h("button", { class: "secondary-button", type: "button", "data-focus": "load-again", onclick: retry }, "Try again"),
  );
}
