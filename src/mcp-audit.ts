import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { SENSITIVE_KEY, redactText } from "./core.ts";
import { configKind, stripJsonc } from "./redact-config.ts";
import { harnessConfigs } from "./harness-configs.ts";

type Config = Record<string, unknown>;
type Source = { harness: string; scope: string; path: string; keys: string[]; workspace?: string };
type Expected = { transport?: string; command?: string; args?: string[]; url?: string };

function object(value: unknown): Config | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Config : undefined;
}

function directories(path: string) {
  try {
    return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
}

function sources(home: string, repo: string, env: NodeJS.ProcessEnv): Source[] {
  const user = (harness: string, path: string, ...keys: string[]): Source =>
    ({ harness, scope: "user", path, keys });
  const project = (harness: string, path: string, ...keys: string[]): Source =>
    ({ harness, scope: "workspace", path: join(repo, path), keys });
  const configHome = env.XDG_CONFIG_HOME || join(home, ".config");
  const vscode = process.platform === "darwin"
    ? join(home, "Library/Application Support/Code/User") : join(configHome, "Code/User");
  const hermes = env.HERMES_HOME || join(home, ".hermes");
  const profiles = join(hermes, "profiles");
  const sourceList = [
    ...harnessConfigs(home, env, repo).filter((config) => config.mcp.length).map((config) => ({
      harness: config.harness, scope: config.scope === "project" ? "workspace" : "user",
      path: join(config.root, config.file), keys: config.mcp,
    })),
    user("claude-desktop", join(home, "Library/Application Support/Claude/claude_desktop_config.json"), "mcpServers"),
    user("vscode", join(vscode, "mcp.json"), "servers"),
    ...directories(join(vscode, "profiles")).map((name) =>
      ({ ...user("vscode", join(vscode, "profiles", name, "mcp.json"), "servers"), scope: "profile" })),
    project("vscode", ".vscode/mcp.json", "servers"),
    user("copilot", join(env.COPILOT_HOME || join(home, ".copilot"), "mcp-config.json"), "mcpServers"),
    user("cursor", join(home, ".cursor/mcp.json"), "mcpServers"),
    project("cursor", ".cursor/mcp.json", "mcpServers"),
    user("aider-desk", join(home, "Library/Application Support/aider-desk/mcp-servers.json"), "mcpServers"),
    user("gemini", join(home, ".gemini/settings.json"), "mcpServers"),
    project("gemini", ".gemini/settings.json", "mcpServers"),
    user("antigravity", join(home, ".gemini/antigravity-ide/mcp_config.json"), "mcpServers"),
    user("antigravity", join(home, ".gemini/antigravity/mcp_config.json"), "mcpServers"),
    user("openclaw", env.OPENCLAW_CONFIG_PATH || join(home, ".openclaw/openclaw.json"), "mcp", "servers"),
    user("hermes", join(hermes, "config.yaml"), "mcp_servers"),
    ...directories(profiles).map((name) =>
      ({ ...user("hermes", join(profiles, name, "config.yaml"), "mcp_servers"), scope: "profile" })),
  ];
  return sourceList;
}

const reference = /^(?:(?:Bearer|Basic|token)\s+)?(?:\$\{[^{}]+\}|\$[A-Za-z_][\w]*|\{env:[\w]+\}|op:\/\/[^\s]+|<[^<>]+>)$/i;

function credentials(entry: Config) {
  return ["env", "environment", "headers", "http_headers"].reduce((count, key) => {
    const entries = Object.entries(object(entry[key]) ?? {});
    return count + entries.filter(([name, value]) => typeof value === "string" && value &&
      (SENSITIVE_KEY.test(name) || /(?:^|_)(?:KEY|PAT|PASS|PWD)$/.test(name)) && !reference.test(value.trim())).length;
  }, 0);
}

function expand(text: string, env: NodeJS.ProcessEnv): string | undefined {
  const expanded = text.replace(/\$\{([A-Za-z_]\w*)(?::-(.*?))?\}/g, (match, name, fallback) => env[name] || fallback || match);
  return /\$\{|\{env:/.test(expanded) ? undefined : expanded;
}

function entryAudit(name: string, entry: Config, expected: Expected | undefined, env: NodeJS.ProcessEnv) {
  const url = typeof entry.url === "string" ? entry.url.trim() : "";
  const typedCommand = Array.isArray(entry.command) ? entry.command : [entry.command, ...(Array.isArray(entry.args) ? entry.args : [])];
  const transport = url ? "http" : typeof typedCommand[0] === "string" ? "stdio" : "unknown";
  const enabled = entry.enabled !== false && entry.disabled !== true;
  let drift: "outside-registry" | "matches" | "changed" | "unresolved" = "outside-registry";
  if (expected) {
    const wanted = expected.url ? "http" : expected.command ? "stdio" : "unknown";
    const pair = wanted === "http"
      ? [[url, expected.url ?? ""]]
      : [
          [String(typedCommand[0] ?? ""), expected.command ?? ""],
          ...Array.from({ length: Math.max(typedCommand.length - 1, expected.args?.length ?? 0) },
            (_, index) => [String(typedCommand[index + 1] ?? ""), expected.args?.[index] ?? ""]),
        ];
    const comparisons = pair.map(([local, reviewed]) => {
      if (local === reviewed) return true;
      const a = expand(local, env);
      const b = expand(reviewed, env);
      return a === undefined || b === undefined ? null : a === b;
    });
    drift = wanted !== transport || comparisons.includes(false) ? "changed" : comparisons.includes(null) ? "unresolved" : "matches";
  }
  return { server: redactText(name), enabled, transport, drift, inline_credentials: credentials(entry) };
}

export function auditMcpConfigs(options: {
  home: string; repo: string; registry: Record<string, Expected>; env: NodeJS.ProcessEnv;
}) {
  const { home, repo, registry, env } = options;
  const documents = new Map<string, { status: string; document?: Config }>();
  function config(path: string) {
    let parsed = documents.get(path);
    if (!parsed) {
      try {
        const raw = readFileSync(path, "utf8");
        const kind = configKind(path);
        const value: unknown = kind === "toml" ? parseToml(raw) : kind === "yaml" ? parseYaml(raw) : JSON.parse(stripJsonc(raw));
        const document = object(value);
        parsed = document ? { status: "read", document } : { status: "invalid" };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        parsed = { status: code === "ENOENT" ? "absent" : code ? "unreadable" : "invalid" };
      }
      documents.set(path, parsed);
    }
    return parsed;
  }

  const configured = sources(home, repo, env);
  const claude = configured.find((source) => source.harness === "claude" && source.scope === "user")!.path;
  const projects = object(config(claude).document?.projects);
  for (const [workspace, settings] of Object.entries(projects ?? {})) {
    if (!Object.keys(object(object(settings)?.mcpServers) ?? {}).length) continue;
    configured.push({ harness: "claude", scope: "workspace-local", path: claude, keys: ["projects", workspace, "mcpServers"], workspace });
  }
  const disabledProjects = object(projects?.[repo])?.disabledMcpjsonServers;
  return configured.map(({ harness, scope, path, keys, workspace }) => {
    const parsed = config(path);
    const block = keys.reduce<unknown>((value, key) => object(value)?.[key], parsed.document);
    const entries = Object.entries(object(block) ?? {}).flatMap(([name, value]) => {
      const entry = object(value);
      if (!entry) return [];
      const audited = entryAudit(name, entry, Object.hasOwn(registry, name) ? registry[name] : undefined, env);
      if (harness === "claude" && scope === "workspace" && Array.isArray(disabledProjects) && disabledProjects.includes(name)) audited.enabled = false;
      return [audited];
    });
    return { harness, scope, path, ...(workspace ? { workspace } : {}), status: parsed.status === "read" && block !== undefined && !object(block) ? "invalid" : parsed.status, entries };
  });
}
