//! The left column: the workspace's repositories with a status dot each, the chosen one's specs
//! under it, the other checkouts behind one row, and the four screens at the bottom. Its cursor
//! names an entry, not a row, so it stays on the same entry when the list changes under it.

use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Paragraph};
use ratatui::Frame;

use crate::api::Repo;
use crate::app::{Route, ViewId};
use crate::status::SpecState;
use crate::store::Store;
use crate::text;
use crate::theme::Tone;
use crate::views::RenderCtx;

/// One row of the left column that Enter or a click opens.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SideEntry {
    /// A repository, by scan id.
    Repo(String),
    /// A spec of the chosen repository, by file.
    Spec(String),
    /// The checkouts without specs or a registry, opened or closed.
    Others,
    Screen(ViewId),
}

/// The left column's state between draws.
#[derive(Debug, Default)]
pub struct Side {
    /// Where the keys are; None: at the entry of the screen on show.
    pub cursor: Option<SideEntry>,
    pub others_open: bool,
    /// The first list row shown.
    offset: usize,
}

impl Side {
    /// The entry the keys are on: the cursor while it is listed, else the screen's entry.
    pub fn at(&self, store: &Store, route: &Route) -> SideEntry {
        let listed = entries(store, self);
        self.cursor.clone().filter(|cursor| listed.contains(cursor)).unwrap_or_else(|| current_entry(store, route))
    }

    /// Move `delta` entries, stopping at the ends.
    pub fn step(&mut self, store: &Store, route: &Route, delta: isize) {
        let listed = entries(store, self);
        let at = self.at(store, route);
        let index = listed.iter().position(|entry| *entry == at).unwrap_or(0) as isize;
        let last = listed.len() as isize - 1;
        if let Some(entry) = listed.get(index.saturating_add(delta).clamp(0, last.max(0)) as usize) {
            self.cursor = Some(entry.clone());
        }
    }
}

struct SpecRow {
    file: String,
    title: String,
    mark: (&'static str, Tone),
}

/// The chosen repository's specs: from its status, else from the specs while the status loads.
fn specs_of(store: &Store) -> Vec<SpecRow> {
    if let Some(status) = store.status() {
        return status.specs.iter().map(|spec| SpecRow { file: spec.file.clone(), title: spec.title.clone(), mark: spec.state.mark() }).collect();
    }
    let Some(payload) = store.current_specs().ready() else {
        return Vec::new();
    };
    payload.specs.iter().map(|spec| SpecRow { file: spec.file.clone(), title: if spec.title.is_empty() { spec.module_name.clone() } else { spec.title.clone() }, mark: SpecState::Unchecked.mark() }).collect()
}

/// Whether a repository is listed above the other checkouts.
fn above(store: &Store, repo: &Repo) -> bool {
    crate::ui::listed(repo) || repo.id == store.repo
}

/// Every entry, top to bottom.
pub fn entries(store: &Store, side: &Side) -> Vec<SideEntry> {
    let mut list = Vec::new();
    for repo in store.repos.iter().filter(|repo| above(store, repo)) {
        list.push(SideEntry::Repo(repo.id.clone()));
        if repo.id == store.repo {
            list.extend(specs_of(store).into_iter().map(|spec| SideEntry::Spec(spec.file)));
        }
    }
    let others: Vec<&Repo> = store.repos.iter().filter(|repo| !above(store, repo)).collect();
    if !others.is_empty() {
        list.push(SideEntry::Others);
        if side.others_open {
            list.extend(others.into_iter().map(|repo| SideEntry::Repo(repo.id.clone())));
        }
    }
    list.extend(ViewId::ALL.map(SideEntry::Screen));
    list
}

/// The entry for the screen on show: Home is the chosen repository, Spec its spec.
pub fn current_entry(store: &Store, route: &Route) -> SideEntry {
    match route.view {
        ViewId::Home => SideEntry::Repo(store.repo.clone()),
        ViewId::Spec => {
            let specs = specs_of(store);
            let named = route.param("spec").filter(|file| specs.iter().any(|spec| spec.file == *file));
            match named.map(str::to_string).or_else(|| specs.first().map(|spec| spec.file.clone())) {
                Some(file) => SideEntry::Spec(file),
                None => SideEntry::Screen(ViewId::Spec),
            }
        }
        view => SideEntry::Screen(view),
    }
}

/// Draw the column into `area`; the rows a click can open come back with their entries.
pub fn draw(frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, side: &mut Side, route: &Route) -> Vec<(Rect, SideEntry)> {
    let theme = cx.theme;
    let store = cx.store;
    frame.render_widget(Block::new().style(theme.card()), area);
    let width = usize::from(area.width);
    let here = current_entry(store, route);
    let cursor = cx.focused.then(|| side.at(store, route));
    let specs = specs_of(store);
    let style = |entry: &SideEntry, plain: Style| -> Style {
        if cursor.as_ref() == Some(entry) {
            theme.focused()
        } else if *entry == here && matches!(entry, SideEntry::Spec(_) | SideEntry::Screen(_)) {
            theme.selected()
        } else {
            plain
        }
    };
    // A row padded to the column, so that a highlight covers all of it.
    let row = |mut spans: Vec<Span<'static>>, base: Style| -> Line<'static> {
        let used: usize = spans.iter().map(|span| text::width(&span.content)).sum();
        spans.push(Span::styled(" ".repeat(width.saturating_sub(used)), base));
        Line::from(spans)
    };
    let all = entries(store, side);
    let list: Vec<(SideEntry, Line<'static>)> = all
        .iter()
        .filter(|entry| !matches!(entry, SideEntry::Screen(_)))
        .map(|entry| {
            let line = match entry {
                SideEntry::Repo(id) => {
                    let repo = store.repos.iter().find(|repo| repo.id == *id);
                    let picked = *id == store.repo;
                    let dot = repo.map(|repo| store.dot(repo)).unwrap_or(crate::status::RepoDot::None);
                    let (glyph, tone) = dot.mark();
                    let glyph = if dot == crate::status::RepoDot::Running { cx.spinner } else { glyph };
                    let name = repo.map(|repo| crate::ui::short_name(&repo.name)).unwrap_or(id);
                    let base = style(entry, if picked { theme.heading() } else { theme.text() });
                    let mark_style = if cursor.as_ref() == Some(entry) { base } else { theme.tone(tone) };
                    row(vec![Span::styled(if picked { "▌" } else { " " }, theme.tone(Tone::Accent)), Span::styled(format!("{glyph} "), mark_style), Span::styled(text::truncate(&text::clean(name), width.saturating_sub(3)), base)], base)
                }
                SideEntry::Spec(file) => {
                    let spec = specs.iter().find(|spec| spec.file == *file);
                    let (glyph, tone) = spec.map(|spec| spec.mark).unwrap_or_else(|| SpecState::Unchecked.mark());
                    let title = spec.map(|spec| spec.title.as_str()).unwrap_or(file);
                    let base = style(entry, theme.text());
                    let mark_style = if cursor.as_ref() == Some(entry) { base } else { theme.tone(tone) };
                    row(vec![Span::styled("   ", base), Span::styled(format!("{glyph} "), mark_style), Span::styled(text::truncate(&text::clean(title), width.saturating_sub(5)), base)], base)
                }
                _ => {
                    let count = store.repos.iter().filter(|repo| !above(store, repo)).count();
                    let words = if width < 24 { "Other" } else { "Other checkouts" };
                    let base = style(entry, theme.muted());
                    row(vec![Span::styled(format!(" {} {words} ({count})", if side.others_open { "▾" } else { "▸" }), base)], base)
                }
            };
            (entry.clone(), line)
        })
        .collect();

    // The four screens stay at the bottom, under a blank row.
    let screens = ViewId::ALL.len() as u16;
    let room = usize::from(area.height.saturating_sub(screens + 2));
    let anchor = cursor.clone().unwrap_or_else(|| here.clone());
    if let Some(index) = list.iter().position(|(entry, _)| *entry == anchor) {
        if index < side.offset {
            side.offset = index;
        } else if room > 0 && index >= side.offset + room {
            side.offset = index + 1 - room;
        }
    }
    side.offset = side.offset.min(list.len().saturating_sub(room));
    let (above_rows, below_rows) = (side.offset > 0, side.offset + room < list.len());
    let title = format!(" Repositories{}{}", if above_rows { " ↑" } else { "" }, if below_rows { " ↓" } else { "" });
    let at = |y: u16| Rect { x: area.x, y, width: area.width, height: 1 };
    let mut hits = Vec::new();
    if area.height > 0 {
        frame.render_widget(Paragraph::new(Line::styled(title, theme.muted())), at(area.y));
    }
    for (index, (entry, line)) in list.into_iter().skip(side.offset).take(room).enumerate() {
        let rect = at(area.y + 1 + index as u16);
        frame.render_widget(Paragraph::new(line), rect);
        hits.push((rect, entry));
    }
    let top = area.bottom().saturating_sub(screens);
    for (index, view) in ViewId::ALL.into_iter().enumerate() {
        let y = top + index as u16;
        if y <= area.y || y >= area.bottom() {
            continue;
        }
        let entry = SideEntry::Screen(view);
        let base = style(&entry, theme.text());
        let label = format!(" {} {}", view.key(), view.title());
        let mut spans = vec![Span::styled(label.clone(), base)];
        if let Some(setup) = store.setup.ready().filter(|_| view == ViewId::Setup) {
            let words = text::owned(&setup.label);
            let gap = width.saturating_sub(text::width(&label) + text::width(&words) + 1);
            if gap > 0 {
                spans.push(Span::styled(" ".repeat(gap), base));
                let muted = if cursor.as_ref() == Some(&entry) || entry == here { base } else { theme.muted() };
                spans.push(Span::styled(words, muted));
            }
        }
        frame.render_widget(Paragraph::new(row(spans, base)), at(y));
        hits.push((at(y), entry));
    }
    hits
}
