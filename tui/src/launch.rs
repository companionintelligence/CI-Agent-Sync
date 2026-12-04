//! Finding, starting and stopping the console, or attaching to one that runs.
//!
//! Without `--url` the terminal console starts its own: it finds a CI Agent Sync checkout
//! ([`store_candidates`]) and a Node of 22.6 or later ([`find_node`]), then runs
//! `node --experimental-strip-types --no-warnings <root>/src/cli.ts atlas --bind 127.0.0.1
//! --port 0` with `CI_AGENT_SYNC_TUI=1`, a pipe on its stdin that is never written and, on
//! Unix, a session of its own without this terminal. The console prints
//! `CI Agent Sync listening at http://127.0.0.1:PORT/`; only that line, on that host, is
//! believed ([`listening_url`]). Its output is drained for its whole life into a
//! bounded buffer and never reaches the terminal. When the pipe closes (a normal exit, an
//! error, a panic, even a kill) the console stops; [`Console::stop`] also waits for it and
//! kills it if it lingers.
//!
//! With `--url` the console must already run on this machine: [`attach`] accepts only a
//! loopback address. No shell is ever used; arguments go to the program as they are.

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use crate::http::Origin;

/// `--experimental-strip-types` arrived in Node 22.6.
pub const MIN_NODE: (u32, u32) = (22, 6);
pub const START_TIMEOUT: Duration = Duration::from_secs(30);
const STOP_TIMEOUT: Duration = Duration::from_secs(5);
/// Lines of the console's output kept for the error screen.
const TAIL_LINES: usize = 60;

/// An environment lookup, so discovery can be tested without touching the real one.
pub type Env<'a> = &'a dyn Fn(&str) -> Option<String>;

/// The process environment.
pub fn process_env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

fn home_dir(env: Env<'_>) -> Option<PathBuf> {
    env("HOME").or_else(|| env("USERPROFILE")).filter(|home| !home.is_empty()).map(PathBuf::from)
}

/// A CI Agent Sync checkout has `src/cli.ts` and `integrations/`.
pub fn is_store(dir: &Path) -> bool {
    dir.join("src").join("cli.ts").is_file() && dir.join("integrations").is_dir()
}

/// Where to look for the checkout, in order: `--root`, `CI_AGENT_SYNC_ROOT`, the checkout
/// this binary was built from, `CI_ROOT/CI-Agent-Sync`, `~/devel/ci/CI-Agent-Sync`.
pub fn store_candidates(root: Option<&Path>, env: Env<'_>) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(root) = root {
        candidates.push(root.to_path_buf());
        // An explicit root is the only candidate: a wrong --root must not quietly pick another.
        return candidates;
    }
    if let Some(dir) = env("CI_AGENT_SYNC_ROOT").filter(|dir| !dir.is_empty()) {
        candidates.push(PathBuf::from(dir));
    }
    candidates.push(Path::new(env!("CARGO_MANIFEST_DIR")).join(".."));
    if let Some(workspace) = env("CI_ROOT").filter(|dir| !dir.is_empty()) {
        candidates.push(PathBuf::from(workspace).join("CI-Agent-Sync"));
    }
    if let Some(home) = home_dir(env) {
        candidates.push(home.join("devel").join("ci").join("CI-Agent-Sync"));
    }
    candidates
}

/// The first candidate that is a checkout, or what was tried.
pub fn store_root(root: Option<&Path>, env: Env<'_>) -> Result<PathBuf, String> {
    let mut tried = Vec::new();
    for candidate in store_candidates(root, env) {
        if is_store(&candidate) {
            return Ok(candidate.canonicalize().unwrap_or(candidate));
        }
        tried.push(candidate.display().to_string());
    }
    let hint = if root.is_some() { "Give --root the folder of a CI Agent Sync checkout (it has src/cli.ts and integrations/)." } else { "Set CI_AGENT_SYNC_ROOT or pass --root PATH, or attach to a running console with --url." };
    Err(format!("No CI Agent Sync checkout was found. Tried:\n  {}\n{hint}", tried.join("\n  ")))
}

/// Node candidates in order: `NODE`, each `PATH` entry, then the usual install folders.
pub fn node_candidates(env: Env<'_>) -> Vec<PathBuf> {
    let exe = if cfg!(windows) { "node.exe" } else { "node" };
    let mut candidates = Vec::new();
    if let Some(node) = env("NODE").filter(|node| !node.is_empty()) {
        candidates.push(PathBuf::from(node));
    }
    if let Some(path) = env("PATH") {
        candidates.extend(std::env::split_paths(&path).filter(|dir| !dir.as_os_str().is_empty()).map(|dir| dir.join(exe)));
    }
    if let Some(home) = home_dir(env) {
        candidates.push(home.join(".local").join("bin").join(exe));
        candidates.push(home.join(".volta").join("bin").join(exe));
        if let Ok(entries) = std::fs::read_dir(home.join(".nvm").join("versions").join("node")) {
            let mut installed: Vec<PathBuf> = entries.flatten().map(|entry| entry.path().join("bin").join(exe)).collect();
            installed.sort();
            installed.reverse();
            candidates.extend(installed);
        }
    }
    candidates.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].iter().map(|dir| Path::new(dir).join(exe)));
    candidates
}

/// `v22.6.0` as numbers.
pub fn parse_node_version(text: &str) -> Option<(u32, u32, u32)> {
    let mut parts = text.trim().trim_start_matches('v').split('.').map(|part| part.parse::<u32>().ok());
    Some((parts.next()??, parts.next()??, parts.next().flatten().unwrap_or(0)))
}

fn node_version(node: &Path) -> Option<(u32, u32, u32)> {
    let output = Command::new(node).arg("--version").stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    if !output.status.success() {
        return None;
    }
    parse_node_version(&String::from_utf8_lossy(&output.stdout))
}

/// The first Node at or above [`MIN_NODE`].
pub fn find_node(env: Env<'_>) -> Result<PathBuf, String> {
    let mut seen: Vec<PathBuf> = Vec::new();
    let mut too_old: Vec<String> = Vec::new();
    for candidate in node_candidates(env) {
        if !candidate.is_file() || seen.contains(&candidate) {
            continue;
        }
        seen.push(candidate.clone());
        if let Some((major, minor, patch)) = node_version(&candidate) {
            if (major, minor) >= MIN_NODE {
                return Ok(candidate);
            }
            too_old.push(format!("{} is v{major}.{minor}.{patch}", candidate.display()));
        }
    }
    let found = if too_old.is_empty() { "No Node was found.".to_string() } else { format!("Found only older versions:\n  {}", too_old.join("\n  ")) };
    Err(format!("The console needs Node {}.{} or later. {found}\nInstall a current Node, or set NODE to its path, and retry.", MIN_NODE.0, MIN_NODE.1))
}

/// The console prints `CI Agent Sync listening at http://127.0.0.1:PORT/`; only that host,
/// with a real port, counts.
pub fn listening_url(line: &str) -> Option<String> {
    let start = line.find("http://127.0.0.1:")?;
    let url: String = line[start..].chars().take_while(|character| !character.is_whitespace()).collect();
    let port = url.trim_start_matches("http://127.0.0.1:").trim_end_matches('/');
    port.parse::<u16>().ok().filter(|port| *port > 0).map(|_| url)
}

/// Attach to a console that already runs: a loopback address only.
pub fn attach(url: &str) -> Result<Origin, String> {
    Origin::parse(url)
}

/// The last lines a console printed, for the error screen. Never shown while it runs.
#[derive(Clone, Default)]
pub struct Tail(Arc<Mutex<VecDeque<String>>>);

impl Tail {
    fn lock(&self) -> MutexGuard<'_, VecDeque<String>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn push(&self, line: String) {
        let mut lines = self.lock();
        if lines.len() == TAIL_LINES {
            lines.pop_front();
        }
        lines.push_back(line);
    }

    pub fn text(&self) -> String {
        self.lock().iter().cloned().collect::<Vec<_>>().join("\n")
    }
}

/// How to start a console: the checkout, the Node, and extra environment (tests set the
/// workspace and state folders here).
#[derive(Clone, Debug)]
pub struct StartOptions {
    pub root: PathBuf,
    pub node: PathBuf,
    pub env: Vec<(String, String)>,
    pub timeout: Duration,
}

/// Start the console in a session of its own, which has no controlling terminal: nothing it
/// runs can paint a question over this one or take its keys. A new process group would not do,
/// since its tools could still open the terminal, and be stopped when they read from it.
#[cfg(unix)]
fn own_session(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    // SAFETY: setsid is async-signal-safe and the closure touches no memory.
    unsafe {
        command.pre_exec(|| if libc::setsid() == -1 { Err(std::io::Error::last_os_error()) } else { Ok(()) });
    }
}

#[cfg(not(unix))]
fn own_session(_: &mut Command) {}

/// A console this process started. Dropping it stops the console.
pub struct Console {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    pub origin: Origin,
    pub tail: Tail,
    pub root: PathBuf,
    pub node: PathBuf,
}

impl std::fmt::Debug for Console {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Console").field("origin", &self.origin).field("root", &self.root).field("pid", &self.pid()).finish()
    }
}

/// Read a pipe to its end, line by line, into the tail; `found` gets the listening address.
fn drain(pipe: impl Read + Send + 'static, tail: Tail, found: Option<mpsc::Sender<String>>) {
    thread::spawn(move || {
        let mut found = found;
        let mut reader = BufReader::new(pipe);
        let mut buffer = Vec::new();
        loop {
            buffer.clear();
            match reader.read_until(b'\n', &mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let line = String::from_utf8_lossy(&buffer).trim_end().to_string();
                    if let Some(url) = found.as_ref().and_then(|_| listening_url(&line)) {
                        if let Some(sender) = found.take() {
                            let _ = sender.send(url);
                        }
                    }
                    tail.push(line);
                }
            }
        }
    });
}

impl Console {
    /// Start a console and wait until it listens.
    pub fn start(options: &StartOptions) -> Result<Console, String> {
        let mut command = Command::new(&options.node);
        command
            .arg("--experimental-strip-types")
            .arg("--no-warnings")
            .arg(options.root.join("src").join("cli.ts"))
            .args(["atlas", "--bind", "127.0.0.1", "--port", "0"])
            .current_dir(&options.root)
            .env("CI_AGENT_SYNC_TUI", "1")
            .env_remove("CI_AGENT_SYNC_DESKTOP")
            // Never written to: the console stops when this pipe closes, so it cannot outlive
            // this process, even after a crash.
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (name, value) in &options.env {
            command.env(name, value);
        }
        own_session(&mut command);
        let mut child = command.spawn().map_err(|error| format!("Could not start {}: {error}", options.node.display()))?;
        let stdin = child.stdin.take();
        let tail = Tail::default();
        let (sender, receiver) = mpsc::channel::<String>();
        if let Some(stdout) = child.stdout.take() {
            drain(stdout, tail.clone(), Some(sender));
        }
        if let Some(stderr) = child.stderr.take() {
            drain(stderr, tail.clone(), None);
        }
        let started = Instant::now();
        let url = loop {
            match receiver.recv_timeout(Duration::from_millis(100)) {
                Ok(url) => break Some(url),
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if let Ok(Some(status)) = child.try_wait() {
                        // Let the drains catch the last lines.
                        thread::sleep(Duration::from_millis(100));
                        return Err(format!("The console stopped before it was ready ({status}).\n{}\n\nNode: {}\nCheckout: {}", tail.text().trim(), options.node.display(), options.root.display()));
                    }
                    if started.elapsed() > options.timeout {
                        break None;
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    let status = child.wait().map(|status| status.to_string()).unwrap_or_else(|_| "unknown status".into());
                    return Err(format!("The console stopped before it was ready ({status}).\n{}\n\nNode: {}\nCheckout: {}", tail.text().trim(), options.node.display(), options.root.display()));
                }
            }
        };
        let Some(url) = url else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("The console did not answer within {} s.\n{}\n\nNode: {}\nCheckout: {}", options.timeout.as_secs(), tail.text().trim(), options.node.display(), options.root.display()));
        };
        match Origin::parse(&url) {
            Ok(origin) => Ok(Console { child: Some(child), stdin, origin, tail, root: options.root.clone(), node: options.node.clone() }),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                Err(format!("The console printed an address this console does not trust ({url}): {error}"))
            }
        }
    }

    pub fn pid(&self) -> Option<u32> {
        self.child.as_ref().map(Child::id)
    }

    /// Whether the console still runs.
    pub fn running(&mut self) -> bool {
        matches!(self.child.as_mut().map(Child::try_wait), Some(Ok(None)))
    }

    /// Stop the console: close its stdin (it stops by itself), wait, and kill it if it lingers.
    pub fn stop(&mut self) {
        self.stdin.take();
        let Some(mut child) = self.child.take() else {
            return;
        };
        let deadline = Instant::now() + STOP_TIMEOUT;
        loop {
            match child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(25)),
                _ => break,
            }
        }
        let _ = child.kill();
        let _ = child.wait();
    }
}

impl Drop for Console {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: Vec<(&'static str, String)>) -> impl Fn(&str) -> Option<String> {
        move |name| pairs.iter().find(|(key, _)| *key == name).map(|(_, value)| value.clone())
    }

    #[test]
    fn reads_only_a_loopback_listening_line() {
        assert_eq!(listening_url("CI Agent Sync listening at http://127.0.0.1:52011/").as_deref(), Some("http://127.0.0.1:52011/"));
        assert_eq!(listening_url("CI Agent Sync listening at http://0.0.0.0:52011/"), None);
        assert_eq!(listening_url("CI Agent Sync listening at http://127.0.0.1:0/"), None);
        assert_eq!(listening_url("http://127.0.0.1:99999/"), None);
        assert_eq!(listening_url("nothing here"), None);
    }

    #[test]
    fn looks_for_the_store_in_order() {
        let lookup = env(vec![("CI_AGENT_SYNC_ROOT", "/a/store".into()), ("CI_ROOT", "/ws".into()), ("HOME", "/home/me".into())]);
        let candidates = store_candidates(None, &lookup);
        assert_eq!(candidates[0], PathBuf::from("/a/store"));
        assert_eq!(candidates[1], Path::new(env!("CARGO_MANIFEST_DIR")).join(".."));
        assert_eq!(candidates[2], PathBuf::from("/ws/CI-Agent-Sync"));
        assert_eq!(candidates[3], PathBuf::from("/home/me/devel/ci/CI-Agent-Sync"));
        // --root is the only candidate when given.
        assert_eq!(store_candidates(Some(Path::new("/given")), &lookup), vec![PathBuf::from("/given")]);
        // Empty variables are skipped.
        let empty = env(vec![("CI_AGENT_SYNC_ROOT", String::new()), ("CI_ROOT", String::new())]);
        assert_eq!(store_candidates(None, &empty).len(), 1);
    }

    #[test]
    fn finds_this_checkout_and_reports_what_it_tried() {
        let lookup = env(vec![]);
        let root = store_root(None, &lookup).expect("the checkout this was built from");
        assert!(is_store(&root));
        let error = store_root(Some(Path::new("/no/such/store")), &lookup).expect_err("a wrong root");
        assert!(error.contains("/no/such/store") && error.contains("--root"), "{error}");
    }

    #[test]
    fn looks_for_node_in_order() {
        let lookup = env(vec![("NODE", "/custom/node".into()), ("PATH", "/first:/second".into()), ("HOME", "/nowhere-home".into())]);
        let candidates = node_candidates(&lookup);
        let exe = if cfg!(windows) { "node.exe" } else { "node" };
        assert_eq!(candidates[0], PathBuf::from("/custom/node"));
        assert_eq!(candidates[1], Path::new("/first").join(exe));
        assert_eq!(candidates[2], Path::new("/second").join(exe));
        assert_eq!(candidates[3], Path::new("/nowhere-home/.local/bin").join(exe));
        assert!(candidates.ends_with(&[Path::new("/opt/homebrew/bin").join(exe), Path::new("/usr/local/bin").join(exe), Path::new("/usr/bin").join(exe)]));
    }

    #[test]
    fn parses_node_versions() {
        assert_eq!(parse_node_version("v22.6.0\n"), Some((22, 6, 0)));
        assert_eq!(parse_node_version("v24.11"), Some((24, 11, 0)));
        assert_eq!(parse_node_version("nonsense"), None);
        assert!(parse_node_version("v22.5.1").is_some_and(|(major, minor, _)| (major, minor) < MIN_NODE));
    }

    #[test]
    fn refuses_a_missing_node_with_a_clear_message() {
        let lookup = env(vec![("NODE", "/no/such/node".into()), ("PATH", "/no/such/dir".into()), ("HOME", "/no/such/home".into())]);
        // The usual folders may hold a real Node on this machine; only check the message shape.
        if let Err(message) = find_node(&lookup) {
            assert!(message.contains("22.6") && message.contains("NODE"), "{message}");
        }
    }

    /// A console in this terminal's session could paint its tools' questions over the screen
    /// and take the keys.
    #[cfg(unix)]
    #[test]
    fn the_console_gets_a_session_of_its_own() {
        use std::os::unix::fs::PermissionsExt;
        let folder = std::env::temp_dir().join(format!("agent-atlas-tui-session-{}", std::process::id()));
        std::fs::create_dir_all(&folder).expect("a folder");
        // A stand-in Node: it says where it listens, then waits for its stdin to close.
        let node = folder.join("node");
        std::fs::write(&node, "#!/bin/sh\necho 'CI Agent Sync listening at http://127.0.0.1:9/'\nexec cat > /dev/null\n").expect("a stand-in");
        std::fs::set_permissions(&node, std::fs::Permissions::from_mode(0o755)).expect("executable");
        let mut console = Console::start(&StartOptions { root: folder.clone(), node, env: Vec::new(), timeout: START_TIMEOUT }).expect("the stand-in starts");
        let pid = console.pid().expect("running") as libc::pid_t;
        // SAFETY: getsid only reads.
        let session = unsafe { libc::getsid(pid) };
        console.stop();
        std::fs::remove_dir_all(&folder).expect("removed");
        assert_eq!(session, pid, "the console leads a session of its own");
    }

    #[test]
    fn attaches_to_loopback_only() {
        assert!(attach("http://127.0.0.1:4000").is_ok());
        assert!(attach("http://localhost:4000/").is_ok());
        assert!(attach("http://10.0.0.2:4000").is_err());
        assert!(attach("http://example.com:4000").is_err());
    }
}
