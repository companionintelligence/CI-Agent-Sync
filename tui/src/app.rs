//! The console's state machine: connecting, the chrome's state, routing, overlays, jobs and
//! live events. Nothing here blocks: every request runs on a thread and comes back as a
//! [`Msg`] on one channel, which the main loop (or a test) feeds to [`App::update`].
//!
//! Views talk to the app through [`Ctx`]: `spawn` and `track` load or write in the
//! background, `confirm` and `prompt` open dialogs, and `toast`, `navigate`, `copy`,
//! `load_status`, `load_setup`, `changed`, `new_spec` and `run_check` ask the app for the
//! rest. A view never touches the terminal, the network or another view.

use std::any::Any;
use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::Sender;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use ratatui::backend::Backend;
use ratatui::crossterm::event::{Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::layout::Rect;
use ratatui::text::Line;
use ratatui::{Frame, Terminal};

use crate::api::{ActionResult, ApiResult, Catalog, Client, Repos, Runtime, SpecsPayload, StageRun};
use crate::codec::percent_encode;
use crate::handoff;
use crate::http::Origin;
use crate::launch::{self, Console, StartOptions};
use crate::live::{self, CheckEvent, Live, LiveEvent};
use crate::sidebar::{self, Side, SideEntry};
use crate::status::{RepoStatus, SetupStatus};
use crate::store::{Job, JobStatus, Remote, Store, CHECK_JOB, MAX_JOBS, SIGN_OFF_JOB};
use crate::theme::{ColorMode, Scheme, Theme, Tone};
use crate::views::{self, Action, AppEvent, Handled, View};
use crate::widgets::confirm::{ConfirmDialog, Confirmed, DialogOutcome, Prompt};
use crate::widgets::palette::{Palette, PaletteAction, PaletteOutcome};
use crate::widgets::toast::Toasts;
use crate::widgets::ScrollView;

// ---- screens and routes ------------------------------------------------------------------

/// The console's screens, on the keys 1 to 4.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ViewId {
    Home,
    Spec,
    Setup,
    NewApp,
}

impl ViewId {
    pub const ALL: [ViewId; 4] = [ViewId::Home, ViewId::Spec, ViewId::Setup, ViewId::NewApp];

    pub fn index(self) -> usize {
        self as usize
    }

    /// The id the web console's hash routes use.
    pub fn id(self) -> &'static str {
        match self {
            ViewId::Home => "home",
            ViewId::Spec => "spec",
            ViewId::Setup => "setup",
            ViewId::NewApp => "new",
        }
    }

    pub fn title(self) -> &'static str {
        match self {
            ViewId::Home => "Home",
            ViewId::Spec => "Spec",
            ViewId::Setup => "Setup",
            ViewId::NewApp => "New app",
        }
    }

    /// The number key that opens it.
    pub fn key(self) -> char {
        char::from(b'1' + self.index() as u8)
    }

    pub fn from_key(key: char) -> Option<ViewId> {
        ViewId::ALL.into_iter().find(|view| view.key() == key)
    }

    pub fn from_id(id: &str) -> Option<ViewId> {
        ViewId::ALL.into_iter().find(|view| view.id() == id)
    }
}

/// A screen and its parameters, written as the web console's hash routes:
/// `spec?spec=spec%2Fnotes%2Findex.md&view=review`.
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

    /// The route without these parameters.
    pub fn without(mut self, keys: &[&str]) -> Route {
        self.params.retain(|(name, _)| !keys.contains(&name.as_str()));
        self
    }

    /// Take a one-shot parameter (`repo`, `do`) out of the route.
    pub fn take(&mut self, key: &str) -> Option<String> {
        let at = self.params.iter().position(|(name, _)| name == key)?;
        Some(self.params.remove(at).1)
    }

    pub fn param(&self, key: &str) -> Option<&str> {
        self.params.iter().find(|(name, _)| name == key).map(|(_, value)| value.as_str())
    }

    /// Read `spec?view=review`, with or without a leading `#/`. The old console's routes lead
    /// to the new screens, as the web console redirects them; anything unknown is Home.
    pub fn parse(text: &str) -> Route {
        let text = text.trim_start_matches('#').trim_start_matches('/');
        let (id, query) = text.split_once('?').unwrap_or((text, ""));
        let mut route = Route::new(ViewId::Home);
        for pair in query.split('&').filter(|pair| !pair.is_empty()) {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            route = route.with(&percent_decode(key), percent_decode(value));
        }
        match ViewId::from_id(id) {
            Some(view) => Route { view, ..route },
            None => redirected(id, &route),
        }
    }
}

/// Where an old route leads now, with the parameters that still mean something.
fn redirected(id: &str, old: &Route) -> Route {
    let keep = |mut route: Route, keys: &[&str]| {
        for key in keys {
            if let Some(value) = old.param(key) {
                route = route.with(key, value);
            }
        }
        route
    };
    let section = |name: &str| Route::new(ViewId::Setup).with("section", name);
    let route = match id {
        "" | "overview" => Route::new(ViewId::Home),
        "pipeline" => match old.param("phase") {
            Some(phase) => section("workflows").with("phase", phase),
            None => Route::new(ViewId::Home).with("details", "check"),
        },
        "specs" => {
            let route = keep(Route::new(ViewId::Spec), &["spec"]);
            let route = match old.param("lens") {
                Some("stories") => route.with("tab", "rules"),
                Some("states") => route.with("tab", "rules").with("try", "1"),
                Some(view @ ("split" | "source" | "review")) => route.with("view", view),
                Some("prototypes") => route.with("tab", "coverage"),
                _ => route,
            };
            keep(route, &["rule", "proto"])
        }
        "blueprints" => Route::new(ViewId::NewApp),
        "toolchains" => section("tools"),
        "skills" => keep(section("skills"), &["skill"]),
        "agents" => section("harnesses"),
        "workflows" | "operate" | "worktrees" => section(id),
        _ => return Route::new(ViewId::Home),
    };
    keep(route, &["repo", "do"])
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
    NewSpec,
    Refresh,
    Activity,
    Help,
    PickRepo,
    ClearJobs,
    /// Light or dark.
    Theme,
    /// Show or hide the Quint on the Spec screen.
    Quint,
    /// Asks first when a view has unsaved edits.
    Quit,
}

// ---- messages ----------------------------------------------------------------------------

/// Everything that reaches the app, on one channel.
pub enum Msg {
    Input(Event),
    /// Everything the terminal had waiting, handled before the next draw: keys typed ahead
    /// cannot answer a question they opened.
    Inputs(Vec<Event>),
    Tick,
    Live(Box<LiveEvent>),
    Shell(Box<ShellMsg>),
    /// A result for one view, from `Ctx::spawn` or `Ctx::track`.
    View(ViewId, Box<dyn Any + Send>),
    JobDone { id: u64, status: JobStatus, message: String },
    /// The process was told to stop (SIGTERM or SIGHUP): quit, without asking.
    Stop,
}

impl fmt::Debug for Msg {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Msg::Input(event) => write!(f, "Input({event:?})"),
            Msg::Inputs(events) => write!(f, "Inputs({events:?})"),
            Msg::Tick => f.write_str("Tick"),
            Msg::Live(event) => write!(f, "Live({event:?})"),
            Msg::Shell(message) => write!(f, "Shell({})", message.name()),
            Msg::View(view, _) => write!(f, "View({view:?})"),
            Msg::JobDone { id, status, .. } => write!(f, "JobDone({id}, {status:?})"),
            Msg::Stop => f.write_str("Stop"),
        }
    }
}

/// Results of the app's own background work (always boxed in [`Msg::Shell`], so the sizes of
/// its variants do not matter). A `serial` numbers the request an answer belongs to: an older
/// answer that arrives late is dropped, and 0 is always taken.
#[allow(clippy::large_enum_variant)]
pub enum ShellMsg {
    Connected(Result<Connection, Failure>),
    Booted(ApiResult<Boot>),
    Specs { repo: String, serial: u64, result: ApiResult<SpecsPayload> },
    Status { repo: String, serial: u64, result: ApiResult<RepoStatus> },
    Setup { repo: String, serial: u64, result: ApiResult<SetupStatus> },
    /// The repository list again, for its dots.
    Repos { serial: u64, result: ApiResult<Repos> },
    Checked { repo: String, job: u64, result: ApiResult<StageRun> },
    SpecCreated { repo: String, job: u64, result: ApiResult<ActionResult> },
    /// The console page read again: None while it carries the same token; else a client for
    /// the restarted console, and what it serves.
    Reread(ApiResult<Option<(Arc<Client>, Boot)>>),
}

impl ShellMsg {
    fn name(&self) -> &'static str {
        match self {
            ShellMsg::Connected(_) => "Connected",
            ShellMsg::Booted(_) => "Booted",
            ShellMsg::Specs { .. } => "Specs",
            ShellMsg::Status { .. } => "Status",
            ShellMsg::Setup { .. } => "Setup",
            ShellMsg::Repos { .. } => "Repos",
            ShellMsg::Checked { .. } => "Checked",
            ShellMsg::SpecCreated { .. } => "SpecCreated",
            ShellMsg::Reread(_) => "Reread",
        }
    }
}

/// Whether an answer to request `serial` is still wanted.
fn wanted(serial: u64, latest: Option<&u64>) -> bool {
    serial == 0 || latest == Some(&serial)
}

/// Whether data is here or on its way.
fn held<T>(remote: Option<&Remote<T>>) -> bool {
    matches!(remote, Some(Remote::Ready(_) | Remote::Loading))
}

/// A request went out: show loading, unless the old answer still stands.
fn pending<T>(remote: &mut Remote<T>) {
    if !matches!(remote, Remote::Ready(_)) {
        *remote = Remote::Loading;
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
    /// Change the address without opening it again or adding to the history.
    Replace(Route),
    Back,
    BackOr(Route),
    Confirm(Box<ConfirmDialog>),
    Prompt(Box<Prompt>),
    LoadSpecs { repo: String, force: bool },
    LoadStatus { repo: String, force: bool },
    LoadSetup { fresh: bool },
    Changed { repo: String, setup: bool },
    RunCheck,
    StartCheck(Confirmed, String),
    NewSpec,
    CreateSpec(Confirmed, String, String),
    Copy(String),
    ChooseRepo(String),
    /// Fetch the workspace's repositories again (a new folder).
    ReloadRepos,
    /// A message for a view, delivered at once (a dialog's yes, say).
    Send(ViewId, Box<dyn Any + Send>),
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

    /// Keep the screen as it is under a new address (a panel opened, a tab remembered).
    pub fn replace(&mut self, route: Route) {
        self.effects.push(Effect::Replace(route));
    }

    /// The previous route, as Esc.
    pub fn back(&mut self) {
        self.effects.push(Effect::Back);
    }

    /// The previous route, or `route` when there is none.
    pub fn back_or(&mut self, route: Route) {
        self.effects.push(Effect::BackOr(route));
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

    /// Load the chosen repository's status (once, unless `force`).
    pub fn load_status(&mut self, force: bool) {
        self.effects.push(Effect::LoadStatus { repo: self.store.repo.clone(), force });
    }

    /// Load the chosen repository's setup checklist (once); `fresh` probes this machine's tools
    /// again.
    pub fn load_setup(&mut self, fresh: bool) {
        self.effects.push(Effect::LoadSetup { fresh });
    }

    /// Something was written into `repo`: load what shows it again, the setup checklist too
    /// when `setup`.
    pub fn changed(&mut self, repo: impl Into<String>, setup: bool) {
        self.effects.push(Effect::Changed { repo: repo.into(), setup });
    }

    /// Ask to run the check in the chosen repository (the app confirms first).
    pub fn run_check(&mut self) {
        self.effects.push(Effect::RunCheck);
    }

    /// Ask for a new spec's name, then confirm and write it.
    pub fn new_spec(&mut self) {
        self.effects.push(Effect::NewSpec);
    }

    /// Put text on the clipboard (OSC 52) and show it in a toast. Never run.
    pub fn copy(&mut self, text: impl Into<String>) {
        self.effects.push(Effect::Copy(text.into()));
    }

    pub fn choose_repo(&mut self, id: impl Into<String>) {
        self.effects.push(Effect::ChooseRepo(id.into()));
    }

    /// Fetch the list of repositories again.
    pub fn reload_repos(&mut self) {
        self.effects.push(Effect::ReloadRepos);
    }

    /// Hand `message` to the view's `handle_message`: how a dialog's answer reaches the view
    /// that asked.
    pub fn send<T: Send + 'static>(&mut self, view: ViewId, message: T) {
        self.effects.push(Effect::Send(view, Box::new(message)));
    }

    pub fn command(&mut self, command: Command) {
        self.effects.push(Effect::Command(command));
    }

    pub(crate) fn start_check(&mut self, confirmed: Confirmed, repo: String) {
        self.effects.push(Effect::StartCheck(confirmed, repo));
    }

    pub(crate) fn create_spec(&mut self, confirmed: Confirmed, repo: String, area: String) {
        self.effects.push(Effect::CreateSpec(confirmed, repo, area));
    }

    pub(crate) fn quit_now(&mut self) {
        self.effects.push(Effect::Quit);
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
    /// The repository picker: the chosen repository, and the rows its list showed.
    Repos { selected: usize, rows: usize },
}

/// The question about unsaved edits in the notice a too small terminal shows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum QuitAsk {
    No,
    /// `q` asked it; it is not on screen yet.
    Asked,
    /// On screen: `y` answers it.
    Shown,
}

/// Things on screen a click can hit.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Hit {
    Side(SideEntry),
    Home,
    RepoPicker,
    Activity,
    ConfirmCancel,
    ConfirmYes,
}

/// Where the console serves the workspace and each repository from: drafts are kept by
/// repository id, and belong to these folders.
#[derive(Default)]
struct Served {
    root: String,
    /// Repository id to the folder shown for it.
    folders: HashMap<String, String>,
}

impl Served {
    fn of(list: &Repos) -> Served {
        let mut served = Served { root: list.root.clone(), folders: HashMap::new() };
        served.add(list);
        served
    }

    /// Keep the folder of each repository first seen now.
    fn add(&mut self, list: &Repos) {
        for repo in &list.repos {
            self.folders.entry(repo.id.clone()).or_insert_with(|| repo.display.clone());
        }
    }

    /// Whether `list` is of another workspace, or serves a known id from another folder.
    fn moved(&self, list: &Repos) -> bool {
        list.root != self.root || list.repos.iter().any(|repo| self.folders.get(&repo.id).is_some_and(|folder| *folder != repo.display))
    }
}

/// What quitting would stop, as the questions about it name it.
pub(crate) fn stopping_name(jobs: &[&Job]) -> Option<&'static str> {
    match jobs {
        [] => None,
        [job] if job.kind == SIGN_OFF_JOB => Some("the sign-off"),
        [_] => Some("the check"),
        _ => Some("what is running"),
    }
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
    /// The left column: its cursor and whether the other checkouts are open.
    pub(crate) side: Side,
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
    /// Numbers the console's own requests, and the latest of each kind.
    serial: u64,
    specs_serials: HashMap<String, u64>,
    status_serials: HashMap<String, u64>,
    setup_serial: u64,
    repos_serial: u64,
    /// The repository list's dots are out of date, and whether a new list is on its way.
    dots_due: bool,
    dots_in_flight: bool,
    /// The live stream has been ready once: when it is again, events may have been missed.
    live_seen: bool,
    /// The console page is being read again, to see whether the console restarted.
    rereading: bool,
    served: Served,
    clipboard: Vec<String>,
    /// Ctrl-L asked for every cell of the next frame.
    repaint: bool,
    /// The terminal is below the smallest size: only the size notice shows.
    pub(crate) too_small: bool,
    pub(crate) quit_ask: QuitAsk,
    /// Leaving: only that the console is stopping shows.
    pub(crate) stopping: bool,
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
            route: Route::new(ViewId::Home),
            history: Vec::new(),
            focus: Focus::Main,
            side: Side::default(),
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
            serial: 0,
            specs_serials: HashMap::new(),
            status_serials: HashMap::new(),
            setup_serial: 0,
            repos_serial: 0,
            dots_due: false,
            dots_in_flight: false,
            live_seen: false,
            rereading: false,
            served: Served::default(),
            clipboard: Vec::new(),
            repaint: false,
            too_small: false,
            quit_ask: QuitAsk::No,
            stopping: false,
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
            Overlay::Repos { .. } => "repos",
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

    /// Before [`App::shutdown`] waits for a console this app started: the next frame says it
    /// is stopping. False when there is none to wait for.
    pub fn announce_stop(&mut self) -> bool {
        self.stopping = self.console.is_some();
        self.stopping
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
        let mut effects = ctx.into_effects();
        // A question that would write, or a name prompt, from a screen no longer on show (the
        // data it waited for came late) would open over another screen: drop it. Whatever
        // asked for it was used up.
        if view != self.route.view {
            effects.retain(|effect| !matches!(effect, Effect::Prompt(_)) && !matches!(effect, Effect::Confirm(dialog) if dialog.writes_on_yes()));
        }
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
            Msg::Inputs(events) => {
                for event in events {
                    if self.quit {
                        break;
                    }
                    self.on_input(event);
                }
            }
            Msg::Tick => self.on_tick(),
            Msg::Live(event) => self.on_live(*event),
            Msg::Shell(message) => self.on_shell(*message),
            Msg::View(view, payload) => {
                self.ctx_effects(view, |view, ctx| view.handle_message(payload, ctx));
            }
            Msg::JobDone { id, status, message } => self.finish_job(id, status, message),
            Msg::Stop => self.quit = true,
        }
        if self.tasks.client.as_ref().is_some_and(|client| client.take_stale()) {
            self.reread_console();
        }
    }

    fn on_tick(&mut self) {
        self.ticks = self.ticks.wrapping_add(1);
        self.toasts.expire(Instant::now());
        if self.dots_due && !self.dots_in_flight {
            self.load_repos();
        }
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
                self.live_seen = false;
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
                self.served = Served::of(&boot.repos);
                self.store.catalog = Some(boot.catalog);
                self.store.workspace_root = boot.repos.root;
                self.store.repos = boot.repos.repos;
                self.store.runtime = boot.runtime;
                if !self.store.repos.iter().any(|repo| repo.id == self.store.repo) {
                    self.store.repo = "self".into();
                }
                // Whatever was loaded belongs to the console before.
                self.store.specs.clear();
                self.store.statuses.clear();
                self.store.setup = Remote::NotAsked;
                self.store.probing = false;
                self.dots_in_flight = false;
                self.phase = Phase::Ready;
                let repo = self.store.repo.clone();
                self.load_specs(&repo, false);
                self.load_status(&repo, false);
                self.load_setup(false, false);
                let route = self.route.clone();
                self.ctx_effects(route.view, |view, ctx| view.enter(&route, ctx));
            }
            ShellMsg::Booted(Err(error)) => {
                let output = self.console.as_ref().map(|console| console.tail.text()).unwrap_or_default();
                self.phase = Phase::Failed(Failure { message: format!("The console answered, but its catalog could not be read: {error}"), output });
            }
            ShellMsg::Specs { repo, serial, result } => {
                if wanted(serial, self.specs_serials.get(&repo)) {
                    self.store.specs.insert(repo.clone(), Remote::from_result(result));
                    self.broadcast(AppEvent::SpecsLoaded(repo));
                }
            }
            ShellMsg::Status { repo, serial, result } => {
                if wanted(serial, self.status_serials.get(&repo)) {
                    self.store.statuses.insert(repo.clone(), Remote::from_result(result));
                    self.broadcast(AppEvent::StatusLoaded(repo));
                }
            }
            ShellMsg::Setup { repo, serial, result } => {
                if repo == self.store.repo && wanted(serial, Some(&self.setup_serial)) {
                    self.store.setup = Remote::from_result(result);
                    self.store.probing = false;
                }
            }
            ShellMsg::Repos { serial, result } => {
                if wanted(serial, Some(&self.repos_serial)) {
                    self.repos_loaded(result);
                }
            }
            ShellMsg::Checked { repo, job, result } => self.check_done(repo, job, result),
            ShellMsg::SpecCreated { repo, job, result } => self.spec_created(repo, job, result),
            ShellMsg::Reread(result) => {
                self.rereading = false;
                if let Ok(Some((client, boot))) = result {
                    self.take_up(client, boot);
                }
            }
        }
    }

    // -- a console that restarted --

    /// Read the console page again, off this thread: a console that restarted at this address
    /// has a new token, and refuses every write sent with the old one.
    fn reread_console(&mut self) {
        if self.rereading || self.phase != Phase::Ready {
            return;
        }
        let Some(client) = self.tasks.client.clone() else {
            return;
        };
        self.rereading = true;
        let tx = self.tasks.tx.clone();
        thread::spawn(move || {
            let result = (|| -> ApiResult<Option<(Arc<Client>, Boot)>> {
                if client.console_page_ok()? {
                    return Ok(None);
                }
                let client = Client::connect(client.origin().clone())?;
                let boot = Boot { catalog: client.catalog()?, repos: client.repos()?, runtime: client.runtime().ok() };
                Ok(Some((Arc::new(client), boot)))
            })();
            let _ = tx.send(Msg::Shell(Box::new(ShellMsg::Reread(result))));
        });
    }

    /// Use the restarted console from now on. Nothing it refused is sent again, and an open
    /// question about a write is dropped, to be asked again. While there are drafts, a console
    /// that serves their repository ids from other folders is not taken up: they would be
    /// saved there.
    fn take_up(&mut self, client: Arc<Client>, boot: Boot) {
        let moved = self.served.moved(&boot.repos);
        if moved && !self.unsaved().is_empty() {
            self.toast(Tone::Warn, "The console now serves another workspace. Copy or discard your unsaved text, then try again.");
            return;
        }
        self.tasks.client = Some(client);
        if moved {
            // Nothing shown is about these folders: start again, at Home.
            self.overlays.clear();
            self.views = views::all();
            self.history.clear();
            self.route = Route::new(ViewId::Home);
            self.focus = Focus::Main;
            self.side = Side::default();
            self.toast(Tone::Warn, "The console now serves another workspace.");
            self.on_shell(ShellMsg::Booted(Ok(boot)));
            return;
        }
        let asked = self.overlays.len();
        self.overlays.retain(|overlay| !matches!(overlay, Overlay::Confirm(dialog) if dialog.writes_on_yes()));
        let words = if self.overlays.len() < asked { "The console restarted. Ask again." } else { "Reconnected to the restarted console." };
        self.store.catalog = Some(boot.catalog);
        self.store.runtime = boot.runtime;
        self.repos_loaded(Ok(boot.repos));
        // What was loaded before may have changed; other repositories load when chosen.
        let repo = self.store.repo.clone();
        self.store.specs.retain(|id, _| *id == repo);
        self.store.statuses.retain(|id, _| *id == repo);
        self.specs_serials.retain(|id, _| *id == repo);
        self.status_serials.retain(|id, _| *id == repo);
        self.store.probing = false;
        self.load_specs(&repo, true);
        self.load_status(&repo, true);
        self.load_setup(true, false);
        self.toast(Tone::Info, words);
    }

    // -- loading --

    /// Ask the console for something on a thread; the answer comes back as a [`ShellMsg`]
    /// carrying the number returned here. None while the console is not connected.
    fn request(&mut self, work: impl FnOnce(&Client, u64) -> ShellMsg + Send + 'static) -> Option<u64> {
        let client = self.tasks.client.clone()?;
        self.serial += 1;
        let serial = self.serial;
        let tx = self.tasks.tx.clone();
        thread::spawn(move || {
            let _ = tx.send(Msg::Shell(Box::new(work(&client, serial))));
        });
        Some(serial)
    }

    fn load_specs(&mut self, repo: &str, force: bool) {
        if self.phase != Phase::Ready || (!force && held(self.store.specs.get(repo))) {
            return;
        }
        let id = repo.to_string();
        if let Some(serial) = self.request(move |client, serial| {
            let result = client.specs(&id);
            ShellMsg::Specs { repo: id, serial, result }
        }) {
            self.specs_serials.insert(repo.to_string(), serial);
            pending(self.store.specs.entry(repo.to_string()).or_insert(Remote::NotAsked));
        }
    }

    fn load_status(&mut self, repo: &str, force: bool) {
        if self.phase != Phase::Ready || (!force && held(self.store.statuses.get(repo))) {
            return;
        }
        let id = repo.to_string();
        if let Some(serial) = self.request(move |client, serial| {
            let result = client.status(&id);
            ShellMsg::Status { repo: id, serial, result }
        }) {
            self.status_serials.insert(repo.to_string(), serial);
            pending(self.store.statuses.entry(repo.to_string()).or_insert(Remote::NotAsked));
        }
    }

    /// The chosen repository's setup checklist; `fresh` probes the tools again.
    fn load_setup(&mut self, force: bool, fresh: bool) {
        if self.phase != Phase::Ready || (!force && !fresh && held(Some(&self.store.setup))) {
            return;
        }
        let repo = self.store.repo.clone();
        if let Some(serial) = self.request(move |client, serial| {
            let result = client.setup(&repo, fresh);
            ShellMsg::Setup { repo, serial, result }
        }) {
            self.setup_serial = serial;
            self.store.probing |= fresh;
            pending(&mut self.store.setup);
        }
    }

    fn load_repos(&mut self) {
        if self.phase != Phase::Ready {
            return;
        }
        if let Some(serial) = self.request(|client, serial| ShellMsg::Repos { serial, result: client.repos() }) {
            self.repos_serial = serial;
            self.dots_due = false;
            self.dots_in_flight = true;
        }
    }

    /// A new repository list; the chosen repository stays even if its checkout is gone.
    fn repos_loaded(&mut self, result: ApiResult<Repos>) {
        self.dots_in_flight = false;
        if let Ok(list) = result {
            self.served.add(&list);
            let picked = self.store.current_repo().cloned();
            self.store.workspace_root = list.root;
            self.store.repos = list.repos;
            if let Some(picked) = picked.filter(|picked| !self.store.repos.iter().any(|repo| repo.id == picked.id)) {
                self.store.repos.push(picked);
            }
        }
    }

    /// Something changed in `repo`: load what shows it again, and its dot.
    fn changed(&mut self, repo: &str, setup: bool) {
        if repo == self.store.repo {
            self.load_specs(repo, true);
            self.load_status(repo, true);
            if setup {
                self.load_setup(true, false);
            }
        } else {
            self.store.specs.remove(repo);
            self.specs_serials.remove(repo);
            self.forget_status(repo);
        }
        self.dots_due = true;
    }

    /// The repository's status is old news: load the chosen one's again, drop another's.
    fn forget_status(&mut self, repo: &str) {
        if repo == self.store.repo {
            self.load_status(repo, true);
        } else {
            self.store.statuses.remove(repo);
            self.status_serials.remove(repo);
        }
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

    // -- the check and new specs, here and elsewhere --

    fn ask_run_check(&mut self) {
        if self.phase != Phase::Ready {
            return;
        }
        let repo = self.store.repo.clone();
        let name = self.store.repo_name(&repo).to_string();
        if self.store.is_running(&repo) {
            self.toast(Tone::Info, format!("A check is already running in {name}."));
            return;
        }
        let dialog = ConfirmDialog::new("Run the check?")
            .text(format!("Checks every spec in {name}: its model, its rules on simulated runs and which tests cite them. No test is run."))
            .text("It runs the verification tools, from the repository's own checkout when it has them. Nothing is written except the tools' caches.")
            .writes(format!("the verification tools' caches in {name}"))
            .writes("a started and a finished line in this machine's run log (runs.jsonl in the CI Agent Sync state folder)")
            .confirm_label("Run check")
            .on_confirm(move |confirmed, ctx| ctx.start_check(confirmed, repo));
        self.overlays.push(Overlay::Confirm(Box::new(dialog)));
    }

    fn start_check(&mut self, confirmed: Confirmed, repo: String) {
        let Some(client) = self.tasks.client.clone() else {
            return;
        };
        let job = self.add_job(CHECK_JOB.into(), &repo);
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
                    self.toast(Tone::Ok, "Check finished: nothing failed");
                } else {
                    self.toast(Tone::Error, "Check finished with problems");
                }
            }
            Err(error) => {
                self.finish_job(job, JobStatus::Error, error.message.clone());
                self.toast(Tone::Error, error.message);
            }
        }
        self.after_run(&repo);
    }

    /// After a run: the status and the specs (the review stage, the lock) change.
    fn after_run(&mut self, repo: &str) {
        self.changed(repo, false);
        self.broadcast(AppEvent::RunFinished(repo.to_string()));
    }

    fn new_spec(&mut self) {
        if self.phase != Phase::Ready {
            return;
        }
        // A read-only repository takes no spec: say why instead of asking.
        if let Some(reason) = self.store.read_only().map(str::to_string) {
            self.toast(Tone::Warn, reason);
            return;
        }
        let repo = self.store.repo.clone();
        let name = self.store.repo_name(&repo).to_string();
        let prompt = Prompt::new("New spec", "Spec area name")
            .hint("Writes a starter spec/<area>/index.md with one story and rule. It never overwrites a file with content.")
            .validate(|area| area.is_empty().then(|| "Name the spec's area, such as notes or billing/refunds".into()))
            .on_submit(move |area, ctx| {
                let file = format!("spec/{area}/index.md in {name}");
                let dialog = ConfirmDialog::new("New spec")
                    .text(format!("Writes a starter {file}, with one story and rule."))
                    .writes(file)
                    .confirm_label("Create spec")
                    .on_confirm(move |confirmed, ctx| ctx.create_spec(confirmed, repo, area));
                ctx.confirm(dialog);
            });
        self.overlays.push(Overlay::Prompt(Box::new(prompt)));
    }

    fn create_spec(&mut self, confirmed: Confirmed, repo: String, area: String) {
        let Some(client) = self.tasks.client.clone() else {
            return;
        };
        let job = self.add_job("New spec".into(), &repo);
        let tx = self.tasks.tx.clone();
        thread::spawn(move || {
            let result = client.spec_new(confirmed, &repo, &area);
            let _ = tx.send(Msg::Shell(Box::new(ShellMsg::SpecCreated { repo, job, result })));
        });
    }

    fn spec_created(&mut self, repo: String, job: u64, result: ApiResult<ActionResult>) {
        let (status, message) = match result {
            Ok(result) => (JobStatus::from_status(&result.status), if result.message.is_empty() { "Created".to_string() } else { result.message }),
            Err(error) => (JobStatus::Error, error.message),
        };
        self.finish_job(job, status, message.clone());
        self.toast(status.tone(), message);
        self.changed(&repo, false);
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
        if self.own(&event) {
            // This console's own run has its job already; the status now says it is running.
            self.forget_status(&event.repo);
            self.dots_due = true;
            return;
        }
        if self.remote_runs.contains_key(&event.run) {
            return;
        }
        let job = self.add_job(format!("Check in {}", where_from(&event)), &event.repo);
        self.remote_runs.insert(event.run.clone(), (event.repo.clone(), job));
        self.store.running.add(&event.repo);
        self.forget_status(&event.repo);
        self.dots_due = true;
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
            None => self.add_job(format!("Check in {}", where_from(&event)), &event.repo),
        };
        let stages = event.stages.clone().unwrap_or_default();
        let advisory = event.advisory_failed.unwrap_or(0);
        let verdict = live::headline(event.status.as_deref(), &stages, &event.source, advisory);
        let ok = event.status.as_deref() == Some("ok");
        // A run that passed with advisory entries that did not pass is not all good.
        let status = if ok && advisory == 0 { JobStatus::Ok } else if ok || stopped { JobStatus::Warn } else { JobStatus::Error };
        let message = if stopped { "Stopped before it finished".to_string() } else { event.next.as_ref().map(|next| next.action.clone()).unwrap_or_else(|| verdict.clone()) };
        self.finish_job(job, status, message);
        let name = self.store.repo_name(&event.repo).to_string();
        if stopped {
            self.toast(Tone::Warn, format!("Check stopped in {} before it finished: {name}", where_from(&event)));
        } else {
            let tone = if !ok { Tone::Error } else if advisory > 0 { Tone::Warn } else { Tone::Ok };
            self.toast(tone, format!("Check finished in {}: {name} - {verdict}", where_from(&event)));
        }
        self.after_run(&event.repo);
    }

    /// After a (re)connect: runs this console still shows as running that the server no
    /// longer has ended meanwhile, and what changed while the stream was down is loaded again.
    fn live_ready(&mut self, open: Vec<String>) {
        let ended: Vec<String> = self.remote_runs.keys().filter(|run| !open.contains(run)).cloned().collect();
        for run in ended {
            if let Some((repo, job)) = self.remote_runs.remove(&run) {
                self.store.running.remove(&repo);
                self.finish_job(job, JobStatus::Warn, "Ended while this console was offline; run the check again to see the outcome.".into());
                self.after_run(&repo);
            }
        }
        if self.live_seen {
            let repo = self.store.repo.clone();
            self.load_status(&repo, true);
            self.load_specs(&repo, true);
            self.dots_due = true;
            // The stream was down: the console may have restarted.
            self.reread_console();
        }
        self.live_seen = true;
    }

    // -- routing --

    /// Open a route, pushing the one on screen for Esc. `repo=` chooses a repository first and
    /// `do=` asks the screen for an action; both are taken out of the address.
    pub fn navigate(&mut self, mut route: Route) {
        if let Some(id) = route.take("repo") {
            if id != self.store.repo && self.store.repos.iter().any(|repo| repo.id == id) {
                self.choose_repo(id, Some(route));
                return;
            }
        }
        let action = route.take("do");
        if route == self.route {
            self.focus = Focus::Main;
        } else {
            let previous = std::mem::replace(&mut self.route, route.clone());
            self.history.push(previous);
            if self.history.len() > 100 {
                self.history.remove(0);
            }
            self.open(route);
        }
        if let Some(action) = action {
            self.run_do(&action);
        }
    }

    /// A link's `do=`: the same handler as its key, which asks before it writes (with Cancel
    /// focused, so a link alone writes nothing).
    fn run_do(&mut self, action: &str) {
        if self.phase != Phase::Ready {
            return;
        }
        match action {
            "run-check" => {
                if !self.store.is_running(&self.store.repo) {
                    self.ask_run_check();
                }
            }
            "new-spec" => self.new_spec(),
            "edit" => self.view_act(ViewId::Spec, Action::Edit),
            "signoff" => self.view_act(ViewId::Spec, Action::Signoff),
            "link" => self.view_act(ViewId::Setup, Action::Link),
            _ => {}
        }
    }

    /// Ask the screen on show, when it is `view`, to run an action.
    fn view_act(&mut self, view: ViewId, action: Action) {
        if self.route.view == view {
            self.ctx_effects(view, |view, ctx| view.act(action, ctx));
        }
    }

    fn open(&mut self, route: Route) {
        self.side.cursor = None;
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

    pub(crate) fn unsaved(&self) -> Vec<String> {
        self.views.iter().filter_map(|view| view.unsaved().map(|what| format!("{}: {what}", view.id().title()))).collect()
    }

    /// Choose a repository, then open `then` (or stay on the screen). Unsaved edits are kept
    /// by repository, so nothing is lost.
    fn choose_repo(&mut self, id: String, then: Option<Route>) {
        if !self.store.repos.iter().any(|repo| repo.id == id) {
            return;
        }
        if id == self.store.repo {
            if let Some(route) = then {
                self.navigate(route);
            }
            return;
        }
        self.store.repo = id.clone();
        self.store.setup = Remote::NotAsked;
        self.store.probing = false;
        self.side.cursor = None;
        self.load_specs(&id, false);
        self.load_status(&id, false);
        self.load_setup(false, false);
        self.broadcast(AppEvent::RepoChanged);
        let (route, action) = match then {
            Some(mut route) => {
                let action = route.take("do");
                (route, action)
            }
            // Stay on the screen, without what named the other repository's files.
            None => (self.route.clone().without(&["spec", "rule", "try", "replay", "view", "proto", "tab"]), None),
        };
        if route == self.route {
            self.open(route);
        } else {
            let previous = std::mem::replace(&mut self.route, route.clone());
            self.history.push(previous);
            self.open(route);
        }
        if let Some(action) = action {
            self.run_do(&action);
        }
    }

    /// The checks and sign-offs quitting would stop: those this app started, on a console it
    /// started too. An attached console carries on without it.
    pub(crate) fn stopped_by_quitting(&self) -> Vec<&Job> {
        if !self.store.own_console {
            return Vec::new();
        }
        self.store.jobs.iter().filter(|job| job.status == JobStatus::Running && matches!(job.kind.as_str(), CHECK_JOB | SIGN_OFF_JOB)).collect()
    }

    /// Quit, after asking when edits would be lost or a running check or sign-off stopped.
    fn request_quit(&mut self) {
        let unsaved = self.unsaved();
        let running = self.stopped_by_quitting();
        let name = stopping_name(&running);
        let stops: Vec<String> = running
            .iter()
            .map(|job| {
                let repo = self.store.repo_name(&job.repo);
                if job.kind == SIGN_OFF_JOB {
                    format!("The sign-off in {repo} is still running. Quitting stops it, and nothing is signed off.")
                } else {
                    format!("The check in {repo} is still running. Quitting stops it, and the run log shows it as stopped.")
                }
            })
            .collect();
        if unsaved.is_empty() && stops.is_empty() {
            self.quit = true;
            return;
        }
        let title = match name {
            Some(name) if unsaved.is_empty() => format!("Quit and stop {name}?"),
            _ => "Quit with unsaved edits?".to_string(),
        };
        let mut dialog = ConfirmDialog::ask(title, |ctx| ctx.quit_now());
        if !unsaved.is_empty() {
            dialog = dialog.text("Edits that are not saved yet will be lost:").lines(unsaved.iter().map(|what| Line::from(format!("  - {what}"))).collect());
        }
        for sentence in stops {
            dialog = dialog.text(sentence);
        }
        let (label, tone) = if unsaved.is_empty() { ("Quit and stop", Tone::Warn) } else { ("Quit and discard", Tone::Error) };
        self.overlays.push(Overlay::Confirm(Box::new(dialog.confirm_label(label).tone(tone))));
    }

    fn command(&mut self, command: Command) {
        match command {
            Command::RunCheck => self.ask_run_check(),
            Command::NewSpec => self.new_spec(),
            Command::Refresh => {
                let view = self.route.view;
                self.ctx_effects(view, |view, ctx| view.refresh(ctx));
                // The repository list too: a new app is listed once it is a git repository.
                self.dots_due = true;
            }
            Command::Activity => self.toggle(Overlay::Activity(ScrollView::new())),
            Command::Help => self.toggle(Overlay::Help(ScrollView::new())),
            Command::PickRepo => {
                let index = crate::ui::repo_order(&self.store).iter().position(|repo| repo.id == self.store.repo).unwrap_or(0);
                self.overlays.push(Overlay::Repos { selected: index, rows: 0 });
            }
            Command::ClearJobs => self.store.jobs.retain(|job| job.status == JobStatus::Running),
            Command::Theme => {
                if self.theme.mode == ColorMode::None {
                    self.toast(Tone::Info, "This terminal draws without colour.");
                } else {
                    let scheme = if self.theme.scheme == Scheme::Dark { Scheme::Light } else { Scheme::Dark };
                    self.theme = Theme::new(self.theme.mode, scheme);
                }
            }
            Command::Quint => {
                self.store.quint = !self.store.quint;
                // Quint shows with the rules, so go to them from elsewhere on the Spec screen.
                if let Some(route) = views::spec::quint_route(&self.store, &self.route) {
                    self.navigate(route);
                }
            }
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
        let items = crate::menu::items(self);
        self.overlays.push(Overlay::Palette(Box::new(Palette::new(items))));
    }

    fn palette_action(&mut self, action: PaletteAction) {
        match action {
            PaletteAction::Navigate(route) => self.navigate(route),
            PaletteAction::Repo(id) => self.choose_repo(id, Some(Route::new(ViewId::Home))),
            PaletteAction::Command(command) => self.command(command),
            PaletteAction::Copy(text) => self.copy(text),
            PaletteAction::Act(route, action) => {
                let view = route.view;
                self.navigate(route);
                self.view_act(view, action);
            }
        }
    }

    // -- effects --

    fn apply(&mut self, effects: Vec<Effect>) {
        for effect in effects {
            match effect {
                Effect::Toast(tone, text) => self.toast(tone, text),
                Effect::Navigate(route) => self.navigate(route),
                // Only the screen on show may change its address.
                Effect::Replace(route) => {
                    if route.view == self.route.view {
                        self.route = route;
                    }
                }
                Effect::Back => {
                    self.back();
                }
                Effect::BackOr(route) => {
                    if !self.back() {
                        self.route = route.clone();
                        self.open(route);
                    }
                }
                Effect::Confirm(dialog) => self.overlays.push(Overlay::Confirm(dialog)),
                Effect::Prompt(prompt) => self.overlays.push(Overlay::Prompt(prompt)),
                Effect::LoadSpecs { repo, force } => self.load_specs(&repo, force),
                Effect::LoadStatus { repo, force } => self.load_status(&repo, force),
                Effect::LoadSetup { fresh } => self.load_setup(false, fresh),
                Effect::Changed { repo, setup } => self.changed(&repo, setup),
                Effect::RunCheck => self.ask_run_check(),
                Effect::StartCheck(confirmed, repo) => self.start_check(confirmed, repo),
                Effect::NewSpec => self.new_spec(),
                Effect::CreateSpec(confirmed, repo, area) => self.create_spec(confirmed, repo, area),
                Effect::Copy(text) => self.copy(text),
                Effect::ChooseRepo(id) => self.choose_repo(id, None),
                Effect::ReloadRepos => self.dots_due = true,
                Effect::Send(view, message) => self.ctx_effects(view, |view, ctx| view.handle_message(message, ctx)),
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
            Event::Mouse(mouse) if !self.too_small => self.on_mouse(mouse),
            Event::Paste(text) if !self.too_small => self.on_paste(&text),
            Event::Resize(width, height) => self.sized(width, height),
            _ => {}
        }
    }

    /// The terminal is this size now.
    pub(crate) fn sized(&mut self, width: u16, height: u16) {
        self.too_small = crate::ui::too_small(width, height);
        if !self.too_small {
            self.quit_ask = QuitAsk::No;
        }
    }

    /// Below the smallest size only the size notice is on screen, so only quitting is heard.
    /// What quitting would lose or stop is asked about in that notice, never in a dialog
    /// nobody can see, and only a `y` after the question has been drawn quits.
    fn on_small_key(&mut self, key: KeyEvent) {
        let control = key.modifiers.contains(KeyModifiers::CONTROL);
        match key.code {
            KeyCode::Char('q') if !control => self.small_quit(),
            KeyCode::Char('c') if control => self.small_quit(),
            KeyCode::Char('y' | 'Y') if !control && self.quit_ask == QuitAsk::Shown => self.quit = true,
            KeyCode::Char('n' | 'N') | KeyCode::Esc => self.quit_ask = QuitAsk::No,
            _ => {}
        }
    }

    fn small_quit(&mut self) {
        if self.unsaved().is_empty() && self.stopped_by_quitting().is_empty() {
            self.quit = true;
        } else if self.quit_ask == QuitAsk::No {
            self.quit_ask = QuitAsk::Asked;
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
        if self.too_small {
            self.on_small_key(key);
            return;
        }
        let control = key.modifiers.contains(KeyModifiers::CONTROL);
        // A way back when something else wrote over the screen.
        if control && key.code == KeyCode::Char('l') {
            self.repaint = true;
            return;
        }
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
        if key.modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) {
            return false;
        }
        match key.code {
            KeyCode::Up | KeyCode::Char('k') => self.side.step(&self.store, &self.route, -1),
            KeyCode::Down | KeyCode::Char('j') => self.side.step(&self.store, &self.route, 1),
            KeyCode::Home => self.side.step(&self.store, &self.route, isize::MIN),
            KeyCode::End => self.side.step(&self.store, &self.route, isize::MAX),
            KeyCode::Enter | KeyCode::Right | KeyCode::Char('l') | KeyCode::Char(' ') => {
                let entry = self.side.at(&self.store, &self.route);
                self.activate_side(entry);
            }
            KeyCode::Left | KeyCode::Char('h') if self.side.others_open => {
                self.side.others_open = false;
                self.side.cursor = Some(SideEntry::Others);
            }
            _ => return false,
        }
        true
    }

    /// Open what a left column entry names: a repository's Home, a spec or a screen.
    fn activate_side(&mut self, entry: SideEntry) {
        match entry {
            SideEntry::Repo(id) => self.choose_repo(id, Some(Route::new(ViewId::Home))),
            SideEntry::Spec(file) => self.navigate(Route::new(ViewId::Spec).with("spec", file)),
            SideEntry::Others => {
                self.side.others_open = !self.side.others_open;
                self.side.cursor = Some(SideEntry::Others);
            }
            SideEntry::Screen(view) => self.navigate(Route::new(view)),
        }
    }

    /// Put the keys on the left column, at the entry for the screen on show.
    fn focus_sidebar(&mut self) {
        self.focus = Focus::Sidebar;
        self.side.cursor = Some(sidebar::current_entry(&self.store, &self.route));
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
                if self.focus == Focus::Main {
                    self.focus_sidebar();
                } else {
                    self.focus = Focus::Main;
                }
            }
            KeyCode::Left if self.focus == Focus::Main => self.focus_sidebar(),
            KeyCode::Esc => {
                let went_back = self.back();
                if !went_back && self.focus == Focus::Main {
                    self.focus_sidebar();
                }
            }
            _ => {}
        }
    }

    fn overlay_key(&mut self, key: KeyEvent) {
        // Ctrl+C quits from the overlays that only show things; a dialog or the palette takes it
        // as Cancel.
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') && matches!(self.overlays.last(), Some(Overlay::Help(_) | Overlay::Activity(_) | Overlay::Repos { .. })) {
            self.overlays.pop();
            self.request_quit();
            return;
        }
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
                        let prompt = handoff::sync_prompt(self.store.status());
                        self.copy(prompt);
                    }
                    KeyCode::Char('l') => {
                        let command = handoff::claude_command(self.store.current_repo(), &handoff::sync_prompt(self.store.status()));
                        self.copy(command);
                    }
                    KeyCode::Char('x') => {
                        let command = handoff::codex_command(self.store.current_repo(), &handoff::sync_prompt(self.store.status()));
                        self.copy(command);
                    }
                    KeyCode::Char('C') => self.command(Command::ClearJobs),
                    _ => {}
                }
            }
            Overlay::Repos { selected, rows } => {
                let repos = crate::ui::repo_order(&self.store);
                // A page keeps one of the rows shown in view.
                let page = rows.saturating_sub(1).max(1);
                match key.code {
                    KeyCode::Esc | KeyCode::Char('q') => {
                        self.overlays.pop();
                    }
                    KeyCode::Up | KeyCode::Char('k') => *selected = selected.saturating_sub(1),
                    KeyCode::Down | KeyCode::Char('j') => *selected = (*selected + 1).min(repos.len().saturating_sub(1)),
                    KeyCode::PageUp => *selected = selected.saturating_sub(page),
                    KeyCode::PageDown => *selected = (*selected + page).min(repos.len().saturating_sub(1)),
                    KeyCode::Home => *selected = 0,
                    KeyCode::End => *selected = repos.len().saturating_sub(1),
                    KeyCode::Enter => {
                        let id = repos.get(*selected).map(|repo| repo.id.clone());
                        self.overlays.pop();
                        if let Some(id) = id {
                            self.choose_repo(id, None);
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
        let hit = self.hits.iter().rev().find(|(rect, _)| column >= rect.x && column < rect.right() && row >= rect.y && row < rect.bottom()).map(|(_, hit)| hit.clone());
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
                    Some(Hit::Side(entry)) => self.activate_side(entry),
                    Some(Hit::Home) => self.navigate(Route::new(ViewId::Home)),
                    Some(Hit::RepoPicker) => self.command(Command::PickRepo),
                    Some(Hit::Activity) => self.command(Command::Activity),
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

    /// Draw onto `terminal`; after Ctrl-L onto a cleared screen, every cell again. (Not with
    /// `Terminal::clear`, which asks the terminal where the cursor is and so races the thread
    /// that reads the keys.)
    pub fn paint<B: Backend>(&mut self, terminal: &mut Terminal<B>) -> Result<(), B::Error> {
        if std::mem::take(&mut self.repaint) {
            let size = terminal.size()?;
            terminal.resize(Rect::new(0, 0, size.width, size.height))?;
        }
        terminal.draw(|frame| self.draw(frame))?;
        Ok(())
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
        let route = Route::new(ViewId::Spec).with("spec", "spec/notes/index.md").with("view", "review");
        assert_eq!(route.to_string(), "spec?spec=spec%2Fnotes%2Findex.md&view=review");
        assert_eq!(Route::parse("#/spec?spec=spec%2Fnotes%2Findex.md&view=review"), route);
        assert_eq!(Route::parse("setup?section=workflows&phase=verify").param("phase"), Some("verify"));
        // An unknown route is Home, and carries nothing that would act.
        assert_eq!(Route::parse("nowhere?do=run-check"), Route::new(ViewId::Home));
        let mut route = Route::parse("#/home?repo=demo&do=run-check&details=check");
        assert_eq!(route.take("repo"), Some("demo".into()));
        assert_eq!(route.take("do"), Some("run-check".into()));
        assert_eq!(route.take("do"), None);
        assert_eq!(route.to_string(), "home?details=check");
        assert_eq!(route.with("spec", "x").without(&["details", "spec"]), Route::new(ViewId::Home));
        assert_eq!(percent_decode("a%2Fb+c%zz%"), "a/b c%zz%");
    }

    #[test]
    fn numbers_the_screens_one_to_four() {
        assert_eq!(ViewId::ALL.map(ViewId::key), ['1', '2', '3', '4']);
        assert_eq!(ViewId::from_key('4'), Some(ViewId::NewApp));
        assert_eq!(ViewId::from_key('5'), None);
        assert_eq!(ViewId::from_id("new").map(ViewId::title), Some("New app"));
    }

    #[test]
    fn makes_a_tab_id_of_24_hex_digits() {
        let id = new_tab_id();
        assert_eq!(id.len(), 24);
        assert!(id.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(id, new_tab_id());
    }
}
