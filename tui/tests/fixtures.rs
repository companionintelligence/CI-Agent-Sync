//! Every fixture in `tests/fixtures/` decodes into its type, and every refusal carries the
//! server's message. The fixtures were captured from a console on a demo workspace, with
//! absolute paths replaced by `<workspace>` and `<store>`.

use std::fs;
use std::path::{Path, PathBuf};

use agent_atlas_tui::api::{self, ActionResult, ApiError, Catalog, CheckResult, LinkResult, Overview, Prototypes, Repos, ReviewDiff, Runtime, ScaffoldResult, Simulation, SkillsPlan, SpecRule, SpecSource, SpecsPayload, StageRun, Toolchains, Worktrees};
use agent_atlas_tui::http::Response;
use agent_atlas_tui::live::{to_live, LiveEvent, SseParser};
use serde::de::DeserializeOwned;
use serde_json::Value;

fn dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures")
}

fn bytes(name: &str) -> Vec<u8> {
    fs::read(dir().join(name)).unwrap_or_else(|error| panic!("{name}: {error}"))
}

fn response(status: u16, name: &str) -> Response {
    Response { status, headers: vec![("content-type".into(), "application/json".into())], body: bytes(name) }
}

fn ok<T: DeserializeOwned>(name: &str) -> T {
    api::decode(&response(200, name)).unwrap_or_else(|error| panic!("{name}: {error:?}"))
}

fn refused(status: u16, name: &str) -> ApiError {
    match api::decode::<Value>(&response(status, name)) {
        Ok(_) => panic!("{name} decoded as a success"),
        Err(error) => error,
    }
}

const ALL: [&str; 52] = [
    "action-refused.json",
    "action-unconfirmed.json",
    "backup.json",
    "catalog.json",
    "check-backup-plan.json",
    "check-doctor.json",
    "check-unknown.json",
    "events.sse",
    "healthz.json",
    "link-plan-error.json",
    "link-plan.json",
    "overview.json",
    "prototype-home.html",
    "prototype-notes-conflict.json",
    "prototype-notes.json",
    "prototypes-none.json",
    "prototypes-notes.json",
    "prototypes.json",
    "render.json",
    "repos.json",
    "review-diff-unsigned.json",
    "review-diff.json",
    "runtime.json",
    "scaffold-exists.json",
    "scaffold-plan-error.json",
    "scaffold-plan.json",
    "scaffold.json",
    "simulate-forbidden.json",
    "simulate-initial.json",
    "simulate-refused.json",
    "simulate-step.json",
    "skills-link.json",
    "skills-plan.json",
    "spec-accept-refused.json",
    "spec-accept.json",
    "spec-check.json",
    "spec-new-bad-name.json",
    "spec-new-exists.json",
    "spec-new.json",
    "spec-rule-save-conflict.json",
    "spec-rule-save-invalid.json",
    "spec-rule-save.json",
    "spec-rule.json",
    "spec-save-conflict.json",
    "spec-save.json",
    "spec-source.json",
    "specs-changed.json",
    "specs-self.json",
    "specs-unknown-repo.json",
    "specs.json",
    "toolchains.json",
    "worktrees.json",
];

#[test]
fn every_fixture_is_tested_and_none_names_a_real_path() {
    let mut names: Vec<String> = fs::read_dir(dir()).expect("fixtures").map(|entry| entry.expect("entry").file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    let mut known: Vec<String> = ALL.iter().map(|name| name.to_string()).collect();
    known.sort();
    assert_eq!(names, known, "a fixture was added or removed: list it in ALL and test it");
    for name in ALL {
        let text = String::from_utf8(bytes(name)).expect("utf-8");
        for private in ["/Users/", "/home/", "/private/", "/var/folders/", "/tmp/"] {
            assert!(!text.contains(private), "{name} names a real path ({private})");
        }
    }
}

#[test]
fn decodes_the_console_payloads() {
    let catalog: Catalog = ok("catalog.json");
    assert_eq!(catalog.app.name, "CI Agent Sync");
    assert_eq!(catalog.stages.len(), 10);
    assert!(!catalog.phases.is_empty() && !catalog.blueprints.is_empty() && !catalog.toolchains.is_empty());
    assert!(!catalog.skills.first_party.is_empty());

    let repos: Repos = ok("repos.json");
    assert_eq!(repos.root, "<workspace>");
    assert!(repos.repos.iter().any(|repo| repo.is_self && repo.id == "self"));

    let runtime: Runtime = ok("runtime.json");
    assert_eq!(runtime.name, "CI Agent Sync");
    assert_eq!(runtime.shell, None);

    let health: api::Health = ok("healthz.json");
    assert!(health.ok);

    let overview: Overview = ok("overview.json");
    assert!(!overview.commands.doctor.is_empty());

    for name in ["specs.json", "specs-self.json", "specs-changed.json"] {
        let specs: SpecsPayload = ok(name);
        assert_eq!(specs.status, "ok", "{name}");
    }
    let specs: SpecsPayload = ok("specs.json");
    let spec = specs.specs.first().expect("a spec");
    assert!(!spec.stories.is_empty() && !spec.rules.is_empty());
    assert!(!spec.graph.nodes.is_empty() || !spec.graph.edges.is_empty());

    let source: SpecSource = ok("spec-source.json");
    assert!(source.content.contains('#') && !source.base.is_empty());
    let rule: SpecRule = ok("spec-rule.json");
    assert!(!rule.content.is_empty() && !rule.base.is_empty());

    for name in ["review-diff.json", "review-diff-unsigned.json"] {
        let diff: ReviewDiff = ok(name);
        assert_eq!(diff.status, "ok", "{name}");
    }
    let diff: ReviewDiff = ok("review-diff.json");
    assert!(diff.diffs.iter().any(|finding| !finding.lines.is_empty()));

    for name in ["prototypes.json", "prototypes-notes.json", "prototypes-none.json"] {
        let prototypes: Prototypes = ok(name);
        assert_eq!(prototypes.status, "ok", "{name}");
    }
    let none: Prototypes = ok("prototypes-none.json");
    assert!(!none.folder);
    let notes: Prototypes = ok("prototypes-notes.json");
    assert!(!notes.notes.is_empty());

    for name in ["simulate-initial.json", "simulate-step.json"] {
        let simulation: Simulation = ok(name);
        assert_eq!(simulation.status, "ok", "{name}");
        assert!(!simulation.events.is_empty(), "{name}");
        assert!(simulation.state.is_some(), "{name}");
    }

    let toolchains: Toolchains = ok("toolchains.json");
    assert!(!toolchains.checks.is_empty());
    let plan: SkillsPlan = ok("skills-plan.json");
    assert!(!plan.rows.is_empty());
    let link: LinkResult = ok("link-plan.json");
    assert!(!link.applied && !link.ops.is_empty());
    let linked: LinkResult = ok("skills-link.json");
    assert!(linked.applied);
    let scaffold_plan: ScaffoldResult = ok("scaffold-plan.json");
    assert!(!scaffold_plan.applied && !scaffold_plan.files.is_empty());
    let scaffold: ScaffoldResult = ok("scaffold.json");
    assert!(scaffold.applied && !scaffold.next_steps.is_empty());
    let worktrees: Worktrees = ok("worktrees.json");
    assert!(!worktrees.worktrees.is_empty());
}

#[test]
fn decodes_action_results() {
    let run: StageRun = ok("spec-check.json");
    assert_eq!(run.kind, "spec-check");
    assert_eq!(run.stages.len(), 10);
    for name in ["render.json", "backup.json", "spec-new.json", "spec-save.json", "spec-rule-save.json", "prototype-notes.json", "spec-accept.json"] {
        let result: ActionResult = ok(name);
        assert_eq!(result.status, "ok", "{name}");
        assert!(!result.message.is_empty(), "{name}");
    }
    let saved: ActionResult = ok("spec-save.json");
    assert!(saved.base.is_some());
}

#[test]
fn refusals_carry_the_server_message() {
    assert_eq!(refused(403, "action-refused.json").message, "Reload the wizard page and try again");
    assert_eq!(refused(400, "action-unconfirmed.json").message, "This local action requires explicit confirmation");
    assert_eq!(refused(404, "specs-unknown-repo.json").message, "Pick a repository from the workspace list");
    assert!(refused(400, "spec-new-bad-name.json").message.contains("lower camel case"));
    assert!(refused(409, "spec-new-exists.json").message.contains("already exists"));
    assert!(refused(400, "link-plan-error.json").message.starts_with("Choose the agents to link"));
    assert!(refused(409, "scaffold-exists.json").message.contains("nothing was written"));
    assert!(refused(409, "scaffold-plan-error.json").message.contains("nothing was written"));
    assert!(refused(400, "spec-rule-save-invalid.json").message.contains("## heading"));
    for name in ["spec-save-conflict.json", "spec-rule-save-conflict.json", "prototype-notes-conflict.json"] {
        let error = refused(409, name);
        assert!(error.is_conflict(), "{name}");
        assert!(error.message.contains("changed"), "{name}: {}", error.message);
    }
    // A refused sign-off says which stage failed; the stages come with it.
    let error = refused(409, "spec-accept-refused.json");
    assert_eq!(error.message, "Sign-off refused: a check stage fails");
    let body: ActionResult = error.body_as().expect("the refusal's body");
    assert!(body.stages.is_some_and(|stages| stages.iter().any(|stage| stage.status == "error")));
}

#[test]
fn reads_checks_and_simulator_refusals_as_results() {
    for name in ["check-backup-plan.json", "check-doctor.json"] {
        let result: CheckResult = serde_json::from_slice(&bytes(name)).expect(name);
        assert!(!result.kind.is_empty() && !result.status.is_empty(), "{name}");
    }
    let unknown: CheckResult = serde_json::from_slice(&bytes("check-unknown.json")).expect("check-unknown");
    assert_eq!(unknown.message.as_deref(), Some("Unknown read-only check"));
    let forbidden: Simulation = serde_json::from_slice(&bytes("simulate-forbidden.json")).expect("simulate-forbidden");
    assert_eq!(forbidden.message.as_deref(), Some("Reload the console page and try again"));
    let refused: Simulation = serde_json::from_slice(&bytes("simulate-refused.json")).expect("simulate-refused");
    assert_eq!((refused.status.as_str(), refused.step), ("error", Some(1)));
}

#[test]
fn reads_the_live_events() {
    let text = String::from_utf8(bytes("events.sse")).expect("utf-8");
    let mut parser = SseParser::default();
    let events: Vec<LiveEvent> = text.split('\n').filter_map(|line| parser.line(line.trim_end_matches('\r'))).filter_map(|event| to_live(&event)).collect();
    assert_eq!(events.len(), 5, "{events:?}");
    assert_eq!(events[0], LiveEvent::Ready(Vec::new()));
    let LiveEvent::Started(started) = &events[1] else {
        panic!("{:?}", events[1]);
    };
    assert_eq!((started.repo.as_str(), started.source.as_str()), ("demo-notes", "console"));
    let LiveEvent::Finished(finished) = &events[2] else {
        panic!("{:?}", events[2]);
    };
    assert_eq!(finished.run, started.run);
    assert_eq!(finished.status.as_deref(), Some("ok"));
    assert_eq!(finished.stages.as_ref().map(Vec::len), Some(10));
}

#[test]
fn the_prototype_page_is_html_that_is_never_run() {
    let page = String::from_utf8(bytes("prototype-home.html")).expect("utf-8");
    assert!(page.contains("<html") || page.contains("<!doctype") || page.contains("<!DOCTYPE"));
}
