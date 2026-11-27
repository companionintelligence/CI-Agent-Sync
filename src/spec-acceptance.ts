// Acceptance records: a reviewer's sign-off on one version of a spec.
//
// `agentctl spec accept --apply` writes .agent-configs/acceptance/<id>.json with the
// sha256 of the spec's .md, its .qnt and its generated files, the commit, a summary of
// the checks that passed, who accepted it and when. `agentctl spec check` and
// `agentctl spec review` compare those hashes with the files as they are now, and report
// an acceptance whose files changed as stale: an error for an entry with gate required,
// a warning otherwise. This module reads files only; it never runs a tool.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const ACCEPTANCE_DIR = ".agent-configs/acceptance";
export const ACCEPTANCE_SCHEMA_VERSION = 1;

export type AcceptanceRecord = {
  readonly schema_version: number;
  readonly id: string;
  readonly spec?: string;
  /** Repo-relative path to sha256. */
  readonly files: Readonly<Record<string, string>>;
  readonly commit: string;
  readonly checks: ReadonlyArray<Record<string, unknown>>;
  readonly accepted_by: string;
  readonly accepted_at: string;
};

export function acceptanceFile(id: string): string {
  return `${ACCEPTANCE_DIR}/${id}.json`;
}

/** The sha256 of each file, or null when it is missing. */
export function fileHashes(repo: string, paths: ReadonlyArray<string>): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const path of [...new Set(paths)].sort()) {
    const absolute = join(repo, path);
    out[path] = existsSync(absolute) ? createHash("sha256").update(readFileSync(absolute)).digest("hex") : null;
  }
  return out;
}

/** The record for `id`, undefined when there is none, or an error when it does not parse. */
export function readAcceptance(repo: string, id: string): { readonly record: AcceptanceRecord } | { readonly error: string } | undefined {
  const file = join(repo, acceptanceFile(id));
  if (!existsSync(file)) return undefined;
  try {
    const record = JSON.parse(readFileSync(file, "utf8"));
    if (typeof record !== "object" || record === null || typeof record.files !== "object" || record.files === null || typeof record.commit !== "string") {
      return { error: `${acceptanceFile(id)} is not an acceptance record` };
    }
    for (const [path, hash] of Object.entries(record.files)) {
      if (typeof hash !== "string" || !/^[0-9a-f]{64}$/u.test(hash)) return { error: `${acceptanceFile(id)}: files.${path} is not a sha256` };
    }
    return { record: record as AcceptanceRecord };
  } catch (error) {
    return { error: `${acceptanceFile(id)} does not parse: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export type Staleness = { readonly changed: string[]; readonly missing: string[]; readonly added: string[] };

/**
 * What changed since the acceptance: files whose hash differs, accepted files that are
 * gone, and files the entry now lists that the acceptance did not cover.
 */
export function staleness(repo: string, record: AcceptanceRecord, current: ReadonlyArray<string> = []): Staleness {
  const hashes = fileHashes(repo, [...Object.keys(record.files), ...current]);
  const changed: string[] = [];
  const missing: string[] = [];
  const added: string[] = [];
  for (const [path, hash] of Object.entries(hashes)) {
    const accepted = record.files[path];
    if (accepted === undefined) added.push(path);
    else if (hash === null) missing.push(path);
    else if (hash !== accepted) changed.push(path);
  }
  return { changed, missing, added };
}

export function isStale(found: Staleness): boolean {
  return found.changed.length + found.missing.length + found.added.length > 0;
}

export function describeStaleness(found: Staleness): string {
  const parts = [
    ...(found.changed.length > 0 ? [`changed: ${found.changed.join(", ")}`] : []),
    ...(found.missing.length > 0 ? [`missing: ${found.missing.join(", ")}`] : []),
    ...(found.added.length > 0 ? [`not covered by the acceptance: ${found.added.join(", ")}`] : []),
  ];
  return parts.join("; ");
}

type CheckLike = { id: string; status: "ok" | "warn" | "error" | "info"; detail: string; [key: string]: unknown };

/**
 * The acceptance check for one registry entry, or undefined when it has no record. A
 * stale record is an error for a required entry and a warning otherwise.
 */
export function acceptanceCheck(repo: string, entry: { readonly id: string; readonly gate?: string; readonly status: string; readonly artefacts?: ReadonlyArray<string> }): CheckLike | undefined {
  const read = readAcceptance(repo, entry.id);
  if (read === undefined) return undefined;
  const required = entry.gate === "required" && (entry.status === "checked" || entry.status === "conformance");
  if ("error" in read) return { id: `acceptance.${entry.id}`, status: required ? "error" : "warn", detail: read.error };
  const found = staleness(repo, read.record, entry.artefacts ?? []);
  const accepted = `accepted at ${read.record.commit.slice(0, 12)} by ${read.record.accepted_by}`;
  if (!isStale(found)) return { id: `acceptance.${entry.id}`, status: "ok", detail: `${accepted}; the hashes match`, commit: read.record.commit };
  return {
    id: `acceptance.${entry.id}`,
    status: required ? "error" : "warn",
    detail: `stale: ${accepted}, since then ${describeStaleness(found)}; run agentctl spec review --only ${entry.id}`,
    commit: read.record.commit,
    stale: found,
  };
}
