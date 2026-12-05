// `agentctl ci init --repo DIR [--triggers manual|pr] [--apply] [--json] [--diff]`: install the
// spec-check workflow (integrations/ci/spec-check.yml) into a repository as
// .github/workflows/spec-check.yml. It is plan-first: without --apply it only reports. The file
// is recorded in the repository's .agent-configs/managed.json, so a newer template replaces it
// only while it is unedited; an edited workflow belongs to the repository and is left alone.
//
// The template runs by hand (workflow_dispatch). `--triggers pr` is the owner's decision to run
// it on every pull request and on pushes to main as well; it is a recorded variant of the same
// template, so it stays upgradable. Without the option a repository keeps the variant it has.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT, parseArgs } from "./core.ts";
import { MANIFEST_FILE, STATUS_ICON, applyManaged, diffManaged, isRefused, planManaged, readManifest, refusalOf, writeManifest, type FileTarget, type ManagedOp, type Manifest } from "./managed-files.ts";

export const CI_TEMPLATE = "ci-spec-check";
/** The same template with the pull_request and push triggers the owner chose. */
export const CI_TEMPLATE_PR = "ci-spec-check-pr";
export const CI_TEMPLATE_FILE = "integrations/ci/spec-check.yml";
export const CI_WORKFLOW = ".github/workflows/spec-check.yml";
export const CI_DIFF_HINT = "agentctl ci init --repo . --diff";

export type CiTriggers = "manual" | "pr";
const MANUAL_ON = "\non:\n  workflow_dispatch:\n";
const PR_ON = "\non:\n  workflow_dispatch:\n  pull_request:\n  push:\n    branches: [main]\n";

export function isCiTemplate(template: string): boolean {
  return template === CI_TEMPLATE || template === CI_TEMPLATE_PR;
}

export function triggersOf(template: string): CiTriggers {
  return template === CI_TEMPLATE_PR ? "pr" : "manual";
}

/** The workflow template as a managed file. Its version is the number on its first line. */
export function ciTemplate(path: string = CI_WORKFLOW, triggers: CiTriggers = "manual"): FileTarget {
  return ciTemplateFrom(readFileSync(join(ROOT, CI_TEMPLATE_FILE), "utf8"), path, triggers);
}

/**
 * The managed file for a given template text. Line endings are made LF first, so a checkout that
 * converts them (Git for Windows with core.autocrlf) writes and hashes the same bytes as any other.
 */
export function ciTemplateFrom(raw: string, path: string = CI_WORKFLOW, triggers: CiTriggers = "manual"): FileTarget {
  const text = raw.replace(/\r\n/gu, "\n");
  const match = /^# agent-sync-template: ci-spec-check (\d+)\n/u.exec(text);
  if (!match) throw new Error(`${CI_TEMPLATE_FILE} must start with "# agent-sync-template: ${CI_TEMPLATE} <version>"`);
  if (text.split(MANUAL_ON).length !== 2) throw new Error(`${CI_TEMPLATE_FILE} must have exactly one "on:" block with workflow_dispatch alone`);
  const content = triggers === "pr" ? text.replace(MANUAL_ON, PR_ON) : text;
  return { kind: "file", path, template: triggers === "pr" ? CI_TEMPLATE_PR : CI_TEMPLATE, version: Number(match[1]), content };
}

export type CiPlan = { readonly repo: string; readonly manifest: Manifest; readonly triggers: CiTriggers; readonly ops: ManagedOp[]; readonly problem?: string };

/** Plan the workflow for one repository. Reads only. Without triggers, the recorded variant stands. */
export function planCiInit(repoDir: string, triggers?: CiTriggers): CiPlan {
  const repo = resolve(repoDir);
  const { manifest, problem } = readManifest(repo);
  const recorded = manifest.managed[CI_WORKFLOW];
  const chosen = triggers ?? (recorded && isCiTemplate(recorded.template) ? triggersOf(recorded.template) : "manual");
  return { repo, manifest, triggers: chosen, ops: planManaged(repo, [ciTemplate(CI_WORKFLOW, chosen)], manifest, { hint: () => CI_DIFF_HINT }), ...(problem ? { problem } : {}) };
}

/**
 * Write the workflow and its record. With a manifest problem nothing is written, and with
 * nothing to record the manifest is left alone; a manifest that cannot be saved comes back as
 * the problem (the next run adopts the unedited file).
 */
export function applyCiInit(plan: CiPlan): { ops: ManagedOp[]; problem?: string } {
  if (plan.problem) return { ops: plan.ops.map((op) => (op.status === "create" || op.status === "upgrade" ? { ...op, status: "kept" as const, record: false, detail: `${plan.problem}; nothing written` } : op)), problem: plan.problem };
  const ops = applyManaged(plan.repo, plan.ops, plan.manifest);
  if (!ops.some((op) => op.status !== "kept" && op.record)) return { ops };
  try {
    writeManifest(plan.repo, plan.manifest);
    return { ops };
  } catch (error) {
    return { ops, problem: error instanceof Error ? error.message : `${MANIFEST_FILE} was not written` };
  }
}

function nextSteps(triggers: CiTriggers): string[] {
  return [
    `Commit ${CI_WORKFLOW} and ${MANIFEST_FILE} together.`,
    "The check is frozen: it fails until a person signs off the specs (`agentctl spec accept --repo . --apply`) and commits spec/lock.json.",
    triggers === "pr"
      ? "It runs on every pull request, on pushes to main and by hand; `--triggers manual` takes the automatic triggers away again."
      : "It runs by hand (Actions > Spec check > Run workflow). Running it on every pull request is the repository owner's decision: `--triggers pr`.",
  ];
}

export function ciCommand(args: string[]): number {
  const usage = "usage: agentctl ci init --repo DIR [--triggers manual|pr] [--apply] [--json] [--diff]";
  if (args[0] !== "init") {
    console.error(usage);
    return 2;
  }
  const parsed = parseArgs(args.slice(1));
  const repoArg = parsed.values.get("--repo");
  const triggers = parsed.values.get("--triggers");
  if (!repoArg || parsed.positional.length > 0 || (triggers !== undefined && triggers !== "manual" && triggers !== "pr") || parsed.flags.has("--triggers")) {
    console.error(usage);
    return 2;
  }
  const repo = resolve(repoArg);
  if (!existsSync(repo) || !statSync(repo).isDirectory()) {
    console.error(`${repoArg} is not a folder`);
    return 1;
  }
  let plan: CiPlan;
  try {
    plan = planCiInit(repo, triggers as CiTriggers | undefined);
  } catch (error) {
    // The store's template cannot be used (a damaged checkout): say so, without a stack trace.
    console.error(`${error instanceof Error ? error.message : String(error)}; nothing was changed`);
    return 1;
  }
  if (parsed.flags.has("--diff")) {
    process.stdout.write(diffManaged(repo, plan.ops[0].target));
    return 0;
  }
  const apply = parsed.flags.has("--apply");
  const { ops, problem } = apply ? applyCiInit(plan) : { ops: plan.ops, problem: plan.problem };
  // A place the workflow cannot go, such as a folder that leads out of the repository, and a
  // write that was planned but did not happen are failures; a kept edit is not.
  const refused = plan.ops.find(isRefused);
  const lost = ops.find((op, index) => op.status === "kept" && plan.ops[index].status !== "kept");
  const failed = Boolean(problem) || refused !== undefined || lost !== undefined;
  // After a failure there is nothing to commit yet.
  const steps = failed ? [] : nextSteps(plan.triggers);
  const wrote = apply && ops.some((op) => op.status === "create" || op.status === "upgrade");
  const stopped = refused ?? lost;
  const said = problem ?? (stopped ? refusalOf(stopped) : undefined);
  if (parsed.flags.has("--json")) {
    const view = ops.map((op) => ({ kind: "workflow", path: op.target.path, status: op.status, detail: op.detail, template: op.target.template, version: op.target.version }));
    process.stdout.write(`${JSON.stringify({ schema_version: 1, kind: "ci-init", applied: apply && !failed, repo, triggers: plan.triggers, ...(said ? { problem: said } : {}), ops: view, next_steps: steps }, null, 2)}\n`);
  } else {
    if (problem) console.error(`${problem}; fix it, then run the command again`);
    for (const op of ops) console.log(`${STATUS_ICON[op.status] ?? "·"} workflow ${op.target.path}: ${op.detail}`);
    if (failed) console.log(`${wrote ? "The workflow is written but not recorded." : "Nothing was written."} Fix what stands in the way, then run the command again.`);
    else console.log(apply ? "Applied. Next:" : "Plan only (no changes); pass --apply to write. After that:");
    for (const step of steps) console.log(`  - ${step}`);
  }
  return failed ? 1 : 0;
}
