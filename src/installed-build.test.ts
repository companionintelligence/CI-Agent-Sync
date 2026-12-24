// An installed build (the desktop app, or a packaged build: the npm package, the bundle, app and
// images made from it, or a Homebrew install) writes nothing into its own folder: renders, evidence
// and reports go to the state folder, skill links point at copies there, and the setup hint names
// the real script. It takes no output inside or around the whole app or bundle, and reads the
// machine profile from the state folder. A checkout behaves as before.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, commandPath } from "./core.ts";
import { installFolder, installedBuild, isWithin, packagedBuild } from "./operations.ts";

/** This code as Homebrew installs it: in its Cellar, with no checkout around it. */
function packagedStore(store: string): void {
  mkdirSync(store, { recursive: true });
  for (const name of ["bin", "blueprints", "integrations", "package.json", "profiles", "repos", "scripts", "skills", "src"]) cpSync(join(ROOT, name), join(store, name), { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(store, "node_modules"), "dir");
}

/** Files at a path under `root`, each empty unless given. */
function write(root: string, files: Record<string, string>): string {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

export function installedBuildChecks(): void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-sync-installed-")));
  const home = join(dir, "home");
  const state = join(home, "state");
  const store = join(dir, "Cellar", "agent-sync", "0.2.1", "libexec");
  const project = join(dir, "project");
  const env = (extra: Record<string, string> = {}) => ({
    PATH: [join(dir, "stubs"), dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: home, USERPROFILE: home, CI_AGENT_SYNC_STATE: state, CI_ROOT: home,
    CODEX_HOME: join(home, "codex"), CLAUDE_CONFIG_DIR: join(home, "claude"), XDG_CONFIG_HOME: join(home, "config"), HERMES_HOME: join(home, "hermes"), ...extra,
  });
  const cli = (root: string, args: string[], code: number, extra: Record<string, string> = {}) => {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(root, "src", "cli.ts"), ...args], { cwd: root, env: env(extra), encoding: "utf8", timeout: 240_000 });
    assert.equal(result.status, code, [args.join(" "), result.error?.message, result.stderr, result.stdout].filter(Boolean).join("\n"));
    return result;
  };
  const under = (path: string, folder: string) => assert(path.startsWith(`${folder}${sep}`), `${path} is not under ${folder}`);
  try {
    mkdirSync(home, { recursive: true });
    mkdirSync(project);
    // No command here may reach the real Keychain.
    write(dir, { "stubs/security": "#!/bin/sh\nexit 44\n" });
    chmodSync(join(dir, "stubs", "security"), 0o755);
    packagedStore(store);

    // What counts as packaged and installed, and what is inside a folder.
    const layout = (name: string, ...files: string[]) => write(join(dir, "layouts", name), Object.fromEntries(files.map((file) => [file, ""])));
    assert.equal(packagedBuild(layout("npm", "dist/cli.js")), true);
    assert.equal(packagedBuild(layout("checkout", ".git/HEAD", "src/cli.ts")), false);
    // A copy of the sources, as an archive download or the Hub image holds them.
    const sources = layout("sources", "src/cli.ts");
    assert.equal(packagedBuild(sources), false);
    assert.equal(installedBuild({}, sources), false);
    assert.equal(installedBuild({ CI_AGENT_SYNC_DESKTOP: "1" }, sources), true);
    assert.equal(packagedBuild(store), true);
    symlinkSync(join(store, "src"), join(dir, "into-store"));
    assert.equal(isWithin(join(store, "local", "new"), store), true);
    assert.equal(isWithin(join(dir, "into-store", "new"), store), true);
    assert.equal(isWithin(`${store}-2`, store), false);

    // Renders, from a packaged build and from the desktop app over a checkout.
    const rendered = cli(store, ["render", "--agent", "vscode"], 0).stdout;
    assert(rendered.includes(`under ${join(state, "rendered")}`), rendered);
    assert(existsSync(join(state, "rendered", "vscode", "mcp.json")));
    assert(cli(ROOT, ["render", "--agent", "vscode"], 0, { CI_AGENT_SYNC_DESKTOP: "1" }).stdout.includes(`under ${join(state, "rendered")}`));
    assert(cli(store, ["render", "--output", join(store, "local", "rendered")], 2).stderr.includes("inside the installed Agent Sync"));
    cli(ROOT, ["render", "--output", join(ROOT, "local", "desktop-render-refused")], 2, { CI_AGENT_SYNC_DESKTOP: "1" });
    assert(!existsSync(join(ROOT, "local", "desktop-render-refused")));

    // Platform evidence.
    const preflight = (root: string, code: number[], ...args: string[]) => {
      const result = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(root, "src", "cli.ts"), "platform", "evidence", ...args], { cwd: root, env: env(), encoding: "utf8", timeout: 240_000 });
      assert(code.includes(result.status ?? -1), `${result.status}\n${result.stderr}\n${result.stdout}`);
      return result;
    };
    // The preflight itself may report errors on a bare machine (exit 1).
    const evidence = JSON.parse(preflight(store, [0, 1], "--json").stdout) as { evidence_directory: string };
    under(evidence.evidence_directory, join(state, "evidence"));
    assert(existsSync(join(evidence.evidence_directory, "manifest.json")));
    assert(preflight(store, [2], "--output", "evidence").stderr.includes("inside the installed Agent Sync"));
    assert(!existsSync(join(store, "evidence")) && !existsSync(join(store, "local")), "something was written into the packaged store");

    // The setup hint names the script where it is.
    const tools = JSON.parse(cli(store, ["spec", "toolchains", "--json", "--repo", project], 0).stdout) as { checks: { detail: string }[] };
    assert(tools.checks.some((check) => check.detail.includes(`run '${join(store, "scripts", "setup-toolchains.sh")}' install --apply`)), JSON.stringify(tools));
    assert(tools.checks.every((check) => !/ \.?\/?scripts\/setup-toolchains\.sh /u.test(check.detail)), JSON.stringify(tools));

    // Skill links point at copies in the state folder, which follow the build.
    const linked = JSON.parse(cli(store, ["skills", "link", "--repo", project, "--apply", "--json"], 0).stdout) as { ops: { kind: string; path: string; status: string; target?: string }[] };
    const links = linked.ops.filter((op) => op.kind === "link" && op.status === "create");
    assert(links.length > 2, JSON.stringify(linked));
    const [first, second] = links;
    const skill = first.path.split("/").at(-1)!;
    for (const link of links) under(resolve(readlinkSync(join(project, link.path))), join(state, "skills"));
    const copy = join(state, "skills", skill, "SKILL.md");
    const original = join(store, "skills", skill, "SKILL.md");
    assert.equal(readFileSync(join(project, first.path, "SKILL.md"), "utf8"), readFileSync(original, "utf8"));
    appendFileSync(original, "\nUpdated by a newer build.\n");
    cli(store, ["skills", "link", "--repo", project], 0);
    assert.equal(readFileSync(copy, "utf8"), readFileSync(original, "utf8"), "the copy did not follow the build");

    // A link made into the build's own folder is moved to the copy.
    rmSync(join(project, second.path));
    symlinkSync(join(store, "skills", second.path.split("/").at(-1)!), join(project, second.path), "dir");
    const moved = JSON.parse(cli(store, ["skills", "link", "--repo", project, "--apply", "--json"], 0).stdout) as { ops: { path: string; status: string }[] };
    assert.equal(moved.ops.find((op) => op.path === second.path)?.status, "upgrade", JSON.stringify(moved));
    under(resolve(readlinkSync(join(project, second.path))), join(state, "skills"));

    // The installed build never links into itself.
    assert(cli(store, ["skills", "link", "--repo", store, "--apply", "--json"], 1).stdout.includes("link skills into your own projects"));
    assert(!existsSync(join(store, ".claude")) && !existsSync(join(store, ".agent-configs", "managed.local.json")));

    // Reports: the state folder for an installed build, local/reports in a checkout. The probes are
    // stubbed, so this checks only where the report goes.
    const stubs = { "scripts/readiness.rb": "puts \"{}\"\n", "bin/agentctl": "#!/bin/sh\necho '{}'\n", "integrations/operator-contract.yaml": "version: 1\n" };
    const npm = write(join(dir, "npm-package"), stubs);
    for (const name of ["export-report.rb", "process_helpers.rb", "store_paths.rb"]) cpSync(join(ROOT, "scripts", name), join(npm, "scripts", name));
    chmodSync(join(npm, "bin", "agentctl"), 0o755);
    write(store, stubs);
    chmodSync(join(store, "bin", "agentctl"), 0o755);
    const report = (root: string, extra: Record<string, string> = {}, ...args: string[]) => spawnSync("ruby", [join(root, "scripts", "export-report.rb"), "--json", ...args], { cwd: root, env: { ...env(extra), PATH: process.env.PATH! }, encoding: "utf8", timeout: 240_000 });
    const output = (root: string, extra: Record<string, string> = {}) => {
      const result = report(root, extra);
      return (JSON.parse(result.stdout || "{}") as { output?: string }).output ?? result.stderr;
    };
    under(output(npm), join(state, "reports"));
    for (const inside of [join(npm, "local", "reports", "x"), "reports-here", dir]) {
      const refused = report(npm, {}, "--force", "--output", inside);
      assert(refused.status !== 0 && refused.stderr.includes("refusing to write"), `${inside}: ${refused.stderr}${refused.stdout}`);
    }
    assert(existsSync(join(npm, "scripts", "export-report.rb")), "--force deleted a folder that holds the install");
    // Each report has its own second: a new one refuses an existing folder.
    rmSync(join(state, "reports"), { recursive: true, force: true });
    under(output(store), join(state, "reports"));
    mkdirSync(join(npm, ".git"));
    rmSync(join(state, "reports"), { recursive: true, force: true });
    under(output(npm, { CI_AGENT_SYNC_DESKTOP: "1" }), join(state, "reports"));
    under(output(npm), join(npm, "local", "reports"));

    // The whole install is the app around the engine, the macOS bundle, or else the folder itself.
    const app = join(dir, "CI Agent Sync.app");
    const engine = join(app, "Contents", "Resources", "engine");
    const appStore = join(engine, "lib", "agent-sync");
    const bundle = join(dir, "bundle");
    const bundled = write(join(bundle, "lib", "agent-sync"), { "dist/cli.js": "" });
    write(bundle, { "runtime/bin/node": "" });
    write(engine, { "runtime/bin/node": "" });
    packagedStore(appStore);
    assert.equal(installFolder(appStore), app);
    assert.equal(installFolder(bundled), bundle);
    assert.equal(installFolder(store), store);
    for (const alone of ["lib/node_modules/agent-sync", "lib/agent-sync"]) {
      const folder = join(layout(`alone-${alone.split("/").length}`, `${alone}/dist/cli.js`), alone);
      assert.equal(installFolder(folder), folder);
    }

    // Nothing is written inside the app around the engine, nor over a folder that holds it.
    const desktop = { CI_AGENT_SYNC_DESKTOP: "1" };
    for (const [inside, why] of [[join(engine, "rendered-here"), "is inside"], [join(app, "Contents", "new"), "is inside"], [dir, "holds"]]) {
      const refused = cli(appStore, ["render", "--output", inside], 2, desktop);
      assert(refused.stderr.includes(`it ${why} the installed Agent Sync`), refused.stderr);
    }
    assert(!existsSync(join(engine, "rendered-here")) && !existsSync(join(app, "Contents", "new")));
    write(appStore, stubs);
    chmodSync(join(appStore, "bin", "agentctl"), 0o755);
    write(join(bundle, "lib", "agent-sync"), stubs);
    for (const name of ["export-report.rb", "process_helpers.rb", "store_paths.rb"]) cpSync(join(ROOT, "scripts", name), join(bundled, "scripts", name));
    chmodSync(join(bundled, "bin", "agentctl"), 0o755);
    for (const [root, install, extra] of [[appStore, app, desktop], [bundled, bundle, {}]] as const) {
      const node = join(root, "..", "..", "runtime", "bin", "node");
      for (const inside of [join(root, "..", "..", "runtime"), join(install, "new"), dir]) {
        const refused = report(root, extra, "--force", "--output", inside);
        assert(refused.status !== 0 && refused.stderr.includes("refusing to write"), `${inside}: ${refused.stderr}${refused.stdout}`);
      }
      assert(existsSync(node), "--force deleted a part of the install");
    }

    // An installed build reads the machine profile from the state folder, not its own.
    const profile = (folder: string) => `paths:\n  ci_root: ${join(dir, folder)}\n  companion_hub: ${join(dir, folder, "hub")}\n`;
    const own = join(state, "machine-profile.yaml");
    write(store, { "profiles/machines/local.yaml": profile("from-the-build") });
    write(state, { "machine-profile.yaml": profile("from-the-state-folder") });
    const workspace = (extra: Record<string, string> = {}): string => {
      cli(store, ["render", "--agent", "workspace"], 0, { CI_ROOT: "", ...extra });
      return readFileSync(join(state, "rendered", "workspace", "companion-intelligence.code-workspace"), "utf8");
    };
    const from = (folder: string, text: string) => text.includes(`${join(dir, folder)}${sep}`);
    assert(from("from-the-state-folder", workspace()) && !from("from-the-build", workspace()));
    if (commandPath("zsh")) {
      const inventory = spawnSync(join(store, "bin", "agent-store-legacy"), ["repos", "inventory"], { env: { ...env(), PATH: process.env.PATH! }, encoding: "utf8", timeout: 240_000 });
      assert(inventory.stdout.includes(join(dir, "from-the-state-folder", "hub")), `${inventory.stdout}${inventory.stderr}`);
    }
    // The desktop app over a checkout reads the checkout's profile until the state folder has one.
    mkdirSync(join(store, ".git"));
    assert(from("from-the-state-folder", workspace(desktop)));
    rmSync(own);
    assert(from("from-the-build", workspace(desktop)));
    rmSync(join(store, ".git"), { recursive: true });
    assert(!from("from-the-build", workspace()), "a packaged build read a profile from its own folder");

    // The action ledger keeps the state folder private, as the run log does.
    const ledgerState = join(dir, "ledger-state");
    const umask = process.umask(0o022);
    try {
      const planned = spawnSync("ruby", [join(store, "scripts", "action-ledger.rb"), "plan", "--action", "test", "--target", "test", "--reason", "test"], { env: { ...env({ CI_AGENT_SYNC_STATE: ledgerState }), PATH: process.env.PATH! }, encoding: "utf8", timeout: 240_000 });
      assert.equal(planned.status, 0, planned.stderr);
    } finally {
      process.umask(umask);
    }
    assert.equal(statSync(ledgerState).mode & 0o777, 0o700);

    // The VS Code drift scan needs no ripgrep, which a Mac does not have of its own.
    if (commandPath("zsh")) {
      const editor = join(dir, "editor");
      const user = join(editor, "Library", "Application Support", "Code", "User");
      write(editor, { "stubs/code": "#!/bin/sh\necho 1.0\n" });
      chmodSync(join(editor, "stubs", "code"), 0o755);
      const audit = (): string => spawnSync(join(ROOT, "bin", "agent-store-legacy"), ["vscode", "audit"], { env: { HOME: editor, PATH: `${join(editor, "stubs")}:/usr/bin:/bin` }, encoding: "utf8", timeout: 240_000 }).stdout;
      write(user, { "mcp.json": '{"servers":{"a":{"command":"npx","args":["made-up-server@latest"]}}}' });
      assert(audit().includes("warning: stale"), audit());
      write(user, { "mcp.json": '{"servers":{}}', "settings.json": '{"chat.tools.terminal.autoApprove":{}}' });
      assert(audit().includes("warning: stale"), audit());
      write(user, { "settings.json": "{}" });
      assert(audit().includes("drift scan: clean"), audit());
      // A file that cannot be read is not reported as clean. Root reads any file.
      if (process.getuid?.() !== 0) {
        chmodSync(join(user, "mcp.json"), 0);
        assert(audit().includes("drift scan: not run"), audit());
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  installedBuildChecks();
  console.log("installed-build: ok");
}
