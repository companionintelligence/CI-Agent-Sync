// `agentctl skills link`: fan the store's first-party skills out into a project's agent
// folders as symlinks, so every harness in that checkout reads one reviewed copy. It is
// plan-first like `sync`: without --apply it only reports. It never replaces a real file or
// folder, never follows a link it did not make, and keeps every link out of Git.

import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { HOME, ROOT, readYaml } from "./core.ts";

export const LINKS_BEGIN = "# agent-sync:links:begin";
export const LINKS_END = "# agent-sync:links:end";

export type LinkOp = {
  readonly kind: "link" | "claude-md" | "gitignore" | "guardrails";
  readonly path: string;
  readonly status: "create" | "present" | "update" | "conflict" | "skip";
  readonly detail: string;
  readonly target?: string;
};

export type LinkPlan = { readonly repo: string; readonly agents: string[]; readonly skills: string[]; readonly ops: LinkOp[] };

type ProjectLinks = { agents: Record<string, { dir: string; verified?: boolean }>; default_agents: string[] };

/** The per-agent project folders and the default selection, from integrations/skills.yaml. */
export function projectLinkTargets(): ProjectLinks {
  const raw = readYaml<any>(join(ROOT, "integrations", "skills.yaml")).project_links || {};
  return { agents: raw.agents || {}, default_agents: raw.default_agents || ["claude", "codex"] };
}

export function firstPartySkillIds(): string[] {
  const raw = readYaml<any>(join(ROOT, "integrations", "skills.yaml")).first_party_skills?.skills || [];
  return raw.map((skill: { id: string }) => String(skill.id)).filter((id: string) => existsSync(join(ROOT, "skills", id, "SKILL.md")));
}

function linkState(path: string, target: string): Pick<LinkOp, "status" | "detail"> {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return { status: "create", detail: `link to ${target.startsWith(`${HOME}/`) ? `~${target.slice(HOME.length)}` : target}` };
  }
  if (!stat.isSymbolicLink()) return { status: "conflict", detail: "a real file or folder is here; it is left alone" };
  const current = resolve(dirname(path), readlinkSync(path));
  return current === resolve(target) ? { status: "present", detail: "already linked" } : { status: "conflict", detail: `links to ${current}, not this store; it is left alone` };
}

/** The guardrails a Claude Code project gets: generated code and the sign-off ledger are not edited by hand. */
export const GUARDRAILS = {
  permissions: {
    deny: ["Edit(gen/**)", "Write(gen/**)", "Edit(spec/lock.json)", "Write(spec/lock.json)", "Edit(.spec-cache/**)", "Write(.spec-cache/**)"],
    ask: ["Bash(agentctl spec accept:*)", "Bash(./bin/agentctl spec accept:*)"],
  },
};

/** Plan the links for one project. Pure apart from reading the file system. */
export function planLinks(repoDir: string, options: { agents?: string[]; skills?: string[]; guardrails?: boolean } = {}): LinkPlan {
  const repo = resolve(repoDir);
  const targets = projectLinkTargets();
  const agents = (options.agents?.length ? options.agents : targets.default_agents).filter((agent) => targets.agents[agent]);
  const known = firstPartySkillIds();
  const skills = options.skills?.length && !options.skills.includes("all") ? options.skills.filter((id) => known.includes(id)) : known;
  const ops: LinkOp[] = [];
  const dirs = [...new Set(agents.map((agent) => targets.agents[agent].dir))];
  for (const dir of dirs) {
    for (const id of skills) {
      const path = join(repo, dir, id);
      const target = join(ROOT, "skills", id);
      ops.push({ kind: "link", path: relative(repo, path), target, ...linkState(path, target) });
    }
  }
  for (const agent of agents) {
    if (targets.agents[agent].verified === false) ops.push({ kind: "link", path: targets.agents[agent].dir, status: "skip", detail: `${agent}: confirm the harness reads ${targets.agents[agent].dir} before relying on it` });
  }
  // CLAUDE.md imports AGENTS.md, so one instruction file serves every harness.
  const agentsMd = join(repo, "AGENTS.md");
  const claudeMd = join(repo, "CLAUDE.md");
  if (agents.includes("claude")) {
    if (!existsSync(agentsMd)) ops.push({ kind: "claude-md", path: "CLAUDE.md", status: "skip", detail: "no AGENTS.md yet; `agentctl spec block --repo . --apply` writes the loop into it" });
    else if (!existsSync(claudeMd)) ops.push({ kind: "claude-md", path: "CLAUDE.md", status: "create", detail: "a CLAUDE.md that imports @AGENTS.md" });
    else if (/^@AGENTS\.md\s*$/mu.test(readFileSync(claudeMd, "utf8"))) ops.push({ kind: "claude-md", path: "CLAUDE.md", status: "present", detail: "already imports @AGENTS.md" });
    else ops.push({ kind: "claude-md", path: "CLAUDE.md", status: "update", detail: "append an @AGENTS.md import" });
  }
  const linkPaths = ops.filter((op) => op.kind === "link" && op.status !== "skip" && op.status !== "conflict").map((op) => `/${op.path}`);
  const gitignore = join(repo, ".gitignore");
  const block = [LINKS_BEGIN, "# Machine-specific links to a CI Agent Sync checkout (agentctl skills link).", ...linkPaths, LINKS_END].join("\n");
  const current = existsSync(gitignore) ? readFileSync(gitignore, "utf8") : "";
  ops.push({ kind: "gitignore", path: ".gitignore", status: current.includes(block) ? "present" : current.includes(LINKS_BEGIN) ? "update" : "create", detail: `${linkPaths.length} link path(s) kept out of Git` });
  if (options.guardrails) {
    const settings = join(repo, ".claude", "settings.json");
    ops.push(existsSync(settings)
      ? { kind: "guardrails", path: ".claude/settings.json", status: "skip", detail: `exists; merge by hand: ${JSON.stringify(GUARDRAILS)}` }
      : { kind: "guardrails", path: ".claude/settings.json", status: "create", detail: "deny edits to gen/**, spec/lock.json and .spec-cache/**; ask before spec accept" });
  }
  return { repo, agents, skills, ops };
}

function writeGitignore(repo: string, linkPaths: string[]): void {
  const file = join(repo, ".gitignore");
  const block = [LINKS_BEGIN, "# Machine-specific links to a CI Agent Sync checkout (agentctl skills link).", ...linkPaths, LINKS_END].join("\n");
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  const start = current.indexOf(LINKS_BEGIN);
  const end = current.indexOf(LINKS_END);
  const next = start >= 0 && end > start
    ? `${current.slice(0, start)}${block}${current.slice(end + LINKS_END.length)}`
    : `${current}${current && !current.endsWith("\n") ? "\n" : ""}${current ? "\n" : ""}${block}\n`;
  if (next !== current) writeFileSync(file, next, "utf8");
}

/** Carry out a plan: only `create` and `update` operations run. Returns the plan as applied. */
export function applyLinks(plan: LinkPlan): LinkOp[] {
  const done: LinkOp[] = [];
  for (const op of plan.ops) {
    const path = join(plan.repo, op.path);
    if (op.kind === "link" && op.status === "create" && op.target) {
      mkdirSync(dirname(path), { recursive: true });
      symlinkSync(op.target, path, "dir");
      done.push({ ...op, detail: "linked" });
    } else if (op.kind === "claude-md" && op.status === "create") {
      writeFileSync(path, "@AGENTS.md\n", "utf8");
      done.push({ ...op, detail: "created" });
    } else if (op.kind === "claude-md" && op.status === "update") {
      const current = readFileSync(path, "utf8");
      writeFileSync(path, `${current}${current.endsWith("\n") ? "" : "\n"}\n@AGENTS.md\n`, "utf8");
      done.push({ ...op, detail: "appended @AGENTS.md" });
    } else if (op.kind === "guardrails" && op.status === "create") {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${JSON.stringify(GUARDRAILS, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
      done.push({ ...op, detail: "created" });
    } else {
      done.push(op);
    }
  }
  const linkPaths = plan.ops.filter((op) => op.kind === "link" && (op.status === "create" || op.status === "present")).map((op) => `/${op.path}`);
  if (plan.ops.some((op) => op.kind === "gitignore" && op.status !== "present")) writeGitignore(plan.repo, linkPaths);
  return done;
}
