//! The Review lens: what changed in the specs since the last sign-off (`spec/lock.json`),
//! each finding with its diff. Signing off (`api::Client::spec_accept`, after a confirm that
//! lists the findings; a person's step, never an agent's) belongs here.

use std::any::Any;

use ratatui::crossterm::event::{KeyEvent, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{ApiResult, ReviewDiff};
use crate::store::Remote;
use crate::text;
use crate::theme::Tone;
use crate::views::specs::{Lens, LensCtx};
use crate::views::{remote_lines, Ctx, Handled, Hint, RenderCtx, ViewId};
use crate::widgets::diff::{diff_lines, DiffLabels, DiffOptions};
use crate::widgets::{self, ScrollView};

struct ReviewLoaded {
    repo: String,
    result: ApiResult<ReviewDiff>,
}

#[derive(Default)]
pub struct ReviewLens {
    repo: Option<String>,
    diff: Remote<ReviewDiff>,
    scroll: ScrollView,
}

impl ReviewLens {
    fn load(&mut self, repo: &str, ctx: &mut Ctx<'_>) {
        let repo = repo.to_string();
        self.repo = Some(repo.clone());
        if ctx.spawn(ViewId::Specs, move |api| {
            let result = api.review_diff(&repo);
            ReviewLoaded { repo, result }
        }) {
            self.diff = Remote::Loading;
        }
    }
}

impl Lens for ReviewLens {
    fn enter(&mut self, lens: &LensCtx<'_>, ctx: &mut Ctx<'_>) {
        // The findings come with the specs; the diffs load once per repository (and again
        // after a check or a refresh, when the specs reload).
        self.load(lens.repo, ctx);
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, lens: &LensCtx<'_>) {
        let theme = cx.theme;
        let review = &lens.payload.review;
        let count = review.findings.len();
        let mut lines = vec![if review.lock_present {
            Line::styled(format!("{count} change{} in this repository await{} sign-off.", if count == 1 { "" } else { "s" }, if count == 1 { "s" } else { "" }), theme.tone(if count > 0 { Tone::Warn } else { Tone::Ok }))
        } else {
            Line::styled("No spec/lock.json yet: the first sign-off creates it.", theme.tone(Tone::Warn))
        }];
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
        lines.push(widgets::command(theme, "./bin/agentctl spec review --repo ."));
        self.scroll.render(frame, area, &lines, theme);
    }

    fn handle_key(&mut self, key: KeyEvent, _lens: &LensCtx<'_>, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_key(key))
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _lens: &LensCtx<'_>, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_mouse(mouse))
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, _ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        let loaded = match message.downcast::<ReviewLoaded>() {
            Ok(loaded) => loaded,
            Err(other) => return Some(other),
        };
        if self.repo.as_deref() == Some(loaded.repo.as_str()) {
            self.diff = Remote::from_result(loaded.result);
        }
        None
    }

    fn hints(&self) -> Vec<Hint> {
        vec![("↑↓", "scroll")]
    }
}
