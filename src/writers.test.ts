// The commands that write or remove files, run in throwaway folders that also hold files
// of the user's. Each of those must still be there, unchanged, afterwards.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { ROOT, commandPath } from "./core.ts";
import { mcpApply } from "./mcp-sync.ts";
import { RENDER_MARKER, renderArtifacts } from "./operations.ts";
import { evidenceRefusal } from "./platform.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const read = (path: string): string => readFileSync(path, "utf8");
const mode = (path: string): number => statSync(path).mode & 0o777;
const linked = (path: string): boolean => lstatSync(path).isSymbolicLink();
const names = (path: string): string => readdirSync(path).sort().join();
const cli = (args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }) =>
  spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), ...args], { ...options, encoding: "utf8", timeout: 120_000 });

function reportChecks(folder: string): void {
  // The script in a stand-in store, whose probes only answer.
  const store = join(folder, "report-store");
  for (const name of [".git", "bin", "scripts", "integrations"]) mkdirSync(join(store, name), { recursive: true });
  for (const name of ["export-report.rb", "process_helpers.rb", "store_paths.rb"]) copyFileSync(join(ROOT, "scripts", name), join(store, "scripts", name));
  writeFileSync(join(store, "bin", "agentctl"), "#!/bin/sh\necho '{}'\n");
  chmodSync(join(store, "bin", "agentctl"), 0o755);
  writeFileSync(join(store, "scripts", "readiness.rb"), "puts '{}'\n");
  writeFileSync(join(store, "integrations", "operator-contract.yaml"), "version: 1\n");
  const project = join(folder, "report-project");
  const elsewhere = join(folder, "report-elsewhere.json");
  mkdirSync(project);
  writeFileSync(join(project, "keep.txt"), "mine\n");
  writeFileSync(elsewhere, "mine\n");
  symlinkSync(elsewhere, join(project, "manifest.json"));
  const env = { PATH: process.env.PATH, HOME: join(folder, "report-home") };
  const report = (...args: string[]) => spawnSync("ruby", [join(store, "scripts", "export-report.rb"), ...args], { cwd: project, env, encoding: "utf8", timeout: 60_000 });

  const unforced = report("--output", ".");
  assert(unforced.status !== 0 && unforced.stderr.includes("--force") && names(project) === "keep.txt,manifest.json", `report wrote into an existing folder without --force: ${unforced.stderr}`);
  const empty = report("--output", "", "--force");
  assert(empty.status !== 0 && names(project) === "keep.txt,manifest.json", `report took --output "" for the folder it was run in: ${empty.stdout}`);
  const forced = report("--output", ".", "--force");
  assert(forced.status === 0, `report --force failed: ${forced.stderr}${forced.stdout}`);
  assert(names(project) === "conformance.json,harness-smoke.json,keep.txt,manifest.json,operator-contract.yaml,readiness.json", `report --force changed what else was there: ${names(project)}`);
  assert(read(join(project, "keep.txt")) === "mine\n" && read(elsewhere) === "mine\n" && !linked(join(project, "manifest.json")), "report --force changed a file of the user's");

  // agentctl runs the script where the command is typed, so a relative --output means what it
  // says. Agent Sync has a README.md file too: read from there, this stops just as early.
  writeFileSync(join(project, "README.md"), "mine\n");
  const typed = cli(["agentctl", "report", "--output", "README.md"], { cwd: project });
  assert(typed.status !== 0 && `${typed.stdout}${typed.stderr}`.includes(join(realpathSync(project), "README.md")), `agentctl report read --output from another folder: ${typed.stdout}${typed.stderr}`);
}

function repairChecks(folder: string): void {
  const home = join(folder, "repair-home");
  const dotfiles = join(home, "dotfiles");
  mkdirSync(dotfiles, { recursive: true });
  const real = join(dotfiles, "openclaw.json");
  const config = join(home, "openclaw.json");
  // Assembled here so scripts/scan-credentials.sh does not read this fixture as a key.
  const value = ["sample", "private", "value"].join("-");
  const original = `${JSON.stringify({ agents: { entries: { helper: {} }, defaults: { modelPolicy: { allow: ["local/*"] }, models: { "local/small": {} } } }, plugins: { allow: ["google"], entries: { google: {} } }, skills: { entries: { notes: { apiKey: value } } } })}\n`;
  writeFileSync(real, original);
  chmodSync(real, 0o640);
  symlinkSync(real, config);
  const repair = (...args: string[]) => spawnSync("ruby", [join(ROOT, "scripts", "repair-openclaw.rb"), ...args], { env: { PATH: process.env.PATH, HOME: home, OPENCLAW_CONFIG: config }, encoding: "utf8", timeout: 60_000 });
  const untouched = (): boolean => read(real) === original && names(home) === "dotfiles,openclaw.json" && names(dotfiles) === "openclaw.json";

  const help = repair("--apply", "--help");
  assert(help.status === 0 && help.stdout.includes("Usage:") && untouched(), `repair --help wrote, or gave no usage: ${help.stdout}${help.stderr}`);
  assert(repair("--aply").status === 2 && untouched(), "repair took a misspelled option");
  const preview = repair();
  assert(preview.status === 0 && untouched(), `repair without --apply wrote: ${preview.stdout}${preview.stderr}`);
  assert(preview.stdout.includes("agents.entries") && preview.stdout.includes("skills.entries.notes.apiKey") && !preview.stdout.includes(value), `the repair preview does not name what goes, or shows a value: ${preview.stdout}`);

  const applied = repair("--apply");
  assert(applied.status === 0 && !applied.stdout.includes(value), `repair --apply failed or showed a value: ${applied.stdout}${applied.stderr}`);
  const written = JSON.parse(read(real));
  assert(written.agents.entries === undefined && written.skills.entries.notes.apiKey === undefined, "repair --apply did not repair");
  assert(written.plugins.allow.join() === "google", "repair left plugins.allow empty, which lets every plugin load");
  assert(written.agents.defaults.models === undefined && written.agents.defaults.modelPolicy.allow.join() === "local/*", `repair changed which models the user allows: ${read(real)}`);
  assert(linked(config) && mode(real) === 0o640 && names(dotfiles) === "openclaw.json", "repair replaced a linked config, its mode, or left a temporary file");
  const copy = readdirSync(home).find((name) => name.endsWith(".bak"));
  assert(copy && read(join(home, copy)) === original && mode(join(home, copy)) === 0o600, `repair kept no private copy of the original: ${names(home)}`);

  const again = repair("--apply");
  assert(again.status === 0 && again.stdout.includes("No repair needed") && JSON.parse(read(real)).agents.defaults.modelPolicy.allow.join() === "local/*", `a second repair changed the config: ${again.stdout}`);

  // With no policy, the repair makes no allowlist, and says what an older config loses with the map.
  writeFileSync(real, `${JSON.stringify({ agents: { defaults: { models: { "local/small": {} } } } })}\n`);
  assert(repair().stdout.includes("without it any model may run"), "the preview does not say that the map was an allowlist");
  assert(repair("--apply").status === 0 && JSON.stringify(JSON.parse(read(real)).agents.defaults) === "{}", `repair made a model allowlist: ${read(real)}`);
  writeFileSync(real, `${JSON.stringify({ agents: { defaults: { models: {}, modelPolicy: {} } } })}\n`);
  assert(!repair().stdout.includes("any model may run"), "repair warned about an allowlist a config with a policy does not have");

  // Comments go with a rewrite, so the preview says so. A // inside a string is not one.
  writeFileSync(real, '{"agents": {"entries": {}}, "url": "https://models.invalid/*"}\n');
  assert(!repair().stdout.includes("comments"), "repair took a // or /* in a string for a comment");
  for (const comment of ['// mine\n{"agents": {"entries": {}}}\n', '{"a": "\\"", "agents": {"entries": {} /* mine */}}\n']) {
    writeFileSync(real, comment);
    const warned = repair();
    assert(warned.status === 0 && warned.stdout.includes("The rewrite drops the file's comments") && read(real) === comment, `the preview does not say that comments go: ${warned.stdout}${warned.stderr}`);
  }

  // A file that cannot be read, or written back, stops the repair without a value being shown.
  const unreadable: [Buffer, string][] = [
    [Buffer.from(`{"token": "${value}" "x": 1}`), "is not a plain JSON object"],
    [Buffer.concat([Buffer.from(`{"agents": {"entries": {}}, "token": "${value}`), Buffer.from([0xff]), Buffer.from('"}')]), "is not valid UTF-8"],
    [Buffer.from(`{"agents": {"entries": {}}, "token": "${value}\\udc00"}`), "not valid UTF-8"],
  ];
  const copies = readdirSync(home).length;
  for (const [bytes, said] of unreadable) {
    writeFileSync(real, bytes);
    const failed = repair("--apply");
    const output = `${failed.stdout}${failed.stderr}`;
    assert(failed.status !== 0 && output.includes(said) && !output.includes(value), `repair quoted a config it cannot use, or did not say why: ${output}`);
    assert(readFileSync(real).equals(bytes) && readdirSync(home).length === copies && names(dotfiles) === "openclaw.json", "repair changed or copied a config it cannot use");
  }
}

function mcpWriteChecks(folder: string): void {
  const home = join(folder, "mcp-home");
  const dotfiles = join(home, "dotfiles");
  mkdirSync(dotfiles, { recursive: true });
  const real = join(dotfiles, "claude.json");
  const config = join(home, ".claude.json");
  const original = `${JSON.stringify({ history: ["keep"], mcpServers: {} })}\n`;
  writeFileSync(real, original);
  chmodSync(real, 0o640);
  symlinkSync(real, config);
  const apply = () => mcpApply({ home, bundles: { core: { servers: ["hub"] } }, servers: { hub: { transport: "http", url: "https://hub.invalid/mcp", clients: ["claude"] } }, selected: ["core"], apply: true, prune: false, files: [{ harness: "claude", path: config, key: "mcpServers" }], backups: join(home, "kept") });

  // A new file is renamed over the old one, so a write that cannot finish changes nothing.
  if (process.getuid?.() !== 0) {
    chmodSync(dotfiles, 0o500);
    try {
      const failed = apply();
      assert(failed.written.length === 0 && failed.rows.some((row) => row.status === "failed") && read(real) === original, `mcp apply wrote into the file in place: ${JSON.stringify(failed)}`);
    } finally {
      chmodSync(dotfiles, 0o700);
    }
  }
  const done = apply();
  assert(done.written.join() === config && JSON.parse(read(real)).mcpServers.hub, `mcp apply did not write: ${JSON.stringify(done)}`);
  assert(linked(config) && mode(real) === 0o640 && names(dotfiles) === "claude.json", "mcp apply replaced a linked config, its mode, or left a temporary file");
  const copy = done.previous && join(done.previous, "claude.json");
  assert(copy && read(copy) === original && mode(copy) === 0o600, `mcp apply kept no private copy of what it replaced: ${done.previous}`);
}

function evidenceChecks(folder: string): void {
  const own = join(folder, "extension");
  mkdirSync(own);
  const manifest = `${JSON.stringify({ manifest_version: 3, name: "mine" })}\n`;
  writeFileSync(join(own, "manifest.json"), manifest);
  assert(evidenceRefusal(own, false)?.includes("manifest.json") && evidenceRefusal(own, true) === null, "evidence would replace a manifest.json of the user's without --force");
  const earlier = join(folder, "earlier-evidence");
  mkdirSync(earlier);
  writeFileSync(join(earlier, "preflight.json"), "{}\n");
  assert(evidenceRefusal(earlier, false)?.includes("preflight.json"), "evidence would replace a preflight.json that no bundle lists");
  writeFileSync(join(earlier, "manifest.json"), JSON.stringify({ schema_version: 1, artifacts: [{ path: "preflight.json", sha256: "" }] }));
  assert(evidenceRefusal(earlier, false) === null, "evidence refused to replace an earlier bundle");
  const run = cli(["platform", "evidence", "--output", own], { cwd: folder });
  assert(run.status === 2 && read(join(own, "manifest.json")) === manifest && !existsSync(join(own, "preflight.json")), `platform evidence did not refuse: ${run.status} ${run.stderr}`);
}

function forcedRenderChecks(folder: string): void {
  const output = join(folder, "render-dotfiles");
  const mine = join(folder, "render-settings.json");
  mkdirSync(join(output, "vscode", "snippets"), { recursive: true });
  writeFileSync(join(output, "vscode", "keybindings.json"), "mine\n");
  writeFileSync(mine, "mine\n");
  symlinkSync(mine, join(output, "vscode", "settings.json"));
  renderArtifacts({ agent: "vscode", output, force: true });
  assert(existsSync(join(output, "vscode", "snippets")) && read(join(output, "vscode", "keybindings.json")) === "mine\n", "a forced render of one agent removed files it does not write");
  assert(read(mine) === "mine\n" && !linked(join(output, "vscode", "settings.json")), "render wrote through a linked file");
  // The folder holds only render's entry names now, as one rendered before the marker did. It is
  // still the user's: a plain render refuses it, and removes nothing.
  for (const agent of ["all", "vscode"]) {
    let refused = "";
    try {
      renderArtifacts({ agent, output });
    } catch (error) {
      refused = String(error);
    }
    assert(refused.includes("--force") && existsSync(join(output, "vscode", "snippets")) && read(join(output, "vscode", "keybindings.json")) === "mine\n", `after a forced render of one agent, a plain render of ${agent} took the folder for its own: ${refused}`);
  }

  const theirs = join(folder, "render-theirs");
  const via = join(folder, "render-via-link");
  mkdirSync(theirs);
  mkdirSync(via);
  writeFileSync(join(theirs, "settings.json"), "mine\n");
  writeFileSync(join(via, "notes.txt"), "mine\n");
  symlinkSync(theirs, join(via, "vscode"));
  renderArtifacts({ agent: "vscode", output: via, force: true });
  assert(names(theirs) === "settings.json" && read(join(theirs, "settings.json")) === "mine\n" && !linked(join(via, "vscode")), "render wrote through a linked agent folder");

  const all = join(folder, "render-all");
  renderArtifacts({ agent: "all", output: all });
  assert(read(join(all, "clients", "hermes.md")).includes("bundles: none (opt in)\n") && read(join(all, "clients", "claude.md")).includes("bundles: core\n"), "a client file does not name its default bundles");
}

// The legacy command is the same render, so it keeps what the render keeps.
function legacyRenderChecks(folder: string): void {
  const output = join(folder, "legacy-render");
  const store = (...args: string[]) => spawnSync(join(ROOT, "bin", "agent-store-legacy"), ["render", ...args], { cwd: folder, env: { ...process.env, AGENT_SYNC_NODE: process.execPath }, encoding: "utf8", timeout: 120_000 });
  const help = store("--output", "legacy-render", "--help");
  assert(help.status === 0 && help.stdout.includes("Usage:") && !existsSync(output), `agent-store render --help rendered: ${help.stdout}${help.stderr}`);
  const first = store("--agent", "vscode", "--output", "legacy-render");
  assert(first.status === 0 && existsSync(join(output, RENDER_MARKER)), `agent-store render failed: ${first.stderr}`);
  writeFileSync(join(output, "mine.txt"), "mine\n");
  const second = store("--output", "legacy-render");
  assert(second.status === 0 && read(join(output, "mine.txt")) === "mine\n", `agent-store render removed a file the user added: ${second.stderr}`);

  // An argument it does not know stops it, and --output=~/x means the home folder.
  for (const [args, said] of [[["--dry-run"], "Unknown option: --dry-run"], [["--output"], "--output needs a value."], [["--output="], "--output needs a value."], [["typed"], "Unknown argument: typed"]] as const) {
    const refused = store("--output", "refused", ...args);
    assert(refused.status === 2 && refused.stderr.includes(said) && !existsSync(join(folder, "refused")), `agent-store render ${args.join(" ")} did not stop: ${refused.status} ${refused.stderr}`);
  }
  const home = join(folder, "tilde-home");
  const tilde = spawnSync(join(ROOT, "bin", "agent-store-legacy"), ["render", "--agent", "vscode", "--output=~/rendered"], { cwd: folder, env: { ...process.env, HOME: home, AGENT_SYNC_NODE: process.execPath }, encoding: "utf8", timeout: 120_000 });
  assert(tilde.status === 0 && existsSync(join(home, "rendered", RENDER_MARKER)) && !existsSync(join(folder, "~")), `--output=~/x was not taken from the home folder: ${tilde.stdout}${tilde.stderr}`);
}

// A packaged build on a machine with no Ruby still keeps its profile in the state folder.
function bootstrapChecks(folder: string, zsh: string): void {
  const store = join(folder, "packaged");
  const tools = join(folder, "no-ruby");
  const state = join(folder, "bootstrap-state");
  for (const name of [join(store, "scripts"), join(store, "profiles", "machines"), tools]) mkdirSync(name, { recursive: true });
  for (const name of [join("scripts", "bootstrap-machine.zsh"), join("profiles", "machines", "macos-laptop.yaml.example")]) copyFileSync(join(ROOT, name), join(store, name));
  for (const tool of ["cp", "mkdir", "uname"]) symlinkSync(commandPath(tool)!, join(tools, tool));
  const run = spawnSync(zsh, [join(store, "scripts", "bootstrap-machine.zsh"), "--apply"], { env: { HOME: join(folder, "bootstrap-home"), PATH: tools, CI_AGENT_SYNC_STATE: state }, encoding: "utf8", timeout: 60_000 });
  assert(run.status === 0 && existsSync(join(state, "machine-profile.yaml")) && mode(state) === 0o700, `bootstrap without Ruby did not write the profile to the state folder: ${run.stdout}${run.stderr}`);
  assert(!existsSync(join(store, "profiles", "machines", "local.yaml")), "bootstrap without Ruby wrote into the packaged build");
}

// Asked for help, a command only prints. Each line here would otherwise write, delete or ask a
// secret store.
function helpChecks(folder: string): void {
  const box = join(folder, "help");
  const home = join(box, "home");
  const cwd = join(box, "cwd");
  const tools = join(box, "tools");
  for (const name of [home, tools, join(cwd, "repo", ".git")]) mkdirSync(name, { recursive: true });
  // Stand-ins for the secret stores, which note that they were asked.
  for (const name of ["security", "secret-tool", "op"]) {
    writeFileSync(join(tools, name), `#!/bin/sh\necho ${name} >> '${join(box, "asked")}'\nexit 44\n`);
    chmodSync(join(tools, name), 0o755);
  }
  writeFileSync(join(home, ".claude.json"), '{"mcpServers":{}}\n');
  writeFileSync(join(home, "openclaw.json"), '{"agents":{"entries":{}}}\n');
  writeFileSync(join(cwd, "in.json"), "{}\n");
  const env = {
    ...process.env, PATH: `${tools}${delimiter}${process.env.PATH}`, HOME: home, USERPROFILE: home,
    CI_AGENT_SYNC_STATE: join(home, "state"), CODEX_HOME: join(home, "codex"), CLAUDE_CONFIG_DIR: join(home, "claude"), XDG_CONFIG_HOME: join(home, "config"),
    XDG_STATE_HOME: join(home, "xdg-state"), HERMES_HOME: join(home, "hermes"), CI_ROOT: join(home, "ci"), OPENCLAW_CONFIG: join(home, "openclaw.json"),
    AGENT_CONFIGS_LEDGER_ROOT: join(home, "ledger"), AGENT_CONFIGS_OP_BINARY: join(tools, "op"), AGENT_CONFIGS_SECRET_BACKEND: "native", AGENT_SYNC_NODE: process.execPath,
  };
  const lines = [
    "agentctl render --output rendered --help",
    "agentctl platform evidence --output evidence -h",
    "agentctl mcp apply --apply --help",
    "agentctl backup --output -h",
    "agentctl redact-config in.json --help",
    "agentctl new local-first-app app --apply -h",
    "agentctl skills link --repo repo --apply --help",
    "agentctl ci init --repo repo --apply --help",
    "agentctl spec init --repo repo --apply --help",
    "agentctl worktrees add tree --branch b --agent a --why -h",
    "store backup --output backup --help",
  ];
  if (commandPath("ruby")) lines.push("agentctl repair openclaw --apply -h", "agentctl report --output report --force -h", "agentctl ledger plan --action a --target t --reason r --help", "agentctl ledger -h");
  if (commandPath("ruby") && commandPath("zsh")) lines.push("agentctl sync --apply -h", "agentctl repos sync --apply -h", "agentctl credentials delete openai --help", "agentctl install --apply -h", "store credentials delete openai -h", "store render --output rendered -h");
  const tree = (): string => readdirSync(box, { recursive: true, encoding: "utf8" }).sort().map((name) => (lstatSync(join(box, name)).isFile() ? `${name}=${read(join(box, name))}` : name)).join("\n");
  const before = tree();
  for (const line of lines) {
    const run = cli(line.split(" "), { cwd, env });
    assert(run.status === 0 && /usage:|^Commands:$|show this help/imu.test(run.stdout), `${line} did not print its usage: ${run.status} ${run.stdout}${run.stderr}`);
    assert(tree() === before, `${line} wrote or asked a secret store: ${tree()}`);
  }
  assert(cli(["agentctl", "platform", "evidence", "--help"], { cwd, env }).stdout.includes("[--output PATH] [--force]"), "the usage of platform evidence does not name --force");
}

export function writerChecks(folder: string): void {
  if (process.platform === "win32") {
    console.log("writer checks: skipped, since they need POSIX links and modes");
    return;
  }
  mcpWriteChecks(folder);
  evidenceChecks(folder);
  forcedRenderChecks(folder);
  helpChecks(folder);
  if (commandPath("ruby")) {
    reportChecks(folder);
    repairChecks(folder);
  } else console.log("writer checks: skipped the report and the OpenClaw repair, which need Ruby");
  const zsh = commandPath("zsh");
  if (zsh) {
    legacyRenderChecks(folder);
    bootstrapChecks(folder, zsh);
  } else console.log("writer checks: skipped the legacy render and the bootstrap, which need zsh");
}
