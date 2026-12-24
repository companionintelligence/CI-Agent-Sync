//! Setup's writes: linking the store's skills into a repository asks first, and an address that
//! asks to link opens the question with Cancel focused, only when there is something to link.

mod common;

use std::sync::mpsc::Receiver;
use std::time::Duration;

use agent_atlas_tui::app::{App, Msg, Route, ViewId};
use agent_atlas_tui::store::JobStatus;
use common::*;
use ratatui::crossterm::event::KeyCode;
use serde_json::{json, Value};

const LINK_TITLE: &str = "Link skills into this repository?";
const PLAN: &str = "/api/console/link-plan";

/// The agents section of demo-notes, with its plan in.
fn agents(console: &FakeConsole) -> (App, Receiver<Msg>) {
    let (mut app, rx) = connected(console);
    app.navigate(Route::parse("#/setup?section=agents"));
    wait_for(&mut app, &rx, "link to this store's skills/spec-first");
    (app, rx)
}

/// A plan with nothing to write: every link in place.
fn present() -> String {
    let mut plan: Value = fixture("link-plan.json");
    for op in plan["ops"].as_array_mut().expect("ops") {
        op["status"] = json!("present");
        op["detail"] = json!("already linked");
    }
    plan.to_string()
}

#[test]
fn linking_shows_its_plan_and_writes_only_after_a_yes() {
    let console = FakeConsole::start();
    let (mut app, rx) = agents(&console);
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["[x] claude", "[x] codex", "[ ] gemini", "[ ] Claude guardrails", "▶ [ Link skills ]"]);
    }
    shows(&mut app, 120, 36, &["Connect your agents", "The plan below changes nothing until you link.", "One reviewed copy for every agent in demo-notes", "create", ".claude/skills/spec-first"]);
    assert_eq!(console.asked(PLAN).last().and_then(|request| request.query("agents")), Some("claude%2Ccodex"));
    // The ticks: Up and Space choose agents, and the plan follows them.
    key(&mut app, KeyCode::Up);
    press(&mut app, ' ');
    for _ in 0..3 {
        key(&mut app, KeyCode::Left);
    }
    press(&mut app, ' ');
    settle(&mut app, &rx, |_| console.asked(PLAN).iter().any(|request| request.query("guardrails") == Some("1") && request.query("agents") == Some("claude%2Ccodex%2Cgemini")));
    shows(&mut app, 120, 36, &["[x] gemini", "[x] Claude guardrails"]);
    // Enter on the button asks, with Cancel focused: a stray Enter writes nothing.
    for _ in 0..4 {
        key(&mut app, KeyCode::Right);
    }
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), Some("confirm"));
    shows(&mut app, 120, 36, &[LINK_TITLE, "Creates symlinks from demo-notes to this store's skills", ".agent-configs/managed.local.json", "demo-notes, for claude, codex, gemini, with Claude guardrails"]);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), None);
    assert!(console.writes().is_empty(), "{:?}", console.writes());
    // y says yes: one write, with what was ticked, and what it did stays on show.
    key(&mut app, KeyCode::Enter);
    press(&mut app, 'y');
    wait_for(&mut app, &rx, "What the link did:");
    shows(&mut app, 120, 36, &["Skills linked", "linked"]);
    let writes = console.writes();
    assert_eq!(writes.len(), 1, "{writes:?}");
    assert_eq!(writes[0].path(), "/api/action/skills-link");
    assert!(writes[0].token, "a write carries the page token");
    assert_eq!(writes[0].json(), json!({"repo": "demo-notes", "agents": ["claude", "codex", "gemini"], "guardrails": true, "confirm": true}));
    // The checklist and the repository's status are asked for again.
    settle(&mut app, &rx, |_| console.asked("/api/console/setup").len() > 1);
}

#[test]
fn a_link_that_keeps_paths_never_reads_as_simply_done() {
    let console = FakeConsole::start();
    let mut result: Value = fixture("skills-link.json");
    result["status"] = json!("warn");
    let ops = result["ops"].as_array_mut().expect("ops");
    ops.truncate(2);
    ops[0]["status"] = json!("kept");
    ops[1]["status"] = json!("present");
    console.answer("/api/action/skills-link", 200, result.to_string());
    let (mut app, rx) = agents(&console);
    key(&mut app, KeyCode::Enter);
    press(&mut app, 'y');
    wait_for(&mut app, &rx, "Nothing new was linked: 1 path kept as it is");
}

#[test]
fn a_link_that_asks_opens_the_question_only_when_something_would_be_written() {
    let console = FakeConsole::start();
    let (mut app, rx) = connected(&console);
    app.navigate(Route::parse("#/setup?section=agents&do=link"));
    settle(&mut app, &rx, |app| app.overlay_name() == Some("confirm"));
    shows(&mut app, 80, 24, &[LINK_TITLE]);
    assert_eq!(app.route().param("do"), None);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), None);
    assert!(console.writes().is_empty());
    // The same address again, from the screen it already shows.
    app.navigate(Route::parse("#/setup?section=agents&do=link"));
    assert_eq!(app.overlay_name(), Some("confirm"));
    key(&mut app, KeyCode::Esc);
    // With every link in place, l only opens the section and says so.
    console.answer(PLAN, 200, present());
    app.navigate(Route::new(ViewId::Setup));
    press(&mut app, 'l');
    wait_for(&mut app, &rx, "Nothing to link");
    assert_eq!(app.overlay_name(), None);
    assert!(console.writes().is_empty());
    // Leaving before the plan arrives drops the question.
    console.forget(PLAN);
    app.navigate(Route::new(ViewId::Setup));
    let asked = console.asked(PLAN).len();
    press(&mut app, 'l');
    app.navigate(Route::new(ViewId::Home));
    // Take messages up to the plan's own answer.
    loop {
        let message = rx.recv_timeout(Duration::from_secs(30)).expect("the plan");
        let plan = format!("{message:?}") == "View(Setup)";
        app.update(message);
        if plan {
            break;
        }
    }
    assert_eq!(console.asked(PLAN).len(), asked + 1);
    assert_eq!(app.overlay_name(), None, "{}", text(&mut app, 120, 36));
}

#[test]
fn a_plan_the_server_refuses_is_shown_and_nothing_is_asked_for_no_agents() {
    let console = FakeConsole::start();
    let (mut app, rx) = agents(&console);
    console.answer(PLAN, 400, std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/link-plan-error.json")).expect("fixture"));
    // Untick claude and codex.
    for _ in 0..6 {
        key(&mut app, KeyCode::Up);
    }
    press(&mut app, ' ');
    key(&mut app, KeyCode::Right);
    press(&mut app, ' ');
    wait_for(&mut app, &rx, "Choose the agents to link");
    for _ in 0..6 {
        key(&mut app, KeyCode::Down);
    }
    key(&mut app, KeyCode::Enter);
    shows(&mut app, 120, 36, &["Tick at least one agent to link."]);
    assert_eq!(app.overlay_name(), None);
    assert!(console.writes().is_empty());
}

/// Preview backup lists each file of the plan and whether a backup would copy or skip it,
/// with a count.
#[test]
fn preview_backup_lists_the_files_of_the_plan() {
    let console = FakeConsole::start();
    let mut plan: Value = fixture("check-backup-plan.json");
    plan["data"]["sources"][1]["status"] = json!("skip");
    console.answer("/api/check/backup-plan", 200, plan.to_string());
    let (mut app, rx) = connected(&console);
    app.navigate(Route::parse("#/setup?section=operate"));
    key(&mut app, KeyCode::Down);
    key(&mut app, KeyCode::Down);
    key(&mut app, KeyCode::Enter);
    wait_for(&mut app, &rx, "6 files in the plan: 5 to copy, 1 skipped");
    shows(&mut app, 120, 60, &["copy  hermes/config.yaml", "skip  openclaw/openclaw.json", "copy  claude/settings.json", "copy  claude-desktop/mcp-servers.json"]);
    screen(&mut app, 80, 24);
    key(&mut app, KeyCode::PageDown);
    shows(&mut app, 80, 24, &["6 files in the plan: 5 to copy, 1 skipped", "copy  hermes/config.yaml", "skip  openclaw/openclaw.json"]);
}


/// A file the plan could not read is counted on its own, and the check is a warning.
#[test]
fn preview_backup_counts_files_it_could_not_read() {
    let console = FakeConsole::start();
    let mut plan: Value = fixture("check-backup-plan.json");
    plan["data"]["sources"][1]["status"] = json!("error");
    console.answer("/api/check/backup-plan", 200, plan.to_string());
    let (mut app, rx) = connected(&console);
    app.navigate(Route::parse("#/setup?section=operate"));
    key(&mut app, KeyCode::Down);
    key(&mut app, KeyCode::Down);
    key(&mut app, KeyCode::Enter);
    wait_for(&mut app, &rx, "6 files in the plan: 5 to copy, 0 skipped, 1 could not be read");
    shows(&mut app, 120, 60, &["! warn", "error  openclaw/openclaw.json"]);
    assert!(app.store.jobs.iter().any(|job| job.status == JobStatus::Warn), "{:?}", app.store.jobs);
}

/// A partial backup is written, and shown and logged as a warning, not a success.
#[test]
fn a_partial_backup_is_a_warning() {
    let console = FakeConsole::start();
    let mut result: Value = fixture("backup.json");
    result["status"] = json!("partial");
    result["message"] = json!("Created a partial backup.");
    console.answer("/api/action/backup", 200, result.to_string());
    let (mut app, rx) = connected(&console);
    app.navigate(Route::parse("#/setup?section=operate"));
    key(&mut app, KeyCode::Down);
    key(&mut app, KeyCode::Enter);
    shows(&mut app, 80, 24, &["Create redacted backup", "Agent Sync user state directory"]);
    press(&mut app, 'y');
    wait_for(&mut app, &rx, "! partial");
    assert!(app.store.jobs.iter().any(|job| job.status == JobStatus::Warn), "{:?}", app.store.jobs);
}
