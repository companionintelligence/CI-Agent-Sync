#!/usr/bin/env bash
# Install the Rust toolchain that scripts/verify.sh builds, tests and lints the terminal
# console (tui/) with, and make it the default for the later steps of a GitHub Actions job.
# It is pinned because a newer clippy adds lints, and verify.sh fails on any warning: bump
# it deliberately, after `rustup run <version> cargo clippy --locked -- -D warnings` is
# clean in tui/.
set -euo pipefail

readonly version=1.99.1
rustup toolchain install "$version" --profile minimal --component clippy
rustup default "$version"
