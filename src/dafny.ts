// Which Dafny `spec proof` runs, and `spec check` reports as installed: only the release that
// integrations/verification/toolchains.yaml pins, from a version folder whose install record
// names that release asset and the sha256 of every file. Every file is hashed again on each
// lookup. Nothing is taken from the repository being checked or from PATH.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { readYaml, ROOT } from "./core.ts";
import { displayPath, TOOLCHAINS_FILE } from "./toolchains.ts";

/** The install record in a version folder, `<cache>/dafny/<version>/`. */
export const DAFNY_RECORD = ".ci-agent-sync-install";
const RECORD_MARKER = "Installed by CI-Agent-Sync ";
/** The platform part of a Dafny release asset name, such as dafny-4.11.0-arm64-macos-13.zip. */
const RELEASE_PLATFORMS: Readonly<Record<string, string>> = { "darwin-arm64": "arm64-macos", "darwin-x64": "x64-macos", "linux-x64": "x64-ubuntu", "linux-arm64": "arm64-ubuntu" };

export type DafnyPin = { readonly version: string; readonly sha256: Readonly<Record<string, string>> };
export type DafnyLookup = { readonly path: string } | { readonly reason: string };

/** The pinned version and the sha256 of each of its release assets, from toolchains.yaml. */
export function dafnyPin(): DafnyPin | undefined {
  try {
    const data = readYaml<{ toolchains?: ReadonlyArray<{ id?: string; version?: unknown; install?: ReadonlyArray<{ channel?: string; sha256?: unknown }> }> }>(TOOLCHAINS_FILE);
    const entry = data.toolchains?.find((item) => item.id === "dafny");
    const sha256 = entry?.install?.find((item) => item.channel === "github-release")?.sha256;
    return typeof entry?.version === "string" && typeof sha256 === "object" && sha256 !== null ? { version: entry.version, sha256: sha256 as Record<string, string> } : undefined;
  } catch {
    return undefined;
  }
}

/** The name and sha256 of the pinned release asset for `platform`, such as darwin-arm64. */
export function dafnyAsset(pin: DafnyPin, platform: string): { readonly name: string; readonly sha256: string } | undefined {
  const slug = RELEASE_PLATFORMS[platform];
  if (slug === undefined) return undefined;
  const pattern = new RegExp(`^dafny-${pin.version.replaceAll(".", "\\.")}-${slug}-[0-9][0-9.]*\\.zip$`, "u");
  const names = Object.keys(pin.sha256).filter((name) => pattern.test(name));
  return names.length === 1 ? { name: names[0], sha256: pin.sha256[names[0]] } : undefined;
}

function statOf(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/** Why the files in `folder` are not exactly the ones its record lists, or undefined when they are. */
function contentProblem(folder: string, listed: ReadonlyMap<string, string>): string | undefined {
  const unseen = new Set(listed.keys());
  const pending = [""];
  while (pending.length > 0) {
    const inside = pending.pop()!;
    for (const entry of readdirSync(join(folder, inside), { withFileTypes: true })) {
      const name = inside === "" ? entry.name : `${inside}/${entry.name}`;
      if (name === DAFNY_RECORD) continue;
      if (entry.isDirectory()) {
        pending.push(name);
        continue;
      }
      if (!entry.isFile()) return `holds ${name}, which is a link or a special file`;
      const expected = listed.get(name);
      if (expected === undefined) {
        // Finder leaves these behind in any folder it opens, and nothing loads them.
        if (entry.name === ".DS_Store") continue;
        return `holds ${name}, which its record does not list`;
      }
      if (createHash("sha256").update(readFileSync(join(folder, name))).digest("hex") !== expected) return `holds ${name}, which no longer matches the sha256 in its record`;
      unseen.delete(name);
    }
  }
  return unseen.size > 0 ? `is missing ${[...unseen][0]}, which its record lists` : undefined;
}

/** Why `folder` is not a recorded, unchanged install of `asset`, or undefined when it is one. */
function installProblem(folder: string, version: string, asset: { readonly name: string; readonly sha256: string }): string | undefined {
  if (!statOf(folder)?.isDirectory()) return "is not a folder";
  const record = join(folder, DAFNY_RECORD);
  if (!statOf(record)?.isFile()) return `has no install record (${DAFNY_RECORD})`;
  const lines = readFileSync(record, "utf8").split("\n");
  const values = (key: string): string[] => lines.filter((line) => line.startsWith(`${key}=`)).map((line) => line.slice(key.length + 1));
  if (!lines[0].startsWith(`# ${RECORD_MARKER}`) || values("tool").join() !== "dafny") return "has an install record that CI-Agent-Sync did not write for Dafny";
  if (values("version").join() !== version) return `is not recorded as Dafny ${version}`;
  const assets = values("asset").map((value) => value.split(" ", 2).join(" "));
  if (assets.join("\n") !== `${asset.name} ${asset.sha256}`) return `was not installed from the pinned ${asset.name}`;
  const listed = new Map<string, string>();
  for (const value of values("file")) {
    const found = /^([0-9a-f]{64}) [ *]\.\/(.+)$/u.exec(value);
    if (found === null) return "has an install record with an unreadable file line";
    listed.set(found[2], found[1]);
  }
  if (!listed.has("dafny/dafny")) return "has an install record that does not list dafny/dafny";
  const problem = contentProblem(folder, listed);
  if (problem !== undefined) return problem;
  return ((statOf(join(folder, "dafny", "dafny"))?.mode ?? 0) & 0o111) === 0 ? "holds a dafny/dafny that is not executable" : undefined;
}

function howToInstall(version: string): string {
  return existsSync(join(ROOT, "scripts", "setup-toolchains.sh"))
    ? "install it with scripts/setup-toolchains.sh install --tool dafny --apply"
    : `docs/verification.md says how to install Dafny ${version}`;
}

/**
 * The `dafny` executable of the pinned install: the one DAFNY names, or the one in the tool
 * cache (CI_AGENT_SYNC_TOOLCHAINS, by default ~/.cache/ci-agent-sync/toolchains). A DAFNY that
 * is not a recorded install is an error, with no fall back to the cache. Both must be absolute
 * paths: a relative one would be read from wherever the run starts.
 */
export function findDafny(options: { readonly env?: NodeJS.ProcessEnv; readonly platform?: string; readonly pin?: DafnyPin; readonly hidePlaces?: boolean } = {}): DafnyLookup {
  const env = options.env ?? process.env;
  const platform = options.platform ?? `${process.platform}-${process.arch}`;
  const pin = options.pin ?? dafnyPin();
  if (pin === undefined) return { reason: `${TOOLCHAINS_FILE} pins no Dafny release` };
  if (RELEASE_PLATFORMS[platform] === undefined) return { reason: `no recorded install of Dafny ${pin.version} is supported on ${platform} yet` };
  const asset = dafnyAsset(pin, platform);
  if (asset === undefined) return { reason: `${TOOLCHAINS_FILE} pins no Dafny ${pin.version} release asset for ${platform}` };
  const home = env.HOME || homedir();
  /** A folder or file in a reason; `instead` where reasons must name nothing of this machine. */
  const shown = (path: string, instead: string): string => options.hidePlaces ? instead : displayPath(path, home);
  let folder: string;
  if (env.DAFNY) {
    if (!isAbsolute(env.DAFNY)) return { reason: `DAFNY names ${shown(env.DAFNY, "a file")}, which is not an absolute path` };
    let real: string;
    try {
      real = realpathSync(env.DAFNY);
    } catch {
      return { reason: `DAFNY names ${shown(env.DAFNY, "a file")}, which does not exist` };
    }
    folder = dirname(dirname(real));
    if (basename(real) !== "dafny" || basename(dirname(real)) !== "dafny") return { reason: `DAFNY names ${shown(env.DAFNY, "a file")}, which is not the dafny/dafny of a recorded install; unset it or point it at one` };
  } else {
    const cache = env.CI_AGENT_SYNC_TOOLCHAINS || join(home, ".cache", "ci-agent-sync", "toolchains");
    if (!isAbsolute(cache)) return { reason: "the tool cache is not an absolute path, so no Dafny is taken from it; set CI_AGENT_SYNC_TOOLCHAINS or HOME to one" };
    folder = join(cache, "dafny", pin.version);
    if (statOf(folder) === undefined) return { reason: `no recorded install of Dafny ${pin.version} ${options.hidePlaces ? "in the tool cache" : `at ${displayPath(folder, home)}`}; ${howToInstall(pin.version)}` };
  }
  try {
    const problem = installProblem(folder, pin.version, asset);
    if (problem !== undefined) return { reason: `Dafny is not used: ${shown(folder, "its folder")} ${problem}; ${howToInstall(pin.version)}` };
    return { path: join(realpathSync(folder), "dafny", "dafny") };
  } catch (error) {
    return { reason: `Dafny is not used: ${shown(folder, "its folder")} cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"})` };
  }
}
