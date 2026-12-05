import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_BODY, createServer, type AuditLine } from "../src/server.ts";

const dataDir = mkdtempSync(join(tmpdir(), "api-service-"));
let server: Server;
let base = "";

before(async () => {
  server = createServer({ dataDir, limits: { maxAccounts: 2, quota: 2 } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

/** fetch, reading every body so no socket is left half-read. */
async function call(path: string, init: { method?: string; key?: string; body?: unknown; type?: string } = {}) {
  const headers: Record<string, string> = {};
  if (init.key) headers.authorization = `Bearer ${init.key}`;
  if (init.body !== undefined) headers["content-type"] = init.type ?? "application/json";
  const response = await fetch(`${base}${path}`, { method: init.method ?? "GET", headers, body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}

/** node:http, because fetch will not send another Host or a hand-written Origin. */
function raw(path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const sent = httpRequest(`${base}${path}`, { headers }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode ?? 0));
    });
    sent.on("error", reject);
    sent.end();
  });
}

async function openAccount(): Promise<string> {
  const opened = await call("/v1/accounts", { method: "POST", body: {} });
  assert.equal(opened.status, 201);
  return opened.body.key as string;
}

// spec/accounts/index.md, "Anyone who can reach the service can open an account while there is room"
test("an account opens with a key shown once and stored only as a hash", async () => {
  const opened = await call("/v1/accounts", { method: "POST", body: {} });
  assert.equal(opened.status, 201);
  assert.match(opened.body.key, /^[A-Za-z0-9_-]{43}$/u);
  const stored = readFileSync(join(dataDir, "store.json"), "utf8");
  assert.ok(!stored.includes(opened.body.key), "the key itself was stored");
  assert.equal(statSync(join(dataDir, "store.json")).mode & 0o777, 0o600);
  assert.equal((await call("/v1/accounts", { method: "POST", body: { name: "x" } })).status, 400);
  await call("/v1/account", { method: "DELETE", key: opened.body.key });
});

// spec/accounts/index.md, "An open account adds items up to its quota"
test("items need the account's key, and the quota is enforced", async () => {
  const key = await openAccount();
  const other = await openAccount();
  assert.equal((await call("/v1/items", { method: "POST", key, body: { text: "one" } })).status, 201);
  assert.equal((await call("/v1/items", { method: "POST", key, body: { text: "two" } })).status, 201);
  assert.equal((await call("/v1/items", { method: "POST", key, body: { text: "three" } })).status, 409);
  assert.deepEqual((await call("/v1/items", { key })).body.items.map((item: { text: string }) => item.text), ["one", "two"]);
  assert.deepEqual((await call("/v1/items", { key: other })).body.items, [], "another account saw these items");
  assert.equal((await call("/v1/items")).status, 401);
  assert.equal((await call("/v1/items", { key: "A".repeat(43) })).status, 401);
  assert.equal((await call("/v1/accounts", { method: "POST", body: {} })).status, 409, "a third account opened past the limit");
  await call("/v1/account", { method: "DELETE", key });
  await call("/v1/account", { method: "DELETE", key: other });
});

test("bodies are strict JSON objects of at most 16 KB", async () => {
  const key = await openAccount();
  assert.equal((await call("/v1/items", { method: "POST", key, body: { text: "x", extra: 1 } })).body.error, "unknown field: extra");
  assert.equal((await call("/v1/items", { method: "POST", key, body: "text=x", type: "text/plain" })).status, 415);
  assert.equal((await call("/v1/items", { method: "POST", key, body: "{", type: "application/json" })).status, 400);
  assert.equal((await call("/v1/items", { method: "POST", key, body: { text: "x".repeat(MAX_BODY) } })).status, 413);
  assert.equal((await call("/v1/items", { method: "PUT", key, body: {} })).status, 405);
  await call("/v1/account", { method: "DELETE", key });
});

test("other host names and cross-site browser requests are refused", async () => {
  const port = (server.address() as AddressInfo).port;
  assert.equal(await raw("/healthz", { host: `127.0.0.1:${port}` }), 200);
  assert.equal(await raw("/healthz", { host: `rebound.example.test:${port}` }), 403);
  assert.equal(await raw("/healthz", { host: `127.0.0.1:${port}`, origin: "http://elsewhere.example.test" }), 403);
  assert.equal(await raw("/healthz", { host: `127.0.0.1:${port}`, "sec-fetch-site": "cross-site" }), 403);
});

// spec/accounts/index.md, "An export holds the account's items and nothing else"
// spec/accounts/index.md, "An account can erase itself and everything it holds"
test("an account exports its data, then erases it and its key stops working", async () => {
  const key = await openAccount();
  await call("/v1/items", { method: "POST", key, body: { text: "a private note" } });
  const exported = await call("/v1/export", { key });
  assert.equal(exported.status, 200);
  assert.deepEqual(exported.body.items.map((item: { text: string }) => item.text), ["a private note"]);
  assert.ok(!JSON.stringify(exported.body).includes("keyHash"));
  const erased = await call("/v1/account", { method: "DELETE", key });
  assert.deepEqual(erased.body.erased.items, 1);
  assert.equal((await call("/v1/items", { key })).status, 401);
  assert.ok(!readFileSync(join(dataDir, "store.json"), "utf8").includes("a private note"));
});

test("audit lines record what was asked, never who asked or what they sent", async () => {
  const key = await openAccount();
  await call("/v1/items", { method: "POST", key, body: { text: "do not log this" } });
  await call("/v1/items?search=private", { key });
  await call("/v1/account", { method: "DELETE", key });
  const lines = readFileSync(join(dataDir, "audit.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as AuditLine);
  assert.ok(lines.length >= 4);
  for (const line of lines) assert.deepEqual(Object.keys(line), ["time", "request", "method", "route", "status", "ms", "bytes"]);
  const text = readFileSync(join(dataDir, "audit.jsonl"), "utf8");
  for (const secret of [key, "do not log this", "private", "127.0.0.1", "rebound.example.test"]) assert.ok(!text.includes(secret), `the audit log holds ${secret}`);
  assert.ok(lines.some((line) => line.route === "/v1/items" && line.status === 201));
});
