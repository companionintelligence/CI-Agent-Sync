// Console state: the catalog, the workspace repositories and their dots, the chosen
// repository and this session's jobs. Only preferences are kept in localStorage; no payload
// that came from a repository is stored. Each repository's status is status.ts's to keep.

import { api, type Catalog, type Repo, type Runtime, type SpecsPayload, type StageRun } from "./api.ts";
import { noteRuntime } from "./hub.ts";
import { forgetStatus, peekStatus } from "./status.ts";
import { DOT_LABELS, type RepoDotFields } from "../../../src/status-contract.ts";

/** "chrome" redraws the sidebar, top bar and drawer only; "view" also redraws the open view. */
export type Scope = "chrome" | "view";
type Listener = (scope: Scope) => void;

const REPO_KEY = "ci-agent-sync.console.repo";

export type Job = { id: number; kind: string; repo: string; status: "running" | "ok" | "warn" | "error"; message: string; started: string; finished?: string };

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
  /** The newest dot of each repository: from the list, then from each refetch of it. */
  dots: new Map<string, RepoDotFields>(),
  workspaceRoot: "",
  repo: localStorage.getItem(REPO_KEY) || "self",
  specs: new Map<string, SpecsPayload>(),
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

function dotsOf(repos: Repo[]): Map<string, RepoDotFields> {
  const dots = new Map<string, RepoDotFields>();
  for (const repo of repos) if (repo.dot) dots.set(repo.id, { dot: repo.dot, dot_label: repo.dot_label ?? DOT_LABELS[repo.dot] });
  return dots;
}

function takeRepos(payload: { root: string; repos: Repo[] }): void {
  store.repos = payload.repos;
  store.workspaceRoot = payload.root;
  const dots = dotsOf(payload.repos);
  for (const repo of payload.repos) {
    const previous = store.dots.get(repo.id);
    if (previous && !dots.has(repo.id)) dots.set(repo.id, previous);
  }
  store.dots = dots;
}

export async function boot(): Promise<void> {
  // Noted before the sidebar draws the runtime, so it already knows whether this is Hub mode.
  const noted = api.runtime().then((runtime) => { noteRuntime(runtime); return runtime; }).catch(() => undefined);
  const [catalog, repos, runtime] = await Promise.all([api.catalog(), api.repos(false), noted]);
  store.catalog = catalog;
  store.runtime = runtime;
  takeRepos(repos);
  if (!store.repos.some((repo) => repo.id === store.repo)) store.repo = "self";
  emit();
  if (store.dots.size < store.repos.length) refreshDots();
}

/** Read the repository list again, after a new app. */
export async function reloadRepos(): Promise<void> {
  takeRepos(await api.repos(false));
  refreshDots();
}

let dotsPending = false;
let dotsAsked = 0;

/**
 * Ask for the dots again, once for the events of a quarter of a second. Only the dots change
 * (the left column repaints them in place); a failed or outdated answer changes nothing.
 */
export function refreshDots(): void {
  if (dotsPending) return;
  dotsPending = true;
  window.setTimeout(async () => {
    dotsPending = false;
    const asked = ++dotsAsked;
    try {
      const payload = await api.repos();
      if (asked !== dotsAsked) return;
      store.dots = dotsOf(payload.repos);
      emit("chrome");
    } catch {
      // The next event asks again.
    }
  }, 250);
}

export function currentRepo(): Repo | undefined {
  return store.repos.find((repo) => repo.id === store.repo);
}

/**
 * The spec the Spec screen shows for an address, of the chosen repository's `specs` in order:
 * the one spec= names, else the first. Review without spec= opens at the first spec with changes
 * waiting, and at none when only changes outside the specs wait (views/spec-screen.ts), so the
 * left column, the crumbs and the palette name the spec that is on screen.
 */
export function shownSpec<T extends { readonly file: string }>(specs: readonly T[], params: URLSearchParams): T | undefined {
  const named = specs.find((spec) => spec.file === params.get("spec"));
  if (named || params.has("spec") || params.get("view") !== "review") return named ?? specs[0];
  const findings = store.specs.get(store.repo)?.review.findings;
  const listed = peekStatus(store.repo)?.specs ?? [];
  return specs.find((spec) => (findings
    ? findings.some((finding) => finding.specFile === spec.file)
    : listed.some((item) => item.file === spec.file && item.waiting > 0)));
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

/**
 * Run an action as a job the Activity drawer shows, with its outcome and message. It may have
 * written, so the repository's status is asked again afterwards.
 */
export async function track<T extends { status?: string; message?: string }>(kind: string, work: () => Promise<T>, describe: (result: T) => string = (result) => result.message ?? result.status ?? "done", repo: string = store.repo): Promise<T> {
  const job = addJob(kind, repo);
  emit("chrome");
  try {
    const result = await work();
    // A partial backup is written, but not all of it: a warning, not a success.
    job.status = result.status === "error" ? "error" : result.status === "warn" || result.status === "partial" ? "warn" : "ok";
    job.message = describe(result);
    return result;
  } catch (error) {
    job.status = "error";
    job.message = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    job.finished = new Date().toISOString();
    forgetStatus(repo);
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

/** Check a repository (the chosen one unless said), as a job. */
export async function runChecks(id: string = store.repo): Promise<StageRun> {
  store.running.add(id);
  forgetStatus(id);
  emit();
  try {
    const run = await track("Check", () => api.specCheck(id), (result) => result.next?.action ?? result.status, id);
    store.specs.delete(id);
    return run;
  } finally {
    store.running.delete(id);
    forgetStatus(id);
    refreshDots();
    emit();
  }
}
