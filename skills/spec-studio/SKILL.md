---
name: spec-studio
description: >-
  Load when launching or using Spec Studio (`agentctl spec studio`) to inspect and edit
  Stories & Rules, live Layout previews, and interactive States graphs side by side, run
  10-stage checks, and record human sign-off into `spec/lock.json`.
---

# Spec Studio

Spec Studio provides a loopback-only three-pane workbench for user-story-driven development:
**Stories & Rules** · **Live Layout Preview** · **Interactive States Graph**.

## Launch

```sh
agentctl spec studio --repo . --port 4321 --preview-url http://127.0.0.1:6006
```

## Panes and workflow

1. **Stories & Rules (left)**:
   - Browse `spec/**/*.md` modules (respecting `x.json` `spec.exclude` and `spec.owners`).
   - Inspect each `## Story` and `### Rule` card alongside `spec/lock.json` pending-review banners.
   - Edit Markdown inline and click **Save Spec** (`POST /api/spec/save`, path-contained inside `spec/`).
2. **Live Layout (center)**:
   - Point `--preview-url` (or the URL bar) at a local Storybook (`:6006`) or Vite dev server.
   - Switch between Full, Desktop (`1200px`), Tablet (`768px`), and Mobile (`390px`) viewports.
3. **States Graph (right)**:
   - Renders nodes (`initial`, sum-type modes, `sometimes` / `leadsTo` goals) and transition edges
     with `[guard]` annotations directly from the parsed Quint definitions.
   - Clicking a node or edge highlights the owning rule card in Stories & Rules.
4. **Top bar**:
   - Displays all 10 stage pills (`model` through `review`).
   - **Run Checks** executes `runSpecPipeline` (`POST /api/check`).
   - **Sign Off (accept)** writes `spec/lock.json` (`POST /api/accept`) once no stage fails.

## Security invariants

- Binds strictly to `127.0.0.1` and refuses any non-loopback `Host` header (`403`).
- Mutations (`POST /api/spec/save`, `/api/check`, `/api/accept`) require `application/json`,
  same-origin headers, and the per-session `x-spec-studio-token` CSRF token.
