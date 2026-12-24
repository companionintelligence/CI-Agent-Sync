// Per-rule inline editors for the Spec screen's rule cards, on its Rules tab and side by side
// with the graph. Each card can open an editor of that rule's section of the spec: its ###
// heading up to the next heading. A save writes only that section and is refused when the
// section changed since the editor loaded it. Open editors and their unsaved text live here,
// outside the screen, so a redraw or a tab switch keeps them.

import { confirmDialog, copy, h, mount, pill, toast, type Child } from "../dom.ts";
import { ApiError, act, get, type Rule } from "../api.ts";
import { currentRepo, emit, store, track } from "../store.ts";
import { forgetStatus, peekStatus } from "../status.ts";
import { diffView } from "../diff-view.ts";
import { holdsUnsaved } from "../hub.ts";
import { lineDiff } from "../../../../src/line-diff.ts";

type RuleSource = { status: string; file: string; rule: string; line: number; base: string; content: string; eol: "crlf" | "lf" };
type RuleSaved = { kind: string; status: string; message?: string; file: string; rule: string; base: string };
type Notice = { tone: "error" | "warn" | "info"; message: string; conflict?: boolean };

/** An open editor: the text and hash it was loaded with, and the text as typed now. */
type Draft = { repo: string; file: string; rule: string; heading: string; line: number; eol: "crlf" | "lf"; loaded: string; base: string; text: string; notice?: Notice };

const drafts = new Map<string, Draft>();

function draftKey(repo: string, file: string, rule: string): string {
  return `${repo}\u0000${file}\u0000${rule}`;
}

function dirty(draft: Draft): boolean {
  return draft.text !== draft.loaded;
}

holdsUnsaved(() => [...drafts.values()].some(dirty));

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** How many rules of a spec have unsaved edits. */
export function draftCount(repo: string, file: string): number {
  let count = 0;
  for (const draft of drafts.values()) if (draft.repo === repo && draft.file === file && dirty(draft)) count += 1;
  return count;
}

function loadRule(repo: string, file: string, rule: string): Promise<RuleSource> {
  return get<RuleSource>(`/api/console/spec-rule?repo=${encodeURIComponent(repo)}&file=${encodeURIComponent(file)}&rule=${encodeURIComponent(rule)}`);
}

function saveKeys(): string {
  return navigator.platform.includes("Mac") ? "⌘ Enter" : "Ctrl Enter";
}

/** A rule card with an Edit control, then `tools`; `body` draws the card's usual contents. */
export function editableRule(file: string, rule: Rule, view: { className: string; id: string; header: Child[]; tools?: Child[]; body: () => Child[] }): HTMLElement {
  const card = h("article", { class: view.className, id: view.id });
  const repo = store.repo;
  const key = draftKey(repo, file, rule.key);

  const open = async (button: HTMLButtonElement) => {
    button.disabled = true;
    button.textContent = "Loading…";
    try {
      const source = await loadRule(repo, file, rule.key);
      drafts.set(key, { repo, file, rule: rule.key, heading: rule.heading, line: source.line, eol: source.eol, loaded: source.content, base: source.base, text: source.content });
      render(true);
    } catch (error) {
      toast(`Could not open the rule: ${message(error)}`, "error");
      button.disabled = false;
      button.textContent = "Edit";
    }
  };

  const close = async () => {
    const draft = drafts.get(key);
    if (draft && dirty(draft)) {
      const ok = await confirmDialog("Discard this draft?", h("p", null, "Your changes to ", h("strong", null, rule.heading), " are not saved. Closing the editor drops them."), "Discard draft", "danger");
      if (!ok) return;
    }
    drafts.delete(key);
    render(false);
    card.querySelector<HTMLButtonElement>(".rule-edit")?.focus();
  };

  const reload = async (keepText: boolean) => {
    const draft = drafts.get(key);
    if (!draft) return;
    if (!keepText && dirty(draft)) {
      const ok = await confirmDialog("Use the file's version?", h("p", null, "Your text is replaced by the rule as it is in ", h("code", null, file), " now."), "Use the file's version", "danger");
      if (!ok) return;
    }
    try {
      const source = await loadRule(repo, file, rule.key);
      draft.loaded = source.content;
      draft.base = source.base;
      draft.line = source.line;
      draft.eol = source.eol;
      if (!keepText) draft.text = source.content;
      draft.notice = keepText ? { tone: "info", message: "Your text now applies to the rule as it is in the file. Save shows what it changes there." } : undefined;
    } catch (error) {
      draft.notice = { tone: "error", message: `${message(error)}. Copy your text before you close the editor.` };
    }
    render(true);
  };

  const save = async () => {
    const draft = drafts.get(key);
    if (!draft) return;
    const readOnly = peekStatus(repo)?.read_only;
    if (readOnly) {
      toast(readOnly, "warn");
      return;
    }
    if (!dirty(draft)) {
      toast("No changes to save", "muted");
      return;
    }
    const ok = await confirmDialog(
      "Save this rule?",
      h(
        "div",
        null,
        h("p", null, "Writes only this rule's section of ", h("code", null, file), " in ", h("strong", null, currentRepo()?.name ?? "the repository"), ". The rest of the file keeps its bytes, and the changed rule shows up in Review until someone signs off."),
        diffView(lineDiff(draft.loaded, draft.text), { removed: "in the file", added: "your edit" }),
      ),
      "Save rule",
    );
    if (!ok) return;
    try {
      const result = await track("Save rule", () => act<RuleSaved>("spec-rule-save", { repo, file, rule: draft.rule, base: draft.base, content: draft.text }));
      drafts.delete(key);
      store.specs.delete(repo);
      forgetStatus(repo);
      toast(result.message ?? `Saved ${draft.heading}`, "ok");
      if (result.rule !== draft.rule) {
        // The heading changed, so the rule has a new key: point the screen at it, without a replay
        // of the old one.
        const [path, query = ""] = window.location.hash.replace(/^#/u, "").split("?");
        const params = new URLSearchParams(query);
        params.set("rule", result.rule);
        params.delete("replay");
        window.location.hash = `${path}?${params.toString()}`;
      }
      emit();
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0;
      draft.notice = status === 409
        ? { tone: "warn", conflict: true, message: message(error) }
        : { tone: "error", message: message(error) };
      if (status !== 409 && status !== 400) toast(message(error), "error");
      render(true);
    }
  };

  const noticeView = (draft: Draft): HTMLElement | null => {
    const notice = draft.notice;
    if (!notice) return null;
    const copyButton = h("button", { class: "ghost-button", type: "button", onclick: () => copy(draft.text, copyButton) }, "Copy my text");
    return h(
      "div",
      { class: `rule-notice tone-${notice.tone}`, role: notice.tone === "info" ? "status" : "alert" },
      h("p", null, notice.message),
      notice.conflict
        ? h("div", { class: "row wrap" },
          h("button", { class: "secondary-button", type: "button", onclick: () => void reload(true) }, "Keep my text"),
          h("button", { class: "secondary-button", type: "button", onclick: () => void reload(false) }, "Use the file's version"),
          copyButton)
        : notice.tone === "error" ? h("div", { class: "row wrap" }, copyButton) : null,
    );
  };

  const editor = (draft: Draft, marker: HTMLElement): HTMLElement => {
    const status = h("span", { class: "muted small" });
    const describe = () => {
      status.textContent = `${file} · line ${draft.line} · ${draft.eol === "crlf" ? "CRLF" : "LF"} line endings kept · ${dirty(draft) ? "unsaved changes" : "no changes"} · ${saveKeys()} saves`;
      mount(marker, dirty(draft) ? pill("unsaved draft", "warn", "This rule has edits that are not saved") : null);
    };
    const lines = draft.text.split("\n").length;
    const area = h("textarea", {
      class: "rule-source",
      spellcheck: "false",
      rows: String(Math.min(30, Math.max(6, lines + 1))),
      "aria-label": `Markdown of the rule ${draft.heading}, from its ### heading to the next heading`,
      oninput: () => {
        draft.text = area.value;
        describe();
      },
      onkeydown: (event: KeyboardEvent) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          void save();
        }
      },
    }, draft.text) as HTMLTextAreaElement;
    describe();
    const readOnly = peekStatus(repo)?.read_only;
    return h(
      "div",
      { class: "rule-editor" },
      readOnly ? h("p", { class: "rule-notice tone-warn" }, readOnly) : null,
      noticeView(draft),
      area,
      h("div", { class: "rule-editor-bar" }, status, h("div", { class: "row" },
        h("button", { class: "secondary-button", type: "button", onclick: () => void close() }, "Cancel"),
        h("button", { class: "primary-button", type: "button", disabled: readOnly !== undefined, onclick: () => void save() }, "Save rule"))),
    );
  };

  function render(focus: boolean): void {
    const draft = drafts.get(key);
    const marker = h("span", { class: "draft-marker" });
    const edit = h("button", { class: "ghost-button rule-edit", type: "button", "aria-label": `Edit rule ${rule.heading}`, onclick: () => void open(edit) }, "Edit") as HTMLButtonElement;
    card.classList.toggle("editing", Boolean(draft));
    mount(
      card,
      h("header", null, ...view.header, h("span", { class: "rule-tools" }, marker, draft ? null : edit, view.tools)),
      draft ? editor(draft, marker) : view.body(),
    );
    if (focus) card.querySelector<HTMLTextAreaElement>(".rule-source")?.focus({ preventScroll: true });
  }

  render(false);
  return card;
}

/** Drafts of rules this spec no longer has under the same key: offered for copying, never lost silently. */
export function strayDrafts(file: string, rules: ReadonlyArray<Rule>): HTMLElement | null {
  const keys = new Set(rules.map((rule) => rule.key));
  const stray = [...drafts.entries()].filter(([, draft]) => draft.repo === store.repo && draft.file === file && !keys.has(draft.rule));
  if (!stray.length) return null;
  const list = h("ul", { class: "plain" });
  for (const [key, draft] of stray) {
    const copyButton = h("button", { class: "ghost-button", type: "button", onclick: () => copy(draft.text, copyButton) }, "Copy text");
    const discard = h("button", { class: "ghost-button", type: "button", onclick: () => { drafts.delete(key); item.remove(); if (!list.children.length) notice.remove(); } }, "Discard");
    const item = h("li", { class: "row wrap" }, h("strong", null, draft.heading), dirty(draft) ? pill("unsaved draft", "warn") : null, copyButton, discard);
    list.appendChild(item);
  }
  const notice = h("div", { class: "rule-notice tone-warn", role: "status" }, h("p", null, "These rules are no longer in the file under the same heading, so their editors closed. Copy your text and paste it into the rule where it belongs."), list);
  return notice;
}
