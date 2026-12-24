//! The console's HTTP API, typed: every route in the routes table of `docs/agent-atlas.md` and
//! every local action, as the web console's `api.ts` calls them.
//!
//! Reads are plain GETs. A local action is a POST with a JSON body that carries
//! `confirm: true`, the page token in `x-agent-atlas-token` and this console's own `Origin`;
//! each action method takes a [`Confirmed`], which only the confirm dialog
//! (`widgets::confirm`) can make, so nothing is written without the user's yes.
//!
//! The token comes from the console page (`GET /`) and lives only inside [`Client`]: it is
//! never printed, logged, written to disk or shown, and `Debug` hides it.
//!
//! Errors carry the server's own message ([`ApiError`]), as the web console shows it; a
//! refusal's body stays available for views that need more than the message (the stages of a
//! refused sign-off, say).

use std::collections::BTreeMap;
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::de::{DeserializeOwned, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::codec::{base64url, query};
use crate::http::{self, Origin, Response};
use crate::line_diff::DiffLine;
use crate::status::{RepoStatus, ReplayPayload, SetupStatus};
use crate::widgets::confirm::Confirmed;

/// The header that carries the page token on local actions and token reads.
pub const TOKEN_HEADER: &str = "x-agent-atlas-token";
/// The live check events, as server-sent events.
pub const EVENTS_PATH: &str = "/api/console/events";

/// Plain reads: most answer at once; a probe or a check runs tools.
const READ_TIMEOUT: Duration = Duration::from_secs(120);
/// The 10-stage check and the sign-off run every pinned tool.
const CHECK_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const ACTION_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// What a refused token request reads as when the console restarted since the token was read.
/// The server's own words ask to reload a page.
const RESTARTED: &str = "The console restarted. Try again.";

// ---- errors ------------------------------------------------------------------------------

/// A failed request: the HTTP status (0 when the console did not answer) and the message to
/// show, which is the server's own when it sent one.
#[derive(Clone, Debug, PartialEq)]
pub struct ApiError {
    pub status: u16,
    pub message: String,
    /// The decoded body of a refusal, when it was JSON.
    pub body: Option<Value>,
}

impl ApiError {
    fn new(status: u16, message: impl Into<String>) -> ApiError {
        ApiError { status, message: message.into(), body: None }
    }

    /// 409: the file or the notes changed since they were loaded, or a sign-off was refused.
    pub fn is_conflict(&self) -> bool {
        self.status == 409
    }

    /// The refusal's body as a payload type, when it has that shape.
    pub fn body_as<T: DeserializeOwned>(&self) -> Option<T> {
        self.body.clone().and_then(|body| serde_json::from_value(body).ok())
    }
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ApiError {}

pub type ApiResult<T> = Result<T, ApiError>;

fn transport(error: std::io::Error) -> ApiError {
    ApiError::new(0, format!("The console did not answer: {error}"))
}

/// The body as `T`, as the web console's `readJson`: a non-2xx answer whose JSON says
/// `status: "error"` is an error with its message; text that is not JSON is an error with its
/// start; anything else decodes as `T`.
pub fn decode<T: DeserializeOwned>(response: &Response) -> ApiResult<T> {
    let value: Value = match serde_json::from_slice(&response.body) {
        Ok(value) => value,
        Err(_) => {
            let text = response.text();
            let start: String = text.chars().take(200).collect();
            let message = if start.trim().is_empty() { format!("The console answered {}", response.status) } else { start };
            return Err(ApiError::new(response.status, message));
        }
    };
    if !response.ok() && value.get("status").and_then(Value::as_str) == Some("error") {
        let message = value.get("message").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| format!("The console answered {}", response.status));
        return Err(ApiError { status: response.status, message, body: Some(value) });
    }
    serde_json::from_value(value.clone()).map_err(|error| ApiError { status: response.status, message: format!("This terminal console cannot read the answer: {error}"), body: Some(value) })
}

// ---- the token ---------------------------------------------------------------------------

/// The console page's token. Never printed: `Debug` hides it and nothing exposes it outside
/// this module but the request headers.
#[derive(Clone, PartialEq, Eq)]
pub struct Token(String);

impl fmt::Debug for Token {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Token(hidden)")
    }
}

/// The token in `<meta name="agent-atlas-token" content="...">`: 16 to 256 URL-safe characters.
pub fn parse_token(html: &str) -> Option<Token> {
    const NAME: &str = r#"name="agent-atlas-token""#;
    let at = html.find(NAME)?;
    let tag_start = html[..at].rfind('<')?;
    let tag_end = at + html[at..].find('>')?;
    let tag = &html[tag_start..tag_end];
    let content = tag.find(r#"content=""#)? + r#"content=""#.len();
    let value = &tag[content..content + tag[content..].find('"')?];
    let valid = (16..=256).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    valid.then(|| Token(value.to_string()))
}

// ---- lenient decoding helpers --------------------------------------------------------------

/// A JSON object whose values may be any scalar, kept in the server's order as strings
/// (`skills.policy` mixes strings and booleans; install maps are strings).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Pairs(pub Vec<(String, String)>);

impl Pairs {
    pub fn get(&self, key: &str) -> Option<&str> {
        self.0.iter().find(|(name, _)| name == key).map(|(_, value)| value.as_str())
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &str)> {
        self.0.iter().map(|(key, value)| (key.as_str(), value.as_str()))
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }
}

/// A JSON value as one line of text: strings as they are, anything else as JSON.
pub fn value_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

impl<'de> Deserialize<'de> for Pairs {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Pairs, D::Error> {
        struct PairsVisitor;
        impl<'de> Visitor<'de> for PairsVisitor {
            type Value = Pairs;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an object")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Pairs, A::Error> {
                let mut out = Vec::new();
                while let Some((key, value)) = map.next_entry::<String, Value>()? {
                    out.push((key, value_text(&value)));
                }
                Ok(Pairs(out))
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Pairs, E> {
                Ok(Pairs::default())
            }
        }
        deserializer.deserialize_any(PairsVisitor)
    }
}

// ---- payloads: the catalog -----------------------------------------------------------------

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct AppInfo {
    pub name: String,
    pub version: String,
    pub tagline: String,
    pub safety: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Stage {
    pub id: String,
    pub title: String,
    pub tool: String,
    pub detail: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Phase {
    pub id: String,
    pub title: String,
    pub command: String,
    pub gate: String,
    pub output: String,
    pub skills: Vec<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Skill {
    pub id: String,
    pub name: String,
    pub path: String,
    pub purpose: String,
    pub load_when: String,
    pub lines: u64,
    pub installs: Pairs,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct DefaultSkill {
    pub id: String,
    pub repository: String,
    pub license: String,
    pub pinned_commit: String,
    pub purpose: String,
    pub installs: Pairs,
    pub not_applicable: Vec<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct SkillPack {
    pub id: String,
    pub repository: String,
    pub pinned_commit: String,
    pub license: String,
    pub purpose: String,
    pub included: u64,
    pub excluded: u64,
    pub install: Pairs,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Skills {
    pub policy: Pairs,
    pub source: String,
    pub license: String,
    pub first_party: Vec<Skill>,
    pub defaults: Vec<DefaultSkill>,
    pub packs: Vec<SkillPack>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Toolchain {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub ring: String,
    pub version: String,
    pub purpose: String,
    pub provides: Vec<Value>,
    pub license: String,
    pub traps: u64,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Workflow {
    pub id: String,
    pub name: String,
    pub profiles: Vec<String>,
    pub bundles: Vec<String>,
    pub sequence: Vec<Value>,
    pub command: String,
    /// `"false"`, `"true"` or `"false_until_confirmed"`.
    pub writes: String,
    pub requires: Vec<Value>,
    pub output: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Blueprint {
    pub id: String,
    pub name: String,
    pub summary: String,
    pub privacy: String,
    pub stack: Pairs,
    pub specs: Vec<String>,
    pub skills: Vec<String>,
    pub bundles: Vec<String>,
    pub pipeline: Vec<String>,
    pub command: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Harness {
    pub id: String,
    pub name: String,
    pub command: Option<String>,
    pub capabilities: Vec<String>,
    pub smoke: Value,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Provider {
    pub id: String,
    pub name: String,
    pub env: Option<String>,
    pub endpoint_env: Option<String>,
    pub clients: Vec<String>,
    pub class: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Bundle {
    pub id: String,
    pub name: String,
    pub description: String,
    pub servers: Vec<String>,
    pub high_risk: bool,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub bundles: Vec<String>,
    pub workflows: Vec<String>,
    pub default_chain: Option<String>,
    pub mutation_policy: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct MarketplaceEntry {
    pub id: String,
    pub name: String,
    pub slug: String,
    pub repository: String,
    pub profile: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct McpServer {
    pub id: String,
    pub name: String,
    pub owner: String,
    pub transport: String,
    pub state: String,
    pub capability: String,
    pub clients: Vec<String>,
    pub notes: String,
}

/// `/api/console/catalog`: stages, phases, skills, toolchains, workflows, blueprints,
/// harnesses, providers, bundles, profiles and MCP servers.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Catalog {
    pub schema_version: u64,
    pub app: AppInfo,
    pub generated_at: String,
    pub counts: BTreeMap<String, u64>,
    pub stages: Vec<Stage>,
    pub phases: Vec<Phase>,
    pub skills: Skills,
    pub toolchains: Vec<Toolchain>,
    pub workflows: Vec<Workflow>,
    pub blueprints: Vec<Blueprint>,
    pub harnesses: Vec<Harness>,
    pub providers: Vec<Provider>,
    pub bundles: Vec<Bundle>,
    pub profiles: Vec<Profile>,
    pub marketplace: Vec<MarketplaceEntry>,
    pub mcp_servers: Vec<McpServer>,
}

// ---- payloads: the workspace ---------------------------------------------------------------

/// A workspace checkout, by scan id and name. `display` is its folder as the server shows it,
/// never an absolute path: `~/…` under the home folder, else `<workspace>/…`, `<store>` or `…/NAME`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Repo {
    pub id: String,
    pub name: String,
    pub display: String,
    #[serde(rename = "self")]
    pub is_self: bool,
    pub specs: bool,
    pub gen: bool,
    pub registry: bool,
    pub x: bool,
    pub lock: bool,
    /// The left column's dot (`none`, `running`, `failing`, `attention` or `green`) and its
    /// words; empty from an older server. See [`crate::status::RepoDot`].
    pub dot: String,
    pub dot_label: String,
}

/// `/api/console/repos`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Repos {
    pub status: String,
    pub root: String,
    pub repos: Vec<Repo>,
}

/// `/api/console/runtime`. `shell` names what started the console: `desktop`, `tui` or `none`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Runtime {
    pub status: String,
    pub name: String,
    pub version: String,
    pub node: String,
    pub platform: String,
    pub started_at: String,
    pub desktop: bool,
    pub shell: Option<String>,
}

/// `/healthz`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Health {
    pub ok: bool,
    pub name: String,
    pub version: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct OverviewCommands {
    pub setup: String,
    pub doctor: String,
    pub fleet: String,
    pub marketplace: String,
    pub sync: String,
}

/// `/api/overview`: the redacted machine inventory.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Overview {
    pub app: AppInfo,
    pub generated_at: String,
    pub counts: BTreeMap<String, u64>,
    pub providers: Vec<Provider>,
    pub harnesses: Vec<Harness>,
    pub bundles: Vec<Bundle>,
    pub marketplace: Vec<MarketplaceEntry>,
    pub profiles: Vec<Profile>,
    pub commands: OverviewCommands,
}

// ---- payloads: specs -----------------------------------------------------------------------

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct QuintBlock {
    pub code: String,
    pub start_line: u64,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Declaration {
    pub name: String,
    /// What the declaration does in the spec: state, event, invariant, witness, …
    pub role: String,
    pub line: u64,
    pub column: u64,
    pub signature: String,
    pub params: Vec<Value>,
    pub return_type: Option<String>,
    pub target: Option<String>,
    pub raw: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Rule {
    pub story: String,
    pub heading: String,
    /// `Story: <story> / <heading>`: how the server names a rule.
    pub key: String,
    pub prose: String,
    pub quint_blocks: Vec<QuintBlock>,
    pub declarations: Vec<Declaration>,
    pub mentions: Vec<String>,
    pub line: u64,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Story {
    pub title: String,
    pub text: String,
    pub line: u64,
    pub rules: Vec<Rule>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct GraphNode {
    pub id: String,
    pub label: String,
    /// `initial`, `mode`, `goal` or `rule`.
    pub kind: String,
    pub rule_key: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct GraphEdge {
    pub id: String,
    pub from: String,
    pub to: String,
    pub label: String,
    pub guard: Option<String>,
    pub rule_key: String,
    pub has_effects: bool,
    pub has_sender: bool,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct GraphProperty {
    pub name: String,
    /// For goals: `sometimes` or `leadsTo`.
    pub kind: Option<String>,
    pub rule_key: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct StateGraph {
    pub module_name: String,
    pub file: String,
    pub state_type: Option<String>,
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
    pub invariants: Vec<GraphProperty>,
    pub goals: Vec<GraphProperty>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct LiterateSpec {
    pub file: String,
    pub module_name: String,
    pub owner: Option<String>,
    pub title: String,
    pub intro: String,
    pub stories: Vec<Story>,
    pub rules: Vec<Rule>,
    pub graph: StateGraph,
    pub lines: u64,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct SpecIssue {
    pub file: String,
    pub path: String,
    pub message: String,
    pub line: Option<u64>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct ReviewFinding {
    pub kind: String,
    pub spec_file: Option<String>,
    pub key: String,
    pub detail: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Review {
    pub lock_present: bool,
    pub findings: Vec<ReviewFinding>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct RegistryEntry {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub tool: String,
    pub status: String,
    pub gate: String,
    pub covers: Vec<String>,
    pub check: Vec<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Registry {
    pub present: bool,
    pub entries: Vec<RegistryEntry>,
    pub issues: Vec<Value>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct SpecConfig {
    pub spec_dir: String,
    pub exclude: Vec<String>,
    pub owners: Pairs,
    pub mode: String,
    pub cache_dir: String,
    pub stages: Value,
    pub source: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct RepoRef {
    pub id: String,
    pub name: String,
    pub display: String,
}

/// `/api/console/specs?repo=`: one checkout's literate specs, review findings and registry.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct SpecsPayload {
    pub status: String,
    pub repo: RepoRef,
    pub config: SpecConfig,
    pub specs: Vec<LiterateSpec>,
    pub issues: Vec<SpecIssue>,
    pub review: Review,
    pub registry: Registry,
}

/// `/api/console/spec-source`: one spec's Markdown and the hash to save it against.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct SpecSource {
    pub status: String,
    pub file: String,
    pub content: String,
    pub base: String,
}

/// `/api/console/spec-rule`: one rule's section, its line, its hash and the file's line ending.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct SpecRule {
    pub status: String,
    pub file: String,
    pub rule: String,
    pub line: u64,
    pub base: String,
    pub content: String,
    /// `lf` or `crlf`.
    pub eol: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct LockInfo {
    pub file: String,
    pub commit: Option<String>,
    pub date: Option<String>,
    pub subject: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Dependency {
    pub symbol: String,
    pub spec: String,
    pub key: String,
}

/// One review finding as a line diff against the signed-off text.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct FindingDiff {
    pub spec: Option<String>,
    pub key: String,
    pub path: String,
    pub section: String,
    pub kinds: Vec<String>,
    pub lines: Vec<DiffLine>,
    pub added: u64,
    pub removed: u64,
    pub reason: Option<String>,
    pub dependency: Option<Dependency>,
    pub compares: Option<String>,
    pub truncated: Option<bool>,
}

/// `/api/console/review-diff?repo=`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct ReviewDiff {
    pub status: String,
    pub repo: String,
    pub lock: LockInfo,
    pub reason: Option<String>,
    pub diffs: Vec<FindingDiff>,
}

// ---- payloads: prototypes ------------------------------------------------------------------

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Prototype {
    pub name: String,
    pub file: String,
    pub bytes: u64,
    pub modified: String,
    pub title: Option<String>,
    pub question: Option<String>,
}

/// A note on a prototype, as `prototype/notes.json` keeps it.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct PrototypeNote {
    pub id: String,
    pub prototype: String,
    pub selector: String,
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub comment: String,
    /// `open` or `done`.
    pub status: String,
    pub created_at: String,
}

/// `/api/console/prototypes?repo=`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Prototypes {
    pub status: String,
    pub repo: String,
    /// Whether the checkout has a `prototype/` folder.
    pub folder: bool,
    pub prototypes: Vec<Prototype>,
    pub skipped: u64,
    pub notes: Vec<PrototypeNote>,
    /// The notes file's hash, to save against.
    pub base: String,
    pub issue: Option<String>,
}

// ---- payloads: the simulator ---------------------------------------------------------------

/// A value in a simulated state, as the server shapes Quint's.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SimNode {
    Bool { value: bool },
    Int { value: String },
    Str { value: String },
    List { items: Vec<SimNode> },
    Set { items: Vec<SimNode> },
    Tuple { items: Vec<SimNode> },
    Map { entries: Vec<(SimNode, SimNode)> },
    Record { fields: Vec<(String, SimNode)> },
    Variant { tag: String, value: Option<Box<SimNode>> },
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct SimParam {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct SimCandidate {
    pub args: Vec<Value>,
    pub label: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct SimEvent {
    pub name: String,
    pub params: Vec<SimParam>,
    pub guard: Option<String>,
    pub rule_key: Option<String>,
    pub unsupported: Option<String>,
    pub candidates: Option<u64>,
    pub enabled: Option<Vec<SimCandidate>>,
    pub more: Option<u64>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct SimProperty {
    pub name: String,
    /// `always`, `step`, `sometimes` or `leadsTo`.
    pub kind: String,
    pub rule_key: Option<String>,
    /// `None` when the simulator cannot tell.
    pub holds: Option<bool>,
    pub note: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct SimStep {
    pub event: String,
    pub args: Vec<Value>,
    pub label: String,
    pub rule_key: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct QuintInfo {
    pub available: bool,
    pub install: Option<String>,
}

/// `/api/console/simulate`: the state after a history of events, its properties and what can
/// happen next. `status` is `ok`, `unavailable` (no Quint) or `error`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Simulation {
    pub status: String,
    pub kind: Option<String>,
    pub repo: Option<String>,
    pub spec: Option<String>,
    pub title: Option<String>,
    pub machine: Option<bool>,
    pub quint: Option<QuintInfo>,
    pub max_steps: Option<u64>,
    #[serde(rename = "stateType")]
    pub state_type: Option<String>,
    pub steps: Vec<SimStep>,
    pub state: Option<SimNode>,
    pub invariants: Vec<SimProperty>,
    pub goals: Vec<SimProperty>,
    pub events: Vec<SimEvent>,
    pub duration_ms: Option<u64>,
    pub message: Option<String>,
    pub detail: Option<String>,
    /// For a refused history: the 1-based step that was not possible.
    pub step: Option<u64>,
}

/// The simulator's answer with its HTTP status: a refusal (400), a busy simulator (429) or a
/// failure (500 and up) keeps its body, as the web console's dock shows it.
#[derive(Clone, Debug, PartialEq)]
pub struct SimReply {
    pub http_status: u16,
    pub body: Simulation,
}

impl SimReply {
    /// Worth asking again: the simulator was busy or failed, not the history.
    pub fn retry(&self) -> bool {
        self.http_status == 429 || self.http_status >= 500
    }
}

/// One step of a history: an event and its arguments, sent as `[event, ...args]`.
#[derive(Clone, Debug, PartialEq)]
pub struct Move {
    pub event: String,
    pub args: Vec<Value>,
}

impl<'de> Deserialize<'de> for Move {
    /// From the `[event, ...args]` form a replay answers with.
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Move, D::Error> {
        let mut values = Vec::<Value>::deserialize(deserializer)?.into_iter();
        match values.next() {
            Some(Value::String(event)) => Ok(Move { event, args: values.collect() }),
            _ => Err(serde::de::Error::custom("a move starts with the name of its event")),
        }
    }
}

/// The `history` query value: the moves as JSON, base64url without padding.
pub fn encode_history(history: &[Move]) -> String {
    let moves: Vec<Value> = history.iter().map(|step| Value::Array(std::iter::once(Value::String(step.event.clone())).chain(step.args.iter().cloned()).collect())).collect();
    base64url(Value::Array(moves).to_string().as_bytes())
}

// ---- payloads: the machine -----------------------------------------------------------------

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct ToolchainCheck {
    pub id: String,
    pub status: String,
    pub detail: String,
    pub ring: Option<String>,
    pub pinned: Option<String>,
    pub minimum: Option<String>,
    pub version: Option<String>,
    pub provides: Vec<Value>,
}

/// `/api/console/toolchains`: what this machine has of the pinned tools.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Toolchains {
    pub status: String,
    pub checks: Vec<ToolchainCheck>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct PlanRow {
    pub skill: String,
    pub harness: String,
    pub status: String,
    pub action: String,
}

/// `/api/console/skills-plan`: where each default skill is installed.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct SkillsPlan {
    pub status: String,
    pub rows: Vec<PlanRow>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct LinkOp {
    pub kind: String,
    pub path: String,
    pub status: String,
    pub detail: String,
    pub target: Option<String>,
}

/// `/api/console/link-plan` and the `skills-link` action: what linking does, or did.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct LinkResult {
    pub kind: String,
    pub status: String,
    pub applied: bool,
    pub agents: Vec<String>,
    pub skills: Vec<String>,
    pub ops: Vec<LinkOp>,
    pub message: Option<String>,
    /// Why the repository takes no links; the plan still lists what it would do.
    pub read_only: Option<String>,
}

/// `/api/console/scaffold-plan` and the `scaffold` action.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct ScaffoldResult {
    pub kind: String,
    pub status: String,
    pub applied: bool,
    pub target: String,
    pub files: Vec<String>,
    pub next_steps: Vec<String>,
    pub message: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct WorktreeRegistry {
    pub present: bool,
    pub entries: u64,
    pub ignored: Option<u64>,
    pub problem: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct WorktreeSummary {
    pub main: u64,
    pub registered: u64,
    pub unregistered: u64,
    pub missing: u64,
    pub orphaned: u64,
}

/// A worktree by folder name, with its path from the repository (none when far away).
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct WorktreeRow {
    pub name: String,
    #[serde(rename = "where")]
    pub location: Option<String>,
    pub branch: String,
    pub head: String,
    pub base: String,
    pub base_commit: String,
    pub agent: String,
    pub why: String,
    pub created_at: String,
    /// `main`, `registered`, `unregistered`, `missing` or `orphaned`.
    pub state: String,
    pub current: bool,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct RepoName {
    pub id: String,
    pub name: String,
}

/// `/api/console/worktrees?repo=`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Worktrees {
    pub status: String,
    pub repo: RepoName,
    pub registry: WorktreeRegistry,
    pub summary: WorktreeSummary,
    pub worktrees: Vec<WorktreeRow>,
}

/// The read-only checks under `/api/check/`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CheckName {
    BackupPlan,
    Doctor,
    Fleet,
    Marketplace,
}

impl CheckName {
    pub const ALL: [CheckName; 4] = [CheckName::BackupPlan, CheckName::Doctor, CheckName::Fleet, CheckName::Marketplace];

    pub fn id(self) -> &'static str {
        match self {
            CheckName::BackupPlan => "backup-plan",
            CheckName::Doctor => "doctor",
            CheckName::Fleet => "fleet",
            CheckName::Marketplace => "marketplace",
        }
    }

    /// The title the web console's Operate section gives it.
    pub fn title(self) -> &'static str {
        match self {
            CheckName::BackupPlan => "Preview backup",
            CheckName::Doctor => "Doctor",
            CheckName::Fleet => "Fleet smoke",
            CheckName::Marketplace => "Marketplace audit",
        }
    }

    /// The same check in a terminal, to copy.
    pub fn command(self) -> &'static str {
        match self {
            CheckName::BackupPlan => "./bin/agentctl backup --dry-run",
            CheckName::Doctor => "./bin/agentctl doctor --json",
            CheckName::Fleet => "./bin/agentctl fleet smoke --json",
            CheckName::Marketplace => "./bin/agentctl marketplace audit --strict",
        }
    }
}

/// A read-only check's outcome. The server answers 503 when `status` is not `ok`; the body is
/// still this shape, and is returned as it is.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct CheckResult {
    pub kind: String,
    pub status: String,
    pub exit_code: Option<i64>,
    pub data: Option<Value>,
    pub message: Option<String>,
    pub timed_out: Option<bool>,
    pub error_code: Option<String>,
}

// ---- action results ------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct StageOutcome {
    pub stage: String,
    /// `ok`, `warn`, `error`, `info`, `skipped` or `not-installed`.
    pub status: String,
    pub reason: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct NextStep {
    pub stage: Option<String>,
    pub action: String,
}

/// The `spec-check` action: one run of the ten stages.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct StageRun {
    pub kind: String,
    pub status: String,
    pub repo: String,
    pub duration_ms: u64,
    pub stages: Vec<StageOutcome>,
    pub next: Option<NextStep>,
    pub message: Option<String>,
}

/// What most actions answer: `spec-new`, `spec-save`, `spec-rule-save`, `prototype-notes`,
/// `spec-accept`, `render` and `backup` fill the fields that apply to them.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct ActionResult {
    pub kind: String,
    pub status: String,
    pub message: String,
    /// The file written (spec-new, spec-save, spec-rule-save).
    pub file: Option<String>,
    /// The new hash to save against next time (spec-save, spec-rule-save, prototype-notes).
    pub base: Option<String>,
    /// The rule's key after the save (spec-rule-save).
    pub rule: Option<String>,
    /// Problems the saved rule still has (spec-rule-save).
    pub issues: Option<Vec<Value>>,
    /// Notes saved (prototype-notes).
    pub count: Option<u64>,
    /// The stages of a sign-off (spec-accept; also in a refusal's body).
    pub stages: Option<Vec<StageOutcome>>,
    /// render and backup: what was written.
    pub data: Option<Value>,
}

// ---- the client ----------------------------------------------------------------------------

/// The console's API on one origin, with the page token for writes.
pub struct Client {
    origin: Origin,
    token: Token,
    /// A refused request showed that the console restarted ([`Client::take_stale`]).
    stale: AtomicBool,
}

impl fmt::Debug for Client {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Client").field("origin", &self.origin).field("token", &self.token).finish()
    }
}

/// Why a console in Hub mode cannot be attached to.
const HUB_MODE: &str = "This console runs in Hub mode, which asks for a sign-in key the terminal console cannot give. Open it in a browser.";

impl Client {
    /// Read the token from the console page and make a client.
    pub fn connect(origin: Origin) -> ApiResult<Client> {
        let page = http::send(&origin, "GET", "/", &[("Accept", "text/html")], None, READ_TIMEOUT).map_err(transport)?;
        // Only Hub mode sends the console page on to a sign-in.
        if page.status == 303 && page.header("location") == Some("/signin") {
            return Err(ApiError::new(page.status, HUB_MODE));
        }
        if !page.ok() {
            return Err(ApiError::new(page.status, format!("The console page answered {}", page.status)));
        }
        let token = parse_token(&page.text()).ok_or_else(|| ApiError::new(page.status, "The console page carries no token; is this a CI Agent Sync console?"))?;
        Ok(Client { origin, token, stale: AtomicBool::new(false) })
    }

    pub fn origin(&self) -> &Origin {
        &self.origin
    }

    fn get(&self, path: &str, token: bool) -> ApiResult<Response> {
        let mut headers = vec![("Accept", "application/json")];
        if token {
            headers.push((TOKEN_HEADER, self.token.0.as_str()));
        }
        http::send(&self.origin, "GET", path, &headers, None, READ_TIMEOUT).map_err(transport)
    }

    fn get_json<T: DeserializeOwned>(&self, path: &str) -> ApiResult<T> {
        decode(&self.get(path, false)?)
    }

    fn get_text(&self, path: &str, accept: &str) -> ApiResult<String> {
        let response = http::send(&self.origin, "GET", path, &[("Accept", accept)], None, READ_TIMEOUT).map_err(transport)?;
        if response.ok() {
            Ok(response.text())
        } else {
            let text = response.text();
            let message = serde_json::from_str::<Value>(&text).ok().and_then(|value| value.get("message").and_then(Value::as_str).map(str::to_string)).unwrap_or_else(|| text.trim().chars().take(200).collect());
            Err(ApiError::new(response.status, message))
        }
    }

    /// A confirmed local action: the body with `confirm: true`, the token, a JSON type and
    /// this console's own origin (sent with every request).
    fn act<T: DeserializeOwned>(&self, _confirmed: Confirmed, name: &str, body: Value, timeout: Duration) -> ApiResult<T> {
        let mut body = match body {
            Value::Object(map) => map,
            _ => serde_json::Map::new(),
        };
        body.insert("confirm".to_string(), Value::Bool(true));
        let bytes = Value::Object(body).to_string().into_bytes();
        let path = format!("/api/action/{name}");
        let headers = [("Accept", "application/json"), ("Content-Type", "application/json"), (TOKEN_HEADER, self.token.0.as_str())];
        let response = http::send(&self.origin, "POST", &path, &headers, Some(&bytes), timeout).map_err(transport)?;
        decode(&response).map_err(|error| self.explain(error))
    }

    /// Whether the console's page now carries another token: it restarted since this client
    /// read it. Noted for [`Client::take_stale`].
    fn restarted(&self) -> bool {
        let restarted = matches!(self.console_page_ok(), Ok(false));
        if restarted {
            self.stale.store(true, Ordering::SeqCst);
        }
        restarted
    }

    /// A refused token request, said for a terminal when the console restarted.
    fn explain(&self, error: ApiError) -> ApiError {
        if error.status == 403 && self.restarted() {
            return ApiError { message: RESTARTED.into(), ..error };
        }
        error
    }

    /// Whether a refused request has shown that the console restarted, reported once. The
    /// request is not sent again: a new client sends only what is asked of it.
    pub fn take_stale(&self) -> bool {
        self.stale.swap(false, Ordering::SeqCst)
    }

    // -- pages and documents --

    /// `/`: the console page (it carries the token, so it is only read, never shown or kept).
    pub fn console_page_ok(&self) -> ApiResult<bool> {
        self.get_text("/", "text/html").map(|page| parse_token(&page).is_some_and(|token| token == self.token))
    }

    /// `/setup`: the setup wizard's page, for a browser; the terminal only checks it answers.
    pub fn setup_page_ok(&self) -> ApiResult<bool> {
        self.get_text("/setup", "text/html").map(|page| page.contains("<html") || page.contains("<!doctype") || page.contains("<!DOCTYPE"))
    }

    /// `/docs/<name>`: a document from the store's `docs/` folder, as Markdown text.
    pub fn doc(&self, name: &str) -> ApiResult<String> {
        if name.is_empty() || name.split('/').any(|part| part.is_empty() || part == "." || part == "..") {
            return Err(ApiError::new(0, "A document name is a path under docs/, without . or .."));
        }
        self.get_text(&format!("/docs/{name}"), "text/markdown, text/plain")
    }

    /// `/docs/portable-setup.md`: the local setup guide.
    pub fn portable_setup(&self) -> ApiResult<String> {
        self.doc("portable-setup.md")
    }

    /// `/healthz`.
    pub fn health(&self) -> ApiResult<Health> {
        self.get_json("/healthz")
    }

    // -- console payloads --

    pub fn catalog(&self) -> ApiResult<Catalog> {
        self.get_json("/api/console/catalog")
    }

    pub fn repos(&self) -> ApiResult<Repos> {
        self.get_json("/api/console/repos")
    }

    pub fn runtime(&self) -> ApiResult<Runtime> {
        self.get_json("/api/console/runtime")
    }

    pub fn overview(&self) -> ApiResult<Overview> {
        self.get_json("/api/overview")
    }

    /// A repository's status, as Home, the left column and the Spec screen show it.
    pub fn status(&self, repo: &str) -> ApiResult<RepoStatus> {
        self.get_json(&format!("/api/console/status?{}", query(&[("repo", repo)])))
    }

    /// The Setup checklist for a repository; `fresh` probes this machine's tools again.
    pub fn setup(&self, repo: &str, fresh: bool) -> ApiResult<SetupStatus> {
        let mut pairs = vec![("repo", repo)];
        if fresh {
            pairs.push(("fresh", "1"));
        }
        self.get_json(&format!("/api/console/setup?{}", query(&pairs)))
    }

    /// The run that broke `property` of the spec with module name `spec`, from its seed (it
    /// runs Quint, so it carries the token). An older console answers 404.
    pub fn replay(&self, repo: &str, spec: &str, property: &str, seed: &str) -> ApiResult<ReplayPayload> {
        let path = format!("/api/console/replay?{}", query(&[("repo", repo), ("spec", spec), ("property", property), ("seed", seed)]));
        decode(&self.get(&path, true)?).map_err(|error| self.explain(error))
    }

    pub fn specs(&self, repo: &str) -> ApiResult<SpecsPayload> {
        self.get_json(&format!("/api/console/specs?{}", query(&[("repo", repo)])))
    }

    pub fn spec_source(&self, repo: &str, file: &str) -> ApiResult<SpecSource> {
        self.get_json(&format!("/api/console/spec-source?{}", query(&[("repo", repo), ("file", file)])))
    }

    pub fn spec_rule(&self, repo: &str, file: &str, rule: &str) -> ApiResult<SpecRule> {
        self.get_json(&format!("/api/console/spec-rule?{}", query(&[("repo", repo), ("file", file), ("rule", rule)])))
    }

    pub fn review_diff(&self, repo: &str) -> ApiResult<ReviewDiff> {
        self.get_json(&format!("/api/console/review-diff?{}", query(&[("repo", repo)])))
    }

    pub fn prototypes(&self, repo: &str) -> ApiResult<Prototypes> {
        self.get_json(&format!("/api/console/prototypes?{}", query(&[("repo", repo)])))
    }

    /// `/api/console/prototype`: one prototype's sandboxed HTML. A terminal cannot show it; the
    /// Prototypes lens reads it only to say what it holds, and never runs anything in it.
    pub fn prototype_page(&self, repo: &str, name: &str) -> ApiResult<String> {
        self.get_text(&format!("/api/console/prototype?{}", query(&[("repo", repo), ("name", name)])), "text/html")
    }

    /// The address of a prototype for a browser on this machine: its place under Coverage in
    /// the web console. The prototype's own page (`/api/console/prototype`) is refused to a
    /// browser that opens it directly.
    pub fn prototype_url(&self, repo: &str, name: &str) -> String {
        format!("{}/#/spec?{}", self.origin.url(), query(&[("repo", repo), ("tab", "coverage"), ("proto", name)]))
    }

    /// Replay `history` on one spec's state machine (it runs Quint, so it carries the token).
    pub fn simulate(&self, repo: &str, spec: &str, history: &[Move]) -> ApiResult<SimReply> {
        let encoded = encode_history(history);
        let mut pairs = vec![("repo", repo), ("spec", spec)];
        if !history.is_empty() {
            pairs.push(("history", encoded.as_str()));
        }
        let response = self.get(&format!("/api/console/simulate?{}", query(&pairs)), true)?;
        if response.status == 403 && self.restarted() {
            return Ok(SimReply { http_status: response.status, body: Simulation { status: "error".into(), message: Some(RESTARTED.into()), ..Simulation::default() } });
        }
        match serde_json::from_slice::<Simulation>(&response.body) {
            Ok(body) => Ok(SimReply { http_status: response.status, body }),
            Err(_) => {
                let text = response.text();
                Ok(SimReply { http_status: response.status, body: Simulation { status: "error".into(), message: Some(text.chars().take(200).collect::<String>()).filter(|text| !text.trim().is_empty()).or_else(|| Some(format!("The simulator answered {}", response.status))), ..Simulation::default() } })
            }
        }
    }

    pub fn toolchains(&self) -> ApiResult<Toolchains> {
        self.get_json("/api/console/toolchains")
    }

    pub fn skills_plan(&self) -> ApiResult<SkillsPlan> {
        self.get_json("/api/console/skills-plan")
    }

    /// What `skills_link` would do, without doing it.
    pub fn link_plan(&self, repo: &str, agents: &[String], guardrails: bool) -> ApiResult<LinkResult> {
        let agents = agents.join(",");
        self.get_json(&format!("/api/console/link-plan?{}", query(&[("repo", repo), ("agents", &agents), ("guardrails", if guardrails { "1" } else { "0" })])))
    }

    /// What `scaffold` would do, without doing it.
    pub fn scaffold_plan(&self, blueprint: &str, name: &str) -> ApiResult<ScaffoldResult> {
        self.get_json(&format!("/api/console/scaffold-plan?{}", query(&[("blueprint", blueprint), ("name", name)])))
    }

    pub fn worktrees(&self, repo: &str) -> ApiResult<Worktrees> {
        self.get_json(&format!("/api/console/worktrees?{}", query(&[("repo", repo)])))
    }

    /// A read-only check. A failed check is a result with its status, not an error.
    pub fn check(&self, name: CheckName) -> ApiResult<CheckResult> {
        let response = self.get(&format!("/api/check/{}", name.id()), false)?;
        match serde_json::from_slice::<CheckResult>(&response.body) {
            Ok(result) if !result.kind.is_empty() || !result.status.is_empty() => Ok(result),
            _ => decode(&response),
        }
    }

    // -- local actions: each needs a Confirmed from the confirm dialog --

    /// Run the 10-stage check in `repo`. `tab` tags the run in the live events as this console's.
    pub fn spec_check(&self, confirmed: Confirmed, repo: &str, tab: &str) -> ApiResult<StageRun> {
        self.act(confirmed, "spec-check", serde_json::json!({ "repo": repo, "tab": tab }), CHECK_TIMEOUT)
    }

    /// Write a starter `spec/<name>/index.md`; never overwrites.
    pub fn spec_new(&self, confirmed: Confirmed, repo: &str, name: &str) -> ApiResult<ActionResult> {
        self.act(confirmed, "spec-new", serde_json::json!({ "repo": repo, "name": name }), ACTION_TIMEOUT)
    }

    /// Save a spec's Markdown; 409 when the file changed since `base` was read.
    pub fn spec_save(&self, confirmed: Confirmed, repo: &str, file: &str, content: &str, base: &str) -> ApiResult<ActionResult> {
        self.act(confirmed, "spec-save", serde_json::json!({ "repo": repo, "file": file, "content": content, "base": base }), ACTION_TIMEOUT)
    }

    /// Save one rule's section; 409 when the rule changed since `base` was read.
    pub fn spec_rule_save(&self, confirmed: Confirmed, repo: &str, file: &str, rule: &str, base: &str, content: &str) -> ApiResult<ActionResult> {
        self.act(confirmed, "spec-rule-save", serde_json::json!({ "repo": repo, "file": file, "rule": rule, "base": base, "content": content }), ACTION_TIMEOUT)
    }

    /// Save `prototype/notes.json`; 409 when it changed since `base` was read.
    pub fn prototype_notes(&self, confirmed: Confirmed, repo: &str, notes: &[PrototypeNote], base: &str) -> ApiResult<ActionResult> {
        self.act(confirmed, "prototype-notes", serde_json::json!({ "repo": repo, "notes": notes, "base": base }), ACTION_TIMEOUT)
    }

    /// Rerun every stage, then record `spec/lock.json`, keeping the unproved exceptions that still
    /// apply; refused (409, with the stages) when a stage fails.
    pub fn spec_accept(&self, confirmed: Confirmed, repo: &str) -> ApiResult<ActionResult> {
        self.act(confirmed, "spec-accept", serde_json::json!({ "repo": repo }), CHECK_TIMEOUT)
    }

    /// Link skills, `CLAUDE.md` and a `.gitignore` block into a checkout.
    pub fn skills_link(&self, confirmed: Confirmed, repo: &str, agents: &[String], guardrails: bool) -> ApiResult<LinkResult> {
        self.act(confirmed, "skills-link", serde_json::json!({ "repo": repo, "agents": agents, "guardrails": guardrails }), ACTION_TIMEOUT)
    }

    /// Copy a blueprint into a new folder under the workspace root.
    pub fn scaffold(&self, confirmed: Confirmed, blueprint: &str, name: &str) -> ApiResult<ScaffoldResult> {
        self.act(confirmed, "scaffold", serde_json::json!({ "blueprint": blueprint, "name": name }), ACTION_TIMEOUT)
    }

    /// Generate the portable artifacts under the store's `local/rendered/`.
    pub fn render(&self, confirmed: Confirmed) -> ApiResult<ActionResult> {
        self.act(confirmed, "render", serde_json::json!({}), ACTION_TIMEOUT)
    }

    /// Copy the agent configs into the Agent Sync user state directory, redacting credential values.
    pub fn backup(&self, confirmed: Confirmed) -> ApiResult<ActionResult> {
        self.act(confirmed, "backup", serde_json::json!({}), ACTION_TIMEOUT)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_token_from_the_page_meta_tag() {
        let page = r#"<html><head><meta charset="utf-8"><meta name="agent-atlas-token" content="AbC_def-0123456789xyzXYZ"></head></html>"#;
        assert_eq!(parse_token(page), Some(Token("AbC_def-0123456789xyzXYZ".into())));
        assert_eq!(parse_token(r#"<meta content="AbC_def-0123456789xyz" name="agent-atlas-token">"#), Some(Token("AbC_def-0123456789xyz".into())));
        // The page as served without a server (empty), a short value, or odd characters: no token.
        assert_eq!(parse_token(r#"<meta name="agent-atlas-token" content="">"#), None);
        assert_eq!(parse_token(r#"<meta name="agent-atlas-token" content="short">"#), None);
        assert_eq!(parse_token(r#"<meta name="agent-atlas-token" content="0123456789abcdef<script>">"#), None);
        assert_eq!(parse_token("<html>nothing</html>"), None);
    }

    #[test]
    fn hides_the_token_in_debug_output() {
        let token = Token("AbC_def-0123456789xyzXYZ".into());
        assert_eq!(format!("{token:?}"), "Token(hidden)");
        let client = Client { origin: Origin::parse("http://127.0.0.1:5000").expect("origin"), token, stale: AtomicBool::new(false) };
        assert!(!format!("{client:?}").contains("AbC_def"));
    }

    fn response(status: u16, body: &str) -> Response {
        Response { status, headers: Vec::new(), body: body.as_bytes().to_vec() }
    }

    /// A console that answers one request with `answer`.
    fn answering(answer: &'static str) -> (Origin, std::thread::JoinHandle<()>) {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let origin = Origin::parse(&format!("http://127.0.0.1:{}", listener.local_addr().expect("addr").port())).expect("origin");
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().expect("accept");
            let mut reader = BufReader::new(socket.try_clone().expect("clone"));
            let mut line = String::new();
            while reader.read_line(&mut line).expect("read") > 0 && !line.ends_with("\r\n\r\n") {}
            socket.write_all(answer.as_bytes()).expect("write");
        });
        (origin, server)
    }

    #[test]
    fn says_why_a_console_in_hub_mode_cannot_be_attached_to() {
        let connect = |answer| {
            let (origin, server) = answering(answer);
            let refused = Client::connect(origin).expect_err("refused");
            server.join().expect("server");
            (refused.status, refused.message)
        };
        assert_eq!(connect("HTTP/1.1 303 See Other\r\nLocation: /signin\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"), (303, HUB_MODE.to_string()));
        assert_eq!(connect("HTTP/1.1 303 See Other\r\nLocation: /elsewhere\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"), (303, "The console page answered 303".to_string()));
    }

    #[test]
    fn decodes_errors_with_the_server_message() {
        let refused = decode::<ActionResult>(&response(403, r#"{"status":"error","message":"Reload the wizard page and try again"}"#)).expect_err("refused");
        assert_eq!((refused.status, refused.message.as_str()), (403, "Reload the wizard page and try again"));
        let html = decode::<Health>(&response(502, "<html>Bad gateway</html>")).expect_err("not json");
        assert_eq!(html.message, "<html>Bad gateway</html>");
        let empty = decode::<Health>(&response(500, "")).expect_err("empty");
        assert_eq!(empty.message, "The console answered 500");
        // A 2xx error status is still a payload (the web console reads it the same way).
        let ok = decode::<ActionResult>(&response(200, r#"{"status":"error","message":"m"}"#)).expect("payload");
        assert_eq!(ok.status, "error");
    }

    #[test]
    fn encodes_a_history_as_the_web_console_does() {
        let history = vec![Move { event: "add".into(), args: vec![] }, Move { event: "add".into(), args: vec![] }, Move { event: "archive".into(), args: vec![Value::from(1)] }];
        assert_eq!(encode_history(&history), "W1siYWRkIl0sWyJhZGQiXSxbImFyY2hpdmUiLDFdXQ");
        assert_eq!(encode_history(&[]), "W10");
    }

    #[test]
    fn keeps_mixed_scalar_maps_in_order() {
        let pairs: Pairs = serde_json::from_str(r#"{"source":"x","copy_native_state":false,"count":3,"empty":null}"#).expect("pairs");
        assert_eq!(pairs.0, vec![("source".into(), "x".into()), ("copy_native_state".into(), "false".into()), ("count".into(), "3".into()), ("empty".into(), String::new())]);
        assert_eq!(pairs.get("count"), Some("3"));
    }
}
