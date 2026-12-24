import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { readFileSync, existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import {
  HOME,
  ROOT,
  contentType,
  killCommandsForExit,
  labelFor,
  legacyScriptAsync,
  readYaml,
  redactSecrets,
  safeChildPath,
  safeDetail,
} from "./core.ts";
import { renderArtifacts } from "./operations.ts";
import { applyRestore, backupPlan, backupRoot, createBackup, listBackups, restorePlan } from "./backups.ts";
import { doctor } from "./doctor.ts";
import { consoleCatalog, hidePaths, newSpec, runStageCheck, saveSpec, scaffold, signOff, simulateSpec, skillLinks, specSource, specsPayload, toolchainProbe, workspaceRepos, repoPath, type ActionHooks } from "./console-api.ts";
import { skillsPlan } from "./skills.ts";
import { saveSpecRule, specRule } from "./spec-rule-edit.ts";
import { reviewDiff } from "./spec-review-diff.ts";
import { prototypePage, prototypesPayload, savePrototypeNotes } from "./prototypes.ts";
import { worktreesPayload } from "./console-api.ts";
import { EVENTS_PATH, createEventHub } from "./run-events.ts";
import { hubRequested, startHubAtlas, type ConsoleServer } from "./hub-mode.ts"; // HUB MODE hook

export const APP_NAME = "CI Agent Sync";
export const APP_VERSION = "0.2.1";
const WEB_ROOT = join(ROOT, "web");
const STARTED_AT = new Date().toISOString();

/**
 * The shell that started this console and holds its stdin open: the desktop app, the
 * terminal console (`tui/`), or none when it was started from a terminal for a browser.
 */
export function consoleShell(env: NodeJS.ProcessEnv = process.env): "desktop" | "tui" | "none" {
  if (env.CI_AGENT_SYNC_DESKTOP === "1") return "desktop";
  if (env.CI_AGENT_SYNC_TUI === "1") return "tui";
  return "none";
}

/** The pages that carry the token: the console at / and the setup wizard at /setup. */
const PAGES: Record<string, string> = {
  "/": "console/index.html",
  "/index.html": "console/index.html",
  "/console": "console/index.html",
  "/console/": "console/index.html",
  "/setup": "index.html",
  "/setup/": "index.html",
};

function json(value: unknown): string {
  return JSON.stringify(value);
}

/**
 * Error text for the browser: credentials redacted, and no path of this machine. Routes answer
 * with repository-relative messages; this is the backstop for an error none of them expected.
 */
export function publicDetail(error: unknown): string {
  return hidePaths(safeDetail(error));
}

function overviewPayload(): any {
  const providers = readYaml<any>(join(ROOT, "providers", "providers.yaml")).providers || {};
  const harnesses = readYaml<any>(join(ROOT, "integrations", "harnesses.yaml")).harnesses || {};
  const bundles = readYaml<any>(join(ROOT, "integrations", "capability-bundles.yaml")).bundles || {};
  const servers = readYaml<any>(join(ROOT, "integrations", "mcp", "registry.yaml")).servers || {};
  const marketplace = readYaml<any>(join(ROOT, "integrations", "marketplace-harnesses.yaml")).harnesses || {};
  const profiles = readYaml<any>(join(ROOT, "integrations", "operator-contract.yaml")).profiles || {};
  return {
    app: { name: APP_NAME, version: APP_VERSION, tagline: "Portable policy for every agent, model, and mission.", safety: "Loopback-only · explicit local actions · no secrets in the browser" },
    generated_at: new Date().toISOString(),
    counts: { harnesses: Object.keys(harnesses).length, providers: Object.keys(providers).length, mcp_servers: Object.keys(servers).length, bundles: Object.keys(bundles).length, marketplace_harnesses: Object.keys(marketplace).length },
    providers: Object.entries(providers).map(([id, provider]: [string, any]) => ({ id, name: labelFor(id), env: provider.env, endpoint_env: provider.endpoint_env, clients: provider.primary_clients || [], class: provider.class || (id.startsWith("companion-") ? "companion" : "model") })),
    harnesses: Object.entries(harnesses).map(([id, harness]: [string, any]) => ({ id, name: labelFor(id), command: harness.command, capabilities: harness.capabilities || [], smoke: harness.smoke })),
    bundles: Object.entries(bundles).map(([id, bundle]: [string, any]) => ({ id, name: labelFor(id), description: bundle.description, servers: bundle.servers || [], high_risk: bundle.high_risk === true })),
    marketplace: Object.entries(marketplace).map(([id, contract]: [string, any]) => ({ id, name: labelFor(id), slug: contract.marketplace_slug, repository: contract.source_repository, profile: contract.portable_profile })),
    profiles: Object.entries(profiles).map(([id, profile]: [string, any]) => ({ id, name: labelFor(id), bundles: profile.bundles || [], workflows: profile.workflows || [], default_chain: profile.default_chain, mutation_policy: profile.mutation_policy })),
    commands: { setup: "./bin/agentctl credentials op setup", doctor: "./bin/agentctl doctor --json", fleet: "./bin/agentctl fleet smoke --json", marketplace: "./bin/agentctl marketplace audit --strict", sync: "./bin/agentctl sync" },
  };
}

const MAX_ACTION_BODY_BYTES = 64 * 1024;
// A spec save carries a whole Markdown file; every other action body is a few fields.
const MAX_SPEC_SAVE_BYTES = 256 * 1024;

/** The header that carries the page's token on a local action. */
export const TOKEN_HEADER = "x-agent-atlas-token";
const TOKEN_META = '<meta name="agent-atlas-token" content="" />';
/** Stamped on the pages of a console that refuses Backups, so they do not offer them. */
const RECOVERY_OFF_META = '<meta name="agent-atlas-recovery" content="off" />';
const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "::1"]);
const OWN_FETCH_SITES = new Set(["same-origin", "none"]);
/** The Backups reads: this machine's harness configuration, so token and local console only. */
const RECOVERY_READS = new Set(["/api/recovery/backups", "/api/recovery/backup-plan", "/api/recovery/restore-plan"]);
/** Reads that run a tool, so only the page may start them: they need its token, as an action does. */
const TOKEN_READS = new Set(["/api/console/simulate", "/api/console/replay", "/api/console/change", ...RECOVERY_READS]);

/** What a request must match to count as this wizard's own. */
export type Boundary = { port: number; bind: string; allowRemote: boolean; token: string };

function isOwnHost(host: string | undefined, boundary: Boundary): boolean {
  const match = /^(?:\[([0-9a-f:.]+)\]|([a-z0-9._-]+))(?::([0-9]{1,5}))?$/i.exec(host ?? "");
  // A browser leaves the port out of Host only when it is 80.
  if (!match || Number(match[3] ?? 80) !== boundary.port) return false;
  const name = (match[1] ?? match[2]).toLowerCase();
  if (LOOPBACK_NAMES.has(name)) return true;
  // With --allow-remote, an address or the --bind value, but no other name: a page that
  // re-points its own DNS name at this machine arrives under that name.
  return boundary.allowRemote && (isIP(name) !== 0 || name === boundary.bind.toLowerCase());
}

function hasToken(value: string | string[] | undefined, token: string): boolean {
  if (typeof value !== "string") return false;
  const given = Buffer.from(value);
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Why the wizard refuses a request, or null to serve it. Every request must name this
 * server. An /api/ request must not come from another origin. A read that runs a tool needs
 * the token from the page. A local action also needs a JSON body, proof that it is
 * same-origin and the token.
 */
export function refusal(method: string, pathname: string, headers: IncomingHttpHeaders, boundary: Boundary): { status: number; message: string } | null {
  if (!isOwnHost(headers.host, boundary)) return { status: 403, message: "The wizard does not answer under this host name" };
  if (!pathname.startsWith("/api/")) return null;
  const own = `http://${headers.host}`.toLowerCase();
  const origin = headers.origin?.toLowerCase();
  const site = headers["sec-fetch-site"] as string | undefined;
  if ((origin !== undefined && origin !== own) || (site !== undefined && !OWN_FETCH_SITES.has(site))) return { status: 403, message: "Requests from another origin are refused" };
  if (TOKEN_READS.has(pathname)) return hasToken(headers[TOKEN_HEADER], boundary.token) ? null : { status: 403, message: "Reload the console page and try again" };
  if (method !== "POST" || !pathname.startsWith("/api/action/")) return null;
  if (!/^application\/json\s*(;|$)/i.test(headers["content-type"] ?? "")) return { status: 415, message: "Local actions need a JSON body" };
  if (origin !== own && site !== "same-origin") return { status: 403, message: "Local actions need a same-origin request" };
  if (!hasToken(headers[TOKEN_HEADER], boundary.token)) return { status: 403, message: "Reload the wizard page and try again" };
  return null;
}

/** A page, carrying this server's token for its local actions. */
function page(token: string, file = "index.html", remote = false): string {
  const meta = TOKEN_META.replace('content=""', `content="${token}"`);
  return readFileSync(join(WEB_ROOT, file), "utf8").replace(TOKEN_META, remote ? `${meta}\n    ${RECOVERY_OFF_META}` : meta);
}

function readBody(request: IncomingMessage, limit = MAX_ACTION_BODY_BYTES): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    // Bytes until the end: a UTF-8 character split across two chunks decodes whole.
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    request.on("data", (chunk: Buffer | string) => {
      if (rejected) return;
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      size += bytes.length;
      if (size > limit) {
        rejected = true;
        request.resume();
        rejectBody(new Error(`request body exceeds ${limit} bytes`));
        return;
      }
      chunks.push(bytes);
    });
    request.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    request.on("error", rejectBody);
  });
}

/** A response: a route may replace default headers (only a sandboxed prototype does). */
type Routed = { status: number; type: string; body: string; headers?: Record<string, string> };

/**
 * The pages load script, styles, fonts, images and data from this server only. They run no
 * inline script and apply no inline style sheet or style attribute (the console sets a style
 * through the element's style object), embed no plugin, and cannot have their base address
 * changed. No other page may frame the wizard and collect clicks on its buttons, and a frame
 * in one of its pages may only show this server's own pages: a prototype in the console's
 * frame cannot navigate that frame to another site.
 */
export const PAGE_POLICY = "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; frame-src 'self'";

function send(response: ServerResponse, status: number, type: string, body: string, method = "GET", headers: Record<string, string> = {}): void {
  response.writeHead(status, { "Content-Type": type, "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Content-Security-Policy": PAGE_POLICY, "Connection": "close", ...headers });
  if (method !== "HEAD") response.end(body);
  else response.end();
}

async function routeCheck(kind: string, remote: boolean): Promise<any> {
  if (kind === "backup-plan") {
    const plan = backupPlan();
    // This read needs no token, and the plan's paths name the account and where its configuration
    // is kept: a console reachable from elsewhere answers with each file's id and status only.
    return { kind, status: "ok", data: remote ? { sources: plan.sources.map(({ path, status }) => ({ path, status })) } : plan };
  }
  if (kind === "doctor") {
    const checked = await doctor({ print: false });
    return {
      kind,
      status: checked.exitCode === 0 ? "ok" : "error",
      exit_code: checked.exitCode,
      data: redactSecrets(checked.result),
    };
  }
  const script = kind === "fleet" ? "hub-fleet-smoke.rb" : kind === "marketplace" ? "marketplace-audit.rb" : undefined;
  if (!script) return { kind, status: "error", message: "Unknown read-only check" };
  const result = await legacyScriptAsync(script, ["--json"], kind === "doctor" ? 35_000 : 20_000);
  const parsed = (() => { try { return JSON.parse(result.stdout); } catch { return undefined; } })();
  return {
    kind,
    status: result.exitCode === 0 ? "ok" : "error",
    exit_code: result.exitCode,
    ...(result.timedOut ? { timed_out: true } : {}),
    ...(result.errorCode ? { error_code: result.errorCode } : {}),
    ...(parsed ? { data: redactSecrets(parsed) } : { message: safeDetail(result.stdout || result.stderr) || "check failed" }),
  };
}

const JSON_TYPE = "application/json; charset=utf-8";

/** What a new backup says, in every client that shows the answer's message. */
export function backupMessage(result: { output: string; partial: boolean; not_captured?: string[] }): string {
  const made = result.partial ? `Created a partial backup: ${result.output}. Review the files that could not be captured.` : `Created redacted agent backup: ${result.output}`;
  if (!result.not_captured?.length) return made;
  // Files that matter and that no snapshot holds, so nobody counts on restoring them.
  return `${made}${made.endsWith(".") ? "" : "."} Not copied: ${result.not_captured.join(", ")}.`;
}

/** Read-only console payloads. Nothing here writes, and a repo is named by its scan id. */
async function consoleRoute(url: URL): Promise<{ status: number; type: string; body: string }> {
  const name = url.pathname.slice("/api/console/".length);
  try {
    if (name === "catalog") return { status: 200, type: JSON_TYPE, body: json(consoleCatalog(overviewPayload())) };
    if (name === "repos") {
      const { root, repos } = workspaceRepos();
      const rows = url.searchParams.get("dots") === "0" ? repos : await (await import("./repo-status.ts")).repoDots(repos);
      return { status: 200, type: JSON_TYPE, body: json({ status: "ok", root, repos: rows.map(({ path: _path, ...repo }) => repo) }) };
    }
    if (name === "change") {
      const path = repoPath(url.searchParams.get("repo"));
      if (!path) return { status: 404, type: JSON_TYPE, body: json({ status: "error", message: "Choose a repository from the sidebar." }) };
      const { summarizeChange } = await import("./change.ts");
      return { status: 200, type: JSON_TYPE, body: json(await summarizeChange(path, url.searchParams.get("github") === "1")) };
    }
    if (name === "specs") {
      const result = await specsPayload(url.searchParams.get("repo"));
      return { status: result.status, type: JSON_TYPE, body: json(result.body) };
    }
    // Loaded on demand, as the other payloads are: they read the spec registry's decoder.
    if (name === "status" || name === "setup") {
      const { setupRoute, statusRoute } = await import("./repo-status.ts");
      const repo = url.searchParams.get("repo");
      const result = name === "status" ? statusRoute(repo) : await setupRoute(repo, url.searchParams.get("fresh") === "1");
      return { status: result.status, type: JSON_TYPE, body: json(result.body) };
    }
    if (name === "replay") {
      const { replayRoute } = await import("./spec-replay.ts");
      const result = await replayRoute(url.searchParams.get("repo"), url.searchParams.get("spec"), url.searchParams.get("property"), url.searchParams.get("seed"));
      return { status: result.status, type: JSON_TYPE, body: json(result.body) };
    }
    if (name === "spec-source") {
      const result = await specSource(url.searchParams.get("repo"), url.searchParams.get("file"));
      return { status: result.status, type: JSON_TYPE, body: json(result.body) };
    }
    if (name === "spec-rule" || name === "review-diff" || name === "prototypes") {
      const repo = url.searchParams.get("repo");
      const result = name === "spec-rule" ? await specRule(repo, url.searchParams.get("file"), url.searchParams.get("rule"))
        : name === "review-diff" ? await reviewDiff(repo)
        : prototypesPayload(repo);
      return { status: result.status, type: JSON_TYPE, body: json(result.body) };
    }
    if (name === "simulate") {
      const result = await simulateSpec(url.searchParams.get("repo"), url.searchParams.get("spec"), url.searchParams.get("history"));
      return { status: result.status, type: JSON_TYPE, body: json(result.body) };
    }
    if (name === "link-plan") {
      const agents = (url.searchParams.get("agents") || "").split(",").filter(Boolean);
      const result = await skillLinks(url.searchParams.get("repo"), agents, url.searchParams.get("guardrails") === "1", false);
      return { status: result.status, type: JSON_TYPE, body: json(result.body) };
    }
    if (name === "scaffold-plan") {
      const result = await scaffold(url.searchParams.get("blueprint"), url.searchParams.get("name"), false);
      return { status: result.status, type: JSON_TYPE, body: json(result.body) };
    }
    if (name === "toolchains") return { status: 200, type: JSON_TYPE, body: json(await toolchainProbe()) };
    if (name === "skills-plan") return { status: 200, type: JSON_TYPE, body: json({ status: "ok", rows: skillsPlan() }) };
    if (name === "worktrees") {
      const result = await worktreesPayload(url.searchParams.get("repo"));
      return { status: result.status, type: JSON_TYPE, body: json(result.body) };
    }
    if (name === "runtime") {
      return {
        status: 200,
        type: JSON_TYPE,
        body: json({ status: "ok", name: APP_NAME, version: APP_VERSION, node: process.version, platform: process.platform, started_at: STARTED_AT, desktop: consoleShell() === "desktop", shell: consoleShell() }),
      };
    }
  } catch (error) {
    return { status: 500, type: JSON_TYPE, body: json({ status: "error", message: publicDetail(error) }) };
  }
  return { status: 404, type: JSON_TYPE, body: json({ status: "error", message: "Unknown console payload" }) };
}

/**
 * The file a /docs/ request names, or null. It is checked against the docs folder,
 * not the whole checkout, so a link under docs/ cannot lead to another part of it.
 */
export function docsPath(root: string, pathname: string): string | null {
  return safeChildPath(join(root, "docs"), pathname.slice("/docs/".length));
}

async function route(request: IncomingMessage, boundary: Boundary): Promise<Routed> {
  const method = request.method || "GET";
  const url = new URL(request.url || "/", "http://127.0.0.1");
  if (method === "POST" && !url.pathname.startsWith("/api/action/")) return { status: 405, type: "application/json; charset=utf-8", body: json({ status: "error", message: "Only the named local actions accept POST" }) };
  if (Object.hasOwn(PAGES, url.pathname)) return { status: 200, type: "text/html; charset=utf-8", body: page(boundary.token, PAGES[url.pathname], boundary.allowRemote) };
  if (url.pathname === "/api/overview") return { status: 200, type: "application/json; charset=utf-8", body: json(overviewPayload()) };
  // A prototype is served sandboxed, without the token and to a frame only; its comment script posts to this origin only.
  if (url.pathname === "/api/console/prototype") return prototypePage(url.searchParams.get("repo"), url.searchParams.get("name"), `http://${request.headers.host}`, request.headers["sec-fetch-dest"] as string | undefined);
  if (url.pathname.startsWith("/api/console/")) return consoleRoute(url);
  if (url.pathname === "/healthz") return { status: 200, type: "application/json; charset=utf-8", body: json({ ok: true, name: APP_NAME, version: APP_VERSION }) };
  if (url.pathname.startsWith("/api/check/")) {
    const result = await routeCheck(url.pathname.slice("/api/check/".length), boundary.allowRemote);
    return { status: result.status === "ok" ? 200 : 503, type: "application/json; charset=utf-8", body: json(result) };
  }
  if (url.pathname.startsWith("/docs/")) {
    const candidate = docsPath(ROOT, url.pathname);
    if (!candidate) return { status: 403, type: "text/plain; charset=utf-8", body: "Forbidden\n" };
    if (!existsSync(candidate)) return { status: 404, type: "text/plain; charset=utf-8", body: "Not found\n" };
    return { status: 200, type: contentType(candidate), body: readFileSync(candidate, "utf8") };
  }
  const candidate = safeChildPath(WEB_ROOT, url.pathname);
  if (!candidate) return { status: 403, type: "text/plain; charset=utf-8", body: "Forbidden\n" };
  if (!existsSync(candidate)) return { status: 404, type: "text/plain; charset=utf-8", body: "Not found\n" };
  return { status: 200, type: contentType(candidate), body: readFileSync(candidate) as unknown as string };
}

/** The allowlisted local actions; each needs the page token and `confirm: true`. */
const LOCAL_ACTIONS = new Set(["/api/action/render", "/api/action/backup", "/api/action/restore", "/api/action/spec-check", "/api/action/spec-new", "/api/action/spec-save", "/api/action/spec-accept", "/api/action/skills-link", "/api/action/scaffold", "/api/action/spec-rule-save", "/api/action/prototype-notes"]);
/** Actions that carry text (a spec, a rule, the notes) get the larger body limit. */
const TEXT_ACTIONS = new Set(["/api/action/spec-save", "/api/action/spec-rule-save", "/api/action/prototype-notes"]);

/** A folder named on the Backups view: absolute or under ~/, never relative to where the server runs. */
function typedFolder(value: string): string | undefined {
  const path = value === "~" || value.startsWith("~/") ? join(HOME, value.slice(1)) : value;
  try {
    return isAbsolute(path) && statSync(path).isDirectory() ? path : undefined;
  } catch {
    return undefined;
  }
}

/** The folder `path` really is, links followed, when it is inside backupRoot(). */
function savedSnapshot(path: string): string | undefined {
  try {
    const real = realpathSync(path);
    const inside = relative(realpathSync(backupRoot()), real);
    return inside && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside) ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The folders a Backups request names, or why it cannot use them. The page previews and restores
 * only snapshots in backupRoot(): one made elsewhere can add settings that run commands, so it
 * is copied there first, or restored with the CLI.
 */
function recoveryFolders(repo: string | null, snapshot?: string | null): { repo?: string; snapshot?: string } | { problem: string } {
  const project = repo ? typedFolder(repo) : undefined;
  if (repo && !project) return { problem: `There is no project folder at ${repo}. Give its full path, or one that starts with ~/.` };
  if (!snapshot) return { repo: project };
  const folder = typedFolder(snapshot);
  if (!folder) return { problem: `There is no snapshot folder at ${snapshot}. Give its full path, or one that starts with ~/.` };
  const saved = savedSnapshot(folder);
  if (!saved) return { problem: `The console restores only snapshots in ${backupRoot()}. Copy the snapshot folder there, or restore it with agentctl restore.` };
  return { repo: project, snapshot: saved };
}

/** A failed Backups request. A stale preview, a lock left behind or a blocked file is a conflict. */
function recoveryFailure(error: unknown, status: number): Routed {
  const conflict = error instanceof Error && error.name === "RestoreConflict";
  return { status: conflict ? 409 : status, type: JSON_TYPE, body: json({ status: "error", message: publicDetail(error instanceof Error ? error.message : error) }) };
}

// The route function above is split into a small request wrapper so POST bodies
// are only read for the allowlisted local actions.
// HUB MODE hook: Hub mode passes its own `check`, after its host, origin and session checks, and
// what it adds to the actions.
async function handle(request: IncomingMessage, boundary: Boundary, check: typeof refusal = refusal, hooks: ActionHooks = {}): Promise<Routed> {
  const method = request.method || "GET";
  const url = new URL(request.url || "/", "http://127.0.0.1");
  const refused = check(method, url.pathname, request.headers, boundary);
  if (refused) {
    request.resume();
    return { status: refused.status, type: "application/json; charset=utf-8", body: json({ status: "error", message: refused.message }) };
  }
  if (boundary.allowRemote && url.pathname === "/api/console/change" && url.searchParams.get("github") === "1") {
    request.resume();
    return { status: 403, type: JSON_TYPE, body: json({ status: "error", message: "Load GitHub checks in a local Atlas session." }) };
  }
  const recoveryRead = RECOVERY_READS.has(url.pathname);
  const restoring = url.pathname === "/api/action/restore";
  if ((recoveryRead || restoring) && boundary.allowRemote) {
    request.resume();
    return { status: 403, type: JSON_TYPE, body: json({ status: "error", message: "Backups and restore are available in the local Atlas console." }) };
  }
  if (recoveryRead && method === "GET") {
    const folders = recoveryFolders(url.searchParams.get("repo"), url.pathname === "/api/recovery/restore-plan" ? url.searchParams.get("snapshot") : null);
    if ("problem" in folders) return { status: 400, type: JSON_TYPE, body: json({ status: "error", message: publicDetail(folders.problem) }) };
    try {
      const data = url.pathname === "/api/recovery/backups" ? listBackups()
        : url.pathname === "/api/recovery/backup-plan" ? backupPlan({ repo: folders.repo })
        : folders.snapshot ? restorePlan(folders.snapshot, folders.repo) : null;
      if (data) return { status: 200, type: JSON_TYPE, body: json(data) };
      return { status: 400, type: JSON_TYPE, body: json({ status: "error", message: "Choose a snapshot to preview." }) };
    } catch (error) {
      return recoveryFailure(error, 400);
    }
  }
  if (LOCAL_ACTIONS.has(url.pathname)) {
    if (method !== "POST") return { status: 405, type: "application/json; charset=utf-8", body: json({ status: "error", message: "Use POST for local actions" }) };
    let payload: any = {};
    try {
      payload = JSON.parse(await readBody(request, TEXT_ACTIONS.has(url.pathname) ? MAX_SPEC_SAVE_BYTES : MAX_ACTION_BODY_BYTES));
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("request body exceeds")) {
        return { status: 413, type: "application/json; charset=utf-8", body: json({ status: "error", message: error.message }) };
      }
      payload = {};
    }
    if (payload?.confirm !== true) return { status: 400, type: "application/json; charset=utf-8", body: json({ status: "error", message: "This local action requires explicit confirmation" }) };
    try {
      const repo = typeof payload.repo === "string" ? payload.repo : null;
      const consoleAction = url.pathname.endsWith("/spec-check") ? await runStageCheck(repo, typeof payload.tab === "string" ? payload.tab : undefined)
        : url.pathname.endsWith("/spec-rule-save") ? await saveSpecRule(repo, payload.file, payload.rule, payload.base, payload.content)
        : url.pathname.endsWith("/prototype-notes") ? savePrototypeNotes(repo, payload.notes, payload.base)
        : url.pathname.endsWith("/spec-new") ? await newSpec(repo, payload.name)
        : url.pathname.endsWith("/spec-save") ? await saveSpec(repo, payload.file, payload.content, payload.base)
        : url.pathname.endsWith("/spec-accept") ? await signOff(repo)
        : url.pathname.endsWith("/skills-link") ? await skillLinks(repo, Array.isArray(payload.agents) ? payload.agents.map(String) : [], payload.guardrails === true, true)
        : url.pathname.endsWith("/scaffold") ? await scaffold(payload.blueprint, payload.name, true, hooks)
        : undefined;
      if (consoleAction) return { status: consoleAction.status, type: "application/json; charset=utf-8", body: json(consoleAction.body) };
      if (url.pathname.endsWith("/render")) {
        const result = renderArtifacts({ agent: "all" });
        return { status: 200, type: "application/json; charset=utf-8", body: json({ kind: "render", status: "ok", message: `Generated ${result.outputs.length} portable artifacts under ${result.output}`, data: result }) };
      }
      if (restoring) {
        if (typeof payload.snapshot !== "string" || !payload.snapshot || typeof payload.base !== "string" || !/^[a-f0-9]{64}$/.test(payload.base)) {
          return { status: 400, type: JSON_TYPE, body: json({ status: "error", message: "Preview the restore before applying it." }) };
        }
        const folders = recoveryFolders(repo, payload.snapshot);
        if ("problem" in folders) return { status: 400, type: JSON_TYPE, body: json({ status: "error", message: publicDetail(folders.problem) }) };
        const result = applyRestore(folders.snapshot!, { repo: folders.repo, base: payload.base });
        return { status: 200, type: JSON_TYPE, body: json({ status: "ok", message: `Restored ${result.applied} configuration ${result.applied === 1 ? "file" : "files"}.`, data: result }) };
      }
      // Never drop the project silently: the snapshot would lack the files the person asked for.
      if (repo && boundary.allowRemote) return { status: 403, type: JSON_TYPE, body: json({ status: "error", message: "A project folder can be backed up only from the local Atlas console. Nothing was written." }) };
      const folders = recoveryFolders(repo);
      if ("problem" in folders) return { status: 400, type: JSON_TYPE, body: json({ status: "error", message: publicDetail(folders.problem) }) };
      const result = createBackup({ repo: folders.repo });
      return { status: 200, type: JSON_TYPE, body: json({ kind: "backup", status: result.partial ? "partial" : "ok", message: backupMessage(result), data: result }) };
    } catch (error) {
      if (restoring || url.pathname === "/api/action/backup") return recoveryFailure(error, 500);
      return { status: 500, type: "application/json; charset=utf-8", body: json({ status: "error", message: publicDetail(error) }) };
    }
  }
  return route(request, boundary);
}

/** HUB MODE hook: what Hub mode (src/hub-mode.ts) reuses of this server. */
export const HUB_CONSOLE: ConsoleServer = { handle, send, publicDetail, tokenHeader: TOKEN_HEADER, tokenReads: TOKEN_READS };

function checkAssets(): number {
  const required = ["index.html", "styles.css", "app.js", "console/index.html", "console/console.css", "console/console.js", "assets/ci-common/tokens.css", "assets/ci-common/logo-mark.svg"];
  const missing = required.filter((file) => !existsSync(join(WEB_ROOT, file)));
  if (missing.length) { console.error(`Missing web assets: ${missing.join(", ")}`); return 1; }
  for (const file of new Set(Object.values(PAGES))) {
    if (!readFileSync(join(WEB_ROOT, file), "utf8").includes(TOKEN_META)) { console.error(`web/${file} lacks the agent-atlas-token placeholder`); return 1; }
  }
  console.log("CI Agent Sync TypeScript web assets passed");
  return 0;
}

/** `hash` is the console view the printed and opened address starts on. */
export async function startAtlas(args: string[], opening: { hash?: string } = {}): Promise<number> {
  const bind = args.includes("--bind") ? args[args.indexOf("--bind") + 1] : "127.0.0.1";
  const portValue = args.includes("--port") ? args[args.indexOf("--port") + 1] : "8787";
  const port = Number(portValue);
  const open = args.includes("--open");
  const quiet = args.includes("--quiet");
  const allowRemote = args.includes("--allow-remote");
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Usage: agent-atlas [--open] [--bind ADDRESS] [--port PORT] [--allow-remote] [--quiet] [--check] [--hub]");
    return 0;
  }
  if (args.includes("--check")) return checkAssets();
  // HUB MODE hook: chosen once, here. Without --hub or CI_AGENT_SYNC_HUB=1 nothing below changes.
  if (hubRequested(args)) return startHubAtlas(args, HUB_CONSOLE);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) { console.error(`Invalid port: ${portValue}`); return 2; }
  if (!allowRemote && !["127.0.0.1", "localhost", "::1"].includes(bind)) { console.error("Refusing non-loopback bind without --allow-remote"); return 2; }
  const token = randomBytes(32).toString("base64url");
  const events = createEventHub();
  const server = createServer(async (request, response) => {
    try {
      const address = server.address();
      const boundary: Boundary = { port: typeof address === "object" && address ? address.port : port, bind, allowRemote, token };
      // The live check events stay open, so they skip the buffered route; the request
      // checks are the same as for every other /api/console route.
      if (new URL(request.url || "/", "http://127.0.0.1").pathname === EVENTS_PATH) {
        const refused = refusal(request.method || "GET", EVENTS_PATH, request.headers, boundary);
        const answer = refused ? { status: refused.status, type: JSON_TYPE, body: json({ status: "error", message: refused.message }) } : events.serve(request, response);
        if (answer) send(response, answer.status, answer.type, answer.body, request.method);
        return;
      }
      const result = await handle(request, boundary);
      send(response, result.status, result.type, result.body, request.method, result.headers);
    } catch (error) {
      send(response, 500, "text/plain; charset=utf-8", `CI Agent Sync error: ${publicDetail(error)}\n`, request.method);
    }
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 65_000;
  server.keepAliveTimeout = 5_000;
  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error): void => { server.off("error", onError); rejectListen(error); };
      server.once("error", onError);
      server.listen(port, bind, () => { server.off("error", onError); resolveListen(); });
    });
  } catch (error) {
    console.error(`Could not start CI Agent Sync on ${bind}:${port}: ${safeDetail(error)}`);
    return 1;
  }
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  const landing = `http://${bind}:${actualPort}/${opening.hash ?? ""}`;
  if (!quiet) console.log(`CI Agent Sync listening at ${landing}`);
  if (open) {
    const openCommand = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
    const openArgs = process.platform === "win32" ? ["/c", "start", landing] : [landing];
    spawn(openCommand, openArgs, { stdio: "ignore", detached: true }).unref();
  }
  await new Promise<void>((resolveStop) => {
    let stopping = false;
    const stop = (): void => {
      if (stopping) return;
      stopping = true;
      events.close();
      server.close(() => resolveStop());
      server.closeAllConnections();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    // The desktop app and the terminal console hold this pipe open for as long as they run.
    // When the shell exits, even by a crash or a force quit, the pipe closes and the console
    // stops with it. A tool still running for the shell would be left behind, and letting its
    // check record what stopping it did would record a failure that never happened: kill it
    // and leave at once, so the run log shows the check as stopped. Work that has not reached
    // its tool yet ends the process when it asks for one.
    if (consoleShell() !== "none") {
      const shellGone = (): void => {
        if (killCommandsForExit() > 0) process.exit(0);
        stop();
      };
      process.stdin.once("end", shellGone);
      process.stdin.once("close", shellGone);
      process.stdin.resume();
    }
  });
  return 0;
}
