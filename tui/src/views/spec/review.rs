//! Review: what changed in the specs since the last sign-off (`spec/lock.json`), each finding
//! with its diff. Signing off (`api::Client::spec_accept`, after a confirm that lists the
//! findings; a person's step, never an agent's) belongs here.

use std::any::Any;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{ApiResult, ReviewDiff};
use crate::store::Remote;
use crate::text;
use crate::theme::Tone;
use crate::views::spec::{Pane, Screen};
use crate::views::{plural, remote_lines, Ctx, Handled, RenderCtx, ViewId};
use crate::widgets::diff::{diff_lines, DiffLabels, DiffOptions};
use crate::widgets::{self, ScrollView};

struct Loaded {
    repo: String,
    result: ApiResult<ReviewDiff>,
}

#[derive(Default)]
pub struct ReviewPane {
    repo: Option<String>,
    diff: Remote<ReviewDiff>,
    scroll: ScrollView,
}

impl ReviewPane {
    fn load(&mut self, repo: &str, ctx: &mut Ctx<'_>) {
        if self.repo.as_deref() != Some(repo) {
            self.diff = Remote::NotAsked;
            self.scroll.scroll_to_top();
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
}

impl Pane for ReviewPane {
    fn enter(&mut self, screen: &Screen<'_>, arriving: bool, ctx: &mut Ctx<'_>) {
        if arriving {
            self.scroll.scroll_to_top();
        }
        // The findings come with the specs; the diffs load with them.
        self.load(screen.repo, ctx);
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, screen: &Screen<'_>) {
        let theme = cx.theme;
        let review = &screen.payload.review;
        let count = review.findings.len();
        let mine = review.findings.iter().filter(|finding| finding.spec_file.is_some() && finding.spec_file.as_deref() == screen.file()).count();
        let head = if !review.lock_present {
            Line::styled("No spec/lock.json yet: the first sign-off creates it.", theme.tone(Tone::Warn))
        } else {
            let here = if screen.entry.is_some() { format!("; {mine} in this spec") } else { String::new() };
            let awaits = if count == 1 { "awaits" } else { "await" };
            Line::styled(format!("{} in this repository {awaits} sign-off{here}.", plural(count, "change", "changes")), theme.tone(if count > 0 { Tone::Warn } else { Tone::Ok }))
        };
        let mut lines = vec![head];
        for finding in &review.findings {
            let mut spans = vec![widgets::pill(theme, &finding.kind), Span::raw(" "), Span::styled(text::owned(&finding.key), theme.heading())];
            if !finding.detail.is_empty() {
                spans.push(Span::styled(format!("  {}", text::clean(&finding.detail)), theme.muted()));
            }
            lines.push(Line::from(spans));
        }
        lines.push(Line::default());
        lines.extend(remote_lines(theme, &self.diff, "review diffs", |diff| {
            let mut lines = Vec::new();
            if !diff.lock.file.is_empty() {
                let mut about = format!("Compared with {}", diff.lock.file);
                if let Some(commit) = &diff.lock.commit {
                    about.push_str(&format!(" at {}", commit.chars().take(12).collect::<String>()));
                }
                if let Some(subject) = &diff.lock.subject {
                    about.push_str(&format!(" ({subject})"));
                }
                lines.push(Line::styled(text::owned(&about), theme.muted()));
            }
            if let Some(reason) = &diff.reason {
                lines.push(Line::styled(text::owned(reason), theme.muted()));
            }
            for finding in &diff.diffs {
                lines.push(Line::default());
                let title = if finding.section.is_empty() { finding.path.clone() } else { format!("{} · {}", finding.path, finding.section) };
                lines.push(Line::from(vec![Span::styled(text::owned(&title), theme.heading()), Span::styled(format!("  {}", text::clean(&finding.kinds.join(", "))), theme.muted())]));
                if let Some(reason) = &finding.reason {
                    lines.push(Line::styled(text::owned(reason), theme.muted()));
                }
                if !finding.lines.is_empty() {
                    lines.extend(diff_lines(theme, &finding.lines, DiffLabels { removed: "signed off", added: "now" }, DiffOptions::default()));
                }
                if finding.truncated == Some(true) {
                    lines.push(Line::styled("The diff is cut short by the server; the command below shows all of it.", theme.tone(Tone::Warn)));
                }
            }
            lines
        }));
        lines.push(Line::default());
        lines.push(Line::styled("In a terminal:", theme.muted()));
        lines.push(widgets::command(theme, &screen.in_repo("agentctl review")));
        self.scroll.render(frame, area, &lines, theme);
    }

    fn handle_key(&mut self, key: KeyEvent, screen: &Screen<'_>, ctx: &mut Ctx<'_>) -> Handled {
        if key.code == KeyCode::Char('y') && key.modifiers == KeyModifiers::NONE {
            ctx.copy(screen.in_repo("agentctl review"));
            return Handled::Yes;
        }
        Handled::from_bool(self.scroll.handle_key(key))
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _screen: &Screen<'_>, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_mouse(mouse))
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, _ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        let loaded = match message.downcast::<Loaded>() {
            Ok(loaded) => *loaded,
            Err(other) => return Some(other),
        };
        if self.repo.as_deref() == Some(loaded.repo.as_str()) {
            self.diff = Remote::from_result(loaded.result);
        }
        None
    }
}
