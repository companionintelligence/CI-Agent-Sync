#!/bin/sh
# The image holds what backup and restore need. Other agentctl commands need zsh, Ruby, git or
# ripgrep, so they are refused here instead of failing partway.
set -eu
[ "${1:-}" != agentctl ] || shift
case "${1:---help}" in
  backup | restore)
    exec /usr/local/bin/node /opt/agent-sync/dist/cli.js "$@"
    ;;
  help | --help | -h)
    cat <<'HELP'
CI Agent Sync container: back up and restore Codex, Claude Code and OpenCode settings.

  backup [--dry-run] [--repo DIR]
  backup list
  restore SNAPSHOT [--repo DIR] [--apply]

Settings are read from and written to /data/home. Snapshots are kept in /data/state/backups,
so mount a volume or folder at /data to keep them.
HELP
    ;;
  *)
    echo "This image only runs backup and restore, not '$1'. Use the native bundle or a source checkout for that." >&2
    exit 2
    ;;
esac
