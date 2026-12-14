---
name: pico-cli
description: >-
  Load when setting up, checking or repairing PICO CLI (`pico-cli`) for PICO Spatial or PICO Unity
  development, when configuring a PICO project with it, or when a `pico-cli` command fails. Every
  command that changes the machine, a project or an agent tool waits for the owner's approval.
---

# PICO CLI

PICO CLI (npm package `@picoxr/pico-cli`) sets up PICO's development tools for the coding agents on
this machine. `pico-cli setup` runs once per user. `pico-cli project configure` runs once per project
and installs the PICO Spatial or PICO Unity plugin into it.

The official install and setup guide, written for AI agents, is
https://developer.picoxr.com/document/pico-cli-installation-guide.md. Read it before the first step.
This skill adds the owner-approval rule and our policy. It does not copy the guide, and the guide's
own rules still apply. Every flag here comes from the guide. The guide is not pinned, so when it or
the CLI changes, reread both and update this skill in the same change.

The installed CLI's `--help` output is the final authority, as the guide says. Before the first
state-changing command, compare it with this skill. If an option or value here is missing or
different, stop and report the mismatch. Do not guess a replacement.

## Read-only checks

These need no approval:

- `node --version`, `npm --version`, `git --version`. PICO CLI needs Node.js 20 or later, npm and Git.
- `command -v pico-cli` (`Get-Command pico-cli` in PowerShell), `npm prefix -g`, `pico-cli --version`.
- `--help` for `pico-cli`, `setup`, `project configure`, `project detect` and `doctor`.
- `pico-cli doctor` without `--fix`, and `pico-cli project detect`, which only reads a project's configuration.

## Approval first

Each command below changes state. Show the owner the complete command with every value filled in,
say what it changes, and wait for a yes in this conversation. An approval covers that command with
those values only, so a changed value needs a new approval. Add `--yes` only after the owner has seen
the complete command, as the guide asks.

1. `npm install -g @picoxr/pico-cli`. Installs or upgrades PICO CLI globally.
2. `pico-cli setup --agent-tool <TOOLS> --region <cn|row|us> --yes --format json`. User-level state:
   saves the region; installs the general plugin for each selected agent tool through that tool's own
   plugin mechanism; registers the global MCP servers `pico-dev-knowledge`, `pico-spatial-editor` and
   `unity-mcp`; prepares a Java runtime and `PICO_HOME` (it uses an existing JDK 21 or later when it
   finds one); installs the Unity CLI and the knowledge data with its uv and Python query service.
   Setup writes nothing into a project. It can take several minutes, so let it finish.
3. `pico-cli project configure --platform <spatial|unity> --project "<PROJECT>" [--workspace-root "<WORKSPACE>"] --agent-tool <TOOL> --yes --format json`.
   Installs PICO's platform Skills and guidance at the resource root, writes `.pico-env.json`, and
   maintains a managed `.gitignore` block in a Git project. Switching a project to the other platform
   replaces the platform plugin for every agent tool already configured there.
4. `pico-cli doctor --fix ... --format json`. Runs the repairs that the read-only check marks automatic,
   which can download or install software. Name the checks and the downloads before asking.
5. Any fallback the guide offers: an agent tool's own CLI (for Qwen Code, `npm install -g @qwen-code/qwen-code`),
   a JDK (`brew install --cask temurin@21`, `winget install EclipseAdoptium.Temurin.21.JDK`, or the
   Temurin installer), a proxy, a mirror, a one-off `--registry <URL>`, a `JAVA_HOME` or `PICO_HOME`
   prefix on one command, or a `PATH` change.

Setup registers the three MCP servers, may download a Java runtime, and installs knowledge data. Say so
explicitly when asking for approval of item 2. The MCP servers start through `npx`, so their first
start downloads packages with the user's own npm configuration.

## Setup values to confirm

- **Region.** `cn`, `row` or `us`, confirmed by the owner and always passed. If setup warns that the
  region does not match the detected environment, report the warning and ask whether to rerun.
- **Agent tools.** The values are in section 3 of the guide. Suggest the tool this agent runs in, and
  add others only when the owner asks. The list is the complete set for this user: a tool that an
  earlier setup configured and that is missing from the list is removed, and projects configured for it
  then report errors in `pico-cli doctor`. Ask whether earlier tools should stay before leaving any out.
  Never use `all` unless the owner asks for every supported tool. Trae IDE is not supported; `traecli`
  is Trae CLI, so ask which one the owner means.
- **Project directory.** The absolute path the owner gave. Never infer another project. With no project,
  skip `project configure` and the development target.
- **Resource workspace root.** Only when it differs from the project, and only once confirmed. When the
  roots match, leave `--workspace-root` out entirely.
- **Development target.** `spatial` or `unity`. `ProjectSettings/ProjectVersion.txt` marks a Unity
  project. A Gradle project whose `gradle/libs.versions.toml` or `build.gradle(.kts)` declares the
  `com.pico.spatial` BOM marks a Spatial project. Markers count only inside the project directory. If
  both markers exist, or neither does, ask.

## Project configure

- Pass only the agent tools whose setup entry reports `status: "configured"`.
- Read `tool_status` (`SUCCESS`, `PARTIAL` or `FAILED`) and `errors[]`. `data` is `null` when the command
  failed before it configured any tool.
  - `SETUP_REQUIRED`: run setup first.
  - `AGENT_HOST_NOT_SET_UP`: rerun setup with that tool included.
  - `PROJECT_PLATFORM_CONFLICT`: the project declares the other platform. Confirm the directory with the
    owner and change no project files.
  - `PROJECT_ROOT_REQUIRED`: the directory is missing or is the home directory. Ask for a project directory.
  - Anything else: report the message and follow Verify.
- Show the owner every `data.hostActions[]` entry, such as trusting the project or approving its MCP
  servers in an agent tool. Those steps belong to the owner.

## Verify

- Run `pico-cli doctor` read-only, with the same `--project`, `--workspace-root`, `--agent-tool` and
  `--platform` values as configure, and leave out any option that was not set. Exit status 0 means every
  check passes, 4 means usable with warnings, and 3 means an error.
- Report each failed, warning or skipped check with its `nextAction`. A skip needs action only when the
  owner needs that capability.
- For each configured tool, `plugin.doctor` should pass. With a project, `project.plugin.doctor` should
  pass too, and `pico-cli project detect` should list the tool under `data.configured.hosts`.
- `--fix` changes only checks that have an automatic `repair` entry. Never run it on your own. Explain
  what it will repair and download, get approval for that exact command, then run it. Read `data.fixed[]`
  and `data.report`: the exit status describes the checks after repair, not whether each repair worked.
  Run `--fix` at most twice for the same check.
- Some manual steps must run in the owner's own shell, such as setting `PICO_HOME` or `JAVA_HOME`. Show
  the command, and say that a new terminal or agent session needs the variable too.
- Ask the owner to close Spatial Editor windows before any manual step that would close them.
- Installing files does not add tools to a running session. Whether the agent tool needs a reload or an
  MCP reconnect is the owner's call. Do not restart the owner's tool, or reconfigure to make tools appear,
  without permission.

## Our rules on top of the guide

- No `sudo`, even where a fallback in the guide mentions it.
- No shell startup edits and no `PATH` changes. Set `JAVA_HOME` or `PICO_HOME` for one approved command
  only, and show the owner how to set it in their own shell.
- No npm configuration changes: no `npm config`, no `.npmrc`, no registry change. A one-off `--registry`
  is allowed only for the install the owner names.
- No hand edits to PICO-managed Skills, MCP or hook files, and no copies into `~/.pico` or `~/.pico-cli`.
  When setup cannot configure something, report it instead.
- The platform Skills that `project configure` installs belong to PICO. Never copy them into this
  repository or into an agent folder by hand.
- Never run a command that still holds a placeholder such as `<PROJECT_ABSOLUTE_PATH>`.
- Never turn off TLS or certificate checks. Download software only from its official vendor channel, the
  owner's package manager, or a mirror the owner names.
- Do not read `.env` files or print secret values.
- An older `pico-spatial-agentic-tools` plugin, or a hand-written `.mcp.json`, can register the same MCP
  servers twice. Report the duplicate. The owner disables the older entry in the agent tool's plugin or
  MCP settings; do not edit those files.

## When to stop

- A flag, subcommand, value or exit code here does not match `--help` or the guide: stop and report the
  mismatch.
- A failure: show the original error and stderr. Retry a network timeout once, unchanged. Use a fallback
  only after approval, and never retry a permission error with `sudo`.
- Node.js older than 20, or a Java runtime without `javac`: ask before changing anything. Check Java with
  `java -version` and `javac -version`.
- Trae IDE: PICO CLI cannot configure it, and no Skills, MCP or hook files may be copied into its folders
  by hand.

## Report

After a run, report the PICO CLI version, the region, each tool's setup result and any removed tools, the
project path and target or "no project", the `project configure` result with `errors[]` and
`hostActions[]`, the doctor result and exit status, each approved `--fix` and its results, the checks
that still need manual action, and any mismatch or blocked step.
