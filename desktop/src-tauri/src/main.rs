//! CI Agent Sync desktop shell.
//!
//! The window opens on a small bootstrap page, starts the console from a CI Agent Sync
//! checkout with the Node on this machine (`agentctl atlas --bind 127.0.0.1 --port 0`), and
//! then navigates to the URL the console prints. The console keeps every guard it has in a
//! browser tab: a loopback-only bind, a per-launch token for writes, and a confirmation for
//! each action. The page served from 127.0.0.1 gets no Tauri IPC (no capability lists a
//! remote URL). Quitting the app stops the console.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex, MutexGuard};
use std::thread;
use std::time::Duration;

use tauri::{AppHandle, Manager, RunEvent, State, Url};

/// `--experimental-strip-types` arrived in Node 22.6.
const MIN_NODE: (u32, u32) = (22, 6);
const START_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Default)]
struct Console {
    child: Mutex<Option<Child>>,
    error: Mutex<Option<String>>,
    home: Mutex<Option<Url>>,
    starting: AtomicBool,
    quitting: AtomicBool,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from)
}

/// No console window flashes up on Windows for the child processes.
fn quiet(command: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    command
}

fn is_store(dir: &Path) -> bool {
    dir.join("src").join("cli.ts").is_file() && dir.join("integrations").is_dir()
}

/// The CI Agent Sync checkout: CI_AGENT_SYNC_ROOT, the checkout this shell was built from,
/// or CI-Agent-Sync under the workspace root (CI_ROOT, or ~/devel/ci).
fn store_root() -> Result<PathBuf, String> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = std::env::var_os("CI_AGENT_SYNC_ROOT") {
        candidates.push(PathBuf::from(dir));
    }
    candidates.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join(".."));
    let workspace = std::env::var_os("CI_ROOT").map(PathBuf::from).or_else(|| home_dir().map(|home| home.join("devel").join("ci")));
    if let Some(workspace) = workspace {
        candidates.push(workspace.join("CI-Agent-Sync"));
    }
    let mut tried = Vec::new();
    for candidate in candidates {
        if is_store(&candidate) {
            return Ok(candidate.canonicalize().unwrap_or(candidate));
        }
        tried.push(candidate.display().to_string());
    }
    Err(format!(
        "No CI Agent Sync checkout was found. Tried:\n  {}\nSet CI_AGENT_SYNC_ROOT to the checkout and reopen the app.",
        tried.join("\n  ")
    ))
}

/// The PATH a terminal would have. An app opened from the Finder starts with a minimal
/// PATH, so ask the user's shell once, with a time limit; fall back to the current PATH.
fn shell_path() -> String {
    let fallback = std::env::var("PATH").unwrap_or_default();
    #[cfg(unix)]
    {
        let shell = std::env::var("SHELL").ok().filter(|value| !value.is_empty()).unwrap_or_else(|| "/bin/zsh".to_string());
        for flags in ["-ilc", "-lc"] {
            if let Some(path) = ask_shell_path(&shell, flags) {
                return path;
            }
        }
    }
    fallback
}

#[cfg(unix)]
fn ask_shell_path(shell: &str, flags: &str) -> Option<String> {
    const MARK: &str = "__CI_AGENT_SYNC_PATH__";
    let mut child = Command::new(shell)
        .arg(flags)
        .arg(format!("printf '{MARK}%s{MARK}' \"$PATH\""))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let mut out = String::new();
        let _ = stdout.read_to_string(&mut out);
        let _ = sender.send(out);
    });
    let out = receiver.recv_timeout(Duration::from_secs(5));
    let _ = child.kill();
    let _ = child.wait();
    let out = out.ok()?;
    let start = out.find(MARK)? + MARK.len();
    let end = start + out[start..].find(MARK)?;
    Some(out[start..end].to_string()).filter(|path| !path.trim().is_empty())
}

fn node_version(node: &Path) -> Option<(u32, u32, u32)> {
    let output = quiet(Command::new(node).arg("--version").stdin(Stdio::null())).output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut parts = text.trim().trim_start_matches('v').split('.').map(|part| part.parse::<u32>().ok());
    Some((parts.next()??, parts.next()??, parts.next().flatten().unwrap_or(0)))
}

/// The first Node at or above 22.6: NODE, then PATH, then the usual install folders.
fn find_node(path: &str) -> Result<PathBuf, String> {
    let exe = if cfg!(windows) { "node.exe" } else { "node" };
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(node) = std::env::var_os("NODE") {
        candidates.push(PathBuf::from(node));
    }
    candidates.extend(std::env::split_paths(path).map(|dir| dir.join(exe)));
    if let Some(home) = home_dir() {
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

    let mut seen: Vec<PathBuf> = Vec::new();
    let mut too_old: Vec<String> = Vec::new();
    for candidate in candidates {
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
    Err(format!(
        "CI Agent Sync needs Node {}.{} or later. {found}\nInstall a current Node, or set NODE to its path, and retry.",
        MIN_NODE.0, MIN_NODE.1
    ))
}

/// The console prints `CI Agent Sync listening at http://127.0.0.1:PORT/`; only that host counts.
fn listening_url(line: &str) -> Option<String> {
    let start = line.find("http://127.0.0.1:")?;
    let url: String = line[start..].chars().take_while(|character| !character.is_whitespace()).collect();
    let port = url.trim_start_matches("http://127.0.0.1:").trim_end_matches('/');
    port.parse::<u16>().ok().filter(|port| *port > 0).map(|_| url)
}

fn start_console() -> Result<(Child, Url), String> {
    let root = store_root()?;
    let path = shell_path();
    let node = find_node(&path)?;
    let mut child = quiet(
        Command::new(&node)
            .arg("--experimental-strip-types")
            .arg("--no-warnings")
            .arg(root.join("src").join("cli.ts"))
            .args(["atlas", "--bind", "127.0.0.1", "--port", "0"])
            .current_dir(&root)
            .env("PATH", &path)
            .env("CI_AGENT_SYNC_DESKTOP", "1")
            // Never written to: the console stops when this pipe closes, so it cannot
            // outlive the app, even after a crash.
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped()),
    )
    .spawn()
    .map_err(|error| format!("Could not start {}: {error}", node.display()))?;

    let stdout = child.stdout.take().ok_or("The console has no output pipe")?;
    let stderr = child.stderr.take().ok_or("The console has no error pipe")?;
    let (sender, receiver) = mpsc::channel::<String>();
    // Both pipes are drained for the console's whole life, so neither can fill and stall it.
    thread::spawn(move || {
        let mut sender = Some(sender);
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(url) = listening_url(&line) {
                if let Some(sender) = sender.take() {
                    let _ = sender.send(url);
                }
            }
        }
    });
    let errors = thread::spawn(move || {
        let mut text = String::new();
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            eprintln!("console: {line}");
            if text.len() < 4_000 {
                text.push_str(&line);
                text.push('\n');
            }
        }
        text
    });

    match receiver.recv_timeout(START_TIMEOUT) {
        Ok(url) => match Url::parse(&url) {
            Ok(url) => Ok((child, url)),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                Err(format!("The console printed an address that is not a URL ({url}): {error}"))
            }
        },
        Err(error) => {
            let _ = child.kill();
            let status = child.wait().map(|status| status.to_string()).unwrap_or_else(|_| "unknown status".to_string());
            let detail = errors.join().unwrap_or_default();
            let why = match error {
                mpsc::RecvTimeoutError::Timeout => format!("did not answer within {} s", START_TIMEOUT.as_secs()),
                mpsc::RecvTimeoutError::Disconnected => format!("stopped before it was ready ({status})"),
            };
            Err(format!("The console {why}.\n{}\n\nNode: {}\nCheckout: {}", detail.trim(), node.display(), root.display()))
        }
    }
}

fn fail(app: &AppHandle, message: String) {
    eprintln!("{message}");
    *lock(&app.state::<Console>().error) = Some(message.clone());
    if let Some(window) = app.get_webview_window("main") {
        let script = format!("window.showError && window.showError({})", serde_json::to_string(&message).unwrap_or_default());
        let _ = window.eval(&script);
    }
}

fn go_home(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else { return };
    let saved = lock(&app.state::<Console>().home).clone();
    let fallback = if cfg!(windows) { "http://tauri.localhost/" } else { "tauri://localhost/" };
    if let Some(url) = saved.filter(|url| url.scheme() != "about").or_else(|| Url::parse(fallback).ok()) {
        let _ = window.navigate(url);
    }
}

fn stop(app: &AppHandle) {
    if let Some(mut child) = lock(&app.state::<Console>().child).take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

fn launch(app: AppHandle) {
    let state = app.state::<Console>();
    if state.starting.swap(true, Ordering::SeqCst) {
        return;
    }
    *lock(&state.error) = None;
    match start_console() {
        Ok((mut child, url)) => {
            if state.quitting.load(Ordering::SeqCst) {
                let _ = child.kill();
                let _ = child.wait();
            } else {
                *lock(&state.child) = Some(child);
                match app.get_webview_window("main") {
                    Some(window) => {
                        if let Err(error) = window.navigate(url) {
                            fail(&app, format!("Could not open the console: {error}"));
                        }
                    }
                    None => fail(&app, "The main window is gone.".to_string()),
                }
            }
        }
        Err(message) => fail(&app, message),
    }
    state.starting.store(false, Ordering::SeqCst);
}

/// If the console stops on its own, show why on the bootstrap page and offer a retry.
fn watch(app: AppHandle) {
    loop {
        thread::sleep(Duration::from_secs(1));
        let state = app.state::<Console>();
        if state.quitting.load(Ordering::SeqCst) {
            return;
        }
        let exited = {
            let mut child = lock(&state.child);
            match child.as_mut().map(|running| running.try_wait()) {
                Some(Ok(Some(status))) => {
                    child.take();
                    Some(status.to_string())
                }
                _ => None,
            }
        };
        if let Some(status) = exited {
            *lock(&state.error) = Some(format!("The console stopped ({status}). Retry starts it again."));
            go_home(&app);
        }
    }
}

/// The last start error, for the bootstrap page when it loads.
#[tauri::command]
fn status(state: State<'_, Console>) -> Option<String> {
    lock(&state.error).clone()
}

/// Stop any console this app started and start a fresh one.
#[tauri::command]
fn retry(app: AppHandle) {
    stop(&app);
    thread::spawn(move || launch(app));
}

fn main() {
    let app = tauri::Builder::default()
        .manage(Console::default())
        .invoke_handler(tauri::generate_handler![status, retry])
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                if let Ok(url) = window.url() {
                    *lock(&app.state::<Console>().home) = Some(url);
                }
            }
            let launcher = app.handle().clone();
            thread::spawn(move || launch(launcher));
            let watcher = app.handle().clone();
            thread::spawn(move || watch(watcher));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the CI Agent Sync window could not be built");
    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            handle.state::<Console>().quitting.store(true, Ordering::SeqCst);
            stop(handle);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::listening_url;

    #[test]
    fn reads_only_a_loopback_listening_line() {
        assert_eq!(listening_url("CI Agent Sync listening at http://127.0.0.1:52011/").as_deref(), Some("http://127.0.0.1:52011/"));
        assert_eq!(listening_url("CI Agent Sync listening at http://0.0.0.0:52011/"), None);
        assert_eq!(listening_url("CI Agent Sync listening at http://127.0.0.1:0/"), None);
        assert_eq!(listening_url("http://127.0.0.1:99999/"), None);
        assert_eq!(listening_url("nothing here"), None);
    }
}
