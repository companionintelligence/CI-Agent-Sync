// The commands `agentctl` and `agent-store` hand to the legacy shell script, run the way a
// person runs them: typing at a prompt, from their own folder, with no locale. Stand-ins
// replace the keychain, so nothing on this machine is read or written.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { ROOT, commandPath, hermesMetadataCommand } from "./core.ts";
import { renderArtifacts } from "./operations.ts";
import { writerChecks } from "./writers.test.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function script(path: string, lines: string[]): void {
  writeFileSync(path, `${lines.join("\n")}\n`);
  chmodSync(path, 0o755);
}

function shellChecks(folder: string): void {
  const shim = join(folder, "shim");
  const log = join(folder, "calls.log");
  const project = join(folder, "project");
  mkdirSync(shim);
  mkdirSync(project);
  // macOS reads and writes the keychain with `security`, Linux with `secret-tool`.
  script(join(shim, "security"), ["#!/bin/sh", `echo "$*" >> '${log}'`, 'case "$*" in find-generic-password*-w*) echo stand-in-key;; esac']);
  script(join(shim, "secret-tool"), ["#!/bin/sh", `case "$1" in store) cat >> '${log}';; lookup) echo stand-in-key;; esac`]);
  const env = { ...process.env, HOME: folder, USER: "tester", PATH: `${shim}${delimiter}${process.env.PATH}`, AGENT_CONFIGS_SECRET_BACKEND: "native", AGENT_CONFIGS_OP_BINARY: join(folder, "no-op") };
  const run = (bin: string, args: string[], options: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv } = {}) =>
    spawnSync(join(ROOT, "bin", bin), args, { cwd: options.cwd ?? project, input: options.input, env: options.env ?? env, encoding: "utf8", timeout: 60_000 });

  for (const bin of ["agent-store", "agentctl"]) {
    const typed = `typed-at-the-prompt-${bin}`;
    const saved = run(bin, ["credentials", "set-native", "openai"], { input: `${typed}\n` });
    assert(saved.status === 0 && readFileSync(log, "utf8").includes(typed), `${bin} credentials set-native did not receive what was typed: ${saved.stdout}${saved.stderr}`);
  }

  const wrapped = run("agent-store", ["with", "openai", "--", "sh", "-c", 'pwd -P; read line && echo "read $line"; echo "key $OPENAI_API_KEY"'], { input: "hello\n" });
  assert(wrapped.status === 0 && wrapped.stdout.includes(`${realpathSync(project)}\n`), `agent-store with did not run in the caller's folder: ${wrapped.stdout}${wrapped.stderr}`);
  // The program replaces the wrapper, so a service run through it gets signals and exit status itself.
  const handed = run("agent-store", ["with", "openai", "--", "sh", "-c", "echo parent $PPID; exit 7"]);
  assert(handed.status === 7 && handed.stdout.includes(`parent ${process.pid}\n`), `agent-store with did not hand the process over: ${handed.status} ${handed.stdout}`);
  assert(wrapped.stdout.includes("read hello") && wrapped.stdout.includes("key stand-in-key"), `agent-store with lost the input or the key: ${wrapped.stdout}`);

  assert(spawnSync("git", ["init", "--quiet", project]).status === 0, "could not create a target repository");
  const synced = run("agentctl", ["sync", "--target", ".", "--json"]);
  const target = JSON.parse(synced.stdout || "{}").targets?.[0]?.path;
  assert(target && realpathSync(target) === realpathSync(project), `sync --target . resolved to ${target}, not the caller's folder`);

  for (const bin of ["agent-store", "agentctl"]) {
    const fallbacks = run(bin, ["fallbacks"]);
    assert(fallbacks.status === 0 && fallbacks.stdout.includes("Fallback policy"), `${bin} fallbacks printed nothing`);
  }

  const bare = { ...env, LANG: "", LC_ALL: "", LC_CTYPE: "", CI_ROOT: join(folder, "ci") };
  const inventory = run("agent-store", ["repos", "inventory"], { env: bare });
  assert(inventory.status === 0 && inventory.stdout.includes("missing"), `repos inventory failed without a locale: ${inventory.stderr.slice(0, 300)}`);
}

// 1Password's command line asks its questions on the controlling terminal, and asking it can bring
// up 1Password's unlock prompt, so doctor asks it only with --1password. A doctor that no one at a
// keyboard runs (the console's, a backup's) gives the secret stores a session of their own, where
// there is no terminal to paint over or to read keys from.
function probeSessionChecks(folder: string): void {
  const shim = join(folder, "probes");
  const log = join(folder, "probes.log");
  mkdirSync(shim);
  // Each stand-in writes its name, its process and its process group.
  const record = `echo "$(basename "$0") $$ $(ps -o pgid= -p $$)" >> '${log}'`;
  script(join(shim, "op"), ["#!/bin/sh", record, "echo '[]'"]);
  script(join(shim, "security"), ["#!/bin/sh", record, "exit 44"]);
  script(join(shim, "secret-tool"), ["#!/bin/sh", record, "exit 1"]);
  const closed = "http://127.0.0.1:9";
  const env = { ...process.env, HOME: join(folder, "probe-home"), USER: "tester", CI_ROOT: join(folder, "probe-ci"), PATH: [shim, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter), AGENT_CONFIGS_SECRET_BACKEND: "", AGENT_CONFIGS_OP_BINARY: join(shim, "op"), OLLAMA_HOST: closed, OMLX_BASE_URL: closed, OMNIROUTE_BASE_URL: closed, COMPANION_HUB_BASE_URL: closed, COMPANION_MEMORY_BASE_URL: closed };
  const run = (...args: string[]) => {
    writeFileSync(log, "");
    const checked = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "doctor", "--json", ...args], { env, input: "", encoding: "utf8", timeout: 60_000 });
    const checks = (JSON.parse(checked.stdout || "{}").checks ?? []) as Array<{ id: string; status: string; detail: string }>;
    assert(checks.some((check) => check.id === "credential-backend.onepassword"), `doctor ${args.join(" ")} did not report: ${checked.stderr}`);
    return { checks, calls: readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => line.trim().split(/\s+/)) };
  };
  // Not asked for: 1Password is left alone, and doctor says how to ask it.
  const quiet = run();
  const backend = quiet.checks.find((check) => check.id === "credential-backend.onepassword")!;
  assert(!quiet.calls.some(([name]) => name === "op") && quiet.calls.some(([name]) => name === "security" || name === "secret-tool"), `doctor without --1password ran: ${JSON.stringify(quiet.calls)}`);
  assert(backend.status === "info" && backend.detail.includes("agentctl doctor --1password"), `doctor without --1password says of 1Password: ${JSON.stringify(backend)}`);
  const credential = quiet.checks.find((check) => check.id === "credential.openai")!;
  assert(credential.status === "info" && credential.detail.includes("1Password was not asked"), `doctor without --1password calls a credential missing that may be in 1Password: ${JSON.stringify(credential)}`);
  // Asked for: the vault and its items, each store in a session of its own.
  const { calls } = run("--1password");
  assert(calls.filter(([name]) => name === "op").length === 2 && calls.some(([name]) => name !== "op"), `doctor --1password did not probe the secret stores: ${JSON.stringify(calls)}`);
  const attached = calls.filter(([, pid, group]) => pid !== group);
  assert(attached.length === 0, `a doctor with no one at the keyboard ran a secret store in its own terminal session: ${JSON.stringify(attached)}`);
}

// doctor looks at every workspace checkout with `git status`, which takes index.lock and rewrites
// .git/index when it can. Agents work in those checkouts, so every Git command doctor runs only
// reads: GIT_OPTIONAL_LOCKS=0.
function doctorGitChecks(folder: string): void {
  const shim = join(folder, "git-probes");
  const log = join(folder, "git.log");
  mkdirSync(shim);
  script(join(shim, "git"), ["#!/bin/sh", `echo "GIT_OPTIONAL_LOCKS=\${GIT_OPTIONAL_LOCKS:-unset} $*" >> '${log}'`, 'if [ "$1" = --version ]; then echo "git version 2.99.0"; fi']);
  // The keychain stays out of it.
  script(join(shim, "security"), ["#!/bin/sh", "exit 44"]);
  script(join(shim, "secret-tool"), ["#!/bin/sh", "exit 1"]);
  const ciRoot = join(folder, "git-ci");
  mkdirSync(join(ciRoot, "CI-Common", ".git"), { recursive: true });
  const closed = "http://127.0.0.1:9";
  const env = { ...process.env, HOME: join(folder, "git-home"), USER: "tester", CI_ROOT: ciRoot, PATH: [shim, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter), AGENT_CONFIGS_SECRET_BACKEND: "native", AGENT_CONFIGS_OP_BINARY: join(folder, "no-op"), OLLAMA_HOST: closed, OMLX_BASE_URL: closed, OMNIROUTE_BASE_URL: closed, COMPANION_HUB_BASE_URL: closed, COMPANION_MEMORY_BASE_URL: closed };
  const checked = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "doctor", "--json"], { env, input: "", encoding: "utf8", timeout: 60_000 });
  const repos = JSON.parse(checked.stdout || "{}").checks?.find((check: { id: string }) => check.id === "workspace.repositories");
  assert(repos?.detail?.startsWith("1 present"), `doctor did not find the one workspace checkout: ${JSON.stringify(repos)} ${checked.stderr}`);
  const calls = readFileSync(log, "utf8").trim().split("\n");
  assert(calls.some((line) => line.endsWith(`-C ${join(ciRoot, "CI-Common")} status --porcelain`)), `doctor did not look at the workspace checkout: ${JSON.stringify(calls)}`);
  const locking = calls.filter((line) => !line.startsWith("GIT_OPTIONAL_LOCKS=0 "));
  assert(locking.length === 0, `doctor ran Git without GIT_OPTIONAL_LOCKS=0, so it can take index.lock in a checkout someone works in: ${JSON.stringify(locking)}`);
}

// An endpoint doctor cannot reach is reported with what stopped it (fetch keeps that in
// error.cause), not as "unreachable: TypeError". Only loopback addresses are tried.
function doctorEndpointChecks(folder: string): void {
  const shim = join(folder, "endpoint-probes");
  mkdirSync(shim);
  script(join(shim, "security"), ["#!/bin/sh", "exit 44"]);
  script(join(shim, "secret-tool"), ["#!/bin/sh", "exit 1"]);
  // A port nothing listens on: taken from the system, then let go.
  const port = Number(spawnSync(process.execPath, ["-e", 'const server = require("node:net").createServer().listen(0, "127.0.0.1", () => { process.stdout.write(String(server.address().port)); server.close(); });'], { encoding: "utf8", timeout: 10_000 }).stdout);
  assert(port > 0, "could not find a free port");
  const env = { ...process.env, HOME: join(folder, "endpoint-home"), USER: "tester", CI_ROOT: join(folder, "endpoint-ci"), PATH: [shim, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter), AGENT_CONFIGS_SECRET_BACKEND: "native", AGENT_CONFIGS_OP_BINARY: join(folder, "no-op"), OLLAMA_HOST: `http://127.0.0.1:${port}`, OMLX_BASE_URL: `http://localhost:${port}`, OMNIROUTE_BASE_URL: "http://127.0.0.1:9", COMPANION_HUB_BASE_URL: `http://127.0.0.1:${port}`, COMPANION_MEMORY_BASE_URL: `http://127.0.0.1:${port}` };
  const checked = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "doctor", "--json"], { env, input: "", encoding: "utf8", timeout: 60_000 });
  const checks = (JSON.parse(checked.stdout || "{}").checks ?? []) as Array<{ id: string; detail: string }>;
  const detail = (id: string) => checks.find((check) => check.id === id)?.detail ?? `no ${id} check: ${checked.stderr}`;
  assert(new RegExp(`^/api/tags unreachable: connect ECONNREFUSED 127\\.0\\.0\\.1:${port} \\(2 attempts, \\d+ms\\)$`, "u").test(detail("runtime.ollama")), `doctor says of a refused connection: ${detail("runtime.ollama")}`);
  // localhost may have two addresses, each refused on its own.
  assert(detail("runtime.omlx").startsWith("/v1/models unreachable: connect ECONNREFUSED ") && detail("runtime.omlx").includes(`:${port}`), `doctor says of localhost refusing: ${detail("runtime.omlx")}`);
  // A port fetch never connects to says so.
  assert(detail("runtime.omniroute.models").startsWith("/v1/models unreachable: bad port ("), `doctor says of a port fetch refuses: ${detail("runtime.omniroute.models")}`);
  assert(detail("runtime.companion-hub").startsWith("/health unreachable: connect ECONNREFUSED"), `doctor says of the Hub: ${detail("runtime.companion-hub")}`);
  assert(!checks.some((check) => check.id.startsWith("runtime.") && check.detail.includes("TypeError")), `a runtime check still hides its cause: ${JSON.stringify(checks.filter((check) => check.id.startsWith("runtime.")))}`);
}

function hermesChecks(folder: string): void {
  const home = join(folder, "hermes");
  mkdirSync(join(home, "venv"), { recursive: true });
  const launcher = join(home, "hermes");
  const python = join(home, "python3");
  script(python, ["#!/bin/sh", "exit 0"]);
  // Two shell hand-overs, then Python: the shape of the desktop install.
  script(join(home, "stage2"), ["#!/bin/sh", `exec ${python} -I -c 'import hermes_cli' "$@"`]);
  script(launcher, ["#!/bin/sh", `exec ${join(home, "stage2")} "$@"`]);
  assert(hermesMetadataCommand(launcher)?.[0] === python, "the Hermes probe did not find the launcher's Python");
  // A virtual environment: a console script beside its Python.
  script(join(home, "venv", "python3"), ["#!/bin/sh", "exit 0"]);
  script(join(home, "venv", "hermes"), [`#!${join(home, "venv", "python3")}`, "from hermes_cli.main import main"]);
  script(launcher, ["#!/bin/sh", `exec "${join(home, "venv", "hermes")}" "$@"`]);
  assert(hermesMetadataCommand(launcher)?.[0] === join(home, "venv", "python3"), "the Hermes probe did not find the virtual environment's Python");
  // No Python to be found: the probe must not fall back to running Hermes.
  script(join(home, "opaque"), ["#!/bin/sh", "echo started"]);
  script(launcher, ["#!/bin/sh", `exec ${join(home, "opaque")} "$@"`]);
  assert(hermesMetadataCommand(launcher) === null && hermesMetadataCommand(join(home, "absent")) === null, "the Hermes probe offered to run a launcher it cannot read");
  script(launcher, ["#!/bin/sh", `exec ${launcher} "$@"`]);
  assert(hermesMetadataCommand(launcher) === null, "the Hermes probe offered to run a launcher that only hands over to itself");
}

function renderChecks(folder: string): void {
  const output = join(folder, "rendered");
  renderArtifacts({ agent: "aider-desk", output });
  assert(!readFileSync(join(output, "aider-desk", "mcp-servers.json"), "utf8").includes("${HUB_ROOT}"), "render left ${HUB_ROOT} in the Aider Desk config");
}

// Re-running the OpenClaw installer must keep OpenClaw's own service-env launcher in front.
function openclawInstallerChecks(folder: string): void {
  const home = join(folder, "openclaw-home");
  const shim = join(folder, "openclaw-shim");
  const plist = join(home, "Library", "LaunchAgents", "ai.openclaw.gateway.plist");
  mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
  mkdirSync(shim);
  script(join(shim, "security"), ["#!/bin/sh", 'case "$*" in find-generic-password*-w*) echo stand-in-key;; esac']);
  script(join(shim, "launchctl"), ["#!/bin/sh", "exit 0"]);
  const wrapper = join(home, ".local", "bin", "openclaw-gateway-with-omlx");
  const launcher = ["/bin/sh", join(home, "ai.openclaw.gateway-env-wrapper.sh"), join(home, "gateway.env")];
  const env = { ...process.env, HOME: home, USER: "tester", PATH: `${shim}${delimiter}${process.env.PATH}`, AGENT_CONFIGS_SECRET_BACKEND: "native", AGENT_CONFIGS_OP_BINARY: join(folder, "no-op"), OPENCLAW_BIN: join(shim, "openclaw") };
  for (const [written, expected] of [
    [[...launcher, "/opt/node", "/opt/openclaw.mjs", "gateway", "--port", "19999"], [...launcher, wrapper, "gateway", "--port", "19999"]],
    [["/opt/openclaw", "gateway", "--port", "18789"], [wrapper, "gateway", "--port", "18789"]],
  ]) {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>ProgramArguments</key><array>${written.map((value) => `<string>${value}</string>`).join("")}</array></dict></plist>`;
    script(join(shim, "openclaw"), ["#!/bin/sh", `[ "$1 $2" = "gateway install" ] && printf '%s' '${xml}' > '${plist}'`]);
    const run = spawnSync("zsh", [join(ROOT, "scripts", "install-openclaw-local.zsh")], { env, encoding: "utf8", timeout: 60_000 });
    assert(run.status === 0, `the OpenClaw installer failed: ${run.stdout}${run.stderr}`);
    const args = JSON.parse(spawnSync("plutil", ["-extract", "ProgramArguments", "json", "-o", "-", plist], { encoding: "utf8" }).stdout);
    assert(JSON.stringify(args) === JSON.stringify(expected), `the installer wrote ${JSON.stringify(args)}, expected ${JSON.stringify(expected)}`);
  }
}

function auditCheck(): void {
  // `openclaw doctor --non-interactive` applies migrations; an audit must only look.
  const legacy = readFileSync(join(ROOT, "bin", "agent-store-legacy"), "utf8");
  const doctorLines = legacy.split("\n").filter((line) => /(openclaw-runtime|openclaw-gateway-with-omlx)"? doctor/.test(line));
  assert(doctorLines.length === 2 && doctorLines.every((line) => line.includes("doctor --lint") && !line.includes("--non-interactive")), "the OpenClaw audit must run doctor --lint only");
}

export function storeCommandChecks(): void {
  const folder = mkdtempSync(join(tmpdir(), "store-commands-"));
  try {
    if (process.platform !== "win32" && commandPath("zsh")) shellChecks(folder);
    else console.log("store command checks: skipped the shell commands, which need zsh");
    if (process.platform !== "win32") probeSessionChecks(folder);
    else console.log("store command checks: skipped the secret-store probes, which need a POSIX shell");
    if (process.platform !== "win32") doctorGitChecks(folder);
    else console.log("store command checks: skipped doctor's Git commands, which need a POSIX shell");
    if (process.platform !== "win32") doctorEndpointChecks(folder);
    else console.log("store command checks: skipped doctor's endpoints, which need a POSIX shell");
    if (process.platform !== "win32") hermesChecks(folder);
    renderChecks(folder);
    writerChecks(folder);
    auditCheck();
    if (process.platform === "darwin" && commandPath("rg")) openclawInstallerChecks(folder);
    else console.log("store command checks: skipped the OpenClaw installer, which needs macOS and ripgrep");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
