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

`spec/door.md`:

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

`spec/door.qnt`:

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
| `agentctl spec always` | A seeded `quint run --invariant` per always rule (and per law without parameters), with an explicit `--max-samples` and the `[ok]` result line required; `quint verify --backend tlc --temporal` per step and leadsTo rule, with stdin closed and its own server port |
| `agentctl spec sometimes` | A seeded `quint run --observation` per sometimes rule; `[observed]` is required |
| `agentctl spec proof` | `lsc check` over `<gen_dir>/<id>.ts` for each spec with `proof: true` |
| `agentctl spec verify` | All of the above for the selected specs; the default registry check |
| `agentctl spec review` | What changed in the spec's `.md`, `.qnt` and generated files since its last acceptance, as diffs against the accepted commit |
| `agentctl spec accept --apply` | Records an acceptance (below) |

Every run records its seed, sample count and step bound in the check detail, and
`--seed` repeats a run. A Quint run that exits 0 without the expected result line is a
failure: Quint has exit-0 paths that check nothing. Deadlocks are not checked, because
`quint run` ends a stuck trace silently and TLC runs with `-deadlock`; `always` says so
in an info line. TLC explores every reachable state, so step and leadsTo rules need a
model with a finite state space; a TLC run that does not finish in 120 seconds (raise it
with `--timeout`) is an error, not a pass.

The proof is run from scratch in a temporary directory: the generated core must be the
generator's output and import nothing, `lemmascript.json` sets `unread-annotations` to
`error`, there is no `LemmaScript-files.txt` (so no flags column) and no hand-written
`.dfy` (so no added include or axiom). A `.dfy` with extra lines next to the core, or a
`LemmaScript-files.txt` that passes flags to it, is an error. The verifier must report
no errors and at least one verified item per `//@ ensures` contract.

### Acceptance

`agentctl spec accept --only door --apply` needs a clean tree (untracked files count), an
up-to-date registry (`agentctl spec index --check`), and the entry's check passing at
HEAD (`agentctl spec check --only door`). It then writes
`.agent-configs/acceptance/door.json`:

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
    "spec/door.qnt": "<sha256>"
  },
  "commit": "<the HEAD commit>",
  "checks": [{ "id": "spec.door", "status": "ok", "detail": "passed in 41.2 s", "command": ["agentctl", "spec", "verify", "--only", "door"], "duration_ms": 41200 }],
  "accepted_by": "<git config user.name>",
  "accepted_at": "2026-11-26T12:00:00.000Z"
}
```

`accepted_by` is `git config user.name`; a name that looks like an email address is
refused. Commit the file. From then on `agentctl spec check` and `agentctl spec review`
compare the hashes with the files as they are: when any differs, the acceptance is stale,
an error for an entry with `gate: required` and a warning otherwise.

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
comes from its release zip, and Java 21 runs TLC. A test that replays the committed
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
