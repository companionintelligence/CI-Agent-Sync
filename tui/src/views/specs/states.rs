//! The States lens: a spec's state machine as the Quint model declares it: the states, the
//! transitions with their guards and rules, and the invariants and goals. The simulator
//! (`api::Client::simulate`, which replays a history of moves on the model) belongs here.

use ratatui::crossterm::event::{KeyEvent, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::LiterateSpec;
use crate::text;
use crate::theme::{Theme, Tone};
use crate::views::specs::{Lens, LensCtx};
use crate::views::{Ctx, Handled, Hint, RenderCtx};
use crate::widgets::ScrollView;

#[derive(Default)]
pub struct StatesLens {
    scroll: ScrollView,
}

/// A spec's state graph as lines; the rule `highlight` names is marked.
pub fn state_lines(theme: &Theme, spec: &LiterateSpec, highlight: Option<&str>) -> Vec<Line<'static>> {
    let graph = &spec.graph;
    let mut lines = Vec::new();
    let module = if graph.module_name.is_empty() { spec.module_name.as_str() } else { graph.module_name.as_str() };
    let mut about = format!("module {module}");
    if let Some(state) = &graph.state_type {
        about.push_str(&format!(" · state {state}"));
    }
    lines.push(Line::styled(text::owned(&about), theme.muted()));
    if graph.nodes.is_empty() && graph.edges.is_empty() {
        lines.push(Line::default());
        lines.push(Line::styled("No state machine was found in this spec's Quint blocks.", theme.muted()));
    }
    let mark = |rule: Option<&str>| -> (&'static str, ratatui::style::Style) {
        if rule.is_some() && rule == highlight {
            ("› ", theme.focused())
        } else {
            ("  ", theme.text())
        }
    };
    if !graph.nodes.is_empty() {
        lines.push(Line::default());
        lines.push(Line::styled(format!("STATES ({})", graph.nodes.len()), theme.kicker()));
        for node in &graph.nodes {
            let (marker, style) = mark(node.rule_key.as_deref());
            let label = if node.label.is_empty() { node.id.as_str() } else { node.label.as_str() };
            lines.push(Line::from(vec![Span::styled(marker, theme.tone(Tone::Accent)), Span::styled(format!("○ {}", text::clean(label)), style), Span::styled(if node.kind.is_empty() { String::new() } else { format!("  {}", text::clean(&node.kind)) }, theme.muted())]));
        }
    }
    if !graph.edges.is_empty() {
        lines.push(Line::default());
        lines.push(Line::styled(format!("TRANSITIONS ({})", graph.edges.len()), theme.kicker()));
        for edge in &graph.edges {
            let (marker, style) = mark(Some(edge.rule_key.as_str()));
            let mut detail = Vec::new();
            if let Some(guard) = &edge.guard {
                detail.push(format!("when {guard}"));
            }
            if !edge.rule_key.is_empty() {
                detail.push(format!("rule {}", edge.rule_key));
            }
            lines.push(Line::from(vec![
                Span::styled(marker, theme.tone(Tone::Accent)),
                Span::styled(format!("{} → {}", text::clean(&edge.from), text::clean(&edge.to)), style),
                Span::styled(format!("  {}", text::clean(&edge.label)), theme.heading()),
            ]));
            if !detail.is_empty() {
                lines.push(Line::styled(format!("      {}", text::clean(&detail.join(" · "))), theme.muted()));
            }
        }
    }
    for (title, properties) in [("INVARIANTS", &graph.invariants), ("GOALS", &graph.goals)] {
        if properties.is_empty() {
            continue;
        }
        lines.push(Line::default());
        lines.push(Line::styled(format!("{title} ({})", properties.len()), theme.kicker()));
        for property in properties {
            let (marker, style) = mark(Some(property.rule_key.as_str()));
            lines.push(Line::from(vec![Span::styled(marker, theme.tone(Tone::Accent)), Span::styled(text::owned(&property.name), style), Span::styled(format!("  rule {}", text::clean(&property.rule_key)), theme.muted())]));
        }
    }
    lines
}

impl Lens for StatesLens {
    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, lens: &LensCtx<'_>) {
        let Some(spec) = lens.spec else {
            return;
        };
        let lines = state_lines(cx.theme, spec, lens.rule);
        self.scroll.render(frame, area, &lines, cx.theme);
    }

    fn handle_key(&mut self, key: KeyEvent, _lens: &LensCtx<'_>, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_key(key))
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _lens: &LensCtx<'_>, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_mouse(mouse))
    }

    fn hints(&self) -> Vec<Hint> {
        vec![("↑↓", "scroll")]
    }
}
