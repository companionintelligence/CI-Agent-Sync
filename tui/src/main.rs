//! `agent-atlas-tui`: the CI Agent Sync console in a terminal. See the crate docs and
//! `agent-atlas-tui --help`.

use std::process::ExitCode;
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use agent_atlas_tui::app::{App, Config, Msg, Target};
use agent_atlas_tui::args::{self, Command, Options, USAGE};
use agent_atlas_tui::launch;
use agent_atlas_tui::terminal;
use agent_atlas_tui::theme::Theme;
use ratatui::crossterm::event;

/// How often the screen refreshes on its own (spinners, toasts, the console's health).
const TICK: Duration = Duration::from_millis(250);
/// The most input events handed over at once.
const MAX_WAITING: usize = 4096;

fn main() -> ExitCode {
    match args::parse(std::env::args().skip(1)) {
        Ok(Command::Help) => {
            println!("{USAGE}");
            ExitCode::SUCCESS
        }
        Ok(Command::Version) => {
            println!("agent-atlas-tui {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Ok(Command::Run(options)) => match run(options) {
            Ok(()) => ExitCode::SUCCESS,
            Err(message) => {
                eprintln!("agent-atlas-tui: {message}");
                ExitCode::FAILURE
            }
        },
        Err(message) => {
            eprintln!("agent-atlas-tui: {message}\n\n{USAGE}");
            ExitCode::from(2)
        }
    }
}

fn run(options: Options) -> Result<(), String> {
    let target = match &options.url {
        Some(url) => Target::Attach(launch::attach(url)?),
        None => Target::Start { root: options.root.clone() },
    };
    let config = Config { target, theme: Theme::from_env(&launch::process_env), console_env: Vec::new(), node: None };

    let (tx, rx) = mpsc::channel::<Msg>();
    // Caught before the terminal changes, so no signal can leave it that way.
    let stop = tx.clone();
    let signals = terminal::StopSignals::catch(move || {
        let _ = stop.send(Msg::Stop);
    })
    .map_err(|error| format!("Could not watch for signals: {error}"))?;
    terminal::install_panic_hook();
    let mut guard = terminal::enter().map_err(|error| format!("Could not set up the terminal: {error}"))?;

    // Keys, mouse, paste and resizes, as many as are waiting in one message, so that keys
    // typed ahead are all handled before the next draw.
    let input = tx.clone();
    thread::spawn(move || loop {
        match event::poll(TICK) {
            Ok(true) => {
                let mut waiting = Vec::new();
                while waiting.len() < MAX_WAITING {
                    match event::read() {
                        Ok(event) => waiting.push(event),
                        Err(_) => return,
                    }
                    if !matches!(event::poll(Duration::ZERO), Ok(true)) {
                        break;
                    }
                }
                if input.send(Msg::Inputs(waiting)).is_err() {
                    break;
                }
            }
            Ok(false) => {}
            Err(_) => break,
        }
    });
    let ticker = tx.clone();
    thread::spawn(move || loop {
        thread::sleep(TICK);
        if ticker.send(Msg::Tick).is_err() {
            break;
        }
    });

    let mut app = App::new(config, tx);
    app.start();
    let result = (|| -> Result<(), String> {
        loop {
            app.paint(&mut guard.terminal).map_err(|error| format!("Could not draw: {error}"))?;
            let Ok(message) = rx.recv() else {
                return Ok(());
            };
            app.update(message);
            // Take what else is waiting before drawing again.
            while let Ok(message) = rx.try_recv() {
                app.update(message);
                if app.should_quit() {
                    break;
                }
            }
            for text in app.take_clipboard() {
                terminal::copy_to_clipboard(&text);
            }
            if app.should_quit() {
                return Ok(());
            }
        }
    })();
    // Stopping a console this app started can take a moment: say so rather than freeze.
    if app.announce_stop() {
        let _ = app.paint(&mut guard.terminal);
    }
    app.shutdown();
    drop(guard);
    signals.end();
    result
}
