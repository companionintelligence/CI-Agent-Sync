// CI Agent Sync console: one shell, hash routes, and a view per area of the control plane.
// The same bundle runs in a browser tab and inside the desktop shell's window.
//
// The shell has two layers. The chrome (sidebar, top bar, Activity drawer) redraws on every
// change; the open view redraws only when its route or its data changes, so a redraw of the
// chrome never resets a form, an editor or a scroll position inside the view. A redraw keeps
// keyboard focus on the control that had it (keepFocus), and the sidebar redraws only when
// what it shows changes, so a check that starts or ends elsewhere never replaces the
// repository picker or the link under the keyboard.

import { commandBlock, copy, h, keepFocus, mount, pill, prose, statusTone, type Child } from "./dom.ts";
import { boot, chooseRepo, clearJobs, currentRepo, store, subscribe, toggleDrawer, type Job, type SavedRun, type Scope } from "./store.ts";
import type { Repo } from "./api.ts";
import { openPalette, paletteKeys } from "./palette.ts";
import { overviewView } from "./views/overview.ts";
import { pipelineView, runButton } from "./views/pipeline.ts";
import { specsView } from "./views/specs.ts";
import { blueprintsView } from "./views/blueprints.ts";
import { skillsView } from "./views/skills.ts";
import { toolchainsView } from "./views/toolchains.ts";
import { agentsView } from "./views/agents.ts";
import { workflowsView } from "./views/workflows.ts";
import { operateView } from "./views/operate.ts";
import { worktreesView } from "./views/worktrees.ts";
import { liveChip, startLive } from "./live.ts";

export type Route = { id: string; title: string; group: string; hint: string; render: (params: URLSearchParams) => Child | Promise<Child> };

export const ROUTES: Route[] = [
  { id: "overview", title: "Overview", group: "Build", hint: "The map: repo state, pipeline and counts", render: overviewView },
  { id: "pipeline", title: "Pipeline", group: "Build", hint: "Idea to ship, and the 10-stage check", render: pipelineView },
  { id: "specs", title: "Specs", group: "Build", hint: "Stories, rules, state graphs and sign-off", render: specsView },
  { id: "blueprints", title: "Blueprints", group: "Build", hint: "Privacy-first full-stack app templates", render: blueprintsView },
  { id: "toolchains", title: "Toolchains", group: "Verify", hint: "Pinned formal tools and what is installed", render: toolchainsView },
  { id: "skills", title: "Skills", group: "Agents", hint: "Skills for every harness, audit-first", render: skillsView },
  { id: "agents", title: "Harnesses & MCP", group: "Agents", hint: "Agents, providers, MCP servers and bundles", render: agentsView },
  { id: "workflows", title: "Workflows", group: "Agents", hint: "Workflow packs and their approval gates", render: workflowsView },
  { id: "operate", title: "Operate", group: "Operate", hint: "Render, back up and read-only checks", render: operateView },
  { id: "worktrees", title: "Worktrees", group: "Operate", hint: "Which agent made each worktree, and why", render: worktreesView },
];

const THEME_KEY = "ci-agent-sync.console.theme";

function parseHash(): { route: Route; params: URLSearchParams } {
  const [path, query = ""] = window.location.hash.replace(/^#\/?/u, "").split("?");
  const route = ROUTES.find((item) => item.id === path) ?? ROUTES[0];
  return { route, params: new URLSearchParams(query) };
}

export function navigate(id: string, params: Record<string, string> = {}): void {
  const query = new URLSearchParams(params).toString();
  window.location.hash = `/${id}${query ? `?${query}` : ""}`;
}

function applyTheme(mode: string): void {
  const dark = mode === "dark" || (mode === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.dataset.theme = mode;
}

function themeButton(): HTMLElement {
  const order = ["system", "light", "dark"];
  const label = (mode: string) => (mode === "system" ? "System" : mode === "light" ? "Light" : "Dark");
  const button = h("button", { class: "ghost-button theme", type: "button", title: "Change theme" }, label(localStorage.getItem(THEME_KEY) || "system"));
  button.addEventListener("click", () => {
    const current = localStorage.getItem(THEME_KEY) || "system";
    const next = order[(order.indexOf(current) + 1) % order.length];
    localStorage.setItem(THEME_KEY, next);
    applyTheme(next);
    button.textContent = label(next);
  });
  return button;
}

function repoPicker(): HTMLElement {
  const select = h("select", { id: "repo-picker", "aria-label": "Workspace repository" }) as HTMLSelectElement;
  const withSpecs = store.repos.filter((repo) => repo.self || repo.specs || repo.registry);
  const others = store.repos.filter((repo) => !(repo.self || repo.specs || repo.registry));
  const group = (label: string, repos: Repo[]) => {
    if (!repos.length) return null;
    const optgroup = h("optgroup", { label });
    for (const repo of repos) optgroup.appendChild(h("option", { value: repo.id, selected: repo.id === store.repo }, repo.name));
    return optgroup;
  };
  const first = group("With specs", withSpecs);
  const second = group("Other checkouts", others);
  if (first) select.appendChild(first);
  if (second) select.appendChild(second);
  select.addEventListener("change", () => chooseRepo(select.value));
  const repo = currentRepo();
  return h(
    "div",
    { class: "repo-picker" },
    h("label", { for: "repo-picker", class: "kicker" }, "Workspace"),
    select,
    h("small", { title: repo?.display }, repo ? repo.display : store.workspaceRoot),
  );
}

function sidebarContent(active: Route): Child[] {
  const groups = [...new Set(ROUTES.map((route) => route.group))];
  const runtime = store.runtime;
  return [
    h("a", { class: "brand", href: "#/overview" }, h("img", { src: "/assets/ci-common/logo-mark.svg", alt: "" }), h("span", null, "CI Agent Sync")),
    repoPicker(),
    h(
      "nav",
      { "aria-label": "Console" },
      groups.map((group) =>
        h(
          "div",
          { class: "nav-group" },
          h("span", { class: "kicker" }, group),
          ROUTES.filter((route) => route.group === group).map((route) =>
            h("a", { href: `#/${route.id}`, class: route.id === active.id ? "active" : "", "aria-current": route.id === active.id ? "page" : undefined }, route.title),
          ),
        ),
      ),
    ),
    h(
      "div",
      { class: "sidebar-foot" },
      h("button", { class: "palette-trigger", type: "button", onclick: () => openPalette() }, h("span", null, "Jump or copy a command"), h("kbd", null, navigator.platform.includes("Mac") ? "⌘K" : "Ctrl K")),
      h(
        "div",
        { class: "foot-row" },
        liveChip(runtime?.desktop ? "Desktop" : "Loopback"),
        themeButton(),
      ),
      h("div", { class: "foot-row" }, h("a", { class: "foot-link", href: "/setup" }, "Setup wizard"), runtime ? h("small", { class: "muted", title: `Node ${runtime.node} on ${runtime.platform}` }, `v${runtime.version}`) : null),
    ),
  ];
}

/** The ten stages of the last run as dots, with a one-line verdict. */
function pipelinePill(run: SavedRun | undefined): HTMLElement {
  const catalog = store.catalog!;
  const running = store.running.has(store.repo);
  const outcomes = catalog.stages.map((stage) => ({ stage, outcome: run?.stages.find((item) => item.stage === stage.id) }));
  const count = (status: string) => outcomes.filter(({ outcome }) => outcome?.status === status).length;
  const errors = count("error");
  const warns = count("warn");
  const skipped = outcomes.filter(({ outcome }) => outcome && !["ok", "warn", "error"].includes(outcome.status)).length;
  // A skipped stage never counts as passed, so only a run where all ten pass is green.
  const headline = running ? "Running…" : !run ? "Not run" : errors ? `${errors} failing` : warns ? `${warns} to review` : skipped ? `No failures · ${skipped} skipped` : "All green";
  const tone = running ? "info" : !run ? "muted" : errors ? "error" : warns ? "warn" : skipped ? "muted" : "ok";
  return h(
    "a",
    { class: `pipeline-pill tone-${tone}${running ? " running" : ""}`, href: "#/pipeline", "data-focus": "pipeline", "aria-label": `10-stage check: ${headline}`, title: run ? `Last run ${new Date(run.at).toLocaleString()}` : "The 10-stage check has not run in this console" },
    h("span", { class: "dots", "aria-hidden": "true" }, outcomes.map(({ stage, outcome }) => h("span", { class: `dot tone-${outcome ? statusTone(outcome.status) : "muted"}`, title: `${stage.title}: ${outcome?.status ?? "not run"}` }))),
    h("span", { class: "headline" }, headline),
  );
}

function topbarContent(route: Route): Child[] {
  const repo = currentRepo();
  const specs = store.specs.get(store.repo);
  const review = specs?.review.findings.length ?? 0;
  const running = store.jobs.filter((job) => job.status === "running").length;
  return [
    h("div", { class: "crumbs" }, h("span", { class: "crumb-repo" }, repo?.name ?? "CI Agent Sync"), h("span", { class: "crumb-sep", "aria-hidden": "true" }, "/"), h("span", null, route.title)),
    h(
      "div",
      { class: "topbar-actions" },
      store.catalog ? pipelinePill(store.runs[store.repo]) : null,
      specs?.specs.length ? h("a", { class: `chip-button${review ? " attention" : ""}`, href: "#/specs?lens=review", "data-focus": "review", "aria-label": review ? `Review: ${review} change(s) await sign-off` : "Review: everything is signed off" }, "Review", h("span", { class: "count", "aria-hidden": "true" }, String(review))) : null,
      h(
        "button",
        { class: `chip-button${store.drawer ? " active" : ""}`, type: "button", "data-focus": "activity", "aria-expanded": store.drawer ? "true" : "false", "aria-controls": "activity-drawer", onclick: () => toggleDrawer() },
        "Activity",
        running ? h("span", { class: "count live" }, String(running)) : store.jobs.length ? h("span", { class: "count" }, String(store.jobs.length)) : null,
      ),
      store.catalog ? runButton() : null,
    ),
  ];
}

// ---- Activity drawer: the session's jobs, the next step, and copy-only agent commands ----

const CLAUDE_ALLOWED = "Read,Edit,Write,Glob,Grep,Bash(agentctl spec check:*),Bash(./bin/agentctl spec check:*),Bash(npm test:*)";
const CLAUDE_DENIED = "Bash(agentctl spec accept:*),Bash(./bin/agentctl spec accept:*),Edit(gen/**),Edit(spec/lock.json),Edit(.spec-cache/**)";

/** POSIX single-quoting: safe for any prompt text, newlines included. */
function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function shellPath(display: string): string {
  if (/^~?[A-Za-z0-9._/-]*$/u.test(display)) return display;
  if (display.startsWith("~/")) return `"$HOME"/${shellQuote(display.slice(2))}`;
  return shellQuote(display);
}

/** A prompt that asks an agent to bring code and specs back in line, from the last run. */
function syncPrompt(run: SavedRun | undefined): string {
  const failing = run?.stages.filter((stage) => stage.status === "error" || stage.status === "warn") ?? [];
  const report = !run
    ? "2. Fix the first failing stage, then run the check again."
    : failing.length
      ? `2. The last check reported:\n${failing.map((stage) => `   - ${stage.stage}: ${stage.status}, ${stage.reason}`).join("\n")}`
      : "2. The last check had no failing stage. Install whatever a skipped stage needs, then run it again.";
  return [
    "Bring the code and the literate specs of this repository back in line, using CI Agent Sync.",
    "1. Run `agentctl spec check --repo .` and read the `next:` line it prints.",
    report,
    run?.next ? `3. Start with: ${run.next.action}` : "3. Work through the stages in order: model, always, sometimes, replay, types, proof, tests, traces, explore, review.",
    "4. When behaviour changes, change spec/**/*.md first. Never edit gen/**, spec/lock.json or .spec-cache/**.",
    "5. Repeat until the check passes, then stop and ask me to review. Never run `agentctl spec accept` yourself.",
  ].join("\n");
}

function claudeCommand(repo: Repo | undefined, prompt: string): string {
  return `cd ${shellPath(repo?.display ?? ".")} && claude -p ${shellQuote(prompt)} --permission-mode acceptEdits --allowedTools "${CLAUDE_ALLOWED}" --disallowedTools "${CLAUDE_DENIED}"`;
}

function codexCommand(repo: Repo | undefined, prompt: string): string {
  return `codex exec -C ${shellPath(repo?.display ?? ".")} -s workspace-write ${shellQuote(prompt)}`;
}

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function jobItem(job: Job): HTMLElement {
  const repo = store.repos.find((item) => item.id === job.repo)?.name ?? job.repo;
  const took = job.finished ? ` · ${((Date.parse(job.finished) - Date.parse(job.started)) / 1000).toFixed(1)} s` : "";
  return h(
    "li",
    { class: `job status-${job.status}` },
    pill(job.status, job.status === "running" ? "info" : job.status),
    h("div", null, h("strong", null, job.kind), h("small", null, `${repo} · ${clock(job.started)}${took}`), h("p", null, prose(job.message))),
  );
}

function drawerContent(): Child[] {
  const repo = currentRepo();
  const run = store.runs[store.repo];
  const prompt = syncPrompt(run);
  const promptButton = h("button", { class: "secondary-button", type: "button", "data-focus": "copy-prompt", onclick: () => copy(prompt, promptButton) }, "Copy sync prompt");
  return [
    h(
      "header",
      { class: "drawer-head" },
      h("div", null, h("span", { class: "kicker" }, "Activity"), h("h2", null, repo?.name ?? "This repository")),
      h("button", { class: "ghost-button", type: "button", "data-focus": "drawer-close", "aria-label": "Close activity", onclick: () => toggleDrawer(false) }, "Close"),
    ),
    h(
      "section",
      { class: "drawer-section" },
      h("h3", null, "Next step"),
      run?.next ? h("p", { class: "next-action" }, prose(run.next.action)) : h("p", { class: "muted small" }, "Run the 10-stage check to get the next step for this repository."),
      h("div", { class: "row wrap" }, promptButton),
      h("p", { class: "muted small" }, "Hand the prompt to an agent with least privilege: edits and the check only, no sign-off. The console never starts an agent; run one in a terminal you can watch."),
      commandBlock(claudeCommand(repo, prompt), "Claude Code"),
      commandBlock(codexCommand(repo, prompt), "Codex"),
    ),
    h(
      "section",
      { class: "drawer-section" },
      h("div", { class: "drawer-row" }, h("h3", null, "This session"), store.jobs.some((job) => job.status !== "running") ? h("button", { class: "link-button", type: "button", "data-focus": "clear", onclick: () => clearJobs() }, "Clear") : null),
      store.jobs.length ? h("ol", { class: "job-list" }, store.jobs.map(jobItem)) : h("p", { class: "muted small" }, "Checks, saves, links and new projects you start here are listed with their outcome."),
    ),
  ];
}

// ---- rendering ----

// Each part can take focus (tabindex -1) for when the control that had it is gone.
const shell = {
  sidebar: h("aside", { class: "sidebar", tabindex: "-1" }),
  topbar: h("header", { class: "topbar", tabindex: "-1" }),
  content: h("main", { class: "content", id: "content", tabindex: "-1" }),
  drawer: h("aside", { class: "drawer", id: "activity-drawer", "aria-label": "Activity", tabindex: "-1" }),
};

/** What the sidebar was last drawn from. The live chip repaints itself (live.ts). */
let sidebarShows: readonly unknown[] = [];

function renderChrome(): void {
  const { route } = parseHash();
  document.title = `${route.title} · CI Agent Sync`;
  const shows = [route.id, store.repo, store.repos, store.workspaceRoot, store.runtime];
  if (shows.some((value, index) => value !== sidebarShows[index])) {
    sidebarShows = shows;
    keepFocus(shell.sidebar, () => mount(shell.sidebar, ...sidebarContent(route)));
  }
  keepFocus(shell.topbar, () => mount(shell.topbar, ...topbarContent(route)));
  const drawerHadFocus = shell.drawer.contains(document.activeElement);
  shell.drawer.hidden = !store.drawer;
  document.body.classList.toggle("drawer-open", store.drawer);
  if (store.drawer) keepFocus(shell.drawer, () => mount(shell.drawer, ...drawerContent()));
  else {
    shell.drawer.replaceChildren();
    // Closing the drawer from inside it hands focus back to the button that opens it.
    if (drawerHadFocus) shell.topbar.querySelector<HTMLElement>('[data-focus="activity"]')?.focus({ preventScroll: true });
  }
}

let renderToken = 0;
let shownRoute = "";
/** The address the open view was last drawn for. */
let shownHash: string | undefined;

async function renderView(): Promise<void> {
  const { route, params } = parseHash();
  const hash = window.location.hash;
  const content = shell.content;
  if (store.error) {
    mount(content, h("div", { class: "empty error" }, h("strong", null, "The control plane did not answer"), h("p", null, store.error), h("p", null, "Start it with ", h("code", null, "./bin/agent-atlas --open"), " and reload.")));
    return;
  }
  if (!store.catalog) {
    mount(content, h("div", { class: "loading" }, "Loading the agent map…"));
    return;
  }
  const token = ++renderToken;
  let view: Child;
  try {
    view = await route.render(params);
  } catch (error) {
    view = h("div", { class: "empty error" }, h("strong", null, `${route.title} could not load`), h("p", null, error instanceof Error ? error.message : String(error)));
  }
  if (token !== renderToken) return;
  if (shownRoute !== route.id) {
    // A new view starts at the top, and keyboard focus moves into it.
    mount(content, view);
    const first = shownRoute === "";
    shownRoute = route.id;
    window.scrollTo({ top: 0 });
    if (!first) content.focus({ preventScroll: true });
  } else {
    // The same view with new data, such as a run that ended in a terminal: the control that
    // had focus keeps it, and the page stays where the reader left it.
    keepFocus(content, () => mount(content, view));
  }
  // A link to a place in a view (the Pipeline's ?phase=) lands there once, when it is followed,
  // never again on a redraw. The view marks the place with data-scroll-target.
  if (hash !== shownHash) content.querySelector<HTMLElement>("[data-scroll-target]")?.scrollIntoView({ block: "center" });
  shownHash = hash;
}

let pending: Scope | null = null;

function schedule(scope: Scope): void {
  const waiting = pending !== null;
  pending = pending === "view" || scope === "view" ? "view" : "chrome";
  if (waiting) return;
  queueMicrotask(() => {
    const due = pending;
    pending = null;
    renderChrome();
    if (due === "view") void renderView();
  });
}

const app = document.getElementById("app");
if (app) {
  mount(app, shell.sidebar, h("div", { class: "workspace" }, shell.topbar, shell.content), shell.drawer);
  applyTheme(localStorage.getItem(THEME_KEY) || "system");
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => applyTheme(localStorage.getItem(THEME_KEY) || "system"));
  window.addEventListener("hashchange", () => schedule("view"));
  window.addEventListener("keydown", (event) => {
    paletteKeys(event);
    if (event.key === "Escape" && store.drawer && !document.querySelector(".dialog-backdrop, .palette-backdrop")) toggleDrawer(false);
  });
  subscribe(schedule);
  schedule("view");
  startLive();
  boot().catch((error) => {
    store.error = error instanceof Error ? error.message : String(error);
    schedule("view");
  });
}
