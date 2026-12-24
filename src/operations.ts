import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, type Stats } from "node:fs";
import { join, dirname, basename, resolve, sep } from "node:path";
import {
  HOME,
  ROOT,
  copyFile,
  directoryExists,
  expandPath,
  fileExists,
  isoNow,
  platformName,
  readJson,
  readText,
  readYaml,
  relPath,
  runCommand,
  writeJson,
  writeText,
} from "./core.ts";
import { stateDir } from "./run-log.ts";

type WorkspaceRepo = { name: string; path: string; exists: boolean };

// File, path and error text is shown as it is, except for characters that would redraw the
// terminal, reorder the text or not show at all: controls, format characters, line separators, the
// other default-ignorable characters (variation selectors, Hangul fillers), and unassigned and
// private-use code points, which may draw as nothing.
export const UNSEEN = /[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;
export const printable = (text: string): string =>
  text.replace(UNSEEN, (char) => {
    const code = char.codePointAt(0)!.toString(16);
    return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, "0")}`;
  });

function commandOutput(command: string, args: string[]): string | null {
  const result = runCommand(command, args, { timeoutMs: 5_000 });
  return result.exitCode === 0 ? result.stdout.trim() : null;
}

function detectedMachine(): string {
  return platformName() === "macos" ? "macos-laptop" : platformName() === "linux" ? "linux-workstation" : "windows-workstation";
}

function extensionIds(filePath: string): string[] {
  if (!fileExists(filePath)) return [];
  return readText(filePath).split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#")).map((line) => line.split("@", 1)[0]);
}

function machineContext(machine: string): { config: any; name: string; ciRoot: string; paths: Record<string, string> } {
  const overlay = machineProfile();
  const example = join(ROOT, "profiles", "machines", `${machine}.yaml.example`);
  const config = fileExists(overlay) ? readYaml(overlay) : fileExists(example) ? readYaml(example) : {};
  const profileRoot = config?.paths?.ci_root ? expandPath(config.paths.ci_root, join(HOME, "devel", "ci")) : undefined;
  const ciRoot = process.env.CI_ROOT || profileRoot || join(HOME, "devel", "ci");
  const paths = Object.fromEntries(Object.entries(config?.paths || {}).map(([name, value]) => [name, expandPath(value, ciRoot)]));
  return { config, name: machine, ciRoot, paths };
}

function workspaceRepositories(context: ReturnType<typeof machineContext>): WorkspaceRepo[] {
  const repos = readYaml<any>(join(ROOT, "repos", "companionintelligence.yaml")).repositories || [];
  const workspace = readYaml<any>(join(ROOT, "repos", "workspace.yaml"));
  const names = [...new Set(Object.values(workspace.layers || {}).flatMap((value: any) => Array.isArray(value) ? value : []))];
  const repoByName = new Map<string, any>();
  for (const repo of repos) {
    repoByName.set(repo.name, repo);
    for (const alias of repo.aliases || []) repoByName.set(alias, repo);
  }
  const overrides: Record<string, string> = {
    "Companion-Hub": "companion_hub",
    "Companion-Memory": "companion_memory",
    "CI-Hub": "companion_hub",
    "CI-Server": "companion_memory",
    "CI-Engineering": "ci_engineering",
  };
  return names.map((name: string) => {
    const repo = repoByName.get(name);
    const override = overrides[name];
    const path = override && context.paths[override]
      ? context.paths[override]
      : repo?.local_path
        ? expandPath(repo.local_path, context.ciRoot)
        : join(context.ciRoot, name);
    return { name, path, exists: directoryExists(path) };
  });
}

/**
 * Whether ROOT is a packaged build rather than a source checkout: the npm package, and the bundle,
 * app and images made from it, ship dist/ without src/, and Homebrew keeps a versioned copy in its
 * Cellar. An update replaces such a folder, and a signed or read-only one takes no writes.
 */
export function packagedBuild(root: string = ROOT): boolean {
  if (existsSync(join(root, ".git"))) return false;
  return !existsSync(join(root, "src", "cli.ts")) || realOrResolved(root).split(sep).includes("Cellar");
}

/** A packaged build, or the desktop app. Nothing it makes goes under ROOT. */
export function installedBuild(env: NodeJS.ProcessEnv = process.env, root: string = ROOT): boolean {
  return env.CI_AGENT_SYNC_DESKTOP === "1" || packagedBuild(root);
}

/** Where a render or evidence goes without --output: local/ in a checkout, else the state folder. */
export function defaultOutput(...parts: string[]): string {
  if (!installedBuild()) return join(ROOT, "local", ...parts);
  // The state folder is private, as the run log makes it.
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  return join(stateDir(), ...parts);
}

/** Whether `path`, there yet or not, is `folder` or inside it, compared by device and inode. */
export function isWithin(path: string, folder: string): boolean {
  let at = resolve(path);
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  const target = statSync(folder);
  for (at = realOrResolved(at); ; at = dirname(at)) {
    if (sameFolder(target, at)) return true;
    if (dirname(at) === at) return false;
  }
}

/**
 * The whole install holding `root`, which an update replaces: the app around it, the folder of the
 * macOS bundle (with runtime/ beside lib/agent-sync), or else `root` itself.
 */
export function installFolder(root: string = ROOT): string {
  const real = realOrResolved(root);
  for (let folder = real; dirname(folder) !== folder; folder = dirname(folder)) {
    if (/\.app$/iu.test(folder) && real.startsWith(join(folder, "Contents") + sep)) return folder;
  }
  const bundle = dirname(dirname(real));
  return real === join(bundle, "lib", "agent-sync") && existsSync(join(bundle, "runtime")) ? bundle : real;
}

/** Why an installed build must not write at this path, or null. */
export function installedOutputReason(output: string): string | null {
  if (!installedBuild()) return null;
  const install = installFolder();
  if (isWithin(output, install)) return "it is inside the installed Agent Sync, which an update replaces; choose a folder outside it";
  // A forced write replaces its whole folder, the install with it.
  if (existsSync(output) && isWithin(install, output)) return "it holds the installed Agent Sync, which an update replaces; choose a folder outside it";
  return null;
}

/**
 * The machine profile the user writes: profiles/machines/local.yaml in a checkout. An installed
 * build reads machine-profile.yaml in the state folder, which an update keeps. The desktop app over
 * a checkout still reads the checkout's file when the state folder has none.
 */
export function machineProfile(): string {
  const own = join(ROOT, "profiles", "machines", "local.yaml");
  if (!installedBuild()) return own;
  const kept = join(stateDir(), "machine-profile.yaml");
  return packagedBuild() || existsSync(kept) || !existsSync(own) ? kept : own;
}

// Render replaces what an earlier render wrote. It marks its output folder so a
// later run can tell that folder from one the user filled. In a folder it
// recognises it replaces only the entries it writes; any other folder with files
// in it needs --force.
export const RENDER_MARKER = ".agent-sync-render.json";
// A forced render of one agent leaves this instead, in a folder that stays the user's.
const FORCED_NOTE = ".agent-sync-render-forced.json";
const RENDER_AGENTS = ["all", "vscode", "workspace", "aider-desk"];
const RENDER_ENTRIES = new Set(["manifest.json", "vscode", "workspace", "aider-desk", "clients"]);
// Files a desktop file browser leaves in any folder it shows. They do not make a
// folder the user's, and render leaves them where they are.
const DESKTOP_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

function renderedBefore(root: string, entries: string[]): boolean {
  try {
    if (entries.includes(RENDER_MARKER)) return readJson<any>(join(root, RENDER_MARKER))?.tool === "agent-sync render";
    // A folder rendered before the marker existed holds render's entries and nothing else.
    const named = entries.filter((name) => !DESKTOP_FILES.has(name));
    if (!named.includes("manifest.json") || !named.every((name) => RENDER_ENTRIES.has(name))) return false;
    const manifest = readJson<any>(join(root, "manifest.json"));
    return manifest?.schema_version === 1 && typeof manifest.generated_at === "string" && RENDER_AGENTS.includes(manifest.agent) && Array.isArray(manifest.outputs);
  } catch {
    return false;
  }
}

function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function sameFolder(a: Stats, path: string): boolean {
  try {
    const b = statSync(path);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

/**
 * Why render must not replace this existing folder even with --force, or null:
 * it is the file-system root, or it holds the home folder or this checkout.
 * Folders are compared by device and inode, not by name. One folder can have
 * several spellings (a case-insensitive volume accepts any case), and a missed
 * match here would let --force through.
 */
export function protectedOutputReason(output: string): string | null {
  if (dirname(output) === output) return "it is the file-system root";
  const target = statSync(output);
  for (const [name, path] of [["the home folder", HOME], ["this checkout", ROOT]]) {
    for (let folder = realOrResolved(path); ; folder = dirname(folder)) {
      if (sameFolder(target, folder)) return `it holds ${name}`;
      if (dirname(folder) === folder) break;
    }
  }
  return null;
}

// Returns the real path of the output folder, ready for this render's files.
function prepareOutputRoot(outputRoot: string, agent: string, force: boolean): string {
  if (!lstatSync(outputRoot, { throwIfNoEntry: false })) mkdirSync(outputRoot, { recursive: true });
  let real: string;
  try {
    real = realpathSync(outputRoot);
  } catch {
    throw new Error(`Refusing to render into ${outputRoot}: it is a symbolic link to a path that does not exist`);
  }
  if (!statSync(real).isDirectory()) throw new Error(`Refusing to render into ${outputRoot}: it is not a folder`);
  const stop = protectedOutputReason(real);
  if (stop) throw new Error(`Refusing to render into ${outputRoot}: ${stop}`);
  const entries = readdirSync(real);
  const owned = entries.every((name) => DESKTOP_FILES.has(name)) || renderedBefore(real, entries);
  if (!owned && !force) {
    const does = agent === "all" ? "first deletes everything in the folder" : `replaces manifest.json and the files render writes in ${agent}/`;
    throw new Error(`Refusing to render into ${outputRoot}: the folder has files that render did not create. Choose a new or empty folder, or run agentctl render with --force, which ${does}.`);
  }
  // In a folder render owns, it replaces only the entries it writes, so files the user added
  // stay. In a folder it does not own, --force with --agent all replaces everything, and with
  // one agent removes no more than the files it writes, as it writes them.
  const replaced = agent === "all" ? (owned ? entries.filter((name) => RENDER_ENTRIES.has(name) || name === RENDER_MARKER) : entries) : owned ? [agent, "manifest.json", RENDER_MARKER] : [];
  // rmSync removes a symbolic link itself, never what it points to.
  for (const name of replaced) rmSync(join(real, name), { recursive: true, force: true });
  // Nor is anything written through a linked agent folder.
  if (agent !== "all" && lstatSync(join(real, agent), { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(join(real, agent));
  // A forced render of one agent leaves the other files, so the folder does not become render's.
  // The note has to say so: a folder holding only render's entry names would otherwise now pass
  // for one rendered before the marker existed, and the next render would delete those files.
  if (owned || agent === "all") writeJson(join(real, RENDER_MARKER), { schema_version: 1, tool: "agent-sync render", note: "Render writes this folder. The next render replaces the files and folders it wrote here and keeps the rest." });
  else {
    rmSync(join(real, FORCED_NOTE), { force: true });
    writeJson(join(real, FORCED_NOTE), { schema_version: 1, tool: "agent-sync render --force", note: "A forced render of one agent wrote into this folder and kept its other files, so render does not treat the folder as its own." });
  }
  return real;
}

export function renderArtifacts(options: { agent?: string; machine?: string; output?: string; force?: boolean } = {}): { output: string; outputs: string[]; machine: string } {
  const requested = options.agent || "all";
  if (!RENDER_AGENTS.includes(requested)) throw new Error(`Unknown agent: ${requested}; choose ${RENDER_AGENTS.join(", ")}`);
  // A quoted or --output=~/x path arrives as typed: ~ is the home folder, not a folder of that name.
  const named = options.output?.replace(/^~(?=$|[\\/])/u, () => HOME);
  const outputRoot = resolve(named ? expandPath(named) : defaultOutput("rendered"));
  const installed = installedOutputReason(outputRoot);
  if (installed) throw new Error(`Refusing to render into ${outputRoot}: ${installed}`);
  const context = machineContext(options.machine && options.machine !== "auto" ? options.machine : detectedMachine());
  const workspace = readYaml<any>(join(ROOT, "repos", "workspace.yaml"));
  const repos = workspaceRepositories(context);
  const bundles = readYaml<any>(join(ROOT, "integrations", "capability-bundles.yaml"));
  const outputs: string[] = [];
  const outputDir = prepareOutputRoot(outputRoot, requested, options.force === true);
  const record = (path: string) => outputs.push(path.replace(`${outputDir}/`, ""));
  // Each file is replaced, not written into, so a link in its place is not followed.
  const fresh = (folder: string, name: string): string => {
    const path = join(folder, name);
    rmSync(path, { force: true });
    return path;
  };

  if (requested === "all" || requested === "vscode") {
    const target = join(outputDir, "vscode");
    copyFile(join(ROOT, "integrations", "vscode", "settings.json.example"), fresh(target, "settings.json"));
    copyFile(join(ROOT, "integrations", "vscode", "mcp.json.example"), fresh(target, "mcp.json"));
    writeText(fresh(target, "extensions.txt"), `${extensionIds(join(ROOT, "integrations", "vscode", "extensions.txt")).join("\n")}\n`);
    ["settings.json", "mcp.json", "extensions.txt"].forEach((name) => record(join(target, name)));
  }

  if (requested === "all" || requested === "workspace") {
    const target = join(outputDir, "workspace");
    const settings = {
      "files.exclude": { "**/.env*": true, "**/node_modules": true, "**/target": true, "**/.turbo": true },
      "search.exclude": { "**/node_modules": true, "**/dist": true, "**/build": true, "**/.yarn/cache": true },
    };
    const recommendations = extensionIds(join(ROOT, "integrations", "vscode", "extensions.txt"));
    const base = { folders: repos.map((repo) => ({ name: repo.name, path: repo.path })), settings, extensions: { recommendations } };
    const local = { ...base, folders: repos.filter((repo) => repo.exists).map((repo) => ({ name: repo.name, path: repo.path })) };
    writeJson(fresh(target, "companion-intelligence.code-workspace"), base);
    writeJson(fresh(target, "companion-intelligence.local.code-workspace"), local);
    writeJson(fresh(target, "repository-status.json"), repos);
    writeText(fresh(target, "README.md"), `# Generated Companion Intelligence workspace\n\nGenerated: ${isoNow()}\n\n- The full workspace includes the declared layer map.\n- The local workspace includes only existing checkouts.\n- Repository status contains presence only; it contains no credentials.\n\nEdit the manifests under \`repos/\` instead of these files.\n`);
    ["companion-intelligence.code-workspace", "companion-intelligence.local.code-workspace", "repository-status.json", "README.md"].forEach((name) => record(join(target, name)));
  }

  if (requested === "all" || requested === "aider-desk") {
    const target = join(outputDir, "aider-desk");
    const template = readJson<any>(join(ROOT, "integrations", "aider-desk", "mcp-servers.json.example"));
    const replace = (value: any): any => {
      if (Array.isArray(value)) return value.map(replace);
      if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, replace(child)]));
      return typeof value === "string" ? value.replaceAll("${CI_ROOT}", context.ciRoot).replaceAll("${HOME}", HOME).replace(/\$\{([A-Z0-9_]+)_ROOT\}/g, (_match, key) => context.paths[key === "HUB" ? "companion_hub" : String(key).toLowerCase()] || _match) : value;
    };
    writeJson(fresh(target, "mcp-servers.json"), replace(template));
    writeText(fresh(target, "README.md"), "# Generated Aider Desk configuration\n\nReview resolved machine paths before copying this file. Credentials and OAuth sessions are not included.\n");
    record(join(target, "mcp-servers.json"));
    record(join(target, "README.md"));
  }

  if (requested === "all") {
    const target = join(outputDir, "clients");
    const clients: Record<string, [string, string]> = {
      hermes: ["~/.hermes/config.yaml", "./bin/agent-store with <provider> -- hermes"],
      openclaw: ["~/.openclaw/openclaw.json", "./bin/agent-store with companion-hub -- openclaw"],
      claude: ["~/.claude", "./bin/agent-store with anthropic -- claude"],
      codex: ["~/.codex", "./bin/agent-store with openai -- codex"],
      gemini: ["~/.gemini/settings.json", "sign in with Google in the CLI"],
      copilot: ["~/.copilot", "sign in with GitHub in the CLI"],
      opencode: ["~/.config/opencode/opencode.jsonc", "./bin/agent-store with omniroute -- opencode"],
      "aider-desk": ["~/Library/Application Support/aider-desk", "configure provider in the desktop UI"],
      antigravity: ["~/.gemini/antigravity", "configure provider in the desktop UI"],
      pi: ["~/.pi", "configure provider in the desktop UI"],
    };
    for (const [name, [configPath, launch]] of Object.entries(clients)) {
      const defaultBundles: string[] = bundles?.client_defaults?.[name] ?? [];
      writeText(fresh(target, `${name}.md`), `# ${name}\n\nNative configuration: \`${configPath}\`\n\nProvider launch example: \`${launch}\`\n\nDefault reviewed MCP bundles: ${defaultBundles.length ? defaultBundles.join(", ") : "none (opt in)"}\n\nNative OAuth/session files and app databases are intentionally not generated or copied.\n`);
      record(join(target, `${name}.md`));
    }
    copyFile(join(ROOT, "integrations", "capability-bundles.yaml"), fresh(target, "capability-bundles.yaml"));
    copyFile(join(ROOT, "integrations", "harnesses.yaml"), fresh(target, "harnesses.yaml"));
    record(join(target, "capability-bundles.yaml"));
    record(join(target, "harnesses.yaml"));
  }

  writeJson(fresh(outputDir, "manifest.json"), { schema_version: 1, generated_at: isoNow(), machine: context.name, agent: requested, source_commit: commandOutput("git", ["-C", ROOT, "rev-parse", "--short", "HEAD"]), outputs });
  return { output: outputRoot, outputs, machine: context.name };
}
