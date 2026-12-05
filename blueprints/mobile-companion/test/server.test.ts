import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCompanion, type Companion } from "../src/server.ts";

const dataDir = mkdtempSync(join(tmpdir(), "companion-"));
const publicDir = fileURLToPath(new URL("../public", import.meta.url));
let companion: Companion;
let base = "";
let clock = 1_000;

before(async () => {
  companion = createCompanion({ dataDir, publicDir, limits: { codeTtlMs: 120_000, maxMisses: 3, maxDevices: 2 }, publicOrigin: "https://laptop.example.test", now: () => clock, below: () => 424_242 });
  await new Promise<void>((resolve) => companion.server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(companion.server.address() as AddressInfo).port}`;
});

after(() => {
  companion.server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

/** fetch, reading every body so no socket is left half-read. */
async function call(path: string, init: { method?: string; key?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (init.key) headers.authorization = `Bearer ${init.key}`;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${base}${path}`, { method: init.method ?? "GET", headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  const text = await response.text();
  const json = (response.headers.get("content-type") ?? "").startsWith("application/json");
  return { status: response.status, body: json ? JSON.parse(text) : text, headers: response.headers };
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

test("the app shell is served with a strict content security policy", async () => {
  for (const path of ["/", "/app.js", "/styles.css", "/sw.js", "/manifest.webmanifest", "/icon.svg"]) {
    const response = await call(path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'self'/u);
  }
  assert.equal((await call("/data/devices.json")).status, 404);
});

// spec/pairing/index.md, "A device pairs with the live code, once"
// spec/pairing/index.md, "The owner revokes a paired device"
test("a phone pairs with the code the owner was shown, and revoking it stops its key", async () => {
  assert.equal((await call("/api/pair", { method: "POST", body: { code: "424242", label: "Pixel" } })).status, 410, "paired before any code was offered");
  const lines = companion.owner("pair");
  assert.match(lines[0], /424 242/u);
  assert.equal((await call("/api/pair", { method: "POST", body: { code: "000000", label: "Pixel" } })).status, 403);
  const paired = await call("/api/pair", { method: "POST", body: { code: "424242", label: "Pixel" } });
  assert.equal(paired.status, 201);
  const key = paired.body.key as string;
  assert.equal((await call("/api/pair", { method: "POST", body: { code: "424242", label: "Again" } })).status, 410, "the code worked twice");
  const hello = await call("/api/hello", { key });
  assert.deepEqual(hello.body.device, { id: 1, label: "Pixel" });
  const stored = readFileSync(join(dataDir, "devices.json"), "utf8");
  assert.ok(!stored.includes(key) && !stored.includes("424242"), "the key or the code was stored");
  assert.equal(statSync(join(dataDir, "devices.json")).mode & 0o777, 0o600);
  assert.match(companion.owner("revoke 1")[0], /Revoked #1 Pixel/u);
  assert.equal((await call("/api/hello", { key })).status, 401);
});

// spec/pairing/index.md, "A code expires when its time is up"
test("a code typed after its lifetime is refused", async () => {
  companion.owner("pair");
  clock += 120_000;
  assert.equal((await call("/api/pair", { method: "POST", body: { code: "424242", label: "Late" } })).status, 410);
});

test("a phone can unpair itself", async () => {
  companion.owner("pair");
  const { body } = await call("/api/pair", { method: "POST", body: { code: "424242", label: "Tablet" } });
  assert.equal((await call("/api/unpair", { method: "POST", key: body.key, body: {} })).status, 200);
  assert.equal((await call("/api/hello", { key: body.key })).status, 401);
  assert.match(companion.owner("devices")[0], /No phones paired/u);
});

test("only loopback names and the configured proxy are answered, and only same-origin", async () => {
  const port = (companion.server.address() as AddressInfo).port;
  assert.equal(await raw("/", { host: `localhost:${port}` }), 200);
  assert.equal(await raw("/", { host: "laptop.example.test" }), 200);
  assert.equal(await raw("/", { host: `rebound.example.test:${port}` }), 403);
  assert.equal(await raw("/api/hello", { host: "laptop.example.test", origin: "https://elsewhere.example.test" }), 403);
  assert.equal(await raw("/", { host: `127.0.0.1:${port}`, "sec-fetch-site": "cross-site" }), 403);
  assert.equal((await call("/api/pair", { method: "POST", body: { code: "424242", label: "x", extra: 1 } })).status, 400);
});
