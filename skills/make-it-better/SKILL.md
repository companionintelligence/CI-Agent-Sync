---
name: make-it-better
description: >-
  Load as the fourth pass of the hardening loop, or when asked to clean up, polish or simplify;
  improves names, structure, messages and UI states without changing what the spec says.
---

# Make it better

Improve how the change reads and feels while every rule keeps its meaning.

## Code

- Names say what a thing is in the spec's words. One name per concept across spec, core, UI.
- Delete dead code, duplicate helpers and comments that restate the code. Keep comments that
  say why, with a spec citation where a rule is the reason.
- Functions do one thing; deep nesting becomes early returns.
- No behaviour change: the tests and `agentctl spec check --repo .` pass unchanged before and after.

## Messages

- Errors say what happened and what to do next, in the person's words, without internal detail.
- Logs carry ids and outcomes, never personal data or secrets.

## Interface

- Every spec mode has a visible state, including empty, loading, error and limit-reached.
- Keyboard and screen reader paths work; focus is visible; contrast meets AA (see `design`).
- Copy is short and specific. Buttons say what they do ("Archive note", not "OK").

Stop when a reader new to the code can follow it; do not polish forever. Then `make-it-complete`.
