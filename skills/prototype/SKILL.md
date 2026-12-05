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
  build, no fonts or scripts from a CDN. Fake data only; never real personal data. Name it with
  letters, digits, `-` and `_` only.
- Put the question it answers in a comment at the top, and list the states it shows.
- Copy the token values you need from `web/assets/ci-common/tokens.css` into the page's `<style>`,
  so it looks like the product; otherwise use plain system styles. The console shows a prototype
  in a sandbox that loads no other file, so a linked stylesheet or image does not appear there;
  inline images as `data:` URLs.

## Collect feedback

Notes live beside the prototypes, in one of two files:

- `prototype/notes.json`: notes made in the console. A spec's Coverage tab has Prototype notes
  with a comment mode: click an element in the prototype and write what should change. Each note
  records where the click was, and its Copy prompt button hands the open notes to an agent.
- `prototype/notes.md`: notes written by hand, for feedback from outside the console:

  ```
  ## <flow> (<date>)
  - <who>: <comment> -> <decision>
  ```

`prototype/notes.json` looks like this:

```json
{
  "schema_version": 1,
  "notes": [
    {
      "id": "n1abc2def",
      "prototype": "checkout",
      "selector": "main > form > button.primary",
      "text": "Pay now",
      "x": 0.52,
      "y": 0.81,
      "comment": "Show the total on the button.",
      "status": "open",
      "created_at": "2026-12-03T10:15:00.000Z"
    }
  ]
}
```

`prototype` names `prototype/<prototype>.html`. `selector` (a short CSS selector path) and `text`
(up to 120 characters of the clicked element's text) find the element; `x` and `y` are the click as
fractions of the frame's width and height. To apply a note, change the prototype, then set that
note's `status` to `"done"`. Keep every other field and note as it is and the file valid JSON; the
console refuses a file with unknown fields, more than 500 notes or over 128 KB. In `notes.md`,
apply a note, then move it under "Done". Do not let notes drift into the spec unreviewed.

## Promote

When the flow is agreed, write it as stories and rules (`agentctl spec new --repo . --name <area> --apply`),
then delete the prototype or move it to `prototype/archive/`. A prototype is never shipped and
never imported by app code.
