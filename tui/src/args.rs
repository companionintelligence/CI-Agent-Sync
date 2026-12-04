//! Command-line arguments: `--url`, `--root`, `--help` and `--version`.

use std::path::PathBuf;

pub const USAGE: &str = "\
Usage: agent-atlas-tui [--root PATH | --url URL]

The CI Agent Sync console in a terminal. Without --url it starts the console from a
CI Agent Sync checkout on 127.0.0.1 (a free port) and stops it on exit.

Options:
  --root PATH   the CI Agent Sync checkout to start the console from
  --url URL     attach to a console that already runs on this machine, such as
                http://127.0.0.1:8787 (loopback addresses only; it keeps running)
  -h, --help    show this help
  -V, --version show the version

The checkout, without --root: $CI_AGENT_SYNC_ROOT, the checkout this was built from,
$CI_ROOT/CI-Agent-Sync, then ~/devel/ci/CI-Agent-Sync.

Environment:
  NODE        the Node (22.6 or later) to start the console with; else PATH and the
              usual install folders
  CI_ROOT     the workspace the console scans for repositories
  NO_COLOR    no colour (focus and selection use reverse video)
  COLORTERM   truecolor or 24bit for exact colours; else 256 or 16 colours from TERM
  COLORFGBG   a light background (such as 0;15) switches to the light colours

Keys: ? in the console lists them. q quits.";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Options {
    pub url: Option<String>,
    pub root: Option<PathBuf>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Command {
    Run(Options),
    Help,
    Version,
}

/// Parse the arguments after the program name.
pub fn parse(args: impl IntoIterator<Item = String>) -> Result<Command, String> {
    let mut options = Options::default();
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        let (name, inline) = match arg.split_once('=') {
            Some((name, value)) if name.starts_with("--") => (name.to_string(), Some(value.to_string())),
            _ => (arg.clone(), None),
        };
        let mut value = |name: &str| -> Result<String, String> {
            match inline.clone().or_else(|| args.next()) {
                Some(value) if !value.is_empty() => Ok(value),
                _ => Err(format!("{name} needs a value")),
            }
        };
        match name.as_str() {
            "-h" | "--help" => return Ok(Command::Help),
            "-V" | "--version" => return Ok(Command::Version),
            "--url" => {
                if options.url.is_some() {
                    return Err("--url was given twice".into());
                }
                options.url = Some(value("--url")?);
            }
            "--root" => {
                if options.root.is_some() {
                    return Err("--root was given twice".into());
                }
                options.root = Some(PathBuf::from(value("--root")?));
            }
            other if other.starts_with('-') => return Err(format!("Unknown option: {other}")),
            other => return Err(format!("Unexpected argument: {other}")),
        }
    }
    if options.url.is_some() && options.root.is_some() {
        return Err("Give --url or --root, not both: --url attaches to a running console, --root starts one".into());
    }
    Ok(Command::Run(options))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_all(args: &[&str]) -> Result<Command, String> {
        parse(args.iter().map(|arg| arg.to_string()))
    }

    #[test]
    fn reads_options_in_both_forms() {
        assert_eq!(parse_all(&[]), Ok(Command::Run(Options::default())));
        assert_eq!(parse_all(&["--url", "http://127.0.0.1:8787"]), Ok(Command::Run(Options { url: Some("http://127.0.0.1:8787".into()), root: None })));
        assert_eq!(parse_all(&["--root=/tmp/store"]), Ok(Command::Run(Options { url: None, root: Some(PathBuf::from("/tmp/store")) })));
        assert_eq!(parse_all(&["--help", "--nonsense"]), Ok(Command::Help));
        assert_eq!(parse_all(&["-V"]), Ok(Command::Version));
    }

    #[test]
    fn refuses_what_it_does_not_know() {
        assert!(parse_all(&["--url"]).unwrap_err().contains("needs a value"));
        assert!(parse_all(&["--url="]).unwrap_err().contains("needs a value"));
        assert!(parse_all(&["--root", "a", "--root", "b"]).unwrap_err().contains("twice"));
        assert!(parse_all(&["--url", "http://127.0.0.1:1", "--root", "a"]).unwrap_err().contains("not both"));
        assert!(parse_all(&["--port", "1"]).unwrap_err().contains("Unknown option"));
        assert!(parse_all(&["serve"]).unwrap_err().contains("Unexpected argument"));
    }
}
