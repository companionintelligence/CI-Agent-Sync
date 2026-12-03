---
name: make-it-complete
description: >-
  Load as the last pass of the hardening loop, before asking for sign-off or opening a pull
  request; checks that every story, rule, state and claim is covered.
---

# Make it complete

A change is complete when nothing is left implied.

## Checklist

- [ ] Every story has at least one rule; every rule has Quint and a role.
- [ ] Every rule is cited by a test (`// spec/<area>/index.md, "<rule>"`), and that test fails
      without the code it covers.
- [ ] Every `sometimes*` witness is reached; no stage is skipped for a tool you could install.
- [ ] Every spec mode has a UI state; every error the shell returns has a message.
- [ ] Docs and PR text cite the spec or test behind each product fact (see `doc-claim-binding`).
- [ ] `agentctl spec check --repo .` has no failing stage, and `--frozen` passes once signed off.
- [ ] The review findings are listed for the person: `agentctl spec review --repo .`.

## Hand-off

Write the PR verification block: what was checked, by which stage, at which seed, and what was
skipped and why. Ask the person to sign off (`agentctl spec accept --repo . --apply`). Never sign
off for them, and never lower a proved obligation to simulated without their say.
