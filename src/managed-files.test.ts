// Managed files: the manifest that lets `skills upgrade` and `ci init` replace only what CI
// Agent Sync wrote and nobody has edited since. Every check runs in a fresh temporary folder.

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, runCommand } from "./core.ts";
import { MANIFEST_FILE, applyManaged, diffManaged, emptyManifest, planManaged, readManifest, renderManifest, sha256Text, unifiedDiff, writeManifest, type BlockTarget, type FileTarget, type Manifest } from "./managed-files.ts";
import { IMPORTS_BEGIN, LINKS_BEGIN, LINKS_END, applyLinks, firstPartySkillIds, planLinks } from "./skill-links.ts";
import { applyUpgrade, planUpgrade } from "./skills-upgrade.ts";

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
    for (const [rel, why] of [["conf/link.txt", "symlink"], ["escape/new.txt", "symlinked folder"], ["../new.txt", "leaves the repository"]] as const) {
      const target: FileTarget = { ...fileTarget("x\n"), path: rel };
      const result = run(repo, target, emptyManifest());
      assert(result.planned.status === "kept" && result.planned.detail.includes(why), `${rel} was planned as ${result.planned.status}: ${result.planned.detail}`);
    }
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
  for (const value of Object.values(manifest.manifest.managed)) assert(!JSON.stringify(value).includes(repo), "the manifest records a machine-specific path");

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
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
}

export function managedFileChecks(): void {
  const repo = tempDir("managed-files-");
  try {
    mkdirSync(join(repo, "conf"));
    fileChecks(repo);
    blockChecks(repo);
    manifestChecks(repo);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
  const project = tempDir("managed-links-");
  try {
    linkChecks(project);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}
