// The links `agentctl skills link` made in one checkout of a repository, and the folder each
// points at, kept in .agent-configs/managed.local.json. A link points into one machine's CI Agent
// Sync checkout, so its record is machine-specific too: it is never committed (the .gitignore
// links block lists it), unlike managed.json, which records only what every checkout shares.
// With it a later run can tell a link CI Agent Sync made, still pointing where it was put (at
// another checkout of the store, say), from one a person changed.
//
// Saving works like managed.json's: the file is read again and only this run's changes are
// applied, through a temporary file renamed into place.

import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { errorCode, mergeChanges, resolveInRepo, writeAtomic } from "./managed-files.ts";
import { insideGit } from "./repo-paths.ts";

export const LINK_RECORD_FILE = ".agent-configs/managed.local.json";
const SCHEMA_VERSION = 1;
const ABOUT = "Links agentctl skills link made in this checkout, and the folder each points at. Machine-specific: the .gitignore links block keeps this file out of Git.";

export type LinkEntry = { readonly skill: string; readonly target: string };
export type LinkRecord = { links: Record<string, LinkEntry> };

const PATH_RE = /^[A-Za-z0-9._@+-][A-Za-z0-9._@+/-]*$/u;
const ID_RE = /^[a-z0-9][a-z0-9-]*$/u;
const sameEntry = (a: LinkEntry | undefined, b: LinkEntry | undefined): boolean => a === b || (a !== undefined && b !== undefined && a.skill === b.skill && a.target === b.target);

/** Each record object as it was read or last saved, so a save applies only what changed since. */
const SAVED = new WeakMap<LinkRecord, Record<string, LinkEntry>>();
const remember = (record: LinkRecord): { record: LinkRecord } => {
  SAVED.set(record, { ...record.links });
  return { record };
};

function decodeEntry(path: string, raw: unknown): LinkEntry | string {
  if (!PATH_RE.test(path) || path === "__proto__" || path.split("/").some((part) => part === "" || part === "." || part === "..") || insideGit(path)) return `"${path}" is not a repository-relative path`;
  const value = raw as Partial<LinkEntry> | null;
  if (!value || typeof value !== "object" || typeof value.skill !== "string" || !ID_RE.test(value.skill) || typeof value.target !== "string" || !isAbsolute(value.target)) return `${path}: needs a skill id and the absolute folder it links to`;
  return { skill: value.skill, target: value.target };
}

/** The record: empty when there is none, and a problem when it cannot be read (then nothing is applied). */
export function readLinkRecord(repo: string): { record: LinkRecord; problem?: string } {
  const file = resolveInRepo(repo, LINK_RECORD_FILE);
  if (typeof file !== "string") return { record: { links: {} }, problem: file.problem };
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return remember({ links: {} });
    return { record: { links: {} }, problem: `${LINK_RECORD_FILE} could not be read (${errorCode(error)})` };
  }
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    return { record: { links: {} }, problem: `${LINK_RECORD_FILE} is not valid JSON; delete it and run again (the links stay, but count as unrecorded)` };
  }
  if (!raw || typeof raw !== "object" || raw.schema_version !== SCHEMA_VERSION || !raw.links || typeof raw.links !== "object" || Array.isArray(raw.links)) {
    return { record: { links: {} }, problem: `${LINK_RECORD_FILE} is not a schema_version ${SCHEMA_VERSION} link record` };
  }
  const record: LinkRecord = { links: {} };
  for (const [path, value] of Object.entries(raw.links)) {
    const entry = decodeEntry(path, value);
    if (typeof entry === "string") return { record: { links: {} }, problem: `${LINK_RECORD_FILE}: ${entry}` };
    record.links[path] = entry;
  }
  return remember(record);
}

export function renderLinkRecord(record: LinkRecord): string {
  const links = Object.fromEntries(Object.keys(record.links).sort().map((path) => [path, { skill: record.links[path].skill, target: record.links[path].target }]));
  return `${JSON.stringify({ schema_version: SCHEMA_VERSION, about: ABOUT, links }, null, 2)}\n`;
}

/**
 * Save the record and return whether the file changed: what this run changed since it read the
 * record goes onto the file as it is now. Throws an error naming the record by its repository path
 * and the error code, never an absolute path.
 */
export function writeLinkRecord(repo: string, record: LinkRecord): boolean {
  const file = resolveInRepo(repo, LINK_RECORD_FILE);
  if (typeof file !== "string") throw new Error(file.problem);
  const onDisk = readLinkRecord(repo);
  if (onDisk.problem) throw new Error(`${onDisk.problem}; nothing was saved`);
  const merged: LinkRecord = { links: mergeChanges(SAVED.get(record) ?? {}, record.links, onDisk.record.links, sameEntry) };
  const text = renderLinkRecord(merged);
  let current: string | null;
  try {
    current = readFileSync(file, "utf8");
  } catch {
    current = null;
  }
  // No file and nothing to record: nothing to write.
  const wrote = current === null ? Object.keys(merged.links).length > 0 : current !== text;
  if (wrote) {
    try {
      writeAtomic(file, text, { exclusive: false });
    } catch (error) {
      throw new Error(`${LINK_RECORD_FILE} could not be written (${errorCode(error)})`);
    }
  }
  record.links = merged.links;
  remember(record);
  return wrote;
}
