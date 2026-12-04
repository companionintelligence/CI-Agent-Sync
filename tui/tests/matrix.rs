//! Every shared status fixture drawn on Home, Check details, the Spec tabs and Setup at 80x24
//! and 120x36 with the colourless theme: the stepper, its next step and the counts are there
//! in full (wrapped, never cut off), and the glyphs carry what colour would.

mod common;

use std::fs;

use agent_atlas_tui::app::{App, Route};
use agent_atlas_tui::status::{NextId, RepoStatus, StepState};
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

/// The screen right of the left column, its rows joined and its spaces collapsed, so wrapped
/// text reads as one line.
fn main_text(app: &mut App, width: u16, height: u16) -> String {
    let rows = screen(app, width, height);
    let body = &rows[1..rows.len() - 1];
    let main: Vec<&str> = body.iter().map(|row| row.split_once('│').map_or("", |(_, main)| main).trim_end_matches(['▲', '▼', '█', '│', ' '])).collect();
    main.join(" ").split_whitespace().collect::<Vec<_>>().join(" ")
}

fn words(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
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

#[test]
fn every_status_draws_check_details_the_spec_tabs_and_setup() {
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
            }
        }
        app.navigate(Route::parse("#/setup"));
        for (width, height) in SIZES {
            assert!(main_text(&mut app, width, height).contains("Connect your agents"), "{name} {width}x{height}\n{}", text(&mut app, width, height));
        }
    }
}
