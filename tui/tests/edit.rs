//! Editing: a rule's own editor, its save, a conflict, unsaved text and a link that opens it.

mod common;

use std::sync::mpsc::Receiver;
use std::time::{Duration, Instant};

use agent_atlas_tui::app::{App, Msg, Route, ViewId};
use agent_atlas_tui::live::{CheckEvent, LiveEvent};
use common::*;
use ratatui::crossterm::event::KeyCode;
use serde_json::{json, Value};

const ADD_RULE: &str = "Story: Keep notes on this machine / A note can be added while the notebook has room";
const FILE: &str = "spec/notes/index.md";
const CONFLICT: &str = "The rule changed in the file since the editor opened it.";

/// The Rules tab of demo-notes, from a console.
fn rules(console: &FakeConsole) -> (App, Receiver<Msg>) {
    let (mut app, rx) = connected(console);
    press(&mut app, '2');
    wait_for(&mut app, &rx, "Keep notes on this machine");
    (app, rx)
}

/// `e` on the first rule, until its editor shows.
fn edit_first(app: &mut App, rx: &Receiver<Msg>) {
    press(app, 'e');
    wait_for(app, rx, "line endings kept");
}

fn content(console: &FakeConsole) -> String {
    let rule: Value = fixture("spec-rule.json");
    assert_eq!(console.asked("/api/console/spec-rule").last().and_then(|request| request.query("repo")), Some("demo-notes"));
    rule["content"].as_str().expect("content").to_string()
}

fn saved(rule: &str) -> String {
    json!({"kind": "spec-rule-save", "status": "ok", "message": format!("Saved the rule in {FILE}"), "file": FILE, "rule": rule, "base": "0000"}).to_string()
}

#[test]
fn e_edits_a_rule_and_saves_only_after_a_yes() {
    let console = FakeConsole::start();
    let (mut app, rx) = rules(&console);
    assert!(footer(&mut app, 120, 36).starts_with("Enter details · e edit"), "{}", footer(&mut app, 120, 36));
    edit_first(&mut app, &rx);
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["Edit rule  A note can be added while the notebook has", "### A note can be added while the notebook has room", "LF line endings kept", "no changes"]);
    }
    assert!(footer(&mut app, 120, 36).starts_with("Ctrl-S save rule · Esc close · Ctrl-O copy my text"), "{}", footer(&mut app, 120, 36));
    // Nothing to lose: Esc closes at once, and Ctrl-S has nothing to write.
    key(&mut app, KeyCode::Esc);
    assert!(!text(&mut app, 120, 36).contains("Edit rule  "));
    edit_first(&mut app, &rx);
    ctrl(&mut app, 's');
    shows(&mut app, 120, 36, &["No changes to save"]);
    assert_eq!(app.overlay_name(), None);

    // Keys type into the editor: q does not quit.
    typed(&mut app, "q1");
    assert_eq!(app.route().view, ViewId::Spec);
    shows(&mut app, 120, 36, &["q1### A note can be added", "unsaved changes", "Rules · 1 unsaved"]);
    ctrl(&mut app, 's');
    assert_eq!(app.overlay_name(), Some("confirm"));
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["Save this rule?", "Writes only this rule's section", "Cancel", "Save rule"]);
    }
    shows(&mut app, 120, 36, &["in the file", "your edit", "q1### A note"]);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), None);
    assert!(console.writes().is_empty(), "{:?}", console.writes());

    console.answer("/api/action/spec-rule-save", 200, saved(ADD_RULE));
    let specs = console.asked("/api/console/specs").len();
    ctrl(&mut app, 's');
    press(&mut app, 'y');
    wait_for(&mut app, &rx, "Saved the rule in spec/notes/index.md");
    settle(&mut app, &rx, |_| console.asked("/api/console/specs").len() > specs);
    assert!(!text(&mut app, 120, 36).contains("Edit rule  "));
    assert!(!text(&mut app, 120, 36).contains("unsaved"));
    let writes = console.writes();
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0].path(), "/api/action/spec-rule-save");
    assert!(writes[0].token);
    let rule: Value = fixture("spec-rule.json");
    assert_eq!(writes[0].json(), json!({"repo": "demo-notes", "file": FILE, "rule": ADD_RULE, "base": rule["base"], "content": format!("q1{}", content(&console)), "confirm": true}));
}

#[test]
fn unsaved_rule_text_is_kept_and_a_conflict_offers_the_choices() {
    let console = FakeConsole::start();
    let (mut app, rx) = rules(&console);
    edit_first(&mut app, &rx);
    typed(&mut app, "x");
    // Another screen and back: the text is kept, and quitting asks.
    app.navigate(Route::new(ViewId::Home));
    press(&mut app, '2');
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["unsaved draft", "Rules · 1 unsaved"]);
    }
    press(&mut app, 'q');
    shows(&mut app, 120, 36, &["Quit with unsaved edits?", "rule edits: demo-notes"]);
    key(&mut app, KeyCode::Esc);
    edit_first(&mut app, &rx);
    shows(&mut app, 120, 36, &["x### A note can be added"]);

    // The file moved on: the save is refused, and the choices have the keys.
    let refused: Value = fixture("spec-rule-save-conflict.json");
    console.answer("/api/action/spec-rule-save", 409, refused.to_string());
    ctrl(&mut app, 's');
    press(&mut app, 'y');
    wait_for(&mut app, &rx, CONFLICT);
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["▶ Keep my text", "Use the file's version", "Copy my text"]);
    }
    assert!(footer(&mut app, 120, 36).starts_with("Enter keep my text · u use the file's version · y copy"), "{}", footer(&mut app, 120, 36));
    press(&mut app, 'y');
    assert!(app.take_clipboard().iter().any(|text| text.starts_with("x### A note")));
    press(&mut app, 'k');
    wait_for(&mut app, &rx, "Your text now applies to the rule as it is in the file.");
    shows(&mut app, 120, 36, &["x### A note can be added", "unsaved changes"]);

    // Use the file's version asks first, then reloads.
    ctrl(&mut app, 's');
    press(&mut app, 'y');
    wait_for(&mut app, &rx, CONFLICT);
    press(&mut app, 'u');
    shows(&mut app, 120, 36, &["Use the file's version?", "Your text is replaced by the rule as it is in spec/notes/index.md now."]);
    press(&mut app, 'y');
    wait_for(&mut app, &rx, "no changes");
    assert!(!text(&mut app, 120, 36).contains("1  x### A note"), "{}", text(&mut app, 120, 36));

    // Esc with unsaved text asks before dropping it.
    typed(&mut app, "z");
    key(&mut app, KeyCode::Esc);
    shows(&mut app, 120, 36, &["Discard this draft?", "Your changes to A note can be added while the notebook has room are not"]);
    key(&mut app, KeyCode::Enter);
    shows(&mut app, 120, 36, &["z### A note"]);
    key(&mut app, KeyCode::Esc);
    press(&mut app, 'y');
    assert!(!text(&mut app, 120, 36).contains("unsaved"));
    assert_eq!(console.writes().len(), 2);
}

#[test]
fn a_link_opens_the_editor_and_a_renamed_rule_keeps_the_text() {
    let console = FakeConsole::start();
    let (mut app, rx) = connected(&console);
    app.navigate(Route::new(ViewId::Spec).with("rule", ADD_RULE).with("do", "edit"));
    wait_for(&mut app, &rx, "line endings kept");
    assert_eq!(app.route().param("do"), None);
    assert!(console.writes().is_empty(), "{:?}", console.writes());
    typed(&mut app, "w");

    // An agent renames the rule while it is open: its text is offered, not lost.
    let renamed = serde_json::to_string(&fixture::<Value>("specs.json")).expect("specs").replace("A note can be added while the notebook has room", "A note can be added");
    console.answer("/api/console/specs", 200, renamed);
    ctrl(&mut app, 'k');
    typed(&mut app, "Refresh this screen");
    key(&mut app, KeyCode::Enter);
    wait_for(&mut app, &rx, "These rules are no longer in the file under the same heading");
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["unsaved draft"]);
    }
    assert!(footer(&mut app, 120, 36).starts_with("Enter copy text · x discard"), "{}", footer(&mut app, 120, 36));
    key(&mut app, KeyCode::Enter);
    assert!(app.take_clipboard().iter().any(|text| text.starts_with("w### A note")));
    press(&mut app, 'x');
    press(&mut app, 'y');
    assert!(!text(&mut app, 120, 36).contains("These rules are no longer in the file"));
    assert!(!text(&mut app, 120, 36).contains("unsaved"));
}

/// Edit source of demo-notes' spec, read.
fn source(console: &FakeConsole) -> (App, Receiver<Msg>) {
    let (mut app, rx) = rules(console);
    press(&mut app, 's');
    wait_for(&mut app, &rx, "1 │ # Notes");
    (app, rx)
}

/// The spec source fixture with `find` replaced by `with`, under the hash `base`.
fn changed_source(find: &str, with: &str, base: &str) -> String {
    let mut source: Value = fixture("spec-source.json");
    let content = source["content"].as_str().expect("content").replacen(find, with, 1);
    source["content"] = Value::String(content);
    source["base"] = Value::String(base.into());
    source.to_string()
}

#[test]
fn edit_source_saves_only_after_a_yes_and_keeps_lf_line_endings() {
    let console = FakeConsole::start();
    // A CRLF file reads and saves with LF; the console writes the file's endings back.
    let crlf: Value = fixture("spec-source.json");
    let mut crlf_file = crlf.clone();
    crlf_file["content"] = Value::String(crlf["content"].as_str().expect("content").replace('\n', "\r\n"));
    console.answer("/api/console/spec-source", 200, crlf_file.to_string());
    let (mut app, rx) = source(&console);
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["← Notes", "Source", "Side by side", "spec/notes/index.md · ", "1 │ # Notes"]);
    }
    assert!(footer(&mut app, 120, 36).starts_with("Enter edit · y copy"), "{}", footer(&mut app, 120, 36));
    key(&mut app, KeyCode::Enter);
    typed(&mut app, "q");
    assert_eq!(app.route().view, ViewId::Spec);
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["q# Notes", "line 1, column 2 of 59", "Ctrl-S saves"]);
    }
    assert!(footer(&mut app, 120, 36).starts_with("Ctrl-S save spec · Esc stop editing"), "{}", footer(&mut app, 120, 36));
    // Stopping keeps the text, marked on the screen and the tabs; quitting asks.
    key(&mut app, KeyCode::Esc);
    shows(&mut app, 120, 36, &["unsaved changes", "1 │ q# Notes"]);
    press(&mut app, 'q');
    shows(&mut app, 120, 36, &["Quit with unsaved edits?", "source edits: demo-notes spec/notes/index.md"]);
    key(&mut app, KeyCode::Esc);
    key(&mut app, KeyCode::Esc);
    shows(&mut app, 120, 36, &["s source · unsaved"]);
    press(&mut app, 's');
    wait_for(&mut app, &rx, "1 │ q# Notes");
    ctrl(&mut app, 's');
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["Save this spec?", "Writes spec/notes/index.md in demo-notes.", "Save spec"]);
    }
    key(&mut app, KeyCode::Enter);
    assert!(console.writes().is_empty(), "{:?}", console.writes());
    let specs = console.asked("/api/console/specs").len();
    ctrl(&mut app, 's');
    press(&mut app, 'y');
    wait_for(&mut app, &rx, "Saved spec/notes/index.md");
    settle(&mut app, &rx, |_| console.asked("/api/console/specs").len() > specs);
    assert!(!text(&mut app, 120, 36).contains("unsaved"));
    let writes = console.writes();
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0].path(), "/api/action/spec-save");
    assert!(writes[0].token);
    let content = format!("q{}", crlf["content"].as_str().expect("content"));
    assert_eq!(writes[0].json(), json!({"repo": "demo-notes", "file": FILE, "content": content, "base": crlf["base"], "confirm": true}));
}

#[test]
fn a_file_that_changed_under_the_text_holds_save_until_you_choose() {
    let console = FakeConsole::start();
    let (mut app, rx) = source(&console);
    key(&mut app, KeyCode::Enter);
    typed(&mut app, "x");
    key(&mut app, KeyCode::Esc);
    console.answer("/api/console/spec-source", 200, changed_source("A private notebook.", "A shared notebook.", "1111"));
    press(&mut app, 'r');
    wait_for(&mut app, &rx, "changed since you started editing it");
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["▶ Show the file's changes", "Keep my text", "Take the file's version", "Copy my text", "1 │ x# Notes"]);
    }
    assert!(footer(&mut app, 120, 36).starts_with("Enter show changes · e edit · Ctrl-S save · x discard"), "{}", footer(&mut app, 120, 36));
    ctrl(&mut app, 's');
    shows(&mut app, 120, 36, &["Save waits until you keep your text or take"]);
    assert_eq!(app.overlay_name(), None);
    key(&mut app, KeyCode::Enter);
    shows(&mut app, 120, 36, &["Hide the file's changes", "when you started", "A shared notebook."]);
    key(&mut app, KeyCode::Down);
    key(&mut app, KeyCode::Enter);
    assert!(!text(&mut app, 120, 36).contains("changed since you started editing it"));
    shows(&mut app, 120, 36, &["unsaved changes", "1 │ x# Notes"]);

    // A refused save reads the file again and keeps the text.
    let refused: Value = fixture("spec-save-conflict.json");
    console.answer("/api/action/spec-save", 409, refused.to_string());
    console.answer("/api/console/spec-source", 200, changed_source("# Notes", "# Notebook", "2222"));
    ctrl(&mut app, 's');
    press(&mut app, 'y');
    wait_for(&mut app, &rx, "changed since you started editing it");
    shows(&mut app, 120, 36, &["1 │ x# Notes"]);
    assert_eq!(console.writes().len(), 1);

    // Taking the file's version asks, then drops the text.
    key(&mut app, KeyCode::Down);
    key(&mut app, KeyCode::Down);
    key(&mut app, KeyCode::Enter);
    shows(&mut app, 120, 36, &["Take the file's version?", "Your text is replaced by spec/notes/index.md as it is now."]);
    press(&mut app, 'y');
    shows(&mut app, 120, 36, &["1 │ # Notebook"]);
    assert!(!text(&mut app, 120, 36).contains("unsaved"));
}

#[test]
fn a_link_starts_editing_and_x_discards() {
    let console = FakeConsole::start();
    let (mut app, rx) = connected(&console);
    app.navigate(Route::new(ViewId::Spec).with("view", "source").with("do", "edit"));
    wait_for(&mut app, &rx, "Ctrl-S saves");
    assert_eq!(app.route().param("do"), None);
    typed(&mut app, "y");
    key(&mut app, KeyCode::Esc);
    press(&mut app, 'x');
    shows(&mut app, 120, 36, &["Discard your changes?", "The editor goes back to spec/notes/index.md as it is in the file now."]);
    press(&mut app, 'y');
    shows(&mut app, 120, 36, &["1 │ # Notes"]);
    assert!(console.writes().is_empty(), "{:?}", console.writes());
}

/// A check finished in another terminal: the app loads demo-notes' specs and status again.
fn checked_elsewhere(app: &mut App, rx: &Receiver<Msg>, console: &FakeConsole, run: &str) {
    let specs = console.asked("/api/console/specs").len();
    let finished: CheckEvent = serde_json::from_value(json!({"type": "check.finished", "run": run, "repo": "demo-notes", "at": "2026-12-03T10:00:00Z", "source": "cli", "status": "ok"})).expect("an event");
    app.update(Msg::Live(Box::new(LiveEvent::Finished(finished))));
    settle(app, rx, |_| console.asked("/api/console/specs").len() > specs);
    // What it asked for comes in.
    let until = Instant::now() + Duration::from_millis(300);
    while Instant::now() < until {
        if let Ok(message) = rx.recv_timeout(Duration::from_millis(20)) {
            app.update(message);
        }
    }
}

#[test]
fn live_updates_leave_editors_and_questions_alone() {
    let console = FakeConsole::start();
    let (mut app, rx) = rules(&console);
    edit_first(&mut app, &rx);
    typed(&mut app, "zz");
    checked_elsewhere(&mut app, &rx, &console, "r1");
    shows(&mut app, 120, 36, &["zz### A note can be added", "unsaved changes"]);
    assert!(footer(&mut app, 120, 36).starts_with("Ctrl-S save rule"), "{}", footer(&mut app, 120, 36));
    ctrl(&mut app, 's');
    checked_elsewhere(&mut app, &rx, &console, "r2");
    assert_eq!(app.overlay_name(), Some("confirm"));
    shows(&mut app, 120, 36, &["Save this rule?", "zz### A note"]);
    key(&mut app, KeyCode::Esc);

    // The source editor keeps the text and the keys.
    key(&mut app, KeyCode::Esc);
    press(&mut app, 'y');
    press(&mut app, 's');
    wait_for(&mut app, &rx, "1 │ # Notes");
    key(&mut app, KeyCode::Enter);
    typed(&mut app, "yy");
    checked_elsewhere(&mut app, &rx, &console, "r3");
    shows(&mut app, 120, 36, &["1  yy# Notes", "unsaved changes"]);
    assert!(footer(&mut app, 120, 36).starts_with("Ctrl-S save spec"), "{}", footer(&mut app, 120, 36));
    assert!(console.writes().is_empty(), "{:?}", console.writes());
}
