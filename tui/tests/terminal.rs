//! The program itself on a pseudo-terminal of its own, attached to the fake console: what its
//! main loop does with keys that arrive together.

#![cfg(unix)]

mod common;

use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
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

/// The program on a terminal of its own, attached to `console`.
struct Running {
    keys: File,
    program: Child,
}

impl Running {
    /// Start it and wait until it has loaded the workspace.
    fn start(console: &FakeConsole) -> Running {
        let (keys, terminal) = pseudo_terminal(120, 36);
        let mut command = Command::new(env!("CARGO_BIN_EXE_agent-atlas-tui"));
        command.arg("--url").arg(console.origin().url()).env_clear().env("TERM", "xterm-256color");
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
        // Read what it draws, or it would stop once the terminal's buffer filled.
        let mut screen = keys.try_clone().expect("screen");
        thread::spawn(move || {
            let mut bytes = [0; 4096];
            while matches!(screen.read(&mut bytes), Ok(count) if count > 0) {}
        });
        let running = Running { keys, program };
        until(|| !console.asked("/api/console/status").is_empty(), "the program loads the workspace");
        running
    }

    /// Type `keys` in one go, as a terminal sends them when they are typed ahead.
    fn send(&mut self, keys: &str) {
        self.keys.write_all(keys.as_bytes()).expect("typed");
    }

    fn exit(&mut self) -> std::process::ExitStatus {
        let mut status = None;
        until(|| { status = self.program.try_wait().expect("the program"); status.is_some() }, "the program ends");
        status.expect("ended")
    }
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
    let mut running = Running::start(&console);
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
