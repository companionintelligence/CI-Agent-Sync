---
name: shell
description: >-
  Load when wiring generated state machines (`gen/<name>.ts`, `gen/<name>.effect.ts`,
  `gen/<name>.effect.vibe`, `gen/<name>.react.ts`) into the application shell (HTTP, storage,
  queues, I/O) or configuring `mode: "typescript"` vs experimental `mode: "vibelang"` in
  `x.json`.
---

# Shell integration (TypeScript default & VibeLang sandbox)

The generated core owns state transitions and invariants; the shell owns HTTP, storage,
queues, auth sender validation, and I/O.

## Mode policy (`x.json`)

| `x.json` `mode` | Ring | Used for |
|---|---|---|
| `"typescript"` (default) | Trial / Production | `gen/<name>.ts`, `gen/<name>.effect.ts` (`Effect 4.1.6`), `gen/<name>.react.ts`, `gen/<name>.conformance.ts` |
| `"vibelang"` (opt-in sandbox) | Hold (`vibelang 0.0.13`) | Experimental `gen/<name>.effect.vibe` (`Machine`); gated until VibeLang aligns with `effect 4.1.6+` and ships `prove` |
| `"specs-only"` | Trial | Docs, Rust, Python, C#, Swift, or C++ repos using `driver:<name>` JSONL conformance |

## Rules for the shell

1. **Validate untrusted input at the boundary**:
   Always pass external payloads through `parseEvent(raw)` and `parseState(raw)` before calling
   `enabled` or `step`. Do not pass raw request bodies straight into transitions.
2. **Authenticate `by` senders in the shell**:
   When a spec transition declares a `by` parameter, `parseEvent` omits it. The shell must
   verify the authenticated identity first and pass `by` to `enabled(state, event, by)` and
   `step(state, event, by)` (or `Machine.send`).
3. **Never leak `Secret*` values into logs**:
   Spec analysis keeps `Secret*` values out of public spec outputs; the shell must likewise
   keep secret values out of logs, metrics, and error messages, exposing only `declassify*`.
4. **Provide opaque functions before calling `step`**:
   If the spec declares `const f: (...) => R`, bind `opaque.f = impl` in `src/` and prove
   the implementation's laws with a `//@` LemmaScript contract or property test.
5. **Keep state inside `Machine` or supply a conformance driver**:
   If `src/` calls `apply` directly instead of `Machine`, add `test/drivers/<name>.ts`
   importing `gen/<name>.conformance.ts` as types only so `traces` checks the real shell.
