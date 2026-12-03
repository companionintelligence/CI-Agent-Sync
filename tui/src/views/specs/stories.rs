//! The Stories lens: a spec's title and introduction, then each story with its rules (the
//! heading, the prose, and what the rule declares in Quint). The route's `rule` is marked and
//! scrolled into view. Editing a rule (`api::Client::spec_rule` and `spec_rule_save`, with a
//! confirm) belongs here.

use ratatui::crossterm::event::{KeyEvent, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{LiterateSpec, Rule};
use crate::text;
use crate::theme::Theme;
use crate::views::specs::{Lens, LensCtx};
use crate::views::{Ctx, Handled, Hint, RenderCtx};
use crate::widgets::{self, ScrollView};

#[derive(Default)]
pub struct StoriesLens {
    scroll: ScrollView,
    /// A rule to scroll to on the next render.
    reveal: Option<String>,
}

fn rule_lines(theme: &Theme, rule: &Rule, highlight: Option<&str>, lines: &mut Vec<Line<'static>>, mark: &mut Option<usize>) {
    let marked = highlight == Some(rule.key.as_str());
    if marked {
        *mark = Some(lines.len());
    }
    lines.push(Line::from(vec![Span::styled(if marked { "› " } else { "  " }, theme.tone(crate::theme::Tone::Accent)), Span::styled(text::owned(&rule.heading), if marked { theme.focused() } else { theme.heading() })]));
    for line in widgets::paragraph(&rule.prose, theme.text()) {
        let mut spans = vec![Span::raw("    ")];
        spans.extend(line.spans);
        lines.push(Line::from(spans));
    }
    let names: Vec<&str> = rule.declarations.iter().map(|declaration| declaration.name.as_str()).collect();
    if !rule.quint_blocks.is_empty() || !names.is_empty() {
        let detail = format!("    Quint: {} block{}{}", rule.quint_blocks.len(), if rule.quint_blocks.len() == 1 { "" } else { "s" }, if names.is_empty() { String::new() } else { format!(" · declares {}", names.join(", ")) });
        lines.push(Line::styled(text::owned(&detail), theme.muted()));
    }
}

/// A spec's stories and rules as lines, and the line of the highlighted rule.
pub fn story_lines(theme: &Theme, spec: &LiterateSpec, highlight: Option<&str>) -> (Vec<Line<'static>>, Option<usize>) {
    let mut lines = Vec::new();
    let mut mark = None;
    lines.push(Line::styled(text::owned(if spec.title.is_empty() { &spec.module_name } else { &spec.title }), theme.heading()));
    let mut about = vec![spec.file.clone()];
    if let Some(owner) = &spec.owner {
        about.push(format!("owner {owner}"));
    }
    about.push(format!("{} lines", spec.lines));
    lines.push(Line::styled(text::owned(&about.join(" · ")), theme.muted()));
    if !spec.intro.trim().is_empty() {
        lines.push(Line::default());
        lines.extend(widgets::paragraph(spec.intro.trim(), theme.text()));
    }
    for story in &spec.stories {
        lines.push(Line::default());
        lines.push(Line::from(vec![Span::styled("STORY  ", theme.kicker()), Span::styled(text::owned(&story.title), theme.heading())]));
        if !story.text.trim().is_empty() {
            lines.extend(widgets::paragraph(story.text.trim(), theme.text()));
        }
        for rule in &story.rules {
            lines.push(Line::default());
            rule_lines(theme, rule, highlight, &mut lines, &mut mark);
        }
    }
    if spec.stories.is_empty() {
        for rule in &spec.rules {
            lines.push(Line::default());
            rule_lines(theme, rule, highlight, &mut lines, &mut mark);
        }
    }
    if spec.stories.is_empty() && spec.rules.is_empty() {
        lines.push(Line::default());
        lines.push(Line::styled("This spec has no story or rule yet.", theme.muted()));
    }
    (lines, mark)
}

impl Lens for StoriesLens {
    fn enter(&mut self, lens: &LensCtx<'_>, _ctx: &mut Ctx<'_>) {
        self.reveal = lens.rule.map(str::to_string);
        if self.reveal.is_none() {
            self.scroll.scroll_to_top();
        }
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, lens: &LensCtx<'_>) {
        let Some(spec) = lens.spec else {
            return;
        };
        let (lines, mark) = story_lines(cx.theme, spec, lens.rule);
        if let (Some(_), Some(line)) = (self.reveal.take(), mark) {
            self.scroll.offset = text::wrapped_height(&lines[..line], area.width.saturating_sub(1) as usize);
        }
        self.scroll.render(frame, area, &lines, cx.theme);
    }

    fn handle_key(&mut self, key: KeyEvent, _lens: &LensCtx<'_>, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_key(key))
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _lens: &LensCtx<'_>, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_mouse(mouse))
    }

    fn hints(&self) -> Vec<Hint> {
        vec![("↑↓", "scroll")]
    }
}
