//! New app: the reviewed, privacy-first blueprints (the spec, the core, a loopback-only shell,
//! tests that cite each rule, and the skills an agent needs). Enter asks for the new folder's
//! name, shows what would be copied, and asks before the `scaffold` action writes it; the
//! result lists the next steps. The terminal command and the agent prompt are copied, never
//! run.

use std::any::Any;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{ApiResult, Blueprint, ScaffoldResult};
use crate::store::Store;
use crate::text;
use crate::theme::Tone;
use crate::views::{outcome, Ctx, Handled, Hint, RenderCtx, Route, View, ViewId};
use crate::widgets::confirm::{ConfirmDialog, Prompt};
use crate::widgets::page::{indented, Page, PageBuilder, Selector};
use crate::widgets::{self, ScrollView};

/// What copying a blueprint does, as the web console says before it asks.
const COPIES: &str = "Copies the blueprint into a new, empty folder in your workspace and replaces its name. Nothing is installed or run.";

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

/// A new folder's name, as the server takes it: a letter or digit, then letters, digits,
/// dots, dashes and underscores, 81 characters at most.
pub fn folder_name(name: &str) -> bool {
    name.len() <= 81 && name.starts_with(|c: char| c.is_ascii_alphanumeric()) && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// A blueprint and the folder to copy it into.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Folder {
    blueprint: String,
    name: String,
}

/// The name prompt's answer.
struct Named(Folder);
struct Planned(Folder, ApiResult<ScaffoldResult>);
/// The confirmed copy of a blueprint has started.
struct Started(String);
struct Created(ApiResult<ScaffoldResult>);

/// The question for the new folder's name; `error` is why the last one was refused.
fn name_prompt(blueprint: &Blueprint, workspace: &str, name: &str, error: Option<String>) -> Prompt {
    let id = blueprint.id.clone();
    let place = if workspace.is_empty() { "the workspace".to_string() } else { text::owned(workspace) };
    let mut prompt = Prompt::new(format!("New {}", blueprint.name), "New folder name")
        .value(name)
        .hint(format!("New folder under {place}"))
        .validate(|name| (!folder_name(name)).then(|| "Name the new folder with letters, digits, dots, dashes or underscores".to_string()))
        .on_submit(move |name, ctx| ctx.send(ViewId::NewApp, Named(Folder { blueprint: id, name })));
    prompt.error = error;
    prompt
}

/// The question before the copy, with what the plan says it writes.
fn copy_dialog(title: String, folder: Folder, plan: &ScaffoldResult) -> ConfirmDialog {
    ConfirmDialog::new(title).text(COPIES).writes(format!("{}: {} files", plan.target, plan.files.len())).confirm_label("Create app").on_confirm(move |confirmed, ctx| {
        let Folder { blueprint, name } = folder;
        let id = blueprint.clone();
        let started = ctx.track(format!("Scaffold {blueprint}"), ViewId::NewApp, move |api| Created(api.scaffold(confirmed, &blueprint, &name)), |created| outcome(&created.0, |result| result.message.clone()));
        match started {
            true => ctx.send(ViewId::NewApp, Started(id)),
            false => ctx.toast(Tone::Error, "The console is not connected."),
        }
    })
}

/// "App created": what was written and the next steps, which `y` copies.
fn created_dialog(result: &ScaffoldResult) -> ConfirmDialog {
    let steps = result.next_steps.join("\n");
    let mut lines = vec![Line::from(format!("{} files in {}. Next, in a terminal:", result.files.len(), text::clean(&result.target))), Line::default()];
    lines.extend(result.next_steps.iter().map(|step| Line::from(format!("  {}", text::clean(step)))));
    ConfirmDialog::ask("App created", move |ctx| ctx.copy(steps)).lines(lines).confirm_label("Copy steps").buttons("Done", ("copy steps", "done"))
}

/// What the arrows and the mouse choose: a blueprint, or its "Create app".
#[derive(Clone, Debug, PartialEq, Eq)]
enum Pick {
    Card(String),
    Create(String),
}

#[derive(Default)]
pub struct NewAppView {
    page: Selector<Pick>,
    scroll: ScrollView,
    /// The folder whose plan is on its way.
    planning: Option<Folder>,
    /// The blueprint being copied.
    creating: Option<String>,
}

impl NewAppView {
    fn items(store: &Store) -> Vec<Pick> {
        store.catalog.as_ref().map(|catalog| catalog.blueprints.iter().map(|blueprint| Pick::Card(blueprint.id.clone())).collect()).unwrap_or_default()
    }

    fn blueprint<'a>(store: &'a Store, id: &str) -> Option<&'a Blueprint> {
        store.catalog.as_ref()?.blueprints.iter().find(|blueprint| blueprint.id == id)
    }

    fn chosen<'a>(&self, store: &'a Store) -> Option<&'a Blueprint> {
        match self.page.current(&NewAppView::items(store))? {
            Pick::Card(id) | Pick::Create(id) => NewAppView::blueprint(store, &id),
        }
    }

    /// Ask for the new folder's name.
    fn create(&mut self, id: &str, ctx: &mut Ctx<'_>) {
        if self.creating.is_some() {
            ctx.toast(Tone::Info, "An app is being created.");
            return;
        }
        let store = ctx.store;
        if let Some(blueprint) = NewAppView::blueprint(store, id) {
            ctx.prompt(name_prompt(blueprint, &store.workspace_root, "", None));
        }
    }

    fn page(&self, cx: &RenderCtx<'_>, area_width: u16) -> Page<Pick> {
        let theme = cx.theme;
        let mut page = PageBuilder::new(area_width);
        let width = page.width();
        page.line(Line::styled("New app", theme.kicker()));
        page.line(Line::styled("Start a privacy-first app", theme.heading()));
        page.line(Line::styled("Each blueprint copies into a new folder in your workspace. Nothing is installed or run.", theme.muted()));
        let blueprints = cx.store.catalog.as_ref().map(|catalog| catalog.blueprints.as_slice()).unwrap_or_default();
        if blueprints.is_empty() {
            page.blank();
            page.line(Line::styled("No blueprints: add one to integrations/blueprints.yaml.", theme.muted()));
        }
        let selected = match self.page.current(&NewAppView::items(cx.store)) {
            Some(Pick::Card(id) | Pick::Create(id)) => Some(id),
            None => None,
        };
        for blueprint in blueprints {
            page.blank();
            let start = page.rows();
            let chosen = selected.as_deref() == Some(blueprint.id.as_str());
            let style = match chosen {
                true if cx.focused => theme.focused(),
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
            let mut button = None;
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
                let label = if self.creating.as_deref() == Some(blueprint.id.as_str()) {
                    "[ Creating… ]"
                } else if self.planning.as_ref().is_some_and(|folder| folder.blueprint == blueprint.id) {
                    "[ Planning… ]"
                } else {
                    "[ Create app ]"
                };
                button = Some((page.rows(), text::width(label)));
                page.line(Line::from(vec![Span::raw("  "), Span::styled(label, theme.link())]));
            }
            page.item(Pick::Card(blueprint.id.clone()), start);
            if let Some((row, size)) = button {
                page.part(Pick::Create(blueprint.id.clone()), row..row + 1, 2..2 + size);
            }
        }
        page.blank();
        page.line(Line::from(vec![Span::styled("From a terminal: ", theme.heading()), Span::styled("./bin/agentctl new list shows every blueprint; without --apply it only lists the files it would write.", theme.muted())]));
        if !cx.store.workspace_root.is_empty() {
            page.line(Line::styled(format!("New projects go in a new folder under {}.", text::clean(&cx.store.workspace_root)), theme.muted()));
        }
        page.finish()
    }
}

impl View for NewAppView {
    fn id(&self) -> ViewId {
        ViewId::NewApp
    }

    fn enter(&mut self, _route: &Route, _ctx: &mut Ctx<'_>) {}

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        if cx.store.catalog.is_none() {
            self.scroll.render(frame, area, &[widgets::loading_line(cx.theme, "the catalog")], cx.theme);
            return;
        }
        let page = self.page(cx, area.width);
        self.page.render(frame, area, &page, cx.theme);
    }

    fn handle_key(&mut self, key: KeyEvent, ctx: &mut Ctx<'_>) -> Handled {
        if !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) {
            if key.code == KeyCode::Enter {
                if let Some(id) = self.chosen(ctx.store).map(|blueprint| blueprint.id.clone()) {
                    self.create(&id, ctx);
                    return Handled::Yes;
                }
            }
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

    fn handle_mouse(&mut self, mouse: MouseEvent, ctx: &mut Ctx<'_>) -> Handled {
        if self.page.wheel(mouse) {
            return Handled::Yes;
        }
        match self.page.click(mouse) {
            Some(Pick::Card(id)) => self.page.select(Pick::Card(id)),
            Some(Pick::Create(id)) => {
                self.page.select(Pick::Card(id.clone()));
                self.create(&id, ctx);
            }
            None => return Handled::No,
        }
        Handled::Yes
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, ctx: &mut Ctx<'_>) {
        let message = match message.downcast::<Named>() {
            Ok(named) => {
                let Named(folder) = *named;
                let asked = folder.clone();
                let sent = ctx.spawn(ViewId::NewApp, move |api| {
                    let plan = api.scaffold_plan(&asked.blueprint, &asked.name);
                    Planned(asked, plan)
                });
                match sent {
                    true => self.planning = Some(folder),
                    false => ctx.toast(Tone::Error, "The console is not connected."),
                }
                return;
            }
            Err(other) => other,
        };
        let message = match message.downcast::<Planned>() {
            Ok(planned) => {
                let Planned(folder, result) = *planned;
                if self.planning.as_ref() != Some(&folder) {
                    return;
                }
                self.planning = None;
                let store = ctx.store;
                let Some(blueprint) = NewAppView::blueprint(store, &folder.blueprint) else { return };
                match result {
                    Ok(plan) if plan.status != "error" => ctx.confirm(copy_dialog(format!("New {}", blueprint.name), folder, &plan)),
                    // The name goes back for another try, with the server's reason.
                    Ok(plan) => ctx.prompt(name_prompt(blueprint, &store.workspace_root, &folder.name, Some(plan.message))),
                    Err(error) => ctx.prompt(name_prompt(blueprint, &store.workspace_root, &folder.name, Some(error.message))),
                }
                return;
            }
            Err(other) => other,
        };
        let message = match message.downcast::<Started>() {
            Ok(started) => {
                self.creating = Some(started.0);
                return;
            }
            Err(other) => other,
        };
        if let Ok(created) = message.downcast::<Created>() {
            self.creating = None;
            match created.0 {
                Ok(result) if result.status != "error" => {
                    ctx.toast(Tone::Ok, result.message.clone());
                    ctx.confirm(created_dialog(&result));
                    // The new folder is listed once it is a git checkout.
                    ctx.reload_repos();
                }
                Ok(result) => ctx.toast(Tone::Error, result.message),
                Err(error) => ctx.toast(Tone::Error, error.message),
            }
        }
    }

    fn refresh(&mut self, _ctx: &mut Ctx<'_>) {}

    fn hints(&self, _store: &Store) -> Vec<Hint> {
        vec![("Enter", "create app"), ("y", "copy command"), ("p", "copy prompt"), ("/", "search"), ("w", "repo"), ("a", "activity")]
    }

    fn keys(&self, _store: &Store) -> Vec<Hint> {
        vec![("Enter", "create an app from the blueprint (asks first)"), ("↑ ↓  j k", "choose a blueprint"), ("y", "copy its terminal command"), ("p", "copy a prompt for an agent")]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_name_is_what_the_server_takes() {
        for name in ["a", "my-notes", "Notes_2.0", "9lives", &"a".repeat(81)] {
            assert!(folder_name(name), "{name}");
        }
        for name in ["", "-a", ".a", "_a", "a b", "a/b", "é", &"a".repeat(82)] {
            assert!(!folder_name(name), "{name}");
        }
    }
}
