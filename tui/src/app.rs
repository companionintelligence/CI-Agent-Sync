//! The console's state machine: connecting, the chrome's state, routing, overlays, jobs and
//! live events. Nothing here blocks: every request runs on a thread and comes back as a
//! [`Msg`] on one channel, which the main loop (or a test) feeds to [`App::update`].
//!
//! Views talk to the app through [`Ctx`]: `spawn` and `track` load or write in the
//! background, `confirm` and `prompt` open dialogs, `toast`, `navigate`, `copy`,
//! `load_specs` and `run_check` ask the app for the rest. A view never touches the terminal,
//! the network or another view.

use std::any::Any;
use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::Sender;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use ratatui::crossterm::event::{Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::layout::Rect;
use ratatui::Frame;

use crate::api::{ApiResult, Catalog, Client, Repos, Runtime, SpecsPayload, StageRun};
use crate::codec::percent_encode;
use crate::http::Origin;
use crate::launch::{self, Console, StartOptions};
use crate::live::{self, CheckEvent, Live, LiveEvent};
use crate::store::{Job, JobStatus, Remote, SavedRun, Store, MAX_JOBS};
use crate::theme::{Theme, Tone};
use crate::views::{self, AppEvent, Handled, View};
use crate::widgets::confirm::{ConfirmDialog, Confirmed, DialogOutcome, Prompt};
use crate::widgets::palette::{Palette, PaletteAction, PaletteItem, PaletteOutcome};
use crate::widgets::toast::Toasts;
use crate::widgets::ScrollView;

// ---- views and routes --------------------------------------------------------------------

/// The console's views, in sidebar order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ViewId {
    Overview,
    Pipeline,
    Specs,
    Blueprints,
    Toolchains,
    Skills,
    Agents,
    Workflows,
    Operate,
    Worktrees,
}

impl ViewId {
    pub const ALL: [ViewId; 10] = [ViewId::Overview, ViewId::Pipeline, ViewId::Specs, ViewId::Blueprints, ViewId::Toolchains, ViewId::Skills, ViewId::Agents, ViewId::Workflows, ViewId::Operate, ViewId::Worktrees];

    pub fn index(self) -> usize {
        self as usize
    }

    /// The id the web console's hash routes use.
    pub fn id(self) -> &'static str {
        match self {
            ViewId::Overview => "overview",
            ViewId::Pipeline => "pipeline",
            ViewId::Specs => "specs",
            ViewId::Blueprints => "blueprints",
            ViewId::Toolchains => "toolchains",
            ViewId::Skills => "skills",
            ViewId::Agents => "agents",
            ViewId::Workflows => "workflows",
            ViewId::Operate => "operate",
            ViewId::Worktrees => "worktrees",
        }
    }

    pub fn title(self) -> &'static str {
        match self {
            ViewId::Overview => "Overview",
            ViewId::Pipeline => "Pipeline",
            ViewId::Specs => "Specs",
            ViewId::Blueprints => "Blueprints",
            ViewId::Toolchains => "Toolchains",
            ViewId::Skills => "Skills",
            ViewId::Agents => "Harnesses & MCP",
            ViewId::Workflows => "Workflows",
            ViewId::Operate => "Operate",
            ViewId::Worktrees => "Worktrees",
        }
    }

    /// The sidebar group.
    pub fn group(self) -> &'static str {
        match self {
            ViewId::Overview | ViewId::Pipeline | ViewId::Specs | ViewId::Blueprints => "Build",
            ViewId::Toolchains => "Verify",
            ViewId::Skills | ViewId::Agents | ViewId::Workflows => "Agents",
            ViewId::Operate | ViewId::Worktrees => "Operate",
        }
    }

    /// What the view is for, as the web console's route hints.
    pub fn hint(self) -> &'static str {
        match self {
            ViewId::Overview => "The map: repo state, pipeline and counts",
            ViewId::Pipeline => "Idea to ship, and the 10-stage check",
            ViewId::Specs => "Stories, rules, state graphs and sign-off",
            ViewId::Blueprints => "Privacy-first full-stack app templates",
            ViewId::Toolchains => "Pinned formal tools and what is installed",
            ViewId::Skills => "Skills for every harness, audit-first",
            ViewId::Agents => "Agents, providers, MCP servers and bundles",
            ViewId::Workflows => "Workflow packs and their approval gates",
            ViewId::Operate => "Render, back up and read-only checks",
            ViewId::Worktrees => "Which agent made each worktree, and why",
        }
    }

    /// The number key that opens it: 1 to 9, then 0.
    pub fn key(self) -> char {
        let index = self.index();
        if index == 9 {
            '0'
        } else {
            char::from(b'1' + index as u8)
        }
    }

    pub fn from_key(key: char) -> Option<ViewId> {
        ViewId::ALL.into_iter().find(|view| view.key() == key)
    }

    pub fn from_id(id: &str) -> Option<ViewId> {
        ViewId::ALL.into_iter().find(|view| view.id() == id)
    }
}

/// A view and its parameters, written as the web console's hash routes:
/// `specs?lens=review&spec=spec%2Fnotes%2Findex.md`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Route {
    pub view: ViewId,
    pub params: Vec<(String, String)>,
}

impl Route {
    pub fn new(view: ViewId) -> Route {
        Route { view, params: Vec::new() }
    }

    /// The route with `key` set to `value` (replacing an earlier value).
    pub fn with(mut self, key: &str, value: impl Into<String>) -> Route {
        let value = value.into();
        match self.params.iter_mut().find(|(name, _)| name == key) {
            Some(pair) => pair.1 = value,
            None => self.params.push((key.to_string(), value)),
        }
        self
    }

    pub fn param(&self, key: &str) -> Option<&str> {
        self.params.iter().find(|(name, _)| name == key).map(|(_, value)| value.as_str())
    }

    /// Parse `specs?lens=review`, with or without a leading `#/`.
    pub fn parse(text: &str) -> Option<Route> {
        let text = text.trim_start_matches('#').trim_start_matches('/');
        let (id, query) = text.split_once('?').unwrap_or((text, ""));
        let view = ViewId::from_id(id)?;
        let mut route = Route::new(view);
        for pair in query.split('&').filter(|pair| !pair.is_empty()) {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            route = route.with(&percent_decode(key), percent_decode(value));
        }
        Some(route)
    }
}

impl fmt::Display for Route {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.view.id())?;
        for (index, (key, value)) in self.params.iter().enumerate() {
            write!(f, "{}{}={}", if index == 0 { '?' } else { '&' }, percent_encode(key), percent_encode(value))?;
        }
        Ok(())
    }
}

/// `%XX` escapes and `+` as a space, as `URLSearchParams` reads them; a stray `%` stays.
fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let hex = |at: usize| bytes.get(at).and_then(|byte| char::from(*byte).to_digit(16));
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => match (hex(index + 1), hex(index + 2)) {
                (Some(high), Some(low)) => {
                    out.push((high * 16 + low) as u8);
                    index += 3;
                }
                _ => {
                    out.push(b'%');
                    index += 1;
                }
            },
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Console commands, from keys and the palette.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Command {
    RunCheck,
    Refresh,
    Activity,
    Help,
    PickRepo,
    ClearJobs,
    /// Asks first when a view has unsaved edits.
    Quit,
}

// ---- messages ----------------------------------------------------------------------------

/// Everything that reaches the app, on one channel.
pub enum Msg {
    Input(Event),
    Tick,
    Live(Box<LiveEvent>),
    Shell(Box<ShellMsg>),
    /// A result for one view, from `Ctx::spawn` or `Ctx::track`.
    View(ViewId, Box<dyn Any + Send>),
    JobDone { id: u64, status: JobStatus, message: String },
}

impl fmt::Debug for Msg {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Msg::Input(event) => write!(f, "Input({event:?})"),
            Msg::Tick => f.write_str("Tick"),
            Msg::Live(event) => write!(f, "Live({event:?})"),
            Msg::Shell(message) => write!(f, "Shell({})", message.name()),
            Msg::View(view, _) => write!(f, "View({view:?})"),
            Msg::JobDone { id, status, .. } => write!(f, "JobDone({id}, {status:?})"),
        }
    }
}

/// Results of the app's own background work (always boxed in [`Msg::Shell`], so the sizes of
/// its variants do not matter).
#[allow(clippy::large_enum_variant)]
pub enum ShellMsg {
    Connected(Result<Connection, Failure>),
    Booted(ApiResult<Boot>),
    Specs { repo: String, result: ApiResult<SpecsPayload> },
    Checked { repo: String, job: u64, result: ApiResult<StageRun> },
}

impl ShellMsg {
    fn name(&self) -> &'static str {
        match self {
            ShellMsg::Connected(_) => "Connected",
            ShellMsg::Booted(_) => "Booted",
            ShellMsg::Specs { .. } => "Specs",
            ShellMsg::Checked { .. } => "Checked",
        }
    }
}

/// A console to talk to, and the process when this app started it.
pub struct Connection {
    pub client: Arc<Client>,
    pub console: Option<Console>,
}

/// What the error screen shows: the message and the console's last output.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Failure {
    pub message: String,
    pub output: String,
}

pub struct Boot {
    pub catalog: Catalog,
    pub repos: Repos,
    pub runtime: Option<Runtime>,
}

/// A job's outcome from an API result: the error's message, or ok with `describe`'s text.
pub fn outcome<T>(result: &ApiResult<T>, describe: impl FnOnce(&T) -> String) -> (JobStatus, String) {
    match result {
        Ok(value) => (JobStatus::Ok, describe(value)),
        Err(error) => (JobStatus::Error, error.message.clone()),
    }
}

// ---- the context views get ---------------------------------------------------------------

pub(crate) enum Effect {
    Toast(Tone, String),
    Navigate(Route),
    Back,
    Confirm(Box<ConfirmDialog>),
    Prompt(Box<Prompt>),
    LoadSpecs { repo: String, force: bool },
    RunCheck,
    StartCheck(Confirmed, String),
    Copy(String),
    ChooseRepo(String),
    /// Switch without asking (the user already chose to drop unsaved edits).
    SwitchRepo(String),
    Job(Job),
    Command(Command),
    Quit,
}

/// How views start background work: a sender back to the app and the API client.
#[derive(Clone)]
pub struct Tasks {
    tx: Sender<Msg>,
    client: Option<Arc<Client>>,
    next_job: Arc<AtomicU64>,
}

impl Tasks {
    pub fn new(tx: Sender<Msg>) -> Tasks {
        Tasks { tx, client: None, next_job: Arc::new(AtomicU64::new(0)) }
    }

    fn job_id(&self) -> u64 {
        self.next_job.fetch_add(1, Ordering::SeqCst) + 1
    }
}

/// What a view's handlers get: the store to read, and ways to ask the app for things.
pub struct Ctx<'a> {
    pub store: &'a Store,
    tasks: &'a Tasks,
    effects: Vec<Effect>,
}

impl<'a> Ctx<'a> {
    pub fn new(store: &'a Store, tasks: &'a Tasks) -> Ctx<'a> {
        Ctx { store, tasks, effects: Vec::new() }
    }

    /// Run `work` with the API client on a thread; its result comes back to the view's
    /// `handle_message`. False when the console is not connected yet.
    pub fn spawn<T: Send + 'static>(&self, view: ViewId, work: impl FnOnce(&Client) -> T + Send + 'static) -> bool {
        let Some(client) = self.tasks.client.clone() else {
            return false;
        };
        let tx = self.tasks.tx.clone();
        thread::spawn(move || {
            let result = work(&client);
            let _ = tx.send(Msg::View(view, Box::new(result)));
        });
        true
    }

    /// [`Ctx::spawn`], listed in the Activity panel as `kind` with `describe`'s outcome (see
    /// [`outcome`]). Use it for every write. False when the console is not connected yet.
    pub fn track<T: Send + 'static>(&mut self, kind: impl Into<String>, view: ViewId, work: impl FnOnce(&Client) -> T + Send + 'static, describe: impl FnOnce(&T) -> (JobStatus, String) + Send + 'static) -> bool {
        let Some(client) = self.tasks.client.clone() else {
            return false;
        };
        let id = self.tasks.job_id();
        self.effects.push(Effect::Job(Job { id, kind: kind.into(), repo: self.store.repo.clone(), status: JobStatus::Running, message: "Running…".into(), started: Instant::now(), finished: None }));
        let tx = self.tasks.tx.clone();
        thread::spawn(move || {
            let result = work(&client);
            let (status, message) = describe(&result);
            let _ = tx.send(Msg::JobDone { id, status, message });
            let _ = tx.send(Msg::View(view, Box::new(result)));
        });
        true
    }

    pub fn toast(&mut self, tone: Tone, text: impl Into<String>) {
        self.effects.push(Effect::Toast(tone, text.into()));
    }

    pub fn navigate(&mut self, route: Route) {
        self.effects.push(Effect::Navigate(route));
    }

    /// The previous route, as Esc.
    pub fn back(&mut self) {
        self.effects.push(Effect::Back);
    }

    /// Ask before a write; see [`ConfirmDialog`].
    pub fn confirm(&mut self, dialog: ConfirmDialog) {
        self.effects.push(Effect::Confirm(Box::new(dialog)));
    }

    pub fn prompt(&mut self, prompt: Prompt) {
        self.effects.push(Effect::Prompt(Box::new(prompt)));
    }

    /// Load the chosen repository's specs into the store (once, unless `force`); the views
    /// hear `AppEvent::SpecsLoaded` when they arrive.
    pub fn load_specs(&mut self, force: bool) {
        self.effects.push(Effect::LoadSpecs { repo: self.store.repo.clone(), force });
    }

    /// Ask to run the 10-stage check in the chosen repository (the app confirms first).
    pub fn run_check(&mut self) {
        self.effects.push(Effect::RunCheck);
    }

    /// Put text on the clipboard (OSC 52) and show it in a toast. Never run.
    pub fn copy(&mut self, text: impl Into<String>) {
        self.effects.push(Effect::Copy(text.into()));
    }

    pub fn choose_repo(&mut self, id: impl Into<String>) {
        self.effects.push(Effect::ChooseRepo(id.into()));
    }

    pub fn command(&mut self, command: Command) {
        self.effects.push(Effect::Command(command));
    }

    pub(crate) fn start_check(&mut self, confirmed: Confirmed, repo: String) {
        self.effects.push(Effect::StartCheck(confirmed, repo));
    }

    pub(crate) fn quit_now(&mut self) {
        self.effects.push(Effect::Quit);
    }

    pub(crate) fn switch_repo_now(&mut self, id: String) {
        self.effects.push(Effect::SwitchRepo(id));
    }

    fn into_effects(self) -> Vec<Effect> {
        self.effects
    }
}

// ---- the app -----------------------------------------------------------------------------

/// Where the console comes from.
#[derive(Clone, Debug)]
pub enum Target {
    /// Start one from a checkout (`None`: find it).
    Start { root: Option<PathBuf> },
    /// Attach to one that runs on this machine.
    Attach(Origin),
}

#[derive(Clone, Debug)]
pub struct Config {
    pub target: Target,
    pub theme: Theme,
    /// Extra environment for a console this app starts (tests set the workspace here).
    pub console_env: Vec<(String, String)>,
    /// The Node to start it with (`None`: find one).
    pub node: Option<PathBuf>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Focus {
    Sidebar,
    Main,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Phase {
    Starting(String),
    Failed(Failure),
    Ready,
}

pub(crate) enum Overlay {
    Confirm(Box<ConfirmDialog>),
    Prompt(Box<Prompt>),
    Palette(Box<Palette>),
    Help(ScrollView),
    Activity(ScrollView),
    Repos(usize),
}

/// Things on screen a click can hit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Hit {
    Nav(ViewId),
    RepoPicker,
    Pill,
    Review,
    Activity,
    RunCheck,
    Palette,
    ConfirmCancel,
    ConfirmYes,
}

/// A random-enough id for this console on the live stream, without a dependency.
pub fn new_tab_id() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    let mut id = String::new();
    for round in 0..2u64 {
        let mut hasher = RandomState::new().build_hasher();
        hasher.write_u64(SystemTime::now().duration_since(UNIX_EPOCH).map(|time| time.as_nanos() as u64).unwrap_or(0));
        hasher.write_u32(std::process::id());
        hasher.write_u64(round);
        id.push_str(&format!("{:016x}", hasher.finish()));
    }
    id.truncate(24);
    id
}

pub struct App {
    pub store: Store,
    pub theme: Theme,
    pub(crate) views: Vec<Box<dyn View>>,
    pub(crate) route: Route,
    pub(crate) history: Vec<Route>,
    pub(crate) focus: Focus,
    /// The sidebar row: 0 is the repository, then the views.
    pub(crate) nav_cursor: usize,
    pub(crate) overlays: Vec<Overlay>,
    pub(crate) toasts: Toasts,
    /// Every toast's text, newest first, for the Activity panel.
    pub(crate) messages: VecDeque<(Tone, String)>,
    pub(crate) phase: Phase,
    pub(crate) hits: Vec<(Rect, Hit)>,
    pub(crate) main_area: Rect,
    pub(crate) ticks: u64,
    tasks: Tasks,
    config: Config,
    console: Option<Console>,
    live: Option<Live>,
    /// Runs started elsewhere that have not ended yet: run id to (repository, job).
    remote_runs: HashMap<String, (String, u64)>,
    clipboard: Vec<String>,
    quit: bool,
    last_health: Instant,
}

const MAX_MESSAGES: usize = 50;

impl App {
    pub fn new(config: Config, tx: Sender<Msg>) -> App {
        let theme = config.theme;
        App {
            store: Store::new(new_tab_id()),
            theme,
            views: views::all(),
            route: Route::new(ViewId::Overview),
            history: Vec::new(),
            focus: Focus::Main,
            nav_cursor: 1,
            overlays: Vec::new(),
            toasts: Toasts::default(),
            messages: VecDeque::new(),
            phase: Phase::Starting("Starting…".into()),
            hits: Vec::new(),
            main_area: Rect::default(),
            ticks: 0,
            tasks: Tasks::new(tx),
            config,
            console: None,
            live: None,
            remote_runs: HashMap::new(),
            clipboard: Vec::new(),
            quit: false,
            last_health: Instant::now(),
        }
    }

    pub fn should_quit(&self) -> bool {
        self.quit
    }

    pub fn phase(&self) -> &Phase {
        &self.phase
    }

    pub fn route(&self) -> &Route {
        &self.route
    }

    pub fn focus(&self) -> Focus {
        self.focus
    }

    /// The process id of a console this app started.
    pub fn console_pid(&self) -> Option<u32> {
        self.console.as_ref().and_then(Console::pid)
    }

    /// Texts to put on the clipboard; the main loop writes them to the terminal.
    pub fn take_clipboard(&mut self) -> Vec<String> {
        std::mem::take(&mut self.clipboard)
    }

    /// The overlay on top, by name, for tests and the footer.
    pub fn overlay_name(&self) -> Option<&'static str> {
        self.overlays.last().map(|overlay| match overlay {
            Overlay::Confirm(_) => "confirm",
            Overlay::Prompt(_) => "prompt",
            Overlay::Palette(_) => "palette",
            Overlay::Help(_) => "help",
            Overlay::Activity(_) => "activity",
            Overlay::Repos(_) => "repos",
        })
    }

    /// Connect: start a console or attach to one, on a thread.
    pub fn start(&mut self) {
        self.phase = Phase::Starting(match &self.config.target {
            Target::Start { .. } => "Starting the console…".into(),
            Target::Attach(origin) => format!("Connecting to {}…", origin.url()),
        });
        let tx = self.tasks.tx.clone();
        let target = self.config.target.clone();
        let env = self.config.console_env.clone();
        let node = self.config.node.clone();
        thread::spawn(move || {
            let result = match target {
                Target::Attach(origin) => Client::connect(origin).map(|client| Connection { client: Arc::new(client), console: None }).map_err(|error| Failure { message: format!("Could not attach to the console: {error}"), output: String::new() }),
                Target::Start { root } => start_console(root, node, env),
            };
            // If the app is gone, the connection drops here and its console stops.
            let _ = tx.send(Msg::Shell(Box::new(ShellMsg::Connected(result))));
        });
    }

    /// Stop following events and stop a console this app started.
    pub fn shutdown(&mut self) {
        if let Some(live) = self.live.take() {
            live.stop();
        }
        if let Some(mut console) = self.console.take() {
            console.stop();
        }
    }

    fn ctx_effects<R>(&mut self, view: ViewId, f: impl FnOnce(&mut dyn View, &mut Ctx<'_>) -> R) -> R {
        let mut ctx = Ctx::new(&self.store, &self.tasks);
        let result = f(self.views[view.index()].as_mut(), &mut ctx);
        let effects = ctx.into_effects();
        self.apply(effects);
        result
    }

    fn with_ctx(&mut self, f: impl FnOnce(&mut Ctx<'_>)) {
        let mut ctx = Ctx::new(&self.store, &self.tasks);
        f(&mut ctx);
        let effects = ctx.into_effects();
        self.apply(effects);
    }

    fn broadcast(&mut self, event: AppEvent) {
        for view in ViewId::ALL {
            self.ctx_effects(view, |view, ctx| view.on_event(&event, ctx));
        }
    }

    // -- the update loop --

    pub fn update(&mut self, msg: Msg) {
        match msg {
            Msg::Input(event) => self.on_input(event),
            Msg::Tick => self.on_tick(),
            Msg::Live(event) => self.on_live(*event),
            Msg::Shell(message) => self.on_shell(*message),
            Msg::View(view, payload) => {
                self.ctx_effects(view, |view, ctx| view.handle_message(payload, ctx));
            }
            Msg::JobDone { id, status, message } => self.finish_job(id, status, message),
        }
    }

    fn on_tick(&mut self) {
        self.ticks = self.ticks.wrapping_add(1);
        self.toasts.expire(Instant::now());
        if self.last_health.elapsed() >= Duration::from_secs(1) {
            self.last_health = Instant::now();
            let stopped = self.console.as_mut().is_some_and(|console| !console.running());
            if stopped && self.phase == Phase::Ready {
                let output = self.console.as_ref().map(|console| console.tail.text()).unwrap_or_default();
                self.shutdown();
                self.phase = Phase::Failed(Failure { message: "The console stopped. Press r to start it again.".into(), output });
            }
        }
    }

    fn on_shell(&mut self, message: ShellMsg) {
        match message {
            ShellMsg::Connected(Ok(connection)) => {
                let origin = connection.client.origin().clone();
                self.store.console_url = origin.url();
                self.store.own_console = connection.console.is_some();
                self.console = connection.console;
                self.tasks.client = Some(connection.client.clone());
                let tx = self.tasks.tx.clone();
                self.live = Some(Live::start(origin, move |event| tx.send(Msg::Live(Box::new(event))).is_ok()));
                self.phase = Phase::Starting("Loading the catalog…".into());
                let tx = self.tasks.tx.clone();
                let client = connection.client;
                thread::spawn(move || {
                    let boot = (|| -> ApiResult<Boot> {
                        let catalog = client.catalog()?;
                        let repos = client.repos()?;
                        let runtime = client.runtime().ok();
                        Ok(Boot { catalog, repos, runtime })
                    })();
                    let _ = tx.send(Msg::Shell(Box::new(ShellMsg::Booted(boot))));
                });
            }
            ShellMsg::Connected(Err(failure)) => self.phase = Phase::Failed(failure),
            ShellMsg::Booted(Ok(boot)) => {
                self.store.catalog = Some(boot.catalog);
                self.store.workspace_root = boot.repos.root;
                self.store.repos = boot.repos.repos;
                self.store.runtime = boot.runtime;
                if !self.store.repos.iter().any(|repo| repo.id == self.store.repo) {
                    self.store.repo = "self".into();
                }
                self.phase = Phase::Ready;
                let repo = self.store.repo.clone();
                self.load_specs(&repo, false);
                let route = self.route.clone();
                self.ctx_effects(route.view, |view, ctx| view.enter(&route, ctx));
            }
            ShellMsg::Booted(Err(error)) => {
                let output = self.console.as_ref().map(|console| console.tail.text()).unwrap_or_default();
                self.phase = Phase::Failed(Failure { message: format!("The console answered, but its catalog could not be read: {error}"), output });
            }
            ShellMsg::Specs { repo, result } => {
                self.store.specs.insert(repo.clone(), Remote::from_result(result));
                self.broadcast(AppEvent::SpecsLoaded(repo));
            }
            ShellMsg::Checked { repo, job, result } => self.check_done(repo, job, result),
        }
    }

    fn load_specs(&mut self, repo: &str, force: bool) {
        if self.phase != Phase::Ready {
            return;
        }
        let current = self.store.specs.get(repo);
        if !force && matches!(current, Some(Remote::Ready(_)) | Some(Remote::Loading)) {
            return;
        }
        let Some(client) = self.tasks.client.clone() else {
            return;
        };
        self.store.specs.insert(repo.to_string(), Remote::Loading);
        let tx = self.tasks.tx.clone();
        let repo = repo.to_string();
        thread::spawn(move || {
            let result = client.specs(&repo);
            let _ = tx.send(Msg::Shell(Box::new(ShellMsg::Specs { repo, result })));
        });
    }

    // -- jobs, toasts, the clipboard --

    fn add_job(&mut self, kind: String, repo: &str) -> u64 {
        let id = self.tasks.job_id();
        self.push_job(Job { id, kind, repo: repo.to_string(), status: JobStatus::Running, message: "Running…".into(), started: Instant::now(), finished: None });
        id
    }

    fn push_job(&mut self, job: Job) {
        self.store.jobs.insert(0, job);
        self.store.jobs.truncate(MAX_JOBS);
    }

    fn finish_job(&mut self, id: u64, status: JobStatus, message: String) {
        if let Some(job) = self.store.jobs.iter_mut().find(|job| job.id == id) {
            job.status = status;
            job.message = message;
            job.finished = Some(Instant::now());
        }
    }

    pub fn toast(&mut self, tone: Tone, text: impl Into<String>) {
        let text = text.into();
        self.messages.push_front((tone, text.clone()));
        self.messages.truncate(MAX_MESSAGES);
        self.toasts.push(tone, text);
    }

    fn copy(&mut self, text: String) {
        self.toast(Tone::Info, format!("Copied: {text}"));
        self.clipboard.push(text);
    }

    // -- the 10-stage check, here and elsewhere --

    fn ask_run_check(&mut self) {
        if self.phase != Phase::Ready || self.store.catalog.is_none() {
            return;
        }
        let repo = self.store.repo.clone();
        let name = self.store.repo_name(&repo).to_string();
        if self.store.running.has(&repo) {
            self.toast(Tone::Info, format!("A check is already running in {name}."));
            return;
        }
        let dialog = ConfirmDialog::new("Run the 10-stage check?")
            .text(format!("Runs the model, invariants, witnesses, replay, types, proof, test-citation, trace, explore and review stages in {name}."))
            .text("It runs the repository's pinned tools (Quint, tsc, LemmaScript, Dafny, Bombadil) from its own checkout. Nothing is written except the tools' caches.")
            .writes(format!("the verification tools' caches in {name}"))
            .writes("a started and a finished line in this machine's run log (runs.jsonl in the CI Agent Sync state folder)")
            .confirm_label("Run checks")
            .on_confirm(move |confirmed, ctx| ctx.start_check(confirmed, repo));
        self.overlays.push(Overlay::Confirm(Box::new(dialog)));
    }

    fn start_check(&mut self, confirmed: Confirmed, repo: String) {
        let Some(client) = self.tasks.client.clone() else {
            return;
        };
        let job = self.add_job("10-stage check".into(), &repo);
        self.store.running.add(&repo);
        self.broadcast(AppEvent::RunStarted(repo.clone()));
        let tx = self.tasks.tx.clone();
        let tab = self.store.tab_id.clone();
        thread::spawn(move || {
            let result = client.spec_check(confirmed, &repo, &tab);
            let _ = tx.send(Msg::Shell(Box::new(ShellMsg::Checked { repo, job, result })));
        });
    }

    fn check_done(&mut self, repo: String, job: u64, result: ApiResult<StageRun>) {
        self.store.running.remove(&repo);
        match result {
            Ok(run) => {
                let status = JobStatus::from_status(&run.status);
                let message = run.next.as_ref().map(|next| next.action.clone()).unwrap_or_else(|| run.status.clone());
                self.finish_job(job, status, message);
                if run.status == "ok" {
                    self.toast(Tone::Ok, "Checks finished: no stage failed");
                } else {
                    self.toast(Tone::Error, "Checks finished: a stage failed");
                }
                self.store.runs.insert(repo.clone(), SavedRun { run, at: String::new(), finished: Instant::now() });
            }
            Err(error) => {
                self.finish_job(job, JobStatus::Error, error.message.clone());
                self.toast(Tone::Error, error.message);
            }
        }
        self.after_run(&repo);
    }

    /// After a run: specs change (the review stage, the lock), so load them again.
    fn after_run(&mut self, repo: &str) {
        if repo == self.store.repo {
            self.load_specs(repo, true);
        } else {
            self.store.specs.remove(repo);
        }
        self.broadcast(AppEvent::RunFinished(repo.to_string()));
    }

    fn on_live(&mut self, event: LiveEvent) {
        match event {
            LiveEvent::State(state) => self.store.live = state,
            LiveEvent::Started(event) => self.live_started(event),
            LiveEvent::Finished(event) => self.live_finished(event),
            LiveEvent::Ready(open) => self.live_ready(open),
        }
    }

    fn own(&self, event: &CheckEvent) -> bool {
        event.tab.as_deref() == Some(self.store.tab_id.as_str())
    }

    fn live_started(&mut self, event: CheckEvent) {
        if self.own(&event) || self.remote_runs.contains_key(&event.run) {
            return;
        }
        let job = self.add_job(format!("10-stage check in {}", where_from(&event)), &event.repo);
        self.remote_runs.insert(event.run.clone(), (event.repo.clone(), job));
        self.store.running.add(&event.repo);
        self.broadcast(AppEvent::RunStarted(event.repo));
    }

    fn live_finished(&mut self, event: CheckEvent) {
        if self.own(&event) {
            return;
        }
        let known = self.remote_runs.remove(&event.run);
        let stopped = event.status.as_deref() == Some("stopped");
        if known.is_some() {
            self.store.running.remove(&event.repo);
        } else if stopped {
            // A stopped run this console never saw start is old news.
            return;
        }
        let job = match known {
            Some((_, job)) => job,
            None => self.add_job(format!("10-stage check in {}", where_from(&event)), &event.repo),
        };
        let stages = event.stages.clone().unwrap_or_default();
        let verdict = live::headline(event.status.as_deref(), &stages, &event.source);
        let ok = event.status.as_deref() == Some("ok");
        let status = if ok { JobStatus::Ok } else if stopped { JobStatus::Warn } else { JobStatus::Error };
        let message = if stopped { "Stopped before it finished".to_string() } else { event.next.as_ref().map(|next| next.action.clone()).unwrap_or_else(|| verdict.clone()) };
        self.finish_job(job, status, message);
        if !stages.is_empty() {
            let run = StageRun { kind: "spec-check".into(), status: event.status.clone().unwrap_or_else(|| "error".into()), repo: event.repo.clone(), duration_ms: event.duration_ms.unwrap_or(0), stages, next: event.next.clone(), message: None };
            self.store.runs.insert(event.repo.clone(), SavedRun { run, at: event.at.clone(), finished: Instant::now() });
        }
        let name = self.store.repo_name(&event.repo).to_string();
        if stopped {
            self.toast(Tone::Warn, format!("Check stopped in {} before it finished: {name}", where_from(&event)));
        } else {
            self.toast(if ok { Tone::Ok } else { Tone::Error }, format!("Check finished in {}: {name} - {verdict}", where_from(&event)));
        }
        self.after_run(&event.repo);
    }

    /// After a (re)connect: runs this console still shows as running that the server no
    /// longer has ended meanwhile.
    fn live_ready(&mut self, open: Vec<String>) {
        let ended: Vec<String> = self.remote_runs.keys().filter(|run| !open.contains(run)).cloned().collect();
        for run in ended {
            if let Some((repo, job)) = self.remote_runs.remove(&run) {
                self.store.running.remove(&repo);
                self.finish_job(job, JobStatus::Warn, "Ended while this console was offline; run the check again to see the outcome.".into());
                self.broadcast(AppEvent::RunFinished(repo));
            }
        }
    }

    // -- routing --

    /// Open a route (pushing the current one for Esc).
    pub fn navigate(&mut self, route: Route) {
        if route == self.route {
            self.focus = Focus::Main;
            return;
        }
        let previous = std::mem::replace(&mut self.route, route.clone());
        self.history.push(previous);
        if self.history.len() > 100 {
            self.history.remove(0);
        }
        self.open(route);
    }

    fn open(&mut self, route: Route) {
        self.nav_cursor = route.view.index() + 1;
        self.focus = Focus::Main;
        if self.phase == Phase::Ready {
            self.ctx_effects(route.view, |view, ctx| view.enter(&route, ctx));
        }
    }

    fn back(&mut self) -> bool {
        match self.history.pop() {
            Some(route) => {
                self.route = route.clone();
                self.open(route);
                true
            }
            None => false,
        }
    }

    fn unsaved(&self) -> Vec<String> {
        self.views.iter().filter_map(|view| view.unsaved().map(|what| format!("{}: {what}", view.id().title()))).collect()
    }

    fn choose_repo(&mut self, id: String) {
        if id == self.store.repo || !self.store.repos.iter().any(|repo| repo.id == id) {
            return;
        }
        let unsaved = self.unsaved();
        if unsaved.is_empty() {
            self.switch_repo(id);
            return;
        }
        let name = self.store.repo_name(&id).to_string();
        let dialog = ConfirmDialog::ask(format!("Switch to {name}?"), move |ctx| ctx.switch_repo_now(id))
            .text("Edits that are not saved yet will be lost:")
            .lines(unsaved.iter().map(|what| ratatui::text::Line::from(format!("  - {what}"))).collect())
            .confirm_label("Switch and discard")
            .tone(Tone::Error);
        self.overlays.push(Overlay::Confirm(Box::new(dialog)));
    }

    fn switch_repo(&mut self, id: String) {
        self.store.repo = id.clone();
        self.load_specs(&id, false);
        self.broadcast(AppEvent::RepoChanged);
        let route = self.route.clone();
        self.ctx_effects(route.view, |view, ctx| view.enter(&route, ctx));
    }

    fn request_quit(&mut self) {
        let unsaved = self.unsaved();
        if unsaved.is_empty() {
            self.quit = true;
            return;
        }
        let dialog = ConfirmDialog::ask("Quit with unsaved edits?", |ctx| ctx.quit_now())
            .text("Edits that are not saved yet will be lost:")
            .lines(unsaved.iter().map(|what| ratatui::text::Line::from(format!("  - {what}"))).collect())
            .confirm_label("Quit and discard")
            .tone(Tone::Error);
        self.overlays.push(Overlay::Confirm(Box::new(dialog)));
    }

    fn command(&mut self, command: Command) {
        match command {
            Command::RunCheck => self.ask_run_check(),
            Command::Refresh => {
                let view = self.route.view;
                self.ctx_effects(view, |view, ctx| view.refresh(ctx));
            }
            Command::Activity => self.toggle(Overlay::Activity(ScrollView::new())),
            Command::Help => self.toggle(Overlay::Help(ScrollView::new())),
            Command::PickRepo => {
                let index = crate::ui::repo_order(&self.store).iter().position(|repo| repo.id == self.store.repo).unwrap_or(0);
                self.overlays.push(Overlay::Repos(index));
            }
            Command::ClearJobs => self.store.jobs.retain(|job| job.status == JobStatus::Running),
            Command::Quit => self.request_quit(),
        }
    }

    /// Open an overlay, or close it when it is the one on top.
    fn toggle(&mut self, overlay: Overlay) {
        let same = matches!((self.overlays.last(), &overlay), (Some(Overlay::Activity(_)), Overlay::Activity(_)) | (Some(Overlay::Help(_)), Overlay::Help(_)));
        if same {
            self.overlays.pop();
        } else {
            self.overlays.push(overlay);
        }
    }

    fn open_palette(&mut self) {
        let mut items: Vec<PaletteItem> = ViewId::ALL.iter().map(|view| PaletteItem::new("Go to", view.title(), view.hint(), PaletteAction::Navigate(Route::new(*view)))).collect();
        let current = self.route.view;
        items.extend(self.views[current.index()].commands(&self.store));
        for repo in crate::ui::repo_order(&self.store) {
            items.push(PaletteItem::new("Repository", repo.name.clone(), repo.display.clone(), PaletteAction::Repo(repo.id.clone())));
        }
        for (title, detail, command) in [
            ("Run the 10-stage check", "Confirm, then run every stage in the chosen repository", Command::RunCheck),
            ("Refresh this view", "Load its data again", Command::Refresh),
            ("Activity", "This session's jobs and the next step", Command::Activity),
            ("Help", "Every key", Command::Help),
            ("Choose a repository", "The workspace's checkouts", Command::PickRepo),
            ("Quit", "Stop the console this started and leave", Command::Quit),
        ] {
            items.push(PaletteItem::new("Console", title, detail, PaletteAction::Command(command)));
        }
        for (command, detail) in crate::handoff::copy_commands(self.store.catalog.as_ref()) {
            items.push(PaletteItem::new("Copy", command.clone(), detail, PaletteAction::Copy(command)));
        }
        self.overlays.push(Overlay::Palette(Box::new(Palette::new(items))));
    }

    fn palette_action(&mut self, action: PaletteAction) {
        match action {
            PaletteAction::Navigate(route) => self.navigate(route),
            PaletteAction::Repo(id) => self.choose_repo(id),
            PaletteAction::Command(command) => self.command(command),
            PaletteAction::Copy(text) => self.copy(text),
        }
    }

    // -- effects --

    fn apply(&mut self, effects: Vec<Effect>) {
        for effect in effects {
            match effect {
                Effect::Toast(tone, text) => self.toast(tone, text),
                Effect::Navigate(route) => self.navigate(route),
                Effect::Back => {
                    self.back();
                }
                Effect::Confirm(dialog) => self.overlays.push(Overlay::Confirm(dialog)),
                Effect::Prompt(prompt) => self.overlays.push(Overlay::Prompt(prompt)),
                Effect::LoadSpecs { repo, force } => self.load_specs(&repo, force),
                Effect::RunCheck => self.ask_run_check(),
                Effect::StartCheck(confirmed, repo) => self.start_check(confirmed, repo),
                Effect::Copy(text) => self.copy(text),
                Effect::ChooseRepo(id) => self.choose_repo(id),
                Effect::SwitchRepo(id) => self.switch_repo(id),
                Effect::Job(job) => self.push_job(job),
                Effect::Command(command) => self.command(command),
                Effect::Quit => self.quit = true,
            }
        }
    }

    // -- input --

    fn on_input(&mut self, event: Event) {
        match event {
            Event::Key(key) if key.kind != KeyEventKind::Release => self.on_key(key),
            Event::Mouse(mouse) => self.on_mouse(mouse),
            Event::Paste(text) => self.on_paste(&text),
            _ => {}
        }
    }

    fn on_paste(&mut self, text: &str) {
        match self.overlays.last_mut() {
            Some(Overlay::Prompt(prompt)) => prompt.paste(text),
            Some(Overlay::Palette(palette)) => palette.paste(text),
            Some(_) => {}
            None => {
                if self.phase == Phase::Ready && self.focus == Focus::Main {
                    let view = self.route.view;
                    self.ctx_effects(view, |view, ctx| view.handle_paste(text, ctx));
                }
            }
        }
    }

    fn on_key(&mut self, key: KeyEvent) {
        let control = key.modifiers.contains(KeyModifiers::CONTROL);
        match &self.phase {
            Phase::Starting(_) => {
                if matches!(key.code, KeyCode::Char('q')) || (control && key.code == KeyCode::Char('c')) {
                    self.quit = true;
                }
                return;
            }
            Phase::Failed(_) => {
                match key.code {
                    KeyCode::Char('q') | KeyCode::Esc => self.quit = true,
                    KeyCode::Char('c') if control => self.quit = true,
                    KeyCode::Char('r') => {
                        self.shutdown();
                        self.start();
                    }
                    _ => {}
                }
                return;
            }
            Phase::Ready => {}
        }
        if !self.overlays.is_empty() {
            self.overlay_key(key);
            return;
        }
        if control && key.code == KeyCode::Char('c') {
            self.request_quit();
            return;
        }
        if control && key.code == KeyCode::Char('k') {
            self.open_palette();
            return;
        }
        if self.focus == Focus::Main {
            let view = self.route.view;
            if self.ctx_effects(view, |view, ctx| view.handle_key(key, ctx)) == Handled::Yes {
                return;
            }
            if self.views[view.index()].editing() {
                if matches!(key.code, KeyCode::BackTab) {
                    self.focus = Focus::Sidebar;
                }
                return;
            }
        } else if self.sidebar_key(key) {
            return;
        }
        self.global_key(key);
    }

    fn sidebar_key(&mut self, key: KeyEvent) -> bool {
        let rows = ViewId::ALL.len() + 1;
        match key.code {
            KeyCode::Up | KeyCode::Char('k') => self.nav_cursor = self.nav_cursor.saturating_sub(1),
            KeyCode::Down | KeyCode::Char('j') => self.nav_cursor = (self.nav_cursor + 1).min(rows - 1),
            KeyCode::Home => self.nav_cursor = 0,
            KeyCode::End => self.nav_cursor = rows - 1,
            KeyCode::Enter | KeyCode::Right | KeyCode::Char('l') | KeyCode::Char(' ') => {
                if self.nav_cursor == 0 {
                    self.command(Command::PickRepo);
                } else {
                    let view = ViewId::ALL[self.nav_cursor - 1];
                    self.navigate(Route::new(view));
                    self.focus = Focus::Main;
                }
            }
            _ => return false,
        }
        true
    }

    fn global_key(&mut self, key: KeyEvent) {
        if key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) {
            return;
        }
        match key.code {
            KeyCode::Char('q') => self.request_quit(),
            KeyCode::Char('?') => self.command(Command::Help),
            KeyCode::Char('/') | KeyCode::Char(':') => self.open_palette(),
            KeyCode::Char('r') => self.command(Command::Refresh),
            KeyCode::Char('c') => self.ask_run_check(),
            KeyCode::Char('a') => self.command(Command::Activity),
            KeyCode::Char('w') => self.command(Command::PickRepo),
            KeyCode::Char(digit) if digit.is_ascii_digit() => {
                if let Some(view) = ViewId::from_key(digit) {
                    self.navigate(Route::new(view));
                }
            }
            KeyCode::Tab | KeyCode::BackTab => {
                self.focus = if self.focus == Focus::Main { Focus::Sidebar } else { Focus::Main };
                if self.focus == Focus::Sidebar {
                    self.nav_cursor = self.route.view.index() + 1;
                }
            }
            KeyCode::Left if self.focus == Focus::Main => self.focus = Focus::Sidebar,
            KeyCode::Esc => {
                if !self.back() && self.focus == Focus::Main {
                    self.focus = Focus::Sidebar;
                    self.nav_cursor = self.route.view.index() + 1;
                }
            }
            _ => {}
        }
    }

    fn overlay_key(&mut self, key: KeyEvent) {
        let Some(top) = self.overlays.last_mut() else {
            return;
        };
        match top {
            Overlay::Confirm(dialog) => match dialog.handle_key(key) {
                DialogOutcome::Open => {}
                DialogOutcome::Cancelled => {
                    self.overlays.pop();
                }
                DialogOutcome::Accepted => {
                    if let Some(Overlay::Confirm(dialog)) = self.overlays.pop() {
                        self.with_ctx(|ctx| dialog.accept(ctx));
                    }
                }
            },
            Overlay::Prompt(prompt) => match prompt.handle_key(key) {
                DialogOutcome::Open => {}
                DialogOutcome::Cancelled => {
                    self.overlays.pop();
                }
                DialogOutcome::Accepted => {
                    if let Some(Overlay::Prompt(prompt)) = self.overlays.pop() {
                        self.with_ctx(|ctx| prompt.accept(ctx));
                    }
                }
            },
            Overlay::Palette(palette) => match palette.handle_key(key) {
                PaletteOutcome::Open => {}
                PaletteOutcome::Cancelled => {
                    self.overlays.pop();
                }
                PaletteOutcome::Chosen(item) => {
                    self.overlays.pop();
                    self.palette_action(item.action);
                }
            },
            Overlay::Help(scroll) => {
                if !scroll.handle_key(key) && matches!(key.code, KeyCode::Esc | KeyCode::Char('q') | KeyCode::Char('?') | KeyCode::Enter) {
                    self.overlays.pop();
                }
            }
            Overlay::Activity(scroll) => {
                if scroll.handle_key(key) {
                    return;
                }
                match key.code {
                    KeyCode::Esc | KeyCode::Char('q') | KeyCode::Char('a') => {
                        self.overlays.pop();
                    }
                    KeyCode::Char('p') => {
                        let prompt = crate::handoff::sync_prompt(self.store.current_run().map(|saved| &saved.run));
                        self.copy(prompt);
                    }
                    KeyCode::Char('l') => {
                        let prompt = crate::handoff::sync_prompt(self.store.current_run().map(|saved| &saved.run));
                        let command = crate::handoff::claude_command(self.store.current_repo(), &prompt);
                        self.copy(command);
                    }
                    KeyCode::Char('x') => {
                        let prompt = crate::handoff::sync_prompt(self.store.current_run().map(|saved| &saved.run));
                        let command = crate::handoff::codex_command(self.store.current_repo(), &prompt);
                        self.copy(command);
                    }
                    KeyCode::Char('C') => self.command(Command::ClearJobs),
                    _ => {}
                }
            }
            Overlay::Repos(selected) => {
                let repos = crate::ui::repo_order(&self.store);
                match key.code {
                    KeyCode::Esc | KeyCode::Char('q') => {
                        self.overlays.pop();
                    }
                    KeyCode::Up | KeyCode::Char('k') => *selected = selected.saturating_sub(1),
                    KeyCode::Down | KeyCode::Char('j') => *selected = (*selected + 1).min(repos.len().saturating_sub(1)),
                    KeyCode::Home => *selected = 0,
                    KeyCode::End => *selected = repos.len().saturating_sub(1),
                    KeyCode::Enter => {
                        let id = repos.get(*selected).map(|repo| repo.id.clone());
                        self.overlays.pop();
                        if let Some(id) = id {
                            self.choose_repo(id);
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    fn on_mouse(&mut self, mouse: MouseEvent) {
        if self.phase != Phase::Ready {
            return;
        }
        let (column, row) = (mouse.column, mouse.row);
        let hit = self.hits.iter().rev().find(|(rect, _)| column >= rect.x && column < rect.right() && row >= rect.y && row < rect.bottom()).map(|(_, hit)| *hit);
        match mouse.kind {
            MouseEventKind::Down(MouseButton::Left) => {
                if self.toasts.click(column, row) {
                    return;
                }
                if !self.overlays.is_empty() {
                    match hit {
                        Some(Hit::ConfirmYes) => self.overlay_key(KeyEvent::from(KeyCode::Char('y'))),
                        Some(Hit::ConfirmCancel) => self.overlay_key(KeyEvent::from(KeyCode::Esc)),
                        _ => {}
                    }
                    return;
                }
                match hit {
                    Some(Hit::Nav(view)) => self.navigate(Route::new(view)),
                    Some(Hit::RepoPicker) => self.command(Command::PickRepo),
                    Some(Hit::Pill) => self.navigate(Route::new(ViewId::Pipeline)),
                    Some(Hit::Review) => self.navigate(Route::new(ViewId::Specs).with("lens", "review")),
                    Some(Hit::Activity) => self.command(Command::Activity),
                    Some(Hit::RunCheck) => self.ask_run_check(),
                    Some(Hit::Palette) => self.open_palette(),
                    _ => {
                        if self.inside_main(column, row) {
                            self.focus = Focus::Main;
                            let view = self.route.view;
                            self.ctx_effects(view, |view, ctx| view.handle_mouse(mouse, ctx));
                        }
                    }
                }
            }
            MouseEventKind::ScrollUp | MouseEventKind::ScrollDown => {
                let up = mouse.kind == MouseEventKind::ScrollUp;
                match self.overlays.last_mut() {
                    Some(Overlay::Help(scroll)) | Some(Overlay::Activity(scroll)) => scroll.scroll_by(if up { -3 } else { 3 }),
                    Some(_) => {}
                    None => {
                        if self.inside_main(column, row) {
                            let view = self.route.view;
                            self.ctx_effects(view, |view, ctx| view.handle_mouse(mouse, ctx));
                        }
                    }
                }
            }
            _ => {}
        }
    }

    fn inside_main(&self, column: u16, row: u16) -> bool {
        let area = self.main_area;
        column >= area.x && column < area.right() && row >= area.y && row < area.bottom()
    }

    /// Draw everything.
    pub fn draw(&mut self, frame: &mut Frame<'_>) {
        crate::ui::draw(self, frame);
    }
}

fn where_from(event: &CheckEvent) -> &'static str {
    if event.source == "console" {
        "another console"
    } else {
        "a terminal"
    }
}

/// Find the checkout and Node, start the console, and read its page token.
fn start_console(root: Option<PathBuf>, node: Option<PathBuf>, env: Vec<(String, String)>) -> Result<Connection, Failure> {
    let fail = |message: String| Failure { message, output: String::new() };
    let root = launch::store_root(root.as_deref(), &launch::process_env).map_err(fail)?;
    let node = match node {
        Some(node) => node,
        None => launch::find_node(&launch::process_env).map_err(fail)?,
    };
    let console = Console::start(&StartOptions { root, node, env, timeout: launch::START_TIMEOUT }).map_err(fail)?;
    let client = Client::connect(console.origin.clone()).map_err(|error| Failure { message: format!("The console started, but its page could not be read: {error}"), output: console.tail.text() })?;
    Ok(Connection { client: Arc::new(client), console: Some(console) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_and_reads_routes_like_the_web_console() {
        let route = Route::new(ViewId::Specs).with("lens", "review").with("spec", "spec/notes/index.md");
        assert_eq!(route.to_string(), "specs?lens=review&spec=spec%2Fnotes%2Findex.md");
        assert_eq!(Route::parse("#/specs?lens=review&spec=spec%2Fnotes%2Findex.md"), Some(route.clone()));
        assert_eq!(Route::parse("pipeline?phase=verify").and_then(|route| route.param("phase").map(str::to_string)), Some("verify".into()));
        assert_eq!(Route::parse("nowhere"), None);
        assert_eq!(route.with("lens", "states").param("lens"), Some("states"));
        assert_eq!(percent_decode("a%2Fb+c%zz%"), "a/b c%zz%");
    }

    #[test]
    fn numbers_the_views_one_to_zero() {
        assert_eq!(ViewId::Overview.key(), '1');
        assert_eq!(ViewId::Operate.key(), '9');
        assert_eq!(ViewId::Worktrees.key(), '0');
        assert_eq!(ViewId::from_key('3'), Some(ViewId::Specs));
        assert_eq!(ViewId::from_id("agents").map(ViewId::title), Some("Harnesses & MCP"));
    }

    #[test]
    fn makes_a_tab_id_of_24_hex_digits() {
        let id = new_tab_id();
        assert_eq!(id.len(), 24);
        assert!(id.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(id, new_tab_id());
    }
}
