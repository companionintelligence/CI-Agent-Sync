//! The Spec screen: its problems, rules and coverage, a repository without literate specs, a
//! status that does not load, and its panes loading from a console.

mod common;

use agent_atlas_tui::api::{ApiError, SpecIssue, SpecsPayload};
use agent_atlas_tui::app::{App, Msg, Route, ShellMsg, ViewId};
use agent_atlas_tui::live::{CheckEvent, LiveEvent};
use agent_atlas_tui::status::{RepoStatus, SetupStatus};
use common::*;
use ratatui::crossterm::event::KeyCode;
use serde_json::{json, Value};

const BROKEN_RULE: &str = "Story: Keep notes on this machine / The notebook never holds more than its limit";
const GOAL: &str = "Story: Archive what is done / Some run archives a note";
const ADD_RULE: &str = "Story: Keep notes on this machine / A note can be added while the notebook has room";
const SEED: &str = "0xfc1365de0dbd668d";
/// `[["add"],["add"],["add"]]`, as the history of the replayed run goes with a request.
const THREE_ADDS: &str = "W1siYWRkIl0sWyJhZGQiXSxbImFkZCJdXQ";

/// The simulator's answer after the first `steps` steps of the step fixture.
fn stepped(steps: usize) -> String {
    let mut reply: Value = fixture("simulate-step.json");
    reply["steps"].as_array_mut().expect("steps").truncate(steps);
    reply.to_string()
}

/// The simulator's answer to the replayed run: its three steps, which break the bound.
fn broken_run() -> String {
    let mut reply: Value = serde_json::from_str(&stepped(3)).expect("a reply");
    assert_eq!(reply["invariants"][0]["name"], "alwaysBounded");
    reply["invariants"][0]["holds"] = json!(false);
    reply.to_string()
}

/// Press Down until the footer starts with `hint`.
fn down_to(app: &mut App, hint: &str) {
    for _ in 0..40 {
        if footer(app, 120, 36).starts_with(hint) {
            return;
        }
        key(app, KeyCode::Down);
        screen(app, 120, 36);
    }
    panic!("no row offers {hint:?}\n{}", text(app, 120, 36));
}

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

/// With nothing to fix, Problems says what the last check found: never run, run, run before
/// the specs changed, or running now. A problem from such an old check says so on its card.
#[test]
fn problems_says_what_the_last_check_found() {
    const STALE: &str = "From a check before the specs changed.";
    let cases: [(&str, &[&str], &[&str]); 4] = [
        ("status-never-checked.json", &["Nothing to fix in this spec.", "Not checked yet.", "Run check"], &[STALE, "Checked "]),
        ("status-all-green.json", &["Nothing to fix in this spec.", ": 6 of 6 rules hold."], &[STALE, "Not checked yet.", "Run check"]),
        ("status-stale.json", &[": 6 of 6 rules hold. From a check before the specs changed."], &["Not checked yet."]),
        ("status-running.json", &["Nothing to fix in this spec.", "Checking…"], &["Not checked yet.", "Checked ", "Run check"]),
    ];
    for (fixture, wanted, unwanted) in cases {
        let (mut app, _rx) = app_with(fixture);
        app.navigate(Route::parse("#/spec?tab=problems"));
        for (width, height) in SIZES {
            let main = main_text(&mut app, width, height);
            for words in wanted {
                assert!(main.contains(words), "{fixture} {width}x{height}: {words:?}\n{}", text(&mut app, width, height));
            }
            for words in unwanted {
                assert!(!main.contains(words), "{fixture} {width}x{height}: {words:?} should not show\n{}", text(&mut app, width, height));
            }
        }
    }
    let (mut app, _rx) = app_with("status-demo-broken.json");
    let mut status: RepoStatus = shared("status-demo-broken.json");
    status.problems[0].stale = true;
    shell(&mut app, ShellMsg::Status { repo: "demo-notes".into(), serial: 0, result: Ok(status) });
    app.navigate(Route::parse("#/spec?tab=problems"));
    for (width, height) in SIZES {
        // Once, on the first card.
        assert_eq!(main_text(&mut app, width, height).matches(STALE).count(), 1, "{width}x{height}\n{}", text(&mut app, width, height));
    }
}

#[test]
fn e_and_q_reach_the_rules_from_a_problem() {
    let console = FakeConsole::start();
    let (mut app, rx) = connected(&console);
    console.status("demo-notes", "status-demo-broken.json");
    press(&mut app, 'r');
    wait_for(&mut app, &rx, "Fix 2 problems");
    press(&mut app, '2');
    wait_for(&mut app, &rx, "Broke on a simulated run.");
    assert!(footer(&mut app, 120, 36).starts_with("Enter replay · [ ] tabs · e edit · t try"), "{}", footer(&mut app, 120, 36));

    // e edits the selected problem's rule; Esc closes the editor, then goes back.
    press(&mut app, 'e');
    assert_eq!((app.route().param("tab"), app.route().param("rule")), (Some("rules"), Some(BROKEN_RULE)));
    settle(&mut app, &rx, |app| footer(app, 120, 36).starts_with("Ctrl-S save rule"));
    key(&mut app, KeyCode::Esc);
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.route().param("tab"), Some("problems"));

    // Quint shows with the rules, so Q goes there.
    press(&mut app, 'Q');
    assert!(app.store.quint);
    assert_eq!(app.route().param("tab"), Some("rules"));
    settle(&mut app, &rx, |app| footer(app, 120, 36).contains("Q hide Quint"));
    assert!(console.writes().is_empty(), "{:?}", console.writes());
}

/// A rule's heading may hold anything. The comment that cites it is copied as one line with
/// control characters, line breaks and bidi overrides replaced; tabs stay, as a citation is
/// matched against the heading as written.
#[test]
fn a_copied_citation_carries_no_control_characters() {
    let (mut app, _rx) = app_with("status-untested.json");
    let mut specs: SpecsPayload = fixture("specs.json");
    let spec = &mut specs.specs[0];
    for rule in spec.rules.iter_mut().chain(spec.stories.iter_mut().flat_map(|story| story.rules.iter_mut())) {
        rule.heading.push_str(" \u{1b}[2J\r\u{2028}\u{9b}\u{202e}\tend");
    }
    shell(&mut app, ShellMsg::Specs { repo: "demo-notes".into(), serial: 0, result: Ok(specs) });
    press(&mut app, '2');
    assert_eq!(app.route().param("tab"), Some("rules"));
    let copied = |app: &mut App| {
        screen(app, 120, 36);
        press(app, 'y');
        let copied = app.take_clipboard();
        assert_eq!(copied.len(), 1, "{copied:?}");
        copied[0].clone()
    };
    let safe = " \u{fffd}[2J\u{fffd}\u{fffd}\u{fffd}\u{fffd}\tend\"";
    let rule = copied(&mut app);
    assert!(rule.starts_with("// spec/notes/index.md, \"A note can be added") && rule.ends_with(safe), "{rule:?}");
    press(&mut app, ']');
    assert_eq!(app.route().param("tab"), Some("coverage"));
    shows(&mut app, 120, 36, &["To cite a rule, put this comment"]);
    let uncited = copied(&mut app);
    assert!(uncited.starts_with("// spec/notes/index.md, \"") && uncited.ends_with(safe), "{uncited:?}");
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
    assert!(footer(&mut app, 120, 36).starts_with("Enter close · e edit · Q Quint"));
    press(&mut app, 'Q');
    shows(&mut app, 120, 36, &["pure val MAX_NOTES: int = 3"]);
    assert!(footer(&mut app, 120, 36).starts_with("Enter close · e edit · Q hide Quint"));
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
fn a_citation_scan_that_left_files_unread_says_no_rule_has_no_test() {
    let (mut app, _rx) = ready_app();
    let mut status = shared::<RepoStatus>("status-demo-notes.json");
    let spec = &mut status.specs[0];
    let archive = spec.story_status[1].title.clone();
    spec.story_status[1].tested = false;
    spec.rule_status.iter_mut().filter(|rule| rule.story == archive).for_each(|rule| rule.cited_by.clear());
    spec.stories.tested = 1;
    spec.stories.sub = Some("1 story without a test · only the first 20,000 test files were read".into());
    shell(&mut app, ShellMsg::Status { repo: "demo-notes".into(), serial: 0, result: Ok(status) });
    app.navigate(Route::parse("#/spec?tab=rules"));
    shows(&mut app, 120, 200, &["No test file read cites this rule.", "No test in the files read"]);
    assert!(!text(&mut app, 120, 200).contains("No test cites this rule."));
    app.navigate(Route::parse("#/spec?tab=coverage"));
    shows(&mut app, 120, 200, &["no test in the files read", "only the first 20,000 test files were read"]);
    assert!(!text(&mut app, 120, 200).contains("To cite a rule"));
}

#[test]
fn the_rules_say_when_their_outcomes_come_from_an_older_check() {
    const OLD: &str = "From a check before the specs changed.";
    let (mut app, _rx) = app_with("status-stale.json");
    for route in ["#/spec?tab=rules", "#/spec?view=split"] {
        app.navigate(Route::parse(route));
        for (width, height) in SIZES {
            shows(&mut app, width, height, &[OLD]);
        }
    }
    let (mut current, _rx) = ready_app();
    current.navigate(Route::parse("#/spec?tab=rules"));
    assert!(!text(&mut current, 120, 36).contains(OLD));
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

/// Without a status the problems are unknown: the specs' load issues still show, and nothing
/// claims there is nothing to fix.
#[test]
fn problems_are_unknown_while_the_status_does_not_load() {
    let failed = || ShellMsg::Status { repo: "demo-notes".into(), serial: 0, result: Err(ApiError { status: 500, message: "The status could not be read.".into(), body: None }) };
    let (mut app, _rx) = ready_app();
    shell(&mut app, failed());
    press(&mut app, '2');
    press(&mut app, '[');
    assert_eq!(app.route().param("tab"), Some("problems"));
    for (width, height) in SIZES {
        let all = shows(&mut app, width, height, &["✗ The status of this repository did not load.", "Problems are unknown until the status loads."]);
        assert!(!all.contains("Nothing to fix"), "{all}");
    }
    let (mut app, _rx) = ready_app();
    let mut specs: SpecsPayload = fixture("specs.json");
    specs.issues.push(SpecIssue { file: "spec/notes/index.md".into(), path: String::new(), message: "A rule has no Quint block.".into(), line: Some(31) });
    shell(&mut app, ShellMsg::Specs { repo: "demo-notes".into(), serial: 0, result: Ok(specs) });
    shell(&mut app, failed());
    press(&mut app, '2');
    assert_eq!(app.route().param("tab"), Some("problems"));
    let all = shows(&mut app, 120, 36, &["Other problems are unknown until the status loads.", "A rule has no Quint block.", "Line 31."]);
    assert!(!all.contains("Nothing to fix"), "{all}");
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
    // The web console's own page: the prototype's page refuses a browser that opens it directly.
    assert!(copied.len() == 1 && copied[0].ends_with("/#/spec?repo=demo-notes&tab=coverage&proto=home"), "{copied:?}");
    press(&mut app, 'v');
    wait_for(&mut app, &rx, "▸ Changes since sign-off · 0 removed, 5 added");
    shows(&mut app, 120, 36, &["There is no spec/lock.json yet", "! new Title, introduction and links"]);
    press(&mut app, 's');
    wait_for(&mut app, &rx, "1 │ # Notes");
    assert!(!console.asked("/api/console/spec-source").is_empty());
    // Nothing was written, and no request carried a write.
    assert!(console.writes().is_empty(), "{:?}", console.writes());
}

#[test]
fn try_it_steps_through_the_spec() {
    let console = FakeConsole::start();
    let (mut app, rx) = connected(&console);
    press(&mut app, '2');
    wait_for(&mut app, &rx, "Keep notes on this machine");
    press(&mut app, 't');
    wait_for(&mut app, &rx, "Quint evaluated the initial state in 0.3 s.");
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["Try it", "state → state  add · when canAdd", "Initial state", "Quint evaluated the initial state in 0.3 s.", "Enabled events", "▶ add", "archive(id: int)"]);
    }
    shows(&mut app, 120, 36, &["Not enabled: canArchive is false for every candidate (4 tried).", "State : State", "nextId  1", "✓ alwaysBounded", "⚑ sometimesFull", "not yet", "› initial"]);
    assert!(footer(&mut app, 120, 36).starts_with("Enter fire · o open rule"), "{}", footer(&mut app, 120, 36));
    let first = console.asked("/api/console/simulate");
    assert!(first.iter().all(|request| request.token));
    assert_eq!((first[0].query("repo"), first[0].query("spec"), first[0].query("history")), (Some("demo-notes"), Some("notes"), None));

    // Enter fires the event, and the whole history goes with the request.
    console.answer("/api/console/simulate", 200, stepped(1));
    key(&mut app, KeyCode::Enter);
    wait_for(&mut app, &rx, "Step 1 · add");
    assert_eq!(console.asked("/api/console/simulate").last().and_then(|request| request.query("history")), Some("W1siYWRkIl1d"));
    shows(&mut app, 120, 36, &["Quint replayed 1 step", "● state → state  add", "Back", "Reset", "changed"]);

    // A live update from another tab leaves the run as it is.
    let asked = (console.asked("/api/console/simulate").len(), console.asked("/api/console/specs").len());
    let finished: CheckEvent = serde_json::from_value(json!({"type": "check.finished", "run": "r1", "repo": "demo-notes", "at": "2026-12-03T10:00:00Z", "source": "cli", "status": "ok"})).expect("an event");
    app.update(Msg::Live(Box::new(LiveEvent::Finished(finished))));
    settle(&mut app, &rx, |_| console.asked("/api/console/specs").len() > asked.1);
    drain(&mut app, &rx);
    shows(&mut app, 120, 36, &["Step 1 · add", "Quint replayed 1 step"]);
    assert_eq!(console.asked("/api/console/simulate").len(), asked.0);

    // Back sends the history without its last step.
    console.forget("/api/console/simulate");
    down_to(&mut app, "Enter back");
    key(&mut app, KeyCode::Enter);
    wait_for(&mut app, &rx, "Initial state");
    assert_eq!(console.asked("/api/console/simulate").last().and_then(|request| request.query("history")), None);

    // A property opens its rule; Try it stays open, with the rule's card in view.
    down_to(&mut app, "Enter open rule");
    key(&mut app, KeyCode::Enter);
    assert_eq!((app.route().param("try"), app.route().param("rule")), (Some("1"), Some("Story: Keep notes on this machine / The notebook never holds more than its limit")));
    wait_for(&mut app, &rx, "▶ ✓ ∀  The notebook never holds more than its limit");
    press(&mut app, 'y');
    assert_eq!(app.take_clipboard(), vec!["// spec/notes/index.md, \"The notebook never holds more than its limit\"".to_string()]);
    // t closes Try it.
    press(&mut app, 't');
    assert_eq!(app.route().param("try"), None);
    assert!(!text(&mut app, 120, 36).contains("Enabled events"));
    assert!(console.writes().is_empty(), "{:?}", console.writes());
}

#[test]
fn an_event_opens_its_rule() {
    let console = FakeConsole::start();
    let (mut app, rx) = connected(&console);
    press(&mut app, '2');
    wait_for(&mut app, &rx, "Keep notes on this machine");
    press(&mut app, 't');
    wait_for(&mut app, &rx, "▶ add");
    press(&mut app, 'o');
    assert_eq!(app.route().param("rule"), Some(ADD_RULE));
    // Its card comes into view; the graph above marks its transitions.
    wait_for(&mut app, &rx, "▶ ✓ → ? ◇  A note can be added while the notebook has room");
    press(&mut app, 'g');
    shows(&mut app, 120, 36, &["› state → state  add", "Enabled events"]);
}

#[test]
fn the_simulator_says_why_it_could_not_answer() {
    let console = FakeConsole::start();
    let (mut app, rx) = connected(&console);
    console.answer("/api/console/simulate", 429, r#"{"status":"error","message":"The simulator is busy.","detail":"quint: another run holds the lock"}"#);
    press(&mut app, '2');
    wait_for(&mut app, &rx, "Keep notes on this machine");
    press(&mut app, 't');
    wait_for(&mut app, &rx, "The simulator is busy.");
    shows(&mut app, 80, 24, &["▸ Quint's output", "Try again"]);
    assert!(footer(&mut app, 120, 36).starts_with("Enter Quint's output"), "{}", footer(&mut app, 120, 36));
    key(&mut app, KeyCode::Enter);
    shows(&mut app, 120, 36, &["▾ Quint's output", "quint: another run holds the lock"]);
    down_to(&mut app, "Enter try again");
    console.forget("/api/console/simulate");
    key(&mut app, KeyCode::Enter);
    wait_for(&mut app, &rx, "Quint evaluated the initial state");

    // A refused step keeps the state it was tried on, with nothing to try again.
    let refused: Value = fixture("simulate-refused.json");
    console.answer("/api/console/simulate", 400, refused.to_string());
    down_to(&mut app, "Enter fire");
    key(&mut app, KeyCode::Enter);
    wait_for(&mut app, &rx, "is not one of the events offered");
    shows(&mut app, 120, 36, &["The state below is the", "Initial state", "Enabled events"]);
    assert!(!text(&mut app, 120, 36).contains("Try again"));

    // Without Quint it shows the install command to copy.
    console.answer("/api/console/simulate", 200, r#"{"status":"unavailable","message":"Quint is not installed.","quint":{"available":false,"install":"npm ci"}}"#);
    press(&mut app, 'r');
    wait_for(&mut app, &rx, "Quint is not installed.");
    shows(&mut app, 80, 24, &["Install Quint in the CI Agent Sync folder", "▶ npm ci", "∀ alwaysBounded"]);
    down_to(&mut app, "Enter copy");
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.take_clipboard(), vec!["npm ci".to_string()]);
    assert!(console.writes().is_empty(), "{:?}", console.writes());
}

#[test]
fn replay_runs_the_broken_rule_from_its_seed() {
    let console = FakeConsole::start();
    let (mut app, rx) = connected(&console);
    console.status("demo-notes", "status-demo-broken.json");
    press(&mut app, 'r');
    wait_for(&mut app, &rx, "Fix 2 problems");
    press(&mut app, '2');
    wait_for(&mut app, &rx, "Broke on a simulated run.");
    console.answer("/api/console/simulate", 200, broken_run());
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.route().param("replay"), Some(SEED));
    wait_for(&mut app, &rx, "Quint replayed 3");
    shows(&mut app, 120, 36, &["Try it", "● state → state  archive", "3 steps from the initial state break the rule. Seed 0xfc1365de0dbd668d."]);
    let replays = console.asked("/api/console/replay");
    assert_eq!(replays.len(), 1);
    assert!(replays[0].token);
    assert_eq!((replays[0].query("spec"), replays[0].query("property"), replays[0].query("seed")), (Some("notes"), Some("alwaysBounded"), Some(SEED)));
    assert_eq!(console.asked("/api/console/simulate").last().and_then(|request| request.query("history")), Some(THREE_ADDS));

    // Reloading asks for the same history again, not for the replay.
    let simulated = console.asked("/api/console/simulate").len();
    press(&mut app, 'r');
    settle(&mut app, &rx, |_| console.asked("/api/console/simulate").len() > simulated);
    drain(&mut app, &rx);
    assert_eq!(console.asked("/api/console/replay").len(), 1);
    assert_eq!(console.asked("/api/console/simulate").last().and_then(|request| request.query("history")), Some(THREE_ADDS));
    shows(&mut app, 120, 36, &["break the rule.", "1 invariant fails: alwaysBounded."]);

    // Once the same steps hold the property, as after the rule is fixed, the claim goes.
    console.answer("/api/console/simulate", 200, stepped(3));
    press(&mut app, 'r');
    wait_for(&mut app, &rx, "Every invariant checked holds.");
    assert!(!text(&mut app, 120, 36).contains("break the rule"), "{}", text(&mut app, 120, 36));

    // A console without the replay route starts from the initial state.
    console.forget("/api/console/simulate");
    console.answer("/api/console/replay", 404, r#"{"status":"error","message":"no such route"}"#);
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.route().param("replay"), None);
    wait_for(&mut app, &rx, "Broke on a simulated run.");
    key(&mut app, KeyCode::Enter);
    wait_for(&mut app, &rx, "Replay needs a newer console");
    wait_for(&mut app, &rx, "Initial state");
    shows(&mut app, 120, 36, &["restart it from an up-to-date checkout.", "0xfc1365de0dbd668d."]);

    // Any other failure offers to try again.
    console.answer("/api/console/replay", 500, r#"{"status":"error","message":"Quint ran out of time."}"#);
    key(&mut app, KeyCode::Esc);
    wait_for(&mut app, &rx, "Broke on a simulated run.");
    key(&mut app, KeyCode::Enter);
    wait_for(&mut app, &rx, "Quint ran out of time.");
    drain(&mut app, &rx);
    down_to(&mut app, "Enter try again");
    let before = console.asked("/api/console/replay").len();
    console.forget("/api/console/replay");
    console.answer("/api/console/simulate", 200, broken_run());
    key(&mut app, KeyCode::Enter);
    wait_for(&mut app, &rx, "Quint replayed 3");
    assert_eq!(console.asked("/api/console/replay").len(), before + 1);
    shows(&mut app, 120, 36, &["break the rule."]);

    // Steps the changed spec refuses take the claim with them too.
    let refused: Value = fixture("simulate-refused.json");
    console.answer("/api/console/simulate", 400, refused.to_string());
    press(&mut app, 'r');
    wait_for(&mut app, &rx, "is not one of the events offered");
    assert!(!text(&mut app, 120, 36).contains("break the rule"), "{}", text(&mut app, 120, 36));

    // An old address of a rule that holds now has nothing to replay.
    console.forget("/api/console/simulate");
    app.navigate(Route::new(ViewId::Spec).with("spec", "spec/notes/index.md").with("tab", "rules").with("rule", ADD_RULE).with("replay", "0x1"));
    wait_for(&mut app, &rx, "This rule is not broken on the last check, so there is nothing to replay.");
    wait_for(&mut app, &rx, "Initial state");
    assert_eq!(console.asked("/api/console/replay").len(), before + 1);
    assert!(console.writes().is_empty(), "{:?}", console.writes());
}

#[test]
fn review_shows_each_change_with_its_diff_and_signs_off_only_after_a_yes() {
    let console = FakeConsole::start();
    let (mut app, rx) = connected(&console);
    press(&mut app, '2');
    wait_for(&mut app, &rx, "Keep notes on this machine");
    press(&mut app, 'v');
    wait_for(&mut app, &rx, "There is no spec/lock.json yet, so nothing has been signed off: all of it is new.");
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["← Notes", "Review 9 changes", "No spec/lock.json yet: the first sign-off creates it.", "▶ Sign off", "! new Title, introduction and links", "▸ Changes since sign-off · 0 removed, 5 added"]);
    }
    assert!(footer(&mut app, 120, 36).starts_with("Enter sign off · S sign off"), "{}", footer(&mut app, 120, 36));
    // Enter on a section shows its diff.
    key(&mut app, KeyCode::Down);
    key(&mut app, KeyCode::Enter);
    shows(&mut app, 120, 36, &["▾ Changes since sign-off · 0 removed, 5 added", "- signed off  + now", "+ # Notes"]);

    // S asks first, with Cancel focused: Enter alone writes nothing.
    press(&mut app, 'S');
    assert_eq!(app.overlay_name(), Some("confirm"));
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["Sign off every pending change?", "This is a person's", "! new  spec/notes/index.md: @document is new", "Cancel", "Sign off"]);
    }
    shows(&mut app, 120, 36, &["spec/lock.json in demo-notes"]);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), None);
    assert!(console.writes().is_empty(), "{:?}", console.writes());

    // A yes signs off once, and the repository is read again.
    let specs = console.asked("/api/console/specs").len();
    press(&mut app, 'S');
    press(&mut app, 'y');
    // The toast wraps its last words onto a second row.
    wait_for(&mut app, &rx, "Signed off: spec/lock.json records the");
    settle(&mut app, &rx, |_| console.asked("/api/console/specs").len() > specs);
    drain(&mut app, &rx);
    let writes = console.writes();
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0].path(), "/api/action/spec-accept");
    assert!(writes[0].token);
    assert_eq!(writes[0].json(), json!({"repo": "demo-notes", "allowUnproved": false, "confirm": true}));
}

#[test]
fn with_no_lock_and_nothing_waiting_there_is_nothing_to_sign_off() {
    let console = FakeConsole::start();
    let mut nothing: Value = fixture("specs-self.json");
    nothing["review"] = json!({"lockPresent": false, "findings": []});
    console.answer("/api/console/specs", 200, nothing.to_string());
    let (mut app, rx) = connected(&console);
    app.navigate(Route::parse("#/spec?do=signoff"));
    wait_for(&mut app, &rx, "Nothing to sign off yet.");
    drain(&mut app, &rx);
    assert_eq!(app.overlay_name(), None);
    assert_eq!((app.route().param("view"), app.route().param("do")), (Some("review"), None));
    for (width, height) in SIZES {
        let all = shows(&mut app, width, height, &["Nothing to sign off yet.", "Sign off", "In a terminal:"]);
        assert!(!all.contains("▶ Sign off") && !all.contains("first sign-off") && !all.contains("signed-off fingerprint"), "{all}");
    }
    let foot = footer(&mut app, 120, 36);
    assert!(!foot.contains("sign off"), "{foot}");

    // S asks nothing, on Review or from a tab.
    press(&mut app, 'S');
    assert_eq!(app.overlay_name(), None);
    key(&mut app, KeyCode::Esc);
    press(&mut app, '2');
    drain(&mut app, &rx);
    press(&mut app, 'S');
    assert_eq!(app.overlay_name(), None);
    shows(&mut app, 120, 36, &["Nothing waits for sign-off."]);
    assert!(console.writes().is_empty(), "{:?}", console.writes());
}

#[test]
fn a_sign_off_link_asks_once_and_a_refusal_says_why() {
    let console = FakeConsole::start();
    let (mut app, rx) = connected(&console);
    app.navigate(Route::parse("#/spec?do=signoff"));
    wait_for(&mut app, &rx, "Sign off every pending change?");
    assert_eq!((app.route().param("view"), app.route().param("do")), (Some("review"), None));
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), None);
    // Reading again does not ask again.
    press(&mut app, 'r');
    drain(&mut app, &rx);
    assert_eq!(app.overlay_name(), None);
    assert!(console.writes().is_empty(), "{:?}", console.writes());

    // From a tab, S opens Review and asks; a stage that fails refuses the sign-off.
    key(&mut app, KeyCode::Esc);
    press(&mut app, '2');
    wait_for(&mut app, &rx, "Keep notes on this machine");
    let refused: Value = fixture("spec-accept-refused.json");
    console.answer("/api/action/spec-accept", 409, refused.to_string());
    press(&mut app, 'S');
    wait_for(&mut app, &rx, "Sign off every pending change?");
    assert_eq!(app.route().param("view"), Some("review"));
    press(&mut app, 'y');
    wait_for(&mut app, &rx, "Sign-off refused: a check stage fails");
    assert_eq!(console.writes().len(), 1);
}
