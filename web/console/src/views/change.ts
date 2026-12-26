import type { ChangeCheck, ChangeSummary, PullRequestEvidence } from "../../../../src/change-contract.ts";
import { changeEvidence } from "../api.ts";
import { copy, h, mount, pill, type Tone } from "../dom.ts";
import { inHub } from "../hub.ts";
import { href } from "../routes.ts";
import { currentRepo, store } from "../store.ts";

const tones: Record<ChangeCheck["status"], Tone> = {
  Passed: "ok", Failed: "error", Running: "info", Queued: "info", Skipped: "muted",
  Neutral: "muted", Cancelled: "warn", Unknown: "warn",
};

function external(label: string, url: string): HTMLAnchorElement {
  return h("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, label);
}

function checkList(checks: ChangeCheck[]): HTMLElement {
  return h("ul", { class: "op-list" }, checks.map((check) => {
    const name = [check.workflow, check.name].filter(Boolean).join(" / ");
    const status = check.cancelledBeforeAssignment ? "Cancelled before runner assignment"
      : check.queueMinutes ? `Queued for ${check.queueMinutes} min` : check.status;
    return h("li", null, pill(status, check.queueMinutes ? "warn" : tones[check.status]),
      check.url ? external(name, check.url) : h("span", null, name));
  }));
}

function checksView(evidence: PullRequestEvidence): HTMLElement {
  if (evidence.state !== "found") return h("p", { class: "muted", role: "status" }, evidence.message);
  return h("div", { class: "change-checks" },
    h("p", null, external(evidence.title, evidence.url)),
    h("p", { class: "muted small" }, evidence.matches ? "Checks for this commit " : "Checks for a different commit ",
      h("code", null, evidence.commit.slice(0, 12))),
    evidence.issues.length ? h("ul", { class: "op-list", "aria-label": "Linked issues" },
      evidence.issues.map((issue) => h("li", null, external(issue.title, issue.url)))) : null,
    h("h3", null, "Checks"),
    evidence.checks.length ? checkList(evidence.checks) : h("p", { class: "muted" }, "GitHub has no check results for this pull request yet."));
}

function workflowRunsView(runs: NonNullable<ChangeSummary["manualRuns"]>, title: "Manual" | "Scheduled" | "Branch push"): HTMLElement {
  return h("div", null, h("h3", null, `${title} workflow runs`),
    h("p", { class: "muted small" }, "Runs on the worktree commit ", h("code", null, runs.commit.slice(0, 12))),
    runs.checks?.length ? checkList(runs.checks) : h("p", { class: "muted" },
      runs.checks === null ? `${title} workflow runs could not be loaded.` : `No ${title.toLowerCase()} workflow runs for this commit.`));
}

function localView(change: ChangeSummary, repo: string, title: string): HTMLElement {
  const dirty = change.dirty === null ? "Worktree status unavailable" : change.dirty ? "Uncommitted changes" : "Clean worktree";
  const handoff = [
    `Repository: ${title}`, `Branch: ${change.branch ?? "Detached HEAD"}`, `Commit: ${change.commit}`,
    `Worktree: ${dirty}`, ...(change.playbook ? [`Verification: ${change.playbook}`] : []),
  ].join("\n");
  const copyButton = h("button", { class: "secondary-button", type: "button", onclick: () => copy(handoff, copyButton) }, "Copy worktree details");
  const evidence = h("div", { class: "change-checks", "aria-live": "polite" });
  const load = h("button", { class: "secondary-button", type: "button", onclick: async () => {
    load.disabled = true;
    mount(evidence, h("p", { class: "muted" }, "Loading GitHub evidence…"));
    try {
      const result = await changeEvidence(repo, true);
      mount(evidence, result.pullRequest ? checksView(result.pullRequest) : null, result.manualRuns ? workflowRunsView(result.manualRuns, "Manual") : null,
        result.scheduledRuns ? workflowRunsView(result.scheduledRuns, "Scheduled") : null,
        result.pushRuns ? workflowRunsView(result.pushRuns, "Branch push") : null);
    } catch (error) {
      mount(evidence, h("p", { role: "alert" }, error instanceof Error ? error.message : String(error)));
    } finally {
      load.disabled = false;
    }
  } }, "Load GitHub checks");

  return h("div", { class: "view change-workbench" },
    h("header", { class: "view-head" }, h("div", null, h("h1", null, "Change"), h("p", { class: "muted" }, title))),
    h("section", { class: "panel" },
      h("header", { class: "panel-head" }, h("h2", null, "Worktree")),
      h("dl", { class: "change-facts" },
        h("dt", null, "Branch"), h("dd", null, change.branch ?? "Detached HEAD"),
        h("dt", null, "Commit"), h("dd", null, h("code", null, change.commit)),
        h("dt", null, "Status"), h("dd", null, dirty)),
      h("div", { class: "row wrap" }, copyButton, h("a", { class: "link-button", href: href("setup", { section: "worktrees" }) }, "Manage worktrees"))),
    h("section", { class: "panel" },
      h("header", { class: "panel-head" }, h("h2", null, "Pull request and checks")),
      !inHub() && change.actions ? h("div", null, load) : null,
      evidence,
      h("div", { class: "row wrap" }, change.actions ? external("GitHub Actions", change.actions) : null,
        change.playbook ? external("Repository verification guide", change.playbook) : null,
        h("a", { class: "link-button", href: href("home") }, "Specification checks"))));
}

export async function changeView(): Promise<HTMLElement> {
  const repo = store.repo;
  return localView(await changeEvidence(repo), repo, currentRepo()?.name ?? "This repository");
}
