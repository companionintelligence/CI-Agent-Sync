---
name: sync
description: >-
  Load when iterating on literate specs in `spec/**/*.md`, running the 10-stage `check`
  loop (`model`, `always`, `sometimes`, `replay`, `types`, `proof`, `tests`, `traces`,
  `explore`, `review`), reconciling `spec/lock.json` diffs, or updating `x.json` monorepo
  owners and `spec.exclude`.
---

# Sync loop (`spec/**/*.md` -> `gen/` -> `check` -> `accept`)

Iterate on requirements, model, generated core, shell, UI, and tests until only human sign-off (`accept`) remains.

## The loop

1. **Edit or add a spec** under `spec/**/*.md` (or scaffold one with `agentctl spec new --name <area> --apply`).
   - Use `## Story: <name>` and `### <rule>` headings with fenced ```` ```quint ```` blocks.
   - Define `pure val initial`, pure transitions (`pure def <event>(s: State, ...): State`),
     optional `can<Event>` guards, `always*` / `step*` / `sometimes*` / `leadsTo*` / `law*`
     rules, and `eval_witness_*` / `eval_refuse_*` guides where needed.
2. **Validate stories and run checks**:
   ```sh
   agentctl spec stories --repo .
   agentctl spec check --repo .
   ```
   Stages reported: `model`, `always`, `sometimes`, `replay`, `types`, `proof`, `tests`,
   `traces`, `explore`, `review`. A skipped stage did not run: `replay`, `types`, `proof` and
   `explore` always report skipped, and `step*`, `leadsTo*`, `law*` and `refines*` rules are
   listed as not run, so run the repository's own type check, proofs and tests for those.
3. **Cite specs in tests and keep drivers pure**:
   - Every test that checks spec behaviour cites the spec file and rule heading in a comment,
     e.g. `// spec/billing/index.md, "Stripe webhook is the only entitlement writer"`.
   - `test/drivers/*.ts` imports `gen/` as types only (`import type ... from "../gen/..."`).
   - Non-TypeScript services implement a `driver:<name>` stdin/stdout JSONL script or record
     `test/traces/<name>.jsonl`.
4. **Review and accept** (`spec/lock.json`):
   ```sh
   agentctl spec review --repo .
   agentctl spec accept --repo . --apply
   ```

## Review statuses in `spec/lock.json`

| Status | Meaning | Agent action |
|---|---|---|
| `new` | New spec, story, rule, or `//@` contract | Verify tests cite it and checks pass |
| `prose changed` | Story or rule prose changed | Confirm Quint + tests still match prose |
| `model changed` | Rule's own Quint changed | Re-run simulation, proofs, and trace replay |
| `model changed through <Sym>` | Transitive dependency changed | Re-verify rule still holds and matches tests |
| `declassifies a secret` | `declassify*` function added/changed | Flag explicitly for owner review |
| `removed` | Spec, rule, or contract removed | Confirm intentional removal before accept |
| `obsolete exception` | Unproved entry now proves or vanished | `accept` clears it automatically |
