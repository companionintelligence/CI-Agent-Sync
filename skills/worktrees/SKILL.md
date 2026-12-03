---
name: worktrees
description: >-
  Load when several agents or people work in one repository at once, when starting a task that
  needs its own branch, or before any git operation that could discard work.
---

# Worktrees

One task, one worktree, one branch. Never share a working tree with another agent.

## Start

```sh
git fetch origin
git worktree add ../<repo>-<task> -b <owner>/<task> origin/HEAD
```

Record who made it and why, in the PR description or the task notes:
`worktree ../<repo>-<task> (branch <owner>/<task>) by <agent> for <task>`.

## While working

- Commit early on your own branch. Never commit on the default branch.
- The stash is shared by every worktree: use a WIP commit, not `git stash`.
- Generated files (`gen/`), caches (`.spec-cache/`) and `spec/lock.json` belong to tools and
  people; do not edit them by hand.

## Never without a person

`git reset --hard`, `git clean -f`, `git push --force`, deleting a branch with unpushed commits,
or removing a worktree with uncommitted changes. Show what would be lost and ask.

## Finish

After the branch is merged: `git worktree list`, then `git worktree remove ../<repo>-<task>` only
for a clean tree, then `git branch -d <owner>/<task>` (lowercase `-d` refuses unmerged work).
