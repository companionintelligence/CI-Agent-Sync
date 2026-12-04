//! A table whose cells wrap instead of being cut off, with a selected row.
//!
//! Columns get their natural width when the area allows; when it does not, each keeps its
//! minimum and the rest is shared by weight. A cell longer than its column wraps onto more
//! rows, so a row can be several lines high. The selected row is marked with `›` as well as a
//! highlight, and kept in view; the wheel scrolls and a click selects.

use ratatui::crossterm::event::{KeyCode, KeyEvent, MouseButton, MouseEvent, MouseEventKind};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::widgets::{Paragraph, Scrollbar, ScrollbarOrientation, ScrollbarState};
use ratatui::Frame;

use crate::text;
use crate::theme::Theme;

/// A column: its title, the narrowest it may get, how it shares spare room, and an optional
/// widest (0 for none).
#[derive(Clone, Debug)]
pub struct Column {
    pub title: String,
    pub min: u16,
    pub grow: u16,
    pub max: u16,
}

impl Column {
    pub fn new(title: impl Into<String>, min: u16) -> Column {
        Column { title: title.into(), min: min.max(1), grow: 1, max: 0 }
    }

    pub fn grow(mut self, grow: u16) -> Column {
        self.grow = grow;
        self
    }

    pub fn max(mut self, max: u16) -> Column {
        self.max = max;
        self
    }
}

const SPACING: u16 = 2;
const MARKER: u16 = 2;

/// Widths for `columns` in `available` columns, given each column's natural width.
pub fn column_widths(columns: &[Column], natural: &[u16], available: u16) -> Vec<u16> {
    let count = columns.len();
    if count == 0 {
        return Vec::new();
    }
    let space = available.saturating_sub(SPACING * (count as u16 - 1));
    let want: Vec<u16> = columns.iter().zip(natural).map(|(column, natural)| {
        let natural = (*natural).max(column.min);
        if column.max > 0 { natural.min(column.max) } else { natural }
    }).collect();
    if want.iter().map(|w| u32::from(*w)).sum::<u32>() <= u32::from(space) {
        return want;
    }
    let mins: Vec<u16> = columns.iter().zip(&want).map(|(column, want)| column.min.min(*want)).collect();
    let min_total: u32 = mins.iter().map(|w| u32::from(*w)).sum();
    if min_total >= u32::from(space) {
        // Not even the minimums fit: share the space by minimum, at least one column each.
        return mins.iter().map(|min| ((u32::from(*min) * u32::from(space) / min_total.max(1)) as u16).max(1)).collect();
    }
    let mut widths = mins;
    let mut left = u32::from(space) - min_total;
    loop {
        let open: Vec<usize> = (0..count).filter(|index| widths[*index] < want[*index] && columns[*index].grow > 0).collect();
        if open.is_empty() || left == 0 {
            break;
        }
        let weight: u32 = open.iter().map(|index| u32::from(columns[*index].grow)).sum();
        let mut given = 0;
        for index in &open {
            let share = (left * u32::from(columns[*index].grow) / weight).max(1);
            let room = u32::from(want[*index] - widths[*index]);
            let add = share.min(room).min(left - given);
            widths[*index] += add as u16;
            given += add;
        }
        if given == 0 {
            break;
        }
        left -= given;
    }
    widths
}

/// The selected row, the scroll offset, and where rows were drawn (for clicks).
#[derive(Clone, Debug, Default)]
pub struct TableView {
    selected: usize,
    offset: usize,
    len: usize,
    page: usize,
    rows_drawn: Vec<(usize, Rect)>,
    area: Rect,
}

impl TableView {
    pub fn new() -> TableView {
        TableView::default()
    }

    /// The selected row, or none when the table is empty.
    pub fn selected(&self) -> Option<usize> {
        (self.len > 0).then_some(self.selected.min(self.len - 1))
    }

    pub fn select(&mut self, index: usize) {
        self.selected = index;
    }

    /// Draw `rows` (one line per cell; long cells wrap) under a header of the column titles.
    pub fn render(&mut self, frame: &mut Frame<'_>, area: Rect, theme: &Theme, columns: &[Column], rows: &[Vec<Line<'static>>], focused: bool) {
        self.area = area;
        self.len = rows.len();
        self.rows_drawn.clear();
        if area.width <= MARKER + 1 || area.height < 2 || columns.is_empty() {
            return;
        }
        if self.len > 0 {
            self.selected = self.selected.min(self.len - 1);
        }
        let natural: Vec<u16> = columns
            .iter()
            .enumerate()
            .map(|(index, column)| {
                let cells = rows.iter().filter_map(|row| row.get(index)).map(|cell| cell.width()).max().unwrap_or(0);
                cells.max(text::width(&column.title)).min(u16::MAX as usize) as u16
            })
            .collect();
        let body_width = area.width.saturating_sub(MARKER + 1);
        let widths = column_widths(columns, &natural, body_width);

        // Header.
        let mut x = area.x + MARKER;
        for (column, width) in columns.iter().zip(&widths) {
            let rect = Rect { x, y: area.y, width: *width, height: 1 };
            frame.render_widget(Paragraph::new(Span::styled(text::truncate(&text::clean(&column.title), *width as usize), theme.kicker())), rect);
            x += width + SPACING;
        }

        // Rows, wrapped.
        let wrapped: Vec<Vec<Vec<Line<'static>>>> = rows.iter().map(|row| widths.iter().enumerate().map(|(index, width)| row.get(index).map(|cell| text::wrap_line(cell, *width as usize)).unwrap_or_default()).collect()).collect();
        let heights: Vec<usize> = wrapped.iter().map(|cells| cells.iter().map(Vec::len).max().unwrap_or(1).max(1)).collect();
        let body = Rect { x: area.x, y: area.y + 1, width: area.width.saturating_sub(1), height: area.height - 1 };
        self.page = body.height as usize;
        if self.selected < self.offset {
            self.offset = self.selected;
        }
        while self.offset < self.selected && heights[self.offset..=self.selected].iter().sum::<usize>() > self.page {
            self.offset += 1;
        }
        let mut y = body.y;
        for (index, cells) in wrapped.iter().enumerate().skip(self.offset) {
            if y >= body.bottom() {
                break;
            }
            let height = (heights[index] as u16).min(body.bottom() - y);
            let selected = index == self.selected;
            let style = if selected && focused { theme.focused() } else if selected { theme.selected() } else { theme.text() };
            let row_rect = Rect { x: body.x, y, width: body.width, height };
            if selected {
                frame.render_widget(Paragraph::new("").style(style), row_rect);
                frame.render_widget(Paragraph::new(Span::styled("›", style)), Rect { x: body.x, y, width: 1, height: 1 });
            }
            let mut x = body.x + MARKER;
            for (cell, width) in cells.iter().zip(&widths) {
                let lines: Vec<Line<'static>> = cell.iter().take(height as usize).cloned().collect();
                let paragraph = if selected { Paragraph::new(lines).style(style) } else { Paragraph::new(lines) };
                frame.render_widget(paragraph, Rect { x, y, width: *width, height });
                x += width + SPACING;
            }
            self.rows_drawn.push((index, row_rect));
            y += height;
        }
        let shown = self.rows_drawn.len();
        if shown < self.len {
            let mut state = ScrollbarState::new(self.len.saturating_sub(shown)).position(self.offset).viewport_content_length(shown);
            let bar = Scrollbar::new(ScrollbarOrientation::VerticalRight).begin_symbol(Some("▲")).end_symbol(Some("▼")).track_symbol(Some("│")).thumb_symbol("█").style(theme.muted());
            frame.render_stateful_widget(bar, Rect { x: area.x, y: body.y, width: area.width, height: body.height }, &mut state);
        }
    }

    /// Up, Down, j, k, PageUp, PageDown, Home, End. True when the selection moved.
    pub fn handle_key(&mut self, key: KeyEvent) -> bool {
        if self.len == 0 {
            return false;
        }
        let page = self.rows_drawn.len().max(1);
        let before = self.selected;
        match key.code {
            KeyCode::Up | KeyCode::Char('k') => self.selected = self.selected.saturating_sub(1),
            KeyCode::Down | KeyCode::Char('j') => self.selected = (self.selected + 1).min(self.len - 1),
            KeyCode::PageUp => self.selected = self.selected.saturating_sub(page),
            KeyCode::PageDown => self.selected = (self.selected + page).min(self.len - 1),
            KeyCode::Home | KeyCode::Char('g') => self.selected = 0,
            KeyCode::End | KeyCode::Char('G') => self.selected = self.len - 1,
            _ => return false,
        }
        self.selected != before || matches!(key.code, KeyCode::Up | KeyCode::Down | KeyCode::Char('j') | KeyCode::Char('k'))
    }

    /// A click selects the row under it (returned); the wheel moves the selection.
    pub fn handle_mouse(&mut self, mouse: MouseEvent) -> Option<usize> {
        let inside = mouse.column >= self.area.x && mouse.column < self.area.right() && mouse.row >= self.area.y && mouse.row < self.area.bottom();
        if !inside || self.len == 0 {
            return None;
        }
        match mouse.kind {
            MouseEventKind::Down(MouseButton::Left) => {
                let hit = self.rows_drawn.iter().find(|(_, rect)| mouse.row >= rect.y && mouse.row < rect.bottom()).map(|(index, _)| *index);
                if let Some(index) = hit {
                    self.selected = index;
                }
                hit
            }
            MouseEventKind::ScrollUp => {
                self.selected = self.selected.saturating_sub(1);
                None
            }
            MouseEventKind::ScrollDown => {
                self.selected = (self.selected + 1).min(self.len - 1);
                None
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::backend::TestBackend;
    use ratatui::Terminal;

    #[test]
    fn shares_width_by_weight_and_keeps_minimums() {
        let columns = [Column::new("Id", 4), Column::new("Detail", 10).grow(3), Column::new("Status", 6).max(8)];
        // Everything fits: natural widths.
        assert_eq!(column_widths(&columns, &[4, 20, 6], 60), vec![4, 20, 6]);
        // Too narrow: minimums, then the rest to the growing column.
        let widths = column_widths(&columns, &[10, 80, 6], 40);
        assert_eq!(widths.iter().sum::<u16>() + 2 * SPACING, 40);
        assert!(widths[1] > widths[0]);
        assert_eq!(widths[2], 6);
    }

    #[test]
    fn wraps_cells_and_keeps_the_selection_in_view() {
        let mut terminal = Terminal::new(TestBackend::new(30, 6)).expect("terminal");
        let columns = [Column::new("Name", 6), Column::new("Why", 8).grow(2)];
        let rows: Vec<Vec<Line<'static>>> = (0..8).map(|index| vec![Line::from(format!("row{index}")), Line::from("a reason long enough to wrap twice")]).collect();
        let mut table = TableView::new();
        table.select(5);
        let theme = Theme::plain();
        terminal.draw(|frame| table.render(frame, frame.area(), &theme, &columns, &rows, true)).expect("draw");
        let buffer = terminal.backend().buffer().clone();
        let screen: Vec<String> = (0..6).map(|y| (0..30).map(|x| buffer[(x, y)].symbol().to_string()).collect()).collect();
        assert!(screen[0].contains("Name") && screen[0].contains("Why"), "{screen:?}");
        assert!(screen.iter().any(|row| row.starts_with("› row5")), "{screen:?}");
        assert!(screen.iter().all(|row| !row.contains("row0")), "{screen:?}");
        assert_eq!(table.selected(), Some(5));
        assert!(table.handle_key(KeyEvent::from(KeyCode::End)));
        assert_eq!(table.selected(), Some(7));
    }
}
