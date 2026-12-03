//! Pipeline: the delivery phases from idea to ship, each with its gate, output, command and
//! skills, and the ten stages of the 10-stage check with the last run's outcome. `c` (a
//! console key) runs the check after a confirm. The route's `phase` parameter brings a phase
//! into view, as `#/pipeline?phase=verify` in the web console.

use std::any::Any;

use ratatui::crossterm::event::{KeyEvent, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::store::{phase_states, PhaseState};
use crate::text;
use crate::theme::{status_tone, tone_glyph, Tone};
use crate::views::overview::phase_word;
use crate::views::{Ctx, Handled, Hint, RenderCtx, Route, View, ViewId};
use crate::widgets::{self, ScrollView};

#[derive(Default)]
pub struct PipelineView {
    scroll: ScrollView,
    /// The phase the route asked for; scrolled to on the next render.
    focus: Option<String>,
}

impl PipelineView {
    fn lines(&self, cx: &RenderCtx<'_>) -> (Vec<Line<'static>>, Option<usize>) {
        let theme = cx.theme;
        let store = cx.store;
        let Some(catalog) = &store.catalog else {
            return (vec![widgets::loading_line(theme, "the catalog")], None);
        };
        let specs = store.current_specs().ready();
        let run = store.current_run().map(|saved| &saved.run);
        let states = phase_states(store.current_repo(), specs, run);
        let skill_name = |id: &str| catalog.skills.first_party.iter().find(|skill| skill.id == id).map(|skill| skill.name.clone()).unwrap_or_else(|| id.to_string());
        let mut lines = widgets::heading(theme, "Pipeline", "Idea to ship, with a gate at every step");
        let mut focus_line = None;
        for (index, phase) in catalog.phases.iter().enumerate() {
            let state = states.get(phase.id.as_str()).copied().unwrap_or(PhaseState::Todo);
            lines.push(Line::default());
            if self.focus.as_deref() == Some(phase.id.as_str()) {
                focus_line = Some(lines.len());
            }
            lines.push(Line::from(vec![
                Span::styled(format!("{:02} ", index + 1), theme.muted()),
                Span::styled(text::owned(&phase.title), theme.heading()),
                Span::raw("  "),
                widgets::tone_pill(theme, state.tone(), phase_word(state)),
            ]));
            lines.push(widgets::kv(theme, "Gate", &phase.gate));
            lines.push(widgets::kv(theme, "Output", &phase.output));
            lines.push(widgets::command(theme, &format!("./bin/{}", phase.command)));
            if !phase.skills.is_empty() {
                let names: Vec<String> = phase.skills.iter().map(|id| skill_name(id)).collect();
                lines.push(widgets::kv(theme, "Skills", &names.join(", ")));
            }
        }
        lines.push(Line::default());
        let running = store.running.has(&store.repo);
        let title = if running { format!("{} running in {}", cx.spinner, store.repo_name(&store.repo)) } else if run.is_some() { "The last run".to_string() } else { "Not run in this console yet: c runs it".to_string() };
        lines.extend(widgets::heading(theme, "10-stage check", &title));
        for (index, stage) in catalog.stages.iter().enumerate() {
            let outcome = run.and_then(|run| run.stages.iter().find(|outcome| outcome.stage == stage.id));
            let (tone, word) = match outcome {
                Some(outcome) => (status_tone(&outcome.status), outcome.status.clone()),
                None => (Tone::Muted, "not run".to_string()),
            };
            lines.push(Line::from(vec![
                Span::styled(format!("{:>2} ", index + 1), theme.muted()),
                Span::styled(format!("{} {:<8}", tone_glyph(tone), word), theme.tone(tone)),
                Span::styled(text::owned(&stage.title), theme.heading()),
                Span::styled(format!("  {}", text::clean(&stage.tool)), theme.muted()),
            ]));
            let detail = outcome.map(|outcome| outcome.reason.as_str()).filter(|reason| !reason.is_empty()).unwrap_or(stage.detail.as_str());
            lines.push(Line::styled(format!("            {}", text::clean(detail)), theme.muted()));
        }
        if let Some(next) = run.and_then(|run| run.next.as_ref()) {
            lines.push(Line::default());
            lines.push(Line::from(vec![Span::styled("Next: ", theme.kicker()), Span::styled(text::owned(&next.action), theme.text())]));
        }
        (lines, focus_line)
    }
}

impl View for PipelineView {
    fn id(&self) -> ViewId {
        ViewId::Pipeline
    }

    fn enter(&mut self, route: &Route, ctx: &mut Ctx<'_>) {
        self.focus = route.param("phase").map(str::to_string);
        ctx.load_specs(false);
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        let (lines, focus) = self.lines(cx);
        if let Some(line) = focus {
            // Scroll the asked-for phase to the top once (rows counted as the scroll view wraps
            // them, beside its scrollbar).
            self.scroll.offset = text::wrapped_height(&lines[..line], area.width.saturating_sub(1) as usize);
            self.focus = None;
        }
        self.scroll.render(frame, area, &lines, cx.theme);
    }

    fn handle_key(&mut self, key: KeyEvent, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_key(key))
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_mouse(mouse))
    }

    fn handle_message(&mut self, _message: Box<dyn Any + Send>, _ctx: &mut Ctx<'_>) {}

    fn refresh(&mut self, ctx: &mut Ctx<'_>) {
        ctx.load_specs(true);
    }

    fn hints(&self) -> Vec<Hint> {
        vec![("↑↓", "scroll"), ("c", "run the check")]
    }
}
