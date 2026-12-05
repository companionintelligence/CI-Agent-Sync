# {{name}}

A small JSON API that keeps each account's items on the machine that runs it, scaffolded from
the CI Agent Sync `api-service` blueprint. It has no runtime dependencies: Node 22 runs the
TypeScript directly.

```sh
npm install            # TypeScript, Node types and the pinned Quint CLI (dev only)
npm test               # rule-citing unit tests and HTTP tests on a random port
npm run dev            # http://127.0.0.1:5181/ (loopback only)
agentctl spec check --repo .
```

## Try it

```sh
KEY="$(curl -s -X POST -H 'content-type: application/json' -d '{}' http://127.0.0.1:5181/v1/accounts | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).key')"
curl -s -X POST -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"text":"first item"}' http://127.0.0.1:5181/v1/items
curl -s -H "authorization: Bearer $KEY" http://127.0.0.1:5181/v1/export
curl -s -X DELETE -H "authorization: Bearer $KEY" http://127.0.0.1:5181/v1/account
```

| Route | Key | What it does |
| --- | --- | --- |
| `GET /healthz` | no | `{ "status": "ok" }` |
| `POST /v1/accounts` | no | Opens an account (body `{}`) and returns its key, once |
| `GET /v1/items` | yes | The account's items |
| `POST /v1/items` | yes | Adds `{ "text": "..." }` (1 to 500 characters) while under the quota |
| `GET /v1/export` | yes | The account's id, creation time and items |
| `DELETE /v1/account` | yes | Erases the account and everything it holds |

Settings: `PORT` (5181), `MAX_ACCOUNTS` (100), `ITEM_QUOTA` (1000), `HOST` (127.0.0.1) and
`ALLOWED_HOSTS` (extra `name:port` Host values for a TLS reverse proxy in front).

## Layout

- `spec/accounts/index.md`: stories and rules, each with its Quint model.
- `src/store.ts`: the pure core and the strict decoders. `src/server.ts`: the HTTP shell
  (`createServer`, used by the tests). `src/main.ts`: reads the settings and listens.
- `test/store.test.ts` and `test/server.test.ts`: one test per rule, each citing the rule it checks.
- `data/store.json` (mode 600) and `data/audit.jsonl`: git-ignored, written on this machine only.
- `.agent-configs/specs.toml`: the spec registry. `x.json`: the spec kit settings.

## CI

`.github/workflows/spec-check.yml` runs `agentctl spec check --repo . --frozen` when started by
hand from the Actions tab. Running it on every pull request is the repository owner's decision:
`agentctl ci init --repo . --triggers pr --apply`. The frozen check fails until a person has
signed off the specs with `agentctl spec accept --repo . --apply` and committed the lock file it
writes under `spec/`.
`.agent-configs/managed.json` records the workflow, so `agentctl skills upgrade --repo . --apply`
brings it up to date while you have not edited it, and leaves it alone once you have.
