// `agentctl skills link`: fan the store's first-party skills out into a project's agent
// folders as symlinks, so every harness in that checkout reads one reviewed copy. It is
// plan-first like `sync`: without --apply it only reports. It never replaces a real file or
// folder, never follows a link it did not make, and keeps every link out of Git.
//
// Everything it makes stays inside the repository, where the .gitignore block names it. An
// agent folder reached through any symlink is a conflict, and nothing is linked there: the block
// names each link by its plain path, which Git does not match through a symlink. `.claude` for
// the guardrails may be a symlink inside the repository, but not one that leads out of it, into
// .git or nowhere. CLAUDE.md, .gitignore and .claude/settings.json are never written through a
// symlink. Git does not read a symlinked .gitignore, so while .gitignore is one no link is made.

import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { HOME, ROOT, readYaml } from "./core.ts";
import { childWithin } from "./path-containment.ts";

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

/** Whether anything, a dangling symlink included, is at the path. */
function lexists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** What is at the path, without following a symlink there. Only a missing path is absent. */
function entryKind(path: string): "absent" | "file" | "symlink" | "other" {
  try {
    const stat = lstatSync(path);
    return stat.isSymbolicLink() ? "symlink" : stat.isFile() ? "file" : "other";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "other";
  }
}

/** Whether two paths name the same file or folder. */
function sameEntry(a: string, b: string): boolean {
  try {
    const first = statSync(a);
    const second = statSync(b);
    return first.dev === second.dev && first.ino === second.ino;
  } catch {
    return false;
  }
}

/**
 * The real path of a folder in the repository (`.claude/skills`, `.agents/skills`, `.claude`),
 * or why nothing may be made in it: the nearest part of it that exists is a symlink that leads
 * out of the repository, into .git or nowhere, or is not a folder. With `direct`, a folder
 * reached through any symlink is refused too. A folder that does not exist yet is fine;
 * applying creates it inside the repository.
 */
export function repoFolder(repo: string, rel: string, direct = false): { real: string } | { refused: string } {
  let root: string;
  try {
    root = realpathSync(repo);
  } catch {
    return { refused: "the repository does not exist" };
  }
  const folder = resolve(root, rel);
  if (!childWithin(root, folder, sep)) return { refused: `${rel} is outside the repository` };
  let probe = folder;
  while (!lexists(probe)) probe = dirname(probe);
  const shown = relative(root, probe) || ".";
  let real: string;
  try {
    real = realpathSync(probe);
  } catch {
    return { refused: `${shown} is a symlink that leads nowhere; nothing is linked or written through it` };
  }
  if (!childWithin(root, real, sep)) return { refused: `${shown} is a symlink that leads out of the repository; nothing is linked or written through it` };
  const first = relative(root, real).split(sep)[0];
  if (first && sameEntry(join(root, first), join(root, ".git"))) return { refused: `${shown} leads into .git through a symlink; nothing is linked or written there` };
  if (direct && real !== probe) return { refused: `${shown} is reached through a symlink; links made there would not be kept out of Git, so nothing is linked there` };
  if (!statSync(real).isDirectory()) return { refused: `${shown} is not a folder; nothing is linked or written in it` };
  return { real: join(real, relative(probe, folder)) };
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
    const folder = repoFolder(repo, dir, true);
    if ("refused" in folder) {
      ops.push({ kind: "link", path: dir, status: "conflict", detail: folder.refused });
      continue;
    }
    for (const id of skills) {
      const path = join(repo, dir, id);
      const target = join(ROOT, "skills", id);
      ops.push({ kind: "link", path: relative(repo, path), target, ...linkState(join(folder.real, id), target) });
    }
  }
  for (const agent of agents) {
    if (targets.agents[agent].verified === false) ops.push({ kind: "link", path: targets.agents[agent].dir, status: "skip", detail: `${agent}: confirm the harness reads ${targets.agents[agent].dir} before relying on it` });
  }
  // CLAUDE.md imports AGENTS.md, so one instruction file serves every harness.
  const agentsMd = join(repo, "AGENTS.md");
  const claudeMd = join(repo, "CLAUDE.md");
  if (agents.includes("claude")) {
    const claude = entryKind(claudeMd);
    if (!existsSync(agentsMd)) ops.push({ kind: "claude-md", path: "CLAUDE.md", status: "skip", detail: "no AGENTS.md yet; `agentctl spec block --repo . --apply` writes the loop into it" });
    else if (claude === "symlink") ops.push({ kind: "claude-md", path: "CLAUDE.md", status: "skip", detail: "a symlink; it is never written through" });
    else if (claude === "other") ops.push({ kind: "claude-md", path: "CLAUDE.md", status: "conflict", detail: "not a file; it is left alone" });
    else if (claude === "absent") ops.push({ kind: "claude-md", path: "CLAUDE.md", status: "create", detail: "a CLAUDE.md that imports @AGENTS.md" });
    else if (/^@AGENTS\.md\s*$/mu.test(readFileSync(claudeMd, "utf8"))) ops.push({ kind: "claude-md", path: "CLAUDE.md", status: "present", detail: "already imports @AGENTS.md" });
    else ops.push({ kind: "claude-md", path: "CLAUDE.md", status: "update", detail: "append an @AGENTS.md import" });
  }
  const gitignore = join(repo, ".gitignore");
  const ignore = entryKind(gitignore);
  const here = repoFolder(repo, ".");
  if ("refused" in here) {
    ops.push({ kind: "gitignore", path: ".gitignore", status: "conflict", detail: here.refused });
  } else if (ignore === "symlink" || ignore === "other") {
    // Nothing would keep a new link out of Git, so none is made.
    for (const [index, op] of ops.entries()) {
      if (op.kind === "link" && op.status === "create") ops[index] = { ...op, status: "skip", detail: "not linked: .gitignore cannot keep it out of Git" };
    }
    ops.push({ kind: "gitignore", path: ".gitignore", status: "conflict", detail: ignore === "symlink" ? "a symlink; it is never written through, and no link is made" : "not a file; no link is made" });
  } else {
    const linkPaths = ops.filter((op) => op.kind === "link" && op.status !== "skip" && op.status !== "conflict").map((op) => `/${op.path}`);
    const block = [LINKS_BEGIN, "# Machine-specific links to a CI Agent Sync checkout (agentctl skills link).", ...linkPaths, LINKS_END].join("\n");
    const current = ignore === "file" ? readFileSync(gitignore, "utf8") : "";
    ops.push({ kind: "gitignore", path: ".gitignore", status: current.includes(block) ? "present" : current.includes(LINKS_BEGIN) ? "update" : "create", detail: `${linkPaths.length} link path(s) kept out of Git` });
  }
  if (options.guardrails) {
    const folder = repoFolder(repo, ".claude");
    const settings = "refused" in folder ? "refused" : entryKind(join(folder.real, "settings.json"));
    const byHand = `merge by hand: ${JSON.stringify(GUARDRAILS)}`;
    ops.push("refused" in folder
      ? { kind: "guardrails", path: ".claude/settings.json", status: "conflict", detail: folder.refused }
      : settings === "absent"
        ? { kind: "guardrails", path: ".claude/settings.json", status: "create", detail: "deny edits to gen/**, spec/lock.json and .spec-cache/**; ask before spec accept" }
        : { kind: "guardrails", path: ".claude/settings.json", status: "skip", detail: settings === "symlink" ? `a symlink; it is never written through; ${byHand}` : `exists; ${byHand}` });
  }
  return { repo, agents, skills, ops };
}

function writeGitignore(repo: string, linkPaths: string[]): void {
  const file = join(repo, ".gitignore");
  const kind = entryKind(file);
  if (kind !== "file" && kind !== "absent") return;
  const block = [LINKS_BEGIN, "# Machine-specific links to a CI Agent Sync checkout (agentctl skills link).", ...linkPaths, LINKS_END].join("\n");
  const current = kind === "file" ? readFileSync(file, "utf8") : "";
  const start = current.indexOf(LINKS_BEGIN);
  const end = current.indexOf(LINKS_END);
  const next = start >= 0 && end > start
    ? `${current.slice(0, start)}${block}${current.slice(end + LINKS_END.length)}`
    : `${current}${current && !current.endsWith("\n") ? "\n" : ""}${current ? "\n" : ""}${block}\n`;
  if (next !== current) writeFileSync(file, next, { encoding: "utf8", flag: kind === "absent" ? "wx" : "w" });
}

/**
 * Carry out a plan: only `create` and `update` operations run, and each is checked again
 * first, so nothing is linked or written outside the repository or through a symlink even
 * when the plan is stale. Returns the plan as applied.
 */
export function applyLinks(plan: LinkPlan): LinkOp[] {
  const done: LinkOp[] = [];
  for (const op of plan.ops) {
    const path = join(plan.repo, op.path);
    if (op.kind === "link" && op.status === "create" && op.target) {
      const folder = repoFolder(plan.repo, dirname(op.path), true);
      if ("refused" in folder) {
        done.push({ ...op, status: "conflict", detail: folder.refused });
        continue;
      }
      mkdirSync(folder.real, { recursive: true });
      symlinkSync(op.target, join(folder.real, basename(op.path)), "dir");
      done.push({ ...op, detail: "linked" });
    } else if (op.kind === "claude-md" && op.status === "create") {
      writeFileSync(path, "@AGENTS.md\n", { encoding: "utf8", flag: "wx" });
      done.push({ ...op, detail: "created" });
    } else if (op.kind === "claude-md" && op.status === "update") {
      if (entryKind(path) !== "file") {
        done.push({ ...op, status: "conflict", detail: "no longer a file; it is left alone" });
        continue;
      }
      const current = readFileSync(path, "utf8");
      writeFileSync(path, `${current}${current.endsWith("\n") ? "" : "\n"}\n@AGENTS.md\n`, "utf8");
      done.push({ ...op, detail: "appended @AGENTS.md" });
    } else if (op.kind === "guardrails" && op.status === "create") {
      const folder = repoFolder(plan.repo, ".claude");
      if ("refused" in folder) {
        done.push({ ...op, status: "conflict", detail: folder.refused });
        continue;
      }
      mkdirSync(folder.real, { recursive: true });
      writeFileSync(join(folder.real, "settings.json"), `${JSON.stringify(GUARDRAILS, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
      done.push({ ...op, detail: "created" });
    } else {
      done.push(op);
    }
  }
  const linkPaths = plan.ops.filter((op) => op.kind === "link" && (op.status === "create" || op.status === "present")).map((op) => `/${op.path}`);
  if (plan.ops.some((op) => op.kind === "gitignore" && (op.status === "create" || op.status === "update"))) writeGitignore(plan.repo, linkPaths);
  return done;
}
