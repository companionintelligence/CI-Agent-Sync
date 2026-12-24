# Recovery runbook

Use this sequence when a desktop harness, gateway, or local model appears
busted:

```sh
./bin/agentctl backup
./bin/agentctl doctor --json
./bin/agentctl harness-smoke
```

## Back up configuration

Open **Backups** in the local Atlas sidebar to preview files, capture a snapshot,
and see which snapshots completed. Only a local console offers it: with
`--allow-remote` and in [Hub mode](hub.md) it does not. The CLI provides the same
operations. The [packaged builds](distributions.md) include both.

```sh
agentctl backup --dry-run
agentctl backup
agentctl backup list
agentctl backup --output ~/agent-setup-backup --repo ~/work/my-project
```

New snapshots default to `~/.local/state/ci-agent-sync/backups/`. When set,
`CI_AGENT_SYNC_STATE` takes precedence over `XDG_STATE_HOME/ci-agent-sync`.
Choose a fresh directory for each `--output`. Snapshot directories and config
files are private to the owner on POSIX systems. The manifest is published last
and includes SHA-256 checksums. A backup that would capture no file fails and
says where it looked. A config file that cannot be read or parsed is left out:
Atlas marks the snapshot **Partial**, and the CLI returns exit 1. A snapshot made
from the CLI also holds `doctor.json`, a health report of the source machine with
the home folder and secrets masked, which restore ignores.

A backup captures the Codex, Claude Code and OpenCode files in the table below,
and with `--repo` those of that project. The project folder cannot be your home
folder or a folder that holds it. For Claude Code, the mixed-state
`.claude.json` contributes only user MCP servers. It also copies the config of
OpenClaw, Hermes, Gemini CLI, Copilot CLI, Antigravity, Pi, AiderDesk, VS Code
and Claude Desktop for reference: restore never writes these, and more of their
values are hidden.

Not included: instructions (CLAUDE.md, AGENTS.md), prompts and commands, agents, skills and plugins, Claude Code's local-scope MCP servers, Codex project trust and rules files, sign-ins and history.

Codex `rules/*.rules` files, `hooks.json` and profile files
(`<name>.config.toml`) are not copied either, nor are OpenCode's config files in
`~/.opencode`, or its agent or mode files named after a built-in agent (`build`,
`plan`, `general`, `explore`), by file name or by a `name` in their front matter.
Backup and restore name the ones they found, so you can copy them by hand.

App databases, device identities and model caches are not copied either.

A file may be up to 8 MiB, and `.claude.json` up to 64 MiB. A config file that
is a symbolic link is read when it points inside your home folder or the tool's
config folder. A link in a project, or one that leads elsewhere, is reported and
not followed. A link to a file that does not exist is reported too.

### What is redacted

Backup removes the values of environment and header blocks, settings with secret
names, secret command-line flags, passwords given to `curl`, `sshpass`, `mysql`
and `docker login`, and keys inside web addresses. References such as
`${VARIABLE}`, `{env:VARIABLE}` and `op://vault/item/field` stay readable. Mail
addresses and your tailnet name are replaced, and the home and project paths
become placeholders. A permission rule is kept exactly as written, or replaced
whole by `<redacted>` when it holds a credential. `manifest.json` lists what was
redacted in each file.

Redaction is best effort. A secret with no recognisable shape, in no known place,
can pass through. Review a snapshot before sharing it.

## Restore configuration

Copy the snapshot directory to the destination account. Close the harnesses
before applying changes. Use **Preview restore** in Atlas or run the CLI without
`--apply`. Atlas restores only snapshots in the backups folder named above, so
copy one there first; the CLI takes any folder. Supply the destination folder with
`--repo` if the snapshot includes project config. This maps one explicitly
selected project to another.

```sh
agentctl restore ~/agent-setup-backup --repo ~/work/my-project
agentctl restore ~/agent-setup-backup --repo ~/work/my-project --apply --expect PLAN_HASH
```

Copy the plan hash from the preview. With `--expect`, restore stops if the
snapshot or a destination changed since that preview. Give the snapshot folder's
path, as `agentctl backup list` prints it. The CLI accepts `--apply`
as explicit confirmation. Atlas requires the matching preview and a confirmation
dialog. A file that does not match its checksum blocks the restore. Legacy
snapshots under `local/backups/` can be opened by path. Restore reads files
supported by these adapters:

| Harness | Configuration restored |
| --- | --- |
| Codex | User `config.toml` and project `.codex/config.toml`. The destination can set `CODEX_HOME`. |
| Claude Code | User settings and MCP servers, project settings including local settings, and the project's `.mcp.json`. The destination can set `CLAUDE_CONFIG_DIR`. |
| OpenCode | User and project `opencode.json` and `opencode.jsonc`, a project's `.opencode/opencode.json` and `.opencode/opencode.jsonc`, plus file and directory overrides when configured on the destination. |

The preview lists everything a restore would add, and marks what runs a command,
changes permissions, is a network address, or names a path that does not exist
on this machine. Each hook is listed on its own, and one with more than a command
and a timeout is shown as JSON. A hook that can approve a call, or that answers
permission requests, is listed twice, once for each mark: it runs a command and
it changes permissions. Read these before applying. A character that would hide,
reorder or break up text is escaped or marked, and Atlas counts a long run of
blank ones instead of drawing it. A long value may take scrolling to read to its
end, so check the file in the snapshot when a value is not clear. The checksums
show that the files match their manifest, not who made the snapshot.

### What stays as it is

Restore only adds what is missing. Source home and project paths are mapped to the
destination. Only paths under the backup's home folder and project are mapped:
any other absolute path is written as it was, and the preview flags the ones that
do not exist on this machine. A setting that points into the backed-up project is
restored only with `--repo`.

- A `hooks` block, Claude Code's `sandbox` block, Codex's
  `sandbox_workspace_write` and `permissions` tables, and an OpenCode
  `permission` block that the destination already has are left whole. Nothing is
  added inside them, and the preview names what is therefore not in force.
- Claude Code's `permissions` is the exception: a `deny` or `ask` rule that no
  file there has is added, since it only restricts.
- An MCP server, provider, profile, agent or command that the destination already
  names is left out whole. Any config file of that tool counts, user or project,
  and either OpenCode layout (`provider` and `providers`, `mcp` and
  `mcp.servers`), as do OpenCode's agent and command files and Codex's profile
  files. Filling an entry in could send your key to another address.
- A setting that another config file of the same tool and scope already sets
  counts as set: `settings.json` and `settings.local.json`, the OpenCode config
  files, or the hooks in Codex's `hooks.json`.

The preview lists these as kept.

### What is left out

A redacted value is never written. A server definition that lost a value is
skipped whole, and so is a Codex model provider, which `model_provider` then does
not select unless the destination, the same file or a user file being restored
has a provider of that name whole. In deny, ask and hook lists the entries that
survived whole are restored, and the preview names the others. Reconnect
credentials with the native harness before using restored tools.

### Permission settings

Restore takes a permission setting to loosen a tool unless it knows that the
value only restricts it. Permission settings are:

- Claude Code: `permissions`, `sandbox`, `autoMode`, the settings that skip a
  prompt or switch a protection on or off (such as `disableAllHooks`,
  `enableAllProjectMcpServers`, `remoteControlAtStartup`, `crossSessionInbound`
  and `worktree.bgIsolation`), the lists of allowed and denied MCP servers and
  HTTP hooks, and hooks that answer permission requests.
- Codex: approval, sandbox, permission, shell environment, web search, app and
  related feature settings, and tool approval modes, in profiles too, and hooks
  that answer permission requests.
- OpenCode: `permission` and `tools` settings at any depth, `share`, `autoshare`
  and `default_agent`.

A `PreToolUse` hook whose command returns `allow` or `approve` loosens too.
Restore only reads the command's text, and any `PreToolUse` hook can approve a
call, so read each one before applying. So does an auto mode `hard_deny` or
`soft_deny` list without `$defaults`, which replaces the built-in rules, though
each entry in it is a restriction.

A machine has settings of its own for a tool when one of its config files sets a
permission setting or has hooks: the user and project files, OpenCode's
`config.json` and `~/.opencode`, and Codex's profile files. So does a Codex
project marked untrusted, a Codex rules file that forbids, denies or prompts, an
OpenCode agent file that denies, asks or turns a tool off, and a config file that
cannot be read. A Codex project marked trusted and the notices Codex records
itself do not count. Neither does an empty block, hook list, or `allow`, `deny`,
`ask` or `additionalDirectories` list. Another empty list, such as
`allowedMcpServers: []`, is a choice.

On a machine without settings of its own, every permission setting in the
snapshot is restored, unless one of its restrictions would be missing.

On a machine with them, restore adds none of that tool's permission settings,
whatever their value, except these:

- Claude Code `permissions.deny` and `permissions.ask` rules,
  `deniedMcpServers`, and `disableBypassPermissionsMode` or `disableAutoMode` set
  to `"disable"`.
- A restrictive setting inside an entry that restore adds, such as a new Codex
  MCP server or profile. A `sandbox_mode` is left out where the machine uses a
  permission profile, which it would switch off, and a new profile does not turn
  hooks back on where they are off.
- Claude Code `permissions.allow` and `additionalDirectories`, each when no file
  there sets it. They stay out where the machine has a setting that an allow rule
  gets round, such as a sandbox, auto mode or `dontAsk`, and where a restriction
  in the snapshot would not be in force. An allow rule never overrides a deny or
  ask rule.
- OpenCode permission rules that restrict, when the destination has no permission
  rules or `tools` map, and `share` or `autoshare` values that restrict. Where it
  has rules or a map, no rule and no `tools` entry is added: the last matching
  rule wins, so even an added `deny` can undo one of yours.

A restriction that is not added is named as not in force. When any restriction in
the snapshot would not be in force after the restore, no setting that loosens that
tool is added, on any machine. That is so when a deny or ask rule, a hook or a
sandbox setting:

- was redacted or cannot be used;
- is not added to this machine, or belongs in a block that is left whole;
- is a hook, and the machine or the project switches hooks off
  (`disableAllHooks`, or Codex `features.hooks = false`). Such a hook is still
  written where it can be, and the preview says that it does not run;
- is in a Codex rules, hooks or profile file, an OpenCode agent file or a
  `~/.opencode` config that was not copied;
- is in a project file and no `--repo` was given.

A restriction holds without being added, and is not named, where a main user
file of the destination already has it, or where it is the tool's default, as
`disableAllHooks: false` is. Either counts only if no config file there, and
none being restored, sets it otherwise; a hook or an entry of a Claude Code list
in the user's file needs no such check, since every file adds to those.
`defaultMode: "default"` is a default only where a user file disables auto mode,
since Claude Code can otherwise start in that. An empty list of what is denied
restricts nothing. OpenCode's permission rules and `tools` entries, of which the
last that matches wins, and lists of what is allowed, where each entry allows
more, never hold this way.

Withheld settings are listed by name with the reason. Check them, then copy any
you want by hand from the files in the snapshot.

### How files are written

An existing file keeps its file mode, and keeps its comments where Agent Sync
can add to it in place. The preview says when a file has to be rewritten. A
destination that is a symbolic link, or that cannot be read, is skipped and the
other files are restored. A destination with several hard links gets a new file,
and its other names keep the old contents.

Where two files of a snapshot lead to one file on the destination, as when the
project folder holds your own settings, that file is restored once and the other
is listed as skipped. A skipped file names the restrictions in it that are not in
force.

Apply writes each file atomically and rolls back completed writes if a later
write fails. A staging folder that cannot be removed is named in the result: it
can hold your settings, so delete it yourself. After a restore that replaced
files, the originals are kept in a folder under `restore-rollbacks/` in the Agent
Sync user state directory, and the CLI prints it. These copies are not redacted.
Delete the folder when you no longer need it.

## Interrupted restore

While it runs, a restore holds the lock folder `restore-rollbacks/active`. If it
is interrupted, the next restore stops and names the folder with its recovery
copies. Make sure no restore is still running, close the harnesses, then:

1. Open `manifest.json` in the recovery folder. It gives each destination, the
   copy of the original (none for a new file) and a staging folder.
2. For each destination, keep the file, copy the original back, or remove a newly
   created file.
3. Delete any staging folder that remains, named `.agent-sync-restore-*` beside
   the destination. It can hold your configuration with its secrets. A
   `.gitignore` inside keeps git from picking it up.
4. Delete `restore-rollbacks/active`.

## Repair a service

For a service that is reachable but unauthenticated, set the credential through
1Password and retry the health check. Do not paste it into a config file:

```sh
./bin/agentctl credentials set omlx
./bin/agentctl credentials status
```

For OpenClaw, stop the desktop app before repairing its gateway state. Preserve
the existing identity and session database. If the dashboard says it cannot
claim a persisted device identity, use **Debug → Reset Remote Tunnel**, then
reconnect to the local loopback gateway and rerun
`agentctl harness-smoke --live-local`.

When the desktop app and standalone CLI are different releases, use the
desktop-matched wrapper if one exists. A schema migration needs the gateway
stopped first; the wrapper's `doctor --fix --non-interactive` keeps the
pre-repair capture and the existing device identity, then the gateway must be
started again before health testing.

## Sync failures

Inspect the plan first. Applying a plan to a clean checkout creates a
timestamped backup before an existing file is replaced or an explicit deletion
is applied. `agentctl sync` exits 1 when a target fails, and 3 when it has no
target to work on or skipped one because it has uncommitted changes or a
detached `HEAD`.
