// Home: one repository at a glance. Three steps (Write, Check, Sign off), one primary button
// that is always the next step, four counts, its specs and the last check, which opens into
// the ten stages. Everything drawn comes from the repository's status
// (src/status-contract.ts), whose words are the server's.

import { commandLine, confirmDialog, h, pill, prose, statusTone, toast, type Child, type Tone } from "../dom.ts";
import { ApiError } from "../api.ts";
import { ago, forgetStatus, inRepo, loadStatus, peekStatus, type RepoStatus } from "../status.ts";
import { href, resolveHash } from "../routes.ts";
import { restartHelp } from "../hub.ts";
import { emit, runChecks, store } from "../store.ts";
import { askNewSpec } from "./new-spec.ts";
import type { CheckInfo, Count, SpecStatus, StepState } from "../../../../src/status-contract.ts";

/** A state as a glyph in its tone, with the word that says it. */
export type Mark = { readonly glyph: string; readonly tone: Tone; readonly word: string };

/** A spec's state, as Home and the left column show it. */
export const SPEC_MARKS: Readonly<Record<SpecStatus["state"], Mark>> = {
  ok: { glyph: "✓", tone: "ok", word: "No failures" },
  attention: { glyph: "!", tone: "warn", word: "Needs you" },
  failing: { glyph: "✗", tone: "error", word: "Failing" },
  unchecked: { glyph: "○", tone: "muted", word: "Not checked" },
};

const STEP_MARKS: Readonly<Record<StepState, Mark>> = {
  done: { glyph: "✓", tone: "ok", word: "Done" },
  current: { glyph: "●", tone: "accent", word: "Current" },
  todo: { glyph: "○", tone: "muted", word: "Not yet" },
  error: { glyph: "✗", tone: "error", word: "Failing" },
  running: { glyph: "●", tone: "info", word: "Running" },
};

function repoName(id: string): string {
  return store.repos.find((repo) => repo.id === id)?.name ?? "CI Agent Sync";
}

/** "Run the check?", then the check. Home, Check details, the palette and do=run-check ask. */
export function askRunCheck(id: string = store.repo, onOpen?: () => void): void {
  if (store.running.has(id)) return;
  const answer = confirmDialog(
    "Run the check?",
    h(
      "div",
      null,
      h("p", null, "Checks every spec in ", h("strong", null, repoName(id)), ": its model, its rules on simulated runs and which tests cite them. No test is run."),
      h("p", { class: "muted" }, "It runs the verification tools, from the repository's own checkout when it has them. Nothing is written except the tools' caches."),
    ),
    "Run check",
  );
  onOpen?.();
  void answer.then(async (confirmed) => {
    if (!confirmed) return;
    try {
      const run = await runChecks(id);
      toast(run.status === "ok" ? "Check finished: nothing failed" : "Check finished with problems", run.status === "ok" ? "ok" : "error");
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error");
    }
  });
}

function head(name: string, meta?: string): HTMLElement {
  return h("header", { class: "view-head" }, h("div", null, h("h1", null, name), meta ? h("p", { class: "muted home-meta" }, meta) : null));
}

function metaLine(status: RepoStatus): string {
  const row = store.repos.find((repo) => repo.id === status.repo.id);
  const parts = [status.repo.display, `specs in ${status.config.spec_dir}/`, status.config.mode];
  if (row && !row.registry) parts.push("no registry");
  return parts.join(" · ");
}

function stepper(status: RepoStatus): HTMLElement {
  return h(
    "ol",
    { class: "steps" },
    status.steps.map((step) => {
      const mark = STEP_MARKS[step.state];
      const words = [h("strong", null, step.label), h("span", { class: "sr-only" }, ` ${mark.word} `), h("small", null, step.detail)];
      return h(
        "li",
        { class: `step state-${step.state} tone-${mark.tone}` },
        h("span", { class: "step-top" }, h("span", { class: "step-mark", "aria-hidden": "true" }, mark.glyph)),
        // The Check step opens the ten stages.
        step.id === "check"
          ? h("a", { class: "step-words step-link", href: href("home", { details: "check" }), "data-focus": "step:check" }, words)
          : h("div", { class: "step-words" }, words),
      );
    }),
  );
}

/** A command line whose Copy button keeps focus through redraws, though others copy the same. */
function keyedCommand(key: string, command: string): HTMLElement {
  const line = commandLine(command);
  line.querySelector("button")?.setAttribute("data-focus", key);
  return line;
}

/** The one primary button: always the next step. */
function nextStep(status: RepoStatus): HTMLElement {
  const { next, repo } = status;
  const running = next.id === "running" || store.running.has(repo.id);
  const button = running
    ? h("button", { class: "primary-button", type: "button", "data-focus": "next", disabled: true }, "Checking…")
    : next.action
      ? h("button", { class: "primary-button", type: "button", "data-focus": "next", onclick: () => (next.action === "run-check" ? askRunCheck(repo.id) : void askNewSpec(repo.id)) }, next.label)
      : h("a", { class: "primary-button", "data-focus": "next", href: next.route }, next.label);
  // Until the new status arrives, a check this tab started has no detail of its own.
  const detail = running && next.id !== "running" ? "" : next.detail;
  // Without specs the command is shown once, in place of the specs.
  const command = !running && next.command && status.state !== "no-specs" ? keyedCommand("next-copy", inRepo(repo, next.command)) : null;
  return h("div", { class: "next" }, h("div", { class: "next-row" }, button, detail ? h("p", { class: "muted" }, detail) : null), command);
}

function countCard(key: string, name: string, count: Count, to: string): HTMLElement {
  return h("a", { class: "count-card", href: to, "data-focus": `count:${key}` }, h("span", { class: "count-name" }, name), h("strong", null, count.label), count.sub ? h("small", null, count.sub) : null);
}

function countGrid(status: RepoStatus): HTMLElement {
  const { counts, next, specs } = status;
  const first = specs[0]?.file;
  const broken = specs.find((spec) => spec.rules.broken > 0)?.file;
  const untested = specs.find((spec) => spec.stories.tested < spec.stories.total)?.file;
  return h(
    "div",
    { class: "count-grid" },
    countCard("rules", "Rules", counts.rules, href("spec", broken ? { spec: broken, tab: "problems" } : { spec: first, tab: "rules" })),
    countCard("stories", "Stories", counts.stories, href("spec", { spec: untested ?? first, tab: "coverage" })),
    countCard("signoff", "Sign-off", counts.signoff, next.id === "review" ? next.route : href("spec", { view: "review" })),
    countCard("notes", "Notes", counts.notes, next.id === "notes" ? next.route : href("spec", { spec: first, tab: "coverage" })),
  );
}

function specRow(spec: SpecStatus): HTMLElement {
  const mark = SPEC_MARKS[spec.state];
  return h(
    "li",
    null,
    h(
      "a",
      { class: "spec-row", href: spec.route, "data-focus": `row:${spec.file}` },
      h("span", { class: `dot glyph tone-${mark.tone}`, "aria-hidden": "true" }, mark.glyph),
      h("span", { class: "spec-row-words" }, h("strong", null, spec.title), h("span", { class: "sr-only" }, ` ${mark.word} `), h("span", { class: "spec-row-file" }, spec.file), h("span", { class: "spec-row-label" }, spec.label)),
    ),
  );
}

function specList(status: RepoStatus): HTMLElement {
  const section = (...children: Child[]) => h("section", { class: "home-specs" }, h("h2", null, "Specs"), ...children);
  if (status.specs.length) return section(h("ul", { class: "spec-rows" }, status.specs.map(specRow)));
  if (status.state === "no-specs") {
    // A read-only repository has no command here: nothing in it can be written.
    const command = status.next.id === "write" ? status.next.command : undefined;
    return section(
      h("p", null, "No specs yet. A spec is a Markdown file of stories and rules, with the model the check tests."),
      command ? [h("p", { class: "muted" }, "Or in a terminal:"), commandLine(inRepo(status.repo, command))] : null,
    );
  }
  const registry = store.repos.find((repo) => repo.id === status.repo.id)?.registry !== false;
  return section(
    h("p", null, registry ? "No literate specs. Its registry checks are under Coverage." : "No literate specs."),
    h(
      "div",
      { class: "row wrap" },
      h("a", { class: "secondary-button", href: href("spec", { tab: "coverage" }), "data-focus": "open-coverage" }, "Open coverage"),
      status.read_only ? null : h("a", { class: "link-button", href: href("home", { do: "new-spec" }), "data-focus": "home-new-spec" }, "New spec"),
    ),
  );
}

function where(source: "cli" | "console"): string {
  return source === "cli" ? "in a terminal" : "in the console";
}

function lastCheckWords(check: CheckInfo): string {
  if (check.state === "running" && check.running) return `Checking now, started ${ago(check.running.at)} ${where(check.running.source)}`;
  if (!check.last) return check.state === "stopped" ? "The last check stopped before it finished" : "Not checked yet";
  const since = check.state === "stopped" ? " · a newer check stopped" : check.stale ? " · specs changed since" : "";
  return `Last check ${ago(check.last.at)} ${where(check.last.source)} · ${check.last.summary}${since}`;
}

/** Opening and closing the details changes the address in place, with no history entry. */
function lastCheck(check: CheckInfo, open: boolean): HTMLElement {
  const toggle = h("button", {
    class: "link-button",
    type: "button",
    "data-focus": "details",
    "aria-expanded": open ? "true" : "false",
    onclick: () => {
      window.history.replaceState(window.history.state, "", href("home", open ? {} : { details: "check" }));
      emit();
    },
  }, open ? "Hide details" : "Check details");
  return h("div", { class: "last-check" }, h("p", { class: "muted" }, lastCheckWords(check)), toggle);
}

/** The ten stages as a rail, one box each, coloured by the last check. */
function stageRail(check: CheckInfo, running: boolean): HTMLElement {
  const outcomes = new Map(check.last?.stages.map((line) => [line.stage, line]));
  return h(
    "ol",
    { class: `stage-rail${running ? " running" : ""}` },
    store.catalog!.stages.map((stage, index) => {
      const outcome = outcomes.get(stage.id);
      return h(
        "li",
        { class: `stage tone-${outcome ? statusTone(outcome.status) : "muted"}`, title: outcome ? `${outcome.status}: ${outcome.reason}` : stage.detail },
        h("span", { class: "stage-index" }, String(index + 1)),
        h("strong", null, stage.title),
        h("small", null, outcome ? outcome.status : stage.tool),
      );
    }),
  );
}

function stageTable(check: CheckInfo): HTMLElement {
  const outcomes = new Map(check.last?.stages.map((line) => [line.stage, line]));
  return h(
    "div",
    { class: "stage-table", role: "table", "aria-label": "Check stages" },
    store.catalog!.stages.map((stage, index) => {
      const outcome = outcomes.get(stage.id);
      return h(
        "div",
        { class: "stage-row", role: "row" },
        h("span", { class: "stage-num", role: "cell" }, String(index + 1)),
        h("div", { role: "cell" }, h("strong", null, stage.title), h("small", null, stage.tool)),
        h("p", { role: "cell" }, prose(stage.detail)),
        h("div", { role: "cell", class: "stage-outcome" }, outcome ? pill(outcome.status, statusTone(outcome.status)) : pill("not run", "muted"), outcome ? h("small", null, outcome.reason) : null),
      );
    }),
  );
}

function checkSummary(check: CheckInfo): Child {
  const { last } = check;
  if (!last) return h("p", null, check.state === "stopped" ? "The last check stopped before it finished." : "Not checked yet.");
  const line = `Last check ${ago(last.at)} ${where(last.source)} · ${last.summary} · ${(last.duration_ms / 1000).toFixed(1)} s${last.frozen ? " · Frozen" : ""}`;
  const notice = check.state === "stopped" ? "A newer check stopped before it finished." : check.stale ? "The specs changed since this check." : "";
  return [h("p", null, line), notice ? h("p", { class: "check-notice tone-warn" }, notice) : null];
}

/** The registry's own results, which only a check run in a terminal records. */
function testLines(status: RepoStatus): HTMLElement {
  const { tests } = status.check;
  if (!tests) return h("p", { class: "muted small" }, "The console's check does not run the registry's tests. ", h("code", null, "agentctl spec check"), " in a terminal does.");
  return h(
    "section",
    { class: "test-lines" },
    h("h3", null, `Tests from the last terminal check · ${ago(tests.at)}${tests.stale ? " (before the specs changed)" : ""}`),
    h(
      "ul",
      null,
      tests.lines.map((line) => h("li", null, pill(line.status, statusTone(line.status)), h("div", null, h("strong", null, line.id), h("small", null, line.detail), line.command ? commandLine(inRepo(status.repo, line.command)) : null))),
    ),
  );
}

function checkDetails(status: RepoStatus): HTMLElement {
  const { check, repo } = status;
  const running = check.state === "running" || store.running.has(repo.id);
  return h(
    "section",
    { class: "panel check-details", "aria-labelledby": "check-details-title" },
    h(
      "header",
      { class: "section-head" },
      h("h2", { id: "check-details-title" }, "Check details"),
      h("div", { class: "head-actions" }, h("button", { class: "secondary-button", type: "button", "data-focus": "details-run", disabled: running, onclick: () => askRunCheck(repo.id) }, running ? "Checking…" : "Run check")),
    ),
    keyedCommand("details-copy", inRepo(repo, "agentctl spec check")),
    checkSummary(check),
    stageRail(check, running),
    stageTable(check),
    testLines(status),
    h("p", { class: "muted small" }, "A skipped stage never counts as passed. Sign-off is refused while any stage fails."),
  );
}

function failed(id: string, error: unknown): HTMLElement {
  const missing = error instanceof ApiError && error.status === 404;
  return h(
    "div",
    { class: "view home" },
    head(repoName(id)),
    h(
      "div",
      { class: "empty error" },
      h("strong", null, "The status of this repository did not load."),
      h("p", null, error instanceof Error ? error.message : String(error)),
      missing ? restartHelp() : null,
      h("button", { class: "secondary-button", type: "button", "data-focus": "retry", onclick: () => { forgetStatus(id); emit(); } }, "Try again"),
    ),
  );
}

/** What Home shows while the first status of a repository is on its way. */
export function homePending(): HTMLElement {
  return h("div", { class: "view home" }, head(repoName(store.repo)), h("div", { class: "loading" }, "Loading…"));
}

export async function homeView(params: URLSearchParams): Promise<Child> {
  const id = store.repo;
  // While this tab checks the repository, draw at once from what is known, so the button
  // disables before the new status arrives; draw again when it does.
  let status = store.running.has(id) ? peekStatus(id) : undefined;
  if (status) {
    const known = status;
    loadStatus(id).then((fresh) => {
      if (fresh !== known && store.repo === id && resolveHash(window.location.hash).id === "home") emit();
    }, () => undefined);
  } else {
    try {
      status = await loadStatus(id);
    } catch (error) {
      return failed(id, error);
    }
  }
  const open = params.get("details") === "check";
  const readOnly = status.read_only ? h("p", { class: "check-notice tone-warn" }, status.read_only) : null;
  return h("div", { class: "view home" }, head(status.repo.name, metaLine(status)), readOnly, stepper(status), nextStep(status), countGrid(status), specList(status), lastCheck(status.check, open), open ? checkDetails(status) : null);
}
