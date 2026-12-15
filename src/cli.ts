#!/usr/bin/env node

import { skillsCommand } from "./skills.ts";
import { mcpCommand } from "./mcp-sync.ts";
import { newCommand } from "./blueprints.ts";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { companionCommand } from "./companion.ts";
import { ROOT, commandPath, legacyScript, outputResult, parseArgs, redactText, runCommand, runInteractive, writeText } from "./core.ts";
import { configKind, redactConfigText } from "./redact-config.ts";
import { conformanceCommand, harnessSmokeCommand } from "./diagnostics.ts";
import { startAtlas } from "./atlas-web.ts";
import { createBackup, renderArtifacts } from "./operations.ts";
import { doctor } from "./doctor.ts";
import { kvmCommand } from "./kvm.ts";
import { profileCommand } from "./profile.ts";
import { platformCommand } from "./platform.ts";
import { decoderLoadProblem, validateStore } from "./validate.ts";
import { contrastCommand } from "./contrast.ts";
import { docsCommand } from "./docs-check.ts";

import { changeCommand } from "./change.ts";

function usage(): void {
  console.log(`CI Agent Sync — portable Companion Intelligence control plane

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
  agentctl platform preflight|evidence [--json] [--strict] [--output PATH]
  agentctl backup [--dry-run] [--output PATH]
  agentctl redact < TEXT | redact-config INPUT OUTPUT
  agentctl render [--agent NAME] [--machine NAME] [--output PATH] [--force]
  agentctl new <blueprint> <dir> [--name NAME] [--apply]   (agentctl new list)
  agentctl skills plan | status [--repo DIR] [--json] | apply [--confirm] [--harness NAME] | link --repo DIR [--agents A,B] [--guardrails] [--apply]
  agentctl skills upgrade --repo DIR [--apply] [--json] [--diff [PATH]]
  agentctl mcp status [--json] | mcp apply [--apply] [--prune] [--json]
  agentctl ci init --repo DIR [--triggers manual|pr] [--branch NAME] [--apply] [--json] [--diff]
  agentctl spec toolchains|validate|list|check [--frozen]|init|block|schema [options]
  agentctl spec stories|gen|traces|index|model|always|sometimes|proof|verify|review|accept [options]
  agentctl worktrees list [--repo DIR] [--json]   (who made each worktree, and why)
  agentctl worktrees add PATH --branch NAME [--base REF] --agent NAME --why TEXT [--repo DIR] [--json]
  agentctl worktrees record PATH --agent NAME --why TEXT [--base REF] [--repo DIR] [--json]
  agentctl worktrees forget PATH [--repo DIR] [--json]
  agentctl worktrees prune [--repo DIR] [--json]
  agentctl <compatibility command> [...]

The TypeScript control plane owns the wizard, doctor, validation, profile,
backup, render, and Companion Hub/Memory bridge. Specialized legacy commands
remain available through an explicit compatibility boundary while they are
being ported; credentials are never printed or committed.
`);
}

function parseRender(args: string[]): number {
  const parsed = parseArgs(args);
  try {
    const result = renderArtifacts({ agent: parsed.values.get("--agent"), machine: parsed.values.get("--machine"), output: parsed.values.get("--output"), force: parsed.flags.has("--force") });
    console.log(`Generated ${result.outputs.length} portable artifacts under ${result.output}`);
    return 0;
  } catch (error) {
    console.error(String(error));
    return 2;
  }
}

function parseBackup(args: string[]): number {
  const parsed = parseArgs(args);
  try {
    const result = createBackup({ dryRun: parsed.flags.has("--dry-run"), output: parsed.values.get("--output") });
    if (parsed.flags.has("--dry-run")) {
      console.log(`Backup plan: ${result.output}`);
      for (const item of result.records) console.log(`  ${item.status}: ${item.path}`);
    } else {
      console.log(`Created redacted agent backup: ${result.output}`);
      console.log("Native credentials, OAuth sessions, app databases, and device identities were not copied.");
    }
    return result.records.some((item) => item.status === "redaction-error") ? 1 : 0;
  } catch (error) {
    console.error(String(error));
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
    console.error(`${input}: ${error instanceof Error ? error.message : "could not be redacted"}`);
    return 1;
  }
}

// Legacy commands read the keyboard, run for minutes and take relative paths, so they get
// the caller's terminal and folder, with no time limit.
function runStore(args: string[]): number {
  return runInteractive(join(ROOT, "bin", "agent-store-legacy"), args, process.cwd());
}

function legacy(script: string, args: string[]): number {
  return outputResult(legacyScript(script, args));
}

// A person at this keyboard can answer what a secret store's command line asks. Anything
// else that runs a doctor (the console, a backup) gets probes with no terminal at all.
// 1Password is asked only with --1password, since asking can bring up its unlock prompt.
async function runDoctor(args: string[]): Promise<number> {
  return (await doctor({ json: args.includes("--json"), strict: args.includes("--strict"), terminal: process.stdin.isTTY === true, onePassword: args.includes("--1password") })).exitCode;
}

async function storeCommand(args: string[]): Promise<number> {
  const target = args[0];
  if (!target || target === "help" || target === "--help") { usage(); return target ? 0 : 2; }
  if (target === "render") return parseRender(args.slice(1));
  if (target === "backup") return parseBackup(args.slice(1));
  if (target === "doctor") return runDoctor(args);
  return runStore(args);
}

async function agentctlCommand(args: string[]): Promise<number> {
  const target = args.shift();
  if (!target || target === "help" || target === "--help" || target === "-h") { usage(); return 0; }
  switch (target) {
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
        console.error(decoderLoadProblem(error));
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
        console.error(decoderLoadProblem(error));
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
    case "export-report": return legacy("export-report.rb", args);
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
      console.error(`Unknown agentctl command: ${target}`);
      usage();
      return 2;
  }
}

const argv = process.argv.slice(2);
const mode = argv.shift() || "agentctl";
const exitCode = mode === "store" ? await storeCommand(argv) : mode === "agentctl" ? await agentctlCommand(argv) : await agentctlCommand([mode, ...argv]);
process.exitCode = exitCode;
