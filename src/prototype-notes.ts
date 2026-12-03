// The shape of prototype/notes.json and of the messages a prototype frame posts in comment
// mode. It has no imports: the console bundles it for the browser, and the server checks
// every save with the same rules.

/** `prototype/<name>.html`: letters, digits, `-` and `_`, starting with a letter or digit. */
export const PROTOTYPE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

export const NOTES_FILE = "prototype/notes.json";

export const NOTE_LIMITS = { notes: 500, selector: 300, text: 120, comment: 2_000, fileBytes: 128 * 1024 } as const;

/** What the frame posts when someone clicks in comment mode. */
export const COMMENT_MESSAGE = "agent-atlas:comment";
/** What the console posts to the frame to turn comment mode on or off. */
export const COMMENT_MODE_MESSAGE = "agent-atlas:comment-mode";

export type NoteStatus = "open" | "done";

export type PrototypeNote = {
  id: string;
  prototype: string;
  selector: string;
  text: string;
  x: number;
  y: number;
  comment: string;
  status: NoteStatus;
  created_at: string;
};

/** A clicked point: a short CSS selector path, the element's text and the click as fractions of the viewport. */
export type CommentPoint = { selector: string; text: string; x: number; y: number };

const NOTE_FIELDS = ["id", "prototype", "selector", "text", "x", "y", "comment", "status", "created_at"];
const NOTE_ID = /^[A-Za-z0-9_-]{1,64}$/u;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
// Any control character, and the same without tab and line feed (allowed in a comment).
const CONTROL = /[\u0000-\u001f\u007f]/u;
const COMMENT_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/u;

type Checked<T> = { ok: true; value: T } | { ok: false; message: string };

function fraction(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function line(value: unknown, max: number, empty: boolean): value is string {
  return typeof value === "string" && value.length <= max && (empty || value.length > 0) && !CONTROL.test(value);
}

/** Whether a posted message is a comment point, with exactly the expected fields. */
export function isCommentPoint(data: unknown): data is CommentPoint & { type: typeof COMMENT_MESSAGE } {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const record = data as Record<string, unknown>;
  return Object.keys(record).length === 5
    && record.type === COMMENT_MESSAGE
    && line(record.selector, NOTE_LIMITS.selector, false)
    && line(record.text, NOTE_LIMITS.text, true)
    && fraction(record.x)
    && fraction(record.y);
}

function checkNote(item: unknown, at: string): Checked<PrototypeNote> {
  if (!item || typeof item !== "object" || Array.isArray(item)) return { ok: false, message: `${at} is not an object` };
  const note = item as Record<string, unknown>;
  const unknown = Object.keys(note).find((key) => !NOTE_FIELDS.includes(key));
  if (unknown !== undefined) return { ok: false, message: `${at} has an unknown field "${unknown.slice(0, 40)}"` };
  if (typeof note.id !== "string" || !NOTE_ID.test(note.id)) return { ok: false, message: `${at}: id must be 1 to 64 letters, digits, - or _` };
  if (typeof note.prototype !== "string" || !PROTOTYPE_NAME.test(note.prototype)) return { ok: false, message: `${at}: prototype must name a prototype/<name>.html file` };
  if (!line(note.selector, NOTE_LIMITS.selector, false)) return { ok: false, message: `${at}: selector must be one line of 1 to ${NOTE_LIMITS.selector} characters` };
  if (!line(note.text, NOTE_LIMITS.text, true)) return { ok: false, message: `${at}: text must be one line of at most ${NOTE_LIMITS.text} characters` };
  if (!fraction(note.x) || !fraction(note.y)) return { ok: false, message: `${at}: x and y must be numbers from 0 to 1` };
  if (typeof note.comment !== "string" || note.comment.trim() === "" || note.comment.length > NOTE_LIMITS.comment || COMMENT_CONTROL.test(note.comment)) {
    return { ok: false, message: `${at}: comment must be 1 to ${NOTE_LIMITS.comment} characters of text` };
  }
  if (note.status !== "open" && note.status !== "done") return { ok: false, message: `${at}: status must be "open" or "done"` };
  if (typeof note.created_at !== "string" || !ISO_TIME.test(note.created_at) || Number.isNaN(Date.parse(note.created_at))) {
    return { ok: false, message: `${at}: created_at must be an ISO 8601 UTC time` };
  }
  return { ok: true, value: { id: note.id, prototype: note.prototype, selector: note.selector, text: note.text, x: note.x, y: note.y, comment: note.comment, status: note.status, created_at: note.created_at } };
}

/** The file's text for these notes, as the console and agents write it. */
export function serializeNotes(notes: ReadonlyArray<PrototypeNote>): string {
  return `${JSON.stringify({ schema_version: 1, notes }, null, 2)}\n`;
}

/** Check a list of notes: every field, unique ids, at most 500 notes and 128 KB as a file. */
export function validateNotes(value: unknown): { ok: true; notes: PrototypeNote[] } | { ok: false; message: string } {
  if (!Array.isArray(value)) return { ok: false, message: "notes must be a list" };
  if (value.length > NOTE_LIMITS.notes) return { ok: false, message: `at most ${NOTE_LIMITS.notes} notes fit in one file` };
  const notes: PrototypeNote[] = [];
  const ids = new Set<string>();
  for (const [index, item] of value.entries()) {
    const checked = checkNote(item, `note ${index + 1}`);
    if (!checked.ok) return checked;
    if (ids.has(checked.value.id)) return { ok: false, message: `note ${index + 1}: id ${checked.value.id} is used twice` };
    ids.add(checked.value.id);
    notes.push(checked.value);
  }
  const bytes = new TextEncoder().encode(serializeNotes(notes)).length;
  if (bytes > NOTE_LIMITS.fileBytes) return { ok: false, message: `notes.json would be ${Math.ceil(bytes / 1024)} KB; the limit is ${NOTE_LIMITS.fileBytes / 1024} KB` };
  return { ok: true, notes };
}

function sameNote(a: PrototypeNote | undefined, b: PrototypeNote | undefined): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Merge edits made in the console (from `loaded` to `mine`) into the notes the file holds now
 * (`theirs`), by note id and field. A field changed here takes the console's value and every
 * other field the file's, so an agent marking a note done and a person rewording it both stay.
 * A note deleted here stays deleted; new notes on either side are kept, the file's first.
 */
export function mergeNotes(loaded: ReadonlyArray<PrototypeNote>, mine: ReadonlyArray<PrototypeNote>, theirs: ReadonlyArray<PrototypeNote>): PrototypeNote[] {
  const base = new Map(loaded.map((note) => [note.id, note]));
  const local = new Map(mine.map((note) => [note.id, note]));
  const remote = new Set(theirs.map((note) => note.id));
  const merged: PrototypeNote[] = [];
  for (const note of theirs) {
    const before = base.get(note.id);
    const here = local.get(note.id);
    if (before && !here) continue;
    if (!before || !here || sameNote(before, here)) {
      merged.push(note);
      continue;
    }
    const fields = { ...note } as Record<string, unknown>;
    const ours = here as Record<string, unknown>;
    const old = before as Record<string, unknown>;
    for (const field of NOTE_FIELDS) if (JSON.stringify(ours[field]) !== JSON.stringify(old[field])) fields[field] = ours[field];
    merged.push(fields as PrototypeNote);
  }
  for (const note of mine) {
    const before = base.get(note.id);
    // Added here, or changed here while the file dropped it.
    if (!remote.has(note.id) && (!before || !sameNote(before, note))) merged.push(note);
  }
  return merged;
}

/** Read a notes.json text: `{ schema_version: 1, notes: [...] }` and nothing else. */
export function parseNotesFile(text: string): { ok: true; notes: PrototypeNote[] } | { ok: false; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { ok: false, message: `not valid JSON (${error instanceof Error ? error.message : String(error)})` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, message: "expected an object with schema_version and notes" };
  const record = parsed as Record<string, unknown>;
  if (record.schema_version !== 1) return { ok: false, message: "schema_version must be 1" };
  const extra = Object.keys(record).find((key) => key !== "schema_version" && key !== "notes");
  if (extra !== undefined) return { ok: false, message: `unknown field "${extra.slice(0, 40)}"` };
  return validateNotes(record.notes);
}
