//! New app: the reviewed, privacy-first blueprints (the spec, the core, a loopback-only shell,
//! tests that cite each rule, and the skills an agent needs). The terminal command and the
//! agent prompt are copied, never run.

use std::any::Any;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{Blueprint, Catalog};
use crate::store::Store;
use crate::text;
use crate::theme::{Theme, Tone};
use crate::views::{Ctx, Handled, Hint, RenderCtx, Route, View, ViewId};
use crate::widgets::page::{indented, Page, PageBuilder, Selector};
use crate::widgets::{self, ScrollView};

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

/// The command that makes the app from a terminal.
fn terminal_command(blueprint: &Blueprint) -> String {
    format!("./bin/{}", blueprint.command.replace("<dir>", "../my-app"))
}

fn page(theme: &Theme, catalog: &Catalog, workspace: &str, selected: Option<&str>, focused: bool, area_width: u16) -> Page<String> {
    let mut page = PageBuilder::new(area_width);
    let width = page.width();
    page.line(Line::styled("New app", theme.kicker()));
    page.line(Line::styled("Start a privacy-first app", theme.heading()));
    page.line(Line::styled("Each blueprint copies into a new folder in your workspace. Nothing is installed or run.", theme.muted()));
    if catalog.blueprints.is_empty() {
        page.blank();
        page.line(Line::styled("No blueprints: add one to integrations/blueprints.yaml.", theme.muted()));
    }
    for blueprint in &catalog.blueprints {
        page.blank();
        let start = page.rows();
        let chosen = selected == Some(blueprint.id.as_str());
        let style = match chosen {
            true if focused => theme.focused(),
            true => theme.selected(),
            false => theme.heading(),
        };
        page.line(Line::from(vec![Span::styled(if chosen { "▶ " } else { "  " }, theme.tone(Tone::Accent)), Span::styled(text::owned(&blueprint.name), style), Span::raw("  "), widgets::tone_pill(theme, Tone::Ok, "privacy-first")]));
        page.indented(2, Line::styled(text::owned(&blueprint.summary), theme.text()));
        let stack: Vec<String> = blueprint.stack.iter().map(|(key, value)| format!("{key}: {value}")).collect();
        if !stack.is_empty() {
            page.indented(2, Line::styled(text::owned(&stack.join(" · ")), theme.muted()));
        }
        page.indented(2, widgets::command(theme, &terminal_command(blueprint)));
        if chosen {
            let mut details = vec![widgets::kv(theme, "Privacy", &blueprint.privacy)];
            if !blueprint.skills.is_empty() {
                details.push(widgets::kv(theme, "Skills", &blueprint.skills.join(", ")));
            }
            if !blueprint.pipeline.is_empty() {
                details.push(widgets::kv(theme, "Phases", &blueprint.pipeline.join(" → ")));
            }
            for line in &details {
                page.laid(indented(2, line, width));
            }
        }
        page.item(blueprint.id.clone(), start);
    }
    page.blank();
    page.line(Line::from(vec![Span::styled("From a terminal: ", theme.heading()), Span::styled("./bin/agentctl new list shows every blueprint; without --apply it only lists the files it would write.", theme.muted())]));
    if !workspace.is_empty() {
        page.line(Line::styled(format!("New projects go in a new folder under {}.", text::clean(workspace)), theme.muted()));
    }
    page.finish()
}

#[derive(Default)]
pub struct NewAppView {
    page: Selector<String>,
    scroll: ScrollView,
}

impl NewAppView {
    fn items(store: &Store) -> Vec<String> {
        store.catalog.as_ref().map(|catalog| catalog.blueprints.iter().map(|blueprint| blueprint.id.clone()).collect()).unwrap_or_default()
    }

    fn chosen<'a>(&self, store: &'a Store) -> Option<&'a Blueprint> {
        let id = self.page.current(&NewAppView::items(store))?;
        store.catalog.as_ref()?.blueprints.iter().find(|blueprint| blueprint.id == id)
    }
}

impl View for NewAppView {
    fn id(&self) -> ViewId {
        ViewId::NewApp
    }

    fn enter(&mut self, _route: &Route, _ctx: &mut Ctx<'_>) {}

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        let Some(catalog) = &cx.store.catalog else {
            self.scroll.render(frame, area, &[widgets::loading_line(cx.theme, "the catalog")], cx.theme);
            return;
        };
        let selected = self.page.current(&NewAppView::items(cx.store));
        let page = page(cx.theme, catalog, &cx.store.workspace_root, selected.as_deref(), cx.focused, area.width);
        self.page.render(frame, area, &page, cx.theme);
    }

    fn handle_key(&mut self, key: KeyEvent, ctx: &mut Ctx<'_>) -> Handled {
        if !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) {
            let copied = match key.code {
                KeyCode::Char('y') => Some(self.chosen(ctx.store).map(terminal_command)),
                KeyCode::Char('p') => Some(self.chosen(ctx.store).map(agent_prompt)),
                _ => None,
            };
            if let Some(copied) = copied {
                match copied {
                    Some(text) => ctx.copy(text),
                    None => ctx.toast(Tone::Info, "Nothing to copy here."),
                }
                return Handled::Yes;
            }
        }
        let items = NewAppView::items(ctx.store);
        Handled::from_bool(self.page.handle_key(key, &items))
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _ctx: &mut Ctx<'_>) -> Handled {
        if self.page.wheel(mouse) {
            return Handled::Yes;
        }
        match self.page.click(mouse) {
            Some(id) => {
                self.page.select(id);
                Handled::Yes
            }
            None => Handled::No,
        }
    }

    fn handle_message(&mut self, _message: Box<dyn Any + Send>, _ctx: &mut Ctx<'_>) {}

    fn refresh(&mut self, _ctx: &mut Ctx<'_>) {}

    fn hints(&self, _store: &Store) -> Vec<Hint> {
        vec![("y", "copy command"), ("p", "copy prompt"), ("/", "search"), ("w", "repo"), ("a", "activity")]
    }

    fn keys(&self, _store: &Store) -> Vec<Hint> {
        vec![("↑ ↓  j k", "choose a blueprint"), ("y", "copy its terminal command"), ("p", "copy a prompt for an agent")]
    }
}
