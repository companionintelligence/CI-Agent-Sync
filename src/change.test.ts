import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { cancelledBeforeAssignment, githubRepository, parseWorkflowRuns, parsePullRequest, summarizeChange } from "./change.ts";
import { refusal } from "./atlas-web.ts";

export async function changeChecks(): Promise<void> {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  assert.equal(githubRepository("git@github.com:owner/app.git"), "owner/app");
  assert.equal(githubRepository("https://github.com/owner/app.git"), "owner/app");
  assert.equal(githubRepository("https://user:token@github.com/owner/app"), null);
  assert.equal(githubRepository("https://github.com.example/owner/app"), null);

  const response = parsePullRequest({
    headRefOid: b,
    url: "https://github.com/owner/app/pull/12",
    title: "Verify recovery",
    closingIssuesReferences: [{ title: "Retest restore", url: "https://github.com/owner/app/issues/3" }],
    statusCheckRollup: [
      { name: "Build", conclusion: "SUCCESS", detailsUrl: "https://github.com/owner/app/actions/runs/2" },
      { name: "Optional smoke", conclusion: "SKIPPED", detailsUrl: "javascript:alert(1)" },
      { context: "Preview", state: "PENDING", targetUrl: "https://github.com.example" },
      { name: "Malformed result", status: "COMPLETED" },
    ],
  }, a);
  assert.equal(response.state, "found");
  if (response.state === "found") {
    assert.equal(response.matches, false);
    assert.equal(response.issues[0].title, "Retest restore");
    assert.deepEqual(response.checks.map((row) => row.status), ["Passed", "Skipped", "Running", "Unknown"]);
    assert.equal(response.checks[1].url, null);
    assert.equal(response.checks[2].url, null);
  }
  assert.equal(parsePullRequest({ url: "file:///tmp/pr", headRefOid: a }, a).state, "unavailable");

  const manual = { event: "workflow_dispatch", headSha: a, workflowName: "CI", status: "completed", conclusion: "success",
    url: "https://github.com/owner/app/actions/runs/10" };
  assert.deepEqual(parseWorkflowRuns([
    manual,
    { ...manual, headSha: b },
    { ...manual, event: "push" },
    { ...manual, url: "https://github.com/owner/other/actions/runs/10" },
    { ...manual, event: "schedule" },
  ], "owner/app", a, "workflow_dispatch"), [{ name: "CI", workflow: null, status: "Passed", url: manual.url }]);
  assert.equal(parseWorkflowRuns({}, "owner/app", a, "workflow_dispatch"), null);

  assert.deepEqual(parseWorkflowRuns([manual, { ...manual, event: "schedule" }, { ...manual, event: "schedule", headSha: b }], "owner/app", a, "schedule"),
    [{ name: "CI", workflow: null, status: "Passed", url: manual.url }]);

  assert.deepEqual(parseWorkflowRuns([manual, { ...manual, event: "push" }, { ...manual, event: "push", headSha: b }], "owner/app", a, "push"),
    [{ name: "CI", workflow: null, status: "Passed", url: manual.url }]);

  const queued = { ...manual, event: "schedule", status: "queued", conclusion: null, createdAt: "2026-12-26T04:45:00Z" };
  const now = Date.parse("2026-12-26T05:00:00Z");
  assert.equal(parseWorkflowRuns([queued], "owner/app", a, "schedule", now)?.[0]?.queueMinutes, 15);
  assert.equal(parseWorkflowRuns([queued], "owner/app", a, "schedule", now - 1)?.[0]?.queueMinutes, undefined);
  assert.equal(parseWorkflowRuns([{ ...queued, status: "waiting" }], "owner/app", a, "schedule", now)?.[0]?.queueMinutes, undefined);

  const unassigned = { conclusion: "cancelled", runner_id: 0, runner_name: "", steps: [] };
  assert.equal(cancelledBeforeAssignment({ jobs: [unassigned], total_count: 1 }), true);
  assert.equal(cancelledBeforeAssignment({ jobs: [unassigned, { ...unassigned, runner_id: 11 }], total_count: 2 }), false);
  assert.equal(cancelledBeforeAssignment({ jobs: [unassigned], total_count: 2 }), false);

  const boundary = { bind: "127.0.0.1", port: 8787, allowRemote: false, token: "test-token" };
  const headers = { host: "127.0.0.1:8787" };
  assert.equal(refusal("GET", "/api/console/change", headers, boundary)?.status, 403);
  assert.equal(refusal("GET", "/api/console/change", { ...headers, "x-agent-atlas-token": "test-token" }, boundary), null);

  const repo = mkdtempSync(join(tmpdir(), "agent-sync-change-"));
  function git(...args: string[]) {
    const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  try {
    git("init", "-b", "pilot");
    git("config", "user.email", "fixture@example.com");
    git("config", "user.name", "Fixture");
    git("config", "commit.gpgsign", "false");
    git("remote", "add", "origin", "https://github.com/owner/app.git");
    mkdirSync(join(repo, "docs"));
    writeFileSync(join(repo, "docs", "change-evidence.md"), "Fixture\n");
    git("add", "docs");
    git("-c", "core.hooksPath=/dev/null", "commit", "--message", "Fixture");
    const clean = await summarizeChange(repo);
    assert.equal(clean.branch, "pilot");
    assert.equal(clean.dirty, false);
    assert.equal(clean.manualRuns, null);
    assert.equal(clean.scheduledRuns, null);
    assert.equal(clean.pushRuns, null);
    assert.equal(clean.playbook, `https://github.com/owner/app/blob/${clean.commit}/docs/change-evidence.md`);
    writeFileSync(join(repo, "untracked.txt"), "in progress\n");
    assert.equal((await summarizeChange(repo)).dirty, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}
