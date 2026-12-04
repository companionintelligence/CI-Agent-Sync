//! Entering and leaving the full-screen terminal, always cleanly.
//!
//! [`enter`] turns on raw mode, the alternate screen, mouse reporting and bracketed paste,
//! and returns a [`TerminalGuard`]. The terminal is restored (raw mode off, alternate screen
//! left, mouse and paste reporting off, cursor shown) when the guard drops, on a normal exit
//! and on an error, and by the panic hook [`install_panic_hook`] before a panic's message is
//! printed. [`restore`] is idempotent, so the paths may overlap.

use std::io::{self, Stdout, Write};
use std::sync::atomic::{AtomicBool, Ordering};

use ratatui::backend::CrosstermBackend;
use ratatui::crossterm::event::{DisableBracketedPaste, DisableMouseCapture, EnableBracketedPaste, EnableMouseCapture};
use ratatui::crossterm::terminal::{self, EnterAlternateScreen, LeaveAlternateScreen};
use ratatui::crossterm::{cursor, execute};
use ratatui::Terminal;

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

/// Put `text` on the system clipboard through the terminal (OSC 52). Terminals without it
/// ignore the sequence; the text is shown on screen too, so nothing depends on it.
pub fn copy_to_clipboard(text: &str) {
    let sequence = format!("\x1b]52;c;{}\x07", crate::codec::base64(text.as_bytes()));
    let mut stdout = io::stdout();
    let _ = stdout.write_all(sequence.as_bytes());
    let _ = stdout.flush();
}
