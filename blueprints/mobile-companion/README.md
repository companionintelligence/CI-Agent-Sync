# {{name}}

A phone companion for your computer, scaffolded from the CI Agent Sync `mobile-companion`
blueprint. The phone app is an installable web app (PWA); the computer runs a small Node
server that only listens on 127.0.0.1. You pair a phone by typing a code the computer's
terminal shows you. No runtime dependencies: Node 22 runs the TypeScript directly.

```sh
npm install            # TypeScript, Node types and the pinned Quint CLI (dev only)
npm test               # rule-citing tests, HTTP tests on a random port, a service worker test
npm run dev            # http://127.0.0.1:5180/ ; then type: pair
agentctl spec check --repo .
```

## Reach it from the phone

The server never listens beyond this machine. Pick one way in:

- **USB (Android).** `adb reverse tcp:5180 tcp:5180`, then open `http://localhost:5180/` on the
  phone. `localhost` counts as a secure origin, so the service worker and install work.
- **Your own HTTPS reverse proxy.** For example `tailscale serve --bg 5180` serves it to your
  tailnet over HTTPS. Start the companion with that origin so it answers to the proxy's host name:
  `PUBLIC_ORIGIN=https://<your-machine>.<your-tailnet>.ts.net npm run dev`.

Then type `pair` in the terminal, enter the six digits on the phone with a name for it, and use
`devices` and `revoke <id>` to manage phones. A code works once, expires in two minutes and is
withdrawn after five wrong tries. Revoking a phone stops its key at once.

## Layout

- `spec/pairing/index.md`: stories and rules, each with its Quint model.
- `src/pairing.ts`: the pure pairing rules and strict decoders. Time and randomness are passed in.
- `src/server.ts`: the HTTP shell (`createCompanion`, used by the tests). `src/main.ts`: listens on
  127.0.0.1 and reads the owner's commands from the terminal.
- `public/`: the phone app. `sw.js` caches the shell under a versioned name and never caches `/api/`;
  bump `CACHE` when a shell file changes. Some browsers want 192 and 512 pixel PNG icons in
  `manifest.webmanifest` before they offer to install.
- `test/`: one test per rule, each citing the rule it checks, plus HTTP and service worker tests.
- `data/devices.json` (mode 600): paired phones with key hashes only; git-ignored.

| Route | Key | What it does |
| --- | --- | --- |
| `POST /api/pair` | no | `{ "code": "123456", "label": "Pixel" }` pairs while the code is live; returns the key once |
| `GET /api/hello` | yes | The phone's id and name, and the computer's time |
| `POST /api/unpair` | yes | The phone unpairs itself |

## Porting the core to Dart for a Flutter app

The spec, not this TypeScript, is the source of truth. To build a native client, keep the
server and port `src/pairing.ts` only if the phone must check rules itself (it usually need
not: the computer decides). If you do port it:

- Map each type to an immutable Dart class (`final` fields, `copyWith`) and each function to a
  top-level function with the same name and arguments. Keep it free of I/O.
- Pass time and randomness in, as here: `DateTime.now().millisecondsSinceEpoch` and
  `Random.secure().nextInt(1000000)` belong in the shell, never in the core.
- Port the tests with them, keeping each `// spec/pairing/index.md, "<rule>"` citation, so
  `agentctl spec check` and a reviewer can match tests to rules in both languages.
- Store the device key with `flutter_secure_storage` (Keychain on iOS, Keystore on Android), not
  in plain preferences, and send it as `authorization: Bearer <key>` over HTTPS only.

## CI

`.github/workflows/spec-check.yml` runs `agentctl spec check --repo . --frozen` when started by
hand from the Actions tab. Running it on every pull request is the repository owner's decision:
`agentctl ci init --repo . --triggers pr --apply`. The frozen check fails until a person has
signed off the specs with `agentctl spec accept --repo . --apply` and committed the lock file it
writes under `spec/`.
`.agent-configs/managed.json` records the workflow, so `agentctl skills upgrade --repo . --apply`
brings it up to date while you have not edited it, and leaves it alone once you have.
