# CI Agent Sync console and setup wizard

CI Agent Sync is the local surface for this portable store. It is a small
TypeScript/Node 22 service that serves two pages and a JSON API: the console at
`/` and the mobile-first setup wizard at `/setup`. Neither page uses a frontend
framework, and the service has no long-running dependency beyond the local
process and the pinned YAML parser. The same console also runs in a desktop
window (see [Desktop app](#desktop-app)).

## Start it

```sh
./bin/agent-atlas --open
```

The default address is `http://127.0.0.1:8787/`. Use `--port` when another
local process owns that port:

```sh
./bin/agent-atlas --port 9090
```

The equivalent `agentctl` entry point is:

```sh
./bin/agentctl atlas --open
```

## The console

The console opens on the repository picked in its left column: this store, or
any git checkout under the workspace root (`CI_ROOT`, by default `~/devel/ci`).
The browser only ever sends a checkout's name; the server resolves it from its
own scan of the workspace and never accepts a path.

The main screens cover the selected repository and its current change.

| Screen | What it shows | What it can change |
| --- | --- | --- |
| Home (`#/home`) | The checkout's three steps (Write, Check, Sign off), one button for the next step, four counts (rules, stories, sign-off and notes), its specs and the last check, which opens into the ten check stages | A starter spec. A check run writes only the tools' caches and the run log |
| Change (`#/change`) | Worktree branch and commit, linked pull request and issues, GitHub checks, and the repository verification guide | Copies worktree details for an agent handoff |
| Spec (`#/spec`) | One spec's problems, rules and coverage, with a simulator and the state graph, its Markdown source and every change since sign-off | A spec's Markdown, one rule's section, the sign-off, `prototype/notes.json` |
| Setup (`#/setup`) | A checklist with its progress (the verification tools; agents and the CI check, both optional) and one section at a time: Toolchains, Connect your agents, Skills, Harnesses & MCP, CI check, and under More the Workflows, Operate and Worktrees sections and the portable config wizard | Skill links, portable config, and redacted backups |
| Backups (`#/backups`) | Snapshot previews, saved snapshots, and a restore preview for Codex, Claude Code, and OpenCode. Local console only | Private, redacted snapshots in user state and confirmed additions to selected configuration files |
| New app (`#/new`) | Privacy-first blueprints and a prompt to paste into an agent | A new project folder under the workspace root |

The left column lists the repositories, each with a dot whose word says where
it stands (not checked, checking, failing, needs you or no failures), and the
picked repository's specs under it. Checkouts with neither specs nor a registry
are under Other checkouts. At the bottom are New app, Setup with its progress
(such as 2 of 3), Search, the live-update state, the theme and the version. The
top bar names the repository and the screen and opens the Activity drawer,
which lists the session's jobs, the check's `next:` step, a sync prompt to copy,
and least-privilege Claude Code and Codex commands to run in a terminal. The
console copies those commands; it never starts an agent.

⌘K (Ctrl K), or Search, opens a palette that goes to every screen, spec and
repository, runs the main actions, asking just as their buttons do, and copies
any command the catalog knows; the controls of the editors, of a prototype and
of signing out stay on their screens. Addresses of the earlier views, such as
`#/overview` or `#/pipeline`, redirect to their new places without adding a
history entry. A link that asks for an action (`do=run-check`, `do=link`) opens
its confirmation with Cancel focused, so following a link never writes.

Try it, on the Spec screen, steps through the spec's state machine with Quint,
beside its state graph. It shows the current state as a tree, every invariant
and goal in that state, and each enabled event as a button with its arguments;
Back undoes the last step and Reset returns to `initial`. The graph marks the
last step's event, the modes in the state and the goals reached. The server
keeps no session: every request carries the whole history, and one bounded
`quint run` in a temporary folder replays it from `initial` with the semantics
the check uses. An argument is a candidate when the step's parameter domain
holds it or the state already contains it, and a step whose event is not enabled
is refused. The Quint that runs is CI Agent Sync's own, from its
`node_modules/.bin` or `PATH`, never one inside the checkout, so opening a
clone's spec runs nothing the clone carries. Without it the simulator shows the
pinned install command instead of events. A Quint error names the spec's
Markdown line and column, and the simulator shows the first error, since later
ones usually follow from it.

Every write is one of the fixed actions below, asks for confirmation in the
page first, and needs the page token. Sign-off reruns the check, refuses while
a stage fails, and names in its answer the stages that were skipped or warned
and the rules that were not run.
A spec save writes only an existing `.md` file inside the spec folder, up to
256 KB, and only while the file is still the text Edit source loaded. A new
project goes only into a new or empty folder under the workspace root.

### The Backups screen

Backups previews and creates a redacted snapshot of the harness configurations
on this machine, and restores Codex, Claude Code and OpenCode settings from one.
A project folder is given as a full path or one that starts with `~/`.

The console previews and restores only snapshots in the backups folder, which
is `~/.local/state/ci-agent-sync/backups/` unless `CI_AGENT_SYNC_STATE` or
`XDG_STATE_HOME` moves it. Copy a snapshot made on another machine there first,
or restore it with `agentctl restore`.

Preview backup lists each file with the path it is read from and names the
folder the snapshot goes in. After a backup, the answer also names the files
that matter but are not copied.

A restore preview lists, for each file, every setting it would add with its value
in full, commands, permission changes and network addresses marked; what it does
not add because this machine's own block stays, marked as not in force here; and
what it keeps because this machine already sets it, withholds and why, leaves out
because it was redacted, skips or cannot write. Sentences about the restore as a
whole come above the list. A line break in a value is shown as `⏎`, and a `⏎`
the value itself holds as `\u23ce`. Characters that would hide or reorder text,
or draw as blank space, are shown as escapes such as `\u202e`: among them
bidirectional controls, variation selectors, tabs, spaces other than the
ordinary one, and unassigned and private-use characters. A run of 24 or more
blank or hidden characters is shown as its length. The confirm dialog repeats
the marked settings, each value no more than a few lines tall, and a value or
the dialog with more to scroll to shows a shadow at that edge. After a restore
the screen shows the folder that holds the files it replaced. A partial backup
shows as a warning, on the screen and in Activity.

Not included: instructions (CLAUDE.md, AGENTS.md), prompts and commands, agents, skills and plugins, Claude Code's local-scope MCP servers, Codex project trust and rules files, sign-ins and history.

Only a local console offers the screen: with `--allow-remote` and in
[Hub mode](hub.md) it does not. The terminal console has no Backups screen.

### The Spec screen

The Spec screen shows one literate spec of the picked checkout. Its header has
the title, the file with its line count and owner, one line for the spec's
state, such as "2 problems · 4 of 6 hold · 2 of 2 tested · 9 changes waiting",
and the first sentence of the introduction, with More for the rest. Edit source
sits beside the title, with Review N changes while anything awaits sign-off.
Below are three tabs, Problems, Rules and Coverage; Left and Right move among
them. Without a tab in its address the screen opens Problems when the spec has
any and Rules when it has none, and writes the tab it chose into the address. A
newer status of the checkout repaints the counts, outcomes, tested marks and
test results where they are: rule editors, the simulator, unsaved text and the
prototype frame stay as they are. An address with `do=edit` opens the editor of
the rule it names, and one with `do=signoff` opens the sign-off confirm with
Cancel focused.

**Problems.** A card for each of the spec's problems, such as a rule that broke
on a simulated run, with its seed, a goal that no run reached or a part of the
spec that does not load. Under "For the whole repository" come the problems no
spec holds, such as a failing check stage or a failed test. A broken rule offers
Replay and Open rule, a goal Try it and Open rule, a spec that does not load
Edit source, and a stage or a test Check details. How to fix explains, and where
a command helps, the card shows it to copy. Without problems the tab says what
the last check found, or offers to run one. Waiting for sign-off lists the
sections that changed since sign-off, each linking to its diff in Review; they
are not problems, and the tab's count leaves them out.

**Rules.** The stories in file order, each Tested or Not tested yet. A rule's
card shows the outcome of the last check (holds, broken, not reached or not
checked), the rule's role glyphs, why it has that outcome, with Replay when the
check recorded a seed, the test files that cite it and the start of its prose on
one line. Details shows the whole prose and the rule's declarations, and Show
Quint opens every Details and adds the Quint. Edit opens the rule's editor, and
Try it opens the simulator on the rule.

**Rule editors.** On the Rules tab each rule has an Edit control that opens that
rule alone: its `###` heading up to the next heading. Unsaved text stays when
you switch tabs; the card shows *unsaved draft*, and the tab counts it, until
you save or cancel. Save shows the change as a diff, then writes only that
section; the rest of the file keeps its bytes and its line endings. The server
refuses the save with 409 when the section changed since the editor loaded it
(the editor then offers to keep your text or take the file's), and with 400 when
the text adds or removes a `##` or `###` heading, changes the rule's heading
level, leaves a code fence open, or would give the spec a parse issue it did not
have. Make structural changes in Edit source.

**Try it and Replay.** Try it opens a panel above the rules with the state graph,
its invariants and goals, and the simulator, beside each other in a window 1280
pixels wide or wider while the Activity drawer is closed. Picking a property or
an edge of the graph marks its rule among the cards. Replay on a broken rule asks
the console to run the recorded seed again, once per visit, and starts the
simulator from that run, with the seed in its status line. A console that cannot
replay opens the simulator at `initial` and says to restart it from an
up-to-date checkout. A rule that holds now opens there too, saying there is
nothing to replay, and any other failure shows its message with Try again.

**Coverage.** Stories and tests lists each story with its number of rules and the
test files that cite them, and, while a rule has none, the comment that would
cite it, to copy. Checks in the registry lists the entries of
`.agent-configs/specs.toml`, each with its last result from a check run in a
terminal, and names the spec folder, the mode and where they were read from;
without a registry it gives the command that writes one. Prototype notes, below,
is the third part of the tab.

**Prototype notes.** Prototype notes lists `prototype/<name>.html` in the picked
checkout and shows one in a frame with `sandbox="allow-scripts"`. In comment
mode a click in the frame does not reach the prototype: a small script the
server adds to the page posts the element's short CSS selector, up to 120
characters of its text and the click position (fractions of the frame) to the
console. A click from the keyboard (focus an element and press Enter) is
placed on the middle of the element. Write what should change, and the note
joins the list with a numbered marker over the frame. Notes can be edited,
marked done, reopened and deleted; Save notes writes them to
`prototype/notes.json` (at most 500 notes and 128 KB). A save is refused with
409 when the file changed since the page loaded it, for example because an agent
marked notes done; the page then merges your edits into the file's notes by id
and asks you to save again. Copy prompt copies a prompt that tells an agent to
apply the prototype's open notes and set each one's `status` to `"done"`. The
`prototype` skill describes the file.

**Edit source.** Edit source edits a spec's whole Markdown, as its text (Source)
or as its rules beside the state graph (Side by side), where picking in the graph
marks the rule. Source loads the file with a hash of its text and sends that hash
with the save; the server refuses the save with 409 when the file changed since,
for example because a rule was saved on the Rules tab or an agent edited the
file. Unsaved text stays when you leave, and the header then reads "Edit
source · unsaved". When the file changed under it, Save waits and the editor
shows the file's changes, then lets you keep your text (the save dialog shows
exactly what it would change in the file now), take the file's version, or copy
your text.

**Review diffs.** Review lists what changed since sign-off by section, with every
kind of finding for it, and shows each section once as a line diff: `-` lines
are the signed-off text, `+` lines the text now. The signed-off side is the file
as it was in the last commit that changed `<repo>/spec/lock.json`, cut to the same
story, rule or `//@` contract lines. When git cannot supply it (no lock yet, not
a git checkout, a lock never committed or with uncommitted changes, a file added
since), the current text shows as added and Review says why. A section whose own
lines did not change says why it is listed: a rule whose model uses a symbol
from another rule links to that rule's diff, and the document entry shows the
file's links when a link elsewhere in it changed. Below the spec's own sections
Review links to the other specs with changes and lists what no spec holds: `//@`
contracts in the source and spec files removed since sign-off, which a sign-off
covers too. Sign off, beside the heading, asks first. Opened without naming a
spec, Review starts at the first spec with changes waiting, and when only
changes outside the specs wait it lists those alone. git runs without a shell,
with a 10-second timeout and a 4 MB output cap, on repository-relative paths
only.

### Live updates

A check started on this machine, in a terminal or in another tab, shows up in
every open console tab. `agentctl spec check` and the Run check button append a
`check.started` line to the run log before the check and a `check.finished`
line after it, and the server streams those lines to the page as server-sent
events on `/api/console/events`. While a check runs, its checkout's dot says
Checking and Home's button reads Checking…; when it ends, the dots and the
Activity drawer update, and a toast says where it ran, such as "Check finished
in a terminal: CI-Server - 2 failing". A check that passed while advisory
registry entries failed or did not run says "2 advisory checks did not pass",
as a warning. The chip at the foot of the left column
says Live, Connecting or Offline. An offline tab retries with a growing delay,
and on reconnecting it drops the runs that ended while it was away.

When a check of the picked checkout starts or ends, the console asks its status
again. Only what draws that status redraws: Home, Setup's workflow phases and
the Problems tab of the Spec screen. Everywhere else the left column, the top
bar and the Spec screen's counts and outcomes repaint in place, so an editor, a
draft, the review, the simulator and a prototype's frame stay as they are. A tab
that comes back into view asks again.

A browser opens at most six connections to one host, and a stream holds one for
as long as its tab is open, so the console tabs of one browser share a single
stream: the tab that holds a Web Lock opens it and passes each event to the
other tabs over a BroadcastChannel. A tab opened later is told which runs are
still going, and when the streaming tab closes, the next tab takes the lock and
opens the stream. In a browser without Web Locks or BroadcastChannel each tab
streams alone and closes its stream while it is hidden.

The run log is `runs.jsonl` in the state folder: `$CI_AGENT_SYNC_STATE`, else
`$XDG_STATE_HOME/ci-agent-sync`, else `~/.local/state/ci-agent-sync`. The
folder is created readable by its owner only (0700) and the file likewise
(0600), because each line names the checked folder's absolute path. Past 2 MB
the log moves to `runs.jsonl.1`. A check never fails because its log could not
be written. A `spec check` stopped with Ctrl-C, or that ends before it
finishes, is recorded as stopped, and a run whose process was killed outright
is shown as stopped too.

The stream names a checkout only by its name in the workspace scan. A run in a
folder the scan does not list is not sent. In a stage's text the checkout reads
`.`, the temporary folder `$TMPDIR` and the home folder `~`, and any other
absolute path, such as where a tool is installed, is cut to its last part
(`…/quint`). The server keeps at most 8 streams open (the next request gets
503), follows the log only while a stream is open, and sends a comment line
every 15 seconds so a quiet stream stays open.

### Worktrees

Setup's Worktrees section (`#/setup?section=worktrees`) lists every worktree of
the picked checkout from `git worktree list`, joined with the registry that
`agentctl worktrees` keeps at `<git common dir>/ci-agent-sync/worktrees.json`,
shared by all of the checkout's worktrees and never committed. Each row shows
the branch, the base it was made from and that base's commit then, the agent
that made the worktree, why, its age and its state: registered, unregistered
(nobody recorded it), missing (its folder is gone) or no longer a worktree. The
section runs nothing. It offers the command that fixes each row and the
`agentctl worktrees add` command for a new worktree, and names a worktree by its
folder, or by its path from the checkout when that is at most two folders up,
never by an absolute path. The server asks git without blocking and gives each
git call 5 seconds; a slower git shows an error in the section, and every other
request is answered meanwhile.

```sh
./bin/agentctl worktrees add ../CI-Agent-Sync-docs --branch me/docs --agent claude-code --why "Rewrite the setup guide"
./bin/agentctl worktrees record ../CI-Agent-Sync-spike --agent codex --why "Try the new parser"
./bin/agentctl worktrees list --repo ../CI-Server --json
./bin/agentctl worktrees prune        # drop the entries whose folder is gone
./bin/agentctl worktrees forget ../CI-Agent-Sync-docs
```

`add` runs `git worktree add` on a new branch, without a shell, and refuses a
path that exists, a branch that exists or that git would not accept, and a base
that is not a commit. It records the base and the commit the new branch
started from; `record --base REF` does the same for a worktree made another
way, and recording a worktree again keeps when it was made, and its base unless
`--base` names a new one. `forget` and `prune` change only the registry: no
worktree, folder or branch is ever deleted. Each change is written to a
temporary file and renamed into place under a lock file, so two agents
recording at once both keep their entries. A change rewrites only the entries
it adds, replaces or drops, so fields and notes added to the file by hand stay.
An entry without an absolute path is kept as written but not listed: `list`
warns about it, and the console counts it.

## Desktop app

`desktop/` holds a Tauri v2 shell around the same console. It opens on a small
start page, runs the console and navigates to it. A release build with the
`bundled-engine` feature carries the CI Agent Sync engine and Node 22 inside the
app, needs no checkout or Node on the machine, and opens on Backups (see
[distributions](distributions.md)). The other builds run the console from a CI
Agent Sync checkout with the Node on the machine:

- The checkout is `CI_AGENT_SYNC_ROOT`, the checkout the app was built from, or
  `CI-Agent-Sync` under `CI_ROOT` (by default `~/devel/ci`).
- Node 22.6 or later comes from `NODE`, the PATH of the user's login shell, or
  the usual install folders.
- The console binds to 127.0.0.1 on a free port. The page it serves gets no
  Tauri IPC; only the start page can ask the app to retry.
- Quitting the app stops the console. The console also stops when the app's
  pipe to it closes, so a crash or a force quit leaves no server behind. A
  check still running then stops with it, tools and all, and the run log shows
  it as stopped.

In the app, and in other installed builds such as the npm package or the native
bundle, the "CI-Agent-Sync (this store)" entry is read-only: an update replaces
the folder, and a write inside the app would break its signature. The console
says so there and offers no new spec, sign-off, save or skill link.

```sh
cargo install tauri-cli --version "^2" --locked   # once
npm run desktop:dev      # run the shell against this checkout
npm run desktop:build    # build the app bundle under desktop/src-tauri/target/
```

## Terminal console

```sh
./bin/agent-atlas-tui                                # or: npm run tui
./bin/agent-atlas-tui --url http://127.0.0.1:8787    # attach to a console that already runs here
```

The console in a terminal, written in Rust (`tui/`). It needs Rust 1.88 or newer and builds on
the first run. Without `--url` it starts this checkout's console on a free port on `127.0.0.1`
and stops it when you quit; `--root PATH` starts another CI Agent Sync checkout's console
instead. That console runs in a session of its own, so nothing it runs (1Password's command line,
say) can ask a question on this screen or read your keys; `Ctrl-L` draws the screen again if
something else writes on it. `--url` attaches to a console that already runs on this machine
(loopback addresses only) and leaves it running. It reads the page's token into memory, sends it
only with writes and the reads that need it, and never prints or stores it. When that console
restarts, it reads the new token once the live updates return or a request is refused, and never
sends a refused write again; a console that came back with another workspace is taken up only
when nothing unsaved is held.

It has the browser console's Home, Spec (Problems, Rules, Coverage), Setup and New app screens,
with the repositories on the left, and shows the same status as the web console and
`agentctl status`. It has no Change or Backups screen: Setup previews and creates a backup, and
listing and restoring backups are done in the web console or with `agentctl backup list` and
`agentctl restore`. `1` to `4` pick a screen, `/` opens the command palette and `?` lists every
key. Every write asks first, with Cancel focused. A terminal cannot show a prototype page:
Coverage gives each prototype's address in the web console, to open in a browser. Narrower than
60 columns the left column hides and `w` picks the repository; the console needs at least 40
columns by 12 rows, and below that it only quits. `NO_COLOR` keeps every mark, so no meaning
rests on colour.

On a spec's Rules tab, `e` edits the selected rule, `t` opens Try it to step through the state
machine, and Enter on a broken rule replays it. `s` edits the whole file, `v` reads the changes
waiting for sign-off and `S` signs them off. Prototype notes on Coverage can be reworded, marked
done or deleted, then saved to `prototype/notes.json`; new notes are added in the web console.
On Setup, `l` links the store's skills into the repository; on New app, Enter creates a folder
from a blueprint. A repository the console cannot write into is offered no new spec, sign-off or
skill link, and Home, Review and Connect your agents say why; its editors still open, and a save
is refused. Unsaved text is kept while you move around. Quitting asks first when there is
some, or when a check or sign-off you started is still running on a console it started, which
quitting stops: that check shows as stopped, and nothing is signed off. `SIGTERM` and `SIGHUP`
(closing the window, say) end it the same way without asking, and give the terminal back.

## Wizard flow

| Step | What happens |
| --- | --- |
| 1. Start | Explains the portable/local boundary |
| 2. Vault | Copies the safe 1Password setup commands |
| 3. Agents | Selects the harnesses to keep in the portable plan |
| 4. Profile | Chooses CEO, engineering, or marketing policy |
| 5. Backup | Previews and creates a redacted native-config backup |
| 6. Ready | Shows the next CLI checks and sync commands |

The profile step can generate the ignored `local/rendered/` artifacts for every
supported agent. The backup step creates a redacted snapshot in the Agent Sync
user state directory. In the local console, **Backups** in the sidebar opens saved
snapshots, backup previews, and a confirmed restore for Codex, Claude Code, and
OpenCode. See [The Backups screen](#the-backups-screen) and the
[recovery runbook](recovery.md).

## What the browser can see

| Route | Purpose | Writes |
| --- | --- | --- |
| `/` | The console | No |
| `/setup` | Mobile-first setup wizard | No |
| `/api/console/catalog` | Stages, phases, skills, toolchains, workflows, blueprints, harnesses, bundles and MCP servers | No |
| `/api/console/repos` | Workspace checkouts by name, each with the dot of its status and its folder as `~/…` under the home folder, else as `<workspace>/NAME` or `<store>` (a folder opened from elsewhere as `…/NAME`): never an absolute path | No |
| `/api/console/status?repo=NAME` | One checkout's status: the Write, Check and Sign off steps, the counts, problems, specs, last check and next step, as `agentctl status --json` prints them | No |
| `/api/console/setup?repo=NAME` | The setup checklist: this machine's verification tools (version commands only, kept for 30 s unless `fresh=1`), the checkout's agent links and its CI check | No |
| `/api/console/replay?repo=NAME&spec=MODULE&property=NAME&seed=SEED` | The run that broke an `always` rule, run again from the seed the check recorded, as a history the simulator takes. Needs the page token | No (Quint runs in a temporary folder) |
| `/api/console/specs?repo=NAME` | One checkout's literate specs, review findings and registry | No |
| `/api/console/spec-source?repo=NAME&file=FILE` | One spec's Markdown and its hash | No |
| `/api/console/spec-rule?repo=NAME&file=FILE&rule=KEY` | One rule's section of a spec and its hash | No |
| `/api/console/review-diff?repo=NAME` | Each review finding as a line diff against the signed-off text in git | No |
| `/api/console/prototypes?repo=NAME` | The checkout's `prototype/*.html` files and `prototype/notes.json` | No |
| `/api/console/prototype?repo=NAME&name=FLOW` | One prototype as a sandboxed page, for the console's frame | No |
| `/api/console/simulate?repo=NAME&spec=MODULE&history=B64` | Replay a history of events on one spec's state machine with Quint (at most 50 steps, 4 KB); the state, invariants, goals and enabled events. Needs the page token | No (Quint runs in a temporary folder) |
| `/api/console/toolchains` | Probe of the pinned toolchains (version commands only) | No |
| `/api/console/skills-plan` | Where each default skill is installed | No |
| `/api/console/link-plan`, `/api/console/scaffold-plan` | What `skills-link` and `scaffold` would do | No |
| `/api/console/runtime` | Version, Node, platform, and whether the desktop app started it | No |
| `/api/console/events` | Live check events as server-sent events, naming checkouts without paths | No |
| `/api/console/worktrees?repo=NAME` | One checkout's worktrees, with who made each and why, without absolute paths | No |
| `/api/overview` | Redacted provider, harness, bundle, profile, and Marketplace inventory | No |
| `/api/check/backup-plan` | Preview available agent config files. With `--allow-remote` or in Hub mode, only each file's name and status, with no path of this machine | No |
| `/api/recovery/backups` | The backups folder and the snapshots in it. Needs the page token; local console only | No |
| `/api/recovery/backup-plan?repo=PATH` | What a backup would capture, with a project's files when `repo` names one. Needs the page token; local console only | No |
| `/api/recovery/restore-plan?snapshot=PATH&repo=PATH` | What restoring a snapshot from the backups folder would add, keep, withhold, leave out or block. Needs the page token; local console only | No |
| `/api/check/doctor` | Existing machine doctor JSON | No |
| `/api/check/fleet` | Existing Tailscale/Hub smoke JSON | No |
| `/api/check/marketplace` | Existing Marketplace audit JSON | No |
| `/api/action/render` | Generate ignored portable artifacts for all agents | Yes, local only |
| `/api/action/backup` | Create a redacted native-config snapshot; a project folder is taken only by a local console | Yes, in the Agent Sync state directory |
| `/api/action/restore` | Add a previewed snapshot's settings to Codex, Claude Code and OpenCode; 409 when the preview is stale, a file is blocked or an earlier restore left its lock. Local console only | Yes, harness configuration |
| `/api/action/spec-check` | Run the 10-stage check in a checkout | Tool caches, and two lines in the run log |
| `/api/action/spec-new` | Write a starter spec | Yes, in the checkout |
| `/api/action/spec-save` | Save an existing spec's Markdown; 409 when the file changed since it was loaded | Yes, in the checkout |
| `/api/action/spec-rule-save` | Save one rule's section of a spec | Yes, in the checkout |
| `/api/action/prototype-notes` | Save `prototype/notes.json` | Yes, in the checkout |
| `/api/action/spec-accept` | Rerun the check, then record `<repo>/spec/lock.json` if no stage fails | Yes, in the checkout |
| `/api/action/skills-link` | Link skills, `CLAUDE.md` and a `.gitignore` block into a checkout, recording the file and blocks in its `<checkout>/.agent-configs/managed.json` and each link in its `<checkout>/.agent-configs/managed.local.json`, so an upgrade never replaces a local edit | Yes, in the checkout |
| `/api/action/scaffold` | Copy a blueprint into a new folder under the workspace root | Yes, a new folder |
| `/docs/portable-setup.md` | Local setup guide | No |
| `/healthz` | Server liveness | No |

The API intentionally reads public YAML metadata and invokes the typed
operations in `src/operations.ts`, `src/console-api.ts`, `src/repo-status.ts`
and `src/spec-replay.ts`. The write routes
are fixed, allowlisted actions with an explicit JSON `confirm: true` body, and
they pass the request checks under Safety boundary. Backup reads harness
configuration files and writes them with credential values redacted, and only
`/api/action/restore` changes another app, by adding settings to Codex, Claude
Code and OpenCode configuration. No route creates 1Password items, claims a Hub,
mutates a fleet node or deploys an application.

## Safety boundary

The server binds to loopback by default and rejects non-loopback binds unless
the operator explicitly passes `--allow-remote`. That flag adds no
authentication; use it only on a trusted, isolated network. [Hub mode](hub.md)
(`--hub`), which runs the console as a CI Hub app with its own sign-in, checks
requests differently; what follows is the console without it.

A web page open in the same browser must not be able to use the wizard, so the
server checks each request:

- `Host` must name the wizard: `127.0.0.1`, `localhost` or `[::1]` with its
  port. With `--allow-remote`, an IP address or the `--bind` value is accepted
  too. Other host names are refused, including the name of a reverse proxy that
  forwards its own `Host`.
- A `/api/` request must not come from another origin, as its `Origin` or
  `Sec-Fetch-Site` header shows.
- Every `/api/action/` route also needs a JSON content type, a same-origin
  `Origin` or `Sec-Fetch-Site` header, and the token the server puts in its own
  pages, sent as `X-Agent-Atlas-Token`. The token is new on every start.
- `/api/console/simulate` and `/api/console/replay` run Quint, so they need the
  same token, although they write nothing.
- The `/api/recovery/` routes read this machine's harness configuration, so they
  need the token too. They and `/api/action/restore` are refused with
  `--allow-remote` and in Hub mode. `/api/action/backup` is still accepted there,
  but not with a project folder. Restore reads only snapshots that are inside
  the backups folder once links are followed.
- The console and the wizard load script, styles, fonts, images and data from
  this server only (`default-src 'self'`). They run no inline script
  (`script-src 'self'`), apply no inline style sheet or `style` attribute,
  embed no plugin (`object-src 'none'`), and take no `<base>` address
  (`base-uri 'none'`). The live event stream sends the same policy.
- No other page may frame the wizard (`frame-ancestors 'none'`), and a frame
  in it may load only from this server (`frame-src 'self'`). A prototype is the
  one page that can be framed, and only by the console's own origin
  (`frame-ancestors`). Its `Content-Security-Policy` starts with
  `sandbox allow-scripts` and allows inline script and style and `data:` images
  only (`default-src 'none'`), so it runs in an opaque origin, cannot read the
  console or its token, carries no token itself and cannot fetch or embed
  anything from the network. Because of `frame-src 'self'`, a link or script in
  a prototype cannot navigate its frame to another site either. The server
  serves a prototype only to a frame: a request whose `Sec-Fetch-Dest` is not
  `iframe` or `frame` (opening it in a tab, for one) is refused, since a page
  of its own could navigate anywhere. DNS prefetching is off. Some browser
  features stay out of reach of any header, WebRTC and connection hints such
  as `preconnect` among them, so a prototype's script could still reach a host
  it names that way. Open only prototypes you would run locally.
- A prototype name is letters, digits, `-` and `_`. The file must resolve, with
  links followed, to an `.html` file inside the checkout's `prototype/` folder,
  and `prototype/notes.json` is never read or written through a link.
- The console takes a comment-mode message only from the prototype frame on
  screen (`event.source` is that frame's window) and only in the expected
  shape; the frame's script posts to the console's origin only.
- Errors name files by their path in the checkout (`prototype/notes.json cannot
  be read (EACCES)`). An error no route expected has the workspace root, this
  store and the home folder replaced by `<workspace>`, `<store>` and `~`, so
  no error shows a path of this machine.
- `/api/console/events` is a GET under the same checks as the other
  `/api/console/` routes. It holds at most 8 connections, one per browser in
  normal use, and sends checkout names, never an absolute path.

The wizard is not a replacement for the approval ledger. Use the CLI for
fleet, deployment, Hub, or repository changes:

```sh
./bin/agentctl ledger plan ...
./bin/agentctl ledger approve --id LEDGER_ID --confirm
```

## Development checks

```sh
npm install
npm run build            # the setup wizard's and the console's bundles
npm run build:console    # only the console: typecheck web/console/src, then bundle
./bin/agent-atlas --check
./bin/agentctl check
./bin/agentctl contrast check  # every token pair with its ratio, in both themes
./bin/agentctl docs check      # every link, path, script and command in the docs
```

`web/app.js` and `web/console/console.js` are committed build output;
`scripts/verify.sh` fails when either differs from a fresh build.

### Contrast gate

`./bin/agentctl check` evaluates every foreground and background pair in
`integrations/contrast-pairs.yaml` in the light and the dark theme, from the
vendored `web/assets/ci-common/tokens.css` and the console's own custom
properties. WCAG 2.x AA applies: text needs 4.5:1, large text and UI marks
(focus rings, status dots, control edges) need 3:1. A failure names the pair,
the theme, both colours and the ratio, so a CI-Common token refresh that drops a
pair below AA fails the check. A pair that stays below AA because of a CI-Common
token carries an `exception` with a reason; the gate reports it as a warning,
and warns again once the pair passes so the exception can be removed. When the
console's own CSS is what fails, fix the CSS instead: field edges use the
console's `--field-edge` because CI-Common's `--border` is a hairline, and
focus rings inside the dark command blocks use `--code-ring`.

The gate reads custom properties only from top-level `:root`, `html`, `.dark`,
`:root.dark` and `html.dark` rules. If a token source sets a colour that a pair
uses anywhere else, such as in an `@media (prefers-color-scheme: dark)` or
`@layer` block or under `[data-theme="dark"]`, the gate fails and names the
rule, so it never measures the dark theme with the light colours. A value an
element sets for itself, as `.tone-error` sets `--tone`, is modelled with `set`
in the pairs file. The gate also fails on a colour literal (a hex value, a
colour function, a named colour or a system colour such as `CanvasText`) in
`web/console/console.css` or `web/styles.css` outside the token definitions on
`<html>`. The files the pairs file lists must be inside the repository,
symbolic links included. When the console or the wizard paints a new pair, add
it to the pairs file.

### Docs check

`./bin/agentctl docs check` reads `docs/**/*.md`, `README.md`, `AGENTS.md` when
there is one, `skills/README.md` and each `blueprints/*/README.md`. It fails
when:

- a relative link or image names a missing file, or an anchor that matches no
  heading in the target under GitHub's slug rules;
- a path that starts with a top-level entry of this repository does not exist,
  in a code span or on a line of a shell, PowerShell or untagged code block;
- `npm run <script>` names no script in `package.json`;
- `./bin/<name>` does not exist, or `agentctl <command>` names a command the CLI
  does not dispatch;
- a link, path or doc leads outside the repository, through a symbolic link
  too. GitHub does not follow those either, and the check reads nothing there.

It fetches nothing, and it skips placeholders and globs (`<id>`, `*`, `{a,b}`,
`$VAR`, `~`), generated or per-machine folders (`gen/`, `local/`,
`node_modules/`, `dist/`) and paths that `.gitignore` covers. Git decides what
`.gitignore` covers; a copy without git, such as a `git archive` export, reads
the `.gitignore` files instead. A blueprint's README resolves inside its
blueprint folder. Qualify a file that lives in another repository, as in
`../Some-Repo/.agent-configs/sync.yml`, so it does not read as a path here. The
check runs in a source checkout, because it reads the commands from
`src/cli.ts`; an installed package says so and exits 1. `npm test` and
`scripts/verify.sh` run both gates; `--json` gives tools the same report.

The TypeScript check compiles the control plane and browser source, validates
the store manifests, and checks the vendored CI-Common assets. Use the
TypeScript-backed diagnostics for normal operation:

```sh
./bin/agentctl doctor --json
./bin/agentctl conformance --json
./bin/agentctl harness-smoke --json
```

The legacy Ruby fixture remains available for compatibility coverage while
specialized Ruby commands are being ported.
