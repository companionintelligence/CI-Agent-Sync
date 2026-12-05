// Which Dafny `spec check`, `spec proof`, `spec toolchains`, a registry entry's `requires` and
// `npm run spec:containment` accept: the pinned release, from a recorded install whose every
// file still matches. The installs here are synthetic. Only the probe and containment checks
// run one: a shell script that prints a version.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { ROOT } from "./core.ts";
import { DAFNY_RECORD, dafnyAsset, dafnyPin, findDafny, type DafnyLookup, type DafnyPin } from "./dafny.ts";
import { runSpecPipeline } from "./spec-pipeline.ts";
import { entry } from "./spec-registry.test.ts";
import { checkEntries, toolchainsChecks } from "./verification.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const PIN: DafnyPin = { version: "4.11.0", sha256: { "dafny-4.11.0-arm64-macos-13.zip": "a".repeat(64), "dafny-4.11.0-x64-macos-13.zip": "b".repeat(64), "dafny-4.11.0-x64-ubuntu-22.04.zip": "c".repeat(64) } };
const ENTRY = "#!/bin/sh\necho synthetic\n";

function put(root: string, path: string, text: string, mode?: number): string {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  if (mode !== undefined) chmodSync(file, mode);
  return file;
}

/** A version folder as an install script leaves it, with its record. */
function install(cache: string, options: { pin?: DafnyPin; platform?: string; version?: string; entry?: string } = {}): string {
  const pin = options.pin ?? PIN;
  const version = options.version ?? pin.version;
  const folder = join(cache, "dafny", version);
  const files: Array<[string, string, number?]> = [["dafny/dafny", options.entry ?? ENTRY, 0o755], ["dafny/lib/prover.dll", "synthetic library\n"]];
  const asset = dafnyAsset(pin, options.platform ?? "darwin-arm64");
  assert(asset !== undefined, "the synthetic pin has no asset for the platform");
  for (const [path, text, mode] of files) put(folder, path, text, mode);
  put(folder, DAFNY_RECORD, [
    "# Installed by CI-Agent-Sync scripts/setup-toolchains.sh. Synthetic.",
    "tool=dafny",
    `version=${version}`,
    `asset=${asset.name} ${asset.sha256} https://example.invalid/${asset.name}`,
    ...files.map(([path, text]) => `file=${createHash("sha256").update(text).digest("hex")}  ./${path}`),
    "",
  ].join("\n"));
  return folder;
}

function lookupChecks(scratch: string): void {
  const home = join(scratch, "home");
  mkdirSync(home);
  let number = 0;
  const fresh = (): { cache: string; folder: string } => {
    const cache = join(scratch, `cache-${++number}`);
    return { cache, folder: install(cache) };
  };
  const find = (env: NodeJS.ProcessEnv, platform = "darwin-arm64"): DafnyLookup => findDafny({ env: { HOME: home, ...env }, platform, pin: PIN });
  const refused = (found: DafnyLookup, why: string, name: string): void => {
    assert("reason" in found && found.reason.includes(why), `${name}: ${JSON.stringify(found)}`);
    assert(!found.reason.includes(`${home}/`), `${name}: the reason prints the home folder: ${found.reason}`);
  };

  refused(find({}), "no recorded install of Dafny 4.11.0 at ~/.cache/ci-agent-sync/toolchains/dafny/4.11.0", "an empty cache");

  const good = fresh();
  const found = find({ CI_AGENT_SYNC_TOOLCHAINS: good.cache });
  assert("path" in found && found.path === join(realpathSync(good.folder), "dafny", "dafny"), `the recorded install was not accepted: ${JSON.stringify(found)}`);
  install(join(home, ".cache", "ci-agent-sync", "toolchains"));
  assert("path" in find({}), "the default cache was not used");

  // Only the pinned version counts, whatever else the cache holds.
  const older = join(scratch, "older");
  install(older, { version: "4.9.0" });
  refused(find({ CI_AGENT_SYNC_TOOLCHAINS: older }), "no recorded install of Dafny 4.11.0", "an older version");
  refused(find({ CI_AGENT_SYNC_TOOLCHAINS: good.cache }, "darwin-x64"), "was not installed from the pinned dafny-4.11.0-x64-macos-13.zip", "another platform's asset");
  refused(find({ CI_AGENT_SYNC_TOOLCHAINS: good.cache }, "linux-arm64"), "pins no Dafny 4.11.0 release asset for linux-arm64", "a platform without an asset");
  refused(find({ CI_AGENT_SYNC_TOOLCHAINS: good.cache }, "win32-x64"), "no recorded install of Dafny 4.11.0 is supported on win32-x64", "Windows");
  // A relative path is read from wherever the run starts, which may be the repository under check.
  refused(find({ CI_AGENT_SYNC_TOOLCHAINS: relative(process.cwd(), good.cache) }), "is not an absolute path", "a relative tool cache");

  const changes: Array<[string, string, (folder: string) => void]> = [
    ["no record", "has no install record", (folder) => unlinkSync(join(folder, DAFNY_RECORD))],
    ["another record", "has an install record that CI-Agent-Sync did not write", (folder) => put(folder, DAFNY_RECORD, "tool=dafny\nversion=4.11.0\n")],
    ["changed file", "dafny/lib/prover.dll, which no longer matches", (folder) => appendFileSync(join(folder, "dafny", "lib", "prover.dll"), "changed\n")],
    ["added file", "dafny/extra.dll, which its record does not list", (folder) => put(folder, "dafny/extra.dll", "added\n")],
    ["missing file", "is missing dafny/lib/prover.dll", (folder) => unlinkSync(join(folder, "dafny", "lib", "prover.dll"))],
    ["linked file", "dafny/lib/prover.dll, which is a link", (folder) => {
      const file = join(folder, "dafny", "lib", "prover.dll");
      unlinkSync(file);
      symlinkSync(put(scratch, "elsewhere.dll", "synthetic library\n"), file);
    }],
    ["entry not executable", "is not executable", (folder) => chmodSync(join(folder, "dafny", "dafny"), 0o644)],
  ];
  for (const [name, why, change] of changes) {
    const { cache, folder } = fresh();
    change(folder);
    refused(find({ CI_AGENT_SYNC_TOOLCHAINS: cache }), why, name);
  }
  const browsed = fresh();
  put(browsed.folder, "dafny/.DS_Store", "finder\n");
  assert("path" in find({ CI_AGENT_SYNC_TOOLCHAINS: browsed.cache }), "a Finder file made the install unusable");

  // DAFNY names an executable of a recorded install, directly or through a link, or nothing runs.
  const named = fresh();
  const empty = join(scratch, "no-cache");
  const direct = find({ CI_AGENT_SYNC_TOOLCHAINS: empty, DAFNY: join(named.folder, "dafny", "dafny") });
  assert("path" in direct, `DAFNY naming a recorded install was refused: ${JSON.stringify(direct)}`);
  symlinkSync(join(named.folder, "dafny", "dafny"), join(scratch, "dafny-link"));
  assert("path" in find({ CI_AGENT_SYNC_TOOLCHAINS: empty, DAFNY: join(scratch, "dafny-link") }), "DAFNY naming a link to a recorded install was refused");
  refused(find({ CI_AGENT_SYNC_TOOLCHAINS: good.cache, DAFNY: put(scratch, "bin/dafny", ENTRY, 0o755) }), "is not the dafny/dafny of a recorded install", "DAFNY naming a script");
  refused(find({ CI_AGENT_SYNC_TOOLCHAINS: good.cache, DAFNY: put(scratch, "loose/dafny/dafny", ENTRY, 0o755) }), "has no install record", "DAFNY naming an unrecorded folder");
  refused(find({ CI_AGENT_SYNC_TOOLCHAINS: good.cache, DAFNY: join(scratch, "absent") }), "which does not exist", "DAFNY naming nothing");
  refused(find({ CI_AGENT_SYNC_TOOLCHAINS: empty, DAFNY: relative(process.cwd(), join(named.folder, "dafny", "dafny")) }), "is not an absolute path", "a relative DAFNY");
}

/** `spec check` takes no Dafny from the repository, PATH or an unrecorded cache folder. */
async function proofStageChecks(scratch: string): Promise<void> {
  const repo = join(scratch, "repo");
  put(repo, "spec/plain.md", "# Plain\n\n## Story: Reading\n\n> As a reader, I want a note.\n\n### A note exists\n\n```quint\ntype Note = { size: int }\n```\n");
  put(repo, "node_modules/.bin/lsc", ENTRY, 0o755);
  put(repo, "node_modules/.bin/dafny", ENTRY, 0o755);
  const bin = join(scratch, "path-bin");
  put(bin, "dafny", ENTRY, 0o755);
  const cache = join(scratch, "stage-cache");
  // A version folder with no record, as an unpacked zip would leave.
  put(cache, "dafny/4.11.0/dafny/dafny", ENTRY, 0o755);

  const saved = { PATH: process.env.PATH, DAFNY: process.env.DAFNY, CI_AGENT_SYNC_TOOLCHAINS: process.env.CI_AGENT_SYNC_TOOLCHAINS };
  const proof = async (): Promise<{ status: string; reason: string }> => {
    const stage = (await runSpecPipeline(repo)).stages.find((item) => item.stage === "proof");
    assert(stage !== undefined, "the pipeline has no proof stage");
    assert(!stage.reason.includes(scratch), `the proof stage names a folder of this machine: ${stage.reason}`);
    return stage;
  };
  try {
    process.env.PATH = [bin, dirname(process.execPath)].join(delimiter);
    delete process.env.DAFNY;
    process.env.CI_AGENT_SYNC_TOOLCHAINS = cache;
    const unrecorded = await proof();
    assert(unrecorded.status === "skipped" && unrecorded.reason.includes("has no install record"), `an unrecorded Dafny made proof ${unrecorded.status}: ${unrecorded.reason}`);
    process.env.CI_AGENT_SYNC_TOOLCHAINS = join(scratch, "no-cache");
    const elsewhere = await proof();
    assert(elsewhere.status === "skipped" && elsewhere.reason.includes("no recorded install of Dafny"), `a Dafny from PATH or the repository made proof ${elsewhere.status}: ${elsewhere.reason}`);
    const pin = dafnyPin();
    const platform = `${process.platform}-${process.arch}`;
    if (pin !== undefined && dafnyAsset(pin, platform) !== undefined) {
      const recorded = join(scratch, "recorded-cache");
      install(recorded, { pin, platform });
      process.env.CI_AGENT_SYNC_TOOLCHAINS = recorded;
      const available = await proof();
      // The check runs no proof, so the stage stays skipped; its reason says the tools are there.
      assert(available.status === "skipped" && available.reason === "this check runs no proof (lsc and the pinned Dafny are installed)", `a recorded install did not count: ${available.status}, ${available.reason}`);
    }
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/**
 * `spec toolchains` and a registry entry that requires dafny run `dafny --version` from the
 * recorded install only. A dafny in the repository's node_modules/.bin or on PATH never runs.
 */
async function probeChecks(scratch: string): Promise<void> {
  const pin = dafnyPin();
  assert(pin !== undefined, "toolchains.yaml pins no Dafny");
  const platform = `${process.platform}-${process.arch}`;
  // Each stand-in adds its name to `ran` when it runs, and prints the pinned version.
  const ran = join(scratch, "probe-ran");
  const standIn = (name: string): string => `#!/bin/sh\necho ${name} >> '${ran}'\necho ${pin.version}\n`;
  const runs = (): string[] => (existsSync(ran) ? readFileSync(ran, "utf8").trim().split("\n") : []);
  const repo = join(scratch, "probe-repo");
  put(repo, "spec/a.txt", "x\n");
  put(repo, "node_modules/.bin/dafny", standIn("repository"), 0o755);
  const bin = join(scratch, "probe-path");
  put(bin, "dafny", standIn("path"), 0o755);
  const checked = join(scratch, "probe-entry-ran");
  put(repo, ".agent-configs/specs.toml", 'version = 1\nrepo = "dafny-probe"\n\n'
    + entry({ id: "proved", title: "Proved", kind: "algorithm", tool: "dafny", status: "checked", gate: "required", artefacts: ["spec/a.txt"], requires: ["dafny"], check: [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(checked)}, "ran")`] }));
  const listed = async () => (await toolchainsChecks({ repo, only: ["dafny"] })).find((check) => check.id === "toolchain.dafny");
  const proved = async () => (await checkEntries({ repo })).checks.find((check) => check.id === "spec.proved");

  const saved = { PATH: process.env.PATH, DAFNY: process.env.DAFNY, CI_AGENT_SYNC_TOOLCHAINS: process.env.CI_AGENT_SYNC_TOOLCHAINS };
  try {
    process.env.PATH = [bin, dirname(process.execPath)].join(delimiter);
    delete process.env.DAFNY;
    process.env.CI_AGENT_SYNC_TOOLCHAINS = join(scratch, "probe-no-cache");
    const missing = await listed();
    assert(missing?.status === "not-installed" && missing.detail.startsWith(`no recorded install of Dafny ${pin.version}`) && (missing.detail.match(/setup-toolchains\.sh/gu) ?? []).length <= 1, `spec toolchains took a Dafny that is not a recorded install: ${JSON.stringify(missing)}`);
    const unrun = await proved();
    assert(unrun?.status === "error" && unrun.detail.startsWith(`not run: missing toolchain dafny (no recorded install of Dafny ${pin.version}`), `an entry that requires dafny ran without a recorded install: ${JSON.stringify(unrun)}`);
    assert(runs().length === 0 && !existsSync(checked), `a Dafny from the repository or PATH ran: ${runs().join(", ")}`);
    if (dafnyAsset(pin, platform) !== undefined) {
      const recorded = join(scratch, "probe-cache");
      install(recorded, { pin, platform, entry: standIn("recorded") });
      process.env.CI_AGENT_SYNC_TOOLCHAINS = recorded;
      const found = await listed();
      assert(found?.status === "ok" && found.detail === `${pin.version} (pinned) at ${join(realpathSync(recorded), "dafny", pin.version, "dafny", "dafny")}`, `spec toolchains did not probe the recorded install: ${JSON.stringify(found)}`);
      const passed = await proved();
      assert(passed?.status === "ok" && existsSync(checked), `an entry that requires dafny did not run with a recorded install: ${JSON.stringify(passed)}`);
      assert(runs().length === 2 && runs().every((name) => name === "recorded"), `a Dafny other than the recorded install ran: ${runs().join(", ")}`);
    }
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/**
 * scripts/spec-containment.mjs runs only a recorded install, as `spec proof` does. Every run
 * here stops at Dafny, before lsc: there is no recorded install, DAFNY names a dafny that is
 * not one, or the recorded install reports another version.
 */
function containmentChecks(scratch: string): void {
  const pin = dafnyPin();
  assert(pin !== undefined, "toolchains.yaml pins no Dafny");
  const platform = `${process.platform}-${process.arch}`;
  const ran = join(scratch, "containment-ran");
  const standIn = (name: string, version: string): string => `#!/bin/sh\necho ${name} >> '${ran}'\necho ${version}\n`;
  const runs = (): string[] => (existsSync(ran) ? readFileSync(ran, "utf8").trim().split("\n") : []);
  const bin = join(scratch, "containment-path");
  const onPath = put(bin, "dafny", standIn("path", pin.version), 0o755);
  const containment = (env: NodeJS.ProcessEnv): { status: number | null; output: string } => {
    const result = spawnSync(process.execPath, [join(ROOT, "scripts", "spec-containment.mjs"), "--proof-only"], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, PATH: [bin, dirname(process.execPath)].join(delimiter), DAFNY: "", CI_AGENT_SYNC_TOOLCHAINS: join(scratch, "containment-no-cache"), ...env },
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  };

  const missing = containment({});
  assert(missing.status === 1 && missing.output.includes(`spec:containment: no recorded install of Dafny ${pin.version}`) && missing.output.includes("does not skip"), `spec:containment took a Dafny from PATH: exit ${missing.status}, ${missing.output}`);
  const named = containment({ DAFNY: onPath });
  assert(named.status === 1 && named.output.includes("which is not the dafny/dafny of a recorded install"), `spec:containment took the Dafny that DAFNY names without its record: exit ${named.status}, ${named.output}`);
  assert(runs().length === 0, `spec:containment ran a Dafny that is not a recorded install: ${runs().join(", ")}`);
  if (dafnyAsset(pin, platform) !== undefined) {
    const recorded = join(scratch, "containment-cache");
    const folder = install(recorded, { pin, platform, entry: standIn("recorded", "9.9.9") });
    const other = containment({ CI_AGENT_SYNC_TOOLCHAINS: recorded });
    assert(other.status === 1 && other.output.includes(`${join(realpathSync(folder), "dafny", "dafny")} reports Dafny 9.9.9; this check needs ${pin.version}`), `spec:containment did not run the recorded install, or went on with another version: exit ${other.status}, ${other.output}`);
    assert(runs().join() === "recorded", `spec:containment ran a Dafny other than the recorded install: ${runs().join(", ")}`);
  }
}

export async function dafnyChecks(): Promise<void> {
  const pin = dafnyPin();
  assert(pin !== undefined && ["darwin-arm64", "darwin-x64", "linux-x64"].every((platform) => dafnyAsset(pin, platform) !== undefined), "toolchains.yaml lost a pinned Dafny asset");
  const scratch = mkdtempSync(join(tmpdir(), "agent-sync-dafny-"));
  try {
    lookupChecks(scratch);
    await proofStageChecks(scratch);
    await probeChecks(scratch);
    containmentChecks(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
