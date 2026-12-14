# Specifications and verification

CI Agent Sync carries the reusable half of spec-driven verification: a registry
format that each repository keeps at `.agent-configs/specs.toml`, a policy for
which changes need which evidence, pinned recipes for the toolchains, and the
`agentctl spec` commands that validate a registry and run its checks. Agents in
every harness follow the same short loop, which `agentctl spec block` writes into
a managed section of `AGENTS.md` and `CLAUDE.md`.

| Piece | Where |
| --- | --- |
| Registry contract | `src/spec-registry.ts` (Effect Schema) and the generated `integrations/verification/specs.schema.json` |
| Registry template | `integrations/verification/specs.toml.example` |
| Policy | `integrations/verification/policy.yaml` |
| Toolchains | `integrations/verification/toolchains.yaml` |
| Toolchain install | `scripts/setup-toolchains.sh`, which reads the pins through `scripts/toolchain-pins.mjs` ([below](#installing-the-toolchains-on-a-machine)) |
| Commands | `agentctl spec toolchains`, `validate`, `list`, `check`, `init`, `block`, `schema` (`src/verification.ts`) |
| Trace replay | `src/itf.ts`, a decoder for Quint's ITF traces |
| Spec kit | `spec/**/*.md` stories and rules with Quint models: the format in [spec-format.md](spec-format.md), the generator in [spec-gen.md](spec-gen.md), commands in `src/spec-kit.ts` |
| Distribution | the opt-in `verification` group in `sync/manifest.yaml` |
| Workflow packs | `spec-first-change`, `doc-claim-audit` and `counterexample-to-regression` in `integrations/workflow-packs.yaml` |

## Specs in Markdown

The registry lists what a repository checks; the spec kit is one way to fill it. A spec
is a `spec/**/*.md` file with user stories and named rules over a Quint model.
`agentctl spec stories` checks the rules against the model, `agentctl spec gen` writes a
TypeScript core and adapters from the model, `agentctl spec traces` writes seeded ITF
traces for replay, and `agentctl spec index --apply` writes one registry entry per spec
into a marked region of `.agent-configs/specs.toml`, next to the hand-written entries.
`agentctl spec verify` is the default check of those entries, and `agentctl spec accept`
records a reviewed version. See [spec-format.md](spec-format.md) and
[spec-gen.md](spec-gen.md).

## The registry

A registry lists the formal and executable specifications a repository keeps.
It is TOML so that stdlib-only tools can read it too. A repository with no
entries has a valid, empty registry.

```toml
#:schema https://raw.githubusercontent.com/companionintelligence/CI-Agent-Sync/main/integrations/verification/specs.schema.json
version = 1
repo = "CI-Agent-Sync"

[[spec]]
id = "spec-registry-schema"
title = "Spec registry: the TOML format, its cross-field rules and the generated JSON Schema"
kind = "data-contract"
tool = "effect-schema"
status = "checked"
gate = "required"
artefacts = ["src/spec-registry.ts", "src/spec-registry.test.ts", "integrations/verification/specs.schema.json"]
covers = ["src/spec-registry.ts", "integrations/verification/**"]
requires = ["node", "effect"]
check = ["npm", "run", "--silent", "spec:registry"]
properties = ["everyErrorAtItsPath", "crossFieldRulesInOnePass", "schemaFileMatchesSchema", "jsonSchemaAgreesWithDecoder"]
```

An entry claims only what its check runs. Here `spec:registry` runs the
decoder's tests and the JSON Schema checks, then `agentctl spec schema --check`.

| Field | Rule |
| --- | --- |
| `version` | `1`. Required. |
| `repo` | The GitHub repository name. Required. |
| `[[spec]]` | Zero or more entries. |
| `id` | Kebab case, unique in the repository. Required. |
| `title` | One line. Required. |
| `kind` | `protocol`, `state-machine`, `invariant`, `algorithm`, `data-contract`, `ui-flow`, `component`, `agent-step` or `doc-claims`. Required. |
| `tool` | `quint`, `lemmascript`, `dafny`, `effect-schema`, `storybook`, `bombadil`, `property` or `other`. Required. `other` needs `notes`. |
| `status` | `planned` (a target with no artefact yet), `draft` (an artefact whose check may fail; it never gates), `checked` (the check passes on the default branch) or `conformance` (it passes and the code is tied to it by trace replay, a differential test, or because the verified code is the shipped code). Required. |
| `gate` | `advisory` (the default) or `required`. `required` is allowed only with `checked` or `conformance`. |
| `artefacts` | Repo-relative paths. At least one, and they must exist, unless the entry is `planned`. |
| `covers` | Repo-relative paths or globs (`*`, `**`, `?`) of the code the spec constrains. A plain path also covers everything under it. |
| `docs` | Documents the spec backs: a repo-relative path, or `<Repo>:<path>[#anchor]` for another repository. |
| `requires` | Toolchain ids from `integrations/verification/toolchains.yaml`. |
| `check` | An argv array, run without a shell from the repository root (or `workdir`). Required unless `planned`. Point it at a package script, so that a frozen install provides the pinned tool. |
| `workdir` | Optional. A repo-relative directory to run the check in. |
| `timeout_seconds` | Optional. 1 to 86400; the default is 300. |
| `properties`, `conformance`, `target`, `owner`, `notes` | Optional. `target` is an id from the planning catalogue. |

Paths never start with `/` or a drive letter, never contain a `..` segment, and
use forward slashes. Unknown keys are errors, with a suggestion when a key is
close to a known one (`artifacts` suggests `artefacts`). Artefacts live next to
the code they constrain, or under `spec/<tool>/` at the root.

The decoder reports every problem in one pass, each at its exact path:

```text
spec[1].gate: gate "required" needs status "checked" or "conformance", not "draft"
spec[2].id: duplicate id "ledger": spec[0] already uses it
spec[2].artefacts[0]: "/abs/path" must be relative to the repository root
spec[3].artifacts: unknown key "artifacts" (did you mean "artefacts"?)
```

`integrations/verification/specs.schema.json` is generated from the same schema
(JSON Schema draft 2020-12). The `#:schema` line lets TOML editors such as Taplo
validate as you type, and tools in other languages can use it. The Effect
decoder stays the authority: the JSON Schema cannot express unique ids, and it
also accepts a drive-letter `docs` path and `notes` made only of spaces, so it
accepts a few registries the decoder rejects. `src/spec-registry.test.ts` runs
the committed file in a strict validator (Ajv) against good and bad registries.

## Commands

```sh
./bin/agentctl spec toolchains                     # probe every pinned toolchain
./bin/agentctl spec validate --repo ../Some-Repo   # decode the registry and check its paths
./bin/agentctl spec list --repo ../Some-Repo
./bin/agentctl spec check --repo ../Some-Repo      # run every non-planned entry's check
./bin/agentctl spec check --repo . --changed-from origin/HEAD   # only what this branch touches
./bin/agentctl spec check --repo . --frozen         # CI: an unaccepted spec change fails
./bin/agentctl spec init --repo ../Some-Repo        # print the template
./bin/agentctl spec init --repo ../Some-Repo --apply
./bin/agentctl spec block --repo ../Some-Repo --check
./bin/agentctl spec block --repo ../Some-Repo --apply
./bin/agentctl spec schema --check
```

| Command | What it does |
| --- | --- |
| `toolchains` | Probes each entry in `toolchains.yaml` from the repository root. A package probe reads the version from `node_modules/<package>/package.json` and runs nothing. A command probe runs the tool from `node_modules/.bin` or `PATH` and reads stdout, stderr or both (`java -version` writes to stderr), with a 5-second timeout (`--timeout` changes it). Dafny is the exception: only the recorded install that `spec proof` runs is probed ([which Dafny](#the-dafny-that-spec-proof-runs)). A tool is ok at its pinned version, a warning at another version, and not installed when no candidate is found. `--only` limits the probes. Probes do not read Yarn Plug'n'Play installs yet (see below). |
| `validate` | Decodes `.agent-configs/specs.toml` under `--repo` (default: the current directory) and checks that artefacts and workdirs exist inside the repository, that `requires` names known toolchains, and that each `covers` pattern matches a tracked file (a warning otherwise). |
| `list` | Lists the entries with their tool, status, gate and check. |
| `check` | Runs each selected entry's `check`. `--only IDS`, `--tool NAMES` and `--changed-from REF` select entries. `--changed-from` reads `git diff --name-only REF...HEAD` and picks the entries whose `covers` or `artefacts` match a changed file. A change to `package.json` or a lockfile at the root also picks every entry with a check, one in a `workdir` picks the entries that run there, and a change to the registry itself picks every entry. The toolchains an entry requires are probed from the entry's own directories (see [Toolchains](#toolchains)). The check runs with the environment of the toolchains it requires and of the toolchain that provides its `tool`. |
| `init` | Prints the template with `repo` filled in. With `--apply` it writes `.agent-configs/specs.toml`, and only when that file does not exist. |
| `block` | Renders the managed section from the registry: the agent loop, a table of the entries that run (id, tool, status, gate), the planned entries, and a pointer to this repository's `integrations/verification/`, plus `skills/` when the installed CI Agent Sync carries it. It prints the section by default; `--check` exits non-zero when a file is out of date, and `--apply` writes. |
| `schema` | Prints the JSON Schema generated from `src/spec-registry.ts`. `--write` regenerates the committed file and `--check` fails when it differs. |

`validate` and `check` warn when the `requires` of an entry that is not
`planned` names no toolchain that provides its `tool` (`tool = "storybook"`
without `storybook`, say), because then the tool is not probed before the check
runs.

The spec kit adds `stories`, `gen`, `traces`, `index`, `model`, `always`, `sometimes`,
`proof`, `verify`, `review` and `accept`; [spec-format.md](spec-format.md) describes
them. `check` also reports an acceptance (`.agent-configs/acceptance/<id>.json`) whose
files changed since it was recorded: an error for a required entry, a warning otherwise.
With `--frozen` a stale acceptance is an error whatever the gate, and so is a frontmatter
spec that was never accepted (a `planned` one has nothing to accept). `status` and both
consoles count such specs under Sign off as "not accepted" and ask for their acceptance,
which only a terminal records: `agentctl spec accept --only ID --apply`.

When the repository has literate specs (`spec/**/*.md`), `check` also reports
ten stages (model, always, sometimes, replay, types, proof, tests, traces,
explore, review), lists each failing rule under its stage, and ends with a
`next:` line that names the one thing to do first: a registry error, then the
first failing stage's fix, then the first warning's, then a toolchain to
install, then a first spec. A run with skipped stages says so and is never
called passing; then comes the hardening loop (`bug-review`, `make-it-secure`,
`make-it-faster`, `make-it-better`, `make-it-complete`). With `--frozen`, for CI,
a spec change that has not been signed off is an error instead of a warning, and
so is a stage skipped because its tool is missing, such as model, always and
sometimes without Quint. Replay, proof and explore, which this check never runs,
stay skipped. The
console's Run check button runs the same check in any checkout, shows the
`next:` step in the Activity drawer, and asks for a first spec when a checkout
has none.

A stage passes only on what it ran:

| Stage | What runs |
| --- | --- |
| model | Quint typechecks each spec's module and reads each definition's types. An invariant, goal, event, guard or `initial` they show and the check does not read, such as one declared with a plain `def`, is an error. Types left out show an event only over a record, tuple or sum state, where no event, guard, `initial` or other helper names it (a rule, a law or a helper only they use does not count) or a guard `can<Event>` is written for it; any other is read as a helper ([spec-format.md](spec-format.md)). Skipped without Quint, or when no spec has Quint. |
| always, sometimes | Quint simulates each `always*` invariant and `sometimes*` goal on the whole model, 200 samples of up to 10 steps. The step picks each `int` from -1, 0, 1 and 5, and each `str` from `"a"`, `"b"` and up to ten other strings the spec writes, those it compares with `==` or `!=` first, so a guard that asks for a member of a set of names can pass. Skipped when there is none to run. A broken invariant or a run that takes no step is an error. A goal that no run reaches or that holds in the initial state, a run whose result Quint does not state, and an event no run fires are warnings; the rule of a goal that holds in the initial state reads unchecked. A module whose runs all stop at a goal is run once more to the end, so its events are counted and one that takes no step is still an error. When Quint prints no witness counts, the reason says events were not counted. `step*`, `leadsTo*`, `law*` and `refines*` rules, and invariants or goals over more than the state, are listed and not run. |
| tests | The citations in the test files: one of a spec file that does not exist, or of a heading its spec does not have at any `#` level, is an error; each further heading quoted after the first, after a comma or "and", is checked too, unless the quoted list runs on into a sentence, as in `"x" and "y" are the inputs`; an aside after it, in brackets or after a dash, does not count as one. A test cites a spec only by a rule or heading after its file, as `// spec/<area>/index.md, "<rule>"`; a comment that names the file alone, as in `see spec/<area>/index.md`, cites nothing and is a warning (`tests.<file>`) that says what to write. No test is run. |
| traces | Each `test/traces/*.jsonl` file is well formed; one with no step after its initial state is a warning. Each event is compared by name, `"event": "<name>"` or the `"type"` of `"event": { "type": "<name>", ... }`, with the transitions of the specs: one that no spec has is a warning (`traces.<file>`). An event with no name, or a trace in a repository with no literate spec, is not compared, and the reason says so. No state is compared with the model. A trace reached through a link that leads out of the repository, into `.git` or nowhere is not read, which is a warning. |
| review | The specs against `<repo>/spec/lock.json`, each rule with the definitions its names stand for: its own module's, else those its module imports. A name two definitions could stand for counts both and is a warning (`review.ambiguous.<file>.<name>`). |
| replay, types, proof, explore | Nothing: each is skipped with its reason. The check replays no trace against the code, and runs no `tsc`, proof or exploration. |

A spec whose `always*` or `sometimes*` rules over the state cannot run on its
whole model, with no `pure val initial`, no transition or a transition
parameter the step cannot pick, warns on that stage and names what is missing.
Each transition the step leaves out for a parameter it cannot pick is also an
`event.*` warning that names the parameter, whatever rules its spec has. When
the model still steps without it and the always stage does not name the spec,
as in a spec with goals and no invariants, the sometimes stage warns that the
event is left out of every run.
A rule that takes nothing needs no step, so a spec without a state machine runs
it by itself, beside any rules over the state it cannot run: a true one holds, a
false invariant is an error and a false goal is not reached. Both are named
false without a step, and their fix is to the definition, since no transition
can change them. One that reads a `const` with no value cannot run there, which
is a warning that names the constant.

Each `check` appends a `check.started` line to the run log before it starts and
a `check.finished` line, with its status, stages and `next:` step, when it ends,
so an open console shows a check started in a terminal while it runs (see
[Live updates](agent-atlas.md#live-updates)). The log is `runs.jsonl` in
`$CI_AGENT_SYNC_STATE`, else `$XDG_STATE_HOME/ci-agent-sync`, else
`~/.local/state/ci-agent-sync`. Ctrl-C, or a check that ends before it
finishes, records the run as stopped. A log that cannot be written changes
neither the result nor the output.

Every command takes `--json` and prints the standard envelope,
`{schema_version, summary, checks}`, where each check has an `id`, a `status`
(`ok`, `warn`, `error`, `info`, `skipped` or `not-installed`) and a `detail`.
`check` adds the entry, its gate, the command, the duration and the exit code,
plus a `selection` object. The exit code is 1 when any check is an error, and 2
for a usage error.

The managed section sits between `<!-- agent-sync:specs:begin -->` and
`<!-- agent-sync:specs:end -->`. `block --apply` updates both `AGENTS.md` and
`CLAUDE.md` when they exist, creates `AGENTS.md` when neither does, appends the
section when a file has no markers, and changes nothing outside them.

## Where a repository stands

`agentctl status` reads one repository and says where it stands in three steps,
Write, Check and Sign off, with four counts, the problems and the next step:

```sh
./bin/agentctl status --repo ../demo-notes
```

```text
demo-notes  ~/devel/ci/demo-notes

  ✓ Write     1 spec, 6 rules
  ✓ Check     6 of 6 rules hold
  ● Sign off  9 changes waiting

  Rules     6 of 6 hold · 2 by definition
  Stories   2 of 2 tested
  Sign-off  9 changes waiting · Never signed off
  Notes     1 open on the prototype · 1 done

  Last check 4 min ago in the console: 4 passed · 1 warning · 5 skipped

Next: Review 9 changes
  Read each change, then sign off.
  cd ~/devel/ci/demo-notes && agentctl review
```

A repository with nothing yet starts where `spec check` does, with the registry
(`agentctl spec init --apply`), then a first spec (`agentctl spec new --name <area> --apply`).
A registry whose entries are all planned, as `spec init` writes it, still waits for a spec.

Nothing runs. The status comes from the literate specs and their review ledger,
the run log that checks write (from a terminal or the console), the test files
that cite the rules, the prototype notes and the registry. A rule counted "by
definition" holds because its model typechecks, not because a run found it true.
A stage the last check failed or warned on is a problem unless a rule's problem
already says it, so a warning alone reads as Failing in `status` and both
consoles although the check exited 0; review's changes wait under Sign off and a
tests warning shows as untested stories instead. Changes waiting for sign-off
come before untested stories, because the frozen check CI runs fails on them, and so
do frontmatter specs no acceptance covers.
An advisory registry entry that failed or did not run is a problem as well,
though it did not fail the check. A skipped stage is not a pass:
with one skipped, the best a repository shows is "No failures", never "All
green". For citations it reads at most 20,000 test files, those under `test/`
and `tests/` first; when some are left unread it says how many it read and asks
for no missing citation. A check vouches only for what it ran: once a spec's
Quint changes, or a spec appears, its rules read unchecked until the next check,
though a rule it found broken stays a problem from before the change. A terminal
check of part of the registry (`--only`, `--tool` or `--changed-from`) updates
the entries it ran: a failure shows until a later check of that entry passes,
and the other entries keep their last result. A failed check that records
nothing to fix says that it failed, and never reads as passed.

| Command | What it does |
| --- | --- |
| `agentctl status [--repo DIR] [--json]` | The status of DIR, by default the current folder. It exits 0 whatever the state is, 1 when DIR is not a folder and 2 for a bad argument. `--json` prints the payload the console's `/api/console/status` route answers ([What the browser can see](agent-atlas.md#what-the-browser-can-see)). |
| `agentctl setup [--repo DIR] [--json]` | The setup checklist: the verification tools on this machine, then your agents and the CI check in the repository, both optional. It runs version commands only and writes nothing; each open step names the command that does it. Until the repository has a registry and a spec the check can run, the CI check names those commands instead and is not counted as done. The exit codes are those of `status`. |
| `agentctl review [--repo DIR] [--only IDS] [--json]` | `spec review`: what waits for sign-off, with literate specs, `//@` contracts and removed spec files. |
| `agentctl accept [--repo DIR] [--only IDS] [--apply] [--unproved UNIT=REASON] [--json]` | `spec accept`. Without `--apply` it changes nothing. For literate specs and `//@` contracts it runs the check, refuses while a stage fails and names the stages it skipped or warned about and the rules it did not run; with `--apply` it records the specs and contracts in `<repo>/spec/lock.json`. Each `--unproved <file>#<function>=<reason>`, or `<file>=<reason>` for every contract in the file, records an unproved exception; one that names no `//@` contract is refused. The exceptions already recorded stay, but one whose file or function is gone, which the check reports as an obsolete exception, is cleared and named. A frontmatter spec is named with `--only`. With no spec file and no change waiting, it says there is nothing to sign off yet and names what comes first: the registry when there is none, then a spec. |
| `agentctl open [--bind ADDRESS] [--port PORT]` | `atlas --open`: starts the loopback console and opens it in a browser. |

The package's `agent-sync` command is `agentctl` under another name, except
with no arguments: then it shows the status of the repository in the current
folder. In a checkout it is `./bin/agent-sync`. With arguments it passes them on,
so `agent-sync store …` still reaches the store commands. `agentctl` with no
arguments prints its usage, as before.

## Gates

| Status | Runs | A failure is |
| --- | --- | --- |
| `planned` | Never | Reported as skipped, never as ok |
| `draft` | Yes | A warning |
| `checked`, `conformance` with `gate = "advisory"` | Yes | A warning |
| `checked`, `conformance` with `gate = "required"` | Yes | An error, which fails the command |

- A check that cannot find a required toolchain does not run. That is an error
  for a required entry and a warning for an advisory one.
- A skipped check is not a pass. `check` never reports a planned, filtered or
  unrun entry as ok.
- A warning does not fail the command, and it is not a pass either. When no
  stage failed, `check` names the first advisory entry that failed or did not
  run as its `next:` step. The run log keeps each entry's gate. `agentctl
  status` and both consoles list each such entry as a problem until it passes.
- A timeout, an output over 8 MB, or a program that cannot start counts as a
  failure.
- A check runs with stdin closed, so it cannot wait for input. A tool that asks
  a question reads end of file instead, and some tools then exit 0 having
  checked nothing (see [Exit 0 is not evidence](#exit-0-is-not-evidence)).
- Pre-push checks stay within about two minutes: typecheck and a bounded
  simulation for Quint, proofs on changed files for LemmaScript and Dafny, the
  stories a change touches. Apalache verification, full story runs and Bombadil
  exploration belong on a dispatch-only workflow or a nightly local run.
- An entry moves from advisory to required after two weeks green on the
  default branch, with the owner's review.

## The policy

`integrations/verification/policy.yaml` holds the rules every harness follows.

| Change class | Tools | Evidence |
| --- | --- | --- |
| Protocol or state machine | `quint` | A model with named invariants and one observation (a reachability witness) per invariant; `quint typecheck`, `quint test` and a bounded `quint run` |
| Pure decision core | `lemmascript`, `dafny` | Contracts with `unread-annotations` set to `error` and a nonzero verification-condition count, or a Dafny reference model |
| Data contract or agent step | `effect-schema`, `property` | A schema with path-exact errors, a generated JSON Schema with a drift check, and round-trip property tests |
| UI component | `storybook` | A story per state, a play function per interaction, axe at `error` |
| UI flow | `bombadil` | A property suite against a stubbed API, with virtual time and a bounded witness |
| Doc claim | none | The claim cites a spec id, a claim id or a test |

It also sets the evidence rules (a skipped check is not a pass; every run
records its seed, bound or depth; a counterexample becomes a regression test
before the fix; an exit code alone is not evidence; a check never waits for
input), the escape hatches an agent's change never adds without the
owner's review (`assume`, axioms, `havoc`, `{:verify false}`, a deleted
invariant, a lowered bound, a gate downgrade), the confidentiality rule, and the
cost rule: no new automatic CI trigger without an owner decision, and local
checks first. `agentctl validate` fails if the policy names a tool, kind, gate
or status that the registry and the toolchains do not know.

## Toolchains

| Id | Ring | Version | Checks |
| --- | --- | --- | --- |
| `node` | adopt | 22.6.0 or later | runtime |
| `java` | trial | 21 or later | runtime for `quint verify` |
| `chromium` | trial | any | runtime for Bombadil |
| `quint` | trial | 0.34.0 (Apalache 0.62.4) | `quint` |
| `effect` | trial | 4.1.6 | `effect-schema`, `property` |
| `lemmascript` | trial | 0.6.14 | `lemmascript` |
| `dafny` | trial | 4.11.0 | `dafny` |
| `storybook` | trial | 10.6.9 | `storybook` |
| `bombadil` | trial | 0.8.0 | `bombadil` |
| `vibelang` | hold | not installed | nothing |

Each entry in `toolchains.yaml` gives the install channels with the npm
integrity or the sha256 of each release asset, the probe, the environment
(`QUINT_HOME`, `STORYBOOK_DISABLE_TELEMETRY=1`), prerequisites, the licence, the
upstream AI docs and skills, what the tool is not for (`not_for`), and the traps
found when the tool was tried. Three to know first:

- Concurrent `quint verify` runs share Apalache's server on port 8822 and break
  each other. Give every run its own `--server-endpoint=localhost:<port>`.
- Quint downloads its evaluator and the Apalache archive on first use without
  checking a checksum. Pre-seed `QUINT_HOME` from the checksummed archives.
- LemmaScript passes a misspelled annotation silently unless `lemmascript.json`
  sets `unread-annotations` to `error`.

A probe either reads a package or runs a command. A package probe
(`probe: { package: storybook }`) reads the version from the package's
`package.json` and runs nothing. It suits an npm tool whose CLI is slow or can
download to answer `--version`: in 10.6.9, `storybook --version` hands off to
`pnpm dlx @storybook/cli@10.6.9` (or `npx`), which installs about 200 packages
once its cache has expired. Storybook, LemmaScript and Effect use package
probes. The other tools run a command: Quint and Bombadil also install as
standalone binaries on `PATH` and answer `--version` without downloading, and
for Bombadil the command shows that its bundled binary runs on the platform.

`check` looks for an entry's toolchains in `node_modules` (in
`node_modules/.bin` for a command) in the entry's `workdir`, then in the
directory of each `artefacts` and `covers` path, each walking up to the
repository root, then at the root. A command not found there is looked up on
`PATH`. So a tool installed in a workspace package, such as
`apps/web/node_modules`, is found for the entries whose files live there. A
path that is a directory counts from itself, and a glob from the part before
its first wildcard. The lookup never leaves the repository: it stops at the
root and skips a directory that a symlink takes outside it. `toolchains` has no
entry, so it looks at the root only. Neither looks for Dafny in the repository
or on `PATH`: an entry that requires `dafny` finds the recorded install that
`spec proof` runs, or reports why there is none.

A repository that uses Yarn Plug'n'Play has no `node_modules`, so its npm tools
are reported as not installed, with a note, and `check` does not run the
entries that require them. Run those checks with `yarn` directly until probes
can read Plug'n'Play installs.

### Installing the toolchains on a machine

`scripts/setup-toolchains.sh` installs Quint, Dafny and Bombadil from the GitHub
release assets that `toolchains.yaml` pins, so `agentctl spec check` and the
spec pipeline run them instead of skipping. It takes every version, URL and
sha256 from `toolchains.yaml`, which `scripts/toolchain-pins.mjs` reads with the
repository's `yaml` package, so run `npm ci` first.

```sh
./scripts/setup-toolchains.sh status            # read-only: pins, cache, wrappers, PATH
./scripts/setup-toolchains.sh install           # the plan: assets, URLs, sha256s, folders
./scripts/setup-toolchains.sh install --apply   # download, check and install
./scripts/setup-toolchains.sh verify            # read-only: is the install as recorded?
```

`--tool quint`, `--tool dafny` or `--tool bombadil` (repeatable) limits a run
to those tools. `agentctl spec toolchains` names the script when one of the
three is missing and has a pinned release asset for this platform.

What it installs:

- Quint 0.34.0, the standalone binary. Its version folder is the `QUINT_HOME`
  the wrapper sets, pre-seeded with Apalache 0.62.4 and the Quint Rust
  evaluator 0.8.0 from their checksummed archives, so Quint finds them there
  instead of downloading unchecked copies on first use.
- Dafny 4.11.0, the release zip, which bundles Z3.
- Bombadil 0.8.0, the standalone binary.

On macOS arm64 that is about 360 MB to download (Apalache alone is 192 MB) and
about 430 MB on disk. Dafny publishes no Linux arm64 zip and Bombadil no Intel
macOS binary, so on those platforms the plan skips the tool and prints the other
install channel `toolchains.yaml` lists, with its note: `dotnet tool install
dafny`, which needs .NET 8 and a separate Z3, or Bombadil's npm package, which
has no Intel macOS binary either. The script installs neither Java 21, which
`quint verify` needs, nor Chromium, which Bombadil drives.

Where it puts them:

```text
~/.cache/ci-agent-sync/toolchains/       CI_AGENT_SYNC_TOOLCHAINS moves it
  quint/0.34.0/                          QUINT_HOME for the quint wrapper
    bin/quint
    apalache-dist-0.62.4/apalache/bin/apalache-mc
    rust-evaluator-v0.8.0/quint_evaluator
    .ci-agent-sync-install               the install record
  dafny/4.11.0/dafny/dafny
  bombadil/0.8.0/bin/bombadil
~/.local/bin/quint, dafny, bombadil      CI_AGENT_SYNC_BIN_DIR moves them
```

Checksums come first. `install --apply` downloads every asset of the selected
tools and checks each against its pinned sha256 before anything is unpacked,
moved or run. On a mismatch it deletes the download and stops, naming the asset,
the expected sha256 and the one it got, and nothing is installed. curl runs
over https only, redirects included, with `--fail`, connect and total timeouts
and retries, and ignores `~/.curlrc`. An archive is unpacked only when it
holds nothing but files and folders, each with a relative path and no `..`
part: one with a link, a special file, an absolute path or `..` is refused
before it is unpacked. Each tool is unpacked into a temp folder beside its cache
folder, all of them before the first is renamed into place. A run that fails or
is stopped puts back any folder it had moved aside, so each tool is left as its
previous install or its complete new one. The pins helper refuses a floating
tag such as `latest`, a tag that does not name the pinned version, a URL that
is not `https://github.com/`, and a sha256 that is not 64 lowercase hex digits.

Each version folder holds an install record, `.ci-agent-sync-install`: the
assets with their URL and sha256, and the sha256 of every file installed.
`verify` checks every file against the record, the record against the current
pins, and each wrapper against the one the script writes, its mode included,
and exits 1 on any difference. It also fails when a wrapper the script wrote
runs a version folder that is gone or has no install record, and it runs a
wrapper, to read the version it reports, only when the files that wrapper runs
passed their checks. `install --apply` keeps a folder that matches its record
and installs again over one of its own that does not. A new pin installs beside
the old version folder and moves the wrapper to it; delete the old folder
yourself.

Each wrapper is a POSIX `sh` script, mode 0755, with a comment that marks it as
this script's. It runs the cached binary with the arguments it was given. The
quint wrapper sets `QUINT_HOME` to its version folder only when `QUINT_HOME` is
unset, so a value you set wins. The dafny wrapper sets
`DOTNET_CLI_TELEMETRY_OPTOUT=1`. `install --apply` rewrites a wrapper of its own
whose text or mode has changed. The script edits no shell startup file: when
the wrapper folder is not on `PATH`, it prints the `export PATH=...` line to add.
It never asks for root.

The script does not overwrite what it did not write. A wrapper without its
marker, a symlink in a wrapper's place, or a cache folder without an install
record (one unpacked by hand, say) stops the run before anything downloads.
`--replace` swaps them out, and only after the new downloads are checked. It
replaces a link itself and leaves what the link pointed to alone.

The downloads can take many minutes, and something else may write to the cache
or the wrapper folder meanwhile. `install --apply` holds a lock, the folder
`.setup-toolchains.lock` in the cache, from before its plan to its end, so two
installs never run at once. The lock keeps out only this script, so after the
downloads, right before its first change, the run looks at every wrapper and
version folder again: one that appeared, or lost the script's marker or install
record, is refused the same way, and nothing is changed. It looks once more
right before each swap, and puts a wrapper where there was none with `ln`,
which fails if something got there first.

`CI_AGENT_SYNC_TOOLCHAINS_FILE` points the script at another pins file and
`CI_AGENT_SYNC_PLATFORM` (`darwin-arm64`, `darwin-x64`, `linux-x64` or
`linux-arm64`) overrides the detected platform. The tests use both, with a
temp `HOME`, cache and wrapper folder.

LemmaScript is not installed by the script. It installs only as an exact-pinned
devDependency of the repository that uses it
(`npm install --save-dev --save-exact --ignore-scripts lemmascript@0.6.14`), so
its lockfile pins what it pulls in. `status` shows whether this checkout's
`package.json` pins it exactly and what `node_modules` holds.

To remove everything the script installed, delete the wrappers that carry its
marker and every version folder that holds its install record, then the tool
folders left empty. The lines run in `sh`, whichever shell you paste them into,
so they behave the same from bash, zsh or dash:

```sh
sh <<'EOF'
cache="${CI_AGENT_SYNC_TOOLCHAINS:-$HOME/.cache/ci-agent-sync/toolchains}"
bin="${CI_AGENT_SYNC_BIN_DIR:-$HOME/.local/bin}"
marker="Installed by CI-Agent-Sync scripts/setup-toolchains.sh"
for tool in quint dafny bombadil; do
  if [ -f "$bin/$tool" ] && [ ! -L "$bin/$tool" ] && grep -qs "$marker" "$bin/$tool"; then
    rm -f "$bin/$tool"
  fi
  for dir in "$cache/$tool"/*; do
    if [ -d "$dir" ] && [ ! -L "$dir" ] && grep -qs "$marker" "$dir/.ci-agent-sync-install"; then
      rm -rf "$dir"
    fi
  done
  rmdir "$cache/$tool" 2>/dev/null || true
done
rmdir "$cache" 2>/dev/null || true
EOF
```

A version folder without an install record, such as one unpacked by hand, is
left in place, and so is a temp folder that a stopped install left behind.
`status` lists both; delete them yourself if you no longer want them.

### The Dafny that `spec proof` runs

`spec check` runs no proof; it uses the same lookup to say whether this Dafny is
installed. Only the release `toolchains.yaml` pins, from a version folder whose install
record (`.ci-agent-sync-install`) names that release asset and the sha256 of
every file, as the one the script above writes does. Each lookup hashes the files
again: a changed, added, missing or linked file makes the folder unusable. The
folder is `dafny/4.11.0` in the tool cache (`CI_AGENT_SYNC_TOOLCHAINS`, by
default `~/.cache/ci-agent-sync/toolchains`), and `DAFNY` may name the
`dafny/dafny` of another recorded install. Both must be absolute paths. A Dafny
on `PATH`, in a repository's `node_modules` or in a folder without a record is
not run. `agentctl spec toolchains` and the `requires` of a registry entry probe
the same install, and `npm run spec:containment` proves this repository's path
containment with it. Another registry entry's own command still runs the
`dafny` it finds on `PATH`. CI installs it with `.github/scripts/install-dafny.sh`, which
writes the same kind of record. Like the script above, it unpacks the zip only
when it holds nothing but files and folders inside its own folder, and it runs
Dafny only after this lookup accepts the install. Neither script covers Windows
yet, so `spec proof` does not run there.

### Exit 0 is not evidence

Some runs exit 0 having checked less than they seem. On Quint 0.34.0:

- `--seed` drops the default `--max-samples` from 10000 to 1, so a seeded
  `quint run` checks one trace.
- `quint verify --temporal` on the default Apalache backend stops at a y/N
  prompt. With stdin closed, as under `agentctl spec check`, it exits 0 having
  checked nothing, even on a violating spec.
- Apalache can swallow an exception while it reports a violation, then exit 0
  with no result line
  ([quint-co/quint#2074](https://github.com/quint-co/quint/issues/2074)).
- The TLC route can check a different model after a name collision and report
  a false pass ([quint-co/quint#2072](https://github.com/quint-co/quint/issues/2072)).
- Neither model checker reports deadlocks.

So a gate script passes explicit sample counts (`--max-samples` whenever it
passes `--seed`), checks temporal and action properties with `--backend tlc`,
requires the tool's result line in the output, checks that the runs took steps
(a model whose events are never enabled passes every invariant in its initial
state), keeps a planted-bug variant that must fail, and treats any exit code it
does not expect as a failure. For the models of `spec/**/*.md`, the spec kit's
verbs do the first four ([spec-format.md](spec-format.md#the-loop-check-review-accept)).
A protocol model also gets a progress test. Bombadil 0.8.0 needs the same care: a
usage error and a violation both exit 2.

## Replaying Quint traces

`src/itf.ts` decodes the ITF traces that `quint run --mbt --out-itf` writes, so a
TypeScript test can drive the implementation through the same steps:

```ts
import { readFileSync } from "node:fs";
import { itfAction, itfPicks, parseItfTrace } from "./itf.ts";

const trace = parseItfTrace(readFileSync("traces/run-0.itf.json", "utf8"));
for (const state of trace.states.slice(1)) {
  const action = itfAction(state); // mbt::actionTaken
  const picks = itfPicks(state);   // mbt::nondetPicks, with Some(x) as x and None as undefined
  // apply `action` with `picks` to the implementation, then compare it with `state`
}
```

`#bigint` decodes to `bigint`, `#set` to `Set`, `#map` to `Map` and `#tup` to an
array; `#unserializable` is an error. Generated traces are gitignored; keep a
hand-written fixture under `src/fixtures/` when a test needs one.

The npm package ships only the compiled `dist/itf.js`, with no type
declarations, so it is not an importable library. To replay traces in another
repository, copy `src/itf.ts` into its test helpers. It has no dependencies and
uses only erasable TypeScript, so Node's type stripping runs it as it is. With the
spec kit, `agentctl spec gen` writes that copy as `<gen_dir>/itf.ts`, next to a
generated `<id>.replay.ts` that maps each step to an event and compares every state
([spec-gen.md](spec-gen.md#replay)). Commit the traces that `agentctl spec traces`
writes when the tests should replay them without Quint.

## Opting a repository in

1. Start a registry: `./bin/agentctl spec init --repo ../Some-Repo --apply`, then
   replace the example entry. A repository with nothing checked yet lists
   `planned` entries, so the next agent knows what to model first.
2. Validate it: `./bin/agentctl spec validate --repo ../Some-Repo`.
3. Add the managed section: `./bin/agentctl spec block --repo ../Some-Repo --apply`.
   Run `--check` in a gate to catch drift.
4. Optionally receive the policy, the toolchains, the JSON Schema and the
   template: add `verification` to `groups` in
   `../Some-Repo/.agent-configs/sync.yml`, then run `./bin/agentctl sync` and
   review the plan before `--apply`. The files land in
   `../Some-Repo/.agent-configs/verification/`. The sync never writes the
   target's own `.agent-configs/specs.toml`.
5. Link this store's skills into the repo instead of copying them:
   `agentctl skills link --repo ../Some-Repo --apply`. Claude, Codex, and
   Cursor then read the checkout. `agentctl skills status --repo ../Some-Repo`
   reports a missing link or a link that points somewhere else.
6. Add the frozen check to CI: `./bin/agentctl ci init --repo ../Some-Repo --apply`
   (see [The frozen check in CI](#the-frozen-check-in-ci)).

This repository keeps its own registry in `.agent-configs/specs.toml`.

## The frozen check in CI

`./bin/agentctl ci init --repo ../Some-Repo` plans `../Some-Repo/.github/workflows/spec-check.yml`
from `integrations/ci/spec-check.yml`; `--apply` writes it and records its sha256 in
`../Some-Repo/.agent-configs/managed.json`. Commit the two together. The workflow installs Quint,
its evaluator, Apalache, LemmaScript, Bombadil and Dafny at the versions `toolchains.yaml` pins
(checking the npm integrity and the sha256 of the evaluator and of Apalache, with install
scripts off), and Java 21 (Temurin), so TLC checks the `step` and `leadsTo` rules there too. It
sets `QUINT_HOME` to the folder it seeded the evaluator and Apalache in. It installs what the
repository locks, each lockfile frozen and install scripts off: npm, pnpm, Yarn or Bun (the
`packageManager` field in `package.json` chooses when there are lockfiles for more than one,
and stops the job unless it reads `<name>@<version>`; pnpm and Yarn come through corepack, Bun
through its pinned setup action, the latest Bun when there is no `packageManager` field), the
crates in `Cargo.lock`, and `<repo>/spec/package-lock.json` when the specs keep their own tools.
It then fetches CI Agent Sync at a pinned commit on `main` (the tests check it is there, so it
stays fetchable) and runs `spec check --repo . --frozen`. Its
actions are pinned to full commits, it reads no secrets, and it can only read the
repository's contents.

The one exception is a repository that installs from GitHub Packages: one whose `.npmrc`,
`.yarnrc.yml`, `.yarnrc` or `bunfig.toml` names `npm.pkg.github.com`. Its workflow asks for
`packages: read` as well, and its install step alone gets the job's own token as
`NODE_AUTH_TOKEN`. npm, pnpm and Yarn 1 read that token through a user config the step writes
outside the checkout, as `actions/setup-node` does, which names the variable rather than its
value. Yarn 2 and later, and Bun, read it only where `.yarnrc.yml` or `bunfig.toml` names
`NODE_AUTH_TOKEN`, and `ci init` says when one of them does not. `ci init` reads those files each
time it plans, so the workflow follows them, and `github_packages` in its `--json` lists the
files that name the registry.

The workflow sets up Node 22 unless the repository names its own Node at its root. `ci init`
reads `.node-version`, or `.nvmrc` when there is no `.node-version`, and takes the file's first
line that is not blank, trimmed, with an optional leading `v`. White space around the version
counts only when no other line follows, because `actions/setup-node` reads the first line that
holds a version alone, or else the whole file, trimmed. When that line is a plain version such
as `26.13.1`, `24.11` or `24`, at 22.6.0 or later, the setup-node step reads the Node version
from that file (`node-version-file`) instead of `node-version: "22"`, and that is the only line
that changes. 22.6.0 is the oldest Node the spec check runs on: the workflow starts agentctl
with type stripping (`node --experimental-strip-types`), which Node 22.6.0 was the first to
have, and it is the minimum `toolchains.yaml` gives for `node`. A minor or patch left out
counts as the newest release, as `actions/setup-node` installs it, so `22` is used and `22.5`
is not. An alias (`lts/*`, `lts/<name>`, `node`, `latest`), a range, an older release, an empty
file, a comment on the first line, or a padded version with more lines after it keeps Node 22,
and `ci init` says why in its next steps. A file that is a link leading out of the repository,
or that cannot be read, counts as absent. Like the GitHub Packages variant, this is read each
time `ci init` or `skills upgrade` plans and is not recorded, and `node_version_file` in
`ci init --json` names the file, or is null. The workflow reads the file on every run, so a new
version there needs no new workflow. When the file stops naming a Node the check runs on, the
next `ci init --apply` or `skills upgrade --apply` writes `node-version: "22"` back.

Node 25 and later ship without Corepack, which the install step uses for pnpm and Yarn. For a
repository that installs with either, one with `pnpm-lock.yaml` or `yarn.lock` at its root,
`corepack enable` there relies on a Corepack from elsewhere on the runner's PATH, so check the
first run. `ci init` says so in its next steps when the file it uses names Node 25 or later and
one of those lockfiles is there.

The check needs a registry and a spec it can run first: without a registry it fails on every
run, and with planned entries alone it has nothing to run. Until then `ci init` says so before
its other next steps (`waits_for` in its `--json`), and `agentctl setup` names those commands
in place of the CI step's own and does not count that step as done.

A fresh project fails the frozen check until a person has read the review
(`agentctl spec review --repo .`), signed off with `agentctl spec accept --repo . --apply`
and committed `<repo>/spec/lock.json`. Each frontmatter spec needs its own acceptance,
`agentctl spec accept --repo . --only ID --apply`, committed the same way: one never
accepted, or changed since, fails the frozen check too. Agents never sign off. A stage
skipped because its tool is missing fails the frozen check, and a sign-off refuses to
record it. Other skipped stages do not fail it: `replay`, `proof`, and `explore` are skipped
on purpose by `spec check`, so a green frozen run is not a proof and not a trace
replay. Read which stages ran ([what each stage runs](#commands)).

A required `tool = "quint"` entry names `max_steps` and `seed`. `spec check`
runs `quint typecheck`, a seeded `quint run`, and `quint verify` at that bound
when the entry has a `.qnt` artefact. Any other entry gets the typecheck and the
seeded run, reported as warnings when they fail; `quint verify`, which needs Java 21
and can take minutes, runs for a required entry only. `--save-counterexample` writes a failing
run to `test/traces/<id>/`; the next check fails if that file is removed. The
files are written as spec files are, never through a symbolic link, and a
record that resolves outside the repository is not read.
`fail_uncovered = true` in the registry, or `--fail-uncovered`, fails
`--changed-from` when a changed file matches no entry. A planned entry still
covers the paths it names.

For the org, start with Companion Hub, Companion Memory, and one lifecycle
those two share. Those registries set `fail_uncovered = true`. Their skills
come from one commit of this store (`agentctl skills link`), not a vendored
copy. LemmaScript stays on the small pure functions that already opt into it.
It is not the gate for those three repositories.

The workflow starts only by hand (`workflow_dispatch`), because the cost rule leaves
automatic triggers to the owner. `ci init --triggers pr --apply` adds pull requests and
pushes to the default branch, the one `origin/HEAD` names (`main` without it; `--branch NAME`
names another, and later runs keep the branch the workflow has); `--triggers manual` takes
them away again. Either way the file stays
managed: `ci init --apply` and `agentctl skills upgrade --repo . --apply` replace it with
a newer template only while it still matches the recorded sha256. Once someone edits it,
it is kept, and `--diff` shows what the newer template would change. Every blueprint
(`agentctl new`) ships with the workflow and its manifest.

## Safety boundary

- Nothing in the repository is written without `--apply` or `--write`, except by
  `spec gen` and `spec traces`, whose job is to write generated files: `gen` replaces
  only a file that is absent or carries the generated header, and writes a spec's
  outputs all or none, and `traces` replaces only the traces its previous manifest
  lists. `init` never overwrites a registry, and `block` and `index` change only the
  text between their markers.
- Writes stay inside the repository: a path that leaves it through `..` or a
  symlink is refused. `gen` and `traces` resolve every file before they write, then
  write under a temporary name and rename it into place, so a symlink is replaced,
  never written through. `index` and `accept` also write under a temporary name,
  and replace the registry or an acceptance record only when it is a regular file
  whose path in `.agent-configs/` has no symlink in it. The writes outside the
  repository are the report a kit verb writes to a new file in the directory that
  `AGENT_SYNC_SPEC_REPORTS` names (`spec accept` sets it to a temporary directory),
  and the two lines each `check` appends to the run log, a file only its owner can
  read.
- Checks run without a shell and with stdin closed, in their own process
  group, with the entry's timeout and an output cap. A process that leaves the
  group and keeps the output open does not hold up the result: a second after
  the check exits, or after its timeout, the rest of the group is stopped and
  the result is returned.
- A failing check's detail keeps the last 20 lines of its output (at most
  2,000 characters). Credentials become `[REDACTED]` and the text around them
  is kept: private key blocks; the password or a long token in a URL's userinfo;
  Bearer, Basic and token authorization values; GitHub, GitLab, Slack, Hugging
  Face and npm tokens; OpenAI-, Anthropic-, Google- and Stripe-style keys; AWS
  access key ids and JSON Web Tokens; values in cookie and API-key headers,
  secret-named environment variables, `--token`-style flags, URL query tokens and
  secret JSON fields; and the value after a key such as `token=` or `password:`.
  The redaction is best effort, so read the output before you paste it anywhere.
  Reports show the home directory as `~`, so a report pasted into a pull request
  does not carry a local user name.
- Probes have a short timeout, and the git reads behind `--changed-from` and the
  `covers` check run with `GIT_OPTIONAL_LOCKS=0`, so they never contend with
  other agents' checkouts.
- Models, proofs, tests and counterexamples that describe an unfixed security
  defect stay private until the fix is published. Fixtures are synthetic.
- **`agentctl spec studio`** opens the console on the repository's specs. It binds to
  `127.0.0.1`, answers only under its own host name, requires a same-origin request and
  the page token for anything that writes, and saves only `.md` files inside the
  configured `spec/` directory. Saving, new specs and sign-off write a regular file
  inside the real spec folder, never through a symbolic link or into a `.git` folder.
