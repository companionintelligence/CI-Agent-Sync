//! The simulator of Try it: it steps through a spec's state machine and shows the state, the
//! invariants and the goals after each step. Quint runs on the console's server, which keeps
//! no session, so the history is kept here and sent whole with every request: Back is the same
//! history without its last step. Each spec's run is kept while the terminal console is open,
//! and a replayed run (`replay=SEED`) starts it anew.

use std::collections::{HashMap, HashSet};

use ratatui::style::Style;
use ratatui::text::{Line, Span};

use crate::api::{ApiResult, LiterateSpec, Move, SimEvent, SimNode, SimProperty, SimReply, Simulation};
use crate::status::ReplayPayload;
use crate::text;
use crate::theme::Tone;
use crate::views::{plural, Ctx, RenderCtx, ViewId};
use crate::widgets::page::{hanging, with_right, PageBuilder};
use crate::widgets;

/// A list, set or map shows this many members before a count of the rest.
const MEMBERS: usize = 100;
/// Branches of the state deeper than this start closed.
const OPEN_DEPTH: usize = 2;
/// The most values of a state drawn.
const VALUES: usize = 600;
/// A value longer than this many characters shows as a branch.
const INLINE: usize = 64;

const NOT_BROKEN: &str = "This rule is not broken on the last check, so there is nothing to replay.";

fn needs_newer_console(seed: &str) -> String {
    format!("Replay needs a newer console: restart it from an up-to-date checkout. Seed {seed}.")
}

/// What the arrows can be on in the simulator.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Control {
    Fire { event: String, label: String },
    Back,
    Reset,
    /// Go back to the first steps of the history, this many.
    Step(usize),
    Property { goal: bool, name: String },
    Branch(String),
    /// Quint's output of the failure.
    Output,
    Retry,
    /// The command that installs Quint.
    Install,
}

/// A run to ask the server to replay: the property that broke, from its seed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ask {
    pub property: String,
    pub seed: String,
}

/// What Try again does.
#[derive(Clone, Debug, PartialEq)]
enum Again {
    Load(Vec<Move>),
    Replay(Ask),
}

/// The last request's failure, with the history it asked for.
#[derive(Clone, Debug)]
struct Failure {
    message: String,
    detail: Option<String>,
    attempt: Vec<Move>,
    again: Option<Again>,
}

/// Where a run lives: its repository and spec file.
pub type Place = (String, String);

/// The answer to a simulate request.
pub struct Loaded {
    pub place: Place,
    turn: u64,
    history: Vec<Move>,
    result: ApiResult<SimReply>,
}

/// The answer to a replay request.
pub struct Replayed {
    pub place: Place,
    turn: u64,
    ask: Ask,
    result: ApiResult<ReplayPayload>,
}

/// What a replayed run says while that run shows.
struct Note {
    text: String,
    history: Vec<Move>,
    /// The property the run broke. The note goes once the same steps no longer break it.
    broke: Option<String>,
}

impl Note {
    /// The same steps hold the property now, or are refused: the spec or Quint changed since.
    fn outdated_by(&self, reply: &SimReply) -> bool {
        let Some(broke) = &self.broke else { return false };
        reply.http_status == 400 || reply.body.invariants.iter().any(|item| item.name == *broke && item.holds == Some(true))
    }
}

/// One spec's run.
#[derive(Default)]
pub struct Sim {
    place: Place,
    /// The spec's module, which the server asks by.
    module: String,
    history: Vec<Move>,
    result: Option<Simulation>,
    /// The state before the last step, to mark what the step changed.
    previous: Option<SimNode>,
    error: Option<Failure>,
    /// The history the request in flight replays.
    inflight: Option<Vec<Move>>,
    /// A replayed run is being fetched.
    waiting: bool,
    note: Option<Note>,
    /// Raised each time the run starts anew, so that answers to an earlier start are dropped.
    turn: u64,
    /// It was visited while a request ran: ask again once that lands.
    stale: bool,
    /// Branches of the state someone opened or closed.
    toggled: HashSet<String>,
    /// Quint's output shows.
    output: bool,
}

/// A word of the status line.
enum Word {
    Plain(String),
    Bad(String),
    Busy(String),
}

/// A value of the state, as one row of its tree.
struct Value<'a> {
    depth: usize,
    label: String,
    path: String,
    node: &'a SimNode,
    /// The value on one line, for a leaf.
    inline: Option<String>,
    /// For a branch: whether it is open.
    open: bool,
    changed: bool,
}

/// One piece of the simulator, top to bottom.
enum Part<'a> {
    Head(String),
    Status(Vec<Word>),
    Output(bool),
    Detail(&'a str),
    Retry,
    Install(&'a str),
    Section(String),
    Note(String),
    Event(String),
    Fire { event: &'a str, label: &'a str, full: bool },
    Buttons,
    Value(Value<'a>),
    Property { goal: bool, property: SimProperty },
    History { steps: usize, label: String, current: bool },
}

impl Part<'_> {
    /// The controls on this piece, in the order the arrows take them.
    fn controls(&self) -> Vec<Control> {
        match self {
            Part::Output(_) => vec![Control::Output],
            Part::Retry => vec![Control::Retry],
            Part::Install(_) => vec![Control::Install],
            Part::Fire { event, label, full: false } => vec![Control::Fire { event: event.to_string(), label: label.to_string() }],
            Part::Buttons => vec![Control::Back, Control::Reset],
            Part::Value(value) if value.inline.is_none() => vec![Control::Branch(value.path.clone())],
            Part::Property { goal, property } if property.rule_key.is_some() => vec![Control::Property { goal: *goal, name: property.name.clone() }],
            Part::History { steps, current: false, .. } => vec![Control::Step(*steps)],
            _ => Vec::new(),
        }
    }
}

// ---- values --------------------------------------------------------------------------------

fn scalar(node: &SimNode) -> Option<String> {
    match node {
        SimNode::Bool { value } => Some(value.to_string()),
        SimNode::Int { value } => Some(value.clone()),
        SimNode::Str { value } => Some(serde_json::Value::from(value.as_str()).to_string()),
        SimNode::Variant { tag, value: None } => Some(tag.clone()),
        _ => None,
    }
}

/// A value on one line when it is short, such as `{ id: 1, archived: true }`.
fn inline(node: &SimNode, budget: usize) -> Option<String> {
    let short = |text: String| Some(text).filter(|text| text.chars().count() <= budget);
    if let Some(plain) = scalar(node) {
        return short(plain);
    }
    let join = |parts: Vec<Option<String>>, open: &str, close: &str| -> Option<String> {
        let parts: Option<Vec<String>> = parts.into_iter().collect();
        short(format!("{open}{}{close}", parts?.join(", ")))
    };
    let each = |items: &[SimNode]| items.iter().map(|item| inline(item, budget)).collect::<Vec<_>>();
    match node {
        SimNode::List { items } if items.len() <= 8 => join(each(items), "[", "]"),
        SimNode::Set { items } if items.len() <= 8 => join(each(items), "Set(", ")"),
        SimNode::Tuple { items } => join(each(items), "(", ")"),
        SimNode::Map { entries } if entries.len() <= 6 => join(entries.iter().map(|(key, value)| Some(format!("{} -> {}", inline(key, budget)?, inline(value, budget)?))).collect(), "Map(", ")"),
        SimNode::Record { fields } if fields.len() <= 6 => join(fields.iter().map(|(name, value)| Some(format!("{name}: {}", inline(value, budget)?))).collect(), "{ ", " }"),
        SimNode::Variant { tag, value: Some(value) } => join(vec![inline(value, budget)], &format!("{tag}("), ")"),
        _ => None,
    }
}

fn summary(node: &SimNode) -> String {
    let counted = |kind: &str, count: usize, one: &str, many: &str| format!("{kind} · {}", plural(count, one, many));
    match node {
        SimNode::List { items } => counted("List", items.len(), "item", "items"),
        SimNode::Set { items } => counted("Set", items.len(), "member", "members"),
        SimNode::Tuple { items } => format!("Tuple · {}", items.len()),
        SimNode::Map { entries } => counted("Map", entries.len(), "entry", "entries"),
        SimNode::Record { fields } => counted("Record", fields.len(), "field", "fields"),
        SimNode::Variant { tag, .. } => tag.clone(),
        other => scalar(other).unwrap_or_else(|| "a value this terminal console cannot show".into()),
    }
}

/// The values inside `node`, each with its label and path.
fn children<'a>(node: &'a SimNode, path: &str) -> Vec<(String, String, &'a SimNode)> {
    match node {
        SimNode::Record { fields } => fields.iter().map(|(name, value)| (name.clone(), format!("{path}.{name}"), value)).collect(),
        SimNode::List { items } | SimNode::Tuple { items } => items.iter().enumerate().map(|(index, item)| (format!("[{index}]"), format!("{path}[{index}]"), item)).collect(),
        SimNode::Set { items } => items.iter().map(|item| ("•".to_string(), format!("{path}{{{item:?}}}"), item)).collect(),
        SimNode::Map { entries } => entries.iter().map(|(key, value)| (format!("{} ->", inline(key, 40).unwrap_or_else(|| summary(key))), format!("{path}<{key:?}>"), value)).collect(),
        SimNode::Variant { tag, value: Some(value) } => vec![(tag.clone(), format!("{path}({tag})"), value.as_ref())],
        _ => Vec::new(),
    }
}

/// Every path of a state with the value there, to compare two states.
fn paths<'a>(node: &'a SimNode, path: &str, out: &mut HashMap<String, &'a SimNode>) {
    out.insert(path.to_string(), node);
    for (_, path, child) in children(node, path) {
        paths(child, &path, out);
    }
}

struct Tree<'a, 'b> {
    toggled: &'b HashSet<String>,
    before: Option<HashMap<String, &'b SimNode>>,
    left: usize,
    parts: &'b mut Vec<Part<'a>>,
}

impl<'a> Tree<'a, '_> {
    fn add(&mut self, label: String, path: String, node: &'a SimNode, depth: usize) {
        self.left = self.left.saturating_sub(1);
        let changed = self.before.as_ref().is_some_and(|before| before.get(&path) != Some(&node));
        let line = inline(node, INLINE).or_else(|| if children(node, &path).is_empty() { Some(summary(node)) } else { None });
        let leaf = line.is_some();
        let open = !leaf && (depth < OPEN_DEPTH) != self.toggled.contains(&path);
        self.parts.push(Part::Value(Value { depth, label, path: path.clone(), node, inline: line, open, changed }));
        if !open {
            return;
        }
        let kids = children(node, &path);
        let total = kids.len();
        let mut shown = 0;
        for (label, path, child) in kids.into_iter().take(MEMBERS) {
            if self.left == 0 {
                break;
            }
            self.add(label, path, child, depth + 1);
            shown += 1;
        }
        if shown < total {
            self.parts.push(Part::Note(format!("Not all of it is shown: {total} in all.")));
        }
    }
}

// ---- the run -------------------------------------------------------------------------------

fn signature(event: &SimEvent) -> String {
    if event.params.is_empty() {
        return event.name.clone();
    }
    let params: Vec<String> = event.params.iter().map(|param| format!("{}: {}", param.name, param.kind)).collect();
    format!("{}({})", event.name, params.join(", "))
}

fn why_off(event: &SimEvent) -> String {
    match &event.guard {
        Some(guard) if event.params.is_empty() => format!("Not enabled: {guard} is false."),
        Some(guard) => format!("Not enabled: {guard} is false for every candidate ({} tried).", event.candidates.unwrap_or(0)),
        None => "Not enabled: no candidate.".into(),
    }
}

fn seconds(ms: Option<u64>) -> String {
    match ms {
        Some(ms) => format!(" in {:.*} s", usize::from(ms < 10_000), ms as f64 / 1000.0),
        None => String::new(),
    }
}

impl Sim {
    pub fn new(place: &Place) -> Sim {
        Sim { place: place.clone(), ..Sim::default() }
    }

    pub fn busy(&self) -> bool {
        self.inflight.is_some() || self.waiting
    }

    /// The event of the last step, which the graph marks.
    pub fn last_event(&self) -> Option<&str> {
        self.answer().and_then(|result| result.steps.last()).map(|step| step.event.as_str())
    }

    /// The last answer, when it holds a state.
    fn answer(&self) -> Option<&Simulation> {
        self.result.as_ref().filter(|result| result.status == "ok")
    }

    /// Try it opened on the spec: ask for the run as it is now, since the spec may have
    /// changed. A request or a replay under way is waited for instead.
    pub fn visit(&mut self, module: &str, ctx: &mut Ctx<'_>) {
        self.module = module.to_string();
        if self.waiting {
            return;
        }
        if self.inflight.is_some() {
            self.stale = true;
            return;
        }
        self.load(self.history.clone(), ctx);
    }

    /// `r`: ask again, forgetting the last failure unless it is a replay's, which Try again
    /// retries.
    pub fn reload(&mut self, module: &str, ctx: &mut Ctx<'_>) {
        if self.error.as_ref().is_some_and(|error| !matches!(error.again, Some(Again::Replay(_)))) {
            self.error = None;
        }
        self.visit(module, ctx);
    }

    fn load(&mut self, history: Vec<Move>, ctx: &mut Ctx<'_>) {
        let place = self.place.clone();
        let (module, turn, asked) = (self.module.clone(), self.turn, history.clone());
        let started = ctx.spawn(ViewId::Spec, move |api| {
            let result = api.simulate(&place.0, &module, &asked);
            Loaded { place, turn, history: asked, result }
        });
        if started {
            self.inflight = Some(history);
            self.stale = false;
        }
    }

    /// Drop what the run was doing, so that another can take its place.
    fn start_anew(&mut self) {
        self.turn += 1;
        self.inflight = None;
        self.waiting = false;
        self.stale = false;
        self.result = None;
        self.previous = None;
        self.error = None;
        self.note = None;
        self.output = false;
    }

    /// Start from a history known already, saying `note` while it shows. `broke` names the
    /// property the history breaks, when it does.
    fn start(&mut self, history: Vec<Move>, note: &str, broke: Option<String>, ctx: &mut Ctx<'_>) {
        self.start_anew();
        self.history = history.clone();
        self.note = Some(Note { text: note.to_string(), history: history.clone(), broke });
        self.load(history, ctx);
    }

    /// The address asks to replay a rule that is not broken: say so, from the initial state.
    pub fn nothing_to_replay(&mut self, module: &str, ctx: &mut Ctx<'_>) {
        self.module = module.to_string();
        self.start(Vec::new(), NOT_BROKEN, None, ctx);
    }

    /// Fetch the run that broke a property, then show it.
    pub fn replay(&mut self, module: &str, ask: Ask, ctx: &mut Ctx<'_>) {
        self.module = module.to_string();
        self.start_anew();
        let place = self.place.clone();
        let (module, turn) = (self.module.clone(), self.turn);
        self.waiting = ctx.spawn(ViewId::Spec, move |api| {
            let result = api.replay(&place.0, &module, &ask.property, &ask.seed);
            Replayed { place, turn, ask, result }
        });
    }

    pub fn loaded(&mut self, message: Loaded, ctx: &mut Ctx<'_>) {
        if message.turn != self.turn {
            return;
        }
        let history = message.history;
        let before = self.answer().and_then(|result| result.state.clone());
        let forward = history.len() == self.history.len() + 1;
        let same = history == self.history;
        // A replay that failed stays on show while the state it left is asked for again.
        let replay_failed = same && matches!(self.error.as_ref().and_then(|error| error.again.as_ref()), Some(Again::Replay(_)));
        if self.note.as_ref().is_some_and(|note| note.history == history && matches!(&message.result, Ok(reply) if note.outdated_by(reply))) {
            self.note = None;
        }
        match message.result {
            Ok(reply) if reply.http_status == 200 && matches!(reply.body.status.as_str(), "ok" | "unavailable") => {
                // A fresh answer for the same history keeps the failure of a step just tried.
                if !replay_failed && (!same || self.error.as_ref().is_some_and(|error| error.attempt == history)) {
                    self.error = None;
                }
                if self.note.as_ref().is_some_and(|note| note.history != history) {
                    self.note = None;
                }
                self.previous = if forward {
                    before
                } else if same {
                    self.previous.take()
                } else {
                    None
                };
                self.history = history;
                self.result = Some(reply.body);
            }
            result if !replay_failed => {
                // A refused step leaves the history as it was; only a busy or failed server
                // is worth asking again.
                let (words, detail, retry) = match result {
                    Ok(reply) => {
                        let retry = reply.retry();
                        (reply.body.message.unwrap_or_else(|| "The simulator did not answer.".into()), reply.body.detail, retry)
                    }
                    Err(error) => (error.message, None, true),
                };
                self.output = false;
                self.error = Some(Failure { message: words, detail, again: retry.then(|| Again::Load(history.clone())), attempt: history });
            }
            _ => {}
        }
        self.inflight = None;
        if self.stale {
            self.load(self.history.clone(), ctx);
        }
    }

    pub fn replayed(&mut self, message: Replayed, ctx: &mut Ctx<'_>) {
        if message.turn != self.turn {
            return;
        }
        self.waiting = false;
        let failure = match message.result {
            Ok(payload) if payload.status == "ok" => {
                let note = format!("{} Seed {}.", payload.message, payload.seed);
                let broke = Some(payload.property).filter(|_| payload.reproduced);
                return self.start(payload.history, &note, broke, ctx);
            }
            // A console older than this program has no replay route.
            Err(error) if error.status == 404 => return self.start(Vec::new(), &needs_newer_console(&message.ask.seed), None, ctx),
            Ok(payload) => payload.message,
            Err(error) => error.message,
        };
        self.error = Some(Failure { message: failure, detail: None, attempt: self.history.clone(), again: Some(Again::Replay(message.ask)) });
        self.load(self.history.clone(), ctx);
    }

    /// Do what `control` says. A property opens its rule instead, which is the tab's to do.
    pub fn act(&mut self, control: &Control, ctx: &mut Ctx<'_>) {
        match control {
            Control::Branch(path) => {
                if !self.toggled.remove(path) {
                    self.toggled.insert(path.clone());
                }
            }
            Control::Output => self.output = !self.output,
            Control::Install => {
                if let Some(install) = self.install() {
                    ctx.copy(install.to_string());
                }
            }
            // One request at a time.
            _ if self.busy() => {}
            Control::Fire { event, label } => {
                let candidate = self.answer().and_then(|result| result.events.iter().find(|item| item.name == *event)).and_then(|item| item.enabled.iter().flatten().find(|candidate| candidate.label == *label));
                if let Some(candidate) = candidate {
                    let step = Move { event: event.clone(), args: candidate.args.clone() };
                    let history = self.history.iter().cloned().chain([step]).collect();
                    self.load(history, ctx);
                }
            }
            Control::Back => {
                if let Some((_, rest)) = self.history.split_last() {
                    self.load(rest.to_vec(), ctx);
                }
            }
            Control::Reset => self.load(Vec::new(), ctx),
            Control::Step(steps) => {
                let history = self.history[..(*steps).min(self.history.len())].to_vec();
                self.load(history, ctx);
            }
            Control::Retry => match self.error.as_ref().and_then(|error| error.again.clone()) {
                Some(Again::Load(history)) => self.load(history, ctx),
                Some(Again::Replay(ask)) => {
                    let module = self.module.clone();
                    self.replay(&module, ask, ctx);
                }
                None => {}
            },
            Control::Property { .. } => {}
        }
    }

    fn install(&self) -> Option<&str> {
        self.result.as_ref().filter(|result| result.status == "unavailable").and_then(|result| result.quint.as_ref()).and_then(|quint| quint.install.as_deref())
    }

    /// The invariants and the goals: the last answer's, else the spec's own, not checked.
    fn properties(&self, spec: &LiterateSpec) -> (Vec<SimProperty>, Vec<SimProperty>) {
        if let Some(result) = &self.result {
            if result.status == "ok" || !(result.invariants.is_empty() && result.goals.is_empty()) {
                return (result.invariants.clone(), result.goals.clone());
            }
        }
        let own = |items: &[crate::api::GraphProperty], fallback: &str| -> Vec<SimProperty> {
            items.iter().map(|item| SimProperty { name: item.name.clone(), kind: item.kind.clone().unwrap_or_else(|| fallback.into()), rule_key: Some(item.rule_key.clone()).filter(|key| !key.is_empty()), holds: None, note: None }).collect()
        };
        (own(&spec.graph.invariants, "always"), own(&spec.graph.goals, "sometimes"))
    }

    /// The rule behind a control: an event's, a property's or a step's.
    pub fn rule_of(&self, control: &Control, spec: &LiterateSpec) -> Option<String> {
        match control {
            Control::Fire { event, .. } => self.answer().and_then(|result| result.events.iter().find(|item| item.name == *event)).and_then(|item| item.rule_key.clone()),
            Control::Property { goal, name } => {
                let (invariants, goals) = self.properties(spec);
                if *goal { goals } else { invariants }.into_iter().find(|item| item.name == *name).and_then(|item| item.rule_key)
            }
            Control::Step(steps) => self.answer().and_then(|result| result.steps.get(steps.checked_sub(1)?)).and_then(|step| step.rule_key.clone()),
            _ => None,
        }
    }

    fn headline(&self) -> String {
        match self.answer() {
            Some(result) => match result.steps.last() {
                Some(step) => format!("Step {} · {}", result.steps.len(), step.label),
                None => "Initial state".into(),
            },
            None => "Step through the spec".into(),
        }
    }

    /// The status line: the run being fetched, the request in flight, the last failure or the
    /// last answer, with the note of a replayed run while that run shows.
    fn status(&self) -> Vec<Word> {
        if self.waiting {
            return vec![Word::Busy("Replaying the run with Quint…".into())];
        }
        let mut words = Vec::new();
        let showing = self.inflight.as_ref().unwrap_or(&self.history);
        if let Some(note) = self.note.as_ref().filter(|note| note.history == *showing) {
            words.push(Word::Plain(note.text.clone()));
        }
        if let Some(pending) = &self.inflight {
            words.push(Word::Busy(if pending.is_empty() { "Evaluating the initial state with Quint…".into() } else { format!("Replaying {} with Quint…", plural(pending.len(), "step", "steps")) }));
            return words;
        }
        if let Some(error) = &self.error {
            words.push(Word::Bad(error.message.clone()));
            if self.answer().is_some() {
                words.push(Word::Plain("The state below is the one before that request.".into()));
            }
            return words;
        }
        let Some(result) = &self.result else { return words };
        if result.status == "unavailable" || result.machine == Some(false) {
            words.extend(result.message.clone().map(Word::Plain));
            return words;
        }
        let took = seconds(result.duration_ms);
        words.push(Word::Plain(match result.steps.len() {
            0 => format!("Quint evaluated the initial state{took}."),
            steps => format!("Quint replayed {}{took}.", plural(steps, "step", "steps")),
        }));
        let failing: Vec<&str> = result.invariants.iter().filter(|item| item.holds == Some(false)).map(|item| item.name.as_str()).collect();
        if !failing.is_empty() {
            let count = if failing.len() == 1 { "1 invariant fails".to_string() } else { format!("{} invariants fail", failing.len()) };
            words.push(Word::Bad(format!("{count}: {}.", failing.join(", "))));
        } else if result.invariants.iter().any(|item| item.holds == Some(true)) {
            words.push(Word::Plain("Every invariant checked holds.".into()));
        }
        words
    }

    fn layout<'a>(&'a self, spec: &LiterateSpec) -> Vec<Part<'a>> {
        let mut parts = vec![Part::Head(self.headline()), Part::Status(self.status())];
        if let Some(error) = &self.error {
            if let Some(detail) = &error.detail {
                parts.push(Part::Output(self.output));
                if self.output {
                    parts.push(Part::Detail(detail));
                }
            }
            if error.again.is_some() {
                parts.push(Part::Retry);
            }
        }
        if let Some(install) = self.install() {
            parts.push(Part::Install(install));
        }
        let machine = self.answer().filter(|result| result.machine != Some(false));
        if let Some(result) = machine {
            parts.push(Part::Section("Enabled events".into()));
            if result.events.is_empty() {
                parts.push(Part::Note("No events declared.".into()));
            }
            let full = result.max_steps.is_some_and(|max| self.history.len() as u64 >= max);
            if let (true, Some(max)) = (full, result.max_steps) {
                parts.push(Part::Note(format!("The simulator replays at most {max} steps; go back or reset to continue.")));
            }
            for event in &result.events {
                if let Some(reason) = &event.unsupported {
                    parts.push(Part::Event(signature(event)));
                    parts.push(Part::Note(format!("Not simulated: {reason}.")));
                    continue;
                }
                let enabled = event.enabled.as_deref().unwrap_or_default();
                if !event.params.is_empty() || enabled.is_empty() {
                    parts.push(Part::Event(signature(event)));
                }
                if enabled.is_empty() {
                    parts.push(Part::Note(why_off(event)));
                }
                parts.extend(enabled.iter().map(|candidate| Part::Fire { event: &event.name, label: &candidate.label, full }));
                if let Some(more) = event.more.filter(|more| *more > 0) {
                    parts.push(Part::Note(format!("and {more} more enabled")));
                }
            }
        }
        if !self.history.is_empty() {
            parts.push(Part::Buttons);
        }
        if let Some((result, state)) = machine.and_then(|result| Some((result, result.state.as_ref()?))) {
            let kind = result.state_type.as_deref().map(|kind| format!(" : {kind}")).unwrap_or_default();
            parts.push(Part::Section(format!("State{kind}")));
            let before = self.previous.as_ref().map(|previous| {
                let mut out = HashMap::new();
                paths(previous, "", &mut out);
                out
            });
            let mut tree = Tree { toggled: &self.toggled, before, left: VALUES, parts: &mut parts };
            match state {
                SimNode::Record { fields } => {
                    for (name, value) in fields {
                        tree.add(name.clone(), format!(".{name}"), value, 0);
                    }
                }
                other => tree.add("state".into(), String::new(), other, 0),
            }
        }
        let (invariants, goals) = self.properties(spec);
        for (title, goal, items) in [("Invariants", false, invariants), ("Goals", true, goals)] {
            parts.push(Part::Section(title.into()));
            if items.is_empty() {
                parts.push(Part::Note("None declared.".into()));
            }
            parts.extend(items.into_iter().map(|property| Part::Property { goal, property }));
        }
        if let Some(result) = machine {
            parts.push(Part::Section("History".into()));
            parts.push(Part::History { steps: 0, label: "initial".into(), current: result.steps.is_empty() });
            parts.extend(result.steps.iter().enumerate().map(|(index, step)| Part::History { steps: index + 1, label: step.label.clone(), current: index + 1 == result.steps.len() }));
        }
        parts
    }

    /// What the arrows move among.
    pub fn controls(&self, spec: &LiterateSpec) -> Vec<Control> {
        self.layout(spec).iter().flat_map(Part::controls).collect()
    }

    /// Draw the simulator into `page`; `item` names a control as the page's item.
    pub fn draw<I>(&self, page: &mut PageBuilder<I>, cx: &RenderCtx<'_>, spec: &LiterateSpec, selected: Option<&Control>, item: impl Fn(Control) -> I) {
        let theme = cx.theme;
        let width = page.width();
        let chosen = |control: &Control| selected == Some(control);
        let marker = |on: bool| Span::styled(if on { "▶ " } else { "  " }, theme.tone(Tone::Accent));
        let styled = |on: bool, plain: Style| match on {
            true if cx.focused => theme.focused(),
            true => theme.selected(),
            false => plain,
        };
        // One control on rows of its own: its marker, then `body`.
        let single = |page: &mut PageBuilder<I>, control: Control, body: Line<'static>| {
            let start = page.rows();
            page.laid(hanging(vec![marker(chosen(&control))], body, width));
            page.item(item(control), start);
        };
        for part in self.layout(spec) {
            match part {
                Part::Head(head) => {
                    page.blank();
                    page.indented(1, Line::styled(text::owned(&head), theme.heading()));
                }
                Part::Status(words) => {
                    let mut spans = Vec::new();
                    for word in words {
                        if !spans.is_empty() {
                            spans.push(Span::raw(" "));
                        }
                        match word {
                            Word::Plain(words) => spans.push(Span::styled(text::owned(&words), theme.text())),
                            Word::Bad(words) => spans.push(Span::styled(text::owned(&words), theme.tone(Tone::Error))),
                            Word::Busy(words) => spans.push(Span::styled(format!("{} {words}", cx.spinner), theme.muted())),
                        }
                    }
                    if !spans.is_empty() {
                        page.indented(1, Line::from(spans));
                    }
                }
                Part::Output(open) => single(page, Control::Output, Line::styled(format!("{} Quint's output", if open { "▾" } else { "▸" }), styled(chosen(&Control::Output), theme.link()))),
                Part::Detail(detail) => {
                    for line in widgets::paragraph(detail.trim_end(), theme.code()) {
                        page.indented(4, line);
                    }
                }
                Part::Retry => single(page, Control::Retry, Line::styled("Try again", styled(chosen(&Control::Retry), theme.link()))),
                Part::Install(command) => {
                    page.indented(1, Line::styled("Install Quint in the CI Agent Sync folder, then reload:", theme.text()));
                    single(page, Control::Install, Line::styled(text::owned(command), styled(chosen(&Control::Install), theme.code())));
                }
                Part::Section(title) => {
                    page.blank();
                    page.indented(1, Line::styled(text::owned(&title), theme.kicker()));
                }
                Part::Note(note) => page.indented(4, Line::styled(text::owned(&note), theme.muted())),
                Part::Event(signature) => page.indented(2, Line::styled(text::owned(&signature), theme.code())),
                Part::Fire { event, label, full } => {
                    if full {
                        page.indented(2, Line::styled(text::owned(label), theme.muted()));
                    } else {
                        let control = Control::Fire { event: event.to_string(), label: label.to_string() };
                        let style = styled(chosen(&control), theme.link());
                        single(page, control, Line::styled(text::owned(label), style));
                    }
                }
                Part::Buttons => {
                    page.blank();
                    let plain = if self.busy() { theme.muted() } else { theme.link() };
                    let (back, reset) = (chosen(&Control::Back), chosen(&Control::Reset));
                    let row = page.rows();
                    page.line(Line::from(vec![marker(back), Span::styled("Back", styled(back, plain)), Span::raw("   "), marker(reset), Span::styled("Reset", styled(reset, plain))]));
                    page.part(item(Control::Back), row..row + 1, 0..6);
                    page.part(item(Control::Reset), row..row + 1, 9..16);
                }
                Part::Value(value) => {
                    let indent = "  ".repeat(value.depth);
                    let mut spans = Vec::new();
                    let changed = value.changed.then(|| Span::styled("  changed", theme.tone(Tone::Warn)));
                    match &value.inline {
                        Some(shown) => {
                            spans.push(Span::styled(format!("{}  ", text::clean(&value.label)), theme.muted()));
                            spans.push(Span::styled(text::owned(shown), theme.text()));
                            spans.extend(changed);
                            page.laid(hanging(vec![Span::raw(format!("  {indent}"))], Line::from(spans), width));
                        }
                        None => {
                            let control = Control::Branch(value.path.clone());
                            let glyph = if value.open { "▾" } else { "▸" };
                            spans.push(Span::styled(format!("{glyph} {}", text::clean(&value.label)), styled(chosen(&control), theme.heading())));
                            spans.push(Span::styled(format!("  {}", summary(value.node)), theme.muted()));
                            spans.extend(changed);
                            let start = page.rows();
                            page.laid(hanging(vec![marker(chosen(&control)), Span::raw(indent)], Line::from(spans), width));
                            page.item(item(control), start);
                        }
                    }
                }
                Part::Property { goal, property } => {
                    let word = match (property.holds, goal) {
                        (None, _) if property.kind == "leadsTo" => "whole runs",
                        (None, _) => "not checked",
                        (Some(true), true) => "reached",
                        (Some(false), true) => "not yet",
                        (Some(true), false) => "holds",
                        (Some(false), false) => "fails",
                    };
                    let tone = match property.holds {
                        Some(true) => Tone::Ok,
                        Some(false) if !goal => Tone::Error,
                        _ => Tone::Muted,
                    };
                    let glyph = if goal {
                        if property.kind == "leadsTo" { "↝" } else { "⚑" }
                    } else {
                        match property.holds {
                            Some(false) => "✗",
                            Some(true) => "✓",
                            None => "∀",
                        }
                    };
                    let control = Control::Property { goal, name: property.name.clone() };
                    let on = property.rule_key.is_some() && chosen(&control);
                    let left = Line::from(vec![marker(on), Span::styled(format!("{glyph} "), theme.tone(tone)), Span::styled(text::owned(&property.name), styled(on, theme.text()))]);
                    let start = page.rows();
                    page.laid(with_right(0, left, Line::styled(word, theme.tone(tone)), width));
                    if let Some(note) = property.note.as_deref().filter(|_| property.holds.is_none()) {
                        page.indented(4, Line::styled(text::owned(note), theme.muted()));
                    }
                    if property.rule_key.is_some() {
                        page.item(item(control), start);
                    }
                }
                Part::History { steps, label, current } => {
                    if current {
                        page.laid(hanging(vec![Span::styled("› ", theme.tone(Tone::Accent))], Line::styled(text::owned(&label), theme.heading()), width));
                    } else {
                        let control = Control::Step(steps);
                        let style = styled(chosen(&control), theme.link());
                        single(page, control, Line::styled(text::owned(&label), style));
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn int(value: &str) -> SimNode {
        SimNode::Int { value: value.into() }
    }

    #[test]
    fn short_values_stay_on_one_line() {
        let note = SimNode::Record { fields: vec![("id".into(), int("1")), ("archived".into(), SimNode::Bool { value: true })] };
        assert_eq!(inline(&note, INLINE).as_deref(), Some("{ id: 1, archived: true }"));
        assert_eq!(inline(&SimNode::Set { items: vec![SimNode::Str { value: "a\"b".into() }] }, INLINE).as_deref(), Some("Set(\"a\\\"b\")"));
        assert_eq!(inline(&SimNode::Variant { tag: "Some".into(), value: Some(Box::new(int("2"))) }, INLINE).as_deref(), Some("Some(2)"));
        assert_eq!(inline(&SimNode::Map { entries: vec![(int("1"), int("2"))] }, INLINE).as_deref(), Some("Map(1 -> 2)"));
        let long = SimNode::List { items: (0..9).map(|n| int(&n.to_string())).collect() };
        assert_eq!(inline(&long, INLINE), None);
        assert_eq!(summary(&long), "List · 9 items");
        assert_eq!(children(&long, ".xs").len(), 9);
    }

    #[test]
    fn a_state_marks_what_changed_and_closes_deep_branches() {
        let deep = |last: &str| SimNode::Record { fields: vec![("a".into(), SimNode::List { items: (0..9).map(|_| SimNode::List { items: (0..9).map(|n| SimNode::List { items: (0..9).map(|_| int(if n == 0 { last } else { "0" })).collect() }).collect() }).collect() })] };
        let (before, after) = (deep("0"), deep("1"));
        let mut was = HashMap::new();
        paths(&before, "", &mut was);
        let toggled = HashSet::new();
        let mut parts = Vec::new();
        let mut tree = Tree { toggled: &toggled, before: Some(was), left: VALUES, parts: &mut parts };
        let SimNode::Record { fields } = &after else { unreachable!() };
        tree.add(fields[0].0.clone(), ".a".into(), &fields[0].1, 0);
        let rows: Vec<&Value<'_>> = parts.iter().filter_map(|part| if let Part::Value(value) = part { Some(value) } else { None }).collect();
        // The top two levels are open, the third closed; every changed branch is marked.
        assert!(rows[0].open && rows[1].open && !rows[2].open, "{} {} {}", rows[0].open, rows[1].open, rows[2].open);
        assert!(rows[0].changed && rows[1].changed && rows[2].changed);
        assert!(!rows[3].changed, "the second inner list did not change");
        assert!(rows.len() <= VALUES);
    }

    #[test]
    fn times_read_as_the_web_shows_them() {
        assert_eq!(seconds(Some(325)), " in 0.3 s");
        assert_eq!(seconds(Some(12_345)), " in 12 s");
        assert_eq!(seconds(None), "");
    }
}
