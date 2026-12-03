//! The Source lens: the spec's Markdown file as it is on disk, with line numbers. Editing it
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
use crate::views::specs::{Lens, LensCtx};
use crate::views::{remote_lines, Ctx, Handled, Hint, RenderCtx, ViewId};
use crate::widgets::ScrollView;

/// A loaded source, for the repository and file it was asked for.
struct SourceLoaded {
    repo: String,
    file: String,
    result: ApiResult<SpecSource>,
}

#[derive(Default)]
pub struct SourceLens {
    /// The repository and file shown (or loading).
    key: Option<(String, String)>,
    source: Remote<SpecSource>,
    scroll: ScrollView,
}

impl SourceLens {
    fn load(&mut self, repo: &str, file: &str, ctx: &mut Ctx<'_>) {
        let (repo, file) = (repo.to_string(), file.to_string());
        self.key = Some((repo.clone(), file.clone()));
        let started = ctx.spawn(ViewId::Specs, move |api| {
            let result = api.spec_source(&repo, &file);
            SourceLoaded { repo, file, result }
        });
        if started {
            self.source = Remote::Loading;
            self.scroll.scroll_to_top();
        }
    }
}

impl Lens for SourceLens {
    fn enter(&mut self, lens: &LensCtx<'_>, ctx: &mut Ctx<'_>) {
        let Some(spec) = lens.spec else {
            return;
        };
        let wanted = (lens.repo.to_string(), spec.file.clone());
        if self.key.as_ref() != Some(&wanted) || matches!(self.source, Remote::NotAsked | Remote::Failed(_)) {
            self.load(lens.repo, &spec.file, ctx);
        }
    }

    fn refresh(&mut self, lens: &LensCtx<'_>, ctx: &mut Ctx<'_>) {
        if let Some(spec) = lens.spec {
            self.load(lens.repo, &spec.file, ctx);
        }
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, lens: &LensCtx<'_>) {
        let theme = cx.theme;
        let file = lens.spec.map(|spec| spec.file.as_str()).unwrap_or_default();
        let lines = remote_lines(theme, &self.source, "spec source", |source| {
            let all: Vec<&str> = source.content.split('\n').collect();
            let digits = all.len().to_string().len();
            let mut lines = vec![Line::styled(format!("{} · {} lines · read-only here", text::clean(file), all.len()), theme.muted())];
            for (index, line) in all.iter().enumerate() {
                lines.push(Line::from(vec![Span::styled(format!("{:>digits$} │ ", index + 1), theme.muted()), Span::styled(text::owned(line), theme.code())]));
            }
            lines
        });
        self.scroll.render(frame, area, &lines, theme);
    }

    fn handle_key(&mut self, key: KeyEvent, _lens: &LensCtx<'_>, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_key(key))
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, _lens: &LensCtx<'_>, _ctx: &mut Ctx<'_>) -> Handled {
        Handled::from_bool(self.scroll.handle_mouse(mouse))
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, _ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        let loaded = match message.downcast::<SourceLoaded>() {
            Ok(loaded) => loaded,
            Err(other) => return Some(other),
        };
        // A late answer for another file or repository is dropped.
        if self.key.as_ref() == Some(&(loaded.repo.clone(), loaded.file.clone())) {
            self.source = Remote::from_result(loaded.result);
        }
        None
    }

    fn hints(&self) -> Vec<Hint> {
        vec![("↑↓", "scroll")]
    }
}
