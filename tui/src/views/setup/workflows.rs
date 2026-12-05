//! Workflows: the workflow packs (a portable task vocabulary with approval gates) from the
//! catalog, then the delivery phases with where the chosen repository stands on each, from its
//! specs and the stages of its last check. A command is copied, never run. The route's `phase`
//! brings a phase into view once.

use ratatui::crossterm::event::{KeyEvent, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{value_text, Catalog};
use crate::store::{phase_states, PhaseState, Store};
use crate::text;
use crate::theme::{tone_glyph, Theme, Tone};
use crate::views::setup::Section;
use crate::views::{plural, Ctx, Handled, RenderCtx, Route};
use crate::widgets::{self, ScrollView};

#[derive(Default)]
pub struct WorkflowsSection {
    scroll: ScrollView,
    /// The phase to bring into view at the next draw.
    focus: Option<String>,
}

/// What a pack may write, in words.
fn writes(value: &str) -> (Tone, String) {
    match value {
        "false" => (Tone::Ok, "read-only".into()),
        "false_until_confirmed" => (Tone::Warn, "writes after confirmation".into()),
        "true" => (Tone::Error, "writes, ledger required".into()),
        other => (Tone::Muted, other.to_string()),
    }
}

fn state_word(state: PhaseState) -> &'static str {
    match state {
        PhaseState::Todo => "Not yet",
        PhaseState::Done => "Done",
        PhaseState::Warn => "Needs review",
        PhaseState::Error => "Failing",
    }
}

/// The section's lines, and the line where `focus` starts.
fn lines(theme: &Theme, catalog: &Catalog, store: &Store, focus: Option<&str>) -> (Vec<Line<'static>>, Option<usize>) {
    let mut lines = vec![
        Line::styled(format!("Workflows · {}", plural(catalog.workflows.len(), "pack", "packs")), theme.heading()),
        Line::styled("A portable task vocabulary. A harness may render a pack as a skill, prompt or command, but it keeps the approval policy.", theme.muted()),
    ];
    for pack in &catalog.workflows {
        lines.push(Line::default());
        lines.push(Line::from(vec![Span::styled(text::owned(&pack.name), theme.heading()), Span::styled(format!("  {}", text::clean(&pack.id)), theme.muted())]));
        if !pack.sequence.is_empty() {
            let steps: Vec<String> = pack.sequence.iter().map(|step| value_text(step).replace('-', " ")).collect();
            lines.push(widgets::kv(theme, "Steps", &steps.join(" → ")));
        }
        if !pack.writes.is_empty() {
            let (tone, word) = writes(&pack.writes);
            lines.push(Line::from(vec![Span::styled("Writes: ", theme.muted()), Span::styled(format!("{} {}", tone_glyph(tone), text::clean(&word)), theme.tone(tone))]));
        }
        if !pack.profiles.is_empty() {
            lines.push(widgets::kv(theme, "Profiles", &pack.profiles.join(", ")));
        }
        if !pack.bundles.is_empty() {
            lines.push(widgets::kv(theme, "Bundles", &pack.bundles.join(", ")));
        }
        if !pack.output.is_empty() {
            lines.push(widgets::kv(theme, "Output", &pack.output));
        }
        if !pack.requires.is_empty() {
            let requires: Vec<String> = pack.requires.iter().map(|need| value_text(need).replace('_', " ")).collect();
            lines.push(widgets::kv(theme, "Requires", &requires.join(", ")));
        }
        if !pack.command.is_empty() {
            lines.push(widgets::command(theme, &pack.command));
        }
    }
    lines.push(Line::default());
    lines.push(Line::styled("Delivery phases", theme.heading()));
    lines.push(Line::styled("Eight phases, each with a command and a gate. Agents follow the same path through the skills listed on each step.", theme.muted()));
    let stages = store.status().and_then(|status| status.check.last.as_ref()).map(|last| last.stages.as_slice());
    let states = phase_states(store.current_repo(), store.current_specs().ready(), stages);
    let mut at = None;
    for (index, phase) in catalog.phases.iter().enumerate() {
        lines.push(Line::default());
        if focus == Some(phase.id.as_str()) {
            at = Some(lines.len());
        }
        let state = states.get(phase.id.as_str()).copied().unwrap_or(PhaseState::Todo);
        lines.push(Line::from(vec![
            Span::styled(format!("{} {}", index + 1, text::clean(&phase.title)), theme.heading()),
            Span::styled(format!("  {} {}", tone_glyph(state.tone()), state_word(state)), theme.tone(state.tone())),
        ]));
        if !phase.gate.is_empty() {
            lines.push(widgets::kv(theme, "Gate", &phase.gate));
        }
        if !phase.output.is_empty() {
            lines.push(widgets::kv(theme, "Output", &phase.output));
        }
        if !phase.command.is_empty() {
            lines.push(widgets::command(theme, &format!("./bin/{}", phase.command)));
        }
        if !phase.skills.is_empty() {
            lines.push(widgets::kv(theme, "Skills", &phase.skills.join(", ")));
        }
    }
    (lines, at)
}

impl Section for WorkflowsSection {
    fn open(&mut self, route: &Route, _ctx: &mut Ctx<'_>) {
        self.focus = route.param("phase").map(str::to_string);
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        let theme = cx.theme;
        let Some(catalog) = &cx.store.catalog else {
            self.scroll.render(frame, area, &[widgets::loading_line(theme, "the catalog")], theme);
            return;
        };
        let (lines, at) = lines(theme, catalog, cx.store, self.focus.as_deref());
        if let Some(line) = at {
            self.scroll.offset = text::wrapped_height(&lines[..line], usize::from(area.width.saturating_sub(1)));
        }
        self.focus = None;
        self.scroll.render(frame, area, &lines, theme);
    }

    fn handle_key(&mut self, key: KeyEvent, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_key(key))
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_mouse(mouse))
    }

    fn repo_changed(&mut self) {
        self.scroll.offset = 0;
    }
}
