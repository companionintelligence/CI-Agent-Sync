// The skill pack installer, run against synthetic packs: a local repository stands in for
// GitHub, so nothing leaves the machine.

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ROOT } from "./core.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function put(root: string, path: string, text: string): string {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

const skill = (name: string): string => `---\nname: ${name}\ndescription: synthetic\n---\n\n# ${name}\n`;

/** Install a synthetic pack holding `files` and `links` with a copy of the installer. */
function installPack(scratch: string, name: string, include: ReadonlyArray<string>, files: Record<string, string>, links: Record<string, string> = {}): { status: number | null; output: string; dest: string } {
  const base = join(scratch, name);
  const upstream = join(base, "upstream");
  const tool = join(base, "tool");
  const dest = join(base, "dest");
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: base, TMPDIR: process.env.TMPDIR,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.file://${upstream}.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/synthetic/pack.git",
  };
  for (const [path, text] of Object.entries(files)) put(upstream, path, text);
  for (const [path, target] of Object.entries(links)) {
    mkdirSync(dirname(join(upstream, path)), { recursive: true });
    symlinkSync(target, join(upstream, path));
  }
  const git = (...args: string[]): string => {
    const result = spawnSync("git", ["-C", upstream, ...args], { env, encoding: "utf8" });
    assert(result.status === 0, `git ${args[0]} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  git("init", "-q");
  git("config", "uploadpack.allowAnySHA1InWant", "true");
  git("add", "-A");
  git("commit", "-qm", "synthetic pack");
  mkdirSync(join(tool, "scripts"), { recursive: true });
  for (const script of ["install-skill-pack.mjs", "skill-pack-edits.mjs"]) copyFileSync(join(ROOT, "scripts", script), join(tool, "scripts", script));
  symlinkSync(join(ROOT, "node_modules"), join(tool, "node_modules"));
  put(tool, "integrations/skills.yaml", JSON.stringify({ upstream_skill_packs: [{ id: "synthetic-pack", repository: "synthetic/pack", pinned_commit: git("rev-parse", "HEAD"), targets: { claude: dest }, include, edits: { remove: ["__pycache__", "*.pyc"] } }] }));
  const run = spawnSync(process.execPath, [join(tool, "scripts", "install-skill-pack.mjs"), "synthetic-pack"], { env, encoding: "utf8", timeout: 60_000 });
  return { status: run.status, output: `${run.stdout}${run.stderr}`, dest };
}

export function skillPackChecks(): void {
  // The links these checks need take extra rights on Windows.
  if (process.platform === "win32") return;
  const scratch = mkdtempSync(join(tmpdir(), "agent-sync-pack-"));
  try {
    const victim = join(scratch, "victim");
    put(victim, "data.pyc", "synthetic\n");
    put(victim, "__pycache__/cached.pyc", "synthetic\n");
    put(victim, "notes.md", "---\nname: SYNTHETIC-PRIVATE-VALUE\n---\n");

    const plain = installPack(scratch, "plain", ["skills/demo"], { "skills/demo/SKILL.md": skill("demo"), "skills/demo/tool.py": "print()\n", "skills/demo/__pycache__/tool.pyc": "cache\n" });
    assert(plain.status === 0 && existsSync(join(plain.dest, "demo", "tool.py")) && !existsSync(join(plain.dest, "demo", "__pycache__")), `a plain pack did not install: ${plain.output}`);
    assert(readFileSync(join(plain.dest, "demo", "PROVENANCE.md"), "utf8").includes("pack: synthetic-pack"), "the install has no provenance");

    const nested = installPack(scratch, "nested", ["vendor/upstream/skills/demo"], { "vendor/upstream/skills/demo/SKILL.md": skill("demo"), "vendor/upstream/skills/demo/references/a.md": "# a\n" });
    assert(nested.status === 0 && existsSync(join(nested.dest, "demo", "references", "a.md")), `a skill folder below another folder did not install: ${nested.output}`);

    const cases: Array<[string, ReadonlyArray<string>, Record<string, string>, Record<string, string>]> = [
      ["folder-link", ["skills/demo"], { "skills/demo/SKILL.md": skill("demo") }, { "skills/demo/refs": victim }],
      ["nested-link", ["skills/demo"], { "skills/demo/SKILL.md": skill("demo") }, { "skills/demo/a/b/data": join(victim, "data.pyc") }],
      ["second-folder", ["skills/demo", "skills/other"], { "skills/demo/SKILL.md": skill("demo"), "skills/other/SKILL.md": skill("other") }, { "skills/other/inner": "SKILL.md" }],
      ["linked-skill-file", ["skills/demo"], { "skills/demo/readme.md": "x\n" }, { "skills/demo/SKILL.md": join(victim, "notes.md") }],
    ];
    for (const [name, include, files, links] of cases) {
      const run = installPack(scratch, name, include, files, links);
      assert(run.status !== 0 && run.output.includes("is a link or a submodule") && !existsSync(run.dest), `${name}: a pack with a link was not refused: ${run.output}`);
      assert(!run.output.includes("SYNTHETIC-PRIVATE-VALUE"), `${name}: the installer printed text from a linked file`);
      assert(existsSync(join(victim, "data.pyc")) && existsSync(join(victim, "__pycache__", "cached.pyc")), `${name}: files outside the pack were removed`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
