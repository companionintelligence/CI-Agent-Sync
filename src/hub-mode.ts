// Hub mode: the console as a CI Hub app, behind the Hub's proxy, with its own sign-in. It is
// chosen once, at startup (--hub, or CI_AGENT_SYNC_HUB=1); loopback mode runs none of this.
//
// Every request must name a host the Hub gave this app. Everything but /healthz and the
// sign-in routes needs a session, started with the app's key. /api/ and the sign-in routes
// accept no other origin, and a local action still needs the page token and `confirm: true`.
// The Hub's own login is only a first layer: it admits any Hub member, and per-port Tailscale
// Serve skips it. docs/hub.md says what this protects and what it does not.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, lstatSync, readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { BlockList, isIP } from "node:net";
import type { Boundary } from "./atlas-web.ts";
import type { ActionHooks } from "./console-api.ts";
import { runCommandAsync, safeDetail } from "./core.ts";
import { PROTOTYPE_SANDBOX, prototypePage } from "./prototypes.ts";
import { EVENTS_PATH, createEventHub, type EventHub } from "./run-events.ts";

export const KEY_VARIABLE = "CI_AGENT_SYNC_KEY";
export const HUB_VARIABLE = "CI_AGENT_SYNC_HUB";

export const SIGN_IN_PATH = "/signin";
export const SIGN_OUT_PATH = "/signout";
const HEALTH_PATH = "/healthz";
const RUNTIME_PATH = "/api/console/runtime";
/** Marks a request the page makes by itself (web/console/src/hub.ts), which is not activity. */
export const PROBE_HEADER = "x-agent-sync-probe";
/** Added to each page that carries the token, so its script knows Hub mode before the runtime answers. */
export const HUB_META = '<meta name="agent-atlas-hub" content="1" />';
const PROTOTYPE_PATH = "/api/console/prototype";

export const MIN_KEY_LENGTH = 24;
export const MAX_KEY_LENGTH = 256;
/** A session ends this long after it starts, whatever happens. */
export const SESSION_LIFETIME_MS = 12 * 60 * 60_000;
/** A session ends after this long without a request. */
export const SESSION_IDLE_MS = 60 * 60_000;
export const MAX_SESSIONS = 32;
/** Failed sign-ins are counted over this window; it is also the length of a client's first block. */
export const FAILURE_WINDOW_MS = 15 * 60_000;
export const CLIENT_FAILURES = 5;
export const GLOBAL_FAILURES = 50;
export const MAX_BLOCK_MS = 24 * 60 * 60_000;
export const MAX_SIGN_IN_BYTES = 4 * 1024;
// How often the live streams of sessions that ran out are closed.
const SWEEP_MS = 30_000;

export const SECURE_COOKIE = "__Host-agent-sync";
export const PLAIN_COOKIE = "agent-sync";

export const SIGN_IN_POLICY = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'";
const NOTICE_POLICY = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'";
export const RELOAD_POLICY = "default-src 'none'; frame-ancestors 'none'";

const JSON_TYPE = "application/json; charset=utf-8";
const HTML_TYPE = "text/html; charset=utf-8";
const TEXT_TYPE = "text/plain; charset=utf-8";

/** What a CI Hub may do to a key on its way into the container, so the key it sees differs. */
export const KEY_ADVICE = `Use ${MIN_KEY_LENGTH} to ${MAX_KEY_LENGTH} characters. In the CI Hub, use no $ or spaces and no quote at the start: the Hub writes the value unquoted into the app's env file, and Docker Compose rewrites those before the console sees it.`;

type Env = Record<string, string | undefined>;
export type Refusal = { status: number; message: string };
type Reply = { status: number; type: string; body: string; headers?: Record<string, string> };
type Check = (method: string, pathname: string, headers: IncomingHttpHeaders) => Refusal | null;

/** What Hub mode reuses of the console server (atlas-web.ts). */
export type ConsoleServer = {
  /** The console's buffered routes, run after `check` instead of the loopback checks. */
  handle(request: IncomingMessage, boundary: Boundary, check: Check, hooks?: ActionHooks): Promise<Reply>;
  send(response: ServerResponse, status: number, type: string, body: string, method?: string, headers?: Record<string, string>): void;
  publicDetail(error: unknown): string;
  tokenHeader: string;
  tokenReads: ReadonlySet<string>;
};

/** Hub mode is chosen once, at startup. */
export function hubRequested(args: readonly string[], env: Env = process.env): boolean {
  return args.includes("--hub") || env[HUB_VARIABLE] === "1";
}

// ---- hosts and origins ----------------------------------------------------------------------

export type Authority = { name: string; port: number | undefined };
/** An allowed host: a name or a name suffix, on any port, or on the ports listed (undefined: none in Host). */
export type HostRule = { name: string; suffix: boolean; ports: "any" | readonly (number | undefined)[] };

/** A Host header (or authority) as a lowercase name, IPv6 canonical in brackets, and a port; else null. */
export function parseAuthority(value: string | undefined): Authority | null {
  const match = /^(?:\[([0-9a-f:.]+)\]|([a-z0-9._-]+))(?::([0-9]{1,5}))?$/iu.exec(value ?? "");
  if (!match) return null;
  const port = match[3] === undefined ? undefined : Number(match[3]);
  if (port !== undefined && port > 65_535) return null;
  if (match[1] === undefined) return { name: match[2].toLowerCase(), port };
  if (isIP(match[1]) !== 6) return null;
  return { name: new URL(`http://[${match[1]}]`).hostname, port };
}

const isAddress = (name: string): boolean => name.startsWith("[") || isIP(name) !== 0;
const hostKey = (authority: Authority): string => (authority.port === undefined ? authority.name : `${authority.name}:${authority.port}`);

/** A Host leaves a port out only when it is its scheme's default. */
const exactPorts = (port: number): (number | undefined)[] => (port === 80 || port === 443 ? [port, undefined] : [port]);

/** The rule of an http or https URL: its port, or its scheme's default. */
function urlRule(value: string): HostRule | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const standard = url.protocol === "https:" ? 443 : url.protocol === "http:" ? 80 : 0;
  if (!standard || !url.hostname) return null;
  const port = url.port ? Number(url.port) : standard;
  return { name: url.hostname.toLowerCase(), suffix: false, ports: port === standard ? [port, undefined] : [port] };
}

/** The rule of a bare authority. Without a port it takes a Host without one, or on one of `defaults`. */
function bareRule(value: string, defaults: readonly number[]): HostRule | null {
  const authority = parseAuthority(value);
  if (!authority) return null;
  return { name: authority.name, suffix: false, ports: authority.port === undefined ? [undefined, ...defaults] : exactPorts(authority.port) };
}

/** A HUB_GATEWAY_ALLOWED_HOSTS entry: a leading dot is a name suffix, and no port means any port. */
function gatewayRule(entry: string): HostRule | null {
  const suffix = entry.startsWith(".");
  const authority = parseAuthority(suffix ? entry.slice(1) : entry);
  if (!authority || (suffix && isAddress(authority.name))) return null;
  return { name: suffix ? `.${authority.name}` : authority.name, suffix, ports: authority.port === undefined ? "any" : exactPorts(authority.port) };
}

const NAMING_VARIABLES = ["APP_PUBLIC_HOSTNAME", "APP_PUBLIC_URL", "APP_URL", "APP_BASE_URL", "APP_INTERNAL_AUTHORITY", "APP_DOMAIN", "APP_LOCAL_DOMAIN"];

/** The hosts the CI Hub's variables name for this app. A value that is not a host or URL adds nothing. */
export function hostRules(env: Env): HostRule[] {
  const rules: (HostRule | null)[] = [];
  for (const variable of NAMING_VARIABLES) {
    const value = env[variable]?.trim();
    // APP_PUBLIC_HOSTNAME is the app's public https name.
    if (value) rules.push(value.includes("://") ? urlRule(value) : bareRule(value, variable === "APP_PUBLIC_HOSTNAME" ? [443] : [80, 443]));
  }
  for (const entry of (env.HUB_GATEWAY_ALLOWED_HOSTS ?? "").split(",")) if (entry.trim()) rules.push(gatewayRule(entry.trim()));
  // One rule per name or suffix, taking the ports of every value that named it.
  const merged = new Map<string, HostRule>();
  for (const rule of rules) {
    if (!rule) continue;
    const key = `${rule.suffix} ${rule.name}`;
    const earlier = merged.get(key)?.ports ?? [];
    merged.set(key, { ...rule, ports: earlier === "any" || rule.ports === "any" ? "any" : [...new Set([...earlier, ...rule.ports])] });
  }
  return [...merged.values()];
}

/** Whether a Host is allowed. A suffix never matches an IP address: an address must be listed. */
export function hostAllowed(rules: readonly HostRule[], authority: Authority): boolean {
  return rules.some((rule) => (rule.suffix ? !isAddress(authority.name) && authority.name.endsWith(rule.name) : authority.name === rule.name) && (rule.ports === "any" || rule.ports.includes(authority.port)));
}

function httpOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

/** The origins the Hub gives this app: its public name and its own URLs. */
export function baseOrigins(env: Env): Set<string> {
  const name = env.APP_PUBLIC_HOSTNAME?.trim();
  const values = [name && (name.includes("://") ? name : `https://${name}`), env.APP_PUBLIC_URL, env.APP_URL, env.APP_BASE_URL];
  return new Set(values.flatMap((value) => httpOrigin(value?.trim() ?? "") ?? []));
}

/** The origins a request on this (allowed) host may name: the app's own, and the host itself. */
export function requestOrigins(base: ReadonlySet<string>, authority: Authority): Set<string> {
  const host = hostKey(authority);
  return new Set([...base, ...[`http://${host}`, `https://${host}`].flatMap((value) => httpOrigin(value) ?? [])]);
}

export type HubRules = { hosts: readonly HostRule[]; origins: ReadonlySet<string> };

const WRONG_HOST = "This console does not answer under this host name";

/** The request's own path, never one a browser would read as another host (//name). */
const ownPath = (pathname: string): string => `/${pathname.replace(/^[/\\]+/u, "")}`;

/**
 * Hub mode's variant of refusal() for the host and the origin. The Host must be one of the
 * allowed hosts. A request to /api/, and a sign-in or sign-out POST, must come from one of the
 * app's own origins, never a sibling app of the same site; such a POST must say where it is from.
 */
export function hubRefusal(method: string, pathname: string, headers: IncomingHttpHeaders, rules: HubRules): Refusal | null {
  const authority = parseAuthority(headers.host);
  if (!authority || !hostAllowed(rules.hosts, authority)) return { status: 421, message: WRONG_HOST };
  // Judged as ownPath() writes it: the reload page of a link from another site loads that address,
  // so one written //x//api/... or /.//api/... must not slip past these rules on its way there.
  if (!ownPath(pathname).startsWith("/api/") && !(method === "POST" && (pathname === SIGN_IN_PATH || pathname === SIGN_OUT_PATH))) return null;
  const allowed = requestOrigins(rules.origins, authority);
  const origin = headers.origin?.toLowerCase();
  const site = headers["sec-fetch-site"] as string | undefined;
  if ((origin !== undefined && !allowed.has(origin)) || (site !== undefined && site !== "same-origin" && site !== "none")) return { status: 403, message: "Requests from another origin are refused" };
  if (method === "POST" && origin === undefined && site !== "same-origin") return { status: 403, message: "A POST needs a same-origin request" };
  return null;
}

function sameText(given: unknown, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The second layer, as in loopback mode: a read that runs a tool needs the page token, and a
 * local action needs a JSON body and the token. Hub mode asks it after the session check.
 */
export function hubActionRefusal(method: string, pathname: string, headers: IncomingHttpHeaders, token: string, atlas: Pick<ConsoleServer, "tokenHeader" | "tokenReads">): Refusal | null {
  const reload = { status: 403, message: "Reload the console page and try again" };
  if (atlas.tokenReads.has(pathname)) return sameText(headers[atlas.tokenHeader], token) ? null : reload;
  if (method !== "POST" || !pathname.startsWith("/api/action/")) return null;
  if (!/^application\/json\s*(;|$)/iu.test(headers["content-type"] ?? "")) return { status: 415, message: "Local actions need a JSON body" };
  return sameText(headers[atlas.tokenHeader], token) ? null : reload;
}

// ---- who is asking ---------------------------------------------------------------------------

/** An address as it is matched and counted: lowercase, no zone, an IPv4-mapped IPv6 address as IPv4. */
export function plainAddress(address: string): string {
  const text = address.trim().toLowerCase().replace(/%.*$/u, "");
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/u.exec(text);
  return mapped && isIP(mapped[1]) === 4 ? mapped[1] : text;
}

/** Whether an address lies in a HUB_TRUSTED_PROXY_CIDRS list. An entry that is not a CIDR or address is ignored. */
export function trustedProxies(value: string | undefined): (address: string) => boolean {
  const list = new BlockList();
  for (const entry of (value ?? "").split(",")) {
    const [text, bits, more] = entry.trim().split("/");
    if (!text || more !== undefined || (bits !== undefined && !/^\d{1,3}$/u.test(bits))) continue;
    const address = plainAddress(text);
    const family = isIP(address);
    if (!family) continue;
    // The prefix of an address written as IPv4-mapped IPv6 counts the 96 bits of the mapping.
    const mapped = family === 4 && isIP(text) === 6;
    const width = family === 4 ? 32 : 128;
    const prefix = bits === undefined ? width : Number(bits) - (mapped ? 96 : 0);
    if (prefix >= 0 && prefix <= width) list.addSubnet(address, prefix, family === 4 ? "ipv4" : "ipv6");
  }
  return (address) => {
    const plain = plainAddress(address);
    const family = isIP(plain);
    return family !== 0 && list.check(plain, family === 4 ? "ipv4" : "ipv6");
  };
}

/** An X-Forwarded-For entry as an address: bare, or with the port some proxies add. */
function forwardedAddress(entry: string): string | null {
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/u.exec(entry);
  const ported = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/u.exec(entry);
  const address = plainAddress(bracketed?.[1] ?? ported?.[1] ?? entry);
  return isIP(address) ? address : null;
}

/**
 * Who is signing in, for the rate limit: the TCP peer. Only when the peer is a trusted proxy, the
 * first X-Forwarded-For address from the right that is not one. X-Real-Ip is never read.
 */
export function clientAddress(peer: string | undefined, forwarded: string | string[] | undefined, trusted: (address: string) => boolean): string {
  const direct = plainAddress(peer ?? "");
  if (!trusted(direct)) return direct;
  const entries = [forwarded ?? []].flat().join(",").split(",").map((entry) => entry.trim()).filter(Boolean);
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const address = forwardedAddress(entries[index]);
    if (address === null) break;
    if (!trusted(address)) return address;
  }
  return direct;
}

// ---- the key ---------------------------------------------------------------------------------

/**
 * The sign-in key, read once and removed from `env` before any child process can start. With
 * `descriptor`, it is read from that file descriptor instead: the container's entrypoint hands it
 * over that way, so it is not in this process's own environment, which /proc shows for its life.
 */
export function takeKey(env: Env, descriptor?: number): string | undefined {
  const named = env[KEY_VARIABLE];
  delete env[KEY_VARIABLE];
  if (descriptor === undefined) return named;
  const text = readFileSync(descriptor, "utf8");
  closeSync(descriptor);
  return text.replace(/\n$/u, "");
}

/** Keeps only HMAC-SHA256 of the key, under a random per-process secret; digests compare in constant time. */
export function keyVerifier(key: string): (submitted: string) => boolean {
  const secret = randomBytes(32);
  const digest = (text: string): Buffer => createHmac("sha256", secret).update(text, "utf8").digest();
  const expected = digest(key);
  return (submitted) => timingSafeEqual(digest(submitted), expected);
}

/** Why Hub mode must not start, or null. The message never contains the key. */
export function startupProblem(key: string | undefined, env: Env): string | null {
  if (!key) return `Hub mode needs the app's sign-in key in ${KEY_VARIABLE}. ${KEY_ADVICE}`;
  if (key.length < MIN_KEY_LENGTH) return `The sign-in key in ${KEY_VARIABLE} is shorter than ${MIN_KEY_LENGTH} characters. ${KEY_ADVICE}`;
  if (key.length > MAX_KEY_LENGTH) return `The sign-in key in ${KEY_VARIABLE} is longer than ${MAX_KEY_LENGTH} characters. ${KEY_ADVICE}`;
  if (env.CI_AGENT_SYNC_DESKTOP || env.CI_AGENT_SYNC_TUI) return "Hub mode serves the CI Hub only: unset CI_AGENT_SYNC_DESKTOP and CI_AGENT_SYNC_TUI, which belong to the desktop app and the terminal console.";
  if (!hostRules(env).length) return "Hub mode has no allowed host. The CI Hub sets APP_PUBLIC_HOSTNAME, APP_URL, APP_INTERNAL_AUTHORITY or HUB_GATEWAY_ALLOWED_HOSTS; without the Hub, set one of them to the name the console is opened by.";
  return null;
}

// ---- sessions and the rate limit -------------------------------------------------------------

type Session = { created: number; lastSeen: number; host: string };

/** Server-side sessions, each tied to the host it started on. A restart ends them all. */
export class SessionStore {
  private readonly sessions = new Map<string, Session>();
  private readonly now: () => number;
  private readonly ended: (id: string) => void;

  constructor(now: () => number, ended: (id: string) => void = () => {}) {
    this.now = now;
    this.ended = ended;
  }

  get size(): number {
    return this.sessions.size;
  }

  /** A new session on `host` with a fresh random id; when full, the least recently seen one ends. */
  create(host: string): string {
    this.sweep();
    while (this.sessions.size >= MAX_SESSIONS) {
      const [oldest] = [...this.sessions].reduce((a, b) => (b[1].lastSeen < a[1].lastSeen ? b : a));
      this.end(oldest);
    }
    const id = randomBytes(32).toString("base64url");
    const now = this.now();
    this.sessions.set(id, { created: now, lastSeen: now, host });
    return id;
  }

  /** True for a live session on its own host. A request counts as activity unless `activity` is false. */
  use(id: string, host: string, activity = true): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    if (this.expired(session)) {
      this.end(id);
      return false;
    }
    if (session.host !== host) return false;
    if (activity) session.lastSeen = this.now();
    return true;
  }

  end(id: string): void {
    if (this.sessions.delete(id)) this.ended(id);
  }

  sweep(): void {
    for (const [id, session] of this.sessions) if (this.expired(session)) this.end(id);
  }

  private expired(session: Session): boolean {
    const now = this.now();
    return now - session.created >= SESSION_LIFETIME_MS || now - session.lastSeen >= SESSION_IDLE_MS;
  }
}

type Failures = { recent: number[]; blocks: number; until: number; last: number };

/**
 * Limits failed sign-ins. Five failures by one client within 15 minutes block it, for 15 minutes
 * at first and twice as long each time after, up to a day; a success clears its count. Fifty
 * failures by anyone within 15 minutes block everyone until the oldest of them age out.
 */
export class SignInLimiter {
  private readonly clients = new Map<string, Failures>();
  private all: number[] = [];
  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  /** The seconds this client must wait before its key is compared, or 0. */
  wait(client: string): number {
    const now = this.now();
    this.all = this.all.filter((at) => now - at < FAILURE_WINDOW_MS);
    let until = this.clients.get(client)?.until ?? 0;
    if (this.all.length >= GLOBAL_FAILURES) until = Math.max(until, this.all[this.all.length - GLOBAL_FAILURES] + FAILURE_WINDOW_MS);
    return until > now ? Math.ceil((until - now) / 1000) : 0;
  }

  fail(client: string): void {
    const now = this.now();
    // A client quiet for a day after its last block is forgotten.
    for (const [name, record] of this.clients) if (now - Math.max(record.until, record.last) > MAX_BLOCK_MS) this.clients.delete(name);
    this.all.push(now);
    const record = this.clients.get(client) ?? { recent: [], blocks: 0, until: 0, last: now };
    record.recent = [...record.recent.filter((at) => now - at < FAILURE_WINDOW_MS), now];
    record.last = now;
    if (record.recent.length >= CLIENT_FAILURES) {
      record.until = now + Math.min(FAILURE_WINDOW_MS * 2 ** record.blocks, MAX_BLOCK_MS);
      record.blocks += 1;
      record.recent = [];
    }
    this.clients.set(client, record);
  }

  succeed(client: string): void {
    this.clients.delete(client);
  }
}

// ---- cookies and pages -----------------------------------------------------------------------

export function sessionCookie(id: string, secure: boolean, maxAge: number = SESSION_LIFETIME_MS / 1000): string {
  return `${secure ? SECURE_COOKIE : PLAIN_COOKIE}=${id}; Path=/; HttpOnly; ${secure ? "Secure; " : ""}SameSite=Strict; Max-Age=${maxAge}`;
}

const CLEARED_COOKIES = [sessionCookie("", true, 0), sessionCookie("", false, 0)];

/** The session ids a request presents, __Host-agent-sync first. */
function presented(headers: IncomingHttpHeaders): string[] {
  const pairs = (headers.cookie ?? "").split(";").map((part) => {
    const at = part.indexOf("=");
    return at < 0 ? { name: "", value: "" } : { name: part.slice(0, at).trim(), value: part.slice(at + 1).trim() };
  });
  return [SECURE_COOKIE, PLAIN_COOKIE].flatMap((name) => pairs.filter((pair) => pair.name === name && pair.value).map((pair) => pair.value)).slice(0, 8);
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (text: string): string => text.replace(/[&<>"']/gu, (char) => ESCAPES[char]);

const STYLE = ":root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;background:Canvas;color:CanvasText}main{box-sizing:border-box;width:min(26rem,100vw - 2rem);padding:1.5rem;border:1px solid GrayText;border-radius:.75rem}h1{font-size:1.25rem;margin:0 0 .5rem}p{line-height:1.5}label{display:block;font-weight:600;margin-bottom:.35rem}input,button{box-sizing:border-box;width:100%;font:inherit;padding:.6rem .75rem;border-radius:.5rem}input{border:1px solid GrayText;margin-bottom:1rem;background:Field;color:FieldText}button{border:0;background:#0f6b5f;color:#fff;font-weight:600;cursor:pointer}.error{color:#b42318}@media (prefers-color-scheme:dark){.error{color:#ff9c91}}code{overflow-wrap:anywhere}";

function htmlPage(title: string, ...lines: string[]): string {
  return ["<!doctype html>", '<html lang="en">', "<head>", '<meta charset="utf-8">', '<meta name="viewport" content="width=device-width, initial-scale=1">', `<title>${title}</title>`, `<style>${STYLE}</style>`, "</head>", "<body>", "<main>", ...lines.filter(Boolean), "</main>", "</body>", "</html>", ""].join("\n");
}

function signInPage(message?: string): string {
  return htmlPage(
    "Sign in · CI Agent Sync",
    "<h1>CI Agent Sync</h1>",
    "<p>Sign in with this app's key. It is set in the app's settings in the CI Hub.</p>",
    message ? `<p class="error" role="alert">${escapeHtml(message)}</p>` : "",
    // No action: the form posts to this page's own address, so a # link survives the sign-in.
    '<form method="post">',
    '<label for="key">Sign-in key</label>',
    '<input id="key" name="key" type="password" autocomplete="current-password" required autofocus>',
    '<button type="submit">Sign in</button>',
    "</form>",
  );
}

function perPortPage(host: string): string {
  return htmlPage(
    "Open from the CI Hub · CI Agent Sync",
    "<h1>Open this console from the CI Hub</h1>",
    `<p>This address, <code>${escapeHtml(host)}</code>, reaches the console without the Hub sign-in, and every app on the Hub shares its host name, so a session cookie set here would be sent to those apps too. The console does not take its key here.</p>`,
    "<p>Open the app from the Hub through Public Web or Tailscale Services.</p>",
  );
}

/**
 * For a link from another site without a session: browsers withhold a SameSite=Strict cookie from
 * it, so this page loads the same address again from this origin, which sends the cookie. The
 * refresh names the address: with a # link in the address bar, a bare refresh would only scroll.
 */
function reloadPage(path: string, address: string): string {
  return `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta http-equiv="refresh" content="0;url=${escapeHtml(address)}">\n<title>CI Agent Sync</title>\n</head>\n<body>\n<p><a href="${escapeHtml(path)}">Continue</a></p>\n</body>\n</html>\n`;
}

/** A request a browser makes to show a page, which a redirect to the sign-in page serves. */
export function isNavigation(method: string, headers: IncomingHttpHeaders): boolean {
  return method === "GET" && (headers["sec-fetch-mode"] === "navigate" || headers["sec-fetch-dest"] === "document" || (headers.accept ?? "").includes("text/html"));
}

/** Per-port Tailscale Serve: the node's own .ts.net name on a port other than 443. It skips the Hub. */
export function skipsHub(authority: Authority): boolean {
  return authority.name.endsWith(".ts.net") && authority.port !== undefined && authority.port !== 443;
}

// ---- the server ------------------------------------------------------------------------------

const jsonError = (status: number, message: string): Reply => ({ status, type: JSON_TYPE, body: JSON.stringify({ status: "error", message }) });

function signInForm(status: number, message?: string, headers: Record<string, string> = {}): Reply {
  // same-origin, not no-referrer: under no-referrer a browser posts the form with Origin: null.
  return { status, type: HTML_TYPE, body: signInPage(message), headers: { "Content-Security-Policy": SIGN_IN_POLICY, "Referrer-Policy": "same-origin", ...headers } };
}

function tooMany(seconds: number): Reply {
  const minutes = Math.ceil(seconds / 60);
  return signInForm(429, `Too many failed sign-ins. Try again in ${minutes === 1 ? "a minute" : `${minutes} minutes`}.`, { "Retry-After": String(seconds) });
}

function signInNeeded(method: string, url: URL, headers: IncomingHttpHeaders): Reply {
  if (!isNavigation(method, headers)) return { status: 401, type: JSON_TYPE, body: JSON.stringify({ error: "Sign in required", signIn: SIGN_IN_PATH }) };
  const site = headers["sec-fetch-site"];
  if (site === "cross-site" || site === "same-site") {
    const path = ownPath(url.pathname);
    return { status: 200, type: HTML_TYPE, body: reloadPage(path, `${path}${url.search}`), headers: { "Content-Security-Policy": RELOAD_POLICY } };
  }
  return { status: 303, type: TEXT_TYPE, body: "", headers: { Location: SIGN_IN_PATH } };
}

/**
 * A prototype frame in Hub mode. Its comment script posts to, and its headers name, only the
 * console origin given as `parent`, when that is one of this request's own origins.
 */
function hubPrototype(url: URL, headers: IncomingHttpHeaders, origins: ReadonlySet<string>): Reply {
  const asked = url.searchParams.get("parent") ?? "";
  const parent = origins.has(asked) ? asked : "";
  const page = prototypePage(url.searchParams.get("repo"), url.searchParams.get("name"), parent, headers["sec-fetch-dest"] as string | undefined);
  // prototypeHeaders() names http origins only, and CSP cannot name an IPv6 address.
  const named = parent && !parent.includes("[") ? ` ${parent}` : "";
  return { ...page, headers: { ...page.headers, "Content-Security-Policy": `${PROTOTYPE_SANDBOX}; frame-ancestors 'self'${named}` } };
}

/** The Hub shows its own "starting" page for any 502 or 504, so an upstream failure answers 503. */
export function withoutGatewayStatus(reply: Reply): Reply {
  if (reply.status !== 502 && reply.status !== 504) return reply;
  const body = reply.type.startsWith("application/json") ? reply.body : JSON.stringify({ status: "error", message: reply.body.trim() });
  return { ...reply, status: 503, type: JSON_TYPE, body };
}

/** The body as text, or null when it is over `limit` bytes. */
function readBounded(request: IncomingMessage, limit: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    request.on("end", () => resolve(size > limit ? null : Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

export type HubOptions = {
  env: Env;
  /** Whether a submitted key is the app's key: keyVerifier(). */
  verify: (submitted: string) => boolean;
  /** The page token of this launch. */
  token: string;
  bind: string;
  /** The clock of sessions and the rate limit. */
  now?: () => number;
  events?: EventHub;
};

// ---- new projects ---------------------------------------------------------------------------

/** Why no git repository was started in `target`, or undefined once there is one. */
async function startRepository(target: string): Promise<string | undefined> {
  // Git is started only in a folder of its own, never where a link in its place leads.
  if (!lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) return "the new folder is not a folder of its own";
  // The Hub may make every file in its data folder executable, which git must not report.
  for (const args of [["init", "--quiet", "--initial-branch=main"], ["config", "core.filemode", "false"]]) {
    // Always the new folder's own repository, never one an inherited GIT_DIR names.
    const result = await runCommandAsync("git", args, { cwd: target, env: { GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
    if (result.exitCode !== 0) return safeDetail(result.stderr || result.errorCode || `git ${args[0]} stopped`, 300);
  }
  return undefined;
}

/**
 * New app in Hub mode. The console lists only git repositories and has no terminal, so the new
 * folder gets one here. Its next steps leave out the agentctl ones, which the console does itself
 * (the image puts no agentctl on PATH), and the dev server, which would listen on the container's
 * own loopback.
 */
export const HUB_ACTIONS: Required<ActionHooks> = {
  async afterScaffold(target, answer) {
    const failure = await startRepository(target);
    const steps = (answer.next_steps as string[]).filter((step) => !step.includes("agentctl") && !step.startsWith("npm run dev"));
    if (failure !== undefined) return { ...answer, status: "warn", next_steps: steps, message: `${answer.message}, but git could not start a repository there, so the console does not list it: ${failure}` };
    return { ...answer, next_steps: steps.map((step) => step.replace(/ && git init$/u, "")), message: `${answer.message} as a git repository. Check it and sign it off here in the console.` };
  },
};

export type HubServer = { server: Server; hosts: readonly HostRule[]; sessions: SessionStore; close(done?: () => void): void };

/** The Hub mode server, not yet listening. */
export function createHubServer(atlas: ConsoleServer, options: HubOptions): HubServer {
  const now = options.now ?? Date.now;
  const rules: HubRules = { hosts: hostRules(options.env), origins: baseOrigins(options.env) };
  const trusted = trustedProxies(options.env.HUB_TRUSTED_PROXY_CIDRS);
  const events = options.events ?? createEventHub();
  const limiter = new SignInLimiter(now);
  // The live streams of each session, so they end with it.
  const streams = new Map<string, Set<ServerResponse>>();
  const sessions = new SessionStore(now, (id) => {
    for (const stream of streams.get(id) ?? []) stream.end();
    streams.delete(id);
  });

  function follow(id: string, stream: ServerResponse): void {
    const open = streams.get(id) ?? new Set<ServerResponse>();
    streams.set(id, open.add(stream));
    stream.on("close", () => {
      open.delete(stream);
      if (open.size === 0 && streams.get(id) === open) streams.delete(id);
    });
  }

  async function signIn(request: IncomingMessage, response: ServerResponse, method: string, authority: Authority): Promise<Reply> {
    if (method !== "GET" && method !== "HEAD" && method !== "POST") return jsonError(405, "Use GET or POST to sign in");
    if (skipsHub(authority)) return { status: 403, type: HTML_TYPE, body: perPortPage(hostKey(authority)), headers: { "Content-Security-Policy": NOTICE_POLICY, "Referrer-Policy": "no-referrer" } };
    if (method !== "POST") return signInForm(200);
    // A browser names the origin of every form it posts, and hubRefusal() refused any other.
    const origin = request.headers.origin?.toLowerCase();
    if (origin === undefined) return jsonError(403, "Sign in from this console's own sign-in page");
    if (!/^application\/x-www-form-urlencoded\s*(;|$)/iu.test(request.headers["content-type"] ?? "")) return jsonError(415, "Sign-in takes the form of the sign-in page");
    const client = clientAddress(request.socket.remoteAddress, request.headers["x-forwarded-for"], trusted);
    const early = limiter.wait(client);
    if (early) return tooMany(early);
    const body = await readBounded(request, MAX_SIGN_IN_BYTES);
    if (body === null) return jsonError(413, "The sign-in form is too large");
    // Asked again right before the comparison: nothing else runs between this and the count.
    const wait = limiter.wait(client);
    if (wait) return tooMany(wait);
    if (!options.verify(new URLSearchParams(body).get("key") ?? "")) {
      limiter.fail(client);
      return signInForm(401, "That key did not match.");
    }
    limiter.succeed(client);
    // A new sign-in replaces the browser's session; its id is never one a client sent.
    for (const id of presented(request.headers)) sessions.end(id);
    response.setHeader("Set-Cookie", sessionCookie(sessions.create(hostKey(authority)), origin.startsWith("https://")));
    return { status: 303, type: TEXT_TYPE, body: "", headers: { Location: "/" } };
  }

  function signOut(request: IncomingMessage, response: ServerResponse): Reply {
    for (const id of presented(request.headers)) sessions.end(id);
    response.setHeader("Set-Cookie", CLEARED_COOKIES);
    return { status: 303, type: TEXT_TYPE, body: "", headers: { Location: SIGN_IN_PATH } };
  }

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method || "GET";
    const answer = (reply: Reply): void => {
      // A refusal may leave the body unread; read it off the socket.
      request.resume();
      const { status, type, body, headers } = withoutGatewayStatus(reply);
      atlas.send(response, status, type, body, method, headers);
    };
    const misdirected: Reply = { status: 421, type: TEXT_TYPE, body: `${WRONG_HOST}\n` };
    let url: URL;
    try {
      url = new URL(request.url || "/", "http://127.0.0.1");
    } catch {
      // A target that is no address, such as //[ : refused, by its host first, rather than failing.
      const authority = parseAuthority(request.headers.host);
      return answer(authority && hostAllowed(rules.hosts, authority) ? jsonError(400, "The request address is not valid") : misdirected);
    }
    // The container's health check, from any host name; it says nothing about this server.
    if (url.pathname === HEALTH_PATH && (method === "GET" || method === "HEAD")) return answer({ status: 200, type: JSON_TYPE, body: '{"ok":true}' });
    const refused = hubRefusal(method, url.pathname, request.headers, rules);
    if (refused) return answer(refused.status === 421 ? misdirected : jsonError(refused.status, refused.message));
    // hubRefusal() allowed this Host, so it parses.
    const authority = parseAuthority(request.headers.host) as Authority;
    if (url.pathname === SIGN_IN_PATH) return answer(await signIn(request, response, method, authority));
    if (url.pathname === SIGN_OUT_PATH && method === "POST") return answer(signOut(request, response));
    // Activity is what the person does: opening or reloading a page, and what the console asks
    // soon after a click or a key press. The live stream, what the page asks by itself
    // (PROBE_HEADER: its session probe and its reloads after live events, a reconnect or coming
    // back into view) and the console's files, which a redraw may load again, are not: a tab
    // nobody uses must be signed out after an hour.
    const activity = url.pathname !== EVENTS_PATH && request.headers[PROBE_HEADER] === undefined && (url.pathname.startsWith("/api/") || isNavigation(method, request.headers));
    const session = presented(request.headers).find((id) => sessions.use(id, hostKey(authority), activity));
    if (session === undefined) return answer(signInNeeded(method, url, request.headers));
    const check: Check = (verb, pathname, headers) => hubActionRefusal(verb, pathname, headers, options.token, atlas);
    // The live check events stay open, so they skip the buffered routes.
    if (url.pathname === EVENTS_PATH) {
      const tokenRefused = check(method, url.pathname, request.headers);
      const reply = tokenRefused ? jsonError(tokenRefused.status, tokenRefused.message) : events.serve(request, response);
      if (reply) return answer(reply);
      follow(session, response);
      return;
    }
    if (url.pathname === PROTOTYPE_PATH && (method === "GET" || method === "HEAD")) return answer(hubPrototype(url, request.headers, requestOrigins(rules.origins, authority)));
    const address = server.address();
    const boundary: Boundary = { port: typeof address === "object" && address ? address.port : 0, bind: options.bind, allowRemote: true, token: options.token };
    // handle() reads the body itself, so nothing resumes the request before it.
    let reply = await atlas.handle(request, boundary, check, HUB_ACTIONS);
    if (url.pathname === RUNTIME_PATH && reply.status === 200) reply = { ...reply, body: JSON.stringify({ ...JSON.parse(reply.body), hub: true }) };
    // A static file comes as bytes; the console's own pages, which carry the token, as text.
    const tokenMeta = `<meta name="agent-atlas-token" content="${options.token}" />`;
    if (typeof reply.body === "string" && reply.body.includes(tokenMeta)) reply = { ...reply, body: reply.body.replace(tokenMeta, `${tokenMeta}\n    ${HUB_META}`) };
    answer(reply);
  }

  const server = createServer(async (request, response) => {
    try {
      await serve(request, response);
    } catch (error) {
      // Errors name no cookie, header or submitted value: only the failure itself.
      if (response.headersSent) response.destroy();
      else atlas.send(response, 500, TEXT_TYPE, `CI Agent Sync error: ${atlas.publicDetail(error)}\n`, request.method);
    }
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 65_000;
  server.keepAliveTimeout = 5_000;
  const sweep = setInterval(() => sessions.sweep(), SWEEP_MS);
  sweep.unref();

  return {
    server,
    hosts: rules.hosts,
    sessions,
    close(done) {
      clearInterval(sweep);
      events.close();
      server.close(() => done?.());
      server.closeAllConnections();
    },
  };
}

/**
 * What is wrong with how --bind, --port or --key-fd is given, else undefined. Only "--flag value"
 * is read, and only the first: a second one, or "--flag=value", would be ignored without a word.
 * The container's extra arguments come after the entry point's own.
 */
function flagProblem(args: readonly string[]): string | undefined {
  for (const flag of ["--bind", "--port", "--key-fd"]) {
    const given = args.filter((argument) => argument === flag || argument.startsWith(`${flag}=`));
    if (given.length > 1) return `${flag} is given more than once.`;
    if (given.length === 1 && given[0] !== flag) return `${flag}=... is not read: give the value as the next argument.`;
  }
  return undefined;
}

/** `agent-atlas --hub`: run the console as a CI Hub app until a signal stops it. */
export async function startHubAtlas(args: readonly string[], atlas: ConsoleServer, env: Env = process.env): Promise<number> {
  const value = (flag: string): string | undefined => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const misread = flagProblem(args);
  if (misread) {
    delete env[KEY_VARIABLE];
    console.error(`${misread} In the container the entry point sets --bind, --port and --key-fd; set CI_AGENT_SYNC_PORT to change the port, which the health check follows too.`);
    return 2;
  }
  const descriptor = args.includes("--key-fd") ? Number(value("--key-fd")) : undefined;
  if (descriptor !== undefined && !(Number.isInteger(descriptor) && descriptor >= 3)) {
    console.error(`Invalid --key-fd: ${value("--key-fd")}; name a file descriptor of 3 or more`);
    return 2;
  }
  // The key leaves the environment here, before anything can start a child.
  let key: string | undefined;
  try {
    key = takeKey(env, descriptor);
  } catch (error) {
    console.error(`Could not read the sign-in key from descriptor ${descriptor}: ${safeDetail(error)}`);
    return 2;
  }
  const problem = startupProblem(key, env);
  if (problem) {
    console.error(problem);
    return 2;
  }
  const portValue = value("--port") ?? "8787";
  const port = Number(portValue);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    console.error(`Invalid port: ${portValue}`);
    return 2;
  }
  const bind = value("--bind") ?? "0.0.0.0";
  const hub = createHubServer(atlas, { env, verify: keyVerifier(key as string), token: randomBytes(32).toString("base64url"), bind });
  key = undefined;
  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error): void => { hub.server.off("error", onError); rejectListen(error); };
      hub.server.once("error", onError);
      hub.server.listen(port, bind, () => { hub.server.off("error", onError); resolveListen(); });
    });
  } catch (error) {
    console.error(`Could not start CI Agent Sync on ${bind}:${port}: ${safeDetail(error)}`);
    hub.close();
    return 1;
  }
  const address = hub.server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  if (!args.includes("--quiet")) console.log(`CI Agent Sync (Hub mode) listening on ${bind.includes(":") ? `[${bind}]` : bind}:${actualPort}; allowed hosts: ${hub.hosts.length}`);
  await new Promise<void>((resolveStop) => {
    let stopping = false;
    const stop = (): void => {
      if (stopping) return;
      stopping = true;
      hub.close(resolveStop);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
}
