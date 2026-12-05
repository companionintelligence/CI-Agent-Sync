// The worktree registry (src/worktrees.ts) against a throwaway repository with real git:
// add, record, list, forget and prune; two writers at once; refusals; git failures; and the
// console's copy, which must carry no absolute path.

import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { worktreesPayload } from "./console-api.ts";
import { ROOT, commandPath, runCommand } from "./core.ts";
import {
  addWorktree,
  consoleWorktrees,
  forgetWorktree,
  gitCommonDir,
  listWorktrees,
  parseWorktreeArgs,
  parseWorktreeList,
  pruneWorktrees,
  readRegistry,
  recordWorktree,
  registryFile,
  updateRegistry,
  withRegistryLock,
  type WorktreeEntry,
  type WorktreeRow,
} from "./worktrees.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// Git with a fixed identity and no hooks or signing, whatever the user's config says.
function git(cwd: string, ...args: string[]): string {
  const result = runCommand("git", ["-C", cwd, "-c", "user.name=Agent Sync Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { timeoutMs: 30_000 });
  assert(result.exitCode === 0, `git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

function entries(file: string): WorktreeEntry[] {
  const read = readRegistry(file);
  assert(!("error" in read), `the registry could not be read: ${"error" in read ? read.error : ""}`);
  return read.entries;
}

function rows(repo: string): WorktreeRow[] {
  const listed = listWorktrees(repo);
  assert(!("error" in listed), `listing failed: ${"error" in listed ? listed.error : ""}`);
  return listed.rows;
}

function stateOf(list: WorktreeRow[], path: string): string | undefined {
  return list.find((row) => row.path === path)?.state;
}

/** Every string in a JSON value. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

function noPaths(value: unknown, folders: string[], what: string): void {
  const text = JSON.stringify(value);
  const absolute = strings(value).filter((item) => /(^|[\s"'`(=:])(\/[\w.~-]+){2,}/u.test(item) || /^[A-Za-z]:[\\/]/u.test(item));
  assert(absolute.length === 0, `${what} carries an absolute path: ${absolute.join(" | ")}`);
  const home = homedir();
  for (const folder of [...folders, tmpdir(), realpathSync(tmpdir()), ...(home.length > 1 ? [home] : [])]) assert(!text.includes(folder), `${what} names a private folder`);
}

function agentctl(cwd: string, ...args: string[]): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "worktrees", ...args], { cwd, env: process.env, encoding: "utf8", timeout: 60_000 });
}

function exited(child: ReturnType<typeof spawn>): Promise<{ code: number | null; stderr: string }> {
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  return new Promise((resolveExit) => child.once("close", (code) => resolveExit({ code, stderr })));
}

function parserChecks(): void {
  const nul = parseWorktreeList("worktree /r\0HEAD 1111111\0branch refs/heads/main\0\0worktree /w\0HEAD 2222222\0detached\0locked because\0prunable gitdir file points to non-existent location\0\0", true);
  assert(nul.length === 2 && nul[0].main && nul[0].branch === "main" && !nul[1].main && nul[1].detached && nul[1].locked && nul[1].prunable && nul[1].head === "2222222", `the -z worktree list was misread: ${JSON.stringify(nul)}`);
  const lines = parseWorktreeList("worktree /r\nbare\n\nworktree /w x\nHEAD 3333333\nbranch refs/heads/agent/a b\n", false);
  assert(lines.length === 2 && lines[0].bare && lines[1].path === "/w x" && lines[1].branch === "agent/a b", `the line worktree list was misread: ${JSON.stringify(lines)}`);
  const inline = parseWorktreeArgs(["../x", "--why=a = b", "--agent", "codex", "--json"]);
  assert(inline.values.get("--why") === "a = b" && inline.values.get("--agent") === "codex" && inline.json && inline.positional.join() === "../x" && inline.problems.length === 0, `inline values were misread: ${JSON.stringify([...inline.values])}`);
  const missing = parseWorktreeArgs(["--why", "--json", "--nope"]);
  assert(missing.problems.includes("--why needs a value") && missing.json && missing.problems.includes("unknown option --nope"), `a missing value was not reported: ${missing.problems.join("; ")}`);
}

/** No worktree is made in .git, and a registry reached through a link is neither read nor written. */
function placeChecks(base: string): void {
  const repo = join(base, "places", "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q");
  git(repo, "commit", "-q", "--allow-empty", "-m", "start");
  symlinkSync(".git", join(repo, "history"));
  const add = (path: string) => addWorktree(repo, { path, branch: "agent/placed", agent: "codex", why: "Somewhere it may not be" });
  for (const path of [".git/placed", "history/placed"]) {
    const made = add(path);
    assert(!made.ok && made.message.endsWith("is inside .git; a worktree is not made there"), `a worktree was made at ${path}: ${made.message}`);
  }
  assert(git(repo, "branch", "--list", "agent/placed") === "" && !existsSync(join(repo, ".git", "placed")), "a refused worktree left something behind");

  const registry = registryFile(join(repo, ".git"));
  const away = join(base, "places", "away");
  mkdirSync(away);
  const refused = (what: string, outcome: { ok: boolean; message: string }) => assert(!outcome.ok && outcome.message.includes("is a symbolic link; the worktree registry"), `${what}: ${outcome.message}`);
  symlinkSync(away, dirname(registry));
  refused("add with a linked registry folder", add("../placed"));
  assert(!existsSync(join(base, "places", "placed")) && readdirSync(away).length === 0, "a worktree or a registry was made through a linked folder");
  const listed = listWorktrees(repo);
  assert(!("error" in listed) && listed.problem?.includes("is a symbolic link"), `list read a linked registry folder: ${JSON.stringify(listed)}`);
  unlinkSync(dirname(registry));
  mkdirSync(dirname(registry));
  const kept = `${JSON.stringify({ version: 1, worktrees: [{ path: join(base, "places", "gone") }] })}\n`;
  writeFileSync(join(away, "registry.json"), kept);
  symlinkSync(join(away, "registry.json"), registry);
  const read = readRegistry(registry);
  assert("error" in read && read.error.includes("is a symbolic link"), `a linked registry was read: ${JSON.stringify(read)}`);
  refused("prune with a linked registry", pruneWorktrees(repo));
  assert(readFileSync(join(away, "registry.json"), "utf8") === kept, "a linked registry was written");
  unlinkSync(registry);
  symlinkSync(join(away, "lock"), `${registry}.lock`);
  refused("prune with a linked lock", pruneWorktrees(repo));
  assert(!existsSync(join(away, "lock")) && !existsSync(registry), "a linked lock file was used");
}

export async function worktreeChecks(): Promise<string[]> {
  parserChecks();
  const skipped: string[] = [];
  const base = realpathSync(mkdtempSync(join(tmpdir(), "agent-sync-worktrees-")));
  // Git must not find a repository above the test folder.
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = dirname(base);
  try {
    // Three folders down, so a worktree beside `base` is more than two folders up.
    const parent = join(base, "nest", "one");
    const repo = join(parent, "repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q");
    git(repo, "commit", "-q", "--allow-empty", "-m", "start");
    const headCommit = git(repo, "rev-parse", "HEAD").trim();
    const mainBranch = git(repo, "branch", "--show-current").trim();
    const registry = registryFile(join(repo, ".git"));
    const common = gitCommonDir(repo);
    assert("dir" in common && registryFile(common.dir) === registry, `the registry is not in the common git folder: ${JSON.stringify(common)}`);

    // add: a worktree on a new branch from HEAD, recorded with who made it and why.
    const now = new Date("2026-01-02T03:04:05.000Z");
    const wtOne = join(parent, "wt-one");
    const one = addWorktree(repo, { path: "../wt-one", branch: "agent/one", agent: "claude-code", why: "  Try the first idea  ", now });
    assert(one.ok && existsSync(join(wtOne, ".git")), `add failed: ${one.message}`);
    assert(git(repo, "branch", "--list", "agent/one").includes("agent/one"), "add made no branch");
    const added = entries(registry);
    assert(added.length === 1 && added[0].path === wtOne && added[0].branch === "agent/one" && added[0].base === "HEAD" && added[0].agent === "claude-code" && added[0].why === "Try the first idea" && added[0].created_at === now.toISOString(), `add recorded ${JSON.stringify(added)}`);
    // The base as given, and the commit it named: HEAD moves on, the record does not.
    assert(added[0].base_commit === headCommit && one.entry?.base_commit === headCommit, `add recorded base commit ${added[0].base_commit}, not ${headCommit}`);
    assert(git(repo, "status", "--porcelain") === "", "the registry shows up in git status");

    // Refused before anything is made: an existing path, a bad or taken branch, a base that is
    // not a commit, a missing or multi-line why, an agent name with a space.
    writeFileSync(join(parent, "a-file"), "");
    const refusals: Array<[string, { path: string; branch: string; base?: string; agent?: string; why?: string }, string]> = [
      ["an existing folder", { path: "../wt-one", branch: "agent/again" }, "already exists"],
      ["an existing file", { path: join(parent, "a-file"), branch: "agent/again" }, "already exists"],
      ["a bad branch name", { path: "../wt-bad", branch: "bad..name" }, "not a valid branch name"],
      ["a branch name like an option", { path: "../wt-bad", branch: "-b" }, "not a valid branch name"],
      ["a branch shorthand", { path: "../wt-bad", branch: "@{-1}" }, "not a valid branch name"],
      ["a taken branch", { path: "../wt-bad", branch: "agent/one" }, "already exists"],
      ["a base that is not a commit", { path: "../wt-bad", branch: "agent/bad", base: "no-such-ref" }, "is not a commit"],
      ["a base like an option", { path: "../wt-bad", branch: "agent/bad", base: "--orphan" }, "is not a commit"],
      ["no why", { path: "../wt-bad", branch: "agent/bad", why: "  " }, "--why"],
      ["a two-line why", { path: "../wt-bad", branch: "agent/bad", why: "one\ntwo" }, "one line"],
      ["an agent with a space", { path: "../wt-bad", branch: "agent/bad", agent: "two words" }, "--agent"],
    ];
    for (const [name, options, said] of refusals) {
      const outcome = addWorktree(repo, { agent: "codex", why: "A refused worktree", ...options });
      assert(!outcome.ok && outcome.message.includes(said), `${name} was not refused as expected: ${outcome.message}`);
    }
    assert(!existsSync(join(parent, "wt-bad")) && !git(repo, "branch", "--list", "agent/bad", "agent/again").trim(), "a refused add left a folder or a branch");
    assert(entries(registry).length === 1, "a refused add changed the registry");

    // record: a worktree made with plain git is unregistered until it is recorded.
    const wtTwo = join(parent, "wt-two");
    git(repo, "worktree", "add", "-q", "-b", "agent/two", wtTwo);
    const before = rows(repo);
    assert(stateOf(before, repo) === "main" && stateOf(before, wtOne) === "registered" && stateOf(before, wtTwo) === "unregistered", `list marked ${JSON.stringify(before.map((row) => [row.path, row.state]))}`);
    const notCommit = recordWorktree(repo, { path: wtTwo, agent: "codex", why: "Second idea", base: "no-such-ref" });
    assert(!notCommit.ok && notCommit.message.includes("is not a commit") && entries(registry).length === 1, `record took a base that is not a commit: ${notCommit.message}`);
    const recorded = recordWorktree(repo, { path: wtTwo, agent: "codex", why: "Second idea", base: mainBranch });
    assert(recorded.ok && recorded.entry?.branch === "agent/two" && recorded.entry.base === mainBranch && recorded.entry.base_commit === headCommit, `record failed: ${recorded.message}`);
    // Recording again replaces who and why, and keeps when it was made and from what.
    const again = recordWorktree(repo, { path: "../wt-two", agent: "person", why: "Taken over", now: new Date(Date.now() + 60_000) });
    const two = entries(registry).find((entry) => entry.path === wtTwo);
    assert(again.ok && entries(registry).length === 2 && two?.agent === "person" && two.why === "Taken over" && two.base === mainBranch && two.base_commit === headCommit && two.created_at === recorded.entry?.created_at, `recording again went wrong: ${JSON.stringify(two)}`);
    // What record reports is what it stored, in process and as --json.
    assert(JSON.stringify(again.entry) === JSON.stringify(two), `record reported ${JSON.stringify(again.entry)} but stored ${JSON.stringify(two)}`);
    const againCli = agentctl(repo, "record", "../wt-two", "--agent", "codex", "--why", "Re-recorded", "--json");
    const reported = JSON.parse(againCli.stdout).entry;
    const stored = entries(registry).find((entry) => entry.path === wtTwo);
    assert(againCli.status === 0 && JSON.stringify(reported) === JSON.stringify(stored) && reported.created_at === recorded.entry?.created_at && reported.base === mainBranch, `record --json reported ${JSON.stringify(reported)} but stored ${JSON.stringify(stored)}`);
    // Only linked worktrees: not the main checkout, nor a folder git does not list.
    const plain = join(base, "plain");
    mkdirSync(plain);
    assert(!recordWorktree(repo, { path: repo, agent: "codex", why: "The main checkout" }).ok, "the main checkout was recorded");
    assert(!recordWorktree(repo, { path: plain, agent: "codex", why: "Not a worktree" }).ok, "a plain folder was recorded");
    // Every worktree shares the registry.
    assert(stateOf(rows(wtOne), wtTwo) === "registered", "a worktree sees a different registry");

    // Two agents recording at once both keep their entries: two CLI processes, then two
    // processes that each write many times, started at the same moment.
    const wtA = join(parent, "wt-a");
    const wtB = join(parent, "wt-b");
    git(repo, "worktree", "add", "-q", "-b", "agent/a", wtA);
    git(repo, "worktree", "add", "-q", "-b", "agent/b", wtB);
    const cli = (path: string, agent: string) => spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "worktrees", "record", path, "--agent", agent, "--why", `Parallel work for ${agent}`, "--repo", repo], { cwd: ROOT, env: process.env, stdio: ["ignore", "ignore", "pipe"] });
    const [a, b] = await Promise.all([exited(cli(wtA, "agent-a")), exited(cli(wtB, "agent-b"))]);
    assert(a.code === 0 && b.code === 0, `a parallel record failed: ${a.stderr}${b.stderr}`);
    const both = entries(registry);
    assert(both.some((entry) => entry.path === wtA && entry.agent === "agent-a") && both.some((entry) => entry.path === wtB && entry.agent === "agent-b"), `a parallel record was lost: ${JSON.stringify(both.map((entry) => entry.agent))}`);
    const rounds = 25;
    const goAt = Date.now() + 2_500;
    const writer = (tag: string) =>
      spawn(
        process.execPath,
        [
          "--experimental-strip-types",
          "--no-warnings",
          "--input-type=module",
          "-e",
          `import { updateRegistry } from ${JSON.stringify(pathToFileURL(join(ROOT, "src", "worktrees.ts")).href)};
await new Promise((resolve) => setTimeout(resolve, Math.max(0, ${goAt} - Date.now())));
for (let index = 0; index < ${rounds}; index += 1) {
  updateRegistry(${JSON.stringify(registry)}, (list) => [...list, { path: ${JSON.stringify(join(base, "race"))} + "/${tag}-" + index, branch: "race/${tag}", base: "HEAD", agent: "${tag}", why: "race", created_at: new Date().toISOString() }]);
}`,
        ],
        { cwd: ROOT, env: process.env, stdio: ["ignore", "ignore", "pipe"] },
      );
    const raced = await Promise.all([exited(writer("left")), exited(writer("right"))]);
    assert(raced.every((result) => result.code === 0), `a racing writer failed: ${raced.map((result) => result.stderr).join("")}`);
    const afterRace = entries(registry);
    for (const tag of ["left", "right"]) {
      const kept = new Set(afterRace.filter((entry) => entry.agent === tag).map((entry) => entry.path));
      assert(kept.size === rounds, `${rounds - kept.size} of ${tag}'s ${rounds} entries were lost to a concurrent writer`);
    }
    assert(!existsSync(`${registry}.lock`), "the registry lock was left behind");

    // The lock: a live holder makes others wait and then give up; a dead or old one is cleared.
    const lock = `${registry}.lock`;
    writeFileSync(lock, `${process.pid} ${new Date().toISOString()}\n`);
    let waited = "";
    try {
      withRegistryLock(registry, () => undefined, 150);
    } catch (error) {
      waited = error instanceof Error ? error.message : String(error);
    }
    assert(waited.includes("another agentctl holds"), `a held lock was not respected: ${waited || "it was taken"}`);
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    assert(withRegistryLock(registry, () => "ran", 150) === "ran" && !existsSync(lock), "an old lock was not cleared");
    writeFileSync(lock, "2000000000 2026-01-01T00:00:00.000Z\n");
    assert(withRegistryLock(registry, () => "ran", 150) === "ran" && !existsSync(lock), "a lock whose process is gone was not cleared");

    // prune drops the entries whose folder is gone; git, its worktree list and the branches stay.
    rmSync(wtTwo, { recursive: true, force: true });
    assert(stateOf(rows(repo), wtTwo) === "missing", "a removed worktree was not marked missing");
    const pruned = pruneWorktrees(repo);
    assert(pruned.ok && pruned.dropped?.length === 1 + 2 * rounds && pruned.dropped.some((entry) => entry.path === wtTwo), `prune dropped ${pruned.dropped?.length}: ${pruned.message}`);
    assert(git(repo, "branch", "--list", "agent/two").includes("agent/two") && git(repo, "worktree", "list", "--porcelain").includes(wtTwo), "prune changed git's branches or worktree list");
    assert(entries(registry).map((entry) => entry.path).sort().join() === [wtA, wtB, wtOne].sort().join(), `prune kept ${entries(registry).map((entry) => entry.path).join()}`);
    assert(pruneWorktrees(repo).message === "every recorded worktree still exists", "a second prune dropped more");

    // forget drops one entry and nothing else.
    const forgot = forgetWorktree(repo, "../wt-one");
    assert(forgot.ok && existsSync(wtOne) && git(repo, "branch", "--list", "agent/one").includes("agent/one") && !entries(registry).some((entry) => entry.path === wtOne), `forget went wrong: ${forgot.message}`);
    assert(!forgetWorktree(repo, "../wt-one").ok, "forgetting an unknown worktree succeeded");
    assert(stateOf(rows(repo), wtOne) === "unregistered", "a forgotten worktree is not listed as unregistered");

    // An entry for a folder git no longer lists is marked, not dropped.
    updateRegistry(registry, (list) => [...list, { path: plain, branch: "", base: "", base_commit: "", agent: "codex", why: "Old", created_at: now.toISOString() }]);
    assert(stateOf(rows(repo), plain) === "orphaned", "an entry git does not list was not marked orphaned");

    // Hand edits survive every change: a top-level note, a field this version does not know
    // and an entry it cannot use (a relative path) stay as written through a new entry, a
    // replaced one, a dropped one and a prune. list counts the entry it cannot use.
    const edited = JSON.parse(readFileSync(registry, "utf8"));
    edited.note = "Kept by hand";
    edited.worktrees.find((item: any) => item.path === wtB).ticket = "CI-42";
    edited.worktrees.push({ path: "../wt-manual", branch: "me/manual", agent: "person", why: "A hand-written entry with a relative path" });
    writeFileSync(registry, `${JSON.stringify(edited, null, 2)}\n`);
    assert(recordWorktree(repo, { path: wtOne, agent: "person", why: "Recorded beside hand edits" }).ok, "recording beside hand edits failed");
    assert(recordWorktree(repo, { path: wtB, agent: "agent-b", why: "Parallel work for agent-b, edited" }).ok, "recording over a hand-edited entry failed");
    assert(forgetWorktree(repo, wtOne).ok && pruneWorktrees(repo).ok, "forget or prune beside hand edits failed");
    const kept = JSON.parse(readFileSync(registry, "utf8"));
    const keptB = kept.worktrees.find((item: any) => item.path === wtB);
    assert(kept.note === "Kept by hand" && kept.version === 1, `a change dropped the registry's own fields: ${JSON.stringify(Object.keys(kept))}`);
    assert(keptB?.ticket === "CI-42" && keptB.why === "Parallel work for agent-b, edited", `a replaced entry lost a field: ${JSON.stringify(keptB)}`);
    assert(kept.worktrees.some((item: any) => item.path === "../wt-manual" && item.why === "A hand-written entry with a relative path"), "an entry without an absolute path was dropped");
    assert(!kept.worktrees.some((item: any) => item.path === wtOne), "forget left its entry");
    const withIgnored = listWorktrees(repo);
    assert(!("error" in withIgnored) && withIgnored.ignored === 1 && !withIgnored.rows.some((row) => row.branch === "me/manual"), "list did not count the entry it cannot use");

    // The command line: usage errors exit 2, failures 1, and --json is JSON.
    assert(agentctl(repo).status === 2 && agentctl(repo, "nope").status === 2, "a missing or unknown subcommand did not exit 2");
    const forms = agentctl(repo, "help").stdout.split("\n").filter((line) => line.startsWith("  agentctl worktrees ")), top = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "--help"], { encoding: "utf8", timeout: 60_000 }).stdout;
    assert(forms.length === 5 && forms.every((form) => top.includes(form)), `agentctl --help does not give each form agentctl worktrees help gives: ${forms.filter((form) => !top.includes(form)).join(" | ") || "none found"}`);
    assert(agentctl(repo, "add", "../x", "--branch", "agent/x", "--agent", "codex").status === 2, "add without --why did not exit 2");
    assert(agentctl(repo, "list", "--branch", "x").status === 2 && agentctl(repo, "list", "--json=yes").status === 2, "a flag that does not apply did not exit 2");
    const viaCli = agentctl(repo, "add", "../wt-cli", "--branch", "agent/cli", "--agent", "codex", "--why=Made from the command line", "--json");
    const viaCliBody = JSON.parse(viaCli.stdout);
    assert(viaCli.status === 0 && viaCliBody.status === "ok" && viaCliBody.entry.path === join(parent, "wt-cli") && viaCliBody.entry.why === "Made from the command line", `agentctl worktrees add failed: ${viaCli.stderr || viaCli.stdout}`);
    const refusedCli = agentctl(repo, "add", "../wt-cli", "--branch", "agent/cli2", "--agent", "codex", "--why", "Again");
    assert(refusedCli.status === 1 && refusedCli.stderr.includes("already exists"), "an existing path did not exit 1 from the command line");
    const listed = JSON.parse(agentctl(repo, "list", "--json").stdout);
    assert(listed.schema_version === 1 && listed.summary.main === 1 && listed.summary.registered === 3 && listed.summary.unregistered === 1 && listed.summary.missing === 1 && listed.summary.orphaned === 1, `list --json summarised ${JSON.stringify(listed.summary)}`);
    assert(listed.ignored === 1 && listed.status === "warn" && String(listed.problem).includes("no absolute path"), `list --json did not report the entry it cannot use: ${JSON.stringify([listed.status, listed.ignored, listed.problem])}`);
    const listedText = agentctl(repo, "list");
    assert(listedText.status === 0 && listedText.stdout.includes("1 entry in the registry has no absolute path") && listedText.stdout.includes(`from HEAD (${headCommit.slice(0, 7)})`), `list did not show the base or the kept entry: ${listedText.stdout}`);

    // Git failures are reported, never thrown: a folder that is not a repository, and a
    // worktree folder git cannot make.
    const notGit = listWorktrees(plain);
    assert("error" in notGit && notGit.error.includes("git rev-parse"), `a folder outside git was listed: ${JSON.stringify(notGit)}`);
    const notGitAdd = addWorktree(plain, { path: "wt", branch: "agent/none", agent: "codex", why: "Outside git" });
    assert(!notGitAdd.ok && notGitAdd.message.includes("git rev-parse"), `add outside git said: ${notGitAdd.message}`);
    const notGitList = agentctl(plain, "list");
    assert(notGitList.status === 1 && notGitList.stderr.includes("git rev-parse"), "list outside git did not exit 1");
    if (process.platform === "win32" || process.getuid?.() === 0) {
      skipped.push("worktrees add under a read-only folder (root and Windows can write there)");
    } else {
      const locked = join(base, "locked");
      mkdirSync(locked);
      chmodSync(locked, 0o500);
      try {
        const kept = entries(registry).length;
        const blocked = addWorktree(repo, { path: join(locked, "wt"), branch: "agent/blocked", agent: "codex", why: "Cannot be made" });
        assert(!blocked.ok && blocked.message.includes("git worktree add failed") && entries(registry).length === kept, `a failed git worktree add was not reported: ${blocked.message}`);
        if (git(repo, "branch", "--list", "agent/blocked").trim()) assert(blocked.message.includes("left the new branch agent/blocked behind"), "the branch git left behind was not named");
      } finally {
        chmodSync(locked, 0o700);
      }
    }

    // A registry that is not JSON: reported, never overwritten.
    const saved = readFileSync(registry, "utf8");
    writeFileSync(registry, "{ not json");
    const broken = recordWorktree(repo, { path: wtA, agent: "codex", why: "Broken registry" });
    const brokenList = listWorktrees(repo);
    assert(!broken.ok && broken.message.includes("not valid JSON") && readFileSync(registry, "utf8") === "{ not json", `a broken registry was not reported: ${broken.message}`);
    assert(!("error" in brokenList) && brokenList.problem?.includes("not valid JSON"), "list did not report a broken registry");
    const brokenView = await consoleWorktrees(repo);
    assert(brokenView.status === 200 && typeof (brokenView.body.registry as any).problem === "string", "the console did not report a broken registry");
    noPaths(brokenView.body, [base], "the console payload for a broken registry");
    writeFileSync(registry, saved);

    if (process.platform === "win32") skipped.push("worktrees in .git and linked registries (symbolic links need a privilege on Windows)");
    else placeChecks(base);

    // The console's copy: folder names and short relative paths, never an absolute path.
    const far = join(base, "far");
    git(repo, "worktree", "add", "-q", "-b", "agent/far", far);
    assert(recordWorktree(repo, { path: far, agent: "codex", why: `Read ${homedir()}/notes for this` }).ok, "the far worktree was not recorded");
    const view = await consoleWorktrees(repo);
    assert(view.status === 200, `the console payload failed: ${JSON.stringify(view.body)}`);
    noPaths(view.body, [base, parent, repo], "the console payload");
    const listedRows = view.body.worktrees as any[];
    const named = (name: string) => listedRows.find((row) => row.name === name);
    assert(named("repo")?.where === "." && named("repo")?.current === true && named("repo")?.state === "main", `the main checkout row is wrong: ${JSON.stringify(named("repo"))}`);
    assert(named("wt-a")?.where === "../wt-a" && named("wt-a")?.agent === "agent-a" && named("wt-a")?.head.length === 7, `a sibling worktree row is wrong: ${JSON.stringify(named("wt-a"))}`);
    assert(named("far")?.where === null && named("far")?.why === "Read ~/notes for this", `a far worktree row is wrong: ${JSON.stringify(named("far"))}`);
    assert(named("plain")?.state === "orphaned" && (view.body.summary as any).orphaned === 1, "the orphaned entry is missing from the console payload");
    assert((view.body.registry as any).ignored === 1 && named("wt-cli")?.base === "HEAD" && named("wt-cli")?.base_commit === headCommit.slice(0, 7), `the console payload lacks the base or the kept entry: ${JSON.stringify([view.body.registry, named("wt-cli")])}`);
    // A note naming a folder outside the checkout and the home folder is cut to its last part.
    assert(recordWorktree(repo, { path: wtA, agent: "agent-a", why: "Reproduce the crash from /opt/tools/bin/crasher" }).ok, "the note with a path was not recorded");
    const scrubbed = await consoleWorktrees(repo);
    assert((scrubbed.body.worktrees as any[]).find((row) => row.name === "wt-a")?.why === "Reproduce the crash from …/crasher", "a path in a note reached the console");
    noPaths(scrubbed.body, [base, parent, repo], "the console payload with a path in a note");

    // The console lists without blocking: with a git that takes 0.3 s a call, the event loop
    // keeps running meanwhile, and a git slower than the limit is reported, not waited for.
    if (process.platform === "win32") {
      skipped.push("the console's worktree listing with a slow git (the stand-in git is a shell script)");
    } else {
      const realGit = commandPath("git");
      assert(realGit, "git is not on PATH");
      const slowBin = join(base, "slow-bin");
      mkdirSync(slowBin);
      writeFileSync(join(slowBin, "git"), `#!/bin/sh\nsleep "\${SLOW_GIT_SECONDS:-0}"\nexec ${JSON.stringify(realGit)} "$@"\n`, { mode: 0o755 });
      const savedPath = process.env.PATH;
      process.env.PATH = `${slowBin}${delimiter}${savedPath ?? ""}`;
      process.env.SLOW_GIT_SECONDS = "0.3";
      try {
        let ticks = 0;
        const ticker = setInterval(() => {
          ticks += 1;
        }, 10);
        const slow = await consoleWorktrees(repo);
        clearInterval(ticker);
        assert(slow.status === 200 && ticks >= 20, `the console's git calls held the event loop: ${ticks} ticks while two 0.3 s git calls ran (status ${slow.status})`);
        process.env.SLOW_GIT_SECONDS = "5";
        const asked = Date.now();
        const late = await consoleWorktrees(repo, 300);
        const waited = Date.now() - asked;
        assert(late.status === 409 && String(late.body.message).includes("timed out") && waited < 3_000, `a slow git was waited for (${waited} ms): ${JSON.stringify(late.body)}`);
        noPaths(late.body, [base, parent, repo, slowBin], "the console's timeout message");
      } finally {
        if (savedPath === undefined) delete process.env.PATH;
        else process.env.PATH = savedPath;
        delete process.env.SLOW_GIT_SECONDS;
      }
    }
    const failed = await consoleWorktrees(plain);
    assert(failed.status === 409 && typeof failed.body.message === "string", `a folder outside git answered ${failed.status}`);
    noPaths(failed.body, [base, plain], "the console's git error");

    // Through the console route's own function: the scan picks the repository by id.
    const workspace = process.env.CI_ROOT;
    process.env.CI_ROOT = parent;
    try {
      const payload = await worktreesPayload("repo");
      assert(payload.status === 200 && (payload.body as any).repo?.id === "repo" && (payload.body as any).repo?.name === "repo", `worktreesPayload answered ${payload.status}`);
      noPaths(payload.body, [base, parent, repo], "the worktrees route");
      assert((await worktreesPayload("../repo")).status === 404 && (await worktreesPayload("no-such-repo")).status === 404, "an unknown repository id was answered");
    } finally {
      if (workspace === undefined) delete process.env.CI_ROOT;
      else process.env.CI_ROOT = workspace;
    }
  } finally {
    if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = ceiling;
    rmSync(base, { recursive: true, force: true });
  }
  return skipped;
}
