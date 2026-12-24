// Console API: the read-only payloads and bounded local actions behind the CI Agent Sync
// console (the loopback web app and the desktop shell). Every payload is built from the
// reviewed YAML store or from a repository the workspace scan found; a request never names
// a path. The spec modules load Effect, so they are imported on demand, as the CLI does.

import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { HOME, ROOT, labelFor, readYaml } from "./core.ts";
import { installedBuild, isWithin } from "./operations.ts";

export const CONSOLE_SCHEMA_VERSION = 1;
const MAX_WORKSPACE_REPOS = 250;

/** The ten stages of `agentctl spec check`, in the order the pipeline runs them. */
export const CHECK_STAGES = [
  { id: "model", title: "Model", tool: "Quint", detail: "Every literate spec parses, Quint typechecks its module and the check reads every property and event Quint does. Without Quint, or Quint in a spec, the stage is skipped." },
  { id: "always", title: "Always", tool: "Quint", detail: "Invariants (`always*`) hold on simulated runs that take steps; with none to run, the stage is skipped. An event no run takes is a warning. `step*`, `leadsTo*`, `law*` and `refines*` rules are listed, not run." },
  { id: "sometimes", title: "Sometimes", tool: "Quint", detail: "Each `sometimes*` goal is reached by a simulated run past the initial state; with none to run, the stage is skipped." },
  { id: "replay", title: "Replay", tool: "ITF", detail: "Skipped: this check replays no trace against the code." },
  { id: "types", title: "Types", tool: "TypeScript", detail: "Skipped: this check does not run the TypeScript compiler." },
  { id: "proof", title: "Proof", tool: "LemmaScript + Dafny", detail: "Skipped: this check runs no proof." },
  { id: "tests", title: "Test citations", tool: "Citation audit", detail: "Tests cite the spec rule they check by its heading; drivers import `gen/` as types only. A test that names a spec file alone cites nothing, which is a warning." },
  { id: "traces", title: "Trace format", tool: "JSONL form", detail: "Recorded `test/traces/*.jsonl` runs are well formed, and one with no step after its initial state is a warning. Each event's name is compared with the specs' transitions, and one no spec has is a warning; their states are not compared with the model." },
  { id: "explore", title: "Explore", tool: "Bombadil", detail: "Skipped: this check runs no exploration. The reason names the web pages and Bombadil specs it found." },
  { id: "review", title: "Review", tool: "spec/lock.json", detail: "Every changed story, rule and contract has human sign-off." },
] as const;

/**
 * The delivery map: the end-to-end path from an idea to a shipped, verified app. Each
 * phase names the command that runs it here and the gate that stops it, so the console can
 * show one pipeline whether a team arrives from a template-first stack or a spec-first one.
 */
export const DELIVERY_PHASES = [
  { id: "idea", title: "Idea", command: "agentctl spec new --repo . --name <name> --apply", gate: "A story names the user and the outcome", output: "spec/<name>.md with stories", skills: ["spec-first"] },
  { id: "spec", title: "Spec", command: "agentctl spec stories --repo .", gate: "Every rule is checked against its Quint model", output: "Stories, rules and a Quint model", skills: ["spec-first", "quint-spec", "sync"] },
  { id: "verify", title: "Verify", command: "agentctl spec check --repo .", gate: "No stage fails; a skipped stage never counts as passed", output: "10-stage evidence", skills: ["sync", "quint-spec", "bombadil-property"] },
  { id: "generate", title: "Generate", command: "agentctl spec gen --repo .", gate: "`--check` finds no drift from the model", output: "gen/ core, Effect adapter, React hook, replay", skills: ["sync", "shell"] },
  { id: "build", title: "Build", command: "agentctl spec verify --repo . --only <id>", gate: "Shell wired through parseEvent/parseState; tests cite rules", output: "Application shell over the generated core", skills: ["shell", "effect-schema-contract", "storybook-contract", "lemmascript-proof"] },
  { id: "review", title: "Review", command: "agentctl spec review --repo .", gate: "A human reads each finding in spec/lock.json", output: "Review findings", skills: ["spec-studio", "doc-claim-binding"] },
  { id: "accept", title: "Accept", command: "agentctl spec accept --repo . --apply", gate: "Sign-off records spec, model, generated-file and trace hashes", output: "spec/lock.json", skills: ["sync", "spec-studio"] },
  { id: "ship", title: "Ship", command: "agentctl platform evidence --strict", gate: "Redacted, hash-addressed release evidence", output: "local/evidence/ bundle", skills: ["doc-claim-binding"] },
] as const;

type Yaml = Record<string, any>;

function yamlOrEmpty(path: string): Yaml {
  try {
    return readYaml<Yaml>(path) || {};
  } catch {
    return {};
  }
}

function asList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string" && value) return [value];
  return [];
}

function displayHome(path: string): string {
  return path === HOME || path.startsWith(`${HOME}/`) ? `~${path.slice(HOME.length)}` : path;
}

/** The first-party, default and upstream skills with their per-harness install steps. */
export function skillsCatalog(): Yaml {
  const file = yamlOrEmpty(join(ROOT, "integrations", "skills.yaml"));
  const firstParty = file.first_party_skills || {};
  const template: Record<string, string> = firstParty.installs || {};
  const skills = (firstParty.skills || []).map((skill: Yaml) => {
    const path = join(ROOT, String(skill.path || `skills/${skill.id}/SKILL.md`));
    const body = existsSync(path) ? readFileSync(path, "utf8") : "";
    const description = /description:\s*>-?\s*\n((?:\s{2,}.*\n)+)/u.exec(body)?.[1].replace(/\s+/gu, " ").trim();
    return {
      id: String(skill.id),
      name: labelFor(String(skill.id)),
      path: String(skill.path || ""),
      purpose: String(skill.purpose || ""),
      load_when: description || "",
      lines: body ? body.split("\n").length : 0,
      installs: Object.fromEntries(Object.entries(template).map(([harness, step]) => [harness, String(step).replaceAll("{id}", String(skill.id))])),
    };
  });
  const defaults = (file.default_skills || []).map((skill: Yaml) => ({
    id: String(skill.id),
    repository: String(skill.repository || ""),
    license: String(skill.license || ""),
    pinned_commit: String(skill.pinned_commit || ""),
    purpose: String(skill.purpose || ""),
    installs: skill.installs || {},
    not_applicable: asList(skill.not_applicable),
  }));
  const packs = (file.upstream_skill_packs || []).map((pack: Yaml) => ({
    id: String(pack.id),
    repository: String(pack.repository || ""),
    pinned_commit: String(pack.pinned_commit || ""),
    license: String(pack.license || ""),
    purpose: String(pack.purpose || ""),
    included: (pack.include || []).length,
    excluded: (pack.exclude || []).length,
    install: pack.install || {},
  }));
  return { policy: file.policy || {}, source: firstParty.source || "", license: firstParty.license || "", first_party: skills, defaults, packs };
}

/** The pinned verification toolchains and their adoption rings, without probing. */
export function toolchainCatalog(): Yaml[] {
  const file = yamlOrEmpty(join(ROOT, "integrations", "verification", "toolchains.yaml"));
  const entries = file.toolchains || {};
  const list = Array.isArray(entries) ? entries : Object.entries(entries).map(([id, value]) => ({ id, ...(value as Yaml) }));
  return list.map((item: Yaml) => ({
    id: String(item.id),
    name: String(item.name || labelFor(String(item.id))),
    kind: String(item.kind || "tool"),
    ring: String(item.ring || "assess"),
    version: item.version ? String(item.version) : item.minimum ? `>= ${item.minimum}` : "",
    purpose: String(item.purpose || ""),
    provides: asList(item.provides),
    license: String(item.licence || item.license || ""),
    traps: asList(item.traps).length,
  }));
}

/** The workflow packs: a portable task vocabulary with its approval policy. */
export function workflowCatalog(): Yaml[] {
  const packs = yamlOrEmpty(join(ROOT, "integrations", "workflow-packs.yaml")).packs || {};
  return Object.entries(packs).map(([id, pack]: [string, any]) => ({
    id,
    name: labelFor(id),
    profiles: asList(pack.profiles ?? pack.profile),
    bundles: asList(pack.bundles ?? pack.bundle),
    sequence: asList(pack.sequence),
    command: pack.command ? String(pack.command) : "",
    writes: String(pack.writes ?? false),
    requires: asList(pack.requires),
    output: pack.output ? String(pack.output) : "",
  }));
}

/** Blueprints: the reviewed full-stack app templates and the commands that scaffold them. */
export function blueprintCatalog(): Yaml[] {
  const file = yamlOrEmpty(join(ROOT, "integrations", "blueprints.yaml"));
  return Object.entries(file.blueprints || {}).map(([id, item]: [string, any]) => ({
    id,
    name: String(item.name || labelFor(id)),
    summary: String(item.summary || ""),
    privacy: String(item.privacy || ""),
    stack: item.stack || {},
    specs: asList(item.specs),
    skills: asList(item.skills),
    bundles: asList(item.bundles),
    pipeline: asList(item.pipeline),
    command: String(item.command || `agentctl new ${id} <dir>`),
  }));
}

/** Everything the console can show without running anything. */
export function consoleCatalog(overview: Yaml): Yaml {
  return {
    schema_version: CONSOLE_SCHEMA_VERSION,
    app: overview.app,
    generated_at: new Date().toISOString(),
    counts: {
      ...overview.counts,
      skills: skillsCatalog().first_party.length,
      toolchains: toolchainCatalog().length,
      workflows: workflowCatalog().length,
      blueprints: blueprintCatalog().length,
      stages: CHECK_STAGES.length,
    },
    stages: CHECK_STAGES,
    phases: DELIVERY_PHASES,
    skills: skillsCatalog(),
    toolchains: toolchainCatalog(),
    workflows: workflowCatalog(),
    blueprints: blueprintCatalog(),
    harnesses: overview.harnesses,
    providers: overview.providers,
    bundles: overview.bundles,
    profiles: overview.profiles,
    marketplace: overview.marketplace,
    mcp_servers: mcpCatalog(),
  };
}

function mcpCatalog(): Yaml[] {
  const servers = yamlOrEmpty(join(ROOT, "integrations", "mcp", "registry.yaml")).servers || {};
  return Object.entries(servers).map(([id, server]: [string, any]) => ({
    id,
    name: labelFor(id),
    owner: String(server.owner || ""),
    transport: String(server.transport || (server.url ? "http" : "stdio")),
    state: String(server.state || "disabled_until_reviewed"),
    capability: String(server.auth?.capability || ""),
    clients: asList(server.clients),
    notes: String(server.notes || server.description || ""),
  }));
}

// ── workspace repositories ──────────────────────────────────────────────────────────

export type WorkspaceRepo = {
  readonly id: string;
  readonly name: string;
  readonly display: string;
  readonly self: boolean;
  readonly specs: boolean;
  readonly registry: boolean;
  readonly x: boolean;
  readonly lock: boolean;
  readonly gen: boolean;
};

/** The workspace root that holds the sibling checkouts (CI_ROOT, else ~/devel/ci). */
export function workspaceRoot(): string {
  return resolve(process.env.CI_ROOT || join(HOME, "devel", "ci"));
}

function signals(path: string): Pick<WorkspaceRepo, "specs" | "registry" | "x" | "lock" | "gen"> {
  return {
    specs: existsSync(join(path, "spec")),
    gen: existsSync(join(path, "gen")),
    registry: existsSync(join(path, ".agent-configs", "specs.toml")),
    x: existsSync(join(path, "x.json")),
    lock: existsSync(join(path, "spec", "lock.json")),
  };
}

/** A folder named on the command line, listed for this run when the scan does not list it. */
let openedRepo: string | undefined;
/**
 * The scan skips folders whose name starts with ".", so no scanned id is ever one of these.
 * It differs per folder, so what the page remembers about one is never shown for another.
 */
function openedRepoId(path: string): string {
  return `.opened-${createHash("sha256").update(path).digest("hex").slice(0, 12)}`;
}

/** The repo id for a folder named on the command line (`agentctl spec studio --repo`). */
export function openRepo(dir: string): string {
  const real = realpathSync(dir);
  const listed = workspaceRepos().repos.find((repo) => {
    try {
      return realpathSync(repo.path) === real;
    } catch {
      return false;
    }
  });
  if (listed && isRepoId(listed.id)) return listed.id;
  openedRepo = real;
  return openedRepoId(real);
}

/**
 * A folder as the repository list shows it, never as an absolute path of this machine: `~/…`
 * under the home folder; elsewhere this store as `<store>` and the workspace root as
 * `<workspace>`, each with the rest of the path after it; any other folder by its name alone,
 * as `…/NAME`.
 */
export function listedFolder(path: string, root: string): string {
  return folderLister(root)(path);
}

function folderLister(root: string): (path: string) => string {
  const bases: Array<readonly [string, string]> = [];
  for (const [base, label] of [[ROOT, "<store>"], [root, "<workspace>"]] as const) {
    for (const variant of new Set([base, realOrSame(base)])) bases.push([variant, label]);
  }
  // The longest first, so a store inside the workspace reads as the store.
  bases.sort((a, b) => b[0].length - a[0].length);
  return (path) => {
    const home = displayHome(path);
    if (home !== path) return home;
    for (const [base, label] of bases) {
      if (path === base) return label;
      if (path.startsWith(`${base}${sep}`)) return `${label}/${path.slice(base.length + sep.length).split(sep).join("/")}`;
    }
    return `…/${basename(path)}`;
  };
}

/**
 * This store first, then a folder named on the command line, then every git checkout
 * directly under the workspace root. A request picks a repository from this list by id
 * and never sends a path; `display` and `root` are what listedFolder shows of a folder.
 */
export function workspaceRepos(root = workspaceRoot()): { root: string; repos: (WorkspaceRepo & { path: string })[] } {
  const listed = folderLister(root);
  const repos: (WorkspaceRepo & { path: string })[] = [{ id: "self", name: "CI-Agent-Sync (this store)", display: listed(ROOT), path: ROOT, self: true, ...signals(ROOT) }];
  if (openedRepo !== undefined) repos.push({ id: openedRepoId(openedRepo), name: basename(openedRepo), display: listed(openedRepo), path: openedRepo, self: false, ...signals(openedRepo) });
  let names: string[] = [];
  try {
    names = readdirSync(root).filter((name) => !name.startsWith(".")).sort((a, b) => a.localeCompare(b));
  } catch {
    names = [];
  }
  for (const name of names) {
    if (repos.length > MAX_WORKSPACE_REPOS) break;
    const path = join(root, name);
    try {
      if (!statSync(path).isDirectory() || !existsSync(join(path, ".git"))) continue;
    } catch {
      continue;
    }
    if (resolve(path) === resolve(ROOT)) continue;
    repos.push({ id: name, name, display: listed(path), path, self: false, ...signals(path) });
  }
  return { root: listed(root), repos };
}

function realOrSame(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Error text for the browser with the workspace root, this store and the home folder named
 * instead of spelled out (`<workspace>/demo/spec/a.md`), so an error the routes did not expect
 * still shows no path of this machine.
 */
export function hidePaths(text: string): string {
  const labels = new Map<string, string>();
  for (const [path, label] of [[workspaceRoot(), "<workspace>"], [ROOT, "<store>"], [HOME, "~"]] as const) {
    for (const variant of [path, realOrSame(path)]) if (variant && variant !== sep && !labels.has(variant)) labels.set(variant, label);
  }
  let hidden = text;
  // The longest first, so a store inside the workspace reads as the store.
  for (const [path, label] of [...labels].sort((a, b) => b[0].length - a[0].length)) {
    const escaped = path.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    hidden = hidden.replace(new RegExp(`${escaped}(?=$|[\\\\/\\s'"\`),:;\\]])`, "gu"), label);
  }
  return hidden;
}

/**
 * Whether text can be a repository id: a folder name, so up to 255 characters with no path
 * separator or control character. Spaces and other scripts are fine; which folders exist is
 * the workspace scan's answer.
 */
export const isRepoId = (text: string): boolean => text.length <= 255 && !/[\\/\u0000-\u001f\u007f-\u009f]/u.test(text);

/** The checkout a repo id names, or null when the workspace scan does not list it. */
export function repoPath(id: string | null | undefined): string | null {
  const wanted = id || "self";
  if (!isRepoId(wanted)) return null;
  const found = workspaceRepos().repos.find((repo) => repo.id === wanted);
  return found ? found.path : null;
}

/** A repository as every payload names it: its scan id, its folder name and its path under ~. */
export function repoRef(id: string | null | undefined, path: string): { id: string; name: string; display: string } {
  return { id: id || "self", name: path === ROOT ? "CI-Agent-Sync" : basename(path), display: displayHome(path) };
}

// ── read-only repositories ──────────────────────────────────────────────────────────

const SELF_READ_ONLY = "This copy of the store is read-only, so nothing in it can be written or signed off here. Pick another repository, or start one with New app.";
const REPO_READ_ONLY = "This repository is read-only to CI Agent Sync, so nothing in it can be written or signed off here.";

/** Whether this user may not write to `path`: no permission, or a read-only mount. */
function refusesWrites(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return false;
  } catch (error) {
    return ["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "");
  }
}

/**
 * Why nothing can be written at `target`, a file or folder of the checkout at `repo` that need
 * not exist yet, when it is inside this store in an installed build, or when the checkout as a
 * whole takes no writes, as the Hub image's own copy of this store and a repository bound
 * read-only do; otherwise undefined, and a single folder or file shut within a writable checkout
 * keeps the error of its own write. The words are shown as they are.
 */
export function readOnlyReason(repo: string, target = "."): string | undefined {
  const top = resolve(repo);
  // An update replaces an installed build, and a write inside the desktop app breaks its
  // signature, whether or not the file system would let it through.
  if (installedBuild() && isWithin(resolve(top, target), ROOT)) return SELF_READ_ONLY;
  if (!refusesWrites(top)) return undefined;
  // A folder not made yet is judged by the nearest one above it that exists.
  let at = resolve(top, target);
  while (at !== top && at !== dirname(at) && !existsSync(at)) at = dirname(at);
  if (!refusesWrites(at)) return undefined;
  return top === ROOT ? SELF_READ_ONLY : REPO_READ_ONLY;
}

/**
 * Why skills cannot be linked into the checkout at `repo`, whose harness folders and CLAUDE.md
 * are made in its top folder: `reason` is what linking answers, `step` how the checklist's line
 * ends. A read-only checkout (readOnlyReason, asked about its spec folder `specDir` too) is
 * refused in the words of every other write. With only the top folder shut, specs can still be
 * written and signed off, so the words are about linking alone.
 */
export function linkRefusal(repo: string, specDir: string): { reason: string; step: string } | undefined {
  const top = readOnlyReason(repo);
  if (top === undefined) return undefined;
  if (readOnlyReason(repo, specDir) !== undefined) return { reason: top, step: "this repository is read-only here" };
  return { reason: "The top folder of this repository takes no writes, so skills cannot be linked into it.", step: "the top folder of this repository takes no writes" };
}

/** The action's refusal when `target` cannot be written. 403 for a save, since there a 409 means the file changed. */
function readOnlyRefusal(kind: string, path: string, target: string, status: 403 | 409 = 409): { status: number; body: Yaml } | undefined {
  const reason = readOnlyReason(path, target);
  return reason === undefined ? undefined : { status, body: { kind, status: "error", message: reason } };
}

// ── spec payloads (loaded on demand) ────────────────────────────────────────────────

/** Literate specs, state graphs, lock review and the registry of one workspace repo. */
export async function specsPayload(id: string | null): Promise<{ status: number; body: Yaml }> {
  const path = repoPath(id);
  if (!path) return { status: 404, body: { status: "error", message: "Pick a repository from the workspace list" } };
  const [{ buildStudioPayload }, verification] = await Promise.all([import("./spec-payload.ts"), import("./verification.ts")]);
  const studio = buildStudioPayload(path);
  const loaded = verification.loadRegistry(path);
  const registry = "missing" in loaded
    ? { present: false, entries: [], issues: [] }
    : loaded.decoded.ok
      ? { present: true, entries: (loaded.decoded.registry.spec ?? []).map((entry: Yaml) => ({ id: entry.id, title: entry.title, kind: entry.kind, tool: entry.tool, status: entry.status, gate: entry.gate ?? "advisory", covers: entry.covers ?? [], check: entry.check ?? [] })), issues: [] }
      : { present: true, entries: [], issues: loaded.decoded.issues.map((issue) => `${issue.path || "file"}: ${issue.message}`) };
  return {
    status: 200,
    body: {
      status: "ok",
      repo: repoRef(id, path),
      config: studio.config,
      specs: studio.specs.map(({ raw, ...spec }) => ({ ...spec, lines: raw.split("\n").length })),
      // A file the loader could not read is reported with the error's path: keep it relative.
      issues: (studio.issues as ReadonlyArray<{ message: string }>).map((issue) => ({ ...issue, message: hidePaths(issue.message) })),
      review: studio.review,
      registry,
    },
  };
}

/** Probe every pinned toolchain, or those named (bounded `--version` calls; nothing is installed). */
export async function toolchainProbe(only?: ReadonlyArray<string>): Promise<Yaml> {
  const verification = await import("./verification.ts");
  const checks = await verification.toolchainsChecks({ repo: ROOT, only, timeoutMs: 5_000 });
  return { status: "ok", checks };
}

/**
 * Run the 10-stage check for one workspace repo. The caller has confirmed it. The run log
 * gets the same started and finished records as `agentctl spec check` writes, so every
 * other open tab sees this run; `tab` lets the tab that asked tell its own run apart.
 */
export async function runStageCheck(id: string | null, tab?: string): Promise<{ status: number; body: Yaml }> {
  const path = repoPath(id);
  if (!path) return { status: 404, body: { status: "error", message: "Pick a repository from the workspace list" } };
  const [{ CHECK_SAMPLES, CHECK_STEPS, nextStep, runSpecPipeline }, { beginRun }, { specFingerprint }] = await Promise.all([import("./spec-pipeline.ts"), import("./run-log.ts"), import("./spec-fingerprint.ts")]);
  const started = Date.now();
  const run = beginRun(path, { source: "console", tab });
  try {
    // What the check starts from, so a spec changed while it runs reads as changed since.
    const fingerprint = specFingerprint(path);
    const result = await runSpecPipeline(path);
    const failed = result.stages.some((stage) => stage.status === "error");
    const next = nextStep(result.stages);
    // Registry checks are not the console's to run, so this record carries none.
    run.finish({ status: failed ? "error" : "ok", stages: result.stages, next, rules: result.properties, typechecked: result.typechecked, fingerprint, modules: result.modules, samples: CHECK_SAMPLES, steps: CHECK_STEPS });
    return {
      status: 200,
      body: { kind: "spec-check", status: failed ? "error" : "ok", repo: id || "self", duration_ms: Date.now() - started, stages: result.stages, next },
    };
  } catch (error) {
    run.finish({ status: "error", stages: [] });
    throw error;
  }
}

const NO_REPO = { status: 404, body: { status: "error", message: "Pick a repository from the workspace list" } };

/**
 * Replay a history of events on one spec's state machine with Quint and report the state,
 * invariants, goals and enabled events. Read-only: Quint runs in a temporary folder.
 */
export async function simulateSpec(id: string | null, spec: string | null, history: string | null): Promise<{ status: number; body: Yaml }> {
  const path = repoPath(id);
  if (!path) return NO_REPO;
  const { simulate } = await import("./spec-simulate.ts");
  return simulate(path, id || "self", spec, history);
}

/** Write a starter literate spec into the chosen repo's spec folder (never over a non-empty file). */
export async function newSpec(id: string | null, name: unknown): Promise<{ status: number; body: Yaml }> {
  const path = repoPath(id);
  if (!path) return NO_REPO;
  if (typeof name !== "string" || !/^[a-z][A-Za-z0-9]*(\/[a-z][A-Za-z0-9]*)*$/u.test(name)) return { status: 400, body: { status: "error", message: "Name the area in lower camel case, such as notes or billing/refunds" } };
  const { loadXConfig, scaffoldNewSpec } = await import("./spec-literate.ts");
  const refused = readOnlyRefusal("spec-new", path, loadXConfig(path).config.specDir);
  if (refused) return refused;
  // The console asked before it called: its Create spec is the write.
  const created = scaffoldNewSpec(path, name, { apply: true });
  return { status: created.ok ? 200 : 409, body: { kind: "spec-new", status: created.ok ? "ok" : "error", message: created.message, file: created.file } };
}

/** The hash a Source editor loads a spec with and sends back with its save. */
export function specTextHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Save one spec file's Markdown. The path must be a .md file inside the repo's spec folder.
 * `base` is the hash of the text the editor loaded (spec-source sends it): a file that changed
 * since (a rule saved on its own, an agent, another tab) is not overwritten (409). The file
 * keeps its line endings: the Source editor's text comes from a textarea, which has only LF, so
 * it is written with the line ending the file mostly uses, as a rule save writes its section.
 */
export async function saveSpec(id: string | null, file: unknown, content: unknown, base: unknown): Promise<{ status: number; body: Yaml }> {
  const path = repoPath(id);
  if (!path) return NO_REPO;
  const [{ loadLiterateSpecs }, { replaceFile, specTarget }, { lineEnding }, fs, nodePath] = await Promise.all([import("./spec-literate.ts"), import("./spec-paths.ts"), import("./spec-sections.ts"), import("node:fs"), import("node:path")]);
  const { config } = loadLiterateSpecs(path);
  const rel = typeof file === "string" ? nodePath.posix.normalize(file.replace(/\\/gu, "/")) : "";
  if (!rel.startsWith(`${config.specDir}/`) || !rel.endsWith(".md") || rel.includes("..") || typeof content !== "string" || content.length > 200_000) {
    return { status: 400, body: { status: "error", message: `Only .md files inside ${config.specDir}/ can be saved` } };
  }
  const target = specTarget(path, config.specDir, rel);
  if ("refused" in target) return { status: 403, body: { status: "error", message: `${rel} was not saved: ${target.refused}` } };
  if (!target.exists) return { status: 404, body: { status: "error", message: `${rel} does not exist; create it with New spec` } };
  const refused = readOnlyRefusal("spec-save", path, target.path, 403);
  if (refused) return refused;
  if (typeof base !== "string") return { status: 400, body: { status: "error", message: "Send base, the hash the spec was loaded with, so a newer file is never overwritten" } };
  let written: string;
  try {
    const current = fs.readFileSync(target.path, "utf8");
    if (specTextHash(current) !== base) {
      return { status: 409, body: { kind: "spec-save", status: "error", message: `${rel} changed since the editor loaded it, for example by a rule saved on its own or an agent. Review the file's changes before you save.` } };
    }
    written = content.replace(/\r\n?/gu, "\n").split("\n").join(lineEnding(current));
    replaceFile(target, written);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return { status: 500, body: { kind: "spec-save", status: "error", message: `${rel} could not be saved${typeof code === "string" && /^[A-Z0-9_]{1,20}$/u.test(code) ? ` (${code})` : ""}` } };
  }
  // The hash of the bytes now in the file, which the next spec-source sends as well.
  return { status: 200, body: { kind: "spec-save", status: "ok", message: `Saved ${rel}`, file: rel, base: specTextHash(written) } };
}

/** The raw Markdown of one spec, for the editor. */
export async function specSource(id: string | null, file: string | null): Promise<{ status: number; body: Yaml }> {
  const path = repoPath(id);
  if (!path) return NO_REPO;
  const { loadLiterateSpecs } = await import("./spec-literate.ts");
  const spec = loadLiterateSpecs(path).specs.find((item) => item.file === file);
  return spec ? { status: 200, body: { status: "ok", file: spec.file, content: spec.raw, base: specTextHash(spec.raw) } } : { status: 404, body: { status: "error", message: "No such spec" } };
}

/**
 * Human sign-off: rerun every stage, refuse while one fails, then record spec/lock.json. The
 * console asks the person first; an agent never calls this on their behalf.
 */
export async function signOff(id: string | null): Promise<{ status: number; body: Yaml }> {
  const path = repoPath(id);
  if (!path) return NO_REPO;
  const [{ NAMED_NOT_RUN, notPassed, runSpecPipeline, unrunForTool }, { writeLockFile }, { loadXConfig }] = await Promise.all([import("./spec-pipeline.ts"), import("./spec-lock.ts"), import("./spec-literate.ts")]);
  const refused = readOnlyRefusal("spec-accept", path, loadXConfig(path).config.specDir);
  if (refused) return refused;
  const pipeline = await runSpecPipeline(path);
  if (pipeline.stages.some((stage) => stage.status === "error")) {
    return { status: 409, body: { kind: "spec-accept", status: "error", message: "Sign-off refused: a check stage fails", stages: pipeline.stages } };
  }
  const unrun = unrunForTool(pipeline.stages);
  if (unrun) return { status: 409, body: { kind: "spec-accept", status: "error", message: `Sign-off refused: ${unrun}.`, stages: pipeline.stages } };
  // The unproved exceptions recorded with `agentctl spec accept --unproved` stay, but for those that have ended.
  const saved = writeLockFile(path);
  const rest = pipeline.unrun.length > NAMED_NOT_RUN ? "`agentctl spec check` lists every rule not run" : undefined;
  const cleared = saved.cleared?.length ? `cleared ${saved.cleared.length} unproved exception(s) that no longer apply: ${saved.cleared.map((item) => item.unit).join(", ")}` : undefined;
  const signed = ["Signed off: spec/lock.json records the reviewed specs", cleared, notPassed(pipeline.stages, pipeline.unrun), rest].filter(Boolean).join("; ");
  return { status: saved.ok ? 200 : 400, body: { kind: "spec-accept", status: saved.ok ? "ok" : "error", message: saved.ok ? signed : saved.error ?? "spec/lock.json was not written" } };
}

/** The link plan for one repo, or apply it when the person has confirmed. */
export async function skillLinks(id: string | null, agents: string[], guardrails: boolean, apply: boolean): Promise<{ status: number; body: Yaml }> {
  const path = repoPath(id);
  if (!path) return NO_REPO;
  const { applyLinks, planLinks, selectionProblem } = await import("./skill-links.ts");
  // No agent ticked links nothing rather than the defaults.
  const problem = selectionProblem({ agents });
  if (problem) return { status: 400, body: { kind: "skills-link", status: "error", message: `Choose the agents to link: ${problem}` } };
  const [{ loadXConfig }, { SPEC_CONFIG_FILES, unreadable }] = await Promise.all([import("./spec-literate.ts"), import("./repo-paths.ts")]);
  const refused = linkRefusal(path, unreadable(path, SPEC_CONFIG_FILES) ? "spec" : loadXConfig(path).config.specDir)?.reason;
  if (apply && refused) return { status: 409, body: { kind: "skills-link", status: "error", message: refused } };
  const plan = planLinks(path, { agents, guardrails });
  const ops = apply ? applyLinks(plan) : plan.ops;
  return { status: 200, body: { kind: "skills-link", status: ops.some((op) => op.status === "kept") ? "warn" : "ok", applied: apply, agents: plan.agents, skills: plan.skills, ...(refused ? { read_only: refused } : {}), ops: ops.map(({ target: _target, ...op }) => op) } };
}

/** What a mode adds to the console's actions. After New app writes `target`, it may change the answer. */
export type ActionHooks = { afterScaffold?(target: string, answer: Yaml): Promise<Yaml> };

/** Scaffold a blueprint into a new folder directly under the workspace root. */
export async function scaffold(blueprint: unknown, name: unknown, apply: boolean, hooks: ActionHooks = {}): Promise<{ status: number; body: Yaml }> {
  if (typeof blueprint !== "string" || typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/u.test(name)) {
    return { status: 400, body: { status: "error", message: "Name the new folder with letters, digits, dots, dashes or underscores" } };
  }
  const { applyScaffold, blueprints, planScaffold } = await import("./blueprints.ts");
  const target = join(workspaceRoot(), name);
  const plan = planScaffold(blueprint, target, name);
  if (plan.problem) return { status: 409, body: { kind: "scaffold", status: "error", message: plan.problem } };
  if (apply) applyScaffold(plan);
  const next = blueprints().find((item) => item.id === blueprint)?.next_steps.map((step) => step.replaceAll("<dir>", displayHome(target))) ?? [];
  const answer = { kind: "scaffold", status: "ok", applied: apply, target: displayHome(target), files: plan.files, next_steps: next, message: apply ? `Created ${name} from ${blueprint}` : `${plan.files.length} files would be written` };
  return { status: 200, body: apply && hooks.afterScaffold ? await hooks.afterScaffold(target, answer) : answer };
}

/**
 * The worktrees of one workspace repo, with who made each and why (`agentctl worktrees`).
 * Read-only, and without absolute paths: a worktree is named by its folder, or by its path
 * from the repository.
 */
export async function worktreesPayload(id: string | null): Promise<{ status: number; body: Yaml }> {
  const path = repoPath(id);
  if (!path) return NO_REPO;
  const { consoleWorktrees } = await import("./worktrees.ts");
  const result = await consoleWorktrees(path);
  return { status: result.status, body: { ...result.body, repo: { id: id || "self", name: path === ROOT ? "CI-Agent-Sync" : basename(path) } } };
}
