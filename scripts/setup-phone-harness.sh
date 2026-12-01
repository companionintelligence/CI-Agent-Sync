#!/usr/bin/env bash
# Set up phone-harness, which runs short Python scripts that operate a phone: iPhone Mirroring on a Mac
# (Apple Vision OCR and event injection) or an Android over adb.
#
# Installs one released PyPI version, turns telemetry off, and writes the skill text that version prints, with a
# provenance file. It never runs the cloud, update, pairing or background commands. docs/phone-agent-tools.md covers
# the macOS permissions, the cloud features and the risks; read it first.
set -euo pipefail
umask 077

# Reviewed on 2026-11-30 against PyPI release 0.3.3 and repository commit f5096606. The two were not compared with
# each other. Move the pin only after redoing the review in docs/phone-agent-tools.md.
PH_VERSION="0.3.3"
PH_PYTHON="3.12"
SKILL_NAME="phone-harness"
MARKER="Installed by CI-Agent-Sync scripts/setup-phone-harness.sh"

usage() {
  cat <<'EOF'
Set up phone-harness from a pinned PyPI release. Commands that change anything print a plan
unless --apply is given.

Usage:
  ./scripts/setup-phone-harness.sh status
  ./scripts/setup-phone-harness.sh install [--apply]
  ./scripts/setup-phone-harness.sh telemetry [--apply]
  ./scripts/setup-phone-harness.sh skill [--agent claude|codex] [--apply]
  ./scripts/setup-phone-harness.sh env
  ./scripts/setup-phone-harness.sh verify

Commands:
  status     Read-only. Installed version, uv, adb, the iPhone Mirroring app, telemetry, skill state.
  install    uv tool install phone-harness==0.3.3, with telemetry and the update check off for the install.
  telemetry  Sets telemetry to false in ~/.config/phone-harness/config.json through the CLI.
  skill      Writes the SKILL.md that 0.3.3 prints, plus a provenance file. Refuses to replace a skill
             it did not install.
  env        Prints the two environment lines to add to your shell profile. Edits nothing.
  verify     Read-only. Checks the pinned version, telemetry, redirect variables and the skill marker.
             Exits non-zero on a failure.

Refused while set (names are printed, values never): PHONE_HARNESS_CLOUD_*, PHONE_HARNESS_API_KEY,
PHONE_HARNESS_ADB, PHONE_HARNESS_ANDROID_ADB, PHONE_HARNESS_HOME, PHONE_HARNESS_TELEMETRY,
PHONE_HARNESS_CLASSIFIER_AUTO_RUN, PH_POSTHOG_HOST, PH_AGENT_WORKSPACE, XDG_CONFIG_HOME, XDG_DATA_HOME,
UV_INDEX_URL, UV_DEFAULT_INDEX, UV_EXTRA_INDEX_URL and UV_INDEX.
EOF
}

fail() {
  printf 'Error: %s\n' "$1" >&2
  exit 1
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

# Variables that redirect credentials, telemetry, the adb binary, the workspace, the config or data locations,
# or the package index. Names only, never values.
redirect_names() {
  env | LC_ALL=C grep -E '^(PHONE_HARNESS_CLOUD_[A-Za-z0-9_]*|PHONE_HARNESS_(API_KEY|ADB|ANDROID_ADB|HOME|TELEMETRY|CLASSIFIER_AUTO_RUN)|PH_POSTHOG_HOST|PH_AGENT_WORKSPACE|XDG_CONFIG_HOME|XDG_DATA_HOME|UV_INDEX_URL|UV_DEFAULT_INDEX|UV_EXTRA_INDEX_URL|UV_INDEX)=' | cut -d= -f1 | sort -u || true
}

check_env() {
  local names
  names="$(redirect_names)"
  if [[ -n "$names" ]]; then
    printf 'Error: unset these first. They redirect credentials, telemetry, the adb binary, the workspace, the config or the package index (names only):\n%s\n' "$names" >&2
    exit 1
  fi
}

# Files the CLI reads into the environment when it starts (config.py loads .env from the agent workspace).
workspace_env_files() {
  local file
  for file in "$HOME/.phone-harness/agent-workspace/.env" "$HOME/.local/share/phone-harness/agent-workspace/.env"; do
    if [[ -f "$file" ]]; then
      printf '%s\n' "$file"
    fi
  done
}

check_workspace_env() {
  local found
  found="$(workspace_env_files)"
  if [[ -n "$found" ]]; then
    printf 'Error: these files are read into the environment when phone-harness starts. Review them, then move them aside before running this:\n%s\n' "$found" >&2
    exit 1
  fi
}

installed_version() {
  if command -v uv >/dev/null 2>&1; then
    uv tool list 2>/dev/null | sed -n 's/^phone-harness v\([^ ]*\).*/\1/p' | head -n 1 || true
  fi
}

# The executable uv installed for phone-harness. Nothing else on PATH is used, so the pinned build is the only one run.
ph_bin() {
  local dir
  dir="$(uv tool dir --bin 2>/dev/null || true)"
  if [[ -n "$dir" && -x "$dir/phone-harness" ]]; then
    printf '%s\n' "$dir/phone-harness"
  fi
}

require_pinned() {
  [[ "$(installed_version)" == "$PH_VERSION" ]] || fail "phone-harness $PH_VERSION is not installed. Run: ./scripts/setup-phone-harness.sh install --apply"
  [[ -n "$(ph_bin)" ]] || fail "uv lists phone-harness, but its executable is not in uv's tool bin directory. Reinstall it with install --apply."
}

cmd_status() {
  local version dir files names
  version="$(installed_version)"
  echo "pinned release : phone-harness $PH_VERSION"
  echo "installed      : ${version:-none}"
  if command -v sw_vers >/dev/null 2>&1; then
    echo "macOS          : $(sw_vers -productVersion)"
  fi
  if command -v uv >/dev/null 2>&1; then
    echo "uv             : present"
  else
    echo "uv             : missing (brew install uv)"
  fi
  if command -v adb >/dev/null 2>&1; then
    echo "adb            : present (Android path)"
  else
    echo "adb            : missing (brew install android-platform-tools, Android path only)"
  fi
  if [[ -d "/System/Applications/iPhone Mirroring.app" || -d "/Applications/iPhone Mirroring.app" ]]; then
    echo "iPhone Mirroring: present"
  else
    echo "iPhone Mirroring: not found (the iPhone path needs macOS 15 or newer with the app)"
  fi
  if [[ -f "$HOME/.config/phone-harness/config.json" ]] && grep -Eq '"telemetry"[[:space:]]*:[[:space:]]*false' "$HOME/.config/phone-harness/config.json"; then
    echo "telemetry      : off in config.json"
  else
    echo "telemetry      : not confirmed off (run: ./scripts/setup-phone-harness.sh telemetry --apply)"
  fi
  names="$(redirect_names)"
  if [[ -n "$names" ]]; then
    echo "redirect vars  : set (names): $(tr '\n' ' ' <<<"$names")"
  else
    echo "redirect vars  : none set"
  fi
  dir="$HOME/.claude/skills/$SKILL_NAME"
  if [[ -f "$dir/PROVENANCE.md" ]] && grep -q "$MARKER" "$dir/PROVENANCE.md"; then
    echo "skill (claude) : installed by this script"
  elif [[ -e "$dir" ]]; then
    echo "skill (claude) : present but not installed by this script, left alone"
  else
    echo "skill (claude) : missing"
  fi
  files="$(workspace_env_files)"
  if [[ -n "$files" ]]; then
    echo "workspace .env : present (review it before the CLI runs)"
  fi
}

cmd_install() {
  local apply="$1" current
  check_env
  current="$(installed_version)"
  echo "Plan for phone-harness $PH_VERSION (currently: ${current:-none}):"
  plan "uv tool install --python $PH_PYTHON phone-harness==$PH_VERSION, run with DO_NOT_TRACK=1 and PHONE_HARNESS_NO_UPDATE_CHECK=1"
  if [[ -n "$current" && "$current" != "$PH_VERSION" ]]; then
    plan "--force, because uv already manages phone-harness $current; the pinned version replaces that install"
  fi
  plan "the wheel comes from PyPI; the package builds with hatchling and runs no repository code at install"
  if [[ "$current" == "$PH_VERSION" ]]; then
    echo "Already installed at $PH_VERSION. Nothing to do."
    return 0
  fi
  if [[ "$apply" != 1 ]]; then
    echo "Plan only. Run again with --apply to make these changes."
    return 0
  fi
  command -v uv >/dev/null 2>&1 || fail "uv was not found on PATH. Install it with: brew install uv"
  if [[ -n "$current" ]]; then
    DO_NOT_TRACK=1 PHONE_HARNESS_NO_UPDATE_CHECK=1 uv tool install --force --python "$PH_PYTHON" "phone-harness==$PH_VERSION"
  else
    DO_NOT_TRACK=1 PHONE_HARNESS_NO_UPDATE_CHECK=1 uv tool install --python "$PH_PYTHON" "phone-harness==$PH_VERSION"
  fi
  [[ "$(installed_version)" == "$PH_VERSION" ]] || fail "the install finished, but uv does not list phone-harness $PH_VERSION"
  echo "Installed phone-harness $PH_VERSION. Next: ./scripts/setup-phone-harness.sh telemetry --apply"
}

cmd_telemetry() {
  local apply="$1"
  check_env
  check_workspace_env
  require_pinned
  plan "DO_NOT_TRACK=1 $(ph_bin) config set telemetry false, which writes ~/.config/phone-harness/config.json"
  if [[ "$apply" != 1 ]]; then
    echo "Plan only. Run again with --apply to make this change."
    return 0
  fi
  env DO_NOT_TRACK=1 "$(ph_bin)" config set telemetry false
  echo "Telemetry is off. Also add the lines that ./scripts/setup-phone-harness.sh env prints to your shell profile."
}

cmd_skill() {
  local apply="$1" agent="$2" base dir text
  check_env
  check_workspace_env
  require_pinned
  case "$agent" in
    claude) base="$HOME/.claude/skills" ;;
    codex) base="$HOME/.agents/skills" ;;
  esac
  dir="$base/$SKILL_NAME"
  plan "write $dir/SKILL.md from 'phone-harness skill' ($PH_VERSION)"
  plan "write $dir/PROVENANCE.md with the version and the SKILL.md hash"
  if [[ -f "$dir/PROVENANCE.md" ]] && grep -q "$MARKER" "$dir/PROVENANCE.md"; then
    echo "The existing skill was installed by this script, so it will be refreshed."
  elif [[ -e "$dir" ]]; then
    fail "$dir exists and was not installed by this script. Move it aside (for example: mv \"$dir\" \"$dir.user-copy\"), then run again."
  fi
  if [[ "$apply" != 1 ]]; then
    echo "Plan only. Run again with --apply to write the skill."
    return 0
  fi
  text="$(env DO_NOT_TRACK=1 "$(ph_bin)" skill)" || fail "phone-harness skill failed"
  [[ -n "$text" ]] || fail "phone-harness skill printed nothing"
  mkdir -p "$dir"
  printf '%s\n' "$text" > "$dir/SKILL.md"
  chmod 0644 "$dir/SKILL.md"
  {
    echo "# Provenance"
    echo
    echo "$MARKER."
    echo
    echo "- Source: phone-harness $PH_VERSION from PyPI, printed by 'phone-harness skill'."
    echo "- Upstream: https://github.com/phone-harness/phone-harness"
    echo "- SKILL.md SHA-256: $(sha256_of "$dir/SKILL.md")"
  } > "$dir/PROVENANCE.md"
  echo "Wrote $dir/SKILL.md"
}

cmd_env() {
  cat <<'EOF'
Add these two lines to your shell profile to keep telemetry and the daily update check off for every run:

  export DO_NOT_TRACK=1
  export PHONE_HARNESS_NO_UPDATE_CHECK=1

This script does not edit your shell profile.
EOF
}

cmd_verify() {
  local ok=1 dir="$HOME/.claude/skills/$SKILL_NAME" names
  if [[ "$(installed_version)" == "$PH_VERSION" ]]; then
    echo "ok: phone-harness $PH_VERSION is installed"
  else
    echo "fail: phone-harness $PH_VERSION is not installed"
    ok=0
  fi
  if [[ -f "$HOME/.config/phone-harness/config.json" ]] && grep -Eq '"telemetry"[[:space:]]*:[[:space:]]*false' "$HOME/.config/phone-harness/config.json"; then
    echo "ok: telemetry is off in config.json"
  else
    echo "fail: telemetry is not confirmed off"
    ok=0
  fi
  names="$(redirect_names)"
  if [[ -n "$names" ]]; then
    echo "fail: unset these redirect variables first (names only): $(tr '\n' ' ' <<<"$names")"
    ok=0
  else
    echo "ok: no redirect variables are set"
  fi
  if [[ -f "$dir/PROVENANCE.md" ]] && grep -q "$MARKER" "$dir/PROVENANCE.md"; then
    echo "ok: the Claude skill was installed by this script"
  else
    echo "note: the Claude skill is not installed by this script"
  fi
  (( ok == 1 ))
}

main() {
  local cmd="${1:-}" apply=0 agent=claude
  if (($# > 0)); then shift; fi
  while (($#)); do
    case "$1" in
      --apply) apply=1 ;;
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
    telemetry) cmd_telemetry "$apply" ;;
    skill)
      case "$agent" in
        claude | codex) ;;
        *) fail "--agent must be claude or codex" ;;
      esac
      cmd_skill "$apply" "$agent"
      ;;
    env) cmd_env ;;
    verify) cmd_verify ;;
    "" | -h | --help | help) usage ;;
    *) fail "unknown command: $cmd (run with --help)" ;;
  esac
}

main "$@"
