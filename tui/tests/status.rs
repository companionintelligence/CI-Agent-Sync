//! Every shared status fixture (`src/fixtures/status/`, the same files the server and the web
//! console test against) decodes into the terminal console's mirror of the status contract.

use std::fs;
use std::path::{Path, PathBuf};

use agent_atlas_tui::api::{self, Repos};
use agent_atlas_tui::http::Response;
use agent_atlas_tui::status::{NextAction, NextId, ProblemKind, RepoDot, RepoState, RepoStatus, ReplayPayload, RuleOutcome, SetupState, SetupStatus, StageStatus, StepState};
use serde::de::DeserializeOwned;
use serde_json::Value;

fn dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("src").join("fixtures").join("status")
}

fn text(name: &str) -> String {
    fs::read_to_string(dir().join(name)).unwrap_or_else(|error| panic!("{name}: {error}"))
}

fn ok<T: DeserializeOwned>(name: &str) -> T {
    let response = Response { status: 200, headers: Vec::new(), body: text(name).into_bytes() };
    api::decode(&response).unwrap_or_else(|error| panic!("{name}: {error}"))
}

fn names() -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir()).expect("the shared fixtures").map(|entry| entry.expect("entry").file_name().to_string_lossy().into_owned()).filter(|name| name.ends_with(".json")).collect();
    names.sort();
    names
}

#[test]
fn every_shared_fixture_decodes() {
    let mut seen = 0;
    for name in names() {
        match name.as_str() {
            // Old routes and where they go, tested with the routes (tests/routes.rs).
            "redirects.json" => continue,
            _ if name.starts_with("status-") => {
                let status: RepoStatus = ok(&name);
                assert_eq!(status.status, "ok", "{name}");
                assert_eq!(status.v, 1, "{name}");
                assert_eq!(status.steps.len(), 3, "{name}");
                assert!(!status.next.label.is_empty(), "{name}");
                assert!(status.next.route.starts_with("#/"), "{name}: {}", status.next.route);
                for problem in &status.problems {
                    assert!(problem.route.starts_with("#/"), "{name}: {}", problem.route);
                }
                for spec in &status.specs {
                    assert!(spec.route.starts_with("#/spec?"), "{name}: {}", spec.route);
                }
            }
            _ if name.starts_with("setup-") => {
                let setup: SetupStatus = ok(&name);
                assert_eq!(setup.steps.len(), 3, "{name}");
                assert_eq!(setup.label, format!("{} of {}", setup.done, setup.total), "{name}");
            }
            _ if name.starts_with("replay-") => {
                let replay: ReplayPayload = ok(&name);
                assert!(!replay.history.is_empty(), "{name}");
            }
            _ if name.starts_with("repos-") => {
                let repos: Repos = ok(&name);
                assert!(!repos.repos.is_empty(), "{name}");
            }
            other => panic!("a fixture this test does not know: {other}"),
        }
        seen += 1;
    }
    assert!(seen >= 16, "{seen}");
}

#[test]
fn reads_what_the_demo_fixtures_say() {
    let notes: RepoStatus = ok("status-demo-notes.json");
    assert_eq!(notes.state, RepoState::ChangesWaiting);
    assert_eq!((notes.next.id, notes.next.label.as_str(), notes.next.action), (NextId::Review, "Review 9 changes", None));
    assert_eq!(notes.next.command.as_deref(), Some("agentctl review"));
    assert_eq!(notes.steps[2].state, StepState::Current);
    assert_eq!(notes.counts.rules.sub.as_deref(), Some("2 by definition"));
    assert_eq!(notes.counts.signoff.waiting, 9);
    let spec = notes.spec("spec/notes/index.md").expect("the notes spec");
    assert_eq!((spec.rule_status.len(), spec.story_status.len()), (6, 2));

    let broken: RepoStatus = ok("status-demo-broken.json");
    assert_eq!(broken.problems.iter().map(|problem| problem.kind).collect::<Vec<_>>(), vec![ProblemKind::Rule, ProblemKind::Goal]);
    let rule = broken.problems[0].rule.as_deref().expect("a rule");
    let outcome = broken.specs[0].rule(rule).expect("its status");
    assert_eq!((outcome.outcome, outcome.seed.as_deref()), (RuleOutcome::Broken, Some("0xfc1365de0dbd668d")));
    let last = broken.check.last.as_ref().expect("a last check");
    assert_eq!(last.stages.len(), 10);
    assert_eq!(last.stages[5].status, StageStatus::Skipped);

    let spec_issue: RepoStatus = ok("status-spec-issue.json");
    assert_eq!(spec_issue.specs.len(), 2);
    assert!(spec_issue.problems.iter().all(|problem| problem.kind == ProblemKind::Issue));
    let test_failed: RepoStatus = ok("status-test-failed.json");
    assert_eq!(test_failed.repository_problems().len(), 1);

    let running: RepoStatus = ok("status-running.json");
    assert_eq!((running.state, running.next.id), (RepoState::Running, NextId::Running));
    assert!(running.check.running.is_some());
    let no_specs: RepoStatus = ok("status-no-specs.json");
    assert_eq!(no_specs.next.action, Some(NextAction::NewSpec));
    let stale: RepoStatus = ok("status-stale.json");
    assert_eq!(stale.next.action, Some(NextAction::RunCheck));
    assert!(stale.check.tests.is_some_and(|tests| tests.stale));

    let setup: SetupStatus = ok("setup-demo-notes.json");
    assert_eq!(setup.steps.iter().map(|step| step.state).collect::<Vec<_>>(), vec![SetupState::Done, SetupState::Todo, SetupState::Done]);

    let replay: ReplayPayload = ok("replay-demo-broken.json");
    assert_eq!(replay.history.len(), 3);
    assert_eq!(replay.history[0].event, "add");
    assert!(replay.reproduced);

    let repos: Repos = ok("repos-dots.json");
    let dots: Vec<RepoDot> = repos.repos.iter().map(|repo| RepoDot::from_id(&repo.dot)).collect();
    assert_eq!(dots, vec![RepoDot::None, RepoDot::Failing, RepoDot::Attention]);
    assert_eq!(repos.repos[2].dot_label, "Needs you");
}

#[test]
fn ignores_fields_a_newer_server_adds() {
    let mut status: Value = serde_json::from_str(&text("status-demo-broken.json")).expect("json");
    status["later"] = serde_json::json!({ "more": true });
    status["steps"][0]["later"] = Value::from(1);
    status["specs"][0]["rule_status"][0]["later"] = Value::from("x");
    status["next"]["later"] = Value::from("y");
    let read: RepoStatus = serde_json::from_value(status).expect("a newer status");
    assert_eq!(read.state, RepoState::Failing);
}
