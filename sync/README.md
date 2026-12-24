# Repository config sync

This directory is the store's distribution contract, inspired by the useful
parts of [AI Harness](https://github.com/themoment-team/themoment-ai-harness-sync):

- a versioned manifest instead of implicit file copying;
- per-target enablement and group selection;
- include/exclude overrides for exceptions;
- explicit deletion records for renames and removals;
- plan-first, observable updates that skip dirty or detached repositories.

The implementation is intentionally local and provider-neutral. It does not
install a GitHub App, transmit credentials, or copy native agent state. A
future GitHub workflow can consume this same manifest and open PRs, but local
application remains safe and useful without remote credentials.

## Setup

```sh
cp sync/targets.yaml.example sync/targets.yaml
# edit machine-local paths and targets
./bin/agentctl sync
./bin/agentctl sync --apply
```

The default is a plan. `--apply` copies only manifest-listed files. Existing
dirty or detached Git checkouts are skipped. A target is refused when
`.agent-configs`, or any part of a path sync would read, write or delete there, is
a symbolic link, is a file where a folder belongs, or resolves outside the
checkout: the plan lists each refused path, and `--apply` writes nothing to that
target. Before it replaces or deletes a
file, applying copies it under `local/sync-backups/`, or under `--backup-dir`:
each run has its own folder, and each target one inside it, named after the
target and a hash of its path. Use `--no-backup` only for a deliberate
exception. A target may add
`.agent-configs/sync.yml` to disable sync, select groups, or override items.

The shared group includes the Marketplace harness contract. This distributes
the public expectations for `ci-hermes` and `ci-openclaw` without copying
their native data, image layers, Hub keys, or provider credentials.

## Target policy

```yaml
enabled: true
groups: [shared]
exclude:
  - shared/plugins-registry
include: []
overrides: {}
```

The target policy controls distribution only; it does not change the target's
native Claude, Codex, Hermes, OpenClaw, VS Code, or other client state.

## Versioning and deletion

Breaking changes should receive a new `version`, while the prior source is
archived before the manifest is updated. Renames and removals belong in the
manifest's `deletions` list. Deletion is never automatic: use `--prune` only
after reviewing the plan.

The [sync plan model](../docs/sync-plan-spec.md) checks the prune rules.
The plan and apply output summarize eligible targets, targets with changes,
skips, and failures. JSON includes the counts under `summary`. Exit code 3 means
the sync was incomplete because a target was dirty or detached, or because no
target was eligible. Eligible targets still get processed. Exit code 1 reports
a failed target. An explicit opt-out is reported as disabled.
