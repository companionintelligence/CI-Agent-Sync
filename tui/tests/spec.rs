//! The Spec screen: its problems, rules and coverage, a repository without literate specs, a
//! status that does not load, and its panes loading from a console.

mod common;

use agent_atlas_tui::api::{ApiError, SpecsPayload};
use agent_atlas_tui::app::{ShellMsg, ViewId};
use agent_atlas_tui::status::{RepoStatus, SetupStatus};
use common::*;
use ratatui::crossterm::event::KeyCode;

const BROKEN_RULE: &str = "Story: Keep notes on this machine / The notebook never holds more than its limit";
const GOAL: &str = "Story: Archive what is done / Some run archives a note";

#[test]
fn a_broken_spec_opens_on_its_problems() {
    let (mut app, _rx) = app_with("status-demo-broken.json");
    press(&mut app, '2');
    assert_eq!(app.route().param("tab"), Some("problems"));
    for (width, height) in SIZES {
        shows(
            &mut app,
            width,
            height,
            &["✗ 2 problems · 4 of 6 hold", "Problems 2", "▶ ✗ The notebook never holds more than its limit", "Rule", "Broke on a simulated run. Seed 0xfc1365de0dbd668d.", "How to fix:", "! Some run archives a note", "Goal", "Not reached in 200 simulated runs of up to 10 steps.", "Waiting for sign-off", "9 changes"],
        );
    }
    shows(&mut app, 120, 36, &["cd ~/devel/ci/demo-notes && agentctl spec check", "new  Title, introduction and links", "new  Story: Keep notes on this machine"]);
    assert!(footer(&mut app, 120, 36).starts_with("Enter replay · [ ] tabs"), "{}", footer(&mut app, 120, 36));
    press(&mut app, 'y');
    assert_eq!(app.take_clipboard(), vec!["cd ~/devel/ci/demo-notes && agentctl spec check".to_string()]);

    // Enter replays the broken rule on the Rules tab.
    key(&mut app, KeyCode::Enter);
    assert_eq!((app.route().param("tab"), app.route().param("rule"), app.route().param("replay")), (Some("rules"), Some(BROKEN_RULE), Some("0xfc1365de0dbd668d")));
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.route().param("tab"), Some("problems"));
    // An unreached goal is tried; o opens its rule.
    key(&mut app, KeyCode::Down);
    key(&mut app, KeyCode::Enter);
    assert_eq!((app.route().param("rule"), app.route().param("try")), (Some(GOAL), Some("1")));
    key(&mut app, KeyCode::Esc);
    press(&mut app, 'o');
    assert_eq!((app.route().param("rule"), app.route().param("try")), (Some(GOAL), None));
    key(&mut app, KeyCode::Esc);

    // A waiting row opens Review at its section.
    key(&mut app, KeyCode::Down);
    shows(&mut app, 80, 24, &["▶ new  Title, introduction and links"]);
    assert!(footer(&mut app, 120, 36).starts_with("Enter review"));
    key(&mut app, KeyCode::Enter);
    assert_eq!((app.route().param("view"), app.route().param("rule")), (Some("review"), Some("@document")));
    key(&mut app, KeyCode::Esc);
    // The last row stays in view in a short terminal.
    for _ in 0..12 {
        key(&mut app, KeyCode::Down);
        screen(&mut app, 80, 24);
    }
    shows(&mut app, 80, 24, &["▶ new  Story: Archive what is done / Some run archives a…"]);
}

#[test]
fn the_rules_tab_shows_each_rule_and_its_details() {
    let (mut app, _rx) = app_with("status-demo-broken.json");
    press(&mut app, '2');
    press(&mut app, ']');
    assert_eq!(app.route().param("tab"), Some("rules"));
    shows(&mut app, 120, 36, &["Keep notes on this machine", "As the owner, I want to add and archive notes", "A definition: it typechecks.", "Broke on a simulated run", "Replay", "Tested in test/notes.test.ts", "∀  The notebook never holds more than its limit"]);
    // y copies the comment that cites the chosen rule.
    press(&mut app, 'y');
    assert_eq!(app.take_clipboard(), vec!["// spec/notes/index.md, \"A note can be added while the notebook has room\"".to_string()]);
    // Enter opens a rule's description; Q shows the Quint under every rule.
    key(&mut app, KeyCode::Enter);
    shows(&mut app, 120, 36, &["Declares MAX_NOTES, initial, canAdd, add (transition, guard, helper)"]);
    assert!(footer(&mut app, 120, 36).starts_with("Enter close · Q Quint"));
    press(&mut app, 'Q');
    shows(&mut app, 120, 36, &["pure val MAX_NOTES: int = 3"]);
    assert!(footer(&mut app, 120, 36).starts_with("Enter close · Q hide Quint"));
    press(&mut app, 'Q');
    assert!(!text(&mut app, 120, 36).contains("pure val MAX_NOTES"));
    // Enter on a broken rule replays it.
    key(&mut app, KeyCode::Down);
    assert!(footer(&mut app, 120, 36).starts_with("Enter replay"));
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.route().param("replay"), Some("0xfc1365de0dbd668d"));
}

#[test]
fn a_spec_that_does_not_load_says_why() {
    let (mut app, _rx) = app_with("status-spec-issue.json");
    press(&mut app, '2');
    assert_eq!(app.route().param("tab"), Some("problems"));
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["Broken", "✗ 2 problems", "▶ ✗ rule \"### A rule outside a story\" must be", "Line 3."]);
    }
    press(&mut app, ']');
    shows(&mut app, 80, 24, &["This spec did not load", "Its problems say why.", "▶ Open problems"]);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.route().param("tab"), Some("problems"));
    // , and . step through the specs.
    press(&mut app, '.');
    assert_eq!(app.route().param("spec"), Some("spec/notes/index.md"));
    shows(&mut app, 120, 36, &["Notes", "0 of 6 hold"]);
    press(&mut app, ',');
    assert_eq!(app.route().param("spec"), Some("spec/broken.md"));
}

/// This store, which has a registry and no literate specs.
fn store_app() -> (agent_atlas_tui::app::App, std::sync::mpsc::Receiver<agent_atlas_tui::app::Msg>) {
    let (mut app, rx) = ready_app();
    press(&mut app, 'w');
    key(&mut app, KeyCode::Up);
    key(&mut app, KeyCode::Up);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.store.repo, "self");
    shell(&mut app, ShellMsg::Specs { repo: "self".into(), serial: 0, result: Ok(fixture::<SpecsPayload>("specs-self.json")) });
    shell(&mut app, ShellMsg::Status { repo: "self".into(), serial: 0, result: Ok(shared::<RepoStatus>("status-self.json")) });
    shell(&mut app, ShellMsg::Setup { repo: "self".into(), serial: 0, result: Ok(shared::<SetupStatus>("setup-self.json")) });
    (app, rx)
}

#[test]
fn a_repository_without_literate_specs_shows_its_registry() {
    let (mut app, _rx) = store_app();
    press(&mut app, '2');
    assert_eq!(app.route().view, ViewId::Spec);
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["CI-Agent-Sync", "No literate specs yet", "v review 1", "▶ New spec"]);
    }
    let foot = footer(&mut app, 120, 36);
    assert!(foot.starts_with("Enter new spec · [ ] tabs") && !foot.contains("t try") && !foot.contains("Quint") && !foot.contains("y copy"), "{foot}");
    press(&mut app, 't');
    assert_eq!(app.route().param("try"), None);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), Some("prompt"));
    key(&mut app, KeyCode::Esc);
    press(&mut app, ']');
    assert_eq!(app.route().param("tab"), Some("coverage"));
    shows(&mut app, 120, 36, &["Checks in the registry", ".agent-configs/specs.toml · 4 entries", "spec-registry-schema", "sync-plan-model"]);
    shows(&mut app, 80, 24, &["Checks in the registry", "spec-registry-schema", "No result"]);
    press(&mut app, 'v');
    assert_eq!(app.route().param("view"), Some("review"));
    shows(&mut app, 80, 24, &["Review 1 change", "No spec/lock.json yet: the first sign-off creates it."]);
}

#[test]
fn a_status_that_does_not_load_still_shows_the_spec() {
    let (mut app, _rx) = ready_app();
    shell(&mut app, ShellMsg::Status { repo: "demo-notes".into(), serial: 0, result: Err(ApiError { status: 404, message: "No such route".into(), body: None }) });
    press(&mut app, '2');
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["✗ The status of this repository did not load.", "No such route", "Restart the console: `./bin/agent-atlas --open`.", "r tries again.", "Notes", "Rules", "v review 9"]);
    }
}

#[test]
fn the_panes_load_what_they_show_from_the_console() {
    let console = FakeConsole::start();
    let (mut app, rx) = connected(&console);
    press(&mut app, '2');
    wait_for(&mut app, &rx, "Keep notes on this machine");
    press(&mut app, ']');
    wait_for(&mut app, &rx, "Make the button say Add a note");
    shows(&mut app, 120, 36, &["Notes home  prototype/home.html", "Open in a browser: http://127.0.0.1:", "1 open · 1 done"]);
    press(&mut app, 'y');
    let copied = app.take_clipboard();
    assert!(copied.len() == 1 && copied[0].ends_with("/api/console/prototype?repo=demo-notes&name=home"), "{copied:?}");
    press(&mut app, 'v');
    wait_for(&mut app, &rx, "# Notes");
    shows(&mut app, 120, 36, &["There is no spec/lock.json yet", "spec/notes/index.md · document"]);
    press(&mut app, 's');
    wait_for(&mut app, &rx, "1 │ # Notes");
    assert!(!console.asked("/api/console/spec-source").is_empty());
    // Nothing was written, and no request carried a write.
    assert!(console.writes().is_empty(), "{:?}", console.writes());
}
