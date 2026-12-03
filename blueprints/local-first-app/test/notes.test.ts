import { test } from "node:test";
import assert from "node:assert/strict";
import { alwaysBounded, alwaysIdsIssued, canArchive, initial, parseState, step, type State } from "../src/notes.ts";

const at = "2026-01-01T00:00:00.000Z";
const add = (state: State, text = "note", limit = 3) => step(state, { type: "add", text, at }, limit);

// spec/notes/index.md, "A note can be added while the notebook has room"
// spec/notes/index.md, "Some run fills the notebook"
test("a note is added while there is room, and refused when the notebook is full", () => {
  let state: State = initial;
  for (let index = 0; index < 3; index += 1) state = add(state)!;
  assert.equal(state.notes.length, 3);
  assert.equal(add(state), undefined);
});

// spec/notes/index.md, "The notebook never holds more than its limit"
test("no sequence of adds goes past the limit", () => {
  let state: State = initial;
  for (let index = 0; index < 10; index += 1) state = add(state) ?? state;
  assert.ok(alwaysBounded(state, 3));
});

// spec/notes/index.md, "Every note has an id below the next id"
test("ids are issued in order and stored state that breaks the rule is rejected", () => {
  const state = add(add(initial)!)!;
  assert.ok(alwaysIdsIssued(state));
  assert.equal(parseState({ notes: [{ id: 9, text: "x", archived: false, createdAt: at }], nextId: 1 }), undefined);
});

// spec/notes/index.md, "Only a live note can be archived"
// spec/notes/index.md, "Some run archives a note"
test("a live note archives once; an archived or unknown note does not", () => {
  const state = add(initial)!;
  assert.ok(canArchive(state, 1));
  const archived = step(state, { type: "archive", id: 1 }, 3)!;
  assert.equal(archived.notes[0].archived, true);
  assert.equal(step(archived, { type: "archive", id: 1 }, 3), undefined);
  assert.equal(step(archived, { type: "archive", id: 42 }, 3), undefined);
});

test("empty and oversized notes are refused at the boundary", () => {
  assert.equal(add(initial, "   "), undefined);
  assert.equal(add(initial, "x".repeat(2_001)), undefined);
});
