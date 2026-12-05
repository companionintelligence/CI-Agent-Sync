# {{name}}

A private notebook that keeps every note on your machine, scaffolded from the CI Agent Sync
`local-first-app` blueprint. It has no runtime dependencies: Node 22 runs the TypeScript directly.

```sh
npm install            # TypeScript, Node types and the pinned Quint CLI (dev only)
npm test               # rule-citing unit tests
npm run dev            # http://127.0.0.1:5179/ (loopback only)
agentctl spec check --repo .
```

- `spec/notes/index.md`: stories and rules, each with its Quint model.
- `src/notes.ts`: the pure core. `src/server.ts`: the loopback HTTP shell. `public/`: the page.
- `test/notes.test.ts`: one test per rule, each citing the rule it checks.
- `.agent-configs/specs.toml`: the spec registry. `x.json`: the spec kit settings.

## CI

`.github/workflows/spec-check.yml` runs `agentctl spec check --repo . --frozen` when started by
hand from the Actions tab. Running it on every pull request is the repository owner's decision:
`agentctl ci init --repo . --triggers pr --apply`. The frozen check fails until a person has
signed off the specs with `agentctl spec accept --repo . --apply` and committed the lock file it
writes under `spec/`.
`.agent-configs/managed.json` records the workflow, so `agentctl skills upgrade --repo . --apply`
brings it up to date while you have not edited it, and leaves it alone once you have.
