// The spec-check workflow template (integrations/ci/spec-check.yml) and `agentctl ci init`.
// Returns notes for what it could not run on this machine.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { CI_TEMPLATE_FILE, CI_WORKFLOW, NODE_FLOOR, NODE_VERSION_FILES, ciTemplate, ciTemplateFrom, planCiInit } from "./ci-init.ts";
import { ROOT, commandPath, runCommand } from "./core.ts";
import { MANIFEST_FILE, readManifest, sha256Text } from "./managed-files.ts";
import { setupStatus } from "./repo-status.ts";
import { planUpgrade } from "./skills-upgrade.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

type Toolchain = { id: string; version: string; minimum?: string; install?: Array<{ channel: string; package?: string; integrity?: string }>; components?: Array<{ name: string; version: string; url?: string; sha256?: string | Record<string, string> }> };

/** The toolchains integrations/verification/toolchains.yaml pins, by id. */
function toolchainPin(id: string): Toolchain {
  const toolchains = (parseYaml(readFileSync(join(ROOT, "integrations", "verification", "toolchains.yaml"), "utf8")) as { toolchains: Toolchain[] }).toolchains;
  const found = toolchains.find((item) => item.id === id);
  assert(found, `toolchains.yaml has no ${id}`);
  return found;
}

/** Apalache, which carries TLC, as toolchains.yaml pins it with Quint. */
function apalachePin(): { version: string; url: string; sha256: string } {
  const found = toolchainPin("quint").components?.find((component) => component.name === "Apalache");
  assert(found && typeof found.url === "string" && typeof found.sha256 === "string", "toolchains.yaml pins no Apalache archive with Quint");
  return { version: found.version, url: found.url, sha256: found.sha256 };
}

function templateChecks(): void {
  const text = readFileSync(join(ROOT, CI_TEMPLATE_FILE), "utf8");
  const workflow = parseYaml(text) as any;
  assert(workflow && typeof workflow === "object" && workflow.jobs, "the workflow template does not parse as YAML");

  // Least privilege, and a run that cannot hang or pile up.
  assert(JSON.stringify(workflow.permissions) === JSON.stringify({ contents: "read" }), "the workflow asks for more than read access to contents");
  assert(!/secrets\./u.test(text) && !/\$\{\{\s*secrets/u.test(text), "the workflow reads a secret");
  assert(typeof workflow.concurrency?.group === "string" && workflow.concurrency.group.includes("github.ref"), "the workflow has no concurrency group");
  assert(Object.keys(workflow.on).join(",") === "workflow_dispatch", "the template adds an automatic trigger; that is the owner's decision (--triggers pr)");
  const jobs = Object.values(workflow.jobs) as any[];
  for (const job of jobs) {
    assert(Number.isInteger(job["timeout-minutes"]) && job["timeout-minutes"] > 0 && job["timeout-minutes"] <= 60, "a job has no timeout-minutes");
    assert(!job.permissions && !job.secrets, "a job widens permissions or passes secrets");
  }
  const steps = jobs.flatMap((job) => job.steps as any[]);
  const checkout = steps.find((step) => String(step.uses ?? "").startsWith("actions/checkout@"));
  assert(checkout?.with?.["persist-credentials"] === false, "the checkout leaves a credential in the repository");

  // Every action is pinned to a full commit, with the tag in a comment.
  const uses = text.split("\n").filter((line) => /^\s*(-\s*)?uses:/u.test(line));
  assert(uses.length >= 3, "the template lost its actions");
  for (const line of uses) assert(/uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+(\.\d+)*$/u.test(line), `an action is not pinned to a commit: ${line.trim()}`);
  const env = workflow.env as Record<string, string>;
  assert(/^[0-9a-f]{40}$/u.test(env.AGENT_SYNC_COMMIT) && env.AGENT_SYNC_REPOSITORY.startsWith("https://github.com/"), "CI Agent Sync is not fetched at a full commit");

  // Installs: scripts off, and every lockfile frozen; the exact versions, integrity and checksum
  // toolchains.yaml pins.
  for (const step of steps.filter((item) => typeof item.run === "string")) {
    const lines = (step.run as string).split("\n").filter((item) => !item.trim().startsWith("#"));
    for (const line of lines.filter((item) => /\bnpm (install|ci)\b/u.test(item))) assert(line.includes("--ignore-scripts"), `an npm install runs package scripts: ${line.trim()}`);
    for (const line of lines.filter((item) => /\b(pnpm|yarn|bun) install\b/u.test(item))) {
      assert(/ --(frozen-lockfile|immutable)\b/u.test(line) && / --(ignore-scripts|mode=skip-build)\b/u.test(line), `an install may change its lockfile or runs package scripts: ${line.trim()}`);
    }
  }
  const pin = toolchainPin;
  const expected: Record<string, [string, string]> = { QUINT_VERSION: ["quint", "@informalsystems/quint"], LEMMASCRIPT_VERSION: ["lemmascript", "lemmascript"], BOMBADIL_VERSION: ["bombadil", "@antithesishq/bombadil"], DAFNY_VERSION: ["dafny", ""] };
  for (const [name, [id, pkg]] of Object.entries(expected)) {
    assert(env[name] === pin(id).version, `${name} is ${env[name]}, but toolchains.yaml pins ${id} ${pin(id).version}`);
    if (!pkg) continue;
    const npm = pin(id).install?.find((channel) => channel.channel === "npm");
    assert(npm?.package === `${pkg}@${pin(id).version}` && npm.integrity, `toolchains.yaml has no npm pin for ${id}`);
    assert(text.includes(`pinned "${pkg}@\${${name}}" "${npm.integrity}"`), `the template does not check the integrity toolchains.yaml pins for ${pkg}`);
  }
  const evaluator = pin("quint").components?.find((component) => component.name === "Quint Rust evaluator");
  assert(evaluator && env.QUINT_EVALUATOR_VERSION === `v${evaluator.version}`, "the Quint evaluator version differs from toolchains.yaml");
  const archive = "quint_evaluator-x86_64-unknown-linux-gnu.tar.gz";
  const sums: Record<string, string> = typeof evaluator.sha256 === "object" ? evaluator.sha256 : {};
  assert(text.includes(`/${archive}"`) && text.includes(`echo "${sums[archive]}  $archive" | sha256sum --check -`), "the Quint evaluator is not checked against the sha256 toolchains.yaml pins");
  // TLC checks the step and leadsTo rules: it comes with Apalache and runs on Java.
  const apalache = apalachePin();
  const apalacheUrl = "https://github.com/apalache-mc/apalache/releases/download/v${APALACHE_VERSION}/apalache.tgz";
  assert(env.APALACHE_VERSION === apalache.version && apalacheUrl.replace("${APALACHE_VERSION}", apalache.version) === apalache.url, `APALACHE_VERSION is ${env.APALACHE_VERSION}, but toolchains.yaml pins Apalache ${apalache.version} from ${apalache.url}`);
  assert(text.includes(`"${apalacheUrl}"`) && text.includes(`echo "${apalache.sha256}  $apalache_archive" | sha256sum --check -`), "Apalache is not checked against the sha256 toolchains.yaml pins");
  const java = steps.find((step) => String(step.uses ?? "").startsWith("actions/setup-java@"));
  const javaVersion = pin("java").minimum;
  assert(java?.with?.distribution === "temurin" && String(java.with["java-version"]) === javaVersion, `the workflow does not set up Temurin ${javaVersion}, the Java toolchains.yaml names for TLC`);
  const order = [steps.findIndex((step) => String(step.uses ?? "").startsWith("actions/setup-node@")), steps.indexOf(java), steps.findIndex((step) => String(step.run ?? "").includes("spec check --repo . --frozen"))];
  assert(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], "Java is not set up after Node and before the spec check");
  const shown = steps.find((step) => step.name === "Show the toolchain versions");
  assert(String(shown?.run ?? "").includes(`java -version 2>&1 | grep -E 'version "${javaVersion}'`), `the workflow does not show that Java is ${javaVersion}`);
  assert(text.includes("spec check --repo . --frozen"), "the workflow does not run the frozen spec check");
  // The header says what fails the job and what is only reported.
  const header = text.slice(0, text.indexOf("\nname:")).split("\n").map((line) => line.replace(/^# ?/u, "")).join(" ");
  for (const claim of ["missing or does not decode", 'gate = "required" fails or cannot run', "skipped because Quint is missing", "replay, proof and explore", "has not been signed off", "only reported", '"advisory"']) {
    assert(header.includes(claim), `the workflow's header does not say what fails the job and what is only reported (it lacks "${claim}")`);
  }

  // The pr variant is the same file with the owner's triggers, on pushes to the branch it is given.
  const pr = parseYaml(ciTemplate(CI_WORKFLOW, "pr").content) as any;
  assert(Object.keys(pr.on).sort().join(",") === "pull_request,push,workflow_dispatch" && JSON.stringify(pr.on.push.branches) === JSON.stringify(["main"]), "the pr variant lost its triggers");
  assert(ciTemplate(CI_WORKFLOW, "pr").content.replace('  pull_request:\n  push:\n    branches: ["main"]\n', "") === text, "the pr variant changes more than the triggers");
  const release = parseYaml(ciTemplate(CI_WORKFLOW, "pr", "release/2.x").content) as any;
  assert(JSON.stringify(release.on.push.branches) === JSON.stringify(["release/2.x"]), "the pr variant does not run on pushes to the branch it is given");
}

const templatePin = (): string => String((parseYaml(readFileSync(join(ROOT, CI_TEMPLATE_FILE), "utf8")) as any).env.AGENT_SYNC_COMMIT);

/**
 * The workflow fetches CI Agent Sync at AGENT_SYNC_COMMIT, so the pin has to stay fetchable: a
 * commit on main, never one on a branch that is later squashed, rewritten or deleted. What the
 * workflow runs there has to exist too: a lockfile for `npm ci` and a `spec check` with --frozen.
 *
 * On CI this has to run, so a skip there fails: the store's workflows check out the whole history
 * for it. Elsewhere it is skipped with a note when the clone cannot tell: no git, no origin/main,
 * the pin not fetched, or an origin/main with no commit in common with this checkout (a clone of
 * another checkout whose main was rewritten since, or a shallow clone). That origin/main is not the
 * main this branch comes from, so it says nothing about GitHub's.
 */
function pinChecks(root = ROOT, pin = templatePin(), onCi = Boolean(process.env.CI)): string[] {
  const skip = (why: string): string[] => {
    assert(!onCi, `the AGENT_SYNC_COMMIT pin was not checked against main on CI (${why}); the workflow's checkout needs the whole history (fetch-depth: 0)`);
    return [`the AGENT_SYNC_COMMIT pin against main (${why})`];
  };
  if (!commandPath("git")) return skip("git is not installed");
  const git = (...args: string[]) => runCommand("git", ["-C", root, ...args], { timeoutMs: 30_000 });
  if (git("rev-parse", "--verify", "--quiet", "origin/main^{commit}").exitCode !== 0) return skip("this checkout has no origin/main");
  if (git("cat-file", "-e", `${pin}^{commit}`).exitCode !== 0) return skip(`${pin.slice(0, 12)} is not in this clone; git fetch origin main`);
  if (git("merge-base", "HEAD", "origin/main").exitCode !== 0) return skip("origin/main has no commit in common with this checkout, so it is not the main this branch comes from");
  assert(git("merge-base", "--is-ancestor", pin, "origin/main").exitCode === 0, `AGENT_SYNC_COMMIT ${pin} is not on origin/main (fetch main first if it is stale): a commit only on a branch stops being fetchable once the branch is squashed or deleted, so pin a commit on main`);
  assert(git("cat-file", "-e", `${pin}:package-lock.json`).exitCode === 0, "the pinned commit has no package-lock.json, so the workflow's npm ci fails");
  assert(git("show", `${pin}:src/cli.ts`).stdout.includes("--frozen"), "the pinned commit's agentctl has no spec check --frozen");
  return [];
}

/** pinChecks against small repositories: a pin it accepts, one it refuses, and each skip, which fails on CI. */
function pinFixtureChecks(): string[] {
  if (!commandPath("git")) return ["the AGENT_SYNC_COMMIT pin check against fixture repositories (git is not installed)"];
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ci-template-pin-")));
  const git = (cwd: string, ...args: string[]): string => {
    const result = runCommand("git", ["-C", cwd, "-c", "user.name=Agent Sync Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { timeoutMs: 30_000 });
    assert(result.exitCode === 0, `git ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  const commit = (repo: string, file: string, text: string): string => {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
    git(repo, "add", "--all");
    git(repo, "commit", "--quiet", "--message", `Add ${file}`);
    return git(repo, "rev-parse", "HEAD");
  };
  const outcome = (root: string, pin: string, onCi: boolean): string => {
    try {
      const notes = pinChecks(root, pin, onCi);
      return notes.length > 0 ? `skipped: ${notes.join("; ")}` : "passed";
    } catch (error) {
      return `failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  };
  try {
    // GitHub's repository: main with what the workflow needs, and a branch past it.
    const github = join(dir, "github");
    mkdirSync(github);
    git(github, "init", "--quiet", "--initial-branch=main");
    commit(github, "package-lock.json", "{}\n");
    const onMain = commit(github, "src/cli.ts", "spec check --frozen\n");
    git(github, "switch", "--quiet", "--create", "feature");
    const onBranch = commit(github, "src/feature.ts", "export {};\n");
    // A clone of it, on the branch, with origin/main where GitHub has main.
    const clone = join(dir, "clone");
    git(dir, "clone", "--quiet", github, clone);

    for (const onCi of [false, true]) {
      const where = onCi ? "on CI" : "off CI";
      assert(outcome(clone, onMain, onCi) === "passed", `a pin on main was not accepted ${where}: ${outcome(clone, onMain, onCi)}`);
      assert(outcome(clone, onBranch, onCi).includes("is not on origin/main"), `a pin only on a branch was accepted ${where}: ${outcome(clone, onBranch, onCi)}`);
    }
    // Each case that cannot tell: a note off CI, a failure on CI.
    const cannotTell: Array<[string, string, string, () => void]> = [
      ["a pin this clone does not have", clone, "0123456789abcdef0123456789abcdef01234567", () => {}],
      ["a checkout without origin/main", github, onMain, () => {}],
      // main rewritten since this clone was made from another checkout: origin/main shares no commit with HEAD.
      ["an origin/main from rewritten history", clone, onMain, () => { git(clone, "update-ref", "refs/remotes/origin/main", git(clone, "commit-tree", "-m", "Rewritten main", "HEAD^{tree}")); }],
    ];
    for (const [name, root, pin, arrange] of cannotTell) {
      arrange();
      const local = outcome(root, pin, false);
      assert(local.startsWith("skipped: the AGENT_SYNC_COMMIT pin against main ("), `${name} was not skipped with a note off CI: ${local}`);
      const ci = outcome(root, pin, true);
      assert(ci.startsWith("failed: the AGENT_SYNC_COMMIT pin was not checked against main on CI ("), `${name} was not a failure on CI: ${ci}`);
    }
    return [];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Every job of the store's own workflows that runs verify.sh checks out the whole history, so the
 * pin check above has origin/main and the pinned commit to look at, and does not fail there.
 */
function storeWorkflowChecks(): void {
  const folder = join(ROOT, ".github", "workflows");
  const verifying: string[] = [];
  for (const file of readdirSync(folder).filter((name) => /\.ya?ml$/u.test(name))) {
    const workflow = parseYaml(readFileSync(join(folder, file), "utf8")) as any;
    for (const [name, job] of Object.entries(workflow.jobs ?? {}) as Array<[string, any]>) {
      const steps = (job.steps ?? []) as any[];
      if (!steps.some((step) => /(^|[\s/])scripts\/verify\.sh\b/u.test(String(step.run ?? "")))) continue;
      verifying.push(`${file} ${name}`);
      const checkout = steps.find((step) => String(step.uses ?? "").startsWith("actions/checkout@"));
      assert(checkout?.with?.["fetch-depth"] === 0, `${file} job ${name} runs verify.sh on a checkout without the whole history, so the AGENT_SYNC_COMMIT pin check fails there: give its actions/checkout fetch-depth: 0`);
      // verify.sh fails on any clippy warning, so the toolchain must not float to a newer clippy.
      const before = steps.slice(0, steps.findIndex((step) => /(^|[\s/])scripts\/verify\.sh\b/u.test(String(step.run ?? ""))));
      assert(before.some((step) => String(step.run ?? "").trim() === ".github/scripts/install-rust.sh"), `${file} job ${name} runs verify.sh without installing the pinned Rust toolchain first (.github/scripts/install-rust.sh)`);
      assert(!steps.some((step) => /rustup (?:toolchain install|default) (?:stable|beta|nightly)\b/u.test(String(step.run ?? ""))), `${file} job ${name} installs a floating Rust toolchain`);
    }
  }
  assert(verifying.includes("verify.yml verify") && verifying.includes("npm-publish.yml verify"), `the jobs that run verify.sh were not found: ${verifying.join(", ") || "none"}`);
  const rust = readFileSync(join(ROOT, ".github", "scripts", "install-rust.sh"), "utf8");
  assert(/^readonly version=\d+\.\d+\.\d+$/mu.test(rust) && rust.includes('rustup default "$version"'), ".github/scripts/install-rust.sh does not pin one Rust release");
}

/**
 * The store's verify workflow selects the supplied Temurin runtime and installs Quint and its
 * evaluator, then seeds Apalache for TLC from its checksummed archive before verify.sh.
 */
function storeQuintChecks(dir: string): string[] {
  const text = readFileSync(join(ROOT, ".github", "workflows", "verify.yml"), "utf8");
  const workflow = parseYaml(text) as any;
  const env = workflow.env as Record<string, string>;
  const toolchains = (parseYaml(readFileSync(join(ROOT, "integrations", "verification", "toolchains.yaml"), "utf8")) as { toolchains: Toolchain[] }).toolchains;
  const quint = toolchains.find((item) => item.id === "quint")!;
  const component = (name: string) => quint.components?.find((item) => item.name === name);
  const evaluator = component("Quint Rust evaluator");
  const apalache = component("Apalache");
  const integrity = quint.install?.find((channel) => channel.channel === "npm")?.integrity;
  assert(env.QUINT_VERSION === quint.version && env.QUINT_EVALUATOR_VERSION === `v${evaluator?.version}` && env.APALACHE_VERSION === apalache?.version, `verify.yml pins Quint ${env.QUINT_VERSION}, evaluator ${env.QUINT_EVALUATOR_VERSION} and Apalache ${env.APALACHE_VERSION}, not what toolchains.yaml pins`);
  assert(integrity !== undefined && text.includes(`pinned="${integrity}"`), "verify.yml does not check the npm integrity toolchains.yaml pins for Quint");
  for (const target of ["aarch64-apple-darwin", "x86_64-apple-darwin"]) {
    const sums = evaluator?.sha256;
    const sha256 = typeof sums === "object" ? sums[`quint_evaluator-${target}.tar.gz`] : undefined;
    assert(sha256 !== undefined && text.includes(`target=${target}; evaluator_sha256=${sha256} ;;`), `verify.yml does not check the ${target} evaluator against the sha256 toolchains.yaml pins`);
  }
  const apalacheSha = apalache?.sha256;
  assert(typeof apalacheSha === "string" && text.includes(`/apalache.tgz" "$RUNNER_TEMP/apalache.tgz" ${apalacheSha}\n`), "verify.yml does not check Apalache against the sha256 toolchains.yaml pins");

  const steps = workflow.jobs.verify.steps as any[];
  const at = (find: (step: any) => boolean): number => steps.findIndex(find);
  const javaVersion = toolchains.find((item) => item.id === "java")?.minimum;
  const java = at((step) => String(step.run ?? "").includes("/usr/libexec/java_home -F -v "));
  const javaSetup = String(steps[java]?.run ?? "");
  assert(javaVersion && javaSetup.includes(`/usr/libexec/java_home -F -v ${javaVersion})`) &&
    javaSetup.includes(`^openjdk version "${javaVersion}([."]|$)`) && javaSetup.includes("grep -Fq 'Temurin'") &&
    javaSetup.includes('"${'$'}GITHUB_ENV"') && javaSetup.includes('"${'$'}GITHUB_PATH"'),
    "verify.yml does not select and validate the runner's pinned Temurin major version");
  const verify = at((step) => /(^|[\s/])scripts\/verify\.sh\b/u.test(String(step.run ?? "")));
  const install = at((step) => String(step.run ?? "").includes("@informalsystems/quint@${QUINT_VERSION}"));
  const seed = at((step) => String(step.run ?? "").includes("apalache.tgz"));
  assert(install >= 0 && seed > install && verify > seed && java >= 0 && java < install, "verify.yml does not install Java, Quint and the seeds before verify.sh");
  assert(/npm install [^\n]*--ignore-scripts[^\n]*"@informalsystems\/quint@\$\{QUINT_VERSION\}"/u.test(String(steps[install].run)), "verify.yml installs Quint with npm scripts on");

  if (!commandPath("shellcheck")) return ["verify.yml's Java and Quint steps against shellcheck (shellcheck is not installed)"];
  for (const step of [steps[java], steps[install], steps[seed]]) {
    const file = join(dir, "verify-quint.sh");
    writeFileSync(file, `#!/usr/bin/env bash\n${step.run}`);
    const result = runCommand("shellcheck", ["--shell=bash", "--severity=style", file], { timeoutMs: 30_000 });
    assert(result.exitCode === 0, `shellcheck found problems in verify.yml's "${step.name}":\n${result.stdout}${result.stderr}`);
  }
  return [];
}

/** A checkout that converts line endings must give the same template, and Git keeps them LF. */
function lineEndingChecks(): string[] {
  const text = readFileSync(join(ROOT, CI_TEMPLATE_FILE), "utf8");
  const crlf = text.replace(/\n/gu, "\r\n");
  for (const triggers of ["manual", "pr"] as const) {
    const converted = ciTemplateFrom(crlf, CI_WORKFLOW, triggers);
    const original = ciTemplate(CI_WORKFLOW, triggers);
    assert(converted.content === original.content && converted.version === original.version && !converted.content.includes("\r"), `a CRLF checkout gives a different ${triggers} workflow, so its sha256 never matches the record`);
  }
  if (!commandPath("git") || runCommand("git", ["-C", ROOT, "rev-parse", "--is-inside-work-tree"], { timeoutMs: 30_000 }).exitCode !== 0) return ["the eol attributes of the workflow template (no Git work tree here)"];
  const files = [CI_TEMPLATE_FILE, ...readdirSync(join(ROOT, "blueprints")).filter((id) => existsSync(join(ROOT, "blueprints", id, CI_WORKFLOW))).flatMap((id) => [`blueprints/${id}/${CI_WORKFLOW}`, `blueprints/${id}/${MANIFEST_FILE}`])];
  const attributes = runCommand("git", ["-C", ROOT, "check-attr", "eol", "--", ...files], { timeoutMs: 30_000 });
  for (const file of files) assert(attributes.stdout.includes(`${file}: eol: lf\n`), `.gitattributes does not keep ${file} at LF line endings: ${attributes.stdout}${attributes.stderr}`);
  return [];
}

/** The steps of the workflow template, in order. */
function templateSteps(): any[] {
  const workflow = parseYaml(readFileSync(join(ROOT, CI_TEMPLATE_FILE), "utf8")) as any;
  return (Object.values(workflow.jobs) as any[]).flatMap((job) => job.steps as any[]);
}

/** A folder of stand-ins that record how they were called, and the real node. */
function stubTools(dir: string, tools: Record<string, string>): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  for (const [tool, body] of Object.entries(tools)) writeFileSync(join(bin, tool), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  symlinkSync(process.execPath, join(bin, "node"));
  return bin;
}

const lines = (text: string): string[] => text.split("\n").filter(Boolean);

/**
 * The steps that install the repository's dependencies, run by bash in folders with one kind of
 * lockfile each. Every package manager is a stand-in that records its arguments, so nothing is
 * downloaded or installed.
 */
function installChecks(dir: string): string[] {
  const bash = commandPath("bash");
  if (!bash || process.platform === "win32") return ["the workflow's install steps against lockfile fixtures (bash is not installed)"];
  const steps = templateSteps();
  const at = (name: string) => steps.findIndex((step) => step.name === name);
  const [node, locks, bun, install] = ["Set up Node 22", "Find the repository's lockfiles", "Set up Bun", "Install the repository's dependencies"].map(at);
  assert(node >= 0 && node < locks && locks < bun && bun < install && steps[locks].id === "locks", "the lockfile step must follow Node's set-up, and Bun's set-up come before the install");
  assert(steps[bun].if === "steps.locks.outputs.js == 'bun'" && steps[bun].with?.["bun-version"] === "${{ steps.locks.outputs.bun_version }}", "Bun is not set up at the version package.json names, or not only when Bun installs");
  assert(steps[install].env?.JS_MANAGER === "${{ steps.locks.outputs.js }}", "the install step does not get the package manager the lockfile step chose");
  const calls = join(dir, "calls.txt");
  const record = (tool: string) => `echo "${tool} $*" >> "$CALLS"`;
  const bin = stubTools(join(dir, "installs"), {
    npm: record("npm"),
    corepack: record("corepack"),
    pnpm: record("pnpm"),
    yarn: `if [ "$1" = --version ]; then echo "$YARN_VERSION"; exit 0; fi\n${record("yarn")}`,
    bun: record("bun"),
    cargo: record("cargo"),
  });
  const run = (name: string, files: Record<string, string>, yarnVersion = "1.22.22") => {
    const repo = join(dir, "installs", name.replace(/\W+/gu, "-"));
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), text);
    }
    mkdirSync(repo, { recursive: true });
    writeFileSync(calls, "");
    const output = join(dir, "installs", "github-output");
    writeFileSync(output, "");
    const env = { PATH: `${bin}:/usr/bin:/bin`, CALLS: calls, YARN_VERSION: yarnVersion, GITHUB_OUTPUT: output, JS_MANAGER: "" };
    const script = (step: any) => {
      writeFileSync(join(dir, "installs", "step.sh"), step.run);
      return runCommand(bash, ["--noprofile", "--norc", "-e", join(dir, "installs", "step.sh")], { cwd: repo, env, timeoutMs: 30_000 });
    };
    const found = script(steps[locks]);
    const outputs = Object.fromEntries(lines(readFileSync(output, "utf8")).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    if (found.exitCode !== 0) return { exitCode: found.exitCode, said: found.stdout + found.stderr, outputs, calls: lines(readFileSync(calls, "utf8")) };
    env.JS_MANAGER = outputs.js ?? "";
    const installed = script(steps[install]);
    return { exitCode: installed.exitCode, said: found.stdout + installed.stdout + installed.stderr, outputs, calls: lines(readFileSync(calls, "utf8")) };
  };
  const named = (packageManager: string) => JSON.stringify({ name: "fixture", packageManager });
  const npmCi = "npm ci --ignore-scripts --no-audit --no-fund";
  const pnpm = ["corepack enable pnpm", "pnpm install --frozen-lockfile --ignore-scripts"];
  const cases: Array<{ name: string; files: Record<string, string>; yarn?: string; calls: string[]; bun?: string; fails?: string; says?: string; hides?: string }> = [
    { name: "npm", files: { "package.json": "{}", "package-lock.json": "{}" }, calls: [npmCi] },
    { name: "pnpm 11 named by packageManager", files: { "package.json": named("pnpm@11.5.1+sha512.0123"), "pnpm-lock.yaml": "" }, calls: pnpm },
    { name: "Yarn 4", files: { "package.json": named("yarn@4.9.1"), "yarn.lock": "" }, yarn: "4.9.1", calls: ["corepack enable yarn", "yarn install --immutable --mode=skip-build"] },
    { name: "Yarn 1", files: { "package.json": "{}", "yarn.lock": "" }, calls: ["corepack enable yarn", "yarn install --frozen-lockfile --ignore-scripts --non-interactive"] },
    { name: "Bun named by packageManager", files: { "package.json": named("bun@1.3.11"), "bun.lock": "" }, bun: "1.3.11", calls: ["bun install --frozen-lockfile --ignore-scripts"] },
    { name: "Bun's binary lockfile", files: { "bun.lockb": "" }, bun: "latest", calls: ["bun install --frozen-lockfile --ignore-scripts"] },
    { name: "Cargo", files: { "Cargo.toml": "", "Cargo.lock": "" }, calls: ["cargo fetch --locked"] },
    { name: "spec tools of their own", files: { "package.json": "{}", "package-lock.json": "{}", "spec/package-lock.json": "{}" }, calls: [npmCi, "npm ci --prefix spec --ignore-scripts --no-audit --no-fund"] },
    { name: "packageManager chooses between lockfiles", files: { "package.json": named("pnpm@10.32.1"), "package-lock.json": "{}", "pnpm-lock.yaml": "" }, calls: pnpm },
    { name: "two lockfiles and no packageManager", files: { "package-lock.json": "{}", "yarn.lock": "" }, calls: [], fails: "::error::There are lockfiles for npm yarn, and no packageManager field in package.json says which one to install." },
    { name: "packageManager without its lockfile", files: { "package.json": named("yarn@4.9.1"), "package-lock.json": "{}" }, calls: [], fails: "::error::package.json names yarn@4.9.1 (packageManager), but the lockfile here is for npm." },
    { name: "packageManager and no lockfile", files: { "package.json": named("pnpm@11.5.1") }, calls: [], says: "package.json names pnpm@11.5.1, but there is no lockfile for it; nothing to install." },
    // Only a plain <name>@<version> reaches the log and the step's outputs: a line of its own
    // there would be a workflow command or another output.
    { name: "a packageManager with a workflow command on a line of its own", files: { "package.json": named("bun@1.3.11\n::error::injected"), "bun.lock": "" }, calls: [], fails: "::error::package.json's packageManager is not <name>@<version>.", hides: "injected" },
    { name: "a packageManager that adds a step output", files: { "package.json": named("bun@1.3.11\njs=npm"), "bun.lock": "" }, calls: [], fails: "::error::package.json's packageManager is not <name>@<version>.", hides: "js=npm" },
    { name: "a packageManager that is not text", files: { "package.json": JSON.stringify({ packageManager: { pnpm: "11.5.1" } }), "pnpm-lock.yaml": "" }, calls: [], fails: "::error::package.json's packageManager is not <name>@<version>." },
    { name: "a package.json that is not JSON", files: { "package.json": "x\n::error::injected\n", "package-lock.json": "{}" }, calls: [], fails: "::error::package.json cannot be read as JSON.", hides: "injected" },
    { name: "no lockfile", files: { "README.md": "x\n" }, calls: [], says: "No JavaScript lockfile to install from." },
  ];
  for (const item of cases) {
    const result = run(item.name, item.files, item.yarn);
    const seen = `exit ${result.exitCode}, calls ${JSON.stringify(result.calls)}, outputs ${JSON.stringify(result.outputs)}: ${result.said}`;
    assert(JSON.stringify(result.calls) === JSON.stringify(item.calls), `the install steps for ${item.name} ran the wrong commands (${seen})`);
    if (item.fails) {
      assert(result.exitCode === 1 && result.said.includes(item.fails), `the install steps for ${item.name} did not stop with an error (${seen})`);
      assert(Object.keys(result.outputs).length === 0, `the install steps for ${item.name} stopped, but set outputs (${seen})`);
    } else {
      assert(result.exitCode === 0 && (!item.says || result.said.includes(item.says)), `the install steps for ${item.name} failed or did not say why nothing was installed (${seen})`);
      assert((result.outputs.bun_version ?? "") === (item.bun ?? ""), `the install steps for ${item.name} set up Bun ${result.outputs.bun_version || "not at all"} (${seen})`);
    }
    if (item.hides) assert(!seen.includes(item.hides), `the install steps for ${item.name} repeated what package.json holds (${seen})`);
  }
  return [];
}

/**
 * The GitHub Packages variant: read access to packages as well, and the job's own token for the
 * install step alone, through an npm user config outside the checkout that names the variable,
 * not its value. `ci init` chooses it from the registry settings a repository keeps, follows no
 * link out of the repository to read them, and says when Yarn or Bun would get no token.
 */
function githubPackagesChecks(dir: string): string[] {
  for (const triggers of ["manual", "pr"] as const) {
    const base = ciTemplate(CI_WORKFLOW, triggers);
    const variant = ciTemplate(CI_WORKFLOW, triggers, "main", true);
    const workflow = parseYaml(variant.content) as any;
    assert(JSON.stringify(workflow.permissions) === JSON.stringify({ contents: "read", packages: "read" }), `the ${triggers} GitHub Packages variant asks for ${JSON.stringify(workflow.permissions)}`);
    const steps = (Object.values(workflow.jobs) as any[]).flatMap((job) => job.steps as any[]);
    const tokened = steps.filter((step) => /NODE_AUTH_TOKEN|github\.token/u.test(JSON.stringify(step)));
    assert(tokened.length === 1 && tokened[0].name === "Install the repository's dependencies" && tokened[0].env?.NODE_AUTH_TOKEN === "${{ github.token }}", `the job's token reaches ${tokened.map((step) => step.name).join(", ") || "no step"}, not the install step alone`);
    assert(!/secrets\./u.test(variant.content) && variant.template === base.template && variant.version === base.version, `the ${triggers} GitHub Packages variant reads a secret, or is recorded as another template`);
    // Besides its comments, it adds the permission, the token and the user config, and changes nothing else.
    const plain = base.content.split("\n");
    const added: string[] = [];
    let at = 0;
    for (const line of variant.content.split("\n")) {
      if (at < plain.length && line === plain[at]) at += 1;
      else added.push(line);
    }
    const kept = added.filter((line) => !line.trimStart().startsWith("#"));
    const expected = ["  packages: read", "          NODE_AUTH_TOKEN: ${{ github.token }}", `          printf '%s\\n' '//npm.pkg.github.com/:_authToken=\${NODE_AUTH_TOKEN}' > "$RUNNER_TEMP/github-packages.npmrc"`, '          export NPM_CONFIG_USERCONFIG="$RUNNER_TEMP/github-packages.npmrc"'];
    assert(at === plain.length && JSON.stringify(kept) === JSON.stringify(expected), `the ${triggers} GitHub Packages variant changes more than the permission and the install step's token: ${JSON.stringify(kept)}`);
  }

  const notes: string[] = [];
  const bash = commandPath("bash");
  if (!bash || process.platform === "win32") notes.push("the GitHub Packages install step against an npm fixture (bash is not installed)");
  else {
    const steps = (Object.values((parseYaml(ciTemplate(CI_WORKFLOW, "manual", "main", true).content) as any).jobs) as any[]).flatMap((job) => job.steps as any[]);
    const install = steps.find((step) => step.name === "Install the repository's dependencies");
    const base = join(dir, "github-packages");
    const temp = join(base, "runner-temp");
    const repo = join(base, "repo");
    mkdirSync(temp, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "package.json"), "{}");
    writeFileSync(join(repo, "package-lock.json"), "{}");
    const seen = join(base, "seen.txt");
    writeFileSync(seen, "");
    const bin = stubTools(base, { npm: 'echo "npm $* token=$NODE_AUTH_TOKEN" >> "$SEEN"\ncat "$NPM_CONFIG_USERCONFIG" >> "$SEEN"' });
    writeFileSync(join(base, "step.sh"), install.run);
    const ran = runCommand(bash, ["--noprofile", "--norc", "-e", join(base, "step.sh")], { cwd: repo, env: { PATH: `${bin}:/usr/bin:/bin`, SEEN: seen, JS_MANAGER: "npm", RUNNER_TEMP: temp, NODE_AUTH_TOKEN: "the-job-token" }, timeoutMs: 30_000 });
    const said = `exit ${ran.exitCode}: ${readFileSync(seen, "utf8")}${ran.stdout}${ran.stderr}`;
    assert(ran.exitCode === 0 && JSON.stringify(lines(readFileSync(seen, "utf8"))) === JSON.stringify(["npm ci --ignore-scripts --no-audit --no-fund token=the-job-token", "//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}"]), `the GitHub Packages install step did not hand npm the token through its user config (${said})`);
    assert(!readFileSync(join(temp, "github-packages.npmrc"), "utf8").includes("the-job-token") && readdirSync(repo).sort().join(",") === "package-lock.json,package.json", `the GitHub Packages install step wrote the token down, or wrote into the checkout (${said})`);
  }

  const fixture = (name: string, files: Record<string, string>) => {
    const repo = join(dir, "github-packages-repos", name.replace(/\W+/gu, "-"));
    mkdirSync(repo, { recursive: true });
    for (const [file, text] of Object.entries(files)) writeFileSync(join(repo, file), text);
    return repo;
  };
  const yarnScope = (token: boolean) => `npmScopes:\n  companionintelligence:\n    npmRegistryServer: "https://npm.pkg.github.com"\n${token ? '    npmAuthToken: "${NODE_AUTH_TOKEN:-}"\n' : ""}`;
  const cases: Array<{ name: string; files: Record<string, string>; named: string[]; tokenless: string[] }> = [
    { name: "a Yarn scope", files: { ".yarnrc.yml": yarnScope(true) }, named: [".yarnrc.yml"], tokenless: [] },
    { name: "an npm scope", files: { ".npmrc": "@companionintelligence:registry=https://npm.pkg.github.com\n" }, named: [".npmrc"], tokenless: [] },
    { name: "a Yarn scope without the token", files: { ".yarnrc.yml": yarnScope(false) }, named: [".yarnrc.yml"], tokenless: [".yarnrc.yml"] },
    { name: "a Bun scope without the token", files: { "bunfig.toml": '[install.scopes]\n"@companionintelligence" = "https://npm.pkg.github.com/"\n' }, named: ["bunfig.toml"], tokenless: ["bunfig.toml"] },
    { name: "Yarn 1 and npm both", files: { ".npmrc": "@x:registry=https://npm.pkg.github.com\n", ".yarnrc": '"@x:registry" "https://npm.pkg.github.com"\n' }, named: [".npmrc", ".yarnrc"], tokenless: [] },
    { name: "the npm registry alone", files: { ".npmrc": "registry=https://registry.npmjs.org/\n" }, named: [], tokenless: [] },
    { name: "no registry settings", files: {}, named: [], tokenless: [] },
  ];
  for (const item of cases) {
    const plan = planCiInit(fixture(item.name, item.files));
    const target = plan.ops[0].target;
    assert(JSON.stringify(plan.packages) === JSON.stringify({ named: item.named, tokenless: item.tokenless }) && target.kind === "file" && target.content === ciTemplate(CI_WORKFLOW, "manual", "main", item.named.length > 0).content, `ci init reads GitHub Packages wrongly for ${item.name}: ${JSON.stringify(plan.packages)}`);
  }
  // Registry settings behind a link that leads out of the repository are not read.
  const outside = join(dir, "github-packages-outside.npmrc");
  writeFileSync(outside, "@x:registry=https://npm.pkg.github.com\n");
  const linked = fixture("linked", {});
  symlinkSync(outside, join(linked, ".npmrc"));
  assert(planCiInit(linked).packages.named.length === 0, "ci init read registry settings through a link that leads out of the repository");

  // ci init writes the variant and says what Yarn still needs; skills upgrade keeps it; a repository
  // that stops installing from GitHub Packages gets the plain template back.
  const adopter = fixture("adopter", { ".yarnrc.yml": yarnScope(false) });
  const cli = (...args: string[]) => {
    const result = runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "ci", "init", "--repo", adopter, ...args], { cwd: ROOT, timeoutMs: 60_000 });
    return { exitCode: result.exitCode, said: `${result.exitCode}: ${result.stdout}${result.stderr}`, body: JSON.parse(result.stdout) };
  };
  const applied = cli("--apply", "--json");
  const steps = applied.body.next_steps as string[];
  assert(applied.exitCode === 0 && JSON.stringify(applied.body.github_packages) === '[".yarnrc.yml"]' && readFileSync(join(adopter, CI_WORKFLOW), "utf8") === ciTemplate(CI_WORKFLOW, "manual", "main", true).content && steps.some((step) => step.includes("`packages: read`")) && steps.some((step) => step.includes('npmAuthToken: "${NODE_AUTH_TOKEN:-}"')), `ci init --apply did not write the GitHub Packages variant, or say what Yarn still needs: ${applied.said}`);
  assert(planUpgrade(adopter).managed[0]?.status === "present", "skills upgrade would take GitHub Packages away from the workflow ci init wrote");
  writeFileSync(join(adopter, ".yarnrc.yml"), "nodeLinker: pnp\n");
  const dropped = cli("--apply", "--json");
  assert(dropped.exitCode === 0 && dropped.body.ops[0].status === "upgrade" && readFileSync(join(adopter, CI_WORKFLOW), "utf8") === ciTemplate().content && (dropped.body.github_packages as string[]).length === 0, `ci init kept GitHub Packages after the settings dropped them: ${dropped.said}`);
  return notes;
}

/**
 * The Node version variant. A repository whose .node-version, or else .nvmrc, names a plain
 * version the spec check runs on gets a workflow that sets Node up from that file, and only the
 * setup-node step's version line changes, with either triggers and with or without GitHub
 * Packages. An alias, a range, an older release, a link that leads out of the repository and a
 * file that cannot be read leave the workflow byte for byte as it is without a file, and
 * `ci init` says why. It also says when a repository that installs with pnpm or Yarn names a
 * Node that ships without Corepack.
 */
function nodeVersionChecks(dir: string): string[] {
  const minimum = toolchainPin("node").minimum;
  assert(NODE_FLOOR === minimum, `ci init takes ${NODE_FLOOR} as the oldest Node the spec check runs on, but toolchains.yaml gives node the minimum ${minimum}`);
  const plain = ciTemplate().content;
  assert(plain === readFileSync(join(ROOT, CI_TEMPLATE_FILE), "utf8").replace(/\r\n/gu, "\n"), "the workflow for a repository with no Node version file is not the template byte for byte");

  for (const triggers of ["manual", "pr"] as const) {
    for (const packages of [false, true]) {
      const base = ciTemplate(CI_WORKFLOW, triggers, "main", packages);
      const before = base.content.split("\n");
      for (const file of NODE_VERSION_FILES) {
        const variant = ciTemplate(CI_WORKFLOW, triggers, "main", packages, file);
        const name = `the ${triggers}${packages ? " GitHub Packages" : ""} workflow with ${file}`;
        const after = variant.content.split("\n");
        const changed = after.flatMap((line, index) => (line === before[index] ? [] : [`${before[index]} => ${line}`]));
        assert(after.length === before.length && JSON.stringify(changed) === JSON.stringify([`          node-version: "22" =>           node-version-file: ${file}`]), `${name} changes more than the setup-node step's version line: ${JSON.stringify(changed)}`);
        assert(variant.template === base.template && variant.version === base.version, `${name} is recorded as another template`);
        const steps = (Object.values((parseYaml(variant.content) as any).jobs) as any[]).flatMap((job) => job.steps as any[]);
        const setup = steps.filter((step) => String(step.uses ?? "").startsWith("actions/setup-node@"));
        assert(setup.length === 1 && JSON.stringify(setup[0].with) === JSON.stringify({ "node-version-file": file, "package-manager-cache": false }), `${name} does not set Node up from ${file} alone: ${JSON.stringify(setup.map((step) => step.with))}`);
      }
    }
  }

  const fixture = (name: string, files: Record<string, string>) => {
    const repo = join(dir, "node-version-repos", name.replace(/\W+/gu, "-"));
    mkdirSync(repo, { recursive: true });
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), text);
    }
    return repo;
  };
  const used = (repo: string): string | null => {
    const plan = planCiInit(repo);
    const target = plan.ops[0].target;
    const file = plan.node?.use ? plan.node.file : null;
    assert(target.kind === "file" && target.content === (file === null ? plain : ciTemplate(CI_WORKFLOW, "manual", "main", false, file).content), `ci init plans a workflow that does not match the Node version file it read (${JSON.stringify(plan.node)})`);
    return file;
  };
  const cases: Array<{ name: string; files: Record<string, string>; used: string | null }> = [
    { name: "a .node-version", files: { ".node-version": "26.13.1\n" }, used: ".node-version" },
    { name: "an .nvmrc", files: { ".nvmrc": "22.15.1\n" }, used: ".nvmrc" },
    { name: "both files", files: { ".node-version": "24\n", ".nvmrc": "22.15.1\n" }, used: ".node-version" },
    { name: "both files, .node-version an alias", files: { ".node-version": "lts/*\n", ".nvmrc": "24\n" }, used: null },
    { name: "a v prefix", files: { ".nvmrc": "v24.11.1\n" }, used: ".nvmrc" },
    { name: "blank lines, spaces and CRLF", files: { ".node-version": "\r\n  \r\n 24.11 \r\n" }, used: ".node-version" },
    // actions/setup-node reads the first line that holds a version alone, so it skips a padded one.
    { name: "a padded version and a second line", files: { ".nvmrc": " 24.11\n20\n" }, used: null },
    { name: "a trailing space and a comment line", files: { ".nvmrc": "24.11 \n# pinned for tests\n" }, used: null },
    { name: "a major alone", files: { ".nvmrc": "22\n" }, used: ".nvmrc" },
    { name: "22.6, the first with type stripping", files: { ".nvmrc": "22.6\n" }, used: ".nvmrc" },
    { name: "22.5.1, before type stripping", files: { ".nvmrc": "22.5.1\n" }, used: null },
    { name: "the 22.5 line", files: { ".nvmrc": "22.5\n" }, used: null },
    { name: "a lower major", files: { ".nvmrc": "20.19.0\n" }, used: null },
    ...["lts/*", "lts/jod", "node", "latest"].map((alias) => ({ name: `the alias ${alias}`, files: { ".nvmrc": `${alias}\n` }, used: null })),
    ...[">=22", "^24.1.0", "22.x", "24 || 26", "~26.13"].map((range) => ({ name: `the range ${range}`, files: { ".node-version": `${range}\n` }, used: null })),
    { name: "a comment first", files: { ".nvmrc": "# Node for the spec check\n24\n" }, used: null },
    { name: "an empty file", files: { ".nvmrc": "\n" }, used: null },
    { name: "no Node version file", files: {}, used: null },
  ];
  for (const item of cases) {
    const found = used(fixture(item.name, item.files));
    assert(found === item.used, `ci init sets Node up from ${found ?? "no file"} for ${item.name}, not from ${item.used ?? "no file"}`);
  }
  // A file that cannot be read counts as absent, so the next one decides.
  const folder = fixture("a .node-version folder", { ".nvmrc": "22.15.1\n" });
  mkdirSync(join(folder, ".node-version"));
  assert(used(folder) === ".nvmrc", "ci init did not pass over a .node-version it cannot read");

  const notes: string[] = [];
  if (process.platform === "win32") notes.push("Node version files reached through a link (Windows needs a privilege to make one)");
  else {
    // A link that leads out of the repository counts as absent, as GitHub's checkout would not have its target.
    const outside = join(dir, "node-version-outside");
    writeFileSync(outside, "26.13.1\n");
    const linked = fixture("a .node-version that leads out", { ".nvmrc": "24\n" });
    symlinkSync(outside, join(linked, ".node-version"));
    assert(used(linked) === ".nvmrc", "ci init read .node-version through a link that leads out of the repository");
    const alone = fixture("an .nvmrc that leads out", {});
    symlinkSync(outside, join(alone, ".nvmrc"));
    assert(used(alone) === null && planCiInit(alone).node === undefined, "ci init read .nvmrc through a link that leads out of the repository");
    // A link to a file inside the repository is read; one that leads nowhere is absent.
    const inside = fixture("a .node-version linked inside", { "tools/node-version": "24.11.1\n" });
    symlinkSync(join("tools", "node-version"), join(inside, ".node-version"));
    assert(used(inside) === ".node-version", "ci init did not read a .node-version linked to a file inside the repository");
    const dangling = fixture("a .node-version that leads nowhere", { ".nvmrc": "22.15.1\n" });
    symlinkSync("missing", join(dangling, ".node-version"));
    assert(used(dangling) === ".nvmrc", "ci init did not pass over a .node-version that leads nowhere");
  }

  // Through the CLI: a repository that adds the file gets the variant, `skills upgrade` keeps it,
  // and one that stops naming a Node the check runs on, or removes the file, gets Node 22 back.
  const cli = (repo: string, ...args: string[]) => {
    const result = runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "ci", "init", "--repo", repo, ...args], { cwd: ROOT, timeoutMs: 60_000 });
    return { exitCode: result.exitCode, said: `${result.exitCode}: ${result.stdout}${result.stderr}`, body: JSON.parse(result.stdout) };
  };
  const says = (body: any, text: string) => (body.next_steps as string[]).some((step) => step.includes(text));
  const written = (repo: string) => readFileSync(join(repo, CI_WORKFLOW), "utf8");
  const adopter = fixture("node adopter", {});
  const first = cli(adopter, "--apply", "--json");
  assert(first.exitCode === 0 && first.body.ops[0].status === "create" && first.body.node_version_file === null && written(adopter) === plain && !says(first.body, ".node-version") && !says(first.body, ".nvmrc"), `ci init without a Node version file did not write the plain workflow: ${first.said}`);
  writeFileSync(join(adopter, ".node-version"), "26.13.1\n");
  const variant = ciTemplate(CI_WORKFLOW, "manual", "main", false, ".node-version").content;
  const upgrade = planUpgrade(adopter).managed[0];
  assert(upgrade?.status === "upgrade" && upgrade.target.kind === "file" && upgrade.target.content === variant, `skills upgrade does not set Node up from a .node-version the repository adds: ${upgrade?.status} ${upgrade?.detail}`);
  const added = cli(adopter, "--apply", "--json");
  assert(added.exitCode === 0 && added.body.ops[0].status === "upgrade" && added.body.node_version_file === ".node-version" && written(adopter) === variant && says(added.body, '.node-version names Node 26.13.1, so the workflow sets up Node from that file (`node-version-file`) instead of the fixed `node-version: "22"`.') && !says(added.body, "Corepack"), `ci init --apply did not set Node up from the .node-version the repository added, or spoke of Corepack with no pnpm or Yarn lockfile: ${added.said}`);
  assert(planUpgrade(adopter).managed[0]?.status === "present" && cli(adopter, "--json").body.ops[0].status === "present", "skills upgrade or a later ci init would change the workflow ci init wrote from .node-version");
  // Node 25 and later ship without the Corepack that the install step enables pnpm and Yarn with:
  // ci init says so where the repository installs with either, and not for Node 24.
  const corepack = (lockfile: string) => `Node 25 and later ship without Corepack, which the install step uses for pnpm and Yarn. With ${lockfile} here, \`corepack enable\` relies on a Corepack from elsewhere on the runner's PATH, so check the first run.`;
  writeFileSync(join(adopter, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  const pnpm = cli(adopter, "--json");
  assert(pnpm.body.ops[0].status === "present" && says(pnpm.body, corepack("pnpm-lock.yaml")), `ci init does not say that Node 26.13.1 ships without the Corepack pnpm needs: ${pnpm.said}`);
  writeFileSync(join(adopter, ".node-version"), "24\n");
  const node24 = cli(adopter, "--json");
  assert(node24.body.ops[0].status === "present" && node24.body.node_version_file === ".node-version" && !says(node24.body, "Corepack"), `ci init says Node 24 ships without Corepack: ${node24.said}`);
  rmSync(join(adopter, "pnpm-lock.yaml"));
  // Only the first line that is not blank counts, so a comment there keeps Node 22.
  writeFileSync(join(adopter, ".node-version"), "# Node for the spec check\n24\n");
  const comment = cli(adopter, "--json");
  assert(comment.body.ops[0].status === "upgrade" && comment.body.node_version_file === null && says(comment.body, ".node-version has no plain version such as 22.15.1 on its first line that is not blank (an alias such as lts/* or node, a range or a comment is not one), so the workflow sets up Node 22."), `ci init does not say why a comment on the first line keeps Node 22: ${comment.said}`);
  writeFileSync(join(adopter, ".node-version"), "lts/*\n");
  const alias = cli(adopter, "--json");
  assert(alias.body.ops[0].status === "upgrade" && alias.body.node_version_file === null && says(alias.body, ".node-version has no plain version such as 22.15.1 on its first line that is not blank (an alias such as lts/* or node, a range or a comment is not one), so the workflow sets up Node 22."), `ci init does not say why an alias keeps Node 22: ${alias.said}`);
  writeFileSync(join(adopter, ".node-version"), "20.19.0\n");
  const older = cli(adopter, "--json");
  assert(older.body.ops[0].status === "upgrade" && older.body.node_version_file === null && says(older.body, `.node-version names Node 20.19.0, older than ${NODE_FLOOR}, the oldest Node the spec check runs on, so the workflow sets up Node 22.`), `ci init does not say why an older Node keeps Node 22: ${older.said}`);
  // White space around the version counts only on the file's one line: setup-node would read 20.
  writeFileSync(join(adopter, ".node-version"), " 24.11\n20\n");
  const padded = cli(adopter, "--json");
  assert(padded.body.ops[0].status === "upgrade" && padded.body.node_version_file === null && says(padded.body, ".node-version has white space around 24.11 and more lines after it, and actions/setup-node reads the first line that holds a version alone, or else the whole file, so the workflow sets up Node 22."), `ci init does not say why a padded version with more lines keeps Node 22: ${padded.said}`);
  rmSync(join(adopter, ".node-version"));
  const removed = cli(adopter, "--apply", "--json");
  assert(removed.exitCode === 0 && removed.body.ops[0].status === "upgrade" && removed.body.node_version_file === null && written(adopter) === plain, `ci init kept Node from a .node-version the repository removed: ${removed.said}`);

  // With the owner's triggers and GitHub Packages as well, either way round. The repository
  // installs with Yarn: Node 22.15.1 brings Corepack, and Node 25 does not.
  const both = fixture("node with pr triggers and GitHub Packages", { ".nvmrc": "22.15.1\n", ".npmrc": "@companionintelligence:registry=https://npm.pkg.github.com\n", "yarn.lock": "" });
  const pr = cli(both, "--triggers", "pr", "--apply", "--json");
  assert(pr.exitCode === 0 && pr.body.node_version_file === ".nvmrc" && JSON.stringify(pr.body.github_packages) === '[".npmrc"]' && written(both) === ciTemplate(CI_WORKFLOW, "pr", pr.body.branch, true, ".nvmrc").content && !says(pr.body, "Corepack"), `ci init --triggers pr did not keep GitHub Packages and Node from .nvmrc together, or says Node 22.15.1 ships without Corepack: ${pr.said}`);
  assert(planUpgrade(both).managed[0]?.status === "present", "skills upgrade would change the pr workflow with GitHub Packages and Node from .nvmrc");
  writeFileSync(join(both, ".nvmrc"), "v25\n");
  const manual = cli(both, "--triggers", "manual", "--apply", "--json");
  assert(manual.exitCode === 0 && manual.body.ops[0].status === "upgrade" && written(both) === ciTemplate(CI_WORKFLOW, "manual", "main", true, ".nvmrc").content && planUpgrade(both).managed[0]?.status === "present" && says(manual.body, corepack("yarn.lock")), `ci init --triggers manual did not keep GitHub Packages and Node from .nvmrc together, or does not say that Node 25 ships without the Corepack Yarn needs: ${manual.said}`);
  return notes;
}

/**
 * QUINT_HOME is where the seed step put the evaluator and Apalache, for the steps after it, and
 * each archive is checked against its pinned sha256 before it is unpacked.
 */
function quintHomeChecks(dir: string): string[] {
  const bash = commandPath("bash");
  if (!bash || process.platform === "win32") return ["the workflow's QUINT_HOME against a seeded evaluator and Apalache (bash is not installed)"];
  const seed = templateSteps().find((step) => step.name === "Seed the Quint evaluator and Apalache from their checksummed releases");
  assert(typeof seed?.run === "string", "the workflow lost the step that seeds the Quint evaluator and Apalache");
  const home = join(dir, "seed-home");
  mkdirSync(home, { recursive: true });
  const calls = join(dir, "seed", "calls.txt");
  const bin = stubTools(join(dir, "seed"), {
    curl: 'echo "curl $*" >> "$CALLS"',
    sha256sum: 'sed "s/^/sha256sum /" >> "$CALLS"',
    tar: [
      'echo "tar $*" >> "$CALLS"',
      'while [ "$#" -gt 0 ]; do case "$1" in -xzf) archive="$2"; shift ;; -C) into="$2"; shift ;; esac; shift; done',
      'case "$archive" in',
      '  */apalache.tgz) mkdir -p "$into/apalache/bin" && : > "$into/apalache/bin/apalache-mc" && chmod +x "$into/apalache/bin/apalache-mc" ;;',
      '  *) : > "$into/quint_evaluator" && chmod +x "$into/quint_evaluator" ;;',
      "esac",
    ].join("\n"),
  });
  const env = join(dir, "seed", "github-env");
  writeFileSync(env, "");
  writeFileSync(calls, "");
  writeFileSync(join(dir, "seed", "step.sh"), seed.run);
  const pins = (parseYaml(readFileSync(join(ROOT, CI_TEMPLATE_FILE), "utf8")) as any).env as Record<string, string>;
  const version = pins.QUINT_EVALUATOR_VERSION;
  const result = runCommand(bash, ["--noprofile", "--norc", "-e", join(dir, "seed", "step.sh")], { cwd: dir, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, RUNNER_TEMP: join(dir, "seed"), GITHUB_ENV: env, CALLS: calls, QUINT_EVALUATOR_VERSION: version, APALACHE_VERSION: pins.APALACHE_VERSION }, timeoutMs: 30_000 });
  assert(result.exitCode === 0, `the seed step failed with its downloads stood in for: ${result.stdout}${result.stderr}`);
  const set = lines(readFileSync(env, "utf8")).find((line) => line.startsWith("QUINT_HOME="))?.slice("QUINT_HOME=".length);
  assert(set === join(home, ".quint"), `the seed step sets QUINT_HOME to ${set ?? "nothing"}, not ${join(home, ".quint")}`);
  assert(existsSync(join(set, `rust-evaluator-${version}`, "quint_evaluator")), `QUINT_HOME (${set}) does not hold the evaluator the step seeded, at rust-evaluator-${version}/quint_evaluator`);
  const apalache = apalachePin();
  const into = join(set, `apalache-dist-${apalache.version}`);
  assert(existsSync(join(into, "apalache", "bin", "apalache-mc")), `QUINT_HOME (${set}) does not hold Apalache where Quint looks for it, at apalache-dist-${apalache.version}/apalache/bin/apalache-mc`);
  const seen = lines(readFileSync(calls, "utf8"));
  const archive = join(dir, "seed", "apalache.tgz");
  const fetched = seen.findIndex((line) => line.startsWith("curl ") && line.endsWith(` --output ${archive} ${apalache.url}`));
  const checked = seen.indexOf(`sha256sum ${apalache.sha256}  ${archive}`);
  const unpacked = seen.indexOf(`tar -xzf ${archive} -C ${into}`);
  assert(fetched >= 0 && fetched < checked && checked < unpacked, `the seed step does not fetch Apalache, check its sha256 and only then unpack it:\n${seen.join("\n")}`);
  return [];
}

/** shellcheck every run script, when it is installed. */
function shellChecks(dir: string): string[] {
  if (!commandPath("shellcheck")) return ["the workflow's run scripts against shellcheck (shellcheck is not installed)"];
  const workflow = parseYaml(readFileSync(join(ROOT, CI_TEMPLATE_FILE), "utf8")) as any;
  const scripts = (Object.values(workflow.jobs) as any[]).flatMap((job) => job.steps as any[]).filter((step) => typeof step.run === "string");
  for (const [index, step] of scripts.entries()) {
    const file = join(dir, `step-${index}.sh`);
    writeFileSync(file, `#!/usr/bin/env bash\n${step.run}`);
    const result = runCommand("shellcheck", ["--shell=bash", "--severity=style", file], { timeoutMs: 30_000 });
    assert(result.exitCode === 0, `shellcheck found problems in "${step.name}":\n${result.stdout}${result.stderr}`);
  }
  return [];
}

/** `agentctl ci init`: creates, keeps an edited workflow, upgrades an unedited one. */
function ciInitChecks(repo: string): void {
  const cli = (...args: string[]) => {
    const result = runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "ci", "init", "--repo", repo, ...args], { cwd: ROOT, timeoutMs: 60_000 });
    return { exitCode: result.exitCode, stderr: result.stderr, body: args.includes("--json") ? JSON.parse(result.stdout) : result.stdout };
  };
  const path = join(repo, CI_WORKFLOW);
  const template = ciTemplate();

  const plan = cli("--json");
  assert(plan.exitCode === 0 && plan.body.applied === false && plan.body.ops[0].status === "create" && plan.body.branch === null, `ci init did not plan a create: ${plan.stderr}`);
  const created = cli("--apply", "--json");
  assert(created.exitCode === 0 && created.body.ops[0].status === "create" && created.body.changed === true && readFileSync(path, "utf8") === template.content, "ci init --apply did not write the template");
  const record = readManifest(repo).manifest.managed[CI_WORKFLOW];
  assert(record?.template === "ci-spec-check" && record.version === template.version && record.sha256 === sha256Text(template.content), "ci init did not record the workflow it wrote");
  assert(cli("--json").body.ops[0].status === "present", "an installed workflow was not reported present");
  // Applied again, it changes nothing and says so, with nothing new to commit.
  const again = cli("--apply");
  assert(again.exitCode === 0 && String(again.body).includes("Nothing changed: the workflow and its record are up to date. Next:") && !String(again.body).includes("Applied") && !String(again.body).includes("Commit "), `ci init --apply over an up-to-date workflow printed: ${again.body}`);
  const againJson = cli("--apply", "--json");
  assert(againJson.body.applied === true && againJson.body.changed === false && !againJson.body.next_steps.some((step: string) => step.startsWith("Commit ")), `ci init --apply --json over an up-to-date workflow answered ${JSON.stringify(againJson.body)}`);
  assert(String(cli().body).includes("Nothing to change: the workflow and its record are up to date.") && !String(cli().body).includes("pass --apply"), "the plan for an up-to-date workflow offers to write it");

  // An edit is the repository's: kept, and --diff shows it.
  writeFileSync(path, `${template.content}# our own step\n`);
  const kept = cli("--apply", "--json");
  assert(kept.exitCode === 0 && kept.body.ops[0].status === "kept" && kept.body.changed === false && readFileSync(path, "utf8").endsWith("# our own step\n"), "ci init overwrote an edited workflow");
  assert(String(cli("--apply").body).includes("Nothing changed: your edited workflow stays as it is."), "ci init --apply over an edited workflow does not say it changed nothing");
  assert(String(cli("--diff").body).includes("-# our own step"), "ci init --diff does not show the edit");

  // Unedited since an older template wrote it: upgraded.
  const older = template.content.replace("timeout-minutes: 20", "timeout-minutes: 15");
  writeFileSync(path, older);
  const manifest = JSON.parse(readFileSync(join(repo, MANIFEST_FILE), "utf8"));
  manifest.managed[CI_WORKFLOW] = { kind: "file", template: "ci-spec-check", version: 0, sha256: sha256Text(older) };
  writeFileSync(join(repo, MANIFEST_FILE), JSON.stringify(manifest));
  const upgraded = cli("--apply", "--json");
  assert(upgraded.exitCode === 0 && upgraded.body.ops[0].status === "upgrade" && readFileSync(path, "utf8") === template.content, "ci init did not upgrade an unedited workflow");

  // The owner's trigger choice is a recorded variant that later runs keep.
  const pr = cli("--triggers", "pr", "--apply", "--json");
  assert(pr.exitCode === 0 && pr.body.ops[0].status === "upgrade" && readFileSync(path, "utf8").includes("  pull_request:\n"), "--triggers pr did not switch the unedited workflow");
  assert(cli("--json").body.ops[0].status === "present" && readManifest(repo).manifest.managed[CI_WORKFLOW]?.template === "ci-spec-check-pr", "a later ci init dropped the owner's triggers");
  assert(cli("--triggers", "sometimes").exitCode === 2, "an unknown --triggers value was accepted");
}

/**
 * `ci init` says first what the check needs before the workflow can pass: a registry, then a spec
 * it can run. A repository that has both is told nothing of the kind.
 */
function ciWaitChecks(dir: string): void {
  const repo = join(dir, "first-time");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const cli = (...args: string[]) => {
    const result = runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "ci", "init", "--repo", repo, ...args], { cwd: ROOT, timeoutMs: 60_000 });
    assert(result.exitCode === 0, `ci init ${args.join(" ")} answered ${result.exitCode}: ${result.stdout}${result.stderr}`);
    return args.includes("--json") ? (JSON.parse(result.stdout) as { waits_for: string | null; next_steps: string[] }) : result.stdout;
  };
  const bare = cli("--json");
  assert(typeof bare !== "string" && bare.waits_for === "registry" && bare.next_steps[0]?.startsWith("The spec check fails on every run until the repository has a spec registry and a spec.") && bare.next_steps[0].includes("`agentctl spec init --repo . --apply`, then `agentctl spec new --repo . --name <area> --apply`"), `ci init without a registry answered ${JSON.stringify(bare)}`);
  const applied = String(cli("--apply"));
  assert(applied.includes("Applied. Next:\n  - The spec check fails on every run"), `ci init --apply without a registry printed: ${applied}`);
  // The registry spec init writes holds one planned entry, which never runs.
  const template = readFileSync(join(ROOT, "integrations", "verification", "specs.toml.example"), "utf8");
  mkdirSync(join(repo, ".agent-configs"), { recursive: true });
  writeFileSync(join(repo, ".agent-configs", "specs.toml"), template);
  const plans = cli("--json");
  assert(typeof plans !== "string" && plans.waits_for === "spec" && plans.next_steps[0]?.startsWith("The spec check has nothing to run until the repository has a spec.") && !plans.next_steps[0].includes("spec init"), `ci init with planned entries alone answered ${JSON.stringify(plans)}`);
  mkdirSync(join(repo, "spec", "notes"), { recursive: true });
  writeFileSync(join(repo, "spec", "notes", "index.md"), "# Notes\n\n## Story: Add a note\n");
  const ready = cli("--json");
  assert(typeof ready !== "string" && ready.waits_for === null && !ready.next_steps.some((step) => step.includes("spec init") || step.includes("nothing to run")), `ci init with a registry and a spec answered ${JSON.stringify(ready)}`);
}

/**
 * `--triggers pr` runs on pushes to the repository's default branch (origin/HEAD, else main), or
 * to the one --branch names, and later runs of `ci init` and `skills upgrade` keep it.
 */
function ciBranchChecks(dir: string): string[] {
  if (!commandPath("git")) return ["the branch the pr workflow runs on (git is not installed)"];
  const git = (repo: string, ...args: string[]) => {
    const result = runCommand("git", ["-C", repo, ...args], { timeoutMs: 30_000 });
    assert(result.exitCode === 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  };
  const fixture = (name: string, originHead?: string) => {
    const repo = join(dir, name);
    mkdirSync(repo);
    git(repo, "init", "--quiet");
    if (originHead) git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${originHead}`);
    return repo;
  };
  const cli = (repo: string, ...args: string[]) => {
    const result = runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "ci", "init", "--repo", repo, ...args], { cwd: ROOT, timeoutMs: 60_000 });
    const said = `${result.exitCode}: ${result.stdout}${result.stderr}`;
    return { exitCode: result.exitCode, said, body: args.includes("--json") && result.exitCode !== 2 ? JSON.parse(result.stdout) : undefined };
  };
  const pushes = (repo: string) => JSON.stringify((parseYaml(readFileSync(join(repo, CI_WORKFLOW), "utf8")) as any).on?.push?.branches);
  const says = (body: any, text: string) => (body.next_steps as string[]).some((step) => step.includes(text));

  // The default branch is dev.
  const repo = fixture("default-dev", "dev");
  const planned = cli(repo, "--triggers", "pr", "--json");
  assert(planned.exitCode === 0 && planned.body.branch === "dev" && says(planned.body, "on pushes to dev (the default branch, from origin/HEAD)"), `--triggers pr did not plan pushes to the default branch: ${planned.said}`);
  assert(cli(repo, "--triggers", "pr", "--apply").exitCode === 0 && pushes(repo) === '["dev"]', `--triggers pr --apply does not run on pushes to dev: ${pushes(repo)}`);
  // The default branch moves; the workflow keeps the branch it was given, here and in skills upgrade.
  git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  const kept = cli(repo, "--json");
  assert(kept.body.ops[0].status === "present" && kept.body.branch === "dev" && says(kept.body, "on pushes to dev (as the workflow already has it)"), `a later ci init moved the workflow off its branch: ${kept.said}`);
  const upgrade = planUpgrade(repo);
  assert(upgrade.managed.length === 1 && upgrade.managed[0].status === "present", `skills upgrade would change the workflow's branch: ${JSON.stringify(upgrade.managed.map((op) => op.detail))}`);
  // --branch chooses another, which later runs keep as well.
  const chosen = cli(repo, "--branch", "release/2.x", "--apply", "--json");
  assert(chosen.exitCode === 0 && chosen.body.ops[0].status === "upgrade" && pushes(repo) === '["release/2.x"]' && says(chosen.body, "on pushes to release/2.x (as --branch names it)"), `--branch did not move the pushes: ${chosen.said}`);
  assert(cli(repo, "--json").body.branch === "release/2.x" && planUpgrade(repo).managed[0].status === "present", "a later run dropped the branch --branch chose");

  // Version 2 wrote main into every pr workflow; that was no choice, so an unedited one moves to the default branch.
  const older = fixture("pr-version-2", "dev");
  const v2 = ciTemplate(CI_WORKFLOW, "pr").content.replace("ci-spec-check 3\n", "ci-spec-check 2\n").replace('branches: ["main"]', "branches: [main]");
  mkdirSync(join(older, ".github", "workflows"), { recursive: true });
  mkdirSync(join(older, ".agent-configs"), { recursive: true });
  writeFileSync(join(older, CI_WORKFLOW), v2);
  writeFileSync(join(older, MANIFEST_FILE), JSON.stringify({ schema_version: 1, about: "test", managed: { [CI_WORKFLOW]: { kind: "file", template: "ci-spec-check-pr", version: 2, sha256: sha256Text(v2) } } }));
  const moved = planUpgrade(older).managed[0];
  assert(moved?.status === "upgrade" && moved.target.kind === "file" && moved.target.content.includes('branches: ["dev"]'), `skills upgrade keeps main from a version 2 workflow: ${moved?.status} ${moved?.detail}`);
  const upgraded = cli(older, "--apply", "--json");
  assert(upgraded.exitCode === 0 && upgraded.body.ops[0].status === "upgrade" && upgraded.body.branch === "dev" && pushes(older) === '["dev"]', `ci init keeps main from a version 2 workflow: ${upgraded.said}`);

  // No origin/HEAD: main, and the plan says why.
  const plain = fixture("no-origin");
  const fallback = cli(plain, "--triggers", "pr", "--json");
  assert(fallback.body.branch === "main" && says(fallback.body, "on pushes to main (there is no origin/HEAD here, so main)"), `without origin/HEAD the plan answered ${fallback.said}`);
  // --branch is for the pr variant only, and takes a plain branch name.
  const manual = cli(plain, "--branch", "dev");
  assert(manual.exitCode === 2 && manual.said.includes("only --triggers pr adds"), `--branch for a workflow that runs by hand answered ${manual.said}`);
  for (const name of ["feature/*", "a..b", "-x", "two words", '"quoted"', "topic.lock", "end/"]) {
    const refused = cli(plain, "--triggers", "pr", "--branch", name);
    assert(refused.exitCode === 2 && refused.said.includes("is not a branch name the workflow can carry"), `--branch ${name} answered ${refused.said}`);
  }
  assert(!existsSync(join(plain, CI_WORKFLOW)), "a refused --branch wrote the workflow");
  return [];
}

/** A run that fails gives nothing to commit, and says whether the workflow was written. */
function ciFailureChecks(dir: string): void {
  const run = (repo: string, ...args: string[]) => runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "ci", "init", "--repo", repo, ...args], { cwd: ROOT, timeoutMs: 60_000 });
  const noSteps = (out: string) => !out.includes("Applied") && !out.includes("pass --apply") && !out.includes("Commit ");
  const damaged = join(dir, "damaged");
  mkdirSync(join(damaged, ".agent-configs"), { recursive: true });
  writeFileSync(join(damaged, MANIFEST_FILE), "not json\n");
  for (const args of [[], ["--apply"]]) {
    const result = run(damaged, ...args);
    assert(result.exitCode === 1 && result.stdout.includes("Nothing was written.") && noSteps(result.stdout), `ci init ${args.join(" ")} with a damaged record answered ${result.exitCode}: ${result.stdout}${result.stderr}`);
  }
  // Something else where the workflow's folder goes: refused, and no manifest is created.
  const occupied = join(dir, "occupied");
  mkdirSync(occupied);
  writeFileSync(join(occupied, ".github"), "x\n");
  const refused = run(occupied, "--apply", "--json");
  const answer = JSON.parse(refused.stdout) as { applied: boolean; problem?: string; next_steps: string[] };
  assert(refused.exitCode === 1 && answer.applied === false && answer.problem?.startsWith(CI_WORKFLOW) === true && answer.next_steps.length === 0 && !existsSync(join(occupied, MANIFEST_FILE)), `ci init --apply into a file answered ${refused.exitCode}: ${refused.stdout}${refused.stderr}`);
  // Root writes into a read-only folder, and Windows has no such mode.
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const shut = join(dir, "shut");
  mkdirSync(join(shut, ".github", "workflows"), { recursive: true });
  chmodSync(join(shut, ".github", "workflows"), 0o555);
  try {
    const result = run(shut, "--apply", "--json");
    const view = JSON.parse(result.stdout) as { applied: boolean; problem?: string };
    assert(result.exitCode === 1 && view.applied === false && view.problem?.includes("EACCES") === true && !existsSync(join(shut, MANIFEST_FILE)), `ci init --apply into a read-only folder answered ${result.exitCode}: ${result.stdout}${result.stderr}`);
    const text = run(shut, "--apply");
    assert(text.exitCode === 1 && text.stdout.includes("Nothing was written.") && !existsSync(join(shut, MANIFEST_FILE)), `ci init --apply into a read-only folder printed: ${text.stdout}${text.stderr}`);
  } finally {
    chmodSync(join(shut, ".github", "workflows"), 0o755);
  }
  const locked = join(dir, "locked");
  mkdirSync(join(locked, ".agent-configs"), { recursive: true });
  chmodSync(join(locked, ".agent-configs"), 0o555);
  try {
    const result = run(locked, "--apply");
    assert(result.exitCode === 1 && result.stdout.includes("The workflow is written but not recorded.") && noSteps(result.stdout) && existsSync(join(locked, CI_WORKFLOW)), `ci init --apply that cannot save its record answered ${result.exitCode}: ${result.stdout}${result.stderr}`);
  } finally {
    chmodSync(join(locked, ".agent-configs"), 0o755);
  }
}

/** A workflow folder that leads into .git: nothing is written or called applied, and the setup says why. */
async function ciPlaceChecks(dir: string): Promise<string[]> {
  if (process.platform === "win32") return ["a workflow folder reached through a link (Windows needs a privilege to make one)"];
  const repo = join(dir, "placed");
  mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
  symlinkSync(join(".git", "hooks"), join(repo, ".github"));
  const cli = (...args: string[]) => runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "ci", "init", "--repo", repo, ...args], { cwd: ROOT, timeoutMs: 60_000 });
  for (const args of [[], ["--apply"]]) {
    const run = cli(...args);
    assert(run.exitCode === 1 && run.stdout.includes("leads into .git") && run.stdout.includes("Nothing was written.") && !run.stdout.includes("Applied") && !run.stdout.includes("Commit "), `ci init ${args.join(" ")} answered ${run.exitCode}: ${run.stdout}${run.stderr}`);
  }
  const json = JSON.parse(cli("--apply", "--json").stdout) as { applied: boolean; problem?: string; next_steps: string[] };
  assert(json.applied === false && json.problem?.startsWith(`${CI_WORKFLOW} is under`) && json.problem.includes("leads into .git") && json.next_steps.length === 0 && readdirSync(join(repo, ".git", "hooks")).length === 0, `ci init --json answered ${JSON.stringify(json)}`);
  assert(!existsSync(join(repo, MANIFEST_FILE)), "a refused ci init created a manifest");
  const step = (await setupStatus(repo, { id: "r", name: "r", display: "~/r" }, { probe: () => Promise.resolve([]) })).steps.find((item) => item.label === "Add the CI check")!;
  assert(step.state === "error" && step.detail.includes("leads into .git"), `the setup says of the workflow: ${JSON.stringify(step)}`);
  // A symlink at the workflow's own place is not written through, and nothing calls it kept on purpose.
  const linked = join(dir, "linked-workflow");
  mkdirSync(join(linked, ".github", "workflows"), { recursive: true });
  writeFileSync(join(linked, "shared.yml"), "name: shared\n");
  symlinkSync(join("..", "..", "shared.yml"), join(linked, CI_WORKFLOW));
  const symlinked = runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "ci", "init", "--repo", linked, "--apply"], { cwd: ROOT, timeoutMs: 60_000 });
  assert(symlinked.exitCode === 1 && symlinked.stdout.includes(`${CI_WORKFLOW} is a symlink; it is never written through; nothing written`) && !symlinked.stdout.includes("left as it is") && readFileSync(join(linked, "shared.yml"), "utf8") === "name: shared\n", `ci init --apply onto a symlinked workflow answered ${symlinked.exitCode}: ${symlinked.stdout}${symlinked.stderr}`);
  const ci = (await setupStatus(linked, { id: "l", name: "l", display: "~/l" }, { probe: () => Promise.resolve([]) })).steps.find((item) => item.label === "Add the CI check")!;
  assert(ci.state === "error" && ci.detail.includes("is a symlink") && !ci.detail.includes("left as it is"), `the setup says of a symlinked workflow: ${JSON.stringify(ci)}`);
  return [];
}

export async function ciTemplateChecks(): Promise<string[]> {
  templateChecks();
  storeWorkflowChecks();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ci-template-")));
  try {
    const notes = [...pinChecks(), ...pinFixtureChecks(), ...lineEndingChecks(), ...shellChecks(dir), ...storeQuintChecks(dir), ...installChecks(dir), ...githubPackagesChecks(dir), ...nodeVersionChecks(dir), ...quintHomeChecks(dir), ...ciBranchChecks(dir)];
    ciInitChecks(dir);
    ciWaitChecks(dir);
    ciFailureChecks(dir);
    return [...notes, ...(await ciPlaceChecks(dir))];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
