// Managed files: the manifest that lets `skills upgrade` and `ci init` replace only what CI
// Agent Sync wrote and nobody has edited since. Every check runs in a fresh temporary folder.

import "./run-state.test.ts";
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { CI_WORKFLOW, applyCiInit, planCiInit } from "./ci-init.ts";
import { ROOT, commandPath, runCommand } from "./core.ts";
import { LINK_RECORD_FILE, readLinkRecord } from "./link-record.ts";
import { MANIFEST_FILE, applyManaged, diffManaged, emptyManifest, planManaged, readManifest, renderManifest, resolveInRepo, sha256Text, unifiedDiff, writeManifest, type BlockTarget, type FileTarget, type Manifest } from "./managed-files.ts";
import { GUARDRAILS, IMPORTS_BEGIN, LINKS_BEGIN, LINKS_END, applyLinks, firstPartySkillIds, planLinks, selectionProblem } from "./skill-links.ts";
import { applyUpgrade, planUpgrade } from "./skills-upgrade.ts";
import { setupStatus } from "./repo-status.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const HINT = { hint: (path: string) => `show ${path}` };
const fileTarget = (content: string, version = 1): FileTarget => ({ kind: "file", path: "conf/settings.txt", template: "sample", version, content });
const blockTarget = (body: string, version = 1): BlockTarget => ({
  kind: "block",
  path: "notes.txt",
  block: "sample:block",
  begin: "# sample:begin",
  end: "# sample:end",
  template: "sample-block",
  version,
  content: `# sample:begin\n${body}\n# sample:end`,
});

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** Plan one target and apply it, against one manifest. */
function run(repo: string, target: FileTarget | BlockTarget, manifest: Manifest) {
  const [planned] = planManaged(repo, [target], manifest, HINT);
  const [applied] = applyManaged(repo, [planned], manifest);
  return { planned, applied };
}

function fileChecks(repo: string): void {
  const path = join(repo, "conf", "settings.txt");
  const manifest = emptyManifest();
  // A function, so each read sees the record as it is now.
  const recorded = (from: Manifest = manifest) => from.managed["conf/settings.txt"];

  let step = run(repo, fileTarget("one\n"), manifest);
  assert(step.planned.status === "create" && readFileSync(path, "utf8") === "one\n", "an absent managed file was not created");
  assert(recorded()?.sha256 === sha256Text("one\n") && recorded().version === 1, "a created file was not recorded with the sha256 of what was written");
  step = run(repo, fileTarget("one\n"), manifest);
  assert(step.planned.status === "present" && !step.planned.record, "an unchanged managed file was not reported present");

  // Unedited since it was written: a newer template replaces it.
  step = run(repo, fileTarget("two\n", 2), manifest);
  assert(step.planned.status === "upgrade" && step.applied.status === "upgrade" && readFileSync(path, "utf8") === "two\n", "an unedited managed file was not upgraded");
  assert(recorded().version === 2 && recorded().sha256 === sha256Text("two\n"), "an upgrade was not recorded");

  // Edited: kept, never overwritten, and the record stays as it was.
  writeFileSync(path, "two\nmine\n");
  step = run(repo, fileTarget("three\n", 3), manifest);
  assert(step.planned.status === "kept" && step.planned.detail.includes("edited since") && step.planned.detail.includes("show conf/settings.txt"), `an edited file was not kept with a hint: ${step.planned.detail}`);
  assert(readFileSync(path, "utf8") === "two\nmine\n" && recorded().version === 2, "an edited managed file was overwritten or re-recorded");
  assert(diffManaged(repo, fileTarget("three\n", 3)).includes("-mine") && diffManaged(repo, fileTarget("three\n", 3)).includes("+three"), "the diff does not show the local edit against the template");

  // Never recorded: an existing file that differs is kept; one that matches is adopted.
  const fresh = emptyManifest();
  step = run(repo, fileTarget("three\n", 3), fresh);
  assert(step.planned.status === "kept" && step.planned.detail.includes("not recorded") && readFileSync(path, "utf8") === "two\nmine\n", "a file CI Agent Sync never recorded was replaced");
  writeFileSync(path, "three\n");
  step = run(repo, fileTarget("three\n", 3), fresh);
  assert(step.planned.status === "present" && step.planned.record && recorded(fresh)?.version === 3, "a matching unrecorded file was not adopted");

  // A file edited between the plan and the apply is kept too.
  const [late] = planManaged(repo, [fileTarget("four\n", 4)], fresh, HINT);
  assert(late.status === "upgrade", "the late-edit fixture is not an upgrade");
  writeFileSync(path, "edited meanwhile\n");
  const [lateApplied] = applyManaged(repo, [late], fresh);
  assert(lateApplied.status === "kept" && readFileSync(path, "utf8") === "edited meanwhile\n" && recorded(fresh).version === 3, "an edit made after the plan was overwritten");

  // Paths: never through a symlink, never out of the repository.
  const outside = tempDir("managed-outside-");
  try {
    writeFileSync(join(outside, "target.txt"), "outside\n");
    symlinkSync(join(outside, "target.txt"), join(repo, "conf", "link.txt"));
    symlinkSync(outside, join(repo, "escape"));
    for (const [rel, why] of [["conf/link.txt", "symlink"], ["escape/new.txt", "symlinked folder"], ["../new.txt", "leaves the repository"], [".git/config", "inside .git"], [".GIT/hooks/pre-commit", "inside .git"]] as const) {
      const target: FileTarget = { ...fileTarget("x\n"), path: rel };
      const result = run(repo, target, emptyManifest());
      assert(result.planned.status === "kept" && result.planned.detail.includes(why), `${rel} was planned as ${result.planned.status}: ${result.planned.detail}`);
      // --diff gives the same refusal, never "applying would create it".
      const diff = diffManaged(repo, target);
      assert(diff.includes(why) && !diff.includes("would create"), `the diff of ${rel} promises a write: ${diff}`);
    }
    assert(!existsSync(join(repo, ".git")) && !existsSync(join(repo, ".GIT")), "a write went into .git");
    assert(readFileSync(join(outside, "target.txt"), "utf8") === "outside\n" && readdirSync(outside).length === 1, "a write went through a symlink");
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
  assert(!readdirSync(join(repo, "conf")).some((name) => name.endsWith(".tmp")), "a temporary file was left behind");
}

function blockChecks(repo: string): void {
  const path = join(repo, "notes.txt");
  const manifest = emptyManifest();
  writeFileSync(path, "mine\n");
  let step = run(repo, blockTarget("A"), manifest);
  assert(step.planned.status === "create" && readFileSync(path, "utf8") === "mine\n\n# sample:begin\nA\n# sample:end\n", "the managed block was not appended after the person's text");
  writeFileSync(path, `${readFileSync(path, "utf8")}after\n`);
  step = run(repo, blockTarget("A"), manifest);
  assert(step.planned.status === "present", "a text change outside the block made the block look edited");
  step = run(repo, blockTarget("B", 2), manifest);
  assert(step.planned.status === "upgrade" && readFileSync(path, "utf8") === "mine\n\n# sample:begin\nB\n# sample:end\nafter\n", "an unedited block was not replaced in place");
  writeFileSync(path, readFileSync(path, "utf8").replace("B\n", "B\nmy line\n"));
  step = run(repo, blockTarget("C", 3), manifest);
  assert(step.planned.status === "kept" && readFileSync(path, "utf8").includes("my line") && !readFileSync(path, "utf8").includes("\nC\n"), "an edited block was overwritten");
  writeFileSync(path, "# sample:begin\nno end marker\n");
  step = run(repo, blockTarget("C", 3), emptyManifest());
  assert(step.planned.status === "kept" && step.planned.detail.includes("markers"), "a block with a missing end marker was rewritten");
  assert(diffManaged(repo, blockTarget("C", 3)).includes("markers"), "the diff of a block with a missing end marker calls it absent");
}

function manifestChecks(repo: string): void {
  const manifest = emptyManifest();
  manifest.managed["b.txt"] = { kind: "file", template: "t", version: 1, sha256: sha256Text("b") };
  manifest.managed["a.txt#x:y"] = { kind: "block", template: "t", version: 2, sha256: sha256Text("a") };
  assert(writeManifest(repo, manifest) && !writeManifest(repo, manifest), "the manifest was not written once, then left alone when unchanged");
  const text = readFileSync(join(repo, MANIFEST_FILE), "utf8");
  assert(text === renderManifest(manifest) && text.endsWith("}\n") && text.indexOf("a.txt#x:y") < text.indexOf("b.txt"), "the manifest is not rendered with sorted keys and a final newline");
  const back = readManifest(repo);
  assert(!back.problem && back.manifest.managed["a.txt#x:y"]?.version === 2, "the manifest does not read back");
  const bad: Array<[string, string]> = [
    ["{", "not valid JSON"],
    [JSON.stringify({ schema_version: 2, managed: {} }), "schema_version"],
    [JSON.stringify({ schema_version: 1, managed: { "x.txt": { kind: "file", template: "t", version: 1, sha256: "nope" } } }), "sha256"],
    [JSON.stringify({ schema_version: 1, managed: { "../x.txt": { kind: "file", template: "t", version: 1, sha256: sha256Text("") } } }), "repository-relative"],
    [JSON.stringify({ schema_version: 1, managed: { ".git/config": { kind: "file", template: "ci-spec-check", version: 0, sha256: sha256Text("") } } }), "inside .git"],
    [JSON.stringify({ schema_version: 1, managed: { "sub/.Git/hooks/post-checkout": { kind: "file", template: "t", version: 0, sha256: sha256Text("") } } }), "inside .git"],
    [JSON.stringify({ schema_version: 1, skills_link: { agents: "all" }, managed: {} }), "skills_link"],
  ];
  for (const [content, why] of bad) {
    writeFileSync(join(repo, MANIFEST_FILE), content);
    const result = readManifest(repo);
    assert(result.problem?.includes(why), `a broken manifest (${why}) was read without a problem: ${result.problem}`);
  }
  rmSync(join(repo, MANIFEST_FILE));
  symlinkSync(join(repo, "notes.txt"), join(repo, MANIFEST_FILE));
  assert(readManifest(repo).problem?.includes("symlink"), "a symlinked manifest was read");
  rmSync(join(repo, MANIFEST_FILE));
  const diff = unifiedDiff("a\nb\nc\n", "a\nB\nc\n", "old", "new");
  assert(diff === "--- old\n+++ new\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n", `the unified diff is wrong:\n${diff}`);
}

/**
 * Git for Windows checks text files out with CRLF (core.autocrlf), and that is no edit: a CRLF
 * copy of a managed file or block is present or upgraded like the LF one, a write keeps the
 * file's line ending, and the diff shows only the lines that differ.
 */
function crlfChecks(repo: string): void {
  const crlf = (text: string) => text.replace(/\n/gu, "\r\n");
  const read = (path: string) => readFileSync(path, "utf8");
  const file = (content: string, version: number): FileTarget => ({ ...fileTarget(content, version), path: "conf/crlf.txt" });
  const path = join(repo, "conf", "crlf.txt");
  const manifest = emptyManifest();
  run(repo, file("one\ntwo\n", 1), manifest);
  writeFileSync(path, crlf("one\ntwo\n"));
  let step = run(repo, file("one\ntwo\n", 1), manifest);
  assert(step.planned.status === "present" && !step.planned.record, `a CRLF checkout of a managed file is not present: ${step.planned.detail}`);
  step = run(repo, file("one\nthree\n", 2), manifest);
  assert(step.applied.status === "upgrade" && read(path) === crlf("one\nthree\n") && manifest.managed["conf/crlf.txt"]?.sha256 === sha256Text("one\nthree\n"), `a CRLF checkout of an unedited file was not upgraded in its own line ending: ${step.applied.detail}`);
  writeFileSync(path, crlf("one\nthree\nmine\n"));
  step = run(repo, file("one\nfour\n", 3), manifest);
  assert(step.planned.status === "kept" && read(path) === crlf("one\nthree\nmine\n"), "an edited CRLF file was not kept");
  const diff = diffManaged(repo, file("one\nfour\n", 3));
  assert(diff.includes("\n one\n-three\n-mine\n+four\n") && !diff.includes("\r"), `the diff of a CRLF file shows more than its edit:\n${diff}`);

  // A block in a CRLF checkout: present, then replaced in place, in CRLF.
  const notes = join(repo, "crlf-notes.txt");
  const block = (body: string, version: number): BlockTarget => ({ ...blockTarget(body, version), path: "crlf-notes.txt" });
  writeFileSync(notes, crlf("top\n# sample:begin\none\n# sample:end\nbottom\n"));
  const blocks = emptyManifest();
  blocks.managed["crlf-notes.txt#sample:block"] = { kind: "block", template: "sample-block", version: 1, sha256: sha256Text("# sample:begin\none\n# sample:end") };
  assert(run(repo, block("one", 1), blocks).planned.status === "present", "a CRLF checkout of a managed block is not present");
  step = run(repo, block("two", 2), blocks);
  assert(step.applied.status === "upgrade" && read(notes) === crlf("top\n# sample:begin\ntwo\n# sample:end\nbottom\n"), `a CRLF block was not replaced in place in CRLF: ${JSON.stringify(read(notes))}`);
  // Appended to a CRLF file, a block is CRLF too.
  writeFileSync(notes, "mine\r\n");
  step = run(repo, block("A", 1), emptyManifest());
  assert(step.applied.status === "create" && read(notes) === crlf("mine\n\n# sample:begin\nA\n# sample:end\n"), `a block appended to a CRLF file mixes line endings: ${JSON.stringify(read(notes))}`);

  // The reported case: ci init in a CRLF checkout of the workflow it wrote, and of its manifest.
  const project = tempDir("managed-crlf-");
  try {
    const workflow = join(project, CI_WORKFLOW);
    const record = join(project, MANIFEST_FILE);
    applyCiInit(planCiInit(project));
    const template = read(workflow);
    writeFileSync(workflow, crlf(template));
    writeFileSync(record, crlf(read(record)));
    const present = applyCiInit(planCiInit(project));
    assert(present.ops[0].status === "present" && read(record).includes("\r\n"), `ci init in a CRLF checkout: ${present.ops[0].status} (${present.ops[0].detail}), manifest rewritten: ${!read(record).includes("\r\n")}`);
    const older = template.replace("timeout-minutes: 20", "timeout-minutes: 15");
    const raw = JSON.parse(read(record));
    raw.managed[CI_WORKFLOW] = { ...raw.managed[CI_WORKFLOW], version: 0, sha256: sha256Text(older) };
    writeFileSync(record, crlf(`${JSON.stringify(raw, null, 2)}\n`));
    writeFileSync(workflow, crlf(older));
    const upgraded = applyCiInit(planCiInit(project));
    assert(upgraded.ops[0].status === "upgrade" && read(workflow) === crlf(template), `ci init did not upgrade a CRLF checkout of an unedited workflow: ${upgraded.ops[0].detail}`);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** `skills link --apply` records the manifest; `skills upgrade` replaces only unedited files. */
function linkChecks(repo: string): void {
  writeFileSync(join(repo, "AGENTS.md"), "# Agents\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  const skills = firstPartySkillIds();
  assert(skills.length > 1, "the store has no first-party skills to link");
  const first = `/.claude/skills/${skills[0]}`;

  const linked = applyLinks(planLinks(repo, { agents: ["claude"], skills: [skills[0]] }));
  assert(linked.every((op) => op.status !== "kept"), `a first link run kept something: ${JSON.stringify(linked.filter((op) => op.status === "kept"))}`);
  assert(lstatSync(join(repo, ".claude", "skills", skills[0])).isSymbolicLink(), "the skill was not linked");
  assert(readFileSync(join(repo, "CLAUDE.md"), "utf8") === "@AGENTS.md\n", "CLAUDE.md was not created to import AGENTS.md");
  const gitignore = readFileSync(join(repo, ".gitignore"), "utf8");
  assert(gitignore.startsWith("node_modules/\n\n") && gitignore.includes(`${LINKS_BEGIN}\n`) && gitignore.includes(`\n${first}\n${LINKS_END}\n`), "the .gitignore links block is wrong");
  let manifest = readManifest(repo);
  assert(!manifest.problem && manifest.manifest.managed["CLAUDE.md"]?.template === "claude-md" && manifest.manifest.managed[".gitignore#agent-sync:links"]?.template === "gitignore-links", "skills link --apply did not record what it wrote");
  assert(JSON.stringify(manifest.manifest.skills_link) === JSON.stringify({ agents: ["claude"], skills: [skills[0]], guardrails: false }), "the link selection was not recorded");
  const committed = readFileSync(join(repo, MANIFEST_FILE), "utf8");
  assert(!committed.includes(repo) && !committed.includes(ROOT), "managed.json, which is committed, records a machine-specific path");
  // Where each link points is machine-specific: it goes to the link record, which Git never sees.
  assert(readLinkRecord(repo).record.links[`.claude/skills/${skills[0]}`]?.target === join(ROOT, "skills", skills[0]), "the link record does not hold where the link points");
  assert(gitignore.includes(`\n/${LINK_RECORD_FILE}\n`), "the .gitignore block does not keep the link record out of Git");

  // A later run adds to the selection; upgrade links the new skill and grows the block.
  applyLinks(planLinks(repo, { agents: ["claude"], skills: [skills[1]] }));
  manifest = readManifest(repo);
  assert(JSON.stringify(manifest.manifest.skills_link?.skills) === JSON.stringify([skills[0], skills[1]]), "a second link run did not add to the recorded selection");
  rmSync(join(repo, ".claude", "skills", skills[1]));
  const upgrade = planUpgrade(repo);
  assert(upgrade.links?.ops.some((op) => op.kind === "link" && op.path.endsWith(skills[1]) && op.status === "create"), "skills upgrade does not relink a recorded skill");
  applyUpgrade(upgrade);
  assert(lstatSync(join(repo, ".claude", "skills", skills[1])).isSymbolicLink(), "skills upgrade --apply did not relink");

  // An older template: unedited, so the upgrade replaces it (and keeps the text around it).
  const old = readFileSync(join(repo, ".gitignore"), "utf8").replace("# Machine-specific links", "# Older wording for links");
  writeFileSync(join(repo, ".gitignore"), `${old}trailing/\n`);
  const raw = JSON.parse(readFileSync(join(repo, MANIFEST_FILE), "utf8"));
  const start = old.indexOf(LINKS_BEGIN);
  raw.managed[".gitignore#agent-sync:links"] = { kind: "block", template: "gitignore-links", version: 0, sha256: sha256Text(old.slice(start, old.indexOf(LINKS_END) + LINKS_END.length)) };
  writeFileSync(join(repo, MANIFEST_FILE), JSON.stringify(raw));
  const ops = applyUpgrade(planUpgrade(repo)).ops;
  const ignoreOp = ops.find((op) => op.kind === "gitignore");
  const after = readFileSync(join(repo, ".gitignore"), "utf8");
  assert(ignoreOp?.status === "upgrade" && after.includes("# Machine-specific links") && after.startsWith("node_modules/\n") && after.endsWith(`${LINKS_END}\ntrailing/\n`), `an unedited older block was not upgraded in place: ${ignoreOp?.detail}`);

  // Local edits are never overwritten, by link or by upgrade.
  writeFileSync(join(repo, "CLAUDE.md"), "@AGENTS.md\n\nMy own notes.\n");
  for (const result of [applyLinks(planLinks(repo, { agents: ["claude"], skills: [skills[0]] })), applyUpgrade(planUpgrade(repo)).ops]) {
    assert(result.find((op) => op.kind === "claude-md")?.status === "kept", "an edited CLAUDE.md was not kept");
    assert(readFileSync(join(repo, "CLAUDE.md"), "utf8") === "@AGENTS.md\n\nMy own notes.\n", "an edited CLAUDE.md was overwritten");
  }

  // A block the person edited is kept, and a new link it would not cover is not made.
  writeFileSync(join(repo, ".gitignore"), readFileSync(join(repo, ".gitignore"), "utf8").replace(LINKS_END, `/mine\n${LINKS_END}`));
  const blocked = planLinks(repo, { agents: ["claude"], skills: [skills[0], skills[2] ?? skills[1]] });
  if (skills[2]) {
    const op = blocked.ops.find((item) => item.kind === "link" && item.path.endsWith(skills[2]));
    assert(op?.status === "kept" && op.detail.includes(".gitignore"), "a link was planned while its .gitignore block is kept");
    applyLinks(blocked);
    assert(!existsSync(join(repo, ".claude", "skills", skills[2])), "a link was made that .gitignore does not cover");
  }

  // A CLAUDE.md the person wrote gets an import block appended, never a rewrite.
  const own = tempDir("managed-claude-");
  try {
    writeFileSync(join(own, "AGENTS.md"), "# Agents\n");
    writeFileSync(join(own, "CLAUDE.md"), "# My instructions\n");
    const result = applyLinks(planLinks(own, { agents: ["claude"], skills: [skills[0]] }));
    const text = readFileSync(join(own, "CLAUDE.md"), "utf8");
    assert(result.find((op) => op.kind === "claude-md")?.status === "create" && text.startsWith("# My instructions\n\n") && text.includes(`${IMPORTS_BEGIN}\n@AGENTS.md\n`), "the import block was not appended to the person's CLAUDE.md");
    assert(readManifest(own).manifest.managed["CLAUDE.md#agent-sync:imports"]?.template === "claude-md-import", "the import block was not recorded");
    // A symlink to something else where a link would go is kept, and `skills link` fails.
    symlinkSync(own, join(own, ".claude", "skills", skills[1]));
    const cli = runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "skills", "link", "--repo", own, "--agents", "claude", "--skills", `${skills[0]},${skills[1]}`, "--json"], { cwd: ROOT, timeoutMs: 60_000 });
    const parsed = JSON.parse(cli.stdout) as { ops: Array<{ path: string; status: string }> };
    assert(cli.exitCode === 1 && parsed.ops.find((op) => op.path.endsWith(skills[1]))?.status === "kept", "skills link did not fail on a link that points elsewhere");
    const upgradeCli = runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "skills", "upgrade", "--repo", own, "--json"], { cwd: ROOT, timeoutMs: 60_000 });
    assert(upgradeCli.exitCode === 0 && JSON.parse(upgradeCli.stdout).kind === "skills-upgrade", `skills upgrade --json failed: ${upgradeCli.stderr}`);
    // Applied, the same refusal never reads as applied.
    const applied = runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "skills", "link", "--repo", own, "--agents", "claude", "--skills", `${skills[0]},${skills[1]}`, "--apply"], { cwd: ROOT, timeoutMs: 60_000 });
    assert(applied.exitCode === 1 && applied.stdout.includes("Not everything was applied for claude.") && !applied.stdout.includes("Applied for"), `skills link --apply said it applied around a refused link: ${applied.stdout}`);
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
}

const agentctl = (store: string, ...args: string[]) =>
  runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(store, "src", "cli.ts"), ...args], { cwd: store, timeoutMs: 60_000 });

type CliOp = { kind: string; path: string; status: string; detail: string };
const opsOf = (result: { stdout: string; stderr: string }): CliOp[] => {
  try {
    return (JSON.parse(result.stdout) as { ops: CliOp[] }).ops;
  } catch {
    throw new Error(`agentctl printed no JSON: ${result.stdout}${result.stderr}`);
  }
};

/**
 * Every installed command line that reaches `spec accept`, which signs specs off, has an ask
 * rule in the guardrails: the names package.json installs and the wrappers in bin/, each with
 * every verb the dispatcher sends there, with and without `agentctl` as the first word.
 */
function signOffRuleChecks(): void {
  const read = (...path: string[]): string => readFileSync(join(ROOT, ...path), "utf8");
  // What each name passes src/cli.ts before the words typed.
  const names: Array<[string, string[]]> = [];
  for (const [name, target] of Object.entries((JSON.parse(read("package.json")) as { bin: Record<string, string> }).bin)) {
    const first = /process\.argv\.splice\(2, 0, "([a-z]+)"\)/u.exec(read("src", `${basename(target, ".js")}.ts`))?.[1];
    names.push([name, first ? [first] : []]);
  }
  for (const name of readdirSync(join(ROOT, "bin"))) {
    const wrapper = /"\$STORE_ROOT\/src\/cli\.ts"( [a-z]+)? "\$@"/u.exec(read("bin", name));
    if (wrapper) names.push([`./bin/${name}`, wrapper[1] ? [wrapper[1].trim()] : []]);
  }
  const labels = /(?:case "[a-z-]+":\s*)*case "spec":\s*(?:case "[a-z-]+":\s*)*\{/u.exec(read("src", "cli.ts"))?.[0] ?? "";
  const verbs = [["spec", "accept"], ...[...labels.matchAll(/case "([a-z-]+)":/gu)].map((match) => [match[1]]).filter(([verb]) => verb !== "spec")];

  const empty = tempDir("managed-sign-off-");
  try {
    const seen = new Map<string, boolean>();
    // In an empty folder `spec accept` says there is nothing to sign off yet, and writes nothing.
    const reaches = (argv: string[]): boolean => {
      const typed = argv.join(" ");
      if (!seen.has(typed)) seen.set(typed, agentctl(ROOT, ...argv, "--repo", empty).stdout.includes("nothing to sign off yet: there is no spec file and no change waiting"));
      return seen.get(typed)!;
    };
    const spellings: string[] = [];
    // `atlas` and `store` are fixed first words: what follows goes to the console or the store commands.
    for (const [name, first] of names.filter(([, first]) => first[0] !== "atlas" && first[0] !== "store")) {
      for (const verb of verbs) {
        for (const typed of [verb, ["agentctl", ...verb]]) if (reaches([...first, ...typed])) spellings.push([name, ...typed].join(" "));
      }
    }
    for (const expected of ["agentctl spec accept", "agentctl accept", "./bin/agentctl spec accept", "./bin/agentctl accept", "agent-sync spec accept", "agent-sync accept", "./bin/agent-sync spec accept", "./bin/agent-sync accept"]) {
      assert(spellings.includes(expected), `${expected} was not found to reach spec accept: ${spellings.join(", ")}`);
    }
    const asked = GUARDRAILS.permissions.ask.map((rule) => /^Bash\((.+):\*\)$/u.exec(rule)?.[1]);
    const unasked = spellings.filter((spelling) => !asked.some((start) => start !== undefined && (spelling === start || spelling.startsWith(`${start} `))));
    assert(unasked.length === 0, `these sign specs off without an ask rule: ${unasked.join(", ")}`);
    // The Claude Code command each console copies denies every one of those rules.
    for (const source of [["web", "console", "src", "main.ts"], ["tui", "src", "handoff.rs"]]) {
      const denied = /CLAUDE_DENIED(?:: &str)? = "([^"]+)"/u.exec(read(...source))?.[1].split(",") ?? [];
      const allowed = GUARDRAILS.permissions.ask.filter((rule) => !denied.includes(rule));
      assert(allowed.length === 0, `${source.join("/")} copies a command that does not deny: ${allowed.join(", ")}`);
    }
    assert(readdirSync(empty).length === 0, "finding the spellings wrote into the folder");
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
}

/** A links block version 1 wrote, with no manifest: upgraded, so later links need no hand edits. */
function linksBlockUpgradeChecks(): void {
  const repo = tempDir("managed-links-early-");
  try {
    const gitignore = join(repo, ".gitignore");
    const [skill] = firstPartySkillIds();
    const first = [LINKS_BEGIN, "# Machine-specific links to a CI Agent Sync checkout (agentctl skills link).", `/.claude/skills/${skill}`, LINKS_END].join("\n");
    writeFileSync(gitignore, `node_modules/\n\n${first}\n`);
    writeFileSync(join(repo, "AGENTS.md"), "# Agents\n");
    const linked = agentctl(ROOT, "skills", "link", "--repo", repo, "--apply", "--json");
    const text = readFileSync(gitignore, "utf8");
    assert(linked.exitCode === 0 && opsOf(linked).find((op) => op.path === ".gitignore")?.status === "upgrade", `a version 1 links block was not upgraded: ${linked.stdout}${linked.stderr}`);
    assert(text.startsWith("node_modules/\n\n") && text.includes(`\n/.claude/skills/${skill}\n`) && text.includes(`\n/${LINK_RECORD_FILE}\n`), "the upgraded block lost a line or misses the link record");
    assert(readManifest(repo).manifest.managed[".gitignore#agent-sync:links"] !== undefined, "the upgraded block was not recorded");

    // A line someone added makes it theirs: kept.
    rmSync(join(repo, MANIFEST_FILE));
    writeFileSync(gitignore, `${first.replace(LINKS_END, `scratch/\n${LINKS_END}`)}\n`);
    assert(planLinks(repo).ops.find((op) => op.path === ".gitignore")?.status === "kept", "an edited version 1 block was taken for the original");

    // Version 1 on Windows wrote backslashes: upgraded, and listed with slashes.
    writeFileSync(gitignore, `${first.replace(`/.claude/skills/${skill}`, `/.claude\\skills\\${skill}`)}\n`);
    applyLinks(planLinks(repo, { agents: ["claude"], skills: [skill] }));
    const windows = readFileSync(gitignore, "utf8");
    assert(windows.includes(`\n/.claude/skills/${skill}\n`) && !windows.includes("\\"), `a version 1 block with backslashes was not rewritten: ${windows}`);

    // As version 1 linked with --guardrails, no record at all: `skills upgrade` reaches both,
    // and says on each run that it adds no new skill.
    for (const name of [MANIFEST_FILE, LINK_RECORD_FILE, ".claude/settings.json"]) rmSync(join(repo, name), { force: true });
    writeFileSync(join(repo, ".claude", "settings.json"), `${JSON.stringify({ permissions: { deny: GUARDRAILS.permissions.deny, ask: ["Bash(agentctl spec accept:*)", "Bash(./bin/agentctl spec accept:*)"] } }, null, 2)}\n`);
    writeFileSync(gitignore, `${first}\n`);
    assert(lstatSync(join(repo, ".claude", "skills", skill)).isSymbolicLink(), "the fixture has no link");
    for (const run of [1, 2]) {
      const upgraded = agentctl(ROOT, "skills", "upgrade", "--repo", repo, "--apply");
      assert(upgraded.exitCode === 0 && upgraded.stdout.includes("no new skill is linked") && upgraded.stdout.includes("agentctl skills link --repo . --apply"), `upgrade run ${run} did not say no new skill is linked: ${upgraded.stdout}${upgraded.stderr}`);
      assert(run > 1 || (upgraded.stdout.includes("upgraded to gitignore-links") && upgraded.stdout.includes("upgraded to claude-guardrails")), `skills upgrade did not reach a version 1 block and guardrails: ${upgraded.stdout}`);
    }
    const recorded = readManifest(repo).manifest.skills_link;
    assert(recorded?.guardrails === true && recorded.agents.length === 0, `the upgrade did not record the guardrails with no agent: ${JSON.stringify(recorded)}`);
    assert(readManifest(repo).manifest.skills_link?.guardrails === true && readManifest(repo).manifest.skills_link?.agents.length === 0, "the upgrade did not record the guardrails with no agent");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

/** Unedited version 1 guardrails become version 2 with `skills upgrade`. */
function guardrailUpgradeChecks(): void {
  const repo = tempDir("managed-guardrails-");
  try {
    writeFileSync(join(repo, "AGENTS.md"), "# Agents\n");
    applyLinks(planLinks(repo, { agents: ["claude"], skills: [], guardrails: true }));
    const settings = join(repo, ".claude", "settings.json");
    // As version 1 wrote it, asking before `agentctl spec accept` alone.
    const first = `${JSON.stringify({ permissions: { deny: GUARDRAILS.permissions.deny, ask: ["Bash(agentctl spec accept:*)", "Bash(./bin/agentctl spec accept:*)"] } }, null, 2)}\n`;
    writeFileSync(settings, first);
    const record = JSON.parse(readFileSync(join(repo, MANIFEST_FILE), "utf8"));
    record.managed[".claude/settings.json"] = { kind: "file", template: "claude-guardrails", version: 1, sha256: sha256Text(first) };
    writeFileSync(join(repo, MANIFEST_FILE), JSON.stringify(record));
    const upgraded = agentctl(ROOT, "skills", "upgrade", "--repo", repo, "--apply", "--json");
    const op = opsOf(upgraded).find((item) => item.path === ".claude/settings.json");
    assert(upgraded.exitCode === 0 && op?.status === "upgrade" && readFileSync(settings, "utf8") === `${JSON.stringify(GUARDRAILS, null, 2)}\n`, `version 1 guardrails were not upgraded: ${upgraded.stdout}${upgraded.stderr}`);
    assert(readManifest(repo).manifest.managed[".claude/settings.json"]?.version === 2, "the upgrade was not recorded as version 2");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }

  // The same file with no record at all, as it was written before managed.json, in CRLF too; a
  // file that only resembles it is left alone.
  const early = tempDir("managed-guardrails-early-");
  try {
    const settings = join(early, ".claude", "settings.json");
    const first = `${JSON.stringify({ permissions: { deny: GUARDRAILS.permissions.deny, ask: ["Bash(agentctl spec accept:*)", "Bash(./bin/agentctl spec accept:*)"] } }, null, 2)}\n`;
    mkdirSync(join(early, ".claude"));
    writeFileSync(settings, `${first.slice(0, -2)}, "env": {}\n}\n`);
    assert(!agentctl(ROOT, "skills", "upgrade", "--repo", early, "--apply").stdout.includes(".claude/settings.json") && planLinks(early, { agents: [], skills: [], guardrails: true }).ops.find((op) => op.kind === "guardrails")?.status === "kept", "guardrails someone changed were taken for version 1");
    writeFileSync(settings, first.replace(/\n/gu, "\r\n"));
    const upgraded = agentctl(ROOT, "skills", "upgrade", "--repo", early, "--apply", "--json");
    const op = opsOf(upgraded).find((item) => item.path === ".claude/settings.json");
    assert(upgraded.exitCode === 0 && op?.status === "upgrade" && readFileSync(settings, "utf8") === `${JSON.stringify(GUARDRAILS, null, 2)}\n`.replace(/\n/gu, "\r\n"), `unrecorded version 1 guardrails were not upgraded: ${upgraded.stdout}${upgraded.stderr}`);
    assert(readManifest(early).manifest.managed[".claude/settings.json"]?.version === 2 && readManifest(early).manifest.skills_link?.guardrails === true, "the upgrade did not record the guardrails");
    rmSync(join(early, MANIFEST_FILE));
    writeFileSync(settings, first);
    assert(planLinks(early, { agents: [], skills: [] }).ops.find((op) => op.kind === "guardrails")?.status === "upgrade", "skills link without --guardrails left version 1 guardrails behind");
  } finally {
    rmSync(early, { recursive: true, force: true });
  }
}

/** A managed file whose place cannot be used: `skills upgrade` fails and does not say it applied. */
function refusedUpgradeChecks(): void {
  const repo = tempDir("managed-refused-");
  try {
    writeFileSync(join(repo, "AGENTS.md"), "# Agents\n");
    applyLinks(planLinks(repo, { agents: ["claude"], skills: [firstPartySkillIds()[0]] }));
    rmSync(join(repo, "CLAUDE.md"));
    mkdirSync(join(repo, "CLAUDE.md"));
    for (const args of [[], ["--apply"]]) {
      const run = agentctl(ROOT, "skills", "upgrade", "--repo", repo, ...args);
      assert(run.exitCode === 1 && run.stdout.includes("CLAUDE.md is not a regular file") && !run.stdout.includes("Applied."), `skills upgrade ${args.join(" ")} with a refused file answered ${run.exitCode}: ${run.stdout}${run.stderr}`);
      assert(args.length === 0 || run.stdout.includes("Not everything was applied."), `skills upgrade --apply did not say so: ${run.stdout}`);
    }
    const json = agentctl(ROOT, "skills", "upgrade", "--repo", repo, "--apply", "--json");
    assert(json.exitCode === 1 && (JSON.parse(json.stdout) as { problem?: string }).problem?.startsWith("CLAUDE.md is not a regular file") === true, `skills upgrade --json did not name the refused file: ${json.stdout}`);
    // A manifest that cannot be read still gets an answer in JSON.
    writeFileSync(join(repo, MANIFEST_FILE), "not json\n");
    const damaged = agentctl(ROOT, "skills", "upgrade", "--repo", repo, "--json");
    const said = JSON.parse(damaged.stdout || "{}") as { applied?: boolean; problem?: string; ops?: unknown[] };
    assert(damaged.exitCode === 1 && said.applied === false && said.problem?.includes("nothing is planned until it is fixed") === true && said.ops?.length === 0, `skills upgrade --json with a damaged manifest answered ${damaged.exitCode}: ${damaged.stdout}${damaged.stderr}`);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

/** The guardrails as version 1 wrote them, asking before `agentctl spec accept` alone. */
const firstGuardrails = (): string => `${JSON.stringify({ permissions: { deny: GUARDRAILS.permissions.deny, ask: ["Bash(agentctl spec accept:*)", "Bash(./bin/agentctl spec accept:*)"] } }, null, 2)}\n`;

/** A symlink of the person's own at a managed path, as CLAUDE.md linked to AGENTS.md, is left as it is, and no run fails on it. */
function ownLinkUpgradeChecks(): void {
  const repo = tempDir("managed-own-link-");
  try {
    writeFileSync(join(repo, "AGENTS.md"), "# Agents\n");
    symlinkSync("AGENTS.md", join(repo, "CLAUDE.md"));
    const linked = agentctl(ROOT, "skills", "link", "--repo", repo, "--agents", "claude", "--skills", firstPartySkillIds()[0], "--apply");
    assert(linked.exitCode === 0 && linked.stdout.includes("Applied for claude"), `skills link failed on a CLAUDE.md symlink: ${linked.stdout}${linked.stderr}`);
    for (const args of [[], ["--apply"]]) {
      const run = agentctl(ROOT, "skills", "upgrade", "--repo", repo, ...args);
      assert(run.exitCode === 0 && run.stdout.includes("CLAUDE.md is a symlink; it is never written through, so it is left as it is") && !run.stdout.includes("Not everything was applied"), `skills upgrade ${args.join(" ")} failed on a CLAUDE.md symlink: ${run.exitCode} ${run.stdout}${run.stderr}`);
    }
    const json = agentctl(ROOT, "skills", "upgrade", "--repo", repo, "--apply", "--json");
    const said = JSON.parse(json.stdout) as { applied: boolean; problem?: string };
    assert(json.exitCode === 0 && said.applied && said.problem === undefined, `skills upgrade --json on a CLAUDE.md symlink: ${json.stdout}`);
    assert(readlinkSync(join(repo, "CLAUDE.md")) === "AGENTS.md" && readFileSync(join(repo, "AGENTS.md"), "utf8") === "# Agents\n", "the CLAUDE.md symlink or AGENTS.md changed");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

/** With no agent recorded, every upgrade says how to record them, with links or without (a fresh clone has none). */
function noAgentNoteChecks(): void {
  const repo = tempDir("managed-no-agent-");
  try {
    mkdirSync(join(repo, ".claude"));
    writeFileSync(join(repo, ".claude", "settings.json"), firstGuardrails());
    const upgraded = agentctl(ROOT, "skills", "upgrade", "--repo", repo, "--apply");
    assert(upgraded.exitCode === 0 && readManifest(repo).manifest.skills_link?.agents.length === 0, `version 1 guardrails alone did not upgrade: ${upgraded.stdout}${upgraded.stderr}`);
    const again = agentctl(ROOT, "skills", "upgrade", "--repo", repo);
    assert(again.exitCode === 0 && again.stdout.includes("no agent is recorded here, so no new skill is linked"), `an upgrade with no agent recorded and no link said nothing about it: ${again.stdout}`);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

/** A planned write that fails: `skills upgrade --json` answers applied false and names it. */
function lostWriteUpgradeChecks(uid: number | undefined = process.getuid?.()): string[] {
  if (process.platform === "win32" || uid === 0) return ["skills upgrade --json after a write that fails (root and Windows can write there)"];
  const repo = tempDir("managed-lost-write-");
  const claude = join(repo, ".claude");
  try {
    mkdirSync(claude);
    writeFileSync(join(claude, "settings.json"), firstGuardrails());
    chmodSync(claude, 0o555);
    const run = agentctl(ROOT, "skills", "upgrade", "--repo", repo, "--apply", "--json");
    const said = JSON.parse(run.stdout) as { applied: boolean; problem?: string };
    assert(run.exitCode === 1 && !said.applied && said.problem?.startsWith(".claude/settings.json: not written") === true, `a write that failed read as applied: ${run.stdout}${run.stderr}`);
  } finally {
    chmodSync(claude, 0o755);
    rmSync(repo, { recursive: true, force: true });
  }
  // A record that cannot be saved is named once in the answer.
  const locked = tempDir("managed-lost-record-");
  const configs = join(locked, ".agent-configs");
  try {
    mkdirSync(join(locked, ".claude"));
    writeFileSync(join(locked, ".claude", "settings.json"), firstGuardrails());
    mkdirSync(configs);
    chmodSync(configs, 0o555);
    const run = agentctl(ROOT, "skills", "upgrade", "--repo", locked, "--apply", "--json");
    const said = JSON.parse(run.stdout) as { applied: boolean; problem?: string };
    assert(run.exitCode === 1 && !said.applied && said.problem?.includes("could not be written (EACCES)") === true && !/^(\S+): \1 /u.test(said.problem), `a record that could not be saved was named: ${run.stdout}${run.stderr}`);
  } finally {
    chmodSync(configs, 0o755);
    rmSync(locked, { recursive: true, force: true });
  }
  return [];
}

/** `skills link` fails, as `skills upgrade` does, when a file of its own has no place to go or is not written. */
function linkWriteFailureChecks(uid: number | undefined = process.getuid?.()): string[] {
  const skill = firstPartySkillIds()[0];
  const placed = tempDir("managed-link-place-");
  try {
    writeFileSync(join(placed, "AGENTS.md"), "# Agents\n");
    mkdirSync(join(placed, ".claude", "settings.json"), { recursive: true });
    for (const args of [[], ["--apply"]]) {
      const run = agentctl(ROOT, "skills", "link", "--repo", placed, "--agents", "codex", "--skills", skill, "--guardrails", ...args);
      assert(run.exitCode === 1 && run.stdout.includes(".claude/settings.json is not a regular file") && !run.stdout.includes("To merge by hand") && !run.stdout.includes("Applied for"), `skills link ${args.join(" ")} with a folder for the guardrails answered ${run.exitCode}: ${run.stdout}${run.stderr}`);
    }
  } finally {
    rmSync(placed, { recursive: true, force: true });
  }
  if (process.platform === "win32" || uid === 0) return ["skills link after a write that fails (root and Windows can write there)"];
  const repo = tempDir("managed-link-lost-");
  const claude = join(repo, ".claude");
  try {
    writeFileSync(join(repo, "AGENTS.md"), "# Agents\n");
    mkdirSync(claude);
    chmodSync(claude, 0o555);
    const run = agentctl(ROOT, "skills", "link", "--repo", repo, "--agents", "codex", "--skills", skill, "--guardrails", "--apply");
    assert(run.exitCode === 1 && run.stdout.includes("guardrails .claude/settings.json: not written") && run.stdout.includes("Not everything was applied for codex") && !run.stdout.includes("Applied for"), `skills link claimed a write that failed: ${run.exitCode} ${run.stdout}${run.stderr}`);
    const json = agentctl(ROOT, "skills", "link", "--repo", repo, "--agents", "codex", "--skills", skill, "--guardrails", "--apply", "--json");
    assert(json.exitCode === 1 && (JSON.parse(json.stdout) as { applied: boolean }).applied === false, `skills link --json claimed a write that failed: ${json.stdout}`);
  } finally {
    chmodSync(claude, 0o755);
    rmSync(repo, { recursive: true, force: true });
  }
  return [];
}

const exists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * Git does not read a symlinked .gitignore, so it keeps no link out of Git: no link is made, no
 * run says it applied, and Setup says the skills are not linked, even when the file it points at
 * lists the links. A links block someone edited blocks a new link the same way.
 */
async function blockedLinkChecks(): Promise<string[]> {
  const skill = firstPartySkillIds()[0];
  const ref = { id: "r", name: "r", display: "~/r" };
  const agentsStep = async (repo: string) => (await setupStatus(repo, ref, { probe: () => Promise.resolve([]) })).steps.find((step) => step.id === "agents")!;
  const edited = tempDir("managed-edited-block-");
  try {
    writeFileSync(join(edited, "AGENTS.md"), "# Agents\n");
    writeFileSync(join(edited, "CLAUDE.md"), "@AGENTS.md\n");
    writeFileSync(join(edited, ".gitignore"), `${LINKS_BEGIN}\n# Kept by hand.\n${LINKS_END}\n`);
    const step = await agentsStep(edited);
    assert(step.state === "todo" && step.detail.includes("not linked for") && !step.detail.includes("Skills are linked"), `Setup with every link blocked by an edited block says: ${JSON.stringify(step)}`);
  } finally {
    rmSync(edited, { recursive: true, force: true });
  }
  if (process.platform === "win32") return ["a symlinked .gitignore (Windows needs a privilege to make one)"];
  const repo = tempDir("managed-gitignore-link-");
  const link = join(repo, ".claude", "skills", skill);
  try {
    writeFileSync(join(repo, "AGENTS.md"), "# Agents\n");
    applyLinks(planLinks(repo, { agents: ["claude"], skills: [skill] }));
    mkdirSync(join(repo, "shared"));
    renameSync(join(repo, ".gitignore"), join(repo, "shared", "gitignore"));
    symlinkSync(join("shared", "gitignore"), join(repo, ".gitignore"));
    rmSync(link);
    // The file .gitignore points at still lists the link and the link record.
    for (const args of [["upgrade"], ["link", "--agents", "claude", "--skills", skill]]) {
      const run = agentctl(ROOT, "skills", ...args, "--repo", repo, "--apply");
      assert(run.exitCode === 1 && run.stdout.includes("Git does not read") && !run.stdout.includes("Applied.") && !run.stdout.includes("Applied for") && !exists(link), `skills ${args[0]} --apply through a symlinked .gitignore answered ${run.exitCode}: ${run.stdout}${run.stderr}`);
    }
    const json = agentctl(ROOT, "skills", "upgrade", "--repo", repo, "--apply", "--json");
    const said = JSON.parse(json.stdout) as { applied: boolean; problem?: string };
    assert(json.exitCode === 1 && !said.applied && said.problem?.startsWith(".gitignore is a symlink") === true, `skills upgrade --json through a symlinked .gitignore: ${json.stdout}`);
    const step = await agentsStep(repo);
    assert(step.state === "todo" && step.detail.includes("not linked for"), `Setup with a symlinked .gitignore says: ${JSON.stringify(step)}`);
    assert(readlinkSync(join(repo, ".gitignore")) === join("shared", "gitignore"), "the .gitignore symlink changed");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
  return [];
}

/** What a committed manifest or a typo can make `skills link`, `skills upgrade` and `ci init` do. */
function upgradeSafetyChecks(): string[] {
  const skills = firstPartySkillIds();
  const repo = tempDir("managed-safety-");
  try {
    mkdirSync(join(repo, ".git"));
    mkdirSync(join(repo, ".agent-configs"));
    writeFileSync(join(repo, ".git", "config"), "[core]\n");
    writeFileSync(join(repo, "package.json"), "{}\n");
    writeFileSync(join(repo, "AGENTS.md"), "# Agents\n");
    const manifestWith = (managed: Record<string, unknown>, extra: Record<string, unknown> = {}) => writeFileSync(join(repo, MANIFEST_FILE), JSON.stringify({ schema_version: 1, ...extra, managed }));

    // A manifest that names a file in .git, or puts the workflow anywhere else, writes nothing.
    manifestWith({ ".git/config": { kind: "file", template: "ci-spec-check", version: 0, sha256: sha256Text("[core]\n") } });
    const refused = agentctl(ROOT, "skills", "upgrade", "--repo", repo, "--apply");
    assert(refused.exitCode === 1 && refused.stderr.includes("inside .git"), `a manifest naming .git/config was acted on: ${refused.stdout}${refused.stderr}`);
    manifestWith({ "package.json": { kind: "file", template: "ci-spec-check", version: 0, sha256: sha256Text("{}\n") } });
    const elsewhere = agentctl(ROOT, "skills", "upgrade", "--repo", repo, "--apply", "--json");
    assert(elsewhere.exitCode === 0 && opsOf(elsewhere).some((op) => op.path === "package.json" && op.status === "skip"), `a workflow record at package.json was planned: ${elsewhere.stdout}`);
    assert(readFileSync(join(repo, "package.json"), "utf8") === "{}\n" && readFileSync(join(repo, ".git", "config"), "utf8") === "[core]\n", "skills upgrade wrote over a file the manifest named");
    for (const rel of [".git/config", ".git./config", "git~1/config", "sub/.GIT/x"]) {
      const result = resolveInRepo(repo, rel);
      assert(typeof result !== "string" && result.problem.includes(".git"), `${rel} is accepted as a write target`);
    }
    rmSync(join(repo, MANIFEST_FILE));

    // A typo fails instead of linking nothing (or, once recorded, everything).
    assert(selectionProblem({ skills: ["spec-frist"] })?.includes("spec-frist") && selectionProblem({ agents: ["claud"] })?.includes("claud") && selectionProblem({ agents: [] }) && selectionProblem({ agents: ["claude"], skills: [skills[0]] }) === undefined, "selectionProblem misjudges a selection");
    const typo = agentctl(ROOT, "skills", "link", "--repo", repo, "--agents", "claude", "--skills", "spec-frist", "--apply");
    assert(typo.exitCode === 2 && typo.stderr.includes("spec-frist") && !existsSync(join(repo, MANIFEST_FILE)) && !existsSync(join(repo, "CLAUDE.md")), "skills link went ahead with an unknown skill");
    assert(!planLinks(repo, { agents: [], skills: [] }).ops.some((op) => op.kind === "link" && op.status === "create"), "an empty selection planned links");
    // A name every object answers to, such as constructor, is not an agent either.
    assert(selectionProblem({ agents: ["constructor"] })?.includes("unknown agent: constructor") && selectionProblem({ agents: ["__proto__", "toString"] })?.includes("unknown agent: __proto__, toString"), "selectionProblem took an inherited name for an agent");
    assert(!planLinks(repo, { agents: ["constructor", "__proto__"] }).ops.some((op) => op.kind === "link" && (op.status === "create" || op.path.startsWith("undefined"))), "planLinks planned links for an inherited name");
    const inherited = agentctl(ROOT, "skills", "link", "--repo", repo, "--agents", "constructor", "--apply");
    assert(inherited.exitCode === 2 && inherited.stderr.includes("constructor") && !existsSync(join(repo, "undefined")), "skills link went ahead with an inherited name for an agent");
    manifestWith({}, { skills_link: { agents: ["claude"], skills: [], guardrails: false } });
    assert(!(planUpgrade(repo).links?.ops ?? []).some((op) => op.kind === "link" && op.status === "create"), "a recorded empty selection grew to every skill");
    rmSync(join(repo, MANIFEST_FILE));

    // Before anything is recorded, the plan's hint for a kept file still shows the difference.
    mkdirSync(join(repo, ".claude"));
    writeFileSync(join(repo, ".claude", "settings.json"), "{\"mine\": true}\n");
    const hinted = planLinks(repo, { agents: ["claude"], skills: [skills[0]], guardrails: true }).ops.find((op) => op.kind === "guardrails");
    assert(hinted?.status === "kept" && hinted.detail.includes("skills upgrade --repo . --diff .claude/settings.json"), `the guardrails hint changed: ${hinted?.detail}`);
    const diff = agentctl(ROOT, "skills", "upgrade", "--repo", repo, "--diff", ".claude/settings.json");
    assert(diff.exitCode === 0 && diff.stdout.includes("-{\"mine\": true}") && diff.stdout.includes("+++ .claude/settings.json (claude-guardrails"), `the hinted diff does not work before the first apply: ${diff.stdout}${diff.stderr}`);

    // Two commands planned against the same manifest: each save keeps the other's records.
    const links = planLinks(repo, { agents: ["claude"], skills: [skills[0]] });
    const ci = planCiInit(repo);
    applyCiInit(ci);
    applyLinks(links);
    const keys = Object.keys(readManifest(repo).manifest.managed);
    assert(keys.includes(CI_WORKFLOW) && keys.includes("CLAUDE.md") && keys.includes(".gitignore#agent-sync:links"), `one save dropped the other command's records: ${keys.join(", ")}`);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }

  // Where the folder's permissions do not hold, the check is skipped with a note, never silently.
  for (const [platform, uid] of [["linux", 0], ["win32", undefined]] as const) {
    const notes = lockedManifestChecks(skills, platform, uid);
    assert(notes.length === 1 && notes[0].includes("(root and Windows can write there)"), `the unwritable-manifest check skips without a note on ${platform}${uid === 0 ? " as root" : ""}: ${JSON.stringify(notes)}`);
  }
  return lockedManifestChecks(skills);
}

/**
 * A manifest that cannot be saved is reported by its code, never by an absolute path (the
 * console sends these details to the browser). Root ignores the folder's permissions, and so
 * does Windows: there it returns a note instead.
 */
function lockedManifestChecks(skills: string[], platform: string = process.platform, uid: number | undefined = process.getuid?.()): string[] {
  if (platform === "win32" || uid === 0) return ["an unwritable managed.json reported by its error code (root and Windows can write there)"];
  const locked = tempDir("managed-locked-");
  try {
    writeFileSync(join(locked, "AGENTS.md"), "# Agents\n");
    mkdirSync(join(locked, ".agent-configs"));
    chmodSync(join(locked, ".agent-configs"), 0o555);
    const ops = applyLinks(planLinks(locked, { agents: ["claude"], skills: [skills[0]] }));
    assert(ops.some((op) => op.path === MANIFEST_FILE && op.status === "kept" && op.detail.includes("EACCES")), `an unwritable manifest was not reported: ${JSON.stringify(ops)}`);
    assert(!JSON.stringify(ops.map(({ target: _target, ...op }) => op)).includes(locked), "an operation's detail carries an absolute path");
  } finally {
    chmodSync(join(locked, ".agent-configs"), 0o755);
    rmSync(locked, { recursive: true, force: true });
  }
  return [];
}

/**
 * Links made from one checkout of the store and upgraded from another, then a store that drops
 * a skill: no link is overwritten unless CI Agent Sync made it and nobody changed it, and none
 * ever leaves the .gitignore block while it is on disk.
 */
function storeChangeChecks(): string[] {
  const dir = tempDir("managed-stores-");
  try {
    // A second checkout of the store, with this checkout's node_modules.
    const store = join(dir, "store");
    mkdirSync(store);
    for (const name of ["src", "skills", "integrations"]) cpSync(join(ROOT, name), join(store, name), { recursive: true });
    copyFileSync(join(ROOT, "package.json"), join(store, "package.json"));
    symlinkSync(join(ROOT, "node_modules"), join(store, "node_modules"), "dir");

    const repo = join(dir, "project");
    mkdirSync(repo);
    writeFileSync(join(repo, "AGENTS.md"), "# Agents\n");
    const [mine, dropped, other] = firstPartySkillIds();
    const link = (id: string) => join(repo, ".claude", "skills", id);
    const pointsAt = (id: string) => resolve(dirname(link(id)), readlinkSync(link(id)));
    const made = applyLinks(planLinks(repo, { agents: ["claude"], skills: [mine, dropped, other] }));
    assert(made.filter((op) => op.kind === "link").every((op) => op.status === "create"), `the first link run did not make every link: ${JSON.stringify(made)}`);
    const block = readFileSync(join(repo, ".gitignore"), "utf8");

    // Upgraded from the other checkout: unedited links follow it; the block stays as it was.
    const moved = agentctl(store, "skills", "upgrade", "--repo", repo, "--apply", "--json");
    const movedOps = opsOf(moved).filter((op) => op.kind === "link");
    assert(moved.exitCode === 0 && movedOps.length === 3 && movedOps.every((op) => op.status === "upgrade"), `links made from another checkout were not repointed: ${moved.stdout}${moved.stderr}`);
    for (const id of [mine, dropped, other]) assert(pointsAt(id) === join(store, "skills", id), `${id} does not point at the checkout that upgraded it`);
    assert(readFileSync(join(repo, ".gitignore"), "utf8") === block, "the .gitignore block changed when the store moved");

    // A link a person points elsewhere is theirs: kept, and still kept out of Git.
    const own = join(dir, "my-skill");
    mkdirSync(own);
    rmSync(link(other));
    symlinkSync(own, link(other), "dir");
    // The other checkout drops a skill: its link is reported and left alone, still ignored.
    rmSync(join(store, "skills", dropped), { recursive: true, force: true });
    const later = agentctl(store, "skills", "upgrade", "--repo", repo, "--apply", "--json");
    const laterOps = opsOf(later);
    const status = (id: string) => laterOps.find((op) => op.path === `.claude/skills/${id}`);
    assert(later.exitCode === 0 && status(other)?.status === "kept" && status(dropped)?.status === "skip" && /no longer has/u.test(status(dropped)?.detail ?? ""), `a relinked or dropped skill's link was not reported: ${later.stdout}${later.stderr}`);
    assert(pointsAt(other) === own && lstatSync(link(dropped)).isSymbolicLink() && pointsAt(mine) === join(store, "skills", mine), "skills upgrade changed a link it did not make or no longer offers");
    assert(readFileSync(join(repo, ".gitignore"), "utf8") === block, "the .gitignore block dropped a link that is still on disk");
    assert(!readLinkRecord(repo).record.links[`.claude/skills/${other}`], "a link the person changed is still recorded as CI Agent Sync's");
    // Unrecorded from now on, that link stays listed because the block listed it.
    const again = agentctl(store, "skills", "upgrade", "--repo", repo, "--apply", "--json");
    assert(again.exitCode === 0 && opsOf(again).find((op) => op.path === `.claude/skills/${other}`)?.status === "kept", `the relinked skill was not kept on the next run: ${again.stdout}${again.stderr}`);
    assert(readFileSync(join(repo, ".gitignore"), "utf8") === block, "a later run dropped a link the block listed");

    // Without git that check is skipped with a note, never silently.
    const withoutGit = withoutCommands(() => gitViewChecks(repo));
    assert(withoutGit.length === 1 && withoutGit[0].includes("(git is not installed)"), `the git check skips without a note when git is missing: ${JSON.stringify(withoutGit)}`);
    return gitViewChecks(repo);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Git agrees: the links and their record are ignored; the manifest is there to commit. */
function gitViewChecks(repo: string): string[] {
  if (!commandPath("git")) return ["git's view of the skill links, their record and managed.json (git is not installed)"];
  runCommand("git", ["init", "--quiet"], { cwd: repo, timeoutMs: 30_000 });
  const seen = runCommand("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repo, timeoutMs: 30_000 });
  assert(seen.exitCode === 0 && !seen.stdout.includes(".claude/") && !seen.stdout.includes(LINK_RECORD_FILE) && seen.stdout.includes(MANIFEST_FILE), `git sees a machine-specific file: ${seen.stdout}`);
  return [];
}

/** `body` with nothing on PATH, as on a machine without the commands it looks for. */
function withoutCommands<T>(body: () => T): T {
  const empty = tempDir("managed-no-commands-");
  const saved = process.env.PATH;
  process.env.PATH = empty;
  try {
    return body();
  } finally {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
    rmSync(empty, { recursive: true, force: true });
  }
}

/** Returns notes for what it could not run on this machine. */
export async function managedFileChecks(): Promise<string[]> {
  const repo = tempDir("managed-files-");
  try {
    mkdirSync(join(repo, "conf"));
    fileChecks(repo);
    blockChecks(repo);
    manifestChecks(repo);
    crlfChecks(repo);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
  const project = tempDir("managed-links-");
  try {
    linkChecks(project);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
  signOffRuleChecks();
  guardrailUpgradeChecks();
  linksBlockUpgradeChecks();
  refusedUpgradeChecks();
  ownLinkUpgradeChecks();
  noAgentNoteChecks();
  return [...upgradeSafetyChecks(), ...storeChangeChecks(), ...lostWriteUpgradeChecks(), ...linkWriteFailureChecks(), ...(await blockedLinkChecks())];
}
