# Spec generator

`agentctl spec gen` turns the Quint model of a spec (see [spec-format.md](spec-format.md))
into TypeScript: a core that is the model's state machine, an Effect adapter, a React
hook and a trace replay. Quint 0.34.0 has no TypeScript code generator (it writes ITF
traces, JSON IR and TLA+), so this one reads Quint's own JSON IR and accepts one machine
profile. Anything outside the profile is refused with the construct and its source
position, and then nothing is written.

```sh
./bin/agentctl spec gen --repo .                 # write the outputs of every spec
./bin/agentctl spec gen --repo . --only door     # one spec
./bin/agentctl spec gen --repo . --check         # regenerate in memory; fail on any difference
./bin/agentctl spec gen --repo . --vibe          # also the experimental VibeLang adapter
```

## Input

The generator runs `quint typecheck <model> --out FILE` (the modules, the name table and
the inferred type of every expression) and `quint parse <model> --out FILE --source-map
FILE` (the source position of every IR id), from the repository's `node_modules/.bin` or
`PATH`, in a temporary directory, and joins the two (`src/quint-ir.ts`). Before it
generates, every rule of the spec must match the model (`agentctl spec stories`).

## The machine profile

| Part | Accepted |
| --- | --- |
| Module | One module, named like the file. No `import`, `export`, `instance`, `const` or `assume`. |
| State | `var`s of `int`, `bool`, `str`, sum types (`type T = A \| B(int)`, with or without payloads), records, tuples, `Set[T]` and `K -> V`. Set elements and map keys are `int`, `bool`, `str` or a sum type without payloads, because JavaScript's `Set` and `Map` compare objects by identity. Type aliases without parameters. |
| Definitions | `pure val`, `pure def`, and `val` and `def` over state, with concrete types. Definitions that nothing generated uses (tests, temporal properties and their helpers) are not translated. |
| `init` | `all { v' = e, ... }` assigning every var once, from pure expressions. |
| Events | `action name(p: T, ...): bool = all { guards..., v' = e, ... }`, every var assigned once. A `val` binding may wrap an item. An assignment inside `or`, `if`, `implies` or `any` is refused, which also catches Quint's `x' = a and b`, which parses as `(x' = a) and b`. |
| `step` | `any { E1, nondet x = S.oneOf() E2(x), ... }`, nested `any` and `nondet` allowed. Each event is called once, with nondet names as its arguments, so a trace's `mbt::nondetPicks` names its parameters. |
| Properties | Invariants (always rules and `invariant` definitions) and witnesses (sometimes rules and `observation` definitions): boolean `val`s over state. Laws: boolean `pure def`s. Temporal definitions are checked by TLC, not translated. |

| Expressions | TypeScript |
| --- | --- |
| `+ - *`, unary `-`, `<`, `<=`, `>`, `>=` | the same operators |
| `a / b`, `a % b` | `Math.trunc(a / b)`, `a % b`: Quint divides toward zero and `%` takes the dividend's sign, as JavaScript does |
| `a ^ b` | `a ** b` |
| `==`, `!=` | `===` for `int`, `bool`, `str` and sum types without payloads; `x.tag === "Closed"` against a constructor without payload; a generated `equal<Type>` for records, tuples and sum types with payloads; `setEqual` and `mapEqual` for sets and maps |
| `and`, `or`, `not`, `implies`, `iff` | `&&`, `\|\|`, `!`, `!a \|\| b`, `===` |
| `if (c) a else b`, `match` | `c ? a : b`; a ternary chain on the tag, the payload read as `x.value` |
| `val x = e` | a `const` at the top of a body; inside an expression, an arrow function applied to `e` |
| `{ f: e }`, `r.f`, `r.with("f", e)`, `{ ...r, f: e }` | object literal, `r.f`, `{ ...r, f: e }` |
| `(a, b)`, `t._1` | `[a, b]`, `t[0]` |
| `Set(...)`, `contains`, `in`, `size` | `new Set<T>([...])`, `s.has(x)`, `s.size`; `m.keys().contains(k)` is `m.has(k)`, `a.to(b).contains(x)` is `a <= x && x <= b` |
| `union`, `intersect`, `exclude`, `subseteq`, `map`, `filter`, `exists`, `forall`, `a.to(b)` | small helpers at the end of the core (`setUnion`, `setEvery` and so on) |
| `Map(k -> v)`, `get`, `put`, `set`, `setBy`, `keys`, `mapBy` | `new Map<K, V>([[k, v]])`, `m.get(k)!`, `new Map(m).set(k, v)`, helpers for the rest |

Anything else is refused: lists, `fold`, `oneOf` outside `step`, `nondet` outside `step`,
lambdas outside a set or map operator, polymorphic definitions, integers outside
JavaScript's safe range, and so on. For example:

```text
✗ gen.door: refused: 1 construct outside the profile; nothing was generated
✗ gen.door.1: spec/door.qnt:25:17: fold is outside the machine profile
```

Two semantic notes. A missing map key and a zero divisor are runtime errors in Quint;
the core does not check them (Quint's simulation finds them, and a proof makes them
proof obligations). Numbers are JavaScript numbers, so values must stay within the safe
integers; replay refuses a trace value outside them.

## Outputs

Each file starts with a header that names the sources, their sha256 and the generator
version, and says `generated, do not edit`:

```ts
// Generated by agentctl spec gen 0.1.0 (CI-Agent-Sync): generated, do not edit.
// Sources:
//   spec/door.md sha256 <hex>
//   spec/door.qnt sha256 <hex>
```

There are no timestamps and the order is stable, so the same inputs give the same bytes.
`gen` writes a file only when it is absent or already carries this header, so it never
replaces a hand-written file. A spec's outputs are written all or none: every target is
checked first, then all are written under temporary names and renamed into place, so a
target that cannot be written leaves the spec's other files as they were. `--check`
writes nothing.

Names. The adapters name a class `<Name>` and a hook `use<Name>` after the id (`door-lock`
gives `DoorLock`), so an id must start with a letter, and `Context`, `Data`, `Effect`,
`Layer`, `Ref`, `Rejected`, `Event`, `State` and `Reducer` are refused. A model type may
not be named like something the replay file defines or imports (`Adapter`,
`ReplayResult`, `ItfValue` and so on), because the replay imports the model's types by
name. A generated helper never takes a name the model or the file already uses: a model
with a `val equalMode` gets an equality helper `equalMode_2`, and a type `Str` gets the
decoder `decodeStr_2`.

| File | Exports |
| --- | --- |
| `<gen_dir>/<id>.ts` | `type State`, `type Event` (a union of `{ type, ...params }`, one per event), the model's types, constants and definitions, `initial`, one function per event that returns `State \| undefined` (undefined when a guard fails), `step(state, event)`, and `invariants` and `witnesses` as records of named predicates. It imports nothing and stays in LemmaScript's subset. |
| `<gen_dir>/<id>.effect.ts` | `Rejected` (a `Data.TaggedError` carrying the event and the state), the service class `<Name>` with `dispatch(event): Effect<State, Rejected>` and `get: Effect<State>`, `make(start?)` over a `Ref` (one atomic `Ref.modify` per event) and `layer(start?)`. Effect 4.1.6 subpath imports. |
| `<gen_dir>/<id>.react.ts` | `use<Name>(start?)`, built on `useReducer`, returning `{ state, dispatch, rejected }`. |
| `<gen_dir>/<id>.replay.ts` | `replay(trace, impl?)`, `replayAsync(trace, impl)`, the `Adapter` and `AsyncAdapter` types, `core` (the core as an adapter), `decodeState`, `decodeEvent` and `sameValue`. |
| `<gen_dir>/itf.ts` | A copy of CI-Agent-Sync's ITF decoder (`src/itf.ts`), shared by the replay files. |
| `<gen_dir>/<id>.effect.vibe` | Only with `--vibe`, and only for a spec that lists `vibe` in `gen`. Experimental. |

### Replay

`replay` walks an ITF trace from `quint run --mbt` (`agentctl spec traces` writes them):
it starts the implementation, applies each state's `mbt::actionTaken` with its
`mbt::nondetPicks`, and compares the projected state after every step. It imports no test
framework. The default implementation is the generated core; pass an adapter to test
real code:

```ts
import { replay, type Adapter } from "./gen/door.replay.ts";
import type { State } from "./gen/door.ts";

const real: Adapter<MyDoor> = {
  init: () => new MyDoor(),
  apply: (door, event) => door.handle(event) ? door : undefined, // undefined: refused
  project: (door): State => ({ mode: door.mode(), openings: door.count }),
};
const result = replay(traceJson, real);
// { ok: true, steps: 12 }, or
// { ok: false, steps, failure: { index, action, event, reason, expected, actual, field } }
```

### The proof subset

With `proof: true` the core carries LemmaScript contracts: every function is `//@ verify`,
each event function and `step` require every invariant of the state and ensure that the
result is undefined or satisfies them all, each law ensures `\result`, and
`initialHolds()` ensures that `initial` satisfies the invariants. Together these prove
the invariants for every state the machine can reach, for all event parameters. The
records `invariants` and `witnesses` are `//@ skip`. The proof subset is narrower than
the profile, because LemmaScript 0.6.14 has no pure form in code for set algebra, set
quantifiers and maps built from sets (`union`, `intersect`, `exclude`, `subseteq`, `map`,
`filter`, `exists`, `forall`, ranges outside `contains`, `keys` outside `has` and `size`,
`mapBy`, `setBy`), set and map equality, `^`, a `val` inside an expression, a `match` on a
computed value, and tuples whose items share a type (LemmaScript models them as
sequences). `gen` refuses those with `proof: true`. `agentctl spec proof` runs the check;
the door example gives 15 verified, 0 errors in about two seconds, with no hand-written
proof.

Put a limit that the proof depends on in the event's guard (`CODES.contains(code)`), not
only in the step's `nondet` domain: the proof covers every parameter value, and the guard
also rejects a bad value at run time.

### The VibeLang adapter

`--vibe` writes `<id>.effect.vibe`, the Effect adapter as a VibeLang service with one
atomic `Ref.modify` per event. It is experimental: VibeLang is on hold in
`integrations/verification/toolchains.yaml`, 0.0.13 pins `effect` 4.1.1 exactly while
this repository pins 4.1.6, its documented `prove` command is missing from the binary,
and a rename to Vibe is pending. The shell therefore runs in TypeScript mode, and
VibeLang is not a dependency here. The door adapter compiles, lints, emits and runs with
`vibelang` 0.0.13, `vibelang-runtime` 0.0.13 and `effect` 4.1.1 installed in a scratch
folder.
