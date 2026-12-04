//! The Rules tab: the spec's stories and rules in file order, each rule with its outcome on the
//! last check, the glyphs of its Quint roles, why, the tests that cite it and the first line of
//! its description. Enter replays a broken rule, else opens or closes the whole description;
//! `Q` shows the Quint and opens them all.

use std::collections::HashSet;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEvent};
use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{Rule, Story};
use crate::status::{RuleOutcome, RuleStatus};
use crate::text;
use crate::theme::Tone;
use crate::views::spec::{graph, rule_params, tab_route, Pane, Params, Screen, Tab};
use crate::views::{Command, Ctx, Handled, Hint, RenderCtx};
use crate::widgets::page::{hanging, with_right, Page, PageBuilder, Selector};
use crate::widgets;

/// One glyph per rule role, and its word.
pub const ROLES: [(&str, &str, &str); 10] = [
    ("transition", "→", "transition"),
    ("guard", "?", "guard"),
    ("always", "∀", "invariant"),
    ("step", "⊢", "step rule"),
    ("sometimes", "⚑", "witness"),
    ("leadsTo", "↝", "liveness"),
    ("law", "≡", "law"),
    ("refines", "⊑", "refinement"),
    ("declassify", "⇥", "declassifies a secret"),
    ("helper", "◇", "helper"),
];

/// How a rule's outcome on the last check shows.
pub fn outcome_mark(outcome: Option<RuleOutcome>) -> (&'static str, Tone) {
    match outcome {
        Some(RuleOutcome::Holds) => ("✓", Tone::Ok),
        Some(RuleOutcome::Broken) => ("✗", Tone::Error),
        Some(RuleOutcome::Unreached) => ("!", Tone::Warn),
        Some(RuleOutcome::Unchecked) | None => ("○", Tone::Muted),
    }
}

fn roles(rule: &Rule) -> Vec<(&'static str, &'static str)> {
    ROLES.iter().filter(|(role, ..)| rule.declarations.iter().any(|declaration| declaration.role == *role)).map(|(_, glyph, word)| (*glyph, *word)).collect()
}

/// The rule's role glyphs; `∅` while it has no Quint.
pub fn role_glyphs(rule: &Rule) -> String {
    if rule.quint_blocks.is_empty() {
        return "∅".into();
    }
    roles(rule).iter().map(|(glyph, _)| *glyph).collect::<Vec<_>>().join(" ")
}

fn story_title(story: &Story) -> &str {
    story.title.strip_prefix("Story:").map(str::trim_start).unwrap_or(&story.title)
}

/// A story's "As a ..." text on one paragraph, without the Markdown quote marks.
fn quoted(text_value: &str) -> String {
    text_value.lines().map(|line| line.trim_start().trim_start_matches('>').trim()).filter(|line| !line.is_empty()).collect::<Vec<_>>().join(" ")
}

/// The first paragraph of a description, on one line.
fn first_paragraph(prose: &str) -> String {
    let paragraph = prose.trim().split("\n\n").next().unwrap_or_default();
    paragraph.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// What the arrows move among.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Item {
    Rule(String),
    NewSpec,
    OpenProblems,
}

/// One rule's description, by repository, file and key.
type Place = (String, String, String);

#[derive(Default)]
pub struct RulesTab {
    pub(crate) page: Selector<Item>,
    /// The repository and spec the selection belongs to.
    shown: Option<(String, Option<String>)>,
    /// The descriptions opened while Quint was hidden, and closed while it was shown (which
    /// opens them all).
    opened: HashSet<Place>,
    closed: HashSet<Place>,
    /// Whether Quint showed at the last render.
    quint: bool,
}

fn rules<'a>(screen: &Screen<'a>) -> impl Iterator<Item = &'a Rule> {
    screen.spec().into_iter().flat_map(|spec| spec.stories.iter().flat_map(|story| story.rules.iter()))
}

pub fn items(screen: &Screen<'_>) -> Vec<Item> {
    match screen.entry {
        None => vec![Item::NewSpec],
        Some(entry) if entry.spec.is_none() => vec![Item::OpenProblems],
        Some(_) => rules(screen).map(|rule| Item::Rule(rule.key.clone())).collect(),
    }
}

impl RulesTab {
    pub fn selected(&self, screen: &Screen<'_>) -> Option<Item> {
        self.page.current(&items(screen))
    }

    /// The selected rule, when the selection is one.
    pub fn selected_rule<'a>(&self, screen: &Screen<'a>) -> Option<&'a Rule> {
        match self.selected(screen)? {
            Item::Rule(key) => rules(screen).find(|rule| rule.key == key),
            _ => None,
        }
    }

    fn place(screen: &Screen<'_>, key: &str) -> Place {
        (screen.repo.to_string(), screen.file().unwrap_or_default().to_string(), key.to_string())
    }

    fn is_open(&self, screen: &Screen<'_>, key: &str) -> bool {
        let place = Self::place(screen, key);
        if screen.quint {
            !self.closed.contains(&place)
        } else {
            self.opened.contains(&place)
        }
    }

    fn toggle(&mut self, screen: &Screen<'_>, key: &str) {
        let open = self.is_open(screen, key);
        let place = Self::place(screen, key);
        let set = if screen.quint { &mut self.closed } else { &mut self.opened };
        // Closing under Quint records it; opening without Quint records that.
        if open == screen.quint {
            set.insert(place);
        } else {
            set.remove(&place);
        }
    }

    /// Take in the screen: another spec resets the selection; a rule in the address is chosen
    /// once, and brought to the top unless Try it is open there.
    pub fn arrive(&mut self, screen: &Screen<'_>, arriving: bool) {
        let shown = (screen.repo.to_string(), screen.file().map(str::to_string));
        if self.shown.as_ref() != Some(&shown) {
            self.page.reset();
            self.shown = Some(shown);
        }
        if !arriving {
            return;
        }
        if let Some(key) = &screen.params.rule {
            if screen.params.try_it {
                self.page.hold(Item::Rule(key.clone()));
            } else {
                self.page.select(Item::Rule(key.clone()));
                self.page.reveal(Item::Rule(key.clone()));
            }
        }
        if screen.params.try_it {
            self.page.scroll.scroll_to_top();
        }
    }

    pub fn build(&self, cx: &RenderCtx<'_>, screen: &Screen<'_>, area_width: u16) -> Page<Item> {
        let theme = cx.theme;
        let mut page = PageBuilder::new(area_width);
        let selected = self.selected(screen);
        let link = |page: &mut PageBuilder<Item>, item: Item, label: &str| {
            let chosen = selected.as_ref() == Some(&item);
            let style = match chosen {
                true if cx.focused => theme.focused(),
                true => theme.selected(),
                false => theme.link(),
            };
            let start = page.rows();
            page.line(Line::from(vec![Span::styled(if chosen { "▶ " } else { "  " }, theme.tone(Tone::Accent)), Span::styled(label.to_string(), style)]));
            page.item(item, start);
        };
        let Some(entry) = screen.entry else {
            page.indented(2, Line::styled("No literate specs yet", theme.heading()));
            page.indented(2, Line::styled("A spec holds the stories and rules the check tests.", theme.text()));
            link(&mut page, Item::NewSpec, "New spec");
            return page.finish();
        };
        let Some(spec) = entry.spec else {
            page.indented(2, Line::styled("This spec did not load", theme.heading()));
            page.indented(2, Line::styled("Its problems say why.", theme.text()));
            link(&mut page, Item::OpenProblems, "Open problems");
            return page.finish();
        };
        if !spec.intro.trim().is_empty() {
            page.indented(2, Line::styled(text::owned(&first_paragraph(&spec.intro)), theme.muted()));
            page.blank();
        }
        if spec.stories.is_empty() {
            page.indented(2, Line::styled("No stories yet", theme.heading()));
            page.indented(2, Line::styled("Add a `## Story:` heading with an \"As a …\" line, then a `###` rule under it.", theme.text()));
        }
        for story in &spec.stories {
            let listed = entry.status.and_then(|status| status.story_status.iter().find(|item| item.line == story.line));
            let mark = match listed {
                Some(item) if item.tested => Line::styled("Tested", theme.tone(Tone::Ok)),
                Some(_) => Line::styled("Not tested yet", theme.muted()),
                None => Line::default(),
            };
            let width = page.width();
            page.laid(with_right(1, Line::styled(text::owned(story_title(story)), theme.heading()), mark, width));
            let about = quoted(&story.text);
            if !about.is_empty() {
                page.indented(1, Line::styled(text::owned(&about), theme.muted()));
            }
            page.blank();
            for rule in &story.rules {
                let item = Item::Rule(rule.key.clone());
                let chosen = selected.as_ref() == Some(&item);
                let start = page.rows();
                self.card(&mut page, cx, screen, rule, chosen);
                page.item(item, start);
                page.blank();
            }
        }
        page.finish()
    }

    fn card(&self, page: &mut PageBuilder<Item>, cx: &RenderCtx<'_>, screen: &Screen<'_>, rule: &Rule, chosen: bool) {
        let theme = cx.theme;
        let width = page.width();
        let status: Option<&RuleStatus> = screen.rule_status(&rule.key);
        let (glyph, tone) = outcome_mark(status.map(|status| status.outcome));
        let style: Style = match chosen {
            true if cx.focused => theme.focused(),
            true => theme.selected(),
            false => theme.heading(),
        };
        let mut head = vec![Span::styled(if chosen { "▶ " } else { "  " }, theme.tone(Tone::Accent)), Span::styled(format!("{glyph} "), theme.tone(tone))];
        let marks = role_glyphs(rule);
        if !marks.is_empty() {
            head.push(Span::styled(format!("{marks}  "), theme.muted()));
        }
        page.laid(hanging(head, Line::styled(text::owned(&rule.heading), style), width));
        if let Some(status) = status {
            if !status.why.is_empty() {
                let words = if status.outcome == RuleOutcome::Broken { theme.tone(Tone::Error) } else { theme.text() };
                let mut line = vec![Span::styled(text::owned(&status.why), words)];
                if status.seed.is_some() {
                    line.push(Span::raw("  "));
                    line.push(Span::styled("Replay", theme.link()));
                }
                page.indented(4, Line::from(line));
            }
            let cited = if status.cited_by.is_empty() { Line::styled("No test cites this rule.", theme.muted()) } else { Line::styled(format!("Tested in {}", text::clean(&status.cited_by.join(", "))), theme.text()) };
            page.indented(4, cited);
        }
        if !self.is_open(screen, &rule.key) {
            let line = first_paragraph(&rule.prose);
            if !line.is_empty() {
                page.indented(4, Line::styled(text::truncate(&text::clean(&line), width.saturating_sub(4)), theme.muted()));
            }
            return;
        }
        if !rule.prose.trim().is_empty() {
            for line in widgets::paragraph(rule.prose.trim(), theme.text()) {
                page.indented(4, line);
            }
        }
        let words: Vec<&str> = roles(rule).iter().map(|(_, word)| *word).collect();
        let declared: Vec<&str> = rule.declarations.iter().filter(|declaration| declaration.role != "type").map(|declaration| declaration.name.as_str()).collect();
        if !declared.is_empty() {
            let roles = if words.is_empty() { String::new() } else { format!(" ({})", words.join(", ")) };
            page.indented(4, Line::styled(text::owned(&format!("Declares {}{roles}", declared.join(", "))), theme.muted()));
        } else if rule.quint_blocks.is_empty() {
            page.indented(4, Line::styled("No Quint yet", theme.muted()));
        }
        if screen.quint {
            for block in &rule.quint_blocks {
                for line in widgets::paragraph(block.code.trim_end(), theme.code()) {
                    page.indented(6, line);
                }
            }
        }
    }

    fn activate(&mut self, item: Item, screen: &Screen<'_>, ctx: &mut Ctx<'_>) {
        match item {
            Item::NewSpec => ctx.new_spec(),
            Item::OpenProblems => ctx.navigate(tab_route(screen.file(), Tab::Problems)),
            Item::Rule(key) => {
                let seed = screen.rule_status(&key).filter(|status| status.outcome == RuleOutcome::Broken).and_then(|status| status.seed.clone());
                match (seed, screen.file()) {
                    (Some(seed), Some(file)) => ctx.navigate(Params { replay: Some(seed), ..rule_params(file, &key) }.route()),
                    _ => self.toggle(screen, &key),
                }
            }
        }
    }

    fn copy(&self, screen: &Screen<'_>, ctx: &mut Ctx<'_>) {
        match (self.selected_rule(screen), screen.file()) {
            (Some(rule), Some(file)) => ctx.copy(format!("// {file}, \"{}\"", rule.heading)),
            _ => ctx.toast(Tone::Info, "Choose a rule to copy the comment that cites it."),
        }
    }

    /// The state graph above the rules, while Try it is open.
    fn try_lines(&self, cx: &RenderCtx<'_>, screen: &Screen<'_>) -> Vec<Line<'static>> {
        let Some(spec) = screen.spec() else { return Vec::new() };
        let mut lines = vec![Line::styled("Try it", cx.theme.heading())];
        lines.extend(graph::state_lines(cx.theme, spec, screen.params.rule.as_deref()));
        lines
    }
}

impl Pane for RulesTab {
    fn enter(&mut self, screen: &Screen<'_>, arriving: bool, _ctx: &mut Ctx<'_>) {
        self.arrive(screen, arriving);
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, screen: &Screen<'_>) {
        if screen.quint && !self.quint {
            self.closed.clear();
        }
        self.quint = screen.quint;
        let mut page = self.build(cx, screen, area.width);
        if screen.params.try_it {
            let mut above = PageBuilder::<Item>::new(area.width);
            above.text(self.try_lines(cx, screen));
            above.blank();
            page = prepend(above.finish(), page);
        }
        self.page.render(frame, area, &page, cx.theme);
    }

    fn handle_key(&mut self, key: KeyEvent, screen: &Screen<'_>, ctx: &mut Ctx<'_>) -> Handled {
        let list = items(screen);
        let plain = !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
        match key.code {
            KeyCode::Enter => match self.page.current(&list) {
                Some(item) => self.activate(item, screen, ctx),
                None => return Handled::No,
            },
            KeyCode::Char('y') if plain => self.copy(screen, ctx),
            KeyCode::Char('t') if plain && screen.spec().is_some() => {
                let rule = self.selected_rule(screen).map(|rule| rule.key.clone());
                let trying = !screen.params.try_it;
                let params = Params { spec: screen.file().map(str::to_string), tab: Some(Tab::Rules), try_it: trying, rule: rule.filter(|_| trying), ..Params::default() };
                ctx.navigate(params.route());
            }
            KeyCode::Char('Q') if plain => ctx.command(Command::Quint),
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
                self.page.select(item.clone());
                self.activate(item, screen, ctx);
                Handled::Yes
            }
            None => Handled::No,
        }
    }

    fn hints(&self, screen: &Screen<'_>) -> Vec<Hint> {
        let verb = match self.selected(screen) {
            Some(Item::NewSpec) => Some("new spec"),
            Some(Item::OpenProblems) => Some("open problems"),
            Some(Item::Rule(key)) if screen.rule_status(&key).is_some_and(|status| status.outcome == RuleOutcome::Broken && status.seed.is_some()) => Some("replay"),
            Some(Item::Rule(key)) if self.is_open(screen, &key) => Some("close"),
            Some(Item::Rule(_)) => Some("details"),
            None => None,
        };
        let mut hints: Vec<Hint> = verb.map(|verb| ("Enter", verb)).into_iter().collect();
        // Quint belongs to a loaded spec.
        if screen.spec().is_some() {
            hints.push(("Q", if screen.quint { "hide Quint" } else { "Quint" }));
        }
        hints
    }
}

/// One page above another: the second's items move down by the first's rows.
fn prepend<T>(first: Page<T>, mut second: Page<T>) -> Page<T> {
    let rows = first.lines.len();
    for target in &mut second.targets {
        target.rows = target.rows.start + rows..target.rows.end + rows;
    }
    let mut lines = first.lines;
    lines.append(&mut second.lines);
    let mut targets = first.targets;
    targets.append(&mut second.targets);
    Page { lines, targets }
}
