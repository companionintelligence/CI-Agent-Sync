import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, cpSync, statSync } from "node:fs";
import { homedir, platform, tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml, type YAMLError } from "yaml";
import { childWithin } from "./path-containment.ts";

export type JsonObject = Record<string, any>;
export type CommandOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBuffer?: number;
};

export type CommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  signal?: NodeJS.Signals | null;
  errorCode?: string;
  outputTruncated?: boolean;
  durationMs?: number;
};

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const HOME = homedir();

export function absolutePath(value: string): string {
  return isAbsolute(value) ? value : resolve(ROOT, value);
}

export function readText(filePath: string): string {
  return readFileSync(absolutePath(filePath), "utf8");
}

export function readJson<T = JsonObject>(filePath: string): T {
  return JSON.parse(readText(filePath)) as T;
}

export function readYaml<T = JsonObject>(filePath: string): T {
  const text = readText(filePath);
  try {
    // Errors only: a warning would quote the file too.
    return (parseYaml(text, { logLevel: "error" }) || {}) as T;
  } catch (error) {
    // The parser's own message quotes the file: the lines round a fault, or the name of an alias
    // that was never set. Either may be a password.
    const { name, code, linePos } = error as YAMLError;
    const at = linePos?.[0];
    const alias = error instanceof ReferenceError ? ": an alias could not be resolved (a plain value starting with * is read as one)" : "";
    const safe = new Error(`${relPath(filePath)} is not valid YAML${code ? `: ${code}` : alias}${at ? ` at line ${at.line}, column ${at.col}` : ""}`);
    safe.name = name;
    throw safe;
  }
}

export function writeText(filePath: string, value: string): void {
  const target = absolutePath(filePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, value);
}

export function writeJson(filePath: string, value: unknown): void {
  writeText(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export function writeYaml(filePath: string, value: unknown): void {
  writeText(filePath, stringifyYaml(value));
}

export function copyFile(source: string, destination: string): void {
  const target = absolutePath(destination);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(absolutePath(source), target);
}

export function fileExists(filePath: string): boolean {
  return existsSync(absolutePath(filePath));
}

export function directoryExists(filePath: string): boolean {
  try {
    return statSync(absolutePath(filePath)).isDirectory();
  } catch {
    return false;
  }
}

export function labelFor(identifier: string): string {
  return identifier.split("-").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
}

export function expandPath(value: unknown, ciRoot = process.env.CI_ROOT || join(HOME, "devel", "ci")): string {
  return String(value ?? "")
    .replaceAll("${CI_ROOT}", ciRoot)
    .replaceAll("${HOME}", HOME)
    .replaceAll("${USERPROFILE}", process.env.USERPROFILE || HOME)
    .replaceAll("${APPDATA}", process.env.APPDATA || join(HOME, "Library", "Application Support"));
}

export function platformName(): "macos" | "linux" | "windows" {
  if (platform() === "darwin") return "macos";
  if (platform() === "linux") return "linux";
  return "windows";
}

export function commandPath(command: string): string | null {
  if (command.includes("/") || command.includes("\\")) return existsSync(command) ? command : null;
  const pathValue = process.env.PATH || "";
  for (const directory of pathValue.split(delimiter)) {
    const candidates = [join(directory, command)];
    if (platform() === "win32" && !extname(command)) {
      const extensions = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(delimiter).filter(Boolean);
      candidates.push(...extensions.map((extension) => join(directory, `${command}${extension}`)));
    }
    const match = candidates.find((candidate) => existsSync(candidate));
    if (match) return match;
  }
  return null;
}

export function commandVersion(command: string, timeoutMs = 10_000): string | null {
  const result = runCommand(command, ["--version"], { timeoutMs });
  const firstLine = result.stdout.split(/\r?\n/).find((line) => line.trim());
  return result.exitCode === 0 ? firstLine?.trim() || null : null;
}

// Ruby reads this store's JSON and YAML using the locale's encoding, so a shell without a
// UTF-8 locale makes it fail on the first non-ASCII byte. Every child process gets UTF-8.
export function childEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const current = process.env.RUBYOPT ?? "";
  // A caller that already chose an encoding (-E) keeps its choice.
  const rubyopt = /(^|\s)-E/.test(current) ? current : ["-Eutf-8", current].filter(Boolean).join(" ");
  const env: NodeJS.ProcessEnv = { ...process.env, RUBYOPT: rubyopt, ...overrides };
  // The console's Hub sign-in key (src/hub-mode.ts) never reaches a child.
  delete env.CI_AGENT_SYNC_KEY;
  return env;
}

// Ollama's CLI asks OLLAMA_HOST as it starts, and takes what is before the first / for the host. An
// @ there is a user name or password it cannot use: it would look up a part of it, or quote it.
function commandEnv(command: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = childEnv(overrides);
  if (basename(command).replace(/\.exe$/i, "") === "ollama" && env.OLLAMA_HOST?.includes("@")) delete env.OLLAMA_HOST;
  return env;
}

export function runCommand(command: string, args: string[] = [], options: CommandOptions = {}): CommandResult {
  const startedAt = Date.now();
  try {
    const result = spawnSync(command, args, {
      cwd: options.cwd || ROOT,
      env: commandEnv(command, options.env),
      encoding: "utf8",
      timeout: options.timeoutMs || 30_000,
      maxBuffer: options.maxBuffer || 16 * 1024 * 1024,
      killSignal: "SIGTERM",
      windowsHide: true,
    });
    const error = result.error as NodeJS.ErrnoException | undefined;
    const timedOut = error?.code === "ETIMEDOUT";
    const outputTruncated = error?.code === "ENOBUFS";
    return {
      stdout: String(result.stdout || ""),
      stderr: String(result.stderr || ""),
      exitCode: timedOut || outputTruncated ? null : result.status,
      timedOut,
      signal: result.signal,
      ...(error?.code ? { errorCode: error.code } : {}),
      outputTruncated,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    const processError = error as NodeJS.ErrnoException;
    return {
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
      exitCode: null,
      timedOut: false,
      ...(processError?.code ? { errorCode: processError.code } : {}),
      durationMs: Date.now() - startedAt,
    };
  }
}

// What runCommandAsync has running, and the folders such work happens in, so a process that
// has to leave at once can stop the one and remove the other.
const runningCommands = new Set<(signal: NodeJS.Signals) => void>();
const workFolders = new Set<string>();
let leaving = false;

/**
 * For a process that has to leave: kill every command runCommandAsync has running, with its
 * process group, and end the process rather than start another, so work already under way
 * cannot go on after it. How many commands were running.
 */
export function killCommandsForExit(): number {
  leaving = true;
  const count = runningCommands.size;
  for (const terminate of runningCommands) terminate("SIGKILL");
  runningCommands.clear();
  return count;
}

/**
 * A new folder under the system's temporary folder. `removeWorkFolder` removes it; if the
 * process exits first, it is removed then.
 */
export function makeWorkFolder(prefix: string): string {
  const folder = mkdtempSync(join(tmpdir(), prefix));
  workFolders.add(folder);
  return folder;
}

export function removeWorkFolder(folder: string): void {
  rmSync(folder, { recursive: true, force: true });
  workFolders.delete(folder);
}

process.on("exit", () => {
  for (const folder of workFolders) {
    try {
      rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // A tool killed a moment ago can still be letting go; the system cleans its folder later.
    }
  }
});

// How long to wait for the rest of a child's output after it exits. A descendant can keep
// stdout or stderr open after the child exits (a background job in its process group, or a
// daemon in a group of its own), and then "close" never comes.
const OUTPUT_GRACE_MS = 1_000;

/**
 * Run a child without blocking the Node event loop.
 *
 * The web control plane uses this for diagnostics. The child is detached on
 * POSIX so a timed-out command and its descendants are terminated together;
 * otherwise a misbehaving MCP or desktop CLI can keep the wizard stuck even
 * after the parent process has been killed.
 *
 * The result never waits on a descendant that holds the output open: a second
 * after the child exits, or after a timeout has killed it, the rest of its
 * process group is stopped, the pipes are closed and the result is returned.
 */
export function runCommandAsync(command: string, args: string[] = [], options: CommandOptions = {}): Promise<CommandResult> {
  const timeoutMs = Math.max(1, options.timeoutMs || 30_000);
  const maxBuffer = Math.max(1, options.maxBuffer || 16 * 1024 * 1024);
  const startedAt = Date.now();

  return new Promise((resolveResult) => {
    // Asked for after killCommandsForExit: end here, with nothing recorded as a result.
    if (leaving) process.exit(0);
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let outputTruncated = false;
    let errorCode: string | undefined;
    let forceTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let deadlineTimer: NodeJS.Timeout | undefined;
    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;

    const child = spawn(command, args, {
      cwd: options.cwd || ROOT,
      env: commandEnv(command, options.env),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    const terminate = (signal: NodeJS.Signals): void => {
      if (child.pid && process.platform !== "win32") {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // Fall through to the direct child handle when the process group has
          // already exited or the platform refuses group signalling.
        }
      }
      try { child.kill(signal); } catch { /* already exited */ }
    };
    runningCommands.add(terminate);

    // One decoder per stream: a UTF-8 character split across two chunks is joined, not
    // turned into replacement characters.
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const append = (target: "stdout" | "stderr", chunk: Buffer | string): void => {
      const text = typeof chunk === "string" ? chunk : decoders[target].write(chunk);
      if (!text) return;
      const current = target === "stdout" ? stdout : stderr;
      const remaining = maxBuffer - current.length;
      if (remaining <= 0) {
        outputTruncated = true;
        errorCode ||= "MAX_BUFFER";
        terminate("SIGTERM");
        return;
      }
      const next = current + text.slice(0, remaining);
      if (target === "stdout") stdout = next;
      else stderr = next;
      if (text.length > remaining) {
        outputTruncated = true;
        errorCode ||= "MAX_BUFFER";
        terminate("SIGTERM");
      }
    };

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      runningCommands.delete(terminate);
      clearTimeout(timeoutTimer);
      for (const timer of [forceTimer, graceTimer, deadlineTimer]) if (timer) clearTimeout(timer);
      // The bytes of a character the output stopped in the middle of.
      for (const target of ["stdout", "stderr"] as const) {
        const rest = decoders[target].end();
        if (rest && !outputTruncated) append(target, rest);
      }
      resolveResult({
        stdout,
        stderr,
        exitCode: timedOut || outputTruncated ? null : exitCode,
        timedOut,
        signal,
        ...(errorCode ? { errorCode } : {}),
        outputTruncated,
        durationMs: Date.now() - startedAt,
      });
    };

    // Stop whatever in the process group still holds the output, stop reading, and settle
    // with the child's own exit status.
    const abandon = (): void => {
      if (settled) return;
      terminate("SIGTERM");
      setTimeout(() => terminate("SIGKILL"), 250).unref();
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(exited?.code ?? null, exited?.signal ?? null);
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      errorCode ||= "ETIMEDOUT";
      terminate("SIGTERM");
      forceTimer = setTimeout(() => {
        terminate("SIGKILL");
        // The killed child normally reports its exit, which starts the grace period.
        // Settle even if it never does.
        deadlineTimer = setTimeout(abandon, 2 * OUTPUT_GRACE_MS);
        deadlineTimer.unref();
      }, 250);
      forceTimer.unref();
    }, timeoutMs);
    timeoutTimer.unref();

    child.stdout?.on("data", (chunk) => append("stdout", chunk));
    child.stderr?.on("data", (chunk) => append("stderr", chunk));
    child.once("error", (error: NodeJS.ErrnoException) => {
      errorCode ||= error.code || "SPAWN_ERROR";
      if (!stderr) stderr = error.message;
      finish(null, null);
    });
    child.once("exit", (code, signal) => {
      exited = { code, signal };
      graceTimer = setTimeout(abandon, OUTPUT_GRACE_MS);
      graceTimer.unref();
    });
    child.once("close", (exitCode, signal) => finish(exitCode, signal));
  });
}

export function runInteractive(command: string, args: string[] = [], cwd = ROOT): number {
  const result = spawnSync(command, args, { cwd, env: commandEnv(command), stdio: "inherit" });
  if (result.error) console.error(`Could not run ${command}: ${result.error.message}`);
  return result.status ?? 1;
}

/**
 * A command that reads Hermes' version from package metadata without starting Hermes, or
 * null when its launcher offers no safe way. Hermes loads the desktop secret store as it
 * starts, and its `-c` means "continue a session", so the launcher itself is never run.
 */
export function hermesMetadataCommand(executable: string | null): [string, string[]] | null {
  if (!executable) return null;
  const read = (path: string): string => readFileSync(path, "utf8").slice(0, 16_384);
  const query = ["-I", "-c", "import importlib.metadata as m; print(m.version('hermes-agent'))"];
  try {
    let script = executable;
    // Launchers hand over through one or two shell scripts before Python.
    for (let hop = 0; hop < 3; hop += 1) {
      const match = /^\s*exec\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s/mu.exec(read(script));
      const target = match?.[1] || match?.[2] || match?.[3];
      if (!target || !existsSync(target)) return null;
      if (/^python[0-9.]*$/u.test(basename(target))) return [target, query];
      const sibling = join(dirname(target), "python3");
      if (existsSync(sibling) && read(target).includes("hermes_cli")) return [sibling, query];
      script = target;
    }
  } catch {
    return null;
  }
  return null;
}

const REDACTED = "[REDACTED]";

/** Authorization schemes besides Basic, Bearer, token, apikey and oauth. */
export const OTHER_SCHEMES = "key|bot|ssws|splunk|deepl-auth-key|klaviyo-api-key|digest|jwt";
export const COMMON_SCHEMES = "Bearer|Basic|token|apikey|api-key|oauth";
export const SCHEMES = `${COMMON_SCHEMES}|${OTHER_SCHEMES}`;
// What names the word after it, as password:, --token, Bearer or a cookie header do. A rule added
// beside the older ones leaves a value like this to the rules that read what it names. A flag is
// looked for from the end, since a search from each -- in a long word would take its square.
const NAMES_NEXT = /(?:key|token|secret|signature|auth|password|passwd|pwd|credential|authorization|cookie)["']?[:=]+$|$(?<=(?<![A-Za-z0-9-])--[A-Za-z][A-Za-z0-9_-]*)|(?<![A-Za-z0-9])(?:bearer|basic)$|cookie[ \t]*:/i;
const LABEL_END = /(?:key|token|secret|signature|auth|password|passwd|pwd|credential|authorization|cookie)["']?$/i;
// A label with its value in one word, as in X-Token:abc(. The label rules read past where these
// rules stop, so the word is theirs.
const LABEL_AND_VALUE = `(?:key|token|secret|auth|password|passwd|pwd|credential|authorization|cookie)[:=](?![=\\s"'\`;&|,(){}<>]|$)`;
const LABEL_VALUE = new RegExp(LABEL_AND_VALUE, "i");
// The label rules read "token : value" too, so a name may also stand apart from its colon.
const COLON_AHEAD = /["']?\s*[:=]/y;
function labelApart(value: string, whole: string, end: number): boolean {
  COLON_AHEAD.lastIndex = end;
  return LABEL_END.test(value) && COLON_AHEAD.test(whole);
}
const namesNext = (value: string, whole: string, end: number): boolean => NAMES_NEXT.test(value) || LABEL_VALUE.test(value) || labelApart(value, whole, end);
/** After a scheme word these are no token: a flag, or a word that ends as a label or a flag. */
// A word here ends where the header rules' values do.
export const NOT_A_TOKEN = `--[A-Za-z]|-[A-Za-z](?!\\S)|[^\\s,;}"']*(?![^\\s,;}"'])(?<=(?:key|token|secret|auth|password|passwd|pwd|credential|authorization|cookie)[:=]+|--[A-Za-z][A-Za-z0-9_-]*)|[^\\s,;}"']*(?<=key|token|secret|auth|password|passwd|pwd|credential|authorization|cookie)(?=(?:["']\\s*|\\s+)[:=])|[^\\s,;}"']*${LABEL_AND_VALUE}`;
// A token is one shell word, ones with : $ or ! too, and Sanctum's 12|... It stops at what ends a
// word (; & | , brackets, quotes) and at \n, because the rules after these read what follows.
const TOKEN = /(?:\\[^\s"'`nrt]|[^\s"'`\\;&|,()<>]|\|(?=[A-Za-z0-9]{16}|[A-Za-z0-9]*(?:["'`]|$)))+/.source;
// What runs on where Bearer's plain characters stop, or starts with another one.
const BEARER_REST = new RegExp(`(Bearer(?:\\\\?\\s)+)(?![$<{%]|\\[(?!REDACTED\\]))(${TOKEN})`, "giu");
const OTHER_SCHEME_VALUE = new RegExp(`((?:proxy-)?authorization["']?\\s*[:=]\\s*["']?(?:${OTHER_SCHEMES})(?:\\\\?[ \\t])+)(?![$<{\\[%]|(?:proxy-)?authorization(?:["']?[:=]+(?![^\\s"',;])|\\s+[:=]))(${TOKEN})`, "giu");
// These two only add to the rules that follow them, which take the backslash itself for the value.
const ESCAPED_SCHEME_VALUE = new RegExp(`((?:proxy-)?authorization["']?\\s*[:=]\\s*["']?(?:Basic|token|apikey|api-key|oauth)\\s*(?:\\\\\\s)+\\s*)(?!\\[REDACTED\\]|${NOT_A_TOKEN}|[^\\s"',;]*cookie[ \\t]*:)[^\\s"',;]+`, "giu");
const CONTINUED_FLAG_VALUE = new RegExp(`((?<![A-Za-z0-9-])--?(?:[a-z0-9]+-)*(?:token|api-?key|secret|password|passwd|credential)(?:=(?:\\\\\\r?\\n)+|[ \\t]*(?:\\\\\\r?\\n[ \\t]*)+))(?![-<\\[$]|\\\\\\r?\\n|["']?\\[REDACTED\\]|[A-Z][A-Z_]*(?![A-Za-z0-9]))("[^"]*"|'[^']*'|[^\\s;]+)`, "gu");
const API_KEY_HEADER = new RegExp(`((?:x-api-key|x-auth-token|api-key)[ \\t]*:[ \\t]*)(?!\\[REDACTED\\]|[$<])(?:(?:${SCHEMES})[ \\t]+(?![$<]|${NOT_A_TOKEN}))?[^\\s,;}"']+`, "giu");
// A program the flag rules know is no token: taken for one, its -p or -P password would be missed.
const PROGRAM_NAME = /^(?:curl|https?|xhs?|sshpass|mysql|mysqldump|mysqladmin|mariadb(?:-dump)?|docker|podman|nerdctl|redis-cli|sqlcmd|bcp|mcp-proxy)$/;
// What follows Bearer in prose, as in "the Bearer scheme" or "the bearer of".
const BEARER_PROSE = /^[^A-Za-z0-9]*(?:(?:access|and|api|are|as|auth|authentication|authorization|based|basic|be|bearer|by|can|credentials?|flow|for|format|from|headers?|in|is|jwts?|keys?|must|not|oauth2?|of|on|or|pat|prefix|refresh|schemes?|should|strings?|style|that|the|then|to|tokens?|types?|values?|when|will|with)(?:[^A-Za-z0-9]+|$))*$/i;

/** A token rather than a word of prose such as "authentication". */
export const tokenLike = (value: string): boolean => (value.length >= 8 && /\d|[a-z][A-Z]/.test(value)) || /[A-Za-z]{24}/.test(value);

// A word after Bearer in prose, unless the word Authorization is before it. A word that names the
// next one, as in "Bearer api-key:", is no prose.
const isProse = (match: string, value: string, whole: string, at: number): boolean =>
  BEARER_PROSE.test(value) && !namesNext(value, whole, at + match.length) && !/authorization["']?\s*[:=]\s*["']?$/iu.test(whole.slice(Math.max(0, at - 40), at));

/** Does `value` decode from base64 to printable text with a colon, as user:password does? */
function isBasicCredential(value: string): boolean {
  if (value.length % 4 !== 0) return false;
  const text = Buffer.from(value, "base64").toString("utf8");
  return text.includes(":") && !/[\u0000-\u001f\u007f\ufffd]/u.test(text);
}

/**
 * Replace each credential that has a recognisable shape with [REDACTED] and keep the text
 * around it: private key blocks, the password or a long token in a URL's userinfo, Bearer,
 * Basic and other authorization values, GitHub, GitLab, Slack, Hugging Face and npm tokens,
 * OpenAI-, Anthropic-, Google- and Stripe-style keys, AWS access key ids and JSON Web
 * Tokens. A secret without such a shape passes through, so this is best effort. With
 * `keepProse`, for text a restore writes back, a word of prose after Bearer stays unless it
 * follows Authorization, and only a token goes after another scheme.
 */
export function redactCredentials(text: string, keepProse = false): string {
  return text
    // A private key block as a whole; one cut off before its END line goes to the end.
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gu, REDACTED)
    // scheme://user:password@host keeps the scheme, the user and the host.
    .replace(/(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^\s:/?#@]*:)[^\s/?#]+(?=@)/gu, `$1${REDACTED}`)
    // A token alone in userinfo: long, with letters and digits, so git or deploy stay.
    .replace(/(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/)(?=[^\s:/?#@]*[0-9])(?=[^\s:/?#@]*[A-Za-z])[^\s:/?#@]{20,}(?=@)/gu, `$1${REDACTED}`)
    .replace(/(Bearer\s+)([A-Za-z0-9._~+\/-]+=*)/giu, (match: string, scheme: string, value: string, at: number, whole: string) =>
      (keepProse && isProse(match, value, whole, at) ? match : `${scheme}${REDACTED}`))
    // Sanctum tokens hold a |, others : $ or !, and a command may break the line after Bearer.
    .replace(BEARER_REST, (match: string, scheme: string, value: string, at: number, whole: string) =>
      (value === REDACTED || namesNext(value, whole, at + match.length) || (keepProse && isProse(match, value, whole, at)) ? match : `${scheme}${REDACTED}`))
    // The same value after an escaped space or a broken line, unless it names something else.
    .replace(ESCAPED_SCHEME_VALUE, `$1${REDACTED}`)
    .replace(/((?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:Basic|token|apikey|api-key|oauth)\s+)(?!\[REDACTED\])([^\s"',;]+)/giu, `$1${REDACTED}`)
    .replace(OTHER_SCHEME_VALUE, (match: string, before: string, value: string, at: number, whole: string) =>
      ((keepProse && !tokenLike(value)) || value.startsWith("-") || PROGRAM_NAME.test(value) || namesNext(value, whole, at + match.length) ? match : `${before}${REDACTED}`))
    .replace(/\b(Basic\s+)([A-Za-z0-9+/]+={0,2})(?![A-Za-z0-9+/=])/giu, (match: string, scheme: string, value: string) => (isBasicCredential(value) ? `${scheme}${REDACTED}` : match))
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,})/gu, REDACTED)
    .replace(/\b(?:xox[abeoprs]|xapp)-[A-Za-z0-9-]{10,}/gu, REDACTED)
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, REDACTED)
    .replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/gu, REDACTED)
    .replace(/\bAIza[0-9A-Za-z_-]{35}/gu, REDACTED)
    .replace(/\b(?:hf|npm)_[A-Za-z0-9]{30,}/gu, REDACTED)
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu, REDACTED)
    // From a word's start a header of any length; from inside one, only as long as headers are,
    // so that a long run of eyJ- is not read again from each of them.
    .replace(/(?:(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+|\beyJ[A-Za-z0-9_-]{1,512})\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/gu, REDACTED);
}

/**
 * Replace the keys of other services that carry a prefix of their own. The lengths are at least
 * what each service issues, so words and package names stay. It runs after redactNamedValues,
 * whose rules would otherwise take a [REDACTED] left here for a whole value.
 */
function redactVendorKeys(text: string): string {
  return text
    .replace(/\b(?:whsec_[A-Za-z0-9+/=]{24,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{32,}|do[opr]_v1_[0-9a-f]{64}|lin_(?:api|oauth)_[A-Za-z0-9]{32,})/gu, REDACTED)
    .replace(/\b(?:(?:ntn|r8|gsk|phx)_[A-Za-z0-9]{32,}|sbp_[0-9a-f]{40}|(?:xai|pplx)-[A-Za-z0-9]{32,}|tvly-(?:dev-|prod-)?[A-Za-z0-9]{24,}|fc-[0-9a-f]{32}|dapi[0-9a-f]{32})/gu, REDACTED)
    .replace(/\b(?:fig(?:d|o|u|or|ur)_[A-Za-z0-9_-]{30,}|sntry[su]_[A-Za-z0-9_=-]{30,}|dp\.(?:pt|st|ct|sa|scim|audit)(?:\.[a-z0-9_-]{1,64})?\.[A-Za-z0-9]{32,}|ATATT3[A-Za-z0-9_=-]{20,})/gu, REDACTED)
    // A Telegram bot token: the bot's id, then AA and the secret.
    .replace(/\b\d{8,12}:AA[A-Za-z0-9_-]{32,}/gu, REDACTED);
}

/**
 * Redact a value that has no shape of its own, by where it sits: a Cookie or API-key
 * header, an environment variable whose name ends in a secret word, a command-line flag,
 * a URL query token or a secret field in embedded JSON. $VARIABLES and <placeholders>
 * stay readable.
 */
function redactNamedValues(text: string): string {
  return text
    // A cookie header whole: later pairs carry values too.
    .replace(/(\b(?:set-)?cookie[ \t]*:[ \t]*)(?!\[REDACTED\])[^\s"][^\r\n"]*/giu, `$1${REDACTED}`)
    // An API-key header, its scheme word with it.
    .replace(API_KEY_HEADER, `$1${REDACTED}`)
    // GITHUB_TOKEN=, AWS_SECRET_ACCESS_KEY=, but not MAX_TOKENS= or TOKEN_URL=.
    .replace(/\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?|API_?KEYS?|ACCESS_KEY|PRIVATE_KEY)(?:_(?:KEY|ID|VALUE|JSON|B64|BASE64))?=)(?!["']?(?:\[REDACTED\]|[$<])|(?:\d+|true|false)(?![^\s;,&}"']))("[^"]*"|'[^']*'|[^\s;,&}"']+)/gu, `$1${REDACTED}`)
    // A flag's value on the line after a backslash, unless it is a name such as password:.
    .replace(CONTINUED_FLAG_VALUE, (match: string, flag: string, value: string, at: number, whole: string) =>
      (namesNext(value, whole, at + match.length) ? match : `${flag}${REDACTED}`))
    // --token X, --api-key=X, --client-secret X.
    .replace(/((?<![A-Za-z0-9-])--?(?:[a-z0-9]+-)*(?:token|api-?key|secret|password|passwd|credential)(?:=|[ \t]+))(?![-<\[$]|["']?\[REDACTED\]|[A-Z][A-Z_]*(?![A-Za-z0-9]))("[^"]*"|'[^']*'|[^\s;]+)/gu, `$1${REDACTED}`)
    .replace(/([?&](?:access_token|refresh_token|id_token|token|api_key|apikey|client_secret)=)(?!\[REDACTED\])[^&#\s"']+/giu, `$1${REDACTED}`)
    .replace(/("(?:api_?key|access_?token|refresh_?token|id_?token|auth_?token|client_?secret|password|secret|token)"\s*:\s*")(?!\[REDACTED\]|[$<])[^"]+(?=")/giu, `$1${REDACTED}`);
}

/**
 * SSHPASS, *_PASSPHRASE and REDISCLI_AUTH are passwords, digits included. This runs after the
 * older rules: taken first, such a value can be the name one of them reads the next word by.
 */
function redactPasswords(text: string): string {
  return text.replace(/\b([A-Z0-9_]*(?:PASSPHRASE|SSHPASS|REDISCLI_AUTH)=)(?!["']?(?:\[REDACTED\]|[$<]))("[^"\n]*"|'[^'\n]*'|(?:\\[^\r\nnrt]|[^\s;,&|()<>}"'`\\])+)/gu, (match: string, name: string, value: string, at: number, whole: string) =>
    (labelApart(value, whole, at + match.length) || (!/^["']/.test(value) && (value.startsWith("-") || NAMES_NEXT.test(value))) ? match : `${name}${REDACTED}`));
}

/**
 * Text with its credentials redacted: shapes, known positions, and the value after any
 * secret-named key.
 */
export function redactText(text: string): string {
  return redactVendorKeys(redactPasswords(redactNamedValues(redactCredentials(text))
    .replace(/((?:api[_-]?key|token|secret|password|credential|authorization|cookie)\s*[:=]\s*)(?!(?:(?:Basic|Bearer|token|apikey|api-key|oauth)\s+)?\[REDACTED\])[^\s,}\"]+/gi, "$1[REDACTED]")
    .replace(/((?:["']?)(?:api[_-]?key|token|secret|password|credential|authorization|cookie)(?:["']?\s*[:=]\s*))(?!["']?(?:(?:Basic|Bearer|token|apikey|api-key|oauth)\s+)?\[REDACTED\])(["'][^"']*["']|[^,}\s]+)/gi, "$1[REDACTED]")));
}

/**
 * Command output for a report: escape codes removed, credentials redacted, and the last 20
 * non-empty lines kept, at most `maxLength` characters.
 */
export function safeDetail(value: unknown, maxLength = 5_000): string {
  const cleaned = redactText(String(value ?? "").replace(/\u001b\[[0-?]*[ -\/]*[@-~]/g, ""));
  return cleaned.split(/\r?\n/).filter(Boolean).slice(-20).join("\n").slice(0, maxLength);
}

export const SENSITIVE_KEY =/api[._-]?key|(?:access|refresh|auth|gateway|remote)?[._-]?token$|(?:^|[._-])token(?:$|[._-])|secret|password|credential|cookie|session[._-]?key|private[._-]?key|authorization|oauth|auth$/i;

/** Redact secret-bearing object fields before returning probe payloads. */
export function redactSecrets(value: unknown, keepProse = false): unknown {
  if (Array.isArray(value)) return value.map((child) => redactSecrets(child, keepProse));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, SENSITIVE_KEY.test(key) ? "<redacted>" : redactSecrets(child, keepProse)]));
  }
  if (typeof value === "string") return redactVendorKeys(redactPasswords(redactNamedValues(redactCredentials(value, keepProse))));
  return value;
}

// A long run of mixed case and digits in a URL path is a token, not a name.
export const TOKEN_RUN = /^(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{16,}$/;
// In an endpoint's path, so is a longer run of letters and digits, as a hex key is, and a UUID.
const LONG_KEY = /^(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]{24,}$/;
const UUID = /[\dA-Fa-f]{8}-(?:[\dA-Fa-f]{4}-){3}[\dA-Fa-f]{12}/;
// What stands before the path of an address a message quotes with an ordinary @ in it: a dotted
// name, localhost or an IPv6 address in brackets, and a port.
const PLAIN_HOST = /^(?:localhost|\[[\dA-Fa-f:.]+\]|(?:[\w-]+\.)+[\w-]+)(?::\d+)?$/;
// An address inside other text. It ends at ASCII whitespace or a character fetch escapes in a
// user name or password. The scheme needs no word before it (a colour code or _ can stand there)
// and is bounded, so a long run of letters costs no more than its length.
const URL_IN_TEXT = /[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^\t\n\v\f\r "<>`]+/g;
// What can close a sentence or a bracket round an address. None ends what maskUrl writes.
const AFTER_URL = ").,;:'}";

/** The scheme with its ://, what comes before the first / \ ? or # (fetch reads \ as /), and the rest. */
const urlParts = (url: string): string[] => /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)?([^/\\?#]*)([\s\S]*)$/.exec(url)!.slice(1).map((part) => part ?? "");

/**
 * Whether an @ comes after an address's host, as when a password or token holds a bare / \ ? or #:
 * what reads as the host is then part of a secret, and no part can be told from another. An
 * address that has such an @ for another reason is taken the same way.
 */
export function cutShort(url: string): boolean {
  return urlParts(url)[2].includes("@");
}

/** Why a probe leaves such an address alone: asking could send part of a password to a name server. */
export const CUT_SHORT = "not asked: an @ comes after the host, as when a user name or password holds a bare / ? # or backslash (percent-encode those, or write an @ in a path as %40)";

/** Whether the @ in an address quoted by a message belongs to a path: a file's, or a scoped package's after a plain host. */
function ordinaryAt(url: string): boolean {
  const [scheme, authority, tail] = urlParts(url);
  return /file:\/\/$/i.test(scheme) || (PLAIN_HOST.test(authority) && !/[^/]@/.test(tail));
}

/** Whether a part of a path holds a key or a token rather than a name. */
function holdsKey(part: string): boolean {
  const said = part.replace(/%([0-7][\dA-Fa-f])/g, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)));
  return UUID.test(said) || said.split(/[^A-Za-z0-9]+/).some((run) => TOKEN_RUN.test(run) || LONG_KEY.test(run));
}

// A query pair keeps its name. One with no =, or nothing but = after the first, is all value.
function hiddenPair(pair: string): string {
  const named = pair.indexOf("=") + 1;
  return /^=*$/.test(pair.slice(named)) ? REDACTED : `${pair.slice(0, named)}${REDACTED}`;
}

/** `url` with its secrets hidden, or all of it after the scheme. */
function masked(url: string, hideAll: boolean): string {
  const [scheme, authority, tail] = urlParts(url);
  if (hideAll) return `${scheme}${REDACTED}`;
  const at = authority.lastIndexOf("@");
  const host = at < 0 ? authority : `${REDACTED}@${authority.slice(at + 1)}`;
  const [, path, query, fragment] = /^([^?#]*)(\?[^#]*)?(#[\s\S]*)?$/.exec(tail)!;
  const shownPath = path.split("/").map((part) => (holdsKey(part) ? REDACTED : part)).join("/");
  const shownQuery = query === undefined ? "" : `?${query.slice(1).split("&").map((pair) => (pair ? hiddenPair(pair) : pair)).join("&")}`;
  return `${scheme}${host}${shownPath}${shownQuery}${fragment === undefined ? "" : `#${REDACTED}`}`;
}

/**
 * An address as it may be printed or recorded: no user name or password, no query value, no
 * fragment and nothing in its path that has the shape of a key. A short key in a path reads as a
 * name and stays. For a value known to be an address, such as a configured endpoint, so it takes
 * one with no scheme too. scripts/url_mask.rb has the same rules.
 */
export const maskUrl = (url: string): string => masked(url, cutShort(url));

/** `text` with every address in it masked. One with an ordinary @ in its path keeps the path. */
export function maskUrlsIn(text: string): string {
  return text.replace(URL_IN_TEXT, (found) => {
    let end = found.length;
    while (AFTER_URL.includes(found[end - 1])) end -= 1;
    const url = found.slice(0, end);
    return `${masked(url, cutShort(url) && !ordinaryAt(url))}${found.slice(end)}`;
  });
}

export function parsePayload(output: string): unknown {
  try {
    const parsed = JSON.parse(output);
    return parsed && (typeof parsed === "object" || Array.isArray(parsed)) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function sha256(filePath: string): string {
  return createHash("sha256").update(readFileSync(absolutePath(filePath))).digest("hex");
}

export function isoNow(): string {
  return new Date().toISOString();
}

export function relPath(filePath: string): string {
  return relative(ROOT, absolutePath(filePath));
}

export function contentType(filePath: string): string {
  return {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".ts": "text/plain; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".md": "text/markdown; charset=utf-8",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
  }[extname(filePath).toLowerCase()] || "application/octet-stream";
}

/** Whether candidate is base or inside it once symbolic links are resolved. Both must exist. */
export function realPathWithin(base: string, candidate: string): boolean {
  try {
    return childWithin(realpathSync(base), realpathSync(candidate), sep);
  } catch {
    return false;
  }
}

export function safeChildPath(root: string, requestPath: string): string | null {
  const base = resolve(root);
  const candidate = resolve(base, requestPath.replace(/^\/+/, ""));
  if (!childWithin(base, candidate, sep)) return null;
  // A symbolic link under the root can lead outside it, so a path that exists
  // must also be inside the root once links are resolved.
  if (!existsSync(candidate)) return candidate;
  return realPathWithin(base, candidate) ? candidate : null;
}

export function legacyScript(script: string, args: string[] = [], timeoutMs = 60_000, cwd = ROOT): CommandResult {
  const ruby = commandPath("ruby") || "ruby";
  return runCommand(ruby, [join(ROOT, "scripts", script), ...args], { cwd, timeoutMs });
}

export function legacyScriptAsync(script: string, args: string[] = [], timeoutMs = 60_000): Promise<CommandResult> {
  const ruby = commandPath("ruby") || "ruby";
  return runCommandAsync(ruby, [join(ROOT, "scripts", script), ...args], { timeoutMs });
}

// Arguments for `node` that run this control plane again. A checkout and the Homebrew
// install run the TypeScript directly; an npm install has no src/ and ships the compiled
// dist/ instead, because Node will not strip types under node_modules.
export function selfInvocation(args: string[]): string[] {
  const source = join(ROOT, "src", "cli.ts");
  if (existsSync(source)) return ["--experimental-strip-types", "--no-warnings", source, ...args];
  return ["--no-warnings", join(ROOT, "dist", "cli.js"), ...args];
}

export function outputResult(result: CommandResult): number {
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  return result.exitCode ?? 1;
}

export function parseArgs(args: string[]): { positional: string[]; flags: Set<string>; values: Map<string, string> } {
  const positional: string[] = [];
  const flags = new Set<string>();
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (!value.startsWith("--")) {
      positional.push(value);
      continue;
    }
    const equals = value.indexOf("=");
    if (equals >= 0) {
      values.set(value.slice(0, equals), value.slice(equals + 1));
      continue;
    }
    const key = value;
    const next = args[index + 1];
    if (next && !next.startsWith("--")) {
      values.set(key, next);
      index += 1;
    } else {
      flags.add(key);
    }
  }
  return { positional, flags, values };
}

export function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
