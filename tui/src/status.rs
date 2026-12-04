//! The repository status contract: a mirror of `src/status-contract.ts`, which
//! `GET /api/console/status`, `/api/console/setup` and `/api/console/replay` answer with and the
//! web console draws too. The server writes every word; this console adds only relative times
//! and key hints. Unknown fields are ignored, so a newer server can say more.

use std::time::{SystemTime, UNIX_EPOCH};

use serde::Deserialize;

use crate::api::{Move, RepoRef};
use crate::theme::Tone;

// ---- the repository ----------------------------------------------------------------------

/// A repository's headline state; the server chooses the next step from it.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum RepoState {
    Running,
    NoSpecs,
    Failing,
    NeverChecked,
    Stale,
    Untested,
    ChangesWaiting,
    NotesOpen,
    AllGreen,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum StepId {
    Write,
    Check,
    Signoff,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum StepState {
    Done,
    Current,
    Todo,
    Error,
    Running,
}

/// One step of the Write, Check, Sign off stepper.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Step {
    pub id: StepId,
    pub label: String,
    pub state: StepState,
    pub detail: String,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum RuleOutcome {
    Holds,
    Broken,
    Unreached,
    Unchecked,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct RuleStatus {
    /// `Story: <title> / <heading>`, as the specs payload names the rule.
    pub key: String,
    pub heading: String,
    pub story: String,
    pub line: u64,
    pub outcome: RuleOutcome,
    pub why: String,
    pub property: Option<String>,
    /// The seed of the run that broke it (broken rules only): Replay runs it again.
    pub seed: Option<String>,
    #[serde(default)]
    pub cited_by: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct StoryStatus {
    pub title: String,
    pub line: u64,
    pub rules: u64,
    pub tested: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct RulesCount {
    pub label: String,
    pub sub: Option<String>,
    pub total: u64,
    pub hold: u64,
    /// Broken and unreached rules.
    pub broken: u64,
    pub unchecked: u64,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct StoriesCount {
    pub label: String,
    pub sub: Option<String>,
    pub total: u64,
    pub tested: u64,
}

impl StoriesCount {
    /// The citation scan behind this count left test files unread, so a missing citation proves
    /// nothing.
    pub fn citations_cut(&self) -> bool {
        self.sub.as_deref().is_some_and(|sub| sub.contains("only the first "))
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct SignoffCount {
    pub label: String,
    pub sub: Option<String>,
    pub waiting: u64,
    pub lock: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct NotesCount {
    pub label: String,
    pub sub: Option<String>,
    pub open: u64,
    pub done: u64,
    pub prototypes: u64,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Counts {
    pub rules: RulesCount,
    pub stories: StoriesCount,
    pub signoff: SignoffCount,
    pub notes: NotesCount,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ProblemKind {
    Issue,
    Rule,
    Goal,
    Stage,
    Test,
}

impl ProblemKind {
    /// The word on a problem card.
    pub fn word(self) -> &'static str {
        match self {
            ProblemKind::Issue => "Spec",
            ProblemKind::Rule => "Rule",
            ProblemKind::Goal => "Goal",
            ProblemKind::Stage => "Check",
            ProblemKind::Test => "Test",
        }
    }

    pub fn mark(self) -> (&'static str, Tone) {
        match self {
            ProblemKind::Goal => ("!", Tone::Warn),
            _ => ("✗", Tone::Error),
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Problem {
    /// Stable across redraws.
    pub id: String,
    pub kind: ProblemKind,
    /// One of the listed specs' files; absent for the whole repository.
    pub spec: Option<String>,
    /// The rule key, for kind rule and goal.
    pub rule: Option<String>,
    pub title: String,
    pub detail: String,
    pub fix: String,
    pub seed: Option<String>,
    /// Run inside the repository.
    pub command: Option<String>,
    pub route: String,
    /// From a check that ran before the specs last changed.
    pub stale: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum SpecState {
    Ok,
    Failing,
    Attention,
    Unchecked,
}

impl SpecState {
    pub fn mark(self) -> (&'static str, Tone) {
        match self {
            SpecState::Ok => ("✓", Tone::Ok),
            SpecState::Failing => ("✗", Tone::Error),
            SpecState::Attention => ("!", Tone::Warn),
            SpecState::Unchecked => ("○", Tone::Muted),
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct SpecStatus {
    /// Repository-relative: `spec/notes/index.md`.
    pub file: String,
    pub title: String,
    pub module: String,
    pub state: SpecState,
    /// One line for lists: `6 of 6 hold · 2 of 2 tested · 9 changes waiting`.
    pub label: String,
    pub rules: RulesCount,
    pub stories: StoriesCount,
    pub waiting: u64,
    pub problems: u64,
    pub route: String,
    #[serde(default)]
    pub rule_status: Vec<RuleStatus>,
    #[serde(default)]
    pub story_status: Vec<StoryStatus>,
}

impl SpecStatus {
    pub fn rule(&self, key: &str) -> Option<&RuleStatus> {
        self.rule_status.iter().find(|rule| rule.key == key)
    }

    pub fn story(&self, title: &str) -> Option<&StoryStatus> {
        self.story_status.iter().find(|story| story.title == title)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum StageStatus {
    Ok,
    Warn,
    Error,
    Skipped,
}

impl StageStatus {
    pub fn word(self) -> &'static str {
        match self {
            StageStatus::Ok => "ok",
            StageStatus::Warn => "warn",
            StageStatus::Error => "error",
            StageStatus::Skipped => "skipped",
        }
    }

    pub fn mark(self) -> (&'static str, Tone) {
        match self {
            StageStatus::Ok => ("✓", Tone::Ok),
            StageStatus::Warn => ("!", Tone::Warn),
            StageStatus::Error => ("✗", Tone::Error),
            StageStatus::Skipped => ("○", Tone::Muted),
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct StageLine {
    pub stage: String,
    pub title: String,
    pub status: StageStatus,
    pub reason: String,
}

/// A registry result from a terminal run of the whole registry.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct TestLine {
    pub id: String,
    pub status: StageStatus,
    pub detail: String,
    pub command: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum CheckState {
    Never,
    Running,
    Done,
    Stopped,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum RunSource {
    Cli,
    Console,
}

impl RunSource {
    /// Where the run was started, after "Last check 4 min ago ".
    pub fn words(self) -> &'static str {
        match self {
            RunSource::Cli => "in a terminal",
            RunSource::Console => "in the console",
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct LastCheck {
    pub run: String,
    pub at: String,
    pub source: RunSource,
    pub frozen: bool,
    /// `ok` or `error`.
    pub status: String,
    pub duration_ms: u64,
    /// All ten stages, in pipeline order (none for a run of a repository without literate specs).
    #[serde(default)]
    pub stages: Vec<StageLine>,
    pub summary: String,
    #[serde(default)]
    pub skipped: Vec<String>,
    /// The pipeline's own next step, for the agent prompt.
    pub agent_next: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct RunningCheck {
    pub run: String,
    pub at: String,
    pub source: RunSource,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct CheckTests {
    pub at: String,
    pub stale: bool,
    #[serde(default)]
    pub lines: Vec<TestLine>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct CheckInfo {
    pub state: CheckState,
    pub stale: bool,
    pub last: Option<LastCheck>,
    pub running: Option<RunningCheck>,
    pub tests: Option<CheckTests>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum NextId {
    Running,
    Write,
    Fix,
    Check,
    Test,
    Review,
    Notes,
    Done,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum NextAction {
    RunCheck,
    NewSpec,
}

/// The one primary button: always the next step.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Next {
    pub id: NextId,
    pub label: String,
    pub detail: String,
    /// A web console hash route; [`crate::app::Route::parse`] reads it.
    pub route: String,
    pub action: Option<NextAction>,
    /// The same step in a terminal, run inside the repository.
    pub command: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct StatusConfig {
    pub spec_dir: String,
    pub mode: String,
}

/// `GET /api/console/status?repo=ID`.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct RepoStatus {
    pub status: String,
    pub v: u32,
    pub repo: RepoRef,
    /// Why nothing can be written or signed off here; absent for a writable repository.
    #[serde(default)]
    pub read_only: Option<String>,
    pub generated_at: String,
    pub state: RepoState,
    /// Write, Check and Sign off.
    pub steps: Vec<Step>,
    pub counts: Counts,
    pub next: Next,
    pub check: CheckInfo,
    #[serde(default)]
    pub problems: Vec<Problem>,
    #[serde(default)]
    pub specs: Vec<SpecStatus>,
    pub config: StatusConfig,
}

impl RepoStatus {
    pub fn spec(&self, file: &str) -> Option<&SpecStatus> {
        self.specs.iter().find(|spec| spec.file == file)
    }

    /// The problems no listed spec holds: a failing stage, a failed test, or an issue elsewhere.
    pub fn repository_problems(&self) -> Vec<&Problem> {
        self.problems.iter().filter(|problem| problem.spec.as_deref().is_none_or(|file| self.spec(file).is_none())).collect()
    }

    pub fn spec_problems<'a>(&'a self, file: &'a str) -> impl Iterator<Item = &'a Problem> {
        self.problems.iter().filter(move |problem| problem.spec.as_deref() == Some(file))
    }
}

// ---- setup -------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum SetupStepId {
    Tools,
    Agents,
    Ci,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum SetupScope {
    Machine,
    Repository,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum SetupState {
    Done,
    Todo,
    Error,
}

impl SetupState {
    pub fn mark(self) -> (&'static str, Tone) {
        match self {
            SetupState::Done => ("✓", Tone::Ok),
            SetupState::Todo => ("○", Tone::Muted),
            SetupState::Error => ("✗", Tone::Error),
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct SetupStep {
    pub id: SetupStepId,
    pub label: String,
    pub optional: bool,
    pub scope: SetupScope,
    pub state: SetupState,
    pub detail: String,
    /// The command that does the step.
    pub command: Option<String>,
    /// The read-only command that shows where it stands.
    pub check: String,
    pub route: String,
}

/// `GET /api/console/setup?repo=ID`.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct SetupStatus {
    pub status: String,
    pub v: u32,
    pub repo: RepoRef,
    pub done: u32,
    pub total: u32,
    /// `2 of 3`.
    pub label: String,
    #[serde(default)]
    pub steps: Vec<SetupStep>,
    pub probed_at: String,
}

// ---- the dots in the left column ---------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RepoDot {
    None,
    Running,
    Failing,
    Attention,
    Green,
}

impl RepoDot {
    /// The `dot` of a `/api/console/repos` row; anything else (an older server) is none.
    pub fn from_id(id: &str) -> RepoDot {
        match id {
            "running" => RepoDot::Running,
            "failing" => RepoDot::Failing,
            "attention" => RepoDot::Attention,
            "green" => RepoDot::Green,
            _ => RepoDot::None,
        }
    }

    /// The picked repository's dot, from its full status (`dotOf` in the contract).
    pub fn of(state: RepoState) -> RepoDot {
        match state {
            RepoState::Running => RepoDot::Running,
            RepoState::Failing => RepoDot::Failing,
            RepoState::AllGreen => RepoDot::Green,
            RepoState::NoSpecs | RepoState::NeverChecked => RepoDot::None,
            _ => RepoDot::Attention,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            RepoDot::None => "Not checked",
            RepoDot::Running => "Checking",
            RepoDot::Failing => "Failing",
            RepoDot::Attention => "Needs you",
            RepoDot::Green => "No failures",
        }
    }

    pub fn mark(self) -> (&'static str, Tone) {
        match self {
            RepoDot::None => ("○", Tone::Muted),
            RepoDot::Running => ("●", Tone::Info),
            RepoDot::Failing => ("✗", Tone::Error),
            RepoDot::Attention => ("!", Tone::Warn),
            RepoDot::Green => ("✓", Tone::Ok),
        }
    }
}

// ---- replay ------------------------------------------------------------------------------

/// `GET /api/console/replay`: the run that broke a property, as simulator moves.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct ReplayPayload {
    pub status: String,
    pub spec: String,
    pub rule: String,
    pub property: String,
    pub seed: String,
    pub history: Vec<Move>,
    /// False when the run no longer breaks the property.
    pub reproduced: bool,
    pub message: String,
}

// ---- relative times ----------------------------------------------------------------------

/// Milliseconds since 1970 now.
pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|elapsed| elapsed.as_millis().min(i64::MAX as u128) as i64).unwrap_or(0)
}

/// An ISO 8601 time (`2026-12-03T21:53:05.649Z`, or with a `+01:00` offset) as milliseconds
/// since 1970.
pub fn parse_time(iso: &str) -> Option<i64> {
    let bytes = iso.as_bytes();
    if bytes.len() < 20 || !iso.is_ascii() {
        return None;
    }
    let number = |from: usize, to: usize| -> Option<i64> {
        let part = iso.get(from..to)?;
        part.bytes().all(|b| b.is_ascii_digit()).then(|| part.parse().ok()).flatten()
    };
    let separators = [(4, b'-'), (7, b'-'), (10, b'T'), (13, b':'), (16, b':')];
    if separators.iter().any(|(at, byte)| bytes[*at] != *byte) {
        return None;
    }
    let (year, month, day) = (number(0, 4)?, number(5, 7)?, number(8, 10)?);
    let (hour, minute, second) = (number(11, 13)?, number(14, 16)?, number(17, 19)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let mut rest = &iso[19..];
    let mut millis = 0;
    if let Some(fraction) = rest.strip_prefix('.') {
        let digits = fraction.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 {
            return None;
        }
        let first_three = format!("{:0<3}", &fraction[..digits.min(3)]);
        millis = first_three.parse().ok()?;
        rest = &fraction[digits..];
    }
    let offset_minutes = match rest {
        "Z" => 0,
        _ => {
            let sign = match rest.as_bytes().first() {
                Some(b'+') => 1,
                Some(b'-') => -1,
                _ => return None,
            };
            if rest.len() != 6 || rest.as_bytes()[3] != b':' {
                return None;
            }
            let hours: i64 = rest.get(1..3)?.parse().ok()?;
            let minutes: i64 = rest.get(4..6)?.parse().ok()?;
            sign * (hours * 60 + minutes)
        }
    };
    // Days from the civil date (H. Hinnant's algorithm), then the time of day.
    let shifted = if month <= 2 { year - 1 } else { year };
    let era = shifted.div_euclid(400);
    let year_of_era = shifted - era * 400;
    let day_of_year = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468;
    Some(((days * 86_400 + hour * 3_600 + minute * 60 + second) - offset_minutes * 60) * 1_000 + millis)
}

/// A past moment in words, as the web console's `ago`: "just now", "4 min ago", "3 h ago",
/// "2 days ago".
pub fn ago(iso: &str, now_ms: i64) -> String {
    let Some(then) = parse_time(iso) else {
        return "just now".into();
    };
    let round = |value: i64, per: i64| (value + per / 2) / per;
    let seconds = round((now_ms - then).max(0), 1_000);
    if seconds < 45 {
        return "just now".into();
    }
    let minutes = round(seconds, 60);
    if minutes < 60 {
        return format!("{minutes} min ago");
    }
    let hours = round(minutes, 60);
    if hours < 36 {
        return format!("{hours} h ago");
    }
    let days = round(hours, 24);
    format!("{days} day{} ago", if days == 1 { "" } else { "s" })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_iso_times() {
        assert_eq!(parse_time("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_time("2026-12-03T21:53:05.649Z"), Some(1_796_334_785_649));
        assert_eq!(parse_time("2026-12-03T22:53:05.649+01:00"), parse_time("2026-12-03T21:53:05.649Z"));
        assert_eq!(parse_time("2024-02-29T12:00:00Z"), Some(1_709_208_000_000));
        for bad in ["", "yesterday", "2026-13-01T00:00:00Z", "2026-12-03 21:53:05Z", "2026-12-03T21:53:05", "2026-12-03T21:53:05.Z"] {
            assert_eq!(parse_time(bad), None, "{bad}");
        }
    }

    #[test]
    fn says_how_long_ago_as_the_web_console_does() {
        let at = "2026-12-03T12:00:00Z";
        let then = parse_time(at).expect("time");
        let after = |seconds: i64| ago(at, then + seconds * 1_000);
        assert_eq!(after(-60), "just now");
        assert_eq!(after(44), "just now");
        assert_eq!(after(45), "1 min ago");
        assert_eq!(after(4 * 60), "4 min ago");
        assert_eq!(after(59 * 60 + 29), "59 min ago");
        assert_eq!(after(3 * 3_600), "3 h ago");
        assert_eq!(after(35 * 3_600), "35 h ago");
        assert_eq!(after(36 * 3_600), "2 days ago");
        assert_eq!(after(26 * 86_400), "26 days ago");
        assert_eq!(ago("nonsense", then), "just now");
    }

    #[test]
    fn dots_the_picked_repository_from_its_state() {
        assert_eq!(RepoDot::of(RepoState::Running), RepoDot::Running);
        assert_eq!(RepoDot::of(RepoState::Failing), RepoDot::Failing);
        assert_eq!(RepoDot::of(RepoState::AllGreen), RepoDot::Green);
        assert_eq!(RepoDot::of(RepoState::NoSpecs), RepoDot::None);
        assert_eq!(RepoDot::of(RepoState::NeverChecked), RepoDot::None);
        for state in [RepoState::Stale, RepoState::Untested, RepoState::ChangesWaiting, RepoState::NotesOpen] {
            assert_eq!(RepoDot::of(state), RepoDot::Attention);
        }
        assert_eq!(RepoDot::from_id("green").label(), "No failures");
        assert_eq!(RepoDot::from_id(""), RepoDot::None);
    }
}
