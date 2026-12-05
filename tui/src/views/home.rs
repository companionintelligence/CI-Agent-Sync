//! Home: the chosen repository's next step. Its name, the Write, Check and Sign off steps, one
//! primary action (always the next step), four counts, its specs and the last check, with the
//! ten stages under Check details. Every word comes from the repository status; this screen adds
//! only relative times and key hints.

use std::any::Any;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEvent};
use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::Repo;
use crate::handoff::in_repo;
use crate::status::{self, CheckState, NextAction, NextId, RepoState, RepoStatus, StepId, StepState};
use crate::store::{Remote, Store};
use crate::text;
use crate::theme::{Theme, Tone};
use crate::views::{status_error, AppEvent, Ctx, Handled, Hint, RenderCtx, Route, View, ViewId};
use crate::widgets::page::{columns, hanging, indented, with_right, Page, PageBuilder, Selector};

/// From this width (as the page wraps) the steps and the counts sit side by side.
const WIDE: usize = 69;

/// One of the four counts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Count {
    Rules,
    Stories,
    Signoff,
    Notes,
}

/// What on Home can be chosen or clicked.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Item {
    Primary,
    /// The Check step: the ten stages open from it.
    CheckStep,
    Count(Count),
    Spec(String),
    Coverage,
    NewSpec,
    /// The last check's line and its `d` hint.
    Details,
}

#[derive(Default)]
pub struct HomeView {
    page: Selector<Item>,
    details: bool,
    repo: String,
}

/// What the arrows move among: the next step, then the specs; for a repository with no
/// literate specs but something to check, Coverage (with a registry) and New spec, unless
/// the repository is read-only.
fn choices(status: &RepoStatus, repo: Option<&Repo>) -> Vec<Item> {
    let mut items = vec![Item::Primary];
    items.extend(status.specs.iter().map(|spec| Item::Spec(spec.file.clone())));
    if status.specs.is_empty() && status.state != RepoState::NoSpecs {
        if repo.is_some_and(|repo| repo.registry) {
            items.push(Item::Coverage);
        }
        if status.read_only.is_none() {
            items.push(Item::NewSpec);
        }
    }
    items
}

/// Whether the repository's check runs, here or elsewhere.
fn running(store: &Store, status: &RepoStatus) -> bool {
    status.next.id == NextId::Running || store.is_running(&store.repo)
}

/// Where a count leads, as the web console's count cards.
fn count_route(status: &RepoStatus, count: Count) -> Route {
    let spec = |file: Option<&str>, tab: &str| {
        let route = Route::new(ViewId::Spec);
        match file {
            Some(file) => route.with("spec", file).with("tab", tab),
            None => route.with("tab", tab),
        }
    };
    let first = status.specs.first().map(|spec| spec.file.as_str());
    match count {
        Count::Rules => match status.specs.iter().find(|spec| spec.rules.broken > 0) {
            Some(broken) => spec(Some(&broken.file), "problems"),
            None => spec(first, "rules"),
        },
        Count::Stories => match status.specs.iter().find(|spec| spec.stories.tested < spec.stories.total) {
            Some(untested) => spec(Some(&untested.file), "coverage"),
            None => match first {
                Some(file) => Route::new(ViewId::Spec).with("spec", file),
                None => Route::new(ViewId::Spec),
            },
        },
        Count::Signoff if status.next.id == NextId::Review => Route::parse(&status.next.route),
        Count::Signoff => Route::new(ViewId::Spec).with("view", "review"),
        Count::Notes if status.next.id == NextId::Notes => Route::parse(&status.next.route),
        Count::Notes => spec(first, "coverage"),
    }
}

fn step_mark(state: StepState, spinner: &'static str) -> (&'static str, Tone) {
    match state {
        StepState::Done => ("✓", Tone::Ok),
        StepState::Current => ("●", Tone::Accent),
        StepState::Todo => ("○", Tone::Muted),
        StepState::Error => ("✗", Tone::Error),
        StepState::Running => (spinner, Tone::Info),
    }
}

/// The last check in one line; narrow screens leave out where it ran.
fn last_check(store: &Store, status: &RepoStatus, wide: bool) -> String {
    let now = status::now_ms();
    let check = &status.check;
    if check.state == CheckState::Running || store.is_running(&store.repo) {
        return match &check.running {
            Some(running) => format!("Checking now, started {} {}", status::ago(&running.at, now), running.source.words()),
            None => "Checking now".into(),
        };
    }
    match &check.last {
        Some(last) => {
            let place = if wide { format!(" {}", last.source.words()) } else { String::new() };
            let mut line = format!("Last check {}{place} · {}", status::ago(&last.at, now), last.summary);
            if check.state == CheckState::Stopped {
                line.push_str(" · a newer check stopped");
            } else if check.stale {
                line.push_str(" · specs changed since");
            }
            line
        }
        None if check.state == CheckState::Stopped => "The last check stopped before it finished".into(),
        None => "Not checked yet".into(),
    }
}

fn key_hint(theme: &Theme, key: &str, label: &str) -> Line<'static> {
    Line::from(vec![Span::styled(key.to_string(), theme.key()), Span::styled(format!(" {label}"), theme.muted())])
}

/// The style of a chosen item: strong while the screen has the keys.
fn chosen_style(cx: &RenderCtx<'_>, chosen: bool, plain: Style) -> Style {
    match chosen {
        true if cx.focused => cx.theme.focused(),
        true => cx.theme.selected(),
        false => plain,
    }
}

impl HomeView {
    fn build(&self, cx: &RenderCtx<'_>, area_width: u16) -> Page<Item> {
        let theme = cx.theme;
        let store = cx.store;
        let mut page = PageBuilder::new(area_width);
        let width = page.width();
        let wide = width >= WIDE;
        let repo = store.current_repo();
        let name = Line::styled(text::owned(repo.map(|repo| repo.name.as_str()).unwrap_or(&store.repo)), theme.heading());
        match repo.filter(|_| wide) {
            Some(repo) => {
                let registry = if repo.registry { "" } else { " · no registry" };
                // A path too long to sit beside the name is cut at its start, never mid-folder.
                let room = width.saturating_sub(name.width() + 2 + text::width(registry));
                let path = text::truncate_start(&text::clean(&repo.display), room.max(16));
                page.laid(with_right(0, name, Line::styled(format!("{path}{registry}"), theme.muted()), width));
                page.blank();
            }
            None => page.line(name),
        }
        match store.current_status() {
            Remote::Ready(status) => {
                let chosen = self.page.current(&choices(status, repo));
                if let Some(reason) = &status.read_only {
                    page.indented(usize::from(wide), Line::styled(text::owned(reason), theme.tone(Tone::Warn)));
                    page.blank();
                }
                self.steps(&mut page, cx, status, wide);
                page.blank();
                self.primary(&mut page, cx, status, chosen == Some(Item::Primary), wide);
                page.blank();
                self.counts(&mut page, theme, status, wide);
                page.blank();
                self.specs(&mut page, cx, status, chosen.as_ref(), wide);
                page.blank();
                self.last_line(&mut page, cx, status, wide);
                if self.details {
                    self.check_details(&mut page, cx, status, wide);
                }
            }
            Remote::Failed(error) => {
                page.blank();
                status_error(&mut page, theme, error);
            }
            Remote::Loading | Remote::NotAsked => {
                page.blank();
                page.line(Line::styled("Loading…", theme.muted()));
            }
        }
        page.finish()
    }

    fn steps(&self, page: &mut PageBuilder<Item>, cx: &RenderCtx<'_>, status: &RepoStatus, wide: bool) {
        let theme = cx.theme;
        let width = page.width();
        let running = running(cx.store, status);
        let head = |step: &status::Step| {
            let state = if running && step.id == StepId::Check { StepState::Running } else { step.state };
            let (mark, tone) = step_mark(state, cx.spinner);
            let style = if state == StepState::Current { theme.heading() } else { theme.text() };
            (Span::styled(format!("{mark} "), theme.tone(tone)), style)
        };
        if wide && !status.steps.is_empty() {
            let column = ((width - 1) / status.steps.len()).min(29);
            let cells: Vec<(usize, Vec<Line<'static>>)> = status
                .steps
                .iter()
                .map(|step| {
                    let (mark, style) = head(step);
                    let mut lines = vec![Line::from(vec![mark, Span::styled(text::owned(&step.label), style)])];
                    lines.extend(indented(2, &Line::styled(text::owned(&step.detail), theme.muted()), column.saturating_sub(1)));
                    (column, lines)
                })
                .collect();
            let start = page.rows();
            page.laid(columns(1, &cells));
            if let Some(at) = status.steps.iter().position(|step| step.id == StepId::Check) {
                let left = 1 + at * column;
                page.part(Item::CheckStep, start..page.rows(), left..left + column);
            }
            return;
        }
        for step in &status.steps {
            let (mark, style) = head(step);
            let start = page.rows();
            page.laid(hanging(vec![mark, Span::styled(format!("{:<10}", text::clean(&step.label)), style)], Line::styled(text::owned(&step.detail), theme.muted()), width));
            if step.id == StepId::Check {
                page.item(Item::CheckStep, start);
            }
        }
    }

    fn primary(&self, page: &mut PageBuilder<Item>, cx: &RenderCtx<'_>, status: &RepoStatus, chosen: bool, wide: bool) {
        let theme = cx.theme;
        let width = page.width();
        let indent = usize::from(wide);
        let start = page.rows();
        let next = &status.next;
        if running(cx.store, status) {
            let style = chosen_style(cx, chosen, theme.heading());
            page.indented(indent, Line::from(vec![Span::styled(format!("{} ", cx.spinner), theme.tone(Tone::Info)), Span::styled("Checking…", style)]));
            if next.id == NextId::Running {
                page.indented(indent + 2, Line::styled(text::owned(&next.detail), theme.muted()));
            }
            page.item(Item::Primary, start);
            return;
        }
        let style = chosen_style(cx, chosen, theme.heading());
        let button = Line::from(vec![Span::styled("▶ ", theme.tone(Tone::Accent)), Span::styled(text::owned(&next.label), style)]);
        let enter = if chosen { Line::styled("Enter", theme.key()) } else { Line::default() };
        page.laid(with_right(indent, button, enter, width));
        page.indented(indent + 2, Line::styled(text::owned(&next.detail), theme.muted()));
        // Without specs the command is shown once, where the specs would be.
        if let Some(command) = next.command.as_deref().filter(|_| wide && status.state != RepoState::NoSpecs) {
            let command = Line::styled(text::owned(&in_repo(cx.store.current_repo(), command)), theme.code());
            page.laid(with_right(indent + 2, command, key_hint(theme, "y", "copy"), width));
        }
        page.item(Item::Primary, start);
    }

    fn counts(&self, page: &mut PageBuilder<Item>, theme: &Theme, status: &RepoStatus, wide: bool) {
        let counts = &status.counts;
        let tone = |warn: bool, tone: Tone| if warn { theme.tone(tone) } else { theme.text() };
        let rows = [
            (Count::Rules, "Rules", &counts.rules.label, &counts.rules.sub, tone(counts.rules.broken > 0, Tone::Error)),
            (Count::Stories, "Stories", &counts.stories.label, &counts.stories.sub, tone(counts.stories.tested < counts.stories.total, Tone::Warn)),
            (Count::Signoff, "Sign-off", &counts.signoff.label, &counts.signoff.sub, tone(counts.signoff.waiting > 0, Tone::Warn)),
            (Count::Notes, "Notes", &counts.notes.label, &counts.notes.sub, tone(counts.notes.open > 0, Tone::Warn)),
        ];
        let widths: Vec<usize> = rows
            .iter()
            .map(|(_, title, label, sub, _)| [text::width(title), text::width(label), sub.as_deref().map(text::width).unwrap_or(0)].into_iter().max().unwrap_or(0) + 3)
            .map(|width| width.max(18))
            .collect();
        // The last column's padding may run past the edge.
        if wide && widths.iter().sum::<usize>() < page.width() + 3 {
            let cells: Vec<(usize, Vec<Line<'static>>)> = rows
                .iter()
                .zip(&widths)
                .map(|((_, title, label, sub, style), width)| {
                    let mut lines = vec![Line::styled(title.to_string(), theme.muted()), Line::styled(text::owned(label), *style)];
                    if let Some(sub) = sub {
                        lines.push(Line::styled(text::owned(sub), theme.muted()));
                    }
                    (*width, lines)
                })
                .collect();
            let start = page.rows();
            page.laid(columns(1, &cells));
            let mut left = 1;
            for ((count, ..), width) in rows.iter().zip(&widths) {
                page.part(Item::Count(*count), start..page.rows(), left..left + width);
                left += width;
            }
            return;
        }
        for (count, title, label, sub, style) in rows {
            let mut body = vec![Span::styled(text::owned(label), style)];
            if let Some(sub) = sub {
                body.push(Span::styled(format!(" · {}", text::clean(sub)), theme.muted()));
            }
            let start = page.rows();
            page.laid(hanging(vec![Span::styled(format!("{title:<10}"), theme.muted())], Line::from(body), page.width()));
            page.item(Item::Count(count), start);
        }
    }

    fn specs(&self, page: &mut PageBuilder<Item>, cx: &RenderCtx<'_>, status: &RepoStatus, chosen: Option<&Item>, wide: bool) {
        let theme = cx.theme;
        let width = page.width();
        let indent = usize::from(wide);
        if status.specs.is_empty() {
            let repo = cx.store.current_repo();
            if status.state == RepoState::NoSpecs {
                page.indented(indent, Line::styled("No specs yet. A spec is a Markdown file of stories and rules, with the model the check tests.", theme.text()));
                if let Some(command) = &status.next.command {
                    page.indented(indent, Line::styled("Or in a terminal:", theme.muted()));
                    page.indented(indent + 2, Line::styled(text::owned(&in_repo(repo, command)), theme.code()));
                }
                return;
            }
            let registry = repo.is_some_and(|repo| repo.registry);
            let words = if registry { "No literate specs. Its registry checks are under Coverage." } else { "No literate specs." };
            page.indented(indent, Line::styled(words, theme.text()));
            let links = [(registry, Item::Coverage, "Open coverage"), (status.read_only.is_none(), Item::NewSpec, "New spec")];
            for (_, item, label) in links.into_iter().filter(|(shown, ..)| *shown) {
                let selected = chosen == Some(&item);
                let start = page.rows();
                let marker = if selected { "▌" } else { " " };
                page.line(Line::from(vec![Span::styled(marker, theme.tone(Tone::Accent)), Span::raw(" "), Span::styled(label, chosen_style(cx, selected, theme.link()))]));
                page.item(item, start);
            }
            return;
        }
        if wide {
            page.indented(1, Line::styled("Specs", theme.heading()));
        }
        let titles = status.specs.iter().map(|spec| text::width(&text::clean(&spec.title))).max().unwrap_or(0).min(30);
        let files = status.specs.iter().map(|spec| text::width(&text::clean(&spec.file))).max().unwrap_or(0).min(40);
        for (index, spec) in status.specs.iter().enumerate() {
            let item = Item::Spec(spec.file.clone());
            let selected = chosen == Some(&item);
            let marked = selected || (index == 0 && chosen == Some(&Item::Primary));
            let (glyph, tone) = spec.state.mark();
            let title = crate::ui::pad(&text::truncate(&text::clean(&spec.title), titles), titles);
            let head = vec![
                Span::styled(if marked { "▌" } else { " " }, theme.tone(Tone::Accent)),
                Span::styled(format!("{glyph} "), theme.tone(tone)),
                Span::styled(title, chosen_style(cx, selected, theme.heading())),
            ];
            let label = Line::styled(text::owned(&spec.label), theme.text());
            let start = page.rows();
            if wide {
                let file = Span::styled(crate::ui::pad(&text::truncate(&text::clean(&spec.file), files), files), theme.muted());
                let mut row = head;
                row.extend([Span::raw("   "), file]);
                let used: usize = row.iter().map(|span| text::width(&span.content)).sum();
                if used + 3 + label.width() <= width {
                    row.push(Span::raw("   "));
                    page.laid(hanging(row, label, width));
                } else {
                    page.line(Line::from(row));
                    page.indented(3, label);
                }
            } else {
                // One row, cut with a mark.
                let mut row = head;
                let used: usize = row.iter().map(|span| text::width(&span.content)).sum();
                row.push(Span::styled(format!("  {}", text::truncate(&text::clean(&spec.label), width.saturating_sub(used + 2))), theme.text()));
                page.laid(vec![Line::from(row)]);
            }
            page.item(item, start);
        }
    }

    fn last_line(&self, page: &mut PageBuilder<Item>, cx: &RenderCtx<'_>, status: &RepoStatus, wide: bool) {
        let theme = cx.theme;
        let width = page.width();
        let words = Line::styled(text::owned(&last_check(cx.store, status, wide)), theme.muted());
        let hint = key_hint(theme, "d", if self.details { "hide details" } else { "details" });
        let start = page.rows();
        if wide {
            page.indented(1, words);
            page.indented(1, hint);
        } else {
            let mut rows = text::wrap_line(&words, width.saturating_sub(11).max(1));
            let last = rows.pop().unwrap_or_default();
            page.laid(rows);
            page.laid(with_right(0, last, hint, width));
        }
        page.item(Item::Details, start);
    }

    /// The ten stages of the last check, the registry's tests from a terminal run, and what a
    /// skipped stage means.
    fn check_details(&self, page: &mut PageBuilder<Item>, cx: &RenderCtx<'_>, status: &RepoStatus, wide: bool) {
        let theme = cx.theme;
        let store = cx.store;
        let width = page.width();
        let indent = usize::from(wide);
        let repo = store.current_repo();
        page.blank();
        page.laid(with_right(indent, Line::styled("Check details", theme.heading()), key_hint(theme, "c", "run check"), width));
        page.indented(indent, Line::styled(text::owned(&in_repo(repo, "agentctl spec check")), theme.code()));
        page.blank();
        let check = &status.check;
        let running = running(store, status);
        match &check.last {
            Some(last) if !running => {
                let mut line = format!("Last check {} {} · {} · {:.1} s", status::ago(&last.at, status::now_ms()), last.source.words(), last.summary, last.duration_ms as f64 / 1000.0);
                if last.frozen {
                    line.push_str(" · Frozen");
                }
                page.indented(indent, Line::styled(text::owned(&line), theme.text()));
                let notice = if check.state == CheckState::Stopped {
                    Some("A newer check stopped before it finished.")
                } else if check.stale {
                    Some("The specs changed since this check.")
                } else {
                    None
                };
                if let Some(notice) = notice {
                    page.indented(indent, Line::styled(format!("! {notice}"), theme.tone(Tone::Warn)));
                }
            }
            _ if running => page.indented(indent, Line::styled(text::owned(&last_check(store, status, true)), theme.text())),
            _ if check.state == CheckState::Stopped => page.indented(indent, Line::styled("The last check stopped before it finished.", theme.text())),
            _ => page.indented(indent, Line::styled("Not checked yet.", theme.text())),
        }
        page.blank();
        let stages = store.catalog.as_ref().map(|catalog| catalog.stages.as_slice()).unwrap_or_default();
        for stage in stages {
            let outcome = check.last.as_ref().and_then(|last| last.stages.iter().find(|line| line.stage == stage.id));
            let (mark, tone, word) = match outcome {
                Some(line) => {
                    let (mark, tone) = line.status.mark();
                    (mark, tone, line.status.word())
                }
                None => ("○", Tone::Muted, "not run"),
            };
            let head = vec![Span::raw(" ".repeat(indent)), Span::styled(format!("{mark} {word:<8}"), theme.tone(tone))];
            page.laid(hanging(head, Line::from(vec![Span::styled(text::owned(&stage.title), theme.heading()), Span::styled(format!("  {}", text::clean(&stage.tool)), theme.muted())]), width));
            if let Some(reason) = outcome.map(|line| line.reason.as_str()).filter(|reason| !reason.is_empty()) {
                page.indented(indent + 10, Line::styled(text::owned(reason), theme.text()));
            }
            page.indented(indent + 10, Line::styled(text::owned(&stage.detail), theme.muted()));
        }
        page.blank();
        match &check.tests {
            Some(tests) => {
                let before = if tests.stale { " (before the specs changed)" } else { "" };
                page.indented(indent, Line::styled(format!("Tests from the last terminal check · {}{before}", status::ago(&tests.at, status::now_ms())), theme.heading()));
                for line in &tests.lines {
                    let (mark, tone) = line.status.mark();
                    let head = vec![Span::raw(" ".repeat(indent)), Span::styled(format!("{mark} "), theme.tone(tone))];
                    page.laid(hanging(head, Line::from(vec![Span::styled(text::owned(&line.id), theme.text()), Span::styled(format!("  {}", text::clean(&line.detail)), theme.muted())]), width));
                    if let Some(command) = &line.command {
                        page.indented(indent + 2, Line::styled(text::owned(command), theme.code()));
                    }
                }
            }
            None => page.indented(indent, Line::styled("The console's check does not run the registry's tests. `agentctl spec check` in a terminal does.", theme.muted())),
        }
        page.blank();
        page.indented(indent, Line::styled("A skipped stage never counts as passed. Sign-off is refused while any stage fails.", theme.muted()));
    }

    fn open_details(&mut self, ctx: &mut Ctx<'_>) {
        self.details = true;
        self.page.reveal(Item::Details);
        ctx.replace(Route::new(ViewId::Home).with("details", "check"));
    }

    fn toggle_details(&mut self, ctx: &mut Ctx<'_>) {
        if !self.details {
            self.open_details(ctx);
            return;
        }
        self.details = false;
        self.page.scroll.scroll_to_top();
        ctx.replace(Route::new(ViewId::Home));
    }

    fn next_step(&mut self, status: &RepoStatus, ctx: &mut Ctx<'_>) {
        if running(ctx.store, status) {
            return;
        }
        match status.next.action {
            Some(NextAction::RunCheck) => ctx.run_check(),
            Some(NextAction::NewSpec) => ctx.new_spec(),
            None => {
                let route = Route::parse(&status.next.route);
                if self.details && route.view == ViewId::Home && route.param("details") == Some("check") {
                    self.page.reveal(Item::Details);
                }
                ctx.navigate(route);
            }
        }
    }

    fn activate(&mut self, item: Item, status: &RepoStatus, ctx: &mut Ctx<'_>) {
        match item {
            Item::Primary => self.next_step(status, ctx),
            Item::CheckStep => self.open_details(ctx),
            Item::Count(count) => ctx.navigate(count_route(status, count)),
            Item::Spec(file) => {
                let route = status.spec(&file).map(|spec| Route::parse(&spec.route)).unwrap_or_else(|| Route::new(ViewId::Spec).with("spec", file.clone()));
                self.page.select(Item::Spec(file));
                ctx.navigate(route);
            }
            Item::Coverage => ctx.navigate(Route::new(ViewId::Spec).with("tab", "coverage")),
            Item::NewSpec => ctx.new_spec(),
            Item::Details => self.toggle_details(ctx),
        }
    }

    fn copy(&self, status: &RepoStatus, ctx: &mut Ctx<'_>) {
        let store = ctx.store;
        let command = status.next.command.as_deref().or(self.details.then_some("agentctl spec check"));
        match command {
            Some(command) => ctx.copy(in_repo(store.current_repo(), command)),
            None => ctx.toast(Tone::Info, "This step has no terminal command."),
        }
    }

    /// What Enter does now, for the key hints.
    fn verb(&self, store: &Store, status: &RepoStatus) -> Option<&'static str> {
        match self.page.current(&choices(status, store.current_repo()))? {
            Item::Primary if running(store, status) => None,
            Item::Primary => match status.next.id {
                NextId::Running => None,
                // Without an action, as in a read-only repository, the button follows its route.
                NextId::Write => Some(if status.next.action.is_some() { "write" } else { "open" }),
                NextId::Fix => Some("fix"),
                NextId::Check => Some("check"),
                NextId::Test => Some("test"),
                NextId::Review => Some("review"),
                NextId::Notes => Some("open notes"),
                NextId::Done => Some("open"),
            },
            Item::Spec(_) => Some("open"),
            Item::Coverage => Some("open coverage"),
            Item::NewSpec => Some("new spec"),
            Item::CheckStep | Item::Count(_) | Item::Details => None,
        }
    }
}

impl View for HomeView {
    fn id(&self) -> ViewId {
        ViewId::Home
    }

    fn enter(&mut self, route: &Route, ctx: &mut Ctx<'_>) {
        if self.repo != ctx.store.repo {
            self.page.reset();
            self.repo = ctx.store.repo.clone();
        }
        self.details = route.param("details") == Some("check");
        if self.details {
            self.page.reveal(Item::Details);
        }
        ctx.load_specs(false);
        ctx.load_status(false);
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        let page = self.build(cx, area.width);
        self.page.render(frame, area, &page, cx.theme);
    }

    fn handle_key(&mut self, key: KeyEvent, ctx: &mut Ctx<'_>) -> Handled {
        let store = ctx.store;
        let plain = !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
        if plain && key.code == KeyCode::Char('d') {
            self.toggle_details(ctx);
            return Handled::Yes;
        }
        let Some(status) = store.status() else {
            return Handled::from_bool(self.page.handle_key(key, &[]));
        };
        let items = choices(status, store.current_repo());
        match key.code {
            KeyCode::Enter => {
                if let Some(item) = self.page.current(&items) {
                    self.activate(item, status, ctx);
                }
            }
            KeyCode::Char('y') if plain => self.copy(status, ctx),
            KeyCode::Esc if self.details => self.toggle_details(ctx),
            _ => return Handled::from_bool(self.page.handle_key(key, &items)),
        }
        Handled::Yes
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, ctx: &mut Ctx<'_>) -> Handled {
        if self.page.wheel(mouse) {
            return Handled::Yes;
        }
        let store = ctx.store;
        match (self.page.click(mouse), store.status()) {
            (Some(item), Some(status)) => {
                self.activate(item, status, ctx);
                Handled::Yes
            }
            _ => Handled::No,
        }
    }

    fn handle_message(&mut self, _message: Box<dyn Any + Send>, _ctx: &mut Ctx<'_>) {}

    fn refresh(&mut self, ctx: &mut Ctx<'_>) {
        ctx.load_status(true);
        ctx.load_specs(true);
    }

    fn on_event(&mut self, event: &AppEvent, _ctx: &mut Ctx<'_>) {
        if *event == AppEvent::RepoChanged {
            self.page.reset();
        }
    }

    fn hints(&self, store: &Store) -> Vec<Hint> {
        let mut hints = Vec::new();
        if let Some(verb) = store.status().and_then(|status| self.verb(store, status)) {
            hints.push(("Enter", verb));
        }
        hints.extend([("c", "check"), ("d", if self.details { "hide details" } else { "details" }), ("y", "copy"), ("/", "search"), ("w", "repo"), ("a", "activity")]);
        hints
    }

    fn keys(&self, _store: &Store) -> Vec<Hint> {
        vec![("Enter", "the next step, or open the chosen spec"), ("↑ ↓  j k", "move among the specs"), ("c", "run the check (asks first)"), ("d", "check details"), ("y", "copy the next step's command"), ("Esc", "close the details, or go back")]
    }
}
