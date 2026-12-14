#!/usr/bin/env node
// Installs one reviewed upstream skill pack from integrations/skills.yaml (upstream_skill_packs) at its pinned
// commit: it fetches that commit, copies only the folders the pack lists, applies the pack's edits (exact-match replacements, front-matter keys
// stripped, caches removed, local notes appended), writes PROVENANCE.md into each skill, and never runs anything
// from the pack. It refuses a pack whose listed folders hold a link or a submodule, and refuses to overwrite a
// skill folder it did not install, so hand-hardened copies stay put.
//
//   node scripts/install-skill-pack.mjs <pack-id> [--agent claude] [--dest <dir>] [--dry-run] [--replace]
//
// --agent picks the pack's target folder for that harness (default claude); --dest overrides it. --replace updates
// skills this script installed earlier from the same pack. --dry-run prints the plan and writes nothing.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { applyTextEdits } from "./skill-pack-edits.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MARKER = "Installed by CI-Agent-Sync scripts/install-skill-pack.mjs";

function usage(message) {
  if (message) console.error(message);
  console.error("usage: node scripts/install-skill-pack.mjs <pack-id> [--agent claude] [--dest <dir>] [--dry-run] [--replace]");
  process.exit(2);
}

const args = process.argv.slice(2);
const packId = args.find((a) => !a.startsWith("--") && args[args.indexOf(a) - 1] !== "--agent" && args[args.indexOf(a) - 1] !== "--dest");
const flag = (name) => args.includes(name);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
if (!packId) usage("name a pack id from integrations/skills.yaml upstream_skill_packs");
const agent = option("--agent") || "claude";
const dryRun = flag("--dry-run");
const replace = flag("--replace");

const config = YAML.parse(readFileSync(join(ROOT, "integrations", "skills.yaml"), "utf8"));
const pack = (config.upstream_skill_packs || []).find((p) => p.id === packId);
if (!pack) usage(`no upstream skill pack "${packId}" in integrations/skills.yaml`);
if (!/^[0-9a-f]{40}$/.test(String(pack.pinned_commit || ""))) usage(`${packId}: pinned_commit must be a full 40-character SHA`);
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(pack.repository || ""))) usage(`${packId}: repository must be owner/name`);

const expandHome = (p) => (p.startsWith("~/") || p === "~" ? join(homedir(), p.slice(2)) : p);
const target = option("--dest") || (pack.targets && pack.targets[agent]);
if (!target) usage(`${packId} declares no target folder for ${agent}; pass --dest`);
const dest = resolve(expandHome(target));

const include = (pack.include || []).map((item) => (typeof item === "string" ? { path: item } : item));
if (include.length === 0) usage(`${packId} lists no skills to install`);
for (const item of include) {
  if (!/^(?:[A-Za-z0-9_.-]+\/)*skills\/[A-Za-z0-9_./-]+$/.test(item.path) || item.path.includes("..")) usage(`${packId}: bad include path ${item.path}`);
}
const strip = new Set((pack.edits && pack.edits.strip_front_matter) || []);
const removeNames = new Set(((pack.edits && pack.edits.remove) || []).filter((r) => !r.includes("*")));
const removeSuffixes = ((pack.edits && pack.edits.remove) || []).filter((r) => r.startsWith("*.")).map((r) => r.slice(1));

console.log(`${pack.id} @ ${pack.pinned_commit.slice(0, 12)} from github.com/${pack.repository}`);
console.log(`target ${dest} (${agent}); ${include.length} skills${dryRun ? "; dry run, nothing is written" : ""}`);

// Fetch exactly the pinned commit (one commit, no history), then check out only the listed paths.
const work = mkdtempSync(join(tmpdir(), "skill-pack-"));
const git = (...gitArgs) => execFileSync("git", ["-C", work, ...gitArgs], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
try {
  git("init", "-q");
  git("remote", "add", "origin", `https://github.com/${pack.repository}.git`);
  git("-c", "protocol.version=2", "fetch", "-q", "--depth", "1", "origin", pack.pinned_commit);
  const fetched = git("rev-parse", "FETCH_HEAD").trim();
  if (fetched !== pack.pinned_commit) throw new Error(`fetched ${fetched}, expected ${pack.pinned_commit}`);
  // The listed folders hold plain files only. Anything else stops the run before a file is read or copied.
  const other = git("ls-tree", "-r", "-z", "--full-tree", "FETCH_HEAD", "--", ...include.map((i) => i.path))
    .split("\0")
    .filter((line) => line !== "" && !/^100(?:644|755) /.test(line))
    .map((line) => JSON.stringify(line.slice(line.indexOf("\t") + 1)));
  if (other.length > 0) throw new Error(`${pack.id}: ${other.join(", ")} is a link or a submodule at this commit; nothing was installed`);
  git("-c", "core.autocrlf=false", "checkout", "-q", "FETCH_HEAD", "--", ...include.map((i) => i.path));

  const installed = [];
  for (const item of include) {
    const source = join(work, item.path);
    const name = item.name || basename(item.path);
    const skillFile = join(source, "SKILL.md");
    if (!existsSync(skillFile)) throw new Error(`${item.path} has no SKILL.md at this commit`);
    const declared = /^name:\s*["']?([^"'\r\n]+)/m.exec(readFileSync(skillFile, "utf8"));
    if (!declared || declared[1].trim() !== name) throw new Error(`${item.path}: SKILL.md names "${declared && declared[1]}", expected "${name}"`);

    const to = join(dest, name);
    if (existsSync(to)) {
      const provenance = join(to, "PROVENANCE.md");
      const ours = existsSync(provenance) && readFileSync(provenance, "utf8").includes(MARKER) && readFileSync(provenance, "utf8").includes(`pack: ${pack.id}`);
      if (!ours) {
        console.log(`  skip ${name}: ${to} exists and was not installed from this pack (left untouched)`);
        continue;
      }
      if (readFileSync(provenance, "utf8").includes(pack.pinned_commit) && !replace) {
        console.log(`  keep ${name}: already at this commit`);
        continue;
      }
      if (!replace) {
        console.log(`  skip ${name}: installed from an older pin; rerun with --replace after reviewing the upstream diff`);
        continue;
      }
    }
    applyTextEdits(readFileSync(skillFile, "utf8"), pack.edits || {}, `${item.path}/SKILL.md`);
    console.log(`  ${existsSync(to) ? "update" : "add"} ${name}${item.note ? " (with a local note)" : ""}`);
    if (dryRun) continue;

    if (existsSync(to)) rmSync(to, { recursive: true, force: true });
    mkdirSync(dirname(to), { recursive: true });
    cpSync(source, to, { recursive: true });
    removeMatching(to);
    let edits;
    try {
      edits = editSkill(join(to, "SKILL.md"), item.note);
    } catch (error) {
      rmSync(to, { recursive: true, force: true });
      throw error;
    }
    writeFileSync(join(to, "PROVENANCE.md"), provenanceText(item, edits));
    installed.push(name);
  }
  if (!dryRun) console.log(`installed ${installed.length} skills into ${dest}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}

function removeMatching(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (removeNames.has(entry) || removeSuffixes.some((s) => entry.endsWith(s))) {
      rmSync(path, { recursive: true, force: true });
      continue;
    }
    if (lstatSync(path).isDirectory()) removeMatching(path);
  }
}

// Removes the listed top-level front-matter keys (with their continuation lines) and appends the pack's note.
function editSkill(file, note) {
  const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  const edits = [];
  let out = text;
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (match) {
    const kept = [];
    let dropping = false;
    for (const line of match[1].split("\n")) {
      const key = /^([A-Za-z0-9_-]+):/.exec(line);
      if (key) {
        dropping = strip.has(key[1]);
        if (dropping) edits.push(`removed front-matter key ${key[1]}`);
      }
      if (!dropping) kept.push(line);
    }
    out = `---\n${kept.join("\n")}\n---\n` + text.slice(match[0].length);
  }
  const applied = applyTextEdits(out, pack.edits || {}, file);
  out = applied.text;
  edits.push(...applied.applied);
  if (note) {
    out = out.replace(/\s*$/, "\n") + `\n## Local notes (CI-Agent-Sync)\n\n${note.trim()}\n`;
    edits.push("appended a local note");
  }
  writeFileSync(file, out);
  return edits;
}

function provenanceText(item, edits) {
  return [
    "# Provenance",
    "",
    MARKER + ".",
    "",
    `- pack: ${pack.id}`,
    `- source: https://github.com/${pack.repository}/tree/${pack.pinned_commit}/${item.path}`,
    `- commit: ${pack.pinned_commit}`,
    `- reviewed: ${pack.reviewed || "see integrations/skills.yaml"}`,
    `- edits: ${edits.length ? edits.join("; ") : "none"}${removeNames.size || removeSuffixes.length ? "; caches removed (" + [...removeNames, ...removeSuffixes.map((s) => "*" + s)].join(", ") + ")" : ""}`,
    "",
    "Licence: see this folder's LICENSE and SOURCE.md files where present, else the pack repository's LICENSE.",
    "Update by moving the pin in integrations/skills.yaml after reading the upstream diff, then rerun with --replace.",
    "",
  ].join("\n");
}
