//! The Coverage tab: the spec's stories against the tests that cite their rules, the checks in
//! the repository's registry with their last results, and the notes on its prototypes. A
//! terminal cannot show a prototype: each has an address to open in a browser on this machine
//! (copied, never opened from here).

use std::any::Any;
use std::collections::BTreeSet;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEvent};
use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{ApiResult, LiterateSpec, Prototype, Prototypes, RegistryEntry};
use crate::status::TestLine;
use crate::store::Remote;
use crate::text;
use crate::theme::Tone;
use crate::views::spec::{Pane, Screen};
use crate::views::{plural, Ctx, Handled, Hint, RenderCtx, ViewId};
use crate::widgets::page::{hanging, with_right, Page, PageBuilder, Selector};
use crate::widgets::{self, pill};

/// From this width (as the page wraps) the stories and the registry are tables.
const WIDE: usize = 69;

/// What the arrows move among.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Item {
    /// The comment that cites the first rule no test cites.
    Cite,
    /// The command that writes a registry.
    Init,
    Prototype(String),
}

struct Loaded {
    repo: String,
    result: ApiResult<Prototypes>,
    /// Each prototype's address for a browser, by name.
    urls: Vec<(String, String)>,
}

#[derive(Default)]
pub struct CoverageTab {
    page: Selector<Item>,
    /// The repository and spec the selection belongs to.
    shown: Option<(String, Option<String>)>,
    /// The repository the prototypes were asked for.
    repo: String,
    data: Remote<Prototypes>,
    urls: Vec<(String, String)>,
}

/// The comment that cites the first rule no test cites, when there is one.
fn cite(screen: &Screen<'_>) -> Option<String> {
    let spec = screen.spec()?;
    let rule = spec.stories.iter().flat_map(|story| story.rules.iter()).find(|rule| screen.rule_status(&rule.key).is_some_and(|status| status.cited_by.is_empty()))?;
    Some(format!("// {}, \"{}\"", spec.file, rule.heading))
}

fn registry_missing(screen: &Screen<'_>) -> bool {
    let registry = &screen.payload.registry;
    !registry.present || registry.entries.is_empty()
}

impl CoverageTab {
    fn items(&self, screen: &Screen<'_>) -> Vec<Item> {
        let mut items = Vec::new();
        if cite(screen).is_some() {
            items.push(Item::Cite);
        }
        if registry_missing(screen) {
            items.push(Item::Init);
        }
        if let Some(data) = self.data.ready() {
            items.extend(data.prototypes.iter().map(|prototype| Item::Prototype(prototype.name.clone())));
        }
        items
    }

    fn url(&self, name: &str) -> Option<&str> {
        self.urls.iter().find(|(key, _)| key == name).map(|(_, url)| url.as_str())
    }

    fn load(&mut self, repo: &str, ctx: &mut Ctx<'_>) {
        if self.repo != repo {
            self.data = Remote::NotAsked;
            self.urls.clear();
            self.repo = repo.to_string();
        }
        let repo = repo.to_string();
        if ctx.spawn(ViewId::Spec, move |api| {
            let result = api.prototypes(&repo);
            let urls = result.as_ref().map(|data| data.prototypes.iter().map(|prototype| (prototype.name.clone(), api.prototype_url(&repo, &prototype.name))).collect()).unwrap_or_default();
            Loaded { repo, result, urls }
        }) && !matches!(self.data, Remote::Ready(_))
        {
            self.data = Remote::Loading;
        }
    }

    fn marker(cx: &RenderCtx<'_>, chosen: bool) -> Span<'static> {
        Span::styled(if chosen { "▶ " } else { "  " }, cx.theme.tone(Tone::Accent))
    }

    fn chosen_style(cx: &RenderCtx<'_>, chosen: bool, plain: Style) -> Style {
        match chosen {
            true if cx.focused => cx.theme.focused(),
            true => cx.theme.selected(),
            false => plain,
        }
    }

    fn build(&self, cx: &RenderCtx<'_>, screen: &Screen<'_>, area_width: u16) -> Page<Item> {
        let mut page = PageBuilder::new(area_width);
        let selected = self.page.current(&self.items(screen));
        if let Some(spec) = screen.spec() {
            self.stories(&mut page, cx, screen, spec, selected.as_ref());
            page.blank();
        }
        self.registry(&mut page, cx, screen, selected.as_ref());
        page.blank();
        self.notes(&mut page, cx, screen, selected.as_ref());
        page.finish()
    }

    fn stories(&self, page: &mut PageBuilder<Item>, cx: &RenderCtx<'_>, screen: &Screen<'_>, spec: &LiterateSpec, selected: Option<&Item>) {
        let theme = cx.theme;
        let width = page.width();
        let listed = screen.entry.and_then(|entry| entry.status);
        let count = listed.map(|status| format!("{} of {} tested", status.stories.tested, status.stories.total)).unwrap_or_default();
        page.laid(with_right(1, Line::styled("Stories and tests", theme.heading()), Line::styled(count, theme.muted()), width));
        if spec.stories.is_empty() {
            page.indented(1, Line::styled("No stories yet.", theme.muted()));
        }
        let names: Vec<String> = spec.stories.iter().map(|story| text::clean(story.title.strip_prefix("Story:").unwrap_or(&story.title).trim()).into_owned()).collect();
        let column = names.iter().map(|name| text::width(name)).max().unwrap_or(0).min(34);
        for (story, name) in spec.stories.iter().zip(names) {
            let tested = listed.and_then(|status| status.story_status.iter().find(|item| item.line == story.line)).is_some_and(|item| item.tested);
            let files: BTreeSet<&str> = story.rules.iter().filter_map(|rule| screen.rule_status(&rule.key)).flat_map(|status| status.cited_by.iter().map(String::as_str)).collect();
            let cited = match listed {
                None => String::new(),
                Some(_) if files.is_empty() => "no test yet".into(),
                Some(_) => format!("cited by {}", files.into_iter().collect::<Vec<_>>().join(", ")),
            };
            let (mark, tone) = if tested { ("✓", Tone::Ok) } else { ("○", Tone::Muted) };
            let head = vec![Span::raw(" "), Span::styled(format!("{mark} "), theme.tone(tone))];
            let rules = plural(story.rules.len(), "rule", "rules");
            if width >= WIDE {
                let mut head = head;
                head.push(Span::styled(crate::ui::pad(&text::truncate(&name, column), column), theme.text()));
                head.push(Span::styled(format!("   {rules:<9}"), theme.muted()));
                page.laid(hanging(head, Line::styled(text::owned(&cited), theme.muted()), width));
            } else {
                page.laid(hanging(head, Line::styled(name, theme.text()), width));
                page.indented(3, Line::styled(text::owned(&[rules, cited].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" · ")), theme.muted()));
            }
        }
        if let Some(comment) = cite(screen) {
            page.indented(1, Line::styled("To cite a rule, put this comment in the test that checks it:", theme.muted()));
            let chosen = selected == Some(&Item::Cite);
            let start = page.rows();
            page.laid(hanging(vec![Self::marker(cx, chosen)], Line::styled(text::owned(&comment), theme.code()), width));
            page.item(Item::Cite, start);
        }
    }

    fn registry(&self, page: &mut PageBuilder<Item>, cx: &RenderCtx<'_>, screen: &Screen<'_>, selected: Option<&Item>) {
        let theme = cx.theme;
        let width = page.width();
        let payload = screen.payload;
        let registry = &payload.registry;
        let count = if registry.present { format!(".agent-configs/specs.toml · {}", plural(registry.entries.len(), "entry", "entries")) } else { "No spec registry".into() };
        page.laid(with_right(1, Line::styled("Checks in the registry", theme.heading()), Line::styled(count, theme.muted()), width));
        let config = &payload.config;
        page.indented(1, Line::styled(text::owned(&format!("Specs in {}/ · mode {} ({})", config.spec_dir, config.mode, config.source)), theme.muted()));
        for issue in &registry.issues {
            let words = issue.as_str().map(str::to_string).unwrap_or_else(|| issue.to_string());
            page.laid(hanging(vec![Span::styled(" ✗ ", theme.tone(Tone::Error))], Line::styled(text::owned(&words), theme.text()), width));
        }
        if registry_missing(screen) {
            page.indented(1, Line::styled("A registry lists what the repository checks and which gate each entry holds.", theme.muted()));
            let chosen = selected == Some(&Item::Init);
            let start = page.rows();
            page.laid(hanging(vec![Self::marker(cx, chosen)], Line::styled(text::owned(&screen.in_repo("agentctl spec init --apply")), theme.code()), width));
            page.item(Item::Init, start);
            return;
        }
        let lines: &[TestLine] = screen.status.and_then(|status| status.check.tests.as_ref()).map(|tests| tests.lines.as_slice()).unwrap_or_default();
        let result = |entry: &RegistryEntry| -> Vec<Span<'static>> {
            match lines.iter().find(|line| line.id == format!("spec.{}", entry.id)) {
                Some(line) => {
                    let (mark, tone) = line.status.mark();
                    let detail = if line.detail.is_empty() { String::new() } else { format!("  {}", text::clean(&line.detail)) };
                    vec![Span::styled(format!("{mark} {}", line.status.word()), theme.tone(tone)), Span::styled(detail, theme.muted())]
                }
                None => vec![Span::styled("No result", theme.muted())],
            }
        };
        if width >= WIDE {
            let column = |title: &str, value: fn(&RegistryEntry) -> &str, cap: usize| registry.entries.iter().map(|entry| text::width(&text::clean(value(entry)))).max().unwrap_or(0).max(title.len()).min(cap) + 2;
            let widths = [column("Id", |entry| &entry.id, 22), column("Kind", |entry| &entry.kind, 14), column("Tool", |entry| &entry.tool, 10), column("Status", |entry| &entry.status, 12), column("Gate", |entry| &entry.gate, 10)];
            let cell = |value: &str, width: usize| crate::ui::pad(&text::truncate(&text::clean(value), width - 2), width);
            let header: String = ["Id", "Kind", "Tool", "Status", "Gate"].iter().zip(widths).map(|(title, width)| cell(title, width)).collect();
            page.laid(hanging(vec![Span::styled(format!(" {header}"), theme.muted())], Line::styled("Last result", theme.muted()), width));
            for entry in &registry.entries {
                let values = [&entry.id, &entry.kind, &entry.tool, &entry.status, &entry.gate];
                let mut head = vec![Span::raw(" ")];
                head.extend(values.iter().zip(widths).enumerate().map(|(index, (value, width))| Span::styled(cell(value, width), if index == 0 { theme.heading() } else { theme.text() })));
                page.laid(hanging(head, Line::from(result(entry)), width));
                if !entry.title.is_empty() {
                    page.indented(3, Line::styled(text::owned(&entry.title), theme.muted()));
                }
            }
        } else {
            for entry in &registry.entries {
                page.indented(1, Line::styled(text::owned(&entry.id), theme.heading()));
                page.indented(3, Line::styled(text::owned(&entry.title), theme.text()));
                page.indented(3, Line::styled(text::owned(&format!("{} · {} · {} · gate {}", entry.kind, entry.tool, entry.status, entry.gate)), theme.muted()));
                page.indented(3, Line::from(result(entry)));
            }
        }
        if !lines.is_empty() && screen.status.and_then(|status| status.check.tests.as_ref()).is_some_and(|tests| tests.stale) {
            page.indented(1, Line::styled("The last results are from a run before the specs changed.", theme.muted()));
        }
    }

    fn notes(&self, page: &mut PageBuilder<Item>, cx: &RenderCtx<'_>, screen: &Screen<'_>, selected: Option<&Item>) {
        let theme = cx.theme;
        let width = page.width();
        let counts = screen.status.map(|status| format!("{} open · {} done", status.counts.notes.open, status.counts.notes.done)).unwrap_or_default();
        page.laid(with_right(1, Line::styled("Prototype notes", theme.heading()), Line::styled(counts, theme.muted()), width));
        let data = match &self.data {
            Remote::Ready(data) => data,
            Remote::Failed(error) => {
                page.indented(1, Line::styled(format!("✗ The prototypes did not load: {}", text::clean(&error.message)), theme.tone(Tone::Error)));
                page.indented(1, Line::styled("r tries again.", theme.muted()));
                return;
            }
            Remote::Loading | Remote::NotAsked => {
                page.indented(1, Line::styled("Loading…", theme.muted()));
                return;
            }
        };
        if let Some(issue) = &data.issue {
            page.text(widgets::error_lines(theme, issue));
        }
        if data.prototypes.is_empty() {
            page.indented(1, Line::styled(if data.folder { "No prototypes yet" } else { "No prototype/ folder" }, theme.text()));
            page.indented(1, Line::styled("The prototype skill writes one self-contained prototype/<flow>.html per question; Prototype notes shows them and collects notes on them.", theme.muted()));
        }
        for prototype in &data.prototypes {
            self.prototype(page, cx, data, prototype, selected);
        }
        if data.skipped > 0 {
            page.indented(1, Line::styled(format!("{} file(s) in prototype/ were skipped (not HTML, or too large).", data.skipped), theme.muted()));
        }
        let listed = |name: &str| data.prototypes.iter().any(|prototype| prototype.name == name);
        let others: Vec<_> = data.notes.iter().filter(|note| !listed(&note.prototype)).collect();
        if !others.is_empty() {
            page.indented(1, Line::styled("Notes on other files", theme.muted()));
            for note in others {
                page.laid(hanging(vec![Span::raw("   "), pill(theme, &note.status), Span::raw(" ")], Line::styled(text::owned(&format!("{}: {}", note.prototype, note.comment)), theme.text()), width));
            }
        }
    }

    fn prototype(&self, page: &mut PageBuilder<Item>, cx: &RenderCtx<'_>, data: &Prototypes, prototype: &Prototype, selected: Option<&Item>) {
        let theme = cx.theme;
        let width = page.width();
        let item = Item::Prototype(prototype.name.clone());
        let chosen = selected == Some(&item);
        let start = page.rows();
        let title = prototype.title.clone().unwrap_or_else(|| prototype.name.clone());
        page.laid(hanging(vec![Self::marker(cx, chosen)], Line::from(vec![Span::styled(text::owned(&title), Self::chosen_style(cx, chosen, theme.heading())), Span::styled(format!("  {}", text::clean(&prototype.file)), theme.muted())]), width));
        if let Some(question) = &prototype.question {
            page.indented(4, widgets::kv(theme, "Question", question));
        }
        if let Some(url) = self.url(&prototype.name) {
            page.indented(4, widgets::kv(theme, "Open in a browser", url));
        }
        page.item(item, start);
        for note in data.notes.iter().filter(|note| note.prototype == prototype.name) {
            let status = if note.status == "done" { "done" } else { "open" };
            let tone = if status == "done" { Tone::Ok } else { Tone::Warn };
            page.laid(hanging(vec![Span::raw("    "), Span::styled(format!("{status} "), theme.pill(tone))], Line::styled(text::owned(&note.comment), theme.text()), width));
            if !note.text.is_empty() {
                page.indented(9, Line::styled(text::owned(&format!("on \"{}\"", note.text)), theme.muted()));
            }
        }
        page.blank();
    }

    fn copy(&self, screen: &Screen<'_>, ctx: &mut Ctx<'_>) {
        match self.page.current(&self.items(screen)) {
            Some(Item::Cite) => {
                if let Some(comment) = cite(screen) {
                    ctx.copy(comment);
                }
            }
            Some(Item::Init) => ctx.copy(screen.in_repo("agentctl spec init --apply")),
            Some(Item::Prototype(name)) => match self.url(&name) {
                Some(url) => ctx.copy(url.to_string()),
                None => ctx.toast(Tone::Info, "The address is not known yet."),
            },
            None => ctx.copy(screen.in_repo("agentctl spec check")),
        }
    }
}

impl Pane for CoverageTab {
    fn enter(&mut self, screen: &Screen<'_>, arriving: bool, ctx: &mut Ctx<'_>) {
        let shown = (screen.repo.to_string(), screen.file().map(str::to_string));
        if self.shown.as_ref() != Some(&shown) {
            self.page.reset();
            self.shown = Some(shown);
        }
        if let Some(name) = screen.params.proto.as_ref().filter(|_| arriving) {
            self.page.select(Item::Prototype(name.clone()));
            self.page.reveal(Item::Prototype(name.clone()));
        }
        self.load(screen.repo, ctx);
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, screen: &Screen<'_>) {
        let page = self.build(cx, screen, area.width);
        self.page.render(frame, area, &page, cx.theme);
    }

    fn handle_key(&mut self, key: KeyEvent, screen: &Screen<'_>, ctx: &mut Ctx<'_>) -> Handled {
        let list = self.items(screen);
        let plain = !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
        match key.code {
            KeyCode::Enter if !list.is_empty() => self.copy(screen, ctx),
            KeyCode::Char('y') if plain => self.copy(screen, ctx),
            _ => return Handled::from_bool(self.page.handle_key(key, &list)),
        }
        Handled::Yes
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _screen: &Screen<'_>, _ctx: &mut Ctx<'_>) -> Handled {
        if self.page.wheel(mouse) {
            return Handled::Yes;
        }
        match self.page.click(mouse) {
            Some(item) => {
                self.page.select(item);
                Handled::Yes
            }
            None => Handled::No,
        }
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, _ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        let loaded = match message.downcast::<Loaded>() {
            Ok(loaded) => *loaded,
            Err(other) => return Some(other),
        };
        // A late answer for another repository is dropped.
        if loaded.repo == self.repo {
            self.urls = loaded.urls;
            self.data = Remote::from_result(loaded.result);
        }
        None
    }

    fn hints(&self, screen: &Screen<'_>) -> Vec<Hint> {
        match self.page.current(&self.items(screen)) {
            Some(Item::Prototype(_)) => vec![("Enter", "copy address")],
            Some(_) => vec![("Enter", "copy")],
            None => Vec::new(),
        }
    }
}
