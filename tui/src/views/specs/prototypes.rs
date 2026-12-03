//! The Prototypes lens: the HTML prototypes in the repository's `prototype/` folder and the
//! notes left on them. A terminal cannot show a prototype: each has an address to open in a
//! browser on this machine (copied, never opened from here). Saving notes
//! (`api::Client::prototype_notes`, after a confirm) belongs here.

use std::any::Any;

use ratatui::crossterm::event::{KeyEvent, MouseEvent};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use ratatui::Frame;

use crate::api::{ApiResult, Prototypes};
use crate::store::Remote;
use crate::text;
use crate::theme::Tone;
use crate::views::specs::{Lens, LensCtx};
use crate::views::{remote_lines, Ctx, Handled, Hint, RenderCtx, ViewId};
use crate::widgets::{self, ScrollView};

struct PrototypesLoaded {
    repo: String,
    result: ApiResult<Prototypes>,
    /// Each prototype's address for a browser, in the payload's order.
    urls: Vec<String>,
}

#[derive(Default)]
pub struct PrototypesLens {
    repo: Option<String>,
    data: Remote<Prototypes>,
    urls: Vec<String>,
    scroll: ScrollView,
}

impl PrototypesLens {
    fn load(&mut self, repo: &str, ctx: &mut Ctx<'_>) {
        let repo = repo.to_string();
        self.repo = Some(repo.clone());
        if ctx.spawn(ViewId::Specs, move |api| {
            let result = api.prototypes(&repo);
            let urls = result.as_ref().map(|data| data.prototypes.iter().map(|prototype| api.prototype_url(&repo, &prototype.name)).collect()).unwrap_or_default();
            PrototypesLoaded { repo, result, urls }
        }) {
            self.data = Remote::Loading;
        }
    }
}

impl Lens for PrototypesLens {
    fn enter(&mut self, lens: &LensCtx<'_>, ctx: &mut Ctx<'_>) {
        self.load(lens.repo, ctx);
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, _lens: &LensCtx<'_>) {
        let theme = cx.theme;
        let urls = &self.urls;
        let lines = remote_lines(theme, &self.data, "prototypes", |data| {
            let mut lines = Vec::new();
            if !data.folder {
                lines.push(Line::styled("This repository has no prototype/ folder yet.", theme.muted()));
                lines.push(Line::styled("A prototype is one HTML file in prototype/ that asks one question; the notes left on it go to prototype/notes.json.", theme.muted()));
            }
            if let Some(issue) = &data.issue {
                lines.extend(widgets::error_lines(theme, issue));
            }
            for (index, prototype) in data.prototypes.iter().enumerate() {
                lines.push(Line::default());
                let title = prototype.title.clone().unwrap_or_else(|| prototype.name.clone());
                let open = data.notes.iter().filter(|note| note.prototype == prototype.name && note.status != "resolved").count();
                lines.push(Line::from(vec![Span::styled(text::owned(&title), theme.heading()), Span::styled(format!("  {} · {} bytes · {}", text::clean(&prototype.file), prototype.bytes, text::clean(&prototype.modified)), theme.muted())]));
                if let Some(question) = &prototype.question {
                    lines.push(widgets::kv(theme, "Question", question));
                }
                if open > 0 {
                    lines.push(Line::styled(format!("{} {open} open note{}", crate::theme::tone_glyph(Tone::Warn), if open == 1 { "" } else { "s" }), theme.tone(Tone::Warn)));
                }
                if let Some(url) = urls.get(index) {
                    lines.push(widgets::kv(theme, "Open in a browser", url));
                }
            }
            if data.skipped > 0 {
                lines.push(Line::default());
                lines.push(Line::styled(format!("{} file(s) in prototype/ were skipped (not HTML, or too large).", data.skipped), theme.muted()));
            }
            if !data.notes.is_empty() {
                lines.push(Line::default());
                lines.push(Line::styled(format!("NOTES ({})", data.notes.len()), theme.kicker()));
                for note in &data.notes {
                    lines.push(Line::from(vec![widgets::pill(theme, if note.status.is_empty() { "open" } else { &note.status }), Span::styled(format!(" {} ", text::clean(&note.prototype)), theme.heading()), Span::styled(text::owned(&note.comment), theme.text())]));
                    if !note.text.is_empty() {
                        lines.push(Line::styled(format!("    on \"{}\"", text::clean(&note.text)), theme.muted()));
                    }
                }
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
        let loaded = match message.downcast::<PrototypesLoaded>() {
            Ok(loaded) => loaded,
            Err(other) => return Some(other),
        };
        if self.repo.as_deref() == Some(loaded.repo.as_str()) {
            let loaded = *loaded;
            self.urls = loaded.urls;
            self.data = Remote::from_result(loaded.result);
        }
        None
    }

    fn hints(&self) -> Vec<Hint> {
        vec![("↑↓", "scroll")]
    }
}
