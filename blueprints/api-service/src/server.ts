// The shell: a JSON API over the account store in src/store.ts. It answers only to the host
// names it knows, refuses browser requests from other origins, takes JSON bodies up to 16 KB,
// and writes one audit line per request with no client address, user agent, account, query or
// body in it. Keys are random, shown once, and kept only as sha256 hashes. src/main.ts decides
// where it listens: loopback unless the owner sets HOST.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { accountForKey, addItem, decodeNewItem, eraseAccount, exportFor, initial, openAccount, parseStore, type Limits, type Store } from "./store.ts";

export type Options = {
  readonly dataDir: string;
  readonly limits: Limits;
  /** More Host values to answer to (name:port), for a reverse proxy in front. Loopback names always pass. */
  readonly allowedHosts?: ReadonlyArray<string>;
  readonly now?: () => Date;
};

/** One audit line: what was asked and how it went, never who asked or what they sent. */
export type AuditLine = { time: string; request: string; method: string; route: string; status: number; ms: number; bytes: number };

export const MAX_BODY = 16 * 1024;
const HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

type Reply = { readonly status: number; readonly body: unknown; readonly store?: Store; readonly headers?: Record<string, string> };
type Context = { readonly store: Store; readonly owner: number; readonly body: unknown; readonly at: string };
type Route = { readonly method: string; readonly path: string; readonly auth: boolean; readonly handle: (context: Context, options: Options) => Reply };

const problem = (status: number, message: string, headers?: Record<string, string>): Reply => ({ status, body: { error: message }, headers });
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const ROUTES: ReadonlyArray<Route> = [
  { method: "GET", path: "/healthz", auth: false, handle: () => ({ status: 200, body: { status: "ok" } }) },
  {
    method: "POST",
    path: "/v1/accounts",
    auth: false,
    handle: ({ store, body, at }, { limits }) => {
      const fields = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : null;
      if (!fields) return problem(400, "expected a JSON object");
      if (fields.length) return problem(400, `unknown field: ${fields[0]}`);
      const key = randomBytes(32).toString("base64url");
      const opened = openAccount(store, sha256(key), at, limits);
      if (!opened) return problem(409, "no room for another account");
      return { status: 201, store: opened.store, body: { account: { id: opened.account.id, createdAt: opened.account.createdAt }, key, note: "Keep this key: it is shown once and stored only as a hash." } };
    },
  },
  { method: "GET", path: "/v1/items", auth: true, handle: ({ store, owner }) => ({ status: 200, body: { items: exportFor(store, owner)?.items ?? [] } }) },
  {
    method: "POST",
    path: "/v1/items",
    auth: true,
    handle: ({ store, owner, body, at }, { limits }) => {
      const decoded = decodeNewItem(body);
      if (typeof decoded === "string") return problem(400, decoded);
      const added = addItem(store, owner, decoded.text, at, limits);
      if (!added) return problem(409, "this account holds as many items as it may");
      return { status: 201, store: added.store, body: { item: added.item } };
    },
  },
  { method: "GET", path: "/v1/export", auth: true, handle: ({ store, owner }) => ({ status: 200, body: exportFor(store, owner) }) },
  {
    method: "DELETE",
    path: "/v1/account",
    auth: true,
    handle: ({ store, owner }) => {
      const erased = eraseAccount(store, owner);
      if (!erased) return problem(404, "no such account");
      return { status: 200, store: erased.store, body: { erased: { account: owner, items: erased.erasedItems } } };
    },
  },
];

function load(file: string): Store {
  if (!existsSync(file)) return initial;
  const store = parseStore(JSON.parse(readFileSync(file, "utf8")));
  // Refuse to start rather than overwrite data it cannot read.
  if (!store) throw new Error(`${file} is not a valid store; fix it or move it aside`);
  return store;
}

function save(file: string, store: Store): void {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
}

/** Why a request is refused before routing: an unknown Host (DNS rebinding) or a cross-site browser request. */
function refusal(request: IncomingMessage, hosts: ReadonlySet<string>): string | undefined {
  const host = (request.headers.host ?? "").toLowerCase();
  if (!hosts.has(host)) return "unknown host";
  const origin = request.headers.origin;
  if (origin !== undefined && origin !== `http://${host}` && origin !== `https://${host}`) return "cross-origin request";
  const site = request.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") return "cross-site request";
  return undefined;
}

function readBody(request: IncomingMessage): Promise<{ value?: unknown; reply?: Reply }> {
  return new Promise((resolveBody) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (result: { value?: unknown; reply?: Reply }) => {
      if (!done) {
        done = true;
        resolveBody(result);
      }
    };
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) finish({ reply: problem(413, `bodies are limited to ${MAX_BODY} bytes`) });
      else chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        finish({ value: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") });
      } catch {
        finish({ reply: problem(400, "the body is not valid JSON") });
      }
    });
    request.on("error", () => finish({ reply: problem(400, "the body could not be read") }));
  });
}

export function createServer(options: Options): Server {
  const file = join(options.dataDir, "store.json");
  const auditFile = join(options.dataDir, "audit.jsonl");
  const now = options.now ?? (() => new Date());
  mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  let store = load(file);

  const server = createHttpServer((request, response) => {
    const started = performance.now();
    const id = randomUUID();
    let route = "unmatched";
    const send = (reply: Reply) => {
      const text = JSON.stringify(reply.body);
      response.writeHead(reply.status, { ...HEADERS, ...reply.headers, "Content-Type": "application/json; charset=utf-8", "X-Request-Id": id });
      response.end(text);
      const line: AuditLine = { time: now().toISOString(), request: id, method: request.method ?? "", route, status: reply.status, ms: Math.round(performance.now() - started), bytes: Buffer.byteLength(text) };
      try {
        appendFileSync(auditFile, `${JSON.stringify(line)}\n`, { mode: 0o600 });
      } catch {
        console.error("audit line not written");
      }
    };
    const handle = async (): Promise<Reply> => {
      const port = (server.address() as AddressInfo).port;
      const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, ...(options.allowedHosts ?? []).map((host) => host.toLowerCase())]);
      const refused = refusal(request, hosts);
      if (refused) return problem(403, refused);
      const path = new URL(request.url ?? "/", "http://service.invalid").pathname;
      const candidates = ROUTES.filter((item) => item.path === path);
      if (!candidates.length) return problem(404, "not found");
      route = path;
      const match = candidates.find((item) => item.method === request.method);
      if (!match) return problem(405, "method not allowed", { Allow: candidates.map((item) => item.method).join(", ") });
      let owner = 0;
      if (match.auth) {
        const key = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(request.headers.authorization ?? "")?.[1];
        const account = key ? accountForKey(store, sha256(key)) : undefined;
        if (!account) return problem(401, "a valid key is required", { "WWW-Authenticate": "Bearer" });
        owner = account.id;
      }
      let body: unknown = null;
      if (match.method === "POST") {
        if (!/^application\/json(;|$)/u.test(request.headers["content-type"] ?? "")) return problem(415, "send JSON (Content-Type: application/json)");
        const read = await readBody(request);
        if (read.reply) return read.reply;
        body = read.value;
      }
      const reply = match.handle({ store, owner, body, at: now().toISOString() }, options);
      if (reply.store) {
        try {
          save(file, reply.store);
        } catch {
          return problem(500, "the change could not be saved");
        }
        store = reply.store;
      }
      return reply;
    };
    handle().then(send, () => send(problem(500, "internal error")));
  });
  return server;
}
