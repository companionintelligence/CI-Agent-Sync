# Spec format

A spec is a Markdown file under `spec/` that holds user stories and named rules, with
a Quint model next to it that the rules name. The files are written by hand, in an
editor or in Quint Studio, and reviewed like code. CI Agent Sync reads them, checks
the rules against the model, generates TypeScript from the model, and records when a
reviewer accepts a version. The generator and its outputs are in
[spec-gen.md](spec-gen.md); the registry the specs feed is in
[verification.md](verification.md).

```text
spec/door.md      stories and rules (this format)
spec/door.qnt     the Quint model the rules name
gen/door.ts       generated core: State, Event, one function per event, invariants
gen/door.*.ts     generated Effect adapter, React hook and trace replay
test/traces/door  ITF traces from `quint run --mbt`, replayed against the code
```

## A complete example

`<repo>/spec/door.md`:

```markdown
---
id: door
title: Door with a code lock and an opening counter
kind: state-machine
status: checked
gate: advisory
model: door.qnt
gen: [ts, effect, react]
covers: [gen/door.ts, gen/door.effect.ts, gen/door.react.ts]
docs: [docs/door.md]
target: KIT-DOOR-1
proof: true
owner: "@door-owner"
notes: A synthetic example. The counter never resets, so a door runs out of openings.
---

# Door

A door that a resident opens and closes, that can be locked with a code, and that
counts how often it was opened.

## Stories

- **S1** As a resident, I can open a closed door, and the counter goes up by one.
- **S2** As a resident, I can close an open door.
- **S3** As a resident, I can lock a closed door with one of the known codes, and
  unlock it again only with the same code.
- **S4** As the building manager, I know the door opens at most three times.

## Rules

- **always** `countBounded`: The counter stays between 0 and MAX_OPENINGS.
- **always** `codeKnown`: A locked door holds one of the known codes.
- **sometimes** `limitReached`: Some run uses up every opening.
- **sometimes** `lockedOnce`: Some run locks the door.
- **step** `openingsNeverDrop`: No step lowers the counter.
- **leadsTo** `lockedLeadsToClosed`: If steps keep happening, a locked door is closed again.
- **law** `remainingNonNegative`: Within the limit, the openings left are never negative.

## Notes

The lock checks the code in the event's guard, so the generated `lock` rejects an
unknown code at run time; the proof then covers every parameter value.
```

`<repo>/spec/door.qnt`:

```quint
module door {
  type Mode = Open | Closed | Locked(int)

  pure val MAX_OPENINGS: int = 3
  pure val CODES: Set[int] = Set(1, 2, 3)

  var mode: Mode
  var openings: int

  /// Openings left before the counter reaches its limit.
  pure def remaining(n: int): int = MAX_OPENINGS - n

  action init = all {
    mode' = Closed,
    openings' = 0,
  }

  action open = all {
    mode == Closed,
    remaining(openings) > 0,
    mode' = Open,
    openings' = openings + 1,
  }

  action close = all {
    mode == Open,
    mode' = Closed,
    openings' = openings,
  }

  action lock(code: int): bool = all {
    mode == Closed,
    CODES.contains(code),
    mode' = Locked(code),
    openings' = openings,
  }

  action unlock(code: int): bool = all {
    match mode {
      | Locked(c) => c == code
      | _ => false
    },
    mode' = Closed,
    openings' = openings,
  }

  action step = any {
    open,
    close,
    nondet code = CODES.oneOf()
    any { lock(code), unlock(code) },
  }

  invariant countBounded = openings >= 0 and openings <= MAX_OPENINGS

  val codeKnown = match mode {
    | Locked(c) => CODES.contains(c)
    | _ => true
  }

  observation limitReached = openings == MAX_OPENINGS

  val lockedOnce = match mode {
    | Locked(_) => true
    | _ => false
  }

  temporal openingsNeverDrop = always((next(openings) >= openings).orKeep(openings))

  temporal lockedLeadsToClosed = weakFair(step, (mode, openings)) implies leadsTo(lockedOnce, mode == Closed)

  pure def remainingNonNegative(n: int): bool = n <= MAX_OPENINGS implies remaining(n) >= 0
}
```

The same pair, with its generated files and traces, is the test fixture in
`src/fixtures/spec-kit/`.

## Frontmatter

The frontmatter is YAML between two `---` lines at the top of the file. Its schema is
an Effect Schema in `src/spec-format.ts`, next to the registry schema in
`src/spec-registry.ts`, and it uses the registry's vocabulary and path rules.

| Key | Rule |
| --- | --- |
| `id` | Kebab case. Unique among the repository's specs, and not used by a hand-written registry entry. Required. |
| `title` | One line. Required. |
| `kind` | A registry kind: `protocol`, `state-machine`, `invariant`, `algorithm`, `data-contract`, `ui-flow`, `component`, `agent-step` or `doc-claims`. Required. |
| `status` | `planned`, `draft`, `checked` or `conformance`, as in the registry. Required. |
| `gate` | `advisory` (the default) or `required`. `required` needs status `checked` or `conformance`. |
| `model` | The `.qnt` file, relative to the `.md`. It may not leave the repository. Required unless the status is `planned`. |
| `gen` | Outputs to generate: `ts`, `effect`, `react`, `vibe`. The default is `[ts]`, and a list that is not empty must include `ts`, because every other output imports the core. |
| `gen_dir` | Where generated files go, relative to the repository root. The default is `gen`. A monorepo can point it inside a package, such as `packages/door/src/gen`. |
| `traces` | Where `agentctl spec traces` writes ITF traces, relative to the repository root. The default is `test/traces/<id>`. |
| `covers` | Repo-relative paths or globs (`*`, `**`, `?`) of the code the spec constrains, as in the registry. |
| `docs` | Documents the spec backs: a repo path, or `<Repo>:<path>[#anchor]`. |
| `target` | An id from the planning catalogue, such as `AS-LEDGER-1`. |
| `proof` | `true` or `false` (the default): whether `<gen_dir>/<id>.ts` is proved with LemmaScript. |
| `check` | The registry check, as an argv. The default is `agentctl spec verify --only <id>`. |
| `timeout_seconds` | Seconds before the registry check is stopped, 1 to 86400. The default for the default check is 300, plus 120 per step or leadsTo rule and 600 with `proof: true`, so that `verify` reaches its own limits first; for a custom `check` it is the registry default, 300. |
| `owner` | Who reviews changes to the spec. |
| `notes` | Assumptions and limits. |

Unknown keys are errors, with a suggestion when a key is close to a known one
(`modle` suggests `model`).

## Body

After the frontmatter, an optional `# Title` and introduction, then these sections:

- `## Stories` (required): a list. Each item starts with a bold id such as `**S1**`,
  then the story. Ids are unique in the file. An item may wrap onto indented lines.
- `## Rules` (required unless the status is `planned`): a list. Each item is
  `` - **<kind>** `<name>`: <sentence> ``. The name is a Quint definition in the model,
  and names are unique in the file.
- `## Notes` (optional): free text.

Any other `##` section is an error, and so is a line in Stories or Rules that is not a
list item.

| Rule kind | What the model must define | Checked by |
| --- | --- | --- |
| `always` | A boolean `val`, a parameterless `def`, or an `invariant`, over state | `agentctl spec always`: a seeded `quint run --invariant` per rule |
| `sometimes` | A boolean `val`, a parameterless `def`, or an `observation`, over state | `agentctl spec sometimes`: a seeded `quint run --observation` per rule |
| `step` | A `temporal` definition that uses `next`, `orKeep` or `mustChange` (an action property) | `agentctl spec always`: `quint verify --backend tlc --temporal` |
| `leadsTo` | A `temporal` definition | `agentctl spec always`: `quint verify --backend tlc --temporal` |
| `law` | A `pure def` or `pure val` that returns a boolean | The LemmaScript proof when `proof: true` (the generated function ensures `true` for all inputs); a law without parameters also runs with `quint run --invariant` |

`agentctl spec stories` checks every rule against the model's definitions, by name and
by shape. A model `invariant` or `observation` that no rule names is reported as a
warning, because a property nobody reads is easy to drop by accident.

## Errors

Every problem in a file is reported in one pass, each at an exact path and line:

```text
spec/bad.md:2: frontmatter.id: Expected a kebab-case id such as action-ledger, got "Door_1"
spec/bad.md:6: frontmatter.gate: gate "required" needs status "checked" or "conformance", not "draft"
spec/bad.md:7: frontmatter.gen[1]: Expected "ts" | "effect" | "react" | "vibe", got "rust"
spec/bad.md:9: frontmatter.modle: unknown key "modle" (did you mean "model"?)
spec/bad.md:15: stories[0]: a story starts with a bold id such as **S1**, then its text
spec/bad.md:19: body: unknown section "## Rule" (did you mean "## Rules"?); a spec has ## Stories, ## Rules and optionally ## Notes
spec/bad.md:26: rules[0].kind: "invariant" is not a rule kind; use one of always, step, sometimes, leadsTo, law
```

Frontmatter problems come first, in field order, then body problems in line order.

## Checking a spec against its model

```sh
./bin/agentctl spec stories --repo .            # every spec/**/*.md
./bin/agentctl spec stories --repo . --only door --json
```

`stories` parses every spec, then reads each model through Quint's own JSON IR:
`quint typecheck --out` for the modules, the name table and the inferred types, and
`quint parse --source-map` for source positions. It runs Quint from the repository's
`node_modules/.bin`, then `PATH`, in a temporary directory, and fails with the install
command when it finds none. Each rule must name a definition of the right shape:

```text
spec/door.md:32: rules[0]: always rule "countBound" names nothing in spec/door.qnt (did you mean "countBounded"?)
spec/door.md:33: rules[1]: always rule "open" is an action; an always rule names a boolean val, a parameterless def or an invariant over state (spec/door.qnt:21:10)
spec/door.md:36: rules[4]: step rule "lockedLeadsToClosed" never refers to the next state (next, orKeep or mustChange); use a leadsTo rule, or an always rule for a state property (spec/door.qnt:73:12)
! door.model.countBounded: invariant countBounded (spec/door.qnt:57:13) is not named by any rule in spec/door.md
```

## Registry entries

`agentctl spec index --repo . --apply` writes one registry entry per spec into
`.agent-configs/specs.toml`, between `# agent-sync:spec-index:begin` and
`# agent-sync:spec-index:end`. Hand-written entries outside the markers are never
changed, and the result must decode before anything is written. `--check` fails when the
region is out of date; without a flag the region is printed. The registry must exist
first (`agentctl spec init --apply`).

| Entry field | From |
| --- | --- |
| `id`, `title`, `kind`, `status`, `gate`, `covers`, `docs`, `target`, `owner` | The frontmatter |
| `tool` | `quint` |
| `artefacts` | The `.md`, the `.qnt` and the generated files (`<id>.ts`, `.effect.ts`, `.react.ts` as listed in `gen`, `.replay.ts`, `itf.ts`); only the `.md` while the spec is planned |
| `requires` | `node` and `quint`; `java` when there is a step or leadsTo rule; `lemmascript` and `dafny` when `proof: true` |
| `check` | The frontmatter's `check`, or `agentctl spec verify --only <id>`; none while planned |
| `timeout_seconds` | The frontmatter's `timeout_seconds`, or the budget for the default check above; left out when it would be the registry default |
| `properties` | The rule names |
| `notes` | `Generated by agentctl spec index from spec/<file>.md; edit the spec, not this entry.`, then the frontmatter's notes |

## The loop: check, review, accept

```text
you (stories) -> spec/**/*.md (stories, rules, Quint)
  -> agentctl spec gen -> gen/ (TypeScript core, Effect adapter, React hook, replay)
  -> src/ (shell and interface) and test/ (journeys, replay of test/traces)
spec  -> agentctl spec always / sometimes  -> a counterexample, or a witness
gen   -> agentctl spec proof (LemmaScript, Dafny) -> a proof for all states and inputs
tests -> pnpm check -> agentctl spec review -> pnpm accept
```

| Command | What it checks |
| --- | --- |
| `agentctl spec stories` | The format, and every rule against the model's definitions |
| `agentctl spec gen --check` | The generated files match the generator output; nothing is written |
| `agentctl spec model` | Each model typechecks |
| `agentctl spec always` | A seeded `quint run --invariant` per always rule (and per law without parameters), with an explicit `--max-samples` and the `[ok]` result line required; `quint verify --backend tlc --temporal` per step and leadsTo rule, with stdin closed and its own server port. A pass must have taken steps (below), and a violation shows its counterexample |
| `agentctl spec sometimes` | A seeded `quint run --observation` per sometimes rule; `[observed]` is required, and the witness is kept |
| `agentctl spec proof` | `lsc check` over `<gen_dir>/<id>.ts` for each spec with `proof: true` |
| `agentctl spec verify` | All of the above for the selected specs, and the committed traces against the model (below); the default registry check |
| `agentctl spec review` | What changed in the spec's `.md`, `.qnt` and generated files since its last acceptance, as diffs against the accepted commit |
| `agentctl spec accept --apply` | Records an acceptance (below) |

Every run records its seed, sample count and step bound in the check detail, and
`--seed` repeats a run. A Quint run that exits 0 without the expected result line is a
failure: Quint has exit-0 paths that check nothing. TLC explores every reachable state,
so step and leadsTo rules need a model with a finite state space; a TLC run that does
not finish in 120 seconds (raise it with `--timeout`) is an error, not a pass.

A pass must have taken steps. A model whose events are never enabled satisfies every
rule in its initial state, so the kit reads how far each run got:

- `always` runs `quint run` at `--verbosity 3` and reads its trace length statistics.
  When no run left the initial state, the rule is an error ("no step was taken"). When
  some runs stopped before `--steps`, a state with no enabled event (a deadlock) ended
  them, and the rule is a warning that gives the shortest and longest run. The check's
  `trace_steps` field has the minimum, maximum and average for `--json`.
- TLC prints the number of distinct states and the depth of its search. Depth 1 (the
  initial states alone) is an error; a pass names both numbers.
- A sometimes rule whose witness is the initial state is a warning: reaching it takes
  no step. The witness itself is the check's `witness` field.
- `traces` refuses to write a trace that holds the initial state alone, and warns when a
  trace stops before `--steps`.

Deadlocks are sampled, not proved: a quint run that stops early is the warning above,
and TLC runs with `-deadlock`, so it reports none; `always` says so in an info line. Add
a leadsTo rule if progress matters.

A violation shows its counterexample: the states that `quint run` prints at
`--verbosity 3`, or TLC's behavior with each step's action, in the check detail and as
the check's `counterexample` field (`steps`, `states`, and how many were `omitted` from
the middle of a long one).

### Traces

`agentctl spec traces --repo . --id door [--n 3] [--steps 20] [--seed S] [--samples N]`
runs `quint run --mbt` and writes `trace-<k>.itf.json` and `manifest.json` to the spec's
traces folder. The manifest records the command, the seed, the Quint version, the
sha256 of the model, and the length and sha256 of each trace. Every path is resolved
before Quint runs, so a trace or manifest that a symlink takes out of the repository is
refused, and the files are written under temporary names and renamed into place.
`[warning] No violation found, but no trace reached X` is not a failure: no invariant
failed, and a larger `--samples` or `--steps` reaches the observation X. `verify`
compares the committed traces with the model: a manifest written for another version of
the `.qnt`, or a trace whose sha256 changed, is stale (an error for a required entry, a
warning otherwise), and a manifest from another Quint version is a warning.

The proof is run from scratch in a temporary directory: the generated core must be the
generator's output and import nothing, `lemmascript.json` sets `unread-annotations` to
`error`, there is no `LemmaScript-files.txt` (so no flags column) and no hand-written
`.dfy` (so no added include or axiom). A `.dfy` with extra lines next to the core, or a
`LemmaScript-files.txt` that passes flags to it, is an error. The verifier must report
no errors and at least one verified item per `//@ ensures` contract. A core with no
contract (no always rule, invariant or law) proves nothing, so `proof: true` without one
is a warning, and an error for a required entry.

### Acceptance

`agentctl spec accept --only door --apply` needs a clean tree (untracked files count), an
up-to-date registry (`agentctl spec index --check`), and the entry's check passing at
HEAD (`agentctl spec check --only door`). It runs the check with
`AGENT_SYNC_SPEC_REPORTS` set to a new temporary directory, and every kit verb that sees
the variable also writes its `--json` envelope to a new file there. So when the check
is `agentctl spec verify`, or a script that runs kit verbs, the record keeps each run's
seed, samples and steps, the traces and the proof summary, under `runs`. It then writes
`.agent-configs/acceptance/<id>.json`, here `door.json`:

```json
{
  "schema_version": 1,
  "id": "door",
  "spec": "spec/door.md",
  "files": {
    "gen/door.effect.ts": "<sha256>",
    "gen/door.react.ts": "<sha256>",
    "gen/door.replay.ts": "<sha256>",
    "gen/door.ts": "<sha256>",
    "gen/itf.ts": "<sha256>",
    "spec/door.md": "<sha256>",
    "spec/door.qnt": "<sha256>",
    "test/traces/door/manifest.json": "<sha256>"
  },
  "commit": "<the HEAD commit>",
  "checks": [{ "id": "spec.door", "status": "ok", "detail": "passed in 41.2 s", "command": ["agentctl", "spec", "verify", "--only", "door"], "duration_ms": 41200 }],
  "runs": [
    { "id": "door.always.countBounded", "status": "ok", "detail": "holds in 10000 samples of 20 steps each (seed 0x3f2a91c4, quint 0.34.0, 1.1 s)", "seed": "0x3f2a91c4", "samples": 10000, "steps": 20, "trace_steps": { "min": 20, "max": 20, "average": 20 }, "command": ["quint", "run", "..."] },
    { "id": "proof.door", "status": "ok", "detail": "15 verified, 0 errors for 7 ensures contracts (2.1 s, unread-annotations error, no includes, no flags)", "command": ["lsc", "check", "--backend=dafny", "gen/door.ts"] }
  ],
  "accepted_by": "<git config user.name>",
  "accepted_at": "2026-11-26T12:00:00.000Z"
}
```

The files are the entry's artefacts and, when there is one, the traces manifest, which
holds the sha256 of every trace. `agentctl spec always --only door --seed <seed>
--samples <n> --steps <k>` repeats an accepted run. `accepted_by` is `git config
user.name`; a name that looks like an email address is refused. Commit the file. From
then on `agentctl spec check` and `agentctl spec review` compare the hashes with the
files as they are: when any differs, the acceptance is stale, an error for an entry with
`gate: required` and a warning otherwise. `agentctl spec check --frozen`, which CI runs,
fails on a stale acceptance whatever the gate, and on a spec that was never accepted,
unless it is `planned`. A sign-off of literate specs (`spec accept` without `--only`)
does not accept frontmatter specs; it lists those still to accept.

### A package.json pattern

In a consumer repository, with `agentctl` on PATH and the tools as exact devDependencies:

```json
{
  "scripts": {
    "check": "pnpm run check:types && pnpm run check:lint && pnpm run check:test && pnpm run check:spec",
    "check:types": "tsc --noEmit",
    "check:lint": "eslint .",
    "check:test": "vitest run",
    "check:spec": "agentctl spec stories --repo . && agentctl spec gen --repo . --check && agentctl spec index --repo . --check && agentctl spec model --repo . && agentctl spec always --repo . && agentctl spec sometimes --repo . && agentctl spec proof --repo .",
    "spec:gen": "agentctl spec gen --repo . && agentctl spec index --repo . --apply",
    "review": "agentctl spec review --repo .",
    "accept": "agentctl spec accept --repo . --apply --only"
  },
  "devDependencies": {
    "@informalsystems/quint": "0.34.0",
    "lemmascript": "0.6.14"
  }
}
```

`pnpm check` runs the types, the lint, the tests (including the replay of
`test/traces/<id>/` through `gen/<id>.replay.ts`) and the spec verbs. `pnpm review`
shows what a reviewer is about to accept, and `pnpm accept door` records it. Dafny 4.11.0
comes from its release zip into a recorded install
([verification](verification.md#the-dafny-that-spec-proof-runs)), and Java 21 runs TLC. A test that replays the committed
traces needs no Quint:

```ts
import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { replay } from "../gen/door.replay.ts";

for (const name of readdirSync("test/traces/door").filter((file) => file.endsWith(".itf.json"))) {
  test(`door follows ${name}`, () => {
    expect(replay(readFileSync(`test/traces/door/${name}`, "utf8"))).toEqual({ ok: true, steps: 12 });
  });
}
```

## Literate `spec/**/*.md` (v2), `x.json`, and `<repo>/spec/lock.json`

Alongside frontmatter+`.qnt` specs, repositories can write literate `spec/**/*.md` files
with inline ```` ```quint ```` blocks under `## Story:` and `### <rule>` headings:

- Scaffold with `agentctl spec new [--name area/sub] --apply` (writes `spec/<name>/index.md`,
  never overwriting non-empty files; without `--apply` it says what it would write).
- Declare with `pure val` and `pure def`, each at the start of a line; a definition's head
  may run over several lines. Write an event and its guard with their types: the event takes
  `State` first and returns `State` or `{ state: State, out: ... }`, and its guard
  `can<Event>` takes `State` first and returns `bool`. A truth value named like a rule
  (`pure val alwaysOpen: bool`) states that rule, and is run or listed as one; its type may
  be left out where the body can be nothing but a truth value, such as a comparison, a call
  of a definition that returns one, an `if` or `match` whose every branch is one, or the name
  of a definition that is one. A rule typed as a function
  (`pure def alwaysOpen: (State) => bool = ...`) is one over what the function takes. Any
  other constant is a value, whatever its name. The model stage also
  reads each definition's types from Quint, and fails, naming it, where they show an event,
  guard, invariant, goal or `initial` that the check does not read as one, such as a plain
  `def` or an event typed as a function: the check runs only what it reads. Written types
  show an event where they name the state as `initial`'s type does, first and in the result.
  Types Quint infers show one only over a record, tuple or sum state, and only where the model
  does not use it as a helper, or where a guard `can<Event>` is written for it. The model uses a
  definition as a helper where an event, a guard, `initial` or another helper names it, in any
  spec; a rule or a law that names it does not make it one, and neither does a helper only
  rules and laws use. Any other definition is a helper: an event without its types over an
  `int` or `Set` state, or one whose types spell out the record `State` names, is not run, so
  write its types as above.
- Configure monorepo owners (`spec.owners`), excluded subdirectories (`spec.exclude`),
  toolchain mode (`"typescript"` default, `"vibelang"` experimental sandbox, or `"specs-only"`),
  and cache directory (`.spec-cache`) in `x.json` or `package.json#x`. `spec.dir`, owner
  folders and `cacheDir` are relative paths that stay inside the repository; one that is
  absolute, or that leaves the repository or enters `.git` through `..` or through a symbolic
  link, is reported and ignored. `x.json` and `package.json` are read only when they resolve
  inside the repository. A test folder or `src/` reached through a link that leads out of the
  repository or into `.git` is not read, so its tests cite nothing and its `//@` contracts are
  not tracked (a sign-off that held them now lists them as removed). Nor is `test/traces/` or
  a trace in it reached that way, or through a link that leads nowhere.
- A relative Markdown link in a spec names a file or folder in the spec folder. A link that
  leaves the folder is reported, and nothing outside the folder is looked for. A link whose
  path goes through a symbolic link, or names nothing, is reported as broken.
- `agentctl spec check` reports all 10 stages (`model`, `always`, `sometimes`, `replay`,
  `types`, `proof`, `tests`, `traces`, `explore`, `review`), validates test citations and
  type-only `gen/` imports in `test/drivers/*.ts`, and validates `test/traces/*.jsonl`. A test
  cites a rule by its heading after the spec file (`// spec/<area>/index.md, "<rule>"`); one
  that names the file alone cites nothing and is a warning. A trace event's name is compared
  with the transitions of the specs, and one that no spec has is a warning.
  It runs no trace replay, `tsc`, proof or exploration, so those four stages report
  skipped, and it lists the `step*`, `leadsTo*`, `law*` and `refines*` rules it does not
  run ([what each stage runs](verification.md#commands)).
- `agentctl spec review` and `agentctl spec accept --apply` track per-document, per-story,
  per-rule (prose + Quint + transitive dependencies), and `//@` contract fingerprints in
  `<repo>/spec/lock.json`. A dependency the lock does not list counts as signed off while the
  lock records the rule that defines it as that rule reads now. A name a rule uses stands
  for its own module's definition, else for the one its module imports (`import m.* from`,
  `import m.Name from`, `M::Name` after `import m as M from`, or a name a module passes on
  with `export`), and a dependency's own names are read in the module that defines it. A
  name two definitions could stand for, which Quint reads as a clash, counts both and is a
  warning that names them; one an earlier sign-off found in a spec the module does not
  import is not a change while that spec still defines it as signed off.
- An unproved exception records a `//@` contract that does not prove, with the reason it
  is accepted unproved: `agentctl spec accept --apply --unproved "<file>#<function>=<reason>"`
  for one function, or `--unproved "<file>=<reason>"` for every contract in the file;
  the flag repeats. One that names a file with no `//@` contract, or a function its file
  does not have, is refused. Every sign-off, from the command line or the console, keeps
  the exceptions recorded. One whose file or function is gone is an obsolete exception in
  `spec review` and `spec check`, and the next sign-off clears it and names it.
- `agentctl spec studio` opens the loopback console's Spec screen for the repository: its problems, rules, coverage and sign-off.
