// Compare the MCP servers a machine's bundles select with the servers named in each
// harness config. The plan prints names only. `--apply` adds the missing ones, with
// secrets left as the registry's ${...} placeholders. It does not delete an extra
// server unless `--prune` is passed with `--apply`. A file it changes is replaced by
// rename, after its previous contents are copied into the state folder.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { HOME, parseArgs, readYaml, runCommand } from "./core.ts";
import { machineProfile } from "./operations.ts";
import { stateDir } from "./run-log.ts";
import { childWithin } from "./path-containment.ts";
import { auditMcpConfigs } from "./mcp-audit.ts";

type Server = {
  transport?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  auth?: { header?: string; format?: string };
  clients?: string[];
  optional_clients?: string[];
};

type Bundle = { servers?: string[]; extends?: string[]; high_risk?: boolean };

export type McpFile = { harness: string; path: string; key: "mcpServers" | "servers" };

export type McpRow = {
  harness: string;
  server: string;
  status: "present" | "missing" | "extra" | "skipped" | "failed";
  detail: string;
};

const HARNESS_FILES: ReadonlyArray<{ harness: string; parts: string[]; key: McpFile["key"] }> = [
  { harness: "claude", parts: [".claude.json"], key: "mcpServers" },
  { harness: "vscode", parts: ["Library", "Application Support", "Code", "User", "mcp.json"], key: "servers" },
  { harness: "copilot", parts: [".copilot", "mcp-config.json"], key: "mcpServers" },
  { harness: "aider-desk", parts: ["Library", "Application Support", "aider-desk", "mcp-servers.json"], key: "mcpServers" },
  { harness: "antigravity", parts: [".gemini", "antigravity-ide", "mcp_config.json"], key: "mcpServers" },
];

export function mcpFiles(home: string): McpFile[] {
  return HARNESS_FILES.map((file) => ({ harness: file.harness, path: join(home, ...file.parts), key: file.key }));
}

export function selectedBundleNames(profileBundles: readonly string[] | undefined): string[] {
  const names = profileBundles && profileBundles.length > 0 ? [...profileBundles] : ["core", "development"];
  return [...new Set(names)];
}

/** Servers selected by the bundles, following `extends`, without a high-risk bundle unless it was named. */
export function serversForBundles(bundles: Record<string, Bundle>, names: readonly string[]): { servers: string[]; unknown: string[] } {
  const servers: string[] = [];
  const unknown: string[] = [];
  const seen = new Set<string>();
  const visit = (name: string, named: boolean) => {
    if (seen.has(name)) return;
    seen.add(name);
    const bundle = bundles[name];
    if (!bundle) {
      unknown.push(name);
      return;
    }
    if (bundle.high_risk && !named) return;
    for (const parent of bundle.extends ?? []) visit(parent, false);
    for (const server of bundle.servers ?? []) if (!servers.includes(server)) servers.push(server);
  };
  for (const name of names) visit(name, true);
  return { servers, unknown };
}

function clientWants(server: Server, harness: string): boolean {
  return (server.clients ?? []).includes(harness) || (server.optional_clients ?? []).includes(harness);
}

// Claude Code reads a remote entry without a type as stdio, so these harnesses get one; the others keep the shape they read.
const TYPED_HARNESSES = ["claude", "vscode"];

export function serverEntry(server: Server, harness: string): Record<string, unknown> {
  if (server.transport === "stdio") {
    return { command: server.command, args: server.args ?? [], ...(server.env ? { env: server.env } : {}) };
  }
  const headers = { ...(server.headers ?? {}) };
  if (server.auth?.header && server.auth.format) headers[server.auth.header] = server.auth.format;
  const type = server.transport === "sse" ? "sse" : "http";
  return { ...(TYPED_HARNESSES.includes(harness) ? { type } : {}), url: server.url, ...(Object.keys(headers).length ? { headers } : {}) };
}

function readJson(path: string): { ok: true; value: Record<string, unknown> } | { ok: false; detail: string } {
  if (!existsSync(path)) return { ok: false, detail: "file is absent" };
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, detail: "not a JSON object" };
    return { ok: true, value: value as Record<string, unknown> };
  } catch {
    return { ok: false, detail: "not valid JSON; left unread" };
  }
}

function namesOf(value: Record<string, unknown>, key: string): string[] {
  const block = value[key];
  if (typeof block !== "object" || block === null || Array.isArray(block)) return [];
  return Object.keys(block as Record<string, unknown>);
}

export function mcpPlan(options: {
  home: string;
  bundles: Record<string, Bundle>;
  servers: Record<string, Server>;
  selected: readonly string[];
  files?: readonly McpFile[];
}): { rows: McpRow[]; unknownBundles: string[] } {
  const { servers: wanted, unknown } = serversForBundles(options.bundles, options.selected);
  const rows: McpRow[] = [];
  for (const file of options.files ?? mcpFiles(options.home)) {
    const parsed = readJson(file.path);
    if (!parsed.ok) {
      rows.push({ harness: file.harness, server: "*", status: "skipped", detail: parsed.detail });
      continue;
    }
    const have = new Set(namesOf(parsed.value, file.key));
    for (const name of wanted) {
      const server = options.servers[name];
      if (!server || !clientWants(server, file.harness)) continue;
      rows.push({ harness: file.harness, server: name, status: have.has(name) ? "present" : "missing", detail: have.has(name) ? "named in the config" : "selected by the bundle, absent from the config" });
    }
    for (const name of have) {
      if (!wanted.includes(name)) rows.push({ harness: file.harness, server: name, status: "extra", detail: "named in the config, not in the selected bundles" });
    }
  }
  return { rows, unknownBundles: unknown };
}

// A new folder for one run's copies of what it changes. A config can hold sign-in data
// and tokens, so the folder and the copies are private.
function newBackupFolder(base: string): string {
  mkdirSync(base, { recursive: true, mode: 0o700 });
  return mkdtempSync(join(base, `${new Date().toISOString().replace(/[-:.]/g, "")}-`));
}

// Written beside the file and renamed over it, so a full disk or a kill leaves the old contents.
function replaceConfig(real: string, text: string): void {
  const temporary = `${real}.agent-sync-${process.pid}.tmp`;
  try {
    writeFileSync(temporary, text, { flag: "wx", mode: 0o600, flush: true });
    chmodSync(temporary, statSync(real).mode & 0o777);
    renameSync(temporary, real);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function mcpApply(options: {
  home: string;
  bundles: Record<string, Bundle>;
  servers: Record<string, Server>;
  selected: readonly string[];
  apply: boolean;
  prune: boolean;
  files?: readonly McpFile[];
  backups?: string;
}): { rows: McpRow[]; written: string[]; previous?: string } {
  const plan = mcpPlan(options);
  const written: string[] = [];
  let previous: string | undefined;
  const files = options.files ?? mcpFiles(options.home);
  for (const file of files) {
    const relevant = plan.rows.filter((row) => row.harness === file.harness && row.server !== "*");
    const missing = relevant.filter((row) => row.status === "missing");
    const extras = relevant.filter((row) => row.status === "extra");
    if (!options.apply || (missing.length === 0 && !(options.prune && extras.length > 0))) continue;
    if (!childWithin(resolve(options.home), resolve(file.path), sep)) {
      plan.rows.push({ harness: file.harness, server: "*", status: "skipped", detail: "refused: path leaves the home folder" });
      continue;
    }
    const parsed = readJson(file.path);
    if (!parsed.ok) {
      // It changed since the plan, and writing over it would drop everything else in it.
      plan.rows.push({ harness: file.harness, server: "*", status: "skipped", detail: `${parsed.detail}; not written` });
      continue;
    }
    const value = { ...parsed.value };
    const block = { ...(typeof value[file.key] === "object" && value[file.key] !== null ? value[file.key] as Record<string, unknown> : {}) };
    for (const row of missing) {
      const server = options.servers[row.server];
      if (server) block[row.server] = serverEntry(server, file.harness);
    }
    if (options.prune) for (const row of extras) delete block[row.server];
    value[file.key] = block;
    try {
      // A linked config stays a link: the file it names is replaced.
      const real = realpathSync(file.path);
      previous ??= newBackupFolder(options.backups ?? join(stateDir(), "mcp-backups"));
      writeFileSync(join(previous, `${file.harness}.json`), readFileSync(real), { flag: "wx", mode: 0o600, flush: true });
      replaceConfig(real, `${JSON.stringify(value, null, 2)}\n`);
      written.push(file.path);
    } catch (error) {
      // This file is as it was. The others are still done, and what was kept is still reported.
      plan.rows.push({ harness: file.harness, server: "*", status: "failed", detail: `not written: ${(error as Error).message}` });
    }
  }
  return { rows: plan.rows, written, previous: written.length ? previous : undefined };
}

function loadCatalog(): { bundles: Record<string, Bundle>; servers: Record<string, Server>; selected: string[] } {
  const bundles = (readYaml<any>("integrations/capability-bundles.yaml").bundles || {}) as Record<string, Bundle>;
  const servers = (readYaml<any>("integrations/mcp/registry.yaml").servers || {}) as Record<string, Server>;
  let selected = ["core", "development"];
  const local = machineProfile();
  if (existsSync(local)) {
    const profile = readYaml<any>(local);
    if (Array.isArray(profile.bundles) && profile.bundles.every((name: unknown) => typeof name === "string")) selected = profile.bundles as string[];
  }
  return { bundles, servers, selected };
}

export function mcpCommand(args: string[]): number {
  const usage = "usage: agentctl mcp status [--repo DIR] [--json] | agentctl mcp apply [--apply] [--prune] [--json]";
  const command = args[0];
  if (command !== "status" && command !== "apply") {
    console.error(usage);
    return 2;
  }
  const parsed = parseArgs(args.slice(1));
  if (parsed.positional.length > 0) {
    console.error(usage);
    return 2;
  }
  const { bundles, servers, selected } = loadCatalog();
  const home = HOME;
  const json = parsed.flags.has("--json");
  if (command === "status") {
    const start = resolve(parsed.values.get("--repo") ?? process.cwd());
    const git = runCommand("git", ["-C", start, "rev-parse", "--show-toplevel"], { timeoutMs: 3000 });
    const repo = git.exitCode === 0 ? git.stdout.trim() : start;
    const plan = mcpPlan({ home, bundles, servers, selected });
    const sources = auditMcpConfigs({ home, repo, registry: servers, env: process.env });
    const unknown = plan.unknownBundles;
    if (json) process.stdout.write(`${JSON.stringify({ schema_version: 1, bundles: selected, unknown_bundles: unknown, rows: plan.rows, repo, sources }, null, 2)}\n`);
    else {
      console.log(`bundles: ${selected.join(", ")}`);
      for (const name of unknown) console.log(`unknown bundle: ${name}`);
      for (const row of plan.rows) console.log(`${row.harness} ${row.server}: ${row.status} ${row.detail}`);
      console.log(`MCP configuration inventory for ${repo}`);
      for (const source of sources.filter((item) => item.status !== "absent")) {
        console.log(`  ${source.harness} ${source.scope}: ${source.status} — ${source.path}${source.workspace ? ` (${source.workspace})` : ""}`);
        for (const entry of source.entries) {
          console.log(`    ${entry.server}: ${entry.enabled ? "enabled" : "disabled"}, ${entry.transport}, ${entry.drift}${entry.inline_credentials ? `, ${entry.inline_credentials} inline credential field(s)` : ""}`);
        }
      }
    }
    return unknown.length > 0 || plan.rows.some((row) => row.status === "missing") ? 1 : 0;
  }
  const apply = parsed.flags.has("--apply");
  const result = mcpApply({ home, bundles, servers, selected, apply, prune: parsed.flags.has("--prune") });
  if (json) process.stdout.write(`${JSON.stringify({ schema_version: 1, applied: apply, bundles: selected, written: result.written, previous: result.previous, rows: result.rows }, null, 2)}\n`);
  else {
    for (const row of result.rows) console.log(`${row.harness} ${row.server}: ${row.status} ${row.detail}`);
    console.log(apply ? `wrote ${result.written.length} file(s)` : "plan only; pass --apply to add the missing servers");
    if (result.previous) console.log(`previous contents are in ${result.previous}`);
  }
  return result.rows.some((row) => row.status === "failed" || (row.status === "missing" && !apply)) ? 1 : 0;
}
