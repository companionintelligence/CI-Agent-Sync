// Managed files: the files and marked blocks CI Agent Sync writes into a repository it does
// not own (CLAUDE.md, the .gitignore links block, the Claude Code guardrails, the CI workflow).
// A manifest in that repository, .agent-configs/managed.json, records for each one the sha256
// of exactly what CI Agent Sync last wrote and the template version. A later run compares:
//
//   - absent                             -> create
//   - equal to the current template      -> present (recorded, if it was not)
//   - hashes to the recorded value       -> upgrade: untouched since it was written
//   - unrecorded, as an earlier version  -> upgrade: written before the manifest recorded it
//     wrote the file or block
//   - anything else                      -> kept: a local edit, or a file never recorded
//
// Kept means nothing is written, ever; the caller's hint says how to see the difference.
// Line endings do not count: Git for Windows checks text files out with CRLF by default
// (core.autocrlf), so content is compared, hashed and diffed with LF, and a write keeps the
// line ending the file already uses.
//
// Planning only reads. Applying checks each file again first, so an edit made after the plan
// is kept too, and writes through a temporary file renamed into place. Paths stay inside the
// repository and out of .git, and a symlink is never written through. Saving the manifest
// starts from the file as it is then and applies only this run's changes, so two commands
// that overlap (the console's Link skills and a terminal `ci init`) both keep their records.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { childWithin } from "./path-containment.ts";
import { insideGit } from "./repo-paths.ts";
import { lineEnding } from "./spec-sections.ts";

export const MANIFEST_FILE = ".agent-configs/managed.json";
export const MANIFEST_SCHEMA_VERSION = 1;
const MANIFEST_ABOUT = "Files and blocks CI Agent Sync manages here. Each sha256 is what it last wrote; an upgrade replaces only content that still matches, so local edits are kept. Commit this file.";

export type ManagedStatus = "create" | "present" | "upgrade" | "kept";
/** One-character marks for plan output; skip is for operations a caller adds. */
export const STATUS_ICON: Record<string, string> = { create: "+", upgrade: "~", present: "✓", kept: "!", skip: "-" };

type TargetBase = {
  /**
   * A symlink at the path is the person's own (CLAUDE.md linked to AGENTS.md, a shared settings
   * file): kept as it is and never written through, and not a failure. Without this, a symlink
   * there is a place the file cannot go.
   */
  readonly ownSymlink?: boolean;
  /** Repository-relative, with forward slashes. */
  readonly path: string;
  readonly template: string;
  readonly version: number;
  /** For a file, the whole file; for a block, the lines from its begin marker to its end marker. */
  readonly content: string;
};
export type FileTarget = TargetBase & {
  readonly kind: "file";
  /** Whole files earlier versions wrote without a record: one still unrecorded is upgraded. */
  readonly earlier?: ReadonlyArray<string>;
};
export type BlockTarget = TargetBase & {
  readonly kind: "block";
  readonly block: string;
  readonly begin: string;
  readonly end: string;
  /** Whether a block is as an earlier version wrote it without a record: one still unrecorded is upgraded. */
  readonly earlier?: (current: string) => boolean;
};
export type ManagedTarget = FileTarget | BlockTarget;

export type ManagedRecord = { readonly kind: "file" | "block"; readonly template: string; readonly version: number; readonly sha256: string };
/** What `agentctl skills link --apply` linked, so `skills upgrade` can plan the same links again. */
export type LinkSelection = { readonly agents: string[]; readonly skills: string[]; readonly guardrails: boolean };
export type Manifest = { schema_version: number; about: string; skills_link?: LinkSelection; managed: Record<string, ManagedRecord> };

export type ManagedOp = {
  readonly key: string;
  readonly target: ManagedTarget;
  readonly status: ManagedStatus;
  readonly detail: string;
  /** sha256 of the whole file when planned, or null when it was absent. Apply writes only while this holds. */
  readonly observed: string | null;
  /** Record the target in the manifest when applied: a create, an upgrade, or content that already matches. */
  readonly record: boolean;
  /** Kept because the path is a symlink of the person's own (the target allows one): never written through, and not a failure of `skills link` or `skills upgrade`. */
  readonly ownLink?: boolean;
};

/** Kept because its place cannot be read or written at all, whatever is in it. */
export const isRefused = (op: ManagedOp): boolean => op.status === "kept" && op.observed === null;

/** A reason that names its file once: as it is when it starts with the path, else after it. */
export const namedOnce = (path: string, detail: string): string => (detail.startsWith(`${path} `) ? detail : `${path}: ${detail}`);

/** The reason for a refused operation, naming its file once. */
export const refusalOf = (op: ManagedOp): string => namedOnce(op.target.path, op.detail);

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The text with CRLF line endings made LF: a CRLF checkout of what was written is the same content. */
const lfText = (text: string): string => text.replace(/\r\n/gu, "\n");

/** LF `content` in the line ending `text` mostly uses (LF when there is no text), so a write never mixes them. */
const inLineEndingOf = (text: string | null, content: string): string => (text !== null && lineEnding(text) === "\r\n" ? lfText(content).replace(/\n/gu, "\r\n") : content);

export function managedKey(target: ManagedTarget): string {
  return target.kind === "file" ? target.path : `${target.path}#${target.block}`;
}

export function emptyManifest(): Manifest {
  return { schema_version: MANIFEST_SCHEMA_VERSION, about: MANIFEST_ABOUT, managed: {} };
}

const SHA256_RE = /^[0-9a-f]{64}$/u;
const KEY_RE = /^[A-Za-z0-9._@+-][A-Za-z0-9._@+/-]*(#[A-Za-z0-9:._-]+)?$/u;

/** The error code of a failed file operation; its message would carry an absolute path. */
export function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && code ? code : "error";
}

function decodeRecord(key: string, raw: unknown): ManagedRecord | string {
  if (!KEY_RE.test(key) || key === "__proto__" || key.split("#")[0].split("/").some((part) => part === "" || part === "." || part === "..")) return `"${key}" is not a repository-relative path`;
  if (insideGit(key.split("#")[0])) return `"${key}" is inside .git, which CI Agent Sync never writes`;
  const value = raw as Partial<ManagedRecord> | null;
  if (!value || typeof value !== "object") return `${key}: not an object`;
  if (value.kind !== "file" && value.kind !== "block") return `${key}: kind must be file or block`;
  if (typeof value.template !== "string" || !value.template) return `${key}: template must be a name`;
  if (!Number.isInteger(value.version) || (value.version as number) < 0) return `${key}: version must be a whole number`;
  if (typeof value.sha256 !== "string" || !SHA256_RE.test(value.sha256)) return `${key}: sha256 must be 64 hex digits`;
  return { kind: value.kind, template: value.template, version: value.version as number, sha256: value.sha256 };
}

function decodeSelection(raw: unknown): LinkSelection | string {
  const value = raw as Partial<LinkSelection> | null;
  const names = (list: unknown) => Array.isArray(list) && list.every((item) => typeof item === "string" && /^[a-z0-9][a-z0-9-]*$/u.test(item));
  if (!value || typeof value !== "object" || !names(value.agents) || !names(value.skills) || typeof value.guardrails !== "boolean") return "skills_link must hold agents, skills and guardrails";
  return { agents: [...(value.agents as string[])], skills: [...(value.skills as string[])], guardrails: value.guardrails };
}

const unique = (items: ReadonlyArray<string>): string[] => [...new Set(items)];

/** Everything either selection links: selections only grow, so an upgrade keeps all of it current. */
export function unionSelection(a: LinkSelection | undefined, b: LinkSelection | undefined): LinkSelection | undefined {
  if (!a || !b) return a ?? b;
  const skills = a.skills.includes("all") || b.skills.includes("all") ? ["all"] : unique([...a.skills, ...b.skills]);
  return { agents: unique([...a.agents, ...b.agents]), skills, guardrails: a.guardrails || b.guardrails };
}

const sameSelection = (a: LinkSelection | undefined, b: LinkSelection | undefined): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const sameRecord = (a: ManagedRecord | undefined, b: ManagedRecord | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a.kind === b.kind && a.template === b.template && a.version === b.version && a.sha256 === b.sha256);

/** Apply to `onDisk` what `ours` changed since `base`: entries added, replaced or removed. */
export function mergeChanges<T>(base: Readonly<Record<string, T>>, ours: Readonly<Record<string, T>>, onDisk: Readonly<Record<string, T>>, same: (a: T | undefined, b: T | undefined) => boolean): Record<string, T> {
  const merged: Record<string, T> = { ...onDisk };
  for (const key of new Set([...Object.keys(base), ...Object.keys(ours)])) {
    if (same(base[key], ours[key])) continue;
    if (ours[key] === undefined) delete merged[key];
    else merged[key] = ours[key];
  }
  return merged;
}

/** Each manifest object as it was read or last saved, so a save applies only what changed since. */
const SAVED = new WeakMap<Manifest, Manifest>();
const copyOf = (manifest: Manifest): Manifest => JSON.parse(JSON.stringify(manifest)) as Manifest;
const remember = (manifest: Manifest): { manifest: Manifest } => {
  SAVED.set(manifest, copyOf(manifest));
  return { manifest };
};

/**
 * The repository's manifest: empty when there is none, and a problem when it cannot be read.
 * A caller must not apply anything while there is a problem, or the records would be lost.
 */
export function readManifest(repo: string): { manifest: Manifest; problem?: string } {
  // Checked as a write target too, so a manifest that could not be saved stops the run early.
  const file = resolveInRepo(repo, MANIFEST_FILE);
  if (typeof file !== "string") return { manifest: emptyManifest(), problem: file.problem };
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return remember(emptyManifest());
    return { manifest: emptyManifest(), problem: `${MANIFEST_FILE} could not be read (${errorCode(error)})` };
  }
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    return { manifest: emptyManifest(), problem: `${MANIFEST_FILE} is not valid JSON; fix it or delete it to start over` };
  }
  if (!raw || typeof raw !== "object" || raw.schema_version !== MANIFEST_SCHEMA_VERSION || !raw.managed || typeof raw.managed !== "object" || Array.isArray(raw.managed)) {
    return { manifest: emptyManifest(), problem: `${MANIFEST_FILE} is not a schema_version ${MANIFEST_SCHEMA_VERSION} manifest (a newer CI Agent Sync may have written it)` };
  }
  const manifest = emptyManifest();
  for (const [key, value] of Object.entries(raw.managed)) {
    const record = decodeRecord(key, value);
    if (typeof record === "string") return { manifest: emptyManifest(), problem: `${MANIFEST_FILE}: ${record}` };
    manifest.managed[key] = record;
  }
  if (raw.skills_link !== undefined) {
    const selection = decodeSelection(raw.skills_link);
    if (typeof selection === "string") return { manifest: emptyManifest(), problem: `${MANIFEST_FILE}: ${selection}` };
    manifest.skills_link = selection;
  }
  return remember(manifest);
}

export function renderManifest(manifest: Manifest): string {
  const managed = Object.fromEntries(Object.keys(manifest.managed).sort().map((key) => {
    const record = manifest.managed[key];
    return [key, { kind: record.kind, template: record.template, version: record.version, sha256: record.sha256 }];
  }));
  const ordered = { schema_version: manifest.schema_version, about: manifest.about || MANIFEST_ABOUT, ...(manifest.skills_link ? { skills_link: manifest.skills_link } : {}), managed };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/**
 * Save the manifest and return whether the file changed. The file is read again first and only
 * what this run changed since `manifest` was read (or last saved) is applied to it, so records
 * another command saved in the meantime stay. A failure throws an error whose message names
 * the manifest by its repository path and gives the error code, never an absolute path.
 */
export function writeManifest(repo: string, manifest: Manifest): boolean {
  const file = resolveInRepo(repo, MANIFEST_FILE);
  if (typeof file !== "string") throw new Error(file.problem);
  const onDisk = readManifest(repo);
  if (onDisk.problem) throw new Error(`${onDisk.problem}; nothing was saved`);
  const base = SAVED.get(manifest) ?? emptyManifest();
  const merged = emptyManifest();
  merged.managed = mergeChanges(base.managed, manifest.managed, onDisk.manifest.managed, sameRecord);
  const selection = sameSelection(base.skills_link, manifest.skills_link) ? onDisk.manifest.skills_link : unionSelection(onDisk.manifest.skills_link, manifest.skills_link);
  if (selection) merged.skills_link = selection;
  const text = renderManifest(merged);
  let wrote = false;
  try {
    // A CRLF checkout of the same manifest is left as it is.
    if (!existsSync(file) || lfText(readFileSync(file, "utf8")) !== text) {
      writeAtomic(file, text, { exclusive: false });
      wrote = true;
    }
  } catch (error) {
    throw new Error(`${MANIFEST_FILE} could not be written (${errorCode(error)})`);
  }
  // This object now holds what is saved, so a later save in the same run starts from here.
  manifest.managed = merged.managed;
  if (merged.skills_link) manifest.skills_link = merged.skills_link;
  else delete manifest.skills_link;
  remember(manifest);
  return wrote;
}

/**
 * The absolute path of a repository-relative file, or why it may not be written: it leaves the
 * repository, is inside .git, sits under a symlinked folder that leads out of it or into .git, or
 * is itself a symlink or a folder. The nearest existing ancestor is resolved, so a folder that
 * does not exist yet is fine. With `link`, the path itself may be a symlink (one `skills link`
 * made or will make); it is still never written through. With `direct`, no folder on the way may
 * be a symlink, even one that stays inside the repository.
 */
export function resolveInRepo(repo: string, rel: string, options: { link?: boolean; direct?: boolean } = {}): string | { problem: string; link?: boolean } {
  if (isAbsolute(rel) || rel.split(/[\\/]/u).some((part) => part === "..")) return { problem: `${rel} leaves the repository` };
  if (insideGit(rel)) return { problem: `${rel} is inside .git, which CI Agent Sync never writes` };
  const root = resolve(repo);
  const path = resolve(root, rel);
  if (!childWithin(root, path, sep)) return { problem: `${rel} leaves the repository` };
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return { problem: "the repository does not exist" };
  }
  let ancestor = dirname(path);
  while (!existsSync(ancestor) && ancestor !== dirname(ancestor)) ancestor = dirname(ancestor);
  try {
    const real = realpathSync(ancestor);
    if (real !== realRoot && !childWithin(realRoot, real, sep)) return { problem: `${rel} is under a symlinked folder that leads out of the repository` };
    if (insideGit(relative(realRoot, real))) return { problem: `${rel} is under a symlinked folder that leads into .git` };
  } catch {
    return { problem: `${rel} could not be resolved` };
  }
  if (options.direct) {
    // Git matches a .gitignore line against the path where it finds a file, never through a
    // symlink, so the line naming a link made through a symlinked folder would not keep it out.
    let at = root;
    for (const part of relative(root, dirname(path)).split(sep).filter(Boolean)) {
      at = join(at, part);
      let stat;
      try {
        stat = lstatSync(at);
      } catch {
        break;
      }
      if (stat.isSymbolicLink()) return { problem: `${rel} is reached through the symlink ${relative(root, at)}, where Git would not match the .gitignore line that names it` };
    }
  }
  if (options.link) return path;
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return { problem: `${rel} is a symlink; it is never written through`, link: true };
    if (!stat.isFile()) return { problem: `${rel} is not a regular file` };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { problem: `${rel} could not be read` };
  }
  return path;
}

/**
 * Replace (or, with exclusive, create) a file through a temporary file in the same folder, so
 * a reader sees the old content or the new, never a part. Exclusive creation fails with EEXIST
 * when something appeared at the path meanwhile.
 */
export function writeAtomic(path: string, content: string, options: { exclusive: boolean; mode?: number }): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${basename(path)}.agent-sync-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(temp, content, { encoding: "utf8", flag: "wx", mode: options.mode ?? 0o644 });
  try {
    if (!options.exclusive) {
      renameSync(temp, path);
      return;
    }
    try {
      linkSync(temp, path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") throw error;
      // A file system without hard links: look once more, then rename.
      if (existsSync(path) || isSymlink(path)) throw Object.assign(new Error(`${path} exists`), { code: "EEXIST" });
      renameSync(temp, path);
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function readIfPresent(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Where a marked block sits in a file: both markers on lines of their own, the end after the begin. */
export function findBlock(text: string, target: BlockTarget): { start: number; end: number; text: string } | "absent" | "broken" {
  const lineAt = (marker: string, from: number): number => {
    let index = text.indexOf(marker, from);
    while (index >= 0) {
      const before = index === 0 || text[index - 1] === "\n";
      const after = index + marker.length === text.length || text[index + marker.length] === "\n" || text.slice(index + marker.length, index + marker.length + 2) === "\r\n";
      if (before && after) return index;
      index = text.indexOf(marker, index + 1);
    }
    return -1;
  };
  const start = lineAt(target.begin, 0);
  if (start < 0) return text.includes(target.end) ? "broken" : "absent";
  const endAt = lineAt(target.end, start + target.begin.length);
  if (endAt < 0 || lineAt(target.begin, start + target.begin.length) >= 0) return "broken";
  const end = endAt + target.end.length;
  return { start, end, text: text.slice(start, end) };
}

/** The file with the block replaced, or appended after a blank line when it has none, in the file's line ending. */
function withBlock(text: string | null, target: BlockTarget): string {
  const current = text ?? "";
  const content = inLineEndingOf(text, target.content);
  const newline = inLineEndingOf(text, "\n");
  const found = findBlock(current, target);
  if (typeof found === "object") return `${current.slice(0, found.start)}${content}${current.slice(found.end)}`;
  const separator = current === "" ? "" : current.endsWith("\n") ? newline : `${newline}${newline}`;
  return `${current}${separator}${content}${newline}`;
}

export type PlanOptions = {
  /** The command that shows the difference for a kept path, for the plan's detail. */
  readonly hint: (path: string) => string;
};

/** Plan the targets against the files and the manifest. Reads only. */
export function planManaged(repo: string, targets: ReadonlyArray<ManagedTarget>, manifest: Manifest, options: PlanOptions): ManagedOp[] {
  return targets.map((target) => planOne(repo, target, manifest, options));
}

function planOne(repo: string, target: ManagedTarget, manifest: Manifest, options: PlanOptions): ManagedOp {
  const key = managedKey(target);
  const recorded = manifest.managed[key];
  const op = (status: ManagedStatus, detail: string, observed: string | null, record: boolean): ManagedOp => ({ key, target, status, detail, observed, record });
  const path = resolveInRepo(repo, target.path);
  // A symlink where the target allows one is the person's own (CLAUDE.md linked to AGENTS.md).
  if (typeof path !== "string") return path.link && target.ownSymlink ? { ...op("kept", `${path.problem}, so it is left as it is`, null, false), ownLink: true } : op("kept", `${path.problem}; nothing written`, null, false);
  let text: string | null;
  try {
    text = readIfPresent(path);
  } catch {
    return op("kept", "could not be read; nothing written", null, false);
  }
  const observed = text === null ? null : sha256Text(text);
  const label = `${target.template} v${target.version}`;
  let current: string | null;
  if (target.kind === "file") {
    current = text;
  } else {
    const found = text === null ? "absent" : findBlock(text, target);
    if (found === "broken") return op("kept", `the ${target.begin} and ${target.end} markers are not a pair on lines of their own; fix the file by hand, nothing written`, observed, false);
    current = found === "absent" ? null : found.text;
  }
  if (current === null) {
    return op("create", target.kind === "file" ? `create (${label})` : `${text === null ? "create the file with" : "add"} the managed block (${label})`, observed, true);
  }
  // Compared as LF, so a CRLF checkout is neither an edit nor out of date.
  const lf = lfText(current);
  const hash = sha256Text(lf);
  const what = target.kind === "file" ? "the file" : "the block";
  if (lf === target.content) {
    const fresh = !recorded || recorded.sha256 !== hash || recorded.version !== target.version || recorded.template !== target.template || recorded.kind !== target.kind;
    return op("present", fresh ? `up to date (${label}); recorded as managed` : `up to date (${label})`, observed, fresh);
  }
  if (recorded && recorded.kind === target.kind && recorded.sha256 === hash) {
    const from = recorded.template === target.template ? `v${recorded.version}` : `${recorded.template} v${recorded.version}`;
    return op("upgrade", `unchanged since CI Agent Sync wrote ${from}; replace ${what} with ${label}`, observed, true);
  }
  if (!recorded && (target.kind === "file" ? target.earlier?.includes(lf) : target.earlier?.(lf))) {
    return op("upgrade", `as an earlier CI Agent Sync wrote it, with no entry in ${MANIFEST_FILE}; replace ${what} with ${label}`, observed, true);
  }
  const why = recorded
    ? `edited since CI Agent Sync wrote ${recorded.template} v${recorded.version}`
    : `not recorded as written by CI Agent Sync (no entry in ${MANIFEST_FILE})`;
  return op("kept", `${why}; kept as it is. See the difference: ${options.hint(target.path)} (to take the template instead, delete ${what} and run again)`, observed, false);
}

/**
 * Carry out the create, upgrade and record operations of a plan, updating the manifest in
 * memory (the caller writes it). Each file is checked again first: if it changed after the
 * plan, the operation becomes kept and nothing is written.
 */
export function applyManaged(repo: string, ops: ReadonlyArray<ManagedOp>, manifest: Manifest): ManagedOp[] {
  return ops.map((op) => {
    if (op.status === "kept" || !op.record) return op;
    const path = resolveInRepo(repo, op.target.path);
    if (typeof path !== "string") return { ...op, status: "kept", record: false, detail: `${path.problem}; nothing written` };
    let text: string | null;
    try {
      text = readIfPresent(path);
    } catch {
      return { ...op, status: "kept", record: false, detail: "could not be read; nothing written" };
    }
    if ((text === null ? null : sha256Text(text)) !== op.observed) {
      return { ...op, status: "kept", record: false, detail: "changed after the plan was made; nothing written (run the command again)" };
    }
    let detail = op.detail;
    if (op.status === "create" || op.status === "upgrade") {
      const next = op.target.kind === "file" ? inLineEndingOf(text, op.target.content) : withBlock(text, op.target);
      try {
        writeAtomic(path, next, { exclusive: text === null, mode: text === null ? undefined : statSync(path).mode & 0o777 });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return { ...op, status: "kept", record: false, detail: code === "EEXIST" ? "appeared after the plan was made; nothing written" : `not written (${code ?? "error"})` };
      }
      const label = `${op.target.template} v${op.target.version}`;
      detail = op.status === "upgrade" ? `upgraded to ${label}` : op.target.kind === "block" && text !== null ? `added the managed block (${label})` : `created (${label})`;
    } else {
      detail = `up to date (${op.target.template} v${op.target.version}); recorded as managed`;
    }
    manifest.managed[op.key] = { kind: op.target.kind, template: op.target.template, version: op.target.version, sha256: sha256Text(op.target.content) };
    return { ...op, detail };
  });
}

/**
 * The current text of a target (the whole file, or just its block), null when absent, or why it
 * is never written: the same refusals the plan gives, so a diff does not promise a write.
 */
export function currentText(repo: string, target: ManagedTarget): string | null | { problem: string } {
  const path = resolveInRepo(repo, target.path);
  if (typeof path !== "string") return path;
  let text: string | null;
  try {
    text = readIfPresent(path);
  } catch {
    return { problem: `${target.path} could not be read` };
  }
  if (text === null || target.kind === "file") return text;
  const found = findBlock(text, target);
  if (found === "broken") return { problem: `the ${target.begin} and ${target.end} markers in ${target.path} are not a pair on lines of their own` };
  return found === "absent" ? null : found.text;
}

/** A unified diff from the repository's copy to the template, for a person deciding what to merge. */
export function diffManaged(repo: string, target: ManagedTarget): string {
  const current = currentText(repo, target);
  const where = target.kind === "file" ? target.path : `${target.path} (${target.block} block)`;
  // Each problem names the file already.
  if (current !== null && typeof current === "object") return `${current.problem}; nothing is compared, and applying writes nothing there.\n`;
  if (current === null) return `${where} is absent; applying would create it from ${target.template} v${target.version}.\n`;
  // As LF, so a CRLF checkout shows only the lines that differ.
  const lf = lfText(current);
  if (lf === target.content) return `${where} matches ${target.template} v${target.version}.\n`;
  return unifiedDiff(lf, target.content, `${where} (this repository)`, `${where} (${target.template} v${target.version})`);
}

type Edit = { readonly kind: " " | "-" | "+"; readonly line: string };
const MAX_DIFF_CELLS = 4_000_000;

/** A small line diff (longest common subsequence) with three lines of context. */
export function unifiedDiff(before: string, after: string, fromLabel: string, toLabel: string, context = 3): string {
  const a = before.replace(/\n$/u, "").split("\n");
  const b = after.replace(/\n$/u, "").split("\n");
  const header = `--- ${fromLabel}\n+++ ${toLabel}\n`;
  if ((a.length + 1) * (b.length + 1) > MAX_DIFF_CELLS) return `${header}(the files differ; too long to compare here, so use git diff --no-index)\n`;
  const width = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i * width + j] = a[i] === b[j] ? lcs[(i + 1) * width + j + 1] + 1 : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }
  const edits: Edit[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      edits.push({ kind: " ", line: a[i] });
      i += 1;
      j += 1;
    } else if (j >= b.length || (i < a.length && lcs[(i + 1) * width + j] >= lcs[i * width + j + 1])) {
      edits.push({ kind: "-", line: a[i] });
      i += 1;
    } else {
      edits.push({ kind: "+", line: b[j] });
      j += 1;
    }
  }
  const changed = edits.map((edit, index) => (edit.kind === " " ? -1 : index)).filter((index) => index >= 0);
  if (changed.length === 0) return `${header}(no difference)\n`;
  const hunks: Array<[number, number]> = [];
  for (const index of changed) {
    const from = Math.max(0, index - context);
    const to = Math.min(edits.length - 1, index + context);
    const last = hunks[hunks.length - 1];
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else hunks.push([from, to]);
  }
  let out = header;
  for (const [from, to] of hunks) {
    let oldStart = 1;
    let newStart = 1;
    for (let k = 0; k < from; k += 1) {
      if (edits[k].kind !== "+") oldStart += 1;
      if (edits[k].kind !== "-") newStart += 1;
    }
    const slice = edits.slice(from, to + 1);
    const oldCount = slice.filter((edit) => edit.kind !== "+").length;
    const newCount = slice.filter((edit) => edit.kind !== "-").length;
    out += `@@ -${oldCount ? oldStart : oldStart - 1},${oldCount} +${newCount ? newStart : newStart - 1},${newCount} @@\n`;
    for (const edit of slice) out += `${edit.kind}${edit.line}\n`;
  }
  return out;
}

/** A path shown relative to the repository, with forward slashes. */
export function repoRelative(repo: string, path: string): string {
  return relative(repo, path).split(sep).join("/");
}
