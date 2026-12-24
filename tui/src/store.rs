//! Console state shared by every view: the catalog, the workspace repositories, the chosen
//! repository, each repository's specs and status, the setup checklist, the checks in flight
//! and the session's jobs. As in the web console's `store.ts`, nothing from a repository is
//! written to disk.

use std::collections::HashMap;
use std::time::Instant;

use crate::api::{ApiError, Catalog, Repo, Runtime, SpecsPayload};
use crate::live::LiveState;
use crate::status::{RepoDot, RepoState, RepoStatus, SetupStatus, StageLine, StageStatus};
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

    /// From a payload's `status` field: `error` and `warn` keep their meaning, a `partial` backup
    /// is a warning, and the rest is ok.
    pub fn from_status(status: &str) -> JobStatus {
        match status {
            "error" => JobStatus::Error,
            "warn" | "partial" => JobStatus::Warn,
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

/// The kinds of the jobs this app starts that run the verification stages, which take a
/// while: a check and a sign-off.
pub const CHECK_JOB: &str = "Check";
pub const SIGN_OFF_JOB: &str = "Sign off";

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
    /// Each repository's status, as loaded so far.
    pub statuses: HashMap<String, Remote<RepoStatus>>,
    /// The chosen repository's setup checklist.
    pub setup: Remote<SetupStatus>,
    /// The verification tools are being probed again.
    pub probing: bool,
    pub running: RunningRepos,
    pub jobs: Vec<Job>,
    pub live: LiveState,
    /// This console's id on the live stream: its own checks come back tagged with it.
    pub tab_id: String,
    /// `http://127.0.0.1:PORT`, once connected.
    pub console_url: String,
    /// Whether this process started the console (and stops it on exit).
    pub own_console: bool,
    /// Show Quint: on the Spec screen every rule's description is open, with its Quint blocks.
    pub quint: bool,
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
            statuses: HashMap::new(),
            setup: Remote::NotAsked,
            probing: false,
            running: RunningRepos::default(),
            jobs: Vec::new(),
            live: LiveState::Connecting,
            tab_id,
            quint: false,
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

    /// The chosen repository's status, as loaded so far.
    pub fn current_status(&self) -> &Remote<RepoStatus> {
        static NOT_ASKED: Remote<RepoStatus> = Remote::NotAsked;
        self.statuses.get(&self.repo).unwrap_or(&NOT_ASKED)
    }

    /// The chosen repository's status, once it arrived.
    pub fn status(&self) -> Option<&RepoStatus> {
        self.current_status().ready()
    }

    /// Why the chosen repository takes no new spec, sign-off or skill link; None while it does,
    /// or before its status arrived.
    pub fn read_only(&self) -> Option<&str> {
        self.status().and_then(|status| status.read_only.as_deref())
    }

    /// Whether a check runs in a repository: one this console saw start, or its status says so.
    pub fn is_running(&self, id: &str) -> bool {
        self.running.has(id) || self.statuses.get(id).and_then(Remote::ready).is_some_and(|status| status.state == RepoState::Running)
    }

    /// A repository's dot in the left column and the picker: running first, then the chosen
    /// repository's status, else what the repository list said.
    pub fn dot(&self, repo: &Repo) -> RepoDot {
        if self.running.has(&repo.id) {
            return RepoDot::Running;
        }
        match self.status() {
            Some(status) if repo.id == self.repo => RepoDot::of(status.state),
            _ => RepoDot::from_id(&repo.dot),
        }
    }

    pub fn running_jobs(&self) -> usize {
        self.jobs.iter().filter(|job| job.status == JobStatus::Running).count()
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
/// `ship`) from the repository, its specs and the stages of its last check.
pub fn phase_states(repo: Option<&Repo>, specs: Option<&SpecsPayload>, stages: Option<&[StageLine]>) -> HashMap<&'static str, PhaseState> {
    let stage = |id: &str| stages.and_then(|stages| stages.iter().find(|stage| stage.stage == id)).map(|stage| stage.status);
    let of_stages = |ids: &[&str]| -> PhaseState {
        if stages.is_none() {
            return PhaseState::Todo;
        }
        let statuses: Vec<Option<StageStatus>> = ids.iter().map(|id| stage(id)).collect();
        if statuses.contains(&Some(StageStatus::Error)) {
            PhaseState::Error
        } else if statuses.contains(&Some(StageStatus::Warn)) {
            PhaseState::Warn
        } else if statuses.iter().all(|status| *status == Some(StageStatus::Ok)) {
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

    fn stages(statuses: &[(&str, StageStatus)]) -> Vec<StageLine> {
        statuses.iter().map(|(stage, status)| StageLine { stage: stage.to_string(), title: String::new(), status: *status, reason: String::new() }).collect()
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
    fn derives_phase_states() {
        let states = phase_states(None, None, None);
        assert!(states.values().all(|state| *state == PhaseState::Todo));
        let run = stages(&[("model", StageStatus::Ok), ("always", StageStatus::Ok), ("sometimes", StageStatus::Ok), ("replay", StageStatus::Ok), ("types", StageStatus::Warn)]);
        let states = phase_states(None, None, Some(&run));
        assert_eq!(states["verify"], PhaseState::Done);
        assert_eq!(states["build"], PhaseState::Warn);
    }
}
