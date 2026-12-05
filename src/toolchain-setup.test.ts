// scripts/setup-toolchains.sh and scripts/toolchain-pins.mjs, run the way a person runs them. HOME, the tool cache, the
// wrapper folder, the pins file and the platform are temp values, and a curl stand-in on PATH serves fixture artefacts
// (shell-script "binaries", and a zip and tarballs made here with the system zip and tar) by URL and logs its
// arguments. Nothing is downloaded, and the real ~/.cache and ~/.local/bin are never touched. The member checks that
// run before anything is unpacked, this script's and .github/scripts/install-dafny.sh's, also run on their own against
// small archives, some written byte by byte because the system zip and tar will not make them.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { crc32, gzipSync } from "node:zlib";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { ROOT, commandPath } from "./core.ts";
import { findDafny } from "./dafny.ts";
import { TOOLCHAINS_FILE } from "./toolchains.ts";
import { setupScriptTools, toolchainsChecks } from "./verification.ts";

const SCRIPT = join(ROOT, "scripts", "setup-toolchains.sh");
// CI's Dafny install. It downloads, so no test runs it; its member check runs on its own.
const INSTALL_DAFNY = join(ROOT, ".github", "scripts", "install-dafny.sh");
const PINS_HELPER = join(ROOT, "scripts", "toolchain-pins.mjs");
const MARKER = "Installed by CI-Agent-Sync scripts/setup-toolchains.sh";
const RECORD = ".ci-agent-sync-install";
const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"] as const;
type Platform = (typeof PLATFORMS)[number];

// The script may not pipe a download into a shell, use sudo, touch a shell startup file, turn off TLS checks or name a
// floating release.
const FORBIDDEN = [
  /curl[^\n]*\|\s*(sh|bash|zsh)\b/,
  /\bsudo\b/,
  /\.(zshrc|bashrc|bash_profile|zprofile|zshenv)\b/,
  /\.profile\b/,
  /\s(-k|--insecure)\b/,
  /releases\/latest/,
];

// Versions that differ from the real pins, so nothing can pass by reading a version from anywhere but the pins file.
const V = { quint: "0.90.1", apalache: "0.70.2", evaluator: "0.9.3", dafny: "4.90.0", bombadil: "0.9.4", lemmascript: "0.6.14" };
const EVALUATOR_ASSETS = ["quint_evaluator-aarch64-apple-darwin.tar.gz", "quint_evaluator-x86_64-apple-darwin.tar.gz", "quint_evaluator-aarch64-unknown-linux-gnu.tar.gz", "quint_evaluator-x86_64-unknown-linux-gnu.tar.gz"];

// The asset each platform must get from the real pins; null where the project publishes none.
const REAL_ASSETS: Record<Platform, { quint: string; evaluator: string; dafny: string | null; bombadil: string | null }> = {
  "darwin-arm64": { quint: "quint-macos-arm64", evaluator: "quint_evaluator-aarch64-apple-darwin.tar.gz", dafny: "arm64-macos-13", bombadil: "bombadil-aarch64-darwin" },
  "darwin-x64": { quint: "quint-macos-amd64", evaluator: "quint_evaluator-x86_64-apple-darwin.tar.gz", dafny: "x64-macos-13", bombadil: null },
  "linux-x64": { quint: "quint-linux-amd64", evaluator: "quint_evaluator-x86_64-unknown-linux-gnu.tar.gz", dafny: "x64-ubuntu-22.04", bombadil: "bombadil-x86_64-linux" },
  "linux-arm64": { quint: "quint-linux-arm64", evaluator: "quint_evaluator-aarch64-unknown-linux-gnu.tar.gz", dafny: null, bombadil: "bombadil-aarch64-linux" },
};

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
const out = (result: { stdout: string; stderr: string }): string => `${result.stdout}${result.stderr}`;

function runScript(args: string[], env: Record<string, string>) {
  return spawnSync("bash", [SCRIPT, ...args], { env, encoding: "utf8", timeout: 120_000 });
}

function runHelper(args: string[], env: Record<string, string>, helper = PINS_HELPER) {
  return spawnSync(process.execPath, [helper, ...args], { env: { PATH: process.env.PATH ?? "", HOME: env.HOME ?? tmpdir(), ...env }, encoding: "utf8", timeout: 30_000 });
}

function writeScript(path: string, lines: string[]): void {
  writeFileSync(path, `#!/bin/sh\n${lines.join("\n")}\n`);
  chmodSync(path, 0o755);
}

/** Every entry under `root` with its mode and content hash, so a test can tell whether anything changed. */
function snapshot(root: string): string {
  if (!existsSync(root)) return "(absent)";
  const lines: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) lines.push(`${rel} -> link`);
      else if (stat.isDirectory()) {
        lines.push(`${rel}/`);
        walk(path, rel);
      } else lines.push(`${rel} ${(stat.mode & 0o777).toString(8)} ${sha256(readFileSync(path))}`);
    }
  };
  walk(root, "");
  return lines.join("\n");
}

function tar(source: string, archive: string, member: string): void {
  const made = spawnSync("tar", ["-czf", archive, "-C", source, member], { env: { ...process.env, COPYFILE_DISABLE: "1" }, encoding: "utf8" });
  assert(made.status === 0, `tar could not make the fixture ${archive}: ${made.stderr}`);
}

type ZipMember = { name: string; data?: string; mode?: number };

/** A zip written byte by byte, for names the system zip will not store: each member stored as is, made on Unix with `mode`. */
function zipWith(members: ZipMember[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const member of members) {
    const name = Buffer.from(member.name, "utf8");
    const data = Buffer.from(member.data ?? "", "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(10, 4); // version needed to extract
    local.writeUInt16LE(0x21, 12); // 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 30, 4); // made by Unix, so the high half of the attributes is the mode
    central.writeUInt16LE(10, 6);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((member.mode ?? 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

// ustar type flags: a file, a hard link, a symbolic link, a folder, a FIFO.
type TarMember = { name: string; type?: "0" | "1" | "2" | "5" | "6"; data?: string; link?: string };

/** A gzipped ustar archive written byte by byte, for members the system tar will not make. */
function tgzWith(members: TarMember[]): Buffer {
  const blocks: Buffer[] = [];
  for (const member of members) {
    const data = Buffer.from(member.data ?? "", "utf8");
    const header = Buffer.alloc(512);
    const field = (text: string, at: number, length: number) => header.write(text, at, length, "utf8");
    field(member.name, 0, 100);
    field(member.type === "5" ? "0000755\0" : "0000644\0", 100, 8);
    field("0000000\0", 108, 8); // uid
    field("0000000\0", 116, 8); // gid
    field(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12);
    field("00000000000\0", 136, 12); // mtime
    field("        ", 148, 8); // the checksum counts its own field as spaces
    field(member.type ?? "0", 156, 1);
    field(member.link ?? "", 157, 100);
    field("ustar\0", 257, 6);
    field("00", 263, 2);
    let sum = 0;
    for (const byte of header) sum += byte;
    field(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

type Artefacts = { quint: string; apalache: string; evaluator: string; dafny: string; bombadil: string; tamperedApalache: string; tamperedEvaluator: string; tamperedDafny: string; linkedDafny: string };

/** The fixture release assets: shell scripts that print a version, and the archives that hold them. */
function makeArtefacts(dir: string): Artefacts {
  const files = join(dir, "assets");
  mkdirSync(files);
  const quint = join(files, "quint");
  writeScript(quint, [`if [ "$1" = --version ]; then echo "${V.quint}"; exit 0; fi`, 'echo "QUINT_HOME=${QUINT_HOME:-unset}"', 'echo "ARGS=$*"']);
  const bombadil = join(files, "bombadil");
  writeScript(bombadil, [`echo "bombadil ${V.bombadil}"`]);

  const apalacheTree = join(dir, "apalache-tree");
  mkdirSync(join(apalacheTree, "apalache", "bin"), { recursive: true });
  mkdirSync(join(apalacheTree, "apalache", "lib"));
  writeScript(join(apalacheTree, "apalache", "bin", "apalache-mc"), [`echo "apalache ${V.apalache}"`]);
  writeFileSync(join(apalacheTree, "apalache", "lib", "apalache.jar"), "fixture jar\n");
  writeFileSync(join(apalacheTree, "apalache", "LICENSE"), "fixture licence\n");
  const apalache = join(files, "apalache.tgz");
  tar(apalacheTree, apalache, "apalache");
  writeFileSync(join(apalacheTree, "apalache", "lib", "apalache.jar"), "a jar someone swapped\n");
  const tamperedApalache = join(files, "apalache-tampered.tgz");
  tar(apalacheTree, tamperedApalache, "apalache");

  const evaluatorTree = join(dir, "evaluator-tree");
  mkdirSync(evaluatorTree);
  writeScript(join(evaluatorTree, "quint_evaluator"), [`echo "evaluator ${V.evaluator}"`]);
  const evaluator = join(files, "evaluator.tgz");
  tar(evaluatorTree, evaluator, "quint_evaluator");
  writeScript(join(evaluatorTree, "quint_evaluator"), ['echo "not the pinned evaluator"']);
  const tamperedEvaluator = join(files, "evaluator-tampered.tgz");
  tar(evaluatorTree, tamperedEvaluator, "quint_evaluator");

  const dafnyTree = join(dir, "dafny-tree");
  mkdirSync(join(dafnyTree, "dafny", "z3", "bin"), { recursive: true });
  writeScript(join(dafnyTree, "dafny", "dafny"), [`if [ "$1" = --version ]; then echo "${V.dafny}+fixture"; exit 0; fi`, 'echo "TELEMETRY=${DOTNET_CLI_TELEMETRY_OPTOUT:-unset}"']);
  writeFileSync(join(dafnyTree, "dafny", "z3", "bin", "z3-4.12.1"), "fixture z3\n");
  writeFileSync(join(dafnyTree, "dafny", "Dafny.dll"), "fixture dll\n");
  const zip = (archive: string, ...flags: string[]) => {
    const made = spawnSync("zip", ["-qrX", ...flags, archive, "dafny"], { cwd: dafnyTree, encoding: "utf8" });
    assert(made.status === 0, `zip could not make the fixture ${archive}: ${made.stderr}`);
  };
  const dafny = join(files, "dafny.zip");
  zip(dafny);
  writeFileSync(join(dafnyTree, "dafny", "Dafny.dll"), "a dll someone swapped\n");
  const tamperedDafny = join(files, "dafny-tampered.zip");
  zip(tamperedDafny);
  // A zip that holds a symbolic link, stored as a link.
  symlinkSync("z3-4.12.1", join(dafnyTree, "dafny", "z3", "bin", "z3"));
  const linkedDafny = join(files, "dafny-linked.zip");
  zip(linkedDafny, "--symlinks");
  return { quint, apalache, evaluator, dafny, bombadil, tamperedApalache, tamperedEvaluator, tamperedDafny, linkedDafny };
}

type Hashes = { quint: string; apalache: string; evaluator: string; dafny: string; bombadil: string };

/** A pins file shaped like toolchains.yaml, for the fixture artefacts. */
function fixturePins(sha: Hashes, versions: Partial<typeof V> = {}): Record<string, unknown> {
  const v = { ...V, ...versions };
  return {
    version: 1,
    toolchains: [
      {
        id: "quint",
        name: "Quint",
        kind: "tool",
        version: v.quint,
        install: [
          { channel: "npm", command: `npm install --save-dev --save-exact @informalsystems/quint@${v.quint}` },
          { channel: "github-release", url: `https://github.com/example-org/quint/releases/tag/v${v.quint}`, sha256: Object.fromEntries(["quint-macos-arm64", "quint-macos-amd64", "quint-linux-amd64", "quint-linux-arm64"].map((name) => [name, sha.quint])) },
        ],
        components: [
          { name: "Apalache", version: v.apalache, url: `https://github.com/example-org/apalache/releases/download/v${v.apalache}/apalache.tgz`, sha256: sha.apalache, location: `$QUINT_HOME/apalache-dist-${v.apalache}` },
          { name: "Quint Rust evaluator", version: v.evaluator, url: `https://github.com/example-org/quint/releases/tag/evaluator/v${v.evaluator}`, location: `$QUINT_HOME/rust-evaluator-v${v.evaluator}`, sha256: Object.fromEntries(EVALUATOR_ASSETS.map((name) => [name, sha.evaluator])) },
        ],
        probe: { command: "quint", args: ["--version"], stream: "stdout", pattern: "(\\d+\\.\\d+\\.\\d+)" },
      },
      {
        id: "dafny",
        name: "Dafny",
        kind: "tool",
        version: v.dafny,
        install: [
          { channel: "github-release", url: `https://github.com/example-org/dafny/releases/tag/v${v.dafny}`, sha256: { [`dafny-${v.dafny}-arm64-macos-13.zip`]: sha.dafny, [`dafny-${v.dafny}-x64-macos-13.zip`]: sha.dafny, [`dafny-${v.dafny}-x64-ubuntu-22.04.zip`]: sha.dafny } },
          { channel: "dotnet-tool", command: `dotnet tool install dafny --version ${v.dafny} --tool-path <tool-dir>`, note: "Needs .NET 8." },
        ],
        probe: { command: "dafny", args: ["--version"], stream: "stdout", pattern: "^(\\d+\\.\\d+\\.\\d+)" },
        environment: [{ name: "DOTNET_CLI_TELEMETRY_OPTOUT", value: "1" }],
      },
      {
        id: "bombadil",
        name: "Bombadil",
        kind: "tool",
        version: v.bombadil,
        install: [
          { channel: "npm", command: `npm install --save-dev --save-exact @antithesishq/bombadil@${v.bombadil}`, note: "It bundles the darwin-arm64, linux-arm64 and linux-x64 binaries." },
          { channel: "github-release", url: `https://github.com/example-org/bombadil/releases/tag/v${v.bombadil}`, sha256: { "bombadil-aarch64-darwin": sha.bombadil, "bombadil-aarch64-linux": sha.bombadil, "bombadil-x86_64-linux": sha.bombadil } },
        ],
        probe: { command: "bombadil", args: ["--version"], stream: "both", pattern: "(\\d+\\.\\d+\\.\\d+)" },
      },
      { id: "lemmascript", name: "LemmaScript", kind: "tool", version: v.lemmascript, install: [], probe: { package: "lemmascript" } },
    ],
  };
}

/** The URL each asset of a pins object is served from, the way GitHub serves release assets. */
function assetUrls(pins: any): Map<string, string> {
  const urls = new Map<string, string>();
  for (const entry of pins.toolchains) {
    for (const channel of entry.install ?? []) {
      if (channel.channel !== "github-release") continue;
      for (const name of Object.keys(channel.sha256)) urls.set(`${channel.url.replace("/releases/tag/", "/releases/download/")}/${name}`, name);
    }
    for (const component of entry.components ?? []) {
      if (typeof component.sha256 === "string") urls.set(component.url, component.url.split("/").at(-1));
      else for (const name of Object.keys(component.sha256)) urls.set(`${component.url.replace("/releases/tag/", "/releases/download/")}/${name}`, name);
    }
  }
  return urls;
}

/** Writes the curl stand-in's URL map: each asset of `pins` served from the fixture file `pick` chooses for it. */
function serve(path: string, pins: any, pick: (name: string, url: string) => string): void {
  writeFileSync(path, [...assetUrls(pins)].map(([url, name]) => `${url}\t${pick(name, url)}\n`).join(""));
}

function curlShim(dir: string): void {
  writeScript(join(dir, "curl"), [
    '# Serves fixture files by URL instead of downloading, and logs each call. CURL_HOOK, when set, runs first with the',
    '# URL, as another program on the machine might while a real download runs.',
    'printf \'%s\\n\' "curl $*" >> "$CURL_LOG"',
    'out=""',
    'url=""',
    'while [ "$#" -gt 0 ]; do',
    '  case "$1" in',
    '    --output | -o) out="$2"; shift ;;',
    '    https://* | http://*) url="$1" ;;',
    '  esac',
    '  shift',
    'done',
    'if [ -n "${CURL_HOOK:-}" ]; then "$CURL_HOOK" "$url"; fi',
    'src="$(awk -F \'\\t\' -v u="$url" \'$1 == u { print $2; exit }\' "$CURL_FIXTURES")"',
    'if [ -z "$src" ]; then echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; fi',
    'cp "$src" "$out"',
  ]);
}

/** tar and unzip stand-ins that log each call and then run the real tool, so a test sees what was unpacked. */
function unpackShims(dir: string): void {
  for (const tool of ["tar", "unzip"]) {
    const real = commandPath(tool);
    assert(real && !real.includes("'"), `${tool} is not on PATH`);
    writeScript(join(dir, tool), [`printf '%s\\n' "${tool} $*" >> "$UNPACK_LOG"`, `exec '${real}' "$@"`]);
  }
}

/** The paths under `root`, relative to it, of every file or folder called `name`. */
function named(root: string, name: string): string[] {
  if (!existsSync(root)) return [];
  return (readdirSync(root, { recursive: true }) as string[]).filter((path) => basename(path) === name);
}

/** A tampered download is deleted before tar or unzip ever opens it. */
function neverUnpacked(log: string, asset: string, root: string): void {
  const calls = readLog(log).filter((line) => line.includes(asset));
  assert(calls.length === 0, `tar or unzip opened the tampered ${asset} before its sha256 was checked:\n${calls.join("\n")}`);
  assert(named(root, asset).length === 0, `the tampered ${asset} was left on disk: ${named(root, asset).join(", ")}`);
}

function readLog(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}

/** The pins helper against the real toolchains.yaml: exactly its versions, URLs and hashes, per platform. */
function realPinsChecks(work: string): void {
  const real = parseYaml(readFileSync(join(ROOT, TOOLCHAINS_FILE), "utf8")) as any;
  const entry = (id: string) => real.toolchains.find((item: any) => item.id === id);
  const release = (id: string) => entry(id).install.find((channel: any) => channel.channel === "github-release");
  const download = (id: string, name: string) => `${release(id).url.replace("/releases/tag/", "/releases/download/")}/${name}`;
  const [apalache, evaluator] = ["Apalache", "Quint Rust evaluator"].map((name) => entry("quint").components.find((component: any) => component.name === name));
  const quint = entry("quint").version;
  const dafny = entry("dafny").version;
  const bombadil = entry("bombadil").version;
  const env = { HOME: join(work, "home") };
  for (const platform of PLATFORMS) {
    const want = REAL_ASSETS[platform];
    const expected = [
      `# platform=${platform} pins=${TOOLCHAINS_FILE}`,
      ["quint", quint, "binary", want.quint, download("quint", want.quint), release("quint").sha256[want.quint], "bin/quint", "bin/quint", `Quint ${quint}`],
      ["quint", quint, "tgz", "apalache.tgz", apalache.url, apalache.sha256, `apalache-dist-${apalache.version}`, `apalache-dist-${apalache.version}/apalache/bin/apalache-mc`, `Apalache ${apalache.version}`],
      ["quint", quint, "tgz", want.evaluator, `${evaluator.url.replace("/releases/tag/", "/releases/download/")}/${want.evaluator}`, evaluator.sha256[want.evaluator], `rust-evaluator-v${evaluator.version}`, `rust-evaluator-v${evaluator.version}/quint_evaluator`, `Quint Rust evaluator ${evaluator.version}`],
    ].map((fields) => (Array.isArray(fields) ? fields.join("\t") : fields));
    if (want.dafny) {
      const name = `dafny-${dafny}-${want.dafny}.zip`;
      expected.push(["dafny", dafny, "zip", name, download("dafny", name), release("dafny").sha256[name], ".", "dafny/dafny", `Dafny ${dafny}`].join("\t"));
    }
    if (want.bombadil) expected.push(["bombadil", bombadil, "binary", want.bombadil, download("bombadil", want.bombadil), release("bombadil").sha256[want.bombadil], "bin/bombadil", "bin/bombadil", `Bombadil ${bombadil}`].join("\t"));
    const listed = runHelper(["assets"], { ...env, CI_AGENT_SYNC_PLATFORM: platform });
    assert(listed.status === 0, `toolchain-pins assets failed for ${platform}: ${listed.stderr}`);
    const lines = listed.stdout.trimEnd().split("\n");
    const assets = lines.filter((line) => !line.split("\t")[2]?.startsWith("skip"));
    assert(JSON.stringify(assets) === JSON.stringify(expected), `toolchain-pins reported other assets for ${platform}:\n${assets.join("\n")}\nexpected:\n${expected.join("\n")}`);
    for (const line of assets.slice(1)) assert(/^[0-9a-f]{64}$/u.test(line.split("\t")[5]) && line.split("\t")[4].startsWith("https://github.com/"), `a ${platform} asset has no sha256 or no GitHub https URL: ${line}`);
    const skips = lines.filter((line) => line.split("\t")[2] === "skip");
    const skipped = [want.dafny ? [] : ["dafny"], want.bombadil ? [] : ["bombadil"]].flat();
    assert(JSON.stringify(skips.map((line) => line.split("\t")[0])) === JSON.stringify(skipped), `${platform} skipped ${skips.map((line) => line.split("\t")[0]).join(", ") || "nothing"}, not ${skipped.join(", ") || "nothing"}`);
    if (!want.dafny) assert(skips.some((line) => line.includes("dotnet-tool channel") && line.includes(`dotnet tool install dafny --version ${dafny}`)), "the Dafny skip does not name the dotnet-tool channel");
    if (!want.bombadil) assert(skips.some((line) => line.includes("npm channel") && line.includes(`@antithesishq/bombadil@${bombadil}`)), "the Bombadil skip does not name the npm channel");
  }
  // The evaluator's tag holds a slash; GitHub serves the asset at the same path under /releases/download/.
  const evaluatorUrl = `https://github.com/quint-co/quint/releases/download/evaluator/v${evaluator.version}/quint_evaluator-aarch64-apple-darwin.tar.gz`;
  assert(runHelper(["assets"], { ...env, CI_AGENT_SYNC_PLATFORM: "darwin-arm64" }).stdout.includes(evaluatorUrl), "the evaluator URL lost the slash in its tag");
  assert(runHelper(["pin", "lemmascript"], env).stdout.trim() === entry("lemmascript").version, "pin lemmascript does not print the LemmaScript pin");
  const unknown = runHelper(["assets"], { ...env, CI_AGENT_SYNC_PLATFORM: "windows-x64" });
  assert(unknown.status !== 0 && unknown.stderr.includes("unsupported platform windows-x64"), `an unknown platform was not refused: ${out(unknown)}`);

  // Pins the helper must refuse: a floating tag, a floating direct URL, a short hash, and a tag for another version.
  const sha = { quint: "1".repeat(64), apalache: "2".repeat(64), evaluator: "3".repeat(64), dafny: "4".repeat(64), bombadil: "5".repeat(64) };
  const broken: Array<[string, (pins: any) => void, string]> = [
    ["a floating release tag", (pins) => { pins.toolchains[0].install[1].url = "https://github.com/example-org/quint/releases/tag/latest"; }, "floating tag"],
    ["a floating Apalache URL", (pins) => { pins.toolchains[0].components[0].url = "https://github.com/example-org/apalache/releases/latest/download/apalache.tgz"; }, "releases/download/<tag>/<asset>"],
    ["a short sha256", (pins) => { pins.toolchains[2].install[1].sha256["bombadil-aarch64-darwin"] = "abc123"; }, "64 lowercase hex"],
    ["a tag for another version", (pins) => { pins.toolchains[1].install[0].url = "https://github.com/example-org/dafny/releases/tag/v4.89.0"; }, "does not name version"],
    ["an http URL", (pins) => { pins.toolchains[0].install[1].url = `http://github.com/example-org/quint/releases/tag/v${V.quint}`; }, "must be https://github.com/"],
  ];
  for (const [name, edit, message] of broken) {
    const pins = fixturePins(sha);
    edit(pins);
    const file = join(work, "broken.yaml");
    writeFileSync(file, stringifyYaml(pins));
    const refused = runHelper(["assets"], { ...env, CI_AGENT_SYNC_TOOLCHAINS_FILE: file, CI_AGENT_SYNC_PLATFORM: "darwin-arm64" });
    assert(refused.status !== 0 && refused.stderr.includes(message), `the helper accepted ${name}: ${out(refused)}`);
  }

  // Without node_modules the helper says how to fix it.
  const bare = join(work, "bare");
  mkdirSync(join(bare, "scripts"), { recursive: true });
  copyFileSync(PINS_HELPER, join(bare, "scripts", "toolchain-pins.mjs"));
  const missing = runHelper(["assets"], { ...env, CI_AGENT_SYNC_PLATFORM: "darwin-arm64" }, join(bare, "scripts", "toolchain-pins.mjs"));
  assert(missing.status !== 0 && missing.stderr.includes("run npm ci first"), `a missing yaml package did not say to run npm ci: ${out(missing)}`);
}

/**
 * `agentctl spec toolchains` names the setup script for a missing tool it can install on this platform, and only for
 * those: not for Bombadil on Intel macOS or Dafny on Linux arm64, which have no release asset.
 */
async function hintChecks(): Promise<void> {
  const on = (platform: string) => ({ CI_AGENT_SYNC_PLATFORM: platform, CI_AGENT_SYNC_TOOLCHAINS_FILE: join(ROOT, TOOLCHAINS_FILE) });
  for (const platform of PLATFORMS) {
    const want = ["quint", REAL_ASSETS[platform].dafny && "dafny", REAL_ASSETS[platform].bombadil && "bombadil"].filter(Boolean).sort().join(",");
    const got = [...(await setupScriptTools(on(platform)))].sort().join(",");
    assert(got === want, `on ${platform} the setup script is named for ${got || "nothing"}, not ${want}`);
  }
  const unsupported = await setupScriptTools(on("windows-x64"));
  assert(unsupported.size === 0, `on an unsupported platform the setup script is named for ${[...unsupported].join(", ")}`);
  const probe = { kind: "command" as const, commands: ["agent-sync-no-such-tool"], args: ["--version"], stream: "stdout" as const, pattern: "(\\d+\\.\\d+\\.\\d+)" };
  const fake = (id: string) => ({ id, name: id, kind: "tool" as const, ring: "trial" as const, version: "1.0.0", provides: [], prerequisites: [], environment: [], probe });
  const checks = await toolchainsChecks({ repo: ROOT, toolchains: [fake("quint"), fake("bombadil"), fake("storybook")], setupEnv: on("darwin-x64") });
  const detail = (id: string) => String(checks.find((check) => check.id === `toolchain.${id}`)?.detail ?? "");
  assert(detail("quint").includes("./scripts/setup-toolchains.sh install --apply"), `a missing Quint does not name the setup script: ${detail("quint")}`);
  assert(detail("bombadil").startsWith("none of agent-sync-no-such-tool") && !detail("bombadil").includes("setup-toolchains"), `on Intel macOS, which has no Bombadil release asset, a missing Bombadil names the setup script: ${detail("bombadil")}`);
  assert(!detail("storybook").includes("setup-toolchains"), "a tool the setup script does not install names it");
}

/** Returns notes for what it could not run on this machine. */
export async function toolchainSetupChecks(): Promise<string[]> {
  const text = readFileSync(SCRIPT, "utf8");
  for (const pattern of FORBIDDEN) assert(!pattern.test(text), `setup-toolchains.sh matches the forbidden pattern ${pattern}`);
  assert(text.includes(`MARKER="${MARKER}"`), "setup-toolchains.sh lost its wrapper marker");
  await hintChecks();
  const work = mkdtempSync(join(tmpdir(), "toolchain-setup-"));
  try {
    realPinsChecks(work);
    // Windows, or a machine without bash, gets a note like any other skip, never a silent pass.
    const bare = join(work, "no-commands");
    mkdirSync(bare);
    for (const platform of ["linux", "win32"]) {
      const notes = withPath(bare, () => scriptChecksHere(work, platform));
      assert(notes.length === 1 && notes[0].includes(platform === "win32" ? "(this is Windows)" : "bash"), `${platform === "win32" ? "Windows" : "a machine without bash"} skips the setup script checks without a note: ${JSON.stringify(notes)}`);
    }
    return scriptChecksHere(work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** The script checks, or a note when this machine cannot run them: they need bash, zip, unzip and tar, and not Windows. */
function scriptChecksHere(work: string, platform: string = process.platform): string[] {
  const missing = ["bash", "zip", "unzip", "tar"].filter((tool) => !commandPath(tool));
  const why = platform === "win32" ? "this is Windows" : missing.length > 0 ? `${missing.join(", ")} not installed` : "";
  if (why) return [`setup-toolchains.sh install, verify and status (${why})`];
  memberChecks(work);
  scriptChecks(work);
  return [];
}

/** The text of the bash function `name` in `script`, from its first line to the `}` that ends it. */
function bashFunction(script: string, name: string): string {
  const lines = readFileSync(script, "utf8").split("\n");
  const start = lines.findIndex((line) => line.startsWith(`${name}() {`));
  const end = lines.findIndex((line, index) => index > start && line === "}");
  assert(start >= 0 && end > start, `${basename(script)} has no function ${name}`);
  return lines.slice(start, end + 1).join("\n");
}

const OUTSIDE = "holds a path that leads outside its folder, so it was not unpacked";
const LINKED = "holds a link or a special file, so it was not unpacked";

/**
 * The check each script runs on an archive's members before unpacking it, run on its own: setup-toolchains.sh's for
 * zips and tarballs, and install-dafny.sh's for the Dafny zip (that script downloads, so it is never run whole). Only
 * files and folders inside the archive's own folder pass. Then install-dafny.sh's order: the check before unzip, and
 * Dafny run only after src/dafny.ts accepts the install.
 */
function memberChecks(work: string): void {
  const dir = join(work, "members");
  const tree = join(dir, "tree");
  mkdirSync(join(tree, "tool", "bin"), { recursive: true });
  writeFileSync(join(tree, "tool", "bin", "run"), "fixture\n");
  const archive = (name: string, data: Buffer): string => {
    writeFileSync(join(dir, name), data);
    return join(dir, name);
  };
  const zip = (name: string, ...flags: string[]): string => {
    const made = spawnSync("zip", ["-qrX", ...flags, join(dir, name), "tool"], { cwd: tree, encoding: "utf8" });
    assert(made.status === 0, `zip could not make the fixture ${name}: ${made.stderr}`);
    return join(dir, name);
  };
  const tgz = (name: string): string => {
    tar(tree, join(dir, name), "tool");
    return join(dir, name);
  };
  const plainZip = zip("plain.zip");
  const plainTgz = tgz("plain.tgz");
  symlinkSync("run", join(tree, "tool", "bin", "link"));
  const linkZip = zip("link.zip", "--symlinks");
  const linkTgz = tgz("link.tgz");
  const absoluteZip = archive("absolute.zip", zipWith([{ name: "/tool/run", data: "x\n" }]));
  const upZip = archive("up.zip", zipWith([{ name: "tool/../../run", data: "x\n" }]));
  const absoluteTgz = archive("absolute.tgz", tgzWith([{ name: "/tool/run", data: "x\n" }]));
  const upTgz = archive("up.tgz", tgzWith([{ name: "tool/../../run", data: "x\n" }]));
  const hardTgz = archive("hard.tgz", tgzWith([{ name: "tool/run", data: "x\n" }, { name: "tool/again", type: "1", link: "tool/run" }]));
  const fifoTgz = archive("fifo.tgz", tgzWith([{ name: "tool/pipe", type: "6" }]));

  const check = (script: string, args: string[], asset: string, refused?: string): void => {
    // setup-toolchains.sh's check calls its fail(); install-dafny.sh's reports and exits by itself.
    const program = ["set -euo pipefail", ...(script === SCRIPT ? [bashFunction(SCRIPT, "fail")] : []), bashFunction(script, "check_members"), 'check_members "$@"'].join("\n");
    const result = spawnSync("bash", ["-c", program, "check_members", ...args], { encoding: "utf8" });
    const what = `${basename(script)} on ${asset}`;
    if (refused === undefined) assert(result.status === 0 && out(result) === "", `${what} refused an archive of plain files and folders: ${out(result)}`);
    else assert(result.status === 1 && out(result).includes(`${asset} ${refused}`), `${what} did not say it ${refused}: exit ${result.status}, ${out(result)}`);
  };
  const setup = (kind: string, path: string, refused?: string) => check(SCRIPT, [kind, path, basename(path)], basename(path), refused);
  setup("zip", plainZip);
  setup("zip", linkZip, LINKED);
  setup("zip", absoluteZip, OUTSIDE);
  setup("zip", upZip, OUTSIDE);
  setup("tgz", plainTgz);
  setup("tgz", linkTgz, LINKED);
  setup("tgz", hardTgz, LINKED);
  setup("tgz", fifoTgz, LINKED);
  setup("tgz", upTgz, OUTSIDE);
  // A tar that lists the name without its leading / also unpacks it without one.
  if (spawnSync("tar", ["-tzf", absoluteTgz], { encoding: "utf8" }).stdout.startsWith("/")) setup("tgz", absoluteTgz, OUTSIDE);
  const ci = (path: string, refused?: string) => check(INSTALL_DAFNY, [path, basename(path)], basename(path), refused);
  ci(plainZip);
  ci(linkZip, LINKED);
  ci(absoluteZip, OUTSIDE);
  ci(upZip, OUTSIDE);

  const lines = readFileSync(INSTALL_DAFNY, "utf8").split("\n");
  const line = (match: (text: string) => boolean): number => lines.findIndex(match);
  const checked = line((text) => text.startsWith('check_members "$work/$file"'));
  const unzipped = line((text) => text.startsWith("unzip -q "));
  assert(checked >= 0 && unzipped > checked, "install-dafny.sh does not check the zip's members before unzipping it");
  const accepted = line((text) => text.includes("findDafny()"));
  const ran = line((text) => text.includes('"$root/dafny/dafny"'));
  assert(accepted >= 0 && ran > accepted, "install-dafny.sh runs Dafny before src/dafny.ts accepts the install");
}

/** `body` with PATH set to `path`, put back afterwards. */
function withPath<T>(path: string, body: () => T): T {
  const saved = process.env.PATH;
  process.env.PATH = path;
  try {
    return body();
  } finally {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
  }
}

function scriptChecks(work: string): void {
  const artefacts = makeArtefacts(work);
  const sha: Hashes = { quint: sha256(readFileSync(artefacts.quint)), apalache: sha256(readFileSync(artefacts.apalache)), evaluator: sha256(readFileSync(artefacts.evaluator)), dafny: sha256(readFileSync(artefacts.dafny)), bombadil: sha256(readFileSync(artefacts.bombadil)) };
  const shims = join(work, "shims");
  mkdirSync(shims);
  curlShim(shims);
  unpackShims(shims);
  symlinkSync(process.execPath, join(shims, "node"));
  const pins = fixturePins(sha);
  const pinsFile = join(work, "pins.yaml");
  writeFileSync(pinsFile, stringifyYaml(pins));
  const good = (name: string): string => (name.startsWith("quint_evaluator") ? artefacts.evaluator : name === "apalache.tgz" ? artefacts.apalache : name.endsWith(".zip") ? artefacts.dafny : name.startsWith("bombadil") ? artefacts.bombadil : artefacts.quint);
  const goodMap = join(work, "serve-good.tsv");
  serve(goodMap, pins, good);

  let count = 0;
  const sandbox = (overrides: Record<string, string> = {}) => {
    count += 1;
    const base = join(work, `box-${count}`);
    const home = join(base, "home");
    mkdirSync(home, { recursive: true });
    const box = { base, home, cache: join(base, "cache"), bin: join(base, "bin"), log: join(base, "curl.log"), unpackLog: join(base, "unpack.log") };
    const env: Record<string, string> = {
      HOME: home,
      PATH: `${shims}${delimiter}/usr/bin${delimiter}/bin`,
      LANG: "C",
      CI_AGENT_SYNC_TOOLCHAINS: box.cache,
      CI_AGENT_SYNC_BIN_DIR: box.bin,
      CI_AGENT_SYNC_TOOLCHAINS_FILE: pinsFile,
      CI_AGENT_SYNC_PLATFORM: "darwin-arm64",
      CURL_LOG: box.log,
      CURL_FIXTURES: goodMap,
      UNPACK_LOG: box.unpackLog,
      ...overrides,
    };
    return { ...box, env, run: (...args: string[]) => runScript(args, env) };
  };

  // The plan names every asset, its URL, its pinned sha256 and where it goes, and downloads and writes nothing.
  const main = sandbox();
  const quintDir = join(main.cache, "quint", V.quint);
  const plan = main.run("install");
  assert(plan.status === 0 && plan.stdout.includes("Plan only"), `install plan failed: ${out(plan)}`);
  for (const [url, name] of assetUrls(pins)) {
    if (!/macos-arm64|arm64-macos|aarch64-apple-darwin|apalache\.tgz|aarch64-darwin/u.test(name)) continue;
    assert(plan.stdout.includes(name) && plan.stdout.includes(url), `the plan does not name ${name} and its URL`);
  }
  for (const hash of Object.values(sha)) assert(plan.stdout.includes(hash), `the plan does not show the pinned sha256 ${hash}`);
  assert(plan.stdout.includes(join(quintDir, "bin", "quint")) && plan.stdout.includes(join(quintDir, `rust-evaluator-v${V.evaluator}`)) && plan.stdout.includes(join(main.cache, "dafny", V.dafny)), "the plan does not show the destinations");
  assert(readLog(main.log).length === 0, "the plan downloaded something");
  assert(!existsSync(main.cache) && !existsSync(main.bin), "the plan wrote to the cache or the wrapper folder");

  // --apply downloads each asset once over https with timeouts and retries, and installs the layout the pipeline reads.
  const applied = main.run("install", "--apply");
  assert(applied.status === 0, `install --apply failed: ${out(applied)}`);
  const calls = readLog(main.log);
  assert(calls.length === 5, `install --apply made ${calls.length} downloads, not 5:\n${calls.join("\n")}`);
  for (const call of calls) {
    assert(call.startsWith("curl --disable "), `curl may read a curlrc: ${call}`);
    for (const flag of ["--fail", "--location", "--proto =https", "--proto-redir =https", "--connect-timeout", "--max-time", "--retry"]) assert(call.includes(` ${flag}`), `a download ran without ${flag}: ${call}`);
    assert(/ https:\/\/github\.com\/\S+$/u.test(call), `a download did not end with a GitHub https URL: ${call}`);
  }
  const installed = [
    join(quintDir, "bin", "quint"),
    join(quintDir, `apalache-dist-${V.apalache}`, "apalache", "bin", "apalache-mc"),
    join(quintDir, `rust-evaluator-v${V.evaluator}`, "quint_evaluator"),
    join(main.cache, "dafny", V.dafny, "dafny", "dafny"),
    join(main.cache, "bombadil", V.bombadil, "bin", "bombadil"),
  ];
  for (const path of installed) assert(existsSync(path) && (statSync(path).mode & 0o111) !== 0, `install --apply did not provide an executable ${path}`);
  // The archives went through the tar and unzip on PATH, so the tests below can see whether a tampered one did.
  const unpacked = readLog(main.unpackLog);
  for (const name of ["apalache.tgz", EVALUATOR_ASSETS[0], `dafny-${V.dafny}-arm64-macos-13.zip`]) assert(unpacked.some((line) => line.includes(name)), `${name} was not unpacked with the tar or unzip on PATH:\n${unpacked.join("\n")}`);
  const record = readFileSync(join(quintDir, RECORD), "utf8");
  assert(record.includes(MARKER) && record.includes(`asset=apalache.tgz ${sha.apalache} `) && record.includes(`./apalache-dist-${V.apalache}/apalache/lib/apalache.jar`), `the quint install record is incomplete:\n${record}`);
  for (const tool of ["quint", "dafny", "bombadil"]) {
    const wrapper = join(main.bin, tool);
    assert((statSync(wrapper).mode & 0o777) === 0o755 && readFileSync(wrapper, "utf8").includes(MARKER), `the ${tool} wrapper is not mode 0755 with the marker`);
  }
  assert(!readdirSync(join(main.cache, "quint")).some((name) => name.startsWith(".setup-")) && !existsSync(join(main.cache, ".setup-toolchains.lock")), "install --apply left a temp folder or its lock");

  // Each wrapper runs the cached binary; Quint's sets QUINT_HOME only when it is unset, Dafny's turns telemetry off.
  const plain = { PATH: "/usr/bin:/bin" };
  const quintRun = spawnSync(join(main.bin, "quint"), ["typecheck", "door.qnt"], { env: plain, encoding: "utf8" });
  assert(quintRun.stdout.includes(`QUINT_HOME=${quintDir}\n`) && quintRun.stdout.includes("ARGS=typecheck door.qnt"), `the quint wrapper did not set QUINT_HOME or pass its arguments: ${out(quintRun)}`);
  const ownHome = spawnSync(join(main.bin, "quint"), ["run"], { env: { ...plain, QUINT_HOME: "/elsewhere" }, encoding: "utf8" });
  assert(ownHome.stdout.includes("QUINT_HOME=/elsewhere\n"), `the quint wrapper overrode a QUINT_HOME that was set: ${out(ownHome)}`);
  assert(spawnSync(join(main.bin, "quint"), ["--version"], { env: plain, encoding: "utf8" }).stdout.trim() === V.quint, "the quint wrapper does not report the pinned version");
  assert(spawnSync(join(main.bin, "dafny"), ["verify"], { env: plain, encoding: "utf8" }).stdout.includes("TELEMETRY=1"), "the dafny wrapper does not set DOTNET_CLI_TELEMETRY_OPTOUT=1");
  assert(spawnSync(join(main.bin, "dafny"), ["--version"], { env: plain, encoding: "utf8" }).stdout.startsWith(`${V.dafny}+`), "the dafny wrapper does not run the cached Dafny");
  assert(spawnSync(join(main.bin, "bombadil"), ["--version"], { env: plain, encoding: "utf8" }).stdout.includes(`bombadil ${V.bombadil}`), "the bombadil wrapper does not run the cached Bombadil");
  // spec check and spec proof accept the Dafny installed here, from its record.
  const dafnyPins = (pins as { toolchains: Array<{ id: string; install: Array<{ sha256?: Record<string, string> }> }> }).toolchains.find((item) => item.id === "dafny")!.install[0].sha256!;
  const accepted = findDafny({ env: { HOME: main.home, CI_AGENT_SYNC_TOOLCHAINS: main.cache }, platform: "darwin-arm64", pin: { version: V.dafny, sha256: dafnyPins } });
  assert("path" in accepted && accepted.path === realpathSync(join(main.cache, "dafny", V.dafny, "dafny", "dafny")), `spec check would not run the installed Dafny: ${JSON.stringify(accepted)}`);

  // status reports the pins, the record, what each wrapper says, LemmaScript's policy and the PATH hint.
  const status = main.run("status");
  assert(status.status === 0, `status failed: ${out(status)}`);
  for (const expected of [`quint ${V.quint}`, `dafny ${V.dafny}`, `bombadil ${V.bombadil}`, "installed by this script", `reports     : ${V.quint} (pinned)`, `reports     : ${V.dafny} (pinned)`, `reports     : ${V.bombadil} (pinned)`, "every file matches its recorded sha256", `lemmascript ${V.lemmascript}`, "exact-pinned devDependency", "this script never installs it", "this checkout:", "(not on PATH)", "export PATH="]) {
    assert(status.stdout.includes(expected), `status does not say "${expected}":\n${status.stdout}`);
  }

  // verify passes, and fails once a cached file or a wrapper changes; install --apply repairs this script's own install.
  const verified = main.run("verify");
  assert(verified.status === 0 && verified.stdout.split("\n").filter((line) => line.startsWith("ok:")).length === 7, `verify failed on a fresh install: ${out(verified)}`);
  const again = main.run("install", "--apply");
  assert(again.status === 0 && again.stdout.includes("Kept quint") && readLog(main.log).length === 5, `a second install --apply downloaded again: ${out(again)}`);
  // install --apply takes the lock before it plans, so it never plans against another run's half-done work. The plan
  // alone takes no lock.
  const lock = join(main.cache, ".setup-toolchains.lock");
  mkdirSync(lock);
  const locked = main.run("install", "--apply");
  assert(locked.status !== 0 && locked.stderr.includes("another install is running") && !locked.stdout.includes("Plan for") && existsSync(lock), `install --apply planned while another install held the lock, or removed that lock: ${out(locked)}`);
  assert(main.run("install").status === 0, "the plan alone needed the lock");
  rmSync(lock, { recursive: true });
  appendFileSync(join(quintDir, `apalache-dist-${V.apalache}`, "apalache", "lib", "apalache.jar"), "changed\n");
  const changed = main.run("verify");
  assert(changed.status !== 0 && changed.stdout.includes("apalache.jar") && changed.stdout.includes("fail: quint"), `verify accepted a changed cached file: ${out(changed)}`);
  const repaired = main.run("install", "--apply");
  assert(repaired.status === 0 && readLog(main.log).length === 8, `install --apply did not reinstall a changed install of its own: ${out(repaired)}`);
  assert(main.run("verify").status === 0, "verify failed after the repair");
  appendFileSync(join(main.bin, "dafny"), "# edited\n");
  const editedWrapper = main.run("verify");
  assert(editedWrapper.status !== 0 && editedWrapper.stdout.includes("is not the wrapper this script writes"), `verify accepted an edited wrapper: ${out(editedWrapper)}`);
  assert(main.run("install", "--apply").status === 0 && main.run("verify").status === 0, "install --apply did not rewrite its own edited wrapper");

  // A bad download for a newer pin leaves the installed tools, their records and the wrappers exactly as they were.
  const bumped = fixturePins(sha, { quint: "0.90.2", apalache: "0.70.3" });
  const bumpedFile = join(work, "pins-bumped.yaml");
  writeFileSync(bumpedFile, stringifyYaml(bumped));
  const tamperedMap = join(work, "serve-tampered-apalache.tsv");
  serve(tamperedMap, bumped, (name) => (name === "apalache.tgz" ? artefacts.tamperedApalache : good(name)));
  const cacheBefore = snapshot(main.cache);
  const binBefore = snapshot(main.bin);
  const tamperedApalacheLog = join(work, "unpack-tampered-apalache.log");
  const mismatch = runScript(["install", "--apply"], { ...main.env, CI_AGENT_SYNC_TOOLCHAINS_FILE: bumpedFile, CURL_FIXTURES: tamperedMap, UNPACK_LOG: tamperedApalacheLog });
  const tamperedSha = sha256(readFileSync(artefacts.tamperedApalache));
  assert(mismatch.status !== 0 && mismatch.stderr.includes(`checksum mismatch for apalache.tgz: expected sha256 ${sha.apalache}, got ${tamperedSha}`), `a tampered download was not refused by name and hash: ${out(mismatch)}`);
  assert(snapshot(main.cache) === cacheBefore && snapshot(main.bin) === binBefore, "a failed install changed the cache or the wrapper folder");
  neverUnpacked(tamperedApalacheLog, "apalache.tgz", main.base);

  // On a fresh machine a bad download leaves no cache and no wrapper folder behind.
  const fresh = sandbox({ CURL_FIXTURES: join(work, "serve-tampered-evaluator.tsv") });
  serve(fresh.env.CURL_FIXTURES, pins, (name) => (name.startsWith("quint_evaluator") ? artefacts.tamperedEvaluator : good(name)));
  const freshMismatch = fresh.run("install", "--apply");
  assert(freshMismatch.status !== 0 && freshMismatch.stderr.includes(`checksum mismatch for ${EVALUATOR_ASSETS[0]}: expected sha256 ${sha.evaluator}, got ${sha256(readFileSync(artefacts.tamperedEvaluator))}`), `a tampered evaluator was not refused: ${out(freshMismatch)}`);
  assert(!existsSync(fresh.cache) && !existsSync(fresh.bin), `a failed install left files behind:\n${snapshot(fresh.base)}`);
  neverUnpacked(fresh.unpackLog, EVALUATOR_ASSETS[0], fresh.base);

  // A download that matches its pin but holds a link is listed, never unpacked, and leaves nothing behind.
  const linkedPins = fixturePins({ ...sha, dafny: sha256(readFileSync(artefacts.linkedDafny)) });
  const linked = sandbox({ CI_AGENT_SYNC_TOOLCHAINS_FILE: join(work, "pins-linked-dafny.yaml"), CURL_FIXTURES: join(work, "serve-linked-dafny.tsv") });
  writeFileSync(linked.env.CI_AGENT_SYNC_TOOLCHAINS_FILE, stringifyYaml(linkedPins));
  serve(linked.env.CURL_FIXTURES, linkedPins, (name) => (name.endsWith(".zip") ? artefacts.linkedDafny : good(name)));
  const linkedRun = linked.run("install", "--tool", "dafny", "--apply");
  assert(linkedRun.status !== 0 && linkedRun.stderr.includes(`dafny-${V.dafny}-arm64-macos-13.zip holds a link or a special file, so it was not unpacked`), `a Dafny zip holding a link was not refused: ${out(linkedRun)}`);
  assert(!existsSync(linked.cache) && !existsSync(linked.bin), `a refused zip left files behind:\n${snapshot(linked.base)}`);
  const linkedCalls = readLog(linked.unpackLog);
  assert(linkedCalls.length > 0 && linkedCalls.every((line) => line.startsWith("unzip -Z")), `a Dafny zip holding a link was opened for more than a listing:\n${linkedCalls.join("\n")}`);

  // A wrapper this script did not write, or a link in a wrapper's place, is refused before anything is downloaded, and
  // replaced with --replace. The link itself is replaced; the folder it points to is left alone.
  const foreign = sandbox();
  mkdirSync(foreign.bin);
  writeScript(join(foreign.bin, "bombadil"), ['echo "someone else\'s bombadil"']);
  const elsewhere = join(foreign.base, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "keep.txt"), "not the script's\n");
  symlinkSync(elsewhere, join(foreign.bin, "dafny"));
  const foreignBefore = snapshot(foreign.bin);
  const elsewhereBefore = snapshot(elsewhere);
  const refused = foreign.run("install", "--apply");
  assert(refused.status !== 0 && refused.stderr.includes("bombadil exists but was not written by this script") && refused.stderr.includes("dafny exists but was not written by this script") && refused.stderr.includes("--replace"), `a foreign wrapper was not refused: ${out(refused)}`);
  assert(readLog(foreign.log).length === 0 && !existsSync(foreign.cache) && snapshot(foreign.bin) === foreignBefore, "a refused install downloaded or changed something");
  const refusedPlan = foreign.run("install");
  assert(refusedPlan.status !== 0 && refusedPlan.stdout.includes("refused without --replace"), `the plan did not show the refusal: ${out(refusedPlan)}`);
  const replaced = foreign.run("install", "--apply", "--replace");
  assert(replaced.status === 0 && readFileSync(join(foreign.bin, "bombadil"), "utf8").includes(MARKER), `--replace did not replace the foreign wrapper: ${out(replaced)}`);
  assert(!lstatSync(join(foreign.bin, "dafny")).isSymbolicLink() && readFileSync(join(foreign.bin, "dafny"), "utf8").includes(MARKER), "--replace did not replace the link with a wrapper");
  assert(snapshot(elsewhere) === elsewhereBefore, "--replace wrote into the folder a replaced link pointed to");
  assert(foreign.run("verify").status === 0, "verify failed after --replace");

  // A cache folder installed by hand is refused, kept as it was when the new download is bad, and swapped with --replace.
  const byHand = sandbox();
  const handDir = join(byHand.cache, "dafny", V.dafny);
  mkdirSync(join(handDir, "dafny"), { recursive: true });
  mkdirSync(join(handDir, "downloads"));
  writeScript(join(handDir, "dafny", "dafny"), ['echo "hand-installed dafny"']);
  writeFileSync(join(handDir, "downloads", "old.zip"), "kept by hand\n");
  const handBefore = snapshot(byHand.cache);
  const handRefused = byHand.run("install", "--tool", "dafny", "--apply");
  assert(handRefused.status !== 0 && handRefused.stderr.includes("without this script's install record"), `an unrecorded cache folder was not refused: ${out(handRefused)}`);
  assert(readLog(byHand.log).length === 0 && snapshot(byHand.cache) === handBefore, "a refused install touched the hand-installed folder");
  const badZipMap = join(work, "serve-tampered-dafny.tsv");
  serve(badZipMap, pins, (name) => (name.endsWith(".zip") ? artefacts.tamperedDafny : good(name)));
  const tamperedDafnyLog = join(work, "unpack-tampered-dafny.log");
  const badReplace = runScript(["install", "--tool", "dafny", "--apply", "--replace"], { ...byHand.env, CURL_FIXTURES: badZipMap, UNPACK_LOG: tamperedDafnyLog });
  assert(badReplace.status !== 0 && badReplace.stderr.includes(`checksum mismatch for dafny-${V.dafny}-arm64-macos-13.zip`), `a tampered Dafny zip was not refused: ${out(badReplace)}`);
  assert(snapshot(byHand.cache) === handBefore, "a failed --replace changed the hand-installed folder");
  neverUnpacked(tamperedDafnyLog, `dafny-${V.dafny}-arm64-macos-13.zip`, byHand.base);
  const handReplaced = byHand.run("install", "--tool", "dafny", "--apply", "--replace");
  assert(handReplaced.status === 0, `--replace did not replace the hand-installed folder: ${out(handReplaced)}`);
  assert(!existsSync(join(handDir, "downloads")) && existsSync(join(handDir, RECORD)) && readFileSync(join(handDir, "dafny", "dafny"), "utf8").includes(`${V.dafny}+fixture`), "the hand-installed folder was not swapped for the checked download");
  assert(readdirSync(join(byHand.cache, "dafny")).join(",") === V.dafny, `--replace left the old folder or a temp folder: ${readdirSync(join(byHand.cache, "dafny")).join(", ")}`);
  const handVerify = byHand.run("verify", "--tool", "dafny");
  assert(handVerify.status === 0 && readLog(byHand.log).length === 2, `verify --tool dafny failed after --replace: ${out(handVerify)}`);

  // A wrapper or cache folder that appears while the downloads run is refused like one that was there for the plan:
  // the run looks again after the downloads, before it changes anything, and changes nothing. The hook makes both while
  // Bombadil, the last asset, downloads.
  const race = sandbox();
  const raceDir = join(race.cache, "bombadil", V.bombadil);
  const hook = join(race.base, "hook.sh");
  writeScript(hook, [
    'case "$1" in */bombadil-aarch64-darwin) ;; *) exit 0 ;; esac',
    `mkdir -p '${race.bin}' '${raceDir}'`,
    `echo 'my own dafny launcher' > '${join(race.bin, "dafny")}'`,
    `echo precious > '${join(raceDir, "precious.txt")}'`,
  ]);
  const raced = runScript(["install", "--apply"], { ...race.env, CURL_HOOK: hook });
  assert(raced.status !== 0 && raced.stderr.includes(`${join(race.bin, "dafny")} exists but was not written by this script`) && raced.stderr.includes(`${raceDir} exists without this script's install record`) && raced.stderr.includes("--replace"), `a wrapper and a cache folder that appeared during the downloads were not refused: ${out(raced)}`);
  assert(readLog(race.log).length === 5, `the refused run did not get as far as the downloads: ${out(raced)}`);
  assert(snapshot(race.bin) === `dafny 644 ${sha256("my own dafny launcher\n")}`, `the refused run changed the wrapper folder:\n${snapshot(race.bin)}`);
  assert(snapshot(raceDir) === `precious.txt 644 ${sha256("precious\n")}`, `the refused run changed the folder that appeared:\n${snapshot(raceDir)}`);
  assert(snapshot(race.cache) === `bombadil/\nbombadil/${V.bombadil}/\nbombadil/${V.bombadil}/precious.txt 644 ${sha256("precious\n")}`, `the refused run installed something or left a temp folder or its lock:\n${snapshot(race.cache)}`);
  const raceReplaced = race.run("install", "--apply", "--replace");
  assert(raceReplaced.status === 0 && readFileSync(join(race.bin, "dafny"), "utf8").includes(MARKER) && !existsSync(join(raceDir, "precious.txt")), `--replace did not swap out what appeared during the downloads: ${out(raceReplaced)}`);
  assert(race.run("verify").status === 0, "verify failed after --replace swapped out what appeared during the downloads");

  // Something that appears at a destination after that last look, right before the rename or link that puts the new
  // install or wrapper there, is not moved into, overwritten or deleted. These mv and ln stand-ins make it just before
  // the real tool runs.
  const appearing = (name: string, path: string, make: string): string => {
    const dir = join(work, name);
    mkdirSync(dir);
    for (const tool of ["mv", "ln"]) {
      const real = commandPath(tool);
      assert(real && !real.includes("'"), `${tool} is not on PATH`);
      writeScript(join(dir, tool), ["for last; do :; done", `if [ "$last" = '${path}' ] && [ ! -e "$last" ] && [ ! -L "$last" ]; then ${make}; fi`, `exec '${real}' "$@"`]);
    }
    return dir;
  };
  const lateFolder = sandbox();
  const lateDir = join(lateFolder.cache, "bombadil", V.bombadil);
  const lateFolderShims = appearing("late-folder-shims", lateDir, 'mkdir "$last" && echo late > "$last/late.txt"');
  const lateFolderRun = runScript(["install", "--tool", "bombadil", "--apply"], { ...lateFolder.env, PATH: `${lateFolderShims}${delimiter}${lateFolder.env.PATH}` });
  assert(lateFolderRun.status !== 0 && lateFolderRun.stderr.includes(lateDir), `an install went ahead after a folder appeared at its destination: ${out(lateFolderRun)}`);
  assert(snapshot(lateFolder.cache) === `bombadil/\nbombadil/${V.bombadil}/\nbombadil/${V.bombadil}/late.txt 644 ${sha256("late\n")}`, `the new install was moved into or over a folder that appeared just before the rename:\n${snapshot(lateFolder.cache)}`);
  assert(!existsSync(join(lateFolder.bin, "bombadil")), "a wrapper was written for an install that did not happen");
  const lateWrapper = sandbox();
  const lateWrapperPath = join(lateWrapper.bin, "bombadil");
  const lateWrapperShims = appearing("late-wrapper-shims", lateWrapperPath, 'echo late > "$last"');
  const lateWrapperRun = runScript(["install", "--tool", "bombadil", "--apply"], { ...lateWrapper.env, PATH: `${lateWrapperShims}${delimiter}${lateWrapper.env.PATH}` });
  assert(lateWrapperRun.status !== 0 && lateWrapperRun.stderr.includes(lateWrapperPath), `a wrapper was written over a file that appeared just before it went into place: ${out(lateWrapperRun)}`);
  assert(snapshot(lateWrapper.bin) === `bombadil 644 ${sha256("late\n")}`, `the file that appeared in the wrapper's place was changed, or a temp file was left:\n${snapshot(lateWrapper.bin)}`);

  // verify checks a wrapper this script wrote even when the version folder it runs has lost its install record, and
  // does not run what is in that folder.
  const unrecorded = sandbox();
  const unrecordedDir = join(unrecorded.cache, "quint", V.quint);
  assert(unrecorded.run("install", "--tool", "quint", "--apply").status === 0, "install --tool quint failed");
  const substituteRan = join(unrecorded.base, "substitute-ran");
  writeScript(join(unrecordedDir, "bin", "quint"), [`touch '${substituteRan}'`, 'echo "SOMETHING ELSE RUNS HERE"']);
  rmSync(join(unrecordedDir, RECORD));
  const noRecord = unrecorded.run("verify");
  assert(noRecord.status !== 0 && noRecord.stdout.includes(`${unrecordedDir} has no install record`) && noRecord.stdout.includes(join(unrecorded.bin, "quint")) && noRecord.stdout.includes("--replace") && !noRecord.stdout.includes("ok: every installed toolchain"), `verify passed a wrapper of its own that runs a folder without an install record: ${out(noRecord)}`);
  assert(!existsSync(substituteRan), "verify ran a binary from a folder without an install record");
  rmSync(unrecordedDir, { recursive: true });
  const noFolder = unrecorded.run("verify");
  assert(noFolder.status !== 0 && noFolder.stdout.includes(`fail: quint ${V.quint} is not installed`) && noFolder.stdout.includes(join(unrecorded.bin, "quint")), `verify passed a wrapper of its own whose version folder is gone: ${out(noFolder)}`);

  // --tool installs only the tools named.
  const one = sandbox();
  const onlyBombadil = one.run("install", "--tool", "bombadil", "--apply");
  assert(onlyBombadil.status === 0 && readLog(one.log).length === 1 && readdirSync(one.bin).join(",") === "bombadil" && readdirSync(one.cache).filter((name) => !name.startsWith(".")).join(",") === "bombadil", `--tool bombadil installed more than Bombadil: ${out(onlyBombadil)}`);
  const unnamed = one.run("verify", "--tool", "quint");
  assert(unnamed.status !== 0 && unnamed.stdout.includes("was not installed by this script"), "verify --tool quint passed without a Quint install");

  // A wrapper of its own that lost its mode is named by verify and status, and install --apply rewrites it.
  chmodSync(join(one.bin, "bombadil"), 0o644);
  const lostMode = one.run("verify", "--tool", "bombadil");
  assert(lostMode.status !== 0 && lostMode.stdout.includes(`${join(one.bin, "bombadil")} is not mode 0755`), `verify did not name a wrapper that is not mode 0755: ${out(lostMode)}`);
  assert(one.run("status", "--tool", "bombadil").stdout.includes("is not mode 0755"), "status did not name a wrapper that is not mode 0755");
  const modeFixed = one.run("install", "--tool", "bombadil", "--apply");
  assert(modeFixed.status === 0 && modeFixed.stdout.includes(`rewrite the wrapper ${join(one.bin, "bombadil")}`) && (statSync(join(one.bin, "bombadil")).mode & 0o777) === 0o755, `install --apply kept a wrapper that is not mode 0755: ${out(modeFixed)}`);
  assert(one.run("verify", "--tool", "bombadil").status === 0 && readLog(one.log).length === 1, "verify failed after install --apply rewrote the wrapper, or the rewrite downloaded again");

  // A run stopped between moving the old folder aside and moving the new one in puts the old folder back. The mv
  // stand-in sends the script SIGTERM right after the first of those two renames.
  appendFileSync(join(one.cache, "bombadil", V.bombadil, "bin", "bombadil"), "# changed\n");
  const stopShims = join(work, "stop-shims");
  mkdirSync(stopShims);
  writeScript(join(stopShims, "mv"), ['/bin/mv "$@" || exit $?', 'for last; do :; done', 'case "$last" in */previous) kill -TERM "$PPID" ;; esac']);
  const beforeStop = snapshot(one.cache);
  const stopped = runScript(["install", "--tool", "bombadil", "--apply"], { ...one.env, PATH: `${stopShims}${delimiter}${one.env.PATH}` });
  assert(stopped.status === 130, `the stopped install did not exit 130: ${stopped.status} ${out(stopped)}`);
  assert(snapshot(one.cache) === beforeStop, `a stopped install did not put the previous folder back:\n${snapshot(one.cache)}`);
  assert(one.run("install", "--tool", "bombadil", "--apply").status === 0 && one.run("verify", "--tool", "bombadil").status === 0, "install --apply did not repair the install after a stopped run");

  // A platform without an asset skips that tool and names the other channel the pins list.
  const intel = sandbox({ CI_AGENT_SYNC_PLATFORM: "darwin-x64" });
  const intelPlan = intel.run("install");
  assert(intelPlan.status === 0 && intelPlan.stdout.includes(`bombadil ${V.bombadil}: skipped`) && intelPlan.stdout.includes(`npm install --save-dev --save-exact @antithesishq/bombadil@${V.bombadil}`) && intelPlan.stdout.includes("quint-macos-amd64"), `darwin-x64 did not skip Bombadil with its channel: ${out(intelPlan)}`);
  const intelOnly = intel.run("install", "--tool", "bombadil", "--apply");
  assert(intelOnly.status !== 0 && intelOnly.stderr.includes("nothing to install on darwin-x64") && readLog(intel.log).length === 0, `installing only a skipped tool did not fail: ${out(intelOnly)}`);
  const arm = sandbox({ CI_AGENT_SYNC_PLATFORM: "linux-arm64" });
  const armPlan = arm.run("install");
  assert(armPlan.status === 0 && armPlan.stdout.includes(`dafny ${V.dafny}: skipped`) && armPlan.stdout.includes(`dotnet tool install dafny --version ${V.dafny}`) && armPlan.stdout.includes("quint-linux-arm64") && armPlan.stdout.includes("bombadil-aarch64-linux"), `linux-arm64 did not skip Dafny with its channel: ${out(armPlan)}`);

  // Read-only commands take no --apply, and arguments are checked.
  assert(main.run("verify", "--apply").status !== 0 && main.run("status", "--replace").status !== 0, "a read-only command accepted --apply or --replace");
  assert(main.run("install", "--tool", "storybook").status !== 0, "--tool accepted a tool the script does not install");

  removalChecks(work, sandbox());
}

/**
 * The removal lines in docs/verification.md, run as written from bash and zsh, and with dash as their sh: they delete
 * this script's wrappers and recorded version folders, and leave a wrapper someone else wrote, a version folder
 * unpacked by hand, and a tool that was never installed (Bombadil here) alone.
 */
function removalChecks(work: string, box: { base: string; cache: string; bin: string; run: (...args: string[]) => { status: number | null; stdout: string; stderr: string } }): void {
  const docs = readFileSync(join(ROOT, "docs", "verification.md"), "utf8");
  const lines = /To remove everything the script installed[\s\S]*?```sh\n([\s\S]*?)```/u.exec(docs)?.[1];
  assert(lines, "docs/verification.md has no sh block after \"To remove everything the script installed\"");
  const installed = box.run("install", "--tool", "quint", "--tool", "dafny", "--apply");
  assert(installed.status === 0, `install --tool quint --tool dafny failed: ${out(installed)}`);
  writeScript(join(box.bin, "bombadil"), ['echo "my own bombadil"']);
  mkdirSync(join(box.cache, "dafny", "4.11.0", "dafny"), { recursive: true });
  writeFileSync(join(box.cache, "dafny", "4.11.0", "dafny", "dafny"), "unpacked by hand\n");
  const own = readFileSync(join(box.bin, "bombadil"), "utf8");
  const byHand = ["dafny/", "dafny/4.11.0/", ...snapshot(join(box.cache, "dafny", "4.11.0")).split("\n").map((line) => `dafny/4.11.0/${line}`)].join("\n");
  const dash = commandPath("dash");
  const zsh = commandPath("zsh");
  const runs: Array<[string, string, string | undefined]> = [["bash", commandPath("bash") ?? "bash", undefined]];
  if (zsh) runs.push(["zsh", zsh, undefined]);
  if (dash) runs.push(["bash, with dash as sh", commandPath("bash") ?? "bash", dash]);
  for (const [index, [label, shell, sh]] of runs.entries()) {
    const copy = join(work, `removal-${index}`);
    mkdirSync(copy);
    cpSync(box.cache, join(copy, "cache"), { recursive: true });
    cpSync(box.bin, join(copy, "bin"), { recursive: true });
    let path = "/usr/bin:/bin";
    if (sh) {
      mkdirSync(join(copy, "shims"));
      symlinkSync(sh, join(copy, "shims", "sh"));
      path = `${join(copy, "shims")}:${path}`;
    }
    const removed = spawnSync(shell, ["-c", lines], { env: { HOME: join(copy, "home"), PATH: path, CI_AGENT_SYNC_TOOLCHAINS: join(copy, "cache"), CI_AGENT_SYNC_BIN_DIR: join(copy, "bin") }, encoding: "utf8", timeout: 30_000 });
    assert(removed.status === 0, `the removal lines failed from ${label}: ${out(removed)}`);
    assert(readdirSync(join(copy, "bin")).join(",") === "bombadil" && readFileSync(join(copy, "bin", "bombadil"), "utf8") === own, `from ${label}, the removal lines did not delete just this script's wrappers:\n${snapshot(join(copy, "bin"))}`);
    assert(snapshot(join(copy, "cache")) === byHand, `from ${label}, the removal lines did not delete just this script's version folders:\n${snapshot(join(copy, "cache"))}`);
  }
}
