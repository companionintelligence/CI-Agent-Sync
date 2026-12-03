//! Overview: the chosen repository's state (registry, specs, sign-off, mode), the delivery
//! phases, the last 10-stage run and the catalog's counts, as the web console's Overview.
//! It reads the catalog and the specs the console already holds; nothing loads here but the
//! specs (through `ctx.load_specs`).

use std::any::Any;

use ratatui::crossterm::event::{KeyEvent, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::store::{phase_states, PhaseState};
use crate::text;
use crate::theme::{status_tone, tone_glyph, Tone};
use crate::views::{Ctx, Handled, Hint, RenderCtx, Route, View, ViewId};
use crate::widgets::{self, ScrollView};

#[derive(Default)]
pub struct OverviewView {
    scroll: ScrollView,
}

/// A phase's state as words, as the web console's pipeline: Done, Not yet, Needs review, Failing.
pub fn phase_word(state: PhaseState) -> &'static str {
    match state {
        PhaseState::Done => "Done",
        PhaseState::Todo => "Not yet",
        PhaseState::Warn => "Needs review",
        PhaseState::Error => "Failing",
    }
}

impl OverviewView {
    fn lines(&self, cx: &RenderCtx<'_>) -> Vec<Line<'static>> {
        let theme = cx.theme;
        let store = cx.store;
        let Some(catalog) = &store.catalog else {
            return vec![widgets::loading_line(theme, "the catalog")];
        };
        let repo = store.current_repo();
        let specs_state = store.current_specs();
        let specs = specs_state.ready();
        let run = store.current_run().map(|saved| &saved.run);
        let mut lines = widgets::heading(theme, "Overview", repo.map(|repo| repo.name.as_str()).unwrap_or("CI Agent Sync"));
        lines.push(Line::styled("Spec-first development for privacy-first apps: write the stories, check them against a model, generate the core, prove what matters, and sign off before you ship.", theme.muted()));
        lines.push(Line::default());

        // Signals, each with a glyph and words.
        let mut signals: Vec<Span<'static>> = Vec::new();
        let mut signal = |tone: Tone, label: String| {
            if !signals.is_empty() {
                signals.push(Span::raw("  "));
            }
            signals.push(widgets::tone_pill(theme, tone, &label));
        };
        let registry = repo.is_some_and(|repo| repo.registry);
        signal(if registry { Tone::Ok } else { Tone::Muted }, if registry { "Registry".into() } else { "No registry".into() });
        match specs {
            Some(specs) => {
                let count = specs.specs.len();
                signal(if count > 0 { Tone::Ok } else { Tone::Muted }, format!("{count} literate spec{}", if count == 1 { "" } else { "s" }));
                let findings = specs.review.findings.len();
                if specs.review.lock_present {
                    signal(if findings > 0 { Tone::Warn } else { Tone::Ok }, if findings > 0 { format!("{findings} awaiting sign-off") } else { "All signed off".into() });
                } else {
                    signal(Tone::Muted, "No lock file".into());
                }
                signal(Tone::Info, format!("mode: {}", if specs.config.mode.is_empty() { "typescript" } else { specs.config.mode.as_str() }));
            }
            None if specs_state.is_loading() => signal(Tone::Info, format!("{} loading specs", cx.spinner)),
            None => signal(Tone::Muted, "Specs unknown".into()),
        }
        if let Some(error) = specs_state.error() {
            signal(Tone::Error, format!("Spec load failed: {}", error.message));
        }
        lines.push(Line::from(signals));
        lines.push(Line::default());

        // Delivery phases.
        lines.extend(widgets::heading(theme, "Delivery pipeline", "From idea to shipped, with a gate at every step"));
        let states = phase_states(repo, specs, run);
        for (index, phase) in catalog.phases.iter().enumerate() {
            let state = states.get(phase.id.as_str()).copied().unwrap_or(PhaseState::Todo);
            lines.push(Line::from(vec![
                Span::styled(format!("{:02} ", index + 1), theme.muted()),
                Span::styled(format!("{} {:<13}", tone_glyph(state.tone()), phase_word(state)), theme.tone(state.tone())),
                Span::styled(text::owned(&phase.title), theme.heading()),
                Span::styled(format!("  {}", text::clean(&phase.output)), theme.muted()),
            ]));
        }
        lines.push(Line::default());

        // The 10-stage check.
        let saved = store.current_run();
        let when = match saved {
            Some(saved) if !saved.at.is_empty() => format!("Last run at {}", saved.at),
            Some(_) => "Last run in this console".to_string(),
            None => "Not run in this console yet".to_string(),
        };
        lines.extend(widgets::heading(theme, "10-stage check", &when));
        let running = store.running.has(&store.repo);
        for (index, stage) in catalog.stages.iter().enumerate() {
            let outcome = run.and_then(|run| run.stages.iter().find(|outcome| outcome.stage == stage.id));
            let (tone, word) = match outcome {
                Some(outcome) => (status_tone(&outcome.status), outcome.status.clone()),
                None if running => (Tone::Info, "running".to_string()),
                None => (Tone::Muted, "not run".to_string()),
            };
            let detail = outcome.map(|outcome| outcome.reason.clone()).unwrap_or_else(|| stage.tool.clone());
            lines.push(Line::from(vec![
                Span::styled(format!("{:>2} ", index + 1), theme.muted()),
                Span::styled(format!("{} {:<8}", tone_glyph(tone), word), theme.tone(tone)),
                Span::styled(text::owned(&stage.title), theme.text()),
                Span::styled(format!("  {}", text::clean(&detail)), theme.muted()),
            ]));
        }
        if let Some(next) = run.and_then(|run| run.next.as_ref()) {
            lines.push(Line::from(vec![Span::styled("Next: ", theme.kicker()), Span::styled(text::owned(&next.action), theme.text())]));
        }
        lines.push(Line::default());

        // Counts.
        lines.extend(widgets::heading(theme, "Catalog", ""));
        let count = |key: &str| catalog.counts.get(key).copied().unwrap_or(0);
        for (label, key, note) in [
            ("Skills", "skills", "first-party, audit-first"),
            ("Toolchains", "toolchains", "pinned exactly"),
            ("Blueprints", "blueprints", "full-stack templates"),
            ("Harnesses", "harnesses", "one portable policy"),
            ("MCP servers", "mcp_servers", "reviewed, off by default"),
            ("Workflow packs", "workflows", "approval-gated"),
        ] {
            lines.push(Line::from(vec![Span::styled(format!("{:>4} ", count(key)), theme.heading()), Span::styled(format!("{label:<15}"), theme.text()), Span::styled(note, theme.muted())]));
        }
        lines.push(Line::default());
        lines.push(Line::from(vec![
            Span::styled("Privacy boundary. ", theme.heading()),
            Span::styled("This console listens on loopback only. Credential values stay in 1Password, native sessions stay in each app, and every write needs your confirmation and the page token.", theme.muted()),
        ]));
        lines
    }
}

impl View for OverviewView {
    fn id(&self) -> ViewId {
        ViewId::Overview
    }

    fn enter(&mut self, route: &Route, ctx: &mut Ctx<'_>) {
        let _ = route;
        ctx.load_specs(false);
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        let lines = self.lines(cx);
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
        vec![("↑↓", "scroll")]
    }
}
