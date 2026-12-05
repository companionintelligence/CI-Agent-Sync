# Recommendations: skills, MCP, and verifiable iteration

Written 5 Dec 2026 (Pacific time) from `main` at `0690311` plus this branch.

The commands below are in this branch: `agentctl skills status`, `agentctl mcp status`, and `agentctl mcp apply`. Cursor is a default project link. A required Quint entry names `max_steps` and `seed`, and `spec check` runs typecheck, a seeded run, and verify when that entry has a `.qnt` file. `--fail-uncovered` and `fail_uncovered` name changed files no spec covers. `--save-counterexample` keeps a failing run, and the next check fails if that file is removed. `replay`, `proof`, and `explore` stay skipped until they actually run. Quint is compared from [quint.sh](https://quint.sh), the [product page](https://quint.sh/product), and the [getting started guide](https://quint.sh/docs/getting-started) as fetched the same morning. No live Mac was probed, and no spec check was executed.

## What you already have

Skills and MCP recipes are versioned. They are not yet one applied set across agents.

| Surface | Source of truth | What reaches an agent today |
| --- | --- | --- |
| First-party skills | `skills/<id>/SKILL.md`, indexed in `integrations/skills.yaml` | `agentctl skills link` symlinks them into a project's `.claude/skills` and `.agents/skills`. Cursor, Gemini, and OpenCode are listed and unverified. Hermes, OpenClaw, Pi, and VS Code are copy targets, not links |
| Upstream skills | Pinned commits in the same file | `skills apply --confirm` copies `SKILL.md`, or `npx skills@1.9.0` installs a reviewed SHA. A second copy can drift from the checkout |
| MCP | `integrations/mcp/registry.yaml` plus capability bundles | Sync copies the YAML into a target repo. `agentctl render` writes example MCP files under `local/rendered/`. Backup reads live Claude, Codex, VS Code, and other configs. Nothing reconciles the live configs to the registry |
| Behavior | `.agent-configs/specs.toml` per repo, plus literate `spec/**/*.md` | `agentctl spec check` names ten stages. `replay`, `proof`, and `explore` are skipped on purpose. `quint typecheck`, `quint run`, and `quint verify` run on the kit path (`spec verify`), pinned to Quint 0.34.0 |

The durable loop you want is already sketched in `skills/spec-first`: if a change touches `covers`, update the spec first, run its check, and say exactly what ran. The missing piece is that the check agents will loop on does not yet execute the Quint steps, and the skills and MCP servers those agents see are not one plan.

## Quint, the language, and Quint Studio

These are different products. This store already depends on the language. Studio is a local desktop app in free beta that drives that language through your existing agent.

| | Quint, the language | Quint Studio | CI Agent Sync |
| --- | --- | --- | --- |
| What it is | An executable specification language on the logic of TLA+. Open source. Specs are `.qnt` modules | A macOS and Linux desktop app. It splits a codebase into components, has your agent write a Quint spec per component, and keeps specs and reports on the machine | The operator store plus a spec registry, a Quint pin, and consoles |
| Check | `quint run` simulates and looks for invariant breaks. `quint verify` checks executions up to 10 steps and needs JDK 21. `quint run --mbt` emits a trace for tests | Model, check, reproduce. A violation is judged, then written as a test against the code. Coverage is how much of the model existing tests enforce | Kit: typecheck, seeded run, ITF replay, optional LemmaScript. Literate `spec check`: simulation for `always` and `sometimes`; replay, proof, and exploration skipped |
| How an agent sees it | Skills for the language and for modeling, installable in Claude Code, Cursor, Codex, and Gemini CLI | Local MCP, plus the agent you already pay for. The app can set a usage limit | `quint-spec` and `spec-first` in this repo, linked into a project. No Quint Studio MCP in the registry |
| What stays in Git | The `.qnt` file and the test that replays a trace | Specs and reports stay local, per the product page. The site does not say they are committed | Registry, specs, generated files, traces, and `spec/lock.json` |
| Install | npm, Homebrew, or Nix. Docs show a global `npm i` with no version | Account, then a shell installer fetched from `studio.quint.sh` | `@informalsystems/quint@0.34.0`, with checksums for the macOS evaluator and Apalache in `integrations/verification/toolchains.yaml` |
| Scale | One module. A whole system in one machine is the wrong shape, which Studio also says | Many components. Some modeled, some not. A change to a modeled component is rechecked | One registry entry per behavior, with `covers` globs. No view that says which components of a repo are still unmodeled |
| Proof limit | Simulation is not exhaustive. `verify` is bounded, 10 steps unless you raise it | The marketing page shows a run of up to 20 steps and a broken property. It does not claim a proof for every input | A Dafny or LemmaScript obligation is a different claim, and `spec check` does not run it |

Use the language as the check. Use Studio only as an optional local workbench on the Mac, after the pin is in place. Do not let a global `quint` or the Studio installer become the version the org's CI runs.

## CI Agent Sync

| Suggestion | Why | First step |
| --- | --- | --- |
| One skills plan for every harness on a machine | Link and apply are two writes. A project can symlink Claude and Codex while Hermes still has last month's copy | Add `agentctl skills status` that diffs the store against project links and the global copy targets, and changes nothing. `skills link --apply` remains the write |
| Verify Cursor, then link it by default | `project_links` already names `.cursor/skills` with `verified: false`, so the editor you are using is not in the default set | Confirm the directory Cursor reads, flip `verified` only after that, and add `cursor` to `default_agents` |
| Stop using a second installer for first-party skills | `npx skills@1.9.0 add …@{commit}` copies bytes. The checkout you edit is then not the file the agent reads | Prefer the symlink into this checkout for every harness that will follow one. Keep `npx skills` for upstream packs that are not in the checkout |
| Reconcile live MCP configs to the registry | Backup can see Claude, Codex, VS Code, OpenCode, and the others. Render writes examples. Neither fails when a live server is extra or a bundle server is missing | Add `agentctl mcp status` that reads those same paths, compares server names to the selected bundles, and prints missing and extra. Values stay redacted |
| Apply MCP from the registry, plan first | Recipes in Git do not change what an agent can call | `agentctl mcp apply --dry-run` writes the native files only for servers in the machine's bundles, with secrets as environment names. `--apply` after you read the diff |
| Make the verifiable check the one agents loop on | `spec check` reports ten stages and skips replay, proof, and exploration. An agent that stops at "no stage failed" has not replayed a trace or run `quint verify` | For a registry entry with `tool = "quint"`, the required check is `quint typecheck`, a seeded `quint run`, and `quint verify` with the bound recorded. Keep the skipped stages out of that command until they run |
| Turn a counterexample into a committed test | Studio's third step is the one this store describes and does not run on the literate path. The kit already stores ITF traces | When `always` fails, write the trace under `test/traces/<id>/` and a test that replays it through `gen/`. The next check fails if the trace is dropped |
| Show modeled and unmodeled from `covers` | Studio recommends a component. You already list what each spec constrains | A repo status row: paths in `covers` that this branch touches, and changed files no entry covers. A `planned` entry is the honest gap, which `spec-first` already asks for |
| Record the Quint bound next to the result | `verify` defaults to 10 steps. A green run at 10 is not a green run at 100 | Put `max_steps` and the seed on the registry entry and in the check output. Raising the bound is a reviewed change |
| Keep proofs on the small pure core | LemmaScript and Dafny are the right tool for one decision function. They are the wrong gate for a Hub lifecycle | Leave `proof: true` off until `lsc` or `dafny` actually runs. Do not flip `NEVER_RUN` without a fixture that fails when the prover is absent |

## This Mac

The documented machine is `profiles/machines/macos-laptop.yaml.example`: Apple silicon, `~/devel/ci`, 1Password, Claude, Codex, OpenClaw, Hermes, VS Code, oMLX on `127.0.0.1:8000`. These steps assume that profile. They were not run here.

| Suggestion | Why | First step |
| --- | --- | --- |
| One checkout is the skill source | Global copies and project copies diverge the day you edit a skill | From the CI Agent Sync checkout, link Claude and Codex into each active repo. After Cursor's path is verified, link that too. Do not also `npx skills add` the same ids |
| Pin Quint where the skill already points | A global `npm i -g` or Homebrew Quint will not match 0.34.0, and the first `run` downloads an evaluator with no checksum | Install the dev dependency at `@informalsystems/quint@0.34.0`. Set `QUINT_HOME` to `~/.cache/quint-0.34.0` and unpack the arm64 evaluator and Apalache only after the sha256 lines in `toolchains.yaml` match |
| Install Temurin or Zulu 21 | `quint verify` does not run without JDK 21. Simulation alone will miss interleavings | `agentctl spec toolchains` should show Java 21 before you trust a verify result |
| Select two bundles and stop | `core` is read-oriented. `development` adds CI-Common, MarkItDown, Playwright, and GitHub. More than that on every agent is how a marketing or device tool shows up in a coding session | Write the choice in `profiles/machines/local.yaml`, which stays uncommitted. The MCP status command above should match that file |
| Leave device and KVM MCP off | Android remote control and the phone skill are high-risk and the phone port is unauthenticated HTTP | Enable them in a bundle only for the session that needs them, on loopback or an isolated network |
| Treat Quint Studio as optional | The product page installs it with a fetched shell script. This store forbids that pattern for skill packs | If you want the component UI, install the app by hand and point it at a repo that already has pinned Quint. Do not let it replace `QUINT_HOME` or commit its account state |
| Keep oMLX on loopback | The profile already prefers it over a hosted key for local coding | OpenClaw's LaunchAgent should keep receiving the key from 1Password at start, with the sandbox mode the portable-setup doc names, and Docker running when that sandbox is on |
| One worktree per agent task | `skills/worktrees` already says this. Two agents in one checkout will overwrite `gen/` and the lock | `agentctl worktrees add` with a reason before a second agent starts |

## The Companion Intelligence org

| Suggestion | Why | First step |
| --- | --- | --- |
| Three repos, not all of them | A registry in every repository on day one will be empty entries. Studio's own advice is to model the component that matters | Start with Companion Hub, Companion Memory, and one protocol or lifecycle those two share. Each gets a real `specs.toml` whose `check` runs Quint, not a skipped stage |
| The registry is the repo's, the skills are the store's | `spec-first` already says sync must not overwrite `specs.toml`. Skills should still come from one commit of this store | Org CI checks out this store at a SHA and links skills from that SHA. A repo does not vendor its own copy of `quint-spec` |
| Same bundle names in the Marketplace images | A harness image that ships a different MCP set than the Mac will pass locally and fail, or the reverse, in the fleet | Pin the image to the same bundle ids and the same skill SHA. `agentctl marketplace audit` already looks at image pins; extend that audit to the skill SHA |
| Frozen check means the stages that ran | A required gate that skips proof will go green | For those three repos, CI runs `agentctl spec check --repo . --frozen` only after replay is real, or it runs the kit `verify` and the workflow name says so |
| Changed files outside `covers` fail closed on those three | That is the org form of Studio's "a change to a modeled component is rechecked," and it also catches behavior nobody modeled | The PR job prints the uncovered paths. A `planned` entry is allowed. Silence is not |
| Docs cite a spec id | `doc-claim-binding` is already a skill | Marketing and README claims about Hub or Memory behavior link a spec id or a test. The doc check fails when the citation is missing |
| Do not put proofs in the org standard yet | Dafny across Hub and Memory will stall the first useful Quint models | Quint simulation plus bounded verify plus a replayed trace is the bar. A pure function can add LemmaScript in the repo that owns it |
| One vault, per-service keys | The registry already splits Hub MCP, QA, inference, and fleet keys | Org docs keep that split. A job that needs a write key names it. The default agent bundle does not receive it |

## A week of iteration that stays checkable

1. On the Mac, `skills status` and `mcp status` are clean for Claude, Codex, and Cursor against `core` and `development`.
2. Pick one lifecycle in Hub or Memory. Write one Quint module small enough to `verify` at a recorded step bound. Commit it and a trace.
3. Change the code. The check fails until the spec and the trace agree. `spec accept --apply` records the lock. `--frozen` on that repo rejects an unaccepted lock.
4. Add the next component only when the first one's check is the one CI runs.

That is the same shape as Studio's model, check, and reproduce, with the specs and the skill SHA in Git, and with this store as the place the agents read them from.
