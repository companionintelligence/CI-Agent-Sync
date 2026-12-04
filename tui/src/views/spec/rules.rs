//! The Rules tab: the spec's stories and rules in file order, each rule with its outcome on the
//! last check, the glyphs of its Quint roles, why, the tests that cite it and the first line of
//! its description. Enter replays a broken rule, else opens or closes the whole description;
//! `e` edits it in its [`rule_edit`]or; `Q` shows the Quint and opens them all. `t` opens Try
//! it above the rules: the state graph and the [`sim`]ulator, which `replay=SEED` starts from
//! the run that broke a rule.

use std::any::Any;
use std::collections::{HashMap, HashSet};

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEvent};
use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{Rule, Story};
use crate::status::{RuleOutcome, RuleStatus};
use crate::text;
use crate::theme::Tone;
use crate::views::spec::rule_edit::{self, Place};
use crate::views::spec::{citation, graph, rule_params, sim, tab_route, Pane, Params, Screen, Tab};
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
    /// A control of the simulator in Try it.
    Sim(sim::Control),
    /// Unsaved text of a rule the spec no longer has under that key.
    Stray(Place),
}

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
    /// Each spec's run in the simulator.
    sims: HashMap<sim::Place, sim::Sim>,
    /// The replay the address asks for (the rule and the seed), until the status can say
    /// whether the rule broke.
    replay: Option<(sim::Place, String, String)>,
    /// The rule picked in the simulator: arriving there keeps its card in view.
    picked: Option<String>,
    /// The open rule editors and their unsaved text.
    pub(crate) edits: rule_edit::Edits,
}

/// Try it is open: asked for, or a replay of a rule.
pub fn trying(screen: &Screen<'_>) -> bool {
    screen.spec().is_some() && (screen.params.try_it || (screen.params.replay.is_some() && screen.params.rule.is_some()))
}

fn run_place(screen: &Screen<'_>) -> sim::Place {
    (screen.repo.to_string(), screen.file().unwrap_or_default().to_string())
}

fn rules<'a>(screen: &Screen<'a>) -> impl Iterator<Item = &'a Rule> {
    screen.spec().into_iter().flat_map(|spec| spec.stories.iter().flat_map(|story| story.rules.iter()))
}

impl RulesTab {
    /// What the arrows move among: Try it's controls, then the rules.
    pub fn items(&self, screen: &Screen<'_>) -> Vec<Item> {
        match screen.entry {
            None if screen.read_only().is_some() => Vec::new(),
            None => vec![Item::NewSpec],
            Some(entry) if entry.spec.is_none() => vec![Item::OpenProblems],
            Some(_) => {
                let mut list: Vec<Item> = self.edits.strays(screen).into_iter().map(|(place, _)| Item::Stray(place)).collect();
                if let (true, Some(spec), Some(run)) = (trying(screen), screen.spec(), self.sims.get(&run_place(screen))) {
                    list.extend(run.controls(spec).into_iter().map(Item::Sim));
                }
                list.extend(rules(screen).map(|rule| Item::Rule(rule.key.clone())));
                list
            }
        }
    }

    pub fn selected(&self, screen: &Screen<'_>) -> Option<Item> {
        self.page.current(&self.items(screen))
    }

    /// The selected rule, when the selection is one.
    pub fn selected_rule<'a>(&self, screen: &Screen<'a>) -> Option<&'a Rule> {
        match self.selected(screen)? {
            Item::Rule(key) => rules(screen).find(|rule| rule.key == key),
            _ => None,
        }
    }

    fn run(&mut self, screen: &Screen<'_>) -> &mut sim::Sim {
        let place = run_place(screen);
        self.sims.entry(place.clone()).or_insert_with(|| sim::Sim::new(&place))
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

    /// Take in the screen: another spec resets the selection. Arriving at Try it shows it from
    /// the top, and arriving at a rule (or one picked in the simulator) brings its card up.
    pub fn arrive(&mut self, screen: &Screen<'_>, arriving: bool) {
        let shown = (screen.repo.to_string(), screen.file().map(str::to_string));
        if self.shown.as_ref() != Some(&shown) {
            self.page.reset();
            self.shown = Some(shown);
        }
        if !arriving {
            return;
        }
        let picked = self.picked.take();
        let trying = trying(screen);
        match &screen.params.rule {
            Some(key) if !trying || picked.as_ref() == Some(key) => {
                self.page.select(Item::Rule(key.clone()));
                self.page.reveal(Item::Rule(key.clone()));
            }
            _ if trying => self.page.reset(),
            _ => {}
        }
    }

    /// Run the replay the address asks for, once the status is in: only a broken rule has a
    /// run to replay.
    fn run_replay(&mut self, screen: &Screen<'_>, ctx: &mut Ctx<'_>) {
        let Some((place, rule, seed)) = self.replay.clone() else { return };
        let (true, Some(spec), Some(_)) = (place == run_place(screen), screen.spec(), screen.status) else { return };
        self.replay = None;
        let module = spec.module_name.clone();
        match screen.rule_status(&rule).filter(|status| status.outcome == RuleOutcome::Broken) {
            Some(status) => {
                let declared = || rules(screen).find(|item| item.key == rule).and_then(|item| item.declarations.iter().find(|declaration| declaration.role == "always")).map(|declaration| declaration.name.clone());
                let property = status.property.clone().or_else(declared).unwrap_or_default();
                self.run(screen).replay(&module, sim::Ask { property, seed }, ctx);
            }
            None => self.run(screen).nothing_to_replay(&module, ctx),
        }
    }

    /// Choose a rule from the simulator: its card comes into view and the address names it.
    fn pick(&mut self, key: String, screen: &Screen<'_>, ctx: &mut Ctx<'_>) {
        self.page.select(Item::Rule(key.clone()));
        self.page.reveal(Item::Rule(key.clone()));
        let params = Params { spec: screen.file().map(str::to_string), tab: Some(Tab::Rules), rule: Some(key.clone()), try_it: true, ..Params::default() };
        if params != *screen.params {
            self.picked = Some(key);
            ctx.navigate(params.route());
        }
    }

    /// The rule behind the selected control of the simulator.
    fn sim_rule(&self, control: &sim::Control, screen: &Screen<'_>) -> Option<String> {
        self.sims.get(&run_place(screen))?.rule_of(control, screen.spec()?)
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
            // A read-only repository takes no spec: why stands where the offer would.
            match screen.read_only() {
                Some(reason) => page.indented(2, Line::styled(text::owned(reason), theme.text())),
                None => {
                    page.indented(2, Line::styled("A spec holds the stories and rules the check tests.", theme.text()));
                    link(&mut page, Item::NewSpec, "New spec");
                }
            }
            return page.finish();
        };
        let Some(spec) = entry.spec else {
            page.indented(2, Line::styled("This spec did not load", theme.heading()));
            page.indented(2, Line::styled("Its problems say why.", theme.text()));
            link(&mut page, Item::OpenProblems, "Open problems");
            return page.finish();
        };
        let strays = self.edits.strays(screen);
        if !strays.is_empty() {
            page.indented(1, Line::styled("! These rules are no longer in the file under the same heading, so their editors closed. Copy your text and paste it into the rule where it belongs.", theme.tone(Tone::Warn)));
            for (place, heading) in strays {
                let item = Item::Stray(place);
                let chosen = selected.as_ref() == Some(&item);
                let style = match chosen {
                    true if cx.focused => theme.focused(),
                    true => theme.selected(),
                    false => theme.heading(),
                };
                let start = page.rows();
                let width = page.width();
                let line = Line::from(vec![Span::styled(text::owned(&heading), style), Span::raw("  "), widgets::tone_pill(theme, Tone::Warn, "unsaved draft")]);
                page.laid(hanging(vec![Span::styled(if chosen { "▶ " } else { "  " }, theme.tone(Tone::Accent))], line, width));
                page.item(item, start);
            }
            page.blank();
        }
        if screen.status.is_some_and(|status| status.check.stale && status.check.last.is_some()) {
            page.indented(2, Line::styled("From a check before the specs changed.", theme.muted()));
            page.blank();
        }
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
                Some(_) => Line::styled(if screen.citations_cut() { "No test in the files read" } else { "Not tested yet" }, theme.muted()),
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
        let mut heading = vec![Span::styled(text::owned(&rule.heading), style)];
        if self.edits.dirty(&Self::place(screen, &rule.key)) {
            heading.push(Span::raw("  "));
            heading.push(widgets::tone_pill(theme, Tone::Warn, "unsaved draft"));
        }
        page.laid(hanging(head, Line::from(heading), width));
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
            let none = if screen.citations_cut() { "No test file read cites this rule." } else { "No test cites this rule." };
            let cited = if status.cited_by.is_empty() { Line::styled(none, theme.muted()) } else { Line::styled(format!("Tested in {}", text::clean(&status.cited_by.join(", "))), theme.text()) };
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
            Item::Sim(control @ sim::Control::Property { .. }) => {
                if let Some(key) = self.sim_rule(&control, screen) {
                    self.pick(key, screen, ctx);
                }
            }
            Item::Sim(control) => self.run(screen).act(&control, ctx),
            Item::Stray(place) => self.edits.copy(&place, ctx),
        }
    }

    /// Open the editor of the rule `key`, chosen, from `e` or a `do=edit` address.
    pub fn edit(&mut self, screen: &Screen<'_>, key: &str, ctx: &mut Ctx<'_>) {
        match rules(screen).find(|rule| rule.key == key) {
            Some(rule) => {
                self.page.select(Item::Rule(rule.key.clone()));
                self.edits.open(Self::place(screen, key), &rule.heading, ctx);
            }
            None => ctx.toast(Tone::Info, "This spec has no such rule."),
        }
    }

    /// The rule under the selection (or the control, or the address) for `e`.
    fn editable(&self, screen: &Screen<'_>) -> Option<String> {
        match self.selected(screen) {
            Some(Item::Rule(key)) => Some(key),
            Some(Item::Sim(control)) => self.sim_rule(&control, screen),
            _ => screen.params.rule.clone(),
        }
    }

    /// After new specs: an editor whose rule is gone closes, and its kept text shows at the
    /// top, chosen.
    pub fn check_editor(&mut self, screen: &Screen<'_>, ctx: &mut Ctx<'_>) {
        if let Some(place) = self.edits.check(screen, ctx) {
            self.page.hold(Item::Stray(place));
            self.page.scroll.scroll_to_top();
        }
    }

    /// A saved rule has a new key: keep it chosen.
    pub fn renamed(&mut self, key: String) {
        self.page.select(Item::Rule(key.clone()));
        self.page.reveal(Item::Rule(key));
    }

    /// `y`: the install command, or the comment that cites the chosen rule (or the rule
    /// behind the chosen control).
    fn copy(&mut self, screen: &Screen<'_>, ctx: &mut Ctx<'_>) {
        let key = match self.selected(screen) {
            Some(Item::Stray(place)) => return self.edits.copy(&place, ctx),
            Some(Item::Sim(sim::Control::Install)) => return self.run(screen).act(&sim::Control::Install, ctx),
            Some(Item::Sim(control)) => self.sim_rule(&control, screen),
            Some(Item::Rule(key)) => Some(key),
            _ => None,
        };
        let rule = key.and_then(|key| rules(screen).find(|rule| rule.key == key));
        match (rule, screen.file()) {
            (Some(rule), Some(file)) => ctx.copy(citation(file, &rule.heading)),
            _ => ctx.toast(Tone::Info, "Choose a rule to copy the comment that cites it."),
        }
    }

    /// Try it: the state graph's transitions, then the simulator.
    fn try_panel(&mut self, cx: &RenderCtx<'_>, screen: &Screen<'_>, area_width: u16) -> Page<Item> {
        let mut page = PageBuilder::new(area_width);
        let selected = match self.selected(screen) {
            Some(Item::Sim(control)) => Some(control),
            _ => None,
        };
        let Some(spec) = screen.spec() else { return page.finish() };
        let width = page.width();
        let run = self.run(screen);
        page.indented(1, Line::styled("Try it", cx.theme.heading()));
        page.laid(graph::transitions(cx.theme, spec, screen.params.rule.as_deref(), run.last_event(), width));
        run.draw(&mut page, cx, spec, selected.as_ref(), Item::Sim);
        page.blank();
        page.line(Line::styled("─".repeat(width), cx.theme.border()));
        page.blank();
        page.finish()
    }
}

impl Pane for RulesTab {
    fn enter(&mut self, screen: &Screen<'_>, arriving: bool, ctx: &mut Ctx<'_>) {
        self.arrive(screen, arriving);
        // A live update leaves the simulator and an open editor as they are.
        if !arriving {
            self.check_editor(screen, ctx);
            return;
        }
        self.replay = None;
        let (true, Some(spec)) = (trying(screen), screen.spec()) else { return };
        let module = spec.module_name.clone();
        match (&screen.params.rule, &screen.params.replay) {
            (Some(rule), Some(seed)) => {
                self.replay = Some((run_place(screen), rule.clone(), seed.clone()));
                // Without a status the replay waits; the run shows meanwhile.
                if screen.status.is_none() {
                    self.run(screen).visit(&module, ctx);
                }
                self.run_replay(screen, ctx);
            }
            _ => self.run(screen).visit(&module, ctx),
        }
    }

    fn status(&mut self, screen: &Screen<'_>, ctx: &mut Ctx<'_>) {
        self.run_replay(screen, ctx);
    }

    fn refresh(&mut self, screen: &Screen<'_>, ctx: &mut Ctx<'_>) {
        if let (true, Some(spec)) = (trying(screen), screen.spec()) {
            let module = spec.module_name.clone();
            self.run(screen).reload(&module, ctx);
        }
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, screen: &Screen<'_>) {
        if self.edits.editing() {
            self.edits.render(frame, area, cx);
            return;
        }
        if screen.quint && !self.quint {
            self.closed.clear();
        }
        self.quint = screen.quint;
        let mut page = self.build(cx, screen, area.width);
        if trying(screen) {
            page = prepend(self.try_panel(cx, screen, area.width), page);
        }
        self.page.render(frame, area, &page, cx.theme);
    }

    fn handle_key(&mut self, key: KeyEvent, screen: &Screen<'_>, ctx: &mut Ctx<'_>) -> Handled {
        if self.edits.editing() {
            return self.edits.handle_key(key, ctx);
        }
        let list = self.items(screen);
        let plain = !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
        match key.code {
            KeyCode::Char('e') if plain && screen.spec().is_some() => match self.editable(screen) {
                Some(key) => self.edit(screen, &key, ctx),
                None => ctx.toast(Tone::Info, "Choose a rule to edit."),
            },
            KeyCode::Char('x') if plain => match self.page.current(&list) {
                Some(Item::Stray(place)) => self.edits.ask_discard(place, ctx),
                _ => return Handled::No,
            },
            KeyCode::Enter => match self.page.current(&list) {
                Some(item) => self.activate(item, screen, ctx),
                None => return Handled::No,
            },
            KeyCode::Char('y') if plain => self.copy(screen, ctx),
            KeyCode::Char('o') if plain => match self.page.current(&list) {
                Some(Item::Sim(control)) => match self.sim_rule(&control, screen) {
                    Some(rule) => self.pick(rule, screen, ctx),
                    None => return Handled::No,
                },
                _ => return Handled::No,
            },
            KeyCode::Char('t') if plain && screen.spec().is_some() => {
                let open = !trying(screen);
                let rule = self.selected_rule(screen).map(|rule| rule.key.clone()).or_else(|| screen.params.rule.clone());
                let params = Params { spec: screen.file().map(str::to_string), tab: Some(Tab::Rules), try_it: open, rule, ..Params::default() };
                ctx.navigate(params.route());
            }
            KeyCode::Char('Q') if plain => ctx.command(Command::Quint),
            _ => return Handled::from_bool(self.page.handle_key(key, &list)),
        }
        Handled::Yes
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        let message = match message.downcast::<sim::Loaded>() {
            Ok(loaded) => {
                if let Some(run) = self.sims.get_mut(&loaded.place) {
                    run.loaded(*loaded, ctx);
                }
                return None;
            }
            Err(other) => other,
        };
        match message.downcast::<sim::Replayed>() {
            Ok(replayed) => {
                if let Some(run) = self.sims.get_mut(&replayed.place) {
                    run.replayed(*replayed, ctx);
                }
                None
            }
            Err(other) => self.edits.handle_message(other, ctx),
        }
    }

    fn handle_paste(&mut self, text: &str, _ctx: &mut Ctx<'_>) -> Handled {
        self.edits.paste(text)
    }

    fn leave(&mut self) {
        self.edits.leave();
    }

    fn editing(&self) -> bool {
        self.edits.editing()
    }

    fn unsaved(&self) -> Option<String> {
        self.edits.unsaved()
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, screen: &Screen<'_>, ctx: &mut Ctx<'_>) -> Handled {
        if self.edits.editing() {
            return self.edits.handle_mouse(mouse, ctx);
        }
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
        if self.edits.editing() {
            return self.edits.hints();
        }
        let selected = self.selected(screen);
        let verb = match &selected {
            Some(Item::NewSpec) => Some("new spec"),
            Some(Item::OpenProblems) => Some("open problems"),
            Some(Item::Rule(key)) if screen.rule_status(key).is_some_and(|status| status.outcome == RuleOutcome::Broken && status.seed.is_some()) => Some("replay"),
            Some(Item::Rule(key)) if self.is_open(screen, key) => Some("close"),
            Some(Item::Rule(_)) => Some("details"),
            Some(Item::Sim(control)) => Some(match control {
                sim::Control::Fire { .. } => "fire",
                sim::Control::Back => "back",
                sim::Control::Reset => "reset",
                sim::Control::Step(_) => "go back",
                sim::Control::Property { .. } => "open rule",
                sim::Control::Branch(_) => "open or close",
                sim::Control::Output => "Quint's output",
                sim::Control::Retry => "try again",
                sim::Control::Install => "copy",
            }),
            Some(Item::Stray(_)) => Some("copy text"),
            None => None,
        };
        let mut hints: Vec<Hint> = verb.map(|verb| ("Enter", verb)).into_iter().collect();
        match &selected {
            Some(Item::Rule(_)) => hints.push(("e", "edit")),
            Some(Item::Stray(_)) => hints.push(("x", "discard")),
            _ => {}
        }
        if let Some(Item::Sim(control @ (sim::Control::Fire { .. } | sim::Control::Step(_)))) = &selected {
            if self.sim_rule(control, screen).is_some() {
                hints.push(("o", "open rule"));
            }
        }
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
