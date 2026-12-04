//! The program itself on a pseudo-terminal of its own, with the fake console behind it: what
//! its main loop does with keys that arrive together, and while it quits.

#![cfg(unix)]

mod common;

use std::fs::{self, File};
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use common::FakeConsole;

/// A new pseudo-terminal of this size: its two ends, closed in any program started from here
/// unless handed over.
fn pseudo_terminal(columns: u16, rows: u16) -> (File, File) {
    let (mut ours, mut theirs) = (0, 0);
    let mut size = libc::winsize { ws_row: rows, ws_col: columns, ws_xpixel: 0, ws_ypixel: 0 };
    // SAFETY: openpty writes the two descriptors it opens; no name or attributes are asked.
    let opened = unsafe { libc::openpty(&mut ours, &mut theirs, std::ptr::null_mut(), std::ptr::null_mut(), &mut size) };
    assert_eq!(opened, 0, "{}", std::io::Error::last_os_error());
    for descriptor in [ours, theirs] {
        // SAFETY: the descriptor is open.
        assert_eq!(unsafe { libc::fcntl(descriptor, libc::F_SETFD, libc::FD_CLOEXEC) }, 0);
    }
    // SAFETY: both are open, and owned from here on.
    unsafe { (File::from_raw_fd(ours), File::from_raw_fd(theirs)) }
}

const COLUMNS: u16 = 120;
const ROWS: u16 = 36;

/// The program on a terminal of its own.
struct Running {
    keys: File,
    program: Child,
    /// Everything it has written to the terminal.
    drawn: Arc<Mutex<Vec<u8>>>,
}

impl Running {
    /// Start it attached to `console` and wait until it has loaded the workspace.
    fn attached(console: &FakeConsole) -> Running {
        let url = console.origin().url();
        Running::start(console, move |command| {
            command.arg("--url").arg(url);
        })
    }

    /// Start it with a console of its own: a stand-in Node says it listens where `console`
    /// does and, once its stdin closes, takes a moment to stop.
    fn with_own_console(console: &FakeConsole, folder: &Path) -> Running {
        fs::create_dir_all(folder.join("src")).expect("a checkout");
        fs::create_dir_all(folder.join("integrations")).expect("a checkout");
        fs::write(folder.join("src").join("cli.ts"), "").expect("a checkout");
        let node = folder.join("node");
        let url = console.origin().url();
        fs::write(&node, format!("#!/bin/sh\n[ \"$1\" = \"--version\" ] && echo v22.22.0 && exit 0\necho 'CI Agent Sync listening at {}/'\ncat > /dev/null\nsleep 1\n", url.trim_end_matches('/'))).expect("a stand-in");
        fs::set_permissions(&node, fs::Permissions::from_mode(0o755)).expect("executable");
        let root = folder.to_path_buf();
        Running::start(console, move |command| {
            command.arg("--root").arg(root).env("NODE", node).env("PATH", "/usr/bin:/bin");
        })
    }

    fn start(console: &FakeConsole, set_up: impl FnOnce(&mut Command)) -> Running {
        let (keys, terminal) = pseudo_terminal(COLUMNS, ROWS);
        let mut command = Command::new(env!("CARGO_BIN_EXE_agent-atlas-tui"));
        command.env_clear().env("TERM", "xterm-256color");
        set_up(&mut command);
        command.stdin(Stdio::from(terminal.try_clone().expect("terminal"))).stdout(Stdio::from(terminal.try_clone().expect("terminal"))).stderr(Stdio::from(terminal));
        // SAFETY: setsid and the ioctl are async-signal-safe.
        unsafe {
            command.pre_exec(|| {
                // A session of its own with this terminal as its terminal, as in a window.
                if libc::setsid() == -1 || libc::ioctl(0, libc::TIOCSCTTY as _, 0) == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let program = command.spawn().expect("the program");
        // The command holds this end of the terminal: dropped, the reader ends with the program.
        drop(command);
        // Read what it draws, or it would stop once the terminal's buffer filled.
        let mut screen = keys.try_clone().expect("screen");
        let drawn = Arc::new(Mutex::new(Vec::new()));
        let kept = drawn.clone();
        thread::spawn(move || {
            let mut bytes = [0; 4096];
            while let Ok(count @ 1..) = screen.read(&mut bytes) {
                kept.lock().expect("drawn").extend_from_slice(&bytes[..count]);
            }
        });
        let running = Running { keys, program, drawn };
        until(|| !console.asked("/api/console/status").is_empty(), "the program loads the workspace");
        running
    }

    /// Type `keys` in one go, as a terminal sends them when they are typed ahead.
    fn send(&mut self, keys: &str) {
        self.keys.write_all(keys.as_bytes()).expect("typed");
    }

    /// What its screen shows, or showed when it last left it.
    fn screen(&self) -> String {
        let drawn = self.drawn.lock().expect("drawn");
        let drawn = String::from_utf8_lossy(&drawn);
        screen_after(drawn.rsplit_once("\x1b[?1049l").map_or(&*drawn, |(before, _)| before))
    }

    /// Whether it left the full screen.
    fn left_the_screen(&self) -> bool {
        String::from_utf8_lossy(&self.drawn.lock().expect("drawn")).contains("\x1b[?1049l")
    }

    /// Whether the terminal reads whole lines and echoes them again, as before raw mode.
    fn reads_lines(&self) -> bool {
        // SAFETY: tcgetattr fills the mode of the open terminal.
        let mut mode = unsafe { std::mem::zeroed::<libc::termios>() };
        assert_eq!(unsafe { libc::tcgetattr(self.keys.as_raw_fd(), &mut mode) }, 0, "{}", std::io::Error::last_os_error());
        mode.c_lflag & (libc::ICANON | libc::ECHO) == libc::ICANON | libc::ECHO
    }

    fn exit(&mut self) -> std::process::ExitStatus {
        let mut status = None;
        until(|| { status = self.program.try_wait().expect("the program"); status.is_some() }, "the program ends");
        status.expect("ended")
    }
}

/// The rows a terminal shows after `output`: enough of one for what ratatui writes (cursor
/// moves, clearing and text).
fn screen_after(output: &str) -> String {
    let blank = || vec![vec![' '; usize::from(COLUMNS)]; usize::from(ROWS)];
    let mut rows = blank();
    let (mut row, mut column) = (0usize, 0usize);
    let mut characters = output.chars();
    while let Some(character) = characters.next() {
        if character == '\x1b' {
            if characters.next() != Some('[') {
                continue;
            }
            let mut values = String::new();
            let action = characters.by_ref().find(|next| ('@'..='~').contains(next) || { values.push(*next); false });
            match action {
                Some('H') => {
                    let mut numbers = values.split(';').map(|value| value.parse::<usize>().unwrap_or(1));
                    row = numbers.next().unwrap_or(1).saturating_sub(1);
                    column = numbers.next().unwrap_or(1).saturating_sub(1);
                }
                Some('J') if values == "2" => rows = blank(),
                _ => {}
            }
        } else if !character.is_control() {
            if let Some(cell) = rows.get_mut(row).and_then(|cells| cells.get_mut(column)) {
                *cell = character;
            }
            column += 1;
        }
    }
    rows.iter().map(|cells| cells.iter().collect::<String>()).collect::<Vec<_>>().join("\n")
}

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.program.kill();
        let _ = self.program.wait();
    }
}

fn until(mut done: impl FnMut() -> bool, what: &str) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while !done() {
        assert!(Instant::now() < deadline, "never: {what}");
        thread::sleep(Duration::from_millis(20));
    }
}

/// `c` and `y` sent together (typed ahead, or by a script) only ask: the question is drawn
/// before any yes can reach it.
#[test]
fn keys_that_arrive_together_cannot_answer_the_question_they_open() {
    let console = FakeConsole::start();
    let mut running = Running::attached(&console);
    running.send("cy");
    thread::sleep(Duration::from_millis(1500));
    assert!(console.writes().is_empty(), "{:?}", console.writes());
    // The question is on screen by now.
    running.send("y");
    until(|| !console.writes().is_empty(), "the check is sent");
    assert_eq!(console.writes()[0].path(), "/api/action/spec-check");
    running.send("q");
    assert!(running.exit().success());
}

/// Quitting a console this program started asks while its check runs, and says that the
/// console is stopping before it waits for it.
#[test]
fn quitting_its_own_console_asks_about_a_running_check_and_says_it_is_stopping() {
    let console = FakeConsole::start();
    console.hold("/api/action/spec-check");
    let folder = std::env::temp_dir().join(format!("agent-atlas-tui-quit-{}", std::process::id()));
    let mut running = Running::with_own_console(&console, &folder);
    running.send("c");
    until(|| running.screen().contains("Run the check?"), "the check is asked about");
    running.send("y");
    until(|| !console.writes().is_empty(), "the check is sent");
    running.send("q");
    until(|| running.screen().contains("Quit and stop the check?"), "quitting asks");
    running.send("y");
    let status = running.exit();
    until(|| running.screen().contains("Stopping the console…"), "it says the console is stopping");
    fs::remove_dir_all(&folder).expect("removed");
    assert!(status.success(), "{status}");
}

/// SIGTERM and SIGHUP end the program as quitting does, without asking: the console it started
/// is stopped, the terminal is given back, and the process still ends by the signal.
#[test]
fn a_signal_to_stop_gives_the_terminal_back() {
    for signal in [libc::SIGTERM, libc::SIGHUP] {
        let console = FakeConsole::start();
        console.hold("/api/action/spec-check");
        let folder = std::env::temp_dir().join(format!("agent-atlas-tui-signal-{signal}-{}", std::process::id()));
        let mut running = Running::with_own_console(&console, &folder);
        running.send("c");
        until(|| running.screen().contains("Run the check?"), "the check is asked about");
        running.send("y");
        until(|| !console.writes().is_empty(), "the check is sent");
        assert!(!running.reads_lines(), "the program reads key by key");
        // SAFETY: the signal goes to the program started here, which is running.
        assert_eq!(unsafe { libc::kill(running.program.id() as libc::pid_t, signal) }, 0);
        let status = running.exit();
        until(|| running.left_the_screen(), "it leaves the full screen");
        assert!(running.reads_lines(), "the terminal is still raw");
        until(|| running.screen().contains("Stopping the console…"), "it says the console is stopping");
        fs::remove_dir_all(&folder).expect("removed");
        assert_eq!(status.signal(), Some(signal), "{status}");
    }
}
