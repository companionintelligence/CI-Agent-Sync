---
name: architect
description: >-
  Load before a change that touches more than one layer (spec, generated core, shell, UI,
  data) or more than one repository, and before any change you cannot describe in one sentence.
---

# Architect

Plan the change in the order the checks will judge it, then write it in that order.

## Plan, in this order

1. **Stories.** Who wants what, in `spec/**/*.md` (`## Story:` with an "As a ..." line). A change
   with no story is a refactor: say so and keep behaviour identical.
2. **Rules.** One sentence each (`### ...`), with the Quint under it. Name the role by prefix:
   `can*` guard, `always*` invariant, `step*` per-step rule, `sometimes*` witness, `leadsTo*`
   liveness, `law*` law. A rule you cannot write in Quint is a test, not a rule.
3. **Model check.** `agentctl spec check --repo .` must pass `model`, `always` and `sometimes`
   before any code changes. A counterexample here is cheaper than one in production.
4. **Core and shell.** Pure transitions in the core; HTTP, storage, auth and I/O in the shell
   (see `shell`). Decode untrusted input before `step`.
5. **UI.** One state per spec mode, each reachable (see `design`, `storybook-contract`).
6. **Evidence.** Which test cites which rule, which stage proves it, what a reviewer signs off.

## Write the plan down

Post it before coding, in this shape:

```
Change: <one sentence>
Stories: <new or changed>
Rules: <heading> -> <role> -> <test that cites it>
Layers: spec / core / shell / UI / data / docs  (mark each touched)
Risks: <what could break; which stage would catch it>
Out of scope: <what this change will not do>
```

## Rules

- Prefer the smallest change that makes the rule true. Delete before you add.
- Keep one owner per state: the core. The UI and the shell never keep a second copy.
- Cross-repository changes go one repository at a time, each with its own green check.
- If two designs are close, run `arena` instead of guessing.
