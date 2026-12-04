//! Skills: the first-party skills every harness reads (audit-first: read the SKILL.md, pin the
//! commit you reviewed, then install or link), each with its install step for the harness `h`
//! picks, the read-only plan of where each default skill is installed on this machine, and the
//! upstream skills and packs. The route's `skill` brings a skill into view.

use std::any::Any;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{ApiResult, SkillsPlan};
use crate::store::{Remote, Store};
use crate::text;
use crate::theme::Tone;
use crate::views::setup::Section;
use crate::views::{remote_lines, Ctx, Handled, Hint, RenderCtx, Route, ViewId};
use crate::widgets::{self, ScrollView};

struct PlanLoaded(ApiResult<SkillsPlan>);

const HARDENING: [&str; 5] = ["bug-review", "make-it-secure", "make-it-faster", "make-it-better", "make-it-complete"];

/// The harnesses a skill can be installed for, as the web console's "Install for".
const HARNESSES: [&str; 12] = ["claude", "codex", "opencode", "gemini", "copilot", "hermes", "openclaw", "pi", "vscode", "antigravity", "aider-desk", "chatgpt"];

#[derive(Default)]
pub struct SkillsSection {
    plan: Remote<SkillsPlan>,
    harness: usize,
    scroll: ScrollView,
    focus: Option<String>,
}

impl Section for SkillsSection {
    fn open(&mut self, route: &Route, ctx: &mut Ctx<'_>) {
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
        let harness = HARNESSES[self.harness % HARNESSES.len()];
        let mut lines = vec![
            Line::styled(format!("Skills · {}", skills.first_party.len()), theme.heading()),
            Line::styled("Open Agent Skills that every harness reads. Installs stay audit-first: read the SKILL.md, pin the commit you reviewed, then install or link.", theme.muted()),
            Line::from(vec![Span::styled("Install for ", theme.muted()), Span::styled(harness, theme.heading()), Span::styled("  (h changes)", theme.muted())]),
        ];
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
            match skill.installs.get(harness).filter(|step| !step.is_empty()) {
                Some(step) => lines.push(widgets::command(theme, &step.replace("{commit}", "<reviewed-commit-sha>"))),
                None => lines.push(Line::styled(format!("No reviewed install step for {harness}."), theme.muted())),
            }
        }
        lines.push(Line::default());
        lines.push(Line::styled("On this machine", theme.heading()));
        lines.push(Line::styled("Default skills and packs by harness", theme.muted()));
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
        lines.push(Line::styled("Upstream", theme.heading()));
        lines.push(Line::styled("Default skills and reviewed packs", theme.muted()));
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
        if let Some(line) = focus_line {
            self.scroll.offset = text::wrapped_height(&lines[..line], usize::from(area.width.saturating_sub(1)));
            self.focus = None;
        }
        self.scroll.render(frame, area, &lines, theme);
    }

    fn handle_key(&mut self, key: KeyEvent, _ctx: &mut Ctx<'_>) -> Handled {
        if key.code == KeyCode::Char('h') && !key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) {
            self.harness = (self.harness + 1) % HARNESSES.len();
            return Handled::Yes;
        }
        Handled::from_bool(self.scroll.handle_key(key))
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_mouse(mouse))
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, _ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        match message.downcast::<PlanLoaded>() {
            Ok(loaded) => {
                self.plan = Remote::from_result(loaded.0);
                None
            }
            Err(other) => Some(other),
        }
    }

    fn refresh(&mut self, ctx: &mut Ctx<'_>) {
        if ctx.spawn(ViewId::Setup, |api| PlanLoaded(api.skills_plan())) {
            self.plan = Remote::Loading;
        }
    }

    fn copy_command(&self, _store: &Store) -> Option<String> {
        Some("./bin/agentctl skills plan".into())
    }

    fn hints(&self) -> Vec<Hint> {
        vec![("↑↓", "scroll"), ("h", "install for"), ("y", "copy")]
    }
}
