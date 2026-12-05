//! Install the verification tools: the pinned formal tools by ring (adopt, trial, assess,
//! hold) and, after a probe, what this machine has installed. The probe
//! (`/api/console/toolchains`) runs each tool's version command with a timeout and installs
//! nothing; it runs when the section opens the first time, on `r` and on `p`.

use std::any::Any;

use ratatui::crossterm::event::{KeyEvent, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{ApiResult, Toolchains};
use crate::store::{Remote, Store};
use crate::text;
use crate::views::setup::Section;
use crate::views::{outcome, remote_lines, Ctx, Handled, Hint, RenderCtx, Route, ViewId};
use crate::widgets::{self, ScrollView};

struct Probed(ApiResult<Toolchains>);

#[derive(Default)]
pub struct ToolsSection {
    probe: Remote<Toolchains>,
    scroll: ScrollView,
}

const RINGS: [(&str, &str); 4] = [("adopt", "Adopt · Use by default"), ("trial", "Trial · Use on real work, with the pins"), ("assess", "Assess · Read about it, try it aside"), ("hold", "Hold · Do not start new work with it")];

impl Section for ToolsSection {
    fn open(&mut self, _route: &Route, ctx: &mut Ctx<'_>) {
        if matches!(self.probe, Remote::NotAsked) {
            self.refresh(ctx);
        }
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        let theme = cx.theme;
        let mut lines = vec![
            Line::styled("Toolchains", theme.heading()),
            Line::styled("Every check runs a pinned version with telemetry off. The probe runs each tool's version command with a timeout; it installs nothing.", theme.muted()),
        ];
        let probe = self.probe.ready();
        if let Some(catalog) = &cx.store.catalog {
            for (ring, title) in RINGS {
                let tools: Vec<_> = catalog.toolchains.iter().filter(|tool| tool.ring == ring).collect();
                if tools.is_empty() {
                    continue;
                }
                lines.push(Line::default());
                lines.push(Line::styled(title, theme.kicker()));
                for tool in tools {
                    let check = probe.and_then(|probe| probe.checks.iter().find(|check| check.id.trim_start_matches("toolchain.") == tool.id));
                    let mut spans = vec![Span::styled(text::owned(&tool.name), theme.heading()), Span::styled(format!("  {} {}", text::clean(&tool.kind), text::clean(&tool.version)), theme.muted())];
                    if let Some(check) = check {
                        spans.push(Span::raw("  "));
                        spans.push(widgets::pill(theme, &check.status));
                    }
                    lines.push(Line::from(spans));
                    lines.push(Line::styled(format!("  {}", text::clean(&tool.purpose)), theme.text()));
                    if let Some(check) = check {
                        lines.push(Line::styled(format!("  {}", text::clean(&check.detail)), theme.muted()));
                    }
                    if tool.traps > 0 {
                        lines.push(Line::styled(format!("  {} known trap{} in toolchains.yaml", tool.traps, if tool.traps == 1 { "" } else { "s" }), theme.muted()));
                    }
                }
            }
        }
        lines.push(Line::default());
        match &self.probe {
            Remote::NotAsked => lines.push(Line::styled("This machine: not probed yet (p checks again).", theme.muted())),
            other => lines.extend(remote_lines(theme, other, "probe results", |probe| {
                let installed = probe.checks.iter().filter(|check| check.status == "ok").count();
                vec![Line::styled(format!("This machine: {installed} of {} installed (p checks again).", probe.checks.len()), theme.muted())]
            })),
        }
        lines.push(widgets::command(theme, "./bin/agentctl spec toolchains"));
        self.scroll.render(frame, area, &lines, theme);
    }

    fn handle_key(&mut self, key: KeyEvent, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_key(key))
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_mouse(mouse))
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, _ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        match message.downcast::<Probed>() {
            Ok(probed) => {
                self.probe = Remote::from_result(probed.0);
                None
            }
            Err(other) => Some(other),
        }
    }

    fn refresh(&mut self, ctx: &mut Ctx<'_>) {
        if self.probe.is_loading() {
            return;
        }
        let started = ctx.track("Probe toolchains", ViewId::Setup, |api| Probed(api.toolchains()), |probed| {
            outcome(&probed.0, |value| format!("{} of {} installed", value.checks.iter().filter(|check| check.status == "ok").count(), value.checks.len()))
        });
        if started {
            self.probe = Remote::Loading;
        }
    }

    fn copy_command(&self, _store: &Store) -> Option<String> {
        Some("./bin/agentctl spec toolchains".into())
    }

    fn hints(&self) -> Vec<Hint> {
        vec![("↑↓", "scroll"), ("p", "check tools again"), ("y", "copy")]
    }
}
