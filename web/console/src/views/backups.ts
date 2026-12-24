// Backups: preview and create redacted snapshots of this machine's harness configuration, and
// restore Codex, Claude Code and OpenCode from one. Only a local console offers it.

import { act, recoveryRead } from "../api.ts";
import { confirmDialog, h, keepFocus, mount, pill, type Child, type Tone } from "../dom.ts";
import { inHub } from "../hub.ts";
import { track } from "../store.ts";
import { plural } from "./spec-common.ts";

/** What no snapshot holds, in the words the CLI and the docs use. */
const NOT_INCLUDED = "Not included: instructions (CLAUDE.md, AGENTS.md), prompts and commands, agents, skills and plugins, Claude Code's local-scope MCP servers, Codex project trust and rules files, sign-ins and history.";

/** A setting a restore adds; `risk` marks one that does more than set a value. */
type Addition = { key: string; value: string; risk?: "command" | "permission" | "network" | "path" };
type RestoreFile = { path: string; destination?: string; status: string; detail?: string; preserved?: number; omitted?: number; left?: string[]; kept?: string[]; not_added?: string[]; withheld?: string[]; withheld_reason?: string; added?: Addition[] };
/** A file of a backup plan or of a new snapshot; `from` is where a backup reads it. */
type Source = { path: string; from?: string; status: string; detail?: string; restorable?: boolean; omitted?: string[] };
type Snapshot = { path: string; created_at: string; files: number; partial: boolean };
/** `notes` are sentences about the restore as a whole. */
type Plan = { snapshot: string; base: string; partial: boolean; records: RestoreFile[]; notes?: string[] };
type Applied = Plan & { applied: number; previous?: string };

const RISKS: Readonly<Record<NonNullable<Addition["risk"]>, string>> = { command: "runs a command", permission: "permissions", network: "network", path: "path" };
/** A setting to read before a restore: it runs a command, changes permissions or sends traffic elsewhere. */
const flagged = (entry: Addition): boolean => entry.risk !== undefined && entry.risk !== "path";
const writes = (file: RestoreFile): boolean => file.status === "create" || file.status === "merge";
/** Whether a snapshot holds this file, or would: not one that is missing or could not be read. */
const captured = (file: Source): boolean => file.status === "copy" || file.status === "copied-redacted";

/** Whether this console offers Backups: not in Hub mode, nor when started with --allow-remote. */
export function recoveryOffered(): boolean {
  return !inHub() && !document.querySelector('meta[name="agent-atlas-recovery"]');
}

function tone(status: string): Tone {
  if (["error", "blocked", "redaction-error", "skipped"].includes(status)) return "warn";
  return status === "create" || status === "merge" ? "info" : "muted";
}

// A long run of white space or of characters that draw nothing is counted instead: drawn, it
// pushes what follows it out of view.
const PADDING = /[\s\u2800\ufffc\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Default_Ignorable_Code_Point}]{24,}/gu;
// What hides, reorders or breaks up text, or draws as blank space: controls (newlines and tabs
// too), format characters, line separators, the other default-ignorable characters (variation
// selectors, Hangul fillers), unassigned and private-use code points, spaces other than U+0020,
// the blank Braille pattern and the object replacement character. And the return symbol, so that
// on this screen it only ever marks a line break.
const HIDDEN = /(?! )[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Zs}\p{Default_Ignorable_Code_Point}\u2028\u2029\u23ce\u2800\ufffc]/gu;

const counted = (run: string): string => {
  const breaks = run.split("\n").length - 1;
  return ` [${[...run].length} blank or hidden characters${breaks ? `, ${breaks} of them line breaks` : ""}] `;
};
const escaped = (char: string): string => {
  // A line break is marked with the return symbol, which a value does not normally hold: the two
  // characters \n are common in printf and echo commands, and would read as part of the line.
  if (char === "\n") return "\u23ce";
  const code = char.codePointAt(0)!;
  return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, "0")}`;
};
/** Text of a snapshot or of this machine as it is read: nothing in it hides, reorders or pads away the rest. */
const visible = (text: string): string => text.replace(PADDING, counted).replace(HIDDEN, escaped);
const reason = (error: unknown): string => visible(error instanceof Error ? error.message : String(error));

const note = (text: string): HTMLElement => h("p", { class: "muted small" }, visible(text));
const listed = (label: string, keys: string[] | undefined): HTMLElement | null => (keys?.length ? note(`${label}: ${keys.join(", ")}`) : null);
/** What a restore leaves out because this machine's own block stays, so it does not apply here. */
const notInForce = (keys: string[] | undefined): HTMLElement | null =>
  keys?.length ? h("p", { class: "small" }, pill("Not in force here", "warn"), " ", visible(`Not added: ${keys.join(", ")}`)) : null;
const sentences = (notes: string[] | undefined): HTMLElement[] => (notes ?? []).map((text) => h("p", null, visible(text)));

/** Settings with their values in full; a flagged one stands out. The dialog caps the height of a
 * value, so there each one takes the keyboard, which scrolls it. */
function addedList(entries: { file?: string; entry: Addition }[], capped = false): HTMLElement {
  return h("ul", { class: "backup-added" }, entries.map(({ file, entry }) => h("li", { class: flagged(entry) ? "flagged" : undefined },
    entry.risk ? pill(RISKS[entry.risk], flagged(entry) ? "warn" : "muted") : null,
    file ? h("code", null, visible(file)) : null, h("code", null, visible(entry.key)), h("code", { class: "backup-value", tabindex: capped ? "0" : undefined }, visible(entry.value)))));
}

function fileRow(status: string, name: string, ...notes: Child[]): HTMLElement {
  return h("li", null, pill(status, tone(status)), h("div", null, h("code", null, visible(name)), ...notes));
}

/** What a restore does to each file: what it adds or not, keeps, withholds, leaves out or cannot write. */
function restoreList(files: RestoreFile[]): HTMLElement {
  return h("ul", { class: "op-list plan-files" }, files.map((file) => fileRow(file.status, file.destination ?? file.path,
    file.detail ? note(file.detail) : null,
    file.added?.length ? [note("Adds:"), addedList(file.added.map((entry) => ({ entry })))] : null,
    notInForce(file.not_added),
    listed("Kept, already set here", file.kept) ?? (file.preserved ? note(`${plural(file.preserved, "existing value")} kept`) : null),
    listed(file.withheld_reason ?? "Withheld", file.withheld),
    listed("Not restored, redacted in the snapshot", file.left) ?? (file.omitted ? note(`${plural(file.omitted, "redacted value")} left out`) : null))));
}

function sourceList(files: Source[]): HTMLElement {
  return h("ul", { class: "op-list plan-files" }, files.map((file) => fileRow(file.status, file.path,
    file.from ? note(`Read from ${file.from}`) : null,
    file.detail ? note(file.detail) : null,
    file.restorable === false && captured(file) ? note("Saved for reference: restore does not apply it.") : null,
    listed("Left out", file.omitted))));
}

/** The confirm dialog's words: how many files change, and every flagged setting in full. */
function confirmation(plan: Plan): HTMLElement {
  const changed = plan.records.filter(writes);
  const risky = changed.flatMap((file) => (file.added ?? []).filter(flagged).map((entry) => ({ file: file.destination ?? file.path, entry })));
  return h("div", null,
    h("p", null, `Adds the settings in the preview to ${plural(changed.length, "configuration file")}. Values already set here stay, and replaced files are kept in a private folder.`),
    plan.records.some((file) => file.not_added?.length) ? h("p", null, "Some settings, hooks or rules in the snapshot are not added, so they are not in force here. The preview lists them.") : null,
    plan.partial ? h("p", null, "This snapshot is partial: files that failed capture are not restored.") : null,
    risky.length ? [h("p", null, h("strong", null, `${plural(risky.length, "added setting")} can run commands, change permissions or send traffic elsewhere:`)), addedList(risky, true)] : null,
    h("p", null, "Review the restored configuration before launching a harness."));
}

export function backupsView(): HTMLElement {
  if (!recoveryOffered()) {
    return h("div", { class: "view" }, h("h1", null, "Backups"), h("p", null, inHub() ? "Open Atlas on the machine that owns the harness configurations." : "This console was started with --allow-remote, so it offers no backups or restore. Use a local Atlas console, or agentctl backup and agentctl restore."));
  }
  const project = h("input", { type: "text", id: "backup-project", placeholder: "/path/to/project", spellcheck: "false" });
  const snapshot = h("input", { type: "text", id: "restore-snapshot", placeholder: "/path/to/snapshot", spellcheck: "false" });
  // A result takes the keyboard when the button that asked for it can no longer be pressed.
  const saved = h("div", { class: "backup-saved", tabindex: "-1" }, "Loading snapshots…");
  const capture = h("div", { class: "backup-result", "aria-live": "polite", tabindex: "-1" });
  const restore = h("div", { class: "backup-result", "aria-live": "polite", tabindex: "-1" });
  let plan: Plan | undefined;
  let busy = false;

  function refreshButtons(): void {
    preview.disabled = busy;
    create.disabled = busy;
    previewRestore.disabled = busy || !snapshot.value.trim();
    apply.disabled = busy || !plan || !plan.records.some(writes) || plan.records.some((file) => file.status === "blocked");
    project.disabled = busy;
    snapshot.disabled = busy;
  }

  function invalidate(): void {
    plan = undefined;
    mount(restore);
    refreshButtons();
  }

  function snapshotRow(item: Snapshot): HTMLElement {
    const when = new Date(item.created_at).toLocaleString();
    const name = item.path.split(/[\\/]/u).pop()!;
    return h("li", null,
      h("div", null, h("strong", null, when),
        h("p", { class: "muted small" }, h("code", null, visible(name)), ` · ${plural(item.files, "file")} · `, pill(item.partial ? "Partial" : "Complete", item.partial ? "warn" : "ok"))),
      h("button", { class: "secondary-button", type: "button", "aria-label": `Select for restore: ${when}, ${visible(name)}`, "data-focus": `snapshot:${name}`, onclick: () => {
        if (busy) return;
        snapshot.value = item.path;
        invalidate();
        snapshot.focus();
      } }, "Select for restore"));
  }

  async function loadBackups(): Promise<void> {
    try {
      const { root, snapshots } = await recoveryRead<{ root: string; snapshots: Snapshot[] }>("backups");
      keepFocus(saved, () => mount(saved,
        h("p", { class: "muted small" }, "Saved in ", h("code", null, visible(root)), ". To restore a snapshot made elsewhere, copy its folder here first, or use agentctl restore."),
        snapshots.length ? h("ul", { class: "backup-snapshots" }, snapshots.map(snapshotRow)) : h("p", { class: "muted" }, "No snapshots yet.")));
    } catch (error) {
      mount(saved, h("p", { role: "alert" }, reason(error)));
    }
  }

  async function run(panel: HTMLElement, task: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    const from = document.activeElement as (HTMLElement & { disabled?: boolean }) | null;
    refreshButtons();
    mount(panel, h("p", { class: "muted" }, "Working…"));
    try { await task(); }
    catch (error) { mount(panel, h("p", { role: "alert" }, reason(error))); }
    finally {
      busy = false;
      refreshButtons();
      // Disabling the control that had the keyboard drops it to the page: give it back, or show the result.
      if (from && (document.activeElement === document.body || document.activeElement === from)) (from.disabled ? panel : from).focus({ preventScroll: true });
    }
  }

  const previewBackup = () => void run(capture, async () => {
    const { output, sources } = await recoveryRead<{ output?: string; sources: Source[] }>("backup-plan", { repo: project.value.trim() });
    const count = (status: string) => sources.filter((file) => file.status === status).length;
    const failed = count("error");
    mount(capture,
      h("p", null, `${plural(count("copy"), "file")} to capture · ${count("skip")} missing${failed ? ` · ${failed} could not be read` : ""}`),
      failed ? h("p", null, pill("Partial", "warn"), " A backup made now would not hold the files that could not be read.") : null,
      // The plan names a new folder for the snapshot; the folder around it is where it goes.
      output ? h("p", { class: "muted small" }, "A backup is saved in a new folder under ", h("code", null, visible(output.replace(/[\\/][^\\/]*$/u, ""))), ".") : null,
      sourceList(sources.filter((file) => file.status !== "skip")));
  });

  const previewSnapshot = () => {
    if (!snapshot.value.trim()) return;
    plan = undefined;
    void run(restore, async () => {
      plan = await recoveryRead<Plan>("restore-plan", { repo: project.value.trim(), snapshot: snapshot.value.trim() });
      const blocked = plan.records.some((file) => file.status === "blocked");
      mount(restore,
        plan.partial ? h("p", null, pill("Partial snapshot", "warn"), " Files that failed capture are unavailable.") : null,
        blocked ? h("p", { role: "alert" }, "A file is blocked, so nothing can be restored. See its row, then preview again.") : null,
        !blocked && plan.records.length && !plan.records.some(writes) ? h("p", null, "Restore has nothing to add.") : null,
        sentences(plan.notes),
        plan.records.length ? restoreList(plan.records) : h("p", { class: "muted" }, "This snapshot has no files to restore."));
    });
  };

  const preview = h("button", { class: "secondary-button", type: "button", onclick: previewBackup }, "Preview backup");

  const create = h("button", { class: "primary-button", type: "button", onclick: async () => {
    if (!(await confirmDialog("Create redacted backup", h("p", null, "Save a new private snapshot of the selected configuration scope."), "Create backup"))) return;
    void run(capture, async () => {
      const { status, message, data } = await track("Create redacted backup", () => act<{ status: string; message: string; data: { records: Source[] } }>("backup", { repo: project.value.trim() }));
      const noted = data.records.filter((file) => file.status === "redaction-error" || (captured(file) && (file.restorable === false || file.omitted?.length)));
      mount(capture, h("p", { role: "status" }, status === "partial" ? [pill("Partial", "warn"), " "] : null, visible(message)), noted.length ? sourceList(noted) : null);
      await loadBackups();
    });
  } }, "Create backup");

  // Submits its form, so Enter in the snapshot field previews too.
  const previewRestore = h("button", { class: "secondary-button", type: "submit" }, "Preview restore");

  const apply = h("button", { class: "primary-button", type: "button", onclick: async () => {
    const reviewed = plan;
    const paths = { repo: project.value.trim(), snapshot: snapshot.value.trim() };
    if (!reviewed || !(await confirmDialog("Restore configuration", confirmation(reviewed), "Restore configuration"))) return;
    plan = undefined;
    void run(restore, async () => {
      const { message, data } = await track("Restore configuration", () => act<{ status: string; message: string; data: Applied }>("restore", { ...paths, base: reviewed.base }),
        (result) => visible(result.data.previous ? `${result.message} Replaced originals are in ${result.data.previous}.` : result.message));
      mount(restore,
        h("p", { role: "status" }, visible(message)),
        data.previous ? h("p", null, "The files it replaced are in ", h("code", null, visible(data.previous)), ".") : null,
        note("Review the restored configuration before launching a harness, and sign in to each harness again."),
        sentences(data.notes),
        restoreList(data.records));
    });
  } }, "Restore configuration");

  const submitted = (action: () => void) => (event: Event) => {
    event.preventDefault();
    action();
  };
  snapshot.addEventListener("input", invalidate);
  project.addEventListener("input", () => { invalidate(); mount(capture); });
  refreshButtons();
  void loadBackups();

  return h("div", { class: "view backups" },
    h("header", { class: "view-head" }, h("div", null, h("h1", null, "Backups"),
      h("p", { class: "muted" }, "Back up harness configuration and restore Codex, Claude Code, and OpenCode on another account."))),
    h("section", { class: "panel" },
      // Enter previews the restore once a snapshot is named, else the backup.
      h("form", { onsubmit: submitted(() => (snapshot.value.trim() ? previewSnapshot() : previewBackup())) },
        h("label", { for: "backup-project" }, "Project folder (optional)"), project),
      h("p", { class: "muted small" }, "Leave blank for user configuration. Give a project folder, as a full path or one that starts with ~/, to include its configuration or to map project files during restore.")),
    h("section", { class: "panel" }, h("header", { class: "panel-head" }, h("h2", null, "Create a snapshot")),
      h("p", { class: "muted" }, "Snapshots contain redacted configuration and credential references. Sign in to each harness separately."),
      note(NOT_INCLUDED),
      h("div", { class: "row wrap" }, preview, create), capture),
    h("section", { class: "panel" }, h("header", { class: "panel-head" }, h("h2", null, "Saved snapshots")), saved),
    h("section", { class: "panel" }, h("header", { class: "panel-head" }, h("h2", null, "Restore configuration")),
      h("form", { onsubmit: submitted(previewSnapshot) },
        h("label", { for: "restore-snapshot" }, "Snapshot folder"), snapshot,
        h("div", { class: "row wrap" }, previewRestore, apply)),
      restore));
}
