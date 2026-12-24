#!/bin/bash
# Build one compiled engine, then stage self-contained macOS bundles and an OCI build context.
set -euo pipefail
# The bundle and the image are read by other users, whatever the builder's umask is.
umask 022

root=$(cd "$(dirname "$0")/.." && pwd)
node_version=22.24.0

usage() {
  cat >&2 <<'USAGE'
usage: scripts/package-distributions.sh engine STAGE_DIR
       scripts/package-distributions.sh native ENGINE_DIR OUTPUT_DIR [arm64|x64]
       scripts/package-distributions.sh container ENGINE_DIR CONTEXT_DIR
       scripts/package-distributions.sh desktop NATIVE_DIR UNSIGNED_APP OUTPUT_DIR
The engine stage needs a git checkout with its work committed and `npm ci` run.
The native stage contains an installable archive. The desktop stage signs and
wraps an app built with the bundled-engine Cargo feature. Set
AGENT_SYNC_SIGN_IDENTITY to a local Developer ID identity for distribution signing.
USAGE
  exit 2
}

path_to() {
  mkdir -p "$(dirname "$1")"
  printf '%s/%s\n' "$(cd "$(dirname "$1")" && pwd -P)" "$(basename "$1")"
}

# A stage that fails removes what it made, so the same command can be run again.
scratch=''
unfinished=''
cleanup() {
  [[ -z "$scratch" ]] || rm -rf "$scratch"
  [[ -z "$unfinished" ]] || rm -rf "$unfinished"
}
trap cleanup EXIT

fresh() {
  if [[ -e "$1" || -L "$1" ]]; then
    printf 'Destination already exists: %s\n' "$1" >&2
    exit 1
  fi
  mkdir "$1"
  unfinished=$1
}

engine_stage() {
  local stage
  stage=$(path_to "$1")
  fresh "$stage"
  scratch=$(mktemp -d "${TMPDIR:-/tmp}/agent-sync-package.XXXXXX")
  cd "$root"
  npm run build >&2
  npm run build:cli >&2
  npm pack --silent --ignore-scripts --pack-destination "$scratch" >&2
  # "files" in package.json outranks .gitignore, so anything lying in a shipped folder is packed.
  # The release guard refuses every file that git does not track at HEAD.
  node .github/scripts/check-npm-tarball.mjs "$scratch"/*.tgz >&2
  mkdir -p "$stage/lib/agent-sync"
  local app="$stage/lib/agent-sync"
  tar -xzf "$scratch"/*.tgz --strip-components 1 -C "$app"
  # The package tarball omits the lockfile. Install only production dependencies from it.
  cp "$root/package-lock.json" "$app/package-lock.json"
  npm ci --prefix "$app" --omit=dev --ignore-scripts --no-audit --no-fund >&2
  # This tree is reused on Linux. Refuse native add-ons instead of copying host binaries.
  if [[ -n "$(find "$app/node_modules" -name '*.node' -print -quit)" ]]; then
    printf 'The production dependency tree contains a platform-specific binary.\n' >&2
    exit 1
  fi
  printf '%s\n' "$stage"
  unfinished=''
}

native_stage() {
  local engine stage arch digest name
  if [[ "$(uname -s)" != Darwin ]]; then
    printf 'The native stage builds a macOS bundle and needs macOS.\n' >&2
    exit 1
  fi
  engine=$(cd "$1" && pwd -P)
  stage=$(path_to "$2")
  arch=${3:-$(uname -m)}
  case "$arch" in
    arm64) digest=3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b ;;
    x64|x86_64) arch=x64; digest=c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741 ;;
    *) usage ;;
  esac
  local version
  version=$(node -p 'require(process.argv[1]).version' "$engine/lib/agent-sync/package.json")
  name="CI-Agent-Sync-${version}-recovery-macos-${arch}"
  fresh "$stage"
  mkdir "$stage/$name"
  local product="$stage/$name"
  cp -R "$engine/lib" "$product/lib"
  # The notices also go where a person opening the folder sees them.
  cp "$product/lib/agent-sync/"{LICENSE,NOTICE.md,THIRD_PARTY.md,CREDITS.md} "$product/"
  cp "$root/packaging/native-README.md" "$product/README.md"
  scratch=$(mktemp -d "${TMPDIR:-/tmp}/agent-sync-node.XXXXXX")
  local runtime="node-v${node_version}-darwin-${arch}"
  curl -fSsL --retry 2 "https://nodejs.org/dist/v${node_version}/${runtime}.tar.gz" -o "$scratch/node.tar.gz"
  (cd "$scratch" && printf '%s  node.tar.gz\n' "$digest" | shasum -a 256 -c - >&2)
  mkdir -p "$product/bin" "$product/runtime"
  tar -xzf "$scratch/node.tar.gz" -C "$product/runtime" --strip-components 1 "$runtime/bin/node" "$runtime/LICENSE"
  for entry in agentctl agent-atlas agent-sync; do
    cat > "$product/bin/$entry" <<'LAUNCH'
#!/bin/sh
set -eu
unset CDPATH
location=$0
while [ -L "$location" ]; do
  target=$(readlink "$location")
  case "$target" in
    /*) location=$target ;;
    *) location=$(dirname "$location")/$target ;;
  esac
done
entry=${location##*/}
root=$(dirname "$(cd -P "$(dirname "$location")" && pwd -P)")
case "$entry" in
  agentctl) script=cli ;;
  agent-atlas) script=atlas-bin ;;
  agent-sync) script=agent-sync-bin ;;
  *)
    echo "Unknown Agent Sync launcher: $entry. Run agentctl, agent-atlas or agent-sync." >&2
    exit 2
    ;;
esac
unset NODE_OPTIONS NODE_PATH
# Agent Sync runs on the Node in this folder. It goes last on PATH, so your own node still runs your tools.
AGENT_SYNC_NODE=$root/runtime/bin/node
PATH=$root/bin:${PATH:-/usr/bin:/bin}:$root/runtime/bin
export AGENT_SYNC_NODE PATH
exec "$AGENT_SYNC_NODE" "$root/lib/agent-sync/dist/$script.js" "$@"
LAUNCH
    chmod 0755 "$product/bin/$entry"
  done
  # The same folder always gives the same archive: fixed modes and times, names in order,
  # and no owner names or macOS metadata.
  chmod -R u+rwX,go=rX "$product"
  TZ=UTC find "$product" -exec touch -h -t 202001010000 {} +
  (cd "$stage" && find "$name" -print | LC_ALL=C sort |
    COPYFILE_DISABLE=1 /usr/bin/tar --uid 0 --gid 0 --uname '' --gname '' --no-xattrs --no-mac-metadata -n -cf - -T - |
    gzip -n > "$name.tar.gz")
  (cd "$stage" && shasum -a 256 "$name.tar.gz" > "$name.tar.gz.sha256")
  printf '%s\n' "$product"
  unfinished=''
}

container_stage() {
  local engine context
  engine=$(cd "$1" && pwd -P)
  context=$(path_to "$2")
  fresh "$context"
  cp "$root/packaging/Dockerfile" "$context/Dockerfile"
  cp "$root/packaging/entrypoint.sh" "$context/entrypoint.sh"
  cp -R "$engine/lib/agent-sync" "$context/app"
  # The image keeps these modes and runs as another user than the one who owns the files.
  chmod -R a+rX "$context/app" "$context/entrypoint.sh"
  mkdir -p "$context/data/home" "$context/data/state"
  unfinished=''
}

desktop_stage() {
  local native unsigned stage
  native=$(cd "$1" && pwd -P)
  unsigned=$(cd "$2" && pwd -P)
  stage=$(path_to "$3")
  # Refuse wrong inputs before anything is written.
  if [[ ! -x "$native/runtime/bin/node" || ! -f "$native/lib/agent-sync/dist/cli.js" ]]; then
    printf 'Not a folder from the native stage: %s\n' "$native" >&2
    exit 1
  fi
  local binary
  binary="$unsigned/Contents/MacOS/$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$unsigned/Contents/Info.plist")"
  # Only a bundled-engine build runs the engine in the app. This text is in its error messages
  # (desktop/src-tauri/src/main.rs).
  if ! grep -qa 'bundled Agent Sync engine' "$binary"; then
    printf 'Build the app with --features bundled-engine: %s\n' "$unsigned" >&2
    exit 1
  fi
  local arch triple
  arch=$(lipo -archs "$native/runtime/bin/node")
  if [[ "$(lipo -archs "$binary")" != "$arch" ]]; then
    printf 'The app and the Node runtime are built for different processors.\n' >&2
    exit 1
  fi
  case "$arch" in
    arm64) triple=aarch64-apple-darwin ;;
    x86_64) arch=x64; triple=x86_64-apple-darwin ;;
    *) printf 'Unsupported processor: %s\n' "$arch" >&2; exit 1 ;;
  esac
  fresh "$stage"
  local app="$stage/CI Agent Sync.app"
  ditto "$unsigned" "$app"
  ditto "$native" "$app/Contents/Resources/engine"
  node "$root/packaging/rust-licences.mjs" "$root/desktop/src-tauri/Cargo.toml" "$triple" \
    "$app/Contents/Resources/engine/LICENSES-rust.txt"
  local version
  version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")
  local filename="CI-Agent-Sync-${version}-recovery-macos-${arch}.dmg"
  local identity="${AGENT_SYNC_SIGN_IDENTITY:--}"
  local runtime="$app/Contents/Resources/engine/runtime/bin/node"
  if [[ "$identity" != "-" ]]; then
    codesign --force --sign "$identity" --timestamp --options runtime \
      --entitlements "$root/packaging/node-macos-entitlements.plist" "$runtime"
  fi
  if [[ "$identity" == "-" ]]; then
    codesign --force --sign - "$app"
  else
    codesign --force --sign "$identity" --timestamp --options runtime "$app"
  fi
  codesign --verify --deep --strict "$app"
  local contents="$stage/disk-image"
  mkdir -p "$contents/Licences"
  ditto "$app" "$contents/CI Agent Sync.app"
  cp "$native/"{LICENSE,NOTICE.md,THIRD_PARTY.md,CREDITS.md} "$app/Contents/Resources/engine/LICENSES-rust.txt" "$contents/Licences/"
  cp "$native/runtime/LICENSE" "$contents/Licences/LICENSE-node.txt"
  ln -s /Applications "$contents/Applications"
  hdiutil create -srcfolder "$contents" -volname "CI Agent Sync" -format UDZO -fs HFS+ "$stage/$filename" >&2
  if [[ "$identity" != "-" ]]; then codesign --sign "$identity" --timestamp "$stage/$filename"; fi
  rm -rf "$contents"
  printf '%s\n' "$stage/$filename"
  unfinished=''
}

case "${1:-}" in
  engine) [[ $# == 2 ]] || usage; engine_stage "$2" ;;
  native) [[ $# == 3 || $# == 4 ]] || usage; native_stage "$2" "$3" "${4:-$(uname -m)}" ;;
  container) [[ $# == 3 ]] || usage; container_stage "$2" "$3" ;;
  desktop) [[ $# == 4 ]] || usage; desktop_stage "$2" "$3" "$4" ;;
  *) usage ;;
esac
