---
name: arena
description: >-
  Load when two or more designs are plausible and the choice matters, or when asked to "try a
  few approaches"; runs candidates in separate git worktrees and scores them with the same checks.
---

# Arena

Build two to four candidates in isolation, judge them by the same evidence, keep the best parts.

## Setup

1. Write the task and the scoring once, before any candidate starts:
   - must pass: `agentctl spec check --repo .` (no stage fails), the repository's tests, types;
   - then compare: diff size, new dependencies (fewer wins), rules covered, readability.
2. One worktree per candidate, from the same base commit:

   ```sh
   git worktree add ../<repo>-arena-a -b arena/<task>-a
   git worktree add ../<repo>-arena-b -b arena/<task>-b
   ```

   Record each in the task notes: owner (which agent), approach, base commit (see `worktrees`).
3. Give every candidate the same brief. Do not let one see another's code.

## Judge

| Candidate | Check | Tests | Diff (+/-) | New deps | Notes |
|---|---|---|---|---|---|

Disqualify any candidate that fails a stage, skips a stage the others ran, adds a runtime
dependency without a reason, or weakens a rule to pass.

## Graft

Start from the winner. Bring over a specific part of another candidate only when it is
self-contained and its tests come with it. Rerun the full check after each graft.

## Clean up

Remove losing worktrees and branches only after the person agrees; list them first:
`git worktree list`. Never force-delete a branch with unpushed work.
