//! The four screens, one module each, behind the small [`View`] trait: [`home`], [`spec`] (the
//! Spec screen), [`setup`] and [`new_app`].
//!
//! A view draws itself into the main area, takes the keys when the main area has the focus,
//! and loads its data in the background through [`Ctx`]:
//!
//! ```ignore
//! // In enter() or refresh(): load, then get the result back in handle_message().
//! ctx.spawn(ViewId::Setup, |api| Probed(api.toolchains()));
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
//!             ctx.track("Backup", ViewId::Setup, move |api| Saved(api.backup(confirmed)), |saved| outcome(&saved.0, |result| result.message.clone()));
//!         }),
//! );
//! ```
//!
//! Text from the server goes through [`crate::text::clean`] (the widget helpers do it), and
//! nothing a response holds is ever run.

pub mod home;
pub mod new_app;
pub mod setup;
pub mod spec;

use std::any::Any;
use std::time::Instant;

use ratatui::crossterm::event::{KeyEvent, MouseEvent};
use ratatui::layout::Rect;
use ratatui::Frame;

pub use crate::app::{outcome, Command, Ctx, Route, ViewId};
use ratatui::text::Line;

use crate::api::ApiError;
use crate::store::{Remote, Store};
use crate::text;
use crate::theme::Theme;
use crate::widgets;
use crate::widgets::page::PageBuilder;
use crate::widgets::palette::PaletteItem;

/// Whether a view used a key or a click. An unused key goes on to the console's own keys
/// (1 to 4 for the screens, `q`, `?`, `/`, `r`, `c`, Esc for back, Tab to the left column).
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
    /// A repository's status arrived (in `store.statuses`).
    StatusLoaded(String),
    /// A check started in a repository (here, in a terminal, or in a browser tab).
    RunStarted(String),
    /// A check ended; the repository's specs and status load again.
    RunFinished(String),
}

/// Something a route (`do=`) or the palette asks the open screen to do; the same handler as its
/// key or button, which asks before it writes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    /// Edit the spec's source.
    Edit,
    /// Sign off the changes that wait (asks first).
    Signoff,
    /// Link the store's skills into the repository (asks first).
    Link,
    /// Probe the verification tools again.
    CheckTools,
    /// One of the Operate section's actions.
    Operate(setup::operate::Card),
}

/// A key hint for the footer: the key, and what it does.
pub type Hint = (&'static str, &'static str);

/// One screen of the console.
pub trait View {
    fn id(&self) -> ViewId;

    /// The view opened, or its route changed (a tab, a spec, a section). Load what it needs.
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
    fn hints(&self, store: &Store) -> Vec<Hint> {
        let _ = store;
        Vec::new()
    }

    /// Every key of this screen, for the help; the footer shows [`View::hints`].
    fn keys(&self, store: &Store) -> Vec<Hint> {
        self.hints(store)
    }

    /// The last part of the top bar's trail; None: the screen's title.
    fn crumb(&self, store: &Store) -> Option<String> {
        let _ = store;
        None
    }

    /// Run an action a route or the palette asked for.
    fn act(&mut self, action: Action, ctx: &mut Ctx<'_>) {
        let _ = (action, ctx);
    }

    /// Palette entries this view adds.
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

/// Every screen, in [`ViewId::ALL`]'s order.
pub fn all() -> Vec<Box<dyn View>> {
    vec![Box::new(home::HomeView::default()), Box::new(spec::SpecView::default()), Box::new(setup::SetupView::default()), Box::new(new_app::NewAppView::default())]
}

/// The repository status did not load: Home's block, which the Spec screen shows above its
/// tabs.
pub fn status_error<T>(page: &mut PageBuilder<T>, theme: &Theme, error: &ApiError) {
    page.text(widgets::error_lines(theme, "The status of this repository did not load."));
    page.indented(2, Line::styled(text::owned(&error.message), theme.text()));
    if error.status == 404 {
        page.indented(2, Line::styled("Restart the console: `./bin/agent-atlas --open`.", theme.text()));
    }
    page.indented(2, Line::styled("r tries again.", theme.muted()));
}

/// `1 harness`, `2 harnesses`.
pub fn plural(count: usize, one: &str, many: &str) -> String {
    format!("{count} {}", if count == 1 { one } else { many })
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
