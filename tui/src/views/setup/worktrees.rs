//! Worktrees: every git worktree of the chosen repository, with the agent that made it and
//! why (`agentctl worktrees`). Read-only: commands that put a row right, or make a new
//! worktree, are copied and never run. The server names a worktree by its folder or its path
//! from the repository, never by an absolute path.

use std::any::Any;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{ApiResult, Repo, WorktreeRow, Worktrees};
use crate::handoff::shell_path;
use crate::status::{now_ms, parse_time};
use crate::store::{Remote, Store};
use crate::text;
use crate::theme::{Theme, Tone};
use crate::views::setup::Section;
use crate::views::{plural, remote_lines, Ctx, Handled, Hint, RenderCtx, Route, ViewId};
use crate::widgets::page::{with_right, Page, PageBuilder, Selector};
use crate::widgets::{self, ScrollView};

struct Loaded {
    repo: String,
    result: ApiResult<Worktrees>,
}

/// A state's label, tone and what it means, as the web console's worktree states.
pub fn state_label(state: &str) -> (&'static str, Tone, &'static str) {
    match state {
        "main" => ("main checkout", Tone::Muted, "The repository itself; it needs no record."),
        "registered" => ("registered", Tone::Ok, ""),
        "unregistered" => ("unregistered", Tone::Warn, "Nobody recorded who made it or why."),
        "missing" => ("missing", Tone::Error, "Its folder is gone."),
        "orphaned" => ("not a worktree", Tone::Warn, "Git no longer lists this folder as a worktree."),
        _ => ("unknown", Tone::Muted, ""),
    }
}

/// POSIX single quotes when a word needs them.
pub fn shell_word(value: &str) -> String {
    if !value.is_empty() && value.chars().all(|c| c.is_ascii_alphanumeric() || "._/~@+-".contains(c)) {
        return value.to_string();
    }
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// ` --repo …` for another repository: every command runs from this store.
fn repo_flag(repo: Option<&Repo>) -> String {
    match repo {
        Some(repo) if !repo.is_self => format!(" --repo {}", shell_path(&repo.display)),
        _ => String::new(),
    }
}

/// The command that puts a row right, as the web console's: none for a healthy row.
pub fn fix(row: &WorktreeRow, repo: Option<&Repo>) -> Option<String> {
    let flag = repo_flag(repo);
    let place = || shell_word(row.location.as_deref().unwrap_or(&format!("<path to {}>", row.name)));
    match row.state.as_str() {
        "unregistered" => Some(format!("./bin/agentctl worktrees record {}{flag} --agent <who> --why \"<what it is for>\"", place())),
        // Git may still list the folder, the registry may still hold it, or both; the row does
        // not say which. Each half drops only what it still has.
        "missing" => {
            let git = match repo {
                Some(repo) if !repo.is_self => format!("git -C {} worktree prune", shell_path(&repo.display)),
                _ => "git worktree prune".to_string(),
            };
            Some(format!("{git} && ./bin/agentctl worktrees prune{flag}"))
        }
        "orphaned" => Some(format!("./bin/agentctl worktrees forget {}{flag}", place())),
        _ => None,
    }
}

/// The command that makes a worktree and records who made it and why.
fn add_command(repo: Option<&Repo>) -> String {
    let folder = match repo {
        Some(repo) if !repo.is_self => repo.name.clone(),
        _ => "CI-Agent-Sync".to_string(),
    };
    format!("./bin/agentctl worktrees add ../{folder}-<task>{} --branch <owner>/<task> --agent claude-code --why \"<what it is for, in one line>\"", repo_flag(repo))
}

/// How long ago a worktree was made, as the web console's: `5 min`, `3 h`, `2 d`.
fn age(iso: &str, now: i64) -> String {
    let Some(then) = parse_time(iso) else {
        return "—".into();
    };
    let minutes = (now - then).max(0) / 60_000;
    if minutes < 1 {
        return "<1 min".into();
    }
    if minutes < 60 {
        return format!("{minutes} min");
    }
    let hours = (minutes + 30) / 60;
    if hours < 48 {
        format!("{hours} h")
    } else {
        format!("{} d", (hours + 12) / 24)
    }
}

/// The counts in one line.
fn summary(data: &Worktrees) -> String {
    let counts = &data.summary;
    let mut parts = vec![format!("{} registered", counts.registered), format!("{} unregistered", counts.unregistered), format!("{} missing", counts.missing)];
    if counts.orphaned > 0 {
        parts.push(format!("{} not worktrees any more", counts.orphaned));
    }
    if !data.registry.present {
        parts.push("No registry yet".into());
    }
    if let Some(ignored) = data.registry.ignored.filter(|ignored| *ignored > 0) {
        parts.push(format!("{} kept", plural(ignored as usize, "unreadable entry", "unreadable entries")));
    }
    parts.join(" · ")
}

fn page(theme: &Theme, store: &Store, data: &Worktrees, selected: Option<usize>, focused: bool, area_width: u16) -> Page<usize> {
    let repo = store.current_repo();
    let name = repo.map(|repo| text::owned(crate::ui::short_name(&repo.name))).unwrap_or_else(|| "this repository".into());
    let mut page = PageBuilder::new(area_width);
    let width = page.width();
    page.line(Line::styled("Worktrees", theme.heading()));
    page.line(Line::styled(format!("Every worktree of {name}, with the agent that made it and why. Agents record their worktrees with agentctl worktrees add; this view only reads."), theme.muted()));
    page.line(Line::styled(summary(data), theme.text()));
    if let Some(problem) = &data.registry.problem {
        page.text(widgets::error_lines(theme, &format!("Registry unreadable: {problem}")));
    }
    if data.worktrees.is_empty() {
        page.blank();
        page.line(Line::styled("No worktrees", theme.heading()));
        page.line(Line::styled("Git lists no worktree for this repository.", theme.muted()));
    }
    let now = now_ms();
    for (index, row) in data.worktrees.iter().enumerate() {
        page.blank();
        let start = page.rows();
        let chosen = selected == Some(index);
        let (label, tone, hint) = state_label(&row.state);
        let style = match chosen {
            true if focused => theme.focused(),
            true => theme.selected(),
            false => theme.heading(),
        };
        let mut head = vec![Span::styled(if chosen { "▶ " } else { "  " }, theme.tone(Tone::Accent)), Span::styled(text::owned(&row.name), style)];
        if row.current {
            head.push(Span::styled("  picked", theme.tone(Tone::Info)));
        }
        head.push(Span::raw("  "));
        head.push(widgets::tone_pill(theme, tone, label));
        let made = if row.created_at.is_empty() { String::new() } else { age(&row.created_at, now) };
        page.laid(with_right(0, Line::from(head), Line::styled(made, theme.muted()), width));
        let mut place = vec![row.location.clone().unwrap_or_else(|| "outside the repository's folder".into()), if row.branch.is_empty() { "—".into() } else { row.branch.clone() }];
        if !row.head.is_empty() {
            place.push(row.head.chars().take(10).collect());
        }
        if !row.base.is_empty() {
            place.push(format!("from {}", row.base));
            if !row.base_commit.is_empty() && !row.base_commit.starts_with(&row.base) {
                place.push(row.base_commit.clone());
            }
        }
        page.indented(4, Line::styled(text::owned(&place.join(" · ")), theme.muted()));
        if !row.agent.is_empty() || !row.why.is_empty() {
            let agent = if row.agent.is_empty() { "—" } else { &row.agent };
            let why = if row.why.is_empty() { "—" } else { &row.why };
            page.indented(4, Line::from(vec![Span::styled(format!("{}: ", text::clean(agent)), theme.muted()), Span::styled(text::owned(why), theme.text())]));
        }
        if !hint.is_empty() {
            page.indented(4, Line::styled(hint, theme.muted()));
        }
        if let Some(command) = fix(row, repo) {
            page.indented(4, widgets::command(theme, &command));
        }
        page.item(index, start);
    }
    page.blank();
    page.line(Line::styled("New worktree", theme.kicker()));
    page.line(Line::styled("One task, one worktree, one branch", theme.heading()));
    page.line(Line::styled("Makes the worktree on a new branch with git worktree add, then records who made it and why. A relative path is taken from the repository's folder. Pass --base to branch from something other than HEAD.", theme.muted()));
    page.line(widgets::command(theme, &add_command(repo)));
    page.blank();
    page.line(Line::from(vec![Span::styled("Where the record lives. ", theme.heading()), Span::styled("In the repository's git folder (.git/ci-agent-sync/worktrees.json), shared by all of its worktrees and never committed. forget and prune change only that file; no worktree or branch is ever deleted.", theme.muted())]));
    page.line(widgets::command(theme, &format!("./bin/agentctl worktrees list{}", repo_flag(repo))));
    page.finish()
}

#[derive(Default)]
pub struct WorktreesSection {
    repo: Option<String>,
    data: Remote<Worktrees>,
    page: Selector<usize>,
    scroll: ScrollView,
}

impl WorktreesSection {
    fn items(&self) -> Vec<usize> {
        (0..self.data.ready().map_or(0, |data| data.worktrees.len())).collect()
    }

    fn chosen(&self) -> Option<&WorktreeRow> {
        let index = self.page.current(&self.items())?;
        self.data.ready()?.worktrees.get(index)
    }
}

impl Section for WorktreesSection {
    fn open(&mut self, _route: &Route, ctx: &mut Ctx<'_>) {
        if self.repo.as_deref() != Some(ctx.store.repo.as_str()) || matches!(self.data, Remote::NotAsked | Remote::Failed(_)) {
            self.refresh(ctx);
        }
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        let theme = cx.theme;
        let Some(data) = self.data.ready() else {
            let lines = remote_lines(theme, &self.data, "worktrees", |_| Vec::new());
            self.scroll.render(frame, area, &lines, theme);
            return;
        };
        let selected = self.page.current(&self.items());
        let page = page(theme, cx.store, data, selected, cx.focused, area.width);
        self.page.render(frame, area, &page, theme);
    }

    fn handle_key(&mut self, key: KeyEvent, ctx: &mut Ctx<'_>) -> Handled {
        if self.data.ready().is_none() {
            return Handled::from_bool(self.scroll.handle_key(key));
        }
        if !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) {
            match key.code {
                // Copy the chosen row's fix, or the command that makes a new worktree: never run.
                KeyCode::Char('y') => {
                    match self.chosen().and_then(|row| fix(row, ctx.store.current_repo())) {
                        Some(command) => ctx.copy(command),
                        None => ctx.toast(Tone::Info, "This worktree needs no fix."),
                    }
                    return Handled::Yes;
                }
                KeyCode::Char('n') => {
                    ctx.copy(add_command(ctx.store.current_repo()));
                    return Handled::Yes;
                }
                _ => {}
            }
        }
        let items = self.items();
        Handled::from_bool(self.page.handle_key(key, &items))
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _ctx: &mut Ctx<'_>) -> Handled {
        if self.data.ready().is_none() {
            return Handled::from_bool(self.scroll.handle_mouse(mouse));
        }
        if self.page.wheel(mouse) {
            return Handled::Yes;
        }
        match self.page.click(mouse) {
            Some(index) => {
                self.page.select(index);
                Handled::Yes
            }
            None => Handled::No,
        }
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, _ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        match message.downcast::<Loaded>() {
            Ok(loaded) => {
                if self.repo.as_deref() == Some(loaded.repo.as_str()) {
                    self.data = Remote::from_result(loaded.result);
                }
                None
            }
            Err(other) => Some(other),
        }
    }

    fn refresh(&mut self, ctx: &mut Ctx<'_>) {
        let repo = ctx.store.repo.clone();
        self.repo = Some(repo.clone());
        if ctx.spawn(ViewId::Setup, move |api| {
            let result = api.worktrees(&repo);
            Loaded { repo, result }
        }) {
            self.data = Remote::Loading;
            self.page.reset();
        }
    }

    fn repo_changed(&mut self) {
        self.repo = None;
        self.data = Remote::NotAsked;
        self.page.reset();
        self.scroll.offset = 0;
    }

    fn hints(&self) -> Vec<Hint> {
        vec![("↑↓", "choose"), ("y", "copy the fix"), ("n", "copy new worktree")]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::backend::TestBackend;
    use ratatui::Terminal;
    use std::time::Instant;

    fn repo(is_self: bool) -> Repo {
        Repo { name: "demo-notes".into(), display: "~/devel/ci/demo-notes".into(), is_self, ..Repo::default() }
    }

    #[test]
    fn writes_the_fixes_like_the_web_console() {
        let data: Worktrees = serde_json::from_str(include_str!("../../../tests/fixtures/worktrees.json")).unwrap();
        let other = repo(false);
        let fixes: Vec<Option<String>> = data.worktrees.iter().map(|row| fix(row, Some(&other))).collect();
        assert_eq!(fixes[0], None);
        assert_eq!(fixes[1], None);
        assert_eq!(fixes[2].as_deref(), Some("./bin/agentctl worktrees record ../demo-notes-spike --repo ~/devel/ci/demo-notes --agent <who> --why \"<what it is for>\""));
        let missing = WorktreeRow { name: "gone".into(), state: "missing".into(), ..WorktreeRow::default() };
        assert_eq!(fix(&missing, Some(&other)).as_deref(), Some("git -C ~/devel/ci/demo-notes worktree prune && ./bin/agentctl worktrees prune --repo ~/devel/ci/demo-notes"));
        assert_eq!(fix(&missing, Some(&repo(true))).as_deref(), Some("git worktree prune && ./bin/agentctl worktrees prune"));
        let far = WorktreeRow { name: "far away".into(), state: "orphaned".into(), ..WorktreeRow::default() };
        assert_eq!(fix(&far, None).as_deref(), Some("./bin/agentctl worktrees forget '<path to far away>'"));
        assert_eq!(add_command(Some(&other)), "./bin/agentctl worktrees add ../demo-notes-<task> --repo ~/devel/ci/demo-notes --branch <owner>/<task> --agent claude-code --why \"<what it is for, in one line>\"");
    }

    #[test]
    fn draws_a_row_per_worktree_with_its_fix() {
        let data: Worktrees = serde_json::from_str(include_str!("../../../tests/fixtures/worktrees.json")).unwrap();
        let mut store = Store::new("test".into());
        store.repos = vec![Repo { id: "demo-notes".into(), ..repo(false) }];
        store.repo = "demo-notes".into();
        let theme = Theme::plain();
        let mut section = WorktreesSection { data: Remote::Ready(data), ..WorktreesSection::default() };
        for (width, height) in [(59, 40), (95, 40)] {
            let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
            terminal.draw(|frame| section.render(frame, frame.area(), &RenderCtx { store: &store, theme: &theme, focused: true, now: Instant::now(), spinner: "⠋" })).unwrap();
            let buffer = terminal.backend().buffer();
            let all: String = (0..height).map(|y| (0..width).map(|x| buffer[(x, y)].symbol().to_string()).collect::<String>() + "\n").collect();
            for wanted in ["1 registered · 1 unregistered · 0 missing", "▶ demo-notes  picked", "✓ registered", "claude-code: Rewrite the setup guide", "! unregistered", "worktrees record ../demo-notes-spike", "New worktree"] {
                assert!(all.contains(wanted), "{wanted:?} at {width}x{height}\n{all}");
            }
        }
    }

    #[test]
    fn says_how_long_ago_a_worktree_was_made() {
        let made = "2026-12-03T20:00:00.000Z";
        let at = parse_time(made).unwrap();
        assert_eq!(age(made, at + 20_000), "<1 min");
        assert_eq!(age(made, at + 5 * 60_000), "5 min");
        assert_eq!(age(made, at + 90 * 60_000), "2 h");
        assert_eq!(age(made, at + 49 * 3_600_000), "2 d");
        assert_eq!(age("", at), "—");
    }
}
