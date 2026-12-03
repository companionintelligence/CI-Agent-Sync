// `agentctl new <blueprint> <dir>`: copy a reviewed blueprint into an empty folder. Plan-first:
// without --apply it lists the files. It writes only inside the new folder, replaces {{name}},
// and never installs or runs anything.

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { ROOT, parseArgs, readYaml } from "./core.ts";

type Blueprint = { id: string; name: string; path: string; next_steps: string[] };

const RENAMES: Record<string, string> = { _gitignore: ".gitignore" };
const SKIP = new Set([".DS_Store", "node_modules", "data"]);

export function blueprints(): Blueprint[] {
  const raw = readYaml<any>(join(ROOT, "integrations", "blueprints.yaml")).blueprints || {};
  return Object.entries(raw).map(([id, item]: [string, any]) => ({ id, name: String(item.name || id), path: String(item.path), next_steps: (item.next_steps || []).map(String) }));
}

function walk(dir: string, base = dir): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files.push(...walk(path, base));
    else files.push(relative(base, path));
  }
  return files;
}

function targetName(file: string): string {
  return file.split("/").map((part) => RENAMES[part] ?? part).join("/");
}

export type ScaffoldPlan = { blueprint: string; target: string; name: string; files: string[]; problem?: string };

export function planScaffold(id: string, dir: string, name?: string): ScaffoldPlan {
  const target = resolve(dir);
  const projectName = (name || basename(target)).toLowerCase().replace(/[^a-z0-9-]+/gu, "-").replace(/^-+|-+$/gu, "") || "app";
  const blueprint = blueprints().find((item) => item.id === id);
  if (!blueprint) return { blueprint: id, target, name: projectName, files: [], problem: `unknown blueprint "${id}"; known: ${blueprints().map((item) => item.id).join(", ")}` };
  const source = join(ROOT, blueprint.path);
  const files = walk(source).map(targetName);
  if (existsSync(target) && (!statSync(target).isDirectory() || readdirSync(target).length > 0)) {
    return { blueprint: id, target, name: projectName, files, problem: `${target} exists and is not an empty folder; nothing was written` };
  }
  return { blueprint: id, target, name: projectName, files };
}

export function applyScaffold(plan: ScaffoldPlan): void {
  const blueprint = blueprints().find((item) => item.id === plan.blueprint)!;
  const source = join(ROOT, blueprint.path);
  for (const file of walk(source)) {
    const out = join(plan.target, targetName(file));
    mkdirSync(join(out, ".."), { recursive: true });
    const text = readFileSync(join(source, file), "utf8").replaceAll("{{name}}", plan.name);
    writeFileSync(out, text, { encoding: "utf8", flag: "wx" });
  }
}

export function newCommand(args: string[]): number {
  const parsed = parseArgs(args);
  const [id, dir] = parsed.positional;
  if (!id || id === "list") {
    for (const item of blueprints()) console.log(`${item.id}: ${item.name}`);
    if (!id) console.log("\nUsage: agentctl new <blueprint> <dir> [--name NAME] [--apply] [--json]");
    return id ? 0 : 2;
  }
  if (!dir) {
    console.error("usage: agentctl new <blueprint> <dir> [--name NAME] [--apply] [--json]");
    return 2;
  }
  const plan = planScaffold(id, dir, parsed.values.get("--name"));
  const apply = parsed.flags.has("--apply") && !plan.problem;
  if (apply) applyScaffold(plan);
  const next = blueprints().find((item) => item.id === id)?.next_steps.map((step) => step.replaceAll("<dir>", dir)) ?? [];
  if (parsed.flags.has("--json")) {
    process.stdout.write(`${JSON.stringify({ schema_version: 1, applied: apply, ...plan, next_steps: next }, null, 2)}\n`);
  } else if (plan.problem) {
    console.error(plan.problem);
  } else {
    for (const file of plan.files) console.log(`${apply ? "+" : "·"} ${file}`);
    console.log(apply ? `\nCreated ${plan.name} from ${id}. Next:` : `\nPlan only (${plan.files.length} files); pass --apply to write. After that:`);
    for (const step of next) console.log(`  ${step}`);
  }
  return plan.problem ? 1 : 0;
}
