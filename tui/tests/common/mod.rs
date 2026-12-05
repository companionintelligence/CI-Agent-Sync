//! Shared by the terminal console's tests: the app fed from the shared status fixtures
//! (src/fixtures/status/) and the API fixtures (tests/fixtures/) and drawn with ratatui's
//! TestBackend, and a console on loopback that answers from those fixtures, so the app can be
//! driven through its real requests, writes included.

#![allow(dead_code)]

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use agent_atlas_tui::api::{Catalog, Repos, Runtime, SpecsPayload, TOKEN_HEADER};
use agent_atlas_tui::app::{App, Boot, Config, Msg, Phase, ShellMsg, Target};
use agent_atlas_tui::http::Origin;
use agent_atlas_tui::live::{LiveEvent, LiveState};
use agent_atlas_tui::status::{RepoStatus, SetupStatus};
use agent_atlas_tui::theme::Theme;
use ratatui::backend::TestBackend;
use ratatui::crossterm::event::{Event, KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::Terminal;
use serde::de::DeserializeOwned;
use serde_json::Value;

pub const SIZES: [(u16, u16); 2] = [(80, 24), (120, 36)];

/// The fake console's page token.
const PAGE_TOKEN: &str = "test-page-token-0123456789";

fn file(relative: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join(relative)
}

fn contents(relative: &str) -> Option<String> {
    fs::read_to_string(file(relative)).ok()
}

fn read<T: DeserializeOwned>(relative: &str) -> T {
    let path = file(relative);
    serde_json::from_slice(&fs::read(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

/// An API answer the console tests keep.
pub fn fixture<T: DeserializeOwned>(name: &str) -> T {
    read(&format!("tests/fixtures/{name}"))
}

/// An answer of the shared status contract.
pub fn shared<T: DeserializeOwned>(name: &str) -> T {
    read(&format!("../src/fixtures/status/{name}"))
}

/// As the main loop, which draws between keystrokes: a dialog is on screen before a yes.
fn seen(app: &mut App, code: KeyCode) {
    if app.overlay_name() == Some("confirm") && matches!(code, KeyCode::Char('y' | 'Y') | KeyCode::Enter) {
        screen(app, 120, 36);
    }
}

pub fn key(app: &mut App, code: KeyCode) {
    seen(app, code);
    app.update(Msg::Input(Event::Key(KeyEvent::from(code))));
}

pub fn press(app: &mut App, c: char) {
    key(app, KeyCode::Char(c));
}

pub fn typed(app: &mut App, text: &str) {
    for c in text.chars() {
        press(app, c);
    }
}

pub fn ctrl(app: &mut App, c: char) {
    app.update(Msg::Input(Event::Key(KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL))));
}

pub fn click(app: &mut App, column: u16, row: u16) {
    app.update(Msg::Input(Event::Mouse(MouseEvent { kind: MouseEventKind::Down(MouseButton::Left), column, row, modifiers: KeyModifiers::NONE })));
}

pub fn shell(app: &mut App, message: ShellMsg) {
    app.update(Msg::Shell(Box::new(message)));
}

fn app_for(origin: Origin) -> (App, Receiver<Msg>) {
    let (tx, rx) = mpsc::channel();
    let config = Config { target: Target::Attach(origin), theme: Theme::plain(), console_env: Vec::new(), node: None };
    (App::new(config, tx), rx)
}

/// An app with no console behind it: only what the test gives it arrives.
pub fn new_app() -> (App, Receiver<Msg>) {
    app_for(Origin::parse("http://127.0.0.1:9").expect("origin"))
}

/// Choose demo-notes in the repository picker (after self and demo-broken).
fn choose_demo_notes(app: &mut App) {
    press(app, 'w');
    assert_eq!(app.overlay_name(), Some("repos"));
    key(app, KeyCode::Down);
    key(app, KeyCode::Down);
    key(app, KeyCode::Enter);
    assert_eq!(app.store.repo, "demo-notes");
}

/// An app that has "connected" and loaded the catalog and the workspace, with demo-notes
/// chosen in the repository picker and its specs, its status (`status`, a shared fixture) and
/// the setup checklist in.
pub fn app_with(status: &str) -> (App, Receiver<Msg>) {
    let (mut app, rx) = new_app();
    // What a connection would have set.
    app.store.console_url = "http://127.0.0.1:9".into();
    let boot = Boot { catalog: fixture::<Catalog>("catalog.json"), repos: shared::<Repos>("repos-dots.json"), runtime: Some(fixture::<Runtime>("runtime.json")) };
    shell(&mut app, ShellMsg::Booted(Ok(boot)));
    assert_eq!(app.phase(), &Phase::Ready);
    shell(&mut app, ShellMsg::Specs { repo: "self".into(), serial: 0, result: Ok(fixture::<SpecsPayload>("specs-self.json")) });
    choose_demo_notes(&mut app);
    shell(&mut app, ShellMsg::Specs { repo: "demo-notes".into(), serial: 0, result: Ok(fixture::<SpecsPayload>("specs.json")) });
    shell(&mut app, ShellMsg::Status { repo: "demo-notes".into(), serial: 0, result: Ok(shared::<RepoStatus>(status)) });
    shell(&mut app, ShellMsg::Setup { repo: "demo-notes".into(), serial: 0, result: Ok(shared::<SetupStatus>("setup-demo-notes.json")) });
    app.update(Msg::Live(Box::new(LiveEvent::State(LiveState::Live))));
    (app, rx)
}

pub fn ready_app() -> (App, Receiver<Msg>) {
    app_with("status-demo-notes.json")
}

/// Feed the app what its background requests answer until `done`. The deadline is generous:
/// it only ends a test that would never finish.
pub fn settle(app: &mut App, rx: &Receiver<Msg>, mut done: impl FnMut(&mut App) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        while let Ok(message) = rx.try_recv() {
            app.update(message);
        }
        if done(app) {
            return;
        }
        assert!(Instant::now() < deadline, "the app did not get there\n{}", text(app, 120, 36));
        if let Ok(message) = rx.recv_timeout(Duration::from_millis(20)) {
            app.update(message);
        }
    }
}

/// Hand the app what arrives for a moment.
pub fn drain(app: &mut App, rx: &Receiver<Msg>) {
    let until = Instant::now() + Duration::from_millis(300);
    while Instant::now() < until {
        if let Ok(message) = rx.recv_timeout(Duration::from_millis(20)) {
            app.update(message);
        }
    }
}

/// [`settle`] until the screen at 120x36 holds `wanted`.
pub fn wait_for(app: &mut App, rx: &Receiver<Msg>, wanted: &str) {
    settle(app, rx, |app| text(app, 120, 36).contains(wanted));
}

/// An app attached to the fake console, with demo-notes chosen and its Home loaded.
pub fn connected(console: &FakeConsole) -> (App, Receiver<Msg>) {
    connected_until(console, "Review 9 changes")
}

/// [`connected`], for a status of demo-notes whose Home says `wanted`.
pub fn connected_until(console: &FakeConsole, wanted: &str) -> (App, Receiver<Msg>) {
    let (mut app, rx) = app_for(console.origin());
    app.start();
    settle(&mut app, &rx, |app| app.phase() == &Phase::Ready);
    choose_demo_notes(&mut app);
    wait_for(&mut app, &rx, wanted);
    (app, rx)
}

pub fn draw(app: &mut App, width: u16, height: u16) -> (Vec<String>, Terminal<TestBackend>) {
    let mut terminal = Terminal::new(TestBackend::new(width, height)).expect("terminal");
    terminal.draw(|frame| app.draw(frame)).expect("draw");
    let buffer = terminal.backend().buffer().clone();
    let rows = (0..height).map(|y| (0..width).map(|x| buffer[(x, y)].symbol().to_string()).collect::<String>()).collect();
    (rows, terminal)
}

pub fn screen(app: &mut App, width: u16, height: u16) -> Vec<String> {
    draw(app, width, height).0
}

pub fn text(app: &mut App, width: u16, height: u16) -> String {
    screen(app, width, height).join("\n")
}

/// The screen holds every one of `texts`.
pub fn shows(app: &mut App, width: u16, height: u16, texts: &[&str]) -> String {
    let all = text(app, width, height);
    for wanted in texts {
        assert!(all.contains(wanted), "{wanted:?} at {width}x{height}\n{all}");
    }
    all
}

/// The screen right of the left column, its rows joined and its spaces collapsed, so wrapped
/// text reads as one line.
pub fn main_text(app: &mut App, width: u16, height: u16) -> String {
    let rows = screen(app, width, height);
    let body = &rows[1..rows.len() - 1];
    let main: Vec<&str> = body.iter().map(|row| row.split_once('│').map_or("", |(_, main)| main).trim_end_matches(['▲', '▼', '█', '│', ' '])).collect();
    words(&main.join(" "))
}

/// `text` with its runs of spaces collapsed to one.
pub fn words(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn footer(app: &mut App, width: u16, height: u16) -> String {
    screen(app, width, height).pop().expect("a footer").trim().to_string()
}

/// The column and row where `wanted` first appears.
pub fn find(rows: &[String], wanted: &str) -> (u16, u16) {
    rows.iter()
        .enumerate()
        .find_map(|(index, row)| row.find(wanted).map(|byte| (row[..byte].chars().count() as u16, index as u16)))
        .unwrap_or_else(|| panic!("{wanted:?} is not on screen\n{}", rows.join("\n")))
}

// ---- the fake console --------------------------------------------------------------------

/// A request the fake console got.
#[derive(Clone, Debug)]
pub struct Request {
    pub method: String,
    /// The path with its query.
    pub target: String,
    /// It carried the console's page token.
    pub token: bool,
    pub body: String,
}

impl Request {
    pub fn path(&self) -> &str {
        self.target.split('?').next().unwrap_or_default()
    }

    /// A query parameter, still percent-encoded.
    pub fn query(&self, name: &str) -> Option<&str> {
        let (_, query) = self.target.split_once('?')?;
        query.split('&').find_map(|pair| pair.split_once('=').filter(|(key, _)| *key == name).map(|(_, value)| value))
    }

    pub fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or(Value::Null)
    }
}

#[derive(Default)]
struct State {
    requests: Vec<Request>,
    /// Answers that replace the fixture ones, by path.
    answers: HashMap<String, (u16, String)>,
    /// The status fixture a repository answers with, when not `status-<repo>.json`.
    status: HashMap<String, String>,
    /// Paths that are asked and never answered.
    held: HashSet<String>,
    /// How many times the console has restarted, which gives it a new page token.
    restarts: u32,
}

impl State {
    fn token(&self) -> String {
        match self.restarts {
            0 => PAGE_TOKEN.to_string(),
            restarts => format!("{PAGE_TOKEN}-{restarts}"),
        }
    }
}

/// A console on an ephemeral loopback port. Its threads end with the test process.
#[derive(Clone)]
pub struct FakeConsole {
    port: u16,
    state: Arc<Mutex<State>>,
}

impl FakeConsole {
    pub fn start() -> FakeConsole {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("address").port();
        let state = Arc::new(Mutex::new(State::default()));
        let shared_state = state.clone();
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let state = shared_state.clone();
                thread::spawn(move || serve(stream, &state));
            }
        });
        FakeConsole { port, state }
    }

    pub fn origin(&self) -> Origin {
        Origin::parse(&format!("http://127.0.0.1:{}", self.port)).expect("origin")
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().expect("the fake console")
    }

    /// Answer `path` with `status` and `body` from now on.
    pub fn answer(&self, path: &str, status: u16, body: impl Into<String>) {
        self.lock().answers.insert(path.to_string(), (status, body.into()));
    }

    /// As if the console stopped and started again: it has a new page token, and refuses a
    /// request that carries an old one.
    pub fn restart(&self) {
        self.lock().restarts += 1;
    }

    /// Take requests to `path` from now on and never answer them, as for work still running.
    pub fn hold(&self, path: &str) {
        self.lock().held.insert(path.to_string());
    }

    /// Answer `path` as usual again.
    pub fn forget(&self, path: &str) {
        self.lock().answers.remove(path);
    }

    /// The shared status fixture `repo` answers with from now on.
    pub fn status(&self, repo: &str, fixture: &str) {
        self.lock().status.insert(repo.to_string(), fixture.to_string());
    }

    pub fn requests(&self) -> Vec<Request> {
        self.lock().requests.clone()
    }

    /// The requests to `path` so far.
    pub fn asked(&self, path: &str) -> Vec<Request> {
        self.requests().into_iter().filter(|request| request.path() == path).collect()
    }

    /// Every write so far.
    pub fn writes(&self) -> Vec<Request> {
        self.requests().into_iter().filter(|request| request.method == "POST").collect()
    }
}

fn serve(mut stream: TcpStream, state: &Mutex<State>) {
    let Ok(clone) = stream.try_clone() else { return };
    let mut reader = BufReader::new(clone);
    let mut line = String::new();
    if reader.read_line(&mut line).unwrap_or(0) == 0 {
        return;
    }
    let mut words = line.split_whitespace();
    let method = words.next().unwrap_or_default().to_string();
    let target = words.next().unwrap_or_default().to_string();
    let (mut token, mut length) = (false, 0);
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" {
            break;
        }
        if let Some((name, value)) = header.split_once(':') {
            let value = value.trim();
            if name.eq_ignore_ascii_case("content-length") {
                length = value.parse().unwrap_or(0);
            }
            if name.eq_ignore_ascii_case(TOKEN_HEADER) {
                token = value == state.lock().expect("the fake console").token();
            }
        }
    }
    let mut body = vec![0; length];
    if reader.read_exact(&mut body).is_err() {
        return;
    }
    let request = Request { method, target, token, body: String::from_utf8_lossy(&body).into_owned() };
    if request.path() == "/api/console/events" {
        // Held open until the app stops following.
        if stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n").is_ok() {
            let mut rest = [0; 64];
            while matches!(reader.read(&mut rest), Ok(count) if count > 0) {}
        }
        return;
    }
    let (held, (status, kind, text)) = {
        let mut state = state.lock().expect("the fake console");
        let held = state.held.contains(request.path());
        let answer = answer(&request, &state);
        state.requests.push(request);
        (held, answer)
    };
    if held {
        // Open until the app gives up on it.
        let mut rest = [0; 64];
        while matches!(reader.read(&mut rest), Ok(count) if count > 0) {}
        return;
    }
    let head = format!("HTTP/1.1 {status} Fake\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", text.len());
    let _ = stream.write_all(head.as_bytes()).and_then(|()| stream.write_all(text.as_bytes()));
}

fn answer(request: &Request, state: &State) -> (u16, &'static str, String) {
    let path = request.path();
    if let Some((status, body)) = state.answers.get(path) {
        return (*status, "application/json", body.clone());
    }
    // As the server: a local action and a read that runs a tool need the page's token.
    let reads_with_token = matches!(path, "/api/console/simulate" | "/api/console/replay");
    if !request.token && (reads_with_token || (request.method == "POST" && path.starts_with("/api/action/"))) {
        let words = if reads_with_token { "Reload the console page and try again" } else { "Reload the wizard page and try again" };
        return (403, "application/json", format!(r#"{{"status":"error","message":"{words}"}}"#));
    }
    if path == "/" {
        let page = format!("<!doctype html><html><head><meta name=\"agent-atlas-token\" content=\"{}\"></head><body></body></html>", state.token());
        return (200, "text/html", page);
    }
    let repo = request.query("repo").unwrap_or_default();
    let own = repo == "self";
    let tests = |name: &str| contents(&format!("tests/fixtures/{name}"));
    let status = |name: &str| contents(&format!("../src/fixtures/status/{name}"));
    let body = match (request.method.as_str(), path) {
        ("GET", "/api/console/catalog") => tests("catalog.json"),
        ("GET", "/api/console/repos") => status("repos-dots.json"),
        ("GET", "/api/console/runtime") => tests("runtime.json"),
        ("GET", "/api/console/specs") => tests(if own { "specs-self.json" } else { "specs.json" }),
        ("GET", "/api/console/status") => status(&state.status.get(repo).cloned().unwrap_or_else(|| format!("status-{repo}.json"))),
        ("GET", "/api/console/setup") => status(if own { "setup-self.json" } else { "setup-demo-notes.json" }),
        ("GET", "/api/console/replay") => status("replay-demo-broken.json"),
        ("GET", "/api/console/prototypes") => tests(if own { "prototypes-none.json" } else { "prototypes-notes.json" }),
        ("GET", "/api/console/spec-source") => tests("spec-source.json"),
        ("GET", "/api/console/spec-rule") => tests("spec-rule.json"),
        ("GET", "/api/console/review-diff") => tests("review-diff-unsigned.json"),
        ("GET", "/api/console/simulate") => tests(if request.query("history").is_none() { "simulate-initial.json" } else { "simulate-step.json" }),
        ("GET", "/api/console/toolchains") => tests("toolchains.json"),
        ("GET", "/api/console/skills-plan") => tests("skills-plan.json"),
        ("GET", "/api/console/link-plan") => tests("link-plan.json"),
        ("GET", "/api/console/scaffold-plan") => tests("scaffold-plan.json"),
        ("GET", "/api/console/worktrees") => tests("worktrees.json"),
        ("GET", "/api/overview") => tests("overview.json"),
        ("POST", _) => path.strip_prefix("/api/action/").and_then(|name| tests(&format!("{name}.json"))),
        _ => None,
    };
    match body {
        Some(body) => (200, "application/json", body),
        None => (404, "application/json", r#"{"status":"error","message":"no such route"}"#.to_string()),
    }
}
