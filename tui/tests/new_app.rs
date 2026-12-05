//! New app: Enter asks for the folder's name, shows what would be copied and asks before the
//! `scaffold` action writes it; a refused plan asks for another name.

mod common;

use std::fs;
use std::sync::mpsc::Receiver;

use agent_atlas_tui::app::{App, Msg, ViewId};
use common::*;
use ratatui::crossterm::event::KeyCode;
use serde_json::json;

const PLAN: &str = "/api/console/scaffold-plan";
const NAME_RULE: &str = "Name the new folder with letters, digits";

fn new_app_screen(console: &FakeConsole) -> (App, Receiver<Msg>) {
    let (mut app, rx) = connected(console);
    press(&mut app, '4');
    assert_eq!(app.route().view, ViewId::NewApp);
    (app, rx)
}

/// Enter, the name, Enter.
fn name(app: &mut App, folder: &str) {
    key(app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), Some("prompt"));
    typed(app, folder);
    key(app, KeyCode::Enter);
}

fn fixture_text(file: &str) -> String {
    fs::read_to_string(format!("{}/tests/fixtures/{file}", env!("CARGO_MANIFEST_DIR"))).expect(file)
}

#[test]
fn create_app_names_the_folder_shows_the_plan_and_writes_only_after_a_yes() {
    let console = FakeConsole::start();
    let (mut app, rx) = new_app_screen(&console);
    shows(&mut app, 120, 36, &["▶ Local-first app", "[ Create app ]"]);
    assert!(footer(&mut app, 120, 36).starts_with("Enter create app · y copy command"), "{}", footer(&mut app, 120, 36));
    // A name the server would refuse stays in the prompt with the rule.
    name(&mut app, "-demo");
    assert_eq!(app.overlay_name(), Some("prompt"));
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["New Local-first app", "New folder name", "New folder under", NAME_RULE]);
    }
    key(&mut app, KeyCode::Esc);
    assert!(console.asked(PLAN).is_empty());
    // A good name: the plan, then the question, with Cancel focused.
    name(&mut app, "demo-two");
    settle(&mut app, &rx, |app| app.overlay_name() == Some("confirm"));
    let asked = console.asked(PLAN);
    assert_eq!((asked[0].query("blueprint"), asked[0].query("name")), (Some("local-first-app"), Some("demo-two")));
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["New Local-first app", "Copies the blueprint into a new, empty folder", "<workspace>/demo-two: 16 files", "Create app"]);
    }
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), None);
    assert!(console.writes().is_empty(), "{:?}", console.writes());
    // Yes: one write, then "App created" with the next steps, which y copies.
    name(&mut app, "demo-two");
    settle(&mut app, &rx, |app| app.overlay_name() == Some("confirm"));
    let listed = console.asked("/api/console/repos").len();
    press(&mut app, 'y');
    wait_for(&mut app, &rx, "App created");
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["16 files in <workspace>/demo-two. Next, in a terminal:", "cd <workspace>/demo-two && git init", "Done", "Copy steps"]);
    }
    assert_eq!(footer(&mut app, 120, 36), "y copy steps · n/Esc done · Tab switch button · ↑↓ scroll");
    let writes = console.writes();
    assert_eq!(writes.len(), 1, "{writes:?}");
    assert_eq!(writes[0].path(), "/api/action/scaffold");
    assert!(writes[0].token, "a write carries the page token");
    assert_eq!(writes[0].json(), json!({"blueprint": "local-first-app", "name": "demo-two", "confirm": true}));
    // The repository list is fetched again.
    settle(&mut app, &rx, |app| {
        app.update(Msg::Tick);
        console.asked("/api/console/repos").len() > listed
    });
    app.take_clipboard();
    press(&mut app, 'y');
    assert_eq!(app.overlay_name(), None);
    let copied = app.take_clipboard();
    assert_eq!(copied.len(), 1);
    assert!(copied[0].starts_with("cd <workspace>/demo-two && git init\nnpm install\nnpm test\n"), "{}", copied[0]);
}

#[test]
fn a_folder_that_is_taken_asks_for_another_name() {
    let console = FakeConsole::start();
    console.answer(PLAN, 409, fixture_text("scaffold-plan-error.json"));
    let (mut app, rx) = new_app_screen(&console);
    name(&mut app, "demo-notes");
    settle(&mut app, &rx, |app| app.overlay_name() == Some("prompt"));
    shows(&mut app, 120, 36, &["New folder name", "demo-notes", "exists and is not an empty folder"]);
    // The next name goes through; a refused write says why.
    console.forget(PLAN);
    console.answer("/api/action/scaffold", 409, fixture_text("scaffold-exists.json"));
    for _ in 0.."demo-notes".len() {
        key(&mut app, KeyCode::Backspace);
    }
    typed(&mut app, "demo-two");
    key(&mut app, KeyCode::Enter);
    settle(&mut app, &rx, |app| app.overlay_name() == Some("confirm"));
    press(&mut app, 'y');
    wait_for(&mut app, &rx, "exists and is not");
    assert_eq!(app.overlay_name(), None);
    assert_eq!(console.writes().len(), 1);
}
