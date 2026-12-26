export type ChangeCheck = {
  name: string;
  workflow: string | null;
  status: "Passed" | "Failed" | "Running" | "Queued" | "Skipped" | "Neutral" | "Cancelled" | "Unknown";
  url: string | null;
  queueMinutes?: number;
  cancelledBeforeAssignment?: true;
};

export type PullRequestEvidence =
  | { state: "unavailable" | "missing" | "disabled"; message: string }
  | { state: "found"; url: string; title: string; commit: string; matches: boolean; issues: { title: string; url: string }[]; checks: ChangeCheck[] };

export type ChangeSummary = {
  branch: string | null;
  commit: string;
  dirty: boolean | null;
  actions: string | null;
  playbook: string | null;
  pullRequest: PullRequestEvidence | null;
  manualRuns: { commit: string; checks: ChangeCheck[] | null } | null;
  scheduledRuns?: { commit: string; checks: ChangeCheck[] | null } | null;
  pushRuns?: { commit: string; checks: ChangeCheck[] | null } | null;
};
