// `agentctl skills upgrade --repo DIR [--apply] [--json] [--diff [PATH]]`: bring what CI Agent
// Sync manages in a repository up to the current templates: the skill links `skills link`
// made (new skills in the store included, and links made from another checkout of the store),
// CLAUDE.md, the .gitignore links block, the Claude Code guardrails and the CI workflow.
// Plan-first: without --apply it only reports. Content is replaced only while it still matches
// .agent-configs/managed.json, or is exactly as version 1 wrote it before there was a record;
// an edit is kept, and --diff shows what the template would change.

import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "./core.ts";
import { CI_WORKFLOW, ciTemplate, isCiTemplate, triggersOf } from "./ci-init.ts";
import { readLinkRecord } from "./link-record.ts";
import { MANIFEST_FILE, STATUS_ICON, applyManaged, diffManaged, isRefused, namedOnce, planManaged, readManifest, refusalOf, writeManifest, type ManagedOp, type ManagedTarget, type Manifest } from "./managed-files.ts";
import { applyLinks, hasFirstGuardrails, hasFirstLinksBlock, isLinkTemplate, planLinks, type LinkOp, type LinkPlan } from "./skill-links.ts";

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
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Plan every record in the repository's manifest. Reads only. */
export function planUpgrade(repoDir: string): UpgradePlan {
  const repo = resolve(repoDir);
  const read = readManifest(repo);
  if (read.problem) return { repo, managed: [], others: [], manifest: read.manifest, problem: read.problem };
  const records = Object.entries(read.manifest.managed);
  const selection = read.manifest.skills_link;
  const linked = Object.keys(readLinkRecord(repo).record.links).length > 0;
  // The recorded selection as it is: an empty list links nothing, and no selection at all
  // plans only the files and links already recorded, and the guardrails and .gitignore links
  // block as version 1 wrote them.
  const links = selection || linked || records.some(([, record]) => isLinkTemplate(record.template)) || hasFirstGuardrails(repo) || hasFirstLinksBlock(repo)
    ? planLinks(repo, { agents: selection?.agents ?? [], skills: selection?.skills ?? [], guardrails: selection?.guardrails ?? false })
    : undefined;
  if (links?.problem) return { repo, links, managed: [], others: [], manifest: links.manifest, problem: links.problem };
  // One manifest object for both parts, so applying one cannot drop the other's records.
  const manifest = links?.manifest ?? read.manifest;
  // `ci init` writes one file, so a workflow record anywhere else is never acted on, whatever
  // the committed manifest says. A workflow keeps the trigger variant it was given.
  const workflows = records.filter(([key, record]) => key === CI_WORKFLOW && isCiTemplate(record.template) && record.kind === "file");
  let managed: ManagedOp[];
  try {
    managed = planManaged(repo, workflows.map(([key, record]) => ciTemplate(key, triggersOf(record.template))), manifest, { hint });
  } catch (error) {
    return { repo, links, managed: [], others: [], manifest, problem: message(error) };
  }
  const planned = new Set([...(links?.managed ?? []), ...managed].map((op) => op.key));
  const others: LinkOp[] = records.filter(([key]) => !planned.has(key)).map(([key, record]) => ({
    kind: "managed",
    path: key,
    status: "skip",
    detail: isCiTemplate(record.template)
      ? `recorded as ${record.template} v${record.version}, but \`ci init\` writes only ${CI_WORKFLOW}; left alone`
      : isLinkTemplate(record.template)
        ? `recorded as ${record.template} v${record.version} but outside the recorded selection; left alone`
        : `written by ${record.template} v${record.version}, a template this CI Agent Sync does not know; left alone`,
  }));
  // Links with no recorded agent are kept current, and no new skill is added to them; a fresh
  // clone of a repository an upgrade recorded that way gets no link until agents are chosen.
  if (links && !selection?.agents.length) {
    others.push({ kind: "managed", path: MANIFEST_FILE, status: "skip", detail: "no agent is recorded here, so no new skill is linked; run `agentctl skills link --repo . --apply` with your --agents and --skills to record them" });
  }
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
    return { ops, problem: message(error) };
  }
}

/**
 * The managed files `skills link` and `ci init` would write here even before anything is
 * recorded, so a plan's "see the difference" hint works before the first apply: the default
 * selection with the guardrails, and the workflow.
 */
function candidateTargets(repo: string, plan: UpgradePlan): ManagedTarget[] {
  const recorded = plan.manifest.managed[CI_WORKFLOW];
  return [...planLinks(repo, { guardrails: true }).managed.map((op) => op.target), ciTemplate(CI_WORKFLOW, recorded && isCiTemplate(recorded.template) ? triggersOf(recorded.template) : "manual")];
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
  try {
    return upgrade(repo, parsed);
  } catch (error) {
    // A template this store cannot use (a broken checkout of it): say so, without a stack trace.
    console.error(`${message(error)}; nothing was changed`);
    return 1;
  }
}

function upgrade(repo: string, parsed: ReturnType<typeof parseArgs>): number {
  const plan = planUpgrade(repo);
  if (plan.problem) {
    const said = `${plan.problem}; nothing is planned until it is fixed`;
    if (parsed.flags.has("--json")) process.stdout.write(`${JSON.stringify({ schema_version: 1, kind: "skills-upgrade", applied: false, repo: plan.repo, selection: null, problem: said, ops: [] }, null, 2)}\n`);
    else console.error(said);
    return 1;
  }
  const planned = upgradeOps(plan);
  if (parsed.flags.has("--diff") || parsed.values.has("--diff")) {
    const only = parsed.values.get("--diff");
    const targets = [...(plan.links?.managed ?? []), ...plan.managed].map((op) => ({ target: op.target, key: op.key, status: op.status }));
    let chosen = only ? targets.filter((op) => op.target.path === only || op.key === only).map((op) => op.target) : targets.filter((op) => op.status === "kept" || op.status === "upgrade").map((op) => op.target);
    if (only && !chosen.length) {
      // Not recorded yet: compare with what `skills link` or `ci init` would write.
      const candidates = candidateTargets(repo, plan);
      chosen = candidates.filter((target) => target.path === only);
      if (!chosen.length) {
        console.error(`${only} is not a file CI Agent Sync manages (it manages ${[...new Set([...targets.map((op) => op.key), ...candidates.map((target) => target.path)])].join(", ")})`);
        return 1;
      }
    }
    if (!chosen.length) console.log("Nothing to compare: every managed file matches its template or is not there yet.");
    for (const target of chosen) process.stdout.write(diffManaged(repo, target));
    return 0;
  }
  const apply = parsed.flags.has("--apply");
  const result = apply ? applyUpgrade(plan) : { ops: planned, problem: undefined };
  // A place a managed file cannot go, and a planned write that did not happen, are failures; an
  // edit kept on purpose is not, and neither is a symlink of the person's own.
  const refused = [...(plan.links?.managed ?? []), ...plan.managed].find((op) => isRefused(op) && !op.ownLink);
  const wasKept = new Set(planned.filter((op) => op.status === "kept").map((op) => `${op.kind} ${op.path}`));
  const lost = result.ops.find((op) => op.status === "kept" && !wasKept.has(`${op.kind} ${op.path}`));
  const failed = Boolean(result.problem) || refused !== undefined || lost !== undefined;
  if (parsed.flags.has("--json")) {
    const said = result.problem ?? (refused ? refusalOf(refused) : lost ? namedOnce(lost.path, lost.detail) : undefined);
    process.stdout.write(`${JSON.stringify({ schema_version: 1, kind: "skills-upgrade", applied: apply && !failed, repo: plan.repo, selection: plan.manifest.skills_link ?? null, ...(said ? { problem: said } : {}), ops: result.ops }, null, 2)}\n`);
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
  if (!apply) console.log("Plan only (no changes); pass --apply to write.");
  else console.log(failed ? "Not everything was applied. Fix what stands in the way above, then run the command again." : "Applied.");
  return failed ? 1 : 0;
}
