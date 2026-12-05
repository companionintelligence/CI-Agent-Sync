//! Connect your agents: link the store's first-party skills into the chosen repository's
//! harness folders, as the web console's project links panel. The plan
//! (`/api/console/link-plan`) changes nothing and follows the ticked agents and guardrails; the
//! confirmed `skills-link` action writes the links, and what it did stays on show until the
//! section opens again. `do=link` (the `l` key) opens its confirm once, only when the plan has
//! something to write.

use std::any::Any;
use std::collections::HashMap;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{ApiResult, LinkOp, LinkResult};
use crate::handoff::shell_path;
use crate::status::SetupStepId;
use crate::store::{Remote, Store};
use crate::text;
use crate::theme::{Theme, Tone};
use crate::views::setup::{step_check, Section};
use crate::views::{outcome, Action, Ctx, Handled, Hint, RenderCtx, Route, ViewId};
use crate::widgets;
use crate::widgets::confirm::ConfirmDialog;
use crate::widgets::page::{hanging, Page, PageBuilder, Selector};

/// The agents the console links, in the web console's order.
const AGENTS: [&str; 5] = ["claude", "codex", "gemini", "opencode", "cursor"];

/// What the arrows choose among.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Control {
    Agent(usize),
    Guardrails,
    Link,
}

const CONTROLS: &[Control] = &[Control::Agent(0), Control::Agent(1), Control::Agent(2), Control::Agent(3), Control::Agent(4), Control::Guardrails, Control::Link];

/// What the arrows choose among where linking is refused: all but the button, which is last.
fn controls(refused: bool) -> &'static [Control] {
    &CONTROLS[..CONTROLS.len() - usize::from(refused)]
}

/// What to link into a repository: which agents, and Claude's guardrails.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Choice {
    agents: [bool; AGENTS.len()],
    guardrails: bool,
}

impl Default for Choice {
    /// Claude and Codex, as the web console starts.
    fn default() -> Choice {
        Choice { agents: [true, true, false, false, false], guardrails: false }
    }
}

impl Choice {
    fn names(&self) -> Vec<String> {
        AGENTS.iter().zip(self.agents).filter(|(_, on)| *on).map(|(name, _)| name.to_string()).collect()
    }
}

/// A plan: the repository and the ticks it was asked for.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Asked {
    repo: String,
    choice: Choice,
}

struct Planned(Asked, ApiResult<LinkResult>);
/// The confirmed link has started.
struct Started;
struct Linked(String, ApiResult<LinkResult>);

#[derive(Default)]
pub struct AgentsSection {
    /// The ticks, per repository, kept while the console is open.
    choices: HashMap<String, Choice>,
    asked: Option<Asked>,
    plan: Remote<LinkResult>,
    /// What the last plan said about linking into its repository: why it is refused, if it is.
    /// The ticks do not change that, so it stands while a newer plan is on its way.
    answered: Option<(String, Option<String>)>,
    /// What the last link did, and in which repository.
    linked: Option<(String, LinkResult)>,
    /// `do=link` waits for the plan before it asks.
    ask_when_planned: bool,
    linking: bool,
    page: Selector<Control>,
}

/// The operations that write something.
fn writes(op: &LinkOp) -> bool {
    matches!(op.status.as_str(), "create" | "upgrade")
}

/// What a link did, as the web console says it: with paths kept as they are, it never reads as
/// simply done.
fn linked_said(result: &LinkResult) -> (Tone, String) {
    let kept = result.ops.iter().filter(|op| op.status == "kept").count();
    if kept == 0 {
        return (Tone::Ok, "Skills linked".into());
    }
    let paths = if kept == 1 { "1 path kept as it is".to_string() } else { format!("{kept} paths kept as they are") };
    let lead = if result.ops.iter().any(writes) { "Skills linked;" } else { "Nothing new was linked:" };
    (Tone::Warn, format!("{lead} {paths}"))
}

fn op_tone(status: &str) -> Tone {
    match status {
        "present" => Tone::Ok,
        "create" | "upgrade" => Tone::Info,
        "kept" => Tone::Warn,
        _ => Tone::Muted,
    }
}

/// The command that does the same in a terminal, from the store.
fn command(store: &Store) -> String {
    let display = store.current_repo().map(|repo| repo.display.as_str()).unwrap_or(".");
    format!("./bin/agentctl skills link --repo {}", shell_path(display))
}

fn operations(page: &mut PageBuilder<Control>, theme: &Theme, ops: &[LinkOp]) {
    if ops.is_empty() {
        page.line(Line::styled("Nothing to link.", theme.muted()));
    }
    let width = page.width();
    for op in ops {
        let head = vec![widgets::tone_pill(theme, op_tone(&op.status), &format!("{:<7}", op.status)), Span::raw(" ")];
        let body = Line::from(vec![Span::styled(text::owned(&op.path), theme.code()), Span::raw("  "), Span::styled(text::owned(&op.detail), theme.muted())]);
        page.laid(hanging(head, body, width));
    }
}

impl AgentsSection {
    /// Another section is open now: a `do=link` that still waits is dropped.
    pub fn forget_ask(&mut self) {
        self.ask_when_planned = false;
    }

    fn choice(&self, repo: &str) -> Choice {
        self.choices.get(repo).copied().unwrap_or_default()
    }

    /// Why the chosen repository takes no skill link: as its last plan says, else, before one
    /// is in, as its status says.
    fn refusal<'a>(&'a self, store: &'a Store) -> Option<&'a str> {
        match &self.answered {
            Some((repo, reason)) if *repo == store.repo => reason.as_deref(),
            _ => store.read_only(),
        }
    }

    /// The plan the chosen repository's ticks need.
    fn wanted(&self, store: &Store) -> Asked {
        Asked { repo: store.repo.clone(), choice: self.choice(&store.repo) }
    }

    fn load(&mut self, ctx: &mut Ctx<'_>) {
        let wanted = self.wanted(ctx.store);
        let asked = wanted.clone();
        let sent = ctx.spawn(ViewId::Setup, move |api| {
            let result = api.link_plan(&asked.repo, &asked.choice.names(), asked.choice.guardrails);
            Planned(asked, result)
        });
        if sent {
            self.asked = Some(wanted);
            self.plan = Remote::Loading;
        }
    }

    fn toggle(&mut self, control: Control, ctx: &mut Ctx<'_>) {
        let repo = ctx.store.repo.clone();
        let mut choice = self.choice(&repo);
        match control {
            Control::Agent(index) => choice.agents[index] = !choice.agents[index],
            Control::Guardrails => choice.guardrails = !choice.guardrails,
            Control::Link => return,
        }
        self.choices.insert(repo, choice);
        self.linked = None;
        self.load(ctx);
    }

    /// "Link skills into this repository?", then the links.
    fn ask(&mut self, ctx: &mut Ctx<'_>) {
        if self.linking {
            ctx.toast(Tone::Info, "Linking is already running.");
            return;
        }
        if let Some(reason) = self.refusal(ctx.store) {
            ctx.toast(Tone::Warn, reason);
            return;
        }
        let repo = ctx.store.repo.clone();
        let choice = self.choice(&repo);
        if choice.names().is_empty() {
            ctx.toast(Tone::Warn, "Tick at least one agent to link.");
            return;
        }
        let name = ctx.store.repo_name(&repo).to_string();
        let agents = format!("{}{}", choice.names().join(", "), if choice.guardrails { ", with Claude guardrails" } else { "" });
        ctx.confirm(
            ConfirmDialog::new("Link skills into this repository?")
                .text(format!("Creates symlinks from {name} to this store's skills, a CLAUDE.md that imports AGENTS.md, and a managed .gitignore block. The links are recorded in .agent-configs/managed.local.json, the rest in .agent-configs/managed.json. Existing files and folders, and files you edited, are never replaced."))
                .writes(format!("{name}, for {agents}"))
                .confirm_label("Link skills")
                .on_confirm(move |confirmed, ctx| {
                    let target = repo.clone();
                    let started = ctx.track(
                        "Link skills",
                        ViewId::Setup,
                        move |api| {
                            let result = api.skills_link(confirmed, &target, &choice.names(), choice.guardrails);
                            Linked(target, result)
                        },
                        |linked| outcome(&linked.1, |result| format!("{} change(s) for {}", result.ops.iter().filter(|op| writes(op)).count(), result.agents.join(", "))),
                    );
                    match started {
                        true => ctx.send(ViewId::Setup, Started),
                        false => ctx.toast(Tone::Error, "The console is not connected."),
                    }
                }),
        );
    }

    /// `do=link`: ask once the plan is in, and only when it has something to write and linking
    /// is not refused.
    fn ask_if_needed(&mut self, ctx: &mut Ctx<'_>) {
        match &self.plan {
            // The section shows why.
            Remote::Ready(plan) if plan.read_only.is_some() => {}
            Remote::Ready(plan) if plan.status != "error" && plan.ops.iter().any(writes) => self.ask(ctx),
            Remote::Ready(plan) if plan.status != "error" => ctx.toast(Tone::Info, "Nothing to link: the plan has no new or outdated links."),
            // The section shows why there is no plan.
            _ => {}
        }
    }

    fn build(&self, cx: &RenderCtx<'_>, area_width: u16) -> Page<Control> {
        let theme = cx.theme;
        let store = cx.store;
        let mut page = PageBuilder::new(area_width);
        let width = page.width();
        page.line(Line::styled("Connect your agents", theme.heading()));
        page.line(Line::styled("Symlinks the first-party skills into each harness's project folder, so Claude Code, Codex and the rest read the same files from this store. The plan below changes nothing until you link.", theme.muted()));
        page.blank();
        page.line(Line::styled(format!("One reviewed copy for every agent in {}", text::clean(store.repo_name(&store.repo))), theme.heading()));
        let choice = self.choice(&store.repo);
        let refusal = self.refusal(store);
        let selected = self.page.current(controls(refusal.is_some()));
        let style = |control: Control| match selected == Some(control) {
            true if cx.focused => theme.focused(),
            true => theme.selected(),
            false => theme.text(),
        };
        // The ticks, on as few rows as they take.
        let mut rows: Vec<Vec<Span<'static>>> = vec![vec![Span::raw("  ")]];
        let mut column = 2;
        let mut parts = Vec::new();
        for control in &CONTROLS[..CONTROLS.len() - 1] {
            let (on, label) = match control {
                Control::Agent(index) => (choice.agents[*index], AGENTS[*index]),
                _ => (choice.guardrails, "Claude guardrails"),
            };
            let chip = format!("[{}] {label}", if on { "x" } else { " " });
            let size = text::width(&chip);
            if column > 2 && column + 3 + size > width {
                rows.push(vec![Span::raw("  ")]);
                column = 2;
            } else if column > 2 {
                rows.last_mut().expect("a row").push(Span::raw("   "));
                column += 3;
            }
            parts.push((*control, rows.len() - 1, column..column + size));
            rows.last_mut().expect("a row").push(Span::styled(chip, style(*control)));
            column += size;
        }
        let first = page.rows();
        page.laid(rows.into_iter().map(Line::from).collect());
        for (control, at, columns) in parts {
            page.part(control, first + at..first + at + 1, columns);
        }
        let start = page.rows();
        let label = if self.linking { "[ Linking… ]" } else { "[ Link skills ]" };
        match refusal {
            // The button is off, and why stands under it.
            Some(reason) => {
                page.line(Line::from(vec![Span::raw("  "), Span::styled(label, theme.muted())]));
                page.indented(2, Line::styled(text::owned(reason), theme.tone(Tone::Warn)));
            }
            None => {
                let marker = if selected == Some(Control::Link) { "▶ " } else { "  " };
                page.line(Line::from(vec![Span::styled(marker, theme.tone(Tone::Accent)), Span::styled(label, style(Control::Link))]));
                page.item(Control::Link, start);
            }
        }
        page.blank();
        match (&self.linked, &self.plan) {
            (Some((repo, result)), _) if *repo == store.repo => {
                page.line(Line::styled("What the link did:", theme.muted()));
                operations(&mut page, theme, &result.ops);
            }
            (_, Remote::Ready(plan)) if plan.status == "error" => page.text(widgets::error_lines(theme, plan.message.as_deref().unwrap_or("There is no plan."))),
            (_, Remote::Ready(plan)) => operations(&mut page, theme, &plan.ops),
            (_, Remote::Failed(error)) => page.text(widgets::error_lines(theme, &error.message)),
            _ => page.line(widgets::loading_line(theme, "the plan")),
        }
        page.blank();
        page.line(widgets::command(theme, &command(store)));
        page.text(step_check(cx, SetupStepId::Agents));
        page.finish()
    }
}

impl Section for AgentsSection {
    fn open(&mut self, _route: &Route, ctx: &mut Ctx<'_>) {
        self.linked = None;
        self.ask_when_planned = false;
        self.page.select(Control::Link);
        self.load(ctx);
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        let page = self.build(cx, area.width);
        self.page.render(frame, area, &page, cx.theme);
    }

    fn handle_key(&mut self, key: KeyEvent, ctx: &mut Ctx<'_>) -> Handled {
        let controls = controls(self.refusal(ctx.store).is_some());
        if key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) {
            return Handled::from_bool(self.page.handle_key(key, controls));
        }
        let selected = self.page.current(controls);
        match (key.code, selected) {
            (KeyCode::Left, _) => self.page.step(controls, -1),
            (KeyCode::Right, _) => self.page.step(controls, 1),
            (KeyCode::Enter, Some(Control::Link)) => self.ask(ctx),
            (KeyCode::Enter | KeyCode::Char(' '), Some(control @ (Control::Agent(_) | Control::Guardrails))) => self.toggle(control, ctx),
            _ => return Handled::from_bool(self.page.handle_key(key, controls)),
        }
        Handled::Yes
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, ctx: &mut Ctx<'_>) -> Handled {
        if self.page.wheel(mouse) {
            return Handled::Yes;
        }
        let Some(control) = self.page.click(mouse) else {
            return Handled::No;
        };
        self.page.hold(control);
        match control {
            Control::Link => self.ask(ctx),
            other => self.toggle(other, ctx),
        }
        Handled::Yes
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        let message = match message.downcast::<Planned>() {
            Ok(planned) => {
                let Planned(asked, result) = *planned;
                // A plan for ticks since changed is old news.
                if self.asked.as_ref() == Some(&asked) {
                    if let Some(plan) = result.as_ref().ok().filter(|plan| plan.status != "error") {
                        self.answered = Some((asked.repo.clone(), plan.read_only.clone()));
                    }
                    self.plan = Remote::from_result(result);
                    if std::mem::take(&mut self.ask_when_planned) && asked.repo == ctx.store.repo {
                        self.ask_if_needed(ctx);
                    }
                }
                return None;
            }
            Err(other) => other,
        };
        if message.is::<Started>() {
            self.linking = true;
            return None;
        }
        match message.downcast::<Linked>() {
            Ok(linked) => {
                let Linked(repo, result) = *linked;
                self.linking = false;
                match result {
                    Ok(result) => {
                        let (tone, said) = linked_said(&result);
                        ctx.toast(tone, said);
                        self.linked = Some((repo.clone(), result));
                        ctx.changed(repo.clone(), true);
                    }
                    Err(error) => ctx.toast(Tone::Error, error.message),
                }
                if repo == ctx.store.repo {
                    self.load(ctx);
                }
                None
            }
            Err(other) => Some(other),
        }
    }

    fn refresh(&mut self, ctx: &mut Ctx<'_>) {
        self.linked = None;
        self.load(ctx);
    }

    fn act(&mut self, action: Action, ctx: &mut Ctx<'_>) -> bool {
        if !matches!(action, Action::Link) {
            return false;
        }
        match &self.plan {
            Remote::Ready(_) if self.asked == Some(self.wanted(ctx.store)) => self.ask_if_needed(ctx),
            Remote::Loading => self.ask_when_planned = true,
            _ => {
                self.ask_when_planned = true;
                self.load(ctx);
            }
        }
        true
    }

    fn repo_changed(&mut self) {
        self.asked = None;
        self.plan = Remote::NotAsked;
        self.answered = None;
        self.linked = None;
        self.ask_when_planned = false;
        self.page.reset();
    }

    fn copy_command(&self, store: &Store) -> Option<String> {
        Some(command(store))
    }

    fn hints(&self) -> Vec<Hint> {
        let mut hints = vec![("↑↓", "choose"), ("Space", "tick"), ("l", "link skills"), ("y", "copy")];
        if matches!(self.answered, Some((_, Some(_)))) {
            hints.retain(|(key, _)| *key != "l");
        }
        hints
    }
}
