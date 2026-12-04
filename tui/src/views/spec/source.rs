//! Edit source: the spec's Markdown file as it is on disk, with line numbers. Editing it
//! (`widgets::editor::Editor`, then `api::Client::spec_save` against the loaded `base`, after
//! a confirm that shows the diff) belongs here.

use std::any::Any;

use ratatui::crossterm::event::{KeyEvent, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{ApiResult, SpecSource};
use crate::store::Remote;
use crate::text;
use crate::views::spec::{Pane, Screen};
use crate::views::{remote_lines, Ctx, Handled, RenderCtx, ViewId};
use crate::widgets::page::hanging;
use crate::widgets::ScrollView;

/// A loaded source, for the repository and file it was asked for.
struct Loaded {
    repo: String,
    file: String,
    result: ApiResult<SpecSource>,
}

#[derive(Default)]
pub struct SourcePane {
    /// The repository and file shown (or loading).
    key: Option<(String, String)>,
    source: Remote<SpecSource>,
    scroll: ScrollView,
}

impl SourcePane {
    fn load(&mut self, repo: &str, file: &str, ctx: &mut Ctx<'_>) {
        let wanted = (repo.to_string(), file.to_string());
        if self.key.as_ref() != Some(&wanted) {
            self.source = Remote::NotAsked;
            self.scroll.scroll_to_top();
            self.key = Some(wanted.clone());
        }
        let (repo, file) = wanted;
        let started = ctx.spawn(ViewId::Spec, move |api| {
            let result = api.spec_source(&repo, &file);
            Loaded { repo, file, result }
        });
        if started && !matches!(self.source, Remote::Ready(_)) {
            self.source = Remote::Loading;
        }
    }
}

impl Pane for SourcePane {
    fn enter(&mut self, screen: &Screen<'_>, _arriving: bool, ctx: &mut Ctx<'_>) {
        if let Some(file) = screen.file() {
            self.load(screen.repo, file, ctx);
        }
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, screen: &Screen<'_>) {
        let theme = cx.theme;
        let file = screen.file().unwrap_or_default();
        // Rows wrap one column short of the scrollbar, continuations lined up past the gutter.
        let width = usize::from(area.width.saturating_sub(1)).max(1);
        let lines = remote_lines(theme, &self.source, "spec source", |source| {
            let all: Vec<&str> = source.content.split('\n').collect();
            let digits = all.len().to_string().len();
            let mut lines = vec![Line::styled(format!("{} · {} lines", text::clean(file), all.len()), theme.muted())];
            for (index, line) in all.iter().enumerate() {
                let gutter = Span::styled(format!("{:>digits$} │ ", index + 1), theme.muted());
                lines.extend(hanging(vec![gutter], Line::styled(text::owned(line), theme.code()), width));
            }
            lines
        });
        self.scroll.render(frame, area, &lines, theme);
    }

    fn handle_key(&mut self, key: KeyEvent, _screen: &Screen<'_>, _ctx: &mut Ctx<'_>) -> Handled {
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
        // A late answer for another file or repository is dropped.
        if self.key.as_ref() == Some(&(loaded.repo, loaded.file)) {
            self.source = Remote::from_result(loaded.result);
        }
        None
    }
}
