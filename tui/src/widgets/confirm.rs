//! The confirm dialog every write goes through, and a one-line prompt.
//!
//! A local action needs a [`Confirmed`]: proof that the user said yes to one write. Only this
//! module can make one, when the user confirms a [`ConfirmDialog`]; it is neither `Clone` nor
//! `Copy`, and each action method of `api::Client` takes it by value, so one yes sends one
//! write. The dialog says what will be written and where, like the web console's confirm
//! dialogs, and starts with Cancel focused: `y` (or Enter on the confirm button) confirms,
//! `n` or Esc cancels. Until it has been drawn only `n` and Esc are heard, so keys typed
//! ahead cannot answer a question nobody has seen.
//!
//! [`ConfirmDialog::ask`] is the same dialog for a choice that writes nothing (quit with
//! unsaved edits, say): its callback gets no `Confirmed`.

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Clear, Paragraph};
use ratatui::Frame;

use crate::app::Ctx;
use crate::text;
use crate::theme::{Theme, Tone};
use crate::widgets::editor::LineInput;
use crate::widgets::{centered, ScrollView};

/// Proof that the user confirmed one write. Made only by [`ConfirmDialog`]; consumed by the
/// action it allows.
#[derive(Debug)]
pub struct Confirmed {
    _private: (),
}

type OnConfirm = Box<dyn FnOnce(Confirmed, &mut Ctx<'_>)>;
type OnYes = Box<dyn FnOnce(&mut Ctx<'_>)>;
type Validate = Box<dyn Fn(&str) -> Option<String>>;
type OnSubmit = Box<dyn FnOnce(String, &mut Ctx<'_>)>;

enum Then {
    Write(OnConfirm),
    Yes(OnYes),
}

/// What a dialog's keys did.
#[derive(Debug, PartialEq, Eq)]
pub enum DialogOutcome {
    /// Still open.
    Open,
    /// Closed without doing anything.
    Cancelled,
    /// Closed with a yes: [`ConfirmDialog::accept`] runs the callback.
    Accepted,
}

/// A modal question before a write: the title, what happens, what is written where, and a
/// confirm label that names the action ("Save rule", "Run checks").
pub struct ConfirmDialog {
    pub title: String,
    pub body: Vec<Line<'static>>,
    /// Each path or place written, shown as a list under "Writes".
    pub writes: Vec<String>,
    pub confirm_label: String,
    cancel_label: String,
    /// What the footer calls `y` and `n`.
    words: (&'static str, &'static str),
    pub tone: Tone,
    then: Option<Then>,
    confirm_focused: bool,
    /// Drawn on top of the screen at least once: only then can it be answered with a yes.
    shown: bool,
    scroll: ScrollView,
}

impl ConfirmDialog {
    /// A dialog before a write; set the callback with [`ConfirmDialog::on_confirm`].
    pub fn new(title: impl Into<String>) -> ConfirmDialog {
        ConfirmDialog { title: title.into(), body: Vec::new(), writes: Vec::new(), confirm_label: "Confirm".into(), cancel_label: "Cancel".into(), words: ("confirm", "cancel"), tone: Tone::Accent, then: None, confirm_focused: false, shown: false, scroll: ScrollView::default() }
    }

    /// A yes/no question that writes nothing.
    pub fn ask(title: impl Into<String>, on_yes: impl FnOnce(&mut Ctx<'_>) + 'static) -> ConfirmDialog {
        let mut dialog = ConfirmDialog::new(title);
        dialog.then = Some(Then::Yes(Box::new(on_yes)));
        dialog
    }

    /// A paragraph of the body (server text is cleaned).
    pub fn text(mut self, paragraph: impl AsRef<str>) -> ConfirmDialog {
        if !self.body.is_empty() {
            self.body.push(Line::default());
        }
        for line in text::clean(paragraph.as_ref()).split('\n') {
            self.body.push(Line::from(line.to_string()));
        }
        self
    }

    /// Styled lines for the body (a diff, a list of files).
    pub fn lines(mut self, lines: Vec<Line<'static>>) -> ConfirmDialog {
        if !self.body.is_empty() {
            self.body.push(Line::default());
        }
        self.body.extend(lines);
        self
    }

    /// A place this action writes, such as `spec/notes/index.md in demo-notes`.
    pub fn writes(mut self, place: impl Into<String>) -> ConfirmDialog {
        self.writes.push(place.into());
        self
    }

    pub fn confirm_label(mut self, label: impl Into<String>) -> ConfirmDialog {
        self.confirm_label = label.into();
        self
    }

    /// Name the other button, and what the footer calls `y` and `n`: a result to read, with
    /// one thing to do with it, closes with "Done".
    pub fn buttons(mut self, cancel_label: impl Into<String>, words: (&'static str, &'static str)) -> ConfirmDialog {
        self.cancel_label = cancel_label.into();
        self.words = words;
        self
    }

    /// Whether a yes writes something.
    pub fn writes_on_yes(&self) -> bool {
        matches!(self.then, Some(Then::Write(_)))
    }

    /// The keys, for the footer.
    pub fn hints(&self) -> Vec<(&'static str, &'static str)> {
        vec![("y", self.words.0), ("n/Esc", self.words.1), ("Tab", "switch button"), ("↑↓", "scroll")]
    }

    /// The tone of the confirm button: `Tone::Error` for a destructive choice.
    pub fn tone(mut self, tone: Tone) -> ConfirmDialog {
        self.tone = tone;
        self
    }

    /// What to do on yes. The `Confirmed` goes to exactly one action.
    pub fn on_confirm(mut self, on_confirm: impl FnOnce(Confirmed, &mut Ctx<'_>) + 'static) -> ConfirmDialog {
        self.then = Some(Then::Write(Box::new(on_confirm)));
        self
    }

    /// The dialog has been drawn on top of the screen.
    pub(crate) fn mark_shown(&mut self) {
        self.shown = true;
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> DialogOutcome {
        match key.code {
            KeyCode::Esc | KeyCode::Char('n') | KeyCode::Char('N') => DialogOutcome::Cancelled,
            KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => DialogOutcome::Cancelled,
            // Not on screen yet: nothing to agree to, and Cancel stays focused.
            _ if !self.shown => DialogOutcome::Open,
            KeyCode::Char('y') | KeyCode::Char('Y') => DialogOutcome::Accepted,
            KeyCode::Enter => {
                if self.confirm_focused {
                    DialogOutcome::Accepted
                } else {
                    DialogOutcome::Cancelled
                }
            }
            KeyCode::Tab | KeyCode::BackTab | KeyCode::Left | KeyCode::Right | KeyCode::Char('h') | KeyCode::Char('l') => {
                self.confirm_focused = !self.confirm_focused;
                DialogOutcome::Open
            }
            _ => {
                self.scroll.handle_key(key);
                DialogOutcome::Open
            }
        }
    }

    /// Run the callback after a yes.
    pub fn accept(mut self, ctx: &mut Ctx<'_>) {
        match self.then.take() {
            Some(Then::Write(on_confirm)) => on_confirm(Confirmed { _private: () }, ctx),
            Some(Then::Yes(on_yes)) => on_yes(ctx),
            None => {}
        }
    }

    /// The lines inside the dialog: body, then the places written.
    fn content(&self, theme: &Theme) -> Vec<Line<'static>> {
        let mut lines = self.body.clone();
        if !self.writes.is_empty() {
            if !lines.is_empty() {
                lines.push(Line::default());
            }
            lines.push(Line::styled("Writes", theme.kicker()));
            for place in &self.writes {
                lines.push(Line::from(vec![Span::styled("  + ", theme.added()), Span::raw(text::owned(place))]));
            }
        }
        lines
    }

    /// Draw centred over `area`; returns the button rectangles (cancel, confirm) for clicks.
    pub fn render(&mut self, frame: &mut Frame<'_>, area: Rect, theme: &Theme) -> (Rect, Rect) {
        let content = self.content(theme);
        let width = area.width.saturating_sub(4).clamp(20, 76);
        let inner_width = width.saturating_sub(4) as usize;
        let wanted = text::wrapped_height(&content, inner_width) as u16 + 6;
        let rect = centered(area, width, wanted.min(area.height.saturating_sub(2)).max(7));
        frame.render_widget(Clear, rect);
        let block = Block::bordered().border_type(BorderType::Rounded).border_style(theme.border_focused()).style(theme.popover()).title(Span::styled(format!(" {} ", text::clean(&self.title)), theme.heading()));
        let inner = block.inner(rect);
        frame.render_widget(block, rect);
        let [body, _, buttons, keys] = Layout::vertical([Constraint::Min(1), Constraint::Length(1), Constraint::Length(1), Constraint::Length(1)]).areas(inner.inner(ratatui::layout::Margin { horizontal: 1, vertical: 0 }));
        self.scroll.render(frame, body, &content, theme);
        let cancel_label = format!(" {} ", text::clean(&self.cancel_label));
        let confirm_label = format!(" {} ", text::clean(&self.confirm_label));
        let focus = |on: bool, base: ratatui::style::Style| if on { theme.focused() } else { base };
        let cancel_width = text::width(&cancel_label) as u16;
        let confirm_width = text::width(&confirm_label) as u16;
        let confirm_rect = Rect { x: buttons.right().saturating_sub(confirm_width), y: buttons.y, width: confirm_width.min(buttons.width), height: 1 };
        let cancel_rect = Rect { x: confirm_rect.x.saturating_sub(cancel_width + 2), y: buttons.y, width: cancel_width, height: 1 };
        frame.render_widget(Paragraph::new(Span::styled(cancel_label, focus(!self.confirm_focused, theme.text()))), cancel_rect);
        frame.render_widget(Paragraph::new(Span::styled(confirm_label, focus(self.confirm_focused, theme.pill(self.tone)))), confirm_rect);
        let hints = Line::from(vec![Span::styled("y", theme.key()), Span::styled(format!(" {}  ", self.words.0), theme.muted()), Span::styled("n/Esc", theme.key()), Span::styled(format!(" {}  ", self.words.1), theme.muted()), Span::styled("Tab", theme.key()), Span::styled(" switch", theme.muted())]);
        frame.render_widget(Paragraph::new(hints), keys);
        (cancel_rect, confirm_rect)
    }
}

/// A one-line question: a name for a new spec, a folder for a new project.
pub struct Prompt {
    pub title: String,
    pub label: String,
    pub hint: Option<String>,
    pub input: LineInput,
    pub error: Option<String>,
    validate: Option<Validate>,
    on_submit: Option<OnSubmit>,
}

impl Prompt {
    pub fn new(title: impl Into<String>, label: impl Into<String>) -> Prompt {
        Prompt { title: title.into(), label: label.into(), hint: None, input: LineInput::default(), error: None, validate: None, on_submit: None }
    }

    pub fn value(mut self, value: impl Into<String>) -> Prompt {
        self.input = LineInput::new(&value.into());
        self
    }

    pub fn hint(mut self, hint: impl Into<String>) -> Prompt {
        self.hint = Some(hint.into());
        self
    }

    /// Checked on Enter: `Some(message)` keeps the prompt open with the message.
    pub fn validate(mut self, validate: impl Fn(&str) -> Option<String> + 'static) -> Prompt {
        self.validate = Some(Box::new(validate));
        self
    }

    /// What to do with the text (a plan request, then a confirm dialog, for a write).
    pub fn on_submit(mut self, on_submit: impl FnOnce(String, &mut Ctx<'_>) + 'static) -> Prompt {
        self.on_submit = Some(Box::new(on_submit));
        self
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> DialogOutcome {
        match key.code {
            KeyCode::Esc => DialogOutcome::Cancelled,
            KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => DialogOutcome::Cancelled,
            KeyCode::Enter => {
                let value = self.input.text().trim().to_string();
                if let Some(message) = self.validate.as_ref().and_then(|validate| validate(&value)) {
                    self.error = Some(message);
                    return DialogOutcome::Open;
                }
                DialogOutcome::Accepted
            }
            _ => {
                if self.input.handle_key(key) {
                    self.error = None;
                }
                DialogOutcome::Open
            }
        }
    }

    pub fn paste(&mut self, text: &str) {
        self.input.insert_str(text);
        self.error = None;
    }

    pub fn accept(mut self, ctx: &mut Ctx<'_>) {
        let value = self.input.text().trim().to_string();
        if let Some(on_submit) = self.on_submit.take() {
            on_submit(value, ctx);
        }
    }

    pub fn render(&mut self, frame: &mut Frame<'_>, area: Rect, theme: &Theme) {
        let width = area.width.saturating_sub(4).clamp(20, 70);
        let inner_width = width.saturating_sub(4) as usize;
        let hint_rows = self.hint.as_deref().map(|hint| text::wrap(hint, inner_width).len()).unwrap_or(0) as u16;
        let error_rows = self.error.as_deref().map(|error| text::wrap(error, inner_width.saturating_sub(2)).len()).unwrap_or(0) as u16;
        let rect = centered(area, width, 6 + hint_rows + error_rows);
        frame.render_widget(Clear, rect);
        let block = Block::bordered().border_type(BorderType::Rounded).border_style(theme.border_focused()).style(theme.popover()).title(Span::styled(format!(" {} ", text::clean(&self.title)), theme.heading()));
        let inner = block.inner(rect).inner(ratatui::layout::Margin { horizontal: 1, vertical: 0 });
        frame.render_widget(block, rect);
        let [label, input, hint, error, keys] = Layout::vertical([Constraint::Length(1), Constraint::Length(1), Constraint::Length(hint_rows), Constraint::Length(error_rows), Constraint::Length(1)]).areas(inner);
        frame.render_widget(Paragraph::new(Span::styled(text::owned(&self.label), theme.text())), label);
        self.input.render(frame, input, theme, true);
        if let Some(text) = &self.hint {
            frame.render_widget(Paragraph::new(text::wrap(text, inner_width).into_iter().map(|line| Line::styled(line, theme.muted())).collect::<Vec<_>>()), hint);
        }
        if let Some(message) = &self.error {
            let mut lines: Vec<Line<'static>> = Vec::new();
            for (index, row) in text::wrap(message, inner_width.saturating_sub(2)).into_iter().enumerate() {
                let mark = if index == 0 { "✗ " } else { "  " };
                lines.push(Line::from(vec![Span::styled(mark, theme.tone(Tone::Error)), Span::styled(row, theme.tone(Tone::Error))]));
            }
            frame.render_widget(Paragraph::new(lines), error);
        }
        let hints = Line::from(vec![Span::styled("Enter", theme.key()), Span::styled(" continue  ", theme.muted()), Span::styled("Esc", theme.key()), Span::styled(" cancel", theme.muted())]);
        frame.render_widget(Paragraph::new(hints), keys);
    }
}
