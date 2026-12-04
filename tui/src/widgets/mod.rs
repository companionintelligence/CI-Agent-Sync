//! Widgets the views build with.
//!
//! - [`ScrollView`]: wrapped, scrollable text with a scrollbar; nothing is cut off.
//! - [`confirm`]: the confirm dialog every write goes through ([`confirm::Confirmed`]), and
//!   a one-line [`confirm::Prompt`].
//! - [`editor`]: a multi-line [`editor::Editor`] and a single-line [`editor::LineInput`].
//! - [`diff`]: a line diff with `+`/`-` marks, a legend and folded unchanged runs.
//! - [`table`]: a table whose cells wrap, with a selected row.
//! - [`toast`]: short-lived messages in the corner.
//! - [`palette`]: the command palette (jump to a view, copy a command).
//! - [`page`]: a scrolling page whose items the arrows and clicks select.
//! - helpers here: [`pill`], [`heading`], [`kv`], [`bullet`], [`hint_line`], [`centered`].

pub mod confirm;
pub mod diff;
pub mod editor;
pub mod page;
pub mod palette;
pub mod table;
pub mod toast;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEvent, MouseEventKind};
use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use ratatui::widgets::{Paragraph, Scrollbar, ScrollbarOrientation, ScrollbarState};
use ratatui::Frame;

use crate::text;
use crate::theme::{status_tone, tone_glyph, Theme, Tone};

pub use self::scroll::ScrollView;

/// A rectangle of `width` by `height` centred in `area` (clamped to it).
pub fn centered(area: Rect, width: u16, height: u16) -> Rect {
    let width = width.min(area.width);
    let height = height.min(area.height);
    Rect { x: area.x + (area.width - width) / 2, y: area.y + (area.height - height) / 2, width, height }
}

/// A status as a chip that reads without colour: `✓ ok`, `! warn`, `✗ error`.
pub fn pill(theme: &Theme, status: &str) -> Span<'static> {
    let tone = status_tone(status);
    Span::styled(format!("{} {}", tone_glyph(tone), text::clean(status)), theme.pill(tone))
}

/// A label in a tone, with the tone's glyph: `✓ Registry`, `· No lock file`.
pub fn tone_pill(theme: &Theme, tone: Tone, label: &str) -> Span<'static> {
    Span::styled(format!("{} {}", tone_glyph(tone), text::clean(label)), theme.pill(tone))
}

/// A section heading: a kicker word and a title, as the web console's panel heads.
pub fn heading(theme: &Theme, kicker: &str, title: &str) -> Vec<Line<'static>> {
    let mut lines = Vec::new();
    if !kicker.is_empty() {
        lines.push(Line::styled(text::owned(&kicker.to_uppercase()), theme.kicker()));
    }
    if !title.is_empty() {
        lines.push(Line::styled(text::owned(title), theme.heading()));
    }
    lines
}

/// `key: value` with the key muted.
pub fn kv(theme: &Theme, key: &str, value: &str) -> Line<'static> {
    Line::from(vec![Span::styled(format!("{}: ", text::clean(key)), theme.muted()), Span::styled(text::owned(value), theme.text())])
}

/// A list item: `• text`.
pub fn bullet(theme: &Theme, text_value: &str) -> Line<'static> {
    Line::from(vec![Span::styled("• ", theme.muted()), Span::styled(text::owned(text_value), theme.text())])
}

/// A command to copy, in the code colours with a `$` mark.
pub fn command(theme: &Theme, command: &str) -> Line<'static> {
    Line::from(vec![Span::styled("$ ", theme.muted()), Span::styled(text::owned(command), theme.code())])
}

/// Key hints for a footer or a panel: `key label · key label`.
pub fn hint_line(theme: &Theme, hints: &[(&str, &str)]) -> Line<'static> {
    let mut spans = Vec::new();
    for (index, (key, label)) in hints.iter().enumerate() {
        if index > 0 {
            spans.push(Span::styled("  ", theme.muted()));
        }
        spans.push(Span::styled(key.to_string(), theme.key()));
        spans.push(Span::styled(format!(" {label}"), theme.muted()));
    }
    Line::from(spans)
}

/// A paragraph of server text as lines, cleaned, in a style.
pub fn paragraph(text_value: &str, style: Style) -> Vec<Line<'static>> {
    text::clean(text_value).split('\n').map(|line| Line::styled(line.to_string(), style)).collect()
}

/// A message that loads: `Loading…`, or the failure with a `✗`.
pub fn loading_line(theme: &Theme, what: &str) -> Line<'static> {
    Line::styled(format!("Loading {what}…"), theme.muted())
}

pub fn error_lines(theme: &Theme, message: &str) -> Vec<Line<'static>> {
    let mut lines = Vec::new();
    for (index, row) in text::clean(message).split('\n').enumerate() {
        let mark = if index == 0 { "✗ " } else { "  " };
        lines.push(Line::from(vec![Span::styled(mark, theme.tone(Tone::Error)), Span::styled(row.to_string(), theme.tone(Tone::Error))]));
    }
    lines
}

mod scroll {
    use super::*;

    /// Wrapped, scrollable text. Pass the lines on every render; the view keeps the offset.
    /// Long lines wrap, and a scrollbar shows when there is more than fits.
    #[derive(Clone, Debug, Default)]
    pub struct ScrollView {
        pub offset: usize,
        /// Rows the content took and rows shown, at the last render.
        total: usize,
        page: usize,
        area: Rect,
    }

    impl ScrollView {
        pub fn new() -> ScrollView {
            ScrollView::default()
        }

        /// Draw `lines` into `area`, wrapped to its width less the scrollbar column.
        pub fn render(&mut self, frame: &mut Frame<'_>, area: Rect, lines: &[Line<'_>], theme: &Theme) {
            self.area = area;
            if area.width == 0 || area.height == 0 {
                return;
            }
            let full = self.wrap(lines, area.width as usize);
            let (rows, width) = if full.len() > area.height as usize { (self.wrap(lines, area.width.saturating_sub(1) as usize), area.width.saturating_sub(1)) } else { (full, area.width) };
            self.total = rows.len();
            self.page = area.height as usize;
            self.offset = self.offset.min(self.max_offset());
            let visible: Vec<Line<'static>> = rows.into_iter().skip(self.offset).take(self.page).collect();
            frame.render_widget(Paragraph::new(visible), Rect { width, ..area });
            if self.total > self.page {
                let mut state = ScrollbarState::new(self.max_offset()).position(self.offset).viewport_content_length(self.page);
                let bar = Scrollbar::new(ScrollbarOrientation::VerticalRight).begin_symbol(Some("▲")).end_symbol(Some("▼")).track_symbol(Some("│")).thumb_symbol("█").style(theme.muted());
                frame.render_stateful_widget(bar, area, &mut state);
            }
        }

        fn wrap(&self, lines: &[Line<'_>], width: usize) -> Vec<Line<'static>> {
            lines.iter().flat_map(|line| text::wrap_line(line, width)).collect()
        }

        pub fn max_offset(&self) -> usize {
            self.total.saturating_sub(self.page)
        }

        /// Rows the content took at the last render.
        pub fn total_rows(&self) -> usize {
            self.total
        }

        /// Rows shown at the last render.
        pub fn page_rows(&self) -> usize {
            self.page
        }

        /// The area of the last render, for mouse hit tests.
        pub fn area(&self) -> Rect {
            self.area
        }

        /// Whether more is above or below what shows.
        pub fn more(&self) -> (bool, bool) {
            (self.offset > 0, self.offset < self.max_offset())
        }

        pub fn scroll_by(&mut self, delta: isize) {
            let next = (self.offset as isize + delta).max(0) as usize;
            self.offset = next.min(self.max_offset());
        }

        pub fn scroll_to_top(&mut self) {
            self.offset = 0;
        }

        /// Bring content row `row` into view.
        pub fn reveal(&mut self, row: usize) {
            if row < self.offset {
                self.offset = row;
            } else if self.page > 0 && row >= self.offset + self.page {
                self.offset = row + 1 - self.page;
            }
        }

        /// Up, Down, PageUp, PageDown, Home, End, Space and the vi keys j and k. True when used.
        pub fn handle_key(&mut self, key: KeyEvent) -> bool {
            let page = self.page.max(2) as isize - 1;
            match key.code {
                KeyCode::Up | KeyCode::Char('k') if key.modifiers.is_empty() || key.code == KeyCode::Up => self.scroll_by(-1),
                KeyCode::Down | KeyCode::Char('j') if key.modifiers.is_empty() || key.code == KeyCode::Down => self.scroll_by(1),
                KeyCode::PageUp => self.scroll_by(-page),
                KeyCode::PageDown | KeyCode::Char(' ') => self.scroll_by(page),
                KeyCode::Char('u') if key.modifiers.contains(KeyModifiers::CONTROL) => self.scroll_by(-page / 2),
                KeyCode::Char('d') if key.modifiers.contains(KeyModifiers::CONTROL) => self.scroll_by(page / 2),
                KeyCode::Home | KeyCode::Char('g') => self.offset = 0,
                KeyCode::End | KeyCode::Char('G') => self.offset = self.max_offset(),
                _ => return false,
            }
            true
        }

        /// The wheel over the view's area. True when used.
        pub fn handle_mouse(&mut self, mouse: MouseEvent) -> bool {
            let inside = mouse.column >= self.area.x && mouse.column < self.area.right() && mouse.row >= self.area.y && mouse.row < self.area.bottom();
            if !inside {
                return false;
            }
            match mouse.kind {
                MouseEventKind::ScrollUp => self.scroll_by(-3),
                MouseEventKind::ScrollDown => self.scroll_by(3),
                _ => return false,
            }
            true
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::backend::TestBackend;
    use ratatui::Terminal;

    #[test]
    fn scrolls_wrapped_text_and_shows_a_scrollbar() {
        let mut terminal = Terminal::new(TestBackend::new(12, 4)).expect("terminal");
        let lines: Vec<Line<'static>> = (1..=10).map(|index| Line::from(format!("line {index} of the text"))).collect();
        let mut view = ScrollView::new();
        let theme = Theme::plain();
        terminal.draw(|frame| view.render(frame, frame.area(), &lines, &theme)).expect("draw");
        // Each line wraps to two rows at 11 columns (one is the scrollbar's): 20 rows, 4 shown.
        assert_eq!((view.total_rows(), view.page_rows()), (20, 4));
        assert_eq!(view.more(), (false, true));
        view.handle_key(KeyEvent::from(KeyCode::End));
        assert_eq!(view.offset, 16);
        terminal.draw(|frame| view.render(frame, frame.area(), &lines, &theme)).expect("draw");
        let buffer = terminal.backend().buffer().clone();
        let last: String = (0..12).map(|x| buffer[(x, 3)].symbol().to_string()).collect();
        assert!(last.starts_with("the text"), "{last:?}");
        assert!(last.ends_with('▼'), "{last:?}");
        assert_eq!(view.more(), (true, false));
    }
}
