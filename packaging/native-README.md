# CI Agent Sync for macOS

This folder includes its own Node.js. Keep the whole folder together, move it somewhere
permanent and add its `bin` folder to your `PATH`:

```sh
export PATH="/path/to/this/folder/bin:$PATH"
```

Back up and restore Codex, Claude Code and OpenCode settings:

```sh
agentctl backup
agentctl backup list
agentctl restore SNAPSHOT            # shows what would change
agentctl restore SNAPSHOT --apply    # writes it
```

`SNAPSHOT` is the path of a backup folder, as `agentctl backup list` prints it.

`agent-atlas --open` does the same in your browser.

- Guides: `lib/agent-sync/docs/distributions.md` and `lib/agent-sync/docs/recovery.md`
- Licences: `LICENSE`, `NOTICE.md`, `THIRD_PARTY.md`, `CREDITS.md` and `runtime/LICENSE` (Node.js)
