// CI Agent Sync console: one shell and six screens (Home, Change, Spec, Setup, New app, Backups), addressed
// by the hash (routes.ts). The same bundle runs in a browser tab and inside the desktop
// shell's window.
//
// The shell has two layers. The chrome (left column, top bar, Activity drawer) redraws on
// every change; the open screen redraws only when its address or its data changes, so a
// redraw of the chrome never resets a form, an editor or a scroll position inside the screen.
// A redraw keeps keyboard focus on the control that had it (keepFocus). The left column is
// rebuilt only when what it lists changes; its dots and states repaint in place, so a check
// that starts or ends elsewhere never replaces the link under the keyboard.

import { commandBlock, copy, h, keepFocus, mount, pill, prose, takeLanding, type Child, type Tone } from "./dom.ts";
import type { Repo } from "./api.ts";
import { href, resolveHash, type Resolved, type ScreenId } from "./routes.ts";
import { forgetSetup, loadSetup, loadStatus, onStatus, peekSetup, peekStatus, shellPath, type RepoStatus } from "./status.ts";
import { boot, chooseRepo, clearJobs, currentRepo, emit, shownSpec, store, subscribe, toggleDrawer, type Job, type Scope } from "./store.ts";
import { configurePalette, openPalette, paletteKeys } from "./palette.ts";
import { liveChip, startLive } from "./live.ts";
import { HUB_OFFLINE_HELP, chipPlace, inHub, restoreAfterSignIn, signOutControl } from "./hub.ts";
import { askRunCheck, homePending, homeView, SPEC_MARKS } from "./views/home.ts";
import { askNewSpec } from "./views/new-spec.ts";
import { setupPending, setupView } from "./views/setup.ts";
import { askLinkSkills } from "./views/skills.ts";
import { backupsView, recoveryOffered } from "./views/backups.ts";
import { changeView } from "./views/change.ts";
import { newAppView } from "./views/blueprints.ts";
import { specView } from "./views/spec-screen.ts";
import { DOT_LABELS, dotOf, type RepoDot, type SpecState } from "../../../src/status-contract.ts";

type Screen = {
  readonly title: string;
  readonly render: (params: URLSearchParams) => Child | Promise<Child>;
  /** What the screen shows before the first data of a repository arrives. */
  readonly pending?: () => Child;
};

const SCREENS: Readonly<Record<ScreenId, Screen>> = {
  home: { title: "Home", render: homeView, pending: homePending },
  change: { title: "Change", render: changeView },
  spec: { title: "Spec", render: specView, pending: () => h("div", { class: "view spec-screen" }, h("div", { class: "loading" }, "Loading…")) },
  setup: { title: "Setup", render: setupView, pending: setupPending },
  backups: { title: "Backups", render: backupsView },
  new: { title: "New app", render: () => newAppView() },
};

const THEME_KEY = "ci-agent-sync.console.theme";
const OTHERS_KEY = "ci-agent-sync.console.others";

/** The address read; an old one becomes the new one in place, with no history entry. */
function parseHash(): Resolved {
  const resolved = resolveHash(window.location.hash);
  if (resolved.redirect) window.history.replaceState(window.history.state, "", resolved.redirect);
  return resolved;
}

function applyTheme(mode: string): void {
  const dark = mode === "dark" || (mode === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.dataset.theme = mode;
}

const THEMES = ["system", "light", "dark"];

function themeName(mode: string): string {
  return mode === "light" ? "Light" : mode === "dark" ? "Dark" : "System";
}

function cycleTheme(): void {
  const next = THEMES[(THEMES.indexOf(localStorage.getItem(THEME_KEY) || "system") + 1) % THEMES.length];
  localStorage.setItem(THEME_KEY, next);
  applyTheme(next);
  for (const button of shell.sidebar.querySelectorAll<HTMLElement>(".theme")) button.textContent = themeName(next);
}

// ---- the left column: repositories and their dots, the picked one's specs ----

type Look = { readonly glyph: string; readonly tone: Tone; readonly word: string };

const DOT_LOOKS: Readonly<Record<RepoDot, { glyph: string; tone: Tone }>> = {
  none: { glyph: "○", tone: "muted" },
  running: { glyph: "●", tone: "info" },
  failing: { glyph: "✗", tone: "error" },
  attention: { glyph: "!", tone: "warn" },
  green: { glyph: "✓", tone: "ok" },
};

/** A repository's dot: running here at once, the picked one from its status, else the list's. */
function repoLook(id: string): Look {
  const picked = id === store.repo ? peekStatus(id) : undefined;
  const dot: RepoDot = store.running.has(id) ? "running" : picked ? dotOf(picked.state) : store.dots.get(id)?.dot ?? "none";
  const word = !store.running.has(id) && !picked ? store.dots.get(id)?.dot_label ?? "Status unavailable" : DOT_LABELS[dot];
  return { ...DOT_LOOKS[dot], word };
}

type SidebarSpec = { readonly file: string; readonly title: string; readonly state: SpecState };

/** The picked repository's specs, from its status, or from its specs payload before that. */
function pickedSpecs(): readonly SidebarSpec[] {
  const status = peekStatus(store.repo);
  if (status) return status.specs;
  return (store.specs.get(store.repo)?.specs ?? []).map((spec) => ({ file: spec.file, title: spec.title || spec.moduleName, state: "unchecked" }));
}

/** The spec the Spec screen shows for the address. */
function specOnScreen(params: URLSearchParams): SidebarSpec | undefined {
  return shownSpec(pickedSpecs(), params);
}

function dotElements(look: Look, label: string, attributes: Record<string, string> = {}): Child[] {
  return [
    h("span", { class: dotClass(look), "aria-hidden": "true", ...attributes }, look.glyph),
    h("span", { class: "entry-name" }, label),
    h("span", { class: "sr-only dot-label" }, `, ${look.word}`),
  ];
}

function dotClass(look: Look): string {
  return `dot glyph tone-${look.tone}${look.word === DOT_LABELS.running ? " pulsing" : ""}`;
}

function paintEntry(link: HTMLElement, look: Look): void {
  const dot = link.querySelector<HTMLElement>(".dot");
  const label = link.querySelector<HTMLElement>(".dot-label");
  if (dot && dot.className !== dotClass(look)) {
    dot.className = dotClass(look);
    dot.textContent = look.glyph;
  }
  if (label && label.textContent !== `, ${look.word}`) label.textContent = `, ${look.word}`;
}

/** Whether the picked repository takes no writes, so nothing offers to write a spec in it. */
const pickedReadOnly = (): boolean => peekStatus(store.repo)?.read_only !== undefined;

function specEntries(): HTMLElement {
  return h(
    "ul",
    { class: "spec-list" },
    pickedSpecs().map((spec) => h("li", null, h("a", { class: "spec-entry", href: href("spec", { spec: spec.file }), "data-spec": spec.file, "data-focus": `spec:${spec.file}`, title: spec.file }, dotElements(SPEC_MARKS[spec.state], spec.title)))),
    pickedReadOnly() ? null : h("li", null, h("a", { class: "side-link", href: href("home", { do: "new-spec" }), "data-focus": "new-spec" }, "New spec")),
  );
}

function repoEntry(repo: Repo): HTMLElement {
  const picked = repo.id === store.repo;
  return h(
    "li",
    null,
    h("a", { class: "repo-entry", href: href("home", { repo: repo.id }), "data-repo": repo.id, "data-focus": `repo:${repo.id}`, "aria-current": picked ? "true" : undefined, title: repo.display }, dotElements(repoLook(repo.id), repo.name, { "data-dot-for": repo.id })),
    picked ? specEntries() : null,
  );
}

function otherCheckouts(repos: Repo[]): HTMLElement {
  const details = h(
    "details",
    { class: "others", open: localStorage.getItem(OTHERS_KEY) === "1" },
    h("summary", { "data-focus": "others" }, `Other checkouts (${repos.length})`),
    h("ul", { class: "repo-list" }, repos.map(repoEntry)),
  );
  details.addEventListener("toggle", () => localStorage.setItem(OTHERS_KEY, details.hasAttribute("open") ? "1" : "0"));
  return details;
}

function setupCount(): string {
  return peekSetup(store.repo)?.label ?? "";
}

function sidebarContent(id: ScreenId): Child[] {
  const listed = store.repos.filter((repo) => repo.self || repo.specs || repo.registry || repo.id === store.repo);
  const others = store.repos.filter((repo) => !listed.includes(repo));
  const runtime = store.runtime;
  const current = (screen: ScreenId) => (id === screen ? "page" : undefined);
  return [
    h("a", { class: "brand", href: href("home"), "data-focus": "brand" }, h("img", { src: "/assets/ci-common/logo-mark.svg", alt: "" }), h("span", null, "CI Agent Sync")),
    h("nav", { class: "repos", "aria-label": "Repositories" }, h("h2", { class: "side-heading" }, "Repositories"), h("ul", { class: "repo-list" }, listed.map(repoEntry)), others.length ? otherCheckouts(others) : null),
    h(
      "div",
      { class: "side-bottom" },
      h("a", { class: "side-link", href: href("change"), "data-focus": "nav:change", "aria-current": current("change") }, "Change"),
      h("a", { class: "side-link", href: href("new"), "data-focus": "nav:new", "aria-current": current("new") }, "New app"),
      h("a", { class: "side-link", href: href("setup"), "data-focus": "nav:setup", "aria-current": current("setup") }, h("span", null, "Setup"), " ", h("span", { class: "side-count" }, setupCount())),
      recoveryOffered() ? h("a", { class: "side-link", href: href("backups"), "data-focus": "nav:backups", "aria-current": current("backups") }, "Backups") : null,
      h("button", { class: "palette-trigger", type: "button", "data-focus": "nav:search", onclick: () => openPalette() }, h("span", null, "Search"), h("kbd", null, navigator.platform.includes("Mac") ? "⌘K" : "Ctrl K")),
      h(
        "div",
        { class: "side-meta" },
        liveChip(chipPlace(runtime?.desktop ? "Desktop" : "Loopback")),
        h("button", { class: "ghost-button theme", type: "button", title: "Change theme", "data-focus": "nav:theme", onclick: () => cycleTheme() }, themeName(localStorage.getItem(THEME_KEY) || "system")),
        runtime ? h("small", { title: `Node ${runtime.node} on ${runtime.platform}` }, `v${runtime.version}`) : null,
        signOutControl(),
      ),
    ),
  ];
}

/** What the left column was last built from. Dots, states and the current spec repaint. */
let sidebarShows: readonly unknown[] = [];

function renderSidebar(id: ScreenId, params: URLSearchParams): void {
  const files = pickedSpecs().map((spec) => `${spec.file}\n${spec.title}`).join("\n\n");
  const shows = [id, store.repo, store.repos, files, setupCount(), store.workspaceRoot, store.runtime, pickedReadOnly()];
  if (shows.some((value, index) => value !== sidebarShows[index])) {
    sidebarShows = shows;
    keepFocus(shell.sidebar, () => mount(shell.sidebar, ...sidebarContent(id)));
  }
  for (const link of shell.sidebar.querySelectorAll<HTMLElement>("[data-repo]")) paintEntry(link, repoLook(link.getAttribute("data-repo")!));
  const specs = new Map(pickedSpecs().map((spec) => [spec.file, spec]));
  const shown = id === "spec" ? specOnScreen(params)?.file : undefined;
  for (const link of shell.sidebar.querySelectorAll<HTMLElement>("[data-spec]")) {
    const file = link.getAttribute("data-spec")!;
    const spec = specs.get(file);
    if (spec) paintEntry(link, SPEC_MARKS[spec.state]);
    if (file === shown) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}

function topbarContent(title: string): Child[] {
  const repo = currentRepo();
  const running = store.jobs.filter((job) => job.status === "running").length;
  return [
    h("div", { class: "crumbs" }, h("span", { class: "crumb-repo" }, repo?.name ?? "CI Agent Sync"), h("span", { class: "crumb-sep", "aria-hidden": "true" }, "/"), h("span", { class: "crumb-screen" }, title)),
    h(
      "div",
      { class: "topbar-actions" },
      h(
        "button",
        { class: `chip-button${store.drawer ? " active" : ""}`, type: "button", "data-focus": "activity", "aria-expanded": store.drawer ? "true" : "false", "aria-controls": "activity-drawer", onclick: () => toggleDrawer() },
        "Activity",
        running ? h("span", { class: "count live" }, String(running)) : store.jobs.length ? h("span", { class: "count" }, String(store.jobs.length)) : null,
      ),
    ),
  ];
}

// ---- Activity drawer: the session's jobs, the next step, and copy-only agent commands ----

const CLAUDE_ALLOWED = "Read,Edit,Write,Glob,Grep,Bash(agentctl spec check:*),Bash(./bin/agentctl spec check:*),Bash(npm test:*)";
// Every command line that signs off, as the guardrails `skills link` writes ask about them.
const CLAUDE_DENIED = "Bash(agentctl spec accept:*),Bash(./bin/agentctl spec accept:*),Bash(agentctl accept:*),Bash(./bin/agentctl accept:*),Bash(agent-sync spec accept:*),Bash(./bin/agent-sync spec accept:*),Bash(agent-sync accept:*),Bash(./bin/agent-sync accept:*),Bash(agentctl agentctl:*),Bash(agent-sync agentctl:*),Bash(./bin/agent-sync agentctl:*),Edit(gen/**),Edit(spec/lock.json),Edit(.spec-cache/**)";

/** POSIX single-quoting: safe for any prompt text, newlines included. */
function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

/** A prompt that asks an agent to bring code and specs back in line, from the last check. */
function syncPrompt(status: RepoStatus | undefined): string {
  const last = status?.check.last;
  // A sign-off writes no run record, so once nothing waits the review stage is old news.
  const signedOff = status?.counts.signoff.waiting === 0;
  const failing = last?.stages.filter((stage) => (stage.status === "error" || stage.status === "warn") && !(signedOff && stage.stage === "review")) ?? [];
  const focus = last?.agent_next ? `Resolve the next spec check finding: ${last.agent_next}`
    : "Run the checks that cover this change using the repository verification guide.";
  return [
    "Start with the issue or PR acceptance criteria and record the worktree and commit.",
    "For a behavior change covered by the spec registry, update the relevant spec rule before the implementation.",
    focus,
    ...failing.map((stage) => `- ${stage.stage}: ${stage.status}, ${stage.reason}`),
    "Run the implementation tests for the changed behavior and record their results at the checked commit.",
    "Report skipped checks with the reason. Leave spec acceptance and release approval to the reviewer.",
    "Keep generated files and spec locks managed by their commands. Never sign off yourself.",
  ].join("\n");
}

function claudeCommand(repo: Repo | undefined, prompt: string): string {
  return `cd ${shellPath(repo?.display ?? ".")} && claude -p ${shellQuote(prompt)} --permission-mode acceptEdits --allowedTools "${CLAUDE_ALLOWED}" --disallowedTools "${CLAUDE_DENIED}"`;
}

function codexCommand(repo: Repo | undefined, prompt: string): string {
  return `codex exec -C ${shellPath(repo?.display ?? ".")} -s workspace-write ${shellQuote(prompt)}`;
}

/** The drawer's three copies, which the palette offers too. */
function syncCopies(): { prompt: string; claude: string; codex: string } {
  const repo = currentRepo();
  const prompt = syncPrompt(peekStatus(store.repo));
  return { prompt, claude: claudeCommand(repo, prompt), codex: codexCommand(repo, prompt) };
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
  const next = peekStatus(store.repo)?.check.last?.agent_next;
  const { prompt, claude, codex } = syncCopies();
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
      next ? h("p", { class: "next-action" }, prose(next)) : h("p", { class: "muted small" }, "Run the check to get the next step for this repository."),
      h("div", { class: "row wrap" }, promptButton),
      h("p", { class: "muted small" }, "Hand the prompt to an agent with least privilege: edits and the check only, no sign-off. The console never starts an agent; run one in a terminal you can watch."),
      commandBlock(claude, "Claude Code"),
      commandBlock(codex, "Codex"),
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

/** Ask for the picked repository's status and checklist; the chrome draws what arrives. */
function askChromeData(): void {
  const repo = store.repo;
  const drawn = setupCount();
  // A new status is announced (onStatus), which redraws the chrome.
  loadStatus(repo).catch(() => undefined);
  loadSetup(repo).then(() => {
    if (repo === store.repo && setupCount() !== drawn) emit("chrome");
  }, () => undefined);
}

function renderChrome(): void {
  const { id, params } = parseHash();
  const title = id === "spec" ? specOnScreen(params)?.title ?? "Spec" : SCREENS[id].title;
  document.title = `${title} · CI Agent Sync`;
  if (store.catalog && id !== "backups") askChromeData();
  renderSidebar(id, params);
  keepFocus(shell.topbar, () => mount(shell.topbar, ...topbarContent(title)));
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

/** `repo=` picks a repository once, then leaves the address. True when another was picked. */
function pickRepoFromAddress(): boolean {
  const { id, params } = parseHash();
  const repo = params.get("repo");
  if (repo === null) return false;
  params.delete("repo");
  window.history.replaceState(window.history.state, "", href(id, params));
  if (repo === store.repo || !store.repos.some((item) => item.id === repo)) return false;
  chooseRepo(repo);
  return true;
}

// ---- do= : an address that asks for a confirmed action, once ----

type Asked = { readonly screen: ScreenId; readonly repo: string; readonly action: string };
let asked: Asked | undefined;

/** `do=` leaves the address at once, so neither a reload nor a redraw repeats it. */
function takeAction(id: ScreenId, params: URLSearchParams): URLSearchParams {
  const action = params.get("do");
  if (action === null) return params;
  params.delete("do");
  window.history.replaceState(window.history.state, "", href(id, params));
  // The Spec screen opens its own (do=edit, do=signoff), from this one draw.
  if (id === "spec") {
    const once = new URLSearchParams(params);
    once.set("do", action);
    return once;
  }
  asked = { screen: id, repo: store.repo, action };
  return params;
}

/**
 * A link can come from anywhere, so a confirmation it opens starts on Cancel: a stray Enter
 * writes nothing.
 */
function focusCancel(): void {
  const dialogs = document.querySelectorAll<HTMLElement>(".dialog-backdrop");
  dialogs[dialogs.length - 1]?.querySelector("footer")?.querySelector<HTMLElement>(".secondary-button")?.focus();
}

/** Open what the address asked for, once its screen is drawn; a hidden button opens nothing. */
function doAsked(id: ScreenId, params: URLSearchParams): void {
  const wanted = asked;
  asked = undefined;
  if (!wanted || wanted.screen !== id || wanted.repo !== store.repo) return;
  const { repo, action } = wanted;
  if (id === "home" && action === "run-check") {
    const status = peekStatus(repo);
    if (status && !store.running.has(repo) && status.next.id !== "running" && status.check.state !== "running") askRunCheck(repo, focusCancel);
  } else if (id === "home" && action === "new-spec") {
    void askNewSpec(repo, { focusName: true });
  } else if (id === "setup" && action === "link" && params.get("section") === "agents") {
    void askLinkSkills(repo, { onlyIfNeeded: true, onOpen: focusCancel });
  }
}

let renderToken = 0;
/** The screen, spec and view on screen, and the repository they were drawn for. */
let shownKey = "";
let shownRepo = "";
/** The address the open screen was last drawn for. */
let shownHash: string | undefined;
/** A place the palette wants landed on, which the address of its next drawing does not name. */
let wantedPlace: { hash: string; id: string } | undefined;

/** What counts as another page: the screen, the spec on it and its view. */
function pageKey(id: ScreenId, params: URLSearchParams): string {
  const spec = id === "spec" ? specOnScreen(params)?.file ?? params.get("spec") ?? "" : "";
  return [id, spec, params.get("view") ?? ""].join("\n");
}

/** Land on a place: scroll to it, and take the keyboard there. */
function landAt(target: HTMLElement | null): void {
  // A section can be taller than the window, so it lands at its top; a row lands in the middle.
  const section = target?.classList.contains("setup-section") || target?.classList.contains("coverage-notes");
  target?.scrollIntoView({ block: section ? "start" : "center" });
  takeLanding(target);
}

/**
 * Land on a place of the page on screen, drawing nothing anew, or else ask the next drawing of
 * `address` to land there. True when the place was already on screen.
 */
function showPlace(address: string, id: string): boolean {
  const { id: screen, params } = resolveHash(address);
  const here = document.getElementById(id);
  if (here && pageKey(screen, params) === shownKey) {
    landAt(here);
    return true;
  }
  wantedPlace = { hash: address, id };
  return false;
}

function show(key: string, view: Child): void {
  const content = shell.content;
  if (key === shownKey) {
    // The same page with new data, such as a check that ended in a terminal: the control that
    // had focus keeps it, and the page stays where the reader left it.
    keepFocus(content, () => mount(content, view));
    return;
  }
  // Another page starts at the top, and keyboard focus moves into it.
  const first = shownKey === "";
  mount(content, view);
  shownKey = key;
  window.scrollTo({ top: 0 });
  if (!first && !document.querySelector(".dialog-backdrop, .palette-backdrop")) content.focus({ preventScroll: true });
}

async function renderView(): Promise<void> {
  const content = shell.content;
  const { id, params } = parseHash();
  // Each drawing supersedes the one before, also one that returns at once below: a screen
  // still on its way must not land over what is shown now.
  const token = ++renderToken;
  // Backups holds what was typed, previewed and answered in its own elements, and a redraw
  // would drop them: while the view is on screen it stays as it is.
  if (id === "backups" && content.querySelector(".backups")) return;
  // Recovery can run with no repositories, and should be available while the repository
  // inventory is unavailable or still loading.
  if (store.error && id !== "backups") {
    const help = inHub() ? h("p", null, HUB_OFFLINE_HELP) : h("p", null, "Start it with ", h("code", null, "./bin/agent-atlas --open"), " and reload.");
    mount(content, h("div", { class: "empty error" }, h("strong", null, "The console server did not answer"), h("p", null, store.error), help));
    return;
  }
  if (!store.catalog && id !== "backups") {
    mount(content, h("div", { class: "loading" }, "Loading…"));
    return;
  }
  const drawn = takeAction(id, params);
  const screen = SCREENS[id];
  // A screen or a repository not on screen yet says so while its data is on the way.
  if (screen.pending && (shownRepo !== store.repo || shownKey.split("\n")[0] !== id)) {
    show(pageKey(id, params), screen.pending());
    shownRepo = store.repo;
  }
  let view: Child;
  try {
    view = await screen.render(drawn);
  } catch (error) {
    view = h("div", { class: "empty error" }, h("strong", null, `${screen.title} could not load`), h("p", null, error instanceof Error ? error.message : String(error)));
  }
  if (token !== renderToken) return;
  const hash = window.location.hash;
  show(pageKey(id, params), view);
  shownRepo = store.repo;
  // A link to a place on a screen lands there once, when it is followed, never again on a
  // redraw. The screen marks the place with data-scroll-target, and what in it takes the
  // keyboard with data-landing. The palette may have named a place the address does not.
  const place = wantedPlace?.hash === hash ? content.querySelector<HTMLElement>(`#${wantedPlace.id}`) : null;
  wantedPlace = undefined;
  if (place || hash !== shownHash) landAt(place ?? content.querySelector<HTMLElement>("[data-scroll-target]"));
  shownHash = hash;
  doAsked(id, params);
}

let pending: Scope | null = null;

function schedule(scope: Scope): void {
  const waiting = pending !== null;
  pending = pending === "view" || scope === "view" ? "view" : "chrome";
  if (waiting) return;
  queueMicrotask(() => {
    const due = pending;
    pending = null;
    // Picking another repository asks for a redraw of its own.
    if (store.catalog && pickRepoFromAddress()) return;
    renderChrome();
    if (due === "view") void renderView();
  });
}

const app = document.getElementById("app");
if (app) {
  // First, before anything reads the address: back from signing in, the one the session ended on.
  restoreAfterSignIn();
  mount(app, shell.sidebar, h("div", { class: "workspace" }, shell.topbar, shell.content), shell.drawer);
  applyTheme(localStorage.getItem(THEME_KEY) || "system");
  let booted = false;
  const loadRepositories = () => {
    if (booted) return;
    booted = true;
    void boot().catch((error) => {
      store.error = error instanceof Error ? error.message : String(error);
      schedule("view");
    });
  };
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => applyTheme(localStorage.getItem(THEME_KEY) || "system"));
  window.addEventListener("hashchange", () => {
    // An address on Setup asks for the checklist again: its commands are run in a terminal,
    // and a section reads the repository afresh, which an older checklist would contradict.
    if (resolveHash(window.location.hash).id === "setup") forgetSetup();
    loadRepositories();
    schedule("view");
  });
  window.addEventListener("keydown", (event) => {
    if (paletteKeys(event)) return;
    if (event.key === "Escape" && store.drawer && !document.querySelector(".dialog-backdrop, .palette-backdrop")) toggleDrawer(false);
  });
  configurePalette({ cycleTheme, syncCopies, showPlace });
  subscribe(schedule);
  onStatus((repo) => {
    if (repo === store.repo) emit("chrome");
  });
  schedule("view");
  startLive();
  loadRepositories();
}
