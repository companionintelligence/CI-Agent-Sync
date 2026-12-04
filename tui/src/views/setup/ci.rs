//! Add the CI check: whether the repository runs the spec check on its pull requests, and the
//! command that adds the workflow. The console never writes it.

use ratatui::crossterm::event::{KeyEvent, MouseEvent};
use ratatui::layout::Rect;
use ratatui::Frame;

use crate::status::SetupStepId;
use crate::views::setup::{step_lines, Section};
use crate::views::{Ctx, Handled, RenderCtx};
use crate::widgets::ScrollView;

#[derive(Default)]
pub struct CiSection {
    scroll: ScrollView,
}

impl Section for CiSection {
    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        let lines = step_lines(cx, SetupStepId::Ci, Some("The console never writes the workflow; run the command in a terminal."));
        self.scroll.render(frame, area, &lines, cx.theme);
    }

    fn handle_key(&mut self, key: KeyEvent, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_key(key))
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_mouse(mouse))
    }
}
