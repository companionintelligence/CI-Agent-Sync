//! The console drawn with ratatui's TestBackend at 80x24 and 120x36, from the fixtures: the
//! chrome, every view, the overlays, the starting and error screens, keys and clicks. No
//! console runs here: the app gets the fixtures as if its background requests had answered.

use std::fs;
use std::path::Path;
use std::sync::mpsc::{self, Receiver};

use agent_atlas_tui::api::{Catalog, Repos, Runtime, SpecsPayload};
use agent_atlas_tui::app::{App, Boot, Config, Failure, Focus, Msg, Phase, ShellMsg, Target, ViewId};
use agent_atlas_tui::http::Origin;
use agent_atlas_tui::theme::Theme;
use ratatui::backend::TestBackend;
use ratatui::crossterm::event::{Event, KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::style::Color;
use ratatui::Terminal;
use serde::de::DeserializeOwned;

fn fixture<T: DeserializeOwned>(name: &str) -> T {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join(name);
    serde_json::from_slice(&fs::read(&path).expect("fixture")).expect("decode")
}

fn key(app: &mut App, code: KeyCode) {
    app.update(Msg::Input(Event::Key(KeyEvent::from(code))));
}

fn ctrl(app: &mut App, c: char) {
    app.update(Msg::Input(Event::Key(KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL))));
}

fn click(app: &mut App, column: u16, row: u16) {
    app.update(Msg::Input(Event::Mouse(MouseEvent { kind: MouseEventKind::Down(MouseButton::Left), column, row, modifiers: KeyModifiers::NONE })));
}

/// An app that has "connected" and loaded the catalog, with demo-notes chosen and its specs in.
fn ready_app() -> (App, Receiver<Msg>) {
    let (tx, rx) = mpsc::channel();
    let config = Config { target: Target::Attach(Origin::parse("http://127.0.0.1:9").expect("origin")), theme: Theme::plain(), console_env: Vec::new(), node: None };
    let mut app = App::new(config, tx);
    // What a connection would have set.
    app.store.console_url = "http://127.0.0.1:9".into();
    let boot = Boot { catalog: fixture::<Catalog>("catalog.json"), repos: fixture::<Repos>("repos.json"), runtime: Some(fixture::<Runtime>("runtime.json")) };
    app.update(Msg::Shell(Box::new(ShellMsg::Booted(Ok(boot)))));
    assert_eq!(app.phase(), &Phase::Ready);
    app.update(Msg::Shell(Box::new(ShellMsg::Specs { repo: "self".into(), result: Ok(fixture::<SpecsPayload>("specs-self.json")) })));
    // Choose demo-notes in the repository picker (w, Down, Enter).
    key(&mut app, KeyCode::Char('w'));
    assert_eq!(app.overlay_name(), Some("repos"));
    key(&mut app, KeyCode::Down);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.store.repo, "demo-notes");
    app.update(Msg::Shell(Box::new(ShellMsg::Specs { repo: "demo-notes".into(), result: Ok(fixture::<SpecsPayload>("specs.json")) })));
    (app, rx)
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

fn has(rows: &[String], text: &str) -> bool {
    rows.iter().any(|row| row.contains(text))
}

#[test]
fn draws_the_chrome_at_both_sizes() {
    let (mut app, _rx) = ready_app();
    for (width, height) in [(80, 24), (120, 36)] {
        let rows = screen(&mut app, width, height);
        let all = rows.join("\n");
        assert!(rows[0].contains("demo-notes / Overview"), "{width}x{height}\n{all}");
        assert!(rows[0].contains("Run check (c)"), "{width}x{height}\n{all}");
        assert!(rows[0].contains("Review 9"), "{width}x{height}\n{all}");
        for view in ViewId::ALL {
            assert!(has(&rows, &format!("{} {}", view.key(), &view.title()[..6.min(view.title().len())])), "{width}x{height}: {} missing\n{all}", view.title());
        }
        for group in ["BUILD", "VERIFY", "AGENTS", "OPERATE"] {
            assert!(has(&rows, group), "{width}x{height}: {group}\n{all}");
        }
        let footer = &rows[height as usize - 1];
        assert!(footer.contains("? ") && footer.contains("127.0.0.1:9"), "{width}x{height}: {footer}");
        assert!(has(&rows, "Delivery") || has(&rows, "DELIVERY"), "{width}x{height}\n{all}");
    }
    // Wide enough: the stage dots; narrower: words, and the chips that fit.
    let wide = screen(&mut app, 80, 24);
    assert!(wide[0].contains("·········· Not run"), "{}", wide[0]);
    let narrow = screen(&mut app, 60, 20);
    assert!(narrow[0].contains("Check: Not run") && narrow[0].contains("Run check (c)"), "{}", narrow[0]);
    assert!(!narrow[0].contains("Review"), "{}", narrow[0]);
}

#[test]
fn draws_every_view_at_both_sizes() {
    let (mut app, _rx) = ready_app();
    let expect: [(ViewId, &str); 10] = [
        (ViewId::Overview, "From idea to shipped"),
        (ViewId::Pipeline, "Gate:"),
        (ViewId::Specs, "[Stories]"),
        (ViewId::Blueprints, "Local-first app"),
        (ViewId::Toolchains, "Quint"),
        (ViewId::Skills, "first-party skills"),
        (ViewId::Agents, "agent harnesses"),
        (ViewId::Workflows, "workflow packs"),
        (ViewId::Operate, "Create redacted backup"),
        (ViewId::Worktrees, "worktrees"),
    ];
    for (view, text) in expect {
        key(&mut app, KeyCode::Char(view.key()));
        assert_eq!(app.route().view, view);
        for (width, height) in [(80, 24), (120, 36)] {
            let rows = screen(&mut app, width, height);
            let all = rows.join("\n");
            assert!(rows[0].contains(&format!("/ {}", view.title())), "{width}x{height}\n{all}");
            assert!(all.contains(text), "{}: {text:?} at {width}x{height}\n{all}", view.title());
        }
    }
}

#[test]
fn the_specs_view_shows_the_spec_and_moves_between_lenses() {
    let (mut app, _rx) = ready_app();
    key(&mut app, KeyCode::Char('3'));
    let rows = screen(&mut app, 120, 36);
    let all = rows.join("\n");
    assert!(all.contains("1 literate spec") && all.contains("Notes"), "{all}");
    assert!(all.contains("Story: Keep notes on this machine"), "{all}");
    assert!(all.contains("Review 9"), "{all}");
    key(&mut app, KeyCode::Char(']'));
    assert_eq!(app.route().param("lens"), Some("states"));
    let all = screen(&mut app, 120, 36).join("\n");
    assert!(all.contains("[States]") && all.contains("TRANSITIONS"), "{all}");
    key(&mut app, KeyCode::Char(']'));
    let all = screen(&mut app, 80, 24).join("\n");
    assert!(all.contains("[Split]") && all.contains("STORIES") && all.contains("STATES"), "{all}");
    // Esc goes back to the previous lens.
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.route().param("lens"), Some("states"));
}

#[test]
fn overlays_open_and_close() {
    let (mut app, _rx) = ready_app();
    key(&mut app, KeyCode::Char('?'));
    assert_eq!(app.overlay_name(), Some("help"));
    assert!(has(&screen(&mut app, 80, 24), "EVERYWHERE"));
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.overlay_name(), None);

    key(&mut app, KeyCode::Char('/'));
    assert_eq!(app.overlay_name(), Some("palette"));
    let rows = screen(&mut app, 80, 24);
    assert!(has(&rows, "Jump or copy a command"), "{}", rows.join("\n"));
    for c in "toolch".chars() {
        key(&mut app, KeyCode::Char(c));
    }
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), None);
    assert_eq!(app.route().view, ViewId::Toolchains);

    ctrl(&mut app, 'k');
    assert_eq!(app.overlay_name(), Some("palette"));
    for c in "doctor".chars() {
        key(&mut app, KeyCode::Char(c));
    }
    key(&mut app, KeyCode::Enter);
    // Copied, never run: the text goes to the clipboard queue and a toast.
    assert_eq!(app.take_clipboard(), vec!["./bin/agentctl doctor --json".to_string()]);
    assert!(has(&screen(&mut app, 120, 36), "Copied: ./bin/agentctl doctor --json"));

    key(&mut app, KeyCode::Char('a'));
    assert_eq!(app.overlay_name(), Some("activity"));
    let all = screen(&mut app, 120, 36).join("\n");
    assert!(all.contains("NEXT STEP") && all.contains("Sync prompt") && all.contains("claude -p"), "{all}");
    key(&mut app, KeyCode::Char('l'));
    let copied = app.take_clipboard();
    assert_eq!(copied.len(), 1);
    assert!(copied[0].starts_with("cd '<workspace>/demo-notes' && claude -p 'Bring the code"), "{}", copied[0]);
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.overlay_name(), None);
}

#[test]
fn the_check_asks_first_and_says_what_it_writes() {
    let (mut app, _rx) = ready_app();
    key(&mut app, KeyCode::Char('c'));
    assert_eq!(app.overlay_name(), Some("confirm"));
    for (width, height) in [(80, 24), (120, 36)] {
        let all = screen(&mut app, width, height).join("\n");
        assert!(all.contains("Run the 10-stage check?"), "{all}");
        assert!(all.contains("Writes") && all.contains("run log"), "{all}");
        assert!(all.contains("Run checks") && all.contains("Cancel"), "{all}");
    }
    // Enter on the focused Cancel closes it; nothing ran.
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), None);
    assert!(app.store.jobs.is_empty());
    key(&mut app, KeyCode::Char('c'));
    key(&mut app, KeyCode::Char('n'));
    assert_eq!(app.overlay_name(), None);
    // A click on Cancel closes it too.
    key(&mut app, KeyCode::Char('c'));
    let rows = screen(&mut app, 120, 36);
    let (row, column) = rows.iter().enumerate().find_map(|(index, row)| row.find(" Cancel ").map(|byte| (index, row[..byte].chars().count()))).expect("the Cancel button");
    click(&mut app, column as u16 + 2, row as u16);
    assert_eq!(app.overlay_name(), None);
}

#[test]
fn keys_and_clicks_move_around() {
    let (mut app, _rx) = ready_app();
    key(&mut app, KeyCode::Char('5'));
    assert_eq!(app.route().view, ViewId::Toolchains);
    key(&mut app, KeyCode::Char('0'));
    assert_eq!(app.route().view, ViewId::Worktrees);
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.route().view, ViewId::Toolchains);
    key(&mut app, KeyCode::Tab);
    assert_eq!(app.focus(), Focus::Sidebar);
    key(&mut app, KeyCode::Down);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.route().view, ViewId::Skills);
    assert_eq!(app.focus(), Focus::Main);
    // A click on a sidebar entry.
    let rows = screen(&mut app, 120, 36);
    let row = rows.iter().position(|row| row.contains("8 Workflows")).expect("sidebar row");
    click(&mut app, 3, row as u16);
    assert_eq!(app.route().view, ViewId::Workflows);
    // A click on the pipeline chip.
    let rows = screen(&mut app, 120, 36);
    let column = rows[0].find("Not run").map(|byte| rows[0][..byte].chars().count()).expect("pill");
    click(&mut app, column as u16, 0);
    assert_eq!(app.route().view, ViewId::Pipeline);
    // Resize: a smaller terminal draws without trouble, and a tiny one says so.
    screen(&mut app, 80, 24);
    let tiny = screen(&mut app, 30, 8).join("\n");
    assert!(tiny.contains("at least 40"), "{tiny}");
    key(&mut app, KeyCode::Char('q'));
    assert!(app.should_quit());
}

#[test]
fn no_color_draws_no_colour() {
    let (mut app, _rx) = ready_app();
    key(&mut app, KeyCode::Char('c'));
    let (_, terminal) = draw(&mut app, 120, 36);
    let buffer = terminal.backend().buffer();
    for y in 0..36 {
        for x in 0..120 {
            let cell = &buffer[(x, y)];
            assert_eq!((cell.fg, cell.bg), (Color::Reset, Color::Reset), "colour at {x},{y}");
        }
    }
}

#[test]
fn starting_and_failing_screens() {
    let (tx, _rx) = mpsc::channel();
    let config = Config { target: Target::Attach(Origin::parse("http://127.0.0.1:9").expect("origin")), theme: Theme::plain(), console_env: Vec::new(), node: None };
    let mut app = App::new(config, tx);
    let all = screen(&mut app, 80, 24).join("\n");
    assert!(all.contains("CI Agent Sync") && all.contains("Starting"), "{all}");
    let output = (1..=80).map(|index| format!("line {index} of the console's output")).collect::<Vec<_>>().join("\n");
    app.update(Msg::Shell(Box::new(ShellMsg::Connected(Err(Failure { message: "The console needs Node 22.6 or later.".into(), output })))));
    for (width, height) in [(80, 24), (120, 36)] {
        let all = screen(&mut app, width, height).join("\n");
        assert!(all.contains("The console could not start") && all.contains("Node 22.6"), "{all}");
        assert!(all.contains("line 80 of the console's output") && all.contains("earlier row"), "{all}");
        assert!(all.contains("r try again") && all.contains("q quit"), "{all}");
    }
    key(&mut app, KeyCode::Char('q'));
    assert!(app.should_quit());
}
