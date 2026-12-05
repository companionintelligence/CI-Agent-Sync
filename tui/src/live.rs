//! Live check events from `/api/console/events`, on a background thread.
//!
//! A check that starts anywhere on this machine (in a terminal with `agentctl spec check`, in
//! a browser tab, or here) is announced as `check.started` and `check.finished`; after each
//! (re)connect the server sends `ready` with the runs still open. The thread parses the
//! server-sent events ([`SseParser`]), sends them to the app as [`LiveEvent`]s, and says
//! whether the stream is live. When the stream fails it reconnects after a growing delay:
//! 1 s doubling to 30 s, plus up to 0.5 s at random, as the web console's `live-link.ts`.
//! Nothing in an event is executed; the app only reads its fields.

use std::io::BufRead;
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Deserialize;

use crate::api::{NextStep, StageOutcome, EVENTS_PATH};
use crate::http::{self, Origin};

pub const MIN_DELAY: Duration = Duration::from_secs(1);
pub const MAX_DELAY: Duration = Duration::from_secs(30);
/// The server sends a keepalive comment every 15 s; a quiet minute means the stream is gone.
const IDLE: Duration = Duration::from_secs(60);
/// One event's data is small; anything larger is dropped rather than buffered without end.
const MAX_EVENT_BYTES: usize = 1024 * 1024;

/// Whether live updates arrive.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LiveState {
    Connecting,
    Live,
    Offline,
}

impl LiveState {
    pub fn word(self) -> &'static str {
        match self {
            LiveState::Connecting => "Connecting",
            LiveState::Live => "Live",
            LiveState::Offline => "Offline",
        }
    }
}

/// A check event. The repository is a scan id, never a path.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct CheckEvent {
    #[serde(rename = "type")]
    pub kind: String,
    pub run: String,
    pub repo: String,
    pub at: String,
    /// `cli` or `console`.
    pub source: String,
    /// The console tab (or terminal console) that started it, when one did.
    pub tab: Option<String>,
    pub frozen: Option<bool>,
    /// `ok`, `error` or `stopped`, on `check.finished`.
    pub status: Option<String>,
    pub stages: Option<Vec<StageOutcome>>,
    pub next: Option<NextStep>,
    pub duration_ms: Option<u64>,
    /// Registry entries that failed or did not run without failing the run, as an advisory
    /// gate lets them, on `check.finished`.
    pub advisory_failed: Option<u64>,
}

/// What the live thread tells the app.
#[derive(Clone, Debug, PartialEq)]
pub enum LiveEvent {
    State(LiveState),
    Started(CheckEvent),
    Finished(CheckEvent),
    /// The runs still open on the server, after each (re)connect.
    Ready(Vec<String>),
}

/// One server-sent event: its type (`message` when unnamed) and its data lines joined.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SseEvent {
    pub event: String,
    pub data: String,
}

/// The `text/event-stream` format, line by line.
#[derive(Debug, Default)]
pub struct SseParser {
    event: String,
    data: String,
    has_data: bool,
    oversized: bool,
}

impl SseParser {
    /// Feed one line (without its line ending); an empty line ends an event.
    pub fn line(&mut self, line: &str) -> Option<SseEvent> {
        if line.is_empty() {
            let event = std::mem::take(&mut self.event);
            let data = std::mem::take(&mut self.data);
            let had = std::mem::take(&mut self.has_data);
            let oversized = std::mem::take(&mut self.oversized);
            if !had || oversized {
                return None;
            }
            return Some(SseEvent { event: if event.is_empty() { "message".into() } else { event }, data });
        }
        if line.starts_with(':') {
            return None;
        }
        let (field, value) = match line.split_once(':') {
            Some((field, value)) => (field, value.strip_prefix(' ').unwrap_or(value)),
            None => (line, ""),
        };
        match field {
            "event" => self.event = value.to_string(),
            "data" => {
                if self.has_data {
                    self.data.push('\n');
                }
                self.data.push_str(value);
                self.has_data = true;
                if self.data.len() > MAX_EVENT_BYTES {
                    self.data.clear();
                    self.oversized = true;
                }
            }
            // id and retry are not needed: this client keeps its own reconnect delay.
            _ => {}
        }
        None
    }
}

/// An SSE event as a live event, when it is one this console knows.
pub fn to_live(event: &SseEvent) -> Option<LiveEvent> {
    match event.event.as_str() {
        "ready" => {
            #[derive(Deserialize)]
            struct Ready {
                #[serde(default)]
                open: Vec<serde_json::Value>,
            }
            let ready: Ready = serde_json::from_str(&event.data).ok()?;
            Some(LiveEvent::Ready(ready.open.iter().map(|value| value.as_str().map(str::to_string).unwrap_or_else(|| value.to_string())).collect()))
        }
        "check.started" | "check.finished" => {
            let check: CheckEvent = serde_json::from_str(&event.data).ok()?;
            // As the web console's isCheckEvent: a run, a repository and a time.
            if check.run.is_empty() || check.repo.is_empty() || check.at.is_empty() {
                return None;
            }
            Some(if event.event == "check.started" { LiveEvent::Started(check) } else { LiveEvent::Finished(check) })
        }
        _ => None,
    }
}

/// The delay before the next attempt and the one after it: doubling to [`MAX_DELAY`], plus
/// `jitter` (0 to 1) of half a second.
pub fn backoff(delay: Duration, jitter: f64) -> (Duration, Duration) {
    let wait = delay + Duration::from_millis((jitter.clamp(0.0, 1.0) * 500.0) as u64);
    (wait, (delay * 2).min(MAX_DELAY))
}

/// A little randomness without a dependency: the clock's nanoseconds.
fn jitter() -> f64 {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|time| time.subsec_nanos()).unwrap_or(0);
    f64::from(nanos % 1000) / 1000.0
}

/// The running live thread; [`Live::stop`] ends it.
pub struct Live {
    stopped: Arc<AtomicBool>,
    socket: Arc<Mutex<Option<TcpStream>>>,
}

impl Live {
    /// Start following the events of the console at `origin`. `send` returns false once the
    /// app is gone, which ends the thread.
    pub fn start(origin: Origin, send: impl Fn(LiveEvent) -> bool + Send + 'static) -> Live {
        let stopped = Arc::new(AtomicBool::new(false));
        let socket: Arc<Mutex<Option<TcpStream>>> = Arc::new(Mutex::new(None));
        let live = Live { stopped: stopped.clone(), socket: socket.clone() };
        thread::spawn(move || follow(&origin, &send, &stopped, &socket));
        live
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Some(socket) = self.socket.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).take() {
            http::shut(&socket);
        }
    }
}

impl Drop for Live {
    fn drop(&mut self) {
        self.stop();
    }
}

fn follow(origin: &Origin, send: &dyn Fn(LiveEvent) -> bool, stopped: &AtomicBool, socket: &Mutex<Option<TcpStream>>) {
    let mut delay = MIN_DELAY;
    let mut state = LiveState::Connecting;
    let set = |state: &mut LiveState, next: LiveState| -> bool {
        if *state == next {
            return true;
        }
        *state = next;
        send(LiveEvent::State(next))
    };
    while !stopped.load(Ordering::SeqCst) {
        if !set(&mut state, LiveState::Connecting) {
            return;
        }
        match http::open_stream(origin, EVENTS_PATH, &[("Accept", "text/event-stream")], IDLE) {
            Ok(stream) if stream.status == 200 => {
                if let Ok(clone) = stream.socket.try_clone() {
                    *socket.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(clone);
                }
                if stopped.load(Ordering::SeqCst) {
                    http::shut(&stream.socket);
                    return;
                }
                delay = MIN_DELAY;
                if !set(&mut state, LiveState::Live) {
                    return;
                }
                if !read_events(stream.body, send, stopped) {
                    return;
                }
            }
            // A refusal (503 when eight streams are open) or a failed connection: wait and retry.
            Ok(_) | Err(_) => {}
        }
        if stopped.load(Ordering::SeqCst) {
            return;
        }
        if !set(&mut state, LiveState::Offline) {
            return;
        }
        let (wait, next) = backoff(delay, jitter());
        delay = next;
        let until = std::time::Instant::now() + wait;
        while std::time::Instant::now() < until {
            if stopped.load(Ordering::SeqCst) {
                return;
            }
            thread::sleep(Duration::from_millis(50));
        }
    }
}

/// Read events until the stream ends; false when the app is gone.
fn read_events(mut body: Box<dyn BufRead + Send>, send: &dyn Fn(LiveEvent) -> bool, stopped: &AtomicBool) -> bool {
    let mut parser = SseParser::default();
    let mut buffer = Vec::new();
    loop {
        buffer.clear();
        match body.read_until(b'\n', &mut buffer) {
            Ok(0) | Err(_) => return true,
            Ok(_) => {
                if stopped.load(Ordering::SeqCst) {
                    return false;
                }
                let line = String::from_utf8_lossy(&buffer);
                let line = line.strip_suffix('\n').unwrap_or(&line);
                let line = line.strip_suffix('\r').unwrap_or(line);
                if let Some(event) = parser.line(line) {
                    if let Some(live) = to_live(&event) {
                        if !send(live) {
                            return false;
                        }
                    }
                }
            }
        }
    }
}

/// The stages `agentctl spec check` runs on literate specs.
const ALL_STAGES: usize = 10;

/// The verdict a finished run gets, as the web console's `headline`: only ten passing stages
/// are all green, and an advisory registry entry that did not pass is named.
pub fn headline(status: Option<&str>, stages: &[StageOutcome], source: &str, advisory: u64) -> String {
    let unpassed = || format!("{advisory} advisory {} did not pass", if advisory == 1 { "check" } else { "checks" });
    if status == Some("stopped") {
        return "stopped before it finished".into();
    }
    if stages.is_empty() {
        if source == "console" {
            return "it could not run".into();
        }
        // A registry run can skip a check, so it never reads as passed.
        return if status != Some("ok") {
            "a registry check failed".into()
        } else if advisory > 0 {
            unpassed()
        } else {
            "no registry check failed".into()
        };
    }
    let count = |status: &str| stages.iter().filter(|stage| stage.status == status).count();
    let skipped = stages.iter().filter(|stage| !matches!(stage.status.as_str(), "ok" | "warn" | "error")).count();
    if count("error") > 0 {
        format!("{} failing", count("error"))
    } else if status == Some("error") {
        // The run failed outside its stages, as when a registry check of a terminal run failed.
        "a check failed".into()
    } else if advisory > 0 {
        unpassed()
    } else if count("warn") > 0 {
        format!("{} to review", count("warn"))
    } else if skipped > 0 {
        format!("No failures · {skipped} skipped")
    } else if count("ok") == ALL_STAGES {
        "All green".into()
    } else {
        "No failures".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn feed(text: &str) -> Vec<SseEvent> {
        let mut parser = SseParser::default();
        text.split('\n').filter_map(|line| parser.line(line.strip_suffix('\r').unwrap_or(line))).collect()
    }

    #[test]
    fn parses_server_sent_events() {
        let events = feed("retry: 5000\n\n: keepalive\n\nevent: ready\ndata: {\"open\":[]}\n\nevent: check.started\ndata: {\"run\":\"r1\"}\n\ndata: line one\ndata: line two\n\n");
        assert_eq!(events.len(), 3);
        assert_eq!(events[0], SseEvent { event: "ready".into(), data: "{\"open\":[]}".into() });
        assert_eq!(events[1].event, "check.started");
        assert_eq!(events[2], SseEvent { event: "message".into(), data: "line one\nline two".into() });
        // CRLF line endings and a field without a value.
        let crlf = feed("event: ready\r\ndata: {\"open\":[\"a\"]}\r\n\r\ndata\n\n");
        assert_eq!(crlf[0].data, "{\"open\":[\"a\"]}");
        assert_eq!(crlf[1], SseEvent { event: "message".into(), data: String::new() });
    }

    #[test]
    fn turns_events_into_live_events() {
        let ready = to_live(&SseEvent { event: "ready".into(), data: "{\"open\":[\"r1\",\"r2\"]}".into() });
        assert_eq!(ready, Some(LiveEvent::Ready(vec!["r1".into(), "r2".into()])));
        let started = to_live(&SseEvent { event: "check.started".into(), data: r#"{"type":"check.started","run":"r1","repo":"demo","at":"2026-12-03T20:35:35.080Z","source":"cli"}"#.into() });
        assert!(matches!(started, Some(LiveEvent::Started(ref event)) if event.run == "r1" && event.source == "cli"));
        // No run id: not a check event. Unknown event names and bad JSON are ignored.
        assert_eq!(to_live(&SseEvent { event: "check.finished".into(), data: r#"{"repo":"demo","at":"x"}"#.into() }), None);
        assert_eq!(to_live(&SseEvent { event: "other".into(), data: "{}".into() }), None);
        assert_eq!(to_live(&SseEvent { event: "ready".into(), data: "not json".into() }), None);
    }

    #[test]
    fn backs_off_from_one_to_thirty_seconds() {
        let mut delay = MIN_DELAY;
        let mut waits = Vec::new();
        for _ in 0..7 {
            let (wait, next) = backoff(delay, 0.0);
            waits.push(wait.as_secs());
            delay = next;
        }
        assert_eq!(waits, vec![1, 2, 4, 8, 16, 30, 30]);
        assert_eq!(backoff(MIN_DELAY, 1.0).0, Duration::from_millis(1500));
    }

    #[test]
    fn gives_a_run_the_web_console_verdict() {
        let stage = |status: &str| StageOutcome { stage: "s".into(), status: status.into(), reason: String::new() };
        assert_eq!(headline(Some("stopped"), &[], "cli", 0), "stopped before it finished");
        assert_eq!(headline(Some("error"), &[], "console", 0), "it could not run");
        assert_eq!(headline(Some("ok"), &[], "cli", 0), "no registry check failed");
        assert_eq!(headline(Some("ok"), &[], "cli", 1), "1 advisory check did not pass");
        assert_eq!(headline(Some("error"), &[], "cli", 2), "a registry check failed");
        assert_eq!(headline(Some("error"), &[stage("ok"), stage("error"), stage("warn")], "cli", 0), "1 failing");
        assert_eq!(headline(Some("error"), &[stage("ok"), stage("warn"), stage("skipped")], "cli", 0), "a check failed");
        assert_eq!(headline(Some("ok"), &[stage("ok"), stage("warn")], "cli", 0), "1 to review");
        assert_eq!(headline(Some("ok"), &[stage("ok"), stage("warn")], "cli", 3), "3 advisory checks did not pass");
        assert_eq!(headline(Some("ok"), &[stage("ok"), stage("skipped")], "cli", 0), "No failures · 1 skipped");
        assert_eq!(headline(Some("ok"), &[stage("ok"), stage("skipped")], "cli", 1), "1 advisory check did not pass");
        assert_eq!(headline(Some("ok"), &[stage("ok")], "cli", 0), "No failures");
        let ten: Vec<StageOutcome> = (0..10).map(|_| stage("ok")).collect();
        assert_eq!(headline(Some("ok"), &ten, "cli", 0), "All green");
        assert_eq!(headline(Some("ok"), &ten, "cli", 1), "1 advisory check did not pass");
    }
}
