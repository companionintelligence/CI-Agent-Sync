// The shell: serves the phone app (public/) and a small device API around the pairing rules in
// src/pairing.ts. src/main.ts binds it to 127.0.0.1 only; a phone reaches it through
// `adb reverse` or an HTTPS reverse proxy the owner runs (PUBLIC_ORIGIN). The owner pairs and
// revokes phones from the terminal (`owner`), never over HTTP. Device keys are random, shown
// once to the phone, and kept here only as sha256 hashes.

import { createHash, randomBytes, randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { claim, decodeClaim, deviceForKey, initial, ownerCommand, parsePairing, revoke, type Limits, type Pairing, type Refusal } from "./pairing.ts";

export type Options = {
  readonly dataDir: string;
  readonly publicDir: string;
  readonly limits: Limits;
  /** The https origin of a reverse proxy in front, such as https://laptop.example.ts.net. */
  readonly publicOrigin?: string;
  readonly now?: () => number;
  readonly below?: (n: number) => number;
};

export type Companion = { readonly server: Server; readonly owner: (line: string) => string[] };

export const MAX_BODY = 4 * 1024;
const FILES: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/sw.js": ["sw.js", "text/javascript; charset=utf-8"],
  "/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json; charset=utf-8"],
  "/icon.svg": ["icon.svg", "image/svg+xml"],
};
const HEADERS = {
  "Cache-Control": "no-cache",
  "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const REFUSALS: Record<Refusal, [number, string]> = {
  "no-code": [410, "No pairing code is live. Ask the owner to type pair on the computer."],
  "wrong-code": [403, "That code is not right."],
  withdrawn: [403, "That code is not right, and it has been withdrawn after too many tries. Ask for a new one."],
  full: [409, "No room for another device."],
};

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

function load(file: string): Pairing {
  if (!existsSync(file)) return initial;
  const state = parsePairing(JSON.parse(readFileSync(file, "utf8")));
  if (!state) throw new Error(`${file} is not a valid devices file; fix it or move it aside`);
  return state;
}

function save(file: string, state: Pairing): void {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ devices: state.devices, nextId: state.nextId }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
}

function send(response: ServerResponse, status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}): void {
  response.writeHead(status, { ...HEADERS, ...extra, "Content-Type": type });
  response.end(body);
}

function json(response: ServerResponse, status: number, value: unknown, extra: Record<string, string> = {}): void {
  send(response, status, "application/json; charset=utf-8", JSON.stringify(value), { ...extra, "Cache-Control": "no-store" });
}

function readBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) rejectBody(Object.assign(new Error("body too large"), { status: 413 }));
      else chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"));
      } catch {
        rejectBody(Object.assign(new Error("the body is not valid JSON"), { status: 400 }));
      }
    });
  });
}

export function createCompanion(options: Options): Companion {
  const file = join(options.dataDir, "devices.json");
  const now = options.now ?? (() => Date.now());
  const below = options.below ?? ((n: number) => randomInt(n));
  mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  let state = load(file);

  /** Apply a change: saved first, so memory never runs ahead of the file. */
  const commit = (next: Pairing): void => {
    if (next.devices !== state.devices || next.nextId !== state.nextId) save(file, next);
    state = next;
  };

  const allowed = (request: IncomingMessage): string | undefined => {
    const port = (server.address() as AddressInfo).port;
    const host = (request.headers.host ?? "").toLowerCase();
    const loopback = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
    const proxy = options.publicOrigin ? new URL(options.publicOrigin) : undefined;
    if (!loopback.includes(host) && host !== proxy?.host) return "unknown host";
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== `http://${host}` && origin !== proxy?.origin) return "cross-origin request";
    const site = request.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") return "cross-site request";
    return undefined;
  };

  const device = (request: IncomingMessage) => {
    const key = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(request.headers.authorization ?? "")?.[1];
    return key ? deviceForKey(state, sha256(key)) : undefined;
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const refused = allowed(request);
    if (refused) return json(response, 403, { error: refused });
    const path = new URL(request.url ?? "/", "http://companion.invalid").pathname;
    if (request.method === "GET" && FILES[path]) {
      const [name, type] = FILES[path];
      return send(response, 200, type, readFileSync(join(options.publicDir, name)));
    }
    if (request.method === "POST" && path === "/api/pair") {
      if (!/^application\/json(;|$)/u.test(request.headers["content-type"] ?? "")) return json(response, 415, { error: "send JSON" });
      const decoded = decodeClaim(await readBody(request));
      if (typeof decoded === "string") return json(response, 400, { error: decoded });
      const key = randomBytes(32).toString("base64url");
      const result = claim(state, { ...decoded, keyHash: sha256(key), now: now(), at: new Date(now()).toISOString() }, options.limits);
      commit(result.state);
      if (!result.device) {
        const [status, message] = REFUSALS[result.refusal ?? "no-code"];
        return json(response, status, { error: message });
      }
      console.log(`Paired #${result.device.id} ${result.device.label}.`);
      return json(response, 201, { device: { id: result.device.id, label: result.device.label }, key });
    }
    if ((path === "/api/hello" && request.method === "GET") || (path === "/api/unpair" && request.method === "POST")) {
      const paired = device(request);
      if (!paired) return json(response, 401, { error: "this phone is not paired" }, { "WWW-Authenticate": "Bearer" });
      if (path === "/api/hello") return json(response, 200, { device: { id: paired.id, label: paired.label }, time: new Date(now()).toISOString() });
      commit(revoke(state, paired.id) ?? state);
      console.log(`Unpaired #${paired.id} ${paired.label} (from the phone).`);
      return json(response, 200, { unpaired: paired.id });
    }
    return json(response, 404, { error: "not found" });
  };

  const server = createServer((request, response) => {
    handle(request, response).catch((error: { status?: number; message?: string }) => json(response, error.status ?? 500, { error: error.status ? error.message : "internal error" }));
  });

  const owner = (line: string): string[] => {
    const result = ownerCommand(state, line, { now: now(), below }, options.limits);
    try {
      commit(result.state);
    } catch {
      return ["The change could not be saved to data/devices.json; nothing changed."];
    }
    return result.lines;
  };

  return { server, owner };
}
