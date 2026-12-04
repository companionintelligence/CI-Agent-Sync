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

The console opens on the repository picked in its sidebar: this store, or any
git checkout under the workspace root (`CI_ROOT`, by default `~/devel/ci`).
The browser only ever sends a checkout's name; the server resolves it from its
own scan of the workspace and never accepts a path.

| View | What it shows | What it can write |
| --- | --- | --- |
| Overview | The checkout's registry, specs and sign-off state, the eight delivery phases and the last 10-stage run | Nothing |
| Pipeline | Each phase with its command, gate, output and skills; the ten check stages with the last outcome | Nothing |
| Specs | Literate specs in six lenses: Stories (rules with role glyphs, each with an inline editor), States (the state graph and a simulator), Split, Source, Review (each change as a line diff) and Prototypes (`prototype/*.html` in a sandbox, with notes) | A spec's Markdown, one rule's section, a starter spec, the sign-off, `prototype/notes.json` |
| Blueprints | Privacy-first app templates and a prompt to paste into an agent | A new project folder |
| Toolchains | The pinned formal tools, and what this machine has after a probe | Nothing |
| Skills | First-party skills, install steps per harness, the presence matrix, project links | Skill links in the picked checkout |
| Harnesses & MCP | Harnesses, capability bundles, the MCP registry and provider routes | Nothing |
| Workflows | Workflow packs and their approval gates | Nothing |
| Operate | Read-only doctor, fleet, Marketplace and backup checks | Portable config and a redacted backup under `local/` |
| Worktrees | Every git worktree of the checkout, with the agent that made it, why, its age and whether anyone recorded it | Nothing |

The top bar shows the last 10-stage run as one dot per stage with a headline,
the number of changes waiting for sign-off, the Activity drawer and the Run
check button. The Activity drawer lists the session's jobs, the check's `next:`
step, a sync prompt to copy, and least-privilege Claude Code and Codex commands
to run in a terminal. The console copies those commands; it never starts an
agent. ⌘K (Ctrl K) opens a palette that jumps to a view or copies any command
the catalog knows.

The simulator under the States graph steps through the spec's state machine
with Quint. It shows the current state as a tree, every invariant and goal in
that state, and each enabled event as a button with its arguments; Back undoes
the last step and Reset returns to `initial`. The graph marks the last step's
event, the modes in the state and the goals reached. The server keeps no
session: every request carries the whole history, and one bounded `quint run`
in a temporary folder replays it from `initial` with the semantics the 10-stage
check uses. An argument is a candidate when the step's parameter domain holds it
or the state already contains it, and a step whose event is not enabled is
refused. The Quint that runs is CI Agent Sync's own, from its
`node_modules/.bin` or `PATH`, never one inside the checkout, so opening a
clone's spec runs nothing the clone carries. Without it the dock shows the
pinned install command instead of events. A Quint error names the spec's
Markdown line and column, and the dock shows the first error, since later ones
usually follow from it.

Every write is one of the fixed actions below, asks for confirmation in the
page first, and needs the page token. Sign-off reruns all ten stages and
refuses while any of them fails. A spec save writes only an existing `.md` file
inside the spec folder, up to 256 KB, and only while the file is still the text
the Source lens loaded. A new project goes only into a new or empty folder under
the workspace root.

### Rule editors, review diffs and prototypes

**Rule editors.** In the Stories lens each rule has an Edit control that opens
that rule alone: its `###` heading up to the next heading. Unsaved text stays
when you switch lenses, and the card shows *unsaved draft* until you save or
cancel. Save shows the change as a diff, then writes only that section; the
rest of the file keeps its bytes and its line endings. The server refuses the
save with 409 when the section changed since the editor loaded it (the editor
then offers to keep your text or take the file's), and with 400 when the text
adds or removes a `##` or `###` heading, changes the rule's heading level,
leaves a code fence open, or would give the spec a parse issue it did not have.
Make structural changes in the Source lens.

**Review diffs.** The Review lens lists what changed since sign-off by
section, with every kind of finding for it, and shows each section once as a
line diff: `-` lines are the signed-off text, `+` lines the text now. The
signed-off side is the file as it was in the last commit that changed
`spec/lock.json`, cut to the same story, rule or `//@` contract lines. When git
cannot supply it (no lock yet, not a git checkout, a lock never committed or
with uncommitted changes, a file added since), the current text shows as added
and the lens says why. A section whose own lines did not change says why it is
listed: a rule whose model uses a symbol from another rule links to that rule's
diff, and the document entry shows the file's links when a link elsewhere in it
changed. Below the spec's own sections the lens links to the other specs with
changes and lists what no spec holds: `//@` contracts in the source and spec
files removed since sign-off, which a sign-off covers too. git runs without a
shell, with a 10-second timeout and a 4 MB output cap, on repository-relative
paths only.

**Source.** The Source lens edits a spec's whole Markdown. It loads the file
with a hash of its text and sends that hash with the save; the server refuses
the save with 409 when the file changed since, for example because a rule was
saved from the Stories lens or an agent edited the file. Unsaved text stays when
you switch lenses. When the file changed under it, Save waits and the lens shows
the file's changes, then lets you keep your text (the save dialog shows exactly
what it would change in the file now), take the file's version, or copy your
text.

**Prototypes.** The Prototypes lens lists `prototype/<name>.html` in the picked
checkout and shows one in a frame with `sandbox="allow-scripts"`. In comment
mode a click in the frame does not reach the prototype: a small script the
server adds to the page posts the element's short CSS selector, up to 120
characters of its text and the click position (fractions of the frame) to the
console. A click from the keyboard (focus an element and press Enter) is
placed on the middle of the element. Write what should change, and the note
joins the list with a numbered marker over the frame. Notes can be edited, marked done, reopened and deleted;
Save notes writes them to `prototype/notes.json` (at most 500 notes and
128 KB). A save is refused with 409 when the file changed since the lens loaded
it, for example because an agent marked notes done; the lens then merges your
edits into the file's notes by id and asks you to save again. Copy prompt
copies a prompt that tells an agent to apply the prototype's open notes and set
each one's `status` to `"done"`. The `prototype` skill describes the file.

### Live updates

A check started on this machine, in a terminal or in another tab, shows up in
every open console tab. `agentctl spec check` and the Run check button append a
`check.started` line to the run log before the check and a `check.finished`
line after it, and the server streams those lines to the page as server-sent
events on `/api/console/events`. While a check runs, its checkout reads
Running… in the top bar; when it ends, the stored run, the top bar and the
Activity drawer update, and a toast says where it ran, such as "Check finished
in a terminal: CI-Server - 2 failing". The sidebar chip says Live, Connecting
or Offline. An offline tab retries with a growing delay, and on reconnecting it
drops the runs that ended while it was away.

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

The Worktrees view lists every worktree of the picked checkout from
`git worktree list`, joined with the registry that `agentctl worktrees` keeps
at `<git common dir>/ci-agent-sync/worktrees.json`, shared by all of the
checkout's worktrees and never committed. Each row shows the branch, the base
it was made from and that base's commit then, the agent that made the worktree,
why, its age and its state: registered, unregistered (nobody recorded it),
missing (its folder is gone) or no longer a worktree. The view runs nothing. It
offers the command that fixes each row and the `agentctl worktrees add` command
for a new worktree, and names a worktree by its folder, or by its path from the
checkout when that is at most two folders up, never by an absolute path. The
server asks git without blocking and gives each git call 5 seconds; a slower
git shows an error in the view, and every other request is answered meanwhile.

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
start page, runs the console from a CI Agent Sync checkout with the Node on the
machine, and navigates to it:

- The checkout is `CI_AGENT_SYNC_ROOT`, the checkout the app was built from, or
  `CI-Agent-Sync` under `CI_ROOT` (by default `~/devel/ci`).
- Node 22.6 or later comes from `NODE`, the PATH of the user's login shell, or
  the usual install folders.
- The console binds to 127.0.0.1 on a free port. The page it serves gets no
  Tauri IPC; only the start page can ask the app to retry.
- Quitting the app stops the console. The console also stops when the app's
  pipe to it closes, so a crash or a force quit leaves no server behind.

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
instead. `--url` attaches to a console that already runs on this machine (loopback addresses
only) and leaves it running. It reads the page's token into memory, sends it only with writes and
the reads that need it, and never prints or stores it.

It has the browser console's screens, Home, Spec (Problems, Rules, Coverage), Setup and New app,
with the repositories on the left, and shows the same status as the web console. `1` to `4` pick
a screen, `/` opens the command palette and `?` lists every key. Every write asks first, with
Cancel focused. A terminal cannot show a prototype page: Coverage gives its address to open in a
browser. Narrower than 60 columns the left column hides and `w` picks the repository; the console
needs at least 40 columns. `NO_COLOR` keeps every mark, so no meaning rests on colour.

On a spec's Rules tab, `e` edits the selected rule, `t` opens Try it to step through the state
machine, and Enter on a broken rule replays it. `s` edits the whole file, `v` reads the changes
waiting for sign-off and `S` signs them off. Prototype notes on Coverage can be reworded, marked
done or deleted, then saved to `prototype/notes.json`; new notes are added in the web console.
On Setup, `l` links the store's skills into the repository; on New app, Enter creates a folder
from a blueprint. Unsaved text is kept while you move around, and quitting asks first.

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
supported agent. The backup step can create a timestamped redacted snapshot in
`local/backups/`. Both are fixed allowlisted actions; the browser cannot run an
arbitrary shell command.

## What the browser can see

| Route | Purpose | Writes |
| --- | --- | --- |
| `/` | The console | No |
| `/setup` | Mobile-first setup wizard | No |
| `/api/console/catalog` | Stages, phases, skills, toolchains, workflows, blueprints, harnesses, bundles and MCP servers | No |
| `/api/console/repos` | Workspace checkouts by name, without paths | No |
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
| `/api/check/backup-plan` | Preview available agent config files | No |
| `/api/check/doctor` | Existing machine doctor JSON | No |
| `/api/check/fleet` | Existing Tailscale/Hub smoke JSON | No |
| `/api/check/marketplace` | Existing Marketplace audit JSON | No |
| `/api/action/render` | Generate ignored portable artifacts for all agents | Yes, local only |
| `/api/action/backup` | Create a redacted native-config snapshot | Yes, local only |
| `/api/action/spec-check` | Run the 10-stage check in a checkout | Tool caches, and two lines in the run log |
| `/api/action/spec-new` | Write a starter spec | Yes, in the checkout |
| `/api/action/spec-save` | Save an existing spec's Markdown; 409 when the file changed since it was loaded | Yes, in the checkout |
| `/api/action/spec-rule-save` | Save one rule's section of a spec | Yes, in the checkout |
| `/api/action/prototype-notes` | Save `prototype/notes.json` | Yes, in the checkout |
| `/api/action/spec-accept` | Rerun every stage, then record `spec/lock.json` | Yes, in the checkout |
| `/api/action/skills-link` | Link skills, `CLAUDE.md` and a `.gitignore` block into a checkout, recorded in its `<checkout>/.agent-configs/managed.json` so an upgrade never replaces a local edit | Yes, in the checkout |
| `/api/action/scaffold` | Copy a blueprint into a new folder under the workspace root | Yes, a new folder |
| `/docs/portable-setup.md` | Local setup guide | No |
| `/healthz` | Server liveness | No |

The API intentionally reads public YAML metadata and invokes the typed
operations in `src/operations.ts` and `src/console-api.ts`. The write routes
are fixed, allowlisted actions with an explicit JSON `confirm: true` body, and
they pass the request checks under Safety boundary. They do not read credential
values, create 1Password items, claim a Hub, mutate a fleet node, change an
app, or deploy an application.

## Safety boundary

The server binds to loopback by default and rejects non-loopback binds unless
the operator explicitly passes `--allow-remote`. That flag adds no
authentication; use it only on a trusted, isolated network.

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
- `/api/console/simulate` runs Quint, so it needs the same token, although it
  writes nothing.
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
