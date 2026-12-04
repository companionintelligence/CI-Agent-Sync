// `agentctl worktrees`: which agent made each git worktree of a repository, and why.
//
//   list     every worktree git knows, joined with the registry; unregistered and missing
//            ones are marked
//   add      `git worktree add` on a new branch, then record who made it and why
//   record   record a worktree that was made another way
//   forget   drop one entry; the worktree stays
//   prune    drop the entries whose folder is gone; no worktree or branch is deleted
//
// The registry is <git common dir>/ci-agent-sync/worktrees.json, so every worktree of a
// repository shares it and it is never committed. Neither it nor its folder or lock file is
// read or written through a symbolic link. Each change is made under a lock file and
// written to a temporary file that is renamed into place, so two agents recording at once
// both keep their entries. A change rewrites only the entries it adds, replaces or drops:
// fields and entries this version does not read are written back as they were. Git runs
// without a shell and with a time limit; the console's listing runs it without blocking the
// server.

import { randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { runCommand, runCommandAsync, safeDetail, type CommandResult } from "./core.ts";
import { insideGit } from "./repo-paths.ts";
import { processAlive } from "./run-log.ts";
import { pathScrubber } from "./scrub-paths.ts";
import { displayPath, hideHome } from "./toolchains.ts";

export const REGISTRY_DIR = "ci-agent-sync";
export const REGISTRY_NAME = "worktrees.json";
const GIT_TIMEOUT_MS = 30_000;
/** Each git call behind the console's Worktrees section; the server keeps answering meanwhile. */
export const CONSOLE_GIT_TIMEOUT_MS = 5_000;
const ADD_TIMEOUT_MS = 120_000;
const LOCK_WAIT_MS = 10_000;
// No registry update takes this long; an older lock was left by a crash.
const LOCK_STALE_MS = 30_000;
const AGENT = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,63}$/u;
const MAX_WHY = 300;
const GIT_ENV = { GIT_OPTIONAL_LOCKS: "0" };
const GIT_MAX_BUFFER = 8 * 1024 * 1024;

/**
 * One worktree's record. `base` is the ref as given (`HEAD` by default for `add`) and
 * `base_commit` the commit it named when the worktree was made or recorded, so the record
 * still says where the branch started after that ref moves. Both are empty when unknown.
 */
export type WorktreeEntry = { path: string; branch: string; base: string; base_commit: string; agent: string; why: string; created_at: string };
export type WorktreeState = "main" | "registered" | "unregistered" | "missing" | "orphaned";
export type GitWorktree = { path: string; head: string; branch: string; detached: boolean; bare: boolean; locked: boolean; prunable: boolean; main: boolean };
export type WorktreeRow = WorktreeEntry & { head: string; state: WorktreeState; locked: boolean; prunable: boolean };
export type Outcome = { ok: boolean; message: string; entry?: WorktreeEntry; dropped?: WorktreeEntry[] };
/** `ignored` counts the registry's entries without an absolute path: kept in the file, not listed. */
export type Listing = { rows: WorktreeRow[]; registry: string; present: boolean; ignored: number; problem?: string };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function git(repo: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): CommandResult {
  return runCommand("git", ["-C", repo, ...args], { env: GIT_ENV, timeoutMs, maxBuffer: GIT_MAX_BUFFER });
}

/**
 * A conversation with git written once: it yields the arguments of each call and gets the
 * result back. runGit drives it with blocking calls, for the command line; runGitAsync with
 * child processes the server does not wait on, for the console.
 */
type GitSteps<T> = Generator<string[], T, CommandResult>;

function runGit<T>(repo: string, steps: GitSteps<T>): T {
  let step = steps.next();
  while (!step.done) step = steps.next(git(repo, step.value));
  return step.value;
}

async function runGitAsync<T>(repo: string, steps: GitSteps<T>, timeoutMs: number): Promise<T> {
  let step = steps.next();
  while (!step.done) step = steps.next(await runCommandAsync("git", ["-C", repo, ...step.value], { env: GIT_ENV, timeoutMs, maxBuffer: GIT_MAX_BUFFER }));
  return step.value;
}

function gitProblem(result: CommandResult, what: string): string {
  if (result.errorCode === "ENOENT") return "git is not installed or not on PATH";
  if (result.timedOut) return `${what} timed out`;
  const detail = hideHome(safeDetail(result.stderr || result.stdout, 600));
  return `${what} failed${detail ? `: ${detail}` : ` with exit ${result.exitCode}`}`;
}

/** A path with symbolic links resolved, as far as its folder still exists. */
export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    // Gone: resolve the parent, which often still exists.
  }
  try {
    return join(realpathSync(dirname(absolute)), basename(absolute));
  } catch {
    return absolute;
  }
}

function lexists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function* commonDirSteps(repo: string): GitSteps<{ dir: string } | { error: string }> {
  const result = yield ["rev-parse", "--path-format=absolute", "--git-common-dir"];
  if (result.exitCode === 0 && result.stdout.trim()) return { dir: result.stdout.trim() };
  // A git that timed out or is missing fails the same way again.
  if (result.timedOut || result.errorCode === "ENOENT") return { error: gitProblem(result, `git rev-parse in ${displayPath(repo)}`) };
  // Git before 2.31 has no --path-format, and may answer relative to the repository.
  const older = yield ["rev-parse", "--git-common-dir"];
  if (older.exitCode === 0 && older.stdout.trim()) return { dir: resolve(repo, older.stdout.trim()) };
  return { error: gitProblem(result, `git rev-parse in ${displayPath(repo)}`) };
}

/** The repository's common git folder, shared by all its worktrees. */
export function gitCommonDir(repo: string): { dir: string } | { error: string } {
  return runGit(repo, commonDirSteps(repo));
}

export function registryFile(commonDir: string): string {
  return join(commonDir, REGISTRY_DIR, REGISTRY_NAME);
}

/** `git worktree list --porcelain` as records; the first is the main worktree. */
export function parseWorktreeList(text: string, nul: boolean): GitWorktree[] {
  const list: GitWorktree[] = [];
  let current: GitWorktree | undefined;
  for (const line of text.split(nul ? "\0" : "\n")) {
    if (line.startsWith("worktree ")) {
      current = { path: line.slice("worktree ".length), head: "", branch: "", detached: false, bare: false, locked: false, prunable: false, main: list.length === 0 };
      list.push(current);
    } else if (!current) {
      continue;
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace(/^refs\/heads\//u, "");
    } else if (line === "detached") {
      current.detached = true;
    } else if (line === "bare") {
      current.bare = true;
    } else if (line === "locked" || line.startsWith("locked ")) {
      current.locked = true;
    } else if (line === "prunable" || line.startsWith("prunable ")) {
      current.prunable = true;
    }
  }
  return list;
}

function* worktreeListSteps(): GitSteps<{ worktrees: GitWorktree[] } | { error: string }> {
  const result = yield ["worktree", "list", "--porcelain", "-z"];
  if (result.exitCode === 0) return { worktrees: parseWorktreeList(result.stdout, true) };
  if (result.timedOut || result.errorCode === "ENOENT") return { error: gitProblem(result, "git worktree list") };
  // -z arrived in git 2.36.
  const older = yield ["worktree", "list", "--porcelain"];
  if (older.exitCode === 0) return { worktrees: parseWorktreeList(older.stdout, false) };
  return { error: gitProblem(result, "git worktree list") };
}

export function gitWorktrees(repo: string): { worktrees: GitWorktree[] } | { error: string } {
  return runGit(repo, worktreeListSteps());
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** One item of the file's worktrees list as it was read, and the entry it gives when it is one this version can use. */
type Stored = { raw: unknown; entry?: WorktreeEntry };
type Loaded = { present: boolean; doc: Record<string, unknown>; items: Stored[] };

/** An item with an absolute path is an entry; anything else is kept in the file but not used. */
function entryOf(raw: unknown): WorktreeEntry | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const item = raw as Record<string, unknown>;
  if (typeof item.path !== "string" || !isAbsolute(item.path)) return undefined;
  return { path: item.path, branch: text(item.branch), base: text(item.base), base_commit: text(item.base_commit), agent: text(item.agent), why: text(item.why), created_at: text(item.created_at) };
}

/** Why a registry path may not be used: one of `paths` is a symbolic link. */
function linkProblem(paths: ReadonlyArray<string>): string | undefined {
  const link = paths.find((path) => {
    try {
      return lstatSync(path).isSymbolicLink();
    } catch {
      return false;
    }
  });
  return link === undefined ? undefined : `${displayPath(link)} is a symbolic link; the worktree registry is not read or written through one`;
}

/** The registry's folder, file and lock file, none of which may be a link when it is changed. */
const registryParts = (file: string): string[] => [dirname(file), file, `${file}.lock`];

function loadRegistry(file: string): Loaded | { error: string } {
  const linked = linkProblem([dirname(file), file]);
  if (linked) return { error: linked };
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { present: false, doc: { version: 1, worktrees: [] }, items: [] };
    return { error: `could not read ${displayPath(file)}: ${message(error)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: `${displayPath(file)} is not valid JSON; fix it or move it aside` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray((parsed as { worktrees?: unknown }).worktrees)) {
    return { error: `${displayPath(file)} has no worktrees list; fix it or move it aside` };
  }
  const doc = parsed as Record<string, unknown> & { worktrees: unknown[] };
  return { present: true, doc, items: doc.worktrees.map((item) => ({ raw: item, entry: entryOf(item) })) };
}

function entriesOf(loaded: Loaded): WorktreeEntry[] {
  return loaded.items.flatMap((item) => (item.entry ? [item.entry] : []));
}

/**
 * The registry's entries; a missing file is an empty registry, a broken one an error.
 * `ignored` counts the items without an absolute path, which no command lists or changes.
 */
export function readRegistry(file: string): { entries: WorktreeEntry[]; present: boolean; ignored: number } | { error: string } {
  const loaded = loadRegistry(file);
  if ("error" in loaded) return loaded;
  const entries = entriesOf(loaded);
  return { entries, present: loaded.present, ignored: loaded.items.length - entries.length };
}

function samePath(a: string, b: string): boolean {
  return a === b || canonicalPath(a) === canonicalPath(b);
}

/**
 * The file's list after a change. An entry the change kept is written back exactly as it
 * was read, with any field this version does not know; an entry it replaced keeps those
 * fields under the new values; an item that is not a usable entry stays as it is; new
 * entries go at the end. Only an entry the change dropped leaves the file.
 */
function mergeItems(items: Stored[], next: WorktreeEntry[]): unknown[] {
  const kept = new Set(next);
  const originals = new Set(items.flatMap((item) => (item.entry ? [item.entry] : [])));
  const fresh = next.filter((entry) => !originals.has(entry));
  const list: unknown[] = [];
  for (const item of items) {
    if (!item.entry || kept.has(item.entry)) {
      list.push(item.raw);
      continue;
    }
    const path = item.entry.path;
    const index = fresh.findIndex((entry) => samePath(entry.path, path));
    if (index === -1) continue;
    const [replacement] = fresh.splice(index, 1);
    list.push({ ...(item.raw as Record<string, unknown>), ...replacement });
  }
  return [...list, ...fresh];
}

/** Write under a temporary name, then rename it into place: a reader sees the old or the new file. */
function writeRegistry(file: string, doc: Record<string, unknown>): void {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(doc, null, 2)}\n`, { flag: "wx", mode: 0o644 });
    renameSync(temp, file);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Never written.
    }
    throw error;
  }
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lockHolder(lock: string): { text: string; pid: number; at: number } | undefined {
  try {
    const held = readFileSync(lock, "utf8");
    return { text: held, pid: Number(held.split(/\s+/u)[0]), at: statSync(lock).mtimeMs };
  } catch {
    return undefined;
  }
}

/**
 * Run `task` holding the registry's lock file, waiting up to `waitMs` for another holder. A
 * lock whose process is gone, or that is older than any update takes, is left over from a
 * crash and is removed.
 */
export function withRegistryLock<T>(file: string, task: () => T, waitMs = LOCK_WAIT_MS): T {
  const linked = linkProblem(registryParts(file));
  if (linked) throw new Error(linked);
  const lock = `${file}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  const deadline = Date.now() + waitMs;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const fd = openSync(lock, "wx", 0o644);
      try {
        writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      } finally {
        closeSync(fd);
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = lockHolder(lock);
      // A holder that has not written its pid yet is alive; only a recorded, dead pid counts.
      const stale = holder !== undefined && ((holder.pid > 0 && !processAlive(holder.pid)) || Date.now() - holder.at > LOCK_STALE_MS);
      // Read again just before removing, so a lock another process has just taken is kept.
      if (stale && lockHolder(lock)?.text === holder.text) {
        try {
          unlinkSync(lock);
        } catch {
          // Someone else removed it first.
        }
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`another agentctl holds ${displayPath(lock)}; try again, or delete that file if no agentctl is running`);
      // A lock released between the two looks is tried again almost at once.
      pause(holder ? Math.min(100, 5 * attempt) + Math.floor(Math.random() * 10) : 1);
    }
  }
  try {
    return task();
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      // Already gone.
    }
  }
}

/**
 * Change the registry under its lock. `change` gets the usable entries and returns the new
 * list; the file is written only when something changed, and then keeps everything the
 * change did not touch (see mergeItems).
 */
export function updateRegistry(file: string, change: (entries: WorktreeEntry[]) => WorktreeEntry[]): WorktreeEntry[] {
  return withRegistryLock(file, () => {
    const loaded = loadRegistry(file);
    if ("error" in loaded) throw new Error(loaded.error);
    const entries = entriesOf(loaded);
    const next = change(entries);
    if (!loaded.present || JSON.stringify(next) !== JSON.stringify(entries)) {
      writeRegistry(file, { ...loaded.doc, version: loaded.doc.version ?? 1, worktrees: mergeItems(loaded.items, next) });
    }
    return next;
  });
}

function sameWorktree(entry: WorktreeEntry, target: string): boolean {
  return entry.path === target || canonicalPath(entry.path) === target;
}

/**
 * The entry replaces any entry for the same folder, in its place; otherwise it is added.
 * With `keep`, the earlier entry's creation time stays, and so do its base and base commit
 * when the new entry names no base. Returns the list and the entry as stored.
 */
function upsert(entries: WorktreeEntry[], entry: WorktreeEntry, keep: boolean): { entries: WorktreeEntry[]; stored: WorktreeEntry } {
  const index = entries.findIndex((item) => sameWorktree(item, entry.path));
  if (index === -1) return { entries: [...entries, entry], stored: entry };
  const earlier = entries[index];
  const stored = keep
    ? { ...entry, base: entry.base || earlier.base, base_commit: entry.base ? entry.base_commit : earlier.base_commit, created_at: earlier.created_at || entry.created_at }
    : entry;
  const next = [...entries];
  next[index] = stored;
  return { entries: next, stored };
}

/** The commit a base names, or undefined when it names none in this repository. */
function baseCommit(repo: string, base: string): string | undefined {
  if (!base || base.startsWith("-")) return undefined;
  const resolved = git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${base}^{commit}`]);
  const commit = resolved.stdout.trim();
  return resolved.exitCode === 0 && /^[0-9a-f]{40,64}$/u.test(commit) ? commit : undefined;
}

function notACommit(base: string): string {
  return `${base || "(empty)"} is not a commit in this repository; pass --base with a branch, tag or commit`;
}

/** Why an --agent or --why value is refused, or undefined. */
export function describeProblem(agent: string | undefined, why: string | undefined): string | undefined {
  if (!agent || !AGENT.test(agent)) return "--agent names who made the worktree, such as claude-code, codex or person (letters, digits and . _ @ + -)";
  const line = (why ?? "").trim();
  if (!line) return "--why says in one line what the worktree is for";
  if (/[\u0000-\u001f\u007f]/u.test(line)) return "--why takes one line of plain text";
  if (line.length > MAX_WHY) return `--why takes at most ${MAX_WHY} characters`;
  return undefined;
}

/** A new branch name git accepts, used as given. */
function branchProblem(repo: string, branch: string): string | undefined {
  if (!branch || branch.startsWith("-")) return `"${branch}" is not a valid branch name`;
  const format = git(repo, ["check-ref-format", "--branch", branch]);
  if (format.errorCode === "ENOENT") return "git is not installed or not on PATH";
  // `@{-1}` and similar expand to another branch; only a plain name is taken.
  if (format.exitCode !== 0 || format.stdout.trim() !== branch) return `"${branch}" is not a valid branch name`;
  if (git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).exitCode === 0) return `branch ${branch} already exists; check it out with \`git worktree add <path> ${branch}\`, then run agentctl worktrees record`;
  return undefined;
}

/** Where a folder that is not there yet would be made: below its nearest folder that is, links followed. */
function plannedPath(path: string): string {
  let at = path;
  while (!lexists(at) && at !== dirname(at)) at = dirname(at);
  return join(canonicalPath(at), relative(at, path));
}

/** Make a worktree on a new branch with `git worktree add`, then record it. */
export function addWorktree(repo: string, options: { path: string; branch: string; base?: string; agent: string; why: string; now?: Date }): Outcome {
  const problem = describeProblem(options.agent, options.why);
  if (problem) return { ok: false, message: problem };
  const common = gitCommonDir(repo);
  if ("error" in common) return { ok: false, message: common.error };
  const target = resolve(repo, options.path);
  if (lexists(target)) return { ok: false, message: `${displayPath(target)} already exists; name a new folder` };
  if (insideGit(plannedPath(target))) return { ok: false, message: `${displayPath(target)} is inside .git; a worktree is not made there` };
  // Checked before git makes anything, as the record could not be written after.
  const linked = linkProblem(registryParts(registryFile(common.dir)));
  if (linked) return { ok: false, message: linked };
  const refused = branchProblem(repo, options.branch);
  if (refused) return { ok: false, message: refused };
  const base = options.base ?? "HEAD";
  const commit = baseCommit(repo, base);
  if (!commit) return { ok: false, message: notACommit(base) };
  const added = runCommand("git", ["-C", repo, "worktree", "add", "-b", options.branch, "--", target, base], { timeoutMs: ADD_TIMEOUT_MS });
  if (added.exitCode !== 0) {
    // Git can make the branch and then fail to make the folder.
    const left = git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${options.branch}`]).exitCode === 0;
    return { ok: false, message: `${gitProblem(added, "git worktree add")}${left ? `\ngit left the new branch ${options.branch} behind; delete it with \`git branch -d ${options.branch}\` if it is not needed` : ""}` };
  }
  // The new branch starts where the base pointed as git made it: the record keeps that commit.
  const started = baseCommit(repo, `refs/heads/${options.branch}`) ?? commit;
  const entry: WorktreeEntry = { path: canonicalPath(target), branch: options.branch, base, base_commit: started, agent: options.agent, why: options.why.trim(), created_at: (options.now ?? new Date()).toISOString() };
  try {
    updateRegistry(registryFile(common.dir), (entries) => upsert(entries, entry, false).entries);
  } catch (error) {
    return { ok: false, message: `made ${displayPath(target)} on ${options.branch}, but could not record it: ${message(error)}\nrecord it with: agentctl worktrees record ${displayPath(target)} --agent ${options.agent} --why "..."` };
  }
  return { ok: true, message: `made ${displayPath(target)} on new branch ${options.branch} from ${base} (${started.slice(0, 7)}), recorded for ${options.agent}`, entry };
}

/**
 * Record a linked worktree that already exists. Recording it again replaces agent and why,
 * and keeps when it was made, and its base unless --base names a new one.
 */
export function recordWorktree(repo: string, options: { path: string; agent: string; why: string; base?: string; now?: Date }): Outcome {
  const problem = describeProblem(options.agent, options.why);
  if (problem) return { ok: false, message: problem };
  const common = gitCommonDir(repo);
  if ("error" in common) return { ok: false, message: common.error };
  const listed = gitWorktrees(repo);
  if ("error" in listed) return { ok: false, message: listed.error };
  const target = canonicalPath(resolve(repo, options.path));
  const found = listed.worktrees.find((worktree) => canonicalPath(worktree.path) === target);
  if (!found) return { ok: false, message: `${displayPath(target)} is not a worktree of this repository (git worktree list does not show it)` };
  if (found.main) return { ok: false, message: `${displayPath(target)} is the main checkout; only linked worktrees are recorded` };
  if (!existsSync(found.path)) return { ok: false, message: `${displayPath(target)} is gone; \`git worktree prune\` clears git's record of it` };
  const base = options.base ?? "";
  const commit = base ? baseCommit(repo, base) : "";
  if (commit === undefined) return { ok: false, message: notACommit(base) };
  const entry: WorktreeEntry = { path: target, branch: found.branch || (found.detached ? "(detached)" : ""), base, base_commit: commit, agent: options.agent, why: options.why.trim(), created_at: (options.now ?? new Date()).toISOString() };
  let stored = entry;
  try {
    updateRegistry(registryFile(common.dir), (entries) => {
      const result = upsert(entries, entry, true);
      stored = result.stored;
      return result.entries;
    });
  } catch (error) {
    return { ok: false, message: `could not record ${displayPath(target)}: ${message(error)}` };
  }
  return { ok: true, message: `recorded ${displayPath(target)} (${stored.branch || "no branch"}) for ${options.agent}`, entry: stored };
}

/** Drop one entry. The worktree, its folder and its branch are left alone. */
export function forgetWorktree(repo: string, path: string): Outcome {
  const common = gitCommonDir(repo);
  if ("error" in common) return { ok: false, message: common.error };
  const target = canonicalPath(resolve(repo, path));
  let dropped: WorktreeEntry[] = [];
  try {
    updateRegistry(registryFile(common.dir), (entries) => {
      dropped = entries.filter((entry) => sameWorktree(entry, target));
      return entries.filter((entry) => !sameWorktree(entry, target));
    });
  } catch (error) {
    return { ok: false, message: `could not update the registry: ${message(error)}` };
  }
  if (dropped.length === 0) return { ok: false, message: `${displayPath(target)} is not in the registry` };
  return { ok: true, message: `forgot ${displayPath(target)}; the worktree and its branch are unchanged`, dropped };
}

/** Drop the entries whose folder no longer exists. Nothing on disk or in git changes. */
export function pruneWorktrees(repo: string): Outcome {
  const common = gitCommonDir(repo);
  if ("error" in common) return { ok: false, message: common.error };
  let dropped: WorktreeEntry[] = [];
  try {
    updateRegistry(registryFile(common.dir), (entries) => {
      dropped = entries.filter((entry) => !existsSync(entry.path));
      return entries.filter((entry) => existsSync(entry.path));
    });
  } catch (error) {
    return { ok: false, message: `could not update the registry: ${message(error)}` };
  }
  return { ok: true, message: dropped.length ? `dropped ${dropped.length} ${dropped.length === 1 ? "entry" : "entries"} whose folder is gone` : "every recorded worktree still exists", dropped };
}

/** git's worktrees joined with the registry's entries, plus the entries git no longer lists. */
function joinRegistry(worktrees: GitWorktree[], file: string): Listing {
  const read = readRegistry(file);
  const entries = "error" in read ? [] : read.entries;
  const byPath = new Map(entries.map((entry) => [canonicalPath(entry.path), entry]));
  const seen = new Set<string>();
  const rows: WorktreeRow[] = [];
  for (const worktree of worktrees) {
    const key = canonicalPath(worktree.path);
    seen.add(key);
    const entry = byPath.get(key);
    const state: WorktreeState = worktree.main ? "main" : !existsSync(worktree.path) ? "missing" : entry ? "registered" : "unregistered";
    rows.push({
      path: worktree.path,
      branch: worktree.branch || (worktree.detached ? "(detached)" : worktree.bare ? "(bare)" : ""),
      head: worktree.head,
      base: entry?.base ?? "",
      base_commit: entry?.base_commit ?? "",
      agent: entry?.agent ?? "",
      why: entry?.why ?? "",
      created_at: entry?.created_at ?? "",
      state,
      locked: worktree.locked,
      prunable: worktree.prunable,
    });
  }
  for (const [key, entry] of byPath) {
    if (seen.has(key)) continue;
    rows.push({ ...entry, head: "", state: existsSync(entry.path) ? "orphaned" : "missing", locked: false, prunable: false });
  }
  if ("error" in read) return { rows, registry: file, present: true, ignored: 0, problem: read.error };
  return { rows, registry: file, present: read.present, ignored: read.ignored };
}

function* listSteps(repo: string): GitSteps<Listing | { error: string }> {
  const common = yield* commonDirSteps(repo);
  if ("error" in common) return common;
  const listed = yield* worktreeListSteps();
  if ("error" in listed) return listed;
  return joinRegistry(listed.worktrees, registryFile(common.dir));
}

/** Every worktree git knows, with its registry entry, plus entries git no longer lists. */
export function listWorktrees(repo: string): Listing | { error: string } {
  return runGit(repo, listSteps(repo));
}

/** listWorktrees without blocking: git runs as child processes the caller awaits, each within `timeoutMs`. */
export function listWorktreesAsync(repo: string, timeoutMs: number = CONSOLE_GIT_TIMEOUT_MS): Promise<Listing | { error: string }> {
  return runGitAsync(repo, listSteps(repo), timeoutMs);
}

export type ConsoleWorktree = { name: string; where: string | null; branch: string; head: string; base: string; base_commit: string; agent: string; why: string; created_at: string; state: WorktreeState; current: boolean };

/**
 * The worktrees for the console, with no absolute path: each is named by its folder and,
 * when it sits at most two folders above the repository, by its path from the repository;
 * any path in the text of an entry or a git error is shortened. Git runs asynchronously, at
 * most `timeoutMs` per call, so the console server keeps answering other requests and its
 * event streams while it waits.
 */
export async function consoleWorktrees(repo: string, timeoutMs: number = CONSOLE_GIT_TIMEOUT_MS): Promise<{ status: number; body: Record<string, unknown> }> {
  const listed = await listWorktreesAsync(repo, timeoutMs);
  const root = canonicalPath(repo);
  // git's errors name the repository as given or with `~` for the home folder (displayPath).
  const scrub = pathScrubber([[root, "."], [resolve(repo), "."], [displayPath(root), "."], [displayPath(resolve(repo)), "."], [homedir(), "~"]]);
  if ("error" in listed) return { status: 409, body: { status: "error", message: scrub(listed.error) } };
  const worktrees: ConsoleWorktree[] = listed.rows.map((row) => {
    const path = canonicalPath(row.path);
    const from = relative(root, path);
    const climbs = from.split(sep).filter((part) => part === "..").length;
    const where = from === "" ? "." : !isAbsolute(from) && climbs <= 2 ? from.split(sep).join("/") : null;
    return {
      name: basename(path),
      where,
      branch: scrub(row.branch),
      head: row.head.slice(0, 7),
      base: scrub(row.base),
      base_commit: /^[0-9a-f]{7,64}$/u.test(row.base_commit) ? row.base_commit.slice(0, 7) : "",
      agent: scrub(row.agent),
      why: scrub(row.why),
      created_at: row.created_at,
      state: row.state,
      current: path === root,
    };
  });
  const count = (state: WorktreeState) => worktrees.filter((row) => row.state === state).length;
  return {
    status: 200,
    body: {
      status: "ok",
      registry: {
        present: listed.present,
        entries: worktrees.filter((row) => row.agent).length,
        ignored: listed.ignored,
        ...(listed.problem ? { problem: "The registry file could not be read; fix it or move it aside, then record the worktrees again" } : {}),
      },
      summary: { main: count("main"), registered: count("registered"), unregistered: count("unregistered"), missing: count("missing"), orphaned: count("orphaned") },
      worktrees,
    },
  };
}

// ── command ─────────────────────────────────────────────────────────────────────────

const USAGE = `Usage:
  agentctl worktrees list [--repo DIR] [--json]
  agentctl worktrees add PATH --branch NAME [--base REF] --agent NAME --why TEXT [--repo DIR] [--json]
  agentctl worktrees record PATH --agent NAME --why TEXT [--base REF] [--repo DIR] [--json]
  agentctl worktrees forget PATH [--repo DIR] [--json]
  agentctl worktrees prune [--repo DIR] [--json]

Records which agent made each worktree of a repository, and why, in
<git common dir>/ci-agent-sync/worktrees.json: every worktree of the repository
shares it, and it is never committed. A relative PATH is taken from the repository
folder (--repo, by default the current folder), as git -C does. --base defaults
to HEAD. forget and prune change only the registry: no worktree, folder or
branch is ever deleted.`;

const VALUE_FLAGS = new Set(["--repo", "--branch", "--base", "--agent", "--why"]);
const ALLOWED: Record<string, { flags: string[]; positionals: number }> = {
  list: { flags: ["--repo", "--json"], positionals: 0 },
  add: { flags: ["--repo", "--json", "--branch", "--base", "--agent", "--why"], positionals: 1 },
  record: { flags: ["--repo", "--json", "--agent", "--why", "--base"], positionals: 1 },
  forget: { flags: ["--repo", "--json"], positionals: 1 },
  prune: { flags: ["--repo", "--json"], positionals: 0 },
};

/** `--json` takes no value; the other options take one, inline (`--why=...`) or next. */
export function parseWorktreeArgs(args: ReadonlyArray<string>): { json: boolean; values: Map<string, string>; positional: string[]; problems: string[] } {
  const parsed = { json: false, values: new Map<string, string>(), positional: [] as string[], problems: [] as string[] };
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith("--")) {
      parsed.positional.push(token);
      continue;
    }
    const equals = token.indexOf("=");
    const key = equals === -1 ? token : token.slice(0, equals);
    if (key === "--json") {
      if (equals !== -1) parsed.problems.push("--json takes no value");
      parsed.json = true;
    } else if (VALUE_FLAGS.has(key)) {
      const value = equals === -1 ? args[index + 1] : token.slice(equals + 1);
      if (equals === -1) index += 1;
      if (value === undefined || value === "" || (equals === -1 && value.startsWith("--"))) {
        parsed.problems.push(`${key} needs a value`);
        if (equals === -1 && value !== undefined && value.startsWith("--")) index -= 1;
        continue;
      }
      parsed.values.set(key, value);
    } else {
      parsed.problems.push(`unknown option ${key}`);
    }
  }
  return parsed;
}

function age(iso: string, now = Date.now()): string {
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "<1 min";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`;
}

const ICON: Record<WorktreeState, string> = { main: "·", registered: "✓", unregistered: "!", missing: "✗", orphaned: "!" };

/** `from main (1a2b3c4)`, or nothing when the entry names no base. */
function baseText(row: Pick<WorktreeRow, "base" | "base_commit">): string {
  if (!row.base) return "";
  return `, from ${row.base}${row.base_commit && !row.base_commit.startsWith(row.base) ? ` (${row.base_commit.slice(0, 7)})` : ""}`;
}

function ignoredNote(ignored: number): string {
  return `${ignored} ${ignored === 1 ? "entry" : "entries"} in the registry ${ignored === 1 ? "has" : "have"} no absolute path; kept in the file as written, not listed`;
}

function printList(repo: string, listed: Listing): void {
  console.log(`Worktrees of ${displayPath(repo)}; registry ${displayPath(listed.registry)}${listed.present ? "" : " (none recorded yet)"}`);
  if (listed.problem) console.log(`! ${listed.problem}`);
  if (listed.ignored) console.log(`! ${ignoredNote(listed.ignored)}`);
  for (const row of listed.rows) {
    console.log(`${ICON[row.state]} ${displayPath(row.path)}  ${row.branch || "(no branch)"}  ${row.state}${row.locked ? ", locked" : ""}`);
    if (row.agent) console.log(`    ${row.agent}${row.created_at ? `, ${age(row.created_at)} ago` : ""}${baseText(row)}: ${row.why}`);
    if (row.state === "unregistered") console.log(`    record it: agentctl worktrees record ${displayPath(row.path)} --agent NAME --why TEXT`);
    if (row.state === "missing") console.log(row.agent ? "    its folder is gone: agentctl worktrees prune drops the entry" : "    its folder is gone: git worktree prune clears git's record");
    if (row.state === "orphaned") console.log("    git no longer lists this folder as a worktree: agentctl worktrees forget drops the entry");
  }
  const count = (state: WorktreeState) => listed.rows.filter((row) => row.state === state).length;
  console.log(`${listed.rows.length} worktrees: ${count("registered")} registered, ${count("unregistered")} unregistered, ${count("missing")} missing${count("orphaned") ? `, ${count("orphaned")} not worktrees any more` : ""}`);
}

export async function worktreesCommand(argv: ReadonlyArray<string>): Promise<number> {
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    console.log(USAGE);
    return subcommand ? 0 : 2;
  }
  const allowed = ALLOWED[subcommand];
  if (!allowed) {
    console.error(`unknown worktrees command: ${subcommand}\n${USAGE}`);
    return 2;
  }
  const args = parseWorktreeArgs(rest);
  const used = [...args.values.keys(), ...(args.json ? ["--json"] : [])];
  const problems = [
    ...args.problems,
    ...used.filter((flag) => !allowed.flags.includes(flag)).map((flag) => `${flag} does not apply to worktrees ${subcommand}`),
    ...(args.positional.length > allowed.positionals ? [`unexpected argument ${args.positional[allowed.positionals]}`] : []),
    ...(args.positional.length < allowed.positionals ? [`worktrees ${subcommand} needs a PATH`] : []),
    ...(subcommand === "add" && !args.values.has("--branch") ? ["worktrees add needs --branch NAME"] : []),
    ...(["add", "record"].includes(subcommand) && !args.values.has("--agent") ? [`worktrees ${subcommand} needs --agent NAME`] : []),
    ...(["add", "record"].includes(subcommand) && !args.values.has("--why") ? [`worktrees ${subcommand} needs --why TEXT`] : []),
  ];
  if (problems.length > 0) {
    console.error(`${problems.join("\n")}\n${USAGE}`);
    return 2;
  }
  const repo = resolve(args.values.get("--repo") ?? process.cwd());
  if (!existsSync(repo)) {
    console.error(`--repo ${displayPath(repo)} does not exist`);
    return 2;
  }

  if (subcommand === "list") {
    const listed = listWorktrees(repo);
    if ("error" in listed) {
      if (args.json) process.stdout.write(`${JSON.stringify({ schema_version: 1, status: "error", message: listed.error }, null, 2)}\n`);
      else console.error(listed.error);
      return 1;
    }
    if (args.json) {
      const count = (state: WorktreeState) => listed.rows.filter((row) => row.state === state).length;
      const summary = { main: count("main"), registered: count("registered"), unregistered: count("unregistered"), missing: count("missing"), orphaned: count("orphaned") };
      process.stdout.write(`${JSON.stringify({ schema_version: 1, status: listed.problem || listed.ignored ? "warn" : "ok", repo, registry: listed.registry, present: listed.present, ignored: listed.ignored, ...(listed.problem ? { problem: listed.problem } : listed.ignored ? { problem: ignoredNote(listed.ignored) } : {}), summary, worktrees: listed.rows }, null, 2)}\n`);
    } else {
      printList(repo, listed);
    }
    return 0;
  }

  const path = args.positional[0] ?? "";
  const outcome = subcommand === "add"
    ? addWorktree(repo, { path, branch: args.values.get("--branch") ?? "", base: args.values.get("--base"), agent: args.values.get("--agent") ?? "", why: args.values.get("--why") ?? "" })
    : subcommand === "record"
      ? recordWorktree(repo, { path, agent: args.values.get("--agent") ?? "", why: args.values.get("--why") ?? "", base: args.values.get("--base") })
      : subcommand === "forget"
        ? forgetWorktree(repo, path)
        : pruneWorktrees(repo);
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ schema_version: 1, status: outcome.ok ? "ok" : "error", message: outcome.message, ...(outcome.entry ? { entry: outcome.entry } : {}), ...(outcome.dropped ? { dropped: outcome.dropped } : {}) }, null, 2)}\n`);
  } else if (outcome.ok) {
    console.log(`✓ ${outcome.message}`);
    for (const entry of outcome.dropped ?? []) if (subcommand === "prune") console.log(`  - ${displayPath(entry.path)} (${entry.branch || "no branch"}, ${entry.agent})`);
  } else {
    console.error(`✗ ${outcome.message}`);
  }
  return outcome.ok ? 0 : 1;
}
