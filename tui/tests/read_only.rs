//! A repository the console cannot write into, as the Hub image's own copy of this store or one
//! bound read-only: nothing offers a new spec, a sign-off or a skill link there, each place says
//! why, and nothing is written. As the web console treats it.

mod common;

use std::sync::mpsc::Receiver;

use agent_atlas_tui::api::SpecsPayload;
use agent_atlas_tui::app::{App, Msg, Route, ShellMsg, ViewId};
use agent_atlas_tui::status::{RepoStatus, SetupStatus};
use common::*;
use ratatui::crossterm::event::KeyCode;
use serde_json::{json, Value};

const REASON: &str = "This repository is read-only to CI Agent Sync, so nothing in it can be written or signed off here.";
const TOP_SHUT: &str = "The top folder of this repository takes no writes, so skills cannot be linked into it.";
const LINK_TITLE: &str = "Link skills into this repository?";

/// demo-notes as the server says it for a checkout it cannot write into: changes wait, and none
/// can be signed off.
fn held() -> Value {
    let mut status: Value = shared("status-demo-notes.json");
    status["read_only"] = json!(REASON);
    status["state"] = json!("all-green");
    status["next"] = json!({"id": "done", "label": "No failures", "detail": "Read-only here: 9 changes cannot be signed off and 1 note cannot be resolved.", "route": "#/home?details=check"});
    status["steps"][2] = json!({"id": "signoff", "label": "Sign off", "state": "todo", "detail": "9 changes waiting · read-only here"});
    status
}

/// The link plan with its refusal: it still lists what a link would do.
fn refused_plan(reason: &str) -> String {
    let mut plan: Value = fixture("link-plan.json");
    plan["read_only"] = json!(reason);
    plan.to_string()
}

/// An app on a console where demo-notes takes no writes.
fn read_only() -> (FakeConsole, App, Receiver<Msg>) {
    let console = FakeConsole::start();
    console.answer("/api/console/status", 200, held().to_string());
    console.answer("/api/console/link-plan", 200, refused_plan(REASON));
    let (app, rx) = connected_until(&console, "▶ No failures");
    (console, app, rx)
}

/// The palette's entries that ask before they write, as its rows on a tall screen.
fn asking(app: &mut App) -> Vec<String> {
    ctrl(app, 'k');
    typed(app, "asks first");
    let rows: Vec<String> = screen(app, 120, 36).into_iter().filter(|row| row.contains("Asks first")).collect();
    key(app, KeyCode::Esc);
    assert!(rows.iter().any(|row| row.contains("Run check")), "{rows:?}");
    rows
}

fn offers(rows: &[String], title: &str) -> bool {
    rows.iter().any(|row| row.contains(title))
}

/// The screen right of the left column says `wanted`, wrapped or not.
fn says(app: &mut App, width: u16, height: u16, wanted: &str) {
    let said = main_text(app, width, height);
    assert!(said.contains(wanted), "{wanted:?} at {width}x{height}\n{}", text(app, width, height));
}

#[test]
fn the_palette_and_home_offer_no_write_into_a_read_only_repository() {
    // The control: a writable repository is offered each of these.
    let console = FakeConsole::start();
    let (mut writable, _rx) = connected(&console);
    let rows = asking(&mut writable);
    assert!(["New spec", "Sign off", "Link skills"].iter().all(|title| offers(&rows, title)), "{rows:?}");

    let (console, mut app, rx) = read_only();
    let rows = asking(&mut app);
    assert!(!["New spec", "Sign off", "Link skills"].iter().any(|title| offers(&rows, title)), "{rows:?}");
    ctrl(&mut app, 'k');
    typed(&mut app, "review 9");
    let all = shows(&mut app, 120, 36, &["Review 9 changes", "Read each change"]);
    assert!(!all.contains("then sign off"), "{all}");
    key(&mut app, KeyCode::Esc);
    for (width, height) in SIZES {
        says(&mut app, width, height, REASON);
    }
    // A link that asks for a new spec says why instead.
    app.navigate(Route::parse("#/home?do=new-spec"));
    assert_eq!(app.overlay_name(), None);
    shows(&mut app, 120, 36, &["nothing in it can be written"]);
    drain(&mut app, &rx);
    assert!(console.writes().is_empty(), "{:?}", console.writes());
}

#[test]
fn a_read_only_review_takes_no_sign_off_and_says_why() {
    let (console, mut app, rx) = read_only();
    app.navigate(Route::parse("#/spec?view=review"));
    wait_for(&mut app, &rx, "No spec/lock.json yet.");
    for (width, height) in SIZES {
        says(&mut app, width, height, REASON);
        let all = shows(&mut app, width, height, &["Sign off"]);
        assert!(!all.contains("▶ Sign off") && !all.contains("first sign-off"), "{all}");
    }
    let foot = footer(&mut app, 120, 36);
    assert!(!foot.contains("sign off"), "{foot}");
    press(&mut app, '?');
    key(&mut app, KeyCode::End);
    let help = text(&mut app, 120, 200);
    assert!(help.contains("review") && !help.contains("sign off (asks first)"), "{help}");
    key(&mut app, KeyCode::Esc);
    // S asks nothing, on Review or from a tab, and a link that asks only opens the review.
    press(&mut app, 'S');
    assert_eq!(app.overlay_name(), None);
    app.navigate(Route::parse("#/spec?tab=rules"));
    wait_for(&mut app, &rx, "Keep notes on this machine");
    press(&mut app, 'S');
    assert_eq!((app.overlay_name(), app.route().param("view")), (None, None));
    shows(&mut app, 120, 36, &["nothing in it can be written"]);
    app.navigate(Route::parse("#/spec?do=signoff"));
    drain(&mut app, &rx);
    assert_eq!((app.overlay_name(), app.route().param("view")), (None, Some("review")));
    assert!(console.writes().is_empty(), "{:?}", console.writes());
}

#[test]
fn a_read_only_repository_without_specs_is_offered_no_new_one() {
    let (mut app, _rx) = ready_app();
    press(&mut app, 'w');
    key(&mut app, KeyCode::Up);
    key(&mut app, KeyCode::Up);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.store.repo, "self");
    let mut status: Value = shared("status-self.json");
    status["read_only"] = json!(REASON);
    shell(&mut app, ShellMsg::Specs { repo: "self".into(), serial: 0, result: Ok(fixture::<SpecsPayload>("specs-self.json")) });
    shell(&mut app, ShellMsg::Status { repo: "self".into(), serial: 0, result: Ok(serde_json::from_value::<RepoStatus>(status).expect("status")) });
    shell(&mut app, ShellMsg::Setup { repo: "self".into(), serial: 0, result: Ok(shared::<SetupStatus>("setup-self.json")) });
    for (width, height) in SIZES {
        says(&mut app, width, height, REASON);
        let all = text(&mut app, width, height);
        assert!(!all.contains("New spec"), "{all}");
    }
    shows(&mut app, 120, 36, &["Open coverage"]);
    // Past the last link there is nothing more to choose.
    for _ in 0..4 {
        key(&mut app, KeyCode::Down);
    }
    assert!(!footer(&mut app, 120, 36).contains("new spec"));
    key(&mut app, KeyCode::Enter);
    assert_ne!(app.overlay_name(), Some("prompt"));
    app.navigate(Route::new(ViewId::Spec).with("tab", "rules"));
    for (width, height) in SIZES {
        says(&mut app, width, height, REASON);
        let all = shows(&mut app, width, height, &["No literate specs yet"]);
        assert!(!all.contains("New spec") && !all.contains("A spec holds"), "{all}");
    }
    let foot = footer(&mut app, 120, 36);
    assert!(!foot.contains("new spec"), "{foot}");
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), None);
}

/// Open demo-notes' agents section, and try every way to ask for a link.
fn asks_for_no_link(console: &FakeConsole, app: &mut App, rx: &Receiver<Msg>, reason: &str) {
    app.navigate(Route::parse("#/setup?section=agents"));
    wait_for(app, rx, "link to this store's skills/spec-first");
    for (width, height) in [(80, 60), (120, 60)] {
        says(app, width, height, reason);
        let all = shows(app, width, height, &["[ Link skills ]"]);
        assert!(!all.contains("▶ [ Link skills ]"), "{all}");
    }
    let foot = footer(app, 120, 36);
    assert!(!foot.contains("link skills"), "{foot}");
    // Enter chooses a tick, never the button, and a click on the button does nothing.
    key(app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), None);
    let rows = screen(app, 120, 60);
    let (column, row) = find(&rows, "[ Link skills ]");
    click(app, column + 3, row);
    assert_eq!(app.overlay_name(), None);
    press(app, 'l');
    drain(app, rx);
    assert_eq!(app.overlay_name(), None);
    app.navigate(Route::parse("#/setup?section=agents&do=link"));
    drain(app, rx);
    assert_eq!(app.overlay_name(), None);
    let all = text(app, 120, 60);
    assert!(!all.contains(LINK_TITLE) && !all.contains("Nothing to link"), "{all}");
    assert!(console.writes().is_empty(), "{:?}", console.writes());
}

#[test]
fn a_read_only_repository_takes_no_skill_link() {
    let (console, mut app, rx) = read_only();
    app.navigate(Route::new(ViewId::Setup));
    let foot = footer(&mut app, 120, 36);
    assert!(foot.contains("check tools again") && !foot.contains("link skills"), "{foot}");
    press(&mut app, '?');
    key(&mut app, KeyCode::End);
    let help = text(&mut app, 120, 200);
    assert!(help.contains("check tools again") && !help.contains("link skills"), "{help}");
    key(&mut app, KeyCode::Esc);
    asks_for_no_link(&console, &mut app, &rx, REASON);
}

#[test]
fn with_only_the_top_folder_shut_the_plan_refuses_the_link() {
    let console = FakeConsole::start();
    console.answer("/api/console/link-plan", 200, refused_plan(TOP_SHUT));
    let (mut app, rx) = connected(&console);
    asks_for_no_link(&console, &mut app, &rx, TOP_SHUT);
    // The rest of the repository takes writes.
    let rows = asking(&mut app);
    assert!(offers(&rows, "New spec") && offers(&rows, "Sign off"), "{rows:?}");
}
