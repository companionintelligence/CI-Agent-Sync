//! Text editing: a multi-line [`Editor`] for a spec or a rule, and a single-line
//! [`LineInput`] for prompts and the palette.
//!
//! The cursor moves by grapheme and lines scroll sideways rather than wrap, so a column is a
//! column; a line that runs past the right edge ends in `›`, so nothing is hidden silently.
//! Keys: arrows, Home/End, PageUp/PageDown, Ctrl-Home/Ctrl-End, Backspace, Delete, Enter,
//! Tab (two spaces), Ctrl-Z undo, Ctrl-Y redo; pasted text arrives whole (bracketed paste).
//! The editor never saves: the view asks for a confirm and sends the text.

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use ratatui::Frame;
use unicode_segmentation::UnicodeSegmentation;

use crate::text;
use crate::theme::Theme;

const UNDO_LIMIT: usize = 200;

/// What a key did to an [`Editor`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditorOutcome {
    /// The text changed.
    Changed,
    /// Only the cursor moved.
    Moved,
    /// Not an editor key: the view may use it (Esc, Ctrl-S, Shift-Tab, …).
    Ignored,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Snapshot {
    lines: Vec<String>,
    row: usize,
    col: usize,
}

/// A multi-line text editor.
#[derive(Clone, Debug)]
pub struct Editor {
    lines: Vec<String>,
    /// Cursor: line, and grapheme index in the line.
    row: usize,
    col: usize,
    /// The column the cursor wants when moving up and down through shorter lines.
    want: usize,
    top: usize,
    left: usize,
    original: String,
    trailing_newline: bool,
    undo: Vec<Snapshot>,
    redo: Vec<Snapshot>,
    page: usize,
}

fn graphemes(line: &str) -> usize {
    line.graphemes(true).count()
}

/// Byte offset of grapheme `index` in `line` (its length past the end).
fn byte_at(line: &str, index: usize) -> usize {
    line.grapheme_indices(true).nth(index).map(|(at, _)| at).unwrap_or(line.len())
}

/// The column the grapheme at `index` is drawn at: tabs before it count to their tab stop.
fn width_before(line: &str, index: usize) -> usize {
    text::width(&text::clean(&line[..byte_at(line, index)]))
}

impl Editor {
    /// An editor holding `content`; CRLF becomes LF (the server keeps each file's own endings).
    /// Tabs stay in the text and are expanded only where it is drawn, so saving keeps them.
    pub fn new(content: &str) -> Editor {
        let normalised = content.replace("\r\n", "\n");
        let trailing_newline = normalised.ends_with('\n');
        let body = normalised.strip_suffix('\n').unwrap_or(&normalised);
        let lines: Vec<String> = body.split('\n').map(str::to_string).collect();
        Editor { lines, row: 0, col: 0, want: 0, top: 0, left: 0, original: normalised.clone(), trailing_newline, undo: Vec::new(), redo: Vec::new(), page: 10 }
    }

    /// The text, with the final line break it was loaded with.
    pub fn text(&self) -> String {
        let mut text = self.lines.join("\n");
        if self.trailing_newline {
            text.push('\n');
        }
        text
    }

    /// Whether the text differs from what was loaded (or last marked saved).
    pub fn is_dirty(&self) -> bool {
        self.text() != self.original
    }

    /// After a save: the current text is the new original.
    pub fn mark_saved(&mut self) {
        self.original = self.text();
    }

    /// The text as loaded or last saved.
    pub fn original(&self) -> &str {
        &self.original
    }

    /// Keep the text as typed, now as an edit of `original` (the file moved on, or part of it
    /// was saved).
    pub fn rebase(&mut self, original: &str) {
        self.original = original.replace("\r\n", "\n");
    }

    /// Cursor line and column, 1-based, for a status line.
    pub fn cursor(&self) -> (usize, usize) {
        (self.row + 1, self.col + 1)
    }

    pub fn line_count(&self) -> usize {
        self.lines.len()
    }

    fn snapshot(&self) -> Snapshot {
        Snapshot { lines: self.lines.clone(), row: self.row, col: self.col }
    }

    fn remember(&mut self) {
        self.undo.push(self.snapshot());
        if self.undo.len() > UNDO_LIMIT {
            self.undo.remove(0);
        }
        self.redo.clear();
    }

    fn restore(&mut self, snapshot: Snapshot) {
        self.lines = snapshot.lines;
        self.row = snapshot.row.min(self.lines.len() - 1);
        self.col = snapshot.col.min(graphemes(&self.lines[self.row]));
        self.want = self.col;
    }

    /// Insert text at the cursor (typing or a paste); CRLF and tabs are normalised.
    pub fn insert_str(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        self.remember();
        let clean = text.replace("\r\n", "\n").replace('\r', "\n").replace('\t', "  ");
        let line = &self.lines[self.row];
        let at = byte_at(line, self.col);
        let (before, after) = (line[..at].to_string(), line[at..].to_string());
        let mut pieces: Vec<&str> = clean.split('\n').collect();
        let last = pieces.pop().unwrap_or_default();
        if pieces.is_empty() {
            self.lines[self.row] = format!("{before}{last}{after}");
            self.col += graphemes(last);
        } else {
            let mut new_lines = vec![format!("{before}{}", pieces[0])];
            new_lines.extend(pieces[1..].iter().map(|piece| piece.to_string()));
            new_lines.push(format!("{last}{after}"));
            let count = new_lines.len();
            self.lines.splice(self.row..=self.row, new_lines);
            self.row += count - 1;
            self.col = graphemes(last);
        }
        self.want = self.col;
    }

    fn backspace(&mut self) -> bool {
        if self.col > 0 {
            self.remember();
            let line = &mut self.lines[self.row];
            let start = byte_at(line, self.col - 1);
            let end = byte_at(line, self.col);
            line.replace_range(start..end, "");
            self.col -= 1;
        } else if self.row > 0 {
            self.remember();
            let line = self.lines.remove(self.row);
            self.row -= 1;
            self.col = graphemes(&self.lines[self.row]);
            self.lines[self.row].push_str(&line);
        } else {
            return false;
        }
        self.want = self.col;
        true
    }

    fn delete(&mut self) -> bool {
        let length = graphemes(&self.lines[self.row]);
        if self.col < length {
            self.remember();
            let line = &mut self.lines[self.row];
            let start = byte_at(line, self.col);
            let end = byte_at(line, self.col + 1);
            line.replace_range(start..end, "");
        } else if self.row + 1 < self.lines.len() {
            self.remember();
            let next = self.lines.remove(self.row + 1);
            self.lines[self.row].push_str(&next);
        } else {
            return false;
        }
        true
    }

    fn move_to(&mut self, row: usize, col: usize, keep_want: bool) {
        self.row = row.min(self.lines.len() - 1);
        self.col = col.min(graphemes(&self.lines[self.row]));
        if !keep_want {
            self.want = self.col;
        }
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> EditorOutcome {
        let control = key.modifiers.contains(KeyModifiers::CONTROL);
        let alt = key.modifiers.contains(KeyModifiers::ALT);
        let length = graphemes(&self.lines[self.row]);
        match key.code {
            KeyCode::Char('z') if control => {
                return match self.undo.pop() {
                    Some(snapshot) => {
                        self.redo.push(self.snapshot());
                        self.restore(snapshot);
                        EditorOutcome::Changed
                    }
                    None => EditorOutcome::Moved,
                };
            }
            KeyCode::Char('y') if control => {
                return match self.redo.pop() {
                    Some(snapshot) => {
                        self.undo.push(self.snapshot());
                        self.restore(snapshot);
                        EditorOutcome::Changed
                    }
                    None => EditorOutcome::Moved,
                };
            }
            KeyCode::Char(c) if !control && !alt => {
                self.insert_str(c.encode_utf8(&mut [0; 4]));
                return EditorOutcome::Changed;
            }
            KeyCode::Enter if !control && !alt => {
                self.insert_str("\n");
                return EditorOutcome::Changed;
            }
            KeyCode::Tab if key.modifiers.is_empty() => {
                self.insert_str("  ");
                return EditorOutcome::Changed;
            }
            KeyCode::Backspace => return if self.backspace() { EditorOutcome::Changed } else { EditorOutcome::Moved },
            KeyCode::Delete => return if self.delete() { EditorOutcome::Changed } else { EditorOutcome::Moved },
            KeyCode::Left if self.col > 0 => self.move_to(self.row, self.col - 1, false),
            KeyCode::Left if self.row > 0 => {
                let row = self.row - 1;
                self.move_to(row, graphemes(&self.lines[row]), false);
            }
            KeyCode::Right if self.col < length => self.move_to(self.row, self.col + 1, false),
            KeyCode::Right if self.row + 1 < self.lines.len() => self.move_to(self.row + 1, 0, false),
            KeyCode::Left | KeyCode::Right => {}
            KeyCode::Up => self.move_to(self.row.saturating_sub(1), self.want, true),
            KeyCode::Down => self.move_to(self.row + 1, self.want, true),
            KeyCode::PageUp => self.move_to(self.row.saturating_sub(self.page.max(1)), self.want, true),
            KeyCode::PageDown => self.move_to(self.row + self.page.max(1), self.want, true),
            KeyCode::Home if control => self.move_to(0, 0, false),
            KeyCode::End if control => {
                let row = self.lines.len() - 1;
                self.move_to(row, graphemes(&self.lines[row]), false);
            }
            KeyCode::Home => self.move_to(self.row, 0, false),
            KeyCode::End => self.move_to(self.row, length, false),
            _ => return EditorOutcome::Ignored,
        }
        EditorOutcome::Moved
    }

    /// Draw with a line-number gutter; the cursor shows when `focused`.
    pub fn render(&mut self, frame: &mut Frame<'_>, area: Rect, theme: &Theme, focused: bool) {
        if area.width < 4 || area.height == 0 {
            return;
        }
        let digits = self.lines.len().to_string().len();
        let gutter = digits as u16 + 1;
        let text_width = area.width.saturating_sub(gutter + 1) as usize;
        let height = area.height as usize;
        self.page = height.saturating_sub(1).max(1);
        if self.row < self.top {
            self.top = self.row;
        } else if self.row >= self.top + height {
            self.top = self.row + 1 - height;
        }
        let cursor_x = width_before(&self.lines[self.row], self.col);
        if cursor_x < self.left {
            self.left = cursor_x;
        } else if text_width > 1 && cursor_x >= self.left + text_width - 1 {
            self.left = cursor_x + 2 - text_width;
        }
        let mut rows = Vec::with_capacity(height);
        for index in self.top..(self.top + height).min(self.lines.len()) {
            let line = text::clean(&self.lines[index]).into_owned();
            let (shown, cut_left, cut_right) = slice_columns(&line, self.left, text_width);
            let number_style = if index == self.row && focused { theme.key() } else { theme.muted() };
            let mut spans = vec![Span::styled(format!("{:>digits$} ", index + 1), number_style)];
            spans.push(Span::styled(if cut_left { "‹" } else { " " }, theme.muted()));
            spans.push(Span::styled(shown, theme.text()));
            if cut_right {
                spans.push(Span::styled("›", theme.muted()));
            }
            rows.push(Line::from(spans));
        }
        frame.render_widget(Paragraph::new(rows).style(theme.base()), area);
        if focused {
            let x = area.x + gutter + 1 + (cursor_x - self.left) as u16;
            let y = area.y + (self.row - self.top) as u16;
            if x < area.right() && y < area.bottom() {
                frame.set_cursor_position((x, y));
            }
        }
    }
}

/// The part of `line` from display column `left`, at most `width` columns, and whether text
/// is cut off on the left or the right. A cut on the right leaves the last column for a mark.
fn slice_columns(line: &str, left: usize, width: usize) -> (String, bool, bool) {
    let mut column = 0;
    let mut rest: Vec<(&str, usize)> = Vec::new();
    for grapheme in line.graphemes(true) {
        let w = text::width(grapheme);
        if column >= left {
            rest.push((grapheme, w));
        }
        column += w;
    }
    let total: usize = rest.iter().map(|(_, w)| w).sum();
    let limit = if total > width { width.saturating_sub(1) } else { width };
    let mut out = String::new();
    let mut used = 0;
    for (grapheme, w) in rest {
        if used + w > limit {
            break;
        }
        out.push_str(grapheme);
        used += w;
    }
    (out, left > 0, total > width)
}

/// A single-line input.
#[derive(Clone, Debug, Default)]
pub struct LineInput {
    value: String,
    /// Grapheme index of the cursor.
    cursor: usize,
    left: usize,
}

impl LineInput {
    pub fn new(value: &str) -> LineInput {
        let value: String = value.chars().filter(|c| !c.is_control()).collect();
        LineInput { cursor: graphemes(&value), value, left: 0 }
    }

    pub fn text(&self) -> &str {
        &self.value
    }

    pub fn set(&mut self, value: &str) {
        *self = LineInput::new(value);
    }

    /// Insert at the cursor; line breaks and control characters are dropped.
    pub fn insert_str(&mut self, text: &str) {
        let clean: String = text.chars().map(|c| if c == '\n' || c == '\r' || c == '\t' { ' ' } else { c }).filter(|c| !c.is_control()).collect();
        let at = byte_at(&self.value, self.cursor);
        self.value.insert_str(at, &clean);
        self.cursor += graphemes(&clean);
    }

    /// Editing keys; true when the text changed.
    pub fn handle_key(&mut self, key: KeyEvent) -> bool {
        let control = key.modifiers.contains(KeyModifiers::CONTROL);
        let length = graphemes(&self.value);
        match key.code {
            KeyCode::Char('u') if control => {
                self.value.clear();
                self.cursor = 0;
                return true;
            }
            KeyCode::Char('a') if control => self.cursor = 0,
            KeyCode::Char('e') if control => self.cursor = length,
            KeyCode::Char(c) if !control && !key.modifiers.contains(KeyModifiers::ALT) => {
                self.insert_str(c.encode_utf8(&mut [0; 4]));
                return true;
            }
            KeyCode::Backspace if self.cursor > 0 => {
                let start = byte_at(&self.value, self.cursor - 1);
                let end = byte_at(&self.value, self.cursor);
                self.value.replace_range(start..end, "");
                self.cursor -= 1;
                return true;
            }
            KeyCode::Delete if self.cursor < length => {
                let start = byte_at(&self.value, self.cursor);
                let end = byte_at(&self.value, self.cursor + 1);
                self.value.replace_range(start..end, "");
                return true;
            }
            KeyCode::Left => self.cursor = self.cursor.saturating_sub(1),
            KeyCode::Right => self.cursor = (self.cursor + 1).min(length),
            KeyCode::Home => self.cursor = 0,
            KeyCode::End => self.cursor = length,
            _ => {}
        }
        false
    }

    /// Draw as `› text` with the cursor when focused.
    pub fn render(&mut self, frame: &mut Frame<'_>, area: Rect, theme: &Theme, focused: bool) {
        if area.width < 3 {
            return;
        }
        let width = area.width.saturating_sub(3) as usize;
        let cursor_x = width_before(&self.value, self.cursor);
        if cursor_x < self.left {
            self.left = cursor_x;
        } else if cursor_x >= self.left + width {
            self.left = cursor_x + 1 - width;
        }
        let (shown, cut_left, cut_right) = slice_columns(&self.value, self.left, width);
        let line = Line::from(vec![
            Span::styled(if cut_left { "‹ " } else { "› " }, theme.key()),
            Span::styled(shown, theme.text()),
            Span::styled(if cut_right { "›" } else { "" }, theme.muted()),
        ]);
        frame.render_widget(Paragraph::new(line).style(theme.code()), area);
        if focused {
            frame.set_cursor_position((area.x + 2 + (cursor_x - self.left) as u16, area.y));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::from(code)
    }

    fn ctrl(c: char) -> KeyEvent {
        KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL)
    }

    fn typed(editor: &mut Editor, text: &str) {
        for c in text.chars() {
            if c == '\n' {
                editor.handle_key(key(KeyCode::Enter));
            } else {
                editor.handle_key(key(KeyCode::Char(c)));
            }
        }
    }

    #[test]
    fn edits_and_keeps_the_final_line_break() {
        let mut editor = Editor::new("# Notes\r\n\r\nA private notebook.\r\n");
        assert_eq!(editor.text(), "# Notes\n\nA private notebook.\n");
        assert!(!editor.is_dirty());
        editor.handle_key(key(KeyCode::End));
        typed(&mut editor, " app");
        assert_eq!(editor.text(), "# Notes app\n\nA private notebook.\n");
        assert!(editor.is_dirty());
        editor.handle_key(key(KeyCode::Down));
        editor.handle_key(key(KeyCode::Down));
        assert_eq!(editor.cursor(), (3, 12));
        editor.handle_key(ctrl('z'));
        editor.handle_key(ctrl('z'));
        editor.handle_key(ctrl('z'));
        editor.handle_key(ctrl('z'));
        assert_eq!(editor.text(), "# Notes\n\nA private notebook.\n");
        editor.handle_key(ctrl('y'));
        assert_eq!(editor.text(), "# Notes \n\nA private notebook.\n");
    }

    #[test]
    fn joins_and_splits_lines() {
        let mut editor = Editor::new("ab\ncd");
        editor.handle_key(key(KeyCode::Down));
        editor.handle_key(key(KeyCode::Home));
        editor.handle_key(key(KeyCode::Backspace));
        assert_eq!(editor.text(), "abcd");
        typed(&mut editor, "\n");
        assert_eq!(editor.text(), "ab\ncd");
        editor.handle_key(key(KeyCode::Up));
        editor.handle_key(key(KeyCode::End));
        editor.handle_key(key(KeyCode::Delete));
        assert_eq!(editor.text(), "abcd");
        editor.insert_str("X\r\nY\tZ");
        assert_eq!(editor.text(), "abX\nY  Zcd");
        assert_eq!(editor.cursor(), (2, 5));
    }

    #[test]
    fn keeps_tabs_and_draws_them_expanded() {
        let mut editor = Editor::new("a\tb\r\n\tc\r\n");
        assert_eq!(editor.text(), "a\tb\n\tc\n");
        assert!(!editor.is_dirty(), "a file with tabs is not changed by opening it");
        editor.handle_key(key(KeyCode::Right));
        editor.handle_key(key(KeyCode::Right));
        assert_eq!(editor.cursor(), (1, 3));
        assert_eq!(width_before("a\tb", 2), 4, "the cursor sits after the expanded tab");
        assert_eq!(slice_columns(&text::clean("a\tb"), 0, 10).0, "a   b");
        typed(&mut editor, "x");
        assert_eq!(editor.text(), "a\txb\n\tc\n");
    }

    #[test]
    fn moves_by_grapheme() {
        let mut editor = Editor::new("é🙂x");
        editor.handle_key(key(KeyCode::Right));
        editor.handle_key(key(KeyCode::Right));
        editor.handle_key(key(KeyCode::Backspace));
        assert_eq!(editor.text(), "éx");
        assert_eq!(editor.handle_key(key(KeyCode::Esc)), EditorOutcome::Ignored);
        assert_eq!(editor.handle_key(KeyEvent::new(KeyCode::Char('s'), KeyModifiers::CONTROL)), EditorOutcome::Ignored);
    }

    #[test]
    fn edits_a_single_line() {
        let mut input = LineInput::new("billing");
        input.handle_key(key(KeyCode::Char('s')));
        assert_eq!(input.text(), "billings");
        input.handle_key(key(KeyCode::Backspace));
        input.handle_key(key(KeyCode::Home));
        input.insert_str("new\nline");
        assert_eq!(input.text(), "new linebilling");
        input.handle_key(ctrl('u'));
        assert_eq!(input.text(), "");
    }

    #[test]
    fn slices_long_lines_with_marks() {
        assert_eq!(slice_columns("abcdef", 0, 4), ("abc".to_string(), false, true));
        assert_eq!(slice_columns("abcdef", 2, 10), ("cdef".to_string(), true, false));
        assert_eq!(slice_columns("abc", 0, 3), ("abc".to_string(), false, false));
    }
}
