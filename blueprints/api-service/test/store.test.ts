import { test } from "node:test";
import assert from "node:assert/strict";
import { addItem, alwaysIdsIssued, alwaysNoOrphans, alwaysWithinQuota, decodeNewItem, eraseAccount, exportFor, initial, openAccount, parseStore, type Store } from "../src/store.ts";

const at = "2026-01-01T00:00:00.000Z";
const limits = { maxAccounts: 3, quota: 2 };
const hash = (n: number) => n.toString(16).padStart(64, "0");
const open = (store: Store, n: number) => openAccount(store, hash(n), at, limits)!.store;
const add = (store: Store, owner: number, text = "item") => addItem(store, owner, text, at, limits);

// spec/accounts/index.md, "Anyone who can reach the service can open an account while there is room"
test("accounts open until the limit, each with its own key hash", () => {
  let store = initial;
  for (let n = 1; n <= 3; n += 1) store = open(store, n);
  assert.equal(store.accounts.length, 3);
  assert.equal(openAccount(store, hash(4), at, limits), undefined);
  assert.equal(openAccount(open(initial, 1), hash(1), at, limits), undefined, "a key hash already in use");
  assert.equal(openAccount(initial, "not-a-hash", at, limits), undefined);
});

// spec/accounts/index.md, "An open account adds items up to its quota"
// spec/accounts/index.md, "Some account fills its quota"
test("an open account adds items until its quota, and an unknown account adds none", () => {
  let store = open(initial, 1);
  store = add(store, 1)!.store;
  store = add(store, 1)!.store;
  assert.equal(store.items.filter((item) => item.owner === 1).length, limits.quota, "no run filled an account's quota");
  assert.equal(add(store, 1), undefined);
  assert.equal(add(store, 2), undefined);
});

// spec/accounts/index.md, "No account holds more than its quota"
test("no sequence of adds takes an account past its quota", () => {
  let store = open(open(initial, 1), 2);
  for (let n = 0; n < 10; n += 1) store = add(store, 1 + (n % 2))?.store ?? store;
  assert.ok(alwaysWithinQuota(store, limits));
});

// spec/accounts/index.md, "Every item belongs to an open account"
test("erasing an account leaves no orphaned items", () => {
  let store = open(open(initial, 1), 2);
  store = add(add(store, 1)!.store, 2)!.store;
  store = eraseAccount(store, 1)!.store;
  assert.ok(alwaysNoOrphans(store));
  assert.deepEqual(store.items.map((item) => item.owner), [2]);
});

// spec/accounts/index.md, "Ids are issued once and never reused"
test("ids keep rising after an erase, and stored state that breaks the rule is refused", () => {
  let store = open(initial, 1);
  store = add(store, 1)!.store;
  store = eraseAccount(store, 1)!.store;
  store = open(store, 2);
  assert.equal(store.accounts[0].id, 2);
  assert.equal(add(store, 2)!.item.id, 2);
  assert.ok(alwaysIdsIssued(store));
  assert.equal(parseStore({ ...store, nextItem: 1, items: [{ id: 5, owner: 2, text: "x", createdAt: at }] }), undefined);
  assert.equal(parseStore({ ...store, items: [{ id: 1, owner: 9, text: "orphan", createdAt: at }] }), undefined);
  assert.deepEqual(parseStore(JSON.parse(JSON.stringify(store))), store);
});

// spec/accounts/index.md, "An export holds the account's items and nothing else"
test("an export holds the account's own items, its id and creation time, and no key hash", () => {
  let store = open(open(initial, 1), 2);
  store = add(add(store, 1, "mine")!.store, 2, "theirs")!.store;
  const exported = exportFor(store, 1)!;
  assert.deepEqual(exported.items.map((item) => item.text), ["mine"]);
  assert.deepEqual(Object.keys(exported.account).sort(), ["createdAt", "id"]);
  assert.ok(!JSON.stringify(exported).includes(hash(1)));
  assert.equal(exportFor(store, 9), undefined);
});

// spec/accounts/index.md, "An account can erase itself and everything it holds"
// spec/accounts/index.md, "Some run erases an account that held items"
test("an erase removes the account and its items, once", () => {
  let store = open(initial, 1);
  store = add(add(store, 1)!.store, 1)!.store;
  const erased = eraseAccount(store, 1)!;
  assert.equal(erased.erasedItems, 2, "no run erased an account that held items");
  assert.deepEqual(erased.store.accounts, []);
  assert.deepEqual(erased.store.items, []);
  assert.equal(eraseAccount(erased.store, 1), undefined);
});

test("new items are decoded strictly at the boundary", () => {
  assert.deepEqual(decodeNewItem({ text: "  milk " }), { text: "milk" });
  assert.equal(decodeNewItem({ text: "x", extra: true }), "unknown field: extra");
  assert.equal(typeof decodeNewItem({ text: "" }), "string");
  assert.equal(typeof decodeNewItem({ text: "x".repeat(501) }), "string");
  assert.equal(typeof decodeNewItem([]), "string");
  assert.equal(typeof decodeNewItem({ text: 5 }), "string");
});
