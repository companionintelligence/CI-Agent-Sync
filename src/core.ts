import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, cpSync, statSync } from "node:fs";
import { homedir, platform, tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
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
  return (parseYaml(readText(filePath)) || {}) as T;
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

export function runCommand(command: string, args: string[] = [], options: CommandOptions = {}): CommandResult {
  const startedAt = Date.now();
  try {
    const result = spawnSync(command, args, {
      cwd: options.cwd || ROOT,
      env: childEnv(options.env),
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
      env: childEnv(options.env),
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
  const result = spawnSync(command, args, { cwd, env: childEnv(), stdio: "inherit" });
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
 * Tokens. A secret without such a shape passes through, so this is best effort.
 */
export function redactCredentials(text: string): string {
  return text
    // A private key block as a whole; one cut off before its END line goes to the end.
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gu, REDACTED)
    // scheme://user:password@host keeps the scheme, the user and the host.
    .replace(/(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^\s:/?#@]*:)[^\s/?#]+(?=@)/gu, `$1${REDACTED}`)
    // A token alone in userinfo: long, with letters and digits, so git or deploy stay.
    .replace(/(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/)(?=[^\s:/?#@]*[0-9])(?=[^\s:/?#@]*[A-Za-z])[^\s:/?#@]{20,}(?=@)/gu, `$1${REDACTED}`)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/giu, `$1${REDACTED}`)
    .replace(/((?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:Basic|token|apikey|api-key|oauth)\s+)(?!\[REDACTED\])[^\s"',;]+/giu, `$1${REDACTED}`)
    .replace(/\b(Basic\s+)([A-Za-z0-9+/]+={0,2})(?![A-Za-z0-9+/=])/giu, (match: string, scheme: string, value: string) => (isBasicCredential(value) ? `${scheme}${REDACTED}` : match))
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,})/gu, REDACTED)
    .replace(/\b(?:xox[abeoprs]|xapp)-[A-Za-z0-9-]{10,}/gu, REDACTED)
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, REDACTED)
    .replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/gu, REDACTED)
    .replace(/\bAIza[0-9A-Za-z_-]{35}/gu, REDACTED)
    .replace(/\b(?:hf|npm)_[A-Za-z0-9]{30,}/gu, REDACTED)
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu, REDACTED)
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/gu, REDACTED);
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
    .replace(/((?:x-api-key|x-auth-token|api-key)[ \t]*:[ \t]*)(?!\[REDACTED\]|[$<])[^\s,;}"']+/giu, `$1${REDACTED}`)
    // GITHUB_TOKEN=, AWS_SECRET_ACCESS_KEY=, but not MAX_TOKENS= or TOKEN_URL=.
    .replace(/\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?|API_?KEYS?|ACCESS_KEY|PRIVATE_KEY)(?:_(?:KEY|ID|VALUE|JSON|B64|BASE64))?=)(?!["']?(?:\[REDACTED\]|[$<])|(?:\d+|true|false)(?![^\s;,&}"']))("[^"]*"|'[^']*'|[^\s;,&}"']+)/gu, `$1${REDACTED}`)
    // --token X, --api-key=X, --client-secret X.
    .replace(/((?<![A-Za-z0-9-])--?(?:[a-z0-9]+-)*(?:token|api-?key|secret|password|passwd|credential)(?:=|[ \t]+))(?![-<\[$]|["']?\[REDACTED\]|[A-Z][A-Z_]*(?![A-Za-z0-9]))("[^"]*"|'[^']*'|[^\s;]+)/gu, `$1${REDACTED}`)
    .replace(/([?&](?:access_token|refresh_token|id_token|token|api_key|apikey|client_secret)=)(?!\[REDACTED\])[^&#\s"']+/giu, `$1${REDACTED}`)
    .replace(/("(?:api_?key|access_?token|refresh_?token|id_?token|auth_?token|client_?secret|password|secret|token)"\s*:\s*")(?!\[REDACTED\]|[$<])[^"]+(?=")/giu, `$1${REDACTED}`);
}

/**
 * Text with its credentials redacted: shapes, known positions, and the value after any
 * secret-named key.
 */
export function redactText(text: string): string {
  return redactNamedValues(redactCredentials(text))
    .replace(/((?:api[_-]?key|token|secret|password|credential|authorization|cookie)\s*[:=]\s*)(?!(?:(?:Basic|Bearer|token|apikey|api-key|oauth)\s+)?\[REDACTED\])[^\s,}\"]+/gi, "$1[REDACTED]")
    .replace(/((?:["']?)(?:api[_-]?key|token|secret|password|credential|authorization|cookie)(?:["']?\s*[:=]\s*))(?!["']?(?:(?:Basic|Bearer|token|apikey|api-key|oauth)\s+)?\[REDACTED\])(["'][^"']*["']|[^,}\s]+)/gi, "$1[REDACTED]");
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
export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((child) => redactSecrets(child));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, SENSITIVE_KEY.test(key) ? "<redacted>" : redactSecrets(child)]));
  }
  if (typeof value === "string") return redactNamedValues(redactCredentials(value));
  return value;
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

export function legacyScript(script: string, args: string[] = [], timeoutMs = 60_000): CommandResult {
  const ruby = commandPath("ruby") || "ruby";
  return runCommand(ruby, [join(ROOT, "scripts", script), ...args], { timeoutMs });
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
    const [key, inline] = value.split("=", 2);
    if (inline !== undefined) {
      values.set(key, inline);
      continue;
    }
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
