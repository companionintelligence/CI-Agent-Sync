---
name: worktrees
description: >-
  Load when several agents or people work in one repository at once, when starting a task that
  needs its own branch, or before any git operation that could discard work.
---

# Worktrees

One task, one worktree, one branch. Never share a working tree with another agent.

## Start

Make every worktree with `agentctl worktrees add`, which runs `git worktree add` on a new branch
and records who made it and why:

```sh
git fetch origin
agentctl worktrees add ../<repo>-<task> --branch <owner>/<task> --base origin/HEAD \
  --agent <agent> --why "<the task, in one line>"
```

`--agent` names you as the harness knows you (claude-code, codex, cursor, person). `--why` is one
line a teammate can act on. A worktree made another way (by hand, or by a harness that makes its
own) is recorded straight after with
`agentctl worktrees record <path> --agent <agent> --why "<the task>"`.

Before starting, `agentctl worktrees list` shows every worktree with its agent, reason and age,
and marks the ones nobody recorded. The record lives in the repository's git folder
(`.git/ci-agent-sync/worktrees.json`), shared by all its worktrees and never committed; the
console's Worktrees section, under Setup, reads the same file.

## While working

- Commit early on your own branch. Never commit on the default branch.
- The stash is shared by every worktree: use a WIP commit, not `git stash`.
- Generated files (`gen/`), caches (`.spec-cache/`) and `spec/lock.json` belong to tools and
  people; do not edit them by hand.

## Never without a person

`git reset --hard`, `git clean -f`, `git push --force`, deleting a branch with unpushed commits,
or removing a worktree with uncommitted changes. Show what would be lost and ask.

## Finish

After the branch is merged: `agentctl worktrees list`, then `git worktree remove ../<repo>-<task>`
only for a clean tree, then `git branch -d <owner>/<task>` (lowercase `-d` refuses unmerged
work), then `agentctl worktrees prune` to drop the entries whose folder is gone. `prune` and
`agentctl worktrees forget <path>` change only the record: they never delete a worktree, a folder
or a branch.
