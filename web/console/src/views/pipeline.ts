import { commandLine, confirmDialog, h, pill, prose, statusTone, toast, type Child } from "../dom.ts";
import { currentRepo, loadSpecs, runChecks, store } from "../store.ts";
import type { SpecsPayload, StageRun } from "../api.ts";

type PhaseState = "done" | "warn" | "error" | "todo";

/** What each delivery phase looks like for the chosen repo, from its specs and last run. */
export function phaseStates(specs: SpecsPayload | undefined, run: (StageRun & { at: string }) | undefined): Record<string, PhaseState> {
  const repo = currentRepo();
  const stage = (id: string) => run?.stages.find((item) => item.stage === id)?.status;
  const ofStages = (...ids: string[]): PhaseState => {
    if (!run) return "todo";
    const statuses = ids.map(stage);
    if (statuses.includes("error")) return "error";
    if (statuses.includes("warn")) return "warn";
    return statuses.every((status) => status === "ok") ? "done" : "todo";
  };
  const hasStories = (specs?.specs ?? []).some((spec) => spec.stories.length > 0);
  const hasRules = (specs?.specs ?? []).some((spec) => spec.rules.length > 0);
  const findings = specs?.review.findings.length ?? 0;
  return {
    idea: hasStories ? "done" : "todo",
    spec: specs?.issues.length ? "error" : hasRules ? "done" : "todo",
    verify: ofStages("model", "always", "sometimes", "replay"),
    generate: repo?.gen ? "done" : "todo",
    build: ofStages("types", "tests", "traces"),
    review: specs?.review.lockPresent ? (findings ? "warn" : "done") : "todo",
    accept: specs?.review.lockPresent && !findings ? "done" : "todo",
    ship: "todo",
  };
}

export function runButton(): HTMLElement {
  const repo = currentRepo();
  const running = store.running.has(store.repo);
  return h(
    "button",
    {
      class: "primary-button",
      type: "button",
      "data-focus": "run",
      disabled: running,
      onclick: async () => {
        const confirmed = await confirmDialog(
          "Run the 10-stage check?",
          h("div", null,
            h("p", null, "Runs the model, invariants, witnesses, replay, types, proof, test-citation, trace, explore and review stages in ", h("strong", null, repo?.name ?? "this repository"), "."),
            h("p", { class: "muted" }, "It runs the repository's pinned tools (Quint, tsc, LemmaScript, Dafny, Bombadil) from its own checkout. Nothing is written except the tools' caches."),
          ),
          "Run checks",
        );
        if (!confirmed) return;
        try {
          const run = await runChecks();
          toast(run.status === "ok" ? "Checks finished: no stage failed" : "Checks finished: a stage failed", run.status === "ok" ? "ok" : "error");
        } catch (error) {
          toast(error instanceof Error ? error.message : String(error), "error");
        }
      },
    },
    running ? "Running checks…" : "Run 10-stage check",
  );
}

/** The ten stages as a rail: one pill per stage, coloured by the last run. */
export function stageRail(run: (StageRun & { at: string }) | undefined): HTMLElement {
  const catalog = store.catalog!;
  const running = store.running.has(store.repo);
  return h(
    "ol",
    { class: `stage-rail${running ? " running" : ""}` },
    catalog.stages.map((stage, index) => {
      const outcome = run?.stages.find((item) => item.stage === stage.id);
      const tone = outcome ? statusTone(outcome.status) : "muted";
      return h(
        "li",
        { class: `stage tone-${tone}`, title: outcome ? `${outcome.status}: ${outcome.reason}` : stage.detail },
        h("span", { class: "stage-index" }, String(index + 1)),
        h("strong", null, stage.title),
        h("small", null, outcome ? outcome.status : stage.tool),
      );
    }),
  );
}

export async function pipelineView(params: URLSearchParams): Promise<Child> {
  const catalog = store.catalog!;
  const focus = params.get("phase");
  let specs: SpecsPayload | undefined;
  try {
    specs = await loadSpecs();
  } catch {
    specs = undefined;
  }
  const run = store.runs[store.repo];
  const states = phaseStates(specs, run);
  const skillName = new Map(catalog.skills.first_party.map((skill) => [skill.id, skill.name]));

  const timeline = h(
    "ol",
    { class: "timeline" },
    catalog.phases.map((phase, index) =>
      h(
        "li",
        // main.ts scrolls the focused step into view when the link is followed, not on a redraw.
        { class: `timeline-step state-${states[phase.id]}${focus === phase.id ? " focused" : ""}`, id: `phase-${phase.id}`, "data-scroll-target": focus === phase.id },
        h("div", { class: "timeline-mark" }, String(index + 1).padStart(2, "0")),
        h(
          "div",
          { class: "timeline-body" },
          h("div", { class: "timeline-title" }, h("h3", null, phase.title), pill(states[phase.id] === "done" ? "Done" : states[phase.id] === "todo" ? "Not yet" : states[phase.id] === "warn" ? "Needs review" : "Failing", states[phase.id] === "done" ? "ok" : states[phase.id] === "todo" ? "muted" : states[phase.id] === "warn" ? "warn" : "error")),
          h("p", null, h("span", { class: "label" }, "Gate "), prose(phase.gate)),
          h("p", { class: "muted" }, h("span", { class: "label" }, "Output "), prose(phase.output)),
          commandLine(`./bin/${phase.command}`),
          h("div", { class: "chip-row" }, h("span", { class: "label" }, "Skills"), phase.skills.map((id) => h("a", { class: "chip", href: `#/skills?skill=${id}` }, skillName.get(id) ?? id))),
        ),
      ),
    ),
  );

  const stageList = h(
    "div",
    { class: "stage-table", role: "table", "aria-label": "Check stages" },
    catalog.stages.map((stage, index) => {
      const outcome = run?.stages.find((item) => item.stage === stage.id);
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

  return h(
    "div",
    { class: "view" },
    h(
      "header",
      { class: "view-head" },
      h("div", null, h("span", { class: "kicker" }, "Pipeline"), h("h1", null, "Idea to ship"), h("p", { class: "lede" }, "Eight phases, each with a command and a gate. Agents follow the same path through the skills listed on each step. Run the check from the top bar.")),
    ),
    h("section", { class: "panel" }, h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Delivery"), h("h2", null, "Phases and gates")), timeline),
    h(
      "section",
      { class: "panel" },
      h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Verification"), h("h2", null, run ? `10-stage check · ${run.status === "ok" ? "no stage failed" : "a stage failed"} · ${(run.duration_ms / 1000).toFixed(1)} s` : "10-stage check")),
      stageRail(run),
      stageList,
      h("p", { class: "muted small" }, "A skipped stage never counts as passed. Sign-off (", h("code", null, "spec accept"), ") is refused while any stage fails."),
    ),
  );
}
