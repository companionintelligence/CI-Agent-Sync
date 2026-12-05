import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { COMMENT_MESSAGE, COMMENT_MODE_MESSAGE, NOTE_LIMITS, isCommentPoint, mergeNotes, parseNotesFile, serializeNotes, validateNotes, type PrototypeNote } from "./prototype-notes.ts";
import { PROTOTYPE_SANDBOX, commentScript, injectCommentScript, prototypeHeaders, prototypePageAt, prototypesAt, saveNotesAt } from "./prototypes.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function writeRel(root: string, rel: string, data: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), data);
}

/** A valid note; `extra` replaces or adds fields. */
export function sampleNote(extra: Record<string, unknown> = {}): PrototypeNote {
  return { id: "n1", prototype: "flow", selector: "main > button.primary", text: "Save", x: 0.5, y: 0.25, comment: "Make this the only primary action.", status: "open", created_at: "2026-12-03T10:00:00.000Z", ...extra } as PrototypeNote;
}

export const FLOW_HTML = `<!doctype html>
<!-- Which save button do people find first? -->
<html lang="en">
<head>
<meta charset="utf-8">
<title>Save flow</title>
<style>main { padding: 1rem; }</style>
</head>
<body><main><button class="primary">Save</button></main><script>document.title += " ready";</script></body>
</html>
`;

function refused(value: unknown, fragment: string, label: string): void {
  const checked = validateNotes(value);
  assert(!checked.ok && checked.message.includes(fragment), `${label} was not refused with "${fragment}": ${JSON.stringify(checked)}`);
}

/**
 * The comment script run against a stand-in window: a click from the mouse reports where it
 * landed, a click from the keyboard (detail 0, no position) the middle of the element.
 */
function commentClickChecks(): void {
  const origin = "http://127.0.0.1:8123";
  const listeners = new Map<string, (event: Record<string, unknown>) => void>();
  const posted: Array<{ message: Record<string, unknown>; target: string }> = [];
  const parent = { postMessage: (message: Record<string, unknown>, target: string) => posted.push({ message, target }) };
  const button = { nodeType: 1, tagName: "BUTTON", id: "", className: "primary", parentElement: null, innerText: "Save", getBoundingClientRect: () => ({ left: 100, top: 50, width: 40, height: 20 }) };
  const window = { parent, innerWidth: 400, innerHeight: 200, addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => listeners.set(type, listener) };
  runInNewContext(commentScript(origin), { window, document: { documentElement: { style: { cursor: "" } } } });
  /** Clicks the button and says how many messages the script has posted so far. */
  const click = (extra: Record<string, unknown>): number => {
    listeners.get("click")?.({ target: button, preventDefault() {}, stopImmediatePropagation() {}, ...extra });
    return posted.length;
  };
  assert(click({ detail: 1, clientX: 40, clientY: 20 }) === 0, "a click was posted while comment mode was off");
  listeners.get("message")?.({ source: {}, data: { type: COMMENT_MODE_MESSAGE, on: true } });
  assert(click({ detail: 1, clientX: 40, clientY: 20 }) === 0, "a page other than the console turned comment mode on");
  listeners.get("message")?.({ source: parent, data: { type: COMMENT_MODE_MESSAGE, on: true } });
  click({ detail: 1, clientX: 40, clientY: 20 });
  const sent = click({ detail: 0, clientX: 0, clientY: 0 });
  const [pointer, keyboard] = posted.map((item) => item.message);
  assert(sent === 2 && posted.every((item) => item.target === origin && isCommentPoint(item.message)), `the comment script posted the wrong messages: ${JSON.stringify(posted)}`);
  assert(pointer.x === 0.1 && pointer.y === 0.1 && pointer.selector === "button.primary" && pointer.text === "Save", `a mouse click was not reported where it landed: ${JSON.stringify(pointer)}`);
  assert(keyboard.x === 0.3 && keyboard.y === 0.3, `a click from the keyboard was not placed on its element: ${JSON.stringify(keyboard)}`);
}

/** Files the server cannot read are refused by their path in the repository, never this machine's. */
function unreadableChecks(root: string, csp: string): void {
  if (process.getuid?.() === 0) {
    console.log("skipped: unreadable prototype files (running as root, which reads any file)");
    return;
  }
  const repo = join(root, "shut");
  writeRel(repo, "prototype/flow.html", FLOW_HTML);
  writeRel(repo, "prototype/locked.html", FLOW_HTML);
  const notesText = serializeNotes([sampleNote()]);
  writeRel(repo, "prototype/notes.json", notesText);
  const folder = join(repo, "prototype");
  const shut = [join(folder, "locked.html"), join(folder, "notes.json")];
  for (const path of shut) chmodSync(path, 0o000);
  try {
    const listed = prototypesAt(repo, "shut");
    const body = listed.body as { prototypes: Array<{ name: string }>; skipped: number; notes: unknown[]; base: string; issue?: string };
    assert(listed.status === 200 && JSON.stringify(body.prototypes.map((item) => item.name)) === JSON.stringify(["flow"]) && body.skipped === 1, `an unreadable prototype was listed: ${JSON.stringify(body)}`);
    assert(body.issue === "prototype/notes.json cannot be read (EACCES)" && body.notes.length === 0 && body.base === "", `unreadable notes were not reported: ${JSON.stringify(body)}`);
    const page = prototypePageAt(repo, "locked", "http://127.0.0.1:8123", "iframe");
    assert(page.status === 403 && page.body === "prototype/locked.html cannot be read (EACCES)\n" && page.headers["Content-Security-Policy"] === csp, `an unreadable prototype answered ${page.status}: ${page.body}`);
    const save = saveNotesAt(repo, [sampleNote({ comment: "Over the top" })], "");
    assert(save.status === 409 && String(save.body.message).startsWith("prototype/notes.json cannot be read (EACCES)"), `notes that could not be read were overwritten or refused wrongly: ${JSON.stringify(save.body)}`);
  } finally {
    for (const path of shut) chmodSync(path, 0o644);
  }
  assert(readFileSync(join(folder, "notes.json"), "utf8") === notesText, "unreadable notes were overwritten");

  chmodSync(folder, 0o555);
  try {
    const save = saveNotesAt(repo, [sampleNote({ comment: "Cannot land" })], createHash("sha256").update(notesText).digest("hex"));
    assert(save.status === 500 && save.body.message === "prototype/notes.json could not be written (EACCES)", `a failed write was not reported plainly: ${JSON.stringify(save.body)}`);
  } finally {
    chmodSync(folder, 0o755);
  }
  chmodSync(folder, 0o000);
  try {
    const listed = prototypesAt(repo, "shut");
    assert(listed.status === 403 && listed.body.message === "prototype/ cannot be listed (EACCES)", `an unreadable folder was not reported plainly: ${JSON.stringify(listed.body)}`);
  } finally {
    chmodSync(folder, 0o755);
  }
  for (const reply of [prototypesAt(repo, "shut"), saveNotesAt(repo, [], "x")]) assert(!JSON.stringify(reply.body).includes(basename(root)), "a reply names a path of this machine");
}

export async function prototypeChecks(): Promise<void> {
  // Notes: every field is checked, nothing unknown passes, and the file stays small.
  const valid = validateNotes([sampleNote(), sampleNote({ id: "n2", status: "done", text: "", comment: "Two lines\nare fine" })]);
  assert(valid.ok && valid.notes.length === 2, `valid notes were refused: ${JSON.stringify(valid)}`);
  refused({ notes: [] }, "must be a list", "an object for the list");
  refused([sampleNote({ extra: true })], "unknown field", "a note with an unknown field");
  refused([sampleNote({ id: "has space" })], "id must be", "an id with a space");
  refused([sampleNote(), sampleNote()], "used twice", "a duplicate id");
  refused([sampleNote({ prototype: "../flow" })], "prototype must name", "a prototype name with a path");
  refused([sampleNote({ selector: "" })], "selector", "an empty selector");
  refused([sampleNote({ selector: "a\nb" })], "selector", "a selector with a line break");
  refused([sampleNote({ selector: "x".repeat(NOTE_LIMITS.selector + 1) })], "selector", "a long selector");
  refused([sampleNote({ text: "x".repeat(NOTE_LIMITS.text + 1) })], "text", "clicked text over 120 characters");
  refused([sampleNote({ x: 1.5 })], "x and y", "a point outside the frame");
  refused([sampleNote({ y: Number.NaN })], "x and y", "a point that is not a number");
  refused([sampleNote({ y: "0.5" })], "x and y", "a point given as text");
  refused([sampleNote({ comment: "   " })], "comment", "a blank comment");
  refused([sampleNote({ comment: "x".repeat(NOTE_LIMITS.comment + 1) })], "comment", "a long comment");
  refused([sampleNote({ comment: "bell \u0007" })], "comment", "a comment with a control character");
  refused([sampleNote({ status: "closed" })], "status", "an unknown status");
  refused([sampleNote({ created_at: "yesterday" })], "created_at", "a time that is not ISO 8601");
  refused([sampleNote({ created_at: "2026-13-45T99:00:00Z" })], "created_at", "an impossible time");
  refused(Array.from({ length: NOTE_LIMITS.notes + 1 }, (_, index) => sampleNote({ id: `n${index}` })), `at most ${NOTE_LIMITS.notes}`, "too many notes");
  refused(Array.from({ length: 70 }, (_, index) => sampleNote({ id: `n${index}`, comment: "x".repeat(NOTE_LIMITS.comment) })), "the limit is 128 KB", "notes over 128 KB");

  const text = serializeNotes(valid.notes);
  const parsed = parseNotesFile(text);
  assert(parsed.ok && JSON.stringify(parsed.notes) === JSON.stringify(valid.notes) && text.endsWith("}\n"), "notes do not round-trip through the file");
  assert(!parseNotesFile("{").ok && !parseNotesFile("[]").ok, "a notes file that is not an object was read");
  assert(!parseNotesFile(JSON.stringify({ schema_version: 2, notes: [] })).ok, "an unknown schema version was read");
  assert(!parseNotesFile(JSON.stringify({ schema_version: 1, notes: [], other: 1 })).ok, "a notes file with an unknown field was read");

  // A posted point has exactly the expected fields.
  const point = { type: COMMENT_MESSAGE, selector: "main > button", text: "Save", x: 0.1, y: 0.9 };
  assert(isCommentPoint(point), "a well-formed point was refused");
  assert(!isCommentPoint({ ...point, extra: 1 }) && !isCommentPoint({ ...point, type: "other" }) && !isCommentPoint({ ...point, x: -0.1 }) && !isCommentPoint({ ...point, selector: "" }) && !isCommentPoint(null) && !isCommentPoint("text") && !isCommentPoint([point]), "a malformed point was accepted");

  // Merging the console's edits into notes an agent changed meanwhile.
  const base = [sampleNote({ id: "a" }), sampleNote({ id: "b" }), sampleNote({ id: "c" }), sampleNote({ id: "d" })];
  const mine = [sampleNote({ id: "a", comment: "Edited here" }), sampleNote({ id: "c" }), sampleNote({ id: "d" }), sampleNote({ id: "e", comment: "Added here" })];
  const theirs = [sampleNote({ id: "a", status: "done" }), sampleNote({ id: "b" }), sampleNote({ id: "c", status: "done" }), sampleNote({ id: "f", comment: "Added by an agent" })];
  const merged = mergeNotes(base, mine, theirs);
  const byId = new Map(merged.map((note) => [note.id, note]));
  assert(JSON.stringify(merged.map((note) => note.id)) === JSON.stringify(["a", "c", "f", "e"]), `merge kept the wrong notes: ${merged.map((note) => note.id).join(",")}`);
  assert(byId.get("a")?.comment === "Edited here" && byId.get("a")?.status === "done" && byId.get("c")?.status === "done" && byId.get("f")?.comment === "Added by an agent", `merge took the wrong side of a note: ${JSON.stringify(merged)}`);
  const both = mergeNotes([sampleNote({ id: "a" })], [sampleNote({ id: "a", status: "done", comment: "Mine" })], [sampleNote({ id: "a", comment: "Theirs" })]);
  assert(both.length === 1 && both[0].comment === "Mine" && both[0].status === "done", "a field changed on both sides did not take the console's value");
  assert(JSON.stringify(mergeNotes(base, base, base)) === JSON.stringify(base), "merging without changes changed the notes");

  // The comment script goes first in the head, and cannot be ended early by the origin.
  assert(injectCommentScript("<!doctype html><html><head><title>x</title></head></html>", "S").startsWith('<!doctype html><html><head><script data-agent-atlas="comment-mode">S</script><title>'), "the comment script is not first in the head");
  assert(injectCommentScript("<p>bare</p>", "S") === '<script data-agent-atlas="comment-mode">S</script><p>bare</p>', "a bare fragment did not get the script first");
  assert(injectCommentScript("<!DOCTYPE html><p>x</p>", "S").startsWith('<!DOCTYPE html><script data-agent-atlas'), "a document without head or html did not get the script after its doctype");
  const script = commentScript("http://127.0.0.1:8123</script><script>alert(1)");
  assert(!script.includes("</script>") && script.includes('"http://127.0.0.1:8123\\u003c/script>'), "the console origin can end the comment script");
  assert(script.includes("event.source !== window.parent") && script.includes(", target)") && !script.includes('"*"'), "the comment script listens to or posts to more than the console");
  commentClickChecks();

  const root = mkdtempSync(join(tmpdir(), "ci-prototypes-"));
  try {
    const repo = join(root, "app");
    writeRel(repo, "prototype/flow.html", FLOW_HTML);
    writeRel(repo, "prototype/notes.md", "# Notes\n");
    writeRel(repo, "prototype/plain.txt", "not a page\n");
    writeRel(root, "secret.html", "<p>outside the repo</p>\n");
    symlinkSync(join(root, "secret.html"), join(repo, "prototype", "escape.html"));
    symlinkSync(join(repo, "prototype", "flow.html"), join(repo, "prototype", "alias.html"));
    mkdirSync(join(repo, "prototype", "folder.html"));

    const listed = prototypesAt(repo, "app");
    const body = listed.body as { prototypes: Array<{ name: string; title?: string; question?: string }>; skipped: number; notes: unknown[]; base: string };
    assert(listed.status === 200 && JSON.stringify(body.prototypes.map((item) => item.name)) === JSON.stringify(["alias", "flow"]) && body.skipped === 2, `the prototype list is wrong: ${JSON.stringify(body)}`);
    const flow = body.prototypes.find((item) => item.name === "flow");
    assert(flow?.title === "Save flow" && flow.question === "Which save button do people find first?", "a prototype's title or question was not read");
    assert(body.notes.length === 0 && body.base === "", "a missing notes.json did not read as no notes");

    const PROTOTYPE_CSP = `${PROTOTYPE_SANDBOX}; frame-ancestors 'self' http://127.0.0.1:8123`;
    const served = prototypePageAt(repo, "flow", "http://127.0.0.1:8123");
    assert(served.status === 200 && served.type.startsWith("text/html") && served.headers["Content-Security-Policy"] === PROTOTYPE_CSP, `a prototype was not served as sandboxed HTML: ${served.headers["Content-Security-Policy"]}`);
    assert(prototypeHeaders("http://[::1]:8123")["Content-Security-Policy"] === `${PROTOTYPE_SANDBOX}; frame-ancestors 'self'` && prototypeHeaders("http://Localhost:80")["Content-Security-Policy"].endsWith("'self' http://localhost:80"), "the framing origins are wrong");
    assert(prototypeHeaders("http://evil.test; script-src *")["Content-Security-Policy"] === `${PROTOTYPE_SANDBOX}; frame-ancestors 'self'`, "a host header could add CSP directives");
    assert(served.body.includes('<script data-agent-atlas="comment-mode">') && served.body.includes("<title>Save flow</title>") && served.body.includes('"http://127.0.0.1:8123"'), "the served prototype lost its content or the comment script");
    assert(prototypePageAt(repo, "alias", "http://127.0.0.1:8123").status === 200, "a link to another prototype was refused");
    assert(served.headers["X-DNS-Prefetch-Control"] === "off" && served.headers["Referrer-Policy"] === "no-referrer", "a prototype may prefetch DNS or send a referrer");
    // A prototype loads in a frame only: as a page of its own it could navigate anywhere.
    for (const dest of ["iframe", "frame"]) assert(prototypePageAt(repo, "flow", "http://127.0.0.1:8123", dest).status === 200, `a prototype was refused to a ${dest}`);
    for (const dest of ["document", "embed", "object", "empty", "script", ""]) {
      const page = prototypePageAt(repo, "flow", "http://127.0.0.1:8123", dest);
      assert(page.status === 403 && page.body === "A prototype opens only in the console, under Coverage\n" && page.headers["Content-Security-Policy"] === PROTOTYPE_CSP, `a prototype was served to ${JSON.stringify(dest)}`);
    }
    for (const [name, status] of [["escape", 403], ["folder", 404], ["plain", 404], ["notes", 404], ["missing", 404], ["../secret", 400], ["flow.html", 400], ["", 400], [".hidden", 400], ["a/b", 400], [7, 400]] as const) {
      const page = prototypePageAt(repo, name, "http://127.0.0.1:8123");
      assert(page.status === status && !page.body.includes("outside the repo") && page.headers["Content-Security-Policy"] === PROTOTYPE_CSP, `prototype ${JSON.stringify(name)} answered ${page.status}, not ${status}`);
    }

    // A prototype folder that is a link out of the repository is refused as a whole.
    const linked = join(root, "linked");
    mkdirSync(linked);
    writeRel(root, "elsewhere/flow.html", FLOW_HTML);
    symlinkSync(join(root, "elsewhere"), join(linked, "prototype"));
    assert(prototypesAt(linked, "linked").status === 403 && prototypePageAt(linked, "flow", "http://127.0.0.1:8123").status === 403, "a prototype folder outside the repo was served");
    assert(saveNotesAt(linked, [sampleNote()], "").status === 403 && !existsSync(join(root, "elsewhere", "notes.json")), "notes were written through a prototype folder outside the repo");
    // .git is Git's: a prototype folder, or a prototype, that leads into it is refused.
    const history = join(root, "history");
    writeRel(history, ".git/mock/flow.html", FLOW_HTML);
    symlinkSync(join(".git", "mock"), join(history, "prototype"));
    const refusedFolder = prototypesAt(history, "history");
    assert(refusedFolder.status === 403 && refusedFolder.body.message === "prototype/ leads into .git" && prototypePageAt(history, "flow", "http://127.0.0.1:8123").status === 403, `a prototype folder in .git was served: ${JSON.stringify(refusedFolder)}`);
    assert(saveNotesAt(history, [sampleNote()], "").status === 403 && !existsSync(join(history, ".git", "mock", "notes.json")), "notes were written into .git");
    const nested = join(root, "nested");
    writeRel(nested, "prototype/.git/kept.html", FLOW_HTML);
    symlinkSync(join(".git", "kept.html"), join(nested, "prototype", "shown.html"));
    assert(prototypePageAt(nested, "shown", "http://127.0.0.1:8123").body === "prototype/shown.html leads into .git\n" && (prototypesAt(nested, "nested").body as { skipped: number }).skipped === 1, "a prototype in a .git folder was served");

    const bare = join(root, "bare");
    mkdirSync(bare);
    const none = prototypesAt(bare, "bare");
    assert(none.status === 200 && (none.body as { folder: boolean }).folder === false && saveNotesAt(bare, [sampleNote()], "").status === 404, "a repo without prototype/ was not reported as such");

    // Saving notes: validated, compare-and-swap on the file's hash, never through a link.
    const notesPath = join(repo, "prototype", "notes.json");
    assert(saveNotesAt(repo, [sampleNote({ status: "later" })], "").status === 400 && !existsSync(notesPath), "invalid notes were written");
    assert(saveNotesAt(repo, [sampleNote()], 5).status === 400, "a base that is not text was accepted");
    const first = saveNotesAt(repo, [sampleNote()], "");
    const written = readFileSync(notesPath, "utf8");
    assert(first.status === 200 && written === serializeNotes([sampleNote()]) && first.body.base === createHash("sha256").update(written).digest("hex"), `the first save is wrong: ${JSON.stringify(first.body)}`);
    assert((prototypesAt(repo, "app").body as { base: string }).base === first.body.base, "the listed base differs from the saved one");
    const stale = saveNotesAt(repo, [sampleNote(), sampleNote({ id: "n2" })], "");
    assert(stale.status === 409 && readFileSync(notesPath, "utf8") === written, "a save from a stale base overwrote the notes");
    const second = saveNotesAt(repo, [sampleNote({ status: "done" })], first.body.base);
    assert(second.status === 200 && parseNotesFile(readFileSync(notesPath, "utf8")).ok, "a save from the current base was refused");
    assert(!readdirSync(join(repo, "prototype")).some((entry) => entry.endsWith(".tmp")), "a save left a temporary file behind");

    writeFileSync(notesPath, "{ not json");
    const broken = prototypesAt(repo, "app").body as { issue?: string; base: string };
    assert(broken.issue?.includes("not valid") && saveNotesAt(repo, [sampleNote()], broken.base).status === 409 && readFileSync(notesPath, "utf8") === "{ not json", "an invalid notes.json was overwritten");
    rmSync(notesPath);
    writeRel(root, "outside-notes.json", serializeNotes([]));
    symlinkSync(join(root, "outside-notes.json"), notesPath);
    const viaLink = prototypesAt(repo, "app").body as { issue?: string; base: string };
    assert(viaLink.issue?.includes("link") && saveNotesAt(repo, [sampleNote()], viaLink.base).status === 409 && readFileSync(join(root, "outside-notes.json"), "utf8") === serializeNotes([]), "notes were written through a link");

    unreadableChecks(root, PROTOTYPE_CSP);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
