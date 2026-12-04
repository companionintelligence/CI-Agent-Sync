# {{name}}

A phone companion built spec-first with CI Agent Sync: an installable web app (PWA) that pairs
with the owner's computer using a short-lived code typed from the computer's terminal.

## The loop

1. Change behaviour in `spec/**/*.md` first: a story, then a one-sentence rule with its Quint.
2. Run `agentctl spec check --repo .` and do what its `next:` line says. A skipped stage never counts as passed.
3. Change `src/` to match, and cite the rule in the test that checks it:
   `// spec/pairing/index.md, "<rule heading>"`.
4. When no stage fails, tell a person which stages were skipped or warned and ask them to review and
   sign off: `agentctl spec review --repo .`, then `agentctl spec accept --repo . --apply`. Never sign
   off for them.
5. Then run the hardening skills in order: bug-review, make-it-secure, make-it-faster, make-it-better,
   make-it-complete.

`agentctl` lives in your CI Agent Sync checkout (`<store>/bin/agentctl`); `agentctl skills link --repo .`
links its skills into this project.

## Privacy and security defaults

- `src/main.ts` binds to 127.0.0.1 only. Phones reach it through `adb reverse` or an HTTPS reverse proxy
  the owner runs (`PUBLIC_ORIGIN`). Never bind to 0.0.0.0, and never serve pairing over plain HTTP on a
  network.
- Pairing and revoking happen on the owner's terminal, never over HTTP. A code is six digits from
  `crypto.randomInt`, works once, expires in two minutes and is withdrawn after five wrong tries.
- Device keys are 32 random bytes, shown once to the phone, stored here only as sha256 hashes.
  Never log a key, a hash or a code.
- Jots stay in the phone's localStorage. If a feature ever sends them to the computer, write the rule
  in the spec first and say so on the page.
- The service worker caches the app shell only; `/api/` calls always go to the network. Bump the cache
  version in `public/sw.js` whenever a shell file changes.
- No analytics, telemetry or third-party scripts, fonts or CDNs.

## Commands

| Goal | Command |
| --- | --- |
| Run the companion | `npm run dev`, then type `pair`, `devices` or `revoke <id>` |
| Unit, HTTP and service worker tests | `npm test` |
| Types | `npm run typecheck` |
| 10-stage check | `agentctl spec check --repo .` |
| CI gate | `agentctl spec check --repo . --frozen` |
| CI workflow upgrade | `agentctl skills upgrade --repo .` |
