import { join } from "node:path";
import { HOME, directoryExists, parseArgs, readYaml } from "./core.ts";
import { applyLinks, planLinks } from "./skill-links.ts";

type DefaultSkill = { id: string; pinned_commit: string; installs?: Record<string, string>; not_applicable?: string[] };
type SkillPack = { id: string; pinned_commit: string; install?: Record<string, string>; include?: (string | { path: string })[] };

// Skill folders each harness reads from; harnesses absent here are reported as manual.
const SKILL_DIRS: Record<string, string[]> = {
  claude: [join(HOME, ".claude", "skills"), join(HOME, ".claude", "plugins")],
  codex: [join(HOME, ".codex", "skills"), join(HOME, ".agents", "skills")],
  gemini: [join(HOME, ".gemini", "skills")],
  copilot: [join(HOME, ".copilot", "skills")],
  opencode: [join(HOME, ".config", "opencode", "skills")],
  hermes: [join(HOME, ".hermes", "skills")],
  openclaw: [join(HOME, ".openclaw", "skills")],
  pi: [join(HOME, ".pi", "skills")],
};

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

const LINK_ICON: Record<string, string> = { create: "+", update: "~", present: "✓", conflict: "!", skip: "-" };

/** `skills link --repo DIR [--agents a,b] [--skills a,b|all] [--guardrails] [--apply] [--json]` */
function linkCommand(args: string[]): number {
  const parsed = parseArgs(args);
  const repo = parsed.values.get("--repo");
  if (!repo) {
    console.error("usage: agentctl skills link --repo DIR [--agents claude,codex] [--skills ID,ID|all] [--guardrails] [--apply] [--json]");
    return 2;
  }
  const list = (key: string) => (parsed.values.get(key) || "").split(",").map((item) => item.trim()).filter(Boolean);
  const plan = planLinks(repo, { agents: list("--agents"), skills: list("--skills"), guardrails: parsed.flags.has("--guardrails") });
  const apply = parsed.flags.has("--apply");
  const ops = apply ? applyLinks(plan) : plan.ops;
  if (parsed.flags.has("--json")) process.stdout.write(`${JSON.stringify({ schema_version: 1, applied: apply, repo: plan.repo, agents: plan.agents, skills: plan.skills, ops }, null, 2)}\n`);
  else {
    for (const op of ops) console.log(`${LINK_ICON[op.status] ?? "·"} ${op.kind} ${op.path}: ${op.detail}`);
    console.log(apply ? `Applied for ${plan.agents.join(", ")}` : `Plan for ${plan.agents.join(", ")} (no changes; pass --apply to write)`);
  }
  return ops.some((op) => op.status === "conflict") ? 1 : 0;
}

export function skillsCommand(args: string[]): number {
  if (args[0] === "link") return linkCommand(args.slice(1));
  if (args[0] !== "plan") {
    console.error("usage: agentctl skills plan [--json] | skills link --repo DIR [--apply]");
    return 2;
  }
  const rows = skillsPlan();
  if (args.includes("--json")) process.stdout.write(`${JSON.stringify({ schema_version: 1, rows }, null, 2)}\n`);
  else for (const row of rows) console.log(`${row.skill} @ ${row.harness}: ${row.status}${row.action ? `\n    ${row.action}` : ""}`);
  return 0;
}
