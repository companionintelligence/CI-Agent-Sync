// The source editor of Edit source: one spec's whole Markdown. Unsaved text stays when the
// screen redraws or moves elsewhere, together with the file text and hash it started from. When
// the file changed since then (a rule saved on the Rules tab, an agent, another tab), the editor
// says so and shows the file's changes before anything is saved, and a save carries the hash, so
// the server refuses to overwrite a file that changed after the editor loaded it (409). A
// textarea gives its text back with LF line endings whatever the file uses, so the editor
// compares and keeps text that way, and the server writes the file's own line endings back.

import { confirmDialog, copy, h, mount, toast } from "../dom.ts";
import { ApiError, api, type LiterateSpec } from "../api.ts";
import { emit, store, track } from "../store.ts";
import { forgetStatus, peekStatus } from "../status.ts";
import { diffView } from "../diff-view.ts";
import { holdsUnsaved } from "../hub.ts";
import { lineDiff } from "../../../../src/line-diff.ts";

/** Unsaved text, with the file text it started from (LF line endings) and that text's hash. */
type Draft = { text: string; loaded: string; base: string };

/** Drafts by repo and file, so a redraw or a move elsewhere never loses what someone typed. */
const drafts = new Map<string, Draft>();
holdsUnsaved(() => [...drafts.values()].some((draft) => draft.text !== draft.loaded));

function draftKey(repo: string, file: string): string {
  return `${repo}\u0000${file}`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether a spec has unsaved text in the source editor. */
export function hasSourceDraft(repo: string, file: string): boolean {
  return drafts.has(draftKey(repo, file));
}

/** The source editor of one spec in `repo`, the repository the Spec screen shows. */
export async function sourceLens(repo: string, spec: Pick<LiterateSpec, "file">): Promise<HTMLElement> {
  const source = await api.specSource(repo, spec.file);
  // The file's text as the editor holds it: a CRLF file is the same text with LF line endings.
  const loaded = source.content.replace(/\r\n?/gu, "\n");
  const key = draftKey(repo, spec.file);
  // A draft with no edits of its own is nothing to keep, even when the file moved on.
  const held = drafts.get(key);
  if (held && held.text === held.loaded) drafts.delete(key);

  const stale = (): boolean => {
    const draft = drafts.get(key);
    return draft !== undefined && draft.base !== source.base;
  };
  // Where nothing can be written, the text can still be read and copied, and Save says why not.
  const readOnly = peekStatus(repo)?.read_only;
  const status = h("span", { class: "muted small" });
  const notice = h("div", { class: "source-notice-slot" });
  const area = h("textarea", {
    class: "source-editor",
    spellcheck: "false",
    "aria-label": `Markdown of ${spec.file}`,
    oninput: () => {
      const draft = drafts.get(key);
      if (draft) draft.text = area.value;
      else if (area.value !== loaded) drafts.set(key, { text: area.value, loaded, base: source.base });
      if (drafts.get(key)?.text === loaded && !stale()) drafts.delete(key);
      describe();
    },
  }, drafts.get(key)?.text ?? loaded) as HTMLTextAreaElement;

  const save = h("button", { class: "primary-button", type: "button", onclick: () => void saveDraft() }, "Save spec") as HTMLButtonElement;
  const discard = h("button", {
    class: "secondary-button",
    type: "button",
    onclick: async () => {
      if (drafts.has(key) && !(await confirmDialog("Discard your changes?", h("p", null, "The editor goes back to ", h("code", null, spec.file), " as it is in the file now."), "Discard", "danger"))) return;
      area.value = loaded;
      drafts.delete(key);
      describe();
    },
  }, "Discard");

  function describe(): void {
    status.textContent = `${spec.file} · ${area.value.split("\n").length} lines${drafts.has(key) ? " · unsaved changes" : ""}`;
    save.disabled = stale() || readOnly !== undefined;
    drawNotice();
  }

  /** The file changed under the draft: show how, and let the person choose. */
  function drawNotice(): void {
    const draft = drafts.get(key);
    if (!draft || !stale()) {
      mount(notice);
      return;
    }
    const changes = h("div", { class: "source-file-changes", hidden: true }, diffView(lineDiff(draft.loaded, loaded), { removed: "when you started", added: "in the file now" }, { empty: "Only line endings or the final line break changed in the file." }));
    const toggle = h("button", { class: "secondary-button", type: "button", "aria-expanded": "false" }, "Show the file's changes") as HTMLButtonElement;
    toggle.addEventListener("click", () => {
      changes.hidden = !changes.hidden;
      toggle.setAttribute("aria-expanded", changes.hidden ? "false" : "true");
      toggle.textContent = changes.hidden ? "Show the file's changes" : "Hide the file's changes";
    });
    const copyButton = h("button", { class: "ghost-button", type: "button", onclick: () => copy(area.value, copyButton) }, "Copy my text");
    mount(
      notice,
      h(
        "div",
        { class: "rule-notice tone-warn", role: "alert" },
        h("p", null, h("code", null, spec.file), " changed since you started editing it, for example by a rule saved on the Rules tab or by an agent. Saving your text as it is would undo those changes, so Save waits until you choose."),
        h("div", { class: "row wrap" },
          toggle,
          h("button", { class: "secondary-button", type: "button", onclick: () => { draft.loaded = loaded; draft.base = source.base; describe(); } }, "Keep my text"),
          h("button", { class: "secondary-button", type: "button", onclick: async () => {
            if (!(await confirmDialog("Take the file's version?", h("p", null, "Your text is replaced by ", h("code", null, spec.file), " as it is now."), "Take the file's version", "danger"))) return;
            area.value = loaded;
            drafts.delete(key);
            describe();
            // The notice went, and the button that asked with it: the new text takes the keyboard.
            area.focus({ preventScroll: true });
          } }, "Take the file's version"),
          copyButton),
        changes,
      ),
    );
  }

  async function saveDraft(): Promise<void> {
    const draft = drafts.get(key);
    if (!draft || area.value === loaded) {
      toast("No changes to save", "muted");
      return;
    }
    if (stale()) return;
    const ok = await confirmDialog(
      "Save this spec?",
      h("div", null,
        h("p", null, "Writes ", h("code", null, spec.file), " in ", h("strong", null, store.repos.find((item) => item.id === repo)?.name ?? "the repository"), ". Changed rules show up in Review until someone signs off."),
        diffView(lineDiff(loaded, area.value), { removed: "in the file", added: "your edit" })),
      "Save spec",
    );
    if (!ok) return;
    try {
      await track("Save spec", () => api.specSave(repo, spec.file, area.value, draft.base));
      drafts.delete(key);
      store.specs.delete(repo);
      forgetStatus(repo);
      toast(`Saved ${spec.file}`, "ok");
      emit();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        // The file changed after the editor loaded it: draw again, and the draft shows the changes.
        toast(message(error), "warn");
        store.specs.delete(repo);
        forgetStatus(repo);
        emit();
      } else {
        toast(message(error), "error");
      }
    }
  }

  describe();
  return h("div", { class: "source" }, readOnly ? h("p", { class: "rule-notice tone-warn" }, readOnly) : null, notice, h("div", { class: "source-bar" }, status, h("div", { class: "row" }, discard, save)), area);
}
