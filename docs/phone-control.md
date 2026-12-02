# iPhone control

CI Agent Sync can discover Turbotap and run a small local bridge for phone readiness, screen reads, and explicitly opted-in UI flows. Phone identifiers, Apple signing state, WebDriverAgent endpoints, and app state remain in the user's local Turbotap config.

## Choose a control path

| Tool | Connection | Setup |
| --- | --- | --- |
| [phone-harness](https://github.com/phone-harness/phone-harness) | The Mac's paired iPhone Mirroring window | Screen capture/accessibility permissions; no WebDriverAgent app on the phone |
| [Turbotap](https://github.com/Maxteabag/turbotap) | A signed WebDriverAgent on the iPhone over Wi-Fi | Xcode signing, Developer Mode, UI Automation, and a local app allowlist |

phone-harness has less device setup. Turbotap supports batched headless flows and was the path verified against a physical iPhone for this integration.

## Commands

`agentctl phone doctor` runs `turbotap preflight --require-ready`. It is read-only and reports lock state, capture readiness, screen size, and recovery guidance. Its JSON omits the WDA URL and session ID.

```sh
./bin/agentctl phone doctor --json
./bin/agentctl phone doctor --device iphone
./bin/agentctl phone read --device iphone
```

`phone read` runs a readiness preflight, then Turbotap's separate OCR and accessibility-tree commands. It stays read-only and works while the stop file is active. If the phone is locked or capture is unavailable, the JSON returns the preflight reason without trying to read the screen.

For a UI flow, pass `--allow-mutations` for that invocation. The bridge also requires non-empty local `allowed_apps`, `deny_also`, and `stop_file` settings. It does not accept Turbotap's `--no-deny`, `--allow-app`, or URL-scheme bypass flags; Turbotap still enforces the app allowlist, deny patterns, and stop file.

```sh
./bin/agentctl phone flow --allow-mutations --device iphone open:Spotify read
```

Use exact controls from the latest `read`, add a location hint when labels repeat, and inspect the result after each tap. Turbotap blocks all `flow` commands while the stop file exists, even a `flow read`; use `agentctl phone read` for read-only inspection in that state. For sensitive fields, use Turbotap's `env:` or `cmd:` input forms so secrets stay out of shell arguments and logs.

## Local setup

Install Turbotap from its [official repository](https://github.com/Maxteabag/turbotap) and follow its [setup guide](https://github.com/Maxteabag/turbotap/blob/main/docs/SETUP.md) to sign and launch WebDriverAgent. The device must be paired, unlocked, and reachable on the local network before `phone doctor` can pass.

Keep `~/.config/turbotap/config.json` outside Git. Configure a device entry with its local WDA URL and UDID, an explicit `allowed_apps` list, a `stop_file`, and `deny_also` rules for irreversible actions. Do not configure a passcode command for routine flows; unlock the phone manually when needed.

Turbotap's `deploy` command uses SSH to the configured Mac host. A local deployment without SSH must build and launch WebDriverAgent with Xcode directly, as described by Turbotap's setup guide. CI Agent Sync only runs the readiness/read/flow bridge; it does not create signing identities, register devices, or store device-specific values.
