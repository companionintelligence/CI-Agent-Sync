//! Skills: the first-party skills every harness reads (audit-first: read the SKILL.md, pin the
//! commit you reviewed, then install or link), the default skills and reviewed packs upstream,
//! and the read-only plan of where each default skill is installed on this machine. Linking
//! the skills into a repository (`api::Client::link_plan`, then `skills_link` after a confirm
//! that lists every link) belongs here. The route's `skill` brings a skill into view.

use std::any::Any;

use ratatui::crossterm::event::{KeyEvent, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{ApiResult, SkillsPlan};
use crate::store::Remote;
use crate::text;
use crate::theme::Tone;
use crate::views::{remote_lines, Ctx, Handled, Hint, RenderCtx, Route, View, ViewId};
use crate::widgets::{self, ScrollView};

struct PlanLoaded(ApiResult<SkillsPlan>);

const HARDENING: [&str; 5] = ["bug-review", "make-it-secure", "make-it-faster", "make-it-better", "make-it-complete"];

#[derive(Default)]
pub struct SkillsView {
    plan: Remote<SkillsPlan>,
    scroll: ScrollView,
    focus: Option<String>,
}

impl View for SkillsView {
    fn id(&self) -> ViewId {
        ViewId::Skills
    }

    fn enter(&mut self, route: &Route, ctx: &mut Ctx<'_>) {
        self.focus = route.param("skill").map(str::to_string);
        if matches!(self.plan, Remote::NotAsked | Remote::Failed(_)) {
            self.refresh(ctx);
        }
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        let theme = cx.theme;
        let Some(catalog) = &cx.store.catalog else {
            self.scroll.render(frame, area, &[widgets::loading_line(theme, "the catalog")], theme);
            return;
        };
        let skills = &catalog.skills;
        let mut lines = widgets::heading(theme, "Skills", &format!("{} first-party skills", skills.first_party.len()));
        lines.push(Line::styled("Open Agent Skills that every harness reads. Installs stay audit-first: read the SKILL.md, pin the commit you reviewed, then install or link.", theme.muted()));
        let mut focus_line = None;
        for skill in &skills.first_party {
            lines.push(Line::default());
            if self.focus.as_deref() == Some(skill.id.as_str()) {
                focus_line = Some(lines.len());
            }
            let mut spans = vec![Span::styled(text::owned(&skill.name), theme.heading())];
            if let Some(step) = HARDENING.iter().position(|id| *id == skill.id) {
                spans.push(Span::raw("  "));
                spans.push(widgets::tone_pill(theme, Tone::Accent, &format!("hardening {}/5", step + 1)));
            }
            lines.push(Line::from(spans));
            lines.extend(widgets::paragraph(&skill.purpose, theme.text()));
            if !skill.load_when.is_empty() {
                lines.push(widgets::kv(theme, "Load when", &skill.load_when));
            }
            lines.push(Line::styled(format!("{} · {} lines", text::clean(&skill.path), skill.lines), theme.muted()));
        }
        lines.push(Line::default());
        lines.extend(widgets::heading(theme, "On this machine", "Default skills and packs by harness"));
        lines.extend(remote_lines(theme, &self.plan, "skills plan", |plan| {
            let mut lines = Vec::new();
            for row in &plan.rows {
                lines.push(Line::from(vec![widgets::pill(theme, &row.status.replace('_', " ")), Span::styled(format!(" {} ", text::clean(&row.skill)), theme.heading()), Span::styled(format!("in {}", text::clean(&row.harness)), theme.muted())]));
                if !row.action.is_empty() {
                    lines.push(Line::styled(format!("    {}", text::clean(&row.action)), theme.muted()));
                }
            }
            lines.push(Line::styled("Read-only: the plan never installs.", theme.muted()));
            lines
        }));
        lines.push(Line::default());
        lines.extend(widgets::heading(theme, "Upstream", "Default skills and reviewed packs"));
        for skill in &skills.defaults {
            lines.push(Line::from(vec![Span::styled(text::owned(&skill.id), theme.heading()), Span::styled(format!(" · {} @ {} · {}", text::clean(&skill.repository), skill.pinned_commit.chars().take(10).collect::<String>(), text::clean(&skill.license)), theme.muted())]));
            lines.push(Line::styled(format!("  {}", text::clean(&skill.purpose)), theme.text()));
        }
        for pack in &skills.packs {
            lines.push(Line::from(vec![Span::styled(text::owned(&pack.id), theme.heading()), Span::styled(format!(" · {} included, {} excluded · {} @ {}", pack.included, pack.excluded, text::clean(&pack.repository), pack.pinned_commit.chars().take(10).collect::<String>()), theme.muted())]));
            lines.push(Line::styled(format!("  {}", text::clean(&pack.purpose)), theme.text()));
        }
        lines.push(Line::default());
        lines.push(widgets::command(theme, "./bin/agentctl skills plan"));
        if let (Some(line), Some(_)) = (focus_line, self.focus.take()) {
            self.scroll.offset = text::wrapped_height(&lines[..line], area.width.saturating_sub(1) as usize);
        }
        self.scroll.render(frame, area, &lines, theme);
    }

    fn handle_key(&mut self, key: KeyEvent, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_key(key))
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_mouse(mouse))
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, _ctx: &mut Ctx<'_>) {
        if let Ok(loaded) = message.downcast::<PlanLoaded>() {
            self.plan = Remote::from_result(loaded.0);
        }
    }

    fn refresh(&mut self, ctx: &mut Ctx<'_>) {
        if ctx.spawn(ViewId::Skills, |api| PlanLoaded(api.skills_plan())) {
            self.plan = Remote::Loading;
        }
    }

    fn hints(&self) -> Vec<Hint> {
        vec![("↑↓", "scroll")]
    }
}
