//! The notes on a repository's prototypes, edited here and saved to prototype/notes.json after
//! a confirm, for an agent to apply: reword, mark done or reopen, delete. New notes are made by
//! clicking in the web console's frame, which a terminal cannot show. Edits are kept by
//! repository until they are saved or discarded; a save over a file that changed on disk is
//! refused, and the edits are then merged into it, note by note and field by field, to check
//! and save again.

use std::any::Any;
use std::collections::{HashMap, HashSet};

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEvent, MouseEventKind};
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use ratatui::Frame;

use crate::api::{ActionResult, ApiResult, PrototypeNote, Prototypes};
use crate::store::JobStatus;
use crate::text;
use crate::theme::Tone;
use crate::views::{Ctx, Handled, Hint, RenderCtx, ViewId};
use crate::widgets::confirm::ConfirmDialog;
use crate::widgets::editor::{Editor, EditorOutcome};

pub const NOTES_FILE: &str = "prototype/notes.json";

/// The job a save is, in the Activity panel.
const SAVE: &str = "Save prototype notes";

/// A comment's length, as the server counts it.
const COMMENT_LIMIT: usize = 2_000;

const MERGED: &str = "prototype/notes.json changed on disk. Your edits are merged into it; check them and save again.";

/// A note: the repository and its id.
pub type Place = (String, String);

/// The prompt that hands a prototype's open notes to an agent, as the web console's.
pub fn prompt(name: &str, open: usize) -> String {
    [
        format!("Apply the open review notes to the prototype prototype/{name}.html."),
        format!("1. Read {NOTES_FILE}. Each note names its prototype, the clicked element (a CSS selector and up to 120 characters of its text), where the click was (x and y as fractions of the frame's width and height) and a comment saying what to change."),
        format!("2. For each note with \"prototype\": \"{name}\" and \"status\": \"open\" ({open} now), make the change in prototype/{name}.html."),
        format!("3. After each change, set that note's \"status\" to \"done\" in {NOTES_FILE}. Keep its other fields and every other note as they are, and keep the file valid JSON with \"schema_version\": 1."),
        "4. Change nothing outside prototype/. The prototype stays one self-contained HTML file that loads nothing from the network.".to_string(),
        "5. When you are done, list each note id with what you changed, then stop for my review.".to_string(),
    ]
    .join("\n")
}

/// Merge the edits made here (from `loaded` to `mine`) into the notes the file holds now
/// (`theirs`), by note id and field, as the web console does: a field changed here takes this
/// value and every other field the file's, a note deleted here stays deleted, and new notes on
/// either side are kept, the file's first.
pub fn merge(loaded: &[PrototypeNote], mine: &[PrototypeNote], theirs: &[PrototypeNote]) -> Vec<PrototypeNote> {
    fn find<'a>(list: &'a [PrototypeNote], id: &str) -> Option<&'a PrototypeNote> {
        list.iter().find(|note| note.id == id)
    }
    let mut merged = Vec::new();
    for note in theirs {
        match (find(loaded, &note.id), find(mine, &note.id)) {
            // Deleted here.
            (Some(_), None) => {}
            (Some(before), Some(here)) if before != here => merged.push(overlay(note, before, here)),
            _ => merged.push(note.clone()),
        }
    }
    for note in mine {
        // Added here, or changed here while the file dropped it.
        if find(theirs, &note.id).is_none() && find(loaded, &note.id) != Some(note) {
            merged.push(note.clone());
        }
    }
    merged
}

/// The file's note with the fields changed here (from `before` to `here`).
fn overlay(file: &PrototypeNote, before: &PrototypeNote, here: &PrototypeNote) -> PrototypeNote {
    fn pick<T: Clone + PartialEq>(file: &T, before: &T, here: &T) -> T {
        if here == before { file.clone() } else { here.clone() }
    }
    PrototypeNote {
        id: file.id.clone(),
        prototype: pick(&file.prototype, &before.prototype, &here.prototype),
        selector: pick(&file.selector, &before.selector, &here.selector),
        text: pick(&file.text, &before.text, &here.text),
        x: pick(&file.x, &before.x, &here.x),
        y: pick(&file.y, &before.y, &here.y),
        comment: pick(&file.comment, &before.comment, &here.comment),
        status: pick(&file.status, &before.status, &here.status),
        created_at: pick(&file.created_at, &before.created_at, &here.created_at),
    }
}

/// What a save would change.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    pub added: usize,
    pub changed: usize,
    pub removed: usize,
}

impl Counts {
    fn of(loaded: &[PrototypeNote], notes: &[PrototypeNote]) -> Counts {
        let mut counts = Counts::default();
        for note in notes {
            match loaded.iter().find(|old| old.id == note.id) {
                None => counts.added += 1,
                Some(old) if old != note => counts.changed += 1,
                Some(_) => {}
            }
        }
        counts.removed = loaded.iter().filter(|old| !notes.iter().any(|note| note.id == old.id)).count();
        counts
    }

    pub fn total(self) -> usize {
        self.added + self.changed + self.removed
    }

    /// "2 unsaved changes · 0 added, 1 changed, 1 removed".
    pub fn words(self) -> String {
        let total = self.total();
        format!("{total} unsaved change{} · {} added, {} changed, {} removed", if total == 1 { "" } else { "s" }, self.added, self.changed, self.removed)
    }
}

/// One repository's notes: as the file held them, and as edited here.
#[derive(Debug)]
struct Book {
    loaded: Vec<PrototypeNote>,
    notes: Vec<PrototypeNote>,
    base: String,
    /// Why the file cannot be read, so nothing can be saved over it.
    issue: Option<String>,
}

impl Book {
    fn fresh(payload: &Prototypes) -> Book {
        Book { loaded: payload.notes.clone(), notes: payload.notes.clone(), base: payload.base.clone(), issue: payload.issue.clone() }
    }
}

enum Message {
    /// A refused save: the file as it is now, to merge into.
    Reloaded(String, ApiResult<Prototypes>),
    Saved(String, Vec<PrototypeNote>, ApiResult<ActionResult>),
    /// A yes to dropping every unsaved change of a repository.
    Discard(String),
    /// A yes to closing a note's editor without applying it.
    Close(Place),
}

#[derive(Default)]
pub struct Notes {
    books: HashMap<String, Book>,
    /// Editors with their text, by note.
    drafts: HashMap<Place, Editor>,
    /// The editor on show.
    focused: Option<Place>,
}

impl Notes {
    /// The file's notes arrived. Unsaved changes and open text stay; else they are replaced.
    pub fn arrived(&mut self, repo: &str, payload: &Prototypes) {
        if self.dirty(repo) {
            if let Some(book) = self.books.get_mut(repo) {
                book.issue = payload.issue.clone();
            }
            return;
        }
        let book = Book::fresh(payload);
        self.drafts.retain(|place, _| place.0 != repo || book.notes.iter().any(|note| note.id == place.1));
        if self.focused.as_ref().is_some_and(|place| !self.drafts.contains_key(place)) {
            self.focused = None;
        }
        self.books.insert(repo.to_string(), book);
    }

    /// The notes of `repo` as edited here, once the file's arrived.
    pub fn of(&self, repo: &str) -> Option<&[PrototypeNote]> {
        self.books.get(repo).map(|book| book.notes.as_slice())
    }

    pub fn counts(&self, repo: &str) -> Counts {
        self.books.get(repo).map(|book| Counts::of(&book.loaded, &book.notes)).unwrap_or_default()
    }

    /// Whether `repo` has changes or text that are not saved.
    pub fn dirty(&self, repo: &str) -> bool {
        self.counts(repo).total() > 0 || self.drafts.iter().any(|(place, editor)| place.0 == repo && editor.is_dirty())
    }

    /// Whether a note differs from the file, or has text not yet applied to it.
    pub fn mark(&self, repo: &str, id: &str) -> Option<&'static str> {
        if self.drafts.get(&(repo.to_string(), id.to_string())).is_some_and(Editor::is_dirty) {
            return Some("unsaved text");
        }
        let book = self.books.get(repo)?;
        let note = book.notes.iter().find(|note| note.id == id)?;
        (book.loaded.iter().find(|old| old.id == id) != Some(note)).then_some("unsaved")
    }

    /// What quitting would lose.
    pub fn unsaved(&self) -> Option<String> {
        let mut repos: Vec<&String> = self.books.keys().filter(|repo| self.dirty(repo)).collect();
        repos.sort();
        (!repos.is_empty()).then(|| format!("prototype notes in {}", repos.iter().map(|repo| repo.as_str()).collect::<Vec<_>>().join(", ")))
    }

    pub fn editing(&self) -> bool {
        self.focused.is_some()
    }

    /// The address changed: give up the keys, keep text that differs.
    pub fn leave(&mut self) {
        self.focused = None;
        self.drafts.retain(|_, editor| editor.is_dirty());
    }

    fn note_mut(&mut self, place: &Place) -> Option<&mut PrototypeNote> {
        self.books.get_mut(&place.0)?.notes.iter_mut().find(|note| note.id == place.1)
    }

    /// Open a note's editor, with the text typed before.
    pub fn edit(&mut self, place: Place) {
        let Some(comment) = self.note_mut(&place).map(|note| note.comment.clone()) else { return };
        self.drafts.entry(place.clone()).or_insert_with(|| {
            let mut editor = Editor::new(&comment);
            editor.handle_key(KeyEvent::new(KeyCode::End, KeyModifiers::CONTROL));
            editor
        });
        self.focused = Some(place);
    }

    /// Mark a note done, or open it again.
    pub fn toggle_done(&mut self, place: &Place) {
        if let Some(note) = self.note_mut(place) {
            note.status = if note.status == "done" { "open".into() } else { "done".into() };
        }
    }

    pub fn delete(&mut self, place: &Place) {
        if let Some(book) = self.books.get_mut(&place.0) {
            book.notes.retain(|note| note.id != place.1);
            self.drafts.remove(place);
        }
    }

    /// Ask to write the file with the changes made here.
    pub fn save(&mut self, repo: &str, ctx: &mut Ctx<'_>) {
        let counts = self.counts(repo);
        let Some(book) = self.books.get(repo) else { return };
        if counts.total() == 0 {
            ctx.toast(Tone::Info, "No changes to save");
            return;
        }
        if let Some(issue) = &book.issue {
            ctx.toast(Tone::Error, issue.clone());
            return;
        }
        if ctx.store.jobs.iter().any(|job| job.kind == SAVE && job.repo == repo && job.status == JobStatus::Running) {
            ctx.toast(Tone::Info, "The save is running.");
            return;
        }
        let name = ctx.store.repo_name(repo).to_string();
        let words = format!("Writes {NOTES_FILE} in {name}: {} added, {} changed, {} removed. An agent applies the open ones from there.", counts.added, counts.changed, counts.removed);
        let (repo, notes, base) = (repo.to_string(), book.notes.clone(), book.base.clone());
        let writes = format!("{NOTES_FILE} in {name}");
        ctx.confirm(ConfirmDialog::new("Save the notes?").text(words).writes(writes).confirm_label("Save notes").on_confirm(move |confirmed, ctx| {
            ctx.track(
                SAVE,
                ViewId::Spec,
                move |api| {
                    let result = api.prototype_notes(confirmed, &repo, &notes, &base);
                    Message::Saved(repo, notes, result)
                },
                |message: &Message| match message {
                    Message::Saved(_, _, Ok(result)) => (JobStatus::from_status(&result.status), result.message.clone()),
                    Message::Saved(_, _, Err(error)) => (JobStatus::Error, error.message.clone()),
                    _ => (JobStatus::Ok, String::new()),
                },
            );
        }));
    }

    /// Ask before dropping every change made here.
    pub fn ask_discard(&mut self, repo: &str, ctx: &mut Ctx<'_>) {
        if !self.dirty(repo) {
            ctx.toast(Tone::Info, "No changes to discard");
            return;
        }
        let total = self.counts(repo).total() + self.drafts.iter().filter(|(place, editor)| place.0 == repo && editor.is_dirty()).count();
        let words = format!("{total} unsaved change{} to the notes are dropped.", if total == 1 { "" } else { "s" });
        let repo = repo.to_string();
        ctx.confirm(ConfirmDialog::ask("Discard unsaved notes?", move |ctx| ctx.send(ViewId::Spec, Message::Discard(repo))).text(words).confirm_label("Discard").tone(Tone::Error));
    }

    /// Put the prompt for a prototype's open notes on the clipboard, once they are in the file.
    pub fn copy_prompt(&self, repo: &str, name: &str, ctx: &mut Ctx<'_>) {
        if self.dirty(repo) {
            ctx.toast(Tone::Info, "Save the notes first: an agent reads the file");
            return;
        }
        let open = self.books.get(repo).map(|book| book.loaded.iter().filter(|note| note.prototype == name && note.status == "open").count()).unwrap_or(0);
        if open == 0 {
            ctx.toast(Tone::Info, "No open notes on this prototype in the file");
            return;
        }
        ctx.copy(prompt(name, open));
    }

    /// Done: the editor's text becomes the note's comment.
    fn apply(&mut self, ctx: &mut Ctx<'_>) {
        let Some(place) = self.focused.clone() else { return };
        let Some(editor) = self.drafts.get(&place) else { return };
        let comment = editor.text().trim().to_string();
        if comment.is_empty() {
            ctx.toast(Tone::Info, "A note needs a comment; delete it instead");
            return;
        }
        if comment.encode_utf16().count() > COMMENT_LIMIT {
            ctx.toast(Tone::Warn, format!("A note's comment is at most {COMMENT_LIMIT} characters."));
            return;
        }
        if let Some(note) = self.note_mut(&place) {
            note.comment = comment;
        }
        self.drafts.remove(&place);
        self.focused = None;
    }

    /// Cancel: close the editor, asking first when its text differs from the note.
    fn close(&mut self, ctx: &mut Ctx<'_>) {
        let Some(place) = self.focused.clone() else { return };
        if self.drafts.get(&place).is_some_and(Editor::is_dirty) {
            ctx.confirm(ConfirmDialog::ask("Discard this draft?", move |ctx| ctx.send(ViewId::Spec, Message::Close(place))).text("Your changes to this note are not applied. Closing the editor drops them.").confirm_label("Discard draft").tone(Tone::Error));
            return;
        }
        self.drafts.remove(&place);
        self.focused = None;
    }

    pub fn handle_key(&mut self, key: KeyEvent, ctx: &mut Ctx<'_>) -> Handled {
        if self.focused.is_none() {
            return Handled::No;
        }
        let control = key.modifiers.contains(KeyModifiers::CONTROL);
        match key.code {
            KeyCode::Char('s') if control => self.apply(ctx),
            KeyCode::Esc => self.close(ctx),
            _ => {
                let Some(editor) = self.focused.as_ref().and_then(|place| self.drafts.get_mut(place)) else { return Handled::No };
                if editor.handle_key(key) == EditorOutcome::Ignored {
                    return Handled::No;
                }
            }
        }
        Handled::Yes
    }

    pub fn handle_mouse(&mut self, mouse: MouseEvent) -> Handled {
        let code = match mouse.kind {
            MouseEventKind::ScrollUp => KeyCode::Up,
            MouseEventKind::ScrollDown => KeyCode::Down,
            _ => return Handled::No,
        };
        let Some(editor) = self.focused.as_ref().and_then(|place| self.drafts.get_mut(place)) else { return Handled::No };
        editor.handle_key(KeyEvent::from(code));
        Handled::Yes
    }

    pub fn paste(&mut self, pasted: &str) -> Handled {
        match self.focused.as_ref().and_then(|place| self.drafts.get_mut(place)) {
            Some(editor) => {
                editor.insert_str(pasted);
                Handled::Yes
            }
            None => Handled::No,
        }
    }

    /// The open editor, over the whole tab.
    pub fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        let Some(place) = self.focused.clone() else { return };
        let theme = cx.theme;
        let inner = Rect { x: area.x + 1, width: area.width.saturating_sub(2), ..area };
        let width = usize::from(inner.width).max(1);
        let note = self.books.get(&place.0).and_then(|book| book.notes.iter().find(|note| note.id == place.1));
        let (prototype, selector, clicked) = note.map(|note| (note.prototype.clone(), note.selector.clone(), note.text.clone())).unwrap_or_default();
        let title = Line::from(vec![Span::styled("Edit note  ", theme.kicker()), Span::styled(text::owned(&format!("prototype/{prototype}.html")), theme.heading())]);
        let mut head = text::wrap_line(&title, width);
        let on = if clicked.is_empty() { selector } else { format!("{selector} \u{201c}{clicked}\u{201d}") };
        head.extend(text::wrap_line(&Line::styled(text::owned(&on), theme.muted()), width));
        head.push(Line::default());
        let Some(editor) = self.drafts.get_mut(&place) else { return };
        let length = editor.text().trim().encode_utf16().count();
        let status = text::wrap_line(&Line::styled(format!("{length} of {COMMENT_LIMIT} characters · Ctrl-S done · Esc cancel"), theme.muted()), width);
        let [top, middle, bottom] = Layout::vertical([Constraint::Length(head.len() as u16), Constraint::Min(1), Constraint::Length(status.len() as u16)]).areas(inner);
        frame.render_widget(Paragraph::new(head), top);
        editor.render(frame, middle, theme, cx.focused);
        frame.render_widget(Paragraph::new(status), bottom);
    }

    pub fn hints(&self) -> Vec<Hint> {
        vec![("Ctrl-S", "done"), ("Esc", "cancel")]
    }

    /// A save or a yes of the notes'; any other message comes back.
    pub fn handle_message(&mut self, message: Box<dyn Any + Send>, ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        let message = match message.downcast::<Message>() {
            Ok(message) => *message,
            Err(other) => return Some(other),
        };
        match message {
            Message::Saved(repo, sent, Ok(result)) => {
                if let Some(book) = self.books.get_mut(&repo) {
                    book.loaded = sent;
                    book.base = result.base.clone().unwrap_or_default();
                }
                ctx.toast(Tone::Ok, if result.message.is_empty() { "Saved the notes".to_string() } else { result.message });
                // The open and done counts are part of the repository's status.
                ctx.changed(repo, false);
            }
            Message::Saved(repo, _, Err(error)) if error.status == 409 => {
                ctx.spawn(ViewId::Spec, move |api| {
                    let fresh = api.prototypes(&repo);
                    Message::Reloaded(repo, fresh)
                });
            }
            Message::Saved(_, _, Err(error)) => ctx.toast(Tone::Error, error.message),
            Message::Reloaded(repo, Ok(fresh)) => {
                let book = self.books.get_mut(&repo)?;
                book.issue = fresh.issue.clone();
                match fresh.issue {
                    None => {
                        book.notes = merge(&book.loaded, &book.notes, &fresh.notes);
                        book.loaded = fresh.notes;
                        book.base = fresh.base;
                        self.prune(&repo);
                        ctx.toast(Tone::Warn, MERGED);
                    }
                    Some(issue) => ctx.toast(Tone::Error, issue),
                }
            }
            Message::Reloaded(_, Err(error)) => ctx.toast(Tone::Error, error.message),
            Message::Discard(repo) => {
                if let Some(book) = self.books.get_mut(&repo) {
                    book.notes = book.loaded.clone();
                }
                self.drafts.retain(|place, _| place.0 != repo);
                if self.focused.as_ref().is_some_and(|place| place.0 == repo) {
                    self.focused = None;
                }
            }
            Message::Close(place) => {
                self.drafts.remove(&place);
                if self.focused.as_ref() == Some(&place) {
                    self.focused = None;
                }
            }
        }
        None
    }

    /// Editors of notes a merge dropped go with them.
    fn prune(&mut self, repo: &str) {
        let Some(book) = self.books.get(repo) else { return };
        let ids: HashSet<&str> = book.notes.iter().map(|note| note.id.as_str()).collect();
        self.drafts.retain(|place, _| place.0 != repo || ids.contains(place.1.as_str()));
        if self.focused.as_ref().is_some_and(|place| !self.drafts.contains_key(place)) {
            self.focused = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(id: &str, comment: &str, status: &str) -> PrototypeNote {
        PrototypeNote { id: id.into(), prototype: "flow".into(), selector: "main > button".into(), text: "Save".into(), x: 0.5, y: 0.25, comment: comment.into(), status: status.into(), created_at: "2026-12-03T10:00:00.000Z".into() }
    }

    /// The same cases as the web's merge (src/prototypes.test.ts).
    #[test]
    fn a_merge_keeps_the_fields_changed_here_and_the_files_others() {
        let base = [note("a", "c", "open"), note("b", "c", "open"), note("c", "c", "open"), note("d", "c", "open")];
        let mine = [note("a", "Edited here", "open"), note("c", "c", "open"), note("d", "c", "open"), note("e", "Added here", "open")];
        let theirs = [note("a", "c", "done"), note("b", "c", "open"), note("c", "c", "done"), note("f", "Added by an agent", "open")];
        let merged = merge(&base, &mine, &theirs);
        assert_eq!(merged.iter().map(|note| note.id.as_str()).collect::<Vec<_>>(), ["a", "c", "f", "e"]);
        assert_eq!((merged[0].comment.as_str(), merged[0].status.as_str()), ("Edited here", "done"));
        assert_eq!((merged[1].status.as_str(), merged[2].comment.as_str()), ("done", "Added by an agent"));
        let both = merge(&[note("a", "c", "open")], &[note("a", "Mine", "done")], &[note("a", "Theirs", "open")]);
        assert_eq!((both.len(), both[0].comment.as_str(), both[0].status.as_str()), (1, "Mine", "done"));
        assert_eq!(merge(&base, &base, &base), base);
    }

    #[test]
    fn counts_say_what_a_save_changes() {
        let loaded = [note("a", "c", "open"), note("b", "c", "open")];
        let counts = Counts::of(&loaded, &[note("a", "d", "open"), note("n", "new", "open")]);
        assert_eq!(counts, Counts { added: 1, changed: 1, removed: 1 });
        assert_eq!(counts.words(), "3 unsaved changes · 1 added, 1 changed, 1 removed");
    }
}
