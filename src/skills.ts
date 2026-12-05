import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { HOME, directoryExists, parseArgs, readYaml } from "./core.ts";
import { childWithin } from "./path-containment.ts";
import { STATUS_ICON, isRefused } from "./managed-files.ts";
import { applyLinks, planLinks, selectionProblem } from "./skill-links.ts";
import { upgradeCommand } from "./skills-upgrade.ts";

export type DefaultSkill = {
  id: string;
  repository?: string;
  skill_file?: string;
  skill_sha256?: string;
  copy_targets?: Record<string, string>;
  pinned_commit: string;
  installs?: Record<string, string>;
  not_applicable?: string[];
};
type SkillPack = { id: string; pinned_commit: string; install?: Record<string, string>; include?: (string | { path: string })[] };

// Skill folders each harness reads from; harnesses absent here are reported as manual.
const skillDirs = (home: string): Record<string, string[]> => ({
  claude: [join(home, ".claude", "skills"), join(home, ".claude", "plugins")],
  codex: [join(home, ".codex", "skills"), join(home, ".agents", "skills")],
  gemini: [join(home, ".gemini", "skills")],
  copilot: [join(home, ".copilot", "skills")],
  opencode: [join(home, ".config", "opencode", "skills")],
  hermes: [join(home, ".hermes", "skills")],
  openclaw: [join(home, ".openclaw", "skills")],
  pi: [join(home, ".pi", "skills")],
});
const SKILL_DIRS = skillDirs(HOME);

export type SkillPlanRow = { skill: string; harness: string; status: string; action: string };

// Plan-only: reports where each default skill is present and the reviewed install
// step for the rest. It never installs; installs stay explicit and audit-first.
export function skillsPlan(): SkillPlanRow[] {
  const skills: DefaultSkill[] = readYaml<any>("integrations/skills.yaml").default_skills || [];
  const harnesses = Object.keys(readYaml<any>("integrations/harnesses.yaml").harnesses || {});
  const rows: SkillPlanRow[] = skills.flatMap((skill) =>
    harnesses.map((harness) => {
      if (skill.not_applicable?.includes(harness)) return { skill: skill.id, harness, status: "not_applicable", action: "" };
      const present = (SKILL_DIRS[harness] || []).some((dir) => directoryExists(join(dir, skill.id)));
      const status = present ? "present" : SKILL_DIRS[harness] ? "missing" : "manual_check";
      return { skill: skill.id, harness, status, action: present ? "" : skill.installs?.[harness] || "" };
    }),
  );
  // Upstream skill packs: one row per included skill and harness with an install, never installing.
  const packs: SkillPack[] = readYaml<any>("integrations/skills.yaml").upstream_skill_packs || [];
  for (const pack of packs) {
    for (const harness of Object.keys(pack.install || {})) {
      const missing = (pack.include || [])
        .map((item) => (typeof item === "string" ? item : item.path).split("/").pop() || "")
        .filter((name) => !(SKILL_DIRS[harness] || []).some((dir) => directoryExists(join(dir, name))));
      const status = !SKILL_DIRS[harness] ? "manual_check" : missing.length === 0 ? "present" : "missing";
      rows.push({ skill: `${pack.id} (${(pack.include || []).length} skills${missing.length ? `, ${missing.length} missing` : ""})`, harness, status, action: status === "present" ? "" : pack.install?.[harness] || "" });
    }
  }
  return rows;
}

/** `skills link --repo DIR [--agents a,b] [--skills a,b|all] [--guardrails] [--apply] [--json]` */
function linkCommand(args: string[]): number {
  const usage = "usage: agentctl skills link --repo DIR [--agents claude,codex] [--skills ID,ID|all] [--guardrails] [--apply] [--json]";
  const parsed = parseArgs(args);
  const repo = parsed.values.get("--repo");
  if (!repo || parsed.flags.has("--agents") || parsed.flags.has("--skills")) {
    console.error(usage);
    return 2;
  }
  // Left out, an option takes the default; given, it must name what to link.
  const list = (key: string) => (parsed.values.has(key) ? (parsed.values.get(key) || "").split(",").map((item) => item.trim()).filter(Boolean) : undefined);
  const selection = { agents: list("--agents"), skills: list("--skills") };
  const problem = selectionProblem(selection);
  if (problem) {
    console.error(`${problem}\n${usage}`);
    return 2;
  }
  const plan = planLinks(repo, { ...selection, guardrails: parsed.flags.has("--guardrails") });
  const apply = parsed.flags.has("--apply");
  const ops = apply ? applyLinks(plan) : plan.ops;
  // A link that could not be made (something else is in its place), a place a managed file
  // cannot go, a planned write that did not happen, and a manifest that cannot be read or saved
  // fail the run, as in `skills upgrade`; a managed file kept because it was edited does not, and
  // neither does a symlink of the person's own.
  const wasKept = new Set(plan.ops.filter((op) => op.status === "kept").map((op) => `${op.kind} ${op.path}`));
  const failed = plan.managed.some((op) => isRefused(op) && !op.ownLink)
    || ops.some((op) => op.status === "kept" && (op.kind === "link" || op.kind === "managed" || !wasKept.has(`${op.kind} ${op.path}`)));
  if (parsed.flags.has("--json")) process.stdout.write(`${JSON.stringify({ schema_version: 1, applied: apply && !failed, repo: plan.repo, agents: plan.agents, skills: plan.skills, ops }, null, 2)}\n`);
  else {
    for (const op of ops) console.log(`${STATUS_ICON[op.status] ?? "·"} ${op.kind} ${op.path}: ${op.detail}`);
    const agents = plan.agents.join(", ");
    if (!apply) console.log(`Plan for ${agents} (no changes; pass --apply to write)`);
    else console.log(failed ? `Not everything was applied for ${agents}. Fix what stands in the way above, then run the command again.` : `Applied for ${agents}`);
  }
  return failed ? 1 : 0;
}

export async function skillsCommand(args: string[]): Promise<number> {
  if (args[0] === "apply") return skillsApply(args.slice(1));
  if (args[0] === "link") return linkCommand(args.slice(1));
  if (args[0] === "upgrade") return upgradeCommand(args.slice(1));
  if (args[0] !== "plan") {
    console.error("usage: agentctl skills plan [--json] | agentctl skills apply [--confirm] [--harness NAME] | agentctl skills link --repo DIR [--apply] | agentctl skills upgrade --repo DIR [--apply]");
    return 2;
  }
  const rows = skillsPlan();
  if (args.includes("--json")) process.stdout.write(`${JSON.stringify({ schema_version: 1, rows }, null, 2)}\n`);
  else for (const row of rows) console.log(`${row.skill} @ ${row.harness}: ${row.status}${row.action ? `\n    ${row.action}` : ""}`);
  return 0;
}

export type ApplyOptions = {
  home: string;
  confirm: boolean;
  only?: string;
  download: (url: string) => Promise<Buffer>;
  log: (line: string) => void;
};

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

// Writes only the pinned SKILL.md, only to declared targets under the home folder,
// never over an existing file, and only when the bytes match the reviewed sha256.
// Without `confirm` nothing is downloaded or written.
export async function applySkills(skills: DefaultSkill[], options: ApplyOptions): Promise<boolean> {
  let ok = true;
  const dirs = skillDirs(options.home);
  for (const skill of skills) {
    const pending: { harness: string; path: string }[] = [];
    for (const [harness, raw] of Object.entries(skill.copy_targets || {})) {
      if (options.only && harness !== options.only) continue;
      if ((dirs[harness] || []).some((dir) => directoryExists(join(dir, skill.id)))) {
        options.log(`${skill.id} @ ${harness}: already present`);
        continue;
      }
      const path = resolve(options.home, raw.replace(/^~\//, ""));
      if (!raw.startsWith("~/") || !childWithin(resolve(options.home), path, sep)) {
        options.log(`${skill.id} @ ${harness}: refused, target is not inside the home folder`);
        ok = false;
        continue;
      }
      pending.push({ harness, path });
    }
    if (!options.confirm) {
      for (const target of pending) options.log(`${skill.id} @ ${target.harness}: would write ${target.path} (re-run with --confirm)`);
      continue;
    }
    if (!pending.length) continue;
    let bytes: Buffer;
    try {
      bytes = await options.download(`https://raw.githubusercontent.com/${skill.repository}/${skill.pinned_commit}/${skill.skill_file || "SKILL.md"}`);
    } catch (error) {
      options.log(`${skill.id}: download failed (${error instanceof Error ? error.message : String(error)}); nothing written`);
      ok = false;
      continue;
    }
    if (createHash("sha256").update(bytes).digest("hex") !== skill.skill_sha256) {
      options.log(`${skill.id}: sha256 does not match the reviewed pin; nothing written`);
      ok = false;
      continue;
    }
    for (const target of pending) {
      try {
        mkdirSync(dirname(target.path), { recursive: true });
        writeFileSync(target.path, bytes, { flag: "wx" });
        options.log(`${skill.id} @ ${target.harness}: wrote ${target.path}`);
      } catch (error) {
        options.log(`${skill.id} @ ${target.harness}: not written (${(error as NodeJS.ErrnoException).code || "error"})`);
        ok = false;
      }
    }
  }
  return ok;
}

async function skillsApply(args: string[]): Promise<number> {
  const skills: DefaultSkill[] = readYaml<any>("integrations/skills.yaml").default_skills || [];
  let confirm = false;
  let only: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--confirm") confirm = true;
    else if (args[index] === "--harness" && skills.some((skill) => skill.copy_targets?.[args[index + 1] || ""])) only = args[++index];
    else {
      // A mistyped option must never widen what gets written.
      console.error("usage: agentctl skills apply [--confirm] [--harness NAME]  (NAME must have a copy target)");
      return 2;
    }
  }
  const ok = await applySkills(skills, { home: HOME, confirm, only, download, log: (line) => console.log(line) });
  return ok ? 0 : 1;
}
