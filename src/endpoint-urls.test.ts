// A user name, password or key in an endpoint address is neither printed, recorded nor served:
// every probe, bundle and console answer that names one shows no more than where it points.
import assert from "node:assert/strict";
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { CUT_SHORT, ROOT, commandPath, maskUrl, maskUrlsIn, readYaml, selfInvocation } from "./core.ts";
import { unreachableReason } from "./doctor.ts";

// An address and what may be shown of it.
const URLS: Array<[string, string]> = [
  ["http://127.0.0.1:5002", "http://127.0.0.1:5002"],
  ["https://companion-memory.localhost/api", "https://companion-memory.localhost/api"],
  ["http://[::1]:5002", "http://[::1]:5002"],
  ["localhost:5002", "localhost:5002"],
  ["", ""],
  ["http://admin:hunter2@hub:9/api", "http://[REDACTED]@hub:9/api"],
  ["http://t0ken@hub", "http://[REDACTED]@hub"],
  ["admin:hunter2@hub:9", "[REDACTED]@hub:9"],
  ["http://admin:a@b@hub", "http://[REDACTED]@hub"],
  // A / ? or # left bare in a password: nothing after the scheme can be told apart.
  ["http://admin:pa/ss@hub", "http://[REDACTED]"],
  ["http://admin:pa?ss@hub", "http://[REDACTED]"],
  ["http://admin:12#ss@hub", "http://[REDACTED]"],
  ["http://hub/?key=abc123&sig=x&flag#part", "http://hub/?key=[REDACTED]&sig=[REDACTED]&[REDACTED]#[REDACTED]"],
  ["http://hub/k/Ab3Ab3Ab3Ab3Ab3Ab3/x", "http://hub/k/[REDACTED]/x"],
  ["http://hub/k/key-Ab3Ab3Ab3Ab3Ab3Ab3", "http://hub/k/[REDACTED]"],
  ["http://hub/k/Ab3Ab3Ab3%41b3Ab3Ab3", "http://hub/k/[REDACTED]"],
  ["http://hub/k/0123456789abcdef01234567/123e4567-e89b-12d3-a456-426614174000", "http://hub/k/[REDACTED]/[REDACTED]"],
  ["http://hub/api/v1/models-2024", "http://hub/api/v1/models-2024"],
  ["http://hub/?a=1&", "http://hub/?a=[REDACTED]&"],
  ["http://hub/?Zz9dG9rZW4=&q==", "http://hub/?[REDACTED]&[REDACTED]"],
  // In an address that is configured, any @ after the host hides it all: a password can end in /.
  ["http://hub.local:5002/tenants/@name", "http://[REDACTED]"],
  ["http://Tok.partB/@hub", "http://[REDACTED]"],
  ["http://hub.local/x@y", "http://[REDACTED]"],
  // fetch reads a backslash as /, so it cuts an address short too.
  ["http://admin:4471\\pw@hub.lan", "http://[REDACTED]"],
  ["http://head\\tail@hub", "http://[REDACTED]"],
  ["http://first.last:2024?Spring!@hub", "http://[REDACTED]"],
  ["http://Sk9Token/abc==@hub", "http://[REDACTED]"],
  ["http://admin:pa/@hub", "http://[REDACTED]"],
];
const TEXTS: Array<[string, string]> = [
  // fetch quotes the whole address, and leaves a ' in a password as it is.
  ["includes credentials: http://admin:hun'ter2@hub:9/health", "includes credentials: http://[REDACTED]@hub:9/health"],
  ["\"http://a:b@c\" <http://d?x=1>", "\"http://[REDACTED]@c\" <http://d?x=[REDACTED]>"],
  ["no address: admin@host and key=1", "no address: admin@host and key=1"],
  // Right after a colour code or an underscore, and in schemes other than http.
  ["\u001b[32mhttp://admin:hunter2@hub:9\u001b[0m", "\u001b[32mhttp://[REDACTED]@hub:9\u001b[0m"],
  ["URL_http://a:b@c", "URL_http://[REDACTED]@c"],
  ["ws://t0ken@hub/socket postgres://u:p@db:5432/app", "ws://[REDACTED]@hub/socket postgres://[REDACTED]@db:5432/app"],
  // Ordinary addresses as messages write them keep what they say.
  ["at run (file:///opt/node_modules/@ci/cli/index.js:3:5)", "at run (file:///opt/node_modules/@ci/cli/index.js:3:5)"],
  ["GET https://registry.npmjs.org/@ci%2fcli 404.", "GET https://registry.npmjs.org/@ci%2fcli 404."],
  ["(see http://hub/x?tab=apps&page=2), then", "(see http://hub/x?tab=[REDACTED]&page=[REDACTED]), then"],
  ["open http://[::1]. Masked: http://hub/?key=[REDACTED], twice", "open http://[::1]. Masked: http://hub/?key=[REDACTED], twice"],
  ["GET http://hub.local:5002/tenants/@name", "GET http://hub.local:5002/tenants/@name"],
  ["http://admin:4471\\pw@hub.lan:9 http://a.b:12\\x@hub http://a.b/x@y", "http://[REDACTED] http://[REDACTED] http://[REDACTED]"],
  // Quoted with no scheme of a path and no plain host before it, an @ after the host is a password's.
  ["GET http://admin:pa/@hub failed", "GET http://[REDACTED] failed"],
  ["http://Tok3/@hub", "http://[REDACTED]"],
  // A space that is not ASCII ends no address, in either language.
  ["http://admin:aa\u00a0bb@hub", "http://[REDACTED]@hub"],
];

function maskChecks(): void {
  for (const [url, shown] of URLS) {
    assert.equal(maskUrl(url), shown, `maskUrl(${url})`);
    assert.equal(maskUrl(shown), shown, `maskUrl changes what it has masked: ${shown}`);
  }
  for (const [text, shown] of TEXTS) assert.equal(maskUrlsIn(text), shown, `maskUrlsIn(${text})`);

  // The Ruby probes follow the same rules.
  const script = 'STDIN.set_encoding(Encoding::UTF_8); d = JSON.parse(STDIN.read); puts JSON.generate([d[0].map { |v| UrlMask.url(v) }, d[1].map { |v| UrlMask.text(v) }, UrlMask::CUT_SHORT]); raise "invalid bytes" unless UrlMask.text("\\xff http://a:b@c".dup.force_encoding("UTF-8")).end_with?(" http://[REDACTED]@c")';
  const ruby = spawnSync("ruby", ["-rjson", `-r${join(ROOT, "scripts", "url_mask")}`, "-e", script], { input: JSON.stringify([URLS.map(([url]) => url), TEXTS.map(([text]) => text)]), encoding: "utf8", timeout: 60_000 });
  assert.equal(ruby.status, 0, ruby.stderr);
  assert.deepEqual(JSON.parse(ruby.stdout), [URLS.map(([, shown]) => shown), TEXTS.map(([, shown]) => shown), CUT_SHORT], "scripts/url_mask.rb and maskUrl differ");
}

// Made-up credentials, put together here so that scripts/scan-credentials.sh reads no key.
const NAMED = ["password", "token", "key", "fragment"].map((part) => ["fixture", "endpoint", part].join("-"));
const [PASSWORD, TOKEN, KEY, FRAGMENT] = NAMED;
// A token in a path is known by its shape.
const PATH_TOKEN = ["Fixture0", "Endpoint1", "Path2"].join("");
const PARTS = [...NAMED, PATH_TOKEN];
// Port 9 is one fetch refuses, so the TypeScript probes send nothing.
const WITH_USER = `http://admin:${PASSWORD}@127.0.0.1:9/?key=${KEY}`;
const WITH_TOKEN = `http://${TOKEN}@127.0.0.1:9`;
const WITH_QUERY = `http://127.0.0.1:9/?key=${KEY}#${FRAGMENT}`;
const BARE = `admin:${PASSWORD}@127.0.0.1:9/?key=${KEY}#${FRAGMENT}`;
// A / left bare in a token: what reads as the host is the token.
const CUT = `http://${TOKEN}/q@127.0.0.1:9`;
const SHOWN_USER = "http://[REDACTED]@127.0.0.1:9/?key=[REDACTED]";
const SHOWN_BARE = "[REDACTED]@127.0.0.1:9/?key=[REDACTED]#[REDACTED]";
const SHOWN_CUT = "http://[REDACTED]";
const SPACED = `http://admin:a ${PASSWORD}@127.0.0.1:9`;
// Configured with a closing slash, which some programs drop when they quote it.
const SLASHED = `admin:${PASSWORD}@127.0.0.1:9/`;

function clean(output: string, what: string): void {
  for (const part of PARTS) assert(!output.includes(part), `${what} holds a ${part.split("-").at(-1)} from an endpoint address:\n${output.slice(Math.max(0, output.indexOf(part) - 400), output.indexOf(part) + 200)}`);
}

// What quotes an address or a file by itself: a failed request, and YAML that will not parse.
function sourceChecks(dir: string): void {
  assert.equal(unreachableReason(new TypeError("fetch failed", { cause: new Error(`bad address ${WITH_USER}`) })), `bad address ${SHOWN_USER}`);
  const broken = join(dir, "broken.yaml");
  writeFileSync(broken, `endpoints:\n  companion_hub: ${WITH_USER}\n companion_memory: http://127.0.0.1:9\n`);
  assert.throws(() => readYaml(broken), (error: Error) => {
    clean(`${error}\n${error.stack}`, "a YAML error");
    return /broken\.yaml is not valid YAML: \w+ at line 3, column 1$/.test(error.message);
  });
  writeFileSync(broken, `endpoints:\n  companion_hub: *${PASSWORD}\n`);
  assert.throws(() => readYaml(broken), (error: Error) => {
    clean(`${error}\n${error.stack}`, "an unset alias's error");
    return error.message.endsWith("broken.yaml is not valid YAML: an alias could not be resolved (a plain value starting with * is read as one)");
  });
}

async function outputChecks(dir: string): Promise<void> {
  const home = join(dir, "home");
  const stubs = join(dir, "stubs");
  mkdirSync(home);
  mkdirSync(stubs);
  const stub = (name: string, body: string): string => {
    const path = join(stubs, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  // Stand in for the tools that would ask a keychain, a vault, a daemon or another machine, and for
  // those doctor only asks their version.
  for (const name of ["security", "secret-tool", "op", "tailscale", "openclaw", "hermes", "docker", "wrangler", "gh", "codex", "claude", "opencode", "gemini", "copilot", "npx", "pnpm", "yarn", "code"]) stub(name, "exit 1");
  // Notes the server it was pointed at, and quotes it as the real one does when it cannot read it.
  const ollamaSeen = join(dir, "ollama-seen");
  stub("ollama", `printf '%s %s\\n' "\${OLLAMA_HOST-unset}" "$1" >> "${ollamaSeen}"\n[ "$1" = list ] && printf 'Error: parse "%s"\\n' "$OLLAMA_HOST" >&2\nexit 1`);
  const ollamaAsked = (): string[] => readFileSync(ollamaSeen, "utf8").split("\n").filter(Boolean);
  // Its status names the dashboard it found, in colour, as a real one may, and with no closing slash.
  const cihub = stub("cihub", `[ "$1" = status ] && printf 'Dashboard \\033[32m%s\\033[0m\\n' "\${COMPANION_HUB_BASE_URL%/}"`);
  // Quotes its server as JSON writes it, names a field after it, and names an address of its own.
  const memoryCli = stub("memory-cli", `exec "${process.execPath}" -e 'const s = process.argv[2] || ""; console.log(JSON.stringify({ args: process.argv.slice(1), server: s, [s]: "reached", said: "contacting " + s, root: (process.env.CI_SERVER_URL || "").replace(/\\/+$/, ""), mirror: "http://operator:${PASSWORD}@127.0.0.1:9/mirror?tab=${PASSWORD}", routes: { "http://hub/api?page=1": "first-route", "http://hub/api?page=2": "second-route" } })); console.error("no answer at " + s + "/graphql")' -- "$@"`);
  const env = {
    // As a terminal has it: Ruby reads a child's output by this, and doctor writes more than ASCII.
    LANG: "en_US.UTF-8", PATH: `${stubs}${delimiter}${process.env.PATH}`, HOME: home, USERPROFILE: home, CI_ROOT: home, CI_AGENT_SYNC_STATE: join(home, "state"),
    CODEX_HOME: join(home, "codex"), CLAUDE_CONFIG_DIR: join(home, "claude"), XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "xdg-state"),
    HERMES_HOME: join(home, ".hermes"), AGENT_CONFIGS_OP_BINARY: join(stubs, "op"), CI_MEMORY_CLI: memoryCli, CIHUB_BIN: cihub,
    // So the OpenClaw runtime selector takes the stand-in, not an installed app.
    OPENCLAW_NODE_BIN: join(dir, "no-node"),
    COMPANION_HUB_BASE_URL: WITH_USER, COMPANION_MEMORY_BASE_URL: BARE, OLLAMA_HOST: WITH_TOKEN, OMLX_BASE_URL: WITH_QUERY, OMNIROUTE_BASE_URL: CUT,
  };
  const run = (command: string, args: string[], extra: Record<string, string> = {}): SpawnSyncReturns<string> => spawnSync(command, args, { cwd: dir, env: { ...env, ...extra }, encoding: "utf8", timeout: 180_000 });
  const agentctl = (args: string[], extra?: Record<string, string>) => run(process.execPath, selfInvocation(["agentctl", ...args]), extra);

  const doctor = agentctl(["doctor", "--json"]);
  clean(`${doctor.stdout}${doctor.stderr}`, "doctor --json");
  for (const shown of [`endpoint ${SHOWN_USER}`, `endpoint ${SHOWN_BARE}`, `/v1/models ${CUT_SHORT}`]) assert(doctor.stdout.includes(shown), `doctor does not say "${shown}":\n${doctor.stdout}${doctor.stderr}`);
  const binding = (JSON.parse(doctor.stdout) as { checks: Array<{ id: string; status: string; detail: string }> }).checks.find((check) => check.id === "runtime.omniroute.binding");
  assert.deepEqual([binding?.status, binding?.detail], ["warn", CUT_SHORT], "doctor on the binding of a cut-short address");
  assert.deepEqual(ollamaAsked(), ["unset --version"], "doctor gave ollama an OLLAMA_HOST with an @ in it");

  const evidence = join(dir, "evidence");
  const preflight = agentctl(["platform", "evidence", "--output", evidence, "--json"]);
  clean(`${preflight.stdout}${preflight.stderr}`, "platform evidence");
  const recorded = readFileSync(join(evidence, "preflight.json"), "utf8");
  clean(recorded, "preflight.json");
  for (const shown of [`"base_url": "${SHOWN_USER}"`, `"base_url": "${SHOWN_BARE}"`, `"base_url": "${SHOWN_CUT}"`, CUT_SHORT]) assert(recorded.includes(shown), `preflight.json does not say "${shown}":\n${recorded}`);

  // An endpoint that answers: shown the same way, and asked for at its address as it is.
  const asked = join(dir, "asked");
  const listener = spawn(process.execPath, ["-e", 'require("node:http").createServer((q, r) => { require("node:fs").appendFileSync(process.argv[1], q.url + "\\n"); r.end("ok"); }).listen(0, "127.0.0.1", function () { console.log(this.address().port); })', asked], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const [port] = await once(listener.stdout!, "data");
    const at = `http://127.0.0.1:${String(port).trim()}`;
    const live = agentctl(["platform", "evidence", "--output", join(dir, "live"), "--json"], { COMPANION_HUB_BASE_URL: `${at}/${PATH_TOKEN}` });
    const answered = readFileSync(join(dir, "live", "preflight.json"), "utf8");
    clean(`${live.stdout}${live.stderr}${answered}`, "platform evidence for an endpoint that answers");
    assert(answered.includes(`"base_url": "${at}/[REDACTED]"`), `preflight.json does not name the endpoint that answered:\n${answered}`);
    assert(readFileSync(asked, "utf8").includes(`/${PATH_TOKEN}/api/health\n`), "the probe did not ask for the address as it is");
  } finally {
    listener.kill();
    await once(listener, "exit");
  }

  // A report, with the probes it really runs in a stand-in store whose fleet is this machine.
  const store = join(dir, "store");
  for (const name of [".git", "bin", "scripts", "integrations/fleet"]) mkdirSync(join(store, name), { recursive: true });
  for (const name of ["export-report.rb", "readiness.rb", "hub-control-room.rb", "memory-control-room.rb", "hub-fleet-smoke.rb", "process_helpers.rb", "store_paths.rb", "url_mask.rb"]) copyFileSync(join(ROOT, "scripts", name), join(store, "scripts", name));
  writeFileSync(join(store, "integrations", "operator-contract.yaml"), "version: 1\n");
  const target = (name: string, url: string): string => `  ${name}:\n    kind: laptop\n    tailscale_name: ${name}\n    enabled: true\n    base_url: ${url}\n`;
  // With a byte order mark, as some editors save it.
  writeFileSync(join(store, "integrations", "fleet", "targets.yaml"), `\uFEFFobserved_at: "2026-01-01"\ntailnet:\n  health_path: /api/health\ntargets:\n${target("here", WITH_USER)}${target("bare", BARE)}${target("cut", CUT)}`);
  writeFileSync(join(store, "bin", "agentctl"), `#!/bin/sh\n[ "$1" = doctor ] && exec "${process.execPath}" ${selfInvocation(["agentctl"]).map((part) => `"${part}"`).join(" ")} "$@"\necho '{}'\n`);
  chmodSync(join(store, "bin", "agentctl"), 0o755);
  const bundle = join(dir, "report");
  // The Hub and Memory addresses change places, so that each is also shown with no scheme.
  const report = run("ruby", [join(store, "scripts", "export-report.rb"), "--output", bundle], { COMPANION_HUB_BASE_URL: BARE, COMPANION_MEMORY_BASE_URL: WITH_USER });
  const readiness = readFileSync(join(bundle, "readiness.json"), "utf8");
  clean(readiness, "readiness.json");
  clean(`${report.stdout}${report.stderr}`, "report");
  for (const id of ["runtime.companion-hub", "hub.health", "memory.health", "fleet.here.hub-health"]) assert(readiness.includes(`"${id}`), `the report ran no ${id} check:\n${readiness}`);
  for (const shown of [`endpoint ${SHOWN_BARE}`, `endpoint ${SHOWN_USER}`]) assert(readiness.includes(shown), `the report does not say "${shown}":\n${readiness}`);

  // The probes' own JSON names the address too, and none asks a cut-short one.
  for (const [script, extra, shown] of [
    ["hub-control-room.rb", ["--no-mcp", "--no-inference"], [`"hub_base_url": "${SHOWN_USER}"`]],
    ["hub-control-room.rb", ["--no-mcp", "--no-inference", "--base-url", BARE], [`"hub_base_url": "${SHOWN_BARE}"`]],
    ["hub-control-room.rb", ["--no-mcp", "--no-inference", "--base-url", CUT], [`"hub_base_url": "${SHOWN_CUT}"`, "not asked"]],
    ["memory-control-room.rb", ["--no-mcp"], [`"memory_base_url": "${SHOWN_BARE}"`]],
    ["memory-control-room.rb", ["--no-mcp", "--base-url", CUT], [`"memory_base_url": "${SHOWN_CUT}"`, "not asked"]],
    ["hub-fleet-smoke.rb", [], [`"base_url": "${SHOWN_USER}"`, `"base_url": "${SHOWN_BARE}"`, `"base_url": "${SHOWN_CUT}"`, "not asked"]],
  ] as Array<[string, string[], string[]]>) {
    const probe = run("ruby", [join(store, "scripts", script), "--json", ...extra]);
    clean(`${probe.stdout}${probe.stderr}`, script);
    for (const part of shown) assert(probe.stdout.includes(part), `${script} does not say "${part}":\n${probe.stdout}${probe.stderr}`);
    assert(!probe.stdout.includes("unreachable (not asked"), `${script} calls a server it did not ask unreachable:\n${probe.stdout}`);
  }

  // A Hub CLI that prints the address as it is configured, spaces and all.
  const spaced = run("ruby", [join(store, "scripts", "hub-control-room.rb"), "--json", "--no-mcp", "--no-inference"], { COMPANION_HUB_BASE_URL: SPACED });
  clean(`${spaced.stdout}${spaced.stderr}`, "hub-control-room.rb with a space in the address");
  assert(spaced.stdout.includes("Dashboard ") && spaced.stdout.includes("[REDACTED]@127.0.0.1:9"), `the Hub CLI's line is missing:\n${spaced.stdout}${spaced.stderr}`);

  // The harness probes ask the model servers too.
  const smoke = agentctl(["harness-smoke", "--json", "--live-local", "--agent", "codex"], { OLLAMA_HOST: CUT, OMLX_BASE_URL: CUT });
  clean(`${smoke.stdout}${smoke.stderr}`, "harness-smoke");
  const asks = (JSON.parse(smoke.stdout) as { checks: Array<{ id: string; detail: string }> }).checks.filter((check) => /^(provider|live\.local)\./.test(check.id));
  assert(asks.length === 4 && asks.every((check) => check.detail.startsWith(CUT_SHORT)), `harness-smoke asked a cut-short address:\n${smoke.stdout}${smoke.stderr}`);

  // Ollama's own version probe is pointed away from an @, and given any other address as it is.
  for (const [host, seen] of [[CUT, "unset"], ["http://127.0.0.1:9", "http://127.0.0.1:9"]]) {
    rmSync(ollamaSeen, { force: true });
    const version = agentctl(["harness-smoke", "--json", "--agent", "ollama"], { OLLAMA_HOST: host });
    clean(`${version.stdout}${version.stderr}`, "harness-smoke --agent ollama");
    assert.deepEqual(ollamaAsked(), [`${seen} --version`], `harness-smoke asked ollama with OLLAMA_HOST ${seen}`);
  }

  // The Hub CLI's line in the deploy check, which a report takes with --deploy.
  const deploy = run("ruby", [join(ROOT, "scripts", "deploy-doctor.rb"), "--json"], { COMPANION_HUB_BASE_URL: `http://admin:a ${PATH_TOKEN}@127.0.0.1:9/` });
  clean(`${deploy.stdout}${deploy.stderr}`, "deploy-doctor.rb");
  assert(deploy.stdout.includes("[REDACTED]@127.0.0.1:9"), `deploy-doctor.rb does not show the Hub CLI's line:\n${deploy.stdout}${deploy.stderr}`);

  if (commandPath("zsh")) {
    const audit = (what: string, extra: Record<string, string>) => run("zsh", [join(ROOT, "bin", "agent-store-legacy"), "audit", what], extra);
    const omlx = audit("omlx", { OMLX_BASE_URL: CUT });
    clean(`${omlx.stdout}${omlx.stderr}`, "agent-store audit omlx");
    assert(omlx.stdout.includes("not asked"), `agent-store asked a cut-short address:\n${omlx.stdout}${omlx.stderr}`);
    rmSync(ollamaSeen, { force: true });
    const held = audit("ollama", { OLLAMA_HOST: WITH_TOKEN });
    clean(`${held.stdout}${held.stderr}`, "agent-store audit ollama");
    assert(held.stdout.includes("not asked"), `agent-store audit ollama does not say it held back:\n${held.stdout}${held.stderr}`);
    const listed = audit("ollama", { OLLAMA_HOST: "http://127.0.0.1:9" });
    assert.deepEqual(ollamaAsked(), ["http://127.0.0.1:9 list", "http://127.0.0.1:9 ps"], `agent-store audit ollama:\n${listed.stdout}${listed.stderr}`);
  } else console.log("endpoint checks: no zsh, so bin/agent-store-legacy is not checked");

  // A readiness check of a fleet service, at an address with the same fault.
  const fleet = run("ruby", [join(store, "scripts", "readiness.rb"), "--json"], { CI_FLEET_QA_URL: CUT });
  clean(`${fleet.stdout}${fleet.stderr}`, "readiness");
  assert(fleet.stdout.includes("fleet-qa not asked"), `readiness asked a cut-short fleet address:\n${fleet.stdout}${fleet.stderr}`);

  for (const [server, hub] of [[WITH_USER, WITH_USER], [`admin:${PASSWORD}@127.0.0.1:9`, SPACED], [`http://admin:a" ${PASSWORD}@127.0.0.1:9`, WITH_USER]]) {
    const status = agentctl(["companion", "status", "--json", "--memory-server", server], { COMPANION_HUB_BASE_URL: hub });
    clean(`${status.stdout}${status.stderr}`, "companion status");
    for (const part of ["contacting ", "[REDACTED]@127.0.0.1:9", "Dashboard ", "[REDACTED]@127.0.0.1:9/mirror?tab=[REDACTED]"]) assert(status.stdout.includes(part), `companion status does not show "${part}":\n${status.stdout}${status.stderr}`);
    // Two names that mask alike keep a field each.
    const payload = (JSON.parse(status.stdout) as { services: Array<{ id: string; payload?: { routes?: Record<string, string> } }> }).services.find((service) => service.id === "companion-memory")?.payload;
    assert.deepEqual(Object.values(payload?.routes ?? {}).sort(), ["first-route", "second-route"], `companion status lost a field:\n${status.stdout}`);
  }
  // The shortcuts that add the configured server to the command line add none that is cut short.
  for (const shortcut of ["status", "llm"]) {
    const refused = agentctl(["companion", "memory", shortcut], { COMPANION_MEMORY_BASE_URL: CUT });
    clean(`${refused.stdout}${refused.stderr}`, `companion memory ${shortcut}`);
    assert(refused.status === 1 && refused.stderr.includes(CUT_SHORT) && !refused.stdout.includes("contacting"), `companion memory ${shortcut} ran the CLI at a cut-short address:\n${refused.stdout}${refused.stderr}`);
  }
  // The passthrough writes what the CLI printed: fetch quotes an address with a password in its own error.
  for (const [args, server] of [[["status"], WITH_USER], [["llm"], WITH_USER], [["search", "x"], WITH_USER], [[`--server=${BARE}`, "doctor"], ""]] as Array<[string[], string]>) {
    const passed = agentctl(["companion", "memory", ...args], { COMPANION_MEMORY_BASE_URL: server, COMPANION_HUB_BASE_URL: "" });
    clean(`${passed.stdout}${passed.stderr}`, `companion memory ${args[0].split("=")[0]}`);
    assert(passed.stdout.includes("[REDACTED]@127.0.0.1:9") && passed.stderr.includes("no answer at "), `companion memory ${args[0].split("=")[0]} lost what the CLI said:\n${passed.stdout}${passed.stderr}`);
  }
  const slashed = agentctl(["companion", "memory", "search", "x"], { CI_SERVER_URL: SLASHED, COMPANION_MEMORY_BASE_URL: "", COMPANION_HUB_BASE_URL: "" });
  clean(`${slashed.stdout}${slashed.stderr}`, "companion memory with a closing slash in the address");
  assert(slashed.stdout.includes('"root":"[REDACTED]@127.0.0.1:9"'), `companion memory lost the address the CLI quoted:\n${slashed.stdout}${slashed.stderr}`);
  // With nothing to hide in any configured address, it writes the output as it is.
  const plain = agentctl(["companion", "memory", "search", "x"], { COMPANION_MEMORY_BASE_URL: "http://127.0.0.1:9", COMPANION_HUB_BASE_URL: "http://127.0.0.1:9" });
  assert(plain.stdout.includes(`http://operator:${PASSWORD}@127.0.0.1:9/mirror?tab=${PASSWORD}`), `the passthrough changed the output for an ordinary address:\n${plain.stdout}${plain.stderr}`);
  const held = agentctl(["companion", "status", "--json", "--no-hub", "--memory-server", CUT]);
  clean(`${held.stdout}${held.stderr}`, "companion status at a cut-short address");
  assert(held.stdout.includes(CUT_SHORT), `companion status asked a cut-short address:\n${held.stdout}${held.stderr}`);

  // The console answers without printing the report, and answers without the credentials.
  const server = spawn(process.execPath, selfInvocation(["atlas", "--port", "0"]), { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  try {
    server.stderr!.on("data", (chunk) => { said += chunk.toString(); });
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Atlas did not start: ${said}`)), 60_000);
      server.stdout!.on("data", (chunk) => {
        said += chunk.toString();
        const address = /http:\/\/127\.0\.0\.1:\d+/.exec(said);
        if (address) { clearTimeout(timer); resolve(address[0]); }
      });
    });
    const answer = await (await fetch(`${url}/api/check/doctor`)).text();
    clean(answer, "/api/check/doctor");
    assert(answer.includes(`endpoint ${SHOWN_USER}`), `/api/check/doctor does not say where the Hub is:\n${answer}`);
  } finally {
    if (server.exitCode === null) { server.kill(); await once(server, "exit"); }
  }
  clean(said, "the console's own output");
  assert(!said.includes("CI Agent Sync doctor"), "the console printed the report it was asked for");
}

export async function endpointUrlChecks(): Promise<void> {
  maskChecks();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-sync-endpoints-")));
  try {
    sourceChecks(dir);
    if (process.platform !== "win32") await outputChecks(dir); // the stand-ins are shell scripts
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
