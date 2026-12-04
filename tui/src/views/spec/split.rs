//! Side by side: the rules beside the state graph (stacked in a narrow terminal). Left and
//! Right move between the two; the chosen rule is marked on the graph. It holds the Rules tab
//! too, so a rule editor opened on either shows on both, and takes the whole width.

use std::any::Any;

use ratatui::crossterm::event::{KeyCode, KeyEvent, MouseEvent};
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::text::Line;
use ratatui::widgets::Paragraph;
use ratatui::Frame;

use crate::views::spec::rules::{Item, RulesTab};
use crate::views::spec::{graph, Pane, Screen};
use crate::views::{Ctx, Handled, Hint, RenderCtx};
use crate::widgets::ScrollView;

#[derive(Default)]
pub struct SplitPane {
    pub(crate) rules: RulesTab,
    graph: ScrollView,
    /// The graph side has the keys.
    right: bool,
}

impl Pane for SplitPane {
    fn enter(&mut self, screen: &Screen<'_>, arriving: bool, ctx: &mut Ctx<'_>) {
        self.rules.arrive(screen, arriving);
        if !arriving {
            self.rules.check_editor(screen, ctx);
        }
        if arriving {
            self.graph.scroll_to_top();
            self.right = false;
        }
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, screen: &Screen<'_>) {
        if self.rules.editing() {
            self.rules.render(frame, area, cx, screen);
            return;
        }
        let Some(spec) = screen.spec() else {
            self.rules.render(frame, area, cx, screen);
            return;
        };
        let theme = cx.theme;
        let (left, right) = if area.width >= 90 {
            let [left, _, right] = Layout::horizontal([Constraint::Percentage(55), Constraint::Length(2), Constraint::Min(1)]).areas(area);
            (left, right)
        } else {
            let [left, _, right] = Layout::vertical([Constraint::Percentage(55), Constraint::Length(1), Constraint::Min(1)]).areas(area);
            (left, right)
        };
        let title = |label: &str, active: bool| Line::styled(format!("{}{label}", if active { "› " } else { "  " }), if active && cx.focused { theme.focused() } else { theme.kicker() });
        let [left_title, left_body] = Layout::vertical([Constraint::Length(1), Constraint::Min(0)]).areas(left);
        let [right_title, right_body] = Layout::vertical([Constraint::Length(1), Constraint::Min(0)]).areas(right);
        frame.render_widget(Paragraph::new(title("Rules", !self.right)), left_title);
        frame.render_widget(Paragraph::new(title("State graph", self.right)), right_title);
        let side = RenderCtx { store: cx.store, theme: cx.theme, focused: cx.focused && !self.right, now: cx.now, spinner: cx.spinner };
        self.rules.render(frame, left_body, &side, screen);
        let chosen = match self.rules.selected(screen) {
            Some(Item::Rule(key)) => Some(key),
            _ => screen.params.rule.clone(),
        };
        let lines = graph::state_lines(theme, spec, chosen.as_deref());
        self.graph.render(frame, right_body, &lines, theme);
    }

    fn handle_key(&mut self, key: KeyEvent, screen: &Screen<'_>, ctx: &mut Ctx<'_>) -> Handled {
        if self.rules.editing() {
            return self.rules.handle_key(key, screen, ctx);
        }
        match key.code {
            KeyCode::Right if !self.right => {
                self.right = true;
                Handled::Yes
            }
            KeyCode::Left if self.right => {
                self.right = false;
                Handled::Yes
            }
            KeyCode::Up | KeyCode::Down | KeyCode::Char('j') | KeyCode::Char('k') | KeyCode::PageUp | KeyCode::PageDown if self.right => Handled::from_bool(self.graph.handle_key(key)),
            _ => self.rules.handle_key(key, screen, ctx),
        }
    }

    fn handle_paste(&mut self, text: &str, ctx: &mut Ctx<'_>) -> Handled {
        self.rules.handle_paste(text, ctx)
    }

    fn leave(&mut self) {
        self.rules.leave();
    }

    fn editing(&self) -> bool {
        self.rules.editing()
    }

    fn unsaved(&self) -> Option<String> {
        self.rules.unsaved()
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        self.rules.handle_message(message, ctx)
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, screen: &Screen<'_>, ctx: &mut Ctx<'_>) -> Handled {
        if self.rules.editing() {
            return self.rules.handle_mouse(mouse, screen, ctx);
        }
        if self.graph.handle_mouse(mouse) {
            return Handled::Yes;
        }
        self.rules.handle_mouse(mouse, screen, ctx)
    }

    fn hints(&self, screen: &Screen<'_>) -> Vec<Hint> {
        let mut hints = self.rules.hints(screen);
        if self.rules.editing() {
            return hints;
        }
        hints.push(("←→", "side"));
        hints
    }
}
