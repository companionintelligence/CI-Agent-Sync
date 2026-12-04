# Hub mode: the console as a CI Hub app

Hub mode runs the [console](agent-atlas.md) behind the CI Hub's proxy, with its
own sign-in. It is opt-in and chosen at startup, with `--hub` or
`CI_AGENT_SYNC_HUB=1`; without either, the console is the loopback console of
[docs/agent-atlas.md](agent-atlas.md) and nothing here applies. The repository's
`Dockerfile` builds the image a CI Hub app runs.

## What it is

- The console: the same screens (Home, a repository's Spec, Setup and New app;
  see [the console](agent-atlas.md#the-console)), the portable config wizard,
  the same API and fixed set of actions, writing into the repositories of its
  own workspace.
- Console only. There is no web terminal, no shell in the browser and no
  WebSocket proxy.
- Open it in a browser: the [terminal console](agent-atlas.md#terminal-console)
  cannot attach to a console in Hub mode, as it cannot sign in.
- One sign-in key, not user accounts. Whoever has the key has the whole console,
  including everything it writes.

The live chip at the foot of the left column reads Hub instead of Loopback, with
Sign out below it. When a session ends, the page goes to the sign-in page, and
signing in returns to the console screen it was on; from the portable config
wizard it lands on Home. While a spec's editor or a prototype note holds
unsaved text, the page stays instead and offers the sign-in in a new tab.

## Run it

### The container image

```sh
src=$(mktemp -d) && git archive HEAD | tar -x -C "$src"   # the committed files alone
docker build -t ci-agent-sync:dev "$src"
read -rs CI_AGENT_SYNC_KEY && export CI_AGENT_SYNC_KEY   # paste a key of 24 to 256 characters
docker run --rm --name agent-sync -p 127.0.0.1:18802:18802 \
  -v agent-sync-data:/data \
  -e CI_AGENT_SYNC_KEY -e APP_INTERNAL_AUTHORITY=127.0.0.1:18802 \
  ci-agent-sync:dev
```

Open `http://127.0.0.1:18802/` and sign in. A password manager can generate the
key and keep it.

Build from the committed files, as above: a checkout can hold secrets and state
that git ignores, and `docker build .` copies into the image whatever
`.dockerignore` does not name. Uncommitted changes are left out.

### From a checkout

```sh
read -rs CI_AGENT_SYNC_KEY && export CI_AGENT_SYNC_KEY
APP_INTERNAL_AUTHORITY=127.0.0.1:8787 ./bin/agent-atlas --hub --bind 127.0.0.1
```

In Hub mode the console binds `0.0.0.0` unless `--bind` says otherwise, and
needs no `--allow-remote`. Run this way, the console's starting environment
still holds the key where your other processes can read it; the image hands it
over on a file descriptor instead.

### As a CI Hub app

The app runs the image, publishes port 18802, mounts one volume at `/data`,
turns the Hub login on and asks for one setting, the sign-in key. The Hub writes
the host names and proxy addresses below into the app's environment itself.

The CI Marketplace listing passes `HUB_TRUSTED_PROXY_CIDRS` to the app in its
compose file too, though the Hub's env file already hands it over: CI Hub
restarts a running app whose list holds an address Traefik has left only when the
app's compose file names the variable, and the restart writes the list again. Up
to Hub 0.3.14 the list holds Traefik's address on the network the apps share,
which Docker can change when Traefik is recreated. From 0.3.15 it holds
Traefik's fixed address on the app's own network, which changes when the Hub
moves the app to another subnet; do not count on the Hub restarting the app for
that. While the list is wrong, the sign-in limit sees everyone who comes through
Traefik as one address, so five failed sign-ins in 15 minutes, by anyone, block
them all. Restarting the app from the Hub rewrites the list and clears a sign-in
lockout.

## Settings

| Variable or flag | What it does |
| --- | --- |
| `--hub`, or `CI_AGENT_SYNC_HUB=1` | Turns Hub mode on |
| `CI_AGENT_SYNC_KEY` | The sign-in key, 24 to 256 characters. Read once, then removed from the console's environment |
| `--key-fd N` | Reads the key from file descriptor `N` (3 or more) instead. The image's entry point uses it |
| `--bind`, `--port` | Default `0.0.0.0` and 8787; each at most once, its value the next argument. The image listens on `CI_AGENT_SYNC_PORT`, 18802 by default |
| `--quiet` | No line when the console starts listening |
| `APP_PUBLIC_HOSTNAME`, `APP_PUBLIC_URL`, `APP_URL`, `APP_BASE_URL`, `APP_INTERNAL_AUTHORITY`, `APP_DOMAIN`, `APP_LOCAL_DOMAIN` | The names the console answers to, as the Hub writes them |
| `HUB_GATEWAY_ALLOWED_HOSTS` | More names, separated by commas. A leading dot is a suffix (`.ts.net`); a name without a port allows any port. The CI Hub sets it from 0.3.17 |
| `HUB_TRUSTED_PROXY_CIDRS` | The proxies whose `X-Forwarded-For` the sign-in limit believes |

The console exits with status 2 and says why when the key is missing, shorter
than 24 or longer than 256 characters; when `CI_AGENT_SYNC_DESKTOP` or
`CI_AGENT_SYNC_TUI` is set; or when no host name is allowed.

### The sign-in key in the CI Hub

In the CI Hub, use a key of 24 to 256 characters with no `$` or spaces and no
quote at the start. The Hub writes the app's env file without quotes, so Docker
Compose (tested with 5.8.1) changes some values before the console sees them:
`$name` is replaced by that variable, usually with nothing; `$$` becomes `$`;
text from a space followed by `#` is dropped; surrounding quotes and a leading
space are removed; and an unclosed leading quote makes the whole env file
unreadable. A changed key shows up as a refusal to start, when what is left is
shorter than 24 characters, or as a sign-in that fails with the key as typed.

## How a request is checked

- **Host.** Only the allowed names above are answered; any other `Host` gets 421.
  The exception is `GET /healthz`, which answers `{"ok":true}` and nothing else.
- **Session.** Everything but `/healthz`, `/signin` and `/signout` needs a
  session: pages, assets, docs, every `/api/` route, the live event stream and
  the prototype frame. A page request without one goes to `/signin`; any other
  request gets 401. A link from another site, the Hub's dashboard included,
  first gets a page that loads the address again, because the browser holds the
  `SameSite=Strict` cookie back from the first request; a link to an `/api/`
  address, however it is written, is refused instead. Anything after `#` in the
  link is lost on the way.
- **Origin.** On `/api/` and on signing in and out, `Origin` must be one of the
  app's own addresses and `Sec-Fetch-Site`, when sent, `same-origin` or `none`,
  so another Hub app on a sibling name is refused. A `POST` needs one of the two
  headers, and signing in needs `Origin`.
- **Token and confirmation.** Every action still needs the token in the
  console's own pages and a JSON body with `confirm: true`, as on loopback.
- **Sign-in limit.** Five failed sign-ins from one address in 15 minutes block
  it for 15 minutes, doubling each time up to 24 hours. Fifty failures from all
  addresses in 15 minutes block everyone until the oldest of them ages out, so
  someone who can reach the sign-in page can hold others out for a while; open
  sessions keep working. The limit is checked before the key. The address is the
  connecting one, or, when that is a proxy in `HUB_TRUSTED_PROXY_CIDRS`, the
  nearest address in `X-Forwarded-For` outside those ranges.
- **Sessions.** A session lasts at most 12 hours, ends after an hour without
  activity and works only on the host name it started on. Activity is opening or
  reloading a page, and what the console asks within five seconds of a click,
  tap or key press. What the console asks by itself does not count: its reloads
  after a live check event, a reconnect or coming back into view, its check of
  its session, the live event stream, however often the page reopens it, and its
  static files. So a tab nobody uses is signed out after an hour, on any screen.
  Any other `/api/` request, as a script holding the cookie would make, counts.
  At most 32 sessions live at once; the least recently used one makes room.
  Signing out ends it and closes its event stream, and a restart ends all. The
  cookie is `HttpOnly` and `SameSite=Strict`, and over HTTPS it is
  `__Host-agent-sync` and `Secure`.
- **The key.** The console compares a key it is given, in constant time, against
  an HMAC of its own, never logs it, and takes it out of its environment before
  it starts anything. The text the key was read from can stay in the console's
  memory until that memory is used again.
- **Prototypes.** A prototype, on a spec's Coverage tab, may be framed only by
  the console's own address.

The Hub's own login is only a first layer. It sits only on the routes through
the Hub's proxy and admits any member of the Hub, not particular people for this
app, so the key must be enough on its own.

## Ways in through the CI Hub

| Way in | Hub login in front | In Hub mode |
| --- | --- | --- |
| Public Web (Cloudflare, then the Hub's proxy) | Yes | Works; a request must finish within 125 seconds |
| Private VPN with Tailscale Services, `https://<app>.<tailnet>.ts.net/` | Yes | Works when `HUB_GATEWAY_ALLOWED_HOSTS` (Hub 0.3.17 or later) or another variable names it |
| Private VPN per port, `https://<hub>.<tailnet>.ts.net:<port>/` | No | Sign-in is refused with a page that says why |
| The port on the Hub machine, `http://127.0.0.1:<port>/` | No | Works when `APP_INTERNAL_AUTHORITY` names `127.0.0.1`; see the cookie note below |

The Hub publishes that port on `127.0.0.1` only, but writes
`APP_INTERNAL_AUTHORITY` with the address of its `INTERNAL_IP` setting
(`127.0.0.1` when that is unset or `0.0.0.0`). When it is a LAN address, the
console answers `http://127.0.0.1:<port>/` with 421, as it does any name it was
not given: open the app through Public Web or Tailscale Services instead.

The per-port address goes straight to the container, skipping the Hub login,
and shares its host name with every other app. Open the app from the Hub through
Public Web or Tailscale Services instead.

## Risks to know before you install it

- **Hub members can read the key.** A member who can view the app can read its
  settings, a password field included, through the Hub's API, and the Hub's
  backups copy the app's env file, which holds it. Treat the key as shared with
  those members and with anyone who can read a backup. To rotate it, edit the
  field in the Hub: the app restarts, which ends every session.
- **Cookies ignore ports.** On a host name that serves several apps by port,
  such as `127.0.0.1` on the Hub machine, the other apps receive the console's
  session cookie.
- **Checks run the repository's code.** A check or a sign-off in the console
  runs Quint, taken from the repository's `node_modules` when it has one, as the
  console's user; it runs no tests. `agentctl spec check` in a shell also runs
  the commands of the repository's spec registry, such as `npm test`. Code run
  either way can read everything under `/data`, and can get the sign-in key: the
  health check, and a `docker exec` command that does not clear it, carry it in
  their environment while they run, and on some hosts the console's memory can
  be read too. The image keeps it out of the environment of the console and of
  its init process, and does not let a signal open Node's inspector on the
  console. Check only repositories you trust; after checking one you do not,
  restart the app and change the key.
- **No private-repository credentials in `/data`.** Anything stored there is
  readable by every check, and the Hub's backups copy it.
- **Public Web stops waiting after 125 seconds.** Cloudflare gives up on a
  response then. A check or a sign-off runs while its request waits; the
  shipped blueprints take seconds, but a large repository can take longer. The
  run carries on and records its outcome; use Private VPN for such a
  repository.

## The image

The image holds the store at `/opt/ci-agent-sync` and Quint (with Apalache and
its evaluator), Bombadil and, on amd64, Dafny under `/opt/toolchains`, each
checked against the sha256 pins in `integrations/verification/toolchains.yaml`
while it is built. Both are owned by root.
[NOTICE.md](https://github.com/companionintelligence/CI-Agent-Sync/blob/main/NOTICE.md)
lists what the image redistributes, as far as it has been found, the parts
inside those programs included, and where each licence text is or that the image
does not have it yet. The console runs as user 1000. Checks, simulations,
replays and sign-off need a writable `/tmp`; with a read-only root file system, a
tmpfs there is enough. What the console saves is under `/data`:

| Folder | Holds |
| --- | --- |
| `/data/home` | The console's home folder |
| `/data/state` | The log of check runs |
| `/data/local` | The store's `local/` folder: rendered config, backups and evidence |
| `/data/repos` | The workspace, `CI_ROOT` |

It listens on port 18802 (`CI_AGENT_SYNC_PORT`), and its health check is
`node /opt/ci-agent-sync/docker/healthcheck.mjs`. Extra container arguments go
to the console, such as `--quiet`. The entry point already sets `--bind`,
`--port` and `--key-fd`, so giving one of them again, as `--port 9000` or
`--port=9000`, stops the console with status 2: change the port with
`CI_AGENT_SYNC_PORT`, which the health check reads too.

### The workspace starts empty

The "CI-Agent-Sync (this store)" entry under Repositories in the console's left
column is the image's own copy of the store, read-only and without git history.
The console can check it, says that it is read-only, and offers no new spec,
sign-off or skill link there. New app, at the foot of that column, copies a
blueprint into a new folder under `/data/repos` and starts a git repository
there with `core.filemode false`, so the console lists it and can check it. The
console has no terminal and cannot commit: installing packages, running the
tests and committing take a shell in the container, on the Hub machine:

```sh
docker exec -it -e CI_AGENT_SYNC_KEY= -w /data/repos/<name> <container> sh
```

`-e CI_AGENT_SYNC_KEY=` keeps the sign-in key out of that shell's environment,
and so out of the environment of what it runs. Code run there, such as a
package install script, can still read the key from other processes in the
container, such as the health check: run only repositories you trust there, and
change the key after running one you do not. A blueprint's dev server listens on
the container's own loopback, so nothing outside the container reaches it. The
commands the console shows to copy, such as `agentctl spec check` below Home's
Run check, name a launcher the image does not have; run them in that shell as
[What the image leaves out](#what-the-image-leaves-out) says.

To check a repository you already have, bind its folder under `/data/repos` with
the Hub's per-app override. It must be owned by user 1000, or git refuses it,
and may be read-only: the console then treats it as it treats its own copy and
refuses a save there. Skills linked into a repository, as from Setup's Connect
your agents, point into the image, so those links dangle outside the
container.

Add that override once the app has run. When the app's data folder is still
empty, as after a Reset in the Hub, which keeps the override, Docker on Linux
creates `/data/repos` for the bound folder as root: New app then fails with
`EACCES`, and the container's log says `/data/repos` is not writable. To
recover, on the Hub machine give the `repos` folder in the app's data folder to
user 1000 (`chown 1000:1000`) and restart the app.

The CI Hub releases checked, 0.2.77 and 0.3.17 to 0.3.19, make the files in the
app's data folder readable, writable and executable (`chmod a+rwx`) as they
prepare the app. Git in a repository under `/data/repos` then reports each file
as changed, and `agentctl spec accept --only` refuses the tree as not clean,
unless the repository ignores modes. New app sets that; in a repository you put
there yourself, run `git config core.filemode false`, or for a new one
`git init && git config core.filemode false`.

### What the image leaves out

- Ruby, so the fleet smoke and Marketplace audit checks, under Setup's Operate,
  answer 503.
- Zsh, so there is no `./bin/agentctl` launcher. Run the same commands as
  `node --experimental-strip-types --no-warnings /opt/ci-agent-sync/src/cli.ts agentctl ...`.
- Java. The console's checks run without it; on the command line, the `step`
  and `leadsTo` rules of a spec registry, which TLC checks, fail with a message
  that Java was not found.
- A browser. The explore stage only reports Bombadil as available, and
  `bombadil browser test` cannot find Chromium.
- LemmaScript, so the proof stage is skipped unless a repository's own
  `node_modules` has it, which takes an `npm install` with network access. Even
  then the console runs no proof: the stage passes once LemmaScript and Dafny
  are found. On `linux/amd64`, `agentctl spec proof`, run as above, proves the
  specs marked `proof: true`.
- Dafny on arm64, which has no release for it, so proofs are skipped there.

## Publish the image and go live

`.github/workflows/publish-image.yml` builds `linux/amd64` and `linux/arm64` and
pushes `ghcr.io/companionintelligence/ci-agent-sync` from a release tag. It runs
only when dispatched.

The workflow's `verify` job stops while a row of the table in
[NOTICE.md](https://github.com/companionintelligence/CI-Agent-Sync/blob/main/NOTICE.md)
names no licence text, still says one is not yet in the image, or names one the
image would not have. Many rows do now, among them those for Deno, rusty_v8 and
V8 inside Quint's binary, for cvc5 and other libraries in Apalache's jar, for
Z3, for Dafny with Boogie, for Bombadil, for the Rust crates compiled into those
binaries and for the console's fonts. Before the first publish, add the texts to
`docker/licenses/`, name each in backquotes in its row and take the row's mark
out. The table is not proven complete, and it says where a text alone may not be
enough.

1. Once: create the `ghcr` environment in the repository's settings, with
   required reviewers and `main` as its deployment branch. GitHub creates a
   missing environment with no protection.
2. Bump the version in `package.json`, `package-lock.json`, `APP_VERSION` in
   `src/atlas-web.ts` and `ARG VERSION` in the `Dockerfile` together, merge, and
   tag that commit on `main` as `v<version>`.
3. Run `gh workflow run publish-image.yml --ref main -f tag=v<version>` and
   approve the `ghcr` environment. The run's summary gives the digest and the
   image reference for the marketplace listing. A version that is already
   published is not built again, and the run stops when GHCR cannot say whether
   it is. Should that happen at the package's very first publish, and only then,
   add `-f first_publish=true`.
4. A new GHCR package is private, and Hubs pull anonymously: an organization
   owner must make the package public, which cannot be undone. The run warns
   while it is not.
5. Pin the listing to the published digest, then make it available.
