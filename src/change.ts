import { resolve } from "node:path";
import { safeDetail, runCommandAsync, parseArgs } from "./core.ts";

import type { ChangeCheck, ChangeSummary, PullRequestEvidence } from "./change-contract.ts";

const PLAYBOOK = "docs/change-evidence.md";
const QUEUE_WARNING_MINUTES = 15;
const COMMIT = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i;
const GITHUB_REMOTE = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9_.-]+)\/([a-z0-9_.-]+)\/?$/i;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function label(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? safeDetail(value, 180) : fallback;
}

function githubLink(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.origin === "https://github.com" && !url.username && !url.password && !url.search && !url.hash ? url.href : null;
  } catch {
    return null;
  }
}

export function githubRepository(remote: string): string | null {
  const match = GITHUB_REMOTE.exec(remote.trim());
  if (!match) return null;
  const name = match[2].replace(/\.git$/i, "");
  if (![match[1], name].every((part) => part && part !== "." && part !== "..")) return null;
  return `${match[1]}/${name}`;
}

function checkStatus(check: Record<string, unknown>): ChangeCheck["status"] {
  const source = typeof check.conclusion === "string" && check.conclusion ? check.conclusion : check.state || check.status;
  switch (String(source).toUpperCase()) {
    case "SUCCESS": return "Passed";
    case "FAILURE": case "TIMED_OUT": case "STARTUP_FAILURE": case "ACTION_REQUIRED": case "ERROR": return "Failed";
    case "IN_PROGRESS": case "PENDING": return "Running";
    case "QUEUED": case "REQUESTED": case "WAITING": case "EXPECTED": return "Queued";
    case "SKIPPED": return "Skipped";
    case "NEUTRAL": return "Neutral";
    case "CANCELLED": case "STALE": return "Cancelled";
    default: return "Unknown";
  }
}

export function parsePullRequest(value: unknown, commit: string): PullRequestEvidence {
  const row = record(value);
  const url = githubLink(row.url);
  const head = typeof row.headRefOid === "string" ? row.headRefOid : "";
  if (!url || !/^\/[^/]+\/[^/]+\/pull\/\d+$/.test(new URL(url).pathname) || !COMMIT.test(head)) {
    return { state: "unavailable", message: "GitHub returned incomplete pull request evidence." };
  }
  const checks = Array.isArray(row.statusCheckRollup) ? row.statusCheckRollup.slice(0, 100).map((entry): ChangeCheck => {
    const check = record(entry);
    return { name: label(check.name || check.context, "Check"), workflow: check.workflowName ? label(check.workflowName, "Workflow") : null,
      status: checkStatus(check), url: githubLink(check.detailsUrl || check.targetUrl) };
  }) : [];
  const issues = Array.isArray(row.closingIssuesReferences) ? row.closingIssuesReferences.slice(0, 15).flatMap((entry) => {
    const issue = record(entry);
    const link = githubLink(issue.url);
    return link ? [{ url: link, title: label(issue.title, "Linked issue") }] : [];
  }) : [];
  return { state: "found", url, title: label(row.title, "Pull request"), commit: head, matches: head.toLowerCase() === commit.toLowerCase(), checks, issues };
}

export function parseWorkflowRuns(value: unknown, repository: string, commit: string, event: "workflow_dispatch" | "schedule" | "push", now = Date.now()): ChangeCheck[] | null {
  if (!Array.isArray(value)) return null;
  return value.slice(0, 20).flatMap((entry) => {
    const run = record(entry);
    if (run.event !== event || run.headSha !== commit) return [];
    const url = githubLink(run.url);
    if (!url) return [];
    const path = new URL(url).pathname.toLowerCase();
    const prefix = `/${repository.toLowerCase()}/actions/runs/`;
    if (!path.startsWith(prefix) || !/^\d+$/.test(path.slice(prefix.length))) return [];
    const status = checkStatus(run);
    const queuedAt = typeof run.createdAt === "string" ? Date.parse(run.createdAt) : NaN;
    const minutes = Math.floor((now - queuedAt) / 60_000);
    const queueMinutes = run.status === "queued" && status === "Queued" && minutes >= QUEUE_WARNING_MINUTES ? minutes : undefined;
    return [{ name: label(run.workflowName, "Workflow"), workflow: null, status, url,
      ...(queueMinutes === undefined ? {} : { queueMinutes }) }];
  });
}

export function cancelledBeforeAssignment(value: unknown): boolean {
  const response = record(value);
  if (!Array.isArray(response.jobs) || !response.jobs.length || response.jobs.length !== response.total_count) return false;
  return response.jobs.every((entry) => {
    const job = record(entry);
    return job.conclusion === "cancelled" && job.runner_id === 0 && job.runner_name === "" &&
      Array.isArray(job.steps) && job.steps.length === 0;
  });
}

async function annotateCancelledRuns(repo: string, repository: string, checks: ChangeCheck[]): Promise<void> {
  const cancelled = checks.filter((check) => check.status === "Cancelled" && check.url).slice(0, 3);
  await Promise.all(cancelled.map(async (check) => {
    // parseWorkflowRuns already bound this run URL to repository and checked the numeric ID.
    const id = check.url?.split("/").at(-1);
    const jobs = await runCommandAsync("gh", ["api", `repos/${repository}/actions/runs/${id}/jobs?per_page=100`], {
      cwd: repo, timeoutMs: 3_500, maxBuffer: 512_000, env: { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
    });
    if (jobs.exitCode !== 0) return;
    try {
      if (cancelledBeforeAssignment(JSON.parse(jobs.stdout))) check.cancelledBeforeAssignment = true;
    } catch {
      // Keep the workflow conclusion if detailed job evidence is unavailable.
    }
  }));
}

async function readWorkflowRuns(repo: string, repository: string, commit: string, event: "workflow_dispatch" | "schedule" | "push"): Promise<NonNullable<ChangeSummary["manualRuns"]>> {
  const result = await runCommandAsync("gh", ["run", "list", "--repo", repository, "--commit", commit,
    "--event", event, "--limit", "20", "--json", "event,headSha,workflowName,status,conclusion,url,createdAt"], {
    cwd: repo, timeoutMs: 10_000, maxBuffer: 512_000, env: { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
  });
  try {
    const checks = result.exitCode === 0 ? parseWorkflowRuns(JSON.parse(result.stdout), repository, commit, event) : null;
    if (checks && event === "schedule") await annotateCancelledRuns(repo, repository, checks);
    return { commit, checks };
  } catch {
    return { commit, checks: null };
  }
}

async function canonicalRepository(repo: string, remote: string): Promise<string> {
  // GitHub redirects renamed repositories, but workflow URLs name the current repository.
  // Resolve the canonical identity before checking the path of each evidence link.
  const result = await runCommandAsync("gh", ["repo", "view", remote, "--json", "nameWithOwner"], {
    cwd: repo, timeoutMs: 10_000, maxBuffer: 512_000, env: { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
  });
  try {
    if (result.exitCode === 0) {
      const name = record(JSON.parse(result.stdout)).nameWithOwner;
      if (typeof name === "string") return githubRepository(`https://github.com/${name}`) ?? remote;
    }
  } catch {
    // Use the configured repository if GitHub cannot resolve it.
  }
  return remote;
}

async function readPullRequest(repo: string, github: string | null, branch: string | null, commit: string): Promise<PullRequestEvidence> {
  if (!github) return { state: "disabled", message: "Set a GitHub.com origin to load pull request checks." };
  if (!branch || branch.startsWith("-")) return { state: "disabled", message: "Switch to a named branch to load its pull request." };
  const result = await runCommandAsync("gh", ["pr", "view", "--repo", github, "--json",
    "url,title,headRefOid,statusCheckRollup,closingIssuesReferences", "--", branch], {
    cwd: repo, timeoutMs: 10_000, maxBuffer: 512_000, env: { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
  });
  if (result.exitCode !== 0) {
    if (/no pull requests? found/i.test(result.stderr)) return { state: "missing", message: "GitHub has no pull request for this branch." };
    return { state: "unavailable", message: "GitHub checks could not be loaded. Check the local GitHub CLI sign-in and repository access." };
  }
  try {
    return parsePullRequest(JSON.parse(result.stdout), commit);
  } catch {
    return { state: "unavailable", message: "GitHub returned unreadable pull request evidence." };
  }
}

export async function summarizeChange(repo: string, github = false): Promise<ChangeSummary> {
  const git = (args: string[]) => runCommandAsync("git", ["--no-optional-locks", "-C", repo, ...args], { timeoutMs: 3_000, maxBuffer: 512_000 });
  const [head, branch, status, origin, playbook] = await Promise.all([
    git(["rev-parse", "--verify", "HEAD"]),
    git(["symbolic-ref", "--quiet", "--short", "HEAD"]),
    git(["status", "--porcelain", "-z"]),
    git(["config", "--local", "--get", "remote.origin.url"]),
    git(["cat-file", "-e", `HEAD:${PLAYBOOK}`]),
  ]);
  const commit = head.stdout.trim();
  const name = branch.exitCode === 0 ? branch.stdout.trim() || null : null;
  if (head.exitCode !== 0 || !COMMIT.test(commit)) throw new Error("Open a Git worktree with a commit to see its change evidence.");
  const configuredRemote = origin.exitCode === 0 ? githubRepository(origin.stdout) : null;
  const remote = github && configuredRemote ? await canonicalRepository(repo, configuredRemote) : configuredRemote;
  const [pullRequest, manualRuns, scheduledRuns, pushRuns] = await Promise.all([
    github ? readPullRequest(repo, remote, name, commit) : null,
    github && remote ? readWorkflowRuns(repo, remote, commit, "workflow_dispatch") : null,
    github && remote ? readWorkflowRuns(repo, remote, commit, "schedule") : null,
    github && remote ? readWorkflowRuns(repo, remote, commit, "push") : null,
  ]);
  return {
    branch: name,
    commit,
    dirty: status.exitCode === 0 ? Boolean(status.stdout) : null,
    actions: remote ? `https://github.com/${remote}/actions` : null,
    playbook: remote && playbook.exitCode === 0 ? `https://github.com/${remote}/blob/${commit}/${PLAYBOOK}` : null,
    pullRequest,
    manualRuns,
    scheduledRuns,
    pushRuns,
  };
}

export async function changeCommand(args: string[]): Promise<number> {
  const parsed = parseArgs(args);
  const usage = "usage: agentctl change [--repo DIR] [--github] [--json]";
  if (parsed.flags.has("--help")) { console.log(usage); return 0; }
  if (parsed.positional.length || [...parsed.flags].some((flag) => !["--github", "--json"].includes(flag)) ||
      [...parsed.values.keys()].some((flag) => flag !== "--repo")) {
    console.error(usage);
    return 2;
  }
  try {
    const change = await summarizeChange(resolve(parsed.values.get("--repo") ?? process.cwd()), parsed.flags.has("--github"));
    if (parsed.flags.has("--json")) {
      console.log(JSON.stringify(change, null, 2));
      return 0;
    }
    console.log(`${change.branch ?? "Detached HEAD"} · ${change.commit}`);
    console.log(change.dirty === null ? "Worktree status unavailable." : change.dirty ? "Uncommitted changes." : "Clean worktree.");
    if (change.playbook) console.log(`Verification guide: ${change.playbook}`);
    if (change.pullRequest?.state === "found") {
      const result = change.pullRequest;
      console.log(`${result.title}: ${result.url}`);
      console.log(`Checks for ${result.commit}${result.matches ? "" : " (different from local HEAD)"}`);
      for (const check of result.checks) console.log(`  ${check.status}  ${check.workflow ? check.workflow + " / " : ""}${check.name}`);
    } else if (change.pullRequest) console.log(change.pullRequest.message);
    for (const [title, runs] of [["Manual", change.manualRuns], ["Scheduled", change.scheduledRuns], ["Branch push", change.pushRuns]] as const) {
      if (!runs) continue;
      console.log(`${title} workflow runs for ${runs.commit}`);
      if (runs.checks === null) console.log(`${title} workflow runs could not be loaded.`);
      else for (const run of runs.checks) {
        const status = run.cancelledBeforeAssignment ? "Cancelled before runner assignment"
          : run.queueMinutes ? `Queued for ${run.queueMinutes} min` : run.status;
        console.log(`  ${status}  ${run.name} ${run.url ?? ""}`.trimEnd());
      }
    }
    return 0;
  } catch (error) {
    console.error(safeDetail(error));
    return 1;
  }
}
