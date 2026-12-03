// Worktrees: every git worktree of the picked repository, with the agent that made it and
// why, from `agentctl worktrees`. Read-only: the view copies commands and runs nothing. The
// server names a worktree by its folder, or by its path from the repository, never by an
// absolute path.

import { commandBlock, commandLine, emptyState, h, pill, type Child, type Tone } from "../dom.ts";
import { api, type Repo, type WorktreeRow, type WorktreeState, type WorktreesPayload } from "../api.ts";
import { currentRepo, store } from "../store.ts";

const STATES: Record<WorktreeState, { label: string; tone: Tone; hint: string }> = {
  main: { label: "main checkout", tone: "muted", hint: "The repository itself; it needs no record." },
  registered: { label: "registered", tone: "ok", hint: "" },
  unregistered: { label: "unregistered", tone: "warn", hint: "Nobody recorded who made it or why." },
  missing: { label: "missing", tone: "error", hint: "Its folder is gone." },
  orphaned: { label: "not a worktree", tone: "warn", hint: "Git no longer lists this folder as a worktree." },
};

/** POSIX single quotes when a word needs them. */
function shellWord(text: string): string {
  if (/^[A-Za-z0-9._/~@+-]*$/u.test(text)) return text;
  return `'${text.replaceAll("'", "'\\''")}'`;
}

/** `~/x y` stays expandable: the tilde outside the quotes. */
function shellPath(display: string): string {
  if (display.startsWith("~/") && !/^[A-Za-z0-9._/~@+-]*$/u.test(display)) return `~/${shellWord(display.slice(2))}`;
  return shellWord(display);
}

function age(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (!iso || !Number.isFinite(ms)) return "—";
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "<1 min";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`;
}

/**
 * The command that puts a row right, or undefined when it needs none. Every command runs in
 * the CI Agent Sync folder, so one that acts on another repository names it.
 */
function fix(row: WorktreeRow, repo: Repo | undefined, repoFlag: string): string | undefined {
  if (row.state === "unregistered") {
    const path = row.where ?? `<path to ${row.name}>`;
    return `./bin/agentctl worktrees record ${shellWord(path)}${repoFlag} --agent <who> --why "<what it is for>"`;
  }
  if (row.state === "missing") {
    // git may still list the folder, the registry may still hold it, or both; the row does not
    // say which. Each half drops only what it still has, so one command clears the row.
    const git = repo && !repo.self ? `git -C ${shellPath(repo.display)} worktree prune` : "git worktree prune";
    return `${git} && ./bin/agentctl worktrees prune${repoFlag}`;
  }
  if (row.state === "orphaned") return `./bin/agentctl worktrees forget ${shellWord(row.where ?? `<path to ${row.name}>`)}${repoFlag}`;
  return undefined;
}

const COLUMNS = ["Worktree", "State", "Branch", "Agent", "Why", "Age"];

/**
 * One worktree: its row, and under it a full-width row with the command that fixes it. The
 * command has a row of its own so that it never widens a column: the table fits the desktop
 * window with every column in view.
 */
function rowView(row: WorktreeRow, repo: Repo | undefined, repoFlag: string): HTMLElement[] {
  const state = STATES[row.state];
  const command = fix(row, repo, repoFlag);
  const classes = [row.current ? "current" : "", command ? "has-fix" : ""].filter(Boolean).join(" ");
  const base = row.base ? `from ${row.base}${row.base_commit && !row.base_commit.startsWith(row.base) ? ` · ${row.base_commit}` : ""}` : "";
  const main = h(
    "tr",
    { class: classes },
    h("td", { class: "worktree-name" }, h("strong", null, row.name), row.current ? pill("picked", "info") : null, h("small", { class: "mono" }, row.where ?? "outside the repository's folder")),
    h("td", { class: "worktree-state" }, pill(state.label, state.tone), state.hint ? h("small", null, state.hint) : null),
    h("td", null, h("code", null, row.branch || "—"), row.head ? h("small", { class: "mono" }, row.head) : null, base ? h("small", { class: "mono", title: "The ref the branch was made from, and its commit then" }, base) : null),
    h("td", null, row.agent || h("span", { class: "muted" }, "—")),
    h("td", { class: "worktree-why" }, row.why ? h("p", null, row.why) : h("span", { class: "muted" }, "—")),
    h("td", { class: "mono small", title: row.created_at ? new Date(row.created_at).toLocaleString() : undefined }, row.created_at ? age(row.created_at) : "—"),
  );
  if (!command) return [main];
  return [main, h("tr", { class: ["worktree-fix", row.current ? "current" : ""].filter(Boolean).join(" ") }, h("td", { colspan: String(COLUMNS.length) }, commandLine(command)))];
}

export async function worktreesView(): Promise<Child> {
  const repo = currentRepo();
  const name = repo?.name ?? "this repository";
  const head = h(
    "header",
    { class: "view-head" },
    h("div", null, h("span", { class: "kicker" }, "Operate"), h("h1", null, "Worktrees"), h("p", { class: "lede" }, "Every worktree of ", h("strong", null, name), ", with the agent that made it and why. Agents record their worktrees with ", h("code", null, "agentctl worktrees add"), "; this view only reads.")),
  );
  let payload: WorktreesPayload;
  try {
    payload = await api.worktrees(store.repo);
  } catch (error) {
    return h("div", { class: "view" }, head, emptyState("The worktrees could not be listed", error instanceof Error ? error.message : String(error)));
  }
  const repoFlag = repo && !repo.self ? ` --repo ${shellPath(repo.display)}` : "";
  const folder = repo?.self ? "CI-Agent-Sync" : repo?.name ?? "repo";
  const add = `./bin/agentctl worktrees add ../${folder}-<task>${repoFlag} --branch <owner>/<task> --agent claude-code --why "<what it is for, in one line>"`;
  const summary = payload.summary;
  return h(
    "div",
    { class: "view" },
    head,
    h(
      "div",
      { class: "signal-row" },
      pill(`${summary.registered} registered`, summary.registered ? "ok" : "muted"),
      pill(`${summary.unregistered} unregistered`, summary.unregistered ? "warn" : "muted"),
      pill(`${summary.missing} missing`, summary.missing ? "error" : "muted"),
      summary.orphaned ? pill(`${summary.orphaned} not worktrees any more`, "warn") : null,
      payload.registry.present ? null : pill("No registry yet", "muted", "Nothing has been recorded for this repository"),
      payload.registry.problem ? pill("Registry unreadable", "error", payload.registry.problem) : null,
      payload.registry.ignored
        ? pill(`${payload.registry.ignored} unreadable ${payload.registry.ignored === 1 ? "entry" : "entries"} kept`, "warn", "Entries without an absolute path stay in the registry file as written; fix them there to list them")
        : null,
    ),
    payload.worktrees.length
      ? h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "table worktrees" },
          h("thead", null, h("tr", null, COLUMNS.map((label) => h("th", null, label)))),
          h("tbody", null, payload.worktrees.flatMap((row) => rowView(row, repo, repoFlag))),
        ),
      )
      : emptyState("No worktrees", "Git lists no worktree for this repository."),
    h(
      "section",
      { class: "panel" },
      h("header", { class: "panel-head" }, h("span", { class: "kicker" }, "New worktree"), h("h2", null, "One task, one worktree, one branch")),
      h("p", { class: "muted small" }, "Makes the worktree on a new branch with git worktree add, then records who made it and why. A relative path is taken from the repository's folder. Pass --base to branch from something other than HEAD."),
      commandBlock(add, "Make and record a worktree"),
    ),
    h(
      "div",
      { class: "quiet-note" },
      h("strong", null, "Where the record lives. "),
      "In the repository's git folder (",
      h("code", null, ".git/ci-agent-sync/worktrees.json"),
      "), shared by all of its worktrees and never committed. ",
      h("code", null, "forget"),
      " and ",
      h("code", null, "prune"),
      " change only that file; no worktree or branch is ever deleted.",
      commandLine(`./bin/agentctl worktrees list${repoFlag}`),
    ),
  );
}
