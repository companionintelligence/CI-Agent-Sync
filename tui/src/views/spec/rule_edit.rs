//! Editing one rule: the section of its spec from the ### heading to the next heading. A save
//! writes only that section, after a confirm that shows the change, and the console refuses it
//! when the section changed since the editor loaded it; then the choices are to keep the text,
//! use the file's version or copy the text. Open editors and their unsaved text are kept by
//! repository, file and rule, so moving elsewhere or a live update loses nothing, and a rule
//! that is no longer in the file under the same heading offers its text for copying.

use std::any::Any;
use std::collections::HashMap;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::layout::{Constraint, Layout, Position, Rect};
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use ratatui::Frame;

use crate::api::{ActionResult, ApiResult, SpecRule};
use crate::line_diff::line_diff;
use crate::store::JobStatus;
use crate::text;
use crate::theme::{Theme, Tone};
use crate::views::spec::Screen;
use crate::views::{Ctx, Handled, Hint, RenderCtx, ViewId};
use crate::widgets::confirm::ConfirmDialog;
use crate::widgets::diff::{diff_lines, DiffLabels, DiffOptions};
use crate::widgets::editor::{Editor, EditorOutcome};

/// One rule's editor: the repository, the spec file and the rule's key.
pub type Place = (String, String, String);

/// The job a save is, in the Activity panel.
const SAVE: &str = "Save rule";

const KEPT: &str = "Your text now applies to the rule as it is in the file. Save shows what it changes there.";

/// What the last save or reload said, above the editor.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Notice {
    /// The section changed in the file: the choices say what to do.
    Conflict(String),
    Error(String),
    Info(String),
}

/// What a conflict offers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Choice {
    Keep,
    Take,
    Copy,
}

impl Choice {
    const ALL: [Choice; 3] = [Choice::Keep, Choice::Take, Choice::Copy];

    fn label(self) -> &'static str {
        match self {
            Choice::Keep => "Keep my text",
            Choice::Take => "Use the file's version",
            Choice::Copy => "Copy my text",
        }
    }

    fn key(self) -> &'static str {
        match self {
            Choice::Keep => "k",
            Choice::Take => "u",
            Choice::Copy => "y",
        }
    }

    fn verb(self) -> &'static str {
        match self {
            Choice::Keep => "keep my text",
            Choice::Take => "use the file's version",
            Choice::Copy => "copy",
        }
    }
}

/// An open editor: the section it was loaded from, and the text as typed now.
struct Draft {
    heading: String,
    line: u64,
    crlf: bool,
    base: String,
    editor: Editor,
    notice: Option<Notice>,
}

impl Draft {
    fn new(heading: String, source: &SpecRule) -> Draft {
        Draft { heading, line: source.line, crlf: source.eol == "crlf", base: source.base.clone(), editor: Editor::new(&source.content), notice: None }
    }
}

enum Message {
    /// The section as it is in the file: for a new editor, or a reload that keeps the text or
    /// takes the file's.
    Loaded { place: Place, heading: String, reload: Option<bool>, result: ApiResult<SpecRule> },
    Saved { place: Place, sent: String, result: ApiResult<ActionResult> },
    /// A yes to dropping a draft.
    Discard(Place),
    /// A yes to replacing the text with the file's.
    Take(Place),
}

#[derive(Default)]
pub struct Edits {
    drafts: HashMap<Place, Draft>,
    /// The editor on show.
    focused: Option<Place>,
    /// The conflict's choices have the keys, at this one.
    choosing: Option<usize>,
    /// The editor to show when its rule arrives.
    wanted: Option<Place>,
    /// A save changed a rule's heading: its old place and the new key.
    renamed: Option<(Place, String)>,
    /// From the last draw, for the confirm's diff.
    theme: Option<Theme>,
    /// The choices' places, from the last draw.
    choices: Vec<(Rect, Choice)>,
}

fn saving(ctx: &Ctx<'_>, repo: &str) -> bool {
    ctx.store.jobs.iter().any(|job| job.kind == SAVE && job.repo == repo && job.status == JobStatus::Running)
}

fn load(place: Place, heading: String, reload: Option<bool>, ctx: &Ctx<'_>) {
    ctx.spawn(ViewId::Spec, move |api| {
        let result = api.spec_rule(&place.0, &place.1, &place.2);
        Message::Loaded { place, heading, reload, result }
    });
}

/// `message.` once: the server's sentences usually end with their own full stop.
fn sentence(message: &str) -> String {
    format!("{}.", message.trim_end().trim_end_matches('.'))
}

impl Edits {
    /// An editor is on show, so it has the keys.
    pub fn editing(&self) -> bool {
        self.focused.is_some()
    }

    /// Whether the rule at `place` has text that is not saved.
    pub fn dirty(&self, place: &Place) -> bool {
        self.drafts.get(place).is_some_and(|draft| draft.editor.is_dirty())
    }

    /// How many rules of a spec have unsaved text.
    pub fn count(&self, repo: &str, file: &str) -> usize {
        self.drafts.iter().filter(|(place, draft)| place.0 == repo && place.1 == file && draft.editor.is_dirty()).count()
    }

    /// What quitting would lose.
    pub fn unsaved(&self) -> Option<String> {
        let mut places: Vec<&Place> = self.drafts.iter().filter(|(_, draft)| draft.editor.is_dirty()).map(|(place, _)| place).collect();
        places.sort();
        let named: Vec<String> = places.iter().map(|place| format!("{} \"{}\" in {}", place.0, self.drafts[*place].heading, place.1)).collect();
        (!named.is_empty()).then(|| format!("rule edits: {}", named.join(", ")))
    }

    /// The drafts of rules `screen`'s spec no longer has under the same key, with headings.
    pub fn strays(&self, screen: &Screen<'_>) -> Vec<(Place, String)> {
        let (Some(file), Some(spec)) = (screen.file(), screen.spec()) else { return Vec::new() };
        let known = |key: &str| spec.stories.iter().any(|story| story.rules.iter().any(|rule| rule.key == key));
        let mut strays: Vec<(Place, String)> = self.drafts.iter().filter(|(place, draft)| place.0 == screen.repo && place.1 == file && !known(&place.2) && draft.editor.is_dirty()).map(|(place, draft)| (place.clone(), draft.heading.clone())).collect();
        strays.sort();
        strays
    }

    /// Show the editor of the rule at `place`, loading it first when there is none.
    pub fn open(&mut self, place: Place, heading: &str, ctx: &mut Ctx<'_>) {
        if self.drafts.contains_key(&place) {
            self.focus(place);
        } else if self.wanted.as_ref() != Some(&place) {
            self.wanted = Some(place.clone());
            load(place, heading.to_string(), None, ctx);
        }
    }

    fn focus(&mut self, place: Place) {
        self.choosing = self.drafts.get(&place).filter(|draft| matches!(draft.notice, Some(Notice::Conflict(_)))).map(|_| 0);
        self.focused = Some(place);
        self.wanted = None;
    }

    /// The address changed: give up the keys, keep what is not saved.
    pub fn leave(&mut self) {
        self.focused = None;
        self.choosing = None;
        self.wanted = None;
        self.drafts.retain(|_, draft| draft.editor.is_dirty());
    }

    /// The specs came again: close the editor of a rule the file no longer has under its key.
    /// Returns the place of text that was kept.
    pub fn check(&mut self, screen: &Screen<'_>, ctx: &mut Ctx<'_>) -> Option<Place> {
        let place = self.focused.clone()?;
        let here = place.0 == screen.repo && Some(place.1.as_str()) == screen.file() && screen.spec().is_none_or(|spec| spec.stories.iter().any(|story| story.rules.iter().any(|rule| rule.key == place.2)));
        if here {
            return None;
        }
        self.focused = None;
        self.choosing = None;
        if self.dirty(&place) {
            ctx.toast(Tone::Warn, "The rule is no longer in the file under the same heading. Your text is kept.");
            Some(place)
        } else {
            self.drafts.remove(&place);
            None
        }
    }

    /// Put a draft's text on the clipboard.
    pub fn copy(&self, place: &Place, ctx: &mut Ctx<'_>) {
        if let Some(draft) = self.drafts.get(place) {
            ctx.copy(draft.editor.text());
        }
    }

    /// Ask before dropping the draft at `place`.
    pub fn ask_discard(&mut self, place: Place, ctx: &mut Ctx<'_>) {
        let Some(draft) = self.drafts.get(&place) else { return };
        let words = format!("Your changes to {} are not saved. Closing the editor drops them.", draft.heading);
        ctx.confirm(ConfirmDialog::ask("Discard this draft?", move |ctx| ctx.send(ViewId::Spec, Message::Discard(place))).text(words).confirm_label("Discard draft").tone(Tone::Error));
    }

    /// A save that changed a heading, once: the old place and the new key.
    pub fn take_renamed(&mut self) -> Option<(Place, String)> {
        self.renamed.take()
    }

    fn close(&mut self, ctx: &mut Ctx<'_>) {
        let Some(place) = self.focused.clone() else { return };
        if self.dirty(&place) {
            self.ask_discard(place, ctx);
        } else {
            self.drop_draft(&place);
        }
    }

    fn drop_draft(&mut self, place: &Place) {
        self.drafts.remove(place);
        if self.focused.as_ref() == Some(place) {
            self.focused = None;
            self.choosing = None;
        }
    }

    /// Ask to write the section, showing the change.
    fn save(&mut self, ctx: &mut Ctx<'_>) {
        let Some(place) = self.focused.clone() else { return };
        let Some(draft) = self.drafts.get(&place) else { return };
        if !draft.editor.is_dirty() {
            ctx.toast(Tone::Info, "No changes to save");
            return;
        }
        if saving(ctx, &place.0) {
            ctx.toast(Tone::Info, "The save is running.");
            return;
        }
        let name = ctx.store.repo_name(&place.0).to_string();
        let words = format!("Writes only this rule's section of {} in {name}. The rest of the file keeps its bytes, and the changed rule shows up in Review until someone signs off.", place.1);
        let theme = self.theme.unwrap_or_else(Theme::plain);
        let content = draft.editor.text();
        let lines = diff_lines(&theme, &line_diff(draft.editor.original(), &content), DiffLabels { removed: "in the file", added: "your edit" }, DiffOptions::default());
        let base = draft.base.clone();
        let writes = format!("{} in {name}", place.1);
        let dialog = ConfirmDialog::new("Save this rule?").text(words).lines(lines).writes(writes).confirm_label(SAVE).on_confirm(move |confirmed, ctx| {
            ctx.track(
                SAVE,
                ViewId::Spec,
                move |api| {
                    let result = api.spec_rule_save(confirmed, &place.0, &place.1, &place.2, &base, &content);
                    Message::Saved { place, sent: content, result }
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

    fn choose(&mut self, choice: Choice, ctx: &mut Ctx<'_>) {
        let Some(place) = self.focused.clone() else { return };
        let Some(draft) = self.drafts.get(&place) else { return };
        match choice {
            Choice::Copy => ctx.copy(draft.editor.text()),
            Choice::Keep => {
                self.choosing = None;
                load(place, draft.heading.clone(), Some(true), ctx);
            }
            Choice::Take if draft.editor.is_dirty() => {
                let words = format!("Your text is replaced by the rule as it is in {} now.", place.1);
                ctx.confirm(ConfirmDialog::ask("Use the file's version?", move |ctx| ctx.send(ViewId::Spec, Message::Take(place))).text(words).confirm_label("Use the file's version").tone(Tone::Error));
            }
            Choice::Take => {
                self.choosing = None;
                load(place, draft.heading.clone(), Some(false), ctx);
            }
        }
    }

    pub fn handle_key(&mut self, key: KeyEvent, ctx: &mut Ctx<'_>) -> Handled {
        let Some(place) = self.focused.clone() else { return Handled::No };
        let control = key.modifiers.contains(KeyModifiers::CONTROL);
        if let Some(at) = self.choosing {
            let count = Choice::ALL.len();
            match key.code {
                KeyCode::Left | KeyCode::Up | KeyCode::BackTab => self.choosing = Some((at + count - 1) % count),
                KeyCode::Right | KeyCode::Down | KeyCode::Tab => self.choosing = Some((at + 1) % count),
                KeyCode::Enter => self.choose(Choice::ALL[at], ctx),
                KeyCode::Char('k') if !control => self.choose(Choice::Keep, ctx),
                KeyCode::Char('u') if !control => self.choose(Choice::Take, ctx),
                KeyCode::Char('y') if !control => self.choose(Choice::Copy, ctx),
                KeyCode::Esc => self.choosing = None,
                _ => return Handled::No,
            }
            return Handled::Yes;
        }
        match key.code {
            KeyCode::Char('s') if control => self.save(ctx),
            KeyCode::Char('o') if control => self.copy(&place, ctx),
            KeyCode::Esc => self.close(ctx),
            _ => {
                let Some(draft) = self.drafts.get_mut(&place) else { return Handled::No };
                if draft.editor.handle_key(key) == EditorOutcome::Ignored {
                    return Handled::No;
                }
            }
        }
        Handled::Yes
    }

    pub fn handle_mouse(&mut self, mouse: MouseEvent, ctx: &mut Ctx<'_>) -> Handled {
        match mouse.kind {
            MouseEventKind::Down(MouseButton::Left) => {
                let at = Position { x: mouse.column, y: mouse.row };
                match self.choices.iter().find(|(rect, _)| rect.contains(at)).map(|(_, choice)| *choice) {
                    Some(choice) => self.choose(choice, ctx),
                    None => return Handled::No,
                }
            }
            MouseEventKind::ScrollUp | MouseEventKind::ScrollDown => {
                let Some(draft) = self.focused.as_ref().and_then(|place| self.drafts.get_mut(place)) else { return Handled::No };
                let code = if mouse.kind == MouseEventKind::ScrollUp { KeyCode::Up } else { KeyCode::Down };
                for _ in 0..3 {
                    draft.editor.handle_key(KeyEvent::from(code));
                }
            }
            _ => return Handled::No,
        }
        Handled::Yes
    }

    pub fn paste(&mut self, pasted: &str) -> Handled {
        match self.focused.as_ref().and_then(|place| self.drafts.get_mut(place)) {
            Some(draft) => {
                draft.editor.insert_str(pasted);
                self.choosing = None;
                Handled::Yes
            }
            None => Handled::No,
        }
    }

    pub fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        self.theme = Some(*cx.theme);
        self.choices.clear();
        let Some(place) = self.focused.clone() else { return };
        let choosing = self.choosing;
        let Some(draft) = self.drafts.get_mut(&place) else { return };
        let theme = cx.theme;
        let inner = Rect { x: area.x + 1, width: area.width.saturating_sub(2), ..area };
        let width = usize::from(inner.width).max(1);
        let title = Line::from(vec![Span::styled("Edit rule  ", theme.kicker()), Span::styled(text::owned(&draft.heading), theme.heading())]);
        let mut head = text::wrap_line(&title, width);
        if let Some(notice) = &draft.notice {
            let (mark, tone, words) = match notice {
                Notice::Conflict(words) => ("! ", Tone::Warn, words),
                Notice::Error(words) => ("✗ ", Tone::Error, words),
                Notice::Info(words) => ("· ", Tone::Info, words),
            };
            head.extend(text::wrap_line(&Line::styled(format!("{mark}{}", text::clean(words)), theme.tone(tone)), width));
        }
        // The conflict's choices, on one row when they fit, else one each.
        let mut rows = Vec::new();
        if matches!(draft.notice, Some(Notice::Conflict(_))) {
            let labels: Vec<String> = Choice::ALL.iter().enumerate().map(|(index, choice)| format!("{}{}", if choosing == Some(index) { "▶ " } else { "  " }, choice.label())).collect();
            let together = labels.iter().map(|label| text::width(label) + 1).sum::<usize>() <= width;
            let mut spans = Vec::new();
            let mut column = 0;
            for (index, (choice, label)) in Choice::ALL.iter().zip(labels).enumerate() {
                let style = match choosing == Some(index) {
                    true if cx.focused => theme.focused(),
                    true => theme.selected(),
                    false => theme.link(),
                };
                let size = text::width(&label);
                let row = if together { 0 } else { index };
                self.choices.push((Rect { x: inner.x + column as u16, y: inner.y + (head.len() + row) as u16, width: size as u16, height: 1 }, *choice));
                if together {
                    column += size + 1;
                    spans.push(Span::styled(label, style));
                    spans.push(Span::raw(" "));
                } else {
                    rows.push(Line::styled(label, style));
                }
            }
            if together {
                rows.push(Line::from(spans));
            }
        }
        head.extend(rows);
        head.push(Line::default());
        let state = if draft.editor.is_dirty() { "unsaved changes" } else { "no changes" };
        let eol = if draft.crlf { "CRLF" } else { "LF" };
        let status = Line::styled(text::owned(&format!("{} · line {} · {eol} line endings kept · {state} · Ctrl-S saves", place.1, draft.line)), theme.muted());
        let status = text::wrap_line(&status, width);
        let [top, middle, bottom] = Layout::vertical([Constraint::Length(head.len() as u16), Constraint::Min(1), Constraint::Length(status.len() as u16)]).areas(inner);
        self.choices.retain(|(rect, _)| rect.y < top.bottom());
        frame.render_widget(Paragraph::new(head), top);
        draft.editor.render(frame, middle, theme, cx.focused && choosing.is_none());
        frame.render_widget(Paragraph::new(status), bottom);
    }

    pub fn hints(&self) -> Vec<Hint> {
        let Some(at) = self.choosing else {
            return vec![("Ctrl-S", "save rule"), ("Esc", "close"), ("Ctrl-O", "copy my text")];
        };
        let mut hints = vec![("Enter", Choice::ALL[at].verb())];
        hints.extend(Choice::ALL.iter().enumerate().filter(|(index, _)| *index != at).map(|(_, choice)| (choice.key(), choice.verb())));
        hints.push(("Esc", "edit"));
        hints
    }

    /// A load, a save or a yes of this editor's; any other message comes back.
    pub fn handle_message(&mut self, message: Box<dyn Any + Send>, ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        let message = match message.downcast::<Message>() {
            Ok(message) => *message,
            Err(other) => return Some(other),
        };
        match message {
            Message::Loaded { place, heading, reload: None, result } => {
                if self.wanted.as_ref() == Some(&place) {
                    self.wanted = None;
                    match result {
                        Ok(source) => {
                            self.drafts.insert(place.clone(), Draft::new(heading, &source));
                            self.focus(place);
                        }
                        Err(error) => ctx.toast(Tone::Error, format!("Could not open the rule: {}", error.message)),
                    }
                }
            }
            Message::Loaded { place, reload: Some(keep), result, .. } => {
                if let Some(draft) = self.drafts.get_mut(&place) {
                    match result {
                        Ok(source) => {
                            draft.line = source.line;
                            draft.crlf = source.eol == "crlf";
                            draft.base = source.base.clone();
                            if keep {
                                draft.editor.rebase(&source.content);
                                draft.notice = Some(Notice::Info(KEPT.into()));
                            } else {
                                draft.editor = Editor::new(&source.content);
                                draft.notice = None;
                            }
                        }
                        Err(error) => draft.notice = Some(Notice::Error(format!("{} Copy your text before you close the editor.", sentence(&error.message)))),
                    }
                }
            }
            Message::Saved { place, sent, result } => self.saved(place, sent, result, ctx),
            Message::Discard(place) => self.drop_draft(&place),
            Message::Take(place) => {
                if let Some(draft) = self.drafts.get(&place) {
                    self.choosing = None;
                    load(place.clone(), draft.heading.clone(), Some(false), ctx);
                }
            }
        }
        None
    }

    fn saved(&mut self, place: Place, sent: String, result: ApiResult<ActionResult>, ctx: &mut Ctx<'_>) {
        let heading = self.drafts.get(&place).map(|draft| draft.heading.clone()).unwrap_or_else(|| place.2.clone());
        let on_show = self.focused.as_ref() == Some(&place);
        match result {
            Ok(result) => {
                let message = if result.message.is_empty() { format!("Saved {heading}") } else { result.message.clone() };
                ctx.toast(Tone::Ok, message);
                let renamed = result.rule.clone().filter(|rule| !rule.is_empty() && *rule != place.2);
                // Text typed while the save ran stays, as an edit of what was saved.
                let typed = self.drafts.get(&place).is_some_and(|draft| draft.editor.text() != sent);
                if typed {
                    if let Some(mut draft) = self.drafts.remove(&place) {
                        draft.editor.rebase(&sent);
                        draft.base = result.base.clone().unwrap_or_default();
                        draft.notice = Some(Notice::Info("Saved. The text typed since is not saved yet.".into()));
                        let to = (place.0.clone(), place.1.clone(), renamed.clone().unwrap_or_else(|| place.2.clone()));
                        if on_show {
                            self.focused = Some(to.clone());
                        }
                        self.drafts.insert(to, draft);
                    }
                } else {
                    self.drop_draft(&place);
                }
                ctx.changed(place.0.clone(), false);
                if let Some(rule) = renamed {
                    self.renamed = Some((place, rule));
                }
            }
            Err(error) => {
                let status = error.status;
                if status != 409 && status != 400 || !on_show {
                    ctx.toast(Tone::Error, error.message.clone());
                }
                if let Some(draft) = self.drafts.get_mut(&place) {
                    draft.notice = Some(if status == 409 { Notice::Conflict(error.message) } else { Notice::Error(error.message) });
                    if status == 409 && on_show {
                        self.choosing = Some(0);
                    }
                }
            }
        }
    }
}
