// Command palette (⌘K / Ctrl K): jump to a view, or copy any agentctl command the catalog
// knows about. It never runs a command; running stays in the terminal or a confirmed action.

import { copy, h } from "./dom.ts";
import { store } from "./store.ts";

type Item = { label: string; detail: string; kind: "view" | "command"; run: (button?: HTMLElement) => void };

const VIEWS: [string, string][] = [
  ["overview", "Overview"],
  ["pipeline", "Pipeline"],
  ["specs", "Specs"],
  ["blueprints", "Blueprints"],
  ["toolchains", "Toolchains"],
  ["skills", "Skills"],
  ["agents", "Harnesses & MCP"],
  ["workflows", "Workflows"],
  ["operate", "Operate"],
  ["worktrees", "Worktrees"],
];

const BASE_COMMANDS: [string, string][] = [
  ["./bin/agentctl doctor --json", "Check the machine"],
  ["./bin/agentctl spec toolchains", "Probe the pinned verification toolchains"],
  ["./bin/agentctl spec check --repo .", "Run the 10-stage check"],
  ["./bin/agentctl spec studio --repo .", "Open Spec Studio for side-by-side review"],
  ["./bin/agentctl skills plan", "Where each default skill is installed"],
  ["./bin/agentctl render --agent all", "Generate portable config"],
  ["./bin/agentctl backup --dry-run", "Preview a redacted backup"],
  ["./bin/agentctl sync", "Plan a sync (no writes)"],
  ["./bin/agentctl platform preflight --json", "Read-only platform preflight"],
  ["./bin/agentctl worktrees list", "Who made each worktree of this repository, and why"],
];

function items(): Item[] {
  const catalog = store.catalog;
  const list: Item[] = VIEWS.map(([id, label]) => ({ label, detail: "Go to view", kind: "view", run: () => { window.location.hash = `/${id}`; } }));
  const commands = new Map<string, string>(BASE_COMMANDS);
  for (const phase of catalog?.phases ?? []) commands.set(`./bin/${phase.command}`, `${phase.title}: ${phase.gate}`);
  for (const pack of catalog?.workflows ?? []) if (pack.command) commands.set(pack.command, `Workflow · ${pack.name}`);
  for (const blueprint of catalog?.blueprints ?? []) commands.set(`./bin/${blueprint.command}`, `Blueprint · ${blueprint.name}`);
  for (const [command, detail] of commands) list.push({ label: command, detail, kind: "command", run: (button) => void copy(command, button) });
  return list;
}

let open: HTMLElement | null = null;

export function openPalette(): void {
  if (open) return;
  const all = items();
  const input = h("input", { type: "search", placeholder: "Type a view or a command…", "aria-label": "Search views and commands", autocomplete: "off" }) as HTMLInputElement;
  const list = h("ul", { class: "palette-list", role: "listbox" });
  let selected = 0;
  let shown: Item[] = all;

  const draw = () => {
    const query = input.value.trim().toLowerCase();
    shown = all.filter((item) => !query || `${item.label} ${item.detail}`.toLowerCase().includes(query)).slice(0, 40);
    selected = Math.min(selected, Math.max(shown.length - 1, 0));
    list.replaceChildren(
      ...shown.map((item, index) =>
        h(
          "li",
          { role: "option", class: index === selected ? "selected" : "", "aria-selected": index === selected ? "true" : "false", onclick: (event: Event) => choose(index, event.currentTarget as HTMLElement) },
          h("span", { class: `palette-kind kind-${item.kind}` }, item.kind === "view" ? "View" : "Copy"),
          h("span", { class: item.kind === "command" ? "palette-label mono" : "palette-label" }, item.label),
          h("small", null, item.detail),
        ),
      ),
    );
  };

  const close = () => {
    open?.remove();
    open = null;
  };

  const choose = (index: number, element?: HTMLElement) => {
    const item = shown[index];
    if (!item) return;
    if (item.kind === "view") {
      item.run();
      close();
    } else {
      item.run(element?.querySelector("small") ?? undefined);
    }
  };

  input.addEventListener("input", () => { selected = 0; draw(); });
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") { selected = Math.min(selected + 1, shown.length - 1); draw(); event.preventDefault(); }
    if (event.key === "ArrowUp") { selected = Math.max(selected - 1, 0); draw(); event.preventDefault(); }
    if (event.key === "Enter") { choose(selected, list.children[selected] as HTMLElement); event.preventDefault(); }
    if (event.key === "Escape") close();
  });

  open = h("div", { class: "palette-backdrop", onclick: (event: Event) => { if (event.target === open) close(); } }, h("div", { class: "palette", role: "dialog", "aria-modal": "true", "aria-label": "Command palette" }, input, list, h("footer", null, "Enter to open or copy · Esc to close · commands are copied, never run")));
  document.body.appendChild(open);
  draw();
  input.focus();
}

export function paletteKeys(event: KeyboardEvent): void {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (open) {
      open.remove();
      open = null;
    } else {
      openPalette();
    }
  }
}
