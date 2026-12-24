// Setup's Operate: the two confirmed local writes (portable config, redacted backup) and the
// read-only checks of this machine and the fleet. The palette runs the same operations.

import { commandLine, confirmDialog, h, pill, statusTone, toast } from "../dom.ts";
import { api, type CheckResult } from "../api.ts";
import { forgetSetup, forgetStatus } from "../status.ts";
import { emit, store, track } from "../store.ts";
import type { SectionParts } from "./setup.ts";
import { plural } from "./spec-common.ts";

/** What a card shows: a check's outcome, or the answer of a local write. */
type Outcome = Partial<CheckResult> & { status: string };
const results = new Map<string, Outcome>();
const busy = new Set<string>();

const WRITES = {
  render: {
    title: "Generate portable config",
    body: "Renders every harness's portable artifacts under local/rendered/ (the state folder in an installed build). Native app state is not touched.",
    confirm: "Writes portable artifacts under local/rendered/ in this store, or under the state folder in an installed build. No harness configuration or credential is changed.",
  },
  backup: {
    title: "Create redacted backup",
    body: "Snapshots the agent configs found on this machine in the user state directory, with credential values redacted.",
    confirm: "Copies the agent configs on this machine into the user state directory, redacting credential values. Databases are skipped. Not included: instructions (CLAUDE.md, AGENTS.md), prompts and commands, agents, skills and plugins, Claude Code's local-scope MCP servers, Codex project trust and rules files, sign-ins and history.",
  },
} as const;

const CHECKS = {
  "backup-plan": { title: "Preview backup", body: "Lists the files a backup would include, and skips missing ones.", command: "./bin/agentctl backup --dry-run" },
  doctor: { title: "Doctor", body: "Commands, configs, endpoints and the credential backend on this machine.", command: "./bin/agentctl doctor --json" },
  fleet: { title: "Fleet smoke", body: "Tailscale and Hub liveness for the named targets.", command: "./bin/agentctl fleet smoke --json" },
  marketplace: { title: "Marketplace audit", body: "Release tags, Hub and Memory wiring, and image pins.", command: "./bin/agentctl marketplace audit --strict" },
} as const;

type Write = keyof typeof WRITES;
type Check = keyof typeof CHECKS;
export type Operation = Write | Check;

function isWrite(kind: Operation): kind is Write {
  return kind in WRITES;
}

async function write(kind: Write): Promise<void> {
  const { title, confirm } = WRITES[kind];
  if (!(await confirmDialog(title, h("p", null, confirm), title))) return;
  const repo = store.repo;
  try {
    const value = await track(title, () => (kind === "render" ? api.render() : api.backup()));
    results.set(kind, value);
    toast(value.message ?? "Done", value.status === "partial" ? "warn" : "ok");
  } catch (error) {
    results.set(kind, { kind, status: "error", message: error instanceof Error ? error.message : String(error) });
  }
  forgetSetup();
  forgetStatus(repo);
  emit();
}

async function check(kind: Check): Promise<void> {
  if (busy.has(kind)) return;
  const { title } = CHECKS[kind];
  busy.add(kind);
  emit();
  try {
    results.set(kind, await track(title, () => api.check(kind).then(graded), (value) => value.message || summarize(value.data) || value.status));
  } catch (error) {
    results.set(kind, { kind, status: "error", message: error instanceof Error ? error.message : String(error) });
  } finally {
    busy.delete(kind);
    emit();
  }
}

/** Run an operation as its button does: a write asks first. */
export function runOperation(kind: Operation): void {
  void (isWrite(kind) ? write(kind) : check(kind));
}

type PlanFile = { path: string; from?: string; status: string; detail?: string };

/** The files of a backup plan, each with what a backup would do with it (`copy`, `skip` or `error`). */
function planFiles(data: unknown): PlanFile[] {
  const sources = (data as { sources?: unknown } | null | undefined)?.sources;
  if (!Array.isArray(sources)) return [];
  return sources.filter((source): source is PlanFile => typeof source?.path === "string" && typeof source?.status === "string");
}

function summarize(data: unknown): string {
  if (!data || typeof data !== "object") return "";
  const files = planFiles(data);
  if (files.length) {
    const copied = files.filter((file) => file.status === "copy").length;
    const failed = files.filter((file) => file.status === "error").length;
    return `${plural(files.length, "file")} in the plan: ${copied} to copy, ${files.length - copied - failed} skipped${failed ? `, ${failed} could not be read` : ""}`;
  }
  const record = data as Record<string, unknown>;
  const summary = record.summary as Record<string, number> | undefined;
  if (summary) return Object.entries(summary).map(([key, value]) => `${value} ${key}`).join(" · ");
  const checks = record.checks as unknown[] | undefined;
  if (Array.isArray(checks)) return `${checks.length} checks`;
  const records = record.records as unknown[] | undefined;
  if (Array.isArray(records)) return `${records.length} files in the plan`;
  return "";
}

function planList(files: PlanFile[]): HTMLElement | null {
  if (!files.length) return null;
  return h("ul", { class: "op-list plan-files" }, files.map((file) => h("li", null,
    pill(file.status, file.status === "copy" ? "info" : file.status === "error" ? "warn" : "muted"),
    h("code", null, file.path),
    file.from && file.status !== "skip" ? h("span", { class: "muted small" }, "from ", h("code", null, file.from)) : null,
    file.detail ? h("span", { class: "muted small" }, file.detail) : null)));
}

/** A backup plan with files it could not read is a warning, though the check itself ran. */
function graded(value: CheckResult): CheckResult {
  return planFiles(value.data).some((file) => file.status === "error") ? { ...value, status: "warn" } : value;
}

function checkCard(kind: Check): HTMLElement {
  const { title, body, command } = CHECKS[kind];
  const result = results.get(kind);
  return h(
    "article",
    { class: "op-card" },
    h("header", null, h("h3", null, title), result ? pill(result.status, statusTone(result.status)) : pill("read-only", "muted")),
    h("p", { class: "small" }, body),
    result ? h("p", { class: "small mono" }, result.message || summarize(result.data) || `exit ${result.exit_code ?? 0}`) : null,
    planList(planFiles(result?.data)),
    h("footer", null, h("button", { class: "secondary-button", type: "button", "data-focus": `run:${kind}`, disabled: busy.has(kind), onclick: () => void check(kind) }, busy.has(kind) ? "Running…" : "Run"), commandLine(command)),
  );
}

function writeCard(kind: Write): HTMLElement {
  const { title, body } = WRITES[kind];
  const result = results.get(kind);
  return h(
    "article",
    { class: "op-card" },
    h("header", null, h("h3", null, title), result ? pill(result.status, statusTone(result.status)) : pill("local write", "warn")),
    h("p", { class: "small" }, body),
    result?.message ? h("p", { class: "small mono" }, result.message) : null,
    h("footer", null, h("button", { class: "primary-button", type: "button", "data-focus": `run:${kind}`, onclick: () => void write(kind) }, title)),
  );
}

export function operateSection(): SectionParts {
  return {
    title: "Operate",
    lede: "Read-only checks report evidence. Portable artifacts and snapshots are written to their displayed locations after confirmation.",
    body: [
      h("div", { class: "op-grid" }, writeCard("render"), writeCard("backup"), checkCard("backup-plan"), checkCard("doctor"), checkCard("fleet"), checkCard("marketplace")),
      h("div", { class: "quiet-note" }, h("strong", null, "Not here on purpose. "), "Sync, credential import, fleet changes and deploys stay in the terminal, where each one shows its plan and asks before it writes.", commandLine("./bin/agentctl sync")),
    ],
  };
}
