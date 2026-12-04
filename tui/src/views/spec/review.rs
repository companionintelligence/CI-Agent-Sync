//! Review: what changed in the specs since the last sign-off (`spec/lock.json`), one section
//! per spec file and key with every kind the ledger reports for it: the selected spec's first,
//! then the other specs with changes, then what no spec holds (`//@` contracts and spec files
//! removed since sign-off), which a sign-off covers all the same. Each section's diff against
//! the signed-off text comes from git. `S` or Sign off asks first; signing off is a person's
//! step, never an agent's.

use std::any::Any;
use std::collections::HashSet;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEvent};
use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{ActionResult, ApiResult, FindingDiff, ReviewDiff, ReviewFinding};
use crate::review::{diff_summary, group_findings, section_title, FindingGroup, Grouped};
use crate::store::{JobStatus, Remote, Store};
use crate::store::SIGN_OFF_JOB as SIGN_OFF;
use crate::text;
use crate::theme::{Theme, Tone};
use crate::views::spec::{full_route, Full, Pane, Screen};
use crate::views::{plural, Ctx, Handled, Hint, RenderCtx, ViewId};
use crate::widgets::confirm::ConfirmDialog;
use crate::widgets::diff::{diff_lines, DiffLabels, DiffOptions};
use crate::widgets::page::{hanging, with_right, Page, PageBuilder, Selector};
use crate::widgets;

/// The findings the sign-off confirm lists before it counts the rest.
const LISTED: usize = 12;

const OUTSIDE: &str = "These belong to no spec in the list: //@ contracts in the source, spec files removed since the last sign-off and unproved exceptions that no longer apply. A sign-off covers them as well.";
const CONFIRM: &str = "Reruns the check and, if no stage fails, records the current specs in spec/lock.json; a skipped stage did not run. This is a person's sign-off; agents must not do it for you.";

/// One section: the spec file (none for a contract) and the key.
pub type Section = (Option<String>, String);

/// What the arrows move among.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Item {
    SignOff,
    /// A section's card: Enter shows or hides its diff.
    Section(Section),
    /// Review on another spec with changes.
    Spec(String),
    /// The section a model changed through.
    Dependency(String, String),
    /// `agentctl review`.
    Command,
}

struct Loaded {
    repo: String,
    result: ApiResult<ReviewDiff>,
}

struct Signed {
    repo: String,
    result: ApiResult<ActionResult>,
}

#[derive(Default)]
pub struct ReviewPane {
    /// The repository and spec the selection belongs to.
    shown: Option<(String, Option<String>)>,
    repo: Option<String>,
    diff: Remote<ReviewDiff>,
    page: Selector<Item>,
    /// Sections whose diff someone opened or closed.
    toggled: HashSet<(String, Section)>,
}

/// A sign-off this console started is running in `repo`.
fn signing(store: &Store, repo: &str) -> bool {
    store.jobs.iter().any(|job| job.kind == SIGN_OFF && job.repo == repo && job.status == JobStatus::Running)
}

/// The findings grouped for the spec on screen.
fn grouped(screen: &Screen<'_>) -> Grouped {
    let files: Vec<&str> = screen.payload.specs.iter().map(|spec| spec.file.as_str()).collect();
    group_findings(&screen.payload.review.findings, &files, screen.file())
}

fn loaded_spec(screen: &Screen<'_>, group: &FindingGroup) -> bool {
    group.spec.as_deref().is_none_or(|spec| screen.payload.specs.iter().any(|loaded| loaded.file == spec))
}

fn section(group: &FindingGroup) -> Section {
    (group.spec.clone(), group.key.clone())
}

/// Sign off has something to record: changes that wait, in a repository that takes writes.
/// With nothing waiting it has none, with a lock or without one.
pub fn can_sign_off(screen: &Screen<'_>) -> bool {
    screen.read_only().is_none() && !screen.payload.review.findings.is_empty()
}

/// The date of a git commit, as `2026-12-03T12:35:47-08:00` begins.
fn day(date: &str) -> Option<&str> {
    date.get(..10).filter(|day| day.chars().enumerate().all(|(index, c)| if index == 4 || index == 7 { c == '-' } else { c.is_ascii_digit() }))
}

/// Where the diffs come from.
fn source_line(diff: &ReviewDiff) -> String {
    match (&diff.reason, &diff.lock.commit) {
        (Some(reason), _) => reason.clone(),
        (None, None) => "The signed-off text is not available.".into(),
        (None, Some(commit)) => {
            let date = diff.lock.date.as_deref().and_then(day).map(|day| format!(" on {day}")).unwrap_or_default();
            let subject = diff.lock.subject.as_deref().map(|subject| format!(" (“{subject}”)")).unwrap_or_default();
            format!("Each change is shown against {} as committed in {commit}{date}{subject}.", diff.lock.file)
        }
    }
}

fn kind_pill(theme: &Theme, kind: &str) -> Span<'static> {
    widgets::tone_pill(theme, if kind == "declassify" { Tone::Error } else { Tone::Warn }, kind)
}

/// A diff's rows, indented, a long line wrapped under its own text.
fn diff_rows<T>(page: &mut PageBuilder<T>, theme: &Theme, diff: &FindingDiff) {
    let links = diff.compares.as_deref() == Some("links");
    let options = DiffOptions { empty: "No line of this section differs from the signed-off text.", unit: if links { "link" } else { "line" }, ..DiffOptions::default() };
    let width = page.width();
    for line in diff_lines(theme, &diff.lines, DiffLabels { removed: "signed off", added: "now" }, options) {
        match line.spans.as_slice() {
            [numbers, mark, body] => page.laid(hanging(vec![Span::raw("    "), numbers.clone(), mark.clone()], Line::from(body.clone()), width)),
            _ => page.indented(4, line),
        }
    }
}

impl ReviewPane {
    fn load(&mut self, repo: &str, ctx: &mut Ctx<'_>) {
        if self.repo.as_deref() != Some(repo) {
            self.diff = Remote::NotAsked;
            self.repo = Some(repo.to_string());
        }
        let repo = repo.to_string();
        let started = ctx.spawn(ViewId::Spec, move |api| {
            let result = api.review_diff(&repo);
            Loaded { repo, result }
        });
        if started && !matches!(self.diff, Remote::Ready(_)) {
            self.diff = Remote::Loading;
        }
    }

    /// The section's diff, when the diffs are in and hold one.
    fn diff_of(&self, screen: &Screen<'_>, group: &FindingGroup) -> Option<&FindingDiff> {
        let diffs = self.diff.ready().filter(|diffs| diffs.repo == screen.repo)?;
        diffs.diffs.iter().find(|diff| diff.key == group.key && diff.spec == group.spec)
    }

    /// The section a model changed through, when the diffs show it too.
    fn dependency(&self, screen: &Screen<'_>, diff: &FindingDiff) -> Option<(String, String, String)> {
        let dependency = diff.dependency.as_ref()?;
        let known = self.diff.ready()?.diffs.iter().any(|item| item.spec.as_deref() == Some(dependency.spec.as_str()) && item.key == dependency.key);
        let loaded = screen.payload.specs.iter().any(|spec| spec.file == dependency.spec);
        (known && loaded).then(|| (dependency.symbol.clone(), dependency.spec.clone(), dependency.key.clone()))
    }

    /// Open when the screen's sections are few, or it is the one the address names; Enter
    /// turns that over.
    fn is_open(&self, screen: &Screen<'_>, group: &FindingGroup, few: bool) -> bool {
        let named = group.spec.as_deref() == screen.file() && screen.params.rule.as_deref() == Some(group.key.as_str());
        (few || named) != self.toggled.contains(&(screen.repo.to_string(), section(group)))
    }

    fn few(grouped: &Grouped) -> bool {
        grouped.here.len() + grouped.outside.len() <= 3
    }

    /// The items of one section's card.
    fn card_items(&self, screen: &Screen<'_>, group: &FindingGroup, few: bool) -> Vec<Item> {
        let mut items = vec![Item::Section(section(group))];
        if self.is_open(screen, group, few) {
            if let Some((_, spec, key)) = self.diff_of(screen, group).and_then(|diff| self.dependency(screen, diff)) {
                items.push(Item::Dependency(spec, key));
            }
        }
        items
    }

    /// What the arrows move among, in the page's order.
    pub fn items(&self, screen: &Screen<'_>) -> Vec<Item> {
        let mut items = Vec::new();
        if can_sign_off(screen) {
            items.push(Item::SignOff);
        }
        let grouped = grouped(screen);
        let few = Self::few(&grouped);
        for group in &grouped.here {
            items.extend(self.card_items(screen, group, few));
        }
        items.extend(grouped.elsewhere.iter().map(|(file, _)| Item::Spec(file.clone())));
        for group in &grouped.outside {
            items.extend(self.card_items(screen, group, few));
        }
        items.push(Item::Command);
        items
    }

    fn build(&self, cx: &RenderCtx<'_>, screen: &Screen<'_>, area_width: u16) -> Page<Item> {
        let theme = cx.theme;
        let mut page = PageBuilder::new(area_width);
        let width = page.width();
        let selected = self.page.current(&self.items(screen));
        let chosen = |item: &Item| selected.as_ref() == Some(item);
        let marker = |on: bool| Span::styled(if on { "▶ " } else { "  " }, theme.tone(Tone::Accent));
        let styled = |on: bool, plain: Style| match on {
            true if cx.focused => theme.focused(),
            true => theme.selected(),
            false => plain,
        };
        let review = &screen.payload.review;
        let count = review.findings.len();
        let read_only = screen.read_only();
        let head = if !review.lock_present && read_only.is_some() {
            Line::styled("No spec/lock.json yet.", theme.muted())
        } else if !review.lock_present && count == 0 {
            Line::styled("Nothing to sign off yet.", theme.muted())
        } else if !review.lock_present {
            Line::styled("No spec/lock.json yet: the first sign-off creates it.", theme.tone(Tone::Warn))
        } else {
            let mine = review.findings.iter().filter(|finding| finding.spec_file.is_some() && finding.spec_file.as_deref() == screen.file()).count();
            let here = if screen.entry.is_some() { format!("; {mine} in this spec") } else { String::new() };
            let awaits = if count == 1 { "awaits" } else { "await" };
            Line::styled(format!("{} in this repository {awaits} sign-off{here}.", plural(count, "change", "changes")), theme.tone(if count > 0 { Tone::Warn } else { Tone::Ok }))
        };
        page.indented(1, head);
        let on = chosen(&Item::SignOff);
        let button = if signing(cx.store, screen.repo) { "Signing off…" } else { SIGN_OFF };
        if can_sign_off(screen) {
            let start = page.rows();
            let left = Line::from(vec![marker(on), Span::styled(button, styled(on, theme.heading()))]);
            page.laid(with_right(0, left, Line::styled("S", theme.key()), width));
            page.item(Item::SignOff, start);
        } else {
            page.indented(2, Line::styled(button, theme.muted()));
        }
        // A read-only repository takes no sign-off at all, and says why.
        if let Some(reason) = read_only {
            page.indented(1, Line::styled(text::owned(reason), theme.tone(Tone::Warn)));
        }
        page.blank();
        let grouped = grouped(screen);
        if grouped.is_empty() {
            // Without a lock nothing was ever signed off to match, and the head line says so.
            if review.lock_present {
                page.indented(1, Line::styled("Nothing to review", theme.heading()));
                page.indented(1, Line::styled("Every story, rule and contract in this repository matches its signed-off fingerprint.", theme.text()));
                page.blank();
            }
        } else {
            let source = match &self.diff {
                Remote::Ready(diff) if diff.repo == screen.repo => Line::styled(text::owned(&source_line(diff)), theme.muted()),
                Remote::Failed(error) => Line::styled(format!("The diffs could not load: {}", text::clean(&error.message)), theme.tone(Tone::Error)),
                _ => Line::styled("Reading the signed-off text from git…", theme.muted()),
            };
            page.indented(1, source);
            page.blank();
            let few = Self::few(&grouped);
            if screen.entry.is_some() {
                if grouped.here.is_empty() {
                    page.indented(1, Line::styled("Nothing to review in this spec: every story and rule matches its signed-off fingerprint. The changes below are elsewhere in the repository.", theme.muted()));
                    page.blank();
                }
                for group in &grouped.here {
                    self.card(&mut page, cx, screen, group, few, selected.as_ref());
                }
            }
            if !grouped.elsewhere.is_empty() {
                let label = if screen.entry.is_some() { "Other specs with changes:" } else { "Specs with changes:" };
                page.indented(1, Line::styled(label, theme.text()));
                for (file, sections) in &grouped.elsewhere {
                    let item = Item::Spec(file.clone());
                    let on = chosen(&item);
                    let start = page.rows();
                    let line = Line::from(vec![Span::styled(text::owned(file), styled(on, theme.link())), Span::styled(format!(" ({})", plural(*sections, "section", "sections")), theme.muted())]);
                    page.laid(hanging(vec![marker(on)], line, width));
                    page.item(item, start);
                }
                page.blank();
            }
            if !grouped.outside.is_empty() {
                let title = if screen.entry.is_some() { "Outside this spec" } else { "Changes in this repository" };
                page.indented(1, Line::styled(title, theme.kicker()));
                page.indented(1, Line::styled(OUTSIDE, theme.muted()));
                page.blank();
                for group in &grouped.outside {
                    self.card(&mut page, cx, screen, group, few, selected.as_ref());
                }
            }
        }
        page.indented(1, Line::styled("In a terminal:", theme.muted()));
        let command = screen.in_repo("agentctl review");
        let on = chosen(&Item::Command);
        let start = page.rows();
        let left = Line::from(vec![marker(on), Span::styled(text::owned(&command), styled(on, theme.code()))]);
        page.laid(with_right(0, left, Line::styled("y copy", theme.muted()), width));
        page.item(Item::Command, start);
        page.finish()
    }

    /// One section: its kinds, its name, the ledger's details and its diff.
    fn card(&self, page: &mut PageBuilder<Item>, cx: &RenderCtx<'_>, screen: &Screen<'_>, group: &FindingGroup, few: bool, selected: Option<&Item>) {
        let theme = cx.theme;
        let width = page.width();
        let item = Item::Section(section(group));
        let on = selected == Some(&item);
        let style = match on {
            true if cx.focused => theme.focused(),
            true => theme.selected(),
            false => theme.heading(),
        };
        let start = page.rows();
        let mut head = vec![Span::styled(if on { "▶ " } else { "  " }, theme.tone(Tone::Accent))];
        for kind in &group.kinds {
            head.push(kind_pill(theme, kind));
            head.push(Span::raw(" "));
        }
        let title = section_title(group, loaded_spec(screen, group));
        page.laid(hanging(head, Line::styled(text::owned(&title), style), width));
        page.item(item, start);
        let details = group.detail();
        if !details.is_empty() {
            page.indented(4, Line::styled(text::owned(&details), theme.muted()));
        }
        let open = self.is_open(screen, group, few);
        match self.diff_of(screen, group) {
            Some(diff) => {
                page.indented(4, Line::styled(format!("{} {}", if open { "▾" } else { "▸" }, diff_summary(diff)), theme.text()));
                if open {
                    if let Some(reason) = &diff.reason {
                        page.indented(4, Line::styled(text::owned(reason), theme.muted()));
                    }
                    if let Some((symbol, spec, key)) = self.dependency(screen, diff) {
                        let link = Item::Dependency(spec, key.clone());
                        let on = selected == Some(&link);
                        let start = page.rows();
                        page.indented(4, Line::styled(text::owned(&format!("Its model changed through {symbol}: ")), theme.muted()));
                        let words = Span::styled(text::owned(&format!("see the diff of “{key}”")), if on && cx.focused { theme.focused() } else if on { theme.selected() } else { theme.link() });
                        page.laid(hanging(vec![Span::raw("  "), Span::styled(if on { "▶ " } else { "  " }, theme.tone(Tone::Accent))], Line::from(words), width));
                        page.item(link, start);
                    }
                    diff_rows(page, theme, diff);
                    if diff.truncated == Some(true) {
                        page.indented(4, Line::styled("Each side shows its first 1,000 lines.", theme.tone(Tone::Warn)));
                    }
                }
            }
            // An exception that no longer applies has no text.
            None if self.diff.ready().is_some() && !group.kinds.iter().all(|kind| kind == "obsolete-exception") => {
                page.indented(4, Line::styled("There is no text to compare for this change.", theme.muted()));
            }
            None => {}
        }
        page.blank();
    }

    /// Ask a person to sign off every pending change.
    pub fn sign_off(&mut self, screen: &Screen<'_>, ctx: &mut Ctx<'_>) {
        if let Some(reason) = screen.read_only() {
            ctx.toast(Tone::Warn, reason);
            return;
        }
        if !can_sign_off(screen) {
            ctx.toast(Tone::Info, "Nothing waits for sign-off.");
            return;
        }
        if signing(ctx.store, screen.repo) {
            ctx.toast(Tone::Info, "The sign-off is running.");
            return;
        }
        let findings: &[ReviewFinding] = &screen.payload.review.findings;
        let repo = screen.repo.to_string();
        let name = ctx.store.repo_name(&repo).to_string();
        let mut dialog = ConfirmDialog::new("Sign off every pending change?").text(CONFIRM);
        if !findings.is_empty() {
            let mut listed: Vec<Line<'static>> = findings.iter().take(LISTED).map(|finding| Line::from(format!("! {}  {}", text::clean(&finding.kind), text::clean(&finding.detail)))).collect();
            if findings.len() > LISTED {
                listed.push(Line::from(format!("and {} more", findings.len() - LISTED)));
            }
            dialog = dialog.lines(listed);
        }
        let dialog = dialog.writes(format!("spec/lock.json in {name}")).confirm_label(SIGN_OFF).on_confirm(move |confirmed, ctx| {
            ctx.track(
                SIGN_OFF,
                ViewId::Spec,
                move |api| {
                    let result = api.spec_accept(confirmed, &repo, false);
                    Signed { repo, result }
                },
                |signed: &Signed| match &signed.result {
                    Ok(result) => (JobStatus::from_status(&result.status), signed_words(result)),
                    Err(error) => (JobStatus::Error, error.message.clone()),
                },
            );
        });
        ctx.confirm(dialog);
    }
}

fn signed_words(result: &ActionResult) -> String {
    if result.message.is_empty() {
        "Signed off".into()
    } else {
        result.message.clone()
    }
}

impl Pane for ReviewPane {
    fn enter(&mut self, screen: &Screen<'_>, arriving: bool, ctx: &mut Ctx<'_>) {
        if arriving {
            let shown = (screen.repo.to_string(), screen.file().map(str::to_string));
            if self.shown.as_ref() != Some(&shown) {
                self.page.reset();
                self.shown = Some(shown);
            }
            // The address names a section: choose it and bring it up.
            match &screen.params.rule {
                Some(key) => {
                    let item = Item::Section((screen.file().map(str::to_string), key.clone()));
                    self.page.select(item.clone());
                    self.page.reveal(item);
                }
                None => self.page.reset(),
            }
        }
        // The findings come with the specs; the diffs load with them.
        self.load(screen.repo, ctx);
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, screen: &Screen<'_>) {
        let page = self.build(cx, screen, area.width);
        self.page.render(frame, area, &page, cx.theme);
    }

    fn handle_key(&mut self, key: KeyEvent, screen: &Screen<'_>, ctx: &mut Ctx<'_>) -> Handled {
        let items = self.items(screen);
        let plain = !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
        match key.code {
            KeyCode::Enter => match self.page.current(&items) {
                Some(item) => self.activate(item, screen, ctx),
                None => return Handled::No,
            },
            KeyCode::Char('S') if plain => self.sign_off(screen, ctx),
            KeyCode::Char('y') if plain => ctx.copy(screen.in_repo("agentctl review")),
            _ => return Handled::from_bool(self.page.handle_key(key, &items)),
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

    fn handle_message(&mut self, message: Box<dyn Any + Send>, ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        let message = match message.downcast::<Loaded>() {
            Ok(loaded) => {
                if self.repo.as_deref() == Some(loaded.repo.as_str()) {
                    self.diff = Remote::from_result(loaded.result);
                }
                return None;
            }
            Err(other) => other,
        };
        match message.downcast::<Signed>() {
            Ok(signed) => {
                let (tone, words) = match &signed.result {
                    Ok(result) if result.status == "ok" => (Tone::Ok, signed_words(result)),
                    Ok(result) => (Tone::Error, signed_words(result)),
                    Err(error) => (Tone::Error, error.message.clone()),
                };
                ctx.toast(tone, words);
                ctx.changed(signed.repo.clone(), false);
                None
            }
            Err(other) => Some(other),
        }
    }

    fn hints(&self, screen: &Screen<'_>) -> Vec<Hint> {
        let verb = match self.page.current(&self.items(screen)) {
            Some(Item::SignOff) => Some("sign off"),
            Some(Item::Section(_)) => Some("show or hide diff"),
            Some(Item::Spec(_)) => Some("review it"),
            Some(Item::Dependency(..)) => Some("see its diff"),
            Some(Item::Command) => Some("copy"),
            None => None,
        };
        let mut hints: Vec<Hint> = verb.map(|verb| ("Enter", verb)).into_iter().collect();
        if can_sign_off(screen) {
            hints.push(("S", "sign off"));
        }
        hints
    }
}

impl ReviewPane {
    fn activate(&mut self, item: Item, screen: &Screen<'_>, ctx: &mut Ctx<'_>) {
        match item {
            Item::SignOff => self.sign_off(screen, ctx),
            Item::Section(id) => {
                let place = (screen.repo.to_string(), id);
                if !self.toggled.remove(&place) {
                    self.toggled.insert(place);
                }
            }
            Item::Spec(file) => ctx.navigate(full_route(Some(&file), Full::Review, None)),
            Item::Dependency(spec, key) => ctx.navigate(full_route(Some(&spec), Full::Review, Some(&key))),
            Item::Command => ctx.copy(screen.in_repo("agentctl review")),
        }
    }
}
