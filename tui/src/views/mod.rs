//! The views, one module each, behind the small [`View`] trait.
//!
//! A view draws itself into the main area, takes the keys when the main area has the focus,
//! and loads its data in the background through [`Ctx`]:
//!
//! ```ignore
//! // In enter() or refresh(): load, then get the result back in handle_message().
//! ctx.spawn(ViewId::Toolchains, |api| Loaded(api.toolchains()));
//!
//! fn handle_message(&mut self, message: Box<dyn Any + Send>, ctx: &mut Ctx<'_>) {
//!     if let Ok(loaded) = message.downcast::<Loaded>() { self.data = Remote::from_result(loaded.0); }
//! }
//! ```
//!
//! A write always goes through a confirm dialog, which hands the action its
//! [`crate::widgets::confirm::Confirmed`]; `ctx.track` lists it in Activity:
//!
//! ```ignore
//! ctx.confirm(
//!     ConfirmDialog::new("Create redacted backup")
//!         .text("Copies the agent configs on this machine into local/backups/, redacting credential values.")
//!         .writes("local/backups/ in this store")
//!         .confirm_label("Create backup")
//!         .on_confirm(|confirmed, ctx| {
//!             ctx.track("Backup", ViewId::Operate, move |api| Saved(api.backup(confirmed)), |saved| outcome(&saved.0, |result| result.message.clone()));
//!         }),
//! );
//! ```
//!
//! Text from the server goes through [`crate::text::clean`] (the widget helpers do it), and
//! nothing a response holds is ever run.

pub mod agents;
pub mod blueprints;
pub mod operate;
pub mod overview;
pub mod pipeline;
pub mod skills;
pub mod specs;
pub mod toolchains;
pub mod workflows;
pub mod worktrees;

use std::any::Any;
use std::time::Instant;

use ratatui::crossterm::event::{KeyEvent, MouseEvent};
use ratatui::layout::Rect;
use ratatui::Frame;

pub use crate::app::{outcome, Command, Ctx, Route, ViewId};
use ratatui::text::Line;

use crate::store::{Remote, Store};
use crate::theme::Theme;
use crate::widgets;
use crate::widgets::palette::PaletteItem;

/// Whether a view used a key or a click. An unused key goes on to the console's own keys
/// (numbers for views, `q`, `?`, `/`, `r`, `c`, Esc for back, Tab to the sidebar).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Handled {
    Yes,
    No,
}

impl Handled {
    pub fn from_bool(used: bool) -> Handled {
        if used {
            Handled::Yes
        } else {
            Handled::No
        }
    }
}

/// What a view draws with.
pub struct RenderCtx<'a> {
    pub store: &'a Store,
    pub theme: &'a Theme,
    /// The main area has the keyboard focus (draw the selection strongly).
    pub focused: bool,
    pub now: Instant,
    /// A spinner frame for things in flight (`⠋⠙⠹…`), one per tick.
    pub spinner: &'static str,
}

/// Something the console noticed that a view may care about.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AppEvent {
    /// The chosen repository changed: drop what belongs to the old one and load again.
    RepoChanged,
    /// A repository's specs arrived (in `store.specs`).
    SpecsLoaded(String),
    /// A 10-stage check started in a repository (here, in a terminal, or in a browser tab).
    RunStarted(String),
    /// A check ended; its run is in `store.runs`, and the specs were reloaded.
    RunFinished(String),
}

/// A key hint for the footer: the key, and what it does.
pub type Hint = (&'static str, &'static str);

/// One screen of the console.
pub trait View {
    fn id(&self) -> ViewId;

    /// The view opened, or its route changed (a lens, a spec, a rule). Load what it needs.
    fn enter(&mut self, route: &Route, ctx: &mut Ctx<'_>) {
        let _ = route;
        self.refresh(ctx);
    }

    /// Draw into `area`.
    fn render(&mut self, frame: &mut Frame<'_>, area: Rect, cx: &RenderCtx<'_>);

    /// A key, when the main area has the focus.
    fn handle_key(&mut self, key: KeyEvent, ctx: &mut Ctx<'_>) -> Handled;

    /// A click or the wheel inside the main area.
    fn handle_mouse(&mut self, mouse: MouseEvent, ctx: &mut Ctx<'_>) -> Handled {
        let _ = (mouse, ctx);
        Handled::No
    }

    /// Pasted text, when the view has an editor open.
    fn handle_paste(&mut self, text: &str, ctx: &mut Ctx<'_>) -> Handled {
        let _ = (text, ctx);
        Handled::No
    }

    /// A result from `ctx.spawn` or `ctx.track` for this view.
    fn handle_message(&mut self, message: Box<dyn Any + Send>, ctx: &mut Ctx<'_>);

    /// Load again (`r`).
    fn refresh(&mut self, ctx: &mut Ctx<'_>);

    /// The repository changed, specs arrived, a check started or ended. The open view also
    /// gets `enter` again after a repository change, so most views need nothing here.
    fn on_event(&mut self, event: &AppEvent, ctx: &mut Ctx<'_>) {
        let _ = (event, ctx);
    }

    /// Footer hints for this view's own keys.
    fn hints(&self) -> Vec<Hint> {
        Vec::new()
    }

    /// Palette entries this view adds (its lenses, its commands to copy).
    fn commands(&self, store: &Store) -> Vec<PaletteItem> {
        let _ = store;
        Vec::new()
    }

    /// A text input has the keys: the console's letter shortcuts stay off.
    fn editing(&self) -> bool {
        false
    }

    /// Edits not saved yet, described ("the rule you are editing"): the console asks before
    /// quitting or switching repository.
    fn unsaved(&self) -> Option<String> {
        None
    }
}

/// Every view, in sidebar order.
pub fn all() -> Vec<Box<dyn View>> {
    vec![
        Box::new(overview::OverviewView::default()),
        Box::new(pipeline::PipelineView::default()),
        Box::new(specs::SpecsView::default()),
        Box::new(blueprints::BlueprintsView::default()),
        Box::new(toolchains::ToolchainsView::default()),
        Box::new(skills::SkillsView::default()),
        Box::new(agents::AgentsView::default()),
        Box::new(workflows::WorkflowsView::default()),
        Box::new(operate::OperateView::default()),
        Box::new(worktrees::WorktreesView::default()),
    ]
}

/// Lines for data that loads in the background: a loading line, the error with a way to try
/// again, or what `show` makes of the data.
pub fn remote_lines<T>(theme: &Theme, remote: &Remote<T>, what: &str, show: impl FnOnce(&T) -> Vec<Line<'static>>) -> Vec<Line<'static>> {
    match remote {
        Remote::NotAsked => vec![Line::styled(format!("The {what} are not loaded yet; r loads them."), theme.muted())],
        Remote::Loading => vec![widgets::loading_line(theme, what)],
        Remote::Ready(value) => show(value),
        Remote::Failed(error) => {
            let mut lines = widgets::error_lines(theme, &format!("The {what} could not load: {}", error.message));
            lines.push(Line::styled("r tries again.", theme.muted()));
            lines
        }
    }
}
