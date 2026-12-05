// The check a required Quint entry owes: typecheck, a seeded run, and verify at the
// entry's max_steps. Simulation alone is not that check. A failing run can keep its
// output under test/traces/<id>/, and the next run fails if that file is gone.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { commandPath, redactText } from "./core.ts";
import { DEFAULT_QUINT_SEED, DEFAULT_QUINT_STEPS, type SpecEntry } from "./spec-registry.ts";
import type { Check } from "./verification.ts";

/** The pinned quint in the repo, else whatever is on PATH. */
export function findQuint(repo: string): string | undefined {
  const local = join(repo, "node_modules", ".bin", "quint");
  if (existsSync(local)) return local;
  return commandPath("quint") ?? undefined;
}
const SAMPLES = 100;

export type QuintResult = { readonly exitCode: number; readonly stdout: string; readonly stderr: string };

/** Run quint with the arguments after the binary. Stdin stays closed. */
export type QuintRunner = (args: ReadonlyArray<string>) => Promise<QuintResult>;

function bound(entry: SpecEntry): { steps: number; seed: string } {
  return { steps: entry.max_steps ?? DEFAULT_QUINT_STEPS, seed: entry.seed ?? DEFAULT_QUINT_SEED };
}

function qntFiles(entry: SpecEntry): string[] {
  return (entry.artefacts ?? []).filter((path) => path.endsWith(".qnt"));
}

function passed(result: QuintResult): boolean {
  return result.exitCode === 0 && /\[ok\]/u.test(`${result.stdout}\n${result.stderr}`);
}

function detail(result: QuintResult): string {
  const text = redactText(`${result.stdout}\n${result.stderr}`.trim());
  return text.length > 1_500 ? `${text.slice(0, 1_500)}…` : text || `exit ${result.exitCode}`;
}

function remember(repo: string, id: string, body: string): string | undefined {
  const relative = `test/traces/${id}/counterexample.txt`;
  const path = join(repo, relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body.endsWith("\n") ? body : `${body}\n`);
  writeFileSync(join(repo, "test/traces", id, "required.json"), `${JSON.stringify({ files: ["counterexample.txt"] }, null, 2)}\n`);
  return relative;
}

function missingTrace(repo: string, id: string): string | undefined {
  const record = join(repo, "test/traces", id, "required.json");
  try {
    const parsed = JSON.parse(readFileSync(record, "utf8")) as { files?: unknown };
    const files = Array.isArray(parsed.files) ? parsed.files.filter((file): file is string => typeof file === "string") : [];
    const gone = files.filter((file) => !/^[A-Za-z0-9._-]+$/u.test(file) || !readOk(join(repo, "test/traces", id, file)));
    return gone.length ? gone.join(", ") : undefined;
  } catch {
    return undefined;
  }
}

function readOk(path: string): boolean {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Quint obligations for the selected entries. Planned entries and entries with no
 * `.qnt` artefact are named and not run. A required entry with no quint binary fails.
 */
export async function quintGate(options: {
  repo: string;
  entries: ReadonlyArray<SpecEntry>;
  quint: string | undefined;
  run: QuintRunner;
  saveCounterexample?: boolean;
}): Promise<Check[]> {
  const checks: Check[] = [];
  for (const entry of options.entries) {
    if (entry.tool !== "quint") continue;
    const { steps, seed } = bound(entry);
    const named = `max_steps=${steps} seed=${seed}`;
    if (entry.status === "planned") {
      checks.push({ id: `quint.${entry.id}`, status: "skipped", detail: `planned; typecheck, a seeded run, and verify are not required yet (${named})` });
      continue;
    }
    const models = qntFiles(entry);
    if (models.length === 0) {
      checks.push({ id: `quint.${entry.id}`, status: "warn", detail: `no .qnt artefact; the quint check is typecheck, quint run, and quint verify (${named})` });
      continue;
    }
    const dropped = missingTrace(options.repo, entry.id);
    if (dropped) checks.push({ id: `quint.${entry.id}.trace`, status: "error", detail: `counterexample file missing: ${dropped}` });
    const required = entry.gate === "required" && (entry.status === "checked" || entry.status === "conformance");
    if (!options.quint) {
      checks.push({ id: `quint.${entry.id}`, status: required ? "error" : "warn", detail: `quint is not installed, so typecheck, run, and verify did not run (${named})` });
      continue;
    }
    for (const model of models) {
      const file = join(options.repo, model);
      const commands: Array<{ name: string; args: string[] }> = [
        { name: "typecheck", args: ["typecheck", file] },
        { name: "run", args: ["run", file, "--max-samples", String(SAMPLES), "--max-steps", String(steps), "--seed", seed] },
        { name: "verify", args: ["verify", file, "--max-steps", String(steps)] },
      ];
      for (const command of commands) {
        const result = await options.run(command.args);
        const ok = passed(result);
        if (!ok && options.saveCounterexample && command.name === "run") {
          const saved = remember(options.repo, entry.id, redactText(`${result.stdout}\n${result.stderr}`));
          checks.push({ id: `quint.${entry.id}.${command.name}`, status: "error", detail: `${named}; saved ${saved}\n${detail(result)}` });
        } else {
          checks.push({ id: `quint.${entry.id}.${command.name}`, status: ok ? "ok" : "error", detail: ok ? `${named}; [ok]` : `${named}\n${detail(result)}` });
        }
        if (!ok) break;
      }
    }
  }
  return checks;
}
