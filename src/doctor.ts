import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  HOME,
  ROOT,
  commandPath,
  directoryExists,
  expandPath,
  fileExists,
  hermesMetadataCommand,
  isoNow,
  CUT_SHORT,
  cutShort,
  maskUrl,
  maskUrlsIn,
  platformName,
  readJson,
  readYaml,
  runCommand,
  runCommandAsync,
  type CommandResult,
} from "./core.ts";
import { machineProfile } from "./operations.ts";

type Check = { id: string; status: "ok" | "warn" | "error" | "info"; detail: string; [key: string]: unknown };

function add(checks: Check[], id: string, status: Check["status"], detail: string, extra: Record<string, unknown> = {}): void {
  checks.push({ id, status, detail, ...extra });
}

/**
 * For every Git command doctor runs: they only read, so they must not take index.lock or
 * rewrite .git/index (a refresh that `git status` does when it can) while someone works there.
 */
const READ_ONLY_GIT = { GIT_OPTIONAL_LOCKS: "0" };

function commandVersionText(command: string): string | null {
  const probe: [string, string[]] | null = command === "hermes"
    ? hermesMetadataCommand(process.env.AGENT_CONFIGS_HERMES_BIN?.trim() || commandPath("hermes"))
    // Same entry point as conformance: an older npm CLI on PATH can reject the desktop config.
    : command === "openclaw"
      ? [join(ROOT, "bin", "openclaw-runtime"), ["--version"]]
      : [command, ["--version"]];
  if (!probe) return null;
  const result = runCommand(probe[0], probe[1], { timeoutMs: command === "openclaw" ? 10_000 : 2_500, ...(command === "git" ? { env: READ_ONLY_GIT } : {}) });
  return result.exitCode === 0 ? result.stdout.split(/\r?\n/).find((line) => line.trim())?.trim() || null : null;
}

function localProfileEndpoint(name: string): string {
  const profile = machineProfile();
  if (!fileExists(profile)) return "";
  try {
    const config = readYaml<any>(profile) || {};
    return String(config.endpoints?.[name] || config.services?.[name] || "");
  } catch {
    return "";
  }
}

type HttpProbe = { status: number | string; path: string; attempts: number; durationMs: number };

const HTTP_TIMEOUT_MS = 3_500;

/**
 * Why a request got no answer. fetch rejects with "fetch failed" and keeps the reason in
 * error.cause: a code (ECONNREFUSED, ENOTFOUND, a certificate's) and a message. A name with
 * more than one address fails with an AggregateError that holds one error for each.
 */
export function unreachableReason(error: unknown, timeoutMs: number = HTTP_TIMEOUT_MS): string {
  if (error instanceof Error && error.name === "AbortError") return `no answer within ${timeoutMs}ms`;
  const cause = error instanceof Error ? error.cause : undefined;
  const reasons = (cause instanceof AggregateError && cause.errors.length > 0 ? cause.errors : [cause]).filter((reason): reason is Error => reason instanceof Error);
  const said = [...new Set(reasons.map((reason) => {
    const code = (reason as NodeJS.ErrnoException).code;
    return code && !reason.message.includes(code) ? `${code}: ${reason.message || "no message"}` : reason.message || code || "";
  }).filter(Boolean))];
  // A message can quote the address: fetch's does when the URL holds a user name or password.
  if (said.length > 0) return maskUrlsIn(said.join("; "));
  return maskUrlsIn(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
}

/** "HTTP 200", or why there was no answer. */
const answer = (probe: HttpProbe | null): string => (typeof probe?.status === "number" ? `HTTP ${probe.status}` : String(probe?.status));

async function httpStatus(base: string, paths: string | string[], headers: Record<string, string> = {}): Promise<HttpProbe> {
  const candidates = Array.isArray(paths) ? paths : [paths];
  const startedAt = Date.now();
  let attempts = 0;
  let last: HttpProbe = { status: "unreachable", path: candidates.at(-1) || "", attempts: 0, durationMs: 0 };
  if (cutShort(base)) return { ...last, status: CUT_SHORT };

  for (const path of candidates) {
    for (let retry = 0; retry < 2; retry += 1) {
      attempts += 1;
      try {
        const url = new URL(path.replace(/^\//, ""), `${base.replace(/\/$/, "")}/`);
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
        try {
          const response = await fetch(url, { headers, signal: controller.signal });
          last = { status: response.status, path, attempts, durationMs: Date.now() - startedAt };
          // A local service can expose /health while an appliance exposes
          // /api/health. Try the next documented candidate on a clean 404.
          if (response.status === 404 && path !== candidates.at(-1)) break;
          // Retry transient gateway/service startup responses once, but do not
          // retry authentication or configuration failures.
          if ([408, 429, 500, 502, 503, 504].includes(response.status) && retry === 0) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            continue;
          }
          return last;
        } finally {
          clearTimeout(timeout);
        }
      } catch (error) {
        last = { status: `unreachable: ${unreachableReason(error)}`, path, attempts, durationMs: Date.now() - startedAt };
        if (retry === 0) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          continue;
        }
      }
    }
  }
  return last;
}

/**
 * Run a secret store's command line. 1Password's asks questions on the controlling terminal:
 * with no account added it paints "Do you want to add an account manually now?" there and
 * waits for the answer, over whatever else that terminal shows. A person at the keyboard keeps
 * their terminal, which unlocking 1Password may be tied to. Anyone else (the console, a
 * backup) gets a child in a session of its own, with no terminal to write on or read from.
 */
async function probe(terminal: boolean, command: string, args: string[], timeoutMs: number): Promise<CommandResult> {
  return terminal ? runCommand(command, args, { timeoutMs }) : runCommandAsync(command, args, { timeoutMs });
}

let cachedOnePasswordItems: Promise<Set<string> | null> | undefined;

function onePasswordItems(terminal: boolean): Promise<Set<string> | null> {
  return cachedOnePasswordItems ??= listOnePasswordItems(terminal);
}

async function listOnePasswordItems(terminal: boolean): Promise<Set<string> | null> {
  if (process.env.AGENT_CONFIGS_SECRET_BACKEND === "native") return null;
  const binary = process.env.AGENT_CONFIGS_OP_BINARY || "op";
  if (!commandPath(binary)) return null;
  const vault = process.env.AGENT_CONFIGS_OP_VAULT || "Agent Configs";
  const items = await probe(terminal, binary, ["item", "list", "--vault", vault, "--format=json"], 3_000);
  if (items.exitCode !== 0) return null;
  try {
    const parsed = JSON.parse(items.stdout);
    return Array.isArray(parsed) ? new Set(parsed.flatMap((item) => [item.title, item.id].filter(Boolean))) : null;
  } catch {
    return null;
  }
}

async function secretPresence(provider: string, terminal: boolean, onePassword: boolean): Promise<"1Password" | "native migration store" | "not set"> {
  if (onePassword && (await onePasswordItems(terminal))?.has(`agent-configs-${provider}`)) return "1Password";
  if (platformName() === "macos" && commandPath("security")) {
    const result = await probe(terminal, "security", ["find-generic-password", "-a", process.env.USER || "", "-s", `agent-configs/${provider}`], 2_500);
    if (result.exitCode === 0) return "native migration store";
  }
  if (platformName() === "linux" && commandPath("secret-tool")) {
    const result = await probe(terminal, "secret-tool", ["lookup", "service", `agent-configs/${provider}`, "account", process.env.USER || ""], 2_500);
    if (result.exitCode === 0) return "native migration store";
  }
  return "not set";
}

function configPaths(): Record<string, string> {
  return {
    hermes: join(HOME, ".hermes", "config.yaml"),
    openclaw: join(HOME, ".openclaw", "openclaw.json"),
    claude: join(HOME, ".claude"),
    chatgpt: join(HOME, "Library", "Application Support", "com.openai.chat"),
    codex: join(HOME, ".codex"),
    gemini: join(HOME, ".gemini"),
    copilot: join(HOME, ".copilot"),
    opencode: join(HOME, ".config", "opencode"),
    ollama: join(HOME, ".ollama"),
    "aider-desk": join(HOME, "Library", "Application Support", "aider-desk"),
    antigravity: join(HOME, ".gemini", "antigravity"),
    pi: join(HOME, ".pi"),
  };
}

function workspaceCheck(checks: Check[]): void {
  const manifestPath = join(ROOT, "repos", "companionintelligence.yaml");
  try {
    const manifest = readYaml<any>(manifestPath);
    const profilePath = machineProfile();
    const profile = fileExists(profilePath) ? readYaml<any>(profilePath) : {};
    const ciRoot = process.env.CI_ROOT || expandPath(profile?.paths?.ci_root || join(HOME, "devel", "ci"));
    const overrides: Record<string, string> = { "Companion-Hub": "companion_hub", "Companion-Memory": "companion_memory", "CI-Engineering": "ci_engineering" };
    let present = 0;
    let dirty = 0;
    let missing = 0;
    for (const repo of manifest.repositories || []) {
      const path = overrides[repo.name] && profile?.paths?.[overrides[repo.name]]
        ? expandPath(profile.paths[overrides[repo.name]], ciRoot)
        : expandPath(repo.local_path, ciRoot);
      if (!directoryExists(join(path, ".git"))) {
        missing += 1;
        continue;
      }
      present += 1;
      const status = runCommand("git", ["-C", path, "status", "--porcelain"], { timeoutMs: 5_000, env: READ_ONLY_GIT });
      if (status.exitCode === 0 && status.stdout.trim()) dirty += 1;
    }
    add(checks, "workspace.repositories", dirty === 0 ? "ok" : "warn", `${present} present, ${dirty} dirty, ${missing} missing`);
  } catch (error) {
    add(checks, "workspace.repositories", "error", `manifest could not be read: ${String(error)}`);
  }
}

/**
 * `terminal`: a person is at this process's keyboard to answer what a secret store asks.
 * `onePassword`: ask 1Password's command line too. It can show 1Password's unlock prompt, so it
 * is asked only on request (`agentctl doctor --1password`).
 *
 * `print: false` returns the report without writing it, for a caller that shows it itself.
 */
export async function doctor(options: { json?: boolean; strict?: boolean; terminal?: boolean; onePassword?: boolean; print?: boolean } = {}): Promise<{ exitCode: number; result: any }> {
  const checks: Check[] = [];
  const terminal = options.terminal === true;
  const askOnePassword = options.onePassword === true;
  const required = ["node", "npm", "git", "rg"];
  for (const command of required) {
    const path = commandPath(command);
    add(checks, `command.${command}`, path ? "ok" : "error", path ? `${commandVersionText(command) || "installed"} — ${path}` : "not installed");
  }
  const compatibility = commandPath("ruby");
  add(checks, "command.ruby-legacy", compatibility ? "info" : "warn", compatibility ? "available for legacy compatibility scripts" : "not installed; specialized legacy commands unavailable");

  const optional = ["code", "hermes", "openclaw", "claude", "codex", "gemini", "copilot", "opencode", "ollama", "wrangler", "cihub", "tailscale", "npx", "pnpm", "yarn", "docker"];
  for (const command of optional) {
    const path = commandPath(command);
    // OpenClaw's version comes from the runtime selector, so name that rather than the PATH entry.
    const source = command === "openclaw" ? "bin/openclaw-runtime" : path;
    add(checks, `command.${command}`, path ? "ok" : "warn", path ? `${commandVersionText(command) || "installed"} — ${source}` : "not installed on this machine");
  }

  const installs = [...new Set((process.env.PATH || "").split(delimiter).filter(Boolean).map((dir) => join(dir, "openclaw")))].filter((path) => existsSync(path));
  if (installs.length > 1) add(checks, "command.openclaw.shadowed", "warn", `${installs.length} openclaw installs on PATH (${installs.join(", ")}); remove the stale ones`);

  for (const [name, path] of Object.entries(configPaths())) add(checks, `config.${name}`, existsSync(path) ? "ok" : "warn", existsSync(path) ? "present" : "missing");

  const op = commandPath(process.env.AGENT_CONFIGS_OP_BINARY || "op");
  if (!op) add(checks, "credential-backend.onepassword", "warn", "1Password CLI is not installed");
  else if (!askOnePassword) add(checks, "credential-backend.onepassword", "info", "1Password CLI installed; not asked, because it can show 1Password's unlock prompt. `agentctl doctor --1password` asks it and looks for the credentials there");
  else {
    const vault = await probe(terminal, op, ["vault", "list", "--format=json"], 3_000);
    add(checks, "credential-backend.onepassword", vault.exitCode === 0 ? "ok" : "warn", vault.exitCode === 0 ? "1Password CLI authenticated; values are never printed" : "1Password CLI installed but not authenticated");
  }

  // A credential that may be in the 1Password vault no one asked is not missing.
  const unasked = Boolean(op) && !askOnePassword && process.env.AGENT_CONFIGS_SECRET_BACKEND !== "native";
  for (const provider of ["anthropic", "openai", "openrouter", "ollama", "omlx", "companion-hub", "companion-memory", "companion-memory-cli", "cloudflare"]) {
    const source = await secretPresence(provider, terminal, askOnePassword);
    if (source === "not set" && unasked) add(checks, `credential.${provider}`, "info", "not in the native migration store; 1Password was not asked (`agentctl doctor --1password` asks it)");
    else add(checks, `credential.${provider}`, source === "1Password" ? "ok" : "warn", source === "not set" ? "not set; values are never printed" : `present in ${source}`);
  }

  try {
    for (const relative of ["providers/providers.yaml", "providers/onepassword.yaml", "integrations/mcp/registry.yaml", "integrations/capability-bundles.yaml", "integrations/harnesses.yaml", "integrations/providers/routing.yaml", "integrations/providers/fallbacks.yaml", "integrations/deployment-targets.yaml", "integrations/fleet/targets.yaml", "repos/companionintelligence.yaml", "repos/workspace.yaml"]) readYaml(join(ROOT, relative));
    for (const relative of ["integrations/vscode/settings.json.example", "integrations/vscode/mcp.json.example"]) readJson(join(ROOT, relative));
    add(checks, "store.manifests", "ok", "YAML and JSON templates parse");
  } catch (error) {
    add(checks, "store.manifests", "error", `parse failure: ${String(error)}`);
  }

  const ollama = (process.env.OLLAMA_HOST || "http://127.0.0.1:11434").replace(/\/v1$/, "");
  const omlx = (process.env.OMLX_BASE_URL || "http://127.0.0.1:8000").replace(/\/v1$/, "");
  const omniroute = process.env.OMNIROUTE_BASE_URL || "http://127.0.0.1:20128";
  const ollamaCode = await httpStatus(ollama, "/api/tags");
  add(checks, "runtime.ollama", ollamaCode.status === 200 ? "ok" : "warn", `${ollamaCode.path} ${answer(ollamaCode)} (${ollamaCode.attempts} attempts, ${ollamaCode.durationMs}ms)`);
  const omlxCode = await httpStatus(omlx, "/v1/models");
  add(checks, "runtime.omlx", omlxCode.status === 200 ? "ok" : "warn", omlxCode.status === 401 ? `${omlxCode.path} HTTP 401; local oMLX endpoint is reachable but needs its access key` : `${omlxCode.path} ${answer(omlxCode)} (${omlxCode.attempts} attempts, ${omlxCode.durationMs}ms)`);
  let gatewayHost = "";
  try { gatewayHost = new URL(omniroute).hostname; } catch { /* handled below */ }
  // What reads as the host of a cut-short address is part of a password, so it is not named.
  if (cutShort(omniroute)) add(checks, "runtime.omniroute.binding", "warn", CUT_SHORT);
  else add(checks, "runtime.omniroute.binding", ["127.0.0.1", "localhost"].includes(gatewayHost) ? "ok" : "error", gatewayHost ? `bound to ${gatewayHost}` : "invalid endpoint");
  const gatewayCode = await httpStatus(omniroute, "/v1/models");
  add(checks, "runtime.omniroute.models", gatewayCode.status === 200 ? "ok" : "warn", gatewayCode.status === 401 ? `${gatewayCode.path} HTTP 401; gateway is protected and needs its access key` : `${gatewayCode.path} ${answer(gatewayCode)} (${gatewayCode.attempts} attempts, ${gatewayCode.durationMs}ms)`);

  // CI_SERVER_URL is the Memory CLI convention. Do not use it as a Hub
  // fallback or a healthy Memory API can be misreported as a healthy Hub.
  const hub = process.env.COMPANION_HUB_BASE_URL || localProfileEndpoint("companion_hub") || "http://127.0.0.1:5002";
  const hubCode = hub ? await httpStatus(hub, ["/api/health", "/health"]) : null;
  add(checks, "runtime.companion-hub", hubCode?.status === 200 ? "ok" : "warn", `${hubCode?.path} ${answer(hubCode)} (${hubCode?.attempts} attempts, ${hubCode?.durationMs}ms); endpoint ${maskUrl(hub)}`);
  const memory = process.env.COMPANION_MEMORY_BASE_URL || localProfileEndpoint("companion_memory") || process.env.CI_SERVER_URL || "http://127.0.0.1:3030";
  const memoryCode = memory ? await httpStatus(memory, ["/api/health", "/health"]) : null;
  add(checks, "runtime.companion-memory", memoryCode?.status === 200 ? "ok" : "warn", `${memoryCode?.path} ${answer(memoryCode)} (${memoryCode?.attempts} attempts, ${memoryCode?.durationMs}ms); endpoint ${maskUrl(memory)}`);
  workspaceCheck(checks);

  const summary = Object.fromEntries(["ok", "warn", "error", "info"].map((status) => [status, checks.filter((check) => check.status === status).length]));
  const result = { schema_version: 1, generated_at: isoNow(), summary, checks };
  if (options.print === false) {
    // Nothing to write.
  } else if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else {
    console.log("CI Agent Sync doctor");
    for (const check of checks) console.log(`${check.status === "ok" ? "✓" : check.status === "error" ? "✗" : check.status === "info" ? "·" : "!"} ${check.id}: ${check.detail}`);
    console.log(`Summary: ${summary.ok} ok, ${summary.warn} warnings, ${summary.error} errors`);
  }
  const exitCode = summary.error > 0 || (options.strict && summary.warn > 0) ? 1 : 0;
  return { exitCode, result };
}
