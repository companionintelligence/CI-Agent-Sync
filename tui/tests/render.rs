//! The console drawn with ratatui's TestBackend at 80x24 and 120x36, from the shared status
//! fixtures (src/fixtures/status/) and the API fixtures (tests/fixtures/): the chrome, Home,
//! every Setup section, New app, the overlays, the left column, keys and clicks, and the
//! starting and error screens. No console runs here: the app gets the fixtures as if its
//! background requests had answered.

use std::fs;
use std::path::Path;
use std::sync::mpsc::{self, Receiver};

use agent_atlas_tui::api::{Catalog, Repos, Runtime, SpecsPayload};
use agent_atlas_tui::app::{App, Boot, Config, Failure, Focus, Msg, Phase, Route, ShellMsg, Target, ViewId};
use agent_atlas_tui::http::Origin;
use agent_atlas_tui::live::{LiveEvent, LiveState};
use agent_atlas_tui::status::{RepoStatus, SetupStatus};
use agent_atlas_tui::theme::Theme;
use ratatui::backend::TestBackend;
use ratatui::crossterm::event::{Event, KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::style::Color;
use ratatui::Terminal;
use serde::de::DeserializeOwned;

const SIZES: [(u16, u16); 2] = [(80, 24), (120, 36)];

fn read<T: DeserializeOwned>(path: &str) -> T {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(path);
    serde_json::from_slice(&fs::read(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

/// An API answer the console tests keep.
fn fixture<T: DeserializeOwned>(name: &str) -> T {
    read(&format!("tests/fixtures/{name}"))
}

/// An answer of the shared status contract.
fn shared<T: DeserializeOwned>(name: &str) -> T {
    read(&format!("../src/fixtures/status/{name}"))
}

fn key(app: &mut App, code: KeyCode) {
    app.update(Msg::Input(Event::Key(KeyEvent::from(code))));
}

fn press(app: &mut App, c: char) {
    key(app, KeyCode::Char(c));
}

fn typed(app: &mut App, text: &str) {
    for c in text.chars() {
        press(app, c);
    }
}

fn ctrl(app: &mut App, c: char) {
    app.update(Msg::Input(Event::Key(KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL))));
}

fn click(app: &mut App, column: u16, row: u16) {
    app.update(Msg::Input(Event::Mouse(MouseEvent { kind: MouseEventKind::Down(MouseButton::Left), column, row, modifiers: KeyModifiers::NONE })));
}

fn shell(app: &mut App, message: ShellMsg) {
    app.update(Msg::Shell(Box::new(message)));
}

fn new_app() -> (App, Receiver<Msg>) {
    let (tx, rx) = mpsc::channel();
    let config = Config { target: Target::Attach(Origin::parse("http://127.0.0.1:9").expect("origin")), theme: Theme::plain(), console_env: Vec::new(), node: None };
    (App::new(config, tx), rx)
}

/// An app that has "connected" and loaded the catalog and the workspace, with demo-notes
/// chosen in the repository picker and its specs, its status (`status`, a shared fixture) and
/// the setup checklist in.
fn app_with(status: &str) -> (App, Receiver<Msg>) {
    let (mut app, rx) = new_app();
    // What a connection would have set.
    app.store.console_url = "http://127.0.0.1:9".into();
    let boot = Boot { catalog: fixture::<Catalog>("catalog.json"), repos: shared::<Repos>("repos-dots.json"), runtime: Some(fixture::<Runtime>("runtime.json")) };
    shell(&mut app, ShellMsg::Booted(Ok(boot)));
    assert_eq!(app.phase(), &Phase::Ready);
    shell(&mut app, ShellMsg::Specs { repo: "self".into(), serial: 0, result: Ok(fixture::<SpecsPayload>("specs-self.json")) });
    press(&mut app, 'w');
    assert_eq!(app.overlay_name(), Some("repos"));
    key(&mut app, KeyCode::Down);
    key(&mut app, KeyCode::Down);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.store.repo, "demo-notes");
    shell(&mut app, ShellMsg::Specs { repo: "demo-notes".into(), serial: 0, result: Ok(fixture::<SpecsPayload>("specs.json")) });
    shell(&mut app, ShellMsg::Status { repo: "demo-notes".into(), serial: 0, result: Ok(shared::<RepoStatus>(status)) });
    shell(&mut app, ShellMsg::Setup { repo: "demo-notes".into(), serial: 0, result: Ok(shared::<SetupStatus>("setup-demo-notes.json")) });
    app.update(Msg::Live(Box::new(LiveEvent::State(LiveState::Live))));
    (app, rx)
}

fn ready_app() -> (App, Receiver<Msg>) {
    app_with("status-demo-notes.json")
}

fn draw(app: &mut App, width: u16, height: u16) -> (Vec<String>, Terminal<TestBackend>) {
    let mut terminal = Terminal::new(TestBackend::new(width, height)).expect("terminal");
    terminal.draw(|frame| app.draw(frame)).expect("draw");
    let buffer = terminal.backend().buffer().clone();
    let rows = (0..height).map(|y| (0..width).map(|x| buffer[(x, y)].symbol().to_string()).collect::<String>()).collect();
    (rows, terminal)
}

fn screen(app: &mut App, width: u16, height: u16) -> Vec<String> {
    draw(app, width, height).0
}

fn text(app: &mut App, width: u16, height: u16) -> String {
    screen(app, width, height).join("\n")
}

/// The screen holds every one of `texts`.
fn shows(app: &mut App, width: u16, height: u16, texts: &[&str]) -> String {
    let all = text(app, width, height);
    for wanted in texts {
        assert!(all.contains(wanted), "{wanted:?} at {width}x{height}\n{all}");
    }
    all
}

fn footer(app: &mut App, width: u16, height: u16) -> String {
    screen(app, width, height).pop().expect("a footer").trim().to_string()
}

/// The column and row where `wanted` first appears.
fn find(rows: &[String], wanted: &str) -> (u16, u16) {
    rows.iter()
        .enumerate()
        .find_map(|(index, row)| row.find(wanted).map(|byte| (row[..byte].chars().count() as u16, index as u16)))
        .unwrap_or_else(|| panic!("{wanted:?} is not on screen\n{}", rows.join("\n")))
}

#[test]
fn draws_the_chrome_at_both_sizes() {
    let (mut app, _rx) = ready_app();
    for (width, height) in SIZES {
        let rows = screen(&mut app, width, height);
        let all = rows.join("\n");
        assert!(rows[0].contains("CI Agent Sync › demo-notes") && rows[0].contains("● Live") && rows[0].contains("Activity"), "{width}x{height}\n{all}");
        for wanted in ["Repositories", "○ CI-Agent-Sync", "✗ demo-broken", "▌! demo-notes", "! Notes", "1 Home", "2 Spec", "3 Setup", "2 of 3", "4 New app"] {
            assert!(all.contains(wanted), "{wanted:?} at {width}x{height}\n{all}");
        }
        let foot = &rows[height as usize - 1];
        assert!(foot.contains("? help") && foot.contains("q quit"), "{width}x{height}: {foot}");
        // The old console's words are gone from the main path.
        for gone in ["10-stage", "Pipeline", "Overview", "BUILD", "VERIFY"] {
            assert!(!all.contains(gone), "{gone:?} at {width}x{height}\n{all}");
        }
    }
    // Narrower than 60 columns: no left column; `w` picks the repository.
    let narrow = text(&mut app, 59, 24);
    assert!(!narrow.contains("Repositories") && narrow.contains("Review 9 changes"), "{narrow}");
}

#[test]
fn home_shows_the_next_step() {
    let (mut app, _rx) = ready_app();
    shows(&mut app, 80, 24, &["✓ Write     1 spec, 6 rules", "✓ Check     6 of 6 rules hold", "● Sign off  9 changes waiting", "▶ Review 9 changes", "Read each change, then sign off.", "Rules     6 of 6 hold · 2 by definition", "Stories   2 of 2 tested", "Sign-off  9 changes waiting · Never signed off", "Notes     1 open on the prototype · 1 done", "6 passed · 1 warning"]);
    assert_eq!(footer(&mut app, 80, 24), "Enter review · c check · d details · / search · ? help · q quit");
    shows(&mut app, 120, 36, &["~/devel/ci/demo-notes", "✓ Write", "cd ~/devel/ci/demo-notes && agentctl review", "y copy", "spec/notes/index.md", "Last check", "d details"]);
    assert_eq!(footer(&mut app, 120, 36), "Enter review · c check · d details · y copy · / search · w repo · a activity · ? help · q quit");
    press(&mut app, 'y');
    assert_eq!(app.take_clipboard(), vec!["cd ~/devel/ci/demo-notes && agentctl review".to_string()]);
}

#[test]
fn home_opens_the_check_details_the_review_and_a_spec() {
    let (mut app, _rx) = ready_app();
    press(&mut app, 'd');
    shows(&mut app, 120, 36, &["Check details", "6 passed · 1 warning · 3 skipped", "Model", "Sometimes", "d hide details"]);
    shows(&mut app, 80, 24, &["Check details", "Model"]);
    key(&mut app, KeyCode::Esc);
    let all = text(&mut app, 120, 36);
    assert!(!all.contains("Check details") && all.contains("d details"), "{all}");
    // Enter does the next step: here, the review.
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.route().view, ViewId::Spec);
    assert_eq!(app.route().param("view"), Some("review"));
    shows(&mut app, 120, 36, &["[Review 9]"]);
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.route().view, ViewId::Home);
    // j moves to the specs; Enter opens one.
    press(&mut app, 'j');
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.route().view, ViewId::Spec);
    assert_eq!(app.route().param("spec"), Some("spec/notes/index.md"));
    assert!(screen(&mut app, 120, 36)[0].contains("› Notes"));
}

#[test]
fn home_asks_before_a_check_and_a_new_spec() {
    let (mut app, _rx) = app_with("status-never-checked.json");
    shows(&mut app, 80, 24, &["▶ Run check", "This repository has not been checked yet.", "6 rules, not checked yet", "Not checked yet"]);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), Some("confirm"));
    shows(&mut app, 80, 24, &["Run the check?", "Run check", "Cancel"]);

    let (mut app, _rx) = app_with("status-no-specs.json");
    shows(&mut app, 80, 24, &["▶ Write a spec", "No specs yet", "Or in a terminal:"]);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), Some("prompt"));
    shows(&mut app, 80, 24, &["New spec", "Spec area name", "never overwrites"]);
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.overlay_name(), None);
}

#[test]
fn a_running_check_offers_no_second_run() {
    let (mut app, _rx) = app_with("status-running.json");
    shows(&mut app, 80, 24, &["Checking…", "Started in a terminal."]);
    assert!(!footer(&mut app, 80, 24).starts_with("Enter"));
    press(&mut app, '/');
    typed(&mut app, "run check");
    let all = text(&mut app, 120, 36);
    assert!(!all.contains("Asks first"), "{all}");
}

#[test]
fn the_check_asks_first_and_says_what_it_writes() {
    let (mut app, _rx) = ready_app();
    press(&mut app, 'c');
    assert_eq!(app.overlay_name(), Some("confirm"));
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["Run the check?", "No test is run.", "Writes", "run log", "Run check", "Cancel"]);
    }
    // Enter on the focused Cancel closes it; nothing ran.
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), None);
    assert!(app.store.jobs.is_empty());
    press(&mut app, 'c');
    press(&mut app, 'n');
    assert_eq!(app.overlay_name(), None);
    // A click on Cancel closes it too.
    press(&mut app, 'c');
    let rows = screen(&mut app, 120, 36);
    let (column, row) = find(&rows, " Cancel ");
    click(&mut app, column + 2, row);
    assert_eq!(app.overlay_name(), None);
    assert!(app.store.jobs.is_empty());
}

#[test]
fn help_lists_the_keys_and_where_the_console_runs() {
    let (mut app, _rx) = ready_app();
    press(&mut app, '?');
    assert_eq!(app.overlay_name(), Some("help"));
    shows(&mut app, 80, 24, &["Everywhere", "Home, Spec, Setup, New app"]);
    // The screen's own keys and the console's address follow; End goes there.
    key(&mut app, KeyCode::End);
    shows(&mut app, 120, 36, &["127.0.0.1:9", "Safety"]);
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.overlay_name(), None);
}

#[test]
fn the_palette_goes_does_and_copies() {
    let (mut app, _rx) = ready_app();
    press(&mut app, '/');
    assert_eq!(app.overlay_name(), Some("palette"));
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["Command palette", "Go to, do or copy…", "actions ask before they write", "Go to", "Check details", "Notes · spec/notes/index.md"]);
    }
    typed(&mut app, "install the verif");
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), None);
    assert_eq!(app.route().view, ViewId::Setup);
    assert_eq!(app.route().param("section"), Some("tools"));

    // A Do entry runs the same handler as its key, which asks first.
    ctrl(&mut app, 'k');
    typed(&mut app, "create redacted backup");
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.route().param("section"), Some("operate"));
    assert_eq!(app.overlay_name(), Some("confirm"));
    shows(&mut app, 80, 24, &["Create redacted backup", "local/backups/"]);
    key(&mut app, KeyCode::Esc);
    assert!(app.store.jobs.is_empty());

    // A command is copied, never run: the text goes to the clipboard queue and a toast.
    ctrl(&mut app, 'k');
    typed(&mut app, "agentctl doctor");
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.take_clipboard(), vec!["./bin/agentctl doctor --json".to_string()]);
    shows(&mut app, 120, 36, &["Copied: ./bin/agentctl doctor --json"]);
}

#[test]
fn activity_gives_the_next_step_and_the_agent_commands() {
    let (mut app, _rx) = ready_app();
    press(&mut app, 'a');
    assert_eq!(app.overlay_name(), Some("activity"));
    shows(&mut app, 120, 36, &["Next step", "Sync prompt", "claude -p"]);
    shows(&mut app, 80, 24, &["Next step", "Unaccepted spec changes."]);
    press(&mut app, 'l');
    let copied = app.take_clipboard();
    assert_eq!(copied.len(), 1);
    assert!(copied[0].starts_with("cd ~/devel/ci/demo-notes && claude -p 'Bring the code"), "{}", copied[0]);
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.overlay_name(), None);
}

#[test]
fn setup_is_a_checklist_with_its_sections() {
    let (mut app, _rx) = ready_app();
    press(&mut app, '3');
    assert_eq!(app.route().view, ViewId::Setup);
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["2 of 3 done", "1 Install the verification tools", "This machine", "2 Connect your agents · Optional", "23 skills to link for Claude Code and Codex", "3 Add the CI check · Optional", "More: Skills", "Privacy boundary."]);
    }
    assert_eq!(footer(&mut app, 80, 24), "Enter open · p check tools again · l link skills · y copy · ? help · q quit");
    // Down moves to the agents step; y copies its command; Enter opens it.
    key(&mut app, KeyCode::Down);
    press(&mut app, 'y');
    assert_eq!(app.take_clipboard(), vec!["cd ~/devel/ci/demo-notes && agentctl skills link --repo . --apply".to_string()]);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.route().param("section"), Some("agents"));
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.route().param("section"), None);
    press(&mut app, 'l');
    assert_eq!(app.route().param("section"), Some("agents"));

    let sections = [
        ("tools", "Toolchains"),
        ("agents", "Check: cd ~/devel/ci/demo-notes"),
        ("ci", "The console never writes the workflow"),
        ("skills", "Skills · 23"),
        ("harnesses", "Harnesses & MCP · 13 harnesses"),
        ("workflows", "Workflows · "),
        ("operate", "Generate portable config"),
        ("worktrees", "The worktrees are not loaded yet"),
    ];
    for (section, wanted) in sections {
        app.navigate(Route::parse(&format!("#/setup?section={section}")));
        for (width, height) in SIZES {
            let all = shows(&mut app, width, height, &[wanted, "2 of 3 done"]);
            assert!(screen(&mut app, width, height)[0].contains("› "), "{all}");
        }
    }
    // A route's phase comes into view.
    app.navigate(Route::parse("#/pipeline?phase=accept"));
    assert_eq!(app.route().param("section"), Some("workflows"));
    shows(&mut app, 120, 36, &["Accept"]);
}

#[test]
fn new_app_lists_the_blueprints_and_copies() {
    let (mut app, _rx) = ready_app();
    press(&mut app, '4');
    assert_eq!(app.route().view, ViewId::NewApp);
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["Start a privacy-first app", "▶ Local-first app", "privacy-first", "A private notebook."]);
    }
    press(&mut app, 'y');
    assert_eq!(app.take_clipboard(), vec!["./bin/agentctl new local-first-app ../my-app --apply".to_string()]);
    press(&mut app, 'p');
    assert!(app.take_clipboard()[0].starts_with("Create a new local-first app with CI Agent Sync."));
    key(&mut app, KeyCode::Down);
    press(&mut app, 'y');
    assert_eq!(app.take_clipboard(), vec!["./bin/agentctl new api-service ../my-app --apply".to_string()]);
}

#[test]
fn keys_and_clicks_move_around() {
    let (mut app, _rx) = ready_app();
    press(&mut app, '3');
    press(&mut app, '4');
    assert_eq!(app.route().view, ViewId::NewApp);
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.route().view, ViewId::Setup);
    key(&mut app, KeyCode::Tab);
    assert_eq!(app.focus(), Focus::Sidebar);
    assert_eq!(footer(&mut app, 120, 36), "↑↓ move · Enter open · Tab to the screen · ? help · q quit");
    key(&mut app, KeyCode::Down);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.route().view, ViewId::NewApp);
    assert_eq!(app.focus(), Focus::Main);
    // A click on a screen in the left column.
    press(&mut app, '1');
    let rows = screen(&mut app, 120, 36);
    let (column, row) = find(&rows, "3 Setup");
    click(&mut app, column, row);
    assert_eq!(app.route().view, ViewId::Setup);
    // The brand leads Home.
    screen(&mut app, 120, 36);
    click(&mut app, 3, 0);
    assert_eq!(app.route().view, ViewId::Home);
    // Resize: a smaller terminal draws without trouble, and a tiny one says so.
    screen(&mut app, 80, 24);
    shows(&mut app, 30, 8, &["at least 40"]);
    press(&mut app, 'q');
    assert!(app.should_quit());
}

#[test]
fn the_left_column_picks_a_repository() {
    let (mut app, _rx) = ready_app();
    key(&mut app, KeyCode::Tab);
    assert_eq!(app.focus(), Focus::Sidebar);
    key(&mut app, KeyCode::Up);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.store.repo, "demo-broken");
    assert_eq!(app.route().view, ViewId::Home);
    shows(&mut app, 120, 36, &["▌✗ demo-broken", "CI Agent Sync › demo-broken"]);
    // A click picks one too.
    let rows = screen(&mut app, 120, 36);
    let (column, row) = find(&rows, "! demo-notes");
    click(&mut app, column + 2, row);
    assert_eq!(app.store.repo, "demo-notes");
}

#[test]
fn the_spec_screen_moves_between_its_lenses() {
    let (mut app, _rx) = ready_app();
    press(&mut app, '2');
    shows(&mut app, 120, 36, &["1 literate spec", "[Stories]", "Story: Keep notes on this machine", "Review 9"]);
    press(&mut app, ']');
    assert_eq!((app.route().param("tab"), app.route().param("try")), (Some("rules"), Some("1")));
    shows(&mut app, 120, 36, &["[States]", "TRANSITIONS"]);
    press(&mut app, ']');
    assert_eq!(app.route().param("view"), Some("split"));
    shows(&mut app, 80, 24, &["[Split]", "STORIES", "STATES"]);
    // Esc goes back to the lens before.
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.route().param("try"), Some("1"));
}

#[test]
fn no_color_draws_no_colour() {
    let (mut app, _rx) = ready_app();
    press(&mut app, 'c');
    for code in [None, Some(KeyCode::Esc), Some(KeyCode::Char('3'))] {
        if let Some(code) = code {
            key(&mut app, code);
        }
        let (_, terminal) = draw(&mut app, 120, 36);
        let buffer = terminal.backend().buffer();
        for y in 0..36 {
            for x in 0..120 {
                let cell = &buffer[(x, y)];
                assert_eq!((cell.fg, cell.bg), (Color::Reset, Color::Reset), "colour at {x},{y}");
            }
        }
    }
}

#[test]
fn starting_and_failing_screens() {
    let (mut app, _rx) = new_app();
    shows(&mut app, 80, 24, &["CI Agent Sync", "Starting"]);
    let output = (1..=80).map(|index| format!("line {index} of the console's output")).collect::<Vec<_>>().join("\n");
    shell(&mut app, ShellMsg::Connected(Err(Failure { message: "The console needs Node 22.6 or later.".into(), output })));
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["The console could not start", "Node 22.6", "The console's last output", "line 80 of the console's output", "earlier row", "r try again", "q quit"]);
    }
    press(&mut app, 'q');
    assert!(app.should_quit());
}
