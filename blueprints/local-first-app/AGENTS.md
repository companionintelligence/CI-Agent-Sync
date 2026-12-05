# {{name}}

A local-first app built spec-first with CI Agent Sync. Notes stay on this machine.

## The loop

1. Change behaviour in `spec/**/*.md` first: a story, then a one-sentence rule with its Quint.
2. Run `agentctl spec check --repo .` and do what its `next:` line says. A skipped stage never counts as passed.
3. Change `src/` to match, and cite the rule in the test that checks it:
   `// spec/notes/index.md, "<rule heading>"`.
4. When no stage fails, tell a person which stages were skipped or warned and ask them to review and
   sign off: `agentctl spec review --repo .`, then `agentctl spec accept --repo . --apply`. Never sign
   off for them.
5. Then run the hardening skills in order: bug-review, make-it-secure, make-it-faster, make-it-better,
   make-it-complete.

`agentctl` lives in your CI Agent Sync checkout (`<store>/bin/agentctl`); `agentctl skills link --repo .`
links its skills into this project.

## Privacy defaults

- The server binds to 127.0.0.1 and refuses other host names and origins. Keep it that way.
- No analytics, no telemetry, no third-party scripts, fonts or CDNs.
- Data lives in `data/` (git-ignored). Never log note text.
- Treat request bodies as untrusted: decode with `parseState` / the event checks before `step`.

## Commands

| Goal | Command |
| --- | --- |
| Run the app | `npm run dev` |
| Unit tests | `npm test` |
| Types | `npm run typecheck` |
| 10-stage check | `agentctl spec check --repo .` |
| CI gate | `agentctl spec check --repo . --frozen` |
| CI workflow upgrade | `agentctl skills upgrade --repo .` |
