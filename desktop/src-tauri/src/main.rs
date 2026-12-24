//! CI Agent Sync desktop shell.
//!
//! The window opens on a small bootstrap page, starts the packaged console
//! (`agentctl atlas --bind 127.0.0.1 --port 0`), and
//! then navigates to the URL the console prints. The console keeps every guard it has in a
//! browser tab: a loopback-only bind, a per-launch token for writes, and a confirmation for
//! each action. The page served from 127.0.0.1 gets no Tauri IPC (no capability lists a
//! remote URL), and the window shows only that page and the app's own: web links open in the
//! default browser. Quitting the app stops the console.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::ffi::{OsStr, OsString};
use std::io::{BufRead, BufReader};
#[cfg(unix)]
use std::io::Read;
#[cfg(unix)]
use std::os::unix::ffi::OsStringExt;
use std::path::Path;
#[cfg(not(feature = "bundled-engine"))]
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, RunEvent, State, Url, WebviewWindow, WebviewWindowBuilder};

/// `--experimental-strip-types` arrived in Node 22.6.
#[cfg(not(feature = "bundled-engine"))]
const MIN_NODE: (u32, u32) = (22, 6);
const START_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a console whose input is closed gets to stop before it is killed.
const STOP_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Default)]
struct Console {
    child: Mutex<Option<Child>>,
    error: Mutex<Option<String>>,
    home: Mutex<Option<Url>>,
    /// The address of the console the window was last sent to.
    origin: Mutex<Option<Url>>,
    starting: AtomicBool,
    quitting: AtomicBool,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(not(feature = "bundled-engine"))]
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

#[cfg(not(feature = "bundled-engine"))]
fn is_store(dir: &Path) -> bool {
    dir.join("src").join("cli.ts").is_file() && dir.join("integrations").is_dir()
}

/// The CI Agent Sync checkout: CI_AGENT_SYNC_ROOT, the checkout this shell was built from,
/// or CI-Agent-Sync under the workspace root (CI_ROOT, or ~/devel/ci).
#[cfg(not(feature = "bundled-engine"))]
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

/// Variables of the user's shell that say where the harness tools and Agent Sync keep their
/// settings and state. The console gets them, so it reads and writes the folders a terminal does.
#[cfg(unix)]
const SHELL_FOLDERS: [&str; 9] = [
    "CODEX_HOME",
    "CLAUDE_CONFIG_DIR",
    "XDG_CONFIG_HOME",
    "XDG_STATE_HOME",
    "CI_AGENT_SYNC_STATE",
    "HERMES_HOME",
    "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_DIR",
    "CI_ROOT",
];

/// Printed around the shell's answer, to keep out what its startup files print.
#[cfg(unix)]
const MARK: &str = "__CI_AGENT_SYNC_ENV__";

/// What the console takes from the user's shell: the PATH a terminal would have, and the
/// SHELL_FOLDERS set there.
#[derive(Debug)]
struct ShellEnv {
    path: OsString,
    folders: Vec<(&'static str, OsString)>,
}

/// An app opened from the Finder starts with a minimal environment, so ask the user's shell
/// once, with a time limit; fall back to the app's own.
fn shell_env() -> ShellEnv {
    #[cfg(unix)]
    {
        let shell = std::env::var("SHELL").ok().filter(|value| !value.is_empty()).unwrap_or_else(|| "/bin/zsh".to_string());
        for flags in ["-ilc", "-lc"] {
            if let Some(found) = ask_shell(&shell, flags) {
                return found;
            }
        }
    }
    ShellEnv { path: std::env::var_os("PATH").unwrap_or_default(), folders: Vec::new() }
}

#[cfg(unix)]
fn ask_shell(shell: &str, flags: &str) -> Option<ShellEnv> {
    let mut child = Command::new(shell)
        .arg(flags)
        // `env -0` prints what the shell exports, the same way in every shell.
        .arg(format!("printf %s {MARK}; /usr/bin/env -0; printf %s {MARK}"))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let mut out = Vec::new();
        let _ = stdout.read_to_end(&mut out);
        let _ = sender.send(out);
    });
    let out = receiver.recv_timeout(Duration::from_secs(5));
    let _ = child.kill();
    let _ = child.wait();
    read_shell_env(&out.ok()?)
}

/// Reads `env -0` output printed between two marks. Of SHELL_FOLDERS only full paths are kept: a
/// relative one would be read from the console's own folder, inside the app.
#[cfg(unix)]
fn read_shell_env(out: &[u8]) -> Option<ShellEnv> {
    let mark = MARK.as_bytes();
    let start = out.windows(mark.len()).position(|window| window == mark)? + mark.len();
    let end = out.windows(mark.len()).rposition(|window| window == mark)?;
    let mut path = None;
    let mut folders = Vec::new();
    for entry in out.get(start..end)?.split(|&byte| byte == 0) {
        let Some(at) = entry.iter().position(|&byte| byte == b'=') else { continue };
        let (name, value) = (&entry[..at], OsString::from_vec(entry[at + 1..].to_vec()));
        if name == b"PATH" {
            path = Some(value).filter(|value| !value.is_empty());
        } else if let Some(&name) = SHELL_FOLDERS.iter().find(|folder| folder.as_bytes() == name) {
            if Path::new(&value).is_absolute() {
                folders.push((name, value));
            }
        }
    }
    Some(ShellEnv { path: path?, folders })
}

#[cfg(not(feature = "bundled-engine"))]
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
#[cfg(not(feature = "bundled-engine"))]
fn find_node(path: &OsStr) -> Result<PathBuf, String> {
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

/// The console's PATH: the bundle's launchers, the user's folders, then the bundled Node, so the
/// user's own tools and Node come first. A folder that cannot be listed (a ':' in its name) is
/// left out: the console's Node runs by its full path, and AGENT_SYNC_NODE names it.
#[cfg(feature = "bundled-engine")]
fn engine_path(engine: &Path, inherited: &OsStr) -> Result<OsString, String> {
    let folders = std::iter::once(engine.join("bin"))
        .chain(std::env::split_paths(inherited))
        .chain(std::iter::once(engine.join("runtime").join("bin")))
        .filter(|folder| std::env::join_paths([folder]).is_ok());
    std::env::join_paths(folders).map_err(|error| error.to_string())
}

/// Release bundles resolve both the engine and Node relative to the installed application.
#[cfg(feature = "bundled-engine")]
fn console_command(app: &AppHandle) -> Result<Command, String> {
    let engine = app.path().resource_dir().map_err(|error| error.to_string())?.join("engine");
    let node_dir = engine.join("runtime").join("bin");
    let root = engine.join("lib").join("agent-sync");
    let cli = root.join("dist").join("cli.js");
    let node = node_dir.join(if cfg!(windows) { "node.exe" } else { "node" });
    if !cli.is_file() || !node.is_file() {
        return Err("The bundled Agent Sync engine is missing. Reinstall the app.".into());
    }
    let shell = shell_env();
    let path = engine_path(&engine, &shell.path)?;
    let mut command = Command::new(&node);
    command
        .arg(cli)
        .current_dir(root)
        .envs(shell.folders)
        .env("PATH", path)
        .env("AGENT_SYNC_NODE", &node)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH");
    Ok(command)
}

#[cfg(not(feature = "bundled-engine"))]
fn console_command(_app: &AppHandle) -> Result<Command, String> {
    let root = store_root()?;
    let shell = shell_env();
    let node = find_node(&shell.path)?;
    let mut command = Command::new(node);
    command
        .args(["--experimental-strip-types", "--no-warnings"])
        .arg(root.join("src").join("cli.ts"))
        .current_dir(root)
        .envs(shell.folders)
        .env("PATH", shell.path);
    Ok(command)
}

fn start_console(app: &AppHandle) -> Result<(Child, Url), String> {
    let mut command = console_command(app)?;
    let mut child = quiet(&mut command)
        .args(["atlas", "--bind", "127.0.0.1", "--port", "0"])
        .env("CI_AGENT_SYNC_DESKTOP", "1")
        .env_remove("CI_AGENT_SYNC_HUB")
        // Never written to: the console stops when this pipe closes.
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("Could not start Agent Sync: {error}"))?;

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
            Ok(url) => Ok((child, landing_url(url))),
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
            Err(format!("The console {why}.\n{}", detail.trim()))
        }
    }
}

fn landing_url(url: Url) -> Url {
    #[cfg(feature = "bundled-engine")]
    {
        let mut url = url;
        url.set_fragment(Some("/backups"));
        url
    }
    #[cfg(not(feature = "bundled-engine"))]
    url
}

/// The pages built into the app, or the dev server `cargo tauri dev` serves them from.
fn app_page(app: &AppHandle) -> Option<Url> {
    let dev = if tauri::is_dev() { app.config().build.dev_url.clone() } else { None };
    dev.or_else(|| Url::parse(if cfg!(windows) { "http://tauri.localhost/" } else { "tauri://localhost/" }).ok())
}

/// Whether `url` is a blank frame or has the origin of one of `pages`.
fn same_origin(url: &Url, pages: &[Option<Url>]) -> bool {
    let origin = |url: &Url| (url.scheme().to_string(), url.host_str().map(str::to_string), url.port_or_known_default());
    url.scheme() == "about" || pages.iter().flatten().any(|page| origin(page) == origin(url))
}

/// Whether the window may show `url`: a page of the app or of the console. The console's
/// documents are plain text with no way back, so they open in the browser instead.
fn may_show(app: &AppHandle, url: &Url) -> bool {
    let console = lock(&app.state::<Console>().origin).clone();
    same_origin(url, &[app_page(app), console]) && !url.path().starts_with("/docs/")
}

/// Open a web link in the default browser. Other kinds of address are not opened.
fn open_in_browser(url: &Url) {
    if !matches!(url.scheme(), "http" | "https") {
        return;
    }
    let mut command = if cfg!(target_os = "macos") {
        Command::new("/usr/bin/open")
    } else if cfg!(windows) {
        let mut command = Command::new("rundll32");
        command.arg("url.dll,FileProtocolHandler");
        command
    } else {
        Command::new("xdg-open")
    };
    match quiet(&mut command).arg(url.as_str()).stdin(Stdio::null()).spawn() {
        Ok(mut child) => {
            thread::spawn(move || child.wait());
        }
        Err(error) => eprintln!("Could not open {url} in the browser: {error}"),
    }
}

/// The window tauri.conf.json describes ("create": false there), kept to the pages `may_show`
/// allows. Any other web link opens in the default browser, and no new window opens.
fn main_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let (navigation, popups) = (app.clone(), app.clone());
    WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?
        .on_navigation(move |url| {
            let allowed = may_show(&navigation, url);
            if !allowed {
                open_in_browser(url);
            }
            allowed
        })
        .on_new_window(move |url, _| {
            if !may_show(&popups, &url) {
                open_in_browser(&url);
            }
            NewWindowResponse::Deny
        })
        .build()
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
    if let Some(url) = saved.filter(|url| url.scheme() != "about").or_else(|| app_page(app)) {
        let _ = window.navigate(url);
    }
}

/// Close the console's input, which ends it along with the tools it runs, and kill it only if it
/// is still running after STOP_TIMEOUT.
fn end(mut child: Child) -> Option<ExitStatus> {
    drop(child.stdin.take());
    let deadline = Instant::now() + STOP_TIMEOUT;
    while matches!(child.try_wait(), Ok(None)) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    child.wait().ok()
}

fn stop(app: &AppHandle) {
    let child = lock(&app.state::<Console>().child).take();
    if let Some(child) = child {
        end(child);
    }
}

fn launch(app: AppHandle) {
    let state = app.state::<Console>();
    if state.starting.swap(true, Ordering::SeqCst) {
        return;
    }
    *lock(&state.error) = None;
    match start_console(&app) {
        Ok((child, url)) => {
            if state.quitting.load(Ordering::SeqCst) {
                end(child);
            } else {
                *lock(&state.child) = Some(child);
                *lock(&state.origin) = Some(url.clone());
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
    // Off the main thread: ending the old console can take a few seconds.
    thread::spawn(move || {
        stop(&app);
        launch(app);
    });
}

/// How to run the same console in a browser: with the bundle's launcher, or the checkout's.
#[cfg(feature = "bundled-engine")]
#[tauri::command]
fn browser_command(app: AppHandle) -> Option<String> {
    let launcher = app.path().resource_dir().ok()?.join("engine").join("bin").join("agent-atlas");
    launcher.is_file().then(|| format!("'{}' --open", launcher.display().to_string().replace('\'', "'\\''")))
}

#[cfg(not(feature = "bundled-engine"))]
#[tauri::command]
fn browser_command() -> Option<String> {
    Some("./bin/agent-atlas --open".to_string())
}

fn main() {
    let app = tauri::Builder::default()
        .manage(Console::default())
        .invoke_handler(tauri::generate_handler![status, retry, browser_command])
        .setup(|app| {
            let window = main_window(app.handle())?;
            if let Ok(url) = window.url() {
                *lock(&app.state::<Console>().home) = Some(url);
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
    use super::{end, listening_url, same_origin, Url};

    #[test]
    fn the_window_shows_only_the_app_and_console_pages() {
        let url = |text: &str| Url::parse(text).unwrap();
        let pages = [Some(url("tauri://localhost/")), Some(url("http://127.0.0.1:52011/#/backups"))];
        for allowed in ["about:blank", "about:srcdoc", "tauri://localhost/index.html", "http://127.0.0.1:52011/setup", "http://127.0.0.1:52011/api/console/prototype?name=a"] {
            assert!(same_origin(&url(allowed), &pages), "{allowed}");
        }
        for refused in ["https://github.com/companionintelligence", "http://127.0.0.1:52012/", "http://localhost:52011/", "tauri://elsewhere/", "file:///etc/hosts", "data:text/html,x"] {
            assert!(!same_origin(&url(refused), &pages), "{refused}");
        }
        assert!(!same_origin(&url("http://127.0.0.1:52011/"), &[pages[0].clone(), None]));
    }

    #[cfg(unix)]
    #[test]
    fn closing_its_input_ends_a_console_and_a_deaf_one_is_killed() {
        use std::process::{Command, Stdio};

        let spawn = |script: &str| Command::new("/bin/sh").args(["-c", script]).stdin(Stdio::piped()).spawn().unwrap();
        // Ends by itself once its input closes, as the console does.
        assert_eq!(end(spawn("cat >/dev/null; exit 7")).and_then(|status| status.code()), Some(7));
        assert_eq!(end(spawn("exec sleep 30")).and_then(|status| status.code()), None);
    }

    #[cfg(unix)]
    #[test]
    fn the_console_gets_the_path_and_the_folders_the_shell_exports() {
        use std::ffi::OsString;

        let answer = |variables: &[&str]| {
            let mut out = b"text the startup files print\n".to_vec();
            out.extend_from_slice(super::MARK.as_bytes());
            for variable in variables {
                out.extend_from_slice(variable.as_bytes());
                out.push(0);
            }
            out.extend_from_slice(super::MARK.as_bytes());
            super::read_shell_env(&out)
        };
        let every = super::SHELL_FOLDERS.map(|name| format!("{name}=/home/me/{name}"));
        let mut variables: Vec<&str> = every.iter().map(String::as_str).collect();
        // Values with "=" and line breaks come through whole, and nothing else is taken.
        variables.extend(["PATH=/opt/tools:/usr/bin", "OPENAI_API_KEY=unused", "NOTE=a\nCODEX_HOME=/not/this"]);
        let found = answer(&variables).expect("an answer");
        assert_eq!(found.path, "/opt/tools:/usr/bin");
        assert_eq!(found.folders, super::SHELL_FOLDERS.map(|name| (name, OsString::from(format!("/home/me/{name}")))));

        // A relative or empty value is left as the app has it.
        let found = answer(&["PATH=/bin", "CODEX_HOME=", "CI_ROOT=devel/ci", "HERMES_HOME=~/hermes", "CLAUDE_CONFIG_DIR=/a b/c=d"]).expect("an answer");
        assert_eq!(found.folders, [("CLAUDE_CONFIG_DIR", OsString::from("/a b/c=d"))]);

        assert!(answer(&["CODEX_HOME=/x"]).is_none(), "an answer without PATH");
        assert!(super::read_shell_env(b"PATH=/bin\0").is_none(), "an answer without marks");
        assert!(super::read_shell_env(format!("{}PATH=/bin\0", super::MARK).as_bytes()).is_none(), "a cut-off answer");
    }

    #[cfg(unix)]
    #[test]
    fn the_question_is_one_every_shell_here_answers() {
        // Without their startup files, so nothing of this machine's is read.
        for (shell, flags) in [("/bin/sh", "-c"), ("/bin/bash", "-c"), ("/bin/zsh", "-fc"), ("/bin/csh", "-fc")] {
            if std::path::Path::new(shell).exists() {
                let found = super::ask_shell(shell, flags).unwrap_or_else(|| panic!("{shell} did not answer"));
                assert!(!found.path.is_empty(), "{shell}");
            }
        }
    }

    #[cfg(feature = "bundled-engine")]
    #[test]
    fn the_bundled_node_is_last_and_an_unlistable_folder_is_left_out() {
        use std::path::{Path, PathBuf};

        let path = super::engine_path(Path::new("/app/engine"), "/usr/bin:/bin".as_ref()).unwrap();
        let folders: Vec<PathBuf> = std::env::split_paths(&path).collect();
        assert_eq!(folders, ["/app/engine/bin", "/usr/bin", "/bin", "/app/engine/runtime/bin"].map(PathBuf::from));
        #[cfg(unix)]
        {
            let odd = super::engine_path(Path::new("/a:b/engine"), "/usr/bin".as_ref()).unwrap();
            assert_eq!(std::env::split_paths(&odd).collect::<Vec<_>>(), [PathBuf::from("/usr/bin")]);
        }
    }

    #[test]
    fn reads_only_a_loopback_listening_line() {
        assert_eq!(listening_url("CI Agent Sync listening at http://127.0.0.1:52011/").as_deref(), Some("http://127.0.0.1:52011/"));
        assert_eq!(listening_url("CI Agent Sync listening at http://0.0.0.0:52011/"), None);
        assert_eq!(listening_url("CI Agent Sync listening at http://127.0.0.1:0/"), None);
        assert_eq!(listening_url("http://127.0.0.1:99999/"), None);
        assert_eq!(listening_url("nothing here"), None);
    }
}
