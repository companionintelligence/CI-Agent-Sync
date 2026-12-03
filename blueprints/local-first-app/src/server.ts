// The shell: a loopback-only HTTP server around the notes core. Notes live in data/notes.json
// on this machine. Nothing is sent anywhere, there is no analytics, and the page loads no
// third-party code. Every write goes through `step`, so the spec's guards apply here too.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { initial, parseState, step, type Event, type State } from "./notes.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA = join(ROOT, "data", "notes.json");
const PUBLIC = join(ROOT, "public");
const PORT = Number(process.env.PORT ?? 5179);
const LIMIT = Number(process.env.NOTES_LIMIT ?? 500);
const MAX_BODY = 16 * 1024;
const FILES: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
};
const HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function load(): State {
  if (!existsSync(DATA)) return initial;
  return parseState(JSON.parse(readFileSync(DATA, "utf8"))) ?? initial;
}

function save(state: State): void {
  mkdirSync(dirname(DATA), { recursive: true });
  const temp = `${DATA}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(temp, DATA);
}

function send(response: ServerResponse, status: number, type: string, body: string | Buffer): void {
  response.writeHead(status, { ...HEADERS, "Content-Type": type });
  response.end(body);
}

function json(response: ServerResponse, status: number, value: unknown): void {
  send(response, status, "application/json; charset=utf-8", JSON.stringify(value));
}

/** Only this machine, under its own name: refuses DNS rebinding and other origins. */
function refused(request: IncomingMessage): string | undefined {
  const host = request.headers.host ?? "";
  if (!new RegExp(`^(127\\.0\\.0\\.1|localhost|\\[::1\\]):${PORT}$`).test(host)) return "unknown host";
  const origin = request.headers.origin;
  if (origin !== undefined && origin !== `http://${host}`) return "cross-origin request";
  const site = request.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") return "cross-site request";
  if (request.method === "POST" && !/^application\/json\b/u.test(request.headers["content-type"] ?? "")) return "JSON body required";
  return undefined;
}

function body(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0;
    let text = "";
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        rejectBody(new Error("body too large"));
        request.destroy();
      } else text += String(chunk);
    });
    request.on("end", () => {
      try {
        resolveBody(JSON.parse(text || "{}"));
      } catch {
        rejectBody(new Error("invalid JSON"));
      }
    });
  });
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const problem = refused(request);
  if (problem) return json(response, 403, { error: problem });
  const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
  if (request.method === "GET" && FILES[url.pathname]) {
    const [file, type] = FILES[url.pathname];
    return send(response, 200, type, readFileSync(join(PUBLIC, file)));
  }
  if (request.method === "GET" && url.pathname === "/api/notes") return json(response, 200, { ...load(), limit: LIMIT });
  if (request.method === "POST" && url.pathname === "/api/events") {
    const raw = (await body(request)) as Partial<Event> & { text?: unknown; id?: unknown };
    const event: Event | undefined = raw.type === "add" && typeof raw.text === "string"
      ? { type: "add", text: raw.text, at: new Date().toISOString() }
      : raw.type === "archive" && Number.isInteger(raw.id) ? { type: "archive", id: raw.id as number } : undefined;
    if (!event) return json(response, 400, { error: "unknown event" });
    const next = step(load(), event, LIMIT);
    if (!next) return json(response, 409, { error: "not allowed now" });
    save(next);
    return json(response, 200, { ...next, limit: LIMIT });
  }
  return json(response, 404, { error: "not found" });
}

createServer((request, response) => {
  handle(request, response).catch((error) => json(response, 400, { error: error instanceof Error ? error.message : "bad request" }));
}).listen(PORT, "127.0.0.1", () => console.log(`Notes on http://127.0.0.1:${PORT}/ (loopback only; data in data/notes.json)`));
