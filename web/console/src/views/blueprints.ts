// New app: the privacy-first blueprints, and scaffolding one into a new folder.

import { commandBlock, commandLine, confirmDialog, copy, emptyState, h, pill, prose, toast, type Child } from "../dom.ts";
import { api, type Blueprint } from "../api.ts";
import { href } from "../routes.ts";
import { emit, reloadRepos, store, track } from "../store.ts";
import { HUB_NEXT_STEPS_LEAD, inHub } from "../hub.ts";

/** A prompt a person pastes into any agent to start from a blueprint with the store's skills. */
function agentPrompt(blueprint: Blueprint): string {
  return [
    `Create a new ${blueprint.name.toLowerCase()} with CI Agent Sync.`,
    `1. Run \`agentctl new ${blueprint.id} <dir> --apply\`, then \`npm install\` and \`npm test\` in <dir>.`,
    "2. Run `agentctl skills link --repo <dir> --apply` and read AGENTS.md there.",
    "3. Follow the loop: change spec/**/*.md first, run `agentctl spec check --repo .`, do what its `next:` line says.",
    "4. Stop before sign-off and ask me to review: never run `agentctl spec accept` yourself.",
    `Load these skills: ${blueprint.skills.join(", ")}.`,
  ].join("\n");
}

async function scaffoldFlow(blueprint: Blueprint): Promise<void> {
  const input = h("input", { type: "text", placeholder: "my-notes", "aria-label": "New folder name", autocomplete: "off" }) as HTMLInputElement;
  const preview = h("div", { class: "muted small" }, `New folder under ${store.workspaceRoot || "the workspace"}`);
  input.addEventListener("input", async () => {
    const name = input.value.trim();
    if (!name) return;
    try {
      const plan = await api.scaffoldPlan(blueprint.id, name);
      preview.textContent = `${plan.target}: ${plan.files.length} files`;
    } catch (error) {
      preview.textContent = error instanceof Error ? error.message : String(error);
    }
  });
  const ok = await confirmDialog(`New ${blueprint.name}`, h("div", null, h("p", null, "Copies the blueprint into a new, empty folder in your workspace and replaces its name. Nothing is installed or run."), input, preview), "Create app");
  if (!ok || !input.value.trim()) return;
  try {
    const result = await track(`Scaffold ${blueprint.id}`, () => api.scaffold(blueprint.id, input.value.trim()));
    // Hub mode answers "warn" when git could not start a repository in the new folder.
    toast(result.message, result.status === "warn" ? "warn" : "ok");
    const steps = result.next_steps.join("\n");
    await confirmDialog("App created", h("div", null, h("p", null, `${result.files.length} files in `, h("code", null, result.target), ...prose(`. ${inHub() ? HUB_NEXT_STEPS_LEAD : "Next, in a terminal:"}`)), commandBlock(steps, "Next steps")), "Done");
    // The new folder is listed once it is a git checkout; its first next step makes it one, and
    // Hub mode's server has made it one already.
    await reloadRepos();
    emit();
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), "error");
  }
}

function card(blueprint: Blueprint): HTMLElement {
  const promptButton = h("button", { class: "secondary-button", type: "button", onclick: () => copy(agentPrompt(blueprint), promptButton) }, "Copy agent prompt");
  return h(
    "article",
    { class: "blueprint" },
    h("header", null, h("h2", null, blueprint.name), pill("privacy-first", "ok")),
    h("p", null, prose(blueprint.summary)),
    h("p", { class: "privacy" }, h("strong", null, "Privacy. "), prose(blueprint.privacy)),
    h("dl", { class: "stack" }, Object.entries(blueprint.stack).map(([key, value]) => [h("dt", null, key), h("dd", null, value)])),
    h("div", { class: "chip-row" }, h("span", { class: "label" }, "Skills"), blueprint.skills.map((id) => h("a", { class: "chip", href: href("setup", { section: "skills", skill: id }) }, id))),
    h("div", { class: "chip-row" }, h("span", { class: "label" }, "Phases"), blueprint.pipeline.map((phase) => h("a", { class: "chip", href: href("setup", { section: "workflows", phase }) }, phase))),
    commandLine(`./bin/${blueprint.command.replace("<dir>", "../my-app")}`),
    h("footer", null, h("button", { class: "primary-button", type: "button", onclick: () => void scaffoldFlow(blueprint) }, "Create app"), promptButton),
  );
}

export function newAppView(): Child {
  const blueprints = store.catalog!.blueprints;
  return h(
    "div",
    { class: "view" },
    h("header", { class: "view-head" }, h("div", null, h("span", { class: "kicker" }, "New app"), h("h1", null, "Start a privacy-first app"), h("p", { class: "lede" }, "Each blueprint copies into a new folder in your workspace. Nothing is installed or run."))),
    blueprints.length ? h("div", { class: "blueprint-grid" }, blueprints.map(card)) : emptyState("No blueprints", "Add one to integrations/blueprints.yaml."),
    h("div", { class: "quiet-note" }, h("strong", null, "From a terminal: "), h("code", null, "./bin/agentctl new list"), " shows every blueprint; without ", h("code", null, "--apply"), " it only lists the files it would write."),
  );
}
