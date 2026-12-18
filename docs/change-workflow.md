# Change workflow

Use Atlas **Change** with one Git worktree per active change. Keep acceptance
criteria in the issue or PR and record the exact commit that was verified.

```sh
agentctl change --repo ../my-app
agentctl change --repo ../my-app --github --json
```

The worktree view reads local Git metadata. **Load GitHub checks** uses the
signed-in GitHub CLI on request. It shows the PR's head, linked closing issues,
and check results. The same lookup also lists manually dispatched, scheduled, and branch-push
workflow runs for the exact worktree commit. Results for a different PR commit are identified, and a dirty
worktree shows uncommitted changes separately. A repo can add a committed
`<repo>/docs/change-evidence.md` for its own commands, preview and release process.

## Verification by change

| Change | Evidence |
| --- | --- |
| Ordinary behavior or UI | A short acceptance example, the relevant repo tests, and a preview or screenshot when it helps review. |
| API, data migration, or release packaging | Boundary tests and a representative integration or clean-install run. Attach the commit, artifact identity, and rollback plan. |
| Retries, concurrent operations, or durable transitions | A state model when it helps exercise interleavings. Replay a failing sequence against the implementation and keep a regression test. |

Atlas **Home** still shows the repository's formal verification and sign-off
status. Model simulation, test citations, trace format, and executed
implementation tests provide different evidence. Keep optional or skipped
checks visible with their reasons. Your repository owns CI triggers and release
approvals.
