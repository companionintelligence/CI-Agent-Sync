//! Blueprints: the reviewed, privacy-first app templates (the spec, the core, a loopback-only
//! shell, tests that cite each rule, and the skills an agent needs). Scaffolding a new project
//! (`api::Client::scaffold_plan`, then `scaffold` after a confirm that lists the files and the
//! folder) belongs here; the agent prompt and the terminal command are copied, never run.

use std::any::Any;

use ratatui::crossterm::event::{KeyEvent, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{Blueprint, Catalog};
use crate::text;
use crate::theme::{Theme, Tone};
use crate::views::{Ctx, Handled, Hint, RenderCtx, Route, View, ViewId};
use crate::widgets::{self, ScrollView};

#[derive(Default)]
pub struct BlueprintsView {
    scroll: ScrollView,
}

/// A prompt a person pastes into any agent to start from a blueprint with the store's skills.
pub fn agent_prompt(blueprint: &Blueprint) -> String {
    [
        format!("Create a new {} with CI Agent Sync.", blueprint.name.to_lowercase()),
        format!("1. Run `agentctl new {} <dir> --apply`, then `npm install` and `npm test` in <dir>.", blueprint.id),
        "2. Run `agentctl skills link --repo <dir> --apply` and read AGENTS.md there.".to_string(),
        "3. Follow the loop: change spec/**/*.md first, run `agentctl spec check --repo .`, do what its `next:` line says.".to_string(),
        "4. Stop before sign-off and ask me to review: never run `agentctl spec accept` yourself.".to_string(),
        format!("Load these skills: {}.", blueprint.skills.join(", ")),
    ]
    .join("\n")
}

fn lines(theme: &Theme, catalog: &Catalog, workspace: &str) -> Vec<Line<'static>> {
    let mut lines = widgets::heading(theme, "Blueprints", "Start a privacy-first app");
    lines.push(Line::styled("Reviewed starting points with the spec, the core, a loopback-only shell, tests that cite each rule, and the skills an agent needs. Scaffolding writes a new folder and nothing else.", theme.muted()));
    if catalog.blueprints.is_empty() {
        lines.push(Line::default());
        lines.push(Line::styled("No blueprints: add one to integrations/blueprints.yaml.", theme.muted()));
    }
    for blueprint in &catalog.blueprints {
        lines.push(Line::default());
        lines.push(Line::from(vec![Span::styled(text::owned(&blueprint.name), theme.heading()), Span::raw("  "), widgets::tone_pill(theme, Tone::Ok, "privacy-first")]));
        lines.extend(widgets::paragraph(&blueprint.summary, theme.text()));
        lines.push(widgets::kv(theme, "Privacy", &blueprint.privacy));
        for (key, value) in blueprint.stack.iter() {
            lines.push(widgets::kv(theme, &format!("  {key}"), value));
        }
        if !blueprint.skills.is_empty() {
            lines.push(widgets::kv(theme, "Skills", &blueprint.skills.join(", ")));
        }
        if !blueprint.pipeline.is_empty() {
            lines.push(widgets::kv(theme, "Pipeline", &blueprint.pipeline.join(" → ")));
        }
        lines.push(widgets::command(theme, &format!("./bin/{}", blueprint.command.replace("<dir>", "../my-app"))));
    }
    lines.push(Line::default());
    lines.push(Line::from(vec![Span::styled("From a terminal: ", theme.heading()), Span::styled("./bin/agentctl new list shows every blueprint; without --apply it only lists the files it would write.", theme.muted())]));
    if !workspace.is_empty() {
        lines.push(Line::styled(format!("New projects go in a new folder under {}.", text::clean(workspace)), theme.muted()));
    }
    lines
}

impl View for BlueprintsView {
    fn id(&self) -> ViewId {
        ViewId::Blueprints
    }

    fn enter(&mut self, _route: &Route, _ctx: &mut Ctx<'_>) {}

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        let lines = match &cx.store.catalog {
            Some(catalog) => lines(cx.theme, catalog, &cx.store.workspace_root),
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
