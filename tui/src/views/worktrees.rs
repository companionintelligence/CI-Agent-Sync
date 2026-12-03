//! Worktrees: every git worktree of the chosen repository, with the agent that made it and
//! why (`agentctl worktrees`). Read-only: commands that put a row right are copied, never
//! run. The server names a worktree by its folder or its path from the repository, never by
//! an absolute path.

use std::any::Any;

use ratatui::crossterm::event::{KeyCode, KeyEvent, MouseEvent};
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use ratatui::Frame;

use crate::api::{ApiResult, WorktreeRow, Worktrees};
use crate::store::Remote;
use crate::text;
use crate::theme::{tone_glyph, Tone};
use crate::views::{remote_lines, Ctx, Handled, Hint, RenderCtx, Route, View, ViewId};
use crate::widgets::table::{Column, TableView};
use crate::widgets::{self, ScrollView};

struct Loaded {
    repo: String,
    result: ApiResult<Worktrees>,
}

/// A state's label, tone and what it means, as the web console's worktree states.
pub fn state_label(state: &str) -> (&'static str, Tone) {
    match state {
        "main" => ("main checkout", Tone::Muted),
        "registered" => ("registered", Tone::Ok),
        "unregistered" => ("unregistered", Tone::Warn),
        "missing" => ("missing", Tone::Error),
        "orphaned" => ("not a worktree", Tone::Warn),
        _ => ("unknown", Tone::Muted),
    }
}

/// POSIX single quotes when a word needs them.
pub fn shell_word(value: &str) -> String {
    if value.chars().all(|c| c.is_ascii_alphanumeric() || "._/~@+-".contains(c)) {
        return value.to_string();
    }
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// The command that puts a row right, as the web console's: none for a healthy row.
pub fn fix(row: &WorktreeRow, repo_flag: &str) -> Option<String> {
    let place = || row.location.clone().unwrap_or_else(|| format!("<path to {}>", row.name));
    match row.state.as_str() {
        "unregistered" => Some(format!("./bin/agentctl worktrees record {}{repo_flag} --agent <who> --why \"<what it is for>\"", shell_word(&place()))),
        "missing" => Some(if row.agent.is_empty() { "git worktree prune".to_string() } else { format!("./bin/agentctl worktrees prune{repo_flag}") }),
        "orphaned" => Some(format!("./bin/agentctl worktrees forget {}{repo_flag}", shell_word(&place()))),
        _ => None,
    }
}

#[derive(Default)]
pub struct WorktreesView {
    repo: Option<String>,
    data: Remote<Worktrees>,
    table: TableView,
    scroll: ScrollView,
}

impl WorktreesView {
    fn repo_flag(cx_repo: Option<&crate::api::Repo>) -> String {
        match cx_repo {
            Some(repo) if !repo.is_self => format!(" --repo {}", shell_word(&repo.display)),
            _ => String::new(),
        }
    }
}

impl View for WorktreesView {
    fn id(&self) -> ViewId {
        ViewId::Worktrees
    }

    fn enter(&mut self, _route: &Route, ctx: &mut Ctx<'_>) {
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
        let summary = &data.summary;
        let mut head = vec![
            Line::from(vec![Span::styled(format!("Every worktree of {}", text::clean(&data.repo.name)), theme.heading()), Span::styled(", with the agent that made it and why.", theme.muted())]),
            Line::styled(format!("{} registered · {} unregistered · {} missing · {} not a worktree", summary.registered, summary.unregistered, summary.missing, summary.orphaned), theme.muted()),
        ];
        if let Some(problem) = &data.registry.problem {
            head.extend(widgets::error_lines(theme, problem));
        }
        let columns = [Column::new("Worktree", 10).grow(2), Column::new("State", 8).max(16), Column::new("Branch", 8).grow(2), Column::new("Agent", 6).max(14), Column::new("Why", 10).grow(3)];
        let rows: Vec<Vec<Line<'static>>> = data
            .worktrees
            .iter()
            .map(|row| {
                let (label, tone) = state_label(&row.state);
                let name = if row.current { format!("{} (here)", row.name) } else { row.name.clone() };
                vec![
                    Line::styled(text::owned(&name), theme.text()),
                    Line::styled(format!("{} {label}", tone_glyph(tone)), theme.tone(tone)),
                    Line::styled(text::owned(&row.branch), theme.text()),
                    Line::styled(text::owned(if row.agent.is_empty() { "—" } else { &row.agent }), theme.text()),
                    Line::styled(text::owned(if row.why.is_empty() { "—" } else { &row.why }), theme.muted()),
                ]
            })
            .collect();
        let selected = self.table.selected().and_then(|index| data.worktrees.get(index));
        let repo_flag = WorktreesView::repo_flag(cx.store.current_repo());
        let mut foot: Vec<Line<'static>> = Vec::new();
        if let Some(row) = selected {
            let mut detail = vec![format!("head {}", row.head.chars().take(10).collect::<String>())];
            if !row.base.is_empty() {
                detail.push(format!("from {}", row.base));
            }
            if !row.created_at.is_empty() {
                detail.push(format!("made {}", row.created_at));
            }
            foot.push(Line::styled(text::owned(&detail.join(" · ")), theme.muted()));
            if let Some(command) = fix(row, &repo_flag) {
                foot.push(widgets::command(theme, &command));
            }
        }
        foot.push(widgets::command(theme, &format!("./bin/agentctl worktrees list{repo_flag}")));
        let foot = crate::ui::wrap_all(&foot, area.width as usize);
        let [head_area, table_area, foot_area] = Layout::vertical([Constraint::Length(head.len() as u16), Constraint::Min(3), Constraint::Length(foot.len() as u16 + 1)]).areas(area);
        frame.render_widget(Paragraph::new(crate::ui::wrap_all(&head, area.width as usize)), head_area);
        if rows.is_empty() {
            frame.render_widget(Paragraph::new(Line::styled("No worktree is listed.", theme.muted())), table_area);
        } else {
            self.table.render(frame, table_area, theme, &columns, &rows, cx.focused);
        }
        frame.render_widget(Paragraph::new(foot), Rect { y: foot_area.y + 1, height: foot_area.height.saturating_sub(1), ..foot_area });
    }

    fn handle_key(&mut self, key: KeyEvent, ctx: &mut Ctx<'_>) -> Handled {
        if self.data.ready().is_none() {
            return Handled::from_bool(self.scroll.handle_key(key));
        }
        if key.code == KeyCode::Char('y') {
            // Copy the fix for the selected row (never run).
            let repo_flag = WorktreesView::repo_flag(ctx.store.current_repo());
            let command = self.data.ready().and_then(|data| self.table.selected().and_then(|index| data.worktrees.get(index))).and_then(|row| fix(row, &repo_flag));
            match command {
                Some(command) => ctx.copy(command),
                None => ctx.toast(Tone::Info, "This worktree needs no fix."),
            }
            return Handled::Yes;
        }
        Handled::from_bool(self.table.handle_key(key))
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.table.handle_mouse(mouse).is_some() || self.scroll.handle_mouse(mouse))
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, _ctx: &mut Ctx<'_>) {
        if let Ok(loaded) = message.downcast::<Loaded>() {
            if self.repo.as_deref() == Some(loaded.repo.as_str()) {
                self.data = Remote::from_result(loaded.result);
            }
        }
    }

    fn refresh(&mut self, ctx: &mut Ctx<'_>) {
        let repo = ctx.store.repo.clone();
        self.repo = Some(repo.clone());
        if ctx.spawn(ViewId::Worktrees, move |api| {
            let result = api.worktrees(&repo);
            Loaded { repo, result }
        }) {
            self.data = Remote::Loading;
            self.table = TableView::new();
        }
    }

    fn hints(&self) -> Vec<Hint> {
        vec![("↑↓", "choose"), ("y", "copy the fix")]
    }
}
