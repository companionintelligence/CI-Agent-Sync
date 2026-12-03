// The spec-check workflow template (integrations/ci/spec-check.yml) and `agentctl ci init`.
// Returns notes for what it could not run on this machine.

import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { CI_TEMPLATE_FILE, CI_WORKFLOW, ciTemplate } from "./ci-init.ts";
import { ROOT, commandPath, runCommand } from "./core.ts";
import { MANIFEST_FILE, readManifest, sha256Text } from "./managed-files.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

type Toolchain = { id: string; version: string; install?: Array<{ channel: string; package?: string; integrity?: string }>; components?: Array<{ name: string; version: string; sha256?: Record<string, string> }> };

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

  // Installs: npm scripts off; the exact versions, integrity and checksum toolchains.yaml pins.
  for (const step of steps.filter((item) => typeof item.run === "string")) {
    const installs = (step.run as string).split("\n").filter((item) => !item.trim().startsWith("#") && /\bnpm (install|ci)\b/u.test(item));
    for (const line of installs) assert(line.includes("--ignore-scripts"), `an npm install runs package scripts: ${line.trim()}`);
  }
  const toolchains = (parseYaml(readFileSync(join(ROOT, "integrations", "verification", "toolchains.yaml"), "utf8")) as { toolchains: Toolchain[] }).toolchains;
  const pin = (id: string) => toolchains.find((item) => item.id === id)!;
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
  assert(text.includes(`/${archive}"`) && text.includes(`echo "${evaluator.sha256?.[archive]}  $archive" | sha256sum --check -`), "the Quint evaluator is not checked against the sha256 toolchains.yaml pins");
  assert(text.includes("spec check --repo . --frozen"), "the workflow does not run the frozen spec check");

  // The pr variant is the same file with the owner's triggers.
  const pr = parseYaml(ciTemplate(CI_WORKFLOW, "pr").content) as any;
  assert(Object.keys(pr.on).sort().join(",") === "pull_request,push,workflow_dispatch" && JSON.stringify(pr.on.push.branches) === JSON.stringify(["main"]), "the pr variant lost its triggers");
  assert(ciTemplate(CI_WORKFLOW, "pr").content.replace("  pull_request:\n  push:\n    branches: [main]\n", "") === text, "the pr variant changes more than the triggers");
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
  assert(plan.exitCode === 0 && plan.body.applied === false && plan.body.ops[0].status === "create", `ci init did not plan a create: ${plan.stderr}`);
  const created = cli("--apply", "--json");
  assert(created.exitCode === 0 && created.body.ops[0].status === "create" && readFileSync(path, "utf8") === template.content, "ci init --apply did not write the template");
  const record = readManifest(repo).manifest.managed[CI_WORKFLOW];
  assert(record?.template === "ci-spec-check" && record.version === template.version && record.sha256 === sha256Text(template.content), "ci init did not record the workflow it wrote");
  assert(cli("--json").body.ops[0].status === "present", "an installed workflow was not reported present");

  // An edit is the repository's: kept, and --diff shows it.
  writeFileSync(path, `${template.content}# our own step\n`);
  const kept = cli("--apply", "--json");
  assert(kept.exitCode === 0 && kept.body.ops[0].status === "kept" && readFileSync(path, "utf8").endsWith("# our own step\n"), "ci init overwrote an edited workflow");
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

export function ciTemplateChecks(): string[] {
  templateChecks();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ci-template-")));
  try {
    const notes = shellChecks(dir);
    ciInitChecks(dir);
    return notes;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
