//! The Split lens: the stories and the state graph side by side (stacked in a narrow
//! terminal). Left and Right move between the two; each scrolls on its own.

use ratatui::crossterm::event::{KeyCode, KeyEvent, MouseEvent};
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::text::Line;
use ratatui::widgets::Paragraph;
use ratatui::Frame;

use crate::views::specs::states::state_lines;
use crate::views::specs::stories::story_lines;
use crate::views::specs::{Lens, LensCtx};
use crate::views::{Ctx, Handled, Hint, RenderCtx};
use crate::widgets::ScrollView;

#[derive(Default)]
pub struct SplitLens {
    stories: ScrollView,
    states: ScrollView,
    /// The states side has the keys.
    right: bool,
}

impl Lens for SplitLens {
    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, lens: &LensCtx<'_>) {
        let Some(spec) = lens.spec else {
            return;
        };
        let theme = cx.theme;
        let (left_area, right_area) = if area.width >= 90 {
            let [left, _, right] = Layout::horizontal([Constraint::Percentage(55), Constraint::Length(2), Constraint::Min(1)]).areas(area);
            (left, right)
        } else {
            let [left, _, right] = Layout::vertical([Constraint::Percentage(55), Constraint::Length(1), Constraint::Min(1)]).areas(area);
            (left, right)
        };
        let title = |label: &str, active: bool| Line::styled(format!("{}{label}", if active { "› " } else { "  " }), if active && cx.focused { theme.focused() } else { theme.kicker() });
        let [left_title, left_body] = Layout::vertical([Constraint::Length(1), Constraint::Min(1)]).areas(left_area);
        let [right_title, right_body] = Layout::vertical([Constraint::Length(1), Constraint::Min(1)]).areas(right_area);
        frame.render_widget(Paragraph::new(title("STORIES", !self.right)), left_title);
        frame.render_widget(Paragraph::new(title("STATES", self.right)), right_title);
        let (stories, _) = story_lines(theme, spec, lens.rule);
        self.stories.render(frame, left_body, &stories, theme);
        let states = state_lines(theme, spec, lens.rule);
        self.states.render(frame, right_body, &states, theme);
    }

    fn handle_key(&mut self, key: KeyEvent, _lens: &LensCtx<'_>, _ctx: &mut Ctx<'_>) -> Handled {
        match key.code {
            KeyCode::Right if !self.right => {
                self.right = true;
                Handled::Yes
            }
            KeyCode::Left if self.right => {
                self.right = false;
                Handled::Yes
            }
            _ => Handled::from_bool(if self.right { self.states.handle_key(key) } else { self.stories.handle_key(key) }),
        }
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _lens: &LensCtx<'_>, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.stories.handle_mouse(mouse) || self.states.handle_mouse(mouse))
    }

    fn hints(&self) -> Vec<Hint> {
        vec![("←→", "side"), ("↑↓", "scroll")]
    }
}
