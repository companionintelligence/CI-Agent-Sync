//! Console state shared by every view: the catalog, the workspace repositories, the chosen
//! repository, each repository's specs, the last 10-stage run of each, the checks in flight
//! and the session's jobs. As in the web console's `store.ts`, nothing from a repository is
//! written to disk; unlike it, runs are kept in memory only, for this session.

use std::collections::HashMap;
use std::time::Instant;

use crate::api::{ApiError, Catalog, Repo, Runtime, SpecsPayload, StageRun};
use crate::live::LiveState;
use crate::theme::Tone;

/// Data that loads in the background.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Remote<T> {
    #[default]
    NotAsked,
    Loading,
    Ready(T),
    Failed(ApiError),
}

impl<T> Remote<T> {
    pub fn ready(&self) -> Option<&T> {
        match self {
            Remote::Ready(value) => Some(value),
            _ => None,
        }
    }

    pub fn ready_mut(&mut self) -> Option<&mut T> {
        match self {
            Remote::Ready(value) => Some(value),
            _ => None,
        }
    }

    pub fn is_loading(&self) -> bool {
        matches!(self, Remote::Loading)
    }

    pub fn error(&self) -> Option<&ApiError> {
        match self {
            Remote::Failed(error) => Some(error),
            _ => None,
        }
    }

    pub fn from_result(result: Result<T, ApiError>) -> Remote<T> {
        match result {
            Ok(value) => Remote::Ready(value),
            Err(error) => Remote::Failed(error),
        }
    }
}

/// A repository's last 10-stage run, and when it finished (as the server dated it, or now).
#[derive(Clone, Debug, PartialEq)]
pub struct SavedRun {
    pub run: StageRun,
    /// An ISO time from the server for runs seen on the live stream; empty for this console's own.
    pub at: String,
    pub finished: Instant,
}

/// The repositories with a check in flight, counted: this console's own run and one started in
/// a terminal can overlap on one repository, and the first to end must not clear the other.
#[derive(Clone, Debug, Default)]
pub struct RunningRepos(HashMap<String, usize>);

impl RunningRepos {
    pub fn has(&self, id: &str) -> bool {
        self.0.get(id).copied().unwrap_or(0) > 0
    }

    pub fn add(&mut self, id: &str) {
        *self.0.entry(id.to_string()).or_insert(0) += 1;
    }

    pub fn remove(&mut self, id: &str) {
        if let Some(count) = self.0.get_mut(id) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                self.0.remove(id);
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum JobStatus {
    Running,
    Ok,
    Warn,
    Error,
}

impl JobStatus {
    pub fn word(self) -> &'static str {
        match self {
            JobStatus::Running => "running",
            JobStatus::Ok => "ok",
            JobStatus::Warn => "warn",
            JobStatus::Error => "error",
        }
    }

    pub fn tone(self) -> Tone {
        match self {
            JobStatus::Running => Tone::Info,
            JobStatus::Ok => Tone::Ok,
            JobStatus::Warn => Tone::Warn,
            JobStatus::Error => Tone::Error,
        }
    }

    /// From a payload's `status` field: `error` and `warn` keep their meaning, the rest is ok.
    pub fn from_status(status: &str) -> JobStatus {
        match status {
            "error" => JobStatus::Error,
            "warn" => JobStatus::Warn,
            _ => JobStatus::Ok,
        }
    }
}

/// Something this session started or saw, for the Activity panel (the last 50 are kept).
#[derive(Clone, Debug, PartialEq)]
pub struct Job {
    pub id: u64,
    pub kind: String,
    pub repo: String,
    pub status: JobStatus,
    pub message: String,
    pub started: Instant,
    pub finished: Option<Instant>,
}

pub const MAX_JOBS: usize = 50;

/// Everything the chrome and the views read.
#[derive(Debug)]
pub struct Store {
    pub catalog: Option<Catalog>,
    pub runtime: Option<Runtime>,
    pub repos: Vec<Repo>,
    pub workspace_root: String,
    /// The chosen repository's scan id (`self` is this store's own checkout).
    pub repo: String,
    pub specs: HashMap<String, Remote<SpecsPayload>>,
    pub runs: HashMap<String, SavedRun>,
    pub running: RunningRepos,
    pub jobs: Vec<Job>,
    pub live: LiveState,
    /// This console's id on the live stream: its own checks come back tagged with it.
    pub tab_id: String,
    /// `http://127.0.0.1:PORT`, once connected.
    pub console_url: String,
    /// Whether this process started the console (and stops it on exit).
    pub own_console: bool,
}

impl Store {
    pub fn new(tab_id: String) -> Store {
        Store {
            catalog: None,
            runtime: None,
            repos: Vec::new(),
            workspace_root: String::new(),
            repo: "self".into(),
            specs: HashMap::new(),
            runs: HashMap::new(),
            running: RunningRepos::default(),
            jobs: Vec::new(),
            live: LiveState::Connecting,
            tab_id,
            console_url: String::new(),
            own_console: false,
        }
    }

    pub fn current_repo(&self) -> Option<&Repo> {
        self.repos.iter().find(|repo| repo.id == self.repo)
    }

    /// A repository's name by scan id, or the id when it is not listed.
    pub fn repo_name<'a>(&'a self, id: &'a str) -> &'a str {
        self.repos.iter().find(|repo| repo.id == id).map(|repo| repo.name.as_str()).unwrap_or(id)
    }

    /// The chosen repository's specs, as loaded so far.
    pub fn current_specs(&self) -> &Remote<SpecsPayload> {
        static NOT_ASKED: Remote<SpecsPayload> = Remote::NotAsked;
        self.specs.get(&self.repo).unwrap_or(&NOT_ASKED)
    }

    pub fn current_run(&self) -> Option<&SavedRun> {
        self.runs.get(&self.repo)
    }

    pub fn running_jobs(&self) -> usize {
        self.jobs.iter().filter(|job| job.status == JobStatus::Running).count()
    }

    /// Review findings awaiting sign-off in the chosen repository, once its specs loaded.
    pub fn review_count(&self) -> Option<usize> {
        self.current_specs().ready().filter(|specs| !specs.specs.is_empty()).map(|specs| specs.review.findings.len())
    }
}

/// The 10-stage pill's verdict and tone, as the web console's top bar: only ten passing
/// stages are all green, and a skipped stage never counts as passed.
pub fn pipeline_headline(catalog: Option<&Catalog>, run: Option<&StageRun>, running: bool) -> (String, Tone) {
    if running {
        return ("Running…".into(), Tone::Info);
    }
    let Some(run) = run else {
        return ("Not run".into(), Tone::Muted);
    };
    let ids: Vec<&str> = match catalog {
        Some(catalog) if !catalog.stages.is_empty() => catalog.stages.iter().map(|stage| stage.id.as_str()).collect(),
        _ => run.stages.iter().map(|stage| stage.stage.as_str()).collect(),
    };
    let outcome = |id: &str| run.stages.iter().find(|stage| stage.stage == id).map(|stage| stage.status.as_str());
    let errors = ids.iter().filter(|id| outcome(id) == Some("error")).count();
    let warns = ids.iter().filter(|id| outcome(id) == Some("warn")).count();
    let skipped = ids.iter().filter(|id| outcome(id).is_some_and(|status| !matches!(status, "ok" | "warn" | "error"))).count();
    if errors > 0 {
        (format!("{errors} failing"), Tone::Error)
    } else if warns > 0 {
        (format!("{warns} to review"), Tone::Warn)
    } else if skipped > 0 {
        (format!("No failures · {skipped} skipped"), Tone::Muted)
    } else {
        ("All green".into(), Tone::Ok)
    }
}

/// Where each delivery phase stands, as the web console's `phaseStates`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PhaseState {
    Todo,
    Done,
    Warn,
    Error,
}

impl PhaseState {
    pub fn word(self) -> &'static str {
        match self {
            PhaseState::Todo => "todo",
            PhaseState::Done => "done",
            PhaseState::Warn => "warn",
            PhaseState::Error => "error",
        }
    }

    pub fn tone(self) -> Tone {
        match self {
            PhaseState::Todo => Tone::Muted,
            PhaseState::Done => Tone::Ok,
            PhaseState::Warn => Tone::Warn,
            PhaseState::Error => Tone::Error,
        }
    }
}

/// The state of each phase (`idea`, `spec`, `verify`, `generate`, `build`, `review`, `accept`,
/// `ship`) from the repository, its specs and its last run.
pub fn phase_states(repo: Option<&Repo>, specs: Option<&SpecsPayload>, run: Option<&StageRun>) -> HashMap<&'static str, PhaseState> {
    let stage = |id: &str| run.and_then(|run| run.stages.iter().find(|stage| stage.stage == id)).map(|stage| stage.status.as_str());
    let of_stages = |ids: &[&str]| -> PhaseState {
        if run.is_none() {
            return PhaseState::Todo;
        }
        let statuses: Vec<Option<&str>> = ids.iter().map(|id| stage(id)).collect();
        if statuses.contains(&Some("error")) {
            PhaseState::Error
        } else if statuses.contains(&Some("warn")) {
            PhaseState::Warn
        } else if statuses.iter().all(|status| *status == Some("ok")) {
            PhaseState::Done
        } else {
            PhaseState::Todo
        }
    };
    let all_specs = specs.map(|specs| specs.specs.as_slice()).unwrap_or_default();
    let has_stories = all_specs.iter().any(|spec| !spec.stories.is_empty());
    let has_rules = all_specs.iter().any(|spec| !spec.rules.is_empty());
    let findings = specs.map(|specs| specs.review.findings.len()).unwrap_or(0);
    let lock = specs.is_some_and(|specs| specs.review.lock_present);
    let mut states = HashMap::new();
    states.insert("idea", if has_stories { PhaseState::Done } else { PhaseState::Todo });
    states.insert("spec", if specs.is_some_and(|specs| !specs.issues.is_empty()) { PhaseState::Error } else if has_rules { PhaseState::Done } else { PhaseState::Todo });
    states.insert("verify", of_stages(&["model", "always", "sometimes", "replay"]));
    states.insert("generate", if repo.is_some_and(|repo| repo.gen) { PhaseState::Done } else { PhaseState::Todo });
    states.insert("build", of_stages(&["types", "tests", "traces"]));
    states.insert("review", if lock { if findings > 0 { PhaseState::Warn } else { PhaseState::Done } } else { PhaseState::Todo });
    states.insert("accept", if lock && findings == 0 { PhaseState::Done } else { PhaseState::Todo });
    states.insert("ship", PhaseState::Todo);
    states
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::StageOutcome;

    fn run(statuses: &[(&str, &str)]) -> StageRun {
        StageRun { stages: statuses.iter().map(|(stage, status)| StageOutcome { stage: stage.to_string(), status: status.to_string(), reason: String::new() }).collect(), ..StageRun::default() }
    }

    #[test]
    fn counts_overlapping_runs() {
        let mut running = RunningRepos::default();
        running.add("demo");
        running.add("demo");
        running.remove("demo");
        assert!(running.has("demo"));
        running.remove("demo");
        assert!(!running.has("demo"));
        running.remove("demo");
        assert!(!running.has("demo"));
    }

    #[test]
    fn heads_the_pill_like_the_web_console() {
        assert_eq!(pipeline_headline(None, None, true).0, "Running…");
        assert_eq!(pipeline_headline(None, None, false), ("Not run".into(), Tone::Muted));
        assert_eq!(pipeline_headline(None, Some(&run(&[("model", "ok"), ("always", "error")])), false), ("1 failing".into(), Tone::Error));
        assert_eq!(pipeline_headline(None, Some(&run(&[("model", "ok"), ("review", "warn")])), false).0, "1 to review");
        assert_eq!(pipeline_headline(None, Some(&run(&[("model", "ok"), ("proof", "skipped")])), false).0, "No failures · 1 skipped");
        assert_eq!(pipeline_headline(None, Some(&run(&[("model", "ok")])), false), ("All green".into(), Tone::Ok));
    }

    #[test]
    fn derives_phase_states() {
        let states = phase_states(None, None, None);
        assert!(states.values().all(|state| *state == PhaseState::Todo));
        let states = phase_states(None, None, Some(&run(&[("model", "ok"), ("always", "ok"), ("sometimes", "ok"), ("replay", "ok"), ("types", "warn")])));
        assert_eq!(states["verify"], PhaseState::Done);
        assert_eq!(states["build"], PhaseState::Warn);
    }
}
