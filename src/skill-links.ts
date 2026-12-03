// `agentctl skills link`: fan the store's first-party skills out into a project's agent
// folders as symlinks, so every harness in that checkout reads one reviewed copy. It is
// plan-first like `sync`: without --apply it only reports. It never replaces a real file or
// folder, never follows a link it did not make, and keeps every link out of Git.
//
// The files and blocks it writes (CLAUDE.md or its import block, the .gitignore links block,
// the Claude Code guardrails) are recorded in the project's .agent-configs/managed.json (see
// managed-files.ts): a later `agentctl skills upgrade` replaces only what still matches the
// record, so a local edit is never overwritten.

import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { ROOT, readYaml } from "./core.ts";
import { MANIFEST_FILE, applyManaged, planManaged, readManifest, resolveInRepo, writeManifest, type LinkSelection, type ManagedOp, type ManagedTarget, type Manifest } from "./managed-files.ts";

export const LINKS_BEGIN = "# agent-sync:links:begin";
export const LINKS_END = "# agent-sync:links:end";
export const IMPORTS_BEGIN = "<!-- agent-sync:imports:begin -->";
export const IMPORTS_END = "<!-- agent-sync:imports:end -->";

/** The templates `skills link` manages. Bump a version whenever its content changes. */
export const LINK_TEMPLATES = {
  claudeMd: { id: "claude-md", version: 1 },
  claudeImport: { id: "claude-md-import", version: 1 },
  gitignore: { id: "gitignore-links", version: 1 },
  guardrails: { id: "claude-guardrails", version: 1 },
} as const;
const LINK_TEMPLATE_IDS = new Set<string>(Object.values(LINK_TEMPLATES).map((template) => template.id));

/** Whether a manifest record belongs to `skills link`, so `skills upgrade` plans it with the links. */
export function isLinkTemplate(template: string): boolean {
  return LINK_TEMPLATE_IDS.has(template);
}

export type LinkStatus = "create" | "present" | "upgrade" | "kept" | "skip";

export type LinkOp = {
  readonly kind: "link" | "claude-md" | "gitignore" | "guardrails" | "workflow" | "managed";
  readonly path: string;
  readonly status: LinkStatus;
  readonly detail: string;
  readonly target?: string;
};

export type LinkPlan = {
  readonly repo: string;
  readonly agents: string[];
  readonly skills: string[];
  /** The skills as asked for; ["all"] follows the store as it gains skills. */
  readonly selection: string[];
  readonly guardrails: boolean;
  readonly ops: LinkOp[];
  readonly managed: ManagedOp[];
  readonly manifest: Manifest;
  /** Set when .agent-configs/managed.json cannot be read; then nothing is applied. */
  readonly problem?: string;
};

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
    return { status: "create", detail: `link to this store's ${relative(ROOT, target).split("\\").join("/")}` };
  }
  if (!stat.isSymbolicLink()) return { status: "kept", detail: "a real file or folder is here; it is left alone" };
  const current = resolve(dirname(path), readlinkSync(path));
  return current === resolve(target) ? { status: "present", detail: "already linked" } : { status: "kept", detail: "links somewhere other than this store's skill; it is left alone" };
}

/** Whether path is a symlink to this store's skill of that id: a link `skills link` made. */
function linksIntoStore(path: string, id: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink() && resolve(dirname(path), readlinkSync(path)) === resolve(ROOT, "skills", id);
  } catch {
    return false;
  }
}

function readIfFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** The guardrails a Claude Code project gets: generated code and the sign-off ledger are not edited by hand. */
export const GUARDRAILS = {
  permissions: {
    deny: ["Edit(gen/**)", "Write(gen/**)", "Edit(spec/lock.json)", "Write(spec/lock.json)", "Edit(.spec-cache/**)", "Write(.spec-cache/**)"],
    ask: ["Bash(agentctl spec accept:*)", "Bash(./bin/agentctl spec accept:*)"],
  },
};

export function gitignoreBlock(ignorePaths: ReadonlyArray<string>): string {
  return [LINKS_BEGIN, "# Machine-specific links to a CI Agent Sync checkout (agentctl skills link).", ...ignorePaths, LINKS_END].join("\n");
}

const unique = (items: ReadonlyArray<string>): string[] => [...new Set(items)];
const ignoreLine = (path: string): string => `/${path.split("\\").join("/")}`;

/** Plan the links for one project. Reads only. */
export function planLinks(repoDir: string, options: { agents?: string[]; skills?: string[]; guardrails?: boolean } = {}): LinkPlan {
  const repo = resolve(repoDir);
  const { manifest, problem } = readManifest(repo);
  const targets = projectLinkTargets();
  const agents = (options.agents?.length ? options.agents : targets.default_agents).filter((agent) => targets.agents[agent]);
  const known = firstPartySkillIds();
  const all = !options.skills?.length || options.skills.includes("all");
  const skills = all ? known : options.skills!.filter((id) => known.includes(id));
  const ops: LinkOp[] = [];
  if (problem) ops.push({ kind: "managed", path: MANIFEST_FILE, status: "kept", detail: `${problem}; nothing will be written` });
  for (const dir of unique(agents.map((agent) => targets.agents[agent].dir))) {
    for (const id of skills) {
      const path = join(repo, dir, id);
      const target = join(ROOT, "skills", id);
      ops.push({ kind: "link", path: relative(repo, path), target, ...linkState(path, target) });
    }
  }
  for (const agent of agents) {
    if (targets.agents[agent].verified === false) ops.push({ kind: "link", path: targets.agents[agent].dir, status: "skip", detail: `${agent}: confirm the harness reads ${targets.agents[agent].dir} before relying on it` });
  }

  const managedTargets: ManagedTarget[] = [];
  const kindOf = new Map<string, LinkOp["kind"]>();
  const manage = (kind: LinkOp["kind"], target: ManagedTarget) => {
    managedTargets.push(target);
    kindOf.set(target.path, kind);
  };

  // CLAUDE.md imports AGENTS.md, so one instruction file serves every harness. A CLAUDE.md the
  // person wrote gets a marked import block appended, never a rewrite.
  if (agents.includes("claude")) {
    const text = readIfFile(join(repo, "CLAUDE.md"));
    const wholeFile = { kind: "file", path: "CLAUDE.md", template: LINK_TEMPLATES.claudeMd.id, version: LINK_TEMPLATES.claudeMd.version, content: "@AGENTS.md\n" } as const;
    const importBlock = { kind: "block", path: "CLAUDE.md", block: "agent-sync:imports", begin: IMPORTS_BEGIN, end: IMPORTS_END, template: LINK_TEMPLATES.claudeImport.id, version: LINK_TEMPLATES.claudeImport.version, content: [IMPORTS_BEGIN, "@AGENTS.md", IMPORTS_END].join("\n") } as const;
    if (!existsSync(join(repo, "AGENTS.md"))) ops.push({ kind: "claude-md", path: "CLAUDE.md", status: "skip", detail: "no AGENTS.md yet; `agentctl spec block --repo . --apply` writes the loop into it" });
    else if (text === null || text === wholeFile.content || manifest.managed["CLAUDE.md"]) manage("claude-md", wholeFile);
    else if (manifest.managed["CLAUDE.md#agent-sync:imports"] || text.includes(IMPORTS_BEGIN) || !/^@AGENTS\.md\s*$/mu.test(text)) manage("claude-md", importBlock);
    else ops.push({ kind: "claude-md", path: "CLAUDE.md", status: "present", detail: "already imports @AGENTS.md (your own line; not managed)" });
  }

  // Every link into this store is machine-specific, ones an earlier run made for other agents
  // included, so the block lists them all.
  const ignorePaths = ops.filter((op) => op.kind === "link" && (op.status === "create" || op.status === "present")).map((op) => ignoreLine(op.path));
  for (const config of Object.values(targets.agents)) {
    for (const id of known) if (linksIntoStore(join(repo, config.dir, id), id)) ignorePaths.push(ignoreLine(relative(repo, join(repo, config.dir, id))));
  }
  const ignored = unique(ignorePaths);
  manage("gitignore", { kind: "block", path: ".gitignore", block: "agent-sync:links", begin: LINKS_BEGIN, end: LINKS_END, template: LINK_TEMPLATES.gitignore.id, version: LINK_TEMPLATES.gitignore.version, content: gitignoreBlock(ignored) });

  // Once the guardrails file is managed it stays in the plan, so an upgrade reaches it.
  const guardrails = Boolean(options.guardrails) || Boolean(manifest.managed[".claude/settings.json"]);
  if (guardrails) manage("guardrails", { kind: "file", path: ".claude/settings.json", template: LINK_TEMPLATES.guardrails.id, version: LINK_TEMPLATES.guardrails.version, content: `${JSON.stringify(GUARDRAILS, null, 2)}\n` });

  const managed = planManaged(repo, managedTargets, manifest, { hint: (path) => `agentctl skills upgrade --repo . --diff ${path}` });
  for (const op of managed) {
    const kind = kindOf.get(op.target.path) ?? "managed";
    let detail = op.detail;
    if (kind === "gitignore" && op.status !== "kept") detail = `${detail}; ${ignored.length} link path(s) kept out of Git`;
    if (kind === "guardrails" && op.status === "kept" && !manifest.managed[op.key]) detail = `${detail}. To merge by hand: ${JSON.stringify(GUARDRAILS)}`;
    ops.push({ kind, path: op.target.path, status: op.status, detail });
  }

  // A link is never made while the block that keeps it out of Git is not ours to change.
  if (managed.some((op) => op.target.path === ".gitignore" && op.status === "kept")) {
    const lines = new Set((readIfFile(join(repo, ".gitignore")) ?? "").split(/\r?\n/u).map((line) => line.trim().replace(/\/$/u, "")));
    for (const [index, op] of ops.entries()) {
      const line = ignoreLine(op.path);
      if (op.kind === "link" && op.status === "create" && !lines.has(line) && !lines.has(line.slice(1))) {
        ops[index] = { ...op, status: "kept", detail: `not linked while the .gitignore links block is kept: add ${line} to .gitignore first, so this machine-specific link stays out of Git` };
      }
    }
  }
  return { repo, agents, skills, selection: all ? ["all"] : skills, guardrails, ops, managed, manifest, ...(problem ? { problem } : {}) };
}

/** The selection to record: everything linked so far, so `skills upgrade` keeps all of it current. */
function mergedSelection(previous: LinkSelection | undefined, plan: LinkPlan): LinkSelection {
  const skills = previous?.skills.includes("all") || plan.selection.includes("all") ? ["all"] : unique([...(previous?.skills ?? []), ...plan.selection]);
  return { agents: unique([...(previous?.agents ?? []), ...plan.agents]), skills, guardrails: Boolean(previous?.guardrails) || plan.guardrails };
}

/**
 * Carry out a plan: links are made, managed files are created or upgraded, and the manifest
 * records what was written and what was linked. Kept and skipped operations change nothing,
 * and with a manifest problem nothing at all is written. Returns the operations as applied.
 */
export function applyLinks(plan: LinkPlan): LinkOp[] {
  if (plan.problem) return plan.ops.map((op) => (op.status === "create" || op.status === "upgrade" ? { ...op, status: "kept" as const, detail: `${plan.problem}; nothing written` } : op));
  const linked = new Map<string, LinkOp>();
  for (const op of plan.ops) {
    if (op.kind !== "link" || op.status !== "create" || !op.target) continue;
    const path = resolveInRepo(plan.repo, op.path);
    if (typeof path !== "string") {
      linked.set(op.path, { ...op, status: "kept", detail: `${path.problem}; nothing linked` });
      continue;
    }
    try {
      mkdirSync(dirname(path), { recursive: true });
      symlinkSync(op.target, path, "dir");
      linked.set(op.path, { ...op, detail: "linked" });
    } catch (error) {
      linked.set(op.path, { ...op, status: "kept", detail: `not linked (${(error as NodeJS.ErrnoException).code ?? "error"}); whatever is there is left alone` });
    }
  }
  const manifest = plan.manifest;
  const written = new Map(applyManaged(plan.repo, plan.managed, manifest).map((op) => [op.target.path, op]));
  manifest.skills_link = mergedSelection(manifest.skills_link, plan);
  const done = plan.ops.map((op) => {
    if (op.kind === "link") return linked.get(op.path) ?? op;
    const result = op.status === "skip" ? undefined : written.get(op.path);
    // Nothing written (kept or already present): the plan's fuller detail stands.
    return !result || (result.status === op.status && (op.status === "kept" || op.status === "present")) ? op : { ...op, status: result.status, detail: result.detail };
  });
  try {
    writeManifest(plan.repo, manifest);
  } catch (error) {
    done.push({ kind: "managed", path: MANIFEST_FILE, status: "kept", detail: `not written (${error instanceof Error ? error.message : String(error)}); the next upgrade cannot tell these files are unedited` });
  }
  return done;
}
