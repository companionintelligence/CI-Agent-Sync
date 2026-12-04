//! Connect your agents: where the repository stands, and the command that links the store's
//! skills into it, which the console copies and never runs by itself.

use ratatui::crossterm::event::{KeyEvent, MouseEvent};
use ratatui::layout::Rect;
use ratatui::Frame;

use crate::status::SetupStepId;
use crate::views::setup::{step_lines, Section};
use crate::views::{Ctx, Handled, RenderCtx};
use crate::widgets::ScrollView;

#[derive(Default)]
pub struct AgentsSection {
    scroll: ScrollView,
}

impl Section for AgentsSection {
    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        let lines = step_lines(cx, SetupStepId::Agents, None);
        self.scroll.render(frame, area, &lines, cx.theme);
    }

    fn handle_key(&mut self, key: KeyEvent, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_key(key))
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_mouse(mouse))
    }
}
