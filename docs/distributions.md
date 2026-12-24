# Local distributions

Build a single engine tree with the compiled CLI, Atlas web assets, and the
production dependencies from the lockfile. The macOS archive and desktop app
carry the pinned Node 22 runtime. The OCI image runs the same engine with the
Node runtime in its digest-pinned base image.

The builds run from a source checkout:

- Run `npm ci` first.
- Commit first. The engine stage refuses every file that git does not track at
  `HEAD`, so local notes, keys and settings cannot get into a build. Uncommitted
  edits to tracked files are packed as they are.
- Each stage needs a destination that does not exist yet, and removes it again
  if the stage fails.

The native and desktop stages need macOS.

Restore rewrites paths under the backup's home folder and project to the
restore's home and project. Other paths stay as written. That includes your
computer's own paths when you back up inside the container, whose home is
`/data/home`.

## Files of your own

An update replaces the folder of an installed build (the bundle, the app, the
image or a package), so what it makes goes to the state folder,
`~/.local/state/ci-agent-sync` unless `CI_AGENT_SYNC_STATE` or `XDG_STATE_HOME`
says otherwise. `agentctl render`, `agentctl export-report` and
`agentctl platform evidence` refuse an output folder inside the install, or one
that holds it.

Two files that you write are read from the state folder too:

- `sync-targets.yaml` lists the targets of `agentctl sync`. Start from
  `sync/targets.yaml.example` in the build's copy of Agent Sync.
- `machine-profile.yaml` is the machine profile. Start from a file in its
  `profiles/machines/`.

`agentctl sync` exits 3 when it has no target to sync, or skipped one because it
has uncommitted changes or a detached HEAD.

## Native CLI bundle

```sh
scripts/package-distributions.sh engine /tmp/agent-sync-engine
scripts/package-distributions.sh native /tmp/agent-sync-engine /tmp/agent-sync-native arm64
```

Use `x64` to package the Intel runtime. The output folder holds the bundle, its
`.tar.gz` and a `.sha256` file that `shasum -a 256 -c` checks a copy against.
Building the same sources again on the same Mac gives the same archive.

Extract the archive wherever you keep local tools and add its `bin` folder to
`PATH`, or link `agentctl`, `agent-sync` and `agent-atlas` into a folder on your
`PATH`. Run `agentctl backup`, `agentctl restore` or `agent-atlas`. The bundle
includes its own Node and puts it at the end of `PATH`, so your own `node` still
runs your tools.

Some commands need programs that are not in the bundle. `agentctl fallbacks` and
`agentctl marketplace audit` run with the Ruby that comes with macOS.
`agentctl ledger`, `agentctl fleet smoke` and `agentctl credentials set` with
1Password need Ruby 3: run `brew install ruby` and add it to your `PATH` as
Homebrew says. Commands that read repositories need git, from Apple's Command
Line Tools.

```sh
python3 scripts/smoke-package-recovery.py native /path/to/extracted/bundle
```

## OCI image

The image runs `backup` and `restore` only. Other commands need zsh, Ruby, git or
ripgrep, which it does not have, and it says so. It runs as UID 1000, reads
harness settings from `/data/home` and keeps snapshots in `/data/state/backups`.
The stock CI Hub Dockerfile remains available for the separately deployed spec
verification console.

```sh
scripts/package-distributions.sh container /tmp/agent-sync-engine /tmp/agent-sync-container
docker buildx build --platform linux/arm64,linux/amd64 \
  --tag ci-agent-sync:0.2.1-recovery --build-arg VERSION=0.2.1-recovery \
  --output type=oci,dest=ci-agent-sync.oci.tar /tmp/agent-sync-container
```

The build needs Docker's containerd image store, or a `docker-container` builder
(`docker buildx create --driver docker-container --use`). Importing the archive
with `docker load` needs the containerd image store. The image needs no network
to run.

The container sees only what is in `/data`. Copy the settings to back up into a
volume as the image's user, naming the files you have, then back up. OpenCode's
file is `.config/opencode/opencode.json` or `opencode.jsonc`. With `-h`, `tar`
copies what a link points to, so settings linked from a dotfiles folder come
along:

```sh
docker load -i ci-agent-sync.oci.tar
(cd "$HOME" && COPYFILE_DISABLE=1 tar -h -cf - .codex/config.toml .claude/settings.json .claude.json \
  .config/opencode/opencode.jsonc) |
  docker run --rm -i --network=none -v agent-sync-data:/data --entrypoint tar \
  ci-agent-sync:0.2.1-recovery -xf - -C /data/home
docker run --rm --read-only --network=none -v agent-sync-data:/data \
  ci-agent-sync:0.2.1-recovery backup
docker run --rm --read-only --network=none -v agent-sync-data:/data \
  ci-agent-sync:0.2.1-recovery backup list
```

The copies in the volume are your original files, secrets included; only the
snapshot is redacted. Keep the `-v` mount on every command: without it the
snapshot goes away with the container. To copy the snapshots out of the volume,
and to copy one into a volume elsewhere (`SNAPSHOT` is its folder name):

```sh
mkdir -p agent-sync-backups
docker run --rm --network=none -v agent-sync-data:/data --entrypoint tar \
  ci-agent-sync:0.2.1-recovery -cf - -C /data/state/backups . | tar -xf - -C agent-sync-backups

COPYFILE_DISABLE=1 tar -C agent-sync-backups -cf - SNAPSHOT |
  docker run --rm -i --network=none -v agent-sync-data:/data --entrypoint tar \
  ci-agent-sync:0.2.1-recovery -xf - -C /data
docker run --rm --read-only --network=none -v agent-sync-data:/data \
  ci-agent-sync:0.2.1-recovery restore /data/SNAPSHOT
```

On Linux, a folder of your own can take the volume's place if the container runs
as you:

```sh
mkdir -p agent-sync-data/home agent-sync-data/state
docker run --rm --user "$(id -u):$(id -g)" --read-only --network=none \
  -v "$PWD/agent-sync-data:/data" ci-agent-sync:0.2.1-recovery backup
```

See the [recovery runbook](recovery.md) for previews, checksums and restore. In
the container, restore writes into `/data/home`.

The smoke test backs up and restores in two fresh folders and checks that a
second restore changes nothing. Docker has to be able to mount the temporary
folder; with a Docker VM that shares only some folders, set `TMPDIR` to one of
them.

```sh
python3 scripts/smoke-package-recovery.py container ci-agent-sync:0.2.1-recovery --platform linux/arm64
```

## macOS desktop app

Build the release wrapper with the bundled engine enabled. Supply the expanded
native staging folder for the same processor.

```sh
(cd desktop/src-tauri && cargo tauri build --features bundled-engine --bundles app --no-sign)
scripts/package-distributions.sh desktop \
  /tmp/agent-sync-native/CI-Agent-Sync-0.2.1-recovery-macos-arm64 \
  "desktop/src-tauri/target/release/bundle/macos/CI Agent Sync.app" \
  /tmp/agent-sync-desktop
```

The stage checks that the app was built with `bundled-engine` and for the same
processor as the engine, adds the licences of the app's Rust crates, and names
the disk image after that processor. Set `AGENT_SYNC_SIGN_IDENTITY` to a local
Developer ID Application identity to sign the engine, app, and disk image. The
packaging command creates a local artifact with no publication or notarization
step. The app opens Atlas Backups and keeps snapshots in the current account's
Agent Sync state folder. To install it, copy the app from the mounted disk image
to the desired Applications folder.

The app asks your login shell for `PATH` and for `CODEX_HOME`,
`CLAUDE_CONFIG_DIR`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`,
`CI_AGENT_SYNC_STATE`, `HERMES_HOME`, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`
and `CI_ROOT`, so it reads and writes the same folders as your tools in a
terminal. A relative value is not used.

The desktop smoke test copies the installed app and gives the copy its own bundle
identifier, so your app's preferences are left alone. It opens the copy's
window, checks that the window ran the console and followed a variable set by a
shell startup file, uses Atlas's preview and confirmed restore endpoints against
fresh homes, and removes the copy's preferences afterwards.

```sh
python3 scripts/smoke-package-recovery.py desktop "/path/to/CI Agent Sync.app"
```
