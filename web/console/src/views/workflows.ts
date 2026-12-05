// Setup's workflows: the portable workflow packs, then the delivery phases from idea to ship,
// each with its command, gate and skills, marked from what the repository's status says.

import { commandLine, h, pill, prose, type Tone } from "../dom.ts";
import { href } from "../routes.ts";
import { loadStatus, type RepoStatus } from "../status.ts";
import { currentRepo, store } from "../store.ts";
import type { SectionParts } from "./setup.ts";

const WRITES: Record<string, [string, "ok" | "warn" | "error"]> = {
  false: ["read-only", "ok"],
  false_until_confirmed: ["writes after confirmation", "warn"],
  true: ["writes, ledger required", "error"],
};

type PhaseState = "done" | "warn" | "error" | "todo";

const PHASE_PILLS: Record<PhaseState, [string, Tone]> = {
  done: ["Done", "ok"],
  todo: ["Not yet", "muted"],
  warn: ["Needs review", "warn"],
  error: ["Failing", "error"],
};

/** What each delivery phase looks like for the picked repository: its status and last check. */
function phaseStates(status: RepoStatus | undefined, generated: boolean): Record<string, PhaseState> {
  const stage = (id: string) => status?.check.last?.stages.find((line) => line.stage === id)?.status;
  const ofStages = (...ids: string[]): PhaseState => {
    const statuses = ids.map(stage);
    if (statuses.includes("error")) return "error";
    if (statuses.includes("warn")) return "warn";
    return statuses.every((item) => item === "ok") ? "done" : "todo";
  };
  const counts = status?.counts;
  const issues = status?.problems.some((problem) => problem.kind === "issue");
  const signoff = counts?.signoff;
  // Literate changes wait for a sign-off, frontmatter specs for an acceptance.
  const signed = Boolean(signoff?.lock || signoff?.accepted);
  const pending = Boolean(signoff?.waiting || signoff?.unaccepted);
  return {
    idea: counts?.stories.total ? "done" : "todo",
    spec: issues ? "error" : counts?.rules.total ? "done" : "todo",
    verify: ofStages("model", "always", "sometimes", "replay"),
    generate: generated ? "done" : "todo",
    build: ofStages("types", "tests", "traces"),
    review: signed ? (pending ? "warn" : "done") : "todo",
    accept: signed && !pending ? "done" : "todo",
    ship: "todo",
  };
}

function packs(): HTMLElement {
  return h(
    "div",
    { class: "workflow-list" },
    store.catalog!.workflows.map((pack) => {
      const [label, tone] = WRITES[pack.writes] ?? [pack.writes, "muted"];
      return h(
        "article",
        { class: "workflow" },
        h("header", null, h("h3", null, pack.name), pill(label, tone)),
        h("ol", { class: "sequence" }, pack.sequence.map((step) => h("li", null, step.replaceAll("-", " ")))),
        h("div", { class: "meta" }, pack.profiles.length ? h("span", null, h("span", { class: "label" }, "Profiles "), pack.profiles.join(", ")) : null, pack.bundles.length ? h("span", null, h("span", { class: "label" }, "Bundles "), pack.bundles.join(", ")) : null, pack.output ? h("span", null, h("span", { class: "label" }, "Output "), pack.output) : null),
        pack.requires.length ? h("div", { class: "chip-row" }, h("span", { class: "label" }, "Requires"), pack.requires.map((item) => h("span", { class: "chip static" }, item.replaceAll("_", " ")))) : null,
        pack.command ? commandLine(pack.command) : null,
      );
    }),
  );
}

function timeline(status: RepoStatus | undefined, focus: string | null): HTMLElement {
  const catalog = store.catalog!;
  const states = phaseStates(status, Boolean(currentRepo()?.gen));
  const skillName = new Map(catalog.skills.first_party.map((skill) => [skill.id, skill.name]));
  return h(
    "ol",
    { class: "timeline" },
    catalog.phases.map((phase, index) => {
      const state = states[phase.id] ?? "todo";
      const [label, tone] = PHASE_PILLS[state];
      return h(
        "li",
        // The address of a phase lands on it once, when it is followed, never on a redraw.
        { class: `timeline-step state-${state}${focus === phase.id ? " focused" : ""}`, id: `phase-${phase.id}`, tabindex: focus === phase.id ? "-1" : undefined, "data-scroll-target": focus === phase.id, "data-landing": focus === phase.id },
        h("div", { class: "timeline-mark" }, String(index + 1).padStart(2, "0")),
        h(
          "div",
          { class: "timeline-body" },
          h("div", { class: "timeline-title" }, h("h4", null, phase.title), pill(label, tone)),
          h("p", null, h("span", { class: "label" }, "Gate "), prose(phase.gate)),
          h("p", { class: "muted" }, h("span", { class: "label" }, "Output "), prose(phase.output)),
          commandLine(`./bin/${phase.command}`),
          h("div", { class: "chip-row" }, h("span", { class: "label" }, "Skills"), phase.skills.map((id) => h("a", { class: "chip", href: href("setup", { section: "skills", skill: id }) }, skillName.get(id) ?? id))),
        ),
      );
    }),
  );
}

export async function workflowsSection(params: URLSearchParams): Promise<SectionParts> {
  const catalog = store.catalog!;
  const focus = params.get("phase");
  // Without the status the phases are still worth reading; nothing shows as done.
  const status = await loadStatus(store.repo).catch(() => undefined);
  return {
    title: `Workflows · ${catalog.workflows.length} packs`,
    lede: "A portable task vocabulary. A harness may render a pack as a skill, prompt or command, but it keeps the approval policy.",
    landsOnRow: catalog.phases.some((phase) => phase.id === focus),
    body: [
      packs(),
      h(
        "section",
        { class: "panel" },
        h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Delivery"), h("h3", null, "Delivery phases")),
        h("p", { class: "muted" }, "Eight phases, each with a command and a gate. Agents follow the same path through the skills listed on each step. Run the check from Home."),
        timeline(status, focus),
      ),
    ],
  };
}
