// The notebook core, written to the rules in spec/notes/index.md. It is pure: the shell in
// src/server.ts owns storage and HTTP, and every change goes through `step`.

export type Note = { readonly id: number; readonly text: string; readonly archived: boolean; readonly createdAt: string };
export type State = { readonly notes: ReadonlyArray<Note>; readonly nextId: number };
export type Event =
  | { readonly type: "add"; readonly text: string; readonly at: string }
  | { readonly type: "archive"; readonly id: number };

export const MAX_TEXT = 2_000;
export const initial: State = { notes: [], nextId: 1 };

export function canAdd(state: State, limit: number): boolean {
  return state.notes.length < limit;
}

export function canArchive(state: State, id: number): boolean {
  return state.notes.some((note) => note.id === id && !note.archived);
}

/** The next state, or undefined when the event is not enabled (the guard says no). */
export function step(state: State, event: Event, limit: number): State | undefined {
  if (event.type === "add") {
    const text = event.text.trim();
    if (!canAdd(state, limit) || text.length === 0 || text.length > MAX_TEXT) return undefined;
    return { notes: [...state.notes, { id: state.nextId, text, archived: false, createdAt: event.at }], nextId: state.nextId + 1 };
  }
  if (!canArchive(state, event.id)) return undefined;
  return { ...state, notes: state.notes.map((note) => (note.id === event.id ? { ...note, archived: true } : note)) };
}

export function alwaysBounded(state: State, limit: number): boolean {
  return state.notes.length <= limit;
}

export function alwaysIdsIssued(state: State): boolean {
  return state.notes.every((note) => note.id < state.nextId);
}

/** Decode stored or received state; anything malformed becomes undefined, never a partial state. */
export function parseState(raw: unknown): State | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as { notes?: unknown; nextId?: unknown };
  if (!Array.isArray(value.notes) || !Number.isInteger(value.nextId)) return undefined;
  const notes: Note[] = [];
  for (const item of value.notes) {
    const note = item as Partial<Note>;
    if (!Number.isInteger(note.id) || typeof note.text !== "string" || typeof note.archived !== "boolean" || typeof note.createdAt !== "string") return undefined;
    notes.push({ id: note.id as number, text: note.text, archived: note.archived, createdAt: note.createdAt });
  }
  const state = { notes, nextId: value.nextId as number };
  return alwaysIdsIssued(state) ? state : undefined;
}
