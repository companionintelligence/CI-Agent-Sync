//! Drawing: the chrome (top bar, left column, footer), the open screen beside the column, the
//! overlays and toasts on top, and the starting and error screens.
//!
//! Everything fits 80x24; a larger terminal gets a wider left column and larger panels, and
//! below 60 columns the column hides (the number keys, `w` and the palette still reach
//! everything). Long text wraps or scrolls; where something cannot fit, the screen says so
//! (`…`, a scrollbar, "? more keys") instead of cutting it off without a sign.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use ratatui::layout::{Constraint, Layout, Margin, Rect};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Clear, Paragraph};
use ratatui::Frame;

use crate::api::Repo;
use crate::app::{stopping_name, App, Failure, Focus, Hit, Overlay, Phase, QuitAsk, ViewId};
use crate::handoff::{claude_command, codex_command, sync_prompt};
use crate::live::LiveState;
use crate::sidebar;
use crate::store::{JobStatus, Store};
use crate::text;
use crate::theme::{tone_glyph, Theme, Tone};
use crate::views::{Hint, RenderCtx};
use crate::widgets::{self, page::hanging, ScrollView};

/// Braille spinner frames, one per tick (a quarter second).
pub const SPINNER: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/// The smallest terminal the console draws in.
pub const MIN_WIDTH: u16 = 40;
pub const MIN_HEIGHT: u16 = 12;

pub fn spinner(ticks: u64) -> &'static str {
    SPINNER[(ticks % SPINNER.len() as u64) as usize]
}

/// Draw the whole screen for the app's state.
pub fn draw(app: &mut App, frame: &mut Frame<'_>) {
    let area = frame.area();
    app.hits.clear();
    frame.render_widget(Block::new().style(app.theme.base()), area);
    if app.stopping {
        stopping_screen(app, frame, area);
        return;
    }
    app.sized(area.width, area.height);
    if app.too_small {
        size_notice(app, frame, area);
        return;
    }
    let phase = app.phase.clone();
    match phase {
        Phase::Starting(message) => starting_screen(app, frame, area, &message),
        Phase::Failed(failure) => failed_screen(app, frame, area, &failure),
        Phase::Ready => ready_screen(app, frame, area),
    }
}

/// Whether a terminal of this size is too small for the screens.
pub(crate) fn too_small(width: u16, height: u16) -> bool {
    width < MIN_WIDTH || height < MIN_HEIGHT
}

/// Below the smallest size: the size it needs and how to leave, or, once `q` asked it, the
/// question about unsaved edits or a running check.
fn size_notice(app: &mut App, frame: &mut Frame<'_>, area: Rect) {
    let theme = app.theme;
    let size = format!("Make the terminal at least {MIN_WIDTH} columns by {MIN_HEIGHT} rows; it is {} by {}.", area.width, area.height);
    let unsaved = !app.unsaved().is_empty();
    let running = stopping_name(&app.stopped_by_quitting());
    if !unsaved && running.is_none() {
        // Nothing left to ask about: the check ended, say.
        app.quit_ask = QuitAsk::No;
    }
    let lines = if app.quit_ask != QuitAsk::No {
        let mut lines = Vec::new();
        if let Some(name) = running {
            lines.push(Line::styled(format!("Quitting stops {name}."), theme.tone(Tone::Warn)));
        }
        if unsaved {
            lines.push(Line::styled("Unsaved edits would be lost.", theme.tone(Tone::Error)));
        }
        lines.push(Line::styled(if unsaved { "y quits and discards them; n stays." } else { "y quits; n stays." }, theme.text()));
        // A yes counts only once the whole question is on screen.
        if wrap_all(&lines, area.width as usize).len() <= usize::from(area.height) {
            app.quit_ask = QuitAsk::Shown;
        }
        lines.extend([Line::default(), Line::styled(size, theme.muted())]);
        lines
    } else {
        let keys = match (unsaved, running) {
            (true, Some(_)) => "q quits; it asks first.".to_string(),
            (true, None) => "q quits; it asks about unsaved edits.".to_string(),
            (false, Some(name)) => format!("q quits; it asks about {name}."),
            (false, None) => "q quits.".to_string(),
        };
        vec![Line::styled(size, theme.text()), Line::styled(keys, theme.muted())]
    };
    frame.render_widget(Paragraph::new(wrap_all(&lines, area.width as usize)), area);
}

/// Lines wrapped to `width` (styles kept).
pub fn wrap_all(lines: &[Line<'_>], width: usize) -> Vec<Line<'static>> {
    lines.iter().flat_map(|line| text::wrap_line(line, width)).collect()
}

/// `text` padded with spaces to `width` columns.
pub(crate) fn pad(value: &str, width: usize) -> String {
    let used = text::width(value);
    format!("{value}{}", " ".repeat(width.saturating_sub(used)))
}

/// A repository's name without the note that it is this store's own checkout.
pub fn short_name(name: &str) -> &str {
    name.strip_suffix(" (this store)").unwrap_or(name)
}

/// Whether a repository has specs or a check registry, or is this store: those come first.
pub fn listed(repo: &Repo) -> bool {
    repo.is_self || repo.specs || repo.registry
}

/// The workspace's repositories in picker order: those with specs, a registry or this store,
/// then the other checkouts.
pub fn repo_order(store: &Store) -> Vec<&Repo> {
    let mut repos: Vec<&Repo> = store.repos.iter().filter(|repo| listed(repo)).collect();
    repos.extend(store.repos.iter().filter(|repo| !listed(repo)));
    repos
}

// ---- starting and failing ------------------------------------------------------------------

fn starting_screen(app: &App, frame: &mut Frame<'_>, area: Rect, message: &str) {
    let theme = &app.theme;
    let status = Line::from(vec![Span::styled(format!("{} ", spinner(app.ticks)), theme.tone(Tone::Info)), Span::styled(text::owned(message), theme.text())]);
    title_box(app, frame, area, vec![status, Line::default(), widgets::hint_line(theme, &[("q", "quit")])]);
}

/// Leaving: drawn once, before the console this app started is waited for. No key is heard.
fn stopping_screen(app: &App, frame: &mut Frame<'_>, area: Rect) {
    title_box(app, frame, area, vec![Line::styled("Stopping the console…", app.theme.text())]);
}

/// The app's name above `body`, boxed in the middle of the screen.
fn title_box(app: &App, frame: &mut Frame<'_>, area: Rect, body: Vec<Line<'static>>) {
    let theme = &app.theme;
    let mut lines = vec![Line::styled("CI Agent Sync", theme.heading()), Line::styled("The agent-atlas console, in a terminal", theme.muted()), Line::default()];
    lines.extend(body);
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
        lines.push(Line::styled("The console's last output", theme.kicker()));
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

/// The left column's width for a terminal width: none below 60 columns.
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
    let column = sidebar_width(area.width);
    let [side, rule, main] = Layout::horizontal([Constraint::Length(column), Constraint::Length(u16::from(column > 0)), Constraint::Min(1)]).areas(body);
    top_bar(app, frame, top);
    if column > 0 {
        let focused = app.focus == Focus::Sidebar && app.overlays.is_empty();
        let cx = RenderCtx { store: &app.store, theme: &app.theme, focused, now: Instant::now(), spinner: spinner(app.ticks) };
        let hits = sidebar::draw(frame, side, &cx, &mut app.side, &app.route);
        app.hits.extend(hits.into_iter().map(|(rect, entry)| (rect, Hit::Side(entry))));
        let lines: Vec<Line<'static>> = (0..rule.height).map(|_| Line::styled("│", app.theme.border())).collect();
        frame.render_widget(Paragraph::new(lines), rule);
    }
    main_view(app, frame, main);
    footer(app, frame, foot);
    // A dialog covers the toasts, never the other way: its buttons stay readable.
    let toast_area = Rect { x: main.x, y: main.y, width: main.width.saturating_sub(1), height: main.height.saturating_sub(1) };
    let theme = app.theme;
    app.toasts.render(frame, toast_area, &theme);
    overlays(app, frame, area, body);
}

/// The open screen, one column right of the left column's rule.
fn main_view(app: &mut App, frame: &mut Frame<'_>, area: Rect) {
    app.main_area = area;
    let inner = Rect { x: area.x + 1, width: area.width.saturating_sub(1), ..area };
    let focused = app.focus == Focus::Main && app.overlays.is_empty();
    let view = app.route.view;
    let cx = RenderCtx { store: &app.store, theme: &app.theme, focused, now: Instant::now(), spinner: spinner(app.ticks) };
    app.views[view.index()].render(frame, inner, &cx);
}

/// The top bar: CI Agent Sync › repository › screen, then the live stream and Activity.
fn top_bar(app: &mut App, frame: &mut Frame<'_>, area: Rect) {
    let theme = app.theme;
    frame.render_widget(Block::new().style(theme.card()), area);
    let width = usize::from(area.width);
    let live = app.store.live;
    let (glyph, tone) = match live {
        LiveState::Live => ("●", Tone::Ok),
        LiveState::Connecting => ("○", Tone::Info),
        LiveState::Offline => ("!", Tone::Warn),
    };
    let running = app.store.running_jobs();
    let activity = if running > 0 { format!("{} Activity {running}", spinner(app.ticks)) } else { "Activity".to_string() };
    let gap = if area.width >= 100 { 3 } else { 2 };
    let live_width = 2 + text::width(live.word());
    let right_width = live_width + gap + text::width(&activity);
    let right = width.saturating_sub(right_width + 1);
    let at = |x: usize, columns: usize| Rect { x: area.x + x as u16, y: area.y, width: columns.min(width.saturating_sub(x)) as u16, height: 1 };
    frame.render_widget(Paragraph::new(Line::from(vec![Span::styled(format!("{glyph} "), theme.tone(tone)), Span::styled(live.word(), theme.text())])), at(right, live_width));
    let activity_rect = at(right + live_width + gap, text::width(&activity));
    frame.render_widget(Paragraph::new(Line::styled(activity, theme.text())), activity_rect);
    app.hits.push((activity_rect, Hit::Activity));

    // The trail; a narrow terminal leaves out the product's name, and the screen's on Home.
    let budget = right.saturating_sub(3);
    let brand = "CI Agent Sync";
    let repo = app.store.current_repo().map(|repo| text::owned(short_name(&repo.name))).unwrap_or_else(|| text::owned(&app.store.repo));
    let screen = (app.route.view != ViewId::Home || area.width >= 100).then(|| text::owned(&app.views[app.route.view.index()].crumb(&app.store).unwrap_or_else(|| app.route.view.title().to_string())));
    let mut x = 1;
    let mut left = budget;
    if budget >= 30 {
        let rect = at(x, brand.len());
        frame.render_widget(Paragraph::new(Line::styled(brand, theme.heading())), rect);
        app.hits.push((rect, Hit::Home));
        frame.render_widget(Paragraph::new(Line::styled(" › ", theme.muted())), at(x + brand.len(), 3));
        x += brand.len() + 3;
        left -= brand.len() + 3;
    }
    let screen_room = screen.as_deref().map(|screen| text::width(screen).min(left / 2) + 3).unwrap_or(0);
    let repo = text::truncate(&repo, left.saturating_sub(screen_room));
    let rect = at(x, text::width(&repo));
    x += text::width(&repo);
    left = left.saturating_sub(text::width(&repo));
    frame.render_widget(Paragraph::new(Line::styled(repo, theme.text())), rect);
    app.hits.push((rect, Hit::RepoPicker));
    if let Some(screen) = screen.filter(|_| left > 4) {
        let screen = text::truncate(&screen, left - 3);
        frame.render_widget(Paragraph::new(Line::from(vec![Span::styled(" › ", theme.muted()), Span::styled(screen.clone(), theme.text())])), at(x, 3 + text::width(&screen)));
    }
}

/// The footer's hints in `width` columns. When they do not fit, copy, repository and activity
/// go first; then only as many as fit, followed by `? more keys` and the last hint, so a cut
/// is never silent (the help lists every key).
pub fn fit_hints(theme: &Theme, hints: &[Hint], width: usize) -> Line<'static> {
    let cost = |hints: &[Hint]| hints.iter().map(|hint| text::width(hint.0) + 1 + text::width(hint.1)).sum::<usize>() + 3 * hints.len().saturating_sub(1);
    if cost(hints) <= width {
        return widgets::hint_line(theme, hints);
    }
    let shorter: Vec<Hint> = hints.iter().filter(|hint| !matches!(hint.0, "y" | "w" | "a")).copied().collect();
    if cost(&shorter) <= width {
        return widgets::hint_line(theme, &shorter);
    }
    let Some((last, rest)) = shorter.split_last() else {
        return Line::default();
    };
    let more: Hint = if rest.iter().any(|hint| hint.0 == "?") { ("?", "more keys") } else { ("…", "more") };
    let mut chosen: Vec<Hint> = Vec::new();
    for hint in rest.iter().filter(|hint| hint.0 != "?") {
        let mut trial = chosen.clone();
        trial.extend([*hint, more, *last]);
        if cost(&trial) > width {
            break;
        }
        chosen.push(*hint);
    }
    chosen.extend([more, *last]);
    widgets::hint_line(theme, &chosen)
}

/// The footer's hints: the top overlay's keys, the left column's, or the screen's own, with
/// help and quit.
pub fn footer_hints(app: &App) -> Vec<Hint> {
    if let Some(top) = app.overlays.last() {
        return match top {
            Overlay::Confirm(dialog) => dialog.hints(),
            Overlay::Prompt(_) => vec![("Enter", "continue"), ("Esc", "cancel")],
            Overlay::Palette(_) => vec![("Enter", "go, do or copy"), ("↑↓", "choose"), ("Esc", "close")],
            Overlay::Help(_) => vec![("↑↓", "scroll"), ("Esc", "close")],
            Overlay::Activity(_) => vec![("p", "copy prompt"), ("l", "Claude"), ("x", "Codex"), ("C", "clear"), ("Esc", "close")],
            Overlay::Repos { .. } => vec![("↑↓", "choose"), ("Enter", "switch"), ("Esc", "close")],
        };
    }
    let end: [Hint; 2] = [("?", "help"), ("q", "quit")];
    if app.focus == Focus::Sidebar {
        return [("↑↓", "move"), ("Enter", "open"), ("Tab", "to the screen")].into_iter().chain(end).collect();
    }
    let view = &app.views[app.route.view.index()];
    let mut hints = view.hints(&app.store);
    if view.editing() {
        hints.push(("Ctrl-C", "quit"));
    } else {
        hints.extend(end);
    }
    hints
}

fn footer(app: &App, frame: &mut Frame<'_>, area: Rect) {
    let theme = &app.theme;
    frame.render_widget(Block::new().style(theme.card()), area);
    let width = area.width.saturating_sub(2);
    let line = fit_hints(theme, &footer_hints(app), usize::from(width));
    frame.render_widget(Paragraph::new(line), Rect { x: area.x + 1, y: area.y, width, height: 1 });
}

// ---- overlays ------------------------------------------------------------------------------

fn overlays(app: &mut App, frame: &mut Frame<'_>, area: Rect, body: Rect) {
    let count = app.overlays.len();
    let theme = app.theme;
    let spin = spinner(app.ticks);
    let panel_width = area.width.saturating_sub(4).min(84);
    for index in 0..count {
        let top = index + 1 == count;
        match &mut app.overlays[index] {
            Overlay::Confirm(dialog) => {
                let (cancel, confirm) = dialog.render(frame, area, &theme);
                if top {
                    dialog.mark_shown();
                    app.hits.push((cancel, Hit::ConfirmCancel));
                    app.hits.push((confirm, Hit::ConfirmYes));
                }
            }
            Overlay::Prompt(prompt) => prompt.render(frame, area, &theme),
            Overlay::Palette(palette) => palette.render(frame, area, &theme),
            Overlay::Help(scroll) => {
                let view = &app.views[app.route.view.index()];
                let lines = help_lines(&theme, &app.store, view.id().title(), &view.keys(&app.store), usize::from(panel_width.saturating_sub(5)));
                panel(frame, widgets::centered(area, panel_width, area.height.saturating_sub(2)), &theme, " Keys ", &lines, scroll, &[("↑↓", "scroll"), ("Esc", "close")]);
            }
            Overlay::Activity(scroll) => {
                let width = body.width.min((body.width / 2).clamp(64, 84));
                let rect = Rect { x: body.right() - width, y: body.y, width, height: body.height };
                let name = app.store.current_repo().map(|repo| text::owned(short_name(&repo.name))).unwrap_or_else(|| "This repository".into());
                let lines = activity_lines(&theme, &app.store, &app.messages, spin);
                panel(frame, rect, &theme, &format!(" Activity · {name} "), &lines, scroll, &[("p", "prompt"), ("l", "Claude"), ("x", "Codex"), ("C", "clear"), ("Esc", "close")]);
            }
            Overlay::Repos { selected, rows } => *rows = repos_overlay(frame, area, &theme, &app.store, *selected, spin),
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

/// The help: the keys that work everywhere, then the screen's own, wrapped to `width`.
pub fn help_lines(theme: &Theme, store: &Store, screen: &str, keys: &[Hint], width: usize) -> Vec<Line<'static>> {
    let key = |keys: &str, what: &str| hanging(vec![Span::styled(format!("  {}", pad(keys, 15)), theme.key())], Line::styled(what.to_string(), theme.text()), width);
    let mut lines = vec![Line::styled("Everywhere", theme.kicker())];
    for (keys, what) in [
        ("1  2  3  4", "Home, Spec, Setup, New app"),
        ("/  :  Ctrl-K", "the command palette: go to, do or copy"),
        ("?", "this help"),
        ("c", "run the check (asks first)"),
        ("a", "activity: this session's jobs, the next step and agent commands"),
        ("w", "pick a repository"),
        ("r", "refresh this screen"),
        ("Ctrl-L", "draw the whole screen again"),
        ("y", "copy the selected command"),
        ("Tab, Shift-Tab", "move between the left column and the screen"),
        ("↑ ↓  j k", "move or scroll"),
        ("Enter", "open or run what is chosen"),
        ("PgUp PgDn", "a page"),
        ("Home End  g G", "first and last"),
        ("Esc", "close, or go back"),
        ("q", "quit (asks about unsaved text or a running check); a console this started stops too"),
        ("Ctrl-C", "quit"),
        ("y  n  Esc  Tab", "in a dialog: confirm, cancel, cancel, switch button"),
        ("Mouse", "click the left column or a row; the wheel scrolls"),
    ] {
        lines.extend(key(keys, what));
    }
    if !keys.is_empty() {
        lines.push(Line::default());
        lines.push(Line::styled(screen.to_string(), theme.kicker()));
        for (keys, what) in keys {
            lines.extend(key(keys, what));
        }
    }
    lines.push(Line::default());
    lines.push(Line::styled("Safety", theme.kicker()));
    lines.extend(hanging(vec![Span::raw("  ")], Line::styled("The console answers on 127.0.0.1 only. Commands are copied, never run: copying uses the terminal's clipboard (OSC 52), and where a terminal does not allow it, the text is on screen to select.", theme.text()), width));
    if !store.console_url.is_empty() {
        let mut about = format!("Console {}", store.console_url);
        if let Some(runtime) = &store.runtime {
            about.push_str(&format!(" · v{} · Node {}", runtime.version, runtime.node));
        }
        lines.extend(hanging(vec![Span::raw("  ")], Line::styled(text::owned(&about), theme.muted()), width));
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
    let status = store.status();
    let prompt = sync_prompt(status);
    let mut lines = vec![Line::styled("Next step", theme.kicker())];
    match status.and_then(|status| status.check.last.as_ref()).and_then(|last| last.agent_next.as_deref()) {
        Some(next) => lines.extend(widgets::paragraph(next, theme.text())),
        None => lines.push(Line::styled("Run the check to get the next step for this repository.", theme.muted())),
    }
    lines.push(Line::default());
    lines.push(Line::styled("Hand the prompt to an agent with least privilege: edits and the check only, no sign-off. The console never starts an agent; run one in a terminal you can watch.", theme.muted()));
    lines.push(Line::default());
    lines.push(Line::from(vec![Span::styled("Sync prompt ", theme.heading()), Span::styled("(p copies it)", theme.muted())]));
    lines.extend(widgets::paragraph(&prompt, theme.code()));
    lines.push(Line::default());
    lines.push(Line::from(vec![Span::styled("Claude Code ", theme.heading()), Span::styled("(l copies it)", theme.muted())]));
    lines.extend(widgets::command_lines(theme, &claude_command(store.current_repo(), &prompt)));
    lines.push(Line::default());
    lines.push(Line::from(vec![Span::styled("Codex ", theme.heading()), Span::styled("(x copies it)", theme.muted())]));
    lines.extend(widgets::command_lines(theme, &codex_command(store.current_repo(), &prompt)));
    lines.push(Line::default());
    let clear = if store.jobs.iter().any(|job| job.status != JobStatus::Running) { "  (C clears the finished)" } else { "" };
    lines.push(Line::from(vec![Span::styled("This session", theme.kicker()), Span::styled(clear, theme.muted())]));
    if store.jobs.is_empty() {
        lines.push(Line::styled("Checks and writes you start here, and checks started elsewhere, are listed with their outcome.", theme.muted()));
    }
    let now = Instant::now();
    for job in &store.jobs {
        let tone = job.status.tone();
        let glyph = if job.status == JobStatus::Running { spin } else { tone_glyph(tone) };
        lines.push(Line::from(vec![Span::styled(format!("{glyph} {:<8}", job.status.word()), theme.pill(tone)), Span::styled(text::owned(&job.kind), theme.heading())]));
        let mut detail = format!("{} · {}", short_name(store.repo_name(&job.repo)), ago(job.started, now));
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
        lines.push(Line::styled("Messages", theme.kicker()));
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

/// Draw the repository picker; returns the rows its list shows.
fn repos_overlay(frame: &mut Frame<'_>, area: Rect, theme: &Theme, store: &Store, selected: usize, spin: &'static str) -> usize {
    let repos = repo_order(store);
    let above = repos.iter().filter(|repo| listed(repo)).count();
    let width = area.width.saturating_sub(4).min(76);
    let height = area.height.saturating_sub(2).min(repos.len() as u16 + 7);
    let rect = widgets::centered(area, width, height);
    frame.render_widget(Clear, rect);
    let block = Block::bordered().border_type(BorderType::Rounded).border_style(theme.border_focused()).style(theme.popover()).title(Span::styled(" Choose a repository ", theme.heading()));
    let inner = block.inner(rect).inner(Margin { horizontal: 1, vertical: 0 });
    frame.render_widget(block, rect);
    let [list, keys] = Layout::vertical([Constraint::Min(1), Constraint::Length(1)]).areas(inner);
    let mut lines: Vec<Line<'static>> = Vec::new();
    let mut selected_row = 0;
    let name_width = (list.width as usize / 2).clamp(12, 28);
    for (index, repo) in repos.iter().enumerate() {
        if index == 0 && above > 0 {
            lines.push(Line::styled("Repositories", theme.kicker()));
        }
        if index == above {
            lines.push(Line::styled("Other checkouts", theme.kicker()));
        }
        let chosen = index == selected;
        if chosen {
            selected_row = lines.len();
        }
        let style = if chosen { theme.focused() } else { theme.text() };
        let marker = if repo.id == store.repo { "▌" } else { " " };
        let dot = store.dot(repo);
        let (glyph, tone) = dot.mark();
        let glyph = if dot == crate::status::RepoDot::Running { spin } else { glyph };
        let name = text::truncate(&text::clean(short_name(&repo.name)), name_width);
        let display = text::truncate_start(&text::clean(&repo.display), (list.width as usize).saturating_sub(name_width + 5));
        let glyph_style = if chosen { style } else { theme.tone(tone) };
        let rest = pad(&format!("{}  {display}", pad(&name, name_width)), (list.width as usize).saturating_sub(3));
        lines.push(Line::from(vec![Span::styled(marker, theme.tone(Tone::Accent)), Span::styled(format!("{glyph} "), glyph_style), Span::styled(rest, style)]));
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
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cuts_paths_at_the_start_and_marks_dropped_hints() {
        assert_eq!(text::truncate_start("~/devel/ci/CI-Agent-Sync", 12), "…-Agent-Sync");
        assert_eq!(text::truncate_start("short", 12), "short");
        assert_eq!(short_name("CI-Agent-Sync (this store)"), "CI-Agent-Sync");
        let theme = Theme::plain();
        let hints: [Hint; 9] = [("Enter", "review"), ("c", "check"), ("d", "details"), ("y", "copy"), ("/", "search"), ("w", "repo"), ("a", "activity"), ("?", "help"), ("q", "quit")];
        let shown = |width| fit_hints(&theme, &hints, width).spans.iter().map(|span| span.content.as_ref()).collect::<String>();
        assert_eq!(shown(118), "Enter review · c check · d details · y copy · / search · w repo · a activity · ? help · q quit");
        assert_eq!(shown(78), "Enter review · c check · d details · / search · ? help · q quit");
        assert_eq!(shown(45), "Enter review · c check · ? more keys · q quit");
        let overlay: [Hint; 3] = [("Enter", "switch"), ("↑↓", "choose"), ("Esc", "close")];
        assert_eq!(fit_hints(&theme, &overlay, 28).spans.iter().map(|span| span.content.as_ref()).collect::<String>(), "… more · Esc close");
    }
}
