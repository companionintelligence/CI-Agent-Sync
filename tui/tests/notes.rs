//! Prototype notes on a spec's Coverage tab: reword, mark done or delete, then save after a yes.
//! A save over a file that changed merges the edits into it; unsaved edits are asked about
//! before they are dropped or the app quits.

mod common;

use std::fs;
use std::sync::mpsc::Receiver;

use agent_atlas_tui::app::{App, Msg, Route};
use agent_atlas_tui::live::{CheckEvent, LiveEvent};
use common::*;
use ratatui::crossterm::event::KeyCode;
use serde_json::{json, Value};

const COVERAGE: &str = "#/spec?spec=spec/notes/index.md&tab=coverage&proto=home";
const SAVE: &str = "/api/action/prototype-notes";

/// The Coverage tab with demo-notes' one open note chosen.
fn on_the_note(console: &FakeConsole) -> (App, Receiver<Msg>) {
    let (mut app, rx) = connected(console);
    app.navigate(Route::parse(COVERAGE));
    wait_for(&mut app, &rx, "Make the button say Add a note");
    key(&mut app, KeyCode::Down);
    (app, rx)
}

fn loaded() -> Value {
    fixture("prototypes-notes.json")
}

fn fixture_text(file: &str) -> String {
    fs::read_to_string(format!("{}/tests/fixtures/{file}", env!("CARGO_MANIFEST_DIR"))).expect(file)
}

#[test]
fn a_note_is_marked_done_and_saved_only_after_a_yes() {
    let console = FakeConsole::start();
    let (mut app, rx) = on_the_note(&console);
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["Make the button say Add a note", "on \"New note\""]);
    }
    assert!(footer(&mut app, 120, 36).starts_with("Enter edit · m mark done · x delete"), "{}", footer(&mut app, 120, 36));
    shows(&mut app, 120, 36, &["Saved in prototype/notes.json", "Click in the web console's frame to add a note."]);
    press(&mut app, 'm');
    shows(&mut app, 120, 36, &["1 unsaved change · 0 added, 1 changed, 0 removed", "✓ done Make the button say Add a note  unsaved", "Coverage · unsaved"]);
    assert!(footer(&mut app, 120, 36).starts_with("Ctrl-S save notes · u discard · Enter edit · m reopen"), "{}", footer(&mut app, 120, 36));
    // Ctrl-S asks, with Cancel focused: a stray Enter writes nothing.
    ctrl(&mut app, 's');
    assert_eq!(app.overlay_name(), Some("confirm"));
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["Save the notes?", "Writes prototype/notes.json in demo-notes: 0 added, 1 changed, 0", "Save notes"]);
    }
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), None);
    assert!(console.writes().is_empty(), "{:?}", console.writes());
    ctrl(&mut app, 's');
    press(&mut app, 'y');
    wait_for(&mut app, &rx, "Saved 1 note (1 open)");
    let writes = console.writes();
    assert_eq!(writes.len(), 1, "{writes:?}");
    assert_eq!(writes[0].path(), SAVE);
    assert!(writes[0].token, "a write carries the page token");
    let mut note = loaded()["notes"][0].clone();
    note["status"] = json!("done");
    assert_eq!(writes[0].json(), json!({"repo": "demo-notes", "notes": [note], "base": loaded()["base"], "confirm": true}));
    // Nothing is left to save.
    shows(&mut app, 120, 36, &["Saved in prototype/notes.json"]);
    ctrl(&mut app, 's');
    shows(&mut app, 120, 36, &["No changes to save"]);
    assert_eq!(app.overlay_name(), None);
}

#[test]
fn a_note_is_reworded_and_deleted_and_quitting_asks() {
    let console = FakeConsole::start();
    let (mut app, _rx) = on_the_note(&console);
    // Enter opens the editor; Ctrl-S puts its text on the note.
    key(&mut app, KeyCode::Enter);
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["Edit note  prototype/home.html", "body > button", "Ctrl-S done · Esc cancel"]);
    }
    typed(&mut app, ", please");
    ctrl(&mut app, 's');
    shows(&mut app, 120, 36, &["Make the button say Add a note, please", "1 unsaved change"]);
    // Quitting asks, saying what would be lost.
    press(&mut app, 'q');
    assert_eq!(app.overlay_name(), Some("confirm"));
    shows(&mut app, 120, 36, &["prototype notes in demo-notes"]);
    key(&mut app, KeyCode::Esc);
    // An editor with text that differs asks before it closes.
    key(&mut app, KeyCode::Enter);
    typed(&mut app, " now");
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.overlay_name(), Some("confirm"));
    shows(&mut app, 120, 36, &["Discard this draft?"]);
    press(&mut app, 'y');
    shows(&mut app, 120, 36, &["Make the button say Add a note, please"]);
    assert!(!text(&mut app, 120, 36).contains("please now"));
    // An emptied comment is refused; deleting is what removes a note.
    key(&mut app, KeyCode::Enter);
    for _ in 0..60 {
        key(&mut app, KeyCode::Backspace);
    }
    ctrl(&mut app, 's');
    shows(&mut app, 120, 36, &["A note needs a comment; delete it instead"]);
    key(&mut app, KeyCode::Esc);
    press(&mut app, 'y');
    // u drops every change, after a yes.
    press(&mut app, 'u');
    assert_eq!(app.overlay_name(), Some("confirm"));
    shows(&mut app, 80, 24, &["Discard unsaved notes?", "1 unsaved change to the notes are dropped."]);
    press(&mut app, 'y');
    shows(&mut app, 120, 36, &["Saved in prototype/notes.json"]);
    assert!(!text(&mut app, 120, 36).contains("please"));
    press(&mut app, 'x');
    shows(&mut app, 120, 36, &["1 unsaved change · 0 added, 0 changed, 1 removed"]);
    assert!(!text(&mut app, 120, 36).contains("Make the button say"));
    assert!(console.writes().is_empty(), "{:?}", console.writes());
}

#[test]
fn a_save_over_a_changed_file_merges_the_edits_into_it() {
    let console = FakeConsole::start();
    let (mut app, rx) = on_the_note(&console);
    press(&mut app, 'm');
    // The file gains a note and a new comment behind the console's back.
    let mut changed = loaded();
    changed["notes"][0]["comment"] = json!("Make the button say Add");
    let mut added = changed["notes"][0].clone();
    added["id"] = json!("nfixture02");
    added["comment"] = json!("Move it to the top");
    changed["notes"].as_array_mut().expect("notes").push(added);
    changed["base"] = json!("other");
    console.answer("/api/console/prototypes", 200, changed.to_string());
    console.answer(SAVE, 409, fixture_text("prototype-notes-conflict.json"));
    ctrl(&mut app, 's');
    press(&mut app, 'y');
    wait_for(&mut app, &rx, "changed on disk");
    shows(&mut app, 120, 36, &["Make the button say Add", "Move it to the top", "1 unsaved change · 0 added, 1 changed, 0 removed"]);
    // The next save is over the file as it is now.
    console.forget(SAVE);
    ctrl(&mut app, 's');
    press(&mut app, 'y');
    wait_for(&mut app, &rx, "Saved 1 note");
    let last = console.writes().pop().expect("a write").json();
    assert_eq!(last["base"], "other");
    assert_eq!((last["notes"][0]["status"].as_str(), last["notes"][0]["comment"].as_str()), (Some("done"), Some("Make the button say Add")));
    assert_eq!(last["notes"][1]["id"], "nfixture02");
}

#[test]
fn the_prompt_for_open_notes_is_copied_once_they_are_saved() {
    let console = FakeConsole::start();
    let (mut app, _rx) = on_the_note(&console);
    app.take_clipboard();
    press(&mut app, 'p');
    let copied = app.take_clipboard();
    assert_eq!(copied.len(), 1);
    assert!(copied[0].starts_with("Apply the open review notes to the prototype prototype/home.html."), "{}", copied[0]);
    assert!(copied[0].contains("(1 now)"));
    press(&mut app, 'm');
    press(&mut app, 'p');
    shows(&mut app, 120, 36, &["Save the notes first"]);
    assert!(app.take_clipboard().is_empty());
}

#[test]
fn a_check_elsewhere_keeps_the_note_text_and_the_question() {
    let console = FakeConsole::start();
    let (mut app, rx) = on_the_note(&console);
    let finished = |app: &mut App, run: &str| {
        let loads = console.asked("/api/console/prototypes").len();
        let event: CheckEvent = serde_json::from_value(json!({"type": "check.finished", "run": run, "repo": "demo-notes", "at": "2026-12-03T10:00:00Z", "source": "cli", "status": "ok"})).expect("an event");
        app.update(Msg::Live(Box::new(LiveEvent::Finished(event))));
        settle(app, &rx, |_| console.asked("/api/console/prototypes").len() > loads);
        settle(app, &rx, |app| !text(app, 120, 36).contains("Loading"));
    };
    key(&mut app, KeyCode::Enter);
    typed(&mut app, " now");
    finished(&mut app, "r1");
    shows(&mut app, 120, 36, &["Edit note  prototype/home.html", "Make the button say Add a note now"]);
    ctrl(&mut app, 's');
    ctrl(&mut app, 's');
    assert_eq!(app.overlay_name(), Some("confirm"));
    finished(&mut app, "r2");
    assert_eq!(app.overlay_name(), Some("confirm"));
    key(&mut app, KeyCode::Esc);
    shows(&mut app, 120, 36, &["Make the button say Add a note now", "1 unsaved change"]);
}
