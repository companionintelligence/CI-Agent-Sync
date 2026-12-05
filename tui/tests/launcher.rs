//! bin/agent-atlas-tui names its own checkout with --root, except when the arguments say where
//! the console is: --url attaches to one that runs, and --root starts another checkout's.

#![cfg(unix)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

/// The arguments the launcher hands the console, from a stand-in `cargo` that prints them.
fn handed(args: &[&str]) -> Vec<String> {
    let folder = std::env::temp_dir().join(format!("agent-atlas-tui-launcher-{}-{}", std::process::id(), args.join("-").replace(['/', ':', '='], "_")));
    fs::create_dir_all(&folder).expect("a folder");
    let cargo = folder.join("cargo");
    fs::write(&cargo, "#!/bin/sh\nwhile [ \"$1\" != \"--\" ]; do shift; done\nshift\nfor arg in \"$@\"; do echo \"$arg\"; done\n").expect("a stand-in");
    fs::set_permissions(&cargo, fs::Permissions::from_mode(0o755)).expect("executable");
    let launcher = Path::new(env!("CARGO_MANIFEST_DIR")).join("../bin/agent-atlas-tui");
    let output = Command::new("zsh").arg("-f").arg(&launcher).args(args).env("PATH", format!("{}:/usr/bin:/bin", folder.display())).output().expect("zsh");
    fs::remove_dir_all(&folder).expect("removed");
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8_lossy(&output.stdout).lines().map(str::to_string).collect()
}

fn checkout() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..").canonicalize().expect("the checkout")
}

#[test]
fn the_launcher_names_its_checkout_only_when_nothing_else_does() {
    let own = handed(&[]);
    assert_eq!(own.first().map(String::as_str), Some("--root"));
    assert_eq!(Path::new(&own[1]).canonicalize().expect("a path"), checkout());
    assert_eq!(handed(&["--url", "http://127.0.0.1:8787"]), ["--url", "http://127.0.0.1:8787"]);
    assert_eq!(handed(&["--url=http://127.0.0.1:8787"]), ["--url=http://127.0.0.1:8787"]);
    assert_eq!(handed(&["--root", "elsewhere"]), ["--root", "elsewhere"]);
    assert_eq!(handed(&["--version"]).len(), 3);
}
