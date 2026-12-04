//! Spec: the chosen repository's literate specs through six lenses (until the three tabs
//! replace them): stories (the prose and its rules), states (the state graph), split (both side
//! by side), source (the Markdown file), review (what changed since the last sign-off) and
//! prototypes. The route carries the spec, the tab or full view (which picks the lens) and
//! the rule to highlight: `spec?spec=spec%2Fnotes%2Findex.md&view=review&rule=...`.
//!
//! This module draws the frame (the spec picker and the lens tabs) and hands the rest to the
//! open lens. Each lens is its own module behind the [`Lens`] trait, so each can grow (an
//! editor, the simulator, sign-off) without touching the others. A lens's background results
//! come back through [`Lens::handle_message`], which returns a message it does not own so the
//! next lens can look at it.

pub mod prototypes;
pub mod review;
pub mod source;
pub mod split;
pub mod states;
pub mod stories;

use std::any::Any;

use ratatui::crossterm::event::{KeyCode, KeyEvent, MouseEvent};
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use ratatui::Frame;

use crate::api::{LiterateSpec, SpecsPayload};
use crate::store::{Remote, Store};
use crate::text;
use crate::theme::{tone_glyph, Tone};
use crate::views::{AppEvent, Ctx, Handled, Hint, RenderCtx, Route, View, ViewId};
use crate::widgets::palette::{PaletteAction, PaletteItem};
use crate::widgets::{self, ScrollView};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LensId {
    Stories,
    States,
    Split,
    Source,
    Review,
    Prototypes,
}

impl LensId {
    pub const ALL: [LensId; 6] = [LensId::Stories, LensId::States, LensId::Split, LensId::Source, LensId::Review, LensId::Prototypes];

    pub fn id(self) -> &'static str {
        match self {
            LensId::Stories => "stories",
            LensId::States => "states",
            LensId::Split => "split",
            LensId::Source => "source",
            LensId::Review => "review",
            LensId::Prototypes => "prototypes",
        }
    }

    pub fn title(self) -> &'static str {
        match self {
            LensId::Stories => "Stories",
            LensId::States => "States",
            LensId::Split => "Split",
            LensId::Source => "Source",
            LensId::Review => "Review",
            LensId::Prototypes => "Prototypes",
        }
    }

    pub fn from_id(id: &str) -> Option<LensId> {
        LensId::ALL.into_iter().find(|lens| lens.id() == id)
    }

    /// The lens a Spec route opens: `view=` for the full screens, else the tab (`try=1` opens
    /// the state graph under Rules).
    pub fn of_route(route: &Route) -> LensId {
        match (route.param("view"), route.param("tab")) {
            (Some("review"), _) => LensId::Review,
            (Some("source"), _) => LensId::Source,
            (Some("split"), _) => LensId::Split,
            (_, Some("coverage")) => LensId::Prototypes,
            (_, Some("rules")) if route.param("try") == Some("1") => LensId::States,
            _ => LensId::Stories,
        }
    }

    /// `route` with the parameters that open this lens.
    pub fn on(self, route: Route) -> Route {
        match self {
            LensId::Stories => route.with("tab", "rules"),
            LensId::States => route.with("tab", "rules").with("try", "1"),
            LensId::Split => route.with("view", "split"),
            LensId::Source => route.with("view", "source"),
            LensId::Review => route.with("view", "review"),
            LensId::Prototypes => route.with("tab", "coverage"),
        }
    }
}

/// What a lens works on: the repository, its specs, the selected spec and the rule to
/// highlight.
pub struct LensCtx<'a> {
    pub repo: &'a str,
    pub payload: &'a SpecsPayload,
    /// None when the repository has no spec (the review and prototypes lenses still work).
    pub spec: Option<&'a LiterateSpec>,
    pub rule: Option<&'a str>,
}

/// One lens of the Specs view. Like [`View`], with the lens context passed in.
pub trait Lens {
    /// The lens opened, or its spec or rule changed: load what it needs.
    fn enter(&mut self, lens: &LensCtx<'_>, ctx: &mut Ctx<'_>) {
        let _ = (lens, ctx);
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>, lens: &LensCtx<'_>);

    fn handle_key(&mut self, key: KeyEvent, lens: &LensCtx<'_>, ctx: &mut Ctx<'_>) -> Handled;

    fn handle_mouse(&mut self, mouse: MouseEvent, lens: &LensCtx<'_>, ctx: &mut Ctx<'_>) -> Handled {
        let _ = (mouse, lens, ctx);
        Handled::No
    }

    fn handle_paste(&mut self, text: &str, ctx: &mut Ctx<'_>) -> Handled {
        let _ = (text, ctx);
        Handled::No
    }

    /// A background result: handle it and return None, or return it when it is not this
    /// lens's.
    fn handle_message(&mut self, message: Box<dyn Any + Send>, ctx: &mut Ctx<'_>) -> Option<Box<dyn Any + Send>> {
        let _ = ctx;
        Some(message)
    }

    /// Load again (`r`); the specs themselves reload too.
    fn refresh(&mut self, lens: &LensCtx<'_>, ctx: &mut Ctx<'_>) {
        self.enter(lens, ctx);
    }

    fn hints(&self) -> Vec<Hint> {
        Vec::new()
    }

    fn editing(&self) -> bool {
        false
    }

    fn unsaved(&self) -> Option<String> {
        None
    }
}

/// A spec's sign-off state, as the web console's spec rail: issues, changes to review, or
/// signed off.
pub fn spec_state(spec: &LiterateSpec, payload: &SpecsPayload) -> (Tone, String) {
    if payload.issues.iter().any(|issue| issue.file == spec.file) {
        return (Tone::Error, "has issues".into());
    }
    let pending = payload.review.findings.iter().filter(|finding| finding.spec_file.as_deref() == Some(spec.file.as_str()) || finding.key.starts_with(&spec.file)).count();
    if !payload.review.lock_present || pending > 0 {
        return (Tone::Warn, if pending > 0 { format!("{pending} to review") } else { "not signed off".into() });
    }
    (Tone::Ok, "signed off".into())
}

/// A spec's title, or its module name.
fn spec_title(spec: &LiterateSpec) -> String {
    if spec.title.is_empty() {
        spec.module_name.clone()
    } else {
        spec.title.clone()
    }
}

/// The spec a route names, or the first.
pub fn select_spec<'a>(payload: &'a SpecsPayload, file: Option<&str>) -> Option<&'a LiterateSpec> {
    payload.specs.iter().find(|spec| Some(spec.file.as_str()) == file).or_else(|| payload.specs.first())
}

pub struct SpecsView {
    lens: LensId,
    spec: Option<String>,
    rule: Option<String>,
    stories: stories::StoriesLens,
    states: states::StatesLens,
    split: split::SplitLens,
    source: source::SourceLens,
    review: review::ReviewLens,
    prototypes: prototypes::PrototypesLens,
    /// For the messages before the specs load (an error, the empty state).
    scroll: ScrollView,
}

impl Default for SpecsView {
    fn default() -> SpecsView {
        SpecsView {
            lens: LensId::Stories,
            spec: None,
            rule: None,
            stories: stories::StoriesLens::default(),
            states: states::StatesLens::default(),
            split: split::SplitLens::default(),
            source: source::SourceLens::default(),
            review: review::ReviewLens::default(),
            prototypes: prototypes::PrototypesLens::default(),
            scroll: ScrollView::default(),
        }
    }
}

impl SpecsView {
    fn lens_mut(&mut self) -> &mut dyn Lens {
        match self.lens {
            LensId::Stories => &mut self.stories,
            LensId::States => &mut self.states,
            LensId::Split => &mut self.split,
            LensId::Source => &mut self.source,
            LensId::Review => &mut self.review,
            LensId::Prototypes => &mut self.prototypes,
        }
    }

    fn lens_ref(&self) -> &dyn Lens {
        match self.lens {
            LensId::Stories => &self.stories,
            LensId::States => &self.states,
            LensId::Split => &self.split,
            LensId::Source => &self.source,
            LensId::Review => &self.review,
            LensId::Prototypes => &self.prototypes,
        }
    }

    fn route(&self, lens: LensId, spec: Option<&str>) -> Route {
        let mut route = Route::new(ViewId::Spec);
        if let Some(spec) = spec {
            route = route.with("spec", spec);
        }
        lens.on(route)
    }

    /// Open the lens on the loaded specs.
    fn enter_lens(&mut self, ctx: &mut Ctx<'_>) {
        let store = ctx.store;
        let Some(payload) = store.current_specs().ready() else {
            return;
        };
        let spec = select_spec(payload, self.spec.as_deref());
        let rule = self.rule.clone();
        let lens = LensCtx { repo: store.repo.as_str(), payload, spec, rule: rule.as_deref() };
        self.lens_mut().enter(&lens, ctx);
    }

    fn header(&self, cx: &RenderCtx<'_>, lens: &LensCtx<'_>, width: usize) -> Vec<Line<'static>> {
        let theme = cx.theme;
        let payload = lens.payload;
        let count = payload.specs.len();
        let config = &payload.config;
        let mut lines = vec![Line::from(vec![
            Span::styled(format!("{count} literate spec{}", if count == 1 { "" } else { "s" }), theme.heading()),
            Span::styled(format!("  {}/ · mode {} ({})", text::clean(&config.spec_dir), text::clean(&config.mode), text::clean(&config.source)), theme.muted()),
        ])];
        // The spec picker: `,` and `.` move between specs.
        if let Some(spec) = lens.spec {
            let index = payload.specs.iter().position(|item| item.file == spec.file).unwrap_or(0);
            let (tone, label) = spec_state(spec, payload);
            let title = spec_title(spec);
            lines.push(Line::from(vec![
                Span::styled(format!("Spec {}/{count} ", index + 1), theme.muted()),
                Span::styled(text::owned(&title), theme.heading()),
                Span::styled(format!("  {} ", tone_glyph(tone)), theme.tone(tone)),
                Span::styled(label, theme.tone(tone)),
                Span::styled(format!("  {}", text::clean(&spec.file)), theme.muted()),
            ]));
        }
        // The lens tabs: `[` and `]` move between them.
        let mut tabs: Vec<Span<'static>> = Vec::new();
        for item in LensId::ALL {
            let mut label = item.title().to_string();
            if item == LensId::Review && !payload.review.findings.is_empty() {
                label = format!("{label} {}", payload.review.findings.len());
            }
            if item == self.lens {
                tabs.push(Span::styled(format!("[{label}]"), theme.focused()));
            } else {
                tabs.push(Span::styled(format!(" {label} "), theme.muted()));
            }
            tabs.push(Span::raw(" "));
        }
        let tabs = Line::from(tabs);
        lines.extend(text::wrap_line(&tabs, width));
        lines
    }
}

impl View for SpecsView {
    fn id(&self) -> ViewId {
        ViewId::Spec
    }

    fn enter(&mut self, route: &Route, ctx: &mut Ctx<'_>) {
        self.lens = LensId::of_route(route);
        self.spec = route.param("spec").map(str::to_string);
        self.rule = route.param("rule").map(str::to_string);
        ctx.load_specs(false);
        ctx.load_status(false);
        self.enter_lens(ctx);
    }

    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>) {
        let theme = cx.theme;
        let specs = cx.store.current_specs();
        let Some(payload) = specs.ready() else {
            let lines = match specs {
                Remote::Failed(error) => {
                    let mut lines = widgets::error_lines(theme, &format!("The specs could not load: {}", error.message));
                    lines.push(Line::styled("r tries again.", theme.muted()));
                    lines
                }
                _ => vec![widgets::loading_line(theme, "the specs")],
            };
            self.scroll.render(frame, area, &lines, theme);
            return;
        };
        let spec = select_spec(payload, self.spec.as_deref());
        let rule = self.rule.clone();
        let lens = LensCtx { repo: cx.store.repo.as_str(), payload, spec, rule: rule.as_deref() };
        let header = self.header(cx, &lens, area.width as usize);
        let [head, _, body] = Layout::vertical([Constraint::Length(header.len() as u16), Constraint::Length(1), Constraint::Min(1)]).areas(area);
        frame.render_widget(Paragraph::new(header), head);
        if payload.specs.is_empty() && !matches!(self.lens, LensId::Review | LensId::Prototypes) {
            let mut lines = vec![
                Line::styled("No literate specs in this repository", theme.heading()),
                Line::styled("Create one with agentctl spec new --repo . --name <area>, or pick another repository with w.", theme.muted()),
            ];
            if !payload.review.findings.is_empty() {
                lines.push(Line::styled(format!("{} change(s) still await sign-off: ] opens Review.", payload.review.findings.len()), theme.tone(Tone::Warn)));
            }
            lines.push(widgets::command(theme, "./bin/agentctl spec new --repo . --name <area>"));
            self.scroll.render(frame, body, &lines, theme);
            return;
        }
        self.lens_mut().render(frame, body, cx, &lens);
    }

    fn handle_key(&mut self, key: KeyEvent, ctx: &mut Ctx<'_>) -> Handled {
        let store = ctx.store;
        let Some(payload) = store.current_specs().ready() else {
            return Handled::from_bool(self.scroll.handle_key(key));
        };
        let spec = select_spec(payload, self.spec.as_deref());
        let rule = self.rule.clone();
        let lens = LensCtx { repo: store.repo.as_str(), payload, spec, rule: rule.as_deref() };
        // The open lens first: an editor takes every key it can.
        let used = self.lens_mut().handle_key(key, &lens, ctx);
        if used == Handled::Yes || self.lens_ref().editing() {
            return used;
        }
        let files: Vec<&str> = payload.specs.iter().map(|spec| spec.file.as_str()).collect();
        let position = spec.and_then(|spec| files.iter().position(|file| *file == spec.file)).unwrap_or(0);
        match key.code {
            KeyCode::Char(']') | KeyCode::Char('[') => {
                let index = LensId::ALL.iter().position(|lens| *lens == self.lens).unwrap_or(0);
                let count = LensId::ALL.len();
                let next = if key.code == KeyCode::Char(']') { (index + 1) % count } else { (index + count - 1) % count };
                ctx.navigate(self.route(LensId::ALL[next], spec.map(|spec| spec.file.as_str())));
                Handled::Yes
            }
            KeyCode::Char('.') | KeyCode::Char(',') if !files.is_empty() => {
                let next = if key.code == KeyCode::Char('.') { (position + 1) % files.len() } else { (position + files.len() - 1) % files.len() };
                ctx.navigate(self.route(self.lens, Some(files[next])));
                Handled::Yes
            }
            _ => Handled::No,
        }
    }

    fn handle_mouse(&mut self, mouse: MouseEvent, ctx: &mut Ctx<'_>) -> Handled {
        let store = ctx.store;
        let rule = self.rule.clone();
        let Some(payload) = store.current_specs().ready() else {
            return Handled::from_bool(self.scroll.handle_mouse(mouse));
        };
        let spec = select_spec(payload, self.spec.as_deref());
        let lens = LensCtx { repo: store.repo.as_str(), payload, spec, rule: rule.as_deref() };
        self.lens_mut().handle_mouse(mouse, &lens, ctx)
    }

    fn handle_paste(&mut self, text: &str, ctx: &mut Ctx<'_>) -> Handled {
        self.lens_mut().handle_paste(text, ctx)
    }

    fn handle_message(&mut self, message: Box<dyn Any + Send>, ctx: &mut Ctx<'_>) {
        let mut message = Some(message);
        for lens in [LensId::Stories, LensId::States, LensId::Split, LensId::Source, LensId::Review, LensId::Prototypes] {
            let Some(pending) = message.take() else {
                return;
            };
            let target: &mut dyn Lens = match lens {
                LensId::Stories => &mut self.stories,
                LensId::States => &mut self.states,
                LensId::Split => &mut self.split,
                LensId::Source => &mut self.source,
                LensId::Review => &mut self.review,
                LensId::Prototypes => &mut self.prototypes,
            };
            message = target.handle_message(pending, ctx);
        }
    }

    fn refresh(&mut self, ctx: &mut Ctx<'_>) {
        ctx.load_specs(true);
        let store = ctx.store;
        let rule = self.rule.clone();
        let Some(payload) = store.current_specs().ready() else {
            return;
        };
        let spec = select_spec(payload, self.spec.as_deref());
        let lens = LensCtx { repo: store.repo.as_str(), payload, spec, rule: rule.as_deref() };
        self.lens_mut().refresh(&lens, ctx);
    }

    fn on_event(&mut self, event: &AppEvent, ctx: &mut Ctx<'_>) {
        // The specs arrived (or came back after a check): open the lens on them.
        if let AppEvent::SpecsLoaded(repo) = event {
            if *repo == ctx.store.repo {
                self.enter_lens(ctx);
            }
        }
    }

    fn hints(&self, _store: &Store) -> Vec<Hint> {
        let mut hints = self.lens_ref().hints();
        if !self.lens_ref().editing() {
            hints.extend([("[ ]", "lens"), (", .", "spec"), ("c", "check"), ("/", "search")]);
        }
        hints
    }

    fn crumb(&self, store: &Store) -> Option<String> {
        let payload = store.current_specs().ready()?;
        select_spec(payload, self.spec.as_deref()).map(spec_title)
    }

    fn commands(&self, _store: &Store) -> Vec<PaletteItem> {
        LensId::ALL
            .iter()
            .map(|lens| {
                let route = match &self.spec {
                    Some(spec) => Route::new(ViewId::Spec).with("spec", spec.clone()),
                    None => Route::new(ViewId::Spec),
                };
                PaletteItem::new("Spec", format!("{} lens", lens.title()), "Open the spec on this lens", PaletteAction::Navigate(lens.on(route)))
            })
            .collect()
    }

    fn editing(&self) -> bool {
        self.lens_ref().editing()
    }

    fn unsaved(&self) -> Option<String> {
        [&self.stories as &dyn Lens, &self.states, &self.split, &self.source, &self.review, &self.prototypes].iter().find_map(|lens| lens.unsaved())
    }
}
