import { h, pill, prose, type Child } from "../dom.ts";
import { currentRepo, loadSpecs, store } from "../store.ts";
import type { SpecsPayload } from "../api.ts";
import { phaseStates, stageRail } from "./pipeline.ts";

function stat(label: string, value: number | string, href: string, note?: string): HTMLElement {
  return h("a", { class: "stat", href }, h("span", { class: "stat-value" }, String(value)), h("span", { class: "stat-label" }, label), note ? h("small", null, note) : null);
}

export async function overviewView(): Promise<Child> {
  const catalog = store.catalog!;
  const repo = currentRepo();
  let specs: SpecsPayload | undefined;
  let specsError = "";
  try {
    specs = await loadSpecs();
  } catch (error) {
    specsError = error instanceof Error ? error.message : String(error);
  }
  const run = store.runs[store.repo];
  const states = phaseStates(specs, run);
  const findings = specs?.review.findings.length ?? 0;

  return h(
    "div",
    { class: "view" },
    h(
      "header",
      { class: "view-head" },
      h("div", null, h("span", { class: "kicker" }, "Overview"), h("h1", null, repo?.name ?? "CI Agent Sync"), h("p", { class: "lede" }, "Spec-first development for privacy-first apps: write the stories, check them against a model, generate the core, prove what matters, and sign off before you ship.")),
    ),
    h(
      "div",
      { class: "signal-row" },
      pill(repo?.registry ? "Registry" : "No registry", repo?.registry ? "ok" : "muted", ".agent-configs/specs.toml"),
      pill(specs ? `${specs.specs.length} literate spec${specs.specs.length === 1 ? "" : "s"}` : "Specs unknown", specs?.specs.length ? "ok" : "muted"),
      pill(specs?.review.lockPresent ? (findings ? `${findings} awaiting sign-off` : "All signed off") : "No lock file", specs?.review.lockPresent ? (findings ? "warn" : "ok") : "muted", "spec/lock.json"),
      pill(`mode: ${specs?.config.mode ?? "typescript"}`, "info", "x.json mode"),
      specsError ? pill("Spec load failed", "error", specsError) : null,
    ),
    h(
      "section",
      { class: "panel" },
      h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Delivery pipeline"), h("h2", null, "From idea to shipped, with a gate at every step")),
      h(
        "ol",
        { class: "phase-strip" },
        catalog.phases.map((phase, index) =>
          h(
            "li",
            { class: `phase state-${states[phase.id] ?? "todo"}` },
            h("a", { href: `#/pipeline?phase=${phase.id}` }, h("span", { class: "phase-index" }, String(index + 1).padStart(2, "0")), h("strong", null, phase.title), h("small", null, prose(phase.output))),
          ),
        ),
      ),
    ),
    h(
      "section",
      { class: "panel" },
      h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "10-stage check"), h("h2", null, run ? `Last run ${new Date(run.at).toLocaleString()}` : "Not run in this console yet")),
      stageRail(run),
    ),
    h(
      "div",
      { class: "stat-grid" },
      stat("Skills", catalog.counts.skills, "#/skills", "first-party, audit-first"),
      stat("Toolchains", catalog.counts.toolchains, "#/toolchains", "pinned exactly"),
      stat("Blueprints", catalog.counts.blueprints, "#/blueprints", "full-stack templates"),
      stat("Harnesses", catalog.counts.harnesses, "#/agents", "one portable policy"),
      stat("MCP servers", catalog.counts.mcp_servers, "#/agents", "reviewed, off by default"),
      stat("Workflow packs", catalog.counts.workflows, "#/workflows", "approval-gated"),
    ),
    h(
      "div",
      { class: "quiet-note" },
      h("strong", null, "Privacy boundary. "),
      "This console listens on loopback only. Credential values stay in 1Password, native sessions stay in each app, and every write needs your confirmation and the page token.",
    ),
  );
}
