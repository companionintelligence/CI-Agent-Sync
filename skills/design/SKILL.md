---
name: design
description: >-
  Load when building or changing an interface in a Companion Intelligence app: colours, type,
  spacing, components, states, dark mode or accessibility on the CI-Common tokens.
---

# Design

Interfaces use the pinned CI-Common tokens (`web/assets/ci-common/tokens.css` in this store; the
`@companionintelligence/tokens` package elsewhere). Do not invent a second palette.

## Colour

- Surfaces: `--background`, `--card`, `--muted`; text: `--foreground`, `--muted-foreground`.
- One accent per view: `--primary` (teal). `--heat` is rare: one mark or one call to action.
- `--success`, `--warning`, `--destructive`, `--info` mean status, nothing else.
- No literal colours in components; add a token if one is missing. Dark mode is `.dark` on `<html>`.
- Every text/background pair meets WCAG AA (4.5:1 body, 3:1 large text and UI parts).

## Type and space

- Manrope for text, JetBrains Mono for code, ids and commands, Archivo Black only for display.
- Use the `--type-*` scale; do not set ad hoc font sizes.
- Spacing on a 4px grid; radius from `--radius-*`; shadows from `--shadow-*`.

## States

Design every state the spec has: empty, loading, ready, error, limit reached, read-only. Each
interactive element has hover, focus-visible and disabled styles and a keyboard path.

## Avoid

Gradients and glows as decoration, gradient text, emoji as labels, badges on everything,
uppercase tracked labels as decoration, pulsing elements, and fonts or icons from a CDN.
