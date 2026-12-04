//! No write is agreed to unseen: keys that arrive before a dialog is drawn, and a terminal
//! too small to draw one. And quitting asks before it loses edits or stops a running check.
//! The app is fed its keys one by one, with a frame only where a test draws one.

mod common;

use agent_atlas_tui::app::{App, Msg, Route};
use common::*;
use ratatui::crossterm::event::{Event, KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};

fn event(code: KeyCode) -> Event {
    Event::Key(KeyEvent::from(code))
}

/// A key as it arrives, with no frame drawn since the one before.
fn unseen(app: &mut App, code: KeyCode) {
    app.update(Msg::Input(event(code)));
}

#[test]
fn keys_that_arrive_before_a_dialog_is_drawn_cannot_say_yes() {
    let console = FakeConsole::start();
    let (mut app, rx) = connected(&console);
    // `c`, then a yes, a move to the confirm button and Enter, all waiting at once.
    app.update(Msg::Inputs(vec![event(KeyCode::Char('c')), event(KeyCode::Char('y')), event(KeyCode::Tab), event(KeyCode::Enter)]));
    assert_eq!(app.overlay_name(), Some("confirm"));
    assert!(app.store.jobs.is_empty(), "nothing was started");
    // Drawn, with Cancel still focused: Enter cancels.
    shows(&mut app, 80, 24, &["Run the check?"]);
    unseen(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), None);
    assert!(app.store.jobs.is_empty());
    // Asked again and drawn, `y` says yes.
    unseen(&mut app, KeyCode::Char('c'));
    unseen(&mut app, KeyCode::Char('y'));
    assert_eq!(app.overlay_name(), Some("confirm"));
    shows(&mut app, 80, 24, &["Run the check?"]);
    unseen(&mut app, KeyCode::Char('y'));
    settle(&mut app, &rx, |_| !console.writes().is_empty());
    assert_eq!(console.writes()[0].path(), "/api/action/spec-check");
}

#[test]
fn a_terminal_too_small_for_the_screens_only_quits() {
    let console = FakeConsole::start();
    let (mut app, _rx) = connected(&console);
    shows(&mut app, 39, 20, &["at least 40 columns", "q quits."]);
    for code in [KeyCode::Char('c'), KeyCode::Char('y'), KeyCode::Char('2'), KeyCode::Char('w'), KeyCode::Char('/')] {
        unseen(&mut app, code);
        text(&mut app, 39, 20);
    }
    app.update(Msg::Input(Event::Mouse(MouseEvent { kind: MouseEventKind::Down(MouseButton::Left), column: 1, row: 1, modifiers: KeyModifiers::NONE })));
    assert_eq!((app.overlay_name(), app.route().to_string().as_str()), (None, "home"));
    // A dialog that was on screen is not answered once the window shrinks, even before a frame.
    app.update(Msg::Input(Event::Resize(80, 24)));
    unseen(&mut app, KeyCode::Char('c'));
    shows(&mut app, 80, 24, &["Run the check?"]);
    app.update(Msg::Input(Event::Resize(80, 11)));
    unseen(&mut app, KeyCode::Char('y'));
    assert_eq!(app.overlay_name(), Some("confirm"));
    assert!(app.store.jobs.is_empty());
    // With nothing unsaved, `q` quits at once, dialog or not.
    unseen(&mut app, KeyCode::Char('q'));
    assert!(app.should_quit());
}

#[test]
fn quitting_a_too_small_terminal_asks_in_its_notice_before_discarding() {
    let console = FakeConsole::start();
    let (mut app, rx) = connected(&console);
    press(&mut app, '2');
    wait_for(&mut app, &rx, "Keep notes on this machine");
    press(&mut app, 'e');
    wait_for(&mut app, &rx, "line endings kept");
    typed(&mut app, "zz");
    shows(&mut app, 39, 20, &["q quits; it asks about unsaved edits."]);
    // `q` asks there, and no yes counts until the question is on screen.
    unseen(&mut app, KeyCode::Char('q'));
    unseen(&mut app, KeyCode::Char('y'));
    assert!(!app.should_quit() && app.overlay_name().is_none());
    // Too short to hold the question: still no yes.
    text(&mut app, 20, 2);
    unseen(&mut app, KeyCode::Char('y'));
    assert!(!app.should_quit());
    shows(&mut app, 39, 20, &["Unsaved edits would be lost.", "y quits and discards them; n stays."]);
    unseen(&mut app, KeyCode::Char('n'));
    shows(&mut app, 39, 20, &["q quits; it asks about unsaved edits."]);
    unseen(&mut app, KeyCode::Char('y'));
    assert!(!app.should_quit());
    // The draft is as it was.
    shows(&mut app, 120, 36, &["zz", "unsaved changes"]);
    unseen(&mut app, KeyCode::Char('q'));
    assert!(app.overlay_name().is_none(), "a draft is being typed: q is typed, not heard");
    shows(&mut app, 39, 20, &["q quits; it asks about unsaved edits."]);
    unseen(&mut app, KeyCode::Char('q'));
    text(&mut app, 39, 20);
    unseen(&mut app, KeyCode::Char('y'));
    assert!(app.should_quit());
}

#[test]
fn quitting_while_this_apps_console_checks_asks_first() {
    let console = FakeConsole::start();
    console.hold("/api/action/spec-check");
    let (mut app, rx) = connected(&console);
    // As when this app started the console itself.
    app.store.own_console = true;
    press(&mut app, 'c');
    press(&mut app, 'y');
    press(&mut app, 'q');
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["Quit and stop the check?", "The check in demo-notes is still running.", "Quit and stop"]);
    }
    unseen(&mut app, KeyCode::Char('n'));
    assert!(!app.should_quit() && app.overlay_name().is_none());
    // Below the smallest size the notice asks.
    shows(&mut app, 39, 20, &["q quits; it asks about the check."]);
    unseen(&mut app, KeyCode::Char('q'));
    unseen(&mut app, KeyCode::Char('y'));
    assert!(!app.should_quit());
    shows(&mut app, 39, 20, &["Quitting stops the check.", "y quits; n stays."]);
    unseen(&mut app, KeyCode::Char('n'));

    // With edits too, one question covers both.
    app.update(Msg::Input(Event::Resize(120, 36)));
    press(&mut app, '2');
    wait_for(&mut app, &rx, "Keep notes on this machine");
    press(&mut app, 'e');
    wait_for(&mut app, &rx, "line endings kept");
    typed(&mut app, "zz");
    ctrl(&mut app, 'c');
    shows(&mut app, 120, 36, &["Quit with unsaved edits?", "rule edits: demo-notes", "The check in demo-notes is still running.", "Quit and discard"]);
    unseen(&mut app, KeyCode::Char('n'));
    shows(&mut app, 39, 20, &["q quits; it asks first."]);
    unseen(&mut app, KeyCode::Char('q'));
    shows(&mut app, 39, 20, &["Quitting stops the check.", "Unsaved edits would be lost.", "y quits and discards them; n stays."]);
    unseen(&mut app, KeyCode::Char('y'));
    assert!(app.should_quit());

    // A sign-off reruns the check, and quitting would stop it before anything is signed off.
    console.hold("/api/action/spec-accept");
    let (mut app, rx) = connected(&console);
    app.store.own_console = true;
    app.navigate(Route::parse("#/spec?do=signoff"));
    wait_for(&mut app, &rx, "Sign off every pending change?");
    press(&mut app, 'y');
    press(&mut app, 'q');
    shows(&mut app, 120, 36, &["Quit and stop the sign-off?", "nothing is signed off"]);
    press(&mut app, 'y');
    assert!(app.should_quit());

    // An attached console goes on without this app, and so does its check.
    let (mut app, _rx) = connected(&console);
    press(&mut app, 'c');
    press(&mut app, 'y');
    press(&mut app, 'q');
    assert!(app.should_quit());
}
