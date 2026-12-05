//! A console that restarts while the terminal console is attached to it: it has a new page
//! token and refuses writes sent with the old one.

mod common;

use std::sync::mpsc::Receiver;

use agent_atlas_tui::app::{App, Msg, ViewId};
use agent_atlas_tui::live::{LiveEvent, LiveState};
use common::*;

/// The live stream drops, comes back and says it is ready.
fn reconnect(app: &mut App) {
    for event in [LiveEvent::State(LiveState::Offline), LiveEvent::State(LiveState::Live), LiveEvent::Ready(Vec::new())] {
        app.update(Msg::Live(Box::new(event)));
    }
}

/// Connected, the stream ready once, so that the next time is a reconnect.
fn attached(console: &FakeConsole) -> (App, Receiver<Msg>) {
    let (mut app, rx) = connected(console);
    app.update(Msg::Live(Box::new(LiveEvent::Ready(Vec::new()))));
    (app, rx)
}

/// An unsaved edit of the first rule of demo-notes' spec.
fn edit_a_rule(app: &mut App, rx: &Receiver<Msg>) {
    press(app, '2');
    wait_for(app, rx, "Keep notes on this machine");
    press(app, 'e');
    wait_for(app, rx, "line endings kept");
    typed(app, "zz");
}

/// The same workspace seen from other folders.
fn elsewhere() -> String {
    include_str!("../../src/fixtures/status/repos-dots.json").replace("~/devel/ci", "~/elsewhere")
}

#[test]
fn once_the_stream_is_back_writes_carry_the_new_token_and_drafts_are_kept() {
    let console = FakeConsole::start();
    let (mut app, rx) = attached(&console);
    edit_a_rule(&mut app, &rx);
    ctrl(&mut app, 's');
    shows(&mut app, 120, 36, &["Save this rule?"]);
    console.restart();
    reconnect(&mut app);
    // The question was about the console before: it is dropped, to be asked again.
    wait_for(&mut app, &rx, "The console restarted. Ask again.");
    assert_eq!(app.overlay_name(), None);
    shows(&mut app, 120, 36, &["zz", "unsaved changes"]);
    ctrl(&mut app, 's');
    press(&mut app, 'y');
    settle(&mut app, &rx, |_| !console.writes().is_empty());
    drain(&mut app, &rx);
    let writes = console.writes();
    assert_eq!(writes.len(), 1);
    assert!(writes[0].token, "sent with the new token");
}

#[test]
fn a_write_the_restarted_console_refuses_says_so_and_is_not_sent_again() {
    let console = FakeConsole::start();
    let (mut app, rx) = connected(&console);
    console.restart();
    press(&mut app, 'c');
    press(&mut app, 'y');
    wait_for(&mut app, &rx, "The console restarted. Try again.");
    wait_for(&mut app, &rx, "Reconnected to the restarted console.");
    drain(&mut app, &rx);
    assert_eq!(console.writes().len(), 1, "not sent again");
    assert!(!console.writes()[0].token);
    press(&mut app, 'c');
    press(&mut app, 'y');
    settle(&mut app, &rx, |_| console.writes().len() == 2);
    assert!(console.writes()[1].token);
}

#[test]
fn try_it_reads_the_new_token_after_a_refusal() {
    let console = FakeConsole::start();
    let (mut app, rx) = connected(&console);
    press(&mut app, '2');
    wait_for(&mut app, &rx, "Keep notes on this machine");
    console.restart();
    press(&mut app, 't');
    wait_for(&mut app, &rx, "The console restarted. Try again.");
    wait_for(&mut app, &rx, "Reconnected to the restarted console.");
    press(&mut app, 'r');
    wait_for(&mut app, &rx, "Quint evaluated the initial state in 0.3 s.");
    assert!(console.asked("/api/console/simulate").last().is_some_and(|request| request.token));
}

#[test]
fn another_workspace_is_taken_up_only_without_drafts() {
    let console = FakeConsole::start();
    let (mut app, rx) = attached(&console);
    press(&mut app, '3');
    console.restart();
    console.answer("/api/console/repos", 200, elsewhere());
    reconnect(&mut app);
    wait_for(&mut app, &rx, "The console now serves another workspace.");
    assert_eq!((app.route().view, app.store.workspace_root.as_str()), (ViewId::Home, "~/elsewhere"));

    // With unsaved text, which is kept by repository id, it is not: a save would go into
    // another folder.
    let console = FakeConsole::start();
    let (mut app, rx) = attached(&console);
    edit_a_rule(&mut app, &rx);
    console.restart();
    console.answer("/api/console/repos", 200, elsewhere());
    reconnect(&mut app);
    wait_for(&mut app, &rx, "Copy or discard your unsaved text");
    // The repository list read again, as for the left column's dots, changes nothing about that.
    app.update(Msg::Tick);
    settle(&mut app, &rx, |app| app.store.workspace_root == "~/elsewhere");
    reconnect(&mut app);
    drain(&mut app, &rx);
    ctrl(&mut app, 's');
    press(&mut app, 'y');
    wait_for(&mut app, &rx, "The console restarted. Try again.");
    drain(&mut app, &rx);
    assert!(console.writes().iter().all(|write| !write.token), "{:?}", console.writes());
    shows(&mut app, 120, 36, &["zz", "unsaved changes"]);
}
