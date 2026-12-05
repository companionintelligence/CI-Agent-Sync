// Hub mode (src/hub-mode.ts): the host allowlist, the trusted proxies, the key, the rate limit
// and the sessions on their own; then a Hub mode server on port 0, with an injected clock, for
// every rule of its requests; the page's side (web/console/src/hub.ts) against fakes; the CLI;
// and the container image's files, its entry point and its health check.
// Every test key is made here, at random.

import "./run-state.test.ts";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { buildSync } from "esbuild";
import { HUB_CONSOLE, PAGE_POLICY, TOKEN_HEADER } from "./atlas-web.ts";
import { ROOT, childEnv, readYaml } from "./core.ts";
import {
  CLIENT_FAILURES, FAILURE_WINDOW_MS, GLOBAL_FAILURES, HUB_ACTIONS, HUB_META, KEY_ADVICE, MAX_BLOCK_MS, MAX_SESSIONS, PLAIN_COOKIE, PROBE_HEADER, RELOAD_POLICY, SECURE_COOKIE,
  SESSION_IDLE_MS, SESSION_LIFETIME_MS, SIGN_IN_POLICY, SessionStore, SignInLimiter, baseOrigins, clientAddress, createHubServer, hostAllowed,
  hostRules, hubRequested, keyVerifier, parseAuthority, sessionCookie, startHubAtlas, startupProblem, takeKey, trustedProxies, withoutGatewayStatus,
  type ConsoleServer, type HubServer,
} from "./hub-mode.ts";
import { browser as fakeBrowser } from "./live.test.ts";
import { PROTOTYPE_SANDBOX } from "./prototypes.ts";
import { FLOW_HTML } from "./prototypes.test.ts";
import { createEventHub } from "./run-events.ts";
import { RUN_LOG_FILE, appendRun, type RunRecord } from "./run-log.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The promise, or a failure naming `what` once `ms` pass; the timer never outlives it. */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** What this process writes to stdout and stderr while `task` runs. */
async function written(task: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const saved = { stdout: process.stdout.write, stderr: process.stderr.write };
  const keep = ((chunk: string | Uint8Array, encoding?: unknown, done?: unknown) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
    const callback = typeof encoding === "function" ? encoding : done;
    if (typeof callback === "function") callback();
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = keep;
  process.stderr.write = keep;
  try {
    await task();
    await sleep(20);
  } finally {
    process.stdout.write = saved.stdout;
    process.stderr.write = saved.stderr;
  }
  return chunks.join("");
}

/** A sign-in key of the shape the Hub's field makes: 32 random characters. */
const newKey = (): string => randomBytes(24).toString("base64url");

const PUBLIC = "agent-sync.example.test";
const TUNNEL = "agent-sync-tunnel.lan.example.test";
const LOCAL = "127.0.0.1:18802";
const PUBLIC_ORIGIN = `https://${PUBLIC}`;

/** What a CI Hub writes into app.env, as far as Hub mode reads it. */
const HUB_ENV = {
  APP_PUBLIC_HOSTNAME: PUBLIC,
  APP_PUBLIC_URL: PUBLIC_ORIGIN,
  APP_URL: PUBLIC_ORIGIN,
  APP_INTERNAL_AUTHORITY: LOCAL,
  APP_DOMAIN: "agent-sync.store.example.test",
  APP_LOCAL_DOMAIN: "agent-sync-org.lan.example.test",
  HUB_GATEWAY_ALLOWED_HOSTS: `${TUNNEL},.ts.net,host.docker.internal`,
  // The test connects from 127.0.0.1, so it stands in for the Hub's proxy.
  HUB_TRUSTED_PROXY_CIDRS: "127.0.0.1/32,172.30.0.0/16",
};

type Answer = { status: number; headers: IncomingHttpHeaders; text: string };

// node:http, not fetch: a test must send any Host, Origin and Sec-Fetch-* header.
function call(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Answer> {
  return within(new Promise<Answer>((resolve, reject) => {
    const sent = httpRequest({ host: "127.0.0.1", port, method, path, headers: { ...(body === undefined ? {} : { "content-length": String(Buffer.byteLength(body)) }), ...headers } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, text: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    });
    sent.on("error", reject);
    sent.end(body);
  }), 20_000, `${method} ${path}`);
}

type Stream = { status: number; waitFor(text: string): Promise<void>; ended: Promise<void>; close(): void };

function openStream(port: number, headers: Record<string, string>): Promise<Stream> {
  return within(new Promise<Stream>((resolve, reject) => {
    const sent = httpRequest({ host: "127.0.0.1", port, path: "/api/console/events", headers }, (response) => {
      let text = "";
      const waiting: Array<() => void> = [];
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        text += chunk;
        for (const check of waiting) check();
      });
      const ended = new Promise<void>((done) => {
        response.on("end", done);
        response.on("close", done);
      });
      response.on("error", () => {});
      resolve({
        status: response.statusCode ?? 0,
        waitFor: (expected) => within(new Promise<void>((found) => {
          const check = (): void => { if (text.includes(expected)) found(); };
          waiting.push(check);
          check();
        }), 5_000, `${expected} on the stream`),
        ended,
        close: () => sent.destroy(),
      });
    });
    sent.on("error", reject);
    sent.end();
  }), 5_000, "opening the stream");
}

/** The `name=value` of the first cookie an answer sets. */
const cookieOf = (answer: Answer): string => String(answer.headers["set-cookie"]?.[0] ?? "").split(";")[0];

type SignIn = { key: string; host?: string; origin?: string; client?: string; headers?: Record<string, string>; body?: string };

function signIn(port: number, options: SignIn): Promise<Answer> {
  const host = options.host ?? TUNNEL;
  const headers: Record<string, string> = { host, origin: options.origin ?? PUBLIC_ORIGIN, "content-type": "application/x-www-form-urlencoded", ...(options.client ? { "x-forwarded-for": options.client } : {}), ...options.headers };
  return call(port, "POST", "/signin", headers, options.body ?? new URLSearchParams({ key: options.key }).toString());
}

/** A signed-in cookie, or a failure. */
async function session(port: number, options: SignIn): Promise<string> {
  const answer = await signIn(port, options);
  assert(answer.status === 303 && cookieOf(answer) !== "", `sign-in answered ${answer.status}: ${answer.text.slice(0, 200)}`);
  return cookieOf(answer);
}

type Rig = { hub: HubServer; port: number; key: string; token: string; stateFile: string; advance(ms: number): void; close(): Promise<void> };

async function rig(dir: string, env: Record<string, string> = HUB_ENV, atlas: ConsoleServer = HUB_CONSOLE): Promise<Rig> {
  const key = newKey();
  const token = randomBytes(32).toString("base64url");
  const stateFile = join(dir, `state-${randomBytes(4).toString("hex")}`, RUN_LOG_FILE);
  let clock = Date.parse("2026-12-03T00:00:00Z");
  const hub = createHubServer(atlas, { env, verify: keyVerifier(key), token, bind: "127.0.0.1", now: () => clock, events: createEventHub({ file: stateFile, pollMs: 50, keepaliveMs: 100 }) });
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", () => resolve()));
  const port = (hub.server.address() as AddressInfo).port;
  return { hub, port, key, token, stateFile, advance: (ms) => { clock += ms; }, close: () => new Promise((resolve) => hub.close(resolve)) };
}

async function withTemp<T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> {
  // realpath: on macOS the temporary folder sits behind a symbolic link.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `agent-sync-${prefix}-`)));
  try {
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function hostChecks(): void {
  const parsed = (value: string) => JSON.stringify(parseAuthority(value));
  assert(parsed("Agent.Example.TEST:443") === JSON.stringify({ name: "agent.example.test", port: 443 }), "a Host was not lowercased");
  assert(parsed("[FD00:0::1]:80") === JSON.stringify({ name: "[fd00::1]", port: 80 }), `an IPv6 Host was not made canonical: ${parsed("[FD00:0::1]:80")}`);
  for (const value of ["", ":80", "::1", "a b", "name:70000", "user@host", "host/path", "[10.0.0.1]"]) assert(parseAuthority(value) === null, `${JSON.stringify(value)} parsed as a Host`);

  const allowed = (env: Record<string, string>, host: string): boolean => {
    const authority = parseAuthority(host);
    return authority !== null && hostAllowed(hostRules(env), authority);
  };
  const cases: Array<[Record<string, string>, string[], string[]]> = [
    [{ APP_PUBLIC_HOSTNAME: "Agent.example.test" }, ["agent.example.test", "AGENT.EXAMPLE.TEST:443"], ["agent.example.test:80", "agent.example.test:8443", "other.example.test", "agent.example.test.attacker.test"]],
    [{ APP_PUBLIC_URL: "https://x.example.test" }, ["x.example.test", "x.example.test:443"], ["x.example.test:80"]],
    [{ APP_URL: "http://192.168.1.5:18802" }, ["192.168.1.5:18802"], ["192.168.1.5", "192.168.1.5:80", "192.168.1.6:18802"]],
    [{ APP_BASE_URL: "http://base.example.test" }, ["base.example.test", "base.example.test:80"], ["base.example.test:443"]],
    [{ APP_INTERNAL_AUTHORITY: "[fd00::1]:18802" }, ["[fd00:0:0::1]:18802"], ["[fd00::2]:18802", "[fd00::1]"]],
    // A Hub whose INTERNAL_IP is a LAN address writes that here, and no other name is allowed for it.
    [{ APP_INTERNAL_AUTHORITY: "192.168.1.5:18802" }, ["192.168.1.5:18802"], ["127.0.0.1:18802", "localhost:18802", "192.168.1.5"]],
    [{ APP_DOMAIN: "app.example.test" }, ["app.example.test", "app.example.test:80", "app.example.test:443"], ["app.example.test:8080"]],
    [{ APP_LOCAL_DOMAIN: "a-org.lan.test:8443" }, ["a-org.lan.test:8443"], ["a-org.lan.test", "a-org.lan.test:443"]],
    [{ HUB_GATEWAY_ALLOWED_HOSTS: ".ts.net, host.docker.internal ,gateway.test:9000" }, ["node.tail1234.ts.net", "x.y.ts.net:12345", "host.docker.internal", "host.docker.internal:18802", "gateway.test:9000"], ["ts.net", "evilts.net", "node.ts.net.attacker.test", "gateway.test", "gateway.test:80", "192.168.0.1"]],
    // A suffix never allows an address, and a value that is no host allows nothing.
    [{ HUB_GATEWAY_ALLOWED_HOSTS: ".1,.168.1.1,bad host,/,", APP_URL: "ftp://files.example.test", APP_DOMAIN: "not a host" }, [], ["192.168.1.1", "files.example.test", "anything"]],
    [{}, [], ["localhost", "127.0.0.1", "127.0.0.1:8787"]],
  ];
  for (const [env, yes, no] of cases) {
    for (const host of yes) assert(allowed(env, host), `${host} is not allowed with ${JSON.stringify(env)}`);
    for (const host of no) assert(!allowed(env, host), `${host} is allowed with ${JSON.stringify(env)}`);
  }
  const origins = [...baseOrigins({ APP_PUBLIC_HOSTNAME: PUBLIC, APP_PUBLIC_URL: `${PUBLIC_ORIGIN}:443/path`, APP_URL: "http://127.0.0.1:18802", APP_BASE_URL: "not a url" })].sort();
  assert(JSON.stringify(origins) === JSON.stringify(["http://127.0.0.1:18802", PUBLIC_ORIGIN].sort()), `the app's origins are ${origins.join(", ")}`);
  // The other names the Hub gives are hosts to answer on, never origins to take requests from.
  assert([...baseOrigins(HUB_ENV)].join() === PUBLIC_ORIGIN, `the app's origins in a Hub are ${[...baseOrigins(HUB_ENV)].join(", ")}`);
  assert(hubRequested(["--hub"], {}) && hubRequested([], { CI_AGENT_SYNC_HUB: "1" }) && !hubRequested(["--port", "0"], {}) && !hubRequested([], { CI_AGENT_SYNC_HUB: "0" }), "Hub mode is not chosen by --hub or CI_AGENT_SYNC_HUB=1 alone");
}

function proxyChecks(): void {
  const trusted = trustedProxies("10.0.0.0/8, 172.18.0.2 ,fd00::/8, ::ffff:192.168.1.0/120,junk,1.2.3.4/33,2001:db8::1/129,10.0.0.0/8/9,");
  for (const address of ["10.1.2.3", "::ffff:10.0.0.1", "::FFFF:10.200.0.1", "172.18.0.2", "fd00::5", "fd12:3456::1", "192.168.1.77", "::ffff:192.168.1.1"]) assert(trusted(address), `${address} is not trusted`);
  for (const address of ["11.0.0.1", "172.18.0.3", "fe80::1", "192.168.2.1", "1.2.3.4", "2001:db8::1", "", "garbage", "::1"]) assert(!trusted(address), `${address} is trusted`);
  assert(!trustedProxies(undefined)("127.0.0.1"), "an unset list trusts an address");

  const client = (peer: string, forwarded: string | string[] | undefined) => clientAddress(peer, forwarded, trusted);
  assert(client("::ffff:10.0.0.9", "198.51.100.7, 203.0.113.7, 10.0.0.2") === "203.0.113.7", "X-Forwarded-For was not walked from the right past the trusted proxies");
  assert(client("10.0.0.9", ["198.51.100.1", "203.0.113.8:5555, 10.0.0.2"]) === "203.0.113.8", "a repeated header or a ported entry was misread");
  assert(client("10.0.0.9", "[2001:db8::7]:443") === "2001:db8::7", "a bracketed IPv6 entry was misread");
  // An untrusted peer is the client, whatever it claims.
  assert(client("203.0.113.99", "198.51.100.1") === "203.0.113.99", "X-Forwarded-For was taken from an untrusted peer");
  assert(client("10.0.0.9", "10.0.0.3, 10.0.0.2") === "10.0.0.9" && client("10.0.0.9", "198.51.100.1, nonsense") === "10.0.0.9" && client("10.0.0.9", undefined) === "10.0.0.9", "without a client address the peer is not the client");
}

function keyChecks(): void {
  const key = newKey();
  const verify = keyVerifier(key);
  assert(verify(key), "the key does not verify");
  for (const wrong of ["", key.slice(0, -1), `${key}x`, `${key} `, ` ${key}`, key.toUpperCase() === key ? key.toLowerCase() : key.toUpperCase(), "x".repeat(10_000)]) assert(!verify(wrong), `a wrong key of length ${wrong.length} verified`);
  assert(keyVerifier(key)(key), "a second verifier does not verify");
  // Whatever its length, a submitted key is compared as a SHA-256 digest by timingSafeEqual.
  const crypto = createRequire(import.meta.url)("node:crypto");
  const real = crypto.timingSafeEqual;
  const compared: string[] = [];
  crypto.timingSafeEqual = (a: Uint8Array, b: Uint8Array) => {
    compared.push(`${a.byteLength}/${b.byteLength}`);
    return real(a, b);
  };
  syncBuiltinESMExports();
  try {
    for (const submitted of ["", "x", key, `${key}x`]) verify(submitted);
  } finally {
    crypto.timingSafeEqual = real;
    syncBuiltinESMExports();
  }
  assert(compared.join() === "32/32,32/32,32/32,32/32", `the key is not compared as digests by timingSafeEqual: ${compared.join() || "no calls"}`);

  const env = { ...HUB_ENV };
  const problem = (value: string | undefined, extra: Record<string, string> = {}) => startupProblem(value, { ...env, ...extra });
  assert(problem(undefined)?.includes("needs the app's sign-in key in CI_AGENT_SYNC_KEY") === true && problem("")?.includes("CI_AGENT_SYNC_KEY") === true, "a missing key starts Hub mode");
  assert(problem("k".repeat(23))?.includes("shorter than 24") === true && problem("k".repeat(257))?.includes("longer than 256") === true, "a key outside 24 to 256 characters starts Hub mode");
  assert(problem("k".repeat(24)) === null && problem("k".repeat(256)) === null && problem(key) === null, `a good key is refused: ${problem(key)}`);
  // What the Hub's env file does to a key can make it too short.
  assert(KEY_ADVICE.includes("no $ or spaces and no quote at the start") && problem("k".repeat(23))?.includes(KEY_ADVICE) === true, "the refusal does not say what the Hub does to a key");
  for (const variable of ["CI_AGENT_SYNC_DESKTOP", "CI_AGENT_SYNC_TUI"]) assert(problem(key, { [variable]: "1" })?.includes(`unset CI_AGENT_SYNC_DESKTOP and CI_AGENT_SYNC_TUI`) === true, `${variable} starts Hub mode`);
  assert(startupProblem(key, {})?.includes("no allowed host") === true && startupProblem(key, { HUB_GATEWAY_ALLOWED_HOSTS: "bad host" })?.includes("no allowed host") === true, "an empty allowlist starts Hub mode");
  const secret = "k".repeat(300);
  assert(problem(secret)?.includes(secret) === false && problem("kkkkkkkkkkkkkkkkkkkkkkk")?.includes("kkkkkkkkkkkkkkkkkkkkkkk") === false, "a refusal repeats the key");

  const own = { CI_AGENT_SYNC_KEY: key, OTHER: "1" } as Record<string, string | undefined>;
  assert(takeKey(own) === key && !("CI_AGENT_SYNC_KEY" in own) && own.OTHER === "1", "the key stayed in the environment");
}

/** The key leaves process.env as soon as it is read, and no child is given it even if it is set again. */
function childEnvChecks(): void {
  const saved = process.env.CI_AGENT_SYNC_KEY;
  try {
    const key = newKey();
    process.env.CI_AGENT_SYNC_KEY = key;
    assert(takeKey(process.env) === key && process.env.CI_AGENT_SYNC_KEY === undefined, "takeKey left the key in process.env");
    process.env.CI_AGENT_SYNC_KEY = key;
    const child = childEnv({ CI_AGENT_SYNC_KEY: key });
    assert(child.CI_AGENT_SYNC_KEY === undefined && !Object.values(child).includes(key), "childEnv passes the key to a child");
  } finally {
    if (saved === undefined) delete process.env.CI_AGENT_SYNC_KEY;
    else process.env.CI_AGENT_SYNC_KEY = saved;
  }
}

/** The key leaves the environment startHubAtlas is given before it can refuse to start. */
async function startChecks(): Promise<void> {
  const given: Record<string, string | undefined> = { ...HUB_ENV, CI_AGENT_SYNC_KEY: newKey() };
  let code: number | undefined;
  const output = await written(async () => {
    code = await startHubAtlas(["--hub", "--port", "70000"], HUB_CONSOLE, given);
  });
  assert(code === 2 && output.includes("Invalid port: 70000") && !("CI_AGENT_SYNC_KEY" in given), `refusing to start, Hub mode exited ${code} with the key ${"CI_AGENT_SYNC_KEY" in given ? "still set" : "taken"}: ${output}`);
}

function limiterChecks(): void {
  assert(CLIENT_FAILURES === 5 && GLOBAL_FAILURES === 50 && MAX_SESSIONS === 32 && SESSION_IDLE_MS === 60 * 60_000 && SESSION_LIFETIME_MS === 12 * 60 * 60_000, "a sign-in or session limit changed");
  let clock = 1_000_000;
  const limiter = new SignInLimiter(() => clock);
  const failTimes = (client: string, count: number) => { for (let index = 0; index < count; index += 1) limiter.fail(client); };
  // Four failures, then a window later four more: never five within one window.
  failTimes("a", CLIENT_FAILURES - 1);
  clock += FAILURE_WINDOW_MS;
  failTimes("a", CLIENT_FAILURES - 1);
  assert(limiter.wait("a") === 0, "failures older than the window count");
  // Each block doubles, up to a day.
  const waits: number[] = [];
  for (let trip = 0; trip < 9; trip += 1) {
    clock += (limiter.wait("b") || 0) * 1000;
    failTimes("b", CLIENT_FAILURES);
    waits.push(limiter.wait("b"));
  }
  assert(JSON.stringify(waits) === JSON.stringify([900, 1800, 3600, 7200, 14400, 28800, 57600, 86400, 86400]), `the blocks are ${waits.join(", ")} s`);
  // A client quiet for a day after its block starts again from the first block.
  clock += (limiter.wait("b") || 0) * 1000 + MAX_BLOCK_MS + 1;
  failTimes("b", CLIENT_FAILURES);
  assert(limiter.wait("b") === 900, `a forgotten client is blocked for ${limiter.wait("b")} s`);
  limiter.succeed("b");
  assert(limiter.wait("b") === 0, "a success left a block");
}

function sessionChecks(): void {
  let clock = 5_000_000;
  const ended: string[] = [];
  const store = new SessionStore(() => clock, (id) => ended.push(id));
  const first = store.create("a.test");
  assert(/^[A-Za-z0-9_-]{43}$/u.test(first) && first !== store.create("a.test"), "a session id is not 32 fresh random bytes");
  assert(store.use(first, "a.test") && !store.use(first, "b.test") && !store.use("nope", "a.test"), "a session is not tied to its host");
  clock += SESSION_IDLE_MS - 1;
  assert(store.use(first, "a.test"), "a session idle for less than an hour ended");
  clock += SESSION_IDLE_MS;
  assert(!store.use(first, "a.test") && ended.includes(first), "a session idle for an hour lives");
  const unused = store.create("a.test");
  clock += SESSION_IDLE_MS - 1;
  assert(store.use(unused, "a.test", false), "a session ended before its hour");
  clock += 1;
  assert(!store.use(unused, "a.test"), "a request that is not activity kept a session");
  const long = store.create("a.test");
  for (let elapsed = 0; elapsed + SESSION_IDLE_MS / 2 < SESSION_LIFETIME_MS; elapsed += SESSION_IDLE_MS / 2) {
    clock += SESSION_IDLE_MS / 2;
    assert(store.use(long, "a.test"), `a session in use ended after ${elapsed / 60_000} minutes`);
  }
  clock += SESSION_IDLE_MS / 2;
  assert(!store.use(long, "a.test"), "a session lives past twelve hours");

  const full = new SessionStore(() => clock, (id) => ended.push(id));
  const made = Array.from({ length: MAX_SESSIONS }, () => { clock += 1; return full.create("a.test"); });
  clock += 1;
  full.use(made[0], "a.test");
  const extra = full.create("a.test");
  assert(full.size === MAX_SESSIONS && ended.includes(made[1]) && !ended.includes(made[0]) && full.use(extra, "a.test") && full.use(made[0], "a.test") && !full.use(made[1], "a.test"), "a full store did not end the least recently seen session");

  assert(sessionCookie("abc", true) === `${SECURE_COOKIE}=abc; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200`, `the https cookie is ${sessionCookie("abc", true)}`);
  assert(sessionCookie("abc", false) === `${PLAIN_COOKIE}=abc; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200`, `the http cookie is ${sessionCookie("abc", false)}`);

  const wrapped = withoutGatewayStatus({ status: 502, type: "text/plain; charset=utf-8", body: "upstream broke\n" });
  assert(wrapped.status === 503 && JSON.parse(wrapped.body).message === "upstream broke", "a text 502 was not answered as 503 JSON");
  const kept = withoutGatewayStatus({ status: 504, type: "application/json; charset=utf-8", body: '{"ok":false}' });
  assert(kept.status === 503 && kept.body === '{"ok":false}', "a JSON 504 body changed");
  assert(withoutGatewayStatus({ status: 500, type: "text/plain", body: "x" }).status === 500, "another status changed");
}

/** Hosts, sign-in, cookies, sessions, origins, actions, the prototype frame, the live stream and sign-out. */
async function serverChecks(dir: string): Promise<void> {
  const workspace = join(dir, "ws");
  mkdirSync(join(workspace, "demo", ".git"), { recursive: true });
  mkdirSync(join(workspace, "demo", "prototype"));
  writeFileSync(join(workspace, "demo", "prototype", "flow.html"), FLOW_HTML);
  const savedRoot = process.env.CI_ROOT;
  process.env.CI_ROOT = workspace;
  const server = await rig(dir);
  const { port, key, token } = server;
  const get = (path: string, headers: Record<string, string> = {}, host = TUNNEL) => call(port, "GET", path, { host, ...headers });
  const navigation = { accept: "text/html,application/xhtml+xml", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  const opened: Stream[] = [];
  try {
    // The health check answers on any host, and says nothing else.
    for (const host of ["whatever.invalid", "10.9.8.7:1", TUNNEL]) {
      const health = await get("/healthz", {}, host);
      assert(health.status === 200 && health.text === '{"ok":true}', `/healthz on ${host} answered ${health.status}: ${health.text}`);
    }
    assert((await call(port, "HEAD", "/healthz", { host: "whatever.invalid" })).status === 200, "HEAD /healthz is refused");

    // Only the app's hosts are answered: not the listening address, nor a name that looks like one.
    for (const host of ["evil.example.test", `127.0.0.1:${port}`, "localhost", "[::1]:18802", `${PUBLIC}:8443`, "node.tail.ts.net.evil.test"]) {
      for (const path of ["/", "/signin", "/api/overview"]) {
        const refused = await get(path, {}, host);
        assert(refused.status === 421 && refused.text === "This console does not answer under this host name\n" && String(refused.headers["content-type"]).startsWith("text/plain"), `${host}${path} answered ${refused.status}`);
      }
    }
    assert((await call(port, "POST", "/healthz", { host: "evil.example.test" })).status === 421, "a POST skipped the host check");
    // A target that is no address is refused, by its host first.
    for (const target of ["//[", "http://[x/", "//a:99999/"]) {
      const unknown = await get(target, {}, "evil.example.test");
      const known = await get(target);
      assert(unknown.status === 421 && known.status === 400 && JSON.parse(known.text).message === "The request address is not valid", `${target} answered ${unknown.status} to an unknown host and ${known.status}: ${known.text}`);
    }
    for (const host of [PUBLIC, TUNNEL, LOCAL, "agent-sync.store.example.test", "agent-sync-org.lan.example.test:443", "host.docker.internal:18802", "agent-sync.tail1234.ts.net"]) {
      assert((await get("/signin", {}, host)).status === 200, `${host} is refused`);
    }

    // Without a session: a page is sent to the sign-in page, everything else is told to sign in.
    for (const path of ["/", "/setup", "/console/console.js", "/assets/ci-common/tokens.css", "/docs/hub.md", "/api/console/events"]) {
      const page = await get(path, navigation);
      assert(page.status === 303 && page.headers.location === "/signin" && page.text === "", `a navigation to ${path} answered ${page.status}`);
    }
    assert((await get("/", { accept: "text/html" })).status === 303 && (await get("/", { "sec-fetch-dest": "document" })).status === 303 && (await get("/", { "sec-fetch-mode": "navigate" })).status === 303 && (await get("/", { ...navigation, "sec-fetch-site": "same-origin" })).status === 303 && (await get("/", { ...navigation, "sec-fetch-site": "none" })).status === 303, "a navigation was not redirected");
    for (const path of ["/console/console.js", "/assets/ci-common/tokens.css", "/api/overview", "/api/console/runtime", "/api/console/events", "/api/console/prototype?repo=demo&name=flow", "/api/check/doctor", "/docs/hub.md", "/"]) {
      const refused = await get(path);
      assert(refused.status === 401 && refused.text === '{"error":"Sign in required","signIn":"/signin"}' && String(refused.headers["content-type"]).startsWith("application/json"), `${path} without a session answered ${refused.status}: ${refused.text.slice(0, 200)}`);
    }
    const posted = await call(port, "POST", "/api/action/render", { host: TUNNEL, origin: PUBLIC_ORIGIN, "content-type": "application/json", [TOKEN_HEADER]: token }, '{"confirm":true}');
    assert(posted.status === 401, `an action without a session answered ${posted.status}`);
    // Only a GET can be a page to redirect: a form posted without a session is told to sign in.
    for (const path of ["/api/action/render", "/"]) {
      const form = await call(port, "POST", path, { host: TUNNEL, origin: PUBLIC_ORIGIN, "content-type": "application/x-www-form-urlencoded", ...navigation }, "confirm=true");
      assert(form.status === 401 && !form.headers.location, `a form posted to ${path} without a session answered ${form.status}`);
    }
    // A link from another site arrives without the Strict cookie: the page loads again from here.
    for (const site of ["cross-site", "same-site"]) {
      const reload = await get('/?next=1&q="x"', { ...navigation, "sec-fetch-site": site });
      assert(reload.status === 200 && reload.headers["content-security-policy"] === RELOAD_POLICY && String(reload.headers["content-type"]).startsWith("text/html"), `a ${site} navigation answered ${reload.status}`);
      assert(reload.text.includes('<meta http-equiv="refresh" content="0;url=/?next=1&amp;q=%22x%22">') && reload.text.includes('<a href="/">Continue</a>') && !/<script/iu.test(reload.text) && !reload.headers.location, `the reload page is wrong: ${reload.text}`);
    }
    const doubled = await get("//evil.test/path", { ...navigation, "sec-fetch-site": "cross-site" });
    assert(doubled.status === 200 && doubled.text.includes('content="0;url=/path"') && doubled.text.includes('href="/path"') && !doubled.text.includes("evil.test"), `the reload page can leave this server: ${doubled.text}`);
    const tripled = await get("//x//evil.test/path", { ...navigation, "sec-fetch-site": "cross-site" });
    assert(tripled.status === 200 && tripled.text.includes('content="0;url=/evil.test/path"'), `the reload page of //x//evil.test/path is ${tripled.text}`);
    for (const target of ["/", "/docs/hub.md"]) assert((await get(target, { ...navigation, "sec-fetch-site": "cross-site" })).text.includes(`content="0;url=${target}"`), `a link to ${target} gets no reload page`);
    assert((await get("/api/overview", { "sec-fetch-site": "cross-site", ...navigation })).status === 403, "another site read the API through a navigation");
    // An address that only becomes /api/ once its extra slashes go is refused as /api/ is, so the
    // reload page never leads there with the cookie a link from another site arrived without.
    const disguised = ["//x//api/overview", "//x//api/check/fleet", "/.//api/check/fleet", "/%2e//api/check/fleet", "/\\x//api/check/fleet"];
    for (const target of disguised) {
      for (const site of ["cross-site", "same-site"]) {
        const answer = await get(target, { ...navigation, "sec-fetch-site": site });
        assert(answer.status === 403 && !answer.text.includes("/api/"), `a ${site} navigation to ${target} answered ${answer.status}: ${answer.text}`);
      }
    }

    // The sign-in page: one password field, no script, and a referrer so the form names its origin.
    const form = await get("/signin", navigation);
    assert(form.status === 200 && form.headers["content-security-policy"] === SIGN_IN_POLICY && SIGN_IN_POLICY === "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'", `the sign-in page's policy is ${form.headers["content-security-policy"]}`);
    assert(form.headers["referrer-policy"] === "same-origin" && form.headers["x-content-type-options"] === "nosniff" && form.headers["cache-control"] === "no-store", "the sign-in page's headers are wrong");
    assert((form.text.match(/<input\b/gu) ?? []).length === 1 && form.text.includes('name="key" type="password" autocomplete="current-password"') && form.text.includes('<form method="post">') && !/<script|\bon[a-z]+=/iu.test(form.text), `the sign-in page is wrong: ${form.text}`);
    assert((await call(port, "HEAD", "/signin", { host: TUNNEL })).status === 200 && (await call(port, "PUT", "/signin", { host: TUNNEL })).status === 405, "the sign-in page's methods are wrong");

    // Sign-in takes its form, from this app, with the key.
    const refusals: Array<[string, SignIn, number]> = [
      ["from another origin", { key, origin: "https://attacker.test" }, 403],
      ["from a sibling app", { key, origin: "https://other-app.example.test" }, 403],
      ["from a sibling of the same site", { key, headers: { "sec-fetch-site": "same-site" } }, 403],
      ["cross-site", { key, headers: { "sec-fetch-site": "cross-site" } }, 403],
      ["with Origin: null", { key, origin: "null" }, 403],
      ["as JSON", { key, headers: { "content-type": "application/json" }, body: JSON.stringify({ key }) }, 415],
      ["over 4 KB", { key, body: `key=${key}&padding=${"x".repeat(4_100)}` }, 413],
      ["with a wrong key", { key: newKey(), client: "198.51.100.250" }, 401],
      ["with no key", { key: "", client: "198.51.100.250" }, 401],
    ];
    for (const [label, options, status] of refusals) {
      const answer = await signIn(port, options);
      assert(answer.status === status && !answer.headers["set-cookie"] && !answer.text.includes(key), `sign-in ${label} answered ${answer.status}: ${answer.text.slice(0, 200)}`);
    }
    const noOrigin = await call(port, "POST", "/signin", { host: TUNNEL, "content-type": "application/x-www-form-urlencoded" }, `key=${key}`);
    const siteOnly = await call(port, "POST", "/signin", { host: TUNNEL, "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" }, `key=${key}`);
    assert(noOrigin.status === 403 && siteOnly.status === 403, `sign-in without an Origin answered ${noOrigin.status} and ${siteOnly.status}`);
    const wrong = await signIn(port, { key: newKey(), client: "198.51.100.251" });
    assert(wrong.text.includes("That key did not match.") && wrong.text.includes('name="key"'), "a failed sign-in does not show the form again");

    // On the Public Web path the Host is the tunnel and the Origin the public name.
    const planted = "client-chosen-session-id";
    const signed = await signIn(port, { key, headers: { cookie: `${SECURE_COOKIE}=${planted}`, "sec-fetch-site": "same-origin" } });
    const cookie = cookieOf(signed);
    assert(signed.status === 303 && signed.headers.location === "/", `sign-in answered ${signed.status}`);
    assert(new RegExp(`^${SECURE_COOKIE}=[A-Za-z0-9_-]{43}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200$`, "u").test(String(signed.headers["set-cookie"]?.[0])) && !cookie.includes(planted), `the https cookie is ${signed.headers["set-cookie"]}`);
    const local = await signIn(port, { key, host: LOCAL, origin: `http://${LOCAL}` });
    assert(local.status === 303 && new RegExp(`^${PLAIN_COOKIE}=[A-Za-z0-9_-]{43}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200$`, "u").test(String(local.headers["set-cookie"]?.[0])), `the http cookie is ${local.headers["set-cookie"]}`);

    // Neither a key, right or wrong, nor what the Hub's proxy passes on is written out.
    const secrets = [key, newKey(), newKey(), newKey()];
    const output = await written(async () => {
      for (const submitted of secrets.slice(0, 2)) await signIn(port, { key: submitted, client: "198.51.100.252", headers: { cookie: `ci-hub-session=${secrets[2]}`, authorization: `Bearer ${secrets[3]}` } });
    });
    assert(!secrets.some((secret) => output.includes(secret)), "a sign-in wrote a key, cookie or Authorization header to the output");

    // With a session the console works, and says it is in Hub mode.
    const withSession = (path: string, headers: Record<string, string> = {}, host = TUNNEL) => get(path, { cookie, ...headers }, host);
    // Even from its own page, an address written with extra slashes reaches no route.
    for (const target of disguised) {
      const answer = await withSession(target, { "sec-fetch-site": "same-origin" });
      assert(answer.status === 404 && answer.text === "Not found\n", `${target} with a session answered ${answer.status}: ${answer.text.slice(0, 200)}`);
    }
    const page = await withSession("/", navigation);
    assert(page.status === 200 && page.headers["content-security-policy"] === PAGE_POLICY && page.text.includes(`<meta name="agent-atlas-token" content="${token}" />`), `the console page answered ${page.status}`);
    for (const path of ["/", "/setup", "/console"]) assert((await withSession(path, navigation)).text.includes(`<meta name="agent-atlas-token" content="${token}" />\n    ${HUB_META}\n`), `${path} is not stamped as Hub mode's`);
    assert(!(await withSession("/docs/hub.md")).text.includes(HUB_META), "a document was stamped");
    const runtime = await withSession("/api/console/runtime");
    assert(runtime.status === 200 && JSON.parse(runtime.text).hub === true && JSON.parse(runtime.text).name === "CI Agent Sync", `runtime is ${runtime.text}`);
    for (const path of ["/api/overview", "/assets/ci-common/tokens.css", "/console/console.js", "/api/console/catalog"]) assert((await withSession(path)).status === 200, `${path} is refused with a session`);
    const local200 = await get("/api/console/runtime", { cookie: cookieOf(local) }, LOCAL);
    assert(local200.status === 200, `the local session answered ${local200.status}`);
    // A session works only on the host it started on, and __Host-agent-sync is read first.
    for (const host of [PUBLIC, LOCAL, "agent-sync.store.example.test"]) assert((await withSession("/api/console/runtime", {}, host)).status === 401, `a session of the tunnel host works on ${host}`);
    assert((await get("/api/console/runtime", { cookie: `${PLAIN_COOKIE}=junk; ${SECURE_COOKIE}=${cookie.split("=")[1]}` })).status === 200, "the secure cookie was not read first");

    // The API takes the app's own origins and nothing from another one, even a sibling app of the same site.
    for (const [headers, status] of [
      [{ origin: PUBLIC_ORIGIN }, 200], [{ origin: `https://${TUNNEL}` }, 200], [{ "sec-fetch-site": "same-origin" }, 200], [{ "sec-fetch-site": "none" }, 200],
      [{ origin: "https://attacker.test" }, 403], [{ origin: "https://sibling.example.test" }, 403], [{ origin: "null" }, 403],
      [{ origin: `https://${HUB_ENV.APP_DOMAIN}` }, 403], [{ origin: `https://${HUB_ENV.APP_LOCAL_DOMAIN}` }, 403], [{ origin: `https://${LOCAL}` }, 403],
      [{ "sec-fetch-site": "same-site" }, 403], [{ "sec-fetch-site": "cross-site" }, 403], [{ origin: PUBLIC_ORIGIN, "sec-fetch-site": "same-site" }, 403],
    ] as Array<[Record<string, string>, number]>) {
      const answer = await withSession("/api/console/runtime", headers);
      assert(answer.status === status, `/api/console/runtime with ${JSON.stringify(headers)} answered ${answer.status}, not ${status}`);
    }
    // A local action keeps the page token and confirm: true as a second layer.
    const action = (headers: Record<string, string>, body = "{}") => call(port, "POST", "/api/action/render", { host: TUNNEL, cookie, ...headers }, body);
    const fromPage = { origin: PUBLIC_ORIGIN, "content-type": "application/json", [TOKEN_HEADER]: token };
    for (const [headers, status, text] of [
      [{ "content-type": "application/json", [TOKEN_HEADER]: token }, 403, "A POST needs a same-origin request"],
      [{ origin: PUBLIC_ORIGIN, "content-type": "application/json" }, 403, "Reload the console page and try again"],
      [{ ...fromPage, [TOKEN_HEADER]: "x".repeat(43) }, 403, "Reload the console page and try again"],
      [{ ...fromPage, "content-type": "text/plain" }, 415, "Local actions need a JSON body"],
      [fromPage, 400, "This local action requires explicit confirmation"],
      [{ "sec-fetch-site": "same-origin", "content-type": "application/json", [TOKEN_HEADER]: token }, 400, "This local action requires explicit confirmation"],
    ] as Array<[Record<string, string>, number, string]>) {
      const answer = await action(headers);
      assert(answer.status === status && JSON.parse(answer.text).message === text, `an action with ${Object.keys(headers).join(", ")} answered ${answer.status}: ${answer.text}`);
    }
    const simulate = await withSession("/api/console/simulate?repo=demo&spec=x&history=");
    assert(simulate.status === 403 && JSON.parse(simulate.text).message === "Reload the console page and try again", `a simulation without the token answered ${simulate.status}`);
    assert((await call(port, "POST", "/api/console/runtime", { host: TUNNEL, cookie, origin: PUBLIC_ORIGIN })).status === 405, "a POST outside the actions was served");

    // A prototype frame posts to, and may be framed by, only an origin of this app that the frame names.
    const frame = async (parent: string, headers: Record<string, string> = {}) => withSession(`/api/console/prototype?repo=demo&name=flow${parent ? `&parent=${encodeURIComponent(parent)}` : ""}`, { "sec-fetch-site": "same-origin", "sec-fetch-dest": "iframe", ...headers });
    for (const parent of [PUBLIC_ORIGIN, `https://${TUNNEL}`]) {
      const served = await frame(parent);
      assert(served.status === 200 && served.headers["content-security-policy"] === `${PROTOTYPE_SANDBOX}; frame-ancestors 'self' ${parent}` && served.text.includes('<script data-agent-atlas="comment-mode">') && served.text.includes(JSON.stringify(parent)) && !served.text.includes(token), `the frame for ${parent} answered ${served.status}: ${served.headers["content-security-policy"]}`);
    }
    for (const parent of ["", "https://attacker.test", `${PUBLIC_ORIGIN}/`, `${PUBLIC_ORIGIN} https://attacker.test`, "https://AGENT-SYNC.example.test"]) {
      const served = await frame(parent);
      assert(served.status === 200 && served.headers["content-security-policy"] === `${PROTOTYPE_SANDBOX}; frame-ancestors 'self'` && served.headers["x-frame-options"] === "SAMEORIGIN" && served.text.includes("<title>Save flow</title>") && !served.text.includes("data-agent-atlas") && !served.text.includes("postMessage"), `the frame without a valid parent (${parent}) answered ${served.status}: ${served.headers["content-security-policy"]}`);
    }
    assert((await frame(PUBLIC_ORIGIN, { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" })).status === 403, "a prototype opened as a page of its own");

    // The live check events stream to a session, and end when it signs out.
    const stream = await openStream(port, { host: TUNNEL, cookie, "sec-fetch-site": "same-origin" });
    opened.push(stream);
    assert(stream.status === 200, `the stream answered ${stream.status}`);
    await stream.waitFor("event: ready");
    const record: RunRecord = { v: 1, type: "check.finished", run: "hubstream1", pid: process.pid, at: new Date().toISOString(), repo: join(workspace, "demo"), source: "cli", frozen: false, status: "ok", stages: [] };
    mkdirSync(join(server.stateFile, ".."), { recursive: true });
    appendFileSync(server.stateFile, "");
    assert(appendRun(record, { dir: join(server.stateFile, "..") }), "the run log was not written");
    await stream.waitFor('"run":"hubstream1"');
    const refusedSignOut = await call(port, "POST", "/signout", { host: TUNNEL, cookie, origin: "https://attacker.test" });
    const bareSignOut = await call(port, "POST", "/signout", { host: TUNNEL, cookie });
    assert(refusedSignOut.status === 403 && bareSignOut.status === 403 && (await withSession("/api/console/runtime")).status === 200, "another origin signed the session out");
    const out = await call(port, "POST", "/signout", { host: TUNNEL, cookie, origin: PUBLIC_ORIGIN });
    const cleared = out.headers["set-cookie"] ?? [];
    assert(out.status === 303 && out.headers.location === "/signin" && cleared.length === 2 && cleared[0].startsWith(`${SECURE_COOKIE}=; `) && cleared[1].startsWith(`${PLAIN_COOKIE}=; `) && cleared.every((value) => value.endsWith("Max-Age=0")), `sign-out answered ${out.status}: ${cleared.join(" | ")}`);
    await within(stream.ended, 5_000, "the stream of a signed-out session ending");
    assert((await withSession("/api/console/runtime")).status === 401, "a signed-out session still works");
    assert((await get("/api/console/runtime", { cookie: cookieOf(local) }, LOCAL)).status === 200, "sign-out ended another session");

    // Of two live sessions, __Host-agent-sync's is the one used, whichever the header puts first:
    // its stream outlives the other session's sign-out and ends with its own.
    const [secure, plain] = [(await session(port, { key })).split("=")[1], (await session(port, { key })).split("=")[1]];
    const both = await openStream(port, { host: TUNNEL, cookie: `${PLAIN_COOKIE}=${plain}; ${SECURE_COOKIE}=${secure}`, "sec-fetch-site": "same-origin" });
    opened.push(both);
    await both.waitFor("event: ready");
    const signOutOf = (cookie: string) => call(port, "POST", "/signout", { host: TUNNEL, origin: PUBLIC_ORIGIN, cookie });
    assert((await signOutOf(`${PLAIN_COOKIE}=${plain}`)).status === 303, "signing the other session out failed");
    assert(appendRun({ ...record, run: "hubstream2" }, { dir: join(server.stateFile, "..") }), "the run log was not written");
    await both.waitFor('"run":"hubstream2"');
    await signOutOf(`${SECURE_COOKIE}=${secure}`);
    await within(both.ended, 5_000, "the stream of the __Host- session ending");

    // Signing in again replaces the browser's earlier session.
    const earlier = await session(port, { key });
    const later = await session(port, { key, headers: { cookie: earlier } });
    assert(later !== earlier && (await get("/api/console/runtime", { cookie: earlier })).status === 401 && (await get("/api/console/runtime", { cookie: later })).status === 200, "a new sign-in kept the old session");

    // Sessions end an hour after their last request and twelve hours after they start.
    const idle = await session(port, { key });
    server.advance(SESSION_IDLE_MS - 1_000);
    assert((await get("/api/console/runtime", { cookie: idle })).status === 200, "a session idle for under an hour ended");
    server.advance(SESSION_IDLE_MS);
    assert((await get("/api/console/runtime", { cookie: idle })).status === 401, "a session idle for an hour lives");
    const long = await session(port, { key });
    for (let step = 0; step < 14; step += 1) {
      server.advance(SESSION_IDLE_MS * 0.85);
      assert((await get("/api/console/runtime", { cookie: long })).status === 200, `a session in use ended at step ${step}`);
    }
    server.advance(SESSION_IDLE_MS * 0.15);
    assert((await get("/api/console/runtime", { cookie: long })).status === 401, "a session lives past twelve hours");
    // An open stream is not activity: it ends with its session.
    const waiting = await session(port, { key });
    const quiet = await openStream(port, { host: TUNNEL, cookie: waiting });
    opened.push(quiet);
    await quiet.waitFor("event: ready");
    server.advance(SESSION_IDLE_MS);
    server.hub.sessions.sweep();
    await within(quiet.ended, 5_000, "the stream of an expired session ending");

    // Reopening the live stream, what the page asks by itself and the console's files, which a
    // redraw may load again, are not activity; opening a page of the console is.
    const unattended = await session(port, { key });
    const image = { "sec-fetch-dest": "image", "sec-fetch-mode": "no-cors", accept: "image/avif,image/svg+xml,image/*,*/*;q=0.8" };
    for (let step = 1; step < 4; step += 1) {
      server.advance(SESSION_IDLE_MS / 4);
      const reopened = await openStream(port, { host: TUNNEL, cookie: unattended });
      opened.push(reopened);
      await reopened.waitFor("event: ready");
      reopened.close();
      const probed = await get("/api/console/runtime", { cookie: unattended, [PROBE_HEADER]: "1" });
      const files = await Promise.all([get("/assets/ci-common/logo-mark.svg", { cookie: unattended, ...image }), get("/console/console.js", { cookie: unattended, "sec-fetch-dest": "script" })]);
      assert(reopened.status === 200 && probed.status === 200 && files.every((file) => file.status === 200), `an unattended session ended after ${step * 15} minutes`);
    }
    server.advance(SESSION_IDLE_MS / 4);
    assert((await get("/api/console/runtime", { cookie: unattended })).status === 401, "reopening the stream, probing or loading the console's files kept an unattended session alive");
    for (const [label, path, headers] of [["opening a page", "/", navigation], ["a request after a click", "/api/console/runtime", {}]] as Array<[string, string, Record<string, string>]>) {
      const used = await session(port, { key });
      server.advance(SESSION_IDLE_MS - 1_000);
      assert((await get(path, { cookie: used, ...headers })).status === 200, `${label} was refused`);
      server.advance(SESSION_IDLE_MS - 1_000);
      assert((await get("/api/console/runtime", { cookie: used, [PROBE_HEADER]: "1" })).status === 200, `${label} did not renew the session`);
    }

    // At most 32 sessions: a new one ends the least recently seen, and its streams.
    const oldest = await session(port, { key });
    const watched = await openStream(port, { host: TUNNEL, cookie: oldest });
    opened.push(watched);
    await watched.waitFor("event: ready");
    const others: string[] = [];
    for (let index = 0; index < MAX_SESSIONS; index += 1) {
      server.advance(1);
      others.push(await session(port, { key }));
    }
    await within(watched.ended, 5_000, "the stream of an evicted session ending");
    assert(server.hub.sessions.size === MAX_SESSIONS && (await get("/api/console/runtime", { cookie: oldest })).status === 401 && (await get("/api/console/runtime", { cookie: others[0] })).status === 200, `eviction kept ${server.hub.sessions.size} sessions`);
  } finally {
    for (const stream of opened) stream.close();
    await server.close();
    if (savedRoot === undefined) delete process.env.CI_ROOT;
    else process.env.CI_ROOT = savedRoot;
  }
}

/** New app: Hub mode makes the new folder a git repository the console lists and checks; loopback only writes it. */
async function newProjectChecks(dir: string): Promise<string[]> {
  const skipped: string[] = [];
  const workspace = join(dir, "new-projects");
  const state = join(dir, "new-projects-state");
  mkdirSync(workspace);
  const saved = { CI_ROOT: process.env.CI_ROOT, CI_AGENT_SYNC_STATE: process.env.CI_AGENT_SYNC_STATE, PATH: process.env.PATH };
  const restore = (name: keyof typeof saved) => {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  };
  process.env.CI_ROOT = workspace;
  process.env.CI_AGENT_SYNC_STATE = state;
  const server = await rig(dir);
  try {
    const cookie = await session(server.port, { key: server.key });
    const act = (name: string, body: Record<string, unknown>) => call(server.port, "POST", `/api/action/${name}`, { host: TUNNEL, cookie, origin: PUBLIC_ORIGIN, "content-type": "application/json", [TOKEN_HEADER]: server.token }, JSON.stringify({ ...body, confirm: true }));
    const scaffolded = async (name: string) => {
      const answer = await act("scaffold", { blueprint: "local-first-app", name });
      assert(answer.status === 200, `New app answered ${answer.status}: ${answer.text}`);
      return JSON.parse(answer.text) as { status: string; message: string; next_steps: string[] };
    };
    const target = join(workspace, "notes");
    const made = await scaffolded("notes");
    assert(made.status === "ok" && made.next_steps.join(" | ") === `cd ${target} | npm install | npm test`, `New app answered ${made.status}, ${made.message}: ${made.next_steps.join(" | ")}`);
    const filemode = spawnSync("git", ["config", "--local", "core.filemode"], { cwd: target, encoding: "utf8" }).stdout.trim();
    assert(existsSync(join(target, ".git", "HEAD")) && filemode === "false", `the new folder's repository has core.filemode ${filemode || "unset"}`);
    const listed = JSON.parse((await call(server.port, "GET", "/api/console/repos", { host: TUNNEL, cookie })).text) as { repos: { id: string }[] };
    assert(listed.repos.some((repo) => repo.id === "notes"), `the console lists ${listed.repos.map((repo) => repo.id).join()}`);
    const checked = await act("spec-check", { repo: "notes" });
    assert(checked.status === 200 && (JSON.parse(checked.text) as { kind: string }).kind === "spec-check", `checking the new project answered ${checked.status}: ${checked.text.slice(0, 300)}`);

    // When git fails, the files stay and the answer says why the console does not list them.
    if (process.platform === "win32") skipped.push("hub: New app when git fails (a stand-in shell script)");
    else {
      const bin = join(dir, "broken-git");
      mkdirSync(bin);
      writeFileSync(join(bin, "git"), "#!/bin/sh\necho 'fatal: a stand-in' >&2\nexit 128\n", { mode: 0o755 });
      process.env.PATH = `${bin}${delimiter}${saved.PATH ?? ""}`;
      const broken = await scaffolded("unlisted").finally(() => restore("PATH"));
      assert(broken.status === "warn" && /does not list it: fatal: a stand-in/u.test(broken.message) && broken.next_steps[0] === `cd ${join(workspace, "unlisted")} && git init` && existsSync(join(workspace, "unlisted", "package.json")) && !existsSync(join(workspace, "unlisted", ".git")), `New app without git answered ${broken.status}, ${broken.message}: ${broken.next_steps.join(" | ")}`);

      const other = join(dir, "other-folder");
      mkdirSync(other);
      symlinkSync(other, join(workspace, "stand-in"));
      const stayed = await HUB_ACTIONS.afterScaffold(join(workspace, "stand-in"), { message: "Created stand-in", next_steps: [] });
      assert(stayed.status === "warn" && String(stayed.message).includes("the new folder is not a folder of its own") && !existsSync(join(other, ".git")), `a repository was started outside the new folder: ${JSON.stringify(stayed)}`);
    }
  } finally {
    await server.close();
    restore("CI_ROOT");
    restore("CI_AGENT_SYNC_STATE");
  }

  const loopback = await startConsole(["--port", "0"], cleanEnv({ CI_ROOT: workspace, CI_AGENT_SYNC_STATE: state }));
  try {
    const token = /name="agent-atlas-token" content="([^"]+)"/u.exec((await call(loopback.port, "GET", "/")).text)?.[1] ?? "";
    const answer = await call(loopback.port, "POST", "/api/action/scaffold", { origin: `http://127.0.0.1:${loopback.port}`, "content-type": "application/json", [TOKEN_HEADER]: token }, '{"blueprint":"local-first-app","name":"plain","confirm":true}');
    const made = JSON.parse(answer.text) as { status: string; next_steps: string[] };
    assert(answer.status === 200 && made.status === "ok" && !existsSync(join(workspace, "plain", ".git")) && made.next_steps[0].endsWith(" && git init") && made.next_steps.includes("npm run dev") && made.next_steps.some((step) => step.startsWith("agentctl ")), `loopback New app answered ${answer.status}: ${answer.text}`);
  } finally {
    await loopback.stop();
  }
  return skipped;
}

/** Failed sign-ins by client, from the proxy's X-Forwarded-For, and over everyone. */
async function rateLimitChecks(dir: string): Promise<void> {
  const server = await rig(dir);
  const { port, key } = server;
  try {
    const wrong = (client: string) => signIn(port, { key: newKey(), client });
    // The client is the last address outside the trusted proxies; entries to its left are its own claim.
    for (let index = 0; index < CLIENT_FAILURES; index += 1) {
      const answer = await wrong(`${randomBytes(1)[0]}.0.0.1, 198.51.100.1, 172.30.0.9`);
      assert(answer.status === 401, `failure ${index + 1} answered ${answer.status}`);
    }
    const blocked = await wrong("198.51.100.1");
    assert(blocked.status === 429 && blocked.headers["retry-after"] === "900" && blocked.text.includes("Try again in 15 minutes."), `the sixth failure answered ${blocked.status} ${blocked.headers["retry-after"]}`);
    const right = await signIn(port, { key, client: "198.51.100.1" });
    assert(right.status === 429 && !right.headers["set-cookie"], "a blocked client's key was compared");
    assert((await signIn(port, { key, client: "198.51.100.2" })).status === 303, "another client is blocked too");
    server.advance(FAILURE_WINDOW_MS - 1_000);
    assert((await wrong("198.51.100.1")).headers["retry-after"] === "1", "the first block is not 15 minutes");
    server.advance(1_000);
    for (let index = 0; index < CLIENT_FAILURES; index += 1) assert((await wrong("198.51.100.1")).status === 401, "a client is blocked after its block ran out");
    const again = await wrong("198.51.100.1");
    assert(again.status === 429 && again.headers["retry-after"] === "1800", `the second block is ${again.headers["retry-after"]} s`);
    // A success clears the client's count.
    for (let index = 0; index < CLIENT_FAILURES - 1; index += 1) await wrong("198.51.100.3");
    assert((await signIn(port, { key, client: "198.51.100.3" })).status === 303, "four failures block");
    for (let index = 0; index < CLIENT_FAILURES - 1; index += 1) assert((await wrong("198.51.100.3")).status === 401, "a success did not clear the count");
  } finally {
    await server.close();
  }

  // Only X-Forwarded-For names a client behind the proxy: a rotating X-Real-Ip changes nothing.
  const spoofed = await rig(dir);
  try {
    const wrong = (address: number) => signIn(spoofed.port, { key: newKey(), headers: { "x-real-ip": `203.0.113.${address}` } });
    for (let index = 0; index < CLIENT_FAILURES; index += 1) assert((await wrong(index)).status === 401, `failure ${index + 1} was blocked early`);
    assert((await wrong(CLIENT_FAILURES)).status === 429, "X-Real-Ip changes who is counted");
  } finally {
    await spoofed.close();
  }

  const everyone = await rig(dir);
  try {
    for (let index = 0; index < GLOBAL_FAILURES; index += 1) {
      const answer = await signIn(everyone.port, { key: newKey(), client: `203.0.113.${Math.floor(index / (CLIENT_FAILURES - 1))}` });
      assert(answer.status === 401, `failure ${index + 1} of all answered ${answer.status}`);
    }
    const fresh = await signIn(everyone.port, { key: everyone.key, client: "203.0.113.200" });
    assert(fresh.status === 429 && fresh.headers["retry-after"] === "900", `after ${GLOBAL_FAILURES} failures a new client got ${fresh.status}`);
    everyone.advance(FAILURE_WINDOW_MS);
    assert((await signIn(everyone.port, { key: everyone.key, client: "203.0.113.200" })).status === 303, "the global limit does not drain");
  } finally {
    await everyone.close();
  }
}

/** Sign-ins sent at once, their bodies held back until each has passed the first limit check. */
async function parallelSignInChecks(dir: string): Promise<void> {
  const server = await rig(dir);
  const count = CLIENT_FAILURES * 3;
  const body = new URLSearchParams({ key: newKey() }).toString();
  const headers = { host: TUNNEL, origin: PUBLIC_ORIGIN, "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(body)), expect: "100-continue" };
  const held = Array.from({ length: count }, () => {
    const sent = httpRequest({ host: "127.0.0.1", port: server.port, method: "POST", path: "/signin", agent: false, headers });
    // Node says 100 Continue as it hands the request to the server, which then waits for the body.
    const waiting = new Promise<void>((resolve, reject) => { sent.once("continue", resolve); sent.once("error", reject); });
    const status = new Promise<number>((resolve, reject) => { sent.once("response", (response) => { response.resume(); resolve(response.statusCode ?? 0); }); sent.once("error", reject); });
    status.catch(() => undefined);
    sent.flushHeaders();
    return { sent, waiting, status };
  });
  try {
    await within(Promise.all(held.map((one) => one.waiting)), 10_000, "the sign-ins' headers");
    for (const { sent } of held) sent.end(body);
    const statuses = await within(Promise.all(held.map((one) => one.status)), 10_000, "the sign-ins sent at once");
    const compared = statuses.filter((status) => status === 401).length;
    assert(compared === CLIENT_FAILURES && statuses.filter((status) => status === 429).length === count - CLIENT_FAILURES, `of ${count} sign-ins sent at once, ${compared} had their key compared: ${statuses.join()}`);
  } finally {
    for (const { sent } of held) sent.destroy();
    await server.close();
  }
}

/** Per-port Tailscale Serve skips the Hub and shares its host name with every app: no sign-in there. */
async function perPortChecks(dir: string): Promise<void> {
  const server = await rig(dir);
  const { port, key } = server;
  try {
    const host = "hub-node.tail1234.ts.net:18802";
    for (const answer of [await call(port, "GET", "/signin", { host }), await signIn(port, { key, host, origin: `https://${host}` })]) {
      assert(answer.status === 403 && !answer.headers["set-cookie"] && !/<form|<input/iu.test(answer.text) && answer.text.includes("Public Web or Tailscale Services"), `the per-port address answered ${answer.status}: ${answer.text}`);
    }
    for (const good of ["agent-sync.tail1234.ts.net", "agent-sync.tail1234.ts.net:443"]) {
      assert((await call(port, "GET", "/signin", { host: good })).text.includes('name="key"'), `${good} has no sign-in form`);
      assert((await signIn(port, { key, host: good, origin: "https://agent-sync.tail1234.ts.net" })).status === 303, `${good} refused the key`);
    }
  } finally {
    await server.close();
  }
}

/** APP_BASE_URL names an origin of the app too, as APP_URL does. */
async function baseUrlChecks(dir: string): Promise<void> {
  const origin = "https://agent-sync.base.example.test";
  const server = await rig(dir, { ...HUB_ENV, APP_BASE_URL: `${origin}/` });
  try {
    const cookie = await session(server.port, { key: server.key, origin });
    const answer = await call(server.port, "GET", "/api/console/runtime", { host: TUNNEL, cookie, origin });
    assert(answer.status === 200, `a request from APP_BASE_URL's origin answered ${answer.status}: ${answer.text}`);
  } finally {
    await server.close();
  }
}

/** An upstream failure is answered as 503, since the Hub swaps any 502 or 504 for its starting page. */
async function gatewayChecks(dir: string): Promise<void> {
  const failing: ConsoleServer = { ...HUB_CONSOLE, handle: async (request) => ({ status: request.url === "/api/overview" ? 504 : 502, type: "text/plain; charset=utf-8", body: "Quint did not finish\n" }) };
  const server = await rig(dir, HUB_ENV, failing);
  try {
    const cookie = await session(server.port, { key: server.key });
    for (const path of ["/api/overview", "/api/console/runtime"]) {
      const answer = await call(server.port, "GET", path, { host: TUNNEL, cookie });
      assert(answer.status === 503 && JSON.parse(answer.text).message === "Quint did not finish", `${path} answered ${answer.status}: ${answer.text}`);
    }
  } finally {
    await server.close();
  }
}

/** A script run to its end, without blocking the server in this process that it may call. */
function runScript(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; output: string }> {
  return within(new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => { output += String(chunk); });
    child.stderr.on("data", (chunk: Buffer) => { output += String(chunk); });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output }));
  }), 20_000, `${command} ${args.join(" ")}`);
}

/** The image (Dockerfile, docker/) and the workflow that publishes it. Building it needs Docker. */
async function containerChecks(dir: string): Promise<string[]> {
  const dockerfile = readFileSync(join(ROOT, "Dockerfile"), "utf8");
  const { version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
  assert(dockerfile.includes(`\nARG VERSION=${version}\n`), `the Dockerfile's ARG VERSION is not package.json's ${version}`);
  const stages = new Set<string>();
  for (const [, image, stage] of dockerfile.matchAll(/^FROM (\S+)(?: AS (\S+))?$/gmu)) {
    assert(stages.has(image) || /@sha256:[0-9a-f]{64}$/u.test(image), `the Dockerfile's FROM ${image} is not pinned by digest`);
    if (stage) stages.add(stage);
  }
  const packages = (/apt-get install -y --no-install-recommends([\s\S]*?)&& rm/u.exec(dockerfile)?.[1] ?? "").split(/[\s\\]+/u).filter(Boolean);
  assert(packages.length >= 6 && packages.every((name) => /^[a-z0-9.+-]+=\S+$/u.test(name)), `the Dockerfile installs unpinned packages: ${packages.join(" ")}`);
  // The entry point runs as PID 1 until it execs tini, so tini starts without the key.
  for (const line of ["USER 1000:1000", "EXPOSE 18802", 'ENTRYPOINT ["/opt/ci-agent-sync/docker/entrypoint.sh"]', '  CMD ["node", "/opt/ci-agent-sync/docker/healthcheck.mjs"]']) {
    assert(dockerfile.includes(`\n${line}\n`), `the Dockerfile lost: ${line}`);
  }

  // The image leaves out everything npm's package leaves out for being local or secret, and the
  // other places credentials and state gather; the documented build takes the committed files.
  const ignored = readFileSync(join(ROOT, ".dockerignore"), "utf8").split("\n");
  const { files } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { files: string[] };
  const held = files.filter((entry) => entry.startsWith("!**/") || ["!agents/**/*.redacted.*", "!profiles/machines/local.yaml", "!sync/targets.yaml"].includes(entry)).map((entry) => entry.slice(1).replace(/\/$/u, ""));
  const others = ["**/.git", "**/.claude", ".worktrees", "worktrees", "desktop/src-tauri/target", "tui/target", "**/.npmrc", "**/.auth", "**/.aws", "**/.ssh", "**/.kube", "**/.docker", "**/.config/gh", "**/.bash_history", "**/.gitcredentials", "**/*.asc", "**/runs.jsonl*", "**/*.itf.json", "**/.lemmascript", "video"];
  const missing = [...held, ...others].filter((entry) => !ignored.includes(entry));
  assert(held.length >= 40 && missing.length === 0, `.dockerignore lacks ${missing.join(", ")}`);
  // Only the synthetic traces and example environment files are let back in, and, as its last
  // word, every licence text: the publish workflow counts a file in docker/licenses/ as in the image.
  const kept = ignored.filter((line) => line.startsWith("!")).join();
  assert(kept === "!src/fixtures/**/*.itf.json,!**/.env.example,!docker/licenses/*" && ignored.filter(Boolean).at(-1) === "!docker/licenses/*", `.dockerignore lets back in ${kept}, ending ${ignored.filter(Boolean).at(-1)}`);
  const guide = readFileSync(join(ROOT, "docs", "hub.md"), "utf8");
  for (const [name, text] of [["Dockerfile", dockerfile], ["docs/hub.md", guide]]) {
    assert(text.includes('src=$(mktemp -d) && git archive HEAD | tar -x -C "$src"') && text.includes('docker build -t ci-agent-sync:dev "$src"') && !/docker build -t ci-agent-sync:dev \.(?!\S)/u.test(text), `${name} does not build the committed files alone`);
  }

  // The shell the guide opens in the container does not carry the sign-in key, and the guide does
  // not claim that keeps the key from code run there.
  const shells = guide.match(/^docker exec .*$/gmu) ?? [];
  assert(shells.length > 0 && shells.every((line) => line.includes("-e CI_AGENT_SYNC_KEY= ")) && /can\s+still\s+read\s+the\s+key\s+from\s+other\s+processes/u.test(guide), `docs/hub.md opens a shell as ${shells.join(" | ")}, or promises more than that keeps`);

  // NOTICE.md names what the image redistributes, at the pinned versions, and every licence text
  // it points at is one the build writes or docker/licenses/ holds.
  const notice = /<!-- hand-authored: do not regenerate this section -->[^]*?<!-- end hand-authored -->/u.exec(readFileSync(join(ROOT, "NOTICE.md"), "utf8"))?.[0] ?? "";
  const { toolchains } = readYaml<{ toolchains: Array<{ id: string; version?: string; licence?: string; components?: Array<{ name: string; version: string }> }> }>(join(ROOT, "integrations", "verification", "toolchains.yaml"));
  const shipped = toolchains.filter((tool) => ["quint", "dafny", "bombadil"].includes(tool.id));
  // The image ships all three, so the pins file does not say that nothing of them is shipped.
  assert(shipped.every((tool) => !/nothing ships/iu.test(tool.licence ?? "")) && shipped.find((tool) => tool.id === "quint")?.licence?.includes("container image redistributes it"), "toolchains.yaml does not say that the image redistributes Quint");
  // The pins ship in the npm package and show in the console; NOTICE.md does not ship with them.
  const bare = toolchains.filter((tool) => /(?<!the repository's )NOTICE\.md/u.test(tool.licence ?? "")).map((tool) => tool.id);
  assert(bare.length === 0, `toolchains.yaml names NOTICE.md as if it came with it, for ${bare.join(", ")}`);
  const installed = shipped.flatMap((tool) => [`${tool.id[0].toUpperCase()}${tool.id.slice(1)} ${tool.version}`, ...(tool.components ?? []).map((part) => `${part.name.replace(/^Quint R/u, "r")} ${part.version}`)]);
  const unnamed = installed.filter((program) => !notice.toLowerCase().includes(program.toLowerCase()));
  assert(installed.length === 5 && unnamed.length === 0, `NOTICE.md does not name what the image redistributes: ${unnamed.join(", ")}`);
  // The pins name what is installed, not what those programs carry inside them. A row of
  // NOTICE.md names each of these, so nothing is published before its licence text is in the image.
  const listed = notice.split("\n").filter((line) => line.startsWith("|")).slice(2).map((line) => line.split("|")[1].trim());
  const carried = [/^Deno /u, /^rusty_v8 /u, /^V8 /u, /\bICU\b/u, /SQLite/u, /sweet-monads/u, /crates compiled into the Quint Rust evaluator/u, /NOTICE file of Apalache/u, /^Z3,/u, /^cvc5 /u, /GMP/u, /^zstd-jni /u, /^logback /u, /Netty/u, /Jetty/u, /Guava/u, /notices of that \.NET runtime/u, /OmniSharp/u, /\bBoa\b/u, /Manrope/u, /Yarn/u, /@sigstore\/verify/u, /bundled into the scripts of Yarn/u];
  const unlisted = carried.filter((name) => !listed.some((program) => name.test(program)));
  assert(unlisted.length === 0, `NOTICE.md has no row naming ${unlisted.map((name) => name.source).join(", ")}`);
  const writes = dockerfile.replace(/(^|\s)#.*$/gmu, "");
  const texts = [...notice.matchAll(/`(?:(?:docker|\/opt\/toolchains)\/licenses\/([^`]+)|([\w-]+(?:\.[\w-]+)*\.txt))`/gu)].map((match) => match[1] ?? match[2]);
  assert(texts.length >= 3 && texts.every((file) => new RegExp(`> /opt/toolchains/licenses/${file.replaceAll(".", "\\.")}(?![\\w.+-])`, "u").test(writes) || existsSync(join(ROOT, "docker", "licenses", file))), `the image would lack a licence text NOTICE.md names: ${texts.join(", ")}`);
  assert(dockerfile.includes("cp docker/licenses/* /opt/toolchains/licenses/"), "the image does not copy docker/licenses/");
  // A new named volume takes /data/repos from the image, so a folder bound under it does not
  // leave Docker to make it as root.
  assert(/^RUN install -d -o node -g node \/data \/data\/repos$/mu.test(dockerfile), "the image does not make /data/repos for the console's user");
  // Checks, simulations, replays and sign-off make temporary folders: the docs do not promise
  // that /data is the only place written.
  assert(!/writes? only under\s+`?\/data/u.test(`${guide}\n${dockerfile}`) && /need a writable\s+`\/tmp`/u.test(guide) && /writable \/tmp/u.test(dockerfile), "docs/hub.md or the Dockerfile does not say that checks need a writable /tmp");

  // The health check passes against a Hub mode server's /healthz, and fails when nothing answers.
  const healthcheck = join(ROOT, "docker", "healthcheck.mjs");
  const server = await rig(dir);
  const env = cleanEnv({ CI_AGENT_SYNC_PORT: String(server.port) });
  try {
    const healthy = await runScript(process.execPath, [healthcheck], env);
    assert(healthy.code === 0, `the health check failed against Hub mode: ${healthy.output}`);
  } finally {
    await server.close();
  }
  const gone = await runScript(process.execPath, [healthcheck], env);
  assert(gone.code === 1 && gone.output.includes("/healthz did not answer"), `the health check passed with nothing listening: ${gone.code} ${gone.output}`);

  if (process.platform === "win32") return ["hub: the container's entry point (a POSIX shell script)"];
  // The entry point, with its two folders moved into a temporary one and stand-ins for tini and
  // node: the key reaches node on descriptor 3, whole, and neither tini nor node has it in its
  // environment, which Linux keeps readable for as long as a process runs.
  const entry = join(ROOT, "docker", "entrypoint.sh");
  assert((statSync(entry).mode & 0o111) !== 0, "docker/entrypoint.sh is not executable");
  const script = readFileSync(entry, "utf8");
  const moved = script.replace(/^store=\/opt\/ci-agent-sync$/mu, `store='${join(dir, "store")}'`).replace(/^data=\/data$/mu, `data='${join(dir, "data")}'`);
  assert(moved.includes(`store='${join(dir, "store")}'`) && moved.includes(`data='${join(dir, "data")}'`), "docker/entrypoint.sh no longer sets store and data on their own lines");
  const bin = join(dir, "entry-bin");
  mkdirSync(bin);
  const copy = join(dir, "entrypoint.sh");
  assert((moved.match(/^ *exec \/usr\/bin\/tini -- /gmu) ?? []).length === 2, "docker/entrypoint.sh does not exec tini with and without a key");
  writeFileSync(copy, moved.replaceAll("/usr/bin/tini", join(bin, "tini")));
  const seen = { env: join(dir, "entry-env"), args: join(dir, "entry-args"), key: join(dir, "entry-key"), init: join(dir, "entry-init-env") };
  writeFileSync(join(bin, "tini"), `#!/bin/sh\nenv > '${seen.init}'\n[ "$1" = -- ] || exit 3\nshift\nexec "$@"\n`);
  chmodSync(join(bin, "tini"), 0o755);
  writeFileSync(join(bin, "node"), `#!/bin/sh\nenv > '${seen.env}'\nprintf '%s\\n' "$@" > '${seen.args}'\nif [ "$1" != none ]; then cat <&3 > '${seen.key}' 2>/dev/null || true; fi\n`);
  chmodSync(join(bin, "node"), 0o755);
  const path = `${bin}${delimiter}${process.env.PATH ?? ""}`;
  const key = `${newKey()} $HOME "quoted" \\n 'x' # `;
  const handed = await runScript("sh", [copy, "--quiet"], cleanEnv({ PATH: path, CI_AGENT_SYNC_KEY: key, CI_AGENT_SYNC_PORT: "1234" }));
  assert(handed.code === 0, `the entry point exited ${handed.code}: ${handed.output}`);
  assert(readFileSync(seen.key, "utf8") === `${key}\n`, "the key did not arrive whole on descriptor 3");
  for (const [process_, file] of [["tini", seen.init], ["the console", seen.env]]) {
    const given = readFileSync(file, "utf8");
    assert(!given.includes("CI_AGENT_SYNC_KEY") && !given.includes(key.slice(0, 32)), `the entry point left the key in ${process_}'s environment`);
  }
  const args = readFileSync(seen.args, "utf8").trimEnd().split("\n");
  assert(args.indexOf("--disable-sigusr1") >= 0 && args.indexOf("--disable-sigusr1") < args.indexOf(join(dir, "store", "src", "cli.ts")), `the console would open Node's inspector on SIGUSR1: ${args.join(" ")}`);
  assert(args.join(" ").endsWith(`${join(dir, "store", "src", "cli.ts")} atlas --hub --bind 0.0.0.0 --port 1234 --quiet --key-fd 3`), `the entry point ran node ${args.join(" ")}`);
  for (const folder of ["home", "state", "local", "repos"]) assert(statSync(join(dir, "data", folder)).isDirectory(), `the entry point did not make data/${folder}`);
  rmSync(seen.key, { force: true });
  const keyless = await runScript("sh", [copy], cleanEnv({ PATH: path }));
  assert(keyless.code === 0 && !readFileSync(seen.args, "utf8").includes("--key-fd") && readFileSync(seen.args, "utf8").includes("18802"), `without a key the entry point ran node ${readFileSync(seen.args, "utf8")}`);
  assert(!handed.output.includes("not writable") && !keyless.output.includes("not writable"), `a writable workspace is called unwritable: ${handed.output}${keyless.output}`);
  if (process.getuid?.() === 0) return ["hub: the entry point's warning about an unwritable workspace (root writes anywhere)"];
  // A /data/repos that Docker made as root for a folder bound under it: the console starts, and
  // the log says New app cannot add to it.
  const repos = join(dir, "data", "repos");
  chmodSync(repos, 0o555);
  rmSync(seen.args, { force: true });
  try {
    const locked = await runScript("sh", [copy], cleanEnv({ PATH: path, CI_AGENT_SYNC_KEY: key }));
    assert(locked.code === 0 && existsSync(seen.args) && locked.output.includes(`${repos} is not writable by user ${process.getuid?.()}: New app cannot add a project there.`), `with an unwritable workspace the entry point exited ${locked.code} saying ${locked.output}`);
  } finally {
    chmodSync(repos, 0o755);
  }
  return [];
}

type WorkflowStep = { name?: string; id?: string; uses?: string; run?: string; if?: string; with?: Record<string, unknown>; env?: Record<string, string>; "continue-on-error"?: unknown };
type WorkflowJob = { needs?: unknown; if?: string; permissions?: unknown; environment?: { name?: string }; outputs?: Record<string, string>; env?: Record<string, string>; steps: WorkflowStep[] };
type Workflow = { on: { workflow_dispatch: { inputs: Record<string, { type?: string; default?: unknown }> } }; permissions: unknown; concurrency: { "cancel-in-progress"?: unknown }; jobs: { verify: WorkflowJob; image: WorkflowJob } };

/** Nothing is published while NOTICE.md lists something the image carries without its licence text. */
function licenceGateChecks(dir: string, step: WorkflowStep & { run: string }): void {
  assert(step.if === undefined, "the publish workflow can skip its licence check");
  const gate = (folder: string) => {
    const done = spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", step.run], { cwd: folder, env: cleanEnv({}), encoding: "utf8", timeout: 30_000 });
    return { code: done.status, log: `${done.stdout}${done.stderr}` };
  };
  const table = (rows: string[]) => ["## What the container image redistributes", "", "| Program | Licence | Where its text is |", "| --- | --- | --- |", ...rows, "", "<!-- end hand-authored -->", ""].join("\n");
  // A build that installs one Debian package and writes three texts, one of them last in its
  // line, and only names two more in comments; and a docker/licenses/ with files that carry no
  // text, or that the image would not have under that name.
  const folder = join(dir, "licences");
  const vendored = join(folder, "docker", "licenses");
  mkdirSync(vendored, { recursive: true });
  writeFileSync(join(folder, "Dockerfile"), [
    "RUN apt-get install -y --no-install-recommends \\",
    "    git=1:2.39.5 \\",
    "  && rm -rf /var/lib/apt/lists/*",
    'RUN unzip -p "$jar" LICENSE > /opt/toolchains/licenses/Built-MIT.txt \\',
    '  && unzip -p "$jar" NOTICE > /opt/toolchains/licenses/Replaced-MIT.txt \\',
    '  && unzip -p "$jar" COPYING > /opt/toolchains/licenses/Last-MIT.txt',
    "#  && unzip -p \"$jar\" Z3 > /opt/toolchains/licenses/Comment-MIT.txt \\",
    "RUN true # > /opt/toolchains/licenses/Aside-MIT.txt",
    "",
  ].join("\n"));
  for (const [file, text] of [["Vendored-MIT.txt", "The text.\n"], ["Vendored.md", "The text.\n"], [".Hidden-MIT.txt", "The text.\n"], ["Empty-MIT.txt", ""], ["Blank-MIT.txt", " \n\t\n"], ["Replaced-MIT.txt", ""]]) {
    writeFileSync(join(vendored, file), text);
  }
  symlinkSync("Vendored-MIT.txt", join(vendored, "Link-MIT.txt"));
  const complete = [
    "| Built | MIT | `Built-MIT.txt`, from a jar |",
    "| Written last in its line | MIT | `Last-MIT.txt` |",
    "| Vendored | MIT \\| BSD | `Vendored-MIT.txt` |",
    "| By path | MIT | `docker/licenses/Vendored.md` and `/opt/toolchains/licenses/Built-MIT.txt` |",
    "| Node.js, npm and more | MIT | `/usr/local/LICENSE` and `/usr/local/lib/node_modules/npm/LICENSE` |",
    "| Debian packages, git among them | their own | `/usr/share/doc/<package>/copyright`, such as `/usr/share/doc/git/copyright` |",
    "| Apalache 1.0.0 | Apache-2.0 | `LICENSE` beside it |",
    "| [Apalache](https://example.invalid/apalache) 1.0.0 | Apache-2.0 | `/opt/toolchains/cache/quint/1.0.0/apalache-dist-1.0.0/apalache/LICENSE` |",
    "| Linked in | LGPL-3.0, which builds on GPL-3.0 | `/usr/share/common-licenses/LGPL-3` and `/usr/share/common-licenses/GPL-3` |",
    "| Public domain data | CC0-1.0 | `/usr/share/common-licenses/CC0-1.0` |",
  ];
  const withRow = (row: string) => table([...complete, row]);
  const naming = (name: string, licence = "MIT") => withRow(`| Z3 | ${licence} | \`${name}\` |`);
  const refused = (name: string) => `NOTICE.md names ${name}, which`;
  const noRow = "NOTICE.md has a table line that is not written as";
  for (const [label, notice, code, said] of [
    ["with every text", table(complete), 0, ""],
    ["with a row naming no text", withRow("| Z3, inside Apalache | MIT | not yet in the image |"), 1, "names no licence text for Z3, inside Apalache\n"],
    ["with a row that names a text and still marks one", withRow("| Dafny | MIT | `Vendored-MIT.txt`; Boogie's is Not yet in the image |"), 1, "NOTICE.md still says a licence text for Dafny is not yet in the image\n"],
    ["naming a text nothing provides", naming("Z3-MIT.txt"), 1, refused("Z3-MIT.txt")],
    ["naming an empty text", naming("Empty-MIT.txt"), 1, refused("Empty-MIT.txt")],
    ["naming a text of nothing but spaces", naming("Blank-MIT.txt"), 1, refused("Blank-MIT.txt")],
    ["naming a file the image's cp leaves out", naming(".Hidden-MIT.txt"), 1, refused(".Hidden-MIT.txt")],
    ["naming a link", naming("Link-MIT.txt"), 1, refused("Link-MIT.txt")],
    ["naming a file in other letters", naming("vendored-mit.txt"), 1, refused("vendored-mit.txt")],
    ["naming a written text that an empty file replaces", naming("Replaced-MIT.txt"), 1, refused("Replaced-MIT.txt")],
    ["naming a text only a comment line writes", naming("Comment-MIT.txt"), 1, refused("Comment-MIT.txt")],
    ["naming a text only a comment after a command writes", naming("Aside-MIT.txt"), 1, refused("Aside-MIT.txt")],
    ["naming a missing text by its path here", naming("docker/licenses/Z3-MIT.txt"), 1, refused("docker/licenses/Z3-MIT.txt")],
    ["naming a missing text by its path in the image", naming("/opt/toolchains/licenses/Bombadil-MIT.txt"), 1, refused("/opt/toolchains/licenses/Bombadil-MIT.txt")],
    ["naming only a missing text that is no .txt file", withRow("| Dafny | MIT | `LICENSE.md`, to be added |"), 1, "NOTICE.md names LICENSE.md, which is no licence text the image has for Dafny\n::error::NOTICE.md names no licence text for Dafny\n"],
    ["naming a missing text beside one it has", withRow("| V8 | BSD-3-Clause | `Vendored-MIT.txt` and `LICENSE.v8` |"), 1, refused("LICENSE.v8")],
    ["naming no more than the folder", withRow("| Z3 | MIT | to be added to `docker/licenses/` |"), 1, refused("docker/licenses/")],
    ["naming a LICENSE outside Apalache's row", naming("LICENSE"), 1, refused("LICENSE")],
    ["naming Node's LICENSE in another row", naming("/usr/local/LICENSE"), 1, refused("/usr/local/LICENSE")],
    ["naming a Debian copyright in another row", naming("/usr/share/doc/<package>/copyright"), 1, refused("/usr/share/doc/<package>/copyright")],
    ["naming the copyright of a package the build does not install", withRow("| Debian packages | their own | `/usr/share/doc/z3/copyright` |"), 1, refused("/usr/share/doc/z3/copyright")],
    ["naming a general text under another licence", naming("/usr/share/common-licenses/GPL-3"), 1, refused("/usr/share/common-licenses/GPL-3")],
    ["naming the GPL's text under the LGPL alone", naming("/usr/share/common-licenses/GPL-3", "LGPL-3.0"), 1, refused("/usr/share/common-licenses/GPL-3")],
    ["naming a base image text that is one program's own", naming("/usr/share/common-licenses/BSD", "BSD-3-Clause"), 1, refused("/usr/share/common-licenses/BSD")],
    ["with an indented row", withRow("  | Z3 | MIT | not yet in the image |"), 1, noRow],
    ["with a row without its outer pipes", withRow("Z3 | MIT | not yet in the image"), 1, noRow],
    ["with a line under the table that Markdown reads as a row", withRow("Z3"), 1, noRow],
    ["with a fourth cell, which Markdown drops", withRow("| Z3 | MIT | not yet | `Vendored-MIT.txt` |"), 1, noRow],
    ["with a row after a blank line", table([...complete, "", "| Z3 | MIT | not yet in the image |"]), 1, "names no licence text for Z3\n"],
    ["without the dashes under its heading", table(complete).replace("| --- | --- | --- |\n", ""), 1, "has no table"],
    ["without the table", "## Another heading\n", 1, "has no table"],
  ] as const) {
    writeFileSync(join(folder, "NOTICE.md"), notice);
    const got = gate(folder);
    assert(got.code === code && got.log.includes(said), `the licence check ${label} exited ${got.code}: ${got.log}`);
  }
  // On this tree it stops for exactly the rows NOTICE.md names no text for, or still marks.
  const section = /\n## What the container image redistributes\n[^]*?<!-- end hand-authored -->/u.exec(readFileSync(join(ROOT, "NOTICE.md"), "utf8"))?.[0] ?? "";
  const rows = section.split("\n").filter((line) => line.startsWith("|")).slice(2).map((line) => line.split("|").map((cell) => cell.trim()));
  const open = rows.flatMap((cells) => {
    if (!cells[3]?.includes("`")) return [`names no licence text for ${cells[1]}`];
    return /not yet in the image/iu.test(cells.join("|")) ? [`still says a licence text for ${cells[1]} is not yet in the image`] : [];
  });
  const real = gate(ROOT);
  const said = [...real.log.matchAll(/^::error::NOTICE\.md (.+)$/gmu)].map((match) => match[1]);
  assert(rows.length >= 8 && real.code === (open.length === 0 ? 0 : 1) && said.join("\n") === open.join("\n"), `on this tree the licence check exited ${real.code} saying ${said.join("; ") || "nothing"}, not ${open.join("; ") || "nothing"}`);
}

/** The publish workflow (.github/workflows/publish-image.yml), with its steps' scripts run against a fixture repository and stand-ins. */
function publishChecks(dir: string): string[] {
  const file = join(ROOT, ".github", "workflows", "publish-image.yml");
  const workflow = readYaml<Workflow>(file);
  const { on, jobs: { verify, image } } = workflow;
  const step = (job: WorkflowJob, id: string): WorkflowStep & { run: string } => {
    const found = job.steps.find((each) => each.id === id);
    assert(found?.run, `publish-image.yml has no script step ${id}`);
    return found as WorkflowStep & { run: string };
  };

  // Only a dispatch runs it, and only the image job, after verify and behind the ghcr
  // environment, may write packages.
  assert(Object.keys(on).join() === "workflow_dispatch" && Object.keys(workflow.jobs).join() === "verify,image" && workflow.concurrency["cancel-in-progress"] === false, "publish-image.yml has another trigger or job, or cancels a publish in flight");
  assert(isDeepStrictEqual(workflow.permissions, { contents: "read" }) && verify.permissions === undefined && isDeepStrictEqual(image.permissions, { contents: "read", packages: "write" }), "publish-image.yml grants more than reading the contents, and writing packages in the image job");
  assert(image.needs === "verify" && image.if === undefined && image.environment?.name === "ghcr" && image.env?.IMAGE === "ghcr.io/companionintelligence/ci-agent-sync", "the image job does not wait for verify and the ghcr environment, or pushes another image");
  const steps = [...verify.steps, ...image.steps];
  assert(verify.steps.some((each) => each.run?.includes("./scripts/verify.sh")) && steps.every((each) => each["continue-on-error"] === undefined), "the publish can go on after a failed check");
  // Known actions only, each pinned to a commit and named with its release.
  const uses = [...readFileSync(file, "utf8").matchAll(/\buses:[ \t]*(.+)$/gmu)].map((match) => match[1].trim());
  const known = /^(?:actions\/(?:checkout|setup-node)|docker\/(?:setup-qemu-action|setup-buildx-action|login-action|build-push-action))@[0-9a-f]{40} # v\d+\.\d+\.\d+$/u;
  assert(uses.length === steps.filter((each) => each.uses).length && uses.length >= 6 && uses.every((action) => known.test(action)), `publish-image.yml uses an unknown or unpinned action: ${uses.join(", ")}`);
  // No input or output is pasted into a script, and the run's token, for ghcr.io, is the one secret.
  assert(steps.every((each) => !each.run?.includes("${{")), "a script in publish-image.yml has an expression pasted into it");
  const login = steps.find((each) => each.uses?.startsWith("docker/login-action@"));
  assert((JSON.stringify(workflow).match(/\bsecrets\b|github\.token/gu) ?? []).length === 1 && login?.with?.password === "${{ secrets.GITHUB_TOKEN }}" && login.with.registry === "ghcr.io", "publish-image.yml reads a secret besides the run's token for ghcr.io");
  // The tag is checked out as a tag, and the image job takes the commit the verify job checked.
  const record = step(verify, "tag");
  const resolve = step(image, "version");
  const checkouts = steps.filter((each) => each.uses?.startsWith("actions/checkout@"));
  const verified = "${{ needs.verify.outputs.commit }}";
  assert(checkouts.length === 2 && checkouts[0].with?.ref === "${{ format('refs/tags/{0}', inputs.tag) }}" && checkouts.every((each) => each.with?.["persist-credentials"] === false), "a checkout is not of the tag, or keeps the token");
  assert(verify.steps.indexOf(record) === 1 && verify.outputs?.commit === "${{ steps.tag.outputs.commit }}" && checkouts[1].with?.ref === verified && resolve.env?.VERIFIED === verified, "the image job does not take the commit the verify job checked");
  const built = image.steps.filter((each) => each.uses?.startsWith("docker/build-push-action@"));
  const tags = String(built[0]?.with?.tags).trim().split("\n");
  assert(built.length === 1 && built[0].if === "steps.registry.outputs.publish == 'true'" && built[0].with?.context === "." && built[0].with.platforms === "linux/amd64,linux/arm64" && tags.every((tag) => tag.startsWith("${{ env.IMAGE }}:")), "the build does not wait for the registry lookup, or builds something else");
  // The build pulls two images besides the Dockerfile's base: QEMU (run privileged) and BuildKit.
  const given = (action: string, input: string) => String(image.steps.find((each) => each.uses?.startsWith(`${action}@`))?.with?.[input]);
  const builders = [given("docker/setup-qemu-action", "image"), given("docker/setup-buildx-action", "driver-opts")];
  assert(/^docker\.io\/tonistiigi\/binfmt:qemu-v[\d.]+@sha256:[0-9a-f]{64}$/u.test(builders[0]) && /^image=moby\/buildkit:v[\d.]+@sha256:[0-9a-f]{64}$/u.test(builders[1]), `the build's QEMU or BuildKit image is not pinned by digest: ${builders.join(", ")}`);

  if (process.platform === "win32") return ["hub: the publish workflow's scripts (bash)"];
  const lacking = ["bash", "jq"].filter((tool) => spawnSync(tool, ["--version"]).status !== 0);
  if (lacking.length > 0 && !process.env.CI) return [`hub: the publish workflow's scripts (no ${lacking.join(" or ")})`];

  licenceGateChecks(dir, step(verify, "licences"));

  const repo = join(dir, "release");
  mkdirSync(join(repo, "src"), { recursive: true });
  const env = cleanEnv({ HOME: repo, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" });
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[name];
  const git = (...args: string[]): string => {
    const done = spawnSync("git", args, { cwd: repo, env, encoding: "utf8" });
    assert(done.status === 0, `git ${args.join(" ")}: ${done.stderr}`);
    return done.stdout.trim();
  };
  const commit = (version: string, app = version): string => {
    writeFileSync(join(repo, "package.json"), `${JSON.stringify({ version })}\n`);
    writeFileSync(join(repo, "src", "atlas-web.ts"), `export const APP_VERSION = "${app}";\n`);
    git("add", "-A");
    git("commit", "--quiet", "--allow-empty", "-m", version);
    return git("rev-parse", "HEAD");
  };
  // A step's script as the runner starts it, with its outputs in a file.
  const run = (script: string, values: Record<string, string>) => {
    const [file, outputs, summary] = ["step.sh", "step-outputs", "step-summary"].map((name) => join(dir, name));
    writeFileSync(file, script);
    writeFileSync(outputs, "");
    writeFileSync(summary, "");
    const done = spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", file], { cwd: repo, env: { ...env, GITHUB_OUTPUT: outputs, GITHUB_STEP_SUMMARY: summary, ...values }, encoding: "utf8", timeout: 30_000 });
    return { code: done.status, log: `${done.stdout}${done.stderr}`, outputs: readFileSync(outputs, "utf8") };
  };

  git("init", "--quiet", "--initial-branch=main");
  const released = commit("1.2.3");
  git("tag", "v1.2.3");
  git("update-ref", "refs/remotes/origin/main", released);
  const recorded = run(record.run, {});
  assert(recorded.code === 0 && recorded.outputs === `commit=${released}\n`, `the verify job recorded ${recorded.outputs}: ${recorded.log}`);
  const release = { INPUT_TAG: "v1.2.3", DEFAULT_BRANCH: "main", VERIFIED: released, GITHUB_REF: "refs/heads/main" };
  const good = run(resolve.run, release);
  assert(good.code === 0 && good.outputs === `version=1.2.3\ncommit=${released}\nshort=${released.slice(0, 12)}\n`, `releasing the verified tag exited ${good.code}: ${good.log}${good.outputs}`);
  const refused = (message: string, values: Record<string, string> = {}) => {
    const answer = run(resolve.run, { ...release, ...values });
    assert(answer.code === 1 && answer.log.includes(message) && answer.outputs === "", `expected "${message}", got ${answer.code}: ${answer.log}`);
  };
  refused("the verify job named no commit", { VERIFIED: "" });
  // The tag moves on while the approval waits; the image job has the verified commit checked out.
  const moved = commit("1.2.3");
  git("update-ref", "refs/remotes/origin/main", moved);
  git("tag", "--force", "v1.2.3");
  git("checkout", "--quiet", "--detach", released);
  refused(`v1.2.3 moved since the verify job: it checked ${released}, the tag now names ${moved}`);
  // Or the checkout is not the commit the tag still names.
  git("tag", "--force", "v1.2.3", released);
  git("checkout", "--quiet", "--detach", moved);
  refused("v1.2.3 moved since the verify job");
  // Otherwise the checkout is the tag's commit: a tag off the default branch, another version
  // than the tag's, or an APP_VERSION that disagrees, is refused, and so is a branch dispatch.
  git("checkout", "--quiet", "--detach", released);
  refused("not a tag in this repository", { INPUT_TAG: "v9.9.9" });
  refused("dispatch this workflow from main, not refs/heads/side", { GITHUB_REF: "refs/heads/side" });
  git("tag", "v7.0.0");
  refused("tag v7.0.0 does not match package.json version 1.2.3", { INPUT_TAG: "v7.0.0" });
  for (const [version, app, merged, message] of [
    ["2.0.0", "2.0.0", false, "is not reachable from main"],
    ["1.3.0", "9.9.9", true, "reports APP_VERSION '9.9.9' but package.json is 1.3.0"],
    ["1.4", "1.4", true, "1.4 cannot be an image tag"],
  ] as const) {
    const made = commit(version, app);
    git("tag", `v${version}`);
    if (merged) git("update-ref", "refs/remotes/origin/main", made);
    refused(message, { INPUT_TAG: `v${version}`, VERIFIED: made });
    git("checkout", "--quiet", "--detach", released);
  }

  // Only a tag the registry says it does not have is built. docker and sleep are stand-ins; docker
  // answers as buildx does, which reads every platform manifest too unless asked for --raw.
  const registry = step(image, "registry");
  const first = on.workflow_dispatch.inputs.first_publish;
  assert(first?.type === "boolean" && first.default === false && registry.env?.FIRST_PUBLISH === "${{ inputs.first_publish }}", "first_publish is not a boolean input that is off by default");
  const ref = `${image.env?.IMAGE}:1.2.3`;
  const manifest = JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json" });
  const digest = `sha256:${createHash("sha256").update(manifest).digest("hex")}`;
  const bin = join(dir, "registry-bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> "$CALLS"
down() { echo "ERROR: unexpected status from HEAD request to https://ghcr.io/v2/x/manifests/1.2.3: 503 Service Unavailable" >&2; exit 1; }
case "$ANSWER" in
  missing) echo "ERROR: ${ref}: not found" >&2; exit 1 ;;
  elsewhere) echo "ERROR: ${ref}@sha256:00: not found" >&2; exit 1 ;;
  refused) echo 'ERROR: failed to do request: Head "https://ghcr.io/v2/": connect: connection refused' >&2; exit 1 ;;
  down) down ;;
  flaky) [ "$(grep -c '' "$CALLS")" -gt 1 ] || down ;;
esac
case " $* " in
  *" --raw "*) printf '%s' '${manifest}' ;;
  *) [ "$ANSWER" != child ] || { echo "ERROR: ${ref}@sha256:00: not found" >&2; exit 1; }; echo ${digest} ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(bin, "sleep"), '#!/bin/sh\necho "$1" >> "$SLEEPS"\n', { mode: 0o755 });
  if (spawnSync("sha256sum", ["--version"]).status !== 0) writeFileSync(join(bin, "sha256sum"), "#!/bin/sh\nexec shasum -a 256\n", { mode: 0o755 });
  const held = `publish=false\ndigest=${digest}\n`;
  // The registry's answer, first_publish, then the exit code, the step's outputs and the lookups.
  const cases: Array<[string, string, number, string, number]> = [
    ["found", "false", 0, held, 1],
    ["child", "false", 0, held, 1],
    ["missing", "false", 0, "publish=true\n", 1],
    ["flaky", "false", 0, held, 2],
    ["down", "false", 1, "", 3],
    ["refused", "false", 1, "", 3],
    ["elsewhere", "false", 1, "", 3],
    ["down", "true", 0, "publish=true\n", 3],
    ["found", "true", 0, held, 1],
  ];
  const [calls, sleeps] = [join(dir, "registry-calls"), join(dir, "registry-sleeps")];
  const lines = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean);
  for (const [answer, firstPublish, code, outputs, lookups] of cases) {
    writeFileSync(calls, "");
    writeFileSync(sleeps, "");
    const got = run(registry.run, { PATH: `${bin}${delimiter}${env.PATH ?? ""}`, IMAGE: image.env?.IMAGE ?? "", VERSION: "1.2.3", FIRST_PUBLISH: firstPublish, RUNNER_TEMP: dir, ANSWER: answer, CALLS: calls, SLEEPS: sleeps });
    const waited = lines(sleeps).join();
    assert(got.code === code && got.outputs === outputs && lines(calls).length === lookups && waited === ["", "10", "10,20"][lookups - 1], `a registry answering ${answer} (first_publish ${firstPublish}) gave exit ${got.code} after ${lines(calls).length} lookups, waiting ${waited}: ${got.outputs}${got.log}`);
  }
  return [];
}

/** The environment of a console started by these tests: this one, without any Hub or console setting. */
function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(APP_|HUB_|CI_AGENT_SYNC_(KEY|HUB|DESKTOP|TUI|PORT)$)/u.test(name)));
  return { ...env, ...extra };
}

const cliArguments = (args: string[]) => ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "atlas", ...args];

type Started = { child: ChildProcess; port: number; line: string; output(): string; stop(): Promise<number | null> };

function startConsole(args: string[], env: NodeJS.ProcessEnv, descriptor?: string): Promise<Started> {
  const child = spawn(process.execPath, cliArguments(args), { cwd: ROOT, env, stdio: descriptor === undefined ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "pipe", "pipe"] });
  if (descriptor !== undefined) (child.stdio[3] as Writable).end(descriptor);
  let output = "";
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  const stop = async (): Promise<number | null> => {
    child.kill("SIGTERM");
    return within(exited, 10_000, "the console stopping");
  };
  return within(new Promise<Started>((resolve, reject) => {
    const read = (chunk: Buffer): void => {
      output += String(chunk);
      const match = /^.*listening (?:on|at) \S*?:(\d+)\b.*$/mu.exec(output);
      if (match) resolve({ child, port: Number(match[1]), line: match[0], output: () => output, stop });
    };
    child.stdout?.on("data", read);
    child.stderr?.on("data", read);
    child.once("exit", (code) => reject(new Error(`the console exited ${code} before it listened: ${output}`)));
  }), 20_000, "the console starting").catch((error: unknown) => {
    child.kill("SIGKILL");
    throw error;
  });
}

async function cliChecks(dir: string): Promise<string[]> {
  const skipped: string[] = [];
  const key = newKey();
  const run = (args: string[], env: Record<string, string>) => spawnSync(process.execPath, cliArguments(args), { cwd: ROOT, env: cleanEnv(env), encoding: "utf8", timeout: 30_000 });
  const refusals: Array<[string, string[], Record<string, string>, string]> = [
    ["without a key", ["--hub", "--port", "0"], HUB_ENV, "needs the app's sign-in key in CI_AGENT_SYNC_KEY"],
    ["with a short key", ["--hub", "--port", "0"], { ...HUB_ENV, CI_AGENT_SYNC_KEY: key.slice(0, 23) }, "shorter than 24 characters"],
    ["with a long key", ["--hub", "--port", "0"], { ...HUB_ENV, CI_AGENT_SYNC_KEY: key.repeat(9) }, "longer than 256 characters"],
    ["inside the desktop app", ["--hub", "--port", "0"], { ...HUB_ENV, CI_AGENT_SYNC_KEY: key, CI_AGENT_SYNC_DESKTOP: "1" }, "unset CI_AGENT_SYNC_DESKTOP"],
    ["inside the terminal console", ["--port", "0"], { ...HUB_ENV, CI_AGENT_SYNC_HUB: "1", CI_AGENT_SYNC_KEY: key, CI_AGENT_SYNC_TUI: "1" }, "unset CI_AGENT_SYNC_DESKTOP and CI_AGENT_SYNC_TUI"],
    ["with no allowed host", ["--hub", "--port", "0"], { CI_AGENT_SYNC_KEY: key }, "Hub mode has no allowed host"],
    ["with a bad key descriptor", ["--hub", "--port", "0", "--key-fd", "1"], HUB_ENV, "Invalid --key-fd"],
    ["with a bad port", ["--hub", "--port", "70000"], { ...HUB_ENV, CI_AGENT_SYNC_KEY: key }, "Invalid port"],
    ["with a second port", ["--hub", "--port", "0", "--port", "9000"], { ...HUB_ENV, CI_AGENT_SYNC_KEY: key }, "--port is given more than once"],
    ["with a second bind", ["--hub", "--bind", "0.0.0.0", "--port", "0", "--bind", "127.0.0.1"], { ...HUB_ENV, CI_AGENT_SYNC_KEY: key }, "--bind is given more than once"],
    // "--flag=value" is a second one too, and alone it would be ignored as well.
    ["with a second port in one argument", ["--hub", "--port", "0", "--port=9000"], { ...HUB_ENV, CI_AGENT_SYNC_KEY: key }, "--port is given more than once"],
    ["with a second bind in one argument", ["--hub", "--bind", "0.0.0.0", "--port", "0", "--bind=127.0.0.1"], { ...HUB_ENV, CI_AGENT_SYNC_KEY: key }, "--bind is given more than once"],
    ["with a second key descriptor in one argument", ["--hub", "--port", "0", "--key-fd", "3", "--key-fd=4"], HUB_ENV, "--key-fd is given more than once"],
    ["with the bind joined to its flag", ["--hub", "--port", "0", "--bind=127.0.0.1"], { ...HUB_ENV, CI_AGENT_SYNC_KEY: key }, "--bind=... is not read"],
    ["with the port joined to its flag", ["--hub", "--bind", "127.0.0.1", "--port=0"], { ...HUB_ENV, CI_AGENT_SYNC_KEY: key }, "--port=... is not read"],
    ["with the key descriptor joined to its flag", ["--hub", "--port", "0", "--key-fd=3"], HUB_ENV, "--key-fd=... is not read"],
  ];
  for (const [label, args, env, message] of refusals) {
    const result = run(args, env);
    const output = `${result.stdout}${result.stderr}`;
    assert(result.status === 2 && output.includes(message), `Hub mode ${label} exited ${result.status}: ${output}`);
    assert(!output.includes(key) && !output.includes(key.slice(0, 23)), `Hub mode ${label} printed the key`);
  }

  // CI_AGENT_SYNC_HUB=1 starts Hub mode too, and says so without the key.
  const hub = await startConsole(["--port", "0", "--bind", "127.0.0.1"], cleanEnv({ ...HUB_ENV, CI_AGENT_SYNC_HUB: "1", CI_AGENT_SYNC_KEY: key }));
  try {
    assert(/^CI Agent Sync \(Hub mode\) listening on 127\.0\.0\.1:\d+; allowed hosts: 7$/u.test(hub.line), `the listen line is ${hub.line}`);
    const health = await call(hub.port, "GET", "/healthz", { host: "anything.invalid" });
    assert(health.text === '{"ok":true}', `Hub mode's /healthz is ${health.text}`);
    assert((await call(hub.port, "GET", "/api/overview", { host: `127.0.0.1:${hub.port}` })).status === 421, "Hub mode answers under the listening address");
  } finally {
    const code = await hub.stop();
    assert(code === 0 && !hub.output().includes(key), `Hub mode stopped with ${code}`);
  }

  if (process.platform === "win32") {
    skipped.push("hub: --key-fd and the child environment (POSIX file descriptors and a shell script)");
  } else {
    // The container hands the key over on a descriptor, and Hub mode binds 0.0.0.0 by default.
    const handed = await startConsole(["--hub", "--port", "0", "--key-fd", "3"], cleanEnv(HUB_ENV), `${key}\n`);
    try {
      assert(handed.line.startsWith("CI Agent Sync (Hub mode) listening on 0.0.0.0:"), `the listen line is ${handed.line}`);
      assert((await signIn(handed.port, { key, host: LOCAL, origin: `http://${LOCAL}` })).status === 303, "the key from the descriptor is refused");
      assert((await signIn(handed.port, { key: `${key}x`, host: LOCAL, origin: `http://${LOCAL}` })).status === 401, "a wrong key was accepted");
    } finally {
      await handed.stop();
    }
    assert(!handed.output().includes(key), "Hub mode printed the key it read from the descriptor");

    // No child the console starts gets the key: a stand-in for Ruby writes down what it was given.
    const bin = join(dir, "bin");
    const seen = join(dir, "child-env.txt");
    mkdirSync(bin);
    writeFileSync(join(bin, "ruby"), `#!/bin/sh\nenv > '${seen}'\necho '{}'\n`);
    chmodSync(join(bin, "ruby"), 0o755);
    const child = await startConsole(["--hub", "--port", "0", "--bind", "127.0.0.1"], cleanEnv({ ...HUB_ENV, CI_AGENT_SYNC_KEY: key, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` }));
    try {
      const cookie = await session(child.port, { key, host: LOCAL, origin: `http://${LOCAL}` });
      const checked = await call(child.port, "GET", "/api/check/fleet", { host: LOCAL, cookie });
      assert(checked.status === 200 && existsSync(seen), `the stand-in for Ruby did not run: ${checked.status} ${checked.text}`);
      const given = readFileSync(seen, "utf8");
      assert(given.includes("APP_INTERNAL_AUTHORITY=") && !given.includes("CI_AGENT_SYNC_KEY") && !given.includes(key), "a child of Hub mode was given the key");
    } finally {
      await child.stop();
    }
  }

  // Loopback mode answers /signin as any other path it does not serve.
  const loopback = await startConsole(["--port", "0"], cleanEnv({}));
  try {
    assert(loopback.line === `CI Agent Sync listening at http://127.0.0.1:${loopback.port}/`, `the loopback listen line is ${loopback.line}`);
    const get = await call(loopback.port, "GET", "/signin");
    const post = await call(loopback.port, "POST", "/signin", { "content-type": "application/x-www-form-urlencoded" }, "key=anything");
    assert(get.status === 404 && get.text === "Not found\n" && !get.headers["set-cookie"], `loopback GET /signin answered ${get.status}: ${get.text}`);
    assert(post.status === 405 && JSON.parse(post.text).message === "Only the named local actions accept POST", `loopback POST /signin answered ${post.status}: ${post.text}`);
    const runtime = JSON.parse((await call(loopback.port, "GET", "/api/console/runtime")).text);
    assert(runtime.status === "ok" && !("hub" in runtime), "loopback runtime says it is in Hub mode");
    for (const path of ["/", "/setup"]) assert(!(await call(loopback.port, "GET", path)).text.includes("agent-atlas-hub"), `loopback ${path} is stamped as Hub mode's`);
  } finally {
    await loopback.stop();
  }
  return skipped;
}

// ── the console page's side: web/console/src/hub.ts, bundled and run against fakes ──────────

type FakeElement = { tagName: string; className: string; attributes: Record<string, string>; listeners: Record<string, () => void>; childNodes: Array<FakeElement | { textContent: string }>; textContent: string };

/** The selector of the stamp a Hub mode page carries: HUB_META, in the words a page asks it by. */
const STAMP = 'meta[name="agent-atlas-hub"]';

type FakeNode = FakeElement & { parent?: FakeNode; remove(): void };

/** The elements under `root` that `found` picks. */
function elements(root: FakeElement, found: (element: FakeElement) => boolean): FakeElement[] {
  return root.childNodes.flatMap((child) => ("tagName" in child ? [...(found(child) ? [child] : []), ...elements(child, found)] : []));
}

function fakeDocument() {
  const element = (tag: string): FakeNode => {
    const node: FakeNode = {
      tagName: tag.toUpperCase(),
      className: "",
      attributes: {} as Record<string, string>,
      listeners: {} as Record<string, () => void>,
      childNodes: [] as FakeElement["childNodes"],
      setAttribute(name: string, value: string) { node.attributes[name] = value; },
      addEventListener(type: string, listener: () => void) { node.listeners[type] = listener; },
      appendChild(child: FakeNode) { node.childNodes.push(child); child.parent = node; return child; },
      remove() { if (node.parent) node.parent.childNodes = node.parent.childNodes.filter((child) => child !== node); node.parent = undefined; },
      get textContent(): string { return node.childNodes.map((child) => child.textContent).join(""); },
    } as FakeNode;
    return node;
  };
  const doc = {
    stamped: false,
    body: element("body"),
    createElement: element,
    createTextNode: (text: string) => ({ textContent: text }),
    querySelector: (selector: string) => (doc.stamped && selector === STAMP ? element("meta") : null),
    getElementById: (id: string) => elements(doc.body, (found) => found.attributes.id === id)[0] ?? null,
  };
  return doc;
}

/** A page as hub.ts sees one; `probe` is what /api/console/runtime answers. */
function fakePage(hash = "") {
  const items = new Map<string, string>();
  const assigned: string[] = [];
  const replaced: string[] = [];
  const requests: string[] = [];
  const sent: Record<string, string>[] = [];
  const shows: Array<(event: { persisted?: boolean }) => void> = [];
  type Seen = { persisted?: boolean; isTrusted?: boolean; preventDefault?(): void };
  const listening: Record<string, Array<(event: Seen) => void>> = {};
  const fire = (type: string, event: Seen = {}) => { for (const listener of listening[type] ?? []) listener(event); };
  // `afterPause`, when set, is what the probe answers once the page has waited.
  const state = { probe: 200 as number | Error, blocked: false, afterPause: undefined as number | Error | undefined };
  const pauses: number[] = [];
  const said: string[] = [];
  const location = { hash, origin: PUBLIC_ORIGIN, assign: (url: string) => void assigned.push(url) };
  const storage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
  const page = {
    location,
    history: { state: null, replaceState: (_data: unknown, _unused: string, url: string) => { replaced.push(url); location.hash = url; } },
    get sessionStorage() {
      if (state.blocked) throw new Error("storage is blocked");
      return storage;
    },
    fetch: async (path: string, init?: { headers?: Record<string, string> }) => {
      requests.push(path);
      sent.push(init?.headers ?? {});
      if (state.probe instanceof Error) throw state.probe;
      return { status: state.probe };
    },
    addEventListener: (type: string, listener: (event: Seen) => void) => {
      (listening[type] ??= []).push(listener);
      if (type === "pageshow") shows.push(listener);
    },
    pause: async (ms: number) => {
      pauses.push(ms);
      if (state.afterPause !== undefined) state.probe = state.afterPause;
    },
    say: (message: string) => void said.push(message),
  };
  return { page, state, items, assigned, replaced, requests, sent, shows, fire, pauses, said };
}

/** The bundle of hub.ts and the live link it guards; each load is a page with fresh state. */
async function clientBundle(dir: string): Promise<() => Promise<any>> {
  const entry = ['export * from "./web/console/src/hub.ts";', 'export { LiveLink } from "./web/console/src/live-link.ts";'].join("\n");
  const built = buildSync({ stdin: { contents: entry, resolveDir: ROOT, sourcefile: "hub-client-entry.ts", loader: "ts" }, bundle: true, format: "esm", platform: "browser", target: "es2022", write: false, logLevel: "silent" });
  const file = join(dir, "hub-client.mjs");
  writeFileSync(file, built.outputFiles[0].text);
  let pages = 0;
  return () => import(`${pathToFileURL(file).href}?page=${++pages}`);
}

async function clientChecks(dir: string): Promise<void> {
  const load = await clientBundle(dir);
  const settle = () => sleep(30);
  const saved = Object.getOwnPropertyDescriptor(globalThis, "document");
  const shown = fakeDocument();
  Object.defineProperty(globalThis, "document", { value: shown, configurable: true, writable: true });
  try {
    // On loopback nothing changes: the same words, no sign-out, errors straight to the live link.
    const loopback = await load();
    assert(loopback.noteRuntime({ status: "ok", desktop: false }) === false && !loopback.inHub(), "a loopback runtime is read as Hub mode");
    for (const other of [undefined, null, "hub", { hub: "true" }, { hub: 1 }]) assert(!loopback.isHub(other), `${JSON.stringify(other)} is read as Hub mode`);
    assert(loopback.chipPlace("Loopback") === "Loopback" && loopback.chipLead("This console answers on 127.0.0.1 only.") === "This console answers on 127.0.0.1 only." && loopback.signOutControl() === null, "loopback shows Hub mode");
    const plain = { accept: "application/json" };
    assert(loopback.asRequest(plain) === plain, "a loopback request is marked");
    assert((loopback.restartHelp() as FakeElement).textContent === "Restart the console: ./bin/agent-atlas --open.", `loopback's restart help is "${(loopback.restartHelp() as FakeElement).textContent}"`);
    const quiet = fakePage();
    let passed = 0;
    let closed = 0;
    let handlers: { error(): void } | undefined;
    loopback.guardStream((given: { error(): void }) => { handlers = given; return { close: () => { closed += 1; } }; }, quiet.page)({ open() {}, event() {}, error: () => { passed += 1; } });
    handlers?.error();
    await settle();
    assert(passed === 1 && closed === 0 && quiet.requests.length === 0 && quiet.assigned.length === 0, "on loopback a stream error did not pass straight through");
    let framed = 0;
    loopback.reloadFrame(() => { framed += 1; }, quiet.page);
    assert(framed === 1 && quiet.requests.length === 0, "loopback asked about a session before reloading a frame");

    // A page the Hub mode server stamped is Hub mode's before, and without, the runtime.
    shown.stamped = true;
    const stamped = await load();
    assert(stamped.HUB_STAMP === STAMP && HUB_META.startsWith('<meta name="agent-atlas-hub" '), "the stamp and its selector differ");
    const early = fakePage("#/pipeline");
    early.state.probe = 401;
    let reachedLink = 0;
    let opening: { error(): void } | undefined;
    stamped.guardStream((given: { error(): void }) => { opening = given; return { close() {} }; }, early.page)({ open() {}, event() {}, error: () => { reachedLink += 1; } });
    opening?.error();
    await settle();
    assert(early.requests.join() === "/api/console/runtime,/api/console/runtime" && early.assigned.join() === "/signin" && reachedLink === 0, `a stamped page without a runtime answer asked ${early.requests.join()} and went to ${early.assigned.join()}`);
    assert(stamped.inHub() && stamped.chipPlace("Loopback") === "Hub" && stamped.signOutControl(early.page) !== null && stamped.noteRuntime(undefined) === true, "a stamped page is not read as Hub mode");
    shown.stamped = false;

    // In Hub mode the chip and the sign-out say so.
    const hub = await load();
    assert(hub.noteRuntime({ status: "ok", hub: true }) === true && hub.inHub(), "Hub mode is not read from the runtime");
    assert(hub.chipPlace("Loopback") === "Hub" && hub.chipLead("This console answers on 127.0.0.1 only.") === "Signed in through the CI Hub.", "the chip does not say Hub");
    assert(!/loopback|127\.0\.0\.1|agent-atlas/iu.test(`${hub.HUB_PRIVACY_NOTE} ${hub.HUB_OFFLINE_HELP} ${hub.HUB_RESTART_HELP}`), "Hub mode's words speak of loopback");
    assert((hub.restartHelp() as FakeElement).textContent === hub.HUB_RESTART_HELP, `Hub mode's restart help is "${(hub.restartHelp() as FakeElement).textContent}"`);
    // New app's next steps run in a shell the person opens: the way given keeps the sign-in key
    // out of its environment.
    assert(hub.HUB_NEXT_STEPS_LEAD.includes("`docker exec -it -e CI_AGENT_SYNC_KEY= <container> sh`") && hub.HUB_NEXT_STEPS_LEAD.includes("docs/hub.md"), `Hub mode leads into New app's next steps with "${hub.HUB_NEXT_STEPS_LEAD}"`);
    // Before any click or key press, every request is the page's own.
    assert(hub.asRequest(plain)[PROBE_HEADER] === "1" && !(PROBE_HEADER in plain), "a request with no click or key is not marked, or the caller's headers changed");
    const out = fakePage("#/specs");
    out.items.set(hub.PLACE_KEY, "#/old");
    const form = hub.signOutControl(out.page) as FakeElement;
    assert(form.tagName === "FORM" && form.attributes.method === "post" && form.attributes.action === "/signout" && (form.childNodes[0] as FakeElement).tagName === "BUTTON" && (form.childNodes[0] as FakeElement).attributes.type === "submit" && form.textContent === "Sign out", "the sign-out control is not a form posting to /signout");
    assert(hub.framedBy("/api/console/prototype?repo=demo&name=flow", out.page) === `/api/console/prototype?repo=demo&name=flow&parent=${encodeURIComponent(PUBLIC_ORIGIN)}`, "the frame address does not name the console's origin");
    // While signing out, a failing stream or request must not send the page elsewhere.
    form.listeners.submit();
    assert(hub.signedOut({ status: 401 }, out.page) && out.assigned.length === 0 && !out.items.has(hub.PLACE_KEY), "a 401 during sign-out moved the page, or kept an address");

    // A 401 leaves once, keeping the open address; other statuses do nothing.
    const first = await load();
    const ending = fakePage("#/specs?repo=demo");
    for (const status of [200, 403, 404, 429, 503]) assert(!first.signedOut({ status }, ending.page), `${status} was read as a signed-out session`);
    assert(first.signedOut({ status: 401 }, ending.page) && first.signedOut({ status: 401 }, ending.page), "a 401 was not read as a signed-out session");
    assert(JSON.stringify(ending.assigned) === '["/signin"]' && ending.items.get(first.PLACE_KEY) === "#/specs?repo=demo", `a 401 went to ${ending.assigned.join()} keeping ${ending.items.get(first.PLACE_KEY)}`);

    // Back from signing in, the kept address is restored once, and only a console route.
    const back = await load();
    const returned = fakePage("");
    returned.items.set(back.PLACE_KEY, "#/specs?repo=demo");
    back.restoreAfterSignIn(returned.page);
    assert(JSON.stringify(returned.replaced) === '["#/specs?repo=demo"]' && returned.items.size === 0, `the address restored is ${returned.replaced.join()}`);
    for (const [hash, kept] of [["#/pipeline", "#/specs"], ["", "https://attacker.test/"], ["", "#javascript:alert(1)"], ["", `#/${"x".repeat(3_000)}`], ["", "#/"]]) {
      const page = fakePage(hash);
      page.items.set(back.PLACE_KEY, kept);
      back.restoreAfterSignIn(page.page);
      assert(page.replaced.length === 0 && page.items.size === 0, `${JSON.stringify(kept)} was restored over ${JSON.stringify(hash)}`);
    }
    const blocked = fakePage("#/specs");
    blocked.state.blocked = true;
    back.restoreAfterSignIn(blocked.page);
    back.leaveForSignIn(blocked.page);
    assert(blocked.assigned.join() === "/signin", "blocked storage stopped the sign-in");
    // A page brought back from the back-forward cache may leave again.
    const cached = fakePage("#/pipeline");
    back.restoreAfterSignIn(cached.page);
    back.leaveForSignIn(cached.page);
    cached.shows.at(-1)?.({ persisted: false });
    back.leaveForSignIn(cached.page);
    assert(cached.assigned.length === 0, "a page left twice");
    cached.shows.at(-1)?.({ persisted: true });
    back.leaveForSignIn(cached.page);
    assert(cached.assigned.join() === "/signin", "a page back from the cache cannot leave again");

    // While an editor holds unsaved text, an ended session keeps the page, which says so and offers
    // the sign-in in another tab; nothing of the text is kept in storage.
    const editing = await load();
    editing.noteRuntime({ hub: true });
    let dirty = true;
    editing.holdsUnsaved(() => dirty);
    const writing = fakePage("#/specs?repo=demo");
    editing.restoreAfterSignIn(writing.page);
    const ended = () => elements(shown.body, (found) => found.className.split(" ").includes("session-ended"));
    assert(editing.signedOut({ status: 401 }, writing.page) && editing.signedOut({ status: 401 }, writing.page), "a 401 with unsaved text was not read as a signed-out session");
    assert(writing.assigned.length === 0 && writing.items.size === 0, `a page with unsaved text went to ${writing.assigned.join()}, keeping ${[...writing.items.keys()].join()}`);
    const [note] = ended();
    const [signIn] = elements(note, (found) => found.tagName === "A");
    assert(ended().length === 1 && note.attributes.role === "alert" && signIn.attributes.href === "/signin" && signIn.attributes.target === "_blank" && /copy your text/u.test(note.textContent), `the note is ${ended().length}: ${note?.textContent}`);
    writing.state.probe = new Error("offline");
    writing.fire("focus");
    await settle();
    assert(ended().length === 1, "an unreachable console took the note away");
    writing.state.probe = 200;
    writing.fire("focus");
    await settle();
    assert(ended().length === 0, "a working session left the note");
    // The live link keeps retrying while the page stays, and a stream that opens takes the note away.
    writing.state.probe = 401;
    const retried: Array<{ open(): void; error(): void }> = [];
    const kept = new editing.LiveLink({ connect: editing.guardStream((given: { open(): void; error(): void }) => { retried.push(given); return { close() {} }; }, writing.page), onState: () => {}, onEvent: () => {}, minDelayMs: 5, maxDelayMs: 5, random: () => 0 });
    kept.start();
    retried[0].error();
    await sleep(40);
    assert(retried.length === 2 && ended().length === 1 && writing.assigned.length === 0, `with unsaved text the link opened ${retried.length} streams and the page went to ${writing.assigned.join()}`);
    retried[1].open();
    assert(ended().length === 0, "an open stream left the note");
    kept.stop();
    // Signing out with unsaved text asks first; staying lets a later 401 act again.
    (editing.signOutControl(writing.page) as FakeElement).listeners.submit();
    let asked = false;
    writing.fire("beforeunload", { preventDefault: () => { asked = true; } });
    await settle();
    dirty = false;
    let clean = false;
    writing.fire("beforeunload", { preventDefault: () => { clean = true; } });
    assert(asked && !clean, `leaving asked ${asked ? "" : "not "}with unsaved text and ${clean ? "" : "not "}without`);
    assert(editing.signedOut({ status: 401 }, writing.page) && writing.assigned.join() === "/signin" && ended().length === 0, `after staying, a 401 went to ${writing.assigned.join()}`);
    // A console restarted by the Hub refuses this page's token and asks for a reload: while text
    // is unsaved, copy it first. Other refusals, and loopback, are said as they come.
    const reload = "Reload the console page and try again";
    dirty = true;
    assert(editing.refusalSaid(403, reload) === `Copy your unsaved text first: reloading drops it. ${reload}`, `a token refusal with unsaved text reads "${editing.refusalSaid(403, reload)}"`);
    assert(editing.refusalSaid(409, reload) === reload && editing.refusalSaid(403, "Requests from another origin are refused") === "Requests from another origin are refused", "another refusal was reworded");
    dirty = false;
    assert(editing.refusalSaid(403, reload) === reload, "a page with nothing unsaved is told to copy it");
    // Loopback asks nothing.
    const local = await load();
    local.holdsUnsaved(() => true);
    const typing = fakePage();
    local.restoreAfterSignIn(typing.page);
    let held = false;
    typing.fire("beforeunload", { preventDefault: () => { held = true; } });
    assert(!held, "loopback asks before leaving");
    assert(local.refusalSaid(403, "Reload the console page and try again") === "Reload the console page and try again", "loopback rewords a token refusal");

    // The live link: a failed stream is closed and the session probed; only an ended one leaves.
    const live = await load();
    live.noteRuntime({ hub: true });
    const probe = fakePage("#/overview");
    const streams: Array<{ error(): void; closed: boolean }> = [];
    const connect = live.guardStream((given: { error(): void }) => {
      const stream = { error: () => given.error(), closed: false };
      streams.push(stream);
      return { close: () => { stream.closed = true; } };
    }, probe.page);
    const states: string[] = [];
    const link = new live.LiveLink({ connect, onState: (state: string) => states.push(state), onEvent: () => {}, minDelayMs: 5, maxDelayMs: 5, random: () => 0 });
    link.start();
    for (const answer of [200, 503, new Error("offline")]) {
      probe.state.probe = answer;
      const count = streams.length;
      streams.at(-1)?.error();
      assert(streams.at(count - 1)?.closed === true, "the failed stream was left to retry by itself");
      await sleep(40);
      assert(streams.length === count + 1 && probe.assigned.length === 0, `after a probe answering ${answer} the link opened ${streams.length - count} streams`);
    }
    assert(probe.requests.every((path) => path === "/api/console/runtime"), `the probe asked ${probe.requests.join()}`);
    assert(live.PROBE_HEADER === PROBE_HEADER && probe.sent.every((headers) => headers[PROBE_HEADER] === "1"), `the probe does not say it is a probe: ${JSON.stringify(probe.sent)}`);
    probe.state.probe = 401;
    const count = streams.length;
    streams.at(-1)?.error();
    streams.at(-1)?.error();
    await sleep(40);
    assert(streams.length === count && probe.assigned.join() === "/signin" && probe.items.get(live.PLACE_KEY) === "#/overview", `an ended session opened ${streams.length - count} streams and went to ${probe.assigned.join()}`);
    link.stop();
    // A stream the link lets go of during the probe reports nothing afterwards.
    const late = await load();
    late.noteRuntime({ hub: true });
    let reported = 0;
    let given: { error(): void } | undefined;
    const wrapped = late.guardStream((handlers: { error(): void }) => { given = handlers; return { close() {} }; }, fakePage().page)({ open() {}, event() {}, error: () => { reported += 1; } });
    given?.error();
    wrapped.close();
    await settle();
    assert(reported === 0, "a closed stream reported an error");
    assert(await late.sessionEnded(Object.assign(fakePage().page, { fetch: async () => ({ status: 401 }) })) === true, "two 401 probes do not mean the session ended");
    // Signing in again in another tab ends the old session a moment before this browser holds the
    // new cookie: a first 401 is asked about again, after a pause, before anything leaves.
    const raced = await load();
    raced.noteRuntime({ hub: true });
    const between = fakePage("#/pipeline");
    Object.assign(between.state, { probe: 401, afterPause: 200 });
    let errors = 0;
    let stream: { error(): void } | undefined;
    raced.guardStream((handlers: { error(): void }) => { stream = handlers; return { close() {} }; }, between.page)({ open() {}, event() {}, error: () => { errors += 1; } });
    stream?.error();
    await settle();
    assert(between.assigned.length === 0 && errors === 1 && between.pauses.join() === String(raced.RECHECK_MS) && between.requests.length === 2, `one 401 between two cookies went to "${between.assigned.join()}" after ${between.requests.length} probes and ${errors} errors`);
    // Reload on a prototype asks the console first: the frame loads only when it answers 200. After
    // the session ended it would load the sign-in page, which refuses to be framed, and while the
    // app restarts or cannot be reached an error page, either of which stays in the frame.
    const notes = () => elements(shown.body, (found) => found.className.split(" ").includes("session-ended")).length;
    const offline = new Error("offline");
    // The probe's answer, what it answers after the pause a 401 gets, whether text is unsaved, then
    // whether the frame loads, whether the page leaves, and what it says.
    const reloads: Array<[number | Error, number | Error | undefined, boolean, boolean, boolean, string]> = [
      [200, undefined, false, true, false, ""],
      [503, undefined, false, false, false, "(HTTP 503)"],
      [offline, undefined, false, false, false, "did not answer. "],
      [401, undefined, false, false, true, ""],
      [401, 200, false, true, false, ""],
      [401, 502, false, false, false, "(HTTP 502)"],
      [401, offline, false, false, false, "did not answer. "],
      [401, undefined, true, false, false, ""],
      [503, undefined, true, false, false, "(HTTP 503)"],
    ];
    for (const [answer, after, unsaved, loads, leaves, says] of reloads) {
      shown.body.childNodes = [];
      const framing = await load();
      framing.noteRuntime({ hub: true });
      if (unsaved) framing.holdsUnsaved(() => true);
      const page = fakePage("#/spec?repo=demo&tab=coverage");
      Object.assign(page.state, { probe: answer, afterPause: after });
      let loaded = 0;
      framing.reloadFrame(() => { loaded += 1; }, page.page);
      await settle();
      const stays = unsaved && answer === 401;
      const said = page.said.join();
      assert(
        loaded === (loads ? 1 : 0) && page.assigned.join() === (leaves ? "/signin" : "") && notes() === (stays ? 1 : 0)
          && (says ? page.said.length === 1 && said.startsWith("The prototype was not reloaded: ") && said.includes(says) : page.said.length === 0),
        `reloading a frame after a probe answering ${answer}${after === undefined ? "" : ` then ${after}`}${unsaved ? " with unsaved text" : ""} loaded it ${loaded} times, went to "${page.assigned.join()}" with ${notes()} notes and said "${said}"`,
      );
    }
    shown.body.childNodes = [];
    await followerTabChecks(load, notes);
  } finally {
    if (saved) Object.defineProperty(globalThis, "document", saved);
    else delete (globalThis as { document?: unknown }).document;
  }
}

/**
 * Tabs of one console share one live stream (live-link.ts). A tab that stays for its unsaved text
 * keeps that stream, so the others never see it fail: it tells them, and each checks for itself.
 */
async function followerTabChecks(load: () => Promise<any>, notes: () => number): Promise<void> {
  const link = fakeBrowser(); // the Web Lock and the live link's channel
  const session = fakeBrowser(); // the channel on which tabs speak of the session
  const streams: Array<{ tab: string; error(): void }> = [];
  const links: Array<{ stop(): void }> = [];
  const openTab = async (name: string, hash: string, options: { unsaved?: boolean; hub?: boolean } = {}) => {
    const tab = await load();
    if (options.hub !== false) tab.noteRuntime({ hub: true });
    if (options.unsaved) tab.holdsUnsaved(() => true);
    const fake = fakePage(hash);
    Object.assign(fake.page, { tabs: session.channel() });
    tab.restoreAfterSignIn(fake.page);
    const live = new tab.LiveLink({
      connect: tab.guardStream((handlers: { error(): void }) => { streams.push({ tab: name, error: () => handlers.error() }); return { close() {} }; }, fake.page),
      channel: link.channel(), lock: link.lock, onState: () => {}, onEvent: () => {}, minDelayMs: 5, maxDelayMs: 5, random: () => 0,
    });
    live.start();
    links.push(live);
    return fake;
  };
  try {
    const holder = await openTab("holder", "#/specs?repo=demo", { unsaved: true });
    const clean = await openTab("clean", "#/overview");
    const typing = await openTab("typing", "#/prototypes", { unsaved: true });
    const loopback = await openTab("loopback", "#/overview", { hub: false });
    await sleep(20);
    assert(streams.length === 1 && streams[0].tab === "holder", `the tabs opened ${streams.map((stream) => stream.tab).join()}`);
    // The session ends: the tab with the stream stays and says so; each other tab asks for itself.
    for (const tab of [holder, clean, typing]) tab.state.probe = 401;
    streams[0].error();
    await sleep(60);
    assert(holder.assigned.length === 0 && streams.at(-1)?.tab === "holder", `the tab with the stream went to ${holder.assigned.join()}`);
    assert(clean.assigned.join() === "/signin" && [...clean.items.values()].join() === "#/overview", `a follower without unsaved text went to "${clean.assigned.join()}"`);
    assert(typing.assigned.length === 0 && typing.requests.join() === "/api/console/runtime,/api/console/runtime" && notes() === 2, `a follower with unsaved text went to "${typing.assigned.join()}" after asking ${typing.requests.join()}, with ${notes()} notes`);
    assert(loopback.requests.length === 0 && loopback.assigned.length === 0, `a loopback page asked ${loopback.requests.join()}`);
    // The word is only a hint: a tab whose session works stays, and nothing else is heard.
    const signedIn = await openTab("signed in", "#/skills");
    const other = session.channel();
    other.post("session-ended");
    await sleep(40);
    assert(signedIn.requests.join() === "/api/console/runtime" && signedIn.assigned.length === 0, `a tab with a working session went to "${signedIn.assigned.join()}"`);
    other.post("ready");
    await sleep(40);
    assert(signedIn.requests.length === 1, "another message was read as the session ending");
    // A tab told while its new cookie is on the way asks again before it leaves.
    const arriving = await openTab("arriving", "#/skills");
    Object.assign(arriving.state, { probe: 401, afterPause: 200 });
    other.post("session-ended");
    await sleep(40);
    assert(arriving.assigned.length === 0 && arriving.requests.length === 2, `a tab whose new cookie was on the way went to "${arriving.assigned.join()}" after ${arriving.requests.length} probes`);
  } finally {
    for (const live of links) live.stop();
  }

  // In a browser the tabs speak over a BroadcastChannel of the console's own name.
  const said: string[] = [];
  const listeners: Array<(event: { data: unknown }) => void> = [];
  class Channel {
    name: string;
    constructor(name: string) { this.name = name; }
    postMessage(message: unknown): void { said.push(`${this.name} ${String(message)}`); }
    addEventListener(_type: string, listener: (event: { data: unknown }) => void): void { listeners.push(listener); }
  }
  const saved = (["window", "BroadcastChannel"] as const).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const fake = fakePage("#/overview");
  fake.state.probe = 401;
  Object.defineProperty(globalThis, "window", { value: fake.page, configurable: true, writable: true });
  Object.defineProperty(globalThis, "BroadcastChannel", { value: Channel, configurable: true, writable: true });
  try {
    const staying = await load();
    staying.noteRuntime({ hub: true });
    staying.holdsUnsaved(() => true);
    let given: { error(): void } | undefined;
    staying.guardStream((handlers: { error(): void }) => { given = handlers; return { close() {} }; })({ open() {}, event() {}, error() {} });
    given?.error();
    // The browser's own page waits on a timer before it asks again.
    await sleep(staying.RECHECK_MS + 300);
    assert(said.join() === "ci-agent-sync.console.session session-ended", `the tab that stayed said "${said.join()}"`);
    const hearing = await load();
    hearing.noteRuntime({ hub: true });
    hearing.restoreAfterSignIn();
    assert(listeners.length === 1, `the console listens ${listeners.length} times`);
    listeners[0]({ data: "session-ended" });
    await sleep(hearing.RECHECK_MS + 300);
    assert(fake.assigned.join() === "/signin", `a tab told over the browser's channel went to "${fake.assigned.join()}"`);
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
}

/**
 * The redesigned console in Hub mode. The routes it added sit behind the sign-in, and what its
 * screens ask by themselves, with the console's own loaders against a Hub mode server on an
 * injected clock, never keeps the session of an unattended tab alive; what a person's click or key
 * asks does.
 */
async function redesignedConsoleChecks(dir: string): Promise<void> {
  const workspace = join(dir, "screens");
  mkdirSync(join(workspace, "demo", ".git"), { recursive: true });
  const saved = { CI_ROOT: process.env.CI_ROOT, CI_AGENT_SYNC_STATE: process.env.CI_AGENT_SYNC_STATE };
  process.env.CI_ROOT = workspace;
  process.env.CI_AGENT_SYNC_STATE = join(dir, "screens-state");
  const server = await rig(dir);
  const { port, key, token } = server;
  const get = (path: string, headers: Record<string, string> = {}) => call(port, "GET", path, { host: TUNNEL, ...headers });
  const navigation = { accept: "text/html,application/xhtml+xml", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  try {
    const added = ["/api/console/status?repo=demo", "/api/console/setup?repo=demo", "/api/console/setup?repo=demo&fresh=1", "/api/console/replay?repo=demo&spec=demo&property=safe&seed=1", "/api/console/repos"];
    const cookie = await session(port, { key });
    for (const path of added) {
      const refused = await get(path);
      assert(refused.status === 401 && refused.text === '{"error":"Sign in required","signIn":"/signin"}', `${path} without a session answered ${refused.status}: ${refused.text.slice(0, 200)}`);
      // The address behind extra slashes is refused to another site, and reaches no route from this one.
      for (const target of [`//x/${path}`, `/./${path}`, `/%2e/${path}`, `/\\x/${path}`]) {
        for (const site of ["cross-site", "same-site"]) {
          const answer = await get(target, { ...navigation, "sec-fetch-site": site });
          assert(answer.status === 403 && !answer.text.includes("/api/"), `a ${site} navigation to ${target} answered ${answer.status}: ${answer.text.slice(0, 200)}`);
        }
        const signedIn = await get(target, { cookie, "sec-fetch-site": "same-origin" });
        assert(signedIn.status === 404 && signedIn.text === "Not found\n", `${target} with a session answered ${signedIn.status}: ${signedIn.text.slice(0, 200)}`);
      }
      assert((await get(path, { cookie, "sec-fetch-site": "cross-site" })).status === 403, `${path} answered another site`);
    }
    for (const path of added.slice(0, 3)) {
      const answer = await get(path, { cookie, "sec-fetch-site": "same-origin" });
      assert(answer.status === 200 && JSON.parse(answer.text).status === "ok", `${path} with a session answered ${answer.status}: ${answer.text.slice(0, 200)}`);
    }
    const dots = JSON.parse((await get("/api/console/repos", { cookie })).text).repos as Array<{ id: string; dot?: string }>;
    assert(dots.some((repo) => repo.id === "demo" && typeof repo.dot === "string"), `the repositories carry no dots: ${JSON.stringify(dots)}`);
    // Replay runs Quint, so it takes the page token, as in loopback.
    const untokened = await get(added[3], { cookie, "sec-fetch-site": "same-origin" });
    const tokened = await get(added[3], { cookie, "sec-fetch-site": "same-origin", [TOKEN_HEADER]: token });
    assert(untokened.status === 403 && JSON.parse(untokened.text).message === "Reload the console page and try again" && ![401, 403].includes(tokened.status), `replay answered ${untokened.status} without the token and ${tokened.status} with it`);

    await unattendedConsoleChecks(dir, server);
    await staleTokenChecks(dir, server);
  } finally {
    await server.close();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** The console's own loaders (api.ts, status.ts) bundled with hub.ts; each load is a page with fresh state. */
async function loadersBundle(dir: string): Promise<() => Promise<any>> {
  const entry = ['export * from "./web/console/src/hub.ts";', 'export { api, get } from "./web/console/src/api.ts";', 'export { fetchReplay, forgetSetup, forgetStatus, loadSetup, loadStatus } from "./web/console/src/status.ts";'].join("\n");
  const built = buildSync({ stdin: { contents: entry, resolveDir: ROOT, sourcefile: "console-loaders-entry.ts", loader: "ts" }, bundle: true, format: "esm", platform: "browser", target: "es2022", write: false, logLevel: "silent" });
  // A name of its own: a page imported from another bundle would come back with its state.
  const file = join(dir, `console-loaders-${randomBytes(4).toString("hex")}.mjs`);
  writeFileSync(file, built.outputFiles[0].text);
  let pages = 0;
  return () => import(`${pathToFileURL(file).href}?page=${++pages}`);
}

/** Sets browser globals for `run` alone. */
async function withGlobals<T>(globals: Record<string, unknown>, run: () => Promise<T>): Promise<T> {
  const saved = Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  try {
    return await run();
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
}

/**
 * Behind the Hub an answer the console did not write can come back: the Hub's "starting" page
 * while the app restarts or updates, or a proxy's error page. The console's loaders say so in a
 * sentence; the server's own words and a check's 503 outcome still show, and loopback shows the
 * start of whatever it got.
 */
async function strayAnswerChecks(dir: string): Promise<void> {
  const load = await loadersBundle(dir);
  const starting = "<!doctype html>\n<html><head><title>CI Hub</title></head><body><h1>CI Agent Sync is starting</h1></body></html>";
  let reply = { status: 503, text: starting };
  const fetch = async () => ({ status: reply.status, ok: reply.status >= 200 && reply.status < 300, statusText: `status ${reply.status}`, text: async () => reply.text });
  for (const hub of [true, false]) {
    const shown = { ...fakeDocument(), querySelector: (selector: string) => (hub && selector === STAMP ? {} : null) };
    await withGlobals({ document: shown, fetch }, async () => {
      const ui = await load();
      const said = async (answer: { status: number; text: string }): Promise<string> => {
        reply = answer;
        const failures: string[] = [];
        for (const read of [() => ui.get("/api/console/repos"), () => ui.api.render(), () => ui.api.check("doctor"), () => ui.fetchReplay("demo", "demo", "safe", "1")]) {
          failures.push(await read().then(() => "no error", (error: Error) => error.message));
        }
        assert(new Set(failures).size === 1, `the loaders disagree over ${answer.status}: ${failures.join(" | ")}`);
        return failures[0];
      };
      const sentence = (status: number) => `The console did not answer (HTTP ${status}). The CI Hub may be restarting it; try again.`;
      for (const answer of [{ status: 503, text: starting }, { status: 502, text: "Bad gateway" }, { status: 504, text: "" }, { status: 200, text: starting }]) {
        const message = await said(answer);
        assert(message === (hub ? sentence(answer.status) : answer.text.slice(0, 200) || `status ${answer.status}`), `${hub ? "Hub mode" : "loopback"} says "${message}" for a ${answer.status} that is not JSON`);
      }
      // The console's own words still show, whether plain text or JSON.
      assert(await said({ status: 500, text: "CI Agent Sync error: the store is missing" }) === "CI Agent Sync error: the store is missing", "a plain-text server error is not shown");
      assert(await said({ status: 503, text: '{"status":"error","message":"Quint is not installed"}' }) === "Quint is not installed", "the server's JSON message is not shown");
      reply = { status: 503, text: '{"kind":"doctor","status":"error","message":"1 problem"}' };
      assert((await ui.api.check("doctor")).message === "1 problem", "a check that found a problem lost its outcome");
    });
  }
}

/**
 * The console's own loaders (api.ts, status.ts), bundled, against `server`: every screen's reads,
 * asked as a live event, a reconnect or the tab coming back asks them, leave an unattended session
 * to end after its hour, and then the page goes to sign in. After a click or a key press they
 * renew it.
 */
async function unattendedConsoleChecks(dir: string, server: Rig): Promise<void> {
  const load = await loadersBundle(dir);

  const page = fakePage("#/home");
  const shown = { ...fakeDocument(), querySelector: (selector: string) => (selector === STAMP ? {} : selector === 'meta[name="agent-atlas-token"]' ? { content: server.token } : null) };
  let cookie = "";
  const asked: Array<{ path: string; marked: boolean }> = [];
  const fetchFromConsole = async (path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    asked.push({ path, marked: init.headers?.[PROBE_HEADER] === "1" });
    const answer = await call(server.port, init.method ?? "GET", path, { host: TUNNEL, cookie, "sec-fetch-site": "same-origin", ...init.headers }, init.body);
    return { status: answer.status, ok: answer.status >= 200 && answer.status < 300, statusText: String(answer.status), text: async () => answer.text };
  };
  // The page's clock and the server's move together.
  const realNow = Date.now;
  let later = 0;
  const pass = (ms: number) => { later += ms; server.advance(ms); };
  // Node's BroadcastChannel would keep the test process alive; this console has no other tab.
  class QuietChannel { postMessage(): void {} addEventListener(): void {} }
  const globals = { document: shown, window: page.page, fetch: fetchFromConsole, BroadcastChannel: QuietChannel };
  const saved = Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  Date.now = () => realNow() + later;
  try {
    const ui = await load();
    // As main.ts starts the shell: before anything else.
    ui.restoreAfterSignIn();
    // A read's answer: its status, or the error's.
    const status = (work: Promise<unknown>): Promise<number> => work.then(() => 200, (error: { status?: number }) => error.status ?? 0);
    const repo = "demo";
    const spec = "spec/demo/index.md";
    const reads: Array<[string, () => Promise<unknown>]> = [
      ["the shell", () => Promise.all([ui.api.catalog(), ui.api.repos(), ui.api.runtime()])],
      ["Home", () => { ui.forgetStatus(); return ui.loadStatus(repo); }],
      ["Setup", () => { ui.forgetSetup(); return ui.loadSetup(repo); }],
      ["Setup's tool check", () => ui.loadSetup(repo, true)],
      ["Setup's skills", () => Promise.all([ui.api.skillsPlan(), ui.api.linkPlan(repo, [], false)])],
      ["Setup's worktrees", () => ui.api.worktrees(repo)],
      ["Setup's operations", () => ui.api.check("unknown")],
      ["a spec", () => ui.api.specs(repo)],
      ["its source", () => ui.api.specSource(repo, spec)],
      ["its review", () => ui.get(`/api/console/review-diff?repo=${repo}`)],
      ["its prototypes", () => ui.get(`/api/console/prototypes?repo=${repo}`)],
      ["a replay", () => ui.fetchReplay(repo, "demo", "safe", "1")],
      ["New app", () => ui.api.scaffoldPlan("local-first-app", "notes")],
    ];
    const everything = async (): Promise<number[]> => {
      const answers: number[] = [];
      for (const [, read] of reads) answers.push(await status(read()));
      return answers;
    };

    // Unattended: a session no one clicks or types in, while every screen's reads run again and again.
    cookie = await session(server.port, { key: server.key });
    for (let step = 1; step < 4; step += 1) {
      pass(SESSION_IDLE_MS / 4);
      asked.length = 0;
      const answers = await everything();
      assert(!answers.includes(401) && asked.length >= reads.length, `after ${step * 15} minutes the reads answered ${answers.join()}`);
      assert(asked.every((request) => request.marked), `a read with no click or key counted as activity: ${asked.filter((request) => !request.marked).map((request) => request.path).join()}`);
    }
    pass(SESSION_IDLE_MS / 4);
    assert(page.assigned.length === 0, `the page left early, for ${page.assigned.join()}`);
    const expired = await everything();
    assert(expired.every((answer) => answer === 401) && page.assigned.join() === "/signin" && page.items.get(ui.PLACE_KEY) === "#/home", `after an hour unattended the reads answered ${expired.join()} and the page went to "${page.assigned.join()}"`);

    // Attended: what a click or a key press asks renews the session; a script's own event does not.
    // The page that left for sign-in loads again after it.
    page.fire("pageshow", { persisted: true });
    cookie = await session(server.port, { key: server.key });
    for (const [type, event] of [["pointerdown", { isTrusted: true }], ["keydown", { isTrusted: true }], ["click", { isTrusted: true }]] as Array<[string, { isTrusted: boolean }]>) {
      pass(SESSION_IDLE_MS - 60_000);
      page.fire(type, event);
      asked.length = 0;
      assert(await status(ui.api.runtime()) === 200 && !asked[0].marked, `a read right after a ${type} was marked, or refused`);
    }
    pass(ui.ACTIVITY_MS);
    asked.length = 0;
    page.fire("keydown", { isTrusted: false });
    assert(await status(ui.api.runtime()) === 200 && asked[0].marked, "a script's own event counted as the person's");
    pass(SESSION_IDLE_MS - ui.ACTIVITY_MS - 1_000);
    assert(await status(ui.api.runtime()) === 200, "the session ended before an hour after the last click");
    pass(2_000);
    assert(await status(ui.api.runtime()) === 401, "reads without a click kept the session an hour after the last one");
  } finally {
    Date.now = realNow;
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
}

/**
 * A restarted console refuses the token of a page loaded before it, with "Reload the console page
 * and try again". Saving or replaying from such a page while an editor holds unsaved text also
 * says to copy the text first.
 */
async function staleTokenChecks(dir: string, server: Rig): Promise<void> {
  const load = await loadersBundle(dir);
  const cookie = await session(server.port, { key: server.key });
  const fetch = async (path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const answer = await call(server.port, init.method ?? "GET", path, { host: TUNNEL, cookie, "sec-fetch-site": "same-origin", ...init.headers }, init.body);
    return { status: answer.status, ok: answer.status >= 200 && answer.status < 300, statusText: String(answer.status), text: async () => answer.text };
  };
  const shown = { ...fakeDocument(), querySelector: (selector: string) => (selector === STAMP ? {} : selector === 'meta[name="agent-atlas-token"]' ? { content: "a-token-from-before-the-restart" } : null) };
  await withGlobals({ document: shown, fetch }, async () => {
    const ui = await load();
    const refusalOf = (work: Promise<unknown>): Promise<string> => work.then(() => "no refusal", (error: Error) => error.message);
    const save = () => refusalOf(ui.api.specSave("demo", "spec/demo/index.md", "# Demo\n", "0"));
    const reload = "Reload the console page and try again";
    const before = await save();
    assert(before === reload, `saving with a stale token answered "${before}"`);
    ui.holdsUnsaved(() => true);
    const advised = `Copy your unsaved text first: reloading drops it. ${reload}`;
    const after = [await save(), await refusalOf(ui.fetchReplay("demo", "demo", "safe", "1"))];
    assert(after.every((message) => message === advised), `with unsaved text, saving and replaying answered "${after.join('" and "')}"`);
  });
}

/**
 * Every request of the console says whether the person asked for it and acts on an ended session,
 * its live stream is guarded, no path brings a browser dialog back, and the Hub hooks are wired
 * into the shell.
 */
function consoleSourceChecks(): void {
  const root = join(ROOT, "web", "console", "src");
  const files = readdirSync(root, { recursive: true }).map(String).filter((file) => file.endsWith(".ts"));
  const read = (file: string): string => readFileSync(join(root, file), "utf8");
  let fetches = 0;
  for (const file of files) {
    const lines = read(file).split("\n");
    for (const [at, line] of lines.entries()) {
      assert(!/\b(?:confirm|alert|prompt)\s*\(/u.test(line), `${file}:${at + 1} opens a browser dialog, which the desktop app does not show`);
      // hub.ts asks only its probe, which marks itself.
      if (file === "hub.ts" || /^\s*(?:\/\/|\*)/u.test(line) || !/(?<![.\w])fetch\(/u.test(line)) continue;
      fetches += 1;
      const statement = lines.slice(at, at + 8).join("\n");
      assert(statement.includes("asRequest("), `${file}:${at + 1} asks without saying whether the person asked (asRequest)`);
      assert(/signedOut\(response\)|return readJson</u.test(statement), `${file}:${at + 1} goes on after the session ended`);
    }
    assert(file === "live.ts" || !/new EventSource\b/u.test(read(file)), `${file} opens a stream of its own`);
  }
  assert(fetches >= 5, `only ${fetches} requests were found`);
  assert(!/\b(?:confirm|alert|prompt)\s*\(/u.test(readFileSync(join(ROOT, "web", "console", "console.js"), "utf8")), "the console's bundle opens a browser dialog");
  const wired: Array<[string, RegExp]> = [
    ["live.ts", /connect: guardStream\(openStream\)/u],
    ["live.ts", /\$\{chipLead\("This console answers on 127\.0\.0\.1 only\."\)\}/u],
    ["main.ts", /\nif \(app\) \{\n(?:\s*\/\/[^\n]*\n)*\s*restoreAfterSignIn\(\);/u],
    ["main.ts", /liveChip\(chipPlace\(/u],
    ["main.ts", /signOutControl\(\),/u],
    ["main.ts", /inHub\(\) \? h\("p", null, HUB_OFFLINE_HELP\)/u],
    ["store.ts", /noteRuntime\(runtime\)/u],
    ["views/setup.ts", /inHub\(\) \? HUB_PRIVACY_NOTE :/u],
    ["views/blueprints.ts", /inHub\(\) \? HUB_NEXT_STEPS_LEAD :/u],
    ["views/blueprints.ts", /result\.status === "warn" \? "warn" : "ok"/u],
    ["views/spec-rules.ts", /inHub\(\) \? "update CI Agent Sync in the CI Hub"/u],
    ["views/prototypes.ts", /return framedBy\(`\/api\/console\/prototype\?/u],
    ["views/prototypes.ts", /onclick: \(\) => reloadFrame\(\(\) => \{ frame\.src = frameUrl\(repo, name\); \}\) \}, "Reload"/u],
    ["views/prototypes.ts", /holdsUnsaved\(\(\) => edits\.size > 0 \|\| Boolean\(pending\?\.draft\.trim\(\)\)/u],
    ["views/source-editor.ts", /holdsUnsaved\(\(\) => \[\.\.\.drafts\.values\(\)\]/u],
    ["views/rule-editor.ts", /holdsUnsaved\(\(\) => \[\.\.\.drafts\.values\(\)\]\.some\(dirty\)\)/u],
    ["views/home.ts", /missing \? restartHelp\(\) : null/u],
    ["views/setup.ts", /missing \? restartHelp\(\) : null/u],
    ["views/spec-screen.ts", /status === 404 \? restartHelp\(\) : null/u],
    ["views/simulator.ts", /message: strayAnswer\(response, text\)/u],
    ["views/simulator.ts", /body\.message = refusalSaid\(response\.status, body\.message\);/u],
  ];
  for (const [file, hook] of wired) assert(hook.test(read(file)), `${file} lacks the Hub hook ${hook}`);
}

export async function hubModeChecks(): Promise<string[]> {
  hostChecks();
  proxyChecks();
  keyChecks();
  childEnvChecks();
  await startChecks();
  limiterChecks();
  sessionChecks();
  return withTemp("hub-mode", async (dir) => {
    await serverChecks(dir);
    await rateLimitChecks(dir);
    await parallelSignInChecks(dir);
    await perPortChecks(dir);
    await gatewayChecks(dir);
    await baseUrlChecks(dir);
    await clientChecks(dir);
    await strayAnswerChecks(dir);
    consoleSourceChecks();
    await redesignedConsoleChecks(dir);
    const skipped = [...await newProjectChecks(dir), ...await containerChecks(dir), ...publishChecks(dir)];
    return [...skipped, ...await cliChecks(dir)];
  });
}
