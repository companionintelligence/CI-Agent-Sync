// Every blueprint `agentctl new` offers (integrations/blueprints.yaml), used the way a person
// would: scaffold it, run its own `npm test` with plain Node 22 and nothing installed, typecheck
// it against this store's TypeScript and Node types, load its literate specs, find its CI
// workflow and manifest up to date, and run the CI gate (`spec check --frozen`) before and after
// a sign-off. Then pack the npm package into a temporary folder: every blueprint file has to
// ship, under names the tarball check accepts, and the package's documents may link only to
// files it ships. Returns notes for what it could not run here.

import "./run-state.test.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { blueprints } from "./blueprints.ts";
import { CI_TEMPLATE_FILE, CI_WORKFLOW, ciTemplate } from "./ci-init.ts";
import { ROOT, commandPath, runCommand, runCommandAsync, type CommandResult } from "./core.ts";
import { checkDocs } from "./docs-check.ts";
import { MANIFEST_FILE, readManifest, renderManifest } from "./managed-files.ts";
import { resolveQuint } from "./quint-ir.ts";
import { loadLiterateSpecs } from "./spec-literate.ts";
import { writeLockFile } from "./spec-lock.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

type Tools = { npm?: string; tsc?: string; quint?: string };
type Stage = { stage: string; status: string; reason: string };
type Op = { path: string; status: string };

const agentctl = (args: string[], cwd: string, timeoutMs = 120_000) =>
  runCommandAsync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), ...args], { cwd, timeoutMs });

const output = (result: CommandResult) => `${result.stdout}${result.stderr}`.trim().slice(-4000);

function json<T>(result: CommandResult, what: string): T {
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    throw new Error(`${what} printed no JSON (exit ${result.exitCode}): ${output(result)}`);
  }
}

/** The files the scaffolder copies from a blueprint folder (src/blueprints.ts skips the same names). */
function blueprintFiles(dir: string, base = dir): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (name === ".DS_Store" || name === "node_modules" || name === "data") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files.push(...blueprintFiles(path, base));
    else files.push(relative(base, path).split(sep).join("/"));
  }
  return files;
}

async function blueprintCheck(id: string, root: string, tools: Tools): Promise<void> {
  const dir = join(root, id);
  const made = await agentctl(["new", id, dir, "--apply", "--json"], root);
  const plan = json<{ applied: boolean; name: string; files: string[] }>(made, `agentctl new ${id}`);
  assert(made.exitCode === 0 && plan.applied && plan.name === id && plan.files.length > 0, `agentctl new ${id} did not write the blueprint: ${output(made)}`);

  // {{name}} is filled in everywhere, and _gitignore (npm leaves a .gitignore out of a package) is renamed.
  for (const file of plan.files) assert(!readFileSync(join(dir, file), "utf8").includes("{{name}}"), `${id}: ${file} still says {{name}}`);
  assert(plan.files.includes(".gitignore") && !plan.files.includes("_gitignore"), `${id}: _gitignore was not renamed to .gitignore`);
  assert((JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string }).name === id, `${id}: package.json does not carry the project's name`);

  const loaded = loadLiterateSpecs(dir);
  assert(loaded.issues.length === 0, `${id}: the specs have issues: ${loaded.issues.map((issue) => issue.message).join("; ")}`);
  assert(loaded.specs.length > 0 && loaded.specs.every((spec) => spec.rules.length > 0), `${id}: the blueprint has no spec with rules`);
  // Every rule, the "Some run ..." witnesses included, is cited by a test that checks it.
  const citations = readdirSync(join(dir, "test")).filter((name) => name.endsWith(".ts")).map((name) => readFileSync(join(dir, "test", name), "utf8")).join("\n");
  const uncited = loaded.specs.flatMap((spec) => spec.rules.filter((rule) => !citations.includes(`// ${spec.file}, "${rule.heading}"`)).map((rule) => `${spec.file}, "${rule.heading}"`));
  assert(uncited.length === 0, `${id}: no test cites ${uncited.join("; ")}`);
  const validate = await agentctl(["spec", "validate", "--repo", dir, "--json"], dir);
  assert(validate.exitCode === 0, `${id}: .agent-configs/specs.toml does not validate: ${output(validate)}`);

  // The workflow is the current template and the manifest is what `ci init` writes, so neither
  // `ci init` nor `skills upgrade` has anything to change in a fresh project.
  assert(readFileSync(join(dir, CI_WORKFLOW), "utf8") === ciTemplate().content, `${id}: ${CI_WORKFLOW} is not the current ${CI_TEMPLATE_FILE}; in this store run \`agentctl ci init --repo blueprints/${id} --apply\` (it keeps a copy that was edited by hand: delete that first)`);
  const manifest = readManifest(dir);
  assert(!manifest.problem && renderManifest(manifest.manifest) === readFileSync(join(dir, MANIFEST_FILE), "utf8"), `${id}: ${MANIFEST_FILE} is not what agentctl writes: ${manifest.problem ?? "it is laid out differently"}`);
  const init = await agentctl(["ci", "init", "--repo", dir, "--json"], dir);
  const initOps = json<{ ops: Op[] }>(init, `${id}: ci init`).ops;
  assert(init.exitCode === 0 && initOps.length === 1 && initOps[0].path === CI_WORKFLOW && initOps[0].status === "present", `${id}: ci init does not find the workflow up to date: ${output(init)}`);
  const upgrade = await agentctl(["skills", "upgrade", "--repo", dir, "--json"], dir);
  const upgradeOps = json<{ ops: Op[] }>(upgrade, `${id}: skills upgrade`).ops;
  assert(upgrade.exitCode === 0 && upgradeOps.length > 0 && upgradeOps.every((op) => op.status === "present"), `${id}: skills upgrade would change a fresh project: ${output(upgrade)}`);

  const [tests, types] = await Promise.all([
    tools.npm ? runCommandAsync(tools.npm, ["test"], { cwd: dir, timeoutMs: 180_000 }) : undefined,
    tools.tsc ? runCommandAsync(process.execPath, [tools.tsc, "--project", join(dir, "tsconfig.json"), "--typeRoots", join(ROOT, "node_modules", "@types")], { cwd: dir, timeoutMs: 120_000 }) : undefined,
  ]);
  if (tests) {
    // TAP when piped, the spec reporter on a terminal.
    const count = Number(/^(?:#|ℹ) tests (\d+)$/mu.exec(tests.stdout)?.[1] ?? 0);
    assert(tests.exitCode === 0 && count > 0 && /^(?:#|ℹ) fail 0$/mu.test(tests.stdout), `${id}: npm test fails in a fresh scaffold: ${output(tests)}`);
  }
  if (types) assert(types.exitCode === 0, `${id}: the scaffold does not typecheck: ${output(types)}`);

  // The CI gate fails until a person signs off the specs, then passes.
  const before = await agentctl(["spec", "check", "--repo", dir, "--frozen", "--json"], dir, 300_000);
  const review = json<{ stages: Stage[] }>(before, `${id}: spec check --frozen`).stages.find((stage) => stage.stage === "review");
  assert(before.exitCode === 1 && review?.status === "error", `${id}: spec check --frozen passed before anyone signed off: ${output(before)}`);
  const accept = await agentctl(["spec", "accept", "--repo", dir, "--apply"], dir);
  if (tools.quint) assert(accept.exitCode === 0 && existsSync(join(dir, "spec", "lock.json")), `${id}: spec accept failed: ${output(accept)}`);
  else {
    // Without Quint nothing was typechecked or run, so the sign-off is refused; the library signs off to check the rest.
    assert(accept.exitCode === 1 && accept.stdout.includes("not signed off: model, always, sometimes did not run") && !existsSync(join(dir, "spec", "lock.json")), `${id}: spec accept signed off without Quint: ${output(accept)}`);
    assert(writeLockFile(dir).ok, `${id}: the specs were not signed off`);
  }
  const after = await agentctl(["spec", "check", "--repo", dir, "--frozen", "--json"], dir, 300_000);
  const stages = new Map(json<{ stages: Stage[] }>(after, `${id}: spec check --frozen`).stages.map((stage) => [stage.stage, stage]));
  const failed = [...stages.values()].filter((stage) => stage.status === "error");
  // A frozen check fails the stages it could not run for want of Quint, and only those.
  const unrun = tools.quint ? [] : ["model", "always", "sometimes"];
  assert(after.exitCode === (unrun.length ? 1 : 0) && JSON.stringify(failed.map((stage) => stage.stage)) === JSON.stringify(unrun) && failed.every((stage) => stage.reason.startsWith("frozen: not run, quint is not installed")), `${id}: spec check --frozen after the sign-off fails ${failed.map((stage) => `${stage.stage}: ${stage.reason}`).join("; ") || output(after)}`);
  for (const name of ["tests", "review", ...(tools.quint ? ["model", "always"] : [])]) assert(stages.get(name)?.status === "ok", `${id}: the ${name} stage is ${stages.get(name)?.status ?? "missing"}: ${stages.get(name)?.reason ?? ""}`);
  // Sampling can miss a witness, which is a warning and not a failure.
  if (tools.quint) assert(["ok", "warn"].includes(stages.get("sometimes")?.status ?? ""), `${id}: the sometimes stage is ${stages.get("sometimes")?.status}`);
}

function packageChecks(npm: string): void {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { files: string[] };
  assert(pkg.files.includes("blueprints/"), "package.json \"files\" no longer ships blueprints/, so `agentctl new` breaks in an npm install");
  const out = mkdtempSync(join(tmpdir(), "agent-sync-pack-"));
  try {
    // --ignore-scripts: prepack would rebuild dist/ in this checkout.
    const packed = runCommand(npm, ["pack", "--ignore-scripts", "--json", "--pack-destination", out], { cwd: ROOT, timeoutMs: 120_000 });
    assert(packed.exitCode === 0, `npm pack failed: ${output(packed)}`);
    const tarball = join(out, basename(json<Array<{ filename: string }>>(packed, "npm pack")[0].filename));
    const listing = runCommand("tar", ["-tzf", tarball], { timeoutMs: 60_000 });
    assert(listing.exitCode === 0, `tar could not list ${tarball}: ${output(listing)}`);
    const entries = new Set(listing.stdout.split("\n").filter(Boolean));
    assert(entries.has(`package/${CI_TEMPLATE_FILE}`), `the npm package leaves out ${CI_TEMPLATE_FILE}, so \`agentctl ci init\` breaks in an npm install`);
    // An installed copy has only what ships: a relative link to a file left out is dead there.
    const unpacked = join(out, "unpacked");
    mkdirSync(unpacked);
    const extracted = runCommand("tar", ["-xzf", tarball, "-C", unpacked], { timeoutMs: 60_000 });
    assert(extracted.exitCode === 0, `tar could not unpack ${tarball}: ${output(extracted)}`);
    const documents = [...entries].filter((entry) => entry.endsWith(".md")).map((entry) => entry.slice("package/".length));
    const dead = checkDocs({ root: join(unpacked, "package"), files: documents, commands: new Set(), git: false }).problems.filter((problem) => problem.rule === "link" || problem.rule === "anchor");
    assert(documents.includes("docs/hub.md") && dead.length === 0, `the npm package's documents link to files or headings it lacks:\n${dead.map((problem) => `  ${problem.file}:${problem.line}: ${problem.target}: ${problem.message}`).join("\n")}`);
    const shipped: string[] = [];
    for (const blueprint of blueprints()) {
      for (const file of blueprintFiles(join(ROOT, blueprint.path))) {
        const entry = `package/${blueprint.path}/${file}`;
        assert(entries.has(entry), `the npm package leaves out ${blueprint.path}/${file}, so \`agentctl new ${blueprint.id}\` would scaffold without it; check "files" in package.json`);
        shipped.push(entry);
      }
    }

    // The tarball check's name rules, over the blueprint entries. Its list form is used because
    // the tarball form also wants every file tracked at HEAD, which uncommitted work cannot meet;
    // the release build runs that form on a clean checkout.
    const script = join(ROOT, ".github", "scripts", "check-npm-tarball.mjs");
    const block = /const REQUIRED = \[([^\]]*)\]/u.exec(readFileSync(script, "utf8"))?.[1] ?? "";
    const required = [...block.matchAll(/"([^"]+)"/gu)].map((match) => match[1]);
    assert(required.includes("package.json") && required.includes("dist/cli.js"), "could not read REQUIRED from check-npm-tarball.mjs");
    const sources = required.flatMap((path) => /^dist\/(.+)\.js$/u.exec(path)?.slice(1).map((name) => `src/${name}.ts`) ?? []);
    const check = (extra: string[]) => {
      const names = [...required.map((path) => `package/${path}`), ...shipped, ...extra];
      writeFileSync(join(out, "entries"), `${names.join("\n")}\n`);
      writeFileSync(join(out, "tracked"), `${[...sources, ...names.map((name) => name.slice("package/".length))].join("\n")}\n`);
      return runCommand(process.execPath, [script, "--all", "--entries", join(out, "entries"), "--tracked", join(out, "tracked")], { cwd: ROOT, timeoutMs: 60_000 });
    };
    const accepted = check([]);
    assert(accepted.exitCode === 0, `check-npm-tarball.mjs rejects a blueprint file: ${output(accepted)}`);
    const planted = `${blueprints()[0].path}/.env`;
    const refused = check([`package/${planted}`]);
    assert(refused.exitCode === 1 && refused.stderr.includes(planted), `check-npm-tarball.mjs did not look inside blueprints/: ${output(refused)}`);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

export async function blueprintChecks(): Promise<string[]> {
  const notes: string[] = [];
  const ids = blueprints().map((blueprint) => blueprint.id);
  for (const id of ["local-first-app", "api-service", "mobile-companion"]) assert(ids.includes(id), `integrations/blueprints.yaml lost the ${id} blueprint`);
  const root = mkdtempSync(join(tmpdir(), "agent-sync-blueprints-"));
  try {
    const tools: Tools = {};
    // spawn cannot start npm.cmd on Windows without a shell.
    const npm = process.platform === "win32" ? null : commandPath("npm");
    if (npm) tools.npm = npm;
    else notes.push("the blueprints' own npm test and the npm pack check (npm is not on PATH, or this is Windows)");
    const tsc = join(ROOT, "node_modules", "typescript", "bin", "tsc");
    if (existsSync(tsc) && existsSync(join(ROOT, "node_modules", "@types", "node"))) tools.tsc = tsc;
    else notes.push("the blueprints' types (typescript or @types/node is not installed; run npm ci)");
    // The scaffolds have no node_modules, so this is Quint on PATH, as the gate itself looks for it.
    tools.quint = resolveQuint(root);
    if (!tools.quint) notes.push("the blueprints' always and sometimes rules against Quint (quint is not installed)");

    const results = await Promise.allSettled(ids.map((id) => blueprintCheck(id, root, tools)));
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
    if (tools.npm) packageChecks(tools.npm);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return notes;
}
