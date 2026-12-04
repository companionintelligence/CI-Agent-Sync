//! Edit source: the spec's whole Markdown file, with line numbers. It opens to read; Enter or
//! `e` starts editing, Esc stops, and Ctrl-S asks before it writes the file. Unsaved text is
//! kept by repository and file, with the file text and hash it started from: when the file
//! changed since (a rule saved on the Rules tab, an agent, another tab), the screen says so,
//! shows the file's changes on request and holds Save until you keep your text or take the
//! file's. The console writes the file's own line endings back.

use std::any::Any;
use std::collections::HashMap;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEvent, MouseEventKind};
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use ratatui::Frame;

use crate::api::{ActionResult, ApiResult, SpecSource};
use crate::line_diff::line_diff;
use crate::store::{JobStatus, Remote};
use crate::text;
use crate::theme::{Theme, Tone};
use crate::views::spec::{Pane, Screen};
use crate::views::{remote_lines, Ctx, Handled, Hint, RenderCtx, ViewId};
use crate::widgets::confirm::ConfirmDialog;
use crate::widgets::diff::{diff_lines, DiffLabels, DiffOptions};
use crate::widgets::editor::{Editor, EditorOutcome};
use crate::widgets::page::{hanging, Page, PageBuilder, Selector};

/// The job a save is, in the Activity panel.
const SAVE: &str = "Save spec";

/// A spec file in a repository.
type Key = (String, String);

/// Unsaved text: the editor holds the file text it started from, and `base` its hash.
struct Draft {
    editor: Editor,
    base: String,
}

impl Draft {
    fn of(source: &SpecSource) -> Draft {
        Draft { editor: Editor::new(&lf(&source.content)), base: source.base.clone() }
    }
}

/// The file's text as the editor holds it: a CRLF file is the same text with LF line endings.
fn lf(content: &str) -> String {
    content.replace("\r\n", "\n").replace('\r', "\n")
}

/// What a file that changed under a draft offers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Choice {
    Changes,
    Keep,
    Take,
    Copy,
}

impl Choice {
    const ALL: [Choice; 4] = [Choice::Changes, Choice::Keep, Choice::Take, Choice::Copy];

    fn label(self, shown: bool) -> &'static str {
        match self {
            Choice::Changes if shown => "Hide the file's changes",
            Choice::Changes => "Show the file's changes",
            Choice::Keep => "Keep my text",
            Choice::Take => "Take the file's version",
            Choice::Copy => "Copy my text",
        }
    }

    fn verb(self, shown: bool) -> &'static str {
        match self {
            Choice::Changes if shown => "hide changes",
            Choice::Changes => "show changes",
            Choice::Keep => "keep my text",
            Choice::Take => "take the file's version",
            Choice::Copy => "copy",
        }
    }
}

enum Message {
    Loaded { key: Key, result: ApiResult<SpecSource> },
    Saved { key: Key, sent: String, result: ApiResult<ActionResult> },
    /// A yes to replacing the draft with the file, or to dropping it.
    Discard(Key),
}

#[derive(Default)]
pub struct SourcePane {
    /// The repository and file shown (or loading).
    key: Option<Key>,
    source: Remote<SpecSource>,
    drafts: HashMap<Key, Draft>,
    /// The editor has the keys.
    editing: Option<Key>,
    /// Start editing when the file arrives (`do=edit`).
    wanted: bool,
    /// The file's changes since the draft started show.
    show_changes: bool,
    page: Selector<Choice>,
    /// From the last draw, for the confirm's diff.
    theme: Option<Theme>,
}

impl SourcePane {
    fn load(&mut self, key: Key, ctx: &mut Ctx<'_>) {
        if self.key.as_ref() != Some(&key) {
            self.source = Remote::NotAsked;
            self.page.reset();
            self.show_changes = false;
            self.key = Some(key.clone());
        }
        let started = ctx.spawn(ViewId::Spec, move |api| {
            let result = api.spec_source(&key.0, &key.1);
            Message::Loaded { key, result }
        });
        if started && !matches!(self.source, Remote::Ready(_)) {
            self.source = Remote::Loading;
        }
    }

    fn key_of(screen: &Screen<'_>) -> Option<Key> {
        screen.file().map(|file| (screen.repo.to_string(), file.to_string()))
    }

    /// The file on show, as loaded.
    fn loaded(&self, key: &Key) -> Option<&SpecSource> {
        self.source.ready().filter(|_| self.key.as_ref() == Some(key))
    }

    fn dirty(&self, key: &Key) -> bool {
        self.drafts.get(key).is_some_and(|draft| draft.editor.is_dirty())
    }

    /// The file changed since the draft at `key` started.
    fn stale(&self, key: &Key) -> bool {
        match (self.drafts.get(key), self.loaded(key)) {
            (Some(draft), Some(source)) => draft.base != source.base,
            _ => false,
        }
    }

    /// Whether a spec has unsaved text.
    pub fn has_draft(&self, repo: &str, file: &str) -> bool {
        self.dirty(&(repo.to_string(), file.to_string()))
    }

    /// Start editing the spec on screen, now or when it arrives.
    pub fn edit(&mut self, screen: &Screen<'_>) {
        let Some(key) = Self::key_of(screen) else { return };
        self.start(key);
    }

    fn start(&mut self, key: Key) {
        if !self.drafts.contains_key(&key) {
            match self.loaded(&key) {
                Some(source) => {
                    let draft = Draft::of(source);
                    self.drafts.insert(key.clone(), draft);
                }
                None => {
                    self.wanted = true;
                    return;
                }
            }
        }
        self.wanted = false;
        self.editing = Some(key);
    }

    /// Stop editing: text that differs from the file stays as a draft.
    fn stop(&mut self) {
        if let Some(key) = self.editing.take() {
            if !self.dirty(&key) {
                self.drafts.remove(&key);
            }
        }
    }

    fn saving(ctx: &Ctx<'_>, repo: &str) -> bool {
        ctx.store.jobs.iter().any(|job| job.kind == SAVE && job.repo == repo && job.status == JobStatus::Running)
    }

    /// Ask to write the file, showing the change.
    fn save(&mut self, key: Key, ctx: &mut Ctx<'_>) {
        let (Some(draft), Some(source)) = (self.drafts.get(&key), self.loaded(&key)) else {
            ctx.toast(Tone::Info, "No changes to save");
            return;
        };
        let current = lf(&source.content);
        let content = draft.editor.text();
        if content == current {
            ctx.toast(Tone::Info, "No changes to save");
            return;
        }
        if self.stale(&key) {
            ctx.toast(Tone::Warn, "Save waits until you keep your text or take the file's version.");
            return;
        }
        if Self::saving(ctx, &key.0) {
            ctx.toast(Tone::Info, "The save is running.");
            return;
        }
        let name = ctx.store.repo_name(&key.0).to_string();
        let words = format!("Writes {} in {name}. Changed rules show up in Review until someone signs off.", key.1);
        let theme = self.theme.unwrap_or_else(Theme::plain);
        let lines = diff_lines(&theme, &line_diff(&current, &content), DiffLabels { removed: "in the file", added: "your edit" }, DiffOptions::default());
        let base = draft.base.clone();
        let writes = format!("{} in {name}", key.1);
        let dialog = ConfirmDialog::new("Save this spec?").text(words).lines(lines).writes(writes).confirm_label(SAVE).on_confirm(move |confirmed, ctx| {
            ctx.track(
                SAVE,
                ViewId::Spec,
                move |api| {
                    let result = api.spec_save(confirmed, &key.0, &key.1, &content, &base);
                    Message::Saved { key, sent: content, result }
                },
                |message: &Message| match message {
                    Message::Saved { result: Ok(result), .. } => (JobStatus::from_status(&result.status), result.message.clone()),
                    Message::Saved { result: Err(error), .. } => (JobStatus::Error, error.message.clone()),
                    _ => (JobStatus::Ok, String::new()),
                },
            );
        });
        ctx.confirm(dialog);
    }

    fn saved(&mut self, key: Key, sent: String, result: ApiResult<ActionResult>, ctx: &mut Ctx<'_>) {
        match result {
            Ok(result) => {
                ctx.toast(Tone::Ok, format!("Saved {}", key.1));
                let base = result.base.clone().unwrap_or_default();
                // The file is what was sent; the reload brings its own line endings.
                if self.key.as_ref() == Some(&key) {
                    if let Remote::Ready(source) = &mut self.source {
                        source.content = sent.clone();
                        source.base = base.clone();
                    }
                }
                let typed = self.drafts.get(&key).is_some_and(|draft| draft.editor.text() != sent);
                match self.drafts.get_mut(&key) {
                    Some(draft) if typed => {
                        draft.editor.rebase(&sent);
                        draft.base = base;
                    }
                    _ => {
                        self.drafts.remove(&key);
                        if self.editing.as_ref() == Some(&key) {
                            self.editing = None;
                        }
                    }
                }
                ctx.changed(key.0, false);
            }
            Err(error) if error.is_conflict() => {
                // The file changed after the editor loaded it: read it again, and the draft
                // shows the choices.
                ctx.toast(Tone::Warn, error.message);
                self.stop();
                self.page.reset();
                ctx.changed(key.0, false);
            }
            Err(error) => ctx.toast(Tone::Error, error.message),
        }
    }

    fn choose(&mut self, choice: Choice, key: Key, ctx: &mut Ctx<'_>) {
        match choice {
            Choice::Changes => self.show_changes = !self.show_changes,
            Choice::Keep => {
                let Some((content, base)) = self.loaded(&key).map(|source| (lf(&source.content), source.base.clone())) else { return };
                if let Some(draft) = self.drafts.get_mut(&key) {
                    draft.editor.rebase(&content);
                    draft.base = base;
                }
                self.show_changes = false;
                self.page.reset();
            }
            Choice::Take => {
                let words = format!("Your text is replaced by {} as it is now.", key.1);
                ctx.confirm(ConfirmDialog::ask("Take the file's version?", move |ctx| ctx.send(ViewId::Spec, Message::Discard(key))).text(words).confirm_label("Take the file's version").tone(Tone::Error));
            }
            Choice::Copy => {
                if let Some(draft) = self.drafts.get(&key) {
                    ctx.copy(draft.editor.text());
                }
            }
        }
    }

    /// `x`: drop the unsaved text, after a yes.
    fn ask_discard(&mut self, key: Key, ctx: &mut Ctx<'_>) {
        let words = format!("The editor goes back to {} as it is in the file now.", key.1);
        ctx.confirm(ConfirmDialog::ask("Discard your changes?", move |ctx| ctx.send(ViewId::Spec, Message::Discard(key))).text(words).confirm_label("Discard").tone(Tone::Error));
    }

    /// The status line: `spec/notes/index.md · 59 lines · unsaved changes`.
    fn status_line(&self, key: &Key, content: &str) -> String {
        let lines = content.split('\n').count();
        let unsaved = if self.dirty(key) { " · unsaved changes" } else { "" };
        format!("{} · {lines} lines{unsaved}", text::clean(&key.1))
    }

    fn build(&self, cx: &RenderCtx<'_>, key: &Key, area_width: u16) -> Page<Choice> {
        let theme = cx.theme;
        let mut page = PageBuilder::new(area_width);
        let width = page.width();
        let source = self.loaded(key);
        if self.stale(key) {
            let words = format!("! {} changed since you started editing it, for example by a rule saved on the Rules tab or by an agent. Saving your text as it is would undo those changes, so Save waits until you choose.", key.1);
            page.indented(1, Line::styled(text::owned(&words), theme.tone(Tone::Warn)));
            let selected = self.page.current(&Choice::ALL);
            for choice in Choice::ALL {
                let on = selected == Some(choice);
                let style: Style = match on {
                    true if cx.focused => theme.focused(),
                    true => theme.selected(),
                    false => theme.link(),
                };
                let start = page.rows();
                page.laid(hanging(vec![Span::styled(if on { "▶ " } else { "  " }, theme.tone(Tone::Accent))], Line::styled(choice.label(self.show_changes), style), width));
                page.item(choice, start);
            }
            if self.show_changes {
                if let (Some(draft), Some(source)) = (self.drafts.get(key), source) {
                    let options = DiffOptions { empty: "Only line endings or the final line break changed in the file.", ..DiffOptions::default() };
                    for line in diff_lines(theme, &line_diff(draft.editor.original(), &lf(&source.content)), DiffLabels { removed: "when you started", added: "in the file now" }, options) {
                        page.indented(1, line);
                    }
                }
            }
            page.blank();
        }
        let content = match self.drafts.get(key) {
            Some(draft) if draft.editor.is_dirty() => draft.editor.text(),
            _ => source.map(|source| lf(&source.content)).unwrap_or_default(),
        };
        page.indented(1, Line::styled(self.status_line(key, &content), theme.muted()));
        let all: Vec<&str> = content.split('\n').collect();
        let digits = all.len().to_string().len();
        for (index, line) in all.iter().enumerate() {
            let gutter = Span::styled(format!("{:>digits$} │ ", index + 1), theme.muted());
            page.laid(hanging(vec![gutter], Line::styled(text::owned(line), theme.code()), width));
        }
        page.finish()
    }

    fn render_editor(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, key: &Key) {
        let theme = cx.theme;
        let inner = Rect { x: area.x + 1, width: area.width.saturating_sub(2), ..area };
        let width = usize::from(inner.width).max(1);
        let stale = self.stale(key);
        let Some(draft) = self.drafts.get_mut(key) else { return };
        let warning = if stale { text::wrap_line(&Line::styled("! The file changed since you started editing it. Save waits: press Esc to choose.", theme.tone(Tone::Warn)), width) } else { Vec::new() };
        let content = draft.editor.text();
        let unsaved = if draft.editor.is_dirty() { "unsaved changes" } else { "no changes" };
        let (row, column) = draft.editor.cursor();
        let status = Line::styled(text::owned(&format!("{} · line {row}, column {column} of {} · {unsaved} · Ctrl-S saves", key.1, content.split('\n').count())), theme.muted());
        let status = text::wrap_line(&status, width);
        let [top, middle, bottom] = Layout::vertical([Constraint::Length(warning.len() as u16), Constraint::Min(1), Constraint::Length(status.len() as u16)]).areas(inner);
        frame.render_widget(Paragraph::new(warning), top);
        draft.editor.render(frame, middle, theme, cx.focused);
        frame.render_widget(Paragraph::new(status), bottom);
    }
}

impl Pane for SourcePane {
    fn enter(&mut self, screen: &Screen<'_>, arriving: bool, ctx: &mut Ctx<'_>) {
        let Some(key) = Self::key_of(screen) else { return };
        if self.editing.as_ref().is_some_and(|editing| *editing != key) {
            self.stop();
        }
        if arriving {
            self.page.reset();
            self.show_changes = false;
        }
        self.load(key, ctx);
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, screen: &Screen<'_>) {
        self.theme = Some(*cx.theme);
        let Some(key) = Self::key_of(screen) else { return };
        if self.editing.as_ref() == Some(&key) {
            self.render_editor(frame, area, cx, &key);
            return;
        }
        if self.loaded(&key).is_none() {
            let lines = remote_lines(cx.theme, &self.source, "spec source", |_| Vec::new());
            frame.render_widget(Paragraph::new(lines), area);
            return;
        }
        let page = self.build(cx, &key, area.width);
        self.page.render(frame, area, &page, cx.theme);
    }

    fn handle_key(&mut self, key: KeyEvent, screen: &Screen<'_>, ctx: &mut Ctx<'_>) -> Handled {
        let Some(place) = Self::key_of(screen) else { return Handled::No };
        let control = key.modifiers.contains(KeyModifiers::CONTROL);
        if self.editing.as_ref() == Some(&place) {
            match key.code {
                KeyCode::Char('s') if control => self.save(place, ctx),
                KeyCode::Char('o') if control => self.choose(Choice::Copy, place, ctx),
                KeyCode::Esc => self.stop(),
                _ => {
                    let Some(draft) = self.drafts.get_mut(&place) else { return Handled::No };
                    if draft.editor.handle_key(key) == EditorOutcome::Ignored {
                        return Handled::No;
                    }
                }
            }
            return Handled::Yes;
        }
        let stale = self.stale(&place);
        let plain = !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
        match key.code {
            KeyCode::Char('s') if control => self.save(place, ctx),
            KeyCode::Enter if stale => {
                if let Some(choice) = self.page.current(&Choice::ALL) {
                    self.choose(choice, place, ctx);
                }
            }
            KeyCode::Enter => self.start(place),
            KeyCode::Char('e') if plain => self.start(place),
            KeyCode::Char('x') if plain && self.dirty(&place) => self.ask_discard(place, ctx),
            KeyCode::Char('y') if plain => match (self.drafts.get(&place), self.loaded(&place)) {
                (Some(draft), _) => ctx.copy(draft.editor.text()),
                (None, Some(source)) => ctx.copy(lf(&source.content)),
                (None, None) => {}
            },
            _ => {
                let items: &[Choice] = if stale { &Choice::ALL } else { &[] };
                return Handled::from_bool(self.page.handle_key(key, items));
            }
        }
        Handled::Yes
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, screen: &Screen<'_>, ctx: &mut Ctx<'_>) -> Handled {
        let Some(place) = Self::key_of(screen) else { return Handled::No };
        if self.editing.as_ref() == Some(&place) {
            let code = match mouse.kind {
                MouseEventKind::ScrollUp => KeyCode::Up,
                MouseEventKind::ScrollDown => KeyCode::Down,
                _ => return Handled::No,
            };
            if let Some(draft) = self.drafts.get_mut(&place) {
                for _ in 0..3 {
                    draft.editor.handle_key(KeyEvent::from(code));
                }
            }
            return Handled::Yes;
        }
        if self.page.wheel(mouse) {
            return Handled::Yes;
        }
        match self.page.click(mouse) {
            Some(choice) => {
                self.page.select(choice);
                self.choose(choice, place, ctx);
                Handled::Yes
            }
            None => Handled::No,
        }
    }

    fn handle_paste(&mut self, pasted: &str, _ctx: &mut Ctx<'_>) -> Handled {
        match self.editing.as_ref().and_then(|key| self.drafts.get_mut(key)) {
            Some(draft) => {
                draft.editor.insert_str(pasted);
                Handled::Yes
            }
            None => Handled::No,
        }
    }

    fn leave(&mut self) {
        self.stop();
        self.wanted = false;
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        let message = match message.downcast::<Message>() {
            Ok(message) => *message,
            Err(other) => return Some(other),
        };
        match message {
            // A late answer for another file or repository is dropped.
            Message::Loaded { key, result } => {
                if self.key.as_ref() == Some(&key) {
                    self.source = Remote::from_result(result);
                    // Text with no edits of its own follows the file.
                    if self.drafts.contains_key(&key) && !self.dirty(&key) {
                        if let Some(source) = self.loaded(&key) {
                            if self.drafts[&key].base != source.base {
                                let draft = Draft::of(source);
                                self.drafts.insert(key.clone(), draft);
                            }
                        }
                    }
                    if self.wanted {
                        self.start(key);
                    }
                }
            }
            Message::Saved { key, sent, result } => self.saved(key, sent, result, ctx),
            Message::Discard(key) => {
                self.drafts.remove(&key);
                if self.editing.as_ref() == Some(&key) {
                    self.editing = None;
                }
                self.show_changes = false;
                self.page.reset();
            }
        }
        None
    }

    fn hints(&self, screen: &Screen<'_>) -> Vec<Hint> {
        let Some(place) = Self::key_of(screen) else { return Vec::new() };
        if self.editing.as_ref() == Some(&place) {
            return vec![("Ctrl-S", "save spec"), ("Esc", "stop editing"), ("Ctrl-O", "copy my text")];
        }
        let mut hints: Vec<Hint> = match self.page.current(&Choice::ALL).filter(|_| self.stale(&place)) {
            Some(choice) => vec![("Enter", choice.verb(self.show_changes)), ("e", "edit")],
            None => vec![("Enter", "edit")],
        };
        if self.dirty(&place) {
            hints.extend([("Ctrl-S", "save"), ("x", "discard")]);
        }
        hints.push(("y", "copy"));
        hints
    }

    fn editing(&self) -> bool {
        self.editing.is_some()
    }

    fn unsaved(&self) -> Option<String> {
        let mut keys: Vec<&Key> = self.drafts.iter().filter(|(_, draft)| draft.editor.is_dirty()).map(|(key, _)| key).collect();
        keys.sort();
        let named: Vec<String> = keys.iter().map(|(repo, file)| format!("{repo} {file}")).collect();
        (!named.is_empty()).then(|| format!("source edits: {}", named.join(", ")))
    }
}
