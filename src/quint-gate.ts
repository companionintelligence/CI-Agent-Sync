// The check a required Quint entry owes: typecheck, a seeded run, and verify at the
// entry's max_steps. Simulation alone is not that check. Any other entry gets the typecheck
// and the seeded run, and what fails there is reported without failing the check; verify,
// which needs Java and can take minutes, runs for a required entry only. A failing run can
// keep its output under test/traces/<id>/, and the next run fails if that file is gone.
// Those files are written as spec files are (src/spec-paths.ts), and read only inside the
// repository.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { commandPath, redactText } from "./core.ts";
import { replaceFile, repoReadProblem, specTarget } from "./spec-paths.ts";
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

/** `quint typecheck` prints nothing when it passes; `quint run` and `quint verify` print [ok]. */
function passed(command: string, result: QuintResult): boolean {
  if (result.exitCode !== 0) return false;
  return command === "typecheck" || /\[ok\]/u.test(`${result.stdout}\n${result.stderr}`);
}

function detail(result: QuintResult): string {
  const text = redactText(`${result.stdout}\n${result.stderr}`.trim());
  return text.length > 1_500 ? `${text.slice(0, 1_500)}…` : text || `exit ${result.exitCode}`;
}

const TRACES = "test/traces";

/**
 * Keep a failing run's output as test/traces/<id>/counterexample.txt, with the record that
 * makes the next run fail without it. Both are written only as regular files whose path has
 * no symbolic link and no .git folder in it. Returns the file kept, or why nothing was.
 */
function remember(repo: string, id: string, body: string): { readonly saved: string } | { readonly refused: string } {
  const output = `${TRACES}/${id}/counterexample.txt`;
  const outputAt = specTarget(repo, TRACES, output);
  if ("refused" in outputAt) return outputAt;
  const recordAt = specTarget(repo, TRACES, `${TRACES}/${id}/required.json`);
  if ("refused" in recordAt) return recordAt;
  try {
    replaceFile(outputAt, body.endsWith("\n") ? body : `${body}\n`);
    replaceFile(recordAt, `${JSON.stringify({ files: ["counterexample.txt"] }, null, 2)}\n`);
  } catch (error) {
    return { refused: `${output} could not be written (${(error as NodeJS.ErrnoException).code ?? "error"})` };
  }
  return { saved: output };
}

/**
 * The files a kept record names that are gone. A record that resolves outside the repository is
 * not read, and a file it names that does is not looked for: it counts as gone.
 */
function missingTrace(repo: string, id: string): string | undefined {
  const record = `${TRACES}/${id}/required.json`;
  if (repoReadProblem(repo, record) !== undefined) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(join(repo, record), "utf8")) as { files?: unknown };
    const files = Array.isArray(parsed.files) ? parsed.files.filter((file): file is string => typeof file === "string") : [];
    const gone = files.filter((file) => !/^[A-Za-z0-9._-]+$/u.test(file) || repoReadProblem(repo, `${TRACES}/${id}/${file}`) !== undefined || !readOk(join(repo, TRACES, id, file)));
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
      checks.push({ id: `quint.${entry.id}`, status: required ? "error" : "warn", detail: `quint is not installed, so ${required ? "typecheck, run, and verify" : "typecheck and run"} did not run (${named})` });
      continue;
    }
    for (const model of models) {
      const file = join(options.repo, model);
      const commands: Array<{ name: string; args: string[] }> = [
        { name: "typecheck", args: ["typecheck", file] },
        { name: "run", args: ["run", file, "--max-samples", String(SAMPLES), "--max-steps", String(steps), "--seed", seed] },
        ...(required ? [{ name: "verify", args: ["verify", file, "--max-steps", String(steps)] }] : []),
      ];
      let failed = false;
      for (const command of commands) {
        const result = await options.run(command.args);
        const ok = passed(command.name, result);
        if (!ok && options.saveCounterexample && command.name === "run") {
          const kept = remember(options.repo, entry.id, redactText(`${result.stdout}\n${result.stderr}`));
          const where = "saved" in kept ? `saved ${kept.saved}` : `the output was not kept: ${kept.refused}`;
          checks.push({ id: `quint.${entry.id}.${command.name}`, status: required ? "error" : "warn", detail: `${named}; ${where}\n${detail(result)}` });
        } else {
          checks.push({ id: `quint.${entry.id}.${command.name}`, status: ok ? "ok" : required ? "error" : "warn", detail: ok ? `${named}; [ok]` : `${named}\n${detail(result)}` });
        }
        if (!ok) {
          failed = true;
          break;
        }
      }
      if (!required && !failed) checks.push({ id: `quint.${entry.id}.verify`, status: "skipped", detail: `${named}; quint verify runs for a required entry (gate = "required", status checked or conformance)` });
    }
  }
  return checks;
}
