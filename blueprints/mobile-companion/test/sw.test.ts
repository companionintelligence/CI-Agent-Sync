// The service worker runs in a node:vm context with small fakes for the Cache API and fetch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const ORIGIN = "http://127.0.0.1:5180";

type Listener = (event: Record<string, unknown>) => void;

function load(existing: string[] = []) {
  const listeners: Record<string, Listener> = {};
  const stores = new Map<string, Map<string, string>>(existing.map((name) => [name, new Map()]));
  const fetched: string[] = [];
  const context = createContext({
    URL,
    Promise,
    self: { addEventListener: (type: string, listener: Listener) => { listeners[type] = listener; }, skipWaiting: async () => {}, clients: { claim: async () => {} }, location: { origin: ORIGIN } },
    caches: {
      open: async (name: string) => {
        if (!stores.has(name)) stores.set(name, new Map());
        const store = stores.get(name)!;
        return { addAll: async (paths: string[]) => { for (const path of paths) store.set(path, `cached ${path}`); } };
      },
      keys: async () => [...stores.keys()],
      delete: async (name: string) => stores.delete(name),
      match: async (request: { url: string }) => {
        for (const store of stores.values()) {
          const hit = store.get(new URL(request.url).pathname);
          if (hit) return hit;
        }
        return undefined;
      },
    },
    fetch: async (request: { url: string }) => {
      fetched.push(request.url);
      return `network ${request.url}`;
    },
  });
  runInContext(source, context);
  const cache = runInContext("CACHE", context) as string;
  return { listeners, stores, fetched, cache };
}

async function lifecycle(listener: Listener): Promise<void> {
  const pending: Promise<unknown>[] = [];
  listener({ waitUntil: (promise: Promise<unknown>) => pending.push(promise) });
  await Promise.all(pending);
}

function fetchEvent(listener: Listener, url: string, method = "GET"): Promise<unknown> | undefined {
  let answer: Promise<unknown> | undefined;
  listener({ request: { url, method }, respondWith: (promise: Promise<unknown>) => { answer = promise; } });
  return answer;
}

test("install caches the app shell under a versioned name", async () => {
  const worker = load();
  assert.match(worker.cache, /-v\d+$/u);
  await lifecycle(worker.listeners.install);
  assert.deepEqual([...worker.stores.get(worker.cache)!.keys()], ["/", "/app.js", "/styles.css", "/manifest.webmanifest", "/icon.svg"]);
});

test("activate deletes this app's older caches and leaves other caches alone", async () => {
  const probe = load();
  const prefix = probe.cache.replace(/v\d+$/u, "");
  const worker = load([`${prefix}v0`, "another-app-v3"]);
  await lifecycle(worker.listeners.install);
  await lifecycle(worker.listeners.activate);
  assert.deepEqual([...worker.stores.keys()].sort(), ["another-app-v3", worker.cache].sort());
});

test("API calls always go to the network, and the shell comes from the cache", async () => {
  const worker = load();
  await lifecycle(worker.listeners.install);
  assert.equal(fetchEvent(worker.listeners.fetch, `${ORIGIN}/api/hello`), undefined);
  assert.equal(fetchEvent(worker.listeners.fetch, `${ORIGIN}/api/pair`, "POST"), undefined);
  assert.equal(fetchEvent(worker.listeners.fetch, "https://elsewhere.example.test/app.js"), undefined);
  assert.equal(await fetchEvent(worker.listeners.fetch, `${ORIGIN}/app.js`), "cached /app.js");
  assert.equal(await fetchEvent(worker.listeners.fetch, `${ORIGIN}/not-cached.txt`), `network ${ORIGIN}/not-cached.txt`);
  assert.deepEqual(worker.fetched, [`${ORIGIN}/not-cached.txt`]);
});
