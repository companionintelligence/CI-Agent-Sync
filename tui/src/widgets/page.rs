//! A screen as one scrolling page of wrapped rows, some of which are items to select with the
//! arrows or to click. A view builds its [`Page`] afresh at every render with a
//! [`PageBuilder`], and keeps a [`Selector`] for the selection and the scroll position.
//!
//! The selection is the view's own id for an item, not a row number, so it stays on the same
//! item when the page changes under it (data that arrives, a live update).

use std::ops::Range;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::text;
use crate::theme::Theme;
use crate::widgets::ScrollView;

/// Where an item is on its page.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target<T> {
    pub id: T,
    pub rows: Range<usize>,
    /// The columns it covers, when it shares its rows with other items.
    pub cols: Option<Range<usize>>,
}

/// Rows wrapped to the width they are drawn in, and the items on them.
#[derive(Debug)]
pub struct Page<T> {
    pub lines: Vec<Line<'static>>,
    pub targets: Vec<Target<T>>,
}

/// Builds a [`Page`] from the top down.
#[derive(Debug)]
pub struct PageBuilder<T> {
    width: usize,
    lines: Vec<Line<'static>>,
    targets: Vec<Target<T>>,
}

impl<T> PageBuilder<T> {
    /// For an area `area_width` columns wide: rows wrap one column short of it, where the
    /// scrollbar goes, so a row number means the same with and without one.
    pub fn new(area_width: u16) -> PageBuilder<T> {
        PageBuilder { width: usize::from(area_width.saturating_sub(1)).max(1), lines: Vec::new(), targets: Vec::new() }
    }

    pub fn width(&self) -> usize {
        self.width
    }

    /// The rows so far: the next row has this number.
    pub fn rows(&self) -> usize {
        self.lines.len()
    }

    /// A line, wrapped.
    pub fn line(&mut self, line: Line<'_>) {
        self.lines.extend(text::wrap_line(&line, self.width));
    }

    /// Lines, each wrapped.
    pub fn text<'a>(&mut self, lines: impl IntoIterator<Item = Line<'a>>) {
        for line in lines {
            self.line(line);
        }
    }

    /// Rows already laid out to fit (columns, words on the right).
    pub fn laid(&mut self, rows: Vec<Line<'static>>) {
        self.lines.extend(rows);
    }

    pub fn blank(&mut self) {
        self.lines.push(Line::default());
    }

    /// A line indented `indent` columns, its continuation rows too.
    pub fn indented(&mut self, indent: usize, line: Line<'_>) {
        self.lines.extend(indented(indent, &line, self.width));
    }

    /// The rows from `start` to here are the item `id`.
    pub fn item(&mut self, id: T, start: usize) {
        self.targets.push(Target { id, rows: start..self.lines.len(), cols: None });
    }

    /// An item in the columns `cols` of the rows `rows`, beside others.
    pub fn part(&mut self, id: T, rows: Range<usize>, cols: Range<usize>) {
        self.targets.push(Target { id, rows, cols: Some(cols) });
    }

    pub fn finish(self) -> Page<T> {
        Page { lines: self.lines, targets: self.targets }
    }
}

/// `line` wrapped to `width` less `indent`, every row indented.
pub fn indented(indent: usize, line: &Line<'_>, width: usize) -> Vec<Line<'static>> {
    text::wrap_line(line, width.saturating_sub(indent).max(1))
        .into_iter()
        .map(|row| {
            let mut spans = vec![Span::raw(" ".repeat(indent))];
            spans.extend(styled_spans(row));
            Line::from(spans)
        })
        .collect()
}

/// `head`, then `body` wrapped beside it, later rows lined up under the body.
pub fn hanging(head: Vec<Span<'static>>, body: Line<'_>, width: usize) -> Vec<Line<'static>> {
    let indent: usize = head.iter().map(|span| text::width(&span.content)).sum();
    text::wrap_line(&body, width.saturating_sub(indent).max(1))
        .into_iter()
        .enumerate()
        .map(|(index, row)| {
            let mut spans = if index == 0 { head.clone() } else { vec![Span::raw(" ".repeat(indent))] };
            spans.extend(styled_spans(row));
            Line::from(spans)
        })
        .collect()
}

/// A line's spans with the line's own style folded into each, so they keep it when they are
/// put on another line.
pub fn styled_spans(line: Line<'_>) -> Vec<Span<'static>> {
    let style = line.style;
    line.spans.into_iter().map(|span| Span::styled(span.content.into_owned(), style.patch(span.style))).collect()
}

/// `left`, indented, with `right` against the right edge: on one row when both fit, else
/// `right` on a row of its own under the wrapped `left`.
pub fn with_right(indent: usize, left: Line<'_>, right: Line<'_>, width: usize) -> Vec<Line<'static>> {
    let right_width = right.width();
    if right_width == 0 {
        return indented(indent, &left, width);
    }
    let used = indent + left.width();
    if used + 2 + right_width <= width {
        let mut spans = vec![Span::raw(" ".repeat(indent))];
        spans.extend(styled_spans(left));
        spans.push(Span::raw(" ".repeat(width - used - right_width)));
        spans.extend(styled_spans(right));
        return vec![Line::from(spans)];
    }
    let mut rows = indented(indent, &left, width);
    rows.extend(right_aligned(right, width));
    rows
}

/// `line` wrapped, each row against the right edge.
pub fn right_aligned(line: Line<'_>, width: usize) -> Vec<Line<'static>> {
    text::wrap_line(&line, width)
        .into_iter()
        .map(|row| {
            let mut spans = vec![Span::raw(" ".repeat(width.saturating_sub(row.width())))];
            spans.extend(styled_spans(row));
            Line::from(spans)
        })
        .collect()
}

/// Cells side by side, indented: each `(width, lines)` wraps in its own column, one column
/// short of its width so that neighbours never touch.
pub fn columns(indent: usize, cells: &[(usize, Vec<Line<'static>>)]) -> Vec<Line<'static>> {
    let wrapped: Vec<Vec<Line<'static>>> = cells.iter().map(|(width, lines)| lines.iter().flat_map(|line| text::wrap_line(line, width.saturating_sub(1).max(1))).collect()).collect();
    let height = wrapped.iter().map(Vec::len).max().unwrap_or(0);
    (0..height)
        .map(|row| {
            let mut spans = vec![Span::raw(" ".repeat(indent))];
            for ((width, _), lines) in cells.iter().zip(&wrapped) {
                let mut used = 0;
                if let Some(line) = lines.get(row) {
                    used = line.width();
                    spans.extend(styled_spans(line.clone()));
                }
                spans.push(Span::raw(" ".repeat(width.saturating_sub(used))));
            }
            Line::from(spans)
        })
        .collect()
}

/// The selected item of a page and its scroll position, kept between renders.
#[derive(Debug)]
pub struct Selector<T> {
    pub scroll: ScrollView,
    selected: Option<T>,
    /// Bring the selection into view at the next render.
    follow: bool,
    /// Bring this item's first row to the top at the next render that has it.
    reveal: Option<T>,
    targets: Vec<Target<T>>,
}

impl<T> Default for Selector<T> {
    fn default() -> Selector<T> {
        Selector { scroll: ScrollView::new(), selected: None, follow: false, reveal: None, targets: Vec::new() }
    }
}

impl<T: Clone + PartialEq> Selector<T> {
    /// The selected item among `items`, the keyboard order: the first while none is chosen.
    pub fn current(&self, items: &[T]) -> Option<T> {
        match &self.selected {
            Some(id) if items.contains(id) => Some(id.clone()),
            _ => items.first().cloned(),
        }
    }

    pub fn select(&mut self, id: T) {
        self.selected = Some(id);
        self.follow = true;
    }

    /// Choose `id` and leave the scroll position where it is (something above it is on show).
    pub fn hold(&mut self, id: T) {
        self.selected = Some(id);
        self.follow = false;
    }

    /// Forget the selection and go back to the top (another screen, another repository).
    pub fn reset(&mut self) {
        *self = Selector::default();
    }

    /// Scroll the item `id` to the top at the next render that has it.
    pub fn reveal(&mut self, id: T) {
        self.reveal = Some(id);
        self.follow = false;
    }

    /// Move `delta` places along `items`; past either end, scroll instead, so the rows above
    /// the first item and below the last stay reachable.
    pub fn step(&mut self, items: &[T], delta: isize) {
        let next = self.current(items).and_then(|id| items.iter().position(|item| *item == id)).map(|at| at as isize + delta);
        match next {
            Some(next) if next >= 0 && (next as usize) < items.len() => self.select(items[next as usize].clone()),
            _ => {
                // A move not yet drawn (a key repeating) comes into view first.
                if self.follow {
                    if let Some(offset) = self.followed(&self.targets, self.scroll.page_rows()) {
                        self.scroll.offset = offset;
                    }
                    self.follow = false;
                }
                self.scroll.scroll_by(delta);
            }
        }
    }

    /// The scroll position that shows the selection, in a page of `height` rows.
    fn followed(&self, targets: &[Target<T>], height: usize) -> Option<usize> {
        let selected = self.selected.as_ref()?;
        let index = targets.iter().position(|target| target.id == *selected)?;
        let rows = &targets[index].rows;
        Some(if index == 0 && rows.end <= height {
            // The first item, and everything above it fits: show the page's start.
            0
        } else if rows.start < self.scroll.offset {
            rows.start
        } else if rows.end > self.scroll.offset + height {
            rows.end.saturating_sub(height).min(rows.start)
        } else {
            self.scroll.offset
        })
    }

    /// The arrows and `j`/`k` move among `items`; PageUp, PageDown, Space, Ctrl-u, Ctrl-d,
    /// Home, End, `g` and `G` scroll. True when the key was one of these.
    pub fn handle_key(&mut self, key: KeyEvent, items: &[T]) -> bool {
        if key.modifiers.contains(KeyModifiers::ALT) {
            return false;
        }
        let plain = !key.modifiers.contains(KeyModifiers::CONTROL);
        match key.code {
            KeyCode::Up => self.step(items, -1),
            KeyCode::Down => self.step(items, 1),
            KeyCode::Char('k') if plain => self.step(items, -1),
            KeyCode::Char('j') if plain => self.step(items, 1),
            _ => {
                let used = self.scroll.handle_key(key);
                if used {
                    self.follow = false;
                }
                return used;
            }
        }
        true
    }

    /// Draw `page` into `area`, bringing a moved selection or a revealed item into view.
    pub fn render(&mut self, frame: &mut Frame<'_>, area: Rect, page: &Page<T>, theme: &Theme) {
        let revealed = self.reveal.as_ref().and_then(|id| page.targets.iter().find(|target| target.id == *id)).map(|target| target.rows.start);
        if let Some(offset) = revealed {
            self.scroll.offset = offset;
            self.reveal = None;
        } else if self.follow {
            if let Some(offset) = self.followed(&page.targets, usize::from(area.height)) {
                self.scroll.offset = offset;
                self.follow = false;
            }
        }
        self.scroll.render(frame, area, &page.lines, theme);
        self.targets = page.targets.clone();
    }

    /// The item under a left click, at the last render.
    pub fn click(&self, mouse: MouseEvent) -> Option<T> {
        if mouse.kind != MouseEventKind::Down(MouseButton::Left) {
            return None;
        }
        let area = self.scroll.area();
        if mouse.column < area.x || mouse.column >= area.right() || mouse.row < area.y || mouse.row >= area.bottom() {
            return None;
        }
        let row = self.scroll.offset + usize::from(mouse.row - area.y);
        let column = usize::from(mouse.column - area.x);
        self.targets.iter().rev().find(|target| target.rows.contains(&row) && target.cols.as_ref().is_none_or(|cols| cols.contains(&column))).map(|target| target.id.clone())
    }

    /// The wheel over the page. True when used.
    pub fn wheel(&mut self, mouse: MouseEvent) -> bool {
        let used = self.scroll.handle_mouse(mouse);
        if used {
            self.follow = false;
        }
        used
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::backend::TestBackend;
    use ratatui::Terminal;

    fn page(items: usize) -> Page<usize> {
        let mut page = PageBuilder::new(21);
        page.line(Line::from("a heading"));
        for item in 0..items {
            let start = page.rows();
            page.line(Line::from(format!("item {item}")));
            page.indented(2, Line::from("a second row of it"));
            page.item(item, start);
        }
        page.line(Line::from("the end"));
        page.finish()
    }

    fn draw(selector: &mut Selector<usize>, page: &Page<usize>) -> Vec<String> {
        let mut terminal = Terminal::new(TestBackend::new(21, 5)).expect("terminal");
        let theme = Theme::plain();
        terminal.draw(|frame| selector.render(frame, frame.area(), page, &theme)).expect("draw");
        let buffer = terminal.backend().buffer().clone();
        (0..5).map(|y| (0..20).map(|x| buffer[(x, y)].symbol().to_string()).collect::<String>().trim_end().to_string()).collect()
    }

    #[test]
    fn wraps_indents_and_aligns() {
        let text = |lines: Vec<Line<'static>>| lines.iter().map(|line| line.spans.iter().map(|span| span.content.as_ref()).collect::<String>()).collect::<Vec<_>>();
        assert_eq!(text(indented(2, &Line::from("one two three"), 9)), ["  one two", "  three"]);
        assert_eq!(text(with_right(1, Line::from("left"), Line::from("R"), 10)), [" left    R"]);
        assert_eq!(text(with_right(1, Line::from("left side"), Line::from("R"), 10)), [" left side", "         R"]);
        assert_eq!(text(hanging(vec![Span::raw("a: ")], Line::from("one two"), 7)), ["a: one", "   two"]);
        assert_eq!(text(columns(1, &[(6, vec![Line::from("ab"), Line::from("cdefg hi")]), (4, vec![Line::from("x")])])), [" ab    x   ", " cdefg     ", " hi        "]);
    }

    #[test]
    fn follows_the_selection_and_scrolls_past_the_ends() {
        let items: Vec<usize> = (0..4).collect();
        let mut selector = Selector::default();
        let page = page(4);
        assert_eq!(draw(&mut selector, &page)[0], "a heading");
        assert_eq!(selector.current(&items), Some(0));
        selector.step(&items, 1);
        selector.step(&items, 1);
        let rows = draw(&mut selector, &page);
        assert_eq!(selector.current(&items), Some(2));
        assert!(rows.iter().any(|row| row == "item 2"), "{rows:?}");
        selector.step(&items, 1);
        selector.step(&items, 1);
        let rows = draw(&mut selector, &page);
        assert_eq!(selector.current(&items), Some(3));
        assert_eq!(rows.last().map(String::as_str), Some("the end"), "past the last item the page scrolls: {rows:?}");
        for _ in 0..3 {
            selector.step(&items, -1);
        }
        assert_eq!(draw(&mut selector, &page)[0], "a heading", "the first item shows the heading above it");
    }

    #[test]
    fn clicks_and_reveals_items() {
        let mut selector: Selector<usize> = Selector::default();
        let page = page(4);
        draw(&mut selector, &page);
        let click = |row| MouseEvent { kind: MouseEventKind::Down(MouseButton::Left), column: 3, row, modifiers: KeyModifiers::NONE };
        assert_eq!(selector.click(click(0)), None);
        assert_eq!(selector.click(click(1)), Some(0));
        assert_eq!(selector.click(click(4)), Some(1));
        selector.reveal(1);
        assert_eq!(draw(&mut selector, &page)[0], "item 1");
        assert_eq!(selector.click(click(0)), Some(1));
        // Near the end it scrolls as far as the page goes.
        selector.reveal(3);
        assert_eq!(draw(&mut selector, &page)[2], "item 3");
    }
}
