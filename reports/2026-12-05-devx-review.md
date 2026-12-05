# DevX on the updated control plane

Reviewed `main` at `0690311` on 5 Dec 2026, 9:26 AM PT, with `a7803bb` (9:17 AM PT) beside it. DevX is the name used here for the spec layer: literate stories and rules, a Quint model, generated code, a ten-stage check, a lock, and the consoles that show the result.

This pass did not execute `agentctl spec check`. It reads the pipeline, the verification contract, Hub mode, and the two commits that landed this morning.

## Where DevX sits

CI Agent Sync is still the operator store: harness policy, `op://` credential references, readiness, the action ledger, and fleet evidence. DevX is now inside that store, not a second product beside it.

| Piece | Where it lives on `main` |
| --- | --- |
| Literate specs | `spec/**/*.md`, stories under `## Story:`, rules under `###`, Quint in fenced blocks. `x.json` or `package.json#x` names owners, excludes, mode, and `.spec-cache` |
| Older spec kit | Frontmatter plus a sibling `.qnt`. `agentctl spec stories`, `gen`, `traces`, `verify`, and `accept` |
| Ten-stage check | `src/spec-pipeline.ts`, invoked by `agentctl spec check` |
| Lock | `spec/lock.json`, per document, story, rule, and `//@` contract. `agentctl spec accept --apply` records it. `--frozen` turns an unaccepted change into a failing `review` |
| Generator | `agentctl spec gen` writes a TypeScript core, an Effect adapter, a React hook, and a replay module. `--vibe` is the experimental adapter. The header says generated, do not edit |
| Consoles | Browser console, Rust terminal console (`tui/`), Spec Studio on loopback, and opt-in Hub mode |
| Registry | `.agent-configs/specs.toml`. An entry gates only what its own `check` argv runs |

`docs/spec-format.md` draws both shapes. A repository can keep the registry kit and literate specs. `agentctl spec verify` runs the kit. `agentctl spec check` runs the literate pipeline. They are not the same command.

## What a stage actually does

`agentctl spec check` always reports ten stages. A skipped stage never counts as passed. Three of them are in `NEVER_RUN` and this command does not execute them.

| Stage | What `spec check` does |
| --- | --- |
| `model` | Parses literate specs and typechecks Quint when `quint` is installed. Skipped when there is nothing to typecheck |
| `always` | Seeded Quint runs for `always*` invariants. A break is a counterexample. `step*` and `leadsTo*` are listed as not run |
| `sometimes` | Seeded runs for `sometimes*` goals. An event that never fires is a warning |
| `replay` | Skipped. The reason is fixed: this check replays no trace against the code |
| `types` | Skipped unless the caller sets `runTypes` and `tsc` is present. The default check does not run `tsc` |
| `proof` | Skipped even when `lsc` and `dafny` are on the machine. The reason names whether those tools are installed, and any unproved exceptions in the lock |
| `tests` | Audits citations and type-only `gen/` imports. It does not run the test suite. Zero citations is a warning; a bad citation is an error |
| `traces` | Validates `test/traces/*.jsonl` as trace files. It does not replay them. A trace that never steps past the initial state is a warning. A link that leaves the repo or enters `.git` is not read |
| `explore` | Skipped. The reason names Bombadil targets and whether `bombadil` is installed. The stage does not launch a browser |
| `review` | Compares the spec with `spec/lock.json`. Unaccepted changes are a warning. `--frozen` makes that warning an error |

The kit path is stricter about execution and narrower about scope. `agentctl spec verify` typechecks the model, runs seeded invariants and witnesses, checks committed ITF traces against the model, and can run `lsc check` when `proof: true`. `agentctl spec gen --check` fails when generated files drift. That evidence is real for the specs it is pointed at. It is not the ten-stage literate check.

Read a green line by the stage reason, not by the stage name. `next:` already says a skipped stage never counts as passed. A console that shows ten rows without the reason will be read as a proof.

## The console update

`0690311` is the redesign of the spec console, the terminal console, and Hub mode.

The Specs view used to finish a render against whatever repository was selected by then. Review diffs for the new repository were cached under the old payload, and the simulator, Source, and Prototypes lenses were handed the new repository with the old specs. One prototype frame slot meant a lens that never reached the page could take comment points from the lens that did. The view now draws nothing for a payload that is no longer the picked repository, asks for review diffs by that payload's repository, and counts a point only from a frame on the page whose window posted it. `src/spec-console-views.test.ts` holds one repository's specs back until another is drawn.

Prototype notes lost in-progress text on every redraw, including a check starting or ending. Drafts now live by repository and note id. Done, Cancel, and Discard drop the draft. An editor returns focus only when it just opened or already had it, not from the new-note composer.

The Source lens treated a CRLF spec as dirty after an undo, because a textarea returns LF. Save then rewrote the file with LF. The lens now compares LF text and writes back the line ending the file mostly uses, the same way a rule save writes its section.

The terminal console is `tui/`, Rust 1.88 or newer, built on first run. `./bin/agent-atlas-tui` starts this checkout's console on `127.0.0.1` or attaches with `--url`. It cannot attach to Hub mode, because it cannot sign in.

## Hub mode

Hub mode is off unless the process is started with `--hub` or `CI_AGENT_SYNC_HUB=1`. Without that, the console stays on loopback and the Hub document does not apply.

With it, the console is the same screens and the same fixed actions, behind CI Hub's proxy and one sign-in key (`CI_AGENT_SYNC_KEY`, 24 to 256 characters). The key is read once and removed from the environment. The image reads it from a file descriptor. There is no web terminal and no shell in the browser. Startup exits 2 when the key is missing or the wrong length, when `CI_AGENT_SYNC_DESKTOP` or `CI_AGENT_SYNC_TUI` is set, or when no host is allowed. The default bind is `0.0.0.0`. The image example publishes `127.0.0.1:18802` instead. Whoever has the key has the whole console, including every write it can do.

Spec Studio stays a separate loopback server: `127.0.0.1`, a refused non-loopback `Host`, same-origin plus `x-spec-studio-token` on mutations, and saves limited to Markdown inside `spec/`.

That split is the right one. Loopback for the studio that edits rules. An explicit Hub session for a console that can write. A copied key is still a single shared password, not an account.

## The skills-link update

`a7803bb` makes `skills link` treat an agent folder reached through any symlink as a conflict, including a link that stays inside the repository. A `.claude` that leads into `.git` is a conflict for the guardrails as well, and nothing is linked or written there. Links that remain are at the path the `.gitignore` block names.

## What to trust

Trust these on a passing run:

- A `model` stage whose reason says Quint typechecked.
- An `always` or `sometimes` stage whose reason names the runs, not a skip.
- A `review` stage that is ok, or a frozen check that failed closed on an unaccepted lock diff.
- A kit `verify` or `gen --check` aimed at a named spec id.
- Hub mode staying off unless the flag or the environment variable is set.
- A Specs render that cannot show one repository's sign-off under another's name.

Do not read these as a finished proof:

- `replay`, `proof`, and `explore` on `spec check`. The code records them as skipped on purpose.
- `types`, unless the run's reason says `tsc --noEmit passed`.
- `tests`, which counts citations.
- `traces`, which checks JSONL shape.
- A warning on `review` outside `--frozen`. The change is visible and not yet accepted.

## What to carry next

1. Make the console's stage row show skipped, warned, and passed as different states, with the reason on the row. The pipeline already refuses to call a skipped stage a pass. The redesigned Specs view is where that gets lost if the row is only a name.
2. Keep `replay`, `proof`, and `explore` skipped until each one runs the tool it names. A later patch that flips `NEVER_RUN` without a counterexample, a Dafny result, or a Bombadil seed would make the stage name a lie.
3. Point frozen CI at `spec check --frozen` only where the stages that ran are the ones the repository claims. A repository whose gate is the kit should keep `spec verify` as the registry `check`, and should not describe that as the ten-stage pipeline.
4. Leave credential values out of spec repos, lockfiles, and the Hub image. Build the image from `git archive`, as `docs/hub.md` already says. DevX's `Secret*` discipline, where this store grows one, belongs in the spec and the generator, and it does not replace the vault.

## Sources

`src/spec-pipeline.ts`, `src/verification.ts`, `docs/spec-format.md`, `docs/spec-gen.md`, `docs/verification.md`, `docs/hub.md`, `docs/agent-atlas.md`, `0690311`, `a7803bb`.
