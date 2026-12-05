// `agentctl skills link` and the console's Link skills action keep everything they make inside
// the repository. Each case builds a repository whose agent folders or managed files are
// symlinks, plans and applies the links, and checks that nothing outside the repository changed.
// src/test.ts runs these checks.

import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { ROOT, runCommand } from "./core.ts";
import { skillLinks } from "./console-api.ts";
import { MANIFEST_FILE, readManifest } from "./managed-files.ts";
import { LINKS_BEGIN, applyLinks, firstPartySkillIds, planLinks, projectLinkTargets, type LinkOp } from "./skill-links.ts";
import { BLOCK_BEGIN } from "./verification.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Whether anything, a dangling symlink included, is at the path. */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Every entry under a folder, without following symlinks: path to kind and content. */
function snapshot(root: string): Map<string, string> {
  const entries = new Map<string, string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      const key = relative(root, path);
      if (stat.isSymbolicLink()) entries.set(key, `link ${readlinkSync(path)}`);
      else if (stat.isDirectory()) {
        entries.set(key, "folder");
        walk(path);
      } else entries.set(key, `file ${createHash("sha256").update(readFileSync(path)).digest("hex")}`);
    }
  };
  walk(root);
  return entries;
}

function changes(before: Map<string, string>, after: Map<string, string>): string[] {
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].filter((key) => before.get(key) !== after.get(key)).map((key) => `${key}: ${before.get(key) ?? "absent"} -> ${after.get(key) ?? "absent"}`);
}

/** A repository with AGENTS.md, beside a folder outside it that holds a file and empty folders. */
function fixture(dir: string, name: string): { repo: string; outside: string } {
  const repo = join(dir, name, "repo");
  const outside = join(dir, name, "outside");
  mkdirSync(repo, { recursive: true });
  for (const folder of ["claude", "skills", "agents"]) mkdirSync(join(outside, folder), { recursive: true });
  writeFileSync(join(outside, "notes.txt"), "a file outside the repository\n");
  writeFileSync(join(repo, "AGENTS.md"), "# Agents\n");
  return { repo, outside };
}

function link(repo: string, rel: string, target: string): void {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  symlinkSync(target, join(repo, rel));
}

const find = (ops: LinkOp[], kind: LinkOp["kind"], path: string) => ops.find((op) => op.kind === kind && op.path === path);

/** Links to this store's skills in the repository, outside .git, that the .gitignore block does not name. */
function unignored(repo: string): string[] {
  const file = join(repo, ".gitignore");
  const listed = new Set(present(file) && lstatSync(file).isFile() ? readFileSync(file, "utf8").split("\n") : []);
  return [...snapshot(repo)]
    .filter(([key, value]) => key !== ".git" && !key.startsWith(".git/") && value.startsWith(`link ${join(ROOT, "skills")}`) && !listed.has(`/${key}`))
    .map(([key]) => key);
}

export async function skillLinkChecks(): Promise<void> {
  const skill = firstPartySkillIds()[0];
  assert(skill, "the store lists no first-party skill to link");
  const dir = mkdtempSync(join(tmpdir(), "agent-sync-skill-links-"));
  const apply = (repo: string) => applyLinks(planLinks(repo, { skills: [skill], guardrails: true }));
  try {
    // A plain repository: everything is made inside it, and a second plan has nothing to do.
    {
      const { repo } = fixture(dir, "plain");
      const done = apply(repo);
      assert(done.every((op) => op.status !== "kept"), `a plain repository kept something back: ${JSON.stringify(done)}`);
      for (const folder of [".claude/skills", ".agents/skills"]) {
        assert(readlinkSync(join(repo, folder, skill)) === join(ROOT, "skills", skill), `${folder}/${skill} was not linked to the store`);
      }
      const ignore = readFileSync(join(repo, ".gitignore"), "utf8");
      assert(ignore.includes(LINKS_BEGIN) && ignore.includes(`/.claude/skills/${skill}`) && ignore.includes(`/.agents/skills/${skill}`), "the links were not kept out of Git");
      assert(readFileSync(join(repo, "CLAUDE.md"), "utf8") === "@AGENTS.md\n" && present(join(repo, ".claude", "settings.json")), "CLAUDE.md or the guardrails were not created");
      const again = planLinks(repo, { skills: [skill], guardrails: true }).ops;
      assert(again.every((op) => op.status === "present" || op.status === "skip"), `a second plan wanted changes: ${JSON.stringify(again)}`);
    }

    // A symlinked agent folder that leads out of the repository, relative or absolute, or
    // through another symlink: nothing is made there, and the other agent folder still is.
    const folderCases: Array<{ name: string; rel: string; target: (outside: string) => string; refused: string; other: string }> = [
      { name: "claude-dir", rel: ".claude", target: () => "../outside/claude", refused: ".claude/skills", other: ".agents/skills" },
      { name: "claude-skills", rel: ".claude/skills", target: () => "../../outside/skills", refused: ".claude/skills", other: ".agents/skills" },
      { name: "agents-dir", rel: ".agents", target: () => "../outside/agents", refused: ".agents/skills", other: ".claude/skills" },
      { name: "agents-skills", rel: ".agents/skills", target: () => "../../outside/skills", refused: ".agents/skills", other: ".claude/skills" },
      { name: "claude-absolute", rel: ".claude", target: (outside) => join(outside, "claude"), refused: ".claude/skills", other: ".agents/skills" },
      { name: "claude-dangling", rel: ".claude", target: () => "../outside/missing", refused: ".claude/skills", other: ".agents/skills" },
    ];
    for (const item of folderCases) {
      const { repo, outside } = fixture(dir, item.name);
      link(repo, item.rel, item.target(outside));
      const before = snapshot(outside);
      const done = apply(repo);
      const moved = changes(before, snapshot(outside));
      assert(moved.length === 0, `skills link made something outside the repository through a symlinked ${item.rel}: ${moved.join("; ")}`);
      assert(find(done, "link", `${item.refused}/${skill}`)?.status === "kept", `a symlinked ${item.rel} did not keep the link back: ${JSON.stringify(done)}`);
      assert(present(join(repo, item.other, skill)), `a symlinked ${item.rel} stopped ${item.other} being linked`);
      if (item.rel === ".claude") assert(find(done, "guardrails", ".claude/settings.json")?.status === "kept", "the guardrails were planned through a symlinked .claude");
    }
    {
      // A chain of symlinks inside the repository that ends outside it.
      const { repo, outside } = fixture(dir, "chain");
      link(repo, "config", "../outside/claude");
      link(repo, ".claude", "config");
      const before = snapshot(outside);
      const done = apply(repo);
      assert(changes(before, snapshot(outside)).length === 0 && find(done, "link", `.claude/skills/${skill}`)?.status === "kept", "a chain of symlinks took a link out of the repository");
    }

    // An agent folder reached through a symlink that stays inside the repository: the
    // .gitignore block names each link by its plain path, which Git would not match there, so
    // nothing is linked through it. The guardrails may follow `.claude` inside the repository,
    // but nothing is made inside .git.
    const insideCases: Array<{ name: string; setup: (repo: string) => void; refused: string; other: string; guardrails: LinkOp["status"] }> = [
      { name: "claude-in-repo", setup: (repo) => { mkdirSync(join(repo, "shared")); link(repo, ".claude", "shared"); }, refused: ".claude/skills", other: ".agents/skills", guardrails: "create" },
      { name: "skills-to-root", setup: (repo) => link(repo, ".claude/skills", ".."), refused: ".claude/skills", other: ".agents/skills", guardrails: "create" },
      { name: "agents-share-claude", setup: (repo) => { mkdirSync(join(repo, ".claude", "skills"), { recursive: true }); link(repo, ".agents/skills", "../.claude/skills"); }, refused: ".agents/skills", other: ".claude/skills", guardrails: "create" },
      { name: "claude-into-git", setup: (repo) => { mkdirSync(join(repo, ".git")); link(repo, ".claude", ".git"); }, refused: ".claude/skills", other: ".agents/skills", guardrails: "kept" },
    ];
    for (const item of insideCases) {
      const { repo } = fixture(dir, item.name);
      item.setup(repo);
      let done: LinkOp[] = [];
      try {
        done = apply(repo);
      } catch (error) {
        assert(false, `skills link failed on ${item.name}: ${(error as Error).message}`);
      }
      assert(find(done, "link", `${item.refused}/${skill}`)?.status === "kept", `${item.name}: ${item.refused} reached through a symlink did not keep the link back: ${JSON.stringify(done)}`);
      assert(present(join(repo, item.other, skill)), `${item.name}: ${item.other} was not linked`);
      const loose = unignored(repo);
      assert(loose.length === 0, `${item.name}: links were made where the .gitignore block does not name them: ${loose.join(", ")}`);
      const guardrails = find(done, "guardrails", ".claude/settings.json")?.status;
      assert(guardrails === item.guardrails, `${item.name}: the guardrails were ${guardrails}, not ${item.guardrails}`);
      assert(!present(join(repo, ".git", "skills")) && !present(join(repo, ".git", "settings.json")), `${item.name}: something was made inside .git`);
    }

    // CLAUDE.md, .gitignore and .claude/settings.json are never written through a symlink,
    // to a file outside the repository or to one that is not there yet.
    for (const rel of ["CLAUDE.md", ".gitignore", ".claude/settings.json"]) {
      for (const [kind, name] of [["file", "notes.txt"], ["missing file", "created.txt"]]) {
        const { repo, outside } = fixture(dir, `${rel.replace(/[^A-Za-z]/gu, "-")}-${name}`);
        link(repo, rel, join(relative(dirname(join(repo, rel)), outside), name));
        const before = snapshot(outside);
        let done: LinkOp[] = [];
        try {
          done = apply(repo);
        } catch (error) {
          assert(false, `skills link failed on a symlinked ${rel}: ${(error as Error).message}`);
        }
        const moved = changes(before, snapshot(outside));
        assert(moved.length === 0, `skills link wrote through a symlinked ${rel} to a ${kind} outside the repository: ${moved.join("; ")}`);
        if (rel === ".gitignore") {
          assert(find(done, "gitignore", ".gitignore")?.status === "kept", "a symlinked .gitignore was not kept back");
          assert(!present(join(repo, ".claude", "skills", skill)) && !present(join(repo, ".agents", "skills", skill)), "a link was made that a symlinked .gitignore cannot keep out of Git");
        } else {
          assert(find(done, rel === "CLAUDE.md" ? "claude-md" : "guardrails", rel)?.status === "kept", `a symlinked ${rel} was not left alone`);
        }
      }
    }
    {
      // CLAUDE.md linked to AGENTS.md stays as it is: AGENTS.md does not import itself.
      const { repo } = fixture(dir, "claude-to-agents");
      link(repo, "CLAUDE.md", "AGENTS.md");
      apply(repo);
      assert(readFileSync(join(repo, "AGENTS.md"), "utf8") === "# Agents\n", "skills link wrote through CLAUDE.md into AGENTS.md");
    }

    // CLAUDE.md and AGENTS.md as `spec block` leaves them, each with the spec workflow block: an
    // import would make Claude read the block twice, so none is added, and the plan says why.
    {
      const { repo } = fixture(dir, "claude-has-block");
      writeFileSync(join(repo, "CLAUDE.md"), "# Claude\n");
      for (const args of [["spec", "init", "--repo", repo, "--apply"], ["spec", "block", "--repo", repo, "--apply"]]) {
        const run = runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), ...args], { cwd: ROOT, timeoutMs: 60_000 });
        assert(run.exitCode === 0, `agentctl ${args.join(" ")} failed: ${run.stdout}${run.stderr}`);
      }
      const claude = readFileSync(join(repo, "CLAUDE.md"), "utf8");
      assert(claude.includes(BLOCK_BEGIN) && readFileSync(join(repo, "AGENTS.md"), "utf8").includes(BLOCK_BEGIN), "spec block did not write the block into both files");
      const plan = planLinks(repo, { agents: ["claude"], skills: [skill] });
      const op = find(plan.ops, "claude-md", "CLAUDE.md");
      assert(op?.status === "skip" && op.detail.includes("the spec workflow block") && op.detail.includes("twice"), `skills link plans an import into a CLAUDE.md that has the spec block: ${JSON.stringify(op)}`);
      applyLinks(plan);
      assert(readFileSync(join(repo, "CLAUDE.md"), "utf8") === claude && !readManifest(repo).manifest.managed["CLAUDE.md#agent-sync:imports"], "skills link --apply added an import to a CLAUDE.md that has the spec block");
      // Without the block, the person's CLAUDE.md gets the import.
      writeFileSync(join(repo, "CLAUDE.md"), "# Claude\n");
      assert(find(planLinks(repo, { agents: ["claude"], skills: [skill] }).ops, "claude-md", "CLAUDE.md")?.status === "create", "a CLAUDE.md without the spec block no longer gets the import");
    }

    // No AGENTS.md: the plan names the commands that write the spec workflow, and they do. With no
    // instruction file at all they create AGENTS.md, which CLAUDE.md then imports; beside a
    // CLAUDE.md they write into CLAUDE.md, and no import is planned.
    for (const own of [false, true]) {
      const { repo } = fixture(dir, own ? "only-claude" : "no-instructions");
      rmSync(join(repo, "AGENTS.md"));
      if (own) writeFileSync(join(repo, "CLAUDE.md"), "# Claude\n");
      const hint = find(planLinks(repo, { agents: ["claude"], skills: [skill] }).ops, "claude-md", "CLAUDE.md");
      const commands = [...(hint?.detail ?? "").matchAll(/`agentctl ([^`]+)`/gu)].map((match) => match[1]);
      assert(hint?.status === "skip" && commands.length === 2 && commands[0] === "spec init --repo . --apply" && commands[1] === "spec block --repo . --apply", `the plan without AGENTS.md says: ${JSON.stringify(hint)}`);
      for (const command of commands) {
        const run = runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), ...command.split(" ")], { cwd: repo, timeoutMs: 60_000 });
        assert(run.exitCode === 0, `agentctl ${command}, as the plan says, failed: ${run.stdout}${run.stderr}`);
      }
      const after = find(planLinks(repo, { agents: ["claude"], skills: [skill] }).ops, "claude-md", "CLAUDE.md");
      if (own) {
        assert(!present(join(repo, "AGENTS.md")) && readFileSync(join(repo, "CLAUDE.md"), "utf8").includes(BLOCK_BEGIN) && hint.detail.includes("into CLAUDE.md"), `the plan beside CLAUDE.md did not say where the workflow goes: ${hint.detail}`);
        assert(after?.status === "skip" && !after.detail.includes("spec init"), `after the commands, the plan beside CLAUDE.md says: ${JSON.stringify(after)}`);
      } else {
        assert(readFileSync(join(repo, "AGENTS.md"), "utf8").includes(BLOCK_BEGIN) && hint.detail.includes("creates it"), `the commands the plan named did not create AGENTS.md: ${hint.detail}`);
        assert(after?.status === "create" && after.detail.includes("claude-md"), `after AGENTS.md exists, CLAUDE.md is not planned to import it: ${JSON.stringify(after)}`);
      }
    }

    // After --apply, skills link names the files to commit, and none once nothing changed.
    {
      const { repo } = fixture(dir, "commit");
      const cli = (...args: string[]) => runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "skills", "link", "--repo", repo, "--agents", "claude", "--skills", skill, "--guardrails", "--apply", ...args], { cwd: ROOT, timeoutMs: 60_000 });
      const first = cli("--json");
      const commit = (JSON.parse(first.stdout) as { commit: string[] }).commit;
      assert(first.exitCode === 0 && JSON.stringify(commit) === JSON.stringify(["CLAUDE.md", ".gitignore", ".claude/settings.json", MANIFEST_FILE]), `skills link --apply --json names these files to commit: ${JSON.stringify(commit)}`);
      const again = cli();
      assert(again.exitCode === 0 && again.stdout.includes("Applied for claude. None of the files Git keeps changed, so there is nothing new to commit.") && !again.stdout.includes("Commit "), `a second skills link --apply printed: ${again.stdout}`);
      rmSync(join(repo, "CLAUDE.md"));
      const recreated = cli();
      assert(recreated.stdout.includes("Commit CLAUDE.md.") && recreated.stdout.includes(".gitignore keeps them out of Git"), `skills link --apply after CLAUDE.md was removed printed: ${recreated.stdout}`);
      // A links block edited by hand is kept as it is, and then only its own lines are said to keep the links out.
      const ignore = join(repo, ".gitignore");
      writeFileSync(ignore, readFileSync(ignore, "utf8").replace(LINKS_BEGIN, `${LINKS_BEGIN}\n# kept by hand`));
      const edited = cli();
      assert(edited.exitCode === 0 && edited.stdout.includes("The .gitignore links block was not written, so only the lines .gitignore already has keep them out of Git.") && !edited.stdout.includes(".gitignore keeps them out of Git"), `skills link --apply beside a links block edited by hand printed: ${edited.stdout}`);
    }

    // A plan made before a symlink appeared is checked again when it is applied.
    {
      const { repo, outside } = fixture(dir, "stale");
      const plan = planLinks(repo, { skills: [skill], guardrails: true });
      link(repo, ".claude", "../outside/claude");
      const before = snapshot(outside);
      const done = applyLinks(plan);
      assert(changes(before, snapshot(outside)).length === 0, "a stale plan was applied through a symlinked .claude");
      assert(find(done, "link", `.claude/skills/${skill}`)?.status === "kept" && find(done, "guardrails", ".claude/settings.json")?.status === "kept", `a stale plan did not report the symlinked .claude: ${JSON.stringify(done)}`);
    }

    // A repository that does not exist is refused, and nothing is created for it.
    {
      const missing = join(dir, "missing", "repo");
      const done = apply(missing);
      assert(!present(join(dir, "missing")) && done.some((op) => op.status === "kept"), "skills link created a repository that does not exist");
    }

    // The command fails and the console warns, and neither writes outside the repository.
    {
      const { repo, outside } = fixture(dir, "cli");
      link(repo, ".claude", "../outside/claude");
      link(repo, "CLAUDE.md", "../outside/notes.txt");
      link(repo, ".gitignore", "../outside/notes.txt");
      const before = snapshot(outside);
      const run = runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "skills", "link", "--repo", repo, "--skills", skill, "--guardrails", "--apply", "--json"], { cwd: ROOT, timeoutMs: 60_000 });
      assert(run.exitCode === 1 && changes(before, snapshot(outside)).length === 0, `skills link --apply did not fail closed: exit ${run.exitCode} ${run.stderr}`);
    }
    {
      const workspace = join(dir, "workspace");
      const repo = join(workspace, "linked");
      const outside = join(dir, "console-outside");
      mkdirSync(join(repo, ".git"), { recursive: true });
      mkdirSync(join(outside, "claude"), { recursive: true });
      writeFileSync(join(outside, "notes.txt"), "a file outside the repository\n");
      writeFileSync(join(repo, "AGENTS.md"), "# Agents\n");
      link(repo, ".claude", join(outside, "claude"));
      link(repo, "CLAUDE.md", join(outside, "notes.txt"));
      const saved = process.env.CI_ROOT;
      process.env.CI_ROOT = workspace;
      try {
        const before = snapshot(outside);
        // The console links only the agents someone chose; here, the store's default ones.
        const result = await skillLinks("linked", projectLinkTargets().default_agents, true, true);
        assert(result.status === 200 && result.body.status === "warn" && changes(before, snapshot(outside)).length === 0, `the console's Link skills wrote outside the repository: ${JSON.stringify(result.body)}`);
      } finally {
        if (saved === undefined) delete process.env.CI_ROOT;
        else process.env.CI_ROOT = saved;
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
