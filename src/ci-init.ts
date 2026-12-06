// `agentctl ci init --repo DIR [--triggers manual|pr] [--apply] [--json] [--diff]`: install the
// spec-check workflow (integrations/ci/spec-check.yml) into a repository as
// .github/workflows/spec-check.yml. It is plan-first: without --apply it only reports. The file
// is recorded in the repository's .agent-configs/managed.json, so a newer template replaces it
// only while it is unedited; an edited workflow belongs to the repository and is left alone.
//
// The template runs by hand (workflow_dispatch). `--triggers pr` is the owner's decision to run
// it on every pull request and on pushes to the default branch as well; it is a recorded variant
// of the same template, so it stays upgradable. Without the option a repository keeps the
// variant it has. The branch is the one an unedited workflow already names, else origin/HEAD's,
// else main; `--branch NAME` chooses another.
//
// A repository that installs from GitHub Packages gets the GitHub Packages variant: `packages:
// read`, and the job's own token for the install step alone. Which one is read from the
// repository's registry settings each time, so it is not recorded and follows those files.
//
// A repository whose .node-version or .nvmrc names a Node release the spec check runs on gets a
// workflow that sets Node up from that file instead of Node 22. That too is read from the
// repository each time and not recorded.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT, parseArgs, runCommand } from "./core.ts";
import { MANIFEST_FILE, STATUS_ICON, applyManaged, diffManaged, isRefused, planManaged, readManifest, refusalOf, resolveInRepo, sha256Text, writeManifest, type FileTarget, type ManagedOp, type Manifest } from "./managed-files.ts";
import { SPEC_CONFIG_FILES, unreadable } from "./repo-paths.ts";
import { findLiterateSpecFiles } from "./spec-literate.ts";
import { REGISTRY_FILE, parseRegistry } from "./spec-registry.ts";

export const CI_TEMPLATE = "ci-spec-check";
/** The same template with the pull_request and push triggers the owner chose. */
export const CI_TEMPLATE_PR = "ci-spec-check-pr";
export const CI_TEMPLATE_FILE = "integrations/ci/spec-check.yml";
export const CI_WORKFLOW = ".github/workflows/spec-check.yml";
export const CI_DIFF_HINT = "agentctl ci init --repo . --diff";

export type CiTriggers = "manual" | "pr";
const MANUAL_ON = "\non:\n  workflow_dispatch:\n";
const prOn = (branch: string) => `\non:\n  workflow_dispatch:\n  pull_request:\n  push:\n    branches: [${JSON.stringify(branch)}]\n`;
/** The pr variant's branch, as the template writes it from version 3 on. */
const PR_BRANCH = /\n {2}push:\n {4}branches: \["([^"\n]*)"\]\n/u;

/** GitHub Packages' npm registry, and the settings files that name the registries a repository installs from. */
export const GITHUB_PACKAGES_HOST = "npm.pkg.github.com";
export const REGISTRY_SETTINGS_FILES: ReadonlyArray<string> = [".npmrc", ".yarnrc.yml", ".yarnrc", "bunfig.toml"];
/** Of those, the ones whose package manager reads no npm user config: the token reaches it only where the file names NODE_AUTH_TOKEN. */
const OWN_TOKEN_FILES: ReadonlyArray<string> = [".yarnrc.yml", "bunfig.toml"];
const READ_CONTENTS = "\npermissions:\n  contents: read\n";
const READ_PACKAGES = "\npermissions:\n  contents: read\n  packages: read\n";
const INSTALL_ENV = "          JS_MANAGER: ${{ steps.locks.outputs.js }}\n        run: |\n          set -euo pipefail\n";
const INSTALL_ENV_PACKAGES = [
  "          JS_MANAGER: ${{ steps.locks.outputs.js }}",
  "          # The job's own token, read-only, for this step alone: the repository installs from",
  "          # GitHub Packages.",
  "          NODE_AUTH_TOKEN: ${{ github.token }}",
  "        run: |",
  "          set -euo pipefail",
  "          # npm, pnpm and Yarn 1 read the token through this user config outside the checkout, as",
  "          # actions/setup-node writes it; the file names the variable, not its value. Yarn 2 and",
  "          # later, and Bun, read it where .yarnrc.yml or bunfig.toml names NODE_AUTH_TOKEN.",
  `          printf '%s\\n' '//${GITHUB_PACKAGES_HOST}/:_authToken=\${NODE_AUTH_TOKEN}' > "$RUNNER_TEMP/github-packages.npmrc"`,
  '          export NPM_CONFIG_USERCONFIG="$RUNNER_TEMP/github-packages.npmrc"',
  "",
].join("\n");

/** The files a repository names its Node release in, in the order `ci init` looks: the first one there decides. */
export const NODE_VERSION_FILES: ReadonlyArray<string> = [".node-version", ".nvmrc"];
/** The Node the template sets up when the repository names none the spec check runs on. */
const TEMPLATE_NODE = "22";
/**
 * The oldest Node the spec check runs on. The workflow starts agentctl with type stripping
 * (`node --experimental-strip-types`), which Node 22.6.0 was the first to have; it is the
 * minimum toolchains.yaml gives for node.
 */
export const NODE_FLOOR = "22.6.0";
/** The template's setup-node version line: the one line the Node version variant changes. */
const NODE_VERSION = `\n          node-version: "${TEMPLATE_NODE}"\n`;
/** A release, or a major or major.minor line of releases, with an optional leading v. */
const PLAIN_VERSION = /^v?(0|[1-9]\d*)(?:\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?)?$/u;
/**
 * The first Node major that ships without Corepack, which the install step uses for pnpm and Yarn.
 * Corepack's README: it is distributed with Node.js up to, but not including, 25.0.0.
 */
const COREPACK_DROPPED = 25;
/** The lockfiles whose package manager the install step enables through Corepack. */
const COREPACK_LOCKFILES: ReadonlyArray<string> = ["pnpm-lock.yaml", "yarn.lock"];

/** Which registry settings files name GitHub Packages, and which of those give its package manager no NODE_AUTH_TOKEN. */
export type GithubPackages = { readonly named: ReadonlyArray<string>; readonly tokenless: ReadonlyArray<string> };

/** The repository's Node version file, what its first non-empty line names, and whether the workflow sets Node up from it. */
export type NodeVersionFile = { readonly file: string; readonly names: string; readonly padded: boolean; readonly use: boolean };

/**
 * The repository's registry settings files that name GitHub Packages. A file is read only while
 * it stays inside the repository and out of .git (a link that leads out is not followed), and a
 * file that cannot be read names nothing.
 */
export function githubPackagesOf(repo: string): GithubPackages {
  const named: string[] = [];
  const tokenless: string[] = [];
  for (const file of REGISTRY_SETTINGS_FILES) {
    if (unreadable(repo, [file])) continue;
    let text: string;
    try {
      text = readFileSync(join(repo, file), "utf8");
    } catch {
      continue;
    }
    if (!text.includes(GITHUB_PACKAGES_HOST)) continue;
    named.push(file);
    if (OWN_TOKEN_FILES.includes(file) && !text.includes("NODE_AUTH_TOKEN")) tokenless.push(file);
  }
  return { named, tokenless };
}

/**
 * Whether a plain version names a Node the spec check runs on: NODE_FLOOR or later. A minor or
 * patch left out counts as the newest, since actions/setup-node installs the newest release of
 * "22" or "22.6".
 */
function runsSpecCheck(named: string): boolean {
  const match = PLAIN_VERSION.exec(named);
  if (!match) return false;
  for (const [index, least] of NODE_FLOOR.split(".").map(Number).entries()) {
    const part = match[index + 1];
    if (part === undefined) return true;
    if (Number(part) !== least) return Number(part) > least;
  }
  return true;
}

/**
 * The first of NODE_VERSION_FILES the repository has at its root, read as githubPackagesOf reads
 * registry settings: a link that leads out of the repository, or a file that cannot be read, is
 * not there. The workflow sets Node up from it when its first non-empty line, trimmed, is a
 * plain version (an optional v, then a major, major.minor or major.minor.patch) the spec check
 * runs on. An alias such as lts/* or node, a range, or an older release leaves Node 22. So does a
 * version with white space around it when more lines follow (padded): actions/setup-node reads
 * the first line that holds a version alone, or else the whole file, trimmed, so it would read
 * another line, or fail.
 */
export function nodeVersionFileOf(repo: string): NodeVersionFile | undefined {
  for (const file of NODE_VERSION_FILES) {
    if (unreadable(repo, [file])) continue;
    let text: string;
    try {
      text = readFileSync(join(repo, file), "utf8");
    } catch {
      continue;
    }
    const lines = text.split("\n").map((line) => line.replace(/\r$/u, "")).filter((line) => line.trim() !== "");
    const first = lines[0] ?? "";
    const names = first.trim();
    const padded = first !== names && lines.length > 1;
    return { file, names, padded, use: !padded && runsSpecCheck(names) };
  }
  return undefined;
}

/** The file the workflow sets Node up from, or undefined for the template's Node 22. */
function nodeFileFor(node: NodeVersionFile | undefined): string | undefined {
  return node?.use ? node.file : undefined;
}

/**
 * The pnpm and Yarn lockfiles at the repository's root: with one of them, the install step
 * enables that package manager through Corepack. As with the Node version files, a link that
 * leads out of the repository is not there, and neither is anything but a file.
 */
function corepackLockfilesOf(repo: string): string[] {
  return COREPACK_LOCKFILES.filter((file) => {
    if (unreadable(repo, [file])) return false;
    try {
      return statSync(join(repo, file)).isFile();
    } catch {
      return false;
    }
  });
}

export function isCiTemplate(template: string): boolean {
  return template === CI_TEMPLATE || template === CI_TEMPLATE_PR;
}

export function triggersOf(template: string): CiTriggers {
  return template === CI_TEMPLATE_PR ? "pr" : "manual";
}

/**
 * A branch name the workflow can carry as it is: letters, digits and . _ - between slashes, so
 * neither YAML nor a branch filter's pattern characters change what it means.
 */
export function isBranchName(name: string): boolean {
  return name.length <= 255 && /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/u.test(name) && !name.includes("..") && !name.endsWith(".") && !name.endsWith(".lock");
}

/** Where the branch of the pr variant came from. */
export type BranchSource = "option" | "workflow" | "origin" | "fallback";
export type CiBranch = { readonly branch: string; readonly source: BranchSource };

/** The branch origin/HEAD names (the remote's default branch), read without taking Git's locks. */
function originHead(repo: string): string | undefined {
  const result = runCommand("git", ["-C", repo, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { env: { GIT_OPTIONAL_LOCKS: "0" }, timeoutMs: 10_000 });
  const ref = result.exitCode === 0 ? result.stdout.trim() : "";
  const branch = ref.startsWith("origin/") ? ref.slice("origin/".length) : "";
  return isBranchName(branch) ? branch : undefined;
}

/**
 * The branch whose pushes the pr variant runs on: the one an unedited pr workflow already names
 * (it was chosen before), else the repository's default branch (origin/HEAD), else main. The
 * workflow counts only while it still matches its record, from version 3 on, the first to write
 * a branch other than main.
 */
export function ciBranch(repo: string, manifest: Manifest): CiBranch {
  const recorded = manifest.managed[CI_WORKFLOW];
  if (recorded?.template === CI_TEMPLATE_PR && recorded.version >= 3) {
    const path = resolveInRepo(repo, CI_WORKFLOW);
    let text: string | null = null;
    try {
      text = typeof path === "string" ? readFileSync(path, "utf8").replace(/\r\n/gu, "\n") : null;
    } catch {
      text = null;
    }
    const named = text !== null && sha256Text(text) === recorded.sha256 ? PR_BRANCH.exec(text)?.[1] : undefined;
    if (named !== undefined && isBranchName(named)) return { branch: named, source: "workflow" };
  }
  const origin = originHead(repo);
  return origin ? { branch: origin, source: "origin" } : { branch: "main", source: "fallback" };
}

/**
 * The workflow for the variant a repository has recorded (manual when none), at its branch, with
 * GitHub Packages when its settings name them, and Node from its Node version file when that
 * names a Node the spec check runs on.
 */
export function recordedCiTemplate(repo: string, manifest: Manifest, path: string = CI_WORKFLOW): FileTarget {
  const recorded = manifest.managed[CI_WORKFLOW];
  const triggers = recorded && isCiTemplate(recorded.template) ? triggersOf(recorded.template) : "manual";
  return ciTemplate(path, triggers, triggers === "pr" ? ciBranch(repo, manifest).branch : undefined, githubPackagesOf(repo).named.length > 0, nodeFileFor(nodeVersionFileOf(repo)));
}

/** The workflow template as a managed file. Its version is the number on its first line. */
export function ciTemplate(path: string = CI_WORKFLOW, triggers: CiTriggers = "manual", branch = "main", packages = false, nodeFile?: string): FileTarget {
  return ciTemplateFrom(readFileSync(join(ROOT, CI_TEMPLATE_FILE), "utf8"), path, triggers, branch, packages, nodeFile);
}

/**
 * The managed file for a given template text. Line endings are made LF first, so a checkout that
 * converts them (Git for Windows with core.autocrlf) writes and hashes the same bytes as any other.
 * With `packages`, the job may read GitHub Packages and the install step alone gets its token.
 * With `nodeFile`, one of NODE_VERSION_FILES, setup-node reads the Node version from that file;
 * the step's version line is the only line that changes.
 */
export function ciTemplateFrom(raw: string, path: string = CI_WORKFLOW, triggers: CiTriggers = "manual", branch = "main", packages = false, nodeFile?: string): FileTarget {
  const text = raw.replace(/\r\n/gu, "\n");
  const match = /^# agent-sync-template: ci-spec-check (\d+)\n/u.exec(text);
  if (!match) throw new Error(`${CI_TEMPLATE_FILE} must start with "# agent-sync-template: ${CI_TEMPLATE} <version>"`);
  if (text.split(MANUAL_ON).length !== 2) throw new Error(`${CI_TEMPLATE_FILE} must have exactly one "on:" block with workflow_dispatch alone`);
  if (text.split(READ_CONTENTS).length !== 2 || text.split(INSTALL_ENV).length !== 2) throw new Error(`${CI_TEMPLATE_FILE} must grant read access to contents alone, once, and give the install step JS_MANAGER alone`);
  if (text.split(NODE_VERSION).length !== 2) throw new Error(`${CI_TEMPLATE_FILE} must set up Node once, with node-version: "${TEMPLATE_NODE}"`);
  if (triggers === "pr" && !isBranchName(branch)) throw new Error(`${JSON.stringify(branch)} is not a branch name the workflow can carry`);
  if (nodeFile !== undefined && !NODE_VERSION_FILES.includes(nodeFile)) throw new Error(`${JSON.stringify(nodeFile)} is not a Node version file the workflow reads`);
  const triggered = triggers === "pr" ? text.replace(MANUAL_ON, prOn(branch)) : text;
  const packaged = packages ? triggered.replace(READ_CONTENTS, READ_PACKAGES).replace(INSTALL_ENV, INSTALL_ENV_PACKAGES) : triggered;
  const content = nodeFile === undefined ? packaged : packaged.replace(NODE_VERSION, `\n          node-version-file: ${nodeFile}\n`);
  return { kind: "file", path, template: triggers === "pr" ? CI_TEMPLATE_PR : CI_TEMPLATE, version: Number(match[1]), content };
}

export type CiPlan = { readonly repo: string; readonly manifest: Manifest; readonly triggers: CiTriggers; readonly branch?: CiBranch; readonly packages: GithubPackages; readonly node?: NodeVersionFile; readonly ops: ManagedOp[]; readonly problem?: string };

/**
 * Plan the workflow for one repository. Reads only. Without triggers, the recorded variant
 * stands; the pr variant runs on pushes to `branch`, or to the branch ciBranch finds. The GitHub
 * Packages variant is chosen when the repository's registry settings name GitHub Packages, and
 * Node comes from the repository's Node version file when that names a Node the check runs on.
 */
export function planCiInit(repoDir: string, triggers?: CiTriggers, branch?: string): CiPlan {
  const repo = resolve(repoDir);
  const { manifest, problem } = readManifest(repo);
  const recorded = manifest.managed[CI_WORKFLOW];
  const chosen = triggers ?? (recorded && isCiTemplate(recorded.template) ? triggersOf(recorded.template) : "manual");
  const pushes = chosen === "pr" ? (branch === undefined ? ciBranch(repo, manifest) : { branch, source: "option" as const }) : undefined;
  const packages = githubPackagesOf(repo);
  const node = nodeVersionFileOf(repo);
  return { repo, manifest, triggers: chosen, ...(pushes ? { branch: pushes } : {}), packages, ...(node ? { node } : {}), ops: planManaged(repo, [ciTemplate(CI_WORKFLOW, chosen, pushes?.branch, packages.named.length > 0, nodeFileFor(node))], manifest, { hint: () => CI_DIFF_HINT }), ...(problem ? { problem } : {}) };
}

/**
 * Write the workflow and its record. With a manifest problem nothing is written, and with
 * nothing to record the manifest is left alone; a manifest that cannot be saved comes back as
 * the problem (the next run adopts the unedited file).
 */
export function applyCiInit(plan: CiPlan): { ops: ManagedOp[]; problem?: string } {
  if (plan.problem) return { ops: plan.ops.map((op) => (op.status === "create" || op.status === "upgrade" ? { ...op, status: "kept" as const, record: false, detail: `${plan.problem}; nothing written` } : op)), problem: plan.problem };
  const ops = applyManaged(plan.repo, plan.ops, plan.manifest);
  if (!ops.some((op) => op.status !== "kept" && op.record)) return { ops };
  try {
    writeManifest(plan.repo, plan.manifest);
    return { ops };
  } catch (error) {
    return { ops, problem: error instanceof Error ? error.message : `${MANIFEST_FILE} was not written` };
  }
}

/** What the spec check lacks before the workflow can pass. */
export type CiWait = "registry" | "spec";

/**
 * What the repository needs before the spec check this workflow runs can pass, or undefined
 * when it has it: without a registry the check fails on every run, and with no literate spec
 * and no registry entry that runs (one with a check, not planned) it has nothing to run. A
 * registry or spec settings file that is not read, or a registry that does not decode, is left
 * to `agentctl status` and `spec check`, which name the problem.
 */
export function ciWaitsFor(repo: string): CiWait | undefined {
  if (unreadable(repo, [...SPEC_CONFIG_FILES, REGISTRY_FILE])) return undefined;
  const file = join(repo, REGISTRY_FILE);
  if (!existsSync(file)) return "registry";
  try {
    const decoded = parseRegistry(readFileSync(file, "utf8"));
    if (!decoded.ok) return undefined;
    if ((decoded.registry.spec ?? []).some((entry) => entry.status !== "planned" && entry.check !== undefined)) return undefined;
    return findLiterateSpecFiles(repo).length > 0 ? undefined : "spec";
  } catch {
    return undefined;
  }
}

/** Why the workflow waits, and what comes first, as `ci init` and the setup checklist say it. */
export const CI_WAITS: Readonly<Record<CiWait, { readonly why: string; readonly first: string }>> = {
  registry: { why: "the spec check fails on every run until the repository has a spec registry and a spec", first: "First `agentctl spec init --repo . --apply`, then `agentctl spec new --repo . --name <area> --apply`." },
  spec: { why: "the spec check has nothing to run until the repository has a spec", first: "First `agentctl spec new --repo . --name <area> --apply`." },
};

const BRANCH_FROM: Record<BranchSource, string> = {
  option: "as --branch names it",
  workflow: "as the workflow already has it",
  origin: "the default branch, from origin/HEAD",
  fallback: "there is no origin/HEAD here, so main",
};

/** What the GitHub Packages variant gives the job, and what a settings file that reads no NODE_AUTH_TOKEN still needs. */
function packageSteps(packages: GithubPackages): string[] {
  if (packages.named.length === 0) return [];
  const names = packages.named.join(" and ");
  return [
    `${names} ${packages.named.length === 1 ? "names" : "name"} GitHub Packages, so the workflow also asks for \`packages: read\`, and its install step alone gets the job's own token as NODE_AUTH_TOKEN.`,
    ...packages.tokenless.map((file) =>
      file === ".yarnrc.yml"
        ? `${file} names no NODE_AUTH_TOKEN, so Yarn gets no token for GitHub Packages: give the scope that names ${GITHUB_PACKAGES_HOST} \`npmAuthToken: "\${NODE_AUTH_TOKEN:-}"\`.`
        : `${file} names no NODE_AUTH_TOKEN, so Bun gets no token for GitHub Packages: give the scope that names ${GITHUB_PACKAGES_HOST} \`token = "$NODE_AUTH_TOKEN"\`.`,
    ),
  ];
}

/**
 * Which Node the workflow sets up, when the repository has a Node version file, and why not that
 * file's when it names none the check runs on. Only a plain version is repeated from the file.
 * When the file's Node ships without Corepack and `lockfiles` holds a pnpm or Yarn lockfile, it
 * also says that the install step's `corepack enable` relies on a Corepack from elsewhere.
 */
function nodeSteps(node: NodeVersionFile | undefined, lockfiles: ReadonlyArray<string>): string[] {
  if (!node) return [];
  if (node.use) {
    const major = Number(PLAIN_VERSION.exec(node.names)?.[1]);
    return [
      `${node.file} names Node ${node.names}, so the workflow sets up Node from that file (\`node-version-file\`) instead of the fixed \`node-version: "${TEMPLATE_NODE}"\`.`,
      ...(major >= COREPACK_DROPPED && lockfiles.length > 0
        ? [`Node ${COREPACK_DROPPED} and later ship without Corepack, which the install step uses for pnpm and Yarn. With ${lockfiles.join(" and ")} here, \`corepack enable\` relies on a Corepack from elsewhere on the runner's PATH, so check the first run.`]
        : []),
    ];
  }
  const why = node.padded && runsSpecCheck(node.names)
    ? `has white space around ${node.names} and more lines after it, and actions/setup-node reads the first line that holds a version alone, or else the whole file`
    : PLAIN_VERSION.test(node.names)
      ? `names Node ${node.names}, older than ${NODE_FLOOR}, the oldest Node the spec check runs on`
      : node.names === ""
        ? "names no Node version"
        : "has no plain version such as 22.15.1 on its first line that is not blank (an alias such as lts/* or node, a range or a comment is not one)";
  return [`${node.file} ${why}, so the workflow sets up Node ${TEMPLATE_NODE}.`];
}

function nextSteps(triggers: CiTriggers, branch: CiBranch | undefined, changes: boolean, waits: CiWait | undefined, packages: GithubPackages, node: NodeVersionFile | undefined, lockfiles: ReadonlyArray<string>): string[] {
  const wait = waits ? CI_WAITS[waits] : undefined;
  return [
    ...(wait ? [`${wait.why.charAt(0).toUpperCase()}${wait.why.slice(1)}. ${wait.first}`] : []),
    ...(changes ? [`Commit ${CI_WORKFLOW} and ${MANIFEST_FILE} together.`] : []),
    ...packageSteps(packages),
    ...nodeSteps(node, lockfiles),
    "The check is frozen: it fails until a person signs off the specs (`agentctl spec accept --repo . --apply`, and `--only ID` for each frontmatter spec) and commits what that writes.",
    triggers === "pr" && branch
      ? `It runs on every pull request, on pushes to ${branch.branch} (${BRANCH_FROM[branch.source]}) and by hand; \`--branch NAME\` names another branch, and \`--triggers manual\` takes the automatic triggers away again.`
      : "It runs by hand (Actions > Spec check > Run workflow). Running it on every pull request is the repository owner's decision: `--triggers pr`.",
  ];
}

export function ciCommand(args: string[]): number {
  const usage = "usage: agentctl ci init --repo DIR [--triggers manual|pr] [--branch NAME] [--apply] [--json] [--diff]";
  if (args[0] !== "init") {
    console.error(usage);
    return 2;
  }
  const parsed = parseArgs(args.slice(1));
  const repoArg = parsed.values.get("--repo");
  const triggers = parsed.values.get("--triggers");
  const branch = parsed.values.get("--branch");
  if (!repoArg || parsed.positional.length > 0 || (triggers !== undefined && triggers !== "manual" && triggers !== "pr") || parsed.flags.has("--triggers") || parsed.flags.has("--branch")) {
    console.error(usage);
    return 2;
  }
  if (branch !== undefined && !isBranchName(branch)) {
    console.error(`--branch ${JSON.stringify(branch)} is not a branch name the workflow can carry: use letters, digits and . _ - between slashes\n${usage}`);
    return 2;
  }
  const repo = resolve(repoArg);
  if (!existsSync(repo) || !statSync(repo).isDirectory()) {
    console.error(`${repoArg} is not a folder`);
    return 1;
  }
  let plan: CiPlan;
  try {
    plan = planCiInit(repo, triggers as CiTriggers | undefined, branch);
  } catch (error) {
    // The store's template cannot be used (a damaged checkout): say so, without a stack trace.
    console.error(`${error instanceof Error ? error.message : String(error)}; nothing was changed`);
    return 1;
  }
  if (branch !== undefined && plan.triggers !== "pr") {
    console.error(`--branch names the branch whose pushes run the check, which only --triggers pr adds; this workflow runs by hand\n${usage}`);
    return 2;
  }
  if (parsed.flags.has("--diff")) {
    process.stdout.write(diffManaged(repo, plan.ops[0].target));
    return 0;
  }
  const apply = parsed.flags.has("--apply");
  const { ops, problem } = apply ? applyCiInit(plan) : { ops: plan.ops, problem: plan.problem };
  // A place the workflow cannot go, such as a folder that leads out of the repository, and a
  // write that was planned but did not happen are failures; a kept edit is not.
  const refused = plan.ops.find(isRefused);
  const lost = ops.find((op, index) => op.status === "kept" && plan.ops[index].status !== "kept");
  const failed = Boolean(problem) || refused !== undefined || lost !== undefined;
  // What this run wrote (the workflow, or only its record), or the plan would write.
  const changes = (apply ? ops : plan.ops).some((op) => op.record && op.status !== "kept");
  // After a failure there is nothing to commit yet, and after a run that changed nothing, nothing new.
  const waits = ciWaitsFor(repo);
  const steps = failed ? [] : nextSteps(plan.triggers, plan.branch, changes, waits, plan.packages, plan.node, corepackLockfilesOf(repo));
  const wrote = apply && ops.some((op) => op.status === "create" || op.status === "upgrade");
  const stopped = refused ?? lost;
  const said = problem ?? (stopped ? refusalOf(stopped) : undefined);
  if (parsed.flags.has("--json")) {
    const view = ops.map((op) => ({ kind: "workflow", path: op.target.path, status: op.status, detail: op.detail, template: op.target.template, version: op.target.version }));
    process.stdout.write(`${JSON.stringify({ schema_version: 1, kind: "ci-init", applied: apply && !failed, changed: apply && changes, repo, triggers: plan.triggers, branch: plan.branch?.branch ?? null, github_packages: plan.packages.named, node_version_file: nodeFileFor(plan.node) ?? null, waits_for: waits ?? null, ...(said ? { problem: said } : {}), ops: view, next_steps: steps }, null, 2)}\n`);
  } else {
    if (problem) console.error(`${problem}; fix it, then run the command again`);
    for (const op of ops) console.log(`${STATUS_ICON[op.status] ?? "·"} workflow ${op.target.path}: ${op.detail}`);
    if (failed) console.log(`${wrote ? "The workflow is written but not recorded." : "Nothing was written."} Fix what stands in the way, then run the command again.`);
    else if (!changes) console.log(`${apply ? "Nothing changed" : "Nothing to change"}: ${ops.some((op) => op.status === "kept") ? "your edited workflow stays as it is" : "the workflow and its record are up to date"}. Next:`);
    else console.log(apply ? "Applied. Next:" : "Plan only (no changes); pass --apply to write. After that:");
    for (const step of steps) console.log(`  - ${step}`);
  }
  return failed ? 1 : 0;
}
