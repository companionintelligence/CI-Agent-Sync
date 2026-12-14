# First-party skills

Agent skills for spec-first work: specify a rule, check it with a pinned toolchain, tie the code to
it, and cite it in docs. Each folder holds one `SKILL.md` with `name` and `description` frontmatter,
in the open Agent Skills format that Claude Code, Codex, OpenCode, Copilot and the other harnesses
read. They are registered in [integrations/skills.yaml](../integrations/skills.yaml) under
`first_party_skills`.

| Skill | Load it when | Tool and pin |
|---|---|---|
| [spec-first](spec-first/SKILL.md) | Changing covered behaviour; adding any spec; writing a PR that says something is checked | The registry (`.agent-configs/specs.toml`) and `agentctl spec` |
| [quint-spec](quint-spec/SKILL.md) | Protocols, lifecycles, retries, leases, races | Quint 0.34.0 with Apalache 0.62.4 |
| [lemmascript-proof](lemmascript-proof/SKILL.md) | Proving a small pure TypeScript decision function in place | LemmaScript 0.6.14 with Dafny 4.11.0 |
| [dafny-reference-model](dafny-reference-model/SKILL.md) | A proved reference model or a test-only oracle; auditing `.dfy` files | Dafny 4.11.0 release zip, sha256-checked |
| [effect-schema-contract](effect-schema-contract/SKILL.md) | Data contracts at boundaries, JSON Schema export, property tests | effect 4.1.6 |
| [storybook-contract](storybook-contract/SKILL.md) | Component states, play functions, accessibility | Storybook 10.6.9 with the Vitest addon |
| [bombadil-property](bombadil-property/SKILL.md) | What a web UI may and must do over time | Bombadil 0.8.0 |
| [doc-claim-binding](doc-claim-binding/SKILL.md) | Writing docs or PR text that states a product fact | Spec ids, claim ids and tests |
| [sync](sync/SKILL.md) | Iterating on literate `spec/**/*.md`, 10-stage `check`, `<repo>/spec/lock.json` | Literate specs, `x.json`, `agentctl spec` |
| [shell](shell/SKILL.md) | Wiring `gen/` state machines into `src/` HTTP/storage/I/O | `mode: "typescript"` / `vibelang` sandbox |
| [spec-studio](spec-studio/SKILL.md) | Reviewing stories, state graphs and pending changes, and signing them off | `agentctl spec studio` |
| [architect](architect/SKILL.md) | Planning a change across spec, core, shell, UI and data | `agentctl spec check` |
| [arena](arena/SKILL.md) | Comparing several candidate implementations by the same checks | `agentctl worktrees`, `agentctl spec check` |
| [why](why/SKILL.md) | Tracing a behaviour to the rule, story, test and commit behind it | Spec citations, `<repo>/spec/lock.json` |
| [bug-review](bug-review/SKILL.md) | Hardening pass 1: real defects, each proved by a test or counterexample | Tests, `agentctl spec check` |
| [make-it-secure](make-it-secure/SKILL.md) | Hardening pass 2: senders, boundaries, egress, loopback guards | Tests that fail closed |
| [make-it-faster](make-it-faster/SKILL.md) | Hardening pass 3: measure, change one thing, measure again | Profilers, the same checks |
| [make-it-better](make-it-better/SKILL.md) | Hardening pass 4: names, structure, messages and UI states | No behaviour change |
| [make-it-complete](make-it-complete/SKILL.md) | Hardening pass 5: every story, rule, state and claim covered | `agentctl spec check --frozen` |
| [design](design/SKILL.md) | Interfaces on the CI-Common tokens, AA contrast, no literal colours | CI-Common tokens |
| [prototype](prototype/SKILL.md) | Agreeing a flow in throwaway single-file HTML before the spec | `prototype/` |
| [worktrees](worktrees/SKILL.md) | Working beside other agents: one worktree per task, recorded with who made it and why, no destructive git | `agentctl worktrees`, `git worktree` |
| [privacy-review](privacy-review/SKILL.md) | Checking data, network, telemetry and secrets against the privacy-first defaults | The privacy defaults table |
| [pico-cli](pico-cli/SKILL.md) | Setting up, checking or repairing PICO CLI, or configuring a PICO Spatial or Unity project | `@picoxr/pico-cli` from npm, unpinned; the installed `--help` is the authority |

Start with `spec-first`; it routes to the others by the kind of rule. After a green check, the
hardening loop runs `bug-review`, `make-it-secure`, `make-it-faster`, `make-it-better` and
`make-it-complete` in that order; `agentctl spec check` names it on its `next:` line.

To give every harness in a project the same reviewed copy, link the skills instead of copying
them: `agentctl skills link --repo DIR` shows the plan and `--apply` writes symlinks into
`.claude/skills` and `.agents/skills`, a `CLAUDE.md` that imports `AGENTS.md` (unless `CLAUDE.md`
already carries the spec workflow block, which Claude would then read twice), and a managed
`.gitignore` block (`--guardrails` adds a Claude Code settings file when none exists), then names
the files to commit. It records
what it wrote in `DIR/.agent-configs/managed.json` (commit it), so that later
`agentctl skills upgrade --repo DIR --apply` replaces only what still matches that record and
keeps your local edits. Where each link points belongs to one machine, so that goes in
`DIR/.agent-configs/managed.local.json`, which the `.gitignore` block keeps out of Git. An upgrade
from another checkout of this store repoints the links it made; a link you changed, or one whose
skill the store no longer has, is reported and left alone, and stays listed in `.gitignore`.
An agent or skill name the store does not know stops the command before anything is written.

## Install

Installs stay explicit and audit-first, like the default skills. Read the `SKILL.md` you install.
Pin the source to the CI-Agent-Sync commit you reviewed, or install from a reviewed checkout. Pin
the skills CLI as well. Version 1.9.0 reads a full 40-character commit (or a version-like tag) after
`@` as a ref, and any other text after `@`, a short commit included, as a skill name.

```sh
COMMIT=0000000000000000000000000000000000000000   # replace with the full SHA you reviewed
DISABLE_TELEMETRY=1 npx skills@1.9.0 add "companionintelligence/CI-Agent-Sync@$COMMIT" --skill spec-first --global --agent claude-code
DISABLE_TELEMETRY=1 npx skills@1.9.0 add "companionintelligence/CI-Agent-Sync@$COMMIT" --skill '*' --global --agent codex
DISABLE_TELEMETRY=1 npx skills@1.9.0 add . --skill quint-spec --global --agent claude-code   # from the checkout root
```

Skills CLI 1.9.0 needs Node 22.20 or newer; `DISABLE_TELEMETRY=1` turns off its usage reporting.
`npx skills@1.9.0 add . --list` lists the skills without installing anything. For harnesses the
skills CLI does not cover, copy `skills/<id>/SKILL.md` into that harness's skills folder; the
per-harness commands are in `integrations/skills.yaml`.

## Rules for these files

- Every command, flag and API in a skill was run against the pinned version or taken from the tool's
  own documentation. When a pin moves, rerun the examples and update the skill in the same change.
- Keep each `SKILL.md` under 250 lines. Put the version in the text wherever behaviour depends on it.
- Examples are synthetic and generic. Never put a model, proof, test or counterexample that describes
  an unfixed security defect into this public repository.
- Upstream skills are referenced at pinned commits, not copied (see `upstream_skill_references` in
  `integrations/skills.yaml`). LemmaScript's and the storybookjs skills repositories carry no licence:
  link to them only.
