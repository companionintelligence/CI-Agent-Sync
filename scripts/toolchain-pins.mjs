#!/usr/bin/env node
// The pins that scripts/setup-toolchains.sh installs, read from integrations/verification/toolchains.yaml, the single
// source of truth. CI_AGENT_SYNC_TOOLCHAINS_FILE names another file (the tests use it; so can a pin bump on trial).
//
//   node scripts/toolchain-pins.mjs assets                      the release assets to install on this platform
//   node scripts/toolchain-pins.mjs pin <id>                    the pinned version of a toolchain
//   node scripts/toolchain-pins.mjs npm <id>                    for an npm-only toolchain: the pin, the version in this
//                                                               checkout's node_modules and package.json's range
//   node scripts/toolchain-pins.mjs version <id> <executable>   the version <executable> reports, read with the
//                                                               toolchain's probe (args, stream, pattern) within 10 s
//
// `assets` prints "# platform=<platform> pins=<file>", then one tab-separated line per artefact: tool id, version, kind
// (binary, zip or tgz), asset name, download URL, sha256, destination inside the tool's version folder ("." is the
// folder itself), the file the install must provide there, and a label such as "Apalache 0.62.4". A tool's own asset
// comes first, then its components. A tool with no asset for the platform prints one line of kind "skip" whose last
// field says so and names the other install channel the YAML lists, with its note. The platform is darwin-arm64,
// darwin-x64, linux-x64 or linux-arm64: Node's process.platform and process.arch, unless CI_AGENT_SYNC_PLATFORM sets it.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PINS_FILE = resolve(process.env.CI_AGENT_SYNC_TOOLCHAINS_FILE || join(ROOT, "integrations", "verification", "toolchains.yaml"));
const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"];
const TOOLS = ["quint", "dafny", "bombadil"];
const PROBE_TIMEOUT_MS = 10_000;
const EXACT = /^\d+\.\d+\.\d+$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const ASSET_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/u;
const RELEASE_TAG_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/tag\/([A-Za-z0-9_.][A-Za-z0-9_./-]*)$/u;
const RELEASE_ASSET_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/download\/([A-Za-z0-9_.][A-Za-z0-9_./-]*)\/([^/]+)$/u;

// The asset each project publishes for each platform, by the names in the YAML's sha256 maps. "{version}" is the
// pinned version and "*" a build label, such as the 13 in Dafny's macos-13. No match means no asset: the tool is skipped.
const TOOL_ASSETS = {
  quint: { "darwin-arm64": "quint-macos-arm64", "darwin-x64": "quint-macos-amd64", "linux-x64": "quint-linux-amd64", "linux-arm64": "quint-linux-arm64" },
  dafny: { "darwin-arm64": "dafny-{version}-arm64-macos-*.zip", "darwin-x64": "dafny-{version}-x64-macos-*.zip", "linux-x64": "dafny-{version}-x64-ubuntu-*.zip", "linux-arm64": "dafny-{version}-arm64-ubuntu-*.zip" },
  bombadil: { "darwin-arm64": "bombadil-aarch64-darwin", "darwin-x64": "bombadil-x86_64-darwin", "linux-x64": "bombadil-x86_64-linux", "linux-arm64": "bombadil-aarch64-linux" },
};

// Where a tool's own asset goes in its version folder, and the file its wrapper runs. Dafny's zip holds a dafny/ folder.
const TOOL_LAYOUT = {
  quint: { kind: "binary", dest: "bin/quint", entry: "bin/quint" },
  dafny: { kind: "zip", dest: ".", entry: "dafny/dafny" },
  bombadil: { kind: "binary", dest: "bin/bombadil", entry: "bin/bombadil" },
};

// Quint's components are unpacked into QUINT_HOME (Quint's version folder) at the location the YAML gives, so Quint
// finds them there instead of downloading them unchecked on first use. `entry` is relative to that location.
const COMPONENTS = {
  quint: {
    Apalache: { kind: "tgz", entry: "apalache/bin/apalache-mc" },
    "Quint Rust evaluator": {
      kind: "tgz",
      entry: "quint_evaluator",
      assets: { "darwin-arm64": "quint_evaluator-aarch64-apple-darwin.tar.gz", "darwin-x64": "quint_evaluator-x86_64-apple-darwin.tar.gz", "linux-x64": "quint_evaluator-x86_64-unknown-linux-gnu.tar.gz", "linux-arm64": "quint_evaluator-aarch64-unknown-linux-gnu.tar.gz" },
    },
  },
};

function fail(message) {
  console.error(`toolchain-pins: ${message}`);
  process.exit(1);
}

/** A path for messages: relative to the checkout when inside it, otherwise with the home folder as ~. */
function shown(path) {
  const inside = relative(ROOT, path);
  if (inside && !inside.startsWith("..") && !inside.startsWith(sep)) return inside.split(sep).join("/");
  const home = homedir();
  return home && path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
}

const oneLine = (value) => String(value ?? "").replace(/\s+/gu, " ").trim();
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

async function readPins() {
  let parse;
  try {
    ({ parse } = await import("yaml"));
  } catch {
    fail(`the yaml package is missing: run npm ci first in ${ROOT}`);
  }
  let text;
  try {
    text = readFileSync(PINS_FILE, "utf8");
  } catch (error) {
    fail(`cannot read ${shown(PINS_FILE)}: ${error.code ?? error.message}`);
  }
  let data;
  try {
    data = parse(text);
  } catch (error) {
    fail(`${shown(PINS_FILE)} is not valid YAML: ${oneLine(error.message)}`);
  }
  if (!data || !Array.isArray(data.toolchains)) fail(`${shown(PINS_FILE)} has no toolchains list`);
  return data;
}

function toolchain(pins, id) {
  const entry = pins.toolchains.find((item) => item && item.id === id);
  if (!entry) fail(`${shown(PINS_FILE)} has no toolchain "${id}"`);
  if (typeof entry.version !== "string" || !EXACT.test(entry.version)) fail(`${id}: version must be an exact version such as "1.2.3"`);
  return entry;
}

function platform() {
  const value = process.env.CI_AGENT_SYNC_PLATFORM || `${process.platform}-${process.arch}`;
  if (!PLATFORMS.includes(value)) fail(`unsupported platform ${value}; the toolchains install on ${PLATFORMS.join(", ")}`);
  return value;
}

/** A release tag must name the pinned version, so a floating tag such as `latest` or a half-done pin bump is refused. */
function checkTag(label, tag, version) {
  if (/(^|\/)latest$/u.test(tag)) fail(`${label}: "${tag}" is a floating tag; pin a release tag`);
  if (!new RegExp(`(^|[/v])${escapeRegExp(version)}$`, "u").test(tag)) fail(`${label}: the release tag "${tag}" does not name version ${version}`);
}

function checkSha(label, asset, sha) {
  if (!ASSET_NAME.test(asset)) fail(`${label}: "${asset}" is not a plain file name`);
  if (typeof sha !== "string" || !SHA256.test(sha)) fail(`${label}: the sha256 of ${asset} must be 64 lowercase hex digits`);
  return sha;
}

function kindOf(asset) {
  if (asset.endsWith(".zip")) return "zip";
  if (asset.endsWith(".tar.gz") || asset.endsWith(".tgz")) return "tgz";
  return "binary";
}

/** The one key of `map` that the platform's name template matches, or undefined. */
function pickAsset(map, template, version, label) {
  const pattern = new RegExp(`^${template.split("*").map((part) => escapeRegExp(part.replaceAll("{version}", version))).join("[0-9][0-9.]*")}$`, "u");
  const names = Object.keys(map).filter((name) => pattern.test(name));
  if (names.length > 1) fail(`${label}: ${names.join(", ")} all match ${template}; narrow the platform map in scripts/toolchain-pins.mjs`);
  return names[0];
}

/**
 * Why a tool is skipped on this platform, with the first install channel the pins give besides the GitHub release and
 * its note, which may say that channel does not cover the platform either.
 */
function noAsset(entry, name, where) {
  const missing = `no ${name} release asset for ${where} in ${shown(PINS_FILE)}`;
  const channel = (Array.isArray(entry.install) ? entry.install : []).find((item) => item && item.channel !== "github-release");
  if (!channel) return `${missing}, which lists no other install channel`;
  const how = channel.command ?? channel.url ?? channel.package;
  return `${missing}, which also lists the ${channel.channel} channel${how ? `: ${oneLine(how)}` : ""}${channel.note ? ` (${oneLine(channel.note)})` : ""}`;
}

function skipLine(id, version, reason) {
  return [id, version, "skip", "-", "-", "-", "-", "-", oneLine(reason)].join("\t");
}

function assetLines(pins, id, where) {
  const entry = toolchain(pins, id);
  const version = entry.version;
  const name = oneLine(entry.name || id);
  const release = (Array.isArray(entry.install) ? entry.install : []).find((item) => item && item.channel === "github-release");
  if (!release) fail(`${id}: no github-release install channel`);
  const tagged = RELEASE_TAG_URL.exec(String(release.url ?? ""));
  if (!tagged) fail(`${id}: the github-release url must be https://github.com/<owner>/<repo>/releases/tag/<tag>`);
  checkTag(id, tagged[1], version);
  if (!release.sha256 || typeof release.sha256 !== "object") fail(`${id}: the github-release channel has no sha256 map`);
  const layout = TOOL_LAYOUT[id];
  const asset = pickAsset(release.sha256, TOOL_ASSETS[id][where], version, id);
  if (asset === undefined) return [skipLine(id, version, noAsset(entry, name, where))];
  if (kindOf(asset) !== layout.kind) fail(`${id}: ${asset} is not a ${layout.kind}`);
  // GitHub serves a release asset at /releases/download/<tag>/<asset>, also when the tag holds a slash.
  const download = (base, file) => `${base.replace("/releases/tag/", "/releases/download/")}/${file}`;
  const lines = [[id, version, layout.kind, asset, download(release.url, asset), checkSha(id, asset, release.sha256[asset]), layout.dest, layout.entry, `${name} ${version}`]];
  for (const component of Array.isArray(entry.components) ? entry.components : []) {
    const label = `${id} component ${oneLine(component?.name)}`;
    const known = COMPONENTS[id]?.[component?.name];
    if (!known) fail(`${label}: scripts/toolchain-pins.mjs does not know how to install it`);
    if (typeof component.version !== "string" || !EXACT.test(component.version)) fail(`${label}: version must be an exact version`);
    const location = /^\$QUINT_HOME\/([A-Za-z0-9_][A-Za-z0-9._-]*)$/u.exec(String(component.location ?? ""));
    if (!location) fail(`${label}: location must be $QUINT_HOME/<folder>`);
    if (!location[1].endsWith(component.version)) fail(`${label}: the location ${component.location} does not name version ${component.version}`);
    let file;
    let url;
    let sha;
    if (typeof component.sha256 === "string") {
      const direct = RELEASE_ASSET_URL.exec(String(component.url ?? ""));
      if (!direct) fail(`${label}: the url must be https://github.com/<owner>/<repo>/releases/download/<tag>/<asset>`);
      checkTag(label, direct[1], component.version);
      [file, url, sha] = [direct[2], component.url, checkSha(label, direct[2], component.sha256)];
    } else if (component.sha256 && typeof component.sha256 === "object" && known.assets) {
      const componentTag = RELEASE_TAG_URL.exec(String(component.url ?? ""));
      if (!componentTag) fail(`${label}: the url must be https://github.com/<owner>/<repo>/releases/tag/<tag>`);
      checkTag(label, componentTag[1], component.version);
      file = Object.hasOwn(component.sha256, known.assets[where]) ? known.assets[where] : undefined;
      // Without this component Quint would fetch it unchecked on first use, so the whole tool is skipped instead.
      if (file === undefined) return [skipLine(id, version, noAsset(entry, oneLine(component.name), where))];
      [url, sha] = [download(component.url, file), checkSha(label, file, component.sha256[file])];
    } else {
      fail(`${label}: needs a sha256 (one value for a direct url, or a map by asset name for a release url)`);
    }
    if (kindOf(file) !== known.kind) fail(`${label}: ${file} is not a ${known.kind}`);
    lines.push([id, version, known.kind, file, url, sha, location[1], `${location[1]}/${known.entry}`, `${oneLine(component.name)} ${component.version}`]);
  }
  return lines.map((fields) => fields.join("\t"));
}

function probeVersion(entry, executable) {
  const probe = entry.probe;
  if (!probe || typeof probe.pattern !== "string" || !Array.isArray(probe.args)) fail(`${entry.id}: no command probe in ${shown(PINS_FILE)}`);
  const env = { ...process.env };
  for (const variable of Array.isArray(entry.environment) ? entry.environment : []) {
    if (variable && typeof variable.name === "string" && variable.value !== undefined) env[variable.name] = String(variable.value);
  }
  const result = spawnSync(executable, probe.args.map(String), { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"], timeout: PROBE_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 });
  if (result.error?.code === "ETIMEDOUT") fail(`${shown(executable)} ${probe.args.join(" ")} gave no answer within ${PROBE_TIMEOUT_MS / 1000} s`);
  if (result.error) fail(`could not run ${shown(executable)}: ${result.error.code ?? result.error.message}`);
  const streams = probe.stream === "stdout" ? [result.stdout] : probe.stream === "stderr" ? [result.stderr] : [result.stdout, result.stderr];
  const expression = new RegExp(probe.pattern, "mu");
  const version = streams.map((text) => expression.exec(text ?? "")?.[1]).find(Boolean);
  if (!version) {
    const said = oneLine(`${result.stdout ?? ""} ${result.stderr ?? ""}`).slice(0, 120);
    fail(`${shown(executable)} printed no version${result.status ? ` (exit ${result.status})` : ""}${said ? `: ${said}` : ""}`);
  }
  console.log(version);
}

function npmStatus(entry) {
  const name = entry.probe?.package;
  if (typeof name !== "string") fail(`${entry.id} is not an npm package toolchain`);
  const manifest = join(ROOT, "node_modules", ...name.split("/"), "package.json");
  let installed = "-";
  if (existsSync(manifest)) {
    try {
      installed = String(JSON.parse(readFileSync(manifest, "utf8")).version || "-");
    } catch {
      installed = "unreadable";
    }
  }
  let declared = "-";
  try {
    const own = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    declared = String(own.devDependencies?.[name] ?? own.dependencies?.[name] ?? "-");
  } catch {
    declared = "unreadable";
  }
  console.log([entry.version, installed, declared].join("\t"));
}

const [command, ...args] = process.argv.slice(2);
if (command === "assets" && args.length === 0) {
  const where = platform();
  const pins = await readPins();
  const lines = [`# platform=${where} pins=${shown(PINS_FILE)}`, ...TOOLS.flatMap((id) => assetLines(pins, id, where))];
  process.stdout.write(`${lines.join("\n")}\n`);
} else if (command === "pin" && args.length === 1) {
  console.log(toolchain(await readPins(), args[0]).version);
} else if (command === "npm" && args.length === 1) {
  npmStatus(toolchain(await readPins(), args[0]));
} else if (command === "version" && args.length === 2) {
  probeVersion(toolchain(await readPins(), args[0]), args[1]);
} else {
  console.error("usage: node scripts/toolchain-pins.mjs assets | pin <id> | npm <id> | version <id> <executable>");
  process.exit(2);
}
