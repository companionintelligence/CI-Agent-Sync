# {{name}}

A JSON API service built spec-first with CI Agent Sync. Each account's items stay on the
machine that runs it, behind a key only the account holds.

## The loop

1. Change behaviour in `spec/**/*.md` first: a story, then a one-sentence rule with its Quint.
2. Run `agentctl spec check --repo .` and do what its `next:` line says. A skipped stage never counts as passed.
3. Change `src/` to match, and cite the rule in the test that checks it:
   `// spec/accounts/index.md, "<rule heading>"`.
4. When no stage fails, tell a person which stages were skipped or warned and ask them to review and
   sign off: `agentctl spec review --repo .`, then `agentctl spec accept --repo . --apply`. Never sign
   off for them.
5. Then run the hardening skills in order: bug-review, make-it-secure, make-it-faster, make-it-better,
   make-it-complete.

`agentctl` lives in your CI Agent Sync checkout (`<store>/bin/agentctl`); `agentctl skills link --repo .`
links its skills into this project.

## Privacy and security defaults

- `src/main.ts` binds to 127.0.0.1. Listening beyond this machine is the owner's choice (`HOST`), and only
  behind TLS with the proxy's host name in `ALLOWED_HOSTS`. The server refuses other host names and
  cross-site browser requests; it sends no CORS headers.
- Keys are 32 random bytes, shown once, and stored only as sha256 hashes. Never log a key or a hash.
- Request bodies are untrusted: decode them with the strict decoders in `src/store.ts` (unknown fields are
  refused) before any rule runs. Bodies are JSON and at most 16 KB.
- The audit log (`data/audit.jsonl`) records time, request id, method, route template, status, duration
  and response size. Never add the client address, user agent, account, query string or body.
- Every account can export its data (`GET /v1/export`) and erase it (`DELETE /v1/account`). Keep both
  working whenever the data model changes.
- No analytics, telemetry or third-party services.

## Commands

| Goal | Command |
| --- | --- |
| Run the API | `npm run dev` |
| Unit and HTTP tests | `npm test` |
| Types | `npm run typecheck` |
| 10-stage check | `agentctl spec check --repo .` |
| CI gate | `agentctl spec check --repo . --frozen` |
| CI workflow upgrade | `agentctl skills upgrade --repo .` |
