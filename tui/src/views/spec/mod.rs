//! Spec: one literate spec with its problems, rules and coverage, and its source and review as
//! views of their own. In a repository without literate specs it shows the repository: its
//! problems, its registry and its prototype notes.
//!
//! The route carries `spec=FILE` (else the first spec), `tab=problems|rules|coverage` (else
//! the problems when the spec has any, else the rules; the choice is written into the
//! address), `rule=KEY`, `try=1`, `replay=SEED`, `proto=NAME` and `view=source|split|review`.
//!
//! This module draws the header and the tabs and hands the rest to a [`Pane`]: a tab
//! ([`problems`], [`rules`] with its Try it [`sim`]ulator and [`rule_edit`]ors, [`coverage`]
//! with the prototype [`notes`])
//! or a view of its own ([`source`], [`split`], [`review`]). Side by side holds the Rules tab,
//! so both show the same open editors. A pane's background results come back through
//! [`Pane::handle_message`], which returns a message it does not own so the next pane can look
//! at it.

pub mod coverage;
pub mod graph;
pub mod notes;
pub mod problems;
pub mod review;
pub mod rule_edit;
pub mod rules;
pub mod sim;
pub mod source;
pub mod split;

use std::any::Any;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use ratatui::Frame;

use crate::api::{LiterateSpec, Repo, SpecsPayload};
use crate::handoff::in_repo;
use crate::status::{Problem, ProblemKind, RepoStatus, RuleStatus, SpecStatus};
use crate::store::{Remote, Store};
use crate::text;
use crate::theme::Tone;
use crate::views::{plural, status_error, Action, AppEvent, Command, Ctx, Handled, Hint, RenderCtx, Route, View, ViewId};
use crate::widgets::page::{with_right, PageBuilder};
use crate::widgets::{self, ScrollView};

/// From this width (as the page wraps) the header names the spec's file.
const WIDE: usize = 69;

/// The three tabs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tab {
    Problems,
    Rules,
    Coverage,
}

impl Tab {
    pub const ALL: [Tab; 3] = [Tab::Problems, Tab::Rules, Tab::Coverage];

    pub fn id(self) -> &'static str {
        match self {
            Tab::Problems => "problems",
            Tab::Rules => "rules",
            Tab::Coverage => "coverage",
        }
    }

    pub fn from_id(id: &str) -> Option<Tab> {
        Tab::ALL.into_iter().find(|tab| tab.id() == id)
    }
}

/// The views that take the whole screen: Edit source (as text or side by side) and Review.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Full {
    Source,
    Split,
    Review,
}

impl Full {
    pub fn id(self) -> &'static str {
        match self {
            Full::Source => "source",
            Full::Split => "split",
            Full::Review => "review",
        }
    }

    pub fn from_id(id: &str) -> Option<Full> {
        [Full::Source, Full::Split, Full::Review].into_iter().find(|view| view.id() == id)
    }
}

/// The parameters of a Spec address.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Params {
    pub spec: Option<String>,
    pub view: Option<Full>,
    pub tab: Option<Tab>,
    pub proto: Option<String>,
    pub rule: Option<String>,
    pub replay: Option<String>,
    pub try_it: bool,
}

impl Params {
    pub fn from_route(route: &Route) -> Params {
        let text = |name: &str| route.param(name).map(str::to_string);
        Params {
            spec: text("spec"),
            view: route.param("view").and_then(Full::from_id),
            tab: route.param("tab").and_then(Tab::from_id),
            proto: text("proto"),
            rule: text("rule"),
            replay: text("replay"),
            try_it: route.param("try") == Some("1"),
        }
    }

    /// The address with these parameters, in the web console's order.
    pub fn route(&self) -> Route {
        let mut route = Route::new(ViewId::Spec);
        let pairs = [
            ("spec", self.spec.as_deref()),
            ("view", self.view.map(Full::id)),
            ("tab", self.tab.map(Tab::id)),
            ("proto", self.proto.as_deref()),
            ("rule", self.rule.as_deref()),
            ("replay", self.replay.as_deref()),
            ("try", self.try_it.then_some("1")),
        ];
        for (key, value) in pairs {
            if let Some(value) = value {
                route = route.with(key, value);
            }
        }
        route
    }
}

/// A tab of the spec `file`.
pub fn tab_route(file: Option<&str>, tab: Tab) -> Route {
    Params { spec: file.map(str::to_string), tab: Some(tab), ..Params::default() }.route()
}

/// The rule `key` of `file` on the Rules tab.
pub fn rule_params(file: &str, key: &str) -> Params {
    Params { spec: Some(file.to_string()), tab: Some(Tab::Rules), rule: Some(key.to_string()), ..Params::default() }
}

/// The comment that cites a rule in a test, one line safe to paste. A tab in the heading
/// stays, as a citation is matched against the heading as written.
pub(crate) fn citation(file: &str, heading: &str) -> String {
    text::one_line(&format!("// {file}, \"{heading}\""))
}

/// A view of its own on `file`, at the section `rule`.
pub fn full_route(file: Option<&str>, view: Full, rule: Option<&str>) -> Route {
    Params { spec: file.map(str::to_string), view: Some(view), rule: rule.map(str::to_string), ..Params::default() }.route()
}

/// One spec the screen can show: what the specs payload and the status say about it.
#[derive(Clone, Copy, Debug)]
pub struct Entry<'a> {
    pub file: &'a str,
    pub title: &'a str,
    pub spec: Option<&'a LiterateSpec>,
    pub status: Option<&'a SpecStatus>,
}

fn title_or<'a>(title: &'a str, module: &'a str) -> &'a str {
    if title.is_empty() {
        module
    } else {
        title
    }
}

/// The specs the screen can show: those the status lists, then any only the payload has.
pub fn entries<'a>(payload: &'a SpecsPayload, status: Option<&'a RepoStatus>) -> Vec<Entry<'a>> {
    let loaded = |file: &str| payload.specs.iter().find(|spec| spec.file == file);
    let mut list: Vec<Entry<'a>> = status
        .map(|status| status.specs.iter().map(|spec| Entry { file: &spec.file, title: title_or(&spec.title, &spec.module), spec: loaded(&spec.file), status: Some(spec) }).collect())
        .unwrap_or_default();
    let known: Vec<&str> = list.iter().map(|entry| entry.file).collect();
    list.extend(payload.specs.iter().filter(|spec| !known.contains(&spec.file.as_str())).map(|spec| Entry { file: &spec.file, title: title_or(&spec.title, &spec.module_name), spec: Some(spec), status: None }));
    list
}

/// What a pane draws from.
pub struct Screen<'a> {
    pub repo: &'a str,
    pub checkout: Option<&'a Repo>,
    pub payload: &'a SpecsPayload,
    /// None when the status did not load.
    pub status: Option<&'a RepoStatus>,
    /// The spec on screen: none in a repository without literate specs.
    pub entry: Option<Entry<'a>>,
    pub params: &'a Params,
    /// Show Quint: every rule's description open, with its Quint blocks.
    pub quint: bool,
}

impl<'a> Screen<'a> {
    pub fn spec(&self) -> Option<&'a LiterateSpec> {
        self.entry.and_then(|entry| entry.spec)
    }

    pub fn file(&self) -> Option<&'a str> {
        self.entry.map(|entry| entry.file)
    }

    pub fn rule_status(&self, key: &str) -> Option<&'a RuleStatus> {
        self.entry.and_then(|entry| entry.status).and_then(|status| status.rule(key))
    }

    /// Why the repository takes no new spec or sign-off.
    pub fn read_only(&self) -> Option<&'a str> {
        self.status.and_then(|status| status.read_only.as_deref())
    }

    /// The spec's citation scan left test files unread: no rule is said to have no test.
    pub fn citations_cut(&self) -> bool {
        self.entry.and_then(|entry| entry.status).is_some_and(|status| status.stories.citations_cut())
    }

    /// A command to run inside the repository.
    pub fn in_repo(&self, command: &str) -> String {
        in_repo(self.checkout, command)
    }

    /// This spec's problems, then those no spec holds. Without a status, the specs payload's
    /// load issues stand in for them.
    pub fn problems(&self) -> (Vec<Problem>, Vec<Problem>) {
        let file = self.file();
        if let Some(status) = self.status {
            let mine = file.map(|file| status.spec_problems(file).cloned().collect()).unwrap_or_default();
            return (mine, status.repository_problems().into_iter().cloned().collect());
        }
        let issues = self.payload.issues.iter().enumerate().map(|(index, issue)| {
            let held = self.payload.specs.iter().any(|spec| spec.file == issue.file);
            let place = if held { issue.path.clone() } else { format!("{} {}", issue.file, issue.path).trim().to_string() };
            let line = issue.line.map(|line| format!("Line {line}.")).unwrap_or_default();
            let detail = [place, line].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" · ");
            Problem {
                id: format!("issue:{}:{index}", issue.file),
                kind: ProblemKind::Issue,
                spec: held.then(|| issue.file.clone()),
                rule: None,
                title: issue.message.clone(),
                detail,
                fix: String::new(),
                seed: None,
                command: None,
                route: String::new(),
                stale: false,
            }
        });
        let (held, shared): (Vec<Problem>, Vec<Problem>) = issues.partition(|problem| problem.spec.is_some());
        (held.into_iter().filter(|problem| problem.spec.as_deref() == file).collect(), shared)
    }

    /// What Review has waiting: this spec's changes, or the repository's when it has none.
    pub fn waiting(&self) -> u64 {
        match self.status {
            Some(status) => self.entry.and_then(|entry| entry.status).map(|spec| spec.waiting).filter(|waiting| *waiting > 0).unwrap_or(status.counts.signoff.waiting),
            None => {
                let findings = &self.payload.review.findings;
                let mine = findings.iter().filter(|finding| finding.spec_file.as_deref().is_some() && finding.spec_file.as_deref() == self.file()).count();
                (if mine > 0 { mine } else { findings.len() }) as u64
            }
        }
    }

    /// The tab an address without one opens.
    pub fn chosen_tab(&self) -> Tab {
        let params = self.params;
        if let Some(tab) = params.tab {
            return tab;
        }
        if params.rule.is_some() || params.try_it || params.replay.is_some() {
            return Tab::Rules;
        }
        if params.proto.is_some() {
            return Tab::Coverage;
        }
        let (mine, shared) = self.problems();
        let count = if self.entry.is_some() { mine.len() } else { shared.len() };
        if count > 0 {
            Tab::Problems
        } else {
            Tab::Rules
        }
    }

    /// The part of the screen on show.
    pub fn part(&self) -> Part {
        match self.params.view {
            Some(Full::Review) => Part::Review,
            Some(Full::Source) if self.entry.is_some() => Part::Source,
            Some(Full::Split) if self.entry.is_some() => Part::Split,
            _ => Part::Tab(self.chosen_tab()),
        }
    }
}

/// What the screen shows below its header.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Part {
    Tab(Tab),
    Source,
    Split,
    Review,
}

/// Where Quint shows when the Spec address on screen draws no rules: its Rules tab.
pub fn quint_route(store: &Store, route: &Route) -> Option<Route> {
    if route.view != ViewId::Spec {
        return None;
    }
    let params = Params::from_route(route);
    let loaded = screen(store, &params)?;
    (!matches!(loaded.part(), Part::Tab(Tab::Rules) | Part::Split)).then(|| tab_route(loaded.file(), Tab::Rules))
}

/// What the screen draws with, once the specs and the status are in (or the status failed).
pub fn screen<'a>(store: &'a Store, params: &'a Params) -> Option<Screen<'a>> {
    let payload = store.current_specs().ready()?;
    let status = match store.current_status() {
        Remote::Ready(status) => Some(status),
        Remote::Failed(_) => None,
        Remote::Loading | Remote::NotAsked => return None,
    };
    let list = entries(payload, status);
    let named = list.iter().find(|entry| Some(entry.file) == params.spec.as_deref()).or_else(|| list.first()).copied();
    // Without spec=, Review covers the repository: it opens at the first spec with changes.
    let entry = if params.view == Some(Full::Review) && params.spec.is_none() {
        list.iter().find(|entry| payload.review.findings.iter().any(|finding| finding.spec_file.as_deref() == Some(entry.file))).copied()
    } else {
        named
    };
    Some(Screen { repo: store.repo.as_str(), checkout: store.current_repo(), payload, status, entry, params, quint: store.quint })
}

/// One part of the screen. Like [`View`], with the screen passed in.
pub trait Pane {
    /// It opened (`arriving`), or newer specs came: take in the address and load what it needs.
    fn enter(&mut self, screen: &Screen<'_>, arriving: bool, ctx: &mut Ctx<'_>) {
        let _ = (screen, arriving, ctx);
    }

    /// A newer status of the repository, while the pane is open.
    fn status(&mut self, screen: &Screen<'_>, ctx: &mut Ctx<'_>) {
        let _ = (screen, ctx);
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, screen: &Screen<'_>);

    fn handle_key(&mut self, key: KeyEvent, screen: &Screen<'_>, ctx: &mut Ctx<'_>) -> Handled;

    fn handle_mouse(&mut self, mouse: MouseEvent, screen: &Screen<'_>, ctx: &mut Ctx<'_>) -> Handled {
        let _ = (mouse, screen, ctx);
        Handled::No
    }

    fn handle_paste(&mut self, text: &str, ctx: &mut Ctx<'_>) -> Handled {
        let _ = (text, ctx);
        Handled::No
    }

    /// The address changed: give up the keys (an open editor closes), keeping unsaved text.
    fn leave(&mut self) {}

    /// A background result: handle it and return None, or return it when it is not this
    /// pane's.
    fn handle_message(&mut self, message: Box<dyn Any + Send>, ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        let _ = ctx;
        Some(message)
    }

    /// Load again (`r`); the specs and the status reload too.
    fn refresh(&mut self, screen: &Screen<'_>, ctx: &mut Ctx<'_>) {
        self.enter(screen, false, ctx);
    }

    /// The pane's own footer hints, before the screen's.
    fn hints(&self, screen: &Screen<'_>) -> Vec<Hint> {
        let _ = screen;
        Vec::new()
    }

    fn editing(&self) -> bool {
        false
    }

    fn unsaved(&self) -> Option<String> {
        None
    }
}

/// Something in the header to click.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Hit {
    Tab(Tab),
    Source,
    Split,
    Review,
    Back,
}

/// The header's rows, and where each hit sits in them: a row and a span of columns.
#[derive(Default)]
struct Head {
    lines: Vec<Line<'static>>,
    hits: Vec<(usize, usize, usize, Hit)>,
}

impl Head {
    fn push(&mut self, lines: Vec<Line<'static>>) {
        self.lines.extend(lines);
    }

    /// `left` with `right` against the edge, each piece of `right` clickable.
    fn row(&mut self, left: Line<'static>, right: Vec<(Vec<Span<'static>>, Option<Hit>)>, width: usize) {
        let start = self.lines.len();
        let parts: Vec<(usize, Option<Hit>)> = right.iter().map(|(spans, hit)| (spans.iter().map(|span| text::width(&span.content)).sum(), *hit)).collect();
        let right = Line::from(right.into_iter().flat_map(|(spans, _)| spans).collect::<Vec<_>>());
        let total = right.width();
        let rows = with_right(0, left, right, width);
        let row = start + rows.len() - 1;
        let mut column = width.saturating_sub(total);
        for (size, hit) in parts {
            if let Some(hit) = hit {
                self.hits.push((row, column, column + size, hit));
            }
            column += size;
        }
        self.lines.extend(rows);
    }
}

/// What the header shows of the editors: unsaved text, and that the source editor has the keys.
#[derive(Clone, Copy, Debug, Default)]
struct Marks {
    rules: usize,
    source: bool,
    typing: bool,
    notes: bool,
}

/// The Spec screen's title, state and tabs, or the back link of a view of its own.
fn header(cx: &RenderCtx<'_>, screen: &Screen<'_>, marks: Marks, width: usize) -> Head {
    let theme = cx.theme;
    let mut head = Head::default();
    if let Remote::Failed(error) = cx.store.current_status() {
        let mut page: PageBuilder<()> = PageBuilder::new(width as u16 + 1);
        status_error(&mut page, theme, error);
        head.push(page.finish().lines);
    }
    let name = screen.entry.map(|entry| entry.title.to_string()).unwrap_or_else(|| screen.checkout.map(|repo| repo.name.clone()).unwrap_or_else(|| screen.repo.to_string()));
    let title = Line::styled(text::owned(&name), theme.heading());
    let part = screen.part();
    if let Part::Source | Part::Split | Part::Review = part {
        let back = format!("← {}", text::clean(&name));
        head.hits.push((head.lines.len(), 0, text::width(&back), Hit::Back));
        head.push(vec![Line::styled(back, theme.link())]);
    }
    match part {
        Part::Tab(selected) => {
            if width >= WIDE {
                let meta = screen.entry.map(|entry| {
                    let mut meta = vec![entry.file.to_string()];
                    if let Some(spec) = entry.spec {
                        meta.push(plural(spec.lines as usize, "line", "lines"));
                        if let Some(owner) = &spec.owner {
                            meta.push(format!("owner {owner}"));
                        }
                    }
                    meta.join(" · ")
                });
                let meta = Line::styled(text::owned(meta.as_deref().unwrap_or_default()), theme.muted());
                head.push(with_right(0, title, meta, width));
            } else {
                head.push(text::wrap_line(&title, width));
            }
            match screen.entry {
                Some(entry) => {
                    if let Some(status) = entry.status {
                        let (glyph, tone) = status.state.mark();
                        head.push(text::wrap_line(&Line::styled(format!("{glyph} {}", text::clean(&status.label)), theme.tone(tone)), width));
                    }
                }
                None => head.push(vec![Line::styled("No literate specs yet", theme.muted())]),
            }
            head.push(vec![Line::default()]);
            tab_row(cx, screen, marks, selected, &mut head, width);
        }
        Part::Source | Part::Split => {
            let chosen = if cx.focused { theme.focused() } else { theme.selected() };
            let button = |label: &str, selected: bool| Span::styled(format!(" {label} "), if selected { chosen } else { theme.text() });
            let source = button("Source", part == Part::Source);
            let split = button("Side by side", part == Part::Split);
            let (start, middle) = (1, 1 + source.width() + 1);
            head.hits.push((head.lines.len(), start, start + source.width(), Hit::Source));
            head.hits.push((head.lines.len(), middle, middle + split.width(), Hit::Split));
            let other = if part == Part::Source { "side by side" } else { "source" };
            let switch = Line::from(vec![Span::raw(" "), source, Span::raw(" "), split]);
            if marks.typing {
                // Tab types spaces while the editor has the keys.
                head.push(vec![switch]);
            } else {
                let hint = Line::from(vec![Span::styled("Tab", theme.key()), Span::styled(format!(" {other}"), theme.muted())]);
                head.push(with_right(0, switch, hint, width));
            }
        }
        Part::Review => {
            let changes = screen.payload.review.findings.len();
            let words = if changes == 0 { "Review".to_string() } else { format!("Review {}", plural(changes, "change", "changes")) };
            head.push(text::wrap_line(&Line::styled(words, theme.heading()), width));
        }
    }
    head.push(vec![Line::styled("─".repeat(width), theme.border())]);
    head
}

/// `Problems 2   Rules   Coverage`, and the keys to the source and the review.
fn tab_row(cx: &RenderCtx<'_>, screen: &Screen<'_>, marks: Marks, selected: Tab, head: &mut Head, width: usize) {
    let theme = cx.theme;
    let (mine, shared) = screen.problems();
    let count = mine.len() + shared.len();
    let mut spans = vec![Span::raw(" ")];
    let mut column = 1;
    let row = head.lines.len();
    for tab in Tab::ALL {
        let label = match tab {
            Tab::Problems if count > 0 => format!(" Problems {count} "),
            Tab::Problems => " Problems ".into(),
            Tab::Rules if marks.rules > 0 => format!(" Rules · {} unsaved ", marks.rules),
            Tab::Rules => " Rules ".into(),
            Tab::Coverage if marks.notes => " Coverage · unsaved ".into(),
            Tab::Coverage => " Coverage ".into(),
        };
        let style: Style = match tab == selected {
            true if cx.focused => theme.focused(),
            true => theme.selected(),
            false => theme.text(),
        };
        let size = text::width(&label);
        head.hits.push((row, column, column + size, Hit::Tab(tab)));
        spans.push(Span::styled(label, style));
        spans.push(Span::raw(" "));
        column += size + 1;
    }
    let mut right = Vec::new();
    if screen.entry.is_some() {
        let label = if marks.source { " source · unsaved" } else { " source" };
        right.push((vec![Span::styled("s", theme.key()), Span::styled(label, theme.muted())], Some(Hit::Source)));
    }
    let waiting = screen.waiting();
    if waiting > 0 {
        if !right.is_empty() {
            right.push((vec![Span::styled(" · ", theme.muted())], None));
        }
        right.push((vec![Span::styled("v", theme.key()), Span::styled(format!(" review {waiting}"), theme.muted())], Some(Hit::Review)));
    }
    if right.is_empty() {
        head.push(vec![Line::from(spans)]);
    } else {
        head.row(Line::from(spans), right, width);
    }
}

#[derive(Default)]
pub struct SpecView {
    params: Params,
    /// The repository the address was opened in.
    repo: String,
    /// The pane has taken in this address.
    arrived: bool,
    /// What a link or the palette asked for, done once the screen has its data.
    asked: Option<Action>,
    problems: problems::ProblemsTab,
    coverage: coverage::CoverageTab,
    source: source::SourcePane,
    /// Side by side, which holds the Rules tab.
    split: split::SplitPane,
    review: review::ReviewPane,
    /// For the messages before the data loads.
    scroll: ScrollView,
    /// The header's places to click, from the last draw.
    hits: Vec<(Rect, Hit)>,
}

impl SpecView {
    fn pane_mut(&mut self, part: Part) -> &mut dyn Pane {
        match part {
            Part::Tab(Tab::Problems) => &mut self.problems,
            Part::Tab(Tab::Rules) => &mut self.split.rules,
            Part::Tab(Tab::Coverage) => &mut self.coverage,
            Part::Source => &mut self.source,
            Part::Split => &mut self.split,
            Part::Review => &mut self.review,
        }
    }

    fn pane(&self, part: Part) -> &dyn Pane {
        match part {
            Part::Tab(Tab::Problems) => &self.problems,
            Part::Tab(Tab::Rules) => &self.split.rules,
            Part::Tab(Tab::Coverage) => &self.coverage,
            Part::Source => &self.source,
            Part::Split => &self.split,
            Part::Review => &self.review,
        }
    }

    /// Each pane once; side by side speaks for the Rules tab it holds.
    fn panes(&self) -> [&dyn Pane; 5] {
        [&self.problems, &self.coverage, &self.source, &self.split, &self.review]
    }

    fn panes_mut(&mut self) -> [&mut dyn Pane; 5] {
        [&mut self.problems, &mut self.coverage, &mut self.source, &mut self.split, &mut self.review]
    }

    /// Open the pane on the loaded data, writing a tab it chose into the address.
    fn open(&mut self, ctx: &mut Ctx<'_>) {
        let store = ctx.store;
        if store.repo != self.repo {
            return;
        }
        let params = self.params.clone();
        let Some(loaded) = screen(store, &params) else { return };
        if let (None, Part::Tab(tab)) = (params.view, loaded.part()) {
            if params.tab.is_none() {
                self.params.tab = Some(tab);
                ctx.replace(self.params.route());
            }
        }
        let params = self.params.clone();
        let Some(loaded) = screen(store, &params) else { return };
        let arriving = !std::mem::replace(&mut self.arrived, true);
        self.pane_mut(loaded.part()).enter(&loaded, arriving, ctx);
        self.carry_out(ctx);
    }

    /// Do what was asked, once the screen has its data. Signing off asks first, with Cancel
    /// focused, so a link alone writes nothing.
    fn carry_out(&mut self, ctx: &mut Ctx<'_>) {
        if !self.arrived || self.repo != ctx.store.repo {
            return;
        }
        let params = self.params.clone();
        let Some(loaded) = screen(ctx.store, &params) else { return };
        match self.asked.take() {
            Some(Action::Signoff) if loaded.part() != Part::Review => ctx.navigate(full_route(loaded.file(), Full::Review, None).with("do", "signoff")),
            // With nothing to sign off, the review only opens.
            Some(Action::Signoff) if review::can_sign_off(&loaded) => self.review.sign_off(&loaded, ctx),
            Some(Action::Edit) => match (loaded.part(), &params.rule) {
                (Part::Source, _) => self.source.edit(&loaded),
                (Part::Tab(Tab::Rules) | Part::Split, Some(rule)) => self.split.rules.edit(&loaded, rule, ctx),
                _ => {}
            },
            _ => {}
        }
    }

    /// A save changed a rule's heading, so its key: select it under the new one, and keep an
    /// address that named it pointing at it, without a replay of the old one.
    fn follow_rename(&mut self, ctx: &mut Ctx<'_>) {
        let Some((place, rule)) = self.split.rules.edits.take_renamed() else { return };
        if self.repo != place.0 || self.params.spec.as_deref().is_some_and(|spec| spec != place.1) {
            return;
        }
        self.split.rules.renamed(rule.clone());
        if self.params.rule.as_deref() == Some(place.2.as_str()) {
            self.params.rule = Some(rule);
            self.params.replay = None;
            ctx.replace(self.params.route());
        }
    }

    /// Run `f` on the pane on show.
    fn with_pane<R>(&mut self, ctx: &mut Ctx<'_>, f: impl FnOnce(&mut dyn Pane, &Screen<'_>, &mut Ctx<'_>) -> R) -> Option<R> {
        let store = ctx.store;
        let params = self.params.clone();
        let loaded = screen(store, &params)?;
        Some(f(self.pane_mut(loaded.part()), &loaded, ctx))
    }

    fn activate(&mut self, hit: Hit, ctx: &mut Ctx<'_>) {
        let params = self.params.clone();
        let Some(loaded) = screen(ctx.store, &params) else { return };
        let file = loaded.file();
        let route = match hit {
            Hit::Tab(tab) => tab_route(file, tab),
            Hit::Source => full_route(file, Full::Source, None),
            Hit::Split => full_route(file, Full::Split, None),
            Hit::Review => full_route(file, Full::Review, None),
            Hit::Back => Params { spec: file.map(str::to_string), ..Params::default() }.route(),
        };
        ctx.navigate(route);
    }

    /// The screen's own keys, when the pane does not use them.
    fn screen_key(&mut self, key: KeyEvent, ctx: &mut Ctx<'_>) -> Handled {
        if key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) {
            return Handled::No;
        }
        let params = self.params.clone();
        let Some(loaded) = screen(ctx.store, &params) else { return Handled::No };
        let part = loaded.part();
        let file = loaded.file();
        match key.code {
            KeyCode::Char('[') | KeyCode::Char(']') => {
                let Part::Tab(tab) = part else { return Handled::No };
                let at = Tab::ALL.iter().position(|item| *item == tab).unwrap_or(0);
                let next = if key.code == KeyCode::Char(']') { (at + 1) % 3 } else { (at + 2) % 3 };
                ctx.navigate(tab_route(file, Tab::ALL[next]));
            }
            KeyCode::Char('.') | KeyCode::Char(',') => {
                let list = entries(loaded.payload, loaded.status);
                if list.len() < 2 {
                    return Handled::Yes;
                }
                let at = list.iter().position(|entry| Some(entry.file) == file).unwrap_or(0);
                let next = if key.code == KeyCode::Char('.') { (at + 1) % list.len() } else { (at + list.len() - 1) % list.len() };
                let mut to = Params { spec: Some(list[next].file.to_string()), view: params.view, ..Params::default() };
                if let Part::Tab(tab) = part {
                    to.tab = Some(tab);
                }
                ctx.navigate(to.route());
            }
            KeyCode::Char('s') if file.is_some() && part != Part::Source => ctx.navigate(full_route(file, Full::Source, None)),
            KeyCode::Char('v') if part != Part::Review => ctx.navigate(full_route(file, Full::Review, None)),
            KeyCode::Char('S') if part != Part::Review => {
                if let Some(reason) = loaded.read_only() {
                    ctx.toast(Tone::Warn, reason);
                } else if review::can_sign_off(&loaded) {
                    ctx.navigate(full_route(file, Full::Review, None).with("do", "signoff"));
                } else {
                    ctx.toast(Tone::Info, "Nothing waits for sign-off.");
                }
            }
            KeyCode::Tab if part == Part::Source => ctx.navigate(full_route(file, Full::Split, params.rule.as_deref())),
            KeyCode::Tab if part == Part::Split => ctx.navigate(full_route(file, Full::Source, None)),
            KeyCode::Char('t') if loaded.spec().is_some() => ctx.navigate(Params { try_it: !params.try_it || part != Part::Tab(Tab::Rules), ..tab_params(file, Tab::Rules) }.route()),
            KeyCode::Char('Q') => ctx.command(Command::Quint),
            _ => return Handled::No,
        }
        Handled::Yes
    }
}

fn tab_params(file: Option<&str>, tab: Tab) -> Params {
    Params { spec: file.map(str::to_string), tab: Some(tab), ..Params::default() }
}

impl View for SpecView {
    fn id(&self) -> ViewId {
        ViewId::Spec
    }

    fn enter(&mut self, route: &Route, ctx: &mut Ctx<'_>) {
        self.params = Params::from_route(route);
        self.repo = ctx.store.repo.clone();
        self.arrived = false;
        self.asked = None;
        for pane in self.panes_mut() {
            pane.leave();
        }
        ctx.load_specs(false);
        ctx.load_status(false);
        self.open(ctx);
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        let theme = cx.theme;
        let params = self.params.clone();
        self.hits.clear();
        let Some(loaded) = screen(cx.store, &params) else {
            let lines = match cx.store.current_specs() {
                Remote::Failed(error) => {
                    let mut lines = widgets::error_lines(theme, "The specs of this repository did not load.");
                    lines.push(Line::styled(format!("  {}", text::clean(&error.message)), theme.text()));
                    lines.push(Line::styled("  r tries again.", theme.muted()));
                    lines
                }
                _ => vec![Line::styled("Loading…", theme.muted())],
            };
            self.scroll.render(frame, area, &lines, theme);
            return;
        };
        let width = PageBuilder::<()>::new(area.width).width();
        let mut marks = loaded.file().map_or_else(Marks::default, |file| Marks { rules: self.split.rules.edits.count(loaded.repo, file), source: self.source.has_draft(loaded.repo, file), typing: self.source.editing(), notes: false });
        marks.notes = self.coverage.notes.dirty(loaded.repo);
        let head = header(cx, &loaded, marks, width);
        let rows = (head.lines.len() as u16).min(area.height);
        let [top, body] = Layout::vertical([Constraint::Length(rows), Constraint::Min(0)]).areas(area);
        frame.render_widget(Paragraph::new(head.lines), top);
        self.hits = head
            .hits
            .into_iter()
            .filter(|(row, ..)| (*row as u16) < top.height)
            .map(|(row, from, to, hit)| (Rect { x: top.x + from as u16, y: top.y + row as u16, width: (to - from) as u16, height: 1 }, hit))
            .collect();
        self.pane_mut(loaded.part()).render(frame, body, cx, &loaded);
    }

    fn handle_key(&mut self, key: KeyEvent, ctx: &mut Ctx<'_>) -> Handled {
        let Some(used) = self.with_pane(ctx, |pane, loaded, ctx| {
            let used = pane.handle_key(key, loaded, ctx);
            (used, pane.editing())
        }) else {
            return Handled::from_bool(self.scroll.handle_key(key));
        };
        match used {
            (Handled::Yes, _) | (_, true) => used.0,
            _ => self.screen_key(key, ctx),
        }
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, ctx: &mut Ctx<'_>) -> Handled {
        if mouse.kind == MouseEventKind::Down(MouseButton::Left) {
            let at = ratatui::layout::Position { x: mouse.column, y: mouse.row };
            if let Some(hit) = self.hits.iter().find(|(rect, _)| rect.contains(at)).map(|(_, hit)| *hit) {
                if !self.panes().iter().any(|pane| pane.editing()) {
                    self.activate(hit, ctx);
                }
                return Handled::Yes;
            }
        }
        match self.with_pane(ctx, |pane, loaded, ctx| pane.handle_mouse(mouse, loaded, ctx)) {
            Some(used) => used,
            None => Handled::from_bool(self.scroll.handle_mouse(mouse)),
        }
    }

    fn handle_paste(&mut self, text: &str, ctx: &mut Ctx<'_>) -> Handled {
        self.with_pane(ctx, |pane, _, ctx| pane.handle_paste(text, ctx)).unwrap_or(Handled::No)
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, ctx: &mut Ctx<'_>) {
        let mut message = Some(message);
        for pane in self.panes_mut() {
            let Some(pending) = message.take() else { break };
            message = pane.handle_message(pending, ctx);
        }
        self.follow_rename(ctx);
    }

    fn act(&mut self, action: Action, ctx: &mut Ctx<'_>) {
        self.asked = Some(action);
        self.carry_out(ctx);
    }

    fn refresh(&mut self, ctx: &mut Ctx<'_>) {
        ctx.load_specs(true);
        ctx.load_status(true);
        self.with_pane(ctx, |pane, loaded, ctx| pane.refresh(loaded, ctx));
    }

    fn on_event(&mut self, event: &AppEvent, ctx: &mut Ctx<'_>) {
        match event {
            AppEvent::SpecsLoaded(repo) if *repo == ctx.store.repo => self.open(ctx),
            AppEvent::StatusLoaded(repo) if *repo == ctx.store.repo => {
                if self.arrived {
                    self.with_pane(ctx, |pane, loaded, ctx| pane.status(loaded, ctx));
                } else {
                    self.open(ctx);
                }
            }
            _ => {}
        }
    }

    fn hints(&self, store: &Store) -> Vec<Hint> {
        let Some(loaded) = screen(store, &self.params) else { return vec![("/", "search"), ("w", "repo")] };
        let part = loaded.part();
        let pane = self.pane(part);
        let mut hints = pane.hints(&loaded);
        if pane.editing() {
            return hints;
        }
        match part {
            Part::Tab(tab) => {
                hints.push(("[ ]", "tabs"));
                if tab == Tab::Problems && self.problems.offers_edit(&loaded) {
                    hints.push(("e", "edit"));
                }
                if loaded.spec().is_some() {
                    hints.push(("t", "try"));
                }
                if loaded.entry.is_some() {
                    hints.push(("s", "source"));
                }
                if loaded.waiting() > 0 {
                    hints.push(("v", "review"));
                }
                // Without a spec the Rules tab has nothing to copy.
                if tab != Tab::Rules || loaded.entry.is_some() {
                    hints.push(("y", "copy"));
                }
            }
            Part::Source => hints.extend([("Tab", "side by side"), ("Esc", "back")]),
            Part::Split => hints.extend([("Tab", "source"), ("Esc", "back")]),
            Part::Review => hints.extend([("y", "copy"), ("Esc", "back")]),
        }
        hints
    }

    fn keys(&self, store: &Store) -> Vec<Hint> {
        let mut keys = vec![
            ("Enter", "the selected card's main action"),
            ("↑ ↓  j k", "move"),
            ("[ ]", "previous and next tab"),
            (", .", "previous and next spec"),
            ("e", "edit the selected rule (Ctrl-S saves)"),
            ("t", "try it"),
            ("s", "edit source (Tab: side by side)"),
            ("v", "review"),
            ("S", "sign off (asks first)"),
            ("o", "open the selected rule"),
            ("m x", "mark a prototype note done or reopen it, delete it"),
            ("Ctrl-S u p", "save notes (asks first), discard them, copy the prototype's prompt"),
            ("Q", "show or hide Quint"),
            ("y", "copy"),
            ("Esc", "back"),
        ];
        // A read-only repository takes no sign-off.
        if store.read_only().is_some() {
            keys.retain(|(key, _)| *key != "S");
        }
        keys
    }

    fn crumb(&self, store: &Store) -> Option<String> {
        screen(store, &self.params).and_then(|loaded| loaded.entry).map(|entry| entry.title.to_string())
    }

    fn editing(&self) -> bool {
        self.panes().iter().any(|pane| pane.editing())
    }

    fn unsaved(&self) -> Option<String> {
        let unsaved: Vec<String> = self.panes().iter().filter_map(|pane| pane.unsaved()).collect();
        (!unsaved.is_empty()).then(|| unsaved.join("; "))
    }
}
