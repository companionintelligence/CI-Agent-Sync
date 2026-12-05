//! The command palette's entries, as the web console's palette: "Go to" every screen, spec and
//! Setup section, "Do" every action (a Do entry runs the same handler as its key, which asks
//! before it writes), the open screens' own entries, the console's own, and "Copy" the
//! terminal commands. Nothing here runs a command.

use crate::api::CheckName;
use crate::app::{App, Command, Route, ViewId};
use crate::handoff::{claude_command, codex_command, copy_commands, in_repo, sync_prompt};
use crate::status::{CheckState, NextId, ProblemKind};
use crate::store::{JobStatus, Store};
use crate::ui;
use crate::views::setup::operate::Card;
use crate::views::{plural, Action};
use crate::widgets::palette::{PaletteAction, PaletteItem};

pub(crate) fn items(app: &App) -> Vec<PaletteItem> {
    let store = &app.store;
    let mut items = go_to(store, &app.route);
    items.extend(actions(store, &app.route));
    for view in &app.views {
        items.extend(view.commands(store));
    }
    items.extend(console(store));
    items.extend(copy(store));
    items
}

/// A spec of the chosen repository: from its status, or from its specs before that.
struct Entry {
    file: String,
    title: String,
    route: Route,
}

fn specs(store: &Store) -> Vec<Entry> {
    if let Some(status) = store.status() {
        return status.specs.iter().map(|spec| Entry { file: spec.file.clone(), title: spec.title.clone(), route: Route::parse(&spec.route) }).collect();
    }
    let Some(payload) = store.current_specs().ready() else {
        return Vec::new();
    };
    payload
        .specs
        .iter()
        .map(|spec| Entry {
            file: spec.file.clone(),
            title: if spec.title.is_empty() { spec.module_name.clone() } else { spec.title.clone() },
            route: Route::new(ViewId::Spec).with("spec", spec.file.clone()),
        })
        .collect()
}

/// The spec on screen, else the first.
fn current<'a>(specs: &'a [Entry], route: &Route) -> Option<&'a Entry> {
    let on_screen = if route.view == ViewId::Spec { route.param("spec") } else { None };
    specs.iter().find(|entry| Some(entry.file.as_str()) == on_screen).or_else(|| specs.first())
}

fn waiting(store: &Store) -> u64 {
    store.status().map_or(0, |status| status.counts.signoff.waiting)
}

/// Where the waiting changes are read: the next step's own address when it is the review.
fn review_route(store: &Store) -> Route {
    match store.status() {
        Some(status) if status.next.id == NextId::Review => Route::parse(&status.next.route),
        _ => Route::new(ViewId::Spec).with("view", "review"),
    }
}

/// A route on the spec `entry`, with `values`.
fn scoped(entry: Option<&Entry>, values: &[(&str, &str)]) -> Route {
    let mut route = Route::new(ViewId::Spec);
    if let Some(entry) = entry {
        route = route.with("spec", entry.file.clone());
    }
    for (key, value) in values {
        route = route.with(key, *value);
    }
    route
}

fn setup(section: &str) -> Route {
    Route::new(ViewId::Setup).with("section", section)
}

fn go(title: impl Into<String>, detail: impl Into<String>, route: Route) -> PaletteItem {
    PaletteItem::new("Go to", title, detail, PaletteAction::Navigate(route))
}

fn go_to(store: &Store, route: &Route) -> Vec<PaletteItem> {
    let catalog = store.catalog.as_ref();
    let repo = store.current_repo().map(|repo| repo.name.clone());
    let specs = specs(store);
    let spec = current(&specs, route);
    let about = spec.map(|spec| spec.title.clone()).or_else(|| repo.clone()).unwrap_or_else(|| "This repository".into());
    let mut items = vec![
        go("Home", repo.unwrap_or_else(|| "This repository".into()), Route::new(ViewId::Home)),
        go("Check details", "The last check, stage by stage", Route::new(ViewId::Home).with("details", "check")),
    ];
    items.extend(specs.iter().map(|entry| go(format!("{} · {}", entry.title, entry.file), "Spec", entry.route.clone())));
    items.extend([
        go("Problems", about.clone(), scoped(spec, &[("tab", "problems")])),
        go("Rules", about.clone(), scoped(spec, &[("tab", "rules")])),
        go("Coverage", about.clone(), scoped(spec, &[("tab", "coverage")])),
        go("Prototype notes", about.clone(), scoped(spec, &[("tab", "coverage")])),
    ]);
    if spec.is_some() {
        items.push(go("Edit source", about.clone(), scoped(spec, &[("view", "source")])));
        items.push(go("Side by side", about, scoped(spec, &[("view", "split")])));
    }
    let changes = waiting(store);
    if changes > 0 {
        let detail = if store.read_only().is_some() { "Read each change" } else { "Read each change, then sign off" };
        items.push(go(format!("Review {}", plural(changes as usize, "change", "changes")), detail, review_route(store)));
    }
    let counted = |label: &str, count: Option<String>| match count {
        Some(count) => format!("{label} · {count}"),
        None => label.to_string(),
    };
    items.extend([
        go("Setup", "Get this machine and the repository ready", Route::new(ViewId::Setup)),
        go("Install the verification tools", counted("Setup · Toolchains", catalog.map(|catalog| catalog.toolchains.len().to_string())), setup("tools")),
        go("Connect your agents", "Setup", setup("agents")),
        go("Add the CI check", "Setup", setup("ci")),
        go(counted("Skills", catalog.map(|catalog| catalog.skills.first_party.len().to_string())), "Setup", setup("skills")),
        go(counted("Harnesses & MCP", catalog.map(|catalog| format!("{} · {}", plural(catalog.harnesses.len(), "harness", "harnesses"), plural(catalog.mcp_servers.len(), "MCP server", "MCP servers")))), "Setup", setup("harnesses")),
        go(counted("Workflows", catalog.map(|catalog| plural(catalog.workflows.len(), "pack", "packs"))), "Setup", setup("workflows")),
        go("Operate", "Setup", setup("operate")),
        go("Worktrees", "Setup", setup("worktrees")),
        go(counted("New app", catalog.map(|catalog| plural(catalog.blueprints.len(), "blueprint", "blueprints"))), "Start from a blueprint", Route::new(ViewId::NewApp)),
    ]);
    items.extend(
        ui::repo_order(store)
            .into_iter()
            .filter(|repo| ui::listed(repo) || repo.id == store.repo)
            .map(|repo| PaletteItem::new("Go to", format!("Repository · {}", repo.name), repo.display.clone(), PaletteAction::Repo(repo.id.clone()))),
    );
    if !store.console_url.is_empty() {
        items.push(PaletteItem::new("Go to", "Portable config wizard", "Setup · copies its address", PaletteAction::Copy(format!("{}/setup", store.console_url.trim_end_matches('/')))));
    }
    items
}

fn do_item(title: impl Into<String>, detail: impl Into<String>, action: PaletteAction) -> PaletteItem {
    PaletteItem::new("Do", title, detail, action)
}

fn actions(store: &Store, route: &Route) -> Vec<PaletteItem> {
    let specs = specs(store);
    let spec = current(&specs, route);
    let mut items = Vec::new();
    let running = store.is_running(&store.repo) || store.status().is_some_and(|status| status.check.state == CheckState::Running);
    if !running {
        items.push(do_item("Run check", "Asks first", PaletteAction::Command(Command::RunCheck)));
    }
    // A read-only repository takes no new spec, sign-off or skill link.
    let writable = store.read_only().is_none();
    if writable {
        items.push(do_item("New spec", "Asks first", PaletteAction::Command(Command::NewSpec)));
    }
    if writable && waiting(store) > 0 {
        items.push(do_item("Sign off", "Asks first", PaletteAction::Navigate(review_route(store).with("do", "signoff"))));
    }
    let on_spec = route.view == ViewId::Spec;
    let rule = if on_spec { route.param("rule") } else { None };
    if let (Some(_), Some(rule)) = (spec, rule) {
        items.push(do_item("Edit rule", rule.to_string(), PaletteAction::Navigate(scoped(spec, &[("tab", "rules"), ("rule", rule), ("do", "edit")]))));
    }
    if let Some(entry) = spec {
        items.push(do_item("Edit source", entry.title.clone(), PaletteAction::Navigate(scoped(spec, &[("view", "source"), ("do", "edit")]))));
        let mut values = vec![("tab", "rules"), ("try", "1")];
        values.extend(rule.map(|rule| ("rule", rule)));
        items.push(do_item("Try it", entry.title.clone(), PaletteAction::Navigate(scoped(spec, &values))));
    }
    if let (true, Some(entry), Some(status)) = (on_spec, spec, store.status()) {
        let broken = status.problems.iter().filter(|problem| problem.kind == ProblemKind::Rule && problem.seed.is_some() && problem.spec.as_deref() == Some(entry.file.as_str()));
        items.extend(broken.map(|problem| do_item("Replay", problem.title.clone(), PaletteAction::Navigate(Route::parse(&problem.route)))));
    }
    if writable {
        items.push(do_item("Link skills", "Asks first", PaletteAction::Navigate(setup("agents").with("do", "link"))));
    }
    if !store.probing {
        items.push(do_item("Check tools again", "Setup", PaletteAction::Act(setup("tools"), Action::CheckTools)));
    }
    items.push(do_item("Create app", "Start from a blueprint", PaletteAction::Navigate(Route::new(ViewId::NewApp))));
    let operation = |title: &str, detail: &str, card: Card| do_item(title, detail, PaletteAction::Act(setup("operate"), Action::Operate(card)));
    items.extend([
        operation("Generate portable config", "Asks first", Card::Render),
        operation("Create redacted backup", "Asks first", Card::Backup),
        operation("Preview backup", "Read-only", Card::Check(CheckName::BackupPlan)),
        operation("Run doctor", "Read-only", Card::Check(CheckName::Doctor)),
        operation("Run fleet smoke", "Read-only", Card::Check(CheckName::Fleet)),
        operation("Run marketplace audit", "Read-only", Card::Check(CheckName::Marketplace)),
    ]);
    if on_spec {
        let words = if store.quint { "Hide Quint" } else { "Show Quint" };
        items.push(do_item(words, "Every rule's description, with its Quint", PaletteAction::Command(Command::Quint)));
    }
    items.push(do_item("Open activity", "This session's jobs", PaletteAction::Command(Command::Activity)));
    if store.jobs.iter().any(|job| job.status != JobStatus::Running) {
        items.push(do_item("Clear activity", "This session's finished jobs", PaletteAction::Command(Command::ClearJobs)));
    }
    items.push(do_item("Change theme", "Light or dark", PaletteAction::Command(Command::Theme)));
    items
}

fn console(store: &Store) -> Vec<PaletteItem> {
    let item = |title: &str, detail: &str, command: Command| PaletteItem::new("Console", title, detail, PaletteAction::Command(command));
    // Quitting stops only a console this terminal started, never one it was pointed at.
    let leaving = if store.own_console { "Stops the console this terminal started" } else { "The console keeps running" };
    vec![
        item("Refresh this screen", "Load what it shows again", Command::Refresh),
        item("Help", "Every key", Command::Help),
        item("Choose a repository", "Every checkout in the workspace", Command::PickRepo),
        item("Quit", leaving, Command::Quit),
    ]
}

fn copy(store: &Store) -> Vec<PaletteItem> {
    let repo = store.current_repo();
    let item = |title: &str, detail: &str, text: String| PaletteItem::new("Copy", title, detail, PaletteAction::Copy(text));
    let mut items = Vec::new();
    if let Some(command) = store.status().and_then(|status| status.next.command.as_deref()) {
        let line = in_repo(repo, command);
        items.push(item("Next step in a terminal", &line, line.clone()));
    }
    for (command, detail) in [("agentctl status", "Where this repository stands"), ("agentctl spec check", "Check this repository"), ("agentctl review", "Read each change before signing off")] {
        let line = in_repo(repo, command);
        items.push(item(&line, detail, line.clone()));
    }
    let prompt = sync_prompt(store.status());
    items.push(item("Copy sync prompt", "For an agent: bring code and specs back in line", prompt.clone()));
    items.push(item("Claude Code command", "Edits and the check only, no sign-off", claude_command(repo, &prompt)));
    items.push(item("Codex command", "Edits and the check only, no sign-off", codex_command(repo, &prompt)));
    items.extend(copy_commands(store.catalog.as_ref()).into_iter().map(|(command, detail)| item(&command, &detail, command.clone())));
    items
}
