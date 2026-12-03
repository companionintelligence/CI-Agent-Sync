// `agentctl skills upgrade --repo DIR [--apply] [--json] [--diff [PATH]]`: bring what CI Agent
// Sync manages in a repository up to the current templates: the skill links `skills link`
// made (new skills in the store included), CLAUDE.md, the .gitignore links block, the Claude
// Code guardrails and the CI workflow. Plan-first: without --apply it only reports. Content is
// replaced only while it still matches .agent-configs/managed.json; an edit is kept, and
// --diff shows what the template would change.

import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "./core.ts";
import { ciTemplate, isCiTemplate, triggersOf } from "./ci-init.ts";
import { MANIFEST_FILE, STATUS_ICON, applyManaged, diffManaged, planManaged, readManifest, writeManifest, type ManagedOp, type Manifest } from "./managed-files.ts";
import { applyLinks, isLinkTemplate, planLinks, type LinkOp, type LinkPlan } from "./skill-links.ts";

export type UpgradePlan = {
  readonly repo: string;
  /** The links and files `skills link` recorded, planned again with the recorded selection. */
  readonly links?: LinkPlan;
  /** The other managed files this version knows (the CI workflow). */
  readonly managed: ManagedOp[];
  /** Records this version does not plan; reported and left alone. */
  readonly others: LinkOp[];
  readonly manifest: Manifest;
  readonly problem?: string;
};

const hint = (path: string) => `agentctl skills upgrade --repo . --diff ${path}`;
const asLinkOp = (op: ManagedOp): LinkOp => ({ kind: isCiTemplate(op.target.template) ? "workflow" : "managed", path: op.target.path, status: op.status, detail: op.detail });

/** Plan every record in the repository's manifest. Reads only. */
export function planUpgrade(repoDir: string): UpgradePlan {
  const repo = resolve(repoDir);
  const read = readManifest(repo);
  if (read.problem) return { repo, managed: [], others: [], manifest: read.manifest, problem: read.problem };
  const records = Object.entries(read.manifest.managed);
  const selection = read.manifest.skills_link;
  const links = selection || records.some(([, record]) => isLinkTemplate(record.template))
    ? planLinks(repo, { agents: selection?.agents, skills: selection?.skills, guardrails: selection?.guardrails })
    : undefined;
  // One manifest object for both parts, so applying one cannot drop the other's records.
  const manifest = links?.manifest ?? read.manifest;
  // A workflow keeps the trigger variant it was given (`ci init --triggers`).
  const workflows = records.filter(([, record]) => isCiTemplate(record.template) && record.kind === "file").map(([key, record]) => ciTemplate(key, triggersOf(record.template)));
  const managed = planManaged(repo, workflows, manifest, { hint });
  const planned = new Set([...(links?.managed ?? []), ...managed].map((op) => op.key));
  const others: LinkOp[] = records.filter(([key]) => !planned.has(key)).map(([key, record]) => ({
    kind: "managed",
    path: key,
    status: "skip",
    detail: isLinkTemplate(record.template)
      ? `recorded as ${record.template} v${record.version} but outside the recorded selection; left alone`
      : `written by ${record.template} v${record.version}, a template this CI Agent Sync does not know; left alone`,
  }));
  return { repo, links, managed, others, manifest };
}

export function upgradeOps(plan: UpgradePlan): LinkOp[] {
  return [...(plan.links?.ops ?? []), ...plan.managed.map(asLinkOp), ...plan.others];
}

/** Apply the plan: links first (which saves the manifest), then the other files. */
export function applyUpgrade(plan: UpgradePlan): { ops: LinkOp[]; problem?: string } {
  if (plan.problem) return { ops: [], problem: plan.problem };
  const linkOps = plan.links ? applyLinks(plan.links) : [];
  const applied = applyManaged(plan.repo, plan.managed, plan.manifest);
  const ops = [...linkOps, ...applied.map(asLinkOp), ...plan.others];
  if (!plan.managed.length) return { ops };
  try {
    writeManifest(plan.repo, plan.manifest);
    return { ops };
  } catch (error) {
    return { ops, problem: `${MANIFEST_FILE} was not written (${error instanceof Error ? error.message : String(error)})` };
  }
}

export function upgradeCommand(args: string[]): number {
  const usage = "usage: agentctl skills upgrade --repo DIR [--apply] [--json] [--diff [PATH]]";
  const parsed = parseArgs(args);
  const repoArg = parsed.values.get("--repo");
  if (!repoArg || parsed.positional.length > 0) {
    console.error(usage);
    return 2;
  }
  const repo = resolve(repoArg);
  if (!existsSync(repo) || !statSync(repo).isDirectory()) {
    console.error(`${repoArg} is not a folder`);
    return 1;
  }
  const plan = planUpgrade(repo);
  if (plan.problem) {
    console.error(`${plan.problem}; nothing is planned until it is fixed`);
    return 1;
  }
  const planned = upgradeOps(plan);
  if (parsed.flags.has("--diff") || parsed.values.has("--diff")) {
    const only = parsed.values.get("--diff");
    const targets = [...(plan.links?.managed ?? []), ...plan.managed];
    const chosen = only ? targets.filter((op) => op.target.path === only || op.key === only) : targets.filter((op) => op.status === "kept" || op.status === "upgrade");
    if (only && !chosen.length) {
      console.error(`${only} is not managed here (managed: ${targets.map((op) => op.key).join(", ") || "nothing yet"})`);
      return 1;
    }
    if (!chosen.length) console.log("Nothing to compare: every managed file matches its template or is not there yet.");
    for (const op of chosen) process.stdout.write(diffManaged(plan.repo, op.target));
    return 0;
  }
  const apply = parsed.flags.has("--apply");
  const result = apply ? applyUpgrade(plan) : { ops: planned, problem: undefined };
  const kept = (ops: LinkOp[]) => ops.filter((op) => op.status === "kept").length;
  // An edit kept on purpose is not a failure; a planned write that did not happen is.
  const failed = Boolean(result.problem) || kept(result.ops) > kept(planned);
  if (parsed.flags.has("--json")) {
    process.stdout.write(`${JSON.stringify({ schema_version: 1, kind: "skills-upgrade", applied: apply, repo: plan.repo, selection: plan.manifest.skills_link ?? null, ...(result.problem ? { problem: result.problem } : {}), ops: result.ops }, null, 2)}\n`);
    return failed ? 1 : 0;
  }
  if (!planned.length) {
    console.log(`Nothing is recorded in ${MANIFEST_FILE} yet. Run \`agentctl skills link --repo . --apply\` or \`agentctl ci init --repo . --apply\` first.`);
    return 0;
  }
  let linked = 0;
  for (const op of result.ops) {
    if (op.kind === "link" && op.status === "present") linked += 1;
    else console.log(`${STATUS_ICON[op.status] ?? "·"} ${op.kind} ${op.path}: ${op.detail}`);
  }
  if (linked) console.log(`✓ ${linked} skill link(s) already in place`);
  if (result.problem) console.error(result.problem);
  console.log(apply ? "Applied." : "Plan only (no changes); pass --apply to write.");
  return failed ? 1 : 0;
}
