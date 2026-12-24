#!/usr/bin/env node

import { skillsCommand } from "./skills.ts";
import { mcpCommand } from "./mcp-sync.ts";
import { newCommand } from "./blueprints.ts";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { companionCommand } from "./companion.ts";
import { ROOT, commandPath, legacyScript, outputResult, redactText, runCommand, runInteractive, writeText } from "./core.ts";
import { configKind, redactConfigText } from "./redact-config.ts";
import { conformanceCommand, harnessSmokeCommand } from "./diagnostics.ts";
import { APP_VERSION, startAtlas } from "./atlas-web.ts";
import { UNSEEN, printable, renderArtifacts } from "./operations.ts";
import { NOT_INCLUDED, applyRestore, backupPlan, createBackup, listBackups, restorePlan } from "./backups.ts";
import { doctor } from "./doctor.ts";
import { kvmCommand } from "./kvm.ts";
import { profileCommand } from "./profile.ts";
import { platformCommand } from "./platform.ts";
import { decoderLoadProblem, validateStore } from "./validate.ts";
import { contrastCommand } from "./contrast.ts";
import { docsCommand } from "./docs-check.ts";

import { changeCommand } from "./change.ts";

const USAGE = `CI Agent Sync — portable Companion Intelligence control plane

Usage:
  agentctl change [--repo DIR] [--github] [--json] worktree, pull request and checks
  agentctl status [--repo DIR] [--json]           where the repository stands, and the next step
  agentctl setup [--repo DIR] [--json]            the setup checklist (read-only)
  agentctl review [--repo DIR] [--only IDS] [--json]
  agentctl accept [--repo DIR] [--only IDS] [--apply] [--unproved UNIT=REASON] [--json]
  agentctl open [--bind ADDRESS] [--port PORT]    the console in a browser
  agentctl atlas [--open] [--bind ADDRESS] [--port PORT]
  agentctl doctor [--json] [--strict] [--1password]
  agentctl validate [--json]
  agentctl contrast check [--json]
  agentctl docs check [--json]
  agentctl profile list|show NAME [--json]
  agentctl companion status|hub|memory|tui [options]
  agentctl kvm status|targets|mcp <target> [options]
  agentctl conformance [--json] [--timeout SECONDS]
  agentctl harness-smoke [--json] [--live-local] [--agent NAME] [--timeout SECONDS]
  agentctl platform preflight|evidence [--json] [--strict] [--output PATH] [--force]
  agentctl backup [--dry-run] [--output PATH] [--repo DIR] [--json]
  agentctl backup list [--json]
  agentctl restore SNAPSHOT [--repo DIR] [--apply] [--expect PLAN_HASH] [--json]
  agentctl redact < TEXT
  agentctl redact-config INPUT OUTPUT
  agentctl render [--agent NAME] [--machine NAME] [--output PATH] [--force]
  agentctl new <blueprint> <dir> [--name NAME] [--apply]   (agentctl new list)
  agentctl skills plan | status [--repo DIR] [--json] | apply [--confirm] [--harness NAME] | link --repo DIR [--agents A,B] [--guardrails] [--apply]
  agentctl skills upgrade --repo DIR [--apply] [--json] [--diff [PATH]]
  agentctl mcp status [--repo DIR] [--json] | mcp apply [--apply] [--prune] [--json]
  agentctl ci init --repo DIR [--triggers manual|pr] [--branch NAME] [--apply] [--json] [--diff]
  agentctl spec toolchains|validate|list|check [--frozen]|init|block|schema [options]
  agentctl spec stories|gen|traces|index|model|always|sometimes|proof|verify|review|accept [options]
  agentctl worktrees list [--repo DIR] [--json]   (who made each worktree, and why)
  agentctl worktrees add PATH --branch NAME [--base REF] --agent NAME --why TEXT [--repo DIR] [--json]
  agentctl worktrees record PATH --agent NAME --why TEXT [--base REF] [--repo DIR] [--json]
  agentctl worktrees forget PATH [--repo DIR] [--json]
  agentctl worktrees prune [--repo DIR] [--json]
  agentctl --version
  agentctl <compatibility command> [...]

The TypeScript control plane owns the wizard, doctor, validation, profile,
backup, render, and Companion Hub/Memory bridge. Specialized legacy commands
remain available through an explicit compatibility boundary while they are
being ported; credentials are never printed or committed.
`;

/** The usage, or only the forms of one command where it lists them. */
function usage(command?: string): void {
  const forms = command ? USAGE.split("\n").filter((line) => line.startsWith(`  agentctl ${command} `)) : [];
  console.log(forms.length ? `Usage:\n${forms.join("\n")}` : USAGE);
}

// Help only prints. It is answered before any command runs, since several of them ignore an option
// they do not know and would go on to write. A command with help of its own is run with that alone,
// behind the subcommand it needs; the rest print their forms from the usage.
const OWN_HELP = new Map<string, string[]>([
  ...["atlas", "open", "change", "kvm", "conformance", "harness-smoke", "spec", "worktrees", "readiness", "report", "export-report", "hub", "memory",
    "sync", "install", "bootstrap", "inventory", "credentials", "audit", "fallbacks", "vscode", "repos"].map((name): [string, string[]] => [name, []]),
  ["ledger", ["list"]], ["fleet", ["smoke"]], ["marketplace", ["audit"]], ["deploy", ["doctor"]], ["repair", ["openclaw"]],
]);
const ALIASES: Record<string, string> = { create: "new", health: "doctor", profiles: "profile", tui: "companion" };

/** --help or -h on the line. What follows -- belongs to the program that `with` runs. */
function helpAsked(args: string[]): boolean {
  const end = args.indexOf("--");
  return args.slice(0, end < 0 ? args.length : end).some((arg) => arg === "--help" || arg === "-h");
}

function parseRender(args: string[]): number {
  try {
    // Render deletes and writes files, so a mistyped option stops it instead of being ignored.
    const { positional, flags, values } = recoveryArgs(args, ["--force"], ["--agent", "--machine", "--output"]);
    if (positional.length) throw new Error(`Unknown argument: ${positional[0]}`);
    const result = renderArtifacts({ agent: values.get("--agent"), machine: values.get("--machine"), output: values.get("--output"), force: flags.has("--force") });
    console.log(`Generated ${result.outputs.length} portable artifacts under ${result.output}`);
    return 0;
  } catch (error) {
    console.error(printable(String(error)));
    return 2;
  }
}

// Backup, restore and render write files, so a mistyped option stops them instead of being ignored.
function recoveryArgs(args: string[], switches: string[], options: string[]) {
  const positional: string[] = [];
  const flags = new Set<string>();
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("-")) {
      positional.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    const key = equals < 0 ? arg : arg.slice(0, equals);
    if (switches.includes(key)) {
      if (equals >= 0) throw new Error(`${key} takes no value.`);
      flags.add(key);
    } else if (options.includes(key)) {
      const value = equals < 0 ? args[++index] : arg.slice(equals + 1);
      if (!value || (equals < 0 && value.startsWith("--"))) throw new Error(`${key} needs a value.`);
      values.set(key, value);
    } else throw new Error(`Unknown option: ${key}`);
  }
  return { positional, flags, values };
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
// --json writes what printable() escapes as \uXXXX, which parses back to the same values. A line
// break left in it is JSON's own: one inside a value is already written as \n.
const printableJson = (value: unknown): string =>
  JSON.stringify(value, null, 2).replace(UNSEEN, (char) =>
    char === "\n" ? char : char.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));
const some = (names: string[]): string => `${names.slice(0, 12).join(", ")}${names.length > 12 ? ` and ${names.length - 12} more` : ""}`;

function parseBackup(args: string[]): number {
  try {
    const { positional, flags, values } = recoveryArgs(args, ["--json", "--dry-run"], ["--output", "--repo"]);
    const json = flags.has("--json");
    if (positional[0] === "list" && positional.length === 1 && !values.size && !flags.has("--dry-run")) {
      const result = listBackups();
      if (json) console.log(printableJson(result));
      else if (!result.snapshots.length) console.log(printable(`No backups in ${result.root}`));
      else for (const snapshot of result.snapshots) console.log(printable(`${snapshot.partial ? "partial" : "complete"}  ${snapshot.files} files  ${snapshot.path}`));
      return 0;
    }
    if (positional.length) throw new Error("Use agentctl backup --help for backup options.");
    const options = { output: values.get("--output"), repo: values.get("--repo") };
    if (flags.has("--dry-run")) {
      const plan = backupPlan(options);
      if (json) console.log(printableJson(plan));
      else {
        console.log(printable(`Backup plan: ${plan.output}`));
        for (const item of plan.sources) {
          const reference = item.status === "copy" && !item.restorable ? " (reference only)" : "";
          const from = item.status === "skip" ? "" : ` from ${item.from}`;
          console.log(printable(`  ${item.status}: ${item.path}${reference}${item.detail ? ` (${item.detail})` : ""}${from}`));
        }
        console.log(NOT_INCLUDED);
      }
      return plan.sources.some((item) => item.status === "error") ? 1 : 0;
    }
    const result = createBackup({ ...options, report: true });
    if (json) console.log(printableJson(result));
    else {
      const captured = result.records.filter((item) => item.status === "copied-redacted");
      const reference = captured.filter((item) => !item.restorable).length;
      console.log(printable(`${result.partial ? "Created partial" : "Created"} redacted agent backup: ${result.output}`));
      console.log(`Captured ${captured.length} ${captured.length === 1 ? "file" : "files"}${reference ? `, ${reference} of them for reference only` : ""}.`);
      for (const item of result.records) {
        if (item.status === "redaction-error") console.log(printable(`  ${item.path}: ${item.detail}`));
        if (item.omitted) console.log(printable(`  ${item.path}: redacted ${some(item.omitted)}`));
      }
      if (result.not_captured) console.log(printable(`Not copied, so copy these by hand: ${some(result.not_captured)}`));
      console.log(NOT_INCLUDED);
    }
    return result.partial ? 1 : 0;
  } catch (error) {
    console.error(printable(message(error)));
    return 1;
  }
}

const RISKS = { command: "runs a command", permission: "changes permissions", network: "network address", path: "path not on this machine" };

function printRestore(result: ReturnType<typeof restorePlan>, applied: boolean): void {
  console.log(printable(`${applied ? "Restore result" : "Restore preview"}: ${result.snapshot}${result.partial ? " (partial snapshot)" : ""}`));
  for (const note of result.notes ?? []) console.log(printable(note));
  for (const item of result.records) {
    const notes = [item.detail, item.preserved ? `${item.preserved} existing values kept` : "", item.omitted ? `${item.omitted} redacted values omitted` : ""].filter(Boolean);
    console.log(printable(`  ${item.status}: ${item.destination ?? item.path}${notes.length ? ` (${notes.join(" ")})` : ""}`));
    for (const added of item.added ?? []) console.log(printable(`    adds ${added.key} = ${added.value}${added.risk ? `  [${RISKS[added.risk]}]` : ""}`));
    if (item.kept) console.log(printable(`    kept yours: ${item.kept.join(", ")}`));
    for (const line of item.not_added ?? []) console.log(printable(`    not in force here, because yours is left as it is: ${line}`));
    if (item.withheld) console.log(printable(`    ${item.withheld_reason}: ${item.withheld.join(", ")}`));
    if (item.left) console.log(printable(`    not restored, because redacted: ${item.left.join(", ")}`));
  }
  if (result.records.some((item) => item.withheld || item.not_added)) console.log(printable(`To take any of these, copy it by hand from the files in ${result.snapshot}.`));
}

function parseRestore(args: string[]): number {
  const help = "usage: agentctl restore SNAPSHOT [--repo DIR] [--apply] [--expect PLAN_HASH] [--json]";
  let parsed: ReturnType<typeof recoveryArgs>;
  try {
    parsed = recoveryArgs(args, ["--apply", "--json"], ["--repo", "--expect"]);
  } catch (error) {
    console.error(`${printable(message(error))}\n${help}`);
    return 2;
  }
  const expect = parsed.values.get("--expect");
  if (parsed.positional.length !== 1 || (expect !== undefined && !/^[0-9a-f]{64}$/.test(expect))) {
    console.error(expect === undefined ? help : `--expect takes the 64-character plan hash that a preview prints.\n${help}`);
    return 2;
  }
  const [snapshot] = parsed.positional;
  const repo = parsed.values.get("--repo");
  try {
    const apply = parsed.flags.has("--apply");
    const result = apply ? applyRestore(snapshot, { repo, base: expect }) : restorePlan(snapshot, repo);
    if (!apply && expect !== undefined && expect !== result.base) throw new Error("The snapshot or a destination changed after preview. Preview the restore again.");
    if (parsed.flags.has("--json")) console.log(printableJson(result));
    else {
      printRestore(result, apply);
      if (!apply) console.log(`Plan hash: ${result.base}\nTo restore, rerun with --apply --expect ${result.base}`);
      else if ("previous" in result) console.log(printable(`The replaced files are kept, unredacted, in ${result.previous}`));
    }
    return result.records.some((item) => item.status === "blocked") ? 1 : 0;
  } catch (error) {
    console.error(printable(message(error)));
    return 1;
  }
}

// `agentctl audit` pipes native tool output through this, and snapshots use redact-config,
// so both share the redaction that backups use.
function redactStream(): number {
  process.stdout.write(redactText(readFileSync(0, "utf8")));
  return 0;
}

function redactConfigFile(args: string[]): number {
  const [input, output] = args;
  if (!input || !output) { console.error("usage: agentctl redact-config INPUT OUTPUT"); return 2; }
  try {
    writeText(resolve(output), redactConfigText(readFileSync(input, "utf8"), configKind(input)));
    return 0;
  } catch (error) {
    console.error(printable(`${input}: ${error instanceof Error ? error.message : "could not be redacted"}`));
    return 1;
  }
}

// Legacy commands read the keyboard, run for minutes and take relative paths, so they get
// the caller's terminal and folder, with no time limit.
function runStore(args: string[]): number {
  return runInteractive(join(ROOT, "bin", "agent-store-legacy"), args, process.cwd());
}

function legacy(script: string, args: string[], cwd?: string): number {
  return outputResult(legacyScript(script, args, undefined, cwd));
}

// A person at this keyboard can answer what a secret store's command line asks. Anything
// else that runs a doctor (the console, a backup) gets probes with no terminal at all.
// 1Password is asked only with --1password, since asking can bring up its unlock prompt.
async function runDoctor(args: string[]): Promise<number> {
  return (await doctor({ json: args.includes("--json"), strict: args.includes("--strict"), terminal: process.stdin.isTTY === true, onePassword: args.includes("--1password") })).exitCode;
}

async function storeCommand(args: string[]): Promise<number> {
  const target = args[0];
  if (!target || target === "help" || target === "--help" || target === "-h") { usage(); return target ? 0 : 2; }
  // The store script answers help for its own commands. Those run here are answered here, where no
  // shell is needed.
  if (helpAsked(args)) {
    if (!["render", "backup", "doctor"].includes(target)) return runStore([target, "--help"]);
    usage(target);
    return 0;
  }
  if (target === "render") return parseRender(args.slice(1));
  if (target === "backup") return parseBackup(args.slice(1));
  if (target === "doctor") return runDoctor(args);
  return runStore(args);
}

async function agentctlCommand(args: string[]): Promise<number> {
  const target = args.shift();
  if (!target || target === "help" || target === "--help" || target === "-h") { usage(); return 0; }
  // openclaw and the Hub and Memory bridges hand their arguments on, and those programs answer help.
  const passedOn = target === "openclaw" || (target === "companion" && (args[0] === "hub" || args[0] === "memory"));
  if (helpAsked(args) && !passedOn) {
    const own = OWN_HELP.get(target);
    if (!own) { usage(ALIASES[target] ?? target); return 0; }
    args = [...own, "--help"];
  }
  switch (target) {
    case "--version": console.log(APP_VERSION); return 0;
    case "atlas": return startAtlas(args);
    case "open": return startAtlas(["--open", ...args]);
    case "doctor": return runDoctor(args);
    case "validate": return (await validateStore({ json: args.includes("--json") })).exitCode;
    case "contrast": return contrastCommand(args);
    case "docs": return docsCommand(args);
    case "profile":
    case "profiles": return profileCommand(args);
    case "skills": return skillsCommand(args);
    case "mcp": return mcpCommand(args);
    case "ci": return (await import("./ci-init.ts")).ciCommand(args);
    case "new":
    case "create": return newCommand(args);
    case "companion": return companionCommand(args);
    case "kvm": return kvmCommand(args);
    case "tui": return companionCommand(["tui", ...args]);
    case "change": return changeCommand(args);
    case "backup": return parseBackup(args);
    case "restore": return parseRestore(args);
    case "render": return parseRender(args);
    case "redact": return redactStream();
    case "redact-config": return redactConfigFile(args);
    // Loaded on demand. The spec and status commands load Effect through the registry
    // decoder, as `validate` and `check` do; the other commands never load it.
    case "spec":
    case "review":
    case "accept": {
      let verification: typeof import("./verification.ts");
      try {
        verification = await import("./verification.ts");
      } catch (error) {
        console.error(printable(decoderLoadProblem(error)));
        return 1;
      }
      if (target === "spec") return verification.specCommand(args);
      // `agentctl review` and `agentctl accept` are `spec review` and `spec accept`, run only on
      // files that are in the repository.
      return (await import("./short-verbs.ts")).shortSpecCommand(target as "review" | "accept", args);
    }
    case "status":
    case "setup": {
      let repoStatus: typeof import("./repo-status.ts");
      try {
        repoStatus = await import("./repo-status.ts");
      } catch (error) {
        console.error(printable(decoderLoadProblem(error)));
        return 1;
      }
      return target === "status" ? repoStatus.statusCommand(args) : repoStatus.setupCommand(args);
    }
    case "worktrees": return (await import("./worktrees.ts")).worktreesCommand(args);
    case "inventory": return runStore(["inventory", ...args]);
    case "credentials":
    case "audit":
    case "fallbacks":
    case "sync":
    case "vscode":
    case "repos":
      return runStore([target, ...args]);
    case "health": return runDoctor(args);
    case "test": {
      const result = runCommand("npm", ["test", "--", ...args], { cwd: ROOT, timeoutMs: 120_000 });
      return outputResult(result);
    }
    case "conformance": return await conformanceCommand(args);
    case "harness-smoke": return await harnessSmokeCommand(args);
    case "platform": return await platformCommand(args);
    case "readiness": return legacy("readiness.rb", args);
    case "report":
    // Its --output is relative to the folder the command is typed in.
    case "export-report": return legacy("export-report.rb", args, process.cwd());
    case "ledger": return legacy("action-ledger.rb", args);
    case "hub": return legacy("hub-control-room.rb", args);
    case "memory": return args[0] === "smoke" ? legacy("memory-control-room.rb", args.slice(1)) : legacy("memory-control-room.rb", args);
    case "fleet": return args[0] === "smoke" ? legacy("hub-fleet-smoke.rb", args.slice(1)) : 2;
    case "marketplace": return args[0] === "audit" ? legacy("marketplace-audit.rb", args.slice(1)) : 2;
    case "deploy": return args[0] === "doctor" ? legacy("deploy-doctor.rb", args.slice(1)) : 2;
    case "repair": return args[0] === "openclaw" ? legacy("repair-openclaw.rb", args.slice(1)) : 2;
    case "install":
    case "bootstrap": return runInteractive("zsh", [join(ROOT, "scripts", "bootstrap-machine.zsh"), ...args]);
    case "openclaw": return runInteractive(join(ROOT, "bin", "openclaw-runtime"), args, process.cwd());
    case "check": {
      const validation = await validateStore({ json: false });
      const required = ["web/index.html", "web/styles.css", "web/app.js", "web/console/index.html", "web/console/console.css", "web/console/console.js", "web/assets/ci-common/tokens.css"];
      const missing = required.filter((file) => !commandPath(join(ROOT, file)));
      if (missing.length) { console.error(`Missing assets: ${missing.join(", ")}`); return 1; }
      return validation.exitCode;
    }
    default:
      console.error(printable(`Unknown agentctl command: ${target}`));
      usage();
      return 2;
  }
}

const argv = process.argv.slice(2);
const mode = argv.shift() || "agentctl";
// An error no command caught can name a file too, so it is written out the same way.
process.exitCode = await (mode === "store" ? storeCommand(argv) : agentctlCommand(mode === "agentctl" ? argv : [mode, ...argv])).catch((error: unknown) => {
  console.error(printable(message(error)));
  return 1;
});
