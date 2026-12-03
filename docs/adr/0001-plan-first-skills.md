# ADR-0001: Default skills are pinned, hashed and plan-first

Status: accepted

## Context
Every harness should carry a small baseline of skills, but skill text is
instruction to an agent, and native skill folders are user state that this
repository must not overwrite.

## Decision
- `integrations/skills.yaml` declares `default_skills` with a full commit SHA
  and, where the store may copy it, a sha256 of the reviewed `SKILL.md`.
- `agentctl validate` fails when a harness has no install path or exemption.
- `agentctl skills plan` is read-only. `agentctl skills apply` is a dry run
  unless `--confirm` is given; it writes only declared targets inside the home
  folder, never overwrites a file, and refuses bytes whose hash differs.
- Harnesses without a safe direct target keep a documented manual step.

## Consequences
Moving a pin is a reviewed change to both the commit and the hash. Skill packs
and skills that need installers or scripts are out of scope for `apply`.
