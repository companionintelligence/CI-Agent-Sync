// Setup: the checklist that gets this machine and the picked repository ready (verification
// tools, agents, CI check; src/status-contract.ts SetupStatus), and one open section at a
// time below it. The sections are the control plane's other screens: tools, agents, skills,
// harnesses, the CI check, and under More the workflows, operations and worktrees.

import { commandLine, emptyState, h, type Child } from "../dom.ts";
import { ApiError } from "../api.ts";
import { href } from "../routes.ts";
import { HUB_PRIVACY_NOTE, inHub, restartHelp } from "../hub.ts";
import { forgetSetup, inRepo, loadSetup, loadStatus, peekSetup, peekStatus, type SetupStatus } from "../status.ts";
import { currentRepo, emit, store } from "../store.ts";
import { harnessesSection } from "./agents.ts";
import { operateSection } from "./operate.ts";
import { agentsSection, skillsSection } from "./skills.ts";
import { checkToolsAgain, toolsProbing, toolsSection } from "./toolchains.ts";
import { workflowsSection } from "./workflows.ts";
import { worktreesSection } from "./worktrees.ts";
import type { Mark } from "./home.ts";
import type { SetupStep } from "../../../../src/status-contract.ts";

/** One section of Setup: a former screen, without its page head. */
export type SectionParts = {
  readonly title: string;
  readonly lede?: Child;
  /** The head controls, drawn at the heading's right. */
  readonly controls?: Child;
  readonly body: Child;
  /** The address lands on a row inside the section rather than on its heading. */
  readonly landsOnRow?: boolean;
};

type Section = { readonly name: string; readonly open: (params: URLSearchParams, setup: SetupStatus | undefined) => SectionParts | Promise<SectionParts> };

const SECTIONS: Readonly<Record<string, Section>> = {
  tools: { name: "Toolchains", open: () => toolsSection() },
  agents: { name: "Connect your agents", open: () => agentsSection() },
  skills: { name: "Skills", open: (params) => skillsSection(params) },
  harnesses: { name: "Harnesses & MCP", open: () => harnessesSection() },
  ci: { name: "CI check", open: (_params, setup) => ciSection(setup) },
  workflows: { name: "Workflows", open: (params) => workflowsSection(params) },
  operate: { name: "Operate", open: () => operateSection() },
  worktrees: { name: "Worktrees", open: () => worktreesSection() },
};

const STEP_MARKS: Readonly<Record<SetupStep["state"], Mark>> = {
  done: { glyph: "✓", tone: "ok", word: "Done" },
  todo: { glyph: "○", tone: "muted", word: "To do" },
  error: { glyph: "✗", tone: "error", word: "Problem" },
};

function head(setup: SetupStatus | undefined): HTMLElement {
  const name = setup?.repo.name ?? currentRepo()?.name ?? "this repository";
  return h(
    "header",
    { class: "view-head" },
    h("div", null, h("h1", null, "Setup"), h("p", { class: "lede" }, `Get this machine and ${name} ready for spec-first work.`)),
    setup ? h("p", { class: "muted setup-progress" }, `${setup.label} done`) : null,
  );
}

function stepActions(setup: SetupStatus, step: SetupStep, open: string, readOnly: boolean): Child {
  if (step.id === "tools") {
    const probing = toolsProbing();
    return h(
      "div",
      { class: "row wrap" },
      h("a", { class: "secondary-button", href: href("setup", { section: "tools" }), "data-focus": "show-tools" }, "Show tools"),
      h("button", { class: "secondary-button", type: "button", "data-focus": "check-tools", disabled: probing, onclick: () => void checkToolsAgain(setup.repo.id, open === "tools") }, probing ? "Checking…" : "Check again"),
    );
  }
  if (step.id !== "agents") return null;
  return h(
    "div",
    { class: "row wrap" },
    // A read-only repository takes no skill link; the step's own name still opens the section.
    step.state === "done" || readOnly ? null : h("a", { class: "secondary-button", href: href("setup", { section: "agents" }), "data-focus": "link-agents" }, "Link skills"),
    h("a", { class: "link-button", href: href("setup", { section: "skills" }) }, "Skills"),
    h("span", { class: "muted", "aria-hidden": "true" }, "·"),
    h("a", { class: "link-button", href: href("setup", { section: "harnesses" }) }, "Harnesses & MCP"),
  );
}

function checklist(setup: SetupStatus, open: string, readOnly: boolean): HTMLElement {
  return h(
    "ol",
    { class: "checklist" },
    setup.steps.map((step, index) => {
      const mark = STEP_MARKS[step.state];
      // A machine command runs anywhere; a repository's runs inside it.
      const command = step.state !== "done" && step.command ? (step.scope === "machine" ? step.command : inRepo(setup.repo, step.command)) : undefined;
      return h(
        "li",
        { class: `setup-row state-${step.state}` },
        h("span", { class: `dot glyph tone-${mark.tone}`, "aria-hidden": "true" }, mark.glyph),
        h("span", { class: "setup-number", "aria-hidden": "true" }, String(index + 1)),
        h(
          "div",
          { class: "setup-words" },
          h(
            "div",
            { class: "setup-title" },
            h("p", null, h("a", { href: step.route, "data-focus": `setup:${step.id}` }, step.label), h("span", { class: "sr-only" }, ` ${mark.word}`), step.optional ? h("span", { class: "muted" }, " · Optional") : null),
            h("span", { class: "muted small setup-scope" }, step.scope === "machine" ? "This machine" : setup.repo.name),
          ),
          h("p", { class: "muted" }, step.detail),
          command ? commandLine(command) : null,
          stepActions(setup, step, open, readOnly),
        ),
      );
    }),
  );
}

function checklistFailed(error: unknown): HTMLElement {
  const missing = error instanceof ApiError && error.status === 404;
  return h(
    "div",
    { class: "empty error" },
    h("strong", null, "The checklist did not load."),
    h("p", null, error instanceof Error ? error.message : String(error)),
    missing ? restartHelp() : null,
    h("button", { class: "secondary-button", type: "button", "data-focus": "retry", onclick: () => { forgetSetup(); emit(); } }, "Try again"),
  );
}

function more(open: string): HTMLElement {
  const link = (section: string, label: string) => h("a", { href: href("setup", { section }), "aria-current": open === section ? "true" : undefined }, label);
  const dot = () => h("span", { class: "muted", "aria-hidden": "true" }, "·");
  return h("nav", { class: "setup-more", "aria-label": "More" }, h("strong", null, "More"), link("workflows", "Workflows"), dot(), link("operate", "Operate"), dot(), link("worktrees", "Worktrees"), dot(), h("a", { href: "/setup" }, "Portable config wizard"));
}

/** Step 3: what the spec check workflow is like here. The console never writes it. */
function ciSection(setup: SetupStatus | undefined): SectionParts {
  const step = setup?.steps.find((item) => item.id === "ci");
  return {
    title: "CI check",
    lede: "A workflow that runs the spec check. The console never writes it.",
    body: setup && step
      ? [
        h("p", null, step.detail),
        step.command ? [h("p", { class: "muted small" }, "Add or update it in a terminal:"), commandLine(inRepo(setup.repo, step.command))] : null,
        h("p", { class: "muted small" }, "See what it would change:"),
        commandLine(inRepo(setup.repo, step.check)),
      ]
      : h("p", { class: "muted" }, "The checklist did not load."),
  };
}

async function openSection(id: string, section: Section, params: URLSearchParams, setup: SetupStatus | undefined): Promise<HTMLElement> {
  let parts: SectionParts;
  try {
    parts = await section.open(params, setup);
  } catch (error) {
    parts = { title: section.name, body: emptyState(`${section.name} could not load`, error instanceof Error ? error.message : String(error)) };
  }
  return h(
    "section",
    // The address of a section lands on it once, when it is followed.
    { class: "setup-section", id: `setup-${id}`, "aria-labelledby": `setup-${id}-title`, "data-scroll-target": !parts.landsOnRow },
    h("header", { class: "section-head" }, h("h2", { id: `setup-${id}-title`, tabindex: "-1", "data-landing": "" }, parts.title), parts.controls ? h("div", { class: "head-actions" }, parts.controls) : null),
    parts.lede ? h("p", { class: "muted section-lede" }, parts.lede) : null,
    parts.body,
  );
}

/** What Setup shows while the first checklist of a repository is on its way. */
export function setupPending(): HTMLElement {
  return h("div", { class: "view setup" }, head(undefined), h("div", { class: "loading" }, "Loading…"));
}

export async function setupView(params: URLSearchParams): Promise<Child> {
  const id = store.repo;
  const open = params.get("section") ?? "";
  const section = Object.hasOwn(SECTIONS, open) ? SECTIONS[open] : undefined;
  // Whether the repository takes writes is in its status, not in the checklist.
  const status = loadStatus(id).catch(() => peekStatus(id));
  // While the tools are checked again, the last checklist stays up.
  let setup = toolsProbing() ? peekSetup(id) : undefined;
  let problem: unknown;
  if (!setup) {
    try {
      setup = await loadSetup(id);
    } catch (error) {
      problem = error;
    }
  }
  const readOnly = (await status)?.read_only !== undefined;
  const body = section ? await openSection(open, section, params, setup) : null;
  return h(
    "div",
    { class: "view setup" },
    head(setup),
    setup ? checklist(setup, open, readOnly) : checklistFailed(problem),
    more(open),
    body,
    h("div", { class: "quiet-note" }, h("strong", null, "Privacy boundary. "), inHub() ? HUB_PRIVACY_NOTE : "This console listens on loopback only. Credential values stay in 1Password, native sessions stay in each app, and every write needs your confirmation and the page token."),
  );
}
