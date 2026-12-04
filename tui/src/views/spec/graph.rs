//! A spec's state machine as the Quint model declares it, as lines: the states, the
//! transitions with their guards and rules, and the invariants and goals.

use ratatui::text::{Line, Span};

use crate::api::LiterateSpec;
use crate::text;
use crate::theme::{Theme, Tone};
use crate::widgets::page::{hanging, indented};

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

/// The state graph as one line per transition, for Try it: `●` marks the event of the last
/// step, `›` the rule `highlight` names.
pub fn transitions(theme: &Theme, spec: &LiterateSpec, highlight: Option<&str>, last: Option<&str>, width: usize) -> Vec<Line<'static>> {
    let graph = &spec.graph;
    let module = if graph.module_name.is_empty() { spec.module_name.as_str() } else { graph.module_name.as_str() };
    let state = graph.state_type.as_deref().map(|state| format!(" · state {state}")).unwrap_or_default();
    let mut lines = indented(1, &Line::styled(text::owned(&format!("module {module}{state}")), theme.muted()), width);
    if graph.edges.is_empty() {
        let words = if graph.nodes.is_empty() {
            "No state machine was found in this spec's Quint blocks.".to_string()
        } else {
            let labels: Vec<&str> = graph.nodes.iter().map(|node| if node.label.is_empty() { node.id.as_str() } else { node.label.as_str() }).collect();
            format!("States: {}", labels.join(" · "))
        };
        lines.extend(indented(1, &Line::styled(text::owned(&words), theme.muted()), width));
        return lines;
    }
    for edge in &graph.edges {
        let named = !edge.rule_key.is_empty() && highlight == Some(edge.rule_key.as_str());
        let marker = if last == Some(edge.label.as_str()) {
            "● "
        } else if named {
            "› "
        } else {
            "  "
        };
        let style = if named { theme.selected() } else { theme.text() };
        let mut body = vec![Span::styled(text::owned(&format!("{} → {}", edge.from, edge.to)), style), Span::styled(format!("  {}", text::clean(&edge.label)), theme.heading())];
        if let Some(guard) = &edge.guard {
            body.push(Span::styled(text::owned(&format!(" · when {guard}")), theme.muted()));
        }
        lines.extend(hanging(vec![Span::raw(" "), Span::styled(marker, theme.tone(Tone::Accent))], Line::from(body), width));
    }
    lines
}
