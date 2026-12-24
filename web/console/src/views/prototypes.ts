// Prototype notes, on the Spec screen's Coverage tab: the repository's prototype/<name>.html
// mocks in a sandboxed frame, with click-to-comment notes saved to prototype/notes.json for an
// agent to apply.
//
// The frame runs someone else's HTML and script, so its sandbox allows scripts and nothing
// else: it has an opaque origin and cannot read this page or the console's token. The
// server's headers refuse every fetch and embed, and this page allows frames from its own
// server only, so the prototype cannot navigate its frame to another site either. No header
// controls WebRTC or connection hints such as preconnect, so a prototype's script could still
// reach a host it names that way. The server never serves a prototype as a page of its own. In comment mode the server's script in the frame
// posts the clicked element; the console takes a message only from that frame's window and
// only in the expected shape.

import { confirmDialog, copy, emptyState, h, keepFocus, mount, pill, toast, type Child } from "../dom.ts";
import { ApiError, act, get } from "../api.ts";
import { refreshDots, store, track } from "../store.ts";
import { loadStatus, peekStatus } from "../status.ts";
import { COMMENT_MODE_MESSAGE, NOTE_LIMITS, NOTES_FILE, isCommentPoint, mergeNotes, validateNotes, type CommentPoint, type PrototypeNote } from "../../../../src/prototype-notes.ts";
import { specHref } from "./spec-common.ts";
import { framedBy, holdsUnsaved, reloadFrame } from "../hub.ts";

type PrototypeEntry = { name: string; file: string; bytes: number; modified: string; title?: string; question?: string };
type PrototypesPayload = { status: string; repo: string; folder: boolean; prototypes: PrototypeEntry[]; skipped: number; notes: PrototypeNote[]; base: string; issue?: string };
type NotesSaved = { kind: string; status: string; message?: string; base: string; count: number };

/** The notes of one repository: as the file held them, and as edited here. */
type Working = { loaded: PrototypeNote[]; notes: PrototypeNote[]; base: string; issue?: string };

const working = new Map<string, Working>();
let commentMode = false;
/** A clicked point waiting for its comment, with what has been typed for it so far. */
let pending: { repo: string; prototype: string; point: CommentPoint; draft: string } | null = null;

/**
 * The notes being edited, by repository and note id, with what has been typed for each. They
 * live here rather than in the tab, so a redraw or a rebuilt screen reopens each editor with
 * its text. `focus` asks the next editor built for the note to take focus: it was just opened.
 */
type NoteEdit = { repo: string; id: string; draft: string; focus: boolean };
const edits = new Map<string, NoteEdit>();
/** Which note an editor's textarea belongs to, so a redraw can give focus back to its successor. */
const editorOf = new WeakMap<Element, string>();

function editKey(repo: string, id: string): string {
  return `${repo}\u0000${id}`;
}

holdsUnsaved(() => edits.size > 0 || Boolean(pending?.draft.trim()) || [...working.values()].some((state) => !same(state.notes, state.loaded)));

/** A frame the tab built and what to do with a point from it. */
type FrameTarget = { frame: HTMLIFrameElement; onPoint: (point: CommentPoint) => void };
/**
 * The frames built so far. A render that a newer one replaced before it was mounted (another
 * repository picked, or the same one drawn again) leaves a frame that never reaches the page,
 * so no other drawing can take the messages of the frame on screen.
 */
const frames = new Set<FrameTarget>();
let listening = false;

function onMessage(event: MessageEvent): void {
  let target: FrameTarget | undefined;
  for (const item of frames) {
    if (!item.frame.isConnected) frames.delete(item);
    else if (event.source !== null && event.source === item.frame.contentWindow) target = item;
  }
  // Only a frame on screen, the one that posted, which has an opaque origin, and only a well-formed point.
  if (!target || event.origin !== "null" || !commentMode || !isCommentPoint(event.data)) return;
  const { selector, text, x, y } = event.data;
  target.onPoint({ selector, text, x, y });
}

/**
 * Keep a new frame and drop every frame that is not on the page. The notes are mounted in the
 * same run of microtasks that built them (the notes, then the Coverage tab, then the Spec
 * screen, then the view's mount), so no others can be built in between: a frame off the page
 * here has left it for good, and the registry holds at most the frame on screen and the one
 * about to be mounted.
 */
function register(target: FrameTarget): void {
  for (const item of frames) if (!item.frame.isConnected) frames.delete(item);
  frames.add(target);
}

/**
 * Focus a textarea once it is on the page, with the caret where it was. A redraw inside the
 * notes mounts it at once; a rebuilt screen is mounted just after the notes are built.
 */
function focusWhenShown(area: HTMLTextAreaElement, caret?: readonly [number, number]): void {
  const focus = (): boolean => {
    if (!area.isConnected) return false;
    area.focus({ preventScroll: true });
    if (caret) area.setSelectionRange(caret[0], caret[1]);
    return true;
  };
  queueMicrotask(() => {
    if (!focus()) window.setTimeout(focus, 0);
  });
}

function clone(notes: ReadonlyArray<PrototypeNote>): PrototypeNote[] {
  return notes.map((note) => ({ ...note }));
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The working copy for a repository: unsaved edits stay; otherwise the file's notes. */
function workingFor(repo: string, payload: PrototypesPayload): Working {
  const held = working.get(repo);
  if (held && !same(held.notes, held.loaded)) {
    held.issue = payload.issue;
    return held;
  }
  const fresh: Working = { loaded: clone(payload.notes), notes: clone(payload.notes), base: payload.base, issue: payload.issue };
  working.set(repo, fresh);
  return fresh;
}

function changes(state: Working): { added: number; changed: number; removed: number } {
  const before = new Map(state.loaded.map((note) => [note.id, note]));
  const now = new Set(state.notes.map((note) => note.id));
  let added = 0;
  let changed = 0;
  for (const note of state.notes) {
    const old = before.get(note.id);
    if (!old) added += 1;
    else if (!same(old, note)) changed += 1;
  }
  const removed = state.loaded.filter((note) => !now.has(note.id)).length;
  return { added, changed, removed };
}

function noteId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `n${Date.now().toString(36)}${[...bytes].map((byte) => byte.toString(36).padStart(2, "0")).join("").slice(0, 8)}`;
}

function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The prompt that hands a prototype's open notes to an agent. */
export function notesPrompt(name: string, open: number): string {
  return [
    `Apply the open review notes to the prototype prototype/${name}.html.`,
    `1. Read ${NOTES_FILE}. Each note names its prototype, the clicked element (a CSS selector and up to 120 characters of its text), where the click was (x and y as fractions of the frame's width and height) and a comment saying what to change.`,
    `2. For each note with "prototype": "${name}" and "status": "open" (${open} now), make the change in prototype/${name}.html.`,
    `3. After each change, set that note's "status" to "done" in ${NOTES_FILE}. Keep its other fields and every other note as they are, and keep the file valid JSON with "schema_version": 1.`,
    "4. Change nothing outside prototype/. The prototype stays one self-contained HTML file that loads nothing from the network.",
    "5. When you are done, list each note id with what you changed, then stop for my review.",
  ].join("\n");
}

/** The frame's address names this console as the one its comment script posts to, which Hub mode needs. */
function frameUrl(repo: string, name: string): string {
  return framedBy(`/api/console/prototype?repo=${encodeURIComponent(repo)}&name=${encodeURIComponent(name)}`);
}

/** The prototype notes of `repo`, the repository the Spec screen shows; `params` is the screen's hash query. */
export async function prototypesLens(repo: string, params: URLSearchParams): Promise<HTMLElement> {
  const payload = await get<PrototypesPayload>(`/api/console/prototypes?repo=${encodeURIComponent(repo)}`);
  if (!listening) {
    window.addEventListener("message", onMessage);
    listening = true;
  }
  if (!payload.folder || !payload.prototypes.length) {
    return h(
      "div",
      { class: "prototypes" },
      emptyState(
        payload.folder ? "No prototypes yet" : "No prototype/ folder",
        h("span", null, "The prototype skill writes one self-contained ", h("code", null, "prototype/<flow>.html"), " per question; Prototype notes shows them and collects notes on them."),
      ),
      payload.skipped ? h("p", { class: "muted small" }, `${payload.skipped} file${payload.skipped === 1 ? " is" : "s are"} not shown: names use letters, digits, - and _, links must stay in prototype/ and files over 5 MB are skipped.`) : null,
    );
  }

  const state = workingFor(repo, payload);
  const selected = payload.prototypes.find((item) => item.name === params.get("proto")) ?? payload.prototypes[0];
  const name = selected.name;
  const link = (target: string) => specHref({ spec: params.get("spec") ?? undefined, tab: "coverage", proto: target });

  const frame = h("iframe", { sandbox: "allow-scripts", referrerpolicy: "no-referrer", class: "proto-frame", title: `Prototype ${selected.title ?? name}` }) as HTMLIFrameElement;
  const stage = h("div", { class: "proto-stage" }, frame);
  const markers = h("div", { class: "proto-markers" });
  stage.appendChild(markers);
  const composer = h("div", { class: "proto-composer-slot" });
  const notesList = h("div", { class: "proto-notes" });
  // The footer takes focus when a save or a discard leaves the button that had it disabled.
  const footer = h("div", { class: "proto-save", tabindex: "-1" });
  const picker = h("nav", { class: "proto-picker", "aria-label": "Prototypes" });
  /** What had focus when the last draw began: the editor that had it takes it back. */
  let focusedAtDraw: Element | null = null;

  const postMode = () => frame.contentWindow?.postMessage({ type: COMMENT_MODE_MESSAGE, on: commentMode }, "*");
  frame.addEventListener("load", postMode);
  frame.src = frameUrl(repo, name);

  // A toggle: its name stays "Comment mode" and aria-pressed carries the state.
  const modeState = h("span", { class: "mode-state", "aria-hidden": "true" });
  const modeButton = h("button", { class: "secondary-button", type: "button" }, "Comment mode", modeState) as HTMLButtonElement;
  const hint = h("p", { class: "muted small" });
  const showMode = () => {
    modeButton.setAttribute("aria-pressed", commentMode ? "true" : "false");
    modeState.textContent = commentMode ? "on" : "off";
    stage.classList.toggle("commenting", commentMode);
    hint.textContent = commentMode
      ? "Click any element in the prototype, or focus it and press Enter, to note what should change there. Clicks do not reach the prototype while comment mode is on."
      : "The prototype runs in a sandbox with its own scripts and no access to this console. It cannot fetch, embed or open pages from the network, though browser features no header controls, such as WebRTC, could still let its script reach a host it names. Turn on comment mode to note changes.";
  };
  modeButton.addEventListener("click", () => {
    commentMode = !commentMode;
    if (!commentMode && pending) pending = null;
    showMode();
    postMode();
    draw();
  });
  showMode();

  const visible = () => state.notes.filter((note) => note.prototype === name);

  const focusNote = (id: string) => {
    const item = notesList.querySelector<HTMLElement>(`[data-note="${CSS.escape(id)}"]`);
    item?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    item?.focus({ preventScroll: true });
  };

  const drawMarkers = () => {
    const items: Child[] = visible().map((note, index) =>
      h("button", {
        class: `proto-marker${note.status === "done" ? " done" : ""}`,
        type: "button",
        style: `left: ${(note.x * 100).toFixed(2)}%; top: ${(note.y * 100).toFixed(2)}%`,
        "aria-label": `Note ${index + 1}${note.status === "done" ? " (done)" : ""}: ${note.comment.slice(0, 80)}`,
        title: note.comment.slice(0, 200),
        onclick: () => focusNote(note.id),
      }, String(index + 1)),
    );
    if (pending && pending.repo === repo && pending.prototype === name) {
      items.push(h("span", { class: "proto-marker new", style: `left: ${(pending.point.x * 100).toFixed(2)}%; top: ${(pending.point.y * 100).toFixed(2)}%`, "aria-hidden": "true" }, "+"));
    }
    mount(markers, items);
  };

  const drawComposer = () => {
    if (!pending || pending.repo !== repo || pending.prototype !== name) {
      mount(composer);
      return;
    }
    const waiting = pending;
    const point = waiting.point;
    const area = h("textarea", { class: "proto-comment", rows: "3", maxlength: String(NOTE_LIMITS.comment), placeholder: "What should change here?", "aria-label": "What should change here?", oninput: () => { waiting.draft = area.value; } }, waiting.draft) as HTMLTextAreaElement;
    const add = () => {
      const comment = area.value.trim();
      if (!comment) {
        area.focus();
        return toast("Write what should change first", "muted");
      }
      state.notes.push({ id: noteId(), prototype: name, selector: point.selector, text: point.text, x: point.x, y: point.y, comment, status: "open", created_at: new Date().toISOString() });
      pending = null;
      draw();
    };
    area.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        add();
      }
    });
    mount(
      composer,
      h(
        "div",
        { class: "proto-composer", role: "group", "aria-label": "New note" },
        h("p", { class: "small" }, "New note on ", h("code", null, point.selector), point.text ? h("span", { class: "muted" }, ` “${point.text}”`) : null),
        area,
        h("div", { class: "row" },
          h("button", { class: "secondary-button", type: "button", onclick: () => { pending = null; draw(); } }, "Cancel"),
          h("button", { class: "primary-button", type: "button", onclick: add }, "Add note")),
      ),
    );
    area.focus({ preventScroll: true });
  };

  const noteItem = (note: PrototypeNote, index: number): HTMLElement => {
    const update = (next: Partial<PrototypeNote>) => {
      const at = state.notes.findIndex((item) => item.id === note.id);
      if (at >= 0) state.notes[at] = { ...state.notes[at], ...next };
      draw();
    };
    const remove = () => {
      state.notes = state.notes.filter((item) => item.id !== note.id);
      draw();
    };
    const key = editKey(repo, note.id);
    const edit = edits.get(key);
    if (edit) {
      // The editor is built from its draft, so a redraw keeps what was typed. It takes focus when
      // just opened, or back when its predecessor had it, and never from the note composer.
      const before = focusedAtDraw as HTMLTextAreaElement | null;
      const had = before !== null && editorOf.get(before) === key;
      const area = h("textarea", { class: "proto-comment", rows: "3", maxlength: String(NOTE_LIMITS.comment), "aria-label": `Comment of note ${index + 1}`, oninput: () => { edit.draft = area.value; } }, edit.draft) as HTMLTextAreaElement;
      editorOf.set(area, key);
      if (had && before) focusWhenShown(area, [before.selectionStart, before.selectionEnd]);
      else if (edit.focus) focusWhenShown(area);
      edit.focus = false;
      return h(
        "li",
        { class: "proto-note editing", "data-note": note.id, tabindex: "-1" },
        h("span", { class: "proto-num", "aria-hidden": "true" }, String(index + 1)),
        h("div", { class: "proto-note-body" },
          area,
          h("div", { class: "row" },
            h("button", { class: "secondary-button", type: "button", onclick: () => { edits.delete(key); draw(); } }, "Cancel"),
            h("button", { class: "primary-button", type: "button", onclick: () => { const comment = area.value.trim(); if (!comment) return toast("A note needs a comment; delete it instead", "muted"); edits.delete(key); update({ comment }); } }, "Done"))),
      );
    }
    return h(
      "li",
      { class: `proto-note${note.status === "done" ? " done" : ""}`, "data-note": note.id, tabindex: "-1" },
      h("span", { class: "proto-num", "aria-hidden": "true" }, String(index + 1)),
      h(
        "div",
        { class: "proto-note-body" },
        h("div", { class: "row wrap" }, h("strong", { class: "sr-only" }, `Note ${index + 1}`), pill(note.status === "done" ? "done" : "open", note.status === "done" ? "ok" : "info"), h("small", { class: "mono" }, note.selector)),
        h("p", null, note.comment),
        note.text ? h("small", null, `Clicked text: “${note.text}”`) : null,
        h("div", { class: "row wrap" },
          h("button", { class: "link-button", type: "button", onclick: () => { edits.set(key, { repo, id: note.id, draft: note.comment, focus: true }); draw(); } }, "Edit"),
          h("button", { class: "link-button", type: "button", onclick: () => update({ status: note.status === "done" ? "open" : "done" }) }, note.status === "done" ? "Reopen" : "Mark done"),
          h("button", { class: "link-button", type: "button", onclick: remove }, "Delete")),
      ),
    );
  };

  const save = async () => {
    const checked = validateNotes(state.notes);
    if (!checked.ok) return toast(`These notes cannot be saved: ${checked.message}`, "error");
    const counts = changes(state);
    const ok = await confirmDialog(
      "Save the notes?",
      h("p", null, "Writes ", h("code", null, NOTES_FILE), " in ", h("strong", null, store.repos.find((item) => item.id === repo)?.name ?? "the repository"), `: ${counts.added} added, ${counts.changed} changed, ${counts.removed} removed. An agent applies the open ones from there.`),
      "Save notes",
    );
    if (!ok) return;
    let saved = false;
    try {
      const result = await track("Save prototype notes", () => act<NotesSaved>("prototype-notes", { repo, notes: state.notes, base: state.base }), undefined, repo);
      state.loaded = clone(state.notes);
      state.base = result.base;
      saved = true;
      toast(result.message ?? "Saved the notes", "ok");
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        // The file changed on disk (an agent marked notes done, or another tab saved): merge by id.
        try {
          const fresh = await get<PrototypesPayload>(`/api/console/prototypes?repo=${encodeURIComponent(repo)}`);
          state.issue = fresh.issue;
          if (!fresh.issue) {
            state.notes = mergeNotes(state.loaded, state.notes, fresh.notes);
            state.loaded = clone(fresh.notes);
            state.base = fresh.base;
            toast(`${NOTES_FILE} changed on disk. Your edits are merged into it; check them and save again.`, "warn");
          } else {
            toast(fresh.issue, "error");
          }
        } catch (reload) {
          toast(reload instanceof Error ? reload.message : String(reload), "error");
        }
      } else {
        toast(error instanceof Error ? error.message : String(error), "error");
      }
    }
    draw();
    if (saved) {
      // The counts of open and done notes are part of the repository's status, which track() has
      // forgotten: ask again, so the screen repaints them where they are and the left column its
      // dot. Drawing the screen again would reload the prototype in its frame.
      loadStatus(repo).catch(() => undefined);
      refreshDots();
    }
  };

  const drawFooter = () => {
    const counts = changes(state);
    const unsaved = counts.added + counts.changed + counts.removed;
    const open = state.loaded.filter((note) => note.prototype === name && note.status === "open").length;
    const prompt = notesPrompt(name, open);
    const copyButton = h("button", {
      class: "secondary-button",
      type: "button",
      disabled: unsaved > 0 || open === 0,
      title: unsaved ? "Save the notes first: an agent reads the file" : open ? undefined : "No open notes on this prototype in the file",
      onclick: () => copy(prompt, copyButton),
    }, "Copy prompt");
    const discard = h("button", { class: "secondary-button", type: "button", disabled: !unsaved, onclick: async () => {
      if (!(await confirmDialog("Discard unsaved notes?", h("p", null, `${unsaved} unsaved change${unsaved === 1 ? "" : "s"} to the notes are dropped.`), "Discard", "danger"))) return;
      state.notes = clone(state.loaded);
      for (const [key, edit] of edits) if (edit.repo === repo) edits.delete(key);
      draw();
    } }, "Discard");
    const readOnly = peekStatus(repo)?.read_only;
    keepFocus(footer, () => mount(
      footer,
      readOnly ? h("p", { class: "rule-notice tone-warn" }, readOnly) : null,
      state.issue ? h("p", { class: "rule-notice tone-warn", role: "alert" }, state.issue) : null,
      h("div", { class: "proto-save-bar" },
        h("span", { class: "muted small", "aria-live": "polite" }, unsaved ? `${unsaved} unsaved change${unsaved === 1 ? "" : "s"} · ${counts.added} added, ${counts.changed} changed, ${counts.removed} removed` : `Saved in ${NOTES_FILE}`),
        h("div", { class: "row wrap" }, discard, h("button", { class: "primary-button", type: "button", disabled: !unsaved || Boolean(state.issue) || readOnly !== undefined, onclick: () => void save() }, "Save notes"), copyButton)),
    ));
  };

  const drawNotes = () => {
    const notes = visible();
    const open = notes.filter((note) => note.status === "open").length;
    mount(
      notesList,
      h("header", { class: "row wrap" }, h("h3", null, `Notes on ${name}`), h("span", { class: "muted small" }, `${notes.length} note${notes.length === 1 ? "" : "s"}, ${open} open`)),
      notes.length
        ? h("ol", { class: "proto-note-list" }, notes.map(noteItem))
        : h("p", { class: "muted small" }, "Turn on comment mode and click the prototype where something should change."),
    );
  };

  const drawPicker = () => {
    mount(
      picker,
      payload.prototypes.map((item) => {
        const open = state.notes.filter((note) => note.prototype === item.name && note.status === "open").length;
        return h("a", { class: `chip${item.name === name ? " active" : ""}`, href: link(item.name), "aria-current": item.name === name ? "page" : undefined }, item.name, open ? h("span", { class: "count", "aria-label": `${open} open notes` }, String(open)) : null);
      }),
    );
  };

  function draw(): void {
    focusedAtDraw = document.activeElement;
    // An editor whose note is gone (deleted on disk and dropped by a merge, say) goes with it.
    const ids = new Set(state.notes.map((note) => note.id));
    for (const [key, edit] of edits) if (edit.repo === repo && !ids.has(edit.id)) edits.delete(key);
    drawPicker();
    drawMarkers();
    drawComposer();
    drawNotes();
    drawFooter();
  }

  register({
    frame,
    onPoint: (point) => {
      // A new click moves the note being written; its text stays.
      pending = { repo, prototype: name, point, draft: pending?.repo === repo && pending.prototype === name ? pending.draft : "" };
      draw();
    },
  });
  draw();

  return h(
    "div",
    { class: "prototypes" },
    picker,
    h(
      "header",
      { class: "proto-head" },
      h("div", null, h("h3", null, selected.title ?? name), selected.question ? h("p", { class: "muted" }, selected.question) : null, h("small", { class: "mono" }, `${selected.file} · ${size(selected.bytes)} · changed ${new Date(selected.modified).toLocaleString()}`)),
      h(
        "div",
        { class: "row wrap" },
        modeButton,
        // No "open in a tab": a prototype on a page of its own could navigate that page anywhere.
        h("button", { class: "secondary-button", type: "button", onclick: () => reloadFrame(() => { frame.src = frameUrl(repo, name); }) }, "Reload"),
      ),
    ),
    hint,
    stage,
    composer,
    notesList,
    footer,
    payload.skipped ? h("p", { class: "muted small" }, `${payload.skipped} file${payload.skipped === 1 ? " is" : "s are"} not shown: names use letters, digits, - and _, links must stay in prototype/ and files over 5 MB are skipped.`) : null,
  );
}
