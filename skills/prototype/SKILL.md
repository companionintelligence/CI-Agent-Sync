---
name: prototype
description: >-
  Load when a flow or screen should be agreed before it becomes a spec, or when asked for a mock,
  sketch or clickable prototype; makes single-file HTML prototypes under prototype/.
---

# Prototype

A prototype answers one question about a flow. It is thrown away once the spec says the same thing.

## Make one

- One self-contained file: `prototype/<flow>.html`, inline CSS and JS, no network requests, no
  build, no fonts or scripts from a CDN. Fake data only; never real personal data.
- Put the question it answers in a comment at the top, and list the states it shows.
- Link the tokens when the store is available (`web/assets/ci-common/tokens.css`), so it looks
  like the product; otherwise use plain system styles.

## Collect feedback

Keep notes beside it in `prototype/notes.md`:

```
## <flow> (<date>)
- <who>: <comment> -> <decision>
```

Apply a note, then move it under "Done". Do not let notes drift into the spec unreviewed.

## Promote

When the flow is agreed, write it as stories and rules (`agentctl spec new --repo . --name <area>`),
then delete the prototype or move it to `prototype/archive/`. A prototype is never shipped and
never imported by app code.
