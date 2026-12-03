//! Drawing: the chrome (top bar, sidebar, footer), the open view inside it, the overlays and
//! toasts on top, and the starting and error screens.
//!
//! Everything fits 80x24; a larger terminal gets a wider sidebar and larger panels, and a
//! narrow one drops the sidebar (the number keys and the palette still reach every view).
//! Long text wraps or scrolls; where something cannot fit, the screen says so (`…`, a
//! scrollbar, "? more keys") instead of cutting it off without a sign.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use ratatui::layout::{Constraint, Layout, Margin, Rect};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Clear, Paragraph};
use ratatui::Frame;

use crate::api::{Catalog, Repo, StageRun};
use crate::app::{App, Failure, Focus, Hit, Overlay, Phase, ViewId};
use crate::live::LiveState;
use crate::store::{pipeline_headline, JobStatus, Store};
use crate::text;
use crate::theme::{status_tone, tone_glyph, Theme, Tone};
use crate::views::{Hint, RenderCtx};
use crate::widgets::{self, ScrollView};

/// Braille spinner frames, one per tick (a quarter second).
pub const SPINNER: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/// The smallest terminal the console draws in.
pub const MIN_WIDTH: u16 = 40;
pub const MIN_HEIGHT: u16 = 12;

/// The console's own keys, for the footer.
pub const GLOBAL_HINTS: [Hint; 7] = [("?", "help"), ("/", "jump"), ("r", "refresh"), ("c", "check"), ("a", "activity"), ("w", "repo"), ("q", "quit")];

pub fn spinner(ticks: u64) -> &'static str {
    SPINNER[(ticks % SPINNER.len() as u64) as usize]
}

/// Draw the whole screen for the app's state.
pub fn draw(app: &mut App, frame: &mut Frame<'_>) {
    let area = frame.area();
    app.hits.clear();
    frame.render_widget(Block::new().style(app.theme.base()), area);
    if area.width < MIN_WIDTH || area.height < MIN_HEIGHT {
        let lines = vec![Line::styled(format!("Make the terminal at least {MIN_WIDTH} columns by {MIN_HEIGHT} rows; it is {} by {}.", area.width, area.height), app.theme.text()), Line::styled("q quits.", app.theme.muted())];
        frame.render_widget(Paragraph::new(wrap_all(&lines, area.width as usize)), area);
        return;
    }
    let phase = app.phase.clone();
    match phase {
        Phase::Starting(message) => starting_screen(app, frame, area, &message),
        Phase::Failed(failure) => failed_screen(app, frame, area, &failure),
        Phase::Ready => ready_screen(app, frame, area),
    }
}

/// Lines wrapped to `width` (styles kept).
pub fn wrap_all(lines: &[Line<'_>], width: usize) -> Vec<Line<'static>> {
    lines.iter().flat_map(|line| text::wrap_line(line, width)).collect()
}

/// `text` cut at the start to `max` columns, for paths: `…/ci/CI-Agent-Sync`.
pub fn truncate_start(value: &str, max: usize) -> String {
    if text::width(value) <= max {
        return value.to_string();
    }
    if max == 0 {
        return String::new();
    }
    let mut kept: Vec<char> = Vec::new();
    let mut used = 1;
    for c in value.chars().rev() {
        let width = text::width(c.encode_utf8(&mut [0; 4]));
        if used + width > max {
            break;
        }
        used += width;
        kept.push(c);
    }
    kept.reverse();
    format!("…{}", kept.into_iter().collect::<String>())
}

/// `text` padded with spaces to `width` columns.
fn pad(value: &str, width: usize) -> String {
    let used = text::width(value);
    format!("{value}{}", " ".repeat(width.saturating_sub(used)))
}

// ---- starting and failing ------------------------------------------------------------------

fn starting_screen(app: &App, frame: &mut Frame<'_>, area: Rect, message: &str) {
    let theme = &app.theme;
    let lines = vec![
        Line::styled("CI Agent Sync", theme.heading()),
        Line::styled("The agent-atlas console, in a terminal", theme.muted()),
        Line::default(),
        Line::from(vec![Span::styled(format!("{} ", spinner(app.ticks)), theme.tone(Tone::Info)), Span::styled(text::owned(message), theme.text())]),
        Line::default(),
        widgets::hint_line(theme, &[("q", "quit")]),
    ];
    let width = area.width.saturating_sub(4).min(64);
    let lines = wrap_all(&lines, width.saturating_sub(4) as usize);
    let rect = widgets::centered(area, width, lines.len() as u16 + 2);
    let block = Block::bordered().border_type(BorderType::Rounded).border_style(theme.border()).style(theme.popover());
    frame.render_widget(Paragraph::new(lines).block(block.padding(ratatui::widgets::Padding::horizontal(1))), rect);
}

/// The message, then as much of the console's last output as fits (the newest lines).
pub fn failure_lines(theme: &Theme, failure: &Failure, width: usize, rows: usize) -> Vec<Line<'static>> {
    let mut lines = wrap_all(&widgets::error_lines(theme, &failure.message), width);
    let output: Vec<&str> = failure.output.lines().collect();
    if !output.is_empty() && lines.len() + 3 < rows {
        lines.push(Line::default());
        lines.push(Line::styled("THE CONSOLE'S LAST OUTPUT", theme.kicker()));
        let wrapped: Vec<Line<'static>> = output.iter().flat_map(|line| text::wrap_line(&Line::styled(text::owned(line), theme.code()), width)).collect();
        let room = rows - lines.len();
        if wrapped.len() > room {
            let skip = wrapped.len() - room + 1;
            lines.push(Line::styled(format!("… {skip} earlier row(s) not shown"), theme.muted()));
            lines.extend(wrapped.into_iter().skip(skip));
        } else {
            lines.extend(wrapped);
        }
    }
    lines
}

fn failed_screen(app: &App, frame: &mut Frame<'_>, area: Rect, failure: &Failure) {
    let theme = &app.theme;
    let rect = widgets::centered(area, area.width.saturating_sub(2).min(100), area.height.saturating_sub(2));
    let block = Block::bordered().border_type(BorderType::Rounded).border_style(theme.tone(Tone::Error)).style(theme.popover()).title(Span::styled(" ✗ The console could not start ", theme.heading()));
    let inner = block.inner(rect).inner(Margin { horizontal: 1, vertical: 0 });
    frame.render_widget(block, rect);
    let [body, _, keys] = Layout::vertical([Constraint::Min(1), Constraint::Length(1), Constraint::Length(1)]).areas(inner);
    frame.render_widget(Paragraph::new(failure_lines(theme, failure, body.width as usize, body.height as usize)), body);
    frame.render_widget(Paragraph::new(widgets::hint_line(theme, &[("r", "try again"), ("q", "quit")])), keys);
}

// ---- the chrome ----------------------------------------------------------------------------

/// The sidebar's width for a terminal width: none below 60 columns.
pub fn sidebar_width(width: u16) -> u16 {
    match width {
        0..=59 => 0,
        60..=99 => 20,
        100..=139 => 24,
        _ => 28,
    }
}

fn ready_screen(app: &mut App, frame: &mut Frame<'_>, area: Rect) {
    let [top, body, foot] = Layout::vertical([Constraint::Length(1), Constraint::Min(1), Constraint::Length(1)]).areas(area);
    let [side, main] = Layout::horizontal([Constraint::Length(sidebar_width(area.width)), Constraint::Min(1)]).areas(body);
    top_bar(app, frame, top);
    if side.width > 0 {
        sidebar(app, frame, side);
    }
    main_view(app, frame, main);
    footer(app, frame, foot);
    overlays(app, frame, area, body);
    let toast_area = Rect { x: main.x, y: main.y, width: main.width.saturating_sub(1), height: main.height.saturating_sub(1) };
    let theme = app.theme;
    app.toasts.render(frame, toast_area, &theme);
}

fn main_view(app: &mut App, frame: &mut Frame<'_>, area: Rect) {
    let focused = app.focus == Focus::Main && app.overlays.is_empty();
    let view = app.route.view;
    let theme = app.theme;
    let mut title = vec![Span::styled(format!(" {} ", view.title()), theme.heading())];
    if text::width(view.title()) + text::width(view.hint()) + 8 <= area.width as usize {
        title.push(Span::styled(format!("· {} ", view.hint()), theme.muted()));
    }
    let block = Block::bordered().border_type(BorderType::Rounded).border_style(if focused { theme.border_focused() } else { theme.border() }).title(Line::from(title));
    let inner = block.inner(area).inner(Margin { horizontal: 1, vertical: 0 });
    frame.render_widget(block, area);
    app.main_area = area;
    let cx = RenderCtx { store: &app.store, theme: &app.theme, focused, now: Instant::now(), spinner: spinner(app.ticks) };
    app.views[view.index()].render(frame, inner, &cx);
}

/// One chip in the top bar: its spans and what a click on it does.
struct Chip {
    spans: Vec<Span<'static>>,
    hit: Hit,
}

impl Chip {
    fn width(&self) -> usize {
        self.spans.iter().map(|span| text::width(&span.content)).sum()
    }
}

/// The ten stages of the last run as glyphs (`✓`, `!`, `✗`, `·` not run), as the web
/// console's pipeline dots.
pub fn stage_dots(theme: &Theme, catalog: Option<&Catalog>, run: Option<&StageRun>) -> Vec<Span<'static>> {
    let Some(catalog) = catalog else {
        return Vec::new();
    };
    catalog
        .stages
        .iter()
        .map(|stage| match run.and_then(|run| run.stages.iter().find(|outcome| outcome.stage == stage.id)) {
            Some(outcome) => {
                let tone = status_tone(&outcome.status);
                Span::styled(tone_glyph(tone), theme.tone(tone))
            }
            None => Span::styled("·", theme.muted()),
        })
        .collect()
}

fn top_bar(app: &mut App, frame: &mut Frame<'_>, area: Rect) {
    let theme = app.theme;
    frame.render_widget(Block::new().style(theme.card()), area);
    let store = &app.store;
    let spin = spinner(app.ticks);
    let running = store.running.has(&store.repo);
    let run = store.current_run().map(|saved| &saved.run);
    let (headline, tone) = pipeline_headline(store.catalog.as_ref(), run, running);
    let headline = if running { format!("{spin} {headline}") } else { headline };
    let dots = stage_dots(&theme, store.catalog.as_ref(), run);
    let mut full_pill = dots.clone();
    full_pill.push(Span::styled(format!(" {headline}"), theme.tone(tone)));
    let compact_pill = vec![Span::styled("Check: ", theme.muted()), Span::styled(headline.clone(), theme.tone(tone))];
    let review = store.review_count().map(|count| {
        let tone = if count > 0 { Tone::Warn } else { Tone::Ok };
        Chip { spans: vec![Span::styled(format!("{} Review {count}", tone_glyph(tone)), theme.pill(tone))], hit: Hit::Review }
    });
    let running_jobs = store.running_jobs();
    let activity = if running_jobs > 0 {
        format!("{spin} Activity {running_jobs}")
    } else if store.jobs.is_empty() {
        "Activity".to_string()
    } else {
        format!("Activity {}", store.jobs.len())
    };
    let activity = Chip { spans: vec![Span::styled(activity, theme.text())], hit: Hit::Activity };
    let run_chip = Chip { spans: vec![Span::styled(if running { format!("{spin} Running…") } else { "Run check (c)".to_string() }, theme.accent_fill())], hit: Hit::RunCheck };

    let repo = store.current_repo().map(|repo| repo.name.clone()).unwrap_or_else(|| "CI Agent Sync".into());
    let crumbs_full = text::width(&repo) + 3 + text::width(app.route.view.title());
    let crumbs_min = crumbs_full.min(16);
    let budget = (area.width as usize).saturating_sub(2);
    let fits = |chips: &[&Chip]| chips.iter().map(|chip| chip.width()).sum::<usize>() + chips.len() + crumbs_min <= budget;
    let pill_full = Chip { spans: full_pill, hit: Hit::Pill };
    let pill_compact = Chip { spans: compact_pill, hit: Hit::Pill };
    // Wide to narrow: the dots go first, then the Review chip, Activity and the run button.
    let mut options: Vec<Vec<&Chip>> = Vec::new();
    if !dots.is_empty() {
        options.push([Some(&pill_full), review.as_ref(), Some(&activity), Some(&run_chip)].into_iter().flatten().collect());
    }
    options.push([Some(&pill_compact), review.as_ref(), Some(&activity), Some(&run_chip)].into_iter().flatten().collect());
    options.push(vec![&pill_compact, &activity, &run_chip]);
    options.push(vec![&pill_compact, &run_chip]);
    options.push(vec![&pill_compact]);
    let chosen = options.iter().find(|chips| fits(chips)).cloned().unwrap_or_default();

    let chips_width: usize = chosen.iter().map(|chip| chip.width()).sum::<usize>() + chosen.len();
    let crumbs_width = budget.saturating_sub(chips_width);
    let crumbs = Line::from(vec![Span::styled(text::truncate(&text::clean(&repo), crumbs_width.saturating_sub(3 + text::width(app.route.view.title())).max(4)), theme.heading()), Span::styled(" / ", theme.muted()), Span::styled(app.route.view.title(), theme.text())]);
    frame.render_widget(Paragraph::new(crumbs), Rect { x: area.x + 1, y: area.y, width: crumbs_width as u16, height: 1 });

    let mut x = area.right().saturating_sub(1 + chips_width as u16);
    let mut hits = Vec::new();
    for chip in chosen {
        let width = chip.width() as u16;
        let rect = Rect { x: x + 1, y: area.y, width, height: 1 };
        frame.render_widget(Paragraph::new(Line::from(chip.spans.clone())), rect);
        hits.push((rect, chip.hit));
        x += width + 1;
    }
    app.hits.extend(hits);
}

fn sidebar(app: &mut App, frame: &mut Frame<'_>, area: Rect) {
    let theme = app.theme;
    let block = Block::new().borders(Borders::RIGHT).border_style(theme.border()).style(theme.card());
    let inner = block.inner(area);
    frame.render_widget(block, area);
    let inner = Rect { x: inner.x + 1, width: inner.width.saturating_sub(1), ..inner };
    let width = inner.width as usize;
    let focused = app.focus == Focus::Sidebar && app.overlays.is_empty();
    let store = &app.store;

    // (line, click target, can be left out when the sidebar is short)
    let mut rows: Vec<(Line<'static>, Option<Hit>, bool)> = Vec::new();
    rows.push((Line::styled("CI Agent Sync", theme.heading()), None, true));
    rows.push((Line::styled("WORKSPACE", theme.kicker()), None, true));
    let repo_name = store.current_repo().map(|repo| repo.name.clone()).unwrap_or_else(|| store.repo.clone());
    let style = if focused && app.nav_cursor == 0 { theme.focused() } else { theme.text() };
    rows.push((Line::styled(pad(&format!("▾ {}", text::truncate(&text::clean(&repo_name), width.saturating_sub(2))), width), style), Some(Hit::RepoPicker), false));
    let display = store.current_repo().map(|repo| repo.display.clone()).unwrap_or_else(|| store.workspace_root.clone());
    rows.push((Line::styled(truncate_start(&text::clean(&display), width), theme.muted()), Some(Hit::RepoPicker), true));
    let mut group = "";
    for view in ViewId::ALL {
        if view.group() != group {
            group = view.group();
            rows.push((Line::styled(group.to_uppercase(), theme.kicker()), None, false));
        }
        let active = view == app.route.view;
        let cursor = focused && app.nav_cursor == view.index() + 1;
        let style = if cursor { theme.focused() } else if active { theme.selected() } else { theme.text() };
        let marker = if active { '›' } else { ' ' };
        let label = format!("{marker}{} {}", view.key(), text::truncate(view.title(), width.saturating_sub(4)));
        rows.push((Line::styled(pad(&label, width), style), Some(Hit::Nav(view)), false));
    }

    let live = store.live;
    let live_tone = match live {
        LiveState::Live => Tone::Ok,
        LiveState::Connecting => Tone::Info,
        LiveState::Offline => Tone::Warn,
    };
    let mut foot: Vec<(Line<'static>, Option<Hit>)> = vec![
        (Line::from(vec![Span::styled(format!("{} ", tone_glyph(live_tone)), theme.tone(live_tone)), Span::styled(format!("Loopback · {}", live.word()), theme.text())]), None),
        (Line::from(vec![Span::styled("/", theme.key()), Span::styled(" jump or copy", theme.muted())]), Some(Hit::Palette)),
    ];
    if let Some(runtime) = &store.runtime {
        foot.push((Line::styled(text::truncate(&format!("v{} · Node {}", text::clean(&runtime.version), text::clean(&runtime.node)), width), theme.muted()), None));
    }

    let height = inner.height as usize;
    let essential = rows.iter().filter(|(_, _, optional)| !optional).count();
    let mut optional_room = height.saturating_sub(essential + foot.len() + 1);
    let mut kept: Vec<(Line<'static>, Option<Hit>)> = Vec::new();
    for (line, hit, optional) in rows {
        if optional {
            if optional_room == 0 {
                continue;
            }
            optional_room -= 1;
        }
        kept.push((line, hit));
    }
    let show_foot = kept.len() + foot.len() < height;
    let mut hits = Vec::new();
    for (index, (line, hit)) in kept.into_iter().enumerate().take(height) {
        let rect = Rect { x: inner.x, y: inner.y + index as u16, width: inner.width, height: 1 };
        frame.render_widget(Paragraph::new(line), rect);
        if let Some(hit) = hit {
            hits.push((Rect { x: area.x, width: area.width, ..rect }, hit));
        }
    }
    if show_foot {
        let top = inner.bottom() - foot.len() as u16;
        for (index, (line, hit)) in foot.into_iter().enumerate() {
            let rect = Rect { x: inner.x, y: top + index as u16, width: inner.width, height: 1 };
            frame.render_widget(Paragraph::new(line), rect);
            if let Some(hit) = hit {
                hits.push((rect, hit));
            }
        }
    }
    app.hits.extend(hits);
}

/// Hints in order while they fit `width`; when some do not, the last place goes to
/// `? more keys`, so a cut is never silent.
pub fn fit_hints(theme: &Theme, hints: &[Hint], width: usize) -> Line<'static> {
    let cost = |hint: &Hint| text::width(hint.0) + 1 + text::width(hint.1);
    let total: usize = hints.iter().map(cost).sum::<usize>() + 2 * hints.len().saturating_sub(1);
    if total <= width {
        return widgets::hint_line(theme, hints);
    }
    let more: Hint = ("?", "more keys");
    let mut chosen: Vec<Hint> = Vec::new();
    let mut used = cost(&more);
    for hint in hints.iter().filter(|hint| hint.0 != "?") {
        let add = cost(hint) + 2;
        if used + add > width {
            break;
        }
        used += add;
        chosen.push(*hint);
    }
    chosen.push(more);
    widgets::hint_line(theme, &chosen)
}

/// The footer's hints: the top overlay's keys, or the focused part's and the console's.
pub fn footer_hints(app: &App) -> Vec<Hint> {
    if let Some(top) = app.overlays.last() {
        return match top {
            Overlay::Confirm(_) => vec![("y", "confirm"), ("n/Esc", "cancel"), ("Tab", "switch button"), ("↑↓", "scroll")],
            Overlay::Prompt(_) => vec![("Enter", "continue"), ("Esc", "cancel")],
            Overlay::Palette(_) => vec![("Enter", "go or copy"), ("↑↓", "choose"), ("Esc", "close")],
            Overlay::Help(_) => vec![("↑↓", "scroll"), ("Esc", "close")],
            Overlay::Activity(_) => vec![("p", "copy prompt"), ("l", "copy Claude command"), ("x", "copy Codex command"), ("C", "clear finished"), ("Esc", "close")],
            Overlay::Repos(_) => vec![("↑↓", "choose"), ("Enter", "switch"), ("Esc", "close")],
        };
    }
    if app.focus == Focus::Sidebar {
        let mut hints: Vec<Hint> = vec![("↑↓", "move"), ("Enter", "open"), ("Tab", "to the view")];
        hints.extend(GLOBAL_HINTS);
        return hints;
    }
    let view = &app.views[app.route.view.index()];
    let mut hints = view.hints();
    if view.editing() {
        hints.push(("Ctrl-C", "quit"));
        return hints;
    }
    hints.extend(GLOBAL_HINTS);
    hints
}

fn footer(app: &App, frame: &mut Frame<'_>, area: Rect) {
    let theme = &app.theme;
    frame.render_widget(Block::new().style(theme.card()), area);
    let console = if app.store.console_url.is_empty() { String::new() } else { app.store.console_url.trim_start_matches("http://").trim_end_matches('/').to_string() };
    let right = Line::styled(console, theme.muted());
    let right_width = right.width() as u16;
    let left_width = area.width.saturating_sub(right_width + 3);
    let left = fit_hints(theme, &footer_hints(app), left_width as usize);
    frame.render_widget(Paragraph::new(left), Rect { x: area.x + 1, y: area.y, width: left_width, height: 1 });
    if right_width > 0 && right_width + 4 < area.width {
        frame.render_widget(Paragraph::new(right), Rect { x: area.right() - right_width - 1, y: area.y, width: right_width, height: 1 });
    }
}

// ---- overlays ------------------------------------------------------------------------------

fn overlays(app: &mut App, frame: &mut Frame<'_>, area: Rect, body: Rect) {
    let count = app.overlays.len();
    let theme = app.theme;
    let spin = spinner(app.ticks);
    for index in 0..count {
        let top = index + 1 == count;
        match &mut app.overlays[index] {
            Overlay::Confirm(dialog) => {
                let (cancel, confirm) = dialog.render(frame, area, &theme);
                if top {
                    app.hits.push((cancel, Hit::ConfirmCancel));
                    app.hits.push((confirm, Hit::ConfirmYes));
                }
            }
            Overlay::Prompt(prompt) => prompt.render(frame, area, &theme),
            Overlay::Palette(palette) => palette.render(frame, area, &theme),
            Overlay::Help(scroll) => {
                let view = &app.views[app.route.view.index()];
                let lines = help_lines(&theme, view.id(), &view.hints());
                panel(frame, widgets::centered(area, area.width.saturating_sub(4).min(84), area.height.saturating_sub(2)), &theme, " Keys ", &lines, scroll, &[("↑↓", "scroll"), ("Esc", "close")]);
            }
            Overlay::Activity(scroll) => {
                let width = body.width.min((body.width / 2).clamp(64, 84));
                let rect = Rect { x: body.right() - width, y: body.y, width, height: body.height };
                let name = app.store.current_repo().map(|repo| repo.name.clone()).unwrap_or_else(|| "This repository".into());
                let lines = activity_lines(&theme, &app.store, &app.messages, spin);
                panel(frame, rect, &theme, &format!(" Activity · {} ", text::clean(&name)), &lines, scroll, &[("p", "prompt"), ("l", "Claude"), ("x", "Codex"), ("C", "clear"), ("Esc", "close")]);
            }
            Overlay::Repos(selected) => repos_overlay(frame, area, &theme, &app.store, *selected),
        }
    }
}

/// A bordered popover with scrolling content and a key line.
fn panel(frame: &mut Frame<'_>, rect: Rect, theme: &Theme, title: &str, lines: &[Line<'static>], scroll: &mut ScrollView, keys: &[Hint]) {
    frame.render_widget(Clear, rect);
    let block = Block::bordered().border_type(BorderType::Rounded).border_style(theme.border_focused()).style(theme.popover()).title(Span::styled(title.to_string(), theme.heading()));
    let inner = block.inner(rect).inner(Margin { horizontal: 1, vertical: 0 });
    frame.render_widget(block, rect);
    let [body, keys_area] = Layout::vertical([Constraint::Min(1), Constraint::Length(1)]).areas(inner);
    scroll.render(frame, body, lines, theme);
    frame.render_widget(Paragraph::new(fit_hints(theme, keys, keys_area.width as usize)), keys_area);
}

/// The help: every key, then the open view's own.
pub fn help_lines(theme: &Theme, view: ViewId, view_hints: &[Hint]) -> Vec<Line<'static>> {
    let key = |keys: &str, what: &str| Line::from(vec![Span::styled(format!("  {}", pad(keys, 14)), theme.key()), Span::styled(what.to_string(), theme.text())]);
    let mut lines = vec![
        Line::styled("EVERYWHERE", theme.kicker()),
        key("1-9, 0", "open a view, in sidebar order"),
        key("Tab, Shift-Tab", "move between the sidebar and the view"),
        key("/  :  Ctrl-K", "jump to a view, switch repository, or copy a command"),
        key("r", "load the view again"),
        key("c", "run the 10-stage check in the chosen repository (asks first)"),
        key("a", "Activity: this session's jobs, the next step and agent commands"),
        key("w", "choose the workspace repository"),
        key("Esc", "back to the previous view"),
        key("?", "this help"),
        key("q, Ctrl-C", "quit; a console this started stops too"),
        Line::default(),
        Line::styled("LISTS AND TEXT", theme.kicker()),
        key("↑ ↓  j k", "move or scroll"),
        key("PgUp PgDn", "a page"),
        key("Home End  g G", "first and last"),
        key("Enter", "open the selected row"),
        Line::default(),
        Line::styled("DIALOGS", theme.kicker()),
        key("y", "confirm (each write asks first and says what it writes where)"),
        key("n, Esc", "cancel"),
        key("Tab", "switch between the buttons"),
        Line::default(),
        Line::styled("MOUSE", theme.kicker()),
        Line::styled("  Click a view in the sidebar, a chip in the top bar or a row; the wheel scrolls.", theme.text()),
        Line::default(),
        Line::styled("SAFETY", theme.kicker()),
        Line::styled("  The console answers on 127.0.0.1 only. Commands are copied, never run: copying uses the terminal's clipboard (OSC 52), and where a terminal does not allow it, the text is on screen to select.", theme.text()),
    ];
    if !view_hints.is_empty() {
        lines.push(Line::default());
        lines.push(Line::styled(view.title().to_uppercase(), theme.kicker()));
        for (keys, what) in view_hints {
            lines.push(key(keys, what));
        }
    }
    lines
}

fn ago(instant: Instant, now: Instant) -> String {
    let seconds = now.saturating_duration_since(instant).as_secs();
    if seconds < 60 {
        format!("{seconds} s ago")
    } else if seconds < 3600 {
        format!("{} min ago", seconds / 60)
    } else {
        format!("{} h ago", seconds / 3600)
    }
}

fn took(duration: Duration) -> String {
    format!("took {:.1} s", duration.as_secs_f64())
}

/// The Activity panel: the next step with the sync prompt and the agent commands (copied,
/// never run), this session's jobs, and every message shown as a toast.
pub fn activity_lines(theme: &Theme, store: &Store, messages: &VecDeque<(Tone, String)>, spin: &str) -> Vec<Line<'static>> {
    let run = store.current_run().map(|saved| &saved.run);
    let prompt = sync_prompt(run);
    let mut lines = vec![Line::styled("NEXT STEP", theme.kicker())];
    match run.and_then(|run| run.next.as_ref()) {
        Some(next) => lines.extend(widgets::paragraph(&next.action, theme.text())),
        None => lines.push(Line::styled("Run the 10-stage check to get the next step for this repository.", theme.muted())),
    }
    lines.push(Line::default());
    lines.push(Line::styled("Hand the prompt to an agent with least privilege: edits and the check only, no sign-off. The console never starts an agent; run one in a terminal you can watch.", theme.muted()));
    lines.push(Line::default());
    lines.push(Line::from(vec![Span::styled("Sync prompt ", theme.heading()), Span::styled("(p copies it)", theme.muted())]));
    lines.extend(widgets::paragraph(&prompt, theme.code()));
    lines.push(Line::default());
    lines.push(Line::from(vec![Span::styled("Claude Code ", theme.heading()), Span::styled("(l copies it)", theme.muted())]));
    lines.push(widgets::command(theme, &claude_command(store.current_repo(), &prompt)));
    lines.push(Line::default());
    lines.push(Line::from(vec![Span::styled("Codex ", theme.heading()), Span::styled("(x copies it)", theme.muted())]));
    lines.push(widgets::command(theme, &codex_command(store.current_repo(), &prompt)));
    lines.push(Line::default());
    lines.push(Line::from(vec![Span::styled("THIS SESSION", theme.kicker()), Span::styled(if store.jobs.iter().any(|job| job.status != JobStatus::Running) { "  (C clears the finished)" } else { "" }, theme.muted())]));
    if store.jobs.is_empty() {
        lines.push(Line::styled("Checks, saves, links and new projects you start here are listed with their outcome.", theme.muted()));
    }
    let now = Instant::now();
    for job in &store.jobs {
        let tone = job.status.tone();
        let glyph = if job.status == JobStatus::Running { spin } else { tone_glyph(tone) };
        lines.push(Line::from(vec![Span::styled(format!("{glyph} {:<8}", job.status.word()), theme.pill(tone)), Span::styled(text::owned(&job.kind), theme.heading())]));
        let mut detail = format!("{} · {}", store.repo_name(&job.repo), ago(job.started, now));
        if let Some(finished) = job.finished {
            detail.push_str(&format!(" · {}", took(finished.saturating_duration_since(job.started))));
        }
        lines.push(Line::styled(format!("           {}", text::clean(&detail)), theme.muted()));
        for line in widgets::paragraph(&job.message, theme.text()) {
            let mut spans = vec![Span::raw("           ")];
            spans.extend(line.spans);
            lines.push(Line::from(spans));
        }
    }
    if !messages.is_empty() {
        lines.push(Line::default());
        lines.push(Line::styled("MESSAGES", theme.kicker()));
        for (tone, message) in messages {
            let mut first = true;
            for line in text::clean(message).split('\n') {
                let mark = if first { format!("{} ", tone_glyph(*tone)) } else { "  ".into() };
                first = false;
                lines.push(Line::from(vec![Span::styled(mark, theme.tone(*tone)), Span::styled(line.to_string(), theme.text())]));
            }
        }
    }
    lines
}

/// The workspace's repositories in picker order: those with specs (or this store), then the
/// other checkouts, as the web console's repository picker.
pub fn repo_order(store: &Store) -> Vec<&Repo> {
    let with_specs = |repo: &Repo| repo.is_self || repo.specs || repo.registry;
    let mut repos: Vec<&Repo> = store.repos.iter().filter(|repo| with_specs(repo)).collect();
    repos.extend(store.repos.iter().filter(|repo| !with_specs(repo)));
    repos
}

fn repos_overlay(frame: &mut Frame<'_>, area: Rect, theme: &Theme, store: &Store, selected: usize) {
    let repos = repo_order(store);
    let with_specs = repos.iter().filter(|repo| repo.is_self || repo.specs || repo.registry).count();
    let width = area.width.saturating_sub(4).min(76);
    let height = area.height.saturating_sub(2).min(repos.len() as u16 + 7);
    let rect = widgets::centered(area, width, height);
    frame.render_widget(Clear, rect);
    let block = Block::bordered().border_type(BorderType::Rounded).border_style(theme.border_focused()).style(theme.popover()).title(Span::styled(" Workspace repository ", theme.heading()));
    let inner = block.inner(rect).inner(Margin { horizontal: 1, vertical: 0 });
    frame.render_widget(block, rect);
    let [list, keys] = Layout::vertical([Constraint::Min(1), Constraint::Length(1)]).areas(inner);
    let mut lines: Vec<Line<'static>> = Vec::new();
    let mut selected_row = 0;
    let name_width = (list.width as usize / 2).clamp(12, 28);
    for (index, repo) in repos.iter().enumerate() {
        if index == 0 && with_specs > 0 {
            lines.push(Line::styled("WITH SPECS", theme.kicker()));
        }
        if index == with_specs {
            lines.push(Line::styled("OTHER CHECKOUTS", theme.kicker()));
        }
        let chosen = index == selected;
        if chosen {
            selected_row = lines.len();
        }
        let current = repo.id == store.repo;
        let style = if chosen { theme.focused() } else { theme.text() };
        let marker = if chosen { "› " } else { "  " };
        let name = format!("{}{}", text::truncate(&text::clean(&repo.name), name_width.saturating_sub(2)), if current { " ✓" } else { "" });
        let display = truncate_start(&text::clean(&repo.display), (list.width as usize).saturating_sub(name_width + 4));
        lines.push(Line::styled(pad(&format!("{marker}{}  {display}", pad(&name, name_width)), list.width as usize), style));
    }
    if repos.is_empty() {
        lines.push(Line::styled("No repositories were found in the workspace.", theme.muted()));
    }
    let rows = list.height as usize;
    let offset = (selected_row + 1).saturating_sub(rows);
    let shown = lines.len().saturating_sub(offset).min(rows);
    let below = lines.len() - offset - shown;
    let visible: Vec<Line<'static>> = lines.into_iter().skip(offset).take(rows).collect();
    frame.render_widget(Paragraph::new(visible), list);
    let mut key_line = widgets::hint_line(theme, &[("Enter", "switch"), ("↑↓", "choose"), ("Esc", "close")]);
    if offset > 0 || below > 0 {
        key_line.spans.push(Span::styled(format!("   ↑ {offset} more · ↓ {below} more"), theme.muted()));
    }
    frame.render_widget(Paragraph::new(key_line), keys);
}

// ---- copy-only commands and prompts ----------------------------------------------------------

const CLAUDE_ALLOWED: &str = "Read,Edit,Write,Glob,Grep,Bash(agentctl spec check:*),Bash(./bin/agentctl spec check:*),Bash(npm test:*)";
const CLAUDE_DENIED: &str = "Bash(agentctl spec accept:*),Bash(./bin/agentctl spec accept:*),Edit(gen/**),Edit(spec/lock.json),Edit(.spec-cache/**)";

/// POSIX single quotes: safe for any text, newlines included.
pub fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// A repository's display path for a shell: as is when plain, `"$HOME"/'…'` for a home path,
/// quoted otherwise.
pub fn shell_path(display: &str) -> String {
    let plain = display.strip_prefix('~').unwrap_or(display).chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '/' | '-'));
    if plain {
        return display.to_string();
    }
    if let Some(rest) = display.strip_prefix("~/") {
        return format!("\"$HOME\"/{}", shell_quote(rest));
    }
    shell_quote(display)
}

/// A prompt that asks an agent to bring code and specs back in line, from the last run.
pub fn sync_prompt(run: Option<&StageRun>) -> String {
    let report = match run {
        None => "2. Fix the first failing stage, then run the check again.".to_string(),
        Some(run) => {
            let failing: Vec<String> = run.stages.iter().filter(|stage| stage.status == "error" || stage.status == "warn").map(|stage| format!("   - {}: {}, {}", stage.stage, stage.status, stage.reason)).collect();
            if failing.is_empty() {
                "2. The last check had no failing stage. Install whatever a skipped stage needs, then run it again.".to_string()
            } else {
                format!("2. The last check reported:\n{}", failing.join("\n"))
            }
        }
    };
    let start = match run.and_then(|run| run.next.as_ref()) {
        Some(next) => format!("3. Start with: {}", next.action),
        None => "3. Work through the stages in order: model, always, sometimes, replay, types, proof, tests, traces, explore, review.".to_string(),
    };
    [
        "Bring the code and the literate specs of this repository back in line, using CI Agent Sync.".to_string(),
        "1. Run `agentctl spec check --repo .` and read the `next:` line it prints.".to_string(),
        report,
        start,
        "4. When behaviour changes, change spec/**/*.md first. Never edit gen/**, spec/lock.json or .spec-cache/**.".to_string(),
        "5. Repeat until the check passes, then stop and ask me to review. Never run `agentctl spec accept` yourself.".to_string(),
    ]
    .join("\n")
}

/// A Claude Code command for the prompt, with least privilege: edits and the check only.
pub fn claude_command(repo: Option<&Repo>, prompt: &str) -> String {
    let path = shell_path(repo.map(|repo| repo.display.as_str()).unwrap_or("."));
    format!("cd {path} && claude -p {} --permission-mode acceptEdits --allowedTools \"{CLAUDE_ALLOWED}\" --disallowedTools \"{CLAUDE_DENIED}\"", shell_quote(prompt))
}

/// A Codex command for the prompt, in a workspace-write sandbox.
pub fn codex_command(repo: Option<&Repo>, prompt: &str) -> String {
    let path = shell_path(repo.map(|repo| repo.display.as_str()).unwrap_or("."));
    format!("codex exec -C {path} -s workspace-write {}", shell_quote(prompt))
}

const BASE_COMMANDS: [(&str, &str); 10] = [
    ("./bin/agentctl doctor --json", "Check the machine"),
    ("./bin/agentctl spec toolchains", "Probe the pinned verification toolchains"),
    ("./bin/agentctl spec check --repo .", "Run the 10-stage check"),
    ("./bin/agentctl spec studio --repo .", "Open Spec Studio for side-by-side review"),
    ("./bin/agentctl skills plan", "Where each default skill is installed"),
    ("./bin/agentctl render --agent all", "Generate portable config"),
    ("./bin/agentctl backup --dry-run", "Preview a redacted backup"),
    ("./bin/agentctl sync", "Plan a sync (no writes)"),
    ("./bin/agentctl platform preflight --json", "Read-only platform preflight"),
    ("./bin/agentctl worktrees list", "Who made each worktree of this repository, and why"),
];

/// Every command the palette can copy, as the web console's palette: the base commands, then
/// each phase's, workflow pack's and blueprint's (a later entry renames an earlier one).
pub fn copy_commands(catalog: Option<&Catalog>) -> Vec<(String, String)> {
    let mut commands: Vec<(String, String)> = BASE_COMMANDS.iter().map(|(command, detail)| (command.to_string(), detail.to_string())).collect();
    let mut set = |command: String, detail: String| match commands.iter_mut().find(|(known, _)| *known == command) {
        Some(entry) => entry.1 = detail,
        None => commands.push((command, detail)),
    };
    if let Some(catalog) = catalog {
        for phase in &catalog.phases {
            set(format!("./bin/{}", phase.command), format!("{}: {}", phase.title, phase.gate));
        }
        for pack in &catalog.workflows {
            if !pack.command.is_empty() {
                set(pack.command.clone(), format!("Workflow · {}", pack.name));
            }
        }
        for blueprint in &catalog.blueprints {
            set(format!("./bin/{}", blueprint.command), format!("Blueprint · {}", blueprint.name));
        }
    }
    commands
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{NextStep, StageOutcome};

    #[test]
    fn quotes_for_a_posix_shell() {
        assert_eq!(shell_quote("it's"), "'it'\\''s'");
        assert_eq!(shell_path("~/devel/ci/demo"), "~/devel/ci/demo");
        assert_eq!(shell_path("~/My Projects/demo"), "\"$HOME\"/'My Projects/demo'");
        assert_eq!(shell_path("/tmp/a b"), "'/tmp/a b'");
        assert_eq!(shell_path("/tmp/$(x)"), "'/tmp/$(x)'");
    }

    #[test]
    fn writes_the_sync_prompt_like_the_web_console() {
        let none = sync_prompt(None);
        assert!(none.contains("2. Fix the first failing stage"));
        assert!(none.contains("3. Work through the stages in order"));
        let run = StageRun { stages: vec![StageOutcome { stage: "types".into(), status: "error".into(), reason: "tsc failed".into() }], next: Some(NextStep { stage: Some("types".into()), action: "Fix the type errors".into() }), ..StageRun::default() };
        let prompt = sync_prompt(Some(&run));
        assert!(prompt.contains("2. The last check reported:\n   - types: error, tsc failed"));
        assert!(prompt.contains("3. Start with: Fix the type errors"));
        let command = claude_command(None, "it's");
        assert!(command.starts_with("cd . && claude -p 'it'\\''s' --permission-mode acceptEdits"));
        assert_eq!(codex_command(None, "go"), "codex exec -C . -s workspace-write 'go'");
    }

    #[test]
    fn cuts_paths_at_the_start_and_marks_dropped_hints() {
        assert_eq!(truncate_start("~/devel/ci/CI-Agent-Sync", 12), "…-Agent-Sync");
        assert_eq!(truncate_start("short", 12), "short");
        let theme = Theme::plain();
        let line = fit_hints(&theme, &GLOBAL_HINTS, 30);
        let shown: String = line.spans.iter().map(|span| span.content.as_ref()).collect();
        assert!(shown.ends_with("? more keys"), "{shown}");
        assert!(text::width(&shown) <= 30);
        let all: String = fit_hints(&theme, &GLOBAL_HINTS, 200).spans.iter().map(|span| span.content.as_ref()).collect();
        assert!(all.contains("q quit") && !all.contains("more keys"));
    }

    #[test]
    fn lists_copy_commands_once() {
        let commands = copy_commands(None);
        assert_eq!(commands.len(), 10);
        assert_eq!(commands[2].0, "./bin/agentctl spec check --repo .");
    }
}
