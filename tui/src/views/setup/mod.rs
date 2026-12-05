//! Setup: get this machine and the chosen repository ready. A checklist of three steps
//! (install the verification tools, connect your agents, add the CI check) with "2 of 3"
//! progress, the other sections under More, and the open section below the list. Every word of
//! the checklist comes from the setup status; this screen adds only key hints.
//!
//! Each section is its own module behind the [`Section`] trait, as the web console's section
//! renderers.

pub mod agents;
pub mod ci;
pub mod harnesses;
pub mod operate;
pub mod skills;
pub mod tools;
pub mod workflows;
pub mod worktrees;

use std::any::Any;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEvent};
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use ratatui::Frame;

use crate::handoff::in_repo;
use crate::status::{SetupScope, SetupState, SetupStep, SetupStepId};
use crate::store::{Remote, Store};
use crate::text;
use crate::theme::Tone;
use crate::views::{remote_lines, Action, Ctx, Handled, Hint, RenderCtx, Route, View, ViewId};
use crate::widgets::page::{with_right, Page, PageBuilder, Selector};
use crate::widgets::{self};

/// One part of Setup: the three checklist steps, then the sections under More.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SectionId {
    Tools,
    Agents,
    Ci,
    Skills,
    Harnesses,
    Workflows,
    Operate,
    Worktrees,
}

impl SectionId {
    pub const ALL: [SectionId; 8] = [SectionId::Tools, SectionId::Agents, SectionId::Ci, SectionId::Skills, SectionId::Harnesses, SectionId::Workflows, SectionId::Operate, SectionId::Worktrees];
    pub const STEPS: [SectionId; 3] = [SectionId::Tools, SectionId::Agents, SectionId::Ci];
    pub const MORE: [SectionId; 5] = [SectionId::Skills, SectionId::Harnesses, SectionId::Workflows, SectionId::Operate, SectionId::Worktrees];

    /// The id in `setup?section=`.
    pub fn id(self) -> &'static str {
        match self {
            SectionId::Tools => "tools",
            SectionId::Agents => "agents",
            SectionId::Ci => "ci",
            SectionId::Skills => "skills",
            SectionId::Harnesses => "harnesses",
            SectionId::Workflows => "workflows",
            SectionId::Operate => "operate",
            SectionId::Worktrees => "worktrees",
        }
    }

    pub fn title(self) -> &'static str {
        match self {
            SectionId::Tools => "Install the verification tools",
            SectionId::Agents => "Connect your agents",
            SectionId::Ci => "Add the CI check",
            SectionId::Skills => "Skills",
            SectionId::Harnesses => "Harnesses & MCP",
            SectionId::Workflows => "Workflows",
            SectionId::Operate => "Operate",
            SectionId::Worktrees => "Worktrees",
        }
    }

    pub fn from_id(id: &str) -> Option<SectionId> {
        SectionId::ALL.into_iter().find(|section| section.id() == id)
    }

    pub fn of_step(step: SetupStepId) -> SectionId {
        match step {
            SetupStepId::Tools => SectionId::Tools,
            SetupStepId::Agents => SectionId::Agents,
            SetupStepId::Ci => SectionId::Ci,
        }
    }

    /// The checklist step this section is, if it is one.
    pub fn step(self) -> Option<SetupStepId> {
        [SetupStepId::Tools, SetupStepId::Agents, SetupStepId::Ci].into_iter().find(|step| SectionId::of_step(*step) == self)
    }

    fn route(self) -> Route {
        Route::new(ViewId::Setup).with("section", self.id())
    }
}

/// An open section, drawn below the checklist. Like [`View`], inside Setup.
pub trait Section {
    /// The section opened, or its route changed: load what it needs.
    fn open(&mut self, route: &Route, ctx: &mut Ctx<'_>) {
        let _ = (route, ctx);
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>);

    fn handle_key(&mut self, key: KeyEvent, ctx: &mut Ctx<'_>) -> Handled;

    fn handle_mouse(&mut self, mouse: MouseEvent, ctx: &mut Ctx<'_>) -> Handled {
        let _ = (mouse, ctx);
        Handled::No
    }

    /// A background result: handle it and return None, or return it when it is not this
    /// section's.
    fn handle_message(&mut self, message: Box<dyn Any + Send>, ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        let _ = ctx;
        Some(message)
    }

    /// Load again (`r`).
    fn refresh(&mut self, ctx: &mut Ctx<'_>) {
        let _ = ctx;
    }

    /// An action a route or the palette asked for; true when the section ran it.
    fn act(&mut self, action: Action, ctx: &mut Ctx<'_>) -> bool {
        let _ = (action, ctx);
        false
    }

    /// Another repository was chosen: drop what belongs to the old one.
    fn repo_changed(&mut self) {}

    /// What `y` copies while the section is open, when it has a command of its own.
    fn copy_command(&self, store: &Store) -> Option<String> {
        let _ = store;
        None
    }

    fn hints(&self) -> Vec<Hint> {
        vec![("↑↓", "scroll")]
    }
}

/// A checklist step's own panel: where it stands, the command that does it and the one that
/// shows it.
pub(crate) fn step_lines(cx: &RenderCtx<'_>, id: SetupStepId, note: Option<&str>) -> Vec<Line<'static>> {
    let theme = cx.theme;
    let setup = match &cx.store.setup {
        Remote::Ready(setup) => setup,
        other => return remote_lines(theme, other, "setup steps", |_| Vec::new()),
    };
    let Some(step) = setup.steps.iter().find(|step| step.id == id) else {
        return vec![Line::styled(format!("This console's checklist does not list \"{}\".", SectionId::of_step(id).title()), theme.muted())];
    };
    let (glyph, tone) = step.state.mark();
    let mut lines = vec![Line::from(vec![Span::styled(format!("{glyph} "), theme.tone(tone)), Span::styled(text::owned(&step.label), theme.heading())]), Line::styled(text::owned(&step.detail), theme.text())];
    if let Some(note) = note {
        lines.push(Line::styled(note.to_string(), theme.muted()));
    }
    if let Some(command) = &step.command {
        lines.push(Line::default());
        lines.push(widgets::command(theme, &step_command(cx.store, step, command)));
    }
    lines.push(check_line(cx, step));
    lines
}

/// The command that shows where a step stands.
fn check_line(cx: &RenderCtx<'_>, step: &SetupStep) -> Line<'static> {
    Line::from(vec![Span::styled("Check: ", cx.theme.muted()), Span::styled(text::owned(&step_command(cx.store, step, &step.check)), cx.theme.code())])
}

/// A step's [`check_line`], once the checklist is in.
pub(crate) fn step_check(cx: &RenderCtx<'_>, id: SetupStepId) -> Option<Line<'static>> {
    cx.store.setup.ready()?.steps.iter().find(|step| step.id == id).map(|step| check_line(cx, step))
}

/// A step's command as it runs from anywhere: a repository's after `cd`.
fn step_command(store: &Store, step: &SetupStep, command: &str) -> String {
    match step.scope {
        SetupScope::Repository => in_repo(store.current_repo(), command),
        SetupScope::Machine => command.to_string(),
    }
}

#[derive(Default)]
pub struct SetupView {
    repo: String,
    open: Option<SectionId>,
    page: Selector<SectionId>,
    /// Where the open section was drawn, for clicks.
    section_area: Rect,
    tools: tools::ToolsSection,
    agents: agents::AgentsSection,
    ci: ci::CiSection,
    skills: skills::SkillsSection,
    harnesses: harnesses::HarnessesSection,
    workflows: workflows::WorkflowsSection,
    operate: operate::OperateSection,
    worktrees: worktrees::WorktreesSection,
}

impl SetupView {
    fn section(&mut self, id: SectionId) -> &mut dyn Section {
        match id {
            SectionId::Tools => &mut self.tools,
            SectionId::Agents => &mut self.agents,
            SectionId::Ci => &mut self.ci,
            SectionId::Skills => &mut self.skills,
            SectionId::Harnesses => &mut self.harnesses,
            SectionId::Workflows => &mut self.workflows,
            SectionId::Operate => &mut self.operate,
            SectionId::Worktrees => &mut self.worktrees,
        }
    }

    fn section_ref(&self, id: SectionId) -> &dyn Section {
        match id {
            SectionId::Tools => &self.tools,
            SectionId::Agents => &self.agents,
            SectionId::Ci => &self.ci,
            SectionId::Skills => &self.skills,
            SectionId::Harnesses => &self.harnesses,
            SectionId::Workflows => &self.workflows,
            SectionId::Operate => &self.operate,
            SectionId::Worktrees => &self.worktrees,
        }
    }

    /// The heading with its progress, the three steps and the More row; `compact` while a
    /// section is open on a short screen.
    fn checklist(&self, cx: &RenderCtx<'_>, area_width: u16, compact: bool) -> Page<SectionId> {
        let theme = cx.theme;
        let store = cx.store;
        let mut page = PageBuilder::new(area_width);
        let width = page.width();
        let setup = store.setup.ready();
        let progress = match (&store.setup, setup) {
            _ if store.probing => "Checking…".to_string(),
            (_, Some(setup)) => format!("{} done", text::clean(&setup.label)),
            (Remote::Loading, None) => "Loading…".to_string(),
            _ => String::new(),
        };
        page.laid(with_right(0, Line::styled("Setup", theme.heading()), Line::styled(progress, theme.muted()), width));
        if let Remote::Failed(error) = &store.setup {
            page.text(widgets::error_lines(theme, "The setup checklist did not load."));
            page.indented(2, Line::styled(text::owned(&error.message), theme.text()));
            if error.status == 404 {
                page.indented(2, Line::styled("Restart the console: `./bin/agent-atlas --open`.", theme.text()));
            }
            page.indented(2, Line::styled("p tries again.", theme.muted()));
        }
        let selected = self.page.current(&SectionId::ALL);
        let style = |section: SectionId| match selected == Some(section) {
            true if cx.focused && self.open.is_none() => theme.focused(),
            true => theme.selected(),
            false => theme.text(),
        };
        let repo = store.current_repo().map(|repo| text::owned(crate::ui::short_name(&repo.name))).unwrap_or_default();
        for (index, section) in SectionId::STEPS.into_iter().enumerate() {
            let step = setup.and_then(|setup| setup.steps.iter().find(|step| SectionId::of_step(step.id) == section));
            let chosen = selected == Some(section);
            let (glyph, tone) = step.map(|step| step.state.mark()).unwrap_or(("○", Tone::Muted));
            let label = step.map(|step| text::owned(&step.label)).unwrap_or_else(|| section.title().to_string());
            let mut spans = vec![
                Span::styled(if chosen { "▶ " } else { "  " }, theme.tone(Tone::Accent)),
                Span::styled(format!("{glyph} "), theme.tone(tone)),
                Span::styled(format!("{} {label}", index + 1), style(section)),
            ];
            if step.map(|step| step.optional).unwrap_or(section != SectionId::Tools) {
                spans.push(Span::styled(" · Optional", theme.muted()));
            }
            let machine = step.map(|step| step.scope == SetupScope::Machine).unwrap_or(section == SectionId::Tools);
            let place = if machine { "This machine".to_string() } else { repo.clone() };
            let start = page.rows();
            page.laid(with_right(0, Line::from(spans), Line::styled(place, theme.muted()), width));
            if let Some(step) = step.filter(|_| !compact) {
                page.indented(6, Line::styled(text::owned(&step.detail), theme.muted()));
                if let Some(command) = step.command.as_deref().filter(|_| chosen && step.state != SetupState::Done) {
                    page.indented(6, Line::styled(text::owned(&step_command(store, step, command)), theme.code()));
                }
            }
            page.item(section, start);
        }
        // More: the other sections on as few rows as they take.
        let mut rows: Vec<Vec<Span<'static>>> = Vec::new();
        let mut row = vec![Span::styled("  More: ", theme.muted())];
        let mut column = 8;
        let mut parts = Vec::new();
        for section in SectionId::MORE {
            let title = section.title();
            if column > 8 && column + 3 + title.len() > width {
                rows.push(std::mem::replace(&mut row, vec![Span::raw(" ".repeat(8))]));
                column = 8;
            } else if column > 8 {
                row.push(Span::styled(" · ", theme.muted()));
                column += 3;
            }
            parts.push((section, rows.len(), column..column + title.len()));
            row.push(Span::styled(title, if selected == Some(section) { style(section) } else { theme.link() }));
            column += title.len();
        }
        rows.push(row);
        let first = page.rows();
        page.laid(rows.into_iter().map(Line::from).collect());
        for (section, at, columns) in parts {
            page.part(section, first + at..first + at + 1, columns);
        }
        if self.open.is_none() {
            page.blank();
            page.line(Line::from(vec![Span::styled("Privacy boundary. ", theme.heading()), Span::styled("This console listens on loopback only. Credential values stay in 1Password, native sessions stay in each app, and every write needs your confirmation and the page token.", theme.muted())]));
        }
        page.finish()
    }

    fn copy(&self, ctx: &mut Ctx<'_>) {
        let store = ctx.store;
        let section = self.open.or_else(|| self.page.current(&SectionId::ALL));
        let command = section.and_then(|section| {
            self.section_ref(section).copy_command(store).filter(|_| self.open.is_some()).or_else(|| {
                let step = store.setup.ready()?.steps.iter().find(|step| SectionId::of_step(step.id) == section)?;
                let command = step.command.as_ref().filter(|_| step.state != SetupState::Done).unwrap_or(&step.check);
                Some(step_command(store, step, command))
            })
        });
        match command {
            Some(command) => ctx.copy(command),
            None => ctx.toast(Tone::Info, "Nothing to copy here."),
        }
    }

    /// Probe this machine's tools again, for the checklist and the open table alike.
    fn check_tools(&mut self, ctx: &mut Ctx<'_>) {
        ctx.load_setup(true);
        if self.open == Some(SectionId::Tools) {
            self.tools.refresh(ctx);
        }
    }
}

impl View for SetupView {
    fn id(&self) -> ViewId {
        ViewId::Setup
    }

    fn enter(&mut self, route: &Route, ctx: &mut Ctx<'_>) {
        if self.repo != ctx.store.repo {
            self.repo = ctx.store.repo.clone();
            self.page.reset();
            for section in SectionId::ALL {
                self.section(section).repo_changed();
            }
        }
        self.open = route.param("section").and_then(SectionId::from_id);
        if self.open != Some(SectionId::Agents) {
            self.agents.forget_ask();
        }
        ctx.load_setup(false);
        ctx.load_specs(false);
        ctx.load_status(false);
        if let Some(section) = self.open {
            self.page.select(section);
            self.section(section).open(route, ctx);
        }
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        let Some(open) = self.open else {
            self.section_area = Rect::default();
            let page = self.checklist(cx, area.width, false);
            self.page.render(frame, area, &page, cx.theme);
            return;
        };
        let page = self.checklist(cx, area.width, area.height < 30);
        let height = (page.lines.len() as u16).min(area.height.saturating_sub(8)).max(4).min(area.height);
        let [list, rule, section] = Layout::vertical([Constraint::Length(height), Constraint::Length(1), Constraint::Min(0)]).areas(area);
        self.page.render(frame, list, &page, cx.theme);
        frame.render_widget(Paragraph::new(Line::styled("─".repeat(usize::from(rule.width)), cx.theme.border())), rule);
        self.section_area = section;
        self.section(open).render(frame, section, cx);
    }

    fn handle_key(&mut self, key: KeyEvent, ctx: &mut Ctx<'_>) -> Handled {
        if let Some(open) = self.open {
            if self.section(open).handle_key(key, ctx) == Handled::Yes {
                return Handled::Yes;
            }
        }
        let plain = !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
        match key.code {
            KeyCode::Esc if self.open.is_some() => ctx.back_or(Route::new(ViewId::Setup)),
            KeyCode::Char('p') if plain => self.check_tools(ctx),
            KeyCode::Char('l') if plain => ctx.navigate(SectionId::Agents.route().with("do", "link")),
            KeyCode::Char('y') if plain => self.copy(ctx),
            KeyCode::Enter if self.open.is_none() => {
                if let Some(section) = self.page.current(&SectionId::ALL) {
                    ctx.navigate(section.route());
                }
            }
            _ if self.open.is_none() => return Handled::from_bool(self.page.handle_key(key, &SectionId::ALL)),
            _ => return Handled::No,
        }
        Handled::Yes
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, ctx: &mut Ctx<'_>) -> Handled {
        let area = self.section_area;
        let inside = mouse.column >= area.x && mouse.column < area.right() && mouse.row >= area.y && mouse.row < area.bottom();
        if let Some(open) = self.open.filter(|_| inside) {
            return self.section(open).handle_mouse(mouse, ctx);
        }
        if self.page.wheel(mouse) {
            return Handled::Yes;
        }
        match self.page.click(mouse) {
            Some(section) => {
                self.page.select(section);
                ctx.navigate(section.route());
                Handled::Yes
            }
            None => Handled::No,
        }
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, ctx: &mut Ctx<'_>) {
        let mut message = Some(message);
        for section in SectionId::ALL {
            let Some(pending) = message.take() else {
                return;
            };
            message = self.section(section).handle_message(pending, ctx);
        }
    }

    fn refresh(&mut self, ctx: &mut Ctx<'_>) {
        ctx.load_setup(true);
        if let Some(open) = self.open {
            self.section(open).refresh(ctx);
        }
    }

    fn act(&mut self, action: Action, ctx: &mut Ctx<'_>) {
        match action {
            Action::CheckTools => {
                ctx.load_setup(true);
                self.tools.refresh(ctx);
            }
            Action::Operate(card) => self.operate.run(card, ctx),
            other => {
                if let Some(open) = self.open {
                    self.section(open).act(other, ctx);
                }
            }
        }
    }

    fn crumb(&self, _store: &Store) -> Option<String> {
        self.open.map(|section| section.title().to_string())
    }

    fn hints(&self, store: &Store) -> Vec<Hint> {
        let mut hints = match self.open {
            Some(open) => {
                let mut hints = self.section_ref(open).hints();
                hints.push(("Esc", "close"));
                hints
            }
            None => vec![("Enter", "open"), ("p", "check tools again"), ("l", "link skills"), ("y", "copy")],
        };
        // A read-only repository takes no skill link.
        if store.read_only().is_some() {
            hints.retain(|(key, _)| *key != "l");
        }
        hints
    }

    fn keys(&self, store: &Store) -> Vec<Hint> {
        let mut keys = vec![("Enter", "open the chosen section"), ("↑ ↓  j k", "choose a section"), ("p", "check tools again"), ("l", "link skills (asks first)"), ("y", "copy the step's command"), ("Esc", "close the section, or go back")];
        if store.read_only().is_some() {
            keys.retain(|(key, _)| *key != "l");
        }
        keys
    }
}
