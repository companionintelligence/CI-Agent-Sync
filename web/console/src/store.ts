// Console state: the catalog, the workspace repositories, the chosen repository and the last
// run of each check. Only preferences and run summaries are kept in localStorage; no payload
// that came from a repository is stored.

import { api, type Catalog, type Repo, type Runtime, type SpecsPayload, type StageRun } from "./api.ts";

/** "chrome" redraws the sidebar, top bar and drawer only; "view" also redraws the open view. */
export type Scope = "chrome" | "view";
type Listener = (scope: Scope) => void;

const REPO_KEY = "ci-agent-sync.console.repo";
const RUNS_KEY = "ci-agent-sync.console.runs";

export type Job = { id: number; kind: string; repo: string; status: "running" | "ok" | "warn" | "error"; message: string; started: string; finished?: string };
export type SavedRun = StageRun & { at: string };

/**
 * The repositories with a check in flight, counted: this tab's own run and one started in a
 * terminal can overlap on one repository, and the first to end must not clear the other.
 */
export class RunningRepos {
  private readonly counts = new Map<string, number>();

  has(id: string): boolean {
    return (this.counts.get(id) ?? 0) > 0;
  }

  add(id: string): void {
    this.counts.set(id, (this.counts.get(id) ?? 0) + 1);
  }

  delete(id: string): void {
    const left = (this.counts.get(id) ?? 0) - 1;
    if (left > 0) this.counts.set(id, left);
    else this.counts.delete(id);
  }
}

export const store = {
  jobs: [] as Job[],
  drawer: false,
  catalog: undefined as Catalog | undefined,
  runtime: undefined as Runtime | undefined,
  repos: [] as Repo[],
  workspaceRoot: "",
  repo: localStorage.getItem(REPO_KEY) || "self",
  specs: new Map<string, SpecsPayload>(),
  runs: readRuns(),
  running: new RunningRepos(),
  error: "",
};

const listeners = new Set<Listener>();

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function emit(scope: Scope = "view"): void {
  for (const listener of listeners) listener(scope);
}

function readRuns(): Record<string, SavedRun> {
  try {
    const parsed = JSON.parse(localStorage.getItem(RUNS_KEY) || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function boot(): Promise<void> {
  const [catalog, repos, runtime] = await Promise.all([api.catalog(), api.repos(), api.runtime().catch(() => undefined)]);
  store.catalog = catalog;
  store.runtime = runtime;
  store.repos = repos.repos;
  store.workspaceRoot = repos.root;
  if (!store.repos.some((repo) => repo.id === store.repo)) store.repo = "self";
  emit();
}

export function currentRepo(): Repo | undefined {
  return store.repos.find((repo) => repo.id === store.repo);
}

export function chooseRepo(id: string): void {
  store.repo = id;
  localStorage.setItem(REPO_KEY, id);
  emit();
}

/** The spec payload of the chosen repository, fetched once per session unless forced. */
export async function loadSpecs(force = false): Promise<SpecsPayload> {
  const id = store.repo;
  const cached = store.specs.get(id);
  if (cached && !force) return cached;
  const payload = await api.specs(id);
  store.specs.set(id, payload);
  // The view that asked already has the payload; only the top bar's review count changes.
  emit("chrome");
  return payload;
}

let jobIds = 0;

/** A running job at the top of the Activity drawer's list, which keeps the last 50. */
export function addJob(kind: string, repo: string = store.repo, started: string = new Date().toISOString()): Job {
  const job: Job = { id: ++jobIds, kind, repo, status: "running", message: "Running…", started };
  store.jobs.unshift(job);
  store.jobs.splice(50);
  return job;
}

/** Keep a repository's last 10-stage run, here and in localStorage. */
export function saveRun(id: string, run: SavedRun): void {
  store.runs[id] = run;
  try {
    localStorage.setItem(RUNS_KEY, JSON.stringify(store.runs));
  } catch {
    // Storage full or disabled: the run stays in this tab.
  }
}

/** Run an action as a job the Activity drawer shows, with its outcome and message. */
export async function track<T extends { status?: string; message?: string }>(kind: string, work: () => Promise<T>, describe: (result: T) => string = (result) => result.message ?? result.status ?? "done"): Promise<T> {
  const job = addJob(kind);
  emit("chrome");
  try {
    const result = await work();
    job.status = result.status === "error" ? "error" : result.status === "warn" ? "warn" : "ok";
    job.message = describe(result);
    return result;
  } catch (error) {
    job.status = "error";
    job.message = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    job.finished = new Date().toISOString();
    emit("chrome");
  }
}

export function clearJobs(): void {
  store.jobs = store.jobs.filter((job) => job.status === "running");
  emit("chrome");
}

export function toggleDrawer(open = !store.drawer): void {
  store.drawer = open;
  emit("chrome");
}

export async function runChecks(): Promise<StageRun> {
  const id = store.repo;
  store.running.add(id);
  emit();
  try {
    const run = await track("10-stage check", () => api.specCheck(id), (result) => result.next?.action ?? result.status);
    saveRun(id, { ...run, at: new Date().toISOString() });
    store.specs.delete(id);
    return run;
  } finally {
    store.running.delete(id);
    emit();
  }
}
