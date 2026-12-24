#!/bin/sh
# The container's entry point (docs/hub.md): make the data folders, then run the console in Hub
# mode under tini, which takes this shell's place as PID 1. The sign-in key goes to the console on
# file descriptor 3, never in its environment or tini's: Linux keeps a process's starting
# environment readable in /proc/<pid>/environ for as long as it runs. The console also ignores
# SIGUSR1, which would otherwise let a process of the same user open Node's inspector on it.
# Extra container arguments go to the console, which refuses a second --bind, --port or --key-fd.
set -eu

store=/opt/ci-agent-sync
data=/data

# The console writes its home, state (backups among it) and the store's local/ folder (render, evidence).
# The workspace, /data/repos, may be a folder the owner binds, even read-only.
for folder in home state local repos; do
  if ! mkdir -p "$data/$folder" 2>/dev/null || { [ "$folder" != repos ] && [ ! -w "$data/$folder" ]; }; then
    echo "$data/$folder cannot be written: mount a volume or folder at $data that user $(id -u) can write." >&2
    exit 1
  fi
done
# Docker makes a missing /data/repos as root when a folder is bound under it. The console starts,
# as the workspace may be bound read-only, but New app cannot add a project to it.
if [ ! -w "$data/repos" ]; then
  echo "$data/repos is not writable by user $(id -u): New app cannot add a project there. See docs/hub.md, \"The workspace starts empty\"." >&2
fi

set -- node --experimental-strip-types --no-warnings --disable-sigusr1 "$store/src/cli.ts" atlas \
  --hub --bind 0.0.0.0 --port "${CI_AGENT_SYNC_PORT:-18802}" "$@"

if [ -n "${CI_AGENT_SYNC_KEY:-}" ]; then
  unset sign_in_key
  sign_in_key=$CI_AGENT_SYNC_KEY
  unset CI_AGENT_SYNC_KEY
  exec /usr/bin/tini -- "$@" --key-fd 3 3<<EOF
$sign_in_key
EOF
fi
# Without a key the console says why it does not start.
exec /usr/bin/tini -- "$@"
