//! Toasts: short messages in the bottom-right corner, each with its tone's glyph so it reads
//! without colour. They go by themselves (errors stay longest); a click dismisses one. Every
//! toast's whole text is also kept in the Activity panel's messages.

use std::time::{Duration, Instant};

use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Clear, Paragraph};
use ratatui::Frame;

use crate::text;
use crate::theme::{tone_glyph, Theme, Tone};

const MAX_SHOWN: usize = 4;
const WIDTH: u16 = 48;
/// Text rows a toast shows at most.
const MAX_ROWS: usize = 5;

#[derive(Clone, Debug, PartialEq)]
pub struct Toast {
    pub text: String,
    pub tone: Tone,
    pub at: Instant,
}

impl Toast {
    fn lasts(&self) -> Duration {
        match self.tone {
            Tone::Error => Duration::from_secs(12),
            Tone::Warn => Duration::from_secs(9),
            _ => Duration::from_secs(6),
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct Toasts {
    list: Vec<Toast>,
    drawn: Vec<Rect>,
}

impl Toasts {
    pub fn push(&mut self, tone: Tone, text: impl Into<String>) {
        self.list.push(Toast { text: text.into(), tone, at: Instant::now() });
        let excess = self.list.len().saturating_sub(MAX_SHOWN * 2);
        self.list.drain(..excess);
    }

    /// Drop the toasts whose time is up; true when any went.
    pub fn expire(&mut self, now: Instant) -> bool {
        let before = self.list.len();
        self.list.retain(|toast| now.duration_since(toast.at) < toast.lasts());
        before != self.list.len()
    }

    pub fn list(&self) -> &[Toast] {
        &self.list
    }

    pub fn is_empty(&self) -> bool {
        self.list.is_empty()
    }

    /// Dismiss the toast drawn at a screen position; true when one was there.
    pub fn click(&mut self, column: u16, row: u16) -> bool {
        // The drawn toasts are the newest ones, oldest first.
        let first = self.list.len().saturating_sub(self.drawn.len());
        let hit = self.drawn.iter().position(|rect| column >= rect.x && column < rect.right() && row >= rect.y && row < rect.bottom());
        match hit {
            Some(index) if first + index < self.list.len() => {
                self.list.remove(first + index);
                self.drawn.clear();
                true
            }
            _ => false,
        }
    }

    /// Draw the newest few, stacked up from the bottom of `area`.
    pub fn render(&mut self, frame: &mut Frame<'_>, area: Rect, theme: &Theme) {
        self.drawn.clear();
        let shown = self.list.len().min(MAX_SHOWN);
        let start = self.list.len() - shown;
        let width = WIDTH.min(area.width);
        if width < 8 {
            return;
        }
        let mut bottom = area.bottom();
        let mut rects = Vec::new();
        for toast in self.list[start..].iter().rev() {
            let mut rows = text::wrap(&toast.text, width.saturating_sub(4) as usize);
            // A long message shows its start; the whole of it is in the Activity panel.
            if rows.len() > MAX_ROWS {
                rows.truncate(MAX_ROWS - 1);
                rows.push("… the rest is in Activity (a)".into());
            }
            let height = rows.len() as u16 + 2;
            if bottom < area.y + height {
                break;
            }
            let rect = Rect { x: area.right() - width, y: bottom - height, width, height };
            let mut lines: Vec<Line<'static>> = Vec::new();
            for (index, row) in rows.into_iter().enumerate() {
                let mark = if index == 0 { format!("{} ", tone_glyph(toast.tone)) } else { "  ".into() };
                lines.push(Line::from(vec![Span::styled(mark, theme.pill(toast.tone)), Span::styled(row, theme.text())]));
            }
            frame.render_widget(Clear, rect);
            let block = Block::bordered().border_type(BorderType::Rounded).border_style(theme.tone(toast.tone)).style(theme.popover());
            frame.render_widget(Paragraph::new(lines).block(block), rect);
            rects.push(rect);
            bottom = rect.y;
        }
        rects.reverse();
        self.drawn = rects;
    }
}
