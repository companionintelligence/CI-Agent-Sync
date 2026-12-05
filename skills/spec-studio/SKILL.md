---
name: spec-studio
description: >-
  Load when reviewing literate specs in the CI Agent Sync console (`agentctl spec studio`):
  reading Stories and Rules beside their state graphs, editing a spec, running the 10-stage
  check and recording human sign-off into `spec/lock.json`.
---

# Spec review in the console

`agentctl spec studio` starts the CI Agent Sync console on one repository and prints the
address of its Specs view.

## Launch

```sh
agentctl spec studio --repo .          # prints http://127.0.0.1:4321/#/spec?repo=...
agentctl spec studio --repo . --open   # and opens it in the browser
```

`--port` changes the port (4321 by default). The console shows no live preview: keep the
app's Storybook (`:6006`) or dev server open beside it.

## Views

- **Stories**: the `spec/**/*.md` modules (respecting `x.json` `spec.exclude` and
  `spec.owners`), each story with its rules and their role marks. **Show Quint** shows the
  model.
- **States**: the state graph read from the Quint definitions, with invariants and goals.
  Picking one highlights its rule.
- **Split**: stories beside states.
- **Source**: edit a spec's Markdown, then **Save spec**.
- **Review**: changes not yet signed off, and **Sign off**, which reruns the 10-stage check
  and writes `spec/lock.json` once no stage fails. Sign-off is a person's act; an agent does
  not do it for them.

Run the check on its own from the **Pipeline** view (**Run 10-stage check**).

## Boundaries

- Loopback only. A request under another host name, or from another origin, is refused.
- Anything that writes needs the page's own token and an explicit confirmation.
- A request names a repository by its id in the console's list, never by a path.
- Text from a repository is shown as text.
- Saving, **New spec** and **Sign off** write a regular file inside the real spec folder:
  no part of its path may be a symbolic link or a `.git` folder.
