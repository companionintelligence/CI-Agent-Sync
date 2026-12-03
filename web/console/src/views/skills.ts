import { commandLine, confirmDialog, h, pill, prose, statusTone, toast, type Child } from "../dom.ts";
import { api, type LinkResult, type PlanRow, type Skill } from "../api.ts";
import { currentRepo, store, track } from "../store.ts";

const HARNESS_ORDER = ["claude", "codex", "opencode", "gemini", "copilot", "hermes", "openclaw", "pi", "vscode", "antigravity", "aider-desk", "chatgpt"];
let harness = localStorage.getItem("ci-agent-sync.console.harness") || "claude";
let plan: PlanRow[] | undefined;
const HARDENING = ["bug-review", "make-it-secure", "make-it-faster", "make-it-better", "make-it-complete"];

function installFor(skill: Skill): string {
  return (skill.installs[harness] || "").replace("{commit}", "<reviewed-commit-sha>");
}

function skillCard(skill: Skill, focused: boolean): HTMLElement {
  const step = installFor(skill);
  return h(
    "article",
    { class: `skill${focused ? " highlight" : ""}`, id: `skill-${skill.id}` },
    h("header", null, h("h3", null, skill.name), HARDENING.includes(skill.id) ? pill(`hardening ${HARDENING.indexOf(skill.id) + 1}/5`, "accent") : null),
    h("p", null, prose(skill.purpose)),
    skill.load_when ? h("p", { class: "muted small clamp", title: skill.load_when }, h("span", { class: "label" }, "Load when "), prose(skill.load_when)) : null,
    h("p", { class: "muted small mono" }, `${skill.path} · ${skill.lines} lines`),
    step ? commandLine(step) : h("p", { class: "muted small" }, `No reviewed install step for ${harness}.`),
  );
}

async function linkPanel(): Promise<HTMLElement> {
  const repo = currentRepo();
  const agents = new Set(["claude", "codex"]);
  let guardrails = false;
  const out = h("div", { class: "link-plan" });
  const render = (result: LinkResult) => {
    out.replaceChildren(
      h("ul", { class: "op-list" }, result.ops.map((op) => h("li", null, pill(op.status, op.status === "present" ? "ok" : op.status === "create" || op.status === "upgrade" ? "info" : op.status === "kept" ? "warn" : "muted"), h("code", null, op.path), h("small", null, op.detail)))),
    );
  };
  const refresh = async () => {
    try {
      render(await api.linkPlan(store.repo, [...agents], guardrails));
    } catch (error) {
      out.textContent = error instanceof Error ? error.message : String(error);
    }
  };
  const box = (agent: string) => h("label", { class: "check" }, h("input", { type: "checkbox", checked: agents.has(agent), onchange: (event: Event) => { (event.target as HTMLInputElement).checked ? agents.add(agent) : agents.delete(agent); void refresh(); } }), agent);
  const apply = h("button", {
    class: "primary-button",
    type: "button",
    onclick: async () => {
      const ok = await confirmDialog("Link skills into this repository?", h("p", null, "Creates symlinks from ", h("strong", null, repo?.name ?? "the repository"), " to this store's skills, a CLAUDE.md that imports AGENTS.md, and a managed .gitignore block, recorded in .agent-configs/managed.json. Existing files and folders, and files you edited, are never replaced."), "Link skills");
      if (!ok) return;
      try {
        const result = await track("Link skills", () => api.link(store.repo, [...agents], guardrails), (value) => `${value.ops.filter((op) => op.status === "create" || op.status === "upgrade").length} change(s) for ${value.agents.join(", ")}`);
        render(result);
        toast("Skills linked", "ok");
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), "error");
      }
    },
  }, "Link skills");
  await refresh();
  return h(
    "section",
    { class: "panel" },
    h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Project links"), h("h2", null, `One reviewed copy for every agent in ${repo?.name ?? "this repository"}`)),
    h("p", { class: "muted" }, "Symlinks the first-party skills into each harness's project folder, so Claude Code, Codex and the rest read the same files from this store. The plan below changes nothing until you link."),
    h("div", { class: "row wrap" }, ["claude", "codex", "gemini", "opencode", "cursor"].map(box), h("label", { class: "check" }, h("input", { type: "checkbox", onchange: (event: Event) => { guardrails = (event.target as HTMLInputElement).checked; void refresh(); } }), "Claude guardrails"), apply),
    out,
    commandLine(`./bin/agentctl skills link --repo ${repo?.display ?? "."}`),
  );
}

async function presenceMatrix(): Promise<HTMLElement> {
  plan ??= (await api.skillsPlan()).rows;
  const skills = [...new Set(plan.map((row) => row.skill))];
  const harnesses = HARNESS_ORDER.filter((id) => plan!.some((row) => row.harness === id));
  return h(
    "section",
    { class: "panel" },
    h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "On this machine"), h("h2", null, "Default skills and packs by harness")),
    h("div", { class: "table-wrap" }, h("table", { class: "table matrix" }, h("thead", null, h("tr", null, h("th", null, "Skill"), harnesses.map((id) => h("th", null, id)))), h("tbody", null, skills.map((skill) => h("tr", null, h("td", null, skill), harnesses.map((id) => {
      const row = plan!.find((item) => item.skill === skill && item.harness === id);
      return h("td", { title: row?.action || row?.status }, row ? pill(row.status.replace("_", " "), statusTone(row.status === "manual_check" ? "info" : row.status)) : "");
    })))))),
    h("p", { class: "muted small" }, "Read-only: the plan never installs. Hover a cell for the reviewed install step."),
  );
}

export async function skillsView(params: URLSearchParams): Promise<Child> {
  const catalog = store.catalog!;
  const focus = params.get("skill");
  const select = h("select", { "aria-label": "Harness", onchange: (event: Event) => { harness = (event.target as HTMLSelectElement).value; localStorage.setItem("ci-agent-sync.console.harness", harness); window.dispatchEvent(new HashChangeEvent("hashchange")); } }, HARNESS_ORDER.map((id) => h("option", { value: id, selected: id === harness }, id)));
  if (focus) queueMicrotask(() => document.getElementById(`skill-${focus}`)?.scrollIntoView({ block: "center" }));
  const [links, matrix] = await Promise.all([linkPanel(), presenceMatrix()]);
  return h(
    "div",
    { class: "view" },
    h("header", { class: "view-head" }, h("div", null, h("span", { class: "kicker" }, "Skills"), h("h1", null, `${catalog.skills.first_party.length} first-party skills`), h("p", { class: "lede" }, "Open Agent Skills that every harness reads. Installs stay audit-first: read the SKILL.md, pin the commit you reviewed, then install or link.")), h("div", { class: "head-actions" }, h("label", { class: "inline-select" }, "Install for ", select))),
    h("div", { class: "skill-grid" }, catalog.skills.first_party.map((skill) => skillCard(skill, focus === skill.id))),
    links,
    matrix,
    h(
      "section",
      { class: "panel" },
      h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "Upstream"), h("h2", null, "Default skills and reviewed packs")),
      h("ul", { class: "plain" }, catalog.skills.defaults.map((skill) => h("li", null, h("strong", null, skill.id), ` · ${skill.repository} @ ${skill.pinned_commit.slice(0, 10)} · ${skill.license}`, h("small", null, skill.purpose))), catalog.skills.packs.map((pack) => h("li", null, h("strong", null, pack.id), ` · ${pack.included} included, ${pack.excluded} excluded · ${pack.repository} @ ${pack.pinned_commit.slice(0, 10)}`, h("small", null, pack.purpose)))),
    ),
  );
}
