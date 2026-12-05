import { test } from "node:test";
import assert from "node:assert/strict";
import { alwaysBounded, alwaysIdsIssued, alwaysMissesBounded, claim, decodeClaim, expire, initial, newCode, offer, ownerCommand, parsePairing, revoke, type Pairing } from "../src/pairing.ts";

const limits = { codeTtlMs: 120_000, maxMisses: 3, maxDevices: 2 };
const at = "2026-01-01T00:00:00.000Z";
const hash = (n: number) => n.toString(16).padStart(64, "0");
const offered = (state: Pairing, now = 0, code = "123456") => offer(state, code, now, limits)!;
const pair = (state: Pairing, code = "123456", now = 1, n = state.nextId) => claim(state, { code, label: `phone ${n}`, keyHash: hash(n), now, at }, limits);

// spec/pairing/index.md, "The owner offers a code while there is room for another device"
test("a code is offered while there is room, and a new offer replaces the old one", () => {
  const first = offered(initial);
  assert.equal(first.offer?.code, "123456");
  const second = offered(first, 10, "654321");
  assert.equal(second.offer?.code, "654321");
  assert.equal(second.offer?.misses, 0);
  const full = pair(offered(pair(offered(initial)).state)).state;
  assert.equal(offer(full, "111111", 0, limits), undefined);
  assert.equal(offer(initial, "12345", 0, limits), undefined, "a code that is not six digits");
});

// spec/pairing/index.md, "A device pairs with the live code, once"
// spec/pairing/index.md, "A code works at most once"
// spec/pairing/index.md, "Some run pairs a device"
test("the live code pairs one device and is then used up", () => {
  const result = pair(offered(initial));
  assert.equal(result.device?.id, 1);
  assert.ok(result.state.devices.length > 0, "no run from the start paired a device");
  assert.equal(result.state.offer, null);
  assert.equal(pair(result.state).refusal, "no-code");
});

// spec/pairing/index.md, "A wrong code counts against the offer, and too many withdraw it"
// spec/pairing/index.md, "An offered code has not used up its guesses"
// spec/pairing/index.md, "Some run withdraws a code after wrong guesses"
test("wrong codes count, and the last allowed miss withdraws the code", () => {
  let state = offered(initial);
  for (const expected of ["wrong-code", "wrong-code", "withdrawn"]) {
    const result = pair(state, "000000");
    assert.equal(result.refusal, expected);
    assert.ok(alwaysMissesBounded(result.state, limits));
    state = result.state;
  }
  assert.equal(state.offer, null);
  assert.equal(pair(state).refusal, "no-code", "the right code worked after the offer was withdrawn");
});

// spec/pairing/index.md, "A code expires when its time is up"
// spec/pairing/index.md, "An offered code is never past its lifetime"
test("a code stops working when its lifetime is over", () => {
  const state = offered(initial, 1_000);
  assert.equal(pair(state, "123456", 1_000 + limits.codeTtlMs - 1).device?.id, 1);
  assert.equal(pair(state, "123456", 1_000 + limits.codeTtlMs).refusal, "no-code");
  assert.equal(expire(state, 1_000 + limits.codeTtlMs).offer, null);
});

// spec/pairing/index.md, "The owner revokes a paired device"
test("a revoked device is gone and an unknown id changes nothing", () => {
  const state = pair(offered(initial)).state;
  assert.deepEqual(revoke(state, 1)?.devices, []);
  assert.equal(revoke(state, 7), undefined);
});

// spec/pairing/index.md, "Never more devices than the limit"
// spec/pairing/index.md, "Every device id was issued once"
// spec/pairing/index.md, "Some run fills every device slot"
test("devices stay within the limit and ids are never reused", () => {
  let state: Pairing = initial;
  for (let n = 0; n < 5; n += 1) {
    const next = offer(state, "123456", n, limits);
    if (next) state = pair(next, "123456", n).state;
  }
  assert.equal(state.devices.length, limits.maxDevices, "no run filled every device slot");
  assert.ok(alwaysBounded(state, limits));
  state = pair(offered(revoke(state, 1)!), "123456").state;
  assert.deepEqual(state.devices.map((device) => device.id), [2, 3]);
  assert.ok(alwaysIdsIssued(state));
  assert.equal(parsePairing({ devices: [{ id: 4, label: "x", keyHash: hash(1), pairedAt: at }], nextId: 2 }), undefined);
  assert.deepEqual(parsePairing(JSON.parse(JSON.stringify({ devices: state.devices, nextId: state.nextId })))?.devices, state.devices);
});

test("the owner's commands pair, list and revoke from the terminal", () => {
  const context = { now: 0, below: () => 42 };
  const paired = ownerCommand(initial, "pair", context, limits);
  assert.equal(newCode(() => 42), "000042");
  assert.equal(paired.state.offer?.code, "000042");
  assert.match(paired.lines[0], /000 042/u);
  const withPhone = pair(paired.state, "000042").state;
  assert.match(ownerCommand(withPhone, "devices", context, limits).lines[0], /#1 phone 1/u);
  assert.deepEqual(ownerCommand(withPhone, "revoke 1", context, limits).state.devices, []);
  assert.match(ownerCommand(withPhone, "revoke 9", context, limits).lines[0], /No paired phone/u);
  assert.match(ownerCommand(withPhone, "format disk", context, limits).lines[0], /Unknown command/u);
});

test("pairing requests are decoded strictly", () => {
  assert.deepEqual(decodeClaim({ code: "123456", label: " Pixel " }), { code: "123456", label: "Pixel" });
  assert.equal(decodeClaim({ code: "123456", label: "x", admin: true }), "unknown field: admin");
  assert.equal(typeof decodeClaim({ code: "12345", label: "x" }), "string");
  assert.equal(typeof decodeClaim({ code: "123456", label: "" }), "string");
  assert.equal(typeof decodeClaim({ code: "123456", label: "bell\u0007" }), "string");
  assert.equal(typeof decodeClaim({ code: "123456", label: "x".repeat(41) }), "string");
});
