//! The Problems tab: a card for each of the spec's problems, then one for each problem no spec
//! holds, then the changes waiting for sign-off, which are not problems. The problems come from
//! the repository status; without it, the specs payload's load issues show and the rest reads
//! as unknown.

use std::collections::HashSet;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::review::{group_findings, section_title, FindingGroup};
use crate::status::{self, CheckState, Problem, ProblemKind};
use crate::text;
use crate::theme::{Theme, Tone};
use crate::views::spec::{full_route, rule_params, Full, Pane, Screen};
use crate::views::{plural, Ctx, Handled, Hint, RenderCtx, Route, ViewId};
use crate::widgets::page::{hanging, indented, with_right, Page, PageBuilder, Selector};

/// What the arrows move among.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Item {
    /// A problem, by its stable id.
    Problem(String),
    /// A section waiting for sign-off, by spec file and key.
    Waiting(String, String),
    RunCheck,
}

#[derive(Default)]
pub struct ProblemsTab {
    page: Selector<Item>,
    /// The repository and spec the selection belongs to.
    shown: Option<(String, Option<String>)>,
}

/// What the tab holds.
struct Content {
    mine: Vec<Problem>,
    shared: Vec<Problem>,
    waiting: Vec<FindingGroup>,
    /// The changes those sections hold, as Review counts them.
    changes: usize,
}

fn content(screen: &Screen<'_>) -> Content {
    let (mine, shared) = screen.problems();
    let payload = screen.payload;
    let files: Vec<&str> = payload.specs.iter().map(|spec| spec.file.as_str()).collect();
    let loaded: HashSet<&str> = files.iter().copied().collect();
    let selected = screen.file();
    let grouped = group_findings(&payload.review.findings, &files, selected);
    let waiting: Vec<FindingGroup> = grouped.here.into_iter().chain(grouped.outside).collect();
    let changes = payload.review.findings.iter().filter(|finding| finding.spec_file.as_deref().is_none_or(|file| Some(file) == selected || !loaded.contains(file))).count();
    Content { mine, shared, waiting, changes }
}

/// The section's own id among the waiting ones.
fn waiting_item(group: &FindingGroup) -> Item {
    Item::Waiting(group.spec.clone().unwrap_or_default(), group.key.clone())
}

/// Offer Run check when there is nothing to fix and no check yet.
fn offers_check(screen: &Screen<'_>, content: &Content) -> bool {
    content.mine.is_empty() && content.shared.is_empty() && screen.status.is_some_and(|status| status.check.state != CheckState::Running && status.check.last.is_none())
}

fn items(screen: &Screen<'_>, content: &Content) -> Vec<Item> {
    let mut items = Vec::new();
    if offers_check(screen, content) {
        items.push(Item::RunCheck);
    }
    items.extend(content.mine.iter().chain(&content.shared).map(|problem| Item::Problem(problem.id.clone())));
    items.extend(content.waiting.iter().map(waiting_item));
    items
}

/// Where a problem's main action leads, and its word for Enter.
fn main_action(problem: &Problem) -> Option<(Route, &'static str)> {
    match problem.kind {
        ProblemKind::Rule | ProblemKind::Goal => {
            let (spec, rule) = (problem.spec.as_deref()?, problem.rule.as_deref()?);
            let params = rule_params(spec, rule);
            Some(match (&problem.seed, problem.kind) {
                (_, ProblemKind::Goal) => (crate::views::spec::Params { try_it: true, ..params }.route(), "try it"),
                (Some(seed), _) => (crate::views::spec::Params { replay: Some(seed.clone()), ..params }.route(), "replay"),
                _ => (params.route(), "open rule"),
            })
        }
        ProblemKind::Issue => problem.spec.as_deref().map(|spec| (full_route(Some(spec), Full::Source, None), "edit source")),
        ProblemKind::Stage | ProblemKind::Test => Some((Route::new(ViewId::Home).with("details", "check"), "check details")),
    }
}

fn card(page: &mut PageBuilder<Item>, cx: &RenderCtx<'_>, screen: &Screen<'_>, problem: &Problem, chosen: bool) {
    let theme = cx.theme;
    let width = page.width();
    let start = page.rows();
    let (glyph, tone) = problem.kind.mark();
    let style = match chosen {
        true if cx.focused => theme.focused(),
        true => theme.selected(),
        false => theme.heading(),
    };
    let head = vec![Span::styled(if chosen { "▶ " } else { "  " }, theme.tone(Tone::Accent)), Span::styled(format!("{glyph} "), theme.tone(tone))];
    let kind = Line::styled(problem.kind.word(), theme.muted());
    let title = Line::styled(text::owned(&problem.title), style);
    let used: usize = head.iter().map(|span| text::width(&span.content)).sum();
    if used + title.width() + 2 + kind.width() <= width {
        let mut spans = head;
        spans.extend(title.spans.into_iter().map(|span| Span::styled(span.content, style)));
        page.laid(with_right(0, Line::from(spans), kind, width));
    } else {
        // The title wraps beside the mark; the kind goes on a line of its own.
        page.laid(hanging(head, title, width));
        page.laid(crate::widgets::page::right_aligned(kind, width));
    }
    if !problem.detail.is_empty() {
        page.indented(4, Line::styled(text::owned(&problem.detail), theme.text()));
    }
    if problem.stale {
        page.indented(4, Line::styled("From a check before the specs changed.", theme.muted()));
    }
    if chosen {
        if !problem.fix.is_empty() {
            page.indented(4, Line::from(vec![Span::styled("How to fix: ", theme.muted()), Span::styled(text::owned(&problem.fix), theme.text())]));
        }
        if let Some(command) = &problem.command {
            page.laid(indented(4, &Line::styled(text::owned(&screen.in_repo(command)), theme.code()), width));
        }
    }
    page.item(Item::Problem(problem.id.clone()), start);
}

/// `Nothing to fix`, and what the last check found, or the way to run one.
fn nothing(page: &mut PageBuilder<Item>, cx: &RenderCtx<'_>, screen: &Screen<'_>, content: &Content, chosen: bool) {
    let theme = cx.theme;
    let words = if screen.entry.is_some() { "Nothing to fix in this spec." } else { "Nothing to fix in this repository." };
    page.indented(2, Line::styled(words, theme.text()));
    if !content.mine.is_empty() || !content.shared.is_empty() {
        return;
    }
    let Some(status) = screen.status else { return };
    let check = &status.check;
    if check.state == CheckState::Running {
        page.indented(2, Line::styled(format!("{} Checking…", cx.spinner), theme.muted()));
        return;
    }
    match &check.last {
        Some(last) => {
            let rules = screen.entry.and_then(|entry| entry.status).map(|spec| &spec.rules).filter(|rules| rules.total > 0);
            let held = rules.map(|rules| format!(": {} of {} {}", rules.hold, rules.total, if rules.total == 1 { "rule holds" } else { "rules hold" })).unwrap_or_default();
            let stale = if check.stale { " From a check before the specs changed." } else { "" };
            page.indented(2, Line::styled(format!("Checked {}{held}.{stale}", status::ago(&last.at, status::now_ms())), theme.muted()));
        }
        None => {
            page.indented(2, Line::styled("Not checked yet.", theme.muted()));
            let start = page.rows();
            let style = match chosen {
                true if cx.focused => theme.focused(),
                true => theme.selected(),
                false => theme.link(),
            };
            page.line(Line::from(vec![Span::styled(if chosen { "▶ " } else { "  " }, theme.tone(Tone::Accent)), Span::styled("Run check", style)]));
            page.item(Item::RunCheck, start);
        }
    }
}

fn kinds(theme: &Theme, group: &FindingGroup) -> Vec<Span<'static>> {
    let mut spans = Vec::new();
    for kind in &group.kinds {
        let tone = if kind == "declassify" { Tone::Error } else { Tone::Warn };
        spans.push(Span::styled(text::owned(kind), theme.pill(tone)));
        spans.push(Span::raw(" "));
    }
    spans.push(Span::raw(" "));
    spans
}

fn waiting(page: &mut PageBuilder<Item>, cx: &RenderCtx<'_>, screen: &Screen<'_>, content: &Content, selected: Option<&Item>) {
    if content.waiting.is_empty() {
        return;
    }
    let theme = cx.theme;
    let width = page.width();
    page.blank();
    page.laid(with_right(1, Line::styled("Waiting for sign-off", theme.heading()), Line::styled(plural(content.changes, "change", "changes"), theme.muted()), width));
    for group in &content.waiting {
        let item = waiting_item(group);
        let chosen = selected == Some(&item);
        let style = match chosen {
            true if cx.focused => theme.focused(),
            true => theme.selected(),
            false => theme.text(),
        };
        let loaded = group.spec.as_deref().is_none_or(|file| screen.payload.specs.iter().any(|spec| spec.file == file));
        let mut head = vec![Span::styled(if chosen { "▶ " } else { "  " }, theme.tone(Tone::Accent))];
        head.extend(kinds(theme, group));
        let used: usize = head.iter().map(|span| text::width(&span.content)).sum();
        let title = text::truncate(&text::clean(&section_title(group, loaded)), width.saturating_sub(used));
        head.push(Span::styled(title, style));
        let start = page.rows();
        page.laid(vec![Line::from(head)]);
        page.item(item, start);
    }
}

fn build(cx: &RenderCtx<'_>, screen: &Screen<'_>, content: &Content, selected: Option<&Item>, area_width: u16) -> Page<Item> {
    let mut page = PageBuilder::new(area_width);
    let empty = if screen.entry.is_some() { content.mine.is_empty() } else { content.shared.is_empty() };
    if screen.status.is_none() {
        let which = if content.mine.is_empty() && content.shared.is_empty() { "Problems" } else { "Other problems" };
        page.indented(2, Line::styled(format!("{which} are unknown until the status loads."), cx.theme.muted()));
        page.blank();
    } else if empty {
        nothing(&mut page, cx, screen, content, selected == Some(&Item::RunCheck));
        page.blank();
    }
    let chosen = |problem: &Problem| matches!(selected, Some(Item::Problem(id)) if *id == problem.id);
    for problem in &content.mine {
        card(&mut page, cx, screen, problem, chosen(problem));
        page.blank();
    }
    if !content.shared.is_empty() {
        if screen.entry.is_some() {
            page.indented(1, Line::styled("For the whole repository", cx.theme.heading()));
        }
        for problem in &content.shared {
            card(&mut page, cx, screen, problem, chosen(problem));
            page.blank();
        }
    }
    waiting(&mut page, cx, screen, content, selected);
    page.finish()
}

impl ProblemsTab {
    fn selected(&self, screen: &Screen<'_>, content: &Content) -> Option<Item> {
        self.page.current(&items(screen, content))
    }

    fn activate(&mut self, item: &Item, screen: &Screen<'_>, content: &Content, ctx: &mut Ctx<'_>) {
        match item {
            Item::RunCheck => ctx.run_check(),
            Item::Waiting(_, key) => ctx.navigate(full_route(screen.file(), Full::Review, Some(key))),
            Item::Problem(id) => match content.mine.iter().chain(&content.shared).find(|problem| problem.id == *id).and_then(main_action) {
                Some((route, _)) => ctx.navigate(route),
                None => ctx.toast(Tone::Info, "This problem has nothing to open: fix it in the file it names."),
            },
        }
    }

    fn selected_problem<'a>(&self, screen: &Screen<'_>, content: &'a Content) -> Option<&'a Problem> {
        match self.selected(screen, content)? {
            Item::Problem(id) => content.mine.iter().chain(&content.shared).find(|problem| problem.id == id),
            _ => None,
        }
    }

    /// The spec file and rule of the selected problem, when it is about one.
    fn selected_rule(&self, screen: &Screen<'_>, content: &Content) -> Option<(String, String)> {
        let problem = self.selected_problem(screen, content).filter(|problem| matches!(problem.kind, ProblemKind::Rule | ProblemKind::Goal))?;
        Some((problem.spec.clone()?, problem.rule.clone()?))
    }

    /// Whether `e` edits a rule from here.
    pub fn offers_edit(&self, screen: &Screen<'_>) -> bool {
        self.selected_rule(screen, &content(screen)).is_some()
    }

    fn copy(&self, screen: &Screen<'_>, content: &Content, ctx: &mut Ctx<'_>) {
        let command = match self.selected(screen, content) {
            Some(Item::Waiting(..)) => Some("agentctl review".to_string()),
            Some(Item::RunCheck) | None => Some("agentctl spec check".to_string()),
            Some(Item::Problem(_)) => self.selected_problem(screen, content).and_then(|problem| problem.command.clone()),
        };
        match command {
            Some(command) => ctx.copy(screen.in_repo(&command)),
            None => ctx.toast(Tone::Info, "This problem has no terminal command."),
        }
    }
}

impl Pane for ProblemsTab {
    fn enter(&mut self, screen: &Screen<'_>, _arriving: bool, _ctx: &mut Ctx<'_>) {
        let shown = (screen.repo.to_string(), screen.file().map(str::to_string));
        if self.shown.as_ref() != Some(&shown) {
            self.page.reset();
            self.shown = Some(shown);
        }
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, screen: &Screen<'_>) {
        let content = content(screen);
        let selected = self.selected(screen, &content);
        let page = build(cx, screen, &content, selected.as_ref(), area.width);
        self.page.render(frame, area, &page, cx.theme);
    }

    fn handle_key(&mut self, key: KeyEvent, screen: &Screen<'_>, ctx: &mut Ctx<'_>) -> Handled {
        let content = content(screen);
        let list = items(screen, &content);
        let plain = !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
        let rule = || self.selected_rule(screen, &content);
        match key.code {
            KeyCode::Enter => match self.page.current(&list) {
                Some(item) => self.activate(&item, screen, &content, ctx),
                None => return Handled::No,
            },
            KeyCode::Char('y') if plain => self.copy(screen, &content, ctx),
            KeyCode::Char('o') if plain => match rule() {
                Some((spec, rule)) => ctx.navigate(rule_params(&spec, &rule).route()),
                None => return Handled::No,
            },
            KeyCode::Char('e') if plain => match rule() {
                Some((spec, rule)) => ctx.navigate(rule_params(&spec, &rule).route().with("do", "edit")),
                None => return Handled::No,
            },
            KeyCode::Char('t') if plain => match rule() {
                Some((spec, rule)) => ctx.navigate(crate::views::spec::Params { try_it: true, ..rule_params(&spec, &rule) }.route()),
                None => return Handled::No,
            },
            _ => return Handled::from_bool(self.page.handle_key(key, &list)),
        }
        Handled::Yes
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, screen: &Screen<'_>, ctx: &mut Ctx<'_>) -> Handled {
        if self.page.wheel(mouse) {
            return Handled::Yes;
        }
        match self.page.click(mouse) {
            Some(item) => {
                let content = content(screen);
                self.page.select(item.clone());
                self.activate(&item, screen, &content, ctx);
                Handled::Yes
            }
            None => Handled::No,
        }
    }

    fn hints(&self, screen: &Screen<'_>) -> Vec<Hint> {
        let content = content(screen);
        let verb = match self.selected(screen, &content) {
            Some(Item::RunCheck) => Some("run check"),
            Some(Item::Waiting(..)) => Some("review"),
            Some(Item::Problem(_)) => self.selected_problem(screen, &content).and_then(main_action).map(|(_, verb)| verb),
            None => None,
        };
        verb.map(|verb| vec![("Enter", verb)]).unwrap_or_default()
    }
}
