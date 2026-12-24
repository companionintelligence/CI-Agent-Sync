//! The console drawn with ratatui's TestBackend at 80x24 and 120x36, from the shared status
//! fixtures (src/fixtures/status/) and the API fixtures (tests/fixtures/): the chrome, Home,
//! every Setup section, New app, the overlays, the left column, keys and clicks, and the
//! starting and error screens. Mostly no console runs: the app gets the fixtures as if its
//! background requests had answered. The test of the last keys talks to the fake console.

mod common;

use agent_atlas_tui::api::{Repo, Repos};
use agent_atlas_tui::app::{App, Failure, Focus, Msg, Route, ShellMsg, ViewId};
use agent_atlas_tui::live::{CheckEvent, LiveEvent};
use agent_atlas_tui::store::JobStatus;
use agent_atlas_tui::ui::repo_order;
use common::*;
use ratatui::backend::{Backend, TestBackend};
use ratatui::buffer::Cell;
use ratatui::crossterm::event::KeyCode;
use ratatui::style::Color;
use ratatui::Terminal;
use serde_json::json;

#[test]
fn draws_the_chrome_at_both_sizes() {
    let (mut app, _rx) = ready_app();
    for (width, height) in SIZES {
        let rows = screen(&mut app, width, height);
        let all = rows.join("\n");
        assert!(rows[0].contains("CI Agent Sync › demo-notes") && rows[0].contains("● Live") && rows[0].contains("Activity"), "{width}x{height}\n{all}");
        for wanted in ["Repositories", "○ CI-Agent-Sync", "✗ demo-broken", "▌! demo-notes", "! Notes", "1 Home", "2 Spec", "3 Setup", "2 of 3", "4 New app"] {
            assert!(all.contains(wanted), "{wanted:?} at {width}x{height}\n{all}");
        }
        let foot = &rows[height as usize - 1];
        assert!(foot.contains("? help") && foot.contains("q quit"), "{width}x{height}: {foot}");
        // The old console's words are gone from the main path.
        for gone in ["10-stage", "Pipeline", "Overview", "BUILD", "VERIFY"] {
            assert!(!all.contains(gone), "{gone:?} at {width}x{height}\n{all}");
        }
    }
    // Narrower than 60 columns: no left column; `w` picks the repository.
    let narrow = text(&mut app, 59, 24);
    assert!(!narrow.contains("Repositories") && narrow.contains("Review 9 changes"), "{narrow}");
}

#[test]
fn home_shows_the_next_step() {
    let (mut app, _rx) = ready_app();
    shows(&mut app, 80, 24, &["✓ Write     1 spec, 6 rules", "✓ Check     6 of 6 rules hold", "● Sign off  9 changes waiting", "▶ Review 9 changes", "Read each change, then sign off.", "Rules     6 of 6 hold · 2 by definition", "Stories   2 of 2 tested", "Sign-off  9 changes waiting · Never signed off", "Notes     1 open on the prototype · 1 done", "4 passed · 1 warning"]);
    assert_eq!(footer(&mut app, 80, 24), "Enter review · c check · d details · / search · ? help · q quit");
    shows(&mut app, 120, 36, &["~/devel/ci/demo-notes", "✓ Write", "cd ~/devel/ci/demo-notes && agentctl review", "y copy", "spec/notes/index.md", "Last check", "d details"]);
    assert_eq!(footer(&mut app, 120, 36), "Enter review · c check · d details · y copy · / search · w repo · a activity · ? help · q quit");
    press(&mut app, 'y');
    assert_eq!(app.take_clipboard(), vec!["cd ~/devel/ci/demo-notes && agentctl review".to_string()]);
}

#[test]
fn home_opens_the_check_details_the_review_and_a_spec() {
    let (mut app, _rx) = ready_app();
    press(&mut app, 'd');
    shows(&mut app, 120, 36, &["Check details", "4 passed · 1 warning · 5 skipped", "Model", "Sometimes", "d hide details"]);
    shows(&mut app, 80, 24, &["Check details", "Model"]);
    key(&mut app, KeyCode::Esc);
    let all = text(&mut app, 120, 36);
    assert!(!all.contains("Check details") && all.contains("d details"), "{all}");
    // Enter does the next step: here, the review.
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.route().view, ViewId::Spec);
    assert_eq!(app.route().param("view"), Some("review"));
    shows(&mut app, 120, 36, &["← Notes", "Review 9 changes", "No spec/lock.json yet: the first sign-off creates it."]);
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.route().view, ViewId::Home);
    // j moves to the specs; Enter opens one.
    press(&mut app, 'j');
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.route().view, ViewId::Spec);
    assert_eq!(app.route().param("spec"), Some("spec/notes/index.md"));
    assert!(screen(&mut app, 120, 36)[0].contains("› Notes"));
}

#[test]
fn home_asks_before_a_check_and_a_new_spec() {
    let (mut app, _rx) = app_with("status-never-checked.json");
    shows(&mut app, 80, 24, &["▶ Run check", "This repository has not been checked yet.", "6 rules, not checked yet", "Not checked yet"]);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), Some("confirm"));
    shows(&mut app, 80, 24, &["Run the check?", "Run check", "Cancel"]);

    let (mut app, _rx) = app_with("status-no-specs.json");
    shows(&mut app, 80, 24, &["▶ Write a spec", "No specs yet", "Or in a terminal:"]);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), Some("prompt"));
    shows(&mut app, 80, 24, &["New spec", "Spec area name", "never overwrites"]);
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.overlay_name(), None);
}

#[test]
fn without_a_registry_home_names_it_once_and_opens_coverage() {
    let (mut app, _rx) = app_with("status-no-registry.json");
    shows(&mut app, 80, 24, &["▶ Start the spec registry", "No specs yet", "Or in a terminal:"]);
    let main = main_text(&mut app, 120, 36);
    assert!(main.contains("▶ Start the spec registry") && main.contains("Or in a terminal:"), "{main}");
    assert_eq!(main.matches("agentctl spec init --apply").count(), 1, "{main}");
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), None);
    assert_eq!((app.route().view, app.route().param("tab")), (ViewId::Spec, Some("coverage")));
}

#[test]
fn a_running_check_offers_no_second_run() {
    let (mut app, _rx) = app_with("status-running.json");
    shows(&mut app, 80, 24, &["Checking…", "Started in a terminal."]);
    assert!(!footer(&mut app, 80, 24).starts_with("Enter"));
    press(&mut app, '/');
    typed(&mut app, "run check");
    let all = text(&mut app, 120, 36);
    assert!(!all.contains("Asks first"), "{all}");
}

#[test]
fn the_check_asks_first_and_says_what_it_writes() {
    let (mut app, _rx) = ready_app();
    press(&mut app, 'c');
    assert_eq!(app.overlay_name(), Some("confirm"));
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["Run the check?", "No test is run.", "Writes", "run log", "Run check", "Cancel"]);
    }
    // Enter on the focused Cancel closes it; nothing ran.
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), None);
    assert!(app.store.jobs.is_empty());
    press(&mut app, 'c');
    press(&mut app, 'n');
    assert_eq!(app.overlay_name(), None);
    // A click on Cancel closes it too.
    press(&mut app, 'c');
    let rows = screen(&mut app, 120, 36);
    let (column, row) = find(&rows, " Cancel ");
    click(&mut app, column + 2, row);
    assert_eq!(app.overlay_name(), None);
    assert!(app.store.jobs.is_empty());
}

/// The backstop when something else wrote on the screen: the console only writes the cells it
/// changed, so a stray one stays until every cell is drawn again.
#[test]
fn ctrl_l_draws_every_cell_again() {
    let (mut app, _rx) = ready_app();
    let mut terminal = Terminal::new(TestBackend::new(80, 24)).expect("terminal");
    press(&mut app, 'c');
    app.paint(&mut terminal).expect("drawn");
    let clean = terminal.backend().buffer().clone();
    let stray = Cell::new("#");
    terminal.backend_mut().draw([(1u16, 1u16, &stray)].into_iter()).expect("written");
    app.paint(&mut terminal).expect("drawn");
    assert_ne!(terminal.backend().buffer(), &clean, "an unchanged cell is not written again on its own");
    ctrl(&mut app, 'l');
    assert_eq!(app.overlay_name(), Some("confirm"), "the question stays");
    app.paint(&mut terminal).expect("drawn");
    assert_eq!(terminal.backend().buffer(), &clean);
}

#[test]
fn help_lists_the_keys_and_where_the_console_runs() {
    let (mut app, _rx) = ready_app();
    press(&mut app, '?');
    assert_eq!(app.overlay_name(), Some("help"));
    shows(&mut app, 80, 24, &["Everywhere", "Home, Spec, Setup, New app"]);
    // The screen's own keys and the console's address follow; End goes there.
    key(&mut app, KeyCode::End);
    shows(&mut app, 120, 36, &["127.0.0.1:9", "Safety"]);
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.overlay_name(), None);
}

#[test]
fn the_palette_goes_does_and_copies() {
    let (mut app, _rx) = ready_app();
    press(&mut app, '/');
    assert_eq!(app.overlay_name(), Some("palette"));
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["Command palette", "Go to, do or copy…", "actions ask before they write", "Go to", "Check details", "Notes · spec/notes/index.md"]);
    }
    typed(&mut app, "install the verif");
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.overlay_name(), None);
    assert_eq!(app.route().view, ViewId::Setup);
    assert_eq!(app.route().param("section"), Some("tools"));

    // A Do entry runs the same handler as its key, which asks first.
    ctrl(&mut app, 'k');
    typed(&mut app, "create redacted backup");
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.route().param("section"), Some("operate"));
    assert_eq!(app.overlay_name(), Some("confirm"));
    shows(&mut app, 80, 24, &["Create redacted backup", "Agent Sync user state directory"]);
    key(&mut app, KeyCode::Esc);
    assert!(app.store.jobs.is_empty());

    // A command is copied, never run: the text goes to the clipboard queue and a toast.
    ctrl(&mut app, 'k');
    typed(&mut app, "agentctl doctor");
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.take_clipboard(), vec!["./bin/agentctl doctor --json".to_string()]);
    shows(&mut app, 120, 36, &["Copied: ./bin/agentctl doctor --json"]);

    // Quitting stops only a console this terminal started.
    for (own, words) in [(false, "The console keeps running"), (true, "Stops the console this terminal started")] {
        app.store.own_console = own;
        ctrl(&mut app, 'k');
        typed(&mut app, "quit");
        shows(&mut app, 120, 36, &[words]);
        key(&mut app, KeyCode::Esc);
    }
}

#[test]
fn this_consoles_own_check_and_a_refresh_load_again() {
    let console = FakeConsole::start();
    let (mut app, rx) = connected(&console);
    // `r` loads the repository list again too.
    let asked = console.asked("/api/console/repos").len();
    press(&mut app, 'r');
    settle(&mut app, &rx, |app| {
        app.update(Msg::Tick);
        console.asked("/api/console/repos").len() > asked
    });

    // The event of a run this console started loads its status again, without a second job.
    console.status("demo-notes", "status-running.json");
    let started: CheckEvent = serde_json::from_value(json!({"type": "check.started", "run": "r1", "repo": "demo-notes", "at": "2026-12-03T21:57:40Z", "source": "console", "tab": app.store.tab_id})).expect("an event");
    app.update(Msg::Live(Box::new(LiveEvent::Started(started))));
    wait_for(&mut app, &rx, "Checking…");
    assert!(app.store.jobs.is_empty(), "{:?}", app.store.jobs);
}

#[test]
fn activity_gives_the_next_step_and_the_agent_commands() {
    let (mut app, _rx) = ready_app();
    press(&mut app, 'a');
    assert_eq!(app.overlay_name(), Some("activity"));
    shows(&mut app, 120, 36, &["Next step", "Sync prompt", "claude -p"]);
    shows(&mut app, 80, 24, &["Next step", "Unaccepted spec changes."]);
    press(&mut app, 'l');
    let copied = app.take_clipboard();
    assert_eq!(copied.len(), 1);
    assert!(copied[0].starts_with("cd ~/devel/ci/demo-notes && claude -p 'Bring the code"), "{}", copied[0]);
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.overlay_name(), None);
}

/// The agent commands carry the sync prompt: each of its lines starts a row of its own.
#[test]
fn activity_keeps_the_line_breaks_of_the_agent_commands() {
    let (mut app, _rx) = ready_app();
    press(&mut app, 'a');
    let rows = screen(&mut app, 120, 200);
    let (column, claude) = find(&rows, "Claude Code (l copies it)");
    let (_, codex) = find(&rows, "Codex (x copies it)");
    let (_, session) = find(&rows, "This session");
    for (from, to, first) in [(claude, codex, "$ cd ~/devel/ci/demo-notes && claude -p"), (codex, session, "$ codex exec -C ~/devel/ci/demo-notes")] {
        let under: Vec<String> = rows[usize::from(from) + 1..usize::from(to)].iter().map(|row| row.chars().skip(usize::from(column)).collect()).collect();
        assert!(under[0].starts_with(first), "{}", under.join("\n"));
        for line in ["  1. Run `agentctl spec check", "  3. ", "  4. When behaviour changes", "  5. Repeat until"] {
            assert!(under.iter().any(|row| row.starts_with(line)), "{line:?}\n{}", under.join("\n"));
        }
    }
}

/// PgUp and PgDn move the repository picker by a page of the rows it shows.
#[test]
fn the_repository_picker_pages() {
    let (mut app, _rx) = ready_app();
    let mut repos: Repos = shared("repos-dots.json");
    let demo = repos.repos.iter().find(|repo| repo.id == "demo-notes").cloned().expect("demo-notes");
    repos.repos.extend((0..40).map(|index| Repo { id: format!("extra-{index:02}"), name: format!("extra-{index:02}"), ..demo.clone() }));
    shell(&mut app, ShellMsg::Repos { serial: 0, result: Ok(repos) });
    let order: Vec<String> = repo_order(&app.store).into_iter().map(|repo| repo.id.clone()).collect();
    let pick = |app: &mut App, keys: &[KeyCode], width: u16, height: u16| {
        press(app, 'w');
        assert_eq!(app.overlay_name(), Some("repos"));
        screen(app, width, height);
        for code in keys {
            key(app, *code);
        }
        key(app, KeyCode::Enter);
        app.store.repo.clone()
    };
    for (width, height, page) in [(80, 24, 18), (120, 36, 30)] {
        assert_eq!(pick(&mut app, &[KeyCode::Home, KeyCode::PageDown], width, height), order[page]);
        assert_eq!(pick(&mut app, &[KeyCode::PageUp], width, height), order[0]);
        assert_eq!(pick(&mut app, &[KeyCode::PageDown, KeyCode::PageDown, KeyCode::PageDown], width, height), order[order.len() - 1]);
    }
}

/// In a repository with a long path the palette's copy entries still tell their commands apart,
/// and say what each does.
#[test]
fn palette_copy_entries_stay_apart_with_a_long_path() {
    let (mut app, _rx) = ready_app();
    let mut repos: Repos = shared("repos-dots.json");
    for repo in repos.repos.iter_mut().filter(|repo| repo.id == "demo-notes") {
        repo.display = "~/work/clients/an-organisation-with-a-long-name/projects/demo-notes".into();
    }
    shell(&mut app, ShellMsg::Repos { serial: 0, result: Ok(repos) });
    press(&mut app, '/');
    typed(&mut app, "agentctl cd");
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["demo-notes && agentctl status", "demo-notes && agentctl spec check", "demo-notes && agentctl review", "Where this", "Check this", "Read each"]);
    }
}

#[test]
fn setup_is_a_checklist_with_its_sections() {
    let (mut app, _rx) = ready_app();
    press(&mut app, '3');
    assert_eq!(app.route().view, ViewId::Setup);
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["2 of 3 done", "1 Install the verification tools", "This machine", "2 Connect your agents · Optional", "24 skills to link for Claude Code, Codex and Cursor", "3 Add the CI check · Optional", "More: Skills", "Privacy boundary."]);
    }
    assert_eq!(footer(&mut app, 80, 24), "Enter open · p check tools again · l link skills · y copy · ? help · q quit");
    // Down moves to the agents step; y copies its command; Enter opens it.
    key(&mut app, KeyCode::Down);
    press(&mut app, 'y');
    assert_eq!(app.take_clipboard(), vec!["cd ~/devel/ci/demo-notes && agentctl skills link --repo . --apply".to_string()]);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.route().param("section"), Some("agents"));
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.route().param("section"), None);
    press(&mut app, 'l');
    assert_eq!(app.route().param("section"), Some("agents"));

    let sections = [
        ("tools", "Toolchains"),
        ("agents", "One reviewed copy for every agent in demo-notes"),
        ("ci", "The console never writes the workflow"),
        ("skills", "Skills · 23"),
        ("harnesses", "Harnesses & MCP · 13 harnesses"),
        ("workflows", "Workflows · "),
        ("operate", "Generate portable config"),
        ("worktrees", "The worktrees are not loaded yet"),
    ];
    for (section, wanted) in sections {
        app.navigate(Route::parse(&format!("#/setup?section={section}")));
        for (width, height) in SIZES {
            let all = shows(&mut app, width, height, &[wanted, "2 of 3 done"]);
            assert!(screen(&mut app, width, height)[0].contains("› "), "{all}");
        }
    }
    // A route's phase comes into view.
    app.navigate(Route::parse("#/pipeline?phase=accept"));
    assert_eq!(app.route().param("section"), Some("workflows"));
    shows(&mut app, 120, 36, &["Accept"]);
}

#[test]
fn the_agents_panel_ends_with_its_command_and_the_step_check() {
    let (mut app, _rx) = ready_app();
    app.navigate(Route::parse("#/setup?section=agents"));
    screen(&mut app, 80, 24);
    key(&mut app, KeyCode::End);
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["agentctl skills link --repo", "Check: cd ~/devel/ci/demo-notes"]);
    }
}

#[test]
fn new_app_lists_the_blueprints_and_copies() {
    let (mut app, _rx) = ready_app();
    press(&mut app, '4');
    assert_eq!(app.route().view, ViewId::NewApp);
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["Start a privacy-first app", "▶ Local-first app", "privacy-first", "A private notebook."]);
    }
    press(&mut app, 'y');
    assert_eq!(app.take_clipboard(), vec!["./bin/agentctl new local-first-app ../my-app --apply".to_string()]);
    press(&mut app, 'p');
    assert!(app.take_clipboard()[0].starts_with("Create a new local-first app with CI Agent Sync."));
    key(&mut app, KeyCode::Down);
    press(&mut app, 'y');
    assert_eq!(app.take_clipboard(), vec!["./bin/agentctl new api-service ../my-app --apply".to_string()]);
}

#[test]
fn keys_and_clicks_move_around() {
    let (mut app, _rx) = ready_app();
    press(&mut app, '3');
    press(&mut app, '4');
    assert_eq!(app.route().view, ViewId::NewApp);
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.route().view, ViewId::Setup);
    key(&mut app, KeyCode::Tab);
    assert_eq!(app.focus(), Focus::Sidebar);
    assert_eq!(footer(&mut app, 120, 36), "↑↓ move · Enter open · Tab to the screen · ? help · q quit");
    key(&mut app, KeyCode::Down);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.route().view, ViewId::NewApp);
    assert_eq!(app.focus(), Focus::Main);
    // A click on a screen in the left column.
    press(&mut app, '1');
    let rows = screen(&mut app, 120, 36);
    let (column, row) = find(&rows, "3 Setup");
    click(&mut app, column, row);
    assert_eq!(app.route().view, ViewId::Setup);
    // The brand leads Home.
    screen(&mut app, 120, 36);
    click(&mut app, 3, 0);
    assert_eq!(app.route().view, ViewId::Home);
    // Resize: a smaller terminal draws without trouble, and a tiny one says so.
    screen(&mut app, 80, 24);
    shows(&mut app, 30, 8, &["at least 40"]);
    press(&mut app, 'q');
    assert!(app.should_quit());
}

#[test]
fn the_left_column_picks_a_repository() {
    let (mut app, _rx) = ready_app();
    key(&mut app, KeyCode::Tab);
    assert_eq!(app.focus(), Focus::Sidebar);
    key(&mut app, KeyCode::Up);
    key(&mut app, KeyCode::Enter);
    assert_eq!(app.store.repo, "demo-broken");
    assert_eq!(app.route().view, ViewId::Home);
    shows(&mut app, 120, 36, &["▌✗ demo-broken", "CI Agent Sync › demo-broken"]);
    // A click picks one too.
    let rows = screen(&mut app, 120, 36);
    let (column, row) = find(&rows, "! demo-notes");
    click(&mut app, column + 2, row);
    assert_eq!(app.store.repo, "demo-notes");
}

#[test]
fn the_spec_screen_moves_between_its_tabs_and_views() {
    let (mut app, _rx) = ready_app();
    press(&mut app, '2');
    // Nothing to fix, so the rules open, and the choice is written into the address.
    assert_eq!(app.route().param("tab"), Some("rules"));
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["Notes", "6 of 6 hold", "Problems", "Rules", "Coverage", "v review 9", "Keep notes on this machine", "Tested", "A note can be added while the notebook"]);
    }
    shows(&mut app, 120, 36, &["spec/notes/index.md · 59 lines", "s source · v review 9"]);
    press(&mut app, ']');
    assert_eq!(app.route().param("tab"), Some("coverage"));
    shows(&mut app, 120, 36, &["Stories and tests", "2 of 2 tested", "Checks in the registry"]);
    press(&mut app, ']');
    assert_eq!(app.route().param("tab"), Some("problems"));
    shows(&mut app, 80, 24, &["Nothing to fix in this spec.", "Waiting for sign-off", "9 changes"]);
    press(&mut app, '[');
    assert_eq!(app.route().param("tab"), Some("coverage"));
    // t tries the state machine above the rules.
    press(&mut app, 't');
    assert_eq!((app.route().param("tab"), app.route().param("try")), (Some("rules"), Some("1")));
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["Try it", "state → state  add · when canAdd", "Step through the spec", "∀ alwaysBounded"]);
    }
    // s opens the source; Tab shows the rules beside the state graph.
    press(&mut app, 's');
    assert_eq!(app.route().param("view"), Some("source"));
    shows(&mut app, 120, 36, &["← Notes", "Source", "Side by side", "Tab side by side"]);
    key(&mut app, KeyCode::Tab);
    assert_eq!(app.route().param("view"), Some("split"));
    shows(&mut app, 80, 24, &["Side by side", "Rules", "State graph", "States (4)"]);
    shows(&mut app, 120, 200, &["States (4)", "Transitions (3)", "Invariants (2)", "Goals (2)"]);
    // Esc goes back the way it came.
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.route().param("view"), Some("source"));
    key(&mut app, KeyCode::Esc);
    assert_eq!(app.route().param("try"), Some("1"));
}

#[test]
fn the_remaining_keys_open_move_probe_copy_clear_and_quit() {
    let console = FakeConsole::start();
    let (mut app, rx) = connected(&console);
    // `:` opens the palette, as `/` and Ctrl+K do.
    press(&mut app, ':');
    assert_eq!(app.overlay_name(), Some("palette"));
    key(&mut app, KeyCode::Esc);
    // Shift+Tab goes between the screen and the left column, as Tab does.
    key(&mut app, KeyCode::BackTab);
    assert_eq!(app.focus(), Focus::Sidebar);
    key(&mut app, KeyCode::BackTab);
    assert_eq!(app.focus(), Focus::Main);
    // Setup: p probes the tools again.
    press(&mut app, '3');
    press(&mut app, 'p');
    settle(&mut app, &rx, |_| console.asked("/api/console/setup").iter().any(|request| request.query("fresh") == Some("1")));
    // After a check, Activity has a job: p copies the sync prompt, x the Codex command and C
    // clears what has finished.
    press(&mut app, 'c');
    press(&mut app, 'y');
    settle(&mut app, &rx, |app| app.store.jobs.iter().any(|job| job.status != JobStatus::Running));
    press(&mut app, 'a');
    app.take_clipboard();
    press(&mut app, 'p');
    press(&mut app, 'x');
    let copied = app.take_clipboard();
    assert_eq!(copied.len(), 2, "{copied:?}");
    assert!(copied[0].starts_with("Bring the code and the literate specs"), "{}", copied[0]);
    assert!(copied[1].starts_with("codex exec -C ~/devel/ci/demo-notes -s workspace-write 'Bring the code"), "{}", copied[1]);
    press(&mut app, 'C');
    assert!(app.store.jobs.is_empty(), "{:?}", app.store.jobs);
    // Ctrl+C quits, from an overlay too.
    ctrl(&mut app, 'c');
    assert_eq!(app.overlay_name(), None);
    assert!(app.should_quit());
    let (mut app, _rx) = ready_app();
    ctrl(&mut app, 'c');
    assert!(app.should_quit());
}

#[test]
fn no_color_draws_no_colour() {
    let (mut app, _rx) = ready_app();
    press(&mut app, 'c');
    for code in [None, Some(KeyCode::Esc), Some(KeyCode::Char('3')), Some(KeyCode::Char('2')), Some(KeyCode::Char('s'))] {
        if let Some(code) = code {
            key(&mut app, code);
        }
        let (_, terminal) = draw(&mut app, 120, 36);
        let buffer = terminal.backend().buffer();
        for y in 0..36 {
            for x in 0..120 {
                let cell = &buffer[(x, y)];
                assert_eq!((cell.fg, cell.bg), (Color::Reset, Color::Reset), "colour at {x},{y}");
            }
        }
    }
}

#[test]
fn starting_and_failing_screens() {
    let (mut app, _rx) = new_app();
    shows(&mut app, 80, 24, &["CI Agent Sync", "Starting"]);
    let output = (1..=80).map(|index| format!("line {index} of the console's output")).collect::<Vec<_>>().join("\n");
    shell(&mut app, ShellMsg::Connected(Err(Failure { message: "The console needs Node 22.6 or later.".into(), output })));
    for (width, height) in SIZES {
        shows(&mut app, width, height, &["The console could not start", "Node 22.6", "The console's last output", "line 80 of the console's output", "earlier row", "r try again", "q quit"]);
    }
    press(&mut app, 'q');
    assert!(app.should_quit());
}
