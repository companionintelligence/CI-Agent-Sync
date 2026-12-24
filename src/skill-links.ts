// `agentctl skills link`: fan the store's first-party skills out into a project's agent
// folders as symlinks, so every harness in that checkout reads one reviewed copy. It is
// plan-first like `sync`: without --apply it only reports. It never replaces a real file or
// folder, never follows a link it did not make, and keeps every link out of Git.
//
// The files and blocks it writes (CLAUDE.md or its import block, the .gitignore links block,
// the Claude Code guardrails) are recorded in the project's .agent-configs/managed.json (see
// managed-files.ts): a later `agentctl skills upgrade` replaces only what still matches the
// record, so a local edit is never overwritten.
//
// The links are recorded too, with the folder each points at, in .agent-configs/managed.local.json
// (see link-record.ts): a link points into this machine's CI Agent Sync checkout, so that record
// stays out of Git. A link that still points where CI Agent Sync put it is repointed at this
// store's skill when the two differ (it was made from another checkout), a link that points
// anywhere else is a local edit and is left alone, and a link whose skill the store no longer has
// is reported. The .gitignore block never drops a path it listed, so a link left on disk never
// becomes a file Git could commit.
//
// A packaged build (packagedBuild in operations.ts) is replaced by updates, so it links to copies
// of its skills in the state folder instead, which it keeps up to date (linkSourceDir, copySkill).

import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { ROOT, readYaml } from "./core.ts";
import { LINK_RECORD_FILE, readLinkRecord, writeLinkRecord, type LinkEntry, type LinkRecord } from "./link-record.ts";
import { MANIFEST_FILE, applyManaged, currentText, errorCode, findBlock, isRefused, planManaged, readManifest, resolveInRepo, unionSelection, writeManifest, type BlockTarget, type FileTarget, type ManagedOp, type ManagedTarget, type Manifest } from "./managed-files.ts";
import { isWithin, packagedBuild } from "./operations.ts";
import { misplaced } from "./repo-paths.ts";
import { stateDir } from "./run-log.ts";
import { REGISTRY_FILE } from "./spec-registry.ts";
import { BLOCK_BEGIN, BLOCK_END } from "./verification.ts";

export const LINKS_BEGIN = "# agent-sync:links:begin";
export const LINKS_END = "# agent-sync:links:end";
export const IMPORTS_BEGIN = "<!-- agent-sync:imports:begin -->";
export const IMPORTS_END = "<!-- agent-sync:imports:end -->";

/** The templates `skills link` manages. Bump a version whenever its content changes. */
export const LINK_TEMPLATES = {
  claudeMd: { id: "claude-md", version: 1 },
  claudeImport: { id: "claude-md-import", version: 1 },
  gitignore: { id: "gitignore-links", version: 2 },
  guardrails: { id: "claude-guardrails", version: 2 },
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
  /** For a link, this store's skill folder: an absolute path, never sent to the browser. */
  readonly target?: string;
};

/** One link path the plan looked at, and what applying the plan does to the link and its record. */
type LinkStep = {
  readonly path: string;
  readonly skill: string;
  readonly status: LinkStatus;
  readonly detail: string;
  /** This store's skill folder: where a create or an upgrade points the link. */
  readonly to: string;
  /** For an upgrade, where the link points now (its recorded target); checked again before it is repointed. */
  readonly from?: string;
  /** The record entry after applying: undefined leaves it, null drops it. A create or an upgrade sets it only once it succeeds. */
  readonly entry?: LinkEntry | null;
  /** Whether the .gitignore block lists the path: a link CI Agent Sync made, or will make. */
  readonly ignore: boolean;
  /** Not reported: a link already in place outside the selection, recorded quietly. */
  readonly quiet?: boolean;
};

export type LinkPlan = {
  readonly repo: string;
  readonly agents: string[];
  readonly skills: string[];
  /** The skills as asked for; ["all"] follows the store as it gains skills. */
  readonly selection: string[];
  readonly guardrails: boolean;
  readonly ops: LinkOp[];
  readonly steps: LinkStep[];
  readonly managed: ManagedOp[];
  readonly manifest: Manifest;
  readonly record: LinkRecord;
  /** False when the .gitignore links block is kept and does not list the link record, so it is not written. */
  readonly recordable: boolean;
  /** The selection's links not made because nothing would keep them out of Git: the links block is kept and .gitignore does not list them. */
  readonly blocked: string[];
  /** Set when managed.json or managed.local.json cannot be read; then nothing is applied. */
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

/**
 * Why a selection someone typed cannot be linked, or undefined when it can: an empty list or an
 * agent or skill this store does not know. A typo must fail rather than link nothing (or, once
 * recorded, everything).
 */
export function selectionProblem(options: { agents?: string[]; skills?: string[] }): string | undefined {
  const targets = projectLinkTargets();
  if (options.agents !== undefined) {
    const unknown = options.agents.filter((agent) => !Object.hasOwn(targets.agents, agent));
    if (!options.agents.length || unknown.length) return `${unknown.length ? `unknown agent: ${unknown.join(", ")}` : "no agent named"}; choose from ${Object.keys(targets.agents).join(", ")}`;
  }
  if (options.skills !== undefined) {
    const known = firstPartySkillIds();
    const unknown = options.skills.filter((id) => id !== "all" && !known.includes(id));
    if (!options.skills.length || unknown.length) return `${unknown.length ? `unknown skill: ${unknown.join(", ")}` : "no skill named"}; name first-party skills (agentctl skills plan lists them) or all`;
  }
  return undefined;
}

/** Whether an instruction file carries the managed spec workflow block, as `spec block` finds it. */
function hasSpecBlock(text: string): boolean {
  const begin = text.indexOf(BLOCK_BEGIN);
  return begin >= 0 && text.indexOf(BLOCK_END, begin) > begin;
}

/**
 * What to do about a repository with no AGENTS.md for CLAUDE.md to import. `spec block --apply`
 * writes the spec workflow into whichever of AGENTS.md and CLAUDE.md there is, creates AGENTS.md
 * only when there is neither, and needs the registry first.
 */
function noAgentsMd(repo: string, claudeMd: boolean): string {
  const first = existsSync(join(repo, REGISTRY_FILE)) ? "" : "`agentctl spec init --repo . --apply` (the registry comes first), then ";
  return claudeMd
    ? `no AGENTS.md to import, so CLAUDE.md is left as it is: ${first}\`agentctl spec block --repo . --apply\` writes the spec workflow into CLAUDE.md, the only instruction file here. For other agents to read it too, create AGENTS.md and run spec block again`
    : `no AGENTS.md to import yet: ${first}\`agentctl spec block --repo . --apply\` creates it with the spec workflow; then run this again, and CLAUDE.md imports it`;
}

function readIfFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** What is at a link's path: nothing, something that is not a link, or a link and where it resolves. */
type Found = { readonly kind: "absent" } | { readonly kind: "other" } | { readonly kind: "link"; readonly points: string };

function inspect(path: string): Found {
  try {
    if (!lstatSync(path).isSymbolicLink()) return { kind: "other" };
    return { kind: "link", points: resolve(dirname(path), readlinkSync(path)) };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "other" };
  }
}

/** The folder skill links point into: the checkout's skills, or the state folder's copies. */
export function linkSourceDir(): string {
  return packagedBuild() ? join(stateDir(), "skills") : join(ROOT, "skills");
}

/** The files of a skill folder, by path relative to it. */
function skillFiles(dir: string, under = ""): string[] {
  return readdirSync(join(dir, under), { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? skillFiles(dir, join(under, entry.name)) : [join(under, entry.name)]));
}

function sameSkill(from: string, to: string): boolean {
  try {
    const files = skillFiles(from).sort();
    return files.join("\0") === skillFiles(to).sort().join("\0") && files.every((file) => readFileSync(join(from, file)).equals(readFileSync(join(to, file))));
  } catch {
    return false;
  }
}

/**
 * Bring the copy of one of this build's skills that links point at up to date, when links point
 * at copies. Returns the error code when it could not.
 */
function copySkill(skill: string): string | undefined {
  const from = join(ROOT, "skills", skill);
  const to = join(linkSourceDir(), skill);
  if (to === from || sameSkill(from, to)) return undefined;
  const temp = join(dirname(to), `.${skill}.agent-sync-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    for (const file of skillFiles(from)) {
      mkdirSync(dirname(join(temp, file)), { recursive: true });
      copyFileSync(join(from, file), join(temp, file));
    }
    rmSync(to, { recursive: true, force: true });
    renameSync(temp, to);
    return undefined;
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    // Another process may have copied it meanwhile.
    return sameSkill(from, to) ? undefined : errorCode(error);
  }
}

/** Names of the links in one agent folder that point at this store's skill of the same name. */
function linksIntoStore(repo: string, dir: string): string[] {
  // A packaged build's links point at the copies; a link into the build itself is found too.
  const folders = [resolve(linkSourceDir()), resolve(ROOT, "skills")];
  if (misplaced(repo, dir)) return [];
  try {
    return readdirSync(join(repo, dir), { withFileTypes: true })
      .filter((entry) => entry.isSymbolicLink())
      .map((entry) => entry.name)
      .filter((name) => {
        const found = inspect(join(repo, dir, name));
        return found.kind === "link" && folders.includes(dirname(found.points)) && basename(found.points) === name;
      })
      .sort();
  } catch {
    return [];
  }
}

/** Plan one link path against what is there and what the record says CI Agent Sync made. */
function planLinkAt(repo: string, rel: string, skill: string, wanted: boolean, known: boolean, recorded: LinkEntry | undefined): LinkStep | undefined {
  const to = join(linkSourceDir(), skill);
  const own = join(ROOT, "skills", skill);
  const step = (status: LinkStatus, detail: string, extra: Partial<LinkStep> = {}): LinkStep => ({ path: rel, skill, status, detail, to, ignore: false, ...extra });
  const dropped = recorded ? { entry: null } : {};
  const stale = `this store no longer has the ${skill} skill; remove the link when you are done with it (rm ${rel}), and .gitignore keeps listing it`;
  // A folder that leads out of the repository or into .git is not looked into, and nothing is
  // linked through any symlinked folder: .gitignore names a link by its plain path.
  const where = resolveInRepo(repo, rel, { link: true, direct: true });
  if (typeof where !== "string") {
    if (wanted) return step("kept", `${where.problem}; nothing linked`);
    return recorded ? step("skip", `${where.problem}; left alone`) : undefined;
  }
  const found = inspect(where);
  if (found.kind === "absent") {
    if (!wanted) return recorded ? step("skip", "no longer here; dropped from the link record", { entry: null }) : undefined;
    return step("create", to === own ? `link to this store's skills/${skill}` : `link to the state folder's copy of this store's skills/${skill}`, { entry: { skill, target: to }, ignore: true });
  }
  if (found.kind === "other") {
    if (wanted) return step("kept", "something other than a link is here; it is left alone", dropped);
    return recorded ? step("skip", "replaced by something other than a link; left alone and dropped from the link record", { entry: null }) : undefined;
  }
  if (found.points === resolve(to)) {
    if (!known) return step("skip", stale, { ignore: true });
    return step("present", "already linked", { ignore: true, quiet: !wanted, ...(recorded?.skill === skill && recorded.target === to ? {} : { entry: { skill, target: to } }) });
  }
  if (to !== own && found.points === resolve(own)) {
    if (!known) return step("skip", stale, { ignore: true });
    return step("upgrade", `linked into the installed CI Agent Sync, which an update replaces; repoint it to the state folder's copy of skills/${skill}`, { from: found.points, entry: { skill, target: to }, ignore: true });
  }
  if (recorded && found.points === resolve(recorded.target)) {
    if (!known) return step("skip", `${stale} (it still points at the checkout it was linked from)`, { ignore: true });
    return step("upgrade", `linked from another checkout of CI Agent Sync and unchanged since; repoint it to this store's skills/${skill}`, { from: found.points, entry: { skill, target: to }, ignore: true });
  }
  // A link CI Agent Sync recorded stays in .gitignore wherever it points now.
  if (wanted) {
    return step("kept", recorded
      ? "points somewhere other than where CI Agent Sync put it, so it was changed here; it is left alone and dropped from the link record"
      : "links somewhere other than this store's skill, and CI Agent Sync did not record making it; it is left alone", { ...dropped, ignore: Boolean(recorded) });
  }
  return recorded ? step("skip", "relinked by hand; left alone and dropped from the link record", { entry: null, ignore: true }) : undefined;
}

/**
 * The guardrails a Claude Code project gets: generated code and the sign-off ledger are not
 * edited by hand, and a command that signs specs off asks first. A rule matches a command by
 * how it starts, so there is one for every installed spelling of `spec accept`: both names, from
 * PATH or this checkout's bin/, and the short `accept`. `agentctl` written again as the first
 * word reaches the same commands where a name passes it on.
 */
export const GUARDRAILS = {
  permissions: {
    deny: ["Edit(gen/**)", "Write(gen/**)", "Edit(spec/lock.json)", "Write(spec/lock.json)", "Edit(.spec-cache/**)", "Write(.spec-cache/**)"],
    ask: [
      "Bash(agentctl spec accept:*)", "Bash(./bin/agentctl spec accept:*)",
      "Bash(agentctl accept:*)", "Bash(./bin/agentctl accept:*)",
      "Bash(agent-sync spec accept:*)", "Bash(./bin/agent-sync spec accept:*)",
      "Bash(agent-sync accept:*)", "Bash(./bin/agent-sync accept:*)",
      "Bash(agentctl agentctl:*)", "Bash(agent-sync agentctl:*)", "Bash(./bin/agent-sync agentctl:*)",
    ],
  },
};

/** The guardrails as version 1 wrote them, before .agent-configs/managed.json recorded what was written. */
const GUARDRAILS_V1 = `${JSON.stringify({
  permissions: {
    deny: ["Edit(gen/**)", "Write(gen/**)", "Edit(spec/lock.json)", "Write(spec/lock.json)", "Edit(.spec-cache/**)", "Write(.spec-cache/**)"],
    ask: ["Bash(agentctl spec accept:*)", "Bash(./bin/agentctl spec accept:*)"],
  },
}, null, 2)}\n`;

function guardrailsTarget(): FileTarget {
  return { kind: "file", path: ".claude/settings.json", template: LINK_TEMPLATES.guardrails.id, version: LINK_TEMPLATES.guardrails.version, content: `${JSON.stringify(GUARDRAILS, null, 2)}\n`, earlier: [GUARDRAILS_V1], ownSymlink: true };
}

/** Whether the project's guardrails are still exactly as version 1 wrote them, recorded or not. */
export function hasFirstGuardrails(repo: string): boolean {
  const text = currentText(repo, guardrailsTarget());
  return typeof text === "string" && text.replace(/\r\n/gu, "\n") === GUARDRAILS_V1;
}

export function gitignoreBlock(ignorePaths: ReadonlyArray<string>): string {
  return [LINKS_BEGIN, "# Machine-specific links to a CI Agent Sync checkout, and their record (agentctl skills link).", ...ignorePaths, LINKS_END].join("\n");
}

function linksBlock(content: string): BlockTarget {
  return { kind: "block", path: ".gitignore", block: "agent-sync:links", begin: LINKS_BEGIN, end: LINKS_END, template: LINK_TEMPLATES.gitignore.id, version: LINK_TEMPLATES.gitignore.version, content, earlier: isFirstLinksBlock };
}

/** The line version 1 of the links block opened with, before there was a record of links. */
const LINKS_V1_COMMENT = "# Machine-specific links to a CI Agent Sync checkout (agentctl skills link).";

const unique = (items: ReadonlyArray<string>): string[] => [...new Set(items)];
const ignoreLine = (path: string): string => `/${path.split("\\").join("/")}`;

/**
 * Whether a links block is as version 1 wrote it: its comment, then only paths of skill links.
 * On Windows version 1 wrote those paths with backslashes.
 */
function isFirstLinksBlock(block: string): boolean {
  const lines = block.split("\n");
  const dirs = unique(Object.values(projectLinkTargets().agents).map((config) => config.dir));
  const isLink = (line: string) => dirs.some((dir) => line.startsWith(`/${dir}/`) && /^[a-z0-9][a-z0-9-]*$/u.test(line.slice(dir.length + 2)));
  return lines[0] === LINKS_BEGIN && lines[1] === LINKS_V1_COMMENT && lines.at(-1) === LINKS_END && lines.slice(2, -1).every((line) => isLink(line.split("\\").join("/")));
}

/** Whether the project's .gitignore links block is still exactly as version 1 wrote it. */
export function hasFirstLinksBlock(repo: string): boolean {
  const text = currentText(repo, linksBlock(""));
  return typeof text === "string" && isFirstLinksBlock(text.replace(/\r\n/gu, "\n"));
}

/** Whether the project's .gitignore is a symlink, which Git does not read: it keeps nothing out of Git. */
function gitignoreIsLink(repo: string): boolean {
  try {
    return lstatSync(join(repo, ".gitignore")).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The project's .gitignore as Git reads it: a symlinked one reads as absent. */
function gitignoreText(repo: string): string | null {
  return gitignoreIsLink(repo) ? null : readIfFile(join(repo, ".gitignore"));
}

const SYMLINKED_GITIGNORE = ".gitignore is a symlink, which Git does not read";

/** The paths the .gitignore links block lists now, as lines (version 1's with forward slashes). */
function listedPaths(repo: string): string[] {
  const text = gitignoreText(repo);
  const found = text === null ? "absent" : findBlock(text, linksBlock(""));
  if (typeof found !== "object") return [];
  const paths = found.text.split(/\r?\n/u).map((line) => line.trim()).filter((line) => /^\/[^\s#]/u.test(line));
  return isFirstLinksBlock(found.text.replace(/\r\n/gu, "\n")) ? paths.map((line) => ignoreLine(line.slice(1))) : paths;
}

function gitignoreLines(repo: string): Set<string> {
  return new Set((gitignoreText(repo) ?? "").split(/\r?\n/u).map((line) => line.trim().replace(/\/$/u, "")));
}

const covers = (lines: ReadonlySet<string>, path: string): boolean => lines.has(ignoreLine(path)) || lines.has(path);

/**
 * Plan the links for one project. Writes nothing in it (a packaged build refreshes the copies its
 * links read). An agent or skill list left undefined is the default (the default agents, every
 * skill); an empty list links nothing.
 */
export function planLinks(repoDir: string, options: { agents?: string[]; skills?: string[]; guardrails?: boolean } = {}): LinkPlan {
  const repo = resolve(repoDir);
  const { manifest, problem: manifestProblem } = readManifest(repo);
  const { record, problem: recordProblem } = readLinkRecord(repo);
  const self = packagedBuild() && isWithin(repo, ROOT) ? "this is the installed CI Agent Sync, which an update replaces; link skills into your own projects" : undefined;
  const problem = manifestProblem ?? recordProblem ?? self;
  const targets = projectLinkTargets();
  // Own keys only: `constructor` or `__proto__` is no agent, though every object answers to it.
  const agents = unique(options.agents ?? targets.default_agents).filter((agent) => Object.hasOwn(targets.agents, agent));
  const known = firstPartySkillIds();
  const all = options.skills === undefined || options.skills.includes("all");
  const skills = all ? known : unique(options.skills!).filter((id) => known.includes(id));
  const ops: LinkOp[] = [];
  if (manifestProblem) ops.push({ kind: "managed", path: MANIFEST_FILE, status: "kept", detail: `${manifestProblem}; nothing will be written` });
  if (recordProblem) ops.push({ kind: "managed", path: LINK_RECORD_FILE, status: "kept", detail: `${recordProblem}; nothing will be written` });
  if (self) ops.push({ kind: "managed", path: MANIFEST_FILE, status: "kept", detail: `${self}; nothing will be written` });

  // The selection's links first, then every link the record holds or that points into this
  // store from any agent folder, so none is forgotten when the selection or the store changes.
  let steps: LinkStep[] = [];
  const seen = new Set<string>();
  const visit = (rel: string, skill: string, wanted: boolean) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const step = planLinkAt(repo, rel, skill, wanted, known.includes(skill), record.links[rel]);
    if (step) steps.push(step);
  };
  for (const dir of unique(agents.map((agent) => targets.agents[agent].dir))) for (const id of skills) visit(`${dir}/${id}`, id, true);
  for (const rel of Object.keys(record.links).sort()) visit(rel, record.links[rel].skill, false);
  for (const dir of unique(Object.values(targets.agents).map((config) => config.dir))) for (const name of linksIntoStore(repo, dir)) visit(`${dir}/${name}`, name, false);
  // An update of a packaged build reaches the skills its links already read.
  for (const step of steps) if (step.status === "present") copySkill(step.skill);

  const managedTargets: ManagedTarget[] = [];
  const kindOf = new Map<string, LinkOp["kind"]>();
  const manage = (kind: LinkOp["kind"], target: ManagedTarget) => {
    managedTargets.push(target);
    kindOf.set(target.path, kind);
  };

  // CLAUDE.md imports AGENTS.md, so one instruction file serves every harness. A CLAUDE.md the
  // person wrote gets a marked import block appended, never a rewrite. Once recorded, it stays
  // in the plan, so an upgrade reaches it. A CLAUDE.md that carries the spec workflow block
  // (`spec block` writes it into AGENTS.md and CLAUDE.md alike) gets no new import: Claude would
  // read that block twice.
  if (agents.includes("claude") || manifest.managed["CLAUDE.md"] || manifest.managed["CLAUDE.md#agent-sync:imports"]) {
    const text = readIfFile(join(repo, "CLAUDE.md"));
    const wholeFile = { kind: "file", path: "CLAUDE.md", template: LINK_TEMPLATES.claudeMd.id, version: LINK_TEMPLATES.claudeMd.version, content: "@AGENTS.md\n", ownSymlink: true } as const;
    const importBlock = { kind: "block", path: "CLAUDE.md", block: "agent-sync:imports", begin: IMPORTS_BEGIN, end: IMPORTS_END, template: LINK_TEMPLATES.claudeImport.id, version: LINK_TEMPLATES.claudeImport.version, content: [IMPORTS_BEGIN, "@AGENTS.md", IMPORTS_END].join("\n"), ownSymlink: true } as const;
    const imported = Boolean(manifest.managed["CLAUDE.md#agent-sync:imports"]) || (text?.includes(IMPORTS_BEGIN) ?? false);
    if (!existsSync(join(repo, "AGENTS.md"))) ops.push({ kind: "claude-md", path: "CLAUDE.md", status: "skip", detail: noAgentsMd(repo, text !== null) });
    else if (text === null || text === wholeFile.content || manifest.managed["CLAUDE.md"]) manage("claude-md", wholeFile);
    else if (!imported && hasSpecBlock(text) && inspect(join(repo, "CLAUDE.md")).kind !== "link") ops.push({ kind: "claude-md", path: "CLAUDE.md", status: "skip", detail: "already carries the spec workflow block that AGENTS.md holds (`agentctl spec block` writes it into both), so an @AGENTS.md import would give Claude those instructions twice; nothing added" });
    else if (imported || !/^@AGENTS\.md\s*$/mu.test(text)) manage("claude-md", importBlock);
    else ops.push({ kind: "claude-md", path: "CLAUDE.md", status: "present", detail: "already imports @AGENTS.md (your own line; not managed)" });
  }

  // Every link CI Agent Sync made or will make is machine-specific, and so is the link record.
  // A path the block lists stays listed, so a link on any machine never shows up in Git.
  const ignored = unique([...listedPaths(repo), ...steps.filter((step) => step.ignore).map((step) => ignoreLine(step.path)), ignoreLine(LINK_RECORD_FILE)]).sort();
  manage("gitignore", linksBlock(gitignoreBlock(ignored)));

  // Once the guardrails file is managed, or while it is as version 1 wrote it, it stays in the
  // plan, so an upgrade reaches it.
  const guardrails = Boolean(options.guardrails) || Boolean(manifest.managed[".claude/settings.json"]) || hasFirstGuardrails(repo);
  if (guardrails) manage("guardrails", guardrailsTarget());

  const managed = planManaged(repo, managedTargets, manifest, { hint: (path) => `agentctl skills upgrade --repo . --diff ${path}` });

  // A link is never made, and the record never written, while the block that keeps them out of
  // Git is not ours to change and .gitignore does not list them some other way.
  let recordable = true;
  const blocked: string[] = [];
  const symlinked = gitignoreIsLink(repo);
  if (managed.some((op) => op.target.path === ".gitignore" && op.status === "kept")) {
    const lines = gitignoreLines(repo);
    steps = steps.map((step) => {
      if (step.status !== "create" || covers(lines, step.path)) return step;
      blocked.push(step.path);
      const detail = symlinked
        ? `not linked: ${SYMLINKED_GITIGNORE}, so nothing would keep this machine-specific link out of Git`
        : `not linked while the .gitignore links block is kept: add ${ignoreLine(step.path)} to .gitignore first, so this machine-specific link stays out of Git`;
      return { ...step, status: "kept", detail, entry: undefined };
    });
    recordable = covers(lines, LINK_RECORD_FILE);
  }

  for (const step of steps) if (!step.quiet) ops.push({ kind: "link", path: step.path, status: step.status, detail: step.detail, target: step.to });
  for (const agent of agents) {
    if (targets.agents[agent].verified === false) ops.push({ kind: "link", path: targets.agents[agent].dir, status: "skip", detail: `${agent}: confirm the harness reads ${targets.agents[agent].dir} before relying on it` });
  }
  if (!recordable && steps.some((step) => step.entry !== undefined)) {
    ops.push({ kind: "managed", path: LINK_RECORD_FILE, status: "skip", detail: symlinked ? `not written: ${SYMLINKED_GITIGNORE}, so nothing would keep the link record out of Git` : `not written while .gitignore does not list ${ignoreLine(LINK_RECORD_FILE)}; add it, so a later run can tell these links were made here` });
  }
  for (const op of managed) {
    const kind = kindOf.get(op.target.path) ?? "managed";
    let detail = op.detail;
    if (kind === "gitignore" && op.status !== "kept") detail = `${detail}; ${ignored.length - 1} link path(s) and the link record kept out of Git`;
    if (kind === "gitignore" && op.status === "kept" && symlinked) detail = `${SYMLINKED_GITIGNORE}, so it keeps nothing out of Git: replace it with a file to link skills here. Nothing written`;
    if (kind === "guardrails" && op.status === "kept" && (op.ownLink || !isRefused(op)) && !manifest.managed[op.key]) detail = `${detail}. To merge by hand: ${JSON.stringify(GUARDRAILS)}`;
    ops.push({ kind, path: op.target.path, status: op.status, detail });
  }
  return { repo, agents, skills, selection: all ? ["all"] : skills, guardrails, ops, steps, managed, manifest, record, recordable, blocked, ...(problem ? { problem } : {}) };
}

/** Point an existing link somewhere else in one step: a new link at a temporary name renamed over it. */
function repoint(path: string, from: string, to: string): { status: LinkStatus; detail: string } {
  const now = inspect(path);
  if (now.kind !== "link" || now.points !== from) return { status: "kept", detail: "changed after the plan was made; left alone (run the command again)" };
  const temp = join(dirname(path), `.${basename(path)}.agent-sync-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    symlinkSync(to, temp, "dir");
    renameSync(temp, path);
    return { status: "upgrade", detail: "repointed to this store's skill" };
  } catch (error) {
    rmSync(temp, { force: true });
    return { status: "kept", detail: `not repointed (${errorCode(error)}); the link is left as it was` };
  }
}

function makeLink(repo: string, step: LinkStep): { status: LinkStatus; detail: string } {
  const path = resolveInRepo(repo, step.path, { link: true, direct: true });
  if (typeof path !== "string") return { status: "kept", detail: `${path.problem}; nothing linked` };
  const uncopied = copySkill(step.skill);
  if (uncopied) return { status: "kept", detail: `not linked: the skill could not be copied to the state folder (${uncopied})` };
  if (step.status === "upgrade") return repoint(path, step.from!, step.to);
  try {
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(step.to, path, "dir");
    return { status: "create", detail: "linked" };
  } catch (error) {
    return { status: "kept", detail: `not linked (${errorCode(error)}); whatever is there is left alone` };
  }
}

/**
 * The files of a plan that belong in Git: the managed files it writes and the manifest. The
 * links and their record are machine-specific, and the .gitignore block keeps them out.
 */
export function committedFiles(plan: LinkPlan): string[] {
  return unique([...plan.managed.map((op) => op.target.path), MANIFEST_FILE]);
}

/**
 * Carry out a plan. The managed files go first, so the .gitignore block lists a link before it
 * is made; a link it does not cover is not made. Then the links are made or repointed, and the
 * link record and the manifest save what was done (the manifest also the selection, so `skills
 * upgrade` plans the same links again). Kept and skipped operations change nothing, and with a
 * problem reading either record nothing at all is written. Returns the operations as applied.
 */
export function applyLinks(plan: LinkPlan): LinkOp[] {
  if (plan.problem) return plan.ops.map((op) => (op.status === "create" || op.status === "upgrade" ? { ...op, status: "kept" as const, detail: `${plan.problem}; nothing written` } : op));
  const manifest = plan.manifest;
  const written = new Map(applyManaged(plan.repo, plan.managed, manifest).map((op) => [op.target.path, op]));
  const block = written.get(".gitignore");
  const blockInPlace = block !== undefined && block.status !== "kept";
  const lines = blockInPlace ? new Set<string>() : gitignoreLines(plan.repo);
  const covered = (path: string) => blockInPlace || covers(lines, path);

  const record = plan.record;
  const linked = new Map<string, LinkOp>();
  let recordChanged = false;
  for (const step of plan.steps) {
    let entry = step.entry;
    if (step.status === "create" || step.status === "upgrade") {
      const outcome = covered(step.path)
        ? makeLink(plan.repo, step)
        : { status: "kept" as const, detail: `not linked: .gitignore does not list ${ignoreLine(step.path)}, and this machine-specific link has to stay out of Git` };
      if (outcome.status !== step.status) entry = undefined;
      linked.set(step.path, { kind: "link", path: step.path, status: outcome.status, detail: outcome.detail, target: step.to });
    }
    if (entry === null && record.links[step.path]) {
      delete record.links[step.path];
      recordChanged = true;
    } else if (entry) {
      record.links[step.path] = entry;
      recordChanged = true;
    }
  }

  const extra: LinkOp[] = [];
  if (covered(LINK_RECORD_FILE)) {
    try {
      writeLinkRecord(plan.repo, record);
    } catch (error) {
      extra.push({ kind: "managed", path: LINK_RECORD_FILE, status: "kept", detail: `${error instanceof Error ? error.message : "not written"}; a later run cannot tell these links were made here` });
    }
  } else if (recordChanged && plan.recordable) {
    extra.push({ kind: "managed", path: LINK_RECORD_FILE, status: "skip", detail: `not written: the .gitignore links block was not written, and .gitignore does not list ${ignoreLine(LINK_RECORD_FILE)}` });
  }

  manifest.skills_link = unionSelection(manifest.skills_link, { agents: plan.agents, skills: plan.selection, guardrails: plan.guardrails });
  const done = plan.ops.map((op) => {
    if (op.kind === "link") return linked.get(op.path) ?? op;
    const result = op.status === "skip" ? undefined : written.get(op.path);
    // Nothing written (kept or already present): the plan's fuller detail stands.
    return !result || (result.status === op.status && (op.status === "kept" || op.status === "present")) ? op : { ...op, status: result.status, detail: result.detail };
  });
  try {
    writeManifest(plan.repo, manifest);
  } catch (error) {
    extra.push({ kind: "managed", path: MANIFEST_FILE, status: "kept", detail: `${error instanceof Error ? error.message : "not written"}; the next upgrade cannot tell these files are unedited` });
  }
  return [...done, ...extra];
}
