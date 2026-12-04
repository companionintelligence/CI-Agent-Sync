//! Every shared status fixture drawn on Home, Check details, the Spec tabs and Setup at 80x24
//! and 120x36 with the colourless theme: the stepper, its next step and the counts are there
//! in full (wrapped, never cut off), and the glyphs carry what colour would.

mod common;

use std::fs;

use agent_atlas_tui::api::SpecsPayload;
use agent_atlas_tui::app::Route;
use agent_atlas_tui::status::{CheckState, NextId, RepoStatus, StepState};
use common::*;

fn fixtures() -> Vec<String> {
    let folder = concat!(env!("CARGO_MANIFEST_DIR"), "/../src/fixtures/status");
    let mut names: Vec<String> = fs::read_dir(folder)
        .expect("the shared fixtures")
        .map(|entry| entry.expect("a fixture").file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with("status-") && name.ends_with(".json"))
        .collect();
    names.sort();
    assert!(names.len() >= 12, "{names:?}");
    names
}

fn glyph(state: StepState) -> &'static str {
    match state {
        StepState::Done => "✓",
        StepState::Current => "●",
        StepState::Error => "✗",
        StepState::Todo => "○",
        _ => "",
    }
}

#[test]
fn every_status_draws_home_in_full_at_both_sizes() {
    for name in fixtures() {
        let status: RepoStatus = shared(&name);
        let (mut app, _rx) = app_with(&name);
        for (width, height) in SIZES {
            let main = main_text(&mut app, width, height);
            for step in &status.steps {
                let mark = glyph(step.state);
                assert!(main.contains(&format!("{mark} {}", step.label)), "{name} {width}x{height}: {mark} {}\n{}", step.label, text(&mut app, width, height));
                // Side by side at 120 columns, a detail wraps inside its own column.
                let whole = if width < 120 { main.contains(&words(&step.detail)) } else { step.detail.split_whitespace().all(|word| main.contains(word)) };
                assert!(whole, "{name} {width}x{height}: {:?}\n{}", step.detail, text(&mut app, width, height));
            }
            let button = if status.next.id == NextId::Running { status.next.label.clone() } else { format!("▶ {}", status.next.label) };
            assert!(main.contains(&button), "{name} {width}x{height}: {button:?}\n{}", text(&mut app, width, height));
            if !status.next.detail.is_empty() {
                assert!(main.contains(&words(&status.next.detail)), "{name} {width}x{height}: {:?}\n{}", status.next.detail, text(&mut app, width, height));
            }
        }
        let main = main_text(&mut app, 120, 36);
        for count in [&status.counts.rules.label, &status.counts.stories.label, &status.counts.signoff.label, &status.counts.notes.label] {
            assert!(main.contains(&words(count)), "{name}: {count:?}\n{}", text(&mut app, 120, 36));
        }
    }
}

/// What a Spec tab of the spec on screen must say, and must not, for this status shown with
/// the specs of demo-notes.
fn expected(status: &RepoStatus, specs: &SpecsPayload, tab: &str) -> (Vec<String>, Vec<String>) {
    // The spec on screen: the first the status lists, else the first loaded.
    let file = status.specs.first().map_or_else(|| specs.specs[0].file.clone(), |spec| spec.file.clone());
    let spec = specs.specs.iter().find(|spec| spec.file == file);
    let (mut wanted, mut unwanted) = (Vec::new(), Vec::new());
    match tab {
        "problems" => {
            let mine: Vec<_> = status.spec_problems(&file).collect();
            let shared = status.repository_problems();
            if mine.is_empty() {
                wanted.push("Nothing to fix in this spec.".to_string());
            }
            if mine.is_empty() && shared.is_empty() {
                match (status.check.state, &status.check.last) {
                    (CheckState::Running, _) => wanted.push("Checking…".into()),
                    (_, None) => wanted.extend(["Not checked yet.".into(), "Run check".into()]),
                    (_, Some(_)) => {
                        wanted.push("Checked ".into());
                        let stale = "From a check before the specs changed.".to_string();
                        if status.check.stale { wanted.push(stale) } else { unwanted.push(stale) }
                    }
                }
                if status.check.state != CheckState::Running && status.check.last.is_some() {
                    unwanted.push("Not checked yet.".into());
                }
            }
            for problem in mine.into_iter().chain(shared) {
                wanted.push(words(&problem.title));
                if problem.stale {
                    wanted.push("From a check before the specs changed.".into());
                }
            }
        }
        "rules" => wanted.extend(spec.into_iter().flat_map(|spec| spec.stories.iter().flat_map(|story| story.rules.iter()).map(|rule| words(&rule.heading)))),
        _ => wanted.extend(spec.into_iter().flat_map(|spec| spec.stories.iter()).map(|story| words(story.title.trim_start_matches("Story:")))),
    }
    (wanted, unwanted)
}

#[test]
fn every_status_draws_check_details_the_spec_tabs_and_setup() {
    let specs: SpecsPayload = fixture("specs.json");
    for name in fixtures() {
        let (mut app, _rx) = app_with(&name);
        app.navigate(Route::parse("#/home?details=check"));
        for (width, height) in SIZES {
            assert!(main_text(&mut app, width, height).contains("Check details"), "{name} {width}x{height}\n{}", text(&mut app, width, height));
        }
        for tab in ["problems", "rules", "coverage"] {
            app.navigate(Route::parse(&format!("#/spec?tab={tab}")));
            for (width, height) in SIZES {
                let main = main_text(&mut app, width, height);
                assert!(!main.is_empty(), "{name} {tab} {width}x{height}\n{}", text(&mut app, width, height));
                // Tall enough to hold the whole tab: what the fixture and the specs say is all there.
                let whole = main_text(&mut app, width, 200);
                let (wanted, unwanted) = expected(&shared(&name), &specs, tab);
                for words in wanted {
                    assert!(whole.contains(&words), "{name} {tab} at {width} columns: {words:?}\n{}", text(&mut app, width, 200));
                }
                for words in unwanted {
                    assert!(!whole.contains(&words), "{name} {tab} at {width} columns: {words:?} should not show\n{}", text(&mut app, width, 200));
                }
            }
        }
        app.navigate(Route::parse("#/setup"));
        for (width, height) in SIZES {
            assert!(main_text(&mut app, width, height).contains("Connect your agents"), "{name} {width}x{height}\n{}", text(&mut app, width, height));
        }
    }
}
