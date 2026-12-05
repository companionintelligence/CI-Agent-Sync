# Phone agent tools: turbotap and phone-harness

Two tools let an agent operate a phone. This page covers their setup scripts, what each script changes, the risks found in
review, and the steps you still do by hand. Both tools were reviewed on 2026-11-30 from fresh clones, and the review was
checked adversarially. The scripts pin the versions that review covered. They never run the device, cloud, account,
pairing, update or background commands.

## Which fits AR testing

- **turbotap: partial fit.** It drives a real iPhone's UI over Wi-Fi: taps by label or position, drags, typing with
  read-back, app launch and terminate, accessibility snapshots, screenshots and OCR. That covers menus, permission dialogs
  and the 2D UI around an AR view, and it can check the composited frame by screenshot and OCR. It cannot inject camera or
  motion input, and it cannot assert 3D anchor placement. Only one device run is documented (iPhone 17, iOS 26.6.2).
- **phone-harness: poor fit for AR.** Its README says it has no camera, Face ID or multi-touch support, and DRM video renders
  black. Its OCR reads text, not icons. It can navigate labelled controls of an AR app and take screenshots for review. Its
  iPhone path also depends on a private SkyLight API by default.

## What the scripts change

| Command | Changes | Does not |
| --- | --- | --- |
| `setup-turbotap.sh install --apply` | Fetches the pinned commit, builds it with `cargo build --locked --release`, installs `~/.local/bin/turbotap`, and records its SHA-256 | Install from `main`, use `cargo install --git`, or contact the phone or the Mac |
| `setup-turbotap.sh skills --apply` | Installs the `turbotap` skill only, as an edited copy (see below) | Install `turbotap-retro`, or run the upstream install-skill command |
| `setup-phone-harness.sh install --apply` | `uv tool install phone-harness==0.3.3`, with telemetry and the update check off for the install | Install an unpinned release, or run the repository's code |
| `setup-phone-harness.sh telemetry --apply` | Sets telemetry to false in `~/.config/phone-harness/config.json` | Run any phone script |
| `setup-phone-harness.sh skill --apply` | Writes the `SKILL.md` that 0.3.3 prints, with a provenance file | Replace a skill folder it did not install |
| `status`, `verify`, `env`, `deploy-plan` | Nothing (`env` prints two lines for your shell profile) | Edit files |

Every command that changes something prints a plan first and needs `--apply`. `skills --apply` fails unless the skill was
installed or is already at the pinned commit. `--replace` moves an older install to the pinned commit.

The phone-harness scripts refuse to run while a redirect variable is set. The list is in the script's usage text, and only
names are printed. The `.env` files in the agent workspace are read when the CLI starts, so the scripts stop if one exists.

## The turbotap skill is an edited copy

The upstream skill tells agents to run `turbotap unlock` and `turbotap deploy` as recovery steps, to run `turbotap otp-type`
for SMS codes, to install with an unpinned `curl ... | sh` or `cargo install --git`, to run `turbotap install-skill`, and to
run the `turbotap-retro` review. `turbotap install-skill` writes both bundled skills and replaces a folder named `turbotap`
without a provenance check. The `turbotap-retro` review tells agents to edit upstream source and open pull requests.

The pack replaces each of those lines with text that waits for the owner's approval, or points at `setup-turbotap.sh`. Each
replacement must match the pinned text exactly once, and the install stops if a forbidden form survives. Read the installed
copy at `~/.claude/skills/turbotap/SKILL.md` before you use it.

## Before you apply

1. Use a dedicated test iPhone, and a dedicated Mac account for signing.
2. Keep the iPhone on an isolated Wi-Fi segment, or firewall port 8100 so that only the turbotap host can reach it. The
   control API is plain HTTP with no authentication. The client-side checks (stop file, app guard, deny filter) live in the
   turbotap CLI, so a direct call to a fast route does not run them.
3. Set `stop_file`, `allowed_apps` and `deny_also` in `~/.config/turbotap/config.json`. Without `allowed_apps`, the app guard
   does not run. Keep the stop file where you can reach it.
4. Set `DO_NOT_TRACK=1` and `PHONE_HARNESS_NO_UPDATE_CHECK=1` in your shell profile. `./scripts/setup-phone-harness.sh env`
   prints both lines. Set them before the first run of any phone-harness command.
5. Unset the redirect variables listed in the phone-harness script's usage text. The script refuses to run while they are set.

## Commands

```bash
./scripts/setup-turbotap.sh status
./scripts/setup-turbotap.sh install            # plan
./scripts/setup-turbotap.sh install --apply
./scripts/setup-turbotap.sh skills --apply
./scripts/setup-turbotap.sh verify

./scripts/setup-phone-harness.sh status
./scripts/setup-phone-harness.sh install --apply
./scripts/setup-phone-harness.sh telemetry --apply
./scripts/setup-phone-harness.sh env
./scripts/setup-phone-harness.sh skill --apply
./scripts/setup-phone-harness.sh verify
```

## Device and Mac steps (manual)

**turbotap**

- `turbotap deploy` builds and launches WebDriverAgent on the phone. The CLI runs the deploy script it embeds with `bash`, on
  your machine. Only that script's remote steps use SSH, to the Mac. Those steps clone upstream WebDriverAgent at a pinned
  commit, apply the patch, run `xcodebuild`, read a plaintext keychain password file, unlock a signing keychain, add it to
  the user's keychain search list, copy provisioning profiles, and kill the running runner for that device. Read the
  script before you run it. After `setup-turbotap.sh install --apply`, the pinned checkout has it at
  `~/.local/share/ci-agent-sync/tools/turbotap/src/scripts/deploy_wda_mac.sh`.
- `turbotap unlock` types a passcode from `passcode_cmd` or `WDA_PASSCODE`. On the stock WebDriverAgent path, the research
  found the fallback sends each passcode digit in a plain HTTP request.
- `turbotap otp-type` reads the newest six-digit code from the Mac's Messages database over SSH and types it into the phone.
  Leave it off unless you need it.
- `turbotap install-skill` writes both bundled skills. Do not run it. The pack's copy is the reviewed one.
- There is no uninstall command. Removing the runner from the phone, the keychain change, and the profile copies is manual.

**phone-harness**

- macOS 15 or newer, the iPhone Mirroring app, and an iPhone on iOS 18 or newer signed in to the same Apple ID, nearby,
  locked, with Bluetooth and Wi-Fi on.
- The terminal or agent app needs Accessibility and Screen Recording (System Settings > Privacy & Security). Screen Recording
  takes effect after the app restarts.
- Android: `brew install android-platform-tools`, then USB or wireless debugging on the phone.
- Cloud features cost money or create accounts: `cloud login`, `cloud keys`, `cloud start`, `cloud reserve`. No script runs
  them. Read the cloud section of the upstream README before you use them.

## Risks found in review

- turbotap's control port is unauthenticated HTTP. Any host that can reach port 8100 can call the fast routes, including
  typing and screenshots.
- turbotap's deploy path passes team, bundle and device values to a remote shell without format checks. It also trusts fixed
  `/var/tmp` paths, and `WDA_SRC` can point at a working copy that gets force-checked-out.
- turbotap writes a timing log by default (`~/.local/state/turbotap/timings.jsonl`). It records verbs and short arguments.
- turbotap's own `install-skill` and its upgrade refresh replace folders without a provenance check. The pinned copy's
  install steps are replaced for this reason.
- phone-harness telemetry is on by default. When it is on, each run posts the script text and the end of its output to
  PostHog. The setup turns it off, but the variables above must be set before the first run of any command.
- phone-harness runs scripts as unrestricted Python with your privileges. For the plain CLI, the agent host's permission
  prompt is the only gate.
- A checkout install of phone-harness tracks the default branch and pulls it on update. The pinned install does not.
  `phone-harness update` on a uv install upgrades to the newest release, outside the pin, so do not run it.
- The phone-harness install is pinned by version, not by the wheel's hash. Compare a downloaded wheel with a build of the
  reviewed commit before you rely on it.

## Re-review before you move a pin

Read the upstream diff between the old and new pin, redo the review, then update `PINNED_COMMIT` in
`scripts/setup-turbotap.sh`, `PH_VERSION` in `scripts/setup-phone-harness.sh`, the `turbotap-skills` entry in
`integrations/skills.yaml` (its replacements must still match the new text exactly once), and the expected values in
`src/phone-tools.test.ts`.

## Open questions

- Whether PyPI release 0.3.3 is built from commit `f5096606`. Compare a downloaded wheel with a build of that commit.
- Whether upstream WebDriverAgent binds to all interfaces or only the phone's Wi-Fi address.
- Where a phone-harness skill copy that this script did not install came from, and whether it matches the pinned text.
- Whether iPhone Mirroring, or a cloud iPhone, shows live camera content for an AR app.
- Whether the turbotap replacements still match after the next upstream release. The installer stops when they do not.
