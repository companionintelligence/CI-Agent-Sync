// Prototypes: the single-file `prototype/<name>.html` mocks that the prototype skill writes,
// served to the console's prototype notes (a spec's Coverage tab) inside a sandbox, and the
// click-to-comment notes saved beside them in prototype/notes.json for an agent to apply.
//
// A prototype is someone else's HTML and script, so it never runs with the console's origin:
// the response carries a CSP sandbox (scripts only, an opaque origin) that refuses every fetch
// and embed, and carries no token. The console frames it with sandbox="allow-scripts" as well,
// and its own pages allow frames from this server only (frame-src 'self'), so the prototype
// cannot navigate its frame to another site. It is never served as a page of its own, where it
// could. Browser features no header controls (WebRTC, connection hints such as preconnect)
// remain a way for its script to reach a host it names.
//
// Errors name files relative to the repository: the browser never sees a path of this machine.

import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { realPathWithin } from "./core.ts";
import { readOnlyReason, repoPath } from "./console-api.ts";
import { COMMENT_MESSAGE, COMMENT_MODE_MESSAGE, NOTES_FILE, PROTOTYPE_NAME, parseNotesFile, serializeNotes, validateNotes, type PrototypeNote } from "./prototype-notes.ts";
import { insideGit, misplaced } from "./repo-paths.ts";

/** Scripts in an opaque origin, inline script and style only, nothing from the network. */
export const PROTOTYPE_SANDBOX = "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:";

/**
 * The prototype's headers. Only this server's pages may frame it: 'self' is the response URL's
 * origin, and the console's origin is named as well for an engine that would compare 'self'
 * with the sandbox's opaque origin (an IPv6 literal cannot be named in CSP, so it is left out).
 */
export function prototypeHeaders(consoleOrigin: string): Record<string, string> {
  const named = /^http:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/u.test(consoleOrigin) ? ` ${consoleOrigin.toLowerCase()}` : "";
  // DNS prefetching is on by default for http pages and no CSP directive covers it.
  return { "Content-Security-Policy": `${PROTOTYPE_SANDBOX}; frame-ancestors 'self'${named}`, "X-Frame-Options": "SAMEORIGIN", "Referrer-Policy": "no-referrer", "X-DNS-Prefetch-Control": "off" };
}

/** Where a prototype may load: a frame. A page of its own could navigate itself anywhere. */
const FRAME_DESTINATIONS = new Set(["iframe", "frame"]);

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,20}$/u.test(code) ? ` (${code})` : "";
}
const MAX_PROTOTYPE_BYTES = 5 * 1024 * 1024;
const MAX_LISTED = 200;

type Reply = { status: number; body: Record<string, unknown> };
type Page = { status: number; type: string; body: string; headers: Record<string, string> };
type Refusal = { status: number; message: string };

export type PrototypeEntry = { name: string; file: string; bytes: number; modified: string; title?: string; question?: string };

const NO_REPO: Refusal = { status: 404, message: "Pick a repository from the workspace list" };

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

/** The real path of the repo's prototype/ folder, which must lie inside the repo and outside .git. */
function prototypeFolder(repo: string): { dir: string } | Refusal {
  const dir = join(repo, "prototype");
  try {
    lstatSync(dir);
  } catch {
    return { status: 404, message: "This repository has no prototype/ folder" };
  }
  try {
    if (!realPathWithin(repo, dir) || realpathSync(dir) === realpathSync(repo)) return { status: 403, message: "prototype/ leads outside the repository" };
    if (misplaced(repo, "prototype") === "git") return { status: 403, message: "prototype/ leads into .git" };
    if (!statSync(dir).isDirectory()) return { status: 404, message: "prototype is not a folder" };
    return { dir: realpathSync(dir) };
  } catch (error) {
    return { status: 403, message: `prototype/ cannot be read${errorCode(error)}` };
  }
}

/** The file `prototype/<name>.html` names, once links are resolved, if it stays inside prototype/. */
function prototypeFile(repo: string, name: unknown): { path: string; name: string; bytes: number; modified: string } | Refusal {
  if (typeof name !== "string" || !PROTOTYPE_NAME.test(name)) return { status: 400, message: "Name a prototype with letters, digits, - and _ (up to 64)" };
  const folder = prototypeFolder(repo);
  if ("status" in folder) return folder;
  const candidate = join(folder.dir, `${name}.html`);
  let real: string;
  try {
    real = realpathSync(candidate);
  } catch {
    return { status: 404, message: `There is no prototype/${name}.html` };
  }
  // A link may lead to another file in prototype/, never anywhere else.
  if (!realPathWithin(folder.dir, real) || real === folder.dir || !real.endsWith(".html")) return { status: 403, message: `prototype/${name}.html leads outside prototype/` };
  if (insideGit(relative(folder.dir, real))) return { status: 403, message: `prototype/${name}.html leads into .git` };
  let stat;
  try {
    stat = statSync(real);
    if (stat.isFile()) accessSync(real, constants.R_OK);
  } catch (error) {
    return { status: 403, message: `prototype/${name}.html cannot be read${errorCode(error)}` };
  }
  if (!stat.isFile()) return { status: 404, message: `prototype/${name}.html is not a file` };
  if (stat.size > MAX_PROTOTYPE_BYTES) return { status: 413, message: `prototype/${name}.html is over ${MAX_PROTOTYPE_BYTES / 1024 / 1024} MB` };
  return { path: real, name, bytes: stat.size, modified: stat.mtime.toISOString() };
}

/** The title and the opening comment (the question the skill puts first), from the file's head. */
function summary(path: string): { title?: string; question?: string } {
  let head = "";
  try {
    head = readFileSync(path, "utf8").slice(0, 8_192);
  } catch {
    return {};
  }
  const clean = (value: string | undefined) => value?.replace(/\s+/gu, " ").trim().slice(0, 200) || undefined;
  const title = clean(/<title[^>]*>([\s\S]*?)<\/title>/iu.exec(head)?.[1]);
  const question = clean(/<!--([\s\S]*?)-->/u.exec(head)?.[1]);
  return { ...(title ? { title } : {}), ...(question ? { question } : {}) };
}

/** The notes in prototype/notes.json, the hash of its bytes ("" when there is no file), or why it cannot be used. */
function readNotes(dir: string): { notes: PrototypeNote[]; base: string; issue?: string } {
  const path = join(dir, "notes.json");
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return { notes: [], base: "" };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return { notes: [], base: "", issue: `${NOTES_FILE} is a link or not a file; the console neither reads nor writes through it` };
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    // Unread notes are never overwritten: the issue blocks a save.
    return { notes: [], base: "", issue: `${NOTES_FILE} cannot be read${errorCode(error)}` };
  }
  const parsed = parseNotesFile(bytes.toString("utf8"));
  return parsed.ok ? { notes: parsed.notes, base: sha256(bytes) } : { notes: [], base: sha256(bytes), issue: `${NOTES_FILE} is not valid: ${parsed.message}` };
}

/** The prototypes of one checkout, with its notes. */
export function prototypesAt(repo: string, id = "self"): Reply {
  const folder = prototypeFolder(repo);
  if ("status" in folder) {
    if (folder.status !== 404) return { status: folder.status, body: { status: "error", message: folder.message } };
    return { status: 200, body: { status: "ok", repo: id, folder: false, prototypes: [], skipped: 0, notes: [], base: "" } };
  }
  const prototypes: PrototypeEntry[] = [];
  let skipped = 0;
  let entries: string[];
  try {
    entries = readdirSync(folder.dir);
  } catch (error) {
    return { status: 403, body: { status: "error", message: `prototype/ cannot be listed${errorCode(error)}` } };
  }
  const names = entries.filter((entry) => entry.endsWith(".html")).sort((a, b) => a.localeCompare(b));
  for (const entry of names) {
    const file = prototypeFile(repo, entry.slice(0, -".html".length));
    if ("status" in file || prototypes.length >= MAX_LISTED) {
      skipped += 1;
      continue;
    }
    prototypes.push({ name: file.name, file: `prototype/${file.name}.html`, bytes: file.bytes, modified: file.modified, ...summary(file.path) });
  }
  const notes = readNotes(folder.dir);
  return { status: 200, body: { status: "ok", repo: id, folder: true, prototypes, skipped, notes: notes.notes, base: notes.base, ...(notes.issue ? { issue: notes.issue } : {}) } };
}

/**
 * The script the server adds to a served prototype. It does nothing until the console turns
 * comment mode on; then a click is not passed to the prototype but posted to the console:
 * a short CSS selector path, up to 120 characters of the element's text and the click as
 * fractions of the viewport. A click from the keyboard (Enter or Space on a focused element)
 * has no pointer position, so it reports the middle of the element. It posts only to the
 * console's own origin.
 */
export function commentScript(consoleOrigin: string): string {
  const target = JSON.stringify(consoleOrigin).replace(/</gu, "\\u003c");
  return `(function () {
  "use strict";
  var target = ${target};
  var on = false;
  function selectorOf(element) {
    var parts = [];
    while (element && element.nodeType === 1 && parts.length < 6) {
      var tag = element.tagName.toLowerCase();
      if (element.id && /^[A-Za-z][A-Za-z0-9_-]{0,40}$/.test(element.id)) { parts.unshift(tag + "#" + element.id); break; }
      var part = tag;
      var classes = (typeof element.className === "string" ? element.className : "").split(/\\s+/).filter(function (name) { return /^[A-Za-z_][A-Za-z0-9_-]{0,40}$/.test(name); }).slice(0, 2);
      if (classes.length) part += "." + classes.join(".");
      var parent = element.parentElement;
      if (parent && tag !== "html" && tag !== "body") {
        var same = Array.prototype.filter.call(parent.children, function (child) { return child.tagName === element.tagName; });
        if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(element) + 1) + ")";
      }
      parts.unshift(part);
      if (tag === "body" || tag === "html") break;
      element = parent;
    }
    return parts.join(" > ").slice(0, 300);
  }
  function clamp(value) { return Math.max(0, Math.min(1, Math.round(value * 10000) / 10000)); }
  window.addEventListener("message", function (event) {
    if (event.source !== window.parent || !event.data || event.data.type !== ${JSON.stringify(COMMENT_MODE_MESSAGE)}) return;
    on = event.data.on === true;
    document.documentElement.style.cursor = on ? "crosshair" : "";
  });
  window.addEventListener("click", function (event) {
    if (!on || window.parent === window) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    var element = event.target && event.target.nodeType === 1 ? event.target : event.target && event.target.parentElement;
    if (!element) return;
    var text = String(element.innerText || element.textContent || "").replace(/[\\u0000-\\u001f\\u007f]+/g, " ").replace(/\\s+/g, " ").trim().slice(0, 120);
    var x = event.clientX;
    var y = event.clientY;
    if (event.detail === 0 || (x === 0 && y === 0)) {
      var box = element.getBoundingClientRect();
      x = box.left + box.width / 2;
      y = box.top + box.height / 2;
    }
    window.parent.postMessage({ type: ${JSON.stringify(COMMENT_MESSAGE)}, selector: selectorOf(element) || element.tagName.toLowerCase(), text: text, x: clamp(x / (window.innerWidth || 1)), y: clamp(y / (window.innerHeight || 1)) }, target);
  }, true);
})();`;
}

/** Put the comment script first in the document's head, after any doctype. */
export function injectCommentScript(html: string, script: string): string {
  const tag = `<script data-agent-atlas="comment-mode">${script}</script>`;
  for (const pattern of [/<head\b[^>]*>/iu, /<html\b[^>]*>/iu, /<!doctype\b[^>]*>/iu]) {
    const match = pattern.exec(html);
    if (match) return html.slice(0, match.index + match[0].length) + tag + html.slice(match.index + match[0].length);
  }
  return tag + html;
}

function plainPage(status: number, message: string, consoleOrigin: string): Page {
  return { status, type: "text/plain; charset=utf-8", body: `${message}\n`, headers: prototypeHeaders(consoleOrigin) };
}

/**
 * GET /api/console/prototype: one prototype as a sandboxed page, for a frame only. `dest` is the
 * request's Sec-Fetch-Dest. Errors are plain text in the same sandbox. Without a console origin
 * (Hub mode, when the frame named no allowed parent) the page gets no comment script.
 */
export function prototypePageAt(repo: string, name: unknown, consoleOrigin: string, dest?: string): Page {
  if (dest !== undefined && !FRAME_DESTINATIONS.has(dest)) return plainPage(403, "A prototype opens only in the console, under Coverage", consoleOrigin);
  const file = prototypeFile(repo, name);
  if ("status" in file) return plainPage(file.status, file.message, consoleOrigin);
  let html: string;
  try {
    html = readFileSync(file.path, "utf8");
  } catch (error) {
    return plainPage(403, `prototype/${file.name}.html cannot be read${errorCode(error)}`, consoleOrigin);
  }
  const body = consoleOrigin ? injectCommentScript(html, commentScript(consoleOrigin)) : html;
  return { status: 200, type: "text/html; charset=utf-8", body, headers: prototypeHeaders(consoleOrigin) };
}

/**
 * Save prototype/notes.json. `base` is the hash of the file the console loaded ("" for none);
 * when it no longer matches, an agent or another tab changed the notes and the save is
 * refused (409). A notes.json that is not valid, or is a link, is never overwritten.
 */
export function saveNotesAt(repo: string, notes: unknown, base: unknown): Reply {
  const refuse = (status: number, message: string): Reply => ({ status, body: { kind: "prototype-notes", status: "error", message } });
  const checked = validateNotes(notes);
  if (!checked.ok) return refuse(400, `Notes refused: ${checked.message}`);
  if (base !== undefined && typeof base !== "string") return refuse(400, "base must be the hash the notes were loaded with");
  const folder = prototypeFolder(repo);
  if ("status" in folder) return refuse(folder.status, folder.message);
  // 403, as for the other saves: a 409 here means the notes changed since they were loaded.
  const readOnly = readOnlyReason(repo, folder.dir);
  if (readOnly) return refuse(403, readOnly);
  const current = readNotes(folder.dir);
  if (current.issue) return refuse(409, `${current.issue}. Fix or remove it first.`);
  if (typeof base === "string" && base !== current.base) return refuse(409, `${NOTES_FILE} changed since the console loaded it. Reload the notes and save again.`);
  const text = serializeNotes(checked.notes);
  const target = join(folder.dir, "notes.json");
  const temporary = join(folder.dir, `.notes.json.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(temporary, text, { encoding: "utf8", flag: "wx" });
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    return refuse(500, `${NOTES_FILE} could not be written${errorCode(error)}`);
  }
  const open = checked.notes.filter((note) => note.status === "open").length;
  return { status: 200, body: { kind: "prototype-notes", status: "ok", message: `Saved ${checked.notes.length} note${checked.notes.length === 1 ? "" : "s"} (${open} open) to ${NOTES_FILE}`, base: sha256(text), count: checked.notes.length } };
}

/** GET /api/console/prototypes, for a repo named by its scan id. */
export function prototypesPayload(id: string | null): Reply {
  const path = repoPath(id);
  return path ? prototypesAt(path, id || "self") : { status: NO_REPO.status, body: { status: "error", message: NO_REPO.message } };
}

/** GET /api/console/prototype, for a repo named by its scan id. */
export function prototypePage(id: string | null, name: unknown, consoleOrigin: string, dest?: string): Page {
  const path = repoPath(id);
  return path ? prototypePageAt(path, name, consoleOrigin, dest) : plainPage(NO_REPO.status, NO_REPO.message, consoleOrigin);
}

/** POST /api/action/prototype-notes. */
export function savePrototypeNotes(id: string | null, notes: unknown, base: unknown): Reply {
  const path = repoPath(id);
  return path ? saveNotesAt(path, notes, base) : { status: NO_REPO.status, body: { status: "error", message: NO_REPO.message } };
}
