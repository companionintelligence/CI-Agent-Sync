# CI Agent Sync and DevX

DevX is an external, agent-first toolkit for building formally verified
full-stack apps: a person writes user stories, an agent writes rules, Quint
models and code, and a ten-stage check simulates and proves the result before a
person signs off. It ships a local web UI called Studio. This page compares its
features and pipelines with CI Agent Sync, records what CI Agent Sync adopted to
reach parity, and lists what it leaves out on purpose.

DevX is the only name this repository uses for that project.

## At a glance

| | CI Agent Sync | DevX |
| --- | --- | --- |
| What it is | A portable control plane for many agents across a workspace of repositories, plus a spec-first pipeline for privacy-first apps | An app factory around one fixed stack, from user stories to a deployed app |
| Scope | Every checkout under the workspace root (`CI_ROOT`, default `~/devel/ci`), any stack | One project created from its template |
| Specs | Literate `spec/**/*.md`: `## Story:`, `###` rules, `quint` blocks, roles from names | The same format |
| Check | `agentctl spec check`: model, always, sometimes, replay, types, proof, tests, traces, explore, review | The same ten stages |
| Formal tools | Quint 0.34 with Apalache and TLC, LemmaScript 0.6, Dafny 4.11, Bombadil 0.8, pinned in `integrations/verification/toolchains.yaml` | Quint 0.33, Dafny 4.11, LemmaScript 0.6.9, Bombadil |
| Runtime | Node 22.6+ with type stripping, npm | Node 26+, pnpm 10, Turborepo |
| UI | The console at `/` of `agent-atlas`, in a browser or the Tauri desktop app | Studio, a React app on port 4321 |
| Agents | Thirteen harnesses, provider routes, a reviewed MCP registry and capability bundles; credential values stay in 1Password | Claude Code and Codex, run headless by Studio; skills linked into about ten agent folders |
| Deploy | Not part of the store; the blueprint is local-first and needs no cloud | Cloudflare Workers through Alchemy |
| License | PolyForm Noncommercial 1.0.0 | MIT |

## Pipelines side by side

Both tools take the same path through a change; the names differ.

| Step | CI Agent Sync | DevX |
| --- | --- | --- |
| Idea | `agentctl spec new --repo . --name <area>` writes a starter story and rule | `new` writes a starter spec |
| Spec | Stories and one-sentence rules with Quint under each, checked by `spec stories` | The same |
| Verify | `spec check`: Quint simulation for invariants and witnesses, seeded replay | The same |
| Generate | `spec gen`: TypeScript core, Effect adapter, React hook, trace replay | `gen`: core, Effect service, React hooks, proof obligations |
| Build | The application shell over the generated core; types, proof, cited tests, traces, exploration | The same, with VibeLang for I/O |
| Review | `spec review` lists every story, rule and contract whose fingerprint changed | Review in Studio or the CLI |
| Accept | `spec accept --apply` records `spec/lock.json`; the console's Sign off reruns the check first and refuses while a stage fails | `accept` |
| Harden | bug-review, make-it-secure, make-it-faster, make-it-better, make-it-complete | The same loop |
| Ship | `local/evidence/` bundle, then the repository's own release path | Alchemy deploy with a per-PR stage |

Both checks end with a `next:` line that names the one thing to do first, and
both keep sign-off a person's step: an agent is told to stop and ask.

## Parity matrix

Status: **parity** means CI Agent Sync covers the feature; **partial** means it
covers part of it; **gap** means it is missing and listed under follow-ups;
**different** means CI Agent Sync does it another way on purpose.

### Command line

| Feature | CI Agent Sync | Status |
| --- | --- | --- |
| Literate specs with name-based rule roles | `spec/**/*.md`, [spec-format.md](spec-format.md) | parity |
| Ten-stage check | `spec check` | parity |
| CI mode that fails on unaccepted changes | `spec check --frozen` | parity |
| `next:` line after every check | `spec check` prints it when the repository has literate specs, `--json` carries it as `next`, and the console shows it after every run | parity |
| Review ledger and sign-off | `spec review`, `spec accept`, `spec/lock.json` | parity |
| Tests must cite a rule | the tests stage | parity |
| Starter spec | `spec new` | parity |
| Project scaffold | `agentctl new <blueprint> <dir>` with one blueprint, `local-first-app` | partial: one blueprint |
| Link skills into each agent's folder | `skills link`: Claude Code, Codex, Gemini, OpenCode, Cursor; `CLAUDE.md` imports `AGENTS.md`; a managed `.gitignore` block | parity, with fewer agent folders |
| Claude Code guardrails | `skills link --guardrails`: deny edits to `gen/**`, `spec/lock.json` and `.spec-cache/**`, ask before `spec accept`; written only when `.claude/settings.json` is absent | parity |
| Toolchain doctor | `doctor`, `spec toolchains` | parity |
| Upgrade managed files by hash | `skills apply --confirm` installs a pinned default skill only when its sha256 matches and never overwrites a file; nothing upgrades one yet | partial |
| Watch mode | none | gap |
| Content cache with an explanation of each recompute | the tools' own caches | gap |
| Property tests generated from contracts | none | gap |
| Design tokens with a contrast gate | CI-Common tokens are vendored; no contrast gate | gap |
| Docs link test | none | gap |
| CI workflow running the frozen check | `--frozen` exists; no workflow template | partial |
| Worktree registry | the `worktrees` skill; no registry file | partial |
| Remote build boxes | `fleet smoke` over Tailscale, read-only | different |
| SessionStart hooks per agent | `render` and `sync` write each harness's own config | different |

### Skills

| Feature | CI Agent Sync | Status |
| --- | --- | --- |
| Agent loop and shell skills | `sync`, `shell`, `spec-first`, `quint-spec` and the rest of `skills/` | parity |
| Hardening loop | `bug-review`, `make-it-secure`, `make-it-faster`, `make-it-better`, `make-it-complete` | parity |
| Design and process skills | `architect`, `arena`, `why`, `design`, `prototype`, `worktrees` | parity |
| Privacy review | `privacy-review` | CI Agent Sync only |
| One-page principle skills | not ported; the guidance lives in the longer skills | different |

### UI: the console and Studio

| Feature | CI Agent Sync console | Status |
| --- | --- | --- |
| Local server on loopback with request checks | Host, Origin and `Sec-Fetch-Site` checks, a per-launch token and `confirm: true` on every write | parity, stricter on writes |
| Desktop app | Tauri v2 shell in `desktop/` | CI Agent Sync only |
| Pipeline pill with a dot per stage and a headline | top bar | parity |
| Lens tabs | Stories, States, Split, Source, Review | parity |
| Rule-role glyphs, with ∅ for a rule without Quint | Stories lens | parity |
| Prose and Quint toggle | "Show Quint" | parity |
| State graph | initial state, modes, guarded events as loops, goals; click a mark to open its rule | partial: no routed edges, overlays or composers |
| Simulator dock | none | gap |
| Inline editors | one editor for the whole Markdown file, saved after a confirmation | partial |
| Review and sign-off | findings list; Sign off reruns all ten stages and refuses while one fails | partial: no diffs |
| Activity drawer | session jobs, the last `next:` step, Copy sync prompt, copy-only Claude Code and Codex commands | different: the console never launches an agent |
| Command palette and toasts | ⌘K / Ctrl K jumps to a view or copies a command | parity |
| Layout lens (component catalog) | none | gap |
| Prototypes lens with click-to-comment notes | the `prototype` skill only | gap |
| Live updates pushed from the server | views refresh after each action | gap |
| Project switcher | a workspace picker over every checkout | parity, across repositories |
| Harnesses, MCP servers, providers and workflow packs | Harnesses & MCP, Workflows, Operate | CI Agent Sync only |

## Differences on purpose

- **The console does not run agents.** It builds the prompt and the
  least-privilege command, and a person runs it in a terminal they can watch.
  Agents act with the person's credentials and approvals, so starting one stays
  a deliberate step.
- **Every write is confirmed.** The console's writes are fixed actions that need
  the page token and an explicit confirmation, and sign-off reruns the whole
  check first.
- **Any stack.** The pipeline runs against whatever repository is picked, and
  the blueprint uses plain Node and HTML with no cloud account.
- **Private by default.** The console listens on 127.0.0.1 only, sends no
  telemetry, and shows credential references, never values.
- **No hosted install page.** The repositories are private, so the agent prompt
  is copied from the Blueprints view instead of fetched from a public site.

## Added for parity

| Area | What was added |
| --- | --- |
| CLI | `spec check --frozen`, the `next:` line, `skills link`, `new` / `create` with `new list` |
| Skills | `architect`, `arena`, `why`, `bug-review`, `make-it-secure`, `make-it-faster`, `make-it-better`, `make-it-complete`, `design`, `prototype`, `worktrees`, `privacy-review` |
| Blueprint | `blueprints/local-first-app`: a literate spec with a Quint model, a pure core, a loopback-only server with a CSP, and tests that cite each rule |
| Console | `web/console/`, served at `/` by `agent-atlas`; the setup wizard moved to `/setup` |
| Desktop | `desktop/`: a Tauri v2 window around the same console |

## Follow-ups

1. A simulator dock on the States lens: the current state, invariant status and
   the enabled events as buttons.
2. A Prototypes lens with click-to-comment notes saved as JSON for an agent to
   apply.
3. Live updates over server-sent events, so a check started in a terminal shows
   up in the console.
4. A worktree registry that records which agent created each worktree and why.
5. Hash-manifest upgrades for linked skills and managed blocks, so local edits
   are never overwritten.
6. A WCAG AA contrast gate for CI-Common token changes.
7. A docs test that every path, script and link in `docs/` exists.
8. A CI workflow template that runs `spec check --frozen`.
9. More blueprints, such as an API service and a mobile companion.
10. Per-rule inline editors and review diffs.
