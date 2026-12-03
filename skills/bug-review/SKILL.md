---
name: bug-review
description: >-
  Load after `agentctl spec check` passes, as the first pass of the hardening loop (bug-review,
  make-it-secure, make-it-faster, make-it-better, make-it-complete), or when asked to review a diff for bugs.
---

# Bug review

Find real defects in the change, prove each one, then fix it. Style is not a bug.

## Read for

- Guards: an event the spec forbids that the shell still accepts; a guard checked after a write.
- Boundaries: unchecked input reaching `step`; `parseState`/`parseEvent` skipped on a path.
- State: a second copy of state outside the core; stale reads after an await; lost updates.
- Errors: a caught error that hides a failure; a partial write left behind; retries that repeat a
  non-idempotent effect.
- Edges: empty, one, many, the limit, the limit plus one, unicode, very long input, clock skew.
- Tests: a test that passes without the fix; a test that only touches `gen/`.

## Prove before fixing

For each suspected bug, one of:
- a failing test that cites the rule it breaks, or
- a counterexample from the model (`agentctl spec check --repo .`), written up as a new rule:
  "Discovered by simulation: ...".

No proof, no bug: report it as a question instead.

## Report

```
Bug: <one line>
Evidence: <test name or counterexample>
Rule: spec/<file>, "<rule>" (or: missing rule)
Fix: <what changed>
```

Then rerun the full check. Move on to `make-it-secure` only when it is green again.
