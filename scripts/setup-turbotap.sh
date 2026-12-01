#!/usr/bin/env bash
# Set up turbotap, which drives a physical iPhone over Wi-Fi through a patched WebDriverAgent.
#
# Builds the CLI from one reviewed commit of its upstream repository, and installs the turbotap skill (only that
# skill) through the pinned skill pack in integrations/skills.yaml. The installed copy is edited: the steps that
# unlock or deploy the device now wait for the owner's approval. Nothing here contacts the iPhone or the Mac that
# signs WebDriverAgent. docs/phone-agent-tools.md covers the device steps and the risks; read it before you apply.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO_URL="https://github.com/Maxteabag/turbotap.git"
# Reviewed on 2026-11-30 at commit 2636a01 (main, the PR #48 merge). Move the pin only after reading the upstream
# diff and redoing the review in docs/phone-agent-tools.md.
PINNED_COMMIT="2636a0162773049ef53db2fbc4b91cf9c25bc24f"
TOOLS_DIR="${CI_AGENT_SYNC_TOOLS:-$HOME/.local/share/ci-agent-sync/tools}/turbotap"
SRC="$TOOLS_DIR/src"
STATE="$TOOLS_DIR/install.env"
BIN_DIR="${TURBOTAP_BIN_DIR:-$HOME/.local/bin}"
BIN="$BIN_DIR/turbotap"
CONFIG="$HOME/.config/turbotap/config.json"

usage() {
  cat <<'EOF'
Set up turbotap from a pinned, reviewed commit. Commands that change anything print a plan
unless --apply is given.

Usage:
  ./scripts/setup-turbotap.sh status
  ./scripts/setup-turbotap.sh install [--apply]
  ./scripts/setup-turbotap.sh skills [--agent claude|codex] [--replace] [--apply]
  ./scripts/setup-turbotap.sh verify
  ./scripts/setup-turbotap.sh deploy-plan

Commands:
  status       Read-only. Pinned commit, checkout, installed binary and config file mode.
  install      Clone the pinned commit, build it with cargo --locked and install the binary to
               ~/.local/bin/turbotap. Records the binary's SHA-256 for verify.
  skills       Install the turbotap skill, and only that skill, with scripts/install-skill-pack.mjs.
               --replace moves an older install to the pinned commit. Without --apply it runs the
               installer's dry run. With --apply it fails unless the skill was installed or is current.
  verify       Read-only. The installed binary still matches the hash recorded at install time.
  deploy-plan  Shows where the device and Mac steps are documented. Runs nothing.

Environment: TURBOTAP_BIN_DIR (default ~/.local/bin), CI_AGENT_SYNC_TOOLS (default ~/.local/share/ci-agent-sync/tools).
EOF
}

fail() {
  printf 'Error: %s\n' "$1" >&2
  exit 1
}

need() {  # $1 command, $2 how to install it
  command -v "$1" >/dev/null 2>&1 || fail "$1 was not found on PATH. $2"
}

plan() {
  printf '  - %s\n' "$1"
}

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}

# Reads one value that install recorded, or prints nothing when there is no record.
state_value() {
  if [[ -f "$STATE" ]]; then
    sed -n "s/^$1=//p" "$STATE" | head -n 1
  fi
}

mode_of() {
  stat -f '%Lp' "$1" 2>/dev/null || stat -c '%a' "$1"
}

cmd_status() {
  echo "pinned commit : $PINNED_COMMIT"
  if [[ -d "$SRC/.git" ]]; then
    echo "checkout      : $(git -C "$SRC" rev-parse HEAD 2>/dev/null || echo unreadable) at $SRC"
  else
    echo "checkout      : missing at $SRC"
  fi
  if [[ -x "$BIN" ]]; then
    echo "binary        : present at $BIN"
  else
    echo "binary        : missing at $BIN"
  fi
  if [[ -f "$STATE" ]]; then
    echo "install record: $STATE (commit $(state_value COMMIT))"
  else
    echo "install record: none, install has not run"
  fi
  if [[ -f "$CONFIG" ]]; then
    echo "config        : present, mode $(mode_of "$CONFIG"), contents not shown"
  else
    echo "config        : missing at $CONFIG (docs/phone-agent-tools.md lists the keys to set)"
  fi
}

cmd_install() {
  local apply="$1" sha
  if [[ -e "$BIN" && ! -f "$STATE" ]]; then
    fail "$BIN exists but was not installed by this script. Move it aside, then run again."
  fi
  echo "Plan for turbotap at $PINNED_COMMIT:"
  echo "  prerequisites: git $(command -v git >/dev/null 2>&1 && echo present || echo missing), cargo $(command -v cargo >/dev/null 2>&1 && echo present || echo missing)"
  plan "clone $REPO_URL into $SRC when it is missing; refuse if the checkout has local changes"
  plan "fetch origin, then check out $PINNED_COMMIT detached and confirm HEAD matches it"
  plan "cargo build --locked --release with CARGO_TARGET_DIR=$SRC/target (Cargo.lock pins the crates; their build scripts run)"
  plan "install $SRC/target/release/turbotap to $BIN (mode 0755) and record its SHA-256 in $STATE"
  if [[ "$apply" != 1 ]]; then
    echo "Plan only. Run again with --apply to make these changes."
    return 0
  fi
  need git "Install the Xcode command line tools or run: brew install git"
  need cargo "Install Rust with: brew install rust"
  mkdir -p "$TOOLS_DIR"
  if [[ ! -d "$SRC/.git" ]]; then
    git clone --quiet "$REPO_URL" "$SRC"
  fi
  if [[ -n "$(git -C "$SRC" status --porcelain)" ]]; then
    fail "$SRC has local changes. Commit or move them aside; this script will not discard them."
  fi
  git -C "$SRC" fetch --quiet origin
  git -C "$SRC" checkout --quiet --detach "$PINNED_COMMIT"
  [[ "$(git -C "$SRC" rev-parse HEAD)" == "$PINNED_COMMIT" ]] || fail "the checkout is not at the pinned commit"
  (cd "$SRC" && CARGO_TARGET_DIR="$SRC/target" cargo build --locked --release)
  [[ -x "$SRC/target/release/turbotap" ]] || fail "the build did not produce $SRC/target/release/turbotap"
  mkdir -p "$BIN_DIR"
  install -m 0755 "$SRC/target/release/turbotap" "$BIN"
  sha="$(sha256_of "$BIN")" || fail "could not hash $BIN"
  printf 'COMMIT=%s\nSHA256=%s\n' "$PINNED_COMMIT" "$sha" > "$STATE"
  echo "Installed $BIN at $PINNED_COMMIT. Next: ./scripts/setup-turbotap.sh verify"
}

cmd_skills() {
  local apply="$1" agent="$2" replace="$3" out
  need node "Install Node 22 or newer."
  [[ -d "$ROOT/node_modules/yaml" ]] || fail "run npm ci in $ROOT first; the installer reads integrations/skills.yaml with the yaml package"
  local flags=(--agent "$agent")
  if [[ "$replace" == 1 ]]; then
    flags+=(--replace)
  fi
  if [[ "$apply" != 1 ]]; then
    flags+=(--dry-run)
    echo "Dry run. Run again with --apply to write the skill."
  fi
  if ! out="$(cd "$ROOT" && node scripts/install-skill-pack.mjs turbotap-skills "${flags[@]}" 2>&1)"; then
    printf '%s\n' "$out" >&2
    fail "the skill installer stopped. Its message is above; nothing after the failing step was written."
  fi
  printf '%s\n' "$out"
  if [[ "$apply" == 1 ]] && ! grep -Eq '^installed [1-9]' <<<"$out"; then
    if grep -Fq 'keep turbotap: already at this commit' <<<"$out"; then
      echo "The turbotap skill is already at the pinned commit."
      return 0
    fi
    fail "the turbotap skill was not installed or updated (see the messages above). To move an older install to the pinned commit, run again with --replace."
  fi
}

cmd_verify() {
  [[ -f "$STATE" ]] || fail "turbotap was not installed by this script; run install first"
  [[ "$(state_value COMMIT)" == "$PINNED_COMMIT" ]] || fail "the install record names another commit; run install --apply again"
  [[ -x "$BIN" ]] || fail "$BIN is missing; run install --apply again"
  [[ "$(sha256_of "$BIN")" == "$(state_value SHA256)" ]] || fail "$BIN no longer matches the recorded hash; run install --apply again"
  echo "ok: $BIN matches the pinned install ($PINNED_COMMIT)"
  echo "Reminder: the device control port is plain HTTP with no authentication. Keep it on an isolated network (docs/phone-agent-tools.md)."
}

cmd_deploy_plan() {
  cat <<'EOF'
The device and Mac steps are not run by this script. They change the iPhone, the Mac that signs
WebDriverAgent (keychain, provisioning profiles, SSH) and the network. Read the device and Mac steps
section of docs/phone-agent-tools.md, and run anything from it yourself.
EOF
}

main() {
  local cmd="${1:-}" apply=0 agent=claude replace=0
  if (($# > 0)); then shift; fi
  while (($#)); do
    case "$1" in
      --apply) apply=1 ;;
      --replace) replace=1 ;;
      --agent)
        [[ $# -ge 2 ]] || fail "--agent needs a value: claude or codex"
        agent="$2"
        shift
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      *) fail "unknown argument: $1" ;;
    esac
    shift
  done
  case "$cmd" in
    status) cmd_status ;;
    install) cmd_install "$apply" ;;
    skills)
      case "$agent" in
        claude | codex) ;;
        *) fail "--agent must be claude or codex" ;;
      esac
      cmd_skills "$apply" "$agent" "$replace"
      ;;
    verify) cmd_verify ;;
    deploy-plan) cmd_deploy_plan ;;
    "" | -h | --help | help) usage ;;
    *) fail "unknown command: $cmd (run with --help)" ;;
  esac
}

main "$@"
