import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { COMMENT_MESSAGE, NOTE_LIMITS, isCommentPoint, mergeNotes, parseNotesFile, serializeNotes, validateNotes, type PrototypeNote } from "./prototype-notes.ts";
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
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
