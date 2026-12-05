//! Entering and leaving the full-screen terminal, always cleanly.
//!
//! [`enter`] turns on raw mode, the alternate screen, mouse reporting and bracketed paste,
//! and returns a [`TerminalGuard`]. The terminal is restored (raw mode off, alternate screen
//! left, mouse and paste reporting off, cursor shown) when the guard drops, on a normal exit
//! and on an error, and by the panic hook [`install_panic_hook`] before a panic's message is
//! printed. [`restore`] is idempotent, so the paths may overlap. [`StopSignals`] catches
//! SIGTERM and SIGHUP, so that they too end the program through these paths.

use std::io::{self, Stdout, Write};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::Arc;
#[cfg(unix)]
use std::thread;

use ratatui::backend::CrosstermBackend;
use ratatui::crossterm::event::{DisableBracketedPaste, DisableMouseCapture, EnableBracketedPaste, EnableMouseCapture};
use ratatui::crossterm::terminal::{self, EnterAlternateScreen, LeaveAlternateScreen};
use ratatui::crossterm::{cursor, execute};
use ratatui::Terminal;
#[cfg(unix)]
use signal_hook::consts::signal::{SIGHUP, SIGTERM};
#[cfg(unix)]
use signal_hook::iterator::Signals;

static ACTIVE: AtomicBool = AtomicBool::new(false);

pub type Tui = Terminal<CrosstermBackend<Stdout>>;

/// Restores the terminal when dropped.
pub struct TerminalGuard {
    pub terminal: Tui,
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        restore();
    }
}

/// Enter the full-screen terminal.
pub fn enter() -> io::Result<TerminalGuard> {
    terminal::enable_raw_mode()?;
    ACTIVE.store(true, Ordering::SeqCst);
    let mut stdout = io::stdout();
    if let Err(error) = execute!(stdout, EnterAlternateScreen, EnableMouseCapture, EnableBracketedPaste, cursor::Hide) {
        restore();
        return Err(error);
    }
    match Terminal::new(CrosstermBackend::new(stdout)) {
        Ok(terminal) => Ok(TerminalGuard { terminal }),
        Err(error) => {
            restore();
            Err(error)
        }
    }
}

/// Leave the full-screen terminal. Safe to call more than once and from a panic.
pub fn restore() {
    if !ACTIVE.swap(false, Ordering::SeqCst) {
        return;
    }
    let mut stdout = io::stdout();
    let _ = execute!(stdout, DisableBracketedPaste, DisableMouseCapture, LeaveAlternateScreen, cursor::Show);
    let _ = terminal::disable_raw_mode();
    let _ = stdout.flush();
}

/// Restore the terminal before the default panic message prints, so it stays readable.
pub fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        restore();
        previous(info);
    }));
}

/// SIGTERM and SIGHUP, caught so that the program stops as it does on quit: what it started
/// is stopped and the terminal restored. [`StopSignals::end`] then ends the process by the
/// signal that arrived.
pub struct StopSignals(Arc<AtomicI32>);

impl StopSignals {
    /// Call `stop` when SIGTERM or SIGHUP arrives.
    #[cfg(unix)]
    pub fn catch(stop: impl Fn() + Send + 'static) -> io::Result<StopSignals> {
        let mut signals = Signals::new([SIGHUP, SIGTERM])?;
        let arrived = Arc::new(AtomicI32::new(0));
        let kept = arrived.clone();
        thread::spawn(move || {
            for signal in signals.forever() {
                kept.store(signal, Ordering::SeqCst);
                stop();
            }
        });
        Ok(StopSignals(arrived))
    }

    /// Nothing to catch here.
    #[cfg(not(unix))]
    pub fn catch(_stop: impl Fn() + Send + 'static) -> io::Result<StopSignals> {
        Ok(StopSignals(Arc::new(AtomicI32::new(0))))
    }

    /// If a signal arrived, end the process as it would have. Call once the terminal is
    /// restored.
    pub fn end(&self) {
        #[cfg(unix)]
        if let signal @ 1.. = self.0.load(Ordering::SeqCst) {
            let _ = signal_hook::low_level::emulate_default_handler(signal);
        }
    }
}

/// Put `text` on the system clipboard through the terminal (OSC 52). Terminals without it
/// ignore the sequence; the text is shown on screen too, so nothing depends on it.
pub fn copy_to_clipboard(text: &str) {
    let sequence = format!("\x1b]52;c;{}\x07", crate::codec::base64(text.as_bytes()));
    let mut stdout = io::stdout();
    let _ = stdout.write_all(sequence.as_bytes());
    let _ = stdout.flush();
}
