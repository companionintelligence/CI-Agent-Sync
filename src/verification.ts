// `agentctl spec`: the spec registry commands.
//
//   toolchains  probe the tools in integrations/verification/toolchains.yaml
//   validate    decode a repository's .agent-configs/specs.toml and check its paths
//   list        show the registry's entries
//   check       run each entry's check, without a shell, with bounded child processes
//   init        print the registry template, or write it with --apply when absent
//   block       render the managed AGENTS.md / CLAUDE.md section from the registry
//   schema      print, write or check integrations/verification/specs.schema.json
//
// The spec kit verbs for spec/**/*.md (stories, gen, traces, index, model, always,
// sometimes, proof, verify, review, accept) live in src/spec-kit.ts and are loaded on
// demand.
//
// Every subcommand takes --json and then prints the standard envelope
// {schema_version, summary, checks}. Nothing is written without --apply or --write, and
// nothing is written outside the repository, even through a symlink.

import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { ROOT, readText, readYaml, runCommand, runCommandAsync, safeDetail } from "./core.ts";
import { packagedBuild } from "./operations.ts";
import { acceptanceCheck } from "./spec-acceptance.ts";
import {
  DEFAULT_TIMEOUT_SECONDS,
  REGISTRY_FILE,
  SCHEMA_FILE,
  SPEC_TOOLS,
  entryGate,
  parseRegistry,
  renderRegistryJsonSchema,
  type DecodeResult,
  type SpecEntry,
  type SpecRegistry,
} from "./spec-registry.ts";
import { DEFAULT_PROBE_TIMEOUT_MS, POLICY_FILE, TOOLCHAINS_FILE, displayPath, hideHome, locateProbe, probeToolchain, readToolchains, toolchainEnvironment, type ProbeResult, type Toolchain } from "./toolchains.ts";

export const TEMPLATE_FILE = "integrations/verification/specs.toml.example";
export const BLOCK_BEGIN = "<!-- agent-sync:specs:begin -->";
export const BLOCK_END = "<!-- agent-sync:specs:end -->";
export const BLOCK_FILES = ["AGENTS.md", "CLAUDE.md"] as const;
const REPO_URL = "https://github.com/companionintelligence/CI-Agent-Sync";
const CHECK_OUTPUT_LIMIT = 8 * 1024 * 1024;

export type Status = "ok" | "warn" | "error" | "info" | "skipped" | "not-installed";
export type Check = { id: string; status: Status; detail: string; [key: string]: unknown };

/** The standard envelope: {schema_version, summary, checks}, plus any extra fields. */
export function envelope(checks: ReadonlyArray<Check>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const summary: Record<string, number> = { ok: 0, warn: 0, error: 0 };
  for (const check of checks) summary[check.status] = (summary[check.status] ?? 0) + 1;
  return { schema_version: 1, summary, checks, ...extra };
}

const ICON: Record<Status, string> = { ok: "✓", warn: "!", error: "✗", info: "·", skipped: "-", "not-installed": "-" };

export function report(checks: ReadonlyArray<Check>, options: { json: boolean; title: string; extra?: Record<string, unknown> }): number {
  const result = envelope(checks, options.extra);
  if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else {
    for (const check of checks) console.log(`${ICON[check.status]} ${check.id}: ${check.detail}`);
    const summary = result.summary as Record<string, number>;
    console.log(`${options.title}: ${Object.entries(summary).map(([status, count]) => `${count} ${status}`).join(", ")}`);
  }
  return checks.some((check) => check.status === "error") ? 1 : 0;
}

// ── arguments ───────────────────────────────────────────────────────────────────────

const BOOLEAN_FLAGS = new Set(["--json", "--apply", "--check", "--write", "--vibe", "--frozen", "--fail-uncovered", "--save-counterexample", "--open"]);
const VALUE_FLAGS = new Set(["--repo", "--only", "--tool", "--changed-from", "--timeout", "--name", "--id", "--n", "--steps", "--seed", "--samples", "--port", "--preview-url", "--unproved"]);

export type SpecArgs = { flags: Set<string>; values: Map<string, string[]>; positional: string[]; problems: string[] };

/**
 * Parse `agentctl spec` options. A boolean flag never takes the next token as its value,
 * and `--key=value` keeps everything after the first `=`.
 */
export function parseSpecArgs(args: ReadonlyArray<string>): SpecArgs {
  const parsed: SpecArgs = { flags: new Set(), values: new Map(), positional: [], problems: [] };
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith("--")) {
      parsed.positional.push(token);
      continue;
    }
    const equals = token.indexOf("=");
    const key = equals === -1 ? token : token.slice(0, equals);
    const inline = equals === -1 ? undefined : token.slice(equals + 1);
    if (BOOLEAN_FLAGS.has(key)) {
      if (inline !== undefined) parsed.problems.push(`${key} takes no value`);
      parsed.flags.add(key);
    } else if (VALUE_FLAGS.has(key)) {
      const value = inline ?? args[index + 1];
      if (inline === undefined) index += 1;
      if (value === undefined || value === "" || (inline === undefined && value.startsWith("--"))) {
        parsed.problems.push(`${key} needs a value`);
        if (inline === undefined && value !== undefined && value.startsWith("--")) index -= 1;
        continue;
      }
      parsed.values.set(key, [...(parsed.values.get(key) || []), value]);
    } else {
      parsed.problems.push(`unknown option ${key}`);
    }
  }
  return parsed;
}

/** Comma-separated and repeated values of one option, in order, without blanks. */
export function listValue(args: SpecArgs, key: string): string[] {
  return (args.values.get(key) || []).flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
}

export function lastValue(args: SpecArgs, key: string): string | undefined {
  return args.values.get(key)?.at(-1);
}

// ── paths ───────────────────────────────────────────────────────────────────────────

function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

function lexists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where `relativePath` really is, provided it stays inside the repository. A path that
 * leaves it through `..`, through a symlinked file or directory, or through a dangling
 * symlink is refused, so a write can never land outside the repository.
 */
export function resolveInsideRepo(repo: string, relativePath: string): { real: string; exists: boolean } | { error: string } {
  let root: string;
  try {
    root = realpathSync(repo);
  } catch {
    return { error: `${displayPath(repo)} does not exist` };
  }
  const target = resolve(root, relativePath);
  if (!within(root, target)) return { error: `${relativePath} is outside the repository` };
  let probe = target;
  while (!lexists(probe)) probe = dirname(probe);
  let real: string;
  try {
    real = realpathSync(probe);
  } catch {
    return { error: `${relative(root, probe) || "."} is a dangling symlink` };
  }
  if (!within(root, real)) return { error: `${relative(root, probe) || "."} resolves outside the repository` };
  const exists = probe === target;
  return { real: exists ? real : join(real, relative(probe, target)), exists };
}

function repoOption(args: SpecArgs): string {
  return resolve(lastValue(args, "--repo") || process.cwd());
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The directories whose node_modules an entry's toolchains are looked for in, most
 * specific first: the entry's workdir, then the directory of each artefacts and covers
 * path, each walking up towards the repository root, then the root itself. A path that is
 * a directory counts from itself, and a glob from the part before its first wildcard. A
 * directory that does not exist, or that a symlink takes outside the repository, is left
 * out, so the lookup never leaves the repository.
 */
export function probeDirs(repo: string, entry: Pick<SpecEntry, "workdir" | "artefacts" | "covers">): string[] {
  let root: string;
  try {
    root = realpathSync(repo);
  } catch {
    return [resolve(repo)];
  }
  const dirs: string[] = [];
  const seen = new Set([root]);
  for (const path of [...(entry.workdir === undefined ? [] : [entry.workdir]), ...(entry.artefacts ?? []), ...(entry.covers ?? [])]) {
    const segments = path.split("/").filter((segment) => segment !== "" && segment !== ".");
    const wildcard = segments.findIndex((segment) => /[*?]/u.test(segment));
    let parts = wildcard === -1 ? segments : segments.slice(0, wildcard);
    if (wildcard === -1 && !isDirectory(join(root, ...parts))) parts = parts.slice(0, -1);
    for (; parts.length > 0; parts = parts.slice(0, -1)) {
      const dir = join(root, ...parts);
      let real: string;
      try {
        real = realpathSync(dir);
      } catch {
        continue;
      }
      if (!within(root, real) || seen.has(real)) continue;
      seen.add(real);
      dirs.push(dir);
    }
  }
  return [...dirs, root];
}

// ── registry and toolchains ─────────────────────────────────────────────────────────

export type LoadedRegistry = { file: string; decoded: DecodeResult } | { file: string; missing: true };

export function loadRegistry(repo: string): LoadedRegistry {
  const file = join(repo, REGISTRY_FILE);
  if (!existsSync(file)) return { file, missing: true };
  return { file, decoded: parseRegistry(readFileSync(file, "utf8")) };
}

function registryChecks(loaded: LoadedRegistry): { checks: Check[]; registry?: SpecRegistry } {
  if ("missing" in loaded) return { checks: [{ id: "registry", status: "error", detail: `no registry at ${displayPath(loaded.file)}; run agentctl spec init` }] };
  if (!loaded.decoded.ok) {
    return { checks: loaded.decoded.issues.map((issue) => ({ id: `registry.${issue.path || "file"}`, status: "error", detail: issue.message })) };
  }
  const entries = loaded.decoded.registry.spec ?? [];
  const planned = entries.filter((entry) => entry.status === "planned").length;
  return {
    checks: [{ id: "registry", status: "ok", detail: `${REGISTRY_FILE} decodes: ${entries.length} ${entries.length === 1 ? "entry" : "entries"}, ${planned} planned` }],
    registry: loaded.decoded.registry,
  };
}

export function loadToolchains(): { toolchains: Toolchain[]; checks: Check[] } {
  try {
    const { toolchains, problems } = readToolchains(readYaml(TOOLCHAINS_FILE), SPEC_TOOLS);
    return { toolchains, checks: problems.map((problem) => ({ id: `toolchains.${problem.id}`, status: "error", detail: problem.message })) };
  } catch (error) {
    return { toolchains: [], checks: [{ id: "toolchains", status: "error", detail: `could not read ${TOOLCHAINS_FILE}: ${String(error)}` }] };
  }
}

function gitEnv(): NodeJS.ProcessEnv {
  return { GIT_OPTIONAL_LOCKS: "0" };
}

/** Files tracked by git in `repo`, or undefined when it is not a git checkout. */
function trackedFiles(repo: string): string[] | undefined {
  const result = runCommand("git", ["-C", repo, "ls-files", "-z"], { env: gitEnv(), timeoutMs: 30_000, maxBuffer: 64 * 1024 * 1024 });
  return result.exitCode === 0 ? result.stdout.split("\0").filter(Boolean) : undefined;
}

// ── globs ───────────────────────────────────────────────────────────────────────────

/** A covers pattern as a RegExp: `**` spans directories, `*` and `?` stay inside one. */
export function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*" && pattern[index + 1] === "*") {
      const slash = pattern[index + 2] === "/";
      source += slash ? "(?:.*/)?" : ".*";
      index += slash ? 2 : 1;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  }
  return new RegExp(`^${source}$`, "u");
}

/** Does `file` fall under `pattern`: a glob, an exact path, or a directory prefix? */
export function matchesPattern(file: string, pattern: string): boolean {
  if (/[*?]/u.test(pattern)) return globToRegExp(pattern).test(file);
  const path = pattern.replace(/\/+$/u, "");
  return file === path || file.startsWith(`${path}/`);
}

// Files that can change what a check runs without touching its covers or artefacts: the
// package manifest names the script, and a lockfile pins the tool.
const PACKAGE_FILES = ["package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"];

/** A repo-relative directory without `.` segments or a trailing slash; "" for the root. */
function normalDir(path: string): string {
  return path.split("/").filter((segment) => segment !== "" && segment !== ".").join("/");
}

/**
 * The entries a change touches. A change to the registry touches every entry, since it may
 * edit a check, a bound, a gate or a status. Otherwise an entry is touched when a changed
 * file matches its covers or artefacts, or, for an entry with a check, the package manifest
 * or a lockfile at the root or in its workdir.
 */
const UNCOVERED_SKIP = new Set([".agent-configs/specs.toml", "spec/lock.json"]);

/** Changed files no entry's covers or artefacts match. The registry and the lock are not behavior. */
export function uncoveredFiles(entries: ReadonlyArray<SpecEntry>, files: ReadonlyArray<string>): string[] {
  return files.filter((file) => {
    if (UNCOVERED_SKIP.has(file) || file.startsWith(".agent-configs/")) return false;
    return !entries.some((entry) => [...(entry.covers ?? []), ...(entry.artefacts ?? [])].some((pattern) => matchesPattern(file, pattern)));
  });
}

export function entriesTouchedBy(entries: ReadonlyArray<SpecEntry>, files: ReadonlyArray<string>): SpecEntry[] {
  if (files.includes(REGISTRY_FILE)) return [...entries];
  return entries.filter((entry) => {
    const dirs = entry.check === undefined ? [] : [...new Set(["", normalDir(entry.workdir ?? "")])];
    const packageFiles = dirs.flatMap((dir) => PACKAGE_FILES.map((name) => (dir === "" ? name : `${dir}/${name}`)));
    return [...(entry.covers ?? []), ...(entry.artefacts ?? []), ...packageFiles].some((pattern) => files.some((file) => matchesPattern(file, pattern)));
  });
}

/** `git diff --name-only REF...HEAD` in `repo`, without taking optional locks. */
export function changedFiles(repo: string, ref: string): { files: string[] } | { error: string } {
  if (ref.startsWith("-")) return { error: `--changed-from ${ref} is not a ref` };
  const result = runCommand("git", ["-C", repo, "diff", "--name-only", "-z", `${ref}...HEAD`, "--"], { env: gitEnv(), timeoutMs: 30_000, maxBuffer: 64 * 1024 * 1024 });
  if (result.exitCode !== 0) return { error: `git diff ${ref}...HEAD failed: ${safeDetail(result.stderr || result.stdout || result.errorCode || "no output")}` };
  return { files: result.stdout.split("\0").filter(Boolean) };
}

// ── toolchains ──────────────────────────────────────────────────────────────────────

/**
 * The toolchains outside hold that provide an entry's tool, and a warning when `requires`
 * names none of them: then the tool is not probed before the check runs.
 */
function toolProviders(entry: SpecEntry, toolchains: ReadonlyArray<Toolchain>): { providers: Toolchain[]; warning?: Check } {
  const providers = toolchains.filter((toolchain) => toolchain.ring !== "hold" && toolchain.provides.includes(entry.tool));
  if (providers.length === 0 || providers.some((toolchain) => (entry.requires ?? []).includes(toolchain.id))) return { providers };
  const names = providers.map((toolchain) => `"${toolchain.id}"`).join(" or ");
  return { providers, warning: { id: `spec.${entry.id}.requires`, status: "warn", detail: `names no toolchain that provides ${entry.tool}, so it is not probed before the check runs; add ${names}` } };
}

async function mapLimited<T, R>(items: ReadonlyArray<T>, limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await task(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

/** The toolchains scripts/setup-toolchains.sh installs from their checksummed releases. */
export const SETUP_SCRIPT_TOOLCHAINS: ReadonlyArray<string> = ["quint", "dafny", "bombadil"];

/** The setup script as a command names it: from the checkout, or where a packaged build has it. */
function setupScript(): string {
  if (!packagedBuild()) return "./scripts/setup-toolchains.sh";
  const path = join(ROOT, "scripts", "setup-toolchains.sh");
  const quoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;
  return path.startsWith(`${homedir()}/`) ? `"$HOME"/${quoted(path.slice(homedir().length + 1))}` : quoted(path);
}
const SETUP_HINT = `; to install the pinned release with its checksums checked, run ${setupScript()} install --apply${packagedBuild() ? "" : " in CI Agent Sync"}`;
/** A probe's reason names the setup script from a checkout (src/dafny.ts): say where it is. */
const setupNamed = (detail: string): string => (packagedBuild() ? detail.replace(" scripts/setup-toolchains.sh ", () => ` ${setupScript()} `) : detail);

/**
 * The toolchains scripts/setup-toolchains.sh can install here: those with a pinned release asset for this platform,
 * as its pins helper lists them. Empty when the helper fails, as on a platform the script does not support.
 */
export async function setupScriptTools(env: NodeJS.ProcessEnv = {}): Promise<Set<string>> {
  const listed = await runCommandAsync(process.execPath, [join(ROOT, "scripts", "toolchain-pins.mjs"), "assets"], { env, timeoutMs: 10_000, maxBuffer: 256 * 1024 });
  if (listed.exitCode !== 0) return new Set();
  const assets = listed.stdout.split("\n").filter((line) => line && !line.startsWith("#")).map((line) => line.split("\t"));
  return new Set(assets.filter((fields) => fields[2] !== "skip").map((fields) => fields[0]));
}

/** `setupEnv` is the environment for the setup script's pins helper, such as CI_AGENT_SYNC_PLATFORM in the tests. */
export async function toolchainsChecks(options: { repo: string; only?: ReadonlyArray<string>; timeoutMs?: number; toolchains?: ReadonlyArray<Toolchain>; setupEnv?: NodeJS.ProcessEnv }): Promise<Check[]> {
  const loaded = options.toolchains ? { toolchains: [...options.toolchains], checks: [] as Check[] } : loadToolchains();
  const checks = [...loaded.checks];
  const unknown = (options.only || []).filter((id) => !loaded.toolchains.some((toolchain) => toolchain.id === id));
  for (const id of unknown) checks.push({ id: `toolchain.${id}`, status: "error", detail: "not in toolchains.yaml" });
  const selected = loaded.toolchains.filter((toolchain) => !options.only?.length || options.only.includes(toolchain.id));
  const probes = await mapLimited(selected, 4, (toolchain) => probeToolchain(toolchain, { repo: options.repo, timeoutMs: options.timeoutMs }));
  // The setup script is named only for a missing tool it can install on this platform, and
  // only once: the reason a recorded Dafny is not used may name it already.
  const installable = probes.some((probe) => probe.status === "not-installed" && SETUP_SCRIPT_TOOLCHAINS.includes(probe.id)) ? await setupScriptTools(options.setupEnv) : new Set<string>();
  for (const [index, probe] of probes.entries()) {
    const toolchain = selected[index];
    checks.push({
      id: `toolchain.${probe.id}`,
      status: probe.status,
      detail: probe.status === "not-installed" && installable.has(probe.id) && !probe.detail.includes("setup-toolchains.sh") ? `${probe.detail}${SETUP_HINT}` : setupNamed(probe.detail),
      ring: toolchain.ring,
      ...(toolchain.version ? { pinned: toolchain.version } : {}),
      ...(toolchain.minimum ? { minimum: toolchain.minimum } : {}),
      ...(probe.version ? { version: probe.version } : {}),
      provides: toolchain.provides,
    });
  }
  return checks;
}

// ── validate and list ───────────────────────────────────────────────────────────────

export function validateChecks(repo: string, options: { toolchains?: ReadonlyArray<Toolchain> } = {}): Check[] {
  const { checks, registry } = registryChecks(loadRegistry(repo));
  if (!registry) return checks;
  const loaded = options.toolchains ? { toolchains: [...options.toolchains], checks: [] as Check[] } : loadToolchains();
  checks.push(...loaded.checks);
  const known = new Set(loaded.toolchains.map((toolchain) => toolchain.id));
  const tracked = trackedFiles(repo);
  if (tracked === undefined) checks.push({ id: "covers", status: "info", detail: "not a git checkout, so covers patterns were not matched against tracked files" });
  for (const entry of registry.spec ?? []) {
    const planned = entry.status === "planned";
    for (const id of entry.requires ?? []) {
      if (!known.has(id)) checks.push({ id: `spec.${entry.id}.requires.${id}`, status: "error", detail: `"${id}" is not a toolchain in CI-Agent-Sync's ${TOOLCHAINS_FILE}` });
    }
    // A planned entry has no check yet, so there is nothing to probe for.
    const { warning } = toolProviders(entry, loaded.toolchains);
    if (warning && !planned) checks.push(warning);
    for (const artefact of entry.artefacts ?? []) {
      const where = resolveInsideRepo(repo, artefact);
      if ("error" in where) checks.push({ id: `spec.${entry.id}.artefact.${artefact}`, status: "error", detail: where.error });
      else if (!where.exists) checks.push({ id: `spec.${entry.id}.artefact.${artefact}`, status: planned ? "info" : "error", detail: planned ? "planned, not written yet" : "missing" });
      else checks.push({ id: `spec.${entry.id}.artefact.${artefact}`, status: "ok", detail: "exists" });
    }
    if (entry.workdir !== undefined) {
      const where = resolveInsideRepo(repo, entry.workdir);
      const isDirectory = !("error" in where) && where.exists && statSync(where.real).isDirectory();
      checks.push({ id: `spec.${entry.id}.workdir`, status: isDirectory ? "ok" : planned ? "info" : "error", detail: "error" in where ? where.error : isDirectory ? "exists" : "is not a directory in the repository" });
    }
    if (tracked !== undefined) {
      for (const pattern of entry.covers ?? []) {
        const matched = tracked.some((file) => matchesPattern(file, pattern));
        if (!matched) checks.push({ id: `spec.${entry.id}.covers.${pattern}`, status: "warn", detail: "matches no tracked file" });
      }
    }
  }
  return checks;
}

function listChecks(repo: string): Check[] {
  const { checks, registry } = registryChecks(loadRegistry(repo));
  if (!registry) return checks;
  return (registry.spec ?? []).map((entry) => ({
    id: `spec.${entry.id}`,
    status: "info" as const,
    detail: `${entry.tool}, ${entry.status}, ${entryGate(entry)}${entry.check ? `: ${entry.check.join(" ")}` : ""}`,
    title: entry.title,
    kind: entry.kind,
    tool: entry.tool,
    entry_status: entry.status,
    gate: entryGate(entry),
    ...(entry.target ? { target: entry.target } : {}),
    ...(entry.check ? { check: entry.check } : {}),
  }));
}

// ── check ───────────────────────────────────────────────────────────────────────────

export type CheckOptions = {
  repo: string;
  only?: ReadonlyArray<string>;
  tools?: ReadonlyArray<string>;
  changedFrom?: string;
  /** Override the toolchains (tests use this); otherwise toolchains.yaml is read. */
  toolchains?: ReadonlyArray<Toolchain>;
  probeTimeoutMs?: number;
  /** Extra environment for the checks themselves (accept passes AGENT_SYNC_SPEC_REPORTS). */
  env?: Readonly<Record<string, string>>;
  /** Fail when a changed file matches no covers. The registry's fail_uncovered does this too. */
  failUncovered?: boolean;
  /** Run typecheck, a seeded quint run, and quint verify for quint entries that have a .qnt artefact. */
  runQuint?: boolean;
  saveCounterexample?: boolean;
};

function fails(entry: SpecEntry): "error" | "warn" {
  return entryGate(entry) === "required" && (entry.status === "checked" || entry.status === "conformance") ? "error" : "warn";
}

function seconds(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** Run the selected entries' checks. A planned or unrun entry is never reported as ok. */
export async function checkEntries(options: CheckOptions): Promise<{ checks: Check[]; selection: Record<string, unknown> }> {
  const { checks: loadedChecks, registry } = registryChecks(loadRegistry(options.repo));
  if (!registry) return { checks: loadedChecks, selection: {} };
  const loaded = options.toolchains ? { toolchains: [...options.toolchains], checks: [] as Check[] } : loadToolchains();
  const checks: Check[] = [...loaded.checks];
  const entries = registry.spec ?? [];
  const only = options.only ?? [];
  const tools = options.tools ?? [];
  for (const id of only) if (!entries.some((entry) => entry.id === id)) checks.push({ id: `selection.only.${id}`, status: "error", detail: "no registry entry has this id" });
  for (const tool of tools) if (!(SPEC_TOOLS as ReadonlyArray<string>).includes(tool)) checks.push({ id: `selection.tool.${tool}`, status: "error", detail: `not a registry tool; use one of ${SPEC_TOOLS.join(", ")}` });
  let selected = entries.filter((entry) => (only.length === 0 || only.includes(entry.id)) && (tools.length === 0 || tools.includes(entry.tool)));
  const selection: Record<string, unknown> = { only, tools };
  if (options.changedFrom !== undefined) {
    const changed = changedFiles(options.repo, options.changedFrom);
    if ("error" in changed) {
      checks.push({ id: "selection.changed-from", status: "error", detail: changed.error });
      return { checks, selection: { ...selection, changed_from: options.changedFrom } };
    }
    selected = entriesTouchedBy(selected, changed.files);
    const uncovered = uncoveredFiles(entries, changed.files);
    Object.assign(selection, { changed_from: options.changedFrom, changed_files: changed.files.length, uncovered, ...(changed.files.includes(REGISTRY_FILE) ? { registry_changed: true } : {}) });
    if (uncovered.length > 0) {
      const fail = options.failUncovered === true || registry.fail_uncovered === true;
      checks.push({
        id: "covers.uncovered",
        status: fail ? "error" : "info",
        detail: `${uncovered.length} changed file(s) match no spec covers or artefacts: ${uncovered.slice(0, 12).join(", ")}${uncovered.length > 12 ? ", …" : ""}`,
      });
    }
  }
  if (selected.length === 0) checks.push({ id: "selection", status: "info", detail: entries.length === 0 ? "the registry has no entries" : "no entry matches the selection" });
  selection.selected = selected.map((entry) => entry.id);

  if (options.runQuint) {
    const { findQuint, quintGate } = await import("./quint-gate.ts");
    const { runCommandAsync } = await import("./core.ts");
    checks.push(...await quintGate({
      repo: options.repo,
      entries: selected,
      quint: findQuint(options.repo),
      saveCounterexample: options.saveCounterexample,
      run: async (argv) => {
        const bin = findQuint(options.repo);
        const result = await runCommandAsync(bin ?? "quint", [...argv], { cwd: options.repo, timeoutMs: 120_000, maxBuffer: 4 * 1024 * 1024 });
        return { exitCode: result.exitCode ?? 1, stdout: result.stdout, stderr: result.stderr };
      },
    }));
  }

  const toolchainsById = new Map(loaded.toolchains.map((toolchain) => [toolchain.id, toolchain]));
  // An entry's toolchains are looked for from its own directories (probeDirs). Entries that
  // find a tool in the same place share one probe, so a command runs once per place.
  const probes = new Map<string, Promise<ProbeResult>>();
  const probe = (toolchain: Toolchain, dirs: ReadonlyArray<string>) => {
    const location = locateProbe(toolchain, { repo: options.repo, dirs });
    const key = [toolchain.id, location ? `${location.kind}:${location.path}` : "missing", ...(location ? [] : dirs)].join("\0");
    if (!probes.has(key)) probes.set(key, probeToolchain(toolchain, { repo: options.repo, dirs, timeoutMs: options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS }));
    return probes.get(key)!;
  };
  const reportedWarnings = new Set<string>();

  for (const entry of selected) {
    const base = { entry: entry.id, tool: entry.tool, entry_status: entry.status, gate: entryGate(entry) };
    if (entry.status === "planned" || entry.check === undefined) {
      checks.push({ id: `spec.${entry.id}`, status: "skipped", detail: "planned: no check yet", ...base });
      continue;
    }
    const unknownToolchains = (entry.requires ?? []).filter((id) => !toolchainsById.has(id));
    if (unknownToolchains.length > 0) {
      checks.push({ id: `spec.${entry.id}`, status: "error", detail: `not run: requires unknown toolchain ${unknownToolchains.join(", ")}`, ...base });
      continue;
    }
    const required = (entry.requires ?? []).map((id) => toolchainsById.get(id)!);
    const { providers, warning } = toolProviders(entry, loaded.toolchains);
    if (warning) checks.push(warning);
    const dirs = probeDirs(options.repo, entry);
    const results = await Promise.all(required.map((toolchain) => probe(toolchain, dirs)));
    for (const result of results) {
      const reported = `${result.id}\0${result.detail}`;
      if (result.usable && result.status === "warn" && !reportedWarnings.has(reported)) {
        reportedWarnings.add(reported);
        checks.push({ id: `toolchain.${result.id}`, status: "warn", detail: result.detail });
      }
    }
    const missing = results.filter((result) => !result.usable);
    if (missing.length > 0) {
      checks.push({ id: `spec.${entry.id}`, status: fails(entry), detail: `not run: missing toolchain ${missing.map((result) => `${result.id} (${result.detail})`).join("; ")}`, ...base });
      continue;
    }
    const cwd = entry.workdir === undefined ? { real: realpathSync(options.repo), exists: true } : resolveInsideRepo(options.repo, entry.workdir);
    if ("error" in cwd || !cwd.exists) {
      checks.push({ id: `spec.${entry.id}`, status: fails(entry), detail: `not run: workdir ${"error" in cwd ? cwd.error : "does not exist"}`, ...base });
      continue;
    }
    const timeoutSeconds = entry.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS;
    const [program, ...args] = entry.check;
    const result = await runCommandAsync(program, args, {
      cwd: cwd.real,
      timeoutMs: timeoutSeconds * 1000,
      maxBuffer: CHECK_OUTPUT_LIMIT,
      // The tool's own toolchains fix their environment (telemetry opt-outs) even when
      // `requires` leaves them out.
      env: { ...toolchainEnvironment([...new Set([...required, ...providers])]), ...options.env },
    });
    const run = { ...base, command: entry.check, duration_ms: result.durationMs ?? 0, exit_code: result.exitCode };
    if (result.exitCode === 0) {
      checks.push({ id: `spec.${entry.id}`, status: "ok", detail: `passed in ${seconds(result.durationMs ?? 0)}`, ...run });
      continue;
    }
    const why = result.timedOut
      ? `timed out after ${timeoutSeconds} s`
      : result.outputTruncated
        ? `stopped: output passed ${CHECK_OUTPUT_LIMIT / (1024 * 1024)} MB`
        : result.exitCode === null
          ? `could not run ${program} (${result.errorCode ?? "no exit code"})`
          : `failed with exit ${result.exitCode}`;
    const tail = hideHome(safeDetail([result.stdout, result.stderr].filter(Boolean).join("\n"), 2_000));
    checks.push({ id: `spec.${entry.id}`, status: fails(entry), detail: tail ? `${why}\n${tail}` : why, ...run });
  }
  // An acceptance (agentctl spec accept) whose files changed since is stale.
  for (const entry of selected) {
    const acceptance = acceptanceCheck(options.repo, entry);
    if (acceptance !== undefined) checks.push(acceptance);
  }
  return { checks, selection };
}

/**
 * What the run log keeps of a check (src/run-log.ts): each entry's own result, with its command,
 * and every other registry, acceptance or toolchain line that failed. A selection that names
 * nothing is the command's mistake, not the repository's, so its line is not kept.
 */
function recordedChecks(repo: string, checks: ReadonlyArray<Check>): Array<{ id: string; status: string; detail: string; command?: string }> {
  const loaded = loadRegistry(repo);
  const entries = "missing" in loaded || !loaded.decoded.ok ? [] : loaded.decoded.registry.spec ?? [];
  return checks.flatMap((check) => {
    const entry = typeof check.entry === "string" && check.id === `spec.${check.entry}` ? entries.find((item) => item.id === check.entry) : undefined;
    const failure = check.status === "error" && /^(?:registry|acceptance|toolchains)(?:\.|$)/u.test(check.id);
    if (!entry && !failure) return [];
    return [{ id: check.id, status: check.status, detail: check.detail, ...(entry?.check ? { command: entry.check.join(" ") } : {}), ...(entry ? { gate: entryGate(entry) } : {}) }];
  });
}

/**
 * A frozen (CI) check's acceptances, as an unaccepted literate change fails it: a stale
 * acceptance fails whatever the entry's gate, and so does a frontmatter spec that no
 * acceptance covers as it is. The spec's own files decide, the traces manifest included,
 * which its registry entry's artefacts leave out.
 */
async function freezeAcceptances(repo: string, checks: Check[]): Promise<void> {
  for (const check of checks) {
    if (check.id.startsWith("acceptance.") && check.status === "warn") Object.assign(check, { status: "error", detail: `frozen: ${check.detail}` });
  }
  const { specAcceptance } = await import("./spec-kit.ts");
  for (const spec of specAcceptance(repo).unaccepted) {
    const line = { id: `acceptance.${spec.id}`, status: "error" as const, detail: `frozen: spec ${spec.id} (${spec.file}) ${spec.detail}; run \`agentctl spec review --only ${spec.id}\`, then \`agentctl spec accept --only ${spec.id} --apply\`` };
    const known = checks.find((check) => check.id === line.id);
    if (known === undefined) checks.push(line);
    else if (known.status !== "error") Object.assign(known, line);
  }
}

/**
 * The step for registry entries whose check failed or did not run without failing the check,
 * as an advisory gate's does: such a result is never a pass.
 */
function advisoryNext(checks: ReadonlyArray<Check>): { action: string } | undefined {
  const unpassed = checks.filter((check) => check.status === "warn" && typeof check.entry === "string" && check.id === `spec.${check.entry}`);
  const first = unpassed[0];
  if (!first) return undefined;
  const line = String(first.detail ?? "").split("\n")[0];
  const said = line.startsWith("not run:") ? `${first.id} did not run: ${line.slice("not run:".length).trimStart()}` : `${first.id}: ${line}`;
  const more = unpassed.length > 1 ? ` ${unpassed.length - 1} more ${unpassed.length === 2 ? "entry" : "entries"} did not pass either.` : "";
  return { action: `${said}. Its gate is advisory, so the check does not fail, but the entry has not passed: fix it, then run \`agentctl spec check\` again.${more}` };
}

// ── init ────────────────────────────────────────────────────────────────────────────

const REPO_NAME = /^[A-Za-z0-9._-]+$/u;

/** The registry template with `repo` set. */
export function renderTemplate(repoName: string): string {
  return readText(TEMPLATE_FILE).replace(/^repo = ".*"$/mu, `repo = "${repoName}"`);
}

export function initRegistry(repo: string, options: { apply: boolean; name?: string }): { checks: Check[]; template?: string } {
  const name = options.name ?? basename(repo);
  if (!REPO_NAME.test(name)) return { checks: [{ id: "init", status: "error", detail: `"${name}" is not a repository name; pass --name` }] };
  const template = renderTemplate(name);
  if (!options.apply) return { checks: [{ id: "init", status: "info", detail: `template for ${name}; pass --apply to write ${REGISTRY_FILE}` }], template };
  const where = resolveInsideRepo(repo, REGISTRY_FILE);
  if ("error" in where) return { checks: [{ id: "init", status: "error", detail: where.error }] };
  if (where.exists || lexists(join(repo, REGISTRY_FILE))) return { checks: [{ id: "init", status: "error", detail: `${REGISTRY_FILE} already exists; it was not changed` }] };
  try {
    mkdirSync(dirname(where.real), { recursive: true });
    // "wx" refuses an existing path, a symlink included, so a race cannot overwrite one.
    writeFileSync(where.real, template, { flag: "wx" });
  } catch (error) {
    return { checks: [{ id: "init", status: "error", detail: `could not write ${REGISTRY_FILE}: ${error instanceof Error ? error.message : String(error)}` }] };
  }
  return { checks: [{ id: "init", status: "ok", detail: `wrote ${REGISTRY_FILE} for ${name}` }] };
}

// ── block ───────────────────────────────────────────────────────────────────────────

export function loadAgentLoop(): string[] {
  const policy = readYaml<any>(POLICY_FILE);
  const steps = Array.isArray(policy.agent_loop) ? policy.agent_loop : [];
  return steps.map((step: any) => String(step.text || "")).filter(Boolean);
}

/**
 * The managed section, markers included, rendered from the registry and the agent loop.
 * `skills` adds the pointer to CI-Agent-Sync's skills; blockChecks sets it when this
 * release carries a skills/ folder, so the block never links to one that does not exist.
 */
export function renderSpecBlock(registry: SpecRegistry, loop: ReadonlyArray<string>, options: { skills?: boolean } = {}): string {
  const entries = registry.spec ?? [];
  const active = entries.filter((entry) => entry.status !== "planned");
  const planned = entries.filter((entry) => entry.status === "planned");
  const lines = [
    BLOCK_BEGIN,
    `<!-- Managed by CI Agent Sync from ${REGISTRY_FILE}. Edit the registry, then run \`agentctl spec block --apply\`. -->`,
    "## Specifications and verification",
    "",
    `This repository keeps its formal and executable specifications in \`${REGISTRY_FILE}\`. Each entry names its tool, its artefacts, the code it covers and its \`check\` command.`,
    "",
    ...loop.map((step, index) => `${index + 1}. ${step}`),
    "",
  ];
  if (active.length > 0) {
    lines.push("| Entry | Tool | Status | Gate |", "| --- | --- | --- | --- |");
    for (const entry of active) lines.push(`| \`${entry.id}\` | ${entry.tool} | ${entry.status} | ${entryGate(entry)} |`);
  } else {
    lines.push("No entry has a check yet.");
  }
  lines.push("");
  if (planned.length > 0) {
    lines.push(`Planned: ${planned.map((entry) => `\`${entry.id}\` (${[entry.tool, entry.target].filter(Boolean).join(", ")})`).join(", ")}.`, "");
  }
  const pointer = `The registry format, the verification policy and the toolchain recipes are in CI-Agent-Sync's [integrations/verification/](${REPO_URL}/tree/main/integrations/verification).`;
  const skills = ` Its skills are in [skills/](${REPO_URL}/tree/main/skills): \`npx skills add companionintelligence/CI-Agent-Sync\`.`;
  lines.push(`${pointer}${options.skills ? skills : ""}`, BLOCK_END);
  return lines.join("\n");
}

/** Put `block` into `current`: replace the marked section, or append one. Nothing else changes. */
export function applyBlock(current: string | undefined, block: string): { text: string } | { error: string } {
  if (current === undefined || current === "") return { text: `${block}\n` };
  const newline = current.includes("\r\n") ? "\r\n" : "\n";
  const rendered = newline === "\n" ? block : block.replaceAll("\n", "\r\n");
  const begins = current.split(BLOCK_BEGIN).length - 1;
  const ends = current.split(BLOCK_END).length - 1;
  if (begins === 0 && ends === 0) {
    const separator = current.endsWith(newline) ? newline : `${newline}${newline}`;
    return { text: `${current}${separator}${rendered}${newline}` };
  }
  const start = current.indexOf(BLOCK_BEGIN);
  const end = current.indexOf(BLOCK_END);
  if (begins !== 1 || ends !== 1 || end < start) return { error: `found ${begins} begin and ${ends} end markers; fix them by hand` };
  return { text: `${current.slice(0, start)}${rendered}${current.slice(end + BLOCK_END.length)}` };
}

type BlockTarget = { names: string[]; real?: string; current?: string; error?: string };

function blockTargets(repo: string): BlockTarget[] {
  const present = BLOCK_FILES.filter((name) => lexists(join(repo, name)));
  const names = present.length > 0 ? present : ["AGENTS.md"];
  const targets: BlockTarget[] = [];
  for (const name of names) {
    const where = resolveInsideRepo(repo, name);
    if ("error" in where) {
      targets.push({ names: [name], error: where.error });
      continue;
    }
    // AGENTS.md and CLAUDE.md may be one file through a symlink; update it once.
    const same = targets.find((target) => target.real === where.real);
    if (same) {
      same.names.push(name);
      continue;
    }
    try {
      targets.push({ names: [name], real: where.real, ...(where.exists ? { current: readFileSync(where.real, "utf8") } : {}) });
    } catch (error) {
      targets.push({ names: [name], error: `could not read: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  return targets;
}

export function blockChecks(repo: string, mode: "print" | "check" | "apply"): { checks: Check[]; block?: string } {
  const { checks, registry } = registryChecks(loadRegistry(repo));
  if (!registry) return { checks };
  const block = renderSpecBlock(registry, loadAgentLoop(), { skills: existsSync(join(ROOT, "skills")) });
  const out: Check[] = [];
  for (const target of blockTargets(repo)) {
    const id = `block.${target.names.join("+")}`;
    if (target.error || target.real === undefined) {
      out.push({ id, status: "error", detail: target.error ?? "could not resolve" });
      continue;
    }
    const next = applyBlock(target.current, block);
    if ("error" in next) {
      out.push({ id, status: "error", detail: next.error });
      continue;
    }
    const changed = next.text !== target.current;
    if (mode === "check") {
      out.push({ id, status: changed ? "error" : "ok", detail: changed ? "out of date; run agentctl spec block --apply" : "up to date" });
    } else if (mode === "apply") {
      if (!changed) {
        out.push({ id, status: "ok", detail: "already up to date" });
        continue;
      }
      try {
        writeFileSync(target.real, next.text, target.current === undefined ? { flag: "wx" } : {});
        out.push({ id, status: "ok", detail: target.current === undefined ? "created" : "updated" });
      } catch (error) {
        out.push({ id, status: "error", detail: `could not write: ${error instanceof Error ? error.message : String(error)}` });
      }
    } else {
      out.push({ id, status: "info", detail: changed ? (target.current === undefined ? "would be created" : "would change") : "up to date" });
    }
  }
  return { checks: out, block };
}

// ── schema ──────────────────────────────────────────────────────────────────────────

export function schemaChecks(mode: "print" | "check" | "write", file = join(ROOT, SCHEMA_FILE)): { checks: Check[]; schema: string } {
  const schema = renderRegistryJsonSchema();
  const current = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  const same = current === schema;
  if (mode === "check") {
    return { checks: [{ id: "schema", status: same ? "ok" : "error", detail: same ? `${SCHEMA_FILE} matches src/spec-registry.ts` : `${SCHEMA_FILE} differs from the schema in src/spec-registry.ts; run agentctl spec schema --write` }], schema };
  }
  if (mode === "write") {
    if (same) return { checks: [{ id: "schema", status: "ok", detail: `${SCHEMA_FILE} is up to date` }], schema };
    writeFileSync(file, schema);
    return { checks: [{ id: "schema", status: "ok", detail: `wrote ${SCHEMA_FILE}` }], schema };
  }
  return { checks: [{ id: "schema", status: same ? "ok" : "warn", detail: same ? "matches the committed file" : "differs from the committed file" }], schema };
}

// ── command ─────────────────────────────────────────────────────────────────────────

const USAGE = `Usage:
  agentctl spec toolchains [--repo DIR] [--only IDS] [--timeout SECONDS] [--json]
  agentctl spec validate [--repo DIR] [--json]
  agentctl spec list [--repo DIR] [--json]
  agentctl spec check [--repo DIR] [--only IDS] [--tool NAMES] [--changed-from REF] [--frozen] [--fail-uncovered] [--save-counterexample] [--json]
  agentctl spec init [--repo DIR] [--name REPO] [--apply] [--json]
  agentctl spec block [--repo DIR] [--check | --apply] [--json]
  agentctl spec schema [--check | --write] [--json]

Spec kit (spec/**/*.md with Quint models; docs/spec-format.md, docs/spec-gen.md):
  agentctl spec stories [--repo DIR] [--only IDS] [--json]
  agentctl spec gen [--repo DIR] [--only IDS] [--check] [--vibe] [--json]
  agentctl spec traces [--repo DIR] --id ID [--n N] [--steps K] [--seed S] [--samples M] [--json]
  agentctl spec index [--repo DIR] [--check | --apply] [--json]
  agentctl spec model [--repo DIR] [--only IDS] [--json]
  agentctl spec always [--repo DIR] [--only IDS] [--samples N] [--steps K] [--seed S] [--timeout SECONDS] [--json]
  agentctl spec sometimes [--repo DIR] [--only IDS] [--samples N] [--steps K] [--seed S] [--timeout SECONDS] [--json]
  agentctl spec proof [--repo DIR] [--only IDS] [--timeout SECONDS] [--json]
  agentctl spec verify [--repo DIR] [--only IDS] [--samples N] [--steps K] [--seed S] [--timeout SECONDS] [--json]
  agentctl spec review [--repo DIR] [--only IDS] [--json]
  agentctl spec accept [--repo DIR] [--only IDS] [--apply] [--unproved UNIT=REASON] [--json]
  agentctl spec new [--repo DIR] [--name AREA] [--apply] [--json]
  agentctl spec studio [--repo DIR] [--port PORT] [--open]

--repo defaults to the current directory. Lists take commas or repeated flags.
Nothing is written without --apply or --write, except by gen and traces, which
write only generated files.`;

const ALLOWED: Record<string, ReadonlyArray<string>> = {
  toolchains: ["--json", "--repo", "--only", "--timeout"],
  validate: ["--json", "--repo"],
  list: ["--json", "--repo"],
  check: ["--json", "--repo", "--only", "--tool", "--changed-from", "--frozen", "--fail-uncovered", "--save-counterexample"],
  init: ["--json", "--repo", "--name", "--apply"],
  block: ["--json", "--repo", "--check", "--apply"],
  schema: ["--json", "--check", "--write"],
  new: ["--json", "--repo", "--name", "--apply"],
  studio: ["--repo", "--port", "--open", "--preview-url"],
  stories: ["--json", "--repo", "--only"],
  gen: ["--json", "--repo", "--only", "--check", "--vibe"],
  traces: ["--json", "--repo", "--id", "--n", "--steps", "--seed", "--samples"],
  index: ["--json", "--repo", "--check", "--apply"],
  model: ["--json", "--repo", "--only"],
  always: ["--json", "--repo", "--only", "--samples", "--steps", "--seed", "--timeout"],
  sometimes: ["--json", "--repo", "--only", "--samples", "--steps", "--seed", "--timeout"],
  proof: ["--json", "--repo", "--only", "--timeout"],
  verify: ["--json", "--repo", "--only", "--samples", "--steps", "--seed", "--timeout"],
  review: ["--json", "--repo", "--only"],
  accept: ["--json", "--repo", "--only", "--apply", "--unproved"],
};

const KIT_COMMANDS = new Set(["stories", "gen", "traces", "index", "model", "always", "sometimes", "proof", "verify", "review", "accept"]);

export async function specCommand(argv: ReadonlyArray<string>): Promise<number> {
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    console.log(USAGE);
    return subcommand ? 0 : 2;
  }
  const allowed = ALLOWED[subcommand];
  if (!allowed) {
    console.error(`unknown spec command: ${subcommand}\n${USAGE}`);
    return 2;
  }
  const args = parseSpecArgs(rest);
  const used = [...args.flags, ...args.values.keys()];
  const problems = [...args.problems, ...used.filter((flag) => !allowed.includes(flag)).map((flag) => `${flag} does not apply to spec ${subcommand}`), ...args.positional.map((token) => `unexpected argument ${token}`)];
  if (args.flags.has("--check") && (args.flags.has("--apply") || args.flags.has("--write"))) problems.push("choose one of --check, --apply and --write");
  if (problems.length > 0) {
    console.error(`${problems.join("\n")}\n${USAGE}`);
    return 2;
  }
  const json = args.flags.has("--json");
  const repo = repoOption(args);
  if (allowed.includes("--repo") && !existsSync(repo)) {
    console.error(`--repo ${displayPath(repo)} does not exist`);
    return 2;
  }

  if (KIT_COMMANDS.has(subcommand)) return (await import("./spec-kit.ts")).kitCommand(subcommand, args, { json, repo });

  switch (subcommand) {
    case "toolchains": {
      const timeout = lastValue(args, "--timeout");
      const timeoutSeconds = timeout === undefined ? DEFAULT_PROBE_TIMEOUT_MS / 1000 : Number(timeout);
      if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 600) {
        console.error("--timeout needs a number of seconds between 0 and 600");
        return 2;
      }
      return report(await toolchainsChecks({ repo, only: listValue(args, "--only"), timeoutMs: timeoutSeconds * 1000 }), { json, title: "Toolchains" });
    }
    case "validate":
      return report(validateChecks(repo), { json, title: "Spec registry" });
    case "list":
      return report(listChecks(repo), { json, title: "Spec entries" });
    case "check": {
      // The run log lets an open console show this run as it starts and ends; writing the
      // log never fails the check (src/run-log.ts).
      const run = (await import("./run-log.ts")).beginCliRun(repo, { frozen: args.flags.has("--frozen") });
      // What the check starts from, so a spec changed while it runs reads as changed since.
      const fingerprint = (await import("./spec-fingerprint.ts")).specFingerprint(repo);
      const only = listValue(args, "--only");
      const tools = listValue(args, "--tool");
      const changedFrom = lastValue(args, "--changed-from");
      const { checks, selection } = await checkEntries({
        repo,
        only,
        tools,
        changedFrom,
        failUncovered: args.flags.has("--fail-uncovered"),
        runQuint: true,
        saveCounterexample: args.flags.has("--save-counterexample"),
      });
      const whole = only.length === 0 && tools.length === 0 && changedFrom === undefined;
      if (args.flags.has("--frozen") && whole) await freezeAcceptances(repo, checks);
      // Only a check of the whole registry says how every entry stands. A filtered one says how
      // those it ran stand, until a whole one runs again.
      const results = recordedChecks(repo, checks);
      const registry = whole ? { checks: results } : { partial: results };
      const { loadLiterateSpecs } = await import("./spec-literate.ts");
      const lit = loadLiterateSpecs(repo);
      if (lit.specs.length > 0 || lit.issues.length > 0) {
        const { CHECK_SAMPLES, CHECK_STEPS, freezeStages, nextStep, runSpecPipeline } = await import("./spec-pipeline.ts");
        const pipeline = await runSpecPipeline(repo);
        // --frozen is the CI mode: an unaccepted spec change fails instead of waiting.
        const stages = args.flags.has("--frozen") ? freezeStages(pipeline.stages) : pipeline.stages;
        // Keep the per-rule findings (model.*, always.*, sometimes.*); only the stage summaries follow the frozen outcome.
        const findings = pipeline.checks.filter((check) => !check.id.startsWith("stage."));
        const stageChecks: Check[] = [...findings, ...stages.map((stage) => ({ id: `stage.${stage.stage}`, status: stage.status, detail: stage.reason }))];
        // A registry problem comes before any stage: nothing is gated until it decodes. An entry
        // that did not pass comes after a failed stage and before a stage that only warns.
        const blocking = checks.find((check) => check.status === "error");
        const unpassed = stages.some((stage) => stage.status === "error") ? undefined : advisoryNext(checks);
        const next = blocking ? { action: blocking.detail } : unpassed ?? nextStep(stages);
        const code = report([...checks, ...stageChecks], { json, title: "Spec checks", extra: { selection, stages, next, frozen: args.flags.has("--frozen") } });
        if (!json) console.log(`next: ${next.action}`);
        run.finish({ status: code === 0 ? "ok" : "error", stages, next, rules: pipeline.properties, typechecked: pipeline.typechecked, fingerprint, modules: pipeline.modules, samples: CHECK_SAMPLES, steps: CHECK_STEPS, ...registry });
        return code;
      }
      const unpassed = checks.some((check) => check.status === "error") ? undefined : advisoryNext(checks);
      const code = report(checks, { json, title: "Spec checks", extra: { selection, ...(unpassed ? { next: unpassed } : {}) } });
      if (!json && unpassed) console.log(`next: ${unpassed.action}`);
      run.finish({ status: code === 0 ? "ok" : "error", fingerprint, ...(unpassed ? { next: unpassed } : {}), ...registry });
      return code;
    }
    case "new": {
      const { scaffoldNewSpec } = await import("./spec-literate.ts");
      const nameArg = lastValue(args, "--name");
      const apply = args.flags.has("--apply");
      const created = scaffoldNewSpec(repo, nameArg, { apply });
      return report(
        [{ id: "new", status: !created.ok ? "error" : apply ? "ok" : "info", detail: created.message, ...(created.file ? { file: created.file } : {}) }],
        { json, title: apply ? "Spec new" : "Spec new (dry run)" },
      );
    }
    case "studio": {
      const portRaw = lastValue(args, "--port");
      const port = portRaw === undefined ? 4321 : Number(portRaw);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        console.error("--port must be an integer between 0 and 65535");
        return 2;
      }
      if (!isDirectory(repo)) {
        console.error(`--repo ${displayPath(repo)} is not a folder`);
        return 2;
      }
      if (lastValue(args, "--preview-url") !== undefined) console.error("The console shows no live preview, so --preview-url is ignored; open that address in your browser.");
      const [{ startAtlas }, { openRepo }] = await Promise.all([import("./atlas-web.ts"), import("./console-api.ts")]);
      const id = openRepo(repo);
      console.log(`Opening the specs of ${displayPath(repo)} in the console (loopback only)`);
      return startAtlas(["--port", String(port), ...(args.flags.has("--open") ? ["--open"] : [])], { hash: `#/spec?repo=${encodeURIComponent(id)}` });
    }
    case "init": {
      const { checks, template } = initRegistry(repo, { apply: args.flags.has("--apply"), name: lastValue(args, "--name") });
      if (!json && template !== undefined && !checks.some((check) => check.status === "error")) {
        process.stdout.write(template);
        return 0;
      }
      return report(checks, { json, title: "Spec init", extra: template === undefined ? {} : { template } });
    }
    case "block": {
      const mode = args.flags.has("--check") ? "check" : args.flags.has("--apply") ? "apply" : "print";
      const { checks, block } = blockChecks(repo, mode);
      if (!json && mode === "print" && block !== undefined && !checks.some((check) => check.status === "error")) {
        process.stdout.write(`${block}\n`);
        for (const check of checks) console.error(`${check.id}: ${check.detail}`);
        return 0;
      }
      return report(checks, { json, title: "Spec block", extra: block === undefined ? {} : { block } });
    }
    case "schema": {
      const mode = args.flags.has("--check") ? "check" : args.flags.has("--write") ? "write" : "print";
      const { checks, schema } = schemaChecks(mode);
      if (!json && mode === "print") {
        process.stdout.write(schema);
        return 0;
      }
      return report(checks, { json, title: "Spec schema" });
    }
    default:
      return 2;
  }
}
