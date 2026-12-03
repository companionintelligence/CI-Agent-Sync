//! Harnesses & MCP: the agent harnesses, the capability bundles, the reviewed MCP servers
//! (off until enabled) and the provider routes, from the catalog the console already holds.

use std::any::Any;

use ratatui::crossterm::event::{KeyEvent, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::Catalog;
use crate::text;
use crate::theme::{Theme, Tone};
use crate::views::{Ctx, Handled, Hint, RenderCtx, Route, View, ViewId};
use crate::widgets::{self, ScrollView};

#[derive(Default)]
pub struct AgentsView {
    scroll: ScrollView,
}

fn lines(theme: &Theme, catalog: &Catalog) -> Vec<Line<'static>> {
    let mut lines = widgets::heading(theme, "Harnesses & MCP", "One policy, every agent");
    lines.push(Line::default());
    lines.extend(widgets::heading(theme, "Harnesses", &format!("{} agent harnesses", catalog.harnesses.len())));
    for harness in &catalog.harnesses {
        let mut spans = vec![Span::styled(text::owned(&harness.name), theme.heading())];
        if let Some(command) = &harness.command {
            spans.push(Span::styled(format!("  {}", text::clean(command)), theme.code()));
        }
        lines.push(Line::from(spans));
        if !harness.capabilities.is_empty() {
            lines.push(Line::styled(format!("  {}", text::clean(&harness.capabilities.join(", "))), theme.muted()));
        }
    }
    lines.push(Line::default());
    lines.extend(widgets::heading(theme, "Capability bundles", "What a profile can enable"));
    for bundle in &catalog.bundles {
        let mut spans = vec![Span::styled(text::owned(&bundle.name), theme.heading())];
        if bundle.high_risk {
            spans.push(Span::raw("  "));
            spans.push(widgets::tone_pill(theme, Tone::Error, "high risk"));
        }
        lines.push(Line::from(spans));
        lines.push(Line::styled(format!("  {}", text::clean(&bundle.description)), theme.text()));
        if !bundle.servers.is_empty() {
            lines.push(Line::styled(format!("  servers: {}", text::clean(&bundle.servers.join(", "))), theme.muted()));
        }
    }
    lines.push(Line::default());
    lines.extend(widgets::heading(theme, "MCP registry", &format!("{} reviewed servers, off until enabled", catalog.mcp_servers.len())));
    for server in &catalog.mcp_servers {
        lines.push(Line::from(vec![widgets::pill(theme, &server.state), Span::raw(" "), Span::styled(text::owned(&server.name), theme.heading()), Span::styled(format!("  {} · {} · {}", text::clean(&server.owner), text::clean(&server.transport), text::clean(&server.capability)), theme.muted())]));
        if !server.notes.is_empty() {
            lines.push(Line::styled(format!("  {}", text::clean(&server.notes)), theme.text()));
        }
    }
    lines.push(Line::default());
    lines.extend(widgets::heading(theme, "Providers", "Model and companion routes"));
    for provider in &catalog.providers {
        let mut detail = vec![provider.class.clone()];
        if let Some(env) = &provider.env {
            detail.push(format!("key in {env}"));
        }
        if let Some(endpoint) = &provider.endpoint_env {
            detail.push(format!("endpoint in {endpoint}"));
        }
        lines.push(Line::from(vec![Span::styled(text::owned(&provider.name), theme.heading()), Span::styled(format!("  {}", text::clean(&detail.join(" · "))), theme.muted())]));
    }
    lines
}

impl View for AgentsView {
    fn id(&self) -> ViewId {
        ViewId::Agents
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
