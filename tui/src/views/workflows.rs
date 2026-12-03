//! Workflows: the workflow packs (a portable task vocabulary with approval gates) and the
//! profiles that use them, from the catalog. A pack's command is copied, never run.

use std::any::Any;

use ratatui::crossterm::event::{KeyEvent, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{value_text, Catalog};
use crate::text;
use crate::theme::Theme;
use crate::views::{Ctx, Handled, Hint, RenderCtx, Route, View, ViewId};
use crate::widgets::{self, ScrollView};

#[derive(Default)]
pub struct WorkflowsView {
    scroll: ScrollView,
}

fn lines(theme: &Theme, catalog: &Catalog) -> Vec<Line<'static>> {
    let mut lines = widgets::heading(theme, "Workflows", &format!("{} workflow packs", catalog.workflows.len()));
    lines.push(Line::styled("A portable task vocabulary. A harness runs a pack's steps, and every write waits at an approval gate.", theme.muted()));
    for pack in &catalog.workflows {
        lines.push(Line::default());
        lines.push(Line::from(vec![Span::styled(text::owned(&pack.name), theme.heading()), Span::styled(format!("  {}", text::clean(&pack.id)), theme.muted())]));
        if !pack.sequence.is_empty() {
            let steps: Vec<String> = pack.sequence.iter().map(value_text).collect();
            lines.push(widgets::kv(theme, "Steps", &steps.join(" → ")));
        }
        if !pack.writes.is_empty() {
            lines.push(widgets::kv(theme, "Writes", &pack.writes));
        }
        if !pack.output.is_empty() {
            lines.push(widgets::kv(theme, "Output", &pack.output));
        }
        if !pack.profiles.is_empty() {
            lines.push(widgets::kv(theme, "Profiles", &pack.profiles.join(", ")));
        }
        if !pack.command.is_empty() {
            lines.push(widgets::command(theme, &pack.command));
        }
    }
    lines
}

impl View for WorkflowsView {
    fn id(&self) -> ViewId {
        ViewId::Workflows
    }

    fn enter(&mut self, _route: &Route, _ctx: &mut Ctx<'_>) {}

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        let lines = match &cx.store.catalog {
            Some(catalog) => lines(cx.theme, catalog),
            None => vec![widgets::loading_line(cx.theme, "the catalog")],
        };
        self.scroll.render(frame, area, &lines, cx.theme);
    }

    fn handle_key(&mut self, key: KeyEvent, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_key(key))
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_mouse(mouse))
    }

    fn handle_message(&mut self, _message: Box<dyn Any + Send>, _ctx: &mut Ctx<'_>) {}

    fn refresh(&mut self, _ctx: &mut Ctx<'_>) {}

    fn hints(&self) -> Vec<Hint> {
        vec![("↑↓", "scroll")]
    }

}
