// The repository status behind Home, the left column and the Spec screen (GET
// /api/console/status; src/repo-status.ts derives it), and the Setup checklist's (GET
// /api/console/setup). One payload per repository is kept while it is current: a check that
// starts or ends, a write from this tab, another repository or the tab coming back into view
// forgets it, and the next draw asks again. Replay (GET /api/console/replay) runs Quint, so it
// carries the page token, as the simulator does.
//
// Shared by two branches, the shell and the Spec screen: copy it byte for byte, and change it
// in one place only.

import { ApiError, get, TOKEN } from "./api.ts";
import type { RepoStatus, ReplayPayload, SetupStatus } from "../../../src/status-contract.ts";

export type { RepoStatus, ReplayPayload, SetupStatus } from "../../../src/status-contract.ts";

type Entry<T> = { value?: T; pending?: Promise<T> };

const statuses = new Map<string, Entry<RepoStatus>>();
let setup: (Entry<SetupStatus> & { repo: string }) | undefined;

/** The repository's status: the kept one, the request already on its way, or a new request. */
export function loadStatus(repo: string): Promise<RepoStatus> {
  const kept = statuses.get(repo);
  if (kept?.value) return Promise.resolve(kept.value);
  if (kept?.pending) return kept.pending;
  const entry: Entry<RepoStatus> = {};
  statuses.set(repo, entry);
  entry.pending = get<RepoStatus>(`/api/console/status?repo=${encodeURIComponent(repo)}`).then(
    (value) => {
      // Forgotten while it was on its way: the answer is older than what forgot it.
      if (statuses.get(repo) === entry) entry.value = value;
      entry.pending = undefined;
      return value;
    },
    (error: unknown) => {
      if (statuses.get(repo) === entry) statuses.delete(repo);
      throw error;
    },
  );
  return entry.pending;
}

/** The kept status, without asking: the chrome draws from it while a request is on its way. */
export function peekStatus(repo: string): RepoStatus | undefined {
  return statuses.get(repo)?.value;
}

/** Forget one repository's status, or every one. */
export function forgetStatus(repo?: string): void {
  if (repo === undefined) statuses.clear();
  else statuses.delete(repo);
}

/** The Setup checklist for a repository. `fresh` probes this machine's tools again. */
export function loadSetup(repo: string, fresh = false): Promise<SetupStatus> {
  if (!fresh && setup?.repo === repo) {
    if (setup.value) return Promise.resolve(setup.value);
    if (setup.pending) return setup.pending;
  }
  const entry: Entry<SetupStatus> & { repo: string } = { repo };
  setup = entry;
  const query = new URLSearchParams({ repo });
  if (fresh) query.set("fresh", "1");
  entry.pending = get<SetupStatus>(`/api/console/setup?${query.toString()}`).then(
    (value) => {
      if (setup === entry) entry.value = value;
      entry.pending = undefined;
      return value;
    },
    (error: unknown) => {
      if (setup === entry) setup = undefined;
      throw error;
    },
  );
  return entry.pending;
}

export function peekSetup(repo: string): SetupStatus | undefined {
  return setup?.repo === repo ? setup.value : undefined;
}

export function forgetSetup(): void {
  setup = undefined;
}

/** The run that broke a property, as simulator moves. Quint runs, so the page token goes with it. */
export async function fetchReplay(repo: string, spec: string, property: string, seed: string): Promise<ReplayPayload> {
  const query = new URLSearchParams({ repo, spec, property, seed });
  const response = await fetch(`/api/console/replay?${query.toString()}`, { headers: { accept: "application/json", "x-agent-atlas-token": TOKEN }, cache: "no-store" });
  const text = await response.text();
  let body: { status?: string; message?: string };
  try {
    body = JSON.parse(text) as { status?: string; message?: string };
  } catch {
    throw new ApiError(text.slice(0, 200) || response.statusText, response.status);
  }
  if (!response.ok || body.status !== "ok") throw new ApiError(body.message || response.statusText, response.status);
  return body as ReplayPayload;
}

/** POSIX single-quoting: safe for any text, newlines included. */
function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

/** A path as a shell reads it: plain when it can be, `~/` kept outside the quotes. */
export function shellPath(display: string): string {
  if (/^~?[A-Za-z0-9._/-]*$/u.test(display)) return display;
  if (display.startsWith("~/")) return `"$HOME"/${shellQuote(display.slice(2))}`;
  return shellQuote(display);
}

/**
 * A status command (run inside the repository) as a terminal opened anywhere can paste it:
 * `cd <repository> && <command>`, or the command alone for this store's own checkout.
 */
export function inRepo(repo: { readonly id: string; readonly display: string }, command: string): string {
  return repo.id === "self" ? command : `cd ${shellPath(repo.display)} && ${command}`;
}

/** A past moment in words: "just now", "4 min ago", "3 h ago", "2 days ago". */
export function ago(iso: string, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (!Number.isFinite(seconds) || seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}
