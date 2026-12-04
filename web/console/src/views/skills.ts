// Setup's agent skills: linking them into a repository (step 2, Connect your agents) and the
// catalog of first-party skills, upstream defaults and packs (Skills).

import { commandLine, confirmDialog, h, pill, prose, statusTone, toast, type Tone } from "../dom.ts";
import { api, type LinkOp, type LinkResult, type PlanRow, type Skill } from "../api.ts";
import { forgetSetup, forgetStatus, shellPath } from "../status.ts";
import { emit, refreshDots, store, track } from "../store.ts";
import type { SectionParts } from "./setup.ts";

const HARNESS_ORDER = ["claude", "codex", "opencode", "gemini", "copilot", "hermes", "openclaw", "pi", "vscode", "antigravity", "aider-desk", "chatgpt"];
let harness = localStorage.getItem("ci-agent-sync.console.harness") || "claude";
let plan: PlanRow[] | undefined;
const HARDENING = ["bug-review", "make-it-secure", "make-it-faster", "make-it-better", "make-it-complete"];

/** The agents to link, per repository, kept while the console is open. */
const choices = new Map<string, { agents: Set<string>; guardrails: boolean }>();
/** The result of the last link, shown in place of the plan until the address changes. */
let linked: { repo: string; result: LinkResult } | undefined;
window.addEventListener("hashchange", () => (linked = undefined));

function choiceFor(repo: string): { agents: Set<string>; guardrails: boolean } {
  let choice = choices.get(repo);
  if (!choice) choices.set(repo, (choice = { agents: new Set(["claude", "codex"]), guardrails: false }));
  return choice;
}

function repoName(id: string): string {
  return store.repos.find((repo) => repo.id === id)?.name ?? "the repository";
}

/** The operations that write something. */
function writes(op: LinkOp): boolean {
  return op.status === "create" || op.status === "upgrade";
}

/** What a link did: with paths kept as they are, it never reads as simply done. */
function linkedSaid(result: LinkResult): [string, Tone] {
  const kept = result.ops.filter((op) => op.status === "kept").length;
  if (!kept) return ["Skills linked", "ok"];
  const paths = kept === 1 ? "1 path kept as it is" : `${kept} paths kept as they are`;
  return [result.ops.some(writes) ? `Skills linked; ${paths}` : `Nothing new was linked: ${paths}`, "warn"];
}

function installFor(skill: Skill): string {
  return (skill.installs[harness] || "").replace("{commit}", "<reviewed-commit-sha>");
}

function skillCard(skill: Skill, focused: boolean): HTMLElement {
  const step = installFor(skill);
  return h(
    "article",
    { class: `skill${focused ? " highlight" : ""}`, id: `skill-${skill.id}`, tabindex: focused ? "-1" : undefined, "data-scroll-target": focused, "data-landing": focused },
    h("header", null, h("h3", null, skill.name), HARDENING.includes(skill.id) ? pill(`hardening ${HARDENING.indexOf(skill.id) + 1}/5`, "accent") : null),
    h("p", null, prose(skill.purpose)),
    skill.load_when ? h("p", { class: "muted small clamp", title: skill.load_when }, h("span", { class: "label" }, "Load when "), prose(skill.load_when)) : null,
    h("p", { class: "muted small mono" }, `${skill.path} · ${skill.lines} lines`),
    step ? commandLine(step) : h("p", { class: "muted small" }, `No reviewed install step for ${harness}.`),
  );
}

/**
 * "Link skills into this repository?", then the links. With `onlyIfNeeded` (an address that
 * asks), nothing opens unless the plan has something to create or upgrade and the repository
 * can be written.
 */
export async function askLinkSkills(repo: string = store.repo, options: { onlyIfNeeded?: boolean; onOpen?: () => void } = {}): Promise<void> {
  const choice = choiceFor(repo);
  if (options.onlyIfNeeded) {
    const needed = await api.linkPlan(repo, [...choice.agents], choice.guardrails).then((result) => result.status !== "error" && !result.read_only && result.ops.some(writes), () => false);
    if (!needed || store.repo !== repo) return;
  }
  const answer = confirmDialog("Link skills into this repository?", h("p", null, "Creates symlinks from ", h("strong", null, repoName(repo)), " to this store's skills, a CLAUDE.md that imports AGENTS.md, and a managed .gitignore block. The links are recorded in .agent-configs/managed.local.json, the rest in .agent-configs/managed.json. Existing files and folders, and files you edited, are never replaced."), "Link skills");
  options.onOpen?.();
  if (!(await answer)) return;
  try {
    const result = await track("Link skills", () => api.link(repo, [...choice.agents], choice.guardrails), (value) => `${value.ops.filter(writes).length} change(s) for ${value.agents.join(", ")}`, repo);
    linked = { repo, result };
    toast(...linkedSaid(result));
    forgetSetup();
    forgetStatus(repo);
    refreshDots();
    emit();
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), "error");
  }
}

async function linkPanel(repo: string): Promise<HTMLElement> {
  const choice = choiceFor(repo);
  const display = store.repos.find((item) => item.id === repo)?.display ?? ".";
  const out = h("div", { class: "link-plan" });
  const apply = h("button", { class: "primary-button", type: "button", "data-focus": "link-skills", onclick: () => void askLinkSkills(repo) }, "Link skills");
  // Why a read-only repository takes no links, shown with the button off.
  const refused = h("p", { class: "check-notice tone-warn" });
  refused.hidden = true;
  const show = (result: LinkResult) => {
    apply.disabled = result.read_only !== undefined;
    refused.hidden = result.read_only === undefined;
    refused.textContent = result.read_only ?? "";
    out.replaceChildren(
      h("ul", { class: "op-list" }, result.ops.map((op) => h("li", null, pill(op.status, op.status === "present" ? "ok" : writes(op) ? "info" : op.status === "kept" ? "warn" : "muted"), h("code", null, op.path), h("small", null, op.detail)))),
    );
  };
  const refresh = async () => {
    try {
      show(await api.linkPlan(repo, [...choice.agents], choice.guardrails));
    } catch (error) {
      out.textContent = error instanceof Error ? error.message : String(error);
    }
  };
  const box = (agent: string) => h("label", { class: "check" }, h("input", { type: "checkbox", "data-focus": `agent:${agent}`, checked: choice.agents.has(agent), onchange: (event: Event) => { (event.target as HTMLInputElement).checked ? choice.agents.add(agent) : choice.agents.delete(agent); void refresh(); } }), agent);
  const guardrails = h("label", { class: "check" }, h("input", { type: "checkbox", "data-focus": "guardrails", checked: choice.guardrails, onchange: (event: Event) => { choice.guardrails = (event.target as HTMLInputElement).checked; void refresh(); } }), "Claude guardrails");
  if (linked?.repo === repo) show(linked.result);
  else await refresh();
  return h(
    "section",
    { class: "panel" },
    h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Project links"), h("h3", null, `One reviewed copy for every agent in ${repoName(repo)}`)),
    h("div", { class: "row wrap" }, ["claude", "codex", "gemini", "opencode", "cursor"].map(box), guardrails, apply),
    refused,
    out,
    commandLine(`./bin/agentctl skills link --repo ${shellPath(display)}`),
  );
}

export async function agentsSection(): Promise<SectionParts> {
  return {
    title: "Connect your agents",
    lede: "Symlinks the first-party skills into each harness's project folder, so Claude Code, Codex and the rest read the same files from this store. The plan below changes nothing until you link.",
    body: await linkPanel(store.repo),
  };
}

async function presenceMatrix(): Promise<HTMLElement> {
  plan ??= (await api.skillsPlan()).rows;
  const skills = [...new Set(plan.map((row) => row.skill))];
  const harnesses = HARNESS_ORDER.filter((id) => plan!.some((row) => row.harness === id));
  return h(
    "section",
    { class: "panel" },
    h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "On this machine"), h("h3", null, "Default skills and packs by harness")),
    h("div", { class: "table-wrap" }, h("table", { class: "table matrix" }, h("thead", null, h("tr", null, h("th", null, "Skill"), harnesses.map((id) => h("th", null, id)))), h("tbody", null, skills.map((skill) => h("tr", null, h("td", null, skill), harnesses.map((id) => {
      const row = plan!.find((item) => item.skill === skill && item.harness === id);
      return h("td", { title: row?.action || row?.status }, row ? pill(row.status.replace("_", " "), statusTone(row.status === "manual_check" ? "info" : row.status)) : "");
    })))))),
    h("p", { class: "muted small" }, "Read-only: the plan never installs. Hover a cell for the reviewed install step."),
  );
}

export async function skillsSection(params: URLSearchParams): Promise<SectionParts> {
  const catalog = store.catalog!;
  const focus = params.get("skill");
  const select = h("select", { "aria-label": "Harness", "data-focus": "harness", onchange: (event: Event) => { harness = (event.target as HTMLSelectElement).value; localStorage.setItem("ci-agent-sync.console.harness", harness); emit(); } }, HARNESS_ORDER.map((id) => h("option", { value: id, selected: id === harness }, id)));
  const matrix = await presenceMatrix();
  return {
    title: `Skills · ${catalog.skills.first_party.length}`,
    lede: "Open Agent Skills that every harness reads. Installs stay audit-first: read the SKILL.md, pin the commit you reviewed, then install or link.",
    controls: h("label", { class: "inline-select" }, "Install for ", select),
    // A skill's own address lands on its card (once, as every address does).
    landsOnRow: catalog.skills.first_party.some((skill) => skill.id === focus),
    body: [
      h("div", { class: "skill-grid" }, catalog.skills.first_party.map((skill) => skillCard(skill, focus === skill.id))),
      matrix,
      h(
        "section",
        { class: "panel" },
        h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Upstream"), h("h3", null, "Default skills and reviewed packs")),
        h("ul", { class: "plain" }, catalog.skills.defaults.map((skill) => h("li", null, h("strong", null, skill.id), ` · ${skill.repository} @ ${skill.pinned_commit.slice(0, 10)} · ${skill.license}`, h("small", null, skill.purpose))), catalog.skills.packs.map((pack) => h("li", null, h("strong", null, pack.id), ` · ${pack.included} included, ${pack.excluded} excluded · ${pack.repository} @ ${pack.pinned_commit.slice(0, 10)}`, h("small", null, pack.purpose)))),
      ),
    ],
  };
}
