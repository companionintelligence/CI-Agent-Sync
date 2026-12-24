<h1 align="center">CI Agent Sync</h1>

<p align="center"><strong>A portable map for every agent, model, and mission.</strong></p>

[![release](https://img.shields.io/badge/release-not%20published-757575?style=flat-square)](https://github.com/companionintelligence/CI-Agent-Sync/releases)
[![platform](https://img.shields.io/badge/platform-Node.js%20%C2%B7%20TypeScript-0a6358?style=flat-square)](https://github.com/companionintelligence/CI-Agent-Sync)
[![License](https://img.shields.io/badge/license-PolyForm%20NC%201.0.0-0a6358?style=flat-square)](https://github.com/companionintelligence/CI-Agent-Sync?tab=readme-ov-file#license)
[![Discord](https://img.shields.io/badge/chat-Discord-5865F2?style=flat-square&logo=discord&logoColor=white)](https://discord.com/invite/yQp9hwpzAa)

<p align="center"><a href="https://github.com/companionintelligence/CI-Agent-Sync">Source</a> · <a href="https://docs.ci.computer/docs/reference/open-source-systems">Systems map</a> · <a href="README.md#how-the-pieces-fit">Documentation</a></p>

<p align="center">
  <a href="#open-the-setup-wizard"><img src="https://img.shields.io/badge/Open%20the%20setup%20guide-Open%20the%20setup%20guide-0a6358?style=for-the-badge&logo=github&logoColor=white" alt="Open the setup guide" height="30"></a>
</p>

CI Agent Sync is the user-facing name for this repository. It is the local,
versionable home for Companion Intelligence harness recipes, provider routes,
MCP bundles, workflow packs, redacted audits, and safe operator helpers.

The store is maintained in
[companionintelligence/CI-Agent-Sync](https://github.com/companionintelligence/CI-Agent-Sync). It is a
portable control plane, not a mirror of native app state: credential values
stay in the shared 1Password vault, while reviewed recipes and redacted audits
live here. Client-native OAuth state, sessions, model caches, and device
identity remain local to each app.

![CI Agent Sync logo](web/assets/ci-common/logo-mark.svg)

## TL;DR

| Goal | Run | Result |
| --- | --- | --- |
| Prepare a new machine | `./scripts/bootstrap-machine.zsh` | Installs the safe local shell of the store |
| Connect credentials | `./bin/agentctl credentials op setup` then `./bin/agentctl credentials op import` | Uses 1Password without copying values into Git |
| Open the GUI | `./bin/agent-atlas --open` or `./bin/agentctl atlas --open` | Starts the loopback-only console at `/` (each repository's Home, its specs with Problems, Rules and Coverage, Setup and New app) and the setup wizard at `/setup` |
| Open the desktop app | `npm run desktop:dev` | The same console in a Tauri window; quitting stops it. See [docs/agent-atlas.md](docs/agent-atlas.md#desktop-app) |
| Open the console in a terminal | `./bin/agent-atlas-tui` or `npm run tui` | Home, Spec, Setup and New app in a terminal (Rust, built on the first run); list and restore backups in the web console or with `agentctl`; starts a console on `127.0.0.1`, or attaches to a running one with `--url`. See [docs/agent-atlas.md](docs/agent-atlas.md#terminal-console) |
| Start a privacy-first app | `./bin/agentctl new local-first-app ../my-app --apply` | Copies a blueprint (spec, core, loopback server, cited tests, CI workflow) into a new folder. `api-service` is a keyed JSON API with export and erase; `mobile-companion` is a phone web app paired by a code from your terminal; `new list` shows every blueprint |
| Link skills into a repo | `./bin/agentctl skills link --repo ../my-app --apply` | Symlinks the first-party skills for Claude Code, Codex and Cursor, makes `CLAUDE.md` import `AGENTS.md` (not when `CLAUDE.md` already carries the spec workflow block), and names the files to commit; `--guardrails` writes `.claude/settings.json` with Claude Code rules that deny edits to `gen/`, `.spec-cache/` and `<repo>/spec/lock.json`, and ask before a sign-off; a settings file of your own is kept, and the plan prints the rules to merge by hand |
| See skill drift | `./bin/agentctl skills status --repo ../my-app` | Reports missing links and home copies that differ from the reviewed file. Writes nothing |
| See MCP drift | `./bin/agentctl mcp status` | Compares managed server names and inventories user, local Claude project, and selected workspace configs. Use `mcp status --repo DIR --json` for transport, enabled flags, endpoint or command drift, and inline credential counts. `mcp apply` is a plan until `--apply`, which first copies each file it changes into the state folder |
| Start a task in its own worktree | `./bin/agentctl worktrees add ../CI-Agent-Sync-docs --branch me/docs --agent claude-code --why "Rewrite the setup guide"` | Runs `git worktree add` on a new branch and records which agent made it and why, in the repository's git folder; `record` registers a worktree made another way. See [skills/worktrees/SKILL.md](skills/worktrees/SKILL.md) |
| See who made each worktree | `./bin/agentctl worktrees list` | Every worktree with its branch, agent, reason and age, marking the unregistered and missing ones; `prune` and `forget` tidy the record and never delete a worktree or branch |
| Watch checks from any terminal | `./bin/agent-atlas --open`, then `./bin/agentctl spec check --repo ../my-app` | The open console marks the checkout running and shows the outcome when the check ends, over a loopback event stream. See [docs/agent-atlas.md](docs/agent-atlas.md#live-updates) |
| See where a repository stands | `./bin/agentctl status --repo ../my-app` | Write, check and sign off at a glance, with the problems and the one next step; `agent-sync` with no arguments shows it for the current folder. See [docs/verification.md](docs/verification.md#where-a-repository-stands) |
| Upgrade what agentctl wrote | `./bin/agentctl skills upgrade --repo ../my-app` | Plans updates to what `skills link` and `ci init` recorded. `--apply` replaces a file or block recorded in `../my-app/.agent-configs/managed.json` only while it still matches its sha256 (`--diff` shows your edits), upgrades the guardrails and the `.gitignore` links block while they are still in the form their first version wrote, recorded or not, records what it upgrades (adding the links block where there is none), and leaves a link in `../my-app/.agent-configs/managed.local.json` alone once you repoint it |
| Gate CI on signed-off specs | `./bin/agentctl ci init --repo ../my-app --apply` | Writes `../my-app/.github/workflows/spec-check.yml`, which runs `spec check --frozen` with the pinned tools, started by hand; `--triggers pr` (pull requests, and pushes to the default branch or the one `--branch` names) is the owner's call. A repository that installs from GitHub Packages also gets `packages: read`, and the job's own token for its install step alone. Where `.node-version` (or else `.nvmrc`) names a plain Node version from 22.6.0 on, the workflow sets up Node from that file instead of Node 22. See [docs/verification.md](docs/verification.md#the-frozen-check-in-ci) |
| Check the machine | `./bin/agentctl doctor --json` | Reports commands, configs, endpoints, and credential backend status; `--1password` also asks 1Password, which can bring up its unlock prompt |
| Check reliability boundaries | `npm test` | Exercises bounded child processes, wizard failure responses, and action-size limits |
| Check the docs | `./bin/agentctl docs check` | Every relative link and anchor, backticked path, `npm run` script, `./bin/` file and `agentctl` command in the docs exists. See [docs/agent-atlas.md](docs/agent-atlas.md#docs-check) |
| Check token contrast | `./bin/agentctl contrast check` | Every pair in `integrations/contrast-pairs.yaml` meets WCAG AA in both themes; `./bin/agentctl check` runs it too. See [docs/agent-atlas.md](docs/agent-atlas.md#contrast-gate) |
| Check Hub + Memory CLIs | `./bin/agentctl companion status --json` | Runs the native `cihub` and `ci` checks through one stable bridge |
| Use a terminal menu | `./bin/agentctl companion tui` | Launches a small read-oriented TUI for Hub, Memory, readiness, and backup |
| Check the fleet | `./bin/agentctl fleet smoke --json --strict` | Verifies Tailscale and Hub liveness for named targets |
| Set up NanoKVM MCP | `./scripts/setup-nanokvm-mcp.sh` | Adds the six KVM servers to Claude Code and Codex CLI while keeping API keys local. Set `CI_TAILNET_DNS_SUFFIX` first. |
| Manage Android MCP connectors | `./scripts/setup-android-mcp.sh status` | Shows each device's 1Password token and Claude Code connector. See [docs/android-mcp.md](docs/android-mcp.md) |
| Set up turbotap | `./scripts/setup-turbotap.sh status` | Builds turbotap from one pinned commit and installs its skill. Device steps stay manual. See [docs/phone-agent-tools.md](docs/phone-agent-tools.md) |
| Set up phone-harness | `./scripts/setup-phone-harness.sh status` | Installs phone-harness 0.3.3 from PyPI with telemetry off. See [docs/phone-agent-tools.md](docs/phone-agent-tools.md) |
| Check the IP-KVM dongles | `./bin/agentctl kvm status` | GET-only probe of NanoKVM and PiKVM MCP readiness. See [docs/kvm-mcp.md](docs/kvm-mcp.md) |
| Local coding pool | [docs/local-coding-pool.md](docs/local-coding-pool.md) | Hub pool route for coding agents |
| Preflight the whole platform | `./bin/agentctl platform preflight --json` | Read-only repo, provider, service, 1Password, Tailscale, and promotion evidence |
| Save release evidence | `./bin/agentctl platform evidence --strict` | Writes a redacted, hash-addressed evidence bundle under ignored `local/evidence/` |
| Audit Marketplace apps | `./bin/agentctl marketplace audit --strict` | Checks release tags, Hub/Memory wiring, and image pins |
| Generate portable config | `./bin/agentctl render --agent all` | Writes ignored cross-harness artifacts under `local/rendered/` |
| Back up agent configs | `./bin/agentctl backup` | Creates a private redacted snapshot in user state |
| Restore agent configs | `./bin/agentctl restore SNAPSHOT` | Previews what a snapshot would change; `--apply` writes it. See [docs/recovery.md](docs/recovery.md#restore-configuration) |
| Package for another Mac or a container | `scripts/package-distributions.sh` | Builds a native macOS CLI bundle, a container image and a desktop app from a checkout. See [docs/distributions.md](docs/distributions.md) |
| Plan a sync | `./bin/agentctl sync` | Shows what would be distributed; use `--apply` only after review |
| Check verification toolchains | `./bin/agentctl spec toolchains` | Probes the pinned Quint, Effect, LemmaScript, Dafny, Storybook and Bombadil installs. See [docs/verification.md](docs/verification.md) |
| Install the verification tools | `./scripts/setup-toolchains.sh status` then `./scripts/setup-toolchains.sh install --apply` | Installs the pinned Quint (with Apalache and its evaluator), Dafny and Bombadil releases, each checked against its sha256, with wrappers in `~/.local/bin`; `install` alone prints the plan. See [docs/verification.md](docs/verification.md#installing-the-toolchains-on-a-machine) |
| Run a repo's spec checks | `./bin/agentctl spec check --repo .` | Runs each spec registry entry's check, bounded, and with literate specs the ten stages and a `next:` line; a skipped check never counts as passed. `--frozen`, for CI, also fails on unaccepted spec changes, on frontmatter specs never accepted and on stages skipped for a missing tool |
| Start a spec registry | `./bin/agentctl spec init --repo . --apply` | Writes `.agent-configs/specs.toml` from the template, only when the file is absent |
| Check spec stories and rules | `./bin/agentctl spec stories --repo .` | Validates `spec/**/*.md` and checks every rule against its Quint model. See [docs/spec-format.md](docs/spec-format.md) |
| Generate code from a spec | `./bin/agentctl spec gen --repo .` | Writes the TypeScript core, Effect adapter, React hook and trace replay from the model; `--check` finds drift. See [docs/spec-gen.md](docs/spec-gen.md) |
| Check a spec end to end | `./bin/agentctl spec verify --repo . --only ID` | Stories, generator drift, committed traces against the model, typecheck, invariants, witnesses, TLC properties and the LemmaScript proof. A run that takes no step is an error, and a violation shows its counterexample. A literate spec is only parsed here, and reads skipped: `spec check` runs it |
| Accept a reviewed spec | `./bin/agentctl spec review --repo .` then `./bin/agentctl spec accept --repo . --only ID --apply` | Records the hashes of the spec, the model, the generated files and the traces manifest, with the seed of every run; `spec check` reports a stale acceptance |

The shortest useful setup is:

```sh
git clone https://github.com/companionintelligence/CI-Agent-Sync.git
cd CI-Agent-Sync
cp profiles/machines/macos-laptop.yaml.example profiles/machines/local.yaml
./scripts/bootstrap-machine.zsh
npm install
./bin/agentctl credentials op setup
./bin/agentctl credentials op import
./bin/agent-atlas --open
```

## Open the setup wizard

CI Agent Sync is a TypeScript web wizard backed by the real YAML store. Node 22
and the small `yaml` package provide the portable runtime; no framework or
daemon is required. It binds to `127.0.0.1:8787` and walks through the smallest
useful setup path: connect 1Password, choose harnesses, pick a profile,
generate portable config artifacts, and create a redacted backup of the agent
configs on this machine.

The CI Agent Sync control plane is Node/npm-only. You do not need Bun to
install, build, test, or run this repository. The workspace inventory may
describe package managers used by independent Companion Intelligence repos;
those entries do not change this repository's Node-only runtime.

```sh
./bin/agent-atlas --open
# equivalent entry point:
./bin/agentctl atlas --open
```

Useful alternatives:

```sh
./bin/agent-atlas                 # start without opening a browser
./bin/agent-atlas --port 9090    # choose another local port
./bin/agent-atlas --check         # validate the bundled web assets
```

The wizard can invoke only two explicit local actions: the TypeScript render
operation to generate ignored portable artifacts under `local/rendered/`, and
the TypeScript backup operation to create a redacted snapshot in the user state directory. It does not
write native harness state, create credentials, claim Hub, change fleet nodes,
or deploy applications. Read-only Doctor, fleet, and Marketplace evidence
remains available through the CLI and the wizard's local API.

Full route and safety details are in [docs/agent-atlas.md](docs/agent-atlas.md).
The bounded process, service discovery, and recovery contract is in
[docs/reliability.md](docs/reliability.md).

To expose the console beyond the laptop, you must opt in explicitly with
`--allow-remote`; the console adds no authentication, so loopback is the
recommended and supported default. Even then it answers only to an IP address
or the `--bind` value, not to other host names. To run it as a CI Hub app behind
the Hub's proxy, with its own sign-in, use Hub mode and its container image, in
[docs/hub.md](docs/hub.md).


## How it fits together

Recipes describe provider, MCP and workflow settings; adapters validate and preview target changes before the user applies them.

```mermaid
flowchart LR
  Recipes[Versioned recipes] --> Describe[Describe and validate]
  Describe --> Preview[Target preflight and diff]
  Preview -->|user approves| Adapter[Harness adapter]
  Adapter --> Target[Agent harness configuration]
```

## How the pieces fit

```mermaid
flowchart LR
  Atlas[CI Agent Sync<br/>portable policy] --> Vault[1Password<br/>credential values]
  Atlas --> Harnesses[Claude · Codex · Hermes<br/>OpenClaw · OpenCode · VS Code]
  Atlas --> Providers[OpenAI · Anthropic · OpenRouter<br/>Ollama · oMLX · Hub]
  Atlas --> MCP[MCP registry<br/>reviewed bundles]
  Harnesses --> Runtime[Native app state<br/>sessions · OAuth · caches]
  Providers --> Hub[Companion Hub + Memory<br/>local and Tailscale fleet]
  MCP --> Hub
  Atlas --> Checks[Read-only evidence<br/>doctor · smoke · audit]
```

The operating rule is simple: policy travels, identity stays local, and every
write crosses an explicit approval boundary.

## Why TypeScript instead of Ruby?

The first version used Ruby's standard library because it was a quick,
zero-dependency way to serve a loopback wizard. That was useful for the first
audit, but it made the control plane unlike the TypeScript/Node-based
Companion Intelligence products and harder to share with frontend and MCP
tooling. The current runtime separates the layers cleanly:

| Layer | Implementation | Reason |
| --- | --- | --- |
| Control plane | TypeScript on Node 22 | Shared types, async HTTP/MCP-friendly integrations, and the same language as CI-Hub, CI-Common, and the marketplace |
| Browser | TypeScript source bundled to browser JavaScript | Typed mobile-first wizard without a frontend framework or server build requirement at runtime |
| Brand | Pinned CI-Common 1.6.0 bundle | Offline, hash-verified tokens, logo assets, and fonts; no sibling checkout dependency |
| Compatibility | `bin/agent-store-legacy` and the remaining `scripts/*.rb` | Existing credential and specialized operator paths remain available while their individual implementations are ported; diagnostics use the TypeScript commands below |

The public entry points are now TypeScript-backed: `bin/agentctl`,
`bin/agent-store`, and `bin/agent-atlas`. Run `npm run build` when changing
TypeScript or the browser source, then use `./bin/agentctl check` before
publishing a change.


## Features

| Feature | What it provides |
|---|---|
| **Harness recipes** | Version provider routes, MCP bundles, workflows and profiles as portable config. |
| **Preview before apply** | Describe, validate and show a diff before changing a target harness. |
| **Secret-safe portability** | Keep credential values outside the portable store and require target preflight. |


## What is portable

| Layer | Stored in CI Agent Sync | Deliberately left outside Git |
| --- | --- | --- |
| Policy | Provider names, fallback chains, MCP recipes, capability bundles, workflows | Secret values and one-off machine overrides |
| Credentials | 1Password item references and environment mappings | API keys, OAuth refresh tokens, cookies, private keys |
| Harnesses | Redacted config shapes, skills/plugins, setup and audit recipes | Sessions, transcripts, native databases, device identity |
| Runtime | Read-only probes and evidence schemas | Model weights, app caches, running containers |
| Distribution | Versioned sync manifest and rollback policy | Unreviewed arbitrary file copying |

## Secret policy

Secrets are never copied into this repository. Provider credentials use the
shared 1Password `Agent Configs` vault through `op://` references; Keychain and
Secret Service are migration fallbacks only.
Tool-specific OAuth files remain in their native application directories.
Audits and config snapshots redact credential-bearing fields.

## NanoKVM MCP

Set up the six opt-in NanoKVM servers for terminal use with Claude Code and
Codex CLI by following [docs/nanokvm-mcp.md](docs/nanokvm-mcp.md). The setup
stores API keys in a private local file and records only Tailscale DNS
endpoints and environment-variable references in the portable MCP registry.

## Harness coverage

| Harness or runtime | Role in the stack | Portable layer | Native state stays in |
| --- | --- | --- | --- |
| ChatGPT | Hosted planning and review | Context, workflows, handoff recipes | ChatGPT account and desktop app |
| Claude | Cloud/local coding and MCP | Provider routes, MCP bundles, skills | Claude app and OAuth store |
| Codex | Coding, review, and deployment | Provider routes, MCP bundles, approval policy | Codex app and CLI state |
| Hermes | Local-first coding and tools | Hermes config shape, provider fallback, MCP recipes | `~/.hermes` |
| OpenClaw | Gateway-based coding and automation | Gateway recipe, local model handoff, Hub wiring | `~/.openclaw` and gateway identity |
| OpenCode | Multi-provider coding | Provider catalog, plugins, MCP recipes | OpenCode config and sessions |
| Aider Desk | Desktop coding companion | MCP recipe and provider mapping | Native desktop app data |
| Pi | Lightweight coding surface | Provider mapping and MCP recipe | `~/.pi` |
| Antigravity | Desktop coding and engineering | MCP bundles and safe operating context | Native desktop app data |
| VS Code | Editor, browser, and development MCP | Extensions, settings, MCP template | VS Code User data |
| Ollama / oMLX | Local inference backends | Endpoint names and fallback policy | Model weights and runtime processes |

## Default skills

[integrations/skills.yaml](integrations/skills.yaml) lists `default_skills`
that every harness should carry, starting with
[humanizer](https://github.com/blader/humanizer) (MIT, pinned to a reviewed
commit). Each harness has a declared install path or an explicit exemption, and
`agentctl validate` fails if a harness is added without one. Installs remain
manual and audit-first; `./bin/agentctl skills plan` shows which harnesses already
have each skill and the reviewed install step for the rest (it never installs).

Third-party skill packs are listed under `upstream_skill_packs`, each reviewed at a
pinned commit with an explicit include list, exclusions with reasons and the edits
to apply. `node scripts/install-skill-pack.mjs <pack> --agent claude` installs one:
it fetches only the pinned commit, copies only the included folders, strips tool
pre-approvals (`allowed-tools`) and model pins, appends the pack's local notes,
writes a `PROVENANCE.md` into each skill, and never overwrites a folder it did not
install. `--dry-run` shows the plan. The first pack is
[unity-meta-quest-skills](https://github.com/mirzaaghazadeh/unity-meta-quest-skills)
(30 of its 82 skills, for Unity and Meta Quest work); its Meta and Unity copies are
left out because the vendors' own installers provide them (`metavr skills`,
`unity skill sync`).
`skills apply` is a dry run; with `--confirm` it writes only the pinned,
hash-checked `SKILL.md` to declared targets and never overwrites a file.

## Capability bundle guide

| Bundle | Best for | Adds | Risk posture |
| --- | --- | --- | --- |
| `core` | Everyday work | Hub, Memory, Engineering read surfaces | Read-oriented default |
| `development` | Coding and docs | CI-Common, MarkItDown, Playwright, GitHub | Review before external writes |
| `marketing` | Product videos and social | Brand Studio, CI-Common, Metricool | Publishing remains approval-gated |
| `operator-readonly` | CEO and launch readiness | Hub control-room observability | Read-only evidence |
| `platform-qa` | Marketplace and fleet validation | CI-Engineering fleet QA | Explicit target and confirmation |
| `mobile` | Android workflows | Android remote control MCP | High-risk, opt-in |
| `operator-admin` | Hub administration | Approved Hub write path | High-risk, preflight required |
| `deployment-admin` | Cloudflare and Hub deploys | Deployment credentials and recipes | High-risk, post-deploy probe |

## Sync and release path

```mermaid
flowchart TD
  Store[CI Agent Sync Git store] --> Sync[Plan-first sync manifest]
  Sync --> Clients[Claude · Codex · Hermes · OpenClaw<br/>OpenCode · VS Code · Pi · Aider Desk]
  Store --> Contract[Marketplace harness contract]
  Contract --> Catalog[CI-Marketplace manifests]
  Catalog --> Images[Versioned sha256-pinned images]
  Images --> Hub[Companion Hub app runtime]
  Vault[1Password] --> Clients
  Vault --> Hub
  Hub --> Evidence[Hub / Memory / Tailscale evidence]
  Evidence --> Store
```

### Marketplace bridge

| Source of truth | What it owns | How Atlas checks it |
| --- | --- | --- |
| `agent-configs` | Portable policy and public harness expectations | `agentctl validate`, `agentctl marketplace audit` |
| CI-Hermes / CI-OpenClaw | Source releases and native runtime behavior | Optional local source-tag comparison |
| CI-Marketplace | Installable manifests and image references | Catalog contract tests and image-pin checks |
| Companion Hub | Active credentials, models, routes, and runtime state | Read-only Hub/fleet probes |

The contract is deliberately public and credential-free:
[integrations/marketplace-harnesses.yaml](integrations/marketplace-harnesses.yaml).
Use the audit when a source release or catalog manifest changes:

```sh
./bin/agentctl marketplace audit \
  --marketplace /path/to/CI-Marketplace \
  --sources-root /path/to/source-checkouts \
  --strict
```

Start here:

```sh
./bin/agentctl inventory
./bin/agentctl doctor --json
./bin/agentctl test
./bin/agentctl conformance --json
./bin/agentctl platform preflight --json
./bin/agentctl platform evidence --strict
./bin/agentctl readiness --json --from-1password
./bin/agentctl report --json --from-1password --deploy
./bin/agentctl profile list --json
./bin/agentctl profile show ceo --json
./bin/agentctl ledger plan --action fleet_qa_start --target 'fleet-qa:apps/full:nodes=core-a' --reason "release validation"
# approve the returned id only after reviewing the target and preflight
./bin/agentctl ledger approve --id LEDGER_ID --confirm
./bin/agentctl hub smoke --json
./bin/agentctl hub smoke --json --strict --from-1password
./bin/agentctl memory smoke --json
./bin/agentctl fleet smoke --json
./bin/agentctl deploy doctor --json
./bin/agentctl backup
./bin/agentctl repair openclaw   # lists what it would remove; --apply rewrites the config
./bin/agentctl credentials op status
./bin/agentctl render
./bin/agentctl sync
./bin/agentctl install
```

The underlying commands remain available for compatibility:

```sh
./bin/agent-store inventory
./bin/agent-store credentials status
./bin/agent-store audit hermes
./bin/agent-store audit openclaw
./bin/agent-store audit all
./bin/agent-store snapshot
./bin/agent-store vscode audit
./bin/agent-store repos inventory
./bin/agent-store repos sync
./bin/agent-store render
./bin/agent-store sync
./bin/agent-store fallbacks
./bin/agent-store doctor
./bin/agent-store doctor --json
./scripts/bootstrap-machine.zsh
```

The control-plane lifecycle, separation of policy/secrets/native state, and
portable recovery model are documented in
[docs/control-plane.md](docs/control-plane.md). Harness readiness is tested in
tiers described by [docs/harness-parity.md](docs/harness-parity.md). The
cross-surface readiness schema, portable evidence bundle, and approval ledger
are defined in [integrations/operator-contract.yaml](integrations/operator-contract.yaml).
The ledger's rules are described in [docs/ledger.md](docs/ledger.md).
Workflow packs for CEO, engineering, and marketing work are in
[integrations/workflow-packs.yaml](integrations/workflow-packs.yaml).

## Companion Hub and Memory CLI bridge

CI Agent Sync works alongside the native Companion Hub `cihub` CLI and
Companion Memory `ci` CLI. It does not replace either command line or copy
their implementation. Use the bridge when you want the portable control plane
to discover and launch the native tools from one command:

```sh
./bin/agentctl companion status
./bin/agentctl companion status --json
./bin/agentctl companion status --from-1password --json
./bin/agentctl companion hub status local
./bin/agentctl companion hub pool status local
./bin/agentctl companion memory doctor --graphql
./bin/agentctl companion memory stats --json
./bin/agentctl companion tui
```

The combined status check runs Hub `status` and Memory `doctor --graphql` with
bounded timeouts. It discovers installed binaries first and then falls back to
the local Companion-Hub / CI-Memory checkouts. Set `CIHUB_BIN`, `CI_MEMORY_CLI`,
`CI_HUB_ROOT`, or `CI_MEMORY_ROOT` when a machine uses a non-standard layout.
`COMPANION_MEMORY_BASE_URL` is passed to the native Memory CLI as `--server`;
credential values remain in the environment or 1Password. See
[docs/companion-cli.md](docs/companion-cli.md) for the JSON contract, TUI
menu, and discovery rules.

Provider order and safety rules are in
[integrations/providers/fallbacks.yaml](integrations/providers/fallbacks.yaml).
The compact context that travels with each target is in
[context/agent-operating-context.md](context/agent-operating-context.md).
Fallbacks are local-first and health-gated; remote providers require explicit
enablement, and no fallback is allowed after a mutation begins.

Reviewed MCPs are grouped in
[integrations/capability-bundles.yaml](integrations/capability-bundles.yaml):
`core`, `development`, `marketing`, `operator-readonly`, and high-risk
`mobile`/`operator-admin`/`deployment-admin`. Bundles describe
what can be enabled; they do not copy credentials or silently enable remote or
device-control tools.

The Companion Hub control-room and CEO change contract are in
[integrations/hub-operator.yaml](integrations/hub-operator.yaml) and
[workflows/ceo-operations.md](workflows/ceo-operations.md). The control-room
probe is read-only and keeps the Hub's MCP, `qa:read`, and `inference` keys
separate so a model can diagnose the appliance without receiving an admin key.

The laptop integration surfaces are also explicit: `memory smoke` checks the
local Companion Memory Caddy origin, `fleet smoke` checks Tailscale-named Hub
liveness across the verified beta/core targets, and `deploy doctor` checks
Cloudflare identity plus local Hub/Memory/Tailscale state without deploying.
See [workflows/deployment.md](workflows/deployment.md) for the confirmation
gates for Wrangler, Hub catalog submission, and fleet updates.

Set up the portable 1Password backend first:

```sh
./bin/agentctl credentials op setup
./bin/agentctl credentials op import
./bin/agentctl credentials op status
```

The import keeps native migration copies until verification. See
[docs/onepassword.md](docs/onepassword.md) for the desktop integration,
headless service-account, rotation, and fallback policy.

For a provider credential that is not yet migrated, add it locally without
putting it in chat or a tracked file:

```sh
./bin/agent-store credentials set anthropic
./bin/agent-store credentials set openai
./bin/agent-store credentials set openrouter
./bin/agent-store credentials set ollama
./bin/agent-store credentials set omlx
./bin/agent-store credentials set companion-hub
./bin/agent-store credentials set companion-hub-qa
./bin/agent-store credentials set companion-hub-inference
./bin/agent-store credentials set companion-hub-fleet-qa
./bin/agent-store credentials set companion-memory
./bin/agent-store credentials set companion-memory-cli
./bin/agent-store credentials set omniroute
./bin/agent-store credentials set android-mcp
./bin/agent-store credentials set cloudflare
```

Run a client with a provider credential injected only into that process:

```sh
./bin/agent-store with anthropic -- claude
./bin/agent-store with openai -- codex
```

See [docs/audit-checklist.md](docs/audit-checklist.md) for the full review
scope. The portable setup and Companion Intelligence
repository map are in [docs/portable-setup.md](docs/portable-setup.md) and
[repos/companionintelligence.yaml](repos/companionintelligence.yaml).

The repository distribution contract is in [sync/](sync/README.md). It uses a
versioned manifest, target-local group selection, explicit deletion records,
and plan-first application so reviewed policies can be transplanted without
copying native auth or credentials.

The first-party Marketplace projections of Hermes and OpenClaw are covered by
the read-only release contract in
[integrations/marketplace-harnesses.yaml](integrations/marketplace-harnesses.yaml).
Audit a local catalog checkout and, when available, its source checkouts with:

```sh
./bin/agentctl marketplace audit \
  --marketplace /path/to/CI-Marketplace \
  --sources-root /path/to/source-checkouts
```

The audit checks the catalog version against every image tag, requires
sha256-pinned images, verifies Hub MCP and Companion Memory wiring, checks the
standardized inference handoff names, and optionally compares the catalog
version with the latest local release tag in CI-Hermes and CI-OpenClaw. It
never reads or prints a credential. This is the bridge between the portable
cross-harness policy and the Hub-managed Marketplace app environment; the Hub
still remains the runtime source of truth for keys and active model routing.

For the marketing stack, start with
[workflows/marketing-video.md](workflows/marketing-video.md). It connects
CI-Brand-Studio planning, CI-Common production, CI-Engineering evidence, and
Metricool analytics across Claude, Codex, OpenCode, and VS Code, with opt-in
recipes for lean local Hermes and OpenClaw.

ChatGPT is tracked as a first-class desktop harness, but its hosted account
and native app database remain local. The portable provider chain is injected
into Codex CLI, Hermes, OpenClaw, Claude, OpenCode, Aider Desk, Pi, Antigravity,
and VS Code; ChatGPT can review or prepare work and then hand an approved
command to a local harness.

For CI-Hub fleet work, use the plan-first policy in
[integrations/fleet/pool-policy.yaml](integrations/fleet/pool-policy.yaml) and
follow [docs/fleet-operations.md](docs/fleet-operations.md).

For whole-platform and marketplace QA, select the `platform-qa` bundle and
follow [workflows/platform-qa.md](workflows/platform-qa.md). It exposes the
guarded CI-Engineering `fleet_qa_*` MCP tools to every supported local
harness, requires an explicit node list or `all: true`, and requires
confirmation before marketplace app-suite control. The per-node
`FLEET_HUB_API_KEYS_JSON` value is stored only as
`agent-configs-companion-hub-fleet-qa` in 1Password.

The mobile references are catalogued in
[integrations/references.yaml](integrations/references.yaml). The Android
remote-control MCP is deliberately opt-in and high-risk.

<!-- companion-hub-readme-deep-review -->

## Safety and release checkpoints

| Stage | Check |
|---|---|
| Prepare | Run the setup wizard and validate the selected repository and target |
| Review | Inspect the generated bundle and its declared capabilities before approval |
| Sync | Use the documented sync/release path and review the resulting change |
| Bridge | Confirm the returned target/preflight identifier before approving it |

The secret policy and harness coverage sections describe which values may be synchronized and which checks run locally. Treat generated capability bundles and target identifiers as review material; do not approve a target based only on its display name.


## License

CI-Agent-Sync is free for noncommercial use under the [PolyForm Noncommercial License 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0). The full text is in [LICENSE](LICENSE); common questions are answered in the [License FAQ](docs/License-FAQ.md).

Required Notice: Copyright LifeScope INC, DBA Companion Intelligence (https://ci.computer)
