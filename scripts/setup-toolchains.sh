#!/usr/bin/env bash
# Install the pinned verification toolchains on this machine: Quint (with Apalache and the Quint Rust evaluator
# pre-seeded in its QUINT_HOME), Dafny and Bombadil, so `agentctl spec check`, the spec pipeline's stages and the
# console run them instead of skipping them.
#
# The pins come from integrations/verification/toolchains.yaml, read by scripts/toolchain-pins.mjs. Every download is
# checked against its pinned sha256 before it is unpacked, moved or run. Each tool goes into a versioned folder of a
# per-user tool cache, with an install record of every file's sha256, and gets a small wrapper in ~/.local/bin. Nothing
# here asks for root, edits a shell startup file or installs from a floating tag. LemmaScript is not installed here: it
# is an exact-pinned devDependency of the repository that uses it. docs/verification.md covers the layout and removal.
set -euo pipefail
umask 022

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PINS_HELPER="$ROOT/scripts/toolchain-pins.mjs"
if [[ -z "${HOME:-}" ]]; then
  printf 'Error: HOME is not set\n' >&2
  exit 1
fi
CACHE="${CI_AGENT_SYNC_TOOLCHAINS:-$HOME/.cache/ci-agent-sync/toolchains}"
BIN_DIR="${CI_AGENT_SYNC_BIN_DIR:-$HOME/.local/bin}"
MARKER="Installed by CI-Agent-Sync scripts/setup-toolchains.sh"
RECORD=".ci-agent-sync-install"
LOCK="$CACHE/.setup-toolchains.lock"
TOOLS=(quint dafny bombadil)
# curl gives up on a connection after 30 s, on a transfer slower than 1 KB/s for a minute and on any download after
# 30 minutes (Apalache is about 190 MB). It retries transient failures three times and follows redirects on https only.
CURL_LIMITS=(--connect-timeout 30 --speed-limit 1024 --speed-time 60 --max-time 1800 --retry 3 --retry-delay 2)
if [[ -t 2 ]]; then CURL_OUTPUT=(--progress-bar); else CURL_OUTPUT=(--silent --show-error); fi
if command -v shasum >/dev/null 2>&1; then SHA=(shasum -a 256); else SHA=(sha256sum); fi

usage() {
  cat <<'EOF'
Install the pinned Quint, Dafny and Bombadil releases into a per-user tool cache, each download checked
against its sha256 in integrations/verification/toolchains.yaml. install prints a plan unless --apply
is given.

Usage:
  ./scripts/setup-toolchains.sh status [--tool quint|dafny|bombadil]...
  ./scripts/setup-toolchains.sh install [--tool quint|dafny|bombadil]... [--replace] [--apply]
  ./scripts/setup-toolchains.sh verify [--tool quint|dafny|bombadil]...

Commands:
  status   Read-only. For each tool: the pin, its cache folder and wrapper, whether this script installed
           them, and the version the wrapper reports. Also LemmaScript (an npm devDependency, never
           installed here) and whether the wrapper folder is on PATH.
  install  Downloads each release asset for this platform with curl over https and checks its sha256
           before anything else, unpacks it into a temp folder beside the tool's versioned cache folder,
           renames that into place, records every file's sha256 and writes a wrapper. A wrapper or cache
           folder this script did not write is refused unless --replace is given, also one that appears
           while the downloads run: the run looks again before its first change. --replace swaps it out
           only after the new downloads are checked. --tool limits the install to the tools named.
  verify   Read-only. Every installed file still matches its recorded sha256, and every wrapper is the
           one this script writes, at mode 0755, and runs the cached binary at the pinned version. A
           wrapper is run only when the files it runs passed their checks.

Environment: CI_AGENT_SYNC_TOOLCHAINS (tool cache, default ~/.cache/ci-agent-sync/toolchains),
CI_AGENT_SYNC_BIN_DIR (wrappers, default ~/.local/bin), CI_AGENT_SYNC_TOOLCHAINS_FILE (pins, default
integrations/verification/toolchains.yaml), CI_AGENT_SYNC_PLATFORM (darwin-arm64, darwin-x64,
linux-x64 or linux-arm64; detected when unset).
EOF
}

fail() {
  printf 'Error: %s\n' "$1" >&2
  exit 1
}

need() {  # $1 command, $2 how to get it
  command -v "$1" >/dev/null 2>&1 || fail "$1 was not found on PATH. $2"
}

plan() {
  printf '  - %s\n' "$1"
}

# shellcheck disable=SC2088  # the ~ is printed, not expanded
tilde() {  # a path for display, with the home folder as ~
  case "$1" in
    "$HOME") printf '~\n' ;;
    "$HOME"/*) printf '~/%s\n' "${1#"$HOME"/}" ;;
    *) printf '%s\n' "$1" ;;
  esac
}

sha256_of() {
  "${SHA[@]}" "$1" | awk '{print $1}'
}

sha_check() {  # reads "<sha256>  <path>" lines on stdin; prints only the files that fail
  "${SHA[@]}" -c --quiet -
}

on_path() {  # $1 folder
  case ":$PATH:" in
    *":$1:"* | *":$1/:"*) return 0 ;;
    *) return 1 ;;
  esac
}

# ── pins ────────────────────────────────────────────────────────────────────────────────

PLATFORM=""
PINS_SHOWN=""
A_TOOL=() A_VERSION=() A_KIND=() A_ASSET=() A_URL=() A_SHA=() A_DEST=() A_ENTRY=() A_LABEL=()
S_TOOL=() S_VERSION=() S_REASON=()

load_pins() {
  local out line meta tool version kind asset url sha dest entry label
  need node "Install Node 22 or newer, then run npm ci in $ROOT."
  out="$(node "$PINS_HELPER" assets)" || fail "could not read the pins (the message above says why)"
  while IFS= read -r line; do
    case "$line" in
      "") continue ;;
      "# platform="*)
        meta="${line#"# platform="}"
        PLATFORM="${meta%% pins=*}"
        PINS_SHOWN="${meta#* pins=}"
        continue
        ;;
    esac
    IFS=$'\t' read -r tool version kind asset url sha dest entry label <<<"$line"
    if [[ "$kind" == skip ]]; then
      S_TOOL+=("$tool") S_VERSION+=("$version") S_REASON+=("$label")
    else
      A_TOOL+=("$tool") A_VERSION+=("$version") A_KIND+=("$kind") A_ASSET+=("$asset") A_URL+=("$url")
      A_SHA+=("$sha") A_DEST+=("$dest") A_ENTRY+=("$entry") A_LABEL+=("$label")
    fi
  done <<<"$out"
  [[ -n "$PLATFORM" ]] || fail "scripts/toolchain-pins.mjs printed no platform"
}

pinned_version() {  # $1 tool
  local i
  for ((i = 0; i < ${#A_TOOL[@]}; i++)); do
    if [[ "${A_TOOL[$i]}" == "$1" ]]; then
      printf '%s\n' "${A_VERSION[$i]}"
      return 0
    fi
  done
  for ((i = 0; i < ${#S_TOOL[@]}; i++)); do
    if [[ "${S_TOOL[$i]}" == "$1" ]]; then
      printf '%s\n' "${S_VERSION[$i]}"
      return 0
    fi
  done
  fail "the pins have no $1 entry"
}

skip_reason() {  # $1 tool: why it has no release asset for this platform, or nothing
  local i
  for ((i = 0; i < ${#S_TOOL[@]}; i++)); do
    if [[ "${S_TOOL[$i]}" == "$1" ]]; then printf '%s\n' "${S_REASON[$i]}"; fi
  done
  return 0
}

asset_indexes() {  # $1 tool: the index of each of its artefacts, its own asset first
  local i
  for ((i = 0; i < ${#A_TOOL[@]}; i++)); do
    if [[ "${A_TOOL[$i]}" == "$1" ]]; then printf '%s\n' "$i"; fi
  done
  return 0
}

main_index() {  # $1 tool: the index of its own asset, whose entry the wrapper runs
  local i
  for ((i = 0; i < ${#A_TOOL[@]}; i++)); do
    if [[ "${A_TOOL[$i]}" == "$1" ]]; then
      printf '%s\n' "$i"
      return 0
    fi
  done
  fail "the pins have no release asset for $1"
}

expected_assets() {  # $1 tool: the asset lines its install record must hold
  local i
  for i in $(asset_indexes "$1"); do
    printf '%s %s %s\n' "${A_ASSET[$i]}" "${A_SHA[$i]}" "${A_URL[$i]}"
  done
}

# ── what is on disk ─────────────────────────────────────────────────────────────────────

record_value() {  # $1 version folder, $2 key
  sed -n "s/^$2=//p" "$1/$RECORD" 2>/dev/null | head -n 1
}

folder_state() {  # $1 tool, $2 version folder: missing, ours (this script's install record) or foreign
  if [[ ! -e "$2" && ! -L "$2" ]]; then
    echo missing
  elif [[ ! -L "$2" && -d "$2" && -f "$2/$RECORD" ]] && grep -Fq "$MARKER" "$2/$RECORD" &&
    [[ "$(record_value "$2" tool)" == "$1" && "$(record_value "$2" version)" == "$(basename "$2")" ]]; then
    echo ours
  else
    echo foreign
  fi
}

wrapper_state() {  # $1 path: missing, ours, foreign, or folder. Only a plain file is ours: this script writes files.
  if [[ ! -e "$1" && ! -L "$1" ]]; then
    echo missing
  elif [[ -L "$1" ]]; then
    echo foreign
  elif [[ -d "$1" ]]; then
    echo folder
  elif [[ -f "$1" ]] && grep -Fq "$MARKER" "$1" 2>/dev/null; then
    echo ours
  else
    echo foreign
  fi
}

# Why a wrapper this script wrote is not the one it would write now for a version folder: other text (written for
# another version or cache, or edited since) or another mode than 0755. Nothing when it is the one.
wrapper_drift() {  # $1 tool, $2 version folder
  local wrapper="$BIN_DIR/$1"
  if [[ "$(cat "$wrapper")" != "$(wrapper_text "$1" "$2")" ]]; then
    echo "is not the wrapper this script writes for $1 $(basename "$2")"
  elif [[ -z "$(find "$wrapper" -prune -perm 0755 2>/dev/null)" ]]; then
    echo "is not mode 0755"
  fi
  return 0
}

# Why install may not change a tool's version folder or wrapper as they are now, or nothing when it may. The plan asks,
# and so does the look again right before the first change, so one that appeared while the downloads ran is refused too.
folder_refusal() {  # $1 tool, $2 version folder, $3 replace
  if [[ "$3" != 1 && "$(folder_state "$1" "$2")" == foreign ]]; then
    echo "$(tilde "$2") exists without this script's install record"
  fi
  return 0
}

wrapper_refusal() {  # $1 path, $2 replace
  case "$(wrapper_state "$1")" in
    foreign) if [[ "$2" != 1 ]]; then echo "$(tilde "$1") exists but was not written by this script"; fi ;;
    folder) echo "$(tilde "$1") is a folder; move it aside" ;;
  esac
  return 0
}

# Prints why an install of this script no longer matches its record or the pins; nothing when it matches.
folder_problems() {  # $1 tool, $2 version folder
  local record="$2/$RECORD" out i
  if [[ "$(sed -n 's/^asset=//p' "$record")" != "$(expected_assets "$1")" ]]; then
    echo "its install record names other release assets than the pins (the pins changed after it was installed)"
  fi
  if ! grep -q '^file=' "$record"; then
    echo "its install record lists no files"
  elif ! out="$(cd "$2" && sed -n 's/^file=//p' "$record" | sha_check 2>&1)"; then
    echo "these files no longer match the sha256 in its install record:"
    printf '%s\n' "$out" | sed -e '/WARNING/d' -e 's/^/    /'
  fi
  for i in $(asset_indexes "$1"); do
    if [[ ! -f "$2/${A_ENTRY[$i]}" || ! -x "$2/${A_ENTRY[$i]}" ]]; then echo "${A_ENTRY[$i]} is missing or not executable"; fi
  done
  return 0
}

# shellcheck disable=SC2016  # the wrapper expands these when it runs
wrapper_text() {  # $1 tool, $2 version folder
  local main
  main="$(main_index "$1")"
  printf '#!/bin/sh\n'
  printf '# %s: runs the pinned %s from the tool cache.\n' "$MARKER" "${A_LABEL[$main]}"
  printf '# install --apply rewrites this file; docs/verification.md says how to remove it.\n'
  case "$1" in
    quint)
      printf '# Apalache and the Quint Rust evaluator are pre-seeded in this QUINT_HOME, checked against their pins.\n'
      printf 'if [ -z "${QUINT_HOME:-}" ]; then\n'
      printf "  QUINT_HOME='%s'\n" "$2"
      printf '  export QUINT_HOME\n'
      printf 'fi\n'
      ;;
    dafny)
      printf 'DOTNET_CLI_TELEMETRY_OPTOUT=1\n'
      printf 'export DOTNET_CLI_TELEMETRY_OPTOUT\n'
      ;;
  esac
  printf "exec '%s' \"\$@\"\n" "$2/${A_ENTRY[$main]}"
}

wrapper_summary() {  # $1 tool
  case "$1" in
    quint) echo "sets QUINT_HOME to the version folder when QUINT_HOME is unset, then runs $(main_entry "$1")" ;;
    dafny) echo "sets DOTNET_CLI_TELEMETRY_OPTOUT=1, then runs $(main_entry "$1")" ;;
    *) echo "runs $(main_entry "$1")" ;;
  esac
}

main_entry() {  # $1 tool
  local main
  main="$(main_index "$1")"
  printf '%s\n' "${A_ENTRY[$main]}"
}

check_paths() {
  local path
  for path in "$CACHE" "$BIN_DIR"; do
    [[ "$path" == /* ]] || fail "$path is not an absolute path (CI_AGENT_SYNC_TOOLCHAINS and CI_AGENT_SYNC_BIN_DIR must be)"
    case "$path" in
      *"'"* | *$'\n'*) fail "$path holds a quote or a line break, which a wrapper cannot hold" ;;
    esac
  done
}

# shellcheck disable=SC2016  # the hint shows $HOME and $PATH for the reader's shell to expand
path_hint() {
  if on_path "$BIN_DIR"; then return 0; fi
  echo
  echo "$(tilde "$BIN_DIR") is not on PATH, so agentctl and the spec pipeline do not find the wrappers by name."
  echo "This script edits no shell startup file. Add this line to yours, then open a new shell:"
  case "$BIN_DIR" in
    "$HOME"/*) printf '  export PATH="$HOME/%s:$PATH"\n' "${BIN_DIR#"$HOME"/}" ;;
    *) printf '  export PATH="%s:$PATH"\n' "$BIN_DIR" ;;
  esac
}

# ── status ──────────────────────────────────────────────────────────────────────────────

status_tool() {  # $1 tool
  local tool="$1" version dir wrapper reason problems drift reported resolved i missing other
  version="$(pinned_version "$tool")"
  dir="$CACHE/$tool/$version"
  wrapper="$BIN_DIR/$tool"
  echo
  echo "$tool $version"
  reason="$(skip_reason "$tool")"
  if [[ -n "$reason" ]]; then
    echo "  release     : skipped here: $reason"
  fi
  case "$(folder_state "$tool" "$dir")" in
    missing) echo "  cache       : missing ($(tilde "$dir"))" ;;
    ours)
      problems="$(folder_problems "$tool" "$dir")"
      echo "  cache       : $(tilde "$dir"), installed by this script at $(record_value "$dir" installed_at)"
      if [[ -z "$problems" ]]; then
        echo "  record      : every file matches its recorded sha256, and the assets match the pins"
      else
        printf '%s\n' "$problems" | sed 's/^/  record      : /'
      fi
      ;;
    foreign)
      echo "  cache       : $(tilde "$dir") exists without this script's install record (install --replace swaps it for a checked download)"
      if [[ -z "$reason" ]]; then
        missing=""
        for i in $(asset_indexes "$tool"); do
          if [[ ! -x "$dir/${A_ENTRY[$i]}" ]]; then missing="$missing ${A_ENTRY[$i]}"; fi
        done
        if [[ -n "$missing" ]]; then echo "  contents    : missing$missing"; fi
      fi
      ;;
  esac
  for other in "$CACHE/$tool"/*; do
    if [[ -e "$other" && "$other" != "$dir" ]]; then
      echo "  other       : $(tilde "$other") ($(folder_state "$tool" "$other" | sed -e 's/^ours$/installed by this script/' -e 's/^foreign$/not installed by this script/'))"
    fi
  done
  for other in "$CACHE/$tool"/.setup-*; do
    if [[ -e "$other" ]]; then echo "  leftover    : $(tilde "$other"), a temp folder from an install that was stopped; remove it"; fi
  done
  case "$(wrapper_state "$wrapper")" in
    missing) echo "  wrapper     : missing ($(tilde "$wrapper"))" ;;
    ours)
      if [[ -n "$reason" ]]; then
        echo "  wrapper     : $(tilde "$wrapper"), written by this script, though $PLATFORM has no release asset for $tool"
      else
        drift="$(wrapper_drift "$tool" "$dir")"
        if [[ -z "$drift" ]]; then
          echo "  wrapper     : $(tilde "$wrapper"), written by this script"
        else
          echo "  wrapper     : $(tilde "$wrapper"), written by this script, but it $drift (install --apply rewrites it)"
        fi
      fi
      ;;
    foreign) echo "  wrapper     : $(tilde "$wrapper") exists but was not written by this script (install --replace replaces it)" ;;
    folder) echo "  wrapper     : $(tilde "$wrapper") is a folder, not a wrapper" ;;
  esac
  if [[ -f "$wrapper" && -x "$wrapper" ]]; then
    if reported="$(node "$PINS_HELPER" version "$tool" "$wrapper" 2>&1)"; then
      if [[ "$reported" == "$version" ]]; then
        echo "  reports     : $reported (pinned)"
      else
        echo "  reports     : $reported (pinned $version)"
      fi
    else
      echo "  reports     : ${reported#toolchain-pins: }"
    fi
  fi
  if on_path "$BIN_DIR"; then
    resolved="$(command -v "$tool" 2>/dev/null || true)"
    if [[ -n "$resolved" && "$resolved" != "$wrapper" ]]; then
      echo "  on PATH     : $(tilde "$resolved") comes before the wrapper"
    fi
  fi
}

status_lemmascript() {
  local line pin installed declared
  echo
  if ! line="$(node "$PINS_HELPER" npm lemmascript 2>&1)"; then
    echo "lemmascript: ${line#toolchain-pins: }"
    return 0
  fi
  IFS=$'\t' read -r pin installed declared <<<"$line"
  echo "lemmascript $pin"
  echo "  policy      : installs only as an exact-pinned devDependency of the repository that uses it"
  echo "                (npm install --save-dev --save-exact --ignore-scripts lemmascript@$pin); this script never installs it"
  if [[ "$declared" == "$pin" ]]; then
    echo "  package.json: pins lemmascript $declared exactly"
  elif [[ "$declared" == - ]]; then
    echo "  package.json: does not list lemmascript"
  else
    echo "  package.json: lists lemmascript as \"$declared\", not the exact pin $pin"
  fi
  if [[ "$installed" == "$pin" ]]; then
    echo "  this checkout: node_modules/lemmascript $installed (pinned)"
  elif [[ "$installed" == - ]]; then
    echo "  this checkout: no node_modules/lemmascript; run npm ci in $(tilde "$ROOT")"
  else
    echo "  this checkout: node_modules/lemmascript $installed, not the pin $pin; run npm ci in $(tilde "$ROOT")"
  fi
}

cmd_status() {
  local tool
  load_pins
  check_paths
  echo "pins          : $PINS_SHOWN"
  echo "platform      : $PLATFORM"
  echo "tool cache    : $(tilde "$CACHE")"
  if on_path "$BIN_DIR"; then
    echo "wrappers      : $(tilde "$BIN_DIR") (on PATH)"
  else
    echo "wrappers      : $(tilde "$BIN_DIR") (not on PATH)"
  fi
  if [[ -e "$LOCK" ]]; then
    echo "lock          : $(tilde "$LOCK") exists: an install is running, or one was stopped (remove it if none is running)"
  fi
  for tool in "$@"; do status_tool "$tool"; done
  status_lemmascript
  path_hint
}

# ── install ─────────────────────────────────────────────────────────────────────────────

CREATED_DIRS=()
STAGING=()
STAGE=()
PLACING=()  # while place() swaps a folder: its destination, and where the previous folder was moved aside
LOCK_HELD=0

# Runs on every exit. After a failure or an interrupt it puts back a previous folder that place() had moved aside, then
# removes the downloads, the temp folders and the empty folders this run created, so nothing half-done is left behind.
# After a success those are already gone or no longer empty. A previous folder that cannot go back, because something
# else took its place meanwhile, is kept in its temp folder, and the message says where.
cleanup() {
  local i kept=""
  if ((${#PLACING[@]} == 2)) && [[ -e "${PLACING[1]}" || -L "${PLACING[1]}" ]]; then
    if [[ ! -e "${PLACING[0]}" && ! -L "${PLACING[0]}" ]]; then
      mv -- "${PLACING[1]}" "${PLACING[0]}" 2>/dev/null || true
    fi
    if [[ -e "${PLACING[1]}" || -L "${PLACING[1]}" ]]; then
      kept="$(dirname "${PLACING[1]}")"
      printf 'The folder that was at %s is kept in %s; move it back or remove it.\n' "$(tilde "${PLACING[0]}")" "$(tilde "${PLACING[1]}")" >&2
    fi
  fi
  for ((i = ${#STAGING[@]} - 1; i >= 0; i--)); do
    if [[ -n "${STAGING[$i]}" && "${STAGING[$i]}" != "$kept" ]]; then rm -rf -- "${STAGING[$i]}" 2>/dev/null || true; fi
  done
  if [[ "$LOCK_HELD" == 1 ]]; then rmdir -- "$LOCK" 2>/dev/null || true; fi
  for ((i = ${#CREATED_DIRS[@]} - 1; i >= 0; i--)); do
    rmdir -- "${CREATED_DIRS[$i]}" 2>/dev/null || true
  done
}

make_dir() {  # mkdir -p that remembers each folder it created
  local dir="$1" pending=() i
  while [[ ! -d "$dir" ]]; do
    if [[ -e "$dir" || -L "$dir" ]]; then fail "$(tilde "$dir") exists and is not a folder"; fi
    pending+=("$dir")
    dir="$(dirname "$dir")"
  done
  for ((i = ${#pending[@]} - 1; i >= 0; i--)); do
    mkdir -- "${pending[$i]}"
    CREATED_DIRS+=("${pending[$i]}")
  done
}

acquire_lock() {
  make_dir "$CACHE"
  if ! mkdir -- "$LOCK" 2>/dev/null; then
    fail "$(tilde "$LOCK") exists: another install is running, or one was stopped before it cleaned up. Remove that folder if no install is running."
  fi
  LOCK_HELD=1
}

download() {  # $1 url, $2 file, $3 asset, $4 pinned sha256
  local actual
  [[ "$1" == https://* ]] || fail "refusing to download $3 over anything but https: $1"
  if ! curl --disable --fail --location --proto '=https' --proto-redir '=https' "${CURL_LIMITS[@]}" "${CURL_OUTPUT[@]}" --output "$2" "$1"; then
    rm -f -- "$2"
    fail "could not download $3 from $1 (curl's message is above). Nothing was installed."
  fi
  actual="$(sha256_of "$2")"
  if [[ "$actual" != "$4" ]]; then
    rm -f -- "$2"
    fail "checksum mismatch for $3: expected sha256 $4, got $actual. The download was deleted and nothing was installed."
  fi
}

download_tool() {  # $1 tool, $2 its index in the selection
  local tool="$1" version staging i
  version="$(pinned_version "$tool")"
  make_dir "$CACHE/$tool"
  staging="$(mktemp -d "$CACHE/$tool/.setup-$version.XXXXXX")"
  STAGING+=("$staging")
  STAGE[$2]="$staging"
  mkdir -- "$staging/downloads"
  for i in $(asset_indexes "$tool"); do
    echo "Downloading ${A_ASSET[$i]} (${A_LABEL[$i]})"
    download "${A_URL[$i]}" "$staging/downloads/${A_ASSET[$i]}" "${A_ASSET[$i]}" "${A_SHA[$i]}"
    echo "  sha256 matches the pin: ${A_SHA[$i]}"
  done
}

# Refuses, before anything is unpacked, an archive that holds a link or a special file, or a name that is absolute or
# has a `..` part, so that only files and folders are unpacked, all inside the folder they are unpacked into.
check_members() {  # $1 kind, $2 archive, $3 asset
  local names types
  if [[ "$1" == zip ]]; then
    names="$(unzip -Z1 "$2")" || fail "could not list the files in $3"
    # zipinfo's short listing: two header lines, a line per member that starts with its type, and a line of totals.
    types="$(unzip -Zs "$2" | sed '1,2d;$d' | cut -c1)" || fail "could not list the files in $3"
  else
    names="$(tar -tzf "$2")" || fail "could not list the files in $3"
    # A verbose listing starts each member's line with its type.
    types="$(tar -tvzf "$2" | cut -c1)" || fail "could not list the files in $3"
  fi
  if grep -Eq '^/|(^|/)\.\.(/|$)' <<<"$names"; then
    fail "$3 holds a path that leads outside its folder, so it was not unpacked. Nothing was changed."
  fi
  if [[ "$(wc -l <<<"$types")" -ne "$(wc -l <<<"$names")" ]] || grep -Eqv '^[-d]$' <<<"$types"; then
    fail "$3 holds a link or a special file, so it was not unpacked. Nothing was changed."
  fi
}

write_record() {  # $1 tool, $2 the new version folder
  local i
  {
    printf '# %s. verify checks every file below against its sha256; do not edit this file.\n' "$MARKER"
    printf 'tool=%s\n' "$1"
    printf 'version=%s\n' "$(pinned_version "$1")"
    printf 'platform=%s\n' "$PLATFORM"
    printf 'installed_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    for i in $(asset_indexes "$1"); do
      printf 'asset=%s %s %s\n' "${A_ASSET[$i]}" "${A_SHA[$i]}" "${A_URL[$i]}"
    done
  } >"$2/$RECORD.new"
  (cd "$2" && find . -type f ! -path "./$RECORD.new" -print0 | LC_ALL=C sort -z | xargs -0 "${SHA[@]}") | sed 's/^/file=/' >>"$2/$RECORD.new"
  mv -- "$2/$RECORD.new" "$2/$RECORD"
}

# Stops a run that finds something new in its way at the last moment, after the look that comes right before the first
# change. What the run reported above as installed or written stays; nothing else was changed.
appeared() {  # $1 what is in the way
  fail "$1. It appeared after this run last looked, so it was left alone; only what this run reported above as installed or written was changed."
}

# Renames the folder $1 to the path $2, where nothing is expected. mv would move $1 into a folder that appeared at $2
# since the last look; that move is undone, so nothing there changes, and the rename counts as failed.
rename_into_place() {  # $1 folder, $2 path
  mv -- "$1" "$2" || return 1
  if [[ -e "$2/${1##*/}" || -L "$2/${1##*/}" ]]; then
    mv -- "$2/${1##*/}" "$1" || true
    return 1
  fi
}

# Puts the file $1 at the path $2, where nothing is expected, without overwriting anything: ln fails when something is
# at $2 by now. Where hard links are not supported, a rename does it, if $2 is still free.
link_into_place() {  # $1 file, $2 path
  if ln -n -- "$1" "$2" 2>/dev/null; then
    if [[ "$2" -ef "$1" ]]; then
      rm -f -- "$1"
      return 0
    fi
    # A folder appeared at $2 just now, and ln put the link inside it: take that out again.
    rm -f -- "$2/${1##*/}"
    return 1
  fi
  [[ ! -e "$2" && ! -L "$2" ]] && mv -- "$1" "$2"
}

# Moves the new folder into place. A folder already there is first moved aside, and deleted only once the new one is in
# place. If the new one cannot go in, or the run is stopped between the two renames, cleanup puts the old one back.
place() {  # $1 new folder, $2 destination, $3 a free path beside it
  if [[ -e "$2" || -L "$2" ]]; then
    PLACING=("$2" "$3")
    mv -- "$2" "$3"
    if ! rename_into_place "$1" "$2"; then
      if [[ -e "$2" || -L "$2" ]]; then appeared "something new is at $(tilde "$2")"; fi
      fail "could not move the new install into $(tilde "$2"); the previous one was put back"
    fi
    PLACING=()
    rm -rf -- "$3"
  elif ! rename_into_place "$1" "$2"; then
    if [[ -e "$2" || -L "$2" ]]; then appeared "something new is at $(tilde "$2")"; fi
    fail "could not move the new install into $(tilde "$2")"
  fi
}

# Unpacks a tool's checked downloads into a new tree in its temp folder and records the sha256 of every file there.
# Nothing outside the temp folder changes.
stage_tool() {  # $1 tool, $2 its index in the selection
  local tool="$1" staging="${STAGE[$2]}" tree i file target
  tree="$staging/tree"
  mkdir -- "$tree"
  for i in $(asset_indexes "$tool"); do
    file="$staging/downloads/${A_ASSET[$i]}"
    target="$tree/${A_DEST[$i]}"
    case "${A_KIND[$i]}" in
      binary)
        mkdir -p -- "$(dirname "$target")"
        mv -- "$file" "$target"
        chmod 0755 "$target"
        ;;
      tgz)
        check_members tgz "$file" "${A_ASSET[$i]}"
        mkdir -p -- "$target"
        tar -xzf "$file" -C "$target" || fail "could not unpack ${A_ASSET[$i]}. Nothing was changed."
        rm -f -- "$file"
        ;;
      zip)
        check_members zip "$file" "${A_ASSET[$i]}"
        mkdir -p -- "$target"
        unzip -q "$file" -d "$target" || fail "could not unpack ${A_ASSET[$i]}. Nothing was changed."
        rm -f -- "$file"
        ;;
      *) fail "unknown kind ${A_KIND[$i]} for ${A_ASSET[$i]}" ;;
    esac
    if [[ ! -f "$tree/${A_ENTRY[$i]}" || ! -x "$tree/${A_ENTRY[$i]}" ]]; then
      fail "${A_ASSET[$i]} did not provide an executable ${A_ENTRY[$i]}. Nothing was changed."
    fi
  done
  write_record "$tool" "$tree"
}

place_tool() {  # $1 tool, $2 its index in the selection, $3 replace
  local tool="$1" staging="${STAGE[$2]}" version dir refusal
  version="$(pinned_version "$tool")"
  dir="$CACHE/$tool/$version"
  # The look once more, right before this folder changes.
  refusal="$(folder_refusal "$tool" "$dir" "$3")"
  if [[ -n "$refusal" ]]; then appeared "$refusal"; fi
  place "$staging/tree" "$dir" "$staging/previous"
  rm -rf -- "$staging"
  echo "Installed $tool $version into $(tilde "$dir")"
}

write_wrapper() {  # $1 tool, $2 replace
  local tool="$1" version dir path tmp refusal
  version="$(pinned_version "$tool")"
  dir="$CACHE/$tool/$version"
  path="$BIN_DIR/$tool"
  make_dir "$BIN_DIR"
  tmp="$(mktemp "$BIN_DIR/.$tool.XXXXXX")"
  STAGING+=("$tmp")
  wrapper_text "$tool" "$dir" >"$tmp"
  chmod 0755 "$tmp"
  # The look once more, right before the wrapper changes.
  refusal="$(wrapper_refusal "$path" "$2")"
  if [[ -n "$refusal" ]]; then appeared "$refusal"; fi
  if [[ ! -e "$path" && ! -L "$path" ]]; then
    link_into_place "$tmp" "$path" || appeared "something new is at $(tilde "$path")"
  else
    # A link here (only with --replace) is removed itself, so mv cannot follow it into the folder it points to.
    if [[ -L "$path" ]]; then rm -f -- "$path"; fi
    mv -f -- "$tmp" "$path"
  fi
  echo "Wrote $(tilde "$path"): $(wrapper_summary "$tool")"
}

plan_downloads() {  # $1 tool, $2 version folder
  local i where
  for i in $(asset_indexes "$1"); do
    if [[ "${A_DEST[$i]}" == . ]]; then where="$2"; else where="$2/${A_DEST[$i]}"; fi
    plan "${A_ASSET[$i]} (${A_LABEL[$i]})"
    echo "      url     ${A_URL[$i]}"
    echo "      sha256  ${A_SHA[$i]}"
    if [[ "${A_KIND[$i]}" == binary ]]; then
      echo "      to      $(tilde "$where")"
    else
      echo "      unpack  into $(tilde "$where"), which must then hold ${A_ENTRY[$i]#"${A_DEST[$i]}/"}"
    fi
  done
}

cmd_install() {  # $1 apply, $2 replace, then the selected tools
  local apply="$1" replace="$2" tool version dir wrapper problems drift refusal reason k i installable=0 zip=0
  shift 2
  local selected=("$@") actions=() wactions=() blockers=()
  load_pins
  check_paths
  # A run that applies holds the lock from before its plan to its end, so it never plans against another run's
  # half-done work, and two runs never change the same folders at once. The plan alone takes no lock.
  if [[ "$apply" == 1 ]]; then acquire_lock; fi
  echo "Plan for $PLATFORM, from the pins in $PINS_SHOWN:"
  for ((k = 0; k < ${#selected[@]}; k++)); do
    tool="${selected[$k]}"
    version="$(pinned_version "$tool")"
    dir="$CACHE/$tool/$version"
    wrapper="$BIN_DIR/$tool"
    echo
    reason="$(skip_reason "$tool")"
    if [[ -n "$reason" ]]; then
      echo "$tool $version: skipped, $reason"
      actions+=(skip) wactions+=(skip)
      continue
    fi
    installable=$((installable + 1))
    case "$(folder_state "$tool" "$dir")" in
      missing)
        actions+=(install)
        echo "$tool $version into $(tilde "$dir")"
        ;;
      ours)
        problems="$(folder_problems "$tool" "$dir")"
        if [[ -z "$problems" && "$replace" != 1 ]]; then
          actions+=(keep)
          echo "$tool $version: $(tilde "$dir") was installed by this script and matches its record; kept (--replace downloads it again)"
        else
          actions+=(install)
          echo "$tool $version: install again into $(tilde "$dir"), replacing this script's earlier install${problems:+, because}"
          if [[ -n "$problems" ]]; then printf '%s\n' "$problems" | sed 's/^/    /'; fi
        fi
        ;;
      foreign)
        if [[ "$replace" == 1 ]]; then
          actions+=(install)
          echo "$tool $version: replace $(tilde "$dir"), which has no install record from this script, once the new downloads are checked"
        else
          actions+=(blocked)
          blockers+=("$(folder_refusal "$tool" "$dir" "$replace")")
          echo "$tool $version: $(tilde "$dir") exists without this script's install record; refused without --replace"
        fi
        ;;
    esac
    if [[ "${actions[$k]}" == install ]]; then
      plan_downloads "$tool" "$dir"
      for i in $(asset_indexes "$tool"); do
        if [[ "${A_KIND[$i]}" == zip ]]; then zip=1; fi
      done
    fi
    case "$(wrapper_state "$wrapper")" in
      missing)
        wactions+=(write)
        plan "write the wrapper $(tilde "$wrapper"): it $(wrapper_summary "$tool")"
        ;;
      ours)
        drift="$(wrapper_drift "$tool" "$dir")"
        if [[ -z "$drift" ]]; then
          wactions+=(keep)
          plan "keep the wrapper $(tilde "$wrapper"), which already runs this install"
        else
          wactions+=(write)
          plan "rewrite the wrapper $(tilde "$wrapper"), which this script wrote earlier but which $drift: it $(wrapper_summary "$tool")"
        fi
        ;;
      foreign)
        if [[ "$replace" == 1 ]]; then
          wactions+=(write)
          plan "replace $(tilde "$wrapper"), which this script did not write, with the wrapper: it $(wrapper_summary "$tool")"
        else
          wactions+=(blocked)
          blockers+=("$(wrapper_refusal "$wrapper" "$replace")")
          plan "wrapper $(tilde "$wrapper"): refused without --replace, because this script did not write it"
        fi
        ;;
      folder)
        wactions+=(blocked)
        blockers+=("$(wrapper_refusal "$wrapper" "$replace")")
        plan "wrapper $(tilde "$wrapper"): refused, it is a folder"
        ;;
    esac
  done
  echo
  if ((${#blockers[@]} > 0)); then
    printf 'Refused, so nothing was downloaded or changed:\n' >&2
    for ((i = 0; i < ${#blockers[@]}; i++)); do printf '  - %s\n' "${blockers[$i]}" >&2; done
    fail "move these aside, or run again with --replace to swap them out once the new downloads are checked"
  fi
  if ((installable == 0)); then
    fail "nothing to install on $PLATFORM: no selected tool has a release asset for it"
  fi
  if [[ "$apply" != 1 ]]; then
    echo "Every download is checked against its sha256 before it is unpacked, moved or run; a mismatch deletes it and stops before anything is installed."
    echo "Each tool is unpacked into a temp folder beside its cache folder and renamed into place, so a failed install leaves the previous one as it was."
    echo "Plan only. Run again with --apply to download and install."
    path_hint
    return 0
  fi

  need curl "Install curl with your package manager."
  need tar "Install tar with your package manager."
  if ((zip == 1)); then need unzip "Install unzip with your package manager."; fi
  need "${SHA[0]}" "Install shasum (perl) or sha256sum (coreutils)."
  # Every download is fetched and checked, then unpacked into its tool's temp folder, before anything outside the temp
  # folders changes, so a bad download or archive changes nothing.
  for ((k = 0; k < ${#selected[@]}; k++)); do
    if [[ "${actions[$k]}" == install ]]; then download_tool "${selected[$k]}" "$k"; fi
  done
  for ((k = 0; k < ${#selected[@]}; k++)); do
    if [[ "${actions[$k]}" == install ]]; then stage_tool "${selected[$k]}" "$k"; fi
  done
  # The downloads can take many minutes, and the lock keeps out only this script. Look again at every version folder
  # and wrapper this run changes or relies on, right before the first change: what the plan would refuse now is
  # refused, with nothing changed yet.
  for ((k = 0; k < ${#selected[@]}; k++)); do
    tool="${selected[$k]}"
    dir="$CACHE/$tool/$(pinned_version "$tool")"
    wrapper="$BIN_DIR/$tool"
    case "${actions[$k]}" in
      skip) continue ;;
      install) refusal="$(folder_refusal "$tool" "$dir" "$replace")" ;;
      keep)
        refusal=""
        if [[ "$(folder_state "$tool" "$dir")" != ours ]]; then refusal="$(tilde "$dir") no longer holds this script's install record"; fi
        ;;
    esac
    if [[ -n "$refusal" ]]; then blockers+=("$refusal"); fi
    refusal="$(wrapper_refusal "$wrapper" "$replace")"
    if [[ -n "$refusal" ]]; then
      blockers+=("$refusal")
    elif [[ "$(wrapper_state "$wrapper")" == ours && -z "$(wrapper_drift "$tool" "$dir")" ]]; then
      wactions[k]="keep"
    else
      wactions[k]="write"
    fi
  done
  if ((${#blockers[@]} > 0)); then
    printf 'Refused, because these appeared or changed while the downloads ran, so nothing was changed:\n' >&2
    for ((i = 0; i < ${#blockers[@]}; i++)); do printf '  - %s\n' "${blockers[$i]}" >&2; done
    fail "move these aside, or run again with --replace to swap them out once the new downloads are checked"
  fi
  for ((k = 0; k < ${#selected[@]}; k++)); do
    tool="${selected[$k]}"
    if [[ "${actions[$k]}" == install ]]; then place_tool "$tool" "$k" "$replace"; fi
    if [[ "${actions[$k]}" == keep ]]; then echo "Kept $tool $(pinned_version "$tool") in $(tilde "$CACHE/$tool/$(pinned_version "$tool")")"; fi
    if [[ "${wactions[$k]}" == write ]]; then write_wrapper "$tool" "$replace"; fi
  done
  echo "Done. Next: ./scripts/setup-toolchains.sh verify"
  path_hint
}

# ── verify ──────────────────────────────────────────────────────────────────────────────

cmd_verify() {  # $1 whether --tool named the tools, then the selected tools
  local named="$1" tool version dir wrapper fstate problems drift reported checked_ok failures=0 checked=0
  shift
  load_pins
  check_paths
  need "${SHA[0]}" "Install shasum (perl) or sha256sum (coreutils)."
  for tool in "$@"; do
    version="$(pinned_version "$tool")"
    dir="$CACHE/$tool/$version"
    wrapper="$BIN_DIR/$tool"
    if [[ -n "$(skip_reason "$tool")" ]]; then
      echo "skip: $tool $version has no release asset for $PLATFORM"
      continue
    fi
    fstate="$(folder_state "$tool" "$dir")"
    # A tool is this script's install when its version folder or its wrapper is: a wrapper it wrote runs whatever
    # that folder holds now, install record or not.
    if [[ "$fstate" != ours && "$(wrapper_state "$wrapper")" != ours ]]; then
      if [[ "$named" == 1 ]]; then
        echo "fail: $tool $version was not installed by this script in $(tilde "$dir"); run install --apply"
        failures=$((failures + 1))
      else
        echo "skip: $tool $version was not installed by this script"
      fi
      continue
    fi
    checked=$((checked + 1))
    checked_ok=0
    case "$fstate" in
      ours)
        problems="$(folder_problems "$tool" "$dir")"
        if [[ -n "$problems" ]]; then
          echo "fail: $tool $version in $(tilde "$dir"):"
          printf '%s\n' "$problems" | sed 's/^/  /'
          failures=$((failures + 1))
        else
          echo "ok: $tool $version: every file in $(tilde "$dir") matches its recorded sha256"
          checked_ok=1
        fi
        ;;
      missing)
        echo "fail: $tool $version is not installed in $(tilde "$dir"), but $(tilde "$wrapper") is a wrapper this script wrote; run install --apply"
        failures=$((failures + 1))
        ;;
      foreign)
        echo "fail: $(tilde "$dir") has no install record from this script, so nothing checked its files, but $(tilde "$wrapper") is a wrapper this script wrote; run install --apply --replace"
        failures=$((failures + 1))
        ;;
    esac
    case "$(wrapper_state "$wrapper")" in
      ours)
        drift="$(wrapper_drift "$tool" "$dir")"
        if [[ -n "$drift" ]]; then
          echo "fail: $(tilde "$wrapper") $drift; run install --apply"
          failures=$((failures + 1))
        elif [[ "$checked_ok" != 1 ]]; then
          # verify runs nothing that failed its checks or was never checked.
          echo "skip: $(tilde "$wrapper") was not run, because the files it runs did not pass the check above"
        elif reported="$(node "$PINS_HELPER" version "$tool" "$wrapper" 2>&1)" && [[ "$reported" == "$version" ]]; then
          echo "ok: $(tilde "$wrapper") runs $tool $reported from the cache"
        else
          echo "fail: $(tilde "$wrapper") did not report $tool $version: ${reported#toolchain-pins: }"
          failures=$((failures + 1))
        fi
        ;;
      missing)
        echo "fail: $(tilde "$wrapper") is missing; run install --apply"
        failures=$((failures + 1))
        ;;
      *)
        echo "fail: $(tilde "$wrapper") was not written by this script; run install --apply --replace to replace it"
        failures=$((failures + 1))
        ;;
    esac
  done
  if ((failures > 0)); then
    fail "$failures check(s) failed"
  fi
  if ((checked == 0)); then
    fail "nothing here was installed by this script; run install --apply first"
  fi
  echo "ok: every installed toolchain matches its install record and its pins"
}

main() {
  local cmd="${1:-}" apply=0 replace=0 named=0 tool wanted
  local tools=() selected=()
  if (($# > 0)); then shift; fi
  while (($#)); do
    case "$1" in
      --apply) apply=1 ;;
      --replace) replace=1 ;;
      --tool | --tool=*)
        if [[ "$1" == --tool=* ]]; then
          tool="${1#--tool=}"
        else
          [[ $# -ge 2 ]] || fail "--tool needs a value: quint, dafny or bombadil"
          tool="$2"
          shift
        fi
        case "$tool" in
          quint | dafny | bombadil) tools+=("$tool") ;;
          *) fail "--tool must be quint, dafny or bombadil, not $tool" ;;
        esac
        named=1
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      *) fail "unknown argument: $1 (run with --help)" ;;
    esac
    shift
  done
  # The selection, in the fixed order and without repeats.
  for tool in "${TOOLS[@]}"; do
    if ((named == 0)); then
      selected+=("$tool")
      continue
    fi
    for wanted in "${tools[@]}"; do
      if [[ "$wanted" == "$tool" ]]; then
        selected+=("$tool")
        break
      fi
    done
  done
  case "$cmd" in
    status | verify)
      if ((apply == 1 || replace == 1)); then fail "$cmd is read-only; it takes no --apply or --replace"; fi
      ;;
  esac
  case "$cmd" in
    status) cmd_status "${selected[@]}" ;;
    install)
      trap cleanup EXIT
      trap 'exit 130' INT TERM
      cmd_install "$apply" "$replace" "${selected[@]}"
      ;;
    verify) cmd_verify "$named" "${selected[@]}" ;;
    "" | -h | --help | help) usage ;;
    *) fail "unknown command: $cmd (run with --help)" ;;
  esac
}

main "$@"
