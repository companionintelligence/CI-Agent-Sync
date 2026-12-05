// Verification toolchains: reading integrations/verification/toolchains.yaml, checking it,
// and probing each tool for its version.
//
// This module stays free of Effect, so validate.ts can import it up front and load the
// Effect-based registry decoder only where it can report a failure to load. A package
// probe reads an installed package's package.json and runs nothing. A command probe runs
// with a short timeout, reads stdout, stderr or both (`java -version` writes to stderr),
// and never goes through a shell. A probe that names `dafny` runs only the recorded install
// of the pinned release that `spec proof` runs (dafny.ts), never one from a repository's
// node_modules/.bin or from PATH.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { commandPath, runCommandAsync } from "./core.ts";
import { findDafny } from "./dafny.ts";

export const TOOLCHAINS_FILE = "integrations/verification/toolchains.yaml";
export const POLICY_FILE = "integrations/verification/policy.yaml";
export const RINGS = ["adopt", "trial", "assess", "hold"] as const;
export const TOOLCHAIN_KINDS = ["runtime", "tool", "library"] as const;
export const PROBE_STREAMS = ["stdout", "stderr", "both"] as const;
export const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

export type ProbeStream = (typeof PROBE_STREAMS)[number];
export type CommandProbe = { readonly kind: "command"; readonly commands: string[]; readonly args: string[]; readonly stream: ProbeStream; readonly pattern: string };
export type PackageProbe = { readonly kind: "package"; readonly package: string };
export type ToolchainEnvironment = { readonly name: string; readonly value?: string; readonly purpose?: string };
export type Toolchain = {
  readonly id: string;
  readonly name: string;
  readonly kind: (typeof TOOLCHAIN_KINDS)[number];
  readonly ring: (typeof RINGS)[number];
  readonly version?: string;
  readonly minimum?: string;
  readonly provides: string[];
  readonly prerequisites: string[];
  readonly environment: ToolchainEnvironment[];
  readonly probe?: CommandProbe | PackageProbe;
};
export type Problem = { readonly id: string; readonly message: string };

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const EXACT_VERSION = /^\d+\.\d+\.\d+$/u;
const MINIMUM_VERSION = /^\d+(?:\.\d+)*$/u;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;

type Loose = Record<string, any>;
const isLoose = (value: unknown): value is Loose => typeof value === "object" && value !== null && !Array.isArray(value);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
const isStringList = (value: unknown): boolean => Array.isArray(value) && value.every((item) => typeof item === "string");

function patternProblem(pattern: unknown): string | undefined {
  if (typeof pattern !== "string" || pattern === "") return "probe.pattern must be a non-empty string";
  try {
    const compiled = new RegExp(pattern, "mu");
    // A version is the first capture group, so a pattern without one cannot report it.
    if (new RegExp(`${compiled.source}|`, "u").exec("")!.length < 2) return "probe.pattern needs a capture group for the version";
  } catch (error) {
    return `probe.pattern does not compile: ${error instanceof Error ? error.message : String(error)}`;
  }
  return undefined;
}

function checksumProblems(install: unknown): string[] {
  if (!Array.isArray(install)) return ["install must be a list (empty for a tool on hold)"];
  const problems: string[] = [];
  install.forEach((channel, index) => {
    if (!isLoose(channel) || typeof channel.channel !== "string") {
      problems.push(`install[${index}] needs a channel`);
      return;
    }
    const sha = channel.sha256;
    const shaValues = typeof sha === "string" ? [sha] : isLoose(sha) ? Object.values(sha) : sha === undefined ? [] : [null];
    for (const value of shaValues) if (typeof value !== "string" || !SHA256.test(value)) problems.push(`install[${index}].sha256 must be 64 lowercase hex digits`);
    const integrity = channel.integrity;
    const integrityValues = typeof integrity === "string" ? [integrity] : isLoose(integrity) ? Object.values(integrity) : integrity === undefined ? [] : [null];
    for (const value of integrityValues) if (typeof value !== "string" || !value.startsWith("sha512-")) problems.push(`install[${index}].integrity must be an npm sha512 integrity`);
    if (typeof channel.command === "string" && /@latest\b/u.test(channel.command)) problems.push(`install[${index}].command uses a floating @latest tag`);
  });
  return problems;
}

/**
 * Read toolchains.yaml into typed entries and list every problem with it. `knownTools` is
 * the registry's `tool` vocabulary; every value but "other" must be provided by a
 * toolchain that is not on hold.
 */
export function readToolchains(raw: unknown, knownTools: ReadonlyArray<string>): { toolchains: Toolchain[]; problems: Problem[] } {
  const problems: Problem[] = [];
  const toolchains: Toolchain[] = [];
  if (!isLoose(raw) || raw.version !== 1) problems.push({ id: "version", message: "toolchains.yaml must start with version: 1" });
  const entries = isLoose(raw) && Array.isArray(raw.toolchains) ? raw.toolchains : [];
  if (!isLoose(raw) || !Array.isArray(raw.toolchains)) problems.push({ id: "toolchains", message: "toolchains must be a list" });
  const ids = entries.map((entry: unknown) => (isLoose(entry) ? entry.id : undefined));
  entries.forEach((entry: unknown, index: number) => {
    const label = isLoose(entry) && typeof entry.id === "string" ? entry.id : `toolchains[${index}]`;
    const local: string[] = [];
    if (!isLoose(entry)) {
      problems.push({ id: label, message: "must be a mapping" });
      return;
    }
    if (typeof entry.id !== "string" || !KEBAB.test(entry.id)) local.push("id must be kebab case");
    else if (ids.indexOf(entry.id) !== index) local.push(`duplicate id: toolchains[${ids.indexOf(entry.id)}] already uses it`);
    if (typeof entry.name !== "string" || entry.name === "") local.push("name is required");
    if (!(TOOLCHAIN_KINDS as ReadonlyArray<string>).includes(entry.kind)) local.push(`kind must be one of ${TOOLCHAIN_KINDS.join(", ")}`);
    if (!(RINGS as ReadonlyArray<string>).includes(entry.ring)) local.push(`ring must be one of ${RINGS.join(", ")}`);
    if (entry.kind === "runtime") {
      if (entry.minimum !== undefined && (typeof entry.minimum !== "string" || !MINIMUM_VERSION.test(entry.minimum))) local.push("minimum must be a quoted version such as \"22.6.0\"");
      if (entry.version !== undefined) local.push("a runtime states a minimum, not a pinned version");
    } else if (typeof entry.version !== "string" || !EXACT_VERSION.test(entry.version)) {
      local.push("version must be an exact quoted version such as \"1.2.3\"");
    }
    // A tool's scope is part of adopting it, so every tool and library says what it is not for.
    const notFor = entry.not_for;
    const listsScope = isStringList(notFor) && notFor.length > 0 && notFor.every((item: string) => item.trim() !== "");
    if (entry.kind === "runtime" ? notFor !== undefined && !listsScope : !listsScope) local.push("not_for must be a non-empty list of what the tool is not for");
    if (!isStringList(entry.provides)) local.push("provides must be a list of registry tools");
    for (const tool of strings(entry.provides)) if (!knownTools.includes(tool) || tool === "other") local.push(`provides names unknown registry tool "${tool}"`);
    if (entry.prerequisites !== undefined && !isStringList(entry.prerequisites)) local.push("prerequisites must be a list of toolchain ids");
    for (const prerequisite of strings(entry.prerequisites)) if (!ids.includes(prerequisite)) local.push(`prerequisite "${prerequisite}" is not a toolchain id`);
    if (typeof entry.licence !== "string" || entry.licence === "") local.push("licence is required");
    local.push(...checksumProblems(entry.install));
    const environment = Array.isArray(entry.environment) ? entry.environment : entry.environment === undefined ? [] : null;
    if (environment === null) local.push("environment must be a list");
    for (const variable of environment || []) {
      if (!isLoose(variable) || typeof variable.name !== "string" || !ENV_NAME.test(variable.name)) local.push("environment names must match ^[A-Z][A-Z0-9_]*$");
      else if (variable.value !== undefined && typeof variable.value !== "string") local.push(`environment ${variable.name} value must be a quoted string`);
    }
    let probe: CommandProbe | PackageProbe | undefined;
    if (entry.ring === "hold") {
      if (entry.probe !== undefined) local.push("a tool on hold has no probe");
      if (Array.isArray(entry.install) && entry.install.length > 0) local.push("a tool on hold has no install channel");
    } else if (!isLoose(entry.probe)) {
      local.push("probe is required");
    } else if (entry.probe.package !== undefined) {
      const commandKeys = ["command", "args", "stream", "pattern"].filter((key) => entry.probe[key] !== undefined);
      if (typeof entry.probe.package !== "string" || !NPM_NAME.test(entry.probe.package)) local.push("probe.package must be an npm package name");
      else if (commandKeys.length > 0) local.push(`a package probe runs nothing, so it takes no ${commandKeys.join(", ")}`);
      else probe = { kind: "package", package: entry.probe.package };
    } else {
      const commands = typeof entry.probe.command === "string" ? [entry.probe.command] : strings(entry.probe.command);
      const problem = patternProblem(entry.probe.pattern);
      if (commands.length === 0 || (Array.isArray(entry.probe.command) && commands.length !== entry.probe.command.length)) local.push("probe.command must be a command or a list of candidates");
      if (!isStringList(entry.probe.args)) local.push("probe.args must be a list of strings");
      if (!(PROBE_STREAMS as ReadonlyArray<string>).includes(entry.probe.stream)) local.push(`probe.stream must be one of ${PROBE_STREAMS.join(", ")}`);
      if (problem) local.push(problem);
      if (local.length === 0) probe = { kind: "command", commands, args: strings(entry.probe.args), stream: entry.probe.stream, pattern: entry.probe.pattern };
    }
    for (const message of local) problems.push({ id: label, message });
    if (local.length === 0) {
      toolchains.push({
        id: entry.id,
        name: entry.name,
        kind: entry.kind,
        ring: entry.ring,
        ...(entry.version !== undefined ? { version: entry.version } : {}),
        ...(entry.minimum !== undefined ? { minimum: entry.minimum } : {}),
        provides: strings(entry.provides),
        prerequisites: strings(entry.prerequisites),
        environment: (environment || []).map((variable: Loose) => ({ name: variable.name, ...(variable.value !== undefined ? { value: variable.value } : {}), ...(variable.purpose !== undefined ? { purpose: String(variable.purpose) } : {}) })),
        ...(probe ? { probe } : {}),
      });
    }
  });
  for (const tool of knownTools) {
    if (tool === "other") continue;
    const providers = entries.filter((entry: unknown) => isLoose(entry) && entry.ring !== "hold" && strings(entry.provides).includes(tool));
    if (providers.length === 0) problems.push({ id: `provides.${tool}`, message: `no toolchain outside hold provides registry tool "${tool}"` });
  }
  return { toolchains, problems };
}

/**
 * Check that policy.yaml names only known tools, kinds, gates and statuses. `tools` are the
 * registry tools provided by a toolchain that is not on hold.
 */
export function policyProblems(raw: unknown, vocabulary: { tools: ReadonlyArray<string>; kinds: ReadonlyArray<string>; gates: ReadonlyArray<string>; statuses: ReadonlyArray<string> }): Problem[] {
  const problems: Problem[] = [];
  if (!isLoose(raw) || raw.version !== 1) return [{ id: "version", message: "policy.yaml must start with version: 1" }];
  const loop = Array.isArray(raw.agent_loop) ? raw.agent_loop : [];
  if (loop.length === 0 || !loop.every((step: unknown) => isLoose(step) && typeof step.id === "string" && typeof step.text === "string" && step.text !== "")) {
    problems.push({ id: "agent_loop", message: "agent_loop must be a non-empty list of steps with id and text" });
  }
  const classes = Array.isArray(raw.change_classes) ? raw.change_classes : [];
  if (classes.length === 0) problems.push({ id: "change_classes", message: "change_classes must be a non-empty list" });
  const classIds: unknown[] = [];
  classes.forEach((changeClass: unknown, index: number) => {
    const label = isLoose(changeClass) && typeof changeClass.id === "string" ? `change_class.${changeClass.id}` : `change_classes[${index}]`;
    if (!isLoose(changeClass) || typeof changeClass.id !== "string" || !KEBAB.test(changeClass.id)) {
      problems.push({ id: label, message: "needs a kebab-case id" });
      return;
    }
    if (classIds.includes(changeClass.id)) problems.push({ id: label, message: "duplicate change class id" });
    classIds.push(changeClass.id);
    if (!isStringList(changeClass.tools)) problems.push({ id: label, message: "tools must be a list" });
    for (const tool of strings(changeClass.tools)) if (!vocabulary.tools.includes(tool)) problems.push({ id: label, message: `names unknown or held tool "${tool}"` });
    if (!isStringList(changeClass.kinds)) problems.push({ id: label, message: "kinds must be a list" });
    for (const kind of strings(changeClass.kinds)) if (!vocabulary.kinds.includes(kind)) problems.push({ id: label, message: `names unknown registry kind "${kind}"` });
    if (typeof changeClass.evidence !== "string" || changeClass.evidence === "") problems.push({ id: label, message: "evidence is required" });
  });
  const byTool = isLoose(raw.escape_hatches) && Array.isArray(raw.escape_hatches.by_tool) ? raw.escape_hatches.by_tool : null;
  if (byTool === null) problems.push({ id: "escape_hatches", message: "escape_hatches.by_tool must be a list" });
  for (const item of byTool || []) {
    if (!isLoose(item) || typeof item.tool !== "string" || !vocabulary.tools.includes(item.tool)) problems.push({ id: "escape_hatches", message: `names unknown or held tool "${isLoose(item) ? item.tool : item}"` });
    else if (!isStringList(item.forbidden) || item.forbidden.length === 0) problems.push({ id: `escape_hatches.${item.tool}`, message: "forbidden must be a non-empty list" });
  }
  const sameSet = (listed: unknown, expected: ReadonlyArray<string>) => {
    const ids = Array.isArray(listed) ? listed.map((item: unknown) => (isLoose(item) ? item.id : undefined)) : [];
    return ids.length === expected.length && expected.every((value) => ids.includes(value));
  };
  if (!isLoose(raw.gates) || !sameSet(raw.gates.levels, vocabulary.gates)) problems.push({ id: "gates.levels", message: `gate levels must be exactly ${vocabulary.gates.join(", ")}` });
  if (!isLoose(raw.gates) || !sameSet(raw.gates.statuses, vocabulary.statuses)) problems.push({ id: "gates.statuses", message: `statuses must be exactly ${vocabulary.statuses.join(", ")}` });
  for (const section of ["evidence_rules", "confidentiality", "cost"]) if (raw[section] === undefined) problems.push({ id: section, message: "section is required" });
  return problems;
}

/** The registry tools a toolchain outside hold provides. */
export function activeTools(toolchains: ReadonlyArray<Toolchain>): string[] {
  return [...new Set(toolchains.filter((toolchain) => toolchain.ring !== "hold").flatMap((toolchain) => toolchain.provides))];
}

/** Compare dotted numeric versions: negative, zero or positive. Missing parts count as 0. */
export function compareVersions(left: string, right: string): number {
  const a = left.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const b = right.split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** The version a probe printed: the first capture group of `pattern` in the chosen stream. */
export function readProbeVersion(output: { stdout: string; stderr: string }, stream: ProbeStream, pattern: string): string | undefined {
  const sources = stream === "stdout" ? [output.stdout] : stream === "stderr" ? [output.stderr] : [output.stdout, output.stderr];
  const expression = new RegExp(pattern, "mu");
  for (const source of sources) {
    const match = expression.exec(source);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function expandCandidate(candidate: string, env: NodeJS.ProcessEnv): string | undefined {
  let missing = false;
  const expanded = candidate.replace(/\$\{([A-Z][A-Z0-9_]*)\}/gu, (_, name: string) => {
    const value = env[name];
    if (!value) missing = true;
    return value || "";
  });
  return missing ? undefined : expanded;
}

/** The probe command that stands for the pinned Dafny, which findDafny alone looks up. */
const DAFNY_COMMAND = "dafny";

/**
 * Resolve the first candidate that exists: a path (relative to the repository), or a bare
 * name looked up in node_modules/.bin under each of `dirs` in order (the repository root
 * by default) and then on PATH. The bare name `dafny` is the recorded install findDafny
 * accepts, or nothing.
 */
export function resolveProbeCommand(candidates: ReadonlyArray<string>, repo: string, env: NodeJS.ProcessEnv = process.env, dirs: ReadonlyArray<string> = [repo]): string | undefined {
  for (const candidate of candidates) {
    const expanded = expandCandidate(candidate, env);
    if (!expanded) continue;
    if (expanded.includes("/") || expanded.includes("\\")) {
      const path = isAbsolute(expanded) ? expanded : join(repo, expanded);
      if (existsSync(path)) return path;
      continue;
    }
    if (expanded === DAFNY_COMMAND) {
      const dafny = findDafny({ env });
      if ("path" in dafny) return dafny.path;
      continue;
    }
    const names = process.platform === "win32" ? [expanded, `${expanded}.cmd`] : [expanded];
    const local = dirs.flatMap((dir) => names.map((name) => join(dir, "node_modules", ".bin", name)));
    const found = local.find((path) => existsSync(path)) || commandPath(expanded);
    if (found) return found;
  }
  return undefined;
}

/** The real path of `repo`, so that directories under it compare and display the same way. */
function repositoryRoot(repo: string): string {
  try {
    return realpathSync(repo);
  } catch {
    return resolve(repo);
  }
}

/** A searched directory for a report: repo-relative, or "the repository root". */
function placeName(root: string, dir: string): string {
  const path = relative(root, dir);
  if (path === "") return "the repository root";
  return path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path) ? displayPath(dir) : path.split(sep).join("/");
}

function placeList(root: string, dirs: ReadonlyArray<string>): string {
  const names = [...new Set(dirs.map((dir) => placeName(root, dir)))];
  return names.length < 2 ? (names[0] ?? "the repository root") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}

export type ProbeLocation = { readonly kind: "package" | "command"; readonly path: string };

/**
 * Where a toolchain's probe finds its tool, without running anything: the first
 * node_modules/<package>/package.json under `dirs` for a package probe, or the first
 * command candidate that exists for a command probe. `dirs` are searched in order and
 * default to the repository root; the caller keeps them inside the repository.
 */
export function locateProbe(toolchain: Toolchain, options: { repo: string; dirs?: ReadonlyArray<string>; env?: NodeJS.ProcessEnv }): ProbeLocation | undefined {
  const probe = toolchain.probe;
  if (toolchain.ring === "hold" || probe === undefined) return undefined;
  const dirs = options.dirs?.length ? options.dirs : [repositoryRoot(options.repo)];
  if (probe.kind === "package") {
    const manifest = dirs.map((dir) => join(dir, "node_modules", ...probe.package.split("/"), "package.json")).find((path) => existsSync(path));
    return manifest === undefined ? undefined : { kind: "package", path: manifest };
  }
  const command = resolveProbeCommand(probe.commands, options.repo, { ...process.env, ...options.env }, dirs);
  return command === undefined ? undefined : { kind: "command", path: command };
}

/**
 * A path for a report: the home directory becomes `~`, so output pasted into a PR or an
 * issue does not carry the local user name.
 */
export function displayPath(path: string, home: string = homedir()): string {
  if (!home || home === sep) return path;
  if (path === home) return "~";
  return path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
}

/** Every occurrence of the home directory in a block of text, as `~`. */
export function hideHome(text: string, home: string = homedir()): string {
  if (!home || home === sep) return text;
  return text.split(`${home}${sep}`).join(`~${sep}`);
}

export type ProbeStatus = "ok" | "warn" | "not-installed" | "info";
export type ProbeResult = {
  readonly id: string;
  readonly status: ProbeStatus;
  readonly detail: string;
  /** The tool was found and printed a version, so a check that needs it can run. */
  readonly usable: boolean;
  readonly version?: string;
  readonly command?: string;
};

/** Environment values a toolchain fixes for every run, such as telemetry opt-outs. */
export function toolchainEnvironment(toolchains: ReadonlyArray<Toolchain>): Record<string, string> {
  return Object.fromEntries(toolchains.flatMap((toolchain) => toolchain.environment.filter((variable) => variable.value !== undefined).map((variable) => [variable.name, variable.value as string])));
}

function judge(toolchain: Toolchain, version: string, path: string): { status: ProbeStatus; detail: string } {
  const where = displayPath(path);
  if (toolchain.version !== undefined) {
    return version === toolchain.version
      ? { status: "ok", detail: `${version} (pinned) at ${where}` }
      : { status: "warn", detail: `found ${version} at ${where}; pinned ${toolchain.version}` };
  }
  if (toolchain.minimum !== undefined && compareVersions(version, toolchain.minimum) < 0) {
    return { status: "warn", detail: `found ${version} at ${where}; needs ${toolchain.minimum} or later` };
  }
  return { status: "ok", detail: `${version} at ${where}${toolchain.minimum !== undefined ? ` (needs ${toolchain.minimum} or later)` : ""}` };
}

/**
 * Why a tool may look missing although it is installed: Yarn Plug'n'Play keeps packages in
 * zip archives instead of node_modules, and probes do not read those yet.
 */
function plugAndPlayNote(dirs: ReadonlyArray<string>): string {
  return dirs.some((dir) => existsSync(join(dir, ".pnp.cjs")) || existsSync(join(dir, ".pnp.js")))
    ? "; the repository uses Yarn Plug'n'Play, which probes cannot read, so run its checks with yarn"
    : "";
}

/**
 * Probe one toolchain from `repo`, looking in node_modules under each of `dirs` in order
 * (see locateProbe; the repository root by default). A package probe only reads the
 * package's package.json; a command probe runs the command. It never throws; a failure is
 * a status.
 */
export async function probeToolchain(toolchain: Toolchain, options: { repo: string; dirs?: ReadonlyArray<string>; timeoutMs?: number; env?: NodeJS.ProcessEnv }): Promise<ProbeResult> {
  const probe = toolchain.probe;
  if (toolchain.ring === "hold" || probe === undefined) return { id: toolchain.id, status: "info", detail: `ring ${toolchain.ring}: not probed`, usable: false };
  const root = repositoryRoot(options.repo);
  const dirs = options.dirs?.length ? options.dirs : [root];
  const location = locateProbe(toolchain, { repo: options.repo, dirs, env: options.env });
  if (probe.kind === "package") {
    if (location === undefined) return { id: toolchain.id, status: "not-installed", detail: `no node_modules/${probe.package} in ${placeList(root, dirs)}${plugAndPlayNote(dirs)}`, usable: false };
    const where = placeName(root, dirname(location.path));
    try {
      const version = String(JSON.parse(readFileSync(location.path, "utf8")).version || "");
      if (!version) return { id: toolchain.id, status: "warn", detail: `${where} has no version in its package.json`, usable: false };
      return { id: toolchain.id, ...judge(toolchain, version, where), usable: true, version };
    } catch (error) {
      return { id: toolchain.id, status: "warn", detail: `could not read ${where}/package.json: ${hideHome(error instanceof Error ? error.message : String(error))}`, usable: false };
    }
  }
  if (location === undefined) {
    const others = probe.commands.filter((command) => command !== DAFNY_COMMAND);
    const dafny = others.length < probe.commands.length ? findDafny({ env: { ...process.env, ...options.env } }) : undefined;
    const reasons = [
      ...(others.length > 0 ? [`none of ${others.join(", ")} was found in node_modules/.bin at ${placeList(root, dirs)}, or on PATH${plugAndPlayNote(dirs)}`] : []),
      ...(dafny !== undefined && "reason" in dafny ? [dafny.reason] : []),
    ];
    return { id: toolchain.id, status: "not-installed", detail: reasons.join("; ") || `${probe.commands.join(", ")} was not found`, usable: false };
  }
  const command = location.path;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const result = await runCommandAsync(command, probe.args, { cwd: options.repo, timeoutMs, maxBuffer: 64 * 1024, env: { ...options.env, ...toolchainEnvironment([toolchain]) } });
  if (result.timedOut) return { id: toolchain.id, status: "warn", detail: `${displayPath(command)} ${probe.args.join(" ")} timed out after ${timeoutMs / 1000} s`, usable: false, command: displayPath(command) };
  const version = readProbeVersion(result, probe.stream, probe.pattern);
  if (version === undefined) {
    const code = result.exitCode === null ? (result.errorCode ?? "no exit code") : `exit ${result.exitCode}`;
    return { id: toolchain.id, status: "warn", detail: `${displayPath(command)} printed no version on ${probe.stream} (${code})`, usable: false, command: displayPath(command) };
  }
  return { id: toolchain.id, ...judge(toolchain, version, command), usable: true, version, command: displayPath(command) };
}
