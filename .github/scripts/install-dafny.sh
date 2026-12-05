#!/usr/bin/env bash
# Install the Dafny release that integrations/verification/toolchains.yaml pins, with the
# install record that `spec check` and `spec proof` require, and put it on PATH for the later
# steps of a GitHub Actions job. scripts/verify.sh runs every spec registry check, and the
# path-containment proof needs Dafny. Run after `npm ci`, from the repository root. The zip is
# used only when its sha256 matches the pin, and unpacked only when it holds nothing but files
# and folders inside its own folder. Dafny runs only after src/dafny.ts accepts the install.
set -euo pipefail

# Refuses, before anything is unpacked, a zip that holds a link or a special file, or a name
# that is absolute or has a `..` part, so that only files and folders are unpacked, all inside
# the folder they are unpacked into.
check_members() {  # $1 the zip, $2 its name in messages
  local names types
  names="$(unzip -Z1 "$1")"
  if grep -Eq '^/|(^|/)\.\.(/|$)' <<<"$names"; then
    echo "install-dafny: $2 holds a path that leads outside its folder, so it was not unpacked" >&2
    exit 1
  fi
  # zipinfo's short listing: two header lines, a line per member that starts with its type,
  # and a line of totals.
  types="$(unzip -Zs "$1" | sed '1,2d;$d' | cut -c1)"
  if [[ "$(wc -l <<<"$types")" -ne "$(wc -l <<<"$names")" ]] || grep -Eqv '^[-d]$' <<<"$types"; then
    echo "install-dafny: $2 holds a link or a special file, so it was not unpacked" >&2
    exit 1
  fi
}

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform=arm64-macos-13 ;;
  Darwin-x86_64) platform=x64-macos-13 ;;
  Linux-x86_64) platform=x64-ubuntu-22.04 ;;
  *) echo "install-dafny: no pinned Dafny release for $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac

pin="$(node -e '
  const { parse } = require("yaml");
  const text = require("node:fs").readFileSync("integrations/verification/toolchains.yaml", "utf8");
  const dafny = parse(text).toolchains.find((tool) => tool.id === "dafny");
  const release = dafny.install.find((entry) => entry.channel === "github-release");
  const file = `dafny-${dafny.version}-${process.argv[1]}.zip`;
  const sha256 = release.sha256[file];
  if (!/^[0-9a-f]{64}$/.test(sha256 ?? "")) throw new Error(`no sha256 pinned for ${file}`);
  console.log(dafny.version, file, sha256);
' "$platform")"
read -r version file sha256 <<<"$pin"

tools="${RUNNER_TEMP:?}/toolchains"
root="$tools/dafny/$version"
if [[ -e "$root" || -L "$root" ]]; then
  echo "install-dafny: $root is already there; remove it to install again" >&2
  exit 1
fi
mkdir -p "$tools/dafny"
work="$(mktemp -d "$RUNNER_TEMP/dafny-download.XXXXXX")"
trap 'rm -rf "$work"' EXIT
url="https://github.com/dafny-lang/dafny/releases/download/v$version/$file"
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --output "$work/$file" "$url"
echo "$sha256  $work/$file" | shasum -a 256 -c -
check_members "$work/$file" "$file"
mkdir "$work/unpacked"
unzip -q "$work/$file" -d "$work/unpacked"

# The record names the asset and the sha256 of every unpacked file; src/dafny.ts checks both.
{
  echo "# Installed by CI-Agent-Sync .github/scripts/install-dafny.sh. spec check and spec proof hash every file listed below."
  echo "tool=dafny"
  echo "version=$version"
  echo "asset=$file $sha256 $url"
  (cd "$work/unpacked" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256) | sed 's/^/file=/'
} >"$work/record"
mv "$work/record" "$work/unpacked/.ci-agent-sync-install"
mv "$work/unpacked" "$root"

# Fail here, not as a skipped test later, if the install is not accepted. The lookup hashes
# every file and refuses a link, so Dafny runs only after it.
CI_AGENT_SYNC_TOOLCHAINS="$tools" DAFNY="" node --experimental-strip-types --no-warnings --input-type=module -e '
  const { pathToFileURL } = await import("node:url");
  const { findDafny } = await import(pathToFileURL("src/dafny.ts").href);
  const found = findDafny();
  if ("reason" in found) {
    console.error(`install-dafny: ${found.reason}`);
    process.exit(1);
  }
'
"$root/dafny/dafny" --version
echo "CI_AGENT_SYNC_TOOLCHAINS=$tools" >>"${GITHUB_ENV:?}"
echo "$root/dafny" >>"${GITHUB_PATH:?}"
