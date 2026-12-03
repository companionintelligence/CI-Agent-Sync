use std::fs;
use std::path::Path;
use std::sync::mpsc::{self, Receiver};
use agent_atlas_tui::api::{Catalog, Repos, Runtime, SpecsPayload};
use agent_atlas_tui::app::{App, Boot, Config, Msg, Phase, ShellMsg, Target, ViewId};
use agent_atlas_tui::http::Origin;
use agent_atlas_tui::theme::Theme;
use ratatui::backend::TestBackend;
use ratatui::crossterm::event::{Event, KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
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
fn dump() {
    let (mut app, _rx) = ready_app();
    let _ = (ctrl as fn(&mut App, char), click as fn(&mut App, u16, u16), has as fn(&[String], &str) -> bool);
    let size: (u16, u16) = std::env::var("DUMP_SIZE").ok().and_then(|s| { let (a, b) = s.split_once('x')?; Some((a.parse().ok()?, b.parse().ok()?)) }).unwrap_or((80, 24));
    for keys in std::env::var("DUMP_KEYS").unwrap_or_default().split(',') {
        for k in keys.split(' ').filter(|k| !k.is_empty()) {
            let code = match k { "Esc" => KeyCode::Esc, "Enter" => KeyCode::Enter, "Down" => KeyCode::Down, "Up" => KeyCode::Up, "Tab" => KeyCode::Tab, "PgDn" => KeyCode::PageDown, s => KeyCode::Char(s.chars().next().unwrap()) };
            key(&mut app, code);
        }
        let rows = screen(&mut app, size.0, size.1);
        println!("=== keys {keys:?} {}x{}", size.0, size.1);
        for row in rows { println!("|{row}|"); }
    }
    let _ = (Phase::Ready, ViewId::Overview);
}
