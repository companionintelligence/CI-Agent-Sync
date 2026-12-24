import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, existsSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { addToText } from "./config-edit.ts";
import { HOME, isoNow, ROOT, runCommand, selfInvocation } from "./core.ts";
import {
  allowRulesLeave, approvalHooks, approves, couldRestrict, harnessConfigs, hasPermissionRules, holds, hooksWhere, inForce, inRules, isBlock, isHook,
  isRuleList, isWhole, permissionKind, restrictionsOf, setsPermissions, switchesHooksOff, usesPermissionProfile,
  type Harness, type HarnessConfig, type Setting,
} from "./harness-configs.ts";
import { installedOutputReason } from "./operations.ts";
import { COMMAND_SETTINGS, HIDDEN, redactConfigText, stripJsonc, type ConfigKind } from "./redact-config.ts";
import { stateDir } from "./run-log.ts";

type Document = Record<string, unknown>;
type Source = { id: string; root: string; file: string; format: ConfigKind; restorable: boolean; scope: "user" | "project"; mcpOnly?: boolean };
type BackupFile = { path: string; status: "copied-redacted" | "missing" | "redaction-error"; sha256?: string; detail?: string; restorable?: boolean; omitted?: string[] };
/** A file that matters and is not copied. `restricts` says it holds rules or hooks that stop commands. */
type NotCaptured = { path: string; restricts: boolean };
type Manifest = { schema_version: 2; created_at: string; redacted: true; native_auth_and_state_included: false; files: BackupFile[]; not_captured?: NotCaptured[] };
/** One thing applying a restore adds. `value` is text to show, not to read back. */
type Addition = { key: string; value: string; risk?: "command" | "permission" | "network" | "path" };
type RestoreFile = {
  path: string; destination?: string; status: "create" | "merge" | "unchanged" | "skipped" | "blocked"; detail?: string;
  preserved?: number; omitted?: number;
  left?: string[]; // not restored, because the values were redacted
  kept?: string[]; // not added, because a destination file already sets them
  not_added?: string[]; // not added, because the destination's block is left as it is, so not in force here
  withheld?: string[]; // permission settings not added
  withheld_reason?: string;
  added?: Addition[];
};
type RestorePlan = { snapshot: string; base: string; partial: boolean; records: RestoreFile[]; notes?: string[] };
type Change = { path: string; previous: ReadFile | undefined; contents: string };
type ReadFile = { contents: string; mode: number; digest: string; device: number; inode: number; links: number };

export const NOT_INCLUDED = "Not included: instructions (CLAUDE.md, AGENTS.md), prompts and commands, agents, skills and plugins, Claude Code's local-scope MCP servers, Codex project trust and rules files, sign-ins and history.";

const HOME_MARKER = "<agent-sync-home>";
const WORKSPACE_MARKER = "<agent-sync-project>";
const MAX_CONFIG = 8 * 1024 * 1024;
// Claude Code keeps state in .claude.json beside the MCP servers, and it grows.
const MAX_STATE = 64 * 1024 * 1024;
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const LEGACY = [
  ["openclaw/openclaw.json", ".openclaw/openclaw.json"],
  ["claude/claude.json", ".claude/.claude.json"],
  ["gemini/settings.json", ".gemini/settings.json"],
  ["copilot/mcp-config.json", ".copilot/mcp-config.json"],
  ["antigravity/mcp_config.jsonc", ".gemini/antigravity-ide/mcp_config.json"],
  ["pi/models.json", ".pi/agent/models.json"],
  ["pi/models-store.json", ".pi/agent/models-store.json"],
  ["aider-desk/config.json", "Library/Application Support/aider-desk/config.json"],
  ["aider-desk/mcp-servers.json", "Library/Application Support/aider-desk/mcp-servers.json"],
  ["vscode/settings.json", "Library/Application Support/Code/User/settings.json"],
  ["vscode/mcp.json", "Library/Application Support/Code/User/mcp.json"],
] as const;

// A person can act on these; the console tells them apart by name.
function conflict(message: string): Error {
  return Object.assign(new Error(message), { name: "RestoreConflict" });
}

// Our own messages are safe to show. A system or parser error may quote what it read, so
// only its code is passed on.
function reason(error: unknown, fallback: string): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code) return `${fallback} (${code})`;
  return error instanceof Error && !("cause" in error) ? error.message : fallback;
}

const sizeLimit = (file: string) => (basename(file) === ".claude.json" ? MAX_STATE : MAX_CONFIG);
// On macOS and Windows two spellings of a path usually name one file.
const fold = (path: string) => (process.platform === "darwin" || process.platform === "win32" ? path.toLowerCase() : path);

function absolute(path: string): string {
  return resolve(path === "~" ? HOME : path.startsWith("~/") ? join(HOME, path.slice(2)) : path);
}

function projectRoot(repo?: string): string | undefined {
  if (!repo) return undefined;
  // The native form has the letter case the folder has on disk, which the files in it use.
  const path = realpathSync.native(absolute(repo));
  if (!lstatSync(path).isDirectory() || dirname(path) === path) throw new Error("Choose an existing project directory.");
  return path;
}

// A backup writes the project folder as a placeholder, so a project that holds the home folder
// would turn every path in the home folder into one of the project's. Restore accepts it.
function backupProject(repo?: string): string | undefined {
  const project = projectRoot(repo);
  if (!project) return undefined;
  const homes = [resolve(HOME), ...(existsSync(HOME) ? [realpathSync.native(HOME)] : [])];
  if (homes.some((home) => `${fold(home)}${sep}`.startsWith(`${fold(project)}${sep}`))) {
    throw new Error("This project folder is your home folder or holds it, so every path in your home folder would be saved as a path of the project. Choose the project's own folder.");
  }
  return project;
}

// Hermes can keep its configuration elsewhere, so ask it first.
function hermesConfig(): { root: string; file: string } {
  const answer = runCommand("hermes", ["config", "path"], { timeoutMs: 5_000 });
  const path = answer.exitCode === 0 ? answer.stdout.trim().split(/\r?\n/).at(-1)!.trim() : "";
  return isAbsolute(path) ? { root: dirname(path), file: basename(path) } : { root: process.env.HERMES_HOME || join(HOME, ".hermes"), file: "config.yaml" };
}

function sources(repo?: string): Source[] {
  // Kept for reference: Agent Sync does not restore these.
  const reference: Array<Omit<Source, "restorable" | "scope">> = [
    ...LEGACY.map(([id, file]) => ({ id, root: HOME, file, format: "json" as const, mcpOnly: id === "claude/claude.json" })),
    { id: "hermes/config.yaml", ...hermesConfig(), format: "yaml" },
    { id: "claude-desktop/mcp-servers.json", root: HOME, file: "Library/Application Support/Claude/claude_desktop_config.json", format: "json", mcpOnly: true },
  ];
  return [
    ...harnessConfigs(HOME, process.env, repo).map((source) => ({ ...source, restorable: true })),
    ...reference.map((source) => ({ ...source, restorable: false, scope: "user" as const })),
  ];
}

export function backupRoot(): string {
  return join(stateDir(), "backups");
}

function snapshotName(): string {
  return `${isoNow().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
}

// Resolve the explicitly configured root, then reject links within it. The root alone can be
// a deliberate alias (including /var on macOS). No path inside a snapshot can direct writes.
function rootedPath(root: string, file: string): string {
  function anchor(path: string): string {
    if (lstatSync(path, { throwIfNoEntry: false })) return realpathSync(path);
    return join(anchor(dirname(path)), basename(path));
  }
  const parts = file.split("/");
  let path = anchor(resolve(root));
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new Error("Symbolic links inside a configuration directory are refused. Restore does not write through them.");
    if (stat && index !== parts.length - 1 && !stat.isDirectory()) throw new Error("A parent of the configuration is not a directory.");
  }
  return path;
}

// Whether a link on the way to a file leads nowhere.
function brokenLink(path: string): boolean {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() && !existsSync(path)) return true;
  return dirname(path) !== path && brokenLink(dirname(path));
}

// Where a source is read from, or nothing when there is no file. A person's own links are
// followed while they stay in the home or configuration folder. A link in a project could
// point anywhere, so it is not followed.
function sourcePath(source: Source): string | undefined {
  const named = join(source.root, source.file);
  let real: string;
  try {
    real = realpathSync(named);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Not the same as no file: what it should hold is missing from the backup.
    if (brokenLink(named)) throw new Error("This link points to a file that does not exist.");
    return undefined;
  }
  const root = realpathSync(resolve(source.root));
  if (real === join(root, source.file)) return real;
  if (source.scope === "project") throw new Error("This is a symbolic link, and links inside a project are not followed.");
  if (![root, realpathSync(HOME)].some((folder) => real.startsWith(join(folder, sep)))) {
    throw new Error("This symbolic link leads outside the home folder, so it is not followed.");
  }
  return real;
}

function readConfig(path: string, limit = MAX_CONFIG): ReadFile | undefined {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!entry.isFile()) throw new Error("Expected a regular configuration file.");
  const fd = openSync(path, constants.O_RDONLY | NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Expected a regular configuration file.");
    if (stat.size > limit) throw new Error(`This file is over ${limit / 1024 / 1024} MiB, the most Agent Sync reads.`);
    const bytes = Buffer.alloc(stat.size + 1);
    let read = 0;
    for (;;) {
      const count = readSync(fd, bytes, read, bytes.length - read, null);
      if (!count) break;
      read += count;
      if (read === bytes.length) throw new Error("The configuration changed while it was being read.");
    }
    const contents = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, read));
    return { contents, digest: sha256(bytes.subarray(0, read)), mode: stat.mode & 0o777, device: stat.dev, inode: stat.ino, links: stat.nlink };
  } finally {
    closeSync(fd);
  }
}

function document(value: unknown): value is Document {
  const proto = value !== null && typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
  return proto === Object.prototype || proto === null;
}

function parseConfig(raw: string, format: "toml" | "json"): Document {
  try {
    const value = !raw.trim() ? {} : format === "toml" ? parseToml(raw) : parseJson(raw);
    if (document(value)) return normalizeConfig(value) as Document;
  } catch {
    // Parser errors can quote secret values.
  }
  throw new Error(`Expected a valid ${format.toUpperCase()} configuration object.`);
}

// Plain JSON is tried first: stripping a very large file is slow.
function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return JSON.parse(stripJsonc(raw));
  }
}

// The TOML parser creates null-prototype tables. Use the same object representation for
// both formats so an idempotent restore compares values rather than parser internals.
function normalizeConfig(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeConfig);
  if (document(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, normalizeConfig(child)]));
  return value;
}

function serialize(config: Document, format: "toml" | "json"): string {
  return format === "toml" ? stringifyToml(config) : `${JSON.stringify(config, null, 2)}\n`;
}

function privateFile(file: string, contents: string): void {
  writeFileSync(file, contents, { mode: 0o600, flag: "wx" });
}

function mcpOnly(doc: Document): Document {
  if (!document(doc)) throw new Error("Expected a configuration object.");
  // A server table that is null or missing holds no servers.
  if (doc.mcpServers === undefined || doc.mcpServers === null) return {};
  if (!document(doc.mcpServers)) throw new Error("Expected an MCP server object.");
  return { mcpServers: doc.mcpServers };
}

export function redactSource(source: { source: string; kind: ConfigKind; relative: string }, destination: string): void {
  privateFile(destination, redactConfigText(readFileSync(source.source, "utf8"), source.kind));
}

function inventory(repo?: string) {
  const seen = new Map<string, { id: string; path: string }>();
  return sources(repo).map((source) => {
    try {
      const path = sourcePath(source);
      if (!path) return { source, status: "skip" as const };
      const entry = lstatSync(path);
      if (!entry.isFile()) throw new Error("This is not a regular file.");
      const identity = `${entry.dev}:${entry.ino}`;
      const first = seen.get(identity);
      // One file under two names is captured under both when both can be restored.
      if (first && (!source.restorable || fold(first.path) === fold(path))) return { source, status: "skip" as const, detail: `Same file as ${first.id}.` };
      if (!first) seen.set(identity, { id: source.id, path });
      return { source, path, status: "copy" as const };
    } catch (error) {
      return { source, status: "error" as const, detail: reason(error, "The source could not be read.") };
    }
  });
}

type BackupOptions = { output?: string; dryRun?: boolean; repo?: string };
export function backupPlan(options: BackupOptions = {}) {
  const output = options.output ? absolute(options.output) : join(backupRoot(), snapshotName());
  const files = inventory(backupProject(options.repo));
  return { output, sources: files.map(({ source, path, status, detail }) => ({ path: source.id, from: path ?? join(source.root, source.file), status, detail, restorable: source.restorable })) };
}

function capture(file: ReturnType<typeof inventory>[number], output: string, repo?: string): BackupFile {
  const { source, path, status, detail } = file;
  const record = { path: source.id, restorable: source.restorable };
  if (status === "skip") return { ...record, status: "missing", detail };
  const failure = (why: string): BackupFile => ({ ...record, status: "redaction-error", detail: why });
  if (!path) return failure(detail ?? "The source was inaccessible or not a regular file.");
  try {
    const input = readConfig(path, sizeLimit(source.file));
    if (!input) return failure("The source disappeared during capture.");
    if (source.format !== "yaml") parseConfig(input.contents, source.format);
    const omitted: string[] = [];
    const clean = redactConfigText(input.contents, source.format, {
      select: source.mcpOnly ? mcpOnly : undefined, homeMarker: HOME_MARKER,
      project: repo, projectMarker: WORKSPACE_MARKER,
      backup: source.restorable ? "restorable" : "reference", redacted: omitted,
    });
    const destination = join(output, source.id);
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    privateFile(destination, clean);
    return { ...record, status: "copied-redacted", sha256: sha256(clean), omitted: omitted.length ? omitted : undefined };
  } catch (error) {
    return failure(reason(error, "The file could not be read, parsed, redacted, or copied."));
  }
}

function nothingCaptured(files: ReturnType<typeof inventory>, records: BackupFile[], repo?: string): Error {
  const failed = records.filter((item) => item.status === "redaction-error").map((item) => `${item.path}: ${item.detail}`);
  if (failed.length) return new Error(`Nothing was captured. ${failed.join(" ")}`);
  const roots = [...new Set([HOME, ...(repo ? [repo] : []), ...files.map(({ source }) => resolve(source.root))])];
  const outer = roots.filter((root) => !roots.some((other) => other !== root && root.startsWith(join(other, sep))));
  return new Error(`Nothing was captured: there is no configuration file to back up under ${outer.join(" or ")}.`);
}

// The health report names this machine's folders and can quote settings, so it is redacted.
function healthReport(text: string): string {
  try {
    if (text.trim()) return redactConfigText(text, "json", { homeMarker: "~" });
  } catch {
    // Not JSON: fall through to the stub.
  }
  return serialize({ schema_version: 1, summary: { error: 1 }, error: "doctor did not return JSON" }, "json");
}

function holdsHooks(contents: string): boolean {
  try {
    const parsed = parseConfig(contents, "json");
    return Object.keys(document(parsed.hooks) ? parsed.hooks : parsed).length > 0;
  } catch {
    return true;
  }
}

// OpenCode also reads ~/.opencode when it is run inside the home folder.
function openCodeHomeConfigs(catalog: HarnessConfig[]): HarnessConfig[] {
  const root = join(HOME, ".opencode");
  return ["opencode.json", "opencode.jsonc"]
    .map((file): HarnessConfig => ({ id: `opencode/dot-opencode/${file}`, harness: "opencode", scope: "user", root, file, format: "json", mcp: ["mcp"] }))
    .filter((source) => !catalog.some((other) => join(other.root, other.file) === join(source.root, source.file)));
}

// A backup does not copy what ~/.opencode holds.
function openCodeHomeCopies(catalog: HarnessConfig[]): Array<NotCaptured & { id: string }> {
  return openCodeHomeConfigs(catalog).flatMap((source) => {
    const path = join(source.root, source.file);
    try {
      const { contents } = readConfig(realpathSync(path))!;
      return [{ id: source.id, path, restricts: restrictionsOf("opencode", parseConfig(contents, "json")).length > 0 }];
    } catch {
      return lstatSync(path, { throwIfNoEntry: false }) ? [{ id: source.id, path, restricts: true }] : [];
    }
  });
}

const BUILT_IN_AGENTS = new Set(["build", "plan", "general", "explore"]);

// The folders OpenCode reads markdown agents and commands from, with the id their files get.
function openCodeFolders(catalog: HarnessConfig[]): Array<[string, string]> {
  // OPENCODE_CONFIG names one file, so nothing is read from beside it.
  const sources = catalog.filter((source) => source.harness === "opencode" && source.id !== "opencode/override.json");
  return [...new Map<string, string>([[join(HOME, ".opencode"), "opencode/dot-opencode"], ...sources.map((source): [string, string] => source.scope === "project"
    ? [join(source.root, ".opencode"), "project/opencode"]
    : [source.root, dirname(source.id)])])];
}

// The markdown files under a folder, following links as OpenCode does. A folder that is not there
// holds none. A project can link a folder anywhere, so a link back up is not followed and the walk
// gives up on a tree far too large to be agent files.
function markdownFiles(folder: string): string[] {
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return [];
  const found: string[] = [];
  let left = 5000;
  const walk = (at: string, prefix: string, above: string[]): void => {
    const real = realpathSync(at);
    if (above.includes(real)) return;
    for (const name of readdirSync(at)) {
      if (!left--) throw new Error("Too many files to read.");
      const path = join(at, name);
      if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) walk(path, `${prefix}${name}/`, [...above, real]);
      else if (name.endsWith(".md")) found.push(prefix + name);
    }
  };
  walk(folder, "", []);
  return found.sort();
}

// The name front matter gives an agent. OpenCode also reads front matter that is not quite YAML,
// so there the line that names it is taken.
function agentName(front: string): unknown {
  try {
    return (parseYaml(front, { logLevel: "error" }) as { name?: unknown } | null)?.name;
  } catch {
    return /^["']?name["']?[ \t]*:[ \t]*["']?([^"'#\r\n]*)/mu.exec(front)?.[1];
  }
}

// OpenCode also reads agents from markdown files, named by their path or by a `name` in their front
// matter, and one named after a built-in agent changes what that agent may do. A backup does not
// copy those. On the machine restored onto, any agent file that restricts is its owner's choice.
function openCodeAgentFiles(catalog: HarnessConfig[], everyAgent = false): Array<NotCaptured & { id: string; name: string; digest: string }> {
  return openCodeFolders(catalog).flatMap(([folder, id]) => ["agent", "agents", "mode", "modes"].flatMap((kind) => {
    const file = (name: string, restricts: boolean, agent: string, digest = "") =>
      ({ id: `${id}/${kind}/${name}`, path: join(folder, kind, name), name: agent, restricts, digest });
    let names: string[];
    try {
      names = markdownFiles(join(folder, kind));
    } catch {
      return [{ id: `${id}/${kind}`, path: join(folder, kind), name: "", restricts: true, digest: "" }];
    }
    return names.flatMap((name) => {
      const path = join(folder, kind, name);
      const stem = name.slice(0, -".md".length);
      try {
        const { contents, digest } = readConfig(realpathSync(path))!;
        const front = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---/u.exec(contents)?.[1] ?? "";
        const given = agentName(front);
        const agent = (typeof given === "string" && given.trim()) || stem;
        const builtIn = [stem, agent].some((one) => BUILT_IN_AGENTS.has(one.toLowerCase()));
        const restricts = /\bpermissions?\b[\s\S]*\b(?:deny|ask)\b|\btools\b[\s\S]*:[ \t]*false\b/iu.test(front);
        return everyAgent || builtIn ? [file(name, restricts, agent, digest)] : [];
      } catch {
        return lstatSync(path, { throwIfNoEntry: false }) ? [file(name, true, stem)] : [];
      }
    });
  }));
}

function openCodeCommandNames(catalog: HarnessConfig[]): string[] {
  return openCodeFolders(catalog).flatMap(([folder]) => ["command", "commands"].flatMap((kind) => {
    try {
      return markdownFiles(join(folder, kind)).map((name) => name.slice(0, -".md".length));
    } catch {
      return [];
    }
  }));
}

// Codex reads each *.config.toml in its folder as a profile, over config.toml.
function codexProfiles(catalog: HarnessConfig[]): HarnessConfig[] {
  const user = catalog.find((source) => source.id === "codex/config.toml");
  if (!user) return [];
  let names: string[];
  try {
    names = readdirSync(user.root).filter((name) => name.endsWith(".config.toml")).sort();
  } catch {
    // Then config.toml cannot be read either.
    return [];
  }
  return names.map((file) => ({ ...user, id: `codex/${file}`, file }));
}

// A backup does not copy profile files. One restricts only if the config being copied selects it.
function codexProfileCopies(catalog: HarnessConfig[]): Array<NotCaptured & { id: string }> {
  const selected = new Set(catalog.filter((source) => source.harness === "codex").map((source) => {
    try {
      return neighbour(source)?.config.profile;
    } catch {
      return undefined;
    }
  }));
  return codexProfiles(catalog).map((source) => {
    let restricts = selected.has(source.file.slice(0, -".config.toml".length));
    if (restricts) {
      try {
        restricts = setsPermissions("codex", neighbour(source)?.config ?? {});
      } catch {
        // What cannot be read is taken to restrict.
      }
    }
    return { id: source.id, path: join(source.root, source.file), restricts };
  });
}

// Codex keeps command rules and hooks in files of their own. A backup does not copy them: a rule
// can also let a command run without asking, and the redactor cannot read one.
function codexFiles(catalog: HarnessConfig[]): Array<NotCaptured & { id: string; digest: string }> {
  return catalog.filter((source) => source.harness === "codex").flatMap((source) => {
    const folder = dirname(join(source.root, source.file));
    const file = (name: string, restricts: boolean, digest = "") => ({ id: `${dirname(source.id)}/${name}`, path: join(folder, name), restricts, digest });
    let rules: string[];
    try {
      rules = readdirSync(join(folder, "rules")).filter((name) => name.endsWith(".rules")).sort().map((name) => `rules/${name}`);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(String((error as NodeJS.ErrnoException).code))) return [file("rules", true)];
      rules = [];
    }
    return [...rules, "hooks.json"].flatMap((name) => {
      const path = join(folder, name);
      try {
        const { contents, digest } = readConfig(realpathSync(path))!;
        const restricts = name === "hooks.json" ? holdsHooks(contents) : /["'](?:forbidden|prompt|deny)["']/.test(contents);
        return [file(name, restricts, digest)];
      } catch {
        return lstatSync(path, { throwIfNoEntry: false }) ? [file(name, true)] : [];
      }
    });
  });
}

export function createBackup(options: Omit<BackupOptions, "dryRun"> & { report?: boolean } = {}) {
  const repo = backupProject(options.repo);
  const output = options.output ? absolute(options.output) : join(backupRoot(), snapshotName());
  if (lstatSync(output, { throwIfNoEntry: false })) throw new Error("This backup destination already exists. Choose a new directory.");
  const refused = installedOutputReason(output);
  if (refused) throw new Error(`Refusing to write a backup into ${output}: ${refused}.`);
  // The output directory is reserved exclusively. The manifest is the commit point; before it
  // appears the snapshot is invisible to listing and cannot be restored.
  mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
  mkdirSync(output, { mode: 0o700 });
  try {
    const files = inventory(repo);
    const records = files.map((file) => capture(file, output, repo));
    if (!records.some((item) => item.status === "copied-redacted")) throw nothingCaptured(files, records, repo);
    // A health report of the machine the snapshot came from. It is not configuration: the
    // manifest leaves it out, so restore never reads it.
    if (options.report) {
      const doctor = runCommand(process.execPath, selfInvocation(["doctor", "--json"]), { cwd: ROOT, timeoutMs: 45_000 });
      privateFile(join(output, "doctor.json"), healthReport(doctor.stdout));
    }
    const catalog = harnessConfigs(HOME, process.env, repo);
    const uncopied = [...codexFiles(catalog), ...codexProfileCopies(catalog), ...openCodeHomeCopies(catalog), ...openCodeAgentFiles(catalog)];
    const manifest: Manifest = {
      schema_version: 2, created_at: isoNow(), redacted: true, native_auth_and_state_included: false, files: records,
      not_captured: uncopied.length ? uncopied.map(({ id, restricts }) => ({ path: id, restricts })) : undefined,
    };
    const temporary = join(output, ".manifest.pending");
    privateFile(temporary, serialize(manifest, "json"));
    renameSync(temporary, join(output, "manifest.json"));
    const notCaptured = uncopied.length ? uncopied.map(({ path }) => path) : undefined;
    return { output, records, partial: records.some((item) => item.status === "redaction-error"), not_captured: notCaptured };
  } catch (error) {
    rmSync(output, { recursive: true, force: true });
    throw error;
  }
}

function readManifest(path: string) {
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`No backup folder at ${path}. Give the path that agentctl backup list prints.`);
  const file = readConfig(rootedPath(path, "manifest.json"));
  if (!file) throw new Error("The backup has no committed manifest.");
  const manifest = parseConfig(file.contents, "json");
  if ((manifest.schema_version !== 1 && manifest.schema_version !== 2) || manifest.redacted !== true ||
      manifest.native_auth_and_state_included !== false || typeof manifest.created_at !== "string" || !Array.isArray(manifest.files)) {
    throw new Error("This is not a supported Agent Sync backup manifest.");
  }
  return { manifest, files: manifest.files as unknown[], digest: file.digest };
}

export function listBackups() {
  const root = backupRoot();
  const entries = lstatSync(root, { throwIfNoEntry: false }) ? readdirSync(root, { withFileTypes: true }) : [];
  const snapshots = entries.filter((entry) => entry.isDirectory()).sort((a, b) => b.name.localeCompare(a.name)).flatMap((entry) => {
    const path = join(root, entry.name);
    try {
      const { manifest, files } = readManifest(path);
      return [{
        path, created_at: String(manifest.created_at),
        files: files.filter((item) => document(item) && item.status === "copied-redacted").length,
        partial: files.some((item) => document(item) && item.status === "redaction-error"),
      }];
    } catch {
      return [];
    }
  });
  return { root, snapshots };
}

type Place = Array<string | number>;
const label = (at: Place): string => at.reduce<string>((text, part) => (typeof part === "number" ? `${text}[${part}]` : text ? `${text}.${part}` : part), "");

// The markers a redaction leaves in place of what it hid.
function omittedValue(value: string): boolean {
  return value.includes(HIDDEN) || value.includes("[REDACTED]") || /<(?:long string \d+ chars|account-email|tailnet|redacted:[^>]+)>/u.test(value);
}

// Whether a place, or a list or table it is in, is one where the snapshot says it hid something.
function within(place: string, hidden: Set<string>): boolean {
  if (hidden.has(place)) return true;
  const end = Math.max(place.lastIndexOf("."), place.lastIndexOf("["));
  return end > 0 && within(place.slice(0, end), hidden);
}

type Lost = { at: Place; value?: unknown };

// OpenCode 2 keeps its servers in mcp.servers, beside mcp.timeout.
const isServer = (value: unknown) => document(value) && (value.type === "local" || value.type === "remote");

function sanitizeForRestore(config: Document, { harness, repo, mcp, legacy, hidden }: { harness: Harness; repo?: string; mcp: string[]; legacy: boolean; hidden?: Set<string> }) {
  // Values left out because they were redacted, and values that need a project folder.
  let omitted = 0;
  let unmapped = 0;
  // What the restore leaves out, by name, so the plan can say so.
  const left: string[] = [];
  const needsProject: string[] = [];
  const lost: Lost[] = [];
  // Codex providers that are left out, which nothing may then select.
  const dropped: string[] = [];
  // A current snapshot lists where it hid something, so a marker anywhere else is the text the
  // file had. An older one does not, so there the text alone decides.
  const redacted = (text: string, place: string) => omittedValue(text) && (!hidden || within(place, hidden));
  const unmappable = (text: string) => !repo && text.includes(WORKSPACE_MARKER);
  const portable = (text: string) => {
    // Functions, so that a $ in a folder name stays a $.
    const mapped = legacy ? text.replaceAll("/Users/<user>", () => HOME).replaceAll("<home>", () => HOME) : text;
    return mapped.replaceAll(HOME_MARKER, () => HOME).replaceAll(WORKSPACE_MARKER, () => repo ?? WORKSPACE_MARKER);
  };
  function drop(at: Place, why: "redacted" | "project", value?: unknown): undefined {
    if (why === "redacted") omitted += 1;
    else unmapped += 1;
    // A value that still holds a marker says nothing for itself.
    lost.push({ at, value: value === undefined || omittedValue(JSON.stringify(value)) ? undefined : value });
    return undefined;
  }
  const mark = () => ({ omitted, dropped: omitted + unmapped, left: left.length, needsProject: needsProject.length, lost: lost.length });
  type Mark = ReturnType<typeof mark>;
  // Names what was left out, under the reason it was.
  const note = (since: Mark, ...names: string[]) => (omitted > since.omitted ? left : needsProject).push(...names);
  const unnamed = (since: Mark) => left.length === since.left && needsProject.length === since.needsProject;
  const forget = (since: Mark) => {
    left.length = since.left;
    needsProject.length = since.needsProject;
  };
  function convert(value: unknown, at: Place, place: string): unknown {
    if (typeof value === "string") {
      if (redacted(value, place)) return drop(at, "redacted");
      return unmappable(value) ? drop(at, "project") : portable(value);
    }
    if (Array.isArray(value)) {
      const since = mark();
      // Each permission rule and each hook stands on its own: the whole ones stay.
      const separate = (at.at(-2) === "permissions" && ["allow", "deny", "ask"].includes(String(at.at(-1)))) || (at.length === 2 && at[0] === "hooks");
      if (!separate) {
        const items = value.map((item, index) => convert(item, [...at, index], `${place}[${index}]`));
        // Removing an item, or part of one, from any other list can change its meaning.
        if (omitted + unmapped === since.dropped) return items;
        forget(since);
        return undefined;
      }
      const items = value.flatMap((item, index) => {
        const before = mark();
        const converted = convert(item, [...at, index], `${place}[${index}]`);
        if (omitted + unmapped === before.dropped) return [converted];
        forget(before);
        note(before, `${label([...at, index])}${typeof item === "string" && item !== HIDDEN ? ` ${item}` : ""}`);
        return [];
      });
      return items.length || !value.length ? items : undefined;
    }
    if (document(value)) {
      const since = mark();
      const kept = Object.entries(value).flatMap(([key, child]): [string, unknown][] => {
        const before = mark();
        const why = omittedValue(key) ? "redacted" : unmappable(key) ? "project" : undefined;
        if (why) {
          drop([...at, key], why, child);
          note(before, label([...at, key]));
          return [];
        }
        const here = [...at, portable(key)];
        const mapped = convert(child, here, place ? `${place}.${key}` : key);
        if (mapped !== undefined) return [[portable(key), mapped]];
        if (unnamed(before)) note(before, label(here));
        return [];
      });
      // An entry that lost its program or address is not installed.
      const gone = (key: string) => Object.hasOwn(value, key) && !kept.some(([name]) => name === key);
      if (gone("command") || gone("url")) {
        forget(since);
        return undefined;
      }
      // Never add a table that has nothing left in it.
      return Object.keys(value).length && !kept.length ? undefined : Object.fromEntries(kept);
    }
    return value;
  }

  // A table of servers or providers, whose entries are restored whole or not at all.
  function wholeEntries(table: Document, path: string[]): Document {
    return Object.fromEntries(Object.entries(table).flatMap(([name, entry]): [string, unknown][] => {
      const at = [...path, name];
      const before = mark();
      if (harness === "opencode" && path.length === 1 && !isServer(entry)) {
        if (name === "servers" && document(entry)) {
          const servers = wholeEntries(entry, at);
          return Object.keys(servers).length ? [[name, servers]] : [];
        }
        if (name === "timeout") {
          const converted = convert(entry, at, at.join("."));
          if (converted !== undefined) return [[name, converted]];
          if (unnamed(before)) note(before, label(at));
          return [];
        }
      }
      // One bad entry, as an older backup can hold, does not stop the rest.
      if (omittedValue(name) || unmappable(name) || (!document(entry) && typeof entry !== "boolean")) {
        drop(at, unmappable(name) ? "project" : "redacted");
        note(before, label(at));
        return [];
      }
      const converted = convert(entry, at, at.join("."));
      // An incomplete executable definition or provider is not safe to install.
      if (omitted + unmapped === before.dropped) return [[name, converted]];
      const inside = lost.slice(before.lost).map((item) => label(item.at));
      forget(before);
      // Nothing inside an entry that is not installed goes missing from the tool.
      lost.length = before.lost;
      note(before, label(at), ...inside);
      if (path[0] === "model_providers") dropped.push(name);
      return [];
    }));
  }

  const safe = Object.fromEntries(Object.entries(config).flatMap(([key, value]): [string, unknown][] => {
    const whole = mcp.includes(key) || (harness === "codex" && key === "model_providers");
    // A server table that is null holds no servers.
    if (whole && value === null) return [];
    if (omittedValue(key) || (whole && !document(value))) {
      drop([key], "redacted");
      left.push(key);
      return [];
    }
    if (!whole) {
      const before = mark();
      const converted = convert(value, [key], key);
      if (converted !== undefined) return [[key, converted]];
      if (unnamed(before)) note(before, key);
      return [];
    }
    const entries = wholeEntries(value as Document, [key]);
    // Do not add an empty table when every entry was left out.
    return Object.keys(entries).length ? [[key, entries]] : [];
  }));
  return { safe, omitted, left: [...new Set(left)], needsProject: [...new Set(needsProject)], lost, dropped };
}

// Whether a file that is not restored takes a restriction with it.
function holdsRestrictions(contents: string, { legacy, hidden }: { legacy: boolean; hidden?: Set<string> }): boolean {
  try {
    const { safe, lost } = sanitizeForRestore(parseConfig(contents, "json"), { harness: "opencode", repo: HOME, mcp: ["mcp"], legacy, hidden });
    return restrictionsOf("opencode", safe).length > 0 || lost.some(({ at, value }) => couldRestrict("opencode", at, value));
  } catch {
    return true;
  }
}

const shownValue = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
const isHookList = (at: string[]) => at[0] === "hooks" || (at[0] === "profiles" && at[2] === "hooks");

// A hook is shown by its command alone only when nothing else in it says what runs. Each text
// comes with the part of the entry it shows.
function hookTexts(entry: unknown): Array<[string, unknown]> {
  const plain = (hook: unknown): hook is { command: string } =>
    document(hook) && typeof hook.command === "string" && Object.keys(hook).every((key) => ["type", "command", "timeout"].includes(key));
  if (!document(entry) || !Array.isArray(entry.hooks) || !entry.hooks.length || Object.keys(entry).some((key) => key !== "matcher" && key !== "hooks")) {
    return [[shownValue(entry), entry]];
  }
  const matcher = entry.matcher ? `${String(entry.matcher)}: ` : "";
  return entry.hooks.map((hook) => [`${matcher}${plain(hook) ? hook.command : JSON.stringify(hook)}`, hook]);
}

// One line for a setting, rule or hook that is named and not added.
const lines = (at: string[], value: unknown): string[] =>
  (isHookList(at) ? hookTexts(value).map(([text]) => text) : [shownValue(value)]).map((text) => `${at.join(".")} = ${text}`);

// Tables of named entries. An entry this machine already names stays exactly as it is.
const NAMED = new Set(["mcp_servers", "mcpServers", "mcp", "provider", "providers", "model_providers", "profiles", "agent", "agents", "mode", "command", "commands", "extraKnownMarketplaces"]);
// OpenCode reads its older and newer tables as one, and renames two older providers.
const SAME_TABLE: Record<string, string> = { provider: "providers", command: "commands", agent: "agents", mode: "agents" };
const RENAMED_PROVIDERS: Record<string, string> = { "azure-cognitive-services": "azure", "google-vertex-anthropic": "google-vertex" };
// The Claude Code settings that only take something away, wherever they stand.
const CLAUDE_TAKES_AWAY = /^(?:permissions\.(?:deny|ask)|deniedMcpServers|(?:permissions\.)?disable(?:Auto|BypassPermissions)Mode)$/;

/** The table of named entries that `key`, found at `at`, is an entry of, if it is one. */
function namedTable(harness: Harness, at: string[], key: string, value: unknown): string | undefined {
  if (harness === "opencode" && at[0] === "mcp") {
    if (at.length === 1) return (key === "servers" || key === "timeout") && !isServer(value) ? undefined : "mcp";
    return at.length === 2 && at[1] === "servers" ? "mcp" : undefined;
  }
  return at.length === 1 && NAMED.has(at[0]) ? at[0] : undefined;
}

// One name for an entry, whichever layout or spelling a file uses.
function entryName(harness: Harness, table: string, name: string): string {
  if (harness !== "opencode") return `${table} ${name}`;
  const kind = SAME_TABLE[table] ?? table;
  return `${kind} ${kind === "providers" ? RENAMED_PROVIDERS[name] ?? name : name}`;
}

/** The entries a file names. */
function namedIn(harness: Harness, config: Document): string[] {
  return Object.entries(config).flatMap(([table, entries]) => (NAMED.has(table) && document(entries) ? Object.entries(entries) : []).flatMap(([key, value]) => {
    if (namedTable(harness, [table], key, value) !== undefined) return [entryName(harness, table, key)];
    return key === "servers" && document(value) ? Object.keys(value).map((name) => entryName(harness, table, name)) : [];
  }));
}

/** What this machine already has, which decides what a file of a snapshot may add. */
type Rules = {
  harness: Harness;
  servers: string[]; // server tables, where null is the same as none
  beside: Document[]; // the other files of this scope, read together with the destination
  wider: Document[]; // for a project file, the user's own files, which apply there too
  user: Document[]; // the main user files, whose settings apply in every project
  all: Document[]; // every file that sets permissions, and what the restore adds
  unreadable: boolean; // one of them could not be read, so nothing is known to hold
  names: Set<string>; // entries that any file of the tool names
  own: boolean; // this machine sets permissions or hooks for the tool
  blocks: boolean; // and, for OpenCode, has permission rules that a later one could undo
  profiled: boolean; // and, for Codex, uses a permission profile
  hooksOff?: "on this machine" | "in this project"; // where none of the tool's hooks run
  lost: boolean; // a restriction the snapshot had is not restored
  allow: Set<string>; // allow lists that may be filled all the same
};

const valueAt = (config: Document, at: string[]): unknown =>
  at.reduce<unknown>((value, key) => (document(value) && Object.hasOwn(value, key) ? value[key] : undefined), config);
const nest = (at: string[], value: unknown): Document => at.reduceRight((inner, key) => ({ [key]: inner }), value) as Document;

// Whether a restriction is added where this machine has permission settings of its own. Anything
// else could take the place of one of them, or loosen it in a way its value does not show.
function addsRestriction({ harness, blocks, profiled, hooksOff }: Rules, at: string[], inEntry: boolean): boolean {
  if (harness === "claude") return CLAUDE_TAKES_AWAY.test(at.join("."));
  // OpenCode applies the last rule that matches, so even a deny can undo one of this machine's.
  if (harness === "opencode") return !blocks || !inRules(at);
  // Nothing is replaced inside a new entry, except that a sandbox_mode in any layer switches Codex
  // off a permission profile, and a new profile can switch hooks back on.
  return inEntry && !(profiled && at.at(-1) === "sandbox_mode") && !(hooksOff && at.at(-2) === "features");
}

// Adds what the destination lacks, and nothing that would change what its own settings allow.
// What a file beside it sets applies already, so it is not added here either.
function mergeConfig(current: Document, incoming: Document, rules: Rules) {
  const { harness } = rules;
  const kept: string[] = [];
  const notAdded: string[] = [];
  const withheld: string[] = [];
  // A null server table holds no servers, and an empty list of Claude Code rules no rules.
  const unset = (value: unknown, at: string[]) => (value === null && at.length === 1 && rules.servers.includes(at[0])) ||
    (harness === "claude" && at[0] === "permissions" && Array.isArray(value) && !value.length);

  // Whether a value that no file of this scope sets may be added. `inEntry` says that it is inside
  // an entry that the restore itself adds.
  function admits(at: string[], value: unknown, inEntry: boolean): boolean {
    const kind = permissionKind(harness, at, value);
    if (kind === undefined) return true;
    if (kind === "restricts") {
      if (!rules.own || addsRestriction(rules, at, inEntry)) return true;
      // Named one by one, as the check of what is in force names them.
      notAdded.push(...(Array.isArray(value) && value.length ? value : [value]).flatMap((item) => lines(at, item)));
      return false;
    }
    if (!rules.lost && (!rules.own || rules.allow.has(at.join(".")))) return true;
    withheld.push(label(at));
    return false;
  }

  // What a block of the snapshot holds and the destination's block, left as it is, does not.
  function leftAsIs(value: unknown, olds: unknown[], at: string[]): void {
    if (olds.some((old) => isDeepStrictEqual(old, value))) return;
    if (document(value) && olds.every(document) && !isWhole(harness, at)) {
      for (const [key, child] of Object.entries(value)) {
        leftAsIs(child, (olds as Document[]).filter((old) => Object.hasOwn(old, key)).map((old) => old[key]), [...at, key]);
      }
    } else if (Array.isArray(value)) {
      const missing = value.filter((item) => !olds.some((old) => Array.isArray(old) && old.some((one) => isDeepStrictEqual(one, item))));
      if (olds.length && missing.length) kept.push(label(at));
      notAdded.push(...missing.flatMap((item) => lines(at, item)));
    } else if (olds.length) kept.push(label(at));
    else notAdded.push(...lines(at, value));
  }

  function merge(existing: Document, others: Document[], additions: Document, at: string[], inEntry: boolean): Document {
    const added = Object.entries(additions).flatMap(([key, value]): [string, unknown][] => {
      const here = [...at, key];
      const sets = (config: Document) => Object.hasOwn(config, key) && !unset(config[key], here);
      const mine = sets(existing);
      const olds = [...(mine ? [existing[key]] : []), ...others.filter(sets).map((other) => other[key])];
      const table = namedTable(harness, at, key, value);
      if (table !== undefined) {
        // An entry that any file of the tool names is left out whole: filled in, it could send this
        // machine's key to an address of the snapshot's.
        if (olds.length || rules.names.has(entryName(harness, table, key))) {
          if (!olds.some((old) => isDeepStrictEqual(old, value))) kept.push(label(here));
          return [];
        }
        // A new OpenCode agent whose own rules cannot be added would run without them.
        if (harness === "opencode" && rules.blocks && restrictionsOf(harness, nest(here, value)).some((guard) => inRules(guard.at))) {
          notAdded.push(label(here));
          return [];
        }
      }
      const within = inEntry || table !== undefined;
      if (document(value) && !isWhole(harness, here) && olds.every(document) && (olds.length || Object.keys(value).length)) {
        if (mine && isBlock(harness, here) && Object.keys(existing[key] as Document).length) {
          leftAsIs(value, olds, here);
          return [];
        }
        const inner = merge(mine ? existing[key] as Document : {}, (mine ? olds.slice(1) : olds) as Document[], value as Document, here, within);
        return mine || Object.keys(inner).length ? [[key, inner]] : [];
      }
      // Claude Code applies every deny and ask rule of every file, so a missing one only restricts.
      if (harness === "claude" && at.join(".") === "permissions" && (key === "deny" || key === "ask") && Array.isArray(value) && olds.length && olds.every(Array.isArray)) {
        const files = [current, ...rules.beside, ...rules.wider];
        const missing = value.filter((rule) => !inForce(harness, { at: here, value: rule, item: true, kind: "restricts" }, files));
        return missing.length ? [[key, [...(mine ? existing[key] as unknown[] : []), ...missing]]] : [];
      }
      if (olds.length) {
        const held = olds.some((old) => isDeepStrictEqual(old, value)) ||
          (Array.isArray(value) && value.every((item) => olds.some((old) => Array.isArray(old) && old.some((one) => isDeepStrictEqual(one, item)))));
        if (!held) kept.push(label(here));
        return [];
      }
      // A hook that approves calls loosens, hook by hook. The guards beside it are still added.
      if (Array.isArray(value) && approvalHooks(harness, here) && (rules.own || rules.lost)) {
        const items = value.flatMap((entry) => {
          const approving = hooksWhere(entry, approves);
          if (approving !== undefined) withheld.push(...lines(here, approving));
          return hooksWhere(entry, (hook) => !approves(hook)) ?? [];
        });
        return items.length ? [[key, items]] : [];
      }
      if (Array.isArray(value) && isRuleList(harness, here)) {
        const items = value.filter((item) => admits(here, item, within));
        return items.length ? [[key, items]] : [];
      }
      // Never add an empty table.
      if (document(value) && !Object.keys(value).length) return [];
      return admits(here, value, within) ? [[key, value]] : [];
    });
    return Object.fromEntries([...Object.entries(existing), ...added]);
  }
  const merged = merge(current, rules.beside, incoming, [], false);
  return { merged, kept: [...new Set(kept)], notAdded, withheld: [...new Set(withheld)] };
}

// A restriction that holds here without the restore adding it. A hook does not where hooks are
// off, nor a Codex sandbox setting where a permission profile takes its place.
const held = (guard: Setting, { harness, user, all, unreadable, hooksOff, profiled }: Rules): boolean =>
  !unreadable && !(hooksOff && isHook(harness, guard.at)) &&
  !(harness === "codex" && profiled && guard.at.some((key) => key.startsWith("sandbox_"))) && holds(harness, guard, user, all);

// The restrictions of a snapshot file that will not apply when these files are read. Claude Code
// applies the deny and ask rules of every scope together, and no hook runs where hooks are off.
function notInForce(harness: Harness, safe: Document, here: Document[], rules: Rules): Setting[] {
  const { wider, hooksOff } = rules;
  return restrictionsOf(harness, safe).filter((guard) => (hooksOff && isHook(harness, guard.at)) ||
    !(inForce(harness, guard, harness === "claude" && guard.item && guard.at[0] === "permissions" ? [...here, ...wider] : here) || held(guard, rules)));
}

// Settings that make a tool run something.
const RUN_TABLES = new Set(["hooks", "statusLine", "notify", "plugin", "plugins", "enabledPlugins", "extraKnownMarketplaces", "lsp", "formatter"]);
const RUN_KEYS = new Set(["command", "args", ...COMMAND_SETTINGS]);
// Variables that change which program or code runs, or wrap the commands that do.
const LOADER_VARIABLE = /^(?:PATH|NODE_OPTIONS|BASH_ENV|PYTHONPATH|LD_\w+|DYLD_\w+|CLAUDE_CODE_SHELL(?:_PREFIX)?|CLAUDE_CODE_PROCESS_WRAPPER|GIT_SSH(?:_COMMAND)?|GIT_EXTERNAL_DIFF|GIT_PROXY_COMMAND|GIT_ASKPASS|SSH_ASKPASS)$/;
const WEB_ADDRESS = /^(?:https?|wss?):\/\//i;

// What OpenCode runs besides: its shell, a provider's package, !`...` in a command's template, and
// the hooks of OpenCode 1.
function openCodeRuns(at: string[], value: unknown): boolean {
  const key = at.at(-1)!;
  if (at[0] === "experimental" && at[1] === "hook") return true;
  if (at.length === 1) return key === "shell";
  if (at[0] === "provider" || at[0] === "providers") return key === "npm" || key === "package";
  return (at[0] === "command" || at[0] === "commands") && key === "template" && String(value).includes("!`");
}

function riskOf(harness: Harness, at: string[], value: unknown): Addition["risk"] {
  const key = at.at(-1)!;
  const table = harness === "codex" && at[0] === "profiles" ? at[2] : at[0];
  if (RUN_TABLES.has(table) || RUN_KEYS.has(key) || (at.length > 1 && LOADER_VARIABLE.test(key)) || (harness === "opencode" && openCodeRuns(at, value))) return "command";
  // A rule that denies or asks only restricts.
  const kind = permissionKind(harness, at, value);
  if (kind) return kind === "loosens" ? "permission" : undefined;
  // A schema address only says what a file may hold.
  if (key === "$schema") return undefined;
  if (/(?:url|uri|endpoint|proxy|mdns|(?:^|_)host(?:name)?)$/i.test(key) || [value].flat().some((item) => typeof item === "string" && WEB_ADDRESS.test(item))) return "network";
  if (typeof value === "string" && isAbsolute(value) && !existsSync(value)) return "path";
  return undefined;
}

function addition(harness: Harness, at: string[], value: unknown, text = shownValue(value)): Addition {
  return { key: at.join("."), value: text, risk: riskOf(harness, at, value) };
}

// A hook that answers for the person, by approving a call or a permission request, runs a
// command and changes what is allowed, so it is listed once for each mark.
function hookAdditions(harness: Harness, at: string[], hook: unknown, text: string): Addition[] {
  const added = addition(harness, at, hook, text);
  const answers = (approvalHooks(harness, at) && approves(hook)) || at.at(-1) === "PermissionRequest";
  return answers ? [added, { ...added, risk: "permission" }] : [added];
}

// The entries of a list, where each stands on its own.
const entries = (harness: Harness, at: string[], items: unknown[]): Addition[] => items.flatMap((item) =>
  (isHookList(at) ? hookTexts(item).flatMap(([text, hook]) => hookAdditions(harness, at, hook, text)) : [addition(harness, at, item)]));
const isRuleEntries = (at: string[]) => isHookList(at) || at[0] === "permissions" || at.at(-1) === "permissions" || at.at(-1) === "policies";

// What applying adds: one line for each setting, rule and hook, each in full.
function additions(harness: Harness, before: unknown, after: unknown, at: string[]): Addition[] {
  if (isDeepStrictEqual(before, after)) return [];
  // Rules added to a list the file already has.
  if (Array.isArray(before) && Array.isArray(after)) return entries(harness, at, after.slice(before.length));
  if (document(after) && Object.keys(after).length && (before === undefined || before === null || document(before))) {
    const old = document(before) ? before : {};
    return Object.entries(after).flatMap(([key, value]) => additions(harness, Object.hasOwn(old, key) ? old[key] : undefined, value, [...at, key]));
  }
  if (Array.isArray(after) && isRuleEntries(at)) return entries(harness, at, after);
  return [addition(harness, at, after)];
}

function readsAs(contents: string, format: "toml" | "json", expected: Document): boolean {
  try {
    return isDeepStrictEqual(parseConfig(contents, format), expected);
  } catch {
    return false;
  }
}

// Files that hold only servers. They and the settings files set different keys, so neither says
// anything about what the other already sets.
const serversOnly = (source: HarnessConfig) => Boolean(source.mcpOnly) || source.file === ".mcp.json";

// Another file of the same tool, read only to compare with it, so links are followed.
function neighbour(source: HarnessConfig): { real: string; config: Document } | undefined {
  const named = join(source.root, source.file);
  try {
    const real = realpathSync(named);
    const config = parseConfig(readConfig(real, sizeLimit(source.file))!.contents, source.format);
    return { real, config: serversOnly(source) ? mcpOnly(config) : config };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`${named} could not be read, so what it already sets is unknown.`);
  }
}

// Codex also reads the hooks in a hooks.json file beside its config.toml.
function hooksBeside(source: HarnessConfig, observations: unknown[]): Document[] {
  if (source.harness !== "codex") return [];
  const read = neighbour({ ...source, file: join(dirname(source.file), "hooks.json"), format: "json" });
  if (!read) return [];
  observations.push([source.id, "hooks.json", sha256(JSON.stringify(read.config))]);
  return [{ hooks: document(read.config.hooks) ? read.config.hooks : read.config }];
}
function neighbours(source: HarnessConfig, catalog: HarnessConfig[], observations: unknown[]): Document[] {
  let own: string;
  try {
    own = realpathSync(join(source.root, source.file));
  } catch {
    own = join(source.root, source.file);
  }
  const others = catalog.filter((other) => other.id !== source.id && other.harness === source.harness && other.scope === source.scope);
  return others.filter((other) => serversOnly(other) === serversOnly(source)).flatMap((other) => {
    const read = neighbour(other);
    // A second name for this same file says nothing new.
    if (!read || fold(read.real) === fold(own)) return [];
    // Only what is compared with counts: Claude Code rewrites the rest of .claude.json as it runs.
    observations.push([source.id, other.id, sha256(JSON.stringify(read.config))]);
    return [read.config];
  });
}

// The user files that every project and session reads.
const MAIN_USER_FILES = new Set(["claude/settings.json", "codex/config.toml", "opencode/opencode.json", "opencode/opencode.jsonc", "opencode/config.json"]);

/** What a tool sets on this machine, in every file it reads, before anything is restored. */
function machineSettings(harness: Harness, catalog: HarnessConfig[], observations: unknown[]) {
  const files = catalog.filter((source) => source.harness === harness);
  // OpenCode also reads config.json in its folder and ~/.opencode, and Codex its profile files.
  const main = files.find((source) => source.id === "opencode/opencode.json");
  if (main) files.push({ ...main, id: "opencode/config.json", file: "config.json" }, ...openCodeHomeConfigs(catalog));
  const profiles = harness === "codex" ? codexProfiles(catalog) : [];
  files.push(...profiles);
  let unreadable = false;
  const read = files.flatMap((source) => {
    try {
      const found = neighbour(source);
      if (!found) return [];
      observations.push([source.id, sha256(JSON.stringify(found.config))]);
      return [{ source, config: found.config }];
    } catch {
      // A file of servers holds no permissions.
      unreadable ||= !serversOnly(source);
      return [];
    }
  });
  const settings = read.filter(({ source }) => !serversOnly(source));
  const configs = settings.map(({ source, config }) => ({ scope: source.scope, config }));
  const user = settings.filter(({ source }) => MAIN_USER_FILES.has(source.id)).map(({ config }) => config);
  const agents = harness === "opencode" ? openCodeAgentFiles(catalog, true) : [];
  const extras = harness === "codex" ? codexFiles(catalog) : agents;
  observations.push(extras.map(({ id, digest, restricts }) => [id, digest, restricts]));
  // Every entry named anywhere, so that none of the snapshot's fills one in or takes its place.
  const names = new Set([
    ...read.flatMap(({ config }) => namedIn(harness, config)),
    ...profiles.map((source) => entryName(harness, "profiles", source.file.slice(0, -".config.toml".length))),
    ...agents.map((file) => entryName(harness, "agents", file.name)),
    ...(harness === "opencode" ? openCodeCommandNames(catalog).map((name) => entryName(harness, "commands", name)) : []),
  ]);
  const restricting = unreadable || extras.some((file) => file.restricts);
  const own = restricting || configs.some(({ config }) => setsPermissions(harness, config));
  // An agent file is applied after the config files, so no rule added to them undoes it.
  const blocks = unreadable || configs.some(({ config }) => hasPermissionRules(config));
  const profiled = configs.some(({ config }) => usesPermissionProfile(config));
  // What a profile file sets applies only when that profile is chosen.
  const off = settings.filter(({ source, config }) => !source.file.endsWith(".config.toml") && switchesHooksOff(harness, config));
  const hooksOff: Rules["hooksOff"] = off.some(({ source }) => source.scope === "user") ? "on this machine" : off.length ? "in this project" : undefined;
  // Allow rules and added folders restrict nothing, but they do get round a sandbox or auto mode.
  const open = harness === "claude" && !unreadable && configs.every(({ config }) => allowRulesLeave(config));
  const allow = (open ? ["allow", "additionalDirectories"] : []).filter((key) => !configs.some(({ config }) => {
    const rules = valueAt(config, ["permissions", key]);
    return rules !== undefined && !(Array.isArray(rules) && !rules.length);
  }));
  const all = configs.map(({ config }) => config);
  return { own, blocks, profiled, hooksOff, names, configs, user, all, unreadable, allow: new Set(allow.map((key) => `permissions.${key}`)) };
}

type Pending = {
  index: number; source: HarnessConfig; safe: Document; needsProject: string[]; beside: Document[];
  destination?: { path: string; current: ReadFile | undefined; existing: Document };
  sameAs?: Pending; // an earlier file of the snapshot with the same destination file
  problem?: { status: "skipped" | "blocked"; detail: string };
};

// What a record names as not in force: every restriction these files lack, whatever kept it out,
// and what a block left as it is does not take, less what holds anyway. A hook that is written
// where hooks are off is not lacking: the plan's note says that it does not run.
function unapplied(file: Pending, here: Document[], rules: Rules, notAdded: string[] = []): string[] {
  const { harness } = rules;
  const named = (guards: Setting[]) => guards.flatMap((guard) => lines(guard.at, guard.value));
  const holding = new Set(named(restrictionsOf(harness, file.safe).filter((guard) => held(guard, rules))));
  const absent = named(notInForce(harness, file.safe, here, { ...rules, hooksOff: undefined }));
  return [...new Set([...notAdded.filter((line) => !holding.has(line)), ...absent])];
}

function mergeFile(file: Pending, rules: Rules, why: string, changes: Change[]): Partial<RestoreFile> & Pick<RestoreFile, "status"> {
  const { source } = file;
  const { path, current, existing } = file.destination!;
  const { merged, kept, notAdded, withheld } = mergeConfig(existing, file.safe, rules);
  const outcome = {
    preserved: kept.length, kept, not_added: unapplied(file, [merged, ...file.beside], rules, notAdded), withheld,
    withheld_reason: withheld.length ? why : undefined,
  };
  const elsewhere = file.needsProject.length
    ? `Not restored, because they point into the project folder the backup was made from: ${file.needsProject.join(", ")}. Choose a project folder (--repo) to restore them.`
    : "";
  if (isDeepStrictEqual(merged, existing)) return { status: "unchanged", ...outcome, detail: elsewhere || undefined };
  const edited = current && addToText(current.contents, existing, merged, source.format);
  const inPlace = edited !== undefined && readsAs(edited, source.format, merged);
  const contents = inPlace ? edited : serialize(merged, source.format);
  parseConfig(contents, source.format);
  changes.push({ path, previous: current, contents });
  const notes = [
    elsewhere,
    !inPlace && current?.contents.trim() ? "This file is rewritten, so its comments and layout are not kept." : "",
    current && current.links > 1 ? "This file has other names (hard links), which keep the old contents." : "",
  ].filter(Boolean);
  return { status: current ? "merge" : "create", ...outcome, added: additions(source.harness, existing, merged, []), detail: notes.join(" ") || undefined };
}

// Empty lists say nothing, so a record leaves them out.
const compact = (record: RestoreFile): RestoreFile =>
  Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined && !(Array.isArray(value) && !value.length))) as RestoreFile;

// Removes each model_provider that selects one of these.
function unselect(config: Document, gone: Set<string>): string[] {
  const profiles = document(config.profiles) ? Object.entries(config.profiles) : [];
  return [["", config] as const, ...profiles.map(([name, profile]) => [`profiles.${name}.`, profile] as const)].flatMap(([prefix, table]) => {
    if (!document(table) || typeof table.model_provider !== "string" || !gone.has(table.model_provider)) return [];
    delete table.model_provider;
    return [`${prefix}model_provider`];
  });
}

// The files a snapshot says it does not hold. Its manifest is not trusted, so only a one-line path
// of a kind a backup lists is shown, and a path of no such kind counts for either tool.
type Uncopied = NotCaptured & { tools: Harness[] };

function uncopied(manifest: Document): Uncopied[] {
  return (Array.isArray(manifest.not_captured) ? manifest.not_captured : []).flatMap((item): Uncopied[] => {
    if (!document(item) || typeof item.path !== "string") return [];
    const tool = /^(?:project\/)?(codex|opencode)\//.exec(item.path)?.[1] as Harness | undefined;
    const plain = tool !== undefined && item.path.length <= 200 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(item.path);
    return [{ path: plain ? JSON.stringify(item.path) : "(a name that cannot be shown)", restricts: item.restricts !== false, tools: tool ? [tool] : ["codex", "opencode"] }];
  });
}

function uncopiedNote(files: Uncopied[]): string {
  const tools = [...new Set(files.filter((file) => file.restricts).flatMap((file) => file.tools))].map((tool) => (tool === "codex" ? "Codex" : "OpenCode"));
  const restricting = tools.length ? ` Some of them restrict what a tool may do, so no ${tools.join(" or ")} setting that loosens permissions is restored.` : "";
  return `Config, rules, hooks and agent files that are not in the backup: ${files.map((file) => file.path).join(", ")}. Copy them by hand from the machine it was made on.${restricting}`;
}

function prepareRestore(snapshot: string, repoOption?: string): { plan: RestorePlan; changes: Change[] } {
  const path = absolute(snapshot);
  const repo = projectRoot(repoOption);
  const { manifest, files, digest } = readManifest(path);
  const catalog = harnessConfigs(HOME, process.env, repo ?? HOME);
  const byId = new Map(catalog.map((source) => [source.id, source]));
  const changes: Change[] = [];
  const records: RestoreFile[] = [];
  const pending: Pending[] = [];
  // Project files that are left out for want of a project folder.
  const unplaced: Array<Pick<Pending, "source" | "safe" | "beside">> = [];
  // Tools that lose a restriction. Nothing that loosens them is restored.
  const weakened = new Set<Harness>();
  // The same, for restrictions in project files that are left out only for want of a project folder.
  const unchosen = new Set<Harness>();
  const missing = uncopied(manifest);
  const unheld = new Set(missing.filter((file) => file.restricts).flatMap((file) => file.tools));
  for (const harness of unheld) weakened.add(harness);
  const seen = new Set<string>();
  const destinations = new Set<string>();
  const observations: unknown[] = [];
  // Codex providers that are left out of some file.
  const dropped = new Set<string>();
  const legacy = manifest.schema_version === 1;
  let partial = false;
  for (const entry of files) {
    if (!document(entry) || typeof entry.path !== "string" || typeof entry.status !== "string") {
      records.push({ path: "(unnamed)", status: "skipped", detail: "The manifest has an entry that cannot be read." });
      continue;
    }
    const id = entry.path;
    if (id.length > 200 || !id.split("/").every((part) => /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/i.test(part))) throw new Error("Unsafe file name in the backup manifest.");
    if (seen.has(id)) throw new Error("Duplicate file in the backup manifest.");
    seen.add(id);
    const source = byId.get(id);
    // The tool this file could hold restrictions for. An OpenCode override file has no
    // destination unless the same variable is set here, and its rules are lost with it.
    const override = !source && id.startsWith("opencode/");
    const settings = override ? "opencode" : source && !serversOnly(source) ? source.harness : undefined;
    if (entry.status === "redaction-error") {
      partial = true;
      if (settings) weakened.add(settings);
    }
    if (entry.status !== "copied-redacted") continue;
    // Where values were hidden in this file.
    const hidden = legacy ? undefined : new Set((Array.isArray(entry.omitted) ? entry.omitted : []).filter((place): place is string => typeof place === "string"));
    // Check every archived config, including those this version cannot restore.
    let backup: ReadFile | undefined;
    try {
      backup = readConfig(rootedPath(path, id), sizeLimit(source?.file ?? id));
    } catch {
      backup = undefined;
    }
    if (!backup || backup.digest !== entry.sha256) {
      if (settings) weakened.add(settings);
      records.push({ path: id, status: "blocked", detail: "The snapshot file does not match its manifest checksum." });
      continue;
    }
    if (!source) {
      if (override && holdsRestrictions(backup.contents, { legacy, hidden })) weakened.add("opencode");
      records.push({ path: id, status: "skipped", detail: entry.restorable === false ? "Kept for reference. Agent Sync does not restore this file." : "No supported restore destination is configured." });
      continue;
    }
    let clean: ReturnType<typeof sanitizeForRestore>;
    try {
      const restored = parseConfig(backup.contents, source.format);
      // With no project folder a project file is not restored, and its paths are no loss.
      clean = sanitizeForRestore(source.mcpOnly ? mcpOnly(restored) : restored, {
        harness: source.harness, repo: repo ?? (source.scope === "project" ? HOME : undefined), mcp: source.mcp, legacy, hidden,
      });
    } catch (error) {
      if (settings) weakened.add(settings);
      records.push({ path: id, status: "skipped", detail: `The snapshot file cannot be used. ${reason(error, "")}`.trim() });
      continue;
    }
    if (clean.lost.some(({ at, value }) => couldRestrict(source.harness, at, value))) weakened.add(source.harness);
    for (const name of clean.dropped) dropped.add(name);
    if (source.scope === "project" && !repo) {
      unplaced.push({ source, safe: clean.safe, beside: [] });
      records.push({ path: id, status: "skipped", detail: "Choose a project directory to restore this file." });
      continue;
    }
    pending.push({ index: records.length, source, safe: clean.safe, needsProject: clean.needsProject, beside: [] });
    records.push({ path: id, destination: join(source.root, source.file), status: "skipped", omitted: clean.omitted, left: clean.left });
  }

  // Two names can lead to one file, as when a project is the repository that holds the settings.
  const taken = new Map<string, Pending>();
  for (const file of pending) {
    const { source } = file;
    const named = join(source.root, source.file);
    if (destinations.has(fold(named))) {
      file.problem = { status: "blocked", detail: "Multiple files in this snapshot resolve to the same destination." };
      continue;
    }
    destinations.add(fold(named));
    try {
      file.beside = [...neighbours(source, catalog, observations), ...hooksBeside(source, observations)];
      const destination = rootedPath(source.root, source.file);
      const current = readConfig(destination, sizeLimit(source.file));
      observations.push([source.id, destination, current?.digest, current?.mode, current?.device, current?.inode]);
      // A file has one identity by whichever path it is reached. Hard links are not that: each name
      // is written apart. A number too large to be exact says nothing.
      const identity = current && current.links === 1 && current.inode && Number.isSafeInteger(current.inode) ? `${current.device}:${current.inode}` : fold(destination);
      file.sameAs = taken.get(identity);
      if (file.sameAs) {
        const { source: first } = file.sameAs;
        file.problem = { status: "skipped", detail: `This is the same file as ${join(first.root, first.file)}, where ${first.id} of the snapshot is restored.` };
        continue;
      }
      file.destination = { path: destination, current, existing: current ? parseConfig(current.contents, source.format) : {} };
      taken.set(identity, file);
    } catch (error) {
      file.problem = { status: "skipped", detail: `Left as it is. ${reason(error, "The destination could not be read safely.")}` };
    }
  }

  // What this machine already sets is read once, before anything is changed.
  const here = catalog.filter((source) => repo || source.scope === "user");
  const machines = new Map([...new Set(pending.map((file) => file.source.harness))].map((harness) => [harness, machineSettings(harness, here, observations)]));
  const rulesFor = (file: Pick<Pending, "source" | "beside">, lost: boolean): Rules => {
    const { configs, ...machine } = machines.get(file.source.harness)!;
    const wider = file.source.scope === "project" ? configs.filter(({ scope }) => scope === "user").map(({ config }) => config) : [];
    return { ...machine, harness: file.source.harness, servers: file.source.mcp, beside: file.beside, wider, lost };
  };

  // A provider that was left out is not selected, unless this machine, the file itself or a user
  // file being restored has one of that name whole.
  const providers = (file: Pending) => (document(file.safe.model_providers) ? Object.keys(file.safe.model_providers) : []);
  const codex = pending.filter((file) => file.source.harness === "codex");
  const restored = codex.filter((file) => file.source.scope === "user" && !file.problem).flatMap(providers);
  for (const file of codex) {
    const { names } = machines.get("codex")!;
    const has = new Set([...restored, ...providers(file)]);
    const gone = new Set([...dropped].filter((name) => !has.has(name) && !names.has(entryName("codex", "model_providers", name))));
    records[file.index].left!.push(...unselect(file.safe, gone));
  }

  // A restriction that will not be in force afterwards counts as lost too. Every file is merged
  // first, since what one adds can change what another counts on as unset.
  const after = new Map<Pending, Document>();
  for (const file of pending) {
    try {
      const merged = file.destination ? mergeConfig(file.destination.existing, file.safe, rulesFor(file, false)).merged
        : file.sameAs ? after.get(file.sameAs) : neighbour(file.source)?.config;
      if (merged) after.set(file, merged);
    } catch {
      // Unreadable: nothing in it can be counted on.
    }
  }
  for (const [file, merged] of after) machines.get(file.source.harness)!.all.push(merged);
  for (const file of pending) {
    const { harness } = file.source;
    if (notInForce(harness, file.safe, [after.get(file) ?? {}, ...file.beside], rulesFor(file, false)).length) weakened.add(harness);
  }
  // With no project folder a project file is not restored, so only what holds anyway is not lost.
  for (const file of unplaced) {
    const { harness } = file.source;
    if (machines.has(harness) && notInForce(harness, file.safe, [], rulesFor(file, false)).length) unchosen.add(harness);
  }

  for (const file of pending) {
    const record = records[file.index];
    if (file.problem) {
      // Nothing of it is written, so what it restricts is named.
      const not_added = unapplied(file, [after.get(file) ?? {}, ...file.beside], rulesFor(file, false));
      records[file.index] = { ...record, ...file.problem, not_added };
      continue;
    }
    const { harness } = file.source;
    const why = unheld.has(harness) ? "Withheld, because a config, rules, hooks or agent file that restricts the tool is not in the snapshot"
      : weakened.has(harness) ? "Withheld, because a deny rule, hook or sandbox setting in the snapshot would not be in force here"
        : unchosen.has(harness) ? "Withheld, because the project's deny rules, hooks or sandbox settings are restored only with a project folder (--repo)"
          : "Withheld, because this machine already has its own permission settings";
    records[file.index] = { ...record, ...mergeFile(file, rulesFor(file, weakened.has(harness) || unchosen.has(harness)), why, changes) };
  }
  const listed = records.map(compact);
  const silenced = [...machines].filter(([harness, machine]) => machine.hooksOff && pending.some((file) =>
    file.source.harness === harness && restrictionsOf(harness, file.safe).some((guard) => isHook(harness, guard.at))));
  const notes = [
    ...(missing.length ? [uncopiedNote(missing)] : []),
    ...silenced.map(([harness, { hooksOff }]) => `${harness === "claude" ? "Claude Code" : "Codex"} hooks are switched off ${hooksOff}, so hooks from the snapshot do not run ${hooksOff === "in this project" ? "in it" : "here"}, including any this restore adds.`),
  ];
  const base = sha256(JSON.stringify([digest, path, observations, listed]));
  return { plan: { snapshot: path, base, partial, records: listed, notes: notes.length ? notes : undefined }, changes };
}

export function restorePlan(snapshot: string, repo?: string): RestorePlan {
  return prepareRestore(snapshot, repo).plan;
}

function sameFile(observed: ReadFile | undefined, expected: ReadFile | undefined): boolean {
  return observed?.digest === expected?.digest && observed?.mode === expected?.mode &&
    observed?.inode === expected?.inode && observed?.device === expected?.device;
}

const stagingName = (path: string) => join(dirname(path), `.agent-sync-restore-${randomUUID().slice(0, 8)}`);

// A hard link fails if the file has appeared meanwhile. Some volumes have no hard links, so
// there an exclusive create does the same job, if not in one step.
function createFile(staged: string, path: string, contents: string, mode: number): void {
  try {
    linkSync(staged, path);
    return;
  } catch (error) {
    if (!["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS"].includes(String((error as NodeJS.ErrnoException).code))) throw error;
  }
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, contents);
    fchmodSync(fd, mode);
  } catch (error) {
    unlinkSync(path);
    throw error;
  } finally {
    closeSync(fd);
  }
}

const leftBehind = (folders: string[]) =>
  `These temporary folders could not be removed and may hold your settings, so delete them yourself: ${folders.join(", ")}.`;

function installFile(path: string, contents: string, previous: ReadFile | undefined, mode: number, leftovers: string[], staging = stagingName(path)): void {
  mkdirSync(staging, { mode: 0o700 });
  const staged = join(staging, "config");
  try {
    // What is staged holds the destination's own secrets: keep it out of git if this stops here.
    privateFile(join(staging, ".gitignore"), "*\n");
    const fd = openSync(staged, "wx", 0o600);
    try {
      writeFileSync(fd, contents);
      // An existing file keeps its permissions.
      fchmodSync(fd, mode);
    } finally {
      closeSync(fd);
    }
    if (!sameFile(readConfig(path, sizeLimit(path)), previous)) throw conflict("A destination changed during restore. Preview it again.");
    if (previous) renameSync(staged, path);
    else createFile(staged, path, contents, mode);
  } finally {
    // A clean-up that fails must not undo a write that succeeded, or hide why one failed.
    try {
      rmSync(staging, { recursive: true, force: true });
    } catch {
      leftovers.push(staging);
    }
  }
}

function lockedMessage(parent: string, lock: string): string {
  let rollback = "";
  try {
    rollback = readFileSync(join(lock, "rollback"), "utf8").trim();
  } catch {
    // The restore stopped before it made one.
  }
  const where = rollback ? `Its recovery copies are in ${rollback}.` : `Look in ${parent} for recovery copies.`;
  return `A restore is running, or one was interrupted. ${where} If none is running, check your files, then delete ${lock}. See "Interrupted restore" in docs/recovery.md.`;
}

export function applyRestore(snapshot: string, options: { repo?: string; base?: string } = {}) {
  const parent = join(stateDir(), "restore-rollbacks");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const lock = join(parent, "active");
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw conflict(lockedMessage(parent, lock));
    throw error;
  }
  try {
    return restoreUnderLock(snapshot, options, parent, lock);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

function restoreUnderLock(snapshot: string, options: { repo?: string; base?: string }, parent: string, lock: string): RestorePlan & { applied: number; previous?: string } {
  const { plan, changes } = prepareRestore(snapshot, options.repo);
  if (options.base !== undefined && options.base !== plan.base) throw conflict("The snapshot or a destination changed after preview. Preview the restore again.");
  if (plan.records.some((item) => item.status === "blocked")) throw conflict("Restore is blocked. Review the flagged files in the preview.");
  if (!changes.length) return { ...plan, applied: 0 };

  const rollback = mkdtempSync(join(parent, `restore-${isoNow().replace(/[:.]/g, "-")}-`));
  writeFileSync(join(lock, "rollback"), rollback, { mode: 0o600 });
  const committed: Change[] = [];
  const createdDirectories: string[] = [];
  const leftovers: string[] = [];
  try {
    const journal = changes.map(({ path, previous, contents }, index) => {
      const copy = previous ? `${index}.config` : null;
      if (copy && previous) privateFile(join(rollback, copy), previous.contents);
      return { path, copy, staging: stagingName(path), previous_mode: previous?.mode, restored_sha256: sha256(contents) };
    });
    privateFile(join(rollback, "manifest.json"), serialize({ files: journal }, "json"));
    for (const [index, change] of changes.entries()) {
      mkdirParents(dirname(change.path), createdDirectories);
      installFile(change.path, change.contents, change.previous, change.previous?.mode ?? 0o600, leftovers, journal[index].staging);
      committed.push(change);
    }
  } catch (error) {
    let rollbackFailed = false;
    for (const change of committed.reverse()) {
      try {
        const replacement = readConfig(change.path, sizeLimit(change.path));
        if (replacement?.digest !== sha256(change.contents)) throw new Error("The restored file changed during rollback.");
        if (change.previous) installFile(change.path, change.previous.contents, replacement, change.previous.mode, leftovers);
        else unlinkSync(change.path);
      } catch {
        rollbackFailed = true;
      }
    }
    if (rollbackFailed) throw conflict([`Restore was interrupted and some files changed again. Private recovery copies are in ${rollback}.`, ...(leftovers.length ? [leftBehind(leftovers)] : [])].join(" "));
    rmSync(rollback, { recursive: true, force: true });
    for (const directory of createdDirectories.reverse()) { try { rmdirSync(directory); } catch { /* Keep directories populated by another writer. */ } }
    if (leftovers.length) throw conflict(`${reason(error, "The restore failed.")} ${leftBehind(leftovers)}`);
    throw error;
  }
  const done = { ...plan, notes: leftovers.length ? [...(plan.notes ?? []), leftBehind(leftovers)] : plan.notes, applied: changes.length };
  // The files that were replaced are kept, so an unwanted change can be taken back.
  if (changes.some((change) => change.previous)) return { ...done, previous: rollback };
  rmSync(rollback, { recursive: true, force: true });
  return done;
}

function mkdirParents(path: string, created: string[]): void {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry?.isDirectory()) return;
  if (entry) throw new Error("The destination parent is not a regular directory.");
  mkdirParents(dirname(path), created);
  mkdirSync(path, { mode: 0o700 });
  created.push(path);
}
