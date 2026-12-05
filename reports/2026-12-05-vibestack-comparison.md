# CI Agent Sync and Vibestack

Compared on 5 Dec 2026 (Pacific time).

- This store: `draft/sync-2026-12-01` at `52538e8` (1 Dec 2026, 4:26 PM PT), package `@companionintelligence/ci-agent-sync` 0.2.0.
- [lalalune/vibestack](https://github.com/lalalune/vibestack) `main` at `acb15fb` (5 Dec 2026, 12:10 AM PT), merge of “Restore CI for Vibestack 0.3.5”. Public MIT repo, homepage [vibestack.fun](https://vibestack.fun). GitHub listed 179 stars, 111 forks, and 2 open issues at 6:48 AM PT the same day.

This is a reading of source, specs, and operator docs. Neither `pnpm check` nor `./bin/agentctl doctor` was executed for this report.

## Verdict

The two repositories share an agent, a loopback UI, and a refusal to trust generated files. They answer different questions.

Vibestack answers: does this application keep the rules written for it, in every state the model can reach, and did a person see the rules that changed?

CI Agent Sync answers: which harness, model route, MCP bundle, and machine is allowed to do the work, are those surfaces actually up, and did an operator approve a mutation before it happens?

Use them in series. Vibestack is the definition of done for one product repository. CI Agent Sync is the definition of done for the fleet of agents that work on it. Replacing either with the other drops a guarantee the other one never claimed.

## What each one is

| | CI Agent Sync | Vibestack |
| --- | --- | --- |
| Job | Portable control plane for Companion Intelligence harnesses | Software factory that turns English stories into a proved state machine and the app around it |
| Audience | The operator of many clients, one vault, and a Tailscale fleet | The author, or their coding agent, of one application |
| Runtime | Node 22, npm, one runtime dependency (`yaml`). Public commands are TypeScript. Credentials, sync, readiness, the action ledger, Hub, fleet, and Marketplace audits still go through Ruby | Node 26, pnpm 10.24, Turborepo. Released as GitHub tarballs because the npm name `vibestack` is taken |
| Size of the thing being compared | About 6,500 lines of TypeScript and Ruby in `src/`, `scripts/`, and `web/`, plus 28 YAML policy files | About 900 tracked paths. Three published packages (`vibestack`, `vibestack-studio`, `create-vibestack`), a scaffold in `template/`, seven examples, and a selftest suite |
| Pace | Policy store. The audit reports in this repo cluster on 24 Oct 2026; this branch is a 1 Dec snapshot | Created 12 Nov 2026, 3:28 PM PT. `main` has on the order of 1,230 commits in the 23 days since (GitHub’s commit list is 411 pages of 3). Volume is a pace signal, separate from the proof each commit claims |
| License and distribution | Private package. Cloned, bootstrapped per machine, synced by an explicit manifest | MIT. `create-vibestack` scaffolds a project; `vibestack init` adopts an existing repo without clobbering it |

Vibestack’s tagline is “Ship apps. Not slop.” The mechanism is narrower than the slogan: stories and rules in `spec/**/*.md`, a Quint model under each rule, generated TypeScript in `gen/`, and `pnpm check` as the only gate an agent is allowed to loop on.

CI Agent Sync’s operating rule is already written in the README: policy travels, identity stays local, and every write crosses an explicit approval boundary.

## What “green” means

These are the two checklists. They do not overlap.

### Vibestack: `pnpm check`

Stages run in order. A failure stops the stages that depend on it. From `SPEC.md` on `main`:

| Stage | What it holds |
| --- | --- |
| `model` | Every spec parses and its Quint typechecks |
| `always` | `always` rules and laws hold on simulated traces; `leadsTo` on fair runs. A break comes back as the exact event sequence |
| `sometimes` | Each `sometimes` goal is reached, and each event happens in some simulated state |
| `replay` | Generated TypeScript agrees with Quint on those traces |
| `types` | VibeLang checks `src/`, tests, and `gen/` |
| `proof` | Dafny proves each unit’s obligations, or `spec/lock.json` records them as simulated only |
| `tests` | Tests pass, cite a story or rule, and reach past `gen/` |
| `traces` | The app, through its drivers and recorded traces, agrees with the spec |
| `explore` | Bombadil walks the page and the properties in `test/bombadil.ts` hold in every state it reaches |
| `review` | Every changed story, rule, and contract is recorded in `spec/lock.json`, or left failing until `pnpm accept` when `signOff` is on |

`signOff` defaults to false: a fully green check records the rule movement itself and prints the prose. With `signOff: true`, the check records nothing and waits. `pnpm check --frozen`, which the scaffold’s GitHub Action runs, records nothing and fails wherever the lockfile would have changed. A pull request cannot merge a review the author’s check never recorded.

An obligation is **proved** only after Dafny finishes. Until then it is **simulated only**. Simulation tries many traces. It does not try all of them. `pnpm accept unproved` is the explicit settlement for that gap.

The agent contract in `AGENTS.md` is short and strict: never weaken, delete, or rename a rule or a test to make a check pass; never edit `gen/`, `.spec-cache/`, `.studio/`, or `spec/lock.json`; run `pnpm accept` only when the user asks; put logic in the spec as a `pure def`; hand-write `src/` only for the outside world.

### CI Agent Sync: probes, not proofs

`docs/reliability.md` separates nine states and forbids collapsing them:

`not-installed`, `installed`, `configured`, `authenticated`, `reachable`, `functional`, `degraded`, `blocked`.

A Memory endpoint that returns 401 is reachable and unauthenticated. An MCP entry in a rendered file is configured, which says nothing about transport. The CLI commands split the same idea across surfaces:

| Command | What a pass supports |
| --- | --- |
| `agentctl validate` / `agentctl check` | The YAML store and the bundled wizard assets are internally consistent |
| `agentctl doctor` | Commands, configs, secret-store metadata, and endpoints on this machine |
| `agentctl conformance` | Harness and provider convergence, without printing credentials |
| `agentctl harness-smoke` | Installed clients answer a safe version or help probe |
| `agentctl readiness` | Agent store, Companion Hub, Companion Memory, and Tailscale, plus optional Cloudflare and fleet-qa |
| `agentctl report` | A redacted bundle of readiness, conformance, smoke, and the operator contract |
| `agentctl ledger` | A short-lived approval record. The ledger does not perform the mutation |
| `agentctl fleet smoke`, `marketplace audit`, `phone doctor`, `kvm status` | Named targets, release pins, and read-only device or KVM preflight |

`npm test` in this repo exercises bounded child processes, wizard failure responses, and action-size limits. It does not prove that a Companion Intelligence app keeps a business rule.

## Source of truth

CI Agent Sync stores policy. Provider names, fallback chains, MCP recipes, capability bundles, workflows, and redacted config shapes live in Git. Credential values live in the 1Password `Agent Configs` vault as `op://` references. Sessions, OAuth, model caches, and device identity stay in each native app. `agentctl render` writes ignored artifacts under `local/rendered/`. `agentctl sync` copies only `sync/manifest.yaml`, dry-run first, and skips dirty or detached checkouts.

Vibestack stores behavior. `spec/index.md` holds stories (“As a shopper…”), one checkable sentence per rule, and a Quint block under the rule: state, events, and the guard that allows each event. `pnpm gen` writes `gen/`. Nobody edits it. `src/*.vibe` and `src/*.tsx` do storage, HTTP, and screens, and they send every event through the machine. The default scaffold is VibeLang on Effect 4, React, Vite, Tailwind v4, shadcn/ui, and Alchemy on Cloudflare Workers. The same spec is what Rust, Python, Solidity, Solana, and native shells are claimed to implement; this repo contains those targets and the `examples/python-llm` and `examples/rust-game` projects. This comparison did not build them.

A useful boundary: a Quint model is the wrong home for “which Tailscale node may run fleet-qa.” A YAML harness inventory is the wrong home for “a payment never exceeds the balance.”

## Safety, pointed at different threats

| Threat | How CI Agent Sync holds it | How Vibestack holds it |
| --- | --- | --- |
| An agent makes the check pass by weakening the requirement | The store has no formal rule language. A bad edit to `integrations/*.yaml` is caught only if a later probe or a person notices | Hard rule against weakening a rule or a test. `spec/lock.json` plus `--frozen` makes an unrecorded rule change fail CI |
| A secret lands in Git or in a log | Values never enter Git or command output. Backups redact credential-bearing fields. The wizard cannot create credentials | A `Secret*` type may not flow to a public type. `declassify…` is the exit, and review names it. Egress is limited to `*.egress.ts` / `*.egress.vibe`. The lint refuses casts and stringification of secrets outside `gen/` |
| A tool mutates the world on its own | The action ledger records `action`, `target`, `reason`, and an expiry, then stops. Profiles (`ceo`, `engineering`, `marketing`) select bundles; high-risk bundles are opt-in | The generator writes code. Deploy is a separate Alchemy command. Spec acceptance is the mutation of meaning, and `AGENTS.md` forbids the agent from running `pnpm accept` unasked |
| A UI is reachable by someone else | The wizard binds `127.0.0.1:8787`. `--allow-remote` is explicit and adds no authentication | Studio binds localhost. `pnpm cli device` can put the dev server on the LAN, and the README states that anyone on that network can then read project files |
| Heavy checks need another machine | Probes are local and bounded: timeouts, output caps, process-group kill. Fleet smoke is a read over Tailscale | `vibestack remote` runs check, proof, and dev servers on boat.dev or an SSH box. Ignored files matching `include` (default `.env`, `.env.*`, `.dev.vars`) travel with the worktree and can enter the private box image. Named `env` entries are copied from the shell |

That last row is the sharpest operational mismatch. CI Agent Sync treats a copied `.env` as a failure of the store. Vibestack treats a copied `.env` as how a remote proof box gets the project’s secrets, and documents it. Both are coherent inside their own threat model. They are incoherent if the same files are asked to satisfy both.

## Where the shapes rhyme

A few mechanisms are the same idea at different layers.

- **Derived files are not source.** CI render output is ignored and regenerable. Vibestack `gen/` is derived and agents are forbidden to edit it.
- **Plan, then apply.** `agentctl sync` is a dry run until `--apply`. `vibestack upgrade --dry-run` previews managed file updates. `vibestack clean` shows disk use until `--apply`.
- **A person records a decision the tool must not invent.** The action ledger’s `approve` step, and Vibestack’s `pnpm accept` when sign-off is on. The objects differ: a fleet mutation versus a changed rule.
- **One UI over the real store.** The CI wizard reads the YAML store and may only render or back up. Studio reads `spec/`, shows stories, layout, and a state graph, and a check rewrites `gen/` before the app reloads. An invalid spec keeps the last good `gen/`.
- **Agents get a procedure, not a vibe.** `context/agent-operating-context.md` and `integrations/operator-contract.yaml` here; `AGENTS.md` plus five skills (`prove`, `remote`, `alchemy`, `worktrees`, `benchmark-checklist`) there. Vibestack also installs per-harness hooks so Claude Code and Factory Droid refuse new Markdown, deleted tests, and edited traces.

## What is worth carrying across

Into CI Agent Sync, from the Vibestack gate:

1. **One ordered check with a stop rule.** Today an operator has to know that doctor, conformance, smoke, readiness, and the ledger are different questions. A single `agentctl check` report that names the first red stage, and skips stages that depend on it, would match how `pnpm check` is usable by an agent. The existing commands stay the stages.
2. **Counterexample output.** Vibestack prints the event trace that broke a rule, including which guard let the bad event through. A failed readiness or conformance result that names the prior state (configured, reachable, unauthenticated) is the same shape. The nine health states are already that vocabulary; the CLI output should always say which state changed and why.
3. **A lock for reviewed policy.** `spec/lock.json` plus `--frozen` is the piece this store does not have. A change to provider routes, MCP bundles, or the operator contract should fail a frozen check until a recorded acceptance says a person read it. The ledger already knows how to expire an approval. The missing object is “this YAML diff was the one that was approved.”
4. **Selftests shaped as caught mistakes.** Vibestack’s `pnpm selftest` is named “each check catches its own kind of mistake,” sharded across the tool. The tests in this repo should keep that bias: every new probe gets a fixture that fails for the specific confusion it exists to prevent (401 versus down, configured versus functional).

Leave these on the Vibestack side of the line:

- Quint, Dafny, and LemmaScript as the control plane’s correctness story. Reachability of a Hub node is not a state machine of an app, and pretending it is would produce a model of the probes rather than better probes.
- The VibeLang / Effect / Node 26 stack inside this repo. The control plane stays small on purpose: Node 22 and `yaml`, so it can run on a machine whose product repos are broken.
- Remote boxes that upload `.env` by default. If CI ever offloads proofs, the box should receive `op` references or a short-lived injected env, and the saved image should be built from a redacted tree.

Into a product repo that already uses Vibestack, from this store:

- Keep credential values out of the spec repo and out of the box image. Vibestack’s `Secret*` brands are about data inside the app. They do not replace a vault.
- Keep the nine health states when a Vibestack app calls Companion Hub or Memory. A generated client that treats HTTP 401 as a successful `reachable` check has left the spec.
- Keep loopback as the default for any UI that can start a check or a deploy. Studio already does this. Device mode should stay an explicit opt-in, which it is.

## What not to merge

A single repository that both proves checkout payments and inventories Claude, Codex, Hermes, OpenClaw, OpenCode, Aider Desk, Pi, Antigravity, and VS Code would couple two release clocks. Vibestack moved through a 0.3.5 CI restore on the morning of this comparison. This store’s contract is the stability of YAML schemas (`readiness: 1`, `evidence_bundle: 1`, `action_ledger: 1`) and of redacted audits. Those clocks should stay independent.

Vibestack also does not know this fleet: 1Password item layout, Tailscale Hub targets, phone and KVM preflight, Marketplace image pins, or the CEO / engineering / marketing profiles. Teaching it those would turn a spec tool into an operator console and drop the property that `gen/` is a pure function of `spec/`.

## How to read a future change

When a Companion Intelligence app adopts Vibestack, judge the two greens separately.

- `pnpm check` green, including a frozen lockfile, means the app’s rules held and the rule diff was recorded.
- `agentctl readiness` and `agentctl report` green means the machine, the vault references, Hub, Memory, and the fleet were in the states the contract names.
- An action ledger entry in `approved` or `completed`, unexpired, means an operator named the mutation. The ledger entry is not evidence that the app’s rules still hold, and a green `pnpm check` is not evidence that the fleet was allowed to deploy.

## Scope and sources

Read from this checkout: `README.md`, `docs/control-plane.md`, `docs/reliability.md`, `docs/harness-parity.md`, `context/agent-operating-context.md`, `integrations/operator-contract.yaml`, `integrations/harnesses.yaml`, `integrations/capability-bundles.yaml`, `package.json`, `src/cli.ts`.

Read from vibestack `main` at `acb15fb`: `README.md`, `AGENTS.md`, `SPEC.md` (stage table, secrets, review), `package.json`, and the file tree (packages, examples, `.agents/skills/`, workflows). Repository metadata and the latest commits came from the GitHub API on 5 Dec 2026.

Not verified by execution: Dafny proofs, Quint simulation, Bombadil exploration, the polyglot examples, boat.dev remote boxes, or a live doctor/readiness run of this store.
