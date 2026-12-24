// Command palette (⌘K / Ctrl K): go to any screen, do any action, or copy a command. A Do
// entry runs the same handler as its button, which asks before it writes; the palette itself
// never writes and never runs a command.

import { copy, h, rememberFocus } from "./dom.ts";
import { href, resolveHash } from "./routes.ts";
import { inRepo, peekStatus } from "./status.ts";
import { clearJobs, currentRepo, shownSpec, store, toggleDrawer } from "./store.ts";
import { askRunCheck } from "./views/home.ts";
import { askNewSpec } from "./views/new-spec.ts";
import { recoveryOffered } from "./views/backups.ts";
import { runOperation, type Operation } from "./views/operate.ts";
import { followAgain } from "./views/spec-common.ts";
import { checkToolsAgain, toolsProbing } from "./views/toolchains.ts";

type Kind = "go" | "do" | "copy";
type Item = { kind: Kind; label: string; detail: string; mono?: boolean; run: (flash?: HTMLElement) => void };

/**
 * What only the shell can do for the palette: the theme, the Activity drawer's copies, and
 * landing on a place an address does not name (true when it was already on this page).
 */
export type PaletteHooks = { cycleTheme(): void; syncCopies(): { prompt: string; claude: string; codex: string }; showPlace(address: string, id: string): boolean };

let hooks: PaletteHooks | undefined;

export function configurePalette(shell: PaletteHooks): void {
  hooks = shell;
}

const QUINT_KEY = "ci-agent-sync.console.quint";
const KIND_LABELS: Record<Kind, string> = { go: "Go to", do: "Do", copy: "Copy" };

const BASE_COMMANDS: [string, string][] = [
  ["./bin/agentctl doctor --json", "Check the machine"],
  ["./bin/agentctl spec toolchains", "Probe the pinned verification toolchains"],
  ["./bin/agentctl spec check --repo .", "Run the check"],
  ["./bin/agentctl spec studio --repo .", "Open this repository's specs in the console"],
  ["./bin/agentctl skills plan", "Where each default skill is installed"],
  ["./bin/agentctl render --agent all", "Generate portable config"],
  ["./bin/agentctl backup --dry-run", "Preview a redacted backup"],
  ["./bin/agentctl sync", "Plan a sync (no writes)"],
  ["./bin/agentctl platform preflight --json", "Read-only platform preflight"],
  ["./bin/agentctl worktrees list", "Who made each worktree of this repository, and why"],
];

function visit(address: string): () => void {
  return () => {
    window.location.hash = address.replace(/^#/u, "");
  };
}

/** As visit, for Try it and Replay: an address already open is drawn anew, as their links do. */
function revisit(address: string): () => void {
  return () => (window.location.hash === address ? followAgain(address) : visit(address)());
}

/** The prototype notes share Coverage's address: land on them, and keep an open prototype as it is. */
function notesItem(detail: string, address: string): Item {
  return { kind: "go", label: "Prototype notes", detail, run: () => { if (!hooks?.showPlace(address, "coverage-notes")) revisit(address)(); } };
}

function go(label: string, detail: string, address: string): Item {
  return { kind: "go", label, detail, run: visit(address) };
}

function act(label: string, detail: string, run: () => void): Item {
  return { kind: "do", label, detail, run };
}

function copyItem(label: string, detail: string, text: () => string, mono = false): Item {
  return { kind: "copy", label, detail, mono, run: (flash) => void copy(text(), flash) };
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The picked repository's specs, from its status, or from its specs payload before that. */
function specList(): { file: string; title: string; route: string }[] {
  const status = peekStatus(store.repo);
  if (status) return status.specs.map(({ file, title, route }) => ({ file, title, route }));
  return (store.specs.get(store.repo)?.specs ?? []).map((spec) => ({ file: spec.file, title: spec.title || spec.moduleName, route: href("spec", { spec: spec.file }) }));
}

function waitingCount(): number {
  return peekStatus(store.repo)?.counts.signoff.waiting ?? 0;
}

function reviewRoute(): string {
  const next = peekStatus(store.repo)?.next;
  return next?.id === "review" ? next.route : href("spec", { view: "review" });
}

function goItems(): Item[] {
  const catalog = store.catalog;
  const repo = currentRepo();
  const specs = specList();
  const address = resolveHash(window.location.hash);
  const current = (address.id === "spec" ? shownSpec(specs, address.params) : undefined) ?? specs[0];
  const scoped = (values: Record<string, string>) => href("spec", { spec: current?.file, ...values });
  const about = current ? current.title : repo?.name ?? "This repository";
  const list = [
    go("Home", repo?.name ?? "This repository", href("home")),
    go("Check details", "The last check, stage by stage", href("home", { details: "check" })),
    ...specs.map((spec) => go(`${spec.title} · ${spec.file}`, "Spec", spec.route)),
    go("Problems", about, scoped({ tab: "problems" })),
    go("Rules", about, scoped({ tab: "rules" })),
    go("Coverage", about, scoped({ tab: "coverage" })),
    notesItem(about, scoped({ tab: "coverage" })),
  ];
  if (current) list.push(go("Edit source", about, scoped({ view: "source" })), go("Side by side", about, scoped({ view: "split" })));
  const waiting = waitingCount();
  if (waiting) list.push(go(`Review ${plural(waiting, "change")}`, peekStatus(store.repo)?.read_only ? "Read each change" : "Read each change, then sign off", reviewRoute()));
  list.push(go("Change", "Worktree, pull request and checks", href("change")));
  if (recoveryOffered()) list.push(go("Backups", "Capture and restore harness configuration", href("backups")));
  const section = (label: string, name: string, detail = "Setup") => go(label, detail, href("setup", { section: name }));
  list.push(
    go("Setup", "Get this machine and the repository ready", href("setup")),
    section("Install the verification tools", "tools", catalog ? `Setup · Toolchains · ${catalog.toolchains.length}` : "Setup"),
    section("Connect your agents", "agents"),
    section("Add the CI check", "ci"),
    section(catalog ? `Skills · ${catalog.skills.first_party.length}` : "Skills", "skills"),
    section(catalog ? `Harnesses & MCP · ${plural(catalog.harnesses.length, "harness", "harnesses")} · ${plural(catalog.mcp_servers.length, "MCP server")}` : "Harnesses & MCP", "harnesses"),
    section(catalog ? `Workflows · ${plural(catalog.workflows.length, "pack")}` : "Workflows", "workflows"),
    section("Operate", "operate"),
    section("Worktrees", "worktrees"),
    go(catalog ? `New app · ${plural(catalog.blueprints.length, "blueprint")}` : "New app", "Start from a blueprint", href("new")),
    ...store.repos.filter((item) => item.self || item.specs || item.registry || item.id === store.repo).map((item) => go(`Repository · ${item.name}`, item.display, href("home", { repo: item.id }))),
    { kind: "go", label: "Portable config wizard", detail: "Setup", run: () => { window.location.href = "/setup"; } },
  );
  return list;
}

/** The Quint toggle on the Spec screen, or the saved choice when it is not on screen. */
function toggleQuint(spec: string | null): void {
  const label = Array.from(document.querySelectorAll("label")).find((item) => item.textContent?.trim() === "Show Quint");
  const box = label?.querySelector("input");
  if (box) {
    box.click();
    return;
  }
  localStorage.setItem(QUINT_KEY, localStorage.getItem(QUINT_KEY) === "1" ? "0" : "1");
  visit(href("spec", { spec: spec ?? undefined, tab: "rules" }))();
}

function doItems(): Item[] {
  const repo = store.repo;
  const status = peekStatus(repo);
  const specs = specList();
  const address = resolveHash(window.location.hash);
  const onSpec = address.id === "spec";
  const current = (onSpec ? shownSpec(specs, address.params) : undefined) ?? specs[0];
  const rule = onSpec ? address.params.get("rule") : null;
  const list: Item[] = [];
  if (!store.running.has(repo) && status?.check.state !== "running") list.push(act("Run check", "Asks first", () => askRunCheck(repo)));
  // A read-only repository takes no new spec, sign-off or skill link.
  if (!status?.read_only) list.push(act("New spec", "Asks first", () => void askNewSpec(repo)));
  if (waitingCount() && !status?.read_only) list.push(act("Sign off", "Asks first", visit(`${reviewRoute()}&do=signoff`)));
  if (current && rule) list.push(act("Edit rule", rule, visit(href("spec", { spec: current.file, tab: "rules", rule, do: "edit" }))));
  if (current) {
    list.push(
      act("Edit source", current.title, visit(href("spec", { spec: current.file, view: "source" }))),
      act("Try it", current.title, revisit(href("spec", { spec: current.file, tab: "rules", rule: rule ?? undefined, try: "1" }))),
    );
  }
  if (onSpec) {
    for (const problem of status?.problems ?? []) {
      if (problem.kind === "rule" && problem.seed && problem.spec === current?.file) list.push(act("Replay", problem.title, revisit(problem.route)));
    }
  }
  if (!status?.read_only) list.push(act("Link skills", "Asks first", visit(href("setup", { section: "agents", do: "link" }))));
  if (!toolsProbing()) {
    list.push(act("Check tools again", "Setup", () => {
      visit(href("setup", { section: "tools" }))();
      void checkToolsAgain(repo, true);
    }));
  }
  list.push(act("Create app", "Start from a blueprint", visit(href("new"))));
  const operation = (label: string, detail: string, kind: Operation) =>
    act(label, detail, () => {
      visit(href("setup", { section: "operate" }))();
      runOperation(kind);
    });
  list.push(
    operation("Generate portable config", "Asks first", "render"),
    operation("Create redacted backup", "Asks first", "backup"),
    operation("Preview backup", "Read-only", "backup-plan"),
    operation("Run doctor", "Read-only", "doctor"),
    operation("Run fleet smoke", "Read-only", "fleet"),
    operation("Run marketplace audit", "Read-only", "marketplace"),
    act("Open activity", "This session's jobs", () => toggleDrawer(true)),
  );
  if (store.jobs.some((job) => job.status !== "running")) list.push(act("Clear activity", "This session's finished jobs", () => clearJobs()));
  if (onSpec) list.push(act(localStorage.getItem(QUINT_KEY) === "1" ? "Hide Quint" : "Show Quint", "Rules", () => toggleQuint(current?.file ?? null)));
  list.push(act("Change theme", "System, light or dark", () => hooks?.cycleTheme()));
  return list;
}

function copyItems(): Item[] {
  const catalog = store.catalog;
  const repo = currentRepo() ?? { id: "self", display: "." };
  const next = peekStatus(store.repo)?.next;
  const list: Item[] = [];
  if (next?.command) {
    const command = inRepo(repo, next.command);
    list.push(copyItem("Next step in a terminal", command, () => command));
  }
  for (const [command, detail] of [["agentctl status", "Where this repository stands"], ["agentctl spec check", "Check this repository"], ["agentctl review", "Read each change before signing off"]]) {
    const line = inRepo(repo, command);
    list.push(copyItem(line, detail, () => line, true));
  }
  if (hooks) {
    const shell = hooks;
    list.push(
      copyItem("Copy sync prompt", "For an agent: bring code and specs back in line", () => shell.syncCopies().prompt),
      copyItem("Claude Code command", "Edits and the check only, no sign-off", () => shell.syncCopies().claude),
      copyItem("Codex command", "Edits and the check only, no sign-off", () => shell.syncCopies().codex),
    );
  }
  const commands = new Map<string, string>(BASE_COMMANDS);
  for (const phase of catalog?.phases ?? []) commands.set(`./bin/${phase.command}`, `${phase.title}: ${phase.gate}`);
  for (const pack of catalog?.workflows ?? []) if (pack.command) commands.set(pack.command, `Workflow · ${pack.name}`);
  for (const blueprint of catalog?.blueprints ?? []) commands.set(`./bin/${blueprint.command}`, `Blueprint · ${blueprint.name}`);
  for (const [command, detail] of commands) list.push(copyItem(command, detail, () => command, true));
  return list;
}

let open: { backdrop: HTMLElement; giveBack: () => void } | null = null;

/** Close the palette; the keyboard goes back to where it was, or to what replaced that. */
function close(): void {
  if (!open) return;
  const { backdrop, giveBack } = open;
  open = null;
  backdrop.remove();
  giveBack();
}

export function openPalette(): void {
  if (open) return;
  const all = [...goItems(), ...doItems(), ...copyItems()];
  const input = h("input", { type: "search", placeholder: "Go to, do or copy…", "aria-label": "Search", autocomplete: "off" }) as HTMLInputElement;
  const list = h("ul", { class: "palette-list", role: "listbox" });
  let selected = 0;
  let shown: Item[] = all;

  const draw = () => {
    const query = input.value.trim().toLowerCase();
    shown = all.filter((item) => !query || `${KIND_LABELS[item.kind]} ${item.label} ${item.detail}`.toLowerCase().includes(query));
    selected = Math.min(selected, Math.max(shown.length - 1, 0));
    list.replaceChildren(
      ...shown.map((item, index) =>
        h(
          "li",
          { role: "option", class: index === selected ? "selected" : "", "aria-selected": index === selected ? "true" : "false", onclick: (event: Event) => choose(index, event.currentTarget as HTMLElement) },
          h("span", { class: `palette-kind kind-${item.kind === "go" ? "view" : item.kind}` }, KIND_LABELS[item.kind]),
          h("span", { class: item.mono ? "palette-label mono" : "palette-label" }, item.label),
          h("small", null, item.detail),
        ),
      ),
    );
  };

  const choose = (index: number, element?: HTMLElement) => {
    const item = shown[index];
    if (!item) return;
    if (item.kind === "copy") {
      item.run(element?.querySelector("small") ?? undefined);
      return;
    }
    close();
    item.run();
  };

  const move = (step: number) => {
    selected = Math.max(0, Math.min(selected + step, shown.length - 1));
    draw();
    (list.children[selected] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" });
  };

  input.addEventListener("input", () => { selected = 0; draw(); });
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") { move(1); event.preventDefault(); }
    if (event.key === "ArrowUp") { move(-1); event.preventDefault(); }
    if (event.key === "Enter") { choose(selected, list.children[selected] as HTMLElement); event.preventDefault(); }
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
  });

  const backdrop = h("div", { class: "palette-backdrop", onclick: (event: Event) => { if (event.target === backdrop) close(); } }, h("div", { class: "palette", role: "dialog", "aria-modal": "true", "aria-label": "Command palette" }, input, list, h("footer", null, "Enter to go, do or copy · Esc to close · actions ask before they write")));
  open = { backdrop, giveBack: rememberFocus() };
  document.body.appendChild(backdrop);
  draw();
  input.focus();
}

/** The palette's keys; true when the key was its own. Esc closes the palette before a dialog. */
export function paletteKeys(event: KeyboardEvent): boolean {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (open) close();
    else openPalette();
    return true;
  }
  if (event.key === "Escape" && open) {
    event.stopImmediatePropagation();
    close();
    return true;
  }
  return false;
}
