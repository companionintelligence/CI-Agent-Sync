//! The Coverage tab: the spec's stories against the tests that cite their rules, the checks in
//! the repository's registry with their last results, and the notes on its prototypes, edited
//! here ([`notes`](crate::views::spec::notes)). A terminal cannot show a prototype: each has the
//! address of its place in the web console, to open in a browser on this machine (copied, never
//! opened from here).

use std::any::Any;
use std::collections::BTreeSet;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEvent};
use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{ApiResult, LiterateSpec, Prototype, PrototypeNote, Prototypes, RegistryEntry};
use crate::status::TestLine;
use crate::store::Remote;
use crate::text;
use crate::theme::Tone;
use crate::views::spec::notes::{Notes, Place, NOTES_FILE};
use crate::views::spec::{citation, Pane, Screen};
use crate::views::{plural, Ctx, Handled, Hint, RenderCtx, ViewId};
use crate::widgets::page::{hanging, with_right, Page, PageBuilder, Selector};
use crate::widgets;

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
    /// A note on a prototype, by id.
    Note(String),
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
    /// The notes as edited here.
    pub(crate) notes: Notes,
}

/// The comment that cites the first rule no test cites, when there is one.
fn cite(screen: &Screen<'_>) -> Option<String> {
    if screen.citations_cut() {
        return None;
    }
    let spec = screen.spec()?;
    let rule = spec.stories.iter().flat_map(|story| story.rules.iter()).find(|rule| screen.rule_status(&rule.key).is_some_and(|status| status.cited_by.is_empty()))?;
    Some(citation(&spec.file, &rule.heading))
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
            let notes = self.working(screen.repo, data);
            for prototype in &data.prototypes {
                items.push(Item::Prototype(prototype.name.clone()));
                items.extend(notes.iter().filter(|note| note.prototype == prototype.name).map(|note| Item::Note(note.id.clone())));
            }
            items.extend(notes.iter().filter(|note| !data.prototypes.iter().any(|prototype| prototype.name == note.prototype)).map(|note| Item::Note(note.id.clone())));
        }
        items
    }

    /// The notes of `repo` as edited here, else as the file has them.
    fn working<'a>(&'a self, repo: &str, data: &'a Prototypes) -> &'a [PrototypeNote] {
        self.notes.of(repo).unwrap_or(&data.notes)
    }

    /// The chosen note, with its prototype's name.
    fn chosen_note(&self, screen: &Screen<'_>) -> Option<(Place, PrototypeNote)> {
        let Some(Item::Note(id)) = self.page.current(&self.items(screen)) else { return None };
        let note = self.working(screen.repo, self.data.ready()?).iter().find(|note| note.id == id)?.clone();
        Some(((screen.repo.to_string(), id), note))
    }

    /// Delete a note, choosing the one after it, else the one before.
    fn delete(&mut self, screen: &Screen<'_>, place: &Place) {
        let items = self.items(screen);
        let at = items.iter().position(|item| *item == Item::Note(place.1.clone()));
        self.notes.delete(place);
        let items = self.items(screen);
        if let Some(next) = at.and_then(|at| items.get(at.min(items.len().saturating_sub(1)))) {
            self.page.select(next.clone());
        }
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
        self.prototype_notes(&mut page, cx, screen, selected.as_ref());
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
                Some(_) if files.is_empty() => if screen.citations_cut() { "no test in the files read" } else { "no test yet" }.into(),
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
        if let Some(sub) = listed.filter(|_| screen.citations_cut()).and_then(|status| status.stories.sub.as_deref()) {
            page.indented(1, Line::styled(text::owned(sub), theme.muted()));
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

    fn prototype_notes(&self, page: &mut PageBuilder<Item>, cx: &RenderCtx<'_>, screen: &Screen<'_>, selected: Option<&Item>) {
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
        let unsaved = self.notes.counts(screen.repo);
        if unsaved.total() > 0 {
            page.indented(1, Line::styled(format!("! {} · Ctrl-S saves · u discards", unsaved.words()), theme.tone(Tone::Warn)));
        } else if self.notes.dirty(screen.repo) {
            page.indented(1, Line::styled("! A note has text that is not applied yet.", theme.tone(Tone::Warn)));
        }
        if let Some(issue) = &data.issue {
            page.text(widgets::error_lines(theme, issue));
        }
        if data.prototypes.is_empty() {
            page.indented(1, Line::styled(if data.folder { "No prototypes yet" } else { "No prototype/ folder" }, theme.text()));
            page.indented(1, Line::styled("The prototype skill writes one self-contained prototype/<flow>.html per question; Prototype notes shows them and collects notes on them.", theme.muted()));
        }
        let notes = self.working(screen.repo, data);
        for prototype in &data.prototypes {
            self.prototype(page, cx, screen, prototype, selected);
        }
        if data.skipped > 0 {
            page.indented(1, Line::styled(format!("{} file(s) in prototype/ were skipped (not HTML, or too large).", data.skipped), theme.muted()));
        }
        let listed = |name: &str| data.prototypes.iter().any(|prototype| prototype.name == name);
        let others: Vec<_> = notes.iter().filter(|note| !listed(&note.prototype)).collect();
        if !others.is_empty() {
            page.indented(1, Line::styled("Notes on other files", theme.muted()));
            for note in others {
                self.note(page, cx, screen.repo, note, true, selected);
            }
        }
        if !data.prototypes.is_empty() {
            page.indented(1, Line::styled("Click in the web console's frame to add a note.", theme.muted()));
            if !self.notes.dirty(screen.repo) && !notes.is_empty() {
                page.indented(1, Line::styled(format!("Saved in {NOTES_FILE}"), theme.muted()));
            }
        }
    }

    fn prototype(&self, page: &mut PageBuilder<Item>, cx: &RenderCtx<'_>, screen: &Screen<'_>, prototype: &Prototype, selected: Option<&Item>) {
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
        if let Some(data) = self.data.ready() {
            for note in self.working(screen.repo, data).iter().filter(|note| note.prototype == prototype.name) {
                self.note(page, cx, screen.repo, note, false, selected);
            }
        }
        page.blank();
    }

    /// One note: its status, comment and what was clicked; `named` says its prototype too.
    fn note(&self, page: &mut PageBuilder<Item>, cx: &RenderCtx<'_>, repo: &str, note: &PrototypeNote, named: bool, selected: Option<&Item>) {
        let theme = cx.theme;
        let width = page.width();
        let item = Item::Note(note.id.clone());
        let chosen = selected == Some(&item);
        let (status, tone) = if note.status == "done" { ("done", Tone::Ok) } else { ("open", Tone::Warn) };
        let head = vec![Span::raw("  "), Self::marker(cx, chosen), widgets::tone_pill(theme, tone, status), Span::raw(" ")];
        let comment = if named { format!("{}: {}", note.prototype, note.comment) } else { note.comment.clone() };
        let mut body = vec![Span::styled(text::owned(&comment), Self::chosen_style(cx, chosen, theme.text()))];
        if let Some(mark) = self.notes.mark(repo, &note.id) {
            body.push(Span::styled(format!("  {mark}"), theme.tone(Tone::Warn)));
        }
        let start = page.rows();
        page.laid(hanging(head, Line::from(body), width));
        if !note.text.is_empty() {
            page.indented(11, Line::styled(text::owned(&format!("on \"{}\"", note.text)), theme.muted()));
        }
        page.item(item, start);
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
            Some(Item::Note(_)) => {
                if let Some((_, note)) = self.chosen_note(screen) {
                    ctx.copy(note.comment);
                }
            }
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

    fn leave(&mut self) {
        self.notes.leave();
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, screen: &Screen<'_>) {
        if self.notes.editing() {
            self.notes.render(frame, area, cx);
            return;
        }
        let page = self.build(cx, screen, area.width);
        self.page.render(frame, area, &page, cx.theme);
    }

    fn handle_key(&mut self, key: KeyEvent, screen: &Screen<'_>, ctx: &mut Ctx<'_>) -> Handled {
        if self.notes.editing() {
            return self.notes.handle_key(key, ctx);
        }
        let list = self.items(screen);
        let plain = !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
        let note = self.chosen_note(screen);
        let prototype = match (&note, self.page.current(&list)) {
            (Some((_, note)), _) => Some(note.prototype.clone()),
            (None, Some(Item::Prototype(name))) => Some(name),
            _ => None,
        };
        match (key.code, note) {
            (KeyCode::Char('s'), _) if key.modifiers.contains(KeyModifiers::CONTROL) => self.notes.save(screen.repo, ctx),
            (KeyCode::Char('u'), _) if plain => self.notes.ask_discard(screen.repo, ctx),
            (KeyCode::Char('p'), _) if plain && prototype.is_some() => self.notes.copy_prompt(screen.repo, prototype.as_deref().unwrap_or_default(), ctx),
            (KeyCode::Enter, Some((place, _))) => self.notes.edit(place),
            (KeyCode::Char('e'), Some((place, _))) if plain => self.notes.edit(place),
            (KeyCode::Char('m'), Some((place, _))) if plain => self.notes.toggle_done(&place),
            (KeyCode::Char('x'), Some((place, _))) if plain => self.delete(screen, &place),
            (KeyCode::Enter, None) if !list.is_empty() => self.copy(screen, ctx),
            (KeyCode::Char('y'), _) if plain => self.copy(screen, ctx),
            _ => return Handled::from_bool(self.page.handle_key(key, &list)),
        }
        Handled::Yes
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _screen: &Screen<'_>, _ctx: &mut Ctx<'_>) -> Handled {
        if self.notes.editing() {
            return self.notes.handle_mouse(mouse);
        }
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

    fn handle_paste(&mut self, text: &str, _ctx: &mut Ctx<'_>) -> Handled {
        self.notes.paste(text)
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        let loaded = match message.downcast::<Loaded>() {
            Ok(loaded) => *loaded,
            Err(other) => return self.notes.handle_message(other, ctx),
        };
        // A late answer for another repository is dropped.
        if loaded.repo == self.repo {
            if let Ok(payload) = &loaded.result {
                self.notes.arrived(&loaded.repo, payload);
            }
            self.urls = loaded.urls;
            self.data = Remote::from_result(loaded.result);
        }
        None
    }

    fn editing(&self) -> bool {
        self.notes.editing()
    }

    fn unsaved(&self) -> Option<String> {
        self.notes.unsaved()
    }

    fn hints(&self, screen: &Screen<'_>) -> Vec<Hint> {
        if self.notes.editing() {
            return self.notes.hints();
        }
        let mut hints = match self.page.current(&self.items(screen)) {
            Some(Item::Prototype(_)) => vec![("Enter", "copy address"), ("p", "copy prompt")],
            Some(Item::Note(_)) => {
                let done = self.chosen_note(screen).is_some_and(|(_, note)| note.status == "done");
                vec![("Enter", "edit"), ("m", if done { "reopen" } else { "mark done" }), ("x", "delete")]
            }
            Some(_) => vec![("Enter", "copy")],
            None => Vec::new(),
        };
        if self.notes.dirty(screen.repo) {
            hints.splice(0..0, [("Ctrl-S", "save notes"), ("u", "discard")]);
        }
        hints
    }
}
